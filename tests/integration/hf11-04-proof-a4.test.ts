import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { parseMemorySearchRequest } from '../../src/contracts/memory';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { submitObservation, identityByMemory } from '../../src/core/observation';
import { applyProjectWrite } from '../../src/core/task';
import { EmbeddingRuntime, loadEmbeddingRuntimeConfig } from '../../src/runtime/embedding-runtime';
import { EMBEDDING_NORMALIZATION_VERSION } from '../../src/core/embedding';
import type { EmbeddingProvider } from '../../src/core/semantic';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF11-04 同响应 proof + A4 权限夹具（施工单 §7）。
 * 正式源注册、合法项目创建/绑定建 P1/P2+global 真实 pending 归纳
 * （identity/generation/scopeId/计数可辨认）；被验收请求用正常
 * Adapter 身份（adapterToken + callerContext 宿主会话），不用
 * ownerToken 调普通查询（owner 仅作 setup 与 owner_audit 负例）。
 * 合成夹具、零模型（embedding mock）。
 */
const SRC = 'hf11-04-src';
const OTHER = 'hf11-04-other';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
let seq = 0;

function ingest(core: Core, source: string, conv: string, text: string): number {
  seq += 1;
  core.store.registerSource({ sourceId: source, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(source, conv, [
    envelope(source, conv, { eventKey: `k${seq}-${randomUUID()}`, text, occurredAtMs: 1000 * seq }),
  ])));
  return r.committed[0]!.eventId as number;
}
function manage(core: Core, source: string, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `hf11-04-${randomUUID()}`, sourceId: source,
    restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function createFact(core: Core, scope: string, scopeId: string, subject: string,
  text: string, eventId: number, quote: string): string {
  const r = manage(core, SRC, [{
    opId: 'o1', action: 'create', kind: 'fact', scope, scopeId,
    subjectKey: subject, text, reason: 'hf11-04 fixture',
    evidenceRefs: [{ eventId, quote, role: 'direct' }],
  }]);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
  return r.results[0].memoryId as string;
}
type Pending = { identityId: string; scopeId: string; facts: string[] };
function seedPending(core: Core, scope: string, scopeId: string, topicKey: string,
  entries: { conv: string; subject: string; raw: string; text: string }[],
  revise: { conv: string; raw: string; text: string }): Pending {
  const events = entries.map((e) => ingest(core, SRC, e.conv, e.raw));
  const facts = entries.map((e, i) => createFact(core, scope, scopeId, e.subject, e.text, events[i]!, e.raw));
  const claim = { objectKey: 'sample', qualifierKey: null, stance: 'affirm' as const };
  const sub = submitObservation(core.db, core.store, {
    scope: scope as never, scopeId, topicKey, facetKey: 'sample_pattern',
    granularity: 'aspect', kind: 'fact', text: `${topicKey} 样本限定归纳`,
    sources: facts.map((memoryId) => ({ memoryId, revision: 1, role: 'support' as const, required: true, claim })),
    evidenceRefs: events.map((eventId, i) => ({ eventId, quote: entries[i]!.raw, role: 'direct' as const })),
    reason: 'hf11-04 fixture', restoreEpoch: core.store.restoreEpoch(),
  });
  assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
  const revEvent = ingest(core, SRC, revise.conv, revise.raw);
  const r = manage(core, SRC, [{
    opId: 'o1', action: 'supersede', targetId: facts[0], expectedRevision: 1,
    scope, scopeId, text: revise.text, reason: 'hf11-04 revise',
    evidenceRefs: [{ eventId: revEvent, quote: revise.raw, role: 'direct' }],
  }]);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
  assert.equal(identityByMemory(core.db, sub.memoryId as string)?.state, 'pending_verification');
  return { identityId: sub.identityId as string, scopeId, facts };
}
function createProject(core: Core, name: string): string {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = applyProjectWrite(core.db, core.store, {
    operationId: `hf11-04-proj-${randomUUID()}`, sourceId: SRC, action: 'create', name,
  } as never, { owner: true });
  return (r.receipt as { projectId: string }).projectId;
}
function bind(core: Core, projectId: string, conv: string): void {
  applyProjectWrite(core.db, core.store, {
    operationId: `hf11-04-bind-${randomUUID()}`, sourceId: SRC, action: 'bind', projectId,
    conversation: { sourceId: SRC, conversationId: conv }, userAuthorized: true,
  } as never, { owner: true });
}
function projectPending(core: Core, projectId: string, conv: string, variant: 'a' | 'b'): Pending {
  ingest(core, SRC, conv, variant === 'a' ? '项目甲会话开场白' : '项目乙会话开场白');
  bind(core, projectId, conv);
  return variant === 'a'
    ? seedPending(core, 'project', projectId, 'weekend_activity', [
      { conv, subject: 'p1_run', raw: '项目里第一次在清晨跑步训练', text: '项目成员在河滨步道清晨跑步五公里配速稳定' },
      { conv, subject: 'p1_swim', raw: '项目里第二次在清晨游泳训练', text: '项目成员在室内泳池清晨游泳一千米自由泳' },
      { conv, subject: 'p1_yoga', raw: '项目里第三次在清晨瑜伽训练', text: '项目成员在天台清晨瑜伽拉伸四十分钟' },
    ], { conv, raw: '项目里第四次在清晨跑步训练', text: '项目成员在河滨步道清晨跑步累计四次' })
    : seedPending(core, 'project', projectId, 'night_strength', [
      { conv, subject: 'p2_lift', raw: '乙项目夜晚举铁训练第一次', text: '乙项目成员夜晚在力量区举铁卧推八十公斤' },
      { conv, subject: 'p2_squat', raw: '乙项目夜晚深蹲训练第二次', text: '乙项目成员夜晚深蹲架训练下肢力量' },
      { conv, subject: 'p2_dead', raw: '乙项目夜晚硬拉训练第三次', text: '乙项目成员夜晚硬拉平台训练后链肌群' },
    ], { conv, raw: '乙项目夜晚举铁训练第四次', text: '乙项目成员夜晚在力量区举铁卧推八十公斤四次' });
}
function globalPending(core: Core): Pending {
  return seedPending(core, 'global', '*', 'weekend_activity', [
    { conv: 'conv-a', subject: 'weekend_hiking', raw: '我这个月已经第三次在周末去爬山了', text: '用户本月已三次在周末爬山' },
    { conv: 'conv-a', subject: 'weekend_cycling', raw: '上周末我又去骑行了四十公里', text: '用户上周末骑行四十公里' },
    { conv: 'conv-b', subject: 'weekend_badminton', raw: '上上周末我参加了社区羽毛球活动', text: '用户上上周末参加社区羽毛球活动' },
  ], { conv: 'conv-b', raw: '这个月我第四次在周末去爬山了', text: '用户本月已四次在周末爬山' });
}

type Harness = {
  base: string; instanceId: string;
  secrets: ReturnType<typeof loadOrCreateSecrets>;
  post: (path: string, body: unknown, token?: string) => Promise<{
    status: number; json: any; headers: Headers;
  }>;
  get: (path: string, token?: string) => Promise<{ status: number; json: any; headers: Headers }>;
  close: () => Promise<void>;
};
async function startServer(core: Core, root: string, opts: { bindings?: boolean } = {}): Promise<Harness> {
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const instanceId = randomUUID();
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs,
    logger: new Logger(paths.logsDir),
    runtime: {
      instanceId, pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0,
    },
    secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    ...(opts.bindings === false ? {} : { sourceBindings: { adapterSourceId: SRC } }),
    onStop: () => server.close(),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post: Harness['post'] = async (path, body, token = secrets.adapterToken) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any, headers: res.headers };
  };
  const get: Harness['get'] = async (path, token = secrets.adapterToken) => {
    const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, json: await res.json() as any, headers: res.headers };
  };
  return {
    base, instanceId, secrets, post, get,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('HF11-04 proof 头：仅实际 gate 路径产生，owner/dynamic/旧 evidence 不冒充', async () => {
  const root = tempRoot(); const core = openCore(root);
  const p1 = createProject(core, 'HF11-04 项目甲');
  const a = projectPending(core, p1, 'conv-p1', 'a');
  const g = globalPending(core);
  ingest(core, SRC, 'live', '当前会话普通开场白');
  const h = await startServer(core, root);
  try {
    const caps = await h.get('/v1/memory/capabilities');
    assert.equal(caps.headers.get('x-umcm-instance-id'), h.instanceId);
    assert.equal(caps.headers.get('x-umcm-caller-gate'), 'related-maintenance-v1');
    assert.equal(caps.headers.get('x-umcm-linked-gate'), 'linked-current-v1');
    assert.equal(caps.json.data.relatedMaintenanceCallerV1, true);

    const query = '清晨 跑步 游泳 瑜伽 训练';
    const bound = await h.post('/v1/memory/search', {
      query, limit: 10, callerContext: { conversationId: 'conv-p1', sourceId: SRC },
    });
    assert.equal(bound.status, 200, JSON.stringify(bound.json));
    assert.equal(bound.headers.get('x-umcm-caller-gate'), 'related-maintenance-v1');
    assert.equal(bound.headers.get('x-umcm-instance-id'), h.instanceId);
    assert.equal(bound.headers.get('x-umcm-linked-gate'), null);
    assert.equal(bound.json.data.relatedMaintenance?.items[0]?.identityId, a.identityId);
    assert.equal(bound.json.data.relatedMaintenance?.items[0]?.scopeId, p1);
    assert.ok(Number.isInteger(bound.json.data.relatedMaintenance?.items[0]?.expectedGeneration));
    assert.equal(bound.json.data.relatedMaintenance?.total, 1);

    // owner_audit 不冒充普通治理 proof；普通结果不变、无项目 meta。
    const owner = await h.post('/v1/memory/search', {
      query, limit: 10, callerContext: { conversationId: 'conv-p1', sourceId: SRC },
    }, h.secrets.ownerToken);
    assert.equal(owner.status, 200);
    assert.equal(owner.headers.get('x-umcm-caller-gate'), null, 'owner 不发 caller proof');
    assert.equal(owner.json.data.relatedMaintenance, undefined);

    // recall tool 绑定会话 proof+meta；dynamic 不走 gate 不冒充。
    const recall = await h.post('/v1/recall', {
      sourceId: SRC, conversationId: 'conv-p1', turnKey: 't1',
      requestKey: 'hf11-04-recall-bound', mode: 'tool',
      userText: '清晨跑步游泳瑜伽训练安排', maxExtraTokens: 1200,
    });
    assert.equal(recall.status, 200, JSON.stringify(recall.json));
    assert.equal(recall.headers.get('x-umcm-caller-gate'), 'related-maintenance-v1');
    assert.equal(recall.json.data.relatedMaintenance?.items[0]?.identityId, a.identityId);
    const dyn = await h.post('/v1/recall', {
      sourceId: SRC, conversationId: 'conv-p1', turnKey: 't1',
      requestKey: 'hf11-04-recall-dyn', mode: 'dynamic',
      userText: '清晨跑步游泳瑜伽训练安排', maxExtraTokens: 1200,
    });
    if (dyn.status === 200) {
      assert.equal(dyn.headers.get('x-umcm-caller-gate'), null, 'dynamic 不冒充 proof');
      assert.equal(dyn.json.data.relatedMaintenance, undefined);
    }

    // evidence：linked_current 实际路径才有 linked proof；旧路径没有。
    const target = bound.json.data.relatedMaintenance.items[0].path.evidence.targets[0];
    const linked = await h.post('/v1/memory/evidence', {
      conversationId: 'conv-p1', sourceId: SRC,
      targetMemoryId: target.memoryId, targetRevision: target.revision,
      targetEvidenceMode: 'linked_current', restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(linked.status, 200, JSON.stringify(linked.json));
    assert.equal(linked.headers.get('x-umcm-linked-gate'), 'linked-current-v1');
    assert.equal(linked.json.data.target?.status, 'linked_available');
    const legacy = await h.post('/v1/memory/evidence', {
      conversationId: 'conv-p1', sourceId: SRC, targetMemoryId: target.memoryId,
    });
    assert.equal(legacy.status, 200, JSON.stringify(legacy.json));
    assert.equal(legacy.headers.get('x-umcm-linked-gate'), null, '旧路径不冒充 linked proof');
    assert.equal(legacy.headers.get('x-umcm-instance-id'), h.instanceId);

    // global 正例无 callerContext 仍可见且带 proof（gate 实际执行）。
    const globalHttp = await h.post('/v1/memory/search', { query: '周末 爬山 骑行 羽毛球', limit: 10 });
    assert.equal(globalHttp.headers.get('x-umcm-caller-gate'), 'related-maintenance-v1');
    assert.equal(globalHttp.json.data.relatedMaintenance?.items[0]?.identityId, g.identityId);

    // 未认证无 proof、无数据。
    const anon = await fetch(`${h.base}/v1/memory/capabilities`);
    assert.equal(anon.status, 401);
    assert.equal(anon.headers.get('x-umcm-caller-gate'), null);
  } finally { await h.close(); core.close(); removeRoot(root); }
});

test('HF11-04 A4 矩阵：P1/P2/未绑定/错 source/缺 bindings/无 caller 正负例（degraded 见 Adapter 侧）', async () => {
  const root = tempRoot(); const core = openCore(root);
  const p1 = createProject(core, 'HF11-04 A4 项目甲');
  const p2 = createProject(core, 'HF11-04 A4 项目乙');
  const a = projectPending(core, p1, 'conv-p1', 'a');
  const b = projectPending(core, p2, 'conv-p2', 'b');
  const g = globalPending(core);
  ingest(core, SRC, 'live', '未绑定会话开场白');
  ingest(core, OTHER, 'conv-p1', '异源同名会话开场白');
  const h = await startServer(core, root);
  const queryA = '清晨 跑步 游泳 瑜伽 训练';
  const queryB = '夜晚 举铁 深蹲 硬拉 训练';
  const search = (query: string, callerContext?: unknown, extra: Record<string, unknown> = {}) =>
    h.post('/v1/memory/search', { query, limit: 10, ...extra, ...(callerContext ? { callerContext } : {}) });
  try {
    // 正例：P1 绑定见 P1（identity/generation/scopeId/计数），P2 绑定见 P2。
    const rA = await search(queryA, { conversationId: 'conv-p1', sourceId: SRC });
    assert.equal(rA.json.data.relatedMaintenance?.items[0]?.identityId, a.identityId);
    assert.equal(rA.json.data.relatedMaintenance?.items[0]?.scopeId, p1);
    assert.equal(rA.json.data.relatedMaintenance?.total, 1);
    const rB = await search(queryB, { conversationId: 'conv-p2', sourceId: SRC });
    assert.equal(rB.json.data.relatedMaintenance?.items[0]?.identityId, b.identityId);
    // 负例：P2 caller 查 A、未绑定、错 source、伪造 source、无 callerContext、
    // 仅 filters projectId——普通结果保留、项目 meta 不泄露。
    for (const [label, r] of [
      ['p2-caller-query-a', await search(queryA, { conversationId: 'conv-p2', sourceId: SRC })],
      ['unbound', await search(queryA, { conversationId: 'live', sourceId: SRC })],
      ['wrong-source', await search(queryA, { conversationId: 'conv-p1', sourceId: OTHER })],
      ['no-caller', await search(queryA)],
      ['projectId-filter-only', await search(queryA, undefined, { projectId: p1 })],
    ] as const) {
      assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
      assert.ok(r.json.data.items.length >= 3, `${label} 普通结果不丢`);
      const rm = JSON.stringify(r.json.data.relatedMaintenance ?? null);
      assert.ok(!rm.includes(a.identityId) && !rm.includes(p1), `${label} 不泄露 P1 meta: ${rm}`);
    }
    // global 合法提示对未绑定仍可见。
    const rG = await search('周末 爬山 骑行 羽毛球', { conversationId: 'live', sourceId: SRC });
    assert.equal(rG.json.data.relatedMaintenance?.items[0]?.identityId, g.identityId);
    // recall 同合同：P2 会话 recall 不见 P1 meta。
    const recallP2 = await h.post('/v1/recall', {
      sourceId: SRC, conversationId: 'conv-p2', turnKey: 't1',
      requestKey: 'hf11-04-recall-p2', mode: 'tool',
      userText: '清晨跑步游泳瑜伽训练安排', maxExtraTokens: 1200,
    });
    assert.equal(recallP2.status, 200, JSON.stringify(recallP2.json));
    assert.ok(!JSON.stringify(recallP2.json.data.relatedMaintenance ?? null).includes(a.identityId));
  } finally { await h.close(); }

  // 缺 sourceBindings：capabilities linked binding_required，search
  // callerContext 不可信，项目 meta fail closed，global 保留。
  const h2 = await startServer(core, root, { bindings: false });
  try {
    const caps = await h2.get('/v1/memory/capabilities');
    assert.equal(caps.json.data.linkedTargetEvidenceReasonV1, 'binding_required');
    assert.equal(caps.headers.get('x-umcm-linked-gate'), null, '未就绪不发 linked proof');
    const r = await h2.post('/v1/memory/search', {
      query: queryA, limit: 10, callerContext: { conversationId: 'conv-p1', sourceId: SRC },
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.ok(r.json.data.items.length >= 3);
    assert.ok(!JSON.stringify(r.json.data.relatedMaintenance ?? null).includes(a.identityId),
      '缺 bindings 不泄露项目 meta');
  } finally { await h2.close(); core.close(); removeRoot(root); }
});

class MockProvider implements EmbeddingProvider {
  readonly identity = {
    providerId: 'mock-provider', modelId: 'mock-emb-1', modelVersion: '1',
    dimension: 16, normalizationVersion: EMBEDDING_NORMALIZATION_VERSION,
    remote: false, userConfigured: true,
  };
  readonly maxBatch = 64;
  calls = 0;
  constructor(private readonly failQuery?: string) {}
  async embed(texts: string[]): Promise<number[][]> {
    this.calls += 1;
    if (this.failQuery !== undefined && texts.some((t) => t === this.failQuery)) {
      throw new Error('mock provider query failure');
    }
    return texts.map((text) => {
      const v = new Array<number>(16).fill(0);
      v[/清晨|跑步|游泳|瑜伽/.test(text) ? 0 : 8] = 1;
      return v;
    });
  }
}

test('HF11-04 A4 embedding disabled/enabled/fallback(mock) 同 gate', async () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const p1 = createProject(core, 'HF11-04 embedding 项目');
    const a = projectPending(core, p1, 'conv-p1', 'a');
    ingest(core, SRC, 'live', 'embedding 未绑定会话开场白');
    const query = '清晨 跑步 游泳 瑜伽 训练';
    const req = parseMemorySearchRequest({ query, limit: 10 });
    const related = { enabled: true, allowedScopes: ['global', 'project', 'conversation'] } as const;
    const boundOpts = {
      management: false, callerSourceId: SRC,
      callerContext: { sourceId: SRC, conversationId: 'conv-p1', trusted: true },
      relatedMaintenance: related,
    };
    const unboundOpts = {
      management: false, callerSourceId: SRC,
      callerContext: { sourceId: SRC, conversationId: 'live', trusted: true },
      relatedMaintenance: related,
    };
    const offRt = new EmbeddingRuntime(core.db, core.store, {
      config: loadEmbeddingRuntimeConfig({ dataRoot: root, env: {} }),
    });
    assert.equal((await offRt.explicitSearch(req, boundOpts)).result
      .relatedMaintenance?.items[0]?.identityId, a.identityId, 'disabled 绑定可见');
    assert.equal((await offRt.explicitSearch(req, unboundOpts)).result.relatedMaintenance,
      undefined, 'disabled 未绑定不可见');
    const onConfig = loadEmbeddingRuntimeConfig({
      dataRoot: root, env: {},
      override: {
        admission: { floor: 0.1, noOverlapFloor: 0.1, minGap: 0, minZScore: 0 },
        persistIntervalMs: 0,
        input: { enabled: true, indexPath: join(root, 'state', 'embedding-index.bin') },
      },
    });
    const provider = new MockProvider();
    const onRt = new EmbeddingRuntime(core.db, core.store, { config: onConfig, provider });
    assert.equal(onRt.start().started, true);
    assert.equal(await onRt.whenIdle(), true);
    assert.equal((await onRt.explicitSearch(req, boundOpts)).result
      .relatedMaintenance?.items[0]?.identityId, a.identityId, 'enabled 绑定可见');
    const onUnbound = await onRt.explicitSearch(req, unboundOpts);
    assert.ok(onUnbound.result.items.length >= 3, 'enabled 普通结果不丢');
    assert.equal(onUnbound.result.relatedMaintenance, undefined, 'enabled 未绑定不可见');
    await onRt.stop?.();
    const fbRt = new EmbeddingRuntime(core.db, core.store, {
      config: onConfig, provider: new MockProvider(query),
    });
    assert.equal(fbRt.start().started, true);
    assert.equal(await fbRt.whenIdle(), true);
    assert.equal((await fbRt.explicitSearch(req, boundOpts)).result
      .relatedMaintenance?.items[0]?.identityId, a.identityId, 'fallback 绑定可见');
    assert.equal((await fbRt.explicitSearch(req, unboundOpts)).result.relatedMaintenance,
      undefined, 'fallback 未绑定不可见');
    await fbRt.stop?.();
  } finally { core.close(); removeRoot(root); }
});

test('HF11-04 未注册 sourceId：task/project 结构化拒绝无写入，注册后正常', async () => {
  const root = tempRoot(); const core = openCore(root);
  const h = await startServer(core, root);
  try {
    const task = await h.post('/v1/tasks', {
      operationId: `op-${randomUUID()}`, sourceId: 'stranger-never-registered',
      action: 'create', patch: { title: '陌生来源任务', goal: '探针' }, evidenceRefs: [],
    });
    assert.equal(task.status, 400, JSON.stringify(task.json));
    assert.equal(task.json.error.code, 'INVALID_INPUT');
    const proj = await h.post('/v1/projects', {
      operationId: `op-${randomUUID()}`, sourceId: 'stranger-never-registered',
      action: 'create', name: '陌生项目',
    }, h.secrets.ownerToken);
    assert.equal(proj.status, 400, JSON.stringify(proj.json));
    assert.equal(proj.json.error.code, 'INVALID_INPUT');
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM tasks')?.n, 0, '无 task 写入');
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM projects')?.n, 0, '无 project 写入');
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM mutations')?.n, 0, '无 mutation 写入');
    // 正式注册后同一合法请求正常（不放宽注册授权、原路径不变）。
    const reg = await h.post('/v1/sources/register', {
      sourceId: 'stranger-never-registered', host: 'test', profile: 'test', version: '1', capabilities: {},
    });
    assert.equal(reg.status, 200, JSON.stringify(reg.json));
    const task2 = await h.post('/v1/tasks', {
      operationId: `op-${randomUUID()}`, sourceId: 'stranger-never-registered',
      action: 'create', patch: { title: '陌生来源任务', goal: '探针' }, evidenceRefs: [],
    });
    assert.equal(task2.status, 200, JSON.stringify(task2.json));
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM tasks')?.n, 1);
  } finally { await h.close(); core.close(); removeRoot(root); }
});
