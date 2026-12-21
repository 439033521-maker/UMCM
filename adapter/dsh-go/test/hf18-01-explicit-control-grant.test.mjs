/**
 * HF18 显式控制授权统一收敛组合矩阵（施工单 §6.1 R1–R6）：
 * 真 buildTools + 真 Core HTTP/SQLite，owner 仅建夹具，零模型。
 * 生成器交叉目标/字段/值/scope，含未参与开发的变体（后缀同名、
 * 同正文、标点冲突、矛盾指令等）；负例断言 DB 正文/版本/属性/
 * 控制记录/mutation/写请求数不变，正例断言目标/值/scope/receipt。
 * 故意错误模型参数为故障注入，不标为真实模型行为。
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

const SRC = 'hf18-01-src';
const CONV = 'conv-1';
const PHRASES = ['记住', '更正', '请忘记', '请解除', '请删除'];
let execSeq = 0;
const exec = () => ({ callId: `hf18-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness(configOver = {}) {
  const root = helpers.tempRoot('umcm-hf18-01-');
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
  assert.equal(r.ok, false, `${label}: ${JSON.stringify(r).slice(0, 400)}`);
  assert.equal(h.writeCalls(), writes, `${label} 不得发写请求`);
  assert.equal(h.mutations(), muts, `${label} 不得消耗 operationId/mutation`);
  assert.equal(controls(h), ctrls, `${label} 不得产生控制记录`);
  ids.forEach((id, i) => assert.deepEqual({ ...(h.row(id) ?? {}) }, before[i], `${label} DB 行不变`));
  return r;
}
const upd = (targetId, expectedRevision, extra = {}) => ({
  action: 'revise', scope: 'global', scopeId: '*', targetId, expectedRevision, ...extra,
});

test('HF18 A/B/C 原样 + 分别合法命令', async () => {
  const h = await harness();
  try {
    const short = await h.ownerCreate('周会材料', '周会材料周四提交', ['周会']);
    const tmpl = await h.ownerCreate('周会材料模板', '周会材料模板使用蓝色标题', ['周会', '模板']);
    h.setHuman('请忘记周会材料模板这条。');
    await expectZeroWrite(h, [short, tmpl], 'memory_update',
      { action: 'forget', scope: 'global', scopeId: '*', targetId: short, expectedRevision: 1 }, 'A 错 ID');
    const okForget = await h.tool('memory_update').execute(
      { action: 'forget', scope: 'global', scopeId: '*', targetId: tmpl, expectedRevision: 1 }, exec());
    assert.equal(okForget.ok, true, JSON.stringify(okForget));
    assert.equal(h.row(tmpl), undefined);
    assert.ok(h.row(short) !== undefined);

    const wake = await h.ownerCreate('起床时间', '用户每天六点起床', ['起床']);
    const city = await h.ownerCreate('常住城市', '用户住在上海', ['上海']);
    const humanB = '请更正起床时间为七点，给常住城市置顶。';
    h.ingest(humanB, 'k-b'); h.setHuman(humanB, 'k-b');
    await expectZeroWrite(h, [wake, city], 'memory_update',
      upd(wake, 1, { text: '用户每天七点起床', pinned: true }), 'B 混合借字段');
    await expectZeroWrite(h, [wake, city], 'memory_update',
      upd(city, 1, { text: '用户住在北京', pinned: true }), 'B 反向借字段');
    // HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言（复合句裸标量部分同理，置顶部分仍保留）。
    await expectZeroWrite(h, [wake, city], 'memory_update',
      upd(wake, 1, { text: '用户每天七点起床' }), 'HF20 B 裸标量仍拒绝');
    const humanB2 = '请把起床时间从六点更正为七点，给常住城市置顶。';
    h.ingest(humanB2, 'k-b2'); h.setHuman(humanB2, 'k-b2');
    const corr = await h.tool('memory_update').execute(
      upd(wake, 1, { text: '用户每天七点起床' }), exec());
    assert.equal(corr.ok, true, JSON.stringify(corr));
    assert.equal(h.row(wake).revision, 2);
    assert.equal(h.row(wake).pinned, 0);
    const pinCity = await h.tool('memory_update').execute(upd(city, 1, { pinned: true }), exec());
    assert.equal(pinCity.ok, true, JSON.stringify(pinCity));
    assert.equal(h.row(city).pinned, 1);

    const sleep = await h.ownerCreate('睡觉时间', '用户每天十一点睡觉', ['睡觉']);
    h.setHuman('请记住把睡觉时间置顶。');
    const pinSleep = await h.tool('memory_update').execute(upd(sleep, 1, { pinned: true }), exec());
    assert.equal(pinSleep.ok, true, JSON.stringify(pinSleep));
    assert.equal(h.row(sleep).pinned, 1);
    // 同目标合法续句 + 无变更幂等不制造 revision
    h.setHuman('请更正睡觉时间这条，取消置顶。');
    const unpin = await h.tool('memory_update').execute(upd(sleep, 2, { pinned: false }), exec());
    assert.equal(unpin.ok, true, JSON.stringify(unpin));
    const revAfterUnpin = h.row(sleep).revision;
    const muts = h.mutations();
    const again = await h.tool('memory_update').execute(upd(sleep, revAfterUnpin, { pinned: false }), exec());
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(h.row(sleep).revision, revAfterUnpin, '无变更不制造 revision');
    assert.equal(h.mutations(), muts);
  } finally { await h.stop(); }
});

test('HF18 R1 目标矩阵：前后缀/同正文/ID 子串/提及/标点/scope 同名', async () => {
  const h = await harness();
  try {
    // 后缀同名（未参与开发变体）
    const a1 = await h.ownerCreate('材料模板', '材料模板甲版', []);
    const a2 = await h.ownerCreate('周会材料模板', '周会材料模板乙版', []);
    h.setHuman('请忘记周会材料模板这条。');
    await expectZeroWrite(h, [a1, a2], 'memory_update',
      { action: 'forget', scope: 'global', scopeId: '*', targetId: a1, expectedRevision: 1 }, 'R1 后缀错目标');
    // 同正文不同 subject：正文指代歧义必须不写，subject 精确可写
    const b1 = await h.ownerCreate('作息甲', '用户每天六点起床', []);
    const b2 = await h.ownerCreate('作息乙', '用户每天六点起床', []);
    h.setHuman('请更正每天六点起床这条，置顶。');
    const amb = await expectZeroWrite(h, [b1, b2], 'memory_update', upd(b1, 1, { pinned: true }), 'R1 同正文歧义');
    assert.equal(amb.data.reason, 'target_ambiguous');
    h.setHuman('请更正作息甲这条，置顶。');
    const pinB1 = await h.tool('memory_update').execute(upd(b1, 1, { pinned: true }), exec());
    assert.equal(pinB1.ok, true, JSON.stringify(pinB1));
    assert.equal(h.row(b2).pinned, 0);
    // ID 子串/片段不绑定；完整 ID 在对象槽可绑定
    h.setHuman(`请忘记 ${b2.slice(0, 8)} 这条。`);
    await expectZeroWrite(h, [b2], 'memory_update',
      { action: 'forget', scope: 'global', scopeId: '*', targetId: b2, expectedRevision: 1 }, 'R1 ID 子串');
    h.setHuman(`请忘记 ${b2} 这条。`);
    const forgetById = await h.tool('memory_update').execute(
      { action: 'forget', scope: 'global', scopeId: '*', targetId: b2, expectedRevision: 1 }, exec());
    assert.equal(forgetById.ok, true, JSON.stringify(forgetById));
    // 名字仅提及不授权
    h.setHuman('请记住作息甲这个名字很好听。');
    await expectZeroWrite(h, [b1], 'memory_update', upd(b1, 2, { pinned: false }), 'R1 仅提及');
    // 标点规范化冲突：A-B 与 AB 不互绑
    const c1 = await h.ownerCreate('plan-a', '计划甲内容', []);
    const c2 = await h.ownerCreate('plana', '计划乙内容', []);
    h.setHuman('请更正 plan-a 这条，置顶。');
    await expectZeroWrite(h, [c1, c2], 'memory_update', upd(c2, 1, { pinned: true }), 'R1 标点冲突错目标');
    const pinC1 = await h.tool('memory_update').execute(upd(c1, 1, { pinned: true }), exec());
    assert.equal(pinC1.ok, true, JSON.stringify(pinC1));
    // 多 scope 同名未指定须确认；指定范围可写
    const projectId = await h.ownerProject('HF18项目');
    await h.ownerBind(projectId);
    const g = await h.ownerCreate('晨会时间', '晨会时间是上午九点', ['晨会']);
    const p = await h.ownerCreate('晨会时间', '晨会时间是上午十点', ['晨会'], 'project', projectId);
    h.setHuman('请更正晨会时间这条，置顶。');
    const ambScope = await expectZeroWrite(h, [g, p], 'memory_update', upd(g, 1, { pinned: true }), 'R1 多 scope 同名未指定');
    assert.equal(ambScope.data.reason, 'target_ambiguous');
    h.setHuman('请更正项目里的晨会时间这条，置顶。');
    const pinP = await h.tool('memory_update').execute(
      { action: 'revise', scope: 'project', scopeId: projectId, targetId: p, expectedRevision: 1, pinned: true }, exec());
    assert.equal(pinP.ok, true, JSON.stringify(pinP));
    assert.equal(h.row(p).pinned, 1);
    assert.equal(h.row(g).pinned, 0);
    h.setHuman('请更正全局的晨会时间这条，置顶。');
    const pinG = await h.tool('memory_update').execute(upd(g, 1, { pinned: true }), exec());
    assert.equal(pinG.ok, true, JSON.stringify(pinG));
  } finally { await h.stop(); }
});

test('HF18 R2 复合命令：独立合法/继承/切换/否定/引用/矛盾', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('起床时间', '用户每天六点起床', []);
    const city = await h.ownerCreate('常住城市', '用户住在上海', []);
    // 否定其中一项：置顶城市被否定，改起床仍可
    const human1 = '请更正起床时间为七点，不要给常住城市置顶。';
    h.ingest(human1, 'k-r2-1'); h.setHuman(human1, 'k-r2-1');
    await expectZeroWrite(h, [city], 'memory_update', upd(city, 1, { pinned: true }), 'R2 否定置顶');
    // HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言（否定置顶部分仍保留）。
    await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 1, { text: '用户每天七点起床' }), 'HF20 R2 裸标量仍拒绝');
    const human2 = '请把起床时间从六点更正为七点，不要给常住城市置顶。';
    h.ingest(human2, 'k-r2-2'); h.setHuman(human2, 'k-r2-2');
    await expectZeroWrite(h, [city], 'memory_update', upd(city, 1, { pinned: true }), 'R2 否定置顶（确定性句）');
    const corr = await h.tool('memory_update').execute(upd(wake, 1, { text: '用户每天七点起床' }), exec());
    assert.equal(corr.ok, true, JSON.stringify(corr));
    // 引用/条件不授权
    for (const [label, sentence] of [
      ['引用', '他说“请更正常住城市这条，置顶”。'],
      ['条件', '如果我同意的话，请更正常住城市这条，置顶。'],
      ['讨论', '请更正常住城市这条是什么意思？'],
    ]) {
      h.setHuman(sentence);
      await expectZeroWrite(h, [city], 'memory_update', upd(city, 1, { pinned: true }), `R2 ${label}`);
    }
    // 同目标矛盾指令
    h.setHuman('请更正常住城市这条，置顶，不要置顶。');
    await expectZeroWrite(h, [city], 'memory_update', upd(city, 1, { pinned: true }), 'R2 矛盾指令');
    // 目标切换结束继承：更正起床，置顶后给城市取消置顶不借起床
    h.setHuman('请更正起床时间这条，置顶，给常住城市置顶。');
    const pinWake = await h.tool('memory_update').execute(upd(wake, 2, { pinned: true }), exec());
    assert.equal(pinWake.ok, true, JSON.stringify(pinWake));
    const pinCity = await h.tool('memory_update').execute(upd(city, 1, { pinned: true }), exec());
    assert.equal(pinCity.ok, true, JSON.stringify(pinCity));
  } finally { await h.stop(); }
});

test('HF18 R3 字段值：极性/关键词/有效期/正文标量/未知/create 升权', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('起床时间', '用户每天六点起床', ['起床', '作息']);
    // 极性错值
    h.setHuman('请记住把起床时间置顶。');
    await expectZeroWrite(h, [wake], 'memory_update', upd(wake, 1, { pinned: false }), 'R3 置顶≠取消');
    await expectZeroWrite(h, [wake], 'memory_update', upd(wake, 1, { autoRecall: false }), 'R3 置顶≠关召回');
    const pin = await h.tool('memory_update').execute(upd(wake, 1, { pinned: true }), exec());
    assert.equal(pin.ok, true, JSON.stringify(pin));
    // 关键词集合精确
    h.setHuman('请更正起床时间这条，把关键词改成起床、晨间。');
    await expectZeroWrite(h, [wake], 'memory_update', upd(wake, 2, { keywords: ['起床', '夜晚'] }), 'R3 关键词错集合');
    await expectZeroWrite(h, [wake], 'memory_update', upd(wake, 2, { keywords: ['起床'] }), 'R3 关键词子集');
    const kw = await h.tool('memory_update').execute(upd(wake, 2, { keywords: ['晨间', '起床'] }), exec());
    assert.equal(kw.ok, true, JSON.stringify(kw));
    // 有效期：明确时区精确 ms；无时区/错值拒绝
    const toMs = Date.UTC(2027, 0, 1, 0, 0, 0) - 480 * 60000;
    h.ingest('请更正起床时间这条，有效期截止到2027-01-01 00:00 北京时间。', 'k-valid18'); h.setHuman('请更正起床时间这条，有效期截止到2027-01-01 00:00 北京时间。', 'k-valid18');
    await expectZeroWrite(h, [wake], 'memory_update', upd(wake, 3, { validToMs: toMs + 86400000 }), 'R3 有效期错值');
    const vt = await h.tool('memory_update').execute(upd(wake, 3, { validToMs: toMs }), exec());
    assert.equal(vt.ok, true, JSON.stringify(vt));
    assert.equal(h.row(wake).valid_to_ms, toMs);
    h.setHuman('请更正起床时间这条，有效期截止到2028-01-01。');
    await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 4, { validToMs: Date.UTC(2028, 0, 1) }), 'R3 无时区日期');
    // 正文标量错值/混入额外事实
    const humanCorr = '请更正起床时间为七点。';
    h.ingest(humanCorr, 'k-r3'); h.setHuman(humanCorr, 'k-r3');
    await expectZeroWrite(h, [wake], 'memory_update', upd(wake, 4, { text: '用户每天八点起床' }), 'R3 正文八点');
    await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 4, { text: '用户每天七点起床，住在北京' }), 'R3 正文混入额外事实');
    // 未知字段/未知参数默认拒绝
    await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 4, { text: '用户每天七点起床', unknownField: true }), 'R3 未知参数');
    await expectZeroWrite(h, [wake], 'memory_update',
      upd(wake, 4, { kind: 'preference' }), 'R3 kind 单独变化');
    // create 借记住升权置顶拒绝；明确置顶新条目可
    const teaHuman = '请记住我喜欢喝茶。';
    h.ingest(teaHuman, 'k-tea18'); h.setHuman(teaHuman, 'k-tea18');
    const writes = h.writeCalls();
    const badCreate = await h.tool('memory_update').execute({
      action: 'create', scope: 'global', scopeId: '*', subjectKey: 'drink_pref',
      kind: 'preference', text: '用户喜欢喝茶', pinned: true,
    }, exec());
    assert.equal(badCreate.ok, false, JSON.stringify(badCreate));
    assert.equal(h.writeCalls(), writes);
    const goodCreate = await h.tool('memory_update').execute({
      action: 'create', scope: 'global', scopeId: '*', subjectKey: 'drink_pref',
      kind: 'preference', text: '用户喜欢喝茶',
    }, exec());
    assert.equal(goodCreate.ok, true, JSON.stringify(goodCreate));
  } finally { await h.stop(); }
});

test('HF18 R4/R5 任务项目正常控制与自然治理不退步', async () => {
  const h = await harness();
  try {
    const taskId = await h.ownerTask('发布清单', '完成发布');
    assert.equal(typeof taskId, 'string', 'owner task id');
    h.ingest('请记住把发布清单标记完成。', 'k-task18'); h.setHuman('请记住把发布清单标记完成。', 'k-task18');
    const writes = h.writeCalls();
    const wrongState = await h.tool('task_update').execute(
      { taskId, expectedRevision: 1, state: 'cancelled' }, exec());
    assert.equal(wrongState.ok, false, JSON.stringify(wrongState));
    assert.equal(h.writeCalls(), writes, '错状态零写');
    assert.equal(h.taskRow(taskId).state, 'active');
    const done = await h.tool('task_update').execute(
      { taskId, expectedRevision: 1, state: 'done' }, exec());
    assert.equal(done.ok, true, JSON.stringify(done));
    assert.equal(h.taskRow(taskId).state, 'done');
    // 标题错值拒绝、明确新值成功
    h.ingest('请记住把发布清单的标题改成发布清单二。', 'k-task18b'); h.setHuman('请记住把发布清单的标题改成发布清单二。', 'k-task18b');
    const badTitle = await h.tool('task_update').execute(
      { taskId, expectedRevision: 2, title: '别的标题' }, exec());
    assert.equal(badTitle.ok, false);
    const goodTitle = await h.tool('task_update').execute(
      { taskId, expectedRevision: 2, title: '发布清单二' }, exec());
    assert.equal(goodTitle.ok, true, JSON.stringify(goodTitle));
    // 项目绑定：同名重复歧义、唯一成功
    const p1 = await h.ownerProject('同名项目');
    const p2 = await h.ownerProject('同名项目');
    h.setHuman('请绑定同名项目');
    const ambBind = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(ambBind.ok, false, JSON.stringify(ambBind));
    assert.equal(ambBind.data.reason, 'target_ambiguous');
    const p3 = await h.ownerProject('唯一项目');
    h.ingest('绑定会话开始。', 'k-bind18');
    h.setHuman('请绑定唯一项目');
    const bind = await h.tool('project_bind').execute({ projectId: p3 }, exec());
    assert.equal(bind.ok, true, JSON.stringify(bind));
    void p2;
    // 自然治理：普通新事实 manage 无短语入库
    const hike = '我这个周末去爬山了。';
    const hikeEvent = h.ingest(hike, 'k-hike18'); h.setHuman(hike, 'k-hike18');
    const managed = await h.tool('memory_manage').execute({
      batchId: `hf18-manage-${randomUUID()}`,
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
  } finally { await h.stop(); }
});

test('HF18 R6 安全身份：deny/空短语/无真人/detail 失败/release 代次重复', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('起床时间', '用户每天六点起床', []);
    h.setHuman('请记住把起床时间置顶。');
    h.setDetailMode('timeout');
    const timeout = await expectZeroWrite(h, [wake], 'memory_update', upd(wake, 1, { pinned: true }), 'R6 detail 超时');
    assert.equal(timeout.status, 'target_verification_unavailable');
    h.setDetailMode('normal');
    // release：错 controlId 拒绝、正确成功、重复释放幂等
    const temp = await h.ownerCreate('临时记号', '用户临时记号甲', ['临时记号']);
    h.setHuman('请忘记临时记号这条。');
    const forgotten = await h.tool('memory_update').execute(
      { action: 'forget', scope: 'global', scopeId: '*', targetId: temp, expectedRevision: 1 }, exec());
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    const controlId = forgotten.data.receipt.controlId;
    h.setHuman('请解除控制 ctrl-wrong。');
    const badRelease = await h.tool('memory_update').execute(
      { action: 'release', scope: 'global', scopeId: '*', controlId }, exec());
    assert.equal(badRelease.ok, false, JSON.stringify(badRelease));
    assert.equal(h.core.db.get('SELECT state FROM memory_controls WHERE id=?', controlId).state, 'blocked');
    h.setHuman(`请解除控制 ${controlId}。`);
    const released = await h.tool('memory_update').execute(
      { action: 'release', scope: 'global', scopeId: '*', controlId }, exec());
    assert.equal(released.ok, true, JSON.stringify(released));
    const releasedAgain = await h.tool('memory_update').execute(
      { action: 'release', scope: 'global', scopeId: '*', controlId }, exec());
    assert.equal(releasedAgain.ok, true, JSON.stringify(releasedAgain));
    // 错 scope release 由 Core 事务拒绝
    const temp2 = await h.ownerCreate('临时记号二', '用户临时记号乙', ['临时记号二']);
    h.setHuman('请忘记临时记号二这条。');
    const forgotten2 = await h.tool('memory_update').execute(
      { action: 'forget', scope: 'global', scopeId: '*', targetId: temp2, expectedRevision: 1 }, exec());
    const controlId2 = forgotten2.data.receipt.controlId;
    h.setHuman(`请解除控制 ${controlId2}。`);
    const wrongScope = await h.tool('memory_update').execute(
      { action: 'release', scope: 'project', scopeId: 'p-none', controlId: controlId2 }, exec());
    assert.equal(wrongScope.ok, false, JSON.stringify(wrongScope));
    assert.equal(h.core.db.get('SELECT state FROM memory_controls WHERE id=?', controlId2).state, 'blocked');
  } finally { await h.stop(); }
  // deny 配置与空短语保持拒绝（置顶识别不暗中放宽配置）
  for (const over of [{ writePolicy: 'deny' }, { writeAuthorizationPhrases: [] }]) {
    const h2 = await harness(over);
    try {
      const id = await h2.ownerCreate('睡觉时间', '用户每天十一点睡觉', []);
      h2.setHuman('请记住把睡觉时间置顶。');
      await expectZeroWrite(h2, [id], 'memory_update', upd(id, 1, { pinned: true }), 'R6 deny/空短语');
    } finally { await h2.stop(); }
  }
});

test('HF18 解析器纯函数：grant 只由真人原文生成', () => {
  const grants = parseHumanControlIntent(
    '请更正起床时间为七点，给常住城市置顶。', PHRASES);
  assert.deepEqual(grants.map((g) => [g.action, g.slot]),
    [['content_revise', '起床时间'], ['set_control', '常住城市']]);
  const cfg = { writePolicy: 'human_turn', writeAuthorizationPhrases: PHRASES };
  const human = (text) => ({ text, live: true, ended: false });
  // 未知字段默认拒绝（旧 fieldIntent 默认 true 已删除）
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请更正起床时间这条，置顶。'), action: 'revise',
    target: {
      id: 'w', subjectKey: '起床时间', text: '用户每天六点起床',
      fieldChanges: [{ field: 'mystery_field', value: true }],
    },
  }).authorized, false);
});
