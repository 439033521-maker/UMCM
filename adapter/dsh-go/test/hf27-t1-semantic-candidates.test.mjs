/**
 * HF27 T1 自然更正候选集合统一（施工单 §3.3 T1-01..T1-10）：
 * 真 buildTools + 真 Core HTTP/SQLite，业务数据一律经正式
 * owner HTTP 接口创建（create/forget/projects），零模型。
 * 根因回归：HF26 SQL 以正文固定开头（用户/我）预筛，前导
 * 空白的同义竞争者被漏检而误判 unique 并改错对象；HF27 SQL
 * 只生成候选超集（subject_key ∪ 谓词 LIKE），由同一
 * classifySemanticCandidate 判定 strict/broad/同 key 并集/
 * 抑制/ID 去重，RAW_LIMIT=51 截断 unavailable 不变。
 * 拒绝例读回行/revision/mutation/control 与写请求计数，
 * 确认零业务写入（人类事件采集本身不算记忆修改）。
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

const SRC = 'hf27-t1-src';
const CONV = 'conv-1';
const PHRASES = ['改成', '记住', '更正', '请忘记', '请解除', '请删除'];
const WAKE = '用户习惯早上六点半起床。';
const SEMANTIC = {
  subject: 'self', predicate: '起床', oldMinutes: 390, subjectKey: 'wake_time',
};
let execSeq = 0;
const exec = () => ({ callId: `hf27-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness() {
  const root = helpers.tempRoot('umcm-hf27-t1-');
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
  const key = `hf27-k${++humanSeq}`;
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

test('HF27 T1-01 唯一 active 本人起床习惯 390→420：unique rev2，rev1 与证据保留', async () => {
  const h = await harness();
  try {
    const wake = await h.ownerCreate('wake_time', WAKE, { keywords: ['起床'] });
    const res = await h.resolve();
    assert.equal(res.status, 'unique');
    assert.equal(res.candidateCount, 1);
    assert.equal(res.matchKind, 'semantic_time');
    assert.equal(res.target.id, wake);
    const eventId = say(h, CORRECT);
    const ok = await h.tool('memory_update').execute(
      upd(wake, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(ok.data.receipt.revision, 2);
    assert.deepEqual(h.revisions(wake).map((r) => [r.revision, r.text]), [
      [1, WAKE], [2, '用户习惯早上七点起床。'],
    ]);
    assert.ok(h.sources(wake, 2).some((s) => s.event_id === eventId),
      'rev2 证据须绑真人事件');
    assert.equal(h.core.db.get(
      "SELECT COUNT(*) n FROM memories WHERE subject_key='wake_time' AND status='active'").n, 1);
  } finally { await h.stop(); }
});

test('HF27 T1-02 两空格前导同义竞争者（不同 subjectKey）：ambiguous/2 零写', async () => {
  const h = await harness();
  try {
    const a = await h.ownerCreate('wake_time', WAKE);
    const b = await h.ownerCreate('wake_duplicate', `  ${WAKE}`);
    assert.equal(h.row(b).status, 'active');
    assert.equal(parseSemanticTimeStatement(h.row(b).text)?.minutes, 390);
    const res = await h.resolve();
    assert.equal(res.status, 'ambiguous', JSON.stringify(res));
    assert.equal(res.candidateCount, 2);
    say(h, CORRECT);
    const r = await expectZeroWrite(h, [a, b],
      upd(a, 1, { text: '用户习惯早上七点起床。' }), 'T1-02');
    assert.equal(r.data.reason, 'target_ambiguous');
    assert.equal(h.row(a).revision, 1);
    assert.equal(h.row(b).revision, 1);
  } finally { await h.stop(); }
});

test('HF27 T1-03 tab/LF/CRLF/NBSP/全角/混合前导空白各独立 fixture：均参与候选', async () => {
  const variants = [
    ['tab', '\t'], ['LF', '\n'], ['CRLF', '\r\n'],
    ['NBSP', '\u00a0'], ['全角空格', '\u3000'],
    ['混合', ' \t\u00a0\u3000\r\n '],
  ];
  for (const [label, prefix] of variants) {
    const h = await harness();
    try {
      const a = await h.ownerCreate('wake_time', WAKE);
      const b = await h.ownerCreate('wake_duplicate', `${prefix}${WAKE}`);
      assert.equal(parseSemanticTimeStatement(`${prefix}${WAKE}`)?.minutes, 390,
        `${label} parser 可解析前提`);
      const res = await h.resolve();
      assert.equal(res.status, 'ambiguous', `${label}: ${JSON.stringify(res)}`);
      assert.equal(res.candidateCount, 2, label);
      say(h, CORRECT);
      const r = await expectZeroWrite(h, [a, b],
        upd(a, 1, { text: '用户习惯早上七点起床。' }), `T1-03 ${label}`);
      assert.equal(r.data.reason, 'target_ambiguous', label);
    } finally { await h.stop(); }
  }
});

test('HF27 T1-04 顺序互换/目标自身前导/同 ID 双路命中去重', async () => {
  // 插入顺序互换：竞争者先建，仍 ambiguous。
  const h = await harness();
  try {
    const b = await h.ownerCreate('wake_duplicate', `  ${WAKE}`);
    const a = await h.ownerCreate('wake_time', WAKE);
    const res = await h.resolve();
    assert.equal(res.status, 'ambiguous');
    assert.equal(res.candidateCount, 2);
    say(h, CORRECT);
    await expectZeroWrite(h, [a, b],
      upd(a, 1, { text: '用户习惯早上七点起床。' }), 'T1-04 顺序互换');
  } finally { await h.stop(); }

  // 所选记录自身前导空白且唯一：仍可更新。
  const h2 = await harness();
  try {
    const a = await h2.ownerCreate('wake_time', `  ${WAKE}`);
    const res = await h2.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, a);
    say(h2, CORRECT);
    const ok = await h2.tool('memory_update').execute(
      upd(a, 1, { text: '  用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h2.row(a).revision, 2);
  } finally { await h2.stop(); }

  // 同一 ID 同时命中 subject_key 与谓词 LIKE 两路：只计一次。
  const h3 = await harness();
  try {
    const a = await h3.ownerCreate('wake_time', WAKE);
    const res = await h3.resolve();
    assert.equal(res.status, 'unique');
    assert.equal(res.candidateCount, 1, 'ID 去重，不得双计');
    assert.equal(res.target.id, a);
  } finally { await h3.stop(); }
});

test('HF27 T1-05 scope 可见性：conversation/project 竞争者、明确 scope、不可见不制造歧义', async () => {
  // 可见 conversation 前导竞争者：无 hint ambiguous，global hint 唯一且可写。
  const h = await harness();
  try {
    h.ingest('会话开始。', 'hf27-conv-seed');
    const a = await h.ownerCreate('wake_time', WAKE);
    const b = await h.ownerCreate('wake_duplicate', `  ${WAKE}`, {
      scope: 'conversation', scopeId: JSON.stringify([SRC, CONV]),
    });
    let res = await h.resolve();
    assert.equal(res.status, 'ambiguous', JSON.stringify(res));
    assert.equal(res.candidateCount, 2);
    res = await h.resolve({ scopeHint: 'global' });
    assert.equal(res.status, 'unique');
    assert.equal(res.target.id, a);
    say(h, CORRECT);
    await expectZeroWrite(h, [a, b],
      upd(a, 1, { text: '用户习惯早上七点起床。' }), 'T1-05 conversation 无 hint');
    say(h, '更正全局的我的起床时间，从早上六点半改成早上七点。');
    const ok = await h.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(a).revision, 2);
    assert.equal(h.row(b).revision, 1);
  } finally { await h.stop(); }

  // 绑定 project 前导竞争者参与候选；未绑定 project 竞争者不可见不制造歧义。
  const h2 = await harness();
  try {
    h2.ingest('会话开始。', 'hf27-proj-seed');
    const bound = await h2.ownerProject('HF27 绑定项目');
    await h2.ownerBind(bound);
    const unbound = await h2.ownerProject('HF27 未绑定项目');
    const a = await h2.ownerCreate('wake_time', WAKE);
    const hidden = await h2.ownerCreate('wake_hidden', `  ${WAKE}`, {
      scope: 'project', scopeId: unbound,
    });
    let res = await h2.resolve();
    assert.equal(res.status, 'unique', `未绑定项目不可见: ${JSON.stringify(res)}`);
    assert.equal(res.target.id, a);
    const b = await h2.ownerCreate('wake_duplicate', `  ${WAKE}`, {
      scope: 'project', scopeId: bound,
    });
    res = await h2.resolve();
    assert.equal(res.status, 'ambiguous', JSON.stringify(res));
    assert.equal(res.candidateCount, 2, '只计可见 global+绑定 project');
    res = await h2.resolve({ scopeHint: 'global' });
    assert.equal(res.status, 'unique');
    assert.equal(h2.row(hidden).revision, 1);
    assert.equal(h2.row(b).revision, 1);
  } finally { await h2.stop(); }

  // 不可见 conversation（异会话）前导竞争者不制造歧义。
  const h3 = await harness();
  try {
    h3.ingest('本会话开始。', 'hf27-conv-a');
    h3.ingest('异会话开始。', 'hf27-conv-b', 'conv-other');
    const a = await h3.ownerCreate('wake_time', WAKE);
    await h3.ownerCreate('wake_duplicate', `  ${WAKE}`, {
      scope: 'conversation', scopeId: JSON.stringify([SRC, 'conv-other']),
    });
    const res = await h3.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, a);
    // 从异会话 caller 看：global 与其 conversation 两条可见 -> ambiguous。
    const resOther = await h3.resolve({ conv: 'conv-other' });
    assert.equal(resOther.status, 'ambiguous');
    assert.equal(resOther.candidateCount, 2);
  } finally { await h3.stop(); }

  // 明确 project scope：目标在绑定 project、global 有前导竞争者，项目 hint 可定。
  const h4 = await harness();
  try {
    h4.ingest('会话开始。', 'hf27-proj-target-seed');
    const bound = await h4.ownerProject('HF27 目标项目');
    await h4.ownerBind(bound);
    const p = await h4.ownerCreate('wake_time', WAKE, {
      scope: 'project', scopeId: bound,
    });
    const g = await h4.ownerCreate('wake_duplicate', `  ${WAKE}`);
    let res = await h4.resolve();
    assert.equal(res.status, 'ambiguous');
    res = await h4.resolve({ scopeHint: 'project' });
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, p);
    say(h4, '更正项目里的我的起床时间，从早上六点半改成早上七点。');
    const ok = await h4.tool('memory_update').execute({
      action: 'revise', scope: 'project', scopeId: bound, targetId: p,
      expectedRevision: 1, text: '用户习惯早上七点起床。',
    }, exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h4.row(p).revision, 2);
    assert.equal(h4.row(g).revision, 1);
  } finally { await h4.stop(); }
});

test('HF27 T1-06 同 key 异文/额外陈述/其他主体·临时·否定（带空白变体）合同不变', async () => {
  // 同 key 不同正文（前导空白、异值）计入并集。
  const h = await harness();
  try {
    h.ingest('会话开始。', 'hf27-samekey-seed');
    const a = await h.ownerCreate('wake_time', WAKE);
    const b = await h.ownerCreate('wake_time', '  用户习惯早上八点起床。', {
      scope: 'conversation', scopeId: JSON.stringify([SRC, CONV]),
    });
    let res = await h.resolve();
    assert.equal(res.status, 'ambiguous', JSON.stringify(res));
    assert.equal(res.candidateCount, 2);
    res = await h.resolve({ scopeHint: 'global' });
    assert.equal(res.status, 'unique');
    say(h, CORRECT);
    await expectZeroWrite(h, [a, b],
      upd(a, 1, { text: '用户习惯早上七点起床。' }), 'T1-06 同 key 异文');
  } finally { await h.stop(); }

  // 本人同槽额外陈述（broad，前导空白）计入并集，不可错误选中/放行。
  const h2 = await harness();
  try {
    const a = await h2.ownerCreate('wake_time', WAKE);
    const b = await h2.ownerCreate('wake_extra', '  用户习惯早上六点半起床，七点出门。');
    const res = await h2.resolve();
    assert.equal(res.status, 'ambiguous', JSON.stringify(res));
    assert.equal(res.candidateCount, 2);
    say(h2, CORRECT);
    await expectZeroWrite(h2, [a, b],
      upd(a, 1, { text: '用户习惯早上七点起床。' }), 'T1-06 额外陈述');
  } finally { await h2.stop(); }

  // 其他主体/临时/否定（均带前导空白）不计入，不阻断本人唯一更正。
  const h3 = await harness();
  try {
    const a = await h3.ownerCreate('wake_time', WAKE);
    await h3.ownerCreate('roommate_wake', '  用户的室友习惯早上六点半起床。');
    await h3.ownerCreate('temp_wake', '\t用户今天早上六点半起床。');
    await h3.ownerCreate('neg_wake', '\u3000用户不是早上六点半起床。');
    const res = await h3.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.candidateCount, 1);
    say(h3, CORRECT);
    const ok = await h3.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h3.row(a).revision, 2);
  } finally { await h3.stop(); }

  // 仅 broad / 仅同 key 异文：candidateCount=1 但 not_found，不冒充 strict 目标。
  const h4 = await harness();
  try {
    await h4.ownerCreate('wake_extra', '  用户习惯早上六点半起床，七点出门。');
    let res = await h4.resolve();
    assert.equal(res.status, 'not_found', JSON.stringify(res));
    assert.equal(res.candidateCount, 1);
    assert.equal(res.target, undefined);
  } finally { await h4.stop(); }
  const h5 = await harness();
  try {
    await h5.ownerCreate('wake_time', '  用户习惯早上八点起床。');
    const res = await h5.resolve();
    assert.equal(res.status, 'not_found', JSON.stringify(res));
    assert.equal(res.candidateCount, 1);
    assert.equal(res.target, undefined);
  } finally { await h5.stop(); }
});

test('HF27 T1-07 事务前插入前导竞争项/目标修订变化：写端复查零写拒绝', async () => {
  // 初次 resolve 唯一，治理写提交前经正式接口插入带空白竞争项。
  const h = await harness();
  try {
    const a = await h.ownerCreate('wake_time', WAKE);
    const res = await h.resolve();
    assert.equal(res.status, 'unique');
    say(h, CORRECT);
    let raceId = null;
    h.setWriteHook(async () => {
      raceId = await h.ownerCreate('wake_race', `  ${WAKE}`);
    });
    const before = h.snapshot([a]);
    const r = await h.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(r.ok, false, JSON.stringify(r).slice(0, 600));
    assert.ok(raceId !== null, '竞态夹具须已插入');
    assert.equal(h.row(a).revision, 1, '目标零写');
    assert.equal(h.row(a).text, WAKE);
    assert.deepEqual(h.revisions(a).map((x) => x.revision), [1]);
    assert.equal(h.snapshot([a]).mutations, before.mutations + 1,
      '仅 owner 竞态夹具 mutation');
    assert.equal(h.snapshot([a]).controls, before.controls);
  } finally { await h.stop(); }

  // 提交前目标被 owner 修订（revision 变化）：旧授权快照不得写。
  const h2 = await harness();
  try {
    const a = await h2.ownerCreate('wake_time', WAKE);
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

test('HF27 T1-08 原始命中 50/51/52 与多 scope 上限：达上限 unavailable 不冒充唯一', async () => {
  // HF28 T1：预筛收紧后非本人开头无关项不再计入原始命中
  // （见 hf28 T1-01）；本例 filler 改本人开头无关同谓词项，
  // 保持「预筛合格原始命中达 RAW_LIMIT unavailable」原断言。
  const filler = async (h, i, opts = {}) => h.ownerCreate(
    `filler_${opts.tag ?? 'g'}_${i}`, `用户记录${i}：室友早上六点半起床。`, opts);
  // 50 原始命中（目标+49 无关同谓词）：低于上限，真正唯一仍成功。
  const h = await harness();
  try {
    const a = await h.ownerCreate('wake_time', WAKE);
    for (let i = 0; i < 49; i += 1) await filler(h, i);
    const res = await h.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, a);
    say(h, CORRECT);
    const ok = await h.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(a).revision, 2);
  } finally { await h.stop(); }

  // 51 / 52 原始命中：截断 unavailable，Adapter 零写。
  for (const total of [51, 52]) {
    const hx = await harness();
    try {
      const a = await hx.ownerCreate('wake_time', WAKE);
      for (let i = 0; i < total - 1; i += 1) await filler(hx, i);
      const res = await hx.resolve();
      assert.equal(res.status, 'unavailable', `${total}: ${JSON.stringify(res)}`);
      say(hx, CORRECT);
      const r = await expectZeroWrite(hx, [a],
        upd(a, 1, { text: '用户习惯早上七点起床。' }), `T1-08 raw=${total}`);
      assert.equal(r.data.reason, 'target_verification_unavailable', `${total}`);
    } finally { await hx.stop(); }
  }

  // 多 scope 合计达上限 unavailable；scopeHint 收窄后低于上限唯一。
  const h2 = await harness();
  try {
    h2.ingest('会话开始。', 'hf27-limit-seed');
    const a = await h2.ownerCreate('wake_time', WAKE);
    for (let i = 0; i < 25; i += 1) await filler(h2, i);
    for (let i = 0; i < 25; i += 1) {
      await filler(h2, i, {
        tag: 'c', scope: 'conversation',
        scopeId: JSON.stringify([SRC, CONV]),
      });
    }
    let res = await h2.resolve();
    assert.equal(res.status, 'unavailable', JSON.stringify(res));
    res = await h2.resolve({ scopeHint: 'global' });
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, a);
  } finally { await h2.stop(); }
});

test('HF27 T1-09 明确 ID/明确 scope/显式槽/旧 Core 缺能力/noChange 原合同', async () => {
  // 明确完整 ID：语义歧义不阻断 ID 精确控制（不依赖候选集合）。
  const h = await harness();
  try {
    const a = await h.ownerCreate('wake_time', WAKE);
    const b = await h.ownerCreate('wake_duplicate', `  ${WAKE}`);
    assert.equal((await h.resolve()).status, 'ambiguous');
    say(h, `请忘记 ${a} 这条。`);
    const ok = await h.tool('memory_update').execute({
      action: 'forget', scope: 'global', scopeId: '*',
      targetId: a, expectedRevision: 1,
    }, exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h.row(a), undefined);
    assert.equal(h.row(b).revision, 1);
  } finally { await h.stop(); }

  // 显式名词槽唯一目标成功；noChange 同值零写不制造 revision。
  const h2 = await harness();
  try {
    const a = await h2.ownerCreate('wake_time', WAKE);
    say(h2, '更正我的起床时间，从早上六点半改成早上七点。');
    const ok = await h2.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h2.row(a).revision, 2);
    say(h2, '更正我的起床时间，从早上七点改成早上七点。');
    const before = h2.snapshot([a]);
    const again = await h2.tool('memory_update').execute(
      upd(a, 2, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.data.receipt.noChange, true);
    assert.deepEqual(h2.snapshot([a]), before, 'noChange 零写');
  } finally { await h2.stop(); }

  // 旧 Core 缺 semantic 能力：派生槽保守 unavailable 零写；
  // 明说明词槽 exact 回退保留（目标自身前导空白不影响 subject 精确）。
  const h3 = await harness();
  try {
    const a = await h3.ownerCreate('wake_time', WAKE);
    h3.setStripSemanticCaps(true);
    say(h3, CORRECT);
    const r = await expectZeroWrite(h3, [a],
      upd(a, 1, { text: '用户习惯早上七点起床。' }), 'T1-09 旧 Core 派生槽');
    assert.equal(r.data.reason, 'target_verification_unavailable');
    const named = await h3.ownerCreate('睡觉时间', '  用户每天晚上十点半睡觉');
    say(h3, '更正我的睡觉时间，从晚上十点半改成晚上十点。');
    const ok = await h3.tool('memory_update').execute(
      upd(named, 1, { text: '  用户每天晚上十点睡觉' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h3.row(named).revision, 2);
  } finally { await h3.stop(); }
});

test('HF27 T1-10 项目绑定/未绑定、被抑制与非 active 目标及对照', async () => {
  // 项目目标：绑定会话可见唯一；未绑定 caller 不可见（hint project unavailable、
  // 无 hint not_found 不泄露）。
  const h = await harness();
  try {
    h.ingest('绑定会话开始。', 'hf27-bind-seed');
    h.ingest('未绑定会话开始。', 'hf27-unbind-seed', 'conv-other');
    const proj = await h.ownerProject('HF27 项目目标');
    await h.ownerBind(proj);
    const p = await h.ownerCreate('wake_time', WAKE, {
      scope: 'project', scopeId: proj,
    });
    let res = await h.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, p);
    res = await h.resolve({ conv: 'conv-other' });
    assert.equal(res.status, 'not_found', JSON.stringify(res));
    assert.equal(res.candidateCount, 0);
    res = await h.resolve({ conv: 'conv-other', scopeHint: 'project' });
    assert.equal(res.status, 'unavailable', JSON.stringify(res));
  } finally { await h.stop(); }

  // 被抑制的 active 前导竞争者不计入：forget 同文第三条登记文本选择器控制，
  // 竞争者行仍 active 但被抑制，本人目标唯一可写。
  const h2 = await harness();
  try {
    const a = await h2.ownerCreate('wake_time', WAKE);
    const b = await h2.ownerCreate('wake_duplicate', '  用户每天早上六点半起床。');
    const c = await h2.ownerCreate('wake_other', '  用户每天早上六点半起床。');
    assert.equal((await h2.resolve()).status, 'ambiguous');
    await h2.ownerForget(c);
    assert.equal(h2.row(b).status, 'active', '竞争者行仍 active（抑制而非删除）');
    assert.ok(h2.core.db.get('SELECT COUNT(*) n FROM memory_controls').n >= 1);
    const res = await h2.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, a);
    say(h2, CORRECT);
    const ok = await h2.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h2.row(b).revision, 1);
  } finally { await h2.stop(); }

  // 被抑制的目标本身：active 但 resolve not_found，不冒充可写目标。
  const h3 = await harness();
  try {
    const a = await h3.ownerCreate('wake_time', WAKE);
    const c = await h3.ownerCreate('wake_other', WAKE);
    await h3.ownerForget(c);
    assert.equal(h3.row(a).status, 'active');
    const res = await h3.resolve();
    assert.equal(res.status, 'not_found', JSON.stringify(res));
    assert.equal(res.candidateCount, 0);
  } finally { await h3.stop(); }

  // 非 active 竞争者（已 forget）不计入，唯一目标可写。
  const h4 = await harness();
  try {
    const a = await h4.ownerCreate('wake_time', WAKE);
    const b = await h4.ownerCreate('wake_duplicate', '  用户每天早上六点半起床。');
    assert.equal((await h4.resolve()).status, 'ambiguous');
    await h4.ownerForget(b);
    assert.equal(h4.row(b), undefined, 'forget 后竞争者非 active');
    const res = await h4.resolve();
    assert.equal(res.status, 'unique', JSON.stringify(res));
    assert.equal(res.target.id, a);
    say(h4, CORRECT);
    const ok = await h4.tool('memory_update').execute(
      upd(a, 1, { text: '用户习惯早上七点起床。' }), exec());
    assert.equal(ok.ok, true, JSON.stringify(ok));
    assert.equal(h4.row(a).revision, 2);
  } finally { await h4.stop(); }
});
