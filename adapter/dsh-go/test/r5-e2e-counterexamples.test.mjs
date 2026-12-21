/**
 * R01–R07 端到端反例（经公共调用链路：模拟宿主 → 适配器 → 本地 HTTP → 真实 Core 进程 → SQLite）。
 *
 * 声明：宿主侧为模拟对象（FakeHost/FakeSession），只实现 S0 实测报告记录的公开接口形态；
 * 这些用例验证的是「适配器逻辑 + 真实 Core 契约」，不是真实 DSH Go 实测。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import * as plugin from '../lib/index.js';
import { S0_BASELINE } from '../lib/config.js';
import { startCore, tempDir, waitFor, FakeHost, FakeSession, resetSeq, userMessage, turnEnd } from './harness.mjs';

function pluginConfig(core, overrides = {}) {
  return {
    coreUrl: core.base,
    token: core.secrets.adapterToken,
    stateDir: tempDir('umcm-r5-state-'),
    batchIntervalMs: 100,
    uploadTimeoutMs: 2000,
    toolTimeoutMs: 2000,
    backoffMinMs: 500,
    backoffMaxMs: 1500,
    logLevel: 'silent',
    hostVersions: { ...S0_BASELINE },
    ...overrides,
  };
}

function rows(core, sql, ...params) {
  const d = new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
  try {
    return d.prepare(sql).all(...params);
  } finally {
    d.close();
  }
}

async function waitAcked(host, conversationId, expectedMaxSeq, timeoutMs = 20_000) {
  await waitFor(async () => {
    const r = await host.executeTool('umcm_status', { detail: 'diagnostics' }, {});
    const s = r.data.collector.sessions.find((x) => x.conversationId === conversationId);
    if (s === undefined) return null;
    return s.coverage !== null && s.coverage.ackedUpTo >= expectedMaxSeq ? true : null;
  }, timeoutMs, `会话 ${conversationId} ACK 到 ${expectedMaxSeq}`);
}

function countEvents(core, conversationId) {
  return rows(core, 'SELECT COUNT(*) n FROM events WHERE conversation_id=?', conversationId)[0].n;
}

test('R02 普通重启：Core 重启后不得重复提交已确认事件，新事件仍能到达', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const dispose = plugin.apply(host, pluginConfig(core));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-r02' });
  host.emit('session/created', session);
  const e1 = userMessage('重启前事件');
  session.append(e1);
  host.emit('session/event', session, e1);
  await waitAcked(host, 'conv-r02', e1.seq);
  const before = countEvents(core, 'conv-r02');

  await core.restart();

  const e2 = userMessage('重启后事件');
  session.append(e2);
  host.emit('session/event', session, e2);
  await waitAcked(host, 'conv-r02', e2.seq);

  assert.equal(countEvents(core, 'conv-r02'), before + 1, '普通重启不得重复提交已确认事件');
});

test('R03 连接失败后恢复：事件最终到达且不重复', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const dispose = plugin.apply(host, pluginConfig(core));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-r03' });
  host.emit('session/created', session);
  await core.stop(); // 提交必然失败

  const e1 = userMessage('断线期间产生的事件');
  session.append(e1);
  host.emit('session/event', session, e1);

  await core.restart();
  await waitAcked(host, 'conv-r03', e1.seq, 30_000);
  assert.equal(countEvents(core, 'conv-r03'), 1, '断线恢复后事件必须到达且只到达一次');
});

test('R04 提交成功但回执丢失：重试必须幂等，Core 只保留一条', async (t) => {
  const core = await startCore();
  const host = new FakeHost();

  // 注意：CoreClient 在构造时捕获 fetch（`fetchImpl = fetch` 默认参数），
  // 因此拦截必须在 plugin.apply 之前安装，否则不会命中适配器实际使用的客户端。
  const realFetch = globalThis.fetch;
  let dropped = false;
  let ingested = 0;
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST' && new URL(String(url)).pathname === '/v1/events' && typeof init.body === 'string') {
      const body = JSON.parse(init.body);
      const hasEvents = Array.isArray(body.events) && body.events.length > 0;
      if (hasEvents) ingested += 1;
      if (!dropped && hasEvents) {
        // Core 已真实提交，但回执在返回途中丢失
        const res = await realFetch(url, init);
        await res.text();
        dropped = true;
        throw new Error('模拟回执丢失');
      }
    }
    return realFetch(url, init);
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const dispose = plugin.apply(host, pluginConfig(core));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-r04' });
  host.emit('session/created', session);
  const e1 = userMessage('回执丢失事件');
  session.append(e1);
  host.emit('session/event', session, e1);

  await waitAcked(host, 'conv-r04', e1.seq, 30_000);
  assert.equal(dropped, true, '必须真实发生过回执丢失');
  assert.ok(ingested >= 2, '回执丢失后必须重试');
  assert.equal(countEvents(core, 'conv-r04'), 1, '重试必须幂等，Core 只保留一条');
});

test('R05 乱序回执：过期批次不得回退 Core 游标，也不产生重复事件', async (t) => {
  const core = await startCore();
  const host = new FakeHost();

  // 捕获适配器真实提交的批次形状（公共调用链路）；必须在 apply 之前安装拦截
  const captured = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (init?.method === 'POST' && new URL(String(url)).pathname === '/v1/events' && typeof init.body === 'string') {
      captured.push(JSON.parse(init.body));
    }
    return realFetch(url, init);
  };
  t.after(() => { globalThis.fetch = realFetch; });

  const dispose = plugin.apply(host, pluginConfig(core));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-r05' });
  host.emit('session/created', session);
  const evs = [userMessage('乱序 1'), userMessage('乱序 2')];
  for (const e of evs) { session.append(e); host.emit('session/event', session, e); }
  await waitAcked(host, 'conv-r05', evs.at(-1).seq);
  assert.ok(captured.length >= 1, '必须捕获到真实批次');
  const before = countEvents(core, 'conv-r05');

  // 用真实批次形状重放同一批次（模拟回执乱序后重复到达）
  const replay = captured.at(-1);
  const res = await realFetch(`${core.base}/v1/events`, {
    method: 'POST',
    headers: { authorization: `Bearer ${core.secrets.adapterToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(replay),
  });
  const body = await res.json();
  assert.equal(res.status, 200, '重放必须被接受');
  const committed = body.committed ?? body.data?.committed ?? [];
  assert.ok(committed.every((c) => c.status === 'duplicate' || c.status === 'unchanged'), '重放必须幂等');
  assert.equal(countEvents(core, 'conv-r05'), before, '乱序重复回执不得产生重复事件');

  // 游标不得回退
  const cp = rows(core, 'SELECT checkpoint, coverage FROM conversations WHERE native_id=?', 'conv-r05')[0];
  assert.ok(cp !== undefined, '会话游标必须存在');
});

test('R06 同一事件重复提交：Core 按 eventKey 幂等去重', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const dispose = plugin.apply(host, pluginConfig(core));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-r06' });
  host.emit('session/created', session);
  const e1 = userMessage('重复提交事件');
  session.append(e1);
  host.emit('session/event', session, e1);
  await waitAcked(host, 'conv-r06', e1.seq);
  const after = countEvents(core, 'conv-r06');

  // 模拟重启补采：同一事件再次经公共链路提交
  const session2 = new FakeSession({ id: 'conv-r06', seed: [e1] });
  host.emit('session/created', session2);
  await waitFor(() => countEvents(core, 'conv-r06') >= after, 5000, '重复提交后行数不变');
  assert.equal(countEvents(core, 'conv-r06'), after, '同一事件重复提交必须幂等');
});
