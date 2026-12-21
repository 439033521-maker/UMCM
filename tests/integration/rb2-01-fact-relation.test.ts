import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { parseFactClaim } from '../../src/contracts/memory';
import { parseExtractionOutput } from '../../src/contracts/extract';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, commitCandidates, getMemory } from '../../src/core/memory';
import { encodeFactClaim, factClaimOf, parseFactClaimNote } from '../../src/core/fact-relation';
import { normalizeSubjectKey } from '../../src/core/identity';
import { versionStatesOf } from '../../src/core/version-state';
import { UmcmError } from '../../src/contracts/errors';

/**
 * RB2-01 定向反例。P1/P2 原件不在本机：事实对取施工单 §1.1 转述
 * （T06-01 A 上海→杭州 synonymous/pending 0.759；T07-10 A/B 独自→合作
 * unknown/independent 0.000/0.009，旧 kind=experience 新 preference），
 * 其余为独立合成变体。工程夹具不算真实模型表现。
 */
const SRC = 'rb2-src';
const CONV = 'c1';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};

function seed(core: Core, events: { key: string; text: string; occurredAtMs?: number }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, events.map((e) =>
    envelope(SRC, CONV, { eventKey: e.key, text: e.text, occurredAtMs: e.occurredAtMs })))));
  return r.committed.map((c) => c.eventId as number);
}

function manage(core: Core, batchId: string, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}

function createOp(subjectKey: string, text: string, eventId: number, quote: string,
  extra: Record<string, unknown> = {}) {
  return {
    opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey, text,
    reason: 'rb2 test', evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  };
}


/**
 * HF16-01 合法新合同（施工单 §1.4）：显式 revise 受保护目标须携
 * targetAuthorization。快照字段全部从真实目标行读回（id/revision/
 * scope/scopeId/authority/subjectKey），restoreEpoch 取当前代次，
 * humanEventRef 指向已摄入的当轮真人事件；不伪造、不降保护级别。
 */
function targetAuth(core: Core, targetId: string, eventKey: string) {
  const row = getMemory(core.db, targetId);
  assert.ok(row, 'targetAuthorization 目标必须真实存在');
  return {
    version: 1, action: 'revise', targetId: row.id, expectedRevision: row.revision,
    scope: row.scope, scopeId: row.scope_id, observedAuthority: row.authority,
    subjectKey: row.subject_key, restoreEpoch: core.store.restoreEpoch(),
    authorizationKind: 'explicit_human_turn',
    humanEventRef: { sourceId: SRC, conversationId: CONV, eventKey },
  };
}
/** HF16-01 有意兼容降级负例：缺目标级证明的旧路径 revise 必须 501 零写入。 */
function assertUpgradeRequired(fn: () => unknown) {
  assert.throws(fn, (err: unknown) => err instanceof UmcmError
    && err.code === 'CAPABILITY_UNSUPPORTED' && err.status === 501
    && err.detail === 'upgrade_required');
}

function actives(core: Core): { subject_key: string; kind: string; text: string }[] {
  return core.db.all("SELECT subject_key,kind,text FROM memories WHERE status='active' ORDER BY created_ms,id");
}
function reviews(core: Core): { subject_key: string; text: string }[] {
  return core.db.all("SELECT subject_key,text FROM memories WHERE status='review' ORDER BY created_ms,id");
}

const T06_OLD = '林小岚住在上海，工作室也在上海。';
const T06_NEW = '林小岚现居杭州，工作室也在杭州，11月从上海迁来。';
const T07_OLD = '林小岚倾向于独自完成工作。';
const T07_NEW_A = '林小岚最近三个项目都主动与人合作，以后更希望合作。';
const T07_NEW_B = '林小岚倾向于合作，最近三个项目合作效果好，今后希望多合作。';
const residenceClaim = (objectKey: string, extra: Record<string, unknown> = {}) => ({
  entityKey: 'lin_xiaolan', aspectKey: 'residence_city', objectKey,
  qualifierKey: null, stance: 'affirm', temporal: 'current', ...extra,
});
const workStyleClaim = (objectKey: string, extra: Record<string, unknown> = {}) => ({
  entityKey: 'lin_xiaolan', aspectKey: 'work_style_preference', objectKey,
  qualifierKey: null, stance: 'affirm', temporal: 'current', ...extra,
});

test('RB2-01 T06 双侧 claim 变化：异键 supersede 接续，单 current，旧时段保留', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: T06_OLD, occurredAtMs: 1000 },
      { key: 'k2', text: T06_NEW, occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_residence', T06_OLD, e1, T06_OLD,
      { claim: residenceClaim('shanghai') })]);
    assert.equal(first.results[0].outcome, 'applied');
    const second = manage(core, 'b2', [createOp('current_home', T06_NEW, e2, T06_NEW,
      { claim: residenceClaim('hangzhou', { relation: 'change' }) })]);
    assert.equal(second.results[0].outcome, 'applied');
    assert.equal(second.results[0].code, 'redirected_to_supersede');
    assert.equal(second.results[0].nextStep, 'none');
    assert.equal(second.results[0].memoryId, first.results[0].memoryId);
    assert.equal(second.results[0].revision, 2);
    assert.deepEqual(actives(core).map((a) => a.text), [T06_NEW]);
    const states = versionStatesOf(core.db, first.results[0].memoryId as string);
    assert.equal(states[0].factStatus, 'superseded');
    assert.equal(states[1].factStatus, 'asserted');
    // 新版本声明已更新为 hangzhou 且可读回
    const claim = factClaimOf(core.db, first.results[0].memoryId as string, 2);
    assert.equal(claim.state, 'declared');
    if (claim.state === 'declared') assert.equal(claim.claim.objectKey, 'hangzhou');
  } finally { core.close(); removeRoot(root); }
});

test('RB2-01 T06 无 claim：synonymous 空档修复，待确认不并列，supersede 目标可解', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: T06_OLD, occurredAtMs: 1000 },
      { key: 'k2', text: T06_NEW, occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_residence', T06_OLD, e1, T06_OLD)]);
    const second = manage(core, 'b2', [createOp('current_home', T06_NEW, e2, T06_NEW)]);
    assert.equal(second.results[0].outcome, 'review');
    assert.equal(second.results[0].nextStep, 'correct_or_supersede_target');
    assert.equal(second.results[0].relatedMemoryId, first.results[0].memoryId);
    assert.deepEqual(actives(core).map((a) => a.text), [T06_OLD]);
    assert.equal(reviews(core).length, 1);
    const superseded = manage(core, 'b3', [{
      opId: 'o1', action: 'supersede', targetId: first.results[0].memoryId, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: T06_NEW, reason: 'moved',
      evidenceRefs: [{ eventId: e2, quote: T06_NEW, role: 'direct' }],
    }]);
    assert.equal(superseded.results[0].outcome, 'applied');
    assert.deepEqual(actives(core).map((a) => a.text), [T06_NEW]);
  } finally { core.close(); removeRoot(root); }
});

for (const [label, newText] of [['A', T07_NEW_A], ['B', T07_NEW_B]] as const) {
  test(`RB2-01 T07-${label} 旧无声明+新 claim 引用目标变化：跨 kind 接续不并列`, () => {
    const root = tempRoot(); const core = openCore(root);
    try {
      const [e1, e2] = seed(core, [
        { key: 'k1', text: T07_OLD, occurredAtMs: 1000 },
        { key: 'k2', text: newText, occurredAtMs: 2000 },
      ]);
      const first = manage(core, 'b1', [{ ...createOp('work_habit', T07_OLD, e1, T07_OLD), kind: 'experience' }]);
      assert.equal(first.results[0].outcome, 'applied');
      const second = manage(core, 'b2', [{
        ...createOp('collaboration_pref', newText, e2, newText), kind: 'preference',
        claim: workStyleClaim('collaborative', {
          relation: 'change', relatedMemoryId: first.results[0].memoryId, relatedRevision: 1,
        }),
      }]);
      assert.equal(second.results[0].outcome, 'applied');
      assert.equal(second.results[0].code, 'redirected_to_supersede');
      assert.equal(second.results[0].memoryId, first.results[0].memoryId);
      assert.deepEqual(actives(core).map((a) => a.text), [newText]);
      assert.equal(actives(core)[0].kind, 'preference');
      const states = versionStatesOf(core.db, first.results[0].memoryId as string);
      assert.equal(states[0].factStatus, 'superseded');
    } finally { core.close(); removeRoot(root); }
  });
}

test('RB2-01 T07 双侧 claim 槽位发现（无 related 引用）：同槽异值无意向待确认，有意向接续', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: T07_OLD, occurredAtMs: 1000 },
      { key: 'k2', text: T07_NEW_A, occurredAtMs: 2000 },
      { key: 'k3', text: T07_NEW_B, occurredAtMs: 3000 },
    ]);
    const first = manage(core, 'b1', [{
      ...createOp('work_habit', T07_OLD, e1, T07_OLD), kind: 'experience',
      claim: workStyleClaim('solo'),
    }]);
    // 无关系意向：冲突待确认，不并列、不覆盖
    const pending = manage(core, 'b2', [{
      ...createOp('collaboration_pref', T07_NEW_A, e2, T07_NEW_A), kind: 'preference',
      claim: workStyleClaim('collaborative'),
    }]);
    assert.equal(pending.results[0].outcome, 'review');
    assert.equal(pending.results[0].code, 'conflicting_active_fact');
    assert.equal(pending.results[0].nextStep, 'correct_or_supersede_target');
    assert.deepEqual(actives(core).map((a) => a.text), [T07_OLD]);
    // 明确变化意向：槽位发现定位旧事实并接续
    const changed = manage(core, 'b3', [{
      ...createOp('collaboration_pref2', T07_NEW_B, e3, T07_NEW_B), kind: 'preference',
      claim: workStyleClaim('collaborative', { relation: 'change' }),
    }]);
    assert.equal(changed.results[0].outcome, 'applied');
    assert.equal(changed.results[0].memoryId, first.results[0].memoryId);
    assert.deepEqual(actives(core).map((a) => a.text), [T07_NEW_B]);
  } finally { core.close(); removeRoot(root); }
});

test('RB2-01 后台候选路径 T07 claim 变化接续；tentative 不接续只待确认', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: T07_OLD, occurredAtMs: 1000 },
      { key: 'k2', text: T07_NEW_A, occurredAtMs: 2000 },
    ]);
    const cand = (key: string, kind: string, text: string, eventId: number,
      extra: Record<string, unknown> = {}) => ({
      action: 'create', kind, scope: 'global', scopeId: '*', subjectKey: key, text,
      keywords: [], evidence: 'explicit', reason: 'extracted',
      sources: [{ eventId, quote: text, role: 'direct' }], ...extra,
    }) as never;
    const first = commitCandidates(core.db, core.store,
      [cand('work_habit', 'experience', T07_OLD, e1, { claim: workStyleClaim('solo') })],
      { allowedEventIds: new Set([e1, e2]) });
    assert.equal(first[0].result, 'created');
    // tentative 推断带变化意向：语义分类≠修订许可，不接续
    const tentative = commitCandidates(core.db, core.store,
      [cand('collaboration_pref', 'preference', T07_NEW_A, e2, {
        evidence: 'tentative',
        claim: workStyleClaim('collaborative', { relation: 'change' }),
      })], { allowedEventIds: new Set([e1, e2]) });
    assert.equal(tentative[0].result, 'review');
    assert.deepEqual(actives(core).map((a) => a.text), [T07_OLD]);
    // explicit 真人证据：接续
    const revised = commitCandidates(core.db, core.store,
      [cand('collaboration_pref', 'preference', T07_NEW_A, e2, {
        claim: workStyleClaim('collaborative', { relation: 'change' }),
      })], { allowedEventIds: new Set([e1, e2]) });
    assert.equal(revised[0].result, 'revised');
    assert.equal(revised[0].memoryId, first[0].memoryId);
    assert.equal(revised[0].code, 'redirected_to_supersede');
    assert.deepEqual(actives(core).map((a) => a.text), [T07_NEW_A]);
  } finally { core.close(); removeRoot(root); }
});

test('RB2-01 同槽同值 claim 去重证据接续（前台+候选）；纠正 claim 旧版 erroneous', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: T06_OLD, occurredAtMs: 1000 },
      { key: 'k2', text: '林小岚还是住在上海，工作室也在上海。', occurredAtMs: 2000 },
      { key: 'k3', text: '更正：林小岚从来不住上海，一直住在杭州。', occurredAtMs: 3000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_residence', T06_OLD, e1, T06_OLD,
      { claim: residenceClaim('shanghai') })]);
    const dup = manage(core, 'b2', [createOp('home_again', '林小岚还是住在上海，工作室也在上海。',
      e2, '林小岚还是住在上海，工作室也在上海。', { claim: residenceClaim('shanghai') })]);
    assert.equal(dup.results[0].outcome, 'noop');
    assert.equal(dup.results[0].code, 'already_active_same_fact');
    assert.equal(dup.results[0].nextStep, 'use_existing');
    assert.equal(dup.results[0].memoryId, first.results[0].memoryId);
    assert.equal(actives(core).length, 1);
    const corrected = manage(core, 'b3', [createOp('home_fixed', '林小岚一直住在杭州。',
      e3, '更正：林小岚从来不住上海，一直住在杭州。',
      { claim: residenceClaim('hangzhou', { relation: 'correction' }) })]);
    assert.equal(corrected.results[0].outcome, 'applied');
    assert.equal(corrected.results[0].code, 'redirected_to_correct');
    const states = versionStatesOf(core.db, first.results[0].memoryId as string);
    assert.equal(states[0].factStatus, 'erroneous');
    assert.deepEqual(actives(core).map((a) => a.text), ['林小岚一直住在杭州。']);
  } finally { core.close(); removeRoot(root); }
});

test('RB2-01 限定并存保留；限定未知待确认；不同实体同名并存', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3, e4] = seed(core, [
      { key: 'k1', text: '林小岚工作时倾向独自完成。', occurredAtMs: 1000 },
      { key: 'k2', text: '林小岚开会时倾向与人协作。', occurredAtMs: 2000 },
      { key: 'k3', text: '林小岚倾向与人协作。', occurredAtMs: 3000 },
      { key: 'k4', text: '另一位林小岚倾向与人协作。', occurredAtMs: 4000 },
    ]);
    manage(core, 'b1', [{
      ...createOp('work_solo', '林小岚工作时倾向独自完成。', e1, '林小岚工作时倾向独自完成。'),
      kind: 'preference',
      claim: workStyleClaim('solo', { qualifierKey: 'deep_work' }),
    }]);
    const coexist = manage(core, 'b2', [{
      ...createOp('meeting_collab', '林小岚开会时倾向与人协作。', e2, '林小岚开会时倾向与人协作。'),
      kind: 'preference',
      claim: workStyleClaim('collaborative', { qualifierKey: 'meeting', relation: 'coexist' }),
    }]);
    assert.equal(coexist.results[0].outcome, 'applied');
    assert.equal(actives(core).length, 2);
    // 限定未知（省略 qualifierKey）同槽异值：不可判定→待确认
    const unknownQ = manage(core, 'b3', [{
      ...createOp('general_collab', '林小岚倾向与人协作。', e3, '林小岚倾向与人协作。'),
      kind: 'preference',
      claim: {
        entityKey: 'lin_xiaolan', aspectKey: 'work_style_preference',
        objectKey: 'collaborative', stance: 'affirm', temporal: 'current',
      },
    }]);
    assert.equal(unknownQ.results[0].outcome, 'review');
    assert.equal(unknownQ.results[0].code, 'fact_claim_qualifier_unknown');
    assert.equal(actives(core).length, 2);
    // 不同实体（entityKey 不同）同名同槽：并存
    const other = manage(core, 'b4', [{
      ...createOp('other_lin', '另一位林小岚倾向与人协作。', e4, '另一位林小岚倾向与人协作。'),
      kind: 'preference',
      claim: workStyleClaim('collaborative', { entityKey: 'lin_xiaolan_2' }),
    }]);
    assert.equal(other.results[0].outcome, 'applied');
    assert.equal(actives(core).length, 3);
  } finally { core.close(); removeRoot(root); }
});

test('RB2-01 计划/历史/临时 claim 不误判当前长期；跨语言别名同槽变化', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3, e4, e5] = seed(core, [
      { key: 'k1', text: 'Xiaolan lives in Shanghai.', occurredAtMs: 1000 },
      { key: 'k2', text: '林小岚计划明年搬到杭州，还没定。', occurredAtMs: 2000 },
      { key: 'k3', text: '林小岚以前住在苏州。', occurredAtMs: 3000 },
      { key: 'k4', text: '林小岚这周临时住在杭州酒店。', occurredAtMs: 4000 },
      { key: 'k5', text: '林小岚已经搬到杭州定居了。', occurredAtMs: 5000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_home_en', 'Xiaolan lives in Shanghai.',
      e1, 'Xiaolan lives in Shanghai.', { claim: residenceClaim('shanghai') })]);
    assert.equal(first.results[0].outcome, 'applied');
    const planned = manage(core, 'b2', [createOp('move_plan', '林小岚计划明年搬到杭州，还没定。',
      e2, '林小岚计划明年搬到杭州，还没定。',
      { claim: residenceClaim('hangzhou', { temporal: 'planned', relation: 'change' }) })]);
    assert.equal(planned.results[0].outcome, 'review');
    assert.deepEqual(actives(core).map((a) => a.text), ['Xiaolan lives in Shanghai.']);
    const historical = manage(core, 'b3', [createOp('past_home', '林小岚以前住在苏州。',
      e3, '林小岚以前住在苏州。',
      { claim: residenceClaim('suzhou', { temporal: 'historical' }) })]);
    assert.equal(historical.results[0].outcome, 'applied');
    assert.equal(historical.results[0].state, 'expired');
    assert.deepEqual(actives(core).map((a) => a.text), ['Xiaolan lives in Shanghai.']);
    const temporary = manage(core, 'b4', [createOp('temp_stay', '林小岚这周临时住在杭州酒店。',
      e4, '林小岚这周临时住在杭州酒店。',
      { claim: residenceClaim('hangzhou', { temporal: 'temporary', qualifierKey: 'this_week' }) })]);
    assert.equal(temporary.results[0].outcome, 'applied');
    assert.ok(actives(core).some((a) => a.text === 'Xiaolan lives in Shanghai.'));
    // 跨语言同槽变化（英文旧事实→中文新事实，词面无关，claim 槽位治理）
    const moved = manage(core, 'b5', [createOp('lin_home_zh', '林小岚已经搬到杭州定居了。',
      e5, '林小岚已经搬到杭州定居了。',
      { claim: residenceClaim('hangzhou', { relation: 'change' }) })]);
    assert.equal(moved.results[0].outcome, 'applied');
    assert.equal(moved.results[0].memoryId, first.results[0].memoryId);
    assert.ok(!actives(core).some((a) => a.text === 'Xiaolan lives in Shanghai.'));
    assert.ok(actives(core).some((a) => a.text === '林小岚已经搬到杭州定居了。'));
  } finally { core.close(); removeRoot(root); }
});

test('RB2-01 user_confirmed 保护不被 claim 绕过；过期 relatedRevision 要求重读', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: T06_OLD, occurredAtMs: 1000 },
      { key: 'k2', text: T06_NEW, occurredAtMs: 2000 },
    ]);
    const explicit = applyMemoryUpdate(core.db, core.store, {
      action: 'create', sourceId: SRC, operationId: 'exp1', scope: 'global', scopeId: '*',
      kind: 'fact', subjectKey: 'lin_residence', text: T06_OLD, userAuthorized: true,
      restoreEpoch: core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: e1, quote: T06_OLD, role: 'direct' }],
      claim: residenceClaim('shanghai'),
    } as never, { owner: false });
    const attempt = manage(core, 'b1', [createOp('current_home', T06_NEW, e2, T06_NEW,
      { claim: residenceClaim('hangzhou', { relation: 'change' }) })]);
    assert.equal(attempt.results[0].outcome, 'review');
    assert.equal(attempt.results[0].code, 'user_confirmed_protected');
    assert.equal(attempt.results[0].nextStep, 'user_decision');
    assert.deepEqual(actives(core).map((a) => a.text), [T06_OLD]);
    // 过期 revision 引用：判断不充分，reread
    const stale = manage(core, 'b2', [createOp('current_home2', '林小岚定居杭州，工作室也在杭州。', e2, T06_NEW, {
      claim: residenceClaim('hangzhou', {
        relation: 'change', relatedMemoryId: explicit.memoryId, relatedRevision: 99,
      }),
    })]);
    assert.equal(stale.results[0].outcome, 'review');
    assert.equal(stale.results[0].code, 'fact_claim_target_stale');
    assert.equal(stale.results[0].nextStep, 'reread');
    assert.deepEqual(actives(core).map((a) => a.text), [T06_OLD]);
  } finally { core.close(); removeRoot(root); }
});

test('RB2-01 明确控制 claim 记录与 revise 接续；多事实混合批', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: T06_OLD, occurredAtMs: 1000 },
      { key: 'k2', text: T06_NEW, occurredAtMs: 2000 },
      { key: 'k3', text: '林小岚喜欢喝手冲咖啡。', occurredAtMs: 3000 },
    ]);
    const explicit = applyMemoryUpdate(core.db, core.store, {
      action: 'create', sourceId: SRC, operationId: 'exp1', scope: 'global', scopeId: '*',
      kind: 'fact', subjectKey: 'lin_residence', text: T06_OLD, userAuthorized: true,
      restoreEpoch: core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: e1, quote: T06_OLD, role: 'direct' }],
      claim: residenceClaim('shanghai'),
    } as never, { owner: false });
    const claim1 = factClaimOf(core.db, explicit.memoryId as string, 1);
    assert.equal(claim1.state, 'declared');
    const reviseReq = {
      action: 'revise', sourceId: SRC, operationId: 'exp2', scope: 'global', scopeId: '*',
      targetId: explicit.memoryId, expectedRevision: 1, text: T06_NEW, userAuthorized: true,
      restoreEpoch: core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: e2, quote: T06_NEW, role: 'direct' }],
    };
    // HF16-01：缺 targetAuthorization 的旧路径对 user_confirmed 目标 501 零写入；
    // 携真实快照证明后同 operationId 合法提交（claim 接续断言不变）。
    assertUpgradeRequired(() => applyMemoryUpdate(core.db, core.store, reviseReq as never, { owner: false }));
    assert.equal(getMemory(core.db, explicit.memoryId as string)?.revision, 1);
    const revised = applyMemoryUpdate(core.db, core.store, {
      ...reviseReq, targetAuthorization: targetAuth(core, explicit.memoryId as string, 'k2'),
    } as never, { owner: false });
    assert.equal(revised.revision, 2);
    // HF01 改写原错误断言（理由：正文已上海→杭州，旧断言只验声明存在，
    // 掩盖 rev2 仍 declared objectKey=shanghai 的继承错误）：无新 claim 时
    // 当前版本未声明，旧版本上海声明保留且值不变。
    const claim2 = factClaimOf(core.db, explicit.memoryId as string, 2);
    assert.equal(claim2.state, 'legacy_undeclared');
    const claim1After = factClaimOf(core.db, explicit.memoryId as string, 1);
    assert.equal(claim1After.state, 'declared');
    if (claim1After.state === 'declared') assert.equal(claim1After.claim.objectKey, 'shanghai');
    // 多事实混合：一条新独立事实 + 一条同槽同值补充同批
    const mixed = manage(core, 'b1', [
      { ...createOp('coffee', '林小岚喜欢喝手冲咖啡。', e3, '林小岚喜欢喝手冲咖啡。'),
        opId: 'o1', kind: 'preference' },
      { ...createOp('home_dup', T06_NEW, e2, T06_NEW), opId: 'o2',
        // HF01 同步修正夹具声明值：当前正文为杭州，同事实声明应为 hangzhou。
        claim: residenceClaim('hangzhou', { relation: 'same_fact',
          relatedMemoryId: explicit.memoryId, relatedRevision: 2 }) },
    ]);
    assert.equal(mixed.results[0].outcome, 'applied');
    assert.equal(mixed.results[1].outcome, 'noop');
    assert.equal(mixed.results[1].nextStep, 'use_existing');
    assert.equal(actives(core).length, 2);
  } finally { core.close(); removeRoot(root); }
});

test('RB2-01 发现截断判断不充分：同槽声明超页时带 claim 待确认不并列', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '新主体住在杭州。', occurredAtMs: 1000 }]);
    // 直接构造 55 条同槽不同实体声明（合成夹具，绕过逐条写入成本）
    const now = Date.now();
    for (let i = 0; i < 55; i++) {
      const id = `seed-${i}`;
      core.db.run(
        `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
           pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id)
         VALUES(?,'global','*','fact',?,?,'[]','active','explicit',1,0,1,'inferred',1,NULL,NULL,?,?,NULL)`,
        id, `seed_home_${i}`, `主体${i}住在城市${i}。`, now, now);
      core.db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,1,?,?,?)',
        id, `主体${i}住在城市${i}。`, 'seed', now);
      core.db.run(
        `INSERT INTO memory_version_states(memory_id,revision,fact_from_ms,fact_from_certainty,fact_to_ms,
           fact_to_certainty,time_source,time_precision,fact_status,recorded_ms,recognized_until_ms,
           change_kind,evidence_event_id,note,created_ms,updated_ms)
         VALUES(?,1,NULL,'unknown',NULL,'unknown','seed',NULL,'asserted',?,NULL,'initial',NULL,?,?,?)`,
        id, now, encodeFactClaim({
          entityKey: `person_${i}`, aspectKey: 'residence_city', objectKey: `city_${i}`,
          qualifierKey: null, stance: 'affirm', temporal: 'current',
        }), now, now);
    }
    const r = manage(core, 'b1', [createOp('new_home', '新主体住在杭州。', e1, '新主体住在杭州。',
      { claim: residenceClaim('hangzhou', { entityKey: 'new_person' }) })]);
    assert.equal(r.results[0].outcome, 'review');
    assert.equal(r.results[0].code, 'fact_claim_insufficient_discovery');
    assert.equal(r.results[0].nextStep, 'reread');
    assert.ok(!actives(core).some((a) => a.text === '新主体住在杭州。'));
  } finally { core.close(); removeRoot(root); }
});

test('RB2-01 claim 合同严格解析与编码往返；提取输出 related 校验', () => {
  assert.equal(parseFactClaim(undefined), undefined);
  const claim = parseFactClaim({
    entityKey: 'Lin Xiaolan', aspectKey: 'Residence City', objectKey: 'HangZhou',
    qualifierKey: null, stance: 'affirm',
  });
  assert.equal(claim?.entityKey, normalizeSubjectKey('Lin Xiaolan'));
  assert.equal(claim?.aspectKey, normalizeSubjectKey('Residence City'));
  assert.throws(() => parseFactClaim({ aspectKey: 'a', objectKey: 'b', stance: 'maybe' }));
  assert.throws(() => parseFactClaim({ aspectKey: 'a', objectKey: 'b', stance: 'affirm', bogus: 1 }));
  assert.throws(() => parseFactClaim({ aspectKey: 'a', objectKey: 'b', stance: 'affirm', relatedRevision: 1 }));
  const note = `pending_relation:conflict;${encodeFactClaim(claim as never)}`;
  const parsed = parseFactClaimNote(note);
  assert.equal(parsed.state, 'declared');
  assert.equal(parseFactClaimNote('collaborative_create').state, 'legacy_undeclared');
  assert.equal(parseFactClaimNote('fact_claim:v1:{bad json').state, 'malformed');
  // 提取输出：claim.relatedMemoryId 必须 ∈ existingMemories
  const input = {
    version: 1 as const, nowMs: 1, sourceId: 's', conversationId: 'c',
    events: [{ eventId: 1, actor: 'human', text: '我搬到杭州了', role: 'candidate' as const }],
    existingMemories: [{ id: 'm1', revision: 1, subjectKey: 'home', text: '住在上海' }],
    existingTasks: [],
  };
  const ok = parseExtractionOutput({
    version: 1,
    memories: [{
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'home2',
      text: '用户住在杭州', keywords: [], evidence: 'explicit', reason: 'moved',
      sources: [{ eventId: 1, quote: '我搬到杭州了', role: 'direct' }],
      claim: {
        aspectKey: 'residence_city', objectKey: 'hangzhou', qualifierKey: null,
        stance: 'affirm', relation: 'change', relatedMemoryId: 'm1', relatedRevision: 1,
      },
    }],
    tasks: [],
  }, input as never);
  assert.equal(ok.memories[0].claim?.relation, 'change');
  assert.throws(() => parseExtractionOutput({
    version: 1,
    memories: [{
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'home2',
      text: '用户住在杭州', keywords: [], evidence: 'explicit', reason: 'moved',
      sources: [{ eventId: 1, quote: '我搬到杭州了', role: 'direct' }],
      claim: {
        aspectKey: 'residence_city', objectKey: 'hangzhou', stance: 'affirm',
        relation: 'change', relatedMemoryId: 'forged',
      },
    }],
    tasks: [],
  }, input as never));
});

test('RB2-01 声明随 supersede/retire 生命周期持久；历史与当前并存查询面', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: T06_OLD, occurredAtMs: 1000 },
      { key: 'k2', text: T06_NEW, occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_residence', T06_OLD, e1, T06_OLD,
      { claim: residenceClaim('shanghai') })]);
    // HF01 改写原错误断言（理由同上）：supersede 未带 claim 且正文已变，
    // 新版本不得继承上海声明；旧版本声明/历史/退役/查询断言保留。
    const superseded = manage(core, 'b2', [{
      opId: 'o1', action: 'supersede', targetId: first.results[0].memoryId, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: T06_NEW, reason: 'moved',
      evidenceRefs: [{ eventId: e2, quote: T06_NEW, role: 'direct' }],
    }]);
    assert.equal(superseded.results[0].outcome, 'applied');
    const histClaim = factClaimOf(core.db, first.results[0].memoryId as string, 1);
    assert.equal(histClaim.state, 'declared');
    if (histClaim.state === 'declared') assert.equal(histClaim.claim.objectKey, 'shanghai');
    assert.equal(factClaimOf(core.db, first.results[0].memoryId as string, 2).state, 'legacy_undeclared');
    assert.equal(getMemory(core.db, first.results[0].memoryId as string)?.text, T06_NEW);
    const retired = manage(core, 'b3', [{
      opId: 'o1', action: 'retire', targetId: first.results[0].memoryId, expectedRevision: 2,
      scope: 'global', scopeId: '*', reason: 'retire', evidenceRefs: [],
    }]);
    assert.equal(retired.results[0].outcome, 'applied');
    assert.equal(getMemory(core.db, first.results[0].memoryId as string)?.status, 'expired');
    // 退役同版本不改声明绑定：rev2 仍未声明，rev1 历史上海声明仍在。
    assert.equal(factClaimOf(core.db, first.results[0].memoryId as string, 2).state, 'legacy_undeclared');
    const histAfterRetire = factClaimOf(core.db, first.results[0].memoryId as string, 1);
    assert.equal(histAfterRetire.state, 'declared');
    if (histAfterRetire.state === 'declared') assert.equal(histAfterRetire.claim.objectKey, 'shanghai');
    assert.equal(actives(core).length, 0);
  } finally { core.close(); removeRoot(root); }
});

test('RB2-01 防回流守卫：claim 变化意向不被高相似同义误拦', async () => {
  const { assessCandidateBackflow } = await import('../../src/core/backflow');
  const cand = {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
    subjectKey: 'current_home', text: T06_NEW, keywords: [], evidence: 'explicit',
    reason: 'moved', sources: [{ eventId: 2, quote: T06_NEW, role: 'direct' }],
    claim: residenceClaim('hangzhou', { relation: 'change', relatedMemoryId: 'm-old', relatedRevision: 1 }),
  } as never;
  const ctx = {
    existingMemories: [{
      id: 'm-old', revision: 1, subjectKey: 'lin_residence', text: T06_OLD,
      claim: residenceClaim('shanghai'),
    }],
    events: [{ eventId: 2, actor: 'human', text: T06_NEW, role: 'candidate' }],
  } as never;
  const assessment = assessCandidateBackflow(cand, ctx);
  assert.equal(assessment.decision, 'pass');
  assert.ok(assessment.reasons.some((r) => r.startsWith('fact_claim_')));
});

test('RB2-01 claim 引用不存在目标：判断不充分待确认，不并列不伪造', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: T06_NEW, occurredAtMs: 1000 }]);
    const r = manage(core, 'b1', [createOp('current_home', T06_NEW, e1, T06_NEW, {
      claim: residenceClaim('hangzhou', {
        relation: 'change', relatedMemoryId: 'no-such-memory', relatedRevision: 1,
      }),
    })]);
    assert.equal(r.results[0].outcome, 'review');
    assert.equal(r.results[0].code, 'fact_claim_target_missing');
    assert.equal(r.results[0].nextStep, 'reread');
    assert.equal(actives(core).length, 0);
    assert.equal(reviews(core).length, 1);
  } finally { core.close(); removeRoot(root); }
});
