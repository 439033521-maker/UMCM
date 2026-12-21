/**
 * S5-M3.2 阶段C：可选 Embedding 生产闭环（schema 不变，派生索引独立文件）。
 *
 * 定位与边界：
 * - 默认关闭、零调用、零常驻：未配置或 enabled=false 时不构造网络请求、
 *   不启动定时器/后台任务，普通查询/管理/摄入完全走 M3.1 路径。
 * - 用户主动启用并配置通用 Embedding API（OpenAI 兼容风格）后，协调层
 *   异步预计算查询向量 → 派生索引检索版本级候选 → 注入统一候选引擎
 *   （candidates 的 embeddingPath 段做权威库复验与准入）。不在 SQLite
 *   写事务内等网络；任何失败/超时都降级回 M3.1 路径，异常不阻断普通
 *   查询、管理与摄入。
 * - 不假设聊天接口支持 embedding：Provider 只调用配置的 /embeddings 端点，
 *   能力以显式 probe（用户触发、消耗额度）或首次真实调用结果为准。
 * - 派生索引非事实权威：独立文件持久化、可重建、丢失不丢记忆；过期条目
 *   经权威库复验丢弃，删除/抑制事实不得借索引复活。
 * - 本地确定性哈希 Provider（LocalHashEmbeddingProvider）仅验工程链路，
 *   不证明语义质量；真实语义质量在无授权真实配置时标 NOT_RUN_MODEL。
 *   禁止以随机/答案向量证明质量。
 */
import { createHash } from 'node:crypto';
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, rmSync, statSync, writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import {
  InMemoryVectorIndex, SEMANTIC_NORMALIZATION_VERSION,
  type EmbeddingEmbedOptions, type EmbeddingProvider, type EmbeddingProviderIdentity,
} from './semantic';
import { normalizeText } from './tokenize';
import type { DbAdapter } from './db';
import type { Store } from './store';
import { memorySuppressionReason } from './controls';
import type {
  EmbeddingAdmissionConfig, EmbeddingCandidateHit, EmbeddingExpectedIdentity,
} from './retrieval';

export const EMBEDDING_INDEX_VERSION = 'm32-embedding-index-v1';
export const EMBEDDING_INDEX_FORMAT_VERSION = 1;
export const EMBEDDING_NORMALIZATION_VERSION = SEMANTIC_NORMALIZATION_VERSION;

/* ------------------------------ 错误分类 ------------------------------ */

export type EmbeddingErrorCategory =
  | 'disabled' | 'not_configured' | 'invalid_config'
  | 'timeout' | 'network' | 'http' | 'rate_limited' | 'auth'
  | 'bad_response' | 'dimension_mismatch' | 'invalid_vector' | 'partial'
  | 'cancelled' | 'unsupported' | 'disk' | 'corrupt_index' | 'incompatible_index';

const RETRYABLE: ReadonlySet<EmbeddingErrorCategory> = new Set([
  'timeout', 'network', 'rate_limited', 'partial',
]);

export class EmbeddingError extends Error {
  readonly category: EmbeddingErrorCategory;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  constructor(category: EmbeddingErrorCategory, message: string, opts: { httpStatus?: number; retryable?: boolean } = {}) {
    super(message);
    this.name = 'EmbeddingError';
    this.category = category;
    this.retryable = opts.retryable ?? (RETRYABLE.has(category)
      || (category === 'http' && (opts.httpStatus ?? 0) >= 500));
    if (opts.httpStatus !== undefined) this.httpStatus = opts.httpStatus;
  }
}

export function asEmbeddingError(err: unknown, fallback: EmbeddingErrorCategory = 'network'): EmbeddingError {
  if (err instanceof EmbeddingError) return err;
  const e = err as { name?: string; code?: string; message?: string } | null;
  if (e?.name === 'AbortError' || e?.code === 'ABORT_ERR') {
    return new EmbeddingError('cancelled', 'embedding request cancelled');
  }
  if (e?.code === 'ENOSPC') return new EmbeddingError('disk', 'disk full while persisting derived index');
  return new EmbeddingError(fallback, e?.message ?? String(err));
}

/* ------------------------------ 配置 ------------------------------ */

export type EmbeddingConfigInput = {
  /** 用户主动启用开关；缺省 false（默认关闭、零调用）。 */
  enabled?: boolean;
  providerId?: string;
  /** OpenAI 兼容 API 根，如 https://api.example.com/v1（请求 POST {baseUrl}/embeddings）。 */
  baseUrl?: string;
  model?: string;
  modelVersion?: string;
  /**
   * API Key 引用：`env:VAR_NAME` 在调用时从环境解析（不落盘、不入日志/诊断）；
   * 其他字符串视为字面量（仅建议程序化注入，勿写入配置文件明文）。
   */
  apiKeyRef?: string;
  /** 期望维度；Provider 返回维度与之不一致时按 dimension_mismatch 降级。0/缺省=以首次返回为准并锁定。 */
  dimension?: number;
  timeoutMs?: number;
  /** 单批最大条数（同时受 Provider maxBatch 约束，取小者）。 */
  maxBatch?: number;
  /** 单批最大字符数（粗略输入规模上限，超限自动拆批）。 */
  maxBatchChars?: number;
  /** 单条文本最大字符数，超限截断 Provider 输入并计数；内容指纹仍按完整规范文本。 */
  maxTextChars?: number;
  normalizationVersion?: string;
  /** 部分模型需要 query/document 前缀（如 e5 的 "query: "/"passage: "），由用户按模型文档配置。 */
  queryPrefix?: string;
  documentPrefix?: string;
  /** 派生索引文件路径；缺省仅内存（重启后重建）。 */
  indexPath?: string;
  /** 有界文本向量缓存条数（查询向量为主）。 */
  cacheCapacity?: number;
  /** 索引任务失败重试上限（仅可重试类别，指数退避）。 */
  maxRetries?: number;
};

export type ResolvedEmbeddingConfig = {
  enabled: boolean;
  status: 'off' | 'not_configured' | 'invalid' | 'ready';
  issues: string[];
  providerId: string;
  baseUrl: string;
  model: string;
  modelVersion: string;
  apiKeyRef: string | null;
  dimension: number;
  timeoutMs: number;
  maxBatch: number;
  maxBatchChars: number;
  maxTextChars: number;
  normalizationVersion: string;
  queryPrefix: string;
  documentPrefix: string;
  indexPath: string | null;
  cacheCapacity: number;
  maxRetries: number;
};

function clampInt(v: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

/** 纯本地配置校验（零网络）：能力检查的第一层。 */
export function resolveEmbeddingConfig(input: EmbeddingConfigInput | undefined): ResolvedEmbeddingConfig {
  const enabled = input?.enabled === true;
  const issues: string[] = [];
  const baseUrl = (input?.baseUrl ?? '').trim().replace(/\/+$/, '');
  const model = (input?.model ?? '').trim();
  if (enabled) {
    if (baseUrl.length === 0) issues.push('baseUrl missing');
    else {
      try {
        const u = new URL(baseUrl);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') issues.push('baseUrl protocol must be http/https');
      } catch { issues.push('baseUrl is not a valid URL'); }
    }
    if (model.length === 0) issues.push('model missing');
    if (input?.dimension !== undefined
      && (!Number.isInteger(input.dimension) || input.dimension < 8 || input.dimension > 16384)) {
      issues.push('dimension out of range [8,16384]');
    }
    if (input?.normalizationVersion !== undefined
      && input.normalizationVersion !== EMBEDDING_NORMALIZATION_VERSION) {
      issues.push(`unsupported normalizationVersion ${input.normalizationVersion}`);
    }
  }
  const status: ResolvedEmbeddingConfig['status'] = !enabled ? 'off'
    : issues.some((i) => i.includes('missing')) ? 'not_configured'
      : issues.length > 0 ? 'invalid' : 'ready';
  return {
    enabled,
    status,
    issues,
    providerId: (input?.providerId ?? 'openai-compatible').trim() || 'openai-compatible',
    baseUrl,
    model,
    modelVersion: (input?.modelVersion ?? model).trim() || model,
    apiKeyRef: input?.apiKeyRef?.trim() ? input.apiKeyRef.trim() : null,
    dimension: clampInt(input?.dimension, 0, 0, 16384),
    timeoutMs: clampInt(input?.timeoutMs, 8000, 100, 120000),
    maxBatch: clampInt(input?.maxBatch, 64, 1, 2048),
    maxBatchChars: clampInt(input?.maxBatchChars, 120000, 1000, 4000000),
    maxTextChars: clampInt(input?.maxTextChars, 8000, 64, 200000),
    normalizationVersion: EMBEDDING_NORMALIZATION_VERSION,
    queryPrefix: input?.queryPrefix ?? '',
    documentPrefix: input?.documentPrefix ?? '',
    indexPath: input?.indexPath?.trim() ? input.indexPath.trim() : null,
    cacheCapacity: clampInt(input?.cacheCapacity, 512, 0, 65536),
    maxRetries: clampInt(input?.maxRetries, 2, 0, 8),
  };
}

/** 解析 apiKey 引用；返回值只用于请求头，绝不写入日志/诊断/持久化。 */
export function resolveApiKey(ref: string | null, env: NodeJS.ProcessEnv = process.env): string | null {
  if (ref === null) return null;
  if (ref.startsWith('env:')) {
    const v = env[ref.slice(4)];
    return v !== undefined && v.length > 0 ? v : null;
  }
  return ref;
}

/* ------------------------------ 规范文本与指纹 ------------------------------ */

/**
 * 记忆的规范嵌入文本：subject_key + keywords + text，与 candidates 复验
 * 指纹时重构的文本完全一致。协调层索引任务与候选复验共用此口径。
 */
export function canonicalMemoryText(row: { subject_key: string; keywords_json: string; text: string }): string {
  let keywords = '';
  try {
    const parsed = JSON.parse(row.keywords_json) as unknown;
    if (Array.isArray(parsed)) keywords = parsed.filter((x) => typeof x === 'string').join(' ');
  } catch { keywords = ''; }
  return [row.subject_key, keywords, row.text].filter((x) => x.length > 0).join('\n');
}

export function normalizeForEmbedding(text: string, _version = EMBEDDING_NORMALIZATION_VERSION): string {
  return normalizeText(text).replace(/\s+/g, ' ').trim();
}

/** 内容指纹：规范化版本 + 规范文本的 SHA-256（截断 32 hex，足够区分版本内容）。 */
export function contentFingerprint(text: string, normalizationVersion = EMBEDDING_NORMALIZATION_VERSION): string {
  return createHash('sha256')
    .update(`${normalizationVersion}\u0000${normalizeForEmbedding(text, normalizationVersion)}`, 'utf8')
    .digest('hex').slice(0, 32);
}

/* ------------------------------ 向量校验 ------------------------------ */

export function validateVectors(
  vectors: unknown, expectedCount: number, expectedDimension: number,
): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new EmbeddingError('partial',
      `embedding count mismatch: expected ${expectedCount}, got ${Array.isArray(vectors) ? vectors.length : 'non-array'}`);
  }
  let dim = expectedDimension;
  const out: number[][] = [];
  for (const v of vectors) {
    if (!Array.isArray(v) || v.length === 0) {
      throw new EmbeddingError('bad_response', 'embedding entry is not a non-empty array');
    }
    if (dim === 0) dim = v.length;
    if (v.length !== dim) {
      throw new EmbeddingError('dimension_mismatch',
        `embedding dimension ${v.length} != expected ${dim}`);
    }
    let normSq = 0;
    for (const x of v) {
      if (typeof x !== 'number' || !Number.isFinite(x)) {
        throw new EmbeddingError('invalid_vector', 'embedding contains NaN/Infinity/non-number');
      }
      normSq += x * x;
    }
    if (normSq === 0) throw new EmbeddingError('invalid_vector', 'embedding is a zero vector');
    out.push(v as number[]);
  }
  return out;
}

/* ------------------------------ OpenAI 兼容 Provider ------------------------------ */

export type FetchImpl = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  signal: AbortSignal;
}) => Promise<{ status: number; text(): Promise<string> }>;

/**
 * 通用 Embedding API Provider（OpenAI 兼容风格）：
 * POST {baseUrl}/embeddings {model, input[], dimensions?}
 * → {data:[{index, embedding[]}], model, usage?}。
 * 只调用 embedding 端点，不假设聊天接口支持 embedding；能力以显式 probe
 * （用户触发）或真实调用结果为准。错误按类别分类供降级矩阵使用。
 */
export class OpenAiCompatibleEmbeddingProvider implements EmbeddingProvider {
  readonly identity: EmbeddingProviderIdentity;
  readonly maxBatch: number;
  private readonly fetchImpl: FetchImpl;
  private readonly env: NodeJS.ProcessEnv;
  /** dimension 未配置时由首次成功响应锁定，后续不一致按 dimension_mismatch 处理。 */
  private lockedDimension: number;

  constructor(
    readonly config: ResolvedEmbeddingConfig,
    opts: { fetchImpl?: FetchImpl; env?: NodeJS.ProcessEnv } = {},
  ) {
    this.maxBatch = config.maxBatch;
    this.lockedDimension = config.dimension;
    this.identity = {
      providerId: config.providerId,
      modelId: config.model,
      modelVersion: config.modelVersion,
      dimension: config.dimension,
      normalizationVersion: config.normalizationVersion,
      remote: true,
      userConfigured: config.enabled,
    };
    this.fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
    this.env = opts.env ?? process.env;
  }

  /** 实际维度（配置或首次响应锁定）；0 = 尚未知。 */
  get dimension(): number { return this.lockedDimension; }

  async embed(texts: string[], opts: EmbeddingEmbedOptions): Promise<number[][]> {
    if (!this.config.enabled) throw new EmbeddingError('disabled', 'embedding provider is disabled');
    if (this.config.status !== 'ready') {
      throw new EmbeddingError(
        this.config.status === 'not_configured' ? 'not_configured' : 'invalid_config',
        `embedding config ${this.config.status}: ${this.config.issues.join('; ')}`,
      );
    }
    if (texts.length === 0) return [];
    if (texts.length > this.maxBatch) {
      throw new EmbeddingError('invalid_config', `batch ${texts.length} exceeds maxBatch ${this.maxBatch}`);
    }
    const prefix = opts.kind === 'query' ? this.config.queryPrefix : this.config.documentPrefix;
    const input = prefix.length > 0 ? texts.map((t) => prefix + t) : texts;
    const body: Record<string, unknown> = { model: this.config.model, input };
    if (this.config.dimension > 0) body.dimensions = this.config.dimension;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    const apiKey = resolveApiKey(this.config.apiKeyRef, this.env);
    if (apiKey !== null) headers.authorization = `Bearer ${apiKey}`;

    const timeoutMs = Math.min(opts.timeoutMs > 0 ? opts.timeoutMs : this.config.timeoutMs, 120000);
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const onCallerAbort = (): void => controller.abort();
    if (opts.signal !== undefined) {
      if (opts.signal.aborted) { clearTimeout(timer); throw new EmbeddingError('cancelled', 'embedding request cancelled'); }
      opts.signal.addEventListener('abort', onCallerAbort, { once: true });
    }
    let response: { status: number; text(): Promise<string> };
    try {
      response = await this.fetchImpl(`${this.config.baseUrl}/embeddings`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: controller.signal,
      });
    } catch (err) {
      if (timedOut) throw new EmbeddingError('timeout', `embedding request timed out after ${timeoutMs}ms`);
      if (opts.signal?.aborted) throw new EmbeddingError('cancelled', 'embedding request cancelled');
      throw asEmbeddingError(err, 'network');
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onCallerAbort);
    }
    const raw = await response.text().catch(() => '');
    if (response.status === 401 || response.status === 403) {
      throw new EmbeddingError('auth', `embedding endpoint auth failed (HTTP ${response.status})`, { httpStatus: response.status });
    }
    if (response.status === 429) {
      throw new EmbeddingError('rate_limited', 'embedding endpoint rate limited (HTTP 429)', { httpStatus: 429 });
    }
    if (response.status === 404 || response.status === 405 || response.status === 501) {
      throw new EmbeddingError('unsupported',
        `embedding endpoint unsupported (HTTP ${response.status}); chat API support does not imply embedding support`,
        { httpStatus: response.status });
    }
    if (response.status < 200 || response.status >= 300) {
      throw new EmbeddingError('http', `embedding endpoint HTTP ${response.status}`, { httpStatus: response.status });
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch {
      throw new EmbeddingError('bad_response', 'embedding response is not JSON');
    }
    const data = (parsed as { data?: unknown }).data;
    if (!Array.isArray(data)) throw new EmbeddingError('bad_response', 'embedding response missing data[]');
    if (data.length !== texts.length) {
      throw new EmbeddingError('partial', `embedding partial: expected ${texts.length}, got ${data.length}`);
    }
    const ordered: unknown[] = new Array<unknown>(texts.length);
    for (const entry of data) {
      const e = entry as { index?: unknown; embedding?: unknown };
      const idx = typeof e.index === 'number' ? e.index : -1;
      if (!Number.isInteger(idx) || idx < 0 || idx >= texts.length || ordered[idx] !== undefined) {
        throw new EmbeddingError('bad_response', 'embedding response index invalid or duplicated');
      }
      ordered[idx] = e.embedding;
    }
    const vectors = validateVectors(ordered, texts.length, this.lockedDimension);
    if (this.lockedDimension === 0) {
      this.lockedDimension = (vectors[0] as number[]).length;
      this.identity.dimension = this.lockedDimension;
    }
    return vectors;
  }

  /**
   * 能力检查（显式、用户触发）：真实发送一条探针文本，消耗额度。
   * 默认关闭/未配置时零调用直接返回状态；绝不在后台自动 probe。
   */
  async probe(timeoutMs?: number): Promise<{
    ok: boolean; status: string; dimension: number; category?: EmbeddingErrorCategory; note: string;
  }> {
    if (!this.config.enabled) return { ok: false, status: 'off', dimension: 0, category: 'disabled', note: 'disabled: zero calls made' };
    if (this.config.status !== 'ready') {
      return { ok: false, status: this.config.status, dimension: 0, category: 'not_configured', note: this.config.issues.join('; ') };
    }
    try {
      const [v] = await this.embed(['umcm embedding capability probe'], {
        timeoutMs: timeoutMs ?? this.config.timeoutMs, kind: 'query',
      });
      return { ok: true, status: 'ready', dimension: (v as number[]).length, note: 'probe consumed one embedding request' };
    } catch (err) {
      const e = asEmbeddingError(err);
      return { ok: false, status: 'unavailable', dimension: this.lockedDimension, category: e.category, note: e.message };
    }
  }
}

/* ------------------------------ 本地测试 Provider ------------------------------ */

/**
 * 本地确定性哈希向量 Provider：字符 n-gram 无符号哈希。
 * **仅验工程链路**（索引/任务/持久化/准入/降级），不证明语义质量，
 * 不得用于宣称真实语义效果；真实质量标 NOT_RUN_MODEL。
 */
export class LocalHashEmbeddingProvider implements EmbeddingProvider {
  readonly identity: EmbeddingProviderIdentity;
  readonly maxBatch: number;
  readonly engineeringOnly = true;
  constructor(opts: { dimension?: number; maxBatch?: number; modelVersion?: string } = {}) {
    const dimension = clampInt(opts.dimension, 384, 8, 16384);
    this.maxBatch = clampInt(opts.maxBatch, 256, 1, 8192);
    this.identity = {
      providerId: 'local-hash-test',
      modelId: 'local-hash-ngram',
      modelVersion: opts.modelVersion ?? '1',
      dimension,
      normalizationVersion: EMBEDDING_NORMALIZATION_VERSION,
      remote: false,
      userConfigured: false,
    };
  }

  async embed(texts: string[], opts?: EmbeddingEmbedOptions): Promise<number[][]> {
    if (opts?.signal?.aborted) throw new EmbeddingError('cancelled', 'embedding request cancelled');
    const dim = this.identity.dimension;
    return texts.map((text) => {
      const v = new Float64Array(dim);
      const normalized = normalizeForEmbedding(text).replace(/[\s\p{P}\p{S}]+/gu, '');
      const add = (gram: string, weight: number): void => {
        let h = 2166136261 >>> 0;
        for (let i = 0; i < gram.length; i += 1) {
          h ^= gram.charCodeAt(i);
          h = Math.imul(h, 16777619) >>> 0;
        }
        const slot = h % dim;
        v[slot] = (v[slot] as number) + weight;
      };
      for (let n = 2; n <= 3; n += 1) {
        for (let i = 0; i + n <= normalized.length; i += 1) add(normalized.slice(i, i + n), n === 2 ? 1 : 0.6);
      }
      if (normalized.length === 1) add(normalized, 1);
      let normSq = 0;
      for (const x of v) normSq += x * x;
      const norm = Math.sqrt(normSq);
      if (norm === 0) { v[0] = 1; return Array.from(v); }
      return Array.from(v, (x) => x / norm);
    });
  }
}

/* ------------------------------ 派生索引持久化 ------------------------------ */

/**
 * 独立文件格式（非权威库新表）：
 *   magic 'UMCMEMB1' | u32le headerLen | header JSON | Float32LE 向量区 | sha256(header||vectors) 32B
 * header: {formatVersion,indexVersion,identity,createdMs,entries:[{memoryId,revision,contentFingerprint}]}
 * 写入原子化（tmp+fsync+rename）；加载校验 magic/格式/模型/维度/规范化/
 * 长度/校验和/有限性，任一失败按 corrupt/incompatible 分类，调用方重建，
 * 绝不把损坏索引当事实、绝不复活已删除事实（命中仍经权威库复验）。
 */
const INDEX_MAGIC = 'UMCMEMB1';

export type EmbeddingIndexFileHeader = {
  formatVersion: number;
  indexVersion: string;
  identity: EmbeddingProviderIdentity;
  createdMs: number;
  entries: { memoryId: string; revision: number; contentFingerprint: string | null }[];
};

export function serializeEmbeddingIndex(index: InMemoryVectorIndex, nowMs = Date.now()): Buffer {
  const { entries, vectors } = index.exportBuffers();
  const header: EmbeddingIndexFileHeader = {
    formatVersion: EMBEDDING_INDEX_FORMAT_VERSION,
    indexVersion: EMBEDDING_INDEX_VERSION,
    identity: { ...index.identity },
    createdMs: nowMs,
    entries,
  };
  const headerBuf = Buffer.from(JSON.stringify(header), 'utf8');
  const magic = Buffer.from(INDEX_MAGIC, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(headerBuf.length, 0);
  const vectorBuf = Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength);
  const checksum = createHash('sha256').update(headerBuf).update(vectorBuf).digest();
  return Buffer.concat([magic, len, headerBuf, vectorBuf, checksum]);
}

export function deserializeEmbeddingIndex(
  buf: Buffer, expected?: EmbeddingExpectedIdentity,
): InMemoryVectorIndex {
  const corrupt = (msg: string): EmbeddingError => new EmbeddingError('corrupt_index', msg);
  if (buf.length < INDEX_MAGIC.length + 4 + 32) throw corrupt('index file too small');
  if (buf.subarray(0, INDEX_MAGIC.length).toString('ascii') !== INDEX_MAGIC) throw corrupt('index magic mismatch');
  const headerLen = buf.readUInt32LE(INDEX_MAGIC.length);
  const headerStart = INDEX_MAGIC.length + 4;
  const headerEnd = headerStart + headerLen;
  if (headerLen === 0 || headerEnd + 32 > buf.length) throw corrupt('index header length invalid');
  let header: EmbeddingIndexFileHeader;
  try {
    header = JSON.parse(buf.subarray(headerStart, headerEnd).toString('utf8')) as EmbeddingIndexFileHeader;
  } catch { throw corrupt('index header is not JSON'); }
  if (header.formatVersion !== EMBEDDING_INDEX_FORMAT_VERSION) {
    throw new EmbeddingError('incompatible_index', `index formatVersion ${header.formatVersion} unsupported`);
  }
  if (header.indexVersion !== EMBEDDING_INDEX_VERSION) {
    throw new EmbeddingError('incompatible_index', `indexVersion ${header.indexVersion} != ${EMBEDDING_INDEX_VERSION}`);
  }
  const id = header.identity;
  if (id === null || typeof id !== 'object'
    || typeof id.providerId !== 'string' || typeof id.modelId !== 'string'
    || !Number.isInteger(id.dimension) || id.dimension < 8 || id.dimension > 16384
    || typeof id.normalizationVersion !== 'string' || !Array.isArray(header.entries)) {
    throw corrupt('index header identity/entries invalid');
  }
  if (expected !== undefined) {
    const mismatch = (expected.providerId !== undefined && expected.providerId !== id.providerId)
      || (expected.modelId !== undefined && expected.modelId !== id.modelId)
      || (expected.modelVersion !== undefined && expected.modelVersion !== id.modelVersion)
      || (expected.dimension !== undefined && expected.dimension > 0 && expected.dimension !== id.dimension)
      || (expected.normalizationVersion !== undefined && expected.normalizationVersion !== id.normalizationVersion)
      || (expected.indexVersion !== undefined && expected.indexVersion !== header.indexVersion);
    if (mismatch) {
      throw new EmbeddingError('incompatible_index',
        `index identity ${id.providerId}/${id.modelId}/${id.modelVersion}/dim${id.dimension} incompatible with expected (no model/dimension mixing)`);
    }
  }
  const vectorBytes = header.entries.length * id.dimension * 4;
  if (buf.length !== headerEnd + vectorBytes + 32) throw corrupt('index vector region length mismatch');
  const vectorBuf = buf.subarray(headerEnd, headerEnd + vectorBytes);
  const checksum = createHash('sha256')
    .update(buf.subarray(headerStart, headerEnd)).update(vectorBuf).digest();
  if (!checksum.equals(buf.subarray(headerEnd + vectorBytes))) throw corrupt('index checksum mismatch');
  // 复制到对齐缓冲后构造 Float32 视图（文件偏移不保证 4 字节对齐）。
  const aligned = new ArrayBuffer(vectorBytes);
  new Uint8Array(aligned).set(vectorBuf);
  const vectors = new Float32Array(aligned);
  for (let i = 0; i < vectors.length; i += 1) {
    if (!Number.isFinite(vectors[i] as number)) throw corrupt('index contains NaN/Infinity');
  }
  const seen = new Set<string>();
  const index = new InMemoryVectorIndex({ ...id });
  index.reserve(header.entries.length);
  header.entries.forEach((entry, i) => {
    if (typeof entry.memoryId !== 'string' || entry.memoryId.length === 0
      || !Number.isInteger(entry.revision) || seen.has(entry.memoryId)) {
      throw corrupt('index entry identity invalid or duplicated');
    }
    seen.add(entry.memoryId);
    index.upsert(entry.memoryId, entry.revision,
      vectors.subarray(i * id.dimension, (i + 1) * id.dimension), entry.contentFingerprint ?? null);
  });
  return index;
}

/** 原子落盘；磁盘不足等 IO 错误按 disk 分类抛出，内存索引不受影响。 */
export function saveEmbeddingIndex(index: InMemoryVectorIndex, path: string, nowMs = Date.now()): { bytes: number } {
  const buf = serializeEmbeddingIndex(index, nowMs);
  const tmp = `${path}.tmp-${process.pid}`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, buf);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* 清理失败不掩盖原错误 */ }
    throw asEmbeddingError(err, 'disk');
  }
  return { bytes: buf.length };
}

export type LoadEmbeddingIndexResult = {
  index: InMemoryVectorIndex | null;
  status: 'loaded' | 'missing' | 'corrupt' | 'incompatible';
  entries: number;
  bytes: number;
  note: string;
};

/** 加载派生索引：缺失/损坏/不兼容均不抛入召回路径，返回状态供重建决策。 */
export function loadEmbeddingIndex(
  path: string, expected?: EmbeddingExpectedIdentity,
): LoadEmbeddingIndexResult {
  if (!existsSync(path)) {
    return { index: null, status: 'missing', entries: 0, bytes: 0, note: 'derived index missing; rebuild from authoritative store' };
  }
  let buf: Buffer;
  try {
    buf = readFileSync(path);
  } catch (err) {
    const e = asEmbeddingError(err, 'disk');
    return { index: null, status: 'corrupt', entries: 0, bytes: 0, note: `index unreadable (${e.category}): ${e.message}` };
  }
  try {
    const index = deserializeEmbeddingIndex(buf, expected);
    return { index, status: 'loaded', entries: index.size, bytes: buf.length, note: 'derived index loaded; hits still revalidated against authoritative store' };
  } catch (err) {
    const e = asEmbeddingError(err, 'corrupt_index');
    return {
      index: null,
      status: e.category === 'incompatible_index' ? 'incompatible' : 'corrupt',
      entries: 0, bytes: buf.length,
      note: `${e.category}: ${e.message}; rebuild from authoritative store`,
    };
  }
}

/* ------------------------------ 无词汇重合准入 ------------------------------ */

/**
 * 缺省阈值基于本地确定性哈希测试 Provider 的实测分布（证据
 * m32c-hash-distribution.txt，384 维）：近重复改写（共享内容词）余弦
 * p10≈0.55、中位≈0.71；无关事实 p90≈0.17、max≈0.32。floor=0.30 位于
 * 负样本上界附近，noOverlapFloor=0.45 低于正样本 p10。无共享字符片段的
 * 纯改写在哈希向量下余弦≈0（无语义），故准入另要求分面/分布支持。
 * **不可迁移真实模型**：
 * 真实模型余弦分布（尤其未归一化/各向异性模型）完全不同，须以评测脚本
 * 分布报告重新校准并经 RetrievalConfig.embeddingAdmission 注入。
 */
export const DEFAULT_EMBEDDING_ADMISSION: Required<EmbeddingAdmissionConfig> = {
  floor: 0.3,
  noOverlapFloor: 0.45,
  minGap: 0.03,
  minZScore: 0.8,
};

export type EmbeddingAdmissionInput = {
  score: number;
  /** 本次 embedding 命中分布（全部候选分数，含自身）。 */
  distribution: readonly number[];
  /** 与次名不同 memory 命中的分差；无次名时为 null。 */
  gapToNext: number | null;
  /** 查询内容片段与文档的词汇重合数（0 = 无词汇重合）。 */
  lexicalOverlap: number;
  /** 分面评估分 0..1（意图/属性/实体/关系/主体/时态综合）。 */
  facetScore: number;
  facetHardMismatch: boolean;
  entityHit: boolean;
  attributeHit: boolean;
  relationHit: boolean;
  temporalMatch: boolean | null;
  /** 其他路径（lexical/subject/exact/semantic/evidence…）是否独立命中。 */
  otherPathSupport: boolean;
  intent: 'auto_recall' | 'extract_baseline' | 'explicit_query';
  config?: EmbeddingAdmissionConfig | null;
};

export type EmbeddingAdmissionAssessment = {
  admitted: boolean;
  /** 准入强度 0..1，供排序有界使用（非概率）。 */
  strength: number;
  reasons: string[];
  rejected: string[];
  zScore: number;
};

/**
 * 无词汇重合准入：不只看余弦阈值。硬分面失配（属性/关系/主体/极性/时态）
 * 一票否决 embedding 单独准入；无重合时要求高分 + （分面/实体/属性/关系
 * 支持或分布显著突出）；分布平坦（无答案风险）时抬高门槛。
 * extract_baseline 只需相关对照，门槛放宽但硬失配仍拒绝。
 */
export function assessEmbeddingAdmission(input: EmbeddingAdmissionInput): EmbeddingAdmissionAssessment {
  const cfg = { ...DEFAULT_EMBEDDING_ADMISSION, ...(input.config ?? {}) };
  const reasons: string[] = [];
  const rejected: string[] = [];
  const dist = input.distribution.filter((x) => Number.isFinite(x));
  const mean = dist.length > 0 ? dist.reduce((s, x) => s + x, 0) / dist.length : 0;
  const variance = dist.length > 0 ? dist.reduce((s, x) => s + (x - mean) ** 2, 0) / dist.length : 0;
  const std = Math.sqrt(variance);
  const zScore = std > 1e-9 ? (input.score - mean) / std : (dist.length <= 1 ? 1 : 0);
  const top = dist.length > 0 ? Math.max(...dist) : input.score;
  const flatDistribution = dist.length >= 4 && std < 0.03;
  const facetSupport = input.facetScore >= 0.55 || input.entityHit || input.attributeHit || input.relationHit;
  const distributionSupport = zScore >= cfg.minZScore
    && (input.gapToNext === null || input.gapToNext >= cfg.minGap || input.score >= top - 1e-9 && zScore >= cfg.minZScore * 1.5);

  if (input.facetHardMismatch) rejected.push('embedding:facet-hard-mismatch');
  if (!Number.isFinite(input.score) || input.score < cfg.floor) {
    rejected.push(`embedding:below-floor(${input.score.toFixed(3)}<${cfg.floor})`);
  }
  if (input.temporalMatch === false) rejected.push('embedding:temporal-mismatch');
  if (input.lexicalOverlap === 0 && !input.otherPathSupport) {
    if (input.score < cfg.noOverlapFloor) {
      rejected.push(`embedding:no-overlap-below-floor(${input.score.toFixed(3)}<${cfg.noOverlapFloor})`);
    }
    if (!facetSupport && !distributionSupport) {
      rejected.push('embedding:no-overlap-without-facet-or-distribution-support');
    }
    if (flatDistribution && !facetSupport) {
      rejected.push('embedding:flat-distribution-no-answer-risk');
    }
  }
  if (input.intent === 'auto_recall' && input.lexicalOverlap === 0 && !facetSupport
    && input.score < cfg.noOverlapFloor + 0.1) {
    // 自动召回无用户明确问题兜底：无重合无分面支持时门槛再抬一档。
    rejected.push('embedding:auto-recall-no-overlap-weak');
  }
  if (facetSupport) reasons.push('embedding:facet-support');
  if (distributionSupport) reasons.push(`embedding:distribution-z=${zScore.toFixed(2)}`);
  if (input.otherPathSupport) reasons.push('embedding:other-path-support');
  if (input.lexicalOverlap > 0) reasons.push(`embedding:lexical-overlap=${input.lexicalOverlap}`);
  const admitted = rejected.length === 0
    || (input.intent === 'extract_baseline'
      && !input.facetHardMismatch
      && Number.isFinite(input.score) && input.score >= cfg.floor * 0.8);
  const strength = Math.min(1, Math.max(0,
    0.5 * Math.min(1, Math.max(0, (input.score - cfg.floor) / Math.max(0.05, 1 - cfg.floor)))
    + 0.25 * Math.min(1, Math.max(0, zScore / 2))
    + 0.25 * input.facetScore));
  return { admitted, strength, reasons, rejected: admitted && input.intent === 'extract_baseline' ? [] : rejected, zScore };
}

/**
 * 阈值校准辅助（真实模型评测脚本用）：由正/负样本分数分布建议 floor。
 * 仅给建议值与分布统计，不自动改生产配置；校准须人工确认后注入。
 */
export function calibrateEmbeddingThresholds(
  positiveScores: readonly number[], negativeScores: readonly number[],
): {
  suggestedFloor: number; suggestedNoOverlapFloor: number;
  positive: { n: number; min: number; p10: number; median: number };
  negative: { n: number; max: number; p90: number; median: number };
  note: string;
} {
  const quantile = (xs: readonly number[], q: number): number => {
    if (xs.length === 0) return 0;
    const sorted = [...xs].sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] as number;
  };
  const posP10 = quantile(positiveScores, 0.1);
  const negP90 = quantile(negativeScores, 0.9);
  const suggestedFloor = Math.min(0.95, Math.max(0.05, (posP10 + negP90) / 2));
  return {
    suggestedFloor,
    suggestedNoOverlapFloor: Math.min(0.97, suggestedFloor + 0.12),
    positive: {
      n: positiveScores.length,
      min: positiveScores.length ? Math.min(...positiveScores) : 0,
      p10: posP10, median: quantile(positiveScores, 0.5),
    },
    negative: {
      n: negativeScores.length,
      max: negativeScores.length ? Math.max(...negativeScores) : 0,
      p90: negP90, median: quantile(negativeScores, 0.5),
    },
    note: 'suggestion only; confirm on held-out set before injecting via embeddingAdmission',
  };
}

/* ------------------------------ Embedding 服务（协调层 API） ------------------------------ */

export type EmbeddingDegradation = {
  category: EmbeddingErrorCategory | 'index_empty' | 'rebuilding' | 'model_switch';
  message: string;
  atMs: number;
};

export type EmbeddingIndexItem = {
  memoryId: string;
  revision: number;
  /** 规范嵌入文本（canonicalMemoryText 口径）。 */
  text: string;
  contentFingerprint?: string;
};

export type EmbeddingAuthoritativeEntry = {
  memoryId: string;
  revision: number;
  text?: string;
  contentFingerprint?: string;
};

export type EmbeddingPrepareResult = {
  status: 'ready' | 'degraded' | 'off' | 'not_configured';
  hits: EmbeddingCandidateHit[];
  degradation: EmbeddingDegradation | null;
  identity: EmbeddingExpectedIdentity | null;
  /** 索引覆盖：已索引条目 / 已知权威总数（未知时 total=null）。部分可用时据此观察。 */
  coverage: { indexed: number; total: number | null };
};

export type EmbeddingProcessReport = {
  processed: number;
  batches: number;
  retries: number;
  skippedStale: number;
  skippedDeleted: number;
  failed: { memoryId: string; revision: number; category: EmbeddingErrorCategory }[];
  remaining: number;
  cancelled: boolean;
  durationMs: number;
};

export type EmbeddingServiceStats = {
  providerCalls: number;
  batches: number;
  textsEmbedded: number;
  charsEmbedded: number;
  queryCalls: number;
  cacheHits: number;
  cacheMisses: number;
  cacheSize: number;
  retries: number;
  truncatedTexts: number;
  failuresByCategory: Record<string, number>;
  latencyMs: { calls: number; total: number; avg: number; max: number; last: number };
  queueDepth: number;
  indexEntries: number;
  lastDegradation: EmbeddingDegradation | null;
};

type QueueItem = EmbeddingIndexItem & { fingerprint: string; attempts: number; enqueuedMs: number };

export type EmbeddingServiceOptions = {
  config?: EmbeddingConfigInput;
  /** 显式注入 Provider（本地测试/自定义）；未注入且配置 ready 时构造 OpenAI 兼容 Provider。 */
  provider?: EmbeddingProvider;
  index?: InMemoryVectorIndex;
  fetchImpl?: FetchImpl;
  env?: NodeJS.ProcessEnv;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/**
 * 协调层入口。典型时序（自动召回/明确查询/提取前/重复发现均同）：
 *   const prep = await service.prepareQueryCandidates(queryText, 50);
 *   retrieveCandidates(db, { ..., retrieval: {
 *     embeddingPath: true, embeddingCandidates: prep.hits,
 *     embeddingDegradation: prep.degradation?.category ?? null,
 *     embeddingIdentity: prep.identity,
 *     embeddingSuppressionCheck: makeEmbeddingSuppressionCheck(db, store),
 *   }});
 * 摄入/修订后：service.enqueue([...]); void service.processQueue({currentStateOf});
 * 定期对账：service.syncAuthoritative(entries); service.persist();
 * 全部异步方法不进入 SQLite 写事务；prepare 永不抛错（降级回 M3.1）。
 */
export class EmbeddingService {
  readonly config: ResolvedEmbeddingConfig;
  private provider: EmbeddingProvider | null;
  private index: InMemoryVectorIndex | null;
  private previousIndex: InMemoryVectorIndex | null = null;
  private queue = new Map<string, QueueItem>();
  private cache = new Map<string, Float32Array>();
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private authoritativeTotal: number | null = null;
  private rebuilding = false;
  private lastDegradation: EmbeddingDegradation | null = null;
  private counters = {
    providerCalls: 0, batches: 0, textsEmbedded: 0, charsEmbedded: 0,
    queryCalls: 0, cacheHits: 0, cacheMisses: 0, retries: 0, truncatedTexts: 0,
    failuresByCategory: {} as Record<string, number>,
    latencyCalls: 0, latencyTotal: 0, latencyMax: 0, latencyLast: 0,
  };

  private readonly rawEnabled: boolean | undefined;

  constructor(opts: EmbeddingServiceOptions = {}) {
    this.rawEnabled = opts.config?.enabled;
    this.config = resolveEmbeddingConfig(opts.config);
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = opts.now ?? (() => Date.now());
    if (opts.provider !== undefined) {
      this.provider = opts.provider;
    } else if (this.config.enabled && this.config.status === 'ready') {
      this.provider = new OpenAiCompatibleEmbeddingProvider(this.config, {
        ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
        ...(opts.env !== undefined ? { env: opts.env } : {}),
      });
    } else {
      // 默认关闭/未配置：不构造 Provider、零调用、零常驻。
      this.provider = null;
    }
    this.index = opts.index ?? null;
    if (this.index !== null && this.provider !== null
      && this.provider.identity.dimension > 0
      && !this.index.compatibleWith(this.provider.identity)) {
      this.noteDegradation('incompatible_index', 'supplied index incompatible with provider identity; not searched');
      this.previousIndex = this.index;
      this.index = null;
      this.rebuilding = true;
    }
  }

  get enabled(): boolean {
    // 显式注入 Provider 即用户主动配置；配置显式 enabled=false 时仍关闭（零调用）。
    // 无 Provider 且未配置时默认关闭。
    if (this.rawEnabled === false) return false;
    return this.provider !== null;
  }

  identity(): EmbeddingProviderIdentity | null {
    return this.provider === null ? null : { ...this.provider.identity };
  }

  expectedIdentity(): EmbeddingExpectedIdentity | null {
    const id = this.identity();
    if (id === null) return null;
    return {
      providerId: id.providerId, modelId: id.modelId, modelVersion: id.modelVersion,
      indexVersion: EMBEDDING_INDEX_VERSION,
      normalizationVersion: id.normalizationVersion,
      ...(id.dimension > 0 ? { dimension: id.dimension } : {}),
    };
  }

  status(): {
    enabled: boolean; configStatus: ResolvedEmbeddingConfig['status'];
    providerId: string | null; modelId: string | null; dimension: number;
    indexEntries: number; queueDepth: number; rebuilding: boolean;
    coverage: { indexed: number; total: number | null };
    degradation: EmbeddingDegradation | null;
  } {
    return {
      enabled: this.enabled,
      configStatus: this.config.status,
      providerId: this.provider?.identity.providerId ?? null,
      modelId: this.provider?.identity.modelId ?? null,
      dimension: this.provider?.identity.dimension ?? 0,
      indexEntries: this.index?.size ?? 0,
      queueDepth: this.queue.size,
      rebuilding: this.rebuilding,
      coverage: { indexed: this.index?.size ?? 0, total: this.authoritativeTotal },
      degradation: this.lastDegradation,
    };
  }

  stats(): EmbeddingServiceStats {
    const c = this.counters;
    return {
      providerCalls: c.providerCalls, batches: c.batches,
      textsEmbedded: c.textsEmbedded, charsEmbedded: c.charsEmbedded,
      queryCalls: c.queryCalls, cacheHits: c.cacheHits, cacheMisses: c.cacheMisses,
      cacheSize: this.cache.size, retries: c.retries, truncatedTexts: c.truncatedTexts,
      failuresByCategory: { ...c.failuresByCategory },
      latencyMs: {
        calls: c.latencyCalls, total: c.latencyTotal,
        avg: c.latencyCalls > 0 ? c.latencyTotal / c.latencyCalls : 0,
        max: c.latencyMax, last: c.latencyLast,
      },
      queueDepth: this.queue.size,
      indexEntries: this.index?.size ?? 0,
      lastDegradation: this.lastDegradation,
    };
  }

  private noteDegradation(category: EmbeddingDegradation['category'], message: string): EmbeddingDegradation {
    this.lastDegradation = { category, message, atMs: this.now() };
    return this.lastDegradation;
  }

  private noteFailure(err: EmbeddingError): void {
    this.counters.failuresByCategory[err.category]
      = (this.counters.failuresByCategory[err.category] ?? 0) + 1;
    this.noteDegradation(err.category, err.message);
  }

  private ensureIndex(): InMemoryVectorIndex | null {
    if (this.index !== null) return this.index;
    const id = this.provider?.identity;
    if (id === undefined || id.dimension <= 0) return null;
    this.index = new InMemoryVectorIndex({ ...id });
    return this.index;
  }

  /** 直接访问派生索引（只读用途：规模实验/诊断）；修改须走 enqueue/remove/sync。 */
  derivedIndex(): InMemoryVectorIndex | null { return this.index; }

  /* -------- 向量计算（缓存/分批/统计） -------- */

  private cacheKey(kind: 'query' | 'memory', text: string): string {
    const id = this.provider?.identity;
    return `${id?.providerId}/${id?.modelId}/${id?.modelVersion}/${kind}/${contentFingerprint(text)}`;
  }

  async embedTexts(
    texts: string[], kind: 'query' | 'memory',
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<Float32Array[]> {
    if (!this.enabled || this.provider === null) {
      throw new EmbeddingError(this.config.enabled ? 'not_configured' : 'disabled',
        this.config.enabled ? `embedding not configured: ${this.config.issues.join('; ')}` : 'embedding disabled (default off)');
    }
    const provider = this.provider;
    const results: (Float32Array | null)[] = texts.map(() => null);
    const pending: { index: number; text: string; key: string }[] = [];
    texts.forEach((raw, i) => {
      let text = raw;
      if (text.length > this.config.maxTextChars) {
        text = text.slice(0, this.config.maxTextChars);
        this.counters.truncatedTexts += 1;
      }
      const key = this.cacheKey(kind, text);
      const cached = this.config.cacheCapacity > 0 ? this.cache.get(key) : undefined;
      if (cached !== undefined) {
        this.counters.cacheHits += 1;
        this.cache.delete(key);
        this.cache.set(key, cached);
        results[i] = cached;
      } else {
        this.counters.cacheMisses += 1;
        pending.push({ index: i, text, key });
      }
    });
    const maxBatch = Math.max(1, Math.min(this.config.maxBatch, provider.maxBatch));
    let cursor = 0;
    while (cursor < pending.length) {
      const batch: typeof pending = [];
      let chars = 0;
      while (cursor < pending.length && batch.length < maxBatch) {
        const item = pending[cursor] as (typeof pending)[number];
        if (batch.length > 0 && chars + item.text.length > this.config.maxBatchChars) break;
        batch.push(item);
        chars += item.text.length;
        cursor += 1;
      }
      const started = this.now();
      this.counters.providerCalls += 1;
      this.counters.batches += 1;
      if (kind === 'query') this.counters.queryCalls += 1;
      let vectors: number[][];
      try {
        vectors = await provider.embed(batch.map((b) => b.text), {
          timeoutMs: opts.timeoutMs ?? this.config.timeoutMs, kind,
          ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        });
        vectors = validateVectors(vectors, batch.length, provider.identity.dimension);
      } catch (err) {
        const e = asEmbeddingError(err);
        this.noteFailure(e);
        throw e;
      } finally {
        const elapsed = Math.max(0, this.now() - started);
        this.counters.latencyCalls += 1;
        this.counters.latencyTotal += elapsed;
        this.counters.latencyMax = Math.max(this.counters.latencyMax, elapsed);
        this.counters.latencyLast = elapsed;
      }
      this.counters.textsEmbedded += batch.length;
      this.counters.charsEmbedded += chars;
      if (opts.signal?.aborted) throw new EmbeddingError('cancelled','embedding cancelled');
      batch.forEach((item, j) => {
        const vector = Float32Array.from(vectors[j] as number[]);
        results[item.index] = vector;
        if (this.config.cacheCapacity > 0 && !opts.signal?.aborted) {
          this.cache.set(item.key, vector);
          while (this.cache.size > this.config.cacheCapacity) {
            const oldest = this.cache.keys().next().value as string;
            this.cache.delete(oldest);
          }
        }
      });
    }
    return results as Float32Array[];
  }

  /* -------- 查询预计算 -------- */

  /** 同步索引检索（查询向量已备时）；返回版本级命中。 */
  searchByVector(queryVector: Float32Array | readonly number[], limit: number, minScore = 0): EmbeddingCandidateHit[] {
    const index = this.index;
    if (index === null || limit <= 0) return [];
    const id = index.identity;
    return index.search(queryVector, limit, minScore).map((hit) => ({
      memoryId: hit.memoryId,
      revision: hit.revision,
      score: hit.score,
      providerId: id.providerId,
      modelId: id.modelId,
      modelVersion: id.modelVersion,
      indexVersion: EMBEDDING_INDEX_VERSION,
      normalizationVersion: id.normalizationVersion,
      dimension: id.dimension,
      contentFingerprint: hit.contentFingerprint ?? null,
    }));
  }

  /**
   * 异步协调入口：查询向量预计算 → 索引检索 → 版本级候选。
   * 永不抛错；失败/超时/未配置返回 degraded/off + 空命中，调用方回退 M3.1。
   */
  async prepareQueryCandidates(
    queryText: string, limit: number,
    opts: { timeoutMs?: number; signal?: AbortSignal; minScore?: number } = {},
  ): Promise<EmbeddingPrepareResult> {
    const coverage = { indexed: this.index?.size ?? 0, total: this.authoritativeTotal };
    if (!this.enabled || this.provider === null) {
      return {
        status: this.config.enabled ? 'not_configured' : 'off',
        hits: [],
        degradation: this.config.enabled
          ? this.noteDegradation('not_configured', this.config.issues.join('; ') || 'embedding not configured')
          : null,
        identity: this.expectedIdentity(), coverage,
      };
    }
    if (this.index === null || this.index.size === 0) {
      return {
        status: 'degraded', hits: [],
        degradation: this.noteDegradation(
          this.rebuilding ? 'rebuilding' : 'index_empty',
          this.rebuilding ? 'derived index rebuilding after model switch; partial coverage only'
            : 'derived index empty; enqueue/sync authoritative entries first'),
        identity: this.expectedIdentity(), coverage,
      };
    }
    try {
      const [queryVector] = await this.embedTexts([queryText], 'query', {
        ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      });
      const hits = this.searchByVector(queryVector as Float32Array, limit, opts.minScore ?? 0);
      return { status: 'ready', hits, degradation: null, identity: this.expectedIdentity(), coverage };
    } catch (err) {
      const e = asEmbeddingError(err);
      return {
        status: 'degraded', hits: [],
        degradation: { category: e.category, message: e.message, atMs: this.now() },
        identity: this.expectedIdentity(), coverage,
      };
    }
  }

  /* -------- 增量索引任务 -------- */

  /** 入队（去重：同 memory 只保留最新 revision；同版本同指纹重复入队忽略）。 */
  enqueue(items: readonly EmbeddingIndexItem[]): { enqueued: number; deduped: number; replaced: number } {
    let enqueued = 0;
    let deduped = 0;
    let replaced = 0;
    for (const item of items) {
      const fingerprint = item.contentFingerprint ?? contentFingerprint(item.text);
      const existing = this.queue.get(item.memoryId);
      if (existing !== undefined) {
        if (existing.revision > item.revision) { deduped += 1; continue; }
        if (existing.revision === item.revision && existing.fingerprint === fingerprint) { deduped += 1; continue; }
        replaced += 1;
      }
      const indexed = this.index?.entryMeta(item.memoryId);
      if (indexed !== undefined && indexed.revision === item.revision
        && indexed.contentFingerprint === fingerprint) {
        deduped += 1;
        continue;
      }
      this.queue.set(item.memoryId, {
        ...item, fingerprint, attempts: 0, enqueuedMs: this.now(),
      });
      enqueued += 1;
    }
    return { enqueued, deduped, replaced };
  }

  /** 删除/抑制后立即移除派生条目与待处理任务（过期索引不得复活删除事实）。 */
  removeMemory(memoryId: string): void {
    this.index?.remove(memoryId);
    this.queue.delete(memoryId);
  }

  /** revision 变化：旧版本条目与陈旧任务立即失效，新版本由 enqueue/sync 补入。 */
  noteRevisionChanged(memoryId: string, newRevision: number): void {
    const indexed = this.index?.entryMeta(memoryId);
    if (indexed !== undefined && indexed.revision !== newRevision) this.index?.remove(memoryId);
    const pending = this.queue.get(memoryId);
    if (pending !== undefined && pending.revision !== newRevision) this.queue.delete(memoryId);
  }

  /**
   * 处理队列：分批、重试（可重试类别指数退避）、取消、陈旧丢弃、部分可用。
   * currentStateOf 由协调层提供权威当前状态（同步读或已备快照）：
   * 返回 null=已删除（丢弃并清索引），undefined=未知（不拦截），
   * {revision,contentFingerprint}=当前版本（不一致丢弃陈旧结果）。
   * 网络等待期间不持有任何 SQLite 事务；批次间让出事件循环不长阻塞。
   */
  async processQueue(opts: {
    maxItems?: number;
    maxMs?: number;
    signal?: AbortSignal;
    currentStateOf?: (memoryId: string) => { revision: number; contentFingerprint?: string | null } | null | undefined;
  } = {}): Promise<EmbeddingProcessReport> {
    const started = this.now();
    const report: EmbeddingProcessReport = {
      processed: 0, batches: 0, retries: 0, skippedStale: 0, skippedDeleted: 0,
      failed: [], remaining: this.queue.size, cancelled: false, durationMs: 0,
    };
    const maxItems = opts.maxItems ?? Number.POSITIVE_INFINITY;
    const deadline = opts.maxMs !== undefined ? started + opts.maxMs : Number.POSITIVE_INFINITY;
    const staleCheck = (item: QueueItem): 'ok' | 'stale' | 'deleted' => {
      if (opts.currentStateOf === undefined) return 'ok';
      const current = opts.currentStateOf(item.memoryId);
      if (current === null) return 'deleted';
      if (current === undefined) return 'ok';
      if (current.revision !== item.revision) return 'stale';
      if (current.contentFingerprint !== undefined && current.contentFingerprint !== null
        && current.contentFingerprint !== item.fingerprint) return 'stale';
      return 'ok';
    };
    while (this.queue.size > 0 && report.processed + report.failed.length < maxItems) {
      if (opts.signal?.aborted) { report.cancelled = true; break; }
      if (this.now() >= deadline) break;
      const batchSize = Math.max(1, Math.min(
        this.config.maxBatch, this.provider?.maxBatch ?? this.config.maxBatch,
        maxItems - report.processed - report.failed.length,
      ));
      const batch: QueueItem[] = [];
      for (const item of this.queue.values()) {
        if (batch.length >= batchSize) break;
        const verdict = staleCheck(item);
        if (verdict === 'deleted') {
          this.queue.delete(item.memoryId);
          this.index?.remove(item.memoryId);
          report.skippedDeleted += 1;
          continue;
        }
        if (verdict === 'stale') {
          this.queue.delete(item.memoryId);
          report.skippedStale += 1;
          continue;
        }
        batch.push(item);
      }
      if (batch.length === 0) continue;
      report.batches += 1;
      let vectors: Float32Array[] | null = null;
      let lastError: EmbeddingError | null = null;
      for (let attempt = 0; attempt <= this.config.maxRetries; attempt += 1) {
        try {
          const remainingMs = deadline===Number.POSITIVE_INFINITY? undefined: Math.max(1, deadline-this.now());
          vectors = await this.embedTexts(batch.map((b) => b.text), 'memory', {
            ...(remainingMs!==undefined?{timeoutMs:remainingMs}:{}),
            ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
          });
          lastError = null;
          break;
        } catch (err) {
          lastError = asEmbeddingError(err);
          if (lastError.category === 'cancelled') { report.cancelled = true; break; }
          if (!lastError.retryable || attempt >= this.config.maxRetries) break;
          report.retries += 1;
          this.counters.retries += 1;
          await this.sleep(Math.min(2000, 100 * 2 ** attempt));
          if (opts.signal?.aborted) { report.cancelled = true; break; }
        }
      }
      if (report.cancelled) break;
      if (vectors === null) {
        // 批失败隔离：逐条尝试，成功者先行可用（部分可用），失败者记录待下轮。
        if (batch.length > 1 && lastError !== null && lastError.category !== 'disabled'
          && lastError.category !== 'not_configured' && lastError.category !== 'auth') {
          for (const item of batch) {
            try {
              const remMs = deadline===Number.POSITIVE_INFINITY? undefined: Math.max(1, deadline-this.now());
              const [vector] = await this.embedTexts([item.text], 'memory', {
                ...(remMs!==undefined?{timeoutMs:remMs}:{}),
                ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
              });
              if (this.upsertIfCurrent(item, vector as Float32Array, staleCheck, report)) {
                report.processed += 1;
              }
              this.queue.delete(item.memoryId);
            } catch (err) {
              const e = asEmbeddingError(err);
              item.attempts += 1;
              report.failed.push({ memoryId: item.memoryId, revision: item.revision, category: e.category });
              this.queue.delete(item.memoryId);
            }
          }
        } else {
          for (const item of batch) {
            item.attempts += 1;
            report.failed.push({
              memoryId: item.memoryId, revision: item.revision,
              category: lastError?.category ?? 'network',
            });
            this.queue.delete(item.memoryId);
          }
        }
      } else {
        batch.forEach((item, j) => {
          if (this.upsertIfCurrent(item, vectors[j] as Float32Array, staleCheck, report)) {
            report.processed += 1;
          }
          this.queue.delete(item.memoryId);
        });
      }
      if (this.queue.size > 0) await this.sleep(0);
    }
    if (this.queue.size === 0) this.rebuilding = false;
    report.remaining = this.queue.size;
    report.durationMs = Math.max(0, this.now() - started);
    return report;
  }

  private upsertIfCurrent(
    item: QueueItem, vector: Float32Array,
    staleCheck: (item: QueueItem) => 'ok' | 'stale' | 'deleted',
    report: EmbeddingProcessReport,
  ): boolean {
    // 网络返回后再验一次：等待期间 revision 变化则丢弃陈旧结果。
    const verdict = staleCheck(item);
    if (verdict === 'deleted') {
      this.index?.remove(item.memoryId);
      report.skippedDeleted += 1;
      return false;
    }
    if (verdict === 'stale') { report.skippedStale += 1; return false; }
    const index = this.ensureIndex();
    if (index === null) {
      report.failed.push({ memoryId: item.memoryId, revision: item.revision, category: 'dimension_mismatch' });
      return false;
    }
    index.upsert(item.memoryId, item.revision, vector, item.fingerprint);
    return true;
  }

  /**
   * 与权威库对账（增量，不全库重算）：删除/版本变化条目清出索引，
   * 缺失/变化条目入队（需 text），未变化条目零调用。
   */
  syncAuthoritative(entries: readonly EmbeddingAuthoritativeEntry[]): {
    total: number; unchanged: number; enqueued: number; removed: number; missingText: number;
  } {
    this.authoritativeTotal = entries.length;
    const authoritative = new Map(entries.map((e) => [e.memoryId, e]));
    let removed = 0;
    if (this.index !== null) {
      for (const meta of this.index.entryMetas()) {
        const current = authoritative.get(meta.memoryId);
        if (current === undefined || current.revision !== meta.revision
          || (current.contentFingerprint !== undefined
            && current.contentFingerprint !== meta.contentFingerprint)) {
          this.index.remove(meta.memoryId);
          removed += 1;
        }
      }
    }
    for (const [memoryId, item] of [...this.queue.entries()]) {
      const current = authoritative.get(memoryId);
      if (current === undefined || current.revision !== item.revision) this.queue.delete(memoryId);
    }
    let unchanged = 0;
    let missingText = 0;
    const toEnqueue: EmbeddingIndexItem[] = [];
    for (const entry of entries) {
      const fingerprint = entry.contentFingerprint
        ?? (entry.text !== undefined ? contentFingerprint(entry.text) : undefined);
      const indexed = this.index?.entryMeta(entry.memoryId);
      if (indexed !== undefined && indexed.revision === entry.revision
        && (fingerprint === undefined || indexed.contentFingerprint === fingerprint)) {
        unchanged += 1;
        continue;
      }
      if (entry.text === undefined) { missingText += 1; continue; }
      toEnqueue.push({
        memoryId: entry.memoryId, revision: entry.revision, text: entry.text,
        ...(fingerprint !== undefined ? { contentFingerprint: fingerprint } : {}),
      });
    }
    const { enqueued } = this.enqueue(toEnqueue);
    return { total: entries.length, unchanged, enqueued, removed, missingText };
  }

  /**
   * 模型切换：旧索引保留但不再检索（不混模型/维度），新索引从空重建；
   * 待处理任务保留（版本身份不变），缓存清空。重建期间部分可用：
   * 已完成批次可检索，coverage 反映进度。
   */
  switchProvider(provider: EmbeddingProvider): { previousEntries: number; status: 'rebuilding' } {
    const previousEntries = this.index?.size ?? 0;
    this.previousIndex = this.index;
    this.index = null;
    this.provider = provider;
    this.cache.clear();
    for (const item of this.queue.values()) item.attempts = 0;
    this.rebuilding = true;
    this.noteDegradation('model_switch',
      `model switched to ${provider.identity.providerId}/${provider.identity.modelId}; derived index rebuilding, previous index not searched`);
    this.ensureIndex();
    return { previousEntries, status: 'rebuilding' };
  }

  /* -------- 持久化与中断恢复 -------- */

  /** 落盘派生索引；失败（磁盘不足等）降级记录，不抛错、不影响内存检索。 */
  persist(path?: string): { ok: boolean; bytes: number; degradation: EmbeddingDegradation | null } {
    const target = path ?? this.config.indexPath;
    if (target === null || this.index === null) {
      return { ok: false, bytes: 0, degradation: this.noteDegradation('disk', 'no indexPath configured or index empty') };
    }
    try {
      const { bytes } = saveEmbeddingIndex(this.index, target, this.now());
      return { ok: true, bytes, degradation: null };
    } catch (err) {
      const e = asEmbeddingError(err, 'disk');
      return { ok: false, bytes: 0, degradation: this.noteDegradation(e.category, e.message) };
    }
  }

  /** 启动恢复：加载派生索引（损坏/不兼容则标记重建）；丢失不丢记忆。 */
  loadPersisted(path?: string): LoadEmbeddingIndexResult {
    const target = path ?? this.config.indexPath;
    if (target === null) {
      return { index: null, status: 'missing', entries: 0, bytes: 0, note: 'no indexPath configured' };
    }
    const result = loadEmbeddingIndex(target, this.expectedIdentity() ?? undefined);
    if (result.index !== null) {
      this.index = result.index;
      this.rebuilding = false;
    } else {
      this.rebuilding = true;
      this.noteDegradation(
        result.status === 'incompatible' ? 'incompatible_index' : 'corrupt_index', result.note);
    }
    return result;
  }

  /** 队列快照（中断恢复）：含规范文本，须与索引文件同等保护；或仅身份后靠 sync 补文本。 */
  exportQueue(includeText = true): string {
    return JSON.stringify({
      version: 1,
      items: [...this.queue.values()].map((item) => ({
        memoryId: item.memoryId, revision: item.revision,
        ...(includeText ? { text: item.text } : {}),
        contentFingerprint: item.fingerprint,
      })),
    });
  }

  importQueue(snapshot: string): { imported: number; skippedNoText: number } {
    let parsed: { items?: unknown };
    try { parsed = JSON.parse(snapshot) as { items?: unknown }; } catch {
      throw new EmbeddingError('corrupt_index', 'queue snapshot is not JSON');
    }
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    let imported = 0;
    let skippedNoText = 0;
    for (const raw of items) {
      const item = raw as Partial<EmbeddingIndexItem>;
      if (typeof item.memoryId !== 'string' || typeof item.revision !== 'number') continue;
      if (typeof item.text !== 'string') { skippedNoText += 1; continue; }
      const r = this.enqueue([{
        memoryId: item.memoryId, revision: item.revision, text: item.text,
        ...(typeof item.contentFingerprint === 'string'
          ? { contentFingerprint: item.contentFingerprint } : {}),
      }]);
      imported += r.enqueued;
    }
    return { imported, skippedNoText };
  }
}

/**
 * 删除/抑制复验注入构造器（协调层持有 db/store 时使用）：
 * candidates 的 embedding 路径对每个命中调用，true=已抑制丢弃。
 */
export function makeEmbeddingSuppressionCheck(
  db: DbAdapter, store: Store,
): (row: { id: string; scope: string; scope_id: string; subject_key: string; text: string }) => boolean {
  return (row) => memorySuppressionReason(db, store, {
    scope: row.scope, scope_id: row.scope_id, subject_key: row.subject_key, text: row.text,
  }) !== null;
}

/** 索引文件体积观察（积压/资源报告用）；不存在返回 null。 */
export function embeddingIndexFileBytes(path: string): number | null {
  try { return statSync(path).size; } catch { return null; }
}
