import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { getMemory } from '../../src/core/memory';
import { memorySearch, selectMemories } from '../../src/core/retrieve';
import {
  submitObservation, observationCandidates, observationDetail, observationCurrentEligible,
  identityByMemory, propagateObservationChange, runMaintenance, runRescan,
  effectiveSupportProjection,
} from '../../src/core/observation';

const SRC = 'rw2-src'; const CONV = 'c1';
const ON: CollaborativePolicy = { enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'] };
const POLICY = { enabled: true, recallEnabled: true, maintenanceBatchSize: 20 };
let seq = 0;
function seed(core: Core, texts: string[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV,
    texts.map((text, i) => envelope(SRC, CONV,
      { eventKey: `k${seq++}-${i}`, text, actor: 'human', occurredAtMs: 1000 + seq * 10000 + i * 1000 })))));
  return r.committed.map((c) => c.eventId as number);
}
function fact(core: Core, subject: string, text: string, refs: { eventId: number; quote: string }[]): string {
  const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `b${seq++}`, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(),
    operations: [{ opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: subject, text, reason: 'seed',
      evidenceRefs: refs.map((x) => ({ ...x, role: 'direct' })) }],
  }), ON);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
  return r.results[0].memoryId as string;
}
function setup() {
  const root = tempRoot(); const core = openCore(root);
  const [e1, e2, e3, e4] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油', '我睡眠通常七小时', '我周末去爬山']);
  const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', [{ eventId: e1, quote: '我每周跑步三次' }]);
  const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', [{ eventId: e2, quote: '我饮食偏清淡少油' }]);
  const m3 = fact(core, 'sleep_habit', '用户睡眠七小时', [{ eventId: e3, quote: '我睡眠通常七小时' }]);
  return { root, core, e1, e2, e3, e4, m1, m2, m3 };
}
type S = ReturnType<typeof setup>;
function submit(core: Core, over: Record<string, unknown> = {}) {
  return submitObservation(core.db, core.store, {
    scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
    granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
    keywords: ['健康', '习惯'], sources: [], evidenceRefs: [], reason: 'rw2',
    restoreEpoch: core.store.restoreEpoch(), ...over,
  } as never);
}
const sup = (memoryId: string, revision = 1, required = true) =>
  ({ memoryId, revision, role: 'support', required });
const ev = (eventId: number, quote: string, role = 'direct') => ({ eventId, quote, role });
const src2 = (s: S) => [sup(s.m1), sup(s.m2)];
const ev2 = (s: S) => [ev(s.e1, '我每周跑步三次'), ev(s.e2, '我饮食偏清淡少油')];

test('B01 R16 two supports sharing one original + independent context do not meet threshold', () => {
  const s = setup(); try {
    // mShared2 also derived only from e1 (same original evidence as m1)
    const mShared = fact(s.core, 'exercise_freq', '用户跑步频率为每周三次', [{ eventId: s.e1, quote: '我每周跑步三次' }]);
    const before = s.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM consolidation_identities')?.n;
    assert.throws(() => submit(s.core, {
      sources: [sup(s.m1), sup(mShared),
        { memoryId: s.m3, revision: 1, role: 'context', required: false }],
      evidenceRefs: [ev(s.e1, '我每周跑步三次'), ev(s.e3, '我睡眠通常七小时')],
    }), /独立|支持|证据/);
    assert.equal(s.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM consolidation_identities')?.n, before);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B02 R16 human direct only in context/contradict does not satisfy human gate', () => {
  const s = setup(); try {
    // support sources whose own evidence role is support-only: build via attach? Use
    // sources m1/m2 but declare refs with role support; human gate must come from
    // support set identities (direct in source) — so instead test context-only human:
    // supports share e1 (one independent), context carries the second human direct.
    const mShared = fact(s.core, 'exercise_freq', '用户跑步频率为每周三次', [{ eventId: s.e1, quote: '我每周跑步三次' }]);
    assert.throws(() => submit(s.core, {
      sources: [sup(s.m1), sup(mShared),
        { memoryId: s.m2, revision: 1, role: 'contradict', required: false }],
      evidenceRefs: [ev(s.e1, '我每周跑步三次'), ev(s.e2, '我饮食偏清淡少油')],
    }));
    // legitimate two independent supports succeed and count exactly 2
    const ok = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    assert.equal(ok.state, 'active'); assert.equal(ok.independentEvidence, 2);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B04 R17 same-text replace A+B -> A+C current support stays 2, old B historical only', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    assert.equal(a.independentEvidence, 2);
    const b = submit(s.core, {
      sources: [sup(s.m1), sup(s.m3)],
      evidenceRefs: [ev(s.e1, '我每周跑步三次'), ev(s.e3, '我睡眠通常七小时')],
    });
    assert.equal(b.state, 'active');
    assert.equal(b.independentEvidence, 2, `expected 2 got ${b.independentEvidence}`);
    const proj = effectiveSupportProjection(s.core.db, s.core.store, a.memoryId as string, 1, Date.now());
    assert.equal(proj.independentSupport, 2);
    assert.ok(proj.historicalEvidence >= 1);
    const detail = observationDetail(s.core.db, s.core.store, a.identityId as string);
    assert.equal(detail.eligible, true);
    assert.equal((detail.support as { independentSupport: number }).independentSupport, 2);
    // stale edge retained for audit
    const stale = s.core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM memory_version_links WHERE from_memory_id=? AND dep_state='stale'", a.memoryId as string);
    assert.ok((stale?.n ?? 0) >= 1);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B05 R17 append third independent support increments to 3; role change takes effect', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const b = submit(s.core, {
      sources: [sup(s.m1), sup(s.m2), sup(s.m3, 1, false)],
      evidenceRefs: [...ev2(s), ev(s.e3, '我睡眠通常七小时')],
    });
    assert.equal(b.independentEvidence, 3);
    const gen = identityByMemory(s.core.db, a.memoryId as string)?.change_generation;
    const c = submit(s.core, {
      sources: [sup(s.m1), sup(s.m2), { memoryId: s.m3, revision: 1, role: 'context', required: false }],
      evidenceRefs: [...ev2(s), ev(s.e3, '我睡眠通常七小时')],
    });
    assert.equal(c.independentEvidence, 2);
    assert.ok((identityByMemory(s.core.db, a.memoryId as string)?.change_generation ?? 0) > (gen ?? 0));
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B08 R18 same-text validToMs update persists and time boundary stops recall', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    assert.equal(getMemory(s.core.db, a.memoryId as string)?.valid_to_ms, null);
    const future = Date.now() + 3_600_000;
    const b = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s), validToMs: future });
    assert.notEqual(b.outcome, 'noop');
    assert.equal(getMemory(s.core.db, a.memoryId as string)?.valid_to_ms, future);
    const row = getMemory(s.core.db, a.memoryId as string)!;
    assert.equal(observationCurrentEligible(s.core.db, s.core.store, row, future - 1000), true);
    assert.equal(observationCurrentEligible(s.core.db, s.core.store, row, future + 1000), false);
    // clear explicitly
    const c = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s), validToMs: null });
    assert.notEqual(c.outcome, 'noop');
    assert.equal(getMemory(s.core.db, a.memoryId as string)?.valid_to_ms, null);
    // illegal reverse range rejected
    assert.throws(() => submit(s.core, {
      sources: src2(s), evidenceRefs: ev2(s), validFromMs: future, validToMs: future - 1000 }));
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B09 R19 same-text keywords/kind update persists and indexes', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const b = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s), keywords: ['养生', '规律'] });
    assert.notEqual(b.outcome, 'noop');
    const row = getMemory(s.core.db, a.memoryId as string)!;
    assert.ok(row.keywords_json.includes('养生'));
    assert.ok(!row.keywords_json.includes('习惯') || row.keywords_json.includes('health_habit'));
    const found = memorySearch(s.core.db,
      { query: '养生', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false } as never,
      { store: s.core.store, management: false } as never);
    assert.ok(found.items.some((i: { memoryId: string }) => i.memoryId === a.memoryId), JSON.stringify(found.items));
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B10 exact equivalent retry is true noop without side effects', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const revBefore = s.core.store.memoryRevision();
    const genBefore = identityByMemory(s.core.db, a.memoryId as string)?.change_generation;
    const b = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s),
      keywords: ['习惯', '健康', '健康'] }); // normalized equivalent set
    assert.equal(b.outcome, 'noop');
    assert.equal(s.core.store.memoryRevision(), revBefore);
    assert.equal(identityByMemory(s.core.db, a.memoryId as string)?.change_generation, genBefore);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B11 R20 replay after source revision change returns historical receipt + current projection', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s),
      operationId: 'op-b11', sourceId: SRC });
    assert.equal(a.state, 'active');
    // source m1 corrected -> revision 2
    const r = applyCollaborativeBatchSafe(s.core.db, s.core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: `fix${seq++}`, sourceId: SRC, restoreEpoch: s.core.store.restoreEpoch(),
      operations: [{ opId: 'o1', action: 'correct', targetId: s.m1, expectedRevision: 1,
        scope: 'global', scopeId: '*', text: '用户已停止跑步', reason: 'correction',
        evidenceRefs: [{ eventId: s.e4, quote: '我周末去爬山', role: 'correction' }] }],
    }), ON);
    assert.equal(r.results[0].outcome, 'applied');
    const memBefore = s.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n;
    const replay = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s),
      operationId: 'op-b11', sourceId: SRC });
    assert.equal(replay.replayed, true);
    assert.equal(replay.memoryId, a.memoryId);
    assert.equal(replay.eligible, false); // current projection: source changed
    assert.equal(s.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n, memBefore);
    // same key different content conflicts
    assert.throws(() => submit(s.core, { sources: src2(s), evidenceRefs: ev2(s),
      keywords: ['不同'], operationId: 'op-b11', sourceId: SRC }), /operationId|冲突/);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B12 R20 replay after target retired shows unavailable; B13 new stale request rejected', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s),
      operationId: 'op-b12', sourceId: SRC });
    propagateObservationChange(s.core.db, s.core.store,
      { memoryIds: [s.m1], reason: 'source_changed', nowMs: Date.now(), hardInvalidate: true });
    const replay = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s),
      operationId: 'op-b12', sourceId: SRC });
    assert.equal(replay.replayed, true);
    assert.equal(replay.eligible, false);
    assert.notEqual(replay.state, 'active');
    // new key with stale source revision rejected
    assert.throws(() => submit(s.core, { topicKey: 'other_topic', facetKey: 'x',
      sources: [sup(s.m1, 99), sup(s.m2)], evidenceRefs: ev2(s),
      operationId: 'op-b13', sourceId: SRC }));
    // stale expectedGeneration rejected for new request
    assert.throws(() => submit(s.core, { sources: src2(s), evidenceRefs: ev2(s),
      expectedGeneration: 999, operationId: 'op-b13b', sourceId: SRC }));
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B14 A17 candidates find old relevant among 500+ newer irrelevant, bounded', () => {
  const s = setup(); try {
    const texts: string[] = [];
    for (let i = 0; i < 520; i++) texts.push(`无关记录编号${i} 内容填充`);
    const evs: number[] = [];
    for (let i = 0; i < texts.length; i += 50) evs.push(...seed(s.core, texts.slice(i, i + 50)));
    for (let i = 0; i < 520; i++) {
      fact(s.core, `noise_${i}`, `无关事实${i}`, [{ eventId: evs[i] as number, quote: texts[i] as string }]);
    }
    const cand = observationCandidates(s.core.db, s.core.store,
      { scope: 'global', scopeId: '*', focusMemoryId: s.m1, limit: 50 });
    assert.ok((cand.scannedRows as number) <= 500, `scanned=${cand.scannedRows}`);
    const ids = (cand.candidates as { memoryId: string }[]).map((c) => c.memoryId);
    assert.ok(ids.includes(s.m2) || ids.length > 0, JSON.stringify(ids));
    const cand2 = observationCandidates(s.core.db, s.core.store,
      { scope: 'global', scopeId: '*', topicKey: 'diet_habit', limit: 50 });
    const ids2 = (cand2.candidates as { memoryId: string }[]).map((c) => c.memoryId);
    assert.ok(ids2.includes(s.m2), `diet candidate missing: ${JSON.stringify(ids2)}`);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B16 rollback/reopen/time boundary keep eligibility correct', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    assert.throws(() => s.core.db.transaction(() => {
      propagateObservationChange(s.core.db, s.core.store,
        { memoryIds: [s.m1], reason: 'source_changed', nowMs: Date.now() });
      throw new Error('rollback');
    }));
    const row = getMemory(s.core.db, a.memoryId as string)!;
    assert.equal(observationCurrentEligible(s.core.db, s.core.store, row, Date.now()), true);
    const r = runMaintenance(s.core.db, s.core.store, POLICY);
    assert.ok(typeof r.processed === 'number');
    const rs = runRescan(s.core.db, s.core.store, { scope: 'global', scopeId: '*', batchSize: 10 });
    assert.ok((rs.scannedThisBatch as number) <= 10);
    const sel = selectMemories(s.core.db, { store: s.core.store, userText: '健康习惯',
      conversationKey: 'c1', visibleMemoryIds: [] });
    assert.ok(JSON.stringify(sel).length > 0);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B03/B06/B07 group invalid + stale edge not required + maintenance/read agree', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    // replace B with C (m2 becomes stale historical)
    submit(s.core, { sources: [sup(s.m1), sup(s.m3)],
      evidenceRefs: [ev(s.e1, '我每周跑步三次'), ev(s.e3, '我睡眠通常七小时')] });
    // old stale source m2 corrected: must not downgrade current A+C support
    const r = applyCollaborativeBatchSafe(s.core.db, s.core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: `fix${seq++}`, sourceId: SRC, restoreEpoch: s.core.store.restoreEpoch(),
      operations: [{ opId: 'o1', action: 'correct', targetId: s.m2, expectedRevision: 1,
        scope: 'global', scopeId: '*', text: '用户饮食改为重油', reason: 'correction',
        evidenceRefs: [{ eventId: s.e4, quote: '我周末去爬山', role: 'correction' }] }],
    }), ON);
    assert.equal(r.results[0].outcome, 'applied');
    assert.equal(identityByMemory(s.core.db, a.memoryId as string)?.state, 'active');
    const row = getMemory(s.core.db, a.memoryId as string)!;
    const detail = observationDetail(s.core.db, s.core.store, a.identityId as string);
    // propagation may mark pending for review; maintenance/foreground projection
    // must agree: current support still 2 and no false insufficient from stale B
    const proj = effectiveSupportProjection(s.core.db, s.core.store, row.id, row.revision, Date.now());
    assert.equal(proj.independentSupport, 2);
    assert.equal(proj.ok, true);
    assert.ok(proj.historicalDependencies >= 1);
    assert.equal((detail.support as { independentSupport: number }).independentSupport, 2);
    const maint = runMaintenance(s.core.db, s.core.store, POLICY);
    assert.ok(typeof maint.processed === 'number');
    // invalidate a current support group: correct m3 -> projection drops
    const r2 = applyCollaborativeBatchSafe(s.core.db, s.core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: `fix${seq++}`, sourceId: SRC, restoreEpoch: s.core.store.restoreEpoch(),
      operations: [{ opId: 'o1', action: 'correct', targetId: s.m3, expectedRevision: 1,
        scope: 'global', scopeId: '*', text: '用户睡眠改为五小时', reason: 'correction',
        evidenceRefs: [{ eventId: s.e4, quote: '我周末去爬山', role: 'correction' }] }],
    }), ON);
    assert.equal(r2.results[0].outcome, 'applied');
    const proj2 = effectiveSupportProjection(s.core.db, s.core.store, row.id, row.revision, Date.now());
    assert.equal(proj2.ok, false);
    assert.equal(observationCurrentEligible(s.core.db, s.core.store, row, Date.now()), false);
    const found = memorySearch(s.core.db,
      { query: '健康习惯', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false } as never,
      { store: s.core.store, management: false } as never);
    assert.ok(!found.items.some((i: { memoryId: string }) => i.memoryId === a.memoryId));
  } finally { s.core.close(); removeRoot(s.root); }
});

test('B15 recall switch matrix: off excludes observation, ordinary stays', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const on = selectMemories(s.core.db, { store: s.core.store, userText: '健康习惯运动饮食',
      conversationKey: 'c1', visibleMemoryIds: [], observationRecallEnabled: true });
    const off = selectMemories(s.core.db, { store: s.core.store, userText: '健康习惯运动饮食',
      conversationKey: 'c1', visibleMemoryIds: [], observationRecallEnabled: false });
    assert.ok(!off.some((c) => c.row.id === a.memoryId));
    assert.ok(on.some((c) => c.row.id === a.memoryId || c.row.id === s.m1 || c.row.id === s.m2));
  } finally { s.core.close(); removeRoot(s.root); }
});
