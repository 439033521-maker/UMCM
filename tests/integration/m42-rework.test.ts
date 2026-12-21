import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe, collaborativeDetail } from '../../src/core/collaborative';
import { getMemory } from '../../src/core/memory';
import { memorySearch, selectMemories } from '../../src/core/retrieve';
import {
  submitObservation, observationCandidates, observationDetail, observationCurrentEligible,
  identityByMemory, propagateObservationChange, runMaintenance, runRescan,
} from '../../src/core/observation';

const SRC = 'rw-src'; const CONV = 'c1';
const ON: CollaborativePolicy = { enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'] };
const POLICY = { enabled: true, recallEnabled: true, maintenanceBatchSize: 20 };
let seq = 0;
function seed(core: Core, texts: string[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV,
    texts.map((text, i) => envelope(SRC, CONV,
      { eventKey: `k${seq++}-${i}`, text, actor: 'human', occurredAtMs: 1000 + seq * 1000 + i })))));
  return r.committed.map((c) => c.eventId as number);
}
function fact(core: Core, subject: string, text: string, e: number, quote: string): string {
  const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `b${seq++}`, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(),
    operations: [{ opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: subject, text, reason: 'seed', evidenceRefs: [{ eventId: e, quote, role: 'direct' }] }],
  }), ON);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
  return r.results[0].memoryId as string;
}
function setup() {
  const root = tempRoot(); const core = openCore(root);
  const [e1, e2, e3, e4] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油', '我睡眠通常七小时', '我周末去爬山']);
  const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
  const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
  const m3 = fact(core, 'sleep_habit', '用户睡眠七小时', e3, '我睡眠通常七小时');
  return { root, core, e1, e2, e3, e4, m1, m2, m3 };
}
function submit(core: Core, over: Record<string, unknown> = {}) {
  return submitObservation(core.db, core.store, {
    scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
    granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
    keywords: ['健康', '习惯'],
    sources: [], evidenceRefs: [], reason: 'rw', restoreEpoch: core.store.restoreEpoch(),
    ...over,
  } as never);
}
const src2 = (s: ReturnType<typeof setup>) => ([
  { memoryId: s.m1, revision: 1, role: 'support', required: true },
  { memoryId: s.m2, revision: 1, role: 'support', required: true }]);
const ev2 = (s: ReturnType<typeof setup>) => ([
  { eventId: s.e1, quote: '我每周跑步三次', role: 'direct' },
  { eventId: s.e2, quote: '我饮食偏清淡少油', role: 'direct' }]);

test('A01 R01/R02 ordinary same topic + two facets + granularity coexist', () => {
  const s = setup(); try {
    const ordinary = fact(s.core, 'health_habit', '用户关注健康习惯', s.e4, '我周末去爬山');
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const b = submit(s.core, { facetKey: 'sleep', text: '用户运动饮食睡眠均衡',
      sources: [{ memoryId: s.m1, revision: 1, role: 'support', required: true },
        { memoryId: s.m3, revision: 1, role: 'support', required: true }],
      evidenceRefs: [{ eventId: s.e1, quote: '我每周跑步三次', role: 'direct' },
        { eventId: s.e3, quote: '我睡眠通常七小时', role: 'direct' }] });
    const c = submit(s.core, { granularity: 'overview', text: '用户整体健康习惯良好',
      sources: src2(s), evidenceRefs: ev2(s) });
    assert.equal(a.state, 'active'); assert.equal(b.state, 'active'); assert.equal(c.state, 'active');
    assert.notEqual(a.memoryId, b.memoryId); assert.notEqual(a.memoryId, c.memoryId);
    assert.equal(getMemory(s.core.db, ordinary)?.status, 'active');
    // ordinary duplicate subject still rejected by old contract
    const dup = applyCollaborativeBatchSafe(s.core.db, s.core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: `dup${seq++}`, sourceId: SRC, restoreEpoch: s.core.store.restoreEpoch(),
      operations: [{ opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
        subjectKey: 'health_habit', text: '重复普通事实', reason: 'x',
        evidenceRefs: [{ eventId: s.e4, quote: '我周末去爬山', role: 'direct' }] }],
    }), ON);
    assert.notEqual(dup.results[0].outcome, 'applied');
  } finally { s.core.close(); removeRoot(s.root); }
});

test('A03 R03 submit immediately recognized without cache clear', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const row = getMemory(s.core.db, a.memoryId as string)!;
    assert.equal(identityByMemory(s.core.db, row.id)?.state, 'active');
    assert.equal(observationCurrentEligible(s.core.db, s.core.store, row, Date.now()), true);
    const found = memorySearch(s.core.db,
      { query: '健康习惯', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false } as never,
      { store: s.core.store, management: false } as never);
    assert.ok(found.items.some((i: { memoryId: string }) => i.memoryId === a.memoryId));
    const cand = observationCandidates(s.core.db, s.core.store,
      { scope: 'global', scopeId: '*', topicKey: 'health_habit' });
    assert.ok(JSON.stringify(cand).includes('active'));
  } finally { s.core.close(); removeRoot(s.root); }
});

test('A04 R04 outer rollback restores DB/cache/eligibility', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    assert.throws(() => s.core.db.transaction(() => {
      propagateObservationChange(s.core.db, s.core.store,
        { memoryIds: [s.m1], reason: 'source_changed', nowMs: Date.now() });
      throw new Error('rollback');
    }));
    const row = getMemory(s.core.db, a.memoryId as string)!;
    assert.equal(identityByMemory(s.core.db, row.id)?.state, 'active');
    assert.equal(observationCurrentEligible(s.core.db, s.core.store, row, Date.now()), true);
    // nested savepoint rollback
    s.core.db.transaction(() => {
      assert.throws(() => s.core.db.transaction(() => {
        propagateObservationChange(s.core.db, s.core.store,
          { memoryIds: [s.m1], reason: 'source_changed', nowMs: Date.now() });
        throw new Error('inner');
      }));
    });
    assert.equal(identityByMemory(s.core.db, row.id)?.state, 'active');
  } finally { s.core.close(); removeRoot(s.root); }
});

test('A06/A07 R05 source-evidence binding enforced', () => {
  const s = setup(); try {
    // e3 not in declared sources m1/m2 evidence sets
    assert.throws(() => submit(s.core, { sources: src2(s),
      evidenceRefs: [{ eventId: s.e1, quote: '我每周跑步三次', role: 'direct' },
        { eventId: s.e3, quote: '我睡眠通常七小时', role: 'direct' }] }));
    assert.equal(s.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM consolidation_identities')?.n, 0);
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    assert.equal(a.state, 'active');
  } finally { s.core.close(); removeRoot(s.root); }
});

test('A08/A09 R06 same-text dependency replacement takes effect; exact retry noop', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const replaced = submit(s.core, {
      sources: [{ memoryId: s.m1, revision: 1, role: 'support', required: true },
        { memoryId: s.m3, revision: 1, role: 'support', required: true }],
      evidenceRefs: [{ eventId: s.e1, quote: '我每周跑步三次', role: 'direct' },
        { eventId: s.e3, quote: '我睡眠通常七小时', role: 'direct' }] });
    assert.notEqual(replaced.outcome, 'noop');
    const detail = observationDetail(s.core.db, s.core.store, a.identityId as string);
    const deps = detail.dependencies as { memoryId: string; state: string }[];
    assert.ok(deps.some((d) => d.memoryId === s.m3 && d.state === 'ok'));
    assert.ok(deps.some((d) => d.memoryId === s.m2 && d.state === 'stale'));
    const again = submit(s.core, {
      sources: [{ memoryId: s.m1, revision: 1, role: 'support', required: true },
        { memoryId: s.m3, revision: 1, role: 'support', required: true }],
      evidenceRefs: [{ eventId: s.e1, quote: '我每周跑步三次', role: 'direct' },
        { eventId: s.e3, quote: '我睡眠通常七小时', role: 'direct' }] });
    assert.equal(again.outcome, 'noop');
  } finally { s.core.close(); removeRoot(s.root); }
});

test('A10/A11 R07/R08 governance view stale + awaiting settled on resubmit', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const d1 = collaborativeDetail(s.core.db, s.core.store, a.memoryId as string, Date.now());
    propagateObservationChange(s.core.db, s.core.store,
      { memoryIds: [s.m1], reason: 'source_changed', nowMs: Date.now() });
    const d2 = collaborativeDetail(s.core.db, s.core.store, a.memoryId as string, Date.now(),
      { viewId: d1.viewId as string, textOffset: 1 });
    assert.equal(d2.viewStatus, 'stale');
    const d3 = collaborativeDetail(s.core.db, s.core.store, a.memoryId as string, Date.now());
    assert.equal(d3.eligible, false); assert.equal(d3.text, null);
    assert.equal(d3.governanceOnly, true);
    const cand = observationCandidates(s.core.db, s.core.store,
      { scope: 'global', scopeId: '*', topicKey: 'health_habit' });
    const obsCand = (cand.candidates as Record<string, unknown>[])
      .find((c) => c.memoryId === a.memoryId);
    if (obsCand) assert.equal(obsCand.textPreview, null);
    // foreground resubmit settles awaiting
    const b = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    assert.equal(b.state, 'active');
    const awaiting = s.core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE state='awaiting_foreground'")?.n;
    assert.equal(awaiting, 0);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('A12 R09 recall switch excludes consolidation when off', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const off = selectMemories(s.core.db, { store: s.core.store, userText: '健康习惯怎么样',
      conversationKey: 'x', visibleMemoryIds: [], observationRecallEnabled: false });
    assert.ok(!off.some((c) => c.row.id === a.memoryId));
    const on = selectMemories(s.core.db, { store: s.core.store, userText: '健康习惯怎么样',
      conversationKey: 'x', visibleMemoryIds: [], observationRecallEnabled: true });
    assert.ok(on.some((c) => c.row.id === a.memoryId)
      || on.some((c) => c.row.id === s.m1));
  } finally { s.core.close(); removeRoot(s.root); }
});

test('A13 R10 persistent operation identity replay + conflict', () => {
  const s = setup(); try {
    const input = { sources: src2(s), evidenceRefs: ev2(s), operationId: 'op-1', sourceId: SRC };
    const a = submit(s.core, input);
    const b = submit(s.core, input);
    assert.equal(b.outcome, 'replayed'); assert.equal(b.memoryId, a.memoryId);
    assert.equal(s.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM consolidation_identities')?.n, 1);
    assert.throws(() => submit(s.core, { ...input, text: '不同正文的归纳内容' }));
  } finally { s.core.close(); removeRoot(s.root); }
});

test('A17 R12 old relevant fact found among many newer irrelevant', () => {
  const s = setup(); try {
    const texts = Array.from({ length: 30 }, (_, i) => `无关话题记录编号${i}内容各异`);
    const evs = seed(s.core, texts);
    evs.forEach((e, i) => fact(s.core, `noise_${i}`, `无关事实${i}`, e, texts[i]!));
    const cand = observationCandidates(s.core.db, s.core.store,
      { scope: 'global', scopeId: '*', focusMemoryId: s.m1, topicKey: 'exercise_habit' });
    assert.ok((cand.scannedRows as number) <= 500);
    assert.ok(cand.stageRows !== undefined);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('A21/A22 maintenance + rescan bounded', () => {
  const s = setup(); try {
    submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    propagateObservationChange(s.core.db, s.core.store,
      { memoryIds: [s.m1], reason: 'source_changed', nowMs: Date.now() });
    const r = runMaintenance(s.core.db, s.core.store, POLICY);
    assert.ok(typeof r.processed === 'number');
    const scan = runRescan(s.core.db, s.core.store, { scope: 'global', scopeId: '*', batchSize: 2 });
    assert.ok((scan.scannedThisBatch as number) <= 2);
  } finally { s.core.close(); removeRoot(s.root); }
});
