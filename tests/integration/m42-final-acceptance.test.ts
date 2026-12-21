import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { selectMemories } from '../../src/core/retrieve';
import { createBackup, restoreBackup } from '../../src/runtime/backup';
import {
  submitObservation, observationCurrentEligible, observationCurrentVerdict,
  identityById, runMaintenance, completeClaimedMaintenance,
  observationMaintenanceStatus, clearObservationCache,
} from '../../src/core/observation';

/**
 * M4.2 最终验收收尾轮：W11/W13 独立新测深化（只加测试，不改产品代码）。
 * 与 m42-rework6.test.ts 的 W11（登记失败游标不越过单例）/W13（重启持久单例）
 * 不重复同一断言：本文件覆盖停批与后续项、游标写入故障、提交事务最后一步
 * 故障、重试登记持续失败可观察、真实备份恢复+旧领取、restore epoch 移动+
 * 新时效写入、失败×变版、真实 Rework4 旧库×精确重放、generation 移动。
 * 故障注入沿用既有做法：包装 db.run 按 SQL/参数可控失败，不新增产品钩子。
 */

const SRC = 'fa-src'; const CONV = 'c1';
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
    keywords: ['健康'], sources: [], evidenceRefs: [], reason: 'fa',
    restoreEpoch: core.store.restoreEpoch(), ...over,
  } as never, nowMs);
}
const sup = (memoryId: string, extra: Record<string, unknown> = {}) =>
  ({ memoryId, revision: 1, role: 'support', required: true, ...extra });
const ev = (eventId: number, quote: string) => ({ eventId, quote, role: 'direct' });
const eligible = (core: Core, memoryId: string, now = Date.now()) =>
  observationCurrentEligible(core.db, core.store, getMemory(core.db, memoryId)!, now);
function stripToLegacy(core: Core, memoryId: string, revision = 1): void {
  core.db.run(`UPDATE memory_version_links SET note='observation_dependency'
    WHERE from_memory_id=? AND from_revision=? AND link_kind='derived_from'`, memoryId, revision);
  clearObservationCache(core.db);
}
type Victim = { identityId: string; memoryId: string; m1: string; m2: string;
  e1: number; e2: number; tag: string };
function expiryVictim(core: Core, tag: string, expiry: number, now: number): Victim {
  const [e1, e2] = seed(core, [`我每周跑步${tag}次`, `我饮食清淡${tag}号`]);
  const m1 = fact(core, `ex_${tag}`, `用户每周跑步${tag}次`, e1, `我每周跑步${tag}次`,
    { validToMs: expiry });
  const m2 = fact(core, `diet_${tag}`, `用户饮食清淡${tag}号`, e2, `我饮食清淡${tag}号`);
  const a = submit(core, { topicKey: `health_${tag}`, text: `用户健康习惯${tag}号`,
    sources: [sup(m1), sup(m2)],
    evidenceRefs: [ev(e1, `我每周跑步${tag}次`), ev(e2, `我饮食清淡${tag}号`)] }, now);
  assert.equal(a.state, 'active');
  return { identityId: a.identityId as string, memoryId: a.memoryId as string, m1, m2, e1, e2, tag };
}
const genOf = (core: Core, identityId: string) =>
  identityById(core.db, identityId)!.change_generation;
const stateOf = (core: Core, identityId: string) => identityById(core.db, identityId)!.state;
type QueueRow = { id: string; state: string; target_generation: number | null;
  attempts: number; restore_epoch: string | null };
const queueOf = (core: Core, identityId: string): QueueRow[] =>
  core.db.all<QueueRow>(
    `SELECT id,state,target_generation,attempts,restore_epoch
     FROM maintenance_queue WHERE identity_id=? ORDER BY created_ms ASC`, identityId);
const sweepRow = (core: Core) => core.db.get<{ status: string;
  cursor_memory_id: string | null; restore_epoch: string | null }>(
  `SELECT status,cursor_memory_id,restore_epoch FROM maintenance_runs
   WHERE filter_key='source_expiry_sweep' ORDER BY updated_ms DESC, rowid DESC LIMIT 1`)!;
/** 包装 db.run 做可控故障注入；返回解除函数。predicate 返回错误消息则抛错。 */
function inject(core: Core, predicate: (sql: string, args: unknown[]) => string | null): () => void {
  const origRun = core.db.run.bind(core.db);
  core.db.run = ((sql: string, ...args: unknown[]) => {
    const msg = predicate(sql, args);
    if (msg !== null) throw new Error(msg);
    return (origRun as (s: string, ...x: unknown[]) => unknown)(sql, ...args);
  }) as never;
  return () => { core.db.run = origRun as never; };
}
const isStateWriteFor = (sql: string, args: unknown[], identityId: string) =>
  sql.includes('UPDATE consolidation_identities') && sql.includes('state=?')
  && args.includes(identityId);
const isQueueInsertFor = (sql: string, args: unknown[], identityId: string) =>
  sql.includes('INSERT INTO maintenance_queue') && args.includes(identityId);

test('FA-W11-1 登记失败停批：后续项未误处理，解除后有限轮收敛无重复副作用', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const v1 = expiryVictim(core, 'fa1a', expiry, now);
    const v2 = expiryVictim(core, 'fa1b', expiry, now);
    // source_expiry_sweep 按 identity id 升序：以排序首项为失败目标，后项为后续项。
    const [target, later] = [v1, v2].sort((x, y) => x.identityId.localeCompare(y.identityId));
    const genT = genOf(core, target.identityId); const genL = genOf(core, later.identityId);
    const disarm = inject(core, (sql, args) =>
      isStateWriteFor(sql, args, target.identityId) ? 'injected_state'
        : isQueueInsertFor(sql, args, target.identityId) ? 'injected_queue' : null);
    const r1 = runMaintenance(core.db, core.store, POLICY, expiry + 1000);
    disarm();
    // 停批：run 非 done、游标未越过失败项、后续项未被处理、无队列登记。
    assert.ok((r1.itemFailed as number) >= 1);
    assert.ok((r1.expiryRemainingAtLeast as number) >= 1);
    const sweep = sweepRow(core);
    assert.equal(sweep.status, 'running');
    assert.ok(sweep.cursor_memory_id === null || sweep.cursor_memory_id < target.identityId);
    assert.equal(stateOf(core, target.identityId), 'active');
    assert.equal(stateOf(core, later.identityId), 'active', '后续项不得被误处理');
    assert.equal(queueOf(core, target.identityId).length, 0);
    assert.equal(queueOf(core, later.identityId).length, 0);
    assert.equal(eligible(core, target.memoryId, expiry + 1000), false);
    assert.equal(eligible(core, later.memoryId, expiry + 1000), false);
    // 解除故障后有限轮收敛：各降级恰一次、队列各恰一行。
    for (let i = 0; i < 4; i += 1) {
      runMaintenance(core.db, core.store, POLICY, expiry + 2000 + i * 1000);
    }
    for (const [v, g] of [[target, genT], [later, genL]] as const) {
      assert.equal(stateOf(core, v.identityId), 'pending_verification');
      assert.equal(genOf(core, v.identityId), g + 1, '代次恰推进一次');
      const q = queueOf(core, v.identityId);
      assert.equal(q.length, 1);
      assert.equal(q[0].state, 'awaiting_foreground');
    }
    // 再跑一轮无重复副作用（代次/更新时间/队列行数不变）。
    const snap = [target, later].map((v) => identityById(core.db, v.identityId)!);
    runMaintenance(core.db, core.store, POLICY, expiry + 9000);
    for (const before of snap) {
      const after = identityById(core.db, before.id)!;
      assert.equal(after.change_generation, before.change_generation);
      assert.equal(after.updated_ms, before.updated_ms);
      assert.equal(queueOf(core, before.id).length, 1);
    }
  } finally { core.close(); removeRoot(root); }
});

test('FA-W11-2 游标写入故障：状态与游标一致无半写，重试不重复降级', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const v = expiryVictim(core, 'fa2', expiry, now);
    const gen0 = genOf(core, v.identityId);
    // 到期前先排空 legacy 声明 sweep，使到期轮只剩 source_expiry_sweep 写游标。
    runMaintenance(core.db, core.store, POLICY, now + 100);
    let armed = true;
    const disarm = inject(core, (sql, args) => {
      if (armed && sql.includes('UPDATE maintenance_runs SET cursor_memory_id=?')
        && args[0] === v.identityId) { armed = false; return 'injected_cursor'; }
      return null;
    });
    // 业务事务已提交（降级+入队），游标写失败如实抛出，不假报 done。
    assert.throws(
      () => runMaintenance(core.db, core.store, POLICY, expiry + 1000), /injected_cursor/);
    disarm();
    assert.equal(stateOf(core, v.identityId), 'pending_verification');
    assert.equal(genOf(core, v.identityId), gen0 + 1);
    const q = queueOf(core, v.identityId);
    assert.equal(q.length, 1, '降级与队列登记同事务，无半写');
    assert.equal(q[0].state, 'awaiting_foreground');
    const sweep = sweepRow(core);
    assert.equal(sweep.status, 'running');
    assert.equal(sweep.cursor_memory_id, null, '游标未越过该项，与持久状态一致');
    // 重试：sweep 续跑收尾，不重复降级、不新增队列行。
    runMaintenance(core.db, core.store, POLICY, expiry + 2000);
    runMaintenance(core.db, core.store, POLICY, expiry + 3000);
    assert.equal(sweepRow(core).status, 'done');
    assert.equal(genOf(core, v.identityId), gen0 + 1);
    assert.equal(queueOf(core, v.identityId).length, 1);
    assert.equal(eligible(core, v.memoryId, expiry + 3000), false);
  } finally { core.close(); removeRoot(root); }
});

test('FA-W11-3 提交事务最后一步故障：业务全回滚、无孤儿、无成功缓存污染', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now();
    const [e1, e2] = seed(core, ['我每周跑步fa3次', '我饮食清淡fa3号']);
    const m1 = fact(core, 'ex_fa3', '用户每周跑步fa3次', e1, '我每周跑步fa3次');
    const m2 = fact(core, 'diet_fa3', '用户饮食清淡fa3号', e2, '我饮食清淡fa3号');
    const input = { topicKey: 'health_fa3', text: '用户健康习惯fa3号',
      sources: [sup(m1), sup(m2)],
      evidenceRefs: [ev(e1, '我每周跑步fa3次'), ev(e2, '我饮食清淡fa3号')],
      sourceId: SRC, operationId: 'fa3-op-1' };
    const memRev0 = core.store.memoryRevision();
    const memories0 = core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')!.n;
    let armed = true;
    const disarm = inject(core, (sql) => {
      // 提交事务内最后的身份指纹写（其后仅 settle/postcondition/bump）。
      if (armed && sql === 'UPDATE consolidation_identities SET verified_fingerprint=? WHERE id=?') {
        armed = false; return 'injected_pre_commit';
      }
      return null;
    });
    assert.throws(() => submit(core, input, now), /injected_pre_commit/);
    disarm();
    // 全回滚：无身份、无归纳记忆、无依赖边、无队列孤儿、无账本成功记录。
    assert.equal(core.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM consolidation_identities')!.n, 0);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')!.n, memories0);
    assert.equal(core.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM memory_version_links')!.n, 0);
    assert.equal(core.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM maintenance_queue')!.n, 0);
    assert.equal(core.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM mutations WHERE operation_id=?', 'fa3-op-1')!.n, 0);
    assert.equal(core.store.memoryRevision(), memRev0);
    // 无成功缓存污染：自动召回不返回未提交归纳。
    const sel = selectMemories(core.db, { store: core.store, userText: '健康习惯fa3',
      conversationKey: 'x', visibleMemoryIds: [], nowMs: now,
      observationRecallEnabled: true } as never);
    assert.ok(!sel.some((x) => x.row.text.includes('fa3号') && x.row.id !== m2));
    // 解除后同 operationId 精确重试真实执行并收敛（非假重放）。
    const a = submit(core, input, now + 1000);
    assert.equal(a.state, 'active');
    assert.equal(a.revision, 1);
    assert.equal(eligible(core, a.memoryId as string, now + 1000), true);
    assert.equal(core.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM consolidation_identities')!.n, 1);
  } finally { core.close(); removeRoot(root); }
});

test('FA-W11-4 重试登记本身持续失败：真实持久失败可观察，非假 done', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const v = expiryVictim(core, 'fa4', expiry, now);
    const gen0 = genOf(core, v.identityId);
    const disarm = inject(core, (sql, args) =>
      isStateWriteFor(sql, args, v.identityId) ? 'injected_state'
        : isQueueInsertFor(sql, args, v.identityId) ? 'injected_queue' : null);
    for (const t of [expiry + 1000, expiry + 2000]) {
      const r = runMaintenance(core.db, core.store, POLICY, t);
      assert.ok((r.itemFailed as number) >= 1, '返回计数如实报告失败');
      assert.ok((r.expiryRemainingAtLeast as number) >= 1, '剩余工作如实报告');
      const sweep = sweepRow(core);
      assert.equal(sweep.status, 'running', 'sweep 不得假报 done');
      assert.ok(sweep.cursor_memory_id === null || sweep.cursor_memory_id < v.identityId);
      assert.equal(queueOf(core, v.identityId).length, 0, '登记失败即无队列行，不伪造');
      assert.equal(stateOf(core, v.identityId), 'active', '持久状态未被半写');
      assert.equal(genOf(core, v.identityId), gen0);
      assert.equal(eligible(core, v.memoryId, t), false, '读路径仍不确认');
    }
    const status = observationMaintenanceStatus(core.db) as {
      runs: { filter_key: string; status: string }[] };
    assert.ok(status.runs.some(
      (r) => r.filter_key === 'source_expiry_sweep' && r.status === 'running'),
    '维护状态接口可观察未完成 sweep');
    disarm();
    for (let i = 0; i < 4; i += 1) {
      runMaintenance(core.db, core.store, POLICY, expiry + 3000 + i * 1000);
    }
    assert.equal(stateOf(core, v.identityId), 'pending_verification');
    assert.equal(genOf(core, v.identityId), gen0 + 1);
    assert.equal(queueOf(core, v.identityId).length, 1);
  } finally { core.close(); removeRoot(root); }
});

test('FA-W13-5 备份恢复：失败工作与 legacy 持久，旧领取不污染，合法工作收敛', () => {
  const root = tempRoot(); let core = openCore(root);
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-fa5-bk-'));
  const intoDir = `${root}.restore-${Date.now()}`;
  try {
    const now = Date.now(); const expiry = now + 5000;
    // legacy 待核验身份（无到期源）。
    const [le1, le2] = seed(core, ['我每周游泳fa5次', '我饮食清淡fa5旧号']);
    const lm1 = fact(core, 'swim_fa5', '用户每周游泳fa5次', le1, '我每周游泳fa5次');
    const lm2 = fact(core, 'diet_fa5legacy', '用户饮食清淡fa5旧号', le2, '我饮食清淡fa5旧号');
    const legacy = submit(core, { topicKey: 'health_fa5legacy', text: '用户健康习惯fa5旧号',
      requiredAspects: ['exercise', 'diet'],
      sources: [sup(lm1, { aspects: ['exercise'] }), sup(lm2, { aspects: ['diet'] })],
      evidenceRefs: [ev(le1, '我每周游泳fa5次'), ev(le2, '我饮食清淡fa5旧号')] }, now);
    stripToLegacy(core, legacy.memoryId as string);
    // 到期失败重试工作：降级写失败一次，登记 pending 重试。
    const v = expiryVictim(core, 'fa5', expiry, now);
    let armed = true;
    const disarm = inject(core, (sql, args) => {
      if (armed && isStateWriteFor(sql, args, v.identityId)) {
        armed = false; return 'injected_once';
      }
      return null;
    });
    // 既有 failIdentityIds 钩子使同轮 due 领取也失败：失败工作以 retry+attempts 持久。
    const rFail = runMaintenance(core.db, core.store, POLICY, expiry + 1000,
      { failIdentityIds: new Set([v.identityId]) });
    disarm();
    assert.ok((rFail.failed as number) >= 1);
    assert.equal(stateOf(core, legacy.identityId as string), 'pending_verification');
    assert.equal(stateOf(core, v.identityId), 'active');
    const vQueue = queueOf(core, v.identityId);
    assert.equal(vQueue.length, 1);
    assert.equal(vQueue[0].state, 'retry');
    assert.equal(vQueue[0].attempts, 1);
    // 备份前模拟旧 worker 已领取该重试（旧 token/旧 epoch/未过期租约）。
    const epoch0 = core.store.restoreEpoch();
    const genV = genOf(core, v.identityId);
    core.db.run(`UPDATE maintenance_queue SET state='running',claimed_by='old-worker',
      claim_token='old-token-fa5',lease_until_ms=?,restore_epoch=? WHERE id=?`,
      expiry + 3600000, epoch0, vQueue[0].id);
    createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });
    core.close();
    const report = restoreBackup({ backupDir, intoDir, liveDataRoot: root,
      switchDataRoot: true, acceptUnverifiedControls: true, nowMs: Date.now() });
    assert.equal(report.switched, true);
    core = openCore(root);
    assert.notEqual(core.store.restoreEpoch(), epoch0, '恢复切换生成新 epoch');
    // 持久状态一致：legacy 待核验、失败工作行仍在、均不确认。
    assert.equal(stateOf(core, legacy.identityId as string), 'pending_verification');
    assert.equal(eligible(core, legacy.memoryId as string, expiry + 2000), false);
    assert.equal(stateOf(core, v.identityId), 'active');
    assert.equal(eligible(core, v.memoryId, expiry + 2000), false);
    const restored = queueOf(core, v.identityId);
    assert.equal(restored.length, 1);
    assert.equal(restored[0].id, vQueue[0].id);
    assert.equal(restored[0].state, 'running');
    // 旧领取（旧 token/旧 epoch）完成尝试零业务效果。
    const item = { id: restored[0].id, identity_id: v.identityId,
      kind: 'verify_consolidation', target_generation: restored[0].target_generation,
      attempts: restored[0].attempts };
    const outcome = completeClaimedMaintenance(
      core.db, core.store, item, 'old-token-fa5', expiry + 2000);
    assert.equal(outcome, 'stale_claim_no_effect');
    assert.equal(stateOf(core, v.identityId), 'active');
    assert.equal(genOf(core, v.identityId), genV);
    // 合法工作收敛：epoch 重置使失败工作可重新领取并完成降级。
    runMaintenance(core.db, core.store, POLICY, expiry + 3000);
    runMaintenance(core.db, core.store, POLICY, expiry + 4000);
    assert.equal(stateOf(core, v.identityId), 'insufficient_support',
      '必需源到期且无替代支持，合法复验降级为支持不足');
    assert.equal(genOf(core, v.identityId), genV + 1);
    assert.equal(queueOf(core, v.identityId)[0].state, 'done');
    // 旧 token 在收敛后仍无效果；legacy 前台补齐完整声明恢复确认。
    assert.equal(completeClaimedMaintenance(
      core.db, core.store, item, 'old-token-fa5', expiry + 5000), 'stale_claim_no_effect');
    const refill = submit(core, { topicKey: 'health_fa5legacy', text: '用户健康习惯fa5旧号',
      requiredAspects: ['exercise', 'diet'],
      sources: [sup(lm1, { aspects: ['exercise'] }), sup(lm2, { aspects: ['diet'] })],
      evidenceRefs: [ev(le1, '我每周游泳fa5次'), ev(le2, '我饮食清淡fa5旧号')] }, expiry + 6000);
    assert.equal(refill.state, 'active');
    assert.equal(eligible(core, legacy.memoryId as string, expiry + 6000), true);
  } finally {
    core.close(); removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('FA-W13-6 restore epoch 移动：旧游标/旧领取无错误效果，新时效写入被重新发现', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const v1 = expiryVictim(core, 'fa6a', expiry, now);
    const v2 = expiryVictim(core, 'fa6b', expiry, now);
    const [first, second] = [v1, v2].sort((x, y) => x.identityId.localeCompare(y.identityId));
    // batch=1：sweep 只处理首项，游标停在首项、run 保持 running。
    const batch1 = { enabled: true, recallEnabled: true, maintenanceBatchSize: 1 };
    runMaintenance(core.db, core.store, batch1, expiry + 1000);
    assert.equal(stateOf(core, first.identityId), 'pending_verification');
    assert.equal(stateOf(core, second.identityId), 'active');
    const sweep0 = sweepRow(core);
    assert.equal(sweep0.status, 'running');
    assert.equal(sweep0.cursor_memory_id, first.identityId);
    const genFirst = genOf(core, first.identityId);
    // 旧领取：首项队列行被旧 epoch worker 领取中。
    const qFirst = queueOf(core, first.identityId);
    assert.equal(qFirst.length, 1);
    const epoch0 = core.store.restoreEpoch();
    core.db.run(`UPDATE maintenance_queue SET state='running',claimed_by='old-worker',
      claim_token='old-token-fa6',lease_until_ms=?,restore_epoch=? WHERE id=?`,
      expiry + 3600000, epoch0, qFirst[0].id);
    // restore epoch 移动（与恢复切换同一原语 bumpRestoreEpoch）。
    const epoch1 = core.store.bumpRestoreEpoch();
    assert.notEqual(epoch1, epoch0);
    // 新时效写入：epoch 移动后新建、源随后到期的归纳。
    const vNew = expiryVictim(core, 'fa6new', expiry + 7000, expiry + 2000);
    assert.equal(eligible(core, vNew.memoryId, expiry + 2000), true);
    for (let i = 0; i < 4; i += 1) {
      runMaintenance(core.db, core.store, POLICY, expiry + 8000 + i * 1000);
    }
    // 旧 sweep 被 interrupted，新 sweep 以新 epoch 完成；游标后项与新写入均收敛。
    const runs = core.db.all<{ status: string; restore_epoch: string | null }>(
      `SELECT status,restore_epoch FROM maintenance_runs
       WHERE filter_key='source_expiry_sweep' ORDER BY updated_ms ASC`);
    assert.ok(runs.some((r) => r.status === 'interrupted' && r.restore_epoch === epoch0));
    assert.ok(runs.some((r) => r.status === 'done' && r.restore_epoch === epoch1),
      '新 epoch sweep 完成');
    // 观察（证据文件登记）：旧 interrupted 行与新 done 行 updated_ms 并列时，
    // 最新行选择可能仍取旧行并在后续轮重复 interrupted 写；业务收敛不受影响，
    // 但空闲轮并非零写，待协调员裁决是否属缺陷。
    assert.equal(stateOf(core, second.identityId), 'pending_verification');
    assert.equal(stateOf(core, vNew.identityId), 'pending_verification',
      '新到期源被重新发现处理');
    assert.equal(eligible(core, vNew.memoryId, expiry + 12000), false);
    // 首项不被重复降级；旧领取完成尝试零效果。
    assert.equal(genOf(core, first.identityId), genFirst);
    assert.equal(queueOf(core, first.identityId).length, 1);
    const item = { id: qFirst[0].id, identity_id: first.identityId,
      kind: 'verify_consolidation', target_generation: qFirst[0].target_generation,
      attempts: qFirst[0].attempts };
    assert.equal(completeClaimedMaintenance(
      core.db, core.store, item, 'old-token-fa6', expiry + 12000), 'stale_claim_no_effect');
    assert.equal(genOf(core, first.identityId), genFirst);
  } finally { core.close(); removeRoot(root); }
});

test('FA-W13-7 失败×变版：重试期间补足支持变版，旧失败工作复验不降级新 revision', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const v = expiryVictim(core, 'fa7', expiry, now);
    // 降级失败一次 -> 登记 pending 重试（旧失败工作）。
    let armed = true;
    const disarm = inject(core, (sql, args) => {
      if (armed && isStateWriteFor(sql, args, v.identityId)) {
        armed = false; return 'injected_once';
      }
      return null;
    });
    const r1 = runMaintenance(core.db, core.store, POLICY, expiry + 1000);
    disarm();
    assert.ok((r1.itemFailed as number) >= 1);
    const q = queueOf(core, v.identityId);
    assert.equal(q.length, 1);
    assert.equal(q[0].state, 'pending');
    // worker 已领取旧失败工作（running 不被前台 settle 吞掉）。
    core.db.run(`UPDATE maintenance_queue SET state='running',claimed_by='worker-fa7',
      claim_token='token-fa7',lease_until_ms=?,restore_epoch=? WHERE id=?`,
      expiry + 3600000, core.store.restoreEpoch(), q[0].id);
    // 重试期间前台补足支持变版：以新源替换到期源，revision 推进。
    const [e3] = seed(core, ['我每周游泳fa7次']);
    const m3 = fact(core, 'swim_fa7', '用户每周游泳fa7次', e3, '我每周游泳fa7次');
    const refill = submit(core, { topicKey: `health_${v.tag}`, text: `用户健康习惯${v.tag}号`,
      sources: [sup(v.m2), sup(m3)],
      evidenceRefs: [ev(v.e2, `我饮食清淡${v.tag}号`), ev(e3, '我每周游泳fa7次')] },
    expiry + 2000);
    assert.equal(refill.state, 'active');
    assert.equal(refill.revision, 2);
    const genNew = genOf(core, v.identityId);
    assert.equal(queueOf(core, v.identityId)[0].state, 'running',
      '旧失败工作未被变版静默吞掉');
    // 旧领取完成：目标代次已移动 -> requeued 复验，零降级效果。
    const item = { id: q[0].id, identity_id: v.identityId, kind: 'verify_consolidation',
      target_generation: q[0].target_generation, attempts: q[0].attempts };
    const outcome = completeClaimedMaintenance(
      core.db, core.store, item, 'token-fa7', expiry + 3000);
    assert.equal(outcome, 'requeued');
    assert.equal(stateOf(core, v.identityId), 'active');
    assert.equal(genOf(core, v.identityId), genNew);
    assert.equal(getMemory(core.db, v.memoryId)!.revision, 2);
    const q2 = queueOf(core, v.identityId);
    assert.equal(q2[0].state, 'pending');
    assert.equal(q2[0].target_generation, genNew, '复验目标推进到新代次');
    // 复验轮：新 revision 支持充足 -> done，状态/代次/revision 稳定。
    runMaintenance(core.db, core.store, POLICY, expiry + 4000);
    runMaintenance(core.db, core.store, POLICY, expiry + 5000);
    assert.equal(queueOf(core, v.identityId)[0].state, 'done');
    assert.equal(stateOf(core, v.identityId), 'active');
    assert.equal(genOf(core, v.identityId), genNew);
    assert.equal(getMemory(core.db, v.memoryId)!.revision, 2);
    assert.equal(eligible(core, v.memoryId, expiry + 5000), true);
  } finally { core.close(); removeRoot(root); }
});

test('FA-W13-8 旧声明×回放：真实 Rework4 旧库 legacy 不确认，精确重放不复活，补齐恢复', (t) => {
  // 真实旧制品：Rework4 dist 写库（plain observation_dependency，无 v2 声明）。
  const oldApp = join(__dirname, '..', '..', '..', '..', '..', '..', '..',
    'umcm_m42_rework5_work', 'baseline_project', 'UMCM_S5_交付包', 'app');
  if (!existsSync(join(oldApp, 'dist', 'src', 'core', 'observation.js'))) {
    t.skip(`旧制品树不存在：${oldApp}`);
    return;
  }
  const pkg = JSON.parse(readFileSync(join(oldApp, 'package.json'), 'utf8')) as
    { version: string };
  assert.equal(pkg.version, '2.1.0-s5-m4.2-rework4', '旧库必须由真实 Rework4 制品写出');
  const req = createRequire(__filename);
  const oldDist = join(oldApp, 'dist');
  const oh = req(join(oldDist, 'tests', 'helpers.js')) as typeof import('../helpers');
  const { ingestBatch: oldIngest } = req(join(oldDist, 'src', 'core', 'ingest.js')) as
    typeof import('../../src/core/ingest');
  const { parseBatch: oldParseBatch } = req(join(oldDist, 'src', 'contracts', 'events.js')) as
    typeof import('../../src/contracts/events');
  const { parseCollaborativeBatch: oldParseCollab } =
    req(join(oldDist, 'src', 'contracts', 'collaborative.js')) as
    typeof import('../../src/contracts/collaborative');
  const { applyCollaborativeBatchSafe: oldApply } =
    req(join(oldDist, 'src', 'core', 'collaborative.js')) as
    typeof import('../../src/core/collaborative');
  const oldObs = req(join(oldDist, 'src', 'core', 'observation.js')) as
    typeof import('../../src/core/observation');

  const root = tempRoot();
  const now = Date.now();
  let core = oh.openCore(root) as Core;
  let input: Record<string, unknown>;
  let memoryId = ''; let identityId = '';
  try {
    core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
    const r = oldIngest(core.db, core.store, oldParseBatch(oh.batch(SRC, CONV, [
      oh.envelope(SRC, CONV, { eventKey: 'old-k1', text: '我每周跑步三次',
        actor: 'human' as never, occurredAtMs: now - 86400000 }),
      oh.envelope(SRC, CONV, { eventKey: 'old-k2', text: '我饮食偏清淡少油',
        actor: 'human' as never, occurredAtMs: now - 86300000 }),
    ])));
    const [e1, e2] = r.committed.map((c) => c.eventId as number);
    const oldFact = (subject: string, text: string, eventId: number, quote: string) => {
      const x = oldApply(core.db, core.store, oldParseCollab({
        protocolVersion: 1, batchId: `old-${subject}`, sourceId: SRC,
        restoreEpoch: core.store.restoreEpoch(),
        operations: [{ opId: 'o1', action: 'create', kind: 'fact', scope: 'global',
          scopeId: '*', subjectKey: subject, text, reason: 'seed',
          evidenceRefs: [{ eventId, quote, role: 'direct' }] }],
      }), ON);
      assert.equal(x.results[0].outcome, 'applied', JSON.stringify(x));
      return x.results[0].memoryId as string;
    };
    const m1 = oldFact('exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = oldFact('diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    input = { scope: 'global', scopeId: '*', topicKey: 'health_habit',
      facetKey: 'exercise_diet', granularity: 'aspect', kind: 'fact',
      text: '用户保持运动与清淡饮食的健康习惯', keywords: ['健康'],
      requiredAspects: ['exercise', 'diet'],
      sources: [sup(m1, { aspects: ['exercise'] }), sup(m2, { aspects: ['diet'] })],
      evidenceRefs: [ev(e1, '我每周跑步三次'), ev(e2, '我饮食偏清淡少油')],
      reason: 'rw4', sourceId: SRC, operationId: 'rw4-op-fa8',
      restoreEpoch: core.store.restoreEpoch() };
    const a = oldObs.submitObservation(core.db, core.store, input as never, now);
    assert.equal(a.state, 'active', '旧版当时确认该归纳');
    memoryId = a.memoryId as string; identityId = a.identityId as string;
    const notes = core.db.all<{ note: string }>(
      'SELECT note FROM memory_version_links WHERE from_memory_id=?', memoryId);
    assert.ok(notes.length >= 2);
    assert.ok(notes.every((n) => n.note === 'observation_dependency'),
      '旧库依赖声明为 plain legacy 格式');
  } finally { core.close(); }

  core = openCore(root); try {
    // Rework6 打开旧库：legacy 不确认（读路径即时）。
    const verdict = observationCurrentVerdict(
      core.db, core.store, getMemory(core.db, memoryId)!, now);
    assert.equal(verdict.eligible, false);
    assert.equal(verdict.reason, 'observation_declaration_unproven');
    const gen0 = genOf(core, identityId);
    // 旧请求精确重放：返回历史结果，当前投影不确认，不推进代次。
    const replay1 = submitObservation(core.db, core.store,
      { ...input!, restoreEpoch: core.store.restoreEpoch() } as never, now + 1000);
    assert.equal(replay1.outcome, 'replayed');
    assert.equal(replay1.historicalState, 'active');
    assert.equal(replay1.eligible, false);
    assert.equal((replay1.support as { declarationState: string }).declarationState,
      'legacy_undeclared');
    assert.equal(genOf(core, identityId), gen0);
    // 维护收敛持久状态后再次精确重放：不复活 active。
    runMaintenance(core.db, core.store, POLICY, now + 2000);
    assert.equal(stateOf(core, identityId), 'pending_verification');
    const gen1 = genOf(core, identityId);
    const replay2 = submitObservation(core.db, core.store,
      { ...input!, restoreEpoch: core.store.restoreEpoch() } as never, now + 3000);
    assert.equal(replay2.outcome, 'replayed');
    assert.equal(replay2.historicalState, 'active');
    assert.equal(replay2.state, 'pending_verification');
    assert.equal(replay2.eligible, false);
    assert.equal(stateOf(core, identityId), 'pending_verification');
    assert.equal(genOf(core, identityId), gen1);
    // 前台补齐完整声明（新 operationId）恢复确认，写 v2 声明。
    const refill = submitObservation(core.db, core.store,
      { ...input!, operationId: 'rw6-refill-fa8',
        restoreEpoch: core.store.restoreEpoch() } as never, now + 4000);
    assert.equal(refill.state, 'active');
    assert.equal(refill.revision, 2);
    assert.equal(eligible(core, memoryId, now + 4000), true);
    const notes2 = core.db.all<{ note: string }>(
      `SELECT note FROM memory_version_links
       WHERE from_memory_id=? AND from_revision=2 AND link_kind='derived_from'`, memoryId);
    assert.ok(notes2.length >= 2);
    assert.ok(notes2.every((n) => n.note.startsWith('observation_dependency:v2:')));
  } finally { core.close(); removeRoot(root); }
});

test('FA-W13-9 generation 移动：源变版后旧队列项复验不应用到新版，补齐后稳定', () => {
  const root = tempRoot(); const core = openCore(root); try {
    const now = Date.now(); const expiry = now + 5000;
    const v = expiryVictim(core, 'fa9', expiry, now);
    const gen0 = genOf(core, v.identityId);
    // 旧失败工作：降级失败一次登记 pending 重试，目标代次 gen0。
    let armed = true;
    const disarm = inject(core, (sql, args) => {
      if (armed && isStateWriteFor(sql, args, v.identityId)) {
        armed = false; return 'injected_once';
      }
      return null;
    });
    runMaintenance(core.db, core.store, POLICY, expiry + 1000);
    disarm();
    const q0 = queueOf(core, v.identityId);
    assert.equal(q0.length, 1);
    assert.equal(q0[0].state, 'pending');
    // 同轮 due 循环已领取重试并复验降级（必需源到期 -> 支持不足），
    // 队列因代次移动 requeue 待下一轮确认。
    assert.equal(stateOf(core, v.identityId), 'insufficient_support');
    const genRetry = genOf(core, v.identityId);
    assert.equal(genRetry, gen0 + 1);
    assert.equal(q0[0].target_generation, genRetry);
    // 源变版（correct m2）推进代次并同步降级；旧队列项去重合并、目标代次前移。
    const [e3] = seed(core, ['我睡眠通常七小时fa9']);
    const corr = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: `b${seq++}`, sourceId: SRC,
      restoreEpoch: core.store.restoreEpoch(),
      operations: [{ opId: 'o1', action: 'correct', targetId: v.m2, expectedRevision: 1,
        scope: 'global', scopeId: '*', text: '用户饮食已改为重油重盐', reason: 'correction',
        evidenceRefs: [{ eventId: e3, quote: '我睡眠通常七小时fa9', role: 'correction' }] }],
    }), ON);
    assert.equal(corr.results[0].outcome, 'applied', JSON.stringify(corr));
    assert.equal(stateOf(core, v.identityId), 'pending_verification',
      '源变版同步传播为待核验');
    assert.equal(genOf(core, v.identityId), genRetry + 1, '源变版恰推进一代');
    const q1 = queueOf(core, v.identityId);
    assert.equal(q1.length, 1, '旧队列项去重合并，不新增行');
    assert.equal(q1[0].id, q0[0].id);
    assert.equal(q1[0].target_generation, genRetry + 1);
    // 维护复验旧队列项：不重复降级、不推进代次，转 awaiting_foreground。
    runMaintenance(core.db, core.store, POLICY, expiry + 2000);
    assert.equal(queueOf(core, v.identityId)[0].state, 'awaiting_foreground');
    assert.equal(genOf(core, v.identityId), genRetry + 1);
    assert.equal(eligible(core, v.memoryId, expiry + 2000), false);
    // 前台以新支持补齐变版：新 revision 确认，旧队列项 settle done。
    const [e4, e5] = seed(core, ['我每周游泳fa9次', '我饮食清淡fa9新号']);
    const m4 = fact(core, 'swim_fa9', '用户每周游泳fa9次', e4, '我每周游泳fa9次');
    const m5 = fact(core, 'diet_fa9new', '用户饮食清淡fa9新号', e5, '我饮食清淡fa9新号');
    const refill = submit(core, { topicKey: `health_${v.tag}`, text: `用户健康习惯${v.tag}号`,
      sources: [sup(m4), sup(m5)],
      evidenceRefs: [ev(e4, '我每周游泳fa9次'), ev(e5, '我饮食清淡fa9新号')] },
    expiry + 3000);
    assert.equal(refill.state, 'active');
    assert.equal(refill.revision, 2);
    assert.equal(queueOf(core, v.identityId)[0].state, 'done');
    const genNew = genOf(core, v.identityId);
    // 后续维护不把旧工作效果应用到新版：状态/代次/revision 稳定且确认。
    runMaintenance(core.db, core.store, POLICY, expiry + 4000);
    runMaintenance(core.db, core.store, POLICY, expiry + 5000);
    assert.equal(stateOf(core, v.identityId), 'active');
    assert.equal(genOf(core, v.identityId), genNew);
    assert.equal(getMemory(core.db, v.memoryId)!.revision, 2);
    assert.equal(eligible(core, v.memoryId, expiry + 5000), true);
  } finally { core.close(); removeRoot(root); }
});
