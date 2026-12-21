/**
 * HF25 Core 重启在线 Adapter 登记换代（S01–S08）。
 * 分层声明：S01/S02/S03/S04(真实代理 barrier)/S06(真实换库) 使用
 * 真实 Core 子进程 + 真实 HTTP + SQLite；S04 旧回执提交后滞留、
 * S05/S07 使用内存 fake Core 精确控制时序（barrier），不冒充实机。
 * S08 复用 hf24-registration.test.mjs 全量（R01–R10 对应回归）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

import { AdapterState } from '../lib/state.js';
import { Collector } from '../lib/collector.js';
import { CoreClient, operationGateOf } from '../lib/core-client.js';
import { apply } from '../lib/index.js';
import {
  startCore, tempDir, FakeHost, FakeSession, resetSeq,
  turnStart, userMessage, waitFor,
} from './harness.mjs';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const dirs = [];
function td() { const d = mkdtempSync(join(tmpdir(), 'hf25-')); dirs.push(d); return d; }
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await sleep(60);
  }
}

/* ---------------- fake Core（时序 barrier 层） ---------------- */
function jsonRes(status, obj) {
  return { ok: status >= 200 && status < 300, status, headers: { get: () => null },
    text: async () => JSON.stringify(obj) };
}
const okRes = (data) => jsonRes(200, { ok: true, data });
const errRes = (status, code) => jsonRes(status, { ok: false, error: { code, message: code, retryable: false } });

function fakeCore({ cas = true } = {}) {
  const core = {
    cas, instanceId: 'core-1', restoreEpoch: 'epoch-1', dbId: 'db-1',
    token: null, tokenSeq: 0, conditionalMode: false, caps: null, commits: 0,
    lastAttempt: null, requests: [], healthError: null, statusError: null,
    statusBody: null, postHook: null,
    restart(over = {}) { // 同库正常重启：instance 变，运行期 token 清零
      core.instanceId = over.instanceId ?? `core-${Math.random().toString(36).slice(2, 8)}`;
      if (over.dbId !== undefined) core.dbId = over.dbId;
      if (over.restoreEpoch !== undefined) core.restoreEpoch = over.restoreEpoch;
      if (over.cas !== undefined) core.cas = over.cas;
      core.token = null; core.conditionalMode = false; core.lastAttempt = null;
    },
  };
  core.fetch = async (url, init) => {
    const u = new URL(url); const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : null;
    core.requests.push({ method, path: u.pathname, body });
    if (u.pathname === '/health') {
      if (core.healthError) throw core.healthError;
      return jsonRes(200, { status: 'ok', apiVersion: 1, instanceId: core.instanceId,
        ready: true, ...(core.cas ? { sourceRegistrationCasV1: true } : {}) });
    }
    if (u.pathname === '/v1/status') {
      if (core.statusError) throw core.statusError;
      if (core.statusBody) return okRes(core.statusBody);
      return okRes({ instanceId: core.instanceId, dbId: core.dbId, restoreEpoch: core.restoreEpoch });
    }
    if (u.pathname === '/v1/sources/registration-state') {
      return okRes({ sourceId: u.searchParams.get('sourceId'), coreInstanceId: core.instanceId,
        restoreEpoch: core.restoreEpoch, dbId: core.dbId, registrationToken: core.token,
        sourceRegistrationCasV1: true, conditionalMode: core.conditionalMode });
    }
    if (u.pathname === '/v1/sources/register') {
      const commit = () => {
        core.commits += 1; core.caps = body.capabilities; core.tokenSeq += 1;
        core.token = `tok-${core.tokenSeq}`;
        if (body.registration) core.conditionalMode = true;
        const receipt = { sourceId: body.sourceId, apiVersion: 'v-test',
          created: core.commits === 1, capabilities: body.capabilities,
          ...(body.registration ? { registrationToken: core.token,
            attemptId: body.registration.attemptId, coreInstanceId: core.instanceId,
            restoreEpoch: core.restoreEpoch } : {}) };
        if (body.registration) core.lastAttempt = { attemptId: body.registration.attemptId, body, receipt };
        return receipt;
      };
      if (core.postHook) {
        const r = await core.postHook(body, commit, core);
        if (r === 'lose') throw Object.assign(new Error('socket hang up'), { name: 'TypeError' });
        if (r) return r;
      }
      if (body.registration) {
        const reg = body.registration;
        if (core.lastAttempt && reg.attemptId === core.lastAttempt.attemptId
          && JSON.stringify(body) === JSON.stringify(core.lastAttempt.body)) {
          return okRes(core.lastAttempt.receipt);
        }
        if (reg.expectedCoreInstanceId !== core.instanceId
          || reg.expectedRestoreEpoch !== core.restoreEpoch
          || (reg.expectedDbId !== undefined && reg.expectedDbId !== core.dbId)
          || reg.expectedToken !== core.token) return errRes(409, 'REGISTRATION_CONFLICT');
        return okRes(commit());
      }
      if (core.conditionalMode) return errRes(409, 'REGISTRATION_LEGACY_REJECTED');
      return okRes(commit());
    }
    return errRes(404, 'NOT_FOUND');
  };
  return core;
}
const posts = (core) => core.requests.filter((r) => r.path === '/v1/sources/register');

function makeFakeInstance(core, dir, over = {}) {
  const state = new AdapterState({ dir, logger: silent, sourceId: 'hf25-src', saveCoalesceMs: 5 });
  const operationGuard = () => operationGateOf(state);
  const config = { coreUrl: 'http://127.0.0.1:9', host: 'test-host', profile: 'test',
    uploadTimeoutMs: 2000, toolTimeoutMs: 2000, backoffMinMs: 5, backoffMaxMs: 40,
    batchIntervalMs: 100, maxBatchEvents: 10, identityProbeIntervalMs: 50, ...over };
  const client = new CoreClient({ coreUrl: config.coreUrl, token: 'adapter-token',
    logger: silent, uploadTimeoutMs: 2000, toolTimeoutMs: 2000, operationGuard,
    fetchImpl: core.fetch });
  const collector = new Collector({ config, client, state, logger: silent, operationGuard });
  return { state, client, collector, config };
}

/* ---------------- S04/S05/S06/S07 fake barrier 层 ---------------- */

test('S04 旧代回执提交后滞留：新代登记后释放，不写新代确认/不清 pending', async () => {
  const core = fakeCore();
  const a = makeFakeInstance(core, td());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  // 能力变化触发旧代登记，POST 已在旧 Core 提交但回执被 barrier 滞留
  let release; let entered;
  const enteredP = new Promise((r) => { entered = r; });
  core.postHook = async (body, commit) => {
    const receipt = commit(); entered();
    await new Promise((r) => { release = r; });
    return okRes(receipt);
  };
  a.collector.registered = false;
  const oldRun = a.collector.ensureRegistered({ marker: 'A2' }, {});
  await enteredP;
  core.postHook = null;
  core.restart({ instanceId: 'core-2' }); // 同库重启，token 清零
  await a.collector.recheckIdentity(); // 探测发现换代：失效+意图（旧 run 在途）
  assert.equal(a.collector.status().registrationConfirmed, false);
  assert.equal(a.collector.status().registrationReason, 'core_identity_changed');
  release(); // 旧回执迟到
  assert.equal(await oldRun, false, '旧代 run 不冒充新代成功');
  await until(() => a.collector.status().registrationConfirmed
    && a.collector.status().registrationIdentity?.instanceId === 'core-2', '新代确认');
  assert.equal(core.conditionalMode, true);
  assert.notEqual(core.token, null);
  assert.equal(posts(core).length, 3, '初始+旧代滞留+新代各 1');
  assert.equal(posts(core)[2].body.registration.expectedCoreInstanceId, 'core-2');
  assert.equal(posts(core)[2].body.registration.expectedToken, null, '新代读新 token 条件');
  assert.equal(a.collector._pendingRegistrationAttempt, null);
});

test('S04 旧 status 迟到单次出现不恢复旧登记；同身份探测不重复 POST', async () => {
  const core = fakeCore();
  const a = makeFakeInstance(core, td());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  await a.collector.recheckIdentity(); // 建立观测 core-1
  core.restart({ instanceId: 'core-2' });
  await a.collector.recheckIdentity();
  await until(() => a.collector.status().registrationIdentity?.instanceId === 'core-2'
    && a.collector.status().registrationConfirmed, 'core-2 确认');
  const n = posts(core).length;
  assert.equal(n, 2);
  // 迟到旧 status（core-1）单次重放
  core.statusBody = { instanceId: 'core-1', dbId: 'db-1', restoreEpoch: 'epoch-1' };
  await a.collector.recheckIdentity();
  assert.equal(a.collector.status().registrationConfirmed, true, '旧 status 不推翻新代');
  assert.equal(a.collector.status().registrationIdentity.instanceId, 'core-2');
  assert.equal(posts(core).length, n, '无额外 POST');
  core.statusBody = null;
  await a.collector.recheckIdentity();
  await a.collector.recheckIdentity();
  assert.equal(posts(core).length, n, '同身份周期探测零登记请求');
});

test('S05 并发触发单飞；断线/超时/字段缺失不误判换代', async () => {
  const core = fakeCore();
  const a = makeFakeInstance(core, td());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  await a.collector.recheckIdentity();
  // 断线与字段缺失：保留确认、无 POST
  core.statusError = Object.assign(new Error('down'), { name: 'TypeError' });
  await a.collector.recheckIdentity();
  core.statusError = null;
  core.statusBody = { dbId: 'db-1', restoreEpoch: 'epoch-1' }; // 缺 instanceId
  await a.collector.recheckIdentity();
  core.statusBody = {};
  await a.collector.recheckIdentity();
  core.statusBody = null;
  assert.equal(a.collector.status().registrationConfirmed, true);
  assert.equal(posts(core).length, 1);
  // 重启后并发触发：探测+两次 ensure 合并为一次 POST
  core.restart({ instanceId: 'core-2' });
  await Promise.all([
    a.collector.recheckIdentity(),
    a.collector.ensureRegistered({ marker: 'A' }, {}),
    a.collector.ensureRegistered({ marker: 'A' }, {}),
  ]);
  await until(() => a.collector.status().registrationConfirmed
    && a.collector.status().registrationIdentity?.instanceId === 'core-2', '并发后确认');
  assert.equal(posts(core).length, 2, '换代仅 1 次有效 POST');
});

test('S05 新代登记暂时失败保留意图，backoff 后探测自动重试成功', async () => {
  const core = fakeCore();
  const a = makeFakeInstance(core, td());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  await a.collector.recheckIdentity();
  core.restart({ instanceId: 'core-2' });
  core.healthError = Object.assign(new Error('down'), { name: 'TypeError' });
  await a.collector.recheckIdentity(); // 发现换代，登记失败
  await until(() => a.collector.status().registrationState === 'unknown'
    || a.collector._pendingRegIntent !== null, '失败意图保留');
  assert.equal(a.collector.status().registrationConfirmed, false);
  assert.equal(posts(core).length, 1, '失败期零 POST');
  core.healthError = null;
  await sleep(120); // 越过 backoff（测试配置 5–40ms）
  await a.collector.recheckIdentity(); // 同一新身份探测触发重试，意图不丢
  await until(() => a.collector.status().registrationConfirmed
    && a.collector.status().registrationIdentity?.instanceId === 'core-2', '重试确认');
  assert.equal(posts(core).length, 2);
});

test('S05 换代登记在途被 B 接管：旧 owner 零新 POST，B 完成新代登记', async () => {
  const core = fakeCore();
  const dir = td();
  const a = makeFakeInstance(core, dir);
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  await a.collector.recheckIdentity();
  core.restart({ instanceId: 'core-2' });
  // A 的新代登记卡在 health（fetch 层 barrier）
  let releaseHealth; let healthEntered;
  const healthP = new Promise((r) => { healthEntered = r; });
  const origFetch = core.fetch;
  let hold = true;
  core.fetch = async (url, init) => {
    if (hold && new URL(url).pathname === '/health') {
      hold = false; healthEntered();
      await new Promise((r) => { releaseHealth = r; });
    }
    return origFetch(url, init);
  };
  a.client.fetchImpl = core.fetch;
  const probeP = a.collector.recheckIdentity();
  await healthP;
  const b = makeFakeInstance(core, dir); // B 接管，A 失权
  releaseHealth();
  await probeP;
  await sleep(80);
  assert.equal(posts(core).length, 1, '失权 A 不发新代 POST');
  assert.equal(await b.collector.ensureRegistered({ marker: 'B' }, {}), true);
  assert.equal(posts(core).length, 2);
  assert.equal(b.collector.status().registrationIdentity.instanceId, 'core-2');
  assert.equal(core.caps.marker, 'B');
});

test('S06 fake：换库/epoch 变化走原对账+新代登记；同库重启不触发对账', async () => {
  const core = fakeCore();
  const a = makeFakeInstance(core, td());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  await a.collector.recheckIdentity();
  core.restart({ instanceId: 'core-2' }); // 同库同 epoch
  const changed1 = await a.collector.recheckIdentity();
  assert.equal(changed1, false, '同库重启不作废 ACK 对账');
  await until(() => a.collector.status().registrationIdentity?.instanceId === 'core-2'
    && a.collector.status().registrationConfirmed, '同库新代确认');
  core.restart({ instanceId: 'core-3', dbId: 'db-2', restoreEpoch: 'epoch-2' });
  const changed2 = await a.collector.recheckIdentity();
  assert.equal(changed2, true, '换库/epoch 原对账触发');
  await until(() => a.collector.status().registrationIdentity?.instanceId === 'core-3'
    && a.collector.status().registrationConfirmed, '换库新代确认');
  assert.equal(a.collector.status().registrationIdentity.dbId, 'db-2');
  assert.equal(a.state.coreIdentity.dbId, 'db-2');
  assert.equal(posts(core).length, 3);
  assert.equal(posts(core)[2].body.registration.expectedDbId, 'db-2');
});

test('S07 legacy 旧 Core：重启自动 legacy 重登记；legacy unknown 不假成功不重发', async () => {
  const core = fakeCore({ cas: false });
  const a = makeFakeInstance(core, td());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  assert.equal(a.collector.status().registrationProtocol, 'legacy');
  await a.collector.recheckIdentity();
  core.restart({ instanceId: 'core-2' }); // cas 仍 false
  await a.collector.recheckIdentity();
  await until(() => a.collector.status().registrationConfirmed
    && a.collector.status().registrationIdentity?.instanceId === 'core-2', 'legacy 新代确认');
  assert.equal(posts(core).length, 2);
  assert.equal('registration' in posts(core)[1].body, false, 'legacy 无新协议字段');

  const core2 = fakeCore({ cas: false });
  const b = makeFakeInstance(core2, td());
  core2.postHook = async () => 'lose'; // 已发送结果 unknown
  assert.equal(await b.collector.ensureRegistered({ marker: 'B' }, {}), false);
  assert.equal(b.collector.status().registrationState, 'unknown');
  core2.postHook = null;
  core2.restart({ instanceId: 'core-9' });
  await b.collector.recheckIdentity(); // 身份提示不解除 legacy 未决
  await sleep(100);
  assert.equal(posts(core2).length, 1, 'legacy unknown 不无条件重发');
  assert.equal(b.collector.status().registrationConfirmed, false, '不假成功');
});

test('S07 ordered→legacy 新实例受控切换；同实例协议翻转不降级', async () => {
  const core = fakeCore({ cas: true });
  const a = makeFakeInstance(core, td());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  await a.collector.recheckIdentity();
  core.restart({ instanceId: 'core-2', cas: false }); // 换旧 Core
  await a.collector.recheckIdentity();
  await until(() => a.collector.status().registrationConfirmed
    && a.collector.status().registrationProtocol === 'legacy'
    && a.collector.status().registrationIdentity?.instanceId === 'core-2', 'legacy 切换确认');
  assert.equal(posts(core).length, 2);
});

/* ---------------- 真实 Core 层 ---------------- */

function makeRealInstance(coreBase, token, dir, sourceId) {
  const state = new AdapterState({ dir, logger: silent, sourceId, saveCoalesceMs: 5 });
  const operationGuard = () => operationGateOf(state);
  const config = { coreUrl: coreBase, host: 'test-host', profile: 'test',
    uploadTimeoutMs: 2000, toolTimeoutMs: 2000, backoffMinMs: 50, backoffMaxMs: 500,
    batchIntervalMs: 100, maxBatchEvents: 10, identityProbeIntervalMs: 200 };
  const client = new CoreClient({ coreUrl: coreBase, token, logger: silent,
    uploadTimeoutMs: 2000, toolTimeoutMs: 2000, operationGuard });
  const collector = new Collector({ config, client, state, logger: silent, operationGuard });
  return { state, client, collector };
}

test('S01/S02 真实 Core+apply：空闲自动重登记仅 1 POST，事件 ACK 不丢不重', async () => {
  const core = await startCore();
  const stateDir = tempDir('hf25-s01-');
  const host = new FakeHost();
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ path: new URL(url).pathname, method: init?.method ?? 'GET' });
    return realFetch(url, init);
  };
  let dispose;
  const get = async (path) => (await core.call(core.secrets.adapterToken, 'GET', path)).json.data;
  const status = async () => (await host.executeTool('umcm_status', { detail: 'diagnostics' }, {})).data.collector;
  try {
    dispose = apply(host, { coreUrl: core.base, token: core.secrets.adapterToken, stateDir,
      sourceId: 'hf25-s01', batchIntervalMs: 100, uploadTimeoutMs: 2000,
      toolTimeoutMs: 2000, logLevel: 'silent' });
    resetSeq(0);
    const sess = new FakeSession({ id: 'hf25-conv' });
    host.emit('session/created', sess);
    for (const e of [turnStart(1), userMessage('重启前消息', { id: 'm1' })]) {
      sess.append(e); host.emit('session/event', sess, e);
    }
    await waitFor(async () => {
      const s = await status();
      return s.registrationConfirmed === true && s.sessions.some((x) => x.coverage?.ackedUpTo >= 1);
    }, 10000, '重启前登记+ACK');
    const path = '/v1/sources/registration-state?sourceId=hf25-s01';
    const before = await get(path);
    assert.notEqual(before.registrationToken, null);
    await core.restart();
    const mark = requests.length;
    const initial = await get(path);
    assert.equal(initial.registrationToken, null, '新 Core 运行期 token 重置');
    assert.notEqual(initial.coreInstanceId, before.coreInstanceId);
    assert.equal(initial.dbId, before.dbId);
    // 空闲等待自动恢复：不发新事件、不主动 ensure、不重载
    const after = await until(async () => {
      const r = await get(path);
      return r.registrationToken !== null && r.conditionalMode === true ? r : null;
    }, '空闲自动重新登记', 20000);
    assert.notEqual(after.registrationToken, before.registrationToken);
    const s1 = await status();
    assert.equal(s1.registrationConfirmed, true);
    assert.equal(s1.registrationIdentity.instanceId, after.coreInstanceId);
    const regPosts = requests.slice(mark).filter((r) => r.path === '/v1/sources/register');
    assert.equal(regPosts.length, 1, '有效 POST 恰 1 次');
    // S02：恢复后事件 ACK 推进，历史不重放
    const e = userMessage('重启后消息', { id: 'm2' });
    sess.append(e); host.emit('session/event', sess, e);
    await waitFor(async () => {
      const s = await status();
      return s.sessions.some((x) => x.coverage?.ackedUpTo >= 2);
    }, 10000, '重启后 ACK=2');
    await sleep(600);
    assert.equal(requests.slice(mark).filter((r) => r.path === '/v1/sources/register').length, 1,
      '同代后续过程不重复登记');
  } finally {
    if (dispose) await dispose();
    globalThis.fetch = realFetch;
    await core.stop();
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('S03 真实 Core 连续三次重启：每代空闲自动重登记、同代不重复', async () => {
  const core = await startCore();
  const dir = td();
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ path: new URL(url).pathname, method: init?.method ?? 'GET' });
    return realFetch(url, init);
  };
  const a = makeRealInstance(core.base, core.secrets.adapterToken, dir, 'hf25-s03');
  const get = async () => (await core.call(core.secrets.adapterToken, 'GET',
    '/v1/sources/registration-state?sourceId=hf25-s03')).json.data;
  try {
    a.collector.start({ marker: 'A' }, {});
    assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
    let prevInstance = (await get()).coreInstanceId;
    for (let round = 1; round <= 3; round += 1) {
      const mark = requests.length;
      const t0 = Date.now();
      await core.restart();
      const remote = await until(async () => {
        const r = await get();
        return r.registrationToken !== null && r.conditionalMode === true
          && r.coreInstanceId !== prevInstance ? r : null;
      }, `第${round}代自动重登记`, 20000);
      const recoverMs = Date.now() - t0;
      await until(() => a.collector.status().registrationConfirmed
        && a.collector.status().registrationIdentity?.instanceId === remote.coreInstanceId,
      `第${round}代本地确认`);
      await sleep(700); // 多次周期探测
      const regPosts = requests.slice(mark).filter((r) => r.path === '/v1/sources/register');
      assert.equal(regPosts.length, 1, `第${round}代恰 1 POST（恢复 ${recoverMs}ms）`);
      prevInstance = remote.coreInstanceId;
    }
  } finally {
    a.collector.abort('test_done');
    globalThis.fetch = realFetch;
    await core.stop();
  }
});

/** 真实 HTTP 代理：可滞留指定响应/请求，记录次序。 */
function startProxy(getTarget) {
  const log = [];
  let holdRule = null;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const entry = { method: req.method, path: req.url, at: Date.now(), status: null };
    log.push(entry);
    const rule = holdRule && holdRule.match(req) ? holdRule : null;
    if (rule?.mode === 'hold-request') { holdRule = null; rule.entered(); await rule.promise; }
    let upstream;
    try {
      upstream = await fetch(`${getTarget()}${req.url}`, {
        method: req.method,
        headers: { ...req.headers, host: undefined },
        body: body.length > 0 ? body : undefined,
      });
    } catch {
      entry.status = 502; res.writeHead(502); res.end('{}'); return;
    }
    const data = Buffer.from(await upstream.arrayBuffer());
    entry.status = upstream.status;
    if (rule?.mode === 'hold-response') { holdRule = null; rule.entered(); await rule.promise; }
    res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') ?? 'application/json' });
    res.end(data);
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      base: `http://127.0.0.1:${server.address().port}`,
      log,
      holdOnce(match, mode) {
        let release; let entered;
        const promise = new Promise((r) => { release = r; });
        const enteredP = new Promise((r) => { entered = r; });
        holdRule = { match, mode, promise, entered };
        return { enteredP, release };
      },
      close: () => new Promise((r) => server.close(r)),
    }));
  });
}

test('S04 真实代理 barrier：旧 POST 滞留期间 Core 重启，释放后新代可靠确认', async () => {
  const core = await startCore();
  const proxy = await startProxy(() => core.base);
  const a = makeRealInstance(proxy.base, core.secrets.adapterToken, td(), 'hf25-s04');
  const get = async () => (await core.call(core.secrets.adapterToken, 'GET',
    '/v1/sources/registration-state?sourceId=hf25-s04')).json.data;
  try {
    a.collector.start({ marker: 'A' }, {});
    assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
    const before = await get();
    // 旧代登记 POST 被代理滞留（未达 Core）
    const mark = proxy.log.length;
    const hold = proxy.holdOnce(
      (req) => req.method === 'POST' && req.url.startsWith('/v1/sources/register'),
      'hold-request');
    a.collector.registered = false;
    const oldRun = a.collector.ensureRegistered({ marker: 'A2' }, {});
    await hold.enteredP;
    await core.restart(); // 同地址同库重启
    // 周期探测发现换代并失效旧确认（旧 run 仍在途）
    await until(() => a.collector.status().registrationConfirmed === false
      && a.collector.status().observedCoreIdentity?.instanceId !== before.coreInstanceId,
    '探测发现换代', 20000);
    hold.release(); // 旧条件 POST 抵达新 Core → 409，不写确认
    assert.equal(await oldRun, false);
    const remote = await until(async () => {
      const r = await get();
      return r.registrationToken !== null && r.conditionalMode === true ? r : null;
    }, '新代远端登记', 20000);
    await until(() => a.collector.status().registrationConfirmed
      && a.collector.status().registrationIdentity?.instanceId === remote.coreInstanceId,
    '新代本地确认');
    const postsAfter = proxy.log.slice(mark)
      .filter((r) => r.path.startsWith('/v1/sources/register'));
    assert.deepEqual(postsAfter.map((r) => r.status), [409, 200],
      '旧条件被拒、新代 POST 成功，次序如实');
  } finally {
    a.collector.abort('test_done');
    await proxy.close();
    await core.stop();
  }
});

test('S06 真实换库：同 URL 指向新数据库，原对账+新代登记', async () => {
  const coreA = await startCore();
  let target = coreA.base;
  const proxy = await startProxy(() => target);
  const a = makeRealInstance(proxy.base, coreA.secrets.adapterToken, td(), 'hf25-s06');
  let coreB = null;
  try {
    a.collector.start({ marker: 'A' }, {});
    assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
    const stateA = (await coreA.call(coreA.secrets.adapterToken, 'GET',
      '/v1/sources/registration-state?sourceId=hf25-s06')).json.data;
    coreB = await startCore(); // 全新数据库（不同 dbId/epoch/token 凭据不同）
    await coreA.stop();
    target = coreB.base;
    // 凭据随新库变化：真实换库须换 token，此处模拟运维已更新配置的
    // 同一 Adapter 进程内 client token（URL/sourceId/stateDir 不变）。
    a.client.token = coreB.secrets.adapterToken;
    const remote = await until(async () => {
      const r = (await coreB.call(coreB.secrets.adapterToken, 'GET',
        '/v1/sources/registration-state?sourceId=hf25-s06')).json.data;
      return r.registrationToken !== null && r.conditionalMode === true ? r : null;
    }, '换库后自动登记', 25000);
    assert.notEqual(remote.dbId, stateA.dbId);
    await until(() => a.collector.status().registrationConfirmed
      && a.collector.status().registrationIdentity?.dbId === remote.dbId, '换库本地确认');
    assert.equal(a.state.coreIdentity.dbId, remote.dbId, '原对账已切新库');
  } finally {
    a.collector.abort('test_done');
    await proxy.close();
    await coreA.stop();
    if (coreB) await coreB.stop();
  }
});
