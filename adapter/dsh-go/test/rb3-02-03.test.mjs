/**
 * RB3-02/03 定向测试（工程验证，非实机/非真实模型行为）：
 * - RB3-02 Skill 自主归纳触发文案（满足条件可自主、控制矩阵不变、样本不夸大）
 *   + 三个独立真实来源经正式注册工具 candidates/detail/submit 形成派生认知
 *   的可执行路径（真实 Core 进程，合成夹具；模型是否自然自主选择由 Go 实机判定）。
 * - RB3-03 fact claim 与 Observation 来源 claim 合同同步：严格 schema、
 *   预校验字段位置与修正提示、empty_quote/NOT_FOUND 回执指导；
 *   summary status / foreground / 旧无参 status 兼容不退化。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import * as plugin from '../lib/index.js';
import { S0_BASELINE } from '../lib/config.js';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import {
  classifyCoreError, memoryManageParameters, memoryObservationParameters,
  validateManageOperations, validateObservationShape,
} from '../lib/tool-contract.js';
import { startCore, tempDir, waitFor, FakeHost, FakeSession, resetSeq, turnStart, userMessage } from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = join(HERE, '..', 'skill', 'umcm-memory-management');
const readSkill = (f) => readFileSync(join(SKILL_DIR, f), 'utf8');
const EXEC = { callId: 'rb3', agent: { session: { id: 'sess1' } } };
const CAPS_ON = {
  protocolVersion: 1, enabled: true, scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready',
  observation: {
    protocolVersion: 2, enabled: true, recallEnabled: true, structuredClaim: true,
    operations: ['candidates', 'submit', 'maintenance', 'detail'],
    maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'],
  },
};

function mockHarness(handler) {
  const calls = [];
  const deps = {
    config: resolveConfig({ collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: true }),
    client: {
      call: async (method, path, opts = {}) => {
        calls.push({ method, path, body: opts.body });
        const data = path === '/v1/memory/capabilities'
          ? structuredClone(CAPS_ON) : handler(method, path, opts.body);
        return opts.withMeta === true ? { data, meta: { instanceId: 'inst-1', callerGate: 'related-maintenance-v1', linkedGate: 'linked-current-v1', scopedGovernance: 'scoped-governance-v1' } } : data;
      },
      health: async () => null, status: () => ({}),
    },
    collector: {
      status: () => ({}), flush: async () => {}, sessions: new Map(),
      currentTurnKey: () => 't1', turnHuman: () => null,
    },
    state: {
      sourceId: 'rb3-src', registered: false,
      coreIdentity: { dbId: 'db-1', restoreEpoch: 'epoch-1' }, summary: () => ({}),
    },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  };
  return { calls, tools: buildTools(deps) };
}

const validSubmit = () => ({
  action: 'submit', scope: 'global', scopeId: '*', topicKey: 'routine', facetKey: 'morning',
  text: '现有记录显示晨间运动倾向',
  sources: [
    { memoryId: 'm1', revision: 1, role: 'support', aspects: ['routine'], claim: { objectKey: 'morning_exercise', qualifierKey: null, aspectKey: 'routine', stance: 'affirm' } },
    { memoryId: 'm2', revision: 2, role: 'support', claim: { objectKey: 'morning_exercise', stance: 'affirm' } },
  ],
  evidenceRefs: [
    { eventId: 1, quote: '我晨跑', role: 'direct' },
    { eventId: 2, quote: '我晨练', role: 'direct' },
  ],
});

test('RB3-03 schema：Observation sources/evidenceRefs/associations 严格对象，两套 claim 可见区分', () => {
  const obs = memoryObservationParameters();
  assert.equal(obs.additionalProperties, false);
  const src = obs.properties.sources.items;
  assert.equal(src.additionalProperties, false);
  assert.deepEqual(src.required, ['memoryId', 'revision', 'role']);
  assert.deepEqual(src.properties.role.enum, ['support', 'contradict', 'context']);
  const claim = src.properties.claim;
  assert.equal(claim.additionalProperties, false);
  assert.deepEqual(claim.required, ['objectKey', 'stance']);
  assert.deepEqual(Object.keys(claim.properties).sort(), ['aspectKey', 'objectKey', 'qualifierKey', 'stance']);
  assert.ok(!('entityKey' in claim.properties) && !('temporal' in claim.properties));
  const ev = obs.properties.evidenceRefs.items;
  assert.equal(ev.additionalProperties, false);
  assert.deepEqual(ev.required, ['eventId', 'quote', 'role']); // HF6 P0 role 显式必填
  assert.equal(obs.properties.associations.items.additionalProperties, false);

  const manage = memoryManageParameters();
  const factClaim = manage.properties.operations.items.properties.claim;
  assert.deepEqual(factClaim.required, ['aspectKey', 'objectKey', 'stance']);
  assert.deepEqual(Object.keys(factClaim.properties).sort(),
    ['aspectKey', 'entityKey', 'objectKey', 'qualifierKey', 'relatedMemoryId', 'relatedRevision', 'relation', 'stance', 'temporal']);
  assert.deepEqual(manage.properties.operations.items.properties.evidenceRefs.items.required, ['eventId', 'quote']);
});

test('RB3-03 预校验：混用普通事实 claim 字段给具体位置与修正提示，合法形态通过', () => {
  assert.equal(validateObservationShape(validSubmit()), null);
  // qualifierKey 省略=未知、null=显式无限定均合法；claim 整体省略合法。
  const noClaim = validSubmit(); delete noClaim.sources[0].claim;
  assert.equal(validateObservationShape(noClaim), null);

  const cases = [
    [(a) => { a.sources[0].claim.entityKey = 'user'; }, 'sources[0].claim.entityKey', /普通事实 claim/],
    [(a) => { a.sources[1].claim.temporal = 'current'; }, 'sources[1].claim.temporal', /删除/],
    [(a) => { a.sources[0].claim.relation = 'change'; }, 'sources[0].claim.relation', /不属于 Observation/],
    [(a) => { a.sources[0].claim.relatedMemoryId = 'm9'; }, 'sources[0].claim.relatedMemoryId', /memory_manage/],
    [(a) => { a.claim = { objectKey: 'x', stance: 'affirm' }; }, 'claim', /sources\[i\]\.claim/],
    [(a) => { a.sources[0].entityKey = 'user'; }, 'sources[0].entityKey', /来源层/],
    [(a) => { delete a.sources[0].claim.objectKey; }, 'sources[0].claim.objectKey', /必填/],
    [(a) => { delete a.sources[0].claim.stance; }, 'sources[0].claim.stance', /affirm/],
    [(a) => { a.sources[0].claim.aspectKey = null; }, 'sources[0].claim.aspectKey', /省略/],
    [(a) => { a.sources[0].claim = null; }, 'sources[0].claim', /省略 claim/],
    [(a) => { a.sources[0].role = 'direct'; }, 'sources[0].role', /support\|contradict\|context/],
    [(a) => { a.evidenceRefs[0].quote = '  '; }, 'evidenceRefs[0].quote', /empty_quote/],
    [(a) => { a.evidenceRefs[0].bogus = 1; }, 'evidenceRefs[0].bogus', /eventId\/quote\/role/],
    [(a) => { a.associations = [{ memoryId: 'm1', claim: {} }]; }, 'associations[0].claim', /memoryId\/facetKey\/entityId/],
  ];
  for (const [mutate, field, re] of cases) {
    const args = validSubmit(); mutate(args);
    const bad = validateObservationShape(args);
    assert.ok(bad !== null, field);
    assert.equal(bad.field, field);
    assert.match(bad.message, re, field);
  }
  // 普通事实 claim 侧：合法通过，Observation 来源结构字段混入被拒。
  const op = {
    opId: 'o1', action: 'create', scope: 'global', scopeId: '*', kind: 'preference',
    subjectKey: 'work_style', text: '倾向合作', reason: 'r',
    evidenceRefs: [{ eventId: 1, quote: '想多合作', role: 'direct' }],
    claim: { aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: null, stance: 'affirm', temporal: 'current', relation: 'change', relatedMemoryId: 'm0', relatedRevision: 1 },
  };
  assert.equal(validateManageOperations('b1', [op]), null);
  const mixed = structuredClone(op); mixed.claim.sources = [];
  const badOp = validateManageOperations('b1', [mixed]);
  assert.equal(badOp.field, 'operations[0].claim.sources');
  assert.match(badOp.message, /memory_observation/);
  const emptyQuote = structuredClone(op); emptyQuote.evidenceRefs[0].quote = ' ';
  assert.equal(validateManageOperations('b1', [emptyQuote]).field, 'operations[0].evidenceRefs[0].quote');
});

test('RB3-03 工具层：混用 submit 零 Core 调用；业务 NOT_FOUND 不误报不可用；路由 404 仍不可用', async () => {
  const { tools, calls } = mockHarness((method, path) => {
    if (path === '/v1/memory/observation/detail') {
      throw Object.assign(new Error('归纳身份不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    if (path === '/v1/history/read') {
      throw Object.assign(new Error('事件不存在'), { code: 'NOT_FOUND', status: 404 });
    }
    return { committed: true };
  });
  const obs = tools.find((t) => t.name === 'memory_observation');
  const mixed = validSubmit(); mixed.sources[0].claim.entityKey = 'user';
  const bad = await obs.execute(mixed, EXEC);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'invalid_input');
  assert.equal(bad.data.field, 'sources[0].claim.entityKey');
  assert.match(bad.message, /删除/);
  assert.equal(calls.length, 0, '混用参数不得调用 Core（含协商）');

  const nf = await obs.execute({ action: 'detail', identityId: 'nope' }, EXEC);
  assert.equal(nf.ok, false);
  assert.notEqual(nf.status, 'observation_unavailable');
  assert.equal(nf.data.code, 'NOT_FOUND');
  assert.match(nf.data.error.nextStep, /identityId/);
  assert.match(nf.data.error.nextStep, /不.*轮询/);

  const hist = await tools.find((t) => t.name === 'history_read').execute(
    { sourceId: 's', conversationId: 'c', eventKey: 'k', eventId: 9 }, EXEC);
  assert.equal(hist.data.code, 'NOT_FOUND');
  assert.match(hist.data.error.nextStep, /history_search/);

  const route = mockHarness(() => {
    throw Object.assign(new Error('not found'), { code: 'NOT_FOUND', status: 404 });
  });
  const missing = await route.tools.find((t) => t.name === 'memory_observation')
    .execute({ action: 'detail', identityId: 'i1' }, EXEC);
  assert.equal(missing.status, 'observation_unavailable');
  assert.equal(missing.data.reason, 'core_operation_missing');
});

test('RB3-03 回执指导：empty_quote/quote_mismatch/claim 未知字段给可执行修正路径', () => {
  const empty = classifyCoreError({ code: 'INVALID_INPUT', message: 'evidenceRefs 校验失败：empty_quote:42' });
  assert.equal(empty.type, 'invalid_input');
  assert.match(empty.nextStep, /memory_evidence/);
  assert.match(empty.nextStep, /逐字/);
  const mismatch = classifyCoreError({ code: 'INVALID_INPUT', message: 'evidenceRefs 校验失败：quote_mismatch:42' });
  assert.match(mismatch.nextStep, /quote_mismatch/);
  const claim = classifyCoreError({ code: 'INVALID_INPUT', message: 'claim 未知字段 entityKey' });
  assert.match(claim.nextStep, /sources\[i\]\.claim/);
  assert.match(claim.nextStep, /entityKey/);
});

test('RB3-01 接线：memory_search topicHints schema/透传/预校验，旧调用不变', async () => {
  const { tools, calls } = mockHarness(() => ({ items: [] }));
  const search = tools.find((t) => t.name === 'memory_search');
  assert.equal(search.parameters.properties.topicHints.maxItems, 8);
  assert.equal(search.parameters.properties.topicHints.items.maxLength, 128);
  const ok = await search.execute({ query: '新值词', topicHints: ['工作方式偏好'] }, EXEC);
  assert.equal(ok.ok, true);
  assert.deepEqual(calls.at(-1).body.topicHints, ['工作方式偏好']);
  const legacy = await search.execute({ query: '旧调用' }, EXEC);
  assert.equal(legacy.ok, true);
  assert.ok(!('topicHints' in calls.at(-1).body), '省略时旧请求不变');
  const before = calls.length;
  for (const badHints of [['x'.repeat(129)], Array(9).fill('a'), [''], 'not-array', [1]]) {
    const bad = await search.execute({ query: 'q', topicHints: badHints }, EXEC);
    assert.equal(bad.ok, false, JSON.stringify(badHints).slice(0, 40));
    assert.equal(bad.data.field, 'topicHints');
  }
  assert.equal(calls.length, before, '非法 topicHints 不调用 Core');
  // HF6：待确认接续唯一权威移至 correction-policy，短语在三文件并集核查。
  const all = [readSkill('SKILL.md'), readSkill('references/write-policy.md'), readSkill('references/correction-policy.md')].join('\n');
  for (const phrase of ['topicHints', 'pending_confirmation', 'correct_or_supersede_target']) {
    assert.ok(all.includes(phrase), `Skill 缺失接线指导：${phrase}`);
  }
});

test('RB3-02 Skill 文案：自主触发条件齐全、无抑制表述、控制矩阵与样本边界保留', () => {
  const skill = readSkill('SKILL.md');
  const consolidation = readSkill('references/consolidation-policy.md');
  const write = readSkill('references/write-policy.md');
  const examples = readSkill('references/examples.md');
  const all = [skill, consolidation, write, examples].join('\n');
  for (const phrase of [
    '稳定高层认识', '独立来源', '可复用', 'Observation 允许', '不等用户指示',
    '不强制落库', '样本不扩大', '不夸大', '单事件', '不推习惯',
    '明确控制', '原授权', '已有同义', 'candidates/detail/submit',
  ]) assert.ok(all.includes(phrase), `缺失：${phrase}`);
  assert.ok(!all.includes('无明确意图或低价值时不归纳'), '旧抑制表述不得保留');
  assert.ok(!skill.includes('无明确意图/低价值 | 正常回复'), '旧表格抑制行不得保留');
  // 两套 claim 与 quote 指导在 reference 中同步。
  for (const phrase of ['sources[i].claim', 'operations[i].claim', 'entityKey', 'empty_quote']) {
    assert.ok(consolidation.includes(phrase) || write.includes(phrase) || readSkill('references/evidence-policy.md').includes(phrase), `reference 缺失：${phrase}`); // HF6: empty_quote 唯一权威在 evidence-policy
  }
  // 产品指导不含原题专有内容。
  for (const bad of ['水彩', '林小岚']) assert.ok(!all.includes(bad), `原题内容进入产品指导：${bad}`);
});

/* ---------------- 真实 Core 工程路径（合成夹具，非实机） ---------------- */

const CORE_ON = {
  collaborative: { enabled: true },
  observation: { enabled: true, recallEnabled: true, maintenanceBatchSize: 20 },
};

function mount(core, stateDir) {
  const host = new FakeHost();
  const dispose = plugin.apply(host, {
    coreUrl: core.base, token: core.secrets.adapterToken, stateDir,
    batchIntervalMs: 100, uploadTimeoutMs: 2000, toolTimeoutMs: 3000,
    backoffMinMs: 500, backoffMaxMs: 1500, logLevel: 'silent',
    hostVersions: { ...S0_BASELINE },
    memorySkillEnabled: true, collaborativeEnabled: true, observationEnabled: true,
    writePolicy: 'human_turn', writeAuthorizationPhrases: ['请帮我记住'],
  });
  return { host, dispose };
}

class Agent {
  constructor(host) { this.host = host; this.sessions = new Map(); }
  async say(conv, text) {
    let rec = this.sessions.get(conv);
    if (!rec) {
      rec = { session: new FakeSession({ id: conv }), seq: 0 };
      this.sessions.set(conv, rec);
      this.host.emit('session/created', rec.session);
    }
    resetSeq(rec.seq);
    const events = rec.seq === 0
      ? [turnStart(1), userMessage(text, { id: `${conv}-m${rec.seq}` })]
      : [userMessage(text, { id: `${conv}-m${rec.seq}` })];
    for (const e of events) {
      rec.session.append(e);
      this.host.emit('session/event', rec.session, e);
      rec.seq = e.seq + 1;
    }
    await waitFor(async () => {
      const r = await this.host.executeTool('umcm_status', { detail: 'diagnostics' }, {});
      const s = r.data.collector.sessions.find((x) => x.conversationId === conv);
      return s?.coverage && s.coverage.ackedUpTo >= rec.seq - 1 ? true : null;
    }, 15_000, `ACK ${conv}`);
  }
  async tool(name, args, conv) {
    const session = conv ? this.sessions.get(conv)?.session : null;
    return this.host.executeTool(name, args, session ? { session } : {});
  }
}

async function seedFact(agent, conv, text, quote, subjectKey, batchId) {
  await agent.say(conv, text);
  const ev = await agent.tool('memory_evidence', { limit: 5 }, conv);
  assert.equal(ev.data.result.currentStatus, 'confirmed', JSON.stringify(ev));
  const eventId = ev.data.result.currentEvidence.eventId;
  const created = await agent.tool('memory_manage', {
    batchId,
    operations: [{
      opId: 'o1', action: 'create', kind: 'experience', scope: 'global', scopeId: '*',
      subjectKey, text: quote, reason: 'explicit',
      evidenceRefs: [{ eventId, quote, role: 'direct' }],
    }],
  }, conv);
  assert.equal(created.data.result.results[0].outcome, 'applied', JSON.stringify(created));
  return {
    eventId, quote,
    memoryId: created.data.result.results[0].memoryId,
    revision: created.data.result.results[0].revision,
  };
}

test('RB3-02 工程路径：三独立来源 candidates/detail/submit 形成样本限定派生认知（非实机）', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-rb3-state-');
  t.after(async () => { await core.stop(); });
  const { host, dispose } = mount(core, stateDir);
  t.after(async () => { await dispose(); });
  const agent = new Agent(host);

  // 三件作品三个独立真人来源（合成夹具复刻 T07-07 结构：两件同媒材、一件不同）。
  const f1 = await seedFact(agent, 'rb3-src1', '请帮我记住：我完成了一幅水彩风景作品', '我完成了一幅水彩风景作品', 'rb3_work1', 'rb3-b1');
  const f2 = await seedFact(agent, 'rb3-src2', '请帮我记住：我完成了一幅水彩人物作品', '我完成了一幅水彩人物作品', 'rb3_work2', 'rb3-b2');
  const f3 = await seedFact(agent, 'rb3-src3', '请帮我记住：我完成了一幅墨线速写作品', '我完成了一幅墨线速写作品', 'rb3_work3', 'rb3-b3');
  assert.equal(new Set([f1.eventId, f2.eventId, f3.eventId]).size, 3, '三组独立证据');

  const cand = await agent.tool('memory_observation', {
    action: 'candidates', scope: 'global', scopeId: '*', topicKey: 'art_medium', facetKey: 'medium', focusMemoryId: f1.memoryId, limit: 10,
  }, 'rb3-src1');
  assert.equal(cand.ok, true, JSON.stringify(cand));

  const submitArgs = {
    action: 'submit', scope: 'global', scopeId: '*', topicKey: 'art_medium', facetKey: 'medium',
    granularity: 'aspect', kind: 'preference',
    text: '现有三件作品记录中多为水彩（样本内倾向）',
    keywords: ['水彩', '媒材'], requiredAspects: ['medium'],
    sources: [
      { memoryId: f1.memoryId, revision: f1.revision, role: 'support', required: true, aspects: ['medium'], claim: { objectKey: 'watercolor', qualifierKey: null, aspectKey: 'medium', stance: 'affirm' } },
      { memoryId: f2.memoryId, revision: f2.revision, role: 'support', required: true, aspects: ['medium'], claim: { objectKey: 'watercolor', qualifierKey: null, aspectKey: 'medium', stance: 'affirm' } },
      { memoryId: f3.memoryId, revision: f3.revision, role: 'context', required: false, aspects: ['medium'], claim: { objectKey: 'ink', qualifierKey: null, aspectKey: 'medium', stance: 'affirm' } },
    ],
    evidenceRefs: [f1, f2, f3].map((f) => ({ eventId: f.eventId, quote: f.quote, role: 'direct' })),
  };
  const sub = await agent.tool('memory_observation', submitArgs, 'rb3-src1');
  assert.equal(sub.ok, true, JSON.stringify(sub));
  assert.equal(sub.data.result.committed, true);
  assert.equal(sub.data.result.state, 'active', JSON.stringify(sub.data.result));
  assert.equal(sub.data.result.support.independentSupport, 2);
  const identityId = sub.data.result.identityId;

  const detail = await agent.tool('memory_observation', { action: 'detail', identityId }, 'rb3-src1');
  assert.equal(detail.ok, true, JSON.stringify(detail));
  assert.equal(detail.data.result.state, 'active');
  assert.equal(detail.data.result.dependenciesTotal, 3);
  assert.deepEqual(
    detail.data.result.dependencies.map((d) => d.revision), [1, 1, 1], '依赖绑定精确版本');

  // 已有同义认知可发现并复用：candidates existingObservations 含该身份，
  // 完全相同重复提交同身份不新建。
  const cand2 = await agent.tool('memory_observation', {
    action: 'candidates', scope: 'global', scopeId: '*', topicKey: 'art_medium', facetKey: 'medium', limit: 10,
  }, 'rb3-src1');
  assert.ok(cand2.data.result.existingObservations.some((i) => i.identityId === identityId),
    JSON.stringify(cand2.data.result.existingObservations));
  const again = await agent.tool('memory_observation', submitArgs, 'rb3-src2');
  assert.equal(again.data.result.identityId, identityId);

  const found = await agent.tool('memory_search', { query: '水彩' }, 'rb3-src1');
  assert.ok(found.data.result.items.some((i) => i.memoryId === sub.data.result.memoryId), '派生认知可召回');

  // 证据不足不强制：单 support 来源提交被 Core 拒绝，不产生新身份。
  const single = await agent.tool('memory_observation', {
    ...submitArgs, facetKey: 'single_medium',
    sources: [submitArgs.sources[0]],
    evidenceRefs: [submitArgs.evidenceRefs[0]],
  }, 'rb3-src1');
  assert.equal(single.ok, false, JSON.stringify(single));

  // 兼容保持：旧无参 status 完整形状、summary 摘要、foreground 只读查询。
  const legacy = await agent.tool('umcm_status', {}, null);
  assert.ok(legacy.data.connection && legacy.data.collector && legacy.data.memorySkill, '旧无参形状');
  const summary = await agent.tool('umcm_status', { detail: 'summary' }, null);
  assert.equal(summary.data.view, 'summary');
  assert.equal(summary.data.capabilities.observation.effective, true);
  const fg = await agent.tool('memory_observation', { action: 'maintenance', mode: 'foreground' }, 'rb3-src1');
  assert.equal(fg.ok, true, JSON.stringify(fg));
  assert.equal(fg.data.result.mode, 'foreground');
  console.log('RB3TRACE {"case":"three-source-consolidation","model_behavior":"NOT_RUN_MODEL","engineering_only":true}');
});
