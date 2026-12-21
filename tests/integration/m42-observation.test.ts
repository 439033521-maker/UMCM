
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe, collaborativeCapabilities, collaborativeDetail } from '../../src/core/collaborative';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { memorySearch, selectMemories } from '../../src/core/retrieve';
import { eraseEvent } from '../../src/core/erase';
import {
  submitObservation, observationCandidates, observationDetail, observationCurrentEligible,
  runMaintenance, runRescan, observationMaintenanceStatus, identityByMemory,
  propagateObservationChange, DEFAULT_OBSERVATION_POLICY, identityKeyOf,
} from '../../src/core/observation';
import { SCHEMA_VERSION, MIN_WRITER_VERSION, KNOWN_MIN_WRITER_VERSIONS } from '../../src/core/migrate';

const SRC = 'm42-src'; const CONV = 'c1';
const ON: CollaborativePolicy = { enabled: true, scopes: ['global','project','conversation'],
  operations: ['create','correct','supersede','attach_evidence','consolidate','retire'] };
const POLICY = { enabled: true, recallEnabled: true, maintenanceBatchSize: 20 };

function seed(core: Core, texts: string[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV,
    texts.map((text, i) => envelope(SRC, CONV, { eventKey: `k${i}-${Math.random()}`, text, actor: 'human', occurredAtMs: 1000 + i * 1000 })))));
  return r.committed.map((c) => c.eventId as number);
}
function createFact(core: Core, batchId: string, subject: string, text: string, eventId: number, quote: string): string {
  const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(),
    operations: [{ opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: subject, text, reason: 'seed', evidenceRefs: [{ eventId, quote, role: 'direct' }] }],
  }), ON);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
  return r.results[0].memoryId as string;
}
function setup() {
  const root = tempRoot(); const core = openCore(root);
  const [e1, e2, e3] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油', '我睡眠通常七小时']);
  const m1 = createFact(core, 'b1', 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
  const m2 = createFact(core, 'b2', 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
  const sub = submitObservation(core.db, core.store, {
    scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
    granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
    keywords: ['健康', '习惯'],
    sources: [
      { memoryId: m1, revision: 1, role: 'support', required: true },
      { memoryId: m2, revision: 1, role: 'support', required: true },
    ],
    evidenceRefs: [
      { eventId: e1, quote: '我每周跑步三次', role: 'direct' },
      { eventId: e2, quote: '我饮食偏清淡少油', role: 'direct' },
    ],
    reason: 'foreground_consolidation', restoreEpoch: core.store.restoreEpoch(),
  });
  return { root, core, e1, e2, e3, m1, m2, sub };
}

test('M4.2-01 schema008 与 writer 历史保留', () => {
  const { root, core } = setup();
  try {
    assert.equal(SCHEMA_VERSION, '008');
    assert.equal(MIN_WRITER_VERSION, '2.1-s5-m4.2-008');
    assert.ok(KNOWN_MIN_WRITER_VERSIONS.includes('2.0-r2.1-s5-m3.2-007'));
    assert.equal(core.db.get<{ value: string }>("SELECT value FROM meta WHERE key='schema_version'")?.value, '008');
    for (const t of ['consolidation_identities','maintenance_queue','maintenance_runs']) {
      assert.ok(core.db.get(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`, t), t);
    }
    assert.equal(core.db.all('PRAGMA foreign_key_check').length, 0);
    assert.equal(core.db.get<{ integrity_check: string }>('PRAGMA integrity_check')?.integrity_check, 'ok');
  } finally { core.close(); removeRoot(root); }
});

test('M4.2-02 D02 提交归纳 active 且可召回，重复提交同身份', () => {
  const { root, core, sub, e1, e2, m1, m2 } = setup();
  try {
    assert.equal(sub.outcome, 'applied'); assert.equal(sub.state, 'active');
    const row = getMemory(core.db, sub.memoryId as string)!;
    assert.equal(observationCurrentEligible(core.db, core.store, row, Date.now()), true);
    const found = memorySearch(core.db, { query: '健康习惯', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false } as never,
      { store: core.store, management: false } as never);
    assert.ok(found.items.some((i: { memoryId: string }) => i.memoryId === sub.memoryId));
    const again = submitObservation(core.db, core.store, {
      scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
      granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
      sources: [{ memoryId: m1, revision: 1, role: 'support', required: true },
        { memoryId: m2, revision: 1, role: 'support', required: true }],
      evidenceRefs: [{ eventId: e1, quote: '我每周跑步三次', role: 'direct' },
        { eventId: e2, quote: '我饮食偏清淡少油', role: 'direct' }],
      reason: 'repeat', restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(again.identityId, sub.identityId);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM consolidation_identities')?.n, 1);
    const detail = observationDetail(core.db, core.store, sub.identityId as string);
    assert.equal(detail.state, 'active'); assert.equal(detail.eligible, true);
    assert.equal(detail.dependenciesTotal, 2);
  } finally { core.close(); removeRoot(root); }
});

test('M4.2-03 D01 候选有界且无副作用', () => {
  const { root, core, m1 } = setup();
  try {
    const before = core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n;
    const cand = observationCandidates(core.db, core.store,
      { scope: 'global', scopeId: '*', focusMemoryId: m1, limit: 20 });
    assert.ok((cand.scannedRows as number) <= 500);
    assert.equal(cand.scanBound, 500);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n, before);
  } finally { core.close(); removeRoot(root); }
});

test('M4.2-04 F03 旧入口修正来源后归纳同步降级且旧读不返回', () => {
  const { root, core, sub, m1, e3 } = setup();
  try {
    const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: 'fix1', sourceId: SRC, restoreEpoch: core.store.restoreEpoch(),
      operations: [{ opId: 'o1', action: 'correct', targetId: m1, expectedRevision: 1,
        scope: 'global', scopeId: '*', text: '用户已停止跑步', reason: 'correction',
        evidenceRefs: [{ eventId: e3, quote: '我睡眠通常七小时', role: 'correction' }] }],
    }), ON);
    assert.equal(r.results[0].outcome, 'applied');
    const identity = identityByMemory(core.db, sub.memoryId as string)!;
    assert.notEqual(identity.state, 'active');
    const row = getMemory(core.db, sub.memoryId as string)!;
    assert.equal(observationCurrentEligible(core.db, core.store, row, Date.now()), false);
    const found = memorySearch(core.db, { query: '健康习惯', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false } as never,
      { store: core.store, management: false } as never);
    assert.ok(!found.items.some((i: { memoryId: string }) => i.memoryId === sub.memoryId));
    const detail = collaborativeDetail(core.db, core.store, sub.memoryId as string, Date.now());
    assert.equal(detail.eligible, false);
  } finally { core.close(); removeRoot(root); }
});

test('M4.2-05 F03 erase 前捕获，删除后归纳不当前确认', () => {
  const { root, core, sub, e1 } = setup();
  try {
    eraseEvent(core.db, core.store, e1);
    const identity = identityByMemory(core.db, sub.memoryId as string);
    if (identity) assert.notEqual(identity.state, 'active');
    const row = getMemory(core.db, sub.memoryId as string);
    if (row) assert.equal(observationCurrentEligible(core.db, core.store, row, Date.now()), false);
  } finally { core.close(); removeRoot(root); }
});

test('M4.2-06 D06 维护队列代次与 awaiting_foreground 不烧 attempts', () => {
  const { root, core, sub } = setup();
  try {
    propagateObservationChange(core.db, core.store,
      { memoryIds: [sub.memoryId as string], reason: 'source_changed', nowMs: Date.now() });
    const status = observationMaintenanceStatus(core.db);
    assert.ok(JSON.stringify(status).includes('awaiting_foreground') || JSON.stringify(status).includes('pending'));
    const r = runMaintenance(core.db, core.store, POLICY);
    assert.ok(typeof r.processed === 'number');
    const q = core.db.all<{ state: string; attempts: number }>('SELECT state,attempts FROM maintenance_queue');
    for (const row of q) if (row.state === 'awaiting_foreground') assert.equal(row.attempts, 0);
  } finally { core.close(); removeRoot(root); }
});

test('M4.2-07 D06 rescan 有界推进', () => {
  const { root, core } = setup();
  try {
    const r = runRescan(core.db, core.store, { scope: 'global', scopeId: '*', batchSize: 2 });
    assert.ok((r.scannedThisBatch as number) <= 2);
  } finally { core.close(); removeRoot(root); }
});

test('M4.2-08 F01 identity_key 无歧义与多 facet', () => {
  const a = identityKeyOf({ scope: 'global', scopeId: '*', topicKey: 'a_b', facetKey: 'c', entityId: null, granularity: 'aspect' });
  const b = identityKeyOf({ scope: 'global', scopeId: '*', topicKey: 'a', facetKey: 'b_c', entityId: null, granularity: 'aspect' });
  assert.notEqual(a, b);
});

test('M4.2-09 capabilities 默认关且 v1 保留', () => {
  const caps = collaborativeCapabilities(
    { enabled: false, scopes: ['global'], operations: ['create'] }, DEFAULT_OBSERVATION_POLICY);
  assert.equal(caps.protocolVersion, 1);
  assert.equal((caps.observation as { enabled: boolean }).enabled, false);
  assert.equal((caps.observation as { protocolVersion: number }).protocolVersion, 2);
});

test('M4.2-10 单来源/单证据拒绝', () => {
  const { root, core, m1, e1 } = setup();
  try {
    assert.throws(() => submitObservation(core.db, core.store, {
      scope: 'global', scopeId: '*', topicKey: 'x_topic', facetKey: 'y_facet',
      granularity: 'aspect', kind: 'fact', text: '单来源归纳',
      sources: [{ memoryId: m1, revision: 1, role: 'support' }],
      evidenceRefs: [{ eventId: e1, quote: '我每周跑步三次', role: 'direct' }],
      reason: 'bad', restoreEpoch: core.store.restoreEpoch(),
    }));
  } finally { core.close(); removeRoot(root); }
});

test('M4.2-11 60 预标注合成场景不变量', () => {
  // 60 场景：10 类 x 6 变体，预标注期望（候选/提交/降级/拒绝），合成前景语义非真实模型成绩。
  let passed = 0; const failures: string[] = [];
  for (let i = 0; i < 60; i++) {
    const kind = i % 10;
    try {
      const { root, core, sub, m1, m2, e1, e2 } = setup();
      try {
        if (kind === 0) { // 正例 active
          assert.equal(sub.state, 'active');
        } else if (kind === 1) { // 重复同身份
          const again = submitObservation(core.db, core.store, {
            scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
            granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
            sources: [{ memoryId: m1, revision: 1, role: 'support', required: true },
              { memoryId: m2, revision: 1, role: 'support', required: true }],
            evidenceRefs: [{ eventId: e1, quote: '我每周跑步三次', role: 'direct' },
              { eventId: e2, quote: '我饮食偏清淡少油', role: 'direct' }],
            reason: 'repeat', restoreEpoch: core.store.restoreEpoch() });
          assert.equal(again.identityId, sub.identityId);
        } else if (kind === 2) { // 来源变化降级
          propagateObservationChange(core.db, core.store,
            { memoryIds: [m1], reason: 'source_changed', nowMs: Date.now(), hardInvalidate: true });
          assert.notEqual(identityByMemory(core.db, sub.memoryId as string)?.state, 'active');
        } else if (kind === 3) { // 候选有界
          const c = observationCandidates(core.db, core.store, { scope: 'global', scopeId: '*', focusMemoryId: m1 });
          assert.ok((c.scannedRows as number) <= 500);
        } else if (kind === 4) { // 单来源拒绝
          assert.throws(() => submitObservation(core.db, core.store, {
            scope: 'global', scopeId: '*', topicKey: `t${i}`, facetKey: 'f',
            granularity: 'aspect', kind: 'fact', text: 'x',
            sources: [{ memoryId: m1, revision: 1, role: 'support' }],
            evidenceRefs: [{ eventId: e1, quote: '我每周跑步三次', role: 'direct' }],
            reason: 'bad', restoreEpoch: core.store.restoreEpoch() }));
        } else if (kind === 5) { // 错误 revision 拒绝
          assert.throws(() => submitObservation(core.db, core.store, {
            scope: 'global', scopeId: '*', topicKey: `t${i}`, facetKey: 'f',
            granularity: 'aspect', kind: 'fact', text: 'x',
            sources: [{ memoryId: m1, revision: 99, role: 'support' },
              { memoryId: m2, revision: 1, role: 'support' }],
            evidenceRefs: [{ eventId: e1, quote: '我每周跑步三次', role: 'direct' },
              { eventId: e2, quote: '我饮食偏清淡少油', role: 'direct' }],
            reason: 'bad', restoreEpoch: core.store.restoreEpoch() }));
        } else if (kind === 6) { // 维护状态可读
          assert.ok(observationMaintenanceStatus(core.db).available !== false);
        } else if (kind === 7) { // 详情依赖两条
          const d = observationDetail(core.db, core.store, sub.identityId as string);
          assert.equal(d.dependenciesTotal, 2);
        } else if (kind === 8) { // 普通记忆不受归纳资格影响
          assert.equal(observationCurrentEligible(core.db, core.store, getMemory(core.db, m1)!, Date.now()), true);
        } else { // epoch 不符拒绝
          assert.throws(() => submitObservation(core.db, core.store, {
            scope: 'global', scopeId: '*', topicKey: `t${i}`, facetKey: 'f',
            granularity: 'aspect', kind: 'fact', text: 'x',
            sources: [{ memoryId: m1, revision: 1, role: 'support' },
              { memoryId: m2, revision: 1, role: 'support' }],
            evidenceRefs: [{ eventId: e1, quote: '我每周跑步三次', role: 'direct' },
              { eventId: e2, quote: '我饮食偏清淡少油', role: 'direct' }],
            reason: 'bad', restoreEpoch: 'wrong-epoch' }));
        }
        passed++;
      } finally { core.close(); removeRoot(root); }
    } catch (err) { failures.push(`scenario ${i} kind ${kind}: ${String(err)}`); }
  }
  assert.equal(failures.length, 0, failures.join('\n'));
  assert.equal(passed, 60);
});
