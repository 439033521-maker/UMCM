import { createHash } from 'node:crypto';
import { DbAdapter } from './db';
import { Store } from './store';
import { UmcmError, invalid } from '../contracts/errors';
import {
  AGGREGATE_ATTEMPT_KEY,
  stableStringify,
  type UsageIngestRequest,
  type UsageNormalized,
} from '../contracts/usage';

/* ------------------------------ 价格表（所有者配置） ------------------------------ */

export type UsageRate = {
  currency: string;
  /** 每百万 token 的整数微单位价格；缺项表示该分项未配置。 */
  perMillionMicros: { uncachedIn?: number; cachedIn?: number; cacheWrite?: number; outTokens?: number };
  /** 每次物理尝试的固定附加费（整数微单位）；仅适用于 attempt 行。 */
  perRequestMicros?: number;
};

export type UsageRates = Record<string, UsageRate>;

function priceOf(v: unknown, where: string): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw invalid(`${where} 必须是非负安全整数`);
  }
  return v;
}

/** 解析 config.json 的 usageRates 段；非法条目丢弃并保留错误说明。 */
export function parseUsageRates(raw: unknown): { rates: UsageRates; errors: string[] } {
  const rates: UsageRates = {};
  const errors: string[] = [];
  if (raw === undefined || raw === null) return { rates, errors };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('usageRates 必须是对象');
    return { rates, errors };
  }
  for (const [version, value] of Object.entries(raw as Record<string, unknown>)) {
    try {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid('费率条目必须是对象');
      const r = value as Record<string, unknown>;
      const currency = r.currency;
      if (typeof currency !== 'string' || currency.length === 0 || currency.length > 8) {
        throw invalid('currency 必须是 1..8 字符');
      }
      const per = (r.perMillionMicros ?? {}) as Record<string, unknown>;
      if (typeof per !== 'object' || per === null || Array.isArray(per)) throw invalid('perMillionMicros 必须是对象');
      const rate: UsageRate = { currency, perMillionMicros: {} };
      const uncachedIn = priceOf(per.uncachedIn, 'perMillionMicros.uncachedIn');
      if (uncachedIn !== undefined) rate.perMillionMicros.uncachedIn = uncachedIn;
      const cachedIn = priceOf(per.cachedIn, 'perMillionMicros.cachedIn');
      if (cachedIn !== undefined) rate.perMillionMicros.cachedIn = cachedIn;
      const cacheWrite = priceOf(per.cacheWrite, 'perMillionMicros.cacheWrite');
      if (cacheWrite !== undefined) rate.perMillionMicros.cacheWrite = cacheWrite;
      const outTokens = priceOf(per.outTokens, 'perMillionMicros.outTokens');
      if (outTokens !== undefined) rate.perMillionMicros.outTokens = outTokens;
      const perReq = priceOf(r.perRequestMicros, 'perRequestMicros');
      if (perReq !== undefined) rate.perRequestMicros = perReq;
      rates[version] = rate;
    } catch (err) {
      errors.push(`${version}: ${err instanceof Error ? err.message : '非法'}`);
    }
  }
  return { rates, errors };
}

/* ------------------------------ 派生量 ------------------------------ */

export type CostStatus = 'known' | 'partial' | 'unknown';

export type DerivedUsage = {
  totalIn: number | null;
  costStatus: CostStatus;
  costMicros: number | null;
  knownCostMicros: number | null;
  currency: string | null;
  missing: string[];
};

function microsFor(tokens: number, pricePerMillionMicros: number): number | null {
  const v = (BigInt(tokens) * BigInt(pricePerMillionMicros) + 500_000n) / 1_000_000n;
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(v);
}

/**
 * §7.3：只有核实 provider 字段语义后才计算总输入与缓存命中；
 * total_in = uncached_in + cached_in + cache_write（仅当明确不重叠）。
 */
export function deriveTotalIn(n: UsageNormalized): number | null {
  if (n.fieldSemantics !== 'verified') return null;
  if (n.uncachedIn === undefined || n.uncachedIn === null) return null;
  if (n.cachedIn === undefined || n.cachedIn === null) return null;
  // 分区语义必须明确，且参与求和的每个分项都必须已知：
  // - 明确重叠（true）：缓存写已包含在输入分项内，不重复计入；
  // - 明确不重叠（false）：缓存写必须已知，数量未知时不得给出精确总输入；
  // - 重叠关系未知：不猜，一律 null。
  if (n.cacheWriteOverlaps === true) return n.uncachedIn + n.cachedIn;
  if (n.cacheWriteOverlaps === false) {
    if (n.cacheWrite === undefined || n.cacheWrite === null) return null;
    return n.uncachedIn + n.cachedIn + n.cacheWrite;
  }
  return null;
}

export function deriveCost(
  n: UsageNormalized,
  granularity: 'attempt' | 'aggregate',
  rateVersion: string | undefined,
  rates: UsageRates,
): DerivedUsage {
  const missing: string[] = [];
  const rate = rateVersion === undefined ? undefined : rates[rateVersion];
  const currency = rate?.currency ?? (typeof n.currency === 'string' ? n.currency : null);
  const totalIn = deriveTotalIn(n);
  if (rate === undefined) {
    return {
      totalIn,
      costStatus: 'unknown',
      costMicros: null,
      knownCostMicros: null,
      currency,
      missing: ['rate_version_not_configured'],
    };
  }
  let known = 0;
  let priced = 0;
  const add = (tokens: number | null | undefined, price: number | undefined, name: string): void => {
    if (tokens === undefined || tokens === null) return; // 未知分项不参与，也不当作 0 计价
    if (price === undefined) {
      missing.push(`price_${name}`);
      return;
    }
    const v = microsFor(tokens, price);
    if (v === null) {
      missing.push(`overflow_${name}`);
      return;
    }
    known += v;
    priced += 1;
  };
  /**
   * 必要计费分项：费率表为该分项配置了价格时，其 token 数必须已知。
   * 未知一律记为缺失（绝不当作 0），因此缺分项时只能得到 partial / unknown。
   */
  const required = (tokens: number | null | undefined, price: number | undefined, name: string): void => {
    if (price === undefined) return;
    if (tokens === undefined || tokens === null) missing.push(`tokens_${name}`);
  };

  required(n.uncachedIn, rate.perMillionMicros.uncachedIn, 'uncachedIn');
  required(n.cachedIn, rate.perMillionMicros.cachedIn, 'cachedIn');
  required(n.outTokens, rate.perMillionMicros.outTokens, 'outTokens');
  add(n.uncachedIn, rate.perMillionMicros.uncachedIn, 'uncachedIn');
  add(n.cachedIn, rate.perMillionMicros.cachedIn, 'cachedIn');

  const cacheWritePrice = rate.perMillionMicros.cacheWrite;
  if (n.cacheWriteOverlaps === true) {
    // 明确重叠：cache_write 已包含在输入分项内，不重复计价（语义明确，不算缺失）。
  } else if (n.cacheWriteOverlaps === false) {
    required(n.cacheWrite, cacheWritePrice, 'cacheWrite');
    add(n.cacheWrite, cacheWritePrice, 'cacheWrite');
  } else if (n.cacheWrite !== undefined && n.cacheWrite !== null) {
    missing.push('cache_write_overlap_unknown');
  } else if (cacheWritePrice !== undefined) {
    // 费率表为缓存写配置了价格，但既无 token 数也无重叠关系：无法判断是否应计费。
    missing.push('tokens_cacheWrite');
  }

  add(n.outTokens, rate.perMillionMicros.outTokens, 'outTokens');
  if (n.extraCostMicros !== undefined && n.extraCostMicros !== null) {
    known += n.extraCostMicros;
    priced += 1;
  }
  if (rate.perRequestMicros !== undefined) {
    if (granularity === 'attempt') {
      known += rate.perRequestMicros;
      priced += 1;
    } else {
      missing.push('per_request_fee_on_aggregate');
    }
  }
  const anyComponent =
    n.uncachedIn != null || n.cachedIn != null || n.cacheWrite != null || n.outTokens != null || n.extraCostMicros != null;
  if (!anyComponent) {
    return { totalIn, costStatus: 'unknown', costMicros: null, knownCostMicros: null, currency, missing: ['no_known_components'] };
  }
  // 未经核实的字段语义不得生成完整费用结论：只能报可计算部分。
  if (n.fieldSemantics !== 'verified') missing.push('field_semantics_unverified');
  if (missing.length > 0) {
    return { totalIn, costStatus: 'partial', costMicros: null, knownCostMicros: known, currency, missing };
  }
  if (priced === 0) {
    return { totalIn, costStatus: 'unknown', costMicros: null, knownCostMicros: null, currency, missing: ['no_priced_components'] };
  }
  return { totalIn, costStatus: 'known', costMicros: known, knownCostMicros: known, currency, missing };
}

/* ------------------------------ 摄入 ------------------------------ */

export type UsageIngestResult = {
  result: 'stored' | 'updated' | 'duplicate' | 'older';
  sourceId: string;
  requestKey: string;
  attemptKey: string;
  revision: number;
  storedRevision: number;
  costStatus: CostStatus;
};

type UsageRow = {
  id: number;
  source_id: string;
  request_key: string;
  attempt_key: string;
  granularity: string;
  revision: number;
  category: string;
  provider: string | null;
  model: string | null;
  occurred_ms: number;
  uncached_in: number | null;
  cached_in: number | null;
  cache_write: number | null;
  total_in: number | null;
  out_tokens: number | null;
  status: string;
  reserved_in: number | null;
  reserved_out: number | null;
  reserved_cost_micros: number | null;
  currency: string | null;
  raw_json: string;
  rate_version: string | null;
  cost_micros: number | null;
};

function contentHashOf(req: UsageIngestRequest): string {
  return createHash('sha256')
    .update(
      stableStringify({
        granularity: req.granularity,
        category: req.category,
        status: req.status,
        rateVersion: req.rateVersion ?? null,
        rawUsage: req.rawUsage,
        normalized: req.normalized,
      }),
    )
    .digest('hex');
}

/**
 * §7.3 真实用量摄入：唯一键 (sourceId, requestKey, attemptKey)；
 * 高 revision 整行覆盖（绝不相加）；同 revision 同内容 duplicate、异内容 USAGE_CONFLICT；旧 revision 忽略。
 */
export function ingestUsage(
  db: DbAdapter,
  store: Store,
  req: UsageIngestRequest,
  rates: UsageRates,
  nowMs = Date.now(),
): UsageIngestResult {
  if (store.source(req.sourceId) === undefined) {
    throw new UmcmError('NOT_FOUND', 'sourceId 未注册');
  }
  // 高层汇总无法证明物理尝试完整：按冻结规格保持 partial / unknown，不得直接标 final。
  const declaredStatus = req.status;
  const eff: UsageIngestRequest =
    req.granularity === 'aggregate' && req.status === 'final' ? { ...req, status: 'partial' } : req;
  const derived = deriveCost(eff.normalized, eff.granularity, eff.rateVersion, rates);
  const contentSha256 = contentHashOf(eff);
  const occurredMs =
    req.normalized.occurredAtMs !== undefined && req.normalized.occurredAtMs !== null
      ? req.normalized.occurredAtMs
      : nowMs;
  const rawJson = JSON.stringify({
    v: 1,
    contentSha256,
    raw: eff.rawUsage,
    declaredStatus,
    normalized: eff.normalized,
    derived: {
      totalIn: derived.totalIn,
      costStatus: derived.costStatus,
      knownCostMicros: derived.knownCostMicros,
      currency: derived.currency,
      missing: derived.missing,
    },
  });
  const costMicros = derived.costStatus === 'known' ? derived.costMicros : null;

  return db.transaction(() => {
    const existing = db.get<UsageRow>(
      'SELECT * FROM usage WHERE source_id=? AND request_key=? AND attempt_key=?',
      eff.sourceId,
      eff.requestKey,
      eff.attemptKey,
    );
    if (existing !== undefined) {
      // 提取账本（S2）专用记录不得由本接口修改：即便唯一键相同、revision 更高也一律拒绝。
      if (existing.category === 'extraction') {
        throw new UmcmError('OPERATION_CONFLICT', '不得通过 /v1/usage 修改提取账本记录');
      }
      // 身份字段不得随 revision 改变：同一尝试的 category / granularity 固定。
      if (existing.category !== eff.category) {
        throw new UmcmError('USAGE_CONFLICT', '同一尝试的 category 不得随 revision 改变');
      }
      if (existing.granularity !== eff.granularity) {
        throw new UmcmError('USAGE_CONFLICT', '同一尝试的 granularity 不得随 revision 改变');
      }
      if (existing.revision > eff.revision) {
        return {
          result: 'older' as const,
          sourceId: eff.sourceId,
          requestKey: eff.requestKey,
          attemptKey: eff.attemptKey,
          revision: eff.revision,
          storedRevision: existing.revision,
          costStatus: derived.costStatus,
        };
      }
      if (existing.revision === eff.revision) {
        let storedHash: string | null = null;
        try {
          storedHash = (JSON.parse(existing.raw_json) as { contentSha256?: string }).contentSha256 ?? null;
        } catch {
          storedHash = null;
        }
        if (storedHash === contentSha256) {
          return {
            result: 'duplicate' as const,
            sourceId: eff.sourceId,
            requestKey: eff.requestKey,
            attemptKey: eff.attemptKey,
            revision: eff.revision,
            storedRevision: existing.revision,
            costStatus: derived.costStatus,
          };
        }
        throw new UmcmError('USAGE_CONFLICT', '同一物理尝试的同一 revision 已存在不同内容');
      }
      db.run(
        `UPDATE usage SET granularity=?,revision=?,category=?,provider=?,model=?,occurred_ms=?,
           uncached_in=?,cached_in=?,cache_write=?,total_in=?,out_tokens=?,status=?,currency=?,
           raw_json=?,rate_version=?,cost_micros=?
         WHERE id=?`,
        eff.granularity,
        eff.revision,
        eff.category,
        eff.normalized.provider ?? null,
        eff.normalized.model ?? null,
        occurredMs,
        eff.normalized.uncachedIn ?? null,
        eff.normalized.cachedIn ?? null,
        eff.normalized.cacheWrite ?? null,
        derived.totalIn,
        eff.normalized.outTokens ?? null,
        eff.status,
        derived.currency,
        rawJson,
        eff.rateVersion ?? null,
        costMicros,
        existing.id,
      );
      return {
        result: 'updated' as const,
        sourceId: eff.sourceId,
        requestKey: eff.requestKey,
        attemptKey: eff.attemptKey,
        revision: eff.revision,
        storedRevision: eff.revision,
        costStatus: derived.costStatus,
      };
    }
    db.run(
      `INSERT INTO usage(source_id,request_key,attempt_key,granularity,revision,category,provider,model,occurred_ms,
         uncached_in,cached_in,cache_write,total_in,out_tokens,status,currency,raw_json,rate_version,cost_micros)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      eff.sourceId,
      eff.requestKey,
      eff.attemptKey,
      eff.granularity,
      eff.revision,
      eff.category,
      eff.normalized.provider ?? null,
      eff.normalized.model ?? null,
      occurredMs,
      eff.normalized.uncachedIn ?? null,
      eff.normalized.cachedIn ?? null,
      eff.normalized.cacheWrite ?? null,
      derived.totalIn,
      eff.normalized.outTokens ?? null,
      eff.status,
      derived.currency,
      rawJson,
      eff.rateVersion ?? null,
      costMicros,
    );
    return {
      result: 'stored' as const,
      sourceId: eff.sourceId,
      requestKey: eff.requestKey,
      attemptKey: eff.attemptKey,
      revision: eff.revision,
      storedRevision: eff.revision,
      costStatus: derived.costStatus,
    };
  });
}

/* ------------------------------ 查询与汇总 ------------------------------ */

export type UsageItem = {
  sourceId: string;
  requestKey: string;
  attemptKey: string;
  granularity: string;
  revision: number;
  category: string;
  provider: string | null;
  model: string | null;
  occurredAtMs: number;
  status: string;
  uncachedIn: number | null;
  cachedIn: number | null;
  cacheWrite: number | null;
  totalIn: number | null;
  outTokens: number | null;
  currency: string | null;
  rateVersion: string | null;
  costMicros: number | null;
  costStatus: CostStatus;
  knownCostMicros: number | null;
  fieldSemantics: string | null;
  cacheHitRatio: number | null;
  attemptsDeclared: number | null;
  attemptCoverage: string | null;
  tokenEstimate: 'reported';
};

function itemOf(row: UsageRow): UsageItem {
  let normalized: UsageNormalized = {};
  let derived: { costStatus?: CostStatus; knownCostMicros?: number | null } = {};
  try {
    const parsed = JSON.parse(row.raw_json) as {
      normalized?: UsageNormalized;
      derived?: { costStatus?: CostStatus; knownCostMicros?: number | null };
    };
    normalized = parsed.normalized ?? {};
    derived = parsed.derived ?? {};
  } catch {
    normalized = {};
  }
  const semanticsVerified = normalized.fieldSemantics === 'verified';
  let cacheHitRatio: number | null = null;
  // 分母组成必须明确：字段语义已核实、输入两分项已知，且缓存写要么明确重叠（不计入分母）、
  // 要么明确不重叠且其 token 数已知；否则一律不给比例。
  const overlap = normalized.cacheWriteOverlaps;
  const denomUnambiguous =
    semanticsVerified &&
    row.uncached_in !== null &&
    row.cached_in !== null &&
    (overlap === true || (overlap === false && row.cache_write !== null));
  const u = row.uncached_in;
  const c = row.cached_in;
  if (denomUnambiguous && u !== null && c !== null) {
    const denom = u + c + (overlap === false ? (row.cache_write ?? 0) : 0);
    cacheHitRatio = denom > 0 ? c / denom : null;
  }
  return {
    sourceId: row.source_id,
    requestKey: row.request_key,
    attemptKey: row.attempt_key,
    granularity: row.granularity,
    revision: row.revision,
    category: row.category,
    provider: row.provider,
    model: row.model,
    occurredAtMs: row.occurred_ms,
    status: row.status,
    uncachedIn: row.uncached_in,
    cachedIn: row.cached_in,
    cacheWrite: row.cache_write,
    totalIn: row.total_in,
    outTokens: row.out_tokens,
    currency: row.currency,
    rateVersion: row.rate_version,
    costMicros: row.cost_micros,
    costStatus: derived.costStatus ?? 'unknown',
    knownCostMicros: derived.knownCostMicros ?? null,
    fieldSemantics: normalized.fieldSemantics ?? null,
    cacheHitRatio,
    attemptsDeclared: normalized.attemptsDeclared ?? null,
    attemptCoverage: normalized.attemptCoverage ?? null,
    tokenEstimate: 'reported',
  };
}

export function listUsage(
  db: DbAdapter,
  opts: { category?: string; sourceId?: string; requestKey?: string; limit: number },
): { items: UsageItem[] } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.category !== undefined) {
    where.push('category=?');
    params.push(opts.category);
  }
  if (opts.sourceId !== undefined) {
    where.push('source_id=?');
    params.push(opts.sourceId);
  }
  if (opts.requestKey !== undefined) {
    where.push('request_key=?');
    params.push(opts.requestKey);
  }
  const rows = db.all<UsageRow>(
    `SELECT * FROM usage ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY occurred_ms DESC, source_id ASC, request_key ASC, attempt_key ASC LIMIT ?`,
    ...params,
    opts.limit,
  );
  return { items: rows.map(itemOf) };
}

export type TokenSums = {
  rows: number;
  uncachedIn: number | null;
  cachedIn: number | null;
  cacheWrite: number | null;
  totalIn: number | null;
  outTokens: number | null;
  unknownComponents: string[];
};

function sumTokens(items: UsageItem[]): TokenSums {
  const out: TokenSums = {
    rows: items.length,
    uncachedIn: 0,
    cachedIn: 0,
    cacheWrite: 0,
    totalIn: 0,
    outTokens: 0,
    unknownComponents: [],
  };
  const keys = ['uncachedIn', 'cachedIn', 'cacheWrite', 'totalIn', 'outTokens'] as const;
  for (const k of keys) {
    let unknown = false;
    let sum = 0;
    for (const it of items) {
      const v = it[k];
      if (v === null) {
        unknown = true;
        break;
      }
      sum += v;
    }
    if (unknown) {
      out[k] = null;
      out.unknownComponents.push(k);
    } else {
      out[k] = sum;
    }
  }
  return out;
}

export type CostGroup = {
  currency: string | null;
  costMicros: number | null;
  /** 可计算部分的合计；整组没有任何可计算费用时为 null（不得把未知费用描述成已知零）。 */
  knownCostMicros: number | null;
  status: CostStatus;
  rows: number;
};

/** 不同币种不相加；任一行费用未知时该币种不给总额，只给可计算部分。 */
function sumCosts(items: UsageItem[]): CostGroup[] {
  const byCurrency = new Map<string, CostGroup>();
  const acc = new Map<string, { known: number; knownTotal?: number; anyComputable: boolean; allKnown: boolean; rows: number }>();
  for (const it of items) {
    const key = it.currency ?? 'unknown';
    let g = byCurrency.get(key);
    if (g === undefined) {
      g = { currency: it.currency, costMicros: null, knownCostMicros: null, status: 'unknown', rows: 0 };
      byCurrency.set(key, g);
      acc.set(key, { known: 0, knownTotal: 0, anyComputable: false, allKnown: true, rows: 0 });
    }
    const a = acc.get(key)!;
    g.rows += 1;
    a.rows += 1;
    if (it.knownCostMicros !== null && it.knownCostMicros !== undefined) {
      a.known += it.knownCostMicros;
      a.anyComputable = true;
    }
    if (it.costStatus === 'known' && it.costMicros !== null) {
      if (a.allKnown) a.knownTotal = (a.knownTotal ?? 0) + it.costMicros;
    } else {
      a.allKnown = false;
    }
  }
  // 状态由「完整分组」的已知/未知情况决定，与遍历顺序无关。
  for (const [key, g] of byCurrency) {
    const a = acc.get(key)!;
    if (a.allKnown) {
      g.status = 'known';
      g.costMicros = a.knownTotal ?? 0;
      g.knownCostMicros = a.known;
    } else if (a.anyComputable) {
      g.status = 'partial';
      g.costMicros = null;
      g.knownCostMicros = a.known;
    } else {
      // 整组没有任何可计算费用：未知就是未知，不得描述成已知零。
      g.status = 'unknown';
      g.costMicros = null;
      g.knownCostMicros = null;
    }
  }
  return [...byCurrency.values()];
}

export type UsageGroupSummary = {
  sourceId: string;
  requestKey: string;
  category: string;
  physical: { attempts: number; tokens: TokenSums; cost: CostGroup[]; statuses: Record<string, number> } | null;
  aggregate: { rows: number; tokens: TokenSums; cost: CostGroup[]; statuses: Record<string, number> } | null;
  /** 'attempt' 仅在只有物理行或物理覆盖可证明完整时出现；否则为 null（分别展示，不编造总额）。 */
  selected: 'attempt' | 'aggregate' | null;
  coverage: 'attempt_only' | 'aggregate_only' | 'proven_complete' | 'unproven';
  total: null;
  note: string;
};

export type UsageSummaryResult = {
  groups: UsageGroupSummary[];
  /** 分组数超过 limit 时为 true：只返回前 limit 个完整分组，未返回的分组必须分页继续取。 */
  truncated: boolean;
  totalGroups: number;
  returnedGroups: number;
  note: string;
};

/**
 * §7.3 汇总：先按 (sourceId, requestKey) 选出**完整分组**，再在组内汇总。
 * limit 限制的是分组数量，绝不截断组内的物理记录；分组被截断时显式报告 truncated。
 */
export function summarizeUsage(
  db: DbAdapter,
  opts: { category?: string; sourceId?: string; requestKey?: string; limit: number },
): UsageSummaryResult {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.category !== undefined) {
    where.push('category=?');
    params.push(opts.category);
  }
  if (opts.sourceId !== undefined) {
    where.push('source_id=?');
    params.push(opts.sourceId);
  }
  if (opts.requestKey !== undefined) {
    where.push('request_key=?');
    params.push(opts.requestKey);
  }
  const clause = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';

  const totalRow = db.get<{ n: number }>(
    `SELECT COUNT(*) n FROM (SELECT 1 FROM usage ${clause} GROUP BY source_id, request_key)`,
    ...params,
  );
  const totalGroups = totalRow?.n ?? 0;
  const groupKeys = db.all<{ source_id: string; request_key: string }>(
    `SELECT source_id, request_key FROM usage ${clause}
     GROUP BY source_id, request_key
     ORDER BY MIN(occurred_ms) DESC, source_id ASC, request_key ASC
     LIMIT ?`,
    ...params,
    opts.limit,
  );

  const statusesOf = (list: UsageItem[], aggregate: boolean): Record<string, number> => {
    const m: Record<string, number> = {};
    for (const i of list) {
      // 高层汇总无法证明物理完整：即使存量行标了 final，也按 partial 呈现。
      const st = aggregate && i.status === 'final' ? 'partial' : i.status;
      m[st] = (m[st] ?? 0) + 1;
    }
    return m;
  };

  const out: UsageGroupSummary[] = [];
  for (const g of groupKeys) {
    const rows = db.all<UsageRow>(
      `SELECT * FROM usage ${clause}${clause.length > 0 ? ' AND' : 'WHERE'} source_id=? AND request_key=?
       ORDER BY occurred_ms DESC, attempt_key ASC`,
      ...params,
      g.source_id,
      g.request_key,
    );
    const arr = rows.map(itemOf);
    const first = arr[0]!;
    const attempts = arr.filter((i) => i.granularity === 'attempt');
    const aggregates = arr.filter((i) => i.granularity === 'aggregate');
    const physical =
      attempts.length > 0
        ? { attempts: attempts.length, tokens: sumTokens(attempts), cost: sumCosts(attempts), statuses: statusesOf(attempts, false) }
        : null;
    const aggregate =
      aggregates.length > 0
        ? { rows: aggregates.length, tokens: sumTokens(aggregates), cost: sumCosts(aggregates), statuses: statusesOf(aggregates, true) }
        : null;

    let selected: UsageGroupSummary['selected'] = null;
    let coverage: UsageGroupSummary['coverage'];
    let note: string;
    if (physical !== null && aggregate === null) {
      selected = 'attempt';
      coverage = 'attempt_only';
      note = '仅有物理尝试记录：呈现物理小计。';
    } else if (physical === null && aggregate !== null) {
      selected = 'aggregate';
      coverage = 'aggregate_only';
      note = '仅有宿主高层汇总：按 aggregate 展示，状态保持 partial/unknown，不编造底层尝试。';
    } else if (physical !== null && aggregate !== null) {
      const coverageVerified = aggregates.every((a) => a.attemptCoverage === 'verified');
      const declaredConsistent = aggregates.every((a) => a.attemptsDeclared !== null && a.attemptsDeclared === attempts.length);
      const allFinal = attempts.every((a) => a.status === 'final');
      if (coverageVerified && declaredConsistent && allFinal) {
        selected = 'attempt';
        coverage = 'proven_complete';
        note = '物理尝试覆盖已证明完整：仅采用物理记录，不与聚合相加。';
      } else {
        selected = null;
        coverage = 'unproven';
        note = '无法证明物理尝试覆盖完整：物理小计与聚合记录分别展示，不相加、不给总额。';
      }
    } else {
      coverage = 'unproven';
      note = '无记录';
    }
    out.push({
      sourceId: first.sourceId,
      requestKey: first.requestKey,
      category: first.category,
      physical,
      aggregate,
      selected,
      coverage,
      total: null,
      note,
    });
  }

  const truncated = totalGroups > out.length;
  return {
    groups: out,
    truncated,
    totalGroups,
    returnedGroups: out.length,
    note: truncated
      ? `仅返回前 ${out.length} / ${totalGroups} 个完整分组（limit 限制分组数量，不截断组内物理记录）；其余分组需分页继续查询。`
      : '全部分组均已完整汇总。',
  };
}

/** status 用的账本概览（无正文）。 */
export function usageOverview(db: DbAdapter): {
  rows: number;
  attempts: number;
  aggregates: number;
  byStatus: Record<string, number>;
  unknownCostRows: number;
  partialCostRows: number;
} {
  const rows = db.all<{ granularity: string; status: string; n: number }>(
    'SELECT granularity,status,COUNT(*) n FROM usage GROUP BY granularity,status',
  );
  let total = 0;
  let attempts = 0;
  let aggregates = 0;
  const byStatus: Record<string, number> = {};
  for (const r of rows) {
    total += r.n;
    if (r.granularity === 'attempt') attempts += r.n;
    else aggregates += r.n;
    byStatus[r.status] = (byStatus[r.status] ?? 0) + r.n;
  }
  let unknownCostRows = 0;
  let partialCostRows = 0;
  for (const row of db.all<{ raw_json: string; cost_micros: number | null }>(
    'SELECT raw_json, cost_micros FROM usage',
  )) {
    let status: string | undefined;
    try {
      status = (JSON.parse(row.raw_json) as { derived?: { costStatus?: string } }).derived?.costStatus;
    } catch {
      status = undefined;
    }
    if (status === 'unknown') {
      unknownCostRows += 1;
    } else if (status === 'partial') {
      partialCostRows += 1;
    } else if (status !== 'known') {
      // 缺少 derived.costStatus 的旧记录（如 S2 extraction 账本）：复用账本自身状态，
      // 不迁移也不修改 S2 数据。账本未记录任何费用即视为未知费用。
      if (row.cost_micros === null || row.cost_micros === undefined) unknownCostRows += 1;
    }
  }
  return { rows: total, attempts, aggregates, byStatus, unknownCostRows, partialCostRows };
}

export { AGGREGATE_ATTEMPT_KEY };
