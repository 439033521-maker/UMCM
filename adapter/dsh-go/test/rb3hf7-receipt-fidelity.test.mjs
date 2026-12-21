/**
 * HF7-02 专项：回执投影语义保真。
 * - 真实 FA-W13-8（Rework4 旧库 legacy → HF7 Core replay1/replay2/补齐/合法
 *   复验）经正式 memory_observation definition.output.render 断言保真；
 * - false/null/0/空数组、review/deferred/冲突、部分召回、分页/stale、
 *   逐字证据、极端 ID/超预算、错误信封的跨分支断言；
 * - 同真实结果新旧（HF6 形状）业务等价与体积对照（字符/bytes，不估 Token）。
 * 字段分类见证据 hf7-02-field-matrix.md：类1/2 保留，仅类3 诊断/重复可省。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools, renderResult, renderStructuredResult } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

const APP = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);

function tools() {
  const config = resolveConfig({
    collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: false,
  });
  return buildTools({
    config,
    client: { call: async () => ({}), health: async () => null, status: () => ({}) },
    collector: { status: () => ({}), flush: async () => {} },
    state: { sourceId: 's', registered: false, coreIdentity: {}, summary: () => ({}) },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  });
}
const obsRender = (result) => tools().find((t) => t.name === 'memory_observation')
  .output.render({}, { ok: true, status: 'ok', message: '', data: { result } })[0];
const parse = (part) => JSON.parse(part.text.slice(part.text.indexOf('\n') + 1));
const render = (data, budget = 4000) => parse(
  renderStructuredResult({}, { ok: true, status: 'ok', message: '', data }, budget)[0]);

test('HF7-02 真实 FA-W13-8：replay1/replay2/维护 pending/补齐/合法复验经正式 render 保真', (t) => {
  assert.ok(existsSync(join(APP, 'dist', 'src', 'core', 'observation.js')),
    'dist 未构建：先 npm run build 再跑本专项');
  const oldApp = [
    join(APP, '..', '..', '..', '..', 'umcm_m42_rework5_work', 'baseline_project', 'UMCM_S5_交付包', 'app'),
    join(APP, '..', '..', '..', '..', '..', 'umcm_m42_rework5_work', 'baseline_project', 'UMCM_S5_交付包', 'app'),
  ].find((p) => existsSync(join(p, 'dist', 'src', 'core', 'observation.js')));
  if (!oldApp) { t.skip('Rework4 旧制品树不存在（与 FA-W13-8 同口径跳过）'); return; }
  assert.equal(JSON.parse(readFileSync(join(oldApp, 'package.json'), 'utf8')).version,
    '2.1.0-s5-m4.2-rework4', '旧库必须由真实 Rework4 制品写出');

  const SRC = 'fa-src'; const CONV = 'c1';
  const ON = {
    enabled: true, scopes: ['global', 'project', 'conversation'],
    operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
  };
  const POLICY = { enabled: true, recallEnabled: true, maintenanceBatchSize: 20 };
  const sup = (memoryId, extra = {}) => ({ memoryId, revision: 1, role: 'support', required: true, ...extra });
  const ev = (eventId, quote) => ({ eventId, quote, role: 'direct' });
  const oh = req(join(oldApp, 'dist', 'tests', 'helpers.js'));
  const { ingestBatch: oldIngest } = req(join(oldApp, 'dist', 'src', 'core', 'ingest.js'));
  const { parseBatch: oldParseBatch } = req(join(oldApp, 'dist', 'src', 'contracts', 'events.js'));
  const { parseCollaborativeBatch: oldParseCollab } = req(join(oldApp, 'dist', 'src', 'contracts', 'collaborative.js'));
  const { applyCollaborativeBatchSafe: oldApply } = req(join(oldApp, 'dist', 'src', 'core', 'collaborative.js'));
  const oldObs = req(join(oldApp, 'dist', 'src', 'core', 'observation.js'));
  const h = req(join(APP, 'dist', 'tests', 'helpers.js'));
  const { submitObservation, runMaintenance, observationDetail } =
    req(join(APP, 'dist', 'src', 'core', 'observation.js'));

  const root = oh.tempRoot(); const now = Date.now();
  let core = oh.openCore(root); let input; let identityId;
  try {
    core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
    const r = oldIngest(core.db, core.store, oldParseBatch(oh.batch(SRC, CONV, [
      oh.envelope(SRC, CONV, { eventKey: 'old-k1', text: '我每周跑步三次', actor: 'human', occurredAtMs: now - 86400000 }),
      oh.envelope(SRC, CONV, { eventKey: 'old-k2', text: '我饮食偏清淡少油', actor: 'human', occurredAtMs: now - 86300000 }),
    ])));
    const [e1, e2] = r.committed.map((c) => c.eventId);
    const oldFact = (subject, text, eventId, quote) => {
      const x = oldApply(core.db, core.store, oldParseCollab({
        protocolVersion: 1, batchId: `old-${subject}`, sourceId: SRC,
        restoreEpoch: core.store.restoreEpoch(),
        operations: [{ opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: subject, text, reason: 'seed', evidenceRefs: [{ eventId, quote, role: 'direct' }] }],
      }), ON);
      assert.equal(x.results[0].outcome, 'applied', JSON.stringify(x));
      return x.results[0].memoryId;
    };
    const m1 = oldFact('exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = oldFact('diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    input = {
      scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
      granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
      keywords: ['健康'], requiredAspects: ['exercise', 'diet'],
      sources: [sup(m1, { aspects: ['exercise'] }), sup(m2, { aspects: ['diet'] })],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油')],
      reason: 'rw4', sourceId: SRC, operationId: 'rw4-op-fa8',
      restoreEpoch: core.store.restoreEpoch(),
    };
    const a = oldObs.submitObservation(core.db, core.store, input, now);
    assert.equal(a.state, 'active', '旧版当时确认该归纳');
    identityId = a.identityId;
  } finally { core.close(); }

  core = h.openCore(root);
  try {
    const assertFidelity = (real, label) => {
      const part = obsRender(real);
      assert.ok(part.text.length <= 4000, `${label} 预算内`);
      const out = parse(part).result;
      for (const k of ['outcome', 'committed', 'replayed', 'identityId', 'memoryId',
        'revision', 'historicalState', 'state', 'eligible', 'independentEvidence',
        'changeGeneration']) {
        if (real[k] !== undefined) assert.deepEqual(out[k], real[k], `${label}.${k} 保真`);
      }
      if (real.support !== undefined) assert.deepEqual(out.support, real.support, `${label}.support 完整透传`);
      return { part, out };
    };

    // replay1：历史 active、当前 eligible=false、legacy_undeclared 原样保留。
    const replay1 = submitObservation(core.db, core.store,
      { ...input, restoreEpoch: core.store.restoreEpoch() }, now + 1000);
    assert.equal(replay1.outcome, 'replayed');
    assert.equal(replay1.historicalState, 'active');
    assert.equal(replay1.eligible, false);
    const { part: p1, out: o1 } = assertFidelity(replay1, 'replay1');
    assert.equal(o1.eligible, false, '不得把 legacy 回放标为当前可用');
    assert.equal(o1.support.declarationState, 'legacy_undeclared');
    assert.deepEqual(o1.support.missingAspects, [], '空数组=已核对无缺失，不省略');
    assert.deepEqual(o1.support.aspectCoverage, {});

    // 体积对照：HF6 形状（白名单删字段）vs HF7 vs 原始完整回执。
    const hf6Shape = {
      result: {
        outcome: replay1.outcome, committed: true, replayed: true,
        identityId: replay1.identityId, memoryId: replay1.memoryId, revision: 1,
        state: replay1.state, changeGeneration: replay1.changeGeneration,
        independentEvidence: 2,
        support: {
          independentSupport: 2, supportSources: 2, contextSources: 0,
          contradictSources: 0, historicalDependencies: 0, requiredAspects: [],
        },
      },
    };
    const hf6Chars = `ok\n${JSON.stringify(hf6Shape)}`.length;
    const rawChars = `ok\n${JSON.stringify({ result: replay1 })}`.length;
    assert.ok(p1.text.length > hf6Chars, 'HF7 因恢复资格字段较 HF6 略增');
    assert.ok(p1.text.length <= rawChars + 8,
      `HF7 ${p1.text.length} chars / ${Buffer.byteLength(p1.text)} bytes 不超过原始完整回执 ${rawChars}`);
    // 业务等价：HF6 保留的每个字段 HF7 值一致（HF7 为超集）。
    for (const [k, v] of Object.entries(hf6Shape.result)) {
      if (k !== 'support') assert.deepEqual(o1[k], v, `业务等价 ${k}`);
    }

    // 维护收敛 pending_verification 后 replay2 仍不可用、不复活。
    runMaintenance(core.db, core.store, POLICY, now + 2000);
    const replay2 = submitObservation(core.db, core.store,
      { ...input, restoreEpoch: core.store.restoreEpoch() }, now + 3000);
    assert.equal(replay2.state, 'pending_verification');
    assert.equal(replay2.eligible, false);
    assertFidelity(replay2, 'replay2');

    // detail（维护后 pending）：eligible=false、support 完整、text=null 不冒充正文。
    const detail = observationDetail(core.db, core.store, identityId, now + 3500, {});
    const dout = assertFidelity(detail, 'detail-pending').out;
    assert.equal(dout.eligible, false);
    assert.equal(dout.state, 'pending_verification');
    assert.equal(dout.text, null);

    // 补齐完整声明恢复确认；applied 原结果无 eligible，投影不编造。
    const refill = submitObservation(core.db, core.store,
      { ...input, operationId: 'rw6-refill-fa8', restoreEpoch: core.store.restoreEpoch() }, now + 4000);
    assert.equal(refill.state, 'active');
    assert.equal(refill.revision, 2);
    const rout = assertFidelity(refill, 'refill').out;
    if (refill.eligible === undefined) {
      assert.equal(rout.eligible, undefined, '原结果没提供 eligible 不编造 true');
    }
    assert.equal(rout.support.declarationState, 'declared');

    // 合法复验/精确重放补齐请求：eligible=true 真实保留。
    const replay3 = submitObservation(core.db, core.store,
      { ...input, operationId: 'rw6-refill-fa8', restoreEpoch: core.store.restoreEpoch() }, now + 5000);
    assert.equal(replay3.outcome, 'replayed');
    assert.equal(replay3.eligible, true);
    assert.equal(assertFidelity(replay3, 'replay-eligible').out.eligible, true);
  } finally { core.close(); h.removeRoot(root); }
});

test('HF7-02 submit false/null/0/review/deferred/冲突保真，不编造缺失字段', () => {
  // 重放空身份：null/false/0 全保留，support=null 明示。
  let out = render({ result: {
    outcome: 'replayed', committed: true, replayed: true, identityId: null,
    memoryId: null, revision: null, historicalState: null, state: null,
    eligible: false, independentEvidence: 0, support: null, changeGeneration: null,
  } }).result;
  assert.equal(out.identityId, null);
  assert.equal(out.historicalState, null);
  assert.equal(out.eligible, false);
  assert.equal(out.independentEvidence, 0);
  assert.equal(out.support, null);
  assert.equal(out.changeGeneration, null);

  // deferred 无 identityId：未提交与原因保留，不给身份。
  out = render({ result: { outcome: 'deferred', reason: 'evidence_not_ingested', committed: false } }).result;
  assert.deepEqual(out, { outcome: 'deferred', reason: 'evidence_not_ingested', committed: false });

  // review 冲突：existingFacetKey/未提交保留。
  out = render({ result: {
    outcome: 'review', reason: 'ambiguous_synonym_facet_requires_confirmation',
    committed: false, identityId: 'id1', state: 'active', existingFacetKey: 'diet',
  } }).result;
  assert.equal(out.committed, false);
  assert.equal(out.existingFacetKey, 'diet');

  // 冲突 support 全字段（含 requiredMissing/requiredHistoricalAspects 与未知键）。
  const support = {
    independentSupport: 1, humanDirectSupport: 0, supportSources: 2, contextSources: 1,
    contradictSources: 1, historicalDependencies: 1, historicalEvidence: 1,
    requiredMissing: ['m9'], requiredAspects: ['a'], requiredHistoricalAspects: ['b'],
    missingAspects: ['a'], aspectCoverage: { b: 1 }, declarationState: 'malformed',
    unresolvedRelations: ['m7'], conflictingRelations: ['m8'], futureField: 'keep-me',
  };
  out = render({ result: {
    outcome: 'applied', committed: true, identityId: 'id2', memoryId: 'm2', revision: 1,
    state: 'active', independentEvidence: 1, support, changeGeneration: 3,
    eligibilityReason: 'observation_active', nextStep: 'none',
  } }).result;
  assert.deepEqual(out.support, support, 'support 未知键亦透传');
  assert.equal(out.eligible, undefined, 'applied 无 eligible 不编造');
  assert.equal(out.eligibilityReason, 'observation_active');
  assert.equal(out.nextStep, 'none');
});

test('HF7-02 search/detail：治理/候选状态、时间限定、权威 claim、autoRecall/pinned 保真', () => {
  const item = {
    memoryId: 'm1', scope: 'global', scopeId: '*', kind: 'preference', subjectKey: 'coffee',
    text: '平时喝美式', keywords: ['咖啡'], status: 'active', evidence: 'explicit',
    revision: 3, pinned: true, autoRecall: false, authority: 'user_confirmed',
    sourceRequired: true, validFromMs: null, validToMs: null,
    sources: [{ eventId: 9, revision: 3, role: 'direct' }],
    independentEvidence: 1, evidenceOccurredMaxMs: null,
    factClaim: { state: 'legacy_undeclared', revision: 3 },
    observationState: null, governanceOnly: false, eligible: true, score: 9.9,
  };
  let out = parse(renderResult({}, { ok: true, status: 'ok', message: '', data: { result: { items: [item], nextCursor: null } } }, 4000)[0]).result;
  assert.equal(out.hasMore, false);
  assert.equal(out.nextCursor, null, '游标 null 明示无下一页');
  const i0 = out.items[0];
  assert.equal(i0.pinned, true);
  assert.equal(i0.autoRecall, false, 'autoRecall=false 影响管理决策不省');
  assert.equal(i0.sourceRequired, true);
  assert.equal(i0.evidence, 'explicit');
  assert.deepEqual(i0.keywords, ['咖啡']);
  assert.equal(i0.validFromMs, null);
  assert.equal(i0.evidenceOccurredMaxMs, null);
  assert.equal(i0.factClaim.state, 'legacy_undeclared');
  assert.equal(i0.observationState, null);
  assert.equal(i0.score, undefined, '类3 评分可省');

  // detail 治理不可见：text=null、eligible=false、unavailable≠不存在。
  out = render({ result: {
    memoryId: 'm2', scope: 'global', scopeId: '*', kind: 'fact', subjectKey: 's',
    text: null, keywords: [], status: 'active', evidence: 'supported', revision: 2,
    pinned: false, autoRecall: true, authority: 'inferred', sourceRequired: false,
    validFromMs: 100, validToMs: null, sources: [], independentEvidence: 0,
    evidenceOccurredMaxMs: 50, factClaim: { state: 'malformed', revision: 2 },
    viewId: 'v1', viewStatus: 'current', sourcesTotal: 0, sourcesReturned: 0,
    sourceOffset: 0, sourcesHasMore: false, nextSourceOffset: null,
    observationState: 'pending_verification', governanceOnly: true, eligible: false,
    truncated: false, textTotalChars: 10, textOffset: 0, textHasMore: false,
    nextTextOffset: null, versionStates: [], versionStatesTotal: 0,
    versionStatesReturned: 0, versionOffset: 0, versionHasMore: false, nextVersionOffset: null,
  } }).result;
  assert.equal(out.text, null, '治理不可见不渲染成空正文');
  assert.equal(out.eligible, false);
  assert.equal(out.governanceOnly, true);
  assert.equal(out.observationState, 'pending_verification');

  out = render({ result: { memoryId: 'm3', state: 'unavailable', viewStatus: 'unavailable' } }).result;
  assert.equal(out.state, 'unavailable', '不可确认≠不存在');
  assert.equal(out.viewStatus, 'unavailable');
});

test('HF7-02 history/context：coverage/partial/扫描侧分支/matchedVia/phase/游标保真', () => {
  const hist = {
    result: {
      items: [{
        eventRef: { sourceId: 's', conversationId: 'c', eventKey: 'k1', eventId: 7 },
        occurredAtMs: null, receivedAtMs: 11, actor: 'human', kind: 'user_message',
        phase: 'visible', nativeType: 'x', excerpt: '原话片段', coverage: 'partial',
        partialIndex: true, isCurrent: false, matchedVia: 'unindexed_tail', attachments: [],
      }],
      nextCursor: null, coverage: 'partial', partialIndex: true, indexCoverage: 'partial',
      scanned: 999, scanTruncated: true, orderKnown: false,
      unindexedTail: { events: 0, matches: 0, scanned: 3, truncated: false, itemsIncluded: false },
      auditScan: { scanned: 5, truncated: false, items: [] },
      substringScan: { trigger: 'no_index_hit', scanned: 5, truncated: true, matches: 0, items: [], nextCursor: 'sub-cursor' },
    },
    explicitUserHistoryRequest: false,
  };
  const out = parse(renderResult({}, { ok: true, status: 'ok', message: '', data: hist }, 4000)[0]);
  const r = out.result;
  assert.equal(r.coverage, 'partial', 'partial 不渲染 complete');
  assert.equal(r.partialIndex, true);
  assert.equal(r.scanTruncated, true);
  assert.equal(r.orderKnown, false);
  assert.equal(r.scanned, undefined, '类3 顶层扫描量可省');
  assert.equal(r.nextCursor, null);
  assert.equal(r.hasMore, true, '侧分支游标存在即 hasMore');
  assert.equal(r.items[0].matchedVia, 'unindexed_tail');
  assert.equal(r.items[0].phase, 'visible');
  assert.equal(r.items[0].receivedAtMs, 11);
  assert.equal(r.items[0].occurredAtMs, null);
  assert.deepEqual(r.items[0].attachments, [], '空附件=已核对无附件');
  assert.deepEqual(r.unindexedTail, hist.result.unindexedTail, '已扫为空不省略');
  assert.deepEqual(r.auditScan, hist.result.auditScan);
  assert.equal(r.substringScan.trigger, 'no_index_hit');
  assert.equal(r.substringScan.nextCursor, 'sub-cursor');
  assert.equal(out.explicitUserHistoryRequest, false);

  const plan = parse(renderResult({}, { ok: true, status: 'ok', message: '', data: {
    plan: {
      planId: 'p1', mode: 'tool', blocks: [{ kind: 'memory', text: '正文', refs: ['m1'] }],
      coverage: 'unknown', continuation: false, projectCandidates: [],
      blockSha256: 'a'.repeat(64), estimatedTokens: 10,
    },
  } }, 4000)[0]).plan;
  assert.equal(plan.coverage, 'unknown', 'unknown 不渲染 complete');
  assert.equal(plan.mode, 'tool');
  assert.equal(plan.continuation, false);
  assert.deepEqual(plan.projectCandidates, []);
  assert.equal(plan.planId, undefined, '类3 计划身份可省');
});

test('HF7-02 manage：review/deferred 超预算分组保真，未提交无续页；已提交续页只读', () => {
  const esc = '"'.repeat(120);
  const results = Array.from({ length: 20 }, (_, i) => ({
    opId: `${esc}${i}`, action: 'create',
    outcome: i % 3 === 0 ? 'review' : 'deferred',
    reason: i % 3 === 0 ? 'pending_review_exists_not_activated' : 'evidence_not_ingested',
    code: i % 3 === 0 ? 'pending_review_exists' : 'evidence_not_ingested',
    nextStep: i % 3 === 0 ? 'user_decision' : 'retry_after_ingest',
    retryable: i % 3 !== 0,
    ...(i % 3 === 0 ? { memoryId: 'cand1', revision: 1, state: 'review', relatedMemoryId: 'm9', relatedRevision: 7 } : {}),
  }));
  const data = {
    result: {
      protocolVersion: 1, batchId: 'b'.repeat(200), committed: false, replayed: false,
      results, totalResults: 20, returnedResults: 20, offset: 0, hasMore: false, nextOffset: null,
    },
    guidance: { items: [{ outcome: 'deferred', reason: 'evidence_not_ingested', type: 'evidence_pending', nextStep: '同 batchId/opId 稍后重提。', retryable: true, terminal: false }] },
  };
  const [part] = renderStructuredResult(
    { batchId: data.result.batchId, operations: results.map((r) => ({ opId: r.opId })) },
    { ok: true, status: 'ok', message: '', data }, 4000);
  assert.ok(part.text.length <= 4000);
  const out = parse(part);
  assert.equal(out.result.committed, false);
  assert.equal(out.result.receiptContinuation, undefined, '未提交不给 receiptContinuation');
  assert.ok(out.result.pendingEvidenceCount >= 1, 'evidence_not_ingested 计数保留');
  assert.ok(out.guidance.items[0].nextStep.includes('同 batchId'), '序号分支 guidance 不丢');
  const reviewGroup = out.result.groups.find((g) => g.outcome === 'review');
  assert.equal(reviewGroup.code, 'pending_review_exists');
  assert.equal(reviewGroup.nextStep, 'user_decision');
  assert.equal(reviewGroup.retryable, false);
  assert.equal(reviewGroup.relatedMemoryId, 'm9', '组内一致相关版本保留');
  assert.equal(reviewGroup.relatedRevision, 7);
  const deferredGroup = out.result.groups.find((g) => g.outcome === 'deferred');
  assert.equal(deferredGroup.nextStep, 'retry_after_ingest');
  assert.equal(deferredGroup.retryable, true);
});

test('HF7-02 candidates/detail/foreground：资格、viewId/stale/restart、queueId/kind 保真', () => {
  let out = render({ result: {
    protocolVersion: 2, viewStatus: 'current', viewId: 'cv1',
    embedding: { hits: 0, degradation: null, status: 'not_provided' },
    totalCandidates: 1, totalPotentialCandidates: 0, offset: 0, returned: 1,
    hasMore: false, nextOffset: null,
    candidates: [{
      association: 'confirmed', memoryId: 'm1', revision: 1, subjectKey: 'routine',
      kind: 'fact', relation: 'support', blockers: ['legacy_undeclared'],
      independentEvidence: 0, hasHumanDirect: false, isObservation: true,
      observationState: 'pending_verification', eligible: false, governanceOnly: true,
      textPreview: null,
    }],
    potentialCandidates: [], existingObservations: [],
  } }).result;
  assert.deepEqual(out.embedding, { status: 'not_provided', degradation: null },
    'embedding 未提供事实保留（degradation=null 不省）');
  assert.equal(out.candidates[0].eligible, false);
  assert.equal(out.candidates[0].textPreview, null, '治理不可见预览不渲染成空');
  assert.deepEqual(out.potentialCandidates, []);
  assert.deepEqual(out.existingObservations, []);

  const support = {
    independentSupport: 0, humanDirectSupport: 0, supportSources: 1, contextSources: 0,
    contradictSources: 0, historicalDependencies: 0, historicalEvidence: 0,
    requiredMissing: ['m9'], requiredAspects: [], requiredHistoricalAspects: [],
    missingAspects: [], aspectCoverage: {}, declarationState: 'legacy_undeclared',
    unresolvedRelations: [], conflictingRelations: [],
  };
  out = render({ result: {
    identityId: 'id1', viewStatus: 'current', viewId: 'dv1', state: 'pending_verification',
    stateReason: 'source_changed', eligible: false, eligibilityReason: 'observation_pending_verification',
    changeGeneration: 5, processedGeneration: 4, independentEvidence: 0, support,
    text: null, dependencies: [], dependenciesTotal: 0, offset: 0, hasMore: false, nextOffset: null,
  } }).result;
  assert.equal(out.processedGeneration, 4);
  assert.equal(out.independentEvidence, 0);
  assert.deepEqual(out.support, support);
  assert.equal(out.text, null);

  out = render({ result: {
    available: true, mode: 'foreground', viewStatus: 'stale', restart: true,
    viewId: 'fg1.2.abc', items: [], total: 2, offset: 0, returned: 0,
    hasMore: true, nextOffset: 0, guidance: '从 offset=0 重读',
  } }).result;
  assert.equal(out.viewStatus, 'stale');
  assert.equal(out.restart, true);
  assert.equal(out.nextOffset, 0);

  out = render({ result: {
    available: true, mode: 'foreground', viewStatus: 'current', viewId: 'fg1',
    items: [
      { queueId: 'q1', kind: 'maintenance', state: 'awaiting_foreground', scope: null, scopeId: null, identityId: null, topicKey: null, facetKey: null, identityState: null, stateReason: null, currentMemoryId: null, currentRevision: null, targetGeneration: null, attempts: 0, nextStep: 'run_maintenance' },
      { queueId: 'q2', kind: 'reverify', state: 'awaiting_foreground', scope: 'global', scopeId: '*', identityId: 'id1', topicKey: 't', facetKey: 'f', identityState: 'pending_verification', stateReason: 'source_changed', currentMemoryId: 'm9', currentRevision: 2, targetGeneration: 5, attempts: 2, nextStep: 'reverify_with_current_sources' },
    ],
    total: 2, offset: 0, returned: 2, hasMore: false, nextOffset: null, guidance: 'g',
  } }).result;
  assert.equal(out.items[0].queueId, 'q1');
  assert.equal(out.items[0].nextStep, 'run_maintenance', 'run_maintenance 不与 reverify 混同');
  assert.equal(out.items[0].identityId, null);
  assert.equal(out.items[1].kind, 'reverify');
  assert.equal(out.items[1].attempts, 2);

  out = render({ result: {
    available: false, mode: 'foreground', viewStatus: 'unavailable', viewId: null,
    items: [], total: 0, guidance: '不可用，不要当作空队列',
  } }).result;
  assert.equal(out.available, false, '不可用≠空队列');
  assert.equal(out.viewId, null);

  out = render({ result: {
    available: true, queue: { awaiting_foreground: 1 }, identities: { active: 2 },
    runs: [{ id: 'r1' }, { id: 'r2' }], modelCalls: 0,
  } }).result;
  assert.equal(out.runs, undefined);
  assert.equal(out.runsOmitted, 2, 'runs 明细省略明示条数，不静默只剩计数');
});

test('HF7-02 evidence：逐字原文、分页截断、sameAsItems 仅同页含引用条目', () => {
  const item = {
    eventId: 42, sourceId: 'src', conversationId: 'c1', eventKey: 'k42', actor: 'human',
    occurredMs: null, text: '我平时早上六点半起床，喝美式。', truncated: false,
    independent: true, current: true,
  };
  let out = render({ result: {
    items: [item], total: 1, offset: 0, returned: 1, hasMore: false, nextOffset: null,
    currentEvidence: item, currentStatus: 'confirmed', restoreEpoch: 'e1',
  } }).result;
  assert.equal(out.items[0].text, item.text, '逐字不摘要');
  assert.equal(out.items[0].occurredMs, null);
  assert.deepEqual(out.currentEvidence, { eventId: 42, current: true, sameAsItems: true });

  out = render({ result: {
    items: [], total: 0, offset: 0, returned: 0, hasMore: false, nextOffset: null,
    currentEvidence: null, currentStatus: 'unavailable',
  } }).result;
  assert.equal(out.currentEvidence, null);
  assert.equal(out.currentStatus, 'unavailable', '不可确认≠不存在');

  // 超预算弹项：current 是尾项被弹到下一页时不得留下悬空 sameAsItems。
  const items = Array.from({ length: 12 }, (_, i) => ({
    eventId: i + 1, sourceId: 'src', conversationId: 'c1', eventKey: `k${i + 1}`,
    actor: 'human', occurredMs: i, text: `原文${i}。`.repeat(60),
    truncated: false, independent: true, current: i === 11,
  }));
  const [part] = renderStructuredResult({}, { ok: true, status: 'ok', message: '', data: {
    result: {
      items, total: 12, offset: 0, returned: 12, hasMore: false, nextOffset: null,
      currentEvidence: items[11], currentStatus: 'confirmed',
    },
  } }, 1500);
  assert.ok(part.text.length <= 1500);
  out = parse(part).result;
  assert.equal(out.currentEvidence.eventId, 12, 'current 身份保留');
  if (out.currentEvidence.sameAsItems === true) {
    assert.ok(out.items.some((i) => i.eventId === 12), 'sameAsItems 引用必须在可见页');
  } else {
    assert.ok(out.currentEvidence.textOmitted === true || typeof out.currentEvidence.text === 'string',
      '引用项不在页内时恢复条目或明示 textOmitted');
  }
  assert.equal(out.hasMore, true);
  assert.equal(out.nextOffset, out.items.length, '游标随实际展示重定');
});

test('HF7-02 error：400/404/409/500 不混 ok，type/code/位置/重试/终止/nextStep 保真', () => {
  const cases = [
    ['invalid_input', 'INVALID_INPUT', 'invalid_input', 400, false, false],
    ['core_error', 'NOT_FOUND', 'terminal', 404, false, true],
    ['core_error', 'OPERATION_CONFLICT', 'version_conflict', 409, false, false],
    ['core_error', 'INTERNAL', 'unavailable', 500, true, false],
  ];
  for (const [status, code, type, http, retryable, terminal] of cases) {
    const message = `Core 返回错误：${code}`;
    const data = {
      code, retryable,
      error: {
        type, code, reason: `具体原因-${code}`, context: { httpStatus: http, field: 'evidenceRefs[0].role' },
        nextStep: `下一步-${code}`, retryable, terminal,
      },
    };
    const [part] = renderStructuredResult({}, { ok: false, status, message, data }, 4000);
    assert.ok(part.text.startsWith(`${status}:`), `${code} head 不渲染 ok`);
    const out = parse(part);
    assert.equal(out.code, code);
    assert.equal(out.error.type, type);
    assert.equal(out.error.code, code);
    assert.equal(out.error.context.httpStatus, http);
    assert.equal(out.error.context.field, 'evidenceRefs[0].role');
    assert.equal(out.error.reason, `具体原因-${code}`, '与 head 不同的 reason 不丢');
    assert.equal(out.error.nextStep, `下一步-${code}`);
    assert.equal(out.error.retryable, retryable);
    assert.equal(out.error.terminal, terminal);
  }
  // error 内缺 retryable 时顶层 retryable 不得被去重丢掉。
  const out = parse(renderStructuredResult({}, {
    ok: false, status: 'core_error', message: 'x',
    data: { code: 'INTERNAL', retryable: true, error: { type: 'unavailable', nextStep: '稍后重试', terminal: false, context: {} } },
  }, 4000)[0]);
  assert.equal(out.retryable, true);
  assert.deepEqual(out.error.context, {});
});

test('HF7-02 极端 ID/超预算：合法 JSON、明确不完整、资格字段不产生假象', () => {
  const support = {
    independentSupport: 2, humanDirectSupport: 2, supportSources: 2, contextSources: 0,
    contradictSources: 0, historicalDependencies: 0, historicalEvidence: 0,
    requiredAspects: Array.from({ length: 30 }, (_, i) => `aspect-${i}-${'x'.repeat(60)}`),
    missingAspects: [], aspectCoverage: {}, declarationState: 'legacy_undeclared',
    unresolvedRelations: Array.from({ length: 30 }, (_, i) => `mem-${i}-${'y'.repeat(80)}`),
    conflictingRelations: [],
  };
  const [part] = renderStructuredResult({}, { ok: true, status: 'ok', message: '', data: {
    result: {
      outcome: 'replayed', committed: true, replayed: true,
      identityId: '"'.repeat(300), memoryId: 'm'.repeat(300), revision: 1,
      historicalState: 'active', state: 'active', eligible: false,
      independentEvidence: 2, support, changeGeneration: 1,
    },
  } }, 4000);
  assert.ok(part.text.length <= 4000, `超预算收缩 ${part.text.length} <= 4000`);
  const out = parse(part);
  assert.equal(out.truncated, true, '超预算明确不完整');
  const r = out.result;
  assert.equal(r.eligible, false, '超预算仍保留 eligible=false，不产生可用假象');
  assert.equal(r.historicalState, 'active');
  assert.ok(r.support === undefined || r.support.declarationState === 'legacy_undeclared'
    || out.truncated === true);

  // 未知形状原样透传（预算内）。
  const unknown = render({ blob: 'x', nested: { eligible: false, future: [1, 2] } });
  assert.deepEqual(unknown, { blob: 'x', nested: { eligible: false, future: [1, 2] } });
});

test('HF7-02 普通路径体积：带类3 调试字段的回执仍显著精简', () => {
  const data = {
    result: {
      protocolVersion: 1, batchId: 'b1', committed: true, replayed: false,
      totalResults: 1, returnedResults: 1, offset: 0, hasMore: false, nextOffset: null,
      internalAudit: { trace: 'x'.repeat(2000) },
      results: [{ opId: 'o1', action: 'create', outcome: 'applied', memoryId: 'm1', revision: 1, state: 'active', debug: 'y'.repeat(1000) }],
    },
  };
  const [part] = renderStructuredResult({}, { ok: true, status: 'ok', message: '', data }, 4000);
  assert.ok(part.text.length < JSON.stringify(data).length / 4,
    `普通路径 ${part.text.length} chars 显著小于原始 ${JSON.stringify(data).length}`);
  assert.equal(parse(part).result.results[0].outcome, 'applied');
});
