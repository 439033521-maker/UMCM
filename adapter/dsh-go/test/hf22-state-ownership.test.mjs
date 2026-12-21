/**
 * HF22 状态写入所有权与卸载重载收口（施工单 §5 O01–O17）。
 *
 * 按协调员定版 API 合同断言：
 * - lib/state-ownership.js：Symbol.for('umcm.adapter.stateOwnership.v1')
 *   全局 registry，key=规范化状态目录（realpath）；canonicalStateDir /
 *   claimStateOwnership(handle{dir,token,isOwner,revoke,release,status}) /
 *   ownershipStatus。
 * - AdapterState 构造即 claim（接管撤销旧实例）；isStateOwner()、
 *   ownershipStatus('active'|'draining'|'revoked')、finalizeOwnership(reason)
 *   幂等终结写权+清 timer、health().ownerRevoked。失权后 save()=false、
 *   flush()={flushed:false,reason:'state_owner_revoked'}、scheduleSave 不排
 *   timer、dirty 置位不落盘。
 * - 异步 writer 发布缝 io.beforePublish(tmp,target)：prepare 后、同步
 *   owner 校验+renameSync 发布段之前；io.rename 不再用于正式发布；
 *   tmp 名含 owner 专属随机标识。
 * - Collector.stop 普通停止可恢复（stop→start 同实例继续、checkpoint
 *   retry 保留）；state 已 revoked 时 collector.start 不复活。
 * - index.apply 返回 disposer；shutdown finally 调 finalizeOwnership；
 *   重复 dispose 幂等；未 await disposer 时新 apply 同目录接管，旧实例
 *   迟到写被拒。Core 不可达不阻塞 apply。
 *
 * 竞态一律用 barrier 握手（进入屏障→B 提交→释放 A→A settle），不用
 * 随机 sleep 猜顺序；仅 O01 保留真实 timer 到期（原探针 retry 1200ms
 * 等 1500ms，此处缩短为 retry 300ms 等 600ms，真实到期语义不变），
 * O06/O07 的 retry 到期同理为真实 timer。
 * 断言落点：真实文件内容/hash、stats.writes/checkpointWrites 计数、
 * flush 返回、tmp 不残留/不误删。
 *
 * O17 说明：原 HF21 单实例持久化 12 项（hf21-04-05-state-checkpoint
 * .test.mjs 的 HF21-04a–04i、05a–05c）不重复抄写，由该文件全量覆盖；
 * 本文件 O17 只做 2 项代表性断言（checkpoint 头/正文同代一致、
 * 并发 flush 计数归零），其余 10 项以 hf21 文件为准。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import * as io from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { AdapterState } from '../lib/state.js';
import { Collector } from '../lib/collector.js';
import { apply } from '../lib/index.js';
import {
  canonicalStateDir, claimStateOwnership, ownershipStatus,
} from '../lib/state-ownership.js';
import { FakeHost } from './harness.mjs';

// apply 的 resolveConfig 有 UMCM_* 环境覆盖层；隔离本测试进程，避免
// 外部环境把 stateDir/sourceId/coreUrl 改走（只动本进程 env）。
for (const k of [
  'UMCM_CORE_URL', 'UMCM_SOURCE_ID', 'UMCM_ADAPTER_STATE_DIR',
  'UMCM_EVIDENCE_DIR', 'UMCM_LOG_LEVEL', 'UMCM_HOST', 'UMCM_PROFILE',
  'UMCM_WRITE_POLICY',
]) delete process.env[k];

const silent = { info() {}, warn() {}, error() {} };

/** 每项测试的隔离目录与 state 清理（finalize 清 timer，目录删除）。 */
function fixture(t) {
  const dirs = [];
  const states = [];
  t.after(async () => {
    for (const s of states) {
      try { await s.finalizeOwnership?.('test_cleanup'); } catch { /* 清理不掩盖断言 */ }
    }
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  return {
    dir(prefix = 'hf22-') {
      const d = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(d);
      return d;
    },
    track(s) { states.push(s); return s; },
    trackDir(d) { dirs.push(d); return d; },
  };
}

const opts = (d, over = {}) => ({
  dir: d, logger: silent, saveCoalesceMs: 5, checkpointMinIntervalMs: 60_000, ...over,
});
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const hashFile = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const tmpResidue = (d) => readdirSync(d).filter((n) => n.includes('.tmp-'));
/** ownershipStatus 合同形态宽松读取（属性或方法均可）。 */
const statusOf = (s) => (typeof s.ownershipStatus === 'function'
  ? s.ownershipStatus() : s.ownershipStatus);

function assertOwner(s, label = '') {
  assert.equal(s.isStateOwner(), true, `${label} 应持有写权`);
  assert.ok(['active', 'draining'].includes(statusOf(s)), `${label} status=${statusOf(s)}`);
  assert.equal(s.health().ownerRevoked, false, `${label} health.ownerRevoked`);
}
function assertRevoked(s, label = '') {
  assert.equal(s.isStateOwner(), false, `${label} 应已失权`);
  assert.equal(statusOf(s), 'revoked', `${label} status 应为 revoked`);
  assert.equal(s.health().ownerRevoked, true, `${label} health.ownerRevoked`);
}
async function assertFlushRevoked(s, label = '') {
  const r = await s.flush();
  assert.equal(r.flushed, false, `${label} flush 不得报成功`);
  assert.equal(r.reason, 'state_owner_revoked', `${label} flush reason`);
  assert.equal(s._flushUrgent, 0, `${label} _flushUrgent 归零`);
  return r;
}
function assertCheckpointConsistent(file, label = '') {
  const cp = readJson(file);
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

/** 确定性屏障：entered 握手 + release 释放，不靠 sleep 猜竞态。 */
function gate() {
  let release; let enter;
  const enteredP = new Promise((r) => { enter = r; });
  const waitP = new Promise((r) => { release = r; });
  return { enteredP, waitP, enter, release };
}
async function enteredOrFail(g, label) {
  await Promise.race([
    g.enteredP,
    sleep(2000).then(() => { throw new Error(`barrier 未进入: ${label}`); }),
  ]);
}
/**
 * 构造带屏障的 io：指定钩子首次调用时（真实操作完成后）暂停。
 * beforePublish 无真实操作，直接暂停在发布段之前；capture 记录参数。
 */
function barrierIo(hook, g, capture = null) {
  let used = false;
  const wrapped = { ...io };
  if (hook === 'beforePublish') {
    wrapped.beforePublish = async (tmp, target) => {
      capture?.({ tmp, target });
      if (!used) { used = true; g.enter(); await g.waitP; }
    };
  } else {
    wrapped[hook] = async (...a) => {
      const r = await io[hook](...a);
      if (!used) { used = true; capture?.(a); g.enter(); await g.waitP; }
      return r;
    };
  }
  return wrapped;
}
const clientStub = (dbId = 'db-a', restoreEpoch = 'epoch-a') => ({
  call: async () => ({ dbId, restoreEpoch }),
  isBackedOff: () => false,
  registerSource: async () => ({ apiVersion: 'hf22-test' }),
});
const collectorOf = (state, client = clientStub()) => new Collector({
  config: { batchIntervalMs: 1000, identityProbeIntervalMs: 60_000, toolTimeoutMs: 100 },
  client, state, logger: silent,
});
/** 预置一份已落盘 seed 状态（active+checkpoint），返回 seed 实例。 */
async function seedState(fx, d, over = {}) {
  const seed = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-src', ...over })));
  seed.setRegistered({ marker: 'seed' });
  const r = await seed.flush();
  assert.equal(r.flushed, true, 'seed flush');
  return seed;
}

test('O01 原 A→B checkpoint 失败重试复刻：等过 A retry 后 active/header/body 全 B，损坏恢复 B 且 needsReconcile', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  // 原探针 retry 1200ms/等 1500ms；此处 retry 300ms/等 600ms，
  // 保留真实 timer 到期语义（不靠把等待改短于 retry 来通过）。
  const o = opts(d, {
    sourceId: 'hf22-o01-src', saveRetryMinMs: 300, saveRetryMaxMs: 300,
  });
  const a = fx.track(new AdapterState(o));
  a.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
  a.applyReceipt('c1', [{ seq: 0, status: 'ingested', eventId: 1, eventKey: 'k0', human: true }],
    { dbId: 'db-a', restoreEpoch: 'epoch-a' });
  mkdirSync(a.checkpointFile); // checkpoint 目标 I/O 故障（同原探针）
  const collectorA = collectorOf(a);
  const stop = await collectorA.stop();
  assert.equal(stop.drained, false, 'stop 如实失败');
  assert.equal(stop.stateFlushed, false);
  assert.equal(stop.pending, 0);
  assert.equal(readJson(a.file).coreDbId, 'db-a', 'active A 已写');
  assertOwner(a, 'stop 后 A 仍是 owner（普通停止不终结写权）');
  const aCheckpointWrites = a.stats.checkpointWrites;

  rmSync(a.checkpointFile, { recursive: true, force: true }); // 排除故障
  const b = fx.track(new AdapterState(o)); // 同目录同 sourceId 接管
  assertRevoked(a, 'B 构造即撤销 A');
  assertOwner(b, 'B');
  b.reconcileIdentity({ dbId: 'db-b', restoreEpoch: 'epoch-b' });
  b.applyReceipt('c1', [{ seq: 0, status: 'ingested', eventId: 2, eventKey: 'k0', human: true }],
    { dbId: 'db-b', restoreEpoch: 'epoch-b' });
  const fb = await b.flush();
  assert.equal(fb.flushed, true);
  assert.equal(readJson(b.file).coreDbId, 'db-b');
  assert.equal(assertCheckpointConsistent(b.checkpointFile).coreDbId, 'db-b');
  const bHash = hashFile(b.file);
  const bCpHash = hashFile(b.checkpointFile);

  await sleep(600); // 真实等过 A 的 300ms checkpoint retry 窗口
  assert.equal(readJson(b.file).coreDbId, 'db-b', 'active 保持 B');
  const cp = assertCheckpointConsistent(b.checkpointFile);
  assert.equal(cp.coreDbId, 'db-b', 'checkpoint header 保持 B（HF21 此处回 A）');
  assert.equal(cp.state.coreDbId, 'db-b', 'checkpoint body 保持 B');
  assert.equal(cp.state.coreRestoreEpoch, 'epoch-b');
  assert.equal(hashFile(b.file), bHash);
  assert.equal(hashFile(b.checkpointFile), bCpHash);
  assert.equal(a.stats.checkpointWrites, aCheckpointWrites, 'A 无额外正式 checkpoint 成功');
  assert.equal(a._checkpointTimer, null, 'A retry 到期后不重排');
  await assertFlushRevoked(a, 'A 迟到 flush');
  assert.deepEqual(tmpResidue(d), [], 'tmp 不残留');

  // 独立第二故障：破坏 active，下一实例从 B checkpoint 恢复（非旧 A）。
  writeFileSync(b.file, '{broken');
  const recovered = fx.track(new AdapterState(o));
  assert.equal(recovered.recoveredFromCheckpoint, true);
  assert.equal(recovered.coreIdentity.dbId, 'db-b');
  assert.equal(recovered.coreIdentity.restoreEpoch, 'epoch-b');
  assert.equal(recovered.hasPendingReconcile(), true, '恢复后 needsReconcile 成立');
  assert.equal(recovered.syncStateValid('c1'), false, '旧 ACK 不假定最新');
  assertOwner(recovered, 'recovered');
});

test('O02 同 identity generation 相同/不同：旧实例不回滚游标/outbox/正文，同 hash 非失权豁免', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const o = opts(d, { sourceId: 'hf22-o02-src' });
  const a = fx.track(new AdapterState(o));
  a.reconcileIdentity({ dbId: 'db-x', restoreEpoch: 'epoch-x' });
  a.applyReceipt('c1', [{ seq: 0, status: 'ingested', eventId: 1, eventKey: 'k0', human: true }],
    { dbId: 'db-x', restoreEpoch: 'epoch-x' });
  a.setRegistered({ marker: 'a1' });
  assert.equal((await a.flush()).flushed, true);

  const b = fx.track(new AdapterState(o));
  assertRevoked(a, 'A');
  b.reconcileIdentity({ dbId: 'db-x', restoreEpoch: 'epoch-x' }); // 同 identity
  b.applyReceipt('c1', [{ seq: 1, status: 'ingested', eventId: 2, eventKey: 'k1', human: true }],
    { dbId: 'db-x', restoreEpoch: 'epoch-x' });
  b.setRegistered({ marker: 'b1' });
  assert.equal((await b.flush()).flushed, true);
  const bHash = hashFile(b.file);
  const bCpHash = hashFile(b.checkpointFile);
  const aWrites = a.stats.writes;
  const aCpWrites = a.stats.checkpointWrites;

  // A 内存仍是旧游标（ackedUpTo=0）+ 旧正文；任何发布入口都被拒。
  a.setRegistered({ marker: 'a-stale' });
  assert.equal(a.dirty, true, 'dirty 置位可观察');
  assert.equal(a.save(), false, '失权 save 拒绝');
  a.scheduleSave();
  assert.equal(a._saveTimer, null, '失权 scheduleSave 不排 timer');
  await assertFlushRevoked(a, 'A');
  assert.equal(hashFile(b.file), bHash, 'active 不回 A');
  assert.equal(hashFile(b.checkpointFile), bCpHash, 'checkpoint 不回 A');
  const active = readJson(b.file);
  assert.equal(active.registered.marker, 'b1');
  assert.equal(active.conversations.c1.ackedUpTo, 1, '游标不回滚');
  assert.equal(a.stats.writes, aWrites, 'A writes 不增');
  assert.equal(a.stats.checkpointWrites, aCpWrites, 'A checkpointWrites 不增');
  assertOwner(b, 'B 不受 A 迟到尝试影响');

  // 同 hash 去重短路不是豁免：无变化的失权 flush 仍失败（见 O05/O11）。
  const d2 = fx.dir();
  const a2 = fx.track(new AdapterState(opts(d2, { sourceId: 'hf22-o02b-src' })));
  a2.setRegistered({ marker: 'same' });
  assert.equal((await a2.flush()).flushed, true);
  const b2 = fx.track(new AdapterState(opts(d2, { sourceId: 'hf22-o02b-src' })));
  assert.equal((await b2.flush()).flushed, true);
  await assertFlushRevoked(a2, '同 hash 失权 flush');
});

test('O03 A writer 已完成 tmp 写暂停在发布前：B 接管发布后释放 A，A rename 不发生、清自身 tmp', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  await seedState(fx, d);
  const g = gate();
  let captured = null;
  const a = fx.track(new AdapterState(opts(d, {
    sourceId: 'hf22-src', saveCoalesceMs: 60_000,
    io: barrierIo('beforePublish', g, (c) => { captured = c; }),
  })));
  a.setRegistered({ marker: 'a-late' });
  const aFlush = a.flush();
  try {
    await enteredOrFail(g, 'A beforePublish');
    assert.ok(captured?.tmp && existsSync(captured.tmp), 'A tmp 已准备');
    assert.equal(captured.target, a.file);
    const aWrites = a.stats.writes;

    const b = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-src' })));
    assertRevoked(a, 'A 在发布前被接管');
    b.setRegistered({ marker: 'b1' });
    assert.equal((await b.flush()).flushed, true);
    const bHash = hashFile(b.file);
    const bCpHash = hashFile(b.checkpointFile);
    assert.equal(readJson(b.file).registered.marker, 'b1');

    g.release(); // 释放 A 的迟到 writer
    const ra = await aFlush;
    assert.equal(ra.flushed, false);
    assert.equal(ra.reason, 'state_owner_revoked');
    assert.equal(a._flushUrgent, 0);
    assert.equal(hashFile(b.file), bHash, 'B active hash 不变');
    assert.equal(hashFile(b.checkpointFile), bCpHash, 'B checkpoint hash 不变');
    assert.equal(readJson(b.file).registered.marker, 'b1');
    assert.equal(a.stats.writes, aWrites, 'A 不记成功写');
    assert.equal(existsSync(captured.tmp), false, 'A 清自身 tmp');
    assert.deepEqual(tmpResidue(d), [], 'tmp 不残留');
    assert.equal(a._saveTimer, null, 'A 不重排');
  } finally {
    g.release();
    await aFlush.catch(() => {});
  }
});

test('O04 发布临界点：beforePublish 内同步接管后 A 发布段被拒；正式发布不用 io.rename', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const seed = await seedState(fx, d);
  const seedHash = hashFile(seed.file);
  const order = [];
  const renameTargets = [];
  let f = null;
  let claimed = false;
  const a = fx.track(new AdapterState(opts(d, {
    sourceId: 'hf22-src', saveCoalesceMs: 60_000,
    io: {
      ...io,
      rename: async (...args) => { renameTargets.push(args[1]); return io.rename(...args); },
      // 最后一个异步点内同步完成接管：其后只剩同步 owner 校验+renameSync
      // 发布段，无跨 owner 的异步 rename 缝隙可钻。
      beforePublish: async () => {
        order.push('beforePublish');
        if (!claimed) {
          claimed = true;
          f = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-src' })));
          order.push('claim-f');
        }
      },
    },
  })));
  a.setRegistered({ marker: 'a-critical' });
  const ra = await a.flush();
  order.push('a-settled');
  assert.deepEqual(order, ['beforePublish', 'claim-f', 'a-settled']);
  assert.equal(ra.flushed, false);
  assert.equal(ra.reason, 'state_owner_revoked');
  assertRevoked(a, 'A');
  assert.equal(hashFile(a.file), seedHash, '临界点接管后 A 未发布，文件仍 seed');
  assert.deepEqual(renameTargets.filter((x) => x === a.file), [],
    'io.rename 不用于正式发布（同步 renameSync 发布段）');
  assert.deepEqual(tmpResidue(d), [], 'A tmp 已清');

  assertOwner(f, 'F');
  f.setRegistered({ marker: 'f1' });
  assert.equal((await f.flush()).flushed, true);
  assert.equal(readJson(f.file).registered.marker, 'f1');
  assertCheckpointConsistent(f.checkpointFile);
});

test('O05 A 在 mkdir/writeFile/chmod/beforePublish 各 await 点暂停 + 同代 hash 短路：接管后不能发布/报成功/再调度', async (t) => {
  const fx = fixture(t);
  for (const hook of ['mkdir', 'writeFile', 'chmod', 'beforePublish']) {
    const d = fx.dir();
    await seedState(fx, d);
    const g = gate();
    const a = fx.track(new AdapterState(opts(d, {
      sourceId: 'hf22-src', saveCoalesceMs: 60_000, io: barrierIo(hook, g),
    })));
    a.setRegistered({ marker: `a-${hook}` });
    const aFlush = a.flush();
    try {
      await enteredOrFail(g, `A ${hook}`);
      const b = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-src' })));
      b.setRegistered({ marker: `b-${hook}` });
      assert.equal((await b.flush()).flushed, true, hook);
      const bHash = hashFile(b.file);
      g.release();
      const ra = await aFlush;
      assert.equal(ra.flushed, false, `${hook} A 不报成功`);
      assert.equal(ra.reason, 'state_owner_revoked', hook);
      assert.equal(hashFile(b.file), bHash, `${hook} B 文件不变`);
      assert.equal(readJson(b.file).registered.marker, `b-${hook}`);
      assert.deepEqual(tmpResidue(d), [], `${hook} tmp 不残留`);
      a.scheduleSave();
      assert.equal(a._saveTimer, null, `${hook} 失权不排 save timer`);
      assert.equal(a._checkpointTimer, null, `${hook} 失权不排 checkpoint timer`);
      assert.equal(a.save(), false, `${hook} 失权 save 拒绝`);
    } finally {
      g.release();
      await aFlush.catch(() => {});
    }
  }
  // 同代 hash 去重 await/短路路径：内容无变化也不能把失权报为有效 flush。
  const d = fx.dir();
  const a = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-o05-src' })));
  a.setRegistered({ marker: 'dedup' });
  assert.equal((await a.flush()).flushed, true);
  const b = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-o05-src' })));
  assert.equal((await b.flush()).flushed, true);
  const hash = hashFile(b.file);
  await assertFlushRevoked(a, '去重短路失权 flush');
  assert.equal(hashFile(b.file), hash);
});

test('O06 checkpoint retry/save retry/普通 timer 待执行时最终 dispose 不重排；B 合法重试不受影响', async (t) => {
  const fx = fixture(t);
  // (1) checkpoint retry timer + finalize；随后 B 在同目录合法重试成功。
  {
    const d = fx.dir();
    const o = opts(d, { sourceId: 'hf22-o06-src', saveRetryMinMs: 300, saveRetryMaxMs: 300 });
    const a = fx.track(new AdapterState(o));
    a.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
    mkdirSync(a.checkpointFile);
    const r = await a.flush();
    assert.equal(r.flushed, false);
    assert.equal(r.reason, 'checkpoint_failed');
    assert.notEqual(a._checkpointTimer, null, 'checkpoint retry 已排（unref 不等于取消）');
    const activeHash = hashFile(a.file);
    await a.finalizeOwnership('dispose');
    assertRevoked(a, 'finalize 后 A');
    assert.equal(a._checkpointTimer, null, 'finalize 清 checkpoint timer');
    assert.equal(a._saveTimer, null, 'finalize 清 save timer');
    rmSync(a.checkpointFile, { recursive: true, force: true });
    await sleep(500); // 真实等过 retry 窗口
    assert.equal(existsSync(a.checkpointFile), false, 'dispose 后 retry 不复写');
    assert.equal(hashFile(a.file), activeHash);
    assert.equal(a.stats.checkpointWrites, 0);

    // B 合法重试：同目录故障再现→flush 失败→消除→定时重试成功。
    mkdirSync(join(d, 'state.checkpoint.json'));
    const b = fx.track(new AdapterState(o));
    assertOwner(b, 'B');
    const rb = await b.flush();
    assert.equal(rb.flushed, false);
    assert.equal(rb.reason, 'checkpoint_failed');
    rmSync(b.checkpointFile, { recursive: true, force: true });
    await waitFor(() => b._checkpointPending === false && existsSync(b.checkpointFile),
      'B checkpoint 定时重试', 3000);
    assert.equal(assertCheckpointConsistent(b.checkpointFile).coreDbId, 'db-a');
  }
  // (2) save retry timer + finalize：故障消除后也不落盘。
  {
    const d = fx.dir();
    const seed = await seedState(fx, d);
    const seedHash = hashFile(seed.file);
    let failWrite = true;
    const a = fx.track(new AdapterState(opts(d, {
      sourceId: 'hf22-src', saveCoalesceMs: 60_000,
      saveRetryMinMs: 300, saveRetryMaxMs: 300,
      io: {
        ...io,
        writeFile: async (...args) => {
          if (failWrite) throw Object.assign(new Error('io'), { code: 'EIO' });
          return io.writeFile(...args);
        },
      },
    })));
    a.setRegistered({ marker: 'a-retry' });
    const r = await a.flush();
    assert.equal(r.flushed, false);
    assert.equal(r.reason, 'write_failed');
    assert.notEqual(a._saveTimer, null, 'save retry 已排');
    await a.finalizeOwnership('dispose');
    assert.equal(a._saveTimer, null, 'finalize 清 save retry timer');
    failWrite = false;
    await sleep(500);
    assert.equal(hashFile(seed.file), seedHash, 'dispose 后 save retry 不落盘');
    assert.deepEqual(tmpResidue(d), []);
  }
  // (3) 普通 coalesce timer + finalize：到期不写文件。
  {
    const d = fx.dir();
    const a = fx.track(new AdapterState(opts(d, {
      sourceId: 'hf22-o06c-src', saveCoalesceMs: 300,
    })));
    a.setRegistered({ marker: 'a-coalesce' });
    assert.notEqual(a._saveTimer, null, '普通 save timer 已排');
    await a.finalizeOwnership('dispose');
    assert.equal(a._saveTimer, null);
    await sleep(500);
    assert.equal(existsSync(a.file), false, 'finalize 后普通 timer 不落盘');
  }
});

test('O07 当前 owner I/O 短暂故障 Collector.stop→start 同实例恢复：stop 如实失败、retry 保留、消除后成功', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const a = fx.track(new AdapterState(opts(d, {
    sourceId: 'hf22-o07-src', saveRetryMinMs: 300, saveRetryMaxMs: 300,
  })));
  a.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
  mkdirSync(a.checkpointFile);
  const collector = collectorOf(a);
  try {
    const stop1 = await collector.stop();
    assert.equal(stop1.drained, false, '故障 stop 如实失败');
    assert.equal(stop1.stateFlushed, false);
    assertOwner(a, '普通 stop 后 owner 仍可恢复（非最终卸载）');

    rmSync(a.checkpointFile, { recursive: true, force: true });
    collector.start({}, {}); // 同实例恢复
    assert.equal(collector.stopped, false, 'stop→start 同实例继续');
    await waitFor(() => a._checkpointPending === false && existsSync(a.checkpointFile),
      'checkpoint retry 跨 stop/start 保留并成功', 3000);
    assert.equal(assertCheckpointConsistent(a.checkpointFile).coreDbId, 'db-a');

    a.setRegistered({ marker: 'after-restart' });
    assert.equal((await a.flush()).flushed, true);
    assert.equal(readJson(a.file).registered.marker, 'after-restart');
    const stop2 = await collector.stop();
    assert.equal(stop2.drained, true, '恢复后 stop 正常排空');
    assert.equal(stop2.stateFlushed, true);
    assertOwner(a, '再次普通 stop 仍不终结写权');
  } finally {
    await collector.stop().catch(() => {});
  }
});

test('O08 最终 dispose 正常/超时/幂等、A→B→C 迟到 release 不删 C、失权不可 start 复活', async (t) => {
  const fx = fixture(t);
  // registry handle 层：迟到 release 不抹后继登记。
  {
    const d = fx.dir();
    const h1 = claimStateOwnership(d);
    const h2 = claimStateOwnership(d);
    assert.equal(h1.isOwner(), false);
    assert.equal(h1.status(), 'revoked');
    assert.equal(h2.isOwner(), true);
    h1.release(); // 迟到 release
    h1.revoke();
    assert.equal(h2.isOwner(), true, '迟到 A release 不删 B 登记');
    assert.equal(ownershipStatus(d).status, 'active');
    h2.revoke();
    h2.revoke(); // 幂等
    assert.equal(h2.isOwner(), false);
    assert.ok(['none', 'revoked'].includes(ownershipStatus(d).status));
  }
  // A→B→C：旧实例迟到 finalize 不删 C 登记/文件。
  {
    const d = fx.dir();
    const o = opts(d, { sourceId: 'hf22-o08-src' });
    const a = fx.track(new AdapterState(o));
    a.setRegistered({ marker: 'a' });
    assert.equal((await a.flush()).flushed, true);
    const b = fx.track(new AdapterState(o));
    b.setRegistered({ marker: 'b' });
    assert.equal((await b.flush()).flushed, true);
    const c = fx.track(new AdapterState(o));
    assertRevoked(a, 'A');
    assertRevoked(b, 'B');
    assertOwner(c, 'C');
    await a.finalizeOwnership('late-dispose');
    await b.finalizeOwnership('late-dispose');
    await b.finalizeOwnership('late-dispose'); // 重复幂等
    assertOwner(c, '迟到 finalize 后 C 仍 owner');
    assert.equal(ownershipStatus(d).status, 'active');
    c.setRegistered({ marker: 'c' });
    assert.equal((await c.flush()).flushed, true);
    assert.equal(readJson(c.file).registered.marker, 'c');
    const cHash = hashFile(c.file);
    await assertFlushRevoked(a, 'A 迟到 flush');
    await assertFlushRevoked(b, 'B 迟到 flush');
    assert.equal(hashFile(c.file), cHash);

    // 失权 collector.start 不复活：不摄入/不写文件（返回值形态宽松）。
    const collectorB = collectorOf(b);
    try {
      await collectorB.stop();
      const startResult = collectorB.start({}, {});
      assert.ok(startResult === false || collectorB.stopped === true,
        'revoked collector start 不复活（stopped 保持或返回 false）');
      b.setRegistered({ marker: 'b-zombie' });
      await sleep(50);
      assert.equal(hashFile(c.file), cHash, '失权实例 start 后不写文件');
      assertRevoked(b, 'B 仍失权');
    } finally {
      await collectorB.stop().catch(() => {});
    }
    // C 正常 dispose + 重复幂等。
    await c.finalizeOwnership('dispose');
    await c.finalizeOwnership('dispose');
    assertRevoked(c, 'C dispose 后');
    assert.ok(['none', 'revoked'].includes(ownershipStatus(d).status));
    c.setRegistered({ marker: 'c-zombie' });
    assert.equal(c.save(), false);
    assert.equal(hashFile(c.file), cHash);
  }
  // 超时 dispose：writer 在途 flush 超时后 finalize，释放后不发布。
  {
    const d = fx.dir();
    const seed = await seedState(fx, d);
    const seedHash = hashFile(seed.file);
    const g = gate();
    const a = fx.track(new AdapterState(opts(d, {
      sourceId: 'hf22-src', saveCoalesceMs: 60_000, io: barrierIo('beforePublish', g),
    })));
    a.setRegistered({ marker: 'a-timeout-dispose' });
    const timed = a.flush({ timeoutMs: 60 });
    try {
      await enteredOrFail(g, 'A writer 在途');
      const r = await timed;
      assert.equal(r.flushed, false);
      assert.equal(r.reason, 'timeout');
      assert.equal(a._flushUrgent, 0, '超时释放计数');
      await a.finalizeOwnership('dispose-timeout');
      await a.finalizeOwnership('dispose-timeout'); // 幂等
      assertRevoked(a, '超时 dispose 后 A');
      g.release();
      await sleep(50); // writer settle（屏障释放后同步发布段被拒）
      assert.equal(hashFile(seed.file), seedHash, '在途 writer 迟到不发布');
      assert.deepEqual(tmpResidue(d), []);
      await assertFlushRevoked(a, 'dispose 后 flush');
    } finally {
      g.release();
      await timed.catch(() => {});
    }
  }
});

test('O09 接管初始化失败/错误目录/路径别名符号链接：失败不假报就绪不复活旧 owner、同真实目录互斥、后继可恢复', async (t) => {
  const fx = fixture(t);
  // 初始化失败（sourceId 冲突）：施工单 §3.2 允许先完成配置/路径检查
  // 再接管——冲突在 claim 前无副作用判定，B 不接管、不假报就绪，旧
  // owner A 未被撤销（更非「失败后复活」），文件原件不变；后继合法
  // C 仍可正常接管。
  {
    const d = fx.dir();
    const a = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-o09-src' })));
    a.setRegistered({ marker: 'a' });
    assert.equal((await a.flush()).flushed, true);
    const hash = hashFile(a.file);
    assert.throws(
      () => new AdapterState(opts(d, { sourceId: 'hf22-other-src' })),
      /sourceId/,
      '同目录不同 sourceId 既有冲突校验照常',
    );
    assertOwner(a, '冲突预检失败不撤销旧 owner');
    assert.equal(ownershipStatus(d).status, 'active', '登记仍为 A 一份');
    assert.equal(hashFile(a.file), hash, '失败接管不改文件');
    a.setRegistered({ marker: 'a-still-works' });
    assert.equal((await a.flush()).flushed, true, 'A 仍可正常发布（无并行写者）');
    const c = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-o09-src' })));
    assertOwner(c, '后继合法启动恢复');
    c.setRegistered({ marker: 'c' });
    assert.equal((await c.flush()).flushed, true);
    assert.equal(readJson(c.file).registered.marker, 'c');
  }
  // 错误目录：dir 是普通文件 → 构造失败，不影响其他目录 owner。
  {
    const d = fx.dir();
    const fileAsDir = join(d, 'not-a-dir');
    writeFileSync(fileAsDir, 'x');
    const good = fx.track(new AdapterState(opts(fx.dir(), { sourceId: 'hf22-o09-good' })));
    // 错误目录不得假报就绪：构造抛错，或 fail-closed unavailable 且不发布。
    let bad = null;
    try {
      bad = fx.track(new AdapterState(opts(fileAsDir, { sourceId: 'hf22-o09-bad' })));
    } catch { /* 抛错亦为明确失败 */ }
    if (bad !== null) {
      assert.equal(bad.stateUnavailable, true, '错误目录 fail-closed');
      assert.equal(bad.health().readable, false);
      bad.setRegistered({ marker: 'bad' });
      assert.equal(bad.save(), false, '错误目录不发布');
      assert.equal((await bad.flush()).flushed, false);
      await bad.finalizeOwnership('dispose');
    }
    assert.equal(readFileSync(fileAsDir, 'utf8'), 'x', '错误目录原件不被改写');
    assertOwner(good, '错误目录不影响其他 owner');
    assert.throws(() => canonicalStateDir(''), '空目录非法');
  }
  // 不存在的嵌套目录：安全初始化后 claim，flush 正常。
  {
    const base = fx.dir();
    const nested = join(base, 'a', 'b');
    const s = fx.track(new AdapterState(opts(nested, { sourceId: 'hf22-o09-nested' })));
    assertOwner(s, '嵌套新目录');
    s.setRegistered({ marker: 'nested' });
    assert.equal((await s.flush()).flushed, true);
    assert.equal(readJson(join(nested, 'state.json')).registered.marker, 'nested');
  }
  // 符号链接别名 + 拼法别名：同一真实目录只一份 owner。
  {
    const real = fx.dir();
    const link = join(fx.dir(), 'link-to-state');
    symlinkSync(real, link, 'dir');
    assert.equal(canonicalStateDir(link), canonicalStateDir(real), 'realpath 归一别名');
    assert.equal(canonicalStateDir(`${real}/`), canonicalStateDir(real));
    assert.equal(canonicalStateDir(join(real, '.')), canonicalStateDir(real));
    const a = fx.track(new AdapterState(opts(real, { sourceId: 'hf22-o09-link' })));
    a.setRegistered({ marker: 'a' });
    assert.equal((await a.flush()).flushed, true);
    const b = fx.track(new AdapterState(opts(link, { sourceId: 'hf22-o09-link' })));
    assertRevoked(a, '经符号链接别名接管撤销 A');
    assertOwner(b, 'B（别名路径）');
    b.setRegistered({ marker: 'b' });
    assert.equal((await b.flush()).flushed, true);
    assert.equal(readJson(join(real, 'state.json')).registered.marker, 'b');
    a.setRegistered({ marker: 'a-zombie' });
    assert.equal(a.save(), false);
    assert.equal(readJson(join(real, 'state.json')).registered.marker, 'b');
  }
});

test('O10 同 pid 同 generation 临时文件并发准备：tmp 不重名、旧清理不删新 tmp、无残留', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  await seedState(fx, d);
  const gA = gate();
  const gB = gate();
  let capA = null;
  let capB = null;
  const publishTargetsB = [];
  const a = fx.track(new AdapterState(opts(d, {
    sourceId: 'hf22-src', saveCoalesceMs: 60_000,
    io: barrierIo('beforePublish', gA, (c) => { capA = c; }),
  })));
  a.setRegistered({ marker: 'a-tmp' });
  const aFlush = a.flush();
  let bFlush = null;
  try {
    await enteredOrFail(gA, 'A tmp 准备');
    const b = fx.track(new AdapterState(opts(d, {
      sourceId: 'hf22-src', saveCoalesceMs: 60_000,
      io: {
        ...io,
        beforePublish: async (tmp, target) => {
          publishTargetsB.push({ tmp, target });
          if (capB === null) { capB = { tmp, target }; gB.enter(); await gB.waitP; }
        },
      },
    })));
    b.setRegistered({ marker: 'b-tmp' });
    bFlush = b.flush();
    await enteredOrFail(gB, 'B tmp 准备');

    assert.ok(capA?.tmp && capB?.tmp, '双方 tmp 已捕获');
    assert.notEqual(capA.tmp, capB.tmp, '同 pid 同 generation tmp 不重名');
    for (const cap of [capA, capB]) {
      assert.ok(basename(cap.tmp).includes('.tmp-'));
      assert.ok(!/^state\.json\.tmp-\d+-\d+$/.test(basename(cap.tmp)),
        `tmp 名含 owner 专属随机标识: ${basename(cap.tmp)}`);
      assert.ok(existsSync(cap.tmp), '并发准备期 tmp 并存');
    }
    // checkpoint 若也走 beforePublish 缝，其 tmp 同样含随机标识（条件断言）。
    for (const p of publishTargetsB.filter((x) => x.target === b.checkpointFile)) {
      assert.ok(!/^state\.checkpoint\.json\.tmp-\d+-\d+$/.test(basename(p.tmp)));
    }

    gA.release(); // A 失权清理自身 tmp，不得误删 B 在写的 tmp
    const ra = await aFlush;
    assert.equal(ra.reason, 'state_owner_revoked');
    assert.equal(existsSync(capA.tmp), false, 'A tmp 已清');
    assert.equal(existsSync(capB.tmp), true, 'B tmp 不被旧清理误删');

    gB.release();
    const rb = await bFlush;
    assert.equal(rb.flushed, true);
    assert.equal(readJson(b.file).registered.marker, 'b-tmp');
    assert.deepEqual(tmpResidue(d), [], 'active/checkpoint tmp 无残留');
  } finally {
    gA.release();
    gB.release();
    await aFlush.catch(() => {});
    if (bFlush) await bFlush.catch(() => {});
  }
  // recovery tmp：坏 active 经 checkpoint 恢复后无 tmp 残留。
  const d2 = fx.dir();
  const s = fx.track(new AdapterState(opts(d2, { sourceId: 'hf22-o10-rec' })));
  s.setRegistered({ marker: 'rec' });
  assert.equal((await s.flush()).flushed, true);
  writeFileSync(s.file, '{broken');
  const r = fx.track(new AdapterState(opts(d2, { sourceId: 'hf22-o10-rec' })));
  assert.equal(r.recoveredFromCheckpoint, true);
  assert.equal((await r.flush()).flushed, true);
  assert.deepEqual(tmpResidue(d2), [], 'recovery tmp 无残留');
});

test('O11 并发 flush/force flush/超时与撤销交错：计数不负不泄漏、revoked 不成功不忙等', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  await seedState(fx, d);
  const g = gate();
  const a = fx.track(new AdapterState(opts(d, {
    sourceId: 'hf22-src', saveCoalesceMs: 60_000, io: barrierIo('beforePublish', g),
  })));
  a.setRegistered({ marker: 'a-conc' });
  const f1 = a.flush();
  const f2 = a.flush({ timeoutMs: 60 });
  try {
    await enteredOrFail(g, 'A writer 在途');
    const r2 = await f2;
    assert.equal(r2.flushed, false);
    assert.equal(r2.reason, 'timeout');
    assert.equal(a._flushUrgent, 1, '超时 flush 释放恰好一次，f1 仍持有');

    const b = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-src' })));
    b.setRegistered({ marker: 'b-conc' });
    assert.equal((await b.flush()).flushed, true);
    const bHash = hashFile(b.file);

    g.release();
    const r1 = await f1;
    assert.equal(r1.flushed, false);
    assert.equal(r1.reason, 'state_owner_revoked');
    assert.equal(a._flushUrgent, 0, '并发 flush 计数归零不为负');
    assert.equal(hashFile(b.file), bHash);

    // 已 revoked 的 force flush 迅速失败，不忙等旧 pending。
    const quick = await Promise.race([
      a.flush(),
      sleep(500).then(() => { throw new Error('revoked flush 忙等/挂起'); }),
    ]);
    assert.equal(quick.flushed, false);
    assert.equal(quick.reason, 'state_owner_revoked');
    assert.equal(a._flushUrgent, 0);
    assertOwner(b, 'B');
  } finally {
    g.release();
    await f1.catch(() => {});
    await f2.catch(() => {});
  }
});

test('O12 A 延迟 Core ACK 在 B 接管后到达：A 不持久化旧 ACK/不重排，B 对账正确', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const o = opts(d, { sourceId: 'hf22-o12-src' });
  const a = fx.track(new AdapterState(o));
  a.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
  a.applyReceipt('c1', [{ seq: 0, status: 'ingested', eventId: 1, eventKey: 'k0', human: true }],
    { dbId: 'db-a', restoreEpoch: 'epoch-a' });
  assert.equal((await a.flush()).flushed, true);

  const b = fx.track(new AdapterState(o));
  b.reconcileIdentity({ dbId: 'db-b', restoreEpoch: 'epoch-b' });
  b.applyReceipt('c1', [{ seq: 0, status: 'ingested', eventId: 2, eventKey: 'k0', human: true }],
    { dbId: 'db-b', restoreEpoch: 'epoch-b' });
  assert.equal((await b.flush()).flushed, true);
  const bHash = hashFile(b.file);
  const bCpHash = hashFile(b.checkpointFile);
  const aWrites = a.stats.writes;

  // Collector 迟到回执最终经 state.applyReceipt + scheduleSave 落盘；
  // 失权后内存可收尾，但不得持久化旧 ACK、不得重新排队。
  a.applyReceipt('c1', [{ seq: 1, status: 'ingested', eventId: 3, eventKey: 'k1', human: true }],
    { dbId: 'db-a', restoreEpoch: 'epoch-a' });
  a.scheduleSave();
  assert.equal(a._saveTimer, null, '迟到 ACK 不重排 timer');
  assert.equal(a.save(), false);
  await assertFlushRevoked(a, 'A 迟到 ACK flush');
  assert.equal(hashFile(b.file), bHash, 'B active 不被旧 ACK 覆盖');
  assert.equal(hashFile(b.checkpointFile), bCpHash);
  assert.equal(a.stats.writes, aWrites);
  const active = readJson(b.file);
  assert.equal(active.coreDbId, 'db-b');
  assert.equal(active.conversations.c1.ackedUpTo, 0, '文件 ACK 为 B 对账结果，非 A 迟到 seq1');
  assert.equal(active.conversations.c1.ackDbId, 'db-b');
  // B 自身对账/继续写入正常（不继承 A 自报 ACK）。
  assert.equal(b.coreIdentity.dbId, 'db-b');
  b.applyReceipt('c1', [{ seq: 1, status: 'ingested', eventId: 4, eventKey: 'k1', human: true }],
    { dbId: 'db-b', restoreEpoch: 'epoch-b' });
  assert.equal((await b.flush()).flushed, true);
  assert.equal(readJson(b.file).conversations.c1.ackedUpTo, 1);
});

test('O13 B active 正常而 checkpoint 过期/缺失/损坏：不用 A 旧快照盖 B、当前 owner 重建、active 原件保留', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const o = opts(d, { sourceId: 'hf22-o13-src' });
  const a = fx.track(new AdapterState(o));
  a.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
  a.setRegistered({ marker: 'a' });
  assert.equal((await a.flush()).flushed, true);
  const staleCpBytes = readFileSync(a.checkpointFile);

  const b = fx.track(new AdapterState(o));
  b.reconcileIdentity({ dbId: 'db-b', restoreEpoch: 'epoch-b' });
  b.setRegistered({ marker: 'b' });
  assert.equal((await b.flush()).flushed, true);
  assert.equal(assertCheckpointConsistent(b.checkpointFile).coreDbId, 'db-b');
  const activeHash = hashFile(b.file);

  // 过期 checkpoint（A 身份）放回：新 owner flush 重建为 B，不盖 active。
  writeFileSync(b.checkpointFile, staleCpBytes);
  const c = fx.track(new AdapterState(o));
  assert.equal(c.coreIdentity.dbId, 'db-b', '以 active B 为准，不恢复旧 A');
  assert.equal((await c.flush()).flushed, true);
  assert.equal(assertCheckpointConsistent(c.checkpointFile).coreDbId, 'db-b', '过期 cp 重建为 B');
  assert.equal(hashFile(c.file), activeHash, 'active 原件保留');

  // 缺失 checkpoint：force flush 从已落盘 active 重建，不重写 active。
  rmSync(c.checkpointFile, { force: true });
  const e = fx.track(new AdapterState(o));
  assert.equal((await e.flush()).flushed, true);
  assert.equal(e.stats.writes, 0, 'active 不重写');
  assert.equal(assertCheckpointConsistent(e.checkpointFile).state.registered.marker, 'b');
  assert.equal(hashFile(e.file), activeHash);

  // 损坏 checkpoint：active 正常加载，当前 owner 重建合法 checkpoint。
  writeFileSync(e.checkpointFile, '{bad-checkpoint');
  const f = fx.track(new AdapterState(o));
  assert.equal(f.stateUnavailable, false);
  assert.equal(f.coreIdentity.dbId, 'db-b');
  assert.equal((await f.flush()).flushed, true);
  assert.equal(assertCheckpointConsistent(f.checkpointFile).coreDbId, 'db-b');
  assert.equal(hashFile(f.file), activeHash, 'active 原件逐字节保留');
  assert.deepEqual(tmpResidue(d), []);
});

test('O14 真实 index.apply 装卸：await/未 await disposer 两种顺序、重复 dispose 幂等、模块重载共享 registry', async (t) => {
  const fx = fixture(t);
  const cfg = (stateDir) => ({
    stateDir,
    sourceId: 'hf22-o14-src',
    exposureStrategy: 'full',
    coreUrl: 'http://127.0.0.1:9', // Core 不可达：health 异步失败容忍，不阻塞 apply
    logLevel: 'silent',
    batchIntervalMs: 100,
  });

  // (1) awaited dispose：注册→落盘→卸载注销工具→终结写权→重复幂等。
  {
    const d = fx.dir();
    const host = new FakeHost();
    const dispose = apply(host, cfg(d));
    try {
      assert.ok(host.registered.length > 0, 'full 工具已注册');
      await waitFor(() => existsSync(join(d, 'state.json')), 'apply 后 state 落盘');
      assert.equal(readJson(join(d, 'state.json')).sourceId, 'hf22-o14-src');
      assert.equal(ownershipStatus(d).status, 'active');
      await dispose();
      assert.equal(host.registered.length, 0, 'dispose 注销工具');
      assert.ok(['none', 'revoked'].includes(ownershipStatus(d).status),
        'shutdown finally 终结写权');
      await dispose(); // 重复 dispose 幂等
      assert.equal(host.registered.length, 0);
    } finally {
      await dispose().catch(() => {});
    }
  }
  // (2) 未 await disposer：新 apply 同目录立即接管，旧实例迟到 shutdown
  // 不删新登记、不改文件。
  {
    const d = fx.dir();
    const host1 = new FakeHost();
    const dispose1 = apply(host1, cfg(d));
    let dispose2 = null;
    try {
      await waitFor(() => existsSync(join(d, 'state.json')), 'apply1 state 落盘');
      const p1 = dispose1(); // 不 await
      const host2 = new FakeHost();
      dispose2 = apply(host2, cfg(d)); // 同目录接管（不依赖旧 disposer 完成）
      assert.ok(host2.registered.length > 0, 'apply2 工具已注册');
      assert.equal(ownershipStatus(d).status, 'active');
      const hashAfterTakeover = hashFile(join(d, 'state.json'));
      await p1; // 旧 shutdown 迟到完成（finally finalize 不得删新 owner）
      assert.equal(host1.registered.length, 0);
      assert.equal(ownershipStatus(d).status, 'active', '迟到 dispose 不删新登记');
      assert.equal(hashFile(join(d, 'state.json')), hashAfterTakeover,
        '旧实例迟到写被拒，文件不变');
      assert.equal(readJson(join(d, 'state.json')).sourceId, 'hf22-o14-src');
      await dispose2();
      dispose2 = null;
      assert.ok(['none', 'revoked'].includes(ownershipStatus(d).status));
    } finally {
      await dispose1().catch(() => {});
      if (dispose2) await dispose2().catch(() => {});
    }
  }
  // (3) 模块重载：query string import 第二份 lib/state.js，同目录构造
  // 仍共享 Symbol.for registry，旧实例失权（非伪造全局对象）。
  {
    const d = fx.dir();
    const a = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-o14-reload' })));
    a.setRegistered({ marker: 'a' });
    assert.equal((await a.flush()).flushed, true);
    const stateUrl = pathToFileURL(join(import.meta.dirname, '..', 'lib', 'state.js'));
    const reloaded = await import(`${stateUrl.href}?reload=hf22-1`);
    assert.notEqual(reloaded.AdapterState, AdapterState, '确为第二份模块实例');
    const b = fx.track(new reloaded.AdapterState(opts(d, { sourceId: 'hf22-o14-reload' })));
    assertRevoked(a, '模块重载接管撤销旧实例');
    assertOwner(b, '重载模块新实例');
    b.setRegistered({ marker: 'b-reloaded' });
    assert.equal((await b.flush()).flushed, true);
    assert.equal(readJson(join(d, 'state.json')).registered.marker, 'b-reloaded');
    a.setRegistered({ marker: 'a-zombie' });
    assert.equal(a.save(), false);
    await assertFlushRevoked(a, '旧模块实例迟到 flush');
    assert.equal(readJson(join(d, 'state.json')).registered.marker, 'b-reloaded');
  }
});

test('O15 不同目录并行不互斥；同目录不同 sourceId 不能并行发布、既有 identity 校验照常', async (t) => {
  const fx = fixture(t);
  const d1 = fx.dir();
  const d2 = fx.dir();
  const a = fx.track(new AdapterState(opts(d1, { sourceId: 'hf22-o15-a' })));
  const b = fx.track(new AdapterState(opts(d2, { sourceId: 'hf22-o15-b' })));
  a.setRegistered({ marker: 'dir-a' });
  b.setRegistered({ marker: 'dir-b' });
  const [ra, rb] = await Promise.all([a.flush(), b.flush()]);
  assert.equal(ra.flushed, true);
  assert.equal(rb.flushed, true);
  assertOwner(a, '目录1 owner 不被目录2 撤销');
  assertOwner(b, '目录2 owner');
  assert.equal(readJson(a.file).registered.marker, 'dir-a');
  assert.equal(readJson(b.file).registered.marker, 'dir-b');
  await a.finalizeOwnership('dispose');
  assertRevoked(a, 'A finalize');
  assertOwner(b, 'A finalize 不影响独立目录 B');
  b.setRegistered({ marker: 'dir-b2' });
  assert.equal((await b.flush()).flushed, true);
  assert.equal(readJson(b.file).registered.marker, 'dir-b2');

  // 同目录不同 sourceId：不能形成并行写者（构造即冲突拒绝），
  // 文件保持原 owner 内容；同 sourceId 后继可接管。
  const hashB = hashFile(b.file);
  assert.throws(
    () => new AdapterState(opts(d2, { sourceId: 'hf22-o15-intruder' })),
    /sourceId/,
  );
  assert.equal(hashFile(b.file), hashB, '不同 sourceId 未并行发布');
  assertOwner(b, '冲突预检不撤销旧 owner（§3.2 先检查再接管）');
  assert.equal(ownershipStatus(d2).status, 'active', '同目录始终只有一份登记');
  const c = fx.track(new AdapterState(opts(d2, { sourceId: 'hf22-o15-b' })));
  assertOwner(c, '同 sourceId 后继接管');
  assert.equal((await c.flush()).flushed, true);
  assert.equal(readJson(c.file).registered.marker, 'dir-b2');
});

test('O16 HF21 格式 state.json+checkpoint 手工构造启动 HF22：durable state 保留、兼容恢复、不迁移 schema', async (t) => {
  const fx = fixture(t);
  // 手工构造 HF21 持久化格式（v=1、checkpoint envelope kind/sha 同 HF21）。
  const hf21State = {
    v: 1,
    sourceId: 'hf22-o16-src',
    createdAtMs: 1700000000000,
    registered: { marker: 'hf21' },
    coreDbId: 'db-hf21',
    coreRestoreEpoch: 'epoch-hf21',
    conversations: {
      c1: {
        firstSeenMs: 1700000000000, lastEventMs: 1700000001000,
        ackedUpTo: 2, ackedExtra: [], skipped: {}, conflicts: {},
        maxSeqSeen: 2, backfillDone: true, inheritedBoundary: null,
        boundarySource: 'unknown', parentSession: null, coreCheckpoint: null,
        coverage: 'complete_range',
        counters: {
          ingested: 3, duplicate: 0, suppressed: 0, conflict: 0,
          inherited: 0, skipped: 0, failed: 0,
        },
        ackDbId: 'db-hf21', ackEpoch: 'epoch-hf21', needsReconcile: false,
        humanEventIds: { k0: 11 }, inflight: [], retryWait: {},
      },
    },
    humanFingerprints: {},
  };
  const writeHf21 = (d, { withActive = true } = {}) => {
    if (withActive) writeFileSync(join(d, 'state.json'), `${JSON.stringify(hf21State)}\n`);
    writeFileSync(join(d, 'state.checkpoint.json'), `${JSON.stringify({
      kind: 'umcm-adapter-state-checkpoint',
      v: 1,
      savedAtMs: 1700000002000,
      sourceId: hf21State.sourceId,
      coreDbId: hf21State.coreDbId,
      coreRestoreEpoch: hf21State.coreRestoreEpoch,
      stateSha256: createHash('sha256').update(JSON.stringify(hf21State), 'utf8').digest('hex'),
      state: hf21State,
    })}\n`);
  };

  // 正常升级（旧进程已退出）：保留身份/ACK，flush 去重不重写、不迁移。
  {
    const d = fx.dir();
    writeHf21(d);
    const s = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-o16-src' })));
    assertOwner(s, 'HF22 启动 owner');
    assert.equal(s.stateUnavailable, false);
    assert.equal(s.sourceId, 'hf22-o16-src');
    assert.equal(s.coreIdentity.dbId, 'db-hf21');
    assert.equal(s.coreIdentity.restoreEpoch, 'epoch-hf21');
    assert.equal(s.isAcked('c1', 2), true, '历史 ACK 保留');
    assert.equal(s.syncStateValid('c1'), true);
    const r = await s.flush();
    assert.equal(r.flushed, true);
    assert.equal(s.stats.writes, 0, '无变化不重写 active（不迁移 schema）');
    assert.equal(s.stats.checkpointWrites, 0, '同身份同 SHA checkpoint 去重');
    const active = readJson(s.file);
    assert.equal(active.v, 1);
    assert.equal(active.registered.marker, 'hf21');
    assert.ok(!('ownerToken' in active) && !('ownership' in active),
      'owner token 不进入持久化格式');
    const cp = assertCheckpointConsistent(s.checkpointFile);
    assert.deepEqual(Object.keys(cp).sort(), [
      'coreDbId', 'coreRestoreEpoch', 'kind', 'savedAtMs',
      'sourceId', 'state', 'stateSha256', 'v',
    ], 'checkpoint envelope 格式不变');
    // 升级后继续写入正常。
    s.setRegistered({ marker: 'hf22' });
    assert.equal((await s.flush()).flushed, true);
    assert.equal(readJson(s.file).registered.marker, 'hf22');
    assert.equal(assertCheckpointConsistent(s.checkpointFile).state.registered.marker, 'hf22');
  }
  // 仅 checkpoint（active 缺失）：HF21 checkpoint 兼容恢复 + 对账 gate。
  {
    const d = fx.dir();
    writeHf21(d, { withActive: false });
    const s = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-o16-src' })));
    assert.equal(s.recoveredFromCheckpoint, true);
    assert.equal(s.coreIdentity.dbId, 'db-hf21');
    assert.equal(s.hasPendingReconcile(), true, '恢复后原事件对账 gate 不变');
    assert.equal(s.syncStateValid('c1'), false);
    assert.equal(readJson(s.file).coreDbId, 'db-hf21', 'active 由 checkpoint 重建');
    assert.equal((await s.flush()).flushed, true);
    assert.deepEqual(tmpResidue(d), []);
  }
});

test('O17 HF21 单实例持久化回归代表项：checkpoint 头/正文同代一致 + 并发 flush 计数归零（其余 10 项由 hf21 文件覆盖）', async (t) => {
  // 完整 12 项（HF21-04a–04i、05a–05c：快照同代、大小限制、节流、
  // 写失败、强制 flush、并发、超时、identity 变化与恢复）由
  // test/hf21-04-05-state-checkpoint.test.mjs 全量覆盖，不在此重复；
  // 此处仅代表性断言两项，确认 HF22 所有权层未破坏单实例语义。
  const fx = fixture(t);
  const d = fx.dir();
  const s = fx.track(new AdapterState(opts(d, { sourceId: 'hf22-o17-src' })));
  s.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
  s.setRegistered({ marker: 'o17' });
  const [r1, r2] = await Promise.all([s.flush(), s.flush()]);
  assert.equal(r1.flushed, true);
  assert.equal(r2.flushed, true);
  assert.equal(s._flushUrgent, 0, '并发 flush 各释放一次、归零不为负');
  const cp = assertCheckpointConsistent(s.checkpointFile);
  assert.equal(cp.coreDbId, 'db-a');
  assert.equal(cp.state.coreDbId, 'db-a', '头/正文同代');
  assert.equal(cp.state.registered.marker, 'o17');
  assertOwner(s, '单实例 owner 正常');
});
