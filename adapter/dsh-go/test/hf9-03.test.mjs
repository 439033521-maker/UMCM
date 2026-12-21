/**
 * HF9-03 Adapter 跨层回归：真实 Core HTTP（dist）+ buildTools。
 * - memory_search/context_lookup（无原生 Skill）返回 relatedMaintenance，
 *   render/projector 保留可行动字段、无 stale 正文；
 * - observation/collaborative 关闭输出不变，recallEnabled=false 仍提示；
 * - 回执预算收缩时治理身份/generation/nextStep 不被裁掉；
 * - 旧 Core 形状（无 relatedMaintenance）投影不编造。
 * 零模型；Core 为真实进程内 HTTP 服务，夹具经正式 API 构造。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools, projectStructuredData, renderStructuredResult } from '../lib/tools.js';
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
const { createHttpServer } = req(join(APP, 'dist/src/transport/http.js'));
const { Logger } = req(join(APP, 'dist/src/runtime/logger.js'));
const runtimeCfg = req(join(APP, 'dist/src/runtime/config.js'));
const { randomUUID } = req('node:crypto');

const SRC = 'hf9-03-adapter';
const CONV = 'live';
const ON = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
let execSeq = 0;
const exec = () => ({ callId: `hf9-03-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness(policies = {}) {
  const root = helpers.tempRoot('umcm-hf9-03-adapter-');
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
    collaborativePolicy: policies.collaborativePolicy ?? ON,
    observationPolicy: policies.observationPolicy
      ?? { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    sourceBindings: { adapterSourceId: SRC },
    onStop: () => server.close(),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  const mapping = {};
  const state = {
    sourceId: SRC, registered: true,
    coreIdentity: { dbId: core.store.dbId(), restoreEpoch: core.store.restoreEpoch() },
    data: { conversations: { [CONV]: { humanEventIds: mapping } } },
    summary: () => ({ sourceId: SRC, conversations: 1 }),
    latestHumanEventId: () => null,
    syncStateValid: () => true,
  };
  const collector = {
    sessions: new Map([[CONV, { id: CONV, disposed: false }]]),
    status: () => ({ stats: {}, registered: true, sessionApi: {}, sessions: [], reclaimedSessions: [] }),
    flush: async () => {},
    recheckIdentity: async () => {},
    currentTurnKey: () => null,
    turnHuman: () => null,
  };
  // 无原生 Skill：治理元数据是共享产品能力，不只为 Skill 模式提供。
  const config = resolveConfig({
    coreUrl: base, writePolicy: 'human_turn', collaborativeEnabled: true,
    observationEnabled: true, memorySkillEnabled: false, toolRenderMaxChars: 20000,
  });
  const logger = { info() {}, warn() {}, error() {} };
  const client = new CoreClient({
    coreUrl: base, token: secrets.adapterToken, logger,
    uploadTimeoutMs: 2000, toolTimeoutMs: 5000,
  });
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
  const createFact = (subject, text, eventId, quote) => {
    const r = manage([{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: subject, text, reason: 'seed',
      evidenceRefs: [{ eventId, quote, role: 'direct' }],
    }]);
    assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
    return r.results[0].memoryId;
  };
  const seedPending = () => {
    const e1 = ingest('conv-a', '我这个月已经第三次在周末去爬山了');
    const e2 = ingest('conv-a', '上周末我又去骑行了四十公里');
    const e3 = ingest('conv-b', '上上周末我参加了社区羽毛球活动');
    const m1 = createFact('weekend_hiking', '用户本月已三次在周末爬山', e1, '我这个月已经第三次在周末去爬山了');
    const m2 = createFact('weekend_cycling', '用户上周末骑行四十公里', e2, '上周末我又去骑行了四十公里');
    const m3 = createFact('weekend_badminton', '用户上上周末参加社区羽毛球活动', e3, '上上周末我参加了社区羽毛球活动');
    const claim = { objectKey: 'outdoor_sport', qualifierKey: null, stance: 'affirm' };
    const sub = submitObservation(core.db, core.store, {
      scope: 'global', scopeId: '*', topicKey: 'weekend_activity', facetKey: 'sample_pattern',
      granularity: 'aspect', kind: 'fact',
      text: '在已记录的三次周末活动中，用户都选择了运动类活动（样本限定）',
      keywords: ['周末', '运动'],
      sources: [m1, m2, m3].map((memoryId) => ({ memoryId, revision: 1, role: 'support', required: true, claim })),
      evidenceRefs: [
        { eventId: e1, quote: '我这个月已经第三次在周末去爬山了', role: 'direct' },
        { eventId: e2, quote: '上周末我又去骑行了四十公里', role: 'direct' },
        { eventId: e3, quote: '上上周末我参加了社区羽毛球活动', role: 'direct' },
      ],
      reason: 'seed', restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
    const e4 = ingest('conv-b', '这个月我第四次在周末去爬山了');
    const revised = manage([{
      opId: 'o1', action: 'supersede', targetId: m1, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: '用户本月已四次在周末爬山', reason: 'seed revise',
      evidenceRefs: [{ eventId: e4, quote: '这个月我第四次在周末去爬山了', role: 'direct' }],
    }]);
    assert.equal(revised.results[0].outcome, 'applied', JSON.stringify(revised));
    return { identityId: sub.identityId, obsId: sub.memoryId, m1, m2, m3 };
  };
  const renderJson = (name, args, value) => {
    const text = tool(name).output.render(args, value)[0].text;
    return JSON.parse(text.slice(text.indexOf('\n') + 1));
  };
  const stop = async () => {
    await new Promise((resolve) => server.close(() => resolve()));
    core.close(); helpers.removeRoot(root);
  };
  return { core, tool, seedPending, renderJson, base, secrets, stop };
}

test('HF9-03 Adapter 真实链：search/context 无 Skill 可见 meta，render 保真无 stale', async () => {
  const h = await harness();
  try {
    const w = h.seedPending();
    const searchArgs = { query: '周末 爬山 骑行 羽毛球', topicHints: ['周末活动'], limit: 10 };
    const search = await h.tool('memory_search').execute(searchArgs, exec());
    assert.equal(search.ok, true, JSON.stringify(search));
    const rm = search.data.result.relatedMaintenance;
    assert.ok(rm, 'memory_search 应带 relatedMaintenance');
    assert.equal(rm.items[0].identityId, w.identityId);
    assert.equal(rm.items[0].nextStep, 'reverify_with_current_sources');
    assert.ok(!search.data.result.items.some((i) => i.memoryId === w.obsId));
    assert.ok(!JSON.stringify(search.data).includes('样本限定'));
    const renderedSearch = h.renderJson('memory_search', searchArgs, search);
    assert.equal(renderedSearch.result.relatedMaintenance.items[0].identityId, w.identityId);
    assert.equal(renderedSearch.result.relatedMaintenance.items[0].expectedGeneration,
      rm.items[0].expectedGeneration);
    assert.equal(renderedSearch.result.relatedMaintenance.items[0].path.submit.reverify, true);
    assert.equal(renderedSearch.result.relatedMaintenance.items[0].path.evidence.targetEvidenceMode,
      'linked_current');

    const ctxArgs = { userText: '用户周末爬山骑行羽毛球活动' };
    const ctx = await h.tool('context_lookup').execute(ctxArgs, exec());
    assert.equal(ctx.ok, true, JSON.stringify(ctx));
    assert.equal(ctx.data.plan.relatedMaintenance.items[0].identityId, w.identityId,
      'recallEnabled=false 时 context tool 仍提示前台维护');
    assert.ok(!ctx.data.plan.blocks.some((b) => b.text.includes('样本限定')));
    const renderedCtx = h.renderJson('context_lookup', ctxArgs, ctx);
    assert.equal(renderedCtx.plan.relatedMaintenance.items[0].identityId, w.identityId);
    assert.equal(renderedCtx.plan.coverage, ctx.data.plan.coverage);

    // capabilities 协商字段。
    const caps = await fetch(`${h.base}/v1/memory/capabilities`, {
      headers: { authorization: `Bearer ${h.secrets.adapterToken}` },
    }).then((r) => r.json());
    assert.equal(caps.data?.relatedMaintenanceV1 ?? caps.relatedMaintenanceV1, true);
  } finally { await h.stop(); }
});

test('HF9-03 Adapter 开关关闭输出不变（observation/collaborative disabled）', async () => {
  for (const policies of [
    { observationPolicy: { enabled: false, recallEnabled: false, maintenanceBatchSize: 20 } },
    { collaborativePolicy: { ...ON, enabled: false } },
  ]) {
    const h = await harness(policies);
    try {
      h.seedPending();
      const search = await h.tool('memory_search').execute(
        { query: '周末 爬山 骑行 羽毛球', limit: 10 }, exec());
      assert.equal(search.ok, true, JSON.stringify(search));
      assert.equal(search.data.result.relatedMaintenance, undefined);
      assert.ok(search.data.result.items.length >= 3, '事实检索本身不受开关影响');
      const ctx = await h.tool('context_lookup').execute(
        { userText: '用户周末爬山骑行羽毛球活动' }, exec());
      assert.equal(ctx.ok, true, JSON.stringify(ctx));
      assert.equal(ctx.data.plan.relatedMaintenance, undefined);
    } finally { await h.stop(); }
  }
});

test('HF9-03 Adapter 回执预算：长正文收缩时治理身份不裁，旧形状不编造', () => {
  const item = {
    identityId: 'identity-1', scope: 'global', scopeId: '*',
    topicKey: 'weekend_activity', facetKey: 'sample_pattern', granularity: 'aspect',
    state: 'pending_verification', identityState: 'pending_verification',
    stateReason: 'source_changed', queueId: 'queue-1', kind: 'verify_consolidation',
    queueState: 'awaiting_foreground', currentMemoryId: 'obs-1', currentRevision: 1,
    verifiedRevision: 1, targetGeneration: 2, changeGeneration: 2, expectedGeneration: 2,
    restoreEpoch: 'epoch-1', nextStep: 'reverify_with_current_sources',
    relation: 'dependency', relatedMemoryIds: ['m1', 'm2', 'm3'], relatedCount: 3,
    path: {
      detail: { tool: 'memory_observation', action: 'detail', identityId: 'identity-1' },
      evidence: {
        tool: 'memory_evidence', targetEvidenceMode: 'linked_current',
        targets: [{ memoryId: 'm1', revision: 2 }], note: '取证说明'.repeat(50),
      },
      submit: {
        tool: 'memory_observation', action: 'submit', reverify: true, identityId: 'identity-1',
        scope: 'global', scopeId: '*', topicKey: 'weekend_activity', facetKey: 'sample_pattern',
        granularity: 'aspect', expectedGeneration: 2, restoreEpoch: 'epoch-1',
      },
    },
    guidance: '治理提示说明'.repeat(80),
  };
  const value = {
    ok: true, status: 'ok', message: 'search',
    data: {
      result: {
        items: [1, 2, 3].map((i) => ({
          memoryId: `m${i}`, revision: 1, scope: 'global', scopeId: '*',
          subjectKey: `subject_${i}`, text: '长正文'.repeat(400),
        })),
        hasMore: false,
        relatedMaintenance: {
          items: [item], total: 1, returned: 1, hasMore: false, coverage: 'related_only',
        },
      },
    },
  };
  const text = renderStructuredResult({}, value, 4000)[0].text;
  assert.ok(text.length <= 4000, `render 超预算 ${text.length}`);
  const parsed = JSON.parse(text.slice(text.indexOf('\n') + 1));
  const kept = parsed.result.relatedMaintenance.items[0];
  assert.equal(kept.identityId, 'identity-1');
  assert.equal(kept.expectedGeneration, 2);
  assert.equal(kept.nextStep, 'reverify_with_current_sources');
  assert.equal(kept.currentMemoryId, 'obs-1');
  assert.equal(kept.path.submit.identityId, 'identity-1');
  // 旧 Core 形状投影不编造 relatedMaintenance。
  const legacy = projectStructuredData({
    result: { items: [{ memoryId: 'm1', revision: 1, text: '旧事实' }], hasMore: false },
  });
  assert.equal(legacy.result.relatedMaintenance, undefined);
  const legacyPlan = projectStructuredData({
    plan: { coverage: 'unknown', mode: 'tool', blocks: [{ kind: 'memory', text: '旧块', refs: ['memory:m1@1'] }] },
  });
  assert.equal(legacyPlan.plan.relatedMaintenance, undefined);
});
