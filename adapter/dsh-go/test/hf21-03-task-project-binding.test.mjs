/**
 * HF21-03 Adapter：task/project 名称 proof 原子绑定。
 * 真 buildTools + 真 Core HTTP/SQLite，owner 仅建夹具/注入竞态，
 * 零模型。读唯一 -> owner 注入同名/alias/改名 -> 受测写零写
 * （mutation 只计 owner 注入）；合法唯一名称、精确 ID、无关
 * 变化、普通进度自治保留。旧版组合用历史交付包真 dist/adapter
 * 解包（HF20 优先本机旧工作树，HF16-19 交付 zip），不 mock
 * 版本：新 Adapter+旧 Core 名称派生零写拒绝/精确 ID 兼容，
 * 旧 Adapter+新 Core 缺 proof fail closed/普通进度与 owner 保留。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { execFileSync } from 'node:child_process';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LIB = join(APP, 'adapter', 'dsh-go', 'lib');
const WORKSPACE_CANDIDATES = [
  join(APP, '..', '..', '..', '..'),
  join(homedir(), 'workspace'),
];
const req = createRequire(import.meta.url);
const SRC = 'hf21-03-src';
const CONV = 'conv-1';
const PHRASES = ['记住', '更正', '请忘记', '请解除', '请删除'];
let execSeq = 0;
const exec = () => ({ callId: `hf21-03-${++execSeq}`, agent: { session: { id: CONV } } });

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

  const root = helpers.tempRoot('umcm-hf21-03-');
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
  let listTransform = null;
  const client = {
    connection: inner.connection,
    call: async (method, path, opts = {}) => {
      calls.push({ method, path, body: opts.body });
      if (method === 'POST' && ['/v1/projects', '/v1/tasks'].includes(path)
        && writeHook !== null) {
        const hook = writeHook;
        writeHook = null;
        await hook();
      }
      const result = await inner.call(method, path, opts);
      if (method === 'GET' && ['/v1/projects', '/v1/tasks'].includes(path)
        && listTransform !== null) {
        return listTransform(path, result);
      }
      return result;
    },
  };
  const tools = buildTools({
    config, client, collector, state, logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  const ownerProject = async (name, aliases = []) => {
    const r = await post('/v1/projects', {
      operationId: `proj-${randomUUID()}`, sourceId: SRC, action: 'create', name, aliases,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.projectId;
  };
  const ownerUpdateProject = async (projectId, extra) => {
    const r = await post('/v1/projects', {
      operationId: `proj-upd-${randomUUID()}`, sourceId: SRC, action: 'update',
      projectId, ...extra,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
  };
  const ownerArchiveProject = async (projectId) => {
    const r = await post('/v1/projects', {
      operationId: `proj-arc-${randomUUID()}`, sourceId: SRC, action: 'archive', projectId,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
  };
  const ownerTask = async (title, goal = '目标甲', extra = {}) => {
    const r = await post('/v1/tasks', {
      operationId: `task-${randomUUID()}`, sourceId: SRC, action: 'create',
      patch: { title, goal, state: 'active' },
      evidenceRefs: [], userAuthorized: true, ...extra,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data.task.taskId;
  };
  const ownerUpdateTask = async (taskId, expectedRevision, patch) => {
    const r = await post('/v1/tasks', {
      operationId: `task-upd-${randomUUID()}`, sourceId: SRC, action: 'update',
      taskId, expectedRevision, patch, evidenceRefs: [], userAuthorized: true,
    }, secrets.ownerToken);
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    return r.json.data;
  };
  return {
    core, base, secrets, post, ingest, setHuman, calls,
    tool: (n) => tools.find((t) => t.name === n),
    ownerProject, ownerUpdateProject, ownerArchiveProject, ownerTask, ownerUpdateTask,
    setWriteHook: (fn) => { writeHook = fn; },
    setListTransform: (fn) => { listTransform = fn; },
    boundProject: () => core.db.get(
      'SELECT project_id FROM conversations WHERE source_id=? AND native_id=?', SRC, CONV,
    )?.project_id ?? null,
    taskRow: (id) => core.db.get(
      'SELECT title,goal,state,revision,authority FROM tasks WHERE id=?', id),
    mutations: () => core.db.get('SELECT COUNT(*) n FROM mutations').n,
    writeCalls: () => calls.filter((c) => c.method === 'POST'
      && ['/v1/tasks', '/v1/projects'].includes(c.path)).length,
    lastWriteBody: (path) => [...calls].reverse()
      .find((c) => c.method === 'POST' && c.path === path)?.body,
    stop: async () => {
      await new Promise((r) => server.close(() => r()));
      core.close();
      helpers.removeRoot(root);
    },
  };
}

let humanSeq = 0;
function say(h, text) {
  const key = `hf21-03-k${++humanSeq}`;
  h.ingest(text, key);
  h.setHuman(text, key);
}

/** 旧版实物定位：HF20 优先旧工作树 dist/adapter，其余交付 zip 解包。 */
function oldApp(n) {
  if (n === 20) {
    for (const w of WORKSPACE_CANDIDATES) {
      const app = join(w, 'umcm_realbehavior_rework3_hotfix20_work',
        'project', 'UMCM_S5_交付包', 'app');
      if (existsSync(join(app, 'dist', 'src', 'transport', 'http.js'))) return app;
    }
  }
  const zip = WORKSPACE_CANDIDATES
    .map((w) => join(w, `umcm_realbehavior_rework3_hotfix${n}_delivery`, 'UMCM_S5_交付包.zip'))
    .find((z) => existsSync(z));
  if (!zip) return null;
  const dir = mkdtempSync(join(tmpdir(), `umcm-hf21-03-old${n}-`));
  // 只解真 dist/adapter/migrations（整包证据体积大，不入 tmpfs）。
  execFileSync('unzip', ['-q', '-o', zip,
    'UMCM_S5_交付包/app/dist/*', 'UMCM_S5_交付包/app/adapter/dsh-go/lib/*',
    'UMCM_S5_交付包/app/adapter/dsh-go/package.json',
    'UMCM_S5_交付包/app/migrations/*', 'UMCM_S5_交付包/app/package.json',
    '-d', dir]);
  return join(dir, 'UMCM_S5_交付包', 'app');
}
function assertOldVersion(appDir, n) {
  const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
  assert.match(pkg.version, new RegExp(`hotfix${n}$`), `真旧产物版本 ${pkg.version}`);
}

test('HF21-03 项目竞态：name→alias / alias→name / 改名注入 / 候选消失均受测零写', async () => {
  const h = await harness();
  try {
    const p1 = await h.ownerProject('项目甲', ['甲别名']);
    // name -> alias 注入（原探针）
    say(h, '请绑定项目甲');
    let n = h.mutations();
    h.setWriteHook(async () => { await h.ownerProject('项目乙', ['项目甲']); });
    let r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.data.committed, false);
    assert.equal(h.mutations() - n, 1, '仅 owner 注入一项 mutation');
    assert.equal(h.boundProject(), null);
    assert.equal(h.lastWriteBody('/v1/projects').bindingCondition.mode,
      'project_name_or_alias');
    assert.equal(h.lastWriteBody('/v1/projects').bindingCondition.slot, '项目甲');
  } finally { await h.stop(); }

  const h2 = await harness();
  try {
    const p1 = await h2.ownerProject('项目甲', ['甲别名']);
    // alias -> name 注入
    say(h2, '请绑定甲别名');
    let n = h2.mutations();
    h2.setWriteHook(async () => { await h2.ownerProject('甲别名'); });
    let r = await h2.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h2.mutations() - n, 1);
    assert.equal(h2.boundProject(), null);
    // 改名注入：既有项目改 alias 撞名
    const pOther = await h2.ownerProject('项目乙');
    say(h2, '请绑定项目甲');
    n = h2.mutations();
    h2.setWriteHook(async () => {
      await h2.ownerUpdateProject(pOther, { aliases: ['项目甲'] });
    });
    r = await h2.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h2.mutations() - n, 1);
    assert.equal(h2.boundProject(), null);
    // 候选消失：目标改名
    const h3 = await harness();
    try {
      const q1 = await h3.ownerProject('项目甲');
      say(h3, '请绑定项目甲');
      const m = h3.mutations();
      h3.setWriteHook(async () => {
        await h3.ownerUpdateProject(q1, { name: '项目丙' });
      });
      const rr = await h3.tool('project_bind').execute({ projectId: q1 }, exec());
      assert.equal(rr.ok, false, JSON.stringify(rr));
      assert.equal(h3.mutations() - m, 1);
      assert.equal(h3.boundProject(), null);
    } finally { await h3.stop(); }
  } finally { await h2.stop(); }
});

test('HF21-03 项目正例：合法唯一名称/同 ID 去重/无关变化/精确 ID；歧义与截断零写', async () => {
  const h = await harness();
  try {
    // name 与 alias 同时命中、重复 alias 同 ID 去重
    const p1 = await h.ownerProject('项目甲', ['项目甲', '项目甲']);
    say(h, '请绑定项目甲');
    let n = h.mutations();
    h.setWriteHook(async () => { await h.ownerProject('无关项目'); });
    let r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.mutations() - n, 2, 'owner 无关新增 + 受测绑定');
    assert.equal(h.boundProject(), p1);
    // 已读歧义：零 POST
    await h.ownerProject('项目乙', ['项目甲']);
    say(h, '请绑定项目甲');
    n = h.mutations();
    const w = h.writeCalls();
    r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, false);
    assert.equal(h.mutations(), n);
    assert.equal(h.writeCalls(), w, '已读歧义不发送写请求');
    // 精确 ID：另一项目 alias 等于 ID 字符串不构成歧义
    say(h, `请绑定${p1}`);
    r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.lastWriteBody('/v1/projects').bindingCondition.mode, 'exact_id');
    assert.equal(h.lastWriteBody('/v1/projects').bindingCondition.slot, p1);
    // 模型伪造 proof 参数：未知字段零写
    say(h, '请绑定项目甲');
    n = h.mutations();
    r = await h.tool('project_bind').execute({
      projectId: p1,
      bindingCondition: { version: 1, mode: 'exact_id', slot: p1, targetId: p1 },
    }, exec());
    assert.equal(r.ok, false);
    assert.equal(h.mutations(), n);
    // 截断/畸形列表 unavailable：nextCursor 畸形与畸形行均零 POST
    const p2 = await h.ownerProject('项目丁');
    say(h, '请绑定项目丁');
    h.setListTransform((path, result) => (path === '/v1/projects'
      ? { ...result, nextCursor: 42 } : result));
    const w2 = h.writeCalls();
    r = await h.tool('project_bind').execute({ projectId: p2 }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h.writeCalls(), w2);
    h.setListTransform((path, result) => (path === '/v1/projects'
      ? { ...result, items: [...(result.items ?? []), { projectId: 'bad-row' }] }
      : result));
    r = await h.tool('project_bind').execute({ projectId: p2 }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h.writeCalls(), w2);
    h.setListTransform(null);
    // archived 候选计入全集（原合同）：归档同名使已读歧义
    const pArch = await h.ownerProject('项目丁', []);
    await h.ownerArchiveProject(pArch);
    say(h, '请绑定项目丁');
    const w3 = h.writeCalls();
    r = await h.tool('project_bind').execute({ projectId: p2 }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h.writeCalls(), w3);
  } finally { await h.stop(); }
});

test('HF21-03 任务竞态：重名插入/改名注入受测零写，合法唯一/无关变化/精确 ID 正例', async () => {
  const h = await harness();
  try {
    const t1 = await h.ownerTask('发布清单');
    say(h, '请记住把发布清单标记完成。');
    let n = h.mutations();
    h.setWriteHook(async () => { await h.ownerTask('发布清单', '不同任务目标'); });
    let r = await h.tool('task_update').execute(
      { taskId: t1, expectedRevision: 1, state: 'done' }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.data.committed, false);
    assert.equal(h.mutations() - n, 1, '仅 owner 注入');
    assert.equal(h.taskRow(t1).state, 'active');
    assert.equal(h.taskRow(t1).revision, 1);
    assert.equal(h.lastWriteBody('/v1/tasks').bindingCondition.mode, 'title');
    // 已读歧义零 POST
    say(h, '请记住把发布清单标记完成。');
    const w = h.writeCalls();
    r = await h.tool('task_update').execute(
      { taskId: t1, expectedRevision: 1, state: 'done' }, exec());
    assert.equal(r.ok, false);
    assert.equal(h.writeCalls(), w);
    // 精确 ID 正例（同标题另一任务不影响 ID 绑定）
    say(h, `请记住把${t1}标记完成。`);
    r = await h.tool('task_update').execute(
      { taskId: t1, expectedRevision: 1, state: 'done' }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.taskRow(t1).state, 'done');
    assert.equal(h.lastWriteBody('/v1/tasks').bindingCondition.mode, 'exact_id');
  } finally { await h.stop(); }

  const h2 = await harness();
  try {
    const t1 = await h2.ownerTask('发布清单');
    const tOther = await h2.ownerTask('其他任务');
    // 改名注入：另一任务改名为同标题
    say(h2, '请记住把发布清单标记完成。');
    let n = h2.mutations();
    h2.setWriteHook(async () => {
      await h2.ownerUpdateTask(tOther, 1, { title: '发布清单' });
    });
    let r = await h2.tool('task_update').execute(
      { taskId: t1, expectedRevision: 1, state: 'done' }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h2.mutations() - n, 1);
    assert.equal(h2.taskRow(t1).state, 'active');
  } finally { await h2.stop(); }

  const h3 = await harness();
  try {
    const t1 = await h3.ownerTask('发布清单');
    // 合法唯一标题 + 无关变化放行
    say(h3, '请记住把发布清单标记完成。');
    h3.setWriteHook(async () => { await h3.ownerTask('无关任务'); });
    const r = await h3.tool('task_update').execute(
      { taskId: t1, expectedRevision: 1, state: 'done' }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h3.taskRow(t1).state, 'done');
    assert.equal(h3.taskRow(t1).revision, 2);
    // expectedRevision 过期：零写冲突
    const t2 = await h3.ownerTask('唯一任务');
    say(h3, '请记住把唯一任务标记完成。');
    const n = h3.mutations();
    const r2 = await h3.tool('task_update').execute(
      { taskId: t2, expectedRevision: 99, state: 'done' }, exec());
    assert.equal(r2.ok, false, JSON.stringify(r2));
    assert.equal(h3.mutations(), n);
    assert.equal(h3.taskRow(t2).state, 'active');
  } finally { await h3.stop(); }
});

test('HF21-03 任务自治与 noChange：普通进度保留、真 noChange 零写、歧义不假 noChange', async () => {
  const h = await harness();
  try {
    const t1 = await h.ownerTask('发布清单');
    // 普通 uncertain 进度（无明确授权）保留，不携 proof
    h.setHuman('今天聊聊天气。', `hf21-03-plain-${++humanSeq}`);
    h.ingest('今天聊聊天气。', `hf21-03-plain-ev-${humanSeq}`);
    let r = await h.tool('task_update').execute({
      taskId: t1, expectedRevision: 1, progressUncertain: ['可能已发版'],
    }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.lastWriteBody('/v1/tasks').bindingCondition, undefined);
    assert.equal(h.lastWriteBody('/v1/tasks').userAuthorized, false);
    // 真 noChange：已 done + 明确授权同目标，零 POST
    const t2 = await h.ownerTask('已完成任务');
    await h.ownerUpdateTask(t2, 1, { state: 'done' });
    say(h, '请记住把已完成任务标记完成。');
    const w = h.writeCalls();
    const n = h.mutations();
    r = await h.tool('task_update').execute(
      { taskId: t2, expectedRevision: 2, state: 'done' }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.data.receipt.noChange, true);
    assert.equal(h.writeCalls(), w);
    assert.equal(h.mutations(), n);
    // 歧义同名 + 已 done：不得假 noChange
    await h.ownerTask('已完成任务', '另一目标');
    say(h, '请记住把已完成任务标记完成。');
    r = await h.tool('task_update').execute(
      { taskId: t2, expectedRevision: 2, state: 'done' }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h.writeCalls(), w);
    assert.equal(h.mutations(), n + 1, '仅 owner 新建同名任务');
  } finally { await h.stop(); }
});

test('HF21-03 分页全集：第二页候选计入唯一性，完整分页合法绑定成功', async () => {
  const h = await harness();
  try {
    const p1 = await h.ownerProject('项目甲');
    // owner 夹具直插 150 个无关项目（真实 HTTP 分页读取两页）。
    h.core.db.transaction(() => {
      for (let i = 0; i < 150; i += 1) {
        h.core.db.run(
          "INSERT INTO projects(id,name,aliases_json,status,updated_ms) VALUES(?,?, '[]','active',0)",
          `page-${String(i).padStart(3, '0')}`, `分页项目${i}`,
        );
      }
    });
    say(h, '请绑定项目甲');
    let r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.boundProject(), p1);
    const listCalls = h.calls.filter(
      (c) => c.method === 'GET' && c.path === '/v1/projects').length;
    assert.ok(listCalls >= 2, `完整分页应读两页，实际 ${listCalls}`);
    // 第二页出现同名候选：已读歧义零 POST（不只看第一页）。
    h.core.db.run(
      "INSERT INTO projects(id,name,aliases_json,status,updated_ms) VALUES('zzzz-dup','项目甲','[]','active',0)",
    );
    say(h, '请绑定项目甲');
    const w = h.writeCalls();
    const n = h.mutations();
    r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h.writeCalls(), w);
    assert.equal(h.mutations(), n);
  } finally { await h.stop(); }
});

test('HF21-03 丢响应 replay：同 operationId 同 body 保留回执，名称变歧义不伪装失败', async () => {
  const h = await harness();
  try {
    const p1 = await h.ownerProject('项目甲');
    say(h, '请绑定项目甲');
    const r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    const body = h.lastWriteBody('/v1/projects');
    await h.ownerProject('项目乙', ['项目甲']);
    const n = h.mutations();
    const replay = await h.post('/v1/projects', body);
    assert.equal(replay.json.ok, true, JSON.stringify(replay.json));
    assert.equal(replay.json.data.replayed, true);
    assert.equal(h.mutations(), n);
    assert.equal(h.boundProject(), p1);
  } finally { await h.stop(); }
});

test('HF21-03 HF21 Adapter + HF20 Core：名称派生零写拒绝，精确 ID 兼容', async (t) => {
  const old = oldApp(20);
  if (old === null) { t.skip('本机缺 HF20 旧树/交付包'); return; }
  assertOldVersion(old, 20);
  const h = await harness({ appDir: old, libDir: LIB });
  try {
    const p1 = await h.ownerProject('项目甲');
    say(h, '请绑定项目甲');
    let n = h.mutations();
    let w = h.writeCalls();
    let r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.data.committed, false);
    assert.equal(h.mutations(), n, '旧 Core 名称绑定零写');
    assert.equal(h.writeCalls(), w, '不向旧 Core 发送名称派生写');
    assert.equal(h.boundProject(), null);
    const t1 = await h.ownerTask('发布清单');
    say(h, '请记住把发布清单标记完成。');
    n = h.mutations(); w = h.writeCalls();
    r = await h.tool('task_update').execute(
      { taskId: t1, expectedRevision: 1, state: 'done' }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h.mutations(), n);
    assert.equal(h.writeCalls(), w);
    assert.equal(h.taskRow(t1).state, 'active');
    // 精确 ID legacy 通路兼容（不携 proof）
    say(h, `请绑定${p1}`);
    r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.boundProject(), p1);
    assert.equal(h.lastWriteBody('/v1/projects').bindingCondition, undefined);
    say(h, `请记住把${t1}标记完成。`);
    r = await h.tool('task_update').execute(
      { taskId: t1, expectedRevision: 1, state: 'done' }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(h.taskRow(t1).state, 'done');
    assert.equal(h.lastWriteBody('/v1/tasks').bindingCondition, undefined);
  } finally { await h.stop(); }
});

test('HF21-03 HF20 Adapter + HF21 Core：缺 proof 受保护写 fail closed，普通进度/owner 保留', async (t) => {
  const old = oldApp(20);
  if (old === null) { t.skip('本机缺 HF20 旧树/交付包'); return; }
  assertOldVersion(old, 20);
  const h = await harness({ appDir: APP, libDir: join(old, 'adapter', 'dsh-go', 'lib') });
  try {
    const p1 = await h.ownerProject('项目甲');
    say(h, '请绑定项目甲');
    let n = h.mutations();
    let r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h.mutations(), n, '旧 Adapter 名称绑定零写');
    assert.equal(h.boundProject(), null);
    // 旧 Adapter 精确 ID 同样无 proof，Core 无法区分派生来源，fail closed
    say(h, `请绑定${p1}`);
    r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h.mutations(), n);
    assert.equal(h.boundProject(), null);
    const t1 = await h.ownerTask('发布清单');
    say(h, '请记住把发布清单标记完成。');
    n = h.mutations();
    r = await h.tool('task_update').execute(
      { taskId: t1, expectedRevision: 1, state: 'done' }, exec());
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(h.mutations(), n);
    assert.equal(h.taskRow(t1).state, 'active');
    // 普通 uncertain 进度保留
    h.setHuman('今天聊聊天气。', `hf21-03-old-plain-${++humanSeq}`);
    r = await h.tool('task_update').execute({
      taskId: t1, expectedRevision: 1, progressUncertain: ['可能已发版'],
    }, exec());
    assert.equal(r.ok, true, JSON.stringify(r));
    // owner 保留
    const ownerBind = await h.post('/v1/projects', {
      operationId: 'hf21-03-owner-bind', sourceId: SRC, action: 'bind',
      projectId: p1, conversation: { sourceId: SRC, conversationId: CONV },
    }, h.secrets.ownerToken);
    assert.equal(ownerBind.json.ok, true, JSON.stringify(ownerBind.json));
    assert.equal(h.boundProject(), p1);
  } finally { await h.stop(); }
});

for (const nOld of [19, 18, 17, 16]) {
  test(`HF21-03 HF${nOld} 旧实物组合：新 Adapter+旧 Core 名称拒/ID 通，旧 Adapter+新 Core 缺 proof 拒`, async (t) => {
    const old = oldApp(nOld);
    if (old === null) { t.skip(`本机缺 HF${nOld} 历史交付包`); return; }
    assertOldVersion(old, nOld);
    const h = await harness({ appDir: old, libDir: LIB });
    try {
      const p1 = await h.ownerProject('项目甲');
      say(h, '请绑定项目甲');
      const n = h.mutations();
      const w = h.writeCalls();
      let r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
      assert.equal(r.ok, false, `HF${nOld} Core 名称绑定应拒绝: ${JSON.stringify(r)}`);
      assert.equal(h.mutations(), n);
      assert.equal(h.writeCalls(), w);
      say(h, `请绑定${p1}`);
      r = await h.tool('project_bind').execute({ projectId: p1 }, exec());
      assert.equal(r.ok, true, `HF${nOld} Core 精确 ID 应兼容: ${JSON.stringify(r)}`);
      assert.equal(h.boundProject(), p1);
    } finally { await h.stop(); }
    const h2 = await harness({
      appDir: APP, libDir: join(old, 'adapter', 'dsh-go', 'lib'),
    });
    try {
      const p1 = await h2.ownerProject('项目甲');
      say(h2, '请绑定项目甲');
      const n = h2.mutations();
      const r = await h2.tool('project_bind').execute({ projectId: p1 }, exec());
      assert.equal(r.ok, false, `HF${nOld} Adapter 缺 proof 应拒绝: ${JSON.stringify(r)}`);
      assert.equal(h2.mutations(), n);
      assert.equal(h2.boundProject(), null);
    } finally { await h2.stop(); }
  });
}
