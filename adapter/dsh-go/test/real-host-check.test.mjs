/**
 * 实机验收脚本判定逻辑的最小回归测试。
 *
 * 目的：证明 scripts/real-host-check.mjs 的判定不会「凭记忆数量通过」，
 * 且缺少证据时一律 NOT_RUN（总判定 incomplete，退出码 2）。
 *
 * 说明：这里用真实 Core 进程 + 适配器（模拟宿主）产生真实的库内数据，
 * 证据文件由测试按适配器的证据格式构造，用于验证核对器的判定逻辑；
 * 它不构成真实 DSH Go 宿主验收。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import * as plugin from '../lib/index.js';
import { S0_BASELINE } from '../lib/config.js';
import {
  startCore, tempDir, waitFor, FakeHost, FakeSession, resetSeq,
  turnStart, userMessage,
} from './harness.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/real-host-check.mjs', import.meta.url));

function runChecker({ evidenceDir, stateDir, coreRoot }) {
  const r = spawnSync(process.execPath, [
    SCRIPT,
    '--evidence', evidenceDir,
    '--state', stateDir,
    '--core-data', coreRoot,
  ], { encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function writeEvidence(dir, records) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'umcm-adapter-evidence.jsonl'),
    `${records.map((r) => JSON.stringify(r)).join('\n')}\n`,
    'utf8',
  );
}

/** 满足 A01 判定所需的最小 accepted 证据（真实宿主上由适配器自动写出）。 */
function acceptedRecords() {
  return ['user_message', 'assistant_message', 'tool_call', 'tool_result', 'turn_end'].map((kind, i) => ({
    type: 'accepted',
    conversationId: 'conv-A',
    seq: i,
    nativeType: kind === 'turn_end' ? 'turn/end' : kind,
    kind,
    actor: kind === 'user_message' ? 'human' : kind.startsWith('tool') ? 'tool' : kind === 'assistant_message' ? 'assistant' : 'host_other',
    phase: kind === 'turn_end' ? 'internal' : 'visible',
    live: true,
  }));
}

function writeState(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ sourceId: 's', conversations: {} }), 'utf8');
}

async function seed() {
  const core = await startCore();
  const host = new FakeHost();
  const stateDir = tempDir('umcm-check-state-');
  plugin.apply(host, {
    coreUrl: core.base,
    token: core.secrets.adapterToken,
    stateDir,
    batchIntervalMs: 100,
    backoffMinMs: 500,
    backoffMaxMs: 1500,
    logLevel: 'silent',
    hostVersions: { ...S0_BASELINE },
    writePolicy: 'human_turn',
    writeAuthorizationPhrases: ['请帮我记住'],
  });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-A' });
  host.emit('session/created', session);
  const start = turnStart(1);
  session.append(start);
  host.emit('session/event', session, start);
  const msg = userMessage('请帮我记住：我住在杭州', { id: 'm-1' });
  session.append(msg);
  host.emit('session/event', session, msg);

  await waitFor(async () => {
    const st = await host.executeTool('umcm_status', { detail: 'diagnostics' }, { session });
    const rec = st.data.collector.sessions.find((s) => s.conversationId === 'conv-A');
    return rec !== undefined && rec.coverage !== null && rec.coverage.ackedUpTo >= msg.seq ? true : null;
  }, 15_000, 'conv-A ACK');

  const created = await host.executeTool('memory_update', {
    action: 'create', scope: 'global', scopeId: '*', subjectKey: 'city', kind: 'fact', text: '用户住在杭州',
  }, { session });
  assert.equal(created.ok, true, JSON.stringify(created));

  // 取事件 ID 与会话，用于创建带来源的任务
  const d = new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
  const ev = d.prepare("SELECT id, text FROM events WHERE conversation_id='conv-A' AND actor='human' AND phase='visible' ORDER BY id DESC LIMIT 1").get();
  d.close();

  const sourceId = (await host.executeTool('umcm_status', {}, { session })).data.sourceId;
  // A04：带事件证据的写入必须声明当前恢复代次（Core 在执行时核对）
  const restoreEpoch = (await core.call(core.secrets.adapterToken, 'GET', '/v1/status')).json.data.restoreEpoch;
  const task = await core.call(core.secrets.adapterToken, 'POST', '/v1/tasks', {
    operationId: 'op-task-1',
    sourceId,
    action: 'create',
    patch: { title: '实现记忆系统', goal: '完成 S3a' },
    evidenceRefs: [{ eventId: ev.id, quote: ev.text, fieldKey: 'goal' }],
    restoreEpoch,
    userAuthorized: true,
    lastConversation: { sourceId, conversationId: 'conv-A' },
  });
  assert.equal(task.status, 200, JSON.stringify(task.json));
  const d1 = new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
  const taskId = d1.prepare('SELECT id FROM tasks ORDER BY rowid DESC LIMIT 1').get()?.id ?? null;
  d1.close();
  assert.equal(typeof taskId, 'string');

  // 真实执行一次任务更新（revision 1 → 2，状态与进度确有变化），供 T03 判定使用。
  const updated = await core.call(core.secrets.adapterToken, 'POST', '/v1/tasks', {
    operationId: 'op-task-2',
    sourceId,
    action: 'update',
    taskId,
    expectedRevision: 1,
    patch: { state: 'paused', progress: { confirmed: ['已采集事件'] } },
    evidenceRefs: [{ eventId: ev.id, quote: ev.text, fieldKey: 'progress' }],
    restoreEpoch,
    userAuthorized: true,
    // HF21-03：受保护任务更新须携内部 bindingCondition（精确 ID 快路径），
    // 缺 proof 的旧式直调按合同 fail closed，本夹具按新合同构造。
    bindingCondition: {
      version: 1, mode: 'exact_id', slot: taskId, targetId: taskId,
      scopeHint: null, callerSourceId: sourceId, expectedRevision: 1,
      expectedStatus: 'active',
      conversation: { sourceId, conversationId: 'conv-A' },
      restoreEpoch,
    },
    lastConversation: { sourceId, conversationId: 'conv-A' },
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.json));

  const d2 = new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
  const memoryId = d2.prepare("SELECT id FROM memories WHERE status='active' ORDER BY rowid DESC LIMIT 1").get()?.id ?? null;
  const taskRow = d2.prepare('SELECT id, revision, state, progress_json FROM tasks WHERE id=?').get(taskId);
  d2.close();
  assert.equal(typeof memoryId, 'string');
  assert.equal(taskRow.revision, 2);
  const progress = JSON.parse(taskRow.progress_json);

  return { core, host, stateDir, sourceId, memoryId, taskId, taskRow, progress };
}

test('实机核对器：缺少工具调用证据时 A06/T01–T04 一律 NOT_RUN，总判定 incomplete', async (t) => {
  const { core, stateDir } = await seed();
  t.after(async () => { await core.stop(); });

  const evidenceDir = tempDir('umcm-check-ev-');
  writeState(stateDir);
  writeEvidence(evidenceDir, [
    { type: 'plugin_start', host: 'dsh-go', profile: 'default', versions: {}, capabilities: {}, node: process.version },
    ...acceptedRecords(),
  ]);

  const r = runChecker({ evidenceDir, stateDir, coreRoot: core.root });
  assert.match(r.stdout, /\[NOT_RUN\] A06/);
  assert.match(r.stdout, /\[NOT_RUN\] T01/);
  assert.match(r.stdout, /\[NOT_RUN\] T02/);
  assert.match(r.stdout, /\[NOT_RUN\] T03/);
  assert.match(r.stdout, /\[NOT_RUN\] T04/);
  assert.match(r.stdout, /总判定：incomplete/);
  assert.equal(r.status, 2, '存在 NOT_RUN 时不得以 0 退出');
});

test('实机核对器：返回的记忆/任务 ID 真实存在且跨会话时 A06/T01–T04 通过', async (t) => {
  const { core, stateDir, memoryId, taskId, taskRow, progress } = await seed();
  t.after(async () => { await core.stop(); });

  const evidenceDir = tempDir('umcm-check-ev2-');
  writeState(stateDir);
  writeEvidence(evidenceDir, [
    { type: 'plugin_start', host: 'dsh-go', profile: 'default', versions: {}, capabilities: {}, node: process.version },
    ...acceptedRecords(),
    // A04：先离线失败，恢复后提交
    { type: 'batch_failed', atMs: 1000, conversationId: 'conv-A' },
    { type: 'batch_committed', atMs: 2000, conversationId: 'conv-A' },
    // 跨会话（conv-B ≠ 记忆来源会话 conv-A），且返回的 ID 在 Core 中真实存在
    { type: 'tool_call', tool: 'memory_search', registeredName: 'memory_search', conversationId: 'conv-B', ok: true, status: 'ok', resultIds: [memoryId], resultIdCount: 1, resultItems: 1, atMs: Date.now() - 60000, degraded: false, via: 'agent.session' },
    { type: 'tool_call', tool: 'task_list', registeredName: 'task_list', conversationId: 'conv-B', ok: true, status: 'ok', resultIds: [taskId], resultIdCount: 1, resultItems: 1, atMs: Date.now() - 60000, degraded: false, via: 'agent.session' },
    { type: 'tool_call', tool: 'task_get', registeredName: 'task_get', conversationId: 'conv-B', ok: true, status: 'ok', resultIds: [taskId], resultIdCount: 1, resultItems: 1, atMs: Date.now() - 60000, degraded: false, via: 'agent.session' },
    { type: 'tool_call', tool: 'task_update', registeredName: 'task_update', conversationId: 'conv-B', ok: true, status: 'ok', resultIds: [taskId], resultIdCount: 1, resultItems: 1, prevRevision: 1, newRevision: taskRow.revision, afterState: taskRow.state, afterProgressConfirmed: progress.confirmed.length, afterProgressUncertain: progress.uncertain.length, afterProgressRemaining: progress.remaining.length, patchedFields: ['state', 'progressConfirmed'], degraded: false, via: 'agent.session' },
    { type: 'tool_call', tool: 'memory_update', registeredName: 'memory_update', conversationId: 'conv-B', ok: false, status: 'authorization_required', resultIds: [], resultIdCount: 0, resultItems: 0, atMs: Date.now() - 60000, degraded: false, via: 'agent.session' },
  ]);

  const r = runChecker({ evidenceDir, stateDir, coreRoot: core.root });
  assert.match(r.stdout, /\[PASS\] A06/);
  assert.match(r.stdout, /\[PASS\] T01/);
  assert.match(r.stdout, /\[PASS\] T02/);
  assert.match(r.stdout, /\[PASS\] T03/);
  assert.match(r.stdout, /\[PASS\] T04/);
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test('实机核对器：只有记忆、没有跨会话查询证据时 A06 仍为 NOT_RUN（不得凭记忆数量通过）', async (t) => {
  const { core, stateDir, memoryId } = await seed();
  t.after(async () => { await core.stop(); });

  const evidenceDir = tempDir('umcm-check-ev3-');
  writeState(stateDir);
  writeEvidence(evidenceDir, [
    { type: 'plugin_start', host: 'dsh-go', profile: 'default', versions: {}, capabilities: {}, node: process.version },
    ...acceptedRecords(),
    // 同会话查询：不算跨会话（即使返回真实记忆 ID）
    { type: 'tool_call', tool: 'memory_search', conversationId: 'conv-A', ok: true, status: 'ok', resultIds: [memoryId], resultIdCount: 1, resultItems: 1, degraded: false, via: 'agent.session' },
    // 体积很大但没有返回任何 ID：resultChars>0 不得作为通过依据
    { type: 'tool_call', tool: 'context_lookup', conversationId: 'conv-B', ok: true, status: 'ok', resultChars: 5000, resultIds: [], resultIdCount: 0, resultItems: 0, degraded: false, via: 'agent.session' },
  ]);

  const r = runChecker({ evidenceDir, stateDir, coreRoot: core.root });
  assert.match(r.stdout, /\[NOT_RUN\] A06/);
  assert.equal(r.status, 2);
});

test('实机核对器：T03 缺少更新前后 revision / 状态快照证据时记 NOT_RUN（不得凭时间戳通过）', async (t) => {
  const { core, stateDir, memoryId, taskId } = await seed();
  t.after(async () => { await core.stop(); });

  const evidenceDir = tempDir('umcm-check-ev-t03-');
  writeState(stateDir);
  writeEvidence(evidenceDir, [
    { type: 'plugin_start', host: 'dsh-go', profile: 'default', versions: {}, capabilities: {}, node: process.version },
    ...acceptedRecords(),
    { type: 'core_health', state: 'connected', apiVersion: 'v1' },
    { type: 'tool_call', tool: 'memory_search', registeredName: 'memory_search', conversationId: 'conv-B', ok: true, status: 'ok', resultIds: [memoryId], resultIdCount: 1, resultItems: 1, degraded: false, via: 'agent.session' },
    { type: 'tool_call', tool: 'task_list', registeredName: 'task_list', conversationId: 'conv-B', ok: true, status: 'ok', resultIds: [taskId], resultIdCount: 1, resultItems: 1, degraded: false, via: 'agent.session' },
    { type: 'tool_call', tool: 'task_get', registeredName: 'task_get', conversationId: 'conv-B', ok: true, status: 'ok', resultIds: [taskId], resultIdCount: 1, resultItems: 1, degraded: false, via: 'agent.session' },
    // 只有「成功 + 任务 ID」+ 一个很晚的时间戳：不得据此判定更新生效
    { type: 'tool_call', tool: 'task_update', registeredName: 'task_update', conversationId: 'conv-B', ok: true, status: 'ok', resultIds: [taskId], resultIdCount: 1, resultItems: 1, atMs: Date.now() + 60_000, degraded: false, via: 'agent.session' },
    { type: 'tool_call', tool: 'memory_update', registeredName: 'memory_update', conversationId: 'conv-B', ok: false, status: 'authorization_required', resultIds: [], degraded: false, via: 'agent.session' },
  ]);

  const r = runChecker({ evidenceDir, stateDir, coreRoot: core.root });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /NOT_RUN[^\n]*T03/, r.stdout);
});
