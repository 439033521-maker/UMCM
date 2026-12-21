import { createHash } from 'node:crypto';
import { UmcmError, invalid } from '../contracts/errors';
import {
  COLLABORATIVE_PROTOCOL_VERSION,
  isValidSourceBindingId,
  type CollaborativeBatch,
  type CollaborativeOperation,
  type CollaborativePolicy,
} from '../contracts/collaborative';
import type { MemorySourceRef } from '../contracts/memory';
import {
  checkWriteControls, currentControlGeneration, memorySuppressionReason,
  prepareControls, suppressionReasonPrepared, type PreparedControls,
} from './controls';
import type { DbAdapter } from './db';
import { assertEvidenceEpoch } from './epoch';
import {
  checkEvidenceList, checkLoadedEventEvidence, hasHumanDirectEvidence, loadEvidenceEvent,
  type EvidenceEventRow,
} from './evidence';
import { appendEvidenceToVersion } from './evidence-append';
import { canonicalConversationScopeId, normalizeSubjectKey } from './identity';
import { addProvenanceEdge, recordConflict, recordVersionLink } from './lineage';
import {
  assertMemoryScopeOwnership,
  assertNoSecrets,
  conflictKey,
  deriveInitialFactState,
  evolveMemoryToNextRevision,
  getMemory,
  memoryView,
  pendingAssociationRefs,
  reindexMemory,
  resolvePendingConflicts,
  retirePending,
  requestHash,
  type MemoryRow,
} from './memory';
import { decodeBatchReceipt, encodeBatchReceipt, type BatchReceiptItem } from './receipt';
import { assessFactPairWithEntities, type FactPairAssessment } from './merge';
import {
  decideAgainstCandidates, decideFactRelation, discoverFactCandidates,
  noteWithFactClaim, parseFactClaimNote, type FactCandidateInput, type FactRelationDecision,
} from './fact-relation';
import {
  evidenceIndependence, evidenceIndependenceFromRow, hasIndependentDirectEvidence,
} from './source-class';
import { Store, newId } from './store';
import { buildRecallExpression, recallFragments } from './tokenize';
import { factValidAt, memoryEligible } from './validity';
import { observationCurrentEligible, propagateObservationChange, DEFAULT_OBSERVATION_POLICY, type ObservationPolicy, identityByMemory, dependenciesOf } from './observation';
import {
  assertGovernScope, canGovernScope, canReadScope, resolveCallerScopeAccess,
  resolveGovernanceAccess, type GovernanceContext,
} from './scope-access';
import { syncCurrentProjection, versionState, writeVersionState } from './version-state';

/**
 * M4.1 正式协作式记忆管理：前台模型判断、Core 裁决并单事务执行。
 * 复用正式版本/证据/血缘/控制/幂等账本；schema007 无迁移。
 * 硬失败（权限/版本/证据资格/作用域）整批回滚；noop/rejected/review/deferred
 * 为逐项业务结果。deferred 批次不占幂等键，摄入补齐后可同 batchId 重提。
 */

export type CollaborativeOutcome = 'applied' | 'noop' | 'rejected' | 'review' | 'deferred';
/**
 * RB01/RB02 统一失败/待确认语义：code 为稳定机器原因，nextStep 为确定下一步。
 * - none：已完成或无操作，无需跟进；
 * - use_existing：事实已存在，使用 memoryId 指向的既有记录；
 * - correct_or_supersede_target：对 relatedMemoryId 以当前 revision 走 correct（从来错误）
 *   或 supersede（曾经正确后变化），不得改走 create 建立并列 active；
 * - user_decision：需用户经既有明确控制裁决，自主路径本轮终止，不得反复探查；
 * - terminal：本轮终止，同一冲突不得换 subjectKey/换 action 反复提交；
 * - reread：重新读取目标当前版本/证据后再决定；
 * - retry_after_ingest：证据未摄入，摄入补齐后可同 batchId 重提。
 * retryable 仅表示同一提交在条件补齐后可重试，不表示可换参数探查。
 */
export type CollaborativeNextStep =
  | 'none' | 'use_existing' | 'correct_or_supersede_target' | 'user_decision'
  | 'terminal' | 'reread' | 'retry_after_ingest';
export type CollaborativeResult = {
  opId: string;
  action: string;
  outcome: CollaborativeOutcome;
  memoryId?: string;
  revision?: number;
  state?: string;
  reason?: string;
  /** RB01 稳定机器原因码（与 reason 同源，reason 保留兼容旧客户端）。 */
  code?: string;
  nextStep?: CollaborativeNextStep;
  retryable?: boolean;
  /** 冲突/待确认关联的既有事实（memoryId 指向待确认候选时用此定位现行事实）。 */
  relatedMemoryId?: string;
  relatedRevision?: number;
  relation?: string;
  independentEvidence?: number;
};

/** reason → (code, nextStep, retryable) 统一映射；未登记 reason 按 outcome 保守收尾。 */
function guidanceFor(result: CollaborativeResult): CollaborativeResult {
  if (result.code !== undefined && result.nextStep !== undefined) {
    return result.retryable !== undefined ? result
      : { ...result, retryable: result.nextStep === 'retry_after_ingest' };
  }
  const reason = result.reason ?? '';
  const table: Record<string, [string, CollaborativeNextStep, boolean]> = {
    user_confirmed_protected: ['user_confirmed_protected', 'user_decision', false],
    target_controlled: ['target_controlled', 'terminal', false],
    subject_key_mismatch: ['subject_key_mismatch', 'reread', false],
    target_not_active: ['target_not_active', 'reread', false],
    cannot_revive_inactive_memory: ['cannot_revive_inactive_memory', 'terminal', false],
    already_inactive: ['already_inactive', 'none', false],
    already_active_same_fact: ['already_active_same_fact', 'use_existing', false],
    already_active_same_fact_evidence_appended: ['already_active_same_fact', 'use_existing', false],
    same_subject_different_fact_use_correct_or_supersede: ['same_subject_conflict', 'correct_or_supersede_target', false],
    pending_review_exists_not_activated: ['pending_review_exists', 'user_decision', false],
    same_fact_different_subject_use_existing: ['same_fact_different_subject', 'use_existing', false],
    consolidate_needs_human_direct_evidence: ['consolidate_needs_human_direct_evidence', 'terminal', false],
    consolidate_needs_two_independent_evidence: ['consolidate_needs_two_independent_evidence', 'terminal', false],
    evidence_not_ingested: ['evidence_not_ingested', 'retry_after_ingest', true],
    batch_deferred_not_committed: ['batch_deferred_not_committed', 'retry_after_ingest', true],
    evidence_already_attached: ['evidence_already_attached', 'none', false],
    evidence_group_changed: ['evidence_group_changed', 'none', false],
    qualified_coexist_needs_distinct_subject_key: ['qualified_coexist_needs_distinct_subject_key', 'reread', false],
    fact_claim_target_mismatch: ['fact_claim_target_mismatch', 'reread', false],
  };
  let entry = table[reason];
  if (entry === undefined && reason.startsWith('fact_relation_pending_confirmation')) {
    entry = ['fact_relation_pending_confirmation', 'user_decision', false];
  }
  if (entry === undefined) {
    entry = result.outcome === 'applied' || result.outcome === 'noop'
      ? [result.outcome, 'none', false]
      : result.outcome === 'deferred'
        ? ['deferred', 'retry_after_ingest', true]
        : result.outcome === 'review'
          ? ['pending_confirmation', 'user_decision', false]
          : ['rejected', 'terminal', false];
  }
  return { ...result, code: entry[0], nextStep: entry[1], retryable: entry[2] };
}
export type CollaborativeBatchResult = {
  protocolVersion: number;
  batchId: string;
  committed: boolean;
  replayed: boolean;
  results: CollaborativeResult[];
  /** R02 分页信封：results 为 [offset, offset+returnedResults) 切片。 */
  totalResults: number;
  returnedResults: number;
  offset: number;
  hasMore: boolean;
  nextOffset: number | null;
};

function batchResult(
  batchId: string, committed: boolean, replayed: boolean,
  all: CollaborativeResult[], offset = 0, limit?: number,
): CollaborativeBatchResult {
  const page = limit === undefined ? all.slice(offset) : all.slice(offset, offset + limit);
  const next = offset + page.length;
  return {
    protocolVersion: COLLABORATIVE_PROTOCOL_VERSION, batchId, committed, replayed,
    results: page, totalResults: all.length, returnedResults: page.length, offset,
    hasMore: next < all.length, nextOffset: next < all.length ? next : null,
  };
}

function normalizeText(text: string): string {
  // 与正式 merge.normalizeForCompare 一致：NFKC+小写+去空白标点。
  return text.normalize('NFKC').toLowerCase().replace(/[\s，。；;、,.!?！？「」『』""'']/g, '');
}

function sourcesOf(op: CollaborativeOperation): MemorySourceRef[] {
  return op.evidenceRefs.map((r) => ({ eventId: r.eventId, quote: r.quote ?? '', role: r.role }));
}

/** 证据预检：缺失事件 → deferred（未摄入）；资格失败 → 硬拒绝。返回 deferred 原因或 null。 */
function evidenceGate(db: DbAdapter, store: Store, op: CollaborativeOperation): string | null {
  const sources = sourcesOf(op);
  for (const s of sources) {
    if (loadEvidenceEvent(db, s.eventId) === undefined) return 'evidence_not_ingested';
  }
  const check = checkEvidenceList(db, store, sources.map((s) => ({ eventId: s.eventId, role: s.role, quote: s.quote })), { purpose: 'memory' });
  if (!check.ok) throw invalid(`evidenceRefs 校验失败：${check.reason}`);
  if (op.action !== 'attach_evidence' && op.action !== 'consolidate') {
    if (!hasHumanDirectEvidence(sources)) throw invalid('缺少真人 direct/correction 来源，support 不能单独支撑记忆');
    const indep = hasIndependentDirectEvidence(db, sources);
    if (!indep.ok) throw invalid('直接证据全部派生自召回内容，不能单独支撑记忆');
  }
  return null;
}

/** 独立证据计数：不同事件 + 真人可见 + 非已知召回派生 + 内容不重复。 */
function independentCount(db: DbAdapter, op: CollaborativeOperation): number {
  // R04 与正式 evidence-identity 口径对齐：不同事件、真人可见、非召回派生；
  // 重复导入（同 raw_sha256 且同 occurred_ms）只计一份；正文相同但不同事件
  // （用户重申）是独立证据，不按正文折叠。落库后以正式 summary 再断言。
  const seenEvents = new Set<number>();
  const seenImports = new Set<string>();
  let count = 0;
  for (const ref of op.evidenceRefs) {
    if (seenEvents.has(ref.eventId)) continue;
    seenEvents.add(ref.eventId);
    const ev = loadEvidenceEvent(db, ref.eventId);
    if (ev === undefined || ev.actor !== 'human' || ev.phase !== 'visible' || ev.is_current !== 1) continue;
    if (!evidenceIndependence(db, ref.eventId).independent) continue;
    const row = db.get<{ raw_sha256: string | null; occurred_ms: number | null }>(
      'SELECT raw_sha256, occurred_ms FROM events WHERE id=?', ref.eventId);
    if (row?.raw_sha256 != null && row.occurred_ms != null) {
      const key = `${row.raw_sha256}|${row.occurred_ms}`;
      if (seenImports.has(key)) continue;
      seenImports.add(key);
    }
    count += 1;
  }
  return count;
}

function targetOf(db: DbAdapter, op: CollaborativeOperation): MemoryRow {
  const target = getMemory(db, op.targetId as string);
  if (target === undefined) throw new UmcmError('NOT_FOUND', '目标记忆不存在');
  if (target.scope !== op.scope || target.scope_id !== op.scopeId) throw invalid('scope/scopeId 与目标不匹配');
  if (target.revision !== op.expectedRevision) throw new UmcmError('OPERATION_CONFLICT', 'expectedRevision 与当前 revision 不一致');
  return target;
}

function insertMemory(
  db: DbAdapter, store: Store, op: CollaborativeOperation, now: number,
  opts: {
    evidence: 'explicit' | 'supported'; authority: 'inferred'; note: string;
    /** RB02：区间已结束的历史事实与待确认候选不以 active 落库。 */
    status?: 'active' | 'expired' | 'review' | 'superseded';
    factStatus?: 'asserted' | 'historical' | 'pending_confirmation';
    changeKind?: 'initial' | 'historical_insert';
  },
): { id: string; independentEvidence: number } {
  const status = opts.status ?? 'active';
  const subjectKey = normalizeSubjectKey(op.subjectKey as string);
  const text = op.text as string;
  assertNoSecrets(text, '记忆正文');
  const sources = sourcesOf(op);
  const controlCheck = checkWriteControls(db, store, { scope: op.scope, scopeId: op.scopeId, subjectKey }, sources, 'auto');
  if (!controlCheck.allowed) throw new UmcmError('OPERATION_CONFLICT', `来源受遗忘控制约束：${controlCheck.reason ?? 'control_blocked'}`);
  const id = newId();
  db.run(
    `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
       pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id,control_generation)
     VALUES(?,?,?,?,?,?,?,?,?,1,0,?,?,1,?,?,?,?,?,?)`,
    id, op.scope, op.scopeId, op.kind as string, subjectKey, text,
    JSON.stringify(op.keywords ?? []), status, opts.evidence,
    status === 'active' ? 1 : 0, opts.authority,
    op.validFromMs ?? null, op.validToMs ?? null, now, now,
    sources[0]?.eventId ?? null, currentControlGeneration(db, store),
  );
  db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,?)', id, 1, text, op.reason, now);
  const appended = appendEvidenceToVersion(db, { memoryId: id, revision: 1, sources, nowMs: now, touchMemory: false });
  writeVersionState(db, {
    memoryId: id, revision: 1,
    factFromMs: op.validFromMs ?? null, factFromCertainty: op.validFromMs == null ? 'unknown' : 'coarse',
    factToMs: op.validToMs ?? null, factToCertainty: op.validToMs == null ? 'unknown' : 'coarse',
    timeSource: 'collaborative_provided', timePrecision: op.validFromMs == null && op.validToMs == null ? null : 'ms',
    factStatus: opts.factStatus ?? 'asserted', recordedMs: now, recognizedUntilMs: null,
    changeKind: opts.changeKind ?? 'initial', evidenceEventId: sources[0]?.eventId ?? null,
    note: noteWithFactClaim(opts.note, op.claim), nowMs: now,
  });
  syncCurrentProjection(db, id, 1);
  reindexMemory(db, id);
  return { id, independentEvidence: appended.independentEvidence };
}

/** R07 批内实际变更收集：真实持久变化（非 outcome 推断），提交后统一推进/通知。 */
export type CollaborativeChanges = { changedIds: Set<string> };

/* ---------------- RB2-01 共用事实关系决策接线 ----------------
 * subjectKey/kind 是身份线索，不是语义身份：同实体同槽矛盾不得因换键/
 * 换 kind 并列 active。候选发现与裁决统一走 fact-relation 服务
 * （claim 槽位/related/FTS/分段有界发现 + 声明/实体/区间确定性裁决，
 * 词面仅回退）；本模块只负责权限、事务与回执映射。
 */
const CURRENT_MARK = /(现在|当前|目前|现居|currently|now)/i;

function candidateOf(op: CollaborativeOperation, subjectKey: string): FactCandidateInput {
  return {
    text: op.text as string, kind: op.kind, subjectKey,
    scope: op.scope, scopeId: op.scopeId, keywords: op.keywords ?? [],
    validFromMs: op.validFromMs ?? null, validToMs: op.validToMs ?? null,
    ...(op.claim !== undefined ? { claim: op.claim } : {}),
    correctionEvidence: op.evidenceRefs.some((r) => r.role === 'correction'),
  };
}

/** 统一 kind → 旧 relation 回显（兼容旧客户端的 relation 字段取值）。 */
function relationEcho(decision: FactRelationDecision): string {
  if (decision.kind === 'change') return 'fact_change';
  if (decision.kind === 'correction') return 'correction';
  if (decision.kind === 'same_fact') return decision.assessment.relation;
  if (decision.kind === 'conflict_pending') {
    return decision.code === 'conflicting_active_fact' ? 'conflict' : decision.assessment.relation;
  }
  return decision.assessment.relation;
}


/* ---------------- HF5 待确认候选精确匹配 ----------------
 * 候选身份 = 作用域 + 规范化正文 + kind + 有效区间 + 唯一关联目标
 * + 结构化声明身份。弱线索（正文相同/关联相同）不能单独证明同一
 * 主张：区间未知与明确不同、限定/关系声明不同均不合并、不结束。
 * 查询一律定向或 keyset 分批完整扫描，不先 LIMIT 截断再匹配。
 */
const PENDING_SCAN_BATCH = 200;

type ClaimLike = {
  entityKey?: string; aspectKey: string; objectKey: string;
  qualifierKey?: string | null; stance: string; temporal?: string;
  relation?: string; relatedMemoryId?: string; relatedRevision?: number;
};

/** 候选已存声明与本次/结果声明的身份核对（关系由调用方按语境核对）。 */
function pendingClaimIdentityMatches(
  db: DbAdapter, pending: MemoryRow, claim: ClaimLike | undefined,
  opts: { relation?: string } = {},
): boolean {
  const parsed = parseFactClaimNote(versionState(db, pending.id, pending.revision)?.note ?? null);
  if (parsed.state === 'malformed') return false;
  if (parsed.state !== 'declared') return true;
  const c = parsed.claim as ClaimLike;
  if (opts.relation !== undefined && c.relation !== undefined && c.relation !== opts.relation) {
    return false;
  }
  if (claim === undefined) return true;
  if (c.aspectKey !== claim.aspectKey || c.objectKey !== claim.objectKey
    || c.stance !== claim.stance) return false;
  if ((c.qualifierKey ?? null) !== (claim.qualifierKey ?? null)) return false;
  if (c.entityKey !== undefined && claim.entityKey !== undefined
    && c.entityKey !== claim.entityKey) return false;
  if (c.temporal !== undefined && claim.temporal !== undefined
    && c.temporal !== claim.temporal) return false;
  if (opts.relation === undefined && c.relation !== undefined
    && claim.relation !== undefined && c.relation !== claim.relation) return false;
  return true;
}

/** 候选唯一可信关联：note 记录与 link/conflict 关联须一致且唯一。 */
function uniquePendingRelated(
  db: DbAdapter, pending: MemoryRow,
): { ref: { memoryId: string; revision: number } | null; ambiguous: boolean } {
  const recorded = recordedRelatedOf(db, pending);
  const refs = pendingAssociationRefs(db, pending.id, pending.revision);
  if (refs.length > 1) return { ref: null, ambiguous: true };
  if (refs.length === 1 && recorded !== null
    && (recorded.memoryId !== refs[0]!.memoryId || recorded.revision !== refs[0]!.revision)) {
    return { ref: null, ambiguous: true };
  }
  return { ref: recorded ?? refs[0] ?? null, ambiguous: false };
}

function pendingIdentityMatches(
  db: DbAdapter, store: Store, pending: MemoryRow,
  input: {
    text: string; kind?: string;
    validFromMs: number | null; validToMs: number | null;
    claim?: ClaimLike; relation?: string;
    relatedRef: { memoryId: string; revision: number } | null;
  },
): boolean {
  if (normalizeText(pending.text) !== normalizeText(input.text)) return false;
  if (input.kind !== undefined && pending.kind !== input.kind) return false;
  if ((pending.valid_from_ms ?? null) !== input.validFromMs
    || (pending.valid_to_ms ?? null) !== input.validToMs) return false;
  if (memorySuppressionReason(db, store, pending) !== null) return false;
  if (versionState(db, pending.id, pending.revision)?.factStatus !== 'pending_confirmation') return false;
  if (pendingOriginOf(db, pending) !== 'collaborative') return false;
  if (!pendingHasHumanSource(db, pending)) return false;
  const assoc = uniquePendingRelated(db, pending);
  if (assoc.ambiguous) return false;
  if (input.relatedRef === null) {
    if (assoc.ref !== null) return false;
  } else if (assoc.ref === null || assoc.ref.memoryId !== input.relatedRef.memoryId
    || assoc.ref.revision !== input.relatedRef.revision) return false;
  return pendingClaimIdentityMatches(db, pending, input.claim,
    input.relation === undefined ? {} : { relation: input.relation });
}

/**
 * 待确认去重的精确匹配：(subject_key 或正文) 候选集 keyset 分批
 * 完整扫描（created_ms,id 稳定序），逐条核对完整身份后才合并。
 * 所有者待确认不被协作提交合并（origin 须为 collaborative）。
 */
function findExactPendingDuplicate(
  db: DbAdapter, store: Store, op: CollaborativeOperation, subjectKey: string,
  relatedRef: { memoryId: string; revision: number } | null,
): MemoryRow | undefined {
  let lastCreated = -1;
  let lastId = '';
  for (;;) {
    const rows = db.all<MemoryRow>(
      `SELECT * FROM memories WHERE scope=? AND scope_id=? AND status='review'
        AND (subject_key=? OR text=?)
        AND (created_ms>? OR (created_ms=? AND id>?))
        ORDER BY created_ms ASC, id ASC LIMIT ?`,
      op.scope, op.scopeId, subjectKey, op.text as string,
      lastCreated, lastCreated, lastId, PENDING_SCAN_BATCH,
    );
    if (rows.length === 0) return undefined;
    for (const row of rows) {
      if (pendingIdentityMatches(db, store, row, {
        text: op.text as string, kind: op.kind,
        validFromMs: op.validFromMs ?? null, validToMs: op.validToMs ?? null,
        claim: op.claim as ClaimLike | undefined, relatedRef,
      })) return row;
    }
    const last = rows[rows.length - 1] as MemoryRow;
    lastCreated = last.created_ms;
    lastId = last.id;
    if (rows.length < PENDING_SCAN_BATCH) return undefined;
  }
}

/** 待确认候选落库（复用 review + 版本状态 + conflict/link 关联，与候选路径同格式）。 */
function insertPendingCandidate(
  db: DbAdapter, store: Store, op: CollaborativeOperation, now: number,
  related: MemoryRow, assessment: FactPairAssessment,
  evidence: 'explicit' | 'supported',
  decision?: FactRelationDecision,
): { id: string; deduped: boolean } {
  const subjectKey = normalizeSubjectKey(op.subjectKey as string);
  const dup = findExactPendingDuplicate(db, store, op, subjectKey,
    { memoryId: related.id, revision: related.revision });
  if (dup !== undefined) {
    appendEvidenceToVersion(db, { memoryId: dup.id, revision: dup.revision, sources: sourcesOf(op), nowMs: now });
    return { id: dup.id, deduped: true };
  }
  const note = `pending_relation:${assessment.relation};related:${related.id}#${related.revision}`
    + `;reasons:${assessment.reasons.join(',')};blockers:${assessment.blockers.join(',')}`
    + (decision !== undefined ? `;fact_relation:${decision.kind}:${decision.code}` : '')
    + ';pending_origin:collaborative';
  const created = insertMemory(db, store, op, now, {
    evidence, authority: 'inferred', note, status: 'review', factStatus: 'pending_confirmation',
  });
  if (assessment.relation === 'conflict') {
    recordConflict(db, {
      scope: op.scope, scopeId: op.scopeId, subjectKey,
      a: { memoryId: related.id, revision: related.revision },
      b: { memoryId: created.id, revision: 1 },
      conflictKind: 'contradictory_fact', nowMs: now,
      evidenceEventId: op.evidenceRefs[0]?.eventId ?? null,
      note: `legacy_conflict_key:${conflictKey(op.scope, op.scopeId, subjectKey, related.text, op.text as string)}`,
    });
  } else {
    recordVersionLink(db, {
      from: { memoryId: created.id, revision: 1 },
      to: { memoryId: related.id, revision: related.revision },
      linkKind: assessment.relation === 'identical' || assessment.relation === 'synonymous' || assessment.relation === 'derived'
        ? 'duplicate_of' : 'evidence_supported_change',
      certainty: 'unknown', evidenceEventId: null, createdBy: 'collaborative_pending', nowMs: now, note,
    });
  }
  return { id: created.id, deduped: false };
}

/** 无关联目标的待确认候选（发现截断判断不充分 / 计划不确定）：不并列 active。 */
function insertStandalonePending(
  db: DbAdapter, store: Store, op: CollaborativeOperation, now: number,
  code: string, evidence: 'explicit' | 'supported',
): { id: string; deduped: boolean } {
  const subjectKey = normalizeSubjectKey(op.subjectKey as string);
  const dup = findExactPendingDuplicate(db, store, op, subjectKey, null);
  if (dup !== undefined) {
    appendEvidenceToVersion(db, { memoryId: dup.id, revision: dup.revision, sources: sourcesOf(op), nowMs: now });
    return { id: dup.id, deduped: true };
  }
  const created = insertMemory(db, store, op, now, {
    evidence, authority: 'inferred', note: `pending_relation:${code};pending_origin:collaborative`,
    status: 'review', factStatus: 'pending_confirmation',
  });
  return { id: created.id, deduped: false };
}

/** correct/supersede 共用版本接续（目标操作与 create 重定向同一路径）。 */
function reviseExisting(
  db: DbAdapter, store: Store, op: CollaborativeOperation, now: number,
  target: MemoryRow, correct: boolean, changes: CollaborativeChanges,
): { nextRevision: number; independentEvidence: number; state: string } {
  assertNoSecrets(op.text as string, '记忆正文');
  const sources = sourcesOf(op);
  const controlCheck = checkWriteControls(db, store,
    { scope: op.scope, scopeId: op.scopeId, subjectKey: target.subject_key }, sources, 'auto');
  if (!controlCheck.allowed) {
    throw new UmcmError('OPERATION_CONFLICT', `来源受遗忘控制约束：${controlCheck.reason ?? 'control_blocked'}`);
  }
  const prevState = versionState(db, target.id, target.revision);
  const inheritFrom = correct && op.validFromMs === undefined;
  const inheritTo = correct && op.validToMs === undefined;
  const factFromMs = op.validFromMs !== undefined ? op.validFromMs : (correct ? (prevState?.factFromMs ?? null) : null);
  const factToMs = op.validToMs !== undefined ? op.validToMs : (correct ? (prevState?.factToMs ?? null) : null);
  // HF21-02 同类矛盾：correct/supersede 带 historical/planned/
  // uncertain 声明时新版本不落 asserted/active 自动召回；
  // 共享判定分类 + transition 行状态（manage historical 口径
  // expired），版本链保留。
  const reviseState = op.claim === undefined ? null
    : deriveInitialFactState({
      claim: op.claim, evidence: 'explicit',
      validFromMs: factFromMs, validToMs: factToMs, nowMs: now,
      historicalRowStatus: 'expired',
    });
  const reviseRowStatus = reviseState !== null && reviseState.rowStatus !== 'active'
    ? reviseState.rowStatus : 'active';
  const { nextRevision, appended } = evolveMemoryToNextRevision(db, {
    existing: target, text: op.text as string,
    keywordsJson: JSON.stringify(op.keywords ?? JSON.parse(target.keywords_json)),
    kind: op.kind ?? target.kind, evidence: 'explicit', sources, reason: op.reason, nowMs: now,
    factFromMs,
    factFromCertainty: inheritFrom && prevState !== undefined ? prevState.factFromCertainty : (factFromMs === null ? 'unknown' : 'coarse'),
    factToMs,
    factToCertainty: inheritTo && prevState !== undefined ? prevState.factToCertainty : (factToMs === null ? 'unknown' : 'coarse'),
    timeSource: inheritFrom || inheritTo ? 'inherited_from_previous_version' : 'collaborative_provided',
    timePrecision: factFromMs === null && factToMs === null ? null : 'ms',
    changeKind: reviseState?.classification === 'historical'
      ? 'expire' : correct ? 'user_correction' : 'fact_change',
    factStatus: reviseRowStatus === 'active'
      ? 'asserted' : (reviseState?.factStatus ?? 'asserted'),
    // HF01 本次 claim 是新版本唯一声明材料；缺省时由公共写入的
    // decideVersionClaim 按语义是否变化决定保留或未声明，不在此继承旧值。
    stateNote: correct ? 'collaborative_correct' : 'collaborative_supersede',
    claim: op.claim,
    closeStatus: correct ? 'erroneous' : 'superseded',
    closeNote: correct ? 'collaborative_correct_erroneous' : 'collaborative_supersede',
    linkKind: correct ? 'user_correction' : 'fact_change',
    linkNote: op.reason, provenanceNote: correct ? 'collaborative_correct' : 'collaborative_supersede',
    createdBy: 'memory_manage',
  });
  if (reviseRowStatus !== 'active') {
    db.run(
      'UPDATE memories SET status=?, pinned=0, auto_recall=0, updated_ms=? WHERE id=?',
      reviseRowStatus, now, target.id,
    );
    reindexMemory(db, target.id);
  }
  changes.changedIds.add(target.id);
  return { nextRevision, independentEvidence: appended.independentEvidence, state: reviseRowStatus };
}

/* ---------------- HF4 前台语义接续与待确认治理兼容 ----------------
 * 先 review 的协作语义候选，补结构化声明后回到同一统一发现/裁决；
 * 成功修订同步关闭已被解决的精确候选。默认 R04 待确认治理不变：
 * 仅可明确绑定的协作语义待决候选可接续，所有者待确认、user_confirmed、
 * 控制、缺来源、目标歧义/过期继续原机制，旧记录无法证明身份不升级。
 */
type PendingOrigin = 'collaborative' | 'owner' | 'unknown';

function pendingOriginOf(db: DbAdapter, pending: MemoryRow): PendingOrigin {
  const note = versionState(db, pending.id, pending.revision)?.note ?? '';
  const links = db.all<{ created_by: string; note: string | null }>(
    `SELECT created_by, note FROM memory_version_links
      WHERE from_memory_id=? AND from_revision=?`,
    pending.id, pending.revision,
  );
  const owner = links.some((l) => l.created_by === 'commit_candidates_pending'
    || l.created_by === 'owner_pending_confirmation');
  if (owner) return 'owner';
  // 协作来源的可靠证明：显式 origin 标记（HF4 起）、协作待确认 link、
  // 或仅协作路径写入的 fact_relation 裁决段。仅凭正文/related 不算证明。
  if (note.includes('pending_origin:collaborative')
    || note.includes(';fact_relation:')
    || links.some((l) => l.created_by === 'collaborative_pending'
      || (l.note ?? '').includes('pending_origin:collaborative'))) {
    return 'collaborative';
  }
  return 'unknown';
}

function recordedRelatedOf(db: DbAdapter, pending: MemoryRow): { memoryId: string; revision: number } | null {
  const note = versionState(db, pending.id, pending.revision)?.note ?? '';
  const m = /(?:^|;)related:([^;#]+)#(\d+)(?:;|$)/.exec(note);
  if (m !== null) return { memoryId: m[1] as string, revision: Number(m[2]) };
  const refs = pendingAssociationRefs(db, pending.id, pending.revision);
  return refs.length === 1 ? (refs[0] as { memoryId: string; revision: number }) : null;
}

/** 与本次提交精确绑定的待确认候选（同作用域/key/正文/kind/区间）。 */
function exactPendingCandidates(
  db: DbAdapter, store: Store, op: CollaborativeOperation, subjectKey: string,
): MemoryRow[] {
  // HF5：同键待确认积压可超过一页；区间先在 SQL 精确过滤，
  // 再以 (created_ms,id) keyset 分批完整扫描，不先截断后匹配。
  const exact: MemoryRow[] = [];
  let lastCreated = -1;
  let lastId = '';
  for (;;) {
    const rows = db.all<MemoryRow>(
      `SELECT * FROM memories WHERE scope=? AND scope_id=? AND subject_key=? AND status='review'
        AND (valid_from_ms = ? OR (valid_from_ms IS NULL AND ? IS NULL))
        AND (valid_to_ms = ? OR (valid_to_ms IS NULL AND ? IS NULL))
        AND (created_ms>? OR (created_ms=? AND id>?))
        ORDER BY created_ms ASC, id ASC LIMIT ?`,
      op.scope, op.scopeId, subjectKey,
      op.validFromMs ?? null, op.validFromMs ?? null,
      op.validToMs ?? null, op.validToMs ?? null,
      lastCreated, lastCreated, lastId, PENDING_SCAN_BATCH,
    );
    if (rows.length === 0) break;
    for (const row of rows) {
      if (normalizeText(row.text) === normalizeText(op.text as string)
        && memorySuppressionReason(db, store, row) === null
        && versionState(db, row.id, row.revision)?.factStatus === 'pending_confirmation') {
        exact.push(row);
      }
    }
    const last = rows[rows.length - 1] as MemoryRow;
    lastCreated = last.created_ms;
    lastId = last.id;
    if (rows.length < PENDING_SCAN_BATCH) break;
  }
  return exact;
}

function pendingHasHumanSource(db: DbAdapter, pending: MemoryRow): boolean {
  const row = db.get<{ n: number }>(
    `SELECT COUNT(*) n FROM memory_sources s JOIN events e ON e.id=s.event_id
      WHERE s.memory_id=? AND s.revision=? AND s.role IN ('direct','correction')
        AND e.actor='human' AND e.phase='visible' AND e.is_current=1`,
    pending.id, pending.revision,
  );
  return (row?.n ?? 0) > 0;
}

const COLLAB_RESOLVER = {
  resolvedBy: 'collaborative_semantic_continuation',
  note: 'pending_resolved_by_collaborative_continuation',
};

/** 结束已被本次成功操作解决的精确候选：退役+冲突结算+可追溯记录，不删除。 */
function closeResolvedPending(
  db: DbAdapter, pending: MemoryRow, now: number,
  input: {
    resolution: string;
    targetRef: { memoryId: string; revision: number } | null;
    resultRef: { memoryId: string; revision: number };
    resolutionKind: 'kept_left' | 'kept_right' | 'new_version';
    changes: CollaborativeChanges;
    /** HF8-01 结清入口标识（memory_manage 协作接续 / memory_update 显式修订）。 */
    resolvedBy?: string;
    resolver?: { resolvedBy: string; note: string };
  },
): void {
  const state = versionState(db, pending.id, pending.revision);
  const base = state?.note ?? '';
  const parts = [base,
    `pending_resolved:${input.resolution}`,
    ...(input.targetRef === null ? [] : [`decision_target:${input.targetRef.memoryId}#${input.targetRef.revision}`]),
    `decision_result:${input.resultRef.memoryId}#${input.resultRef.revision}`,
    `decided_ms:${now}`,
    `resolved_by:${input.resolvedBy ?? 'memory_manage'}`,
  ].filter((x) => x.length > 0);
  retirePending(db, pending, 'superseded', now, parts.join(';'));
  resolvePendingConflicts(
    db, pending.id, input.resultRef, input.resolutionKind, now,
    input.targetRef, input.resolver ?? COLLAB_RESOLVER,
  );
  input.changes.changedIds.add(pending.id);
}

/**
 * 成功修订/去重后，关闭与本次操作精确对应的协作待确认候选。
 * HF5 定向查询：先以旧目标 ID/revision 从 version links（idx_mvl_to）、
 * memory_conflicts 双端收集关联候选身份，再以 note related 兼容
 * 可信旧 note-only 记录（scope/status 内 SQL 过滤 + id keyset 分批，
 * 无关记录挤满第一页不停止）；收集完整身份后在同一事务内逐条
 * 重新核验完整身份（正文/生效区间/唯一关联/声明/来源/origin），
 * 只结束能够确定已被本次操作解决的候选，其余一律不动。
 * 生效区间取同一事务内更新后 current revision 的 versionState
 * （correct 继承、supersede 显式/未知均以实际结果为准），
 * 不盲目比较 op 的可选字段；区间不同/未知与明确不同不结束。
 */
export type ExactPendingResolutionInput = {
  scope: string;
  scopeId: string;
  /** 本次合法新版本正文（候选正文须规范化精确一致）。 */
  text: string;
  /** 本次提交的普通事实声明（结果版本已声明时以结果版本为准）。 */
  claim?: ClaimLike;
  /** 记录用结清原因（same_fact/correction/change/explicit_revise 等）。 */
  resolution: string;
  /**
   * 候选声明 relation 的匹配约束：缺省取 resolution（协作路径）；
   * 显式 null 表示本次未声明关系意向，不以关系字段误关/漏关，
   * 其余身份（目标/旧 revision/正文/区间/限定/真人来源）仍须精确。
   */
  relation?: string | null;
  resolvedBy?: string;
  resolver?: { resolvedBy: string; note: string };
};

/**
 * HF8-01 共享精确结清：协作 correct/supersede/去重与显式 memory_update
 * revise 共同调用同一判定与事务内结清。只关闭确被本次合法新版本解决
 * 且目标身份、旧 revision、正文、生效区间、声明限定与真人来源精确
 * 匹配的协作待确认候选；不按相似词、同 scope 或 targetId 一锅端，
 * 不碰所有者待确认、过期冲突、其他槽。调用方须已在事务内。
 * 返回实际结清的候选 ID（供归纳失效传播）。
 */
export function closePendingsResolvedByExactRevision(
  db: DbAdapter, store: Store, input: ExactPendingResolutionInput, now: number,
  target: MemoryRow, resultRevision: number,
  changes: CollaborativeChanges,
): string[] {
  const resolution = input.resolution;
  const resultState = versionState(db, target.id, resultRevision);
  const resultRow = getMemory(db, target.id);
  const resultFromMs = resultState !== undefined
    ? resultState.factFromMs : (resultRow?.valid_from_ms ?? null);
  const resultToMs = resultState !== undefined
    ? resultState.factToMs : (resultRow?.valid_to_ms ?? null);
  const resultClaimParsed = parseFactClaimNote(resultState?.note ?? null);
  const effectiveClaim = (resultClaimParsed.state === 'declared'
    ? resultClaimParsed.claim : input.claim) as ClaimLike | undefined;
  const candidateIds = new Set<string>();
  // (1) version links 定向：to = 旧目标版本（idx_mvl_to）。
  {
    let lastFrom = '';
    let lastRev = -1;
    let lastKind = '';
    for (;;) {
      const rows = db.all<{ from_memory_id: string; from_revision: number; link_kind: string }>(
        `SELECT from_memory_id, from_revision, link_kind FROM memory_version_links
          WHERE to_memory_id=? AND to_revision=?
            AND (from_memory_id>? OR (from_memory_id=? AND from_revision>?)
              OR (from_memory_id=? AND from_revision=? AND link_kind>?))
          ORDER BY from_memory_id ASC, from_revision ASC, link_kind ASC LIMIT ?`,
        target.id, target.revision,
        lastFrom, lastFrom, lastRev, lastFrom, lastRev, lastKind, PENDING_SCAN_BATCH,
      );
      if (rows.length === 0) break;
      for (const r of rows) candidateIds.add(r.from_memory_id);
      const last = rows[rows.length - 1] as { from_memory_id: string; from_revision: number; link_kind: string };
      lastFrom = last.from_memory_id;
      lastRev = last.from_revision;
      lastKind = last.link_kind;
      if (rows.length < PENDING_SCAN_BATCH) break;
    }
  }
  // (2) memory_conflicts 双端：关联可能在任一端。左端走
  // idx_conflict_pair；右端无专用索引，按 status 分查走
  // idx_conflict_status(status,scope,scope_id) 收敛到本作用域。
  for (const side of ['left', 'right'] as const) {
    const mine = side === 'left' ? 'left_memory_id' : 'right_memory_id';
    const mineRev = side === 'left' ? 'left_revision' : 'right_revision';
    const other = side === 'left' ? 'right_memory_id' : 'left_memory_id';
    const statuses: (string | null)[] = side === 'left'
      ? [null] : ['open', 'resolved', 'dismissed', 'superseded'];
    for (const status of statuses) {
      let lastKey = '';
      for (;;) {
        const rows = status === null
          ? db.all<{ conflict_key: string; other_id: string }>(
            `SELECT conflict_key, ${other} AS other_id FROM memory_conflicts
              WHERE scope=? AND scope_id=? AND ${mine}=? AND ${mineRev}=? AND conflict_key>?
              ORDER BY conflict_key ASC LIMIT ?`,
            input.scope, input.scopeId, target.id, target.revision, lastKey, PENDING_SCAN_BATCH,
          )
          : db.all<{ conflict_key: string; other_id: string }>(
            `SELECT conflict_key, ${other} AS other_id FROM memory_conflicts
              WHERE status=? AND scope=? AND scope_id=? AND ${mine}=? AND ${mineRev}=?
                AND conflict_key>?
              ORDER BY conflict_key ASC LIMIT ?`,
            status, input.scope, input.scopeId, target.id, target.revision, lastKey, PENDING_SCAN_BATCH,
          );
        if (rows.length === 0) break;
        for (const r of rows) candidateIds.add(r.other_id);
        lastKey = (rows[rows.length - 1] as { conflict_key: string }).conflict_key;
        if (rows.length < PENDING_SCAN_BATCH) break;
      }
    }
  }
  // (3) 可信旧 note-only 兼容回退：SQL 侧先以正文/生效区间/related
  // 标记过滤（普通修订不扫全 scope review 进 JS），id keyset 分批
  // 取完所有命中（逐条再以 recordedRelatedOf 精确解析）。
  {
    const escaped = target.id.replace(/[\\%_]/g, (ch) => `\\${ch}`);
    const pattern = `%related:${escaped}#${target.revision}%`;
    let lastId = '';
    for (;;) {
      const rows = db.all<{ id: string }>(
        `SELECT m.id AS id FROM memories m
           JOIN memory_version_states s ON s.memory_id=m.id AND s.revision=m.revision
          WHERE m.scope=? AND m.scope_id=? AND m.status='review' AND m.id<>?
            AND m.text=?
            AND (m.valid_from_ms = ? OR (m.valid_from_ms IS NULL AND ? IS NULL))
            AND (m.valid_to_ms = ? OR (m.valid_to_ms IS NULL AND ? IS NULL))
            AND s.note LIKE ? ESCAPE '\\' AND m.id>?
          ORDER BY m.id ASC LIMIT ?`,
        input.scope, input.scopeId, target.id, input.text,
        resultFromMs, resultFromMs, resultToMs, resultToMs,
        pattern, lastId, PENDING_SCAN_BATCH,
      );
      if (rows.length === 0) break;
      for (const r of rows) candidateIds.add(r.id);
      lastId = (rows[rows.length - 1] as { id: string }).id;
      if (rows.length < PENDING_SCAN_BATCH) break;
    }
  }
  candidateIds.delete(target.id);
  const closedIds: string[] = [];
  const candidates = [...candidateIds]
    .map((id) => getMemory(db, id))
    .filter((row): row is MemoryRow => row !== undefined)
    .sort((a, b) => a.created_ms - b.created_ms || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const pending of candidates) {
    if (pending.scope !== input.scope || pending.scope_id !== input.scopeId) continue;
    if (pending.status !== 'review') continue;
    if (!pendingIdentityMatches(db, store, pending, {
      text: input.text,
      validFromMs: resultFromMs, validToMs: resultToMs,
      claim: effectiveClaim,
      relation: input.relation === null ? undefined : (input.relation ?? resolution),
      relatedRef: { memoryId: target.id, revision: target.revision },
    })) continue;
    closeResolvedPending(db, pending, now, {
      resolution,
      targetRef: { memoryId: target.id, revision: target.revision },
      resultRef: { memoryId: target.id, revision: resultRevision },
      resolutionKind: resolution === 'same_fact' ? 'kept_left' : 'new_version',
      changes,
      resolvedBy: input.resolvedBy,
      resolver: input.resolver,
    });
    closedIds.push(pending.id);
  }
  return closedIds;
}

/** 协作路径包装：op 形状映射到共享精确结清（语义与 HF5 一致）。 */
function closePendingsResolvedByRevision(
  db: DbAdapter, store: Store, op: CollaborativeOperation, now: number,
  target: MemoryRow, resultRevision: number, resolution: string,
  changes: CollaborativeChanges,
): void {
  closePendingsResolvedByExactRevision(db, store, {
    scope: op.scope, scopeId: op.scopeId, text: op.text as string,
    claim: op.claim as ClaimLike | undefined, resolution, relation: resolution,
  }, now, target, resultRevision, changes);
}

/**
 * 二阶段接续：精确候选 + 结构化声明 → 同一统一发现/裁决。
 * 返回 null 表示不适用接续（无精确候选/无声明），走原路径；
 * 否则返回逐项回执（成功执行或保留 review 的明确原因）。
 */
function continuePendingCandidate(
  db: DbAdapter, store: Store, op: CollaborativeOperation, now: number,
  subjectKey: string, changes: CollaborativeChanges,
): CollaborativeResult | null {
  const base = { opId: op.opId, action: op.action };
  if (op.claim === undefined) return null;
  const exact = exactPendingCandidates(db, store, op, subjectKey);
  if (exact.length === 0) return null;
  const reviewReceipt = (
    pending: MemoryRow, reason: string, code: string,
    nextStep: CollaborativeNextStep,
    related?: { memoryId: string; revision: number },
  ): CollaborativeResult => ({
    ...base, outcome: 'review', memoryId: pending.id, revision: pending.revision,
    state: pending.status, reason, code, nextStep, retryable: false,
    ...(related === undefined ? {} : { relatedMemoryId: related.memoryId, relatedRevision: related.revision }),
  });
  if (exact.length > 1) {
    // 多候选无法唯一确定：保留 review，不猜选。
    return reviewReceipt(exact[0] as MemoryRow,
      'pending_review_exists_not_activated', 'pending_review_exists', 'user_decision');
  }
  const pending = exact[0] as MemoryRow;
  if (pendingOriginOf(db, pending) !== 'collaborative') {
    // 所有者待确认/来源不可证明：原治理，声明不绕过。
    return reviewReceipt(pending,
      'pending_review_exists_not_activated', 'pending_review_exists', 'user_decision');
  }
  if (op.kind !== undefined && pending.kind !== op.kind) {
    return reviewReceipt(pending, 'fact_claim_target_mismatch', 'fact_claim_target_mismatch',
      'reread', recordedRelatedOf(db, pending) ?? undefined);
  }
  const recorded = recordedRelatedOf(db, pending);
  const claim = op.claim;
  if (claim.relatedMemoryId === undefined || claim.relatedRevision === undefined) {
    return reviewReceipt(pending, 'fact_claim_target_missing', 'fact_claim_target_missing',
      'reread', recorded ?? undefined);
  }
  if (recorded !== null
    && (recorded.memoryId !== claim.relatedMemoryId || recorded.revision !== claim.relatedRevision)) {
    return reviewReceipt(pending, 'fact_claim_target_mismatch', 'fact_claim_target_mismatch',
      'reread', recorded);
  }
  const target = getMemory(db, claim.relatedMemoryId);
  if (target === undefined || target.status !== 'active'
    || target.revision !== claim.relatedRevision
    || target.scope !== op.scope || target.scope_id !== op.scopeId
    || memorySuppressionReason(db, store, target) !== null) {
    return reviewReceipt(pending,
      target === undefined ? 'fact_claim_target_missing' : 'fact_claim_target_not_active',
      target === undefined ? 'fact_claim_target_missing' : 'fact_claim_target_not_active',
      'reread', recorded ?? undefined);
  }
  if (target.authority === 'user_confirmed') {
    return reviewReceipt(pending, 'user_confirmed_protected', 'user_confirmed_protected',
      'user_decision', { memoryId: target.id, revision: target.revision });
  }
  if (!pendingHasHumanSource(db, pending)) {
    return reviewReceipt(pending, 'pending_review_exists_not_activated',
      'pending_review_exists', 'user_decision',
      { memoryId: target.id, revision: target.revision });
  }
  const controlCheck = checkWriteControls(db, store,
    { scope: op.scope, scopeId: op.scopeId, subjectKey }, sourcesOf(op), 'auto');
  if (!controlCheck.allowed) {
    return {
      ...base, outcome: 'rejected', memoryId: pending.id, revision: pending.revision,
      state: pending.status, reason: 'target_controlled',
      relatedMemoryId: target.id, relatedRevision: target.revision,
    };
  }
  if (op.action === 'consolidate') {
    if (!hasHumanDirectEvidence(sourcesOf(op))) {
      return { ...base, outcome: 'rejected', reason: 'consolidate_needs_human_direct_evidence', independentEvidence: independentCount(db, op) };
    }
    const count = independentCount(db, op);
    if (count < 2) return { ...base, outcome: 'rejected', reason: 'consolidate_needs_two_independent_evidence', independentEvidence: count };
  }
  // 与直接提交相同的统一发现/裁决（含其他相关 active），无宽松分支。
  const candidate = candidateOf(op, subjectKey);
  const discovery = discoverFactCandidates(db, candidate, {
    include: (row) => (row as MemoryRow).id !== pending.id
      && memorySuppressionReason(db, store, row as MemoryRow) === null,
  });
  const summary = decideAgainstCandidates(db, discovery, candidate, { nowMs: now });
  const top = summary.decision;
  if (summary.targetUnverifiable !== null || summary.insufficientDiscovery) {
    const code = summary.targetUnverifiable === 'missing'
      ? 'fact_claim_target_missing'
      : summary.targetUnverifiable === 'not_active'
        ? 'fact_claim_target_not_active'
        : 'fact_claim_insufficient_discovery';
    return reviewReceipt(pending, code, code, 'reread',
      { memoryId: target.id, revision: target.revision });
  }
  if (top === null) {
    // coexist/独立：复用原候选 ID 转 active（协作 authority），
    // 写入最新 claim/版本状态，维护索引/冲突/全局 revision。
    const appended = appendEvidenceToVersion(db, {
      memoryId: pending.id, revision: pending.revision, sources: sourcesOf(op), nowMs: now,
    });
    if (op.action === 'consolidate' && appended.independentEvidence < 2) {
      throw new UmcmError('OPERATION_CONFLICT', '归纳落库后独立证据不足两条，整批回滚');
    }
    // HF21-02：pending 继续落库与新建共用初始时间状态判定。
    const initialState = deriveInitialFactState({
      claim, evidence: op.action === 'consolidate' ? 'supported' : 'explicit',
      validFromMs: op.validFromMs ?? null,
      validToMs: op.validToMs ?? null, nowMs: now,
      historicalRowStatus: 'expired',
    });
    const state = versionState(db, pending.id, pending.revision);
    db.run(
      `UPDATE memories SET status=?, auto_recall=?, authority='inferred',
         evidence=?, keywords_json=?, updated_ms=? WHERE id=?`,
      initialState.rowStatus,
      initialState.rowStatus === 'active' ? 1 : 0,
      op.action === 'consolidate' ? 'supported' : pending.evidence,
      JSON.stringify(op.keywords ?? JSON.parse(pending.keywords_json)),
      now, pending.id,
    );
    const noteParts = [state?.note ?? '',
      'pending_resolved:coexist',
      `decision_target:${target.id}#${target.revision}`,
      `decision_result:${pending.id}#${pending.revision}`,
      `decided_ms:${now}`, 'resolved_by:memory_manage',
    ].filter((x) => x.length > 0).join(';');
    writeVersionState(db, {
      memoryId: pending.id, revision: pending.revision,
      factFromMs: state?.factFromMs ?? op.validFromMs ?? null,
      factFromCertainty: state?.factFromCertainty ?? (op.validFromMs == null ? 'unknown' : 'coarse'),
      factToMs: state?.factToMs ?? op.validToMs ?? null,
      factToCertainty: state?.factToCertainty ?? (op.validToMs == null ? 'unknown' : 'coarse'),
      timeSource: state?.timeSource ?? 'collaborative_provided',
      timePrecision: state?.timePrecision ?? null,
      factStatus: initialState.factStatus,
      recordedMs: state?.recordedMs ?? now, recognizedUntilMs: null,
      changeKind: 'conflict_resolution',
      evidenceEventId: state?.evidenceEventId ?? op.evidenceRefs[0]?.eventId ?? null,
      note: noteWithFactClaim(noteParts, claim), nowMs: now,
    });
    syncCurrentProjection(db, pending.id, pending.revision);
    reindexMemory(db, pending.id);
    resolvePendingConflicts(db, pending.id,
      { memoryId: pending.id, revision: pending.revision }, 'kept_left', now,
      recorded ?? { memoryId: target.id, revision: target.revision }, COLLAB_RESOLVER);
    changes.changedIds.add(pending.id);
    return {
      ...base, outcome: 'applied', memoryId: pending.id, revision: pending.revision,
      state: initialState.rowStatus,
      reason: 'pending_candidate_continued_coexist',
      code: 'pending_candidate_continued', nextStep: 'none', retryable: false,
      relatedMemoryId: target.id, relatedRevision: target.revision,
      relation: 'coexist', independentEvidence: appended.independentEvidence,
    };
  }
  const row = getMemory(db, top.relatedMemoryId) as MemoryRow;
  if (top.kind === 'same_fact' && top.provenance !== 'lexical' && !summary.ambiguousTarget) {
    const pendingSources = db.all<{ event_id: number; role: string }>(
      'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id ASC',
      pending.id, pending.revision,
    ).map((s) => ({ eventId: s.event_id, role: s.role as MemorySourceRef['role'], quote: '' }));
    const appended = appendEvidenceToVersion(db, {
      memoryId: row.id, revision: row.revision,
      sources: [...pendingSources, ...sourcesOf(op)], nowMs: now,
    });
    if (appended.changed) changes.changedIds.add(row.id);
    closeResolvedPending(db, pending, now, {
      resolution: 'same_fact',
      targetRef: recorded ?? { memoryId: row.id, revision: row.revision },
      resultRef: { memoryId: row.id, revision: row.revision },
      resolutionKind: 'kept_left', changes,
    });
    return {
      ...base, outcome: 'noop', memoryId: row.id, revision: row.revision, state: row.status,
      reason: appended.changed ? 'already_active_same_fact_evidence_appended' : 'already_active_same_fact',
      code: 'already_active_same_fact', nextStep: 'use_existing', retryable: false,
      relatedMemoryId: row.id, relatedRevision: row.revision, relation: relationEcho(top),
      independentEvidence: appended.independentEvidence,
    };
  }
  if ((top.kind === 'correction' || top.kind === 'change') && op.action === 'create'
    && row.authority !== 'user_confirmed' && !summary.ambiguousTarget) {
    const correct = top.kind === 'correction';
    const revised = reviseExisting(db, store, op, now, row, correct, changes);
    closeResolvedPending(db, pending, now, {
      resolution: correct ? 'correction' : 'change',
      targetRef: recorded ?? { memoryId: row.id, revision: row.revision },
      resultRef: { memoryId: row.id, revision: revised.nextRevision },
      resolutionKind: 'new_version', changes,
    });
    return {
      ...base, outcome: 'applied', memoryId: row.id, revision: revised.nextRevision, state: revised.state,
      reason: correct ? 'create_redirected_to_correct_existing' : 'create_redirected_to_supersede_existing',
      code: correct ? 'redirected_to_correct' : 'redirected_to_supersede',
      nextStep: 'none', retryable: false,
      relatedMemoryId: row.id, relatedRevision: row.revision, relation: relationEcho(top),
      independentEvidence: revised.independentEvidence,
    };
  }
  // 仍疑点/冲突/多目标含糊：候选保留 review，不新增平行候选。
  const protectedTarget = row.authority === 'user_confirmed';
  return {
    ...reviewReceipt(pending,
      protectedTarget ? 'user_confirmed_protected' : 'fact_relation_pending_confirmation',
      protectedTarget && !top.code.startsWith('fact_claim_') ? 'user_confirmed_protected' : top.code,
      summary.ambiguousTarget || protectedTarget ? 'user_decision' : top.nextStep,
      { memoryId: row.id, revision: row.revision }),
    relation: relationEcho(top),
  };
}

function applyOperationInner(
  db: DbAdapter, store: Store, op: CollaborativeOperation, now: number,
  changes: CollaborativeChanges = { changedIds: new Set() },
): CollaborativeResult {
  const base = { opId: op.opId, action: op.action };
  if (op.scope === 'conversation') {
    const canonical = canonicalConversationScopeId(op.scopeId);
    if (canonical === null) throw invalid('scopeId 必须是对话身份 ["sourceId","conversationId"]');
    op = { ...op, scopeId: canonical };
  }
  if (op.action !== 'retire') {
    const deferred = evidenceGate(db, store, op);
    if (deferred !== null) return { ...base, outcome: 'deferred', reason: deferred };
  }
  // R04 复用正式作用域+证据归属核对（含逐事件 project/conversation 归属）。
  assertMemoryScopeOwnership(db, op.scope, op.scopeId,
    op.action === 'retire' ? [] : op.evidenceRefs.map((r) => r.eventId));

  if (op.action === 'create' || op.action === 'consolidate') {
    const subjectKey = normalizeSubjectKey(op.subjectKey as string);
    // HF4 二阶段接续：精确候选+声明回到统一裁决（无声明/无精确候选走原路径）。
    const continued = continuePendingCandidate(db, store, op, now, subjectKey, changes);
    if (continued !== null) return continued;
    const dup = db.all<MemoryRow>(
      "SELECT * FROM memories WHERE scope=? AND scope_id=? AND subject_key=? AND status='active'",
      op.scope, op.scopeId, subjectKey,
    ).find((row) => memorySuppressionReason(db, store, row) === null);
    if (dup !== undefined) {
      // R08 与正式候选路径共用实体/事实裁决（assessAgainst 同口径）：
      // 文本相同不等于事实相同；同名歧义/不同实体/区间阻断不得直接追加。
      const assessment = assessFactPairWithEntities(db,
        { text: dup.text, subjectKey: dup.subject_key, scope: dup.scope, scopeId: dup.scope_id, validFromMs: dup.valid_from_ms, validToMs: dup.valid_to_ms },
        {
          text: op.text as string, subjectKey, scope: op.scope, scopeId: op.scopeId,
          validFromMs: op.validFromMs ?? null, validToMs: op.validToMs ?? null,
          correction: op.evidenceRefs.some((r) => r.role === 'correction'),
          sourceRole: op.evidenceRefs.some((r) => r.role === 'correction') ? 'correction' : 'direct',
          status: 'confirmed',
        });
      const identicalText = normalizeText(dup.text) === normalizeText(op.text as string)
        && !assessment.blockers.includes('disjoint-fact-interval')
        && !assessment.blockers.includes('entity-different')
        && !assessment.blockers.includes('entity-ambiguous');
      if (assessment.autoMergeAllowed || identicalText) {
        const appended = appendEvidenceToVersion(db, {
          memoryId: dup.id, revision: dup.revision, sources: sourcesOf(op), nowMs: now,
        });
        // R07 outcome 仍 noop（无新事实对象），但真实追加须推进修订与通知。
        const changed = appended.changed; // R11 含证据组/成员真实变化
        if (changed) changes.changedIds.add(dup.id);
        closePendingsResolvedByRevision(db, store, op, now, dup, dup.revision, 'same_fact', changes);
        return {
          ...base, outcome: 'noop', memoryId: dup.id, revision: dup.revision, state: dup.status,
          reason: changed ? 'already_active_same_fact_evidence_appended' : 'already_active_same_fact',
          independentEvidence: appended.independentEvidence,
        };
      }
      if (normalizeText(dup.text) === normalizeText(op.text as string)) {
        return {
          ...base, outcome: 'review', memoryId: dup.id, revision: dup.revision, state: dup.status,
          reason: `fact_relation_pending_confirmation:${assessment.relation}:${assessment.blockers.join(',')}`,
          relatedMemoryId: dup.id, relatedRevision: dup.revision, relation: assessment.relation,
        };
      }
      // RB2-01 同键裁决走共用服务：claim 证明同事实→证据接续；变化/纠正
      // （声明或词面）且目标非 user_confirmed→版本接续，不并列、不丢历史。
      const decision = decideFactRelation(db, dup, candidateOf(op, subjectKey),
        { nowMs: now, sameSubjectKey: true });
      if (decision.kind === 'same_fact' && decision.provenance !== 'lexical') {
        const appended = appendEvidenceToVersion(db, {
          memoryId: dup.id, revision: dup.revision, sources: sourcesOf(op), nowMs: now,
        });
        if (appended.changed) changes.changedIds.add(dup.id);
        closePendingsResolvedByRevision(db, store, op, now, dup, dup.revision, 'same_fact', changes);
        return {
          ...base, outcome: 'noop', memoryId: dup.id, revision: dup.revision, state: dup.status,
          reason: appended.changed ? 'already_active_same_fact_evidence_appended' : 'already_active_same_fact',
          code: 'already_active_same_fact', nextStep: 'use_existing', retryable: false,
          relatedMemoryId: dup.id, relatedRevision: dup.revision, relation: relationEcho(decision),
          independentEvidence: appended.independentEvidence,
        };
      }
      if (op.action === 'create' && dup.authority !== 'user_confirmed'
        && (decision.kind === 'correction' || decision.kind === 'change')
        && (decision.provenance !== 'lexical' || assessment.similarity >= 0.35)
        && factValidAt(dup, now)) {
        try {
          const correct = decision.kind === 'correction';
          const revised = reviseExisting(db, store, op, now, dup, correct, changes);
          closePendingsResolvedByRevision(db, store, op, now, dup, revised.nextRevision,
            correct ? 'correction' : 'change', changes);
          return {
            ...base, outcome: 'applied', memoryId: dup.id, revision: revised.nextRevision, state: revised.state,
            reason: correct ? 'create_redirected_to_correct_existing' : 'create_redirected_to_supersede_existing',
            code: correct ? 'redirected_to_correct' : 'redirected_to_supersede',
            nextStep: 'none', retryable: false,
            relatedMemoryId: dup.id, relatedRevision: dup.revision, relation: relationEcho(decision),
            independentEvidence: revised.independentEvidence,
          };
        } catch (err) {
          if (err instanceof UmcmError && /遗忘控制/.test(err.message)) {
            return { ...base, outcome: 'rejected', memoryId: dup.id, revision: dup.revision, reason: 'target_controlled' };
          }
          throw err;
        }
      }
      if (decision.kind === 'coexist') {
        // 声明证明限定/属性并存，但同 subjectKey 受 active 唯一约束：
        // 明确指引换键重提，不静默改键、不并列同键。
        return {
          ...base, outcome: 'review', memoryId: dup.id, revision: dup.revision, state: dup.status,
          reason: 'qualified_coexist_needs_distinct_subject_key',
          relatedMemoryId: dup.id, relatedRevision: dup.revision, relation: relationEcho(decision),
        };
      }
      if (dup.authority === 'user_confirmed') {
        return {
          ...base, outcome: 'review', memoryId: dup.id, revision: dup.revision, state: dup.status,
          reason: 'user_confirmed_protected',
          relatedMemoryId: dup.id, relatedRevision: dup.revision, relation: assessment.relation,
        };
      }
      return {
        ...base, outcome: 'review', memoryId: dup.id, revision: dup.revision, state: dup.status,
        reason: 'same_subject_different_fact_use_correct_or_supersede',
        relatedMemoryId: dup.id, relatedRevision: dup.revision, relation: assessment.relation,
      };
    }
    // R04 不绕过待确认治理：同主题已有 review 行时不得直接激活同事实。
    const pending = db.all<MemoryRow>(
      "SELECT * FROM memories WHERE scope=? AND scope_id=? AND subject_key=? AND status='review'",
      op.scope, op.scopeId, subjectKey,
    ).find((row) => memorySuppressionReason(db, store, row) === null);
    if (pending !== undefined) {
      return {
        ...base, outcome: 'review', memoryId: pending.id, revision: pending.revision, state: pending.status,
        reason: 'pending_review_exists_not_activated',
      };
    }
    try {
      if (op.action === 'consolidate') {
        // R04 supported 语义：至少一条真人 direct/correction，且独立证据 ≥2。
        if (!hasHumanDirectEvidence(sourcesOf(op))) {
          return { ...base, outcome: 'rejected', reason: 'consolidate_needs_human_direct_evidence', independentEvidence: independentCount(db, op) };
        }
        const count = independentCount(db, op);
        if (count < 2) return { ...base, outcome: 'rejected', reason: 'consolidate_needs_two_independent_evidence', independentEvidence: count };
      }
      // RB2-01 跨 subjectKey 治理：共用发现+裁决服务。claim 槽位/related
      // 直达使表达转换、别名、跨 kind 同槽事实可治理；词面仅回退且
      // synonymous 空档不再并列。发现截断且带 claim 时判断不充分→待确认。
      const candidate = candidateOf(op, subjectKey);
      const discovery = discoverFactCandidates(db, candidate, {
        include: (row) => memorySuppressionReason(db, store, row as MemoryRow) === null,
      });
      for (const row of discovery.rows) {
        // HF5：同文 review 只有区间/kind 身份也精确一致才是同一候选；
        // 同文不同有效时间是不同主张，继续统一裁决落独立候选。
        if (row.status === 'review'
          && normalizeText(row.text) === normalizeText(op.text as string)
          && (row.valid_from_ms ?? null) === (op.validFromMs ?? null)
          && (row.valid_to_ms ?? null) === (op.validToMs ?? null)
          && (op.kind === undefined || row.kind === op.kind)) {
          return {
            ...base, outcome: 'review', memoryId: row.id, revision: row.revision, state: row.status,
            reason: 'pending_review_exists_not_activated',
            relatedMemoryId: row.id, relatedRevision: row.revision,
          };
        }
      }
      const summary = decideAgainstCandidates(db, discovery, candidate, { nowMs: now });
      const top = summary.decision;
      if (top === null && (summary.insufficientDiscovery
        || (op.claim !== undefined && summary.targetUnverifiable !== null))) {
        const code = summary.targetUnverifiable === 'missing'
          ? 'fact_claim_target_missing'
          : summary.targetUnverifiable === 'not_active'
            ? 'fact_claim_target_not_active'
            : op.claim !== undefined ? 'fact_claim_insufficient_discovery'
              : 'fact_relation_insufficient_discovery';
        const pendingCand = insertStandalonePending(db, store, op, now, code,
          op.action === 'consolidate' ? 'supported' : 'explicit');
        changes.changedIds.add(pendingCand.id);
        return {
          ...base, outcome: 'review', memoryId: pendingCand.id, revision: 1, state: 'review',
          reason: code, code, nextStep: 'reread', retryable: false,
        };
      }
      if (top !== null && top.kind !== 'historical_or_temporary') {
        const row = getMemory(db, top.relatedMemoryId) as MemoryRow;
        const assessment = top.assessment;
        if (top.kind === 'same_fact' && top.provenance === 'lexical') {
          return {
            ...base, outcome: 'review', memoryId: row.id, revision: row.revision, state: row.status,
            reason: 'same_fact_different_subject_use_existing',
            relatedMemoryId: row.id, relatedRevision: row.revision, relation: relationEcho(top),
          };
        }
        if (top.kind === 'same_fact') {
          // 声明/目标证明同实体同槽同值：去重+证据接续，不新建并列事实。
          const appended = appendEvidenceToVersion(db, {
            memoryId: row.id, revision: row.revision, sources: sourcesOf(op), nowMs: now,
          });
          if (appended.changed) changes.changedIds.add(row.id);
          closePendingsResolvedByRevision(db, store, op, now, row, row.revision, 'same_fact', changes);
          return {
            ...base, outcome: 'noop', memoryId: row.id, revision: row.revision, state: row.status,
            reason: appended.changed ? 'already_active_same_fact_evidence_appended' : 'already_active_same_fact',
            code: 'already_active_same_fact', nextStep: 'use_existing', retryable: false,
            relatedMemoryId: row.id, relatedRevision: row.revision, relation: relationEcho(top),
            independentEvidence: appended.independentEvidence,
          };
        }
        if ((top.kind === 'correction' || top.kind === 'change') && op.action === 'create'
          && row.authority !== 'user_confirmed' && !summary.ambiguousTarget) {
          const correct = top.kind === 'correction';
          const revised = reviseExisting(db, store, op, now, row, correct, changes);
          closePendingsResolvedByRevision(db, store, op, now, row, revised.nextRevision,
            correct ? 'correction' : 'change', changes);
          return {
            ...base, outcome: 'applied', memoryId: row.id, revision: revised.nextRevision, state: revised.state,
            reason: correct ? 'create_redirected_to_correct_existing' : 'create_redirected_to_supersede_existing',
            code: correct ? 'redirected_to_correct' : 'redirected_to_supersede',
            nextStep: 'none', retryable: false,
            relatedMemoryId: row.id, relatedRevision: row.revision, relation: relationEcho(top),
            independentEvidence: revised.independentEvidence,
          };
        }
        // 冲突/不确定/受保护/多目标含糊：落待确认候选（不并列 active、
        // 不静默覆盖），回执 code/nextStep 沿用统一语义；重复提交去重。
        const pendingCand = insertPendingCandidate(db, store, op, now, row, assessment,
          op.action === 'consolidate' ? 'supported' : 'explicit', top);
        changes.changedIds.add(pendingCand.id);
        const protectedTarget = row.authority === 'user_confirmed';
        return {
          ...base, outcome: 'review', memoryId: pendingCand.id, revision: 1, state: 'review',
          reason: protectedTarget
            ? 'user_confirmed_protected'
            : top.code === 'conflicting_active_fact'
              ? 'conflicting_active_fact_pending_confirmation'
              : 'fact_relation_pending_confirmation',
          // fact_claim_* 判断不充分原因更具体，优先于保护回执（先重读再谈裁决）。
          code: protectedTarget && !top.code.startsWith('fact_claim_')
            ? 'user_confirmed_protected' : top.code,
          nextStep: summary.ambiguousTarget
            || (protectedTarget && !top.code.startsWith('fact_claim_'))
            ? 'user_decision' : top.nextStep,
          retryable: false,
          relatedMemoryId: row.id, relatedRevision: row.revision, relation: relationEcho(top),
        };
      }
      if (top !== null && top.kind === 'historical_or_temporary'
        && top.code === 'planned_fact_not_current') {
        const pendingCand = insertStandalonePending(db, store, op, now,
          'planned_fact_not_current', op.action === 'consolidate' ? 'supported' : 'explicit');
        changes.changedIds.add(pendingCand.id);
        return {
          ...base, outcome: 'review', memoryId: pendingCand.id, revision: 1, state: 'review',
          reason: 'planned_fact_not_current',
          code: 'planned_fact_not_current', nextStep: 'user_decision', retryable: false,
          relatedMemoryId: top.relatedMemoryId, relatedRevision: top.relatedRevision,
        };
      }
      // HF21-02 历史/计划事实与显式 create 共用
      // deriveInitialFactState：区间已结束保持 active、由事实
      // 区间管当前资格（既有语义，仍可 correct）；claim
      // historical/明确过去限定 expired/historical/
      // historical_insert 落库不作当前（manage 行状态口径
      // expired 保留，回执不变）；planned/uncertain 单独出现
      // 也不作当前长期事实，落待确认。
      const historicalDeclared = /^[^，。；;]{0,8}(以前|之前|过去|曾经|原来|previously|used to)/i.test((op.text as string).trim())
        && !CURRENT_MARK.test(op.text as string)
        // RB3-01 长句同时谈旧值与新取向（最近/以后/更希望）不是纯历史事实。
        && !/(最近|近来|以后|今后|更希望|更喜欢|recently|in the future)/i.test(op.text as string)
        && op.validToMs == null;
      const initialState = deriveInitialFactState({
        claim: op.claim,
        evidence: op.action === 'consolidate' ? 'supported' : 'explicit',
        validFromMs: op.validFromMs ?? null,
        validToMs: op.validToMs ?? null, nowMs: now,
        historicalDeclared, historicalRowStatus: 'expired',
      });
      const historical = initialState.classification === 'historical'
        || initialState.classification === 'ended_interval';
      if (initialState.classification === 'pending') {
        const pendingCand = insertStandalonePending(db, store, op, now,
          'planned_fact_not_current', op.action === 'consolidate' ? 'supported' : 'explicit');
        changes.changedIds.add(pendingCand.id);
        return {
          ...base, outcome: 'review', memoryId: pendingCand.id, revision: 1, state: 'review',
          reason: 'planned_fact_not_current',
          code: 'planned_fact_not_current', nextStep: 'user_decision', retryable: false,
        };
      }
      const historicalOpts = {
        status: initialState.rowStatus,
        factStatus: initialState.factStatus as 'asserted' | 'historical' | 'pending_confirmation',
        changeKind: initialState.changeKind as 'initial' | 'historical_insert',
      };
      if (op.action === 'consolidate') {
        const created = insertMemory(db, store, op, now, {
          evidence: 'supported', authority: 'inferred', note: 'collaborative_consolidate',
          ...historicalOpts,
        });
        if (created.independentEvidence < 2) {
          throw new UmcmError('OPERATION_CONFLICT', '归纳落库后独立证据不足两条，整批回滚');
        }
        for (const ref of op.evidenceRefs) {
          addProvenanceEdge(db, {
            fromKind: 'memory_version', fromId: `${created.id}#1`, toKind: 'event', toId: String(ref.eventId),
            relation: 'wasDerivedFrom', certainty: 'confirmed', eventId: ref.eventId, nowMs: now, note: 'collaborative_consolidate',
          });
        }
        changes.changedIds.add(created.id);
        return {
          ...base, outcome: 'applied', memoryId: created.id, revision: 1,
          state: initialState.rowStatus,
          ...(historical ? { reason: 'historical_fact_recorded', code: 'historical_fact_recorded', nextStep: 'none' as const, retryable: false } : {}),
          independentEvidence: created.independentEvidence,
        };
      }
      const created = insertMemory(db, store, op, now, {
        evidence: 'explicit', authority: 'inferred', note: 'collaborative_create',
        ...historicalOpts,
      });
      changes.changedIds.add(created.id);
      return {
        ...base, outcome: 'applied', memoryId: created.id, revision: 1,
        state: initialState.rowStatus,
        ...(historical ? { reason: 'historical_fact_recorded', code: 'historical_fact_recorded', nextStep: 'none' as const, retryable: false } : {}),
        independentEvidence: created.independentEvidence,
      };
    } catch (err) {
      // 遗忘控制命中逐项 rejected（与目标操作对齐），不整批硬失败。
      if (err instanceof UmcmError && /遗忘控制/.test(err.message)) {
        return { ...base, outcome: 'rejected', reason: 'target_controlled' };
      }
      throw err;
    }
  }

  const target = targetOf(db, op);
  if (memorySuppressionReason(db, store, target) !== null) {
    return { ...base, outcome: 'rejected', memoryId: target.id, revision: target.revision, reason: 'target_controlled' };
  }
  // R04 模型协作路径不覆盖所有者确认权威（与正式候选护栏一致）。
  if (target.authority === 'user_confirmed') {
    return {
      ...base, outcome: 'rejected', memoryId: target.id, revision: target.revision, state: target.status,
      reason: 'user_confirmed_protected',
      relatedMemoryId: target.id, relatedRevision: target.revision,
    };
  }
  if (op.subjectKey !== undefined && normalizeSubjectKey(op.subjectKey) !== target.subject_key) {
    return {
      ...base, outcome: 'rejected', memoryId: target.id, revision: target.revision, state: target.status,
      reason: 'subject_key_mismatch',
    };
  }
  if (op.claim?.relatedMemoryId !== undefined && op.claim.relatedMemoryId !== target.id) {
    return {
      ...base, outcome: 'rejected', memoryId: target.id, revision: target.revision, state: target.status,
      reason: 'fact_claim_target_mismatch',
      relatedMemoryId: target.id, relatedRevision: target.revision,
    };
  }

  if (op.action === 'correct' || op.action === 'supersede') {
    if (target.status !== 'active') return { ...base, outcome: 'rejected', memoryId: target.id, revision: target.revision, state: target.status, reason: 'target_not_active' };
    try {
      const revised = reviseExisting(db, store, op, now, target, op.action === 'correct', changes);
      // HF4：成功修订同步关闭已被解决的精确协作候选（不连带其他疑点）。
      closePendingsResolvedByRevision(db, store, op, now, target, revised.nextRevision,
        op.action === 'correct' ? 'correction' : 'change', changes);
      return { ...base, outcome: 'applied', memoryId: target.id, revision: revised.nextRevision, state: revised.state, independentEvidence: revised.independentEvidence };
    } catch (err) {
      if (err instanceof UmcmError && /遗忘控制/.test(err.message)) {
        return { ...base, outcome: 'rejected', memoryId: target.id, revision: target.revision, reason: 'target_controlled' };
      }
      throw err;
    }
  }

  if (op.action === 'attach_evidence') {
    if (target.status !== 'active') {
      return { ...base, outcome: 'rejected', memoryId: target.id, revision: target.revision, state: target.status, reason: 'cannot_revive_inactive_memory' };
    }
    const attachControl = checkWriteControls(db, store,
      { scope: op.scope, scopeId: op.scopeId, subjectKey: target.subject_key }, sourcesOf(op), 'auto');
    if (!attachControl.allowed) {
      return { ...base, outcome: 'rejected', memoryId: target.id, revision: target.revision, reason: 'target_controlled' };
    }
    const appended = appendEvidenceToVersion(db, { memoryId: target.id, revision: target.revision, sources: sourcesOf(op), nowMs: now });
    const changed = appended.changed; // R11 含证据组/成员真实变化
    if (changed) changes.changedIds.add(target.id);
    return {
      ...base, outcome: changed ? 'applied' : 'noop', memoryId: target.id, revision: target.revision,
      state: target.status, independentEvidence: appended.independentEvidence,
      ...(changed
        ? (appended.addedEventIds.length === 0 && appended.upgradedEventIds.length === 0
          ? { reason: 'evidence_group_changed' } : {})
        : { reason: 'evidence_already_attached' }),
    };
  }

  // retire：停当前使用，保留版本/证据/历史（historical，历史时点仍可见）；不建遗忘控制、不删行。
  if (target.status !== 'active') {
    return { ...base, outcome: 'noop', memoryId: target.id, revision: target.revision, state: target.status, reason: 'already_inactive' };
  }
  db.run("UPDATE memories SET status='expired', auto_recall=0, updated_ms=? WHERE id=?", now, target.id);
  const st = versionState(db, target.id, target.revision);
  if (st !== undefined) {
    writeVersionState(db, {
      memoryId: target.id, revision: target.revision,
      factFromMs: st.factFromMs, factFromCertainty: st.factFromCertainty,
      factToMs: st.factToMs, factToCertainty: st.factToCertainty,
      timeSource: st.timeSource, timePrecision: st.timePrecision,
      factStatus: 'historical', recordedMs: st.recordedMs, recognizedUntilMs: now,
      changeKind: 'expire', evidenceEventId: st.evidenceEventId, note: 'collaborative_retire', nowMs: now,
    });
    syncCurrentProjection(db, target.id, target.revision);
  }
  reindexMemory(db, target.id);
  changes.changedIds.add(target.id);
  return { ...base, outcome: 'applied', memoryId: target.id, revision: target.revision, state: 'expired' };
}

function applyOperation(
  db: DbAdapter, store: Store, op: CollaborativeOperation, now: number,
  changes: CollaborativeChanges = { changedIds: new Set() },
): CollaborativeResult {
  return guidanceFor(applyOperationInner(db, store, op, now, changes));
}

/**
 * HF10-01 linked_current 有效能力（实现支持 ≠ 本次凭据可用）：
 * 协作关闭=disabled；owner 或服务端已核验的合法 adapterSourceId 绑定
 * =ready；未绑定/空白/非法绑定=binding_required。只回短状态，不泄露
 * token、绑定 sourceId 或任何项目对象。ready 不是任意目标可访问声明，
 * 目标/scope/revision/控制仍逐请求经 authorizeLinkedTarget 核验。
 */
export type LinkedTargetEvidenceReadiness = {
  ready: boolean;
  reason: 'ready' | 'binding_required' | 'disabled';
};
export function linkedTargetEvidenceReadiness(
  policy: CollaborativePolicy,
  caller: { isOwner?: boolean; adapterSourceId?: unknown },
): LinkedTargetEvidenceReadiness {
  if (policy.enabled !== true) return { ready: false, reason: 'disabled' };
  if (caller.isOwner === true || isValidSourceBindingId(caller.adapterSourceId)) {
    return { ready: true, reason: 'ready' };
  }
  return { ready: false, reason: 'binding_required' };
}

/**
 * HF14-01 scopedGovernanceV1 有效能力：Core 已统一治理门禁且本次
 * 调用者可被核验（owner 或合法 sourceBindings 绑定）才 ready；
 * 未绑定=binding_required。ready 不是任意目标可访问声明，目标
 * scope 仍逐请求按 caller 真实绑定核验。旧 Core 缺字段=不支持，
 * 新 Adapter 对非 global 治理写保守关闭、不退 legacy 绕过。
 */
export type ScopedGovernanceReadiness = {
  ready: boolean;
  reason: 'ready' | 'binding_required';
};
export function scopedGovernanceReadiness(
  caller: { isOwner?: boolean; adapterSourceId?: unknown },
): ScopedGovernanceReadiness {
  return caller.isOwner === true || isValidSourceBindingId(caller.adapterSourceId)
    ? { ready: true, reason: 'ready' }
    : { ready: false, reason: 'binding_required' };
}

export function collaborativeCapabilities(
  policy: CollaborativePolicy,
  observation: ObservationPolicy = DEFAULT_OBSERVATION_POLICY,
  // HF10-01：HTTP 层按本次认证调用者传入有效 readiness；未传（内部
  // 实现声明口径）时按协作开关给出一致的 bool/readiness，不自相矛盾。
  linkedReadiness?: LinkedTargetEvidenceReadiness,
  // HF14-01：HTTP 按本次认证调用者传入；未传时不冒充 ready。
  scopedReadiness?: ScopedGovernanceReadiness,
): Record<string, unknown> {
  const linked = linkedReadiness ?? (policy.enabled === true
    ? { ready: true, reason: 'ready' as const }
    : { ready: false, reason: 'disabled' as const });
  const scoped = scopedReadiness ?? { ready: false, reason: 'binding_required' as const };
  return {
    protocolVersion: COLLABORATIVE_PROTOCOL_VERSION,
    tool: 'memory.manage',
    enabled: policy.enabled,
    scopes: policy.scopes,
    operations: policy.operations,
    maxOperations: 20,
    outcomes: ['applied', 'noop', 'rejected', 'review', 'deferred'],
    // RB01/RB02：逐项结果含 code/nextStep/retryable 与 relatedMemoryId 定位。
    resultGuidanceVersion: 1,
    nextSteps: ['none', 'use_existing', 'correct_or_supersede_target', 'user_decision', 'terminal', 'reread', 'retry_after_ingest'],
    crossSubjectConflictGate: true,
    // HF9-01 跨来源目标取证；HF10-01 起为本次调用者有效能力：未绑定
    // adapter/协作关闭时 false，旧 HF9 Adapter 升级 Core 即自动走旧路径。
    // 旧 Core 缺该字段 = 不支持，Adapter 不得按版本猜。
    linkedTargetEvidenceV1: linked.ready,
    // HF10-01 内部协商 readiness，与上行 bool 恒一致（ready ⇔ true）。
    linkedTargetEvidenceReadyV1: linked.ready,
    linkedTargetEvidenceReasonV1: linked.reason,
    // HF9-03 相关治理发现：旧 Core 缺该字段 = 不支持，Adapter 不得按版本猜；
    // 仅 observation 与协作均开启时为 true（recallEnabled 不影响前台维护）。
    relatedMaintenanceV1: policy.enabled === true && observation.enabled === true,
    // HF10-02 内部协商：Core 接受 search 内部 callerContext 并按当前
    // 调用者 scope 授权治理提示；旧 Core 缺字段 = 不支持，Adapter 不得
    // 发 callerContext，也不得把旧版非 global 治理 meta 当已获准信息。
    relatedMaintenanceCallerV1: policy.enabled === true && observation.enabled === true,
    // HF14-01 统一治理 scope 门禁有效能力（见 scopedGovernanceReadiness）。
    scopedGovernanceV1: scoped.ready,
    scopedGovernanceReasonV1: scoped.reason,
    // HF14-05 证据分页真实绑定：viewId 全链校验 + evidenceScope=linked_only
    // 目标精确视图。旧 Core 缺字段 = 不支持，Adapter 不得发新字段冒充绑定，
    // 只能明确 unbound_legacy 只读回退。
    evidenceViewPagingV1: true,
    evidenceLinkedOnlyV1: true,
    // RB2-01 可选语义声明合同（老客户端不带 claim 走既有路径）。
    factClaimVersion: 1,
    factClaim: {
      field: 'claim',
      required: ['aspectKey', 'objectKey', 'stance'],
      optional: ['entityKey', 'qualifierKey', 'temporal', 'relation', 'relatedMemoryId', 'relatedRevision'],
      stances: ['affirm', 'negate', 'uncertain'],
      temporals: ['current', 'historical', 'temporary', 'planned', 'uncertain'],
      relations: ['same_fact', 'coexist', 'change', 'correction'],
    },
    observation: {
      protocolVersion: 2, enabled: observation.enabled, recallEnabled: observation.recallEnabled,
      operations: ['candidates', 'submit', 'maintenance', 'detail'],
      // RB2-02 前台维护模式正式声明（Adapter 能力协商依据）。
      maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'],
      foregroundMaintenance: true,
      // HF14-05 foreground 分页快照在 Core 全序指纹（覆盖所有页）；旧 Core
      // 缺字段时 Adapter 只能标 unbound，不得用首页哈希冒充全序快照。
      foregroundSnapshotV1: true,
      relatedMaintenance: observation.enabled === true && policy.enabled === true,
      // R27/R29 structured semantic declaration contract.
      semanticDeclarationVersion: 2, structuredClaim: true,
      requiredAspectsPersistent: true,
    },
  };
}

export function applyCollaborativeBatch(
  db: DbAdapter, store: Store, batch: CollaborativeBatch, policy: CollaborativePolicy,
  ctx: {
    nowMs?: number; onCommitted?: (memoryIds: string[]) => void;
    /** HF14-01 HTTP 恒传入；未传且 batch 带 callerContext 时按未核验 adapter 处理。 */
    governance?: GovernanceContext;
  } = {},
): CollaborativeBatchResult {
  if (!policy.enabled) throw new UmcmError('UNAUTHORIZED', '协作式记忆管理未由所有者开启');
  for (const op of batch.operations) {
    if (!policy.scopes.includes(op.scope)) throw new UmcmError('UNAUTHORIZED', `作用域 ${op.scope} 不在所有者允许范围`);
    if (!policy.operations.includes(op.action)) throw new UmcmError('UNAUTHORIZED', `操作 ${op.action} 不在所有者允许范围`);
  }
  const allRefs = batch.operations.flatMap((op) => op.evidenceRefs);
  assertEvidenceEpoch(store, batch.restoreEpoch, allRefs);
  const now = ctx.nowMs ?? Date.now();
  // restoreEpoch 是执行前置条件而非请求内容：不入幂等哈希，恢复后以新代次
  // 重放同一批次仍识别为同一请求（与 applyMemoryUpdate 口径一致）。
  // 兼容 Hotfix2 及以前含 epoch 的旧哈希：任一匹配即视为同一请求。
  // HF14-01 callerContext 是授权上下文而非业务内容：不入幂等哈希，
  // 带/不带 caller 的同一业务批次重放同一回执，读回时重新授权。
  const hash = requestHash({ ...batch, restoreEpoch: undefined, callerContext: undefined });
  const legacyHash = requestHash({ ...batch, callerContext: undefined });
  const governance: GovernanceContext | undefined = ctx.governance
    ?? (batch.callerContext !== undefined
      ? {
        principal: 'adapter',
        caller: { ...batch.callerContext, trusted: false },
        allowedScopes: policy.scopes,
      }
      : undefined);
  const changes: CollaborativeChanges = { changedIds: new Set() };
  const result = db.transaction((): CollaborativeBatchResult => {
    // HF14-01 治理门禁在写事务内、幂等回执读回与任何副作用之前：
    // 全部 op 的声明 scope、既有 target 与 claim related 目标逐一核验，
    // 跨 scope 批次整单拒绝，无部分副作用/凭证/revision。
    const govAccess = resolveGovernanceAccess(db, governance);
    for (const op of batch.operations) {
      assertGovernScope(govAccess, op.scope, op.scopeId, '协作治理写入');
      if (op.targetId !== undefined) {
        const target = getMemory(db, op.targetId);
        if (target !== undefined) {
          assertGovernScope(govAccess, target.scope, target.scope_id, '协作治理写入');
        }
      }
      if (op.claim?.relatedMemoryId !== undefined) {
        const related = getMemory(db, op.claim.relatedMemoryId);
        if (related !== undefined) {
          assertGovernScope(govAccess, related.scope, related.scope_id, '协作治理写入');
        }
      }
    }
    const existing = db.get<{ request_sha256: string; receipt_json: string; action: string }>(
      'SELECT request_sha256, receipt_json, action FROM mutations WHERE source_id=? AND operation_id=?',
      batch.sourceId, batch.batchId,
    );
    if (existing !== undefined) {
      if (existing.request_sha256 !== hash && existing.request_sha256 !== legacyHash) {
        // R12：既不匹配新内容哈希、也不匹配以当前代次计算的旧格式哈希时，
        // 无法区分「恢复前旧格式回执的同一内容」与「已确认的不同内容」，
        // 不得断言内容不同；拒绝重放/重跑，提示只读查询原回执。
        throw new UmcmError('OPERATION_CONFLICT',
          '无法确认与历史回执为同一业务内容（可能为备份恢复前的旧格式回执，或同一 batchId 的不同内容）；已拒绝重放与重新执行，请通过只读回执查询取得原结果',
          'historical_receipt_identity_unverifiable');
      }
      const stored = decodeBatchReceipt(existing.receipt_json);
      if (stored !== null && existing.request_sha256 === legacyHash && existing.request_sha256 !== hash) {
        // R12 规范化：旧格式哈希已按现行规则在当前代次成功验证为同一业务内容，
        // 同事务将幂等身份规范化为不含 restoreEpoch 的内容哈希，使后续备份
        // 恢复（新代次）仍可重放。仅改 mutations.request_sha256 一列，
        // 保留回执/sourceId/batchId/关联对象/审计，不重跑操作、不改业务事实；
        // 事务失败整体回滚，无部分更新。
        db.run('UPDATE mutations SET request_sha256=? WHERE source_id=? AND operation_id=? AND request_sha256=?',
          hash, batch.sourceId, batch.batchId, existing.request_sha256);
      }
      if (stored === null) throw new UmcmError('OPERATION_CONFLICT', '幂等记录无法定位批量结果，拒绝重放');
      // HF14-01 回执读回授权：已提交结果不得借重放泄漏异 scope 对象。
      for (const item of stored.items) {
        if (item.objectId === undefined) continue;
        const obj = getMemory(db, item.objectId);
        if (obj !== undefined) assertGovernScope(govAccess, obj.scope, obj.scope_id, '协作回执读回');
      }
      // 重放按当前资格重新投影，不复活已失效/受控对象。
      const results: CollaborativeResult[] = stored.items.map((item) => {
        const r: CollaborativeResult = {
          opId: item.opId, action: item.action, outcome: item.outcome as CollaborativeOutcome,
          ...(item.code !== undefined ? { code: item.code } : {}),
          ...(item.nextStep !== undefined ? { nextStep: item.nextStep as CollaborativeNextStep } : {}),
        };
        if (item.objectId !== undefined) {
          r.memoryId = item.objectId;
          const current = getMemory(db, item.objectId);
          if (current === undefined) { r.state = 'deleted'; }
          else if (memorySuppressionReason(db, store, current) !== null) { r.revision = current.revision; r.state = 'unavailable'; }
          else { r.revision = current.revision; r.state = memoryEligible(current, 'model_query', now) && observationCurrentEligible(db, store, current, now) ? current.status : 'unavailable'; }
        }
        return r;
      });
      return batchResult(batch.batchId, true, true, results.map(guidanceFor));
    }
    const results = batch.operations.map((op) => applyOperation(db, store, op, now, changes));
    // M4.2 F03：协作写同事务传播归纳失效（读时复算为最终防线）。
    if (changes.changedIds.size > 0) {
      for (const id of propagateObservationChange(db, store, {
        memoryIds: [...changes.changedIds], reason: 'source_changed', nowMs: now,
      })) changes.changedIds.add(id);
    }
    const hasDeferred = results.some((r) => r.outcome === 'deferred');
    if (hasDeferred) {
      // 任一 deferred：整批不提交（避免部分生效后重提重复），不占幂等键。
      throw new DeferredBatch(results);
    }
    const items: BatchReceiptItem[] = results.map((r) => ({
      opId: r.opId, action: r.action, outcome: r.outcome,
      ...(r.memoryId !== undefined ? { objectId: r.memoryId } : {}),
      ...(r.revision !== undefined ? { revision: r.revision } : {}),
      ...(r.state !== undefined ? { state: r.state } : {}),
      ...(r.code !== undefined ? { code: r.code } : {}),
      ...(r.nextStep !== undefined ? { nextStep: r.nextStep } : {}),
    }));
    db.run(
      'INSERT INTO mutations(source_id,operation_id,action,request_sha256,receipt_json,created_ms) VALUES(?,?,?,?,?,?)',
      batch.sourceId, batch.batchId, 'memory.manage', hash, encodeBatchReceipt(items), now,
    );
    // R07 与 commitCandidates 的 changed 语义一致：真实变化才推进全局修订。
    if (changes.changedIds.size > 0) store.bumpMemoryRevision();
    return batchResult(batch.batchId, true, false, results);
  });
  // 提交后通知（FTS 已在事务内同步；Embedding 增量由调用方在提交后触发）。
  if (!result.replayed && result.committed && ctx.onCommitted !== undefined && changes.changedIds.size > 0) {
    ctx.onCommitted([...changes.changedIds]);
  }
  return result;
}

class DeferredBatch extends Error {
  readonly results: CollaborativeResult[];
  constructor(results: CollaborativeResult[]) { super('deferred'); this.results = results; }
}

/**
 * deferred 包装：事务回滚后以 committed=false 返回与最终状态一致的逐项结果（不占幂等键）。
 * R01：真实待摄入项保留 deferred 原因；其余项统一 deferred/batch_deferred_not_committed，
 * 剥离事务中间定位（memoryId/revision/state/independentEvidence），不展示回滚对象为已写入。
 */
export function applyCollaborativeBatchSafe(
  db: DbAdapter, store: Store, batch: CollaborativeBatch, policy: CollaborativePolicy,
  ctx: {
    nowMs?: number; onCommitted?: (memoryIds: string[]) => void;
    governance?: GovernanceContext;
  } = {},
): CollaborativeBatchResult {
  try {
    return applyCollaborativeBatch(db, store, batch, policy, ctx);
  } catch (err) {
    if (err instanceof DeferredBatch) {
      const results: CollaborativeResult[] = err.results.map((r) => (r.outcome === 'deferred'
        ? { opId: r.opId, action: r.action, outcome: 'deferred', reason: r.reason ?? 'evidence_not_ingested' }
        : { opId: r.opId, action: r.action, outcome: 'deferred', reason: 'batch_deferred_not_committed' }));
      return batchResult(batch.batchId, false, false, results.map(guidanceFor));
    }
    throw err;
  }
}

/**
 * R02 只读回执续页：复用 mutations v3 回执定位，不新建账本、不重新执行操作。
 * 逐项按当前资格重新投影（与重放一致）；未提交（deferred）批次无回执 → NOT_FOUND。
 */
export function collaborativeReceiptPage(
  db: DbAdapter, store: Store,
  input: {
    batchId: string; sourceId: string; offset?: number; limit?: number;
    /** HF14-01 HTTP 恒传入；回执对象 scope 逐一授权后才投影。 */
    governance?: GovernanceContext;
  },
  policy: CollaborativePolicy, nowMs = Date.now(),
): CollaborativeBatchResult {
  if (!policy.enabled) throw new UmcmError('UNAUTHORIZED', '协作式记忆管理未由所有者开启');
  const offset = Math.max(input.offset ?? 0, 0);
  const limit = Math.min(Math.max(input.limit ?? 20, 1), 20);
  const existing = db.get<{ receipt_json: string }>(
    "SELECT receipt_json FROM mutations WHERE source_id=? AND operation_id=? AND action='memory.manage'",
    input.sourceId, input.batchId,
  );
  if (existing === undefined) throw new UmcmError('NOT_FOUND', '批次回执不存在（未提交或已暂缓的批次没有回执）');
  const stored = decodeBatchReceipt(existing.receipt_json);
  if (stored === null) throw new UmcmError('OPERATION_CONFLICT', '幂等记录无法定位批量结果');
  // HF14-01 receipt 授权：任一回执对象属未绑定/异项目 scope 整单拒绝，
  // 不以已提交结果泄漏身份/revision/state（已删除对象无 scope 数据可泄）。
  const govAccess = resolveGovernanceAccess(db, input.governance);
  for (const item of stored.items) {
    if (item.objectId === undefined) continue;
    const obj = getMemory(db, item.objectId);
    if (obj !== undefined) assertGovernScope(govAccess, obj.scope, obj.scope_id, '协作回执读回');
  }
  const all: CollaborativeResult[] = stored.items.map((item) => {
    const r: CollaborativeResult = {
      opId: item.opId, action: item.action, outcome: item.outcome as CollaborativeOutcome,
      ...(item.code !== undefined ? { code: item.code } : {}),
      ...(item.nextStep !== undefined ? { nextStep: item.nextStep as CollaborativeNextStep } : {}),
    };
    if (item.objectId !== undefined) {
      r.memoryId = item.objectId;
      const current = getMemory(db, item.objectId);
      if (current === undefined) { r.state = 'deleted'; }
      else if (memorySuppressionReason(db, store, current) !== null) { r.revision = current.revision; r.state = 'unavailable'; }
      else { r.revision = current.revision; r.state = memoryEligible(current, 'model_query', nowMs) && observationCurrentEligible(db, store, current, nowMs) ? current.status : 'unavailable'; }
    }
    return r;
  });
  return batchResult(input.batchId, true, true, all.map(guidanceFor), offset, limit);
}

/* ------------------------------ 证据视图与详情 ------------------------------ */

export type EvidenceViewItem = {
  eventId: number;
  sourceId: string;
  conversationId: string;
  eventKey: string;
  actor: string;
  occurredMs: number | null;
  text: string;
  truncated: boolean;
  independent: boolean;
  current: boolean;
  /** HF9-01 仅新模式出现：是否经 memory_sources 精确版本绑定到目标。 */
  linkedToTarget?: boolean;
  /** HF9-01 仅 linked 项出现：绑定的目标精确 revision。 */
  targetRevision?: number;
  /**
   * HF9-01 仅 linked 项出现：memory_sources.role（direct|support|correction）。
   * 与 observation sources[].role（support|contradict|context）是两套枚举，
   * 字段名刻意区分，不得混用；也不自动等于提交时 evidenceRefs.role 的语义选择。
   */
  sourceRole?: string;
};

/** HF9-01 新模式目标覆盖回执（与当前轮覆盖独立）。 */
export type EvidenceTargetReceipt = {
  memoryId: string;
  /** 已授权解析到的当前 revision；不可用时 null（不泄露存在性/版本）。 */
  revision: number | null;
  requestedRevision: number | null;
  status: 'linked_available' | 'no_linked_evidence' | 'stale_revision' | 'unavailable' | 'stale_view';
  /** 合法 linked 精确总数；不可用/stale 时 null（未计数，不冒充 0）。 */
  linkedTotal: number | null;
  linkedReturned: number;
  nextStep: 'use_linked_evidence' | 'continue_pagination' | 'reread_target' | 'gather_independent_evidence_or_stop' | 'restart_pagination';
};

export type EvidenceViewInput = {
  conversationId?: string; sourceId?: string; targetMemoryId?: string; limit?: number; offset?: number;
  /** R03 宿主可信当轮关联（Adapter turnHuman 与 ACK 映射核对后传入）；缺失则不声明当前证据。 */
  currentEventId?: number; restoreEpoch?: string;
  /** HF9-01 新模式开关；省略 = HF8 legacy 逐字段保真。 */
  targetEvidenceMode?: string;
  /** HF9-01 目标精确 revision（刚从 detail/candidate 取得）；省略绑定当前 revision。 */
  targetRevision?: number;
  /** HF9-01 新模式分页视图身份（首读返回，续读原样携带）。 */
  viewId?: string;
  /**
   * HF14-05 证据视图范围：省略/mixed = 既有 local OR linked 语义不变；
   * linked_only = 只返回目标精确 revision 的合格 linked 证据（须
   * targetEvidenceMode=linked_current），不扫本地历史、不回退 mixed。
   */
  evidenceScope?: string;
  /**
   * HF9-01 调用者身份是否经服务端绑定核验（HTTP sourceBindings/owner）。
   * 模型自报 sourceId/projectId/targetId 不是授权；缺失/false 时新模式 fail closed。
   */
  callerTrusted?: boolean;
  /** HF9-01 所有者协作策略允许的 scope（HTTP 注入）；目标 scope 不在内则不可用。 */
  allowedScopes?: readonly string[];
  /**
   * HF14-01 统一治理上下文（HTTP 恒传入）：legacy 目标原文与 linked
   * 同门禁——非 global 目标须 caller 真实绑定该 scope，global 旧
   * 路径保持；无会话枚举原文关闭。未传=服务端内部可信直调。
   */
  governance?: GovernanceContext;
};

export type EvidenceViewResult = {
  items: EvidenceViewItem[]; total: number | null; offset: number; returned: number;
  hasMore: boolean; nextOffset: number | null;
  currentEvidence: EvidenceViewItem | null;
  currentStatus: 'confirmed' | 'unavailable';
  restoreEpoch: string;
  /** HF9-01 仅新模式出现。 */
  target?: EvidenceTargetReceipt;
  /** HF14-05 仅 linked_current 模式出现：本次视图范围（mixed|linked_only）。 */
  evidenceScope?: 'mixed' | 'linked_only';
  /** HF14-05 仅 linked_current 模式出现：本页任一原文被截断（逐项 truncated 仍保留）。 */
  truncated?: boolean;
  resolvedRevision?: number | null;
  viewId?: string;
  viewStatus?: 'current' | 'stale' | 'unbound_legacy';
  staleViewId?: string;
  restart?: { offset: number; viewId: string };
  consistency?: string;
};

/**
 * HF9-01 目标授权：caller（服务端绑定身份）与 origin（原始证据来源）分离。
 * - global 共享记忆可跨 source 引用其精确版本绑定证据；
 * - conversation scope 须 scope_id 精确等于 caller (sourceId,conversationId) pair；
 * - project scope 须 caller 会话在 conversations 表的可信绑定 project_id
 *   精确等于目标 scope_id 且项目 active（模型自报 projectId 不是授权）；
 * - 目标须当前可读可治理：未受抑制、memoryEligible(model_query)（active/
 *   auto_recall/事实区间，非自动召回与显式原件权限不经此旁路放大）、
 *   observation 当前资格（待核验归纳正文/旧版本证据不冒充新支持）；
 * - 任一不满足统一 unavailable，不区分不存在/跨 scope/受控，不泄露计数。
 * 显式 targetRevision 与当前 revision 不一致（已授权前提下）明确 stale，
 * 不偷偷换新版、不用旧证据支持新主张。
 */
function authorizeLinkedTarget(
  db: DbAdapter, store: Store, input: EvidenceViewInput, nowMs: number,
): { state: 'authorized' | 'stale'; row: MemoryRow } | { state: 'unavailable' } {
  if (input.callerTrusted !== true) return { state: 'unavailable' };
  const row = getMemory(db, input.targetMemoryId as string);
  if (row === undefined) return { state: 'unavailable' };
  if (memorySuppressionReason(db, store, row) !== null) return { state: 'unavailable' };
  if (!memoryEligible(row, 'model_query', nowMs)) return { state: 'unavailable' };
  if (!observationCurrentEligible(db, store, row, nowMs)) return { state: 'unavailable' };
  // HF10-02：scope 判定提炼为与 relatedMaintenance 共用的统一 helper
  // （global scopeId='*' / conversation 完整 pair+真实会话记录 /
  // project 当前 pair active 绑定；allowedScopes 策略同口径）。
  // linked 额外保留 callerTrusted 总门：无可信绑定时连 global 目标
  // 也不走新模式（与治理提示的普通 global 口径区分，见 scope-access）。
  const scopeAccess = resolveCallerScopeAccess(db, {
    sourceId: input.sourceId, conversationId: input.conversationId, trusted: true,
  }, input.allowedScopes);
  if (!canReadScope(scopeAccess, row.scope, row.scope_id)) {
    return { state: 'unavailable' };
  }
  if (input.targetRevision !== undefined && input.targetRevision !== row.revision) {
    return { state: 'stale', row };
  }
  return { state: 'authorized', row };
}

/**
 * HF9-01 linked_current 模式（legacy 路径见 collaborativeEvidenceView 原实现，
 * 逐字段不变）：候选 = local(caller source+conversation) OR
 * linked(memory_sources 精确 memoryId+resolvedRevision+eventId)。
 * - linked 支由 memory_sources 去重集合驱动事件主键 JOIN，local 支走
 *   source/conversation 索引，UNION ALL 以完整 (source,conversation) pair
 *   排除重合（同名 conversation 异源不串），参数全绑定，不扫异源全库；
 * - 双方共同走 HF8 资格判定（actor/phase/is_current 粗过滤 +
 *   checkLoadedEventEvidence + 独立性），控制预加载一次，流式批次沿用 HF8，
 *   同一 readSnapshot 内绑定授权/revision/排序/exact total；
 * - rank current(0) > linked(1) > local 其余(2)，tie-break 与 HF8 一致；
 *   currentEvidence 独立于分页，重合只算一次，eventRef 保留 origin。
 * - 分页 viewId 指纹绑定 epoch/记忆与控制代次/caller pair/目标精确版本/
 *   current/候选集合规模；续读 viewId 不一致明确 stale+restart 不拼接旧页；
 *   offset>0 无 viewId 标 unbound_legacy，不伪称一致快照。
 */
function linkedEvidenceView(
  db: DbAdapter, store: Store, input: EvidenceViewInput,
): EvidenceViewResult {
  return db.readSnapshot(() => {
    const nowMs = Date.now();
    // 新模式 epoch 明确核验：携带错代次结构化拒绝（不依赖 currentEventId）。
    if (input.restoreEpoch !== undefined && input.restoreEpoch !== store.restoreEpoch()) {
      throw new UmcmError('EPOCH_MISMATCH',
        '请求携带的恢复代次与当前有效代次不一致；请重新对账后以当前代次重读目标证据。');
    }
    if (input.currentEventId !== undefined) {
      assertEvidenceEpoch(store, input.restoreEpoch, [{ eventId: input.currentEventId }]);
    }
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 20);
    const offset = Math.max(input.offset ?? 0, 0);
    const evidenceScope = input.evidenceScope === 'linked_only' ? 'linked_only' as const : 'mixed' as const;
    const auth = authorizeLinkedTarget(db, store, input, nowMs);
    const resolvedRevision = auth.state === 'unavailable' ? null : auth.row.revision;
    // 视图指纹：任一相关域变化（恢复/记忆/控制代次、目标版本、候选集合）
    // 都使旧 viewId 失效；无关正文不入指纹。
    // HF14-05：指纹含候选 ID 和（等量替换同 count/max 也失效）；linked_only
    // 不把本地历史计入指纹，本地变化不使目标精确视图无谓 stale。
    const cand = db.get<{ local_n: number; local_max: number; local_sum: number; linked_n: number; linked_max: number; linked_sum: number }>(
      `SELECT
         (SELECT COUNT(*) FROM events WHERE source_id=? AND conversation_id=?) AS local_n,
         (SELECT COALESCE(MAX(id),0) FROM events WHERE source_id=? AND conversation_id=?) AS local_max,
         (SELECT COALESCE(SUM(id),0) FROM events WHERE source_id=? AND conversation_id=?) AS local_sum,
         (SELECT COUNT(*) FROM memory_sources WHERE memory_id=? AND revision=?) AS linked_n,
         (SELECT COALESCE(MAX(event_id),0) FROM memory_sources WHERE memory_id=? AND revision=?) AS linked_max,
         (SELECT COALESCE(SUM(event_id),0) FROM memory_sources WHERE memory_id=? AND revision=?) AS linked_sum`,
      input.sourceId as string, input.conversationId as string,
      input.sourceId as string, input.conversationId as string,
      input.sourceId as string, input.conversationId as string,
      input.targetMemoryId as string, resolvedRevision ?? -1,
      input.targetMemoryId as string, resolvedRevision ?? -1,
      input.targetMemoryId as string, resolvedRevision ?? -1,
    );
    const candFingerprint = evidenceScope === 'linked_only'
      ? { linked_n: cand?.linked_n, linked_max: cand?.linked_max, linked_sum: cand?.linked_sum }
      : cand;
    const viewId = `ev1.${createHash('sha256').update(JSON.stringify({
      epoch: store.restoreEpoch(),
      memoryRevision: store.memoryRevision(),
      controlGeneration: currentControlGeneration(db, store),
      caller: [input.sourceId, input.conversationId],
      targetMemoryId: input.targetMemoryId,
      resolvedRevision,
      authState: auth.state,
      currentEventId: input.currentEventId ?? null,
      evidenceScope,
      cand: candFingerprint,
    })).digest('hex')}`;
    const targetBase = {
      memoryId: input.targetMemoryId as string,
      revision: resolvedRevision,
      requestedRevision: input.targetRevision ?? null,
    };
    if (input.viewId !== undefined && input.viewId !== viewId) {
      return {
        items: [], total: null, offset, returned: 0,
        hasMore: true, nextOffset: 0,
        currentEvidence: null, currentStatus: 'unavailable' as const,
        restoreEpoch: store.restoreEpoch(),
        target: {
          ...targetBase, status: 'stale_view' as const,
          linkedTotal: null, linkedReturned: 0, nextStep: 'restart_pagination' as const,
        },
        resolvedRevision, viewId, viewStatus: 'stale' as const,
        evidenceScope, truncated: false,
        staleViewId: input.viewId, restart: { offset: 0, viewId },
        consistency: 'evidence_view_changed_restart_from_beginning',
      };
    }
    const viewStatus = input.viewId !== undefined || offset === 0
      ? 'current' as const : 'unbound_legacy' as const;
    const baseClauses = [
      "e.actor='human'", "e.phase='visible'", 'e.is_current=1',
      "(e.extract_error IS NULL OR e.extract_error NOT LIKE 'forget_control:%')",
      'e.text IS NOT NULL', 'length(e.text)>0',
      '(esc.event_id IS NULL OR esc.independent_of_recall=1)',
    ];
    const baseWhere = baseClauses.join(' AND ');
    const cols = `e.id, e.source_id, e.conversation_id, e.event_key, e.text, e.actor,
        e.phase, e.kind, e.is_current, e.occurred_ms, e.received_ms, e.extract_error,
        e.native_seq, esc.event_id AS esc_event_id,
        esc.independent_of_recall AS esc_independent, esc.certainty AS esc_certainty`;
    const linkedJoin = `LEFT JOIN (SELECT event_id, role FROM memory_sources
        WHERE memory_id=? AND revision=?) ms ON ms.event_id=e.id`;
    const rankLocal = input.currentEventId !== undefined
      ? 'CASE WHEN e.id=? THEN 0 WHEN ms.event_id IS NOT NULL THEN 1 ELSE 2 END'
      : 'CASE WHEN ms.event_id IS NOT NULL THEN 1 ELSE 2 END';
    let sql: string;
    let params: (string | number)[];
    if (evidenceScope === 'linked_only' && auth.state !== 'authorized') {
      // HF14-05：目标不可用/stale 时 linked_only 不回退本地/mixed 原文，
      // 不泄露计数；只给目标状态与 restart/reread 路径。
      return {
        items: [], total: null, offset, returned: 0,
        hasMore: false, nextOffset: null,
        currentEvidence: null, currentStatus: 'unavailable' as const,
        restoreEpoch: store.restoreEpoch(),
        target: auth.state === 'stale'
          ? { ...targetBase, status: 'stale_revision' as const, linkedTotal: null, linkedReturned: 0, nextStep: 'reread_target' as const }
          : { ...targetBase, status: 'unavailable' as const, linkedTotal: null, linkedReturned: 0, nextStep: 'gather_independent_evidence_or_stop' as const },
        evidenceScope, truncated: false,
        resolvedRevision, viewId, viewStatus,
        ...(viewStatus === 'unbound_legacy'
          ? { consistency: 'unbound_legacy_offset_no_view_guarantee' } : {}),
      };
    }
    if (evidenceScope === 'linked_only') {
      // HF14-05 目标精确视图：memory_sources 精确版本集合驱动主键 JOIN，
      // 不扫 caller 本地历史；资格/控制/独立性仍逐行走同一权威判定，
      // exact total 与分页同 readSnapshot。current 仅当其本身 linked 才出现。
      const rankLinked = input.currentEventId !== undefined
        ? 'CASE WHEN e.id=? THEN 0 ELSE 1 END' : 'CASE WHEN 1 THEN 1 END';
      sql = `SELECT ${cols}, ${rankLinked} AS hf9_rank, 1 AS hf9_linked,
          ms.role AS hf9_source_role
        FROM (SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=?) ms
        JOIN events e ON e.id=ms.event_id
        LEFT JOIN event_source_class esc ON esc.event_id=e.id
        WHERE ${baseWhere}
        ORDER BY hf9_rank ASC, (e.native_seq IS NULL) ASC, e.native_seq DESC,
          COALESCE(e.occurred_ms,0) DESC, e.received_ms DESC, e.id DESC`;
      params = [
        ...(input.currentEventId !== undefined ? [input.currentEventId] : []),
        input.targetMemoryId as string, resolvedRevision as number,
      ];
    } else if (auth.state === 'authorized') {
      sql = `SELECT * FROM (
          SELECT ${cols}, ${rankLocal} AS hf9_rank,
            CASE WHEN ms.event_id IS NULL THEN 0 ELSE 1 END AS hf9_linked,
            ms.role AS hf9_source_role
          FROM events e
          LEFT JOIN event_source_class esc ON esc.event_id=e.id
          ${linkedJoin}
          WHERE ${baseWhere} AND e.source_id=? AND e.conversation_id=?
          UNION ALL
          SELECT ${cols}, 1 AS hf9_rank, 1 AS hf9_linked, ms.role AS hf9_source_role
          FROM (SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=?) ms
          JOIN events e ON e.id=ms.event_id
          LEFT JOIN event_source_class esc ON esc.event_id=e.id
          WHERE ${baseWhere} AND NOT (e.source_id=? AND e.conversation_id=?)
        ) ORDER BY hf9_rank ASC, (native_seq IS NULL) ASC, native_seq DESC,
          COALESCE(occurred_ms,0) DESC, received_ms DESC, id DESC`;
      params = [
        ...(input.currentEventId !== undefined ? [input.currentEventId] : []),
        input.targetMemoryId as string, resolvedRevision as number,
        input.sourceId as string, input.conversationId as string,
        input.targetMemoryId as string, resolvedRevision as number,
        input.sourceId as string, input.conversationId as string,
      ];
    } else {
      // 未授权/stale：只返回 caller 本地证据，目标覆盖如实 unavailable/stale，
      // 不查 linked 集合、不泄露目标正文/计数/存在性。
      const rankOnly = input.currentEventId !== undefined
        ? 'CASE WHEN e.id=? THEN 0 ELSE 2 END' : 'CASE WHEN 1 THEN 2 END';
      sql = `SELECT ${cols}, ${rankOnly} AS hf9_rank, 0 AS hf9_linked,
          NULL AS hf9_source_role
        FROM events e
        LEFT JOIN event_source_class esc ON esc.event_id=e.id
        WHERE ${baseWhere} AND e.source_id=? AND e.conversation_id=?
        ORDER BY hf9_rank ASC, (e.native_seq IS NULL) ASC, e.native_seq DESC,
          COALESCE(e.occurred_ms,0) DESC, e.received_ms DESC, e.id DESC`;
      params = [
        ...(input.currentEventId !== undefined ? [input.currentEventId] : []),
        input.sourceId as string, input.conversationId as string,
      ];
    }
    type CandidateRow = EvidenceEventRow & {
      native_seq: number | null;
      esc_event_id: number | null;
      esc_independent: number | null;
      esc_certainty: string | null;
      hf9_linked: number;
      hf9_source_role: string | null;
    };
    let prepared: PreparedControls | undefined;
    const suppression = (ev: EvidenceEventRow) => {
      if (prepared === undefined) prepared = prepareControls(db, store);
      return suppressionReasonPrepared(prepared, ev);
    };
    const toItem = (r: CandidateRow, current: boolean): EvidenceViewItem => {
      const text = r.text ?? '';
      const linked = r.hf9_linked === 1;
      return {
        eventId: r.id, sourceId: r.source_id, conversationId: r.conversation_id, eventKey: r.event_key,
        actor: r.actor, occurredMs: r.occurred_ms,
        // 超大原文只给确切逐字片段 + truncated 明示，不用摘要替代。
        text: text.slice(0, 500), truncated: text.length > 500,
        independent: true, current,
        linkedToTarget: linked,
        ...(linked
          ? { targetRevision: resolvedRevision as number, sourceRole: r.hf9_source_role ?? undefined }
          : {}),
      };
    };
    const pageStart = Math.trunc(offset);
    const pageEnd = Math.trunc(offset + limit);
    let total = 0;
    let linkedTotal = 0;
    let linkedReturned = 0;
    const items: EvidenceViewItem[] = [];
    let currentEvidence: EvidenceViewItem | null = null;
    const BATCH_ROWS = 256;
    const BATCH_TEXT_CHARS = 1024 * 1024;
    let batch: CandidateRow[] = [];
    let batchTextChars = 0;
    const flushBatch = (): void => {
      for (const r of batch) {
        const check = checkLoadedEventEvidence(
          r,
          { eventId: r.id, role: 'direct', quote: (r.text ?? '').slice(0, 200) },
          { purpose: 'memory', suppression },
        );
        if (!check.ok) continue;
        const independence = evidenceIndependenceFromRow(
          r.esc_event_id === null
            ? undefined
            : { independent_of_recall: r.esc_independent as number, certainty: r.esc_certainty as string },
        );
        if (!independence.independent) continue;
        const isCurrent = input.currentEventId !== undefined && r.id === input.currentEventId
          && r.conversation_id === input.conversationId && r.source_id === input.sourceId;
        const linked = r.hf9_linked === 1;
        if (linked) linkedTotal += 1;
        if (isCurrent) currentEvidence = toItem(r, true);
        if (total >= pageStart && total < pageEnd) {
          items.push(toItem(r, isCurrent));
          if (linked) linkedReturned += 1;
        }
        total += 1;
      }
      batch = [];
      batchTextChars = 0;
    };
    for (const row of db.iterate<CandidateRow>(sql, ...params)) {
      batch.push(row);
      batchTextChars += row.text?.length ?? 0;
      if (batch.length >= BATCH_ROWS || batchTextChars >= BATCH_TEXT_CHARS) flushBatch();
    }
    flushBatch();
    const target: EvidenceTargetReceipt = auth.state === 'unavailable'
      ? {
        ...targetBase, status: 'unavailable', linkedTotal: null, linkedReturned: 0,
        nextStep: 'gather_independent_evidence_or_stop',
      }
      : auth.state === 'stale'
        ? {
          ...targetBase, status: 'stale_revision', linkedTotal: null, linkedReturned: 0,
          nextStep: 'reread_target',
        }
        : linkedTotal === 0
          ? {
            ...targetBase, status: 'no_linked_evidence', linkedTotal: 0, linkedReturned: 0,
            nextStep: 'gather_independent_evidence_or_stop',
          }
          : {
            ...targetBase, status: 'linked_available', linkedTotal, linkedReturned,
            nextStep: linkedReturned > 0 ? 'use_linked_evidence' : 'continue_pagination',
          };
    return {
      items,
      total,
      offset,
      returned: items.length,
      hasMore: offset + limit < total,
      nextOffset: offset + limit < total ? offset + limit : null,
      currentEvidence,
      currentStatus: currentEvidence === null ? 'unavailable' as const : 'confirmed' as const,
      restoreEpoch: store.restoreEpoch(),
      target,
      evidenceScope,
      truncated: items.some((i) => i.truncated)
        || ((currentEvidence as EvidenceViewItem | null)?.truncated === true),
      resolvedRevision,
      viewId,
      viewStatus,
      ...(viewStatus === 'unbound_legacy'
        ? { consistency: 'unbound_legacy_offset_no_view_guarantee' } : {}),
    };
  });
}

/**
 * 正式证据视图：当前真人优先、目标相关、允许历史真人；合成/工具/召回/助手/未知不入默认视图。
 *
 * HF8-04 性能收尾（外部语义与 HF7 逐字段一致，黄金参考保留在测试侧）：
 * - 一条候选 SQL 在一致只读快照内按 rank（可信当前/未受控目标来源/普通）与
 *   HF7 完全一致的 tie-break 排序（native_seq 空值最后、native_seq/occurred
 *   （空值按 0）/received/id 降序），流式分批消费（≤256 行或约 1MiB 正文一批），
 *   JS 驻留不随历史正文总量增长；只保留命中页面与当前证据；
 * - 目标来源以 memory_sources 去重子查询 LEFT JOIN 判定（全部 revision，与 HF7 集合一致），
 *   不再把目标事件 ID 全量载入 JS 长 IN；event_source_class 以 LEFT JOIN 批量带出，
 *   缺失行按旧缺分类规则由 evidenceIndependenceFromRow 纯判定；
 * - SQL 只粗过滤确定可判的非法行（actor/phase/is_current、撤销标记 LIKE 口径、
 *   空正文、已知召回派生）；最终资格仍逐行走 checkLoadedEventEvidence 唯一权威
 *   （含遗忘控制抑制与 quote 逐字），控制在一致窗口内惰性预加载一次全批复用；
 * - exact total 全程计数、不提前停；不缓存资格/total，控制/当前/目标变化后
 *   下一次查询即按新状态判定。当前证据即使不在本页也独立返回，无可信映射
 *   则 unavailable，不猜当前事件。
 */
export type LegacyEvidenceViewResult = {
  items: EvidenceViewItem[]; total: number; offset: number; returned: number;
  hasMore: boolean; nextOffset: number | null;
  currentEvidence: EvidenceViewItem | null;
  currentStatus: 'confirmed' | 'unavailable';
  restoreEpoch: string;
};
export function collaborativeEvidenceView(
  db: DbAdapter, store: Store,
  input: EvidenceViewInput & { targetEvidenceMode: 'linked_current' },
): EvidenceViewResult;
export function collaborativeEvidenceView(
  db: DbAdapter, store: Store,
  input: EvidenceViewInput & { targetEvidenceMode?: undefined },
): LegacyEvidenceViewResult;
export function collaborativeEvidenceView(
  db: DbAdapter, store: Store,
  input: EvidenceViewInput,
): EvidenceViewResult {
  // HF9-01 新字段结构化校验（非法不 500、不静默忽略）；省略新字段走
  // 下方 HF8 legacy 原实现，输出逐字段一致。
  if (input.targetEvidenceMode !== undefined && input.targetEvidenceMode !== 'linked_current') {
    throw invalid(`targetEvidenceMode 非法：${String(input.targetEvidenceMode)}（仅 linked_current 或省略）`);
  }
  if (input.evidenceScope !== undefined && input.evidenceScope !== 'mixed'
    && input.evidenceScope !== 'linked_only') {
    throw invalid(`evidenceScope 非法：${String(input.evidenceScope)}（仅 mixed|linked_only 或省略）`);
  }
  if (input.targetRevision !== undefined
    && (!Number.isInteger(input.targetRevision) || input.targetRevision < 1)) {
    throw invalid('targetRevision 非法（须为 ≥1 整数）');
  }
  if (input.targetEvidenceMode === 'linked_current') {
    if (input.targetMemoryId === undefined || input.targetMemoryId.length === 0) {
      throw invalid('targetEvidenceMode=linked_current 需要 targetMemoryId');
    }
    if (input.sourceId === undefined || input.sourceId.length === 0
      || input.conversationId === undefined || input.conversationId.length === 0) {
      throw invalid('targetEvidenceMode=linked_current 需要可信 caller sourceId+conversationId');
    }
    if (input.viewId !== undefined && (typeof input.viewId !== 'string' || input.viewId.length === 0
      || input.viewId.length > 512)) {
      throw invalid('viewId 非法');
    }
    return linkedEvidenceView(db, store, input);
  }
  if (input.targetRevision !== undefined) {
    throw invalid('targetRevision 需要 targetEvidenceMode=linked_current 与 targetMemoryId');
  }
  if (input.viewId !== undefined) {
    throw invalid('viewId 需要 targetEvidenceMode=linked_current');
  }
  if (input.evidenceScope !== undefined) {
    throw invalid('evidenceScope 需要 targetEvidenceMode=linked_current 与 targetMemoryId');
  }
  return db.readSnapshot(() => {
    if (input.currentEventId !== undefined) {
      assertEvidenceEpoch(store, input.restoreEpoch, [{ eventId: input.currentEventId }]);
    }
    const limit = Math.min(Math.max(input.limit ?? 10, 1), 20);
    const offset = Math.max(input.offset ?? 0, 0);
    // HF14-01 legacy 同门禁：capability 降级不构成旁路。非 global
    // 目标原文须 caller 真实绑定目标 scope（与 linked 同一 helper）；
    // global 目标旧路径保持（含无绑定 legacy 黄金形状）。adapter
    // 无会话时不枚举原文（本地支须明确会话）。
    const govAccess = resolveGovernanceAccess(db, input.governance);
    if (!govAccess.owner && input.conversationId === undefined) {
      return {
        items: [], total: 0, offset, returned: 0,
        hasMore: false, nextOffset: null,
        currentEvidence: null, currentStatus: 'unavailable' as const,
        restoreEpoch: store.restoreEpoch(),
      };
    }
    // 受控目标不得经证据视图旁路提 rank 或跨会话返回其来源原文（与 HF7 一致）。
    let targetActive = false;
    if (input.targetMemoryId !== undefined) {
      const target = getMemory(db, input.targetMemoryId);
      targetActive = target !== undefined
        && memorySuppressionReason(db, store, target) === null
        && canGovernScope(govAccess, target.scope, target.scope_id);
    }
    // R03 作用域：指定会话时只返回本会话证据与未受控目标的来源证据，
    // 不无条件枚举其他会话最新真人原文；指定 source 时严格过滤来源。
    // 历史顺序以宿主 native_seq 为准，缺失时才以 occurred/received 兜底，
    // 迟到补采与恢复重摄入不会因 received_ms 较新而抢占历史位置。
    // rank0 只认宿主可信关联且会话/来源匹配的当前事件；当前事件若不合格会被
    // 资格判定滤除，不影响其余行 rank（与 HF7 先算 eligible 再定 rank 等价）。
    // 目标来源集合以 memory_sources 去重子查询 LEFT JOIN（全部 revision），
    // 不把目标事件 ID 全量载入 JS；指定会话+目标时拆 UNION ALL 两支，
    // 使会话支命中 events_conv/turn 索引、跨会话目标支由来源集合驱动主键查找，
    // 避免 OR EXISTS 把扫描放大到整个 source。
    const baseClauses = [
      "e.actor='human'", "e.phase='visible'", 'e.is_current=1',
      "(e.extract_error IS NULL OR e.extract_error NOT LIKE 'forget_control:%')",
      // 空正文 quote 必为空（HF7 empty_quote）；仅粗过滤，逐字核对仍走共享判定。
      'e.text IS NOT NULL', 'length(e.text)>0',
      // 已知召回派生确定不合格；缺分类行保留，逐行纯判定复核（不以 SQL 代替权威）。
      '(esc.event_id IS NULL OR esc.independent_of_recall=1)',
    ];
    if (input.sourceId !== undefined) baseClauses.push('e.source_id=?');
    const baseWhere = baseClauses.join(' AND ');
    const sourceParams: (string | number)[] = input.sourceId !== undefined ? [input.sourceId] : [];
    const cols = `e.id, e.source_id, e.conversation_id, e.event_key, e.text, e.actor,
        e.phase, e.kind, e.is_current, e.occurred_ms, e.received_ms, e.extract_error,
        e.native_seq, esc.event_id AS esc_event_id,
        esc.independent_of_recall AS esc_independent, esc.certainty AS esc_certainty`;
    const targetJoin = `LEFT JOIN (SELECT DISTINCT event_id FROM memory_sources WHERE memory_id=?) ms
        ON ms.event_id=e.id`;
    const orderTail = `(e.native_seq IS NULL) ASC, e.native_seq DESC,
        COALESCE(e.occurred_ms,0) DESC, e.received_ms DESC, e.id DESC`;
    let sql: string;
    let params: (string | number)[];
    if (input.conversationId !== undefined && targetActive) {
      // 会话支：当前事件会话已匹配，source 支过滤已保证来源匹配。
      const rankA = input.currentEventId !== undefined
        ? 'CASE WHEN e.id=? THEN 0 WHEN ms.event_id IS NOT NULL THEN 1 ELSE 2 END'
        : 'CASE WHEN ms.event_id IS NOT NULL THEN 1 ELSE 2 END';
      sql = `SELECT * FROM (
          SELECT ${cols}, ${rankA} AS hf8_rank
          FROM events e
          LEFT JOIN event_source_class esc ON esc.event_id=e.id
          ${targetJoin}
          WHERE ${baseWhere} AND e.conversation_id=?
          UNION ALL
          SELECT ${cols}, 1 AS hf8_rank
          FROM (SELECT DISTINCT event_id FROM memory_sources WHERE memory_id=?) ms
          JOIN events e ON e.id=ms.event_id
          LEFT JOIN event_source_class esc ON esc.event_id=e.id
          WHERE ${baseWhere} AND e.conversation_id<>?
        ) ORDER BY hf8_rank ASC, (native_seq IS NULL) ASC, native_seq DESC,
          COALESCE(occurred_ms,0) DESC, received_ms DESC, id DESC`;
      params = [
        ...(input.currentEventId !== undefined ? [input.currentEventId] : []),
        input.targetMemoryId as string, ...sourceParams, input.conversationId,
        input.targetMemoryId as string, ...sourceParams, input.conversationId,
      ];
    } else {
      const clauses = [...baseClauses];
      // 参数按 SQL 文本出现顺序：targetJoin → source → conversation → ORDER BY rank。
      // 当前 rank 的会话/来源匹配由 WHERE 子句保证（指定时），未指定时不构成限制。
      params = [];
      let rankExpr: string;
      if (targetActive) {
        rankExpr = input.currentEventId !== undefined
          ? 'CASE WHEN e.id=? THEN 0 WHEN ms.event_id IS NOT NULL THEN 1 ELSE 2 END'
          : 'CASE WHEN ms.event_id IS NOT NULL THEN 1 ELSE 2 END';
        params.push(input.targetMemoryId as string);
      } else if (input.currentEventId !== undefined) {
        rankExpr = 'CASE WHEN e.id=? THEN 0 ELSE 2 END';
      } else {
        // 注意：ORDER BY 裸整数是列序号引用，必须写成表达式避免误排序。
        rankExpr = 'CASE WHEN 1 THEN 2 END';
      }
      params.push(...sourceParams);
      if (input.conversationId !== undefined) {
        clauses.push('e.conversation_id=?');
        params.push(input.conversationId);
      }
      if (input.currentEventId !== undefined) params.push(input.currentEventId);
      sql = `SELECT ${cols}
        FROM events e
        LEFT JOIN event_source_class esc ON esc.event_id=e.id
        ${targetActive ? targetJoin : ''}
        WHERE ${clauses.join(' AND ')}
        ORDER BY ${rankExpr} ASC, ${orderTail}`;
    }
    type CandidateRow = EvidenceEventRow & {
      native_seq: number | null;
      esc_event_id: number | null;
      esc_independent: number | null;
      esc_certainty: string | null;
    };
    // 控制在一致窗口内惰性预加载一次（首行真正需要判定时），全批复用；
    // 无候选时不加载，与 HF7 空结果不触碰控制表的行为一致。
    let prepared: PreparedControls | undefined;
    const suppression = (ev: EvidenceEventRow) => {
      if (prepared === undefined) prepared = prepareControls(db, store);
      return suppressionReasonPrepared(prepared, ev);
    };
    const toItem = (r: CandidateRow, current: boolean): EvidenceViewItem => {
      const text = r.text ?? '';
      return {
        eventId: r.id, sourceId: r.source_id, conversationId: r.conversation_id, eventKey: r.event_key,
        actor: r.actor, occurredMs: r.occurred_ms,
        text: text.slice(0, 500), truncated: text.length > 500,
        independent: true, current,
      };
    };
    // 与 HF7 slice(offset, offset+limit) 相同的页窗口（含非整数入参截断口径）。
    const pageStart = Math.trunc(offset);
    const pageEnd = Math.trunc(offset + limit);
    let total = 0;
    const items: EvidenceViewItem[] = [];
    let currentEvidence: EvidenceViewItem | null = null;
    const BATCH_ROWS = 256;
    const BATCH_TEXT_CHARS = 1024 * 1024;
    let batch: CandidateRow[] = [];
    let batchTextChars = 0;
    const flushBatch = (): void => {
      for (const r of batch) {
        const check = checkLoadedEventEvidence(
          r,
          { eventId: r.id, role: 'direct', quote: (r.text ?? '').slice(0, 200) },
          { purpose: 'memory', suppression },
        );
        if (!check.ok) continue;
        const independence = evidenceIndependenceFromRow(
          r.esc_event_id === null
            ? undefined
            : { independent_of_recall: r.esc_independent as number, certainty: r.esc_certainty as string },
        );
        if (!independence.independent) continue;
        const isCurrent = input.currentEventId !== undefined && r.id === input.currentEventId
          && (input.conversationId === undefined || r.conversation_id === input.conversationId)
          && (input.sourceId === undefined || r.source_id === input.sourceId);
        if (isCurrent) currentEvidence = toItem(r, true);
        if (total >= pageStart && total < pageEnd) items.push(toItem(r, isCurrent));
        total += 1;
      }
      batch = [];
      batchTextChars = 0;
    };
    for (const row of db.iterate<CandidateRow>(sql, ...params)) {
      batch.push(row);
      batchTextChars += row.text?.length ?? 0;
      if (batch.length >= BATCH_ROWS || batchTextChars >= BATCH_TEXT_CHARS) flushBatch();
    }
    flushBatch();
    return {
      items,
      total,
      offset,
      returned: items.length,
      hasMore: offset + limit < total,
      nextOffset: offset + limit < total ? offset + limit : null,
      currentEvidence,
      currentStatus: currentEvidence === null ? 'unavailable' as const : 'confirmed' as const,
      restoreEpoch: store.restoreEpoch(),
    };
  });
}

/**
 * R10 详情连续读取视图身份：由恢复代次 + 对象当前正式状态指纹构成
 * （revision/status/正文/关键词/事实区间、当前来源集合、当前证据组与成员、
 * 版本历史行）。任一相关域变化（correct/supersede/retire、同版本证据新增/
 * 升级/新组、恢复代次变化）都会改变 viewId；无关对象写入不使本视图失效，
 * 因此不采用保守全局 memoryRevision 作失效条件（全局值仅随响应返回供诊断）。
 * 续读携带旧 viewId 且与当前不一致时明确失效并给出从头读取路径，
 * 不按旧偏移返回新视图内容；无 viewId 的旧偏移请求按兼容设计处理并
 * 标 unbound_legacy，不宣称一致性保证。首读（偏移为 0）返回当前 viewId。
 */
function detailViewId(
  db: DbAdapter, store: Store, row: MemoryRow,
  sources: { eventId: number; revision: number; role: string }[],
  // HF15-01 授权投影绑定：治理投影可见性变化（绑定/解绑/换 caller）
  // 使旧 view stale，不把治理页与普通页拼接；viewId 非授权 token。
  governable = true,
): string {
  const groups = db.all<{ group_key: string; invalid_ms: number | null }>(
    'SELECT group_key, invalid_ms FROM memory_evidence_groups WHERE memory_id=? AND revision=? ORDER BY group_key',
    row.id, row.revision,
  );
  const members = db.all<{ group_key: string; event_id: number; role: string }>(
    'SELECT group_key, event_id, role FROM memory_evidence_members WHERE memory_id=? AND revision=? ORDER BY group_key, event_id',
    row.id, row.revision,
  );
  const states = db.all<{ revision: number; fact_status: string; fact_from_ms: number | null; fact_to_ms: number | null; change_kind: string }>(
    'SELECT revision, fact_status, fact_from_ms, fact_to_ms, change_kind FROM memory_version_states WHERE memory_id=? ORDER BY revision ASC',
    row.id,
  );
  const identity = identityByMemory(db, row.id);
  const deps = identity !== undefined ? dependenciesOf(db, row.id, row.revision) : [];
  const fingerprint = JSON.stringify({
    epoch: store.restoreEpoch(), governable,
    observation: identity === undefined ? null : {
      id: identity.id, state: identity.state, generation: identity.change_generation,
      verifiedRevision: identity.verified_revision, fingerprint: identity.verified_fingerprint,
      deps: deps.map((d) => [d.to_memory_id, d.to_revision, d.dep_role, d.dep_required, d.dep_state]),
    },
    id: row.id, revision: row.revision, status: row.status, text: row.text,
    keywords: row.keywords_json, kind: row.kind, subjectKey: row.subject_key,
    validFromMs: row.valid_from_ms, validToMs: row.valid_to_ms,
    authority: row.authority, autoRecall: row.auto_recall, pinned: row.pinned,
    sources, groups, members, states,
  });
  return `v1.${createHash('sha256').update(fingerprint).digest('hex')}`;
}

export function collaborativeDetail(
  db: DbAdapter, store: Store, memoryId: string, nowMs = Date.now(),
  paging: {
    versionOffset?: number; versionLimit?: number; textOffset?: number;
    sourceOffset?: number; sourceLimit?: number; viewId?: string;
    /** HF14-01 HTTP 恒传入：治理投影门禁，普通显式读保持。 */
    governance?: GovernanceContext;
  } = {},
): Record<string, unknown> {
  const row = getMemory(db, memoryId);
  if (row === undefined) throw new UmcmError('NOT_FOUND', '记忆不存在');
  if (memorySuppressionReason(db, store, row) !== null) {
    return { memoryId, state: 'unavailable', viewStatus: 'unavailable', restoreEpoch: store.restoreEpoch() };
  }
  // HF14-01：普通显式详情历史合同保留（正文/scope/revision），但
  // 治理投影（来源映射/observation 状态/版本声明）须 caller 真实
  // 绑定目标 scope；待核验等 governanceOnly 对象对未绑定/异项目
  // 整体 unavailable，不枚举 identity/依赖/scope。
  const govAccess = resolveGovernanceAccess(db, paging.governance);
  const governable = canGovernScope(govAccess, row.scope, row.scope_id);
  const identity = identityByMemory(db, row.id);
  const governanceOnly = identity !== undefined
    && !observationCurrentEligible(db, store, row, nowMs);
  if (!governable && governanceOnly) {
    return { memoryId, state: 'unavailable', viewStatus: 'unavailable', restoreEpoch: store.restoreEpoch() };
  }
  const view = memoryView(db, row);
  const viewId = detailViewId(db, store, row, view.sources, governable);
  const hasOffset = (paging.textOffset ?? 0) > 0 || (paging.sourceOffset ?? 0) > 0 || (paging.versionOffset ?? 0) > 0;
  if (paging.viewId !== undefined && paging.viewId !== viewId) {
    // R10 视图已变化：明确失效，不返回可与旧页拼接的新视图片段。
    return {
      memoryId,
      viewStatus: 'stale',
      viewId,
      staleViewId: paging.viewId,
      revision: row.revision,
      restoreEpoch: store.restoreEpoch(),
      memoryRevision: store.memoryRevision(),
      restart: { textOffset: 0, sourceOffset: 0, versionOffset: 0, viewId },
      message: 'detail_view_changed_restart_from_beginning',
    };
  }
  const viewStatus = paging.viewId !== undefined || !hasOffset ? 'current' : 'unbound_legacy';
  const versionOffset = Math.max(paging.versionOffset ?? 0, 0);
  const versionLimit = Math.min(Math.max(paging.versionLimit ?? 50, 1), 50);
  const textOffset = Math.min(Math.max(paging.textOffset ?? 0, 0), view.text.length);
  const totalStates = db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM memory_version_states WHERE memory_id=?', memoryId,
  )?.n ?? 0;
  const states = db.all<{ revision: number; fact_status: string; fact_from_ms: number | null; fact_to_ms: number | null; change_kind: string; note: string | null }>(
    'SELECT revision, fact_status, fact_from_ms, fact_to_ms, change_kind, note FROM memory_version_states WHERE memory_id=? ORDER BY revision ASC LIMIT ? OFFSET ?',
    memoryId, versionLimit, versionOffset,
  );
  const textPage = view.text.slice(textOffset, textOffset + 500);
  const nextVersion = versionOffset + states.length;
  const nextText = textOffset + textPage.length;
  // R06 来源独立分页（与 memoryView 同源：当前 revision 来源，event_id 序）。
  const sourceOffset = Math.max(paging.sourceOffset ?? 0, 0);
  const sourceLimit = Math.min(Math.max(paging.sourceLimit ?? 20, 1), 50);
  const sourcesPage = view.sources.slice(sourceOffset, sourceOffset + sourceLimit);
  const nextSource = sourceOffset + sourcesPage.length;
  return {
    ...view,
    viewId,
    viewStatus,
    ...(viewStatus === 'unbound_legacy'
      ? { consistency: 'unbound_legacy_offset_no_view_guarantee' } : {}),
    restoreEpoch: store.restoreEpoch(),
    memoryRevision: store.memoryRevision(),
    sources: governable ? sourcesPage : [],
    sourcesTotal: governable ? view.sources.length : 0,
    sourcesReturned: governable ? sourcesPage.length : 0,
    sourceOffset,
    sourcesHasMore: governable && nextSource < view.sources.length,
    nextSourceOffset: governable && nextSource < view.sources.length ? nextSource : null,
    observationState: governable ? (identity?.state ?? null) : null,
    governanceOnly: governable && governanceOnly,
    text: identityByMemory(db, row.id) !== undefined
      && !observationCurrentEligible(db, store, row, nowMs) ? null : textPage,
    truncated: nextText < view.text.length,
    textTotalChars: view.text.length,
    textOffset,
    textHasMore: nextText < view.text.length,
    nextTextOffset: nextText < view.text.length ? nextText : null,
    eligible: memoryEligible(row, 'model_query', nowMs) && observationCurrentEligible(db, store, row, nowMs),
    // HF02 每版本声明状态与该版本绑定呈现：当前版本看 factClaim（memoryView），
    // 历史版本声明只说明历史，不冒充现行语义；缺声明显式 legacy_undeclared。
    versionStates: !governable ? [] : states.map((s) => {
      const parsed = parseFactClaimNote(s.note);
      return {
        revision: s.revision, factStatus: s.fact_status, factFromMs: s.fact_from_ms,
        factToMs: s.fact_to_ms, changeKind: s.change_kind,
        factClaim: parsed.state === 'declared'
          ? { state: 'declared', claim: parsed.claim }
          : { state: parsed.state },
      };
    }),
    versionStatesTotal: governable ? totalStates : 0,
    versionStatesReturned: governable ? states.length : 0,
    versionOffset,
    versionHasMore: governable && nextVersion < totalStates,
    nextVersionOffset: governable && nextVersion < totalStates ? nextVersion : null,
  };
}
