/**
 * HF19 确定性控制授权（施工单 §2/§3/§5 G1/G2/G3/G5/G6）：
 * 真 buildTools + 真 Core HTTP/SQLite，owner 仅建夹具，零模型。
 * 删后缀/片段/关键词准入与正文模糊成功；只认完整 ID、完整
 * 精确 subject+scope、完整旧正文三条凭据，值只认完整最终
 * 正文或确定性值槽 expectedText，noChange 先核 desired。
 * 负例断言 DB 正文/rev/mutation/写请求数不变，正例断言
 * 目标/值/receipt/envelope。故意错误模型参数为故障注入。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { CoreClient } from '../lib/core-client.js';
import {
  decideWrite, parseHumanControlIntent, proofKeyForGrant,
  slotMatchesTarget, textValueAuthorized,
} from '../lib/authz.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);
const helpers = req(join(APP, 'dist/tests/helpers.js'));
const { ingestBatch } = req(join(APP, 'dist/src/core/ingest.js'));
const { parseBatch } = req(join(APP, 'dist/src/contracts/events.js'));
const { createHttpServer } = req(join(APP, 'dist/src/transport/http.js'));
const { Logger } = req(join(APP, 'dist/src/runtime/logger.js'));
const runtimeCfg = req(join(APP, 'dist/src/runtime/config.js'));
const { randomUUID } = req('node:crypto');

const SRC = 'hf19-01-src';
const CONV = 'conv-1';
const PHRASES = ['记住', '更正', '请忘记', '请解除', '请删除'];
let execSeq = 0;
const exec = () => ({ callId: `hf19-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness(configOver = {}, harnessOver = {}) {
  const root = helpers.tempRoot('umcm-hf19-01-');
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
    projectBindAuthorizationPhrases: ['请把当前会话绑定到项目', '绑定'],
    collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: false,
    ...configOver,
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
      if (path === '/v1/memory/capabilities' && harnessOver.stripCaps === true
        && result !== null && typeof result === 'object' && 'data' in result) {
        // 模拟 HF18 Core：无 strict identity-resolve、无
        // bindingAssertionV2；弱 unique 不得授权。
        const data = JSON.parse(JSON.stringify(result.data));
        if (data.identityResolveV1) delete data.identityResolveV1.strict;
        if (data.governanceWriteV1) delete data.governanceWriteV1.bindingAssertionV2;
        return { data, meta: result.meta };
      }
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
  const ownerCreate = async (subjectKey, text, keywords = [], scope = 'global', scopeId = '*', extra = {}) => {
    const r = await post('/v1/memory/update', {
      operationId: `seed-${randomUUID()}`, sourceId: SRC, action: 'create',
      scope, scopeId, subjectKey, kind: 'fact', text, keywords,
      userAuthorized: true, ...extra,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.memoryId;
  };
  const ownerProject = async (name, aliases = []) => {
    const r = await post('/v1/projects', {
      operationId: `proj-${randomUUID()}`, sourceId: SRC, action: 'create', name, aliases,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.projectId;
  };
  const ownerBind = async (projectId, conv = CONV) => {
    ingest('项目会话开始。', `bind-${randomUUID()}`);
    const r = await post('/v1/projects', {
      operationId: `bind-${randomUUID()}`, sourceId: SRC, action: 'bind',
      projectId, conversation: { sourceId: SRC, conversationId: conv },
      userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
  };
  const ownerTask = async (title, goal = '目标甲') => {
    const r = await post('/v1/tasks', {
      operationId: `task-${randomUUID()}`, sourceId: SRC, action: 'create',
      patch: { title, goal, state: 'active' },
      evidenceRefs: [], userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.taskId ?? r.json.data.receipt?.taskId ?? r.json.data.task?.taskId ?? JSON.stringify(r.json);
  };
  return {
    core, base, secrets, post, ingest, setHuman, calls, mapping,
    tool: (n) => tools.find((t) => t.name === n),
    ownerCreate, ownerProject, ownerBind, ownerTask,
    setDetailMode: (m) => { detailMode = m; },
    setWriteHook: (fn) => { writeHook = fn; },
    row: (id) => core.db.get(
      'SELECT revision,pinned,auto_recall,authority,text,subject_key,scope,scope_id,keywords_json,valid_from_ms,valid_to_ms FROM memories WHERE id=?', id),
    taskRow: (id) => core.db.get('SELECT title,goal,state,revision,authority FROM tasks WHERE id=?', id),
    revisions: (id) => core.db.all(
      'SELECT revision,text FROM memory_revisions WHERE memory_id=? ORDER BY revision', id),
    mutations: () => core.db.get('SELECT COUNT(*) n FROM mutations').n,
    writeCalls: () => calls.filter((c) => c.method === 'POST'
      && ['/v1/memory/update', '/v1/memory/governance-write/v1',
        '/v1/tasks', '/v1/projects'].includes(c.path)).length,
    stop: async () => {
      await new Promise((r) => server.close(() => r()));
      core.close();
      helpers.removeRoot(root);
    },
  };
}



const controls = (h) => h.core.db.get('SELECT COUNT(*) n FROM memory_controls').n;
async function expectZeroWrite(h, ids, toolName, args, label) {
  const before = ids.map((id) => ({ ...(h.row(id) ?? {}) }));
  const writes = h.writeCalls();
  const muts = h.mutations();
  const ctrls = controls(h);
  const r = await h.tool(toolName).execute(args, exec());
  assert.equal(r.ok, false, `${label}: ${JSON.stringify(r).slice(0, 500)}`);
  assert.equal(h.writeCalls(), writes, `${label} 不得发写请求`);
  assert.equal(h.mutations(), muts, `${label} 不得消耗 mutation`);
  assert.equal(controls(h), ctrls, `${label} 不得产生控制记录`);
  ids.forEach((id, i) => assert.deepEqual(
    { ...(h.row(id) ?? {}) }, before[i], `${label} DB 行不变`));
  return r;
}
const upd = (targetId, expectedRevision, extra = {}) => ({
  action: 'revise', scope: 'global', scopeId: '*', targetId, expectedRevision, ...extra,
});
const forgetArgs = (targetId, expectedRevision = 1) => ({
  action: 'forget', scope: 'global', scopeId: '*', targetId, expectedRevision,
});
let humanSeq = 0;
function say(h, text) {
  const key = `hf19-k${++humanSeq}`;
  h.ingest(text, key);
  h.setHuman(text, key);
}
const envelopes = (h) => h.calls
  .filter((c) => c.path === '/v1/memory/governance-write/v1')
  .map((c) => c.body);

test('HF19 G1 值一致性：V1a/V1b 反义、错值、额外事实、主语/限定全拒，准确更正成功', async () => {
  const h = await harness();
  try {
    const city = await h.ownerCreate('常住城市', '用户住在上海', ['上海']);
    say(h, '请更正常住城市为北京。');
    const v1a = await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { text: '用户不住在北京' }), 'V1a 反义');
    assert.equal(v1a.data.reason, 'value_not_authorized');
    await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { text: '用户住在天津' }), 'G1 错值');
    await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { text: '用户住在北京，喜欢咖啡' }), 'G1 额外事实');
    await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { text: '用户的室友住在北京' }), 'G1 主语变更');
    await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { text: '用户住在北京附近' }), 'G1 限定增添');
    await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { text: '用户住在北京和天津' }), 'G1 多值');
    await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { text: '北京' }), 'G1 裸值冒充正文');
    // HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言。
    await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { text: '用户住在北京' }), 'HF20 裸值改对字段仍拒绝');
    say(h, '请把常住城市从上海更正为北京。');
    const okCity = await h.tool('memory_update').execute(
      upd(city, 1, { text: '用户住在北京' }), exec());
    assert.equal(okCity.ok, true, JSON.stringify(okCity));
    assert.equal(h.row(city).text, '用户住在北京');
    assert.equal(h.row(city).revision, 2);

    const wake = await h.ownerCreate('起床时间', '用户每天六点起床', ['起床']);
    say(h, '请更正起床时间为七点。');
    const v1b = await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 1, { text: '用户不在七点起床' }), 'V1b 反义');
    assert.equal(v1b.data.reason, 'value_not_authorized');
    await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 1, { text: '用户每天八点起床' }), 'G1 标量错值');
    await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 1, { text: '用户每天七点之前起床' }), 'G1 时间限定');
    await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 1, { text: '用户每天七点起床，住在北京' }), 'G1 混入事实');
    // HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言。
    await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 1, { text: '用户每天七点起床' }), 'HF20 裸标量改对字段仍拒绝');
    say(h, '请把起床时间从六点更正为七点。');
    const okWake = await h.tool('memory_update').execute(
      upd(wake, 1, { text: '用户每天七点起床' }), exec());
    assert.equal(okWake.ok, true, JSON.stringify(okWake));
    assert.equal(h.row(wake).text, '用户每天七点起床');

    // 完整最终正文（A）：严格等价才写，反义不因含值放行
    const addr = await h.ownerCreate('备用地址', '用户的备用地址在武汉', ['武汉']);
    say(h, '请把全局备用地址这条的正文更正为：用户的备用地址在长沙。');
    await expectZeroWrite(h, [addr], 'memory_update',
      upd(addr, 1, { text: '用户的备用地址不在长沙' }), 'G1 完整正文反义');
    const okAddr = await h.tool('memory_update').execute(
      upd(addr, 1, { text: '用户的备用地址在长沙' }), exec());
    assert.equal(okAddr.ok, true, JSON.stringify(okAddr));

    // 显式旧→新（B1）与 kind/claim 不附带派生
    const city2 = await h.ownerCreate('户籍城市', '用户户籍在上海', []);
    say(h, '请更正户籍城市从上海改为北京。');
    await expectZeroWrite(h, [city2], 'memory_update',
      upd(city2, 1, { text: '用户户籍在北京', kind: 'preference' }), 'G1 kind 派生');
    await expectZeroWrite(h, [city2], 'memory_update', upd(city2, 1, {
      text: '用户户籍在北京',
      claim: {
        entityKey: 'user', aspectKey: 'hukou_city', objectKey: 'beijing',
        qualifierKey: null, stance: 'affirm', temporal: 'current',
      },
    }), 'G1 claim 派生');
    const okCity2 = await h.tool('memory_update').execute(
      upd(city2, 1, { text: '用户户籍在北京' }), exec());
    assert.equal(okCity2.ok, true, JSON.stringify(okCity2));
    assert.equal(h.row(city2).text, '用户户籍在北京');
  } finally { await h.stop(); }
});

test('HF19 G2 目标身份：V2 室友、关键词、ID 片段不授权；完整正文/名称/ID 成功', async () => {
  const h = await harness();
  try {
    const roommate = await h.ownerCreate('室友作息', '用户的室友每天五点起床', ['室友', '作息']);
    say(h, '请忘记我每天五点起床这条。');
    const v2 = await expectZeroWrite(h, [roommate], 'memory_update',
      forgetArgs(roommate), 'V2 室友误删');
    assert.equal(v2.data.reason, 'target_not_bound');
    const own = await h.ownerCreate('用户作息', '用户每天四点起床', ['作息']);
    say(h, '请忘记我每天四点起床这条。');
    const okOwn = await h.tool('memory_update').execute(forgetArgs(own), exec());
    assert.equal(okOwn.ok, true, JSON.stringify(okOwn));
    assert.equal(h.row(own), undefined);
    assert.ok(h.row(roommate) !== undefined);

    // 谓语形完整记录唯一可置顶；同正文两条歧义；subject 精确可写
    const a = await h.ownerCreate('作息甲', '用户每天六点起床', []);
    say(h, '请更正每天六点起床这条，置顶。');
    const pinA = await h.tool('memory_update').execute(upd(a, 1, { pinned: true }), exec());
    assert.equal(pinA.ok, true, JSON.stringify(pinA));
    const b = await h.ownerCreate('作息乙', '用户每天六点起床', []);
    say(h, '请更正每天六点起床这条，取消置顶。');
    const amb = await expectZeroWrite(h, [a, b], 'memory_update',
      upd(a, 2, { pinned: false }), 'G2 同正文歧义');
    assert.equal(amb.data.reason, 'target_ambiguous');
    say(h, '请更正作息甲这条，取消置顶。');
    const unpinA = await h.tool('memory_update').execute(upd(a, 2, { pinned: false }), exec());
    assert.equal(unpinA.ok, true, JSON.stringify(unpinA));

    // 关键词相等只发现；ID 片段不绑定；完整 ID 成功
    const city = await h.ownerCreate('常住城市', '用户住在上海', ['上海']);
    say(h, '请更正上海这条，置顶。');
    const kw = await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { pinned: true }), 'G2 关键词');
    assert.equal(kw.data.reason, 'target_not_bound');
    say(h, `请忘记 ${city.slice(0, 8)} 这条。`);
    await expectZeroWrite(h, [city], 'memory_update', forgetArgs(city), 'G2 ID 片段');
    say(h, `请忘记 ${city} 这条。`);
    const okId = await h.tool('memory_update').execute(forgetArgs(city), exec());
    assert.equal(okId.ok, true, JSON.stringify(okId));

    // 前缀同名错目标（HF17 A 保留）
    const short = await h.ownerCreate('周会材料', '周会材料周四提交', ['周会']);
    const tmpl = await h.ownerCreate('周会材料模板', '周会材料模板使用蓝色标题', ['周会', '模板']);
    say(h, '请忘记周会材料模板这条。');
    await expectZeroWrite(h, [short, tmpl], 'memory_update',
      forgetArgs(short), 'G2 前缀错目标');
    const okTmpl = await h.tool('memory_update').execute(forgetArgs(tmpl), exec());
    assert.equal(okTmpl.ok, true, JSON.stringify(okTmpl));
  } finally { await h.stop(); }
});

test('HF19 G2 跨 scope 同名：无 hint 歧义、hint 单 scope 成功、hint 不串用', async () => {
  const h = await harness();
  try {
    const projectId = await h.ownerProject('HF19项目');
    await h.ownerBind(projectId);
    const g = await h.ownerCreate('晨会时间', '晨会时间是上午九点', ['晨会']);
    const p = await h.ownerCreate('晨会时间', '晨会时间是上午十点', ['晨会'],
      'project', projectId);
    say(h, '请更正晨会时间这条，置顶。');
    const amb = await expectZeroWrite(h, [g, p], 'memory_update',
      upd(g, 1, { pinned: true }), 'G2 跨 scope 无 hint');
    assert.equal(amb.data.reason, 'target_ambiguous');
    // hint=全局却申请项目目标：proof 不串
    say(h, '请更正全局的晨会时间这条，置顶。');
    await expectZeroWrite(h, [g, p], 'memory_update',
      { action: 'revise', scope: 'project', scopeId: projectId, targetId: p, expectedRevision: 1, pinned: true },
      'G2 scopeHint 串用');
    const pinG = await h.tool('memory_update').execute(upd(g, 1, { pinned: true }), exec());
    assert.equal(pinG.ok, true, JSON.stringify(pinG));
    // HF20 S2：scopeHint+exact_subject 仍依赖 strict any 集合，恒携 v2 断言
    assert.equal(envelopes(h).at(-1).targetAuthorization.version, 2,
      'HF20 scopeHint 不免除同集断言，v2');
    assert.equal(envelopes(h).at(-1).targetAuthorization.bindingCondition.mode,
      'exact_subject_unique');
    say(h, '请更正项目里的晨会时间这条，置顶。');
    const pinP = await h.tool('memory_update').execute(
      { action: 'revise', scope: 'project', scopeId: projectId, targetId: p, expectedRevision: 1, pinned: true },
      exec());
    assert.equal(pinP.ok, true, JSON.stringify(pinP));
    assert.equal(h.row(p).pinned, 1);
  } finally { await h.stop(); }
});

test('HF19 G3 noChange：V3 虚假成功拒绝、真达成、省略/额外申请', async () => {
  const h = await harness();
  try {
    const addr = await h.ownerCreate('备用地址', '用户的备用地址在武汉', ['武汉']);
    say(h, '请更正备用地址为长沙。');
    const v3 = await expectZeroWrite(h, [addr], 'memory_update',
      upd(addr, 1, { text: '用户的备用地址在武汉' }), 'V3 旧值保留');
    assert.equal(v3.data.reason, 'intent_not_satisfied');
    assert.equal(v3.data.committed, false);
    // 省略变化：只交已成立的 pinned=false，不交正文
    await expectZeroWrite(h, [addr], 'memory_update',
      upd(addr, 1, { pinned: false }), 'G3 省略正文变化');
    // HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言。
    await expectZeroWrite(h, [addr], 'memory_update',
      upd(addr, 1, { text: '用户的备用地址在长沙' }), 'HF20 裸值改对字段仍拒绝');
    say(h, '请更正备用地址为：用户的备用地址在长沙。');
    const ok = await h.tool('memory_update').execute(
      upd(addr, 1, { text: '用户的备用地址在长沙' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(addr).revision, 2);
    // 真达成重提：noChange，不新增 revision/mutation/写请求
    const writes = h.writeCalls();
    const muts = h.mutations();
    const again = await h.tool('memory_update').execute(
      upd(addr, 2, { text: '用户的备用地址在长沙' }), exec());
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.data.receipt.noChange, true);
    assert.equal(h.row(addr).revision, 2);
    assert.equal(h.writeCalls(), writes);
    assert.equal(h.mutations(), muts);
    // 额外未授权申请字段（同值 pinned）不冒充 noChange
    await expectZeroWrite(h, [addr], 'memory_update',
      upd(addr, 2, { text: '用户的备用地址在长沙', pinned: false }), 'G3 额外字段');
    await expectZeroWrite(h, [addr], 'memory_update',
      upd(addr, 2, { text: '用户的备用地址在长沙', autoRecall: false }), 'G3 额外变化');
  } finally { await h.stop(); }
});

test('HF19 G5 合法控制：置顶/取消/forget/复合/任务/项目/release/配置 deny', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('起床时间', '用户每天六点起床', ['起床']);
    const city = await h.ownerCreate('常住城市', '用户住在上海', ['上海']);
    say(h, '请更正起床时间为七点，给常住城市置顶。');
    await expectZeroWrite(h, [wake, city], 'memory_update',
      upd(wake, 1, { text: '用户每天七点起床', pinned: true }), 'G5 复合借字段');
    // HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言（复合句中裸标量部分同理）。
    await expectZeroWrite(h, [wake, city], 'memory_update',
      upd(wake, 1, { text: '用户每天七点起床' }), 'HF20 复合裸标量仍拒绝');
    say(h, '请把起床时间从六点更正为七点，给常住城市置顶。');
    const corr = await h.tool('memory_update').execute(
      upd(wake, 1, { text: '用户每天七点起床' }), exec());
    assert.equal(corr.ok, true, JSON.stringify(corr));
    const pinCity = await h.tool('memory_update').execute(
      upd(city, 1, { pinned: true }), exec());
    assert.equal(pinCity.ok, true, JSON.stringify(pinCity));
    say(h, '请记住把常住城市取消置顶。');
    const unpin = await h.tool('memory_update').execute(
      upd(city, 2, { pinned: false }), exec());
    assert.equal(unpin.ok, true, JSON.stringify(unpin));

    // 我的X possessive subject + 显式旧→新（HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言）
    say(h, '把我的起床时间更正为八点。');
    await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 2, { text: '用户每天八点起床' }), 'HF20 我的X裸标量仍拒绝');
    say(h, '把我的起床时间从七点更正为八点。');
    const corr2 = await h.tool('memory_update').execute(
      upd(wake, 2, { text: '用户每天八点起床' }), exec());
    assert.equal(corr2.ok, true, JSON.stringify(corr2));

    // release 只认完整 controlId
    const temp = await h.ownerCreate('临时记号', '用户临时记号甲', []);
    say(h, '请忘记临时记号这条。');
    const forgotten = await h.tool('memory_update').execute(forgetArgs(temp), exec());
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    const controlId = forgotten.data.receipt.controlId;
    say(h, '请解除临时记号。');
    const badRelease = await h.tool('memory_update').execute(
      { action: 'release', scope: 'global', scopeId: '*', controlId }, exec());
    assert.equal(badRelease.ok, false, JSON.stringify(badRelease));
    say(h, `请解除控制 ${controlId}。`);
    const released = await h.tool('memory_update').execute(
      { action: 'release', scope: 'global', scopeId: '*', controlId }, exec());
    assert.equal(released.ok, true, JSON.stringify(released));

    // task 完整标题唯一 / 同名歧义 / desired noChange 与未达成
    const taskId = await h.ownerTask('发布清单', '完成发布');
    say(h, '请记住把发布清单标记完成。');
    const done = await h.tool('task_update').execute(
      { taskId, expectedRevision: 1, state: 'done' }, exec());
    assert.equal(done.ok, true, JSON.stringify(done));
    const taskRev = h.taskRow(taskId).revision;
    const taskAgain = await h.tool('task_update').execute(
      { taskId, expectedRevision: taskRev, state: 'done' }, exec());
    assert.equal(taskAgain.ok, true, JSON.stringify(taskAgain));
    assert.equal(taskAgain.data.receipt.noChange, true);
    say(h, '请记住把发布清单标记取消。');
    const taskUnmet = await h.tool('task_update').execute(
      { taskId, expectedRevision: taskRev, state: 'done' }, exec());
    assert.equal(taskUnmet.ok, false, JSON.stringify(taskUnmet));
    assert.equal(taskUnmet.data.reason, 'intent_not_satisfied');
    assert.equal(h.taskRow(taskId).state, 'done');

    // project 完整名称唯一 / 同名歧义
    const p1 = await h.ownerProject('同名项目');
    await h.ownerProject('同名项目');
    say(h, '请绑定同名项目');
    const ambBind = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(ambBind.ok, false, JSON.stringify(ambBind));
    assert.equal(ambBind.data.reason, 'target_ambiguous');
    const p3 = await h.ownerProject('唯一项目');
    say(h, '请绑定唯一项目');
    const bind = await h.tool('project_bind').execute({ projectId: p3 }, exec());
    assert.equal(bind.ok, true, JSON.stringify(bind));
  } finally { await h.stop(); }
  for (const over of [{ writePolicy: 'deny' }, { writeAuthorizationPhrases: [] }]) {
    const h2 = await harness(over);
    try {
      const id = await h2.ownerCreate('睡觉时间', '用户每天十一点睡觉', []);
      say(h2, '请记住把睡觉时间置顶。');
      await expectZeroWrite(h2, [id], 'memory_update',
        upd(id, 1, { pinned: true }), 'G5 配置 deny');
    } finally { await h2.stop(); }
  }
});

test('HF19 G6 自然路径不误杀：manage 新事实/更正、remember create', async () => {
  const h = await harness();
  try {
    const hike = '我这个周末去爬山了。';
    const hikeEvent = h.ingest(hike, 'hf19-hike');
    h.setHuman(hike, 'hf19-hike');
    const managed = await h.tool('memory_manage').execute({
      batchId: `hf19-manage-${randomUUID()}`,
      operations: [{
        opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
        subjectKey: 'weekend_activity', text: '用户周末去爬山', reason: '自然记录',
        evidenceRefs: [{ eventId: hikeEvent, quote: hike, role: 'direct' }],
        claim: {
          entityKey: 'user', aspectKey: 'weekend_activity', objectKey: 'hiking',
          qualifierKey: null, stance: 'affirm', temporal: 'current',
        },
      }],
    }, exec());
    assert.equal(managed.ok, true, JSON.stringify(managed));
    assert.equal(managed.data.result.results[0].outcome, 'applied');
    const tea = '请记住我喜欢喝茶。';
    say(h, tea);
    const created = await h.tool('memory_update').execute({
      action: 'create', scope: 'global', scopeId: '*', subjectKey: 'drink_pref',
      kind: 'preference', text: '用户喜欢喝茶',
    }, exec());
    assert.equal(created.ok, true, JSON.stringify(created));
  } finally { await h.stop(); }
});

test('HF19 binding v2：集合唯一性升级断言、ID v1、V4 竞态原子拒绝（HF20 同集）', async () => {
  const h = await harness();
  try {
    const a = await h.ownerCreate('原作息', '用户每天九点读书', ['读书']);
    say(h, '请更正每天九点读书这条，置顶。');
    const pin = await h.tool('memory_update').execute(upd(a, 1, { pinned: true }), exec());
    assert.equal(pin.ok, true, JSON.stringify(pin));
    let env = envelopes(h).at(-1);
    assert.equal(env.targetAuthorization.version, 2);
    assert.deepEqual(env.targetAuthorization.bindingCondition, {
      mode: 'exact_text_unique', slot: '每天九点读书', scopeHint: null,
    });
    const city = await h.ownerCreate('常住城市', '用户住在上海', []);
    say(h, '请记住把常住城市置顶。');
    const pinCity = await h.tool('memory_update').execute(
      upd(city, 1, { pinned: true }), exec());
    assert.equal(pinCity.ok, true, JSON.stringify(pinCity));
    env = envelopes(h).at(-1);
    assert.equal(env.targetAuthorization.version, 2);
    assert.deepEqual(env.targetAuthorization.bindingCondition, {
      mode: 'exact_subject_unique', slot: '常住城市', scopeHint: null,
    });
    // V4：读时唯一、提交前新增同正文 → 事务内拒绝零写（受测请求）
    say(h, '请忘记我每天九点读书这条。');
    const muts = h.mutations();
    h.setWriteHook(async () => {
      await h.ownerCreate('另一个作息', '用户每天九点读书', ['读书']);
    });
    const race = await h.tool('memory_update').execute(forgetArgs(a, 2), exec());
    assert.equal(race.ok, false, JSON.stringify(race));
    assert.ok(h.row(a) !== undefined, '原目标不得被遗忘');
    assert.equal(h.mutations(), muts + 1, '仅 owner 注入新增 mutation');
    // 明确 ID 不依赖集合：无关同正文新增不得误拒
    say(h, `请忘记 ${city} 这条。`);
    h.setWriteHook(async () => {
      await h.ownerCreate('城市副本', '用户住在上海', []);
    });
    const okId = await h.tool('memory_update').execute(forgetArgs(city, 2), exec());
    assert.equal(okId.ok, true, JSON.stringify(okId));
    assert.equal(envelopes(h).at(-1).targetAuthorization.version, 1);
  } finally { await h.stop(); }
});

test('HF19 能力缺失（HF18 Core 模拟）：弱 unique 不授权，ID 路径保留（HF20 scoped 亦拒绝）', async () => {
  const h = await harness({}, { stripCaps: true });
  try {
    const own = await h.ownerCreate('用户作息', '用户每天四点起床', []);
    say(h, '请忘记我每天四点起床这条。');
    const noStrict = await expectZeroWrite(h, [own], 'memory_update',
      forgetArgs(own), '能力缺失 exact_text');
    assert.equal(noStrict.data.reason, 'target_verification_unavailable');
    const city = await h.ownerCreate('常住城市', '用户住在上海', []);
    say(h, '请记住把常住城市置顶。');
    const noHint = await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { pinned: true }), '能力缺失 exact subject 无 hint');
    assert.equal(noHint.data.reason, 'target_verification_unavailable');
    assert.equal(
      h.calls.filter((c) => c.path === '/v1/memory/identity-resolve/v1').length, 0,
      '无 strict 能力不得 fallback 弱模式查询');
    // HF20 S2：scopeHint 字符串不是独立证明，缺同集能力时 scoped 集合写亦拒绝零写
    say(h, '请更正全局的常住城市这条，置顶。');
    const pin = await expectZeroWrite(h, [city], 'memory_update',
      upd(city, 1, { pinned: true }), 'HF20 能力缺失 scoped exact subject');
    assert.equal(pin.data.reason, 'target_verification_unavailable');
    say(h, `请忘记 ${own} 这条。`);
    const okId = await h.tool('memory_update').execute(forgetArgs(own), exec());
    assert.equal(okId.ok, true, JSON.stringify(okId));
  } finally { await h.stop(); }
});

test('HF19 纯函数：严格槽/值/proof 键不串', () => {
  const target = {
    id: 'm1', subjectKey: '室友作息', text: '用户的室友每天五点起床',
    keywords: ['作息', '五点'],
  };
  assert.equal(slotMatchesTarget('我每天五点起床', target), null);
  assert.equal(slotMatchesTarget('作息', target), null);
  assert.equal(slotMatchesTarget('五点', target), null);
  assert.equal(slotMatchesTarget('我的室友每天五点起床', target), 'exact_text');
  assert.equal(slotMatchesTarget('室友作息', target), 'exact_subject');
  assert.equal(slotMatchesTarget('m1', target), 'id');
  assert.equal(slotMatchesTarget('m', target), null);
  const grants = parseHumanControlIntent('请更正常住城市为北京。', PHRASES);
  const city = { id: 'c', subjectKey: '常住城市', text: '用户住在上海' };
  assert.equal(textValueAuthorized(grants[0], '用户不住在北京', city), false);
  // HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言：裸值 grant 对改对字段的拟写也不授权。
  assert.equal(textValueAuthorized(grants[0], '用户住在北京', city), false);
  const explicit = parseHumanControlIntent('请把常住城市从上海更正为北京。', PHRASES);
  assert.equal(textValueAuthorized(explicit[0], '用户住在北京', city), true);
  assert.equal(textValueAuthorized(grants[0], '北京', city), false);
  const g1 = { slot: '晨会时间', scopeHint: 'global', action: 'set_control', sentenceIndex: 0, clause: 'x' };
  const g2 = { ...g1, scopeHint: 'project' };
  const g3 = { ...g1, action: 'forget' };
  assert.notEqual(proofKeyForGrant(g1), proofKeyForGrant(g2));
  assert.notEqual(proofKeyForGrant(g1), proofKeyForGrant(g3));
  const cfg = { writePolicy: 'human_turn', writeAuthorizationPhrases: PHRASES };
  const human = (text) => ({ text, live: true, ended: false });
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请更正上海这条，置顶。'), action: 'revise',
    target: { ...city, fieldChanges: [{ field: 'pinned', value: true }] },
  }).authorized, false, '关键词槽纯函数也不绑定');
});
