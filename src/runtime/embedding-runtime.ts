/**
 * S5-M3.2 整合 D2：Embedding 运行时接线（协调层）。
 *
 * 定位与纪律：
 * - 默认关闭、零调用、零常驻、零网络：未在 config.json 的 `embedding`
 *   段显式 enabled=true（或环境变量 UMCM_EMBEDDING_ENABLED=1）时，本模块
 *   不构造 Provider、不启动定时器、不读派生索引文件，四入口完全走既有
 *   M3.1 路径（prepareEntrance 返回 retrieval=undefined，调用方不传参）。
 * - 用户主动启用后：启动 loadPersisted（损坏/不兼容不阻启动）→
 *   syncAuthoritative 对账 → 有界异步 processQueue；记忆创建/修订/删除/
 *   抑制后经 notify* 增量入队/移除，网络等待不在 SQLite 写事务内，
 *   不阻塞摄入与写入回执；周期与关闭时 persist 派生索引。
 * - 四入口（自动召回 / 明确记忆查询 / 提取前相关检索 / 重复候选发现）
 *   统一走 prepareEntrance → prepareQueryCandidates → RetrievalConfig
 *   注入统一候选引擎（candidates 的 embedding 段做权威复验与准入）。
 *   外部（Provider）耗时与 Core 耗时分别记录在入口诊断中；任何失败
 *   降级回基础路径，prepareEntrance 永不抛错。
 * - apiKey 只允许 env 引用（config 中 apiKeyRef 必须是 `env:VAR_NAME`，
 *   或环境变量 UMCM_EMBEDDING_API_KEY / UMCM_EMBEDDING_API_KEY_ENV）；
 *   配置文件中的明文 apiKey / 字面量 apiKeyRef 一律拒绝并记录 issue，
 *   密钥不落盘、不入日志/诊断/状态响应。
 * - 派生索引非事实权威：独立文件（默认 <dataRoot>/state/embedding-index.bin），
 *   可重建；删除/抑制事实经 removeMemory + 权威复验不得复活。
 * - 真实模型语义质量未验证：NOT_RUN_MODEL（见 docs/embedding.md）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import type { DbAdapter } from '../core/db';
import type { Store } from '../core/store';
import {
  EmbeddingError, EmbeddingService, OpenAiCompatibleEmbeddingProvider,
  asEmbeddingError, canonicalMemoryText, contentFingerprint,
  makeEmbeddingSuppressionCheck, resolveEmbeddingConfig,
  type EmbeddingConfigInput, type EmbeddingPrepareResult,
  type FetchImpl, type ResolvedEmbeddingConfig,
} from '../core/embedding';
import type { EmbeddingProvider } from '../core/semantic';
import type { EmbeddingAdmissionConfig, RetrievalConfig } from '../core/retrieval';
import { retrieveCandidates } from '../core/candidates';
import { memorySearch, type MemorySearchResult } from '../core/retrieve';
import {
  getMemory, memoryView, scanDuplicates,
  type DuplicateGovernanceItem, type MemoryRow,
} from '../core/memory';
import { buildMemorySuppressionIndex } from '../core/controls';
import { memoryEligible } from '../core/validity';
import { observationCandidates, observationCurrentEligible, primeObservationCandidates, relatedMaintenanceForHits, type CandidateInput, type RelatedMaintenanceOptions } from '../core/observation';
import { evidenceIdentities } from '../core/evidence-identity';
import { assessFactPair } from '../core/merge';
import { conversationScopeId } from '../core/identity';
import type { CallerScopeContext } from '../core/scope-access';
import type { MemorySearchRequest } from '../contracts/memory';
import type { Logger } from './logger';

export type EmbeddingEntrance =
  | 'auto_recall' | 'explicit_query' | 'extract_baseline' | 'duplicate_discovery'
  | 'observation_candidates';

export type EntranceDiagnostics = {
  entrance: EmbeddingEntrance;
  status: 'off' | 'not_configured' | 'ready' | 'degraded';
  /** 外部 Provider 预计算耗时（查询向量 + 索引检索）；关闭时为 0。 */
  externalMs: number;
  /** Core 同步耗时（候选引擎/计划/扫描）；由 runEntrance 或调用方回填。 */
  coreMs: number | null;
  hits: number;
  degradationCategory: string | null;
  coverage: { indexed: number; total: number | null };
  atMs: number;
};

export type EntranceAggregate = {
  calls: number;
  degraded: number;
  externalMsTotal: number;
  externalMsMax: number;
  coreMsTotal: number;
  coreMsMax: number;
  last: EntranceDiagnostics | null;
};

export type EmbeddingRuntimeConfig = {
  input: EmbeddingConfigInput;
  admission: EmbeddingAdmissionConfig | null;
  /** 单次入口查询的外部预算（超时降级，不拖住召回）。 */
  queryTimeoutMs: number;
  /** prepareQueryCandidates 候选上限。 */
  candidateLimit: number;
  /** 每轮 processQueue 的有界预算。 */
  processMaxItems: number;
  processMaxMs: number;
  /** 周期 persist 间隔；0 = 只在队列排空/关闭时 persist。 */
  persistIntervalMs: number;
  /** 重复发现每轮最多对多少条记忆做 embedding 查询。 */
  duplicateQueryLimit: number;
  issues: string[];
};

const CONFIG_STRING_FIELDS = [
  'providerId', 'baseUrl', 'model', 'modelVersion', 'queryPrefix', 'documentPrefix', 'indexPath',
] as const;
const CONFIG_NUMBER_FIELDS = [
  'dimension', 'timeoutMs', 'maxBatch', 'maxBatchChars', 'maxTextChars', 'cacheCapacity', 'maxRetries',
] as const;
const RUNTIME_NUMBER_FIELDS = [
  'queryTimeoutMs', 'candidateLimit', 'processMaxItems', 'processMaxMs',
  'persistIntervalMs', 'duplicateQueryLimit',
] as const;
const ADMISSION_FIELDS = ['floor', 'noOverlapFloor', 'minGap', 'minZScore'] as const;
const API_KEY_REF_RE = /^env:[A-Za-z_][A-Za-z0-9_]*$/;

function clamp(v: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(v)));
}

function envBool(v: string | undefined): boolean | undefined {
  if (v === undefined) return undefined;
  const s = v.trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes' || s === 'on') return true;
  if (s === '0' || s === 'false' || s === 'no' || s === 'off') return false;
  return undefined;
}

function envInt(v: string | undefined): number | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? Math.floor(n) : undefined;
}

/**
 * 解析 Embedding 配置：config.json 的 `embedding` 段 + UMCM_EMBEDDING_*
 * 环境变量覆盖（环境优先）。纯本地解析、零网络；非法字段记录 issue 并
 * 忽略该字段，绝不阻断 Core 启动（配置错误只让 Embedding 降级/关闭）。
 */
export function loadEmbeddingRuntimeConfig(opts: {
  dataRoot: string;
  configFile?: string;
  env?: NodeJS.ProcessEnv;
  /** 程序化注入（测试/嵌入方）；优先于文件与环境。 */
  override?: Partial<EmbeddingRuntimeConfig> & { input?: EmbeddingConfigInput };
}): EmbeddingRuntimeConfig {
  const env = opts.env ?? process.env;
  const issues: string[] = [];
  const input: EmbeddingConfigInput = {};
  const runtimeNums: Record<string, number> = {};
  let admission: EmbeddingAdmissionConfig | null = null;

  let section: Record<string, unknown> = {};
  if (opts.configFile !== undefined && existsSync(opts.configFile)) {
    try {
      const raw = JSON.parse(readFileSync(opts.configFile, 'utf8')) as Record<string, unknown>;
      if (raw.embedding !== undefined) {
        if (typeof raw.embedding === 'object' && raw.embedding !== null && !Array.isArray(raw.embedding)) {
          section = raw.embedding as Record<string, unknown>;
        } else {
          issues.push('embedding 配置段必须是对象，已忽略');
        }
      }
    } catch {
      issues.push('config.json 无法解析，Embedding 使用默认关闭');
    }
  }

  const known = new Set<string>([
    'enabled', 'apiKeyRef', 'admission',
    ...CONFIG_STRING_FIELDS, ...CONFIG_NUMBER_FIELDS, ...RUNTIME_NUMBER_FIELDS,
  ]);
  for (const key of Object.keys(section)) {
    if (key === 'apiKey') {
      issues.push('embedding.apiKey 明文禁止写入配置文件，已忽略；请改用 apiKeyRef: "env:VAR_NAME"');
    } else if (!known.has(key)) {
      issues.push(`embedding.${key} 未知字段，已忽略`);
    }
  }
  if (section.enabled !== undefined) {
    if (typeof section.enabled === 'boolean') input.enabled = section.enabled;
    else issues.push('embedding.enabled 必须是布尔值，已忽略（默认关闭）');
  }
  for (const f of CONFIG_STRING_FIELDS) {
    const v = section[f];
    if (v === undefined) continue;
    if (typeof v === 'string') input[f] = v;
    else issues.push(`embedding.${f} 必须是字符串，已忽略`);
  }
  for (const f of CONFIG_NUMBER_FIELDS) {
    const v = section[f];
    if (v === undefined) continue;
    if (typeof v === 'number' && Number.isFinite(v)) input[f] = v;
    else issues.push(`embedding.${f} 必须是数值，已忽略`);
  }
  for (const f of RUNTIME_NUMBER_FIELDS) {
    const v = section[f];
    if (v === undefined) continue;
    if (typeof v === 'number' && Number.isFinite(v)) runtimeNums[f] = v;
    else issues.push(`embedding.${f} 必须是数值，已忽略`);
  }
  if (section.apiKeyRef !== undefined) {
    if (typeof section.apiKeyRef === 'string' && API_KEY_REF_RE.test(section.apiKeyRef.trim())) {
      input.apiKeyRef = section.apiKeyRef.trim();
    } else {
      issues.push('embedding.apiKeyRef 只接受 env:VAR_NAME 引用，字面量密钥已拒绝');
    }
  }
  if (section.admission !== undefined) {
    if (typeof section.admission === 'object' && section.admission !== null && !Array.isArray(section.admission)) {
      const rawAdm = section.admission as Record<string, unknown>;
      const adm: EmbeddingAdmissionConfig = {};
      for (const f of ADMISSION_FIELDS) {
        const v = rawAdm[f];
        if (v === undefined) continue;
        const max = f === 'minZScore' ? 10 : 1;
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max) adm[f] = v;
        else issues.push(`embedding.admission.${f} 超出范围 [0,${max}]，已忽略`);
      }
      if (Object.keys(adm).length > 0) admission = adm;
    } else {
      issues.push('embedding.admission 必须是对象，已忽略');
    }
  }

  // 环境变量覆盖（部署时注入；密钥只经 env，不落盘）。
  const envEnabled = envBool(env.UMCM_EMBEDDING_ENABLED);
  if (envEnabled !== undefined) input.enabled = envEnabled;
  const envStrings: [string, (typeof CONFIG_STRING_FIELDS)[number]][] = [
    ['UMCM_EMBEDDING_PROVIDER_ID', 'providerId'],
    ['UMCM_EMBEDDING_BASE_URL', 'baseUrl'],
    ['UMCM_EMBEDDING_MODEL', 'model'],
    ['UMCM_EMBEDDING_MODEL_VERSION', 'modelVersion'],
    ['UMCM_EMBEDDING_INDEX_PATH', 'indexPath'],
  ];
  for (const [name, field] of envStrings) {
    const v = env[name];
    if (v !== undefined && v.trim() !== '') input[field] = v.trim();
  }
  const envNums: [string, (typeof CONFIG_NUMBER_FIELDS)[number]][] = [
    ['UMCM_EMBEDDING_DIMENSION', 'dimension'],
    ['UMCM_EMBEDDING_TIMEOUT_MS', 'timeoutMs'],
    ['UMCM_EMBEDDING_MAX_BATCH', 'maxBatch'],
  ];
  for (const [name, field] of envNums) {
    const v = envInt(env[name]);
    if (v !== undefined) input[field] = v;
  }
  const queryTimeoutEnv = envInt(env.UMCM_EMBEDDING_QUERY_TIMEOUT_MS);
  if (queryTimeoutEnv !== undefined) runtimeNums.queryTimeoutMs = queryTimeoutEnv;
  if (env.UMCM_EMBEDDING_API_KEY_ENV !== undefined && env.UMCM_EMBEDDING_API_KEY_ENV.trim() !== '') {
    const name = env.UMCM_EMBEDDING_API_KEY_ENV.trim();
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) input.apiKeyRef = `env:${name}`;
    else issues.push('UMCM_EMBEDDING_API_KEY_ENV 不是合法环境变量名，已忽略');
  } else if (env.UMCM_EMBEDDING_API_KEY !== undefined && env.UMCM_EMBEDDING_API_KEY !== '') {
    // 密钥本身只存在于进程环境；配置里只保存引用名。
    input.apiKeyRef = 'env:UMCM_EMBEDDING_API_KEY';
  }

  if (input.indexPath === undefined || input.indexPath.trim() === '') {
    input.indexPath = join(opts.dataRoot, 'state', 'embedding-index.bin');
  } else if (!isAbsolute(input.indexPath)) {
    input.indexPath = join(opts.dataRoot, input.indexPath);
  }

  const resolved: EmbeddingRuntimeConfig = {
    input,
    admission,
    queryTimeoutMs: clamp(runtimeNums.queryTimeoutMs, 3000, 50, 120000),
    candidateLimit: clamp(runtimeNums.candidateLimit, 50, 1, 500),
    processMaxItems: clamp(runtimeNums.processMaxItems, 256, 1, 100000),
    processMaxMs: clamp(runtimeNums.processMaxMs, 30000, 100, 600000),
    persistIntervalMs: clamp(runtimeNums.persistIntervalMs, 60000, 0, 86400000),
    duplicateQueryLimit: clamp(runtimeNums.duplicateQueryLimit, 50, 1, 500),
    issues,
  };
  if (opts.override !== undefined) {
    const { input: overrideInput, ...rest } = opts.override;
    Object.assign(resolved, rest);
    if (overrideInput !== undefined) resolved.input = { ...resolved.input, ...overrideInput };
    if (resolved.input.indexPath !== undefined && !isAbsolute(resolved.input.indexPath)) {
      resolved.input.indexPath = join(opts.dataRoot, resolved.input.indexPath);
    }
  }
  return resolved;
}

export type EmbeddingRuntimeOptions = {
  config: EmbeddingRuntimeConfig;
  /** config.json 路径；提供时 enable/disable 的配置变更原子写回（不含密钥）。 */
  configFile?: string;
  /** 显式注入 Provider（本地测试/自定义）；注入即视为用户主动配置。 */
  provider?: EmbeddingProvider;
  fetchImpl?: FetchImpl;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  now?: () => number;
};

type AuthoritativeRow = MemoryRow;

export class EmbeddingRuntime {
  private cfg: EmbeddingRuntimeConfig;
  private resolved: ResolvedEmbeddingConfig;
  private provider: EmbeddingProvider | null;
  private readonly injectedProvider: boolean;
  private service: EmbeddingService | null = null;
  private desiredEnabled: boolean;
  private persistTimer: NodeJS.Timeout | null = null;
  private processing = false;
  private processScheduled = false;
  private syncScheduled = false;
  private idleWaiters: (() => void)[] = [];
  private readonly now: () => number;
  private lastSync: { atMs: number; total: number; enqueued: number; removed: number; unchanged: number } | null = null;
  private lastPersist: { atMs: number; ok: boolean; bytes: number } | null = null;
  private lastLoad: { status: string; entries: number; note: string } | null = null;
  private readonly entrances = new Map<EmbeddingEntrance, EntranceAggregate>();
  private stopped=false;
  private entranceInflight=0;
  private entranceControllers=new Set<AbortController>();
  private processController: AbortController|null=null;
  static readonly MAX_ENTRANCE_CONCURRENCY=2;

  constructor(
    private readonly db: DbAdapter,
    private readonly store: Store,
    private readonly opts: EmbeddingRuntimeOptions,
  ) {
    this.cfg = opts.config;
    this.now = opts.now ?? (() => Date.now());
    this.injectedProvider = opts.provider !== undefined;
    this.provider = opts.provider ?? null;
    this.desiredEnabled = this.cfg.input.enabled === true || this.injectedProvider;
    this.resolved = resolveEmbeddingConfig({ ...this.cfg.input, enabled: this.desiredEnabled });
    if (this.desiredEnabled) this.buildService();
  }

  /** 是否真正可调用 Provider（启用且配置就绪/已注入）。 */
  get enabled(): boolean {
    return this.service !== null && this.service.enabled;
  }

  get desired(): boolean {
    return this.desiredEnabled;
  }

  private buildService(): void {
    this.resolved = resolveEmbeddingConfig({ ...this.cfg.input, enabled: true });
    if (this.provider === null) {
      if (this.resolved.status !== 'ready') {
        this.service = null;
        return;
      }
      this.provider = new OpenAiCompatibleEmbeddingProvider(this.resolved, {
        ...(this.opts.fetchImpl !== undefined ? { fetchImpl: this.opts.fetchImpl } : {}),
        ...(this.opts.env !== undefined ? { env: this.opts.env } : {}),
      });
    }
    this.service = new EmbeddingService({
      config: { ...this.cfg.input, enabled: true },
      provider: this.provider,
    });
  }

  private log(level: 'info' | 'warn' | 'error', code: string, fields: Record<string, unknown> = {}): void {
    try {
      this.opts.logger?.log(level, code, fields as never);
    } catch {
      /* 日志失败不影响业务 */
    }
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  /**
   * 启动挂载：loadPersisted（损坏不阻启动）→ syncAuthoritative 对账 →
   * 有界异步 processQueue → 周期 persist 定时器（仅启用时存在）。
   * 关闭时零动作（不读索引文件、不起定时器、不调用 Provider）。
   */
  start(): { started: boolean; loadStatus: string | null } {
    this.stopped=false;
    if (!this.enabled || this.service === null) return { started: false, loadStatus: null };
    try {
      const loaded = this.service.loadPersisted();
      this.lastLoad = { status: loaded.status, entries: loaded.entries, note: loaded.note };
      if (loaded.status === 'corrupt' || loaded.status === 'incompatible') {
        this.log('warn', 'embedding_index_rebuild', { status: loaded.status, note: loaded.note });
      }
    } catch (err) {
      // loadPersisted 设计上不抛错；防御性兜底，绝不阻启动。
      this.lastLoad = { status: 'corrupt', entries: 0, note: err instanceof Error ? err.message : 'load failed' };
      this.log('warn', 'embedding_index_load_failed', { detail: this.lastLoad.note });
    }
    try {
      this.syncNow();
    } catch (err) {
      this.log('warn', 'embedding_sync_failed', { detail: err instanceof Error ? err.message : 'sync failed' });
    }
    this.scheduleProcess();
    this.startPersistTimer();
    return { started: true, loadStatus: this.lastLoad?.status ?? null };
  }

  stop(): void {
    this.stopped=true;
    for(const c of this.entranceControllers) { try{c.abort();}catch{} }
    try{this.processController?.abort();}catch{}
    if (this.persistTimer !== null) { clearInterval(this.persistTimer); this.persistTimer = null; }
    this.persistNow();
  }

  private startPersistTimer(): void {
    if (this.persistTimer !== null || this.cfg.persistIntervalMs <= 0) return;
    this.persistTimer = setInterval(() => this.persistNow(), this.cfg.persistIntervalMs);
    this.persistTimer.unref();
  }

  persistNow(): { ok: boolean; bytes: number } {
    if (this.service === null || !this.enabled) return { ok: false, bytes: 0 };
    if (this.service.status().indexEntries === 0) return { ok: false, bytes: 0 };
    const r = this.service.persist();
    this.lastPersist = { atMs: this.now(), ok: r.ok, bytes: r.bytes };
    if (!r.ok) this.log('warn', 'embedding_persist_failed', { detail: r.degradation?.message ?? 'persist failed' });
    return { ok: r.ok, bytes: r.bytes };
  }

  /* ------------------------------ 配置开关 ------------------------------ */

  /**
   * 启用/禁用（owner 管理入口）。enable 可携带非敏感配置覆盖
   * （baseUrl/model/dimension/timeoutMs/maxBatch/apiKeyRef=env:NAME 等），
   * 写回 config.json 的 embedding 段（原子写、0600、不含密钥明文）；
   * 身份字段变化时重建 Provider 并经 loadPersisted 不兼容判定触发重建，
   * 不混模型/维度。配置不就绪时如实返回 not_configured/invalid，
   * 基础能力不受影响。
   */
  setEnabled(enabled: boolean, configPatch?: Record<string, unknown>): {
    persisted: boolean;
    status: ReturnType<EmbeddingRuntime['status']>;
  } {
    const issues: string[] = [];
    if (configPatch !== undefined) {
      const patch: EmbeddingConfigInput = {};
      for (const [key, value] of Object.entries(configPatch)) {
        if (key === 'apiKey') {
          issues.push('apiKey 明文禁止提交，请使用 apiKeyRef: "env:VAR_NAME"');
        } else if (key === 'apiKeyRef') {
          if (typeof value === 'string' && API_KEY_REF_RE.test(value.trim())) patch.apiKeyRef = value.trim();
          else issues.push('apiKeyRef 只接受 env:VAR_NAME 引用');
        } else if ((CONFIG_STRING_FIELDS as readonly string[]).includes(key)) {
          if (typeof value === 'string') (patch as Record<string, unknown>)[key] = value;
          else issues.push(`${key} 必须是字符串`);
        } else if ((CONFIG_NUMBER_FIELDS as readonly string[]).includes(key)) {
          if (typeof value === 'number' && Number.isFinite(value)) (patch as Record<string, unknown>)[key] = value;
          else issues.push(`${key} 必须是数值`);
        } else if ((RUNTIME_NUMBER_FIELDS as readonly string[]).includes(key)) {
          if (typeof value === 'number' && Number.isFinite(value)) {
            (this.cfg as unknown as Record<string, unknown>)[key] = value;
          } else issues.push(`${key} 必须是数值`);
        } else if (key === 'admission' && typeof value === 'object' && value !== null) {
          const adm: EmbeddingAdmissionConfig = {};
          for (const f of ADMISSION_FIELDS) {
            const v = (value as Record<string, unknown>)[f];
            if (typeof v === 'number' && Number.isFinite(v)) adm[f] = v;
          }
          this.cfg.admission = Object.keys(adm).length > 0 ? adm : null;
        } else {
          issues.push(`未知配置字段 ${key}`);
        }
      }
      const identityChanged = ['providerId', 'baseUrl', 'model', 'modelVersion', 'dimension', 'apiKeyRef']
        .some((f) => (patch as Record<string, unknown>)[f] !== undefined
          && (patch as Record<string, unknown>)[f] !== (this.cfg.input as Record<string, unknown>)[f]);
      this.cfg.input = { ...this.cfg.input, ...patch };
      if (identityChanged && !this.injectedProvider) this.provider = null;
      this.cfg.issues = [...this.cfg.issues.filter((i) => !issues.includes(i)), ...issues];
    }

    if (!enabled) {
      this.stopped=true; for(const c of this.entranceControllers){try{c.abort();}catch{}} try{this.processController?.abort();}catch{}
      this.persistNow();
      this.desiredEnabled = false;
      this.service = null;
      if (this.persistTimer !== null) {
        clearInterval(this.persistTimer);
        this.persistTimer = null;
      }
    } else {
      this.desiredEnabled = true; this.stopped=false;
      this.buildService();
      if (this.enabled) this.start();
    }
    this.cfg.input.enabled = enabled;
    const persisted = this.writeConfigSection();
    return { persisted, status: this.status() };
  }

  /** 把当前 embedding 配置写回 config.json（保留其他段；密钥永不写入）。 */
  private writeConfigSection(): boolean {
    const file = this.opts.configFile;
    if (file === undefined) return false;
    try {
      let raw: Record<string, unknown> = {};
      if (existsSync(file)) {
        try {
          raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
        } catch {
          raw = {};
        }
      }
      const { indexPath: _indexPath, ...rest } = this.cfg.input;
      raw.embedding = {
        ...rest,
        ...(this.cfg.admission !== null ? { admission: this.cfg.admission } : {}),
        queryTimeoutMs: this.cfg.queryTimeoutMs,
        candidateLimit: this.cfg.candidateLimit,
        processMaxItems: this.cfg.processMaxItems,
        processMaxMs: this.cfg.processMaxMs,
        persistIntervalMs: this.cfg.persistIntervalMs,
        duplicateQueryLimit: this.cfg.duplicateQueryLimit,
      };
      mkdirSync(dirname(file), { recursive: true });
      const tmp = `${file}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify(raw, null, 2), { mode: 0o600 });
      renameSync(tmp, file);
      return true;
    } catch (err) {
      this.log('warn', 'embedding_config_write_failed', { detail: err instanceof Error ? err.message : 'write failed' });
      return false;
    }
  }

  /** 模型切换（程序化）：旧索引不再检索，新索引对账重建，部分可用。 */
  switchProvider(provider: EmbeddingProvider): { ok: boolean; previousEntries: number } {
    this.provider = provider;
    if (this.service === null) {
      this.desiredEnabled = true;
      this.buildService();
      if (this.enabled) this.start();
      return { ok: this.enabled, previousEntries: 0 };
    }
    const r = this.service.switchProvider(provider);
    this.syncNow();
    this.scheduleProcess();
    return { ok: true, previousEntries: r.previousEntries };
  }

  /** 重建派生索引：switchProvider(同一 Provider) 清空检索面后对账重算。 */
  rebuild(): { ok: boolean; reason?: string; status: ReturnType<EmbeddingRuntime['status']> } {
    if (!this.enabled || this.service === null || this.provider === null) {
      return { ok: false, reason: this.desiredEnabled ? 'not_configured' : 'disabled', status: this.status() };
    }
    this.service.switchProvider(this.provider);
    this.syncNow();
    this.scheduleProcess();
    return { ok: true, status: this.status() };
  }

  /** 显式 probe（仅 owner 主动触发才调用 Provider，消耗一次额度）。 */
  async probe(): Promise<{
    ok: boolean; status: string; dimension: number; externalMs: number;
    category?: string; note: string;
  }> {
    if (!this.desiredEnabled) {
      return { ok: false, status: 'off', dimension: 0, externalMs: 0, category: 'disabled', note: 'disabled: zero calls made' };
    }
    if (!this.enabled || this.service === null) {
      return {
        ok: false, status: this.resolved.status, dimension: 0, externalMs: 0,
        category: 'not_configured', note: this.resolved.issues.join('; ') || 'embedding not configured',
      };
    }
    const started = this.now();
    try {
      const [v] = await this.service.embedTexts(['umcm embedding capability probe'], 'query', {
        timeoutMs: this.cfg.queryTimeoutMs,
      });
      return {
        ok: true, status: 'ready', dimension: v?.length ?? 0,
        externalMs: Math.max(0, this.now() - started),
        note: 'probe consumed one embedding request',
      };
    } catch (err) {
      const e = err instanceof EmbeddingError ? err : asEmbeddingError(err);
      return {
        ok: false, status: 'unavailable', dimension: this.service.status().dimension,
        externalMs: Math.max(0, this.now() - started), category: e.category, note: e.message,
      };
    }
  }

  /* ------------------------------ 对账与增量索引 ------------------------------ */

  private authoritativeEntries(): { memoryId: string; revision: number; text: string }[] {
    const suppression = buildMemorySuppressionIndex(this.db, this.store);
    const rows = this.db.all<AuthoritativeRow>(
      "SELECT * FROM memories WHERE status='active' ORDER BY id ASC",
    );
    return rows
      .filter((row) => !suppression.suppressed(row))
      .map((row) => ({ memoryId: row.id, revision: row.revision, text: canonicalMemoryText(row) }));
  }

  /** 与权威库对账（增量）：删除/抑制/版本变化清出，缺失/变化入队。 */
  syncNow(): { ok: boolean; total: number; enqueued: number; removed: number; unchanged: number } {
    if (!this.enabled || this.service === null) {
      return { ok: false, total: 0, enqueued: 0, removed: 0, unchanged: 0 };
    }
    const entries = this.authoritativeEntries();
    const r = this.service.syncAuthoritative(entries);
    this.lastSync = {
      atMs: this.now(), total: r.total, enqueued: r.enqueued,
      removed: r.removed, unchanged: r.unchanged,
    };
    if (r.enqueued > 0) this.scheduleProcess();
    return { ok: true, total: r.total, enqueued: r.enqueued, removed: r.removed, unchanged: r.unchanged };
  }

  /** 控制变更等批量影响后合并对账（异步，不阻塞调用方）。 */
  scheduleSync(): void {
    if (!this.enabled || this.syncScheduled) return;
    this.syncScheduled = true;
    setImmediate(() => {
      this.syncScheduled = false;
      try {
        this.syncNow();
      } catch (err) {
        this.log('warn', 'embedding_sync_failed', { detail: err instanceof Error ? err.message : 'sync failed' });
      }
      this.checkIdle();
    });
  }

  /**
   * 记忆写入后钩子（创建/修订/删除/抑制/确认/归并后由协调层调用）：
   * 读权威当前行判定——不存在/非 active/被抑制 → removeMemory（防复活）；
   * 否则 noteRevisionChanged + enqueue 规范文本。异步有界处理，
   * 不阻塞摄入与写事务；关闭时零动作。永不抛错。
   */
  notifyMemoryIds(memoryIds: readonly (string | undefined | null)[]): void {
    if (!this.enabled || this.service === null) return;
    try {
      const suppression = buildMemorySuppressionIndex(this.db, this.store);
      const items: { memoryId: string; revision: number; text: string }[] = [];
      for (const id of memoryIds) {
        if (id === undefined || id === null || id === '') continue;
        const row = getMemory(this.db, id);
        if (row === undefined || row.status !== 'active' || suppression.suppressed(row)) {
          this.service.removeMemory(id);
          continue;
        }
        this.service.noteRevisionChanged(id, row.revision);
        items.push({ memoryId: row.id, revision: row.revision, text: canonicalMemoryText(row) });
      }
      if (items.length > 0) {
        this.service.enqueue(items);
        this.scheduleProcess();
      }
    } catch (err) {
      this.log('warn', 'embedding_notify_failed', { detail: err instanceof Error ? err.message : 'notify failed' });
    }
  }

  /** 明确删除/遗忘后立即移除派生条目与待处理任务。 */
  notifyRemoved(memoryIds: readonly (string | undefined | null)[]): void {
    if (this.service === null) return;
    for (const id of memoryIds) {
      if (id !== undefined && id !== null && id !== '') this.service.removeMemory(id);
    }
  }

  private currentStateOf = (
    memoryId: string,
  ): { revision: number; contentFingerprint: string } | null => {
    const row = getMemory(this.db, memoryId);
    if (row === undefined || row.status !== 'active') return null;
    return { revision: row.revision, contentFingerprint: contentFingerprint(canonicalMemoryText(row)) };
  };

  private scheduleProcess(): void {
    if (this.stopped || !this.enabled || this.processing || this.processScheduled) return;
    this.processScheduled = true;
    setImmediate(() => {
      this.processScheduled = false;
      void this.processLoop();
    });
  }

  /** 有界异步处理：每轮 maxItems/maxMs，批间让出事件循环；失败不热循环。 */
  private async processLoop(): Promise<void> {
    if (this.processing || !this.enabled || this.service === null) {
      this.checkIdle();
      return;
    }
    this.processing = true;
    this.processController=new AbortController();
    let processedTotal = 0;
    try {
      while (!this.stopped && this.enabled && this.service !== null && this.service.status().queueDepth > 0) {
        const report = await this.service.processQueue({
          maxItems: this.cfg.processMaxItems,
          maxMs: this.cfg.processMaxMs,
          signal: this.processController.signal,
          currentStateOf: this.currentStateOf,
        });
        processedTotal += report.processed;
        if (report.cancelled) break;
        if (report.processed === 0 && report.failed.length > 0) break;
        if (report.remaining === 0) break;
      }
    } catch (err) {
      this.log('warn', 'embedding_process_failed', { detail: err instanceof Error ? err.message : 'process failed' });
    } finally {
      this.processing = false; this.processController=null;
      if (processedTotal > 0) this.persistNow();
      this.checkIdle();
    }
  }

  private checkIdle(): void {
    if (this.processing || this.processScheduled || this.syncScheduled) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const w of waiters) w();
  }

  /** 等待队列处理排空（测试/关闭收尾用；生产路径不等待）。 */
  whenIdle(timeoutMs = 10000): Promise<boolean> {
    if (!this.processing && !this.processScheduled && !this.syncScheduled) return Promise.resolve(true);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref();
      this.idleWaiters.push(() => {
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /* ------------------------------ 四入口调度 ------------------------------ */

  private recordEntrance(diag: EntranceDiagnostics): void {
    let agg = this.entrances.get(diag.entrance);
    if (agg === undefined) {
      agg = {
        calls: 0, degraded: 0, externalMsTotal: 0, externalMsMax: 0,
        coreMsTotal: 0, coreMsMax: 0, last: null,
      };
      this.entrances.set(diag.entrance, agg);
    }
    agg.calls += 1;
    if (diag.status === 'degraded' || diag.status === 'not_configured') agg.degraded += 1;
    agg.externalMsTotal += diag.externalMs;
    agg.externalMsMax = Math.max(agg.externalMsMax, diag.externalMs);
    if (diag.coreMs !== null) {
      agg.coreMsTotal += diag.coreMs;
      agg.coreMsMax = Math.max(agg.coreMsMax, diag.coreMs);
    }
    agg.last = diag;
  }

  /**
   * 入口预计算：prepareQueryCandidates → RetrievalConfig 注入。
   * 关闭时返回 retrieval=undefined（调用方完全走既有路径，零调用）；
   * 启用但未配置/失败时返回带 degradation 的空候选注入（状态可观察，
   * 结果等价基础路径）。永不抛错。
   */
  async prepareEntrance(
    entrance: EmbeddingEntrance,
    queryText: string,
    opts: { limit?: number; timeoutMs?: number } = {},
  ): Promise<{ retrieval: RetrievalConfig | undefined; diagnostics: EntranceDiagnostics }> {
    const started = this.now();
    if (this.stopped) {
      const diagnostics: EntranceDiagnostics={entrance,status:'degraded',externalMs:0,coreMs:null,hits:0,degradationCategory:'cancelled',coverage:{indexed:this.service?.status().coverage.indexed??0,total:this.service?.status().coverage.total??null},atMs:started};
      this.recordEntrance(diagnostics);
      return {retrieval:{embeddingPath:true,embeddingCandidates:[],embeddingDegradation:'cancelled',embeddingIdentity:this.service?.expectedIdentity()??null},diagnostics};
    }
    if (!this.desiredEnabled) {
      const diagnostics: EntranceDiagnostics = {
        entrance, status: 'off', externalMs: 0, coreMs: null, hits: 0,
        degradationCategory: null, coverage: { indexed: 0, total: null }, atMs: started,
      };
      this.recordEntrance(diagnostics);
      return { retrieval: undefined, diagnostics };
    }
    if (!this.enabled || this.service === null) {
      const diagnostics: EntranceDiagnostics = {
        entrance, status: 'not_configured', externalMs: 0, coreMs: null, hits: 0,
        degradationCategory: 'not_configured',
        coverage: { indexed: 0, total: null }, atMs: started,
      };
      this.recordEntrance(diagnostics);
      return {
        retrieval: {
          embeddingPath: true, embeddingCandidates: [],
          embeddingDegradation: 'not_configured', embeddingIdentity: null,
        },
        diagnostics,
      };
    }
    if (this.entranceInflight >= EmbeddingRuntime.MAX_ENTRANCE_CONCURRENCY) {
      const diagnostics: EntranceDiagnostics={entrance,status:'degraded',externalMs:0,coreMs:null,hits:0,degradationCategory:'busy',coverage:this.service.status().coverage,atMs:started};
      this.recordEntrance(diagnostics);
      return {retrieval:{embeddingPath:true,embeddingCandidates:[],embeddingDegradation:'busy',embeddingIdentity:this.service.expectedIdentity()},diagnostics};
    }
    let prep: EmbeddingPrepareResult;
    const budgetMs = opts.timeoutMs ?? this.cfg.queryTimeoutMs;
    const controller=new AbortController(); this.entranceControllers.add(controller); this.entranceInflight+=1;
    try {
      // 入口外部预算硬上限：即使 Provider 不遵守 timeoutMs，超时也降级
      // 返回（迟到结果被忽略，不拖住召回/查询/提取）。
      prep = await Promise.race([
        this.service.prepareQueryCandidates(
          queryText,
          opts.limit ?? this.cfg.candidateLimit,
          { timeoutMs: budgetMs, signal: controller.signal },
        ),
        new Promise<EmbeddingPrepareResult>((resolve) => {
          const timer = setTimeout(() => { try{controller.abort();}catch{} resolve({
            status: 'degraded',
            hits: [],
            degradation: {
              category: 'timeout',
              message: `embedding entrance budget ${budgetMs}ms exceeded`,
              atMs: this.now(),
            },
            identity: this.service?.expectedIdentity() ?? null,
            coverage: this.service?.status().coverage ?? { indexed: 0, total: null },
          }); }, budgetMs);
          timer.unref();
        }),
      ]);
    } catch (err) {
      // prepare 设计上永不抛错；防御性降级。
      const e = asEmbeddingError(err);
      prep = {
        status: 'degraded', hits: [],
        degradation: { category: e.category, message: e.message, atMs: this.now() },
        identity: this.service.expectedIdentity(),
        coverage: this.service.status().coverage,
      };
    }
    this.entranceControllers.delete(controller); this.entranceInflight=Math.max(0,this.entranceInflight-1);
    const diagnostics: EntranceDiagnostics = {
      entrance,
      status: prep.status === 'ready' ? 'ready' : prep.status === 'off' ? 'off'
        : prep.status === 'not_configured' ? 'not_configured' : 'degraded',
      externalMs: Math.max(0, this.now() - started),
      coreMs: null,
      hits: prep.hits.length,
      degradationCategory: prep.degradation?.category ?? null,
      coverage: prep.coverage,
      atMs: started,
    };
    this.recordEntrance(diagnostics);
    return {
      retrieval: {
        embeddingPath: true,
        embeddingCandidates: prep.hits,
        embeddingDegradation: prep.degradation?.category ?? null,
        embeddingIdentity: prep.identity,
        ...(this.cfg.admission !== null ? { embeddingAdmission: this.cfg.admission } : {}),
        embeddingSuppressionCheck: makeEmbeddingSuppressionCheck(this.db, this.store),
      },
      diagnostics,
    };
  }

  /**
   * 入口调度包装：外部预计算与 Core 同步执行分别计时并记录诊断。
   * coreFn 收到 RetrievalConfig 注入（关闭时 undefined，须原样透传）。
   */
  async runEntrance<T>(
    entrance: EmbeddingEntrance,
    queryText: string,
    coreFn: (retrieval: RetrievalConfig | undefined) => T,
    opts: { limit?: number; timeoutMs?: number } = {},
  ): Promise<{ result: T; diagnostics: EntranceDiagnostics }> {
    const { retrieval, diagnostics } = await this.prepareEntrance(entrance, queryText, opts);
    const coreStarted = this.now();
    const result = coreFn(retrieval);
    diagnostics.coreMs = Math.max(0, this.now() - coreStarted);
    const agg = this.entrances.get(entrance);
    if (agg !== undefined) {
      agg.coreMsTotal += diagnostics.coreMs;
      agg.coreMsMax = Math.max(agg.coreMsMax, diagnostics.coreMs);
      agg.last = diagnostics;
    }
    return { result, diagnostics };
  }

  /**
   * 明确记忆查询入口：基础 FTS 检索（memorySearch，含授权/抑制/资格
   * 全部既有门禁）+ Embedding 候选经统一候选引擎复验后补充。
   * 增广只在可证明不放大权限时进行：owner 管理查询，或无授权凭证、
   * 非 includeNonAutoRecall 的普通 active 查询（过滤与 memorySearch
   * 普通路径一致）；其余情形只走基础路径并如实标记。
   * 合并口径：Embedding 准入的补充项排在基础结果之前（两路分数不可比，
   * 不做伪排序），截断到 limit；发生截断时丢弃 nextCursor（游标语义
   * 只属于基础 FTS 路径）。关闭时与 memorySearch 完全一致。
   */
  /** S01: D01 候选 Embedding 预计算（异步）→ 同步 Core 注入复验；关闭零调用降级。 */
  async observationCandidatesWithEmbedding(
    input: CandidateInput,
  ): Promise<{ result: Record<string, unknown>; diagnostics: EntranceDiagnostics }> {
    const focus = input.focusMemoryId !== undefined
      ? getMemory(this.db, input.focusMemoryId) : undefined;
    const queryText = focus !== undefined ? canonicalMemoryText(focus) : (input.topicKey ?? '');
    const { retrieval, diagnostics } = await this.prepareEntrance(
      'observation_candidates', queryText, { limit: 50 });
    const started = this.now();
    const result = observationCandidates(this.db, this.store, {
      ...input,
      embeddingCandidates: retrieval?.embeddingCandidates ?? null,
      embeddingDegradation: retrieval?.embeddingDegradation ?? null,
      embeddingIdentity: retrieval?.embeddingIdentity ?? null,
    });
    diagnostics.coreMs = Math.max(0, this.now() - started);
    return { result: { ...result, embeddingDiagnostics: diagnostics }, diagnostics };
  }

  async explicitSearch(
    req: MemorySearchRequest,
    opts: {
      management: boolean; callerSourceId?: string | null; nowMs?: number;
      relatedMaintenance?: RelatedMaintenanceOptions;
      /** HF10-02 与无 embedding 分支同一内部权限对象（on/off/fallback 一致）。 */
      callerContext?: CallerScopeContext;
    },
  ): Promise<{ result: MemorySearchResult; diagnostics: EntranceDiagnostics; augmented: boolean }> {
    const baseOpts = {
      management: opts.management,
      store: this.store,
      ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      ...(req.explicitGrantId !== undefined ? { explicitGrantId: req.explicitGrantId } : {}),
      ...(opts.management ? {} : { callerSourceId: opts.callerSourceId ?? null }),
      ...(opts.callerContext !== undefined ? { callerContext: opts.callerContext } : {}),
      ...(opts.relatedMaintenance !== undefined ? { relatedMaintenance: opts.relatedMaintenance } : {}),
    };
    if (!this.desiredEnabled) {
      const { result, diagnostics } = await this.runEntrance(
        'explicit_query', req.query, () => memorySearch(this.db, req, baseOpts),
      );
      return { result, diagnostics, augmented: false };
    }
    const augmentAllowed = opts.management
      || (req.explicitGrantId === undefined && !req.includeNonAutoRecall
        && (req.status === undefined || req.status === 'active'));
    const { retrieval, diagnostics } = await this.prepareEntrance('explicit_query', req.query);
    const coreStarted = this.now();
    const base = memorySearch(this.db, req, baseOpts);
    let result = base;
    let augmented = false;
    if (augmentAllowed && retrieval !== undefined
      && Array.isArray(retrieval.embeddingCandidates) && retrieval.embeddingCandidates.length > 0) {
      const now = opts.nowMs ?? this.now();
      const suppression = buildMemorySuppressionIndex(this.db, this.store);
      const convKey = req.conversation !== undefined
        ? conversationScopeId(req.conversation.sourceId, req.conversation.conversationId)
        : undefined;
      const cand = retrieveCandidates(this.db, {
        text: req.query,
        nowMs: now,
        intent: 'explicit_query',
        ...(req.projectId !== undefined ? { projectId: req.projectId } : {}),
        ...(convKey !== undefined ? { conversationKey: convKey } : {}),
        maxCandidates: Math.max(req.limit * 2, 20),
        perPathLimit: 100,
        enabledPaths: ['embedding'],
        retrieval,
        accept: (row) => {
          if (suppression.suppressed(row)) return false;
          if (req.status !== undefined ? row.status !== req.status : row.status !== 'active') return false;
          if (!opts.management && row.auto_recall !== 1) return false;
          if (req.projectId !== undefined && !(row.scope === 'project' && row.scope_id === req.projectId)) return false;
          if (convKey !== undefined && !(row.scope === 'conversation' && row.scope_id === convKey)) return false;
          return memoryEligible(row, opts.management ? 'owner_audit' : 'model_query', now)
            && (opts.management || observationCurrentEligible(this.db, this.store, row, now));
        },
        primeCandidates: (rows) => primeObservationCandidates(this.db, rows),
      });
      const baseIds = new Set(base.items.map((i) => i.memoryId));
      const extras = cand.candidates
        .filter((c) => c.explain.embedding !== undefined && !baseIds.has(c.row.id))
        .map((c) => ({ ...memoryView(this.db, c.row), score: c.score }));
      if (extras.length > 0) {
        augmented = true;
        const merged = [...extras, ...base.items].slice(0, req.limit);
        result = {
          items: merged,
          ...(base.nextCursor !== undefined && extras.length + base.items.length <= req.limit
            ? { nextCursor: base.nextCursor }
            : {}),
        };
        // HF9-03：增广改变实际命中集，治理元数据按合并后结果重算（同语义）。
        if (!opts.management && opts.relatedMaintenance?.enabled === true) {
          const related = relatedMaintenanceForHits(this.db, this.store,
            merged.map((i) => ({ memoryId: i.memoryId, revision: i.revision })), {
              ...opts.relatedMaintenance,
              caller: opts.relatedMaintenance.caller ?? opts.callerContext
                ?? { sourceId: opts.callerSourceId ?? null, trusted: opts.callerSourceId != null },
              nowMs: now,
              queryText: req.query, topicHints: req.topicHints ?? [],
            });
          if (related !== undefined) result = { ...result, relatedMaintenance: related };
        }
      }
    }
    diagnostics.coreMs = Math.max(0, this.now() - coreStarted);
    const agg = this.entrances.get('explicit_query');
    if (agg !== undefined) {
      agg.coreMsTotal += diagnostics.coreMs;
      agg.coreMsMax = Math.max(agg.coreMsMax, diagnostics.coreMs);
      agg.last = diagnostics;
    }
    return { result, diagnostics, augmented };
  }

  /**
   * 重复候选发现入口：基础 scanDuplicates（词法/语义诊断）+
   * Embedding 发现的候选对（每条记忆以规范文本 prepare → 统一候选
   * 引擎 embedding 路径复验/准入 → assessFactPair 关系判断）。
   * 相似只发现候选：preview.autoMerge 恒 false、requiresConfirmation
   * 恒 true，不默认自动归并；已 keep_both 的对不重复提示。
   * 有界：最多 duplicateQueryLimit 条记忆发起查询。
   */
  async scanDuplicatesWithEmbedding(opts: {
    scope: string; scopeId: string; limit?: number; maxPairs?: number; minSimilarity?: number;
  }): Promise<{
    scope: string; scopeId: string; scanned: number; truncated: boolean;
    items: DuplicateGovernanceItem[]; embeddingDiscovered: number;
    diagnostics: EntranceDiagnostics;
  }> {
    const coreStarted = this.now();
    const base = scanDuplicates(this.db, opts);
    const baseCoreMs = Math.max(0, this.now() - coreStarted);
    if (!this.desiredEnabled || !this.enabled) {
      const { diagnostics } = await this.prepareEntrance('duplicate_discovery', '');
      diagnostics.coreMs = baseCoreMs;
      return { ...base, embeddingDiscovered: 0, diagnostics };
    }
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    const rows = this.db.all<MemoryRow>(
      `SELECT * FROM memories WHERE scope=? AND scope_id=? AND status='active'
        ORDER BY id ASC LIMIT ?`,
      opts.scope, opts.scopeId, limit,
    );
    const byId = new Map(rows.map((r) => [r.id, r] as const));
    const seenPairs = new Set(base.items.map((i) => [i.aId, i.bId].sort().join('\u0000')));
    const keptBoth = new Set(
      this.db.all<{ from_memory_id: string; to_memory_id: string }>(
        `SELECT from_memory_id, to_memory_id FROM memory_version_links
          WHERE link_kind='duplicate_of' AND note LIKE 'governance_keep_both%'`,
      ).map((r) => [r.from_memory_id, r.to_memory_id].sort().join('\u0000')),
    );
    const maxPairs = Math.min(Math.max(opts.maxPairs ?? 100, 1), 200);
    const discovered: DuplicateGovernanceItem[] = [];
    let lastDiagnostics: EntranceDiagnostics | null = null;
    let externalMsTotal = 0;
    const queryRows = rows.slice(0, this.cfg.duplicateQueryLimit);
    for (const row of queryRows) {
      if (base.items.length + discovered.length >= maxPairs) break;
      const { retrieval, diagnostics } = await this.prepareEntrance(
        'duplicate_discovery', canonicalMemoryText(row), { limit: 20 },
      );
      lastDiagnostics = diagnostics;
      externalMsTotal += diagnostics.externalMs;
      if (retrieval === undefined || !Array.isArray(retrieval.embeddingCandidates)
        || retrieval.embeddingCandidates.length === 0) continue;
      const cand = retrieveCandidates(this.db, {
        text: row.text,
        nowMs: this.now(),
        intent: 'explicit_query',
        maxCandidates: 20,
        perPathLimit: 50,
        enabledPaths: ['embedding'],
        retrieval,
        accept: (r) => r.id !== row.id && r.scope === opts.scope && r.scope_id === opts.scopeId
          && r.status === 'active',
      });
      for (const c of cand.candidates) {
        if (c.explain.embedding === undefined) continue;
        const other = byId.get(c.row.id) ?? c.row;
        const pairKey = [row.id, other.id].sort().join('\u0000');
        if (seenPairs.has(pairKey) || keptBoth.has(pairKey)) continue;
        seenPairs.add(pairKey);
        const assessment = assessFactPair(
          { text: row.text, subjectKey: row.subject_key, scope: row.scope, scopeId: row.scope_id },
          { text: other.text, subjectKey: other.subject_key, scope: other.scope, scopeId: other.scope_id },
        );
        if (assessment.decision === 'independent') continue;
        const sourcesOf = (m: MemoryRow): { sources: number; independent: number } => ({
          sources: this.db.all<{ event_id: number }>(
            'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?', m.id, m.revision,
          ).length,
          independent: evidenceIdentities(this.db, m.id, m.revision)
            .filter((i) => i.valid && i.duplicateOf === null && !i.recallDerived).length,
        });
        const aSources = this.db.all<{ event_id: number }>(
          'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?', row.id, row.revision,
        );
        const bSources = this.db.all<{ event_id: number }>(
          'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?', other.id, other.revision,
        );
        discovered.push({
          aId: row.id, bId: other.id,
          aRevision: row.revision, bRevision: other.revision,
          aSubjectKey: row.subject_key, bSubjectKey: other.subject_key,
          aText: row.text, bText: other.text,
          relation: assessment.relation,
          decision: assessment.decision,
          similarity: c.explain.embedding.hit.score,
          blockers: assessment.blockers,
          reasons: [...assessment.reasons, 'embedding_discovered'],
          aEvidence: sourcesOf(row),
          bEvidence: sourcesOf(other),
          preview: {
            autoMerge: false,
            requiresConfirmation: true,
            note: 'Embedding 发现的重复候选；相似不等于等价，须经事实关系确认后治理，不自动归并',
            mergedSourceEvents: new Set([
              ...aSources.map((s) => s.event_id), ...bSources.map((s) => s.event_id),
            ]).size,
            retireStatusAfter: 'superseded',
          },
        });
        if (base.items.length + discovered.length >= maxPairs) break;
      }
    }
    const diagnostics: EntranceDiagnostics = lastDiagnostics ?? {
      entrance: 'duplicate_discovery', status: 'ready', externalMs: 0, coreMs: null,
      hits: 0, degradationCategory: null,
      coverage: this.service?.status().coverage ?? { indexed: 0, total: null },
      atMs: this.now(),
    };
    diagnostics.externalMs = externalMsTotal;
    diagnostics.coreMs = Math.max(0, this.now() - coreStarted) - externalMsTotal;
    return {
      ...base,
      items: [...base.items, ...discovered],
      embeddingDiscovered: discovered.length,
      diagnostics,
    };
  }

  /* ------------------------------ 状态与统计 ------------------------------ */

  status(): Record<string, unknown> {
    const svc = this.service?.status();
    return {
      enabled: this.enabled,
      desiredEnabled: this.desiredEnabled,
      configStatus: !this.desiredEnabled ? 'off'
        : this.enabled ? 'ready' : this.resolved.status,
      issues: [...this.cfg.issues, ...(this.desiredEnabled ? this.resolved.issues : [])],
      providerId: svc?.providerId ?? (this.desiredEnabled ? this.resolved.providerId : null),
      modelId: svc?.modelId ?? (this.desiredEnabled && this.resolved.model !== '' ? this.resolved.model : null),
      modelVersion: this.provider?.identity.modelVersion ?? null,
      dimension: svc?.dimension ?? 0,
      baseUrl: this.desiredEnabled ? this.resolved.baseUrl : null,
      apiKeyRef: this.cfg.input.apiKeyRef ?? null,
      indexPath: this.cfg.input.indexPath ?? null,
      indexEntries: svc?.indexEntries ?? 0,
      queueDepth: svc?.queueDepth ?? 0,
      rebuilding: svc?.rebuilding ?? false,
      coverage: svc?.coverage ?? { indexed: 0, total: null },
      degradation: svc?.degradation ?? null,
      lastLoad: this.lastLoad,
      lastSync: this.lastSync,
      lastPersist: this.lastPersist,
      queryTimeoutMs: this.cfg.queryTimeoutMs,
      candidateLimit: this.cfg.candidateLimit,
      modelQuality: 'NOT_RUN_MODEL',
      note: this.desiredEnabled
        ? '派生索引非事实权威，可重建；真实模型语义质量 NOT_RUN_MODEL'
        : '默认关闭：零调用、零常驻、零网络；用户主动启用后才调用配置的 Embedding 服务',
    };
  }

  stats(): Record<string, unknown> {
    const svc = this.service?.stats();
    const entrances: Record<string, EntranceAggregate> = {};
    for (const [name, agg] of this.entrances) entrances[name] = { ...agg };
    return {
      enabled: this.enabled,
      providerCalls: svc?.providerCalls ?? 0,
      batches: svc?.batches ?? 0,
      textsEmbedded: svc?.textsEmbedded ?? 0,
      charsEmbedded: svc?.charsEmbedded ?? 0,
      queryCalls: svc?.queryCalls ?? 0,
      cacheHits: svc?.cacheHits ?? 0,
      cacheMisses: svc?.cacheMisses ?? 0,
      cacheSize: svc?.cacheSize ?? 0,
      retries: svc?.retries ?? 0,
      truncatedTexts: svc?.truncatedTexts ?? 0,
      failuresByCategory: svc?.failuresByCategory ?? {},
      latencyMs: svc?.latencyMs ?? { calls: 0, total: 0, avg: 0, max: 0, last: 0 },
      queueDepth: svc?.queueDepth ?? 0,
      indexEntries: svc?.indexEntries ?? 0,
      lastDegradation: svc?.lastDegradation ?? null,
      entrances,
    };
  }
}
