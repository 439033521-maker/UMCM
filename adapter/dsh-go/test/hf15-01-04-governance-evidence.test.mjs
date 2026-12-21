/**
 * HF15-01/04：统一治理请求/响应合同 + 精确证据默认。
 * - mock 旧 Core 矩阵：非 global 治理不发送/不返回，显式 global 与
 *   local 保留，明确 linked_only 不降级 legacy 原文。
 * - mock proof 缺失/换 instance：治理 payload 不进回执，写 outcome unknown。
 * - 真实 Core HTTP（dist createHttpServer + 普通 adapterToken + 真
 *   buildTools）：detail 同项目 sourcesTotal=1、默认 linked_only 精确
 *   视图 vs 显式 mixed、unbound foreground 只见 global。
 * 真实 HF13/HF14/HF15 dist 组合见 evidence probe（工程证据包）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { CoreClient } from '../lib/core-client.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);
const helpers = req(join(APP, 'dist/tests/helpers.js'));
const { ingestBatch } = req(join(APP, 'dist/src/core/ingest.js'));
const { parseBatch } = req(join(APP, 'dist/src/contracts/events.js'));
const { parseCollaborativeBatch } = req(join(APP, 'dist/src/contracts/collaborative.js'));
const { applyCollaborativeBatchSafe } = req(join(APP, 'dist/src/core/collaborative.js'));
const { submitObservation } = req(join(APP, 'dist/src/core/observation.js'));
const { applyProjectWrite } = req(join(APP, 'dist/src/core/task.js'));
const { createHttpServer } = req(join(APP, 'dist/src/transport/http.js'));
const { Logger } = req(join(APP, 'dist/src/runtime/logger.js'));
const runtimeCfg = req(join(APP, 'dist/src/runtime/config.js'));
const { randomUUID } = req('node:crypto');

const SRC = 'hf15-src';
const logger = { info() {}, warn() {}, error() {} };
let seq = 0;
const exec = (conv) => ({ callId: `hf15-${++seq}`, agent: { session: { id: conv } } });

// HF16 真实 capabilities 形状（来源已绑定：global/scoped readiness 分开）。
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
const CAPS_NEW = {
  enabled: true, linkedTargetEvidenceV1: true, linkedTargetEvidenceReadyV1: true,
  linkedTargetEvidenceReasonV1: 'ready', evidenceViewPagingV1: true, evidenceLinkedOnlyV1: true,
  scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready',
  governanceWriteV1: GOVERNANCE_WRITE_V1,
  observation: { enabled: true, operations: ['candidates', 'submit', 'maintenance', 'detail'],
    maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'], foregroundSnapshotV1: true },
};
const CAPS_OLD_BINDING = {
  enabled: true, linkedTargetEvidenceV1: false, linkedTargetEvidenceReadyV1: false,
  linkedTargetEvidenceReasonV1: 'binding_required',
  observation: { enabled: true, operations: ['candidates', 'submit', 'maintenance', 'detail'],
    maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'] },
};
const META = { instanceId: 'inst-1', callerGate: 'related-maintenance-v1',
  linkedGate: 'linked-current-v1', scopedGovernance: 'scoped-governance-v1',
  governanceWrite: 'governance-write-v1' };

function mockHarness(caps, handler, meta = META) {
  const calls = [];
  const tools = buildTools({
    config: resolveConfig({ collaborativeEnabled: true, observationEnabled: true }),
    client: {
      connection: {},
      call: async (method, path, opts = {}) => {
        calls.push({ method, path, body: opts.body });
        const data = path === '/v1/memory/capabilities'
          ? structuredClone(caps) : handler(method, path, opts.body);
        return opts.withMeta === true ? { data, meta } : data;
      },
      health: async () => null, status: () => ({}),
    },
    collector: { status: () => ({}), flush: async () => {}, sessions: new Map(),
      currentTurnKey: () => 't', turnHuman: () => null, recheckIdentity: async () => {} },
    state: { sourceId: SRC, registered: true,
      coreIdentity: { dbId: 'db1', restoreEpoch: 'e1' },
      summary: () => ({}), syncStateValid: () => true, conversations: () => [] },
    logger, evidence: null, runtime: {},
  });
  return { calls, tool: (n) => tools.find((t) => t.name === n) };
}

test('HF15-01 旧 Core：非 global 治理不发送，显式 global/local 保留', async () => {
  const h = mockHarness(CAPS_OLD_BINDING, (m, path, body) => {
    if (path.endsWith('/maintenance')) return { available: true, total: 1, offset: 0, returned: 1,
      hasMore: false, nextOffset: null, items: [{ queueId: 'q', identityId: 'g', scope: 'global', scopeId: '*', targetGeneration: 1, updatedMs: 1 }] };
    if (path === '/v1/memory/detail') return { memoryId: 'm1', scope: 'project', scopeId: 'p2',
      text: '普通正文', revision: 1, viewStatus: 'current', sources: [{ eventId: 9, revision: 1, role: 'direct' }],
      sourcesTotal: 1, observationState: null, versionStates: [{ revision: 1 }] };
    if (path === '/v1/memory/evidence') return { items: [{ eventId: 1, sourceId: SRC, conversationId: 'live', text: '本地原话' }],
      total: 1, offset: 0, returned: 1, hasMore: false, nextOffset: null, currentStatus: 'unavailable' };
    return {};
  }, { ...META, scopedGovernance: null });
  const obs = h.tool('memory_observation');
  for (const args of [
    { action: 'maintenance', mode: 'foreground' },
    { action: 'detail', identityId: 'id-p2' },
    { action: 'candidates', scope: 'project', scopeId: 'p2' },
    { action: 'maintenance', mode: 'status' },
  ]) {
    const r = await obs.execute(args, exec('live'));
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.data.reason, 'scoped_governance_not_ready');
  }
  assert.equal(h.calls.filter((c) => c.path.includes('/observation/')).length, 0,
    '旧 Core 非 global 治理零发送');
  const fg = await obs.execute(
    { action: 'maintenance', mode: 'foreground', scope: 'global', scopeId: '*' }, exec('live'));
  assert.equal(fg.ok, true, JSON.stringify(fg));
  assert.equal(fg.data.result.total, 1);
  const receipt = await h.tool('memory_manage').execute(
    { batchId: 'b-p2', receiptOffset: 0 }, exec('live'));
  assert.equal(receipt.ok, false);
  assert.equal(h.calls.filter((c) => c.path.endsWith('/receipt')).length, 0);
  const detail = await h.tool('memory_detail').execute({ memoryId: 'm1' }, exec('live'));
  assert.equal(detail.ok, true);
  assert.equal(detail.data.result.text, '普通正文', '普通显式读保留');
  assert.equal(detail.data.result.sourcesTotal, null, '治理计数 unavailable 不伪装 0');
  assert.deepEqual(detail.data.result.sources, []);
  assert.equal(detail.data.result.governanceStatus, 'unavailable');
});

test('HF15-04 旧 Core binding_required：明确 linked_only 不降级，默认只取 local 不发 target', async () => {
  const h = mockHarness(CAPS_OLD_BINDING, () => ({
    items: [{ eventId: 1, sourceId: SRC, conversationId: 'live', text: '本地原话' }],
    total: 1, offset: 0, returned: 1, hasMore: false, nextOffset: null, currentStatus: 'unavailable',
  }), { ...META, scopedGovernance: null });
  const ev = h.tool('memory_evidence');
  const explicit = await ev.execute(
    { targetMemoryId: 'm-p2', targetRevision: 1, evidenceScope: 'linked_only' }, exec('live'));
  assert.equal(explicit.ok, false);
  assert.match(JSON.stringify(explicit), /linked_only_unsupported/);
  assert.equal(h.calls.filter((c) => c.path === '/v1/memory/evidence').length, 0,
    '明确 linked_only 不发送 legacy 请求');
  const def = await ev.execute({ targetMemoryId: 'm-p2', targetRevision: 1 }, exec('live'));
  assert.equal(def.ok, true, JSON.stringify(def));
  const sent = h.calls.find((c) => c.path === '/v1/memory/evidence').body;
  assert.equal('targetMemoryId' in sent, false, '不把 target 发给 legacy 接口');
  assert.equal(def.data.result.target.status, 'linked_binding_required');
  assert.equal(def.data.result.target.linkedTotal, null);
});

test('HF15-04 默认精确：省略 evidenceScope 主动 linked_only 并 echo，显式 mixed 保持', async () => {
  const h = mockHarness(CAPS_NEW, (m, path, body) => ({
    items: [], total: 0, offset: 0, returned: 0, hasMore: false, nextOffset: null,
    currentStatus: 'unavailable', evidenceScope: body.evidenceScope, viewStatus: 'current',
    target: { memoryId: 'm1', revision: 1, requestedRevision: 1, status: 'no_linked_evidence', linkedTotal: 0, linkedReturned: 0 },
  }));
  const ev = h.tool('memory_evidence');
  const def = await ev.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec('conv-p1'));
  assert.equal(def.ok, true, JSON.stringify(def));
  assert.equal(def.data.result.evidenceScope, 'linked_only');
  const mixed = await ev.execute(
    { targetMemoryId: 'm1', targetRevision: 1, evidenceScope: 'mixed' }, exec('conv-p1'));
  assert.equal(mixed.data.result.evidenceScope, 'mixed');
  const bodies = h.calls.filter((c) => c.path === '/v1/memory/evidence').map((c) => c.body);
  assert.deepEqual(bodies.map((b) => b.evidenceScope), ['linked_only', 'mixed']);
  assert.ok(bodies.every((b) => b.callerContext?.conversationId === 'conv-p1'));
});

test('HF15-01 proof 缺失/换 instance：治理不进回执，写 outcome unknown', async () => {
  const noProof = mockHarness(CAPS_NEW, (m, path) => {
    if (path === '/v1/memory/evidence') return { items: [{ eventId: 9, text: '异项目原文' }],
      total: 1, evidenceScope: 'linked_only', target: { status: 'linked_available', linkedTotal: 1 } };
    if (path.endsWith('/detail')) return { identityId: 'id', dependenciesTotal: 3, scope: 'project' };
    return {};
  }, { instanceId: 'inst-1', callerGate: null, linkedGate: null, scopedGovernance: null, governanceWrite: null });
  const ev = await noProof.tool('memory_evidence').execute(
    { targetMemoryId: 'm1', targetRevision: 1 }, exec('live'));
  assert.equal(ev.ok, false);
  assert.ok(!JSON.stringify(ev).includes('异项目原文'));
  const od = await noProof.tool('memory_observation').execute(
    { action: 'detail', identityId: 'id' }, exec('live'));
  assert.equal(od.ok, false);
  assert.equal(od.data.reason, 'scoped_proof_missing');

  const wrongInstance = mockHarness(CAPS_NEW, () => ({ committed: true, results: [] }),
    { ...META, instanceId: 'inst-other' });
  // caps meta instance=inst-other 与写响应一致时 proof 成立；此处模拟
  // 协商后换实例：caps 用 inst-1、业务响应 inst-other。
  const calls = [];
  const tools = buildTools({
    config: resolveConfig({ collaborativeEnabled: true, observationEnabled: true }),
    client: { connection: {}, call: async (method, path, opts = {}) => {
      calls.push(path);
      const data = path === '/v1/memory/capabilities' ? structuredClone(CAPS_NEW)
        : { committed: true, batchId: 'b1', results: [{ opId: 'o1', outcome: 'applied' }] };
      const meta = path === '/v1/memory/capabilities' ? META : { ...META, instanceId: 'inst-other' };
      return opts.withMeta === true ? { data, meta } : data;
    }, health: async () => null, status: () => ({}) },
    collector: { status: () => ({}), flush: async () => {}, sessions: new Map(),
      currentTurnKey: () => 't', turnHuman: () => null, recheckIdentity: async () => {} },
    state: { sourceId: SRC, registered: true, coreIdentity: { dbId: 'db1', restoreEpoch: 'e1' },
      summary: () => ({}), syncStateValid: () => true, conversations: () => [] },
    logger, evidence: null, runtime: {},
  });
  const write = await tools.find((t) => t.name === 'memory_manage').execute({
    batchId: 'b1',
    operations: [{ opId: 'o1', action: 'retire', targetId: 'm1', expectedRevision: 1,
      scope: 'project', scopeId: 'p1', reason: 'x', evidenceRefs: [] }],
  }, exec('conv-p1'));
  assert.equal(write.ok, false, JSON.stringify(write));
  assert.equal(write.status, 'outcome_unknown');
  assert.equal(write.data.error.context.committed, null);
  // HF16-02：写只发版本化治理写入口一次，换 instance proof 不成立后
  // 不 fallback 旧端点、不重放（至多原 batchId receipt 只读对账）。
  assert.equal(calls.filter((x) => x === '/v1/memory/governance-write/v1').length, 1);
  assert.ok(!calls.includes('/v1/memory/manage'), '零 legacy manage 发送');
  assert.ok(wrongInstance);
});

/* ---------- 真实 Core HTTP ---------- */
const ON = { enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'] };
function seedReal(core) {
  let n = 0;
  const ingest = (conv, text) => {
    n += 1;
    core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
    const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, conv, [
      helpers.envelope(SRC, conv, { eventKey: `k${n}-${randomUUID()}`, text, occurredAtMs: 1000 * n })])));
    return r.committed[0].eventId;
  };
  const manage = (operations) => applyCollaborativeBatchSafe(core.db, core.store,
    parseCollaborativeBatch({ protocolVersion: 1, batchId: `hf15-${randomUUID()}`,
      sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations }), ON);
  const fact = (scope, scopeId, subject, text, eventId, quote) => {
    const r = manage([{ opId: 'o1', action: 'create', kind: 'fact', scope, scopeId,
      subjectKey: subject, text, reason: 'seed', evidenceRefs: [{ eventId, quote, role: 'direct' }] }]);
    assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
    return r.results[0].memoryId;
  };
  const pending = (scope, scopeId, topic, conv, tag) => {
    const raws = [`${tag}第一次原始记录`, `${tag}第二次原始记录`, `${tag}第三次原始记录`];
    const events = raws.map((raw) => ingest(conv, raw));
    const facts = raws.map((raw, i) => fact(scope, scopeId, `${tag}_${i}`, `${tag}事实${i}`, events[i], raw));
    const claim = { objectKey: 'sample', qualifierKey: null, stance: 'affirm' };
    const sub = submitObservation(core.db, core.store, {
      scope, scopeId, topicKey: topic, facetKey: 'sample_pattern', granularity: 'aspect',
      kind: 'fact', text: `${topic} 样本归纳`,
      sources: facts.map((memoryId) => ({ memoryId, revision: 1, role: 'support', required: true, claim })),
      evidenceRefs: events.map((eventId, i) => ({ eventId, quote: raws[i], role: 'direct' })),
      reason: 'seed', restoreEpoch: core.store.restoreEpoch() });
    assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
    const revEvent = ingest(conv, `${tag}第四次原始记录`);
    const r = manage([{ opId: 'o1', action: 'supersede', targetId: facts[0], expectedRevision: 1,
      scope, scopeId, text: `${tag}事实0累计`, reason: 'seed',
      evidenceRefs: [{ eventId: revEvent, quote: `${tag}第四次原始记录`, role: 'direct' }] }]);
    assert.equal(r.results[0].outcome, 'applied');
    return { identityId: sub.identityId, facts, raws };
  };
  const project = (name) => {
    core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
    return applyProjectWrite(core.db, core.store, {
      operationId: `hf15-proj-${randomUUID()}`, sourceId: SRC, action: 'create', name },
    { owner: true }).receipt.projectId;
  };
  const p2 = project('HF15 项目乙');
  ingest('conv-p2', '项目乙会话开场白');
  applyProjectWrite(core.db, core.store, {
    operationId: `hf15-bind-${randomUUID()}`, sourceId: SRC, action: 'bind', projectId: p2,
    conversation: { sourceId: SRC, conversationId: 'conv-p2' }, userAuthorized: true }, { owner: true });
  const b = pending('project', p2, 'night_strength', 'conv-p2', '乙项目');
  const g = pending('global', '*', 'weekend_activity', 'conv-a', '全局');
  ingest('live', '未绑定会话开场白');
  // 大量无关同会话历史：mixed 候选膨胀、linked_only 不受影响。
  for (let i = 0; i < 30; i += 1) ingest('conv-p2', `无关日常记录第${i}条内容填充`);
  return { p2, b, g };
}

test('HF15-01/04 真实 Core HTTP：detail caller、默认精确、foreground global 过滤', async () => {
  const root = helpers.tempRoot('hf15-');
  const core = helpers.openCore(root);
  const ids = seedReal(core);
  const cfg = runtimeCfg.resolveConfig({ dataRoot: root, port: 8799 });
  const paths = runtimeCfg.pathsOf(cfg);
  runtimeCfg.ensureDirs(paths);
  const secrets = runtimeCfg.loadOrCreateSecrets(paths);
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs,
    logger: new Logger(paths.logsDir),
    runtime: { instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0 },
    secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    sourceBindings: { adapterSourceId: SRC },
    onStop: () => server.close(),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const requests = [];
    const client = new CoreClient({ coreUrl: base, token: secrets.adapterToken, logger,
      uploadTimeoutMs: 5000, toolTimeoutMs: 10000,
      fetchImpl: async (url, init) => {
        requests.push({ path: new URL(url).pathname,
          body: init.body ? JSON.parse(init.body) : undefined });
        return fetch(url, init);
      } });
    const tools = buildTools({
      config: resolveConfig({ coreUrl: base, collaborativeEnabled: true, observationEnabled: true }),
      client, logger, evidence: null,
      collector: { status: () => ({}), flush: async () => {}, sessions: new Map(),
        currentTurnKey: () => 't', turnHuman: () => null, recheckIdentity: async () => {} },
      state: { sourceId: SRC, registered: true,
        coreIdentity: { dbId: 'db', restoreEpoch: core.store.restoreEpoch() },
        summary: () => ({}), syncStateValid: () => true, conversations: () => [] },
      runtime: {},
    });
    const tool = (n) => tools.find((t) => t.name === n);
    // R2：同项目真工具 detail sourcesTotal=1，未绑定治理投影剥离。
    const own = await tool('memory_detail').execute({ memoryId: ids.b.facts[1] }, exec('conv-p2'));
    assert.equal(own.data.result.sourcesTotal, 1, JSON.stringify(own.data.result));
    const unbound = await tool('memory_detail').execute({ memoryId: ids.b.facts[1] }, exec('live'));
    assert.equal(unbound.data.result.sourcesTotal, 0);
    assert.ok(unbound.data.result.text, '普通正文保留');
    // R4：默认精确（不点名 evidenceScope）只回 linked，显式 mixed 更多。
    const def = await tool('memory_evidence').execute(
      { targetMemoryId: ids.b.facts[1], targetRevision: 1, limit: 20 }, exec('conv-p2'));
    assert.equal(def.data.result.evidenceScope, 'linked_only', JSON.stringify(def.data.result));
    assert.equal(def.data.result.total, 1);
    assert.ok(JSON.stringify(def.data.result).includes(ids.b.raws[1]));
    const mixed = await tool('memory_evidence').execute(
      { targetMemoryId: ids.b.facts[1], targetRevision: 1, limit: 20, evidenceScope: 'mixed' },
      exec('conv-p2'));
    assert.equal(mixed.data.result.evidenceScope, 'mixed');
    assert.ok(mixed.data.result.total > def.data.result.total,
      `mixed total=${mixed.data.result.total} > linked total=${def.data.result.total}`);
    assert.ok(JSON.stringify(mixed.data.result).length > JSON.stringify(def.data.result).length);
    const evBodies = requests.filter((r) => r.path === '/v1/memory/evidence').map((r) => r.body);
    assert.deepEqual(evBodies.map((b) => b.evidenceScope), ['linked_only', 'mixed']);
    // 新事实路径不被精确默认遮蔽：不带 target 取 local。
    const local = await tool('memory_evidence').execute({ limit: 5 }, exec('conv-p2'));
    assert.equal(local.ok, true);
    assert.ok(local.data.result.items.length > 0);
    // foreground 未绑定只见 global；同项目 detail deps=3。
    const fg = await tool('memory_observation').execute(
      { action: 'maintenance', mode: 'foreground', limit: 50 }, exec('live'));
    assert.equal(fg.data.result.total, 1, JSON.stringify(fg.data.result));
    assert.ok(!JSON.stringify(fg.data.result).includes(ids.b.identityId));
    const od = await tool('memory_observation').execute(
      { action: 'detail', identityId: ids.b.identityId }, exec('conv-p2'));
    assert.equal(od.data.result.dependenciesTotal, 3);
    const odUnbound = await tool('memory_observation').execute(
      { action: 'detail', identityId: ids.b.identityId }, exec('live'));
    assert.equal(odUnbound.data.result.viewStatus, 'unavailable');
    assert.equal(odUnbound.data.result.dependenciesTotal, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    core.close(); helpers.removeRoot(root);
  }
});
