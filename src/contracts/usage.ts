import { invalid } from './errors';
import { assertObject, optInt, optString, rejectUnknown, reqEnum, reqId, reqString } from './validate';

/**
 * §10.1 POST /v1/usage 冻结接口字段：
 * sourceId、requestKey、attemptKey、granularity、revision、category、rawUsage、normalized、status、rateVersion。
 * normalized 的形状由本文件定义（冻结 SQL 没有 normalized 列，整包保存在 raw_json）。
 */
export type UsageGranularity = 'attempt' | 'aggregate';
export type UsageStatus = 'reserved' | 'final' | 'partial' | 'unknown' | 'not_sent';
export type FieldSemantics = 'verified' | 'unverified';

export type UsageNormalized = {
  provider?: string | null;
  model?: string | null;
  occurredAtMs?: number | null;
  /** 未缓存输入；未知必须为 null，不得写 0。 */
  uncachedIn?: number | null;
  cachedIn?: number | null;
  cacheWrite?: number | null;
  outTokens?: number | null;
  /** 仅在 fieldSemantics='verified' 时由 Core 计算；否则一律 null。 */
  totalIn?: number | null;
  currency?: string | null;
  /** provider 字段语义是否已核实；未核实不得计算缓存命中与总输入。 */
  fieldSemantics?: FieldSemantics;
  /** cache_write 是否与 uncached/cached 重叠；未知（缺省/null）时不计入总输入。 */
  cacheWriteOverlaps?: boolean | null;
  /** 该逻辑请求声明的物理尝试数（仅用于判断物理覆盖是否完整）。 */
  attemptsDeclared?: number | null;
  /** 物理覆盖完整性是否可证明；unverified 时聚合与物理分别展示。 */
  attemptCoverage?: FieldSemantics;
  /** 已确认的附加请求费用（整数微单位）。 */
  extraCostMicros?: number | null;
};

export type UsageIngestRequest = {
  sourceId: string;
  requestKey: string;
  attemptKey: string;
  granularity: UsageGranularity;
  revision: number;
  category: string;
  rawUsage: Record<string, unknown>;
  normalized: UsageNormalized;
  status: UsageStatus;
  rateVersion?: string;
};

const TOP_FIELDS = [
  'sourceId', 'requestKey', 'attemptKey', 'granularity', 'revision', 'category',
  'rawUsage', 'normalized', 'status', 'rateVersion',
] as const;

const NORMALIZED_FIELDS = [
  'provider', 'model', 'occurredAtMs', 'uncachedIn', 'cachedIn', 'cacheWrite', 'outTokens', 'totalIn',
  'currency', 'fieldSemantics', 'cacheWriteOverlaps', 'attemptsDeclared', 'attemptCoverage', 'extraCostMicros',
] as const;

/** S2 提取账本专用类别：POST /v1/usage 不得写入，避免出现第二套提取账本。 */
export const RESERVED_CATEGORY = 'extraction';

export const AGGREGATE_ATTEMPT_KEY = '@aggregate';

function optToken(obj: Record<string, unknown>, field: string): number | null | undefined {
  const v = obj[field];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw invalid(`normalized.${field} 必须是非负安全整数或 null（未知不得写 0 以外的替代值）`);
  }
  return v;
}

function optNullableString(obj: Record<string, unknown>, field: string, max: number): string | null | undefined {
  const v = obj[field];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'string' || v.length === 0 || v.length > max) {
    throw invalid(`normalized.${field} 必须是非空字符串（≤${max}）或 null`);
  }
  return v;
}

function optNullableBool(obj: Record<string, unknown>, field: string): boolean | null | undefined {
  const v = obj[field];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== 'boolean') throw invalid(`normalized.${field} 必须是布尔值或 null`);
  return v;
}

export function parseUsageNormalized(raw: unknown): UsageNormalized {
  const obj = assertObject(raw, 'normalized');
  rejectUnknown(obj, NORMALIZED_FIELDS, 'usage.normalized');
  const out: UsageNormalized = {};
  const provider = optNullableString(obj, 'provider', 128);
  if (provider !== undefined) out.provider = provider;
  const model = optNullableString(obj, 'model', 128);
  if (model !== undefined) out.model = model;
  const occurredAtMs = optInt(obj, 'occurredAtMs');
  if (occurredAtMs !== undefined) out.occurredAtMs = occurredAtMs;
  for (const f of ['uncachedIn', 'cachedIn', 'cacheWrite', 'outTokens', 'totalIn', 'extraCostMicros'] as const) {
    const v = optToken(obj, f);
    if (v !== undefined) out[f] = v;
  }
  const currency = optNullableString(obj, 'currency', 8);
  if (currency !== undefined) out.currency = currency;
  if (obj.fieldSemantics !== undefined && obj.fieldSemantics !== null) {
    out.fieldSemantics = reqEnum(obj, 'fieldSemantics', ['verified', 'unverified'] as const);
  }
  const overlaps = optNullableBool(obj, 'cacheWriteOverlaps');
  if (overlaps !== undefined) out.cacheWriteOverlaps = overlaps;
  const declared = optToken(obj, 'attemptsDeclared');
  if (declared !== undefined) {
    if (declared !== null && declared < 1) throw invalid('normalized.attemptsDeclared 必须 ≥1 或 null');
    out.attemptsDeclared = declared;
  }
  if (obj.attemptCoverage !== undefined && obj.attemptCoverage !== null) {
    out.attemptCoverage = reqEnum(obj, 'attemptCoverage', ['verified', 'unverified'] as const);
  }
  return out;
}

export function parseUsageIngestRequest(raw: unknown): UsageIngestRequest {
  const obj = assertObject(raw, '请求体');
  rejectUnknown(obj, TOP_FIELDS, 'usage');
  const sourceId = reqId(obj, 'sourceId', 512);
  const requestKey = reqId(obj, 'requestKey', 256);
  const attemptKey = reqId(obj, 'attemptKey', 256);
  const granularity = reqEnum(obj, 'granularity', ['attempt', 'aggregate'] as const);
  if (granularity === 'aggregate' && attemptKey !== AGGREGATE_ATTEMPT_KEY) {
    throw invalid('granularity=aggregate 时 attemptKey 必须是 @aggregate');
  }
  if (granularity === 'attempt' && attemptKey === AGGREGATE_ATTEMPT_KEY) {
    throw invalid('granularity=attempt 时 attemptKey 不得为 @aggregate');
  }
  const revision = optInt(obj, 'revision');
  if (revision === undefined || revision < 1) throw invalid('revision 必须是 ≥1 的安全整数');
  const category = reqString(obj, 'category', 64);
  if (category === RESERVED_CATEGORY) {
    throw invalid(`category=${RESERVED_CATEGORY} 由 S2 提取账本专用，POST /v1/usage 不接受`);
  }
  const rawUsage = assertObject(obj.rawUsage, 'rawUsage');
  const normalized = parseUsageNormalized(obj.normalized);
  const status = reqEnum(obj, 'status', ['reserved', 'final', 'partial', 'unknown', 'not_sent'] as const);
  const rateVersion = optString(obj, 'rateVersion', 64);
  return {
    sourceId,
    requestKey,
    attemptKey,
    granularity,
    revision,
    category,
    rawUsage,
    normalized,
    status,
    ...(rateVersion !== undefined ? { rateVersion } : {}),
  };
}

/** 稳定序列化（键排序），用于同 revision 内容比较。 */
export function stableStringify(value: unknown): string {
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        out[k] = walk((v as Record<string, unknown>)[k]);
      }
      return out;
    }
    return v;
  };
  return JSON.stringify(walk(value));
}
