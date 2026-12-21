/**
 * HF16-02 Adapter：guardedMutation 统一选择——明确目标/非 global/
 * target-bearing manage/submit/rescan/run 走版本化治理写入口；
 * 能力无/旧 Core 明确 unavailable 零 legacy mutation；热切换 404
 * 不 fallback；丢响应 outcome unknown + 原 batchId receipt 对账；
 * 纯 global create 保留旧合同。真实旧 Core/代理矩阵见证据包。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

const SRC = 'hf16-02-src';
const logger = { info() {}, warn() {}, error() {} };
let seq = 0;
const exec = (conv = 'conv-p1') => ({ callId: `hf16-${++seq}`, agent: { session: { id: conv } } });

const GW = {
  protocolVersion: 1, bindingAssertionV2: true, bindingAssertionSameSetV2: true, /* HF20 mock 新 Core 声明同集断言 */
  path: '/v1/memory/governance-write/v1',
  operations: ['memory_update', 'memory_manage', 'observation_submit',
    'observation_rescan', 'observation_maintenance_run'],
  globalReady: true, globalReason: 'ready', scopedReady: true, scopedReason: 'ready',
  readiness: {
    memory_update: { globalReady: true, scopedReady: true },
    memory_manage: { globalReady: true, scopedReady: true },
    observation_submit: { globalReady: true, scopedReady: true },
    observation_rescan: { globalReady: true, scopedReady: true },
    observation_maintenance_run: { globalReady: false, scopedReady: true },
  },
};
const CAPS_NEW = {
  enabled: true, scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready',
  governanceWriteV1: GW,
  // HF19：CAPS_NEW 模拟含 strict 身份解析的新 Core；CAPS_OLD 不含。
  identityResolveV1: {
    protocolVersion: 1, path: '/v1/memory/identity-resolve/v1',
    globalReady: true, scopedReady: true, strict: true,
  },
  observation: { enabled: true, operations: ['candidates', 'submit', 'maintenance', 'detail'],
    maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'],
    foregroundSnapshotV1: true, structuredClaim: true },
};
const CAPS_OLD = {
  enabled: true, scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready',
  observation: { enabled: true, operations: ['candidates', 'submit', 'maintenance', 'detail'],
    maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'] },
};
const META = { instanceId: 'inst-1', callerGate: 'related-maintenance-v1',
  linkedGate: 'linked-current-v1', scopedGovernance: 'scoped-governance-v1',
  governanceWrite: 'governance-write-v1' };

function harness(caps, handler, human = '请更正起床时间这条，置顶') { // HF17：更正动词+指代+置顶意图
  const calls = [];
  const tools = buildTools({
    config: resolveConfig({
      collaborativeEnabled: true, observationEnabled: true,
      writePolicy: 'human_turn', writeAuthorizationPhrases: ['记住', '更正'],
    }),
    client: {
      connection: {},
      call: async (method, path, opts = {}) => {
        calls.push({ method, path, body: opts.body });
        const data = path === '/v1/memory/capabilities'
          ? structuredClone(caps) : handler(method, path, opts.body);
        return opts.withMeta === true ? { data, meta: META } : data;
      },
      health: async () => null, status: () => ({}),
    },
    collector: { status: () => ({}), flush: async () => {}, sessions: new Map(),
      currentTurnKey: () => 't', turnHuman: () => ({ text: human, live: true, ended: false }),
      recheckIdentity: async () => {} },
    state: { sourceId: SRC, registered: true, identityReady: true,
      coreIdentity: { dbId: 'db1', restoreEpoch: 'e1' },
      summary: () => ({}), syncStateValid: () => true,
      conversations: () => [['conv-p1']] },
    logger, evidence: null, runtime: {},
  });
  return { calls, tool: (n) => tools.find((t) => t.name === n) };
}
const legacyWrites = (calls) => calls.filter((c) => c.method === 'POST'
  && ['/v1/memory/update', '/v1/memory/manage', '/v1/memory/observation/submit',
    '/v1/memory/observation/maintenance'].includes(c.path));

test('HF16-02 旧 Core（无 governanceWriteV1）危险写 unavailable 零 legacy 发送', async () => {
  const h = harness(CAPS_OLD, (m, path) => {
    if (path === '/v1/memory/detail') {
      return { id: 'm1', scope: 'global', scopeId: '*', text: '用户每天六点起床',
        subjectKey: 'wake_time', keywords: ['起床时间'], authority: 'inferred', revision: 1, status: 'active', restoreEpoch: 'e1', pinned: false, autoRecall: true, validFromMs: null, validToMs: null, kind: 'fact' };
    }
    return {};
  });
  const cases = [
    ['memory_update', { action: 'revise', scope: 'global', scopeId: '*', targetId: 'm1', expectedRevision: 1, pinned: true }],
    ['memory_manage', { batchId: 'b1', operations: [{ opId: 'a', action: 'create', kind: 'fact', scope: 'project', scopeId: 'p1', subjectKey: 'x', text: '项目事实', reason: 'r', evidenceRefs: [{ eventId: 1, quote: 'q', role: 'direct' }] }] }],
    ['memory_manage', { batchId: 'b2', operations: [{ opId: 'a', action: 'retire', targetId: 'm1', expectedRevision: 1, scope: 'global', scopeId: '*', reason: 'r' }] }],
    ['memory_observation', { action: 'maintenance', mode: 'rescan', scope: 'project', scopeId: 'p1' }],
    ['memory_observation', { action: 'maintenance', mode: 'run' }],
  ];
  for (const [name, args] of cases) {
    const r = await h.tool(name).execute(args, exec());
    assert.equal(r.ok, false, `${name} ${JSON.stringify(args)}`);
    assert.equal(r.data.committed, false);
  }
  assert.equal(legacyWrites(h.calls).length, 0, '零 legacy mutation 发送');
  assert.equal(h.calls.filter((c) => c.path === '/v1/memory/governance-write/v1').length, 0);
});

test('HF16-02 新 Core 危险写走新入口 envelope 完整；纯 global create 旧合同', async () => {
  const h = harness(CAPS_NEW, (m, path) => {
    if (path === '/v1/memory/detail') {
      // HF19 安全契约改变：关键词「起床时间」不再绑定 subject
      // wake_time；夹具改完整精确 subject 正例。
      return { id: 'm1', scope: 'global', scopeId: '*', text: '用户每天六点起床',
        subjectKey: '起床时间', keywords: ['起床'], authority: 'inferred', revision: 1, status: 'active', restoreEpoch: 'e1', pinned: false, autoRecall: true, validFromMs: null, validToMs: null, kind: 'fact' };
    }
    if (path === '/v1/memory/identity-resolve/v1') {
      return {
        strict: true, status: 'unique', candidateCount: 1,
        matchKind: 'exact_subject',
        target: {
          id: 'm1', memoryId: 'm1', subjectKey: '起床时间', scope: 'global',
          scopeId: '*', revision: 1, authority: 'inferred',
          status: 'active', restoreEpoch: 'e1',
        },
      };
    }
    if (path === '/v1/memory/governance-write/v1') return { committed: true, results: [] };
    if (path === '/v1/memory/manage') return { committed: true, results: [] };
    return {};
  });
  const upd = await h.tool('memory_update').execute(
    { action: 'revise', scope: 'global', scopeId: '*', targetId: 'm1', expectedRevision: 1, pinned: true }, exec());
  assert.equal(upd.ok, true, JSON.stringify(upd));
  const gwCall = h.calls.find((c) => c.path === '/v1/memory/governance-write/v1');
  assert.equal(gwCall.body.protocolVersion, 1);
  assert.equal(gwCall.body.operation, 'memory_update');
  assert.equal(gwCall.body.expectedCoreInstanceId, 'inst-1');
  assert.equal(gwCall.body.restoreEpoch, 'e1');
  assert.equal(gwCall.body.callerContext.conversationId, 'conv-p1');
  assert.equal(gwCall.body.request.targetId, 'm1');
  // 纯 global create 不协商、走旧端点
  h.calls.length = 0;
  const create = await h.tool('memory_manage').execute({
    batchId: 'b-global',
    operations: [{ opId: 'a', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'tea', text: '用户喜欢乌龙茶', reason: 'r', evidenceRefs: [{ eventId: 1, quote: 'q', role: 'direct' }] }],
  }, exec());
  assert.equal(create.ok, true);
  assert.deepEqual(h.calls.map((c) => c.path), ['/v1/memory/manage']);
});

test('HF16-02 热切换旧 Core 404 确定拒绝不 fallback', async () => {
  const h = harness(CAPS_NEW, (m, path) => {
    if (path === '/v1/memory/governance-write/v1') {
      throw Object.assign(new Error('未知路由'), { code: 'NOT_FOUND', status: 404 });
    }
    return {};
  });
  const r = await h.tool('memory_observation').execute(
    { action: 'maintenance', mode: 'rescan', scope: 'project', scopeId: 'p1' }, exec());
  assert.equal(r.ok, false);
  assert.equal(r.data.reason, 'governance_write_route_missing');
  assert.equal(r.data.committed, false);
  assert.equal(legacyWrites(h.calls).length, 0);
});

test('HF16-02 manage 丢响应 outcome unknown 后原 batchId receipt 对账不重放', async () => {
  let gwCount = 0;
  const h = harness(CAPS_NEW, (m, path) => {
    if (path === '/v1/memory/governance-write/v1') {
      gwCount += 1;
      throw Object.assign(new Error('Core 不可达'), { code: 'CORE_UNAVAILABLE', status: 0 });
    }
    if (path === '/v1/memory/manage/receipt') return { batchId: 'b-drop', committed: true, replayed: true, results: [] };
    return {};
  });
  const r = await h.tool('memory_manage').execute({
    batchId: 'b-drop',
    operations: [{ opId: 'a', action: 'create', kind: 'fact', scope: 'project', scopeId: 'p1', subjectKey: 'x', text: '项目事实', reason: 'r', evidenceRefs: [{ eventId: 1, quote: 'q', role: 'direct' }] }],
  }, exec());
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.data.result.committed, true);
  assert.equal(gwCount, 1, '治理写只发一次');
});

test('HF16-02 rescan 丢响应 outcome unknown 不重发', async () => {
  let gwCount = 0;
  const h = harness(CAPS_NEW, (m, path) => {
    if (path === '/v1/memory/governance-write/v1') {
      gwCount += 1;
      throw Object.assign(new Error('Core 请求超时'), { code: 'TIMEOUT', status: 0 });
    }
    return {};
  });
  const r = await h.tool('memory_observation').execute(
    { action: 'maintenance', mode: 'rescan', scope: 'project', scopeId: 'p1' }, exec());
  assert.equal(r.ok, false);
  assert.equal(r.data.committed, null);
  assert.equal(gwCount, 1);
});
