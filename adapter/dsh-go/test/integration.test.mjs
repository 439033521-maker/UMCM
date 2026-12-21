/**
 * 集成测试：真实 Core 进程 + 模拟宿主（FakeHost/FakeSession）。
 *
 * 声明：宿主侧是模拟对象，只实现 S0 实测报告记录的公开接口形态；
 * 这些用例验证的是「适配器逻辑 + 真实 Core 契约」，不是真实 DSH Go 实测。
 * 真实宿主验收见 scripts/real-host-check.mjs 与 测试报告.md 的「待实机验证」清单。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import * as plugin from '../lib/index.js';
import { S0_BASELINE } from '../lib/config.js';
import {
  startCore, tempDir, waitFor, FakeHost, FakeSession, resetSeq,
  ev, userMessage, assistantMessage, toolCall, toolResult, turnStart, turnEnd,
  inboxSpliced, syntheticUserMessage,
} from './harness.mjs';

function pluginConfig(core, overrides = {}) {
  return {
    coreUrl: core.base,
    token: core.secrets.adapterToken,
    stateDir: tempDir('umcm-adapter-state-'),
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

function mount(host, config) {
  const dispose = plugin.apply(host, config);
  assert.equal(typeof dispose, 'function');
  return dispose;
}

function db(core) {
  return new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
}

function rows(core, sql, ...params) {
  const d = db(core);
  try {
    return d.prepare(sql).all(...params);
  } finally {
    d.close();
  }
}

async function waitAcked(host, conversationId, expectedMaxSeq, timeoutMs = 15_000) {
  await waitFor(async () => {
    const r = await host.executeTool('umcm_status', { detail: 'diagnostics' }, {});
    const s = r.data.collector.sessions.find((x) => x.conversationId === conversationId);
    if (s === undefined) return null;
    return s.coverage !== null && s.coverage.ackedUpTo >= expectedMaxSeq ? true : null;
  }, timeoutMs, `会话 ${conversationId} ACK 到 ${expectedMaxSeq}`);
}

test('A01/E05：真实用户、助手、工具、轮次结束完整采集；合成与暂存不冒充真人', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const dispose = mount(host, pluginConfig(core));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-a01' });
  host.emit('session/created', session);

  const staged = inboxSpliced([{ id: 'm-staged', source: { kind: 'user' }, content: [{ type: 'text', text: '排队中的输入' }] }]);
  const events = [
    turnStart(1),
    staged,
    syntheticUserMessage('这是宿主注入的 agent-instructions', 'agent-instructions'),
    syntheticUserMessage('这是 runtime-context', 'runtime-context'),
    userMessage('我住在杭州', { id: 'm-real' }),
    assistantMessage('好的，我记住了。'),
    toolCall('memory.search', { query: '杭州' }),
    toolResult('命中 1 条'),
    turnEnd(1),
  ];
  for (const e of events) {
    session.append(e);
    host.emit('session/event', session, e);
  }

  await waitAcked(host, 'conv-a01', events.at(-1).seq);

  const all = rows(core, 'SELECT kind,actor,phase,native_type,event_key,text,raw_encoding,auto_eligible,extract_status FROM events WHERE conversation_id=? ORDER BY native_seq', 'conv-a01');
  const byType = new Map(all.map((r) => [r.native_type, r]));

  // A01：四类关键事件都在
  assert.ok(byType.has('user/message'), '真实用户消息已采集');
  assert.ok(byType.has('assistant/message'), '助手消息已采集');
  assert.ok(byType.has('tool/call'), '工具调用已采集');
  assert.ok(byType.has('tool/result'), '工具结果已采集');
  assert.ok(byType.has('turn/end'), '轮次结束已采集');
  assert.equal(byType.get('assistant/message').text, '好的，我记住了。');
  assert.equal(byType.get('tool/call').text.includes('memory.search'), true);

  // E05：只有一个 visible 真人候选
  const visibleHuman = all.filter((r) => r.actor === 'human' && r.phase === 'visible');
  assert.equal(visibleHuman.length, 1);
  assert.equal(visibleHuman[0].text, '我住在杭州');
  assert.equal(visibleHuman[0].auto_eligible, 1);

  // 合成上下文与暂存：归档但不入发言索引
  const synthetic = all.filter((r) => r.actor === 'host_synthetic' && r.native_type === 'user/message');
  assert.equal(synthetic.length, 2);
  for (const s of synthetic) {
    assert.equal(s.phase, 'internal');
    assert.equal(s.text, null);
  }
  const staging = all.filter((r) => r.phase === 'staging');
  assert.equal(staging.length, 1);
  const indexed = rows(core, 'SELECT e.event_key FROM event_fts f JOIN events e ON e.id=f.rowid WHERE e.conversation_id=?', 'conv-a01');
  const indexedKeys = new Set(indexed.map((r) => r.event_key));
  assert.equal(indexedKeys.has(staging[0].event_key), false, '暂存事件不得进入发言索引');
  for (const s of synthetic) assert.equal(indexedKeys.has(s.event_key), false, '合成上下文不得进入发言索引');

  // 原文保真：canonical_json + 非空 raw
  const raw = rows(core, 'SELECT raw_len, raw_sha256, raw_encoding FROM events WHERE conversation_id=? AND native_type=?', 'conv-a01', 'user/message');
  for (const r of raw) {
    assert.equal(r.raw_encoding, 'canonical_json');
    assert.ok(r.raw_len > 0);
    assert.match(r.raw_sha256, /^[0-9a-f]{64}$/);
  }

  // 覆盖范围如实报告
  const status = await host.executeTool('umcm_status', { detail: 'diagnostics' }, { session });
  const cov = status.data.collector.sessions.find((s) => s.conversationId === 'conv-a01').coverage;
  assert.equal(cov.coverage, 'complete_range');
  assert.equal(cov.skipped, 0);
});

test('补采/去重/继承：快照补采、重复快照不重复入库、fork 继承记录不重复自动提取', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const dispose = mount(host, pluginConfig(core));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const seed = [userMessage('我住在杭州', { id: 'm-inherit' })];
  const parent = new FakeSession({ id: 'conv-parent', seed });
  host.emit('session/created', parent);
  await waitAcked(host, 'conv-parent', 0);

  // 同一会话再次发布 created（模拟恢复后重读快照）：不得重复入库
  const before = rows(core, 'SELECT COUNT(*) AS n FROM events WHERE conversation_id=?', 'conv-parent')[0].n;
  host.emit('session/created', parent);
  await new Promise((r) => setTimeout(r, 600));
  const after = rows(core, 'SELECT COUNT(*) AS n FROM events WHERE conversation_id=?', 'conv-parent')[0].n;
  assert.equal(after, before, '重复快照不得产生重复事件');

  // fork 子会话：继承前缀只归档、不重复自动提取
  const child = new FakeSession({
    id: 'conv-child',
    seed: [...seed],
    header: { parentSession: 'conv-parent', seedLength: 1 },
  });
  host.emit('session/created', child);
  await waitAcked(host, 'conv-child', 0);

  const inherited = rows(core, 'SELECT actor,phase,auto_eligible,extract_status,text FROM events WHERE conversation_id=?', 'conv-child');
  assert.equal(inherited.length, 1);
  assert.equal(inherited[0].phase, 'internal', '继承记录不得作为本会话的可见真人候选');
  assert.equal(inherited[0].auto_eligible, 0);
  assert.equal(inherited[0].extract_status, 'none');
});

test('A04：Core 停止时工具快速失败且不阻塞聊天；恢复后按原顺序补采且不重复', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const dispose = mount(host, pluginConfig(core));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-a04' });
  host.emit('session/created', session);
  const first = userMessage('断线前的消息', { id: 'm-1' });
  session.append(first);
  host.emit('session/event', session, first);
  await waitAcked(host, 'conv-a04', 0);

  await core.stop();
  const offline = [turnStart(1), userMessage('断线期间的消息', { id: 'm-2' }), assistantMessage('仍然可以聊天'), turnEnd(1)];
  for (const e of offline) {
    session.append(e);
    host.emit('session/event', session, e);
  }

  const started = Date.now();
  const res = await host.executeTool('context_lookup', { userText: '断线期间的消息' }, { session });
  const elapsed = Date.now() - started;
  assert.equal(res.ok, false);
  assert.equal(res.status, 'core_unavailable');
  assert.equal(elapsed < 5000, true, `工具必须有界失败（实际 ${elapsed}ms）`);
  assert.equal(res.message.includes('不'), true, '不得伪装成没有记忆');

  const queued = await host.executeTool('umcm_status', { detail: 'diagnostics' }, { session });
  const before = queued.data.collector.sessions.find((s) => s.conversationId === 'conv-a04');
  assert.equal(before.queued > 0, true, '断线期间事件必须保留在队列');

  await core.restart();
  await waitAcked(host, 'conv-a04', offline.at(-1).seq, 25_000);

  const all = rows(core, 'SELECT event_key,kind,actor FROM events WHERE conversation_id=? ORDER BY native_seq', 'conv-a04');
  const keys = all.map((r) => r.event_key);
  assert.equal(new Set(keys).size, keys.length, '恢复补采不得产生重复键');
  assert.equal(all.some((r) => r.actor === 'human'), true);
  const cov = (await host.executeTool('umcm_status', { detail: 'diagnostics' }, { session })).data.collector.sessions
    .find((s) => s.conversationId === 'conv-a04').coverage;
  assert.equal(cov.coverage, 'complete_range');
});

test('A06：新会话可通过 context.lookup / memory.search 查到旧会话的事实', async (t) => {
  const scriptFile = join(tempDir('umcm-script-'), 'mock-script.json');
  writeFileSync(scriptFile, JSON.stringify(['rule:{"subjectKey":"city","text":"用户住在杭州"}']), 'utf8');
  const core = await startCore({ modelScript: scriptFile });
  const host = new FakeHost();
  const dispose = mount(host, pluginConfig(core));
  t.after(async () => { dispose(); await core.stop(); });

  resetSeq(0);
  const s1 = new FakeSession({ id: 'conv-old' });
  host.emit('session/created', s1);
  const m = userMessage('我住在杭州', { id: 'm-city' });
  s1.append(m);
  host.emit('session/event', s1, m);
  await waitAcked(host, 'conv-old', 0);

  // 等待运行时调度器自动提取（不调用任何管理接口）
  await waitFor(async () => {
    const r = await core.call(core.secrets.adapterToken, 'POST', '/v1/memory/search', { query: '杭州', limit: 5 });
    return r.status === 200 && r.json.data.items.length > 0 ? true : null;
  }, 30_000, '自动提取产生记忆');

  const s2 = new FakeSession({ id: 'conv-new' });
  host.emit('session/created', s2);
  const start = turnStart(1);
  s2.append(start);
  host.emit('session/event', s2, start);
  const ask = userMessage('我之前说住在哪里？', { id: 'm-ask' });
  s2.append(ask);
  host.emit('session/event', s2, ask);

  const lookup = await host.executeTool('context_lookup', { userText: '我之前说住在哪里？' }, { session: s2 });
  assert.equal(lookup.ok, true, JSON.stringify(lookup));
  assert.equal(JSON.stringify(lookup.data).includes('杭州'), true, 'context.lookup 应带出旧事实');

  const search = await host.executeTool('memory_search', { query: '杭州' }, { session: s2 });
  assert.equal(search.ok, true);
  assert.equal(JSON.stringify(search.data).includes('杭州'), true);
});

test('授权范围与生命周期：写/绑定分授权、turn/end 立即失效、degraded 拒绝、回执含数据、凭据不外泄', async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const dispose = mount(host, pluginConfig(core, {
    writePolicy: 'human_turn',
    historyOriginalPolicy: 'human_turn',
    writeAuthorizationPhrases: ['请帮我记住'],
    projectBindAuthorizationPhrases: ['请把当前会话绑定到项目'],
  }));
  t.after(async () => { dispose(); await core.stop(); });

  const memUpdate = {
    action: 'create', scope: 'global', scopeId: '*', subjectKey: 'city', kind: 'fact', text: '用户住在杭州',
  };
  const memCount = () => rows(core, 'SELECT COUNT(*) AS n FROM memories')[0].n;

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-authz' });
  host.emit('session/created', session);
  const start = turnStart(1);
  session.append(start);
  host.emit('session/event', session, start);

  // 1) 未授权轮次：写操作被适配器拒绝，不触达 Core
  const plain = userMessage('今天天气不错', { id: 'm-plain' });
  session.append(plain);
  host.emit('session/event', session, plain);
  const denied = await host.executeTool('memory_update', memUpdate, { session });
  assert.equal(denied.ok, false);
  assert.equal(denied.status, 'authorization_required');
  assert.equal(memCount(), 0, '未授权写操作不得落库');

  // 2) 写授权短语：可写记忆，但不能授权 project.bind（授权范围按操作区分）
  const writeAuth = userMessage('请帮我记住：我住在杭州', { id: 'm-auth' });
  session.append(writeAuth);
  host.emit('session/event', session, writeAuth);
  await waitAcked(host, 'conv-authz', writeAuth.seq);
  const allowed = await host.executeTool('memory_update', memUpdate, { session });
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(memCount(), 1);

  const adapterSourceId = (await host.executeTool('umcm_status', {}, { session })).data.sourceId;
  const project = await core.call(core.secrets.ownerToken, 'POST', '/v1/projects', {
    operationId: 'owner-create-project', sourceId: adapterSourceId, action: 'create', name: 'UMCM',
  });
  assert.equal(project.status, 200, JSON.stringify(project.json));
  const projectId = project.json.data.projectId;

  const bindByWritePhrase = await host.executeTool('project_bind', { projectId }, { session });
  assert.equal(bindByWritePhrase.ok, false, '通用写短语不得授权绑定');
  assert.equal(bindByWritePhrase.status, 'authorization_required');
  assert.equal(bindByWritePhrase.data.reason, 'no_authorization_phrase');
  assert.equal(rows(core, 'SELECT project_id FROM conversations WHERE native_id=?', 'conv-authz')[0].project_id, null);

  // 3) 绑定专用短语：绑定成功，且只绑定自身当前会话
  const bindAuth = userMessage('请把当前会话绑定到项目 UMCM', { id: 'm-bind' });
  session.append(bindAuth);
  host.emit('session/event', session, bindAuth);
  await waitAcked(host, 'conv-authz', bindAuth.seq);
  const bindAllowed = await host.executeTool('project_bind', { projectId }, { session });
  assert.equal(bindAllowed.ok, true, JSON.stringify(bindAllowed));
  assert.equal(rows(core, 'SELECT project_id FROM conversations WHERE native_id=?', 'conv-authz')[0].project_id, projectId);

  // 4) turn/end 之后授权立即失效（同一轮内、事件尚未提交也必须失效）
  const end = turnEnd(1);
  session.append(end);
  host.emit('session/event', session, end);
  const afterEndBind = await host.executeTool('project_bind', { projectId }, { session });
  assert.equal(afterEndBind.ok, false, 'turn/end 后不得继续绑定');
  assert.equal(afterEndBind.status, 'authorization_required');
  const afterEndWrite = await host.executeTool('memory_update', { ...memUpdate, subjectKey: 'job' }, { session });
  assert.equal(afterEndWrite.ok, false, 'turn/end 后不得继续写入');
  assert.equal(memCount(), 1, 'turn/end 后的写操作不得落库');

  // 5) 新一轮没有授权短语：绑定仍被拒绝
  const nextTurn = turnStart(2);
  session.append(nextTurn);
  host.emit('session/event', session, nextTurn);
  const plain2 = userMessage('顺便聊聊别的', { id: 'm-plain2' });
  session.append(plain2);
  host.emit('session/event', session, plain2);
  await waitAcked(host, 'conv-authz', plain2.seq);
  const bindDenied = await host.executeTool('project_bind', { projectId }, { session });
  assert.equal(bindDenied.ok, false, JSON.stringify(bindDenied));
  assert.equal(bindDenied.status, 'authorization_required');

  // 6) degraded（缺少当前会话身份）：不得绑定、不得写入
  const degradedBind = await host.executeTool('project_bind', { projectId }, {});
  assert.equal(degradedBind.ok, false);
  assert.equal(degradedBind.status, 'degraded_session_identity');
  const degradedWrite = await host.executeTool('memory_update', { ...memUpdate, subjectKey: 'hobby' }, {});
  assert.equal(degradedWrite.ok, false);
  assert.equal(degradedWrite.data.reason, 'degraded_session_identity');
  assert.equal(memCount(), 1, 'degraded 写操作不得落库');

  // 7) 模型可见回执必须包含实际数据
  const projectList = await host.executeTool('project_list', {}, { session });
  const rendered = host.tool('project_list').output.render({}, projectList);
  assert.equal(rendered[0].text.includes('UMCM'), true, 'render 必须包含实际查询结果');

  // 8) 适配器不得创建/改名/归档项目：工具只暴露 projectId
  assert.deepEqual(Object.keys(host.tool('project_bind').parameters.properties), ['projectId']);

  // 9) 任何工具输出都不得包含凭据
  const status = await host.executeTool('umcm_status', {}, { session });
  const dump = JSON.stringify([denied, allowed, bindByWritePhrase, bindAllowed, afterEndBind, afterEndWrite, bindDenied, degradedBind, degradedWrite, projectList, status]);
  assert.equal(dump.includes(core.secrets.adapterToken), false, dump.slice(0, 400));
  assert.equal(dump.includes(core.secrets.ownerToken), false);
  assert.equal(dump.includes('Bearer '), false);
  assert.equal(dump.includes('adapterToken'), false);
  assert.equal(dump.includes('ownerToken'), false);
});
