/**
 * HF16-01 统一明确控制真实对象授权（施工单 §3.1 R1–R5）：
 * 真 buildTools + 真 Core HTTP/SQLite，owner 仅建夹具，零模型。
 * - R1 detail 正常/超时/缺字段/错 scope/缺 proof/错 instance：
 *   上海 user_confirmed rev1/pinned0 全部零写；
 * - R2 拟写新值不证明目标、提及子句不连带、否定/任务动作不符拒绝；
 * - R3 起床时间自然接续、metadata-only、create、forget/release、
 *   自然 manage 无短语正例；
 * - R4 authority/revision 竞态、缺证明 upgrade_required、伪造
 *   快照、旧路由绕过、错 token、owner 对照；
 * - R5 准确重放回执不新增 revision、拒绝不消耗 operationId。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { CoreClient } from '../lib/core-client.js';
import { decideWrite } from '../lib/authz.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);
const helpers = req(join(APP, 'dist/tests/helpers.js'));
const { ingestBatch } = req(join(APP, 'dist/src/core/ingest.js'));
const { parseBatch } = req(join(APP, 'dist/src/contracts/events.js'));
const { createHttpServer } = req(join(APP, 'dist/src/transport/http.js'));
const { Logger } = req(join(APP, 'dist/src/runtime/logger.js'));
const runtimeCfg = req(join(APP, 'dist/src/runtime/config.js'));
const { parseMemoryUpdateRequest, parseTargetAuthorization } =
  req(join(APP, 'dist/src/contracts/memory.js'));
const { applyMemoryUpdate } = req(join(APP, 'dist/src/core/memory.js'));
const { randomUUID } = req('node:crypto');

const SRC = 'hf16-01-src';
const CONV = 'conv-1';
const PHRASES = ['记住', '更正', '请忘记', '请解除', '请删除'];
let execSeq = 0;
const exec = () => ({ callId: `hf16-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness() {
  const root = helpers.tempRoot('umcm-hf16-01-');
  const cfg = runtimeCfg.resolveConfig({ dataRoot: root, port: 8799 });
  const paths = runtimeCfg.pathsOf(cfg);
  runtimeCfg.ensureDirs(paths);
  const secrets = runtimeCfg.loadOrCreateSecrets(paths);
  const core = helpers.openCore(root);
  core.store.registerSource({
    sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {},
  });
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
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    sourceBindings: { adapterSourceId: SRC },
    onStop: () => server.close(),
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, token = secrets.adapterToken) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  let seq = 0;
  const mapping = {};
  const ingest = (text, eventKey) => {
    seq += 1;
    const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, CONV, [
      helpers.envelope(SRC, CONV, { eventKey, text, occurredAtMs: 1000 * seq }),
    ])));
    mapping[eventKey] = r.committed[0].eventId;
    return r.committed[0].eventId;
  };
  const turn = { current: null };
  const setHuman = (text, eventKey = `k${++seq}`) => {
    turn.current = { turn: seq, seq, eventKey, text, live: true, ended: false };
    return turn.current;
  };
  const state = {
    sourceId: SRC, registered: true, stateUnavailable: false, identityReady: true,
    coreIdentity: { dbId: core.store.dbId(), restoreEpoch: core.store.restoreEpoch() },
    conversations: () => [[CONV, {}]],
    summary: () => ({}),
    latestHumanEventId: () => null,
    eventIdFor: (conv, eventKey) => mapping[eventKey] ?? null,
    syncStateValid: () => true,
  };
  const collector = {
    sessions: new Map([[CONV, { id: CONV, disposed: false }]]),
    flush: async () => {}, recheckIdentity: async () => {},
    currentTurnKey: () => turn.current?.eventKey ?? 't0',
    turnHuman: () => turn.current, status: () => ({}),
    ensureTurnEvidenceAcked: async (conv, eventKey) => (mapping[eventKey] !== undefined
      ? {
        acked: true, eventId: mapping[eventKey], eventKey,
        dbId: state.coreIdentity.dbId, restoreEpoch: state.coreIdentity.restoreEpoch,
      }
      : { acked: false, reason: 'timeout' }),
  };
  const config = resolveConfig({
    coreUrl: base, writePolicy: 'human_turn', writeAuthorizationPhrases: PHRASES,
    collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: false,
  }, {});
  const logger = { info() {}, warn() {}, error() {} };
  const inner = new CoreClient({
    coreUrl: base, token: secrets.adapterToken, logger,
    uploadTimeoutMs: 2000, toolTimeoutMs: 5000,
  });
  const calls = [];
  let detailMode = 'normal';
  let writeHook = null;
  const client = {
    connection: inner.connection,
    call: async (method, path, opts = {}) => {
      calls.push({ method, path, body: opts.body });
      if (path === '/v1/memory/detail' && detailMode === 'timeout') {
        throw Object.assign(new Error('simulated detail timeout'), { code: 'TIMEOUT' });
      }
      if (path === '/v1/memory/governance-write/v1' && writeHook !== null) {
        const hook = writeHook;
        writeHook = null;
        await hook();
      }
      const result = await inner.call(method, path, opts);
      if (path === '/v1/memory/detail' && detailMode !== 'normal'
        && result !== null && typeof result === 'object' && 'data' in result) {
        const data = { ...result.data };
        const meta = { ...result.meta };
        if (detailMode === 'missing_authority') delete data.authority;
        else if (detailMode === 'null_authority') data.authority = null;
        else if (detailMode === 'missing_id') { delete data.memoryId; delete data.id; }
        else if (detailMode === 'missing_scope') { delete data.scope; delete data.scopeId; }
        else if (detailMode === 'missing_revision') delete data.revision;
        else if (detailMode === 'missing_epoch') delete data.restoreEpoch;
        else if (detailMode === 'wrong_scope') { data.scope = 'project'; data.scopeId = 'p-other'; }
        else if (detailMode === 'missing_proof') meta.scopedGovernance = null;
        else if (detailMode === 'wrong_instance') meta.instanceId = 'other-instance';
        return { data, meta };
      }
      return result;
    },
  };
  const tools = buildTools({
    config, client, collector, state, logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  const ownerCreate = async (subjectKey, text, keywords = []) => {
    const r = await post('/v1/memory/update', {
      operationId: `seed-${subjectKey}-${randomUUID()}`, sourceId: SRC, action: 'create',
      scope: 'global', scopeId: '*', subjectKey, kind: 'fact', text, keywords,
      userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.memoryId;
  };
  return {
    core, base, secrets, post, ingest, setHuman, calls, mapping,
    tool: (n) => tools.find((t) => t.name === n),
    ownerCreate,
    setDetailMode: (m) => { detailMode = m; },
    setWriteHook: (fn) => { writeHook = fn; },
    row: (id) => core.db.get(
      'SELECT revision,pinned,authority,text,subject_key FROM memories WHERE id=?', id),
    revisions: (id) => core.db.all(
      'SELECT revision,text FROM memory_revisions WHERE memory_id=? ORDER BY revision', id),
    mutations: () => core.db.get('SELECT COUNT(*) n FROM mutations').n,
    writeCalls: () => calls.filter((c) => c.path === '/v1/memory/update'
      || c.path === '/v1/memory/governance-write/v1').length,
    stop: async () => {
      await new Promise((r) => server.close(() => r()));
      core.close();
      helpers.removeRoot(root);
    },
  };
}

test('HF16-01 R1 detail 失败/缺字段/错 scope/缺 proof 全部零写', async () => {
  const h = await harness();
  try {
    const id = await h.ownerCreate('city', '用户住在上海', ['上海']);
    assert.deepEqual({ ...h.row(id) }, {
      revision: 1, pinned: 0, authority: 'user_confirmed',
      text: '用户住在上海', subject_key: 'city',
    });
    h.setHuman('请记住我六点起床。');
    const modes = [
      'normal', 'timeout', 'missing_authority', 'null_authority', 'missing_id',
      'missing_scope', 'missing_revision', 'missing_epoch', 'wrong_scope',
      'missing_proof', 'wrong_instance',
    ];
    for (const mode of modes) {
      h.setDetailMode(mode);
      const writesBefore = h.writeCalls();
      const mutationsBefore = h.mutations();
      const r = await h.tool('memory_update').execute(
        { action: 'revise', scope: 'global', scopeId: '*', targetId: id, expectedRevision: 1, pinned: true },
        exec());
      assert.equal(r.ok, false, `${mode}: ${JSON.stringify(r)}`);
      assert.equal(r.data.committed, false, mode);
      assert.equal(h.writeCalls(), writesBefore, `${mode} 不得发写`);
      assert.equal(h.mutations(), mutationsBefore, `${mode} 不得消耗 operationId`);
      assert.equal(h.row(id).revision, 1, mode);
      assert.equal(h.row(id).pinned, 0, mode);
      if (mode === 'normal') assert.equal(r.data.reason, 'action_not_authorized'); // HF17：记住不授权受保护 revise
      if (mode === 'timeout') {
        assert.equal(r.status, 'target_verification_unavailable');
        assert.equal(r.data.reason, 'detail_unavailable');
      }
      if (mode === 'wrong_scope') assert.equal(r.data.reason, 'target_scope_mismatch');
    }
    h.setDetailMode('normal');
  } finally { await h.stop(); }
});

test('HF16-01 R2 新值不证明目标、提及不连带、否定与任务动作不符拒绝', async () => {
  const h = await harness();
  try {
    const city = await h.ownerCreate('city', '用户住在上海', ['上海']);
    const wake = await h.ownerCreate('起床时间', '用户六点起床', ['起床时间']);
    // 内容型与 metadata 型错误目标：拟写新值与真人原话重叠也不授权
    h.setHuman('请更正我每天六点起床。');
    for (const args of [
      { pinned: true },
      { text: '每天六点起床' },
    ]) {
      const writesBefore = h.writeCalls();
      const r = await h.tool('memory_update').execute(
        { action: 'revise', scope: 'global', scopeId: '*', targetId: city, expectedRevision: 1, ...args },
        exec());
      assert.equal(r.ok, false, JSON.stringify(r));
      assert.equal(r.data.reason, 'target_not_bound');
      assert.equal(h.writeCalls(), writesBefore);
      assert.equal(h.row(city).revision, 1);
    }
    // 模型透传 targetAuthorization 明确拒绝
    const forged = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: city,
      expectedRevision: 1, pinned: true,
      targetAuthorization: { version: 1, action: 'revise' },
    }, exec());
    assert.equal(forged.ok, false);
    assert.equal(forged.status, 'invalid_input');
    assert.equal(h.row(city).revision, 1);
    // 提及子句不连带授权 forget 上海；同句 forget 起床可绑定
    h.setHuman('请忘记起床时间，顺便告诉我上海那条是什么。');
    const mention = await h.tool('memory_update').execute(
      { action: 'forget', scope: 'global', scopeId: '*', targetId: city, expectedRevision: 1 },
      exec());
    assert.equal(mention.ok, false, JSON.stringify(mention));
    assert.equal(h.row(city).revision, 1);
    assert.ok(h.row(wake) !== undefined);
    // 否定/条件/引用不授权（decideWrite 纯函数矩阵）
    const cfg = { writePolicy: 'human_turn', writeAuthorizationPhrases: PHRASES };
    const human = (text) => ({ text, live: true, ended: false });
    const target = { id: city, protected: true, identityDescriptors: ['city'], referenceDescriptors: ['用户住在上海', '上海'] };
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('不要更正住在上海那条。'), action: 'revise', target,
    }).authorized, false);
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('如果我同意的话，请更正住在上海那条。'), action: 'revise', target,
    }).authorized, false);
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('他说“请更正住在上海那条”。'), action: 'revise', target,
    }).authorized, false);
    assert.equal(decideWrite({
      config: cfg, turnHuman: { ...human('请更正住在上海那条。'), ended: true },
      action: 'revise', target,
    }).authorized, false);
    // 对抗变体：异地同前缀不误绑、合法多动作、否定子句、无主题接续
    const wakeTarget = { id: wake, protected: true, identityDescriptors: ['起床时间'], referenceDescriptors: ['用户六点起床', '起床时间'] };
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('请更正住在北京那条。'), action: 'revise', target,
    }).authorized, false);
    // HF17 改写：2 字关键词「上海」+那条不足证唯一对象（旧断言
    // true 为关键词误绑缺陷口径）；旧正文指代+置顶意图才授权。
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('请记住我六点起床，顺便更正上海那条置顶。'),
      action: 'revise', target: { ...target, fieldChanges: [{ field: 'pinned', value: true }] },
    }).authorized, false);
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('请记住我六点起床，顺便更正住在上海那条，置顶。'),
      action: 'revise', target: { ...target, fieldChanges: [{ field: 'pinned', value: true }] },
    }).authorized, true);
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('请忘记六点起床，不要忘记上海那条。'),
      action: 'forget', target,
    }).authorized, false);
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('请忘记六点起床，不要忘记上海那条。'),
      action: 'forget', target: wakeTarget,
    }).authorized, true);
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('改成七点。'), action: 'revise', target: wakeTarget,
    }).authorized, false);
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('请更正这条改成七点。'), action: 'revise', target: wakeTarget,
    }).authorized, false);
    // 任务动作不符：说完成不能授权取消
    const taskTarget = { id: 't1', identityDescriptors: ['发布清单'], desiredState: 'cancelled' };
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('请记住把发布清单标记完成。'),
      action: 'task_update', target: taskTarget,
    }).authorized, false);
    assert.equal(decideWrite({
      config: cfg, turnHuman: human('请记住把发布清单标记完成。'),
      action: 'task_update', target: { ...taskTarget, desiredState: 'done' },
    }).authorized, true);
    // 合法多动作子句各自绑定：forget 起床成功，上海不受影响
    h.setHuman('请忘记六点起床这条，上海那条先别动。');
    const forgotten = await h.tool('memory_update').execute(
      { action: 'forget', scope: 'global', scopeId: '*', targetId: wake, expectedRevision: 1 },
      exec());
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    assert.equal(h.row(wake), undefined);
    assert.equal(h.row(city).revision, 1);
  } finally { await h.stop(); }
});

test('HF16-01 R3 自然接续/metadata/create/forget/release/manage 正例', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('起床时间', '用户六点起床', ['起床时间']);
    const city = await h.ownerCreate('city', '用户住在上海', ['上海']);
    // 起床时间六点→七点：明确主题+显式旧→新+真人证据，旧版本保留
    // （HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言：原裸值句先断言拒绝）。
    const bareText = '把我的起床时间更正为七点。';
    h.ingest(bareText, 'k-wake-bare');
    h.setHuman(bareText, 'k-wake-bare');
    const bare = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 1, text: '用户七点起床',
    }, exec());
    assert.equal(bare.ok, false, JSON.stringify(bare));
    assert.equal(bare.data.reason, 'value_not_authorized');
    assert.equal(h.row(wake).revision, 1);
    const wakeText = '把我的起床时间从六点更正为七点。';
    const wakeEvent = h.ingest(wakeText, 'k-wake-7');
    h.setHuman(wakeText, 'k-wake-7');
    const revised = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 1, text: '用户七点起床',
    }, exec());
    assert.equal(revised.ok, true, JSON.stringify(revised));
    assert.equal(revised.data.receipt.revision, 2);
    assert.equal(h.row(wake).text, '用户七点起床');
    assert.deepEqual(h.revisions(wake).map((r) => [r.revision, r.text]),
      [[1, '用户六点起床'], [2, '用户七点起床']]);
    assert.deepEqual(
      h.core.db.all(
        'SELECT event_id,role FROM memory_sources WHERE memory_id=? AND revision=2', wake)
        .map((r) => ({ event_id: r.event_id, role: r.role })),
      [{ event_id: wakeEvent, role: 'direct' }]);
    // metadata-only 合法修改不要求新事实 evidence
    h.setHuman('请更正住在上海那条，置顶。');
    const pinned = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: city,
      expectedRevision: 1, pinned: true,
    }, exec());
    assert.equal(pinned.ok, true, JSON.stringify(pinned));
    assert.equal(h.row(city).pinned, 1);
    const envelope = h.calls.filter((c) => c.path === '/v1/memory/governance-write/v1').at(-1);
    assert.equal(envelope.body.request.evidenceRefs, undefined);
    assert.equal(envelope.body.targetAuthorization.observedAuthority, 'user_confirmed');
    assert.equal(envelope.body.targetAuthorization.targetId, city);
    // 明确 create 正例
    const teaText = '请记住我喜欢喝茶。';
    h.ingest(teaText, 'k-tea');
    h.setHuman(teaText, 'k-tea');
    const created = await h.tool('memory_update').execute({
      action: 'create', scope: 'global', scopeId: '*', subjectKey: 'drink',
      kind: 'preference', text: '用户喜欢喝茶',
    }, exec());
    assert.equal(created.ok, true, JSON.stringify(created));
    // 自然 manage create/correct 不需要「记住」短语
    const hikeText = '我这个周末去爬山了。';
    const hikeEvent = h.ingest(hikeText, 'k-hike');
    h.setHuman(hikeText, 'k-hike');
    const manageCreate = await h.tool('memory_manage').execute({
      batchId: `hf16-manage-${randomUUID()}`,
      operations: [{
        opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
        subjectKey: 'weekend_activity', text: '用户周末去爬山', reason: '自然记录',
        evidenceRefs: [{ eventId: hikeEvent, quote: hikeText, role: 'direct' }],
        claim: {
          entityKey: 'user', aspectKey: 'weekend_activity', objectKey: 'hiking',
          qualifierKey: null, stance: 'affirm', temporal: 'current',
        },
      }],
    }, exec());
    assert.equal(manageCreate.ok, true, JSON.stringify(manageCreate));
    const manageResult = manageCreate.data.result.results[0];
    assert.equal(manageResult.outcome, 'applied', JSON.stringify(manageResult));
    const bikeText = '更正一下，我这个周末去的是骑行。';
    const bikeEvent = h.ingest(bikeText, 'k-bike');
    h.setHuman(bikeText, 'k-bike');
    const manageCorrect = await h.tool('memory_manage').execute({
      batchId: `hf16-manage-${randomUUID()}`,
      operations: [{
        opId: 'o1', action: 'correct', targetId: manageResult.memoryId,
        expectedRevision: 1, scope: 'global', scopeId: '*',
        text: '用户周末去骑行', reason: '自然更正',
        evidenceRefs: [{ eventId: bikeEvent, quote: bikeText, role: 'correction' }],
        claim: {
          entityKey: 'user', aspectKey: 'weekend_activity', objectKey: 'cycling',
          qualifierKey: null, stance: 'affirm', temporal: 'current',
          relation: 'correction', relatedMemoryId: manageResult.memoryId, relatedRevision: 1,
        },
      }],
    }, exec());
    assert.equal(manageCorrect.ok, true, JSON.stringify(manageCorrect));
    assert.equal(manageCorrect.data.result.results[0].outcome, 'applied',
      JSON.stringify(manageCorrect.data.result.results[0]));
    // 合法 forget + release
    const temp = await h.ownerCreate('temp_note', '用户临时记号甲', ['临时记号']);
    // HF19 安全契约改变：关键词「临时记号」只作发现、不授权
    // forget；改完整精确 subject 正例（不删正例）。
    h.setHuman('请忘记 temp_note 这条。');
    const forgotten = await h.tool('memory_update').execute({
      action: 'forget', scope: 'global', scopeId: '*', targetId: temp, expectedRevision: 1,
    }, exec());
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    const controlId = forgotten.data.receipt.controlId;
    assert.equal(typeof controlId, 'string');
    h.setHuman(`请解除控制 ${controlId}。`);
    const released = await h.tool('memory_update').execute({
      action: 'release', scope: 'global', scopeId: '*', controlId,
    }, exec());
    assert.equal(released.ok, true, JSON.stringify(released));
    assert.equal(
      h.core.db.get('SELECT state FROM memory_controls WHERE id=?', controlId).state,
      'released');
  } finally { await h.stop(); }
});

test('HF16-01 R4 竞态提升/版本变化/缺证明/伪造/旧路由/owner 对照', async () => {
  const h = await harness();
  try {
    const city = await h.ownerCreate('city', '用户住在上海', ['上海']);
    // 老 Adapter 高风险缺证明：旧路由与新入口均 upgrade_required
    for (const [path, body] of [
      ['/v1/memory/update', {
        operationId: `legacy-${randomUUID()}`, sourceId: SRC, action: 'revise',
        scope: 'global', scopeId: '*', targetId: city, expectedRevision: 1,
        pinned: true, userAuthorized: true,
      }],
    ]) {
      const r = await h.post(path, body);
      assert.equal(r.status, 501, JSON.stringify(r.json));
      assert.match(r.json.error.message, /upgrade_required/);
      assert.equal(h.row(city).revision, 1);
      assert.equal(h.row(city).pinned, 0);
    }
    // 伪造快照（observedAuthority 与真实不一致）事务内拒绝
    const epoch = h.core.store.restoreEpoch();
    const forged = await h.post('/v1/memory/update', {
      operationId: `forged-${randomUUID()}`, sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: city, expectedRevision: 1,
      pinned: true, userAuthorized: true,
      targetAuthorization: {
        version: 1, action: 'revise', targetId: city, expectedRevision: 1,
        scope: 'global', scopeId: '*', observedAuthority: 'inferred',
        subjectKey: 'city', restoreEpoch: epoch,
        authorizationKind: 'explicit_human_turn',
        humanEventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'k-x' },
      },
    });
    assert.equal(forged.status, 409, JSON.stringify(forged.json));
    assert.match(forged.json.error.message, /target_snapshot_conflict/);
    assert.equal(h.row(city).pinned, 0);
    // 错 token 拒绝
    const wrongToken = await h.post('/v1/memory/update', {
      operationId: `wt-${randomUUID()}`, sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: city, expectedRevision: 1,
      pinned: true, userAuthorized: true,
    }, 'wrong-token');
    assert.equal(wrongToken.status, 401);
    assert.equal(h.row(city).revision, 1);
    // authority 竞态：核验时 inferred、写前被提升 user_confirmed
    const ordinary = await h.ownerCreate('ordinary_note', '用户普通记号乙', ['普通记号']);
    h.core.db.run("UPDATE memories SET authority='inferred' WHERE id=?", ordinary);
    // HF19：关键词「普通记号」不绑定，改完整精确 subject。
    h.setHuman('请更正 ordinary_note 这条，置顶。');
    h.setWriteHook(async () => {
      h.core.db.run("UPDATE memories SET authority='user_confirmed' WHERE id=?", ordinary);
    });
    const raced = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: ordinary,
      expectedRevision: 1, pinned: true,
    }, exec());
    assert.equal(raced.ok, false, JSON.stringify(raced));
    assert.equal(h.row(ordinary).revision, 1);
    assert.equal(h.row(ordinary).pinned, 0);
    assert.equal(h.row(ordinary).authority, 'user_confirmed');
    // revision 竞态：核验后 owner 合法写推进 rev2，原快照拒绝
    h.setHuman('请更正住在上海那条，置顶。');
    h.setWriteHook(async () => {
      const r = await h.post('/v1/memory/update', {
        operationId: `owner-race-${randomUUID()}`, sourceId: SRC, action: 'revise',
        scope: 'global', scopeId: '*', targetId: city, expectedRevision: 1,
        autoRecall: false, userAuthorized: true,
      }, h.secrets.ownerToken);
      assert.equal(r.json.ok, true, JSON.stringify(r.json));
    });
    const stale = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: city,
      expectedRevision: 1, pinned: true,
    }, exec());
    assert.equal(stale.ok, false, JSON.stringify(stale));
    assert.equal(h.row(city).revision, 2);
    assert.equal(h.row(city).pinned, 0);
    // owner CLI 对照保留
    const owner = await h.post('/v1/memory/update', {
      operationId: `owner-${randomUUID()}`, sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: city, expectedRevision: 2,
      pinned: true, userAuthorized: false,
    }, h.secrets.ownerToken);
    assert.equal(owner.json.ok, true, JSON.stringify(owner.json));
    assert.equal(h.row(city).pinned, 1);
  } finally { await h.stop(); }
});

test('HF16-01 R5 准确重放不新增 revision、拒绝不记成功', async () => {
  const h = await harness();
  try {
    const city = await h.ownerCreate('city', '用户住在上海', ['上海']);
    h.setHuman('请更正住在上海那条，置顶。');
    const done = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: city,
      expectedRevision: 1, pinned: true,
    }, exec());
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(h.row(city).revision, 2);
    const envelope = h.calls.filter((c) => c.path === '/v1/memory/governance-write/v1').at(-1);
    const mutationsBefore = h.mutations();
    // 掉响应后原 envelope 准确重发：已有回执、replayed、不新增版本
    const replay = await h.post('/v1/memory/governance-write/v1', envelope.body);
    assert.equal(replay.json.ok, true, JSON.stringify(replay.json));
    assert.equal(replay.json.data.replayed, true);
    assert.equal(h.row(city).revision, 2);
    assert.equal(h.mutations(), mutationsBefore);
    // 同 opId 不同语义冲突
    const conflictBody = JSON.parse(JSON.stringify(envelope.body));
    conflictBody.request.pinned = false;
    const conflict = await h.post('/v1/memory/governance-write/v1', conflictBody);
    assert.equal(conflict.json.ok, false);
    assert.equal(h.row(city).revision, 2);
    assert.equal(h.row(city).pinned, 1);
  } finally { await h.stop(); }
});

test('HF16-01 合同严格解析与老 Adapter 普通 revise 兼容', async () => {
  // 严格解析：未知字段/枚举/动作组合/缺 observedAuthority
  const base = {
    version: 1, action: 'revise', targetId: 'm1', expectedRevision: 1,
    scope: 'global', scopeId: '*', observedAuthority: 'inferred',
    restoreEpoch: 'epoch-1', authorizationKind: 'explicit_human_turn',
  };
  assert.equal(parseTargetAuthorization(base).action, 'revise');
  assert.throws(() => parseTargetAuthorization({ ...base, extra: 1 }), /未知字段/);
  assert.throws(() => parseTargetAuthorization({ ...base, observedAuthority: 'ordinary' }), /取值非法/);
  assert.throws(() => parseTargetAuthorization({ ...base, observedAuthority: undefined }), /取值非法/);
  assert.throws(() => parseTargetAuthorization({
    ...base, action: 'release', controlId: 'c1',
  }), /不得携带 targetId/);
  assert.throws(() => parseMemoryUpdateRequest({
    operationId: 'o1', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey: 'x', kind: 'fact', text: 'x', userAuthorized: true,
    targetAuthorization: base,
  }), /不一致/);
  // 老 Adapter 普通非保护 revise 无证明保持；forget 无证明 upgrade_required
  const h = await harness();
  try {
    const ordinary = await h.ownerCreate('ordinary_note', '用户普通记号丙', ['普通记号']);
    h.core.db.run("UPDATE memories SET authority='inferred' WHERE id=?", ordinary);
    const legacy = applyMemoryUpdate(h.core.db, h.core.store, parseMemoryUpdateRequest({
      operationId: `legacy-ordinary-${randomUUID()}`, sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: ordinary, expectedRevision: 1,
      pinned: true, userAuthorized: true,
    }), { owner: false });
    assert.equal(legacy.revision, 2);
    assert.throws(() => applyMemoryUpdate(
      h.core.db, h.core.store, parseMemoryUpdateRequest({
        operationId: `legacy-forget-${randomUUID()}`, sourceId: SRC, action: 'forget',
        scope: 'global', scopeId: '*', targetId: ordinary, expectedRevision: 2,
        userAuthorized: true,
      }), { owner: false }), /upgrade_required/);
    assert.ok(h.row(ordinary) !== undefined);
  } finally { await h.stop(); }
});
