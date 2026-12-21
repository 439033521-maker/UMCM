import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools, renderStructuredResult, renderResult } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

function parse(part) {
  return JSON.parse(part.text.slice(part.text.indexOf('\n') + 1));
}

test('Hotfix1 R02 20 项回执分页渲染：身份完整、续页累计无遗漏', () => {
  const results = Array.from({ length: 20 }, (_, i) => ({
    opId: `op-${i}-${'x'.repeat(60)}`, action: 'create', outcome: 'applied',
    memoryId: `mem-${i}-${'y'.repeat(36)}`, revision: 1, state: 'active', reason: 'r'.repeat(160),
  }));
  const seen = [];
  let offset = 0;
  while (offset !== null) {
    const page = results.slice(offset);
    const data = {
      result: {
        protocolVersion: 1, batchId: 'b20', committed: true, replayed: offset > 0,
        results: page, totalResults: 20, returnedResults: page.length, offset,
        hasMore: false, nextOffset: null,
      },
    };
    const [part] = renderStructuredResult({}, { status: 'ok', message: '', data }, 4000);
    assert.ok(part.text.length <= 4000, `模型可见长度 ${part.text.length} 不超预算`);
    const r = parse(part).result;
    assert.equal(r.totalResults, 20);
    assert.equal(r.offset, offset);
    assert.equal(r.returnedResults, r.results.length);
    for (const item of r.results) {
      const original = results.find((x) => x.opId === item.opId);
      assert.ok(original, 'opId 完整');
      assert.equal(item.memoryId, original.memoryId, 'memoryId 不摘要');
      assert.equal(item.outcome, 'applied');
      seen.push(item.opId);
    }
    if (r.hasMore) {
      assert.equal(r.nextOffset, offset + r.returnedResults);
      assert.equal(r.receiptContinuation.receiptOffset, r.nextOffset);
      assert.equal(r.receiptContinuation.batchId, 'b20');
    } else {
      assert.equal(r.nextOffset, null);
    }
    offset = r.nextOffset;
  }
  assert.equal(seen.length, 20);
  assert.equal(new Set(seen).size, 20);
});

test('Hotfix1 R02 1/10 项回执完整返回 hasMore=false', () => {
  for (const n of [1, 10]) {
    const results = Array.from({ length: n }, (_, i) => ({
      opId: `o${i}`, action: 'create', outcome: 'applied', memoryId: `m${i}`, revision: 1, state: 'active',
    }));
    const data = { result: { batchId: 'b', committed: true, results, totalResults: n, returnedResults: n, offset: 0, hasMore: false, nextOffset: null } };
    const [part] = renderStructuredResult({}, { status: 'ok', message: '', data }, 4000);
    const r = parse(part).result;
    assert.equal(r.results.length, n);
    assert.equal(r.hasMore, false);
    assert.equal(r.nextOffset, null);
  }
});

test('Hotfix1 R02 证据长列表分页：身份完整、正文摘要标记、续页衔接', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    eventId: 100 + i, sourceId: 'src', conversationId: 'c1', eventKey: `key-${i}`,
    actor: 'human', occurredMs: i, text: '证据正文'.repeat(150), truncated: false, independent: true, current: i === 0,
  }));
  const seen = [];
  let offset = 0;
  while (offset !== null) {
    const page = items.slice(offset, offset + 20);
    const data = {
      result: {
        items: page, total: 20, offset, returned: page.length,
        hasMore: offset + page.length < 20, nextOffset: offset + page.length < 20 ? offset + page.length : null,
        currentEvidence: offset === 0 ? items[0] : null,
      },
    };
    const [part] = renderStructuredResult({}, { status: 'ok', message: '', data }, 4000);
    assert.ok(part.text.length <= 4000);
    const r = parse(part).result;
    assert.equal(r.total, 20);
    for (const item of r.items) {
      assert.equal(item.eventKey, `key-${item.eventId - 100}`, '身份完整');
      seen.push(item.eventId);
    }
    offset = r.nextOffset;
  }
  assert.equal(new Set(seen).size, 20);
});

test('Hotfix1 R02 详情长历史分页渲染', () => {
  const versionStates = Array.from({ length: 50 }, (_, i) => ({
    revision: i + 1, factStatus: 'asserted', factFromMs: i, factToMs: null, changeKind: 'fact_change',
  }));
  const data = {
    result: {
      memoryId: 'm1', text: '正文'.repeat(300), truncated: true, versionStates,
      versionStatesTotal: 50, versionStatesReturned: 50, versionOffset: 0,
      versionHasMore: false, nextVersionOffset: null,
    },
  };
  const [part] = renderStructuredResult({}, { status: 'ok', message: '', data }, 4000);
  assert.ok(part.text.length <= 4000);
  const r = parse(part).result;
  assert.equal(r.versionStatesTotal, 50);
  assert.equal(r.versionStatesReturned, r.versionStates.length);
  if (r.versionHasMore) assert.equal(r.nextVersionOffset, r.versionStates.length);
  assert.equal(r.versionStates[0].revision, 1);
});

test('Hotfix1 R02 旧工具渲染行为不变，关闭时无协作工具', () => {
  const data = { items: Array.from({ length: 50 }, (_, i) => ({ id: i, text: 'x'.repeat(200) })) };
  const [part] = renderResult({}, { status: 'ok', message: '', data }, 4000);
  assert.ok(part.text.includes('结果已截断'), '旧 renderResult 保持原截断标注');
  const deps = {
    config: resolveConfig({}),
    client: { call: async () => ({}), health: async () => null, status: () => ({}) },
    collector: { status: () => ({}), flush: async () => {} },
    state: { sourceId: 's', registered: false, coreIdentity: {}, summary: () => ({}) },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  };
  const tools = buildTools(deps);
  assert.equal(tools.some((t) => t.name.startsWith('memory_manage')), false);
  assert.equal(tools.some((t) => t.name === 'memory_search'), true);
});

test('Hotfix1 R03 Adapter 仅在 turnHuman 与 ACK 映射一致时传 currentEventId', async () => {
  const calls = [];
  let latest = { eventId: 42, eventKey: 'key-current' };
  const deps = {
    config: resolveConfig({ collaborativeEnabled: true }),
    client: {
      call: async (method, path, opts) => { calls.push({ method, path, body: opts.body }); return { currentStatus: 'unavailable' }; },
      health: async () => null, status: () => ({}),
    },
    collector: {
      sessions: new Map(), status: () => ({}), flush: async () => {}, recheckIdentity: async () => {},
      currentTurnKey: () => 'turn-1',
      turnHuman: (id) => (id === 'c1' ? { eventKey: 'key-current', live: true } : null),
    },
    state: {
      sourceId: 'src', registered: true, coreIdentity: { restoreEpoch: 'epoch-1' }, summary: () => ({}),
      latestHumanEventId: () => latest, syncStateValid: () => true,
    },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  };
  const evidenceTool = buildTools(deps).find((t) => t.name === 'memory_evidence');
  const exec = { callId: 'r03', agent: { session: { id: 'c1' } } };

  await evidenceTool.execute({}, exec);
  assert.equal(calls.at(-1).path, '/v1/memory/evidence');
  assert.equal(calls.at(-1).body.currentEventId, 42, '已摄入且 eventKey 一致才声明当前');
  assert.equal(calls.at(-1).body.restoreEpoch, 'epoch-1');

  latest = { eventId: 41, eventKey: 'key-history' };
  await evidenceTool.execute({}, exec);
  assert.equal('currentEventId' in calls.at(-1).body, false, '历史 ACK 不替代当轮');

  latest = null;
  await evidenceTool.execute({}, exec);
  assert.equal('currentEventId' in calls.at(-1).body, false, '当轮仍在队列未 ACK 时不声明当前');

  latest = { eventId: 42, eventKey: 'key-current' };
  await evidenceTool.execute({}, { callId: 'r03-switch', agent: { session: { id: 'c2' } } });
  assert.equal('currentEventId' in calls.at(-1).body, false, '会话切换不沿用其他会话当轮关联');
});

test('Hotfix1 R02 Adapter receiptOffset 只读续页不重新执行管理批次', async () => {
  const calls = [];
  const deps = {
    config: resolveConfig({ collaborativeEnabled: true }),
    client: {
      call: async (method, path, opts) => {
        calls.push({ method, path, body: opts.body });
        if (path === '/v1/memory/capabilities') {
          const caps = { enabled: true, scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready' };
          return opts.withMeta === true
            ? { data: caps, meta: { instanceId: 'inst-1', callerGate: 'caller-gate-v1', linkedGate: null, scopedGovernance: 'scoped-governance-v1' } }
            : caps;
        }
        const data = { batchId: 'b20', results: [] };
        return opts.withMeta === true
          ? { data, meta: { instanceId: 'inst-1', callerGate: 'caller-gate-v1', linkedGate: null, scopedGovernance: 'scoped-governance-v1' } }
          : data;
      },
      health: async () => null, status: () => ({}),
    },
    collector: {
      sessions: new Map(), status: () => ({}), flush: async () => {}, currentTurnKey: () => 'turn-1',
    },
    state: { sourceId: 'src', registered: true, coreIdentity: { restoreEpoch: 'epoch-1' }, summary: () => ({}) },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  };
  const manageTool = buildTools(deps).find((t) => t.name === 'memory_manage');
  const out = await manageTool.execute(
    { batchId: 'b20', receiptOffset: 12, receiptLimit: 8 },
    { callId: 'r02', agent: { session: { id: 'c1' } } },
  );
  assert.equal(out.ok, true);
  // HF14-01：receipt 前可有一次 capabilities 协商（只读）；管理批次绝不重执行。
  assert.deepEqual(calls.filter((c) => c.path !== '/v1/memory/capabilities'), [{
    method: 'POST', path: '/v1/memory/manage/receipt',
    body: { batchId: 'b20', sourceId: 'src', offset: 12, limit: 8, callerContext: { sourceId: 'src', conversationId: 'c1', epoch: 'epoch-1' } },
  }]);
});
