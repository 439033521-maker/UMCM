import { createHash } from 'node:crypto';
import { DbAdapter } from './db';
import { Store, EventRow } from './store';
import {
  buildMatchExpression,
  excerptPrepared,
  prepareQuery,
  verifyExactPrepared,
  type PreparedQuery,
} from './tokenize';
import { decompressPayload } from './ingest';
import { LIMITS, isSearchableByDefault } from '../contracts/events';
import { UmcmError, invalid } from '../contracts/errors';
import { REVOKED_MARK } from './revoke';
import { isSuppressed, isSuppressedPrepared, prepareControls, type PreparedControls } from './controls';
import { decideEventAccess, type AccessMode } from './policy';
import { type ExplicitOriginalAuthorization } from './authorization';
import { verifyGrant, type GrantOperation } from './grants';
import { conversationOrder, orderConversationEvents } from './order';

export type SearchFilters = {
  sourceId?: string;
  conversationId?: string;
  projectId?: string;
  actor?: string;
  kind?: string;
  fromMs?: number;
  toMs?: number;
};

export type SearchInput = {
  query: string;
  filters?: SearchFilters;
  cursor?: string;
  limit?: number;
  includeTools?: boolean;
  audit?: boolean;
  /** 显式扫尾：把「仅存在于未索引尾部」的命中一并返回（分页）。 */
  scanUnindexedTail?: boolean;
  tailCursor?: string;
  auditCursor?: string;
  /** §6.1 显式精确子串扫描（分页）；未显式开启时，仅在索引无命中时自动兜底一次。 */
  substringScan?: boolean;
  substringCursor?: string;
  /** §4.3 用户显式要求查原件：仅表达用途；必须同时提供可核验授权才构成显式原件权限。 */
  explicitUserHistoryRequest?: boolean;
  /** F06：历史字段；H03 起不再构成授权（仅保留解析兼容）。 */
  explicitAuthorization?: ExplicitOriginalAuthorization;
  /** H03：显式原件查阅的授权凭证 ID（仅是引用，是否有效由 Core 核验）。 */
  explicitGrantId?: string;
};

export type SearchItem = {
  eventRef: { sourceId: string; conversationId: string; eventKey: string; eventId: number };
  occurredAtMs: number | null;
  receivedAtMs: number;
  actor: string;
  kind: string;
  phase: string;
  nativeType: string;
  excerpt: string;
  coverage: string;
  partialIndex: boolean;
  isCurrent: boolean;
  matchedVia: 'index' | 'unindexed_tail' | 'audit_scan' | 'substring_scan';
  attachments: { nativeId: string; status: string; declaredSha256: string | null }[];
};

export type UnindexedTail = {
  /** 范围内存在未索引尾部（index_partial=1）的事件数 */
  events: number;
  /** 其中原文确实包含查询词的条数（仅统计已扫描范围） */
  matches: number;
  scanned: number;
  truncated: boolean;
  itemsIncluded: boolean;
  items?: SearchItem[];
  nextCursor?: string;
};

export type AuditScan = {
  scanned: number;
  truncated: boolean;
  items: SearchItem[];
  nextCursor?: string;
};

export type SubstringScan = {
  /** no_index_hit：索引无命中时自动兜底；explicit：请求显式要求 */
  trigger: 'no_index_hit' | 'explicit';
  scanned: number;
  truncated: boolean;
  matches: number;
  items: SearchItem[];
  nextCursor?: string;
};

export type SearchResult = {
  items: SearchItem[];
  nextCursor?: string;
  coverage: 'complete_range' | 'partial' | 'unknown';
  partialIndex: boolean;
  /** 检索覆盖：范围内全部正文是否都被索引覆盖 */
  indexCoverage: 'complete' | 'partial';
  scanned: number;
  scanTruncated: boolean;
  /** 仅在 sourceId+conversationId 精确限定单会话时给出；不声明跨会话全局顺序。 */
  orderKnown?: boolean;
  unindexedTail: UnindexedTail;
  auditScan?: AuditScan;
  substringScan?: SubstringScan;
};

const FILTER_FIELDS = ['sourceId', 'conversationId', 'projectId', 'actor', 'kind', 'fromMs', 'toMs'] as const;
const SEARCH_FIELDS = [
  'query',
  'filters',
  'cursor',
  'limit',
  'includeTools',
  'audit',
  'scanUnindexedTail',
  'tailCursor',
  'auditCursor',
  'substringScan',
  'substringCursor',
  'explicitUserHistoryRequest',
  'explicitAuthorization',
  'explicitGrantId',
] as const;

/** 严格布尔：只接受 true/false，避免 "false"、1 等被当作真值绕过权限判断。 */
function optBool(v: unknown, name: string): boolean {
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') throw invalid(`${name} 必须是布尔值（true/false）`);
  return v;
}

function parseGrantId(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length === 0 || v.length > 256) throw invalid('explicitGrantId 非法');
  return v;
}

function optCursor(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length === 0 || v.length > 1024) throw invalid(`${name} 非法`);
  return v;
}

function assertObject(v: unknown, where: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid(`${where} 必须是对象`);
  return v as Record<string, unknown>;
}

export function parseSearchInput(raw: unknown): SearchInput {
  const obj = assertObject(raw, '请求体');
  for (const k of Object.keys(obj)) {
    if (!(SEARCH_FIELDS as readonly string[]).includes(k)) throw invalid(`未知字段 ${k}`);
  }
  const query = obj.query;
  if (typeof query !== 'string' || query.trim().length === 0) throw invalid('query 必须是非空字符串');
  if (query.length > 512) throw invalid('query 超过 512 字符上限');
  let filters: SearchFilters | undefined;
  if (obj.filters !== undefined && obj.filters !== null) {
    const f = assertObject(obj.filters, 'filters');
    for (const k of Object.keys(f)) {
      if (!(FILTER_FIELDS as readonly string[]).includes(k)) throw invalid(`filters 含未知字段 ${k}`);
    }
    filters = {};
    for (const key of ['sourceId', 'conversationId', 'projectId', 'actor', 'kind'] as const) {
      const v = f[key];
      if (v !== undefined && v !== null) {
        if (typeof v !== 'string' || v.length === 0 || v.length > 512) throw invalid(`filters.${key} 非法`);
        filters[key] = v;
      }
    }
    for (const key of ['fromMs', 'toMs'] as const) {
      const v = f[key];
      if (v !== undefined && v !== null) {
        if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw invalid(`filters.${key} 必须是安全整数`);
        filters[key] = v;
      }
    }
  }
  let limit: number = LIMITS.defaultPageSize;
  if (obj.limit !== undefined && obj.limit !== null) {
    if (typeof obj.limit !== 'number' || !Number.isSafeInteger(obj.limit) || obj.limit < 1) {
      throw invalid('limit 必须是正整数');
    }
    if (obj.limit > LIMITS.maxPageSize) throw invalid(`limit 超过上限 ${LIMITS.maxPageSize}`);
    limit = obj.limit;
  }
  const cursor = optCursor(obj.cursor, 'cursor');
  const includeTools = optBool(obj.includeTools, 'includeTools');
  const audit = optBool(obj.audit, 'audit');
  const scanUnindexedTail = optBool(obj.scanUnindexedTail, 'scanUnindexedTail');
  const tailCursor = optCursor(obj.tailCursor, 'tailCursor');
  const auditCursor = optCursor(obj.auditCursor, 'auditCursor');
  const substringScan = optBool(obj.substringScan, 'substringScan');
  const substringCursor = optCursor(obj.substringCursor, 'substringCursor');
  const explicitUserHistoryRequest = optBool(obj.explicitUserHistoryRequest, 'explicitUserHistoryRequest');
  const explicitAuthorization = parseExplicitAuthorization(obj.explicitAuthorization);
  const explicitGrantId = parseGrantId(obj.explicitGrantId);
  return {
    query,
    filters,
    cursor,
    limit,
    includeTools,
    audit,
    scanUnindexedTail,
    tailCursor,
    auditCursor,
    substringScan,
    substringCursor,
    explicitUserHistoryRequest,
    ...(explicitAuthorization !== undefined ? { explicitAuthorization } : {}),
    ...(explicitGrantId !== undefined ? { explicitGrantId } : {}),
  };
}

/** F06：授权依据必须是三个非空字符串；结构非法直接拒绝，不做静默降级。 */
function parseExplicitAuthorization(v: unknown): ExplicitOriginalAuthorization | undefined {
  if (v === undefined || v === null) return undefined;
  const o = assertObject(v, 'explicitAuthorization');
  for (const k of Object.keys(o)) {
    if (!['sourceId', 'conversationId', 'eventKey'].includes(k)) throw invalid(`explicitAuthorization 含未知字段 ${k}`);
  }
  const out: Record<string, string> = {};
  for (const key of ['sourceId', 'conversationId', 'eventKey'] as const) {
    const value = o[key];
    if (typeof value !== 'string' || value.length === 0 || value.length > 512) throw invalid(`explicitAuthorization.${key} 非法`);
    out[key] = value;
  }
  return out as ExplicitOriginalAuthorization;
}

export type HistoryAccessContext = {
  principal?: 'adapter' | 'owner';
  /** adapter 调用者的来源身份；用于核对授权来源。 */
  callerSourceId?: string;
};

export type ResolvedAccess = {
  mode: AccessMode;
  /** 显式原件权限是否真正获得（未获得时按 model_query 处理）。 */
  explicitGranted: boolean;
  /** 未获得时的原因（诊断用，不泄露受控内容）。 */
  explicitDeniedReason?: string;
  /** H03：经核验的授权凭证（用于把查阅范围收敛到授权目标）。 */
  grant?: import('./grants').GrantRow;
};

/**
 * F06：把「客户端布尔值」收敛为「经核验的权限」。
 * 只有 owner 或持有可核验授权依据的调用者才获得 explicit_original；
 * 其余一律降级为 model_query，绝不因为布尔值提权。
 */
export function resolveHistoryAccess(
  db: DbAdapter,
  store: Store,
  input: {
    audit?: boolean;
    explicitUserHistoryRequest?: boolean;
    explicitAuthorization?: ExplicitOriginalAuthorization;
    explicitGrantId?: string;
  },
  ctx: HistoryAccessContext & { operation?: GrantOperation; target?: { sourceId?: string; conversationId?: string; eventId?: number }; nowMs?: number } = {},
): ResolvedAccess {
  if (input.audit === true) return { mode: 'owner_audit', explicitGranted: true };
  if (input.explicitUserHistoryRequest !== true) return { mode: 'model_query', explicitGranted: false };
  if (ctx.principal === 'owner') return { mode: 'explicit_original', explicitGranted: true };
  // H03：客户端提交的事件引用、sourceId、布尔值都不是授权；只有经核验的授权凭证可以提权。
  if (input.explicitGrantId === undefined) {
    return { mode: 'model_query', explicitGranted: false, explicitDeniedReason: 'explicit_grant_missing' };
  }
  const check = verifyGrant(db, store, {
    grantId: input.explicitGrantId,
    callerPrincipal: 'adapter',
    callerSourceId: ctx.callerSourceId ?? null,
    operation: ctx.operation ?? 'history_search',
    ...(ctx.target !== undefined ? { target: ctx.target } : {}),
    nowMs: ctx.nowMs ?? Date.now(),
  });
  if (!check.ok) return { mode: 'model_query', explicitGranted: false, explicitDeniedReason: check.reason };
  return { mode: 'explicit_original', explicitGranted: true, grant: check.grant };
}

function filterHash(input: SearchInput): string {
  const canonical = JSON.stringify({
    q: input.query,
    f: input.filters ?? {},
    t: input.includeTools === true,
    a: input.audit === true,
    s: input.scanUnindexedTail === true,
    u: input.substringScan === true,
  });
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16);
}

function encodeCursor(h: string, t: number, id: number, nativeSeq?: number): string {
  return Buffer.from(JSON.stringify({ h, t, id, ...(nativeSeq === undefined ? {} : { n: nativeSeq }) }), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string, h: string): { t: number; id: number; n?: number } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalid('cursor 无法解析');
  }
  const obj = assertObject(parsed, 'cursor');
  if (obj.h !== h) throw invalid('cursor 与当前查询条件不匹配');
  if (typeof obj.t !== 'number' || typeof obj.id !== 'number') throw invalid('cursor 结构非法');
  if (obj.n !== undefined && typeof obj.n !== 'number') throw invalid('cursor native_seq 非法');
  return { t: obj.t, id: obj.id, ...(obj.n === undefined ? {} : { n: obj.n }) };
}

/**
 * 各扫描路径的单次请求扫描上限。达到上限即返回 truncated=true，
 * 并总是给出「基于最后实际扫描位置」的继续游标（见 nextCursor 规则）。
 * 仅供测试注入更小上限以覆盖续扫行为。
 */
export const SCAN_LIMITS = {
  main: 5000,
  tail: 2000,
  audit: 5000,
  substring: 2000,
  /** 兜底扫描每批取行数 */
  page: 200,
};

type ScanRow = EventRow & { conv_coverage: string };

function buildFilters(f: SearchFilters, grantEventId: number | null = null): { where: string[]; params: (string | number)[] } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  // S5 收口：凭证限定到事件时，所有查询路径（FTS、普通扫描、未索引尾部、子串扫描、
  // 分页与上下文扩展）都必须只命中该事件，不得因会话一致而扩大到整个会话。
  if (grantEventId !== null) {
    where.push('e.id=?');
    params.push(grantEventId);
  }
  if (f.sourceId !== undefined) {
    where.push('e.source_id=?');
    params.push(f.sourceId);
  }
  if (f.conversationId !== undefined) {
    where.push('e.conversation_id=?');
    params.push(f.conversationId);
  }
  if (f.projectId !== undefined) {
    where.push('c.project_id=?');
    params.push(f.projectId);
  }
  if (f.actor !== undefined) {
    where.push('e.actor=?');
    params.push(f.actor);
  }
  if (f.kind !== undefined) {
    where.push('e.kind=?');
    params.push(f.kind);
  }
  if (f.fromMs !== undefined) {
    where.push('COALESCE(e.occurred_ms,e.received_ms)>=?');
    params.push(f.fromMs);
  }
  if (f.toMs !== undefined) {
    where.push('COALESCE(e.occurred_ms,e.received_ms)<=?');
    params.push(f.toMs);
  }
  return { where, params };
}

function buildVisibility(input: SearchInput, explicitGranted: boolean): string[] {
  if (input.audit === true) return [];
  // §4.4/§13.2 E09：被遗忘控制撤销的事件不再进入普通历史检索；audit 仍可见
  const where = ['e.is_current=1', "e.phase!='staging'", "e.actor!='host_synthetic'"];
  // A17：explicitUserHistoryRequest 是授权的显式原件路径，必须能找到仍留存的原事件；
  // 普通路径继续隐藏带 forget_control 标记的事件，不得取消普通路径控制。
  if (!explicitGranted) {
    where.push("(e.extract_error IS NULL OR e.extract_error NOT LIKE 'forget_control:%')");
  }
  if (input.includeTools !== true) {
    where.push("e.actor!='tool'");
    where.push("e.kind NOT IN ('tool_call','tool_result')");
  }
  return where;
}

/** 兜底扫描：按 id 升序 keyset 扫描事件原文并逐条精确核对。 */
function scanEvents(
  db: DbAdapter,
  store: Store,
  input: SearchInput,
  extraWhere: string[],
  startId: number,
  maxScan: number,
  exclude: Set<number>,
  via: 'unindexed_tail' | 'audit_scan' | 'substring_scan',
  prepared: PreparedQuery,
  controls: PreparedControls | null,
  grantEventId: number | null = null,
): { rows: ScanRow[]; scanned: number; truncated: boolean; lastId: number | null } {
  const { where: filterWhere, params: filterParams } = buildFilters(input.filters ?? {}, grantEventId);
  const where = [...extraWhere, ...filterWhere];
  const sql = `SELECT e.*, c.coverage AS conv_coverage
    FROM events e
    JOIN conversations c ON c.source_id=e.source_id AND c.native_id=e.conversation_id
    WHERE ${where.length > 0 ? where.join(' AND ') : '1=1'} AND e.id > ?
    ORDER BY e.id ASC LIMIT ?`;
  const matched: ScanRow[] = [];
  let scanned = 0;
  // 游标续扫：nextCursor 始终基于最后实际扫描到的位置
  let truncated = false;
  let cursor = startId;
  let lastId: number | null = null;
  for (;;) {
    const remaining = maxScan - scanned;
    if (remaining <= 0) { truncated = true; break; }
    const pageSize = Math.min(SCAN_LIMITS.page, remaining);
    const rows = db.all<ScanRow>(sql, ...filterParams, cursor, pageSize) as ScanRow[];
    if (rows.length === 0) break;
    for (const row of rows) {
      scanned += 1;
      cursor = row.id;
      lastId = row.id;
      if (exclude.has(row.id)) continue;
      if (!verifyExactPrepared(row.text ?? '', prepared)) continue;
      // §4.3 统一控制过滤；audit / 显式原件路径豁免（controls 为 null 时即豁免）
      if (controls !== null && isSuppressedPrepared(controls, row)) continue;
      matched.push(row);
    }
    if (rows.length < pageSize) break;
    if (scanned >= maxScan) {
      truncated = true;
      break;
    }
  }
  void via;
  return { rows: matched, scanned, truncated, lastId };
}

export function searchHistory(db: DbAdapter, store: Store, input: SearchInput, ctx: HistoryAccessContext = {}): SearchResult {
  const { expression } = buildMatchExpression(input.query);
  if (expression.length === 0) throw invalid('query 不含可检索内容');
  const h = filterHash(input);
  const limit = input.limit ?? LIMITS.defaultPageSize;
  const scopedConversation =
    input.filters?.sourceId !== undefined && input.filters?.conversationId !== undefined
      ? { sourceId: input.filters.sourceId, conversationId: input.filters.conversationId }
      : null;
  // U08：只有精确限定单会话且全部事件 native_seq 唯一时，分页才采用宿主顺序；其余保持原确定性回退。
  const nativeOrder = scopedConversation === null
    ? false
    : conversationOrder(db, scopedConversation.sourceId, scopedConversation.conversationId).orderKnown;
  const start = input.cursor === undefined ? null : decodeCursor(input.cursor, h);
  if (nativeOrder && start !== null && start.n === undefined) throw invalid('cursor 缺少 native_seq，无法按可信会话顺序续页');

  // §4.3 统一控制过滤：普通检索与兜底扫描都不返回被遗忘控制抑制的事件；
  // audit / explicitUserHistoryRequest 是「用户要求查原件」的显式路径，仍按原规格处理。
  const access = resolveHistoryAccess(db, store, input, { ...ctx, operation: 'history_search' });
  const accessMode = access.mode;
  // H03：显式原件权限只能作用于授权凭证限定的范围，不得借此跨来源/跨会话翻查。
  if (access.mode === 'explicit_original' && ctx.principal !== 'owner' && access.grant !== undefined) {
    const grant = access.grant;
    if (grant.target_source_id === null || grant.target_conversation_id === null) {
      throw new UmcmError('UNAUTHORIZED', '显式原件授权必须限定来源与会话');
    }
    if (
      (input.filters?.sourceId !== undefined && input.filters.sourceId !== grant.target_source_id) ||
      (input.filters?.conversationId !== undefined && input.filters.conversationId !== grant.target_conversation_id)
    ) {
      throw new UmcmError('UNAUTHORIZED', '查询范围超出授权凭证限定的会话');
    }
    input = {
      ...input,
      filters: {
        ...(input.filters ?? {}),
        sourceId: grant.target_source_id,
        conversationId: grant.target_conversation_id,
      },
    };
  }
  // S5 收口：事件级凭证必须收敛全部检索路径。
  const grantEventId =
    access.mode === 'explicit_original' && ctx.principal !== 'owner' && access.grant !== undefined
      ? access.grant.target_event_id
      : null;
  // 实机首轮缺陷修复：查询规范化/技术词 span 与控制记录都是常量，预先算一次，
  // 避免逐行重复规范化与逐行查询数据库（语义不变）。
  const prepared = prepareQuery(input.query);
  const controls = input.audit === true || access.explicitGranted ? null : prepareControls(db, store);
  const visibility = buildVisibility(input, access.explicitGranted);
  const { where: filterWhere, params: filterParams } = buildFilters(input.filters ?? {}, grantEventId);
  const where = ['event_fts MATCH ?', ...visibility, ...filterWhere];
  const params: (string | number)[] = [expression, ...filterParams];

  const baseSql = `SELECT e.*, c.coverage AS conv_coverage
    FROM event_fts
    JOIN events e ON e.id=event_fts.rowid
    JOIN conversations c ON c.source_id=e.source_id AND c.native_id=e.conversation_id
    WHERE ${where.join(' AND ')}`;

  const items: SearchItem[] = [];
  let scanned = 0;
  let scanTruncated = false;
  let lastScanned: { t: number; id: number; n?: number } | null = null;
  let keyset: { t: number; id: number; n?: number } | null = start;
  let batchSize = Math.max(60, limit * 3);

  while (items.length <= limit) {
    const sql = nativeOrder
      ? keyset === null
        ? `${baseSql} ORDER BY e.native_seq ASC, e.id ASC LIMIT ?`
        : `${baseSql} AND (e.native_seq > ? OR (e.native_seq = ? AND e.id > ?))
           ORDER BY e.native_seq ASC, e.id ASC LIMIT ?`
      : keyset === null
        ? `${baseSql} ORDER BY COALESCE(e.occurred_ms,e.received_ms) ASC, e.id ASC LIMIT ?`
        : `${baseSql} AND (COALESCE(e.occurred_ms,e.received_ms) > ? OR (COALESCE(e.occurred_ms,e.received_ms) = ? AND e.id > ?))
           ORDER BY COALESCE(e.occurred_ms,e.received_ms) ASC, e.id ASC LIMIT ?`;
    const rows = db.all<ScanRow>(
      sql,
      ...(keyset === null
        ? params
        : nativeOrder
          ? [...params, keyset.n!, keyset.n!, keyset.id]
          : [...params, keyset.t, keyset.t, keyset.id]),
      batchSize,
    ) as ScanRow[];
    if (rows.length === 0) break;
    for (const row of rows) {
      scanned += 1;
      if (input.audit !== true) {
        const decision = decideEventAccess(db, store, row, {
          principal: ctx.principal === 'owner' ? 'owner' : 'adapter',
          mode: accessMode,
          includeTools: input.includeTools,
        });
        if (!decision.allowed) continue;
      }
      const text = row.text ?? '';
      if (!verifyExactPrepared(text, prepared)) continue;
      if (controls !== null && isSuppressedPrepared(controls, row)) continue;
      items.push(toItem(db, row, prepared, 'index'));
      if (items.length > limit) break;
    }
    const last = rows[rows.length - 1];
    keyset = nativeOrder
      ? { t: Number(last.occurred_ms ?? last.received_ms), id: last.id, n: Number(last.native_seq) }
      : { t: Number(last.occurred_ms ?? last.received_ms), id: last.id };
    lastScanned = keyset;
    if (rows.length < batchSize) break;
    if (scanned >= SCAN_LIMITS.main) {
      scanTruncated = true;
      break;
    }
    // 实机首轮缺陷修复：ORDER BY COALESCE(...) 无法走索引，每一批都要对全部命中行重新排序；
    // 尚无命中时按 4 倍放大批次，把重复排序次数从数十次降到个位数。
    // 放大后的批次不得超过剩余扫描预算，保证「扫描上限」与游标语义不变。
    if (items.length === 0) {
      const remaining = SCAN_LIMITS.main - scanned;
      // 剩余预算足够时放大；跨过上限的那一批保持基础批次取完（与原行为完全一致）。
      if (remaining > batchSize) batchSize = Math.min(batchSize * 4, 1000, remaining);
    }
  }

  const page = items.slice(0, limit);
  let nextCursor: string | undefined;
  if (items.length > limit) {
    // 本页已满：游标接在最后一个已返回项之后
    const last = page[page.length - 1];
    const lastRow = store.eventById(last.eventRef.eventId);
    if (lastRow !== undefined) {
      nextCursor = encodeCursor(
        h,
        Number(lastRow.occurred_ms ?? lastRow.received_ms),
        lastRow.id,
        nativeOrder ? Number(lastRow.native_seq) : undefined,
      );
    }
  } else if (scanTruncated && lastScanned !== null) {
    // 本页未满但达到扫描上限：游标接在最后实际扫描位置之后，保证可继续扫描
    nextCursor = encodeCursor(h, lastScanned.t, lastScanned.id, nativeOrder ? lastScanned.n : undefined);
  }

  const indexedIds = new Set<number>(items.map((i) => i.eventRef.eventId));

  // —— 未索引尾部披露（§6.1/§3）：不把「未索引」误报为「不存在」——
  // 实机首轮缺陷修复：只有 projectId 过滤才需要 conversations 联表（外键保证每个事件都有会话），
  // 省掉 10 万行联表开销。
  const needConvJoin = input.filters?.projectId !== undefined;
  const partialCountRow = db.get<{ n: number }>(
    `SELECT COUNT(*) n FROM events e${
      needConvJoin ? ' JOIN conversations c ON c.source_id=e.source_id AND c.native_id=e.conversation_id' : ''
    }
     WHERE e.index_partial=1${visibility.length > 0 ? ` AND ${visibility.join(' AND ')}` : ''}${
       filterWhere.length > 0 ? ` AND ${filterWhere.join(' AND ')}` : ''
     }`,
    ...filterParams,
  );
  const partialEvents = partialCountRow?.n ?? 0;

  const tailStart =
    input.tailCursor === undefined ? 0 : decodeCursor(input.tailCursor, `${h}:tail`).id;
  // 实机首轮缺陷修复：范围内没有任何未索引事件时，尾部扫描必然为空，直接跳过
  // （避免一次无意义的全表扫描；披露字段与游标语义不变）。
  const tail =
    partialEvents === 0 && input.tailCursor === undefined
      ? { rows: [] as ScanRow[], scanned: 0, truncated: false, lastId: null as number | null }
      : scanEvents(
          db,
          store,
          input,
          ['e.index_partial=1', ...visibility],
          tailStart,
          SCAN_LIMITS.tail,
          indexedIds,
          'unindexed_tail',
          prepared,
          controls,
          grantEventId,
        );
  const tailItems = tail.rows.map((r) => toItem(db, r, prepared, 'unindexed_tail'));
  const unindexedTail: UnindexedTail = {
    events: partialEvents,
    matches: tailItems.length,
    scanned: tail.scanned,
    truncated: tail.truncated,
    itemsIncluded: input.scanUnindexedTail === true,
  };
  if (input.scanUnindexedTail === true) {
    unindexedTail.items = tailItems.slice(0, limit);
  }
  // 续扫游标：本页已满接最后一个已返回项；否则接最后实际扫描位置（达到上限时必须给出）
  if (tailItems.length > limit) {
    unindexedTail.nextCursor = encodeCursor(`${h}:tail`, 0, tailItems[limit - 1].eventRef.eventId);
  } else if (tail.truncated && tail.lastId !== null) {
    unindexedTail.nextCursor = encodeCursor(`${h}:tail`, 0, tail.lastId);
  }

  // —— 审计扫描（仅所有者）：覆盖未进入发言索引的暂存/合成/工具事件与历史修订 ——
  let auditScan: AuditScan | undefined;
  if (input.audit === true) {
    const auditStart =
      input.auditCursor === undefined ? 0 : decodeCursor(input.auditCursor, `${h}:audit`).id;
    const excluded = new Set<number>([...indexedIds, ...tailItems.map((i) => i.eventRef.eventId)]);
    const audit = scanEvents(
      db,
      store,
      input,
      [],
      auditStart,
      SCAN_LIMITS.audit,
      excluded,
      'audit_scan',
      prepared,
      controls,
      grantEventId,
    );
    const auditItems = audit.rows.map((r) => toItem(db, r, prepared, 'audit_scan'));
    auditScan = {
      scanned: audit.scanned,
      truncated: audit.truncated,
      items: auditItems.slice(0, limit),
    };
    if (auditItems.length > limit) {
      auditScan.nextCursor = encodeCursor(`${h}:audit`, 0, auditItems[limit - 1].eventRef.eventId);
    } else if (audit.truncated && audit.lastId !== null) {
      auditScan.nextCursor = encodeCursor(`${h}:audit`, 0, audit.lastId);
    }
  }

  // —— §6.1 精确子串扫描：索引按整词建索引，英文子词（如 foobar 中的 foo）索引不命中，
  // 由候选正文逐条核对保证精确性。仅在索引无命中时自动兜底一次，或由请求显式开启；
  // 普通有命中的索引查询不会触发全文扫描。达到上限时给出继续游标。
  let substringScan: SubstringScan | undefined;
  let finalPage = page;
  // 审计模式由 auditScan 覆盖未入索引事件，不再自动兜底；未索引尾部由 unindexedTail 负责披露，
  // 因此子串扫描只覆盖已完整索引的事件（index_partial=0）。
  const trigger: SubstringScan['trigger'] | undefined =
    input.substringScan === true
      ? 'explicit'
      : items.length === 0 && input.audit !== true
        ? 'no_index_hit'
        : undefined;
  if (trigger !== undefined) {
    const subStart =
      input.substringCursor === undefined ? 0 : decodeCursor(input.substringCursor, `${h}:sub`).id;
    const sub = scanEvents(
      db,
      store,
      input,
      ['e.index_partial=0', ...visibility],
      subStart,
      SCAN_LIMITS.substring,
      indexedIds,
      'substring_scan',
      prepared,
      controls,
      grantEventId,
    );
    const subItems = sub.rows.map((r) => toItem(db, r, prepared, 'substring_scan'));
    substringScan = {
      trigger,
      scanned: sub.scanned,
      truncated: sub.truncated,
      matches: subItems.length,
      items: subItems.slice(0, limit),
    };
    if (subItems.length > limit) {
      substringScan.nextCursor = encodeCursor(`${h}:sub`, 0, subItems[limit - 1].eventRef.eventId);
    } else if (sub.truncated && sub.lastId !== null) {
      substringScan.nextCursor = encodeCursor(`${h}:sub`, 0, sub.lastId);
    }
    if (items.length === 0) {
      // 索引无命中时，子串扫描命中即作为本页结果返回
      finalPage = substringScan.items;
    }
  }

  const coverage = finalPage.some((i) => i.coverage === 'partial') ? 'partial' : 'unknown';
  const partialIndex = partialEvents > 0 || finalPage.some((i) => i.partialIndex);
  return {
    items: finalPage,
    nextCursor,
    coverage,
    partialIndex,
    indexCoverage: partialEvents > 0 ? 'partial' : 'complete',
    scanned,
    scanTruncated,
    // 任何辅助扫描（未索引尾部、审计、精确子串）都按主键扫描续页；只要本页披露了
    // 辅助结果，就不得冒充 native_seq 已知，即使主索引页为空也必须如实回退。
    ...(scopedConversation === null
      ? {}
      : {
          orderKnown:
            nativeOrder &&
            finalPage === page &&
            tailItems.length === 0 &&
            (auditScan?.items.length ?? 0) === 0 &&
            (substringScan?.items.length ?? 0) === 0,
        }),
    unindexedTail,
    ...(auditScan === undefined ? {} : { auditScan }),
    ...(substringScan === undefined ? {} : { substringScan }),
  };
}

function toItem(
  db: DbAdapter,
  row: EventRow & { conv_coverage?: string },
  prepared: PreparedQuery,
  matchedVia: SearchItem['matchedVia'],
): SearchItem {
  const attachments = db.all<{ native_id: string; status: string; declared_sha256: string | null }>(
    'SELECT native_id,status,declared_sha256 FROM event_attachments WHERE event_id=? ORDER BY native_id',
    row.id,
  );
  return {
    eventRef: {
      sourceId: row.source_id,
      conversationId: row.conversation_id,
      eventKey: row.event_key,
      eventId: row.id,
    },
    occurredAtMs: row.occurred_ms,
    receivedAtMs: row.received_ms,
    actor: row.actor,
    kind: row.kind,
    phase: row.phase,
    nativeType: row.native_type,
    excerpt: excerptPrepared(row.text ?? '', prepared),
    coverage: row.conv_coverage ?? 'unknown',
    partialIndex: row.index_partial === 1,
    isCurrent: row.is_current === 1,
    matchedVia,
    attachments: attachments.map((a) => ({
      nativeId: a.native_id,
      status: a.status,
      declaredSha256: a.declared_sha256,
    })),
  };
}

export type ReadMode = 'text' | 'raw' | 'context';

export type ReadInput = {
  eventRef: { sourceId: string; conversationId: string; eventKey: string; eventId: number };
  mode: ReadMode;
  offset?: number;
  maxBytes?: number;
  audit?: boolean;
  /** 用户明确要求查看原话历史：仅表达用途，必须同时提供可核验授权。 */
  explicitUserHistoryRequest?: boolean;
  /** F06：历史字段；H03 起不再构成授权（仅保留解析兼容）。 */
  explicitAuthorization?: ExplicitOriginalAuthorization;
  /** H03：显式原件查阅的授权凭证 ID。 */
  explicitGrantId?: string;
  /** E03：回读工具事件正文必须显式开启（与检索路径一致）。 */
  includeTools?: boolean;
  contextWindow?: number;
};

const READ_FIELDS = ['eventRef', 'mode', 'offset', 'maxBytes', 'audit', 'explicitUserHistoryRequest', 'explicitAuthorization', 'explicitGrantId', 'includeTools', 'contextWindow'] as const;

export function parseReadInput(raw: unknown): ReadInput {
  const obj = assertObject(raw, '请求体');
  for (const k of Object.keys(obj)) {
    if (!(READ_FIELDS as readonly string[]).includes(k)) throw invalid(`未知字段 ${k}`);
  }
  const ref = assertObject(obj.eventRef, 'eventRef');
  for (const k of Object.keys(ref)) {
    if (!['sourceId', 'conversationId', 'eventKey', 'eventId'].includes(k)) throw invalid(`eventRef 含未知字段 ${k}`);
  }
  const sourceId = ref.sourceId;
  const conversationId = ref.conversationId;
  const eventKey = ref.eventKey;
  const eventId = ref.eventId;
  if (typeof sourceId !== 'string' || typeof conversationId !== 'string' || typeof eventKey !== 'string') {
    throw invalid('eventRef 字段非法');
  }
  if (typeof eventId !== 'number' || !Number.isSafeInteger(eventId)) throw invalid('eventRef.eventId 非法');
  const mode = obj.mode === undefined ? 'text' : obj.mode;
  if (mode !== 'text' && mode !== 'raw' && mode !== 'context') throw invalid('mode 非法');
  let offset = 0;
  if (obj.offset !== undefined && obj.offset !== null) {
    if (typeof obj.offset !== 'number' || !Number.isSafeInteger(obj.offset) || obj.offset < 0) throw invalid('offset 非法');
    offset = obj.offset;
  }
  let maxBytes = 1024 * 1024;
  if (obj.maxBytes !== undefined && obj.maxBytes !== null) {
    if (typeof obj.maxBytes !== 'number' || !Number.isSafeInteger(obj.maxBytes) || obj.maxBytes < 1) {
      throw invalid('maxBytes 非法');
    }
    if (obj.maxBytes > 4 * 1024 * 1024) throw invalid('maxBytes 超过 4 MiB 上限');
    maxBytes = obj.maxBytes;
  }
  let contextWindow = 2;
  if (obj.contextWindow !== undefined && obj.contextWindow !== null) {
    if (typeof obj.contextWindow !== 'number' || !Number.isSafeInteger(obj.contextWindow) || obj.contextWindow < 0 || obj.contextWindow > 20) {
      throw invalid('contextWindow 非法');
    }
    contextWindow = obj.contextWindow;
  }
  return {
    eventRef: { sourceId, conversationId, eventKey, eventId },
    mode,
    offset,
    maxBytes,
    audit: optBool(obj.audit, 'audit'),
    explicitUserHistoryRequest: optBool(obj.explicitUserHistoryRequest, 'explicitUserHistoryRequest'),
    ...(parseExplicitAuthorization(obj.explicitAuthorization) !== undefined
      ? { explicitAuthorization: parseExplicitAuthorization(obj.explicitAuthorization) as ExplicitOriginalAuthorization }
      : {}),
    ...(parseGrantId(obj.explicitGrantId) !== undefined ? { explicitGrantId: parseGrantId(obj.explicitGrantId) as string } : {}),
    includeTools: optBool(obj.includeTools, 'includeTools'),
    contextWindow,
  };
}

export type ReadResult = {
  eventRef: ReadInput['eventRef'];
  mode: ReadMode;
  actor: string;
  kind: string;
  phase: string;
  nativeType: string;
  occurredAtMs: number | null;
  receivedAtMs: number;
  isCurrent: boolean;
  indexPartial: boolean;
  rawSha256: string;
  rawEncoding: string;
  rawLen: number;
  text?: string | null;
  rawBase64?: string;
  rawOffset?: number;
  rawReturnedBytes?: number;
  rawComplete?: boolean;
  attachments: { nativeId: string; status: string; declaredSha256: string | null; blobHash: string | null; byteLen: number | null }[];
  context?: { before: SearchItem[]; after: SearchItem[]; orderKnown: boolean };
};

export function readHistory(db: DbAdapter, store: Store, input: ReadInput, ctx: HistoryAccessContext = {}): ReadResult {
  const row = store.eventById(input.eventRef.eventId);
  // eventRef 必须核对同一行，不接受伪造组合（§10.1）
  if (
    row === undefined ||
    row.source_id !== input.eventRef.sourceId ||
    row.conversation_id !== input.eventRef.conversationId ||
    row.event_key !== input.eventRef.eventKey
  ) {
    throw new UmcmError('NOT_FOUND', '事件不存在');
  }
  // §4.3 统一遗忘控制过滤：普通读取一律抑制；audit / explicitUserHistoryRequest 是显式原件路径
  const access = resolveHistoryAccess(db, store, input, {
    ...ctx,
    principal: input.audit === true ? 'owner' : (ctx.principal ?? 'adapter'),
    operation: input.mode === 'context' ? 'context' : input.mode === 'raw' ? 'original' : 'history_read',
    target: { sourceId: row.source_id, conversationId: row.conversation_id, eventId: row.id },
  });
  // H03：未获授权的显式原件请求按普通读取处理（受控事件一律 NOT_FOUND，不泄露存在性）；
  // 授权是否成立只取决于 Core 签发并核验的凭证，与客户端提交的参数无关。
  if (
    access.mode === 'explicit_original' &&
    access.grant !== undefined &&
    ((access.grant.target_source_id !== null && row.source_id !== access.grant.target_source_id) ||
      (access.grant.target_conversation_id !== null && row.conversation_id !== access.grant.target_conversation_id) ||
      (access.grant.target_event_id !== null && row.id !== access.grant.target_event_id))
  ) {
    throw new UmcmError('NOT_FOUND', '事件不存在');
  }
  const restricted = !decideEventAccess(db, store, row, {
    principal: input.audit === true ? 'owner' : (ctx.principal ?? 'adapter'),
    mode: access.mode,
    includeTools: input.includeTools,
  }).allowed;
  if (restricted) {
    // 不向普通查询暴露受限原件，也不泄露其存在
    throw new UmcmError('NOT_FOUND', '事件不存在');
  }

  const attachments = db.all<{
    native_id: string;
    status: string;
    declared_sha256: string | null;
    blob_hash: string | null;
    byte_len: number | null;
  }>(
    'SELECT native_id,status,declared_sha256,blob_hash,byte_len FROM event_attachments WHERE event_id=? ORDER BY native_id',
    row.id,
  );

  const result: ReadResult = {
    eventRef: input.eventRef,
    mode: input.mode,
    actor: row.actor,
    kind: row.kind,
    phase: row.phase,
    nativeType: row.native_type,
    occurredAtMs: row.occurred_ms,
    receivedAtMs: row.received_ms,
    isCurrent: row.is_current === 1,
    indexPartial: row.index_partial === 1,
    rawSha256: row.raw_sha256,
    rawEncoding: row.raw_encoding,
    rawLen: row.raw_len,
    attachments: attachments.map((a) => ({
      nativeId: a.native_id,
      status: a.status,
      declaredSha256: a.declared_sha256,
      blobHash: a.blob_hash,
      byteLen: a.byte_len,
    })),
  };

  if (input.mode === 'text') {
    result.text = row.text;
    return result;
  }

  if (input.mode === 'raw') {
    const payload = db.get<{ codec: string; raw: Buffer }>(
      'SELECT codec,raw FROM event_payloads WHERE event_id=?',
      row.id,
    );
    if (payload === undefined) throw new UmcmError('ARCHIVE_CORRUPT', '事件原文缺失');
    const raw = decompressPayload(payload.codec, payload.raw as Buffer);
    const digest = createHash('sha256').update(raw).digest('hex');
    if (digest !== row.raw_sha256 || raw.length !== row.raw_len) {
      throw new UmcmError('ARCHIVE_CORRUPT', '事件原文哈希校验失败');
    }
    const slice = raw.subarray(input.offset ?? 0, (input.offset ?? 0) + (input.maxBytes ?? 1024 * 1024));
    result.rawBase64 = slice.toString('base64');
    result.rawOffset = input.offset ?? 0;
    result.rawReturnedBytes = slice.length;
    result.rawComplete = (input.offset ?? 0) + slice.length >= raw.length;
    result.text = row.text;
    return result;
  }

  // S5-M1 M12：上下文窗口改为有界读取。
  // 原实现读取整段会话全部事件再内存切片，会话增长后单次 readHistory 的内存与耗时随会话线性增长。
  // 现在先用一次聚合判定宿主顺序是否已知（与 order.orderConversationEvents 的判定条件一致），
  // 再按同一排序键做「前 window*4+4 条 / 后 window*4+4 条」的有界查询，输出语义不变。
  const window = input.contextWindow ?? 2;
  const orderStat = db.get<{ n: number; nulls: number; distinct: number }>(
    `SELECT COUNT(*) n, COALESCE(SUM(native_seq IS NULL),0) nulls, COUNT(DISTINCT native_seq) "distinct"
       FROM events WHERE source_id=? AND conversation_id=?`,
    row.source_id,
    row.conversation_id,
  );
  const nativeKnown =
    (orderStat?.n ?? 0) > 0 && (orderStat?.nulls ?? 0) === 0 && (orderStat?.distinct ?? 0) === (orderStat?.n ?? 0);
  const orderKnown = nativeKnown;
  const keyExpr = nativeKnown ? 'e.native_seq' : 'COALESCE(e.occurred_ms, e.received_ms)';
  const keyOf = (r: EventRow): number | null => nativeKnown ? r.native_seq : r.occurred_ms ?? r.received_ms;
  const filterItem = (r: EventRow & { conv_coverage: string }): SearchItem | null => {
    if (input.audit !== true) {
      const decision = decideEventAccess(db, store, r, {
        principal: ctx.principal === 'owner' ? 'owner' : 'adapter',
        mode: access.mode,
        includeTools: input.includeTools,
      });
      if (!decision.allowed) return null;
    }
    return toItem(db, r, prepareQuery(''), 'index');
  };
  // R12：固定 span 会在权限过滤较密时提前耗尽，导致窗口不足。
  // 改为按可信排序键 keyset 分批读取，直到取得 window 个可见项或数据耗尽；
  // 单批有界，应用层只保留可见窗口，不读取整段会话。
  const readWindow = (direction: 'before' | 'after'): SearchItem[] => {
    const visible: SearchItem[] = [];
    let keyValue = nativeKnown ? row.native_seq : row.occurred_ms ?? row.received_ms;
    let idValue = row.id;
    if (keyValue === null || keyValue === undefined) return [];
    const cmp = direction === 'before' ? '<' : '>';
    const ord = direction === 'before' ? 'DESC' : 'ASC';
    const BATCH_SIZE = 64;
    for (;;) {
      const batch = db.all<EventRow & { conv_coverage: string }>(
        `SELECT e.*, c.coverage AS conv_coverage FROM events e
           JOIN conversations c ON c.source_id=e.source_id AND c.native_id=e.conversation_id
          WHERE e.source_id=? AND e.conversation_id=? AND (${keyExpr}, e.id) ${cmp} (?, ?)
          ORDER BY ${keyExpr} ${ord}, e.id ${ord} LIMIT ?`,
        row.source_id, row.conversation_id, keyValue, idValue, BATCH_SIZE,
      );
      if (batch.length === 0) break;
      for (const candidate of batch) {
        const item = filterItem(candidate);
        if (item !== null) visible.push(item);
        if (visible.length >= window) break;
      }
      const last = batch[batch.length - 1]!;
      const lastKey = keyOf(last);
      if (lastKey === null) break;
      keyValue = lastKey;
      idValue = last.id;
      if (visible.length >= window || batch.length < BATCH_SIZE) break;
    }
    return direction === 'before' ? visible.reverse() : visible;
  };
  const beforeItems = readWindow('before');
  const afterItems = readWindow('after');
  // S5 收口：事件级凭证不得通过上下文扩展带出相邻事件。
  const contextBlocked = access.grant !== undefined && access.grant.target_event_id !== null;
  result.context = contextBlocked
    ? { before: [], after: [], orderKnown }
    : {
        before: beforeItems,
        after: afterItems,
        orderKnown,
      };
  result.text = row.text;
  return result;
}
