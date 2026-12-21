import { UmcmError, invalid } from './errors';

export const API_VERSION = 1;
export const ENVELOPE_VERSION = 1;

/** §2.2 首版默认上限（工程起点，非已测最佳）。 */
export const LIMITS = {
  maxEventsPerBatch: 64,
  maxBatchDecodedBytes: 8 * 1024 * 1024,
  maxSingleEventBytes: 4 * 1024 * 1024,
  /** §2.2 显式导入路径的单事件上限（受控上传，流式校验） */
  maxImportEventBytes: 64 * 1024 * 1024,
  maxIndexBytesPerEvent: 64 * 1024,
  gzipMinBytes: 4096,
  maxAttachmentBytes: 64 * 1024 * 1024,
  maxTotalAttachmentBytes: 2 * 1024 * 1024 * 1024,
  maxPageSize: 100,
  defaultPageSize: 20,
} as const;

export const EVENT_KINDS = [
  'user_message',
  'assistant_message',
  'tool_call',
  'tool_result',
  'turn_end',
  'compaction',
  'usage',
  'host_other',
] as const;
export type EventKind = (typeof EVENT_KINDS)[number];

export const ACTORS = ['human', 'assistant', 'tool', 'host_synthetic', 'unknown'] as const;
export type Actor = (typeof ACTORS)[number];

export const PHASES = ['visible', 'internal', 'staging'] as const;
export type Phase = (typeof PHASES)[number];

export const RAW_ENCODINGS = ['source_bytes', 'canonical_json'] as const;
export type RawEncoding = (typeof RAW_ENCODINGS)[number];

export const INGEST_MODES = ['live', 'backfill', 'historical_import'] as const;
export type IngestMode = (typeof INGEST_MODES)[number];

export type AttachmentRef = { nativeId: string; sha256?: string; mime?: string; size?: number };

export type EventEnvelope = {
  v: 1;
  sourceId: string;
  conversationId: string;
  eventKey: string;
  nativeSeq?: number;
  turnKey?: string;
  occurredAtMs?: number | null;
  supersedesEventKey?: string;
  kind: string;
  actor: Actor;
  phase: Phase;
  text?: string | null;
  rawEncoding: RawEncoding;
  rawBase64: string;
  rawSha256: string;
  nativeType: string;
  attachments?: AttachmentRef[];
};

export type IngestBatch = {
  v: 1;
  sourceId: string;
  conversationId: string;
  batchId: string;
  events: EventEnvelope[];
  checkpoint?: string;
  checkpointBase?: string | null;
  mode: IngestMode;
};

export type CommittedItem = {
  eventKey: string;
  eventId: number | null;
  status: 'new' | 'duplicate' | 'suppressed' | 'conflict';
  conflictId?: number;
};

export type IngestReceipt = {
  batchId: string;
  /**
   * A04：本次提交所在数据库身份（meta.db_id）。恢复／切换／换实例后会变化，
   * 适配器据此作废持久化的 eventKey → eventId 映射，避免写操作授权引用过期事件。
   */
  dbId: string;
  /**
   * A04：数据库历史代次。普通重启保持不变；恢复旧备份或切换数据根后改变。
   * 适配器据此作废跨代次的 eventKey → eventId 映射并重新对账游标，
   * 不得通过 PID、启动时间或临时连接推断回滚。
   */
  restoreEpoch: string;
  committed: CommittedItem[];
  checkpoint?: string;
  checkpointStatus: 'advanced' | 'unchanged' | 'conflict';
  archiveCoverage: 'complete_range' | 'partial' | 'unknown';
};

export type EventRef = {
  sourceId: string;
  conversationId: string;
  eventKey: string;
  eventId: number;
};

const ID_RE = /^[^\u0000-\u001f]{1,512}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function requireString(obj: Record<string, unknown>, field: string, max = 512): string {
  const v = obj[field];
  if (typeof v !== 'string' || v.length === 0) throw invalid(`字段 ${field} 必须是非空字符串`);
  if (v.length > max) throw invalid(`字段 ${field} 超过长度上限 ${max}`);
  if (field.endsWith('Id') || field.endsWith('Key') || field === 'eventKey') {
    if (!ID_RE.test(v)) throw invalid(`字段 ${field} 含非法字符`);
  }
  return v;
}

function optionalString(obj: Record<string, unknown>, field: string, max = 512): string | undefined {
  if (obj[field] === undefined || obj[field] === null) return undefined;
  return requireString(obj, field, max);
}

function optionalInt(obj: Record<string, unknown>, field: string): number | undefined {
  const v = obj[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw invalid(`字段 ${field} 必须是安全整数`);
  return v;
}

function requireEnum<T extends string>(obj: Record<string, unknown>, field: string, allowed: readonly T[]): T {
  const v = obj[field];
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw invalid(`字段 ${field} 取值非法`);
  }
  return v as T;
}

function rejectUnknown(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw invalid(`${where} 含未知字段 ${k}`);
  }
}

const ENVELOPE_FIELDS = [
  'v', 'sourceId', 'conversationId', 'eventKey', 'nativeSeq', 'turnKey', 'occurredAtMs',
  'supersedesEventKey', 'kind', 'actor', 'phase', 'text', 'rawEncoding', 'rawBase64',
  'rawSha256', 'nativeType', 'attachments',
] as const;

const BATCH_FIELDS = [
  'v', 'sourceId', 'conversationId', 'batchId', 'events', 'checkpoint', 'checkpointBase', 'mode',
] as const;

/** 校验并归一化 EventEnvelope；不触碰数据库。 */
export type ImportEnvelope = Omit<EventEnvelope, 'rawBase64'>;

/** §2.2 显式导入信封：元数据来自查询参数，原文字节由请求体流式提供，故不含 rawBase64。 */
export function parseImportEnvelope(
  raw: Record<string, unknown>,
  sourceId: string,
  conversationId: string,
): ImportEnvelope {
  if (raw.v !== undefined && raw.v !== ENVELOPE_VERSION) {
    throw new UmcmError('API_VERSION_UNSUPPORTED', '事件版本不受支持');
  }
  const eventKey = requireString(raw, 'eventKey');
  const kind = requireEnum(raw, 'kind', EVENT_KINDS);
  const actor = requireEnum(raw, 'actor', ACTORS);
  const phase = requireEnum(raw, 'phase', PHASES);
  const rawEncoding = requireEnum(raw, 'rawEncoding', RAW_ENCODINGS);
  const nativeType = requireString(raw, 'nativeType', 256);
  const rawSha256 = requireString(raw, 'rawSha256', 64);
  if (!SHA256_RE.test(rawSha256)) throw new UmcmError('INVALID_HASH', 'rawSha256 必须是 64 位小写十六进制');
  const text = raw.text === undefined || raw.text === null ? null : requireString(raw, 'text');
  const supersedesEventKey = optionalString(raw, 'supersedesEventKey');
  if (supersedesEventKey === eventKey) throw invalid('事件不能修订自身');
  let attachments: AttachmentRef[] | undefined;
  if (raw.attachments !== undefined && raw.attachments !== null) {
    if (!Array.isArray(raw.attachments)) throw invalid('attachments 必须是数组');
    if (raw.attachments.length > 64) throw invalid('单事件附件引用超过 64 条');
    attachments = raw.attachments.map((a) => {
      if (!isPlainObject(a)) throw invalid('附件引用必须是对象');
      rejectUnknown(a, ['nativeId', 'sha256', 'mime', 'size'], '附件引用');
      const nativeId = requireString(a, 'nativeId');
      const sha256 = optionalString(a, 'sha256', 64);
      if (sha256 !== undefined && !SHA256_RE.test(sha256)) {
        throw new UmcmError('INVALID_HASH', '附件声明 sha256 非法');
      }
      const size = optionalInt(a, 'size');
      if (size !== undefined && size < 0) throw invalid('附件 size 不能为负');
      return { nativeId, sha256, mime: optionalString(a, 'mime', 256), size };
    });
  }
  return {
    v: 1,
    sourceId,
    conversationId,
    eventKey,
    nativeSeq: optionalInt(raw, 'nativeSeq'),
    turnKey: optionalString(raw, 'turnKey'),
    occurredAtMs: raw.occurredAtMs === undefined ? undefined : raw.occurredAtMs === null ? null : optionalInt(raw, 'occurredAtMs'),
    supersedesEventKey,
    kind,
    actor,
    phase,
    text,
    rawEncoding,
    rawSha256,
    nativeType,
    attachments,
  };
}

export function parseEnvelope(raw: unknown, batchSourceId: string, batchConversationId: string): EventEnvelope {
  if (!isPlainObject(raw)) throw invalid('事件必须是 JSON 对象');
  rejectUnknown(raw, ENVELOPE_FIELDS, '事件');
  if (raw.v !== ENVELOPE_VERSION) throw new UmcmError('API_VERSION_UNSUPPORTED', '事件版本不受支持');
  const sourceId = requireString(raw, 'sourceId');
  if (sourceId !== batchSourceId) throw invalid('事件 sourceId 与批次不一致');
  const conversationId = requireString(raw, 'conversationId');
  if (conversationId !== batchConversationId) throw invalid('事件 conversationId 与批次不一致');
  const eventKey = requireString(raw, 'eventKey');
  const kind = requireEnum(raw, 'kind', EVENT_KINDS);
  const actor = requireEnum(raw, 'actor', ACTORS);
  const phase = requireEnum(raw, 'phase', PHASES);
  const rawEncoding = requireEnum(raw, 'rawEncoding', RAW_ENCODINGS);
  const nativeType = requireString(raw, 'nativeType', 256);
  const rawSha256 = requireString(raw, 'rawSha256', 64);
  if (!SHA256_RE.test(rawSha256)) throw new UmcmError('INVALID_HASH', 'rawSha256 必须是 64 位小写十六进制');
  const rawBase64 = requireString(raw, 'rawBase64', 8 * 1024 * 1024 * 2);
  const text = raw.text === undefined || raw.text === null ? null : requireString(raw, 'text', 8 * 1024 * 1024);
  const supersedesEventKey = optionalString(raw, 'supersedesEventKey');
  if (supersedesEventKey === eventKey) throw invalid('事件不能修订自身');

  let attachments: AttachmentRef[] | undefined;
  if (raw.attachments !== undefined && raw.attachments !== null) {
    if (!Array.isArray(raw.attachments)) throw invalid('attachments 必须是数组');
    if (raw.attachments.length > 64) throw invalid('单事件附件引用超过 64 条');
    attachments = raw.attachments.map((a) => {
      if (!isPlainObject(a)) throw invalid('附件引用必须是对象');
      rejectUnknown(a, ['nativeId', 'sha256', 'mime', 'size'], '附件引用');
      const nativeId = requireString(a, 'nativeId');
      const sha256 = optionalString(a, 'sha256', 64);
      if (sha256 !== undefined && !SHA256_RE.test(sha256)) {
        throw new UmcmError('INVALID_HASH', '附件声明 sha256 非法');
      }
      const size = optionalInt(a, 'size');
      if (size !== undefined && size < 0) throw invalid('附件 size 不能为负');
      return { nativeId, sha256, mime: optionalString(a, 'mime', 256), size };
    });
  }

  return {
    v: 1,
    sourceId,
    conversationId,
    eventKey,
    nativeSeq: optionalInt(raw, 'nativeSeq'),
    turnKey: optionalString(raw, 'turnKey'),
    occurredAtMs: raw.occurredAtMs === undefined ? undefined : (raw.occurredAtMs === null ? null : optionalInt(raw, 'occurredAtMs')),
    supersedesEventKey,
    kind,
    actor,
    phase,
    text,
    rawEncoding,
    rawBase64,
    rawSha256,
    nativeType,
    attachments,
  };
}

export function parseBatch(raw: unknown): IngestBatch {
  if (!isPlainObject(raw)) throw invalid('请求体必须是 JSON 对象');
  rejectUnknown(raw, BATCH_FIELDS, '批次');
  if (raw.v !== ENVELOPE_VERSION) throw new UmcmError('API_VERSION_UNSUPPORTED', '批次版本不受支持');
  const sourceId = requireString(raw, 'sourceId');
  const conversationId = requireString(raw, 'conversationId');
  const batchId = requireString(raw, 'batchId');
  const mode = requireEnum(raw, 'mode', INGEST_MODES);
  const eventsRaw = raw.events;
  if (!Array.isArray(eventsRaw)) throw invalid('events 必须是数组');
  if (eventsRaw.length === 0) throw invalid('events 不能为空');
  if (eventsRaw.length > LIMITS.maxEventsPerBatch) {
    throw new UmcmError('PAYLOAD_TOO_LARGE', `单批事件超过 ${LIMITS.maxEventsPerBatch} 条上限`);
  }
  const events = eventsRaw.map((e) => parseEnvelope(e, sourceId, conversationId));
  const seen = new Set<string>();
  for (const e of events) {
    if (seen.has(e.eventKey)) throw invalid(`批内重复 event_key：${e.eventKey}`);
    seen.add(e.eventKey);
  }
  const checkpoint = raw.checkpoint === undefined || raw.checkpoint === null ? undefined : requireString(raw, 'checkpoint', 4096);
  let checkpointBase: string | null | undefined;
  if (raw.checkpointBase === undefined) checkpointBase = undefined;
  else if (raw.checkpointBase === null) checkpointBase = null;
  else checkpointBase = requireString(raw, 'checkpointBase', 4096);
  return { v: 1, sourceId, conversationId, batchId, events, checkpoint, checkpointBase, mode };
}

/** 事件是否属于真人可提取候选（§2.3 第3步）。 */
export function isHumanCandidate(e: EventEnvelope): boolean {
  return e.actor === 'human' && e.phase === 'visible';
}

export function isSearchableByDefault(e: { actor: string; phase: string; kind: string }): boolean {
  return e.phase !== 'staging' && e.actor !== 'host_synthetic';
}
