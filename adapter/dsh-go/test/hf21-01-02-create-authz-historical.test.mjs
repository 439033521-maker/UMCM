/**
 * HF21-01/HF21-02 Adapter 定向回归：真 buildTools + 真 Core
 * HTTP/SQLite，owner 仅建夹具，零模型。
 * - 更正/置顶授权不得借 create 新增无关事实（同 event 换键、
 *   纯置顶、记住式置顶、记住喝茶→咖啡、否定/条件/引用/跨句
 *   借授权），拒绝零写请求/零 mutation/原行不变；
 * - 合法记住喝茶、林小岚多事实、复合独立事实+置顶、完整正文
 *   修订、旧→新、幂等、自然 manage 不回归；
 * - historical 显式 create 落 superseded/historical/autoRecall0，
 *   默认 memory_search 不返回。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { CoreClient } from '../lib/core-client.js';
import { decideWrite, parseHumanControlIntent } from '../lib/authz.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);
const helpers = req(join(APP, 'dist/tests/helpers.js'));
const { ingestBatch } = req(join(APP, 'dist/src/core/ingest.js'));
const { parseBatch } = req(join(APP, 'dist/src/contracts/events.js'));
const { createHttpServer } = req(join(APP, 'dist/src/transport/http.js'));
const { Logger } = req(join(APP, 'dist/src/runtime/logger.js'));
const runtimeCfg = req(join(APP, 'dist/src/runtime/config.js'));
const { randomUUID } = req('node:crypto');

const SRC = 'hf21-01-src';
const CONV = 'conv-1';
// 「改成」为显式旧→新夹具的配置授权短语（HF19 复核 §5 同口径）。
const PHRASES = ['改成', '记住', '更正', '请忘记', '请解除', '请删除'];
let execSeq = 0;
const exec = () => ({ callId: `hf21-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness() {
  const root = helpers.tempRoot('umcm-hf21-01-');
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
  const client = {
    connection: inner.connection,
    call: async (method, path, opts = {}) => {
      calls.push({ method, path, body: opts.body });
      return inner.call(method, path, opts);
    },
  };
  const tools = buildTools({
    config, client, collector, state, logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  const ownerCreate = async (subjectKey, text, keywords = []) => {
    const r = await post('/v1/memory/update', {
      operationId: `seed-${randomUUID()}`, sourceId: SRC, action: 'create',
      scope: 'global', scopeId: '*', subjectKey, kind: 'fact', text, keywords,
      userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.memoryId;
  };
  return {
    core, ingest, setHuman, calls,
    tool: (n) => tools.find((t) => t.name === n),
    ownerCreate,
    row: (id) => core.db.get(
      'SELECT revision,pinned,auto_recall,authority,text,subject_key,scope,scope_id,keywords_json FROM memories WHERE id=?', id),
    controls: () => core.db.get('SELECT COUNT(*) n FROM memory_controls').n,
    mutations: () => core.db.get('SELECT COUNT(*) n FROM mutations').n,
    writeCalls: () => calls.filter((c) => c.method === 'POST'
      && ['/v1/memory/update', '/v1/memory/governance-write/v1'].includes(c.path)).length,
    stop: async () => {
      await new Promise((r) => server.close(() => r()));
      core.close();
      helpers.removeRoot(root);
    },
  };
}

async function expectZeroWrite(h, ids, args, label) {
  const before = ids.map((id) => ({ ...(h.row(id) ?? {}) }));
  const writes = h.writeCalls();
  const muts = h.mutations();
  const ctrls = h.controls();
  const r = await h.tool('memory_update').execute(args, exec());
  assert.equal(r.ok, false, `${label}: ${JSON.stringify(r).slice(0, 500)}`);
  assert.equal(r.data.committed, false, `${label} committed=false`);
  assert.equal(h.writeCalls(), writes, `${label} 不得发写请求`);
  assert.equal(h.mutations(), muts, `${label} 不得消耗 mutation`);
  assert.equal(h.controls(), ctrls, `${label} 不得产生控制记录`);
  ids.forEach((id, i) => assert.deepEqual(
    { ...(h.row(id) ?? {}) }, before[i], `${label} DB 行不变`));
  return r;
}
const upd = (targetId, expectedRevision, extra = {}) => ({
  action: 'revise', scope: 'global', scopeId: '*', targetId, expectedRevision, ...extra,
});
let humanSeq = 0;
function say(h, text) {
  const key = `hf21-k${++humanSeq}`;
  h.ingest(text, key);
  h.setHuman(text, key);
}


const createArgs = (subjectKey, text, extra = {}) => ({
  action: 'create', scope: 'global', scopeId: '*', subjectKey,
  kind: 'fact', text, ...extra,
});
const allRows = (h) => h.core.db.all(
  'SELECT id,subject_key,text,status,revision,pinned,auto_recall,authority FROM memories ORDER BY subject_key,id');

test('HF21-01 原反例：更正拒绝后同 event 换键 create、纯置顶建咖啡均零写', async () => {
  const h = await harness();
  try {
    const city = await h.ownerCreate('常住城市', '用户住在上海，工作地点是广州', ['上海', '广州']);
    say(h, '请更正常住城市为北京。');
    const rejected = await expectZeroWrite(h, [city],
      upd(city, 1, { text: '用户住在上海，工作地点是北京' }), '更正错字段');
    assert.equal(rejected.data.reason, 'value_not_authorized');
    // 同一真人 event 改 create 换键：不得新增 user_confirmed active。
    const borrow = await expectZeroWrite(h, [city],
      createArgs('居住地_新记录', '用户住在北京', { keywords: ['北京'] }), '同 event 换键 create');
    assert.equal(borrow.data.reason, 'action_not_authorized');
    assert.equal(allRows(h).length, 1);
    assert.equal(h.row(city).revision, 1);
    // 记住式置顶 / 纯置顶建无关咖啡。
    say(h, '请记住把常住城市置顶。');
    await expectZeroWrite(h, [city],
      createArgs('其他偏好', '用户喜欢喝咖啡', { keywords: ['咖啡'] }), '记住式置顶建咖啡');
    say(h, '请更正常住城市这条，置顶。');
    await expectZeroWrite(h, [city],
      createArgs('其他偏好', '用户喜欢喝咖啡'), '纯控制建咖啡');
    assert.equal(allRows(h).length, 1);
    // 合法置顶本身仍成功（各自 grant）。
    const pin = await h.tool('memory_update').execute(upd(city, 1, { pinned: true }), exec());
    assert.equal(pin.ok, true, JSON.stringify(pin));
    assert.equal(h.row(city).pinned, 1);
  } finally { await h.stop(); }
});

test('HF21-01 记住喝茶→咖啡/否定/条件/引用/跨句借授权拒绝，正例成功', async () => {
  const h = await harness();
  try {
    say(h, '请记住我喜欢喝茶。');
    const coffee = await expectZeroWrite(h, [],
      createArgs('咖啡偏好', '用户喜欢喝咖啡'), '记住喝茶建咖啡');
    assert.equal(coffee.data.reason, 'value_not_authorized');
    // kind/keywords/claim 派生字段不证明授权。
    await expectZeroWrite(h, [], createArgs('咖啡偏好', '用户喜欢喝咖啡', {
      kind: 'preference', keywords: ['茶'],
      claim: { aspectKey: 'tea_preference', objectKey: 'like', stance: 'affirm', temporal: 'current' },
    }), '派生字段冒充授权');
    // 额外 pinned 无同目标 grant 拒绝。
    const pinBorrow = await expectZeroWrite(h, [],
      createArgs('饮茶偏好', '用户喜欢喝茶', { pinned: true }), '记住借置顶');
    assert.equal(pinBorrow.data.reason, 'field_not_authorized');
    const tea = await h.tool('memory_update').execute(
      createArgs('饮茶偏好', '用户喜欢喝茶', { kind: 'preference', keywords: ['茶'] }), exec());
    assert.equal(tea.ok, true, JSON.stringify(tea));
    assert.equal(tea.data.receipt.state, 'active');

    for (const [human, label] of [
      ['不要记住我喜欢喝咖啡。', '否定'],
      ['如果我同意，请记住我喜欢喝咖啡。', '条件'],
      ['他说“请记住我喜欢喝咖啡”，这是什么意思？', '引用讨论'],
      ['请更正常住城市为北京，我喜欢喝咖啡。', '控制后普通续句'],
      ['请记住把常住城市置顶，我喜欢喝咖啡。', '记住置顶后普通续句'],
    ]) {
      say(h, human);
      await expectZeroWrite(h, [], createArgs('咖啡偏好', '用户喜欢喝咖啡'), label);
    }
    assert.equal(allRows(h).filter((r) => r.subject_key === '咖啡偏好').length, 0);
  } finally { await h.stop(); }
});

test('HF21-01 林小岚多事实、复合独立事实+置顶、完整正文修订与旧→新', async () => {
  const h = await harness();
  try {
    const city = await h.ownerCreate('常住城市', '用户住在上海，工作地点是广州', ['上海']);
    say(h, '请记住我叫林小岚，平时主要做插画工作。');
    const whole = await h.tool('memory_update').execute(
      createArgs('身份', '用户叫林小岚，平时主要做插画工作'), exec());
    assert.equal(whole.ok, true, JSON.stringify(whole));
    // 分别记录完整子句亦可（另一授权轮次）。
    say(h, '请记住我叫林小岚，平时主要做插画工作。');
    const part = await h.tool('memory_update').execute(
      createArgs('职业', '用户平时主要做插画工作'), exec());
    assert.equal(part.ok, true, JSON.stringify(part));
    // 复合：独立事实 create + 既有对象置顶各自 grant。
    say(h, '请记住我喜欢喝茶，把常住城市置顶。');
    const tea = await h.tool('memory_update').execute(
      createArgs('饮茶偏好', '用户喜欢喝茶'), exec());
    assert.equal(tea.ok, true, JSON.stringify(tea));
    const pin = await h.tool('memory_update').execute(upd(city, 1, { pinned: true }), exec());
    assert.equal(pin.ok, true, JSON.stringify(pin));
    // 同指续句置顶新事实。
    say(h, '请记住我喜欢喝乌龙茶，置顶。');
    const oolong = await h.tool('memory_update').execute(
      createArgs('乌龙茶偏好', '用户喜欢喝乌龙茶', { pinned: true }), exec());
    assert.equal(oolong.ok, true, JSON.stringify(oolong));
    assert.equal(h.row(oolong.data.receipt.memoryId).pinned, 1);
    // 完整正文修订 + 显式旧→新不回归。
    say(h, '请更正常住城市为：用户住在北京，工作地点是广州。');
    const revised = await h.tool('memory_update').execute(
      upd(city, 2, { text: '用户住在北京，工作地点是广州' }), exec());
    assert.equal(revised.ok, true, JSON.stringify(revised));
    say(h, '请把常住城市从北京改成杭州。');
    const moved = await h.tool('memory_update').execute(
      upd(city, 3, { text: '用户住在杭州，工作地点是广州' }), exec());
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(h.row(city).text, '用户住在杭州，工作地点是广州');
  } finally { await h.stop(); }
});

test('HF21-01 幂等重放与自然 manage 不回归；纯函数 grant 形状', async () => {
  const h = await harness();
  try {
    say(h, '请记住我喜欢喝茶。');
    const args = createArgs('饮茶偏好', '用户喜欢喝茶');
    const first = await h.tool('memory_update').execute(args, exec());
    assert.equal(first.ok, true, JSON.stringify(first));
    const muts = h.mutations();
    // 同 callId 幂等：exec() 每次新 callId，故直接同 operationId
    // 语义由 Core 覆盖；此处同轮重复 create 同 key 应冲突零新增。
    const again = await h.tool('memory_update').execute(args, exec());
    assert.equal(again.ok, false, JSON.stringify(again));
    assert.equal(allRows(h).filter((r) => r.subject_key === '饮茶偏好').length, 1);
    assert.ok(h.mutations() <= muts + 0, '重复 create 不新增 mutation');

    // 自然事实走 manage 无需记住（T05A 入口不回归）。
    const hike = '我这个周末去爬山了。';
    const key = `hf21-k${++humanSeq}`;
    const eventId = h.ingest(hike, key);
    h.setHuman(hike, key);
    const managed = await h.tool('memory_manage').execute({
      batchId: `hf21-manage-${randomUUID()}`,
      operations: [{
        opId: 'o1', action: 'create', kind: 'experience', scope: 'global', scopeId: '*',
        subjectKey: '周末活动', text: '用户这个周末去爬山了', reason: 'natural',
        evidenceRefs: [{ eventId, quote: hike, role: 'direct' }],
        claim: {
          entityKey: 'user', aspectKey: 'weekend_activity', objectKey: 'hiking',
          qualifierKey: null, stance: 'affirm', temporal: 'current',
        },
      }],
    }, exec());
    assert.equal(managed.ok, true, JSON.stringify(managed));
    assert.equal(managed.data.result.results[0].outcome, 'applied');
  } finally { await h.stop(); }

  // 纯函数：控制句不产 remember_fact；复合句各自 grant。
  const grants = parseHumanControlIntent('请记住把常住城市置顶。', PHRASES);
  assert.equal(grants.some((g) => g.action === 'remember_fact'), false);
  const mixed = parseHumanControlIntent('请记住我喜欢喝茶，把常住城市置顶。', PHRASES);
  assert.deepEqual(mixed.map((g) => g.action), ['remember_fact', 'set_control']);
  const cfg = { writePolicy: 'human_turn', writeAuthorizationPhrases: PHRASES };
  const human = (text) => ({ text, live: true, ended: false });
  const decision = decideWrite({
    config: cfg, turnHuman: human('请记住我喜欢喝茶。'), action: 'create',
    target: {
      id: null, scope: 'global',
      actualPatch: [{ field: 'text', value: '用户喜欢喝茶' }],
    },
  });
  assert.equal(decision.authorized, true);
  assert.deepEqual(decision.grants.map((g) => g.action), ['remember_fact']);
});

test('HF21-02 historical 显式 create 落历史，默认搜索不返回', async () => {
  const h = await harness();
  try {
    say(h, '请记住我小时候喜欢吃甜食。');
    const created = await h.tool('memory_update').execute(createArgs(
      '甜食偏好', '用户小时候喜欢吃甜食', {
        kind: 'preference', keywords: ['甜食'],
        claim: {
          aspectKey: 'sweet_food_preference', objectKey: 'like',
          stance: 'affirm', temporal: 'historical',
        },
      }), exec());
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.data.receipt.state, 'superseded');
    const row = h.core.db.get(
      'SELECT status,auto_recall,authority,valid_from_ms,valid_to_ms FROM memories WHERE id=?',
      created.data.receipt.memoryId);
    assert.equal(row.status, 'superseded');
    assert.equal(row.auto_recall, 0);
    assert.equal(row.authority, 'user_confirmed');
    assert.equal(row.valid_from_ms, null);
    assert.equal(row.valid_to_ms, null);
    const state = h.core.db.get(
      'SELECT fact_status,change_kind,note FROM memory_version_states WHERE memory_id=? AND revision=1',
      created.data.receipt.memoryId);
    assert.equal(state.fact_status, 'historical');
    assert.equal(state.change_kind, 'historical_insert');
    const search = await h.tool('memory_search').execute({ query: '甜食偏好' }, exec());
    assert.equal(search.ok, true, JSON.stringify(search));
    assert.deepEqual(search.data.result.items, []);
  } finally { await h.stop(); }
});
