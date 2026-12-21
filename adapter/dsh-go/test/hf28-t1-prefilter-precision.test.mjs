/**
 * HF28 T1 候选预筛精度（施工单 §3.4 T1-01..T1-09；T1-10 性能
 * 对照在证据包 bench 脚本）：真 buildTools + 真 Core HTTP/SQLite，
 * 业务数据经正式 owner HTTP 创建，零模型。HF28 预筛 =
 * subject_key=? OR (text LIKE %谓词% AND ltrim(text, JS_TRIM_CHARS)
 * 以用户/我开头)，JS_TRIM_CHARS 为 ECMAScript trim 25 字符集
 * 绑定参数；RAW_LIMIT=51、strict/broad 分类、同 key 并集、
 * 抑制、ID 去重不变。T1-04 属性部分直调 dist resolver +
 * 合成行（注明），其余走真 HTTP/Adapter。拒绝例读回
 * 行/revision/mutation/control 与写请求计数确认零业务写入。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { CoreClient } from '../lib/core-client.js';
import { parseSemanticTimeStatement } from '../lib/authz.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);
const helpers = req(join(APP, 'dist/tests/helpers.js'));
const { ingestBatch } = req(join(APP, 'dist/src/core/ingest.js'));
const { parseBatch } = req(join(APP, 'dist/src/contracts/events.js'));
const { createHttpServer } = req(join(APP, 'dist/src/transport/http.js'));
const { Logger } = req(join(APP, 'dist/src/runtime/logger.js'));
const runtimeCfg = req(join(APP, 'dist/src/runtime/config.js'));
const { randomUUID } = req('node:crypto');

const SRC = 'hf28-t1-src';
const CONV = 'conv-1';
const PHRASES = ['改成', '记住', '更正', '请忘记', '请解除', '请删除'];
const WAKE = '用户习惯早上六点半起床。';
const SEMANTIC = {
  subject: 'self', predicate: '起床', oldMinutes: 390, subjectKey: 'wake_time',
};
let execSeq = 0;
const exec = () => ({ callId: `hf28-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness() {
  const root = helpers.tempRoot('umcm-hf28-t1-');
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
  const ingest = (text, eventKey, conv = CONV) => {
    seq += 1;
    const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, conv, [
      helpers.envelope(SRC, conv, { eventKey, text, occurredAtMs: 1000 * seq }),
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
      userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.memoryId;
  };
  const ownerForget = async (targetId, opts = {}) => {
    const r = await post('/v1/memory/update', {
      operationId: `forget-${randomUUID()}`, sourceId: SRC, action: 'forget',
      scope: opts.scope ?? 'global', scopeId: opts.scopeId ?? '*',
      targetId, expectedRevision: opts.expectedRevision ?? 1,
      userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data;
  };
  const ownerProject = async (name) => {
    const r = await post('/v1/projects', {
      operationId: `proj-${randomUUID()}`, sourceId: SRC, action: 'create', name,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.projectId;
  };
  const ownerBind = async (projectId, conv = CONV) => {
    const r = await post('/v1/projects', {
      operationId: `bind-${randomUUID()}`, sourceId: SRC, action: 'bind', projectId,
      conversation: { sourceId: SRC, conversationId: conv }, userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
  };
  /** 真 HTTP identity-resolve（adapter caller，scope 可见性由服务端派生）。 */
  const resolve = async (opts = {}) => {
    const semantic = opts.semantic ?? SEMANTIC;
    const r = await post('/v1/memory/identity-resolve/v1', {
      protocolVersion: 1, slot: `我${semantic.predicate}时间`, mode: 'strict',
      semantic,
      ...(opts.scopeHint ? { scopeHint: opts.scopeHint } : {}),
      callerContext: {
        sourceId: SRC, conversationId: opts.conv ?? CONV,
        epoch: core.store.restoreEpoch(),
      },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.data;
  };
  const row = (id) => core.db.get(
    'SELECT revision,pinned,auto_recall,authority,text,subject_key,scope,scope_id,status FROM memories WHERE id=?', id);
  const snapshot = (ids) => ({
    rows: ids.map((id) => ({ ...(row(id) ?? {}) })),
    revisions: ids.map((id) => core.db.all(
      'SELECT revision,text FROM memory_revisions WHERE memory_id=? ORDER BY revision', id)),
    mutations: core.db.get('SELECT COUNT(*) n FROM mutations').n,
    controls: core.db.get('SELECT COUNT(*) n FROM memory_controls').n,
    writeCalls: calls.filter((c) => c.method === 'POST'
      && ['/v1/memory/update', '/v1/memory/governance-write/v1'].includes(c.path)).length,
  });
  return {
    core, ingest, setHuman, calls, post, secrets, resolve, snapshot, row,
    tool: (n) => tools.find((t) => t.name === n),
    ownerCreate, ownerForget, ownerProject, ownerBind,
    setWriteHook: (fn) => { writeHook = fn; },
    setStripSemanticCaps: (v) => { stripSemanticCaps = v; },
    revisions: (id) => core.db.all(
      'SELECT revision,text FROM memory_revisions WHERE memory_id=? ORDER BY revision', id),
    sources: (id, revision) => core.db.all(
      'SELECT event_id,role FROM memory_sources WHERE memory_id=? AND revision=?', id, revision),
    stop: async () => {
      await new Promise((r) => server.close(() => r()));
      core.close();
      helpers.removeRoot(root);
    },
  };
}

let humanSeq = 0;
function say(h, text) {
  const key = `hf28-k${++humanSeq}`;
  const eventId = h.ingest(text, key);
  h.setHuman(text, key);
  return eventId;
}
const upd = (targetId, expectedRevision, extra = {}) => ({
  action: 'revise', scope: 'global', scopeId: '*', targetId, expectedRevision, ...extra,
});
const CORRECT = '更正：我其实是早上七点起床，不是六点半。';

/** 拒绝例：回执失败 + 相关行/revision/mutation/control/写请求全不变。 */
async function expectZeroWrite(h, ids, args, label) {
  const before = h.snapshot(ids);
  const r = await h.tool('memory_update').execute(args, exec());
  assert.equal(r.ok, false, `${label}: ${JSON.stringify(r).slice(0, 600)}`);
  assert.equal(r.data.committed, false, `${label} committed=false`);
  assert.deepEqual(h.snapshot(ids), before, `${label} 零业务写入`);
  return r;
}

const { DatabaseSync } = req('node:sqlite');
const { resolveSemanticTimeIdentity } = req(
  join(APP, 'dist/src/core/identity-resolve.js'));
/** ECMAScript WhiteSpace+LineTerminator 25 字符（施工单 §3.2）。 */
const TRIM_CPS = [
  0x0009, 0x000A, 0x000B, 0x000C, 0x000D, 0x0020, 0x00A0, 0x1680,
  0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200A, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000,
  0xFEFF,
];
const TRIM_CHARS = TRIM_CPS.map((cp) => String.fromCodePoint(cp));
const JS_TRIM = TRIM_CHARS.join('');
const NON_TRIM = ['\u0085', '\u180E', '\u200B', '\u2060'];
async function addUnrelated(h, n, tag = 'u') {
  for (let i = 0; i < n; i += 1) {
    await h.ownerCreate(`${tag}_${i}`, `记录${i}：室友早上六点半起床。`);
  }
}
async function addSelfFiller(h, n, tag = 's', opts = {}) {
  for (let i = 0; i < n; i += 1) {
    await h.ownerCreate(`${tag}_${i}`, `用户记录${i}：室友早上六点半起床。`, opts);
  }
}

test('HF28 T1-01 1目标+49/50/100无关非本人开头同谓词项：均唯一成功 rev2', async () => {
  for (const n of [49, 50, 100]) {
    const h = await harness();
    try {
      const a = await h.ownerCreate('wake_time', WAKE, { keywords: ['起床'] });
      await addUnrelated(h, n);
      const res = await h.resolve();
      assert.equal(res.status, 'unique', `n=${n}: ${JSON.stringify(res)}`);
      assert.equal(res.candidateCount, 1, `n=${n}`);
      assert.equal(res.target.id, a, `n=${n}`);
      const eventId = say(h, CORRECT);
      const ok = await h.tool('memory_update').execute(
        upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
      assert.equal(ok.ok, true, `n=${n}: ${JSON.stringify(ok)}`);
      assert.equal(ok.data.receipt.revision, 2, `n=${n}`);
      assert.deepEqual(h.revisions(a).map((r) => [r.revision, r.text]), [
        [1, WAKE], [2, '用户习惯早上七点起床。'],
      ], `n=${n} 旧 rev 保留`);
      assert.ok(h.sources(a, 2).some((s) => s.event_id === eventId),
        `n=${n} rev2 来源为当轮输入`);
    } finally { await h.stop(); }
  }
});

test('HF28 T1-02 50无关+同义竞争者（空格/Unicode混合前导）：ambiguous/2 零写', async () => {
  for (const [label, prefix] of [
    ['普通空格', '  '],
    ['Unicode混合', '\u00A0\u3000\t\uFEFF '],
    ['我开头竞争者', '\u2003'],
  ]) {
    const h = await harness();
    try {
      const a = await h.ownerCreate('wake_time', WAKE);
      await addUnrelated(h, 50);
      const compText = label === '我开头竞争者'
        ? `${prefix}我习惯早上六点半起床。` : `${prefix}${WAKE}`;
      const b = await h.ownerCreate('wake_duplicate', compText);
      assert.equal(parseSemanticTimeStatement(compText)?.minutes, 390, label);
      const res = await h.resolve();
      assert.equal(res.status, 'ambiguous', `${label}: ${JSON.stringify(res)}`);
      assert.equal(res.candidateCount, 2, label);
      say(h, CORRECT);
      const r = await expectZeroWrite(h, [a, b],
        upd(a, 1, { text: '用户习惯早上七点起床。' }), `T1-02 ${label}`);
      assert.equal(r.data.reason, 'target_ambiguous', label);
      assert.equal(h.row(a).revision, 1, label);
      assert.equal(h.row(b).revision, 1, label);
    } finally { await h.stop(); }
  }
});

test('HF28 T1-03 25 trim 字符单字前导竞争者逐个纳入；混合前导零写拒绝', async () => {
  for (const cp of TRIM_CPS) {
    const ch = String.fromCodePoint(cp);
    const h = await harness();
    try {
      await h.ownerCreate('wake_time', WAKE);
      await h.ownerCreate('wake_duplicate', `${ch}${WAKE}`);
      assert.equal(parseSemanticTimeStatement(`${ch}${WAKE}`)?.minutes, 390,
        `U+${cp.toString(16)} parser 前提`);
      const res = await h.resolve();
      assert.equal(res.status, 'ambiguous',
        `U+${cp.toString(16).toUpperCase()}: ${JSON.stringify(res)}`);
      assert.equal(res.candidateCount, 2, `U+${cp.toString(16)}`);
    } finally { await h.stop(); }
  }
  // 全部 25 字符混合前导 + 50 无关：仍 ambiguous/2 且零写。
  const h = await harness();
  try {
    const a = await h.ownerCreate('wake_time', WAKE);
    await addUnrelated(h, 50);
    const b = await h.ownerCreate('wake_duplicate', `${JS_TRIM}${WAKE}`);
    const res = await h.resolve();
    assert.equal(res.status, 'ambiguous', JSON.stringify(res));
    assert.equal(res.candidateCount, 2);
    say(h, CORRECT);
    await expectZeroWrite(h, [a, b],
      upd(a, 1, { text: '用户习惯早上七点起床。' }), 'T1-03 全集混合前导');
  } finally { await h.stop(); }
});

test('HF28 T1-03b 非 trim 对照 U+0085/U+180E/U+200B/U+2060：按现有 grammar 不计入', async () => {
  const h = await harness();
  try {
    const a = await h.ownerCreate('wake_time', WAKE);
    await addUnrelated(h, 50);
    for (let i = 0; i < NON_TRIM.length; i += 1) {
      const text = `${NON_TRIM[i]}${WAKE}`;
      assert.equal(parseSemanticTimeStatement(text), null,
        `non-trim ${i} parser 不成立前提`);
      await h.ownerCreate(`nontrim_${i}`, text);
    }
    const res = await h.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.candidateCount, 1);
    assert.equal(res.target.id, a);
    say(h, CORRECT);
    const ok = await h.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(a).revision, 2);
  } finally { await h.stop(); }
  // 非 trim 前导的同 key 目标本身：同 key 并入但非 strict 合格，
  // not_found/1 不冒充目标（同 key 分支不受 ltrim 限制）。
  const h2 = await harness();
  try {
    await h2.ownerCreate('wake_time', `\u200B${WAKE}`);
    const res = await h2.resolve();
    assert.equal(res.status, 'not_found', JSON.stringify(res));
    assert.equal(res.candidateCount, 1);
  } finally { await h2.stop(); }
});

test('HF28 T1-04 属性：全 Unicode trim 集合、SQLite ltrim 与 trimStart 等价、随机前导不漏候选', async () => {
  // (a) 枚举全部 codepoint：JS trim 集合 == 25 字符集合。
  const actual = [];
  for (let cp = 0; cp <= 0x10FFFF; cp += 1) {
    if (String.fromCodePoint(cp).trim() === '') actual.push(cp);
  }
  assert.deepEqual(actual, TRIM_CPS, 'ECMAScript trim 集合须恰为 25 字符');
  // (b) SQLite ltrim(text, JS_TRIM) == JS trimStart：单字、非 trim、
  // 种子随机组合（长度 0..8）× 用户/我/非本人开头。
  const db = new DatabaseSync(':memory:');
  try {
    const q = db.prepare('SELECT ltrim(?, ?) AS v');
    let seed = 0x2F6E2B1;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF;
      return seed / 0x7FFFFFFF;
    };
    const samples = [...TRIM_CHARS, ...NON_TRIM, '', '记录', '室友'];
    for (let i = 0; i < 300; i += 1) {
      const len = Math.floor(rnd() * 9);
      let p = '';
      for (let j = 0; j < len; j += 1) {
        p += TRIM_CHARS[Math.floor(rnd() * TRIM_CHARS.length)];
      }
      if (rnd() < 0.2) p += NON_TRIM[Math.floor(rnd() * NON_TRIM.length)];
      samples.push(p);
    }
    for (const prefix of samples) {
      for (const body of [WAKE, '我习惯早上六点半起床。', '记录：室友早上六点半起床。']) {
        const text = prefix + body;
        assert.equal(q.get(text, JS_TRIM).v, text.trimStart(),
          `ltrim/trimStart 不一致: ${JSON.stringify(prefix)}`);
      }
    }
  } finally { db.close(); }
  // (c) 产品 resolver（dist 直调，合成行直插、注明）+ 60 无关背景：
  // 随机 trim 前导 × strict 用户/我、名词槽、broad 尾句竞争者
  // 恒 ambiguous/2（预筛不漏）；非本人/非 trim 前导恒 unique。
  const h = await harness();
  try {
    const insert = (id, key, text) => h.core.db.run(
      `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,
        keywords_json,status,evidence,revision,authority,created_ms,updated_ms)
       VALUES(?,'global','*','fact',?,?,'[]','active','explicit',1,
        'user_confirmed',1,1)`, id, key, text);
    insert('tgt', 'wake_time', WAKE);
    for (let i = 0; i < 60; i += 1) {
      insert(`u${i}`, `u_${i}`, `记录${i}：室友早上六点半起床。`);
    }
    const resolveDirect = () => resolveSemanticTimeIdentity(
      h.core.db, h.core.store, { semantic: SEMANTIC });
    assert.equal(resolveDirect().status, 'unique', '60 无关背景唯一');
    const forms = [
      WAKE, '我习惯早上六点半起床。', '用户起床时间是早上六点半',
      '我的起床时间是早上六点半。', '用户习惯早上六点半起床，七点出门。',
      '我每天早上六点半起床跑步。',
    ];
    let seed = 0x51AB3;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF;
      return seed / 0x7FFFFFFF;
    };
    let cases = 0;
    for (let i = 0; i < 120; i += 1) {
      const len = Math.floor(rnd() * 7);
      let prefix = '';
      for (let j = 0; j < len; j += 1) {
        prefix += TRIM_CHARS[Math.floor(rnd() * TRIM_CHARS.length)];
      }
      const form = forms[Math.floor(rnd() * forms.length)];
      insert('comp', 'wake_comp', prefix + form);
      const res = resolveDirect();
      assert.equal(res.status, 'ambiguous',
        `case ${i} prefix=${JSON.stringify(prefix)} form=${form}: ${JSON.stringify(res)}`);
      assert.equal(res.candidateCount, 2, `case ${i}`);
      h.core.db.run("DELETE FROM memories WHERE id='comp'");
      cases += 1;
    }
    for (const prefix of [...NON_TRIM, '记录：', '室友']) {
      insert('comp', 'wake_comp', prefix + WAKE);
      const res = resolveDirect();
      assert.equal(res.status, 'unique',
        `对照 prefix=${JSON.stringify(prefix)}: ${JSON.stringify(res)}`);
      h.core.db.run("DELETE FROM memories WHERE id='comp'");
      cases += 1;
    }
    assert.equal(cases, 126);
  } finally { await h.stop(); }
});

test('HF28 T1-05 同key异文/同key非本人/同ID去重/不可见·抑制·非active/多scope', async () => {
  // 同 key 非本人正文（conversation）+ 50 无关：同 key 并集计入。
  const h = await harness();
  try {
    h.ingest('会话开始。', 'hf28-samekey-seed');
    const a = await h.ownerCreate('wake_time', WAKE);
    await addUnrelated(h, 50);
    const b = await h.ownerCreate('wake_time', '记录：室友早上六点半起床。', {
      scope: 'conversation', scopeId: JSON.stringify([SRC, CONV]),
    });
    let res = await h.resolve();
    assert.equal(res.status, 'ambiguous', JSON.stringify(res));
    assert.equal(res.candidateCount, 2);
    res = await h.resolve({ scopeHint: 'global' });
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, a);
    say(h, CORRECT);
    await expectZeroWrite(h, [a, b],
      upd(a, 1, { text: '用户习惯早上七点起床。' }), 'T1-05 同key非本人');
  } finally { await h.stop(); }
  // 同 ID 双路命中（同 key + 语义分支）只计一次；50 无关不影响。
  const h2 = await harness();
  try {
    const a = await h2.ownerCreate('wake_time', WAKE);
    await addUnrelated(h2, 50);
    const res = await h2.resolve();
    assert.equal(res.status, 'unique');
    assert.equal(res.candidateCount, 1, 'ID 去重');
    assert.equal(res.target.id, a);
  } finally { await h2.stop(); }
  // 不可见（未绑定 project）trim 前导竞争者 + 50 无关：唯一可写；
  // 绑定后参与候选 ambiguous，global hint 恢复唯一。
  const h3 = await harness();
  try {
    h3.ingest('会话开始。', 'hf28-proj-seed');
    const proj = await h3.ownerProject('HF28 项目');
    const a = await h3.ownerCreate('wake_time', WAKE);
    await addUnrelated(h3, 50);
    await h3.ownerCreate('wake_duplicate', `\u3000${WAKE}`, {
      scope: 'project', scopeId: proj,
    });
    let res = await h3.resolve();
    assert.equal(res.status, 'unique', `未绑定不可见: ${JSON.stringify(res)}`);
    await h3.ownerBind(proj);
    res = await h3.resolve();
    assert.equal(res.status, 'ambiguous', JSON.stringify(res));
    assert.equal(res.candidateCount, 2);
    res = await h3.resolve({ scopeHint: 'global' });
    assert.equal(res.status, 'unique');
    assert.equal(res.target.id, a);
  } finally { await h3.stop(); }
  // 被抑制竞争者 / 非 active 竞争者 + 50 无关：不计入，唯一可写。
  const h4 = await harness();
  try {
    const a = await h4.ownerCreate('wake_time', WAKE);
    await addUnrelated(h4, 50);
    const b = await h4.ownerCreate('wake_duplicate', '  用户每天早上六点半起床。');
    const c = await h4.ownerCreate('wake_other', '  用户每天早上六点半起床。');
    assert.equal((await h4.resolve()).status, 'ambiguous');
    await h4.ownerForget(c);
    assert.equal(h4.row(b).status, 'active', '抑制而非删除');
    let res = await h4.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, a);
    say(h4, CORRECT);
    const ok = await h4.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h4.row(a).revision, 2);
    res = await h4.resolve();
    assert.notEqual(res.status, 'ambiguous');
  } finally { await h4.stop(); }
});

test('HF28 T1-06 proof 后插入 trim 前导竞争项/目标修订变化：事务复查零写', async () => {
  const h = await harness();
  try {
    const a = await h.ownerCreate('wake_time', WAKE);
    await addUnrelated(h, 50);
    assert.equal((await h.resolve()).status, 'unique');
    say(h, CORRECT);
    let raceId = null;
    h.setWriteHook(async () => {
      raceId = await h.ownerCreate('wake_race', `\u00A0\uFEFF${WAKE}`);
    });
    const before = h.snapshot([a]);
    const r = await h.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(r.ok, false, JSON.stringify(r).slice(0, 600));
    assert.ok(raceId !== null, '竞态夹具须已插入');
    assert.equal(h.row(a).revision, 1, '目标零写');
    assert.equal(h.row(a).text, WAKE);
    assert.equal(h.snapshot([a]).mutations, before.mutations + 1,
      '仅 owner 竞态夹具 mutation');
    assert.equal(h.snapshot([a]).controls, before.controls);
  } finally { await h.stop(); }
  // 提交前目标被 owner 修订：旧快照不得写（50 无关背景）。
  const h2 = await harness();
  try {
    const a = await h2.ownerCreate('wake_time', WAKE);
    await addUnrelated(h2, 50);
    say(h2, CORRECT);
    h2.setWriteHook(async () => {
      const r = await h2.post('/v1/memory/update', {
        operationId: `owner-revise-${randomUUID()}`, sourceId: SRC,
        action: 'revise', scope: 'global', scopeId: '*', targetId: a,
        expectedRevision: 1, text: '用户习惯早上八点起床。',
        userAuthorized: true,
      }, h2.secrets.ownerToken);
      assert.equal(r.json.ok, true, JSON.stringify(r.json));
    });
    const r = await h2.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(r.ok, false, JSON.stringify(r).slice(0, 600));
    assert.equal(h2.row(a).revision, 2, '仅 owner 修订');
    assert.equal(h2.row(a).text, '用户习惯早上八点起床。');
  } finally { await h2.stop(); }
});

test('HF28 T1-07 grammar 不扩大：否定/临时/其他主体不计，broad/名词槽计入', async () => {
  const h = await harness();
  try {
    const a = await h.ownerCreate('wake_time', WAKE);
    await addUnrelated(h, 50);
    await h.ownerCreate('roommate_wake', '  用户的室友习惯早上六点半起床。');
    await h.ownerCreate('temp_wake', '\t用户今天早上六点半起床。');
    await h.ownerCreate('neg_wake', '\u3000用户不是早上六点半起床。');
    await h.ownerCreate('other_wake', '他习惯早上六点半起床。');
    const res = await h.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.candidateCount, 1);
    say(h, CORRECT);
    const ok = await h.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(a).revision, 2);
  } finally { await h.stop(); }
  // broad 额外尾句 / 名词槽 strict 竞争者（trim 前导）计入并集。
  for (const [label, text] of [
    ['broad尾句', '\u2003用户习惯早上六点半起床，七点出门。'],
    ['名词槽', '\uFEFF用户起床时间是早上六点半'],
    ['我的名词槽', ' 我的起床时间是早上六点半。'],
  ]) {
    const hx = await harness();
    try {
      const a = await hx.ownerCreate('wake_time', WAKE);
      await addUnrelated(hx, 50);
      const b = await hx.ownerCreate('wake_comp', text);
      const res = await hx.resolve();
      assert.equal(res.status, 'ambiguous', `${label}: ${JSON.stringify(res)}`);
      assert.equal(res.candidateCount, 2, label);
      say(hx, CORRECT);
      await expectZeroWrite(hx, [a, b],
        upd(a, 1, { text: '用户习惯早上七点起床。' }), `T1-07 ${label}`);
    } finally { await hx.stop(); }
  }
});

test('HF28 T1-08 预筛合格 50/51/52 上限 unavailable；明确 ID 与 scope 收窄仍可用', async () => {
  // 本人开头无关同谓词 filler 计入预筛：目标+49=50 raw 唯一成功。
  const h = await harness();
  try {
    const a = await h.ownerCreate('wake_time', WAKE);
    await addSelfFiller(h, 49);
    const res = await h.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    say(h, CORRECT);
    const ok = await h.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(a).revision, 2);
  } finally { await h.stop(); }
  // 51/52 raw：unavailable 零写；明确 ID forget 不依赖候选集合。
  for (const total of [51, 52]) {
    const hx = await harness();
    try {
      const a = await hx.ownerCreate('wake_time', WAKE);
      await addSelfFiller(hx, total - 1);
      const res = await hx.resolve();
      assert.equal(res.status, 'unavailable', `${total}: ${JSON.stringify(res)}`);
      say(hx, CORRECT);
      const r = await expectZeroWrite(hx, [a],
        upd(a, 1, { text: '用户习惯早上七点起床。' }), `T1-08 raw=${total}`);
      assert.equal(r.data.reason, 'target_verification_unavailable', `${total}`);
      say(hx, `请忘记 ${a} 这条。`);
      const ok = await hx.tool('memory_update').execute({
        action: 'forget', scope: 'global', scopeId: '*',
        targetId: a, expectedRevision: 1,
      }, exec());
      assert.equal(ok.ok, true, `${total} 明确ID: ${JSON.stringify(ok)}`);
      assert.equal(hx.row(a), undefined);
    } finally { await hx.stop(); }
  }
  // 多 scope 本人开头 filler 合计达上限 unavailable；hint 收窄唯一。
  const h2 = await harness();
  try {
    h2.ingest('会话开始。', 'hf28-limit-seed');
    const a = await h2.ownerCreate('wake_time', WAKE);
    await addSelfFiller(h2, 25, 'g');
    await addSelfFiller(h2, 25, 'c', {
      scope: 'conversation', scopeId: JSON.stringify([SRC, CONV]),
    });
    let res = await h2.resolve();
    assert.equal(res.status, 'unavailable', JSON.stringify(res));
    res = await h2.resolve({ scopeHint: 'global' });
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, a);
  } finally { await h2.stop(); }
});

test('HF28 T1-09 L11 unique/noChange/旧 Core fallback 原行为', async () => {
  const h = await harness();
  try {
    const a = await h.ownerCreate('wake_time', WAKE);
    const eventId = say(h, CORRECT);
    const ok = await h.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.data.receipt.revision, 2);
    assert.ok(h.sources(a, 2).some((s) => s.event_id === eventId));
    say(h, '更正我的起床时间，从早上七点改成早上七点。');
    const before = h.snapshot([a]);
    const again = await h.tool('memory_update').execute(
      upd(a, 2, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.data.receipt.noChange, true);
    assert.deepEqual(h.snapshot([a]), before, 'noChange 零写');
  } finally { await h.stop(); }
  // 旧 Core 缺 semantic 能力：派生槽保守 unavailable 零写，
  // 明说明词槽 exact 回退保留（50 无关背景不改变回退）。
  const h2 = await harness();
  try {
    const a = await h2.ownerCreate('wake_time', WAKE);
    await addUnrelated(h2, 50);
    h2.setStripSemanticCaps(true);
    say(h2, CORRECT);
    const r = await expectZeroWrite(h2, [a],
      upd(a, 1, { text: '用户习惯早上七点起床。' }), 'T1-09 旧 Core 派生槽');
    assert.equal(r.data.reason, 'target_verification_unavailable');
    const named = await h2.ownerCreate('睡觉时间', '  用户每天晚上十点半睡觉');
    say(h2, '更正我的睡觉时间，从晚上十点半改成晚上十点。');
    const ok = await h2.tool('memory_update').execute(
      upd(named, 1, { text: '  用户每天晚上十点睡觉' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h2.row(named).revision, 2);
  } finally { await h2.stop(); }
});
