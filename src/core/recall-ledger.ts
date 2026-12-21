import { createHash } from 'node:crypto';
import type { DbAdapter } from './db';
import { UmcmError } from '../contracts/errors';
import type { RecallMeta } from './structured-meta';

/**
 * S5-M2.1 V01–V04：持久化召回账本与留存感知可见性基础能力。
 *
 * 账本只保存身份、版本、指纹与状态，不保存注入正文（正文仍在 memories / memory_revisions）。
 * 可见性是独立状态：未知不得被默认当作可见，也不得被默认当作不可见。
 */

export const PLAN_STATUSES = ['planned', 'returned', 'applied', 'skipped', 'unverified', 'expired', 'withdrawn'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const VISIBILITY_STATES = ['unknown', 'visible', 'not_visible', 'host_compacted', 'host_restarted'] as const;
export type VisibilityState = (typeof VISIBILITY_STATES)[number];

export type RecallItemInput = {
  memoryId: string;
  revision: number;
  /** 实际返回版本的正文指纹（规范化正文的 sha256）。 */
  contentSha256: string;
  /** 实际注入块指纹（注入块全文的 sha256）。 */
  blockSha256: string;
  charLen: number;
  estimatedTokens: number;
  itemStatus?: 'selected' | 'omitted_duplicate' | 'omitted_budget' | 'omitted_stale' | 'withdrawn' | 'replaced';
};

export type RecallPlanRecord = {
  planId: string;
  sourceId: string;
  conversationId: string;
  turnKey: string;
  requestKey: string;
  mode: 'tool' | 'dynamic';
  blockSha256: string;
  memoryRevision: number;
  budget: number;
  estimatedTokens: number;
  tokenEstimate: 'estimated' | 'host';
  status: PlanStatus;
  visibilityState: VisibilityState;
  visibilitySource: string | null;
  visibilityEvidence: string | null;
  visibilityCheckedMs: number | null;
  hostMessageRef: string | null;
  /** L02：工具实际返回时间（首次返回时写入，重试不覆盖）。 */
  returnedMs: number | null;
  /** L02/L03：宿主侧工具调用关联标识。 */
  toolCallRef: string | null;
  createdMs: number;
  expiresMs: number | null;
  note: string | null;
};

type PlanRow = {
  plan_id: string; source_id: string; conversation_id: string; turn_key: string; request_key: string;
  mode: string; block_sha256: string; memory_revision: number; budget: number; estimated_tokens: number;
  token_estimate: string; status: string; visibility_state: string; visibility_source: string | null;
  visibility_evidence: string | null; visibility_checked_ms: number | null; host_message_ref: string | null;
  returned_ms: number | null; tool_call_ref: string | null;
  created_ms: number; expires_ms: number | null; note: string | null;
};

function toPlan(r: PlanRow): RecallPlanRecord {
  return {
    planId: r.plan_id,
    sourceId: r.source_id,
    conversationId: r.conversation_id,
    turnKey: r.turn_key,
    requestKey: r.request_key,
    mode: r.mode as RecallPlanRecord['mode'],
    blockSha256: r.block_sha256,
    memoryRevision: r.memory_revision,
    budget: r.budget,
    estimatedTokens: r.estimated_tokens,
    tokenEstimate: r.token_estimate as RecallPlanRecord['tokenEstimate'],
    status: r.status as PlanStatus,
    visibilityState: r.visibility_state as VisibilityState,
    visibilitySource: r.visibility_source,
    visibilityEvidence: r.visibility_evidence,
    visibilityCheckedMs: r.visibility_checked_ms,
    hostMessageRef: r.host_message_ref,
    returnedMs: r.returned_ms,
    toolCallRef: r.tool_call_ref,
    createdMs: r.created_ms,
    expiresMs: r.expires_ms,
    note: r.note,
  };
}

const PLAN_SELECT = 'SELECT * FROM recall_plans';

export function findPlan(
  db: DbAdapter,
  sourceId: string,
  conversationId: string,
  requestKey: string,
  mode: 'tool' | 'dynamic',
): RecallPlanRecord | undefined {
  const row = db.get<PlanRow>(
    `${PLAN_SELECT} WHERE source_id=? AND conversation_id=? AND request_key=? AND mode=?`,
    sourceId, conversationId, requestKey, mode,
  );
  return row === undefined ? undefined : toPlan(row);
}

export function getPlan(db: DbAdapter, planId: string): RecallPlanRecord | undefined {
  const row = db.get<PlanRow>(`${PLAN_SELECT} WHERE plan_id=?`, planId);
  return row === undefined ? undefined : toPlan(row);
}

export type PlanItem = {
  planId: string;
  seq: number;
  memoryId: string;
  revision: number;
  contentSha256: string;
  blockSha256: string;
  charLen: number;
  estimatedTokens: number;
  itemStatus: string;
  createdMs: number;
};

export function planItems(db: DbAdapter, planId: string): PlanItem[] {
  return db
    .all<{
      plan_id: string; seq: number; memory_id: string; revision: number; content_sha256: string;
      block_sha256: string; char_len: number; estimated_tokens: number; item_status: string; created_ms: number;
    }>('SELECT * FROM recall_plan_items WHERE plan_id=? ORDER BY seq ASC', planId)
    .map((r) => ({
      planId: r.plan_id,
      seq: r.seq,
      memoryId: r.memory_id,
      revision: r.revision,
      contentSha256: r.content_sha256,
      blockSha256: r.block_sha256,
      charLen: r.char_len,
      estimatedTokens: r.estimated_tokens,
      itemStatus: r.item_status,
      createdMs: r.created_ms,
    }));
}

/**
 * V01：持久化一次召回计划及其实际返回的版本。
 * 同一 (source, conversation, requestKey, mode) 重试：
 * - 指纹一致 → 幂等返回既有 planId（同轮请求重试去重）；
 * - 指纹不一致 → OPERATION_CONFLICT（不同输入不得共用同一 requestKey）。
 */
export function persistPlan(
  db: DbAdapter,
  input: {
    planId: string;
    sourceId: string;
    conversationId: string;
    turnKey: string;
    requestKey: string;
    mode: 'tool' | 'dynamic';
    blockSha256: string;
    memoryRevision: number;
    budget: number;
    estimatedTokens: number;
    tokenEstimate: 'estimated' | 'host';
    /** L02/L03：宿主侧工具调用关联标识（可选；同一计划重试时必须一致）。 */
    toolCallRef?: string | null;
    /** R06：完整输入指纹（inputHash+配置），存入 note JSON 供幂等比对。 */
    inputHash?: string | null;
    items: RecallItemInput[];
    nowMs: number;
    expiresMs?: number | null;
    note?: string | null;
  },
): { planId: string; idempotent: boolean } {
  // R14：请求身份 fail-closed——无完整输入指纹不得新建或复用账本计划。
  // 历史空指纹行（HTTP 只读生成后主连接丢失指纹的存量）无法回填
  // （userText 未落盘），同 requestKey 必须换新键，不得静默复用。
  if (input.inputHash === undefined || input.inputHash === null || input.inputHash.length === 0) {
    throw new UmcmError('OPERATION_CONFLICT', '召回计划缺少完整输入指纹，拒绝落账', 'recall_plan_identity_missing');
  }
  const existing = findPlan(db, input.sourceId, input.conversationId, input.requestKey, input.mode);
  if (existing !== undefined) {
    const existingHash = planNoteInputHash(existing.note);
    if (existingHash === null) {
      throw new UmcmError('OPERATION_CONFLICT', '同一 requestKey 的既有计划无完整输入指纹（历史存量），请使用新的 requestKey', 'recall_plan_identity_missing');
    }
    if (existingHash !== input.inputHash) {
      throw new UmcmError('OPERATION_CONFLICT', '同一 requestKey 已存在输入指纹不同的召回计划', 'recall_plan_conflict');
    }
    if ((input.toolCallRef ?? null) !== existing.toolCallRef) {
      throw new UmcmError('OPERATION_CONFLICT', '同一 requestKey 已存在工具调用关联不同的召回计划', 'recall_plan_conflict');
    }
    if (existing.turnKey !== input.turnKey || existing.budget !== input.budget) {
      throw new UmcmError('OPERATION_CONFLICT', '同一 requestKey 已存在 turnKey/预算不同的召回计划', 'recall_plan_conflict');
    }
    // R14/R19：身份一致但内容因状态/时间变化而不同是 PLAN_STALE，
    // 不是请求身份冲突；不复用、不改写账本历史行。
    if (existing.blockSha256 !== input.blockSha256) {
      throw new UmcmError('PLAN_STALE', '同一 requestKey 的计划内容已因状态或时间变化而失效，请使用新的 requestKey 重新计划', 'recall_plan_stale');
    }
    return { planId: existing.planId, idempotent: true };
  }
  // 计划与条目必须原子落盘，且单事务避免 synchronous=FULL 下逐条 fsync 放大召回延迟。
  db.transaction(() => {
    db.run(
      `INSERT INTO recall_plans(plan_id,source_id,conversation_id,turn_key,request_key,mode,block_sha256,
         memory_revision,budget,estimated_tokens,token_estimate,status,visibility_state,tool_call_ref,
         created_ms,expires_ms,note)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,'planned','unknown',?,?,?,?)`,
      input.planId, input.sourceId, input.conversationId, input.turnKey, input.requestKey, input.mode,
      input.blockSha256, input.memoryRevision, input.budget, input.estimatedTokens, input.tokenEstimate,
      input.toolCallRef ?? null,
      input.nowMs, input.expiresMs ?? null,
      // R14：note 单层结构化 v2（coverage/entityRevision/inputHash/configKey），
      // 不再双层 JSON 字符串；planNoteInputHash 兼容旧包装与历史裸 JSON。
      mergePlanNote(input.note ?? null, { inputHash: input.inputHash }),
    );
    let seq = 0;
    for (const item of input.items) {
      seq += 1;
      db.run(
        `INSERT INTO recall_plan_items(plan_id,seq,memory_id,revision,content_sha256,block_sha256,char_len,
           estimated_tokens,item_status,created_ms)
         VALUES(?,?,?,?,?,?,?,?,?,?)`,
        input.planId, seq, item.memoryId, item.revision, item.contentSha256, item.blockSha256,
        item.charLen, item.estimatedTokens, item.itemStatus ?? 'selected', input.nowMs,
      );
    }
  });
  return { planId: input.planId, idempotent: false };
}

export function planNoteInputHash(note: string | null): string | null {
  if (note === null) return null;
  try {
    const v = JSON.parse(note) as { inputHash?: unknown; note?: unknown };
    if (typeof v.inputHash === 'string' && v.inputHash.length > 0) return v.inputHash;
    // 旧包装 {note:"{coverage...}",inputHash} 已在上行命中；历史裸 JSON 无指纹。
    return null;
  } catch {
    return null;
  }
}

/** R14/R18：把字段合并进结构化 note，永不整体覆写身份元数据。 */
export function mergePlanNote(note: string | null, fields: Record<string, unknown>): string {
  let base: Record<string, unknown> = {};
  if (note !== null) {
    try {
      const v = JSON.parse(note) as unknown;
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        base = { ...(v as Record<string, unknown>) };
        // 旧双层包装：内层 note 字符串展开为字段后丢弃包装层。
        if (typeof base.note === 'string') {
          try {
            const inner = JSON.parse(base.note) as unknown;
            if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) {
              base = { ...(inner as Record<string, unknown>), ...base };
            }
          } catch { /* 内层非 JSON 时保留外层 */ }
          delete base.note;
        }
      }
    } catch {
      base = { legacyNote: note };
    }
  }
  return JSON.stringify({ v: 2, ...base, ...fields });
}

/**
 * R18 反馈状态机（CAS 前驱表）：applied 为吸收态，普通重复/迟到
 * skipped/unverified/tool_returned 不得回退；skipped/unverified 可被
 * 合法 applied 推进；expired/withdrawn 不接受任何反馈推进。
 * 真实纠正须走显式独立语义，不得借普通反馈静默改写。
 */
export const PLAN_STATUS_TRANSITIONS: Record<PlanStatus, readonly PlanStatus[]> = {
  planned: ['returned', 'skipped', 'unverified', 'applied', 'expired', 'withdrawn'],
  returned: ['skipped', 'unverified', 'applied', 'expired', 'withdrawn'],
  skipped: ['applied'],
  unverified: ['skipped', 'applied'],
  applied: [],
  expired: [],
  withdrawn: [],
};

/** V02/R18：计划状态 CAS 推进。返回实际更新行数；非法回退与重复同态均为 0 行（幂等无操作）。 */
export function recordPlanStatus(db: DbAdapter, planId: string, status: PlanStatus, nowMs: number, note?: string): number {
  const predecessors = (Object.keys(PLAN_STATUS_TRANSITIONS) as PlanStatus[])
    .filter((from) => PLAN_STATUS_TRANSITIONS[from].includes(status));
  if (predecessors.length === 0) return 0;
  const current = getPlan(db, planId);
  if (current === undefined || !predecessors.includes(current.status)) return 0;
  // L02：returned_ms 只写首次；R18：反馈 reason 合并进结构化 note 的
  // feedbackReason 字段，永不覆写身份指纹。
  const mergedNote = note === undefined ? current.note : mergePlanNote(current.note, { feedbackReason: note });
  const placeholders = predecessors.map(() => '?').join(',');
  const r = db.run(
    `UPDATE recall_plans
        SET status=?,
            returned_ms=CASE WHEN ?='returned' THEN COALESCE(returned_ms, ?) ELSE returned_ms END,
            note=?
      WHERE plan_id=? AND status IN (${placeholders})`,
    status, status, nowMs, mergedNote, planId, ...predecessors,
  );
  return r.changes;
}

/**
 * V03：可见性状态转移。
 * - 任何转移都必须带来源；无来源的「可见」一律拒绝；
 * - 从 host_compacted / host_restarted 回到 visible 必须提供新的核对证据；
 * - 未知（unknown）不会因为计划被应用而自动升级。
 */
export function recordVisibility(
  db: DbAdapter,
  input: {
    planId: string;
    state: VisibilityState;
    source: string;
    evidence?: string | null;
    nowMs: number;
    hostMessageRef?: string | null;
    /** 宿主压缩/重启后的重新核对：必须显式声明，且必须带新的核对证据。 */
    recheck?: boolean;
  },
): RecallPlanRecord {
  const current = getPlan(db, input.planId);
  if (current === undefined) throw new UmcmError('NOT_FOUND', '召回计划不存在', 'recall_plan_missing');
  if (input.source.trim().length === 0) {
    throw new UmcmError('INVALID_INPUT', '可见性状态必须带来源', 'visibility_source_required');
  }
  if (input.state === 'visible' && (input.evidence === undefined || input.evidence === null || input.evidence.trim().length === 0)) {
    throw new UmcmError('INVALID_INPUT', '标记为可见必须提供核对证据', 'visibility_evidence_required');
  }
  if (
    input.state === 'visible' &&
    (current.visibilityState === 'host_compacted' || current.visibilityState === 'host_restarted') &&
    (input.recheck !== true || input.source === current.visibilitySource)
  ) {
    throw new UmcmError('OPERATION_CONFLICT', '宿主压缩或重启后必须显式重新核对才能恢复可见', 'visibility_recheck_required');
  }
  db.run(
    `UPDATE recall_plans
        SET visibility_state=?, visibility_source=?, visibility_evidence=?, visibility_checked_ms=?,
            host_message_ref=COALESCE(?, host_message_ref)
      WHERE plan_id=?`,
    input.state, input.source, input.evidence ?? null, input.nowMs, input.hostMessageRef ?? null, input.planId,
  );
  const out = getPlan(db, input.planId);
  if (out === undefined) throw new UmcmError('NOT_FOUND', '召回计划不存在', 'recall_plan_missing');
  return out;
}

/**
 * V04：宿主压缩或重启后的可见性重新核对。
 * 账本不猜测宿主是否仍然保留注入内容：只把相关计划标记为对应状态，等待带证据的重新核对。
 */
export function markHostChange(
  db: DbAdapter,
  input: { sourceId: string; conversationId: string; kind: 'host_compacted' | 'host_restarted'; nowMs: number; evidence?: string | null },
): number {
  const r = db.run(
    `UPDATE recall_plans
        SET visibility_state=?, visibility_source='host_change', visibility_evidence=?, visibility_checked_ms=?
      WHERE source_id=? AND conversation_id=? AND visibility_state IN ('unknown','visible','not_visible')`,
    input.kind, input.evidence ?? null, input.nowMs, input.sourceId, input.conversationId,
  );
  return r.changes;
}

/** 会话内已实际注入的版本（R18：仅 applied；planned/returned/skipped 不认定注入）。 */
export function injectedVersions(
  db: DbAdapter,
  sourceId: string,
  conversationId: string,
  opts: { turnKey?: string; sinceMs?: number } = {},
): { memoryId: string; revision: number; planId: string; createdMs: number }[] {
  return db.all<{ memory_id: string; revision: number; plan_id: string; created_ms: number }>(
    `SELECT i.memory_id, i.revision, i.plan_id, i.created_ms
       FROM recall_plan_items i JOIN recall_plans p ON p.plan_id=i.plan_id
      WHERE p.source_id=? AND p.conversation_id=?
        AND p.status='applied'
        AND i.item_status='selected'
        AND (? IS NULL OR p.turn_key=?)
        AND (? IS NULL OR i.created_ms>=?)
      ORDER BY i.created_ms ASC, i.seq ASC`,
    sourceId, conversationId,
    opts.turnKey ?? null, opts.turnKey ?? null,
    opts.sinceMs ?? null, opts.sinceMs ?? null,
  ).map((r) => ({ memoryId: r.memory_id, revision: r.revision, planId: r.plan_id, createdMs: r.created_ms }));
}

/**
 * 已更新记忆的重新注入判定：
 * 某记忆在注入之后产生了新版本，或其当前版本的时间状态发生变化，则需要重新注入。
 */
export function memoryChangedSince(
  db: DbAdapter,
  memoryId: string,
  injectedRevision: number,
  sinceMs: number,
): { changed: boolean; currentRevision: number | null; reason: string } {
  const row = db.get<{ revision: number }>('SELECT revision FROM memories WHERE id=?', memoryId);
  if (row === undefined) return { changed: true, currentRevision: null, reason: 'memory_missing' };
  if (row.revision !== injectedRevision) {
    return { changed: true, currentRevision: row.revision, reason: 'new_revision' };
  }
  const state = db.get<{ updated_ms: number }>(
    'SELECT updated_ms FROM memory_version_states WHERE memory_id=? AND revision=?',
    memoryId, injectedRevision,
  );
  if (state !== undefined && state.updated_ms > sinceMs) {
    return { changed: true, currentRevision: row.revision, reason: 'version_state_updated' };
  }
  return { changed: false, currentRevision: row.revision, reason: 'unchanged' };
}

/* ------------------------------ 防回流指纹 ------------------------------ */

export function normalizeForFingerprint(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

export function contentFingerprint(text: string): string {
  return createHash('sha256').update(normalizeForFingerprint(text)).digest('hex');
}

/** Core 自己输出的注入块标记；出现这些标记的宿主事件一律不得进入提取。 */
export const RECALL_BLOCK_MARKERS = ['[记忆|', '[近期记录，未整理成长期记忆]'] as const;

export function looksLikeRecallBlock(text: string): boolean {
  return RECALL_BLOCK_MARKERS.some((m) => text.includes(m));
}

export type SelfRecallMatch = {
  matched: boolean;
  basis: string[];
  planIds: string[];
};

/**
 * L02：判断一段宿主事件正文是否是 UMCM 自身召回内容的回流。
 * 判定只使用确定性信号：Core 输出标记、已登记注入块指纹、已登记记忆正文指纹（逐行）。
 * 没有匹配不等于「已验证独立」，只表示没有已知重叠。
 */
export function detectSelfRecall(
  db: DbAdapter,
  text: string,
  opts: { sourceId?: string; conversationId?: string; meta?: RecallMeta } = {},
): SelfRecallMatch {
  const basis: string[] = [];
  const planIds = new Set<string>();
  if (text.length > 0 && looksLikeRecallBlock(text)) basis.push('recall_block_marker');

  // L03：结构化元数据信号（召回计划 ID、记忆版本 ID、工具调用关联、宿主消息 ID）。
  // 全部是确定性查表命中，不做任何语义推断；宿主未提供元数据时本段不产生任何判定。
  const meta = opts.meta;
  if (meta !== undefined) {
    for (const planId of meta.planIds) {
      const row = db.get<{ plan_id: string }>('SELECT plan_id FROM recall_plans WHERE plan_id=?', planId);
      if (row !== undefined) {
        basis.push('ledger_plan_id');
        planIds.add(row.plan_id);
      } else {
        // 宿主声明了召回计划 ID 但账本中尚无该计划（例如未来的临时注入块）：
        // 识别依据是宿主的确定性声明，不做语义推断；归属关系仍按声明登记。
        basis.push('declared_plan_id');
        planIds.add(planId);
      }
    }
    for (const v of meta.memoryVersions) {
      const rows = db.all<{ plan_id: string }>(
        'SELECT plan_id FROM recall_plan_items WHERE memory_id=? AND revision=?',
        v.memoryId,
        v.revision,
      );
      if (rows.length > 0) {
        basis.push('ledger_memory_version');
        for (const r of rows) planIds.add(r.plan_id);
      } else {
        basis.push('declared_memory_version');
      }
    }
    if (meta.toolCallRef !== null) {
      const rows = db.all<{ plan_id: string }>(
        'SELECT plan_id FROM recall_plans WHERE tool_call_ref=?',
        meta.toolCallRef,
      );
      if (rows.length > 0) {
        basis.push('ledger_tool_call');
        for (const r of rows) planIds.add(r.plan_id);
      } else {
        basis.push('declared_tool_call');
      }
    }
    if (meta.hostMessageRef !== null) {
      const rows = db.all<{ plan_id: string }>(
        'SELECT plan_id FROM recall_plans WHERE host_message_ref=?',
        meta.hostMessageRef,
      );
      if (rows.length > 0) {
        basis.push('ledger_host_message');
        for (const r of rows) planIds.add(r.plan_id);
      } else {
        basis.push('declared_host_message');
      }
    }
  }

  const whole = createHash('sha256').update(text).digest('hex');
  const normalized = contentFingerprint(text);
  const candidates = new Set<string>();
  if (text.length > 0) {
    candidates.add(whole);
    candidates.add(normalized);
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    // 最短记忆正文为 4 个字符；更短的片段一律不参与指纹比对，避免无意义的误报。
    if (trimmed.length < 4) continue;
    candidates.add(contentFingerprint(trimmed));
  }
  const list = [...candidates];
  if (list.length > 0) {
    const placeholders = list.map(() => '?').join(',');
    const rows = db.all<{ plan_id: string; hit: string }>(
      `SELECT plan_id, 'block' AS hit FROM recall_plan_items WHERE block_sha256 IN (${placeholders})
       UNION ALL
       SELECT plan_id, 'content' AS hit FROM recall_plan_items WHERE content_sha256 IN (${placeholders})`,
      ...list, ...list,
    );
    for (const r of rows) {
      planIds.add(r.plan_id);
      basis.push(`ledger_${r.hit}_fingerprint`);
    }
  }
  if (opts.sourceId !== undefined && opts.conversationId !== undefined && basis.length > 0) {
    const rows = db.all<{ plan_id: string }>(
      'SELECT plan_id FROM recall_plans WHERE source_id=? AND conversation_id=? ORDER BY created_ms DESC LIMIT 20',
      opts.sourceId, opts.conversationId,
    );
    for (const r of rows) planIds.add(r.plan_id);
  }
  return { matched: basis.length > 0, basis: [...new Set(basis)], planIds: [...planIds] };
}

/* ------------------------------ G03：账本有界清理 ------------------------------ */

export type LedgerPruneInput = {
  sourceId: string;
  conversationId?: string;
  /** 只考虑 created_ms < beforeMs 的计划。 */
  beforeMs: number;
  nowMs: number;
  /** 单次执行的删除预算（计划数量上限，缺省 500）。 */
  maxPlans?: number;
};

export type LedgerPruneResult = {
  scanned: number;
  pruned: number;
  retainedActive: number;
  retainedVisible: number;
  retainedAntiBackflow: number;
  planIds: string[];
};

/**
 * S5-M2.1 G03：召回账本的有界清理。
 *
 * 账本只保存身份、版本、指纹与状态，不保存注入正文，因此单条计划的体积与正文长度无关；
 * 长期增长只来自计划条数。本函数按「可安全删除」逐条判定，任何仍被依赖的计划一律保留：
 *
 * - 仍处于活动状态（planned/returned/applied/unverified/skipped）或尚未过期的计划不删；
 * - 仍然可见（visibility_state='visible'）的计划不删（可见性审计未结束）；
 * - 仍被防回流或血缘依赖的计划不删：存在 provenance_edges(plan_id) 引用，
 *   或存在 event_source_class 的 basis_json 引用该计划 ID；
 * - 清理保留身份引用与指纹语义：被删计划的指纹不再参与识别，因此只有「无任何依赖」的计划才允许删除。
 *
 * 备份恢复、用户删除与抑制不受影响：账本随数据库一同备份与恢复；记忆被删除时
 * recall_plan_items 通过外键级联删除，来源关系不会悬空。
 */
export function pruneRecallLedger(db: DbAdapter, input: LedgerPruneInput): LedgerPruneResult {
  const maxPlans = Math.min(Math.max(input.maxPlans ?? 500, 1), 5000);
  const rows = db.all<{
    plan_id: string; status: string; visibility_state: string; created_ms: number; expires_ms: number | null;
    dep_edges: number; dep_class: number;
  }>(
    `SELECT p.plan_id, p.status, p.visibility_state, p.created_ms, p.expires_ms,
            (SELECT COUNT(*) FROM provenance_edges e WHERE e.plan_id=p.plan_id) AS dep_edges,
            (SELECT COUNT(*) FROM event_source_class c WHERE c.basis_json LIKE '%' || p.plan_id || '%') AS dep_class
       FROM recall_plans p
      WHERE p.source_id=?
        AND (? IS NULL OR p.conversation_id=?)
        AND p.created_ms<?
      ORDER BY p.created_ms ASC, p.plan_id ASC`,
    input.sourceId,
    input.conversationId ?? null,
    input.conversationId ?? null,
    input.beforeMs,
  );
  const result: LedgerPruneResult = {
    scanned: rows.length,
    pruned: 0,
    retainedActive: 0,
    retainedVisible: 0,
    retainedAntiBackflow: 0,
    planIds: [],
  };
  for (const row of rows) {
    if (result.pruned >= maxPlans) break;
    const terminal = row.status === 'expired' || row.status === 'withdrawn' ||
      (row.expires_ms !== null && row.expires_ms <= input.nowMs);
    if (!terminal) {
      result.retainedActive += 1;
      continue;
    }
    if (row.visibility_state === 'visible') {
      result.retainedVisible += 1;
      continue;
    }
    if (row.dep_edges > 0 || row.dep_class > 0) {
      result.retainedAntiBackflow += 1;
      continue;
    }
    db.run('DELETE FROM recall_plan_items WHERE plan_id=?', row.plan_id);
    db.run('DELETE FROM recall_plans WHERE plan_id=?', row.plan_id);
    result.pruned += 1;
    result.planIds.push(row.plan_id);
  }
  return result;
}
