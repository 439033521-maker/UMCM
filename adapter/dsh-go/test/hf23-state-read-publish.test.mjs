/**
 * HF23 状态层 R02+R03+P01（施工单 §4/§5/§6 B01–B06、C01–C07）
 * 与 R01 状态层 gate/失权通知合同：
 * - operationGate()/canStartOperation()/onOwnershipRevoked(cb)：
 *   active 放行、draining 不再开始新操作、接管 revoked、最终
 *   终结 finalized；通知一次性、microtask 派发、失败隔离。
 * - 启动单次 inspect：FIFO/目录/symlink 非普通文件不打开不阻塞，
 *   合法文件单次 read/parse，source 冲突 claim 前拒绝。
 * - tmp 统一 attempt：完整 owner token+attempt+随机、wx 独占、
 *   prepare+publish 同一清理边界、rename 失败/失权清理、EEXIST
 *   不删他人、cleanup 失败保留首发原因且 pending 有界。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import * as io from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { AdapterState, StateConflictError } from '../lib/state.js';
import { claimStateOwnership } from '../lib/state-ownership.js';

const silent = { info() {}, warn() {}, error() {} };
const tick = () => new Promise((r) => setImmediate(r));

function fixture(t) {
  const dirs = [];
  const states = [];
  t.after(async () => {
    for (const s of states) {
      try { s.finalizeOwnership?.('test_cleanup'); } catch { /* 清理不掩盖断言 */ }
    }
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
  return {
    dir(prefix = 'hf23-') {
      const d = mkdtempSync(join(tmpdir(), prefix));
      dirs.push(d);
      return d;
    },
    track(s) { states.push(s); return s; },
    trackDir(d) { dirs.push(d); return d; },
  };
}
const opts = (d, over = {}) => ({
  dir: d, logger: silent, saveCoalesceMs: 60_000,
  saveRetryMinMs: 60_000, saveRetryMaxMs: 60_000,
  checkpointMinIntervalMs: 60_000, ...over,
});
const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const hashFile = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const tmpResidue = (d) => readdirSync(d).filter((n) => n.includes('.tmp-'));
async function seedState(fx, d, over = {}) {
  const seed = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-src', ...over })));
  seed.setRegistered({ marker: 'seed' });
  assert.equal((await seed.flush()).flushed, true, 'seed flush');
  return seed;
}
async function waitFor(fn, label, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await sleep(10);
  }
  throw new Error(`waitFor timeout: ${label}`);
}
function mkfifoOrSkip(t, path) {
  try {
    execFileSync('mkfifo', [path]);
    return true;
  } catch {
    t.skip('mkfifo unavailable on this platform');
    return false;
  }
}
/** 子进程构造 AdapterState（FIFO 类用例防回归阻塞整个套件）。 */
function constructInSubprocess(dir, sourceId) {
  const stateUrl = pathToFileURL(join(import.meta.dirname, '../lib/state.js')).href;
  const script = `
    const { AdapterState } = await import(${JSON.stringify(stateUrl)});
    const s = new AdapterState({ dir: process.argv[1], logger: {info(){},warn(){},error(){}}, sourceId: process.argv[2] });
    console.log(JSON.stringify({ health: s.health(), gate: s.operationGate() }));
    s.finalizeOwnership('test');
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', script, dir, sourceId], {
    encoding: 'utf8', timeout: 4000,
  });
}

test('HF23 gate/通知：接管 revoked、终结 finalized、draining 不开始新操作、通知一次性且失败隔离', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const a = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-src' })));
  assert.deepEqual(a.operationGate(), { ok: true });
  assert.equal(a.canStartOperation(), true);
  const aNotes = [];
  a.onOwnershipRevoked((info) => aNotes.push(info));
  a.onOwnershipRevoked(() => { throw new Error('cb boom'); });
  let unsubbed = 0;
  const unsub = a.onOwnershipRevoked(() => { unsubbed += 1; });
  unsub();

  const b = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-src' })));
  // token 同步切换：B 构造返回即 A gate 拒绝；回调 microtask 派发。
  assert.deepEqual(a.operationGate(), { ok: false, reason: 'state_owner_revoked' });
  assert.equal(a.canStartOperation(), false);
  assert.equal(aNotes.length, 0, '回调不在 claim 调用栈内同步执行');
  assert.deepEqual(b.operationGate(), { ok: true }, '回调抛错不影响新 owner');
  const bNotes = [];
  b.onOwnershipRevoked((info) => bNotes.push(info));
  await tick();
  assert.equal(aNotes.length, 1);
  assert.equal(aNotes[0].reason, 'state_owner_revoked');
  assert.equal(unsubbed, 0, '退订后不调用');
  b.setRegistered({ marker: 'b' });
  assert.equal((await b.flush()).flushed, true, '新 owner 正常工作');

  const c = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-src' })));
  await tick();
  assert.equal(aNotes.length, 1, '再次接管不重复通知 A');
  assert.equal(bNotes.length, 1);
  assert.equal(bNotes[0].reason, 'state_owner_revoked');
  // 已被接管后迟到 finalize：gate 仍报 revoked，不重复通知。
  a.finalizeOwnership('late-dispose');
  assert.deepEqual(a.operationGate(), { ok: false, reason: 'state_owner_revoked' });
  await tick();
  assert.equal(aNotes.length, 1);

  const cNotes = [];
  c.onOwnershipRevoked((info) => cNotes.push(info));
  assert.equal(c.finalizeOwnership('dispose'), true);
  assert.deepEqual(c.operationGate(), { ok: false, reason: 'state_finalized' });
  assert.equal(c.finalizeOwnership('dispose'), false, '重复 finalize 幂等');
  await tick();
  assert.equal(cNotes.length, 1);
  assert.equal(cNotes[0].reason, 'state_finalized');
  // 终结后订阅：异步补发一次。
  const lateNotes = [];
  c.onOwnershipRevoked((info) => lateNotes.push(info));
  await tick();
  assert.equal(lateNotes.length, 1);
  assert.equal(lateNotes[0].reason, 'state_finalized');

  // draining：仍是 owner 可收尾已接收落盘，但不再开始新操作。
  const d2 = fx.dir();
  const draining = fx.track(new AdapterState(opts(d2, { sourceId: 'hf23-src' })));
  assert.equal(draining._ownership.markDraining(), true);
  assert.equal(draining.isStateOwner(), true);
  assert.deepEqual(draining.operationGate(), { ok: false, reason: 'state_finalized' });
  draining.setRegistered({ marker: 'drain-finish' });
  assert.equal((await draining.flush()).flushed, true, 'draining 收尾落盘允许');
  draining.finalizeOwnership('dispose');

  // handle 层通知同合同。
  const d3 = fx.dir();
  const h1 = claimStateOwnership(d3);
  const hNotes = [];
  h1.onRevoked((info) => hNotes.push(info));
  const h2 = claimStateOwnership(d3);
  assert.equal(h1.isOwner(), false);
  await tick();
  assert.equal(hNotes.length, 1);
  assert.equal(hNotes[0].reason, 'state_owner_revoked');
  h2.revoke();
});

test('B01 FIFO state.json+sourceId 子进程不阻塞，返回 not_regular_file', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  if (!mkfifoOrSkip(t, join(d, 'state.json'))) return;
  const r = constructInSubprocess(d, 'isolated-source');
  assert.equal(r.status, 0, `子进程应正常退出而非超时: ${r.stderr}`);
  const out = JSON.parse(r.stdout.trim());
  assert.equal(out.health.stateUnavailable, true);
  assert.equal(out.health.loadError.reason, 'not_regular_file');
  assert.equal(out.health.identityReady, false);
});

test('B02 state.json 为目录/文件 symlink 不读取不覆盖；symlink→FIFO 不阻塞', async (t) => {
  const fx = fixture(t);
  // 目录
  const d1 = fx.dir();
  mkdirSync(join(d1, 'state.json'));
  const s1 = fx.track(new AdapterState(opts(d1, { sourceId: 'hf23-src' })));
  assert.equal(s1.health().loadError.reason, 'not_regular_file');
  assert.equal(s1.identityReady, false);
  // symlink → 普通文件（内容合法也不跟随）
  const d2 = fx.dir();
  const target = join(d2, 'elsewhere.json');
  const targetBytes = `${JSON.stringify({ v: 1, sourceId: 'link-src', conversations: {} })}\n`;
  writeFileSync(target, targetBytes);
  symlinkSync(target, join(d2, 'state.json'));
  const s2 = fx.track(new AdapterState(opts(d2, { sourceId: 'link-src' })));
  assert.equal(s2.health().loadError.reason, 'not_regular_file');
  assert.equal(readFileSync(target, 'utf8'), targetBytes, 'symlink 目标不被覆盖');
  assert.equal(s2.save(), false);
  // symlink → FIFO（子进程防阻塞）
  const d3 = fx.dir();
  if (!mkfifoOrSkip(t, join(d3, 'fifo-target'))) return;
  symlinkSync(join(d3, 'fifo-target'), join(d3, 'state.json'));
  const r = constructInSubprocess(d3, 'hf23-src');
  assert.equal(r.status, 0, `symlink→FIFO 不应阻塞: ${r.stderr}`);
  assert.equal(JSON.parse(r.stdout.trim()).health.loadError.reason, 'not_regular_file');
});

test('B03 unknown_version 原件保留不可写；目录为文件 io_error 且 gate revoked+通知', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const future = `${JSON.stringify({ v: 99, sourceId: 'future-src', conversations: {} })}\n`;
  writeFileSync(join(d, 'state.json'), future);
  const before = hashFile(join(d, 'state.json'));
  const s = fx.track(new AdapterState(opts(d, { sourceId: 'future-src' })));
  assert.equal(s.health().loadError.reason, 'unknown_version');
  assert.equal(s.identityReady, false);
  assert.equal(s.identityGate().allowed, false);
  assert.equal(s.save(), false);
  assert.equal((await s.flush()).reason, 'state_unavailable');
  assert.equal(hashFile(join(d, 'state.json')), before, 'unknown_version 原字节保留');
  assert.deepEqual(tmpResidue(d), []);

  // stateDir 路径本身是文件：claim 失败，io_error，不生成身份。
  const d2 = fx.dir();
  const fileAsDir = join(d2, 'not-a-dir');
  writeFileSync(fileAsDir, 'x');
  const bad = fx.track(new AdapterState(opts(fileAsDir, { sourceId: 'hf23-src' })));
  assert.equal(bad.stateUnavailable, true);
  assert.equal(bad.health().loadError.reason, 'io_error');
  assert.deepEqual(bad.operationGate(), { ok: false, reason: 'state_owner_revoked' });
  const notes = [];
  bad.onOwnershipRevoked((info) => notes.push(info));
  await tick();
  assert.equal(notes.length, 1, 'claim 失败实例订阅同样一次性通知');
});

test('B03 权限错误不误当缺失/坏 JSON（root 环境跳过）', async (t) => {
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    t.skip('running as root: chmod 000 still readable');
    return;
  }
  const fx = fixture(t);
  const d = fx.dir();
  const bytes = `${JSON.stringify({ v: 1, sourceId: 'perm-src', conversations: {} })}\n`;
  writeFileSync(join(d, 'state.json'), bytes);
  chmodSync(join(d, 'state.json'), 0o000);
  try {
    const s = fx.track(new AdapterState(opts(d, { sourceId: 'perm-src' })));
    assert.equal(s.health().loadError.reason, 'io_error');
    assert.equal(s.identityReady, false);
  } finally {
    chmodSync(join(d, 'state.json'), 0o600);
  }
  assert.equal(readFileSync(join(d, 'state.json'), 'utf8'), bytes, '原件保留');
});

test('B04 source 冲突在 claim 前拒绝，当前 A 仍有效且文件不变', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const a = await seedState(fx, d);
  const before = hashFile(a.file);
  assert.throws(
    () => new AdapterState(opts(d, { sourceId: 'other-src' })),
    (err) => err instanceof StateConflictError,
  );
  assert.equal(a.isStateOwner(), true, '冲突构造不撤销原 owner');
  assert.deepEqual(a.operationGate(), { ok: true });
  assert.equal(hashFile(a.file), before);
  a.setRegistered({ marker: 'a-still-works' });
  assert.equal((await a.flush()).flushed, true);
  assert.equal(readJson(a.file).registered.marker, 'a-still-works');
});

test('B05 相同/未配置/新目录/路径别名等价；合法文件启动单次 parse', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const seed = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-parse-src' })));
  seed.setRegistered({ marker: 'seed' });
  assert.equal((await seed.flush()).flushed, true);
  seed.finalizeOwnership('test');
  rmSync(seed.checkpointFile, { force: true }); // 只测 active 单次 parse

  const originalParse = JSON.parse;
  let markerParses = 0;
  JSON.parse = function patched(text, ...rest) {
    if (typeof text === 'string' && text.includes('hf23-parse-src')) markerParses += 1;
    return originalParse.call(this, text, ...rest);
  };
  let same;
  try {
    same = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-parse-src' })));
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(same.sourceId, 'hf23-parse-src');
  assert.equal(markerParses, 1, 'constructor 预检与 load 共用单次 read/parse');

  const unconfigured = fx.track(new AdapterState(opts(d)));
  assert.equal(unconfigured.sourceId, 'hf23-parse-src');
  assert.equal(same.isStateOwner(), false, '同目录接管撤销旧实例');

  // 路径别名（symlink 目录）归一同一 owner 资源。
  const alias = join(fx.dir(), 'alias');
  symlinkSync(d, alias, 'dir');
  const viaAlias = fx.track(new AdapterState(opts(alias, { sourceId: 'hf23-parse-src' })));
  assert.equal(viaAlias.sourceId, 'hf23-parse-src');
  assert.equal(unconfigured.isStateOwner(), false, '别名与真实目录同一登记键');
  assert.equal(viaAlias.dir, unconfigured.dir);

  // 新目录首次初始化。
  const fresh = fx.track(new AdapterState(opts(join(fx.dir(), 'new-root'), { sourceId: 'hf23-src' })));
  assert.equal(fresh.sourceId, 'hf23-src');
  assert.equal((await fresh.flush()).flushed, true);
});

test('B06 坏 JSON/missing+checkpoint 恢复与 needsReconcile；身份不等/副本冲突/checkpoint FIFO 不阻塞不误恢复', async (t) => {
  const fx = fixture(t);
  // 坏 JSON + 合法 checkpoint
  const d = fx.dir();
  const seed = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-src' })));
  seed.reconcileIdentity({ dbId: 'db-a', restoreEpoch: 'epoch-a' });
  seed.applyReceipt('c1', [{ seq: 0, status: 'ingested', eventId: 1, eventKey: 'k0', human: true }],
    { dbId: 'db-a', restoreEpoch: 'epoch-a' });
  assert.equal((await seed.flush()).flushed, true);
  seed.finalizeOwnership('test');
  const corrupt = '{"v":1,"sourceId":"hf23-src","convers';
  writeFileSync(join(d, 'state.json'), corrupt);
  const recovered = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-src' })));
  assert.equal(recovered.recoveredFromCheckpoint, true);
  assert.equal(recovered.sourceId, 'hf23-src');
  assert.equal(recovered.conversation('c1').needsReconcile, true, '恢复后 ACK 派生状态待对账');
  const corruptCopies = readdirSync(d).filter((n) => n.startsWith('state.json.corrupt-'));
  assert.equal(corruptCopies.length, 1, '坏原件保留为 corrupt-*');
  assert.equal(readFileSync(join(d, corruptCopies[0]), 'utf8'), corrupt);
  assert.deepEqual(tmpResidue(d), [], 'recovery tmp 不残留、corrupt-* 不误删');

  // missing + checkpoint
  const d2 = fx.dir();
  const seed2 = await seedState(fx, d2);
  seed2.finalizeOwnership('test');
  rmSync(seed2.file);
  const recovered2 = fx.track(new AdapterState(opts(d2, { sourceId: 'hf23-src' })));
  assert.equal(recovered2.recoveredFromCheckpoint, true);
  assert.equal(recovered2.sourceId, 'hf23-src');

  // 坏结构可读身份与 checkpoint 不等：拒绝恢复、原件保留
  const d3 = fx.dir();
  const seed3 = await seedState(fx, d3);
  seed3.finalizeOwnership('test');
  const mismatched = JSON.stringify({ v: 1, sourceId: 'other-src', conversations: 'bad' });
  writeFileSync(join(d3, 'state.json'), mismatched);
  const refused = fx.track(new AdapterState(opts(d3)));
  assert.equal(refused.stateUnavailable, true);
  assert.equal(readFileSync(join(d3, 'state.json'), 'utf8'), mismatched);

  // 已存在 corrupt 副本哈希不符：不覆盖、不恢复
  const d4 = fx.dir();
  const seed4 = await seedState(fx, d4);
  seed4.finalizeOwnership('test');
  writeFileSync(join(d4, 'state.json'), corrupt);
  const sha12 = createHash('sha256').update(corrupt).digest('hex').slice(0, 12);
  writeFileSync(join(d4, `state.json.corrupt-${sha12}`), 'different-bytes');
  const refused2 = fx.track(new AdapterState(opts(d4, { sourceId: 'hf23-src' })));
  assert.equal(refused2.stateUnavailable, true);
  assert.equal(readFileSync(join(d4, `state.json.corrupt-${sha12}`), 'utf8'), 'different-bytes');
  assert.equal(readFileSync(join(d4, 'state.json'), 'utf8'), corrupt);

  // checkpoint 为 FIFO：reader 不打开不阻塞，坏 active 不误恢复
  const d5 = fx.dir();
  const seed5 = await seedState(fx, d5);
  seed5.finalizeOwnership('test');
  rmSync(seed5.checkpointFile);
  if (!mkfifoOrSkip(t, seed5.checkpointFile)) return;
  writeFileSync(join(d5, 'state.json'), corrupt);
  const refused3 = fx.track(new AdapterState(opts(d5, { sourceId: 'hf23-src' })));
  assert.equal(refused3.stateUnavailable, true);
  assert.equal(readFileSync(join(d5, 'state.json'), 'utf8'), corrupt);
  // missing active + checkpoint FIFO
  rmSync(join(d5, 'state.json'));
  const refused4 = fx.track(new AdapterState(opts(d5, { sourceId: 'hf23-src' })));
  assert.equal(refused4.health().loadError.reason, 'state_missing_checkpoint_invalid');
});

test('C01 原 publish-failure 反例：rename EISDIR 三次不留 tmp，恢复/finalize 后仍 0', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const s = await seedState(fx, d);
  renameSync(s.file, join(d, 'active.backup'));
  mkdirSync(s.file);
  s.setRegistered({ marker: 'changed', synthetic: 'x'.repeat(100000) });
  for (let n = 0; n < 3; n += 1) {
    const r = await s.flush({ timeoutMs: 2000 });
    assert.equal(r.flushed, false);
    assert.equal(r.reason, 'write_failed');
    assert.equal(r.error, 'EISDIR');
    assert.equal(s.dirty, true, '失败保留 dirty');
    assert.deepEqual(tmpResidue(d), [], `第 ${n} 次失败 tmp 不残留`);
  }
  assert.equal(s.stats.failures, 3);
  rmSync(s.file, { recursive: true });
  renameSync(join(d, 'active.backup'), s.file);
  assert.equal((await s.flush({ timeoutMs: 2000 })).flushed, true);
  assert.deepEqual(tmpResidue(d), []);
  s.finalizeOwnership('test');
  assert.deepEqual(tmpResidue(d), []);
});

test('C02 timer retry 多轮失败 tmp 不增长；恢复后接管，旧实例不发布', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const o = opts(d, {
    sourceId: 'hf23-src', saveCoalesceMs: 5,
    saveRetryMinMs: 40, saveRetryMaxMs: 40,
  });
  const a = fx.track(new AdapterState(o));
  a.setRegistered({ marker: 'seed' });
  assert.equal((await a.flush()).flushed, true);
  renameSync(a.file, join(d, 'active.backup'));
  mkdirSync(a.file);
  a.setRegistered({ marker: 'a-retry', synthetic: 'y'.repeat(50000) });
  await waitFor(() => a.stats.failures >= 2, 'timer retry failures');
  assert.deepEqual(tmpResidue(d), [], 'timer retry 失败 tmp 不累积');
  rmSync(a.file, { recursive: true });
  renameSync(join(d, 'active.backup'), a.file);
  const b = fx.track(new AdapterState(o));
  assert.deepEqual(a.operationGate(), { ok: false, reason: 'state_owner_revoked' });
  b.setRegistered({ marker: 'b' });
  assert.equal((await b.flush()).flushed, true);
  assert.equal((await a.flush()).reason, 'state_owner_revoked');
  await sleep(120); // 等过 A 旧 retry 窗口，迟到 writer/timer 不得发布
  assert.equal(readJson(b.file).registered.marker, 'b');
  assert.deepEqual(tmpResidue(d), []);
});

test('C03 prepare 各 await/checkpoint/save 失败清理，dirty/pending/计数如实', async (t) => {
  const fx = fixture(t);
  for (const hook of ['writeFile', 'chmod', 'beforePublish']) {
    const d = fx.dir();
    const seed = await seedState(fx, d);
    seed.finalizeOwnership('test');
    let fail = true;
    const wrapped = { ...io };
    if (hook === 'beforePublish') {
      wrapped.beforePublish = async () => {
        if (fail) throw Object.assign(new Error('io'), { code: 'EIO' });
      };
    } else {
      wrapped[hook] = async (...args) => {
        if (fail) throw Object.assign(new Error('io'), { code: 'EIO' });
        return io[hook](...args);
      };
    }
    const a = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-src', io: wrapped })));
    a.setRegistered({ marker: `a-${hook}` });
    const r = await a.flush();
    assert.equal(r.reason, 'write_failed', hook);
    assert.equal(r.error, 'EIO', hook);
    assert.equal(a.dirty, true, hook);
    assert.equal(a.stats.writes, 0, `${hook} 不误增成功计数`);
    assert.deepEqual(tmpResidue(d), [], `${hook} tmp 清理`);
    assert.equal(readJson(a.file).registered.marker, 'seed', `${hook} 原件不变`);
    fail = false;
    assert.equal((await a.flush()).flushed, true, hook);
    assert.deepEqual(tmpResidue(d), [], hook);
  }

  // checkpoint rename 失败（目标为目录）
  const d2 = fx.dir();
  const s = await seedState(fx, d2);
  const cpWrites = s.stats.checkpointWrites;
  rmSync(s.checkpointFile);
  mkdirSync(s.checkpointFile);
  s.setRegistered({ marker: 'cp-fail' });
  const r2 = await s.flush();
  assert.equal(r2.reason, 'checkpoint_failed');
  assert.equal(s.health().checkpointPending, true);
  assert.equal(s.stats.checkpointWrites, cpWrites, 'checkpoint 成功计数不误增');
  assert.deepEqual(tmpResidue(d2), [], 'checkpoint tmp 清理');
  rmSync(s.checkpointFile, { recursive: true });
  assert.equal((await s.flush()).flushed, true);
  assert.deepEqual(tmpResidue(d2), []);

  // 同步 save rename 失败
  const d3 = fx.dir();
  const s3 = await seedState(fx, d3);
  renameSync(s3.file, join(d3, 'active.backup'));
  mkdirSync(s3.file);
  s3.setRegistered({ marker: 'save-fail' });
  assert.equal(s3.save(), false);
  assert.equal(s3.stats.lastError, 'EISDIR');
  assert.equal(s3.dirty, true);
  assert.deepEqual(tmpResidue(d3), [], 'sync save tmp 清理');
  rmSync(s3.file, { recursive: true });
  renameSync(join(d3, 'active.backup'), s3.file);
  assert.equal(s3.save(), true);
  assert.equal(readJson(s3.file).registered.marker, 'save-fail');
  assert.deepEqual(tmpResidue(d3), []);
});

test('C04 独占创建碰撞 EEXIST 不删他人；tmp 名含完整 owner token 且 A/B 不同', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const seed = await seedState(fx, d);
  seed.finalizeOwnership('test');
  let collide = true;
  let collidedTmp = null;
  const wrapped = {
    ...io,
    open: async (path, flags, mode) => {
      if (collide) {
        collidedTmp = path;
        writeFileSync(path, 'other-content');
      }
      return io.open(path, flags, mode);
    },
  };
  const a = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-src', io: wrapped })));
  a.setRegistered({ marker: 'collide' });
  const r = await a.flush();
  assert.equal(r.reason, 'write_failed');
  assert.equal(r.error, 'EEXIST');
  assert.equal(readFileSync(collidedTmp, 'utf8'), 'other-content', 'EEXIST 不删不覆盖他人文件');
  assert.equal(a.health().tmpCleanupPending, 0);
  rmSync(collidedTmp);
  collide = false;
  assert.equal((await a.flush()).flushed, true);
  assert.deepEqual(tmpResidue(d), []);

  // tmp 名含完整 token，A/B 不同
  const captured = [];
  const captureIo = {
    ...io,
    beforePublish: async (tmp) => { captured.push(tmp); },
  };
  const d2 = fx.dir();
  const a2 = fx.track(new AdapterState(opts(d2, { sourceId: 'hf23-src', io: captureIo })));
  a2.setRegistered({ marker: 'a2' });
  assert.equal((await a2.flush()).flushed, true);
  const b2 = fx.track(new AdapterState(opts(d2, { sourceId: 'hf23-src', io: captureIo })));
  b2.setRegistered({ marker: 'b2' });
  assert.equal((await b2.flush()).flushed, true);
  assert.equal(captured.length, 2);
  assert.ok(basename(captured[0]).includes(a2._ownership.token), 'A tmp 含完整 token');
  assert.ok(basename(captured[1]).includes(b2._ownership.token), 'B tmp 含完整 token');
  assert.notEqual(captured[0], captured[1]);
});

test('C05 unlink/close 失败保留首发原因、pending 可观察且有界，恢复后清本实例 tmp', async (t) => {
  const fx = fixture(t);
  // unlink 失败一次
  const d = fx.dir();
  let failUnlink = true;
  const wrapped = {
    ...io,
    unlink: async (path) => {
      if (failUnlink) throw Object.assign(new Error('perm'), { code: 'EPERM' });
      return io.unlink(path);
    },
  };
  const s = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-src', io: wrapped })));
  s.setRegistered({ marker: 'seed' });
  assert.equal((await s.flush()).flushed, true);
  renameSync(s.file, join(d, 'active.backup'));
  mkdirSync(s.file);
  s.setRegistered({ marker: 'changed' });
  const r = await s.flush();
  assert.equal(r.reason, 'write_failed');
  assert.equal(r.error, 'EISDIR', '首发原因不被 cleanup 失败覆盖');
  assert.equal(s.stats.lastError, 'EISDIR');
  assert.equal(tmpResidue(d).length, 1, 'cleanup 失败 tmp 如实残留');
  assert.equal(s.health().tmpCleanupPending, 1);
  assert.equal(s.health().tmpCleanupError, 'EPERM', '独立清理原因可观察');
  rmSync(s.file, { recursive: true });
  renameSync(join(d, 'active.backup'), s.file);
  failUnlink = false;
  assert.equal((await s.flush()).flushed, true, '恢复后先清 pending 再写');
  assert.deepEqual(tmpResidue(d), []);
  assert.equal(s.health().tmpCleanupPending, 0);
  assert.equal(s.health().tmpCleanupError, null);

  // close 失败
  const d2 = fx.dir();
  let failClose = true;
  const wrapped2 = {
    ...io,
    open: async (...args) => {
      const handle = await io.open(...args);
      if (failClose) {
        const realClose = handle.close.bind(handle);
        handle.close = async () => {
          await realClose();
          throw Object.assign(new Error('close io'), { code: 'EIO' });
        };
      }
      return handle;
    },
  };
  const s2 = fx.track(new AdapterState(opts(d2, { sourceId: 'hf23-src', io: wrapped2 })));
  s2.setRegistered({ marker: 'close-fail' });
  const r2 = await s2.flush();
  assert.equal(r2.reason, 'write_failed');
  assert.equal(r2.error, 'EIO');
  assert.equal(s2.dirty, true);
  assert.deepEqual(tmpResidue(d2), [], 'close 失败仍清本次 tmp');
  failClose = false;
  assert.equal((await s2.flush()).flushed, true);

  // cleanup 持续失败：pending 有界，不无界创建新快照
  const d3 = fx.dir();
  let failUnlink3 = true;
  const wrapped3 = {
    ...io,
    unlink: async (path) => {
      if (failUnlink3) throw Object.assign(new Error('perm'), { code: 'EPERM' });
      return io.unlink(path);
    },
  };
  const s3 = fx.track(new AdapterState(opts(d3, { sourceId: 'hf23-src', io: wrapped3 })));
  s3.setRegistered({ marker: 'seed' });
  assert.equal((await s3.flush()).flushed, true);
  renameSync(s3.file, join(d3, 'active.backup'));
  mkdirSync(s3.file);
  s3.setRegistered({ marker: 'changed', synthetic: 'z'.repeat(20000) });
  let last;
  for (let n = 0; n < 7; n += 1) last = await s3.flush();
  assert.ok(tmpResidue(d3).length <= 4, `tmp 有界，实际 ${tmpResidue(d3).length}`);
  assert.equal(s3.health().tmpCleanupPending, tmpResidue(d3).length);
  assert.equal(last.error, 'tmp_cleanup_pending', '达上限先清后写，不再造新 tmp');
  rmSync(s3.file, { recursive: true });
  renameSync(join(d3, 'active.backup'), s3.file);
  failUnlink3 = false;
  assert.equal((await s3.flush()).flushed, true);
  assert.deepEqual(tmpResidue(d3), []);
  assert.equal(s3.health().tmpCleanupPending, 0);
});

test('C06 A writer 发布前接管：旧 rename 不执行、清自身 tmp、B 内容 hash 不变', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const seed = await seedState(fx, d);
  seed.finalizeOwnership('test');
  let release;
  let enter;
  const entered = new Promise((r) => { enter = r; });
  const wait = new Promise((r) => { release = r; });
  let capturedTmp = null;
  const a = fx.track(new AdapterState(opts(d, {
    sourceId: 'hf23-src',
    io: {
      ...io,
      beforePublish: async (tmp) => {
        capturedTmp = tmp;
        enter();
        await wait;
      },
    },
  })));
  const aNotes = [];
  a.onOwnershipRevoked((info) => aNotes.push(info));
  a.setRegistered({ marker: 'a-late' });
  const aFlush = a.flush();
  await entered;
  assert.ok(existsSync(capturedTmp), 'A tmp 已准备');
  const b = fx.track(new AdapterState(opts(d, { sourceId: 'hf23-src' })));
  b.setRegistered({ marker: 'b' });
  assert.equal((await b.flush()).flushed, true);
  const bHash = hashFile(b.file);
  const bCpHash = hashFile(b.checkpointFile);
  release();
  const ra = await aFlush;
  assert.equal(ra.flushed, false);
  assert.equal(ra.reason, 'state_owner_revoked');
  await tick();
  assert.equal(aNotes.length, 1);
  assert.equal(hashFile(b.file), bHash);
  assert.equal(hashFile(b.checkpointFile), bCpHash);
  assert.equal(existsSync(capturedTmp), false, 'A 只清自身 tmp');
  assert.deepEqual(tmpResidue(d), []);
});

test('C07 HF21 格式 active/checkpoint 读取不改文件格式与 hash，正常写后仍 v1', async (t) => {
  const fx = fixture(t);
  const d = fx.dir();
  const state = {
    v: 1, sourceId: 'hf21-src', createdAtMs: 1700000000000,
    registered: { marker: 'hf21' }, coreDbId: 'db-a', coreRestoreEpoch: 'epoch-a',
    conversations: {
      c1: {
        firstSeenMs: 1700000000000, lastEventMs: 1700000001000,
        ackedUpTo: 4, ackedExtra: [], skipped: {}, conflicts: {},
        maxSeqSeen: 4, backfillDone: true, inheritedBoundary: null,
        boundarySource: 'unknown', parentSession: null,
        coreCheckpoint: 'k4', coverage: 'complete_range',
        counters: { ingested: 5, duplicate: 0, suppressed: 0, conflict: 0, inherited: 0, skipped: 0, failed: 0 },
        ackDbId: 'db-a', ackEpoch: 'epoch-a', needsReconcile: false,
        humanEventIds: { k4: 5 }, inflight: [], retryWait: {},
      },
    },
    humanFingerprints: {},
  };
  const activePath = join(d, 'state.json');
  const checkpointPath = join(d, 'state.checkpoint.json');
  writeFileSync(activePath, `${JSON.stringify(state)}\n`);
  writeFileSync(checkpointPath, `${JSON.stringify({
    kind: 'umcm-adapter-state-checkpoint', v: 1, savedAtMs: 1700000002000,
    sourceId: 'hf21-src', coreDbId: 'db-a', coreRestoreEpoch: 'epoch-a',
    stateSha256: createHash('sha256').update(JSON.stringify(state), 'utf8').digest('hex'),
    state,
  })}\n`);
  const activeHash = hashFile(activePath);
  const cpHash = hashFile(checkpointPath);
  const s = fx.track(new AdapterState(opts(d, { sourceId: 'hf21-src' })));
  assert.equal(s.sourceId, 'hf21-src');
  assert.equal(s.conversation('c1').ackedUpTo, 4);
  assert.equal(s.dirty, false);
  assert.equal(hashFile(activePath), activeHash, '读取不改 active');
  assert.equal(hashFile(checkpointPath), cpHash, '读取不改 checkpoint');
  s.setRegistered({ marker: 'hf23-write' });
  assert.equal((await s.flush()).flushed, true);
  assert.equal(readJson(activePath).v, 1, '格式版本不变');
  assert.deepEqual(tmpResidue(d), []);
});
