/**
 * HF23 R01 实例生命周期接入（施工单 §3 / §6 A01–A09 可测项）。
 *
 * 真实 Core 进程 + 真实 HTTP（fetch 计数/屏障包装）+ SQLite 持久
 * 结果断言，不只检查本地返回值。竞态一律 barrier 握手。
 * A09 的 state writer barrier 部分属 state 层（另一子任务），
 * 本文件只覆盖 Collector timer 清理与失权 stop 有界收尾。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';

import { AdapterState } from '../lib/state.js';
import { Collector } from '../lib/collector.js';
import { CoreClient, operationGateOf } from '../lib/core-client.js';
import { UsageObserver } from '../lib/usage-observe.js';
import { resolveConfig } from '../lib/config.js';
import { apply } from '../lib/index.js';
import {
  startCore, tempDir, waitFor, FakeHost, FakeSession, resetSeq,
  turnStart, turnEnd, userMessage, assistantMessage,
} from './harness.mjs';

for (const k of [
  'UMCM_CORE_URL', 'UMCM_SOURCE_ID', 'UMCM_ADAPTER_STATE_DIR',
  'UMCM_EVIDENCE_DIR', 'UMCM_LOG_LEVEL', 'UMCM_HOST', 'UMCM_PROFILE',
  'UMCM_WRITE_POLICY',
]) delete process.env[k];

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const SRC = 'hf23-src';

function rows(core, sql, ...params) {
  const d = new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
  try { return d.prepare(sql).all(...params); } finally { d.close(); }
}
const capsOf = (core) => JSON.parse(
  rows(core, 'SELECT capabilities_json FROM sources WHERE id=?', SRC)[0].capabilities_json);
const memCount = (core) => rows(core, 'SELECT COUNT(*) AS n FROM memories')[0].n;

/** 计数 fetch：记录 method+path；可选屏障钩子（返回 Promise 则等待）。 */
function countingFetch(log, hook = null) {
  return async (url, init) => {
    const u = new URL(url);
    const rec = { method: init?.method ?? 'GET', path: u.pathname };
    log.push(rec);
    if (hook !== null) await hook(rec, init);
    return fetch(url, init);
  };
}
function barrier() {
  let release; let enter;
  const enteredP = new Promise((r) => { enter = r; });
  const waitP = new Promise((r) => { release = r; });
  return { enteredP, waitP, enter, release };
}
async function enteredOrFail(g, label) {
  await Promise.race([
    g.enteredP,
    sleep(5000).then(() => { throw new Error(`barrier 未进入: ${label}`); }),
  ]);
}

function makeConfig(core, over = {}) {
  return resolveConfig({
    coreUrl: core.base, host: 'test-host', profile: 'test', sourceId: SRC,
    batchIntervalMs: 100, uploadTimeoutMs: 2000, toolTimeoutMs: 2000,
    backoffMinMs: 500, backoffMaxMs: 1500, logLevel: 'silent',
    ...over,
  }, {});
}
function makeInstance(core, dir, { config = makeConfig(core), fetchImpl = undefined } = {}) {
  const state = new AdapterState({ dir, logger: silent, sourceId: SRC, saveCoalesceMs: 5 });
  const operationGuard = () => operationGateOf(state);
  const client = new CoreClient({
    coreUrl: core.base, token: core.secrets.adapterToken, logger: silent,
    uploadTimeoutMs: config.uploadTimeoutMs, toolTimeoutMs: config.toolTimeoutMs,
    operationGuard, ...(fetchImpl ? { fetchImpl } : {}),
  });
  const collector = new Collector({ config, client, state, logger: silent, operationGuard });
  return { state, client, collector, config, operationGuard };
}
async function cleanup(...insts) {
  for (const i of insts) {
    try { await i.collector.stop({ drainTimeoutMs: 300 }); } catch { /* 清理 */ }
    try { i.state.finalizeOwnership('test_cleanup'); } catch { /* 清理 */ }
  }
}

test('A01/A04 失权后 ensureRegistered/flush/全部 Core 入口零发送，Core 保持 B，health 白名单', async (t) => {
  const core = await startCore();
  const dir = mkdtempSync(join(tmpdir(), 'hf23-a01-'));
  const logA = []; const logB = [];
  const a = makeInstance(core, dir, { fetchImpl: countingFetch(logA) });
  t.after(async () => { await cleanup(a); rmSync(dir, { recursive: true, force: true }); await core.stop(); });
  await a.state.flush();
  const b = makeInstance(core, dir, { fetchImpl: countingFetch(logB) });
  t.after(async () => cleanup(b));
  assert.equal(await b.collector.ensureRegistered({ marker: 'new-owner-B' }, {}), true);
  await b.state.flush();
  assert.equal(capsOf(core).marker, 'new-owner-B');
  assert.equal(a.collector.identityReady(), false, 'A identityReady 失权即 false');
  assert.equal(a.collector.canStartOperation(), false);

  logA.length = 0;
  const failuresBefore = a.client.connection.consecutiveFailures;
  assert.equal(await a.collector.ensureRegistered({ marker: 'revoked-owner-A' }, {}), false);
  await a.collector.flush();
  assert.equal(a.collector.start({}, {}), false, '失权 start 不复活');
  // A04：register/events/import/usage/治理/身份查询全部经最终发送点拒绝
  const attempts = [
    () => a.client.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: 'v', capabilities: { marker: 'revoked-owner-A' } }),
    () => a.client.postEvents({ v: 1, sourceId: SRC, conversationId: 'c', batchId: 'b1', events: [], mode: 'live' }),
    () => a.client.importEvent({
      envelope: {
        sourceId: SRC, conversationId: 'c', eventKey: 's0', kind: 'message', actor: 'human',
        phase: 'visible', rawEncoding: 'canonical_json', nativeType: 'user/message',
        rawSha256: '0'.repeat(64), text: null,
      },
      raw: Buffer.from('{}'), batchId: 'b2',
    }),
    () => a.client.call('POST', '/v1/usage', { body: { sourceId: SRC } }),
    () => a.client.call('POST', '/v1/memory/governance-write/v1', { body: {} }),
    () => a.client.call('GET', '/v1/status'),
    () => a.client.call('GET', '/v1/memory/capabilities'),
    () => a.client.getCheckpoint(SRC, 'c'),
    // options 不可清除 guard
    () => a.client.call('POST', '/v1/usage', { body: {}, operationGuard: null }),
    () => a.client.request({ method: 'POST', path: '/v1/usage', body: {}, operationGuard: undefined }),
    () => a.client.registerSource(
      { sourceId: SRC, host: 'h', profile: 'p', version: 'v', capabilities: {} },
      { operationGuard: null }),
  ];
  for (const attempt of attempts) {
    await assert.rejects(attempt, (err) => {
      assert.equal(err.code, 'state_owner_revoked');
      assert.equal(err.committed, false);
      assert.equal(err.retryable, false);
      assert.equal(err.terminal, true);
      return true;
    });
  }
  assert.deepEqual(logA, [], 'A 失权后 HTTP 新请求数必须为 0');
  assert.equal(capsOf(core).marker, 'new-owner-B', 'Core capabilities 保持 B');
  assert.equal(a.client.connection.consecutiveFailures, failuresBefore, '本地拒绝不计 backoff');
  assert.equal(a.client.connection.nextRetryAtMs, 0);
  // 纯 GET /health 诊断白名单保留，且不授权继续操作
  const health = await a.client.health({ timeoutMs: 1500 });
  assert.ok(health !== null && typeof health === 'object');
  assert.deepEqual(logA, [{ method: 'GET', path: '/health' }]);
  assert.equal(await a.collector.ensureRegistered({ marker: 'revoked-owner-A' }, {}), false);
  assert.equal(capsOf(core).marker, 'new-owner-B');
});

test('A04 UsageObserver 失权后不排队不发送，pending 如实保留；finalized 原因如实', async () => {
  let gate = { ok: true };
  const sent = [];
  const usage = new UsageObserver({
    config: {
      usageEventTypes: ['llm/usage'],
      usagePaths: {
        requestKey: 'data.requestKey', attemptKey: 'data.attemptKey', revision: 'data.revision',
        uncachedIn: 'data.in', cachedIn: null, cacheWrite: null, outTokens: 'data.out', final: 'data.final',
      },
      usageCategory: 'foreground', usageFieldSemantics: 'test',
    },
    sourceId: SRC,
    client: { call: async (m, p, o) => { sent.push({ m, p, o }); return { result: 'ok' }; } },
    logger: silent,
    operationGuard: () => gate,
  });
  const ev = (k) => ({
    type: 'llm/usage', seq: 1,
    data: { requestKey: k, attemptKey: 'a1', revision: 1, in: 10, out: 5, final: true },
  });
  usage.observe(ev('r1'));
  await waitFor(() => sent.length === 1, 3000, 'usage 首条发送');
  gate = { ok: false, reason: 'state_finalized' };
  usage.observe(ev('r2'));
  await usage.flush();
  assert.equal(sent.length, 1, 'finalize 后零发送');
  assert.equal(usage.snapshot().pending, 0, '失权 observe 不排队');
  assert.equal(usage.snapshot().operationGate.reason, 'state_finalized');
  // 已排队 pending 在失权后 flush 不发送、不丢弃
  gate = { ok: true };
  usage.pending.push({ sourceId: SRC, requestKey: 'r3', attemptKey: 'a1', granularity: 'attempt', revision: 1 });
  gate = { ok: false, reason: 'state_owner_revoked' };
  await usage.flush();
  assert.equal(sent.length, 1);
  assert.equal(usage.snapshot().pending, 1, 'pending 如实保留');
});

test('A02 A flush 停在 probe await、B 接管后释放：A 不再发 batch，Core 事件为 B 所交', async (t) => {
  const core = await startCore();
  const dir = mkdtempSync(join(tmpdir(), 'hf23-a02-'));
  const logA = []; const logB = [];
  const g = barrier();
  let armed = false;
  const a = makeInstance(core, dir, {
    config: makeConfig(core, { batchIntervalMs: 5000 }),
    fetchImpl: countingFetch(logA, async (rec) => {
      if (armed && rec.method === 'GET' && rec.path === '/v1/status') {
        armed = false; g.enter(); await g.waitP;
      }
    }),
  });
  t.after(async () => { await cleanup(a); rmSync(dir, { recursive: true, force: true }); await core.stop(); });
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  resetSeq(0);
  const session = new FakeSession({ id: 'conv-a02' });
  armed = true; // session_created 的 identity probe 停在屏障，flush 加入同一在途 probe
  a.collector.onSessionCreated(session);
  for (const e of [turnStart(1), assistantMessage('回复一'), assistantMessage('回复二')]) {
    session.append(e);
    a.collector.onSessionEvent(session, e);
  }
  const flushP = a.collector.flush();
  await enteredOrFail(g, 'A probe barrier');
  // B 接管并完成登记与同一会话提交
  const b = makeInstance(core, dir, { fetchImpl: countingFetch(logB) });
  t.after(async () => cleanup(b));
  assert.equal(await b.collector.ensureRegistered({ marker: 'new-owner-B' }, {}), true);
  b.collector.onSessionCreated(session);
  await b.collector.flush();
  await waitFor(
    () => rows(core, 'SELECT COUNT(*) AS n FROM events WHERE conversation_id=?', 'conv-a02')[0].n >= 3,
    5000, 'B 事件落库');
  const aEventsBefore = logA.filter((r) => r.path === '/v1/events').length;
  g.release();
  await flushP;
  await sleep(150);
  assert.equal(
    logA.filter((r) => r.path === '/v1/events').length, aEventsBefore,
    'A 释放后不再发后续 batch');
  assert.equal(logA.filter((r) => r.path === '/v1/sources/register').length, 1, 'A 不补注册');
  assert.equal(capsOf(core).marker, 'new-owner-B');
  const evRows = rows(core,
    'SELECT event_key FROM events WHERE conversation_id=? ORDER BY native_seq', 'conv-a02');
  assert.equal(evRows.length, 3, 'Core 事件集合正确且无重复');
});

test('A05 请求失权前已发送、响应 B 接管后才到：结果如实、不报假零写、不发第二次、B 对账不重', async (t) => {
  const core = await startCore();
  const dir = mkdtempSync(join(tmpdir(), 'hf23-a05-'));
  const logA = []; const logB = [];
  const g = barrier();
  let armed = false;
  // 屏障在真实 fetch 之后：请求已提交 Core，仅响应迟到
  const fetchA = async (url, init) => {
    const u = new URL(url);
    logA.push({ method: init?.method ?? 'GET', path: u.pathname });
    const res = await fetch(url, init);
    if (armed && u.pathname === '/v1/events') { armed = false; g.enter(); await g.waitP; }
    return res;
  };
  const a = makeInstance(core, dir, { fetchImpl: fetchA });
  t.after(async () => { await cleanup(a); rmSync(dir, { recursive: true, force: true }); await core.stop(); });
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  resetSeq(0);
  const session = new FakeSession({ id: 'conv-a05' });
  a.collector.onSessionCreated(session);
  for (const e of [userMessage('A05 真人消息', { id: 'm-a05' })]) {
    session.append(e);
    a.collector.onSessionEvent(session, e);
  }
  armed = true;
  const flushP = a.collector.flush();
  await enteredOrFail(g, 'A events response barrier');
  const b = makeInstance(core, dir, { fetchImpl: countingFetch(logB) });
  t.after(async () => cleanup(b));
  assert.equal(await b.collector.ensureRegistered({ marker: 'new-owner-B' }, {}), true);
  g.release();
  await flushP;
  assert.equal(a.collector.pendingCount(), 0, '已发请求真实 ACK 如实应用，不报假零写/pending');
  assert.equal(logA.filter((r) => r.path === '/v1/events').length, 1, 'A 不再发第二次');
  assert.equal(capsOf(core).marker, 'new-owner-B', 'A 迟到回执不覆盖 B 登记');
  // B 对账：同会话快照重读提交，Core 幂等不重不丢
  b.collector.onSessionCreated(session);
  await b.collector.flush();
  await sleep(150);
  const evRows = rows(core, 'SELECT event_key FROM events WHERE conversation_id=?', 'conv-a05');
  assert.equal(evRows.length, 1, 'B 对账不丢不重');
});

test('A06/HF24 A 登记已发送响应迟到、B 接管登记最终 B（legacy 等待明确结果/ordered CAS 不等待）；超时 unknown 如实', async (t) => {
  const core = await startCore();
  const dir = mkdtempSync(join(tmpdir(), 'hf23-a06-'));
  const order = [];
  const g = barrier();
  let armed = true;
  const fetchA = async (url, init) => {
    const u = new URL(url);
    order.push(`A:${init?.method} ${u.pathname}`);
    const res = await fetch(url, init);
    if (armed && u.pathname === '/v1/sources/register') { armed = false; g.enter(); await g.waitP; }
    return res;
  };
  const a = makeInstance(core, dir, { fetchImpl: fetchA });
  t.after(async () => { await cleanup(a); rmSync(dir, { recursive: true, force: true }); await core.stop(); });
  const regA = a.collector.ensureRegistered({ marker: 'owner-A' }, {});
  await enteredOrFail(g, 'A register response barrier');
  const b = makeInstance(core, dir, {
    fetchImpl: countingFetch([], async (rec) => { order.push(`B:${rec.method} ${rec.path}`); }),
  });
  t.after(async () => cleanup(b));
  const regB = b.collector.ensureRegistered({ marker: 'new-owner-B' }, {});
  await sleep(200);
  // HF24：legacy 时 B 只做 health 协商、等待 A 明确结果前不 POST；
  // ordered 时 B 可凭 CAS 立即登记。两种协议下 A 迟到都不得覆盖 B。
  if (b.collector.registrationProtocol === 'legacy') {
    assert.equal(order.some((x) => x.startsWith('B:POST')), false, 'legacy B 等待旧登记完成前不发送');
  }
  g.release();
  assert.equal(await regA, false, 'A 历史结果不成为当前确认（失权后不 setRegistered）');
  assert.equal(await regB, true, 'B 真实登记');
  assert.equal(capsOf(core).marker, 'new-owner-B', '稳定最终 B capabilities');
  assert.equal(b.collector.status().registrationConfirmed, true);

  // 超时 unknown：旧登记永不 settle（客户端超时后服务端不可知）
  const dir2 = mkdtempSync(join(tmpdir(), 'hf23-a06b-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  const g2 = barrier();
  const cfgFast = makeConfig(core, { uploadTimeoutMs: 200 });
  const a2 = makeInstance(core, dir2, {
    config: cfgFast,
    fetchImpl: async (url, init) => {
      const u = new URL(url);
      if (u.pathname === '/v1/sources/register') { g2.enter(); await g2.waitP; }
      return fetch(url, init);
    },
  });
  t.after(async () => cleanup(a2));
  const regA2 = a2.collector.ensureRegistered({ marker: 'owner-A2' }, {});
  await enteredOrFail(g2, 'A2 register hang');
  const logB2 = [];
  const b2 = makeInstance(core, dir2, { config: cfgFast, fetchImpl: countingFetch(logB2) });
  t.after(async () => cleanup(b2));
  const b2First = await b2.collector.ensureRegistered({ marker: 'new-owner-B2' }, {});
  if (b2.collector.registrationProtocol === 'ordered_v1') {
    // ordered：B 不等 A2 settle，CAS 使 A2 迟到冲突/未知不覆盖 B2。
    assert.equal(b2First, true);
    g2.release();
    await regA2;
    assert.equal(capsOf(core).marker, 'new-owner-B2');
  } else {
    // legacy：等待超时如实 unknown 且零 POST；A2 settle 为 unknown 后
    // 未决标记传后继，读回/到期不算证明，B2 仍不假恢复（HF24 §3.2.5）。
    assert.equal(b2First, false, '等待超时如实 unknown，不冒充已登记');
    assert.equal(b2.collector.registrationUnknown, 'prior_registration_unknown');
    assert.deepEqual(logB2.filter((r) => r.method === 'POST'), [], 'unknown 时 B 不发送登记');
    g2.release();
    await regA2;
    assert.equal(await b2.collector.ensureRegistered({ marker: 'new-owner-B2' }, {}), false,
      'legacy unknown 未决标记传后继，不自动释放');
    assert.equal(capsOf(core).marker, 'new-owner-B', '未假恢复、未覆盖');
  }
});

test('A07 普通 stop→start 同一 owner 恢复登记/提交/force flush', async (t) => {
  const core = await startCore();
  const dir = mkdtempSync(join(tmpdir(), 'hf23-a07-'));
  const a = makeInstance(core, dir);
  t.after(async () => { await cleanup(a); rmSync(dir, { recursive: true, force: true }); await core.stop(); });
  a.collector.start({ marker: 'A' }, {});
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  resetSeq(0);
  const session = new FakeSession({ id: 'conv-a07' });
  a.collector.onSessionCreated(session);
  const e1 = userMessage('A07 第一轮', { id: 'm-a07-1' });
  session.append(e1);
  a.collector.onSessionEvent(session, e1);
  await a.collector.flush();
  await waitFor(() => a.state.isAcked('conv-a07', e1.seq), 5000, '首轮 ACK');
  const stopped = await a.collector.stop();
  assert.equal(stopped.drained, true, JSON.stringify(stopped));
  assert.equal(a.state.isStateOwner(), true, '普通 stop 保留 owner');
  assert.notEqual(a.collector.start({ marker: 'A' }, {}), false, 'stop→start 恢复');
  const e2 = userMessage('A07 第二轮', { id: 'm-a07-2' });
  session.append(e2);
  a.collector.onSessionEvent(session, e2);
  await a.collector.flush();
  await waitFor(() => a.state.isAcked('conv-a07', e2.seq), 5000, '恢复后 ACK');
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  const flushed = await a.state.flush();
  assert.equal(flushed.flushed, true, 'force flush 正常');
});

test('A03/A08 index.apply 旧工具句柄失权零写、B 同条件可写；await 准备中失权不发最终写', async (t) => {
  const core = await startCore();
  const stateDir = tempDir('hf23-a03-state-');
  const realFetch = globalThis.fetch;
  const log = [];
  let capsBarrier = null; // 实际屏障点：证据取证的 GET /v1/status probe
  globalThis.fetch = async (url, init) => {
    const u = new URL(url);
    log.push({ method: init?.method ?? 'GET', path: u.pathname });
    const res = await realFetch(url, init);
    if (capsBarrier !== null && u.pathname === '/v1/status') {
      const g = capsBarrier; capsBarrier = null; g.enter(); await g.waitP;
    }
    return res;
  };
  t.after(async () => { globalThis.fetch = realFetch; await core.stop(); });
  const cfg = (over = {}) => ({
    coreUrl: core.base, token: core.secrets.adapterToken, stateDir,
    sourceId: SRC, batchIntervalMs: 100, uploadTimeoutMs: 2000, toolTimeoutMs: 2000,
    backoffMinMs: 500, backoffMaxMs: 1500, logLevel: 'silent',
    writePolicy: 'human_turn', writeAuthorizationPhrases: ['请帮我记住'],
    ...over,
  });
  const hostA = new FakeHost();
  const disposeA = apply(hostA, cfg());
  t.after(async () => { try { await disposeA(); } catch { /* 清理 */ } });
  resetSeq(0);
  const session = new FakeSession({ id: 'conv-a03' });
  hostA.emit('session/created', session);
  for (const e of [turnStart(1), userMessage('请帮我记住：我住在杭州', { id: 'm-a03' })]) {
    session.append(e);
    hostA.emit('session/event', session, e);
  }
  await waitFor(async () => {
    const r = await hostA.executeTool('umcm_status', { detail: 'diagnostics' }, {});
    const s = r.data.collector.sessions.find((x) => x.conversationId === 'conv-a03');
    return s?.coverage?.ackedUpTo >= 1 ? true : null;
  }, 10000, 'A 证据 ACK');

  // A 准备阶段（证据取证 probe await）中被 B 接管：最终写不得发送
  const g = barrier();
  capsBarrier = g;
  const writeP = hostA.executeTool('memory_update', {
    action: 'create', scope: 'global', scopeId: '*',
    subjectKey: 'city', kind: 'fact', text: '用户住在杭州',
  }, { session });
  await enteredOrFail(g, 'A evidence probe barrier');
  const hostB = new FakeHost();
  const disposeB = apply(hostB, cfg());
  t.after(async () => { try { await disposeB(); } catch { /* 清理 */ } });
  await sleep(300); // B health+register 落定
  log.length = 0;
  g.release();
  const blocked = await writeP;
  assert.equal(blocked.ok, false, JSON.stringify(blocked));
  assert.equal(memCount(core), 0, '失权后最终写入零落库');
  assert.equal(
    log.filter((r) => r.path.includes('governance-write') || r.path === '/v1/memory/update').length,
    0, '最终写请求未发送');

  // 旧工具句柄再次调用：identityGateError 同一 gate，零 HTTP
  log.length = 0;
  const oldHandle = await hostA.executeTool('memory_update', {
    action: 'create', scope: 'global', scopeId: '*',
    subjectKey: 'city', kind: 'fact', text: '用户住在杭州',
  }, { session });
  assert.equal(oldHandle.ok, false);
  assert.equal(oldHandle.status, 'state_owner_revoked', JSON.stringify(oldHandle));
  assert.equal(oldHandle.data.committed, false);
  assert.deepEqual(log, [], '旧句柄零 HTTP 新请求');
  const oldSearch = await hostA.executeTool('memory_search', { query: '杭州' }, { session });
  assert.equal(oldSearch.ok, false, '旧句柄身份相关读亦拒绝');
  assert.deepEqual(log, [], '旧句柄读零 HTTP');
  // 旧实例 status 诊断（health 白名单）仍可用
  const oldStatus = await hostA.executeTool('umcm_status', {}, { session });
  assert.equal(oldStatus.ok, true, '本地诊断保留');
  assert.ok(log.every((r) => r.path === '/health'), `诊断仅 health: ${JSON.stringify(log)}`);

  // B 同授权条件合法操作
  hostB.emit('session/created', session);
  for (const e of [turnStart(2), userMessage('请帮我记住：我住在杭州', { id: 'm-a03-b' })]) {
    session.append(e);
    hostB.emit('session/event', session, e);
  }
  await waitFor(async () => {
    const r = await hostB.executeTool('umcm_status', { detail: 'diagnostics' }, {});
    const s = r.data.collector.sessions.find((x) => x.conversationId === 'conv-a03');
    return s?.coverage?.ackedUpTo >= 3 ? true : null;
  }, 10000, 'B 证据 ACK');
  const allowed = await hostB.executeTool('memory_update', {
    action: 'create', scope: 'global', scopeId: '*',
    subjectKey: 'city', kind: 'fact', text: '用户住在杭州',
  }, { session });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(memCount(core), 1, 'B 合法写入落库');
});

test('A08 apply A→B→C、await/未 await dispose、重复 dispose、不同目录独立、模块副本接管', async (t) => {
  const core = await startCore();
  t.after(async () => core.stop());
  const dir = tempDir('hf23-a08-state-');
  const dir2 = tempDir('hf23-a08-state2-');
  const cfg = (stateDir, sourceId) => ({
    coreUrl: core.base, token: core.secrets.adapterToken, stateDir, sourceId,
    batchIntervalMs: 100, uploadTimeoutMs: 2000, toolTimeoutMs: 2000,
    backoffMinMs: 500, backoffMaxMs: 1500, logLevel: 'silent',
  });
  const hostA = new FakeHost();
  const disposeA = apply(hostA, cfg(dir, 'hf23-a08-src'));
  await sleep(200);
  const hostB = new FakeHost();
  const disposeB = apply(hostB, cfg(dir, 'hf23-a08-src')); // 未 await A dispose 即接管
  await sleep(200);
  const oldSearch = await hostA.executeTool('memory_search', { query: 'x' }, {});
  assert.equal(oldSearch.ok, false, 'A 旧句柄被 gate 拒绝');
  await disposeA(); // 迟到 dispose 不影响 B
  await disposeA(); // 重复 dispose 幂等
  const bStatus = await hostB.executeTool('umcm_status', { detail: 'summary' }, {});
  assert.equal(bStatus.ok, true, 'B 不受 A 迟到 dispose 影响');
  // 不同目录独立实例同时可用（不用全局一把锁）
  const hostD = new FakeHost();
  const disposeD = apply(hostD, cfg(dir2, 'hf23-a08-src2'));
  await sleep(200);
  assert.equal((await hostD.executeTool('umcm_status', {}, {})).ok, true);
  assert.equal((await hostB.executeTool('umcm_status', {}, {})).ok, true);
  await disposeD();
  // 模块副本 apply 同目录接管 C
  const copy = await import(`../lib/index.js?hf23copy=${Date.now()}`);
  const hostC = new FakeHost();
  const disposeC = copy.apply(hostC, cfg(dir, 'hf23-a08-src'));
  await sleep(200);
  assert.equal((await hostB.executeTool('memory_search', { query: 'x' }, {})).ok, false,
    'B 被模块副本 C 接管后旧句柄拒绝');
  assert.equal((await hostC.executeTool('umcm_status', {}, {})).ok, true);
  await disposeB();
  await disposeC();
  await disposeC();
});

test('A09 失权 timer 清理与 stop 有界收尾：pending 保留、不假报 drained', async (t) => {
  const core = await startCore();
  const dir = mkdtempSync(join(tmpdir(), 'hf23-a09-'));
  const a = makeInstance(core, dir);
  t.after(async () => { await cleanup(a); rmSync(dir, { recursive: true, force: true }); await core.stop(); });
  a.collector.start({ marker: 'A' }, {});
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  resetSeq(0);
  const session = new FakeSession({ id: 'conv-a09' });
  a.collector.onSessionCreated(session);
  const e = assistantMessage('待提交事件');
  session.append(e);
  a.collector.onSessionEvent(session, e);
  assert.ok(a.collector.pendingCount() >= 1);
  const b = makeInstance(core, dir);
  t.after(async () => cleanup(b));
  assert.equal(await b.collector.ensureRegistered({ marker: 'new-owner-B' }, {}), true);
  // 失权观测后 timer 全清
  await a.collector.flush();
  assert.equal(a.collector.timer, null);
  assert.equal(a.collector.intakeTimer, null);
  assert.equal(a.collector.identityTimer, null);
  const t0 = Date.now();
  const stopped = await a.collector.stop({ drainTimeoutMs: 5000 });
  assert.ok(Date.now() - t0 < 3000, '失权 stop 有界收尾不等待满 drain 超时');
  assert.equal(stopped.drained, false, '不假报 drained');
  assert.equal(stopped.reason, 'state_owner_revoked');
  assert.ok(stopped.pending >= 1, 'pending 如实保留');
  assert.equal(capsOf(core).marker, 'new-owner-B');
});
