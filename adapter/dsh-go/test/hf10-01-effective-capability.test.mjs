/**
 * HF10-01 Adapter 有效能力协商矩阵（施工单 §3.4）：真实 Core HTTP +
 * buildTools；旧版 Core 用 mock 响应模拟但经真实 HTTP/Adapter 链。
 * 只有 readiness 明确 ready 才发 linked_current/targetRevision；
 * 缺字段/HF9 仅 true/协商失败/无可信会话走旧请求（省略新字段）；
 * 真实 unavailable/权限拒绝不降级宽松 legacy；缓存 TTL/身份失效。
 * 本文件在 HF9 Adapter 上应失败（HF9 见 bool=true 即发新模式）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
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
const { createHttpServer } = req(join(APP, 'dist/src/transport/http.js'));
const { Logger } = req(join(APP, 'dist/src/runtime/logger.js'));
const runtimeCfg = req(join(APP, 'dist/src/runtime/config.js'));
const { randomUUID } = req('node:crypto');

const SEED = 'hf10-seed';
const SRC = 'hf10-adapter';
const CONV = 'live';
const ON = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
let execSeq = 0;
const exec = () => ({ callId: `hf10-${++execSeq}`, agent: { session: { id: CONV } } });
const logger = { info() {}, warn() {}, error() {} };

function makeState(core, sourceId = SRC) {
  return {
    sourceId, registered: true,
    coreIdentity: core
      ? { dbId: core.store.dbId(), restoreEpoch: core.store.restoreEpoch() }
      : { dbId: 'db1', restoreEpoch: 'epoch1' },
    data: { conversations: { [CONV]: { humanEventIds: {} } } },
    summary: () => ({ sourceId, conversations: 1 }),
    latestHumanEventId: () => null,
    syncStateValid: () => true,
  };
}
function makeCollector(degraded = false) {
  return {
    sessions: degraded ? new Map() : new Map([[CONV, { id: CONV, disposed: false }]]),
    status: () => ({}), flush: async () => {}, recheckIdentity: async () => {},
    currentTurnKey: () => null, turnHuman: () => null,
  };
}
function toolsFor({ base, token, state, degraded = false }) {
  const config = resolveConfig({
    coreUrl: base, writePolicy: 'human_turn', collaborativeEnabled: true,
    observationEnabled: true, memorySkillEnabled: true, toolRenderMaxChars: 20000,
  });
  const client = new CoreClient({
    coreUrl: base, token, logger, uploadTimeoutMs: 2000, toolTimeoutMs: 5000,
  });
  const calls = [];
  const origCall = client.call.bind(client);
  client.call = async (method, path, opts) => {
    calls.push({ method, path, body: opts?.body });
    return origCall(method, path, opts);
  };
  const tools = buildTools({
    config, client, collector: makeCollector(degraded), state, logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  return { tool: tools.find((t) => t.name === 'memory_evidence'), calls };
}

/** 真实 Core harness，可同端口 restart 换绑定（部署 reload 形状）。 */
async function realHarness({ bindings = true } = {}) {
  const root = helpers.tempRoot('umcm-hf10-adapter-');
  const cfg = runtimeCfg.resolveConfig({ dataRoot: root, port: 8799 });
  const paths = runtimeCfg.pathsOf(cfg);
  runtimeCfg.ensureDirs(paths);
  const secrets = runtimeCfg.loadOrCreateSecrets(paths);
  const core = helpers.openCore(root);
  let server;
  let port = 0;
  const start = async (withBindings) => {
    server = createHttpServer({
      db: core.db, store: core.store, blobs: core.blobs,
      logger: new Logger(paths.logsDir),
      runtime: {
        instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
        nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
        platform: process.platform, arch: process.arch, dataRoot: root, port,
      },
      secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
      collaborativePolicy: ON,
      observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
      ...(withBindings ? { sourceBindings: { adapterSourceId: SRC } } : {}),
      onStop: () => server.close(),
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    port = server.address().port;
  };
  await start(bindings);
  for (const s of [SEED, SRC]) {
    core.store.registerSource({ sourceId: s, host: 'test', profile: 'test', version: '1', capabilities: {} });
  }
  let seq = 0;
  const ingest = (source, conv, text) => {
    seq += 1;
    const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(source, conv, [
      helpers.envelope(source, conv, {
        eventKey: `k${seq}-${randomUUID()}`, text, actor: 'human', occurredAtMs: 1000 + seq * 1000,
      }),
    ])));
    return r.committed[0].eventId;
  };
  const createFact = (source, subject, text, eventId, quote) => {
    const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: `b-${randomUUID()}`, sourceId: source,
      restoreEpoch: core.store.restoreEpoch(),
      operations: [{
        opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
        subjectKey: subject, text, reason: 'seed',
        evidenceRefs: [{ eventId, quote, role: 'direct' }],
      }],
    }), ON);
    assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
    return r.results[0].memoryId;
  };
  return {
    core, ingest, createFact,
    get base() { return `http://127.0.0.1:${port}`; },
    token: secrets.adapterToken,
    restart: async (withBindings) => {
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeIdleConnections();
      });
      await start(withBindings);
    },
    stop: async () => {
      await new Promise((resolve) => server.close(resolve));
      core.close(); helpers.removeRoot(root);
    },
  };
}

/** mock 旧 Core：真实 HTTP 服务，caps/evidence 响应可编程，记录请求体。 */
async function mockCore({ caps, evidence }) {
  const seen = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    seen.push({ method: req.method, path: req.url, body });
    const send = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json', 'x-umcm-instance-id': 'mock-inst', 'x-umcm-caller-gate': 'related-maintenance-v1', 'x-umcm-linked-gate': 'linked-current-v1', 'x-umcm-scoped-governance': 'scoped-governance-v1' });
      res.end(JSON.stringify(payload));
    };
    if (req.url === '/v1/memory/capabilities') {
      const c = typeof caps === 'function' ? caps(seen) : caps;
      if (c instanceof Error) return send(500, { ok: false, error: { code: 'INTERNAL', message: 'boom', retryable: true } });
      return send(200, { ok: true, data: c });
    }
    if (req.url === '/v1/memory/evidence') {
      const out = evidence(body, seen);
      if (out?.status) return send(out.status, { ok: false, error: out.error });
      return send(200, { ok: true, data: out });
    }
    return send(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nope' } });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`, seen,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}
const legacyData = (items = [2, 1]) => ({
  items: items.map((eventId) => ({
    eventId, sourceId: SRC, conversationId: eventId === 2 ? CONV : 'old',
    eventKey: `k${eventId}`, actor: 'human', occurredMs: eventId, text: `原文${eventId}。`,
    truncated: false, independent: true, current: eventId === 2,
  })),
  total: items.length, offset: 0, returned: items.length, hasMore: false, nextOffset: null,
  currentEvidence: null, currentStatus: 'unavailable', restoreEpoch: 'epoch1',
});
const READY_CAPS = {
  enabled: true, linkedTargetEvidenceV1: true,
  linkedTargetEvidenceReadyV1: true, linkedTargetEvidenceReasonV1: 'ready',
};
const evidenceCalls = (calls) => calls.filter((c) => c.path === '/v1/memory/evidence');
const capsCalls = (calls) => calls.filter((c) => c.path === '/v1/memory/capabilities');

test('HF10-01 HF10无绑定×HF15 Adapter（真实 Core）：target 不发 legacy、本会话 local + binding_required 回执', async () => {
  const h = await realHarness({ bindings: false });
  try {
    const oldText = '旧会话里说过的真人原文。';
    const ev1 = h.ingest(SRC, 'old', oldText);
    const target = h.createFact(SRC, 'hf10_nobind_fact', '旧会话事实摘要。', ev1, oldText);
    const ev2 = h.ingest(SRC, CONV, '当前真人提问。');
    const { tool, calls } = toolsFor({ base: h.base, token: h.token, state: makeState(h.core) });
    const r = await tool.execute({ targetMemoryId: target, targetRevision: 1 }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    const sent = evidenceCalls(calls);
    assert.equal(sent.length, 1);
    assert.equal('targetEvidenceMode' in sent[0].body, false);
    assert.equal('targetRevision' in sent[0].body, false);
    assert.equal('viewId' in sent[0].body, false);
    assert.equal('targetMemoryId' in sent[0].body, false, 'HF15-01：未 ready 不把 target 发给 legacy');
    assert.deepEqual(
      r.data.result.items.map((i) => i.eventId), [ev2],
      'HF15-01：只回本会话 local，异会话目标原文不经 legacy 旁路');
    assert.equal(r.data.result.target.status, 'linked_binding_required');
    assert.equal(r.data.result.target.linkedTotal, null);
    assert.match(r.data.guidance, /未启用可信绑定/);
    assert.match(r.data.guidance, /覆盖未知/);
    assert.match(r.data.guidance, /不表示目标无证据/);
    // 缓存：第二次不重复 capabilities。
    await tool.execute({ targetMemoryId: target, targetRevision: 1 }, exec());
    assert.equal(capsCalls(calls).length, 1);
  } finally { await h.stop(); }
});

test('HF10-01 HF10已绑定×HF10 Adapter（真实 Core）：ready 才 linked，跨源精确版本', async () => {
  const h = await realHarness({ bindings: true });
  try {
    const seedText = '异源种子原话。';
    const seedEv = h.ingest(SEED, 'old', seedText);
    const target = h.createFact(SEED, 'hf10_bound_fact', '异源事实摘要。', seedEv, seedText);
    h.ingest(SRC, CONV, '当前真人提问。');
    const { tool, calls } = toolsFor({ base: h.base, token: h.token, state: makeState(h.core) });
    const r = await tool.execute({ targetMemoryId: target, targetRevision: 1 }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(evidenceCalls(calls)[0].body.targetEvidenceMode, 'linked_current');
    assert.equal(evidenceCalls(calls)[0].body.targetRevision, 1);
    assert.equal(r.data.result.target.status, 'linked_available');
    assert.equal(r.data.result.items.find((i) => i.linkedToTarget)?.text, seedText);
  } finally { await h.stop(); }
});

test('HF10-01 绑定部署+Core/Adapter reload 后恢复 linked（真实 Core 同端口重启）', async () => {
  const h = await realHarness({ bindings: false });
  try {
    const seedText = 'reload 后异源原话。';
    const seedEv = h.ingest(SEED, 'old', seedText);
    const target = h.createFact(SEED, 'hf10_reload_fact', 'reload 事实。', seedEv, seedText);
    h.ingest(SRC, CONV, '当前提问。');
    const before = toolsFor({ base: h.base, token: h.token, state: makeState(h.core) });
    const r1 = await before.tool.execute({ targetMemoryId: target, targetRevision: 1 }, exec());
    assert.equal(r1.data.result.target.status, 'linked_binding_required');
    await h.restart(true);
    // Adapter reload = 新 buildTools（缓存清空）重协商。同端口重启后
    // 首个请求可能撞 keep-alive 死连接（协商失败走旧请求且不缓存），
    // 下一次必须恢复 linked，不得永久 binding_required/unreachable。
    const after = toolsFor({ base: h.base, token: h.token, state: makeState(h.core) });
    let r2 = await after.tool.execute({ targetMemoryId: target, targetRevision: 1 }, exec());
    if (r2.data.result.target.status === 'linked_capability_unreachable') {
      r2 = await after.tool.execute({ targetMemoryId: target, targetRevision: 1 }, exec());
    }
    assert.equal(r2.data.result.target.status, 'linked_available', JSON.stringify(r2.data));
    assert.equal(r2.data.result.items.some((i) => i.eventId === seedEv && i.linkedToTarget), true);
  } finally { await h.stop(); }
});

test('HF10-01 HF9原Core（仅 bool=true 无 readiness）×HF10：安全回退旧路径同源不丢', async () => {
  const mock = await mockCore({
    caps: { enabled: true, linkedTargetEvidenceV1: true }, // HF9 错误宣告形状
    evidence: (body) => (body.targetEvidenceMode
      ? { ...legacyData([2]), target: { memoryId: 'm1', revision: null, requestedRevision: null, status: 'unavailable', linkedTotal: null, linkedReturned: 0, nextStep: 'gather_independent_evidence_or_stop' } }
      : legacyData([2, 1])),
  });
  try {
    const { tool, calls } = toolsFor({ base: mock.base, token: 't', state: makeState(null) });
    const r = await tool.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal('targetEvidenceMode' in evidenceCalls(calls)[0].body, false, '不得猜旧 Core 已绑定');
    assert.deepEqual(r.data.result.items.map((i) => i.eventId), [2, 1]);
    assert.equal(r.data.result.target.status, 'linked_unsupported');
    assert.equal(r.data.result.target.linkedTotal, null);
    assert.match(r.data.guidance, /覆盖未知/);
  } finally { await mock.stop(); }
});

test('HF10-01 HF8旧Core（缺字段）×HF10：旧字段、覆盖未知；协作关闭 disabled 回执', async () => {
  const mock = await mockCore({
    caps: { enabled: true, protocolVersion: 1 },
    evidence: () => legacyData([2, 1]),
  });
  try {
    const { tool, calls } = toolsFor({ base: mock.base, token: 't', state: makeState(null) });
    const r = await tool.execute({ targetMemoryId: 'm1', targetRevision: 2 }, exec());
    assert.equal('targetEvidenceMode' in evidenceCalls(calls)[0].body, false);
    assert.equal('targetRevision' in evidenceCalls(calls)[0].body, false);
    assert.deepEqual(r.data.result.items.map((i) => i.eventId), [2, 1]);
    assert.equal(r.data.result.target.status, 'linked_unsupported');
  } finally { await mock.stop(); }

  const off = await mockCore({
    caps: {
      enabled: false, linkedTargetEvidenceV1: false,
      linkedTargetEvidenceReadyV1: false, linkedTargetEvidenceReasonV1: 'disabled',
    },
    evidence: () => legacyData([2, 1]),
  });
  try {
    const { tool, calls } = toolsFor({ base: off.base, token: 't', state: makeState(null) });
    const r = await tool.execute({ targetMemoryId: 'm1' }, exec());
    assert.equal('targetEvidenceMode' in evidenceCalls(calls)[0].body, false);
    assert.equal(r.data.result.target.status, 'linked_disabled');
    assert.match(r.data.guidance, /未开启/);
  } finally { await off.stop(); }
});

test('HF10-01 协商失败/无可信会话：旧请求 + 明确覆盖未知，不冒充权限结论', async () => {
  const mock = await mockCore({
    caps: new Error('down'),
    evidence: () => legacyData([2, 1]),
  });
  try {
    const { tool, calls } = toolsFor({ base: mock.base, token: 't', state: makeState(null) });
    const r = await tool.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal('targetEvidenceMode' in evidenceCalls(calls)[0].body, false);
    assert.equal(r.data.result.target.status, 'linked_capability_unreachable');
    assert.match(r.data.guidance, /覆盖未知/);
    // 协商失败不缓存：下次重试 capabilities。
    await tool.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec());
    assert.equal(capsCalls(calls).length, 2);
  } finally { await mock.stop(); }

  const ready = await mockCore({ caps: READY_CAPS, evidence: () => legacyData([2, 1]) });
  try {
    const { tool, calls } = toolsFor({
      base: ready.base, token: 't', state: makeState(null), degraded: true,
    });
    const r = await tool.execute({ targetMemoryId: 'm1' }, { callId: 'x' });
    assert.equal(capsCalls(calls).length, 0, '无可信会话不协商新模式');
    assert.equal('targetEvidenceMode' in evidenceCalls(calls)[0].body, false);
    assert.equal(r.data.result.target.status, 'linked_context_unavailable');
  } finally { await ready.stop(); }
});

test('HF10-01 真实 unavailable/错 revision/权限拒绝不降级 legacy（真实 Core 已绑定）', async () => {
  const h = await realHarness({ bindings: true });
  try {
    const seedText = '异源原话。';
    const seedEv = h.ingest(SEED, 'old', seedText);
    const target = h.createFact(SEED, 'hf10_nofallback_fact', '事实摘要。', seedEv, seedText);
    h.ingest(SRC, CONV, '当前提问。');
    const { tool, calls } = toolsFor({ base: h.base, token: h.token, state: makeState(h.core) });
    const missing = await tool.execute({ targetMemoryId: 'no-such-memory', targetRevision: 1 }, exec());
    assert.equal(missing.data.result.target.status, 'unavailable');
    assert.equal(evidenceCalls(calls).length, 1, 'unavailable 不触发 legacy 重试');
    const stale = await tool.execute({ targetMemoryId: target, targetRevision: 99 }, exec());
    assert.equal(stale.data.result.target.status, 'stale_revision');
    assert.equal(evidenceCalls(calls).length, 2, '错 revision 不触发 legacy 重试');
    // 权限拒绝：Adapter source 与服务端绑定不一致 → 401，如实报错不回退。
    const forged = toolsFor({
      base: h.base, token: h.token, state: makeState(h.core, 'hf10-forged'),
    });
    const denied = await forged.tool.execute({ targetMemoryId: target, targetRevision: 1 }, exec());
    assert.equal(denied.ok, false, JSON.stringify(denied));
    assert.equal(evidenceCalls(forged.calls).length, 1, '权限拒绝不降级宽松 legacy');
    assert.equal(evidenceCalls(forged.calls)[0].body.targetEvidenceMode, 'linked_current');
    assert.equal(JSON.stringify(denied).includes(seedText), false, '无正文泄露');
  } finally { await h.stop(); }
});

test('HF10-01 竞态旧 Core 未知字段单次回退，TTL 内记住不支持', async () => {
  const mock = await mockCore({
    caps: READY_CAPS,
    evidence: (body) => (body.targetEvidenceMode
      ? { status: 400, error: { code: 'INVALID_INPUT', message: '未知字段 targetEvidenceMode', retryable: false } }
      : legacyData([2, 1])),
  });
  try {
    const { tool, calls } = toolsFor({ base: mock.base, token: 't', state: makeState(null) });
    const r = await tool.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(evidenceCalls(calls).length, 2);
    assert.equal(evidenceCalls(calls)[0].body.targetEvidenceMode, 'linked_current');
    assert.equal('targetEvidenceMode' in evidenceCalls(calls)[1].body, false);
    assert.equal('targetRevision' in evidenceCalls(calls)[1].body, false);
    assert.equal(r.data.result.target.status, 'linked_unsupported');
    const r2 = await tool.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec());
    assert.equal(r2.ok, true);
    assert.equal(capsCalls(calls).length, 1, 'TTL 内不重复协商');
    assert.equal(evidenceCalls(calls).length, 3, '第二次直接旧请求，不再撞未知字段');
    assert.equal('targetEvidenceMode' in evidenceCalls(calls)[2].body, false);
  } finally { await mock.stop(); }
});

test('HF10-01 缓存失效：TTL 到期重协商 binding→ready；身份变化立即重协商', async () => {
  let capsNow = {
    enabled: true, linkedTargetEvidenceV1: false,
    linkedTargetEvidenceReadyV1: false, linkedTargetEvidenceReasonV1: 'binding_required',
  };
  const mock = await mockCore({
    caps: () => capsNow,
    evidence: (body) => (body.targetEvidenceMode
      ? {
        ...legacyData([2, 1]),
        target: {
          memoryId: 'm1', revision: 1, requestedRevision: 1, status: 'linked_available',
          linkedTotal: 1, linkedReturned: 1, nextStep: 'use_linked_evidence',
        },
      }
      : legacyData([2, 1])),
  });
  const realNow = Date.now;
  try {
    const state = makeState(null);
    const { tool, calls } = toolsFor({ base: mock.base, token: 't', state });
    const r1 = await tool.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec());
    assert.equal(r1.data.result.target.status, 'linked_binding_required');
    capsNow = READY_CAPS; // 部署绑定完成（Core 已 reload）
    const r2 = await tool.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec());
    assert.equal(r2.data.result.target.status, 'linked_binding_required', 'TTL 内用缓存，不每轮查询');
    assert.equal(capsCalls(calls).length, 1);
    Date.now = () => realNow() + 61_000; // TTL 到期
    const r3 = await tool.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec());
    assert.equal(capsCalls(calls).length, 2, 'binding_required 不永久缓存');
    assert.equal(r3.data.result.target.status, 'linked_available');
    assert.equal(evidenceCalls(calls).at(-1).body.targetEvidenceMode, 'linked_current');
    Date.now = realNow;
    // 身份变化（epoch）立即失效重协商。
    state.coreIdentity = { dbId: 'db1', restoreEpoch: 'epoch2' };
    await tool.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec());
    assert.equal(capsCalls(calls).length, 3);
  } finally {
    Date.now = realNow;
    await mock.stop();
  }
});
