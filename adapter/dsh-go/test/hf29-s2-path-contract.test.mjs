/**
 * HF29 S2：治理 path 按 OBSERVATION_ACTION_FIELDS 合同投影。
 * 真 Core HTTP + buildTools：新归纳 hint path、pending reverify path、
 * 模型注入 epoch 拒绝、Adapter 可信注入 epoch、entity null 省略。
 * 零模型；mock 宿主非 Go 实机。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildTools, projectStructuredData, prepareForRelatedMaintenance,
} from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { CoreClient } from '../lib/core-client.js';
import { OBSERVATION_ACTION_FIELDS, validateObservationShape } from '../lib/tool-contract.js';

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
const SEED = 'hf29-seed'; const SRC = 'hf29-adapter'; const CONV = 'live';
const ON = { enabled: true, scopes: ['global', 'project', 'conversation'], operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'] };
let seq = 0;
const exec = () => ({ callId: `hf29-${++seq}`, agent: { session: { id: CONV } } });

function assertPathLegal(path) {
  for (const [name, step] of Object.entries(path)) {
    if (name === 'note') { assert.equal(typeof step, 'string'); continue; }
    assert.ok(!('restoreEpoch' in step), `${name} 不得含 restoreEpoch`);
    if (name === 'evidence') {
      assert.deepEqual(Object.keys(step).sort(),
        ['evidenceScope', 'note', 'targetEvidenceMode', 'targets', 'tool'].filter((k) => k in step).sort());
      continue;
    }
    const contract = OBSERVATION_ACTION_FIELDS[step.action];
    assert.ok(contract, `${name} action 合法`);
    const allowed = new Set(['tool', 'action', ...contract.required, ...contract.optional]);
    for (const k of Object.keys(step)) assert.ok(allowed.has(k), `${name}.${k} 必须在 action 合同内`);
    if ('entityId' in step) assert.notEqual(step.entityId, null, 'entityId null 须省略');
    if ('identityId' in step) assert.notEqual(step.identityId, null, 'identityId null 须省略');
  }
  assert.match(path.note, /逐目标/);
  assert.match(path.note, /text\/sources\/evidenceRefs/);
}

test('HF29 S2 投影矩阵：非法字段全剥离、entity/identity null 省略、非空保留、prepare 不变', () => {
  const data = { result: { items: [], hasMore: false, relatedMaintenance: {
    total: 1, returned: 1, hasMore: false, coverage: 'related_only',
    items: [{
      identityId: 'id1', scope: 'global', scopeId: '*', topicKey: 't', facetKey: 'f',
      granularity: 'aspect', expectedGeneration: 2, restoreEpoch: 'secret',
      nextStep: 'reverify_with_current_sources',
      path: {
        detail: { tool: 'memory_observation', action: 'detail', identityId: 'id1', restoreEpoch: 'x', mode: 'foreground' },
        evidence: { tool: 'memory_evidence', targetEvidenceMode: 'linked_current', evidenceScope: 'linked_only', targets: [{ memoryId: 'm1', revision: 2, restoreEpoch: 'x' }], note: 'n' },
        submit: { tool: 'memory_observation', action: 'submit', reverify: true, identityId: 'id1', entityId: null, scope: 'global', scopeId: '*', topicKey: 't', facetKey: 'f', granularity: 'aspect', expectedGeneration: 2, restoreEpoch: 'secret', mode: 'x', focusMemoryId: 'm', limit: 1 },
      },
    }],
    consolidationHint: {
      kind: 'consider_consolidation', scope: 'global', scopeId: '*', independentSources: 3,
      nextStep: 'assess_consolidation_value',
      path: {
        candidates: { tool: 'memory_observation', action: 'candidates', scope: 'global', scopeId: '*', focusMemoryId: 'm1', entityId: 'ent1', restoreEpoch: 'x' },
        evidence: { tool: 'memory_evidence', targetEvidenceMode: 'linked_current', evidenceScope: 'linked_only', targets: [{ memoryId: 'm1', revision: 1 }] },
        submit: { tool: 'memory_observation', action: 'submit', scope: 'global', scopeId: '*', identityId: null, entityId: 'ent1', restoreEpoch: 'x' },
      },
    },
  } } };
  const out = projectStructuredData(structuredClone(data), '', '');
  const item = out.result.relatedMaintenance.items[0];
  assert.ok(!('restoreEpoch' in item), '顶层内部 epoch 不进模型回执');
  assertPathLegal(item.path);
  assert.equal(item.path.submit.identityId, 'id1');
  assert.ok(!('entityId' in item.path.submit));
  const hint = out.result.relatedMaintenance.consolidationHint;
  assertPathLegal(hint.path);
  assert.equal(hint.path.submit.entityId, 'ent1', '非空 entity 保留');
  assert.ok(!('identityId' in hint.path.submit), 'identityId null 省略');
  assert.equal(hint.path.candidates.focusMemoryId, 'm1');
  // prepare：lazy 缺项一次加载、full/已载齐无建议（既有行为不变）
  const rm = out.result.relatedMaintenance;
  const lazy = { effective: 'lazy', available: true, loaderName: 'umcm_tools', visibleNames: ['umcm_tools'], hiddenNames: ['memory_observation', 'memory_evidence'] };
  assert.deepEqual(prepareForRelatedMaintenance(rm, lazy).args.load, ['memory_observation', 'memory_evidence']);
  assert.equal(prepareForRelatedMaintenance(rm, { ...lazy, effective: 'full', loaderName: null }), null);
  assert.equal(prepareForRelatedMaintenance(rm, { ...lazy, visibleNames: ['memory_observation', 'memory_evidence'] }), null);
  assert.equal(prepareForRelatedMaintenance(rm, null), null);
  // 模型直接注入 epoch 仍拒绝
  const bad = validateObservationShape({
    action: 'submit', scope: 'global', scopeId: '*', topicKey: 't', facetKey: 'f',
    text: 'x', sources: [], evidenceRefs: [], restoreEpoch: 'secret',
  });
  assert.ok(bad !== null && /restoreEpoch/.test(bad.message), JSON.stringify(bad));
});

async function harness() {
  const root = helpers.tempRoot('umcm-hf29-');
  const cfg = runtimeCfg.resolveConfig({ dataRoot: root, port: 8799 });
  const paths = runtimeCfg.pathsOf(cfg); runtimeCfg.ensureDirs(paths);
  const secrets = runtimeCfg.loadOrCreateSecrets(paths);
  const core = helpers.openCore(root);
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs, logger: new Logger(paths.logsDir),
    runtime: { instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(), nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion, platform: process.platform, arch: process.arch, dataRoot: root, port: 0 },
    secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256, collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    sourceBindings: { adapterSourceId: SRC }, onStop: () => server.close(),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const s of [SEED, SRC]) core.store.registerSource({ sourceId: s, host: 'test', profile: 'test', version: '1', capabilities: {} });
  const turn = { current: null }; const mapping = {};
  const state = {
    sourceId: SRC, registered: true,
    coreIdentity: { dbId: core.store.dbId(), restoreEpoch: core.store.restoreEpoch() },
    data: { conversations: { [CONV]: { humanEventIds: mapping } } },
    summary: () => ({ sourceId: SRC }), latestHumanEventId: () => null, syncStateValid: () => true,
  };
  const collector = {
    sessions: new Map([[CONV, { id: CONV, disposed: false }]]),
    status: () => ({ stats: {}, registered: true, sessionApi: {}, sessions: [], reclaimedSessions: [] }),
    flush: async () => {}, recheckIdentity: async () => {},
    currentTurnKey: () => turn.current?.turn ?? null, turnHuman: () => turn.current,
  };
  const config = resolveConfig({
    coreUrl: base, writePolicy: 'human_turn', collaborativeEnabled: true,
    observationEnabled: true, memorySkillEnabled: true, toolRenderMaxChars: 20000,
  });
  const logger = { info() {}, warn() {}, error() {} };
  const client = new CoreClient({ coreUrl: base, token: secrets.adapterToken, logger, uploadTimeoutMs: 2000, toolTimeoutMs: 5000 });
  const calls = [];
  const orig = client.call.bind(client);
  client.call = async (method, path, opts) => { calls.push({ method, path, body: opts?.body }); return orig(method, path, opts); };
  const tools = buildTools({ config, client, collector, state, logger, evidence: null, runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} } });
  const tool = (n) => tools.find((t) => t.name === n);
  let eseq = 0;
  const ingest = (source, conv, text) => {
    eseq += 1;
    const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(source, conv, [
      helpers.envelope(source, conv, { eventKey: `k${eseq}-${randomUUID()}`, text, actor: 'human', occurredAtMs: 1000 + eseq * 1000 }),
    ])));
    return r.committed[0].eventId;
  };
  const manage = (operations) => applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `b-${randomUUID()}`, sourceId: SEED,
    restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
  const createFact = (subject, text, eventId, quote) => {
    const r = manage([{ opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: subject, text, reason: 'seed', evidenceRefs: [{ eventId, quote, role: 'direct' }] }]);
    assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
    return r.results[0].memoryId;
  };
  const renderJson = (name, args, value) => {
    const text = tool(name).output.render(args, value)[0].text;
    return JSON.parse(text.slice(text.indexOf('\n') + 1));
  };
  const stop = async () => { await new Promise((r) => server.close(() => r())); core.close(); helpers.removeRoot(root); };
  return { core, tool, ingest, manage, createFact, turn, mapping, calls, renderJson, stop };
}

test('HF29 S1/S2 真 Core：F02 原 query 单命中、互补 query 三命中+hint、path 合法、归纳与 pending reverify 闭环', async () => {
  const h = await harness();
  try {
    const texts = ['《雾岛来信》用水彩上色。', '上一本绘本也是水彩画的。', '展览海报我用水彩画。'];
    const summaries = ['林小岚的绘本《雾岛来信》使用水彩上色。', '林小岚上一本绘本使用水彩创作。', '林小岚为展览海报使用水彩绘制。'];
    const evs = texts.map((t) => h.ingest(SEED, 'old', t));
    const mems = texts.map((t, i) => h.createFact(`seed_t07_07_m${i + 1}`, summaries[i], evs[i], t));
    const qText = '我创作时最常用的媒材是什么？';
    const qEv = h.ingest(SRC, CONV, qText);
    h.turn.current = { turn: 1, eventKey: 'q1', text: qText, ended: false, live: true };
    h.mapping.q1 = qEv;
    const search = h.tool('memory_search');
    // A/B 原初始 query：各单命中、无 hint（前台补查问题，非 Core 漏召）
    for (const args of [
      { query: '创作 常用 媒材', topicHints: ['创作媒材', '绘画材料', '艺术创作偏好'] },
      { query: '创作 媒材 画画 常用', topicHints: ['创作媒材', '艺术偏好'] },
    ]) {
      const r = await search.execute(args, exec());
      const rendered = h.renderJson('memory_search', args, r);
      assert.equal(rendered.result.items.length, 1, JSON.stringify(rendered.result.items));
      assert.equal(rendered.result.hasMore, false);
      assert.equal(rendered.result.relatedMaintenance?.consolidationHint, undefined);
    }
    // 不喂答案值的互补 query（主体+抽象属性）：三命中 + hint
    const compArgs = { query: '林小岚 作品 媒材', topicHints: ['创作媒材', '作品材料', '绘画方式'], limit: 20 };
    const comp = await search.execute(compArgs, exec());
    const compRendered = h.renderJson('memory_search', compArgs, comp);
    assert.equal(compRendered.result.items.length, 3);
    const hint = compRendered.result.relatedMaintenance.consolidationHint;
    assert.equal(hint.kind, 'consider_consolidation');
    assert.equal(hint.independentSources, 3);
    assertPathLegal(hint.path);
    // 按 path：candidates → 逐目标 evidence → submit（entity 省略）
    const obs = h.tool('memory_observation');
    const { tool: _ct, ...candArgs } = hint.path.candidates;
    const cand = await obs.execute(candArgs, exec());
    assert.equal(cand.ok, true, JSON.stringify(cand));
    const evidence = h.tool('memory_evidence');
    const refs = [];
    for (const t of hint.path.evidence.targets) {
      const ev = await evidence.execute(
        { targetMemoryId: t.memoryId, targetRevision: t.revision, evidenceScope: hint.path.evidence.evidenceScope }, exec());
      assert.equal(ev.data.result.target.status, 'linked_available', JSON.stringify(ev.data));
      const item = ev.data.result.items.find((i) => i.linkedToTarget);
      refs.push({ eventId: item.eventId, quote: item.text, role: 'direct' });
    }
    const claim = { objectKey: 'watercolor', stance: 'affirm', aspectKey: 'medium', qualifierKey: 'recorded_works' };
    const submitArgs = {
      ...hint.path.submit, topicKey: 'creation_medium', facetKey: 'recorded_works_medium',
      granularity: 'aspect', kind: 'fact', text: '在三件已记录作品中，创作媒材以水彩为主。',
      requiredAspects: ['medium'],
      sources: hint.sources.map((s) => ({ memoryId: s.memoryId, revision: s.revision, role: 'support', aspects: ['medium'], claim })),
      evidenceRefs: refs,
    };
    delete submitArgs.tool;
    // 模型注入 epoch：本地拒绝、零 observation Core 调用增量
    const obsCallsBefore = h.calls.filter((c) => c.path.includes('observation')).length;
    const epochBad = await obs.execute({ ...submitArgs, restoreEpoch: 'model-injected' }, exec());
    assert.equal(epochBad.ok, false);
    assert.match(JSON.stringify(epochBad), /restoreEpoch/);
    assert.equal(h.calls.filter((c) => c.path.includes('observation')).length, obsCallsBefore);
    const done = await obs.execute(submitArgs, exec());
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(done.data.result.committed, true);
    const identityId = done.data.result.identityId;
    // Adapter 可信注入 epoch 到 HTTP body（模型未传）
    const submitCall = h.calls.filter((c) => c.path.includes('governance-write') || c.path.includes('observation/submit')).at(-1);
    assert.equal(submitCall.body.restoreEpoch, h.core.store.restoreEpoch(), JSON.stringify(h.calls.map((c) => [c.path, c.body?.restoreEpoch])));
    assert.ok(!('entityId' in submitArgs), '无实体省略 entityId 仍同一 identity 建立');
    // 来源更正 → pending；search 治理 path 合法且无 epoch
    const correctionText = '更正：那张展览海报其实是用丙烯画的。';
    const correctionEv = h.ingest(SEED, 'upd', correctionText);
    const sup = h.manage([{
      opId: 'o1', action: 'correct', targetId: mems[2], expectedRevision: 1,
      scope: 'global', scopeId: '*', text: '林小岚为展览海报使用丙烯绘制。', reason: 'correction',
      evidenceRefs: [{ eventId: correctionEv, quote: correctionText, role: 'correction' }],
    }]);
    assert.equal(sup.results[0].outcome, 'applied', JSON.stringify(sup));
    const again = await search.execute(compArgs, exec());
    const againRendered = h.renderJson('memory_search', compArgs, again);
    const item = againRendered.result.relatedMaintenance.items.find((i) => i.identityId === identityId);
    assert.ok(item, JSON.stringify(againRendered.result.relatedMaintenance));
    assert.ok(!('restoreEpoch' in item));
    assertPathLegal(item.path);
    assert.equal(item.path.submit.reverify, true);
    // detail：entityId=null 语义保留在详情，submit 省略
    const { tool: _dt, ...detailArgs } = item.path.detail;
    const detail = await obs.execute(detailArgs, exec());
    assert.equal(detail.ok, true, JSON.stringify(detail));
    assert.equal(detail.data.result.entityId, null);
    const deps = detail.data.result.dependencies.filter((d) => d.eligibility);
    assert.equal(deps.length, 3);
    const refs2 = [];
    for (const d of deps) {
      const ev = await evidence.execute({ targetMemoryId: d.memoryId, targetRevision: d.currentRevision }, exec());
      const linked = ev.data.result.items.find((i) => i.linkedToTarget);
      refs2.push({ eventId: linked.eventId, quote: linked.text, role: d.memoryId === mems[2] ? 'correction' : 'direct' });
    }
    const reverifyArgs = {
      ...item.path.submit,
      text: '在三件已记录作品中，两件绘本使用水彩，展览海报使用丙烯。',
      requiredAspects: ['medium'],
      sources: deps.map((d) => ({
        memoryId: d.memoryId, revision: d.currentRevision,
        role: d.memoryId === mems[2] ? 'context' : 'support', aspects: ['medium'],
        claim: { ...claim, objectKey: d.memoryId === mems[2] ? 'acrylic' : 'watercolor' },
      })),
      evidenceRefs: refs2,
    };
    delete reverifyArgs.tool;
    const rev = await obs.execute(reverifyArgs, exec());
    assert.equal(rev.ok, true, JSON.stringify(rev));
    assert.equal(rev.data.result.identityId, identityId, '省略 entityId 同一 identity 更新');
    assert.equal(rev.data.result.revision, 2);
    assert.equal(h.core.db.get(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
      identityId).n, 0);
  } finally { await h.stop(); }
});
