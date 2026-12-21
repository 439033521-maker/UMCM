/**
 * HF20 S1 确定性值授权（施工单 §2.1/§4 V20-01~03）：
 * 真 buildTools + 真 Core HTTP/SQLite，owner 仅建夹具，零模型。
 * 删除 HF19 B3 单 span 逆向推断、B2 单标量自动分支与逆向
 * noChange 共现判断；期望正文只由 resolveExpectedText(grant,
 * 已核验目标) 单向生成（真人完整最终正文 / 真人显式旧→新且
 * 旧值唯一无歧义定位），拟写正文与模型值槽不生成授权依据。
 * 负例断言 DB 行/rev/mutation/controls/写请求数不变且
 * committed=false；正例断言目标正文/rev/receipt。故意错误
 * 模型参数为故障注入，非真实模型自然犯错。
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
  decideWrite, parseHumanControlIntent, resolveExpectedText, textValueAuthorized,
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

const SRC = 'hf20-01-src';
const CONV = 'conv-1';
// 「改成」为显式旧→新夹具的配置授权短语（HF19 复核 §5 同口径）。
const PHRASES = ['改成', '记住', '更正', '请忘记', '请解除', '请删除'];
let execSeq = 0;
const exec = () => ({ callId: `hf20-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness() {
  const root = helpers.tempRoot('umcm-hf20-01-');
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
  const key = `hf20-k${++humanSeq}`;
  h.ingest(text, key);
  h.setHuman(text, key);
}

test('HF20 V20-01 S1a：裸值更正错改工作地点拒绝且 DB 不变，完整最终正文正确替换', async () => {
  const h = await harness();
  try {
    const city = await h.ownerCreate('常住城市', '用户住在上海，工作地点是广州', ['上海', '广州']);
    say(h, '请更正常住城市为北京。');
    // S1a 原探针：模型把北京写进工作地点（HF19 实际落库 rev2）。
    const s1a = await expectZeroWrite(h, [city],
      upd(city, 1, { text: '用户住在上海，工作地点是北京' }), 'V20-01 S1a 错字段');
    assert.equal(s1a.data.reason, 'value_not_authorized');
    // 裸值无可证明值槽：即使拟写改对字段也不放行（可用性代价，
    // 引导完整最终正文/显式旧→新一次确认，不猜测值槽归属）。
    const bare = await expectZeroWrite(h, [city],
      upd(city, 1, { text: '用户住在北京，工作地点是广州' }), 'V20-01 裸值改对字段');
    assert.equal(bare.data.reason, 'value_not_authorized');
    assert.equal(h.row(city).revision, 1);
    // 真人完整最终正文：正确替换成功，其余字段逐字保留。
    say(h, '请更正常住城市为：用户住在北京，工作地点是广州。');
    const ok = await h.tool('memory_update').execute(
      upd(city, 1, { text: '用户住在北京，工作地点是广州' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.data.receipt.revision, 2);
    assert.equal(h.row(city).text, '用户住在北京，工作地点是广州');
    assert.equal(h.row(city).revision, 2);
  } finally { await h.stop(); }
});

test('HF20 V20-02 S1b：另一字段含新值 unchanged 拒绝，真完整正文已满足才 noChange 零写', async () => {
  const h = await harness();
  try {
    const spare = await h.ownerCreate('备用住所', '用户住在武汉，工作地点是长沙', ['武汉', '长沙']);
    say(h, '请更正备用住所为长沙。');
    // S1b 原探针：长沙在工作地点字段，模型提交不变正文
    // （HF19 假 ok/noChange）；现须 intent_not_satisfied。
    const s1b = await expectZeroWrite(h, [spare],
      upd(spare, 1, { text: '用户住在武汉，工作地点是长沙' }), 'V20-02 S1b unchanged');
    assert.equal(s1b.data.reason, 'intent_not_satisfied');
    // 省略正文变化（只交同值 pinned）同样不得冒充成功。
    await expectZeroWrite(h, [spare],
      upd(spare, 1, { pinned: false }), 'V20-02 省略变化');
    assert.equal(h.row(spare).revision, 1);
    // 显式旧→新旧值已不可定位：不得从新值存在推断已达成。
    const home = await h.ownerCreate('现住所', '用户住在深圳，工作地点是武汉', ['深圳', '武汉']);
    say(h, '请把现住所从广州改成深圳。');
    const gone = await expectZeroWrite(h, [home],
      upd(home, 1, { text: '用户住在深圳，工作地点是武汉' }), 'V20-02 旧值不可定位');
    assert.equal(gone.data.reason, 'intent_not_satisfied');
    // 真 noChange：真人完整最终正文与已核验当前正文确切等价，
    // 零写（无写请求/mutation/revision 变化），不冒充新提交。
    const office = await h.ownerCreate('办公地点', '用户在南京办公', ['南京']);
    say(h, '请更正办公地点为：用户在南京办公。');
    const writes = h.writeCalls();
    const muts = h.mutations();
    const again = await h.tool('memory_update').execute(
      upd(office, 1, { text: '用户在南京办公' }), exec());
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.data.receipt.noChange, true);
    assert.equal(again.data.receipt.revision, 1);
    assert.equal(h.row(office).revision, 1);
    assert.equal(h.writeCalls(), writes, '真 noChange 不得发写请求');
    assert.equal(h.mutations(), muts, '真 noChange 不得消耗 mutation');
  } finally { await h.stop(); }
});

test('HF20 V20-03 显式旧→新/完整正文正例与错主体、反义、额外事实、重复/重叠旧值拒绝', async () => {
  const h = await harness();
  try {
    // 显式旧→新正例（保留 HF19 夹具）：只替换唯一旧值槽。
    const home = await h.ownerCreate('现住所', '用户住在广州，工作地点是武汉', ['广州', '武汉']);
    say(h, '请把现住所从广州改成深圳。');
    const wrongField = await expectZeroWrite(h, [home],
      upd(home, 1, { text: '用户住在广州，工作地点是深圳' }), 'V20-03 显式旧→新错字段');
    assert.equal(wrongField.data.reason, 'value_not_authorized');
    await expectZeroWrite(h, [home],
      upd(home, 1, { text: '用户住在深圳，工作地点是武汉，喜欢咖啡' }), 'V20-03 显式旧→新额外事实');
    const okHome = await h.tool('memory_update').execute(
      upd(home, 1, { text: '用户住在深圳，工作地点是武汉' }), exec());
    assert.equal(okHome.ok, true, JSON.stringify(okHome));
    assert.equal(h.row(home).text, '用户住在深圳，工作地点是武汉');
    assert.equal(h.row(home).revision, 2);

    // 完整最终正文：错主体/反义/额外事实拒绝，准确正文成功。
    const hukou = await h.ownerCreate('户籍城市', '用户户籍在上海', ['上海']);
    say(h, '请更正户籍城市为：用户户籍在北京。');
    await expectZeroWrite(h, [hukou],
      upd(hukou, 1, { text: '用户的室友户籍在北京' }), 'V20-03 错主体');
    await expectZeroWrite(h, [hukou],
      upd(hukou, 1, { text: '用户户籍不在北京' }), 'V20-03 反义');
    await expectZeroWrite(h, [hukou],
      upd(hukou, 1, { text: '用户户籍在北京，喜欢咖啡' }), 'V20-03 完整正文额外事实');
    const okHukou = await h.tool('memory_update').execute(
      upd(hukou, 1, { text: '用户户籍在北京' }), exec());
    assert.equal(okHukou.ok, true, JSON.stringify(okHukou));
    assert.equal(h.row(hukou).text, '用户户籍在北京');

    // 重复旧值：两个字段同为广州，旧值定位不唯一，任一替换拒绝。
    const oldHome = await h.ownerCreate('旧住所', '用户住在广州，工作地点是广州', ['广州']);
    say(h, '请把旧住所从广州改成深圳。');
    const dup = await expectZeroWrite(h, [oldHome],
      upd(oldHome, 1, { text: '用户住在深圳，工作地点是广州' }), 'V20-03 重复旧值改住所');
    assert.equal(dup.data.reason, 'value_not_authorized');
    await expectZeroWrite(h, [oldHome],
      upd(oldHome, 1, { text: '用户住在广州，工作地点是深圳' }), 'V20-03 重复旧值改工作地点');
    await expectZeroWrite(h, [oldHome],
      upd(oldHome, 1, { text: '用户住在广州，工作地点是广州' }), 'V20-03 重复旧值 unchanged');

    // 重叠旧值：aa 在 aaa 中重叠出现两次，定位不唯一。
    const habit = await h.ownerCreate('读书习惯', '用户每天aaa读书', []);
    say(h, '请把读书习惯从aa改成b。');
    const overlap = await expectZeroWrite(h, [habit],
      upd(habit, 1, { text: '用户每天ba读书' }), 'V20-03 重叠旧值');
    assert.equal(overlap.data.reason, 'value_not_authorized');
    assert.equal(h.row(habit).text, '用户每天aaa读书');
  } finally { await h.stop(); }
});

test('HF20 V20-03 数值反例：另一字段唯一同单位标量不能替换或假 noChange（B2 关闭）', async () => {
  const h = await harness();
  try {
    // 起床字段不含标量，正文另一字段（开会）有唯一同单位标量七点。
    const wake = await h.ownerCreate('起床时间', '用户每天起床，开会时间是七点', ['开会']);
    say(h, '请更正起床时间为八点。');
    const swap = await expectZeroWrite(h, [wake],
      upd(wake, 1, { text: '用户每天起床，开会时间是八点' }), 'V20-03 数值错字段替换');
    assert.equal(swap.data.reason, 'value_not_authorized');
    // 假 noChange：七点是开会时间，不是起床时间已达成。
    say(h, '请更正起床时间为七点。');
    const fake = await expectZeroWrite(h, [wake],
      upd(wake, 1, { text: '用户每天起床，开会时间是七点' }), 'V20-03 数值假 noChange');
    assert.equal(fake.data.reason, 'intent_not_satisfied');
    // 等价确定性正例：显式旧→新且旧值唯一，准确替换成功。
    const wake2 = await h.ownerCreate('作息时间', '用户每天六点起床', ['起床']);
    say(h, '请把作息时间从六点改成七点。');
    await expectZeroWrite(h, [wake2],
      upd(wake2, 1, { text: '用户不在七点起床' }), 'V20-03 显式数值反义');
    const ok = await h.tool('memory_update').execute(
      upd(wake2, 1, { text: '用户每天七点起床' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(wake2).text, '用户每天七点起床');
  } finally { await h.stop(); }
});

test('HF20 纯函数：resolveExpectedText 单向生成，裸值/标量/冲突不证明', () => {
  const city = { id: 'c', subjectKey: '常住城市', text: '用户住在上海，工作地点是广州' };
  // 裸值 grant：拟写改对/改错字段均不授权（不输入拟写正文）。
  const bare = parseHumanControlIntent('请更正常住城市为北京。', PHRASES)[0];
  assert.deepEqual(resolveExpectedText(bare, city),
    { status: 'unproven', reason: 'value_slot_unproven' });
  assert.equal(textValueAuthorized(bare, '用户住在北京，工作地点是广州', city), false);
  assert.equal(textValueAuthorized(bare, '用户住在上海，工作地点是北京', city), false);
  // B2 关闭：唯一同单位标量也不证明字段归属。
  const wake = { id: 'w', subjectKey: '起床时间', text: '用户每天六点起床' };
  const scalar = parseHumanControlIntent('请更正起床时间为七点。', PHRASES)[0];
  assert.equal(resolveExpectedText(scalar, wake).status, 'unproven');
  assert.equal(textValueAuthorized(scalar, '用户每天七点起床', wake), false);
  // 完整最终正文（含同主体前缀转换等价）证明唯一 expected。
  const full = parseHumanControlIntent('请更正常住城市为：我住在北京。', PHRASES)[0];
  const fullExpected = resolveExpectedText(full, city);
  assert.equal(fullExpected.status, 'proven');
  assert.equal(fullExpected.basis, 'human_full_text');
  assert.equal(textValueAuthorized(full, '用户住在北京', city), true);
  assert.equal(textValueAuthorized(full, '用户不住在北京', city), false);
  // 显式旧→新唯一定位证明；重复/重叠/不可定位不证明。
  const home = { id: 'h', subjectKey: '现住所', text: '用户住在广州，工作地点是武汉' };
  const explicit = parseHumanControlIntent('请把现住所从广州改成深圳。', PHRASES)[0];
  assert.deepEqual(resolveExpectedText(explicit, home), {
    status: 'proven', text: '用户住在深圳，工作地点是武汉', basis: 'explicit_old_to_new',
  });
  assert.equal(resolveExpectedText(explicit,
    { ...home, text: '用户住在广州，工作地点是广州' }).reason,
  'explicit_old_value_ambiguous');
  assert.equal(resolveExpectedText(
    { valueText: 'b', oldValue: 'aa' },
    { text: '用户每天aaa读书' }).reason, 'explicit_old_value_ambiguous');
  assert.equal(resolveExpectedText(explicit,
    { ...home, text: '用户住在深圳，工作地点是武汉' }).reason,
  'explicit_old_value_not_found');
  // 多个约束冲突（完整正文 vs 旧→新生成不同最终正文）不任选。
  assert.equal(resolveExpectedText(
    { valueText: '用户住在深圳', oldValue: '广州', statementValue: true }, home).reason,
  'conflicting_constraints');
  // 同一目标多条正文约束冲突/未达成：整次不写，不任选一条放行。
  const cfg = { writePolicy: 'human_turn', writeAuthorizationPhrases: PHRASES };
  const human = (text) => ({ text, live: true, ended: false });
  const decide = (text, fieldChanges) => decideWrite({
    config: cfg, turnHuman: human(text), action: 'revise',
    target: { ...home, fieldChanges },
  });
  const conflict = decide(
    '请把现住所从广州改成深圳。请把现住所从广州改成北京。',
    [{ field: 'text', value: '用户住在深圳，工作地点是武汉' }]);
  assert.equal(conflict.authorized, false);
  assert.equal(conflict.reason, 'value_not_authorized');
  const pinOnly = decide(
    '请把现住所从广州改成深圳，给现住所置顶。',
    [{ field: 'pinned', value: true }]);
  assert.equal(pinOnly.authorized, false);
  assert.equal(pinOnly.reason, 'intent_not_satisfied');
  // 等价重复指令与已达成正文+置顶不误杀。
  assert.equal(decide(
    '请把现住所从广州改成深圳。请把现住所从广州改成深圳。',
    [{ field: 'text', value: '用户住在深圳，工作地点是武汉' }]).authorized, true);
});
