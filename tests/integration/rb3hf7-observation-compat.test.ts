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
  submitObservation, observationDetail, observationMaintenanceForegroundItems,
} from '../../src/core/observation';
import { UmcmError } from '../../src/contracts/errors';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF7-01 Observation 全调用契约兼容（施工单 §3）：HF5 Go A T09 真实成功
 * submit 形状（含 identityId、expectedGeneration、3 sources 2support+1context
 * 带 claim、3 evidenceRefs 2direct+1correction、reverify=true）在 HF6 被
 * 未知字段白名单误拒；HF7 恢复 identityId 只读一致性核对兼容，经真实
 * HTTP 与公共 submitObservation 入口在隔离 DB 验证（旧 ID 映射到隔离库
 * 实际 identity/revision/eventId，不删除 identityId 简化测试）。
 * identityId 不进入 ledger canonical hash：同 operationId 带/不带
 * identityId 精确重放历史回执；错 identityId 新请求明确拒绝且不改变
 * 稳定目标；缺/null/错 evidence role 仍 400 零副作用（HF6 修复保留）。
 */
const SRC = 'hf7-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const TEXTS = [
  '《雾岛来信》用水彩上色。',
  '上一本绘本也是水彩画的。',
  '展览海报是用油画画的。',
  '更正：那张展览海报其实是用丙烯画的。',
];
const T09_TEXT = '在目前记录的三件作品中，林小岚最常用的创作媒材仍是水彩：《雾岛来信》和上一本绘本都用水彩；展览海报已更正为丙烯。依据由三件变为两件水彩作品，这只是现有样本内的倾向，不足以推断所有创作。';

function seed(core: Core): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, 'c1',
    TEXTS.map((text, i) => envelope(SRC, 'c1', {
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
  e: number[]; m1: string; m2: string; m3: string;
  identityId: string; targetGeneration: number; initBody: Record<string, unknown>;
  stop: () => Promise<void>;
};

/** 正式种子：合法归纳 v1（旧无 identityId 形状）→ 来源修订 → 待核验 v1。 */
async function setup(): Promise<Fixture> {
  const root = tempRoot('hf7-obs-');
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
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const e = seed(core);
  const m1 = createFact(core, 'b1', 'work_wudao', '《雾岛来信》用水彩上色', e[0] as number, TEXTS[0] as string);
  const m2 = createFact(core, 'b2', 'work_prev_book', '上一本绘本用水彩', e[1] as number, TEXTS[1] as string);
  const m3 = createFact(core, 'b3', 'work_poster', '展览海报用油画', e[2] as number, TEXTS[2] as string);
  const f = {
    root, core, base, token: secrets.adapterToken, e, m1, m2, m3,
    identityId: '', targetGeneration: -1, initBody: {} as Record<string, unknown>,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      core.close(); removeRoot(root);
    },
  } as Fixture;
  // v1：旧无 identityId 形状（HF5/HF6 均合法），context 来源为海报 rev1。
  f.initBody = {
    scope: 'global', scopeId: '*', topicKey: '林小岚创作媒材', facetKey: '最常用媒材',
    granularity: 'aspect', kind: 'fact',
    text: '在目前记录的三件作品中，林小岚最常用的创作媒材是水彩。',
    sources: [
      { memoryId: m1, revision: 1, role: 'support', claim: { objectKey: 'watercolor', stance: 'affirm', aspectKey: 'medium' } },
      { memoryId: m2, revision: 1, role: 'support', claim: { objectKey: 'watercolor', stance: 'affirm', aspectKey: 'medium' } },
      { memoryId: m3, revision: 1, role: 'context', claim: { objectKey: 'oil', stance: 'affirm', aspectKey: 'medium' } },
    ],
    evidenceRefs: [
      { eventId: e[0], quote: TEXTS[0], role: 'direct' },
      { eventId: e[1], quote: TEXTS[1], role: 'direct' },
      { eventId: e[2], quote: TEXTS[2], role: 'direct' },
    ],
    operationId: 'op-hf7-init', sourceId: SRC, restoreEpoch: core.store.restoreEpoch(),
  };
  const init = await post(f, 'submit', f.initBody);
  assert.equal(init.status, 200, JSON.stringify(init.json));
  assert.equal(init.json.data.state, 'active');
  assert.equal(init.json.data.revision, 1);
  f.identityId = init.json.data.identityId as string;
  // 来源修订：海报更正为丙烯（m3 rev2，证据 e4 correction）→ 待核验。
  const sup = manage(core, 'b4', [{
    opId: 'o1', action: 'supersede', targetId: m3, expectedRevision: 1,
    scope: 'global', scopeId: '*', text: '展览海报用丙烯', reason: 'correction',
    evidenceRefs: [{ eventId: e[3], quote: TEXTS[3], role: 'correction' }],
  }]);
  assert.equal(sup.results[0].outcome, 'applied', JSON.stringify(sup));
  const fg = observationMaintenanceForegroundItems(core.db, {});
  const item = (fg.items as Record<string, unknown>[]).find((i) => i.identityId === f.identityId);
  assert.ok(item, `foreground 应列待核验事项: ${JSON.stringify(fg)}`);
  assert.equal(item.nextStep, 'reverify_with_current_sources');
  f.targetGeneration = item.targetGeneration as number;
  const detail = observationDetail(core.db, core.store, f.identityId);
  assert.equal(detail.state, 'pending_verification', JSON.stringify(detail));
  assert.equal(detail.eligible, false);
  assert.equal(detail.verifiedRevision, 1);
  return f;
}

/** T09 原成功 shape，identity/revision/eventId 映射到隔离库实际 ID。 */
function t09Body(f: Fixture, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    scope: 'global', scopeId: '*', topicKey: '林小岚创作媒材', facetKey: '最常用媒材',
    granularity: 'aspect', kind: 'fact', text: T09_TEXT,
    sources: [
      { memoryId: f.m1, revision: 1, role: 'support', claim: { objectKey: 'watercolor', stance: 'affirm', aspectKey: 'medium' } },
      { memoryId: f.m2, revision: 1, role: 'support', claim: { objectKey: 'watercolor', stance: 'affirm', aspectKey: 'medium' } },
      { memoryId: f.m3, revision: 2, role: 'context', claim: { objectKey: 'acrylic', stance: 'affirm', aspectKey: 'medium' } },
    ],
    evidenceRefs: [
      { eventId: f.e[0], quote: TEXTS[0], role: 'direct' },
      { eventId: f.e[1], quote: TEXTS[1], role: 'direct' },
      { eventId: f.e[3], quote: TEXTS[3], role: 'correction' },
    ],
    identityId: f.identityId, expectedGeneration: f.targetGeneration, reverify: true,
    operationId: 'op-hf7-t09', sourceId: SRC, restoreEpoch: f.core.store.restoreEpoch(),
    ...over,
  };
}
async function post(f: Fixture, action: string, body: Record<string, unknown>) {
  const res = await fetch(`${f.base}/v1/memory/observation/${action}`, {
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
    identities: core.db.all(
      'SELECT id,state,verified_revision,change_generation FROM consolidation_identities ORDER BY id'),
    mutations: n('SELECT COUNT(*) n FROM mutations'),
    queue: core.db.all('SELECT state,target_generation FROM maintenance_queue ORDER BY id'),
    sources: n('SELECT COUNT(*) n FROM memory_sources'),
    links: n('SELECT COUNT(*) n FROM memory_version_links'),
  });
}

test('HF7-01 T09 原 shape（含 identityId）HTTP reverify → v2 active eligible、队列 done；负例零副作用不耗幂等', async () => {
  const f = await setup();
  try {
    assert.equal(f.targetGeneration, 2, '映射后 targetGeneration 与 T09 原 expectedGeneration=2 同值');
    const before = snapshot(f.core);
    const refs = () => (t09Body(f).evidenceRefs as Record<string, unknown>[]).map((r) => ({ ...r }));
    // 负例全部复用最终 operationId：任一被账本消费都会使后续成功变冲突/重放。
    const negatives: [string, Record<string, unknown>, number, RegExp][] = [
      ['缺 role', t09Body(f, { evidenceRefs: refs().map(({ role: _r, ...r }) => r) }), 400, /evidenceRefs\[0\]\.role 必填 direct\|support\|correction/],
      ['null role', t09Body(f, { evidenceRefs: [{ ...refs()[0], role: null }, refs()[1], refs()[2]] }), 400, /evidenceRefs\[0\]\.role/],
      ['错 role(contradict)', t09Body(f, { evidenceRefs: [{ ...refs()[0], role: 'contradict' }, refs()[1], refs()[2]] }), 400, /evidenceRefs\[0\]\.role/],
      ['错 identityId(不存在)', t09Body(f, { identityId: randomUUID() }), 400, /identityId 与 scope\/scopeId\/topicKey\/facetKey\/granularity 解析的稳定归纳身份不一致/],
      ['identityId 非字符串', t09Body(f, { identityId: 42 }), 400, /identityId 必须是|identityId 必填/],
      ['identityId 空串', t09Body(f, { identityId: '' }), 400, /identityId/],
      ['错 scope 携 identityId', t09Body(f, { scope: 'project', scopeId: 'p1' }), 401, /scopedGovernanceV1/], // HF14-01：未绑定 project 治理先于 identity 一致性被门禁拒绝（仍零副作用）
      ['错 facet 携 identityId', t09Body(f, { facetKey: '其他方面' }), 400, /identityId 与/],
      ['错 granularity 携 identityId', t09Body(f, { granularity: 'detail' }), 400, /identityId 与/],
      ['未知字段', t09Body(f, { bogusField: 1 }), 400, /未知字段 bogusField/],
      ['submit 携 limit', t09Body(f, { limit: 10 }), 400, /submit 不接受字段 limit（属于 .*分页）/],
      ['submit 携 associations', t09Body(f, { associations: [{ memoryId: f.m1 }] }), 400, /submit 不接受字段 associations（属于 candidates）/],
      ['submit 携 mode', t09Body(f, { mode: 'status' }), 400, /submit 不接受字段 mode（属于 maintenance）/],
      ['错 expectedGeneration', t09Body(f, { expectedGeneration: f.targetGeneration + 99 }), 409, /expectedGeneration/],
    ];
    for (const [name, body, status, re] of negatives) {
      const r = await post(f, 'submit', body);
      assert.equal(r.status, status, `${name}: ${JSON.stringify(r.json)}`);
      assert.equal(r.json.ok, false, name);
      assert.match(r.json.error.message, re, name);
      assert.equal(snapshot(f.core), before, `${name} 不得产生副作用/消耗幂等/结清队列`);
    }
    // 稳定目标未被错 identityId 改变：仍待核验 v1、代次不变。
    const still = observationDetail(f.core.db, f.core.store, f.identityId);
    assert.equal(still.state, 'pending_verification');
    assert.equal(still.changeGeneration, f.targetGeneration);

    // 修正后同一 operationId 正常结清（负例未消耗幂等）。
    const good = await post(f, 'submit', t09Body(f));
    assert.equal(good.status, 200, JSON.stringify(good.json));
    assert.equal(good.json.data.committed, true);
    assert.equal(good.json.data.identityId, f.identityId);
    assert.equal(good.json.data.revision, 2);
    assert.equal(good.json.data.state, 'active');
    const detail = observationDetail(f.core.db, f.core.store, f.identityId);
    assert.equal(detail.state, 'active');
    assert.equal(detail.eligible, true);
    assert.equal(detail.verifiedRevision, 2);
    assert.equal(f.core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
      f.identityId)?.n, 0);
    assert.ok((f.core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='done'",
      f.identityId)?.n ?? 0) >= 1);
  } finally { await f.stop(); }
});

test('HF7-02 精确重放与 hash 语义：identityId 不入 canonical，同 operationId 带/不带/历史形状重放不重复写', async () => {
  const f = await setup();
  try {
    const good = await post(f, 'submit', t09Body(f));
    assert.equal(good.status, 200, JSON.stringify(good.json));
    const hash = f.core.db.get<{ request_sha256: string }>(
      'SELECT request_sha256 FROM mutations WHERE source_id=? AND operation_id=?',
      SRC, 'op-hf7-t09')?.request_sha256;
    assert.ok(hash);
    const mid = snapshot(f.core);

    // 精确重放（含 identityId）：历史回执 + 当前资格，不新增 revision/mutation。
    const replay = await post(f, 'submit', t09Body(f));
    assert.equal(replay.status, 200, JSON.stringify(replay.json));
    assert.equal(replay.json.data.replayed, true);
    assert.equal(replay.json.data.identityId, f.identityId);
    assert.equal(replay.json.data.revision, 2);
    assert.equal(replay.json.data.eligible, true);
    assert.equal(snapshot(f.core), mid);

    // 同 operationId 去掉 identityId：canonical 不含该字段，仍精确重放
    // （HF5 HTTP 丢弃 identityId 后落账的历史请求同理）。
    const noId = t09Body(f); delete noId.identityId;
    const replayNoId = await post(f, 'submit', noId);
    assert.equal(replayNoId.status, 200, JSON.stringify(replayNoId.json));
    assert.equal(replayNoId.json.data.replayed, true);
    assert.equal(replayNoId.json.data.identityId, f.identityId);
    assert.equal(snapshot(f.core), mid);

    // 历史初始请求（落账时无 identityId）携 identityId 重放：取得历史
    // 回执 + 当前投影，不重复写。
    const histReplay = await post(f, 'submit', { ...f.initBody, identityId: f.identityId });
    assert.equal(histReplay.status, 200, JSON.stringify(histReplay.json));
    assert.equal(histReplay.json.data.replayed, true);
    assert.equal(histReplay.json.data.identityId, f.identityId);
    assert.equal(snapshot(f.core), mid);
    assert.equal(f.core.db.get<{ request_sha256: string }>(
      'SELECT request_sha256 FROM mutations WHERE source_id=? AND operation_id=?',
      SRC, 'op-hf7-t09')?.request_sha256, hash, '重放不得改写历史 hash');

    // 新 operationId 同内容（Adapter 带/不带 identityId 产生不同
    // operationId 的收敛路径）：无旧 expectedGeneration 时 noop，
    // 不新增 revision；identityId null 视为未提供。
    for (const [label, over] of [
      ['带 identityId', { identityId: f.identityId }],
      ['不带 identityId', { identityId: undefined }],
      ['identityId null', { identityId: null }],
    ] as [string, Record<string, unknown>][]) {
      const body = t09Body(f, { operationId: `op-hf7-again-${label}`, ...over });
      delete body.expectedGeneration;
      if (body.identityId === undefined) delete body.identityId;
      const r = await post(f, 'submit', body);
      assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
      // 既有回执投影把 noop 经 replay 形状返回（outcome=replayed）；
      // 本项只断言不新增 revision/身份变化（见下方 snapshot 比较）。
      assert.equal(r.json.data.committed, true, label);
      assert.equal(r.json.data.identityId, f.identityId, label);
      assert.equal(r.json.data.revision, 2, label);
    }
    const afterNoop = JSON.parse(snapshot(f.core)) as Record<string, unknown>;
    const midObj = JSON.parse(mid) as Record<string, unknown>;
    assert.equal(afterNoop.revisions, midObj.revisions, 'noop 不得新增 revision');
    assert.deepEqual(afterNoop.identities, midObj.identities);

    // 已确认同义 facet + identityId：稳定解析经 confirmedSynonymFacetKey
    // 命中同一 identity，核对通过且不新增 revision。
    const syn = t09Body(f, {
      operationId: 'op-hf7-synonym', facetKey: '常用媒材',
      confirmedSynonymFacetKey: '最常用媒材', identityId: f.identityId,
    });
    delete syn.expectedGeneration;
    const synR = await post(f, 'submit', syn);
    assert.equal(synR.status, 200, JSON.stringify(synR.json));
    assert.equal(synR.json.data.identityId, f.identityId);
    assert.equal(synR.json.data.revision, 2);

    // 新目标携既有 identityId / 不存在 identityId：拒绝且不建新身份、
    // 不改变既有稳定目标。
    const beforeNew = snapshot(f.core);
    for (const [label, over] of [
      ['新 facet 携既有 identityId', { facetKey: '全新方面', identityId: f.identityId }],
      ['新 topic 携不存在 identityId', { topicKey: '全新主题', identityId: randomUUID() }],
    ] as [string, Record<string, unknown>][]) {
      const body = t09Body(f, { operationId: `op-hf7-${label}`, ...over });
      delete body.expectedGeneration;
      const r = await post(f, 'submit', body);
      assert.equal(r.status, 400, `${label}: ${JSON.stringify(r.json)}`);
      assert.match(r.json.error.message, /identityId 与/, label);
      assert.equal(snapshot(f.core), beforeNew, label);
    }
  } finally { await f.stop(); }
});

test('HF7-03 公共 submitObservation 同合同：T09 shape 成功、错 identityId 拒绝零副作用', async () => {
  const f = await setup();
  try {
    const input = {
      scope: 'global' as const, scopeId: '*', topicKey: '林小岚创作媒材', facetKey: '最常用媒材',
      granularity: 'aspect' as const, kind: 'fact', text: T09_TEXT,
      sources: [
        { memoryId: f.m1, revision: 1, role: 'support' as const, claim: { objectKey: 'watercolor', stance: 'affirm' as const, aspectKey: 'medium' } },
        { memoryId: f.m2, revision: 1, role: 'support' as const, claim: { objectKey: 'watercolor', stance: 'affirm' as const, aspectKey: 'medium' } },
        { memoryId: f.m3, revision: 2, role: 'context' as const, claim: { objectKey: 'acrylic', stance: 'affirm' as const, aspectKey: 'medium' } },
      ],
      evidenceRefs: [
        { eventId: f.e[0] as number, quote: TEXTS[0] as string, role: 'direct' as const },
        { eventId: f.e[1] as number, quote: TEXTS[1] as string, role: 'direct' as const },
        { eventId: f.e[3] as number, quote: TEXTS[3] as string, role: 'correction' as const },
      ],
      reason: 'foreground_submit', identityId: f.identityId,
      expectedGeneration: f.targetGeneration, reverify: true,
      operationId: 'op-hf7-public', sourceId: SRC, restoreEpoch: f.core.store.restoreEpoch(),
    };
    const before = snapshot(f.core);
    assert.throws(
      () => submitObservation(f.core.db, f.core.store, { ...input, identityId: randomUUID() }),
      (err: unknown) => err instanceof UmcmError && err.code === 'INVALID_INPUT'
        && /identityId 与/.test(err.message));
    assert.equal(snapshot(f.core), before, '错 identityId 公共入口零副作用');
    // 无 operationId 公共路径同样先核对、零副作用。
    const { operationId: _op, sourceId: _src, ...noOp } = input;
    assert.throws(
      () => submitObservation(f.core.db, f.core.store, { ...noOp, identityId: randomUUID() }),
      (err: unknown) => err instanceof UmcmError && /identityId 与/.test(err.message));
    assert.equal(snapshot(f.core), before);
    const out = submitObservation(f.core.db, f.core.store, input);
    assert.equal(out.committed, true, JSON.stringify(out));
    assert.equal(out.identityId, f.identityId);
    assert.equal(out.revision, 2);
    assert.equal(out.state, 'active');
    const detail = observationDetail(f.core.db, f.core.store, f.identityId);
    assert.equal(detail.eligible, true);
    assert.equal(f.core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
      f.identityId)?.n, 0);
  } finally { await f.stop(); }
});

test('HF7-04 非 submit action 既有提取语义不新增拒绝：candidates/detail/maintenance 携已知不适用字段仍可读', async () => {
  const f = await setup();
  try {
    const before = snapshot(f.core);
    const cand = await post(f, 'candidates', {
      scope: 'global', scopeId: '*', identityId: f.identityId, text: '忽略字段',
    });
    assert.equal(cand.status, 200, JSON.stringify(cand.json));
    const det = await post(f, 'detail', {
      identityId: f.identityId, scope: 'global', scopeId: '*', text: '忽略字段',
    });
    assert.equal(det.status, 200, JSON.stringify(det.json));
    assert.equal(det.json.data.identityId, f.identityId);
    assert.equal(det.json.data.state, 'pending_verification');
    const maint = await post(f, 'maintenance', {
      mode: 'status', identityId: f.identityId, text: '忽略字段',
    });
    assert.equal(maint.status, 200, JSON.stringify(maint.json));
    const fg = await post(f, 'maintenance', { mode: 'foreground', scope: 'global', scopeId: '*' });
    assert.equal(fg.status, 200, JSON.stringify(fg.json));
    assert.equal(snapshot(f.core), before, '读 action 不得产生写入');
  } finally { await f.stop(); }
});
