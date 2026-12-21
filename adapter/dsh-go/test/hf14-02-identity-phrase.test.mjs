/**
 * HF14-02 高风险身份门禁与明确授权短语（审计 A02）：
 * - phraseAuthorizes：否定/条件/讨论/引用/相反指令不授权，清晰命令式正例保留；
 * - no-agent/degraded：observation submit、manage、update、project bind
 *   零业务写 HTTP（连 capabilities 协商都不发）；
 * - 新 Adapter + 旧 Core（capabilities 无 scopedGovernanceV1）：
 *   非 global 治理写保守关闭，global 写保持；新 Core ready 时
 *   非 global 写携带宿主构造 callerContext。
 * Adapter 本地门禁用 mock client 计数（Core 侧真实 HTTP 见 hf14-01）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { phraseAuthorizes, decideWrite } from '../lib/authz.js';

const logger = { info() {}, warn() {}, error() {} };

test('HF14-02 phraseAuthorizes 否定/条件/讨论/引用不授权', () => {
  const phrase = '记住';
  for (const text of [
    '不要把这句话记住。',
    '我并不希望你记住这句话。',
    '你为什么总让我说记住？',
    '如果以后我说记住再保存，现在不要保存。',
    '请不要记住这句话。',
    '他说“请记住”，但我没让你保存。',
    '“记住”这个词是什么意思？',
    '记住吗？',
    '我不想让你记住这件事。',
    '等我以后说记住的时候再保存。',
    '请记住我住在上海，不要记住我住在上海。',
    '请记住这件事，现在不要保存。',
    '能不能记住这件事？',
    '为什么要记住这件事',
  ]) {
    assert.equal(phraseAuthorizes(text, phrase), false, text);
  }
  // 配置短语本身为完整命令式时同样受结构约束
  assert.equal(phraseAuthorizes('不要请记住这句话', '请记住'), false);
  assert.equal(phraseAuthorizes('他说‘请记住’', '请记住'), false);
  assert.equal(phraseAuthorizes('如果我说请记住就保存', '请记住'), false);
});

test('HF14-02 phraseAuthorizes 清晰命令式正例保留', () => {
  for (const [text, phrase] of [
    ['请记住我六点起床。', '记住'],
    ['请记住：我住在上海，工作室也在上海。', '请记住'],
    ['请帮我记住：我喜欢矩阵茶', '请帮我记住'],
    ['记住：我不吃香菜。', '记住'],
    ['我喜欢喝茶，请记住这一点。', '记住'],
    ['好，请记住我每周跑步三次。', '请记住'],
    ['请更正：我住在深圳。', '请更正'],
  ]) {
    assert.equal(phraseAuthorizes(text, phrase), true, text);
  }
  // decideWrite：否定句不授权、正例授权、空配置 deny、degraded deny
  const cfg = {
    writePolicy: 'human_turn', writeAuthorizationPhrases: ['记住'],
    projectBindAuthorizationPhrases: [],
  };
  const human = (text) => ({ turn: 1, seq: 1, eventKey: 'k', text, live: true, ended: false });
  assert.equal(decideWrite({ config: cfg, turnHuman: human('不要把这句话记住。') }).authorized, false);
  assert.equal(decideWrite({ config: cfg, turnHuman: human('请记住我六点起床。') }).authorized, true);
  assert.equal(decideWrite({
    config: { ...cfg, writeAuthorizationPhrases: [] },
    turnHuman: human('请记住我六点起床。'),
  }).authorized, false);
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请记住我六点起床。'), degraded: true,
  }).authorized, false);
});

function harness({ caps = null, turnHuman = null } = {}) {
  const calls = [];
  const client = {
    connection: {},
    call: async (method, path, opts = {}) => {
      calls.push({ method, path, body: opts.body });
      if (path === '/v1/memory/capabilities') {
        if (caps === null) throw Object.assign(new Error('no caps'), { code: 'NOT_FOUND', status: 404 });
        return opts.withMeta === true
          ? { data: caps, meta: { instanceId: 'inst-1', callerGate: 'caller-gate-v1', linkedGate: null, scopedGovernance: 'scoped-governance-v1', governanceWrite: 'governance-write-v1' } }
          : caps;
      }
      const data = { committed: true, outcome: 'applied', results: [] };
      return opts.withMeta === true
        ? { data, meta: { instanceId: 'inst-1', callerGate: 'caller-gate-v1', linkedGate: null, scopedGovernance: 'scoped-governance-v1', governanceWrite: 'governance-write-v1' } }
        : data;
    },
  };
  const collector = {
    sessions: new Map([['live', { id: 'live', disposed: false }]]),
    flush: async () => {},
    recheckIdentity: async () => {},
    currentTurnKey: () => 't1',
    turnHuman: () => turnHuman,
    status: () => ({}),
  };
  const state = {
    sourceId: 'hf14-src', registered: true,
    coreIdentity: { dbId: 'db1', restoreEpoch: 'epoch1' },
    data: { conversations: { live: {} } },
    summary: () => ({}),
    latestHumanEventId: () => null,
    syncStateValid: () => true,
    hasConversation: () => true,
  };
  const config = resolveConfig({
    coreUrl: 'http://127.0.0.1:9', writePolicy: 'human_turn',
    writeAuthorizationPhrases: ['请记住'],
    collaborativeEnabled: true, observationEnabled: true,
    memorySkillEnabled: false, toolRenderMaxChars: 20000,
  }, {});
  const tools = buildTools({
    config, client, collector, state, logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  return { calls, tool: (n) => tools.find((t) => t.name === n) };
}
// HF16 真实 capabilities 形状（Core governanceWriteCapability，来源已绑定：
// global/scoped readiness 分开逐操作宣告，run 无 global 口径）。
const GOVERNANCE_WRITE_V1 = {
  protocolVersion: 1, path: '/v1/memory/governance-write/v1',
  operations: ['memory_update', 'memory_manage', 'observation_submit',
    'observation_rescan', 'observation_maintenance_run'],
  globalReady: true, globalReason: 'ready', scopedReady: true, scopedReason: 'ready',
  readiness: {
    memory_update: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
    memory_manage: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
    observation_submit: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
    observation_rescan: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
    observation_maintenance_run: { globalReady: false, scopedReady: true, globalReason: 'binding_required', scopedReason: 'ready' },
  },
};
const NEW_CAPS = {
  enabled: true, scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready',
  governanceWriteV1: GOVERNANCE_WRITE_V1,
  observation: {
    enabled: true, operations: ['candidates', 'submit', 'maintenance', 'detail'],
    maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'],
    foregroundMaintenance: true, structuredClaim: true,
  },
};
const OLD_CAPS = {
  enabled: true,
  observation: {
    enabled: true, operations: ['candidates', 'submit', 'maintenance', 'detail'],
    maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'],
    foregroundMaintenance: true, structuredClaim: true,
  },
};
const submitArgs = (scope, scopeId) => ({
  action: 'submit', scope, scopeId, topicKey: 't', facetKey: 'f',
  granularity: 'aspect', kind: 'fact', text: '归纳正文',
  sources: [
    { memoryId: 'm1', revision: 1, role: 'support' },
    { memoryId: 'm2', revision: 1, role: 'support' },
  ],
  evidenceRefs: [
    { eventId: 1, quote: '原话一', role: 'direct' },
    { eventId: 2, quote: '原话二', role: 'direct' },
  ],
});
const manageArgs = (scope, scopeId) => ({
  batchId: 'b1',
  operations: [{
    opId: 'o1', action: 'retire', targetId: 'm1', expectedRevision: 1,
    scope, scopeId, reason: 'r', evidenceRefs: [],
  }],
});

test('HF14-02 no-agent 高风险写零 HTTP（observation submit/manage/update/bind）', async () => {
  const h = harness({ caps: NEW_CAPS });
  const noAgent = { callId: 'c-no-agent' };
  for (const [name, args] of [
    ['memory_observation', submitArgs('global', '*')],
    ['memory_observation', { action: 'maintenance', mode: 'run' }],
    ['memory_manage', manageArgs('global', '*')],
    ['memory_update', {
      action: 'forget', scope: 'global', scopeId: '*', targetId: 'm1', expectedRevision: 1,
    }],
    ['project_bind', { projectId: 'p1' }],
  ]) {
    const out = await h.tool(name).execute(args, noAgent);
    assert.equal(out.ok, false, `${name} ${JSON.stringify(out)}`);
  }
  assert.deepEqual(h.calls, [], `no-agent 零 HTTP: ${JSON.stringify(h.calls)}`);
});

test('HF14-02 新 Adapter 旧 Core 非 global 治理写保守关闭、global 保持', async () => {
  const exec = { callId: 'c1', agent: { session: { id: 'live' } } };
  const h = harness({ caps: OLD_CAPS });
  const sub = await h.tool('memory_observation').execute(submitArgs('project', 'p1'), exec);
  assert.equal(sub.ok, false, JSON.stringify(sub));
  assert.ok(!h.calls.some((c) => c.path.includes('/observation/submit')), '旧 Core 非 global submit 零写');
  const man = await h.tool('memory_manage').execute(manageArgs('project', 'p1'), exec);
  assert.equal(man.ok, false, JSON.stringify(man));
  assert.ok(!h.calls.some((c) => c.path === '/v1/memory/manage'), '旧 Core 非 global manage 零写');
  // 显式 global submit 保持可证安全旧合同（HF16-02：新入口未就绪时不改道）
  const subG = await h.tool('memory_observation').execute(submitArgs('global', '*'), exec);
  assert.equal(subG.ok, true, JSON.stringify(subG));
  // HF16-02：global retire 是 target-bearing 写，实际 target scope 声明
  // 不可证，旧 Core 无版本化治理写入口时明确 unavailable、零 legacy 发送
  // （强于 HF15「global retire 旧路径放行」）。
  const manG = await h.tool('memory_manage').execute(manageArgs('global', '*'), exec);
  assert.equal(manG.ok, false, JSON.stringify(manG));
  assert.equal(manG.data.committed, false);
  assert.ok(!h.calls.some((c) => c.path === '/v1/memory/manage'
    || c.path === '/v1/memory/governance-write/v1'), '旧 Core target-bearing manage 零写发送');
  // 纯 global create 无 target，保留原合同旧路径可用
  const createG = await h.tool('memory_manage').execute({
    batchId: 'b-global-create',
    operations: [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: 'tea', text: '用户喜欢乌龙茶', reason: 'r',
      evidenceRefs: [{ eventId: 1, quote: '我喜欢乌龙茶', role: 'direct' }],
    }],
  }, exec);
  assert.equal(createG.ok, true, JSON.stringify(createG));
  const legacyPosts = h.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(legacyPosts.map((c) => c.path),
    ['/v1/memory/observation/submit', '/v1/memory/manage']);
  assert.ok(legacyPosts.every((c) => c.body.callerContext === undefined),
    '旧 Core global 旧路径不发新字段');
});

test('HF14-02 新 Core ready 非 global 写携带宿主 callerContext', async () => {
  const exec = { callId: 'c2', agent: { session: { id: 'live' } } };
  const h = harness({ caps: NEW_CAPS });
  const sub = await h.tool('memory_observation').execute(submitArgs('project', 'p1'), exec);
  assert.equal(sub.ok, true, JSON.stringify(sub));
  const man = await h.tool('memory_manage').execute(manageArgs('project', 'p1'), exec);
  assert.equal(man.ok, true, JSON.stringify(man));
  // HF16-02：非 global 写不再走旧端点，统一版本化治理写入口 envelope，
  // 宿主 callerContext 在 envelope 顶层、原请求在 request 内。
  assert.ok(!h.calls.some((c) => ['/v1/memory/observation/submit', '/v1/memory/manage'].includes(c.path)),
    '新 Core 非 global 写零 legacy 端点发送');
  const gwCalls = h.calls.filter((c) => c.path === '/v1/memory/governance-write/v1');
  assert.deepEqual(gwCalls.map((c) => c.body.operation),
    ['observation_submit', 'memory_manage']);
  for (const call of gwCalls) {
    assert.equal(call.body.protocolVersion, 1);
    assert.equal(call.body.expectedCoreInstanceId, 'inst-1');
    assert.equal(call.body.restoreEpoch, 'epoch1');
    assert.deepEqual(call.body.callerContext,
      { sourceId: 'hf14-src', conversationId: 'live', epoch: 'epoch1' }, call.body.operation);
    assert.equal(call.body.request.scope ?? call.body.request.operations[0].scope, 'project');
  }
});
