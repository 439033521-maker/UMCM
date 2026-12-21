/**
 * HF6 P0 Observation 参数契约 Adapter 侧（施工单 §2/§7.1）：
 * agent-visible schema、预校验与工具入口同合同——evidenceRefs[i].role
 * 显式必填 direct|support|correction，缺/null/错枚举零 Core 调用结构化
 * invalid_input 精确字段；合法 submit 正常透传；Core 侧 role 拒绝回执
 * 给最短纠正指导且 retryable=false。合成夹具，非实机结果。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import {
  classifyCoreError, memoryObservationParameters, validateObservationShape,
} from '../lib/tool-contract.js';

const EXEC = { callId: 'hf6', agent: { session: { id: 'sess1' } } };
const CAPS_ON = {
  protocolVersion: 1, enabled: true,
  observation: {
    protocolVersion: 2, enabled: true, recallEnabled: false, structuredClaim: true,
    operations: ['candidates', 'submit', 'maintenance', 'detail'],
    maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'],
  },
};
const validSubmit = () => ({
  action: 'submit', scope: 'global', scopeId: '*', topicKey: 'routine', facetKey: 'morning',
  text: '现有记录显示晨间运动倾向',
  sources: [
    { memoryId: 'm1', revision: 1, role: 'support' },
    { memoryId: 'm2', revision: 2, role: 'support' },
  ],
  evidenceRefs: [
    { eventId: 1, quote: '我晨跑', role: 'direct' },
    { eventId: 2, quote: '我晨练', role: 'direct' },
  ],
});
function harness(handler = () => ({ committed: true, state: 'active' })) {
  const calls = [];
  const tools = buildTools({
    config: resolveConfig({ collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: true }),
    client: {
      call: async (method, path, opts = {}) => {
        calls.push({ method, path, body: opts.body });
        if (path === '/v1/memory/capabilities') return structuredClone(CAPS_ON);
        return handler(method, path, opts.body);
      },
      health: async () => null, status: () => ({}),
    },
    collector: {
      status: () => ({}), flush: async () => {}, sessions: new Map(),
      currentTurnKey: () => 't1', turnHuman: () => null,
    },
    state: {
      sourceId: 'hf6-src', registered: false,
      coreIdentity: { dbId: 'db-1', restoreEpoch: 'epoch-1' }, summary: () => ({}),
    },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  });
  return { calls, obs: tools.find((t) => t.name === 'memory_observation') };
}

test('HF6-AD-01 schema：evidenceRefs required 含 role，枚举与 sources.role 两套分明', () => {
  const obs = memoryObservationParameters();
  const ev = obs.properties.evidenceRefs.items;
  assert.deepEqual(ev.required, ['eventId', 'quote', 'role']);
  assert.deepEqual(ev.properties.role.enum, ['direct', 'support', 'correction']);
  assert.match(ev.properties.role.description, /必填/);
  const src = obs.properties.sources.items;
  assert.deepEqual(src.required, ['memoryId', 'revision', 'role']);
  assert.deepEqual(src.properties.role.enum, ['support', 'contradict', 'context']);
});

test('HF6-AD-02 预校验矩阵：缺/null/错 role、空 quote、缺 arrays/必填字段精确位置', () => {
  assert.equal(validateObservationShape(validSubmit()), null);
  const cases = [
    [(a) => { delete a.evidenceRefs[0].role; }, 'evidenceRefs[0].role', /必填 direct\|support\|correction.*不推定 direct/],
    [(a) => { delete a.evidenceRefs[1].role; }, 'evidenceRefs[1].role', /必填/],
    [(a) => { a.evidenceRefs[0].role = null; }, 'evidenceRefs[0].role', /必填/],
    [(a) => { a.evidenceRefs[0].role = 'contradict'; }, 'evidenceRefs[0].role', /两套枚举/],
    [(a) => { a.evidenceRefs[0].quote = ''; }, 'evidenceRefs[0].quote', /empty_quote/],
    [(a) => { delete a.evidenceRefs[0].quote; }, 'evidenceRefs[0].quote', /必填非空逐字引文/],
    [(a) => { delete a.evidenceRefs; }, 'evidenceRefs', /必填.*三字段全必填/],
    [(a) => { delete a.sources; }, 'sources', /必填来源事实数组/],
    [(a) => { a.sources = 'm1'; }, 'sources', /必填来源事实数组/],
    [(a) => { a.evidenceRefs = [null, a.evidenceRefs[1]]; }, 'evidenceRefs[0]', /必须是对象/],
    [(a) => { a.sources[0].role = 'direct'; }, 'sources[0].role', /support\|contradict\|context/],
    [(a) => { a.sources[0].revision = 0; }, 'sources[0].revision', /正整数/],
    [(a) => { delete a.topicKey; }, 'topicKey', /必填/],
    [(a) => { delete a.facetKey; }, 'facetKey', /必填/],
    [(a) => { a.granularity = 'huge'; }, 'granularity', /overview\|aspect\|detail/],
  ];
  for (const [mutate, field, re] of cases) {
    const args = validSubmit(); mutate(args);
    const bad = validateObservationShape(args);
    assert.ok(bad !== null, field);
    assert.equal(bad.field, field);
    assert.match(bad.message, re, field);
  }
});

test('HF6-AD-03 工具入口：缺 role 零 Core 调用 invalid_input；合法 submit 正常透传', async () => {
  const { obs, calls } = harness();
  const badArgs = validSubmit(); delete badArgs.evidenceRefs[1].role;
  const bad = await obs.execute(badArgs, EXEC);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'invalid_input');
  assert.equal(bad.data.field, 'evidenceRefs[1].role');
  assert.equal(bad.data.retryable, false);
  assert.match(bad.message, /不推定 direct/);
  assert.equal(calls.length, 0, '非法嵌套不得调用 Core（含协商）');

  const good = await obs.execute(validSubmit(), EXEC);
  assert.equal(good.ok, true, JSON.stringify(good));
  const submit = calls.find((c) => c.path === '/v1/memory/observation/submit');
  assert.ok(submit);
  assert.deepEqual(submit.body.evidenceRefs, validSubmit().evidenceRefs);
  assert.equal(submit.body.restoreEpoch, 'epoch-1');
  assert.ok(typeof submit.body.operationId === 'string' && submit.body.operationId.length > 0);
});

test('HF7-AD-01 identityId 合同：schema 说明 detail+submit 核对，submit 携 identityId 合法透传', async () => {
  const obsParams = memoryObservationParameters();
  assert.match(obsParams.properties.identityId.description, /detail 必填/);
  assert.match(obsParams.properties.identityId.description, /submit 可选.*只读一致性核对/);
  assert.match(obsParams.properties.identityId.description, /不取代 scope\/topicKey\/facetKey\/granularity/);
  // 合法形状在预校验层不得拒绝（HF5 T09 成功形状）。
  assert.equal(validateObservationShape({
    ...validSubmit(), identityId: '8d414702-4a4c-4814-bc48-7633460447aa',
    expectedGeneration: 2, reverify: true,
  }), null);
  for (const badId of ['', 42, null]) {
    const bad = validateObservationShape({ ...validSubmit(), identityId: badId });
    assert.ok(bad !== null && bad.field === 'identityId', JSON.stringify(badId));
  }
  // 工具入口原样透传 identityId 至 HTTP body；operationId 按含
  // identityId 的 body 稳定计算（同参同值、去 identityId 不同值）。
  const { obs, calls } = harness();
  const withId = { ...validSubmit(), identityId: 'id-1', expectedGeneration: 2, reverify: true };
  const good = await obs.execute(withId, EXEC);
  assert.equal(good.ok, true, JSON.stringify(good));
  const submit1 = calls.filter((c) => c.path === '/v1/memory/observation/submit').at(-1);
  assert.equal(submit1.body.identityId, 'id-1');
  await obs.execute(withId, EXEC);
  const submit2 = calls.filter((c) => c.path === '/v1/memory/observation/submit').at(-1);
  assert.equal(submit2.body.operationId, submit1.body.operationId, '同参 operationId 稳定');
  const { identityId: _drop, ...noId } = withId;
  await obs.execute(noId, EXEC);
  const submit3 = calls.filter((c) => c.path === '/v1/memory/observation/submit').at(-1);
  assert.notEqual(submit3.body.operationId, submit1.body.operationId,
    'Adapter operationId 含 identityId（Core canonical 不含，靠 noop/代次收敛）');
});

test('HF7-AD-02 submit 携其他 action 专属字段预校验拒绝；非 submit 既有语义不新增拒绝', async () => {
  for (const [field, value] of [
    ['limit', 10], ['offset', 0], ['viewId', 'v1'], ['mode', 'status'],
    ['focusMemoryId', 'm0'], ['associations', [{ memoryId: 'm1' }]],
  ]) {
    const bad = validateObservationShape({ ...validSubmit(), [field]: value });
    assert.ok(bad !== null && bad.field === field, field);
    assert.match(bad.message, new RegExp(`submit 不接受字段 ${field}（属于 `), field);
  }
  const { obs, calls } = harness();
  const out = await obs.execute({ ...validSubmit(), limit: 10 }, EXEC);
  assert.equal(out.ok, false);
  assert.equal(out.status, 'invalid_input');
  assert.equal(calls.length, 0, '不适用字段零 Core 调用');
  // 非 submit 读 action 携已知不适用字段保持既有提取语义，预校验不拒绝。
  assert.equal(validateObservationShape(
    { action: 'detail', identityId: 'i1', scope: 'global', scopeId: '*' }), null);
  assert.equal(validateObservationShape(
    { action: 'candidates', scope: 'global', scopeId: '*', identityId: 'i1' }), null);
});

test('HF6-AD-04 Core role 拒绝回执指导：指位置/合法值/最短纠正，retryable=false', () => {
  const c = classifyCoreError({
    code: 'INVALID_INPUT',
    message: 'evidenceRefs[1].role 必填 direct|support|correction（证据角色显式必填）',
    retryable: false,
  });
  assert.equal(c.type, 'invalid_input');
  assert.equal(c.retryable, false);
  assert.match(c.nextStep, /evidenceRefs\[i\]\.role/);
  assert.match(c.nextStep, /direct.*support.*correction/);
  assert.match(c.nextStep, /不要推定 direct/);
  const s = classifyCoreError({
    code: 'INVALID_INPUT', message: 'sources[0].role 必填 support|contradict|context', retryable: false,
  });
  assert.match(s.nextStep, /support\|contradict\|context/);
  assert.match(s.nextStep, /两套枚举/);
});
