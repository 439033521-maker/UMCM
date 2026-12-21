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
  submitObservation, observationCurrentEligible, observationCurrentVerdict,
  identityById, runMaintenance, effectiveSupportProjection, observationDetail,
  clearObservationCache,
} from '../../src/core/observation';

const SRC = 'rw6-src'; const CONV = 'c1';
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
    keywords: ['健康'], sources: [], evidenceRefs: [], reason: 'rw6',
    restoreEpoch: core.store.restoreEpoch(), ...over,
  } as never, nowMs);
}
const sup = (memoryId: string, extra: Record<string, unknown> = {}) =>
  ({ memoryId, revision: 1, role: 'support', required: true, ...extra });
const ev = (eventId: number, quote: string) => ({ eventId, quote, role: 'direct' });
const eligible = (core: Core, memoryId: string, now = Date.now()) =>
  observationCurrentEligible(core.db, core.store, getMemory(core.db, memoryId)!, now);
const claim = (objectKey: string, qualifierKey: string | null | undefined, stance: string,
  aspectKey?: string) => ({ objectKey,
  ...(qualifierKey !== undefined ? { qualifierKey } : {}),
  ...(aspectKey !== undefined ? { aspectKey } : {}), stance });
function stripToLegacy(core: Core, memoryId: string, revision = 1): void {
  core.db.run(`UPDATE memory_version_links SET note='observation_dependency'
    WHERE from_memory_id=? AND from_revision=? AND link_kind='derived_from'`, memoryId, revision);
  clearObservationCache(core.db);
}

test('W01/W03/W04 R30 legacy unproven: immediate ineligible, bounded converge, refill restores', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const [e1, e2, e3] = seed(core, ['我每周跑步三次', '我每天晨跑五公里', '我饮食偏清淡少油']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'morning_run', '用户每天晨跑五公里', e2, '我每天晨跑五公里');
    const m3 = fact(core, 'diet_habit', '用户饮食清淡少油', e3, '我饮食偏清淡少油', { validToMs: expiry });
    const sources = [sup(m1, { aspects: ['exercise'] }), sup(m2, { aspects: ['exercise'] }),
      sup(m3, { required: false, aspects: ['diet'] })];
    const refs = [ev(e1, '我每周跑步三次'), ev(e2, '我每天晨跑五公里'), ev(e3, '我饮食偏清淡少油')];
    const a = submit(core, { requiredAspects: ['exercise', 'diet'], sources, evidenceRefs: refs }, now);
    assert.equal(eligible(core, a.memoryId as string, now), true);
    // Simulate pre-Rework5 persisted state (real old-DB proof in evidence repro).
    stripToLegacy(core, a.memoryId as string);
    const verdict = observationCurrentVerdict(core.db, core.store,
      getMemory(core.db, a.memoryId as string)!, now);
    assert.equal(verdict.eligible, false);
    assert.equal(verdict.reason, 'observation_declaration_unproven');
    assert.equal(eligible(core, a.memoryId as string, expiry + 1000), false);
    // Auto recall excludes it; ordinary exercise fact remains selectable.
    const sel = selectMemories(core.db, { store: core.store, userText: '健康习惯怎么样',
      conversationKey: 'x', visibleMemoryIds: [], nowMs: now,
      observationRecallEnabled: true } as never);
    assert.ok(!sel.some((x) => x.row.id === a.memoryId));
    // Detail keeps old text/evidence traceable but not confirmed.
    const detail = observationDetail(core.db, core.store, a.identityId as string, now) as
      { eligible: boolean; text: string | null; support: { declarationState: string } };
    assert.equal(detail.eligible, false);
    assert.equal(detail.support.declarationState, 'legacy_undeclared');
    // Maintenance converges persisted state once; repeats write nothing.
    const r = runMaintenance(core.db, core.store, POLICY, now + 100);
    assert.ok((r.legacyDeclarationTransitioned as number) >= 1);
    const idn = identityById(core.db, a.identityId as string)!;
    assert.equal(idn.state, 'pending_verification');
    assert.equal(idn.state_reason, 'legacy_registered');
    const r2 = runMaintenance(core.db, core.store, POLICY, now + 200);
    const idn2 = identityById(core.db, a.identityId as string)!;
    assert.equal(idn2.updated_ms, idn.updated_ms);
    assert.equal(idn2.change_generation, idn.change_generation);
    assert.equal(r2.legacyDeclarationTransitioned, 0);
    // Foreground refill with full declaration restores only with real coverage.
    const b = submit(core, { requiredAspects: ['exercise', 'diet'], sources, evidenceRefs: refs }, now + 300);
    assert.equal(b.state, 'active');
    assert.equal(eligible(core, a.memoryId as string, now + 300), true);
    assert.equal(eligible(core, a.memoryId as string, expiry + 1000), false);
  } finally { core.close(); removeRoot(root); }
});

test('W02 R30 mixed/malformed declaration not confirmed; ordinary fact unaffected', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我每周跑步三次', '我饮食偏清淡少油']);
    const m1 = fact(core, 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = fact(core, 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    const a = submit(core, { sources: [sup(m1), sup(m2)],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油')] });
    assert.equal(eligible(core, m1), true);
    // Mixed: one dep legacy, one declared.
    core.db.run(`UPDATE memory_version_links SET note='observation_dependency'
      WHERE from_memory_id=? AND to_memory_id=?`, a.memoryId as string, m1);
    clearObservationCache(core.db);
    let proj = effectiveSupportProjection(core.db, core.store, a.memoryId as string, 1);
    assert.equal(proj.declarationState, 'conflict');
    assert.equal(proj.ok, false);
    assert.equal(eligible(core, a.memoryId as string), false);
    // Malformed v2 encoding.
    core.db.run(`UPDATE memory_version_links SET note='observation_dependency:v2:{broken'
      WHERE from_memory_id=?`, a.memoryId as string);
    clearObservationCache(core.db);
    proj = effectiveSupportProjection(core.db, core.store, a.memoryId as string, 1);
    assert.equal(proj.declarationState, 'malformed');
    assert.equal(proj.ok, false);
    assert.equal(eligible(core, a.memoryId as string), false);
    assert.equal(eligible(core, m1), true);
  } finally { core.close(); removeRoot(root); }
});

test('W06/W07 R31 unresolved variants cannot fill support; unrelated unknown does not degrade', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2, e3, e4] = seed(core,
      ['我喜欢咖啡', '我讨厌咖啡', '我每天喝一杯咖啡', '我对咖啡因敏感']);
    const m1 = fact(core, 'coffee_pref', '用户喜欢咖啡', e1, '我喜欢咖啡', { kind: 'preference' });
    const m2 = fact(core, 'coffee_aversion', '用户讨厌咖啡', e2, '我讨厌咖啡', { kind: 'preference' });
    const m3 = fact(core, 'coffee_daily', '用户每天喝一杯咖啡', e3, '我每天喝一杯咖啡', { kind: 'preference' });
    const m4 = fact(core, 'caffeine', '用户对咖啡因敏感', e4, '我对咖啡因敏感', { kind: 'preference' });
    const base = { topicKey: 'preference', kind: 'preference', text: '用户喜欢咖啡' };
    // One-side unknown qualifier.
    assert.throws(() => submit(core, { ...base, facetKey: 'c_one_unknown',
      sources: [sup(m1, { claim: claim('coffee', null, 'affirm') }),
        sup(m2, { claim: claim('coffee', undefined, 'negate') })],
      evidenceRefs: [ev(e1, '我喜欢咖啡'), ev(e2, '我讨厌咖啡')] }), /关系未决/);
    // Claim missing on one support while sibling declares.
    assert.throws(() => submit(core, { ...base, facetKey: 'c_missing',
      sources: [sup(m1, { claim: claim('coffee', null, 'affirm') }), sup(m3)],
      evidenceRefs: [ev(e1, '我喜欢咖啡'), ev(e3, '我每天喝一杯咖啡')] }), /关系未决/);
    // Two proven supports + one unrelated uncertain optional: still confirmable.
    const a = submit(core, { ...base, facetKey: 'c_ok',
      sources: [sup(m1, { claim: claim('coffee', null, 'affirm') }),
        sup(m3, { claim: claim('coffee', null, 'affirm') }),
        sup(m4, { required: false, claim: claim('caffeine', null, 'uncertain') })],
      evidenceRefs: [ev(e1, '我喜欢咖啡'), ev(e3, '我每天喝一杯咖啡'), ev(e4, '我对咖啡因敏感')] });
    assert.equal(a.state, 'active');
    assert.equal((a.support as { independentSupport: number }).independentSupport, 2);
    assert.equal(eligible(core, a.memoryId as string), true);
  } finally { core.close(); removeRoot(root); }
});

test('W08/W09 R31 different aspect/qualifier coexist; clarify then exact retry noop', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const [e1, e2] = seed(core, ['我喜欢咖啡的香气', '我讨厌咖啡的苦味']);
    const m1 = fact(core, 'coffee_aroma', '用户喜欢咖啡香气', e1, '我喜欢咖啡的香气', { kind: 'preference' });
    const m2 = fact(core, 'coffee_bitter', '用户讨厌咖啡苦味', e2, '我讨厌咖啡的苦味', { kind: 'preference' });
    const input = { topicKey: 'preference', facetKey: 'coffee_aspects', kind: 'preference',
      text: '用户喜欢咖啡香气但讨厌苦味',
      sources: [sup(m1, { claim: claim('coffee', null, 'affirm', 'aroma') }),
        sup(m2, { claim: claim('coffee', null, 'negate', 'bitterness') })],
      evidenceRefs: [ev(e1, '我喜欢咖啡的香气'), ev(e2, '我讨厌咖啡的苦味')] };
    const a = submit(core, input);
    assert.equal(a.state, 'active');
    const again = submit(core, input);
    assert.equal(again.outcome, 'noop');
    assert.equal(again.revision, a.revision);
  } finally { core.close(); removeRoot(root); }
});

function expiryVictim(core: Core, tag: string, expiry: number, now: number) {
  const [e1, e2] = seed(core, [`我每周跑步${tag}次`, `我饮食清淡${tag}号`]);
  const m1 = fact(core, `ex_${tag}`, `用户每周跑步${tag}次`, e1, `我每周跑步${tag}次`,
    { validToMs: expiry });
  const m2 = fact(core, `diet_${tag}`, `用户饮食清淡${tag}号`, e2, `我饮食清淡${tag}号`);
  return submit(core, { topicKey: `health_${tag}`, text: `用户健康习惯${tag}号`,
    sources: [sup(m1), sup(m2)],
    evidenceRefs: [ev(e1, `我每周跑步${tag}次`), ev(e2, `我饮食清淡${tag}号`)] }, now);
}

test('W10 R32 one-time downgrade failure: retry registered, converges, not lost', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const a = expiryVictim(core, 'w10', expiry, now);
    const origRun = core.db.run.bind(core.db); let armed = true;
    core.db.run = ((sql: string, ...args: unknown[]) => {
      if (armed && sql.includes('UPDATE consolidation_identities') && sql.includes('state=?')) {
        armed = false; throw new Error('injected_once');
      }
      return (origRun as (s: string, ...x: unknown[]) => unknown)(sql, ...args);
    }) as never;
    const r1 = runMaintenance(core.db, core.store, POLICY, expiry + 1000);
    core.db.run = origRun as never;
    assert.ok((r1.itemFailed as number) >= 1);
    for (let i = 0; i < 5; i += 1) {
      runMaintenance(core.db, core.store, POLICY, expiry + 2000 + i * 1000);
    }
    const idn = identityById(core.db, a.identityId as string)!;
    assert.notEqual(idn.state, 'active');
    assert.equal(eligible(core, a.memoryId as string, expiry + 9000), false);
    const queue = core.db.all<{ state: string }>(
      'SELECT state FROM maintenance_queue WHERE identity_id=?', a.identityId as string);
    assert.ok(queue.length >= 1);
  } finally { core.close(); removeRoot(root); }
});

test('W11 R32 retry registration failure: cursor does not pass failed item', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const a = expiryVictim(core, 'w11', expiry, now);
    const origRun = core.db.run.bind(core.db);
    let failState = true; let failQueue = true;
    core.db.run = ((sql: string, ...args: unknown[]) => {
      if (failState && sql.includes('UPDATE consolidation_identities') && sql.includes('state=?')) {
        failState = false; throw new Error('injected_state');
      }
      if (failQueue && sql.includes('INSERT INTO maintenance_queue')) {
        failQueue = false; throw new Error('injected_queue');
      }
      return (origRun as (s: string, ...x: unknown[]) => unknown)(sql, ...args);
    }) as never;
    runMaintenance(core.db, core.store, POLICY, expiry + 1000);
    core.db.run = origRun as never;
    const sweep = core.db.get<{ status: string; cursor_memory_id: string | null }>(
      `SELECT status,cursor_memory_id FROM maintenance_runs
       WHERE filter_key='source_expiry_sweep' ORDER BY updated_ms DESC LIMIT 1`)!;
    assert.equal(sweep.status, 'running');
    assert.notEqual(sweep.cursor_memory_id, a.identityId);
    for (let i = 0; i < 5; i += 1) {
      runMaintenance(core.db, core.store, POLICY, expiry + 2000 + i * 1000);
    }
    assert.notEqual(identityById(core.db, a.identityId as string)!.state, 'active');
  } finally { core.close(); removeRoot(root); }
});

test('W12 R32 persistent failure: others advance, dead visible, cooldown resurrects', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const bad = expiryVictim(core, 'w12bad', expiry, now);
    const good = expiryVictim(core, 'w12good', expiry, now);
    const origRun = core.db.run.bind(core.db);
    let armed = true;
    core.db.run = ((sql: string, ...args: unknown[]) => {
      if (armed && sql.includes('UPDATE consolidation_identities') && sql.includes('state=?')
        && args.includes(bad.identityId)) {
        throw new Error('injected_persistent');
      }
      return (origRun as (s: string, ...x: unknown[]) => unknown)(sql, ...args);
    }) as never;
    // Advance past backoff windows so queue attempts can exhaust.
    for (let i = 0; i < 8; i += 1) {
      runMaintenance(core.db, core.store, POLICY, expiry + 1000 + i * 30000);
    }
    assert.notEqual(identityById(core.db, good.identityId as string)!.state, 'active');
    assert.equal(identityById(core.db, bad.identityId as string)!.state, 'active');
    const dead = core.db.all<{ state: string }>(
      `SELECT state FROM maintenance_queue WHERE identity_id=? AND state='dead'`,
      bad.identityId as string);
    assert.ok(dead.length >= 1, 'exhausted work remains visible as dead, not done');
    armed = false;
    core.db.run = origRun as never;
    for (let i = 0; i < 5; i += 1) {
      runMaintenance(core.db, core.store, POLICY, expiry + 400000 + i * 30000);
    }
    assert.notEqual(identityById(core.db, bad.identityId as string)!.state, 'active');
  } finally { core.close(); removeRoot(root); }
});

test('W13 R32/R30 restart: legacy state and retry work persist across reopen', () => {
  const root = tempRoot(); let core = openCore(root);
  const now = Date.now(); const expiry = now + 5000;
  const a = expiryVictim(core, 'w13', expiry, now);
  stripToLegacy(core, a.memoryId as string);
  core.close();
  core = openCore(root); try {
    assert.equal(eligible(core, a.memoryId as string, now), false);
    runMaintenance(core.db, core.store, POLICY, expiry + 1000);
    assert.notEqual(identityById(core.db, a.identityId as string)!.state, 'active');
    assert.equal(eligible(core, a.memoryId as string, expiry + 1000), false);
  } finally { core.close(); removeRoot(root); }
});

test('W14 R28 ten no-change front + victim batch=2 still converges (regression)', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    for (let k = 0; k < 10; k += 1) {
      const [e1, e2, e3] = seed(core, [`我每周跑步${k}次`, `我饮食清淡${k}号`, `我睡眠七小时${k}号`]);
      const m1 = fact(core, `ex_${k}`, `用户每周跑步${k}次`, e1, `我每周跑步${k}次`);
      const m2 = fact(core, `diet_${k}`, `用户饮食清淡${k}号`, e2, `我饮食清淡${k}号`);
      const m3 = fact(core, `sleep_${k}`, `用户睡眠七小时${k}号`, e3, `我睡眠七小时${k}号`,
        { validToMs: expiry });
      submit(core, { topicKey: `health_${k}`, text: `用户健康习惯${k}号`,
        sources: [sup(m1), sup(m2), sup(m3, { required: false })],
        evidenceRefs: [ev(e1, `我每周跑步${k}次`), ev(e2, `我饮食清淡${k}号`),
          ev(e3, `我睡眠七小时${k}号`)] }, now);
    }
    const victim = expiryVictim(core, 'w14victim', expiry, now);
    const batch2 = { enabled: true, recallEnabled: true, maintenanceBatchSize: 2 };
    let rounds = 0;
    while (identityById(core.db, victim.identityId as string)!.state === 'active' && rounds < 12) {
      runMaintenance(core.db, core.store, batch2, expiry + 1000 + rounds);
      rounds += 1;
    }
    assert.notEqual(identityById(core.db, victim.identityId as string)!.state, 'active');
    assert.ok(rounds <= 12);
  } finally { core.close(); removeRoot(root); }
});
