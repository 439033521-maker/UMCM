import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools, OBSERVATION_TOOL_NAMES } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

const EXEC = { callId: 'obs-1', agent: { session: { id: 'sess1' } } };
const CAPS_ON = {
  protocolVersion: 1, enabled: true, scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready',
  observation: { protocolVersion: 2, enabled: true, recallEnabled: false, operations: ['candidates', 'submit', 'maintenance', 'detail'] },
};

/**
 * handler(method, path, body) 返回 Core data 或抛带 code/status 的错误。
 * 记录全部调用以断言协商顺序与「未调用」。
 */
function harness({ config: cfg = { observationEnabled: true }, handler, epoch = 'epoch-1' } = {}) {
  const calls = [];
  const state = {
    sourceId: 'test-src', registered: false,
    coreIdentity: { dbId: 'db-1', restoreEpoch: epoch },
    summary: () => ({}),
  };
  const deps = {
    config: resolveConfig(cfg),
    client: {
      call: async (method, path, opts = {}) => {
        calls.push({ method, path, body: opts.body });
        const data = handler(method, path, opts.body);
        return opts.withMeta === true ? { data, meta: { instanceId: 'inst-1', callerGate: 'related-maintenance-v1', linkedGate: 'linked-current-v1', scopedGovernance: 'scoped-governance-v1' } } : data;
      },
      health: async () => null, status: () => ({}),
    },
    collector: {
      status: () => ({}), flush: async () => {},
      sessions: new Map(), currentTurnKey: () => 'turn-1', turnHuman: () => null,
    },
    state,
    logger: { info() {}, warn() {}, error() {} },
    evidence: null,
    runtime: {},
  };
  const tools = buildTools(deps);
  return { calls, state, tools, obs: tools.find((t) => t.name === 'memory_observation') };
}

const okHandler = (result = { ok: true }) => (method, path) => {
  if (method === 'GET' && path === '/v1/memory/capabilities') return structuredClone(CAPS_ON);
  if (method === 'POST' && path.startsWith('/v1/memory/observation/')) return result;
  if (method === 'POST' && path === '/v1/memory/search') return { items: [] };
  throw Object.assign(new Error(`unexpected ${method} ${path}`), { code: 'NOT_FOUND', status: 404 });
};

test('M4.2 R11 本地关：默认不暴露归纳工具，旧工具仍在且可用', async () => {
  const { tools, calls } = harness({ config: {}, handler: okHandler() });
  assert.equal(tools.some((t) => t.name === 'memory_observation'), false);
  const search = tools.find((t) => t.name === 'memory_search');
  assert.ok(search, '旧工具 memory_search 应存在');
  const out = await search.execute({ query: 'x' }, EXEC);
  assert.equal(out.ok, true);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`), ['POST /v1/memory/search'],
    '旧工具不应触发 observation 能力协商');
});

test('M4.2 R11 本地开+Core开：先协商 capabilities 再执行，白名单转发分页/viewId', async () => {
  const { obs, calls } = harness({ handler: okHandler({ candidates: [], viewId: 'v2', hasMore: false }) });
  assert.ok(obs);
  for (const logical of OBSERVATION_TOOL_NAMES) assert.equal(logical, 'memory.observation');
  const out = await obs.execute(
    { action: 'candidates', scope: 'global', scopeId: '*', offset: 20, limit: 10, viewId: 'v1' }, EXEC);
  assert.equal(out.ok, true);
  assert.deepEqual(calls.map((c) => `${c.method} ${c.path}`),
    ['GET /v1/memory/capabilities', 'POST /v1/memory/observation/candidates']);
  assert.deepEqual(calls[1].body, { scope: 'global', scopeId: '*', viewId: 'v1', limit: 10, offset: 20,
    callerContext: { sourceId: 'test-src', conversationId: 'sess1', epoch: 'epoch-1' } });
});

test('M4.2 R11 submit 由适配器注入可信 restoreEpoch；模型传入 restoreEpoch/未知字段拒绝且不调用 Core', async () => {
  const { obs, calls } = harness({ handler: okHandler({ committed: true }) });
  const bad = await obs.execute({ action: 'submit', scope: 'global', scopeId: '*', restoreEpoch: 'forged' }, EXEC);
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 'invalid_input');
  assert.equal(calls.length, 0);
  const out = await obs.execute({
    action: 'submit', scope: 'global', scopeId: '*', topicKey: 't', facetKey: 'f', text: '归纳',
    sources: [{ memoryId: 'm1', revision: 1, role: 'support' }],
    evidenceRefs: [{ eventId: 1, quote: '原文片段', role: 'support' }], // HF6 合法形状
  }, EXEC);
  assert.equal(out.ok, true);
  assert.equal(calls[1].body.restoreEpoch, 'epoch-1');
});

test('M4.2 R11 Core关：observation.enabled=false 明确不可用、不执行、旧工具不受影响', async () => {
  const handler = (method, path) => {
    if (path === '/v1/memory/capabilities') {
      return { enabled: true, observation: { enabled: false, operations: ['candidates', 'submit', 'maintenance', 'detail'] } };
    }
    if (path === '/v1/memory/search') return { items: [] };
    throw new Error('不应执行 observation');
  };
  const { obs, tools, calls } = harness({ handler });
  const out = await obs.execute({ action: 'candidates', scope: 'global', scopeId: '*' }, EXEC);
  assert.equal(out.ok, false);
  assert.equal(out.status, 'observation_unavailable');
  assert.equal(out.data.reason, 'core_observation_disabled');
  assert.equal(calls.some((c) => c.path.startsWith('/v1/memory/observation/')), false);
  const search = await tools.find((t) => t.name === 'memory_search').execute({ query: 'x' }, EXEC);
  assert.equal(search.ok, true, 'Core 关归纳时旧工具照常');
});

test('M4.2 R11 旧Core：capabilities 无 observation 段 / 404 / operations 缺 action / 路由 404 均明确不可用', async () => {
  const cases = [
    ['无 observation 段', () => ({ protocolVersion: 1, enabled: true, operations: ['create'] }), 'core_capability_missing'],
    ['capabilities 404', () => { throw Object.assign(new Error('not found'), { code: 'NOT_FOUND', status: 404 }); }, 'core_capability_missing'],
    ['operations 缺 action', () => ({ observation: { enabled: true, operations: ['detail'] } }), 'core_operation_unsupported'],
    ['operations 非数组', () => ({ observation: { enabled: true, operations: 'candidates' } }), 'core_operation_unsupported'],
  ];
  for (const [label, capsFn, reason] of cases) {
    const { obs, calls } = harness({
      handler: (method, path) => {
        if (path === '/v1/memory/capabilities') return capsFn();
        throw new Error(`不应执行：${label}`);
      },
    });
    const out = await obs.execute({ action: 'candidates', scope: 'global', scopeId: '*' }, EXEC);
    assert.equal(out.ok, false, label);
    assert.equal(out.status, 'observation_unavailable', label);
    assert.equal(out.data.reason, reason, label);
    assert.equal(calls.length, 1, label);
  }
  // 协商通过但 observation 路由 404（混合版本）：不伪造成功。
  const { obs } = harness({
    handler: (method, path) => {
      if (path === '/v1/memory/capabilities') return structuredClone(CAPS_ON);
      throw Object.assign(new Error('not found'), { code: 'NOT_FOUND', status: 404 });
    },
  });
  const out = await obs.execute({ action: 'detail', identityId: 'i1' }, EXEC);
  assert.equal(out.ok, false);
  assert.equal(out.status, 'observation_unavailable');
  assert.equal(out.data.reason, 'core_operation_missing');
});

test('M4.2 R11 epoch变化重核：每次调用新鲜协商，不缓存跨 epoch 结论，submit 用当前 epoch', async () => {
  let capsEnabled = true;
  const { obs, calls, state } = harness({
    handler: (method, path) => {
      if (path === '/v1/memory/capabilities') {
        const caps = structuredClone(CAPS_ON);
        caps.observation.enabled = capsEnabled;
        return caps;
      }
      return { committed: true };
    },
  });
  const submit = { action: 'submit', scope: 'global', scopeId: '*', topicKey: 't', facetKey: 'f', text: 'x', sources: [], evidenceRefs: [] };
  assert.equal((await obs.execute(submit, EXEC)).ok, true);
  // 恢复切换：epoch 变化且新 Core 关闭归纳——旧的「可用」结论不得复用。
  state.coreIdentity = { dbId: 'db-1', restoreEpoch: 'epoch-2' };
  capsEnabled = false;
  const second = await obs.execute(submit, EXEC);
  assert.equal(second.ok, false);
  assert.equal(second.data.reason, 'core_observation_disabled');
  assert.equal(calls.filter((c) => c.path === '/v1/memory/capabilities').length, 2, '每次调用都协商');
  assert.equal(calls.filter((c) => c.path === '/v1/memory/observation/submit').length, 1);
  // 新 epoch 下 Core 重新开启：submit 注入新 epoch，而非缓存的旧 epoch。
  capsEnabled = true;
  assert.equal((await obs.execute(submit, EXEC)).ok, true);
  const submits = calls.filter((c) => c.path === '/v1/memory/observation/submit');
  assert.equal(submits[0].body.restoreEpoch, 'epoch-1');
  assert.equal(submits[1].body.restoreEpoch, 'epoch-2');
});

test('M4.2 R11 capabilities 携带 restoreEpoch 且与本地身份不一致时拒绝执行', async () => {
  const { obs, calls } = harness({
    handler: (method, path) => {
      if (path === '/v1/memory/capabilities') return { ...structuredClone(CAPS_ON), restoreEpoch: 'epoch-9' };
      throw new Error('不应执行');
    },
  });
  const out = await obs.execute({ action: 'candidates', scope: 'global', scopeId: '*' }, EXEC);
  assert.equal(out.ok, false);
  assert.equal(out.data.reason, 'restore_epoch_changed');
  assert.equal(calls.length, 1);
});

test('M4.2 R11 分页参数正式校验：offset/limit/viewId 非法拒绝且零 Core 调用，边界值放行', async () => {
  const invalidArgs = [
    { offset: -1 }, { offset: 1.5 }, { offset: '1' }, { offset: 10001 }, { offset: null },
    { limit: 0 }, { limit: 51 }, { limit: 2.5 }, { limit: '10' }, { limit: Number.NaN },
    { viewId: '' }, { viewId: 123 }, { viewId: null }, { viewId: 'x'.repeat(513) },
    { expectedGeneration: -1 }, { reverify: 'yes' }, { keywords: ['ok', 1] }, { sources: [null] },
  ];
  for (const extra of invalidArgs) {
    const { obs, calls } = harness({ handler: okHandler() });
    const out = await obs.execute({ action: 'detail', identityId: 'i1', ...extra }, EXEC);
    assert.equal(out.ok, false, JSON.stringify(extra));
    assert.equal(out.status, 'invalid_input', JSON.stringify(extra));
    assert.equal(calls.length, 0, `非法分页不得调用 Core：${JSON.stringify(extra)}`);
  }
  const { obs, calls } = harness({ handler: okHandler({ dependencies: [] }) });
  const out = await obs.execute(
    { action: 'detail', identityId: 'i1', offset: 10000, limit: 50, viewId: 'view-abc' }, EXEC);
  assert.equal(out.ok, true);
  assert.deepEqual(
    { offset: calls[1].body.offset, limit: calls[1].body.limit, viewId: calls[1].body.viewId },
    { offset: 10000, limit: 50, viewId: 'view-abc' });
  const first = await obs.execute({ action: 'detail', identityId: 'i1', offset: 0, limit: 1 }, EXEC);
  assert.equal(first.ok, true);
});

test('M4.2 R11 长结果有界：toolRenderMaxChars 放大时归纳结果仍 ≤4000 且 JSON 可解析', async () => {
  const longResult = {
    viewId: 'view-long', viewStatus: 'current', hasMore: true, nextOffset: 50, totalCandidates: 500,
    candidates: Array.from({ length: 50 }, (_, i) => ({
      memoryId: `m${i}`, revision: 1, eligible: true, textPreview: '归纳候选正文'.repeat(120),
    })),
  };
  const { obs } = harness({
    config: { observationEnabled: true, toolRenderMaxChars: 20000 },
    handler: okHandler(longResult),
  });
  const args = { action: 'candidates', scope: 'global', scopeId: '*', limit: 50 };
  const out = await obs.execute(args, EXEC);
  assert.equal(out.ok, true);
  const [part] = obs.output.render(args, out);
  assert.ok(part.text.length <= 4000, `渲染长度 ${part.text.length} 必须 ≤4000`);
  const parsed = JSON.parse(part.text.slice(part.text.indexOf('\n') + 1));
  assert.ok(parsed.result, '结构化结果应保留 result');
});
