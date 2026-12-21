/**
 * HF8-01/HF8-02 Adapter 定向回归：Adapter→HTTP→Core→render 全链。
 * - T06：协作受保护拒绝 guidance 指向 memory_update revise；授权 revise
 *   带 claim+当轮杭州证据成功，DB sources/state/claim/link 精确断言。
 * - claim 合同：禁止模型声明 userAuthorized/sourceId/restoreEpoch；
 *   forget 带 claim 拒绝；null claim 合法。
 * - 当轮证据：ACK 迟到有界等待成功；超时/错 epoch/映射冒充结构化未提交。
 * - guidance：Core nextStep 七值单一映射，committed=false 不误译摄入等待；
 *   旧 Core 缺 nextStep 保守兼容。
 * - history_search 分支游标 tail/substring 多页续扫、错分支拒绝、审计不扩权。
 * - Observation 首次 submit applied/replayed=false（经真实 HTTP）。
 * 零模型；Core 为进程内真实 HTTP 服务（dist helpers），collector/state 为
 * 宿主侧夹具（映射按 eventKey 精确，模拟 ACK 时机）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { CoreClient } from '../lib/core-client.js';
import { manageResultGuidance } from '../lib/tool-contract.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);
const helpers = req(join(APP, 'dist/tests/helpers.js'));
const { ingestBatch } = req(join(APP, 'dist/src/core/ingest.js'));
const { parseBatch } = req(join(APP, 'dist/src/contracts/events.js'));
const { SCAN_LIMITS } = req(join(APP, 'dist/src/core/search.js'));
const { factClaimOf } = req(join(APP, 'dist/src/core/fact-relation.js'));
const { createHttpServer } = req(join(APP, 'dist/src/transport/http.js'));
const { Logger } = req(join(APP, 'dist/src/runtime/logger.js'));
const runtimeCfg = req(join(APP, 'dist/src/runtime/config.js'));
const { randomUUID } = req('node:crypto');

async function startServer(root) {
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
    collaborativePolicy: {
      enabled: true, scopes: ['global', 'project', 'conversation'],
      operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
    },
    observationPolicy: { enabled: true, recallEnabled: true, maintenanceBatchSize: 20 },
    onStop: () => server.close(),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    base: `http://127.0.0.1:${port}`, secrets, core,
    stop: async () => {
      await new Promise((resolve) => server.close(() => resolve()));
      core.close();
    },
  };
}

const SRC = 'hf8-adapter-src';
const CONV = 'c1';
let execSeq = 0;
const exec = () => ({ callId: `hf8-${++execSeq}`, agent: { session: { id: CONV } } });
const SHANGHAI_USER = '请记住：我住在上海，工作室也在上海。';
// HF19 安全契约改变：片段指代「我住在上海」+陈述锚点不再
// 授权受保护 revise；改完整精确 subject + 完整最终正文的
// 确定性等价正例（证据/claim 链断言不变）。
const HANGZHOU_USER = '请更正 seed-t06-01-m1 这条的正文为：林小岚住在杭州，工作室也迁到了杭州，以后都在杭州生活。';
// HF21-01：create 正文须由授权陈述证明，同主体只认我/用户转换
// （姓名不在授权陈述内不推断替换），故旧林小岚主体改用户主体。
const SHANGHAI_TEXT = '用户住在上海，工作室也在上海。';
const HANGZHOU_TEXT = '林小岚住在杭州，工作室也迁到了杭州，以后都在杭州生活。';
const residence = (objectKey, extra = {}) => ({
  entityKey: 'lin_xiaolan', aspectKey: 'residence_city', objectKey,
  qualifierKey: null, stance: 'affirm', temporal: 'current', ...extra,
});

async function harness({ waitMs = 1500 } = {}) {
  const root = helpers.tempRoot('umcm-hf8-adapter-');
  const s = await startServer(root);
  const core = s.core;
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const turn = { current: null }; // {turn, eventKey, text, ended}
  const ackDelay = { ms: 0, pending: null }; // pending: {eventKey, eventId}
  const mapping = {};
  const state = {
    sourceId: SRC,
    registered: true,
    coreIdentity: { dbId: core.store.dbId(), restoreEpoch: core.store.restoreEpoch() },
    data: { conversations: { [CONV]: { humanEventIds: mapping } } },
    summary: () => ({ sourceId: SRC, conversations: 1 }),
    latestHumanEventId: () => {
      const entries = Object.entries(mapping);
      if (entries.length === 0) return null;
      const [eventKey, eventId] = entries[entries.length - 1];
      return { eventKey, eventId };
    },
    syncStateValid: () => true,
  };
  const collector = {
    sessions: new Map([[CONV, { id: CONV, disposed: false }]]),
    status: () => ({ stats: {}, registered: true, sessionApi: {}, sessions: [], reclaimedSessions: [] }),
    flush: async () => {
      if (ackDelay.pending) {
        const { eventKey, eventId } = ackDelay.pending;
        if (ackDelay.ms > 0) await new Promise((r) => setTimeout(r, ackDelay.ms));
        mapping[eventKey] = eventId;
        ackDelay.pending = null;
      }
    },
    recheckIdentity: async () => {},
    currentTurnKey: () => turn.current?.turn ?? null,
    turnHuman: () => turn.current,
  };
  const config = resolveConfig({
    coreUrl: s.base,
    writePolicy: 'human_turn',
    writeAuthorizationPhrases: ['请记住', '请更正'],
    collaborativeEnabled: true,
    observationEnabled: true,
    memorySkillEnabled: true,
    toolRenderMaxChars: 20000,
    currentEvidenceWaitMs: waitMs,
  });
  const logger = { info() {}, warn() {}, error() {} };
  const client = new CoreClient({
    coreUrl: s.base, token: s.secrets.adapterToken, logger,
    uploadTimeoutMs: 2000, toolTimeoutMs: 5000,
  });
  const deps = {
    config, client, collector, state, logger, evidence: null,
    runtime: { capabilities: { recall: true }, versions: { dshGo: 'test' }, facts: { node: process.version }, observations: {} },
  };
  const tools = buildTools(deps);
  const tool = (name) => tools.find((t) => t.name === name);
  const ingest = (events) => {
    const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, CONV, events.map((e) =>
      helpers.envelope(SRC, CONV, e)))));
    return r.committed.map((c) => c.eventId);
  };
  const renderJson = (name, args, value) => {
    const rendered = tool(name).output.render(args, value);
    const text = rendered[0].text;
    return JSON.parse(text.slice(text.indexOf('\n') + 1));
  };
  const stop = async () => { await s.stop(); helpers.removeRoot(root); };
  return { s, core, root, turn, ackDelay, mapping, state, collector, tool, ingest, renderJson, stop };
}

function sourcesOf(core, id, revision) {
  return core.db.all(
    'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id', id, revision)
    .map((r) => ({ event_id: r.event_id, role: r.role }));
}

test('HF8-01 全链 T06：协作拒绝→guidance 指 revise→授权 revise 新证据/新 claim', async () => {
  const h = await harness();
  try {
    const [eShanghai, eHangzhou] = h.ingest([
      { eventKey: 'k-shanghai', text: SHANGHAI_USER, occurredAtMs: 1000 },
      { eventKey: 'k-hangzhou', text: HANGZHOU_USER, occurredAtMs: 2000 },
    ]);
    // 上海旧 active 经 Adapter create（当轮授权+证据+claim）。
    h.turn.current = { turn: 1, eventKey: 'k-shanghai', text: SHANGHAI_USER, ended: false, live: true };
    h.mapping['k-shanghai'] = eShanghai;
    const update = h.tool('memory_update');
    const created = await update.execute({
      action: 'create', scope: 'global', scopeId: '*', subjectKey: 'seed-t06-01-m1', kind: 'fact',
      text: SHANGHAI_TEXT, claim: residence('shanghai'),
    }, exec());
    assert.equal(created.ok, true, JSON.stringify(created));
    const id = created.data.receipt.memoryId;
    assert.deepEqual(sourcesOf(h.core, id, 1), [{ event_id: eShanghai, role: 'direct' }]);

    // 杭州授权消息已 ACK；先协作 supersede 受保护拒绝，guidance 指向 revise。
    h.turn.current = { turn: 2, eventKey: 'k-hangzhou', text: HANGZHOU_USER, ended: false, live: true };
    h.mapping['k-hangzhou'] = eHangzhou;
    const manage = h.tool('memory_manage');
    const manageArgs = {
      batchId: 'b-supersede',
      operations: [{
        opId: 'o1', action: 'supersede', targetId: id, expectedRevision: 1,
        scope: 'global', scopeId: '*', text: HANGZHOU_TEXT, reason: 'moved',
        evidenceRefs: [{ eventId: eHangzhou, quote: HANGZHOU_USER, role: 'direct' }],
        claim: residence('hangzhou', { relation: 'change', relatedMemoryId: id, relatedRevision: 1 }),
      }],
    };
    const rejected = await manage.execute(manageArgs, exec());
    assert.equal(rejected.ok, true, JSON.stringify(rejected));
    assert.equal(rejected.data.result.results[0].outcome, 'rejected');
    assert.equal(rejected.data.result.results[0].code, 'user_confirmed_protected');
    const guidance = rejected.data.guidance?.items?.[0];
    assert.ok(guidance, JSON.stringify(rejected.data));
    assert.equal(guidance.type, 'permission_denied');
    assert.equal(guidance.coreNextStep, 'user_decision');
    assert.equal(guidance.retryable, false);
    assert.match(guidance.nextStep, /memory_update revise/);
    const rendered = h.renderJson('memory_manage', manageArgs, rejected);
    assert.match(JSON.stringify(rendered), /memory_update revise/, 'render 保留接续指导');

    // 合法 memory_update revise 带 claim：同身份 rev2，新证据/新声明。
    const reviseArgs = {
      action: 'revise', scope: 'global', scopeId: '*', targetId: id, expectedRevision: 1,
      text: HANGZHOU_TEXT,
      claim: residence('hangzhou', { relation: 'change', relatedMemoryId: id, relatedRevision: 1 }),
    };
    const revised = await update.execute(reviseArgs, exec());
    assert.equal(revised.ok, true, JSON.stringify(revised));
    assert.equal(revised.data.receipt.revision, 2);
    assert.equal(revised.data.receipt.memoryId, id);
    assert.deepEqual(sourcesOf(h.core, id, 2), [{ event_id: eHangzhou, role: 'direct' }]);
    assert.deepEqual(sourcesOf(h.core, id, 1), [{ event_id: eShanghai, role: 'direct' }], '旧证据只留历史');
    const state2 = h.core.db.get(
      'SELECT evidence_event_id FROM memory_version_states WHERE memory_id=? AND revision=2', id);
    assert.equal(state2.evidence_event_id, eHangzhou);
    const link = h.core.db.get(
      `SELECT evidence_event_id FROM memory_version_links
        WHERE from_memory_id=? AND from_revision=1 AND to_memory_id=? AND to_revision=2`, id, id);
    assert.equal(link.evidence_event_id, eHangzhou);
    const claim2 = factClaimOf(h.core.db, id, 2);
    assert.equal(claim2.state, 'declared');
    assert.equal(claim2.claim.objectKey, 'hangzhou');
    assert.equal(h.core.db.get(
      "SELECT COUNT(*) n FROM memories WHERE scope='global' AND status='active'").n, 1);
    const renderedRevise = h.renderJson('memory_update', reviseArgs, revised);
    assert.match(JSON.stringify(renderedRevise), /"revision":2/);
  } finally { await h.stop(); }
});

test('HF8-01 claim 合同：禁止声明字段/forget 带 claim 拒绝，null claim 合法', async () => {
  const h = await harness();
  try {
    const [e1] = h.ingest([{ eventKey: 'k1', text: '请记住：我喜欢喝茶。', occurredAtMs: 1000 }]);
    h.turn.current = { turn: 1, eventKey: 'k1', text: '请记住：我喜欢喝茶。', ended: false, live: true };
    h.mapping.k1 = e1;
    const update = h.tool('memory_update');
    for (const forbidden of ['userAuthorized', 'sourceId', 'restoreEpoch', 'evidenceRefs', 'operationId']) {
      const out = await update.execute({
        action: 'create', scope: 'global', scopeId: '*', subjectKey: 'tea', kind: 'preference',
        text: '用户喜欢喝茶。', [forbidden]: forbidden === 'evidenceRefs' ? [] : true,
      }, exec());
      assert.equal(out.ok, false, forbidden);
      assert.equal(out.status, 'invalid_input', forbidden);
      assert.match(out.data.error.reason, new RegExp(forbidden));
    }
    const badClaim = await update.execute({
      action: 'create', scope: 'global', scopeId: '*', subjectKey: 'tea', kind: 'preference',
      text: '用户喜欢喝茶。', claim: { aspectKey: 'drink', objectKey: 'tea', stance: 'affirm', userAuthorized: true },
    }, exec());
    assert.equal(badClaim.ok, false);
    assert.match(badClaim.data.error.reason, /userAuthorized/);
    const forgetClaim = await update.execute({
      action: 'forget', scope: 'global', scopeId: '*', targetId: 'x', expectedRevision: 1,
      claim: residence('hangzhou'),
    }, exec());
    assert.equal(forgetClaim.ok, false);
    assert.match(forgetClaim.data.error.reason, /forget\/release/);
    // null claim 合法（诚实未声明）。
    const ok = await update.execute({
      action: 'create', scope: 'global', scopeId: '*', subjectKey: 'tea', kind: 'preference',
      text: '用户喜欢喝茶。', claim: null,
    }, exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(factClaimOf(h.core.db, ok.data.receipt.memoryId, 1).state, 'legacy_undeclared');
  } finally { await h.stop(); }
});

test('HF8-01 当轮证据：ACK 迟到有界等待成功；超时/错 epoch/映射冒充未提交', async () => {
  const h = await harness({ waitMs: 600 });
  try {
    const [e1, e2] = h.ingest([
      { eventKey: 'k1', text: '请记住：我喜欢喝茶。', occurredAtMs: 1000 },
      // HF19：完整 subject + 完整最终正文确定性等价正例。
      { eventKey: 'k2', text: '请更正 drink 这条的正文为：林小岚喜欢喝咖啡。', occurredAtMs: 2000 },
    ]);
    const update = h.tool('memory_update');
    // ACK 迟到 150ms：flush 完成映射后成功，证据精确指向 k1 事件。
    h.turn.current = { turn: 1, eventKey: 'k1', text: '请记住：我喜欢喝茶。', ended: false, live: true };
    h.ackDelay.ms = 150;
    h.ackDelay.pending = { eventKey: 'k1', eventId: e1 };
    const created = await update.execute({
      action: 'create', scope: 'global', scopeId: '*', subjectKey: 'drink', kind: 'preference',
      text: '用户喜欢喝茶。',
      claim: {
        entityKey: 'lin_xiaolan', aspectKey: 'drink_preference', objectKey: 'tea',
        qualifierKey: null, stance: 'affirm', temporal: 'current',
      },
    }, exec());
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.deepEqual(sourcesOf(h.core, created.data.receipt.memoryId, 1), [{ event_id: e1, role: 'direct' }]);

    // 超时：k2 映射永不到达（最近 ACK 是 k1，不得冒充）→ 结构化未提交。
    h.turn.current = { turn: 2, eventKey: 'k2', text: '请更正 drink 这条的正文为：林小岚喜欢喝咖啡。', ended: false, live: true };
    const timedOut = await update.execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: created.data.receipt.memoryId, expectedRevision: 1,
      text: '林小岚喜欢喝咖啡。',
    }, exec());
    assert.equal(timedOut.ok, false, JSON.stringify(timedOut));
    assert.equal(timedOut.data.error.type, 'evidence_pending');
    assert.equal(timedOut.data.committed, false);
    assert.equal(h.core.db.get('SELECT revision FROM memories WHERE id=?', created.data.receipt.memoryId).revision, 1);

    // 错 epoch：身份不一致拒绝，不写。
    h.mapping.k2 = e2;
    const goodEpoch = h.state.coreIdentity.restoreEpoch;
    h.state.coreIdentity = { dbId: h.state.coreIdentity.dbId, restoreEpoch: 'epoch-wrong' };
    const wrongEpoch = await update.execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: created.data.receipt.memoryId, expectedRevision: 1,
      text: '林小岚喜欢喝咖啡。',
    }, exec());
    assert.equal(wrongEpoch.ok, false, JSON.stringify(wrongEpoch));
    assert.equal(h.core.db.get('SELECT revision FROM memories WHERE id=?', created.data.receipt.memoryId).revision, 1);
    h.state.coreIdentity = { dbId: h.state.coreIdentity.dbId, restoreEpoch: goodEpoch };

    // 恢复后同一 revise 成功（correction 角色由 claim relation 决定）。
    const ok = await update.execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: created.data.receipt.memoryId, expectedRevision: 1,
      text: '林小岚喜欢喝咖啡。',
      claim: {
        entityKey: 'lin_xiaolan', aspectKey: 'drink_preference', objectKey: 'coffee',
        qualifierKey: null, stance: 'affirm', temporal: 'current', relation: 'correction',
        relatedMemoryId: created.data.receipt.memoryId, relatedRevision: 1,
      },
    }, exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.deepEqual(sourcesOf(h.core, created.data.receipt.memoryId, 2), [{ event_id: e2, role: 'correction' }]);
  } finally { await h.stop(); }
});

test('HF8-02 guidance：nextStep 七值单一映射，committed=false 不误译，旧 Core 保守', () => {
  const item = (over) => ({ opId: 'o1', action: 'create', ...over });
  const cases = [
    [{ outcome: 'review', code: 'same_subject_conflict', nextStep: 'correct_or_supersede_target', retryable: false },
      'version_conflict', false, false],
    [{ outcome: 'review', code: 'user_confirmed_protected', nextStep: 'user_decision', retryable: false },
      'permission_denied', false, true],
    [{ outcome: 'rejected', code: 'stale_revision', nextStep: 'reread', retryable: false },
      'version_conflict', false, false],
    [{ outcome: 'deferred', code: 'evidence_pending', nextStep: 'retry_after_ingest', retryable: true },
      'evidence_pending', true, false],
    [{ outcome: 'review', code: 'duplicate', nextStep: 'use_existing', retryable: false },
      'terminal', false, true],
    [{ outcome: 'noop', code: 'duplicate', nextStep: 'use_existing', retryable: false }, null],
    [{ outcome: 'rejected', code: 'forbidden', nextStep: 'terminal', retryable: false },
      'terminal', false, true],
    [{ outcome: 'applied', code: 'applied', nextStep: 'none', retryable: false }, null],
  ];
  for (const [over, type, retryable, terminal] of cases) {
    const g = manageResultGuidance({ committed: false, results: [item(over)] });
    if (type === null) {
      assert.equal(g, null, JSON.stringify(over));
    } else {
      assert.equal(g.items[0].type, type, JSON.stringify(over));
      assert.equal(g.items[0].coreNextStep, over.nextStep);
      assert.equal(g.items[0].retryable, retryable, JSON.stringify(over));
      assert.equal(g.items[0].terminal, terminal, JSON.stringify(over));
      if (over.nextStep !== 'retry_after_ingest') {
        assert.notEqual(g.items[0].type, 'evidence_pending', 'committed=false 不得统一译摄入等待');
      }
    }
  }
  // retry_after_ingest 但 Core 明确 retryable=false 时不升级重试。
  const noRetry = manageResultGuidance({
    committed: false,
    results: [item({ outcome: 'deferred', code: 'evidence_pending', nextStep: 'retry_after_ingest', retryable: false })],
  });
  assert.equal(noRetry.items[0].retryable, false);
  // 旧 Core 缺 nextStep：review→user_decision 终止，rejected protected→permission，
  // 仅 deferred outcome 才是摄入等待。
  const legacy = manageResultGuidance({
    committed: false,
    results: [
      item({ opId: 'a', outcome: 'review', reason: 'user_confirmed_protected' }),
      item({ opId: 'b', outcome: 'rejected', reason: 'user_confirmed_protected' }),
      item({ opId: 'c', outcome: 'deferred', reason: 'evidence_not_ingested' }),
    ],
  });
  assert.deepEqual(legacy.items.map((g) => [g.outcome, g.type, g.retryable]), [
    ['review', 'permission_denied', false],
    ['rejected', 'permission_denied', false],
    ['deferred', 'evidence_pending', true],
  ]);
});

test('HF8-02 history_search 分支游标多页续扫/错分支拒绝/审计不扩权', async () => {
  const h = await harness();
  try {
    const head = `HEADTOKEN ${'a'.repeat(70000)}`;
    h.ingest([1, 2, 3, 4, 5].map((i) => ({
      eventKey: `big${i}`, text: `${head}尾部关键词${i}`, occurredAtMs: 100 + i,
    })));
    h.ingest([1, 2, 3, 4, 5].map((i) => ({
      eventKey: `sub${i}`, text: `prefixword${i} common_suffix`, occurredAtMs: 1000 + i,
    })));
    const history = h.tool('history_search');
    const saved = { ...SCAN_LIMITS };
    Object.assign(SCAN_LIMITS, { page: 2, tail: 2, substring: 2 });
    try {
      // tail 分支：首查开开关，tailCursor 续页不漏不重。
      const tailKeys = new Set();
      let args = { query: '尾部关键词', limit: 10, scanUnindexedTail: true };
      for (let guard = 0; guard < 10; guard += 1) {
        const out = await history.execute(args, exec());
        assert.equal(out.ok, true, JSON.stringify(out).slice(0, 400));
        for (const it of out.data.result.unindexedTail.items) tailKeys.add(it.eventRef.eventKey);
        const cursor = out.data.result.unindexedTail.nextCursor;
        if (!cursor) break;
        args = { query: '尾部关键词', limit: 10, scanUnindexedTail: true, tailCursor: cursor };
      }
      assert.deepEqual([...tailKeys].sort(), ['big1', 'big2', 'big3', 'big4', 'big5']);

      // substring 分支同理。
      const subKeys = new Set();
      args = { query: 'common_suf', limit: 10, substringScan: true };
      for (let guard = 0; guard < 10; guard += 1) {
        const out = await history.execute(args, exec());
        assert.equal(out.ok, true, JSON.stringify(out).slice(0, 400));
        for (const it of out.data.result.substringScan.items) subKeys.add(it.eventRef.eventKey);
        const cursor = out.data.result.substringScan.nextCursor;
        if (!cursor) break;
        args = { query: 'common_suf', limit: 10, substringScan: true, substringCursor: cursor };
      }
      assert.deepEqual([...subKeys].sort(), ['sub1', 'sub2', 'sub3', 'sub4', 'sub5']);

      // 错分支：tail 游标放主 cursor、substring 游标放 tailCursor 结构化拒绝。
      const first = await history.execute({ query: '尾部关键词', limit: 10, scanUnindexedTail: true }, exec());
      const tailCursor = first.data.result.unindexedTail.nextCursor;
      assert.ok(tailCursor);
      const wrongMain = await history.execute({ query: '尾部关键词', limit: 10, cursor: tailCursor }, exec());
      assert.equal(wrongMain.ok, false, JSON.stringify(wrongMain).slice(0, 400));
      const wrongTail = await history.execute(
        { query: '尾部关键词', limit: 10, scanUnindexedTail: true, tailCursor: 'not-a-cursor' }, exec());
      assert.equal(wrongTail.ok, false);
      // 审计分支不扩权：audit/auditCursor 一律结构化拒绝，不透传。
      for (const auditArgs of [
        { query: 'common_suf', audit: true },
        { query: 'common_suf', auditCursor: tailCursor },
      ]) {
        const out = await history.execute(auditArgs, exec());
        assert.equal(out.ok, false, JSON.stringify(auditArgs));
        assert.equal(out.data.error.type, 'permission_denied');
      }
    } finally {
      Object.assign(SCAN_LIMITS, saved);
    }
  } finally { await h.stop(); }
});

test('HF8-02 Observation 首次 submit 经 HTTP applied/replayed=false，资格保留', async () => {
  const h = await harness();
  try {
    const [e1, e2] = h.ingest([
      { eventKey: 'k1', text: '我每周跑步三次', occurredAtMs: 1000 },
      { eventKey: 'k2', text: '我饮食偏清淡少油', occurredAtMs: 2000 },
    ]);
    const manage = h.tool('memory_manage');
    const mk = async (batchId, subjectKey, text, eventId, quote) => {
      const out = await manage.execute({
        batchId,
        operations: [{
          opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
          subjectKey, text, reason: 'seed', evidenceRefs: [{ eventId, quote, role: 'direct' }],
        }],
      }, exec());
      assert.equal(out.ok, true, JSON.stringify(out));
      assert.equal(out.data.result.results[0].outcome, 'applied', JSON.stringify(out));
      return out.data.result.results[0].memoryId;
    };
    const m1 = await mk('b-exercise', 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = await mk('b-diet', 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    const observation = h.tool('memory_observation');
    const args = {
      action: 'submit', scope: 'global', scopeId: '*',
      topicKey: 'health_habit', facetKey: 'exercise_diet', granularity: 'aspect',
      kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯', keywords: ['健康'],
      requiredAspects: ['exercise', 'diet'],
      sources: [
        { memoryId: m1, revision: 1, role: 'support', required: true, aspects: ['exercise'],
          claim: { objectKey: 'regular_exercise', qualifierKey: null, aspectKey: 'exercise', stance: 'affirm' } },
        { memoryId: m2, revision: 1, role: 'support', required: true, aspects: ['diet'],
          claim: { objectKey: 'light_diet', qualifierKey: null, aspectKey: 'diet', stance: 'affirm' } },
      ],
      evidenceRefs: [
        { eventId: e1, quote: '我每周跑步三次', role: 'direct' },
        { eventId: e2, quote: '我饮食偏清淡少油', role: 'direct' },
      ],
    };
    const first = await observation.execute(args, exec());
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.data.result.outcome, 'applied', JSON.stringify(first.data.result));
    assert.equal(first.data.result.replayed, false, '首次 submit 不得 replayed=true');
    assert.equal(first.data.result.eligible, true);
    assert.equal(first.data.result.historicalState, 'active');
    assert.ok(first.data.result.support, 'support 保留');
    const rendered = h.renderJson('memory_observation', args, first);
    assert.match(JSON.stringify(rendered), /applied/);
    // 精确重放仍 replayed=true。
    const replay = await observation.execute(args, exec());
    assert.equal(replay.data.result.outcome, 'replayed', JSON.stringify(replay.data.result));
    assert.equal(replay.data.result.replayed, true);
  } finally { await h.stop(); }
});
