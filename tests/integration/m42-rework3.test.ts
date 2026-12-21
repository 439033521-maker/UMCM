import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { selectMemories } from '../../src/core/retrieve';
import {
  submitObservation, observationCandidates, observationDetail, observationCurrentEligible,
  identityById, propagateObservationChange, runMaintenance, completeClaimedMaintenance,
} from '../../src/core/observation';

const SRC = 'rw3-src'; const CONV = 'c1';
const ON: CollaborativePolicy = { enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'] };
const POLICY = { enabled: true, recallEnabled: true, maintenanceBatchSize: 20 };
let seq = 0;
function seed(core: Core, items: { text: string; actor?: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV,
    items.map((x, i) => envelope(SRC, CONV,
      { eventKey: `k${seq++}-${i}`, text: x.text, actor: (x.actor ?? 'human') as never,
        occurredAtMs: 1000 + seq * 10000 + i * 1000 })))));
  return r.committed.map((c) => c.eventId as number);
}
function fact(core: Core, subject: string, text: string, refs: { eventId: number; quote: string }[]): string {
  const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `b${seq++}`, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(),
    operations: [{ opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: subject, text, reason: 'seed',
      evidenceRefs: refs.map((x) => ({ ...x, role: 'direct' })) }],
  }), ON);
  if (r.results[0].outcome === 'applied') return r.results[0].memoryId as string;
  // RB02 后自主 create 不再并列矛盾 active；矛盾来源夹具改经明确控制播种
  // （代表既存/用户确认状态），归纳治理断言不变。
  const explicit = applyMemoryUpdate(core.db, core.store, {
    action: 'create', sourceId: SRC, operationId: `exp${seq++}`, scope: 'global', scopeId: '*',
    kind: 'fact', subjectKey: subject, text, userAuthorized: true,
    restoreEpoch: core.store.restoreEpoch(),
    evidenceRefs: refs.map((x) => ({ ...x, role: 'direct' })),
  } as never, { owner: false });
  return explicit.memoryId as string;
}
function setup() {
  const root = tempRoot(); const core = openCore(root);
  const [e1, e2, e3] = seed(core, [{ text: '我每周跑步三次' }, { text: '我饮食偏清淡少油' }, { text: '我睡眠通常七小时' }]);
  const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', [{ eventId: e1, quote: '我每周跑步三次' }]);
  const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', [{ eventId: e2, quote: '我饮食偏清淡少油' }]);
  const m3 = fact(core, 'sleep_habit', '用户睡眠七小时', [{ eventId: e3, quote: '我睡眠通常七小时' }]);
  return { root, core, e1, e2, e3, m1, m2, m3 };
}
type S = ReturnType<typeof setup>;
function submit(core: Core, over: Record<string, unknown> = {}, nowMs?: number) {
  return submitObservation(core.db, core.store, {
    scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
    granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
    keywords: ['健康', '习惯'], sources: [], evidenceRefs: [], reason: 'rw3',
    restoreEpoch: core.store.restoreEpoch(), ...over,
  } as never, nowMs);
}
const sup = (memoryId: string, extra: Record<string, unknown> = {}) =>
  ({ memoryId, revision: 1, role: 'support', required: true, ...extra });
const ev = (eventId: number, quote: string) => ({ eventId, quote, role: 'direct' });
const src2 = (s: S) => [sup(s.m1), sup(s.m2)];
const ev2 = (s: S) => [ev(s.e1, '我每周跑步三次'), ev(s.e2, '我饮食偏清淡少油')];
const eligible = (s: S, memoryId: string, now = Date.now()) =>
  observationCurrentEligible(s.core.db, s.core.store, getMemory(s.core.db, memoryId)!, now);

test('T01 R21 new fp4 fingerprint repeated maintenance writes nothing', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const before = identityById(s.core.db, a.identityId as string)!;
    assert.match(before.verified_fingerprint as string, /^fp4:[0-9a-f]{64}$/);
    const r1 = runMaintenance(s.core.db, s.core.store, POLICY, Date.now() + 1000);
    const mid = identityById(s.core.db, a.identityId as string)!;
    const r2 = runMaintenance(s.core.db, s.core.store, POLICY, Date.now() + 2000);
    const after = identityById(s.core.db, a.identityId as string)!;
    assert.equal(r1.legacyScanned, 0); assert.equal(r2.legacyScanned, 0);
    assert.equal(mid.updated_ms, before.updated_ms);
    assert.equal(after.updated_ms, before.updated_ms);
    assert.equal(after.change_generation, before.change_generation);
    assert.equal(after.verified_fingerprint, before.verified_fingerprint);
    assert.equal(eligible(s, a.memoryId as string), true);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T02 legacy bare digest normalized once, unqualified not revived', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const fp = identityById(s.core.db, a.identityId as string)!.verified_fingerprint as string;
    // simulate Rework2 bare v3 digest
    s.core.db.run('UPDATE consolidation_identities SET verified_fingerprint=? WHERE id=?',
      fp.slice(4), a.identityId as string);
    const r1 = runMaintenance(s.core.db, s.core.store, POLICY, Date.now() + 1000);
    assert.equal(r1.legacyScanned, 1); assert.equal(r1.legacyWritten, 1);
    assert.equal(identityById(s.core.db, a.identityId as string)!.verified_fingerprint, fp);
    const r2 = runMaintenance(s.core.db, s.core.store, POLICY, Date.now() + 2000);
    assert.equal(r2.legacyScanned, 0);
    // unqualified: bare unknown digest + source made ineligible via expiry of target
    s.core.db.run("UPDATE consolidation_identities SET verified_fingerprint=? WHERE id=?",
      '0'.repeat(64), a.identityId as string);
    s.core.db.run('DELETE FROM maintenance_runs');
    const past = Date.now() - 1000;
    s.core.db.run('UPDATE memories SET valid_to_ms=? WHERE id=?', past, a.memoryId as string);
    const r3 = runMaintenance(s.core.db, s.core.store, POLICY, Date.now() + 3000);
    const idn = identityById(s.core.db, a.identityId as string)!;
    assert.notEqual(idn.state, 'active');
    assert.ok(['expired', 'support_insufficient', 'source_changed'].includes(idn.state_reason as string));
    assert.equal(eligible(s, a.memoryId as string), false);
    void r3;
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T03 R22 target expiry maintenance legal reason, no CHECK error', () => {
  const s = setup(); try {
    const validTo = Date.now() + 5000;
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s), validToMs: validTo });
    assert.equal(eligible(s, a.memoryId as string, validTo + 1000), false);
    const r = runMaintenance(s.core.db, s.core.store, POLICY, validTo + 1000);
    const idn = identityById(s.core.db, a.identityId as string)!;
    assert.equal(r.expiryProcessed, 1);
    assert.equal(idn.state, 'pending_verification');
    assert.equal(idn.state_reason, 'expired');
    const detail = observationDetail(s.core.db, s.core.store, a.identityId as string, validTo + 1000);
    assert.equal(detail.eligible, false);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T04 same batch expiry + lawful queue each handled', () => {
  const s = setup(); try {
    const validTo = Date.now() + 5000;
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s), validToMs: validTo });
    const b = submit(s.core, { topicKey: 'sleep', facetKey: 'habit', text: '用户睡眠与运动规律',
      sources: [sup(s.m1), sup(s.m3)],
      evidenceRefs: [ev(s.e1, '我每周跑步三次'), ev(s.e3, '我睡眠通常七小时')] });
    propagateObservationChange(s.core.db, s.core.store,
      { memoryIds: [s.m3], reason: 'source_changed', nowMs: Date.now() });
    const r = runMaintenance(s.core.db, s.core.store, POLICY, validTo + 1000);
    assert.equal(identityById(s.core.db, a.identityId as string)!.state_reason, 'expired');
    assert.notEqual(identityById(s.core.db, b.identityId as string)!.state, 'invalidated');
    assert.ok((s.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM maintenance_queue')?.n ?? 0) >= 1);
    assert.equal(r.itemFailed, 0);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T05/T06 facet and entity scoped candidates separate unbound potential', () => {
  const s = setup(); try {
    const cand = observationCandidates(s.core.db, s.core.store, {
      scope: 'global', scopeId: '*', focusMemoryId: s.m3, topicKey: 'health', facetKey: 'exercise',
      associations: [{ memoryId: s.m1, facetKey: 'exercise' }], limit: 20, nowMs: Date.now(),
    } as never);
    const main = (cand.candidates as { memoryId: string }[]).map((x) => x.memoryId);
    assert.ok(main.includes(s.m1)); assert.ok(!main.includes(s.m2));
    assert.ok((cand.potentialCandidates as { memoryId: string }[]).some((x) => x.memoryId === s.m2));
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T07/T10 determinable contradiction declared support rejected', () => {
  const s = setup(); try {
    const [e4, e5] = seed(s.core, [{ text: '饮食 偏好 爱辣' }, { text: '饮食 偏好 忌辣' }]);
    const m4 = fact(s.core, 'spicy_like', '饮食 偏好 爱辣', [{ eventId: e4, quote: '饮食 偏好 爱辣' }]);
    const m5 = fact(s.core, 'spicy_avoid', '饮食 偏好 忌辣', [{ eventId: e5, quote: '饮食 偏好 忌辣' }]);
    // R29 mapping completion: foreground structured claim proves the
    // same-claim opposition; Core does not infer it from polarity words.
    assert.throws(() => submit(s.core, { topicKey: 'diet', facetKey: 'spicy',
      text: '用户偏好辣',
      sources: [sup(m4, { claim: { objectKey: 'spicy', qualifierKey: null, stance: 'affirm' } }),
        sup(m5, { claim: { objectKey: 'spicy', qualifierKey: null, stance: 'negate' } })],
      evidenceRefs: [ev(e4, '饮食 偏好 爱辣'), ev(e5, '饮食 偏好 忌辣')] }), /对立/);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T08 trajectory historical source lawful, current source expiry still rejected', () => {
  const s = setup(); try {
    const now = Date.now();
    const [e4, e5] = seed(s.core, [{ text: '居住 北京' }, { text: '居住 上海' }]);
    const m4 = fact(s.core, 'residence_old', '居住 北京', [{ eventId: e4, quote: '居住 北京' }]);
    const m5 = fact(s.core, 'residence_now', '居住 上海', [{ eventId: e5, quote: '居住 上海' }]);
    s.core.db.run('UPDATE memories SET valid_from_ms=?,valid_to_ms=? WHERE id=?', now - 90000000, now - 1000, m4);
    assert.throws(() => submit(s.core, { topicKey: 'residence', facetKey: 'trajectory',
      text: '用户由北京迁居上海', sources: [sup(m4), sup(m5)],
      evidenceRefs: [ev(e4, '居住 北京'), ev(e5, '居住 上海')] }, now));
    const a = submit(s.core, { topicKey: 'residence', facetKey: 'trajectory',
      text: '用户由北京迁居上海', historyMode: 'trajectory',
      sources: [sup(m4, { historical: true }), sup(m5)],
      evidenceRefs: [ev(e4, '居住 北京'), ev(e5, '居住 上海')] }, now);
    assert.equal(a.state, 'active'); assert.equal(a.independentEvidence, 2);
    assert.equal(eligible(s, a.memoryId as string, now), true);
    const r = runMaintenance(s.core.db, s.core.store, POLICY, now + 1000);
    assert.equal(r.expiryProcessed, 0);
    assert.equal(identityById(s.core.db, a.identityId as string)!.state, 'active');
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T09 S14 assistant retelling is not independent support', () => {
  const s = setup(); try {
    const [e4, e5] = seed(s.core, [{ text: '我每天晨跑' },
      { text: '用户说他每天晨跑', actor: 'assistant' }]);
    const m4 = fact(s.core, 'morning_run', '用户每天晨跑', [{ eventId: e4, quote: '我每天晨跑' }]);
    let m5: string | null = null;
    try {
      m5 = fact(s.core, 'morning_run_retold', '用户每天晨跑（转述）',
        [{ eventId: e4, quote: '我每天晨跑' }, { eventId: e5, quote: '用户说他每天晨跑' }]);
    } catch { m5 = null; }
    if (m5 !== null) {
      assert.throws(() => submit(s.core, { topicKey: 'exercise', facetKey: 'morning',
        text: '用户有晨跑习惯', sources: [sup(m4), sup(m5)],
        evidenceRefs: [ev(e4, '我每天晨跑'), ev(e5, '用户说他每天晨跑')] }), /独立|支持|证据/);
    }
    // true second independent human statement works with m1
    const ok = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    assert.equal(ok.independentEvidence, 2);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T11 required aspects incomplete rejected, completed accepted', () => {
  const s = setup(); try {
    assert.throws(() => submit(s.core, { requiredAspects: ['exercise', 'diet'],
      sources: [sup(s.m1, { aspects: ['exercise'] }), sup(s.m3, { aspects: ['exercise'] })],
      evidenceRefs: [ev(s.e1, '我每周跑步三次'), ev(s.e3, '我睡眠通常七小时')] }), /方面/);
    const ok = submit(s.core, { requiredAspects: ['exercise', 'diet'],
      sources: [sup(s.m1, { aspects: ['exercise'] }), sup(s.m2, { aspects: ['diet'] })],
      evidenceRefs: ev2(s) });
    assert.equal(ok.state, 'active');
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T12 confirmed synonym reuses identity, unknown synonym reviews', () => {
  const s = setup(); try {
    const a = submit(s.core, { topicKey: 'exercise', facetKey: '晨间运动',
      text: '用户有晨间运动习惯', sources: src2(s), evidenceRefs: ev2(s) });
    const unknown = submit(s.core, { topicKey: 'exercise', facetKey: 'morning_exercise',
      text: '用户有晨间运动习惯', sources: src2(s), evidenceRefs: ev2(s) });
    assert.equal(unknown.outcome, 'review');
    const b = submit(s.core, { topicKey: 'exercise', facetKey: 'morning_exercise',
      confirmedSynonymFacetKey: '晨间运动', text: '用户有晨间运动习惯',
      sources: src2(s), evidenceRefs: ev2(s) });
    assert.equal(b.identityId, a.identityId);
    assert.equal(s.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM consolidation_identities')?.n, 1);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T13 S49 stale claim token has no business effect, lawful reclaim completes', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    propagateObservationChange(s.core.db, s.core.store,
      { memoryIds: [s.m1], reason: 'source_changed', nowMs: Date.now() });
    s.core.db.run(`UPDATE maintenance_queue SET state='running',claimed_by='old',
      claim_token='old-token',lease_until_ms=? WHERE identity_id=?`, Date.now() - 1000, a.identityId as string);
    const q = s.core.db.get<{ id: string; identity_id: string; kind: string;
      target_generation: number; attempts: number }>(
      'SELECT id,identity_id,kind,target_generation,attempts FROM maintenance_queue WHERE identity_id=?', a.identityId as string)!;
    const gen = identityById(s.core.db, a.identityId as string)!.change_generation;
    const outcome = completeClaimedMaintenance(s.core.db, s.core.store, q, 'old-token', Date.now());
    assert.equal(outcome, 'stale_claim_no_effect');
    assert.equal(identityById(s.core.db, a.identityId as string)!.change_generation, gen);
    assert.equal(eligible(s, a.memoryId as string), false);
    runMaintenance(s.core.db, s.core.store, POLICY, Date.now());
    assert.equal(identityById(s.core.db, a.identityId as string)!.state, 'active');
    assert.equal(eligible(s, a.memoryId as string), true);
  } finally { s.core.close(); removeRoot(s.root); }
});

test('T14/T15 S61 unrelated auto recall excludes consolidation, related includes', () => {
  const s = setup(); try {
    const a = submit(s.core, { sources: src2(s), evidenceRefs: ev2(s) });
    const sel = selectMemories(s.core.db, { store: s.core.store,
      userText: '用户喜欢什么颜色的汽车', conversationKey: 'x', visibleMemoryIds: [],
      nowMs: Date.now(), observationRecallEnabled: true } as never);
    assert.ok(!sel.some((x) => x.row.id === a.memoryId));
    const rel = selectMemories(s.core.db, { store: s.core.store,
      userText: '健康习惯怎么样', conversationKey: 'x', visibleMemoryIds: [],
      nowMs: Date.now(), observationRecallEnabled: true } as never);
    assert.ok(rel.some((x) => x.row.id === a.memoryId));
    assert.equal(identityById(s.core.db, a.identityId as string)!.state, 'active');
  } finally { s.core.close(); removeRoot(s.root); }
});
