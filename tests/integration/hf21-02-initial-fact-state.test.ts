import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseMemorySearchRequest } from '../../src/contracts/memory';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, deriveInitialFactState, getMemory } from '../../src/core/memory';
import { memorySearch } from '../../src/core/retrieve';
import { versionState } from '../../src/core/version-state';

/**
 * HF21-02：显式 create 与协作 manage 共用 deriveInitialFactState。
 * historical 不落 active/asserted/autoRecall，默认搜索/自动召回
 * 不返回、历史视图可查、证据可回读；planned/uncertain 待确认；
 * 同 key current+historical 并存不覆盖；receipt 状态真实。
 */
const SRC = 'hf21-02-src';
const CONV = 'c1';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const claim = (temporal: string, objectKey = 'like') => ({
  aspectKey: 'sweet_food_preference', objectKey, stance: 'affirm', temporal,
});

function seed(core: Core, events: { key: string; text: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, events.map((e, i) =>
    envelope(SRC, CONV, { eventKey: e.key, text: e.text, occurredAtMs: 1000 * (i + 1) })))));
  return r.committed.map((c) => c.eventId as number);
}
function explicit(core: Core, req: Record<string, unknown>, owner = false) {
  return applyMemoryUpdate(core.db, core.store, {
    sourceId: SRC, scope: 'global', scopeId: '*', userAuthorized: true,
    restoreEpoch: core.store.restoreEpoch(), ...req,
  } as never, { owner });
}
function create(core: Core, opId: string, subjectKey: string, text: string,
  eventId: number, quote: string, extra: Record<string, unknown> = {}, owner = false) {
  return explicit(core, {
    action: 'create', operationId: opId, kind: 'preference', subjectKey, text,
    evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  }, owner);
}
function manage(core: Core, batchId: string, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function searchIds(core: Core, query: string, management = false, status?: string): string[] {
  const r = memorySearch(core.db, parseMemorySearchRequest({
    query, limit: 10, ...(status ? { status } : {}),
  }), { management, store: core.store });
  return r.items.map((i) => i.memoryId);
}
const mutations = (core: Core) =>
  core.db.get<{ n: number }>('SELECT COUNT(*) n FROM mutations')?.n ?? 0;

test('HF21-02 deriveInitialFactState 矩阵', () => {
  const now = 1_000_000;
  assert.deepEqual(
    deriveInitialFactState({ claim: claim('historical') as never, evidence: 'explicit', nowMs: now }),
    {
      classification: 'historical', rowStatus: 'superseded', factStatus: 'historical',
      changeKind: 'historical_insert', currentRecallEligibility: false,
    });
  assert.equal(deriveInitialFactState({
    claim: claim('historical') as never, nowMs: now, historicalRowStatus: 'expired',
  }).rowStatus, 'expired');
  for (const temporal of ['planned', 'uncertain']) {
    const s = deriveInitialFactState({ claim: claim(temporal) as never, nowMs: now });
    assert.equal(s.rowStatus, 'review');
    assert.equal(s.factStatus, 'pending_confirmation');
    assert.equal(s.currentRecallEligibility, false);
  }
  assert.equal(deriveInitialFactState({
    claim: { stance: 'uncertain' } as never, nowMs: now,
  }).classification, 'pending');
  assert.equal(deriveInitialFactState({ evidence: 'tentative', nowMs: now }).rowStatus, 'review');
  const temp = deriveInitialFactState({
    claim: claim('temporary') as never, nowMs: now, validToMs: now + 1000,
  });
  assert.equal(temp.rowStatus, 'active');
  assert.equal(temp.currentRecallEligibility, true);
  const legacy = deriveInitialFactState({ nowMs: now });
  assert.equal(legacy.rowStatus, 'active');
  assert.equal(legacy.factStatus, 'asserted');
  const ended = deriveInitialFactState({ nowMs: now, validToMs: now - 1 });
  assert.equal(ended.classification, 'ended_interval');
  assert.equal(ended.rowStatus, 'active');
  assert.equal(ended.currentRecallEligibility, false);
});

test('HF21-02 显式 historical 落历史行，默认搜索不返回、历史视图可查', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '请记住我小时候喜欢吃甜食。' }]);
    const before = mutations(core);
    const receipt = create(core, 'h1', '甜食偏好', '用户小时候喜欢吃甜食', e1,
      '请记住我小时候喜欢吃甜食。',
      { claim: claim('historical'), pinned: true, autoRecall: true, keywords: ['甜食'] });
    assert.equal(receipt.state, 'superseded');
    assert.equal(receipt.revision, 1);
    assert.equal(mutations(core), before + 1);
    const row = getMemory(core.db, receipt.memoryId as string);
    assert.equal(row?.status, 'superseded');
    assert.equal(row?.auto_recall, 0);
    assert.equal(row?.pinned, 0);
    assert.equal(row?.authority, 'user_confirmed');
    assert.equal(row?.valid_from_ms, null);
    assert.equal(row?.valid_to_ms, null);
    const state = versionState(core.db, receipt.memoryId as string, 1);
    assert.equal(state?.factStatus, 'historical');
    assert.equal(state?.changeKind, 'historical_insert');
    assert.match(state?.note ?? '', /historical/);
    // 默认搜索/自动召回不返回；管理历史视图可查；证据可回读。
    assert.deepEqual(searchIds(core, '甜食偏好'), []);
    assert.deepEqual(searchIds(core, '甜食偏好', true, 'superseded'), [receipt.memoryId]);
    const sources = core.db.all<{ event_id: number }>(
      'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=1',
      receipt.memoryId as string);
    assert.deepEqual(sources.map((s) => s.event_id), [e1]);
    // 幂等重放回执状态仍真实，不新增 mutation。
    const replay = create(core, 'h1', '甜食偏好', '用户小时候喜欢吃甜食', e1,
      '请记住我小时候喜欢吃甜食。',
      { claim: claim('historical'), pinned: true, autoRecall: true, keywords: ['甜食'] });
    assert.equal(replay.state, 'superseded');
    assert.equal(replay.replayed, true);
    assert.equal(mutations(core), before + 1);
  } finally { core.close(); removeRoot(root); }
});

test('HF21-02 manage 同题 historical 不变（expired），planned 单独待确认', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我小时候喜欢吃甜食' },
      { key: 'k2', text: '我计划明年搬到杭州' },
    ]);
    const historical = manage(core, 'b1', [{
      opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*',
      subjectKey: '甜食偏好', text: '用户小时候喜欢吃甜食', reason: 't',
      evidenceRefs: [{ eventId: e1, quote: '我小时候喜欢吃甜食', role: 'direct' }],
      claim: claim('historical'),
    }]);
    assert.equal(historical.results[0].outcome, 'applied');
    assert.equal(historical.results[0].state, 'expired');
    const row = getMemory(core.db, historical.results[0].memoryId as string);
    assert.equal(row?.status, 'expired');
    assert.equal(row?.auto_recall, 0);
    const state = versionState(core.db, row?.id as string, 1);
    assert.equal(state?.factStatus, 'historical');
    assert.equal(state?.changeKind, 'historical_insert');
    assert.deepEqual(searchIds(core, '甜食偏好'), []);

    const planned = manage(core, 'b2', [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: '搬家计划', text: '用户计划明年搬到杭州', reason: 't',
      evidenceRefs: [{ eventId: e2, quote: '我计划明年搬到杭州', role: 'direct' }],
      claim: { aspectKey: 'residence_plan', objectKey: 'hangzhou', stance: 'affirm', temporal: 'planned' },
    }]);
    assert.equal(planned.results[0].outcome, 'review');
    assert.equal(planned.results[0].state, 'review');
    assert.equal(getMemory(core.db, planned.results[0].memoryId as string)?.auto_recall, 0);
  } finally { core.close(); removeRoot(root); }
});

test('HF21-02 同 key current+historical 并存；historical 后建 current', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: '我现在喜欢吃辣' },
      { key: 'k2', text: '我小时候喜欢吃甜食' },
      { key: 'k3', text: '我现在喜欢吃甜食' },
    ]);
    const current = create(core, 'c1', '口味偏好', '用户现在喜欢吃辣', e1, '我现在喜欢吃辣',
      { claim: claim('current', 'spicy') });
    assert.equal(current.state, 'active');
    const historical = create(core, 'c2', '口味偏好', '用户小时候喜欢吃甜食', e2,
      '我小时候喜欢吃甜食', { claim: claim('historical') });
    assert.equal(historical.state, 'superseded');
    const currentRow = getMemory(core.db, current.memoryId as string);
    assert.equal(currentRow?.status, 'active');
    assert.equal(currentRow?.revision, 1);
    assert.equal(currentRow?.text, '用户现在喜欢吃辣');
    assert.deepEqual(searchIds(core, '口味偏好'), [current.memoryId]);

    // 历史在先、同 key 后建 current（新 key 场景用另一主题验证）。
    const hist2 = create(core, 'c3', '甜食偏好', '用户小时候喜欢吃甜食', e2,
      '我小时候喜欢吃甜食', { claim: claim('historical') });
    const now2 = create(core, 'c4', '甜食偏好', '用户现在喜欢吃甜食', e3,
      '我现在喜欢吃甜食', { claim: claim('current') });
    assert.equal(now2.state, 'active');
    assert.equal(getMemory(core.db, hist2.memoryId as string)?.status, 'superseded');
    assert.ok(searchIds(core, '甜食偏好').includes(now2.memoryId as string));
  } finally { core.close(); removeRoot(root); }
});

test('HF21-02 planned/uncertain/temporary/legacy/过期区间/owner', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const now = Date.now();
    const [e1, e2, e3, e4, e5, e6] = seed(core, [
      { key: 'k1', text: '我计划明年搬到杭州' },
      { key: 'k2', text: '我可能喜欢喝咖啡' },
      { key: 'k3', text: '我长期住在临江市' },
      { key: 'k4', text: '我这周临时住在望海市' },
      { key: 'k5', text: '我喜欢喝茶' },
      { key: 'k6', text: '我小时候喜欢吃甜食' },
    ]);
    const planned = create(core, 'p1', '搬家计划', '用户计划明年搬到杭州', e1,
      '我计划明年搬到杭州',
      { claim: { aspectKey: 'residence_plan', objectKey: 'hangzhou', stance: 'affirm', temporal: 'planned' } });
    assert.equal(planned.state, 'review');
    assert.equal(versionState(core.db, planned.memoryId as string, 1)?.factStatus,
      'pending_confirmation');
    assert.equal(getMemory(core.db, planned.memoryId as string)?.auto_recall, 0);

    const uncertain = create(core, 'p2', '咖啡偏好', '用户可能喜欢喝咖啡', e2,
      '我可能喜欢喝咖啡',
      { claim: { aspectKey: 'coffee_preference', objectKey: 'like', stance: 'uncertain', temporal: 'uncertain' } });
    assert.equal(uncertain.state, 'review');

    const longTerm = create(core, 'p3', '常住城市', '用户长期住在临江市', e3, '我长期住在临江市');
    const temporary = create(core, 'p4', '临时住处', '用户这周临时住在望海市', e4,
      '我这周临时住在望海市',
      { claim: { aspectKey: 'residence', objectKey: 'wanghai', stance: 'affirm', temporal: 'temporary' } });
    assert.equal(longTerm.state, 'active');
    assert.equal(temporary.state, 'active');
    assert.equal(getMemory(core.db, longTerm.memoryId as string)?.revision, 1);

    // 无 claim legacy 保持 active/asserted。
    const legacy = create(core, 'p5', '饮茶偏好', '用户喜欢喝茶', e5, '我喜欢喝茶');
    assert.equal(legacy.state, 'active');
    assert.equal(versionState(core.db, legacy.memoryId as string, 1)?.factStatus, 'asserted');

    // 过期明确有效期：行 active/asserted，默认搜索按区间排除。
    const ended = create(core, 'p6', '旧住处', '用户以前住在苏州', e5, '我喜欢喝茶',
      { validFromMs: now - 2000, validToMs: now - 1000 });
    assert.equal(ended.state, 'active');
    assert.equal(versionState(core.db, ended.memoryId as string, 1)?.factStatus, 'asserted');
    assert.ok(!searchIds(core, '旧住处').includes(ended.memoryId as string));

    // owner 原路径同样 historical 落历史。
    const ownerHist = create(core, 'p7', 'owner甜食', '用户小时候喜欢吃甜食', e6,
      '我小时候喜欢吃甜食', { claim: claim('historical') }, true);
    assert.equal(ownerHist.state, 'superseded');
    assert.equal(getMemory(core.db, ownerHist.memoryId as string)?.auto_recall, 0);
  } finally { core.close(); removeRoot(root); }
});

test('HF21-02 explicit revise / manage supersede 到 historical 不再 current', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3, e4] = seed(core, [
      { key: 'k1', text: '我喜欢吃甜食' },
      { key: 'k2', text: '那是小时候，现在不喜欢了' },
      { key: 'k3', text: '我喜欢喝咖啡' },
      { key: 'k4', text: '咖啡是以前喜欢，现在不喝了' },
    ]);
    const created = create(core, 'r1', '甜食偏好', '用户喜欢吃甜食', e1, '我喜欢吃甜食',
      { claim: claim('current') });
    const row = getMemory(core.db, created.memoryId as string);
    const revised = explicit(core, {
      action: 'revise', operationId: 'r2', targetId: created.memoryId,
      expectedRevision: 1, text: '用户小时候喜欢吃甜食',
      evidenceRefs: [{ eventId: e2, quote: '那是小时候，现在不喜欢了', role: 'correction' }],
      claim: claim('historical'),
      targetAuthorization: {
        version: 1, action: 'revise', targetId: row?.id, expectedRevision: 1,
        scope: 'global', scopeId: '*', observedAuthority: row?.authority,
        subjectKey: row?.subject_key, restoreEpoch: core.store.restoreEpoch(),
        authorizationKind: 'explicit_human_turn',
        humanEventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'k2' },
      },
    });
    assert.equal(revised.state, 'superseded');
    assert.equal(revised.revision, 2);
    const after = getMemory(core.db, created.memoryId as string);
    assert.equal(after?.status, 'superseded');
    assert.equal(after?.auto_recall, 0);
    assert.equal(versionState(core.db, created.memoryId as string, 2)?.factStatus, 'historical');
    assert.deepEqual(searchIds(core, '甜食偏好'), []);

    const coffee = manage(core, 'b1', [{
      opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*',
      subjectKey: '咖啡偏好', text: '用户喜欢喝咖啡', reason: 't',
      evidenceRefs: [{ eventId: e3, quote: '我喜欢喝咖啡', role: 'direct' }],
      claim: { aspectKey: 'coffee_preference', objectKey: 'like', stance: 'affirm', temporal: 'current' },
    }]);
    const superseded = manage(core, 'b2', [{
      opId: 'o1', action: 'supersede', scope: 'global', scopeId: '*',
      targetId: coffee.results[0].memoryId, expectedRevision: 1,
      text: '用户以前喜欢喝咖啡', reason: 't',
      evidenceRefs: [{ eventId: e4, quote: '咖啡是以前喜欢，现在不喝了', role: 'direct' }],
      claim: { aspectKey: 'coffee_preference', objectKey: 'like', stance: 'affirm', temporal: 'historical' },
    }]);
    assert.equal(superseded.results[0].outcome, 'applied');
    assert.equal(superseded.results[0].state, 'expired');
    assert.equal(getMemory(core.db, coffee.results[0].memoryId as string)?.auto_recall, 0);
    assert.deepEqual(searchIds(core, '咖啡偏好'), []);
  } finally { core.close(); removeRoot(root); }
});

test('HF21-02 控制 suppress/release 后 historical create 合同', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我喜欢吃甜食' },
      { key: 'k2', text: '我小时候喜欢吃甜食' },
    ]);
    const created = create(core, 's1', '甜食偏好', '用户喜欢吃甜食', e1, '我喜欢吃甜食');
    const forgotten = explicit(core, {
      action: 'forget', operationId: 's2', targetId: created.memoryId, expectedRevision: 1,
    }, true);
    assert.equal(forgotten.state, 'forgotten');
    // 受控期间同 key historical 也不得借历史状态绕过遗忘控制。
    assert.throws(() => create(core, 's3', '甜食偏好', '用户小时候喜欢吃甜食', e2,
      '我小时候喜欢吃甜食', { claim: claim('historical') }));
    const released = explicit(core, {
      action: 'release', operationId: 's4', controlId: forgotten.controlId,
    }, true);
    assert.equal(released.state, 'released');
    // release 后引用受控旧来源仍拒绝，须以 release 后新事件重建。
    const e3 = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [
      envelope(SRC, CONV, {
        eventKey: 'k3', text: '我小时候喜欢吃甜食', occurredAtMs: Date.now() + 1000,
      }),
    ]))).committed[0].eventId as number;
    const historical = create(core, 's5', '甜食偏好', '用户小时候喜欢吃甜食', e3,
      '我小时候喜欢吃甜食', { claim: claim('historical') });
    assert.equal(historical.state, 'superseded');
    assert.deepEqual(searchIds(core, '甜食偏好'), []);
  } finally { core.close(); removeRoot(root); }
});
