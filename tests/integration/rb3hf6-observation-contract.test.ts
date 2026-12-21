import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import {
  applyMemoryUpdate, confirmPending, getMemory, listPendingConfirmations,
} from '../../src/core/memory';
import { factClaimOf } from '../../src/core/fact-relation';
import { versionStatesOf } from '../../src/core/version-state';
import {
  submitObservation, observationDetail, observationMaintenanceForegroundItems,
} from '../../src/core/observation';
import { UmcmError } from '../../src/contracts/errors';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF6 P0 Observation 参数契约（施工单 §2/§7.1）：evidenceRefs[i].role
 * 显式必填 direct|support|correction，缺失/null/非法经真实 Core HTTP 与
 * 公共 submit 入口结构化 INVALID_INPUT 精确到字段、零副作用、绝不 500；
 * 合法 submit/reverify 结清队列，历史重放身份/回执不变。
 * §7.3 T06 declared claim 合法更正另有 hf1-version-claim.test.ts HF-02
 * （create 重定向 supersede）等价覆盖，本文件补 correct 路径 declared 更正。
 * §7.4 T07-10 确认接续：保护候选无授权不新增互斥 active，合法授权后
 * 同目标更新、旧版保留、待确认结清（HF4-A08 只覆盖无授权保护半程）。
 * 合成夹具、合法种子来源；Go 原件不在本机，不冒充实机结果。
 */
const SRC = 'hf6-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const TEXTS = ['我每周跑步三次', '我饮食偏清淡少油', '我现在每周跑步四次'];

function seed(core: Core, texts: string[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, 'c1',
    texts.map((text, i) => envelope(SRC, 'c1', {
      eventKey: `k${i}-${randomUUID()}`, text, actor: 'human', occurredAtMs: 1000 + i * 1000,
    })))));
  return r.committed.map((c) => c.eventId as number);
}
function manage(core: Core, batchId: string, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function createFact(core: Core, batchId: string, subject: string, text: string,
  eventId: number, quote: string): string {
  const r = manage(core, batchId, [{
    opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
    subjectKey: subject, text, reason: 'seed',
    evidenceRefs: [{ eventId, quote, role: 'direct' }],
  }]);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
  return r.results[0].memoryId as string;
}

type Fixture = {
  root: string; core: Core; base: string; token: string;
  e1: number; e2: number; e3: number; m1: string; m2: string;
  stop: () => Promise<void>;
};
async function setup(): Promise<Fixture> {
  const root = tempRoot('hf6-obs-');
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg); ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const core = openCore(root);
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs, logger: new Logger(paths.logsDir),
    runtime: {
      instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0,
    },
    secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    onStop: () => server.close(),
    collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    sourceBindings: { adapterSourceId: SRC },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const [e1, e2, e3] = seed(core, TEXTS) as [number, number, number];
  const m1 = createFact(core, 'b1', 'exercise_habit', '用户每周跑步三次', e1, TEXTS[0] as string);
  const m2 = createFact(core, 'b2', 'diet_habit', '用户饮食清淡少油', e2, TEXTS[1] as string);
  return {
    root, core, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token: secrets.adapterToken, e1, e2, e3, m1, m2,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      core.close(); removeRoot(root);
    },
  };
}
function legalBody(f: Fixture, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
    granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
    sources: [
      { memoryId: f.m1, revision: 1, role: 'support' },
      { memoryId: f.m2, revision: 1, role: 'support' },
    ],
    evidenceRefs: [
      { eventId: f.e1, quote: TEXTS[0], role: 'direct' },
      { eventId: f.e2, quote: TEXTS[1], role: 'direct' },
    ],
    operationId: `op-${randomUUID()}`, sourceId: SRC,
    restoreEpoch: f.core.store.restoreEpoch(), ...over,
  };
}
async function post(f: Fixture, body: Record<string, unknown>) {
  const res = await fetch(`${f.base}/v1/memory/observation/submit`, {
    method: 'POST',
    headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as any };
}
function snapshot(core: Core): string {
  const n = (sql: string) => core.db.get<{ n: number }>(sql)?.n;
  return JSON.stringify({
    memories: n('SELECT COUNT(*) n FROM memories'),
    revisions: n('SELECT COUNT(*) n FROM memory_revisions'),
    identities: core.db.all('SELECT state,verified_revision,change_generation FROM consolidation_identities ORDER BY id'),
    mutations: n('SELECT COUNT(*) n FROM mutations'),
    queue: core.db.all('SELECT state,target_generation FROM maintenance_queue ORDER BY id'),
    sources: n('SELECT COUNT(*) n FROM memory_sources'),
    links: n('SELECT COUNT(*) n FROM memory_version_links'),
  });
}

test('HF6-OBS-01 HTTP 非法矩阵：缺/null/错 role 等结构化 INVALID_INPUT 精确字段且零副作用', async () => {
  const f = await setup();
  try {
    const before = snapshot(f.core);
    const refs = () => [
      { eventId: f.e1, quote: TEXTS[0], role: 'direct' },
      { eventId: f.e2, quote: TEXTS[1], role: 'direct' },
    ] as Record<string, unknown>[];
    const srcs = () => [
      { memoryId: f.m1, revision: 1, role: 'support' },
      { memoryId: f.m2, revision: 1, role: 'support' },
    ] as Record<string, unknown>[];
    const cases: [string, Record<string, unknown>, RegExp][] = [
      ['缺 role 两条', { evidenceRefs: refs().map(({ role: _r, ...r }) => r) }, /evidenceRefs\[0\]\.role 必填 direct\|support\|correction/],
      ['缺 role 第二条', { evidenceRefs: [refs()[0], { eventId: f.e2, quote: TEXTS[1] }] }, /evidenceRefs\[1\]\.role/],
      ['role null', { evidenceRefs: [{ ...refs()[0], role: null }, refs()[1]] }, /evidenceRefs\[0\]\.role/],
      ['role 错枚举(来源枚举 contradict)', { evidenceRefs: [{ ...refs()[0], role: 'contradict' }, refs()[1]] }, /evidenceRefs\[0\]\.role/],
      ['role 非字符串', { evidenceRefs: [{ ...refs()[0], role: 1 }, refs()[1]] }, /evidenceRefs\[0\]\.role/],
      ['缺 evidenceRefs', { evidenceRefs: undefined }, /evidenceRefs 必填/],
      ['evidenceRefs 非数组', { evidenceRefs: { eventId: f.e1 } }, /evidenceRefs 必填/],
      ['evidenceRefs 项非对象', { evidenceRefs: ['x', refs()[1]] }, /evidenceRefs\[0\] 必须是对象/],
      ['evidenceRefs 未知字段', { evidenceRefs: [{ ...refs()[0], bogus: 1 }, refs()[1]] }, /evidenceRefs\[0\]\.bogus/],
      ['空 quote', { evidenceRefs: [{ ...refs()[0], quote: '  ' }, refs()[1]] }, /evidenceRefs\[0\]\.quote.*empty_quote/],
      ['缺 quote', { evidenceRefs: [{ eventId: f.e1, role: 'direct' }, refs()[1]] }, /evidenceRefs\[0\]\.quote/],
      ['eventId 0', { evidenceRefs: [{ ...refs()[0], eventId: 0 }, refs()[1]] }, /evidenceRefs\[0\]\.eventId/],
      ['eventId 字符串', { evidenceRefs: [{ ...refs()[0], eventId: String(f.e1) }, refs()[1]] }, /evidenceRefs\[0\]\.eventId/],
      ['缺 sources', { sources: undefined }, /sources 必填/],
      ['sources 项 null', { sources: [null, srcs()[1]] }, /sources\[0\] 必须是对象/],
      ['sources role 用证据枚举 direct', { sources: [{ ...srcs()[0], role: 'direct' }, srcs()[1]] }, /sources\[0\]\.role 必填 support\|contradict\|context/],
      ['sources revision 0', { sources: [{ ...srcs()[0], revision: 0 }, srcs()[1]] }, /sources\[0\]\.revision/],
      ['sources revision 字符串', { sources: [{ ...srcs()[0], revision: '1' }, srcs()[1]] }, /sources\[0\]\.revision/],
      ['sources memoryId 缺失', { sources: [{ revision: 1, role: 'support' }, srcs()[1]] }, /sources\[0\]\.memoryId/],
      ['claim 混入 entityKey', {
        sources: [{ ...srcs()[0], claim: { objectKey: 'x', stance: 'affirm', entityKey: 'u' } }, srcs()[1]],
      }, /sources\[0\]\.claim 未知字段 entityKey/],
      ['claim stance 非法', {
        sources: [{ ...srcs()[0], claim: { objectKey: 'x', stance: 'yes' } }, srcs()[1]],
      }, /sources\[0\]\.claim\.stance/],
      ['缺 topicKey', { topicKey: undefined }, /topicKey 必填/],
      ['缺 facetKey', { facetKey: undefined }, /facetKey 必填/],
      ['facetKey 纯标点', { facetKey: '!!!' }, /facetKey 规范化后为空/],
      ['granularity 非法', { granularity: 'huge' }, /granularity 必填 overview\|aspect\|detail/],
      ['historyMode 非法', { historyMode: 'past' }, /historyMode 必填 current\|trajectory/],
      ['scope 非法', { scope: 'team' }, /scope 必填 global\|project\|conversation/],
      ['未知顶层字段', { bogusField: 1 }, /未知字段 bogusField/],
    ];
    for (const [name, over, re] of cases) {
      const body = legalBody(f, over);
      for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
      const r = await post(f, body);
      assert.equal(r.status, 400, `${name}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.ok, false, name);
      assert.equal(r.json.error.code, 'INVALID_INPUT', name);
      assert.equal(r.json.error.retryable, false, name);
      assert.match(r.json.error.message, re, name);
      assert.equal(snapshot(f.core), before, `${name} 不得产生副作用`);
    }
  } finally { await f.stop(); }
});

test('HF6-OBS-02 公共 submit 入口同合同：缺 role 直接调用 INVALID_INPUT 零副作用', async () => {
  const f = await setup();
  try {
    const before = snapshot(f.core);
    assert.throws(() => submitObservation(f.core.db, f.core.store, {
      scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
      granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
      sources: [
        { memoryId: f.m1, revision: 1, role: 'support' },
        { memoryId: f.m2, revision: 1, role: 'support' },
      ],
      evidenceRefs: [
        { eventId: f.e1, quote: TEXTS[0] },
        { eventId: f.e2, quote: TEXTS[1], role: 'direct' },
      ] as never,
      reason: 'hf6', restoreEpoch: f.core.store.restoreEpoch(),
    }), (err: unknown) => err instanceof UmcmError
      && err.code === 'INVALID_INPUT' && err.status === 400 && err.retryable === false
      && /evidenceRefs\[0\]\.role/.test(err.message));
    assert.equal(snapshot(f.core), before);
  } finally { await f.stop(); }
});

test('HF6-OBS-03 合法 submit active + 同 operationId 精确重放身份/账本不变', async () => {
  const f = await setup();
  try {
    const body = legalBody(f);
    const first = await post(f, body);
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.data.committed, true);
    assert.equal(first.json.data.state, 'active');
    const hashBefore = f.core.db.get<{ request_sha256: string }>(
      'SELECT request_sha256 FROM mutations WHERE source_id=? AND operation_id=?',
      SRC, body.operationId as string)?.request_sha256;
    assert.ok(hashBefore);
    const mid = snapshot(f.core);
    const replay = await post(f, body);
    assert.equal(replay.status, 200, JSON.stringify(replay.json));
    assert.equal(replay.json.data.replayed, true);
    assert.equal(replay.json.data.identityId, first.json.data.identityId);
    assert.equal(replay.json.data.memoryId, first.json.data.memoryId);
    assert.equal(replay.json.data.revision, first.json.data.revision);
    assert.equal(snapshot(f.core), mid, '重放不得新增 mutation/revision/来源');
    assert.equal(f.core.db.get<{ request_sha256: string }>(
      'SELECT request_sha256 FROM mutations WHERE source_id=? AND operation_id=?',
      SRC, body.operationId as string)?.request_sha256, hashBefore);
  } finally { await f.stop(); }
});

test('HF6-OBS-04 reverify：缺 role 400 队列保留 awaiting，合法 reverify active 且队列 done', async () => {
  const f = await setup();
  try {
    const first = await post(f, legalBody(f));
    assert.equal(first.json.data.state, 'active', JSON.stringify(first.json));
    const identityId = first.json.data.identityId as string;
    const sup = manage(f.core, 'b3', [{
      opId: 'o1', action: 'supersede', targetId: f.m1, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: '用户现在每周跑步四次', reason: 'changed',
      evidenceRefs: [{ eventId: f.e3, quote: TEXTS[2], role: 'direct' }],
    }]);
    assert.equal(sup.results[0].outcome, 'applied', JSON.stringify(sup));
    const fg = observationMaintenanceForegroundItems(f.core.db, {});
    const item = (fg.items as Record<string, unknown>[]).find((i) => i.identityId === identityId);
    assert.ok(item, `foreground 应列待核验事项: ${JSON.stringify(fg)}`);
    assert.equal(item.nextStep, 'reverify_with_current_sources');
    const targetGeneration = item.targetGeneration as number;
    const rv = (refs: unknown[]) => legalBody(f, {
      reverify: true, expectedGeneration: targetGeneration,
      sources: [
        { memoryId: f.m1, revision: 2, role: 'support' },
        { memoryId: f.m2, revision: 1, role: 'support' },
      ],
      evidenceRefs: refs,
    });
    const before = snapshot(f.core);
    const bad = await post(f, rv([
      { eventId: f.e3, quote: TEXTS[2] },
      { eventId: f.e2, quote: TEXTS[1] },
    ]));
    assert.equal(bad.status, 400, JSON.stringify(bad.json));
    assert.equal(bad.json.error.code, 'INVALID_INPUT');
    assert.match(bad.json.error.message, /evidenceRefs\[0\]\.role/);
    assert.equal(snapshot(f.core), before, '缺 role reverify 不得结清队列或推进版本');
    const good = await post(f, rv([
      { eventId: f.e3, quote: TEXTS[2], role: 'direct' },
      { eventId: f.e2, quote: TEXTS[1], role: 'direct' },
    ]));
    assert.equal(good.status, 200, JSON.stringify(good.json));
    assert.equal(good.json.data.committed, true);
    assert.equal(good.json.data.state, 'active');
    assert.equal(good.json.data.identityId, identityId);
    assert.equal(good.json.data.revision, 2);
    assert.equal(f.core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
      identityId)?.n, 0);
    assert.ok((f.core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='done'",
      identityId)?.n ?? 0) >= 1);
    const detail = observationDetail(f.core.db, f.core.store, identityId);
    assert.equal(detail.state, 'active');
    assert.equal(detail.eligible, true);
  } finally { await f.stop(); }
});

test('HF6-OBS-05 错误分类不吞：错 ID 404/版本竞争 409/证据未摄入 deferred/quote 不符 400', async () => {
  const f = await setup();
  try {
    const notFound = await post(f, legalBody(f, {
      sources: [
        { memoryId: 'no-such-memory', revision: 1, role: 'support' },
        { memoryId: f.m2, revision: 1, role: 'support' },
      ],
    }));
    assert.equal(notFound.status, 404, JSON.stringify(notFound.json));
    assert.equal(notFound.json.error.code, 'NOT_FOUND');

    const conflict = await post(f, legalBody(f, {
      sources: [
        { memoryId: f.m1, revision: 99, role: 'support' },
        { memoryId: f.m2, revision: 1, role: 'support' },
      ],
    }));
    assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
    assert.equal(conflict.json.error.code, 'OPERATION_CONFLICT');

    const deferred = await post(f, legalBody(f, {
      evidenceRefs: [
        { eventId: 999999, quote: '尚未摄入的原文', role: 'direct' },
        { eventId: f.e2, quote: TEXTS[1], role: 'direct' },
      ],
    }));
    assert.equal(deferred.status, 200, JSON.stringify(deferred.json));
    assert.equal(deferred.json.data.committed, false);
    assert.equal(deferred.json.data.outcome, 'deferred');
    assert.equal(deferred.json.data.reason, 'evidence_not_ingested');

    const mismatch = await post(f, legalBody(f, {
      evidenceRefs: [
        { eventId: f.e1, quote: '与原文不一致的引文', role: 'direct' },
        { eventId: f.e2, quote: TEXTS[1], role: 'direct' },
      ],
    }));
    assert.equal(mismatch.status, 400, JSON.stringify(mismatch.json));
    assert.equal(mismatch.json.error.code, 'INVALID_INPUT');
    assert.match(mismatch.json.error.message, /quote_mismatch/);
  } finally { await f.stop(); }
});

test('HF6-T06 declared claim 合法 correct 更正：新 revision 不继承旧 claim 值，旧版与来源保留', async () => {
  const root = tempRoot('hf6-t06-'); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      '林小岚住在上海，工作室也在上海。',
      '更正一下，我从来不住上海，一直住在杭州，工作室也在杭州。',
    ]) as [number, number];
    const claim = (objectKey: string, extra: Record<string, unknown> = {}) => ({
      entityKey: 'lin_xiaolan', aspectKey: 'residence_city', objectKey,
      qualifierKey: null, stance: 'affirm', temporal: 'current', ...extra,
    });
    const first = manage(core, 'b1', [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: 'lin_residence', text: '林小岚住在上海，工作室也在上海。', reason: 'seed',
      evidenceRefs: [{ eventId: e1, quote: '林小岚住在上海，工作室也在上海。', role: 'direct' }],
      claim: claim('shanghai'),
    }]);
    assert.equal(first.results[0].outcome, 'applied', JSON.stringify(first));
    const id = first.results[0].memoryId as string;
    const cur1 = factClaimOf(core.db, id, 1);
    assert.equal(cur1.state, 'declared');
    if (cur1.state === 'declared') assert.equal(cur1.claim.objectKey, 'shanghai');
    const fixed = manage(core, 'b2', [{
      opId: 'o1', action: 'correct', targetId: id, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: '林小岚一直住在杭州，工作室也在杭州。',
      reason: 'correction',
      evidenceRefs: [{
        eventId: e2, quote: '更正一下，我从来不住上海，一直住在杭州，工作室也在杭州。', role: 'correction',
      }],
      claim: claim('hangzhou', { relation: 'correction', relatedMemoryId: id, relatedRevision: 1 }),
    }]);
    assert.equal(fixed.results[0].outcome, 'applied', JSON.stringify(fixed));
    assert.equal(fixed.results[0].memoryId, id);
    assert.equal(fixed.results[0].revision, 2);
    const row = getMemory(core.db, id);
    assert.equal(row?.text, '林小岚一直住在杭州，工作室也在杭州。');
    assert.equal(row?.status, 'active');
    const cur2 = factClaimOf(core.db, id, 2);
    assert.equal(cur2.state, 'declared');
    if (cur2.state === 'declared') assert.equal(cur2.claim.objectKey, 'hangzhou');
    const old1 = factClaimOf(core.db, id, 1);
    assert.equal(old1.state, 'declared');
    if (old1.state === 'declared') assert.equal(old1.claim.objectKey, 'shanghai');
    const states = versionStatesOf(core.db, id);
    assert.equal(states[0].factStatus, 'erroneous');
    assert.equal(states[1].factStatus, 'asserted');
    // 来源保留：旧版证据与新版纠正证据各绑精确版本
    assert.deepEqual(core.db.all<{ revision: number; event_id: number; role: string }>(
      'SELECT revision,event_id,role FROM memory_sources WHERE memory_id=? ORDER BY revision,event_id', id)
      .map((r) => ({ revision: r.revision, event_id: r.event_id, role: r.role })),
    [
      { revision: 1, event_id: e1, role: 'direct' },
      { revision: 2, event_id: e2, role: 'correction' },
    ]);
  } finally { core.close(); removeRoot(root); }
});

test('HF6-T07-10 保护候选：无授权拒绝不新增互斥 active，合法授权同目标更新旧版保留待确认结清', async () => {
  const root = tempRoot('hf6-t0710-'); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      '我工作时倾向于独自完成任务',
      '最近几个项目我都主动找伙伴合作，以后也想多合作',
    ]) as [number, number];
    const explicit = applyMemoryUpdate(core.db, core.store, {
      action: 'create', sourceId: SRC, operationId: 'exp1', scope: 'global', scopeId: '*',
      kind: 'preference', subjectKey: 'work_style', text: '用户工作时倾向于独自完成任务',
      userAuthorized: true, restoreEpoch: core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: e1, quote: '我工作时倾向于独自完成任务', role: 'direct' }],
    } as never, { owner: false });
    const targetId = explicit.memoryId as string;
    const actives = () => core.db.all<{ id: string; text: string; revision: number }>(
      "SELECT id,text,revision FROM memories WHERE status='active' ORDER BY created_ms,id");
    assert.deepEqual(actives().map((a) => a.text), ['用户工作时倾向于独自完成任务']);
    // 无授权：协作新值只能 review 受保护，不新增互斥 active、不覆盖旧值
    const doubt = manage(core, 'b1', [{
      opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*',
      subjectKey: 'collaboration_preference', text: '用户倾向于与伙伴合作完成工作',
      reason: 'changed',
      evidenceRefs: [{ eventId: e2, quote: '最近几个项目我都主动找伙伴合作，以后也想多合作', role: 'direct' }],
    }]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    assert.equal(doubt.results[0].code, 'user_confirmed_protected');
    assert.equal(doubt.results[0].nextStep, 'user_decision');
    assert.deepEqual(actives().map((a) => a.text), ['用户工作时倾向于独自完成任务']);
    assert.equal(getMemory(core.db, targetId)?.revision, 1);
    const pending = listPendingConfirmations(core.db, {});
    assert.equal(pending.length, 1, JSON.stringify(pending));
    const pendingId = doubt.results[0].memoryId as string;
    // 合法明确授权（所有者确认候选 apply_as_revision）：同目标 rev2，
    // 旧版保留、待确认结清、仍单 active。
    const applied = confirmPending(core.db, core.store, {
      memoryId: pendingId, decision: 'apply_as_revision',
    });
    assert.equal(applied.outcome, 'executed', JSON.stringify(applied));
    const row = getMemory(core.db, targetId);
    assert.equal(row?.revision, 2);
    assert.equal(row?.text, '用户倾向于与伙伴合作完成工作');
    assert.equal(row?.status, 'active');
    assert.deepEqual(actives().map((a) => a.id), [targetId]);
    const states = versionStatesOf(core.db, targetId);
    assert.equal(states.length, 2);
    assert.notEqual(states[0].factStatus, 'asserted');
    assert.equal(states[1].factStatus, 'asserted');
    assert.equal(core.db.get<{ text: string }>(
      'SELECT text FROM memory_revisions WHERE memory_id=? AND revision=1', targetId)?.text,
    '用户工作时倾向于独自完成任务');
    assert.equal(listPendingConfirmations(core.db, {}).length, 0, '原待确认应结清');
  } finally { core.close(); removeRoot(root); }
});
