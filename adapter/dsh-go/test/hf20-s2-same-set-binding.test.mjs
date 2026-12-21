/**
 * HF20 S2 Adapter：strict any proof 恒携 bindingCondition
 * （scopeHint+exact_subject 不置 null），proof 解析与发送前
 * 新鲜检查要求 strict + bindingAssertionV2 +
 * bindingAssertionSameSetV2，旧 Core 缺能力零写拒绝不降级，
 * 精确 ID 快路径保留。跨类别竞态双向、双命中、无关 scope、
 * 热切换能力消失均走真实 Adapter -> HTTP -> SQLite。
 * 旧兼容用本机历史交付五包真 dist 解包（不改版本冒充）：
 * HF20 Adapter + HF19/16-18 Core 拒绝 + 精确 ID 正例；
 * HF20 Core + HF19 Adapter 旧 v2 两 mode 安全收紧，
 * 旧 Adapter scoped 未携断言缺口如实标注（只更新 Core
 * 不能宣称完全修复）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { execFileSync } from 'node:child_process';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LIB = join(APP, 'adapter', 'dsh-go', 'lib');
// 历史交付包位于 ~/workspace 下；工作树与解压布局祖先深度不同，逐级上溯+home 回退
const WORKSPACE_CANDIDATES = [
  join(APP, '..', '..', '..', '..'),
  join(homedir(), 'workspace'),
];
const req = createRequire(import.meta.url);
const SRC = 'hf20-s2-src';
const CONV = 'conv-1';
const PHRASES = ['记住', '更正', '请忘记', '请解除', '请删除'];
let execSeq = 0;
const exec = () => ({ callId: `hf20-s2-${++execSeq}`, agent: { session: { id: CONV } } });

async function harness({ appDir = APP, libDir = LIB } = {}) {
  const d = (p) => req(join(appDir, 'dist', p));
  const helpers = d('tests/helpers.js');
  const { ingestBatch } = d('src/core/ingest.js');
  const { parseBatch } = d('src/contracts/events.js');
  const { createHttpServer } = d('src/transport/http.js');
  const { Logger } = d('src/runtime/logger.js');
  const runtimeCfg = d('src/runtime/config.js');
  const { randomUUID } = req('node:crypto');
  const { buildTools } = await import(pathToFileURL(join(libDir, 'tools.js')));
  const { resolveConfig } = await import(pathToFileURL(join(libDir, 'config.js')));
  const { CoreClient } = await import(pathToFileURL(join(libDir, 'core-client.js')));

  const root = helpers.tempRoot('umcm-hf20-s2-');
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
  }, {});
  const logger = { info() {}, warn() {}, error() {} };
  const inner = new CoreClient({
    coreUrl: base, token: secrets.adapterToken, logger,
    uploadTimeoutMs: 2000, toolTimeoutMs: 5000,
  });
  const calls = [];
  let writeHook = null;
  let stripSameSetAfterResolve = false;
  let resolvedOnce = false;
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
      if (path === '/v1/memory/identity-resolve/v1') resolvedOnce = true;
      if (stripSameSetAfterResolve && resolvedOnce
        && path === '/v1/memory/capabilities'
        && result !== null && typeof result === 'object' && 'data' in result) {
        // 模拟发送前热切换到 HF19 Core：sameSet 能力消失。
        const data = JSON.parse(JSON.stringify(result.data));
        if (data.governanceWriteV1) delete data.governanceWriteV1.bindingAssertionSameSetV2;
        return { data, meta: result.meta };
      }
      return result;
    },
  };
  const tools = buildTools({
    config, client, collector, state, logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  const ownerCreate = async (subjectKey, text, keywords = [], scope = 'global', scopeId = '*') => {
    const r = await post('/v1/memory/update', {
      operationId: `seed-${randomUUID()}`, sourceId: SRC, action: 'create',
      scope, scopeId, subjectKey, kind: 'fact', text, keywords,
      userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.memoryId;
  };
  const ownerProject = async (name) => {
    const r = await post('/v1/projects', {
      operationId: `proj-${randomUUID()}`, sourceId: SRC, action: 'create', name, aliases: [],
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.projectId;
  };
  const ownerBind = async (projectId) => {
    ingest('项目会话开始。', `bind-${randomUUID()}`);
    const r = await post('/v1/projects', {
      operationId: `bind-${randomUUID()}`, sourceId: SRC, action: 'bind',
      projectId, conversation: { sourceId: SRC, conversationId: CONV },
      userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
  };
  return {
    core, base, secrets, post, ingest, setHuman, calls,
    tool: (n) => tools.find((t) => t.name === n),
    ownerCreate, ownerProject, ownerBind,
    setWriteHook: (fn) => { writeHook = fn; },
    setStripSameSetAfterResolve: (v) => { stripSameSetAfterResolve = v; },
    row: (id) => core.db.get(
      'SELECT revision,pinned,authority,text,subject_key,scope,scope_id FROM memories WHERE id=?', id),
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

let humanSeq = 0;
function say(h, text) {
  const key = `hf20-s2-k${++humanSeq}`;
  h.ingest(text, key);
  h.setHuman(text, key);
}
const upd = (targetId, expectedRevision, extra = {}) => ({
  action: 'revise', scope: 'global', scopeId: '*', targetId, expectedRevision, ...extra,
});
const forgetArgs = (targetId, expectedRevision = 1) => ({
  action: 'forget', scope: 'global', scopeId: '*', targetId, expectedRevision,
});
const envelopes = (h) => h.calls
  .filter((c) => c.path === '/v1/memory/governance-write/v1')
  .map((c) => c.body);

function unzipOld(n, zipName) {
  const zip = WORKSPACE_CANDIDATES
    .map((w) => join(w, `umcm_realbehavior_rework3_hotfix${n}_delivery`, zipName))
    .find((z) => existsSync(z));
  if (!zip) return null;
  const dir = mkdtempSync(join(tmpdir(), `umcm-hf${n}-old-`));
  execFileSync('unzip', ['-q', '-o', zip, '-d', dir]);
  return dir;
}

test('HF20 S2 V20-04 Adapter 跨类别竞态双向：事务拒绝、owner 注入单独计数', async () => {
  const h = await harness();
  try {
    // 方向一（原 S2）：exact_text 唯一 -> 注入 exact_subject -> 不得遗忘。
    const a = await h.ownerCreate('原作息', '用户每天九点读书', ['读书']);
    say(h, '请忘记每天九点读书这条。');
    let muts = h.mutations();
    let competing = null;
    h.setWriteHook(async () => {
      competing = await h.ownerCreate('每天九点读书', '用户平时喜欢听音乐', ['音乐']);
      const proof = await h.post('/v1/memory/identity-resolve/v1', {
        protocolVersion: 1, slot: '每天九点读书', mode: 'strict',
        callerContext: { sourceId: SRC, conversationId: CONV },
      });
      assert.equal(proof.json.data.status, 'ambiguous');
      assert.equal(proof.json.data.candidateCount, 2);
    });
    const r1 = await h.tool('memory_update').execute(forgetArgs(a), exec());
    assert.equal(r1.ok, false, JSON.stringify(r1));
    assert.match(JSON.stringify(r1), /target_ambiguous/);
    assert.equal(h.row(a)?.revision, 1, '原目标未被遗忘');
    assert.ok(h.row(competing), '注入候选保留');
    assert.equal(h.mutations(), muts + 1, '仅 owner 注入 mutation，受测请求零写');
    assert.deepEqual(envelopes(h).at(-1).targetAuthorization.bindingCondition, {
      mode: 'exact_text_unique', slot: '每天九点读书', scopeHint: null,
    });

    // 方向二：exact_subject 唯一 -> 注入 exact_text -> 不得置顶。
    const c = await h.ownerCreate('读书时间', '用户每天九点读书', []);
    say(h, '请记住把读书时间置顶。');
    muts = h.mutations();
    h.setWriteHook(async () => {
      await h.ownerCreate('音乐习惯', '读书时间', []);
    });
    const r2 = await h.tool('memory_update').execute(upd(c, 1, { pinned: true }), exec());
    assert.equal(r2.ok, false, JSON.stringify(r2));
    assert.match(JSON.stringify(r2), /target_ambiguous/);
    assert.equal(h.row(c)?.revision, 1);
    assert.equal(h.row(c)?.pinned, 0);
    assert.equal(h.mutations(), muts + 1, '仅 owner 注入 mutation');
    assert.deepEqual(envelopes(h).at(-1).targetAuthorization.bindingCondition, {
      mode: 'exact_subject_unique', slot: '读书时间', scopeHint: null,
    });
  } finally { await h.stop(); }
});

test('HF20 S2 V20-05 scopeHint 恒携断言/双命中/无关 scope/精确 ID/热切换', async () => {
  const h = await harness();
  try {
    const projectId = await h.ownerProject('HF20S2项目');
    await h.ownerBind(projectId);
    // scopeHint+exact_subject：envelope 必须 v2 携 bindingCondition。
    const city = await h.ownerCreate('常住城市', '用户住在上海', []);
    await h.ownerCreate('常住城市', '项目成员住在苏州', [], 'project', projectId);
    await h.ownerCreate('城市记录', '常住城市', [], 'project', projectId);
    say(h, '请更正全局的常住城市这条，置顶。');
    const pin = await h.tool('memory_update').execute(upd(city, 1, { pinned: true }), exec());
    assert.equal(pin.ok, true, JSON.stringify(pin));
    let env = envelopes(h).at(-1);
    assert.equal(env.targetAuthorization.version, 2, 'scoped exact_subject 不得降 v1');
    assert.deepEqual(env.targetAuthorization.bindingCondition, {
      mode: 'exact_subject_unique', slot: '常住城市', scopeHint: 'global',
    });
    // 无关 scope（project）同 subject/exact_text 候选未误阻上例；
    // 同 scope 内注入 exact_text 候选则 scoped 竞态同样拒绝。
    const office = await h.ownerCreate('办公地点', '用户在南京办公', []);
    say(h, '请更正全局的办公地点这条，置顶。');
    let muts = h.mutations();
    h.setWriteHook(async () => {
      await h.ownerCreate('地点记录', '办公地点', []);
    });
    const race = await h.tool('memory_update').execute(upd(office, 1, { pinned: true }), exec());
    assert.equal(race.ok, false, JSON.stringify(race));
    assert.match(JSON.stringify(race), /target_ambiguous/);
    assert.equal(h.row(office)?.pinned, 0);
    assert.equal(h.mutations(), muts + 1);
    assert.deepEqual(envelopes(h).at(-1).targetAuthorization.bindingCondition, {
      mode: 'exact_subject_unique', slot: '办公地点', scopeHint: 'global',
    });

    // 同记录双命中只计一次，合法遗忘。
    const dual = await h.ownerCreate('每天八点冥想', '用户每天八点冥想', []);
    say(h, '请忘记每天八点冥想这条。');
    const dualR = await h.tool('memory_update').execute(forgetArgs(dual), exec());
    assert.equal(dualR.ok, true, JSON.stringify(dualR));
    assert.equal(h.row(dual), undefined);
    assert.equal(envelopes(h).at(-1).targetAuthorization.bindingCondition.mode,
      'exact_subject_unique');

    // 精确 ID：无关新增注入不误拒，v1 无 bindingCondition。
    const idTarget = await h.ownerCreate('阅读习惯', '用户喜欢晚间阅读', []);
    say(h, `请忘记 ${idTarget} 这条。`);
    h.setWriteHook(async () => {
      await h.ownerCreate('阅读习惯乙', '用户喜欢晚间阅读', []);
      await h.ownerCreate('晚间阅读', '用户喜欢听广播', []);
    });
    const idR = await h.tool('memory_update').execute(forgetArgs(idTarget), exec());
    assert.equal(idR.ok, true, JSON.stringify(idR));
    env = envelopes(h).at(-1);
    assert.equal(env.targetAuthorization.version, 1);
    assert.equal(env.targetAuthorization.bindingCondition, undefined);

    // 热切换：proof 解析后 sameSet 能力消失，发送前新鲜检查拒绝零写，
    // 不发 governance-write、不降 v1。
    const hot = await h.ownerCreate('通勤方式', '用户骑车通勤', []);
    say(h, '请记住把通勤方式置顶。');
    h.setStripSameSetAfterResolve(true);
    muts = h.mutations();
    const writes = h.writeCalls();
    const hotR = await h.tool('memory_update').execute(upd(hot, 1, { pinned: true }), exec());
    h.setStripSameSetAfterResolve(false);
    assert.equal(hotR.ok, false, JSON.stringify(hotR));
    assert.match(JSON.stringify(hotR), /binding_assertion_unavailable/);
    assert.equal(h.writeCalls(), writes, '热切换缺能力不得发写请求');
    assert.equal(h.mutations(), muts);
    assert.equal(h.row(hot)?.pinned, 0);
    assert.equal(h.row(hot)?.revision, 1);
  } finally { await h.stop(); }
});

test('HF20 S2 V20-06 HF20 Adapter + 真旧 Core HF19/16-18：集合写拒绝、精确 ID 正例', async (t) => {
  for (const n of [19, 18, 17, 16]) {
    const dir = unzipOld(n, 'UMCM_S5_交付包.zip');
    if (dir === null) {
      t.skip(`本机缺 HF${n} 历史交付包，旧 Core 兼容未在本机运行`);
      continue;
    }
    try {
      const appDir = join(dir, 'UMCM_S5_交付包', 'app');
      const version = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8')).version;
      assert.match(version, new RegExp(`hotfix${n}$`), `真旧产物版本 ${version}`);
      const h = await harness({ appDir });
      try {
        const city = await h.ownerCreate('常住城市', '用户住在上海', []);
        const reading = await h.ownerCreate('原作息', '用户每天九点读书', []);
        for (const [label, human, target] of [
          ['exact_text', '请更正每天九点读书这条，置顶。', reading],
          ['scoped exact_subject', '请更正全局的常住城市这条，置顶。', city],
          ['exact_subject 无 hint', '请记住把常住城市置顶。', city],
        ]) {
          say(h, human);
          const muts = h.mutations();
          const writes = h.writeCalls();
          const r = await h.tool('memory_update').execute(
            upd(target, 1, { pinned: true }), exec());
          assert.equal(r.ok, false, `HF${n} ${label}: ${JSON.stringify(r)}`);
          assert.equal(r.data?.reason, 'target_verification_unavailable',
            `HF${n} ${label} reason`);
          assert.equal(h.writeCalls(), writes, `HF${n} ${label} 零写请求`);
          assert.equal(h.mutations(), muts, `HF${n} ${label} 零 mutation`);
          assert.equal(h.row(target)?.revision, 1);
          assert.equal(h.row(target)?.pinned, 0);
        }
        assert.equal(
          h.calls.filter((c) => c.path === '/v1/memory/identity-resolve/v1').length, 0,
          `HF${n} 缺能力时 proof 解析阶段即拒绝，不发 strict 查询`);
        // 精确 ID 不依赖新能力，按原合同成功。
        say(h, `请更正 ${city} 这条，置顶。`);
        const okId = await h.tool('memory_update').execute(
          upd(city, 1, { pinned: true }), exec());
        assert.equal(okId.ok, true, `HF${n} exact ID: ${JSON.stringify(okId)}`);
        assert.equal(h.row(city)?.revision, 2);
        assert.equal(h.row(city)?.pinned, 1);
        assert.equal(envelopes(h).at(-1).targetAuthorization.version, 1);
      } finally { await h.stop(); }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('HF20 S2 V20-06 HF20 Core + HF19 Adapter：旧 v2 两 mode 收紧、scoped 缺口标注', async (t) => {
  const dir = unzipOld(19, 'UMCM_DSH_Go_插件包.zip');
  if (dir === null) {
    t.skip('本机缺 HF19 插件包，旧 Adapter 兼容未在本机运行');
    return;
  }
  try {
    const libDir = join(dir, 'UMCM_DSH_Go_插件包', 'umcm-dsh-go', 'lib');
    const pkg = JSON.parse(readFileSync(
      join(dir, 'UMCM_DSH_Go_插件包', 'umcm-dsh-go', 'package.json'), 'utf8'));
    assert.match(pkg.version, /hotfix19$/, `真旧 Adapter 版本 ${pkg.version}`);
    const h = await harness({ libDir });
    try {
      // 旧 v2 exact_text_unique：跨类别注入后 HF20 Core 按 any 拒绝。
      const a = await h.ownerCreate('原作息', '用户每天九点读书', []);
      say(h, '请忘记每天九点读书这条。');
      let muts = h.mutations();
      h.setWriteHook(async () => {
        await h.ownerCreate('每天九点读书', '用户平时喜欢听音乐', []);
      });
      const r1 = await h.tool('memory_update').execute(forgetArgs(a), exec());
      assert.equal(r1.ok, false, JSON.stringify(r1));
      assert.match(JSON.stringify(r1), /target_ambiguous/);
      assert.equal(h.row(a)?.revision, 1);
      assert.equal(h.mutations(), muts + 1, '仅 owner 注入');
      assert.deepEqual(envelopes(h).at(-1).targetAuthorization.bindingCondition, {
        mode: 'exact_text_unique', slot: '每天九点读书', scopeHint: null,
      });

      // 旧 v2 exact_subject_unique：跨类别注入后同样收紧拒绝。
      const c = await h.ownerCreate('读书时间', '用户每天九点读书', []);
      say(h, '请记住把读书时间置顶。');
      muts = h.mutations();
      h.setWriteHook(async () => {
        await h.ownerCreate('音乐习惯', '读书时间', []);
      });
      const r2 = await h.tool('memory_update').execute(upd(c, 1, { pinned: true }), exec());
      assert.equal(r2.ok, false, JSON.stringify(r2));
      assert.match(JSON.stringify(r2), /target_ambiguous/);
      assert.equal(h.row(c)?.pinned, 0);
      assert.equal(h.mutations(), muts + 1);
      assert.deepEqual(envelopes(h).at(-1).targetAuthorization.bindingCondition, {
        mode: 'exact_subject_unique', slot: '读书时间', scopeHint: null,
      });

      // 已知旧 Adapter 缺口（标注，不宣称只更新 Core 即完全修复）：
      // HF19 Adapter scoped exact_subject 不携 bindingCondition（v1），
      // HF20 Core 无从复核集合，跨类别注入后仍按 v1 快照执行。
      // HF20 Adapter 已恒携断言并要求 sameSet 能力（见上两组测试）。
      const city = await h.ownerCreate('常住城市', '用户住在上海', []);
      say(h, '请更正全局的常住城市这条，置顶。');
      h.setWriteHook(async () => {
        await h.ownerCreate('城市记录', '常住城市', []);
      });
      const gap = await h.tool('memory_update').execute(upd(city, 1, { pinned: true }), exec());
      assert.equal(gap.ok, true, `旧 Adapter scoped 缺口现状: ${JSON.stringify(gap)}`);
      assert.equal(envelopes(h).at(-1).targetAuthorization.version, 1);
      assert.equal(envelopes(h).at(-1).targetAuthorization.bindingCondition, undefined);
      assert.equal(h.row(city)?.pinned, 1);
    } finally { await h.stop(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
