/**
 * HF14-05 Adapter：memory_evidence viewId/evidenceScope 全链透传、
 * 旧 Core unbound/不支持明确、foreground Core 全序快照透传与旧 Core unbound。
 * mock client（能力/回执形状镜像 Core 合同）；真实 Core 侧见
 * tests/integration/hf14-05-evidence-foreground.test.ts。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools, projectStructuredData } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

const EXEC = { callId: 'hf14', agent: { session: { id: 'sess1' } } };
const CAPS_NEW = {
  enabled: true, linkedTargetEvidenceV1: true, linkedTargetEvidenceReadyV1: true,
  linkedTargetEvidenceReasonV1: 'ready', evidenceViewPagingV1: true, evidenceLinkedOnlyV1: true,
  scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready',
  observation: {
    enabled: true, operations: ['candidates', 'submit', 'maintenance', 'detail'],
    maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'],
    foregroundSnapshotV1: true,
  },
};
const CAPS_OLD = {
  enabled: true, linkedTargetEvidenceV1: true, linkedTargetEvidenceReadyV1: true,
  linkedTargetEvidenceReasonV1: 'ready',
  observation: {
    enabled: true, operations: ['candidates', 'submit', 'maintenance', 'detail'],
    maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'],
  },
};
function harness(caps, handler) {
  const calls = [];
  const tools = buildTools({
    config: resolveConfig({ collaborativeEnabled: true, observationEnabled: true }),
    client: {
      call: async (method, path, opts = {}) => {
        calls.push({ method, path, body: opts.body });
        // HF15-01 mock 镜像真实 Core 同响应 proof（新 Core scoped+
        // linked，旧 Core 仅 linked gate）；缺 proof 降级另有专项。
        const meta = { instanceId: 'inst-1', callerGate: 'related-maintenance-v1',
          linkedGate: 'linked-current-v1',
          scopedGovernance: caps.scopedGovernanceV1 === true ? 'scoped-governance-v1' : null };
        const data = path === '/v1/memory/capabilities'
          ? structuredClone(caps) : handler(method, path, opts.body);
        return opts.withMeta === true ? { data, meta } : data;
      },
      health: async () => null, status: () => ({}),
    },
    collector: {
      status: () => ({}), flush: async () => {},
      sessions: new Map([['sess1', { id: 'sess1' }]]),
      currentTurnKey: () => 't1', turnHuman: () => null,
    },
    state: {
      sourceId: 'src1', registered: true,
      coreIdentity: { dbId: 'db1', restoreEpoch: 'e1' },
      summary: () => ({}), latestHumanEventId: () => null, syncStateValid: () => true,
    },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  });
  return { calls, tool: (n) => tools.find((t) => t.name === n) };
}
const evidenceResult = (over = {}) => ({
  items: [], total: 3, offset: 2, returned: 1, hasMore: false, nextOffset: null,
  currentEvidence: null, currentStatus: 'unavailable',
  viewId: 'ev1.abc', viewStatus: 'current', evidenceScope: 'linked_only', truncated: false,
  target: {
    memoryId: 'm1', revision: 1, requestedRevision: 1, status: 'linked_available',
    linkedTotal: 3, linkedReturned: 1, nextStep: 'use_linked_evidence',
  },
  ...over,
});

test('HF14-05a schema 含 viewId/evidenceScope 且续读全链透传', async () => {
  const h = harness(CAPS_NEW, () => evidenceResult());
  const ev = h.tool('memory_evidence');
  assert.ok(ev.parameters.properties.viewId);
  assert.deepEqual(ev.parameters.properties.evidenceScope.enum, ['mixed', 'linked_only']);
  const r = await ev.execute(
    { targetMemoryId: 'm1', targetRevision: 1, limit: 2, offset: 2, viewId: 'ev1.abc', evidenceScope: 'linked_only' },
    EXEC,
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  const sent = h.calls.find((c) => c.path === '/v1/memory/evidence').body;
  assert.equal(sent.viewId, 'ev1.abc');
  assert.equal(sent.evidenceScope, 'linked_only');
  assert.equal(sent.targetEvidenceMode, 'linked_current');
  assert.equal(r.data.result.evidenceScope, 'linked_only');
  // compact 投影不丢控制状态。
  const projected = projectStructuredData(r.data);
  const text = JSON.stringify(projected);
  assert.match(text, /linked_only/);
  assert.match(text, /ev1\.abc/);
});

test('HF14-05b 非法 viewId/evidenceScope/无目标零 Core 调用拒绝', async () => {
  const h = harness(CAPS_NEW, () => evidenceResult());
  const ev = h.tool('memory_evidence');
  for (const args of [
    { targetMemoryId: 'm1', viewId: '' },
    { targetMemoryId: 'm1', viewId: 'x'.repeat(513) },
    { targetMemoryId: 'm1', evidenceScope: 'bogus' },
    { viewId: 'ev1.abc' },
    { evidenceScope: 'linked_only' },
  ]) {
    const r = await ev.execute(args, EXEC);
    assert.equal(r.ok, false, JSON.stringify(args));
  }
  assert.equal(h.calls.filter((c) => c.path === '/v1/memory/evidence').length, 0);
});

test('HF14-05c 旧 Core：linked_only 明确不支持不降级 mixed；viewId 续读标 unbound', async () => {
  const h = harness(CAPS_OLD, () => evidenceResult({ viewId: undefined, viewStatus: undefined, evidenceScope: undefined }));
  const ev = h.tool('memory_evidence');
  const r1 = await ev.execute({ targetMemoryId: 'm1', targetRevision: 1, evidenceScope: 'linked_only' }, EXEC);
  assert.equal(r1.ok, false);
  assert.match(JSON.stringify(r1), /linked_only_unsupported/);
  assert.equal(h.calls.filter((c) => c.path === '/v1/memory/evidence').length, 0);
  const r2 = await ev.execute({ targetMemoryId: 'm1', targetRevision: 1, offset: 2, viewId: 'ev1.abc' }, EXEC);
  assert.equal(r2.ok, true, JSON.stringify(r2));
  const sent = h.calls.find((c) => c.path === '/v1/memory/evidence').body;
  assert.equal('viewId' in sent, false);
  assert.equal(r2.data.result.viewStatus, 'unbound_legacy');
  assert.match(r2.data.guidance, /unbound_legacy/);
});

test('HF14-05d 竞态旧 Core 未知 viewId 字段：回退一次并标 unbound', async () => {
  let n = 0;
  const h = harness(CAPS_NEW, () => {
    n += 1;
    if (n === 1) {
      const err = new Error('未知字段 viewId');
      err.code = 'INVALID_INPUT';
      throw err;
    }
    return evidenceResult({ viewId: undefined, viewStatus: undefined, evidenceScope: undefined });
  });
  const ev = h.tool('memory_evidence');
  const r = await ev.execute(
    { targetMemoryId: 'm1', targetRevision: 1, offset: 2, viewId: 'ev1.abc', evidenceScope: 'mixed' },
    EXEC,
  );
  assert.equal(r.ok, true, JSON.stringify(r));
  const sent = h.calls.filter((c) => c.path === '/v1/memory/evidence');
  assert.equal(sent.length, 2);
  assert.equal('viewId' in sent[1].body, false);
  assert.equal('evidenceScope' in sent[1].body, false);
  // HF15-01 重试只退 local，不把 target 发给 legacy 接口。
  assert.equal('targetMemoryId' in sent[1].body, false);
  assert.equal(r.data.result.viewStatus, 'unbound_legacy');
});

test('HF14-05e foreground 新 Core 全序 viewId 透传、stale 透传', async () => {
  let coreView = 'fg1.2.aaaaaaaaaaaaaaaa';
  const h = harness(CAPS_NEW, (m, p, body) => {
    if (body.viewId !== undefined && body.viewId !== coreView) {
      return {
        available: true, items: [], total: 2, offset: 0, returned: 0, hasMore: true,
        nextOffset: 0, modelCalls: 0, viewStatus: 'stale', viewId: coreView, restart: true,
      };
    }
    return {
      available: true, total: 2, offset: body.offset, returned: 1, modelCalls: 0,
      hasMore: body.offset === 0, nextOffset: body.offset === 0 ? 1 : null,
      viewStatus: 'current', viewId: coreView,
      items: [{ queueId: `q${body.offset}`, identityId: `i${body.offset}`, targetGeneration: 1, updatedMs: 1 }],
    };
  });
  const obs = h.tool('memory_observation');
  const p1 = await obs.execute({ action: 'maintenance', mode: 'foreground', limit: 1, offset: 0 }, EXEC);
  assert.equal(p1.data.result.viewId, coreView);
  assert.equal(p1.data.result.viewStatus, 'current');
  coreView = 'fg1.2.bbbbbbbbbbbbbbbb'; // 后页等量变化（Core 指纹变）
  const p2 = await obs.execute(
    { action: 'maintenance', mode: 'foreground', limit: 1, offset: 1, viewId: 'fg1.2.aaaaaaaaaaaaaaaa' },
    EXEC,
  );
  assert.equal(p2.data.result.viewStatus, 'stale');
  assert.equal(p2.data.result.restart, true);
  const sent = h.calls.filter((c) => c.path.endsWith('/maintenance'));
  assert.equal(sent[1].body.viewId, 'fg1.2.aaaaaaaaaaaaaaaa');
});

test('HF14-05f foreground 旧 Core 明确 unbound_legacy 不冒充 current', async () => {
  const h = harness(CAPS_OLD, (m, p, body) => ({
    available: true, total: 1, offset: body.offset, returned: 1, modelCalls: 0,
    hasMore: false, nextOffset: null,
    items: [{ queueId: 'q0', identityId: 'i0', scope: 'global', scopeId: '*', targetGeneration: 1, updatedMs: 1 }],
  }));
  const obs = h.tool('memory_observation');
  // HF15-01 旧 Core 无 scope foreground 不发送（治理视图 unavailable）；
  // 显式 global 旧路径保留并标 unbound_legacy。
  const denied = await obs.execute({ action: 'maintenance', mode: 'foreground', limit: 1, offset: 0 }, EXEC);
  assert.equal(denied.ok, false, JSON.stringify(denied));
  const p1 = await obs.execute(
    { action: 'maintenance', mode: 'foreground', scope: 'global', scopeId: '*', limit: 1, offset: 0 }, EXEC);
  assert.equal(p1.data.result.viewStatus, 'unbound_legacy');
  assert.match(p1.data.result.viewId, /^fg1\.1\.[0-9a-f]{16}$/);
  const sent = h.calls.filter((c) => c.path.endsWith('/maintenance'));
  assert.equal('viewId' in sent[0].body, false);
});
