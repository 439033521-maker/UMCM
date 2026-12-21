/**
 * HF15-03 明确控制按动作与目标授权（R5）：
 * - 后置条件/相反目标/讨论疑问不授权，礼貌问句不一律拒绝；
 * - forget/release/bind/task 控制须授权整句证明动作+实际目标
 *   （ID 或 Core 解析描述符），A 授权不覆盖 B/另一动作；
 * - 普通 create/自然协作不需额外确认，不能全拒绝通过；
 * - 跨轮/伪造 role·approval·目标、版本 stale、缺绑定 fail closed。
 * mock client 记录全部请求；描述符只来自 mock Core 真实对象读。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { phraseAuthorizes, decideWrite } from '../lib/authz.js';

const silent = { info() {}, warn() {}, error() {} };
const human = (text, over = {}) => ({
  turn: 1, seq: 1, eventKey: 's1', text, live: true, ended: false, ...over,
});
const CFG = {
  writePolicy: 'human_turn',
  writeAuthorizationPhrases: ['请记住', '请忘记', '请更正', '删除'],
  projectBindAuthorizationPhrases: ['请把当前会话绑定到项目'],
};

test('HF15-03 phrase 后置条件/相反目标/讨论不授权，礼貌问句保留', () => {
  assert.equal(phraseAuthorizes('请记住这件事，如果我同意的话。', '记住'), false);
  assert.equal(phraseAuthorizes('请删除项目甲。不要删除项目乙。', '删除'), false);
  assert.equal(phraseAuthorizes('请记住这句话是什么意思。', '记住'), false);
  assert.equal(phraseAuthorizes('请记住这件事？', '记住'), true);
  assert.equal(phraseAuthorizes('请记住我六点起床。', '记住'), true);
  assert.equal(phraseAuthorizes('请记住我的生日，不要忘记地址。', '记住'), true);
  assert.equal(phraseAuthorizes('不要记住这件事。', '记住'), false);
  assert.equal(phraseAuthorizes('如果我说记住再保存。', '记住'), false);
});

test('HF15-03 decideWrite 操作级：A 绑定、B/另动作/跨轮拒绝', () => {
  const turn = human('请忘记六点起床这条。');
  const a = decideWrite({
    config: CFG, turnHuman: turn, action: 'forget',
    target: { id: 'm1', revision: 2, referenceDescriptors: ['用户六点起床'] },
  });
  assert.equal(a.authorized, true, JSON.stringify(a));
  const b = decideWrite({
    config: CFG, turnHuman: turn, action: 'forget',
    target: { id: 'm2', revision: 1, referenceDescriptors: ['用户住在上海'] },
  });
  assert.equal(b.authorized, false);
  assert.equal(b.reason, 'target_not_bound');
  const otherAction = decideWrite({
    config: CFG, turnHuman: turn, action: 'release',
    target: { id: 'm1', referenceDescriptors: ['用户六点起床'] },
  });
  assert.equal(otherAction.authorized, false);
  assert.equal(otherAction.reason, 'action_not_authorized');
  // 通用记住不覆盖 forget
  const remember = decideWrite({
    config: CFG, turnHuman: human('请记住六点起床。'), action: 'forget',
    target: { id: 'm1', referenceDescriptors: ['用户六点起床'] },
  });
  assert.equal(remember.authorized, false);
  // 相反目标句只否决乙，甲可证明授权
  const multi = human('请删除项目甲。不要删除项目乙。');
  assert.equal(decideWrite({
    config: CFG, turnHuman: multi, action: 'forget',
    target: { id: 'p-a', identityDescriptors: ['项目甲'] },
  }).authorized, true);
  assert.equal(decideWrite({
    config: CFG, turnHuman: multi, action: 'forget',
    target: { id: 'p-b', identityDescriptors: ['项目乙'] },
  }).authorized, false);
  // 跨轮/degraded/空配置 deny
  assert.equal(decideWrite({
    config: CFG, turnHuman: human('请忘记六点起床。', { ended: true }),
    action: 'forget', target: { id: 'm1', referenceDescriptors: ['用户六点起床'] },
  }).authorized, false);
  assert.equal(decideWrite({
    config: { ...CFG, writeAuthorizationPhrases: [] },
    turnHuman: turn, action: 'forget', target: { id: 'm1' },
  }).authorized, false);
  // 普通 create 正例保留（HF21-01：须携拟新建正文并由授权
  // 陈述单向证明；无正文的旧调用不再作 create 通行证）
  assert.equal(decideWrite({
    config: CFG, turnHuman: human('请记住我六点起床。'), action: 'create',
    target: {
      id: null, scope: 'global',
      actualPatch: [{ field: 'text', value: '用户六点起床' }],
    },
  }).authorized, true);
  assert.equal(decideWrite({
    config: CFG, turnHuman: human('请记住我六点起床。'), action: 'create',
    target: { id: null, scope: 'global' },
  }).authorized, false);
});

function harness({ turnHuman = null } = {}) {
  const calls = [];
  const details = {
    m1: { memoryId: 'm1', text: '用户六点起床', subjectKey: 'wake', keywords: [], status: 'active', authority: 'user_confirmed', revision: 2, scope: 'global', scopeId: '*', restoreEpoch: 'epoch1', pinned: false, autoRecall: true, validFromMs: null, validToMs: null, kind: 'fact' },
    m2: { memoryId: 'm2', text: '用户住在上海', subjectKey: 'city', keywords: [], status: 'active', authority: 'inferred', revision: 1, scope: 'global', scopeId: '*', restoreEpoch: 'epoch1', pinned: false, autoRecall: true, validFromMs: null, validToMs: null, kind: 'fact' },
  };
  const client = {
    connection: {},
    call: async (method, path, o = {}) => {
      calls.push({ method, path, body: o.body });
      let data;
      if (path === '/v1/memory/capabilities') {
        data = {
          enabled: true, scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready',
          // HF21-03 mock 模拟新 Core 任务/项目名称绑定断言能力。
          taskProjectBindingAssertionV1: true,
          // HF19 mock 模拟新 Core strict 身份解析能力。
          identityResolveV1: {
            protocolVersion: 1, path: '/v1/memory/identity-resolve/v1',
            globalReady: true, scopedReady: true, strict: true,
          },
          governanceWriteV1: {
            protocolVersion: 1, bindingAssertionV2: true, bindingAssertionSameSetV2: true, /* HF20 mock 新 Core 声明同集断言 */
            operations: ['memory_update', 'memory_manage', 'observation_submit', 'observation_rescan'],
            readiness: {
              memory_update: { globalReady: true, scopedReady: true },
              memory_manage: { globalReady: true, scopedReady: true },
              observation_submit: { globalReady: true, scopedReady: true },
              observation_rescan: { globalReady: true, scopedReady: true },
            },
          },
        };
      } else if (path === '/v1/memory/identity-resolve/v1') {
        const slot = o.body.slot;
        // HF19 strict mock：只认完整 subject/完整正文（含本人
        // 前缀转换与谓语形），关键词/后缀不命中。
        const hit = o.body.mode !== 'strict' ? undefined
          : Object.values(details).find((d) => d.subjectKey === slot
            || d.text === slot || d.text === `用户${slot}`
            || d.text.replace(/^用户/, '我') === slot);
        data = hit === undefined
          ? { strict: true, status: 'not_found', candidateCount: 0, matchKind: null }
          : {
            strict: true, status: 'unique', candidateCount: 1,
            matchKind: hit.subjectKey === slot ? 'exact_subject' : 'exact_text',
            target: {
              id: hit.memoryId, memoryId: hit.memoryId, subjectKey: hit.subjectKey,
              scope: hit.scope, scopeId: hit.scopeId, revision: hit.revision,
              authority: hit.authority, status: hit.status,
              restoreEpoch: hit.restoreEpoch,
            },
          };
      } else if (path === '/v1/memory/detail') {
        data = details[o.body.memoryId] ?? { id: o.body.memoryId, text: 'x', revision: 1, scope: 'global', scopeId: '*' };
      } else if (path === '/v1/projects' && method === 'GET') {
        data = { items: [
          { projectId: 'p1', name: '项目甲', aliases: [], status: 'active' },
          { projectId: 'p2', name: '项目乙', aliases: [], status: 'active' },
        ] };
      } else if (path === '/v1/tasks' && method === 'GET') {
        data = { items: [{ id: 't1', taskId: 't1', title: '发布清单', goal: '发布', state: 'active', revision: 3, progress: { confirmed: [], uncertain: [], remaining: [] }, pending: { needsObservation: true } }] };
      } else if (path.startsWith('/v1/tasks/')) {
        data = { id: 't1', taskId: 't1', title: '发布清单', goal: '发布', state: 'active', revision: 3, progress: { confirmed: [], uncertain: [], remaining: [] }, pending: { needsObservation: true } };
      } else {
        data = { committed: true, receipt: { ok: true }, results: [] };
      }
      return o.withMeta === true
        ? { data, meta: { instanceId: 'i1', scopedGovernance: 'scoped-governance-v1', callerGate: 'caller-gate-v1', governanceWrite: 'governance-write-v1' } }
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
    ensureTurnEvidenceAcked: async () => ({
      acked: true, eventId: 42, eventKey: 's1', dbId: 'db1', restoreEpoch: 'epoch1',
    }),
  };
  const state = {
    sourceId: 'src1', stateUnavailable: false, identityReady: true,
    coreIdentity: { dbId: 'db1', restoreEpoch: 'epoch1' },
    data: { conversations: { live: {} } },
    conversations: () => [['live', {}]],
    summary: () => ({}),
    latestHumanEventId: () => null,
    eventIdFor: () => 42,
    syncStateValid: () => true,
    hasConversation: () => true,
  };
  const config = resolveConfig({
    coreUrl: 'http://127.0.0.1:9', writePolicy: 'human_turn',
    writeAuthorizationPhrases: CFG.writeAuthorizationPhrases,
    projectBindAuthorizationPhrases: CFG.projectBindAuthorizationPhrases,
    collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: false,
  }, {});
  const tools = buildTools({
    config, client, collector, state, logger: silent, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  return { calls, tool: (n) => tools.find((t) => t.name === n) };
}
const exec = { callId: 'c1', agent: { session: { id: 'live' } } };
const writes = (h) => h.calls
  .filter((c) => c.method === 'POST'
    && ['/v1/memory/update', '/v1/memory/governance-write/v1', '/v1/projects', '/v1/tasks'].includes(c.path))
  .map((c) => (c.path === '/v1/memory/governance-write/v1'
    ? { ...c, body: c.body.request, envelope: c.body } : c));

test('HF15-03 tools forget 绑定目标成功、B/记住冒充零写', async () => {
  const h = harness({ turnHuman: human('请忘记六点起床这条。') });
  const ok = await h.tool('memory_update').execute(
    { action: 'forget', scope: 'global', scopeId: '*', targetId: 'm1', expectedRevision: 2 }, exec);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  assert.equal(writes(h).length, 1);
  assert.equal(writes(h)[0].body.userAuthorized, true);
  assert.equal(writes(h)[0].body.targetId, 'm1');
  const h2 = harness({ turnHuman: human('请忘记六点起床这条。') });
  const bad = await h2.tool('memory_update').execute(
    { action: 'forget', scope: 'global', scopeId: '*', targetId: 'm2', expectedRevision: 1 }, exec);
  assert.equal(bad.ok, false);
  assert.equal(bad.data.reason, 'target_not_bound');
  assert.deepEqual(writes(h2), []);
  const h3 = harness({ turnHuman: human('请记住六点起床。') });
  const bad3 = await h3.tool('memory_update').execute(
    { action: 'forget', scope: 'global', scopeId: '*', targetId: 'm1', expectedRevision: 2 }, exec);
  assert.equal(bad3.ok, false);
  assert.deepEqual(writes(h3), []);
  // 伪造 approval/role 字段不提升
  const h4 = harness({ turnHuman: human('随便聊聊') });
  const bad4 = await h4.tool('memory_update').execute(
    { action: 'forget', scope: 'global', scopeId: '*', targetId: 'm1', expectedRevision: 2, userAuthorized: true }, exec);
  assert.equal(bad4.ok, false);
  assert.deepEqual(writes(h4), []);
});

test('HF15-03 tools create 正例、受保护 revise 绑定、版本 stale 零写', async () => {
  const h = harness({ turnHuman: human('请记住我六点起床。') });
  const created = await h.tool('memory_update').execute({
    action: 'create', scope: 'global', scopeId: '*', subjectKey: 'wake',
    kind: 'fact', text: '用户六点起床',
  }, exec);
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.equal(writes(h)[0].body.action, 'create');
  // 受保护 revise：授权句含目标描述符+更正动词+完整最终正文
  // （HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言：原裸标量句先断言拒绝）。
  const h2bare = harness({ turnHuman: human('请更正六点起床这条：改成七点。') });
  const bare = await h2bare.tool('memory_update').execute({
    action: 'revise', scope: 'global', scopeId: '*', targetId: 'm1',
    expectedRevision: 2, text: '用户七点起床',
  }, exec);
  assert.equal(bare.ok, false, JSON.stringify(bare));
  assert.deepEqual(writes(h2bare), []);
  const h2 = harness({ turnHuman: human('请更正六点起床这条：用户七点起床。') });
  const revised = await h2.tool('memory_update').execute({
    action: 'revise', scope: 'global', scopeId: '*', targetId: 'm1',
    expectedRevision: 2, text: '用户七点起床',
  }, exec);
  assert.equal(revised.ok, true, JSON.stringify(revised));
  // 受保护 revise 无目标绑定拒绝
  const h3 = harness({ turnHuman: human('请更正一下作息。') });
  const bad = await h3.tool('memory_update').execute({
    action: 'revise', scope: 'global', scopeId: '*', targetId: 'm1',
    expectedRevision: 2, text: '用户七点起床',
  }, exec);
  assert.equal(bad.ok, false, JSON.stringify(bad));
  assert.deepEqual(writes(h3), []);
  // 版本 stale 本地拒绝零写
  const h4 = harness({ turnHuman: human('请忘记六点起床这条。') });
  const stale = await h4.tool('memory_update').execute(
    { action: 'forget', scope: 'global', scopeId: '*', targetId: 'm1', expectedRevision: 1 }, exec);
  assert.equal(stale.ok, false);
  assert.equal(stale.data.reason, 'version_stale');
  assert.deepEqual(writes(h4), []);
});

test('HF15-03 tools bind/task 目标绑定与普通路径不误阻断', async () => {
  const h = harness({ turnHuman: human('请把当前会话绑定到项目甲') });
  const ok = await h.tool('project_bind').execute({ projectId: 'p1' }, exec);
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const h2 = harness({ turnHuman: human('请把当前会话绑定到项目甲') });
  const bad = await h2.tool('project_bind').execute({ projectId: 'p2' }, exec);
  assert.equal(bad.ok, false);
  assert.equal(bad.data.reason, 'target_not_bound');
  assert.deepEqual(writes(h2), []);
  // task 控制绑定标题 -> userAuthorized true
  const h3 = harness({ turnHuman: human('请记住：把发布清单标记完成。') });
  const task = await h3.tool('task_update').execute(
    { taskId: 't1', expectedRevision: 3, state: 'done' }, exec);
  assert.equal(task.ok, true, JSON.stringify(task));
  assert.equal(writes(h3)[0].body.userAuthorized, true);
  // 无绑定短语：普通 uncertain 进度照常、userAuthorized false
  const h4 = harness({ turnHuman: human('随便聊聊进度') });
  const ordinary = await h4.tool('task_update').execute(
    { taskId: 't1', expectedRevision: 3, progressUncertain: ['推进中'] }, exec);
  assert.equal(ordinary.ok, true, JSON.stringify(ordinary));
  assert.equal(writes(h4)[0].body.userAuthorized, false);
  // 明确拒绝保存不写
  const h5 = harness({ turnHuman: human('不要记住这件事，也不要保存。') });
  const denied = await h5.tool('memory_update').execute({
    action: 'create', scope: 'global', scopeId: '*', subjectKey: 'x',
    kind: 'fact', text: 'x',
  }, exec);
  assert.equal(denied.ok, false);
  assert.deepEqual(writes(h5), []);
});

test('HF15-03 同句否定子句不绑定、release 须 controlId 绑定', () => {
  const turn = human('请忘记m1，不要忘记m2。');
  assert.equal(decideWrite({
    config: CFG, turnHuman: turn, action: 'forget', target: { id: 'm1' },
  }).authorized, true);
  assert.equal(decideWrite({
    config: CFG, turnHuman: turn, action: 'forget', target: { id: 'm2' },
  }).authorized, false);
  const relCfg = { ...CFG, writeAuthorizationPhrases: ['请解除'] };
  assert.equal(decideWrite({
    config: relCfg, turnHuman: human('请解除控制 ctrl-1。'),
    action: 'release', target: { id: 'ctrl-1' },
  }).authorized, true);
  assert.equal(decideWrite({
    config: relCfg, turnHuman: human('请解除控制 ctrl-1。'),
    action: 'release', target: { id: 'ctrl-2' },
  }).authorized, false);
});
