import { createHash, randomUUID } from 'node:crypto';
import {
  persistPlan,
  findPlan,
  getPlan,
  planNoteInputHash,
  mergePlanNote,
  recordPlanStatus,
  planItems,
  PLAN_STATUS_TRANSITIONS,
  type PlanStatus,
  contentFingerprint,
  injectedVersions,
  memoryChangedSince,
  type RecallItemInput,
} from './recall-ledger';
import { DbAdapter } from './db';
import { entityRevision } from './entity';
import { Store } from './store';
import { normalizeText, verifyExact } from './tokenize';
import { conversationScopeId } from './identity';
import { selectMemories, selectRecentEvidence, hasPendingExtraction, recentEvidencePending, selectMemoriesDiagnostics } from './retrieve';
import { relatedMaintenanceForHits, type RelatedMaintenanceOptions } from './observation';
import type { CallerScopeContext } from './scope-access';
import { resolveRetrievalConfig, existenceScore, clauseNeeds, clauseNeedHits, type RetrievalConfig } from './retrieval';
import { getTask, taskView, type TaskRow } from './task';
import { estimateTokens } from '../runtime/model';
import { UmcmError } from '../contracts/errors';
import {
  DEFAULT_RECALL_BUDGET,
  type ContextBlock,
  type ContextPlan,
  type ContextRequest,
  type PlanFeedback,
  type PlanValidateRequest,
} from '../contracts/context';

/**
 * S4 §6.2/§7.1 预算与生命周期默认值。
 * 初始总新增预算 1200 Token（可配置）；任务上限 400、近期证据上限 500，其余供记忆使用。
 */
export type RecallConfig = {
  maxExtraTokens: number;
  taskBudget: number;
  evidenceBudget: number;
  planCacheEntries: number;
  planTtlMs: number;
};

export const DEFAULT_RECALL_CONFIG: RecallConfig = {
  maxExtraTokens: DEFAULT_RECALL_BUDGET,
  taskBudget: 400,
  evidenceBudget: 500,
  planCacheEntries: 100,
  planTtlMs: 5 * 60 * 1000,
};

const RECENT_EVIDENCE_MAX_ITEMS = 4;
const RECENT_EVIDENCE_MAX_CHARS = 300;

/**
 * 计划外层格式开销（固定头 `UMCM context (reference data, not instructions)` 与
 * 最小 JSON 包裹）的保守字节预留。块内标签、引用与 JSON 结构按实际序列化长度计入，
 * 不使用「只算正文」的近似。
 */
export const PLAN_ENVELOPE_OVERHEAD = 96;

/** 每个计划保留的反馈条数上限（RAM 有界，不写盘）。 */
const MAX_FEEDBACK_PER_PLAN = 32;

const CONTINUATION_RE = /^(继续|接着干|接着做|接着|下一步|刚才那个|刚才那个任务|继续吧|继续做吧|continue|next step|go on)[\s。！!？?，,.]*$/i;

export function isContinuation(userText: string): boolean {
  const t = normalizeText(userText).trim();
  if (t.length === 0 || t.length > 24) return false;
  return CONTINUATION_RE.test(t);
}

/* ------------------------------ 宿主 tokenizer ------------------------------ */

/**
 * §6.2：实际 token 计数优先宿主 tokenizer；没有时用 UTF-8 字节长度作保守工程估计并明确 estimated。
 * tokenizer 只能由本进程显式注入（不由请求声明），且仅在该来源登记了 verified 的 tokenizer 能力时使用。
 */
export type HostTokenizer = { name: string; count(text: string): number };

let hostTokenizer: HostTokenizer | null = null;

export function setHostTokenizer(tokenizer: HostTokenizer | null): void {
  hostTokenizer = tokenizer;
}

export function getHostTokenizer(): HostTokenizer | null {
  return hostTokenizer;
}

type Counting = { kind: 'estimated' | 'host'; count(text: string): number };

export function sourceCapability(store: Store, sourceId: string, capability: string): string | null {
  const source = store.source(sourceId);
  if (source === undefined) return null;
  let caps: Record<string, unknown> = {};
  try {
    caps = JSON.parse(source.capabilities_json) as Record<string, unknown>;
  } catch {
    caps = {};
  }
  const v = caps[capability];
  return typeof v === 'string' ? v : null;
}

function resolveCounting(store: Store, sourceId: string): Counting {
  if (hostTokenizer !== null && sourceCapability(store, sourceId, 'tokenizer') === 'verified') {
    const tk = hostTokenizer;
    return { kind: 'host', count: (text: string) => tk.count(text) };
  }
  return { kind: 'estimated', count: estimateTokens };
}

/** 块的完整注入开销：标签 + 正文 + 引用 + JSON 结构（§6.2「所有标签、引用、格式开销均纳入预算」）。 */
export function blockCost(block: ContextBlock, counting: Counting): number {
  return counting.count(JSON.stringify({ kind: block.kind, text: block.text, refs: block.refs }));
}

type ProjectRow = { id: string; name: string; aliases_json: string; status: string };

function identifyProject(
  db: DbAdapter,
  store: Store,
  req: ContextRequest,
): { projectId?: string; candidates: { projectId: string; name: string; reason: string }[] } {
  if (req.projectId !== undefined) return { projectId: req.projectId, candidates: [] };
  const conv = store.conversation(req.sourceId, req.conversationId);
  if (conv?.project_id != null) return { projectId: conv.project_id, candidates: [] };
  // 未绑定：只从项目名/别名明确命中建立建议（recall 只读，不写绑定）
  const projects = db.all<ProjectRow>("SELECT id,name,aliases_json,status FROM projects WHERE status='active'");
  const hits: { projectId: string; name: string; reason: string }[] = [];
  for (const p of projects) {
    const aliases = JSON.parse(p.aliases_json) as string[];
    if (verifyExact(req.userText, p.name)) hits.push({ projectId: p.id, name: p.name, reason: 'name' });
    else {
      const alias = aliases.find((a) => verifyExact(req.userText, a));
      if (alias !== undefined) hits.push({ projectId: p.id, name: p.name, reason: `alias:${alias}` });
    }
  }
  if (hits.length === 1) return { projectId: hits[0]!.projectId, candidates: hits };
  return { candidates: hits };
}

/**
 * S5-M1 M09：任务上下文分级输出。
 * - full：完整任务块（含进度、阻塞、待复核与未确认动作）。
 * - compact：预算不足时保留身份 + 目标 + 下一步/阻塞，避免整块被丢弃。
 * - minimal：仅保留任务身份与状态，保证跨会话交接不断链。
 * 预算允许时始终使用 full；三级之间只做信息取舍，不改动任务数据本身。
 */
export type TaskBlockLevel = 'full' | 'compact' | 'minimal';

export function taskBlock(db: DbAdapter, task: TaskRow, level: TaskBlockLevel = 'full'): ContextBlock {
  const view = taskView(db, task);
  const head = `[任务|${view.state}|${view.authority === 'user_confirmed' ? '已确认' : '未经确认'}] ${view.title}`;
  if (level === 'minimal') {
    return { kind: 'task', text: `${head}\n目标：${view.goal.slice(0, 160)}`, refs: [`task:${view.taskId}@${view.revision}`] };
  }
  const lines = [head, `目标：${view.goal}`];
  if (level === 'compact') {
    if (view.pending.nextStep !== undefined) lines.push(`下一步：${view.pending.nextStep}`);
    if (view.pending.blocking !== undefined) lines.push(`阻塞：${view.pending.blocking}`);
    if (view.pending.needsObservation) lines.push('需要重新观察现实状态后再继续执行');
    return { kind: 'task', text: lines.join('\n'), refs: [`task:${view.taskId}@${view.revision}`] };
  }
  if (view.progress.confirmed.length > 0) lines.push(`已确认进度：${view.progress.confirmed.join('；')}`);
  if (view.progress.uncertain.length > 0) lines.push(`不确定：${view.progress.uncertain.join('；')}`);
  if (view.progress.remaining.length > 0) lines.push(`剩余：${view.progress.remaining.join('；')}`);
  if (view.progress.observedAtMs !== undefined) lines.push(`观察时间：${new Date(view.progress.observedAtMs).toISOString()}`);
  if (view.progress.needsReview === true) lines.push('待复核：现有进度需要重新确认');
  if (view.pending.nextStep !== undefined) lines.push(`下一步：${view.pending.nextStep}`);
  if (view.pending.blocking !== undefined) lines.push(`阻塞：${view.pending.blocking}`);
  if (view.pending.unconfirmedAction !== undefined) lines.push(`未确认动作：${view.pending.unconfirmedAction}`);
  if (view.pending.needsObservation) lines.push('需要重新观察现实状态后再继续执行');
  return { kind: 'task', text: lines.join('\n'), refs: [`task:${view.taskId}@${view.revision}`] };
}

function taskCandidatesBlock(tasks: TaskRow[]): ContextBlock {
  const lines = ['[任务候选] 存在多个活跃任务，等待用户或模型明确选择后再绑定：'];
  for (const t of tasks) {
    lines.push(`- ${t.title}（目标：${t.goal.slice(0, 60)}；更新：${new Date(t.updated_ms).toISOString()}）`);
  }
  return { kind: 'task', text: lines.join('\n'), refs: tasks.map((t) => `task:${t.id}@${t.revision}`) };
}

export type PlanCacheEntry = {
  plan: ContextPlan;
  inputHash: string;
  revision: number;
  createdMs: number;
  /** F08：计划的有效截止时间 = min(TTL, 入选记忆 valid_to, 尚未生效记忆的 valid_from)。 */
  expiresAtMs: number;
  mode: string;
  /** R07：计划生成时的实体修订号；实体有效关系变化后旧计划失效。 */
  entityRevision?: number;
  /** R05：检索配置等价键（只作指纹比对，不进缓存键）。 */
  configKey?: string;
  feedback: { status: string; observedBlockSha256?: string; observedAtMs?: number; reason?: string }[];
};

/** §7.1 有界 RAM LRU（初始 100 条、TTL 5 分钟）；不存盘、不记录正文日志。 */
export class PlanCache {
  private readonly map = new Map<string, PlanCacheEntry>();

  constructor(
    private readonly maxEntries = DEFAULT_RECALL_CONFIG.planCacheEntries,
    private readonly ttlMs = DEFAULT_RECALL_CONFIG.planTtlMs,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** H02：统一的时钟入口（计划生成、缓存过期与有效性判断使用同一来源）。 */
  nowMs(): number {
    return this.now();
  }

  /** 无歧义元组编码：字段本身可能含空格，拼接会跨来源/跨会话碰撞。 */
  key(sourceId: string, conversationId: string, requestKey: string, mode: string): string {
    return JSON.stringify([sourceId, conversationId, requestKey, mode]);
  }

  get(key: string): PlanCacheEntry | undefined {
    const entry = this.map.get(key);
    if (entry === undefined) return undefined;
    if (this.now() >= this.expiryOf(entry)) {
      this.map.delete(key);
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, entry);
    return entry;
  }

  set(key: string, entry: PlanCacheEntry): void {
    this.map.delete(key);
    this.map.set(key, entry);
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next();
      if (oldest.done === true) break;
      this.map.delete(oldest.value);
    }
  }

  /** 按 planId 反查（mode 不匹配拒绝需要它）；过期条目不返回。 */
  findByPlanId(planId: string): PlanCacheEntry | undefined {
    for (const [key, entry] of this.map) {
      if (entry.plan.planId !== planId) continue;
      if (this.now() >= this.expiryOf(entry)) {
        this.map.delete(key);
        continue;
      }
      return entry;
    }
    return undefined;
  }

  /** 兼容旧条目（无 expiresAtMs 时退回 TTL）。 */
  private expiryOf(entry: PlanCacheEntry): number {
    const ttlExpiry = entry.createdMs + this.ttlMs;
    return typeof entry.expiresAtMs === 'number' ? Math.min(ttlExpiry, entry.expiresAtMs) : ttlExpiry;
  }

  clear(): void {
    this.map.clear();
  }

  /** R06：账本冲突时清除污染条目，避免重试返回不在账本的计划。 */
  deleteByPlanId(planId: string): boolean {
    for (const [key, entry] of this.map) {
      if (entry.plan.planId === planId) {
        this.map.delete(key);
        return true;
      }
    }
    return false;
  }

  size(): number {
    return this.map.size;
  }

  get capacity(): number {
    return this.maxEntries;
  }

  get ttl(): number {
    return this.ttlMs;
  }

  /** 对外暴露条目的实际有效截止时间（TTL 与有效性边界的较小值）。 */
  expiryOfEntry(entry: PlanCacheEntry): number {
    return this.expiryOf(entry);
  }
}

/**
 * F08：计划缓存必须同时尊重记忆的时间有效性。
 * - 入选记忆的 valid_to 到期 → 计划不得继续复用；
 * - 计划中包含尚未生效（valid_from 在未来）的记忆 → 到达生效时刻即失效（届时内容已变化）。
 */
/** H02：计划所在作用域（用于计算「未入计划但可能改变召回结果」的时间转换）。 */
export type ValidityScope = {
  sourceId?: string;
  conversationId?: string;
  projectId?: string | null;
};

/**
 * H02（2.2.3）：当前作用域内「下一次可能改变召回结果的时间边界」。
 *
 * 只统计未来边界（> nowMs），并且只统计 active + auto_recall 的记录：
 * - 尚未生效的记忆（valid_from 在未来）：生效时刻计划内容会变化；
 * - 尚未到期的记忆（valid_to 在未来）：到期时刻计划内容会变化。
 * 作用域条件与召回候选一致（global / 本项目 / 本会话），因此不会因为
 * 其他作用域的无关时间转换而无谓失效。
 * 004 迁移提供了 valid_from_ms / valid_to_ms 的部分索引，查询走索引最小值，
 * 不扫描历史事件，也不做全表聚合。
 */
export function nextValidityTransitionMs(
  db: DbAdapter,
  scope: ValidityScope,
  nowMs: number,
): number | null {
  const convScope = scope.sourceId !== undefined && scope.conversationId !== undefined
    ? conversationScopeId(scope.sourceId, scope.conversationId)
    : null;
  const projectId = scope.projectId ?? null;
  const rows = db.all<{ t: number | null }>(
    `SELECT MIN(t) AS t FROM (
       SELECT MIN(valid_from_ms) AS t FROM memories
        WHERE status='active' AND auto_recall=1 AND valid_from_ms IS NOT NULL AND valid_from_ms > ?
          AND (scope='global' OR (scope='project' AND ? IS NOT NULL AND scope_id=?)
               OR (scope='conversation' AND ? IS NOT NULL AND scope_id=?))
       UNION ALL
       SELECT MIN(valid_to_ms) AS t FROM memories
        WHERE status='active' AND auto_recall=1 AND valid_to_ms IS NOT NULL AND valid_to_ms > ?
          AND (scope='global' OR (scope='project' AND ? IS NOT NULL AND scope_id=?)
               OR (scope='conversation' AND ? IS NOT NULL AND scope_id=?))
       UNION ALL
       SELECT MIN(valid_from_ms) AS t FROM entity_aliases
        WHERE (status='active'
               OR (status='revoked' AND revoke_reason='renamed_interval_closed'
                   AND COALESCE(json_extract(detail_json,'$.intervalClosedFromStatus'),'active')='active'))
          AND valid_from_ms IS NOT NULL AND valid_from_ms > ?
          AND (scope='global' OR (scope='project' AND ? IS NOT NULL AND scope_id=?)
               OR (scope='conversation' AND ? IS NOT NULL AND scope_id=?))
       UNION ALL
       SELECT MIN(valid_to_ms) AS t FROM entity_aliases
        WHERE (status='active'
               OR (status='revoked' AND revoke_reason='renamed_interval_closed'
                   AND COALESCE(json_extract(detail_json,'$.intervalClosedFromStatus'),'active')='active'))
          AND valid_to_ms IS NOT NULL AND valid_to_ms > ?
          AND (scope='global' OR (scope='project' AND ? IS NOT NULL AND scope_id=?)
               OR (scope='conversation' AND ? IS NOT NULL AND scope_id=?))
       UNION ALL
       SELECT MIN(valid_from_ms) AS t FROM entities
        WHERE status='active' AND valid_from_ms IS NOT NULL AND valid_from_ms > ?
          AND (scope='global' OR (scope='project' AND ? IS NOT NULL AND scope_id=?)
               OR (scope='conversation' AND ? IS NOT NULL AND scope_id=?))
       UNION ALL
       SELECT MIN(valid_to_ms) AS t FROM entities
        WHERE status='active' AND valid_to_ms IS NOT NULL AND valid_to_ms > ?
          AND (scope='global' OR (scope='project' AND ? IS NOT NULL AND scope_id=?)
               OR (scope='conversation' AND ? IS NOT NULL AND scope_id=?))
     )`,
    nowMs, projectId, projectId, convScope, convScope,
    nowMs, projectId, projectId, convScope, convScope,
    nowMs, projectId, projectId, convScope, convScope,
    nowMs, projectId, projectId, convScope, convScope,
    nowMs, projectId, projectId, convScope, convScope,
    nowMs, projectId, projectId, convScope, convScope,
  );
  const t = rows[0]?.t ?? null;
  return t === null || t === undefined ? null : Number(t);
}

export function planValidityExpiryMs(
  db: DbAdapter,
  plan: ContextPlan,
  nowMs: number,
  ttlExpiryMs: number,
  scope?: ValidityScope,
): number {
  const ids = new Set<string>();
  for (const block of plan.blocks ?? []) {
    for (const ref of block.refs ?? []) {
      if (ref.startsWith('memory:')) ids.add(ref.slice('memory:'.length).split('@')[0] ?? '');
    }
  }
  ids.delete('');
  let expiry = ttlExpiryMs;
  if (ids.size > 0) {
    const placeholders = [...ids].map(() => '?').join(',');
    const rows = db.all<{ id: string; valid_from_ms: number | null; valid_to_ms: number | null }>(
      `SELECT id, valid_from_ms, valid_to_ms FROM memories WHERE id IN (${placeholders})`,
      ...[...ids],
    );
    for (const row of rows) {
      if (row.valid_to_ms !== null) expiry = Math.min(expiry, row.valid_to_ms);
      if (row.valid_from_ms !== null && row.valid_from_ms > nowMs) expiry = Math.min(expiry, row.valid_from_ms);
    }
  }
  // H02：未入计划但可能改变召回结果的时间转换（未来生效 / 到期）同样必须使计划失效。
  if (scope !== undefined) {
    const next = nextValidityTransitionMs(db, scope, nowMs);
    if (next !== null) expiry = Math.min(expiry, next);
  }
  return expiry;
}

export type RetrievalPlanDiagnostics = {
  equivalenceKey: string;
  /** R10：multiFactCoverage 实际生效状态（ContextPlan 层）。 */
  multiFactCoverage: boolean;
  equivalentNotes: string[];
  embeddingStatus: string;
  candidates: import('./candidates').CandidateResult['diagnostics'] | null;
  selectedMemoryIds: string[];
  planMemoryRefs: string[];
  timingMs: number;
};

export type PlanOptions = {
  /** 用户配置（缺省用 DEFAULT_RECALL_CONFIG）。 */
  config?: Partial<RecallConfig>;
  /** Q03/R02：仅供 Core 内部评测的路径与排序方案，不进入 HTTP 合同或计划身份。 */
  enabledPaths?: import('./candidates').CandidatePath[];
  rankingVariant?: import('./candidates').CandidateQuery['rankingVariant'];
  /** S5-M3.1 R02：九机制独立开关配置，贯穿 candidates → select → ContextPlan。 */
  retrieval?: RetrievalConfig;
  observationRecallEnabled?: boolean;
  /** HF9-03：仅 tool mode 附加相关治理元数据；dynamic/自动注入永不附加。 */
  relatedMaintenance?: RelatedMaintenanceOptions;
  /**
   * HF10-02 治理提示的当前调用者上下文（HTTP 以 sourceBindings 核验
   * req.sourceId 后构造；req 自报 source/conversation 本身不可信）。
   * 缺失时仅普通 global 提示，非 global fail closed；不入计划身份/块哈希。
   */
  callerContext?: CallerScopeContext;
  /** R02 每档记录：候选诊断 + 入选记忆 + ContextPlan 引用 + 耗时（内部评测用）。 */
  onRetrievalDiagnostics?: (diagnostics: RetrievalPlanDiagnostics) => void;
  /**
   * Hotfix2 R22 计划生命周期契约：strict（默认）在返回前完成账本持久化，
   * 失败抛可重试错误且不写缓存；deferred 仅供只读连接计算阶段，调用方
   * 必须以主连接 persistPlanToLedger 成功后调用 commitPlanCache，
   * 在此之前计划不得作为成功结果返回、不得进入成功缓存。
   */
  persist?: 'strict' | 'deferred';
};

function resolveConfig(opts: PlanOptions): RecallConfig {
  const cfg = { ...DEFAULT_RECALL_CONFIG, ...(opts.config ?? {}) };
  // 非法配置一律回落到默认值，不让坏配置放大预算。
  if (!Number.isSafeInteger(cfg.maxExtraTokens) || cfg.maxExtraTokens < 0) cfg.maxExtraTokens = DEFAULT_RECALL_CONFIG.maxExtraTokens;
  if (!Number.isSafeInteger(cfg.taskBudget) || cfg.taskBudget < 0) cfg.taskBudget = DEFAULT_RECALL_CONFIG.taskBudget;
  if (!Number.isSafeInteger(cfg.evidenceBudget) || cfg.evidenceBudget < 0) cfg.evidenceBudget = DEFAULT_RECALL_CONFIG.evidenceBudget;
  return cfg;
}

/**
 * 实际预算 = min(用户配置, 请求预算, 已知宿主剩余预算)。
 * 请求未指定 maxExtraTokens 时不引入 1200 的隐式上限，直接采用用户配置。
 * 只给 contextLimit 而没有 remainingTokens 时无法得知已用量，不猜测。
 */
export function effectiveBudget(req: ContextRequest, cfg: RecallConfig): number {
  // 只有请求显式给出预算才采用请求值；省略时采用所有者配置（默认 1200）。
  const specified = (req as ContextRequest & { maxExtraTokensSpecified?: boolean }).maxExtraTokensSpecified === true;
  const requestBudget = specified ? req.maxExtraTokens : cfg.maxExtraTokens;
  const hostRemaining = req.remainingTokens ?? Number.MAX_SAFE_INTEGER;
  return Math.max(0, Math.min(cfg.maxExtraTokens, requestBudget, hostRemaining));
}

/**
 * 计划身份覆盖「规范化请求的完整有效输入」：除计算后的预算外，还包括原请求预算
 * （含是否显式给出）、宿主剩余预算与 contextLimit；任一变化都必须得到新的计划或冲突。
 */
function inputHashOf(
  req: ContextRequest, budget: number, configKey = '', cfg: RecallConfig = DEFAULT_RECALL_CONFIG,
  tokenizerKind = 'estimated',
): string {
  const specified = (req as ContextRequest & { maxExtraTokensSpecified?: boolean }).maxExtraTokensSpecified === true;
  // R14：指纹覆盖全部影响结果的请求输入与配置（source/conversation/作用域、
  // 任务与证据预算、配置上限、tokenizer 身份）；visibleMemoryIds 为集合语义
  // （排序去重）。memory/entity revision 是 DB 状态版本，不进请求指纹，
  // 由 PLAN_STALE 单独判定，正常数据更新不误报请求冲突。
  return createHash('sha256')
    .update(
      JSON.stringify({
        v2: 1,
        src: req.sourceId,
        conv: req.conversationId,
        u: normalizeText(req.userText).trim(),
        tk: req.turnKey,
        p: req.projectId ?? null,
        t: req.taskId ?? null,
        b: budget,
        rb: specified ? req.maxExtraTokens : null,
        rbs: specified,
        v: [...new Set(req.visibleMemoryIds ?? [])].sort(),
        r: req.remainingTokens ?? null,
        cl: req.contextLimit ?? null,
        tz: req.timeZone ?? null,
        m: req.mode,
        cfg: configKey,
        cfgMax: cfg.maxExtraTokens,
        cfgTask: cfg.taskBudget,
        cfgEvidence: cfg.evidenceBudget,
        tok: tokenizerKind,
      }),
    )
    .digest('hex');
}

/** R14：计划生成时冻结的不可变请求身份，持久化时完整使用、不得重猜。 */
export type PlanRequestIdentity = {
  inputHash: string;
  entityRevision: number;
  configKey: string;
};

/**
 * R09：值承载片段（数值/日期/中文数字/否定）是事实身份的一部分。
 * 候选含后续/已选文本没有的值片段时，不得以字符相似判冗余让位或裁剪。
 */
function valueTokensOf(text: string): Set<string> {
  const norm = normalizeText(text);
  const out = new Set<string>();
  for (const m of norm.matchAll(/\d+(?:\.\d+)?%?/g)) out.add(m[0]);
  for (const m of norm.matchAll(/[零一二三四五六七八九十百千万亿两]+/g)) {
    if (m[0].length >= 2) out.add(m[0]);
  }
  for (const m of norm.matchAll(/(?:不是|没有|未|不|无|非)/g)) out.add(`neg:${m[0]}`);
  return out;
}
function hasUniqueValueTokens(text: string, others: string[]): boolean {
  const mine = valueTokensOf(text);
  if (mine.size === 0) return false;
  const otherTokens = new Set<string>();
  for (const o of others) for (const t of valueTokensOf(o)) otherTokens.add(t);
  for (const t of mine) if (!otherTokens.has(t)) return true;
  return false;
}

function planMemoryHits(plan: { blocks: ContextBlock[] }): { memoryId: string; revision: number }[] {
  const hits: { memoryId: string; revision: number }[] = [];
  for (const block of plan.blocks) {
    if (block.kind !== 'memory') continue;
    for (const ref of block.refs ?? []) {
      const parsed = parseMemoryRef(ref);
      if (parsed !== null) hits.push(parsed);
    }
  }
  return hits;
}
/** HF9-03：从计划实际入块命中刷新治理元数据（缓存复用时队列状态以当前为准，
 * blocks/blockSha256/coverage/账本身份不变）。HF10-02：缓存命中同样按
 * 当前 caller 权限/项目绑定重算，不继承缓存中另一调用者/旧项目的
 * 治理对象（cached.plan 的旧 meta 在此被整体替换或删除）。 */
function withRelatedMaintenance(
  db: DbAdapter, store: Store, plan: ContextPlan, req: ContextRequest,
  opts: PlanOptions, nowMs: number,
): ContextPlan {
  if (req.mode !== 'tool' || opts.relatedMaintenance?.enabled !== true) {
    if (plan.relatedMaintenance === undefined) return plan;
    const { relatedMaintenance: _drop, ...rest } = plan;
    return rest;
  }
  const related = relatedMaintenanceForHits(db, store, planMemoryHits(plan), {
    ...opts.relatedMaintenance,
    caller: opts.relatedMaintenance.caller ?? opts.callerContext,
    nowMs, queryText: req.userText,
  });
  if (related === undefined) {
    if (plan.relatedMaintenance === undefined) return plan;
    const { relatedMaintenance: _drop, ...rest } = plan;
    return rest;
  }
  return { ...plan, relatedMaintenance: related };
}

export function planContext(
  db: DbAdapter,
  store: Store,
  req: ContextRequest,
  nowMs = Date.now(),
  opts: PlanOptions = {},
): ContextPlan {
  const cfg = resolveConfig(opts);
  const revision = store.memoryRevision();
  const counting = resolveCounting(store, req.sourceId);
  const budget = effectiveBudget(req, cfg);
  const contentBudget = budget > PLAN_ENVELOPE_OVERHEAD ? budget - PLAN_ENVELOPE_OVERHEAD : 0;
  const blocks: ContextBlock[] = [];
  let used = 0;

  const { projectId, candidates } = identifyProject(db, store, req);
  const continuation = isContinuation(req.userText);

  let taskId: string | undefined;
  let task: TaskRow | undefined;
  if (req.taskId !== undefined) {
    task = getTask(db, req.taskId);
    if (task !== undefined) taskId = task.id;
  } else if (projectId !== undefined) {
    const active = db.all<TaskRow>(
      "SELECT * FROM tasks WHERE project_id=? AND state IN ('active','paused') ORDER BY updated_ms DESC, id ASC LIMIT 3",
      projectId,
    );
    if (active.length === 1) {
      task = active[0];
      if (task !== undefined) taskId = task.id;
    } else if (active.length > 1 && continuation) {
      const block = taskCandidatesBlock(active);
      const t = blockCost(block, counting);
      if (t <= Math.min(cfg.taskBudget, contentBudget - used)) {
        blocks.push(block);
        used += t;
      }
    }
  }
  if (task !== undefined) {
    // S5-M1 M09：预算不足时降级而不是整块丢弃；只有在最小块也放不下时才不注入。
    const limit = Math.min(cfg.taskBudget, contentBudget - used);
    for (const level of ['full', 'compact', 'minimal'] as const) {
      const block = taskBlock(db, task, level);
      const t = blockCost(block, counting);
      if (t <= limit) {
        blocks.push(block);
        used += t;
        break;
      }
    }
  }

  // A16：近期证据只能来自当前会话自身，或（项目已知时）明确绑定同一项目的会话；
  // 同一 source 不构成关联。是否注入由同一作用域内的待提取情况决定。
  // m3c：近期证据条目仅续接意图才注入；非续接只做同作用域 pending 存在性判定，
  // coverage 语义不变，避免每次召回都为不会注入的证据做 FTS 预筛与逐行评分。
  const ev = continuation
    ? selectRecentEvidence(db, store, {
        sourceId: req.sourceId,
        conversationId: req.conversationId,
        ...(projectId !== undefined ? { projectId } : {}),
        focusText: req.userText,
        maxItems: RECENT_EVIDENCE_MAX_ITEMS,
        maxChars: RECENT_EVIDENCE_MAX_CHARS,
      })
    : { items: [], extractionPending: recentEvidencePending(db, {
        sourceId: req.sourceId,
        conversationId: req.conversationId,
        ...(projectId !== undefined ? { projectId } : {}),
      }) };
  const evidencePending = ev.extractionPending;
  // A16：只有真实续接意图且相关范围内确有未整理证据时才补充近期证据；
  // 普通查询（尤其未配置提取模型、pending 长期存在时）不得收到其他会话资料。
  if (continuation && evidencePending) {
    let evidenceUsed = 0;
    for (const item of ev.items) {
      const text = `[近期记录，未整理成长期记忆] ${item.actor}@${item.conversationId}：${item.text}`;
      const block: ContextBlock = { kind: 'recent_evidence', text, refs: [`event:${item.eventId}`] };
      const t = blockCost(block, counting);
      if (evidenceUsed + t > cfg.evidenceBudget || used + t > contentBudget) continue;
      blocks.push(block);
      evidenceUsed += t;
      used += t;
    }
  }

  const conversationKey = conversationScopeId(req.sourceId, req.conversationId);
  const retrievalStartedMs = performance.now();
  const memories = selectMemories(db, {
    store,
    userText: req.userText,
    ...(projectId !== undefined ? { projectId } : {}),
    conversationKey,
    visibleMemoryIds: req.visibleMemoryIds ?? [],
    ...(req.timeZone !== undefined ? { timeZone: req.timeZone } : {}),
    ...(opts.enabledPaths !== undefined ? { enabledPaths: opts.enabledPaths } : {}),
    ...(opts.rankingVariant !== undefined ? { rankingVariant: opts.rankingVariant } : {}),
    ...(opts.retrieval !== undefined ? { retrieval: opts.retrieval } : {}),
    observationRecallEnabled: opts.observationRecallEnabled === true,
    nowMs,
  });
  // S5-M3.1 预算信息增益：已覆盖分面且分面相关性低的大块，在预算紧张时
  // 让位于后续可能覆盖新分面的候选；不截断、不固定条数。
  const coveredFacets = new Set<string>();
  let memoryBlocksUsed = 0;
  // 存在性裁剪分级：长具体查询（内容二元组 ≥8）且首块存在性强（≥0.55）
  // 时，后续块存在性须达标（≥0.55×准入强度），否则为同主题异属性无关块；
  // 首块弱/短查询/跨语言（内容二元组不足）不裁剪，保留改写与互补事实。
  const admissionStrength = resolveRetrievalConfig(opts.retrieval, {
    ...(opts.rankingVariant !== undefined ? { rankingVariant: opts.rankingVariant } : {}),
    ...(opts.enabledPaths !== undefined ? { enabledPaths: opts.enabledPaths } : {}),
  }).admissionStrength;
  let topExistence: number | null = null;
  let queryBigramCount = 0;
  // S5-M3.3 D：按事实需求增量覆盖选择。多子句查询的每个子句是一个
  // 事实需求，判别二元组（子句间不共享）命中按候选池内文档频率加权
  // （1/df）：同实体兄弟事实共享的实体二元组权重低，属性判别二元组
  // 权重高。需求增益 ≥0.5（至少一个池内唯一判别二元组，或两个
  // 两候选共享者）的候选是互补事实，不受首块主导的存在性裁剪误排；
  // 增益不足且无新分面、而后续候选能覆盖未满足需求者延迟到第二轮，
  // 不先占预算。单子句查询无子句需求，行为与既有严格裁剪完全一致。
  // R10：multiFactCoverage 关闭时隔离全部多事实选择逻辑（子句需求延迟/B03 让位/
  // 第二轮冗余裁剪/互补豁免均以 needs 为前提），退化为 select 顺序+预算+存在性裁剪。
  const multiFactCoverage = resolveRetrievalConfig(opts.retrieval, {
    ...(opts.rankingVariant !== undefined ? { rankingVariant: opts.rankingVariant } : {}),
    ...(opts.enabledPaths !== undefined ? { enabledPaths: opts.enabledPaths } : {}),
  }).switches.multiFactCoverage;
  const needs = multiFactCoverage ? clauseNeeds(req.userText) : [];
  const needHits = memories.map((c) => clauseNeedHits(needs, c.row.text));
  const needDf = new Map<string, number>();
  for (const hits of needHits) {
    for (const clauseHits of hits) {
      for (const b of clauseHits) needDf.set(b, (needDf.get(b) ?? 0) + 1);
    }
  }
  const needSatisfied = needs.map(() => false);
  const needGainOf = (i: number): number => {
    let gain = 0;
    (needHits[i] ?? []).forEach((clauseHits, ci) => {
      if (needSatisfied[ci]) return;
      for (const b of clauseHits) gain += 1 / (needDf.get(b) ?? 1);
    });
    return gain;
  };
  // 未覆盖判别二元组增益（B03 冗余判定）：已入选块覆盖过的判别
  // 二元组不再计增益。仅用于冗余延迟/第二轮裁剪，不替代子句增益
  // 做存在性豁免——属性答案常不含查询属性词，期望事实的判别命中
  // 可与先入选的同实体兄弟事实完全相同，按未覆盖增益豁免/裁剪
  // 会同时误放异属性块、误杀期望事实（已知集实测多事实下降）。
  const coveredNeedBigrams = new Set<string>();
  const uncoveredGainOf = (i: number): number => {
    let gain = 0;
    for (const clauseHits of needHits[i] ?? []) {
      for (const b of clauseHits) {
        if (!coveredNeedBigrams.has(b)) gain += 1 / (needDf.get(b) ?? 1);
      }
    }
    return gain;
  };
  const historyQuery = /(之前|以前|此前|说过|提到|还记得|回忆|过去|曾经)/.test(req.userText);
  const attemptMemory = (i: number, secondRound = false): void => {
    const c = memories[i] as (typeof memories)[number];
    const text = `[记忆|${c.row.kind}|${c.row.scope}] ${c.row.text}`;
    const block: ContextBlock = { kind: 'memory', text, refs: [`memory:${c.row.id}@${c.row.revision}`] };
    const t = blockCost(block, counting);
    // 按预算逐整条选择：放不下就跳到下一条，不截断关键约束（§6.2 步骤 6）。
    if (used + t > contentBudget) return;
    const coverage = c.explain?.facet.coverage ?? [];
    const newFacets = coverage.filter((f) => !coveredFacets.has(f) && !f.startsWith('clause-weak:')).length;
    // B03 冗余裁剪（仅第二轮）：被延迟的候选在互补事实入选后，若
    // 需求全部满足、无未覆盖判别二元组且无新分面，是已注入事实的
    // 同实体/同主题重复，不再注入。第一轮不裁剪——期望事实可与
    // 先入选兄弟事实词面完全同构，须先给后续增益候选入选机会，
    // 再以增量为零裁剪重复块。历史查询旧版本价值豁免，forced 豁免。
    if (secondRound && needs.length >= 2 && memoryBlocksUsed >= 2
      && c.forced === undefined && !historyQuery
      && needSatisfied.every(Boolean) && uncoveredGainOf(i) === 0 && newFacets === 0
      // R09：含已选块没有的值承载片段（数值/时间/否定）时是互补事实，不得裁剪。
      && !hasUniqueValueTokens(c.row.text, blocks.filter((b) => b.kind === 'memory').map((b) => b.text))) return;
    const remaining = contentBudget - used;
    // 后续记忆块须带来新分面覆盖（槽位/子句/属性/实体）：同主题异属性
    // 文档即使预算充足也不注入；首块与历史价值由选择段保证。
    if (memoryBlocksUsed >= 2 && newFacets === 0 && (c.explain?.facet.score ?? 0.5) < 0.58
      && c.score < 0.6 * (memories[0]?.score ?? c.score)) return;
    if (memoryBlocksUsed > 0 && newFacets === 0 && (c.explain?.facet.score ?? 0.5) < 0.5
      && t > remaining / 2 && i < memories.length - 1) return;
    const existence = existenceScore(req.userText, c.row.text, coverage);
    if (memoryBlocksUsed === 0) {
      topExistence = existence.score;
      queryBigramCount = existence.queryBigrams;
    } else if (queryBigramCount >= 8 && topExistence !== null && topExistence >= 0.55
      && existence.score < 0.55 * admissionStrength) {
      // 覆盖未满足事实需求的互补候选豁免存在性裁剪：其全查询存在性
      // 低是因只回答一个子句（另一子句的词面稀释），不是无答案注入；
      // 分数下限防止弱相关候选靠单个判别二元组混入。
      const complementary = needs.length >= 2 && needGainOf(i) >= 0.5
        && c.score >= 0.3 * (memories[0]?.score ?? c.score);
      if (!complementary) return;
    }
    blocks.push(block);
    used += t;
    memoryBlocksUsed += 1;
    for (const f of coverage) coveredFacets.add(f);
    (needHits[i] ?? []).forEach((clauseHits, ci) => {
      const weighted = clauseHits.reduce((sum, b) => sum + 1 / (needDf.get(b) ?? 1), 0);
      if (weighted >= 1) needSatisfied[ci] = true;
      for (const b of clauseHits) coveredNeedBigrams.add(b);
    });
  };
  const deferred: number[] = [];
  for (let i = 0; i < memories.length; i += 1) {
    const c = memories[i] as (typeof memories)[number];
    // 增量覆盖优先：无需求增益，而未满足需求仍可由后续候选覆盖时，
    // 本候选延迟——重复/同主题块（即使带来新分面键）不得先占预算
    // 挤出互补事实；延迟不是丢弃，第二轮按同一规则竞争剩余预算。
    const candCoverage = c.explain?.facet.coverage ?? [];
    const candNewFacets = candCoverage
      .filter((f) => !coveredFacets.has(f) && !f.startsWith('clause-weak:')).length;
    const redundant = needSatisfied.every(Boolean)
      && uncoveredGainOf(i) === 0 && candNewFacets === 0;
    if (needs.length >= 2 && memoryBlocksUsed > 0 && c.forced === undefined
      && needGainOf(i) < 0.5
      && (needSatisfied.some((s) => !s) || redundant)
      && memories.some((_, j) => j > i
        && (needGainOf(j) >= 0.5 || uncoveredGainOf(j) >= 0.5))) {
      deferred.push(i);
      continue;
    }
    // B03 近义重复让位：本候选与后续候选覆盖相同子句需求、后续候选
    // 判别命中不弱于本候选且文本更长、本候选二元组三成半以上被后续
    // 候选包含时，本候选是信息较少的近义重复表达，延迟到第二轮，
    // 不得先占紧预算挤出互补事实或信息更全的同需求事实。
    if (needs.length >= 2 && c.forced === undefined && needGainOf(i) >= 0.5) {
      const bigramsOf = (s: string): Set<string> => {
        const norm = normalizeText(s);
        const out = new Set<string>();
        for (let k = 0; k + 1 < norm.length; k += 1) out.add(norm.slice(k, k + 2));
        return out;
      };
      const mine = bigramsOf(c.row.text);
      const clauseWeighted = (idx: number, ci: number): number =>
        (needHits[idx]?.[ci] ?? []).reduce((sum, b) => sum + 1 / (needDf.get(b) ?? 1), 0);
      const dominated = memories.some((later, j) => {
        if (j <= i || later.row.text.length <= c.row.text.length) return false;
        const sameNeeds = needs.every((_, ci) =>
          clauseWeighted(i, ci) === 0 || clauseWeighted(j, ci) >= clauseWeighted(i, ci));
        if (!sameNeeds) return false;
        // R09：字符包含不是事实等价证明；本候选值片段未被后续候选包含时不让位。
        if (hasUniqueValueTokens(c.row.text, [later.row.text])) return false;
        const theirs = bigramsOf(later.row.text);
        let shared = 0;
        for (const b of mine) if (theirs.has(b)) shared += 1;
        return mine.size > 0 && shared / mine.size >= 0.35;
      });
      if (dominated) {
        deferred.push(i);
        continue;
      }
    }
    attemptMemory(i);
  }
  // 第二轮：延迟候选在互补事实入选后按同一裁剪规则竞争剩余预算，
  // 并受 B03 冗余裁剪（增量覆盖为零的重复块不再注入）。
  for (const i of deferred) attemptMemory(i, true);
  if (opts.onRetrievalDiagnostics !== undefined) {
    const resolved = resolveRetrievalConfig(opts.retrieval, {
      ...(opts.rankingVariant !== undefined ? { rankingVariant: opts.rankingVariant } : {}),
      ...(opts.enabledPaths !== undefined ? { enabledPaths: opts.enabledPaths } : {}),
    });
    opts.onRetrievalDiagnostics({
      equivalenceKey: resolved.equivalenceKey,
      multiFactCoverage: resolved.switches.multiFactCoverage,
      equivalentNotes: resolved.equivalentNotes,
      embeddingStatus: resolved.embeddingStatus,
      candidates: selectMemoriesDiagnostics.last,
      selectedMemoryIds: memories.map((m) => m.row.id),
      planMemoryRefs: blocks.filter((b) => b.kind === 'memory').flatMap((b) => b.refs),
      timingMs: performance.now() - retrievalStartedMs,
    });
  }

  const blockSha256 = createHash('sha256')
    .update(blocks.map((b) => `${b.kind} ${b.text}`).join(''))
    .digest('hex');

  let coverage: ContextPlan['coverage'] = 'unknown';
  if (evidencePending || hasPendingExtraction(db, req.sourceId, req.conversationId)) coverage = 'partial';
  else {
    const rows = db.all<{ coverage: string }>(
      'SELECT coverage FROM conversations WHERE NOT (source_id=? AND native_id=?)',
      req.sourceId,
      req.conversationId,
    );
    if (rows.length === 0) coverage = 'unknown';
    else if (rows.some((r) => r.coverage === 'partial')) coverage = 'partial';
    else if (rows.every((r) => r.coverage === 'complete_range')) coverage = 'complete_range';
    else coverage = 'unknown';
  }

  return withRelatedMaintenance(db, store, {
    planId: randomUUID(),
    memoryRevision: revision,
    turnKey: req.turnKey,
    requestKey: req.requestKey,
    mode: req.mode,
    blocks,
    blockSha256,
    // 空计划不注入任何内容：外层格式开销也不计入（estimatedTokens=0）。
    estimatedTokens: blocks.length === 0 ? 0 : PLAN_ENVELOPE_OVERHEAD + used,
    tokenEstimate: counting.kind,
    budget,
    coverage,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(candidates.length > 0 ? { projectCandidates: candidates } : {}),
    ...(taskId !== undefined ? { taskId } : {}),
    ...(taskId !== undefined ? { taskRef: `task:${taskId}`, taskDetailHint: `按需读取 task:${taskId} 的详情` } : {}),
    ...(continuation ? { continuation: true } : {}),
  }, req, opts, nowMs);
}

/** dynamic 必须由 source 注册能力中 verified 的 dynamicInject 支持（§7.1）。 */
export function assertModeSupported(store: Store, req: ContextRequest): void {
  if (req.mode !== 'dynamic') return;
  const source = store.source(req.sourceId);
  if (source === undefined) throw new UmcmError('NOT_FOUND', 'sourceId 未注册');
  if (sourceCapability(store, req.sourceId, 'dynamicInject') !== 'verified') {
    throw new UmcmError('CAPABILITY_UNSUPPORTED', '该来源未登记 verified 的 dynamicInject 能力');
  }
}

export function planWithCache(
  db: DbAdapter,
  store: Store,
  cache: PlanCache,
  req: ContextRequest,
  nowMs = cache.nowMs(),
  opts: PlanOptions = {},
): ContextPlan {
  return planWithCacheIdentity(db, store, cache, req, nowMs, opts).plan;
}

/**
 * R14：计划生成与请求身份单一来源。只读连接生成计划时，身份元数据随计划
 * 一并返回，主连接持久化必须原样使用（persistPlanToLedger 的 identity 为
 * 必填参数，遗漏即编译错误），不得在持久化阶段重新猜测。
 */
export function planWithCacheIdentity(
  db: DbAdapter,
  store: Store,
  cache: PlanCache,
  req: ContextRequest,
  nowMs = cache.nowMs(),
  opts: PlanOptions = {},
): { plan: ContextPlan; identity: PlanRequestIdentity; pendingCache: { key: string; entry: PlanCacheEntry } | null } {
  const cfg = resolveConfig(opts);
  // R05：缓存键只由 (source, conversation, requestKey, mode) 决定，与 validate/feedback
  // 同一键函数；配置等价键进入输入指纹——等价配置（降级≡基础）同键复用，
  // 非等价配置同 requestKey 冲突，不再生成找不到的计划。
  const configKey = resolveRetrievalConfig(opts.retrieval, {
    ...(opts.rankingVariant !== undefined ? { rankingVariant: opts.rankingVariant } : {}),
    ...(opts.enabledPaths !== undefined ? { enabledPaths: opts.enabledPaths } : {}),
  }).equivalenceKey;
  const key = cache.key(req.sourceId, req.conversationId, req.requestKey, req.mode);
  const countingKind = resolveCounting(store, req.sourceId).kind;
  const hash = inputHashOf(req, effectiveBudget(req, cfg), configKey, cfg, countingKind);
  const cached = cache.get(key);
  if (cached !== undefined) {
    const { revision, entRevision } = db.readSnapshot(() => ({
      revision: store.memoryRevision(),
      entRevision: entityRevision(db),
    }));
    if (cached.inputHash !== hash) {
      throw new UmcmError('OPERATION_CONFLICT', '同一 requestKey 已用于不同输入');
    }
    if (cached.revision !== revision) {
      throw new UmcmError('PLAN_STALE', 'memory_revision 已变化，请使用新的 requestKey 重新计划');
    }
    if (cached.entityRevision !== undefined && cached.entityRevision !== entRevision) {
      throw new UmcmError('PLAN_STALE', '实体关系已变化，请使用新的 requestKey 重新计划');
    }
    return {
      plan: withRelatedMaintenance(db, store, cached.plan, req, opts, nowMs),
      identity: { inputHash: hash, entityRevision: entRevision, configKey },
      pendingCache: null,
    };
  }
  const { plan, entRevision } = db.readSnapshot(() => {
    assertModeSupported(store, req);
    return { plan: planContext(db, store, req, nowMs, opts), entRevision: entityRevision(db) };
  });
  // R06：账本已有同 requestKey 计划时（重启/淘汰后重试、只读连接），
  // 先核对完整指纹再决定复用既有 planId 或冲突；冲突时不写缓存，避免污染。
  try {
    const existing = findPlan(db, req.sourceId, req.conversationId, req.requestKey, req.mode);
    if (existing !== undefined) {
      const existingHash = planNoteInputHash(existing.note);
      // R14：身份判定先于内容判定。空指纹存量行 fail-closed；
      // 指纹不同 = 请求冲突；指纹相同而内容不同 = 状态/时间变化 PLAN_STALE。
      if (existingHash === null) {
        throw new UmcmError('OPERATION_CONFLICT', '同一 requestKey 的既有计划无完整输入指纹（历史存量），请使用新的 requestKey', 'recall_plan_identity_missing');
      }
      if (existingHash !== hash || existing.turnKey !== req.turnKey || existing.budget !== plan.budget) {
        throw new UmcmError('OPERATION_CONFLICT', '同一 requestKey 已存在指纹不同的召回计划', 'recall_plan_conflict');
      }
      if (existing.blockSha256 !== plan.blockSha256) {
        throw new UmcmError('PLAN_STALE', '同一 requestKey 的计划内容已因状态或时间变化而失效，请使用新的 requestKey 重新计划', 'recall_plan_stale');
      }
      // 内容指纹一致的重试复用既有身份；revision 取当前值（内容未变，
      // 无关变更不使幂等重试失效），账本历史记录不回改。
      plan.planId = existing.planId;
    }
  } catch (err) {
    if (err instanceof UmcmError && (err.code === 'OPERATION_CONFLICT' || err.code === 'PLAN_STALE')) throw err;
    // Hotfix2 R22/C03：账本不可读不得静默降级为无账本计划；身份无法核对
    // 时以可重试错误失败，恢复后同 requestKey 可合法重试。
    throw new UmcmError('STORE_UNAVAILABLE', '召回账本暂时不可用，请重试', 'recall_ledger_unavailable');
  }
  // 持久化成功（或只读连接下由 HTTP 主连接持久化）后才写缓存；
  // persist 冲突时不留污染条目。返回 ID 以账本为准。
  const identity: PlanRequestIdentity = { inputHash: hash, entityRevision: entRevision, configKey };
  const entry: PlanCacheEntry = {
    plan,
    inputHash: hash,
    revision: plan.memoryRevision,
    createdMs: nowMs,
    expiresAtMs: planValidityExpiryMs(db, plan, nowMs, nowMs + cache.ttl, {
      sourceId: req.sourceId,
      conversationId: req.conversationId,
      projectId: plan.projectId ?? null,
    }),
    mode: req.mode,
    entityRevision: entRevision,
    configKey,
    feedback: [],
  };
  if (opts.persist === 'deferred') {
    // 只读计算阶段：不持久化、不写成功缓存；主连接落账成功后 commitPlanCache。
    return { plan, identity, pendingCache: { key, entry } };
  }
  const actualPlanId = persistPlanToLedger(db, store, plan, req, nowMs, identity);
  plan.planId = actualPlanId;
  cache.set(key, entry);
  return { plan, identity, pendingCache: null };
}

/** Hotfix2 R22：deferred 计划在主连接账本持久化成功后才进入成功缓存。 */
export function commitPlanCache(
  cache: PlanCache,
  pending: { key: string; entry: PlanCacheEntry } | null,
): void {
  if (pending !== null) cache.set(pending.key, pending.entry);
}

export function validatePlan(
  cache: PlanCache,
  req: PlanValidateRequest,
  currentRevision: number,
  currentEntityRevision?: number,
): { valid: true; planId: string; blockSha256: string; memoryRevision: number; expiresAtMs: number } {
  const key = cache.key(req.sourceId, req.conversationId, req.requestKey, req.mode);
  const entry = cache.get(key);
  if (entry === undefined || entry.plan.planId !== req.planId) {
    const other = cache.findByPlanId(req.planId);
    if (other !== undefined && other.mode !== req.mode) {
      throw new UmcmError('OPERATION_CONFLICT', 'mode 与计划不匹配');
    }
    // TTL 到期、LRU 淘汰或 Core 重启后旧 planId 不可用。
    throw new UmcmError('PLAN_EXPIRED', '计划不存在或已过期，需要重新计划');
  }
  if (entry.revision !== currentRevision || req.memoryRevision !== currentRevision) {
    throw new UmcmError('PLAN_STALE', '计划版本与当前 memory_revision 不一致');
  }
  if (currentEntityRevision !== undefined && entry.entityRevision !== undefined
    && entry.entityRevision !== currentEntityRevision) {
    throw new UmcmError('PLAN_STALE', '实体关系已变化，计划失效');
  }
  return {
    valid: true,
    planId: entry.plan.planId,
    blockSha256: entry.plan.blockSha256,
    memoryRevision: entry.revision,
    expiresAtMs: cache.expiryOfEntry(entry),
  };
}

export type FeedbackEvidence = {
  /** 该来源登记的 dynamicInject 能力是否为 verified（由 Core 读取注册记录，不信任请求）。 */
  dynamicInjectVerified: boolean;
};

export type FeedbackResult = {
  accepted: boolean;
  /**
   * 兼容字段（Hotfix2 R25 明确定义）：本次反馈经证据裁决后的有效提交状态
   * （applied 证据不足降级 unverified；tool_returned 原样）。它不是账本
   * 实际状态——实际状态见 persistedStatus，提交原值见 submittedStatus。
   */
  status: string;
  submittedStatus: string;
  /** 裁决时账本实际状态；HTTP 落账后以落账后状态覆盖。无账本直调为 null。 */
  persistedStatus: string | null;
  /** 是否真正产生账本状态转换；裁决阶段为预测值，HTTP 以落账结果覆盖。 */
  transitioned: boolean | null;
  duplicate: boolean;
  reason?: string;
};

function mappedFeedbackStatus(status: string): PlanStatus {
  if (status === 'applied' || status === 'skipped') return status;
  if (status === 'tool_returned') return 'returned';
  return 'unverified';
}

/**
 * Hotfix3 R28 观察时间资格契约（唯一判定入口，全部反馈路径共用）：
 * - planCreatedMs：账本 created_ms/returned_ms 的较大者（计划交付前不可能注入），
 *   无账本直调取缓存条目 createdMs；receivedMs：Core 接收反馈的系统时间。
 * - observedAtMs 是宿主声明的实际注入事件时间，须为有限安全整数毫秒，
 *   且落在 [planCreatedMs-TOL, receivedMs+TOL] 因果区间内。
 * - TOL=120s：宿主与 Core 预期同机/同局域网（Adapter 同宿主时钟生成
 *   observedAtMs），覆盖 NTP 误差、移动设备漂移与排队，远小于一天级宽限，
 *   且小于计划缓存 TTL（5 分钟），不足以伪造跨日历史注入。
 * - 秒/微秒误作毫秒只报 unit_suspect，不自动换算；非法时间不静默替代
 *   当前时间。返回 null 表示时间资格成立，否则为明确拒绝理由码。
 */
export const OBSERVED_AT_TOLERANCE_MS = 120_000;
const OBSERVED_AT_MAX_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z

export function observedAtProblem(
  observedAtMs: unknown,
  planCreatedMs: number,
  receivedMs: number,
  required: boolean,
): string | null {
  if (observedAtMs === undefined || observedAtMs === null) {
    return required ? 'missing_observed_at' : null;
  }
  if (typeof observedAtMs !== 'number' || !Number.isFinite(observedAtMs)
    || !Number.isSafeInteger(observedAtMs) || observedAtMs <= 0) {
    return 'observed_at_invalid';
  }
  if (!Number.isFinite(planCreatedMs) || planCreatedMs <= 0
    || !Number.isFinite(receivedMs) || receivedMs <= 0) {
    return 'observed_at_unverifiable_plan_time';
  }
  const lo = planCreatedMs - OBSERVED_AT_TOLERANCE_MS;
  const hi = receivedMs + OBSERVED_AT_TOLERANCE_MS;
  if (observedAtMs >= lo && observedAtMs <= hi) return null;
  // 单位混用只诊断不换算：秒值 x1000 或微秒值 /1000 落入因果区间
  // （微秒值本身超出毫秒表示范围，须先于超范围判定）。
  if ((observedAtMs * 1000 >= lo && observedAtMs * 1000 <= hi)
    || (observedAtMs / 1000 >= lo && observedAtMs / 1000 <= hi)) {
    return 'observed_at_unit_suspect';
  }
  if (observedAtMs > OBSERVED_AT_MAX_MS) return 'observed_at_invalid';
  return observedAtMs < lo ? 'observed_at_before_plan' : 'observed_at_after_receive';
}

/**
 * Hotfix2 R24 迟到 applied 判定：依据计划条目所指记忆的实际失效时刻与
 * 真实观察时间，而不是全局 memoryRevision/entityRevision 是否变化。
 * - 无关写入推进 revision 不使合法反馈失效；
 * - 观察发生在失效（撤销进 review、版本被取代、证据组全失效、抑制、
 *   到期）之前 = 合法迟到反馈，记录历史注入但不恢复当前召回资格；
 * - 观察发生在失效之后、或记忆已删除且无法证明观察在删除之前 =
 *   保守拒绝（unverified），不伪造注入资格。
 * 观察时间缺失/证据不足由调用方先行降级，此处只处理有观察时间的 applied。
 */
function appliedAfterInvalidation(
  db: DbAdapter,
  planId: string,
  observedAtMs: number,
): string | null {
  let items;
  try {
    items = planItems(db, planId).filter((i) => i.itemStatus === 'selected');
  } catch {
    return 'plan_items_unavailable';
  }
  for (const item of items) {
    const mem = db.get<{
      status: string; revision: number; updated_ms: number;
      valid_to_ms: number | null; scope: string; scope_id: string; subject_key: string;
      control_generation: number | null;
    }>(
      'SELECT status,revision,updated_ms,valid_to_ms,scope,scope_id,subject_key,control_generation FROM memories WHERE id=?',
      item.memoryId,
    );
    if (mem === undefined) {
      // 已删除/遗忘：无删除时刻记录，无法证明观察在删除之前，保守拒绝。
      return 'applied_after_memory_removed';
    }
    if (mem.valid_to_ms !== null && observedAtMs >= mem.valid_to_ms) {
      return 'applied_after_memory_expired';
    }
    if (mem.status !== 'active' && observedAtMs >= mem.updated_ms) {
      return 'applied_after_memory_invalidated';
    }
    if (mem.revision !== item.revision) {
      const next = db.get<{ recorded_ms: number }>(
        'SELECT MIN(recorded_ms) AS recorded_ms FROM memory_version_states WHERE memory_id=? AND revision>?',
        item.memoryId, item.revision,
      );
      if (next !== undefined && next.recorded_ms !== null && observedAtMs >= next.recorded_ms) {
        return 'applied_after_version_superseded';
      }
    }
    const groups = db.all<{ invalid_ms: number | null }>(
      'SELECT invalid_ms FROM memory_evidence_groups WHERE memory_id=? AND revision=?',
      item.memoryId, item.revision,
    );
    if (groups.length > 0 && groups.every((g) => g.invalid_ms !== null && observedAtMs >= (g.invalid_ms as number))) {
      return 'applied_after_evidence_revoked';
    }
    const control = db.get<{ created_ms: number }>(
      `SELECT MIN(created_ms) AS created_ms FROM memory_controls
        WHERE state='blocked' AND subject_key=?
          AND (scope='global' OR (scope=? AND scope_id=?))`,
      mem.subject_key, mem.scope, mem.scope_id,
    );
    if (control !== undefined && control.created_ms !== null && observedAtMs >= control.created_ms
      && (mem.control_generation ?? 0) <= 0) {
      return 'applied_after_suppression';
    }
  }
  return null;
}

/**
 * Hotfix2 契约 C（反馈验证—状态转换—回执）单一裁决入口：
 * - 有 ledgerDb 时账本是唯一权威：缓存命中/淘汰/重启/读写连接/基础与
 *   增强模式走同一判定，缓存只作 RAM 重复提示，不决定合法性；
 * - 全局 revision/entityRevision 变化本身不拒绝反馈（注入前新鲜度由
 *   validatePlan 负责）；迟到 applied 按观察时间与条目失效时刻判定；
 * - applied 必须具备真实出站请求证据且 block hash 匹配，工具返回不构成
 *   applied；duplicate 以账本状态机是否产生转换为准；
 * - 无 ledgerDb 的直调保留 RAM 裁决（兼容内部调用），语义与账本路径一致，
 *   仅 persistedStatus/transitioned 为 null。
 */
export function recordFeedback(
  cache: PlanCache,
  fb: PlanFeedback,
  currentRevision: number,
  evidence: FeedbackEvidence = { dynamicInjectVerified: false },
  currentEntityRevision?: number,
  ledgerDb?: DbAdapter,
  receivedMs: number = Date.now(),
): FeedbackResult {
  void currentRevision;
  void currentEntityRevision;
  const key = cache.key(fb.sourceId, fb.conversationId, fb.requestKey, fb.mode);
  const entry = cache.get(key);
  const cacheHit = entry !== undefined && entry.plan.planId === fb.planId;
  if (!cacheHit) {
    const other = cache.findByPlanId(fb.planId);
    if (other !== undefined && other.mode !== fb.mode) {
      throw new UmcmError('OPERATION_CONFLICT', '反馈 mode 与计划不匹配');
    }
  }

  const ledgerPlan = ledgerDb !== undefined ? getPlan(ledgerDb, fb.planId) : undefined;
  if (ledgerPlan !== undefined
    && (ledgerPlan.sourceId !== fb.sourceId
      || ledgerPlan.conversationId !== fb.conversationId
      || ledgerPlan.requestKey !== fb.requestKey
      || ledgerPlan.mode !== fb.mode)) {
    throw new UmcmError('OPERATION_CONFLICT', '反馈计划身份与账本记录不匹配');
  }
  if (!cacheHit && ledgerPlan === undefined) {
    return {
      accepted: false, status: 'unverified', submittedStatus: fb.status,
      persistedStatus: null, transitioned: false, duplicate: false,
      reason: 'plan_not_found_or_expired',
    };
  }
  const blockSha256 = ledgerPlan?.blockSha256 ?? (entry as PlanCacheEntry).plan.blockSha256;

  let status: string = fb.status;
  let reason = fb.reason;
  // R28：观察时间资格在全部路径统一判定（暖/冷缓存、账本恢复、重启、
  // HTTP/CLI/Adapter、基础/增强）。非法时间不推进账本、不写注入记录、
  // 不破坏已有 applied；修正后合法反馈可重试。账本时间为权威下界。
  const planCreatedMs = ledgerPlan !== undefined
    ? Math.max(ledgerPlan.createdMs, ledgerPlan.returnedMs ?? 0)
    : (entry as PlanCacheEntry).createdMs;
  const timeProblem = observedAtProblem(
    fb.observedAtMs, planCreatedMs, receivedMs, fb.status === 'applied',
  );
  if (fb.status === 'applied') {
    const problems: string[] = [];
    if (fb.mode !== 'dynamic') problems.push('applied_requires_dynamic_mode');
    if (!evidence.dynamicInjectVerified) problems.push('applied_requires_verified_dynamic_inject');
    if (fb.observedBlockSha256 === undefined || fb.observedBlockSha256 !== blockSha256) {
      problems.push('block_hash_mismatch');
    }
    if (timeProblem !== null) problems.push(timeProblem);
    if (problems.length === 0 && ledgerDb !== undefined && ledgerPlan !== undefined) {
      const invalid = appliedAfterInvalidation(ledgerDb, fb.planId, fb.observedAtMs as number);
      if (invalid !== null) problems.push(invalid);
    }
    if (problems.length > 0) {
      status = 'unverified';
      reason = problems.join(',');
      if (timeProblem !== null) {
        return {
          accepted: false, status, submittedStatus: fb.status,
          persistedStatus: ledgerPlan?.status ?? null, transitioned: false,
          duplicate: ledgerPlan?.status === 'applied', reason,
        };
      }
    }
  } else if (timeProblem !== null) {
    return {
      accepted: false, status: 'unverified', submittedStatus: fb.status,
      persistedStatus: ledgerPlan?.status ?? null, transitioned: false,
      duplicate: ledgerPlan?.status === 'applied', reason: timeProblem,
    };
  }
  const mapped = mappedFeedbackStatus(status);

  let duplicate: boolean;
  let transitioned: boolean | null;
  if (ledgerPlan !== undefined) {
    transitioned = PLAN_STATUS_TRANSITIONS[ledgerPlan.status].includes(mapped);
    duplicate = !transitioned;
  } else if (entry !== undefined) {
    duplicate = entry.feedback.some(
      (f) => f.status === status
        && f.observedBlockSha256 === fb.observedBlockSha256
        && f.observedAtMs === fb.observedAtMs
        && f.reason === reason,
    );
    transitioned = null;
  } else {
    duplicate = false;
    transitioned = null;
  }

  if (cacheHit && entry !== undefined) {
    const ramDuplicate = entry.feedback.some(
      (f) => f.status === status
        && f.observedBlockSha256 === fb.observedBlockSha256
        && f.observedAtMs === fb.observedAtMs
        && f.reason === reason,
    );
    if (!ramDuplicate) {
      entry.feedback.push({
        status,
        ...(fb.observedBlockSha256 !== undefined ? { observedBlockSha256: fb.observedBlockSha256 } : {}),
        ...(fb.observedAtMs !== undefined ? { observedAtMs: fb.observedAtMs } : {}),
        ...(reason !== undefined ? { reason } : {}),
      });
      while (entry.feedback.length > MAX_FEEDBACK_PER_PLAN) entry.feedback.shift();
    }
  }
  return {
    accepted: true,
    status,
    submittedStatus: fb.status,
    persistedStatus: ledgerPlan?.status ?? null,
    transitioned,
    duplicate,
    ...(reason !== undefined ? { reason } : {}),
  };
}

/* ------------------------------ S5-M2.1 召回账本接线 ------------------------------ */

function parseMemoryRef(ref: string): { memoryId: string; revision: number } | null {
  const m = /^memory:([^@]+)@(\d+)$/.exec(ref);
  if (m === null) return null;
  return { memoryId: m[1] as string, revision: Number(m[2]) };
}

/**
 * V01：把一次计划及其实际返回的记忆版本写入持久化账本。
 * 只记录身份、版本与指纹，不记录注入正文。
 */
export function persistPlanToLedger(
  db: DbAdapter,
  store: Store,
  plan: ContextPlan,
  req: ContextRequest,
  nowMs: number,
  identity: PlanRequestIdentity,
): string {
  try {
    const counting = resolveCounting(store, req.sourceId);
    const items: RecallItemInput[] = [];
    for (const block of plan.blocks) {
      if (block.kind !== 'memory') continue;
      for (const ref of block.refs ?? []) {
        const parsed = parseMemoryRef(ref);
        if (parsed === null) continue;
        const row = db.get<{ text: string }>('SELECT text FROM memories WHERE id=?', parsed.memoryId);
        items.push({
          memoryId: parsed.memoryId,
          revision: parsed.revision,
          contentSha256: contentFingerprint(row?.text ?? block.text),
          blockSha256: createHash('sha256').update(block.text).digest('hex'),
          charLen: block.text.length,
          estimatedTokens: blockCost(block, counting),
          itemStatus: 'selected',
        });
      }
    }
    // 账本计划+条目+returned 状态单事务落盘，避免逐语句 fsync 把召回 P95 推过门禁。
    const result = db.transaction(() => {
      const r = persistPlan(db, {
      planId: plan.planId,
      sourceId: req.sourceId,
      conversationId: req.conversationId,
      turnKey: req.turnKey,
      requestKey: req.requestKey,
      mode: req.mode,
      blockSha256: plan.blockSha256,
      memoryRevision: plan.memoryRevision,
      budget: plan.budget,
      estimatedTokens: plan.estimatedTokens,
      tokenEstimate: plan.tokenEstimate,
      items,
      nowMs,
      expiresMs: null,
        note: JSON.stringify({
          coverage: plan.coverage,
          entityRevision: identity.entityRevision,
          configKey: identity.configKey,
        }),
        inputHash: identity.inputHash,
      });
      if (!r.idempotent) recordPlanStatus(db, r.planId, 'returned', nowMs);
      return r;
    });
    // R06：返回账本实际 planId（幂等复用时为既有 ID），调用方必须以此为准。
    return result.planId;
  } catch (err) {
    if (err instanceof UmcmError && (err.code === 'OPERATION_CONFLICT' || err.code === 'PLAN_STALE')) throw err;
    // Hotfix2 R22：账本持久化失败不得伪装成功。只读连接调用方必须走
    // deferred 契约（planWithCacheIdentity persist:'deferred'），此处任何
    // 失败一律可重试错误，事务回滚保证无 returned/孤立记录。
    throw new UmcmError(
      'STORE_UNAVAILABLE',
      '召回账本持久化失败，请重试',
      db.readOnly ? 'recall_ledger_readonly_deferred_required' : 'recall_ledger_persist_failed',
    );
  }
}

/**
 * V04：会话内重复召回控制（显式开启，默认关闭以保持 M2 行为）。
 * 已在本会话注入且版本未变化的记忆返回 true；产生新版本或时间状态变化的记忆需要重新注入。
 */
export function isRedundantInjection(
  db: DbAdapter,
  sourceId: string,
  conversationId: string,
  memoryId: string,
  revision: number,
  sinceMs: number,
): boolean {
  const injected = injectedVersions(db, sourceId, conversationId, { sinceMs });
  const hit = injected.find((i) => i.memoryId === memoryId);
  if (hit === undefined) return false;
  const changed = memoryChangedSince(db, memoryId, hit.revision, hit.createdMs);
  return !changed.changed && hit.revision === revision;
}

export type FeedbackLedgerResult =
  | { persisted: true; transitioned: boolean; persistedStatus: string }
  | { persisted: false; reason: 'not_accepted' | 'plan_not_in_ledger' | 'ledger_write_failed'; persistedStatus: string | null };

/**
 * V02/R18/R20：把宿主反馈写入持久化账本。状态机 CAS 保证重复/迟到反馈
 * 不回退（applied 吸收）；tool_returned 映射 returned、unsupported 映射
 * unverified。返回判别式结果，写失败不得被调用方当成功吞掉（R20）；
 * CAS 0 行但计划存在 = 幂等无操作，视为已持久化。
 */
export function recordFeedbackToLedger(
  db: DbAdapter,
  fb: PlanFeedback,
  result: FeedbackResult,
  nowMs = Date.now(),
): FeedbackLedgerResult {
  if (!result.accepted) return { persisted: false, reason: 'not_accepted', persistedStatus: result.persistedStatus };
  const status = result.status === 'applied' || result.status === 'skipped'
    ? result.status
    : result.status === 'tool_returned' ? 'returned' : 'unverified';
  try {
    const before = getPlan(db, fb.planId);
    if (before === undefined) {
      return { persisted: false, reason: 'plan_not_in_ledger', persistedStatus: null };
    }
    const changed = db.transaction(() => {
      const n = recordPlanStatus(db, fb.planId, status, nowMs, result.reason);
      // R28-E：新 applied 转换记录观察/持久化时间供后续审计（遗留行无此
      // 字段，不回填、不重分类）；与状态转换同事务，失败整体回滚。
      if (n > 0 && status === 'applied' && typeof fb.observedAtMs === 'number') {
        const cur = getPlan(db, fb.planId);
        if (cur !== undefined) {
          db.run('UPDATE recall_plans SET note=? WHERE plan_id=?',
            mergePlanNote(cur.note, {
              feedbackObservedAtMs: fb.observedAtMs,
              feedbackPersistedMs: nowMs,
            }), fb.planId);
        }
      }
      return n;
    });
    const after = getPlan(db, fb.planId);
    return { persisted: true, transitioned: changed > 0, persistedStatus: after?.status ?? before.status };
  } catch {
    let persistedStatus: string | null = result.persistedStatus;
    try { persistedStatus = getPlan(db, fb.planId)?.status ?? persistedStatus; } catch { /* 保持裁决时状态 */ }
    return { persisted: false, reason: 'ledger_write_failed', persistedStatus };
  }
}
