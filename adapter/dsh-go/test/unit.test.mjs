/**
 * 单元测试：分类映射、边界判定、授权判定、配置校验、状态持久化。
 * 宿主为模拟对象（见 harness.mjs 声明），不代表真实 DSH Go 实测。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { classifyEvent, extractText, turnKeyOf } from '../lib/classify.js';
import { readSessionEvents, resolveBoundary, detectSessionApi } from '../lib/session-source.js';
import { decideWrite, decideHistoryOriginal, resolveCallContext } from '../lib/authz.js';
import { resolveConfig, computeCapabilities, formatVersion, S0_BASELINE, ConfigError } from '../lib/config.js';
import { AdapterState } from '../lib/state.js';
import { AdapterLogger } from '../lib/log.js';
import { buildTools, renderResult } from '../lib/tools.js';
import { FakeSession, ev, userMessage, assistantMessage, toolCall, toolResult, inboxSpliced, turnEnd } from './harness.mjs';

const baseCtx = { currentTurn: 1, inherited: false, config: { collectAssistantChunks: false, collectRequestHeader: false } };

test('E05：真实用户消息判定为 human/visible，合成上下文不得冒充真人', () => {
  const real = classifyEvent(userMessage('我住在杭州'), baseCtx);
  assert.equal(real.kind, 'user_message');
  assert.equal(real.actor, 'human');
  assert.equal(real.phase, 'visible');
  assert.equal(real.humanCandidate, true);
  assert.equal(real.text, '我住在杭州');

  for (const kind of ['agent-instructions', 'runtime-context', 'skill-catalog', 'plugin']) {
    const syn = classifyEvent(userMessage('宿主注入的上下文', { sourceKind: kind }), baseCtx);
    assert.equal(syn.actor, 'host_synthetic', `source.kind=${kind} 必须是宿主合成`);
    assert.equal(syn.humanCandidate, false);
    assert.equal(syn.phase, 'internal');
    assert.equal(syn.text, null, '合成上下文不进发言索引');
  }
});

test('E05：inbox 暂存事件 phase=staging 且不产生真人候选', () => {
  const staged = classifyEvent(inboxSpliced([{ id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '排队中的输入' }] }]), baseCtx);
  assert.equal(staged.phase, 'staging');
  assert.equal(staged.humanCandidate, false);
  assert.equal(staged.text, null);
  const removed = classifyEvent(inboxSpliced([]), baseCtx);
  assert.equal(removed.phase, 'staging');
  assert.equal(removed.kind, 'host_other');
});

test('A01：助手/工具/轮次结束事件映射正确', () => {
  const a = classifyEvent(assistantMessage('好的'), baseCtx);
  assert.equal(a.kind, 'assistant_message');
  assert.equal(a.actor, 'assistant');
  assert.equal(a.phase, 'visible');
  assert.equal(a.text, '好的');

  const call = classifyEvent(toolCall('memory.search', { query: '杭州' }), baseCtx);
  assert.equal(call.kind, 'tool_call');
  assert.equal(call.actor, 'tool');
  assert.match(call.text, /memory\.search/);

  const result = classifyEvent(toolResult('命中 1 条'), baseCtx);
  assert.equal(result.kind, 'tool_result');
  assert.equal(result.actor, 'tool');
  assert.equal(result.text, '命中 1 条');

  const end = classifyEvent(turnEnd(1), baseCtx);
  assert.equal(end.kind, 'turn_end');
  assert.equal(end.phase, 'internal');
  assert.equal(end.text, null);
});

test('继承记录降级为 internal，不再作为真人候选', () => {
  const c = classifyEvent(userMessage('继承来的旧消息'), { ...baseCtx, inherited: true });
  assert.equal(c.phase, 'internal');
  assert.equal(c.humanCandidate, false);
  assert.match(c.note, /inherited/);
});

test('默认不采集 assistant/chunk 与 request/header，可配置开启', () => {
  const chunk = classifyEvent(ev('assistant/chunk', { text: 'tok' }), baseCtx);
  assert.equal(chunk.skipReason, 'assistant_chunk_not_collected');
  const header = classifyEvent(ev('request/header', { system: '长提示词' }), baseCtx);
  assert.equal(header.skipReason, 'request_header_not_collected');
  const on = classifyEvent(ev('assistant/chunk', { text: 'tok' }), { ...baseCtx, config: { collectAssistantChunks: true } });
  assert.equal(on.skipReason, null);
});

test('extractText 只取 text 块并递归 tool-result，跳过 reasoning', () => {
  const text = extractText([
    { type: 'reasoning', text: '思考' },
    { type: 'text', text: '甲' },
    { type: 'tool-result', content: [{ type: 'text', text: '乙' }] },
    { type: 'image', url: 'x' },
  ]);
  assert.equal(text, '甲\n乙');
  assert.equal(turnKeyOf(3), 't3');
  assert.equal(turnKeyOf(null), null);
});

test('边界判定：seedLength / firstLiveSeq / end-seed / unknown', () => {
  const fork = new FakeSession({
    id: 'child',
    seed: [ev('user/message', { id: 'm', source: { kind: 'user' }, content: [] })],
    header: { parentSession: 'parent', seedLength: 1 },
  });
  const b1 = resolveBoundary(fork, readSessionEvents(fork).events);
  assert.equal(b1.inheritedBoundary, 1);
  assert.equal(b1.fork, true);
  assert.equal(b1.seedSource, 'firstLiveSeq');

  const resumed = { id: 'r', header: {}, events: [{ seq: 0, time: 1, type: 'session/end-seed', data: { version: 1 } }] };
  const b2 = resolveBoundary(resumed, readSessionEvents(resumed).events);
  assert.equal(b2.inheritedBoundary, null);
  assert.equal(b2.seedBoundary, 1);
  assert.equal(b2.seedSource, 'end-seed-marker');

  const bare = { id: 'x', events: [] };
  const b3 = resolveBoundary(bare, []);
  assert.equal(b3.seedBoundary, null);
  assert.equal(b3.seedSource, 'unknown');
  assert.equal(b3.fork, false);

  assert.equal(readSessionEvents(bare).via, 'events');
  assert.equal(detectSessionApi(fork).snapshotEvents, true);
});

test('配置：只允许本机 Core；写策略默认关闭；无授权短语时 human_turn 退化为 deny', () => {
  const cfg = resolveConfig({}, {});
  assert.equal(cfg.writePolicy, 'deny');
  assert.equal(cfg.historyOriginalPolicy, 'deny');
  assert.throws(() => resolveConfig({ coreUrl: 'https://example.com' }, {}), ConfigError);
  assert.throws(() => resolveConfig({ coreUrl: 'http://10.0.0.5:8766' }, {}), ConfigError);
  const degraded = resolveConfig({ writePolicy: 'human_turn', writeAuthorizationPhrases: [] }, {});
  assert.equal(degraded.writePolicy, 'deny');
  const enabled = resolveConfig({ writePolicy: 'human_turn', writeAuthorizationPhrases: ['请帮我记住'] }, {});
  assert.equal(enabled.writePolicy, 'human_turn');
  assert.throws(() => resolveConfig({ maxBatchEvents: 65 }, {}), ConfigError);
  assert.throws(() => resolveConfig({ unknownKey: 1 }, {}), ConfigError);
});

test('能力握手：版本与 S0 基线一致才 verified，否则一律降级', () => {
  const facts = { api: { ctxOn: true }, cordisPackage: null };
  const ok = computeCapabilities(
    { hostVersions: { dshGo: S0_BASELINE.dshGo, dsh: S0_BASELINE.dsh, cordis: S0_BASELINE.cordis } },
    facts,
    { snapshotEvents: true },
  );
  assert.equal(ok.baselineMatch, true);
  assert.equal(ok.capabilities.liveEvents, 'verified');
  assert.equal(ok.capabilities.backfill, 'verified');
  assert.equal(ok.capabilities.dynamicInject, 'unsupported');

  const unknown = computeCapabilities({ hostVersions: {} }, facts, { snapshotEvents: true });
  assert.equal(unknown.baselineMatch, false);
  assert.equal(unknown.capabilities.liveEvents, 'unverified');
  assert.equal(unknown.capabilities.dynamicInject, 'unverified');

  const noBackfill = computeCapabilities(
    { hostVersions: { dshGo: S0_BASELINE.dshGo, dsh: S0_BASELINE.dsh, cordis: S0_BASELINE.cordis } },
    facts,
    { snapshotEvents: false, events: false },
  );
  assert.equal(noBackfill.capabilities.backfill, 'unsupported');
  assert.equal(formatVersion(ok.versions), 'dsh-go=1.7.0;dsh=0.2.2-rc.1;cordis=4.1.0');
});

test('授权：默认 deny；模型参数不能升级；human_turn 需要当轮真人消息 + 授权短语', () => {
  const deny = {
    writePolicy: 'deny',
    historyOriginalPolicy: 'deny',
    writeAuthorizationPhrases: [],
    projectBindAuthorizationPhrases: [],
  };
  assert.equal(decideWrite({ config: deny, turnHuman: { live: true, text: '请帮我记住' } }).authorized, false);
  assert.equal(decideHistoryOriginal({ config: deny, turnHuman: { live: true, text: 'x' } }).explicit, false);

  const allow = {
    writePolicy: 'human_turn',
    historyOriginalPolicy: 'human_turn',
    writeAuthorizationPhrases: ['请帮我记住'],
    projectBindAuthorizationPhrases: [],
  };
  assert.equal(decideWrite({ config: allow, turnHuman: null }).authorized, false);
  assert.equal(decideWrite({ config: allow, turnHuman: { live: false, text: '请帮我记住' } }).authorized, false);
  assert.equal(decideWrite({ config: allow, turnHuman: { live: true, text: '随便聊聊' } }).authorized, false);
  assert.equal(decideWrite({ config: allow, turnHuman: { live: true, text: '请帮我记住：门禁密码在保险柜' } }).authorized, true);
});

test('授权范围：project.bind 必须有针对该操作的授权短语，通用写短语不能授权绑定', () => {
  const cfg = {
    writePolicy: 'human_turn',
    historyOriginalPolicy: 'deny',
    writeAuthorizationPhrases: ['请帮我记住'],
    projectBindAuthorizationPhrases: ['请把当前会话绑定到项目'],
  };
  const writeTurn = { live: true, text: '请帮我记住：我住在杭州' };
  const bindTurn = { live: true, text: '请把当前会话绑定到项目 UMCM' };

  // 通用写短语：可写记忆，不可绑定
  assert.equal(decideWrite({ config: cfg, turnHuman: writeTurn, operation: 'memory' }).authorized, true);
  const cross = decideWrite({ config: cfg, turnHuman: writeTurn, operation: 'project_bind' });
  assert.equal(cross.authorized, false);
  assert.equal(cross.reason, 'no_authorization_phrase');

  // 绑定专用短语：可绑定，不可写记忆
  assert.equal(decideWrite({ config: cfg, turnHuman: bindTurn, operation: 'project_bind' }).authorized, true);
  assert.equal(decideWrite({ config: cfg, turnHuman: bindTurn, operation: 'memory' }).authorized, false);

  // 未配置绑定短语：一律拒绝
  const noBind = { ...cfg, projectBindAuthorizationPhrases: [] };
  assert.equal(decideWrite({ config: noBind, turnHuman: bindTurn, operation: 'project_bind' }).reason, 'bind_policy_deny');
});

test('授权生命周期：turn/end 之后与 degraded 会话身份一律不得授权', () => {
  const cfg = {
    writePolicy: 'human_turn',
    historyOriginalPolicy: 'human_turn',
    writeAuthorizationPhrases: ['请帮我记住'],
    projectBindAuthorizationPhrases: ['请把当前会话绑定到项目'],
  };
  const live = { live: true, text: '请帮我记住：我住在杭州' };

  // turn/end 之后（采集器会清空；即使残留也必须拒绝）
  assert.equal(decideWrite({ config: cfg, turnHuman: { ...live, ended: true } }).reason, 'turn_ended');
  assert.equal(decideHistoryOriginal({ config: cfg, turnHuman: { ...live, ended: true } }).explicit, false);

  // degraded：缺少当前会话身份，不得授权写操作或显式原件读取
  assert.equal(decideWrite({ config: cfg, turnHuman: live, degraded: true }).reason, 'degraded_session_identity');
  assert.equal(
    decideWrite({ config: cfg, turnHuman: live, operation: 'project_bind', degraded: true }).reason,
    'degraded_session_identity',
  );
  assert.equal(decideHistoryOriginal({ config: cfg, turnHuman: live, degraded: true }).explicit, false);
  assert.equal(decideHistoryOriginal({ config: cfg, turnHuman: live, degraded: true }).reason, 'degraded_session_identity');
});

test('调用上下文：优先 agent.session，退化时如实标记', () => {
  const session = new FakeSession({ id: 'sess-1' });
  const collector = { sessions: new Map([['sess-1', { id: 'sess-1', disposed: false }]]), currentTurnKey: () => 't2' };
  const ctx = resolveCallContext({ agent: { id: 'sess-1', session } }, collector);
  assert.equal(ctx.conversationId, 'sess-1');
  assert.equal(ctx.turnKey, 't2');
  assert.equal(ctx.degraded, false);

  const degraded = resolveCallContext({}, collector);
  assert.equal(degraded.conversationId, 'sess-1');
  assert.equal(degraded.degraded, true);

  const none = resolveCallContext({}, { sessions: new Map(), currentTurnKey: () => null });
  assert.equal(none.conversationId, null);
  assert.equal(none.degraded, true);
});

test('状态：ACK 进度、覆盖范围、指纹去重与 sourceId 持久化', () => {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-state-'));
  const logger = new AdapterLogger({ level: 'silent' });
  const s1 = new AdapterState({ dir, logger });
  const sourceId = s1.sourceId;
  assert.match(sourceId, /^dsh-go-/);

  s1.observeSeq('c1', 0, 1);
  s1.observeSeq('c1', 1, 2);
  s1.applyReceipt('c1', [{ seq: 0, status: 'new' }], { checkpoint: 's0', checkpointStatus: 'advanced' });
  assert.equal(s1.isAcked('c1', 0), true);
  assert.equal(s1.isAcked('c1', 1), false);
  assert.equal(s1.computeCoverage('c1'), 'unknown', '未完成补采前不得报完整');

  s1.setBackfill('c1', { done: true, boundary: null, boundarySource: 'firstLiveSeq' });
  s1.applyReceipt('c1', [{ seq: 1, status: 'new', eventId: 7, eventKey: 's1', human: true }], {});
  assert.equal(s1.computeCoverage('c1'), 'complete_range');
  assert.deepEqual(s1.latestHumanEventId('c1'), { eventKey: 's1', eventId: 7 });

  const fp = AdapterState.humanFingerprint({ messageId: 'm1', occurredAtMs: 5, text: '你好' });
  s1.recordFingerprint(fp, 'c1', 1);
  assert.equal(s1.lookupFingerprint(fp).conversationId, 'c1');
  assert.equal(s1.save(), true);

  const s2 = new AdapterState({ dir, logger });
  assert.equal(s2.sourceId, sourceId, 'sourceId 必须跨重启稳定');
  assert.equal(s2.isAcked('c1', 1), true);
  assert.equal(s2.lookupFingerprint(fp).conversationId, 'c1');
  assert.equal(s2.conversation('c1').coreCheckpoint, 's0');

  s2.markSkipped('c1', 2, 'queue_overflow');
  assert.equal(s2.computeCoverage('c1'), 'partial', '有跳过即降级为 partial');
});

test('状态文件不写原文与凭据', () => {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-state-'));
  const s = new AdapterState({ dir, logger: new AdapterLogger({ level: 'silent' }) });
  s.recordFingerprint(AdapterState.humanFingerprint({ messageId: 'm', occurredAtMs: 1, text: '机密原文' }), 'c', 1);
  s.save();
  const raw = readFileSync(join(dir, 'state.json'), 'utf8');
  assert.equal(raw.includes('机密原文'), false);
  assert.equal(raw.includes('token'), false);
});

test('render：模型可见回执必须包含实际数据，并遵守上下文预算', () => {
  const envelope = {
    ok: true,
    status: 'ok',
    message: '',
    data: { items: [{ id: 'p1', name: 'UMCM', status: 'active' }] },
  };

  // 直接渲染：数据必须出现在文本里
  const rendered = renderResult({}, envelope, 4000);
  assert.equal(rendered.length, 1);
  assert.equal(rendered[0].type, 'text');
  assert.equal(rendered[0].text.includes('UMCM'), true, '回执必须包含实际查询结果');
  assert.equal(rendered[0].text.includes('p1'), true);

  // 空数据：只有状态行
  assert.equal(renderResult({}, { ok: false, status: 'authorization_required', message: '需要授权', data: {} }, 4000)[0].text,
    'authorization_required: 需要授权');

  // 超出预算：截断并明确标注
  const big = { ok: true, status: 'ok', message: '', data: { blob: 'x'.repeat(5000) } };
  const truncated = renderResult({}, big, 400)[0].text;
  assert.equal(truncated.includes('已截断'), true);
  assert.equal(truncated.length <= 400, true, `渲染结果不得超过预算（实际 ${truncated.length}）`);

  // 通过 buildTools 绑定配置预算
  const tools = buildTools({
    config: resolveConfig({ toolRenderMaxChars: 300 }, {}),
    client: { call: async () => ({}), status: () => ({}), health: async () => null, connection: {} },
    state: { sourceId: 's', latestHumanEventId: () => null },
    collector: { turnHuman: () => null, currentTurnKey: () => null, sessions: new Map(), status: () => ({}) },
    logger: new AdapterLogger({ level: 'silent' }),
    evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {} },
  });
  const projectList = tools.find((t) => t.name === 'project_list');
  const viaTool = projectList.output.render({}, big)[0].text;
  assert.equal(viaTool.includes('已截断'), true);
  assert.equal(viaTool.length <= 300, true);
});
