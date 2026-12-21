/**
 * A04 最终定点收敛 — T01：原始 A → B → 恢复 A → C → 补采 B。
 *
 * 链路：模拟宿主 → 适配器公共入口 → 实际 HTTP → 真实 Core 进程 → 真实 SQLite；
 * 备份与恢复通过公共 CLI（umcm offline-backup / umcm restore --switch）执行。
 * 宿主侧为模拟对象（FakeHost/FakeSession），不代表真实 DSH Go 实测。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import * as plugin from '../lib/index.js';
import { S0_BASELINE } from '../lib/config.js';
import { startCore, tempDir, waitFor, FakeHost, FakeSession, resetSeq, userMessage } from './harness.mjs';

const PROJECT_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI_ENTRY = join(PROJECT_ROOT, 'dist', 'src', 'runtime', 'cli-main.js');

function runCli(root, args) {
  return new Promise((resolve) => {
    // --data-root 是命令之后的选项（CLI 用法：umcm <命令> [选项]）
    const child = spawn(process.execPath, [CLI_ENTRY, ...args, '--data-root', root], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout?.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr?.on('data', (d) => { err += d.toString('utf8'); });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

function rows(core, sql, ...params) {
  const d = new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
  try {
    return d.prepare(sql).all(...params);
  } finally {
    d.close();
  }
}

function pluginConfig(core, stateDir) {
  return {
    coreUrl: core.base,
    token: core.secrets.adapterToken,
    stateDir,
    batchIntervalMs: 100,
    uploadTimeoutMs: 2000,
    toolTimeoutMs: 2000,
    backoffMinMs: 500,
    backoffMaxMs: 1500,
    logLevel: 'silent',
    hostVersions: { ...S0_BASELINE },
  };
}

async function status(host) {
  const r = await host.executeTool('umcm_status', { detail: 'diagnostics' }, {});
  return r.data.collector;
}

async function waitAcked(host, conversationId, expectedMaxSeq, timeoutMs = 20_000) {
  await waitFor(async () => {
    const s = (await status(host)).sessions.find((x) => x.conversationId === conversationId);
    if (s === undefined) return null;
    return s.coverage !== null && s.coverage.ackedUpTo >= expectedMaxSeq ? true : null;
  }, timeoutMs, `会话 ${conversationId} ACK 到 ${expectedMaxSeq}`);
}

test('T01 原始 A → B → 恢复 A → C → 补采 B', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const stateDir = tempDir('umcm-a04-t01-state-');
  const dispose = plugin.apply(host, pluginConfig(core, stateDir));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-t01' });
  host.emit('session/created', session);

  // 1) 采集 A
  const evA = userMessage('事件 A：我在杭州');
  session.append(evA);
  host.emit('session/event', session, evA);
  await waitAcked(host, 'conv-t01', evA.seq);

  // 2) 创建包含 A 的数据库备份（公共 CLI，Core 需停止）
  await core.stop();
  const backupDir = join(tempDir('umcm-a04-t01-bk-'), 'backup');
  const bk = await runCli(core.root, ['backup', '--out', backupDir]);
  assert.equal(bk.code, 0, `备份失败：${bk.err}`);
  await core.restart();

  // 3) 采集 B
  const evB = userMessage('事件 B：我在上海');
  session.append(evB);
  host.emit('session/event', session, evB);
  await waitAcked(host, 'conv-t01', evB.seq);
  const beforeRestore = rows(core, 'SELECT event_key, text FROM events WHERE conversation_id=? ORDER BY native_seq', 'conv-t01');
  assert.equal(beforeRestore.length, 2, '恢复前 A、B 都必须在库中');
  const bBefore = beforeRestore.find((r) => r.text.includes('事件 B'));
  assert.ok(bBefore !== undefined, 'B 必须已持久化');

  // 恢复前身份（用于对照）
  const stBefore = await core.call(core.secrets.adapterToken, 'GET', '/v1/status');
  assert.equal(stBefore.status, 200);
  const dbIdBefore = stBefore.json.data.dbId;
  const epochBefore = stBefore.json.data.restoreEpoch;

  // 4) 停止 Core，通过公共 CLI 恢复包含 A 的旧备份并切换数据根
  await core.stop();
  const rs = await runCli(core.root, ['restore', '--from', backupDir, '--confirm', '--switch']);
  assert.equal(rs.code, 0, `恢复失败：${rs.err}`);
  await core.restart();

  // 5) 身份：dbId 不变、restoreEpoch 改变
  const st = await core.call(core.secrets.adapterToken, 'GET', '/v1/status');
  assert.equal(st.status, 200);
  assert.ok(typeof st.json.data.restoreEpoch === 'string', '状态面必须暴露 restoreEpoch');
  assert.equal(st.json.data.dbId, dbIdBefore, 'dbId 必须不变');
  assert.notEqual(st.json.data.restoreEpoch, epochBefore, 'restoreEpoch 必须改变');
  console.log('T01 身份对照：', JSON.stringify({ dbIdBefore, epochBefore, dbIdAfter: st.json.data.dbId, epochAfter: st.json.data.restoreEpoch }));

  // 6) 通过适配器采集 C（适配器持久状态保持不变）
  const evC = userMessage('事件 C：我在深圳');
  session.append(evC);
  host.emit('session/event', session, evC);

  // 7) 触发正常同步处理并等待有界时间内的恢复对账
  //    （轮询适配器状态面，不高频只读打开 SQLite，避免干扰 Core 写入）
  //    等待条件：当前代次下的对账已完成，且 A/B/C 全部取得新代次 ACK（连续水位回到 s2）
  await waitFor(async () => {
    const s = (await status(host)).sessions.find((x) => x.conversationId === 'conv-t01');
    if (s === undefined) return null;
    const c = s.coverage;
    return c.reconciling === false && c.syncStateValid === true && c.ackedUpTo >= evC.seq ? true : null;
  }, 45_000, '恢复对账完成且 A/B/C 全部确认').catch(() => {});

  // 8) 查询实际 SQLite 数据与适配器状态
  const after = rows(core, 'SELECT event_key, text, native_seq FROM events WHERE conversation_id=? ORDER BY native_seq', 'conv-t01');
  const texts = after.map((r) => r.text);
  const s = (await status(host)).sessions.find((x) => x.conversationId === 'conv-t01');

  console.log('T01 修复前/当前观测：', JSON.stringify({
    dbEvents: after,
    adapterCoverage: s?.coverage ?? null,
    adapterSession: s,
  }, null, 2));

  assert.ok(texts.some((x) => x.includes('事件 A')), 'A 必须存在');
  assert.ok(texts.some((x) => x.includes('事件 B')), 'B 必须在恢复后被重新采集');
  assert.ok(texts.some((x) => x.includes('事件 C')), 'C 必须存在');
});
