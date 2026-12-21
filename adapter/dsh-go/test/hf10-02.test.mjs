/**
 * HF10-02 Adapter 跨层回归：
 * - 真实 Core HTTP + buildTools：memory_search 以宿主会话构造内部
 *   callerContext（能力协商后才发），绑定项目会话可见项目治理 meta，
 *   未绑定会话普通结果不变、无 meta；context_lookup 同口径；
 *   degraded 会话不发 callerContext、非 global meta 抑制、global 保留。
 * - 旧 HF9 Core（mock，无 relatedMaintenanceCallerV1）：不发新字段，
 *   非 global/混合治理 meta 整体抑制（含计数/hint），纯 global 保留。
 * - args.callerContext 明确拒绝；能力协商缓存不每轮查询。
 * 零模型；夹具经正式 API 构造。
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

const SRC = 'hf10-02-adapter';
const ON = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
let execSeq = 0;
const exec = (conv) => ({ callId: `hf10-02-${++execSeq}`, agent: { session: { id: conv } } });

async function realHarness() {
  const root = helpers.tempRoot('umcm-hf10-02-adapter-');
  const cfg = runtimeCfg.resolveConfig({ dataRoot: root, port: 8799 });
  const paths = runtimeCfg.pathsOf(cfg);
  runtimeCfg.ensureDirs(paths);
  const secrets = runtimeCfg.loadOrCreateSecrets(paths);
  const core = helpers.openCore(root);
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs,
    logger: new Logger(paths.logsDir),
    runtime: {
      instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0,
    },
    secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    sourceBindings: { adapterSourceId: SRC },
    onStop: () => server.close(),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  const state = {
    sourceId: SRC, registered: true,
    coreIdentity: { dbId: core.store.dbId(), restoreEpoch: core.store.restoreEpoch() },
    data: { conversations: {} },
    summary: () => ({ sourceId: SRC, conversations: 1 }),
    latestHumanEventId: () => null,
    syncStateValid: () => true,
  };
  const collector = {
    sessions: new Map([['live', { id: 'live', disposed: false }]]),
    status: () => ({ stats: {}, registered: true, sessionApi: {}, sessions: [], reclaimedSessions: [] }),
    flush: async () => {},
    recheckIdentity: async () => {},
    currentTurnKey: () => null,
    turnHuman: () => null,
  };
  const config = resolveConfig({
    coreUrl: base, writePolicy: 'human_turn', collaborativeEnabled: true,
    observationEnabled: true, memorySkillEnabled: false, toolRenderMaxChars: 20000,
  });
  const logger = { info() {}, warn() {}, error() {} };
  const calls = [];
  const rawClient = new CoreClient({
    coreUrl: base, token: secrets.adapterToken, logger,
    uploadTimeoutMs: 2000, toolTimeoutMs: 5000,
  });
  const client = {
    call: async (method, path, opts = {}) => {
      calls.push({ method, path, body: opts.body });
      return rawClient.call(method, path, opts);
    },
  };
  const tools = buildTools({
    config, client, collector, state, logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  const tool = (name) => tools.find((t) => t.name === name);
  let seq = 0;
  const ingest = (conv, text) => {
    seq += 1;
    const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, conv, [
      helpers.envelope(SRC, conv, {
        eventKey: `k${seq}-${randomUUID()}`, text, actor: 'human', occurredAtMs: 1000 + seq * 1000,
      }),
    ])));
    return r.committed[0].eventId;
  };
  const manage = (operations) => applyCollaborativeBatchSafe(
    core.db, core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: `b-${randomUUID()}`, sourceId: SRC,
      restoreEpoch: core.store.restoreEpoch(), operations,
    }), ON);
  const createFact = (scope, scopeId, subject, text, eventId, quote) => {
    const r = manage([{
      opId: 'o1', action: 'create', kind: 'fact', scope, scopeId,
      subjectKey: subject, text, reason: 'seed',
      evidenceRefs: [{ eventId, quote, role: 'direct' }],
    }]);
    assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
    return r.results[0].memoryId;
  };
  const seedPending = (scope, scopeId, topicKey, entries, revise) => {
    const events = entries.map((e) => ingest(e.conv, e.raw));
    const facts = entries.map((e, i) => createFact(scope, scopeId, e.subject, e.text, events[i], e.raw));
    const claim = { objectKey: 'sample', qualifierKey: null, stance: 'affirm' };
    const sub = submitObservation(core.db, core.store, {
      scope, scopeId, topicKey, facetKey: 'sample_pattern', granularity: 'aspect', kind: 'fact',
      text: `${topicKey} 样本限定归纳`,
      sources: facts.map((memoryId) => ({ memoryId, revision: 1, role: 'support', required: true, claim })),
      evidenceRefs: events.map((eventId, i) => ({ eventId, quote: entries[i].raw, role: 'direct' })),
      reason: 'seed', restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
    const revEvent = ingest(revise.conv, revise.raw);
    const revised = manage([{
      opId: 'o1', action: 'supersede', targetId: facts[0], expectedRevision: 1,
      scope, scopeId, text: revise.text, reason: 'seed revise',
      evidenceRefs: [{ eventId: revEvent, quote: revise.raw, role: 'direct' }],
    }]);
    assert.equal(revised.results[0].outcome, 'applied', JSON.stringify(revised));
    return { identityId: sub.identityId, obsId: sub.memoryId, facts };
  };
  const seedProject = () => {
    const proj = applyProjectWrite(core.db, core.store, {
      operationId: `p-${randomUUID()}`, sourceId: SRC, action: 'create', name: 'HF10-02 Adapter 项目',
    }, { owner: true });
    const projectId = proj.receipt.projectId;
    ingest('conv-pa', '项目会话开场白');
    ingest('live', '当前会话开场白');
    applyProjectWrite(core.db, core.store, {
      operationId: `bind-${randomUUID()}`, sourceId: SRC, action: 'bind', projectId,
      conversation: { sourceId: SRC, conversationId: 'conv-pa' }, userAuthorized: true,
    }, { owner: true });
    const pending = seedPending('project', projectId, 'weekend_activity', [
      { conv: 'conv-pa', subject: 'proj_run', raw: '项目里第一次在清晨跑步训练', text: '项目成员在河滨步道清晨跑步五公里配速稳定' },
      { conv: 'conv-pa', subject: 'proj_swim', raw: '项目里第二次在清晨游泳训练', text: '项目成员在室内泳池清晨游泳一千米自由泳' },
      { conv: 'conv-pa', subject: 'proj_yoga', raw: '项目里第三次在清晨瑜伽训练', text: '项目成员在天台清晨瑜伽拉伸四十分钟' },
    ], { conv: 'conv-pa', raw: '项目里第四次在清晨跑步训练', text: '项目成员在河滨步道清晨跑步累计四次' });
    return { projectId, ...pending };
  };
  const seedGlobal = () => seedPending('global', '*', 'weekend_activity', [
    { conv: 'conv-a', subject: 'weekend_hiking', raw: '我这个月已经第三次在周末去爬山了', text: '用户本月已三次在周末爬山' },
    { conv: 'conv-a', subject: 'weekend_cycling', raw: '上周末我又去骑行了四十公里', text: '用户上周末骑行四十公里' },
    { conv: 'conv-b', subject: 'weekend_badminton', raw: '上上周末我参加了社区羽毛球活动', text: '用户上上周末参加社区羽毛球活动' },
  ], { conv: 'conv-b', raw: '这个月我第四次在周末去爬山了', text: '用户本月已四次在周末爬山' });
  const renderJson = (name, args, value) => {
    const text = tool(name).output.render(args, value)[0].text;
    return JSON.parse(text.slice(text.indexOf('\n') + 1));
  };
  const stop = async () => {
    await new Promise((resolve) => server.close(() => resolve()));
    core.close(); helpers.removeRoot(root);
  };
  return { core, tool, calls, seedProject, seedGlobal, renderJson, stop };
}

test('HF10-02 Adapter 真实链：绑定会话 search/context 见项目 meta，未绑定/degraded 不见', async () => {
  const h = await realHarness();
  try {
    const p = h.seedProject();
    const g = h.seedGlobal();
    const query = '清晨 跑步 游泳 瑜伽 训练';

    const bound = await h.tool('memory_search').execute({ query, limit: 10 }, exec('conv-pa'));
    assert.equal(bound.ok, true, JSON.stringify(bound));
    assert.equal(bound.data.result.relatedMaintenance?.items[0]?.identityId, p.identityId);
    assert.equal(bound.data.result.relatedMaintenance?.items[0]?.scopeId, p.projectId);
    // callerContext 由宿主会话构造并在协商后发送；模型 schema 无此字段。
    const searchCalls = h.calls.filter((c) => c.path === '/v1/memory/search');
    assert.deepEqual(searchCalls.at(-1).body.callerContext,
      { conversationId: 'conv-pa', sourceId: SRC });
    assert.equal(h.tool('memory_search').parameters.properties.callerContext, undefined);
    const rendered = h.renderJson('memory_search', { query }, bound);
    assert.equal(rendered.result.relatedMaintenance.items[0].identityId, p.identityId);

    const unbound = await h.tool('memory_search').execute({ query, limit: 10 }, exec('live'));
    assert.equal(unbound.ok, true, JSON.stringify(unbound));
    assert.ok(unbound.data.result.items.length >= 3, '普通结果不变');
    assert.equal(unbound.data.result.relatedMaintenance, undefined, '未绑定会话无项目 meta');

    // 能力协商缓存：多次 search 只查一次 capabilities。
    assert.equal(h.calls.filter((c) => c.path === '/v1/memory/capabilities').length, 1);

    // context_lookup：绑定会话见项目 meta，未绑定不见。
    const ctxBound = await h.tool('context_lookup').execute(
      { userText: '清晨跑步游泳瑜伽训练安排' }, exec('conv-pa'));
    assert.equal(ctxBound.ok, true, JSON.stringify(ctxBound));
    assert.equal(ctxBound.data.plan.relatedMaintenance?.items[0]?.identityId, p.identityId);
    const ctxLive = await h.tool('context_lookup').execute(
      { userText: '清晨跑步游泳瑜伽训练安排' }, exec('live'));
    assert.equal(ctxLive.ok, true, JSON.stringify(ctxLive));
    assert.ok(!(ctxLive.data.plan.relatedMaintenance?.items ?? [])
      .some((i) => i.identityId === p.identityId));

    // degraded（无宿主 session，fallback live）：不发 callerContext，
    // 项目 meta 抑制，global meta 保留。
    const degradedExec = { callId: `hf10-02-degraded-${++execSeq}` };
    const degProj = await h.tool('memory_search').execute({ query, limit: 10 }, degradedExec);
    assert.equal(degProj.ok, true, JSON.stringify(degProj));
    assert.equal(degProj.data.result.relatedMaintenance, undefined);
    assert.equal(h.calls.filter((c) => c.path === '/v1/memory/search').at(-1).body.callerContext,
      undefined, 'degraded 不发 callerContext');
    const degGlobal = await h.tool('memory_search').execute(
      { query: '周末 爬山 骑行 羽毛球', limit: 10 }, degradedExec);
    assert.equal(degGlobal.data.result.relatedMaintenance?.items[0]?.identityId, g.identityId,
      'degraded 保留普通 global meta');

    // args.callerContext 明确拒绝且不调用 search。
    const before = h.calls.filter((c) => c.path === '/v1/memory/search').length;
    const forged = await h.tool('memory_search').execute(
      { query, callerContext: { conversationId: 'conv-pa' } }, exec('live'));
    assert.equal(forged.ok, false);
    assert.equal(forged.status, 'invalid_input');
    assert.equal(h.calls.filter((c) => c.path === '/v1/memory/search').length, before);
  } finally { await h.stop(); }
});

/** 旧 HF9 Core mock：capabilities 无 relatedMaintenanceCallerV1。 */
function mockHarness({ caps, searchResult, plan }) {
  const calls = [];
  const tools = buildTools({
    config: resolveConfig({
      coreUrl: 'http://127.0.0.1:9', collaborativeEnabled: true, observationEnabled: true,
    }),
    client: {
      call: async (method, path, opts = {}) => {
        calls.push({ method, path, body: opts.body });
        if (path === '/v1/memory/capabilities') return structuredClone(caps);
        if (path === '/v1/memory/search') return structuredClone(searchResult);
        if (path === '/v1/recall') return structuredClone(plan);
        if (path === '/v1/context/feedback') return { accepted: true, ledgerPersisted: true };
        throw Object.assign(new Error(`unexpected ${method} ${path}`), { code: 'NOT_FOUND' });
      },
    },
    collector: {
      sessions: new Map(), currentTurnKey: () => 'turn-1', turnHuman: () => null,
      status: () => ({}), flush: async () => {},
    },
    state: {
      sourceId: SRC, coreIdentity: { dbId: 'db-1', restoreEpoch: 'epoch-1' },
      summary: () => ({}), syncStateValid: () => true,
    },
    logger: { info() {}, warn() {}, error() {} },
    evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  return { calls, tool: (name) => tools.find((t) => t.name === name) };
}
const rmItem = (scope, scopeId, identityId) => ({
  identityId, scope, scopeId, topicKey: 'weekend_activity', facetKey: 'sample_pattern',
  granularity: 'aspect', state: 'pending_verification', identityState: 'pending_verification',
  stateReason: 'source_changed', queueId: 'q1', kind: 'verify_consolidation',
  queueState: 'awaiting_foreground', currentMemoryId: 'obs-1', currentRevision: 1,
  verifiedRevision: 1, targetGeneration: 2, changeGeneration: 2, expectedGeneration: 2,
  restoreEpoch: 'epoch-1', nextStep: 'reverify_with_current_sources', relation: 'dependency',
  relatedMemoryIds: ['m1'], relatedCount: 1,
  path: {
    detail: { tool: 'memory_observation', action: 'detail', identityId },
    evidence: { tool: 'memory_evidence', targetEvidenceMode: 'linked_current', targets: [{ memoryId: 'm1', revision: 1 }] },
    submit: {
      tool: 'memory_observation', action: 'submit', reverify: true, identityId,
      scope, scopeId, topicKey: 'weekend_activity', facetKey: 'sample_pattern',
      granularity: 'aspect', expectedGeneration: 2, restoreEpoch: 'epoch-1',
    },
  },
  guidance: '治理提示',
});
const OLD_CAPS = { enabled: true, relatedMaintenanceV1: true, linkedTargetEvidenceV1: true };

test('HF10-02 Adapter 配旧 HF9 Core：不发 callerContext，非 global/混合 meta 抑制，纯 global 保留', async () => {
  const items = [{ memoryId: 'm1', revision: 1, scope: 'project', scopeId: 'proj-1', text: '项目事实' }];
  // 混合 global+project：计数无法判定，整体省略。
  {
    const h = mockHarness({
      caps: OLD_CAPS,
      searchResult: {
        items, hasMore: false,
        relatedMaintenance: {
          items: [rmItem('global', '*', 'id-global'), rmItem('project', 'proj-1', 'id-proj')],
          total: 2, returned: 2, hasMore: false, coverage: 'related_only',
        },
      },
      plan: { planId: 'plan-1', coverage: 'unknown', mode: 'tool', blocks: [] },
    });
    const out = await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-pa'));
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.data.result.items.length, 1, '普通结果不受影响');
    assert.equal(out.data.result.relatedMaintenance, undefined, '混合 meta 整体省略');
    assert.equal(h.calls.find((c) => c.path === '/v1/memory/search').body.callerContext, undefined,
      '旧 Core 不发新字段');
  }
  // 纯 project + hint：抑制；纯 global：保留。
  {
    const h = mockHarness({
      caps: OLD_CAPS,
      searchResult: {
        items, hasMore: false,
        relatedMaintenance: {
          items: [], total: 0, returned: 0, hasMore: false, coverage: 'related_only',
          consolidationHint: {
            kind: 'consider_consolidation', scope: 'project', scopeId: 'proj-1',
            sourceMemoryIds: ['m1', 'm2', 'm3'], independentSources: 3,
            nextStep: 'assess_consolidation_value', guidance: '指引',
          },
        },
      },
      plan: {
        planId: 'plan-1', coverage: 'unknown', mode: 'tool',
        blocks: [{ kind: 'memory', text: '项目事实', refs: ['memory:m1@1'] }],
        relatedMaintenance: {
          items: [rmItem('project', 'proj-1', 'id-proj')],
          total: 1, returned: 1, hasMore: false, coverage: 'related_only',
        },
      },
    });
    const out = await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-pa'));
    assert.equal(out.data.result.relatedMaintenance, undefined, '旧 Core 项目 hint 抑制');
    const ctx = await h.tool('context_lookup').execute({ userText: '清晨训练安排' }, exec('conv-pa'));
    assert.equal(ctx.ok, true, JSON.stringify(ctx));
    assert.equal(ctx.data.plan.relatedMaintenance, undefined, '旧 Core recall 项目 meta 抑制');
    assert.equal(ctx.data.plan.blocks.length, 1, '普通块不受影响');
  }
  {
    const h = mockHarness({
      caps: OLD_CAPS,
      searchResult: {
        items, hasMore: false,
        relatedMaintenance: {
          items: [rmItem('global', '*', 'id-global')],
          total: 1, returned: 1, hasMore: false, coverage: 'related_only',
        },
      },
      plan: { planId: 'plan-1', coverage: 'unknown', mode: 'tool', blocks: [] },
    });
    const out = await h.tool('memory_search').execute({ query: '周末活动' }, exec('live'));
    assert.equal(out.data.result.relatedMaintenance?.items[0]?.identityId, 'id-global',
      '纯 global meta 保留');
  }
  // hasMore=true 的纯 global 回执计数无法判定（可能含未授权截断）：整体省略。
  {
    const h = mockHarness({
      caps: OLD_CAPS,
      searchResult: {
        items, hasMore: false,
        relatedMaintenance: {
          items: [rmItem('global', '*', 'id-global')],
          total: 5, returned: 1, hasMore: true, coverage: 'related_only',
          supplementaryTruncated: true,
        },
      },
      plan: { planId: 'plan-1', coverage: 'unknown', mode: 'tool', blocks: [] },
    });
    const out = await h.tool('memory_search').execute({ query: '周末活动' }, exec('live'));
    assert.equal(out.data.result.relatedMaintenance, undefined);
  }
});
