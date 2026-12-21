/**
 * HF17 显式控制目标/动作/字段授权窄修（HF16 复核 §5 C1–C3）：
 * 真 buildTools + 真 Core HTTP/SQLite，owner 仅建夹具，零模型。
 * 负例断言实际 DB 正文/版本/控制记录/写请求数不变；正例断言
 * 同对象自然更正、明确置顶/遗忘、普通新事实入库与三 scope。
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

const SRC = 'hf17-01-src';
const CONV = 'conv-1';
const PHRASES = ['记住', '更正', '请忘记', '请解除', '请删除'];
let execSeq = 0;
const exec = () => ({ callId: `hf16-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness() {
  const root = helpers.tempRoot('umcm-hf17-01-');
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


const controls = (h) => h.core.db.get('SELECT COUNT(*) n FROM memory_controls').n;
const fullRow = (h, id) => h.core.db.get(
  'SELECT revision,pinned,auto_recall,authority,text,subject_key,scope FROM memories WHERE id=?', id);

async function expectZeroWrite(h, id, args, label) {
  const before = fullRow(h, id);
  const writes = h.writeCalls();
  const muts = h.mutations();
  const ctrls = controls(h);
  const r = await h.tool('memory_update').execute(args, exec());
  assert.equal(r.ok, false, `${label}: ${JSON.stringify(r)}`);
  assert.equal(r.data.committed, false, label);
  assert.equal(h.writeCalls(), writes, `${label} 不得发写请求`);
  assert.equal(h.mutations(), muts, `${label} 不得消耗 operationId`);
  assert.equal(controls(h), ctrls, `${label} 不得产生控制记录`);
  assert.deepEqual({ ...fullRow(h, id) }, { ...before }, `${label} DB 行不变`);
  return r;
}

test('HF17 C1/C2/C3 复核三例零写：共享关键词不覆盖/不遗忘/不置顶', async () => {
  const h = await harness();
  try {
    const city = await h.ownerCreate('常住城市', '用户住在上海', ['上海']);
    // C1 正文误覆盖
    const trip = '请记住我周末要去上海旅游。';
    h.ingest(trip, 'k-trip'); h.setHuman(trip, 'k-trip');
    const c1 = await expectZeroWrite(h, city, {
      action: 'revise', scope: 'global', scopeId: '*', targetId: city,
      expectedRevision: 1, text: '用户周末要去上海旅游',
    }, 'C1');
    assert.match(c1.message, /常住城市/); // 具体确认引导说明真实对象
    assert.equal(h.revisions(city).length, 1);
    // C3a 同句未请求置顶
    await expectZeroWrite(h, city, {
      action: 'revise', scope: 'global', scopeId: '*', targetId: city,
      expectedRevision: 1, pinned: true,
    }, 'C3a');
    // C2 错误遗忘
    const other = await h.ownerCreate('常住城市_另一记录', '用户常住上海市', ['上海']);
    h.setHuman('请忘记周末要去上海旅游的计划。');
    await expectZeroWrite(h, other, {
      action: 'forget', scope: 'global', scopeId: '*', targetId: other, expectedRevision: 1,
    }, 'C2');
    // C3b 目标正确但未请求 pinned
    const wake = await h.ownerCreate('起床时间', '用户每天六点起床', ['起床时间']);
    h.setHuman('请记住我每天六点起床。');
    await expectZeroWrite(h, wake, {
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 1, pinned: true,
    }, 'C3b');
    // 未请求 autoRecall 同理（明确更正+指代也不连带）
    h.setHuman('请更正起床时间这条。');
    const ar = await expectZeroWrite(h, wake, {
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 1, autoRecall: false,
    }, 'autoRecall 未请求');
    assert.equal(ar.data.reason, 'field_not_authorized');
    // 取消置顶不证明置顶；置顶不证明取消置顶
    h.setHuman('请更正起床时间这条，取消置顶。');
    await expectZeroWrite(h, wake, {
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 1, pinned: true,
    }, '取消置顶≠置顶');
  } finally { await h.stop(); }
});

test('HF17 负例矩阵：共同实体/同主题异对象/否定引用/目标不明确', async () => {
  const h = await harness();
  try {
    const city = await h.ownerCreate('常住城市', '用户住在上海', ['上海', '城市']);
    const wake = await h.ownerCreate('起床时间', '用户每天六点起床', ['作息']);
    // 共同实体+更正动词，但指代的是另一事实
    h.setHuman('请更正上海旅游计划，改成下周出发。');
    await expectZeroWrite(h, city, {
      action: 'revise', scope: 'global', scopeId: '*', targetId: city,
      expectedRevision: 1, text: '用户下周去上海旅游',
    }, '共同实体异事实');
    // 同主题不同对象：作息主题句改起床记录正文（无 subject/指代）
    h.setHuman('请更正作息，改成七点。');
    await expectZeroWrite(h, wake, {
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 1, text: '用户每天七点起床',
    }, '同主题异对象');
    // 否定/引用/孤立确认词
    for (const [label, sentence] of [
      ['否定', '不要更正住在上海那条。'],
      ['引用', '他说“请更正住在上海那条，置顶”。'],
      ['孤立确认', '对。'],
      ['目标不明确', '请更正这条，置顶。'],
    ]) {
      h.setHuman(sentence);
      await expectZeroWrite(h, city, {
        action: 'revise', scope: 'global', scopeId: '*', targetId: city,
        expectedRevision: 1, pinned: true,
      }, label);
    }
    // 明确动作但字段未授权：遗忘句不能置顶、置顶句不能遗忘
    h.setHuman('请忘记住在上海那条。');
    await expectZeroWrite(h, city, {
      action: 'revise', scope: 'global', scopeId: '*', targetId: city,
      expectedRevision: 1, pinned: true,
    }, '遗忘句≠置顶');
    h.setHuman('请更正住在上海那条，置顶。');
    await expectZeroWrite(h, city, {
      action: 'forget', scope: 'global', scopeId: '*', targetId: city, expectedRevision: 1,
    }, '置顶句≠遗忘');
  } finally { await h.stop(); }
});

test('HF17 正例：同对象自然更正/明确置顶遗忘/普通新事实入库', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('起床时间', '用户每天六点起床', ['起床时间']);
    // 明确同对象更正（subject 绑定+显式旧→新；HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言）
    const bare = '把我的起床时间更正为七点。';
    h.ingest(bare, 'k-corr-bare'); h.setHuman(bare, 'k-corr-bare');
    const bareResult = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 1, text: '用户每天七点起床',
    }, exec());
    assert.equal(bareResult.ok, false, JSON.stringify(bareResult));
    assert.equal(bareResult.data.reason, 'value_not_authorized');
    assert.equal(fullRow(h, wake).revision, 1);
    const corr = '把我的起床时间从六点更正为七点。'; // 配置短语含更正
    h.ingest(corr, 'k-corr'); h.setHuman(corr, 'k-corr');
    const revised = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 1, text: '用户每天七点起床',
    }, exec());
    assert.equal(revised.ok, true, JSON.stringify(revised));
    assert.equal(fullRow(h, wake).revision, 2);
    assert.equal(fullRow(h, wake).text, '用户每天七点起床');
    // 明确置顶（旧正文指代+字段意图）
    h.setHuman('请更正每天七点起床这条，置顶。');
    const pinned = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 2, pinned: true,
    }, exec());
    assert.equal(pinned.ok, true, JSON.stringify(pinned));
    assert.equal(fullRow(h, wake).pinned, 1);
    // 明确取消置顶
    h.setHuman('请更正起床时间这条，取消置顶。');
    const unpinned = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 3, pinned: false,
    }, exec());
    assert.equal(unpinned.ok, true, JSON.stringify(unpinned));
    assert.equal(fullRow(h, wake).pinned, 0);
    // 明确关闭自动召回
    h.setHuman('请更正起床时间这条，关闭自动召回。');
    const ar = await h.tool('memory_update').execute({
      action: 'revise', scope: 'global', scopeId: '*', targetId: wake,
      expectedRevision: 4, autoRecall: false,
    }, exec());
    assert.equal(ar.ok, true, JSON.stringify(ar));
    assert.equal(fullRow(h, wake).auto_recall, 0);
    // 普通新事实经 memory_manage 自然入库，无重复确认
    const hike = '我这个周末去爬山了。';
    const hikeEvent = h.ingest(hike, 'k-hike'); h.setHuman(hike, 'k-hike');
    const managed = await h.tool('memory_manage').execute({
      batchId: `hf17-manage-${randomUUID()}`,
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
    // 明确遗忘指定对象
    const temp = await h.ownerCreate('temp_note', '用户临时记号甲', ['临时记号']);
    // HF19 安全契约改变：关键词不授权 forget，改完整 subject。
    h.setHuman('请忘记 temp_note 这条。');
    const forgotten = await h.tool('memory_update').execute({
      action: 'forget', scope: 'global', scopeId: '*', targetId: temp, expectedRevision: 1,
    }, exec());
    assert.equal(forgotten.ok, true, JSON.stringify(forgotten));
    assert.equal(fullRow(h, temp), undefined);
    assert.equal(controls(h), 1);
  } finally { await h.stop(); }
});

test('HF17 project/conversation 合法 revise/forget 与关键词误绑拒绝', async () => {
  const h = await harness();
  try {
    // 经 owner 建 project/conversation 受保护记录（scopeId 形态同 scoped probe）
    const proj = await h.post('/v1/projects', {
      operationId: `hf17-proj-${randomUUID()}`, sourceId: SRC, action: 'create', name: 'HF17项目',
    }, h.secrets.ownerToken);
    assert.equal(proj.json.ok, true, JSON.stringify(proj.json));
    const projectId = proj.json.data.projectId;
    h.ingest('项目会话开始。', 'k-proj-conv'); // 建会话行供绑定
    const bind = await h.post('/v1/projects', {
      operationId: `hf17-bind-${randomUUID()}`, sourceId: SRC, action: 'bind',
      projectId, conversation: { sourceId: SRC, conversationId: CONV }, userAuthorized: true,
    }, h.secrets.ownerToken);
    assert.equal(bind.json.ok, true, JSON.stringify(bind.json));
    const ownerScoped = async (scope, scopeId, subjectKey, text, keywords) => {
      const r = await h.post('/v1/memory/update', {
        operationId: `hf17-seed-${randomUUID()}`, sourceId: SRC, action: 'create',
        scope, scopeId, subjectKey, kind: 'fact', text, keywords, userAuthorized: true,
      }, h.secrets.ownerToken);
      assert.equal(r.json.ok, true, JSON.stringify(r.json));
      return r.json.data.memoryId;
    };
    for (const [scope, scopeId] of [
      ['project', projectId],
      ['conversation', JSON.stringify([SRC, CONV])],
    ]) {
      // HF19 安全契约改变：关键词「晨会时间」不再绑定
      // subject 晨会时间<scope>；改完整 subject + scopeHint。
      const id = await ownerScoped(scope, scopeId, '晨会时间', '晨会时间是上午九点', ['晨会', '上海']);
      // 关键词误绑：记住上海旅游不能置顶晨会记录
      h.setHuman('请记住我周末要去上海旅游。');
      await expectZeroWrite(h, id, {
        action: 'revise', scope, scopeId, targetId: id, expectedRevision: 1, pinned: true,
      }, `${scope} 关键词误绑`);
      // 合法置顶（完整 subject + 单 scope 指代+字段意图）
      h.setHuman(scope === 'project'
        ? '请更正项目里的晨会时间这条，置顶。'
        : '请更正本会话里的晨会时间这条，置顶。');
      const pinned = await h.tool('memory_update').execute({
        action: 'revise', scope, scopeId, targetId: id, expectedRevision: 1, pinned: true,
      }, exec());
      assert.equal(pinned.ok, true, `${scope}: ${JSON.stringify(pinned)}`);
      assert.equal(fullRow(h, id).pinned, 1);
      // 合法遗忘
      h.setHuman(scope === 'project'
        ? '请忘记项目里的晨会时间这条。'
        : '请忘记本会话里的晨会时间这条。');
      const forgotten = await h.tool('memory_update').execute({
        action: 'forget', scope, scopeId, targetId: id, expectedRevision: 2,
      }, exec());
      assert.equal(forgotten.ok, true, `${scope}: ${JSON.stringify(forgotten)}`);
      assert.equal(fullRow(h, id), undefined);
    }
  } finally { await h.stop(); }
});

test('HF17 decideWrite 分层纯函数：claim/关键词不绑定、字段极性', () => {
  const cfg = { writePolicy: 'human_turn', writeAuthorizationPhrases: [...PHRASES, '改成'] };
  const human = (text) => ({ text, live: true, ended: false });
  const city = {
    id: 'm-city', protected: true, identityDescriptors: ['常住城市'],
    subjectKey: '常住城市', text: '用户住在上海',
    referenceDescriptors: ['用户住在上海', '上海'],
  };
  // subject 精确绑定 + 更正动词；HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言。
  // （HF19：无实际 patch 时 desired 未达成不再冒充授权。）
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请更正常住城市，改成北京。'), action: 'revise',
    target: { ...city, fieldChanges: [{ field: 'text', value: '用户住在北京' }] },
  }).authorized, false);
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请把常住城市从上海改成北京。'), action: 'revise',
    target: { ...city, fieldChanges: [{ field: 'text', value: '用户住在北京' }] },
  }).authorized, true);
  // 关键词提及不绑定（即使更正动词在场）
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请更正上海旅游计划。'), action: 'revise', target: city,
  }).authorized, false);
  // 旧正文片段无结构指代不绑定
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请更正一下，住在上海这个说法不对。'), action: 'revise', target: city,
  }).authorized, false);
  // 把-结构完整谓语指代；HF20 S1：裸值/单标量无可证明值槽（B2/B3 删除），原句拒绝；确定性等价句保留原成功断言（旧 span 由拟写倒推的
  // 单 span 放行已删除，显式从旧→新才证明 expectedText）。
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请更正，把住在上海改成住在北京。'), action: 'revise',
    target: { ...city, fieldChanges: [{ field: 'text', value: '用户住在北京' }] },
  }).authorized, false);
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请更正，把常住城市从上海改成北京。'), action: 'revise',
    target: { ...city, fieldChanges: [{ field: 'text', value: '用户住在北京' }] },
  }).authorized, true);
  // 字段极性：开启自动召回不证明关闭
  const wake = {
    id: 'm-wake', protected: true, identityDescriptors: ['起床时间'],
    referenceDescriptors: ['用户每天六点起床'],
    fieldChanges: [{ field: 'autoRecall', value: false }],
  };
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请更正起床时间这条，开启自动召回。'), action: 'revise', target: wake,
  }).authorized, false);
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请更正起床时间这条，关闭自动召回。'), action: 'revise', target: wake,
  }).authorized, true);
  // task 标题 piggyback：完成动词不授权改标题
  const task = {
    id: 't1', identityDescriptors: ['发布清单'], desiredState: 'done',
    fieldChanges: [{ field: 'task_title' }],
  };
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请记住把发布清单标记完成。'), action: 'task_update', target: task,
  }).authorized, false);
  // HF18 安全语义改变：只说「改标题」不给新值，不再授权任意
  // 标题（旧期望 true 为字段名借用缺陷）；给出明确新值才授权。
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请记住把发布清单标记完成，并改标题。'), action: 'task_update', target: task,
  }).authorized, false);
  assert.equal(decideWrite({
    config: cfg, turnHuman: human('请记住把发布清单标记完成，并把标题改成发布清单二。'),
    action: 'task_update',
    target: { ...task, fieldChanges: [{ field: 'task_title', value: '发布清单二' }] },
  }).authorized, true);
});
