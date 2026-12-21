import { DbAdapter } from './db';
import { conversationScopeId } from './identity';
import { orderConversationEvents } from './order';
import { Store, newId } from './store';
import { commitCandidates, type CandidateOutcome, type MemoryRow } from './memory';
import { factClaimOf } from './fact-relation';
import { retrieveCandidates } from './candidates';
import type { RetrievalConfig } from './retrieval';
import { memoryEligible } from './validity';
import { observationCurrentEligible, primeObservationCandidates } from './observation';
import { applyTaskCandidates, type TaskCandidateOutcome } from './task';
import { REVOKED_MARK } from './revoke';
import { parseExtractionOutput, parseModelJson, type ExtractionInput } from '../contracts/extract';
import { ModelError, estimatePhysicalInputTokens, estimateTokens, type ModelClient } from '../runtime/model';
import { isSuppressed, suppressionReason, suppressionReasonPrepared, prepareControls, buildSuppressionIndex, type PreparedControls } from './controls';
import { tokenize } from './tokenize';
import { UmcmError } from '../contracts/errors';
import { eventClass } from './source-class';
import { guardExtractionCandidates } from './backflow';

export type WorkerState = 'idle' | 'running' | 'paused_no_model' | 'paused_budget';

export type ExtractConfig = {
  maxEventsPerRun: number;
  maxInputTokens: number;
  maxOutputTokens: number;
  batchMinEvents: number;
  batchMinTokens: number;
  idleMs: number;
  supportPrefixChars: number;
  maxAutoRetries: number;
  maxInvalidOutputRetries: number;
  maxResubmits: number;
  budgetWindowMs: number;
  budgetMaxRequests: number;
  budgetMaxInputTokens: number;
  budgetMaxOutputTokens: number;
  requestTimeoutMs: number;
};

export const DEFAULT_EXTRACT_CONFIG: ExtractConfig = {
  maxEventsPerRun: 32,
  maxInputTokens: 6000,
  maxOutputTokens: 1000,
  batchMinEvents: 8,
  batchMinTokens: 1500,
  idleMs: 90_000,
  supportPrefixChars: 300,
  maxAutoRetries: 2,
  maxInvalidOutputRetries: 1,
  maxResubmits: 2,
  budgetWindowMs: 24 * 3600 * 1000,
  budgetMaxRequests: 32,
  budgetMaxInputTokens: 192_000,
  budgetMaxOutputTokens: 32_000,
  requestTimeoutMs: 60_000,
};

type EventRowLite = {
  id: number;
  source_id: string;
  conversation_id: string;
  text: string | null;
  actor: string;
  phase: string;
  occurred_ms: number | null;
  received_ms: number;
  extract_status: string;
  extract_attempts: number;
  extract_run_id: string | null;
  extract_error: string | null;
};

type HeldEvent = {
  id: number;
  is_current: number;
  auto_eligible: number;
  extract_error: string | null;
  extract_attempts?: number;
};

export type RunOutcome = {
  runId: string;
  state: 'done' | 'retry' | 'failed' | 'cancelled' | 'blocked' | 'skipped';
  reason?: string;
  eventIds: number[];
  memories: CandidateOutcome[];
  tasks: TaskCandidateOutcome[];
};

export type BudgetUsage = { requests: number; inputTokens: number; outputTokens: number };

/** A07：会话键（来源 + 会话），用于会话间调度公平。 */
function convKeyOf(e: { source_id: string; conversation_id: string }): string {
  return `${e.source_id}\u0000${e.conversation_id}`;
}

/** §5.3 一次物理请求的完整口径：实际发送内容、证据范围与待办覆盖范围。 */
export type ExtractionRequest = {
  input: ExtractionInput;
  /** 本次实际发送给模型的事件（含 support） */
  evidenceEventIds: number[];
  /** 本次被领取的真人候选事件（参与完成结算） */
  coverageEventIds: number[];
  /** 事件 ID → 实际发送的文本片段（support 为截断片段），引用必须在此范围内逐字核对 */
  sentText: Map<number, string>;
  inputTokens: number;
  /** R05：统一候选检索及实际进入模型输入的基线记录。 */
  retrieval: {
    candidateMemoryIds: string[];
    selectedMemoryIds: string[];
    selectedTaskIds: string[];
    diagnostics: ReturnType<typeof retrieveCandidates>['diagnostics'];
    /** S5-M3.2 D1：提取前实体/待确认/历史上下文（纳入同一预算，标注非事实）。 */
    entityContext?: {
      mentions: { aliasText: string; canonicalNames: string[]; ambiguous: boolean }[];
      expansionTerms: string[];
      pendingMemoryIds: string[];
      historicalMemoryIds: string[];
    };
  };
};

export type RunSummary = {
  runId: string;
  sourceId: string;
  conversationId: string;
  state: string;
  trigger: string;
  eventCount: number;
  startedAtMs: number;
  finishedAtMs: number | null;
  lastError: string | null;
};

function isEligible(e: HeldEvent): boolean {
  return (
    e.is_current === 1 &&
    e.auto_eligible === 1 &&
    (e.extract_error === null || !e.extract_error.startsWith(REVOKED_MARK))
  );
}

export class ExtractionScheduler {
  /** 是否有在途模型请求（自动调度与人工触发共用同一互斥）。 */
  private inFlight = false;
  /** A07：会话最近一次被领取的时间（纯调度用的内存态，不新增持久化结构）。 */
  private readonly lastClaimedAtMs = new Map<string, number>();
  /**
   * F02：单次领取内的只读快照缓存（仅在 claim() 期间有效，结束后立即丢弃）。
   *  - claimPrepared：控制记录与选择器密钥，避免逐条事件重复查询 memory_controls；
   *  - claimConvRows：会话事件的可信顺序列表，避免每个候选重复整会话扫描。
   * 两者都不改变任何判定语义：缓存内容与同一时刻重新查询的结果一致
   * （领取期间除「受控事件置 skipped」外不写事件表，而该写入发生在缓存建立之前）。
   */
  private claimPrepared: PreparedControls | null = null;
  private claimConvRows: Map<string, unknown[]> | null = null;
  /**
   * S5-M3.2 D2 接线（最小可选钩子）：提取前相关检索的 Embedding 预计算
   * 提供方，由运行时协调层注入（prepareEntrance('extract_baseline', …)）。
   * 缺省 null = 完全既有路径、零调用；提供方永不抛错、失败返回带
   * degradation 的注入或 undefined，降级回基础路径。claim() 内的试算
   * buildRequest 不走此钩子（避免重复外部调用），仅真实 runOnce 组装时走。
   */
  private embeddingRetrievalProvider:
    | ((queryText: string) => Promise<RetrievalConfig | undefined>)
    | null = null;

  setEmbeddingRetrievalProvider(
    provider: ((queryText: string) => Promise<RetrievalConfig | undefined>) | null,
  ): void {
    this.embeddingRetrievalProvider = provider;
  }

  constructor(
    private readonly db: DbAdapter,
    private readonly store: Store,
    private readonly model: ModelClient | null,
    private readonly config: ExtractConfig = DEFAULT_EXTRACT_CONFIG,
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** §5.2 运行态：不新增持久状态表。 */
  workerState(): WorkerState {
    if (this.model === null) return 'paused_no_model';
    const running = this.db.get<{ n: number }>("SELECT COUNT(*) n FROM extraction_runs WHERE state='running'");
    if ((running?.n ?? 0) > 0) return 'running';
    if (!this.budgetAvailable(0, 0)) return 'paused_budget';
    return 'idle';
  }

  budgetUsage(nowMs = this.now()): BudgetUsage {
    const since = nowMs - this.config.budgetWindowMs;
    const row = this.db.get<{ n: number; tin: number; tout: number }>(
      `SELECT COUNT(*) n,
              COALESCE(SUM(COALESCE(total_in, reserved_in, 0)),0) tin,
              COALESCE(SUM(COALESCE(out_tokens, reserved_out, 0)),0) tout
       FROM usage
       WHERE category='extraction' AND occurred_ms>? AND status IN ('reserved','final','partial','unknown')`,
      since,
    );
    return { requests: row?.n ?? 0, inputTokens: row?.tin ?? 0, outputTokens: row?.tout ?? 0 };
  }

  /** 预算预留的输出上限：必须与实际模型请求一致（§5.2）。 */
  outputReserve(): number {
    return this.model?.maxOutputTokens ?? this.config.maxOutputTokens;
  }

  isBusy(): boolean {
    return this.inFlight;
  }

  private budgetAvailable(extraIn: number, extraOut: number): boolean {
    const u = this.budgetUsage();
    return (
      u.requests + 1 <= this.config.budgetMaxRequests &&
      u.inputTokens + extraIn <= this.config.budgetMaxInputTokens &&
      u.outputTokens + extraOut <= this.config.budgetMaxOutputTokens
    );
  }

  /**
   * §5.2 重启恢复：running run 标 retry；仍由该 run 持有且 eligible 的事件返 pending；
   * 未失效的 done 不重跑；物理尝试若留 reserved 转 unknown（保留上界）。
   */
  recoverOnStart(): { runs: number; events: number; usageUnknown: number } {
    return this.db.transaction(() => {
      const now = this.now();
      const runs = this.db.all<{ id: string }>("SELECT id FROM extraction_runs WHERE state='running'");
      let events = 0;
      for (const r of runs) {
        const held = this.db.all<HeldEvent>(
          'SELECT id, is_current, auto_eligible, extract_error FROM events WHERE extract_run_id=? AND NOT EXISTS (SELECT 1 FROM event_source_class c WHERE c.event_id=events.id AND c.extract_eligible=0)',
          r.id,
        );
        for (const e of held) {
          this.db.run(
            'UPDATE events SET extract_status=?, extract_run_id=NULL, extract_available_ms=? WHERE id=?',
            isEligible(e) ? 'pending' : 'skipped',
            now,
            e.id,
          );
          events += 1;
        }
        this.db.run(
          "UPDATE extraction_runs SET state='retry', finished_ms=?, last_error='restart_recovery' WHERE id=?",
          now,
          r.id,
        );
      }
      const u = this.db.run("UPDATE usage SET status='unknown' WHERE category='extraction' AND status='reserved'");
      return { runs: runs.length, events, usageUnknown: u.changes };
    });
  }

  /** 人工重试：同 event_id 新 run，重置尝试计数，不删过去运行记录，不默认重提已忘/已删除事件。 */
  retryEvents(eventIds: number[]): { reset: number[]; skipped: number[] } {
    return this.db.transaction(() => {
      const now = this.now();
      const reset: number[] = [];
      const skipped: number[] = [];
      for (const id of eventIds) {
        const e = this.db.get<HeldEvent & { text: string | null; actor: string; phase: string }>(
          'SELECT id,is_current,auto_eligible,text,actor,phase,extract_error FROM events WHERE id=?',
          id,
        );
        const eligible =
          e !== undefined &&
          isEligible(e) &&
          e.actor === 'human' &&
          e.phase === 'visible' &&
          e.text !== null &&
          e.text.length > 0;
        if (!eligible) {
          skipped.push(id);
          continue;
        }
        this.db.run(
          "UPDATE events SET extract_status='pending', extract_attempts=0, extract_available_ms=?, extract_run_id=NULL, extract_error=NULL WHERE id=?",
          now,
          id,
        );
        reset.push(id);
      }
      return { reset, skipped };
    });
  }

  private dueEvents(nowMs: number, ignoreAvailability = false): EventRowLite[] {
    if (ignoreAvailability) {
      return this.db.all<EventRowLite>(
        `SELECT id, source_id, conversation_id, text, actor, phase, occurred_ms, received_ms,
                extract_status, extract_attempts, extract_run_id, extract_error
         FROM events
         WHERE extract_status='pending' AND auto_eligible=1 AND is_current=1
           AND actor='human' AND phase='visible' AND text IS NOT NULL AND text!=''
           AND NOT EXISTS (SELECT 1 FROM event_source_class c WHERE c.event_id=events.id AND c.extract_eligible=0)
         ORDER BY extract_available_ms ASC, id ASC`,
      );
    }
    return this.db.all<EventRowLite>(
      `SELECT id, source_id, conversation_id, text, actor, phase, occurred_ms, received_ms,
              extract_status, extract_attempts, extract_run_id, extract_error
       FROM events
       WHERE extract_status='pending' AND auto_eligible=1 AND is_current=1
         AND actor='human' AND phase='visible' AND text IS NOT NULL AND text!=''
         AND extract_available_ms<=?
         AND NOT EXISTS (SELECT 1 FROM event_source_class c WHERE c.event_id=events.id AND c.extract_eligible=0)
       ORDER BY extract_available_ms ASC, id ASC`,
      nowMs,
    );
  }

  /**
   * §5.1/§5.2 领取：单会话、单 worker、一次一个模型请求。
   * 返回 null 表示当前没有达到触发条件的合格事件（或处于暂停态）。
   */
  claim(opts: { force?: boolean } = {}): { runId: string; eventIds: number[]; trigger: string } | null {
    if (this.model === null) return null;
    // F02：整批积压内控制记录与会话顺序都是常量，领取期间缓存一次，结束后立即丢弃。
    this.claimPrepared = prepareControls(this.db, this.store);
    this.claimConvRows = new Map();
    try {
      return this.claimInner(opts, this.claimPrepared);
    } finally {
      this.claimPrepared = null;
      this.claimConvRows = null;
    }
  }

  private suppress(e: Parameters<typeof suppressionReason>[2]): ReturnType<typeof suppressionReason> {
    return this.claimPrepared !== null
      ? suppressionReasonPrepared(this.claimPrepared, e)
      : suppressionReason(this.db, this.store, e);
  }

  private claimInner(
    opts: { force?: boolean },
    prepared: PreparedControls,
  ): { runId: string; eventIds: number[]; trigger: string } | null {
    if (!this.budgetAvailable(0, this.outputReserve())) return null;
    const now = this.now();
    const dueAll = this.dueEvents(now, opts.force === true);
    // §4.3 受遗忘控制抑制的事件不得作为提取候选：不领取、不发送给模型，并置为 skipped（可人工重试）
    // F02：控制记录与选择器密钥在整批积压内是常量，预先加载一次；
    // suppressionReasonPrepared 与 suppressionReason 的判定语义完全一致（见 controls.ts），
    // 只是把「每条事件一次 memory_controls 查询」降为「每次领取一次」。
    const due: EventRowLite[] = [];
    const suppressedIds: { id: number; controlId: string }[] = [];
    for (const e of dueAll) {
      const sup = suppressionReasonPrepared(prepared, e);
      if (sup !== null) {
        suppressedIds.push({ id: e.id, controlId: sup.controlId });
        continue;
      }
      due.push(e);
    }
    if (suppressedIds.length > 0) {
      this.db.transaction(() => {
        for (const x of suppressedIds) this.markControlSuppressed(x.id, x.controlId);
      });
    }
    if (due.length === 0) return null;
    // A07：按会话轮流领取——单个会话的基线超出输入预算、或尚未达到触发条件时，
    // 不得阻塞其他会话；最近刚被领取过的会话排到后面，避免大积压会话长期独占调度。
    for (const first of this.conversationOrder(due)) {
    const sameConv = due.filter((e) => e.source_id === first.source_id && e.conversation_id === first.conversation_id);

    // §5.2 完整物理请求口径：系统提示词 + 序列化结构 + 支持证据 + 已有记忆/任务 + 真人候选正文。
    // 放不下的候选一律不领取、不截断、不标记完成（保持 pending，等下一次调度）。
    const blocked: number[] = [];
    const selected: EventRowLite[] = [];
    const baseline = this.buildRequest(first.source_id, first.conversation_id, []);
    if (baseline.inputTokens > this.config.maxInputTokens) continue;
    let request = baseline;
    for (const e of sameConv) {
      if (selected.length >= this.config.maxEventsPerRun) break;
      const trial = this.buildRequest(
        first.source_id,
        first.conversation_id,
        [...selected.map((x) => x.id), e.id],
      );
      if (trial.inputTokens > this.config.maxInputTokens) {
        if (selected.length === 0) {
          // 单条整条超限：blocked，不阻塞其他事件（§5.1）
          blocked.push(e.id);
          continue;
        }
        break;
      }
      selected.push(e);
      request = trial;
    }
    // A07：三类预算分离。
    //  - 完整请求预算 request.inputTokens：系统提示词 + 输出契约 + 事件 + 来源上下文 + 已有记忆/任务，
    //    只用于 maxInputTokens 准入（放不下的候选不领取、不截断）。
    //  - 触发预算 newContentTokens：仅本次新增待提取事件的内容量，用于 token_volume 触发阈值。
    //    固定系统提示词、输出契约、已有记忆与任务等重复请求开销不得计入新增内容量阈值。
    //  - 费用与调度预算：单 worker、每日请求上限、失败重试与实际 usage 计量（见 budgetAvailable/reserve/settleUsage）。
    const tokens = request.inputTokens;
    const newTokens = this.newContentTokens(request.input, selected.map((e) => e.id));
    if (blocked.length > 0) {
      this.db.transaction(() => {
        for (const id of blocked) {
          this.db.run(
            "UPDATE events SET extract_status='blocked', extract_error='INPUT_TOO_LARGE', extract_run_id=NULL WHERE id=? AND extract_status='pending'",
            id,
          );
        }
      });
    }
    if (selected.length === 0) continue;

    const oldest = selected[0]!;
    const trigger =
      opts.force === true
        ? 'manual'
        : selected.length >= this.config.batchMinEvents
          ? 'event_count'
          : newTokens >= this.config.batchMinTokens
            ? 'token_volume'
            : now - oldest.received_ms >= this.config.idleMs
              ? 'idle'
              : null;
    if (trigger === null) continue;

    const runId = newId();
    const eventIds = selected.map((e) => e.id);
    this.db.transaction(() => {
      this.db.run(
        `INSERT INTO extraction_runs(id,source_id,conversation_id,state,event_ids_json,trigger_kind,scope_revision,started_ms)
         VALUES(?,?,?,'running',?,?,?,?)`,
        runId,
        first.source_id,
        first.conversation_id,
        JSON.stringify(eventIds),
        trigger,
        this.store.memoryRevision(),
        now,
      );
      for (const id of eventIds) {
        this.db.run(
          "UPDATE events SET extract_status='running', extract_run_id=? WHERE id=? AND extract_status='pending'",
          runId,
          id,
        );
      }
    });
    this.lastClaimedAtMs.set(convKeyOf(first), now);
    return { runId, eventIds, trigger };
    }
    return null;
  }

  /**
   * A07 触发预算：仅统计本次新增待提取事件（candidate）的内容量。
   * 不含系统提示词、输出契约、support 来源上下文、已有记忆与任务——这些属于完整请求预算，
   * 不得把固定开销计入「新增内容量」触发阈值（否则长提示词会让低频批量提取退化成逐条调用）。
   */
  private newContentTokens(input: ExtractionInput, candidateIds: number[]): number {
    const ids = new Set(candidateIds);
    let total = 0;
    for (const e of input.events) {
      if (e.role !== 'candidate' || !ids.has(e.eventId)) continue;
      total += estimateTokens(JSON.stringify(e));
    }
    return total;
  }

  /**
   * A07：候选会话顺序——首次出现的顺序保持确定性；最近刚被领取过的会话排到后面，
   * 保证会话间调度公平（纯调度，不做任何语义判断）。
   */
  private conversationOrder(due: EventRowLite[]): EventRowLite[] {
    const firsts: EventRowLite[] = [];
    const seen = new Set<string>();
    for (const e of due) {
      const key = convKeyOf(e);
      if (seen.has(key)) continue;
      seen.add(key);
      firsts.push(e);
    }
    return firsts
      .map((e, idx) => ({ e, idx, at: this.lastClaimedAtMs.get(convKeyOf(e)) ?? 0 }))
      .sort((a, b) => (a.at !== b.at ? a.at - b.at : a.idx - b.idx))
      .map((x) => x.e);
  }

  /** A09：事件的可信发生顺序键（发生时间优先，缺失时退回摄入时间，再以宿主 native_seq、主键稳定）。 */
  private static orderKey(e: { occurred_ms: number | null; received_ms: number; native_seq: number | null; id: number }): [number, number, number] {
    return [e.occurred_ms ?? e.received_ms, e.native_seq ?? e.id, e.id];
  }

  /** U08：用同会话统一可信顺序定位候选之前最近的可见助手事件；不得以主键或时间戳单独冒充宿主顺序。 */
  private precedingAssistant(
    sourceId: string,
    conversationId: string,
    cand: { id: number },
  ): { id: number; text: string; actor: string; occurred_ms: number | null; received_ms: number; extract_error: string | null } | null {
    type Row = {
      id: number; source_id: string; conversation_id: string; native_seq: number | null;
      text: string | null; actor: string; phase: string; is_current: number;
      occurred_ms: number | null; received_ms: number; extract_error: string | null;
    };
    const cacheKey = `${sourceId}\u0000${conversationId}`;
    const cached = this.claimConvRows?.get(cacheKey);
    let ordered: Row[];
    if (cached !== undefined) {
      ordered = cached as Row[];
    } else {
      const rows = this.db.all<Row>(
        `SELECT id,source_id,conversation_id,native_seq,text,actor,phase,is_current,occurred_ms,received_ms,extract_error
         FROM events WHERE source_id=? AND conversation_id=?`,
        sourceId,
        conversationId,
      );
      ordered = orderConversationEvents(rows).rows as Row[];
      this.claimConvRows?.set(cacheKey, ordered);
    }
    const position = ordered.findIndex((r) => r.id === cand.id);
    if (position < 0) return null;
    for (let i = position - 1; i >= 0; i -= 1) {
      const row = ordered[i]!;
      if (row.actor !== 'assistant' || row.is_current !== 1 || row.phase === 'staging') continue;
      if (row.text === null || row.text.length === 0) continue;
      if (this.suppress(row) !== null) continue;
      return row as Row & { text: string };
    }
    return null;
  }

  /**
   * §5.3 组装一次物理请求：真人候选（按真实发生顺序）+ 紧邻前序助手片段（support）+ 现行记忆/任务基线。
   * A09：候选与 support 按可信发生顺序排列；前序助手按 native_seq 定位，避免乱序补采引用错轮次；
   *      现行记忆覆盖 global/project/conversation 三种作用域，并检查有效期、自动召回标志与遗忘控制。
   * A07/A09：已有记忆与任务按与本次候选的词法相关性选择，并且只在剩余输入预算内加入——
   *      固定数量的已有记录不再无条件挤占全部提取预算，真人候选与必要来源证据优先。
   * 返回实际发送的文本片段、证据范围与覆盖范围（§5.2）。
   */
  buildRequest(
    sourceId: string,
    conversationId: string,
    candidateIds: number[],
    opts: { maxInputTokens?: number; retrieval?: RetrievalConfig } = {},
  ): ExtractionRequest {
    const conv = this.store.conversation(sourceId, conversationId);
    const now = this.now();

    type CandRow = {
      id: number;
      source_id: string;
      conversation_id: string;
      text: string;
      actor: string;
      occurred_ms: number | null;
      received_ms: number;
      native_seq: number | null;
      extract_error: string | null;
    };
    const rows: CandRow[] = [];
    for (const id of candidateIds) {
      const e = this.db.get<CandRow>(
        'SELECT id, source_id, conversation_id, text, actor, occurred_ms, received_ms, native_seq, extract_error FROM events WHERE id=?',
        id,
      );
      if (e === undefined || e.text === null) continue;
      // 领取后变受控的候选：本次不发送、不计入覆盖范围
      if (this.suppress(e) !== null) continue;
      rows.push(e);
    }
    // A09：按真实发生顺序排列（不再沿用领取批次顺序）
    const orderedRows = orderConversationEvents(rows).rows;
    rows.splice(0, rows.length, ...orderedRows);

    type SentEvent = ExtractionInput['events'][number];
    const sentText = new Map<number, string>();
    const coverageEventIds: number[] = [];
    const evidenceEventIds: number[] = [];
    const sentIds = new Set<number>();
    const events: ExtractionInput['events'] = [];
    // E02/L01：来源分类随事件进入模型输入，证据来源限制（support/已知派生）不丢失。
    const sourceClassOf = (eventId: number): SentEvent['sourceClass'] => {
      try {
        const cls = eventClass(this.db, eventId);
        // 常规真人候选/助手 support 的身份已由 actor+role 表达；仅已知派生或
        // 非常规来源才附加分类，避免固定开销挤占提取预算（A07/A09）。
        if (cls === undefined) return undefined;
        if (cls.independentOfRecall && (cls.originKind === 'user_message' || cls.originKind === 'assistant_reply')) return undefined;
        return { originKind: cls.originKind, independentOfRecall: cls.independentOfRecall };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('no such table')) throw err;
        return undefined;
      }
    };
    for (const e of rows) {
      const prev = this.precedingAssistant(sourceId, conversationId, e);
      // A09：support 必须排在被引用的候选之前，保持与真实对话一致的顺序
      if (prev !== null && !sentIds.has(prev.id)) {
        const fragment = prev.text.slice(0, this.config.supportPrefixChars);
        const prevClass = sourceClassOf(prev.id);
        const support: SentEvent = {
          eventId: prev.id,
          actor: prev.actor,
          text: fragment,
          ...(prev.occurred_ms !== null ? { occurredAtMs: prev.occurred_ms } : {}),
          receivedAtMs: prev.received_ms,
          role: 'support',
          ...(prevClass !== undefined ? { sourceClass: prevClass } : {}),
        };
        events.push(support);
        sentText.set(prev.id, fragment);
        evidenceEventIds.push(prev.id);
        sentIds.add(prev.id);
      }
      const candClass = sourceClassOf(e.id);
      const candidate: SentEvent = {
        eventId: e.id,
        actor: e.actor,
        text: e.text,
        ...(e.occurred_ms !== null ? { occurredAtMs: e.occurred_ms } : {}),
        receivedAtMs: e.received_ms,
        role: 'candidate',
        ...(candClass !== undefined ? { sourceClass: candClass } : {}),
      };
      events.push(candidate);
      sentText.set(e.id, e.text);
      coverageEventIds.push(e.id);
      evidenceEventIds.push(e.id);
      sentIds.add(e.id);
    }

    const budget = opts.maxInputTokens ?? this.config.maxInputTokens;
    const projectId = conv?.project_id ?? null;
    // A09：现行记忆覆盖 global / project / conversation 三种作用域；排除已失效、未来生效、
    // 关闭自动召回的记录，以及被遗忘控制抑制的主体（避免不相关记录误导模型）。
    // G13：SQL 只做作用域预筛选，不再内嵌任何控制判断；
    // 控制抑制统一由 controls.buildSuppressionIndex（与检索/召回/恢复同一套权威判定）决定。
    // S5-M1 M06：提取前候选检索改用统一候选引擎。
    // 修复点：不再「读作用域内全部记忆 → 按 updated_ms DESC 截断 200 条」——
    // 那样会把较早但高度相关的记忆挡在提取模型之外。
    // 现在由词法 / 主题 / 时间 / 作用域 / 证据 / 近期六路召回，轮转融合（保证每路 top 命中都拿到名额），
    // 再按有界多因素分排序；资格与控制抑制仍在调用方权威判定。
    const suppression = buildSuppressionIndex(this.db, this.store);
    const candidateResult = retrieveCandidates(this.db, {
      text: rows.map((r) => r.text).join('\n'),
      nowMs: now,
      intent: 'extract_baseline',
      ...(projectId !== null ? { projectId } : {}),
      conversationKey: conversationScopeId(sourceId, conversationId),
      eventIds: rows.map((r) => r.id),
      maxCandidates: 200,
      perPathLimit: 100,
      fusion: 'interleave',
      ...(opts.retrieval !== undefined ? { retrieval: opts.retrieval } : {}),
      accept: (row) => memoryEligible(row, 'model_query', now) && !suppression.suppressed(row) && observationCurrentEligible(this.db, this.store, row, now),
      primeCandidates: (rows) => primeObservationCandidates(this.db, rows),
    });
    const memoryPool: MemoryRow[] = candidateResult.candidates.map((c) => c.row);
    const taskPool = this.db.all<{
      id: string; revision: number; state: string; authority: string; goal: string; progress_json: string; pending_json: string; updated_ms: number;
    }>(
      `SELECT id, revision, state, authority, goal, progress_json, pending_json, updated_ms FROM tasks
        WHERE state IN ('active','paused') AND (project_id IS NULL OR project_id=?)
        ORDER BY updated_ms DESC, id ASC LIMIT 100`,
      projectId ?? '',
    );
    // A09：以本次候选正文为焦点做确定性词法相关性排序（不引入向量库或语义模型）。
    const focus = new Set(tokenize(rows.map((r) => r.text).join('\n')));
    const score = (text: string): number => {
      if (focus.size === 0) return 0;
      let n = 0;
      for (const t of new Set(tokenize(text))) if (focus.has(t)) n += 1;
      return n;
    };
    // S5-M2 T16：提取前结构化上下文补齐双时间语义——现行事实的有效区间（事实时间）
    // 与系统记录时间（created_ms）。证据发生时间由 events[].occurredAtMs 单独提供，
    // 不得被当作事实生效时间。
    const toMemory = (m: (typeof memoryPool)[number]): ExtractionInput['existingMemories'][number] => {
      // RB2-01 既有声明随输入提供，后台提取可同槽判断并引用 relatedMemoryId。
      const parsed = factClaimOf(this.db, m.id, m.revision);
      return {
        id: m.id, revision: m.revision, subjectKey: m.subject_key, text: m.text,
        ...(m.valid_from_ms !== null ? { validFromMs: m.valid_from_ms } : {}),
        ...(m.valid_to_ms !== null ? { validToMs: m.valid_to_ms } : {}),
        createdAtMs: m.created_ms,
        claimState: parsed.state,
        ...(parsed.state === 'declared' ? { claim: parsed.claim } : {}),
      };
    };
    const toTask = (t: (typeof taskPool)[number]): ExtractionInput['existingTasks'][number] => ({
      id: t.id, revision: t.revision, state: t.state, authority: t.authority, goal: t.goal,
      progress: JSON.parse(t.progress_json) as unknown,
      pending: JSON.parse(t.pending_json) as unknown,
    });
    // S5-M1 M06：记忆顺序直接采用候选引擎的融合排序（已含词法相关性与有界时间/证据因子）。
    const rankedMemories = memoryPool;
    // S5-M3.2 D1 提取前相关记忆强化：实体别名（active 注册表）/同义候选已由
    // 候选引擎 entity 路径进入 memoryPool；此处补历史（superseded/expired）与
    // 待确认（review）相关记忆及实体别名说明，全部纳入同一既有预算并明确标注
    // 非当前事实/不可作 revise 目标，推测与待确认不得被模型写成已确认事实。
    // 抑制检查与现行记忆一致；作用域不跨越 global/project/conversation。
    const entityDiag = candidateResult.diagnostics.retrieval.entity;
    const relatedTerms = [...new Set([
      ...entityDiag.expansionTerms,
      ...memoryPool.slice(0, 12).map((m) => m.subject_key),
      ...[...focus].filter((t) => t.length >= 2).slice(0, 24),
    ])].filter((t) => t.length >= 2).slice(0, 32);
    const poolIds = new Set(memoryPool.map((m) => m.id));
    const relatedRows: MemoryRow[] = relatedTerms.length === 0 ? [] : this.db.all<MemoryRow>(
      `SELECT m.* FROM memories m
        WHERE m.status IN ('review','superseded','expired')
          AND (m.scope='global' OR (m.scope='project' AND m.scope_id=?) OR (m.scope='conversation' AND m.scope_id=?))
          AND (${relatedTerms.map(() => "(instr(lower(m.text),lower(?))>0 OR instr(lower(m.subject_key),lower(?))>0 OR instr(lower(m.keywords_json),lower(?))>0)").join(' OR ')})
        ORDER BY CASE m.status WHEN 'review' THEN 0 ELSE 1 END, m.updated_ms DESC, m.id ASC LIMIT 50`,
      projectId ?? '', conversationScopeId(sourceId, conversationId),
      ...relatedTerms.flatMap((t) => [t, t, t]),
    ).filter((row) => !poolIds.has(row.id) && !suppression.suppressed(row));
    const relatedScore = (row: MemoryRow): number => {
      const hay = `${row.subject_key}\n${row.keywords_json}\n${row.text}`.toLowerCase();
      return relatedTerms.filter((t) => hay.includes(t.toLowerCase())).length
        + (row.status === 'review' ? 0.5 : 0);
    };
    const relatedEntries = [...relatedRows]
      .sort((a, b) => relatedScore(b) - relatedScore(a) || b.updated_ms - a.updated_ms)
      .slice(0, 24)
      .map((row) => ({
        row,
        entry: {
          id: row.id, revision: row.revision, subjectKey: row.subject_key,
          text: row.status === 'review'
            ? `[待确认·非已确认事实·不可作为revise目标] ${row.text}`
            : `[历史·非当前事实·不可作为revise目标] ${row.text}`,
          ...(row.valid_from_ms !== null ? { validFromMs: row.valid_from_ms } : {}),
          ...(row.valid_to_ms !== null ? { validToMs: row.valid_to_ms } : {}),
          createdAtMs: row.created_ms,
        } as ExtractionInput['existingMemories'][number],
      }));
    const entityEntries: ExtractionInput['existingMemories'] = entityDiag.mentions.map((mention, i) => ({
      id: `entity-context:${i}`,
      revision: 1,
      subjectKey: `entity:${mention.canonicalNames[0] ?? mention.aliasText}`,
      text: mention.ambiguous
        ? `[实体别名·歧义多候选·不可作为revise目标] 「${mention.aliasText}」可能指：${mention.canonicalNames.join(' / ')}；不得自行选一，相关事实以 tentative/待确认处理`
        : `[实体别名·已声明·不可作为revise目标] 「${mention.aliasText}」指「${mention.canonicalNames[0] ?? mention.aliasText}」；别名本身不是独立证据，事实仍须引用本轮真人事件`,
    }));
    const rankedTasks = [...taskPool].sort((x, y) => {
      const d = score(`${y.goal}\n${y.progress_json}\n${y.pending_json}`) - score(`${x.goal}\n${x.progress_json}\n${x.pending_json}`);
      return d !== 0 ? d : y.updated_ms - x.updated_ms;
    });

    const assemble = (
      existingMemories: ExtractionInput['existingMemories'],
      existingTasks: ExtractionInput['existingTasks'],
    ): ExtractionInput => ({
      version: 1,
      nowMs: now,
      sourceId,
      conversationId,
      ...(conv?.project_id != null ? { projectId: conv.project_id } : {}),
      events,
      existingMemories,
      existingTasks,
    });

    // A07/A09：真人候选与必要来源证据优先；已有记忆/任务只在剩余预算内按相关性加入。
    let input = assemble([], []);
    let used = estimatePhysicalInputTokens(input);
    const existingMemories: ExtractionInput['existingMemories'] = [];
    const existingTasks: ExtractionInput['existingTasks'] = [];
    const selectedPendingIds: string[] = [];
    const selectedHistoricalIds: string[] = [];
    const tryAdd = (entry: ExtractionInput['existingMemories'][number]): boolean => {
      const cost = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 3;
      if (used + cost > budget) return false;
      existingMemories.push(entry);
      used += cost;
      return true;
    };
    // 实体别名说明优先（体积小、决定主体归属），其后现行与待确认/历史
    // 按 3:1 交错纳入同一预算，避免相关对照被现行记忆占满挤出。
    for (const entry of entityEntries) tryAdd(entry);
    let relatedIndex = 0;
    const addRelated = (): void => {
      while (relatedIndex < relatedEntries.length) {
        const item = relatedEntries[relatedIndex] as (typeof relatedEntries)[number];
        relatedIndex += 1;
        if (tryAdd(item.entry)) {
          if (item.row.status === 'review') selectedPendingIds.push(item.row.id);
          else selectedHistoricalIds.push(item.row.id);
          return;
        }
      }
    };
    rankedMemories.forEach((m, index) => {
      // 推测性现行记忆标注 tentative，避免模型升级为已确认事实。
      const entry = toMemory(m);
      if (m.evidence === 'tentative') entry.text = `[推测·tentative·非已确认事实] ${entry.text}`;
      tryAdd(entry);
      if ((index + 1) % 3 === 0) addRelated();
    });
    while (relatedIndex < relatedEntries.length) addRelated();
    for (const t of rankedTasks) {
      const entry = toTask(t);
      const cost = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 3;
      if (used + cost > budget) continue;
      existingTasks.push(entry);
      used += cost;
    }
    input = assemble(existingMemories, existingTasks);
    return {
      input,
      evidenceEventIds,
      coverageEventIds,
      sentText,
      inputTokens: estimatePhysicalInputTokens(input),
      retrieval: {
        candidateMemoryIds: memoryPool.map((m) => m.id),
        selectedMemoryIds: existingMemories.map((m) => m.id)
          .filter((id) => !id.startsWith('entity-context:')),
        selectedTaskIds: existingTasks.map((t) => t.id),
        diagnostics: candidateResult.diagnostics,
        entityContext: {
          mentions: entityDiag.mentions.map((m) => ({
            aliasText: m.aliasText, canonicalNames: m.canonicalNames, ambiguous: m.ambiguous,
          })),
          expansionTerms: entityDiag.expansionTerms,
          pendingMemoryIds: selectedPendingIds,
          historicalMemoryIds: selectedHistoricalIds,
        },
      },
    };
  }

  /** 兼容旧入口：按 run 记录组装请求。 */
  buildInput(runId: string): ExtractionInput {
    const run = this.db.get<{ source_id: string; conversation_id: string; event_ids_json: string }>(
      'SELECT source_id, conversation_id, event_ids_json FROM extraction_runs WHERE id=?',
      runId,
    );
    if (run === undefined) throw new UmcmError('NOT_FOUND', '提取运行不存在');
    return this.buildRequest(run.source_id, run.conversation_id, JSON.parse(run.event_ids_json) as number[]).input;
  }

  private reserve(
    runId: string,
    sourceId: string,
    inputTokens: number,
    outputTokens: number,
  ): { attemptKey: string; attemptNo: number } {
    const now = this.now();
    return this.db.transaction(() => {
      const prev = this.db.get<{ n: number }>(
        "SELECT COUNT(*) n FROM usage WHERE request_key=? AND category='extraction'",
        runId,
      );
      const attemptNo = (prev?.n ?? 0) + 1;
      const attemptKey = `${runId}:${attemptNo}`;
      this.db.run(
        `INSERT INTO usage(source_id,request_key,attempt_key,granularity,revision,category,occurred_ms,status,
           reserved_in,reserved_out,raw_json)
         VALUES(?,?,?,'attempt',1,'extraction',?,'reserved',?,?,'{}')`,
        sourceId,
        runId,
        attemptKey,
        now,
        inputTokens,
        outputTokens,
      );
      this.db.run('UPDATE events SET extract_attempts=extract_attempts+1 WHERE extract_run_id=?', runId);
      return { attemptKey, attemptNo };
    });
  }

  private settleUsage(
    attemptKey: string,
    status: 'final' | 'unknown',
    usage?: { inputTokens?: number | null; outputTokens?: number | null },
  ): void {
    this.db.run(
      'UPDATE usage SET status=?, total_in=?, out_tokens=? WHERE attempt_key=?',
      status,
      usage?.inputTokens ?? null,
      usage?.outputTokens ?? null,
      attemptKey,
    );
  }

  /**
   * §5.2 执行一次提取：claim → 事务外模型调用 → 完成事务核对 run 持有/eligibility/控制/revision。
   */
  /**
   * §5.2 唯一执行入口：自动调度与人工触发都走这里，保证任意时刻只有一个在途模型请求。
   * 已有在途请求时立即返回 skipped/busy（不领取、不发包、不新增运行记录）。
   */
  async runNext(opts: { force?: boolean } = {}): Promise<RunOutcome | null> {
    if (this.inFlight) {
      return { runId: '', state: 'skipped', reason: 'busy', eventIds: [], memories: [], tasks: [] };
    }
    this.inFlight = true;
    try {
      return await this.runOnce(opts);
    } finally {
      this.inFlight = false;
    }
  }

  private async runOnce(opts: { force?: boolean } = {}): Promise<RunOutcome | null> {
    const claimed = this.claim(opts);
    if (claimed === null) return null;
    const { runId, eventIds } = claimed;
    const run = this.db.get<{ source_id: string }>('SELECT source_id FROM extraction_runs WHERE id=?', runId);
    if (run === undefined) return null;
    const runRow = this.db.get<{ source_id: string; conversation_id: string; event_ids_json: string }>(
      'SELECT source_id, conversation_id, event_ids_json FROM extraction_runs WHERE id=?',
      runId,
    );
    if (runRow === undefined) return null;
    const claimedIds = JSON.parse(runRow.event_ids_json) as number[];
    // S5-M3.2 D2：提取前相关检索走 Embedding 预计算注入（事务外、失败降级）。
    let retrieval: RetrievalConfig | undefined;
    if (this.embeddingRetrievalProvider !== null && claimedIds.length > 0) {
      try {
        const texts = this.db.all<{ text: string | null }>(
          `SELECT text FROM events WHERE id IN (${claimedIds.map(() => '?').join(',')}) ORDER BY id ASC`,
          ...claimedIds,
        );
        retrieval = await this.embeddingRetrievalProvider(
          texts.map((t) => t.text ?? '').filter((t) => t.length > 0).join('\n'),
        );
      } catch {
        retrieval = undefined;
      }
    }
    const request = this.buildRequest(runRow.source_id, runRow.conversation_id, claimedIds, {
      ...(retrieval !== undefined ? { retrieval } : {}),
    });
    // 领取后变受控的候选：按受控处理（skipped），不发送、不标记完成
    const dropped = claimedIds.filter((id) => !request.coverageEventIds.includes(id));
    if (dropped.length > 0) {
      this.db.transaction(() => {
        for (const id of dropped) {
          const ev = this.db.get<{ id: number; text: string | null; occurred_ms: number | null; received_ms: number; extract_error: string | null }>(
            'SELECT id, text, occurred_ms, received_ms, extract_error FROM events WHERE id=?',
            id,
          );
          const sup = ev === undefined ? null : suppressionReason(this.db, this.store, ev);
          if (sup !== null) this.markControlSuppressed(id, sup.controlId);
        }
      });
    }
    if (request.coverageEventIds.length === 0) {
      this.cancelRun(runId, 'no_eligible_candidates');
      return { runId, state: 'cancelled', reason: 'no_eligible_candidates', eventIds, memories: [], tasks: [] };
    }
    const input = request.input;
    const inputTokens = request.inputTokens;
    if (!this.budgetAvailable(inputTokens, this.outputReserve())) {
      // claim 后发包前发现暂停条件：同一事务取消该 run，释放仍合格事件
      this.cancelRun(runId, 'budget_paused');
      return { runId, state: 'cancelled', reason: 'paused_budget', eventIds, memories: [], tasks: [] };
    }
    const { attemptKey } = this.reserve(runId, run.source_id, inputTokens, this.outputReserve());

    let responseText: string;
    let usage: { inputTokens?: number | null; outputTokens?: number | null } | undefined;
    try {
      const res = await this.model!.complete(input, { timeoutMs: this.config.requestTimeoutMs });
      responseText = res.text;
      usage = res.usage;
    } catch (err) {
      const kind = err instanceof ModelError ? err.kind : 'network';
      this.settleUsage(attemptKey, 'unknown');
      return this.failRun(runId, eventIds, kind === 'invalid_output' ? 'invalid_output' : 'network');
    }

    let output;
    try {
      output = parseExtractionOutput(parseModelJson(responseText), input);
    } catch {
      // A18：模型调用已真实发生且返回了计量；输出不可用不代表计量未知——保留已知用量，不假造 unknown
      this.settleUsage(
        attemptKey,
        usage?.inputTokens == null && usage?.outputTokens == null ? 'unknown' : 'final',
        usage,
      );
      return this.failRun(runId, eventIds, 'invalid_output');
    }
    this.settleUsage(
      attemptKey,
      usage?.inputTokens == null && usage?.outputTokens == null ? 'unknown' : 'final',
      usage,
    );

    return this.completeRun(runId, request, output);
  }

  /** §4.3 受控事件：不进入提取队列，保留可人工重试（retryEvents 会重置）。 */
  private markControlSuppressed(eventId: number, controlId: string): void {
    this.db.run(
      `UPDATE events SET extract_status='skipped', extract_run_id=NULL, extract_error=?
       WHERE id=? AND extract_status IN ('pending','running')`,
      `control_suppressed:${controlId}`,
      eventId,
    );
  }

  private cancelRun(runId: string, reason: string): void {
    this.db.transaction(() => {
      const now = this.now();
      this.db.run("UPDATE extraction_runs SET state='cancelled', finished_ms=?, last_error=? WHERE id=?", now, reason, runId);
      this.releaseEvents(runId, now);
    });
  }

  private releaseEvents(runId: string, now: number): void {
    const held = this.db.all<HeldEvent>(
      'SELECT id, is_current, auto_eligible, extract_error FROM events WHERE extract_run_id=? AND NOT EXISTS (SELECT 1 FROM event_source_class c WHERE c.event_id=events.id AND c.extract_eligible=0)',
      runId,
    );
    for (const e of held) {
      this.db.run(
        'UPDATE events SET extract_status=?, extract_run_id=NULL, extract_available_ms=? WHERE id=?',
        isEligible(e) ? 'pending' : 'skipped',
        now,
        e.id,
      );
    }
  }

  private failRun(runId: string, eventIds: number[], kind: 'network' | 'invalid_output'): RunOutcome {
    const now = this.now();
    const maxRetries = kind === 'invalid_output' ? this.config.maxInvalidOutputRetries : this.config.maxAutoRetries;
    const backoff = [30_000, 120_000];
    return this.db.transaction((): RunOutcome => {
      const rows = this.db.all<HeldEvent>(
        'SELECT id, extract_attempts, is_current, auto_eligible, extract_error FROM events WHERE extract_run_id=?',
        runId,
      );
      let exhausted = false;
      for (const e of rows) {
        if (!isEligible(e)) {
          this.db.run("UPDATE events SET extract_status='skipped', extract_run_id=NULL WHERE id=?", e.id);
          continue;
        }
        if ((e.extract_attempts ?? 0) > maxRetries) {
          exhausted = true;
          this.db.run(
            "UPDATE events SET extract_status='failed', extract_run_id=NULL, extract_error=? WHERE id=?",
            kind,
            e.id,
          );
        } else {
          const delay = backoff[Math.min((e.extract_attempts ?? 1) - 1, backoff.length - 1)] ?? 120_000;
          this.db.run(
            "UPDATE events SET extract_status='pending', extract_run_id=NULL, extract_available_ms=?, extract_error=? WHERE id=?",
            now + delay,
            kind,
            e.id,
          );
        }
      }
      this.db.run(
        'UPDATE extraction_runs SET state=?, finished_ms=?, last_error=? WHERE id=?',
        exhausted ? 'failed' : 'retry',
        now,
        kind,
        runId,
      );
      return {
        runId,
        state: exhausted ? 'failed' : 'retry',
        reason: kind,
        eventIds,
        memories: [],
        tasks: [],
      };
    });
  }

  private completeRun(
    runId: string,
    request: ExtractionRequest,
    output: { memories: Parameters<typeof commitCandidates>[2]; tasks: Parameters<typeof applyTaskCandidates>[2] },
  ): RunOutcome {
    const eventIds = request.coverageEventIds;
    const now = this.now();
    return this.db.transaction((): RunOutcome => {
      const run = this.db.get<{ id: string; state: string; scope_revision: number }>(
        'SELECT id, state, scope_revision FROM extraction_runs WHERE id=?',
        runId,
      );
      if (run === undefined || run.state !== 'running') {
        return { runId, state: 'cancelled', reason: 'run_not_running', eventIds, memories: [], tasks: [] };
      }
      const held = this.db.all<HeldEvent>(
        'SELECT id, is_current, auto_eligible, extract_error FROM events WHERE extract_run_id=? AND NOT EXISTS (SELECT 1 FROM event_source_class c WHERE c.event_id=events.id AND c.extract_eligible=0)',
        runId,
      );
      const heldIds = new Set(held.map((h) => h.id));
      const cancelledRuns = this.db
        .all<{ event_ids_json: string }>("SELECT event_ids_json FROM extraction_runs WHERE state='cancelled'")
        .map((r) => ({ ids: JSON.parse(r.event_ids_json) as number[] }));
      const eligibleCount = held.filter(isEligible).length;
      const revisionChanged = this.store.memoryRevision() !== run.scope_revision;

      if (revisionChanged || eligibleCount !== held.length) {
        // 迟到结果保护：取消旧 run，仍合格事件返 pending 以新快照重提；失资格事件 skipped
        for (const e of held) {
          if (!isEligible(e)) {
            this.db.run("UPDATE events SET extract_status='skipped', extract_run_id=NULL WHERE id=?", e.id);
            continue;
          }
          // 精确事件 ID 匹配（避免 LIKE '%1%' 误匹配 11、21 等历史运行记录）
          const cancelledBefore = cancelledRuns.filter((r) => r.ids.includes(e.id)).length;
          if (cancelledBefore >= this.config.maxResubmits) {
            this.db.run(
              "UPDATE events SET extract_status='failed', extract_run_id=NULL, extract_error='revision_conflict_limit' WHERE id=?",
              e.id,
            );
          } else {
            this.db.run(
              "UPDATE events SET extract_status='pending', extract_run_id=NULL, extract_available_ms=? WHERE id=?",
              now,
              e.id,
            );
          }
        }
        this.db.run(
          "UPDATE extraction_runs SET state='cancelled', finished_ms=?, last_error=? WHERE id=?",
          now,
          revisionChanged ? 'memory_revision_changed' : 'eligibility_changed',
          runId,
        );
        return {
          runId,
          state: 'cancelled',
          reason: revisionChanged ? 'memory_revision_changed' : 'eligibility_changed',
          eventIds,
          memories: [],
          tasks: [],
        };
      }

      // 覆盖范围：仍由本 run 持有的真人候选（参与完成结算）
      const coverage = new Set(request.coverageEventIds.filter((id) => heldIds.has(id)));
      // 证据范围：本次实际发送给模型的全部事件（含 support），引用必须落在实际发送的文本片段内
      const evidence = new Set(request.evidenceEventIds);
      // S5-M3.1 L01–L03/E01：语义防回流守卫（模型输出 → 写入之间）。
      // 与召回记忆/助手转述高度相似且无用户保护信号的候选只标不确定落待确认，
      // 不新建重复、不追加独立证据；确认/补充/纠正/新事实与已知派生剥离后照常写入。
      const guarded = guardExtractionCandidates(this.db, this.store, output.memories, {
        existingMemories: request.input.existingMemories,
        events: request.input.events,
        allowedEventIds: evidence,
        sentText: request.sentText,
        nowMs: now,
      });
      const committed = commitCandidates(this.db, this.store, guarded.pass, {
        allowedEventIds: evidence,
        sentText: request.sentText,
        nowMs: now,
      });
      // 结果与模型候选等长对齐：守卫处置与权威写入结果按原顺序合并。
      let committedIdx = 0;
      const memories = guarded.outcomes.map((outcome) => outcome ?? committed[committedIdx++]!);
      const tasks = applyTaskCandidates(this.db, this.store, output.tasks, {
        allowedEventIds: evidence,
        sentText: request.sentText,
        nowMs: now,
      });
      // 支持证据不参与待办完成结算
      for (const id of coverage) {
        this.db.run("UPDATE events SET extract_status='done', extract_run_id=NULL, extract_error=NULL WHERE id=?", id);
      }
      this.db.run("UPDATE extraction_runs SET state='done', finished_ms=?, last_error=NULL WHERE id=?", now, runId);
      return { runId, state: 'done', eventIds, memories, tasks };
    });
  }

  /** 提取运行记录（所有者管理视图，不含正文）。 */
  listRuns(limit: number): RunSummary[] {
    const rows = this.db.all<{
      id: string;
      source_id: string;
      conversation_id: string;
      state: string;
      trigger_kind: string;
      event_ids_json: string;
      started_ms: number;
      finished_ms: number | null;
      last_error: string | null;
    }>('SELECT * FROM extraction_runs ORDER BY started_ms DESC LIMIT ?', limit);
    return rows.map((r) => ({
      runId: r.id,
      sourceId: r.source_id,
      conversationId: r.conversation_id,
      state: r.state,
      trigger: r.trigger_kind,
      eventCount: (JSON.parse(r.event_ids_json) as number[]).length,
      startedAtMs: r.started_ms,
      finishedAtMs: r.finished_ms,
      lastError: r.last_error,
    }));
  }
}
