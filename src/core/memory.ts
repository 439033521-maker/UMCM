import { createHash } from 'node:crypto';
import { DbAdapter } from './db';
import { Store, newId } from './store';
import { buildRecallExpression, recallFragments, toGramText, verifyExact } from './tokenize';
import { assessFactPairWithEntities, diagnoseDuplicates, type FactPairAssessment, type FactRelation } from './merge';
import {
  decideAgainstCandidates, decideFactRelation, decideVersionClaim, discoverFactCandidates,
  factClaimOf, noteForVersionClaim, noteWithFactClaim, parseFactClaimNote, persistentFactClaim,
  type FactCandidateInput, type FactClaim,
} from './fact-relation';
import { appendEvidenceToVersion, syncMemoryFts } from './evidence-append';
import { expandConceptTerms, resolveAlias } from './semantic';
import { normalizeText } from './tokenize';
import {
  registerTextSelectors,
  suppressionReason,
  prepareControls,
  suppressionReasonPrepared,
  matchControlsForScope,
  checkWriteControls,
  memorySuppressionReason,
  bumpControlGeneration,
  currentControlGeneration,
  appendControlLifecycleEvent,
  linkControlEvidence,
} from './controls';
import { REVOKED_MARK, revokeDerivedForEvent } from './revoke';
import { revokeEntitySource } from './entity';
import { UmcmError, invalid } from '../contracts/errors';
import {
  MEMORY_TEXT_MAX,
  parseTargetAuthorization,
  type MemoryCandidate,
  type MemoryEvidenceRef,
  type MemorySourceRef,
  type MemoryUpdateRequest,
  type TargetAuthorization,
} from '../contracts/memory';
import { assertEvidenceEpoch } from './epoch';
import { conversationScopeId, parseConversationScopeId, canonicalConversationScopeId, normalizeSubjectKey } from './identity';
import { checkEvidenceList, hasHumanDirectEvidence } from './evidence';
import { hasIndependentDirectEvidence } from './source-class';
import { evidenceSummary, evidenceSummaries, evidenceIdentities, governanceWeight } from './evidence-identity';
import {
  writeVersionState,
  closeRecognition,
  versionState,
  syncCurrentProjection,
  type FactStatus,
  type TimeCertainty,
  type ChangeKind,
} from './version-state';
import { recordVersionLink, recordConflict, addProvenanceEdge, resolveConflict, type VersionRef } from './lineage';
import {
  assertGovernScope, resolveGovernanceAccess, type GovernanceContext,
} from './scope-access';
import {
  resolveSemanticTimeIdentity,
  resolveStrictMemoryIdentity,
} from './identity-resolve';
import {
  normalizeStoredReceipt,
  encodeStoredReceipt,
  decodeStoredReceipt,
  type StoredReceipt,
} from './receipt';

export type MemoryRow = {
  id: string;
  scope: string;
  scope_id: string;
  kind: string;
  subject_key: string;
  text: string;
  keywords_json: string;
  status: string;
  evidence: string;
  revision: number;
  pinned: number;
  auto_recall: number;
  authority: string;
  source_required: number;
  valid_from_ms: number | null;
  valid_to_ms: number | null;
  created_ms: number;
  updated_ms: number;
  basis_event_id: number | null;
};

export type ControlRow = {
  id: string;
  scope: string;
  scope_id: string;
  subject_key: string;
  aliases_json: string;
  cutoff_event_id: number;
  cutoff_occurred_ms: number;
  created_ms: number;
  state: string;
};

export type MemoryView = {
  memoryId: string;
  scope: string;
  scopeId: string;
  kind: string;
  subjectKey: string;
  text: string;
  keywords: string[];
  status: string;
  evidence: string;
  revision: number;
  pinned: boolean;
  autoRecall: boolean;
  authority: string;
  sourceRequired: boolean;
  validFromMs: number | null;
  validToMs: number | null;
  createdAtMs: number;
  updatedAtMs: number;
  sources: { eventId: number; revision: number; role: string }[];
  /**
   * S5-M2 T11/T12：证据治理字段（仅视图/诊断用途，不参与冻结的检索排序）。
   * 独立证据数量按事件身份与跨来源重复导入去重；权重不改变 evidence.count 与排序。
   */
  independentEvidence: number;
  duplicateEvidence: number;
  /** 证据事件最大发生时间；不等于事实生效时间（validFromMs）。 */
  evidenceOccurredMaxMs: number | null;
  evidenceWeight: number;
  /**
   * HF02 当前版本结构化声明（只读当前 revision，不跨版本借用）：
   * declared 附声明值；legacy_undeclared/malformed 显式表达不确定，
   * 召回/详情消费者不得把历史版本声明当现行语义。
   */
  factClaim: { state: 'declared' | 'legacy_undeclared' | 'malformed'; revision: number; claim?: FactClaim };
};

/**
 * HF21-02 初始事实时间状态共享判定：显式 create、协作 manage
 * 新建与候选 commit 共用同一纯函数，不再各写一套。输入 claim
 * temporal/stance、evidence 与事实区间；输出 rowStatus/
 * factStatus/changeKind/currentRecallEligibility。用户确认的
 * authority 与事实时间状态正交：historical 不因 explicit/
 * user_confirmed 升为当前，planned/uncertain/tentative 不作已
 * 发生长期事实（review/pending_confirmation），temporary 当前
 * 成立，无 claim legacy 保持 active/asserted。区间已结束
 * （validToMs<=now）保持既有 active/asserted 行状态、由事实
 * 区间管当前资格（eligibility=false）。historicalRowStatus
 * 保留各入口既有行状态口径：显式/候选 superseded、协作
 * manage expired（回执 state 不变）；factStatus/changeKind/
 * 召回资格三入口一致。historicalDeclared 供协作路径既有
 * 明确过去限定文本判定传入，不在本函数做词面推断。
 */
export type InitialFactState = {
  classification: 'current' | 'historical' | 'pending' | 'ended_interval';
  rowStatus: 'active' | 'superseded' | 'expired' | 'review';
  factStatus: FactStatus;
  changeKind: ChangeKind;
  currentRecallEligibility: boolean;
};

export function deriveInitialFactState(input: {
  claim?: Pick<FactClaim, 'temporal' | 'stance'> | null;
  evidence?: string;
  validFromMs?: number | null;
  validToMs?: number | null;
  nowMs: number;
  historicalDeclared?: boolean;
  historicalRowStatus?: 'superseded' | 'expired';
}): InitialFactState {
  const claimPlanned = input.claim?.temporal === 'planned'
    || input.claim?.temporal === 'uncertain'
    || input.claim?.stance === 'uncertain';
  const claimHistorical = input.claim?.temporal === 'historical'
    || input.historicalDeclared === true;
  const endedInterval = input.validToMs != null
    && input.validToMs <= input.nowMs;
  if (input.evidence === 'tentative' || claimPlanned) {
    return {
      classification: 'pending',
      rowStatus: 'review',
      factStatus: claimHistorical ? 'historical' : 'pending_confirmation',
      changeKind: claimHistorical ? 'historical_insert' : 'initial',
      currentRecallEligibility: false,
    };
  }
  if (claimHistorical) {
    return {
      classification: 'historical',
      rowStatus: input.historicalRowStatus ?? 'superseded',
      factStatus: 'historical',
      changeKind: 'historical_insert',
      currentRecallEligibility: false,
    };
  }
  const notYetEffective = input.validFromMs != null
    && input.validFromMs > input.nowMs;
  return {
    classification: endedInterval ? 'ended_interval' : 'current',
    rowStatus: 'active',
    factStatus: 'asserted',
    changeKind: 'initial',
    currentRecallEligibility: !endedInterval && !notYetEffective,
  };
}

const SECRET_PATTERNS: RegExp[] = [
  /(密码|口令|验证码|校验码|动态码|助记词|私钥)\s*[:：=是]?\s*\S{3,}/i,
  /\b(api[ _-]?key|secret|access[ _-]?token|auth[ _-]?token|password|passwd)\b\s*[:：=]\s*\S{3,}/i,
  /\bsk-[A-Za-z0-9]{16,}\b/,
];

/** §4.2 敏感信息规则：凭据/验证码类内容不入库。 */
export function assertNoSecrets(text: string, where: string): void {
  for (const re of SECRET_PATTERNS) {
    if (re.test(text)) throw invalid(`${where} 含凭据或验证码类内容，拒绝写入`);
  }
}

/** §4.2 subjectKey 规范化与长度检查。 */
export { normalizeSubjectKey };

export function memoryView(db: DbAdapter, row: MemoryRow): MemoryView {
  // 只返回当前 revision 的必要来源映射；历史 revision 的来源保留在表中供审计
  const sources = db.all<{ event_id: number; revision: number; role: string }>(
    'SELECT event_id, revision, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id',
    row.id,
    row.revision,
  );
  const summary = evidenceSummary(db, row.id, row.revision);
  return {
    memoryId: row.id,
    scope: row.scope,
    scopeId: row.scope_id,
    kind: row.kind,
    subjectKey: row.subject_key,
    text: row.text,
    keywords: JSON.parse(row.keywords_json) as string[],
    status: row.status,
    evidence: row.evidence,
    revision: row.revision,
    pinned: row.pinned === 1,
    autoRecall: row.auto_recall === 1,
    authority: row.authority,
    sourceRequired: row.source_required === 1,
    validFromMs: row.valid_from_ms,
    validToMs: row.valid_to_ms,
    createdAtMs: row.created_ms,
    updatedAtMs: row.updated_ms,
    sources: sources.map((s) => ({ eventId: s.event_id, revision: s.revision, role: s.role })),
    independentEvidence: summary.independent,
    duplicateEvidence: summary.duplicateEventIds.length,
    evidenceOccurredMaxMs: summary.evidenceOccurredMaxMs,
    evidenceWeight: governanceWeight(summary),
    factClaim: (() => {
      const parsed = factClaimOf(db, row.id, row.revision);
      return parsed.state === 'declared'
        ? { state: 'declared' as const, revision: row.revision, claim: parsed.claim }
        : { state: parsed.state, revision: row.revision };
    })(),
  };
}

export function getMemory(db: DbAdapter, id: string): MemoryRow | undefined {
  return db.get<MemoryRow>('SELECT * FROM memories WHERE id=?', id);
}

/** memory_fts 只索引 active 条目；正文 + subject/keywords 仅作检索特征（§6.1）。 */
export function reindexMemory(db: DbAdapter, id: string): void {
  syncMemoryFts(db, id);
}

/**
 * 启动时批量重建自动索引（与逐条 reindexMemory 的最终集合等价：
 * 仅 active + auto_recall 且 grams 非空的记忆；孤儿 FTS 行一并清除）。
 * 逐条 DELETE 因 memory_id 为 UNINDEXED 列而全表扫描，1 万记忆时为 O(N^2)
 * 且 synchronous=FULL 下逐语句落盘；批量重建在单事务内完成，为 O(N)。
 */
export function rebuildMemoryFts(db: DbAdapter): void {
  db.transaction(() => {
    db.run('DELETE FROM memory_fts');
    const rows = db.all<{ id: string; text: string; subject_key: string; keywords_json: string }>(
      "SELECT id, text, subject_key, keywords_json FROM memories WHERE status='active' AND auto_recall=1",
    );
    for (const row of rows) {
      const keywords = JSON.parse(row.keywords_json) as string[];
      const grams = toGramText([row.text, row.subject_key, ...keywords].join(' '));
      if (grams.length === 0) continue;
      db.run('INSERT INTO memory_fts(memory_id,grams) VALUES(?,?)', row.id, grams);
    }
  });
}

/** 匹配控制记录：global 控制对所有作用域生效；同作用域按 subject_key 与别名匹配。 */
export function matchControls(db: DbAdapter, scope: string, scopeId: string, subjectKey: string): ControlRow[] {
  // F07：控制匹配统一走 controls.matchControlsForScope（含歧义迁移的作用域扩展），
  // 不再在本模块保留第二套匹配逻辑。
  return matchControlsForScope(db, scope, scopeId, subjectKey) as unknown as ControlRow[];
}

/**
 * §4.3 防复活：自动候选必须通过全部历史控制检查。
 * - blocked：直接拒绝（不因新 event id 或新时间自动解除）。
 * - released：只有当全部来源同时满足 event.id > cutoff_event_id、可信发生时间 > cutoff_occurred_ms，
 *   且至少一个来源是真人 direct/correction，才允许提交。
 */
export function checkCandidateControls(
  db: DbAdapter,
  store: Store,
  cand: { scope: string; scopeId: string; subjectKey: string },
  sources: MemorySourceRef[],
): { allowed: boolean; reason?: string } {
  return checkWriteControls(db, store, cand, sources, 'auto');
}

/* ------------------------------ 幂等操作 ------------------------------ */

export type OperationReceipt = Record<string, unknown>;

/**
 * F03：统一幂等账本入口。
 * - 写入：fn() 返回的业务回执先经 normalizeStoredReceipt 收敛为最小持久回执再落盘，
 *   因此任何调用方都不可能把任务/记忆正文写进 mutations.receipt_json；
 * - 重复：同 operationId 同指纹不重复执行；同 operationId 异指纹 409；
 * - 重放：按最小回执重新投影当前业务响应（由调用方提供），绝不返回旧正文。
 * 调用方必须已处于事务内。
 */
export function runOperation(
  db: DbAdapter,
  sourceId: string,
  operationId: string,
  action: string,
  hash: string,
  fn: () => OperationReceipt,
  nowMs = Date.now(),
  replay?: (stored: StoredReceipt) => OperationReceipt,
): { receipt: OperationReceipt; replayed: boolean; stored: StoredReceipt } {
  const existing = db.get<{ request_sha256: string; receipt_json: string; action: string }>(
    'SELECT request_sha256, receipt_json, action FROM mutations WHERE source_id=? AND operation_id=?',
    sourceId,
    operationId,
  );
  if (existing !== undefined) {
    if (existing.request_sha256 !== hash) {
      throw new UmcmError('OPERATION_CONFLICT', '同一 operationId 已用于不同内容的请求');
    }
    const stored = decodeStoredReceipt(existing.action, existing.receipt_json);
    if (stored === null) {
      throw new UmcmError('OPERATION_CONFLICT', '幂等记录无法定位对象身份，拒绝重放');
    }
    // U07：重放不得复活旧状态；调用方必须按当前存在性、资格与 revision 重新投影。
    return { receipt: replay === undefined ? { ...stored } : replay(stored), replayed: true, stored };
  }
  const produced = fn();
  const stored = normalizeStoredReceipt(action, produced);
  if (stored === null) {
    throw new UmcmError('INTERNAL', '业务回执缺少可定位的对象身份，拒绝提交幂等记录');
  }
  db.run(
    'INSERT INTO mutations(source_id,operation_id,action,request_sha256,receipt_json,created_ms) VALUES(?,?,?,?,?,?)',
    sourceId,
    operationId,
    action,
    hash,
    encodeStoredReceipt(stored),
    nowMs,
  );
  return { receipt: replay === undefined ? produced : replay(stored), replayed: false, stored };
}

export function requestHash(payload: unknown): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/* ------------------------------ 候选提交（D3 → D2） ------------------------------ */

export type CandidateContext = {
  /** 本次运行实际完整传入模型的事件清单（含 support）；越界来源一律拒绝。 */
  allowedEventIds: Set<number>;
  /** 事件 ID → 本次实际发送的文本片段；引用必须在此片段内逐字核对（support 为截断片段）。 */
  sentText?: Map<number, string>;
  nowMs?: number;
};

export type CandidateOutcome = {
  subjectKey: string;
  action: string;
  /** 'historical'：事实时间早于现行 active 的历史事实（写为 superseded + 事实区间），不是未解决冲突。 */
  result: 'created' | 'revised' | 'expired' | 'appended' | 'review' | 'historical' | 'rejected';
  memoryId?: string;
  revision?: number;
  reason?: string;
  /** S5-M2 T14：稳定冲突身份（确定性计算；持久化归入 migration 005，未确认不实施）。 */
  conflictKey?: string;
  /** S5-M3.1 D01：事实关系判断结果（确定性重复/等价/补充/独立属性/真实变化/纠正/历史补录/冲突/待确认）。 */
  relation?: FactRelation;
  /** 待确认/冲突/追加所关联的既有记忆（待确认不伪装已确认冲突，关联经版本链表达）。 */
  relatedMemoryId?: string;
  /** 易误归并硬检查命中项（mergeBlockers，不因接入 commitCandidates 而降低）。 */
  blockers?: string[];
  /** 写入后目标版本的独立证据数。 */
  independentEvidence?: number;
  /** RB2-01 统一回执语义（与协作路径同 code/nextStep 集合，增量字段）。 */
  code?: string;
  nextStep?: string;
  retryable?: boolean;
};

/**
 * F01：记忆来源校验统一委托 evidence.ts（唯一权威判定）。
 * 不再保留本模块的独立判断；自动候选、显式写入、修订与提取完成再验证共用同一实现。
 */
function validateSources(
  db: DbAdapter,
  store: Store,
  sources: MemorySourceRef[],
  allowed: Set<number> | undefined,
  sentText?: Map<number, string>,
): { ok: boolean; reason?: string } {
  if (sources.length === 0) return { ok: false, reason: 'no_sources' };
  const check = checkEvidenceList(
    db,
    store,
    sources.map((s) => ({ eventId: s.eventId, role: s.role, quote: s.quote })),
    { purpose: 'memory', ...(allowed !== undefined ? { allowed } : {}), ...(sentText !== undefined ? { sentText } : {}) },
  );
  return check.ok ? { ok: true } : { ok: false, reason: check.reason };
}

/** Hotfix1 R04：正式作用域+证据归属核对，供协作路径复用（单一实现）。 */
export function assertMemoryScopeOwnership(db: DbAdapter, scope: string, scopeId: string, eventIds: number[]): void {
  if (scope === 'global') return;
  if (scope === 'project') {
    if (!projectActive(db, scopeId)) throw new UmcmError('OPERATION_CONFLICT', '项目不存在或已归档');
    for (const id of eventIds) {
      const row = db.get<{ project_id: string | null }>(
        `SELECT c.project_id FROM events e JOIN conversations c ON c.source_id=e.source_id AND c.native_id=e.conversation_id WHERE e.id=?`,
        id,
      );
      if (row?.project_id !== scopeId) throw new UmcmError('OPERATION_CONFLICT', `证据事件 ${id} 不属于目标项目`);
    }
    return;
  }
  if (scope !== 'conversation') throw new UmcmError('OPERATION_CONFLICT', '未知作用域');
  const pair = parseConversationScopeId(scopeId);
  if (pair === null || db.get('SELECT 1 FROM conversations WHERE source_id=? AND native_id=?', pair.sourceId, pair.conversationId) === undefined) {
    throw new UmcmError('OPERATION_CONFLICT', '会话作用域必须使用存在的规范化会话身份');
  }
  for (const id of eventIds) {
    const row = db.get<{ source_id: string; conversation_id: string }>('SELECT source_id,conversation_id FROM events WHERE id=?', id);
    if (row === undefined || conversationScopeId(row.source_id, row.conversation_id) !== scopeId) {
      throw new UmcmError('OPERATION_CONFLICT', `证据事件 ${id} 不属于目标会话`);
    }
  }
}

function projectActive(db: DbAdapter, projectId: string): boolean {
  return db.get<{ id: string }>("SELECT id FROM projects WHERE id=? AND status='active'", projectId) !== undefined;
}

/**
 * S5-M3.1 D05：全部写入路径统一经 appendEvidenceToVersion 追加证据
 * （来源/证据组/血缘/身份/独立统计/投影同事务，重复追加幂等）。
 * 本包装仅保留旧调用形态，nowMs 必须由调用方传入以保证记录时间确定性。
 */
function insertSources(db: DbAdapter, memoryId: string, revision: number, sources: MemorySourceRef[], nowMs: number): void {
  appendEvidenceToVersion(db, { memoryId, revision, sources, nowMs, touchMemory: false });
}

/**
 * S5-M3.2 A04：记忆版本演进的单一实现（M2 纠正/真实变化、候选 revise、
 * 待确认 apply_as_revision 共用）。此前三处各自直接写 memory_revisions /
 * memories / 版本状态 / 血缘，规则容易漂移（待确认分支曾绕过原始版本固定）；
 * 现收敛于此：调用方只决定「新版本事实/区间/变更类型」，落库顺序与
 * 旧版本关闭、版本链、来源血缘、投影、FTS 一律一致。调用方负责事务边界
 * 与执行前复核（目标版本、作用域、证据资格）；本函数只演进 existing 的
 * 当前 revision 到下一个 revision，绝不改写历史版本正文。
 */
export function evolveMemoryToNextRevision(
  db: DbAdapter,
  input: {
    existing: MemoryRow;
    text: string;
    keywordsJson: string;
    kind: string;
    evidence: string;
    sources: MemorySourceRef[];
    reason: string;
    nowMs: number;
    factFromMs: number | null;
    factFromCertainty: TimeCertainty;
    factToMs: number | null;
    factToCertainty: TimeCertainty;
    timeSource: string;
    timePrecision: string | null;
    changeKind: ChangeKind;
    stateNote: string | null;
    closeStatus: FactStatus;
    closeNote: string;
    linkKind: 'user_correction' | 'fact_change' | 'revises';
    linkNote: string;
    provenanceNote: string;
    createdBy: string;
    authority?: string;
    /** HF21-02 新版本事实状态（缺省 asserted；historical/pending transition 传入）。 */
    factStatus?: FactStatus;
    /** HF01 本次提交的新声明（可选）；缺省时按 decideVersionClaim 决定是否保留。 */
    claim?: FactClaim;
  },
): { nextRevision: number; appended: ReturnType<typeof appendEvidenceToVersion> } {
  const { existing, nowMs: now } = input;
  const nextRevision = existing.revision + 1;
  const prevRef: VersionRef = { memoryId: existing.id, revision: existing.revision };
  const nextRef: VersionRef = { memoryId: existing.id, revision: nextRevision };
  db.run(
    'INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,?)',
    existing.id, nextRevision, input.text, input.reason, now,
  );
  db.run(
    `UPDATE memories SET text=?, keywords_json=?, kind=?, revision=?, evidence=?, updated_ms=?, valid_to_ms=?
     WHERE id=?`,
    input.text, input.keywordsJson, input.kind, nextRevision, input.evidence, now,
    input.factToMs ?? existing.valid_to_ms, existing.id,
  );
  if (input.authority !== undefined) {
    db.run('UPDATE memories SET authority=? WHERE id=?', input.authority, existing.id);
  }
  const appended = appendEvidenceToVersion(db, {
    memoryId: existing.id, revision: nextRevision, sources: input.sources, nowMs: now, touchMemory: false,
  });
  // HF01 公共版本写入统一经 decideVersionClaim：新声明按合同存；正文/kind/
  // 事实区间变化且无新声明时不继承旧声明（当前未声明/待核验，操作不拒绝）；
  // 仅元数据变化保留。兼容旧内部调用方把声明编码在 stateNote 中的写法：
  // 解析为本次声明材料，base note 的状态原因段保留、旧声明段不残留。
  const prevStateForClaim = versionState(db, existing.id, existing.revision);
  const embedded = input.claim === undefined ? parseFactClaimNote(input.stateNote) : null;
  const claimDecision = decideVersionClaim({
    previous: {
      text: existing.text, kind: existing.kind,
      validFromMs: prevStateForClaim?.factFromMs ?? existing.valid_from_ms,
      validToMs: prevStateForClaim?.factToMs ?? existing.valid_to_ms,
      claim: factClaimOf(db, existing.id, existing.revision),
    },
    next: {
      text: input.text, kind: input.kind,
      validFromMs: input.factFromMs, validToMs: input.factToMs,
      claim: input.claim ?? (embedded?.state === 'declared' ? embedded.claim : undefined),
    },
  });
  writeVersionState(db, {
    memoryId: existing.id, revision: nextRevision,
    factFromMs: input.factFromMs, factFromCertainty: input.factFromCertainty,
    factToMs: input.factToMs, factToCertainty: input.factToCertainty,
    timeSource: input.timeSource, timePrecision: input.timePrecision,
    factStatus: input.factStatus ?? 'asserted', recordedMs: now, recognizedUntilMs: null,
    changeKind: input.changeKind, evidenceEventId: input.sources[0]?.eventId ?? null,
    note: noteForVersionClaim(input.stateNote, claimDecision),
    nowMs: now,
  });
  syncCurrentProjection(db, existing.id, nextRevision);
  const prevState = versionState(db, existing.id, existing.revision);
  if (prevState !== undefined && prevState.recognizedUntilMs === null) {
    closeRecognition(db, existing.id, existing.revision, now, input.closeStatus, now, input.closeNote);
  }
  recordVersionLink(db, {
    from: prevRef, to: nextRef, linkKind: input.linkKind, certainty: 'confirmed',
    evidenceEventId: input.sources[0]?.eventId ?? null, createdBy: input.createdBy, nowMs: now,
    note: input.linkNote,
  });
  addProvenanceEdge(db, {
    fromKind: 'memory_version', fromId: `${nextRef.memoryId}#${nextRef.revision}`,
    toKind: 'memory_version', toId: `${prevRef.memoryId}#${prevRef.revision}`,
    relation: 'wasRevisionOf', certainty: 'confirmed', nowMs: now, note: input.provenanceNote,
  });
  reindexMemory(db, existing.id);
  return { nextRevision, appended };
}

/** U04：复制仍然有效的证据组，供未提供新证据的显式 revise 沿用。 */
export function copyValidEvidenceGroups(db: DbAdapter, memoryId: string, fromRevision: number, toRevision: number): void {
  const groups = db.all<{ group_key: string; created_ms: number }>(
    'SELECT group_key,created_ms FROM memory_evidence_groups WHERE memory_id=? AND revision=? AND invalid_ms IS NULL',
    memoryId, fromRevision,
  );
  for (const g of groups) {
    const members = db.all<{ event_id: number; role: string }>(
      'SELECT event_id,role FROM memory_evidence_members WHERE memory_id=? AND revision=? AND group_key=?',
      memoryId, fromRevision, g.group_key,
    );
    if (members.length === 0 || members.some((m) => db.get('SELECT 1 FROM events WHERE id=? AND is_current=1 AND (extract_error IS NULL OR extract_error NOT LIKE ?)', m.event_id, `${REVOKED_MARK}%`) === undefined)) continue;
    db.run('INSERT INTO memory_evidence_groups(memory_id,revision,group_key,created_ms,invalid_ms,invalid_reason) VALUES(?,?,?,?,NULL,NULL)', memoryId, toRevision, g.group_key, g.created_ms);
    for (const m of members) db.run('INSERT INTO memory_evidence_members(memory_id,revision,group_key,event_id,role) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING', memoryId, toRevision, g.group_key, m.event_id, m.role);
  }
}

/** U04：当前 revision 是否仍至少有一个完整且未失效的证据组。 */
export function hasValidEvidenceGroup(db: DbAdapter, memoryId: string, revision: number): boolean {
  const groups = db.all<{ group_key: string }>(
    'SELECT group_key FROM memory_evidence_groups WHERE memory_id=? AND revision=? AND invalid_ms IS NULL',
    memoryId, revision,
  );
  return groups.some((g) => {
    const members = db.all<{ event_id: number; role: string }>(
      'SELECT event_id, role FROM memory_evidence_members WHERE memory_id=? AND revision=? AND group_key=?',
      memoryId, revision, g.group_key,
    );
    // S5-M2 T13：证据变化后重新评估——幸存的证据组若不再含真人 direct/correction，
    // 只剩 support 证据不得继续单独支撑 active 事实（F01 冻结规则）。
    if (!members.some((m) => m.role === 'direct' || m.role === 'correction')) return false;
    return members.length > 0 && members.every((m) => db.get(
      'SELECT 1 FROM events WHERE id=? AND is_current=1 AND (extract_error IS NULL OR extract_error NOT LIKE ?)',
      m.event_id, `${REVOKED_MARK}%`,
    ) !== undefined);
  });
}

/**
 * A10：来源时序核对。返回给定事件集合中可用的最大发生时间；没有任何事件带 occurred_ms 时返回 null
 * （发生时间未知，不允许据此把旧证据当作比现有事实更新）。
 */
function maxOccurredMs(db: DbAdapter, eventIds: number[]): number | null {
  if (eventIds.length === 0) return null;
  let max: number | null = null;
  for (const id of eventIds) {
    const row = db.get<{ occurred_ms: number | null }>('SELECT occurred_ms FROM events WHERE id=?', id);
    if (row?.occurred_ms == null) continue;
    max = max === null ? row.occurred_ms : Math.max(max, row.occurred_ms);
  }
  return max;
}

/** A10：目标记忆当前 revision 全部来源事件 ID。 */
function currentBasisEventIds(db: DbAdapter, memoryId: string, revision: number): number[] {
  return db
    .all<{ event_id: number }>('SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?', memoryId, revision)
    .map((r) => r.event_id);
}

function normalizeForCompare(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * S5-M2 T14：稳定冲突身份。
 * 同一 (作用域, 主体, 现行正文, 候选正文) 组合在任意时刻、任意导入顺序下得到同一个键，
 * 因此重复导入不会制造新的冲突实例。键只做身份计算，不含时间戳与随机 ID。
 * 持久化（冲突表/冲突状态）属于 migration 005 范围，未经确认不实施。
 */
export function conflictKey(
  scope: string,
  scopeId: string,
  subjectKey: string,
  activeText: string,
  candidateText: string,
): string {
  const payload = [scope, scopeId, subjectKey, normalizeForCompare(activeText), normalizeForCompare(candidateText)].join('\u0000');
  return `ck-${createHash('sha256').update(payload).digest('hex').slice(0, 32)}`;
}

/**
 * §4.2 提交自动候选（在 D3 完成事务内调用）。
 * 结构、逐字证据、版本、权限与明显冲突在此验证；自然语言事实真假由提取质量集评价。
 */
export function commitCandidates(
  db: DbAdapter,
  store: Store,
  candidates: MemoryCandidate[],
  ctx: CandidateContext,
): CandidateOutcome[] {
  const now = ctx.nowMs ?? Date.now();
  const outcomes: CandidateOutcome[] = [];
  let changed: boolean = false;

  /**
   * S5-M2.1 D02/D03：候选事实时间的确定性标注。
   * 时间来源一律记为 candidate_provided：事实时间只能由候选明确提供，
   * 不得由证据发生时间、接收时间或系统记录时间推断。
   */
  const certaintyOf = (value: number | undefined, evidence: MemoryCandidate['evidence']): TimeCertainty => {
    if (value === undefined) return 'unknown';
    if (evidence === 'explicit') return 'exact';
    if (evidence === 'supported') return 'coarse';
    return 'inferred';
  };

  const writeCandidateVersionState = (
    memoryId: string,
    revision: number,
    cand: MemoryCandidate,
    factStatus: FactStatus,
    changeKind: ChangeKind,
    note?: string,
  ): void => {
    const from = cand.validFromMs ?? null;
    const to = cand.validToMs ?? null;
    writeVersionState(db, {
      memoryId,
      revision,
      factFromMs: from,
      factFromCertainty: certaintyOf(cand.validFromMs, cand.evidence),
      factToMs: to,
      factToCertainty: certaintyOf(cand.validToMs, cand.evidence),
      timeSource: 'candidate_provided',
      timePrecision: cand.validFromMs === undefined && cand.validToMs === undefined ? null : 'ms',
      factStatus,
      recordedMs: now,
      recognizedUntilMs: null,
      changeKind,
      evidenceEventId: cand.sources[0]?.eventId ?? null,
      note: noteWithFactClaim(note ?? null, cand.claim),
      nowMs: now,
    });
    syncCurrentProjection(db, memoryId, revision);
  };

  /**
   * S5-M2 T09：历史事实落库。
   * 状态为 superseded（不进自动召回、不进 FTS），事实区间采用半开语义 [validFrom, validTo)。
   * 记录时间（created_ms/updated_ms）保持「系统何时获知」，与事实时间严格分离。
   */
  const insertHistoricalFact = (
    cand: MemoryCandidate,
    subjectKey: string,
    scopeId: string,
    validFrom: number,
    validTo: number,
    successor?: VersionRef,
  ): string => {
    const id = newId();
    db.run(
      `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
         pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id)
       VALUES(?,?,?,?,?,?,?,'superseded',?,1,0,0,'inferred',1,?,?,?,?,?)`,
      id,
      cand.scope,
      scopeId,
      cand.kind,
      subjectKey,
      cand.text,
      JSON.stringify(cand.keywords),
      cand.evidence,
      validFrom,
      validTo,
      now,
      now,
      cand.sources[0]?.eventId ?? null,
    );
    db.run(
      'INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,?)',
      id, 1, cand.text, cand.reason, now,
    );
    insertSources(db, id, 1, cand.sources, now);
    reindexMemory(db, id);
    // S5-M2.1：历史事实是「曾经成立」的事实，不是当前认识；事实区间完整保存。
    writeCandidateVersionState(id, 1, { ...cand, validFromMs: validFrom, validToMs: validTo }, 'historical', 'historical_insert');
    if (successor !== undefined) {
      // 只有在两端事实区间都已知且候选区间严格更早时，才登记「更早历史」关系。
      recordVersionLink(db, {
        from: { memoryId: id, revision: 1 },
        to: successor,
        linkKind: 'earlier_history',
        certainty: 'confirmed',
        evidenceEventId: cand.sources[0]?.eventId ?? null,
        createdBy: 'commit_candidates',
        nowMs: now,
        note: '候选事实区间严格早于现行事实生效时间',
      });
    }
    changed = true;
    return id;
  };

  /* ---------------- S5-M3.1 D01/D02：事实关系分流与待确认业务路径 ----------------
   * 待确认复用既有待审核结构：status='review' + auto_recall=0（不进自动召回/FTS，
   * memoryEligible 对 review 一律 false）+ 版本状态 pending_confirmation；
   * 与既有记忆的关联经 memory_version_links（duplicate_of / evidence_supported_change，
   * certainty='unknown'）表达，理由写入 link note 与版本状态 note。
   * 只有真实冲突才登记 memory_conflicts，待确认不伪装已确认冲突。
   * 语义相似不自动合并：同义/补充/未知一律待确认，完全相同且无阻断项才自动追加证据。
   */
  // S5-M3.2 F01：生产写入归并接线实体辅助。entityIds 缺省时由
  // assessFactPairWithEntities 从正文消歧（仅 chosen 计已消歧、歧义不强选、
  // pending/推测不参与）；same 只增强相关性，different/ambiguous 进
  // blockers 阻断自动归并，mergeBlockers 硬检查原样保留不降低。
  // 实体表不存在（旧库未迁移）时该函数内部降级为纯文本判定。
  const candidateInput = (cand: MemoryCandidate, subjectKey: string, scopeId: string): FactCandidateInput => ({
    text: cand.text, kind: cand.kind, subjectKey, scope: cand.scope, scopeId,
    keywords: cand.keywords,
    validFromMs: cand.validFromMs ?? null, validToMs: cand.validToMs ?? null,
    ...(cand.claim !== undefined ? { claim: cand.claim } : {}),
    correctionEvidence: cand.sources.some((src) => src.role === 'correction'),
    tentative: cand.evidence === 'tentative',
  });
  const assessAgainst = (row: MemoryRow, cand: MemoryCandidate, subjectKey: string, scopeId: string): FactPairAssessment =>
    decideFactRelation(db, row, candidateInput(cand, subjectKey, scopeId),
      { nowMs: now, sameSubjectKey: row.subject_key === subjectKey }).assessment;

  const pendingLinkKind = (relation: FactRelation): 'duplicate_of' | 'evidence_supported_change' =>
    relation === 'identical' || relation === 'synonymous' || relation === 'derived' ? 'duplicate_of' : 'evidence_supported_change';

  const linkPending = (pendingId: string, related: MemoryRow, assessment: FactPairAssessment): void => {
    recordVersionLink(db, {
      from: { memoryId: pendingId, revision: 1 },
      to: { memoryId: related.id, revision: related.revision },
      linkKind: pendingLinkKind(assessment.relation),
      certainty: 'unknown',
      evidenceEventId: null,
      createdBy: 'commit_candidates_pending',
      nowMs: now,
      note: `pending_relation:${assessment.relation};reasons:${assessment.reasons.join(',')};blockers:${assessment.blockers.join(',')};similarity:${assessment.similarity.toFixed(3)}`,
    });
  };

  /**
   * 防重复待确认：同作用域同规范化正文、同 kind、同有效区间的
   * review 候选只保留一条，新证据追加到它身上。HF5：候选集以
   * (created_ms,id) keyset 分批完整扫描，不先 LIMIT 截断后匹配；
   * 同文不同区间/kind 是不同主张，不得误合并。
   */
  const findPendingDuplicate = (cand: MemoryCandidate, subjectKey: string, scopeId: string): MemoryRow | undefined => {
    let lastCreated = -1;
    let lastId = '';
    for (;;) {
      const rows = db.all<MemoryRow>(
        `SELECT * FROM memories
          WHERE scope=? AND scope_id=? AND status='review' AND (subject_key=? OR text=?)
            AND (created_ms>? OR (created_ms=? AND id>?))
          ORDER BY created_ms ASC, id ASC LIMIT 200`,
        cand.scope, scopeId, subjectKey, cand.text, lastCreated, lastCreated, lastId,
      );
      if (rows.length === 0) return undefined;
      const hit = rows.find((r) => normalizeForCompare(r.text) === normalizeForCompare(cand.text)
        && r.kind === cand.kind
        && (r.valid_from_ms ?? null) === (cand.validFromMs ?? null)
        && (r.valid_to_ms ?? null) === (cand.validToMs ?? null));
      if (hit !== undefined) return hit;
      const last = rows[rows.length - 1] as MemoryRow;
      lastCreated = last.created_ms;
      lastId = last.id;
      if (rows.length < 200) return undefined;
    }
  };

  const createPending = (
    cand: MemoryCandidate,
    subjectKey: string,
    scopeId: string,
    related: MemoryRow,
    assessment: FactPairAssessment,
    opts: { conflict: boolean },
  ): { id: string; deduped: boolean } => {
    const dup = findPendingDuplicate(cand, subjectKey, scopeId);
    if (dup !== undefined) {
      insertSources(db, dup.id, dup.revision, cand.sources, now);
      db.run('UPDATE memories SET updated_ms=? WHERE id=?', now, dup.id);
      // S5-M3.2 A02：待确认的原始关联版本一经固定不得被重复候选改绑。
      // 重复候选可能是在目标已变化（如上海→杭州）后按新版本评估的；此时
      // 追加证据到既有待确认（正文相同，证据仍支持原事实），但绝不新增
      // 指向新版本的 link/conflict，否则关联变歧义、确认时可能误追加。
      const existingRefs = pendingAssociationRefs(db, dup.id, dup.revision);
      const recordedRef = parseRecordedRelatedRef(versionState(db, dup.id, dup.revision)?.note ?? null);
      const fixedRefs = existingRefs.length > 0 ? existingRefs : (recordedRef === null ? [] : [recordedRef]);
      const sameFixedTarget = fixedRefs.length === 1
        && fixedRefs[0]!.memoryId === related.id && fixedRefs[0]!.revision === related.revision;
      if (fixedRefs.length > 0 && !sameFixedTarget) {
        changed = true;
        return { id: dup.id, deduped: true };
      }
      if (opts.conflict) {
        recordConflict(db, {
          scope: cand.scope, scopeId, subjectKey,
          a: { memoryId: related.id, revision: related.revision },
          b: { memoryId: dup.id, revision: dup.revision },
          conflictKind: 'contradictory_fact', nowMs: now,
          evidenceEventId: cand.sources[0]?.eventId ?? null,
          note: `legacy_conflict_key:${conflictKey(cand.scope, scopeId, subjectKey, related.text, cand.text)}`,
        });
      } else {
        linkPending(dup.id, related, assessment);
      }
      changed = true;
      return { id: dup.id, deduped: true };
    }
    const id = newId();
    db.run(
      `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
         pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id)
       VALUES(?,?,?,?,?,?,?,'review',?,1,0,0,'inferred',1,?,?,?,?,?)`,
      id, cand.scope, scopeId, cand.kind, subjectKey, cand.text, JSON.stringify(cand.keywords),
      cand.evidence, cand.validFromMs ?? null, cand.validToMs ?? null, now, now,
      cand.sources[0]?.eventId ?? null,
    );
    db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,?)', id, 1, cand.text, cand.reason, now);
    insertSources(db, id, 1, cand.sources, now);
    writeCandidateVersionState(
      id, 1, cand, 'pending_confirmation', 'initial',
      `pending_relation:${assessment.relation};related:${related.id}#${related.revision};reasons:${assessment.reasons.join(',')};blockers:${assessment.blockers.join(',')}`,
    );
    if (opts.conflict) {
      recordConflict(db, {
        scope: cand.scope, scopeId, subjectKey,
        a: { memoryId: related.id, revision: related.revision },
        b: { memoryId: id, revision: 1 },
        conflictKind: 'contradictory_fact', nowMs: now,
        evidenceEventId: cand.sources[0]?.eventId ?? null,
        note: `legacy_conflict_key:${conflictKey(cand.scope, scopeId, subjectKey, related.text, cand.text)}`,
      });
    } else {
      linkPending(id, related, assessment);
    }
    changed = true;
    return { id, deduped: false };
  };

  /** 纠正/真实变化：以候选正文为既有记忆的下一个版本（复用修订的版本/血缘/投影规则）。 */
  const applyAsNewRevision = (
    existing: MemoryRow,
    cand: MemoryCandidate,
    kind: 'correction' | 'fact_change',
  ): number => {
    const prevState = versionState(db, existing.id, existing.revision);
    const inheritTo = cand.validToMs === undefined && prevState !== undefined && prevState.factToMs !== null;
    const factToMs = cand.validToMs ?? (inheritTo ? (prevState?.factToMs ?? null) : null);
    const { nextRevision } = evolveMemoryToNextRevision(db, {
      existing, text: cand.text, keywordsJson: JSON.stringify(cand.keywords), kind: cand.kind,
      evidence: cand.evidence, sources: cand.sources, reason: cand.reason, nowMs: now,
      factFromMs: cand.validFromMs ?? null,
      factFromCertainty: certaintyOf(cand.validFromMs, cand.evidence),
      factToMs,
      factToCertainty: certaintyOf(factToMs === null ? undefined : factToMs, cand.evidence),
      timeSource: inheritTo ? 'inherited_from_previous_version' : 'candidate_provided',
      timePrecision: inheritTo || cand.validFromMs !== undefined || cand.validToMs !== undefined ? 'ms' : null,
      changeKind: kind === 'correction' ? 'user_correction' : 'fact_change',
      stateNote: kind === 'correction' ? '真人纠正：旧版本为记录错误' : '事实真实变化：新版本自候选事实时间生效',
      claim: cand.claim,
      closeStatus: kind === 'correction' ? 'erroneous' : 'superseded',
      closeNote: 'superseded_by_next_revision',
      linkKind: kind === 'correction' ? 'user_correction' : 'fact_change',
      linkNote: kind === 'correction' ? 'create 候选带真人纠正证据' : '候选事实时间严格晚于现行事实',
      provenanceNote: kind, createdBy: 'commit_candidates',
    });
    changed = true;
    return nextRevision;
  };

  for (const cand of candidates) {
    const base: CandidateOutcome = { subjectKey: cand.subjectKey, action: cand.action, result: 'rejected' };
    // S5-M3.1 D05：逐候选 SAVEPOINT——单个候选的全部写入（记忆/版本/来源/证据组/
    // 血缘/身份/投影/冲突/待确认关联）原子提交或整体回滚，不留半成品；
    // 批次内后续候选能看到先行候选的已提交结果（批次内重复由此收敛）。
    const changedBefore: boolean = changed;
    const outcomesBefore = outcomes.length;
    db.exec('SAVEPOINT umcm_candidate');
    try {
      const subjectKey = normalizeSubjectKey(cand.subjectKey);
      if (cand.text.length === 0 || cand.text.length > MEMORY_TEXT_MAX) throw new Error('text_length');
      assertNoSecrets(cand.text, '记忆正文');
      if (cand.scope === 'global' && cand.scopeId !== '*') throw new Error('scope_id');
      if (cand.scope !== 'global' && cand.scopeId === '*') throw new Error('scope_id');
      // E04：会话身份必须收敛到唯一规范编码，非规范输入不得保存为第二个有效身份
      let candScopeId = cand.scopeId;
      if (cand.scope === 'conversation') {
        const canonical = canonicalConversationScopeId(cand.scopeId);
        if (canonical === null) throw new Error('scope_id');
        candScopeId = canonical;
      }
      // 项目作用域必须有真实绑定；未知项目时宁可留 conversation（§4.1）
      const srcCheck = validateSources(db, store, cand.sources, ctx.allowedEventIds, ctx.sentText);
      if (!srcCheck.ok) throw new Error(srcCheck.reason ?? 'source_invalid');
      try {
        assertMemoryScopeOwnership(db, cand.scope, candScopeId, cand.sources.map((source) => source.eventId));
      } catch (err) {
        throw new Error(err instanceof UmcmError ? `scope_not_owned:${err.message}` : 'scope_not_owned');
      }
      const hasHumanDirect = hasHumanDirectEvidence(cand.sources);
      if (cand.evidence === 'explicit' && !hasHumanDirect) throw new Error('explicit_needs_human_source');
      if (cand.evidence === 'supported' && !hasHumanDirect) throw new Error('supported_needs_human_confirmation');
      // L03/L05：写入前的确定性复核——召回派生内容不得单独成为新增事实的直接证据。
      const indep = hasIndependentDirectEvidence(db, cand.sources);
      if (!indep.ok) throw new Error(indep.reason);
      const ctl = checkCandidateControls(db, store, { scope: cand.scope, scopeId: candScopeId, subjectKey }, cand.sources);
      if (!ctl.allowed) throw new Error(ctl.reason ?? 'control_blocked');

      // S5-M2 T06：候选自带的事实区间必须自洽（半开区间要求起点早于终点）；不自洽一律拒绝，不做修正。
      if (cand.validFromMs !== undefined && cand.validToMs !== undefined && cand.validToMs <= cand.validFromMs) {
        throw new Error('invalid_validity_interval');
      }

      // S5-M3 E06：确定性资格验证——计划/猜测不得被模型升级为已完成事实。
      {
        const quotes = cand.sources.map((src) => src.quote).join('\n');
        const planOrGuess = /(计划|打算|可能|也许|或许|想买|准备买)/.test(quotes);
        const quoteCompleted = /(已经|买了|完成了|更换了|换了|购入)/.test(quotes);
        const candCompleted = /(已经|已购买|买了|完成了|更换了|购入)/.test(cand.text);
        if (planOrGuess && !quoteCompleted && candCompleted) throw new Error('modality_upgrade_plan_to_completed');
      }

      const existing = db.get<MemoryRow>(
        "SELECT * FROM memories WHERE scope=? AND scope_id=? AND subject_key=? AND status='active'",
        cand.scope,
        candScopeId,
        subjectKey,
      );

      if (cand.action === 'create') {
        if (existing !== undefined) {
          // S5-M3.1 D01：先做事实关系判断再分流；mergeBlockers 硬检查不降低，
          // 语义相似（同义/补充）不自动合并，只完全相同且无阻断项自动追加证据。
          const assessment = assessAgainst(existing, cand, subjectKey, candScopeId);
          // 正文完全相同（含以 correction 角色再次引用）是证据补充/角色升级，不制造新版本。
          // S5-M3.2 F01：正文相同但实体不同/歧义时不得借 identicalText 绕过
          // 实体阻断自动追加（同名不同人是不同事实）；其余 identical 语义不变。
          const identicalText = normalizeForCompare(existing.text) === normalizeForCompare(cand.text)
            && !assessment.blockers.includes('disjoint-fact-interval')
            && !assessment.blockers.includes('entity-different')
            && !assessment.blockers.includes('entity-ambiguous');
          if (assessment.autoMergeAllowed || identicalText) {
            const appended = appendEvidenceToVersion(db, { memoryId: existing.id, revision: existing.revision, sources: cand.sources, nowMs: now });
            if (appended.changed) changed = true; // R11 与协作路径共用真实变化判定
            outcomes.push({
              ...base, result: 'appended', memoryId: existing.id, revision: existing.revision,
              reason: `semantic_${identicalText ? 'identical' : assessment.relation}`, relation: identicalText ? 'identical' : assessment.relation,
              relatedMemoryId: existing.id, blockers: assessment.blockers,
              independentEvidence: appended.independentEvidence,
            });
            continue;
          }
          // S5-M2 T09/T10 历史补录：双方事实生效时间均已知、候选严格更早且有真人证据。
          const activeFrom = existing.valid_from_ms;
          const candFrom = cand.validFromMs;
          if (candFrom !== undefined && activeFrom !== null && candFrom < activeFrom && hasHumanDirect) {
            const candTo = cand.validToMs ?? activeFrom;
            if (candTo <= candFrom) throw new Error('invalid_validity_interval');
            const histId = insertHistoricalFact(cand, subjectKey, candScopeId, candFrom, Math.min(candTo, activeFrom), { memoryId: existing.id, revision: existing.revision });
            outcomes.push({
              ...base, result: 'historical', memoryId: histId, revision: 1,
              reason: 'historical_fact_before_active', relation: 'historical_backfill',
              relatedMemoryId: existing.id, blockers: assessment.blockers,
              conflictKey: conflictKey(cand.scope, candScopeId, subjectKey, existing.text, cand.text),
            });
            continue;
          }
          const canReviseExisting = cand.evidence !== 'tentative' && existing.authority !== 'user_confirmed' && hasHumanDirect;
          // RB2-01 同键共用裁决：claim 证明同事实→证据接续；变化/纠正意向
          // 经权限校验后接续；限定并存同键受 active 唯一约束→待确认指引。
          const decision = decideFactRelation(db, existing,
            candidateInput(cand, subjectKey, candScopeId), { nowMs: now, sameSubjectKey: true });
          if (decision.kind === 'same_fact' && decision.provenance !== 'lexical') {
            const appended = appendEvidenceToVersion(db, { memoryId: existing.id, revision: existing.revision, sources: cand.sources, nowMs: now });
            if (appended.changed) changed = true;
            outcomes.push({
              ...base, result: 'appended', memoryId: existing.id, revision: existing.revision,
              reason: 'semantic_same_fact', relation: 'synonymous',
              relatedMemoryId: existing.id, blockers: decision.blockers,
              independentEvidence: appended.independentEvidence,
              code: 'already_active_same_fact', nextStep: 'use_existing', retryable: false,
            });
            continue;
          }
          if (decision.kind === 'coexist') {
            const pending = createPending(cand, subjectKey, candScopeId, existing, assessment, { conflict: false });
            outcomes.push({
              ...base, result: 'review', memoryId: pending.id, revision: 1,
              reason: 'qualified_coexist_needs_distinct_subject_key',
              relation: assessment.relation, relatedMemoryId: existing.id, blockers: decision.blockers,
              code: 'qualified_coexist_needs_distinct_subject_key', nextStep: 'reread', retryable: false,
            });
            continue;
          }
          if ((decision.kind === 'change' || decision.kind === 'correction')
            && decision.provenance !== 'lexical' && canReviseExisting) {
            const revision = applyAsNewRevision(existing, cand,
              decision.kind === 'correction' ? 'correction' : 'fact_change');
            outcomes.push({
              ...base, result: 'revised', memoryId: existing.id, revision,
              reason: decision.kind === 'correction' ? 'user_correction' : 'fact_change',
              relation: decision.kind === 'correction' ? 'correction' : 'fact_change',
              relatedMemoryId: existing.id, blockers: decision.blockers,
              code: decision.code, nextStep: 'none', retryable: false,
            });
            continue;
          }
          // 纠正：候选带真人 correction 证据且证据不早于现行依据（或区间重叠）→ 新版本，旧版本记 erroneous。
          if (assessment.relation === 'correction' && canReviseExisting) {
            const newSourceMs = maxOccurredMs(db, cand.sources.map((src) => src.eventId));
            const basisMs = maxOccurredMs(db, currentBasisEventIds(db, existing.id, existing.revision));
            const overlaps = candFrom === undefined || activeFrom === null || candFrom < (existing.valid_to_ms ?? Number.POSITIVE_INFINITY);
            if (newSourceMs === null || basisMs === null || newSourceMs >= basisMs || overlaps) {
              const revision = applyAsNewRevision(existing, cand, 'correction');
              outcomes.push({ ...base, result: 'revised', memoryId: existing.id, revision, reason: 'user_correction', relation: 'correction', relatedMemoryId: existing.id, blockers: assessment.blockers });
              continue;
            }
          }
          // 真实变化：候选事实时间严格晚于现行事实生效且有真人证据 → 新版本（值级差异由时间证明为变化而非冲突）。
          if (canReviseExisting && candFrom !== undefined && activeFrom !== null && candFrom > activeFrom) {
            const revision = applyAsNewRevision(existing, cand, 'fact_change');
            outcomes.push({ ...base, result: 'revised', memoryId: existing.id, revision, reason: 'fact_change', relation: 'fact_change', relatedMemoryId: existing.id, blockers: assessment.blockers });
            continue;
          }
          // 真实冲突（值/否定/数字等硬阻断且同主体）→ review + 冲突登记；
          // 其余（同义/补充/独立属性/主题相似/未知/无法证明的纠正或变化）→ 待确认，不登记冲突。
          const isConflict = assessment.relation === 'conflict';
          const pending = createPending(cand, subjectKey, candScopeId, existing, assessment, { conflict: isConflict });
          outcomes.push({
            ...base, result: 'review', memoryId: pending.id, revision: 1,
            reason: isConflict ? 'conflicting_active_key' : pending.deduped ? 'pending_confirmation_duplicate' : 'pending_confirmation',
            relation: assessment.relation, relatedMemoryId: existing.id, blockers: assessment.blockers,
            code: existing.authority === 'user_confirmed' ? 'user_confirmed_protected' : decision.code,
            nextStep: existing.authority === 'user_confirmed' ? 'user_decision' : decision.nextStep,
            retryable: false,
            ...(isConflict ? { conflictKey: conflictKey(cand.scope, candScopeId, subjectKey, existing.text, cand.text) } : {}),
          });
          continue;
        }
        // RB2-01 跨 subjectKey 治理：与前台协作共用发现+裁决服务。
        // claim 槽位/related 直达治理表达转换与跨 kind 同槽；词面回退保留
        // 候选路径原口径（synonymous 一律待确认、强冲突不并列、完全相同
        // 且主体相关才追加证据）；独立属性/主题相似/低相似未知独立新建；
        // 历史/临时有界区间不阻断。语义分类不等于修订许可：接续仍须
        // 非 tentative、目标非 user_confirmed、真人 direct 证据。
        {
          const input = candidateInput(cand, subjectKey, candScopeId);
          const discovery = discoverFactCandidates(db, input, {
            include: (row) => memorySuppressionReason(db, store, row as MemoryRow) === null,
          });
          const summary = decideAgainstCandidates(db, discovery, input,
            { nowMs: now, synonymousAlwaysPending: true });
          const top = summary.decision;
          if (top !== null && top.kind !== 'historical_or_temporary') {
            const row = getMemory(db, top.relatedMemoryId) as MemoryRow;
            const assessment = top.assessment;
            const subjectRelated = row.subject_key.includes(subjectKey)
              || subjectKey.includes(row.subject_key);
            if (top.kind === 'same_fact'
              && (top.provenance !== 'lexical'
                || (assessment.autoMergeAllowed && subjectRelated))) {
              const appended = appendEvidenceToVersion(db, { memoryId: row.id, revision: row.revision, sources: cand.sources, nowMs: now });
              if (appended.changed) changed = true;
              outcomes.push({
                ...base, result: 'appended', memoryId: row.id, revision: row.revision,
                reason: `semantic_${assessment.relation}`, relation: assessment.relation,
                relatedMemoryId: row.id, blockers: top.blockers,
                independentEvidence: appended.independentEvidence,
                code: 'already_active_same_fact', nextStep: 'use_existing', retryable: false,
              });
              continue;
            }
            const canRevise = cand.evidence !== 'tentative'
              && row.authority !== 'user_confirmed' && hasHumanDirect;
            if ((top.kind === 'change' || top.kind === 'correction')
              && top.provenance !== 'lexical' && canRevise && !summary.ambiguousTarget) {
              const revision = applyAsNewRevision(row, cand,
                top.kind === 'correction' ? 'correction' : 'fact_change');
              outcomes.push({
                ...base, result: 'revised', memoryId: row.id, revision,
                reason: top.kind === 'correction' ? 'user_correction' : 'fact_change',
                relation: top.kind === 'correction' ? 'correction' : 'fact_change',
                relatedMemoryId: row.id, blockers: top.blockers,
                code: top.code, nextStep: 'none', retryable: false,
              });
              continue;
            }
            const isConflict = assessment.relation === 'conflict'
              || top.code === 'conflicting_active_fact';
            const pending = createPending(cand, subjectKey, candScopeId, row, assessment,
              { conflict: isConflict });
            outcomes.push({
              ...base, result: 'review', memoryId: pending.id, revision: 1,
              reason: isConflict ? 'conflicting_active_key'
                : pending.deduped ? 'pending_confirmation_duplicate' : 'pending_confirmation',
              relation: assessment.relation, relatedMemoryId: row.id,
              blockers: top.blockers,
              code: row.authority === 'user_confirmed' ? 'user_confirmed_protected' : top.code,
              nextStep: row.authority === 'user_confirmed' || summary.ambiguousTarget
                ? 'user_decision' : top.nextStep,
              retryable: false,
              ...(isConflict ? { conflictKey: conflictKey(cand.scope, candScopeId, subjectKey, row.text, cand.text) } : {}),
            });
            continue;
          }
          if (top === null && (summary.insufficientDiscovery
            || (cand.claim !== undefined && summary.targetUnverifiable !== null))) {
            // 发现截断判断不充分：落待确认，不把未找到当已证明无冲突。
            const id = newId();
            db.run(
              `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
                 pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id)
               VALUES(?,?,?,?,?,?,?,'review',?,1,0,0,'inferred',1,?,?,?,?,?)`,
              id, cand.scope, candScopeId, cand.kind, subjectKey, cand.text,
              JSON.stringify(cand.keywords), cand.evidence,
              cand.validFromMs ?? null, cand.validToMs ?? null, now, now,
              cand.sources[0]?.eventId ?? null,
            );
            db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,?)',
              id, 1, cand.text, cand.reason, now);
            insertSources(db, id, 1, cand.sources, now);
            reindexMemory(db, id);
            const code = summary.targetUnverifiable === 'missing'
              ? 'fact_claim_target_missing'
              : summary.targetUnverifiable === 'not_active'
                ? 'fact_claim_target_not_active'
                : cand.claim !== undefined ? 'fact_claim_insufficient_discovery'
                  : 'fact_relation_insufficient_discovery';
            writeCandidateVersionState(id, 1, cand, 'pending_confirmation', 'initial',
              `pending_relation:${code}`);
            changed = true;
            outcomes.push({
              ...base, result: 'review', memoryId: id, revision: 1,
              reason: code, code, nextStep: 'reread', retryable: false,
            });
            continue;
          }
        }
        // 批次内/重复导入的待确认候选（tentative 等）防重复：同正文 review 已存在则追加证据。
        {
          const dupPending = findPendingDuplicate(cand, subjectKey, candScopeId);
          if (dupPending !== undefined) {
            insertSources(db, dupPending.id, dupPending.revision, cand.sources, now);
            db.run('UPDATE memories SET updated_ms=? WHERE id=?', now, dupPending.id);
            changed = true;
            outcomes.push({ ...base, result: 'review', memoryId: dupPending.id, revision: dupPending.revision, reason: 'pending_confirmation_duplicate' });
            continue;
          }
        }
        // RB2-01/HF21-02 时间状态：与显式 create/协作 manage
        // 共用 deriveInitialFactState（计划/不确定待确认、历史
        // 落 superseded 不进自动召回）。
        const claimPlanned = cand.claim?.temporal === 'planned'
          || cand.claim?.temporal === 'uncertain' || cand.claim?.stance === 'uncertain';
        const claimHistorical = cand.claim?.temporal === 'historical';
        const initialState = deriveInitialFactState({
          claim: cand.claim, evidence: cand.evidence,
          validFromMs: cand.validFromMs ?? null,
          validToMs: cand.validToMs ?? null, nowMs: now,
        });
        const status = initialState.rowStatus;
        const id = newId();
        db.run(
          `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
             pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id)
           VALUES(?,?,?,?,?,?,?,?,?,1,0,?,'inferred',1,?,?,?,?,?)`,
          id,
          cand.scope,
          candScopeId,
          cand.kind,
          subjectKey,
          cand.text,
          JSON.stringify(cand.keywords),
          status,
          cand.evidence,
          status === 'active' ? 1 : 0,
          cand.validFromMs ?? null,
          cand.validToMs ?? null,
          now,
          now,
          cand.sources[0]?.eventId ?? null,
        );
        db.run(
          'INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,?)',
          id,
          1,
          cand.text,
          cand.reason,
          now,
        );
        insertSources(db, id, 1, cand.sources, now);
        reindexMemory(db, id);
        writeCandidateVersionState(id, 1, cand,
          initialState.factStatus, initialState.changeKind,
          claimPlanned ? 'pending_relation:planned_fact_not_current' : undefined);
        changed = true;
        outcomes.push({
          ...base,
          result: status === 'active' ? 'created' : claimHistorical ? 'historical' : 'review',
          memoryId: id, revision: 1,
          ...(claimPlanned ? {
            reason: 'planned_fact_not_current', code: 'planned_fact_not_current',
            nextStep: 'user_decision', retryable: false,
          } : {}),
          ...(claimHistorical ? {
            reason: 'historical_fact_recorded', code: 'historical_fact_recorded',
            nextStep: 'none', retryable: false,
          } : {}),
        });
        continue;
      }

      // revise / expire
      const targetId = cand.targetId;
      if (targetId === undefined) throw new Error('target_required');
      const target = getMemory(db, targetId);
      if (target === undefined) throw new Error('target_missing');
      if (target.revision !== cand.expectedRevision) throw new Error('revision_conflict');
      if (target.scope !== cand.scope || target.scope_id !== candScopeId) throw new Error('scope_mismatch');
      if (target.authority === 'user_confirmed') throw new Error('user_confirmed_not_overwritable');
      if (!hasHumanDirect) throw new Error('auto_revise_needs_human_correction');
      // A10：目标主体必须与候选 subjectKey 一致，禁止修订另一主体的记忆
      if (target.subject_key !== subjectKey) throw new Error('subject_key_mismatch');
      if (cand.claim?.relatedMemoryId !== undefined
        && cand.claim.relatedMemoryId !== target.id) throw new Error('fact_claim_target_mismatch');
      // A10：不确定的推断不得自动覆盖 active 记忆（tentative 只能新建为 review）
      if (cand.evidence === 'tentative') throw new Error('tentative_cannot_modify_active');
      // A10：核对可信来源时序——发生时间未知或早于现有依据时，一律不得自动覆盖较新的记忆
      const newSourceMs = maxOccurredMs(db, cand.sources.map((s) => s.eventId));
      if (newSourceMs === null) throw new Error('source_time_unknown');
      const basisEventIds = currentBasisEventIds(db, target.id, target.revision);
      const basisMs = maxOccurredMs(db, basisEventIds);
      let correctionOfSamePeriod = false;
      if (basisMs !== null && newSourceMs < basisMs) {
        // S5-M2.1 T01：证据时间更早时，按事实时间与变更类型分流，不再只看证据时间。
        const targetFrom = target.valid_from_ms;
        const targetTo = target.valid_to_ms;
        const candFrom = cand.validFromMs;
        const candTo = cand.validToMs;
        if (candFrom !== undefined && targetFrom !== null && candFrom < targetFrom) {
          // 事实区间严格更早：按历史事实落库（superseded + 区间），不改写现行事实。
          const histTo = candTo ?? targetFrom;
          if (histTo <= candFrom) throw new Error('invalid_validity_interval');
          const histId = insertHistoricalFact(cand, subjectKey, candScopeId, candFrom, Math.min(histTo, targetFrom), { memoryId: target.id, revision: target.revision });
          outcomes.push({
            ...base,
            result: 'historical',
            memoryId: histId,
            revision: 1,
            reason: 'historical_fact_before_target',
            conflictKey: conflictKey(cand.scope, candScopeId, subjectKey, target.text, cand.text),
          });
          continue;
        }
        // 候选事实区间与现行事实区间重叠，且候选带真人纠正证据：
        // 这是对同一时期记录的纠正，不是另一段真实历史。
        const overlaps =
          candFrom !== undefined &&
          (targetTo === null || candFrom < targetTo) &&
          (candTo === undefined || targetFrom === null || targetFrom < candTo);
        if (overlaps && cand.sources.some((src) => src.role === 'correction')) {
          correctionOfSamePeriod = true;
        } else {
          // 事实时间未知或无法证明重叠：维持冻结的 stale_evidence 拒绝，不猜测新旧。
          throw new Error('stale_evidence');
        }
      }

      if (cand.action === 'expire') {
        const expiredAt = cand.validToMs ?? now;
        db.run("UPDATE memories SET status='expired', valid_to_ms=?, updated_ms=? WHERE id=?", expiredAt, now, target.id);
        reindexMemory(db, target.id);
        // S5-M2.1：到期只结束事实区间与当前认可，不新增版本，不改变记录时间。
        const st = versionState(db, target.id, target.revision);
        if (st !== undefined) {
          writeVersionState(db, {
            memoryId: target.id,
            revision: target.revision,
            factFromMs: st.factFromMs,
            factFromCertainty: st.factFromCertainty,
            factToMs: expiredAt,
            factToCertainty: cand.validToMs === undefined ? 'coarse' : certaintyOf(cand.validToMs, cand.evidence),
            timeSource: st.timeSource === 'unknown' ? 'expire_operation' : st.timeSource,
            timePrecision: st.timePrecision,
            factStatus: 'historical',
            recordedMs: st.recordedMs,
            recognizedUntilMs: now,
            changeKind: 'expire',
            evidenceEventId: cand.sources[0]?.eventId ?? st.evidenceEventId,
            note: 'expire',
            nowMs: now,
          });
          syncCurrentProjection(db, target.id, target.revision);
        }
        changed = true;
        outcomes.push({ ...base, result: 'expired', memoryId: target.id, revision: target.revision });
        continue;
      }

      // S5-M2.1 T01/D02：新版本的起点只使用候选明确给出的事实时间，不继承、不推断。
      // 终点若候选未提供且旧版本已知，则沿用旧版本的失效时间（time_source 标注为继承）：
      // 已知的事实失效时间不得因一次正文修订而被静默丢弃，否则会让已失效事实重新生效。
      // S5-M3.2 A04：落库收敛到 evolveMemoryToNextRevision 单一演进实现。
      const prevState = versionState(db, target.id, target.revision);
      const inheritTo = cand.validToMs === undefined && prevState !== undefined && prevState.factToMs !== null;
      const factToMs = cand.validToMs ?? (inheritTo ? (prevState?.factToMs ?? null) : null);
      const { nextRevision } = evolveMemoryToNextRevision(db, {
        existing: target, text: cand.text, keywordsJson: JSON.stringify(cand.keywords), kind: cand.kind,
        evidence: cand.evidence, sources: cand.sources, reason: cand.reason, nowMs: now,
        factFromMs: cand.validFromMs ?? null,
        factFromCertainty: certaintyOf(cand.validFromMs, cand.evidence),
        factToMs,
        factToCertainty: certaintyOf(factToMs === null ? undefined : factToMs, cand.evidence),
        timeSource: inheritTo ? 'inherited_from_previous_version' : 'candidate_provided',
        timePrecision: inheritTo || cand.validFromMs !== undefined || cand.validToMs !== undefined ? 'ms' : null,
        changeKind: correctionOfSamePeriod ? 'user_correction' : 'revise',
        stateNote: correctionOfSamePeriod
          ? '同事实区间的真人纠正：旧版本为记录错误'
          : inheritTo ? '事实失效时间继承自上一版本' : null,
        claim: cand.claim,
        // 旧版本停止作为当前认识；纠正场景下旧版本是记录错误，不是一段真实历史。
        closeStatus: correctionOfSamePeriod ? 'erroneous' : 'superseded',
        closeNote: 'superseded_by_next_revision',
        linkKind: correctionOfSamePeriod ? 'user_correction' : 'revises',
        linkNote: correctionOfSamePeriod ? '同一事实区间内的真人纠正' : '同记忆的下一个版本',
        provenanceNote: correctionOfSamePeriod ? 'user_correction' : 'revise',
        createdBy: 'commit_candidates',
      });
      changed = true;
      outcomes.push({ ...base, result: 'revised', memoryId: target.id, revision: nextRevision });
    } catch (err) {
      try { db.exec('ROLLBACK TO umcm_candidate'); } catch { /* 回滚失败保留原始错误 */ }
      changed = changedBefore;
      outcomes.length = outcomesBefore;
      const reason = err instanceof UmcmError ? err.message : err instanceof Error ? err.message : 'invalid';
      outcomes.push({ ...base, result: 'rejected', reason });
    } finally {
      try { db.exec('RELEASE umcm_candidate'); } catch { /* 无活动 savepoint 时忽略 */ }
    }
  }

  if (changed) {
    store.bumpMemoryRevision();
    // M4.2 F03：自动提取写同事务传播归纳失效（调用方事务内）。
    try {
      const { propagateObservationChange } = require('./observation') as typeof import('./observation');
      propagateObservationChange(db, store, {
        memoryIds: outcomes.map((o) => o.memoryId).filter((x): x is string => typeof x === 'string'),
        reason: 'source_changed', nowMs: now,
      });
    } catch { /* 旧库无归纳表跳过 */ }
  }
  return outcomes;
}

/* ------------------------------ 显式写入（CLI / 宿主工具） ------------------------------ */

export type UpdateContext = {
  owner: boolean; nowMs?: number;
  /** HF14-01 HTTP 恒传入；明确控制非 global 须 caller 真实绑定。 */
  governance?: GovernanceContext;
  /**
   * HF16-01 版本化治理写 envelope 注入的目标授权上下文（与请求内
   * targetAuthorization 同一合同；两者同时存在必须完全一致）。
   * HTTP 层须先经 parseTargetAuthorization 严格解析再注入。
   */
  targetAuthorization?: TargetAuthorization;
};

export type MemoryUpdateReceipt = {
  action: string;
  memoryId?: string;
  revision?: number;
  state?: string;
  controlId?: string;
  replayed: boolean;
};

function assertAuthorized(req: MemoryUpdateRequest, ctx: UpdateContext): void {
  if (ctx.owner) return;
  if (req.userAuthorized !== true) {
    throw new UmcmError('UNAUTHORIZED', '显式记忆控制需要真实用户授权或所有者 CLI');
  }
}

/* ---------------- HF16-01 目标授权快照（写事务内最终裁决） ---------------- */

function canonicalScopeIdOf(scope: string, scopeId: string): string {
  return scope === 'conversation'
    ? (canonicalConversationScopeId(scopeId) ?? scopeId) : scopeId;
}

function targetAuthMismatch(what: string): UmcmError {
  return new UmcmError(
    'UNAUTHORIZED',
    `target_authorization_mismatch：目标授权上下文与请求不一致（${what}），未执行明确记忆控制（零写入）。`,
    'target_authorization_mismatch',
  );
}

function upgradeRequired(): UmcmError {
  return new UmcmError(
    'CAPABILITY_UNSUPPORTED',
    'upgrade_required：旧 Adapter 高风险明确控制缺少目标级授权证明'
    + '（targetAuthorization），新 Core 不按普通授权短语放行（零写入）；'
    + '请升级 Adapter 与 Core 至一致版本后重试，或由所有者 CLI 执行。'
    + 'legacy userAuthorized=true 不等价于目标级证明。',
    'upgrade_required',
  );
}

function targetSnapshotConflict(what: string): UmcmError {
  return new UmcmError(
    'OPERATION_CONFLICT',
    `target_snapshot_conflict：目标${what}已变化，与授权时核验快照不一致，`
    + '未执行明确记忆控制（零写入）；请重读目标后由用户重新明确授权。',
    'target_snapshot_conflict',
  );
}

/**
 * 有效 targetAuthorization：请求内与 envelope 注入二选一或完全一致；
 * 注入值再经严格解析（不信任类型断言）。结构一致性（动作/目标/
 * scope/版本/真人事件身份与请求及 caller 的对应）在重放判定前
 * 核验——先授权、后重放，伪造/错绑上下文不得读回已有回执。
 */
function effectiveTargetAuthorization(
  req: MemoryUpdateRequest,
  ctx: UpdateContext,
): TargetAuthorization | undefined {
  const fromReq = req.targetAuthorization === undefined
    ? undefined : parseTargetAuthorization(req.targetAuthorization);
  const fromCtx = ctx.targetAuthorization === undefined
    ? undefined : parseTargetAuthorization(ctx.targetAuthorization);
  if (fromReq !== undefined && fromCtx !== undefined
    && JSON.stringify(fromReq) !== JSON.stringify(fromCtx)) {
    throw targetAuthMismatch('请求内与 envelope 注入不一致');
  }
  const ta = fromCtx ?? fromReq;
  if (ta === undefined) return undefined;
  if (ta.action !== req.action) throw targetAuthMismatch('action');
  if (ta.scope !== req.scope
    || canonicalScopeIdOf(ta.scope, ta.scopeId) !== canonicalScopeIdOf(req.scope, req.scopeId)) {
    throw targetAuthMismatch('scope/scopeId');
  }
  if ((req.action === 'revise' || req.action === 'forget')
    && (ta.targetId !== req.targetId || ta.expectedRevision !== req.expectedRevision)) {
    throw targetAuthMismatch('targetId/expectedRevision');
  }
  if (req.action === 'release' && ta.controlId !== req.controlId) {
    throw targetAuthMismatch('controlId');
  }
  if (ta.humanEventRef !== undefined) {
    if (ta.humanEventRef.sourceId !== req.sourceId) {
      throw targetAuthMismatch('humanEventRef.sourceId');
    }
    if (req.callerContext !== undefined
      && ta.humanEventRef.conversationId !== req.callerContext.conversationId) {
      throw targetAuthMismatch('humanEventRef.conversationId 与 caller 不一致');
    }
  }
  return ta;
}

/**
 * 新执行（非准确重放）的快照重核，必须在 applyMemoryUpdate 的
 * 同一个 DB transaction 内、业务写之前调用：真实目标/控制记录的
 * revision/authority/scope/subject 与授权快照逐项比对，epoch 与
 * 当前 restoreEpoch 比对。普通目标在核验后被提升为
 * user_confirmed（哪怕 revision 未变）即快照冲突，不得以原
 * ordinary 授权覆盖。真人事件行若已摄入须为 human 且 turn 一致；
 * 尚未摄入（异步采集）不单独阻断——授权声明的可信性来自已认证
 * Adapter，事件身份已在结构层与 source/caller 绑定，事实证据
 * 仍由 evidenceRefs 独立校验。
 */
function assertTargetSnapshot(
  db: DbAdapter,
  store: Store,
  req: MemoryUpdateRequest,
  ta: TargetAuthorization,
): void {
  if (ta.restoreEpoch !== store.restoreEpoch()) {
    throw new UmcmError(
      'EPOCH_MISMATCH',
      'target_epoch_mismatch：授权时核验的恢复代次与当前代次不一致，'
      + '未执行明确记忆控制（零写入）；请重新对账后重读目标再授权。',
      'target_epoch_mismatch',
    );
  }
  const ref = ta.humanEventRef;
  if (ref?.eventKey !== undefined) {
    const ev = db.get<{ actor: string; turn_key: string | null }>(
      'SELECT actor, turn_key FROM events WHERE source_id=? AND conversation_id=? AND event_key=?',
      ref.sourceId, ref.conversationId, ref.eventKey,
    );
    if (ev !== undefined && ev.actor !== 'human') {
      throw targetAuthMismatch('humanEventRef 不是真人事件');
    }
    if (ev !== undefined && ref.turnKey !== undefined
      && ev.turn_key !== null && ev.turn_key !== ref.turnKey) {
      throw targetAuthMismatch('humanEventRef.turnKey');
    }
  }
  if (req.action === 'release') {
    const control = db.get<{
      scope: string; scope_id: string; state: string; created_generation: number | null;
    }>(
      'SELECT scope, scope_id, state, created_generation FROM memory_controls WHERE id=?',
      req.controlId as string,
    );
    if (control === undefined) throw new UmcmError('NOT_FOUND', '控制记录不存在');
    if (control.scope !== ta.scope
      || canonicalScopeIdOf(control.scope, control.scope_id)
        !== canonicalScopeIdOf(ta.scope, ta.scopeId)) {
      throw targetSnapshotConflict('控制记录 scope');
    }
    if (ta.controlGeneration !== undefined
      && control.created_generation !== ta.controlGeneration) {
      throw targetSnapshotConflict('控制记录代次');
    }
    if (control.state !== 'blocked' && control.state !== 'released') {
      throw targetSnapshotConflict('控制记录状态');
    }
    return;
  }
  const target = getMemory(db, req.targetId as string);
  if (target === undefined) throw new UmcmError('NOT_FOUND', '记忆不存在');
  if (target.scope !== ta.scope
    || canonicalScopeIdOf(target.scope, target.scope_id)
      !== canonicalScopeIdOf(ta.scope, ta.scopeId)) {
    throw targetSnapshotConflict('scope');
  }
  if (target.revision !== ta.expectedRevision) {
    throw targetSnapshotConflict('revision');
  }
  // 未知 authority 与快照必然不一致（observedAuthority 为已知枚举），
  // 不把未知权威当 ordinary 放行。
  if (target.authority !== ta.observedAuthority) {
    throw targetSnapshotConflict('authority');
  }
  if (ta.subjectKey !== undefined && target.subject_key !== ta.subjectKey) {
    throw targetSnapshotConflict('subjectKey');
  }
}

/**
 * HF19 §4 / HF20 S2 binding assertion：依赖候选集合唯一性的写
 * （targetAuthorization v2 + bindingCondition），在
 * applyMemoryUpdate 同一 SQLite 写事务内、任何新 revision/控制
 * 记录/mutation/成功回执之前，以与授权时严格读完全相同的
 * strict any 并集谓词/过滤/规范化（resolveStrictMemoryIdentity
 * kind='any'：exact subject ∪ exact full text，同 strictTrim/
 * variants、governance 可见 scope + scopeHint、active、控制
 * 抑制、RAW_LIMIT 截断 unavailable）重新解析候选集合。
 * HF20 安全收紧：不再按 bc.mode 收窄到 exact_text/exact_subject
 * 一类——mode 只是获准匹配证据类别，不能缩小复核范围；旧 v2
 * 两种 mode 的 wire 形式不变、均按 any 并集复核。结果必须
 * status=unique 且 candidateCount=1，且 ID/scope/scopeId/
 * revision/authority/subjectKey（已提供时）/restoreEpoch 与
 * 授权快照全字段相符（assertTargetSnapshot 同事务另行核验）；
 * ambiguous/unavailable/not_found/快照变化抛结构化
 * OPERATION_CONFLICT（target_ambiguous /
 * target_verification_unavailable / target_binding_conflict）
 * 零副作用拒绝。完全精确稳定 ID 等不依赖候选集合的路径不
 * 携带 bindingCondition，不扫描无关候选、不被无关新增误拒。
 * 已实际提交相同 operationId 的精确重放不调用本断言（调用方以
 * replayCandidate 跳过）：授权结构一致性仍在重放前核验，已变化的
 * 候选集合不阻止合法对账；新 operationId 不得伪装重放。
 */
function assertBindingCondition(
  db: DbAdapter,
  store: Store,
  ta: TargetAuthorization,
  governance: GovernanceContext | undefined,
): void {
  const bc = ta.bindingCondition;
  if (bc === undefined) return;
  // HF26 S2：semantic_time_unique 以语义候选并集（同谓词/旧值
  // ∪ 本人同槽额外陈述 ∪ 同 subjectKey）同集复查；exact 两
  // mode 保持 HF20 any 并集。读与写同一入口、同一谓词。
  const result = bc.mode === 'semantic_time_unique' && bc.semantic !== undefined
    ? resolveSemanticTimeIdentity(db, store, {
      semantic: bc.semantic,
      scopeHint: bc.scopeHint,
      governance,
    })
    : resolveStrictMemoryIdentity(db, store, {
      slot: bc.slot,
      scopeHint: bc.scopeHint,
      governance,
      // HF20 S2：两 mode 均按授权读的 any 并集复核，不按 mode 收窄。
      kind: 'any',
    });
  const t = result.target;
  const matches = result.status === 'unique' && result.candidateCount === 1
    && t !== undefined
    && t.id === ta.targetId
    && t.scope === ta.scope
    && canonicalScopeIdOf(t.scope, t.scopeId) === canonicalScopeIdOf(ta.scope, ta.scopeId)
    && t.revision === ta.expectedRevision
    && t.authority === ta.observedAuthority
    && (ta.subjectKey === undefined || t.subjectKey === ta.subjectKey)
    && t.restoreEpoch === ta.restoreEpoch;
  if (matches) return;
  const token = result.status === 'ambiguous'
    ? 'target_ambiguous'
    : result.status === 'unavailable'
      ? 'target_verification_unavailable'
      : 'target_binding_conflict';
  throw new UmcmError(
    'OPERATION_CONFLICT',
    `${token}：提交时严格候选集合已不唯一或与授权目标不一致`
    + `（status=${result.status}, candidateCount=${result.candidateCount}），`
    + '未执行明确记忆控制（零写入）；请重读候选后由用户明确选择目标再授权。',
    token,
  );
}

function resolveEvidence(
  db: DbAdapter,
  store: Store,
  refs: MemoryEvidenceRef[] | undefined,
): { sources: MemorySourceRef[]; sourceRequired: number } {
  if (refs === undefined || refs.length === 0) return { sources: [], sourceRequired: 0 };
  const sources: MemorySourceRef[] = refs.map((r) => ({ eventId: r.eventId, quote: r.quote ?? '', role: r.role }));
  const check = validateSources(db, store, sources, undefined);
  if (!check.ok) throw invalid(`evidenceRefs 校验失败：${check.reason}`);
  // F01：显式写入与自动候选使用同一规则——只有 support 证据不得生成 active 事实。
  if (!hasHumanDirectEvidence(sources)) {
    throw invalid('evidenceRefs 校验失败：缺少真人 direct/correction 来源，support 证据不能单独支撑记忆');
  }
  // L03/L05：显式写入与自动候选使用同一规则——召回派生内容不得单独作为直接证据。
  const indep = hasIndependentDirectEvidence(db, sources);
  if (!indep.ok) {
    throw invalid('evidenceRefs 校验失败：直接证据全部派生自召回内容，召回派生内容不能单独支撑记忆');
  }
  return { sources, sourceRequired: 1 };
}

/**
 * §4.2/§4.3/§10.1 显式 create/revise/forget/release。
 * 直接控制优先于自动提取；不等待付费模型；成功提交才可回复「已记下/已忘记」。
 */
export function applyMemoryUpdate(
  db: DbAdapter,
  store: Store,
  req: MemoryUpdateRequest,
  ctx: UpdateContext,
): MemoryUpdateReceipt {
  assertAuthorized(req, ctx);
  // E04：会话身份在进入任何比较与写入前收敛为唯一规范编码
  if (req.scope === 'conversation') {
    const canonical = canonicalConversationScopeId(req.scopeId);
    if (canonical === null) throw invalid('scopeId 必须是对话身份 ["sourceId","conversationId"]');
    req = { ...req, scopeId: canonical };
  }
  // A04：带事件证据的写入必须核对恢复代次（过期代次不得错误引用当前数据库中的其他事件）
  assertEvidenceEpoch(store, req.restoreEpoch, req.evidenceRefs, { trusted: ctx.owner === true });
  const now = ctx.nowMs ?? Date.now();
  const hash = requestHash({
    a: req.action,
    s: req.scope,
    sid: req.scopeId,
    t: req.targetId,
    r: req.expectedRevision,
    k: req.subjectKey,
    kind: req.kind,
    text: req.text,
    kw: req.keywords,
    p: req.pinned,
    ar: req.autoRecall,
    vf: req.validFromMs,
    vt: req.validToMs,
    ev: req.evidenceRefs,
    claim: req.claim,
    c: req.controlId,
  });

  // HF8-01 显式 revise 同事务结清的精确候选（供归纳失效传播；重放不执行 fn 故为空）。
  let closedPendingIds: string[] = [];
  return db.transaction((): MemoryUpdateReceipt => {
    // HF14-01 明确控制同治理门禁（事务内、幂等重放前）：声明 scope、
    // target 与 control 的真实 scope 逐一核验；userAuthorized 短语
    // 授权不替代项目绑定，global/owner 保持。未传 governance 且带
    // callerContext 时按未核验 adapter 处理。
    const governance: GovernanceContext | undefined = ctx.governance
      ?? (req.callerContext !== undefined
        ? { principal: 'adapter', caller: { ...req.callerContext, trusted: false } }
        : undefined);
    const govAccess = resolveGovernanceAccess(db, governance);
    assertGovernScope(govAccess, req.scope, req.scopeId, '明确用户控制');
    if (req.targetId !== undefined) {
      const target = getMemory(db, req.targetId);
      if (target !== undefined) {
        assertGovernScope(govAccess, target.scope, target.scope_id, '明确用户控制');
      }
    }
    if (req.controlId !== undefined) {
      const control = db.get<{ scope: string; scope_id: string }>(
        'SELECT scope,scope_id FROM memory_controls WHERE id=?', req.controlId);
      if (control !== undefined) {
        assertGovernScope(govAccess, control.scope, control.scope_id, '明确用户控制');
      }
    }
    // HF16-01 目标授权门禁（同事务、幂等重放前）：先核验可信
    // caller/治理 scope（上）与 targetAuthorization 结构一致性，
    // 再判定准确重放。已提交同 operationId 同业务内容的准确重放
    // 返回已有回执，不以当前 revision/authority 推断首次未提交、
    // 不新增 revision；同 opId 异内容仍由 runOperation 冲突裁决。
    // 非重放的新执行：携证明者按真实 DB 快照重核；老 Adapter
    // 高风险控制（protected revise/forget/release）缺证明明确
    // upgrade_required，legacy userAuthorized 不等价；老 Adapter
    // 普通（inferred）非保护 revise 与 owner CLI 保持既有合同。
    const targetAuthorization = effectiveTargetAuthorization(req, ctx);
    const existingMutation = db.get<{ request_sha256: string }>(
      'SELECT request_sha256 FROM mutations WHERE source_id=? AND operation_id=?',
      req.sourceId,
      req.operationId,
    );
    const replayCandidate = existingMutation !== undefined
      && existingMutation.request_sha256 === hash;
    if (!replayCandidate && req.action !== 'create') {
      if (targetAuthorization !== undefined) {
        assertTargetSnapshot(db, store, req, targetAuthorization);
        // HF19 §4：新提交才执行集合断言（同事务、业务写前）；
        // 精确重放（replayCandidate）跳过，已变化集合不阻止对账。
        assertBindingCondition(db, store, targetAuthorization, governance);
      } else if (!ctx.owner) {
        if (req.action === 'forget' || req.action === 'release') {
          throw upgradeRequired();
        }
        const target = getMemory(db, req.targetId as string);
        if (target !== undefined && target.authority !== 'inferred') {
          throw upgradeRequired();
        }
      }
    }
    const { receipt, replayed } = runOperation(
      db,
      req.sourceId,
      req.operationId,
      `memory.${req.action}`,
      hash,
      (): OperationReceipt => {
        if (req.action === 'create' || req.action === 'revise') assertMemoryScopeOwnership(db, req.scope, req.scopeId, (req.evidenceRefs ?? []).map((r) => r.eventId));
        if (req.action === 'create') {
          const subjectKey = normalizeSubjectKey(req.subjectKey as string);
          const text = req.text as string;
          if (text.length > MEMORY_TEXT_MAX) throw invalid(`记忆正文超过 ${MEMORY_TEXT_MAX} 字符上限`);
          assertNoSecrets(text, '记忆正文');
          const validFrom = req.validFromMs ?? null;
          const validTo = req.validToMs ?? null;
          if (validFrom !== null && validTo !== null && validFrom > validTo) throw invalid('validFromMs 不得晚于 validToMs');
          // HF21-02：显式 create 与协作 manage/候选共用初始时间
          // 状态判定。historical 落 superseded/historical/
          // historical_insert/autoRecall=0，planned/uncertain 落
          // review/pending_confirmation；authority=user_confirmed
          // 只证明来源权威，不把历史/计划升为当前事实。时间未知
          // 保持 null，不补当前时间或结束日。
          const initialState = deriveInitialFactState({
            claim: req.claim, evidence: 'explicit',
            validFromMs: validFrom, validToMs: validTo, nowMs: now,
          });
          // F05：被控制生命周期抑制的残留行（例如从旧备份恢复回来的记录）不再构成「同 key 已存在」冲突，
          // 否则恢复旧备份会反过来阻止 release 之后合法重建。
          // HF21-02：同 key 已有 current 时新 historical/pending
          // 不覆盖也不丢失——非 active 新行与现行行并存保存历史，
          // 只有拟落 active 的新行才与同 key active 冲突。
          const dup = initialState.rowStatus !== 'active' ? undefined : db
            .all<{ id: string; scope: string; scope_id: string; subject_key: string; text: string; control_generation: number | null }>(
              "SELECT id, scope, scope_id, subject_key, text, control_generation FROM memories WHERE scope=? AND scope_id=? AND subject_key=? AND status='active'",
              req.scope,
              req.scopeId,
              subjectKey,
            )
            .find((row) => memorySuppressionReason(db, store, row) === null);
          if (dup !== undefined) throw new UmcmError('OPERATION_CONFLICT', '同 scope/key 已存在 active 记忆');
          const { sources, sourceRequired } = resolveEvidence(db, store, req.evidenceRefs);
          // F05/E06：显式写入使用 explicit 生命周期——blocked 一律拒绝；
          // released 允许所有者/真实用户重新建立独立手工记忆，但引用受控旧来源仍然拒绝。
          const controlCheck = checkWriteControls(db, store, { scope: req.scope, scopeId: req.scopeId, subjectKey }, sources, 'explicit');
          if (!controlCheck.allowed) {
            throw new UmcmError('OPERATION_CONFLICT', `来源受遗忘控制约束：${controlCheck.reason ?? 'control_blocked'}`);
          }
          const id = newId();
          // 非当前事实不因 explicit pinned/autoRecall=true 重新
          // 视为当前：historical/pending 行 pinned/auto_recall
          // 恒 0；ended_interval 保持既有 autoRecall 偏好列口径，
          // 当前资格由事实区间过滤。
          const currentRow = initialState.rowStatus === 'active';
          db.run(
            `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
               pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id,control_generation)
             VALUES(?,?,?,?,?,?,?,?, 'explicit',1,?,?,'user_confirmed',?,?,?,?,?,?,?)`,
            id,
            req.scope,
            req.scopeId,
            req.kind as string,
            subjectKey,
            text,
            JSON.stringify(req.keywords ?? []),
            initialState.rowStatus,
            currentRow && req.pinned === true ? 1 : 0,
            currentRow && req.autoRecall !== false ? 1 : 0,
            sourceRequired,
            validFrom,
            validTo,
            now,
            now,
            sources[0]?.eventId ?? null,
            // F05：记录建立时的控制代次，恢复旧备份时据此判定该记录是否可能早于 release
            currentControlGeneration(db, store),
          );
          db.run(
            'INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,?)',
            id,
            1,
            text,
            req.reason ?? 'user_explicit',
            now,
          );
          insertSources(db, id, 1, sources, now);
          reindexMemory(db, id);
          // S5-M2.1 D02：显式写入同样必须产生版本级时间状态，权威数据不在 memories 行上。
          writeVersionState(db, {
            memoryId: id,
            revision: 1,
            factFromMs: validFrom,
            factFromCertainty: validFrom === null ? 'unknown' : 'exact',
            factToMs: validTo,
            factToCertainty: validTo === null ? 'unknown' : 'exact',
            timeSource: 'user_explicit',
            timePrecision: validFrom === null && validTo === null ? null : 'ms',
            factStatus: initialState.factStatus,
            recordedMs: now,
            recognizedUntilMs: null,
            changeKind: initialState.changeKind,
            evidenceEventId: sources[0]?.eventId ?? null,
            note: noteWithFactClaim(req.reason ?? 'user_explicit', req.claim),
            nowMs: now,
          });
          syncCurrentProjection(db, id, 1);
          store.bumpMemoryRevision();
          // receipt state 如实反映落库行状态，不以 active 掩盖
          // historical/pending。
          return { action: 'create', memoryId: id, revision: 1, state: initialState.rowStatus };
        }

        if (req.action === 'revise') {
          const target = getMemory(db, req.targetId as string);
          if (target === undefined) throw new UmcmError('NOT_FOUND', '记忆不存在');
          if (target.scope !== req.scope || target.scope_id !== req.scopeId) throw invalid('scope/scopeId 与原条目不匹配');
          if (target.revision !== req.expectedRevision) {
            throw new UmcmError('OPERATION_CONFLICT', 'expectedRevision 与当前 revision 不一致');
          }
          if (target.status !== 'active') throw new UmcmError('OPERATION_CONFLICT', '只有 active 记忆可 revise');
          const text = req.text ?? target.text;
          if (req.text !== undefined) {
            if (text.length > MEMORY_TEXT_MAX) throw invalid(`记忆正文超过 ${MEMORY_TEXT_MAX} 字符上限`);
            assertNoSecrets(text, '记忆正文');
          }
          const validFrom = req.validFromMs === undefined ? target.valid_from_ms : req.validFromMs;
          const validTo = req.validToMs === undefined ? target.valid_to_ms : req.validToMs;
          if (validFrom !== null && validTo !== null && validFrom > validTo) throw invalid('validFromMs 不得晚于 validToMs');
          const nextRevision = target.revision + 1;
          const { sources } = resolveEvidence(db, store, req.evidenceRefs);
          const controlCheck = checkWriteControls(db, store, { scope: req.scope, scopeId: req.scopeId, subjectKey: target.subject_key }, sources, 'explicit');
          if (!controlCheck.allowed) {
            throw new UmcmError('OPERATION_CONFLICT', `来源受遗忘控制约束：${controlCheck.reason ?? 'control_blocked'}`);
          }
          // HF8-01 实质变化判定（持久字段 + 合法显式声明，不用词面启发式）：
          // 正文/kind/事实区间变化，或新 claim 的持久语义字段与旧声明不同
          // （旧未声明而新声明同样是新主张）。仅 pinned/autoRecall/keywords/
          // reason 等元数据变化不改变事实主张，可继承旧证据与声明。
          const prevStateForChange = versionState(db, target.id, target.revision);
          const prevClaimParsed = parseFactClaimNote(prevStateForChange?.note ?? null);
          const claimChanged = req.claim !== undefined && (
            prevClaimParsed.state !== 'declared'
            || JSON.stringify(persistentFactClaim(req.claim))
              !== JSON.stringify(persistentFactClaim(prevClaimParsed.claim))
          );
          const substantiveChange = text !== target.text
            || (req.kind !== undefined && req.kind !== target.kind)
            || (req.validFromMs !== undefined
              && validFrom !== (prevStateForChange?.factFromMs ?? target.valid_from_ms))
            || (req.validToMs !== undefined
              && validTo !== (prevStateForChange?.factToMs ?? target.valid_to_ms))
            || claimChanged;
          if (substantiveChange && sources.length === 0) {
            // 有意收紧旧错误语义：source_required=1 的事实内容修改不能再
            // 沿用旧证据冒充新主张支持（上海证据不得支持杭州正文），明确
            // 缺证未提交；非所有者的显式控制同样不得落无证据新版本。
            // 仅所有者对原本无来源资格（source_required=0）的事实保留原
            // 无来源显式控制边界，且不造 direct、不继承旧来源（见下方）。
            // 旧精确已提交 operationId 重放由 runOperation 先行裁决，不经此门。
            if (target.source_required === 1 || ctx.owner !== true) {
              throw invalid(
                'evidence_required_for_substantive_revision：实质内容修订缺少合法新证据，未提交；'
                + '请携当轮真人 evidenceRefs（逐字 quote）与 restoreEpoch 重试，旧版本证据不能作为新主张的直接支持',
                'evidence_required_for_substantive_revision',
              );
            }
          }
          db.run(
            'INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,?)',
            target.id,
            nextRevision,
            text,
            req.reason ?? 'user_explicit',
            now,
          );
          // HF8-01 证据接续：仅元数据修改（主张未变）才沿用上一 revision
          // 来源映射/证据组；实质新主张只用本次新证据，旧证据保留在旧
          // revision/历史关系，不复制为新版 direct/correction。所有者无来源
          // 控制（source_required=0）同样不继承、不造 direct。
          if (sources.length === 0 && !substantiveChange) {
            db.run(
              `INSERT INTO memory_sources(memory_id,revision,event_id,role)
               SELECT memory_id, ?, event_id, role FROM memory_sources WHERE memory_id=? AND revision=?
               ON CONFLICT DO NOTHING`,
              nextRevision,
              target.id,
              target.revision,
            );
            copyValidEvidenceGroups(db, target.id, target.revision, nextRevision);
            // 沿用来源同样走统一追加补齐新版本血缘/身份（组已复制，不再新建组）。
            const copied = db.all<{ event_id: number; role: string }>(
              'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id ASC',
              target.id, nextRevision,
            );
            appendEvidenceToVersion(db, {
              memoryId: target.id, revision: nextRevision, nowMs: now, groupMode: 'none', touchMemory: false,
              sources: copied.map((r) => ({ eventId: r.event_id, role: r.role as MemorySourceRef['role'], quote: '' })),
            });
          } else if (sources.length > 0) {
            insertSources(db, target.id, nextRevision, sources, now);
          }
          // HF21-02 同类矛盾收口：显式 revise 带 historical/
          // planned/uncertain 新声明时，新版本不得仍落 asserted/
          // active 自动召回。用共享判定分类、transition 规则
          // 落行状态（historical->superseded、pending->review，
          // 版本链与旧版本保留），不以 initial 判定替代修订。
          const reviseState = req.claim === undefined ? null
            : deriveInitialFactState({
              claim: req.claim, evidence: 'explicit',
              validFromMs: validFrom, validToMs: validTo, nowMs: now,
            });
          const reviseRowStatus = reviseState !== null
            && reviseState.rowStatus !== 'active'
            ? reviseState.rowStatus : 'active';
          const reviseCurrent = reviseRowStatus === 'active';
          db.run(
            `UPDATE memories SET kind=?, text=?, keywords_json=?, status=?, pinned=?, auto_recall=?, valid_from_ms=?, valid_to_ms=?,
               revision=?, authority='user_confirmed', source_required=?, updated_ms=? WHERE id=?`,
            req.kind ?? target.kind,
            text,
            req.keywords === undefined ? target.keywords_json : JSON.stringify(req.keywords),
            reviseRowStatus,
            reviseCurrent
              ? (req.pinned === undefined ? target.pinned : req.pinned ? 1 : 0) : 0,
            reviseCurrent
              ? (req.autoRecall === undefined ? target.auto_recall : req.autoRecall ? 1 : 0) : 0,
            validFrom,
            validTo,
            nextRevision,
            sources.length > 0 || target.source_required === 1 ? 1 : 0,
            now,
            target.id,
          );
          reindexMemory(db, target.id);
          // S5-M2.1：显式修订的记录时间与事实时间同样分离；未显式提供的边界沿用上一版本并标注来源。
          const prevState = versionState(db, target.id, target.revision);
          const inheritedFrom = req.validFromMs === undefined;
          const inheritedTo = req.validToMs === undefined;
          writeVersionState(db, {
            memoryId: target.id,
            revision: nextRevision,
            factFromMs: validFrom,
            factFromCertainty:
              validFrom === null ? 'unknown' : inheritedFrom ? (prevState?.factFromCertainty ?? 'coarse') : 'exact',
            factToMs: validTo,
            factToCertainty:
              validTo === null ? 'unknown' : inheritedTo ? (prevState?.factToCertainty ?? 'coarse') : 'exact',
            timeSource: inheritedFrom || inheritedTo ? 'inherited_from_previous_version' : 'user_explicit',
            timePrecision: validFrom === null && validTo === null ? null : 'ms',
            factStatus: reviseCurrent ? 'asserted' : (reviseState?.factStatus ?? 'asserted'),
            recordedMs: now,
            recognizedUntilMs: null,
            changeKind: reviseState?.classification === 'historical'
              ? 'expire' : 'revise',
            evidenceEventId: sources[0]?.eventId ?? (substantiveChange ? null : (prevState?.evidenceEventId ?? null)),
            // HF01 明确控制 revise 与其他路径同一规则：带新声明按合同存；
            // 正文/kind/区间变化无新声明→未声明（旧客户端操作照常合法）；
            // 仅元数据（pinned/autoRecall/keywords 等）变化保留原声明。
            note: noteForVersionClaim(req.reason ?? 'user_explicit', decideVersionClaim({
              previous: {
                text: target.text, kind: target.kind,
                validFromMs: prevState?.factFromMs ?? target.valid_from_ms,
                validToMs: prevState?.factToMs ?? target.valid_to_ms,
                claim: parseFactClaimNote(prevState?.note ?? null),
              },
              next: {
                text, kind: req.kind ?? target.kind,
                validFromMs: validFrom, validToMs: validTo, claim: req.claim,
              },
            })),
            nowMs: now,
          });
          syncCurrentProjection(db, target.id, nextRevision);
          if (prevState !== undefined) {
            closeRecognition(db, target.id, target.revision, now, 'superseded', now, 'superseded_by_next_revision');
          }
          recordVersionLink(db, {
            from: { memoryId: target.id, revision: target.revision },
            to: { memoryId: target.id, revision: nextRevision },
            linkKind: 'revises',
            certainty: 'confirmed',
            evidenceEventId: sources[0]?.eventId ?? null,
            createdBy: 'memory_update',
            nowMs: now,
            note: '显式修订',
          });
          addProvenanceEdge(db, {
            fromKind: 'memory_version',
            fromId: `${target.id}#${nextRevision}`,
            toKind: 'memory_version',
            toId: `${target.id}#${target.revision}`,
            relation: 'wasRevisionOf',
            certainty: 'confirmed',
            nowMs: now,
            note: 'memory_update',
          });
          // HF8-01 显式 revise 与协作 correct/supersede 共用精确候选结清
          // （同事务）：仅实质修订且有新真人证据（或所有者正式控制）时
          // 结清身份/旧 revision/正文/区间/限定精确匹配的协作候选；
          // 元数据修改不结清，相似候选/其他槽/所有者待确认一律不碰。
          if (substantiveChange && (sources.length > 0 || ctx.owner === true)) {
            const { closePendingsResolvedByExactRevision } =
              require('./collaborative') as typeof import('./collaborative');
            const changes = { changedIds: new Set<string>() };
            closedPendingIds = closePendingsResolvedByExactRevision(db, store, {
              scope: req.scope, scopeId: req.scopeId, text,
              claim: req.claim,
              resolution: 'explicit_revise',
              relation: req.claim?.relation ?? null,
              resolvedBy: 'memory_update',
              resolver: {
                resolvedBy: 'explicit_user_revision',
                note: 'pending_resolved_by_explicit_revision',
              },
            }, now, target, nextRevision, changes);
          }
          store.bumpMemoryRevision();
          return { action: 'revise', memoryId: target.id, revision: nextRevision, state: reviseRowStatus };
        }

        if (req.action === 'forget') {
          const target = getMemory(db, req.targetId as string);
          if (target === undefined) throw new UmcmError('NOT_FOUND', '记忆不存在');
          if (target.scope !== req.scope || target.scope_id !== req.scopeId) throw invalid('scope/scopeId 与原条目不匹配');
          if (target.revision !== req.expectedRevision) {
            throw new UmcmError('OPERATION_CONFLICT', 'expectedRevision 与当前 revision 不一致');
          }
          const controlId = newId();
          // F05：每次建立遗忘控制都推进控制代次；控制记录携带建立代次，
          // 恢复旧备份时任何「无法证明晚于该控制」的同主体记录都被保守抑制。
          const createdGeneration = bumpControlGeneration(db, store);
          const cutoffEventId = db.get<{ m: number }>('SELECT COALESCE(MAX(id),0) m FROM events')?.m ?? 0;
          const aliases = (JSON.parse(target.keywords_json) as string[]).slice(0, 16);
          // 1) 目标直接/支持来源事件：撤下自动使用资格；pending/running 置 skipped 并释放 run 占有
          const sourceEventIds = db
            .all<{ event_id: number }>(
              `SELECT DISTINCT event_id FROM memory_sources WHERE memory_id=?
               UNION SELECT DISTINCT event_id FROM memory_evidence_members WHERE memory_id=?`,
              target.id,
              target.id,
            )
            .map((r) => r.event_id);
          for (const eventId of sourceEventIds) {
            db.run(
              `UPDATE events SET auto_eligible=0,
                 extract_status=CASE WHEN extract_status IN ('pending','running') THEN 'skipped' ELSE extract_status END,
                 extract_run_id=CASE WHEN extract_status IN ('pending','running') THEN NULL ELSE extract_run_id END,
                 extract_error=? WHERE id=?`,
              `${REVOKED_MARK}${controlId}`,
              eventId,
            );
            // 2) 含该内容的任务派生按字段组撤销
            revokeDerivedForEvent(db, store, eventId, now);
          }
          // R04：删记忆行前撤销仅由该记忆支持的实体/别名（FK SET NULL 后联结不可恢复）。
          revokeEntitySource(db, { memoryId: target.id }, { nowMs: now });
          // 3) 删除正文、旧版本、FTS、来源；只保留最小控制记录（不含正文）
          db.run('DELETE FROM memory_fts WHERE memory_id=?', target.id);
          db.run('DELETE FROM memory_evidence_members WHERE memory_id=?', target.id);
          db.run('DELETE FROM memory_evidence_groups WHERE memory_id=?', target.id);
          db.run('DELETE FROM memory_sources WHERE memory_id=?', target.id);
          db.run('DELETE FROM memory_revisions WHERE memory_id=?', target.id);
          db.run('DELETE FROM memories WHERE id=?', target.id);
          db.run(
            `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state,created_generation,released_generation)
             VALUES(?,?,?,?,?,?,?,?,'blocked',?,NULL)`,
            controlId,
            target.scope,
            target.scope_id,
            target.subject_key,
            JSON.stringify(aliases),
            cutoffEventId,
            now,
            now,
            createdGeneration,
          );
          // 4) 统一控制过滤（§4.3）：登记不可逆原文选择器，覆盖跨会话/跨宿主/补采/旧版本来源
          const selectorTexts: string[] = [target.text];
          for (const eventId of sourceEventIds) {
            const ev = db.get<{ text: string | null }>('SELECT text FROM events WHERE id=?', eventId);
            if (ev?.text != null) selectorTexts.push(ev.text);
          }
          registerTextSelectors(db, store, controlId, selectorTexts);
          // H01：控制生命周期审计与证据关系（稳定身份 → 目标 → 版本 → 状态转换）。
          appendControlLifecycleEvent(db, controlId, 'created', createdGeneration, now, {
            scope: target.scope,
            scopeId: target.scope_id,
            subjectKey: target.subject_key,
            cutoffEventId,
          });
          linkControlEvidence(db, controlId, sourceEventIds, 'target_source', now);
          // 原文级控制可能命中其他会话/宿主中的同文事件；所有受影响派生必须同步失效，
          // 不能只撤销本次目标记忆直接引用的来源。
          const controlledEvents = db.all<{
            id: number; text: string | null; occurred_ms: number | null; received_ms: number | null; extract_error: string | null;
          }>('SELECT id,text,occurred_ms,received_ms,extract_error FROM events');
          const selectorMatched: number[] = [];
          // HF8-04 同类点（集成登记合并）：全量扫描前一次预加载控制与
          // 选择器密钥，逐行走 suppressionReasonPrepared（与
          // suppressionReason 语义完全一致），不再逐行重载控制。
          const preparedControls = prepareControls(db, store);
          for (const ev of controlledEvents) {
            const reason = suppressionReasonPrepared(preparedControls, ev);
            if (reason?.controlId !== controlId) continue;
            selectorMatched.push(ev.id);
            if (ev.extract_error === null || !ev.extract_error.startsWith(REVOKED_MARK)) {
              db.run(
                `UPDATE events SET auto_eligible=0,
                   extract_status=CASE WHEN extract_status IN ('pending','running') THEN 'skipped' ELSE extract_status END,
                   extract_run_id=CASE WHEN extract_status IN ('pending','running') THEN NULL ELSE extract_run_id END,
                   extract_error=? WHERE id=?`,
                `${REVOKED_MARK}${controlId}`,
                ev.id,
              );
            }
            revokeDerivedForEvent(db, store, ev.id, now);
          }
          linkControlEvidence(db, controlId, selectorMatched, 'text_selector', now);
          store.bumpMemoryRevision();
          return { action: 'forget', memoryId: target.id, revision: target.revision, state: 'forgotten', controlId };
        }

        // release
        const control = db.get<ControlRow>('SELECT * FROM memory_controls WHERE id=?', req.controlId as string);
        if (control === undefined) throw new UmcmError('NOT_FOUND', '控制记录不存在');
        if (control.scope !== req.scope || control.scope_id !== req.scopeId) throw invalid('scope/scopeId 与控制记录不匹配');
        if (control.state === 'released') {
          return { action: 'release', controlId: control.id, state: 'released' };
        }
        // H01：release 是生命周期状态转换，必须推进控制代次，
        // 使 release 之后合法建立的记录能够被证明「晚于 release」。
        // 释放边界 = 释放时刻的当前代次（此前建立的记录一律受该控制约束）；
        // 随后立即推进代次，使 release 之后建立的记录拿到严格更大的代次。
        const releasedGeneration = currentControlGeneration(db, store);
        const nextGeneration = bumpControlGeneration(db, store);
        db.run(
          "UPDATE memory_controls SET state='released', released_generation=COALESCE(released_generation,?), released_ms=COALESCE(released_ms,?), lifecycle_note=NULL WHERE id=?",
          releasedGeneration,
          now,
          control.id,
        );
        appendControlLifecycleEvent(db, control.id, 'released', nextGeneration, now, {
          scope: control.scope,
          scopeId: control.scope_id,
          releasedGeneration,
          nextGeneration,
        });
        store.bumpMemoryRevision();
        return { action: 'release', controlId: control.id, state: 'released' };
      },
      now,
      (stored: StoredReceipt): OperationReceipt => {
        // F03：重放一律按当前数据库状态重新投影，绝不返回旧正文；
        // 已撤销/已删除对象不得通过旧回执重新取得。
        if (stored.objectKind === 'memory') {
          const current = getMemory(db, stored.objectId);
          if (current === undefined) return { action: stored.action, memoryId: stored.objectId, revision: null, state: 'deleted' };
          const suppressed = memorySuppressionReason(db, store, current);
          return {
            action: stored.action,
            memoryId: current.id,
            revision: current.revision,
            // HF21-02 receipt 状态真实：historical/planned/区间
            // 外等非当前行如实报告 superseded/review/active，
            // 不以 unavailable 掩盖；仅控制抑制仍 unavailable
            // （不经旧回执重新取得受控对象）。
            state: suppressed !== null ? 'unavailable' : current.status,
          };
        }
        if (stored.objectKind === 'control') {
          const control = db.get<{ state: string }>('SELECT state FROM memory_controls WHERE id=?', stored.objectId);
          if (control === undefined) return { action: stored.action, controlId: stored.objectId, state: 'deleted' };
          // forget 回执在控制仍生效时报告 forgotten；release 之后重放按当前控制状态报告，绝不复活旧结果。
          const state = stored.action === 'forget' && control.state === 'blocked' ? 'forgotten' : control.state;
          return { action: stored.action, controlId: stored.objectId, state };
        }
        return { ...stored };
      },
    );

    // S5-M2.1 RC-G02-06：证据身份在**写入路径**持久化，而不是只在读取视图里临时计算。
    // 这样多轮召回、重启后复核与外部审计都不依赖「谁先读过」，也不会因为读取顺序产生隐式增长。
    // 重放（同一 operationId 再次提交）不重复写入；身份表写入失败由 persistIdentities 静默跳过，
    // 不影响已经成功的记忆写入结果。
    if (!replayed) {
      const written = receipt as { memoryId?: string; revision?: number | null };
      if (typeof written.memoryId === 'string' && typeof written.revision === 'number') {
        evidenceSummaries(db, [{ memoryId: written.memoryId, revision: written.revision }]);
      }
    }

    // M4.2 F03：owner 写同事务传播归纳失效（懒加载避免循环依赖）。
    if (!replayed) {
      const written = receipt as { memoryId?: string };
      const ids = [written.memoryId, req.targetId, ...closedPendingIds].filter((x): x is string => typeof x === 'string');
      if (ids.length > 0) {
        const { propagateObservationChange } = require('./observation') as typeof import('./observation');
        propagateObservationChange(db, store, {
          memoryIds: ids,
          reason: req.action === 'forget' ? 'control_applied' : 'source_changed',
          nowMs: now, hardInvalidate: req.action === 'forget',
        });
      }
    }
    const projected = receipt as Omit<MemoryUpdateReceipt, 'replayed'>;
    return { ...projected, replayed };
  });
}

export type ControlView = {
  controlId: string;
  scope: string;
  scopeId: string;
  subjectKey: string;
  aliases: string[];
  state: string;
  cutoffEventId: number;
  cutoffOccurredMs: number;
  createdAtMs: number;
};

/** §10.1 GET /v1/memory/controls：只返回控制 ID、状态与必要选择器，不返回被删正文。 */
export function listControls(
  db: DbAdapter,
  opts: { scope?: string; scopeId?: string; limit: number; cursor?: string },
): { items: ControlView[]; nextCursor?: string } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.scope !== undefined) {
    where.push('scope=?');
    params.push(opts.scope);
  }
  if (opts.scopeId !== undefined) {
    where.push('scope_id=?');
    params.push(opts.scopeId);
  }
  if (opts.cursor !== undefined) {
    where.push('id>?');
    params.push(opts.cursor);
  }
  const rows = db.all<ControlRow>(
    `SELECT * FROM memory_controls ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id ASC LIMIT ?`,
    ...params,
    opts.limit + 1,
  );
  const page = rows.slice(0, opts.limit);
  return {
    items: page.map((c) => ({
      controlId: c.id,
      scope: c.scope,
      scopeId: c.scope_id,
      subjectKey: c.subject_key,
      aliases: JSON.parse(c.aliases_json) as string[],
      state: c.state,
      cutoffEventId: c.cutoff_event_id,
      cutoffOccurredMs: c.cutoff_occurred_ms,
      createdAtMs: c.created_ms,
    })),
    ...(rows.length > opts.limit ? { nextCursor: page[page.length - 1]?.id } : {}),
  };
}

/* ---------------- S5-M3.1 D02/D04 + S5-M3.2 A：待确认确认（所有者入口） ----------------
 * 待确认 = review + pending_confirmation 版本状态；召回资格明确为 false
 * （status!=active 时 memoryEligible 一律拒绝，FTS 亦不索引）。
 *
 * S5-M3.2 A 版本一致性纪律（修复「上海证据误入杭州」反例）：
 * - 关联在创建时固定到目标的原始版本 targetRevision：memory_version_links
 *   本就含 to_revision（migration 005），无需改 schema；旧实现只取
 *   to_memory_id 再读当前行，目标变化后便把旧决定执行到新版本上。
 * - 关联丢失/歧义是明确状态：绝不按 subject_key 猜测重绑到当前 active。
 * - confirmPending 同事务重读待确认/原始版/当前版/区间/证据/作用域/抑制，
 *   四种决定逐一复核；目标已变化时旧决定不得盲执行——append_evidence
 *   仅当原始版是合法历史版且等价成立时追加到原始历史版，否则保留
 *   待确认并返回 outcome='blocked' + 明确 reason（不记录为已处理）。
 * - 决定记录编码进待确认版本状态 note（pending_decision:...），与处理
 *   同事务落盘，重启/备份恢复后可查；同决定重试幂等 alreadyProcessed，
 *   不同决定第二次明确冲突，绝不假报 alreadyProcessed。
 */

export type PendingDecision = 'append_evidence' | 'activate_independent' | 'apply_as_revision' | 'dismiss';

export type PendingAssociationStatus = 'associated' | 'lost' | 'ambiguous' | 'none';

export type PendingRelatedView = {
  memoryId: string;
  revision: number;
  text: string;
  /** 目标记忆当前行状态（active/review/superseded/expired...）。 */
  status: string;
  /** 该版本自身的事实状态（asserted/superseded/erroneous/...）。 */
  factStatus: string | null;
  validFromMs: number | null;
  validToMs: number | null;
};

export type PendingDecisionEvaluation = {
  decision: PendingDecision;
  executable: boolean;
  /** 不可执行时的稳定原因码；可执行为 null。 */
  reason: string | null;
  /** append_evidence 可执行时证据实际落入的版本与方式。 */
  appendMode?: 'current' | 'historical';
  appendRevision?: number;
};

export type PendingConfirmation = {
  memoryId: string;
  revision: number;
  scope: string;
  scopeId: string;
  subjectKey: string;
  text: string;
  evidence: string;
  relation: string | null;
  /**
   * 原始关联版本（创建待确认时固定的 targetRevision）。兼容旧字段名；
   * 目标已变化时这里仍是原始版事实，当前事实见 currentRelated。
   */
  related: PendingRelatedView | null;
  /** 与 related 相同，语义明确的别名。 */
  originalRelated: PendingRelatedView | null;
  /** 目标记忆当前版本事实；关联丢失/无关联为 null。 */
  currentRelated: PendingRelatedView | null;
  associationStatus: PendingAssociationStatus;
  /** 原始关联目标版本；无固定关联为 null。 */
  targetRevision: number | null;
  /** 关联丢失/歧义时记录在案的候选目标（仅供诊断，不构成绑定）。 */
  recordedTarget: VersionRef | null;
  associationRefs: VersionRef[];
  /** 目标自关联以来是否变化（版本推进/正文/区间/状态）。 */
  targetChanged: boolean;
  changeReasons: string[];
  /** 是否存在可直接执行的实质决定（append/activate/apply 之一）。 */
  directlyExecutable: boolean;
  executableDecisions: PendingDecision[];
  decisionEvaluations: PendingDecisionEvaluation[];
  reasons: string[];
  blockers: string[];
  sources: { eventId: number; role: string }[];
  independentEvidence: number;
  /** 待确认事实明确不具备召回资格，确认前不得注入。 */
  recallEligible: false;
  createdAtMs: number;
};

function parsePendingNote(note: string | null): { relation: string | null; reasons: string[]; blockers: string[] } {
  if (note === null) return { relation: null, reasons: [], blockers: [] };
  const get = (key: string): string | null => {
    const m = new RegExp(`${key}:([^;]*)`).exec(note);
    return m === null ? null : (m[1] as string);
  };
  const split = (v: string | null): string[] => (v === null || v === '' ? [] : v.split(',').filter((x) => x.length > 0));
  return { relation: get('pending_relation'), reasons: split(get('reasons')), blockers: split(get('blockers')) };
}

/** 待确认版本状态 note 中记录的原始关联（related:<id>#<rev>），仅作记录核对。 */
function parseRecordedRelatedRef(note: string | null): VersionRef | null {
  if (note === null) return null;
  const m = /(?:^|;)related:([^;#]+)#(\d+)(?:;|$)/.exec(note);
  if (m === null) return null;
  return { memoryId: m[1] as string, revision: Number(m[2]) };
}

function refKey(ref: VersionRef): string {
  return `${ref.memoryId}#${ref.revision}`;
}

/**
 * 待确认的固定关联目标集合：只认创建时登记的 version link
 * （created_by='commit_candidates_pending' 或 pending_relation note）
 * 与冲突登记的另一端版本。绝不按 subject_key 找当前 active 猜测。
 */
export function pendingAssociationRefs(db: DbAdapter, pendingId: string, pendingRevision: number): VersionRef[] {
  const refs = new Map<string, VersionRef>();
  const links = db.all<{ to_memory_id: string; to_revision: number }>(
    `SELECT to_memory_id, to_revision FROM memory_version_links
      WHERE from_memory_id=? AND from_revision=?
        AND link_kind IN ('duplicate_of','evidence_supported_change','conflict_with')
        AND (created_by='commit_candidates_pending' OR note LIKE 'pending_relation:%')
      ORDER BY created_ms ASC, link_kind ASC, to_memory_id ASC, to_revision ASC`,
    pendingId, pendingRevision,
  );
  for (const l of links) refs.set(refKey({ memoryId: l.to_memory_id, revision: l.to_revision }), { memoryId: l.to_memory_id, revision: l.to_revision });
  const conflicts = db.all<{
    left_memory_id: string; left_revision: number; right_memory_id: string; right_revision: number;
  }>(
    `SELECT left_memory_id, left_revision, right_memory_id, right_revision FROM memory_conflicts
      WHERE (left_memory_id=? AND left_revision=?) OR (right_memory_id=? AND right_revision=?)
      ORDER BY first_seen_ms ASC, conflict_key ASC`,
    pendingId, pendingRevision, pendingId, pendingRevision,
  );
  for (const c of conflicts) {
    const other: VersionRef = c.left_memory_id === pendingId && c.left_revision === pendingRevision
      ? { memoryId: c.right_memory_id, revision: c.right_revision }
      : { memoryId: c.left_memory_id, revision: c.left_revision };
    refs.set(refKey(other), other);
  }
  return [...refs.values()];
}

type PendingAssociation = {
  status: PendingAssociationStatus;
  refs: VersionRef[];
  recordedRef: VersionRef | null;
  /** 唯一固定目标（status='associated' 时非空）。 */
  targetRef: VersionRef | null;
  target: MemoryRow | undefined;
  originalText: string | null;
  originalState: ReturnType<typeof versionState>;
  currentState: ReturnType<typeof versionState>;
  targetChanged: boolean;
  changeReasons: string[];
};

function pendingAssociation(db: DbAdapter, pending: MemoryRow): PendingAssociation {
  const state = versionState(db, pending.id, pending.revision);
  const recordedRef = parseRecordedRelatedRef(state?.note ?? null);
  const refs = pendingAssociationRefs(db, pending.id, pending.revision);
  let status: PendingAssociationStatus;
  let targetRef: VersionRef | null = null;
  if (refs.length === 1) {
    // 记录在案的原始关联与 link/conflict 不一致 = 关联已被改绑，按歧义处理不猜测。
    if (recordedRef !== null && refKey(recordedRef) !== refKey(refs[0] as VersionRef)) {
      status = 'ambiguous';
    } else {
      status = 'associated';
      targetRef = refs[0] as VersionRef;
    }
  } else if (refs.length > 1) {
    status = 'ambiguous';
  } else {
    status = recordedRef === null ? 'none' : 'lost';
  }
  const target = targetRef === null ? undefined : getMemory(db, targetRef.memoryId);
  const originalRev = targetRef === null
    ? undefined
    : db.get<{ text: string }>(
      'SELECT text FROM memory_revisions WHERE memory_id=? AND revision=?',
      targetRef.memoryId, targetRef.revision,
    );
  const originalState = targetRef === null ? undefined : versionState(db, targetRef.memoryId, targetRef.revision);
  const currentState = target === undefined ? undefined : versionState(db, target.id, target.revision);
  const changeReasons: string[] = [];
  if (targetRef !== null) {
    if (target === undefined || originalRev === undefined) changeReasons.push('target_missing');
    else {
      if (target.revision !== targetRef.revision) changeReasons.push('revision_advanced');
      if (target.text !== originalRev.text) changeReasons.push('text_changed');
      if (target.status !== 'active') changeReasons.push(`status_${target.status}`);
      if (
        originalState !== undefined && currentState !== undefined
        && (originalState.factFromMs !== currentState.factFromMs || originalState.factToMs !== currentState.factToMs)
        && target.revision === targetRef.revision
      ) changeReasons.push('fact_interval_changed');
      if (originalState !== undefined && originalState.factStatus !== 'asserted' && target.revision === targetRef.revision) {
        changeReasons.push(`original_fact_status_${originalState.factStatus}`);
      }
    }
  }
  return {
    status, refs, recordedRef, targetRef, target,
    originalText: originalRev?.text ?? null,
    originalState, currentState,
    targetChanged: changeReasons.length > 0,
    changeReasons,
  };
}

function pendingSourcesOf(db: DbAdapter, pending: MemoryRow): MemorySourceRef[] {
  return db
    .all<{ event_id: number; role: string }>(
      'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id ASC',
      pending.id, pending.revision,
    )
    .map((s) => ({ eventId: s.event_id, role: s.role as MemorySourceRef['role'], quote: '' }));
}

const HARD_MERGE_BLOCKERS = new Set([
  'negation-mismatch', 'number-mismatch', 'entity-mismatch', 'scope-mismatch',
  'entity-different', 'entity-ambiguous',
  'disjoint-fact-interval', 'attribution-mismatch', 'plan-vs-completed',
  'guess-vs-confirmed', 'goal-vs-result', 'like-vs-bought', 'support-vs-adopt',
  'past-vs-current',
]);

/** 待确认正文与某个目标版本正文是否等价（文本/区间/作用域硬检查）。 */
function pendingEquivalence(
  db: DbAdapter,
  pending: MemoryRow,
  target: MemoryRow,
  targetText: string,
  targetFromMs: number | null,
  targetToMs: number | null,
): { equivalent: boolean; relation: FactRelation; blockers: string[] } {
  // S5-M3.2 F01：待确认等价复核同样走实体辅助，同名不同实体/歧义硬阻断。
  const assessment = assessFactPairWithEntities(db,
    {
      text: targetText, subjectKey: target.subject_key, scope: target.scope, scopeId: target.scope_id,
      validFromMs: targetFromMs, validToMs: targetToMs,
    },
    {
      text: pending.text, subjectKey: pending.subject_key, scope: pending.scope, scopeId: pending.scope_id,
      validFromMs: pending.valid_from_ms, validToMs: pending.valid_to_ms,
      status: pending.evidence === 'tentative' ? 'tentative' : 'confirmed',
    },
  );
  const hard = assessment.blockers.filter((b) => HARD_MERGE_BLOCKERS.has(b) || b === 'value-token-mismatch');
  const equivalent = (assessment.relation === 'identical' || assessment.relation === 'synonymous' || assessment.relation === 'derived')
    && hard.length === 0;
  return { equivalent, relation: assessment.relation, blockers: assessment.blockers };
}

/**
 * 待确认证据资格复核（同事务重读）：事件存在/现行/未撤销/未被遗忘控制
 * 抑制、direct/correction 为真人可见来源、非召回派生、作用域归属未变。
 * store 缺省时（列表路径无 store）跳过文本选择器抑制检查，confirm 时补齐。
 */
function pendingEvidenceBlocker(
  db: DbAdapter,
  store: Store | undefined,
  pending: MemoryRow,
  sources: MemorySourceRef[],
  opts: { requireHumanDirect: boolean },
): string | null {
  if (sources.length === 0) return 'evidence_missing:no_sources';
  for (const s of sources) {
    const ev = db.get<{
      actor: string; phase: string; is_current: number; extract_error: string | null;
      text: string | null; occurred_ms: number | null;
    }>(
      'SELECT actor, phase, is_current, extract_error, text, occurred_ms FROM events WHERE id=?',
      s.eventId,
    );
    if (ev === undefined) return `evidence_missing:${s.eventId}`;
    if (ev.is_current !== 1) return `evidence_not_current:${s.eventId}`;
    if (ev.phase === 'staging') return `evidence_staging:${s.eventId}`;
    if (ev.actor === 'host_synthetic') return `evidence_host_synthetic:${s.eventId}`;
    if (ev.extract_error !== null && ev.extract_error.startsWith(REVOKED_MARK)) return `evidence_revoked:${s.eventId}`;
    if ((s.role === 'direct' || s.role === 'correction') && (ev.actor !== 'human' || ev.phase !== 'visible')) {
      return `evidence_not_human:${s.eventId}`;
    }
    if (store !== undefined) {
      const sup = suppressionReason(db, store, { id: s.eventId, text: ev.text, occurred_ms: ev.occurred_ms, extract_error: ev.extract_error });
      if (sup !== null) return `evidence_suppressed:${sup.reason}:${s.eventId}`;
    }
  }
  if (opts.requireHumanDirect && !hasHumanDirectEvidence(sources)) return 'evidence_support_only';
  const indep = hasIndependentDirectEvidence(db, sources);
  if (!indep.ok) return `evidence_not_independent:${indep.reason}`;
  try {
    assertMemoryScopeOwnership(db, pending.scope, pending.scope_id, sources.map((s) => s.eventId));
  } catch (err) {
    return `scope_not_owned:${err instanceof Error ? err.message : 'unknown'}`;
  }
  if (store !== undefined) {
    const pendingSuppressed = memorySuppressionReason(db, store, pending);
    if (pendingSuppressed !== null) return `pending_suppressed:${pendingSuppressed.reason}`;
    const ctl = checkWriteControls(
      db, store,
      { scope: pending.scope, scopeId: pending.scope_id, subjectKey: pending.subject_key },
      sources, 'explicit',
    );
    if (!ctl.allowed) return `control_blocked:${ctl.reason ?? 'unknown'}`;
  }
  return null;
}

function maxEvidenceOccurredMs(db: DbAdapter, sources: MemorySourceRef[]): number | null {
  return maxOccurredMs(db, sources.map((s) => s.eventId));
}

/**
 * 四决定逐一复核。纯判定不写库；list 与 confirm 共用同一规则，
 * confirm 在事务内以 store 补齐抑制检查后按此结果执行或阻断。
 */
function evaluatePendingDecisions(
  db: DbAdapter,
  store: Store | undefined,
  pending: MemoryRow,
  assoc: PendingAssociation,
  sources: MemorySourceRef[],
): PendingDecisionEvaluation[] {
  const evals = new Map<PendingDecision, PendingDecisionEvaluation>();
  const set = (decision: PendingDecision, executable: boolean, reason: string | null, extra?: Partial<PendingDecisionEvaluation>): void => {
    evals.set(decision, { decision, executable, reason, ...extra });
  };
  // dismiss 只终止待确认自身及其对应关系，不触碰目标事实，永远可执行。
  set('dismiss', true, null);

  const target = assoc.target;
  const scopeMismatch = target !== undefined && (target.scope !== pending.scope || target.scope_id !== pending.scope_id);
  const targetSuppressed = store !== undefined && target !== undefined
    ? memorySuppressionReason(db, store, target)
    : null;
  const targetScopeBlocker = ((): string | null => {
    if (target === undefined || target.scope === 'global') return null;
    try {
      assertMemoryScopeOwnership(db, target.scope, target.scope_id, []);
      return null;
    } catch (err) {
      return `target_scope_not_owned:${err instanceof Error ? err.message : 'unknown'}`;
    }
  })();
  const associationBlocker = assoc.status === 'associated'
    ? null
    : assoc.status === 'lost'
      ? 'association_lost'
      : assoc.status === 'ambiguous'
        ? 'association_ambiguous'
        : 'association_none';

  /* ---- append_evidence：区分当前追加与历史追加，验等价与证据资格 ---- */
  {
    const evidenceBlocker = pendingEvidenceBlocker(db, store, pending, sources, { requireHumanDirect: false });
    if (associationBlocker !== null) set('append_evidence', false, associationBlocker);
    else if (target === undefined || assoc.targetRef === null || assoc.originalText === null) set('append_evidence', false, 'target_missing');
    else if (scopeMismatch) set('append_evidence', false, 'scope_mismatch');
    else if (targetScopeBlocker !== null) set('append_evidence', false, targetScopeBlocker);
    else if (targetSuppressed !== null) set('append_evidence', false, `target_suppressed:${targetSuppressed.reason}`);
    else if (evidenceBlocker !== null) set('append_evidence', false, evidenceBlocker);
    else {
      const origFrom = assoc.originalState?.factFromMs ?? null;
      const origTo = assoc.originalState?.factToMs ?? null;
      const eq = pendingEquivalence(db, pending, target, assoc.originalText, origFrom, origTo);
      const hardBlockers = eq.blockers.filter((b) => HARD_MERGE_BLOCKERS.has(b));
      const isCurrent = target.revision === assoc.targetRef.revision;
      if (eq.relation === 'conflict' || hardBlockers.length > 0) {
        set('append_evidence', false, `not_equivalent_to_original:${eq.relation}:${hardBlockers.join(',')}`);
      } else if (isCurrent && target.status === 'active' && (assoc.originalState === undefined || assoc.originalState.factStatus === 'asserted')) {
        // 目标未变：所有者确认等价/补充证据并入当前版（冲突与硬阻断已排除）。
        set('append_evidence', true, null, { appendMode: 'current', appendRevision: assoc.targetRef.revision });
      } else if (!eq.equivalent) {
        // 目标已变化：旧决定只在与原始版严格等价时才有合法历史追加路径。
        set('append_evidence', false, `target_changed_not_equivalent_to_original:${eq.relation}`);
      } else if (assoc.originalState !== undefined && (assoc.originalState.factStatus === 'erroneous' || assoc.originalState.factStatus === 'retracted' || assoc.originalState.factStatus === 'pending_confirmation')) {
        // 原始版已被纠正为记录错误/已撤销：证据不得再为其背书。
        set('append_evidence', false, `original_version_${assoc.originalState.factStatus}`);
      } else if (target.status === 'review') {
        set('append_evidence', false, 'target_not_active:review');
      } else {
        // 合法历史追加：原始版是 superseded/historical 历史事实（或整条已过期/退役），
        // 证据只进原始历史版，当前版独立证据与当前事实一律不动。
        const currentFrom = assoc.currentState?.factFromMs ?? target.valid_from_ms;
        const evidenceMs = maxEvidenceOccurredMs(db, sources);
        const effectiveOriginalTo = origTo ?? (target.revision !== assoc.targetRef.revision ? currentFrom : null);
        if (pending.valid_from_ms !== null && currentFrom !== null && target.revision !== assoc.targetRef.revision && pending.valid_from_ms >= currentFrom) {
          set('append_evidence', false, 'pending_fact_after_target_change');
        } else if (evidenceMs !== null && effectiveOriginalTo !== null && evidenceMs >= effectiveOriginalTo && pending.valid_from_ms === null) {
          // 证据发生在原始事实区间结束之后且无事实区间证明其为历史陈述：
          // 可能是变化后的新事实（如搬回上海），须重新评审，不得按历史追加。
          set('append_evidence', false, 'evidence_after_original_interval');
        } else {
          set('append_evidence', true, null, { appendMode: 'historical', appendRevision: assoc.targetRef.revision });
        }
      }
    }
  }

  /* ---- activate_independent：不丢独立事实、不绕冲突、不复活历史/被抑制事实 ---- */
  {
    const evidenceBlocker = pendingEvidenceBlocker(db, store, pending, sources, { requireHumanDirect: true });
    const clash = db.get<MemoryRow>(
      "SELECT * FROM memories WHERE scope=? AND scope_id=? AND subject_key=? AND status='active' AND id<>?",
      pending.scope, pending.scope_id, pending.subject_key, pending.id,
    );
    if (assoc.status === 'lost' || assoc.status === 'ambiguous') set('activate_independent', false, associationBlocker);
    else if (evidenceBlocker !== null) set('activate_independent', false, evidenceBlocker);
    else if (pending.valid_to_ms !== null && pending.valid_to_ms <= pending.created_ms && assoc.targetChanged) {
      set('activate_independent', false, 'historical_fact_cannot_activate_current');
    } else if (clash !== undefined) {
      set('activate_independent', false, `active_subject_clash:${clash.id}`);
    } else if (assoc.status === 'associated' && target !== undefined && assoc.originalText !== null && assoc.targetChanged) {
      // 目标已变化：待确认若与原始历史版等价、或与当前版冲突/等价，
      // 独立激活会把历史事实复活为当前事实或绕过现行冲突，阻断待重新评审。
      const eqOriginal = pendingEquivalence(db, pending, target, assoc.originalText, assoc.originalState?.factFromMs ?? null, assoc.originalState?.factToMs ?? null);
      const eqCurrent = pendingEquivalence(db, pending, target, target.text, assoc.currentState?.factFromMs ?? target.valid_from_ms, assoc.currentState?.factToMs ?? target.valid_to_ms);
      if (eqOriginal.equivalent) set('activate_independent', false, 'target_changed_equivalent_to_historical_original');
      else if (eqCurrent.equivalent || eqCurrent.relation === 'conflict') set('activate_independent', false, `target_changed_relation_to_current:${eqCurrent.relation}`);
      else set('activate_independent', true, null);
    } else {
      set('activate_independent', true, null);
    }
  }

  /* ---- apply_as_revision：复用 M2 演进，历史不覆盖当前，变化后不盲执行 ---- */
  {
    const evidenceBlocker = pendingEvidenceBlocker(db, store, pending, sources, { requireHumanDirect: true });
    if (associationBlocker !== null) set('apply_as_revision', false, associationBlocker);
    else if (target === undefined || assoc.targetRef === null) set('apply_as_revision', false, 'target_missing');
    else if (scopeMismatch) set('apply_as_revision', false, 'scope_mismatch');
    else if (targetScopeBlocker !== null) set('apply_as_revision', false, targetScopeBlocker);
    else if (targetSuppressed !== null) set('apply_as_revision', false, `target_suppressed:${targetSuppressed.reason}`);
    else if (evidenceBlocker !== null) set('apply_as_revision', false, evidenceBlocker);
    else if (target.status !== 'active') set('apply_as_revision', false, `target_not_active:${target.status}`);
    else if (normalizeForCompare(pending.text) === normalizeForCompare(target.text)) {
      set('apply_as_revision', false, 'already_equivalent_to_current_use_append_evidence');
    } else if (
      pending.valid_to_ms !== null
      && (assoc.currentState?.factFromMs ?? target.valid_from_ms) !== null
      && pending.valid_to_ms <= ((assoc.currentState?.factFromMs ?? target.valid_from_ms) as number)
    ) {
      set('apply_as_revision', false, 'historical_fact_cannot_overwrite_current');
    } else if (!assoc.targetChanged) {
      set('apply_as_revision', true, null);
    } else {
      // 目标已变化：仅当待确认事实可证明晚于当前事实（事实区间严格更晚，
      // 或纠正证据晚于当前版记录时间且与当前版构成纠正关系）时，
      // 才按复核后的新事实演进；否则旧决定保留待重新评审。
      const currentFrom = assoc.currentState?.factFromMs ?? target.valid_from_ms;
      const laterFact = pending.valid_from_ms !== null && currentFrom !== null && pending.valid_from_ms > currentFrom;
      const evidenceMs = maxEvidenceOccurredMs(db, sources);
      const laterCorrection = sources.some((s) => s.role === 'correction')
        && evidenceMs !== null
        && assoc.currentState !== undefined
        && evidenceMs > assoc.currentState.recordedMs;
      if (laterFact || laterCorrection) set('apply_as_revision', true, null);
      else set('apply_as_revision', false, `target_changed_requires_rereview:${assoc.changeReasons.join(',')}`);
    }
  }

  return (['append_evidence', 'activate_independent', 'apply_as_revision', 'dismiss'] as PendingDecision[])
    .map((d) => evals.get(d) as PendingDecisionEvaluation);
}

export function listPendingConfirmations(
  db: DbAdapter,
  opts: { scope?: string; scopeId?: string; limit?: number } = {},
): PendingConfirmation[] {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200);
  const rows = db.all<MemoryRow>(
    `SELECT m.* FROM memories m
       JOIN memory_version_states s ON s.memory_id=m.id AND s.revision=m.revision
      WHERE m.status='review' AND s.fact_status='pending_confirmation'
        AND (? IS NULL OR m.scope=?) AND (? IS NULL OR m.scope_id=?)
      ORDER BY m.created_ms ASC, m.id ASC LIMIT ?`,
    opts.scope ?? null, opts.scope ?? null, opts.scopeId ?? null, opts.scopeId ?? null, limit,
  );
  return rows.map((row) => {
    const state = versionState(db, row.id, row.revision);
    const parsed = parsePendingNote(state?.note ?? null);
    const assoc = pendingAssociation(db, row);
    const linkNote = db.get<{ note: string | null }>(
      `SELECT note FROM memory_version_links WHERE from_memory_id=? AND from_revision=? AND note LIKE 'pending_relation:%' LIMIT 1`,
      row.id, row.revision,
    );
    const fromLink = parsePendingNote(linkNote?.note ?? null);
    const summary = evidenceSummary(db, row.id, row.revision);
    const sources = pendingSourcesOf(db, row);
    const evaluations = evaluatePendingDecisions(db, undefined, row, assoc, sources);
    const executableDecisions = evaluations.filter((e) => e.executable).map((e) => e.decision);
    const originalRelated: PendingRelatedView | null = assoc.targetRef !== null && assoc.target !== undefined && assoc.originalText !== null
      ? {
        memoryId: assoc.targetRef.memoryId,
        revision: assoc.targetRef.revision,
        text: assoc.originalText,
        status: assoc.target.status,
        factStatus: assoc.originalState?.factStatus ?? null,
        validFromMs: assoc.originalState?.factFromMs ?? null,
        validToMs: assoc.originalState?.factToMs ?? null,
      }
      : null;
    const currentRelated: PendingRelatedView | null = assoc.target === undefined
      ? null
      : {
        memoryId: assoc.target.id,
        revision: assoc.target.revision,
        text: assoc.target.text,
        status: assoc.target.status,
        factStatus: assoc.currentState?.factStatus ?? null,
        validFromMs: assoc.currentState?.factFromMs ?? assoc.target.valid_from_ms,
        validToMs: assoc.currentState?.factToMs ?? assoc.target.valid_to_ms,
      };
    return {
      memoryId: row.id,
      revision: row.revision,
      scope: row.scope,
      scopeId: row.scope_id,
      subjectKey: row.subject_key,
      text: row.text,
      evidence: row.evidence,
      relation: parsed.relation ?? fromLink.relation,
      related: originalRelated,
      originalRelated,
      currentRelated,
      associationStatus: assoc.status,
      targetRevision: assoc.targetRef?.revision ?? null,
      recordedTarget: assoc.recordedRef,
      associationRefs: assoc.refs,
      targetChanged: assoc.targetChanged,
      changeReasons: assoc.changeReasons,
      directlyExecutable: executableDecisions.some((d) => d !== 'dismiss'),
      executableDecisions,
      decisionEvaluations: evaluations,
      reasons: parsed.reasons.length > 0 ? parsed.reasons : fromLink.reasons,
      blockers: parsed.blockers.length > 0 ? parsed.blockers : fromLink.blockers,
      sources: sources.map((s) => ({ eventId: s.eventId, role: s.role })),
      independentEvidence: summary.independent,
      recallEligible: false as const,
      createdAtMs: row.created_ms,
    };
  });
}

export type PendingConfirmResult = {
  memoryId: string;
  decision: PendingDecision;
  alreadyProcessed: boolean;
  /** executed=本次执行；already_processed=同决定重试；blocked=保留待确认未执行。 */
  outcome: 'executed' | 'already_processed' | 'blocked';
  /** blocked 时的稳定原因码。 */
  reason?: string;
  /** 已记录的原决定（already_processed 时与 decision 相同）。 */
  processedDecision?: PendingDecision | null;
  relatedMemoryId?: string;
  /** append 时证据实际落入版本；apply 时新版本；其余为目标当前/原始版本。 */
  relatedRevision?: number;
  /** 原始固定关联版本。 */
  targetRevision?: number | null;
  /** 目标当前版本。 */
  currentRevision?: number | null;
  targetChanged?: boolean;
  appendMode?: 'current' | 'historical';
  executableDecisions?: PendingDecision[];
  independentEvidence?: number;
};

/** 决定记录编码：与处理同事务写入待确认版本状态 note，重启/恢复后可查。 */
function pendingDecisionNote(
  baseNote: string | null,
  input: {
    decision: PendingDecision;
    targetRef: VersionRef | null;
    resultRef: VersionRef | null;
    nowMs: number;
    appendMode?: 'current' | 'historical';
  },
): string {
  const parts: string[] = [];
  if (baseNote !== null && baseNote.length > 0 && !baseNote.includes('pending_decision:')) parts.push(baseNote);
  parts.push(`pending_decision:${input.decision}`);
  if (input.targetRef !== null) parts.push(`decision_target:${refKey(input.targetRef)}`);
  if (input.resultRef !== null) parts.push(`decision_result:${refKey(input.resultRef)}`);
  parts.push(`decided_ms:${input.nowMs}`);
  if (input.appendMode !== undefined) parts.push(`append_mode:${input.appendMode}`);
  return parts.join(';');
}

export type PendingDecisionRecord = {
  memoryId: string;
  status: string;
  factStatus: string | null;
  decision: PendingDecision | null;
  targetRef: VersionRef | null;
  resultRef: VersionRef | null;
  decidedAtMs: number | null;
  appendMode: 'current' | 'historical' | null;
};

function parsePendingDecisionNote(note: string | null): Omit<PendingDecisionRecord, 'memoryId' | 'status' | 'factStatus'> {
  const empty = { decision: null, targetRef: null, resultRef: null, decidedAtMs: null, appendMode: null } as const;
  if (note === null) return { ...empty };
  const refOf = (key: string): VersionRef | null => {
    const m = new RegExp(`${key}:([^;#]+)#(\\d+)`).exec(note);
    return m === null ? null : { memoryId: m[1] as string, revision: Number(m[2]) };
  };
  const dm = /pending_decision:(append_evidence|activate_independent|apply_as_revision|dismiss)/.exec(note);
  let decision = (dm?.[1] as PendingDecision | undefined) ?? null;
  if (decision === null) {
    // M3.1 旧决定 note 的确定性映射（无结构化记录时仍可辨认原决定）。
    if (note.includes('pending_confirmed_same_fact')) decision = 'append_evidence';
    else if (note.includes('pending_confirmed_independent_by_owner')) decision = 'activate_independent';
    else if (note.includes('pending_applied_as_revision')) decision = 'apply_as_revision';
    else if (note.includes('pending_dismissed_by_owner')) decision = 'dismiss';
  }
  const decided = /decided_ms:(\d+)/.exec(note);
  const mode = /append_mode:(current|historical)/.exec(note);
  return {
    decision,
    targetRef: refOf('decision_target') ?? parseRecordedRelatedRef(note),
    resultRef: refOf('decision_result'),
    decidedAtMs: decided === null ? null : Number(decided[1]),
    appendMode: (mode?.[1] as 'current' | 'historical' | undefined) ?? null,
  };
}

/** 查询一条（原）待确认的决定记录；仍待确认时 decision=null；不存在返回 null。 */
export function getPendingDecision(db: DbAdapter, memoryId: string): PendingDecisionRecord | null {
  const row = getMemory(db, memoryId);
  if (row === undefined) return null;
  const state = versionState(db, row.id, row.revision);
  let parsed = parsePendingDecisionNote(state?.note ?? null);
  if (parsed.decision === null || parsed.targetRef === null || parsed.resultRef === null) {
    // 状态 note 与 link note 互补合并（旧数据/修复后记录可能只在一处完整）。
    const link = db.get<{ note: string | null }>(
      `SELECT note FROM memory_version_links
        WHERE from_memory_id=? AND (note LIKE '%pending_decision:%' OR note LIKE '%pending_confirmed_same_fact%')
        ORDER BY created_ms DESC LIMIT 1`,
      memoryId,
    );
    if (link !== undefined) {
      const fromLink = parsePendingDecisionNote(link.note);
      parsed = {
        decision: parsed.decision ?? fromLink.decision,
        targetRef: parsed.targetRef ?? fromLink.targetRef,
        resultRef: parsed.resultRef ?? fromLink.resultRef,
        decidedAtMs: parsed.decidedAtMs ?? fromLink.decidedAtMs,
        appendMode: parsed.appendMode ?? fromLink.appendMode,
      };
    }
  }
  return { memoryId: row.id, status: row.status, factStatus: state?.factStatus ?? null, ...parsed };
}

export function resolvePendingConflicts(
  db: DbAdapter,
  pendingId: string,
  resolution: VersionRef | null,
  resolutionKind: 'kept_left' | 'kept_right' | 'new_version' | 'dismissed_unproven',
  nowMs: number,
  onlyOtherRef?: VersionRef | null,
  // HF4：内部事务原语不含授权假设；所有者入口默认 owner provenance，
  // 协作接续入口传入实际处理者，绝不伪装 owner 确认。
  actor: { resolvedBy: string; note: string } = {
    resolvedBy: 'owner_pending_confirmation', note: 'pending_confirmation_decision',
  },
): void {
  const open = db.all<{
    conflict_key: string; left_memory_id: string; left_revision: number;
    right_memory_id: string; right_revision: number;
  }>(
    `SELECT conflict_key, left_memory_id, left_revision, right_memory_id, right_revision FROM memory_conflicts
      WHERE status='open' AND (left_memory_id=? OR right_memory_id=?)`,
    pendingId, pendingId,
  );
  for (const c of open) {
    // 只终止与本次决定对应的关系：指定目标时不连带解决与其他版本的冲突。
    if (onlyOtherRef !== undefined && onlyOtherRef !== null) {
      const other = c.left_memory_id === pendingId
        ? { memoryId: c.right_memory_id, revision: c.right_revision }
        : { memoryId: c.left_memory_id, revision: c.left_revision };
      if (refKey(other) !== refKey(onlyOtherRef)) continue;
    }
    const kind = resolutionKind === 'kept_left' || resolutionKind === 'kept_right'
      ? (resolution !== null && c.left_memory_id === resolution.memoryId ? 'kept_left' : 'kept_right')
      : resolutionKind;
    resolveConflict(db, {
      conflictKey: c.conflict_key,
      status: kind === 'dismissed_unproven' ? 'dismissed' : 'resolved',
      resolutionKind: kind,
      resolution,
      resolvedBy: actor.resolvedBy,
      nowMs,
      note: actor.note,
    });
  }
}

export function retirePending(
  db: DbAdapter,
  pending: MemoryRow,
  factStatus: FactStatus,
  nowMs: number,
  note: string,
): void {
  db.run("UPDATE memories SET status='superseded', auto_recall=0, updated_ms=? WHERE id=?", nowMs, pending.id);
  const state = versionState(db, pending.id, pending.revision);
  if (state !== undefined && state.recognizedUntilMs === null) {
    closeRecognition(db, pending.id, pending.revision, nowMs, factStatus, nowMs, note);
  } else if (state !== undefined) {
    // 同版本退役正文未变：保留该版本声明段，只更新状态原因/决定元数据。
    const parsed = parseFactClaimNote(state.note);
    db.run(
      'UPDATE memory_version_states SET note=?, updated_ms=? WHERE memory_id=? AND revision=?',
      noteWithFactClaim(note, parsed.state === 'declared' ? parsed.claim : undefined),
      nowMs, pending.id, pending.revision,
    );
  }
  reindexMemory(db, pending.id);
}

/**
 * 后续合法确认：所有者对一条待确认事实作出决定（同事务复核后执行）。
 * - append_evidence：与原始关联版等价的证据经统一追加并入该版本；
 *   目标未变进当前版，目标已变化且原始版为合法历史版时只进历史版；
 * - activate_independent：独立事实激活（同主体已有 active 时不绕冲突）；
 * - apply_as_revision：经 M2 演进成为目标下一个版本，历史不覆盖当前；
 * - dismiss：只终止待确认及其对应关系，不影响目标事实。
 * 不可执行时保留待确认并返回 outcome='blocked' 与原因（不算已处理）；
 * 同决定重试幂等 alreadyProcessed；不同决定第二次抛 OPERATION_CONFLICT，
 * 原决定与结果经 getPendingDecision 可查。
 */
export function confirmPending(
  db: DbAdapter,
  store: Store,
  input: { memoryId: string; decision: PendingDecision; nowMs?: number },
): PendingConfirmResult {
  const now = input.nowMs ?? Date.now();
  return db.transaction((): PendingConfirmResult => {
    const pending = getMemory(db, input.memoryId);
    if (pending === undefined) throw new UmcmError('NOT_FOUND', '待确认记忆不存在');
    const state = versionState(db, pending.id, pending.revision);
    if (pending.status !== 'review' || state?.factStatus !== 'pending_confirmation') {
      const record = getPendingDecision(db, pending.id);
      if (record !== null && record.decision === input.decision) {
        return {
          memoryId: pending.id, decision: input.decision, alreadyProcessed: true,
          outcome: 'already_processed', processedDecision: record.decision,
          ...(record.resultRef === null ? {} : { relatedMemoryId: record.resultRef.memoryId, relatedRevision: record.resultRef.revision }),
          targetRevision: record.targetRef?.revision ?? null,
          ...(record.appendMode === null ? {} : { appendMode: record.appendMode }),
        };
      }
      throw new UmcmError(
        'OPERATION_CONFLICT',
        record?.decision != null
          ? `待确认已按决定 ${record.decision} 处理，不能再执行 ${input.decision}；原决定与结果可查`
          : `待确认已不在待确认状态（status=${pending.status}），且无可辨认的原决定记录，不能执行 ${input.decision}`,
      );
    }

    const assoc = pendingAssociation(db, pending);
    const sources = pendingSourcesOf(db, pending);
    const evaluations = evaluatePendingDecisions(db, store, pending, assoc, sources);
    const evaluation = evaluations.find((e) => e.decision === input.decision) as PendingDecisionEvaluation;
    const executableDecisions = evaluations.filter((e) => e.executable).map((e) => e.decision);
    const target = assoc.target;
    const baseResult = {
      memoryId: pending.id, decision: input.decision,
      targetRevision: assoc.targetRef?.revision ?? null,
      currentRevision: target?.revision ?? null,
      targetChanged: assoc.targetChanged,
      executableDecisions,
      ...(target === undefined ? {} : { relatedMemoryId: target.id }),
    };

    if (!evaluation.executable) {
      // 兼容既有语义：目标未变时同主体独立激活冲突以异常报告。
      if (input.decision === 'activate_independent' && !assoc.targetChanged
        && (evaluation.reason ?? '').startsWith('active_subject_clash')) {
        throw new UmcmError('OPERATION_CONFLICT', '同主体已有 active 记忆，不能独立激活；请选择 append_evidence / apply_as_revision / dismiss');
      }
      return {
        ...baseResult, alreadyProcessed: false, outcome: 'blocked',
        reason: evaluation.reason ?? 'not_executable',
        ...(assoc.targetRef === null ? {} : { relatedRevision: assoc.targetRef.revision }),
      };
    }

    if (input.decision === 'dismiss') {
      const note = pendingDecisionNote(state.note, {
        decision: 'dismiss', targetRef: assoc.targetRef, resultRef: assoc.targetRef, nowMs: now,
      });
      retirePending(db, pending, 'retracted', now, note);
      resolvePendingConflicts(
        db, pending.id, assoc.targetRef, 'dismissed_unproven', now,
        assoc.status === 'associated' ? assoc.targetRef : null,
      );
      store.bumpMemoryRevision();
      return {
        ...baseResult, alreadyProcessed: false, outcome: 'executed', processedDecision: 'dismiss',
        ...(assoc.targetRef === null ? {} : { relatedRevision: assoc.targetRef.revision }),
      };
    }

    if (input.decision === 'activate_independent') {
      const note = pendingDecisionNote(state.note, {
        decision: 'activate_independent', targetRef: assoc.targetRef,
        resultRef: { memoryId: pending.id, revision: pending.revision }, nowMs: now,
      });
      db.run(
        "UPDATE memories SET status='active', auto_recall=1, authority='user_confirmed', updated_ms=? WHERE id=?",
        now, pending.id,
      );
      writeVersionState(db, {
        memoryId: pending.id, revision: pending.revision,
        factFromMs: state.factFromMs, factFromCertainty: state.factFromCertainty,
        factToMs: state.factToMs, factToCertainty: state.factToCertainty,
        timeSource: state.timeSource, timePrecision: state.timePrecision,
        factStatus: 'asserted', recordedMs: state.recordedMs, recognizedUntilMs: null,
        changeKind: 'conflict_resolution', evidenceEventId: state.evidenceEventId,
        note, nowMs: now,
      });
      syncCurrentProjection(db, pending.id, pending.revision);
      reindexMemory(db, pending.id);
      resolvePendingConflicts(
        db, pending.id, { memoryId: pending.id, revision: pending.revision }, 'kept_left', now,
        assoc.status === 'associated' ? assoc.targetRef : null,
      );
      store.bumpMemoryRevision();
      return {
        ...baseResult, alreadyProcessed: false, outcome: 'executed', processedDecision: 'activate_independent',
        relatedMemoryId: pending.id, relatedRevision: pending.revision,
      };
    }

    // append_evidence / apply_as_revision 均已通过关联与目标复核。
    if (target === undefined || assoc.targetRef === null) {
      throw new UmcmError('OPERATION_CONFLICT', '待确认事实无固定关联目标，不能执行该决定');
    }

    if (input.decision === 'append_evidence') {
      const appendRevision = evaluation.appendRevision as number;
      const appendMode = evaluation.appendMode as 'current' | 'historical';
      const appended = appendEvidenceToVersion(db, {
        memoryId: target.id, revision: appendRevision, sources, nowMs: now,
      });
      const note = pendingDecisionNote(state.note, {
        decision: 'append_evidence', targetRef: assoc.targetRef,
        resultRef: { memoryId: target.id, revision: appendRevision }, nowMs: now, appendMode,
      });
      recordVersionLink(db, {
        from: { memoryId: pending.id, revision: pending.revision },
        to: { memoryId: target.id, revision: appendRevision },
        linkKind: 'duplicate_of', certainty: 'confirmed',
        evidenceEventId: sources[0]?.eventId ?? null,
        createdBy: 'owner_pending_confirmation', nowMs: now,
        note,
      });
      retirePending(db, pending, 'superseded', now, note);
      resolvePendingConflicts(db, pending.id, assoc.targetRef, 'kept_left', now, assoc.targetRef);
      store.bumpMemoryRevision();
      return {
        ...baseResult, alreadyProcessed: false, outcome: 'executed', processedDecision: 'append_evidence',
        relatedMemoryId: target.id, relatedRevision: appendRevision, appendMode,
        independentEvidence: appended.independentEvidence,
      };
    }

    // apply_as_revision：收敛到 M2 演进单一实现，不再直接写版本/记忆行。
    const relation = parsePendingNote(state.note).relation;
    const isCorrection = relation === 'correction' || sources.some((s) => s.role === 'correction');
    const factFromMs = pending.valid_from_ms ?? target.valid_from_ms;
    const factToMs = pending.valid_to_ms ?? target.valid_to_ms;
    const { nextRevision, appended } = evolveMemoryToNextRevision(db, {
      existing: target, text: pending.text, keywordsJson: pending.keywords_json, kind: pending.kind,
      evidence: pending.evidence, sources, reason: 'pending_confirmation_apply_as_revision', nowMs: now,
      factFromMs,
      factFromCertainty: factFromMs === null ? 'unknown' : 'coarse',
      factToMs,
      factToCertainty: factToMs === null ? 'unknown' : 'coarse',
      timeSource: 'candidate_provided', timePrecision: 'ms',
      changeKind: isCorrection ? 'user_correction' : 'conflict_resolution',
      stateNote: 'pending_confirmed_as_revision_by_owner',
      // HF01 待确认候选自带声明是其正文的本次声明材料；无声明且正文变化时
      // 不继承目标旧声明（decideVersionClaim 统一裁决）。
      claim: (() => {
        const parsed = parseFactClaimNote(state.note);
        return parsed.state === 'declared' ? parsed.claim : undefined;
      })(),
      closeStatus: isCorrection ? 'erroneous' : 'superseded',
      closeNote: 'superseded_by_pending_confirmation',
      linkKind: isCorrection ? 'user_correction' : 'fact_change',
      linkNote: 'pending_confirmed_as_revision_by_owner',
      provenanceNote: 'pending_confirmation',
      createdBy: 'owner_pending_confirmation',
      authority: 'user_confirmed',
    });
    const note = pendingDecisionNote(state.note, {
      decision: 'apply_as_revision', targetRef: assoc.targetRef,
      resultRef: { memoryId: target.id, revision: nextRevision }, nowMs: now,
    });
    retirePending(db, pending, 'superseded', now, note);
    resolvePendingConflicts(
      db, pending.id, { memoryId: target.id, revision: nextRevision }, 'new_version', now, assoc.targetRef,
    );
    store.bumpMemoryRevision();
    return {
      ...baseResult, alreadyProcessed: false, outcome: 'executed', processedDecision: 'apply_as_revision',
      relatedMemoryId: target.id, relatedRevision: nextRevision, currentRevision: nextRevision,
      independentEvidence: appended.independentEvidence,
    };
  });
}

/* ---------------- S5-M3.1 D04：既有重复治理入口（指定作用域、有界、不默认全库自动归并） ---------------- */

export type DuplicateGovernanceItem = {
  aId: string;
  bId: string;
  aRevision: number;
  bRevision: number;
  aSubjectKey: string;
  bSubjectKey: string;
  aText: string;
  bText: string;
  relation: FactRelation;
  decision: string;
  similarity: number;
  blockers: string[];
  reasons: string[];
  aEvidence: { sources: number; independent: number };
  bEvidence: { sources: number; independent: number };
  preview: {
    autoMerge: boolean;
    requiresConfirmation: boolean;
    note: string;
    /** 确认 append_evidence 后退役一方的来源并入保留方，来源事件并集大小。 */
    mergedSourceEvents: number;
    retireStatusAfter: 'superseded';
  };
};

export function scanDuplicates(
  db: DbAdapter,
  opts: { scope: string; scopeId: string; limit?: number; maxPairs?: number; minSimilarity?: number },
): { scope: string; scopeId: string; scanned: number; truncated: boolean; items: DuplicateGovernanceItem[] } {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
  const rows = db.all<MemoryRow>(
    `SELECT * FROM memories WHERE scope=? AND scope_id=? AND status='active'
      ORDER BY id ASC LIMIT ?`,
    opts.scope, opts.scopeId, limit + 1,
  );
  const scanned = rows.slice(0, limit);
  const byId = new Map(scanned.map((r) => [r.id, r] as const));
  const diagnostics = diagnoseDuplicates(
    scanned.map((r) => ({ id: r.id, text: r.text, subjectKey: r.subject_key, scope: r.scope, scopeId: r.scope_id })),
    { minSimilarity: opts.minSimilarity ?? 0.45, maxPairs: Math.min(Math.max(opts.maxPairs ?? 100, 1), 200) },
  );
  const keptBoth = new Set(
    db.all<{ from_memory_id: string; to_memory_id: string }>(
      `SELECT from_memory_id, to_memory_id FROM memory_version_links
        WHERE link_kind='duplicate_of' AND note LIKE 'governance_keep_both%'`,
    ).map((r) => [r.from_memory_id, r.to_memory_id].sort().join('\u0000')),
  );
  const items: DuplicateGovernanceItem[] = [];
  for (const d of diagnostics) {
    if (keptBoth.has([d.aId, d.bId].sort().join('\u0000'))) continue;
    const a = byId.get(d.aId) as MemoryRow;
    const b = byId.get(d.bId) as MemoryRow;
    const aSources = db.all<{ event_id: number }>('SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?', a.id, a.revision);
    const bSources = db.all<{ event_id: number }>('SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?', b.id, b.revision);
    items.push({
      aId: a.id, bId: b.id, aRevision: a.revision, bRevision: b.revision,
      aSubjectKey: a.subject_key, bSubjectKey: b.subject_key, aText: a.text, bText: b.text,
      relation: d.assessment.relation, decision: d.assessment.decision,
      similarity: d.assessment.similarity, blockers: d.assessment.blockers, reasons: d.assessment.reasons,
      aEvidence: { sources: aSources.length, independent: evidenceIdentities(db, a.id, a.revision).filter((i) => i.valid && i.duplicateOf === null && !i.recallDerived).length },
      bEvidence: { sources: bSources.length, independent: evidenceIdentities(db, b.id, b.revision).filter((i) => i.valid && i.duplicateOf === null && !i.recallDerived).length },
      preview: {
        autoMerge: d.preview.autoMerge,
        requiresConfirmation: true,
        note: d.preview.note,
        mergedSourceEvents: new Set([...aSources.map((s) => s.event_id), ...bSources.map((s) => s.event_id)]).size,
        retireStatusAfter: 'superseded',
      },
    });
  }
  return { scope: opts.scope, scopeId: opts.scopeId, scanned: scanned.length, truncated: rows.length > limit, items };
}

/**
 * 确认后合法处理：必须显式 confirm=true（所有者入口），复用统一证据追加事务；
 * keep_both 只登记治理决定，后续扫描不再重复提示该对。
 */
export function applyDuplicateGovernance(
  db: DbAdapter,
  store: Store,
  input: { keepId: string; retireId: string; decision: 'append_evidence' | 'keep_both'; confirm: boolean; nowMs?: number },
): { keepId: string; retireId: string; decision: string; independentEvidence?: number } {
  if (input.confirm !== true) throw invalid('重复治理处理必须显式 confirm=true，不默认自动归并');
  if (input.keepId === input.retireId) throw invalid('keepId 与 retireId 不能相同');
  const now = input.nowMs ?? Date.now();
  return db.transaction(() => {
    const keep = getMemory(db, input.keepId);
    const retire = getMemory(db, input.retireId);
    if (keep === undefined || retire === undefined) throw new UmcmError('NOT_FOUND', '治理目标记忆不存在');
    if (keep.scope !== retire.scope || keep.scope_id !== retire.scope_id) {
      throw new UmcmError('OPERATION_CONFLICT', '跨作用域记忆不能归并治理');
    }
    if (input.decision === 'keep_both') {
      recordVersionLink(db, {
        from: { memoryId: retire.id, revision: retire.revision },
        to: { memoryId: keep.id, revision: keep.revision },
        linkKind: 'duplicate_of', certainty: 'unknown',
        createdBy: 'owner_duplicate_governance', nowMs: now,
        note: 'governance_keep_both:owner_confirmed_independent',
      });
      store.bumpMemoryRevision();
      return { keepId: keep.id, retireId: retire.id, decision: input.decision };
    }
    if (keep.status !== 'active' || retire.status !== 'active') {
      throw new UmcmError('OPERATION_CONFLICT', '只有两条 active 记忆可经治理归并');
    }
    const retireSources: MemorySourceRef[] = db
      .all<{ event_id: number; role: string }>(
        'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id ASC',
        retire.id, retire.revision,
      )
      .map((s) => ({ eventId: s.event_id, role: s.role as MemorySourceRef['role'], quote: '' }));
    const appended = appendEvidenceToVersion(db, { memoryId: keep.id, revision: keep.revision, sources: retireSources, nowMs: now });
    recordVersionLink(db, {
      from: { memoryId: retire.id, revision: retire.revision },
      to: { memoryId: keep.id, revision: keep.revision },
      linkKind: 'duplicate_of', certainty: 'confirmed',
      evidenceEventId: retireSources[0]?.eventId ?? null,
      createdBy: 'owner_duplicate_governance', nowMs: now,
      note: 'governance_confirmed_duplicate_by_owner',
    });
    retirePending(db, retire, 'superseded', now, 'duplicate_governance_retired');
    resolvePendingConflicts(db, retire.id, { memoryId: keep.id, revision: keep.revision }, 'kept_left', now);
    store.bumpMemoryRevision();
    return { keepId: keep.id, retireId: retire.id, decision: input.decision, independentEvidence: appended.independentEvidence };
  });
}

/* ---------------- S5-M3.1 D03：自定义别名（schema006 可表达范围） ----------------
 * 可表达：项目别名（projects.name/aliases_json，所有者经项目写入声明，作用域=项目；
 * 中英名/简称可并列登记；同名多项目 → 歧义不确认；已归档项目别名 → 历史名候选）。
 * 推断别名（semantic.resolveAlias）仅候选发现，不改权威身份。
 * 不可表达（需 007，见交付报告最小设计）：通用实体（人/产品/组织）别名注册表——
 * 来源事件、声明者、有效期、改名历史、作用域层级在 schema006 无表可存；
 * memory_controls.aliases_json 是遗忘控制选择器，借用会误抑制，禁止挪用。
 */

export type CustomAliasResolution = {
  alias: string;
  canonical: string | null;
  kind: 'project' | 'builtin' | null;
  certainty: 'confirmed' | 'candidate' | 'unknown';
  scope: string | null;
  source: 'project_registry_owner_declared' | 'project_registry_historical' | 'inferred_builtin' | 'none';
  historical: boolean;
  candidates: { id: string; name: string; status: string }[];
  reason: string;
};

export function resolveCustomAlias(db: DbAdapter, aliasText: string, context = ''): CustomAliasResolution {
  const alias = normalizeText(aliasText).trim();
  const projects = db.all<{ id: string; name: string; aliases_json: string; status: string }>(
    'SELECT id, name, aliases_json, status FROM projects ORDER BY id ASC LIMIT 1000',
  );
  const matches = projects.filter((p) => {
    if (normalizeText(p.name).trim() === alias) return true;
    let aliases: string[] = [];
    try { aliases = JSON.parse(p.aliases_json) as string[]; } catch { aliases = []; }
    return aliases.some((a) => normalizeText(a).trim() === alias);
  });
  const active = matches.filter((p) => p.status === 'active');
  const candidates = matches.map((p) => ({ id: p.id, name: p.name, status: p.status }));
  if (active.length === 1) {
    const p = active[0] as (typeof active)[number];
    return {
      alias: aliasText, canonical: p.id, kind: 'project', certainty: 'confirmed',
      scope: `project:${p.id}`, source: 'project_registry_owner_declared',
      historical: false, candidates, reason: 'unique_active_project_alias',
    };
  }
  if (active.length > 1) {
    return {
      alias: aliasText, canonical: null, kind: 'project', certainty: 'unknown',
      scope: null, source: 'project_registry_owner_declared',
      historical: false, candidates, reason: 'same_alias_multiple_active_projects',
    };
  }
  if (matches.length > 0) {
    return {
      alias: aliasText, canonical: null, kind: 'project', certainty: 'candidate',
      scope: null, source: 'project_registry_historical',
      historical: true, candidates, reason: 'alias_only_on_archived_project',
    };
  }
  const inferred = resolveAlias(aliasText, context);
  if (inferred.canonical !== null) {
    return {
      alias: aliasText, canonical: inferred.canonical, kind: 'builtin',
      // 推断别名仅候选发现：即使内置规则给出 confirmed 语境，也只作候选，不改权威身份。
      certainty: 'candidate', scope: inferred.scopeHint, source: 'inferred_builtin',
      historical: false, candidates: [], reason: inferred.reason,
    };
  }
  return {
    alias: aliasText, canonical: null, kind: null, certainty: 'unknown',
    scope: null, source: 'none', historical: false, candidates: [], reason: inferred.reason,
  };
}
