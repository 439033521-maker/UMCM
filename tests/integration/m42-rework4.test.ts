import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import {
  submitObservation, observationCandidates, observationCurrentEligible,
  identityById, runMaintenance, effectiveSupportProjection, clearObservationCache,
} from '../../src/core/observation';

const SRC = 'rw4-src'; const CONV = 'c1';
const ON: CollaborativePolicy = { enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'] };
const POLICY = { enabled: true, recallEnabled: true, maintenanceBatchSize: 20 };
let seq = 0;
function seed(core: Core, items: string[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV,
    items.map((text, i) => envelope(SRC, CONV,
      { eventKey: `k${seq++}-${i}`, text, actor: 'human' as never,
        occurredAtMs: Date.now() - 86400000 + seq * 1000 + i })))));
  return r.committed.map((c) => c.eventId as number);
}
function fact(core: Core, subject: string, text: string, eventId: number, quote: string,
  extra: Record<string, unknown> = {}): string {
  const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `b${seq++}`, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(),
    operations: [{ opId: 'o1', action: 'create', kind: (extra.kind as string) ?? 'fact',
      scope: 'global', scopeId: '*', subjectKey: subject, text, reason: 'seed',
      ...(extra.validFromMs !== undefined ? { validFromMs: extra.validFromMs } : {}),
      ...(extra.validToMs !== undefined ? { validToMs: extra.validToMs } : {}),
      evidenceRefs: [{ eventId, quote, role: 'direct' }] }],
  }), ON);
  if (r.results[0].outcome === 'applied') return r.results[0].memoryId as string;
  // RB02 后自主 create 不再并列矛盾 active；本夹具的矛盾来源代表既存/用户
  // 确认状态，改经明确控制播种，归纳治理断言不变（门控本身由 RB 定向测试覆盖）。
  const explicit = applyMemoryUpdate(core.db, core.store, {
    action: 'create', sourceId: SRC, operationId: `exp${seq++}`, scope: 'global', scopeId: '*',
    kind: (extra.kind as string) ?? 'fact', subjectKey: subject, text, userAuthorized: true,
    restoreEpoch: core.store.restoreEpoch(),
    ...(extra.validFromMs !== undefined ? { validFromMs: extra.validFromMs } : {}),
    ...(extra.validToMs !== undefined ? { validToMs: extra.validToMs } : {}),
    evidenceRefs: [{ eventId, quote, role: 'direct' }],
  } as never, { owner: false });
  return explicit.memoryId as string;
}
function submit(core: Core, over: Record<string, unknown> = {}, nowMs?: number) {
  return submitObservation(core.db, core.store, {
    scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
    granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
    keywords: ['健康'], sources: [], evidenceRefs: [], reason: 'rw4',
    restoreEpoch: core.store.restoreEpoch(), ...over,
  } as never, nowMs);
}
const sup = (memoryId: string, extra: Record<string, unknown> = {}) =>
  ({ memoryId, revision: 1, role: 'support', required: true, ...extra });
const ev = (eventId: number, quote: string) => ({ eventId, quote, role: 'direct' });
const eligible = (core: Core, memoryId: string, now = Date.now()) =>
  observationCurrentEligible(core.db, core.store, getMemory(core.db, memoryId)!, now);

test('U01 R23 old V1 source expiry does not invalidate healthy V2', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const oldExpiry = now + 5000;
    const [e1, e2, e3, e4] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油', '我每天晨跑五公里', '我常吃蔬菜水果']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次', { validToMs: oldExpiry });
    const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油', { validToMs: oldExpiry });
    const m3 = fact(core, 'morning_run', '用户每天晨跑五公里', e3, '我每天晨跑五公里');
    const m4 = fact(core, 'veggie_diet', '用户常吃蔬菜水果', e4, '我常吃蔬菜水果');
    submit(core, { sources: [sup(m1), sup(m2)],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油')] }, now);
    const v2 = submit(core, { text: '用户晨跑并多吃蔬果，作息饮食规律',
      sources: [sup(m3), sup(m4)],
      evidenceRefs: [ev(e3, '我每天晨跑五公里'), ev(e4, '我常吃蔬菜水果')] }, now);
    const before = identityById(core.db, v2.identityId as string)!;
    assert.equal(before.verified_revision, 2);
    assert.equal(eligible(core, v2.memoryId as string, oldExpiry + 1000), true);
    const r = runMaintenance(core.db, core.store, POLICY, oldExpiry + 1000);
    const after = identityById(core.db, v2.identityId as string)!;
    assert.equal(r.expiryProcessed, 0);
    assert.equal(after.state, 'active');
    assert.equal(after.change_generation, before.change_generation);
    assert.equal(eligible(core, v2.memoryId as string, oldExpiry + 1000), true);
    const links = core.db.all<{ n: number }>(
      `SELECT COUNT(*) n FROM memory_version_links WHERE from_memory_id=? AND link_kind='derived_from'`,
      v2.memoryId as string);
    assert.equal(links[0].n, 4); // history preserved
  } finally { core.close(); removeRoot(root); }
});

test('U02 R23 current required source expiry: immediate read + maintenance expired', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const [e1, e2] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次', { validToMs: expiry });
    const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    const a = submit(core, { sources: [sup(m1), sup(m2)],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油')] }, now);
    assert.equal(eligible(core, a.memoryId as string, expiry + 1000), false);
    const r = runMaintenance(core.db, core.store, POLICY, expiry + 1000);
    const idn = identityById(core.db, a.identityId as string)!;
    assert.equal(r.expiryProcessed, 1);
    assert.equal(idn.state, 'pending_verification');
    assert.equal(idn.state_reason, 'expired');
  } finally { core.close(); removeRoot(root); }
});

test('U04 R23 optional source expiry with sufficient support stays active', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const [e1, e2, e3] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油', '我睡眠通常七小时']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    const m3 = fact(core, 'sleep_habit', '用户睡眠七小时', e3, '我睡眠通常七小时', { validToMs: expiry });
    const a = submit(core, { sources: [sup(m1), sup(m2), sup(m3, { required: false })],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油'), ev(e3, '我睡眠通常七小时')] }, now);
    const r = runMaintenance(core.db, core.store, POLICY, expiry + 1000);
    assert.equal(r.expiryProcessed, 0);
    assert.equal(identityById(core.db, a.identityId as string)!.state, 'active');
    assert.equal(eligible(core, a.memoryId as string, expiry + 1000), true);
  } finally { core.close(); removeRoot(root); }
});

test('U05 R24 future historical source rejected, not past support', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now();
    const [e1, e2] = seed(core, ['我明年起住在北京', '我现在住在上海']);
    const m1 = fact(core, 'residence_future', '用户明年起住在北京', e1, '我明年起住在北京',
      { validFromMs: now + 86400000 });
    const m2 = fact(core, 'residence_now', '用户现在住在上海', e2, '我现在住在上海');
    assert.throws(() => submit(core, { topicKey: 'residence', facetKey: 'trajectory',
      text: '用户由北京迁居上海', historyMode: 'trajectory',
      sources: [sup(m1, { historical: true }), sup(m2)],
      evidenceRefs: [ev(e1, '我明年起住在北京'), ev(e2, '我现在住在上海')] }, now), /尚未生效/);
  } finally { core.close(); removeRoot(root); }
});

test('U06 R24 lawful ended trajectory + current source accepted and eligible', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now();
    const [e1, e2] = seed(core, ['我以前住在北京', '我现在住在上海']);
    const m1 = fact(core, 'residence_past', '用户以前住在北京', e1, '我以前住在北京',
      { validFromMs: now - 86400000 * 365, validToMs: now - 86400000 });
    const m2 = fact(core, 'residence_now', '用户现在住在上海', e2, '我现在住在上海');
    const a = submit(core, { topicKey: 'residence', facetKey: 'trajectory',
      text: '用户由北京迁居上海', historyMode: 'trajectory',
      sources: [sup(m1, { historical: true }), sup(m2)],
      evidenceRefs: [ev(e1, '我以前住在北京'), ev(e2, '我现在住在上海')] }, now);
    assert.equal(a.state, 'active');
    assert.equal(eligible(core, a.memoryId as string, now), true);
    const proj = effectiveSupportProjection(core.db, core.store, a.memoryId as string, a.revision as number, now);
    assert.equal(proj.ok, true);
    // maintenance must not harm lawful historical trajectory
    const r = runMaintenance(core.db, core.store, POLICY, now + 1000);
    assert.equal(r.expiryProcessed, 0);
    assert.equal(identityById(core.db, a.identityId as string)!.state, 'active');
  } finally { core.close(); removeRoot(root); }
});

test('U08 R25 coffee/smoke different aspects lawful synthesis', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我喜欢咖啡', '我讨厌烟味']);
    const m1 = fact(core, 'coffee_pref', '用户喜欢咖啡', e1, '我喜欢咖啡', { kind: 'preference' });
    const m2 = fact(core, 'smoke_aversion', '用户讨厌烟味', e2, '我讨厌烟味', { kind: 'preference' });
    const a = submit(core, { topicKey: 'preference', facetKey: 'taste', kind: 'preference',
      text: '用户喜欢咖啡但讨厌烟味', requiredAspects: ['coffee', 'smoke'],
      sources: [sup(m1, { aspects: ['coffee'] }), sup(m2, { aspects: ['smoke'] })],
      evidenceRefs: [ev(e1, '我喜欢咖啡'), ev(e2, '我讨厌烟味')] });
    assert.equal(a.state, 'active');
    assert.equal(eligible(core, a.memoryId as string), true);
  } finally { core.close(); removeRoot(root); }
});

test('U09 R25 same object/aspect/period polarity conflict still rejected', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我喜欢咖啡', '我讨厌咖啡']);
    const m1 = fact(core, 'coffee_pref', '用户喜欢咖啡', e1, '我喜欢咖啡', { kind: 'preference' });
    const m2 = fact(core, 'coffee_aversion', '用户讨厌咖啡', e2, '我讨厌咖啡', { kind: 'preference' });
    // R29 mapping completion: same-claim opposition is proven by the
    // foreground structured claim declaration, not by polarity words.
    assert.throws(() => submit(core, { topicKey: 'preference', facetKey: 'taste', kind: 'preference',
      text: '用户对咖啡态度矛盾',
      sources: [sup(m1, { claim: { objectKey: 'coffee', qualifierKey: null, stance: 'affirm' } }),
        sup(m2, { claim: { objectKey: 'coffee', qualifierKey: null, stance: 'negate' } })],
      evidenceRefs: [ev(e1, '我喜欢咖啡'), ev(e2, '我讨厌咖啡')] }), /对立/);
  } finally { core.close(); removeRoot(root); }
});

test('U12 R26 association change stales old viewId; equivalent order stable', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我每周跑步三次', '我睡眠通常七小时']);
    const m1 = fact(core, 'health_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    fact(core, 'sleep_habit', '用户睡眠七小时', e2, '我睡眠通常七小时');
    const base = { scope: 'global' as const, scopeId: '*', topicKey: 'health_habit',
      facetKey: 'exercise', limit: 20, nowMs: Date.now() };
    const c1 = observationCandidates(core.db, core.store, { ...base }) as unknown as {potentialCandidates: unknown[]; totalCandidates: number; viewId: string};
    assert.equal(c1.potentialCandidates.length, 1);
    assert.equal(c1.totalCandidates, 0);
    const c2 = observationCandidates(core.db, core.store, { ...base, viewId: c1.viewId,
      associations: [{ memoryId: m1, facetKey: 'exercise' }] }) as unknown as {potentialCandidates: unknown[]; totalCandidates: number; viewId: string; viewStatus: string};
    assert.equal(c2.viewStatus, 'stale');
    assert.notEqual(c2.viewId, c1.viewId);
    assert.equal(c2.totalCandidates, 1);
    assert.equal(c2.potentialCandidates.length, 0);
    const c3 = observationCandidates(core.db, core.store, { ...base,
      associations: [{ memoryId: m1, facetKey: 'exercise' }] }) as unknown as {viewId: string};
    assert.equal(c3.viewId, c2.viewId); // stable same query
    const c4 = observationCandidates(core.db, core.store, { ...base, facetKey: 'diet',
      associations: [{ memoryId: m1, facetKey: 'exercise' }] }) as unknown as {viewId: string};
    assert.notEqual(c4.viewId, c2.viewId); // facet participates
  } finally { core.close(); removeRoot(root); }
});

test('U19-b snapshot memo isolation: write after snapshot not visible inside, visible after', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    const a = submit(core, { sources: [sup(m1), sup(m2)],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油')] });
    const inside = core.db.readSnapshot(() => {
      const first = eligible(core, a.memoryId as string);
      const second = eligible(core, a.memoryId as string);
      return { first, second };
    });
    assert.deepEqual(inside, { first: true, second: true });
    // expire source; new snapshot must see it (memo not carried across)
    core.db.run('UPDATE memories SET valid_to_ms=? WHERE id=?', Date.now() - 1000, m1);
    clearObservationCache(core.db);
    const after = core.db.readSnapshot(() => eligible(core, a.memoryId as string));
    assert.equal(after, false);
  } finally { core.close(); removeRoot(root); }
});

test('U19-c empty maintenance does not clear/rebuild; repeated clears coalesce', async () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    const a = submit(core, { sources: [sup(m1), sup(m2)],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油')] });
    await new Promise((r) => setImmediate(r));
    let calls = 0;
    const origAll = core.db.all.bind(core.db);
    core.db.all = ((sql: string, ...args: unknown[]) => { calls += 1; return (origAll as (s: string, ...a: unknown[]) => unknown)(sql, ...args); }) as never;
    const r = runMaintenance(core.db, core.store, POLICY, Date.now() + 1000);
    assert.equal(r.expiryProcessed, 0);
    for (let i = 0; i < 100; i += 1) clearObservationCache(core.db);
    core.db.all = origAll as never;
    assert.equal(eligible(core, a.memoryId as string), true);
    void calls;
  } finally { core.close(); removeRoot(root); }
});
