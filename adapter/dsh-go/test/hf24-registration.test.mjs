/**
 * HF24 §3.2/3.3 Adapter 登记结果状态（mock 边界声明）：
 * 本文件用内存 fake Core（fetchImpl 注入真实 CoreClient）实现施工单
 * 给定的 Core 条件登记合同，验证 Adapter 侧状态机；真实 Core+HTTP+
 * SQLite 顺序证据由 Core 侧/集成轮次提供，不在此冒充。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AdapterState } from '../lib/state.js';
import { Collector, registrationRegistrySnapshot } from '../lib/collector.js';
import { CoreClient, operationGateOf } from '../lib/core-client.js';

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const SRC = 'hf24-src';
const dirs = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), 'hf24-'));
  dirs.push(d);
  return d;
}
test.after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function jsonRes(status, obj) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => JSON.stringify(obj),
  };
}
const okRes = (data) => jsonRes(200, { ok: true, data });
const errRes = (status, code) => jsonRes(status, { ok: false, error: { code, message: code, retryable: false } });

/** 内存 fake Core：ordered/legacy 可切换，记录全部请求。 */
function fakeCore({ cas = true } = {}) {
  const core = {
    cas,
    instanceId: 'core-1',
    restoreEpoch: 'epoch-1',
    dbId: 'db-1',
    token: null,
    tokenSeq: 0,
    conditionalMode: false,
    caps: null,
    commits: 0,
    lastAttempt: null, // {attemptId, body, receipt}
    requests: [],
    healthError: null,
    healthBody: null,
    stateError: null,
    stateBody: null,
    postHook: null, // async (body, commit) => response | 'lose' | null(默认)
    holdPost: null, // Promise：POST 到达后、提交前等待
    postEntered: null,
  };
  core.fetch = async (url, init) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body) : null;
    core.requests.push({ method, path: u.pathname, query: Object.fromEntries(u.searchParams), body });
    if (u.pathname === '/health') {
      if (core.healthError) throw core.healthError;
      if (core.healthBody) return jsonRes(200, core.healthBody);
      return jsonRes(200, {
        status: 'ok', apiVersion: 1, instanceId: core.instanceId, ready: true,
        ...(core.cas ? { sourceRegistrationCasV1: true } : {}),
      });
    }
    if (u.pathname === '/v1/sources/registration-state') {
      if (core.stateError) return core.stateError;
      if (core.stateBody) return okRes(core.stateBody);
      return okRes({
        sourceId: u.searchParams.get('sourceId'),
        coreInstanceId: core.instanceId,
        restoreEpoch: core.restoreEpoch,
        dbId: core.dbId,
        registrationToken: core.token,
        sourceRegistrationCasV1: true,
        conditionalMode: core.conditionalMode,
      });
    }
    if (u.pathname === '/v1/sources/register') {
      if (core.postEntered) core.postEntered(body);
      if (core.holdPost) await core.holdPost;
      const commit = () => {
        core.commits += 1;
        core.caps = body.capabilities;
        core.tokenSeq += 1;
        core.token = `tok-${core.tokenSeq}`;
        if (body.registration) core.conditionalMode = true;
        const receipt = {
          sourceId: body.sourceId, apiVersion: 'v-test', created: core.commits === 1,
          capabilities: body.capabilities,
          ...(body.registration ? {
            registrationToken: core.token,
            attemptId: body.registration.attemptId,
            coreInstanceId: core.instanceId,
            restoreEpoch: core.restoreEpoch,
          } : {}),
        };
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
        // 精确重复当前 attempt：回放原回执，不二次提交
        if (core.lastAttempt && reg.attemptId === core.lastAttempt.attemptId
          && JSON.stringify(body) === JSON.stringify(core.lastAttempt.body)) {
          return okRes(core.lastAttempt.receipt);
        }
        if (reg.expectedCoreInstanceId !== core.instanceId
          || reg.expectedRestoreEpoch !== core.restoreEpoch
          || (reg.expectedDbId !== undefined && reg.expectedDbId !== core.dbId)
          || reg.expectedToken !== core.token) {
          return errRes(409, 'REGISTRATION_CONFLICT');
        }
        return okRes(commit());
      }
      if (core.conditionalMode) return errRes(409, 'REGISTRATION_LEGACY_REJECTED');
      return okRes(commit());
    }
    return errRes(404, 'NOT_FOUND');
  };
  return core;
}

function makeInstance(core, dir, over = {}) {
  const state = new AdapterState({ dir, logger: silent, sourceId: SRC, saveCoalesceMs: 5 });
  const operationGuard = () => operationGateOf(state);
  const config = {
    coreUrl: 'http://127.0.0.1:9', host: 'test-host', profile: 'test',
    uploadTimeoutMs: 2000, toolTimeoutMs: 2000, backoffMinMs: 5, backoffMaxMs: 20,
    batchIntervalMs: 100, maxBatchEvents: 10, ...over,
  };
  const client = new CoreClient({
    coreUrl: config.coreUrl, token: 'adapter-token', logger: silent,
    uploadTimeoutMs: config.uploadTimeoutMs, toolTimeoutMs: config.toolTimeoutMs,
    operationGuard, fetchImpl: core.fetch,
  });
  const collector = new Collector({ config, client, state, logger: silent, operationGuard });
  return { state, client, collector, config };
}
const posts = (core) => core.requests.filter((r) => r.path === '/v1/sources/register');
const gets = (core, p) => core.requests.filter((r) => r.path === p);

test('ordered 正常：health→state→条件 POST，回执核对后确认，status 诊断最小字段', async () => {
  const core = fakeCore();
  const a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  assert.deepEqual(core.requests.map((r) => `${r.method} ${r.path}`), [
    'GET /health', 'GET /v1/sources/registration-state', 'POST /v1/sources/register',
  ]);
  const reg = posts(core)[0].body.registration;
  assert.equal(reg.v, 1);
  assert.equal(reg.expectedCoreInstanceId, 'core-1');
  assert.equal(reg.expectedRestoreEpoch, 'epoch-1');
  assert.equal(reg.expectedDbId, 'db-1');
  assert.equal(reg.expectedToken, null);
  assert.equal(typeof reg.attemptId, 'string');
  assert.ok(reg.attemptId.length >= 8);
  const st = a.collector.status();
  assert.equal(st.registrationProtocol, 'ordered_v1');
  assert.equal(st.registrationState, 'confirmed');
  assert.equal(st.registrationConfirmed, true);
  assert.equal(st.registrationUnknown, null);
  assert.equal(a.state.registered?.registrationProtocol, 'ordered_v1');
  assert.equal(core.caps.marker, 'A');
});

test('ordered 冲突：读新 token、有界重试新 attempt，最终确认', async () => {
  const core = fakeCore();
  core.token = 'tok-0';
  let first = true;
  core.postHook = async (body, commit, c) => {
    if (first) { first = false; c.token = 'tok-B'; return errRes(409, 'REGISTRATION_CONFLICT'); }
    return null;
  };
  const a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  assert.equal(posts(core).length, 2);
  const [p1, p2] = posts(core);
  assert.notEqual(p1.body.registration.attemptId, p2.body.registration.attemptId, '冲突后新 attempt');
  assert.equal(p2.body.registration.expectedToken, 'tok-B', '带新 token 重试');
  assert.equal(gets(core, '/v1/sources/registration-state').length, 2, '冲突后重读 state');
  assert.equal(core.caps.marker, 'A');
});

test('ordered unknown：同 attempt 精确重试回放回执，不二次提交', async () => {
  const core = fakeCore();
  let first = true;
  core.postHook = async (body, commit) => {
    if (first) { first = false; commit(); return 'lose'; } // 已提交、响应丢失
    return null;
  };
  const a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  assert.equal(posts(core).length, 2);
  assert.deepEqual(posts(core)[1].body, posts(core)[0].body, '精确重试同一不可变 attempt');
  assert.equal(core.commits, 1, '不二次更新');
  assert.equal(a.collector.status().registrationState, 'confirmed');
});

test('ordered 回执身份不匹配：不确认、不 setRegistered，unknown', async () => {
  const core = fakeCore();
  core.postHook = async (body, commit) => {
    const receipt = commit();
    return okRes({ ...receipt, attemptId: 'someone-else' });
  };
  const a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(a.collector.registered, false);
  assert.equal(a.state.registered, null);
  assert.equal(a.collector.status().registrationState, 'unknown');
  assert.equal(a.collector.status().registrationConfirmed, false);
});

test('能力协商失败/不完整：不 fallback legacy，零 POST', async () => {
  // health 网络失败
  let core = fakeCore();
  core.healthError = Object.assign(new Error('refused'), { name: 'TypeError' });
  let a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(posts(core).length, 0);
  assert.equal(a.collector.status().registrationProtocol, 'unknown');
  assert.equal(a.collector.status().registrationState, 'unknown');

  // cas 字段畸形
  core = fakeCore();
  core.healthBody = { status: 'ok', apiVersion: 1, instanceId: 'core-1', ready: true, sourceRegistrationCasV1: 'yes' };
  a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(posts(core).length, 0, '畸形能力声明不猜测、不 legacy');

  // health 缺 instanceId（不完整）
  core = fakeCore({ cas: false });
  core.healthBody = { status: 'ok', apiVersion: 1, ready: true };
  a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(posts(core).length, 0);

  // ordered state 不完整（缺 token 字段）
  core = fakeCore();
  core.stateBody = {
    sourceId: SRC, coreInstanceId: 'core-1', restoreEpoch: 'epoch-1', dbId: 'db-1',
    sourceRegistrationCasV1: true, conditionalMode: false,
  };
  a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(posts(core).length, 0, 'state 不完整不 fallback');
  assert.equal(a.collector.status().registrationState, 'unknown');
});

test('legacy 正常路径不变：无 registration 字段，确认', async () => {
  const core = fakeCore({ cas: false });
  const a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  assert.equal(posts(core).length, 1);
  assert.equal('registration' in posts(core)[0].body, false);
  assert.equal(gets(core, '/v1/sources/registration-state').length, 0);
  assert.equal(a.collector.status().registrationProtocol, 'legacy');
  assert.equal(a.collector.status().registrationState, 'confirmed');
});

test('legacy unknown：未决标记传后继、同实例重试也不重发；升级 ordered 后可恢复', async () => {
  const core = fakeCore({ cas: false });
  const dir = tempDir();
  core.postHook = async () => 'lose'; // 已发送、结果未知（服务端是否提交不可知）
  const a = makeInstance(core, dir);
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(a.collector.status().registrationState, 'unknown');
  assert.equal(posts(core).length, 1);
  // 同实例重试：不重复 legacy 覆盖
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(posts(core).length, 1, 'unknown 不重发 legacy');
  // 后继 B：标记传后继，零 POST，如实 unknown（读回/到期不算证明）
  const b = makeInstance(core, dir);
  assert.equal(await b.collector.ensureRegistered({ marker: 'B' }, {}), false);
  assert.equal(posts(core).length, 1, '后继不发送 legacy');
  assert.equal(b.collector.status().registrationState, 'unknown');
  assert.ok(b.collector.registrationUnknown);
  // 升级匹配 Core（ordered 协商成立）：CAS 保护下恢复
  core.cas = true;
  core.postHook = null;
  assert.equal(await b.collector.ensureRegistered({ marker: 'B' }, {}), true);
  assert.equal(core.caps.marker, 'B');
  assert.equal(b.collector.status().registrationProtocol, 'ordered_v1');
  assert.equal(b.collector.status().registrationState, 'confirmed');
});

test('ordered 热接管：A pending 不阻塞 B，A 迟到冲突，最终 B', async () => {
  const core = fakeCore();
  const dir = tempDir();
  let releaseA; let enteredA;
  const enteredP = new Promise((r) => { enteredA = r; });
  core.holdPost = new Promise((r) => { releaseA = r; });
  core.postEntered = (body) => { if (body.capabilities.marker === 'A') enteredA(); };
  const a = makeInstance(core, dir);
  const regA = a.collector.ensureRegistered({ marker: 'A' }, {});
  await enteredP; // A 已发送、服务端未处理
  core.holdPost = null;
  const b = makeInstance(core, dir); // 接管，A 失权
  assert.equal(await b.collector.ensureRegistered({ marker: 'B' }, {}), true, 'B 不等 A settle');
  assert.equal(core.caps.marker, 'B');
  releaseA(); // A 迟到抵达 Core：expectedToken 过期冲突
  assert.equal(await regA, false);
  assert.equal(core.caps.marker, 'B', '迟到 A 不覆盖 B');
  assert.equal(a.collector.registered, false);
  assert.notEqual(a.state.registered?.capabilities?.marker, 'A', 'A 不写当前 state');
  assert.equal(b.state.registered?.capabilities?.marker, 'B');
  assert.equal(b.collector.status().registrationConfirmed, true);
});

test('身份变化：冲突后读到新 instance/epoch，丢弃旧条件重协商新 attempt', async () => {
  const core = fakeCore();
  let first = true;
  core.postHook = async (body, commit, c) => {
    if (first) {
      first = false;
      c.instanceId = 'core-2'; c.restoreEpoch = 'epoch-2'; c.token = null; c.conditionalMode = false;
      return errRes(409, 'REGISTRATION_IDENTITY_MISMATCH');
    }
    return null;
  };
  const a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  assert.equal(posts(core).length, 2);
  assert.equal(posts(core)[1].body.registration.expectedCoreInstanceId, 'core-2');
  assert.equal(posts(core)[1].body.registration.expectedRestoreEpoch, 'epoch-2');
  assert.notEqual(posts(core)[0].body.registration.attemptId, posts(core)[1].body.registration.attemptId);
  assert.ok(gets(core, '/health').length >= 2, '身份变化重新协商');
});

test('state await 期间失权：释放后零 POST', async () => {
  const core = fakeCore();
  const dir = tempDir();
  let releaseState; let enteredState;
  const enteredP = new Promise((r) => { enteredState = r; });
  const origFetch = core.fetch;
  core.fetch = async (url, init) => {
    const u = new URL(url);
    if (u.pathname === '/v1/sources/registration-state') {
      enteredState();
      await new Promise((r) => { releaseState = r; });
    }
    return origFetch(url, init);
  };
  const a = makeInstance(core, dir);
  const regA = a.collector.ensureRegistered({ marker: 'A' }, {});
  await enteredP;
  const b = makeInstance(core, dir); // 接管 A
  releaseState();
  assert.equal(await regA, false);
  assert.equal(posts(core).length, 0, '失权后不发送');
  assert.equal(a.collector.status().registrationConfirmed, false);
  void b;
});

test('legacy sender 明确 rejected 后后继可登记（结果状态传后继）', async () => {
  const core = fakeCore({ cas: false });
  const dir = tempDir();
  let releaseA; let enteredA;
  const enteredP = new Promise((r) => { enteredA = r; });
  core.holdPost = new Promise((r) => { releaseA = r; });
  core.postEntered = () => enteredA();
  core.postHook = async (body) => (body.capabilities.marker === 'A'
    ? errRes(400, 'INVALID_INPUT') : null);
  const a = makeInstance(core, dir);
  const regA = a.collector.ensureRegistered({ marker: 'A' }, {});
  await enteredP;
  core.holdPost = null;
  const b = makeInstance(core, dir);
  const regB = b.collector.ensureRegistered({ marker: 'B' }, {});
  releaseA();
  assert.equal(await regA, false);
  assert.equal(a.collector.status().registrationState, 'rejected');
  assert.equal(await regB, true, 'A 明确零更新后 B 可发送');
  assert.equal(core.caps.marker, 'B');
});

test('core-client 真实发送边界：gate/构造错误 not_sent，fetch 异常 sent，onSent 时点', async () => {
  const core = fakeCore();
  const dir = tempDir();
  const a = makeInstance(core, dir);
  const b = makeInstance(core, dir); // A 失权
  await assert.rejects(
    () => a.client.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: 'v', capabilities: {} }),
    (err) => err.sent === false && err.notSent === true,
  );
  // 构造错误（循环引用 body）：未调用 fetch
  const circular = {}; circular.self = circular;
  await assert.rejects(
    () => b.client.request({ method: 'POST', path: '/v1/sources/register', body: circular }),
    (err) => err.sent === false,
  );
  assert.equal(posts(core).length, 0);
  // fetch 异常：已发送
  core.healthError = Object.assign(new Error('boom'), { name: 'TypeError' });
  await assert.rejects(() => b.client.health(), (err) => err.sent === true);
  core.healthError = null;
  // onSent 在 fetch 前同步触发
  const order = [];
  const origFetch = core.fetch;
  core.fetch = async (url, init) => { order.push('fetch'); return origFetch(url, init); };
  b.client.fetchImpl = core.fetch;
  await b.client.registerSource(
    { sourceId: SRC, host: 'h', profile: 'p', version: 'v', capabilities: {} },
    { onSent: () => order.push('onSent') },
  );
  assert.deepEqual(order, ['onSent', 'fetch']);
  void a;
});

test('registrationRegistry 常数空间：100 次生命周期后无残留等待者/发送者', async () => {
  const core = fakeCore();
  const dir = tempDir();
  for (let i = 0; i < 100; i += 1) {
    const inst = makeInstance(core, dir);
    assert.equal(await inst.collector.ensureRegistered({ marker: `m${i}` }, {}), true);
    inst.state.finalizeOwnership('test');
  }
  const snap = registrationRegistrySnapshot();
  const mine = snap.filter((e) => e.key.includes(dir));
  for (const e of mine) {
    assert.equal(e.waiters, 0);
    assert.equal(e.senders, 0);
  }
  assert.ok(mine.length <= 1, '每键至多一条记录');
});

test('ordered 401/state 404：rejected/unknown 且零 fallback legacy', async () => {
  let core = fakeCore();
  core.postHook = async () => errRes(401, 'UNAUTHORIZED');
  let a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(posts(core).length, 1, '401 不触发无条件 fallback');
  assert.ok(posts(core)[0].body.registration);
  assert.equal(a.collector.status().registrationState, 'rejected');

  core = fakeCore();
  core.stateError = errRes(404, 'NOT_FOUND');
  a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(posts(core).length, 0, 'state 失败不 fallback legacy');
  assert.equal(a.collector.status().registrationState, 'unknown');
});

test('ordered unknown 有界耗尽后下一轮同 attempt 精确重试确认', async () => {
  const core = fakeCore();
  let sends = 0;
  core.postHook = async (body, commit) => {
    sends += 1;
    if (sends === 1) { commit(); return 'lose'; }
    if (sends <= 3) return 'lose';
    return null; // 回放原回执
  };
  const a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(a.collector.status().registrationState, 'unknown');
  assert.equal(posts(core).length, 3, '单轮 unknown 有界（1+2 精确重试）');
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  assert.equal(posts(core).length, 4);
  assert.ok(posts(core).every((p) => p.body.registration.attemptId
    === posts(core)[0].body.registration.attemptId), '始终同一 attempt');
  assert.equal(core.commits, 1);
});

test('ordered 冲突有界耗尽：rejected，不无限重发', async () => {
  const core = fakeCore();
  core.postHook = async (body, commit, c) => {
    c.token = `tok-x${c.tokenSeq += 1}`;
    return errRes(409, 'REGISTRATION_CONFLICT');
  };
  const a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), false);
  assert.equal(posts(core).length, 5);
  assert.equal(a.collector.status().registrationState, 'rejected');
  assert.equal(a.collector.registered, false);
});

test('能力变化重登记 ordered 新 attempt；并发 ensureRegistered 合并', async () => {
  const core = fakeCore();
  const a = makeInstance(core, tempDir());
  const [r1, r2] = await Promise.all([
    a.collector.ensureRegistered({ marker: 'A' }, {}),
    a.collector.ensureRegistered({ marker: 'A' }, {}),
  ]);
  assert.equal(r1, true); assert.equal(r2, true);
  assert.equal(posts(core).length, 1, '同实例合并 registerPromise');
  a.collector.registered = false; // index 能力变化路径
  assert.equal(await a.collector.ensureRegistered({ marker: 'A2' }, {}), true);
  assert.equal(posts(core).length, 2);
  assert.notEqual(posts(core)[0].body.registration.attemptId,
    posts(core)[1].body.registration.attemptId);
  assert.equal(posts(core)[1].body.registration.expectedToken, 'tok-1');
  assert.equal(core.caps.marker, 'A2');
});

test('dbId 为 null 时省略 expectedDbId；构造错误 not_sent 零请求', async () => {
  const core = fakeCore();
  core.dbId = null;
  const a = makeInstance(core, tempDir());
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  assert.equal('expectedDbId' in posts(core)[0].body.registration, false);

  const core2 = fakeCore();
  const b = makeInstance(core2, tempDir());
  const circular = {}; circular.self = circular;
  assert.equal(await b.collector.ensureRegistered(circular, {}), false);
  assert.equal(core2.requests.length, 0);
  assert.equal(b.collector.status().registrationState, 'not_sent');
});

test('复用刚完成的 health 协商：不重复 health，仍取 state 条件登记', async () => {
  const core = fakeCore();
  const a = makeInstance(core, tempDir());
  await a.client.health(); // index 启动链
  assert.equal(await a.collector.ensureRegistered({ marker: 'A' }, {}), true);
  assert.deepEqual(core.requests.map((r) => `${r.method} ${r.path}`), [
    'GET /health', 'GET /v1/sources/registration-state', 'POST /v1/sources/register',
  ]);
});
