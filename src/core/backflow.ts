import type { DbAdapter } from './db';
import { Store, newId } from './store';
import { MEMORY_TEXT_MAX, type MemoryCandidate } from '../contracts/memory';
import type { ExtractionInput } from '../contracts/extract';
import { assessFactPair, assessSemanticBackflow, type FactPairAssessment, type FactRelation } from './merge';
import { noteWithFactClaim } from './fact-relation';
import { eventClass } from './source-class';
import { checkEvidenceList, hasHumanDirectEvidence } from './evidence';
import { appendEvidenceToVersion } from './evidence-append';
import { evidenceSummary } from './evidence-identity';
import { writeVersionState } from './version-state';
import { addProvenanceEdge, recordVersionLink } from './lineage';
import { canonicalConversationScopeId, conversationScopeId, normalizeSubjectKey, parseConversationScopeId } from './identity';
import { assertNoSecrets, checkCandidateControls, type CandidateOutcome } from './memory';
import { normalizeText } from './tokenize';

/**
 * S5-M3.1 L01–L03 / E01：语义防回流接入生产提取（模型输出 → 证据验证 → 写入之间）。
 *
 * 链路分工（语义相似不作来源证明）：
 * - 摄入/来源分类（source-class.ts）只认确定性信号：召回标记、指纹、结构化元数据。
 *   已知派生事件 independent_of_recall=0，永不计入独立证据（evidence-identity.ts）。
 * - 本模块把语义相似作为「派生/重复转述发现信号」：候选与本轮召回进提取上下文的
 *   既有记忆、或紧邻助手 support（改写/翻译/摘要转述）高度相似且无用户保护信号时，
 *   只标「不确定」并落待确认（review + pending_confirmation），不新建 active 重复、
 *   不追加独立证据、不制造新版本；相似本身不证明同源，血缘边 certainty='unknown'。
 * - 用户确认/补充/纠正/采纳/新事实（关系为 supplement/fact_change/correction/
 *   conflict/independent_attribute/historical_backfill，或引文带明确确认/纠正/补充
 *   标记，或 correction 角色）受保护，照常进入权威写入流程 commitCandidates。
 * - 已知派生来源混入候选时先剥离（有独立真人直接证据时）；全部直接证据已知派生时
 *   不在此放行，交 commitCandidates 以 recall_derived_direct_only 拒绝（不削弱既有语义）。
 * - 只处理单个模型候选，永不因相似过滤整条真人消息：同消息的其他新事实候选照常通过；
 *   短文本（规范化 <8 字）相似度不可靠，不单独触发不确定标记（不重引入短文本指纹误过滤）。
 */

export type BackflowDecision = 'pass' | 'pending_uncertain';

export type BackflowAssessment = {
  decision: BackflowDecision;
  /** 与最相近既有记忆的事实关系（无既有记忆时为 null）。 */
  relation: FactRelation | null;
  similarity: number;
  supportSimilarity: number;
  protectedUserSignal: boolean;
  /** 已知派生自召回内容的来源事件（确定性分类，非语义推断）。 */
  knownDerivedSourceIds: number[];
  /** 因已知派生被剥离、不进入写入的来源事件。 */
  strippedSourceIds: number[];
  relatedMemoryId: string | null;
  relatedRevision: number | null;
  blockers: string[];
  reasons: string[];
};

export type BackflowContext = {
  existingMemories: ExtractionInput['existingMemories'];
  /** 本轮实际发送给模型的事件（candidate=真人候选，support=紧邻助手上下文）。 */
  events: ExtractionInput['events'];
  /** 事件来源分类覆盖（评测/契约测试可注入；生产缺省读 event_source_class）。 */
  sourceClasses?: Map<number, { originKind: string; independentOfRecall: boolean; certainty: string }>;
};

const CONFIRM = /(没错|确实是|确实|正是|我确认|确认一下|就是这样|说得对|that's right|that is right|confirmed)/i;
const CONFIRM_ACK = /(^|[，。；、\s])(对|是的|对的|嗯对|yes|correct)([，。；、！!\s]|$)/i;
const CORRECTION = /(不对|不是[^，。；]{0,24}是|纠正|更正|改成|改到|应该是|说错|记混|其实是|actually|correction)/i;
const SUPPLEMENT = /(补充|另外我|另外还|还有我|还有一|再加|同时我|新换了|刚换了|已经换|additionally|also,? i)/i;
const ADOPT = /(就按你说的|按你说的|采用这个|决定采用|决定用|就这么定|同意这个|我采纳|adopt)/i;
// 「现在/目前」单独出现只是现行复述（正是转述回流的形态），不构成保护信号；
// 须带已完成的变化动作（已经/搬到/换成/改用/不再）才视为用户陈述真实变化。
const CHANGE = /(已经|搬到|换成|改用|不再|从今天起|从今以后|moved|changed)/i;
const MERE_ACK = /^(嗯+|哦+|好+|好的|知道了|明白了?|收到|ok|okay|yes)[。！!.\s]*$/i;
const QUESTION = /[?？]|吗[。\s]*$|什么|哪[个里]|是否|是不是/;

function normalized(text: string): string {
  return normalizeText(text).replace(/[\s，。；;、,.!?！？「」『』""'']/g, '');
}

/** 用户保护信号：确认/纠正/补充/采纳标记或 correction 角色。仅凭「嗯/好」不构成确认。 */
export function hasProtectedUserSignal(cand: MemoryCandidate): boolean {
  if (cand.sources.some((s) => s.role === 'correction')) return true;
  const quotes = cand.sources.filter((s) => s.role === 'direct').map((s) => s.quote);
  return quotes.some(
    (q) => !MERE_ACK.test(q.trim()) && (CONFIRM.test(q) || CONFIRM_ACK.test(q) || CORRECTION.test(q) || SUPPLEMENT.test(q) || ADOPT.test(q) || CHANGE.test(q)),
  );
}

function isMereAck(cand: MemoryCandidate): boolean {
  const directs = cand.sources.filter((s) => s.role === 'direct' || s.role === 'correction');
  return directs.length > 0 && directs.every((s) => MERE_ACK.test(s.quote.trim()));
}

const PASS_RELATIONS = new Set<FactRelation>([
  'correction', 'supplement', 'independent_attribute', 'fact_change', 'historical_backfill', 'conflict',
]);

/**
 * 单候选防回流评估（纯判定，不写库）。
 * knownDerived 只来自确定性来源分类；similarity 只发现疑似转述，结论上限是「不确定」。
 */
export function assessCandidateBackflow(
  cand: MemoryCandidate,
  ctx: BackflowContext,
  knownDerived: ReadonlySet<number> = new Set(),
): BackflowAssessment {
  const reasons: string[] = [];
  const directIds = cand.sources.filter((s) => s.role === 'direct' || s.role === 'correction').map((s) => s.eventId);
  const knownDerivedSourceIds = cand.sources.map((s) => s.eventId).filter((id) => knownDerived.has(id));
  const independentDirect = directIds.filter((id) => !knownDerived.has(id));
  const allDirectDerived = directIds.length > 0 && independentDirect.length === 0;
  if (knownDerivedSourceIds.length > 0) reasons.push('known_derived_source');
  if (allDirectDerived) reasons.push('known_derived_direct_only_commit_rejects');

  const protectedByMarker = hasProtectedUserSignal(cand);
  const candLen = normalized(cand.text).length;

  // 与本轮召回进提取上下文的既有记忆比对（改写/翻译/摘要转述的发现信号）。
  let best: { mem: ExtractionInput['existingMemories'][number]; pair: FactPairAssessment } | null = null;
  for (const mem of ctx.existingMemories) {
    const pair = assessFactPair(
      {
        text: mem.text, subjectKey: mem.subjectKey,
        validFromMs: mem.validFromMs ?? null, validToMs: mem.validToMs ?? null,
      },
      {
        text: cand.text, subjectKey: cand.subjectKey,
        validFromMs: cand.validFromMs ?? null, validToMs: cand.validToMs ?? null,
        correction: cand.sources.some((s) => s.role === 'correction'),
        derivedFromKnown: allDirectDerived,
        sourceRole: allDirectDerived ? 'derived' : cand.sources.some((s) => s.role === 'correction') ? 'correction' : 'direct',
      },
    );
    const isTarget = cand.targetId !== undefined && cand.targetId === mem.id;
    if (best === null || isTarget || pair.similarity > best.pair.similarity) {
      best = { mem, pair };
      if (isTarget) break;
    }
  }
  const relation = best?.pair.relation ?? null;
  const similarity = best?.pair.similarity ?? 0;
  const semantic = assessSemanticBackflow(cand.text, ctx.existingMemories.map((m) => m.text), {
    userConfirmed: protectedByMarker,
    userCorrection: cand.sources.some((s) => s.role === 'correction'),
    hasNewFact: relation !== null && relation !== 'conflict' && PASS_RELATIONS.has(relation),
  });
  const protectedUserSignal = semantic.protectedUserSignal;
  if (protectedUserSignal) reasons.push('protected_user_signal');

  // 与紧邻助手 support 比对：助手转述/摘要/建议被模型当作用户事实的发现信号。
  const supports = ctx.events.filter((e) => e.role === 'support');
  const supportSimilarity = supports.length === 0
    ? 0
    : assessSemanticBackflow(cand.text, supports.map((e) => e.text)).similarity;
  const directQuotes = cand.sources.filter((s) => s.role === 'direct').map((s) => s.quote);
  const quoteInSupport = directQuotes.some((q) => {
    const nq = normalized(q);
    return nq.length >= 6 && supports.some((e) => !QUESTION.test(e.text) && normalized(e.text).includes(nq));
  });
  const citesSupport = cand.sources.some((s) => supports.some((e) => e.eventId === s.eventId));

  const base: BackflowAssessment = {
    decision: 'pass',
    relation,
    similarity,
    supportSimilarity,
    protectedUserSignal,
    knownDerivedSourceIds,
    strippedSourceIds: [],
    relatedMemoryId: best !== null && similarity >= 0.35 ? best.mem.id : null,
    relatedRevision: best !== null && similarity >= 0.35 ? best.mem.revision : null,
    blockers: best?.pair.blockers ?? [],
    reasons,
  };

  // expire 是用户对事实区间的明确处置；已知派生-only 交写入层拒绝，此处不拦截。
  if (cand.action === 'expire' || allDirectDerived || protectedUserSignal) return base;
  // 高相似但仅值级 token 差异：改写转述与真实值变化在确定性层面不可区分，
  // 无确认/变化标记、无事实时间证明时标不确定待确认（不新建 active 重复、不虚增独立证据；
  // 真实变化保留在待确认中可确认，不遗漏）。否定/数字/作用域/实体/区间阻断不在此列。
  if (
    (relation === 'conflict' || relation === 'topic_similar')
    && similarity >= 0.65
    && candLen >= 8
    && base.blockers.length > 0
    && base.blockers.every((b) => b === 'value-token-mismatch')
    && cand.validFromMs === undefined
  ) {
    reasons.push('high_similarity_value_token_only', 'similarity_not_source_proof');
    return { ...base, decision: 'pending_uncertain' };
  }
  if (relation !== null && PASS_RELATIONS.has(relation)) {
    reasons.push(`new_or_changed_fact:${relation}`);
    return base;
  }
  // RB2-01 claim 明确变化/纠正且引用或同槽定位既有事实：是新事实信号，
  // 不因词面高相似被当作转述回流拦截（来源资格仍由写入层校验）。
  if ((cand.claim?.relation === 'change' || cand.claim?.relation === 'correction')
    && ctx.existingMemories.some((mem) =>
      cand.claim?.relatedMemoryId === mem.id
      || (mem.claim !== undefined && cand.claim !== undefined
        && mem.claim.aspectKey === cand.claim.aspectKey
        && mem.claim.objectKey !== cand.claim.objectKey))) {
    reasons.push(`fact_claim_${cand.claim.relation}`);
    return base;
  }
  // 短文本相似不可靠：不单独触发（相同短句的真人复述照常追加证据）。
  if (candLen < 8) {
    reasons.push('short_text_similarity_not_used');
    return base;
  }
  const duplicateLike = relation === 'identical' || relation === 'synonymous' || relation === 'derived';
  if (duplicateLike && (similarity >= 0.6 || semantic.likelyDerived)) {
    reasons.push('semantic_similarity_to_recalled_memory', 'similarity_not_source_proof');
    return { ...base, decision: 'pending_uncertain' };
  }
  const supportDerivedLike =
    supportSimilarity >= 0.65 && (isMereAck(cand) || quoteInSupport || (citesSupport && directIds.length === 0));
  if (supportDerivedLike) {
    reasons.push('semantic_similarity_to_assistant_support', 'similarity_not_source_proof');
    return { ...base, decision: 'pending_uncertain' };
  }
  return base;
}

function knownDerivedIds(db: DbAdapter, cand: MemoryCandidate, ctx: BackflowContext): Set<number> {
  const out = new Set<number>();
  for (const s of cand.sources) {
    const injected = ctx.sourceClasses?.get(s.eventId);
    if (injected !== undefined) {
      if (!injected.independentOfRecall) out.add(s.eventId);
      continue;
    }
    try {
      const cls = eventClass(db, s.eventId);
      if (cls !== undefined && !cls.independentOfRecall) out.add(s.eventId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('no such table')) throw err;
    }
  }
  return out;
}

function assertScopeOwnership(db: DbAdapter, scope: string, scopeId: string, eventIds: number[]): void {
  if (scope === 'global') return;
  if (scope === 'project') {
    const active = db.get("SELECT 1 FROM projects WHERE id=? AND status='active'", scopeId);
    if (active === undefined) throw new Error('scope_not_owned:project_missing_or_archived');
    for (const id of eventIds) {
      const row = db.get<{ project_id: string | null }>(
        `SELECT c.project_id FROM events e JOIN conversations c
           ON c.source_id=e.source_id AND c.native_id=e.conversation_id WHERE e.id=?`,
        id,
      );
      if (row?.project_id !== scopeId) throw new Error('scope_not_owned:event_not_in_project');
    }
    return;
  }
  const pair = parseConversationScopeId(scopeId);
  if (pair === null || db.get('SELECT 1 FROM conversations WHERE source_id=? AND native_id=?', pair.sourceId, pair.conversationId) === undefined) {
    throw new Error('scope_not_owned:conversation_missing');
  }
  for (const id of eventIds) {
    const row = db.get<{ source_id: string; conversation_id: string }>('SELECT source_id,conversation_id FROM events WHERE id=?', id);
    if (row === undefined || conversationScopeId(row.source_id, row.conversation_id) !== scopeId) {
      throw new Error('scope_not_owned:event_not_in_conversation');
    }
  }
}

/**
 * 不确定候选落待确认：复用既有待确认结构（review + pending_confirmation + duplicate_of
 * certainty='unknown'），证据经统一追加流程挂载；不进召回、不计独立证据、不改现行事实。
 * 校验与 commitCandidates 同级（来源/控制/作用域/密钥/区间/模态），不得借待确认绕过。
 */
function createUncertainPending(
  db: DbAdapter,
  store: Store,
  cand: MemoryCandidate,
  assessment: BackflowAssessment,
  ctx: { allowedEventIds: Set<number>; sentText: Map<number, string>; nowMs: number },
): CandidateOutcome {
  const subjectKey = normalizeSubjectKey(cand.subjectKey);
  if (cand.text.length === 0 || cand.text.length > MEMORY_TEXT_MAX) throw new Error('text_length');
  assertNoSecrets(cand.text, '记忆正文');
  if (cand.scope === 'global' && cand.scopeId !== '*') throw new Error('scope_id');
  if (cand.scope !== 'global' && cand.scopeId === '*') throw new Error('scope_id');
  let scopeId = cand.scopeId;
  if (cand.scope === 'conversation') {
    const canonical = canonicalConversationScopeId(cand.scopeId);
    if (canonical === null) throw new Error('scope_id');
    scopeId = canonical;
  }
  const check = checkEvidenceList(
    db, store,
    cand.sources.map((s) => ({ eventId: s.eventId, role: s.role, quote: s.quote })),
    { purpose: 'memory', allowed: ctx.allowedEventIds, sentText: ctx.sentText },
  );
  if (!check.ok) throw new Error(check.reason);
  assertScopeOwnership(db, cand.scope, scopeId, cand.sources.map((s) => s.eventId));
  const ctl = checkCandidateControls(db, store, { scope: cand.scope, scopeId, subjectKey }, cand.sources);
  if (!ctl.allowed) throw new Error(ctl.reason ?? 'control_blocked');
  if (cand.validFromMs !== undefined && cand.validToMs !== undefined && cand.validToMs <= cand.validFromMs) {
    throw new Error('invalid_validity_interval');
  }
  // 与 commitCandidates 相同的模态升级检查：计划/猜测不得借待确认变成已完成事实。
  const quotes = cand.sources.map((s) => s.quote).join('\n');
  if (/(计划|打算|可能|也许|或许|想买|准备买)/.test(quotes)
    && !/(已经|买了|完成了|更换了|换了|购入)/.test(quotes)
    && /(已经|已购买|买了|完成了|更换了|购入)/.test(cand.text)) {
    throw new Error('modality_upgrade_plan_to_completed');
  }

  const now = ctx.nowMs;
  const relation = assessment.relation ?? 'derived';
  const note = `pending_relation:${relation};related:${assessment.relatedMemoryId ?? 'none'}#${assessment.relatedRevision ?? 0}`
    + `;reasons:${assessment.reasons.join(',')};blockers:${assessment.blockers.join(',')}`;
  const evidence = hasHumanDirectEvidence(cand.sources) ? cand.evidence : 'tentative';

  const dupRows = db.all<{ id: string; revision: number; text: string }>(
    `SELECT id, revision, text FROM memories
      WHERE scope=? AND scope_id=? AND status='review' AND (subject_key=? OR text=?)
      ORDER BY created_ms ASC, id ASC LIMIT 100`,
    cand.scope, scopeId, subjectKey, cand.text,
  );
  const dup = dupRows.find((r) => normalized(r.text) === normalized(cand.text));
  let pendingId: string;
  let deduped = false;
  if (dup !== undefined) {
    pendingId = dup.id;
    deduped = true;
    appendEvidenceToVersion(db, { memoryId: dup.id, revision: dup.revision, sources: cand.sources, nowMs: now });
  } else {
    pendingId = newId();
    db.run(
      `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
         pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id)
       VALUES(?,?,?,?,?,?,?,'review',?,1,0,0,'inferred',1,?,?,?,?,?)`,
      pendingId, cand.scope, scopeId, cand.kind, subjectKey, cand.text, JSON.stringify(cand.keywords),
      evidence, cand.validFromMs ?? null, cand.validToMs ?? null, now, now,
      cand.sources[0]?.eventId ?? null,
    );
    db.run(
      'INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,?)',
      pendingId, 1, cand.text, cand.reason, now,
    );
    appendEvidenceToVersion(db, { memoryId: pendingId, revision: 1, sources: cand.sources, nowMs: now, touchMemory: false });
    writeVersionState(db, {
      memoryId: pendingId, revision: 1,
      factFromMs: cand.validFromMs ?? null,
      factFromCertainty: cand.validFromMs === undefined ? 'unknown' : 'coarse',
      factToMs: cand.validToMs ?? null,
      factToCertainty: cand.validToMs === undefined ? 'unknown' : 'coarse',
      timeSource: 'extraction_backflow_guard',
      factStatus: 'pending_confirmation',
      recordedMs: now,
      changeKind: 'initial',
      evidenceEventId: cand.sources[0]?.eventId ?? null,
      note: noteWithFactClaim(note, cand.claim),
      nowMs: now,
    });
  }
  if (assessment.relatedMemoryId !== null && assessment.relatedRevision !== null) {
    recordVersionLink(db, {
      from: { memoryId: pendingId, revision: 1 },
      to: { memoryId: assessment.relatedMemoryId, revision: assessment.relatedRevision },
      linkKind: 'duplicate_of',
      certainty: 'unknown',
      createdBy: 'extraction_backflow_guard',
      nowMs: now,
      note: `pending_relation:${relation};reasons:${assessment.reasons.join(',')};blockers:${assessment.blockers.join(',')};similarity:${assessment.similarity.toFixed(3)}`,
    });
    // 不确定来源关系显式登记为 unknown 血缘：可溯，但不冒充已证明派生。
    for (const s of cand.sources.filter((x) => x.role === 'direct' || x.role === 'correction')) {
      addProvenanceEdge(db, {
        fromKind: 'event', fromId: String(s.eventId),
        toKind: 'memory_version', toId: `${assessment.relatedMemoryId}#${assessment.relatedRevision}`,
        relation: 'wasDerivedFrom', certainty: 'unknown', eventId: s.eventId, nowMs: now,
        note: 'semantic_similarity_only_not_source_proof',
      });
    }
  }
  const independentEvidence = assessment.relatedMemoryId !== null && assessment.relatedRevision !== null
    ? evidenceSummary(db, assessment.relatedMemoryId, assessment.relatedRevision).independent
    : 0;
  return {
    subjectKey: cand.subjectKey,
    action: cand.action,
    result: 'review',
    memoryId: pendingId,
    revision: 1,
    reason: deduped ? 'backflow_uncertain_pending_duplicate' : 'backflow_uncertain_pending_confirmation',
    relation,
    ...(assessment.relatedMemoryId !== null ? { relatedMemoryId: assessment.relatedMemoryId } : {}),
    blockers: assessment.blockers,
    independentEvidence,
  };
}

export type GuardResult = {
  /** 进入权威写入流程的候选（已知派生来源已剥离）。 */
  pass: MemoryCandidate[];
  /** 与输入等长对齐：非 null 表示该候选已被守卫处置（待确认/拒绝），不再进入写入。 */
  outcomes: (CandidateOutcome | null)[];
  assessments: BackflowAssessment[];
};

/**
 * 生产提取守卫入口（completeRun 事务内、commitCandidates 之前调用）。
 * 逐候选处置：一个候选被标不确定不影响同批其他候选与整条真人消息的提取资格。
 */
export function guardExtractionCandidates(
  db: DbAdapter,
  store: Store,
  candidates: MemoryCandidate[],
  ctx: BackflowContext & { allowedEventIds: Set<number>; sentText: Map<number, string>; nowMs: number },
): GuardResult {
  const pass: MemoryCandidate[] = [];
  const outcomes: (CandidateOutcome | null)[] = [];
  const assessments: BackflowAssessment[] = [];
  let changed = false;
  for (const cand of candidates) {
    const known = knownDerivedIds(db, cand, ctx);
    // 提取上下文的语义候选可能漏召既有记忆（如跨语言转述）：按主体/目标做确定性
    // 身份补查，避免「没召回进来」成为回流重复写入的通道。补查只读 active 行。
    let effectiveCtx = ctx;
    try {
      const subjectKey = normalizeSubjectKey(cand.subjectKey);
      const scopeId = cand.scope === 'conversation'
        ? (canonicalConversationScopeId(cand.scopeId) ?? cand.scopeId)
        : cand.scopeId;
      const rows = db.all<{
        id: string; revision: number; subject_key: string; text: string;
        valid_from_ms: number | null; valid_to_ms: number | null; created_ms: number;
      }>(
        `SELECT id, revision, subject_key, text, valid_from_ms, valid_to_ms, created_ms FROM memories
          WHERE status='active' AND ((scope=? AND scope_id=? AND subject_key=?) OR id=?) LIMIT 20`,
        cand.scope, scopeId, subjectKey, cand.targetId ?? '',
      );
      const seen = new Set(ctx.existingMemories.map((m) => m.id));
      const extra = rows.filter((r) => !seen.has(r.id)).map((r) => ({
        id: r.id, revision: r.revision, subjectKey: r.subject_key, text: r.text,
        ...(r.valid_from_ms !== null ? { validFromMs: r.valid_from_ms } : {}),
        ...(r.valid_to_ms !== null ? { validToMs: r.valid_to_ms } : {}),
        createdAtMs: r.created_ms,
      }));
      if (extra.length > 0) effectiveCtx = { ...ctx, existingMemories: [...ctx.existingMemories, ...extra] };
    } catch {
      // 主体键非法等情况交后续校验/写入层拒绝，守卫不因此放行或误杀。
      effectiveCtx = ctx;
    }
    const assessment = assessCandidateBackflow(cand, effectiveCtx, known);
    // 已知派生来源剥离：仍有独立真人直接证据时，派生来源不进入写入、不计独立证据。
    let effective = cand;
    const remaining = cand.sources.filter((s) => !known.has(s.eventId));
    if (known.size > 0 && hasHumanDirectEvidence(remaining)) {
      effective = { ...cand, sources: remaining };
      assessment.strippedSourceIds = [...known];
      assessment.reasons.push('known_derived_sources_stripped');
    }
    assessments.push(assessment);
    if (assessment.decision === 'pass') {
      pass.push(effective);
      outcomes.push(null);
      continue;
    }
    db.exec('SAVEPOINT umcm_backflow');
    try {
      const outcome = createUncertainPending(db, store, effective, assessment, ctx);
      db.exec('RELEASE umcm_backflow');
      changed = true;
      outcomes.push(outcome);
    } catch (err) {
      try { db.exec('ROLLBACK TO umcm_backflow'); } catch { /* 回滚失败保留原始错误 */ }
      try { db.exec('RELEASE umcm_backflow'); } catch { /* 无活动 savepoint 时忽略 */ }
      outcomes.push({
        subjectKey: cand.subjectKey,
        action: cand.action,
        result: 'rejected',
        reason: err instanceof Error ? err.message : 'backflow_guard_invalid',
        ...(assessment.relation !== null ? { relation: assessment.relation } : {}),
        blockers: assessment.blockers,
      });
    }
  }
  if (changed) store.bumpMemoryRevision();
  return { pass, outcomes, assessments };
}
