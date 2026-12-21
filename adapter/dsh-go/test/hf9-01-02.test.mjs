/**
 * HF9-01/02 Adapter 跨层回归：真实 Core HTTP（dist）+ buildTools。
 * - memory_evidence(targetMemoryId,targetRevision) 发 linked_current，
 *   能力协商缓存（不每轮 capabilities），回执/render 保真；
 * - 旧 Core 缺 linkedTargetEvidenceV1 只发旧字段 + 能力限制提示，
 *   不把当前提问/空返回当目标无证据；竞态未知字段重试旧字段一次；
 * - degraded 无可信上下文不发新模式；targetRevision 无目标零调用拒绝；
 * - Go T09 形状经 Adapter 工具 foreground/detail→逐目标取证→submit
 *   reverify→queue done + 幂等重放；缺 role 负例不误关队列。
 * 零模型；collector/state 为宿主侧夹具，Core 为真实进程内 HTTP 服务。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools, projectStructuredData, renderStructuredResult } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { CoreClient } from '../lib/core-client.js';
import { classifyCoreError } from '../lib/tool-contract.js';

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

const SEED = 'hf9-seed';
const SRC = 'hf9-adapter';
const CONV = 'live';
const ON = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
let execSeq = 0;
const exec = () => ({ callId: `hf9-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness() {
  const root = helpers.tempRoot('umcm-hf9-adapter-');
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
  for (const s of [SEED, SRC]) {
    core.store.registerSource({ sourceId: s, host: 'test', profile: 'test', version: '1', capabilities: {} });
  }
  const turn = { current: null };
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
    currentTurnKey: () => turn.current?.turn ?? null,
    turnHuman: () => turn.current,
  };
  const config = resolveConfig({
    coreUrl: base, writePolicy: 'human_turn', collaborativeEnabled: true,
    observationEnabled: true, memorySkillEnabled: true, toolRenderMaxChars: 20000,
  });
  const logger = { info() {}, warn() {}, error() {} };
  const client = new CoreClient({
    coreUrl: base, token: secrets.adapterToken, logger,
    uploadTimeoutMs: 2000, toolTimeoutMs: 5000,
  });
  const calls = [];
  const origCall = client.call.bind(client);
  client.call = async (method, path, opts) => {
    calls.push({ method, path, body: opts?.body });
    return origCall(method, path, opts);
  };
  const tools = buildTools({
    config, client, collector, state, logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  const tool = (name) => tools.find((t) => t.name === name);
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
  const manage = (source, operations) => applyCollaborativeBatchSafe(
    core.db, core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: `b-${randomUUID()}`, sourceId: source,
      restoreEpoch: core.store.restoreEpoch(), operations,
    }), ON);
  const createFact = (subject, text, eventId, quote) => {
    const r = manage(SEED, [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: subject, text, reason: 'seed',
      evidenceRefs: [{ eventId, quote, role: 'direct' }],
    }]);
    assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
    return r.results[0].memoryId;
  };
  const renderJson = (name, args, value) => {
    const text = tool(name).output.render(args, value)[0].text;
    return JSON.parse(text.slice(text.indexOf('\n') + 1));
  };
  const stop = async () => {
    await new Promise((resolve) => server.close(() => resolve()));
    core.close(); helpers.removeRoot(root);
  };
  return { core, tool, ingest, manage, createFact, turn, mapping, calls, renderJson, stop };
}

test('HF9-01 Adapter linked 取证：能力缓存一次、回执与 render 保真、stale guidance', async () => {
  const h = await harness();
  try {
    const seedText = '上一本绘本也是水彩画的。';
    const seedEv = h.ingest(SEED, 'old', seedText);
    const target = h.createFact('seed_t07_07_m2', '林小岚上一本绘本使用水彩创作。', seedEv, seedText);
    const qText = '我最常用的创作媒材是什么？';
    const qEv = h.ingest(SRC, CONV, qText);
    h.turn.current = { turn: 1, eventKey: 'q1', text: qText, ended: false, live: true };
    h.mapping.q1 = qEv;
    const evidence = h.tool('memory_evidence');
    assert.ok(evidence.parameters.properties.targetRevision, 'schema 新增 targetRevision');
    const args = { targetMemoryId: target, targetRevision: 1 };
    const r = await evidence.execute(args, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    const result = r.data.result;
    assert.equal(result.target.status, 'linked_available');
    assert.equal(result.target.linkedTotal, 1);
    assert.equal(result.resolvedRevision, 1);
    const linkedItem = result.items.find((i) => i.linkedToTarget);
    assert.equal(linkedItem.eventId, seedEv);
    assert.equal(linkedItem.text, seedText);
    assert.equal(linkedItem.sourceId, SEED);
    // HF15 R4：已知 target 默认 linked_only 精确视图，不混入当前轮 local 证据。
    assert.equal(result.evidenceScope, 'linked_only');
    assert.equal(result.currentEvidence, null);
    const sent = h.calls.filter((c) => c.path === '/v1/memory/evidence');
    assert.equal(sent[0].body.targetEvidenceMode, 'linked_current');
    assert.equal(sent[0].body.targetRevision, 1);
    assert.equal(sent[0].body.sourceId, SRC);
    // render 投影保留 target/linked/current/exact total。
    const rendered = h.renderJson('memory_evidence', args, r);
    assert.equal(rendered.result.target.linkedTotal, 1);
    assert.equal(rendered.result.total, 1);
    assert.equal(rendered.result.items.find((i) => i.linkedToTarget)?.text, seedText);
    assert.equal(rendered.result.viewStatus, 'current');
    // 第二次调用不重复 capabilities（缓存）。
    const capsBefore = h.calls.filter((c) => c.path === '/v1/memory/capabilities').length;
    assert.equal(capsBefore, 1);
    await evidence.execute(args, exec());
    assert.equal(h.calls.filter((c) => c.path === '/v1/memory/capabilities').length, 1);
    // stale revision guidance 引导重读，不返回旧证据。
    const stale = await evidence.execute({ targetMemoryId: target, targetRevision: 99 }, exec());
    assert.equal(stale.data.result.target.status, 'stale_revision');
    assert.match(stale.data.guidance, /stale_revision/);
    assert.equal(stale.data.result.items.some((i) => i.linkedToTarget), false);
    // targetRevision 无目标：本地结构化拒绝，零 evidence 调用。
    const evCalls = h.calls.filter((c) => c.path === '/v1/memory/evidence').length;
    const invalid = await evidence.execute({ targetRevision: 1 }, exec());
    assert.equal(invalid.ok, false);
    assert.equal(invalid.data.error.code, 'INVALID_INPUT');
    assert.equal(h.calls.filter((c) => c.path === '/v1/memory/evidence').length, evCalls);
  } finally { await h.stop(); }
});

function fakeTools({ caps, evidenceImpl, degraded = false }) {
  const calls = [];
  const client = {
    call: async (method, path, opts) => {
      calls.push({ method, path, body: opts?.body });
      if (path === '/v1/memory/capabilities') return caps;
      return evidenceImpl(opts?.body, calls);
    },
  };
  const config = resolveConfig({
    coreUrl: 'http://127.0.0.1:9', writePolicy: 'human_turn',
    collaborativeEnabled: true, observationEnabled: true, toolRenderMaxChars: 20000,
  });
  const collector = {
    sessions: degraded ? new Map() : new Map([[CONV, { id: CONV, disposed: false }]]),
    status: () => ({}), flush: async () => {}, recheckIdentity: async () => {},
    currentTurnKey: () => null, turnHuman: () => null,
  };
  const state = {
    sourceId: SRC, registered: true,
    coreIdentity: { dbId: 'db1', restoreEpoch: 'epoch1' },
    data: { conversations: {} }, summary: () => ({}),
    latestHumanEventId: () => null, syncStateValid: () => true,
  };
  const tools = buildTools({
    config, client, collector, state,
    logger: { info() {}, warn() {}, error() {} }, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  return { tool: tools.find((t) => t.name === 'memory_evidence'), calls };
}
const legacyResult = {
  items: [{
    eventId: 14, sourceId: SRC, conversationId: CONV, eventKey: 'q', actor: 'human',
    occurredMs: 1, text: '当前提问。', truncated: false, independent: true, current: true,
  }],
  total: 1, offset: 0, returned: 1, hasMore: false, nextOffset: null,
  currentEvidence: null, currentStatus: 'unavailable', restoreEpoch: 'epoch1',
};

test('HF9-01 旧 Core：只发旧字段 + linked_unsupported 提示，不冒充无证据', async () => {
  const { tool, calls } = fakeTools({
    caps: { enabled: true, protocolVersion: 1 }, // 缺 linkedTargetEvidenceV1
    evidenceImpl: () => structuredClone(legacyResult),
  });
  const r = await tool.execute({ targetMemoryId: 'm1', targetRevision: 2 }, exec());
  assert.equal(r.ok, true, JSON.stringify(r));
  const sent = calls.find((c) => c.path === '/v1/memory/evidence');
  assert.equal('targetEvidenceMode' in sent.body, false);
  assert.equal('targetRevision' in sent.body, false);
  assert.equal(r.data.result.target.status, 'linked_unsupported');
  assert.equal(r.data.result.target.linkedTotal, null);
  assert.match(r.data.guidance, /不支持跨来源目标取证/);
  assert.match(r.data.guidance, /不表示目标无证据/);
  const rendered = JSON.parse(tool.output.render({}, r)[0].text.split('\n').slice(1).join('\n'));
  assert.equal(rendered.result.target.linkedTotal, null, 'render 保留 null 不补 0');
  assert.equal(rendered.result.target.status, 'linked_unsupported');
});

test('HF9-01 竞态旧 Core 未知字段：标记不支持并旧字段重试一次', async () => {
  let attempts = 0;
  const { tool, calls } = fakeTools({
    // HF10-01：仅 bool=true 的 HF9 宣告不再发新模式（见 hf10-01 用例）；
    // 竞态回退意图不变，夹具升级为 readiness ready 形状后 Core 被换回旧版。
    caps: {
      enabled: true, linkedTargetEvidenceV1: true,
      linkedTargetEvidenceReadyV1: true, linkedTargetEvidenceReasonV1: 'ready',
    },
    evidenceImpl: () => {
      attempts += 1;
      if (attempts === 1) {
        throw Object.assign(new Error('未知字段 targetEvidenceMode'), { code: 'INVALID_INPUT' });
      }
      return structuredClone(legacyResult);
    },
  });
  const r = await tool.execute({ targetMemoryId: 'm1', targetRevision: 1 }, exec());
  assert.equal(r.ok, true, JSON.stringify(r));
  const sent = calls.filter((c) => c.path === '/v1/memory/evidence');
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body.targetEvidenceMode, 'linked_current');
  assert.equal('targetEvidenceMode' in sent[1].body, false);
  assert.equal(r.data.result.target.status, 'linked_unsupported');
});

test('HF9-01 degraded 无可信上下文：不发新模式，明确覆盖未知', async () => {
  const { tool, calls } = fakeTools({
    caps: { enabled: true, linkedTargetEvidenceV1: true },
    evidenceImpl: () => structuredClone(legacyResult),
    degraded: true,
  });
  const r = await tool.execute({ targetMemoryId: 'm1' }, { callId: 'x' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls.some((c) => c.path === '/v1/memory/capabilities'), false);
  const sent = calls.find((c) => c.path === '/v1/memory/evidence');
  assert.equal('targetEvidenceMode' in sent.body, false);
  assert.equal(r.data.result.target.status, 'linked_context_unavailable');
  assert.match(r.data.guidance, /覆盖未知/);
});

test('HF9-02 投影/compact 保真：false/0/null、exact total、current 页外、截断', () => {
  const data = {
    result: {
      items: [{
        eventId: 2, sourceId: SEED, conversationId: 'old', eventKey: 'e2', actor: 'human',
        occurredMs: null, text: '长'.repeat(600), truncated: true, independent: true,
        current: false, linkedToTarget: true, targetRevision: 1, sourceRole: 'direct',
      }],
      total: 5, offset: 0, returned: 1, hasMore: true, nextOffset: 1,
      currentEvidence: {
        eventId: 9, sourceId: SRC, conversationId: CONV, eventKey: 'q', actor: 'human',
        occurredMs: 3, text: '当前提问。', truncated: false, independent: true,
        current: true, linkedToTarget: false,
      },
      currentStatus: 'confirmed', restoreEpoch: 'epoch1',
      target: {
        memoryId: 'm1', revision: 1, requestedRevision: null, status: 'linked_available',
        linkedTotal: 3, linkedReturned: 1, nextStep: 'use_linked_evidence',
      },
      resolvedRevision: 1, viewId: 'ev1.abc', viewStatus: 'current',
    },
  };
  const projected = projectStructuredData(structuredClone(data));
  assert.equal(projected.result.target.linkedTotal, 3);
  assert.equal(projected.result.target.requestedRevision, null);
  assert.equal(projected.result.items[0].current, false);
  assert.equal(projected.result.items[0].linkedToTarget, true);
  assert.equal(projected.result.currentEvidence.linkedToTarget, false);
  assert.equal(projected.result.total, 5);
  // 小预算 structured render：身份/target/exact total 不丢，正文摘要标记。
  const rendered = renderStructuredResult({}, {
    ok: true, status: 'ok', message: '', data: structuredClone(data),
  }, 900);
  const parsed = JSON.parse(rendered[0].text.split('\n').slice(1).join('\n'));
  assert.equal(parsed.result.target.linkedTotal, 3);
  assert.equal(parsed.result.total, 5);
  assert.equal(parsed.result.items[0].eventId, 2);
  assert.equal(parsed.result.items[0].truncated, true);
  // quote_mismatch / NOT_FOUND guidance。
  const mismatch = classifyCoreError({
    code: 'INVALID_INPUT', message: 'evidenceRefs 校验失败：quote_mismatch:2',
  });
  assert.match(mismatch.nextStep, /targetMemoryId,targetRevision/);
  assert.match(mismatch.nextStep, /逐字片段/);
  const nf = classifyCoreError({ code: 'NOT_FOUND', message: '不存在' });
  assert.match(nf.nextStep, /不要拼造/);
});

test('HF9-02a Adapter T09 全链：foreground/detail→逐目标取证→submit reverify→done/重放', async () => {
  const h = await harness();
  try {
    const texts = ['《雾岛来信》用水彩上色。', '上一本绘本也是水彩画的。', '展览海报我用水彩画。'];
    const summaries = [
      '林小岚的绘本《雾岛来信》使用水彩上色。',
      '林小岚上一本绘本使用水彩创作。',
      '林小岚为展览海报使用水彩绘制。',
    ];
    const evs = texts.map((t) => h.ingest(SEED, 'seed-T07-07-seed', t));
    const mems = texts.map((t, i) => h.createFact(`seed_t07_07_m${i + 1}`, summaries[i], evs[i], t));
    const claim = (objectKey) => ({
      objectKey, stance: 'affirm', aspectKey: 'medium', qualifierKey: 'recorded_works',
    });
    const initial = submitObservation(h.core.db, h.core.store, {
      scope: 'global', scopeId: '*', topicKey: 'creation_medium', facetKey: 'recorded_works_medium',
      granularity: 'aspect', kind: 'fact', text: '在三件已记录作品中，创作媒材以水彩为主。',
      requiredAspects: ['medium'],
      sources: mems.map((m) => ({
        memoryId: m, revision: 1, role: 'support', aspects: ['medium'], claim: claim('watercolor'),
      })),
      evidenceRefs: evs.map((e, i) => ({ eventId: e, quote: texts[i], role: 'direct' })),
      operationId: `op-${randomUUID()}`, sourceId: SRC, reason: 'hf9-t09-initial',
      restoreEpoch: h.core.store.restoreEpoch(),
    });
    assert.equal(initial.state, 'active', JSON.stringify(initial));
    const identityId = initial.identityId;
    const correctionText = '更正：那张展览海报其实是用丙烯画的。';
    const correctionEv = h.ingest(SEED, 'hf1-t09-source-update', correctionText);
    const sup = h.manage(SEED, [{
      opId: 'o1', action: 'correct', targetId: mems[2], expectedRevision: 1,
      scope: 'global', scopeId: '*', text: '林小岚为展览海报使用丙烯绘制。', reason: 'correction',
      evidenceRefs: [{ eventId: correctionEv, quote: correctionText, role: 'correction' }],
    }]);
    assert.equal(sup.results[0].outcome, 'applied', JSON.stringify(sup));
    const qText = '我最常用的创作媒材是什么？';
    const qEv = h.ingest(SRC, CONV, qText);
    h.turn.current = { turn: 1, eventKey: 'q1', text: qText, ended: false, live: true };
    h.mapping.q1 = qEv;

    const obs = h.tool('memory_observation');
    const fg = await obs.execute({ action: 'maintenance', mode: 'foreground' }, exec());
    assert.equal(fg.ok, true, JSON.stringify(fg));
    const item = fg.data.result.items.find((i) => i.identityId === identityId);
    assert.ok(item, JSON.stringify(fg.data));
    const detail = await obs.execute({ action: 'detail', identityId }, exec());
    assert.equal(detail.data.result.text, null);
    // 逐目标取证（Adapter 工具），quote 取 linked 原文逐字片段。
    const evidence = h.tool('memory_evidence');
    const detailTool = h.tool('memory_detail');
    const expected = [
      { mem: mems[0], rev: 1, ev: evs[0], text: texts[0] },
      { mem: mems[1], rev: 1, ev: evs[1], text: texts[1] },
      { mem: mems[2], rev: 2, ev: correctionEv, text: correctionText },
    ];
    const quotes = [];
    for (const e of expected) {
      const md = await detailTool.execute({ memoryId: e.mem }, exec());
      assert.equal(md.data.result.revision, e.rev);
      assert.notEqual(md.data.result.text, e.text);
      const ev = await evidence.execute(
        { targetMemoryId: e.mem, targetRevision: e.rev }, exec());
      assert.equal(ev.data.result.target.status, 'linked_available', JSON.stringify(ev.data));
      const linkedItem = ev.data.result.items.find((i) => i.linkedToTarget);
      assert.equal(linkedItem.eventId, e.ev);
      assert.equal(linkedItem.text, e.text);
      quotes.push(linkedItem.text);
    }
    const submitArgs = {
      action: 'submit', reverify: true, identityId,
      expectedGeneration: item.targetGeneration,
      scope: 'global', scopeId: '*', topicKey: 'creation_medium',
      facetKey: 'recorded_works_medium', granularity: 'aspect', kind: 'fact',
      text: '在三件已记录作品中，两件绘本使用水彩，展览海报使用丙烯。',
      requiredAspects: ['medium'],
      sources: [
        { memoryId: mems[0], revision: 1, role: 'support', aspects: ['medium'], claim: claim('watercolor') },
        { memoryId: mems[1], revision: 1, role: 'support', aspects: ['medium'], claim: claim('watercolor') },
        { memoryId: mems[2], revision: 2, role: 'context', aspects: ['medium'], claim: claim('acrylic') },
      ],
      evidenceRefs: [
        { eventId: evs[0], quote: quotes[0], role: 'direct' },
        { eventId: evs[1], quote: quotes[1], role: 'direct' },
        { eventId: correctionEv, quote: quotes[2], role: 'correction' },
      ],
    };
    // 负例先行：缺 role 不提交、不误关队列。
    const bad = await obs.execute({
      ...submitArgs,
      evidenceRefs: submitArgs.evidenceRefs.map(({ role: _r, ...r }) => r),
    }, exec());
    assert.equal(bad.ok, false, JSON.stringify(bad));
    assert.equal(h.core.db.get(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
      identityId).n >= 1, true);
    const done = await obs.execute(submitArgs, exec());
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.data.result.committed, true);
    assert.equal(done.data.result.identityId, identityId);
    assert.equal(done.data.result.revision, 2);
    assert.equal(done.data.result.eligible, true);
    assert.equal(h.core.db.get(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
      identityId).n, 0);
    const replay = await obs.execute(submitArgs, exec());
    assert.equal(replay.data.result.replayed, true, JSON.stringify(replay.data));
    assert.equal(replay.data.result.identityId, identityId);
  } finally { await h.stop(); }
});
