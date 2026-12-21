/**
 * HF21-04/05 统一状态快照与 flush 所有权：
 * - writer/同步 save/force flush checkpoint 共用同一同步快照捕获，
 *   头/正文/SHA/身份同代；只发布已真实落盘且身份仍允许恢复的
 *   checkpoint，identity 变化跳过旧代次、首次新身份不受 60s 节流；
 * - 失败保留原件与 pending/dirty 可观察，flush 不报全成功；
 * - _flushUrgent 只由 flush 增减（并发/超时/失败各释放一次、永不负）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, writeFileSync,
} from 'node:fs';
import * as io from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { AdapterState } from '../lib/state.js';

const silent = { info() {}, warn() {}, error() {} };
const dir = () => mkdtempSync(join(tmpdir(), 'hf21-04-05-'));
const opts = (d, over = {}) => ({
  dir: d, logger: silent, saveCoalesceMs: 5, checkpointMinIntervalMs: 60_000, ...over,
});
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
function assertCheckpointConsistent(s, label = '') {
  const cp = readJson(s.checkpointFile);
  assert.equal(cp.sourceId, cp.state.sourceId, label);
  assert.equal(cp.coreDbId ?? null, cp.state.coreDbId ?? null, label);
  assert.equal(cp.coreRestoreEpoch ?? null, cp.state.coreRestoreEpoch ?? null, label);
  const digest = createHash('sha256').update(JSON.stringify(cp.state), 'utf8').digest('hex');
  assert.equal(cp.stateSha256, digest, label);
  return cp;
}
async function waitFor(fn, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

test('HF21-04a 原探针竞态：rename 前 identity A→B，checkpoint 头/正文同为 B 且不节流首次 B', async () => {
  const d = dir();
  let unblock; let entered;
  const wait = new Promise((r) => { unblock = r; });
  const started = new Promise((r) => { entered = r; });
  let calls = 0;
  const s = new AdapterState(opts(d, {
    sourceId: 'hf21-src', saveCoalesceMs: 20,
    io: {
      ...io,
      writeFile: async (...a) => {
        calls += 1;
        await io.writeFile(...a);
        if (calls === 1) { entered(); await wait; }
      },
    },
  }));
  s.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
  await Promise.race([started, sleep(1000).then(() => { throw new Error('no writer'); })]);
  s.reconcileIdentity({ dbId: 'db-b', restoreEpoch: 'epoch-b' });
  unblock();
  await waitFor(() => s.stats.writes >= 2 && !s.dirty, 'B 落盘');
  const active = readJson(s.file);
  assert.equal(active.coreDbId, 'db-b');
  const cp = assertCheckpointConsistent(s);
  assert.equal(cp.coreDbId, 'db-b');
  assert.equal(cp.state.coreDbId, 'db-b');
  assert.equal(cp.state.coreRestoreEpoch, 'epoch-b');
  assert.equal(s.stats.checkpointWrites, 1, 'A 旧代次 checkpoint 被跳过，只写 B');
  assert.equal(s._checkpointPending, false);
  assert.equal(s._flushUrgent, 0);
});

test('HF21-04b active 损坏后合法 checkpoint 恢复进对账、原件保留；旧身份不复活', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'hf21-src' }));
  s.reconcileIdentity({ dbId: 'db-b', restoreEpoch: 'epoch-b' });
  s.applyReceipt('c1', [{ seq: 0, status: 'ingested', eventId: 1, eventKey: 'k0', human: true }],
    { dbId: 'db-b', restoreEpoch: 'epoch-b' });
  const flushed = await s.flush();
  assert.equal(flushed.flushed, true);
  assertCheckpointConsistent(s);
  writeFileSync(s.file, '{broken');
  const r = new AdapterState(opts(d, { sourceId: 'hf21-src' }));
  assert.equal(r.recoveredFromCheckpoint, true);
  assert.equal(r.sourceId, 'hf21-src');
  assert.equal(r.coreIdentity.dbId, 'db-b');
  assert.equal(r.syncStateValid('c1'), false, '恢复后 ACK 须对账，不复用旧 ACK');
  assert.equal(r.hasPendingReconcile(), true);
  const preserved = readdirSync(d).filter((n) => n.startsWith('state.json.corrupt-'));
  assert.equal(preserved.length, 1);
  assert.equal(readFileSync(join(d, preserved[0]), 'utf8'), '{broken');
  await r.flush();
  assert.equal(r._flushUrgent, 0);

  // 坏原件可读身份为 B、checkpoint 为 A：拒绝恢复旧身份，原件逐字节保留。
  const d2 = dir();
  const a = new AdapterState(opts(d2, { sourceId: 'hf21-src2' }));
  a.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
  await a.flush();
  const cpBytes = readFileSync(a.checkpointFile);
  const damagedB = JSON.stringify({
    v: 1, sourceId: 'hf21-src2', coreDbId: 'db-b', coreRestoreEpoch: 'epoch-b',
    conversations: 'bad', humanFingerprints: {},
  });
  writeFileSync(a.file, damagedB);
  const r2 = new AdapterState(opts(d2, { sourceId: 'hf21-src2' }));
  assert.equal(r2.stateUnavailable, true);
  assert.equal(r2.recoveredFromCheckpoint, false);
  assert.equal(readFileSync(a.file, 'utf8'), damagedB, '原件保留');
  assert.deepEqual(readFileSync(a.checkpointFile), cpBytes, 'checkpoint 原件保留');
});

test('HF21-04c generation 更新同身份：旧快照 checkpoint 一致、pending、force 刷新；同 SHA 去重', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'hf21-gen' }));
  s.setRegistered({ marker: 'g1' });
  await s.flush();
  assert.equal(assertCheckpointConsistent(s).state.registered.marker, 'g1');
  const writesAfterFirst = s.stats.checkpointWrites;
  // 无变化 flush 去重，不重写 checkpoint。
  await s.flush();
  assert.equal(s.stats.checkpointWrites, writesAfterFirst);
  assert.equal(s._flushUrgent, 0);
  // 同身份新 generation：普通 writer 受节流，pending 可观察。
  s.setRegistered({ marker: 'g2' });
  await waitFor(() => !s.dirty && s.persistedGeneration === s.generation, 'g2 active 落盘');
  assert.equal(readJson(s.file).registered.marker, 'g2');
  assert.equal(assertCheckpointConsistent(s).state.registered.marker, 'g1', '节流期 checkpoint 仍为一致旧快照');
  assert.equal(s._checkpointPending, true);
  assert.equal(s.health().checkpointPending, true);
  // force flush 用已落盘快照刷新。
  const r = await s.flush();
  assert.equal(r.flushed, true);
  assert.equal(r.checkpointPending, false);
  assert.equal(assertCheckpointConsistent(s).state.registered.marker, 'g2');
  assert.equal(s._flushUrgent, 0);
});

test('HF21-04d checkpoint interval 到期定时调度清 pending（无需 flush）', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'hf21-int', checkpointMinIntervalMs: 80 }));
  s.setRegistered({ marker: 'i1' });
  await s.flush();
  s.setRegistered({ marker: 'i2' });
  await waitFor(() => !s.dirty, 'i2 落盘');
  assert.equal(s._checkpointPending, true);
  await waitFor(() => s._checkpointPending === false, 'interval 到期 checkpoint', 3000);
  assert.equal(assertCheckpointConsistent(s).state.registered.marker, 'i2');
});

test('HF21-04e 同步 save 身份切换首次 B 不受节流；save 不触碰 _flushUrgent', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'hf21-save', saveCoalesceMs: 60_000 }));
  s.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
  assert.equal(s.save(), true);
  assert.equal(assertCheckpointConsistent(s).state.coreDbId, 'db-a');
  s.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-b' }); // 仅 epoch 变化
  // 模拟 flush 拥有的计数：save 成功分支不得重置。
  s._flushUrgent = 1;
  assert.equal(s.save(), true);
  assert.equal(s._flushUrgent, 1, 'HF21-05 save 不得重置 flush 计数');
  s._flushUrgent = 0;
  const cp = assertCheckpointConsistent(s);
  assert.equal(cp.state.coreRestoreEpoch, 'epoch-b', '首次新代次 checkpoint 不受 60s 节流');
  assert.equal(s._checkpointPending, false);
});

test('HF21-04f checkpoint 写故障：原件保留、pending/错误可观察、flush 不报全成功、定时重试恢复', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, {
    sourceId: 'hf21-cpfail', saveRetryMinMs: 30, saveRetryMaxMs: 30,
  }));
  mkdirSync(s.checkpointFile); // rename 目标为目录 -> checkpoint 写失败
  const r = await s.flush();
  assert.equal(r.flushed, false);
  assert.equal(r.reason, 'checkpoint_failed');
  assert.equal(r.dirty, false, 'active 已落盘');
  assert.equal(r.checkpointPending, true);
  assert.ok(r.error);
  assert.equal(s.health().checkpointPending, true);
  assert.ok(s.health().checkpointError);
  assert.equal(s._flushUrgent, 0);
  assert.ok(existsSync(s.file), 'active 原件保留');
  // 故障消除后有界定时重试自动建 checkpoint。
  rmSync(s.checkpointFile, { recursive: true, force: true });
  await waitFor(() => s._checkpointPending === false && existsSync(s.checkpointFile),
    'checkpoint 定时重试', 3000);
  assertCheckpointConsistent(s);
  const r2 = await s.flush();
  assert.equal(r2.flushed, true);
  assert.equal(s._flushUrgent, 0);
});

test('HF21-04g active 写故障：dirty 保留、checkpoint 原件不变、flush write_failed、恢复后成功', async () => {
  const d = dir();
  let failRename = false;
  const s = new AdapterState(opts(d, {
    sourceId: 'hf21-afail', saveRetryMinMs: 60_000, saveRetryMaxMs: 60_000,
    io: {
      ...io,
      // HF22：正式发布改同步发布段，故障注入点适配为 beforePublish
      // （发布前失败断言不变：write_failed/dirty 保留/原件不变）。
      beforePublish: async () => {
        if (failRename) throw Object.assign(new Error('io'), { code: 'EIO' });
      },
    },
  }));
  await s.flush();
  const cpBytes = readFileSync(s.checkpointFile);
  const activeBytes = readFileSync(s.file);
  failRename = true;
  s.setRegistered({ marker: 'will-fail' });
  const r = await s.flush();
  assert.equal(r.flushed, false);
  assert.equal(r.reason, 'write_failed');
  assert.equal(r.dirty, true);
  assert.equal(s.dirty, true, 'dirty 可观察保留');
  assert.equal(s._flushUrgent, 0);
  assert.deepEqual(readFileSync(s.checkpointFile), cpBytes);
  assert.deepEqual(readFileSync(s.file), activeBytes);
  failRename = false;
  const r2 = await s.flush();
  assert.equal(r2.flushed, true);
  assert.equal(readJson(s.file).registered.marker, 'will-fail');
  assert.equal(assertCheckpointConsistent(s).state.registered.marker, 'will-fail');
  assert.equal(s._flushUrgent, 0);
});

test('HF21-04h 过限 checkpoint 不写不可读文件：pending/错误可观察、旧 checkpoint 原件保留', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'hf21-big' }));
  await s.flush();
  const cpBytes = readFileSync(s.checkpointFile);
  s.data.humanFingerprints.big = {
    conversationId: 'x'.repeat(33 * 1024 * 1024), seq: 0, atMs: 0,
  };
  s.dirty = true;
  const r = await s.flush();
  assert.equal(r.flushed, false);
  assert.equal(r.reason, 'checkpoint_failed');
  assert.equal(r.error, 'checkpoint_too_large');
  assert.equal(r.checkpointPending, true);
  assert.equal(s._flushUrgent, 0);
  assert.deepEqual(readFileSync(s.checkpointFile), cpBytes, '旧有效 checkpoint 原件保留');
});

test('HF21-04i stop/启动：flush 后重载同身份、checkpoint 去重；无 checkpoint 时 force 从已落盘文件重建', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'hf21-stop' }));
  s.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
  await s.flush(); // stop/drain 入口
  const s2 = new AdapterState(opts(d, { sourceId: 'hf21-stop' }));
  assert.equal(s2.sourceId, 'hf21-stop');
  assert.equal(s2.coreIdentity.dbId, 'db-a');
  const r = await s2.flush();
  assert.equal(r.flushed, true);
  assert.equal(s2.stats.checkpointWrites, 0, '同身份同 SHA 重载后不重写');
  assert.equal(s2.stats.writes, 0);
  rmSync(s2.checkpointFile, { force: true });
  const s3 = new AdapterState(opts(d, { sourceId: 'hf21-stop' }));
  const r3 = await s3.flush();
  assert.equal(r3.flushed, true);
  assert.equal(s3.stats.writes, 0, 'active 不重写');
  assert.equal(assertCheckpointConsistent(s3).state.coreDbId, 'db-a');
  assert.equal(s3._flushUrgent, 0);
});

test('HF21-05a 并发 flush + writer 在途同步 save：计数归零、save 不覆盖、最终同代', async () => {
  const d = dir();
  let unblock; let entered;
  const wait = new Promise((r) => { unblock = r; });
  const started = new Promise((r) => { entered = r; });
  let calls = 0;
  const s = new AdapterState(opts(d, {
    sourceId: 'hf21-conc', saveCoalesceMs: 5,
    io: {
      ...io,
      writeFile: async (...a) => {
        calls += 1;
        await io.writeFile(...a);
        if (calls === 1) { entered(); await wait; }
      },
    },
  }));
  s.setRegistered({ marker: 'c1' });
  const f1 = s.flush();
  const f2 = s.flush();
  await Promise.race([started, sleep(1000).then(() => { throw new Error('no writer'); })]);
  assert.equal(s._flushUrgent, 2);
  s.setRegistered({ marker: 'c2' });
  assert.equal(s.save(), false, 'writer 在途同步 save 不写');
  assert.equal(s._flushUrgent, 2, 'save 不触碰 flush 计数');
  assert.equal(s.dirty, true);
  unblock();
  const [r1, r2] = await Promise.all([f1, f2]);
  assert.equal(r1.flushed, true);
  assert.equal(r2.flushed, true);
  assert.equal(s._flushUrgent, 0, '并发 flush 各释放一次、归零不为负');
  assert.equal(readJson(s.file).registered.marker, 'c2');
  assert.equal(assertCheckpointConsistent(s).state.registered.marker, 'c2');
});

test('HF21-05b flush 超时释放计数、dirty 保留；force 不发布未落盘快照；随后成功归零', async () => {
  const d = dir();
  let unblock; let entered;
  const wait = new Promise((r) => { unblock = r; });
  const started = new Promise((r) => { entered = r; });
  let blockNext = false;
  const s = new AdapterState(opts(d, {
    sourceId: 'hf21-timeout', saveCoalesceMs: 5,
    io: {
      ...io,
      writeFile: async (...a) => {
        await io.writeFile(...a);
        if (blockNext) { blockNext = false; entered(); await wait; }
      },
    },
  }));
  s.setRegistered({ marker: 't1' });
  await s.flush();
  assert.equal(assertCheckpointConsistent(s).state.registered.marker, 't1');
  blockNext = true;
  s.setRegistered({ marker: 't2' });
  const timed = s.flush({ timeoutMs: 50 });
  await Promise.race([started, sleep(1000).then(() => { throw new Error('no writer'); })]);
  const r = await timed;
  assert.equal(r.flushed, false);
  assert.equal(r.reason, 'timeout');
  assert.equal(r.dirty, true);
  assert.equal(s._flushUrgent, 0, '超时释放恰好一次');
  assert.equal(assertCheckpointConsistent(s).state.registered.marker, 't1',
    'force flush 不得发布尚未落盘的 t2 快照');
  unblock();
  const r2 = await s.flush();
  assert.equal(r2.flushed, true);
  assert.equal(s._flushUrgent, 0);
  assert.equal(assertCheckpointConsistent(s).state.registered.marker, 't2');
});

test('HF21-05c writer 成功不重置 flush 计数；持续 dirty 合并非背靠背重写', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'hf21-coalesce', saveCoalesceMs: 30 }));
  // 模拟 flush 拥有的计数在 writer 落盘期间保持。
  s._flushUrgent = 1;
  s.setRegistered({ marker: 'w1' });
  await waitFor(() => !s.dirty, 'writer 落盘');
  assert.equal(s._flushUrgent, 1, 'HF21-05 writer 成功分支不得重置');
  s._flushUrgent = 0;
  // 持续 dirty：合并窗口内多次变更只写一次（加最终 flush 至多再一次）。
  const writesBefore = s.stats.writes;
  for (let i = 0; i < 50; i += 1) s.setRegistered({ marker: `m${i}` });
  await waitFor(() => !s.dirty && s.persistedGeneration === s.generation, '合并落盘');
  assert.ok(s.stats.writes - writesBefore <= 1,
    `持续 dirty 应合并，实际 writes=${s.stats.writes - writesBefore}`);
  assert.equal(readJson(s.file).registered.marker, 'm49');
  const r = await s.flush();
  assert.equal(r.flushed, true);
  assert.equal(s._flushUrgent, 0);
  assert.equal(assertCheckpointConsistent(s).state.registered.marker, 'm49');
});
