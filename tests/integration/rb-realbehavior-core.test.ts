import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe, collaborativeReceiptPage } from '../../src/core/collaborative';
import { applyMemoryUpdate, commitCandidates, getMemory } from '../../src/core/memory';
import { enqueueMaintenance, observationMaintenanceForegroundItems } from '../../src/core/observation';
import { versionStatesOf } from '../../src/core/version-state';
import { UmcmError } from '../../src/contracts/errors';

/**
 * RealBehavior Rework1 RB01/RB02/RB05 定向反例（语义等价合成数据，不用原题干）。
 * 覆盖：错误 vs 变化、临时例外、限定共存、假设/不确定、明确纠正后旧值不作
 * current、拒绝不并列、user_confirmed 保护、幂等重放、维护前台消费。
 */
const SRC = 'rb-src';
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

function createOp(subjectKey: string, text: string, eventId: number, quote: string, extra: Record<string, unknown> = {}) {
  return {
    opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey, text,
    reason: 'rb test', evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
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

function actives(core: Core): { subject_key: string; text: string; authority: string }[] {
  return core.db.all("SELECT subject_key,text,authority FROM memories WHERE status='active' ORDER BY created_ms,id");
}

function explicitCreate(core: Core, opId: string, subjectKey: string, text: string, eventId: number, quote: string) {
  return applyMemoryUpdate(core.db, core.store, {
    action: 'create', sourceId: SRC, operationId: opId, scope: 'global', scopeId: '*',
    kind: 'fact', subjectKey, text, userAuthorized: true, restoreEpoch: core.store.restoreEpoch(),
    evidenceRefs: [{ eventId, quote, role: 'direct' }],
  } as never, { owner: false });
}

test('RB02-01 user_confirmed 旧事实 + 异 subjectKey 新事实不并列，待确认+user_decision，重复去重', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我长期住在临江市', occurredAtMs: 1000 },
      { key: 'k2', text: '我已经搬到望海市长期住了', occurredAtMs: 2000 },
    ]);
    const explicit = explicitCreate(core, 'exp1', 'seed_home_city', '用户长期住在临江市', e1, '我长期住在临江市');
    const created = manage(core, 'b1', [createOp('current_residence', '用户长期住在望海市', e2, '我已经搬到望海市长期住了')]);
    assert.equal(created.results[0].outcome, 'review');
    assert.equal(created.results[0].code, 'user_confirmed_protected');
    assert.equal(created.results[0].nextStep, 'user_decision');
    assert.equal(created.results[0].retryable, false);
    assert.equal(created.results[0].relatedMemoryId, explicit.memoryId);
    assert.equal(created.results[0].state, 'review');
    assert.deepEqual(actives(core).map((a) => a.text), ['用户长期住在临江市']);
    // 换键反复提交同一冲突：去重到同一待确认，不产生新 active
    for (let i = 0; i < 3; i++) {
      const r = manage(core, `b-repeat-${i}`, [createOp(`residence_v${i}`, '用户长期住在望海市', e2, '我已经搬到望海市长期住了')]);
      assert.equal(r.results[0].outcome, 'review');
      assert.equal(r.results[0].memoryId, created.results[0].memoryId);
      assert.equal(r.results[0].nextStep, 'user_decision');
    }
    assert.equal(actives(core).length, 1);
    assert.equal(core.db.get<{ n: number }>("SELECT COUNT(*) n FROM memories WHERE status='review'")?.n, 1);
    // 明确合法用户裁决走既有控制：revise 后旧值不再 current。
    // HF16-01：缺 targetAuthorization 的旧路径对 user_confirmed 目标 501 零写入；
    // 携真实快照证明后同 operationId 合法提交。
    const reviseReq = {
      action: 'revise', sourceId: SRC, operationId: 'exp2', scope: 'global', scopeId: '*',
      targetId: explicit.memoryId, expectedRevision: 1, text: '用户长期住在望海市',
      userAuthorized: true, restoreEpoch: core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: e2, quote: '我已经搬到望海市长期住了', role: 'direct' }],
    };
    assertUpgradeRequired(() => applyMemoryUpdate(core.db, core.store, reviseReq as never, { owner: false }));
    assert.equal(getMemory(core.db, explicit.memoryId as string)?.revision, 1);
    const revised = applyMemoryUpdate(core.db, core.store, {
      ...reviseReq, targetAuthorization: targetAuth(core, explicit.memoryId as string, 'k2'),
    } as never, { owner: false });
    assert.equal(revised.state, 'active');
    assert.deepEqual(actives(core).map((a) => a.text), ['用户长期住在望海市']);
  } finally { core.close(); removeRoot(root); }
});

test('RB02-02 偏好异键并列 current 被拦，回执指向 supersede 目标，执行后单 current 且历史保留', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我工作时偏好独自完成不被打扰', occurredAtMs: 1000 },
      { key: 'k2', text: '我工作时偏好与人协作完成', occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [{ ...createOp('work_style_seed', '用户工作时偏好独自完成', e1, '我工作时偏好独自完成不被打扰'), kind: 'preference' }]);
    assert.equal(first.results[0].outcome, 'applied');
    const second = manage(core, 'b2', [{ ...createOp('collaboration_preference', '用户工作时偏好与人协作完成', e2, '我工作时偏好与人协作完成'), kind: 'preference' }]);
    assert.equal(second.results[0].outcome, 'review');
    assert.equal(second.results[0].code, 'conflicting_active_fact');
    assert.equal(second.results[0].nextStep, 'correct_or_supersede_target');
    assert.equal(second.results[0].relatedMemoryId, first.results[0].memoryId);
    assert.equal(actives(core).length, 1);
    const superseded = manage(core, 'b3', [{
      opId: 'o1', action: 'supersede', targetId: first.results[0].memoryId, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: '用户工作时偏好与人协作完成', reason: 'preference changed',
      evidenceRefs: [{ eventId: e2, quote: '我工作时偏好与人协作完成', role: 'direct' }],
    }]);
    assert.equal(superseded.results[0].outcome, 'applied');
    assert.deepEqual(actives(core).map((a) => a.text), ['用户工作时偏好与人协作完成']);
    const states = versionStatesOf(core.db, first.results[0].memoryId as string);
    assert.equal(states[0].factStatus, 'superseded');
    assert.equal(states[1].factStatus, 'asserted');
  } finally { core.close(); removeRoot(root); }
});

test('RB02-03 明确纠正（从来错误）异键 create 重定向接续，旧版本 erroneous 不作 current', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我长期住在临江市', occurredAtMs: 1000 },
      { key: 'k2', text: '更正一下，我从来没有住在临江市，我长期住在望海市', occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [createOp('seed_home_city', '用户长期住在临江市', e1, '我长期住在临江市')]);
    const corrected = manage(core, 'b2', [{
      ...createOp('current_residence', '用户长期住在望海市', e2, '更正一下，我从来没有住在临江市，我长期住在望海市'),
      evidenceRefs: [{ eventId: e2, quote: '更正一下，我从来没有住在临江市，我长期住在望海市', role: 'correction' }],
    }]);
    assert.equal(corrected.results[0].outcome, 'applied');
    assert.equal(corrected.results[0].code, 'redirected_to_correct');
    assert.equal(corrected.results[0].memoryId, first.results[0].memoryId);
    assert.equal(corrected.results[0].revision, 2);
    assert.deepEqual(actives(core).map((a) => a.text), ['用户长期住在望海市']);
    const states = versionStatesOf(core.db, first.results[0].memoryId as string);
    assert.equal(states[0].factStatus, 'erroneous');
    assert.equal(states[1].factStatus, 'asserted');
  } finally { core.close(); removeRoot(root); }
});

test('RB02-04 真实变化（曾经正确后变化）异键 create 重定向 supersede，旧版本 superseded', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我偏好独自工作', occurredAtMs: 1000 },
      { key: 'k2', text: '我改成偏好与人协作工作了', occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [{ ...createOp('work_style', '用户偏好独自工作', e1, '我偏好独自工作'), kind: 'preference' }]);
    const changed = manage(core, 'b2', [{ ...createOp('collaboration_style', '用户改成偏好与人协作工作', e2, '我改成偏好与人协作工作了'), kind: 'preference' }]);
    assert.equal(changed.results[0].outcome, 'applied');
    assert.equal(changed.results[0].code, 'redirected_to_supersede');
    assert.equal(changed.results[0].memoryId, first.results[0].memoryId);
    assert.equal(actives(core).length, 1);
    const states = versionStatesOf(core.db, first.results[0].memoryId as string);
    assert.equal(states[0].factStatus, 'superseded');
  } finally { core.close(); removeRoot(root); }
});

test('RB02-05 临时例外与限定共存不误合并', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const now = Date.now();
    const [e1, e2, e3, e4, e5] = seed(core, [
      { key: 'k1', text: '我长期住在临江市', occurredAtMs: 1000 },
      { key: 'k2', text: '我这周临时住在望海市朋友家', occurredAtMs: 2000 },
      { key: 'k3', text: '我工作时偏好独自完成', occurredAtMs: 3000 },
      { key: 'k4', text: '我开会时偏好与人协作讨论', occurredAtMs: 4000 },
      { key: 'k5', text: '我出差期间住在望海市酒店', occurredAtMs: 5000 },
    ]);
    assert.equal(manage(core, 'b1', [createOp('home_city', '用户长期住在临江市', e1, '我长期住在临江市')]).results[0].outcome, 'applied');
    // 临时例外（文本限定）
    assert.equal(manage(core, 'b2', [createOp('temp_stay', '用户这周临时住在望海市朋友家', e2, '我这周临时住在望海市朋友家')]).results[0].outcome, 'applied');
    // 显式有界区间临时例外
    const bounded = manage(core, 'b3', [createOp('trip_stay', '用户长期住在望海市', e5, '我出差期间住在望海市酒店',
      { validFromMs: now - 1000, validToMs: now + 7 * 24 * 3600 * 1000 })]);
    assert.equal(bounded.results[0].outcome, 'applied');
    // 限定共存：工作时独自 vs 开会时协作
    assert.equal(manage(core, 'b4', [{ ...createOp('work_style', '用户工作时偏好独自完成', e3, '我工作时偏好独自完成'), kind: 'preference' }]).results[0].outcome, 'applied');
    assert.equal(manage(core, 'b5', [{ ...createOp('meeting_style', '用户开会时偏好与人协作讨论', e4, '我开会时偏好与人协作讨论'), kind: 'preference' }]).results[0].outcome, 'applied');
    // 长期事实仍在，未被临时例外覆盖
    assert.ok(actives(core).some((a) => a.text === '用户长期住在临江市'));
  } finally { core.close(); removeRoot(root); }
});

test('RB02-06 假设/不确定相关候选待确认不并列；历史事实不作 current', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: '我长期住在临江市', occurredAtMs: 1000 },
      { key: 'k2', text: '我可能搬到望海市，还不确定', occurredAtMs: 2000 },
      { key: 'k3', text: '我以前住在望海市', occurredAtMs: 3000 },
    ]);
    assert.equal(manage(core, 'b1', [createOp('home_city', '用户长期住在临江市', e1, '我长期住在临江市')]).results[0].outcome, 'applied');
    const uncertain = manage(core, 'b2', [createOp('maybe_move', '用户可能长期住在望海市', e2, '我可能搬到望海市，还不确定')]);
    assert.equal(uncertain.results[0].outcome, 'review');
    assert.deepEqual(actives(core).map((a) => a.text), ['用户长期住在临江市']);
    const historical = manage(core, 'b3', [createOp('past_city', '用户以前住在望海市', e3, '我以前住在望海市')]);
    assert.equal(historical.results[0].outcome, 'applied');
    assert.equal(historical.results[0].state, 'expired');
    assert.equal(historical.results[0].code, 'historical_fact_recorded');
    assert.deepEqual(actives(core).map((a) => a.text), ['用户长期住在临江市']);
    assert.equal(getMemory(core.db, historical.results[0].memoryId as string)?.auto_recall, 0);
  } finally { core.close(); removeRoot(root); }
});

test('RB01-01 拒绝回执统一语义：保护/deferred/证据不足各有确定下一步', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我长期住在临江市', occurredAtMs: 1000 },
      { key: 'k2', text: '我搬到望海市了', occurredAtMs: 2000 },
    ]);
    const explicit = explicitCreate(core, 'exp1', 'home_city', '用户长期住在临江市', e1, '我长期住在临江市');
    const rejected = manage(core, 'b1', [{
      opId: 'o1', action: 'supersede', targetId: explicit.memoryId, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: '用户长期住在望海市', reason: 'moved',
      evidenceRefs: [{ eventId: e2, quote: '我搬到望海市了', role: 'direct' }],
    }]);
    assert.equal(rejected.results[0].outcome, 'rejected');
    assert.equal(rejected.results[0].code, 'user_confirmed_protected');
    assert.equal(rejected.results[0].nextStep, 'user_decision');
    assert.equal(rejected.results[0].retryable, false);
    assert.equal(actives(core).length, 1);
    const deferred = manage(core, 'b2', [createOp('later', '稍后事实', 99999, '稍后')]);
    assert.equal(deferred.committed, false);
    assert.equal(deferred.results[0].code, 'evidence_not_ingested');
    assert.equal(deferred.results[0].nextStep, 'retry_after_ingest');
    assert.equal(deferred.results[0].retryable, true);
    const single = manage(core, 'b3', [{
      opId: 'o1', action: 'consolidate', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: 'single', text: '单证据归纳', reason: 'one',
      evidenceRefs: [{ eventId: e2, quote: '我搬到望海市了', role: 'direct' }],
    }]);
    assert.equal(single.results[0].outcome, 'rejected');
    assert.equal(single.results[0].nextStep, 'terminal');
    assert.equal(single.results[0].retryable, false);
  } finally { core.close(); removeRoot(root); }
});

test('RB02-07 幂等重放保留 code/nextStep 且不重复待确认/active', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我工作时偏好独自完成', occurredAtMs: 1000 },
      { key: 'k2', text: '我工作时偏好与人协作完成', occurredAtMs: 2000 },
    ]);
    manage(core, 'b1', [{ ...createOp('work_style_seed', '用户工作时偏好独自完成', e1, '我工作时偏好独自完成'), kind: 'preference' }]);
    const op = { ...createOp('collaboration_preference', '用户工作时偏好与人协作完成', e2, '我工作时偏好与人协作完成'), kind: 'preference' };
    const first = manage(core, 'b2', [op]);
    const replay = manage(core, 'b2', [op]);
    assert.equal(first.results[0].outcome, 'review');
    assert.equal(replay.replayed, true);
    assert.equal(replay.results[0].code, 'conflicting_active_fact');
    assert.equal(replay.results[0].nextStep, 'correct_or_supersede_target');
    assert.equal(actives(core).length, 1);
    assert.equal(core.db.get<{ n: number }>("SELECT COUNT(*) n FROM memories WHERE status='review'")?.n, 1);
    const page = collaborativeReceiptPage(core.db, core.store, { batchId: 'b2', sourceId: SRC }, ON);
    assert.equal(page.results[0].code, 'conflicting_active_fact');
    assert.equal(page.results[0].nextStep, 'correct_or_supersede_target');
  } finally { core.close(); removeRoot(root); }
});

test('RB02-08 候选（后台提取）路径跨键强冲突待确认，不覆盖 user_confirmed', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我长期住在临江市', occurredAtMs: 1000 },
      { key: 'k2', text: '我已经搬到望海市长期住了', occurredAtMs: 2000 },
    ]);
    explicitCreate(core, 'exp1', 'seed_home_city', '用户长期住在临江市', e1, '我长期住在临江市');
    const outcomes = commitCandidates(core.db, core.store, [{
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: 'current_residence', text: '用户长期住在望海市', keywords: [],
      evidence: 'explicit', reason: 'extracted',
      sources: [{ eventId: e2, quote: '我已经搬到望海市长期住了', role: 'direct' }],
    }], { allowedEventIds: new Set([e1, e2]), nowMs: Date.now() });
    assert.equal(outcomes[0].result, 'review');
    assert.equal(outcomes[0].reason, 'conflicting_active_key');
    assert.deepEqual(actives(core).map((a) => a.text), ['用户长期住在临江市']);
    assert.equal(core.db.get<{ n: number }>("SELECT COUNT(*) n FROM memory_conflicts WHERE status='open'")?.n, 1);
  } finally { core.close(); removeRoot(root); }
});

test('RB05-01 维护队列前台消费：awaiting_foreground 有界列出身份/范围/下一步', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const now = Date.now();
    core.db.run(
      `INSERT INTO consolidation_identities(id,identity_key,scope,scope_id,topic_key,facet_key,
         granularity,current_memory_id,verified_revision,verified_fingerprint,state,state_reason,
         state_since_ms,change_generation,processed_generation,created_ms,updated_ms)
       VALUES('ident-1','key-1','global','*','work_habit','focus','aspect',NULL,NULL,NULL,
         'pending_verification','source_changed',?,2,1,?,?)`,
      now, now, now,
    );
    enqueueMaintenance(core.db, core.store, {
      kind: 'verify_consolidation', dedupeKey: 'verify:ident-1', scope: 'global', scopeId: '*',
      identityId: 'ident-1', targetGeneration: 2, nowMs: now, awaitingForeground: true,
    });
    const listed = observationMaintenanceForegroundItems(core.db, {});
    assert.equal(listed.available, true);
    assert.equal(listed.total, 1);
    const items = listed.items as Record<string, unknown>[];
    assert.equal(items[0].identityId, 'ident-1');
    assert.equal(items[0].topicKey, 'work_habit');
    assert.equal(items[0].identityState, 'pending_verification');
    assert.equal(items[0].stateReason, 'source_changed');
    assert.equal(items[0].nextStep, 'reverify_with_current_sources');
    assert.equal(items[0].scope, 'global');
    // 作用域过滤与分页
    assert.equal(observationMaintenanceForegroundItems(core.db, { scope: 'project' }).total, 0);
    assert.equal((observationMaintenanceForegroundItems(core.db, { limit: 1, offset: 1 }).items as unknown[]).length, 0);
  } finally { core.close(); removeRoot(root); }
});

test('RB02-09 同键冲突仍 review 且指向 correct/supersede；同文异键 use_existing', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我住在临江市', occurredAtMs: 1000 },
      { key: 'k2', text: '我住在望海市', occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [createOp('city', '用户住在临江市', e1, '我住在临江市')]);
    const sameKey = manage(core, 'b2', [createOp('city', '用户住在望海市', e2, '我住在望海市')]);
    assert.equal(sameKey.results[0].outcome, 'review');
    assert.equal(sameKey.results[0].nextStep, 'correct_or_supersede_target');
    assert.equal(sameKey.results[0].relatedMemoryId, first.results[0].memoryId);
    const sameText = manage(core, 'b3', [createOp('residence', '用户住在临江市', e1, '我住在临江市')]);
    assert.equal(sameText.results[0].outcome, 'review');
    assert.equal(sameText.results[0].nextStep, 'use_existing');
    assert.equal(actives(core).length, 1);
  } finally { core.close(); removeRoot(root); }
});
