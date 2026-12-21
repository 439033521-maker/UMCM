import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import {
  applyCollaborativeBatchSafe, collaborativeCapabilities, collaborativeEvidenceView,
} from '../../src/core/collaborative';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { applyProjectWrite } from '../../src/core/task';
import { conversationScopeId } from '../../src/core/identity';
import { UmcmError } from '../../src/contracts/errors';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF9-01/02 跨来源证据闭环（施工单 §3-4、§7）：
 * - 异源 global 目标经 memory_sources 精确版本绑定取得原文，caller/origin 分离；
 * - scope/伪 caller/错 revision/控制/资格不越权且不泄露存在性与计数；
 * - legacy 省略新字段与 HF8 逐字段一致（黄金矩阵另见 hf8-04）；
 * - Go T09 形状（两水彩一丙烯、摘要≠原文）经真实 HTTP 全链 reverify 结清队列。
 * fixture 正式构造（ingest/manage/project/observation 正式入口）；仅对抗性
 * 状态（派生分类、撤销标记、非自动召回、手工绑定不合格行）用 SQL 布置，
 * 目标操作本身不手工填成功。ID 全部动态读回，不抄 Go 原件 ID。
 */
const SEED = 'hf9-seed';
const ADAPTER = 'hf9-adapter';
const OTHER = 'hf9-other';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};

type Fixture = {
  root: string; core: Core; base: string; token: string; ownerToken: string;
  stop: () => Promise<void>;
};
async function setup(opts: { bindings?: boolean; collaborative?: boolean } = {}): Promise<Fixture> {
  const root = tempRoot('hf9-');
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
    collaborativePolicy: opts.collaborative === false ? { ...ON, enabled: false } : ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    ...(opts.bindings === false ? {} : { sourceBindings: { adapterSourceId: ADAPTER } }),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  for (const s of [SEED, ADAPTER, OTHER]) {
    core.store.registerSource({ sourceId: s, host: 'test', profile: 'test', version: '1', capabilities: {} });
  }
  return {
    root, core, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token: secrets.adapterToken, ownerToken: secrets.ownerToken,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      core.close(); removeRoot(root);
    },
  };
}
let evSeq = 0;
function ingest(core: Core, source: string, conv: string, text: string,
  opts: { actor?: string; occurredAtMs?: number; supersedesEventKey?: string } = {}): number {
  evSeq += 1;
  const r = ingestBatch(core.db, core.store, parseBatch(batch(source, conv, [
    envelope(source, conv, {
      eventKey: `k${evSeq}-${randomUUID()}`, text, actor: (opts.actor ?? 'human') as never,
      occurredAtMs: opts.occurredAtMs ?? 1000 + evSeq * 1000,
      ...(opts.supersedesEventKey ? { supersedesEventKey: opts.supersedesEventKey } : {}),
    }),
  ])));
  return r.committed[0]?.eventId as number;
}
function manage(core: Core, source: string, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `b-${randomUUID()}`, sourceId: source,
    restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function createFact(core: Core, source: string, subject: string, text: string,
  eventId: number, quote: string, scope = 'global', scopeId = '*'): string {
  const r = manage(core, source, [{
    opId: 'o1', action: 'create', kind: 'fact', scope, scopeId,
    subjectKey: subject, text, reason: 'seed',
    evidenceRefs: [{ eventId, quote, role: 'direct' }],
  }]);
  assert.equal(r.results[0]?.outcome, 'applied', JSON.stringify(r));
  return r.results[0]?.memoryId as string;
}
function linked(core: Core, targetMemoryId: string, over: Record<string, unknown> = {}) {
  return collaborativeEvidenceView(core.db, core.store, {
    conversationId: 'live', sourceId: ADAPTER, targetMemoryId,
    targetEvidenceMode: 'linked_current', callerTrusted: true,
    restoreEpoch: core.store.restoreEpoch(), ...over,
  } as never);
}
async function post(f: Fixture, path: string, body: unknown, token = f.token) {
  const res = await fetch(`${f.base}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as any };
}

test('HF9-01a 异源 global：legacy 只得当前提问，linked 得绑定原文；无目标不泄露', async () => {
  const f = await setup();
  try {
    const seedText = '上一本绘本也是水彩画的。';
    const seedEv = ingest(f.core, SEED, 'old', seedText);
    const target = createFact(f.core, SEED, 'seed_t07_07_m2', '林小岚上一本绘本使用水彩创作。', seedEv, seedText);
    const qEv = ingest(f.core, ADAPTER, 'live', '我最常用的创作媒材是什么？');
    // legacy（旧 Adapter 省略新字段）：HF8 形状逐字段，无新字段。
    const legacy = collaborativeEvidenceView(f.core.db, f.core.store, {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target,
      currentEventId: qEv, restoreEpoch: f.core.store.restoreEpoch(),
    });
    assert.equal(legacy.total, 1);
    assert.equal(legacy.items[0]?.eventId, qEv);
    assert.equal('target' in legacy, false);
    assert.equal('linkedToTarget' in (legacy.items[0] as object), false);
    // 无目标普通查询：只 caller 本地，不枚举异源。
    const noTarget = collaborativeEvidenceView(f.core.db, f.core.store, {
      conversationId: 'live', sourceId: ADAPTER,
    });
    assert.deepEqual(noTarget.items.map((i) => i.eventId), [qEv]);
    // linked：current 优先、linked 次之，origin 保留，覆盖独立计数。
    const view = linked(f.core, target, { currentEventId: qEv });
    assert.equal(view.total, 2);
    assert.deepEqual(view.items.map((i) => i.eventId), [qEv, seedEv]);
    assert.equal(view.items[0]?.current, true);
    assert.equal(view.items[0]?.linkedToTarget, false);
    assert.equal(view.items[1]?.linkedToTarget, true);
    assert.equal(view.items[1]?.targetRevision, 1);
    assert.equal(view.items[1]?.sourceRole, 'direct');
    assert.equal(view.items[1]?.sourceId, SEED);
    assert.equal(view.items[1]?.text, seedText);
    assert.equal(view.currentEvidence?.eventId, qEv);
    assert.equal(view.resolvedRevision, 1);
    assert.deepEqual(view.target, {
      memoryId: target, revision: 1, requestedRevision: null,
      status: 'linked_available', linkedTotal: 1, linkedReturned: 1,
      nextStep: 'use_linked_evidence',
    });
    assert.equal(view.viewStatus, 'current');
    assert.ok(view.viewId?.startsWith('ev1.'));
    // 显式正确 revision 同结果；capabilities 声明。
    assert.equal(linked(f.core, target, { targetRevision: 1 }).target?.linkedTotal, 1);
    assert.equal(collaborativeCapabilities(ON).linkedTargetEvidenceV1, true);
    assert.equal(collaborativeCapabilities({ ...ON, enabled: false }).linkedTargetEvidenceV1, false);
  } finally { await f.stop(); }
});

test('HF9-01a 同源跨会话 + 重合去重 + 同名 conversation 异源不串', async () => {
  const f = await setup();
  try {
    const localText = '本地会话里说过的话。';
    const localEv = ingest(f.core, ADAPTER, 'live', localText);
    const crossText = '同源另一会话的原话。';
    const crossEv = ingest(f.core, ADAPTER, 'other-conv', crossText);
    const target = createFact(f.core, ADAPTER, 'same_source_fact', '同源事实摘要。', crossEv, crossText);
    // attach 本地事件到同一版本（重合：local 且 linked）。
    const att = manage(f.core, ADAPTER, [{
      opId: 'o1', action: 'attach_evidence', targetId: target, expectedRevision: 1,
      scope: 'global', scopeId: '*', reason: 'attach',
      evidenceRefs: [{ eventId: localEv, quote: localText, role: 'support' }],
    }]);
    assert.equal(att.results[0]?.outcome, 'applied', JSON.stringify(att));
    // 同名 conversation 异源无关事件不得串入 local。
    const alienEv = ingest(f.core, OTHER, 'live', '异源同名会话的无关话。');
    const view = linked(f.core, target, { currentEventId: localEv });
    assert.equal(view.total, 2, JSON.stringify(view.items));
    assert.deepEqual(view.items.map((i) => i.eventId), [localEv, crossEv]);
    assert.equal(view.items[0]?.linkedToTarget, true, '重合项标 linked 且只算一次');
    assert.equal(view.target?.linkedTotal, 2);
    assert.equal(view.items.some((i) => i.eventId === alienEv), false);
  } finally { await f.stop(); }
});

test('HF9-01b scope/伪 caller/错 revision/不存在：统一不可用不泄露', async () => {
  const f = await setup();
  try {
    const qEv = ingest(f.core, ADAPTER, 'live', '当前提问。');
    // conversation scope 目标：绑定 caller pair 才可读。
    const convText = '会话内事实原话。';
    const convEv = ingest(f.core, ADAPTER, 'live', convText);
    const convTarget = createFact(f.core, ADAPTER, 'conv_fact', '会话事实。', convEv, convText,
      'conversation', conversationScopeId(ADAPTER, 'live'));
    assert.equal(linked(f.core, convTarget).target?.status, 'linked_available');
    const crossConv = linked(f.core, convTarget, { conversationId: 'elsewhere' });
    assert.equal(crossConv.target?.status, 'unavailable');
    assert.equal(crossConv.target?.revision, null);
    assert.equal(crossConv.target?.linkedTotal, null);
    assert.equal(crossConv.items.some((i) => i.eventId === convEv), false);
    // project scope：可信会话绑定才可读；模型自报/未绑定会话不可用。
    const proj = applyProjectWrite(f.core.db, f.core.store, {
      operationId: `p-${randomUUID()}`, sourceId: ADAPTER, action: 'create', name: 'HF9 项目',
    } as never, { owner: true });
    const projectId = (proj.receipt as { projectId: string }).projectId;
    const seedText = '项目事实原话。';
    const seedEv = ingest(f.core, SEED, 'seed-proj', seedText);
    for (const [src, conv] of [[SEED, 'seed-proj'], [ADAPTER, 'live']] as const) {
      applyProjectWrite(f.core.db, f.core.store, {
        operationId: `bind-${randomUUID()}`, sourceId: src, action: 'bind', projectId,
        conversation: { sourceId: src, conversationId: conv }, userAuthorized: true,
      } as never, { owner: true });
    }
    const projTarget = createFact(f.core, SEED, 'proj_fact', '项目事实。', seedEv, seedText, 'project', projectId);
    assert.equal(linked(f.core, projTarget).target?.status, 'linked_available');
    const unbound = linked(f.core, projTarget, { conversationId: 'unbound-conv' });
    assert.equal(unbound.target?.status, 'unavailable');
    assert.equal(unbound.items.some((i) => i.eventId === seedEv), false);
    // 伪 caller（未经服务端绑定核验）fail closed。
    const forged = linked(f.core, projTarget, { callerTrusted: false });
    assert.equal(forged.target?.status, 'unavailable');
    assert.equal(forged.items.some((i) => i.eventId === seedEv), false);
    // 不存在与跨 scope 同形（不泄露存在性/计数），本地证据仍返回。
    const missing = linked(f.core, 'no-such-memory', { currentEventId: qEv });
    assert.equal(missing.target?.status, 'unavailable');
    assert.equal(missing.target?.linkedTotal, null);
    assert.equal(missing.currentEvidence?.eventId, qEv);
    // 错 revision：已授权目标明确 stale，不返回旧证据、不偷换新版。
    const stale = linked(f.core, projTarget, { targetRevision: 99 });
    assert.equal(stale.target?.status, 'stale_revision');
    assert.equal(stale.target?.revision, 1);
    assert.equal(stale.target?.requestedRevision, 99);
    assert.equal(stale.target?.linkedTotal, null);
    assert.equal(stale.items.some((i) => i.linkedToTarget), false);
    // allowedScopes 不含目标 scope 时不可用。
    assert.equal(linked(f.core, projTarget, { allowedScopes: ['global'] }).target?.status, 'unavailable');
    // 非自动召回目标不经 linked 旁路放大（对抗性状态布置）。
    f.core.db.run('UPDATE memories SET auto_recall=0 WHERE id=?', projTarget);
    assert.equal(linked(f.core, projTarget).target?.status, 'unavailable');
    f.core.db.run('UPDATE memories SET auto_recall=1 WHERE id=?', projTarget);
    // retire 后不可用。
    const ret = manage(f.core, SEED, [{
      opId: 'o1', action: 'retire', targetId: projTarget, expectedRevision: 1,
      scope: 'project', scopeId: projectId, reason: 'retire', evidenceRefs: [],
    }]);
    assert.equal(ret.results[0]?.outcome, 'applied', JSON.stringify(ret));
    assert.equal(linked(f.core, projTarget).target?.status, 'unavailable');
  } finally { await f.stop(); }
});

test('HF9-01b linked 资格：助手/派生/撤销/非 current 绑定行不入，current 只认当轮 pair', async () => {
  const f = await setup();
  try {
    const goodText = '合法真人原话。';
    const goodEv = ingest(f.core, SEED, 'old', goodText);
    const target = createFact(f.core, SEED, 'elig_fact', '资格事实。', goodEv, goodText);
    // 对抗性绑定不合格行（正式 create 不会产生，验证读取侧共同资格判定）。
    const assistantEv = ingest(f.core, SEED, 'old', '助手说的话。', { actor: 'assistant' });
    const derivedEv = ingest(f.core, SEED, 'old', '召回派生内容。');
    f.core.db.run(
      `INSERT OR REPLACE INTO event_source_class(event_id,origin_kind,extract_eligible,independent_of_recall,certainty,classifier,basis_json,classified_ms)
       VALUES(?,'umcm_recall_block',0,0,'verified','test','{}',1)`, derivedEv);
    const revokedEv = ingest(f.core, SEED, 'old', '已撤销原话。');
    f.core.db.run("UPDATE events SET extract_error='forget_control:ctl-x' WHERE id=?", revokedEv);
    const staleEv = ingest(f.core, SEED, 'old', '旧版本事件原话。');
    f.core.db.run('UPDATE events SET is_current=0 WHERE id=?', staleEv);
    for (const ev of [assistantEv, derivedEv, revokedEv, staleEv]) {
      f.core.db.run('INSERT INTO memory_sources(memory_id,revision,event_id,role) VALUES(?,1,?,?)',
        target, ev, 'direct');
    }
    const qEv = ingest(f.core, ADAPTER, 'live', '当前提问。');
    const view = linked(f.core, target, { currentEventId: qEv });
    assert.equal(view.target?.linkedTotal, 1, JSON.stringify(view.items));
    assert.deepEqual(view.items.filter((i) => i.linkedToTarget).map((i) => i.eventId), [goodEv]);
    // current 指向异源 linked 事件：不声明 current（pair 不匹配）。
    const fakeCurrent = linked(f.core, target, { currentEventId: goodEv });
    assert.equal(fakeCurrent.currentStatus, 'unavailable');
    assert.equal(fakeCurrent.currentEvidence, null);
    assert.equal(fakeCurrent.items.find((i) => i.eventId === goodEv)?.current, false);
  } finally { await f.stop(); }
});

test('HF9-01b forget/block/release：受控目标不可用，release 后旧来源仍截断、新来源可用', async () => {
  const f = await setup();
  try {
    const text = '需要遗忘的原话内容。';
    const e1 = ingest(f.core, SEED, 'old', text, { occurredAtMs: 1000 });
    const target = createFact(f.core, SEED, 'forget_fact', text, e1, text);
    assert.equal(linked(f.core, target).target?.status, 'linked_available');
    const forgotten = applyMemoryUpdate(f.core.db, f.core.store, parseMemoryUpdateRequest({
      operationId: `forget-${randomUUID()}`, sourceId: SEED, action: 'forget',
      scope: 'global', scopeId: '*', targetId: target, expectedRevision: 1, userAuthorized: true,
    }), { owner: true });
    const controlId = forgotten.controlId as string;
    assert.ok(controlId);
    const blocked = linked(f.core, target);
    assert.equal(blocked.target?.status, 'unavailable');
    assert.equal(blocked.items.some((i) => i.eventId === e1), false);
    applyMemoryUpdate(f.core.db, f.core.store, parseMemoryUpdateRequest({
      operationId: `release-${randomUUID()}`, sourceId: SEED, action: 'release',
      scope: 'global', scopeId: '*', controlId, userAuthorized: true,
    }), { owner: true });
    // release 不复活旧目标。
    assert.equal(linked(f.core, target).target?.status, 'unavailable');
    // release 后新真人证据可建新目标；旧事件对抗性绑定仍被截断排除。
    const e2 = ingest(f.core, SEED, 'old', text, { occurredAtMs: Date.now() + 100000 });
    const target2 = createFact(f.core, SEED, 'forget_fact_new', '遗忘后新事实。', e2, text);
    f.core.db.run('INSERT INTO memory_sources(memory_id,revision,event_id,role) VALUES(?,1,?,?)',
      target2, e1, 'direct');
    const view = linked(f.core, target2);
    assert.equal(view.target?.linkedTotal, 1, JSON.stringify(view.items));
    assert.deepEqual(view.items.filter((i) => i.linkedToTarget).map((i) => i.eventId), [e2]);
  } finally { await f.stop(); }
});

test('HF9-01c 分页/viewId/epoch/非法字段结构化拒绝', async () => {
  const f = await setup();
  try {
    const seedEvs: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const t = `种子原话第${i}条。`;
      const ev = ingest(f.core, SEED, 'old', t);
      seedEvs.push(ev);
      if (i === 0) createFact(f.core, SEED, 'page_fact', '分页事实。', ev, t);
    }
    const target = f.core.db.get<{ id: string }>(
      "SELECT id FROM memories WHERE subject_key='page_fact'")?.id as string;
    for (const ev of seedEvs.slice(1)) {
      const row = f.core.db.get<{ text: string }>('SELECT text FROM events WHERE id=?', ev);
      const att = manage(f.core, SEED, [{
        opId: 'o1', action: 'attach_evidence', targetId: target, expectedRevision: 1,
        scope: 'global', scopeId: '*', reason: 'attach',
        evidenceRefs: [{ eventId: ev, quote: row?.text, role: 'support' }],
      }]);
      assert.equal(att.results[0]?.outcome, 'applied', JSON.stringify(att));
    }
    ingest(f.core, ADAPTER, 'live', '本地提问一。');
    ingest(f.core, ADAPTER, 'live', '本地提问二。');
    const first = linked(f.core, target, { limit: 2, offset: 0 });
    assert.equal(first.total, 5);
    assert.equal(first.target?.linkedTotal, 3);
    assert.equal(first.hasMore, true);
    const seen = [...first.items.map((i) => i.eventId)];
    let offset = first.nextOffset;
    while (offset !== null) {
      const page = linked(f.core, target, { limit: 2, offset, viewId: first.viewId });
      assert.equal(page.viewStatus, 'current');
      assert.equal(page.total, 5);
      seen.push(...page.items.map((i) => i.eventId));
      offset = page.nextOffset;
    }
    assert.equal(new Set(seen).size, 5, '分页重合去重且不漏');
    // offset 无 viewId：明确 unbound_legacy。
    const unbound = linked(f.core, target, { limit: 2, offset: 2 });
    assert.equal(unbound.viewStatus, 'unbound_legacy');
    assert.match(unbound.consistency ?? '', /unbound_legacy/);
    // 候选变化后旧 viewId stale，不拼接。
    ingest(f.core, ADAPTER, 'live', '变化后新提问。');
    const staleView = linked(f.core, target, { limit: 2, offset: 2, viewId: first.viewId });
    assert.equal(staleView.viewStatus, 'stale');
    assert.equal(staleView.total, null);
    assert.equal(staleView.target?.status, 'stale_view');
    assert.equal(staleView.restart?.offset, 0);
    assert.ok(staleView.restart?.viewId);
    // 错 epoch 结构化拒绝（不 500）；恢复代次变化后旧 epoch 同样拒绝。
    assert.throws(() => linked(f.core, target, { restoreEpoch: 'stale-epoch' }),
      (e: unknown) => e instanceof UmcmError && e.code === 'EPOCH_MISMATCH' && e.status === 409);
    const oldEpoch = f.core.store.restoreEpoch();
    f.core.store.bumpRestoreEpoch();
    assert.throws(() => linked(f.core, target, { restoreEpoch: oldEpoch }),
      (e: unknown) => e instanceof UmcmError && e.code === 'EPOCH_MISMATCH');
    assert.equal(linked(f.core, target).target?.status, 'linked_available');
    // 非法 mode/revision/缺目标传新字段。
    const invalidCases: Record<string, unknown>[] = [
      { targetEvidenceMode: 'bogus' },
      { targetRevision: 0 },
      { targetRevision: 1.5 },
      { targetMemoryId: undefined },
      { conversationId: undefined },
      { sourceId: undefined },
    ];
    for (const over of invalidCases) {
      assert.throws(() => linked(f.core, target, over),
        (e: unknown) => e instanceof UmcmError && e.code === 'INVALID_INPUT' && e.status === 400,
        JSON.stringify(over));
    }
    assert.throws(() => collaborativeEvidenceView(f.core.db, f.core.store, {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target, targetRevision: 1,
    }), (e: unknown) => e instanceof UmcmError && e.code === 'INVALID_INPUT');
  } finally { await f.stop(); }
});

test('HF9-01c HTTP：绑定核验/无绑定 fail closed/协作关闭/未知字段', async () => {
  const f = await setup();
  try {
    const seedText = 'HTTP 异源原话。';
    const seedEv = ingest(f.core, SEED, 'old', seedText);
    const target = createFact(f.core, SEED, 'http_fact', 'HTTP 事实。', seedEv, seedText);
    ingest(f.core, ADAPTER, 'live', 'HTTP 当前提问。');
    const okRes = await post(f, '/v1/memory/evidence', {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target,
      targetEvidenceMode: 'linked_current', targetRevision: 1,
      restoreEpoch: f.core.store.restoreEpoch(),
    });
    assert.equal(okRes.status, 200, JSON.stringify(okRes.json));
    assert.equal(okRes.json.data.target.status, 'linked_available');
    assert.equal(okRes.json.data.items.some((i: any) => i.eventId === seedEv && i.linkedToTarget), true);
    // 伪 caller source 与绑定不一致 401。
    const forged = await post(f, '/v1/memory/evidence', {
      conversationId: 'live', sourceId: SEED, targetMemoryId: target,
      targetEvidenceMode: 'linked_current',
    });
    assert.equal(forged.status, 401);
    // 未知字段/非法 mode 400 不 500。
    for (const body of [
      { conversationId: 'live', sourceId: ADAPTER, bogus: 1 },
      { conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target, targetEvidenceMode: 'x' },
      { conversationId: 'live', sourceId: ADAPTER, targetRevision: 1 },
      { sourceId: ADAPTER, targetMemoryId: target, targetEvidenceMode: 'linked_current' },
    ]) {
      const r = await post(f, '/v1/memory/evidence', body);
      assert.equal(r.status, 400, JSON.stringify(r.json));
      assert.equal(r.json.error.code, 'INVALID_INPUT');
    }
    const caps = await fetch(`${f.base}/v1/memory/capabilities`, {
      headers: { authorization: `Bearer ${f.token}` },
    });
    assert.equal(((await caps.json()) as any).data.linkedTargetEvidenceV1, true);
  } finally { await f.stop(); }

  const noBind = await setup({ bindings: false });
  try {
    const seedText = '无绑定异源原话。';
    const seedEv = ingest(noBind.core, SEED, 'old', seedText);
    const target = createFact(noBind.core, SEED, 'nobind_fact', '无绑定事实。', seedEv, seedText);
    ingest(noBind.core, ADAPTER, 'live', '无绑定提问。');
    const r = await post(noBind, '/v1/memory/evidence', {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target,
      targetEvidenceMode: 'linked_current',
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.data.target.status, 'unavailable', '无绑定旧配置不自动成为 owner');
    assert.equal(r.json.data.items.some((i: any) => i.eventId === seedEv), false);
  } finally { await noBind.stop(); }

  const off = await setup({ collaborative: false });
  try {
    const r = await post(off, '/v1/memory/evidence', {
      conversationId: 'live', sourceId: ADAPTER,
    });
    assert.equal(r.status, 401);
    const caps = await fetch(`${off.base}/v1/memory/capabilities`, {
      headers: { authorization: `Bearer ${off.token}` },
    });
    assert.equal(((await caps.json()) as any).data.linkedTargetEvidenceV1, false);
  } finally { await off.stop(); }
});

/** Go T09 形状 fixture：两水彩一丙烯，摘要≠原文，ID 动态读回。 */
async function t09Fixture(f: Fixture) {
  const texts = ['《雾岛来信》用水彩上色。', '上一本绘本也是水彩画的。', '展览海报我用水彩画。'];
  const summaries = [
    '林小岚的绘本《雾岛来信》使用水彩上色。',
    '林小岚上一本绘本使用水彩创作。',
    '林小岚为展览海报使用水彩绘制。',
  ];
  const evs = texts.map((t) => ingest(f.core, SEED, 'seed-T07-07-seed', t));
  const mems = texts.map((t, i) => createFact(
    f.core, SEED, `seed_t07_07_m${i + 1}`, summaries[i] as string, evs[i] as number, t));
  const claim = (objectKey: string) => ({
    objectKey, stance: 'affirm', aspectKey: 'medium', qualifierKey: 'recorded_works',
  });
  const submitBody = (over: Record<string, unknown> = {}) => ({
    scope: 'global', scopeId: '*', topicKey: 'creation_medium', facetKey: 'recorded_works_medium',
    granularity: 'aspect', kind: 'fact',
    text: '在三件已记录作品中，两件绘本使用水彩，展览海报使用丙烯。',
    requiredAspects: ['medium'],
    sources: [
      { memoryId: mems[0], revision: 1, role: 'support', aspects: ['medium'], claim: claim('watercolor') },
      { memoryId: mems[1], revision: 1, role: 'support', aspects: ['medium'], claim: claim('watercolor') },
      { memoryId: mems[2], revision: 2, role: 'context', aspects: ['medium'], claim: claim('acrylic') },
    ],
    evidenceRefs: [
      { eventId: evs[0], quote: texts[0], role: 'direct' },
      { eventId: evs[1], quote: texts[1], role: 'direct' },
    ],
    operationId: `op-${randomUUID()}`, sourceId: ADAPTER,
    restoreEpoch: f.core.store.restoreEpoch(), ...over,
  });
  // 初始归纳（海报当时为水彩 rev1）。
  const initial = await post(f, '/v1/memory/observation/submit', submitBody({
    text: '在三件已记录作品中，创作媒材以水彩为主。',
    sources: mems.map((m) => ({
      memoryId: m, revision: 1, role: 'support', aspects: ['medium'], claim: claim('watercolor'),
    })),
    evidenceRefs: evs.map((e, i) => ({ eventId: e, quote: texts[i], role: 'direct' })),
  }));
  assert.equal(initial.status, 200, JSON.stringify(initial.json));
  assert.equal(initial.json.data.state, 'active', JSON.stringify(initial.json));
  const identityId = initial.json.data.identityId as string;
  // 第三源更正为丙烯 rev2（异源 seed 另一会话）。
  const correctionText = '更正：那张展览海报其实是用丙烯画的。';
  const correctionEv = ingest(f.core, SEED, 'hf1-t09-source-update', correctionText);
  const sup = manage(f.core, SEED, [{
    opId: 'o1', action: 'correct', targetId: mems[2], expectedRevision: 1,
    scope: 'global', scopeId: '*', text: '林小岚为展览海报使用丙烯绘制。', reason: 'correction',
    evidenceRefs: [{ eventId: correctionEv, quote: correctionText, role: 'correction' }],
  }]);
  assert.equal(sup.results[0]?.outcome, 'applied', JSON.stringify(sup));
  assert.equal(sup.results[0]?.revision, 2);
  ingest(f.core, ADAPTER, 'live', '我最常用的创作媒材是什么？');
  return { texts, summaries, evs, mems, correctionText, correctionEv, identityId, submitBody };
}

test('HF9-02a T09 全链：foreground/detail→逐目标 linked 取证→reverify→queue done/幂等', async () => {
  const f = await setup();
  try {
    const t = await t09Fixture(f);
    const fg = await post(f, '/v1/memory/observation/maintenance', { mode: 'foreground' });
    assert.equal(fg.status, 200, JSON.stringify(fg.json));
    const item = (fg.json.data.items as any[]).find((i) => i.identityId === t.identityId);
    assert.ok(item, JSON.stringify(fg.json.data));
    assert.equal(item.nextStep, 'reverify_with_current_sources');
    const targetGeneration = item.targetGeneration as number;
    const detail = await post(f, '/v1/memory/observation/detail', { identityId: t.identityId });
    assert.equal(detail.status, 200, JSON.stringify(detail.json));
    assert.equal(detail.json.data.text, null, '待核验旧正文不冒充已验证结论');
    // 逐目标 detail + linked 取证，原文与摘要不同、origin 为 seed。
    const expected = [
      { mem: t.mems[0], rev: 1, ev: t.evs[0], text: t.texts[0] },
      { mem: t.mems[1], rev: 1, ev: t.evs[1], text: t.texts[1] },
      { mem: t.mems[2], rev: 2, ev: t.correctionEv, text: t.correctionText },
    ];
    for (const e of expected) {
      const md = await post(f, '/v1/memory/detail', { memoryId: e.mem });
      assert.equal(md.json.data.revision, e.rev);
      assert.notEqual(md.json.data.text, e.text, '摘要不得与原文凑巧相同');
      const ev = await post(f, '/v1/memory/evidence', {
        conversationId: 'live', sourceId: ADAPTER, targetMemoryId: e.mem,
        targetEvidenceMode: 'linked_current', targetRevision: e.rev,
        restoreEpoch: f.core.store.restoreEpoch(),
      });
      assert.equal(ev.status, 200, JSON.stringify(ev.json));
      assert.equal(ev.json.data.target.status, 'linked_available');
      const linkedItem = (ev.json.data.items as any[]).find((i) => i.linkedToTarget);
      assert.equal(linkedItem.eventId, e.ev);
      assert.equal(linkedItem.text, e.text);
      assert.equal(linkedItem.sourceId, SEED);
      assert.equal(linkedItem.targetRevision, e.rev);
    }
    const body = t.submitBody({
      reverify: true, identityId: t.identityId, expectedGeneration: targetGeneration,
      evidenceRefs: [
        { eventId: t.evs[0], quote: t.texts[0], role: 'direct' },
        { eventId: t.evs[1], quote: t.texts[1], role: 'direct' },
        { eventId: t.correctionEv, quote: t.correctionText, role: 'correction' },
      ],
    });
    const done = await post(f, '/v1/memory/observation/submit', body);
    assert.equal(done.status, 200, JSON.stringify(done.json));
    assert.equal(done.json.data.committed, true);
    assert.equal(done.json.data.identityId, t.identityId);
    assert.equal(done.json.data.revision, 2);
    assert.equal(done.json.data.eligible, true, JSON.stringify(done.json.data));
    assert.equal(f.core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
      t.identityId)?.n, 0);
    assert.ok((f.core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='done'",
      t.identityId)?.n ?? 0) >= 1);
    // 旧 v1 历史保留、新 v2 eligible，证据 origin 不变。
    const after = await post(f, '/v1/memory/observation/detail', { identityId: t.identityId });
    assert.equal(after.json.data.state, 'active');
    assert.equal(after.json.data.eligible, true);
    assert.equal(after.json.data.currentRevision, 2);
    const oldSources = f.core.db.all<{ event_id: number }>(
      'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=1 ORDER BY event_id',
      done.json.data.memoryId);
    assert.deepEqual(oldSources.map((r) => r.event_id), t.evs);
    // 精确重放无重复副作用。
    const mutationsBefore = f.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM mutations')?.n;
    const replay = await post(f, '/v1/memory/observation/submit', body);
    assert.equal(replay.status, 200, JSON.stringify(replay.json));
    assert.equal(replay.json.data.replayed, true);
    assert.equal(replay.json.data.identityId, t.identityId);
    assert.equal(f.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM mutations')?.n, mutationsBefore);
  } finally { await f.stop(); }
});

test('HF9-02b 负例：缺 role/quote_mismatch/NOT_FOUND/错代次/伪 eventRef/独立不足不误关队列', async () => {
  const f = await setup();
  try {
    const t = await t09Fixture(f);
    const fg = await post(f, '/v1/memory/observation/maintenance', { mode: 'foreground' });
    const item = (fg.json.data.items as any[]).find((i) => i.identityId === t.identityId);
    const gen = item.targetGeneration as number;
    const refs = () => [
      { eventId: t.evs[0], quote: t.texts[0], role: 'direct' },
      { eventId: t.evs[1], quote: t.texts[1], role: 'direct' },
      { eventId: t.correctionEv, quote: t.correctionText, role: 'correction' },
    ] as Record<string, unknown>[];
    const base = () => t.submitBody({
      reverify: true, identityId: t.identityId, expectedGeneration: gen, evidenceRefs: refs(),
    });
    const queueAwaiting = () => f.core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
      t.identityId)?.n;
    assert.ok((queueAwaiting() ?? 0) >= 1);
    const cases: [string, Record<string, unknown>, number][] = [
      ['缺 role', { evidenceRefs: refs().map(({ role: _r, ...r }) => r) }, 400],
      ['摘要当 quote', {
        evidenceRefs: [
          { eventId: t.evs[1], quote: t.summaries[1], role: 'direct' },
          refs()[0], refs()[2],
        ],
      }, 400],
      ['错 generation', { expectedGeneration: gen + 99 }, 409],
      ['错 epoch', { restoreEpoch: 'stale-epoch' }, 409],
      ['伪 eventRef 不属于来源集合', {
        evidenceRefs: [...refs(), { eventId: 999999, quote: '伪造引文。', role: 'direct' }],
      }, 200], // 未摄入 deferred，不提交不误关（结构化，非 500）
      ['独立不足（单 support）', {
        sources: [
          { memoryId: t.mems[0], revision: 1, role: 'support', aspects: ['medium'],
            claim: { objectKey: 'watercolor', stance: 'affirm', aspectKey: 'medium', qualifierKey: 'recorded_works' } },
          { memoryId: t.mems[2], revision: 2, role: 'context', aspects: ['medium'],
            claim: { objectKey: 'acrylic', stance: 'affirm', aspectKey: 'medium', qualifierKey: 'recorded_works' } },
        ],
        evidenceRefs: [refs()[0], refs()[2]],
      }, 400],
    ];
    for (const [name, over, status] of cases) {
      const r = await post(f, '/v1/memory/observation/submit', { ...base(), ...over, operationId: `op-${randomUUID()}` });
      assert.equal(r.status, status, `${name}: ${JSON.stringify(r.json)}`);
      assert.notEqual(r.status, 500, name);
      if (status !== 200) assert.equal(r.json.ok, false, name);
      else assert.equal(r.json.data.committed, false, name);
      assert.ok((queueAwaiting() ?? 0) >= 1, `${name} 不得误关队列`);
    }
    // NOT_FOUND：不存在的来源 memoryId 404，不拼接。
    const nf = await post(f, '/v1/memory/observation/submit', {
      ...base(), operationId: `op-${randomUUID()}`,
      sources: [
        { memoryId: 'no-such-memory', revision: 1, role: 'support' },
        { memoryId: t.mems[1], revision: 1, role: 'support' },
      ],
    });
    assert.equal(nf.status, 404, JSON.stringify(nf.json));
    assert.equal(nf.json.error.code, 'NOT_FOUND');
    assert.ok((queueAwaiting() ?? 0) >= 1);
    // 合法后续成功结清。
    const good = await post(f, '/v1/memory/observation/submit', base());
    assert.equal(good.status, 200, JSON.stringify(good.json));
    assert.equal(good.json.data.committed, true);
    assert.equal(queueAwaiting(), 0);
  } finally { await f.stop(); }
});

test('HF9-01 性能形状：大量异源无关事件下 SQL 有界、linked 由绑定集合驱动', async () => {
  const f = await setup();
  try {
    const seedText = '性能目标原话。';
    const seedEv = ingest(f.core, SEED, 'old', seedText);
    const target = createFact(f.core, SEED, 'perf_fact', '性能事实。', seedEv, seedText);
    // 大量异源无关事件（正式摄入批量）。
    for (let batchIdx = 0; batchIdx < 20; batchIdx += 1) {
      const events = Array.from({ length: 50 }, (_, i) => envelope(OTHER, `noise-${batchIdx}`, {
        eventKey: `noise-${batchIdx}-${i}`, text: `无关异源事件 ${batchIdx}-${i}。`,
        actor: 'human', occurredAtMs: 5000 + batchIdx * 100 + i,
      }));
      ingestBatch(f.core.db, f.core.store, parseBatch(batch(OTHER, `noise-${batchIdx}`, events)));
    }
    ingest(f.core, ADAPTER, 'live', '性能当前提问。');
    const sqlLog: string[] = [];
    const db = f.core.db as unknown as Record<string, (...args: any[]) => any>;
    const orig = {
      get: db.get.bind(f.core.db), all: db.all.bind(f.core.db),
      iterate: db.iterate.bind(f.core.db),
    };
    db.get = (sql: string, ...p: unknown[]) => { sqlLog.push(sql); return orig.get(sql, ...p); };
    db.all = (sql: string, ...p: unknown[]) => { sqlLog.push(sql); return orig.all(sql, ...p); };
    db.iterate = function* (sql: string, ...p: unknown[]) {
      sqlLog.push(sql); yield* orig.iterate(sql, ...p) as Iterable<unknown>;
    };
    let view: ReturnType<typeof linked>;
    try {
      view = linked(f.core, target);
    } finally {
      db.get = orig.get; db.all = orig.all; db.iterate = orig.iterate;
    }
    assert.equal(view.total, 2);
    assert.equal(view.target?.linkedTotal, 1);
    assert.ok(sqlLog.length <= 16, `SQL 数量应有界（常数，与异源事件数无关），实际 ${sqlLog.length}: ${sqlLog.join(' | ')}`);
    assert.equal(sqlLog.filter((x) => x.includes('UNION ALL')).length, 1, '候选只一条流式 SQL');
    assert.equal(sqlLog.filter((s) => s.includes('FROM memory_controls WHERE')).length <= 1, true,
      '控制预加载至多一次');
    const candidateSql = sqlLog.find((s) => s.includes('UNION ALL')) ?? '';
    assert.match(candidateSql, /FROM \(SELECT event_id, role FROM memory_sources WHERE memory_id=\? AND revision=\?\) ms\s+JOIN events e ON e\.id=ms\.event_id/);
    assert.match(candidateSql, /NOT \(e\.source_id=\? AND e\.conversation_id=\?\)/);
    // EXPLAIN：linked 支走 memory_sources 主键 + events 主键，不扫 events 全表判目标。
    const plan = f.core.db.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN SELECT e.id FROM (SELECT event_id, role FROM memory_sources
       WHERE memory_id=? AND revision=?) ms JOIN events e ON e.id=ms.event_id`,
      target, 1).map((r) => r.detail).join(' | ');
    assert.match(plan, /memory_sources|ms/);
    assert.doesNotMatch(plan, /SCAN e\b(?! USING)/);
  } finally { await f.stop(); }
});
