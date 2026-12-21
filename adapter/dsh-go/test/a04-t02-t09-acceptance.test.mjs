/**
 * A04 最终定点收敛 — T02–T09 端到端验收。
 *
 * 链路：模拟宿主 → 适配器公共入口 → 实际 HTTP → 真实 Core 进程 → 真实 SQLite；
 * 备份与恢复通过公共 CLI 执行。宿主侧为模拟对象，不代表真实 DSH Go 实测。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import * as plugin from '../lib/index.js';
import { S0_BASELINE } from '../lib/config.js';
import { startCore, tempDir, waitFor, FakeHost, FakeSession, resetSeq, userMessage, assistantMessage } from './harness.mjs';

const PROJECT_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI_ENTRY = join(PROJECT_ROOT, 'dist', 'src', 'runtime', 'cli-main.js');

function runCli(root, args) {
  return new Promise((resolve) => {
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

async function coverageOf(host, conversationId) {
  const s = (await status(host)).sessions.find((x) => x.conversationId === conversationId);
  return s?.coverage ?? null;
}

async function waitAcked(host, conversationId, expectedMaxSeq, timeoutMs = 25_000) {
  await waitFor(async () => {
    const c = await coverageOf(host, conversationId);
    if (c === null) return null;
    return c.ackedUpTo >= expectedMaxSeq ? true : null;
  }, timeoutMs, `会话 ${conversationId} ACK 到 ${expectedMaxSeq}`);
}

async function waitReconciled(host, conversationId, expectedMaxSeq, timeoutMs = 45_000) {
  return waitFor(async () => {
    const c = await coverageOf(host, conversationId);
    if (c === null) return null;
    return c.reconciling === false && c.syncStateValid === true && c.ackedUpTo >= expectedMaxSeq ? true : null;
  }, timeoutMs, `会话 ${conversationId} 恢复对账完成`).then(() => true).catch(() => false);
}

/** 低频查询真实 SQLite（避免高频只读连接干扰 Core 写入）。 */
async function dbTexts(core, conversationId) {
  await new Promise((r) => setTimeout(r, 800));
  return rows(core, 'SELECT text FROM events WHERE conversation_id=?', conversationId).map((r) => r.text);
}

async function identity(core) {
  const st = await core.call(core.secrets.adapterToken, 'GET', '/v1/status');
  return { dbId: st.json.data.dbId, restoreEpoch: st.json.data.restoreEpoch, instanceId: st.json.data.instanceId };
}

/** 等待 Core 真正停止（端口与数据根锁释放），否则离线命令会因锁被占用返回 5。 */
async function waitDown(core, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let alive = false;
    try {
      const res = await fetch(`${core.base}/health`);
      alive = res.ok;
    } catch {
      alive = false;
    }
    if (!alive) return;
    if (Date.now() > deadline) throw new Error('Core 未在限定时间内停止');
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function backup(core) {
  await core.stop();
  await waitDown(core);
  const backupDir = join(tempDir('umcm-a04-bk-'), 'backup');
  const r = await runCli(core.root, ['backup', '--out', backupDir]);
  assert.equal(r.code, 0, `备份失败：${r.err}`);
  await core.restart();
  return backupDir;
}

async function restore(core, backupDir) {
  await core.stop();
  await waitDown(core);
  const r = await runCli(core.root, ['restore', '--from', backupDir, '--confirm', '--switch']);
  assert.equal(r.code, 0, `恢复失败：${r.err}`);
  await core.restart();
}

test('T02 无新消息的恢复对账', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const stateDir = tempDir('umcm-a04-t02-state-');
  const dispose = plugin.apply(host, pluginConfig(core, stateDir));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-t02' });
  host.emit('session/created', session);
  const evA = userMessage('事件 A：杭州');
  session.append(evA);
  host.emit('session/event', session, evA);
  await waitAcked(host, 'conv-t02', evA.seq);

  const backupDir = await backup(core);

  const evB = userMessage('事件 B：上海');
  session.append(evB);
  host.emit('session/event', session, evB);
  await waitAcked(host, 'conv-t02', evB.seq);
  assert.equal(rows(core, 'SELECT id FROM events WHERE conversation_id=?', 'conv-t02').length, 2);

  const before = await identity(core);
  await restore(core, backupDir);
  const after = await identity(core);
  assert.equal(after.dbId, before.dbId);
  assert.notEqual(after.restoreEpoch, before.restoreEpoch);

  // 不发送任何新消息：必须通过周期探测/连接恢复自动发现并对账（以真实数据库为准）
  const ok = await waitFor(async () => {
    const texts = await dbTexts(core, 'conv-t02');
    return texts.some((x) => x.includes('事件 B')) ? true : null;
  }, 45_000, 'B 被重新采集').then(() => true).catch(() => false);
  const texts = rows(core, 'SELECT text FROM events WHERE conversation_id=?', 'conv-t02').map((r) => r.text);
  assert.ok(ok, '不发送新消息也必须完成恢复对账');
  assert.ok(texts.some((x) => x.includes('事件 B')), 'B 必须被重新采集');
  assert.equal(rows(core, 'SELECT event_key FROM events WHERE conversation_id=?', 'conv-t02').length, 2, '不得产生重复逻辑记录');
});

test('T05 正常重启不回退', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const stateDir = tempDir('umcm-a04-t05-state-');
  const dispose = plugin.apply(host, pluginConfig(core, stateDir));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-t05' });
  host.emit('session/created', session);
  const evA = userMessage('事件 A：杭州');
  session.append(evA);
  host.emit('session/event', session, evA);
  await waitAcked(host, 'conv-t05', evA.seq);

  const before = await identity(core);
  await core.restart();
  const after = await identity(core);
  assert.equal(after.dbId, before.dbId, 'dbId 不变');
  assert.equal(after.restoreEpoch, before.restoreEpoch, 'restoreEpoch 不变');
  assert.notEqual(after.instanceId, before.instanceId, 'instanceId 正常变化');

  // 新事件正常采集；已确认事件保持有效（不重放全部历史）
  const evB = userMessage('事件 B：上海');
  session.append(evB);
  host.emit('session/event', session, evB);
  await waitAcked(host, 'conv-t05', evB.seq);
  const c = await coverageOf(host, 'conv-t05');
  assert.equal(c.reconciling, false);
  assert.equal(c.coverage, 'complete_range');
  const counters = c.counters;
  const total = Object.values(counters).reduce((a, b) => a + b, 0);
  assert.ok(total <= 2, `正常重启不得重放全部宿主历史（本次提交计数 ${total}）`);
});

test('T09 原始资料不可恢复时如实保留覆盖缺口', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const stateDir = tempDir('umcm-a04-t09-state-');
  const dispose = plugin.apply(host, pluginConfig(core, stateDir));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-t09' });
  host.emit('session/created', session);
  const evA = userMessage('事件 A：杭州');
  session.append(evA);
  host.emit('session/event', session, evA);
  await waitAcked(host, 'conv-t09', evA.seq);
  const backupDir = await backup(core);
  const evB = userMessage('事件 B：上海');
  session.append(evB);
  host.emit('session/event', session, evB);
  await waitAcked(host, 'conv-t09', evB.seq);

  await restore(core, backupDir);

  // 宿主不再提供 B：只保留 A 的新快照
  const truncated = new FakeSession({ id: 'conv-t09' });
  truncated.append(evA);
  host.emit('session/created', truncated);

  await waitFor(async () => {
    await new Promise((r) => setTimeout(r, 800));
    const c = await coverageOf(host, 'conv-t09');
    return c !== null && c.coverage !== 'complete_range' ? true : null;
  }, 45_000, '识别代次变化').catch(() => {});

  const c = await coverageOf(host, 'conv-t09');
  assert.notEqual(c.coverage, 'complete_range', '宿主无法提供缺失原始事件时不得报告 complete_range');
  assert.ok(c.missingInWindow > 0 || c.coverage === 'partial' || c.coverage === 'reconciling', '必须如实保留覆盖缺口');
  const texts = rows(core, 'SELECT text FROM events WHERE conversation_id=?', 'conv-t09').map((r) => r.text);
  assert.ok(!texts.some((x) => x.includes('事件 B')), '不得伪造宿主未提供的事件');
});

test('T03 旧证据映射窗口', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const stateDir = tempDir('umcm-a04-t03-state-');
  const dispose = plugin.apply(host, { ...pluginConfig(core, stateDir), writePolicy: 'human_turn', writeAuthorizationPhrases: ['请记住'] });
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-t03' });
  host.emit('session/created', session);
  const evA = userMessage('事件 A：杭州');
  session.append(evA);
  host.emit('session/event', session, evA);
  await waitAcked(host, 'conv-t03', evA.seq);
  const backupDir = await backup(core);
  const evB = userMessage('请记住：我在上海');
  session.append(evB);
  host.emit('session/event', session, evB);
  await waitAcked(host, 'conv-t03', evB.seq);

  const epochBeforeRestore = (await identity(core)).restoreEpoch;
  await restore(core, backupDir);
  const epochAfterRestore = (await identity(core)).restoreEpoch;
  assert.notEqual(epochAfterRestore, epochBeforeRestore, '恢复必须进入新代次');

  // HF8 集成断言更新（理由见证据 integration 说明）：旧断言要求
  // resync_required，前提是取证只能用旧代次映射。HF8-03
  // ensureTurnEvidenceAcked + HF8-01 acquireCurrentTurnEvidence 会在
  // 有界等待内重新对账、把当轮事件以新代次重新摄入并取得新映射，
  // 再以新 restoreEpoch 写入——这是施工单合法语义（旧代次证据不可
  // 误用、新代次精确映射合法），不是放宽门禁。故改为更强的不变量：
  // 写入成功且证据来源事件必须是恢复后 DB 中重新摄入的当轮事件
  // （备份时点 DB 只有事件 A，上海事件行只可能来自新代次重摄入），
  // 且恰好一条记忆、无旧代次误用。
  const res = await host.executeTool('memory_update', {
    action: 'create', scope: 'global', scopeId: '*', subjectKey: 'city', kind: 'fact', text: '用户在上海',
  }, { session });
  assert.equal(res.ok, true, `新代次精确映射应合法写入（实际 ${JSON.stringify(res).slice(0, 300)}）`);
  const memories = rows(core, "SELECT id, text FROM memories");
  assert.equal(memories.length, 1, '恰好一条新代次写入');
  assert.equal(memories[0].text, '用户在上海');
  const srcEvents = rows(core,
    `SELECT e.id, e.text, e.native_seq FROM memory_sources ms
     JOIN events e ON e.id = ms.event_id WHERE ms.memory_id = ?`, memories[0].id);
  assert.equal(srcEvents.length, 1, '证据来源恰好一条');
  assert.equal(srcEvents[0].native_seq, evB.seq, '来源绑定当轮事件 seq');
  assert.ok(srcEvents[0].text.includes('请记住：我在上海'), '来源为当轮原文事件（新代次重摄入行）');

  // 对账完成后可以使用重新确认的正确映射
  const evC = userMessage('请记住：我在深圳');
  session.append(evC);
  host.emit('session/event', session, evC);
  await waitFor(async () => {
    const c = await coverageOf(host, 'conv-t03');
    return c !== null && c.reconciling === false && c.syncStateValid === true && c.ackedUpTo >= evC.seq ? true : null;
  }, 45_000, '对账完成').catch(() => {});
  const res2 = await host.executeTool('memory_update', {
    action: 'create', scope: 'global', scopeId: '*', subjectKey: 'city2', kind: 'fact', text: '用户在深圳',
  }, { session });
  assert.ok(res2.ok !== false || res2.status === 'authorization_required', `对账完成后应可使用重新确认的映射（实际 ${JSON.stringify(res2).slice(0, 200)}）`);
});

test('T04 检查与请求之间发生恢复', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const stateDir = tempDir('umcm-a04-t04-state-');
  const dispose = plugin.apply(host, pluginConfig(core, stateDir));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-t04' });
  host.emit('session/created', session);
  const evA = userMessage('事件 A：杭州');
  session.append(evA);
  host.emit('session/event', session, evA);
  await waitAcked(host, 'conv-t04', evA.seq);
  const backupDir = await backup(core);
  const evB = userMessage('事件 B：上海');
  session.append(evB);
  host.emit('session/event', session, evB);
  await waitAcked(host, 'conv-t04', evB.seq);

  const before = await identity(core);
  const bRow = rows(core, 'SELECT id, text FROM events WHERE conversation_id=? AND native_seq=?', 'conv-t04', evB.seq)[0];
  await restore(core, backupDir);
  const after = await identity(core);
  assert.notEqual(after.restoreEpoch, before.restoreEpoch);

  // 客户端持有旧代次身份与旧 eventId，但请求到达时 Core 已进入新代次
  const stale = await core.call(core.secrets.adapterToken, 'POST', '/v1/memory/update', {
    operationId: 't04-stale',
    sourceId: 'dsh-go-t04',
    action: 'create',
    scope: 'global',
    scopeId: '*',
    subjectKey: 'city',
    kind: 'fact',
    text: '用户在上海',
    evidenceRefs: [{ eventId: bRow.id, quote: '事件 B：上海', role: 'direct' }],
    restoreEpoch: before.restoreEpoch,
    userAuthorized: true,
  });
  assert.equal(stale.status, 409, `过期代次请求必须被拒绝（实际 ${stale.status}）`);
  assert.equal(stale.json.error.code, 'EPOCH_MISMATCH');
  assert.equal(rows(core, 'SELECT id FROM memories').length, 0, '被拒绝的请求不得产生持久化修改');

  // 缺失代次条件同样不得放行
  const missing = await core.call(core.secrets.adapterToken, 'POST', '/v1/memory/update', {
    operationId: 't04-missing',
    sourceId: 'dsh-go-t04',
    action: 'create',
    scope: 'global',
    scopeId: '*',
    subjectKey: 'city',
    kind: 'fact',
    text: '用户在上海',
    evidenceRefs: [{ eventId: bRow.id, quote: '事件 B：上海', role: 'direct' }],
    userAuthorized: true,
  });
  assert.equal(missing.status, 409, '省略代次条件不得继续使用不可信的局部事件 ID');
  assert.equal(missing.json.error.code, 'EPOCH_MISMATCH');
});

test('T06 恢复对账期间重启', async (t) => {
  const core = await startCore();
  const stateDir = tempDir('umcm-a04-t06-state-');
  let host = new FakeHost();
  let dispose = plugin.apply(host, pluginConfig(core, stateDir));
  t.after(async () => { try { dispose(); } catch { /* 已卸载 */ } await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-t06' });
  host.emit('session/created', session);
  const evA = userMessage('事件 A：杭州');
  session.append(evA);
  host.emit('session/event', session, evA);
  await waitAcked(host, 'conv-t06', evA.seq);
  const backupDir = await backup(core);
  const evB = userMessage('事件 B：上海');
  session.append(evB);
  host.emit('session/event', session, evB);
  await waitAcked(host, 'conv-t06', evB.seq);

  await restore(core, backupDir);
  // 旧代次已失效、历史尚未补采时停止适配器
  dispose();

  // 重新启动并读取持久化状态
  host = new FakeHost();
  dispose = plugin.apply(host, pluginConfig(core, stateDir));
  host.emit('session/created', session);

  const ok = await waitFor(async () => {
    const texts = await dbTexts(core, 'conv-t06');
    return texts.some((x) => x.includes('事件 B')) ? true : null;
  }, 45_000, '重启后 B 重新采集').then(() => true).catch(() => false);
  assert.ok(ok, '重启后不得重新使用旧 ACK，剩余可恢复事件必须继续完成同步');
  const all = rows(core, 'SELECT event_key FROM events WHERE conversation_id=?', 'conv-t06');
  assert.equal(all.length, 2, '无重复逻辑记录');
  const c = await coverageOf(host, 'conv-t06');
  assert.equal(c.reconciling, false);
  assert.equal(c.coverage, 'complete_range');
});

test('T07 删除控制联合验证', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const stateDir = tempDir('umcm-a04-t07-state-');
  const dispose = plugin.apply(host, pluginConfig(core, stateDir));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-t07' });
  host.emit('session/created', session);
  const evA = userMessage('事件 A：杭州');
  session.append(evA);
  host.emit('session/event', session, evA);
  await waitAcked(host, 'conv-t07', evA.seq);
  const backupDir = await backup(core);
  const evB = userMessage('事件 B：上海');
  session.append(evB);
  host.emit('session/event', session, evB);
  await waitAcked(host, 'conv-t07', evB.seq);
  const evC = userMessage('事件 C：深圳');
  session.append(evC);
  host.emit('session/event', session, evC);
  await waitAcked(host, 'conv-t07', evC.seq);

  // 备份后执行明确物理删除
  const bRow = rows(core, 'SELECT id FROM events WHERE conversation_id=? AND native_seq=?', 'conv-t07', evB.seq)[0];
  await core.stop();
  const er = await runCli(core.root, ['erase-event', '--event-id', String(bRow.id)]);
  assert.equal(er.code, 0, `物理删除失败：${er.err}`);
  await core.restart();

  // 恢复旧备份（备份中含 B）并重新采集
  await restore(core, backupDir);
  const ok = await waitFor(async () => {
    const texts = await dbTexts(core, 'conv-t07');
    return texts.some((x) => x.includes('事件 C')) ? true : null;
  }, 45_000, '合法缺失事件恢复').then(() => true).catch(() => false);
  assert.ok(ok, '其他合法且缺失的事件必须正常恢复');

  const texts = rows(core, 'SELECT text FROM events WHERE conversation_id=?', 'conv-t07').map((r) => r.text);
  assert.ok(!texts.some((x) => x.includes('事件 B')), '已被物理删除的事件不得复活');
  // 删除抑制不得造成永久重试循环：队列最终清空
  await waitFor(async () => {
    const s = (await status(host)).sessions.find((x) => x.conversationId === 'conv-t07');
    return s !== undefined && s.queued === 0 && s.retryWait === 0 ? true : null;
  }, 30_000, '队列清空').catch(() => {});
  const s = (await status(host)).sessions.find((x) => x.conversationId === 'conv-t07');
  assert.equal(s.queued, 0, '删除抑制不得造成永久重试循环');
});
