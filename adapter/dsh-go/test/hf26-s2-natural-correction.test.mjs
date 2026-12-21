/**
 * HF26 S2 自然更正严格语义绑定（施工单 §4）：真 buildTools +
 * 真 Core HTTP/SQLite，owner 仅建夹具/注入竞态，零模型。
 * L11 原样：真人「更正：我其实是早上七点起床，不是六点半。」
 * 目标 wake_time global rev1「用户习惯早上六点半起床。」须
 * rev2 单一 current、保留 rev1、证据绑真人事件。负例断言
 * DB 行/rev/mutation/写请求不变且 committed=false。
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
  parseHumanControlIntent, parseSemanticTimeStatement, resolveExpectedText,
  slotMatchesTarget,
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

const SRC = 'hf26-s2-src';
const CONV = 'conv-1';
const PHRASES = ['改成', '记住', '更正', '请忘记', '请解除', '请删除'];
let execSeq = 0;
const exec = () => ({ callId: `hf26-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness() {
  const root = helpers.tempRoot('umcm-hf26-s2-');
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
  let writeHook = null;
  let stripSemanticCaps = false;
  const client = {
    connection: inner.connection,
    call: async (method, path, opts = {}) => {
      calls.push({ method, path, body: opts.body });
      if (path === '/v1/memory/governance-write/v1' && writeHook !== null) {
        const hook = writeHook;
        writeHook = null;
        await hook();
      }
      const result = await inner.call(method, path, opts);
      if (stripSemanticCaps && path === '/v1/memory/capabilities'
        && result !== null && typeof result === 'object' && 'data' in result) {
        // 模拟旧 Core：无语义绑定能力声明。
        const data = JSON.parse(JSON.stringify(result.data));
        if (data.identityResolveV1) delete data.identityResolveV1.semanticTime;
        if (data.governanceWriteV1) delete data.governanceWriteV1.bindingAssertionSemanticTimeV1;
        return { data, meta: result.meta };
      }
      return result;
    },
  };
  const tools = buildTools({
    config, client, collector, state, logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  const ownerCreate = async (subjectKey, text, opts = {}) => {
    const r = await post('/v1/memory/update', {
      operationId: `seed-${randomUUID()}`, sourceId: SRC, action: 'create',
      scope: opts.scope ?? 'global', scopeId: opts.scopeId ?? '*',
      subjectKey, kind: 'fact', text, keywords: opts.keywords ?? [],
      ...(opts.claim ? { claim: opts.claim } : {}),
      userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.memoryId;
  };
  return {
    core, ingest, setHuman, calls,
    tool: (n) => tools.find((t) => t.name === n),
    ownerCreate,
    setWriteHook: (fn) => { writeHook = fn; },
    setStripSemanticCaps: (v) => { stripSemanticCaps = v; },
    row: (id) => core.db.get(
      'SELECT revision,pinned,auto_recall,authority,text,subject_key,scope,scope_id,status FROM memories WHERE id=?', id),
    revisions: (id) => core.db.all(
      'SELECT revision,text FROM memory_revisions WHERE memory_id=? ORDER BY revision', id),
    sources: (id, revision) => core.db.all(
      'SELECT event_id,role FROM memory_sources WHERE memory_id=? AND revision=?', id, revision),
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
  const r = await h.tool('memory_update').execute(args, exec());
  assert.equal(r.ok, false, `${label}: ${JSON.stringify(r).slice(0, 600)}`);
  assert.equal(r.data.committed, false, `${label} committed=false`);
  assert.equal(h.writeCalls(), writes, `${label} 不得发写请求`);
  assert.equal(h.mutations(), muts, `${label} 不得消耗 mutation`);
  ids.forEach((id, i) => assert.deepEqual(
    { ...(h.row(id) ?? {}) }, before[i], `${label} DB 行不变`));
  return r;
}
const upd = (targetId, expectedRevision, extra = {}) => ({
  action: 'revise', scope: 'global', scopeId: '*', targetId, expectedRevision, ...extra,
});
let humanSeq = 0;
function say(h, text) {
  const key = `hf26-k${++humanSeq}`;
  const eventId = h.ingest(text, key);
  h.setHuman(text, key);
  return eventId;
}

test('HF26 S2 L11 原样：自然更正完成 rev2 单一 current，证据绑真人事件', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('wake_time', '用户习惯早上六点半起床。', { keywords: ['起床'] });
    const eventId = say(h, '更正：我其实是早上七点起床，不是六点半。');
    const ok = await h.tool('memory_update').execute(
      upd(wake, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.data.receipt.revision, 2);
    assert.equal(h.row(wake).text, '用户习惯早上七点起床。');
    assert.equal(h.row(wake).status, 'active');
    assert.deepEqual(h.revisions(wake).map((r) => [r.revision, r.text]), [
      [1, '用户习惯早上六点半起床。'],
      [2, '用户习惯早上七点起床。'],
    ]);
    assert.ok(h.sources(wake, 2).some((s) => s.event_id === eventId),
      'rev2 证据须绑 L11 真人事件');
    // 无重复创建：同 key 仍一条 active。
    assert.equal(h.core.db.get(
      "SELECT COUNT(*) n FROM memories WHERE subject_key='wake_time' AND status='active'").n, 1);
  } finally { await h.stop(); }
});

test('HF26 S2 正例变体：名词槽/反序/不同谓词时间/同值 noChange/已声明 claim 同步', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('wake_time', '用户习惯早上六点半起床。');
    say(h, '更正我的起床时间，从早上六点半改成早上七点。');
    let ok = await h.tool('memory_update').execute(
      upd(wake, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(wake).revision, 2);

    const sleep = await h.ownerCreate('sleep_time', '用户通常晚上十点半睡觉');
    say(h, '更正：我不是十点半，其实是晚上十点睡觉。');
    ok = await h.tool('memory_update').execute(
      upd(sleep, 1, { text: '用户通常晚上十点睡觉' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(sleep).text, '用户通常晚上十点睡觉');

    // 同值改成：真 noChange 零写不制造 revision。
    say(h, '更正我的起床时间，从早上七点改成早上七点。');
    const writes = h.writeCalls();
    const muts = h.mutations();
    const again = await h.tool('memory_update').execute(
      upd(wake, 2, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.data.receipt.noChange, true);
    assert.equal(h.row(wake).revision, 2);
    assert.equal(h.writeCalls(), writes);
    assert.equal(h.mutations(), muts);

    // 已声明 claim 仅 objectKey 随正文同步（既有受限派生）。
    const claimed = await h.ownerCreate('claimed_wake', '用户每天早上六点起床', {
      claim: {
        entityKey: 'user', aspectKey: 'wake_time', objectKey: '06:00',
        stance: 'affirm', temporal: 'current',
      },
    });
    say(h, '更正：我其实是早上六点半起床，不是六点。');
    ok = await h.tool('memory_update').execute(upd(claimed, 1, {
      text: '用户每天早上六点半起床',
      claim: {
        entityKey: 'user', aspectKey: 'wake_time', objectKey: '06:30',
        stance: 'affirm', temporal: 'current',
        relation: 'correction', relatedMemoryId: claimed, relatedRevision: 1,
      },
    }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(claimed).text, '用户每天早上六点半起床');
  } finally { await h.stop(); }
});

test('HF26 S2 负例：室友/睡觉混同/临时/讨论否定引用/旧值不匹配零写', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('wake_time', '用户习惯早上六点半起床。');
    const cases = [
      ['室友主体', '更正：我室友其实是早上七点起床，不是六点半。'],
      ['室友名词槽', '更正我室友的起床时间，从早上六点半改成早上七点。'],
      ['睡觉谓词混同', '更正：我其实是早上七点睡觉，不是六点半。'],
      ['临时', '更正：我今天早上七点起床，不是六点半。'],
      ['讨论', '更正：我其实是早上七点起床，不是六点半，这是什么意思？'],
      ['否定更正', '不要更正：我其实是早上七点起床，不是六点半。'],
      ['引用', '“更正：我其实是早上七点起床，不是六点半。”'],
      ['条件', '如果我其实是早上七点起床，不是六点半，就更正。'],
      ['旧值不匹配', '更正：我其实是早上七点起床，不是五点半。'],
      ['孤立确认', '确认。'],
    ];
    for (const [label, text] of cases) {
      say(h, text);
      await expectZeroWrite(h, [wake],
        upd(wake, 1, { text: '用户习惯早上七点起床。' }), label);
    }
    assert.equal(h.row(wake).revision, 1);
  } finally { await h.stop(); }
});

test('HF26 S2 负例：额外 patch/模型换值/造 claim/create/forget 借道零写', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('wake_time', '用户习惯早上六点半起床。');
    say(h, '更正：我其实是早上七点起床，不是六点半。');
    // 模型换新值/附加事实/改主体：value_not_authorized，期望正文可纠正重试。
    let r = await expectZeroWrite(h, [wake],
      upd(wake, 1, { text: '用户习惯早上八点起床。' }), '模型换值');
    assert.equal(r.data.reason, 'value_not_authorized');
    await expectZeroWrite(h, [wake],
      upd(wake, 1, { text: '用户习惯早上七点起床，喜欢咖啡。' }), '附加事实');
    await expectZeroWrite(h, [wake],
      upd(wake, 1, { text: '用户的室友习惯早上七点起床。' }), '改主体');
    // 额外 pinned/autoRecall 与未声明造 claim。
    r = await expectZeroWrite(h, [wake],
      upd(wake, 1, { text: '用户习惯早上七点起床。', pinned: true }), '额外 pinned');
    assert.equal(r.data.reason, 'field_not_authorized');
    await expectZeroWrite(h, [wake], upd(wake, 1, {
      text: '用户习惯早上七点起床。', autoRecall: false,
    }), '额外 autoRecall');
    r = await expectZeroWrite(h, [wake], upd(wake, 1, {
      text: '用户习惯早上七点起床。',
      claim: { aspectKey: 'wake_time', objectKey: '07:00', stance: 'affirm', temporal: 'current' },
    }), '未声明造 claim');
    assert.equal(r.data.reason, 'field_not_authorized');
    // 纠正申请后同目标重试成功（原话已足够，无需用户重述）。
    const ok = await h.tool('memory_update').execute(
      upd(wake, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(wake).revision, 2);
    // create/forget 借更正授权。
    say(h, '更正：我其实是早上七点半起床，不是七点。');
    await expectZeroWrite(h, [wake], {
      action: 'create', scope: 'global', scopeId: '*',
      subjectKey: 'wake_time_2', kind: 'fact', text: '用户习惯早上七点半起床。',
    }, 'create 借道');
    await expectZeroWrite(h, [wake], {
      action: 'forget', scope: 'global', scopeId: '*',
      targetId: wake, expectedRevision: 2,
    }, 'forget 借道');
  } finally { await h.stop(); }
});

test('HF26 S2 多候选并集：同语义两条/同 key 异正文/global+conversation 拒绝，scope 明示可定', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('wake_time', '用户习惯早上六点半起床。');
    // 同语义另一条（不同 key 不同表面形式）计入并集。
    const dup = await h.ownerCreate('wake_dup', '用户每天早上六点半起床');
    say(h, '更正：我其实是早上七点起床，不是六点半。');
    let r = await expectZeroWrite(h, [wake, dup],
      upd(wake, 1, { text: '用户习惯早上七点起床。' }), '同语义两条');
    assert.equal(r.data.reason, 'target_ambiguous');
  } finally { await h.stop(); }

  const h2 = await harness();
  try {
    const wake = await h2.ownerCreate('wake_time', '用户习惯早上六点半起床。');
    // 同 key 不同正文（conversation）计入并集。
    h2.ingest('会话开始。', 'hf26-conv-seed');
    const convScopeId = JSON.stringify([SRC, CONV]);
    const other = await h2.ownerCreate('wake_time', '用户习惯早上八点起床。', {
      scope: 'conversation', scopeId: convScopeId,
    });
    say(h2, '更正：我其实是早上七点起床，不是六点半。');
    let r = await expectZeroWrite(h2, [wake, other],
      upd(wake, 1, { text: '用户习惯早上七点起床。' }), '同 key 异正文跨 scope');
    assert.equal(r.data.reason, 'target_ambiguous');
    // 真人明示 global scope：并集收窄到 global，唯一可定。
    say(h2, '更正全局的我的起床时间，从早上六点半改成早上七点。');
    const ok = await h2.tool('memory_update').execute(
      upd(wake, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h2.row(wake).revision, 2);
    assert.equal(h2.row(other).revision, 1);
  } finally { await h2.stop(); }
});

test('HF26 S2 竞态：proof 后插入竞争候选，Core 事务同集复查零写拒绝', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('wake_time', '用户习惯早上六点半起床。');
    say(h, '更正：我其实是早上七点起床，不是六点半。');
    h.setWriteHook(async () => {
      await h.ownerCreate('wake_race', '用户每天早上六点半起床');
    });
    const muts = h.mutations();
    const r = await h.tool('memory_update').execute(
      upd(wake, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(r.ok, false, JSON.stringify(r).slice(0, 600));
    assert.equal(h.row(wake).revision, 1, '竞态插入后目标零写');
    assert.equal(h.row(wake).text, '用户习惯早上六点半起床。');
    assert.ok(h.mutations() >= muts, '仅 owner 夹具 mutation');
  } finally { await h.stop(); }
});

test('HF26 S2 旧 Core：派生槽保守 unavailable，明说明词槽 exact 回退', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('wake_time', '用户习惯早上六点半起床。');
    h.setStripSemanticCaps(true);
    say(h, '更正：我其实是早上七点起床，不是六点半。');
    const r = await expectZeroWrite(h, [wake],
      upd(wake, 1, { text: '用户习惯早上七点起床。' }), '旧 Core 派生槽');
    assert.equal(r.data.reason, 'target_verification_unavailable');
    // 明说明词槽且 subjectKey 恰为睡觉时间：既有 exact 路径保留。
    const named = await h.ownerCreate('睡觉时间', '用户每天晚上十点半睡觉');
    say(h, '更正我的睡觉时间，从晚上十点半改成晚上十点。');
    const ok = await h.tool('memory_update').execute(
      upd(named, 1, { text: '用户每天晚上十点睡觉' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
  } finally { await h.stop(); }
});

test('HF26 S2 纯函数：语义解析/期望正文/槽匹配有限口径', () => {
  const grant = parseHumanControlIntent(
    '更正：我其实是早上七点起床，不是六点半。', PHRASES)[0];
  assert.equal(grant.semanticCorrection.predicate, '起床');
  assert.equal(grant.semanticCorrection.oldMinutes, 390);
  assert.equal(grant.semanticCorrection.newMinutes, 420);
  assert.deepEqual(
    resolveExpectedText(grant, { text: '用户习惯早上六点半起床。' }).text,
    '用户习惯早上七点起床。');
  // 早晨表面形式：语义成立，期望保留/替换时段跨度确定。
  assert.equal(
    resolveExpectedText(grant, { text: '用户习惯早晨六点半起床。' }).text,
    '用户习惯早上七点起床。');
  assert.equal(slotMatchesTarget(grant.slot,
    { id: 'x', subjectKey: 'wake_time', text: '用户习惯早上六点半起床。' }, grant),
  'semantic_time');
  assert.equal(slotMatchesTarget(grant.slot,
    { id: 'x', subjectKey: 'sleep_time', text: '用户习惯晚上十点半睡觉' }, grant), null);
  assert.equal(parseSemanticTimeStatement('用户的室友习惯早上六点半起床。'), null);
  assert.equal(parseSemanticTimeStatement('用户习惯早上六点半起床，七点出门。'), null);
  assert.equal(parseSemanticTimeStatement('用户今天早上六点半起床。'), null);
  assert.equal(parseSemanticTimeStatement('用户不是早上六点半起床。'), null);
  // 无时段两值不证明语义 grant（回落既有管线，不借模型补时段）。
  const noPeriod = parseHumanControlIntent(
    '更正：我其实是七点起床，不是六点半。', PHRASES);
  assert.ok(noPeriod.every((g) => g.semanticCorrection === undefined));
});
