/**
 * RB2-02/03/04 定向测试：foreground 前台维护接入、umcm_status 向后兼容、
 * Skill/reference 单一口径。
 *
 * 声明：本文件用模拟 Core（client.call 契约 mock，队列/结清语义按 Core
 * observationMaintenanceForegroundItems + submit(reverify) 合同模拟）驱动
 * 真实 buildTools；不是真实 Core HTTP、不是真实宿主 schema 读回。
 * 真实 Core 链路由既有集成测试覆盖，Go standard 预设 agent-visible schema
 * 待实机验证。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

const EXEC = { callId: 'rb2', agent: { session: { id: 'c1' } } };
const HERE = dirname(fileURLToPath(import.meta.url));

function fgItem(n, extra = {}) {
  return {
    queueId: `q${n}`, kind: 'reverify', state: 'awaiting_foreground',
    scope: 'global', scopeId: '*', identityId: `id${n}`,
    topicKey: `topic${n}`, facetKey: `facet${n}`,
    identityState: 'pending_verification', stateReason: 'source_changed',
    currentMemoryId: `m${n}`, currentRevision: 2, targetGeneration: 3,
    attempts: 0, updatedMs: 1000 + n, nextStep: 'reverify_with_current_sources',
    ...extra,
  };
}

function harness({
  cfg = {}, queue = [], caps = null, coreStatus = null, sessions = 0,
  oldCoreForeground = false, foregroundAvailable = true,
} = {}) {
  const calls = [];
  const state = { queue: [...queue] };
  const sessionMap = new Map();
  for (let i = 0; i < sessions; i += 1) sessionMap.set(`conv-${i}`, { id: `conv-${i}`, disposed: false });
  const deps = {
    config: resolveConfig({
      collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: true, ...cfg,
    }),
    client: {
      call: async (method, path, opts = {}) => {
        const data = await (async () => {
        calls.push({ method, path, body: opts.body });
        if (path === '/v1/memory/capabilities') {
          if (caps instanceof Error) throw caps;
          return caps ?? {
            protocolVersion: 1, enabled: true, scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready',
            scopes: ['global', 'project', 'conversation'],
            operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
            maxOperations: 20,
            observation: {
              protocolVersion: 2, enabled: true, recallEnabled: false,
              operations: ['candidates', 'submit', 'maintenance', 'detail'],
              maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'],
            },
          };
        }
        if (path === '/v1/status') {
          if (coreStatus instanceof Error) throw coreStatus;
          // 真实 Core buildStatus 形状：extract.*/storage.*
          return coreStatus ?? {
            instance: { version: 'x' }, storage: { schemaVersion: 'schema008' },
            extract: { workerState: 'paused_no_model', queue: { pending: 3, done: 9 } },
            unresolvedConflicts: 1,
          };
        }
        if (path === '/v1/memory/observation/maintenance') {
          const { mode, limit = 20, offset = 0, scope, scopeId } = opts.body ?? {};
          if (mode === 'foreground') {
            if (oldCoreForeground) {
              throw Object.assign(new Error('未知 maintenance mode foreground'), { code: 'INVALID_INPUT', status: 400 });
            }
            if (!foregroundAvailable) return { available: false, items: [], total: 0 };
            const filtered = state.queue.filter((i) => (scope === undefined || i.scope === scope)
              && (scopeId === undefined || i.scopeId === scopeId));
            const items = filtered.slice(offset, offset + limit);
            return {
              available: true, items, total: filtered.length, offset,
              returned: items.length, hasMore: offset + items.length < filtered.length,
              nextOffset: offset + items.length < filtered.length ? offset + items.length : null,
              modelCalls: 0,
            };
          }
          if (mode === 'status') return { available: true, queue: { awaiting_foreground: state.queue.length }, modelCalls: 0 };
          return { available: true, mode: mode ?? 'status', modelCalls: 0 };
        }
        if (path === '/v1/memory/observation/detail') {
          const item = state.queue.find((i) => i.identityId === opts.body.identityId);
          return {
            viewStatus: 'current', viewId: 'detail-view-1', identityId: opts.body.identityId,
            state: item?.identityState ?? 'active', scope: item?.scope ?? 'global',
            scopeId: item?.scopeId ?? '*', currentMemoryId: item?.currentMemoryId ?? null,
            currentRevision: item?.currentRevision ?? null,
          };
        }
        if (path === '/v1/memory/observation/submit') {
          // 模拟 Core submit(reverify) + settleQueueForIdentity：代次匹配才结清。
          const item = state.queue.find((i) => i.topicKey === opts.body.topicKey
            && i.facetKey === opts.body.facetKey);
          if (opts.body.reverify === true && item && opts.body.expectedGeneration === item.targetGeneration) {
            state.queue = state.queue.filter((i) => i !== item);
            return { committed: true, identityId: item.identityId, state: 'active', settledQueueId: item.queueId };
          }
          return { committed: false, state: 'pending_verification', reason: 'generation_mismatch_or_no_item' };
        }
        return {};
        })();
        return opts.withMeta === true ? { data, meta: { instanceId: 'inst-1', callerGate: 'related-maintenance-v1', linkedGate: 'linked-current-v1', scopedGovernance: 'scoped-governance-v1' } } : data;
      },
      health: async () => ({ ready: true, apiVersion: 1, instanceId: 'inst-1' }),
      status: () => ({
        state: 'connected', configured: true, coreUrl: 'http://127.0.0.1:8766',
        lastOkAtMs: 1, lastErrorAtMs: null, lastErrorCode: null, consecutiveFailures: 0,
        nextRetryAtMs: null, apiVersion: 1, instanceId: 'inst-1', ready: true,
      }),
    },
    collector: {
      sessions: sessionMap,
      status: () => ({
        stats: { eventsSeen: 9999 }, registered: true, sessionApi: {},
        sessions: [...sessionMap.keys()].map((id) => ({
          conversationId: id, queued: 2, pending: 1, inflight: 0, retryWait: 1,
          deferred: 0, maxAttempts: 1, currentTurn: 3, disposed: false,
          boundary: 'complete', coverage: { coverage: 'complete_range' },
        })),
        reclaimedSessions: [],
      }),
      flush: async () => {}, recheckIdentity: async () => {},
      currentTurnKey: () => 'turn-1', turnHuman: () => null,
    },
    state: {
      sourceId: 'src-rb2', registered: true, coreIdentity: { restoreEpoch: 'epoch-1' },
      summary: () => ({ sourceId: 'src-rb2', conversations: sessions, registered: true }),
      latestHumanEventId: () => null, syncStateValid: () => true,
    },
    logger: { info() {}, warn() {}, error() {} },
    evidence: null,
    runtime: {
      capabilities: { recall: true }, versions: { dshGo: '2.1.0' },
      facts: { node: 'v24' }, observations: { compact: { seen: 1 } },
    },
  };
  return { calls, state, deps, tools: buildTools(deps) };
}

const obsTool = (tools) => tools.find((t) => t.name === 'memory_observation');
const statusTool = (tools) => tools.find((t) => t.name === 'umcm_status');

test('RB2-02 schema：mode enum 含 foreground 且说明可见按需语义', () => {
  const { tools } = harness();
  const obs = obsTool(tools);
  assert.deepEqual(obs.parameters.properties.mode.enum,
    ['status', 'run', 'rescan', 'diagnostics', 'foreground']);
  assert.ok(obs.description.includes('foreground'));
  assert.ok(obs.description.includes('不每轮巡检'));
  assert.ok(obs.description.includes('targetGeneration'));
  assert.ok(obs.parameters.properties.mode.description.includes('foreground'));
});

test('RB2-02 foreground 完整链（模拟 Core）：列事项→detail→submit(reverify)→队列结清', async () => {
  const { tools, state } = harness({ queue: [fgItem(1)] });
  const obs = obsTool(tools);
  const list = await obs.execute({ action: 'maintenance', mode: 'foreground' }, EXEC);
  assert.equal(list.ok, true);
  const r = list.data.result;
  assert.equal(r.mode, 'foreground');
  // HF14-05：mock 旧 Core 未声明全序快照，明确 unbound_legacy。
  assert.equal(r.viewStatus, 'unbound_legacy');
  assert.match(r.viewId, /^fg1\.1\.[0-9a-f]{16}$/);
  assert.equal(r.total, 1);
  assert.equal(r.items[0].identityId, 'id1');
  assert.equal(r.items[0].targetGeneration, 3);
  assert.equal(r.items[0].nextStep, 'reverify_with_current_sources');
  assert.ok(r.guidance.includes('targetGeneration'));
  assert.equal(state.queue.length, 1, '查询不结清队列');

  const detail = await obs.execute({ action: 'detail', identityId: r.items[0].identityId }, EXEC);
  assert.equal(detail.data.result.currentRevision, 2);

  const submit = await obs.execute({
    action: 'submit', scope: 'global', scopeId: '*', topicKey: 'topic1', facetKey: 'facet1',
    text: '归纳正文', reverify: true, expectedGeneration: r.items[0].targetGeneration,
    sources: [{ memoryId: 'm1', revision: 2, role: 'support' }, { memoryId: 'm2', revision: 1, role: 'support' }],
    evidenceRefs: [{ eventId: 1, role: 'support', quote: 'q1' }, { eventId: 2, role: 'support', quote: 'q2' }],
  }, EXEC);
  assert.equal(submit.data.result.committed, true);
  assert.equal(state.queue.length, 0, '合法复验后队列结清（模拟 settle）');
  const after = await obs.execute({ action: 'maintenance', mode: 'foreground' }, EXEC);
  assert.equal(after.data.result.total, 0);
  assert.deepEqual(after.data.result.items, []);
});

test('RB2-02 空队列 / available=false 不伪造 / scope 过滤', async () => {
  const empty = harness({ queue: [] });
  const out = await obsTool(empty.tools).execute({ action: 'maintenance', mode: 'foreground' }, EXEC);
  assert.equal(out.ok, true);
  assert.equal(out.data.result.available, true);
  assert.equal(out.data.result.total, 0);
  assert.equal(out.data.result.hasMore, false);
  assert.equal(out.data.result.nextOffset, null);

  const unavail = harness({ foregroundAvailable: false });
  const out2 = await obsTool(unavail.tools).execute({ action: 'maintenance', mode: 'foreground' }, EXEC);
  assert.equal(out2.data.result.available, false, '不可用不得伪造成空队列成功');
  assert.equal(out2.data.result.viewStatus, 'unavailable');
  assert.equal(out2.data.result.viewId, null);

  const scoped = harness({
    queue: [fgItem(1), fgItem(2, { scope: 'project', scopeId: 'p1' })],
  });
  const out3 = await obsTool(scoped.tools).execute(
    { action: 'maintenance', mode: 'foreground', scope: 'project', scopeId: 'p1' }, EXEC);
  assert.equal(out3.data.result.total, 1);
  assert.equal(out3.data.result.items[0].identityId, 'id2');
});

test('RB2-02 分页稳定视图：续页携 viewId、队列变化 stale 重读、无 viewId 续页拒绝', async () => {
  const queue = [fgItem(1), fgItem(2), fgItem(3)];
  const { tools, state } = harness({ queue });
  const obs = obsTool(tools);
  const page1 = await obs.execute({ action: 'maintenance', mode: 'foreground', limit: 2, offset: 0 }, EXEC);
  assert.equal(page1.data.result.items.length, 2);
  assert.equal(page1.data.result.hasMore, true);
  assert.equal(page1.data.result.nextOffset, 2);
  const viewId = page1.data.result.viewId;

  const page2 = await obs.execute(
    { action: 'maintenance', mode: 'foreground', limit: 2, offset: 2, viewId }, EXEC);
  // HF14-05：本 mock 未声明 foregroundSnapshotV1（旧 Core），首页核对
  // 只是弱保护，明确 unbound_legacy 不再冒充 current 全序快照。
  assert.equal(page2.data.result.viewStatus, 'unbound_legacy');
  assert.equal(page2.data.result.items.length, 1);
  assert.equal(page2.data.result.items[0].identityId, 'id3');
  assert.equal(page2.data.result.viewId, viewId);

  const noView = await obs.execute({ action: 'maintenance', mode: 'foreground', limit: 2, offset: 2 }, EXEC);
  assert.equal(noView.ok, false);
  assert.equal(noView.status, 'invalid_input');
  const badView = await obs.execute(
    { action: 'maintenance', mode: 'foreground', limit: 2, offset: 2, viewId: 'bogus' }, EXEC);
  assert.equal(badView.status, 'invalid_input');

  // 队列变化（首项结清）后旧视图过期：明确 stale/restart，不返回错位页。
  state.queue = state.queue.slice(1);
  const stale = await obs.execute(
    { action: 'maintenance', mode: 'foreground', limit: 2, offset: 2, viewId }, EXEC);
  assert.equal(stale.ok, true);
  assert.equal(stale.data.result.viewStatus, 'stale');
  assert.equal(stale.data.result.restart, true);
  assert.deepEqual(stale.data.result.items, []);
  assert.equal(stale.data.result.nextOffset, 0);
  assert.ok(stale.data.result.guidance.includes('从 offset=0'));
});

test('RB2-02 参数校验：mode/scope/scopeId/foreground 字段白名单，非法不调用 Core', async () => {
  const { tools, calls } = harness({ queue: [fgItem(1)] });
  const obs = obsTool(tools);
  const cases = [
    { action: 'maintenance', mode: 'bogus' },
    { action: 'candidates', mode: 'foreground' },
    { action: 'maintenance', mode: 'foreground', scope: 'bogus', scopeId: 'x' },
    { action: 'maintenance', mode: 'foreground', scope: 'global' },
    { action: 'maintenance', mode: 'foreground', scopeId: '*' },
    { action: 'maintenance', mode: 'foreground', scope: 'global', scopeId: 'not-star' },
    { action: 'maintenance', mode: 'foreground', scope: 'project', scopeId: '*' },
    { action: 'maintenance', mode: 'foreground', text: 'x' },
    { action: 'maintenance', mode: 'foreground', identityId: 'id1' },
    { action: 'maintenance', mode: 'foreground', limit: 0 },
    { action: 'maintenance', mode: 'foreground', offset: -1 },
  ];
  for (const args of cases) {
    const out = await obs.execute(args, EXEC);
    assert.equal(out.ok, false, JSON.stringify(args));
    assert.equal(out.status, 'invalid_input', JSON.stringify(args));
  }
  assert.equal(calls.length, 0, '非法参数不得调用 Core（含协商）');
});

test('RB2-02 旧 Core / Observation 关闭：准确状态不伪造空队列，既有模式不变', async () => {
  // 声明式不支持
  const declared = harness({
    caps: {
      protocolVersion: 1, enabled: true, scopes: ['global'], operations: ['create'], maxOperations: 20,
      observation: {
        protocolVersion: 2, enabled: true, recallEnabled: false,
        operations: ['candidates', 'submit', 'maintenance', 'detail'],
        maintenanceModes: ['status', 'run', 'rescan', 'diagnostics'],
      },
    },
  });
  const out1 = await obsTool(declared.tools).execute({ action: 'maintenance', mode: 'foreground' }, EXEC);
  assert.equal(out1.ok, false);
  assert.equal(out1.status, 'observation_unavailable');
  assert.equal(out1.data.reason, 'core_foreground_unsupported');
  assert.equal(out1.data.error.terminal, true);
  assert.ok(!JSON.stringify(out1.data).includes('"items":[]'), '不伪造空队列');

  // 未声明的旧 Core：不识 mode 以 INVALID_INPUT 拒绝 -> 翻译为不支持
  const legacy = harness({
    oldCoreForeground: true,
    caps: {
      protocolVersion: 1, enabled: true, scopes: ['global'], operations: ['create'], maxOperations: 20,
      observation: {
        protocolVersion: 2, enabled: true, recallEnabled: false,
        operations: ['candidates', 'submit', 'maintenance', 'detail'],
      },
    },
  });
  const out2 = await obsTool(legacy.tools).execute({ action: 'maintenance', mode: 'foreground' }, EXEC);
  assert.equal(out2.status, 'observation_unavailable');
  // HF15-01 旧 Core 无 scope foreground 不发送，治理视图 unavailable
  // （不再由旧 Core 裁决/翻译 mode 错误）。
  assert.equal(out2.data.reason, 'scoped_governance_not_ready');
  const st = await obsTool(legacy.tools).execute({ action: 'maintenance', mode: 'status' }, EXEC);
  assert.equal(st.ok, false);
  assert.equal(st.data.reason, 'scoped_governance_not_ready');

  // Core Observation 关闭
  const coreOff = harness({
    caps: {
      protocolVersion: 1, enabled: true, scopes: ['global'], operations: ['create'], maxOperations: 20,
      observation: { protocolVersion: 2, enabled: false, recallEnabled: false, operations: ['maintenance'] },
    },
  });
  const out3 = await obsTool(coreOff.tools).execute({ action: 'maintenance', mode: 'foreground' }, EXEC);
  assert.equal(out3.data.reason, 'core_observation_disabled');

  // 本地关闭（宿主缓存旧定义）
  const { deps } = harness();
  const deps2 = { ...deps, config: { ...deps.config } };
  const obs2 = obsTool(buildTools(deps2));
  deps2.config.observationEnabled = false;
  const out4 = await obs2.execute({ action: 'maintenance', mode: 'foreground' }, EXEC);
  assert.equal(out4.data.reason, 'local_disabled');
});

test('RB2-02 foreground 渲染：多事项 4000 内完整可解析、游标一致', async () => {
  const queue = Array.from({ length: 50 }, (_, i) => fgItem(i + 1, {
    topicKey: `topic-${'x'.repeat(120)}-${i}`, facetKey: `facet-${'y'.repeat(80)}-${i}`,
  }));
  const { tools } = harness({ queue });
  const obs = obsTool(tools);
  const out = await obs.execute({ action: 'maintenance', mode: 'foreground', limit: 50 }, EXEC);
  const rendered = obs.output.render({ action: 'maintenance', mode: 'foreground', limit: 50 }, out)[0].text;
  assert.ok(rendered.length <= 4000, `渲染 ${rendered.length}`);
  const parsed = JSON.parse(rendered.slice(rendered.indexOf('\n') + 1));
  assert.equal(parsed.result.total, 50);
  assert.ok(parsed.result.items.length >= 1);
  assert.equal(parsed.result.returned, parsed.result.items.length);
  if (parsed.result.hasMore) assert.equal(parsed.result.nextOffset, parsed.result.items.length);
  assert.match(parsed.result.viewId, /^fg1\.50\.[0-9a-f]{16}$/);
});

test('RB2-03 无参恢复旧完整形状（Rework1 前合同）且不做额外协商', async () => {
  const { tools, calls } = harness({ sessions: 3 });
  const out = await statusTool(tools).execute({}, EXEC);
  assert.equal(out.ok, true);
  const d = out.data;
  // 旧字段逐项语义：connection 全量 / health / sourceId / registered /
  // capabilities=runtime 能力登记 / versions / hostFacts / collector 逐会话 /
  // memorySkill / observations / state；仅兼容扩展 detailHint。
  assert.deepEqual(Object.keys(d).sort(), [
    'capabilities', 'collector', 'connection', 'detailHint', 'health', 'hostFacts',
    'memorySkill', 'observations', 'registered', 'sourceId', 'state', 'versions',
  ]);
  assert.equal(d.connection.state, 'connected');
  assert.equal(d.connection.coreUrl, 'http://127.0.0.1:8766');
  assert.equal(d.connection.instanceId, 'inst-1');
  assert.deepEqual(d.health, { ready: true, apiVersion: 1, instanceId: 'inst-1' });
  assert.equal(d.sourceId, 'src-rb2');
  assert.equal(d.registered, true);
  assert.deepEqual(d.capabilities, { recall: true });
  assert.deepEqual(d.versions, { dshGo: '2.1.0' });
  assert.deepEqual(d.hostFacts, { node: 'v24' });
  assert.equal(d.collector.sessions.length, 3);
  assert.equal(d.collector.sessions[0].conversationId, 'conv-0');
  assert.deepEqual(d.memorySkill, {
    enabled: true, guidanceMode: 'skill_short_guidance', nativeSkillLoadState: 'unknown_unverified',
  });
  assert.deepEqual(d.observations, { compact: { seen: 1 } });
  assert.equal(d.state.sourceId, 'src-rb2');
  assert.ok(d.detailHint.includes("detail='summary'"));
  assert.equal(calls.length, 0, '旧无参路径只查 health，不调用 capabilities/status');
  // undefined 参数同无参
  const out2 = await statusTool(tools).execute(undefined, EXEC);
  assert.equal(out2.data.sourceId, 'src-rb2');
  assert.ok('hostFacts' in out2.data);
});

test('RB2-03 summary：精简有界、实际值（真实 Core 形状）、未知 unknown、4000 完整', async () => {
  const { tools } = harness({ sessions: 60 });
  const tool = statusTool(tools);
  const out = await tool.execute({ detail: 'summary' }, EXEC);
  const d = out.data;
  assert.equal(d.view, 'summary');
  assert.equal(d.capabilities.collaborative.effective, true);
  assert.equal(d.capabilities.observation.effective, true);
  assert.equal(d.capabilities.observation.foregroundMaintenance, true);
  assert.deepEqual(d.capabilities.observation.maintenanceModes,
    ['status', 'run', 'rescan', 'diagnostics', 'foreground']);
  assert.equal(d.capabilities.extraction.workerState, 'paused_no_model');
  assert.deepEqual(d.capabilities.extraction.extractQueue, { pending: 3, done: 9 });
  assert.equal(d.capabilities.extraction.unresolvedConflicts, 1);
  assert.equal(d.protocol.schemaVersion, 'schema008');
  assert.equal(d.permissions.writePolicy, 'deny');
  assert.equal(d.permissions.explicitControlWrite, 'denied');
  assert.equal(d.registered, true);
  assert.equal(d.ingestion.queuedEvents, 120);
  assert.equal(d.collector.sessions, 60);
  assert.ok(!('hostFacts' in d) && !('observations' in d), 'summary 不含诊断明细');
  const rendered = tool.output.render({ detail: 'summary' }, out)[0].text;
  assert.ok(rendered.length <= 4000, `渲染 ${rendered.length}`);
  const parsed = JSON.parse(rendered.slice(rendered.indexOf('\n') + 1));
  assert.equal(parsed.capabilities.extraction.workerState, 'paused_no_model');
  assert.equal(parsed.permissions.writePolicy, 'deny');
  assert.equal(parsed.ingestion.queuedEvents, 120);

  // 协商失败：实际未知记 unknown，不以静态配置冒充
  const failing = harness({ caps: new Error('down'), coreStatus: new Error('down'), sessions: 2 });
  const out2 = await statusTool(failing.tools).execute({ detail: 'summary' }, EXEC);
  assert.equal(out2.data.capabilities.collaborative.coreEnabled, 'unknown');
  assert.equal(out2.data.capabilities.observation.foregroundMaintenance, 'unknown');
  assert.equal(out2.data.capabilities.extraction.workerState, 'unknown');
  assert.equal(out2.data.protocol.schemaVersion, null);

  // 旧 Core 未声明 maintenanceModes：foreground 支持记 unknown 不冒充
  const legacy = harness({
    caps: {
      protocolVersion: 1, enabled: true, scopes: ['global'], operations: ['create'], maxOperations: 20,
      observation: {
        protocolVersion: 2, enabled: true, recallEnabled: false,
        operations: ['candidates', 'submit', 'maintenance', 'detail'],
      },
    },
  });
  const out3 = await statusTool(legacy.tools).execute({ detail: 'summary' }, EXEC);
  assert.equal(out3.data.capabilities.observation.maintenanceModes, null);
  assert.equal(out3.data.capabilities.observation.foregroundMaintenance, 'unknown');
});

test('RB2-03 diagnostics 完整超集 + 未知参数/非法 detail 明确拒绝', async () => {
  const { tools } = harness({ sessions: 3 });
  const tool = statusTool(tools);
  const diag = await tool.execute({ detail: 'diagnostics' }, EXEC);
  const d = diag.data;
  assert.equal(d.view, 'diagnostics');
  assert.equal(d.collector.sessions.length, 3);
  assert.deepEqual(d.capabilities, { recall: true }, 'diagnostics capabilities 恢复旧 runtime 登记');
  assert.equal(d.diagnostics.effectiveCapabilities.observation.effective, true);
  assert.equal(d.diagnostics.coreStatus.workerState, 'paused_no_model');
  assert.equal(d.diagnostics.coreStatus.schemaVersion, 'schema008');
  assert.deepEqual(d.diagnostics.coreStatus.extractQueue, { pending: 3, done: 9 });
  assert.ok(d.hostFacts && d.observations && d.state && d.protocol && d.permissions);
  const rendered = tool.output.render({ detail: 'diagnostics' }, diag)[0].text;
  assert.ok(rendered.length <= 4000);
  JSON.parse(rendered.slice(rendered.indexOf('\n') + 1));

  for (const args of [{ detail: 'bogus' }, { detail: 'summary', extra: 1 }, { foo: 1 }, 'x', []]) {
    const out = await tool.execute(args, EXEC);
    assert.equal(out.ok, false, JSON.stringify(args));
    assert.equal(out.status, 'invalid_input', JSON.stringify(args));
    assert.equal(out.data.error.type, 'invalid_input');
  }
  assert.deepEqual(tool.parameters.properties.detail.enum, ['summary', 'diagnostics']);
  assert.ok(tool.description.includes('detail=summary'));
  assert.ok(tool.description.includes('不要反复轮询'));
});

test('RB2-04 Skill/references 单一口径：foreground/summary/语义线索/终止，7/7 且双副本同步', () => {
  const adapterSkill = join(HERE, '..', 'skill', 'umcm-memory-management');
  const appSkill = join(HERE, '..', '..', '..', 'skill', 'umcm-memory-management');
  const files = ['SKILL.md', 'manifest.json',
    ...readdirSync(join(adapterSkill, 'references')).map((f) => join('references', f))];
  assert.equal(files.filter((f) => f.startsWith('references')).length, 7);
  // app/skill 双副本仅在交付包布局存在；插件包单独布局跳过比对（短语断言仍跑）。
  if (existsSync(join(appSkill, 'SKILL.md'))) {
    for (const f of files) {
      assert.equal(readFileSync(join(adapterSkill, f), 'utf8'),
        readFileSync(join(appSkill, f), 'utf8'), `双副本不一致 ${f}`);
    }
  }
  const all = files.map((f) => readFileSync(join(adapterSkill, f), 'utf8')).join('\n');
  for (const phrase of [
    'maintenance foreground', '不每轮巡检', 'targetGeneration', 'viewStatus=stale',
    'summary 一次', '语义线索', '历史/临时/计划', '最短合法链',
    '不强制先调', '不因降本关能力',
    '正常结束记忆子任务', '不伪造空队列',
  ]) assert.ok(all.includes(phrase), `缺失口径：${phrase}`);
});
