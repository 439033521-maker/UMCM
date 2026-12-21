/**
 * HF14-06 持久状态损坏不可重置身份：
 * - ENOENT 合法首次初始化；损坏/截断/未知版本/身份缺失不生成新身份、不覆盖原件；
 * - last-known-good checkpoint 同根同身份核验恢复，坏原件逐字节保留；
 * - 权限/IO 与损坏分离；health/status stateUnavailable/recoveryRequired；
 * - 不可用时暂停身份相关同步（dirty/save/flush/receipt 均不落盘）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdapterState } from '../lib/state.js';

const silent = { info() {}, warn() {}, error() {} };
const dir = () => mkdtempSync(join(tmpdir(), 'hf14-06-'));
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const opts = (d, over = {}) => ({ dir: d, logger: silent, saveCoalesceMs: 1, checkpointMinIntervalMs: 0, ...over });

test('HF14-06a ENOENT 首次初始化生成身份并写 checkpoint；重载同身份', async () => {
  const d = dir();
  const s = new AdapterState(opts(d));
  assert.equal(s.stateUnavailable, false);
  assert.ok(s.sourceId);
  s.conversation('c1');
  await s.flush();
  assert.ok(existsSync(join(d, 'state.json')));
  assert.ok(existsSync(join(d, 'state.checkpoint.json')));
  const s2 = new AdapterState(opts(d));
  assert.equal(s2.sourceId, s.sourceId);
  assert.equal(s2.health().identityReady, true);
});

test('HF14-06b 损坏 JSON：零新身份、原件 SHA 保留、health 明确、暂停同步', async () => {
  const d = dir();
  const corrupt = '{"v":1,"sourceId":"original-id","conversations":{"c1":{"ackedUpTo":42';
  writeFileSync(join(d, 'state.json'), corrupt);
  const before = sha(join(d, 'state.json'));
  const s = new AdapterState(opts(d, { sourceId: 'configured-id' }));
  assert.equal(s.stateUnavailable, true);
  assert.equal(s.recoveryRequired, true);
  assert.equal(s.sourceId, null);
  assert.equal(s.identityReady, false);
  assert.equal(s.health().stateUnavailable, true);
  assert.equal(s.summary().recoveryRequired, true);
  // 身份相关同步暂停：dirty/save/flush/receipt 都不覆盖原件。
  s.dirty = true;
  assert.equal(s.save(), false);
  const flushed = await s.flush();
  assert.equal(flushed.flushed, false);
  assert.equal(flushed.reason, 'state_unavailable');
  s.applyReceipt('c1', [{ seq: 0, status: 'ingested' }], {});
  s.setRegistered({ ok: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(sha(join(d, 'state.json')), before);
  assert.equal(readFileSync(join(d, 'state.json'), 'utf8'), corrupt);
});

test('HF14-06c 未知未来版本/身份缺失只读拒绝不改写', () => {
  for (const content of [
    JSON.stringify({ v: 99, sourceId: 'future-id', conversations: {} }),
    JSON.stringify({ v: 1, conversations: {} }),
    JSON.stringify({ v: 1, sourceId: '', conversations: {} }),
    'not json at all',
    JSON.stringify([1, 2, 3]),
  ]) {
    const d = dir();
    writeFileSync(join(d, 'state.json'), content);
    const before = sha(join(d, 'state.json'));
    const s = new AdapterState(opts(d));
    assert.equal(s.stateUnavailable, true, content);
    assert.equal(s.sourceId, null, content);
    assert.equal(sha(join(d, 'state.json')), before, content);
  }
});

test('HF14-06d checkpoint 同身份恢复：坏原件保留、ACK 需对账、身份不变', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'keep-id' }));
  const rec = s.conversation('c1');
  rec.ackedUpTo = 7;
  s.dirty = true;
  await s.flush();
  assert.ok(existsSync(join(d, 'state.checkpoint.json')));
  // 模拟截断损坏。
  const corrupt = '{"v":1,"sourceId":"keep-id","convers';
  writeFileSync(join(d, 'state.json'), corrupt);
  const corruptSha = sha(join(d, 'state.json'));
  const s2 = new AdapterState(opts(d));
  assert.equal(s2.stateUnavailable, false);
  assert.equal(s2.sourceId, 'keep-id');
  assert.equal(s2.recoveredFromCheckpoint, true);
  assert.equal(s2.data.conversations.c1.ackedUpTo, 7);
  assert.equal(s2.data.conversations.c1.needsReconcile, true);
  assert.equal(s2.syncStateValid('c1'), false);
  // 坏原件逐字节保留在 corrupt 副本。
  assert.ok(s2.preservedCorruptFile);
  assert.equal(sha(s2.preservedCorruptFile), corruptSha);
  await s2.flush();
  const s3 = new AdapterState(opts(d));
  assert.equal(s3.sourceId, 'keep-id');
});

test('HF14-06e checkpoint 异源/篡改不恢复；state 缺失但 checkpoint 在不生成新身份', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'id-a' }));
  await s.flush();
  // 配置身份与 checkpoint 不一致 + state 损坏：不恢复、不生成。
  writeFileSync(join(d, 'state.json'), '{"v":1,');
  const s2 = new AdapterState(opts(d, { sourceId: 'id-b' }));
  assert.equal(s2.stateUnavailable, true);
  assert.equal(s2.sourceId, null);
  // checkpoint 篡改（哈希不符）不恢复。
  const d2 = dir();
  const t = new AdapterState(opts(d2, { sourceId: 'id-c' }));
  await t.flush();
  const cp = JSON.parse(readFileSync(join(d2, 'state.checkpoint.json'), 'utf8'));
  cp.state.conversations = { evil: { ackedUpTo: 999 } };
  writeFileSync(join(d2, 'state.checkpoint.json'), JSON.stringify(cp));
  writeFileSync(join(d2, 'state.json'), 'corrupt');
  const t2 = new AdapterState(opts(d2));
  assert.equal(t2.stateUnavailable, true);
  assert.equal(t2.sourceId, null);
  // state 被删但 checkpoint 完好：同身份恢复而非新身份。
  const d3 = dir();
  const u = new AdapterState(opts(d3, { sourceId: 'id-d' }));
  await u.flush();
  const { unlinkSync } = await import('node:fs');
  unlinkSync(join(d3, 'state.json'));
  const u2 = new AdapterState(opts(d3));
  assert.equal(u2.sourceId, 'id-d');
  assert.equal(u2.recoveredFromCheckpoint, true);
});

test('HF14-06f symlink state 不跟随不覆盖；旧合法无 v 形状可读', () => {
  const d = dir();
  const target = join(d, 'elsewhere.json');
  writeFileSync(target, JSON.stringify({ v: 1, sourceId: 'link-id', conversations: {} }));
  symlinkSync(target, join(d, 'state.json'));
  const s = new AdapterState(opts(d));
  assert.equal(s.stateUnavailable, true);
  assert.equal(s.sourceId, null);
  assert.equal(JSON.parse(readFileSync(target, 'utf8')).sourceId, 'link-id');
  const d2 = dir();
  writeFileSync(join(d2, 'state.json'), JSON.stringify({
    sourceId: 'legacy-id', conversations: {}, humanFingerprints: {},
  }));
  const s2 = new AdapterState(opts(d2));
  assert.equal(s2.stateUnavailable, false);
  assert.equal(s2.sourceId, 'legacy-id');
});

test('HF14-06g 权限错误与损坏分离（root 下跳过实际 chmod 断言）', () => {
  const d = dir();
  writeFileSync(join(d, 'state.json'), JSON.stringify({ v: 1, sourceId: 'perm-id', conversations: {} }));
  chmodSync(join(d, 'state.json'), 0o000);
  const s = new AdapterState(opts(d));
  if (process.getuid?.() === 0) {
    // root 可读 000 文件：只验证不生成新身份覆盖。
    assert.ok(s.sourceId === 'perm-id' || s.stateUnavailable);
  } else {
    assert.equal(s.stateUnavailable, true);
    assert.equal(s.loadError.reason, 'io_error');
    assert.equal(s.sourceId, null);
  }
  chmodSync(join(d, 'state.json'), 0o600);
});
