/**
 * 真实宿主验收（第一轮实机报告）后的兼容性修复回归测试。
 *
 * 覆盖：F1（模型可见注册名）、F2（无正文事件 text=null 且不丢相邻事件）、
 * F3（证据 type 字段不覆盖）、F4（最小卸载辅助）、F5（sourceId 初始化与冲突）、
 * F6（短生命周期进程：有界停止 + 未 ACK 事件恢复补采）。
 * F7（核对器判定）见 real-host-check.test.mjs。
 *
 * 声明：宿主侧仍为模拟对象（FakeHost/FakeSession），Core 为真实进程。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import * as plugin from '../lib/index.js';
import { resolveConfig, S0_BASELINE } from '../lib/config.js';
import { AdapterLogger } from '../lib/log.js';
import { AdapterState, StateConflictError } from '../lib/state.js';
import { EvidenceWriter } from '../lib/evidence.js';
import { buildTools, modelToolName, LOGICAL_TOOL_NAMES } from '../lib/tools.js';
import {
  startCore, tempDir, waitFor, FakeHost, FakeSession, resetSeq,
  ev, userMessage, assistantMessage, toolCall, toolResult, turnStart,
} from './harness.mjs';

const UNINSTALL = fileURLToPath(new URL('../scripts/uninstall.mjs', import.meta.url));

function silentLogger() {
  return new AdapterLogger({ level: 'silent' });
}

function pluginConfig(core, overrides = {}) {
  return {
    coreUrl: core.base,
    token: core.secrets.adapterToken,
    stateDir: tempDir('umcm-fixes-state-'),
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

function stubTools(configOverrides = {}) {
  return buildTools({
    config: resolveConfig(configOverrides, {}),
    client: { call: async () => ({}), status: () => ({}), health: async () => null, connection: {} },
    state: { sourceId: 's', latestHumanEventId: () => null },
    collector: { turnHuman: () => null, currentTurnKey: () => null, sessions: new Map(), status: () => ({}) },
    logger: silentLogger(),
    evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {} },
  });
}

/* ============================== F1 ============================== */

test('F1：模型可见注册名全部匹配 ^[a-zA-Z0-9_-]+$，且不注册点号别名', () => {
  const tools = stubTools();
  const names = tools.map((t) => t.name);
  assert.equal(names.length, LOGICAL_TOOL_NAMES.length);
  for (const n of names) {
    assert.match(n, /^[a-zA-Z0-9_-]+$/, `非法注册名：${n}`);
    assert.equal(n.includes('.'), false);
  }
  assert.deepEqual(
    [...names].sort(),
    ['context_lookup', 'history_read', 'history_search', 'memory_search', 'memory_update',
      'project_bind', 'project_list', 'task_get', 'task_list', 'task_update', 'umcm_status'].sort(),
  );
  // 不存在点号别名
  for (const logical of LOGICAL_TOOL_NAMES) {
    assert.equal(names.includes(logical), false, `不得注册点号别名 ${logical}`);
  }
  // 说明文本里的工具名同步为下划线
  const allDescriptions = JSON.stringify(tools.map((t) => [t.description, t.parameters]));
  for (const logical of LOGICAL_TOOL_NAMES) {
    assert.equal(allDescriptions.includes(logical), false, `说明中仍出现点号工具名 ${logical}`);
  }
  assert.equal(modelToolName('project.bind', 'umcm_'), 'umcm_project_bind');
  // 前缀不允许句点
  assert.throws(() => resolveConfig({ toolNamePrefix: 'a.b' }, {}), /toolNamePrefix/);
});

/* ============================== F2 ============================== */

test('F2：无正文事件 text=null、raw 完整；默认 64 条批下 reasoning-only 助手事件与 tool/call 同批不丢失', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const dispose = plugin.apply(host, pluginConfig(core, { maxBatchEvents: 64 }));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-f2' });
  host.emit('session/created', session);

  const emitted = [];
  const emit = (event) => {
    session.append(event);
    host.emit('session/event', session, event);
    emitted.push(event);
  };

  emit(turnStart(1));
  emit(userMessage('帮我查一下天气'));
  // reasoning-only 助手消息：没有任何可见 text 块
  const reasoningOnly = ev('assistant/message', {
    message: { id: 'a-reason', role: 'assistant', content: [{ type: 'reasoning', text: '内部推理，不可见' }] },
  });
  emit(reasoningOnly);
  const call = toolCall('weather', { city: '杭州' }, 'c-weather');
  emit(call);
  emit(toolResult('晴，18℃', 'c-weather'));
  // 补足到 64 条（同批），其中再穿插若干无正文事件
  for (let i = emitted.length; i < 64; i += 1) {
    if (i % 3 === 0) {
      emit(ev('assistant/message', {
        message: { id: `a-${i}`, role: 'assistant', content: [{ type: 'reasoning', text: `推理 ${i}` }] },
      }));
    } else if (i % 3 === 1) {
      emit(toolCall('noop', {}, `c-${i}`));
    } else {
      emit(assistantMessage(`可见正文 ${i}`, { id: `a-${i}` }));
    }
  }

  await waitFor(async () => {
    const r = await host.executeTool('umcm_status', { detail: 'diagnostics' }, {});
    const s = r.data.collector.sessions.find((x) => x.conversationId === 'conv-f2');
    return s !== undefined && s.coverage !== null && s.coverage.ackedUpTo >= 63 ? true : null;
  }, 25_000, 'conv-f2 ACK 到 63');

  const total = rows(core, "SELECT COUNT(*) AS n FROM events WHERE conversation_id='conv-f2'")[0].n;
  assert.equal(total, 64, `64 条事件必须全部入库（实际 ${total}）`);

  const reasoningRow = rows(
    core,
    "SELECT text, raw_len, raw_sha256, raw_encoding, native_type FROM events WHERE conversation_id='conv-f2' AND native_seq=?",
    reasoningOnly.seq,
  )[0];
  assert.equal(reasoningRow.native_type, 'assistant/message');
  assert.equal(reasoningRow.text, null, '无可见正文时 text 必须是 null，不得伪造正文');
  assert.equal(reasoningRow.raw_encoding, 'canonical_json');
  const rawJson = JSON.stringify(reasoningOnly);
  assert.equal(reasoningRow.raw_len, Buffer.byteLength(rawJson, 'utf8'), 'raw 原文必须完整保留');
  assert.equal(reasoningRow.raw_sha256, createHash('sha256').update(Buffer.from(rawJson, 'utf8')).digest('hex'));

  const toolRow = rows(
    core,
    "SELECT COUNT(*) AS n FROM events WHERE conversation_id='conv-f2' AND native_seq=?",
    call.seq,
  )[0].n;
  assert.equal(toolRow, 1, '与 reasoning-only 助手事件相邻的 tool/call 不得丢失');
});

/* ============================== F3 ============================== */

test('F3：证据记录的 type 字段不被宿主事件类型覆盖', () => {
  const dir = tempDir('umcm-evidence-');
  const w = new EvidenceWriter({ dir, logger: silentLogger() });
  w.record('accepted', { conversationId: 'c', seq: 1, type: 'user/message', kind: 'user_message' });
  const lines = readFileSync(join(dir, 'umcm-adapter-evidence.jsonl'), 'utf8').trim().split('\n');
  const rec = JSON.parse(lines[0]);
  assert.equal(rec.type, 'accepted', '记录类型必须保留');
  assert.equal(rec.nativeType, 'user/message', '宿主原始事件类型必须独立字段保存');
});

/* ============================== F4 ============================== */

test('F4：卸载辅助只清理本插件的 profile 条目与链接', () => {
  const root = tempDir('umcm-uninstall-');
  const realPlugin = join(root, 'real-umcm-dsh-go');
  const otherPlugin = join(root, 'real-other');
  mkdirSync(realPlugin, { recursive: true });
  mkdirSync(otherPlugin, { recursive: true });
  writeFileSync(join(realPlugin, 'package.json'), JSON.stringify({ name: 'umcm-dsh-go-adapter' }), 'utf8');
  writeFileSync(join(otherPlugin, 'package.json'), JSON.stringify({ name: 'other-plugin' }), 'utf8');

  const links = join(root, 'plugins');
  mkdirSync(links, { recursive: true });
  const ourLink = join(links, 'umcm-dsh-go');
  const otherLink = join(links, 'other-plugin');
  const foreignLink = join(links, 'foreign');
  symlinkSync(realPlugin, ourLink);
  symlinkSync(otherPlugin, otherLink);
  symlinkSync(otherPlugin, foreignLink); // 指向别的包，脚本不得删除

  const profile = join(root, 'cordis.yml');
  const original = [
    'host: dsh-go',
    'plugins:',
    '  - name: other-plugin',
    '    config:',
    '      foo: 1',
    '  - name: umcm-dsh-go',
    '    config:',
    '      coreUrl: http://127.0.0.1:8766',
    '      stateDir: /tmp/x',
    '  - name: third-plugin',
    '    config:',
    '      bar: 2',
    'settings:',
    '  theme: dark',
    '',
  ].join('\n');
  writeFileSync(profile, original, 'utf8');

  const r = spawnSync(process.execPath, [
    UNINSTALL, '--profile', profile, '--plugin-dir', ourLink, '--plugin-dir', foreignLink,
  ], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const after = readFileSync(profile, 'utf8');
  assert.equal(after.includes('umcm-dsh-go'), false, '本插件条目必须被移除');
  assert.equal(after.includes('other-plugin'), true, '其他插件必须保留');
  assert.equal(after.includes('third-plugin'), true, '其他插件必须保留');
  assert.equal(after.includes('theme: dark'), true, '宿主其他配置必须保留');
  assert.equal(after.includes('stateDir: /tmp/x'), false);

  assert.equal(existsSync(ourLink), false, '本插件符号链接应被删除');
  assert.equal(lstatSync(otherLink).isSymbolicLink(), true, '其他插件链接不得受影响');
  assert.equal(lstatSync(foreignLink).isSymbolicLink(), true, '指向其他包的链接不得删除');
  assert.equal(existsSync(join(realPlugin, 'package.json')), true, '插件真实目录不得删除');
});

test('F4：真实目录（非符号链接）一律不删', () => {
  const root = tempDir('umcm-uninstall-dir-');
  const dir = join(root, 'umcm-dsh-go');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'umcm-dsh-go-adapter' }), 'utf8');
  const r = spawnSync(process.execPath, [UNINSTALL, '--plugin-dir', dir], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.equal(existsSync(join(dir, 'package.json')), true, '真实目录不得删除');
  assert.match(r.stdout, /不是符号链接/);
});

/* ============================== F5 ============================== */

test('F5：首次初始化使用配置的 sourceId；已有持久化身份不得被静默替换', () => {
  const dir = tempDir('umcm-state-f5-');
  const a = new AdapterState({ dir, logger: silentLogger(), sourceId: 'cfg-source-1' });
  assert.equal(a.sourceId, 'cfg-source-1');
  a.save();

  const b = new AdapterState({ dir, logger: silentLogger() });
  assert.equal(b.sourceId, 'cfg-source-1', '已有持久化身份必须保留');

  const c = new AdapterState({ dir, logger: silentLogger(), sourceId: 'cfg-source-1' });
  assert.equal(c.sourceId, 'cfg-source-1', '配置与持久化一致时保持不变');

  assert.throws(
    () => new AdapterState({ dir, logger: silentLogger(), sourceId: 'cfg-source-2' }),
    (err) => err instanceof StateConflictError && /冲突/.test(err.message),
  );
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).sourceId, 'cfg-source-1', '冲突时不得改写状态文件');
});

test('F5：配置冲突时插件不启动、不注册工具、不改写状态', () => {
  const dir = tempDir('umcm-state-f5b-');
  const first = new AdapterState({ dir, logger: silentLogger(), sourceId: 'keep-me' });
  first.save();

  const host = new FakeHost();
  const dispose = plugin.apply(host, {
    coreUrl: 'http://127.0.0.1:8766',
    token: 'x',
    stateDir: dir,
    sourceId: 'other-id',
    logLevel: 'silent',
    hostVersions: { ...S0_BASELINE },
  });
  assert.equal(typeof dispose, 'function');
  assert.equal(host.registered.length, 0, '冲突时不得注册任何工具');
  assert.equal(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')).sourceId, 'keep-me');
});

/* ============================== F6 ============================== */

test('F6：停止有界、不阻塞；未 ACK 事件在恢复时由快照补采', async (t) => {
  const stateDir = tempDir('umcm-state-f6-');

  // 第一段：Core 不可达（连接被拒），事件只能排队；卸载时不得阻塞。
  const deadHost = new FakeHost();
  resetSeq(0);
  const events = [];
  const session1 = new FakeSession({ id: 'conv-f6' });
  const start = turnStart(1);
  session1.append(start);
  events.push(start);
  const human = userMessage('请记住：门禁密码在保险柜', { id: 'm-f6' });
  session1.append(human);
  events.push(human);
  const reply = assistantMessage('好的。', { id: 'a-f6' });
  session1.append(reply);
  events.push(reply);

  const dispose1 = plugin.apply(deadHost, {
    coreUrl: 'http://127.0.0.1:1',
    token: 'dead-token',
    stateDir,
    batchIntervalMs: 100,
    uploadTimeoutMs: 500,
    toolTimeoutMs: 500,
    backoffMinMs: 500,
    backoffMaxMs: 1000,
    logLevel: 'silent',
    hostVersions: { ...S0_BASELINE },
  });
  deadHost.emit('session/created', session1);
  for (const e of events) deadHost.emit('session/event', session1, e);
  await new Promise((r) => setTimeout(r, 400));

  const t0 = Date.now();
  dispose1();
  const elapsed = Date.now() - t0;
  assert.equal(elapsed < 3000, true, `卸载不得阻塞（实际 ${elapsed}ms）`);

  const stateAfterStop = JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8'));
  const conv = stateAfterStop.conversations['conv-f6'];
  assert.notEqual(conv, undefined);
  assert.equal(conv.ackedUpTo, -1, '未 ACK 的事件不得被标记为已 ACK');
  assert.equal(conv.maxSeqSeen >= 2, true);

  // 第二段：Core 恢复，新进程通过 session 快照补采把未 ACK 事件补上。
  const core = await startCore();
  t.after(async () => { await core.stop(); });
  const liveHost = new FakeHost();
  const dispose2 = plugin.apply(liveHost, pluginConfig(core, { stateDir }));
  const session2 = new FakeSession({ id: 'conv-f6', seed: events });
  liveHost.emit('session/created', session2);

  await waitFor(async () => {
    const r = await liveHost.executeTool('umcm_status', { detail: 'diagnostics' }, {});
    const s = r.data.collector.sessions.find((x) => x.conversationId === 'conv-f6');
    return s !== undefined && s.coverage !== null && s.coverage.ackedUpTo >= 2 ? true : null;
  }, 25_000, '恢复后补采 ACK');

  const n = rows(core, "SELECT COUNT(*) AS n FROM events WHERE conversation_id='conv-f6'")[0].n;
  assert.equal(n, 3, `未 ACK 的 3 条事件必须在恢复后补采入库（实际 ${n}）`);
  const humanRow = rows(
    core,
    "SELECT actor, phase, text FROM events WHERE conversation_id='conv-f6' AND actor='human'",
  );
  assert.equal(humanRow.length, 1);
  assert.equal(humanRow[0].phase, 'visible');
  assert.equal(humanRow[0].text, '请记住：门禁密码在保险柜');
  dispose2();
});

test('F4：混合 name/id 格式下只删除本插件条目（实机复现：name 条目后紧跟其他插件的 id 条目）', () => {
  const root = tempDir('umcm-uninstall-mixed-');
  const profile = join(root, 'cordis.patch.yml');
  const original = [
    'host: dsh-go',
    'plugins:',
    '  - name: umcm-dsh-go',
    '    config:',
    '      coreUrl: http://127.0.0.1:8766',
    '      stateDir: /tmp/x',
    '  - id: other-plugin',
    '    config:',
    '      foo: 1',
    '  - name: third-plugin',
    '    config:',
    '      bar: 2',
    '  - id: umcm-dsh-go-extra',
    '    config:',
    '      baz: 3',
    'settings:',
    '  theme: dark',
    '',
  ].join('\n');
  writeFileSync(profile, original, 'utf8');

  const r = spawnSync(process.execPath, [UNINSTALL, '--profile', profile], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);

  const after = readFileSync(profile, 'utf8');
  assert.equal(after.includes('name: umcm-dsh-go\n'), false, '本插件条目必须被移除');
  assert.equal(after.includes('stateDir: /tmp/x'), false, '本插件 config 段必须一并移除');
  // 其他插件条目（含 id 格式）与其 config 必须原样保留
  assert.equal(after.includes('  - id: other-plugin\n    config:\n      foo: 1\n'), true, after);
  assert.equal(after.includes('  - name: third-plugin\n    config:\n      bar: 2\n'), true, after);
  assert.equal(after.includes('  - id: umcm-dsh-go-extra\n    config:\n      baz: 3\n'), true, after);
  assert.equal(after.includes('theme: dark'), true, '宿主其他配置必须保留');
});

test('F4：本插件使用 id 格式时同样可精确识别与清理', () => {
  const root = tempDir('umcm-uninstall-id-');
  const profile = join(root, 'cordis.yml');
  const original = [
    'plugins:',
    '  - id: other-plugin',
    '  - id: umcm-dsh-go',
    '    config:',
    '      coreUrl: http://127.0.0.1:8766',
    '  - name: another-plugin',
    '',
  ].join('\n');
  writeFileSync(profile, original, 'utf8');

  const r = spawnSync(process.execPath, [UNINSTALL, '--profile', profile], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const after = readFileSync(profile, 'utf8');
  assert.equal(after, ['plugins:', '  - id: other-plugin', '  - name: another-plugin', ''].join('\n'), after);
});

test('F4：行内流式条目无法可靠解析时拒绝自动修改并给出人工清理说明', () => {
  const root = tempDir('umcm-uninstall-refuse-');
  const profile = join(root, 'cordis.yml');
  const original = [
    'plugins:',
    '  - { id: umcm-dsh-go, config: { coreUrl: http://127.0.0.1:8766 } }',
    '  - id: other-plugin',
    '',
  ].join('\n');
  writeFileSync(profile, original, 'utf8');

  const r = spawnSync(process.execPath, [UNINSTALL, '--profile', profile], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(readFileSync(profile, 'utf8'), original, '拒绝时不得改动 profile');
  assert.match(r.stdout, /拒绝自动修改/);
  assert.match(r.stdout, /人工清理说明/);
  assert.equal(readdirSync(root).some((f) => f.includes('umcm-backup')), false, '拒绝时不应产生备份以外的写操作');
});

test('F4：本插件标识不在条目首行时拒绝自动修改（不猜边界）', () => {
  const root = tempDir('umcm-uninstall-refuse2-');
  const profile = join(root, 'cordis.yml');
  const original = [
    'plugins:',
    '  - path: ./plugins/umcm',
    '    id: umcm-dsh-go',
    '    config:',
    '      coreUrl: http://127.0.0.1:8766',
    '  - id: other-plugin',
    '',
  ].join('\n');
  writeFileSync(profile, original, 'utf8');

  const r = spawnSync(process.execPath, [UNINSTALL, '--profile', profile], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(readFileSync(profile, 'utf8'), original, '拒绝时不得改动 profile');
  assert.match(r.stdout, /人工清理说明/);
  assert.match(r.stdout, /第 3 行/, r.stdout);
});
