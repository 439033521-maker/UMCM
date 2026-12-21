import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { revokeDerivedForEvent } from '../../src/core/revoke';
import {
  submitObservation, observationCurrentEligible, identityById, runMaintenance,
  effectiveSupportProjection, observationDetail, clearObservationCache,
  primeObservationCandidates,
} from '../../src/core/observation';

const SRC = 'rw5-src'; const CONV = 'c1';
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
    keywords: ['健康'], sources: [], evidenceRefs: [], reason: 'rw5',
    restoreEpoch: core.store.restoreEpoch(), ...over,
  } as never, nowMs);
}
const sup = (memoryId: string, extra: Record<string, unknown> = {}) =>
  ({ memoryId, revision: 1, role: 'support', required: true, ...extra });
const ev = (eventId: number, quote: string) => ({ eventId, quote, role: 'direct' });
const eligible = (core: Core, memoryId: string, now = Date.now()) =>
  observationCurrentEligible(core.db, core.store, getMemory(core.db, memoryId)!, now);
const claim = (objectKey: string, qualifierKey: string | null | undefined, stance: string) =>
  ({ objectKey, ...(qualifierKey !== undefined ? { qualifierKey } : {}), stance });

test('V01/V02 R29 structured claim: same-claim opposition rejected, qualified coexists', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我喜欢咖啡', '我不喜欢咖啡加糖']);
    const m1 = fact(core, 'coffee_pref', '用户喜欢咖啡', e1, '我喜欢咖啡', { kind: 'preference' });
    const m2 = fact(core, 'coffee_sugar', '用户不喜欢咖啡加糖', e2, '我不喜欢咖啡加糖', { kind: 'preference' });
    const a = submit(core, { topicKey: 'preference', facetKey: 'coffee', kind: 'preference',
      text: '用户喜欢咖啡但不喜欢加糖', requiredAspects: ['coffee_plain', 'coffee_sweetened'],
      sources: [sup(m1, { aspects: ['coffee_plain'], claim: claim('coffee', null, 'affirm') }),
        sup(m2, { aspects: ['coffee_sweetened'], claim: claim('coffee', 'sweetened', 'negate') })],
      evidenceRefs: [ev(e1, '我喜欢咖啡'), ev(e2, '我不喜欢咖啡加糖')] });
    assert.equal(a.state, 'active');
    assert.equal(eligible(core, a.memoryId as string), true);
    const detail = observationDetail(core.db, core.store, a.identityId as string) as
      { support: { requiredAspects: string[]; missingAspects: string[]; declarationState: string } };
    assert.deepEqual(detail.support.requiredAspects, ['coffee_plain', 'coffee_sweetened']);
    assert.deepEqual(detail.support.missingAspects, []);
    assert.equal(detail.support.declarationState, 'declared');
    // Same object + same explicit qualifier + opposite stance = conflict.
    const [e3] = seed(core, ['我讨厌咖啡']);
    const m3 = fact(core, 'coffee_aversion', '用户讨厌咖啡', e3, '我讨厌咖啡', { kind: 'preference' });
    assert.throws(() => submit(core, { topicKey: 'preference', facetKey: 'coffee_taste',
      kind: 'preference', text: '用户对咖啡态度矛盾',
      sources: [sup(m1, { claim: claim('coffee', null, 'affirm') }),
        sup(m3, { claim: claim('coffee', null, 'negate') })],
      evidenceRefs: [ev(e1, '我喜欢咖啡'), ev(e3, '我讨厌咖啡')] }), /对立/);
  } finally { core.close(); removeRoot(root); }
});

test('V03 R29/R31 unknown qualifier / uncertain stance: not forced, not confirmed', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2, e3, e4] = seed(core, ['我喜欢咖啡', '我讨厌咖啡', '我不讨厌茶', '我喜欢茶']);
    const m1 = fact(core, 'coffee_pref', '用户喜欢咖啡', e1, '我喜欢咖啡', { kind: 'preference' });
    const m2 = fact(core, 'coffee_aversion', '用户讨厌咖啡', e2, '我讨厌咖啡', { kind: 'preference' });
    // R31: qualifier unknown on both sides proves neither same-claim conflict
    // nor mutual support; the pair cannot confirm a conclusion.
    assert.throws(() => submit(core, { topicKey: 'preference', facetKey: 'coffee_unknown',
      kind: 'preference', text: '用户喜欢咖啡',
      sources: [sup(m1, { claim: claim('coffee', undefined, 'affirm') }),
        sup(m2, { claim: claim('coffee', undefined, 'negate') })],
      evidenceRefs: [ev(e1, '我喜欢咖啡'), ev(e2, '我讨厌咖啡')] }), /关系未决/);
    const m3 = fact(core, 'tea_neutral', '用户不讨厌茶', e3, '我不讨厌茶', { kind: 'preference' });
    const m4 = fact(core, 'tea_pref', '用户喜欢茶', e4, '我喜欢茶', { kind: 'preference' });
    // Uncertain stance cannot fill the necessary support threshold.
    assert.throws(() => submit(core, { topicKey: 'preference', facetKey: 'tea',
      kind: 'preference', text: '用户对茶态度温和',
      sources: [sup(m3, { claim: claim('tea', null, 'uncertain') }),
        sup(m4, { claim: claim('tea', null, 'affirm') })],
      evidenceRefs: [ev(e3, '我不讨厌茶'), ev(e4, '我喜欢茶')] }), /关系未决/);
  } finally { core.close(); removeRoot(root); }
});

test('V05 R27 optional sole diet source expiry loses current confirmation', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const [e1, e2, e3] = seed(core, ['我每周跑步三次', '我每天晨跑五公里', '我饮食偏清淡少油']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'morning_run', '用户每天晨跑五公里', e2, '我每天晨跑五公里');
    const m3 = fact(core, 'diet_habit', '用户饮食清淡少油', e3, '我饮食偏清淡少油', { validToMs: expiry });
    const a = submit(core, { requiredAspects: ['exercise', 'diet'],
      sources: [sup(m1, { aspects: ['exercise'] }), sup(m2, { aspects: ['exercise'] }),
        sup(m3, { required: false, aspects: ['diet'] })],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我每天晨跑五公里'), ev(e3, '我饮食偏清淡少油')] }, now);
    assert.equal(eligible(core, a.memoryId as string, now), true);
    assert.equal(eligible(core, a.memoryId as string, expiry + 1000), false);
    const proj = effectiveSupportProjection(core.db, core.store,
      a.memoryId as string, a.revision as number, expiry + 1000);
    assert.deepEqual(proj.missingAspects, ['diet']);
    assert.equal(proj.aspectCoverage.exercise, 2);
    assert.equal(proj.ok, false);
    const r = runMaintenance(core.db, core.store, POLICY, expiry + 1000);
    assert.equal(r.expiryProcessed, 1);
    const idn = identityById(core.db, a.identityId as string)!;
    assert.equal(idn.state, 'pending_verification');
    assert.equal(idn.state_reason, 'expired');
    const queue = core.db.all<{ state: string }>(
      'SELECT state FROM maintenance_queue WHERE identity_id=?', a.identityId as string);
    assert.ok(queue.length >= 1);
  } finally { core.close(); removeRoot(root); }
});

test('V06 R27 two diet substitutes: one expiry keeps coverage, refill reconfirms', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const [e1, e2, e3, e4] = seed(core,
      ['我每周跑步三次', '我每天晨跑五公里', '我饮食偏清淡少油', '我常吃蔬菜水果']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'morning_run', '用户每天晨跑五公里', e2, '我每天晨跑五公里');
    const m3 = fact(core, 'diet_habit', '用户饮食清淡少油', e3, '我饮食偏清淡少油', { validToMs: expiry });
    const m4 = fact(core, 'veggie_diet', '用户常吃蔬菜水果', e4, '我常吃蔬菜水果');
    const a = submit(core, { requiredAspects: ['exercise', 'diet'],
      sources: [sup(m1, { aspects: ['exercise'] }), sup(m2, { aspects: ['exercise'] }),
        sup(m3, { required: false, aspects: ['diet'] }),
        sup(m4, { required: false, aspects: ['diet'] })],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我每天晨跑五公里'),
        ev(e3, '我饮食偏清淡少油'), ev(e4, '我常吃蔬菜水果')] }, now);
    const r = runMaintenance(core.db, core.store, POLICY, expiry + 1000);
    assert.equal(r.expiryProcessed, 0);
    assert.equal(identityById(core.db, a.identityId as string)!.state, 'active');
    assert.equal(eligible(core, a.memoryId as string, expiry + 1000), true);
    const proj = effectiveSupportProjection(core.db, core.store,
      a.memoryId as string, a.revision as number, expiry + 1000);
    assert.equal(proj.aspectCoverage.diet, 1);
    assert.deepEqual(proj.missingAspects, []);
  } finally { core.close(); removeRoot(root); }
});

test('V09 declaration change is not same-text noop; exact resubmit is noop', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    const base = { sources: [sup(m1), sup(m2)],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油')] };
    const a = submit(core, base);
    const again = submit(core, base);
    assert.equal(again.outcome, 'noop');
    assert.equal(again.revision, a.revision);
    const declared = submit(core, { requiredAspects: ['exercise', 'diet'],
      sources: [sup(m1, { aspects: ['exercise'] }), sup(m2, { aspects: ['diet'] })],
      evidenceRefs: base.evidenceRefs });
    assert.equal(declared.outcome, 'applied');
    assert.equal(declared.revision, (a.revision as number) + 1);
    const detail = observationDetail(core.db, core.store, a.identityId as string) as
      { support: { declarationState: string; requiredAspects: string[] } };
    assert.equal(detail.support.declarationState, 'declared');
    assert.deepEqual(detail.support.requiredAspects, ['diet', 'exercise']);
  } finally { core.close(); removeRoot(root); }
});

test('V10/V11 R28 sweep converges behind many no-change identities, no business writes', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const frontIds: string[] = [];
    for (let k = 0; k < 10; k += 1) {
      const [e1, e2, e3] = seed(core, [`我每周跑步${k}次`, `我饮食清淡${k}号`, `我睡眠七小时${k}号`]);
      const m1 = fact(core, `ex_${k}`, `用户每周跑步${k}次`, e1, `我每周跑步${k}次`);
      const m2 = fact(core, `diet_${k}`, `用户饮食清淡${k}号`, e2, `我饮食清淡${k}号`);
      const m3 = fact(core, `sleep_${k}`, `用户睡眠七小时${k}号`, e3, `我睡眠七小时${k}号`,
        { validToMs: expiry });
      const a = submit(core, { topicKey: `health_${k}`, text: `用户健康习惯${k}号`,
        sources: [sup(m1), sup(m2), sup(m3, { required: false })],
        evidenceRefs: [ev(e1, `我每周跑步${k}次`), ev(e2, `我饮食清淡${k}号`), ev(e3, `我睡眠七小时${k}号`)] }, now);
      frontIds.push(a.identityId as string);
    }
    const [f1, f2] = seed(core, ['我每周游泳两次', '我常吃蔬菜水果']);
    const n1 = fact(core, 'swim_habit', '用户每周游泳两次', f1, '我每周游泳两次', { validToMs: expiry });
    const n2 = fact(core, 'veggie_diet', '用户常吃蔬菜水果', f2, '我常吃蔬菜水果');
    const victim = submit(core, { topicKey: 'health_victim', text: '用户游泳并多吃蔬果',
      sources: [sup(n1), sup(n2)],
      evidenceRefs: [ev(f1, '我每周游泳两次'), ev(f2, '我常吃蔬菜水果')] }, now);
    const frontBefore = frontIds.map((id) => {
      const r = identityById(core.db, id)!;
      return { updated: r.updated_ms, gen: r.change_generation };
    });
    const batch2 = { enabled: true, recallEnabled: true, maintenanceBatchSize: 2 };
    let rounds = 0; let examined = 0; let noChange = 0;
    while (identityById(core.db, victim.identityId as string)!.state === 'active' && rounds < 10) {
      const r = runMaintenance(core.db, core.store, batch2, expiry + 1000 + rounds);
      examined += r.expiryExamined as number; noChange += r.expiryNoChange as number;
      rounds += 1;
    }
    assert.ok(rounds <= 6, `converged in ${rounds} rounds`);
    assert.equal(identityById(core.db, victim.identityId as string)!.state, 'pending_verification');
    assert.ok(examined >= 1 && noChange >= 1, `examined=${examined} noChange=${noChange}`);
    frontIds.forEach((id, i) => {
      const r = identityById(core.db, id)!;
      assert.equal(r.state, 'active');
      assert.equal(r.updated_ms, frontBefore[i]?.updated);
      assert.equal(r.change_generation, frontBefore[i]?.gen);
    });
    // Drain the sweep, then idle rounds do no repeated sweep work.
    for (let i = 0; i < 8; i += 1) {
      const r = runMaintenance(core.db, core.store, batch2, expiry + 2000 + i);
      if ((r.expiryExamined as number) === 0) break;
    }
    const idle1 = runMaintenance(core.db, core.store, batch2, expiry + 5000);
    const idle2 = runMaintenance(core.db, core.store, batch2, expiry + 6000);
    assert.equal(idle1.expiryExamined, 0);
    assert.equal(idle2.expiryExamined, 0);
  } finally { core.close(); removeRoot(root); }
});

test('V14 PERF-A2 priming bounded by candidates, snapshot isolation preserved', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    const a = submit(core, { sources: [sup(m1), sup(m2)],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油')] });
    let identityQueries = 0;
    const origAll = core.db.all.bind(core.db);
    core.db.all = ((sql: string, ...args: unknown[]) => {
      if (sql.includes('consolidation_identities')) identityQueries += 1;
      return (origAll as (s: string, ...x: unknown[]) => unknown)(sql, ...args);
    }) as never;
    const inside = core.db.readSnapshot(() => {
      primeObservationCandidates(core.db,
        [{ id: a.memoryId as string, revision: 1 }, { id: m1, revision: 1 }]);
      const first = eligible(core, a.memoryId as string);
      const second = eligible(core, a.memoryId as string);
      return { first, second };
    });
    core.db.all = origAll as never;
    assert.deepEqual(inside, { first: true, second: true });
    assert.ok(identityQueries <= 2, `identity queries=${identityQueries}`);
    core.db.run('UPDATE memories SET valid_to_ms=? WHERE id=?', Date.now() - 1000, m1);
    clearObservationCache(core.db);
    assert.equal(core.db.readSnapshot(() => eligible(core, a.memoryId as string)), false);
  } finally { core.close(); removeRoot(root); }
});

test('V07 R27 aspect source revoked: composite leaves current confirmation', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2, e3] = seed(core, ['我每周跑步三次', '我每周游泳两次', '我饮食偏清淡少油']);
    const m1 = fact(core, 'exercise_run', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'exercise_swim', '用户每周游泳两次', e2, '我每周游泳两次');
    const m3 = fact(core, 'diet_habit', '用户饮食清淡少油', e3, '我饮食偏清淡少油');
    const a = submit(core, { requiredAspects: ['exercise', 'diet'],
      sources: [sup(m1, { aspects: ['exercise'] }), sup(m2, { aspects: ['exercise'] }),
        sup(m3, { required: false, aspects: ['diet'] })],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我每周游泳两次'), ev(e3, '我饮食偏清淡少油')] });
    assert.equal(a.state, 'active');
    revokeDerivedForEvent(core.db, core.store, e3);
    clearObservationCache(core.db);
    assert.equal(eligible(core, a.memoryId as string), false);
    const proj = effectiveSupportProjection(core.db, core.store,
      a.memoryId as string, 1, Date.now());
    assert.deepEqual(proj.missingAspects, ['diet']);
    assert.equal(identityById(core.db, a.identityId as string)!.state, 'insufficient_support');
  } finally { core.close(); removeRoot(root); }
});

test('V08 legacy undeclared binding explicit; foreground resubmit upgrades declaration', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    const sources = [sup(m1, { aspects: ['exercise'] }),
      sup(m2, { required: false, aspects: ['diet'] })];
    const refs = [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油')];
    const a = submit(core, { requiredAspects: ['exercise', 'diet'], sources, evidenceRefs: refs });
    assert.equal(a.state, 'active');
    // Simulate a Rework3/4-era entry: declaration only existed in the
    // request record; the persisted link note is the legacy marker.
    core.db.run(`UPDATE memory_version_links SET note='observation_dependency'
      WHERE from_memory_id=? AND from_revision=?`, a.memoryId as string, 1);
    clearObservationCache(core.db);
    const legacy = observationDetail(core.db, core.store, a.identityId as string) as
      { support: { declarationState: string; requiredAspects: string[] } };
    assert.equal(legacy.support.declarationState, 'legacy_undeclared');
    assert.deepEqual(legacy.support.requiredAspects, []);
    // R30: unproven legacy declaration is not current confirmation.
    assert.equal(eligible(core, a.memoryId as string), false);
    // Foreground resubmits with the structured declaration: formal
    // revision evolution binds it persistently, no inference from text.
    const b = submit(core, { requiredAspects: ['exercise', 'diet'], sources, evidenceRefs: refs });
    assert.equal(b.state, 'active');
    const upgraded = observationDetail(core.db, core.store, a.identityId as string) as
      { support: { declarationState: string; requiredAspects: string[]; missingAspects: string[] } };
    assert.equal(upgraded.support.declarationState, 'declared');
    assert.deepEqual(upgraded.support.requiredAspects, ['diet', 'exercise']);
    assert.deepEqual(upgraded.support.missingAspects, []);
  } finally { core.close(); removeRoot(root); }
});
