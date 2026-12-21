import { DbAdapter } from './db';
import { Store } from './store';
import { verifyExact } from './tokenize';
import {
  suppressionReason, prepareControls, type PreparedControls, type SuppressionReason,
  suppressionReasonPrepared,
} from './controls';
import { REVOKED_MARK } from './revoke';

/**
 * F01：统一事件证据资格判定（U03 的唯一权威实现）。
 *
 * 记忆、任务、自动候选、显式写入、提取完成时的再验证、备份恢复后的派生检查，
 * 全部调用本模块；不允许任何入口保留自己的「另一套校验函数」。
 *
 * 判定输入：
 * - 事件完整身份与当前版本（is_current / supersedes）；
 * - 撤销标记与遗忘控制抑制（blocked / released 截断线 / 发生时间未知）；
 * - staging、host_synthetic；
 * - 来源角色（direct / support / correction）与用途（派生记忆 / 派生任务）；
 * - 本次操作实际发送的文本片段与逐字引用。
 *
 * 明确边界：
 * - 能够查阅某段历史（访问权限）不等于该历史可以作为当前事实的有效证据；
 * - 工具/助手事件作为 support 仍然合法（冻结规范允许），但不得单独支撑 active 事实；
 * - host_synthetic 永远不能成为证明真实用户事实的证据，任何角色都不允许。
 */
export type EvidenceRole = 'direct' | 'support' | 'correction';
export type EvidencePurpose = 'memory' | 'task';

export type EvidenceCheck = {
  eventId: number;
  role: EvidenceRole;
  /** 逐字引用；缺省表示调用方不提供引用核对（仅任务字段级来源允许缺省）。 */
  quote?: string;
};

export type EvidenceOptions = {
  purpose: EvidencePurpose;
  /** 本次运行实际发送给模型/调用者的事件集合；越界一律拒绝。 */
  allowed?: Set<number>;
  /** 事件 ID → 实际发送文本片段；引用必须落在实际发送的文本内。 */
  sentText?: Map<number, string>;
  /** 批量场景预先加载的控制记录（语义与 suppressionReason 完全一致）。 */
  prepared?: PreparedControls;
  /**
   * HF8-04：已加载行判定的抑制解析器（批量视图在一致窗口预加载控制后注入）。
   * 与 prepared 二选一；两者都缺省时 checkEventEvidence 按旧路径逐条解析，
   * checkLoadedEventEvidence 则拒绝无解析器判定（不猜未受控）。
   */
  suppression?: (ev: EvidenceEventRow) => SuppressionReason | null;
  /** 缺省引用是否允许（任务字段级来源可缺省 quote；记忆来源必须逐字）。 */
  allowMissingQuote?: boolean;
};

export type EvidenceEventRow = {
  id: number;
  source_id: string;
  conversation_id: string;
  event_key: string;
  text: string | null;
  actor: string;
  phase: string;
  kind: string;
  is_current: number;
  occurred_ms: number | null;
  received_ms: number | null;
  extract_error: string | null;
};

export type EvidenceResult = { ok: true } | { ok: false; reason: string };

export function loadEvidenceEvent(db: DbAdapter, eventId: number): EvidenceEventRow | undefined {
  return db.get<EvidenceEventRow>(
    `SELECT id, source_id, conversation_id, event_key, text, actor, phase, kind, is_current,
            occurred_ms, received_ms, extract_error
     FROM events WHERE id=?`,
    eventId,
  );
}

/**
 * HF8-04：已加载行的证据资格判定（唯一权威）。
 *
 * checkEventEvidence 按 ID 加载后委托本函数；批量视图一次取齐所需列后同样委托，
 * 不再为每行重复加载事件、重复构建控制。判定顺序与失败原因与 HF7 逐字一致：
 * is_current → staging → host_synthetic → revoked → 遗忘控制抑制 →
 * direct/correction 真人可见 → quote 非空且逐字。
 * allowed 集合检查发生在加载之前，仍由 checkEventEvidence 负责。
 */
export function checkLoadedEventEvidence(
  ev: EvidenceEventRow,
  check: EvidenceCheck,
  opts: EvidenceOptions,
): EvidenceResult {
  const id = check.eventId;
  if (ev.is_current !== 1) return { ok: false, reason: `source_not_current:${id}` };
  if (ev.phase === 'staging') return { ok: false, reason: `source_staging:${id}` };
  // E05：宿主合成上下文不是真人事实，任何角色都不得作为证据。
  if (ev.actor === 'host_synthetic') return { ok: false, reason: `source_host_synthetic:${id}` };
  if (ev.extract_error !== null && ev.extract_error.startsWith(REVOKED_MARK)) {
    return { ok: false, reason: `source_revoked:${id}` };
  }
  // D01：受遗忘控制抑制的旧证据不得被任何入口（含显式任务写入）当作有效证据。
  let sup: SuppressionReason | null;
  if (opts.suppression !== undefined) {
    sup = opts.suppression(ev);
  } else if (opts.prepared !== undefined) {
    sup = suppressionReasonPrepared(opts.prepared, ev);
  } else {
    // 已加载行判定没有 db/store 可回退解析控制；无解析器时不得默认未受控。
    throw new Error('evidence_suppression_resolver_required');
  }
  if (sup !== null) return { ok: false, reason: `source_controlled:${sup.reason}:${sup.controlId}:${id}` };
  if (check.role === 'direct' || check.role === 'correction') {
    if (ev.actor !== 'human' || ev.phase !== 'visible') return { ok: false, reason: `source_not_human:${id}` };
  }
  const quote = check.quote ?? '';
  if (quote.trim().length === 0) {
    if (opts.allowMissingQuote !== true) return { ok: false, reason: `empty_quote:${id}` };
  } else {
    const sent = opts.sentText?.get(id) ?? ev.text ?? '';
    if (!verifyExact(sent, quote)) return { ok: false, reason: `quote_mismatch:${id}` };
  }
  return { ok: true };
}

/** 单条事件证据资格判定：按 ID 加载并委托已加载行权威判定。 */
export function checkEventEvidence(db: DbAdapter, store: Store, check: EvidenceCheck, opts: EvidenceOptions): EvidenceResult {
  const id = check.eventId;
  if (opts.allowed !== undefined && !opts.allowed.has(id)) return { ok: false, reason: `source_out_of_scope:${id}` };
  const ev = loadEvidenceEvent(db, id);
  if (ev === undefined) return { ok: false, reason: `source_missing:${id}` };
  if (opts.suppression !== undefined || opts.prepared !== undefined) {
    return checkLoadedEventEvidence(ev, check, opts);
  }
  return checkLoadedEventEvidence(ev, check, {
    ...opts,
    suppression: (row) => suppressionReason(db, store, row),
  });
}

/**
 * 批量判定；返回第一条失败原因（与逐条调用语义一致）。
 * HF8-04：控制在首次真正需要判定时惰性预加载一次并全批复用
 * （一致读取窗口；选择器密钥仍惰性生成，写入时机不变），
 * 不再每条重新查询 memory_controls。
 */
export function checkEvidenceList(
  db: DbAdapter,
  store: Store,
  checks: EvidenceCheck[],
  opts: EvidenceOptions,
): EvidenceResult {
  if (checks.length === 0) return { ok: false, reason: 'no_sources' };
  let prepared = opts.prepared;
  const batchOpts: EvidenceOptions = opts.suppression !== undefined || opts.prepared !== undefined
    ? opts
    : {
        ...opts,
        suppression: (ev) => {
          if (prepared === undefined) prepared = prepareControls(db, store);
          return suppressionReasonPrepared(prepared, ev);
        },
      };
  for (const c of checks) {
    const r = checkEventEvidence(db, store, c, batchOpts);
    if (!r.ok) return r;
  }
  return { ok: true };
}

/**
 * 证据组是否至少包含一条真人 direct/correction 来源。
 * 冻结规范：工具/助手 support 证据合法，但不能单独支撑 active 事实。
 */
export function hasHumanDirectEvidence(checks: readonly { role: string }[]): boolean {
  return checks.some((c) => c.role === 'direct' || c.role === 'correction');
}
