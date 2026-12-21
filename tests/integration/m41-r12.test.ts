import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { UmcmError } from '../../src/contracts/errors';
import {
  applyCollaborativeBatchSafe, collaborativeReceiptPage,
} from '../../src/core/collaborative';
import { requestHash } from '../../src/core/memory';
import { createBackup, restoreBackup, verifyBackup } from '../../src/runtime/backup';

/**
 * R12 历史批量回执兼容（仓内回归）。
 * 仓内构造旧格式哈希：以 requestHash(batch 含 restoreEpoch) 写回
 * mutations.request_sha256，模拟 Hotfix2 及以前的持久记录；真实旧程序
 * 生成旧库 + 正式备份恢复的验收在外部 harness（evidence/r12-harness.mjs），
 * 本文件不替代真实旧数据验收。
 */

const SRC = 'm41r12-src';
const CONV = 'c1';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};

function seed(core: Core, events: { key: string; text: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, events.map((e) =>
    envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: 'human' as const })))));
  return r.committed.map((c) => c.eventId as number);
}

function parsedBatch(core: Core, batchId: string, operations: unknown[], epoch?: string) {
  return parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC,
    restoreEpoch: epoch ?? core.store.restoreEpoch(), operations,
  });
}

function manage(core: Core, batchId: string, operations: unknown[],
  ctx: { onCommitted?: (ids: string[]) => void } = {}, epoch?: string) {
  return applyCollaborativeBatchSafe(core.db, core.store, parsedBatch(core, batchId, operations, epoch), ON, ctx);
}

function createOp(opId: string, subject: string, text: string, eventId: number, quote: string) {
  return {
    opId, action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: subject,
    text, reason: 'explicit', evidenceRefs: [{ eventId, quote, role: 'direct' }],
  };
}

type MutationRow = { request_sha256: string; receipt_json: string; action: string };
const mutationOf = (core: Core, batchId: string) =>
  core.db.get<MutationRow>(
    'SELECT request_sha256, receipt_json, action FROM mutations WHERE source_id=? AND operation_id=?', SRC, batchId);

/** 把已提交批次的持久哈希改写为旧格式（含写入时代次），返回旧/新哈希。 */
function toLegacyHash(core: Core, batchId: string, operations: unknown[]): { legacy: string; current: string } {
  const parsed = parsedBatch(core, batchId, operations);
  const legacy = requestHash(parsed);
  const current = requestHash({ ...parsed, restoreEpoch: undefined });
  assert.notEqual(legacy, current, '旧格式哈希（含 epoch）应不同于内容哈希');
  assert.equal(mutationOf(core, batchId)?.request_sha256, current, '新程序写入的应为内容哈希');
  core.db.run('UPDATE mutations SET request_sha256=? WHERE source_id=? AND operation_id=?', legacy, SRC, batchId);
  return { legacy, current };
}

function snapshot(core: Core) {
  const n = (sql: string) => core.db.get<{ n: number }>(sql)?.n ?? -1;
  return {
    memories: n('SELECT COUNT(*) n FROM memories'),
    memoryRevisions: n('SELECT COUNT(*) n FROM memory_revisions'),
    evidenceGroups: n('SELECT COUNT(*) n FROM memory_evidence_groups'),
    evidenceMembers: n('SELECT COUNT(*) n FROM memory_evidence_members'),
    memorySources: n('SELECT COUNT(*) n FROM memory_sources'),
    mutations: n('SELECT COUNT(*) n FROM mutations'),
    globalRevision: core.store.memoryRevision(),
    maxObjectRevision: n('SELECT COALESCE(MAX(revision),0) n FROM memories'),
  };
}

/** 正式备份恢复（与 Hotfix3 C05/C08 同路径）：关闭→备份→恢复切换→重开。 */
function backupRestore(core: Core, root: string): Core {
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-r12-bk-'));
  try {
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });
    assert.equal(verifyBackup(backupDir).ok, true);
    const intoDir = `${root}.restore-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const report = restoreBackup({
      backupDir, intoDir, liveDataRoot: root,
      switchDataRoot: true, acceptUnverifiedControls: true, nowMs: Date.now(),
    });
    assert.equal(report.switched, true);
    return openCore(root);
  } finally {
    removeRoot(backupDir);
  }
}

test('R12 旧格式哈希原代次重放触发规范化：哈希更新、回执/对象不变、无通知不推进', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '用户住在杭州' }]);
    const ops = [createOp('o1', 'city', '用户住在杭州', e1, '用户住在杭州')];
    const created = manage(core, 'r12-b1', ops);
    const memoryId = created.results[0].memoryId as string;
    const { legacy, current } = toLegacyHash(core, 'r12-b1', ops);
    const receiptBefore = mutationOf(core, 'r12-b1')?.receipt_json;
    const before = snapshot(core);
    const notes: string[][] = [];
    const replay = manage(core, 'r12-b1', ops, { onCommitted: (ids) => notes.push([...ids]) });
    assert.equal(replay.replayed, true);
    assert.equal(replay.committed, true);
    assert.equal(replay.results[0].memoryId, memoryId);
    assert.equal(replay.results[0].revision, 1);
    const row = mutationOf(core, 'r12-b1');
    assert.equal(row?.request_sha256, current, '规范化为不含 epoch 的内容哈希');
    assert.notEqual(row?.request_sha256, legacy);
    assert.equal(row?.receipt_json, receiptBefore, '原回执逐字保留');
    assert.deepEqual(snapshot(core), before, '记忆/修订/证据/mutations/全局修订均不变');
    assert.equal(notes.length, 0, '重放不通知');
    // 规范化后再重放仍幂等，哈希保持内容哈希
    const again = manage(core, 'r12-b1', ops, { onCommitted: (ids) => notes.push([...ids]) });
    assert.equal(again.replayed, true);
    assert.equal(mutationOf(core, 'r12-b1')?.request_sha256, current);
    assert.deepEqual(snapshot(core), before);
    assert.equal(notes.length, 0);
  } finally { core.close(); removeRoot(root); }
});

test('R12 规范化后正式备份恢复换代次：当前代次重放成功，连续两次恢复稳定', () => {
  const root = tempRoot(); let core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '用户喜欢龙井茶' }]);
    const ops = [createOp('o1', 'tea', '用户喜欢龙井茶', e1, '用户喜欢龙井茶')];
    const created = manage(core, 'r12-b2', ops);
    const memoryId = created.results[0].memoryId as string;
    const { current } = toLegacyHash(core, 'r12-b2', ops);
    const epoch0 = core.store.restoreEpoch();
    // 原代次先验证 → 规范化
    assert.equal(manage(core, 'r12-b2', ops).replayed, true);
    assert.equal(mutationOf(core, 'r12-b2')?.request_sha256, current);
    const receiptBefore = mutationOf(core, 'r12-b2')?.receipt_json;
    // 第一次正式恢复：新代次重放
    core = backupRestore(core, root);
    const epoch1 = core.store.restoreEpoch();
    assert.notEqual(epoch1, epoch0, '恢复生成新代次');
    const before1 = snapshot(core);
    const notes: string[][] = [];
    const replay1 = manage(core, 'r12-b2', ops, { onCommitted: (ids) => notes.push([...ids]) });
    assert.equal(replay1.replayed, true, '规范化记录恢复后可按当前代次重放');
    assert.equal(replay1.results[0].memoryId, memoryId);
    assert.equal(mutationOf(core, 'r12-b2')?.request_sha256, current, '已确认身份不丢失');
    assert.equal(mutationOf(core, 'r12-b2')?.receipt_json, receiptBefore);
    assert.deepEqual(snapshot(core), before1);
    assert.equal(notes.length, 0);
    // 第二次正式恢复：仍稳定
    core = backupRestore(core, root);
    assert.notEqual(core.store.restoreEpoch(), epoch1);
    const before2 = snapshot(core);
    const replay2 = manage(core, 'r12-b2', ops);
    assert.equal(replay2.replayed, true, '连续恢复后仍可重放');
    assert.equal(replay2.results[0].memoryId, memoryId);
    assert.deepEqual(snapshot(core), before2);
    const page = collaborativeReceiptPage(core.db, core.store, { batchId: 'r12-b2', sourceId: SRC }, ON);
    assert.equal(page.results[0].memoryId, memoryId);
  } finally { try { core.close(); } catch { /* 已关闭 */ } removeRoot(root); }
});

test('R12 不可验证旧记录（未重放先恢复）：OPERATION_CONFLICT 明示无法确认/只读，数据不变、回执可查', () => {
  const root = tempRoot(); let core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '用户养了一只橘猫' }]);
    const ops = [createOp('o1', 'cat', '用户养了一只橘猫', e1, '用户养了一只橘猫')];
    const created = manage(core, 'r12-b3', ops);
    const memoryId = created.results[0].memoryId as string;
    const { legacy } = toLegacyHash(core, 'r12-b3', ops);
    const receiptBefore = mutationOf(core, 'r12-b3')?.receipt_json;
    // 未在原代次重放，直接正式备份恢复至新代次
    core = backupRestore(core, root);
    const before = snapshot(core);
    const notes: string[][] = [];
    let caught: unknown;
    try {
      manage(core, 'r12-b3', ops, { onCommitted: (ids) => notes.push([...ids]) });
    } catch (err) { caught = err; }
    assert.ok(caught instanceof UmcmError, '应抛 UmcmError');
    assert.equal((caught as UmcmError).code, 'OPERATION_CONFLICT');
    assert.equal((caught as UmcmError).detail, 'historical_receipt_identity_unverifiable');
    assert.match((caught as UmcmError).message, /无法确认/);
    assert.match((caught as UmcmError).message, /只读/);
    assert.doesNotMatch((caught as UmcmError).message, /不同业务内容已确认|内容不同，已/);
    // 数据完全不变：不重跑、不删旧记录、不改哈希
    assert.deepEqual(snapshot(core), before);
    assert.equal(notes.length, 0);
    assert.equal(mutationOf(core, 'r12-b3')?.request_sha256, legacy, '不可验证记录哈希原样保留');
    assert.equal(mutationOf(core, 'r12-b3')?.receipt_json, receiptBefore);
    // 只读回执仍可查
    const page = collaborativeReceiptPage(core.db, core.store, { batchId: 'r12-b3', sourceId: SRC }, ON);
    assert.equal(page.results.length, 1);
    assert.equal(page.results[0].memoryId, memoryId);
    assert.deepEqual(snapshot(core), before, '只读查询无副作用');
    // 再次恢复后仍为同一只读限制（稳定，不因恢复丢失/误判）
    core = backupRestore(core, root);
    assert.throws(
      () => manage(core, 'r12-b3', ops),
      (err: unknown) => err instanceof UmcmError && err.code === 'OPERATION_CONFLICT'
        && err.detail === 'historical_receipt_identity_unverifiable',
    );
    assert.equal(collaborativeReceiptPage(core.db, core.store, { batchId: 'r12-b3', sourceId: SRC }, ON)
      .results[0].memoryId, memoryId);
  } finally { try { core.close(); } catch { /* 已关闭 */ } removeRoot(root); }
});

test('R12 同 batchId 不同内容冲突：已确认身份与不可验证身份均拒绝且不产生业务变化', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '用户住在杭州' }, { key: 'k2', text: '用户住在苏州' },
    ]);
    const ops = [createOp('o1', 'city', '用户住在杭州', e1, '用户住在杭州')];
    const created = manage(core, 'r12-b4', ops);
    const memoryId = created.results[0].memoryId as string;
    toLegacyHash(core, 'r12-b4', ops);
    // 先原代次验证规范化，身份已确认
    assert.equal(manage(core, 'r12-b4', ops).replayed, true);
    const before = snapshot(core);
    const notes: string[][] = [];
    const different = [createOp('o1', 'city2', '用户住在苏州', e2, '用户住在苏州')];
    assert.throws(
      () => manage(core, 'r12-b4', different, { onCommitted: (ids) => notes.push([...ids]) }),
      (err: unknown) => err instanceof UmcmError && err.code === 'OPERATION_CONFLICT',
    );
    assert.deepEqual(snapshot(core), before, '不同内容冲突无业务变化');
    assert.equal(notes.length, 0);
    // 原内容仍可重放（冲突不破坏已确认身份）
    const replay = manage(core, 'r12-b4', ops);
    assert.equal(replay.replayed, true);
    assert.equal(replay.results[0].memoryId, memoryId);
    // 不可验证身份下不同内容同样不得重跑
    const ops2 = [createOp('o1', 'city2', '用户住在苏州', e2, '用户住在苏州')];
    manage(core, 'r12-b5', ops2);
    toLegacyHash(core, 'r12-b5', ops2);
    core.store.bumpRestoreEpoch();
    const before2 = snapshot(core);
    assert.throws(
      () => manage(core, 'r12-b5', ops),
      (err: unknown) => err instanceof UmcmError && err.code === 'OPERATION_CONFLICT'
        && err.detail === 'historical_receipt_identity_unverifiable',
    );
    assert.deepEqual(snapshot(core), before2, '不可验证时不同内容不重跑');
  } finally { core.close(); removeRoot(root); }
});

test('R12 旧代次/缺失代次证据请求拒绝（EPOCH_MISMATCH），只读回执不受影响', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '用户住在杭州' }]);
    const ops = [createOp('o1', 'city', '用户住在杭州', e1, '用户住在杭州')];
    const created = manage(core, 'r12-b6', ops);
    const memoryId = created.results[0].memoryId as string;
    const { legacy } = toLegacyHash(core, 'r12-b6', ops);
    const before = snapshot(core);
    // 历史代次不得作为当前执行依据
    assert.throws(
      () => manage(core, 'r12-b6', ops, {}, 'stale-epoch-from-before-restore'),
      (err: unknown) => err instanceof UmcmError && err.code === 'EPOCH_MISMATCH',
    );
    // 缺失代次的带证据请求同样拒绝
    assert.throws(
      () => applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
        protocolVersion: 1, batchId: 'r12-b6', sourceId: SRC, operations: ops,
      }), ON),
      (err: unknown) => err instanceof UmcmError && err.code === 'EPOCH_MISMATCH',
    );
    assert.deepEqual(snapshot(core), before, '代次拒绝无副作用（含未规范化）');
    assert.equal(mutationOf(core, 'r12-b6')?.request_sha256, legacy);
    // 只读回执不受代次拒绝影响
    const page = collaborativeReceiptPage(core.db, core.store, { batchId: 'r12-b6', sourceId: SRC }, ON);
    assert.equal(page.results[0].memoryId, memoryId);
    // 当前代次重放仍可完成规范化（前置拒绝未破坏记录）
    assert.equal(manage(core, 'r12-b6', ops).replayed, true);
    assert.notEqual(mutationOf(core, 'r12-b6')?.request_sha256, legacy);
  } finally { core.close(); removeRoot(root); }
});

test('R12 新格式 v3 记录正式恢复后重放不退化且哈希不再次迁移', () => {
  const root = tempRoot(); let core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '用户每周跑步三次' }]);
    const ops = [createOp('o1', 'run', '用户每周跑步三次', e1, '用户每周跑步三次')];
    const created = manage(core, 'r12-b7', ops);
    const memoryId = created.results[0].memoryId as string;
    const hashBefore = mutationOf(core, 'r12-b7')?.request_sha256;
    const receiptBefore = mutationOf(core, 'r12-b7')?.receipt_json;
    core = backupRestore(core, root);
    const before = snapshot(core);
    const notes: string[][] = [];
    const replay = manage(core, 'r12-b7', ops, { onCommitted: (ids) => notes.push([...ids]) });
    assert.equal(replay.replayed, true);
    assert.equal(replay.results[0].memoryId, memoryId);
    assert.equal(mutationOf(core, 'r12-b7')?.request_sha256, hashBefore, '新格式哈希不再次迁移');
    assert.equal(mutationOf(core, 'r12-b7')?.receipt_json, receiptBefore);
    assert.deepEqual(snapshot(core), before);
    assert.equal(notes.length, 0);
  } finally { try { core.close(); } catch { /* 已关闭 */ } removeRoot(root); }
});
