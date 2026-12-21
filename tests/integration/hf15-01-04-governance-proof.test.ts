import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe, collaborativeDetail, collaborativeEvidenceView } from '../../src/core/collaborative';
import { submitObservation, observationMaintenanceForegroundItems } from '../../src/core/observation';
import { applyProjectWrite } from '../../src/core/task';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF15-01/04 Core：foreground viewId 绑定 restoreEpoch+授权 scope+
 * 查询条件（同列表恢复/跨 caller 旧 view stale，同授权稳定）；
 * scoped proof 只在 adapter 门禁路径发（owner 不冒充）；精确证据
 * linked_only 含全部合法 linked 不裁切、mixed 对照候选更多。
 */
const SRC = 'hf15-core-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
let seq = 0;
function ingest(core: Core, conv: string, text: string): number {
  seq += 1;
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, conv, [
    envelope(SRC, conv, { eventKey: `k${seq}-${randomUUID()}`, text, occurredAtMs: 1000 * seq }),
  ])));
  return r.committed[0]!.eventId as number;
}
function manage(core: Core, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `hf15-${randomUUID()}`, sourceId: SRC,
    restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function seed(core: Core) {
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  const proj = applyProjectWrite(core.db, core.store, {
    operationId: `hf15-proj-${randomUUID()}`, sourceId: SRC, action: 'create', name: 'HF15 乙',
  } as never, { owner: true });
  const p2 = (proj.receipt as { projectId: string }).projectId;
  ingest(core, 'conv-p2', '项目乙开场白');
  applyProjectWrite(core.db, core.store, {
    operationId: `hf15-bind-${randomUUID()}`, sourceId: SRC, action: 'bind', projectId: p2,
    conversation: { sourceId: SRC, conversationId: 'conv-p2' }, userAuthorized: true,
  } as never, { owner: true });
  const raws = ['乙项目原始一', '乙项目原始二', '乙项目原始三'];
  const events = raws.map((raw) => ingest(core, 'conv-p2', raw));
  const facts = raws.map((raw, i) => {
    const r = manage(core, [{ opId: 'o1', action: 'create', kind: 'fact', scope: 'project',
      scopeId: p2, subjectKey: `p2_${i}`, text: `乙项目事实${i}`, reason: 'seed',
      evidenceRefs: [{ eventId: events[i], quote: raw, role: 'direct' }] }]);
    assert.equal(r.results[0].outcome, 'applied');
    return r.results[0].memoryId as string;
  });
  const claim = { objectKey: 'sample', qualifierKey: null, stance: 'affirm' as const };
  const sub = submitObservation(core.db, core.store, {
    scope: 'project', scopeId: p2, topicKey: 'night_strength', facetKey: 'sample_pattern',
    granularity: 'aspect', kind: 'fact', text: '样本归纳',
    sources: facts.map((memoryId) => ({ memoryId, revision: 1, role: 'support' as const, required: true, claim })),
    evidenceRefs: events.map((eventId, i) => ({ eventId, quote: raws[i]!, role: 'direct' as const })),
    reason: 'seed', restoreEpoch: core.store.restoreEpoch(),
  });
  assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
  const rev = ingest(core, 'conv-p2', '乙项目原始四');
  manage(core, [{ opId: 'o1', action: 'supersede', targetId: facts[0], expectedRevision: 1,
    scope: 'project', scopeId: p2, text: '乙项目事实0累计', reason: 'seed',
    evidenceRefs: [{ eventId: rev, quote: '乙项目原始四', role: 'direct' }] }]);
  ingest(core, 'live', '未绑定开场白');
  for (let i = 0; i < 25; i += 1) ingest(core, 'conv-p2', `无关记录${i}填充内容`);
  return { p2, facts, raws, identityId: sub.identityId as string };
}
const gov = (conv: string) => ({
  principal: 'adapter' as const,
  caller: { sourceId: SRC, conversationId: conv, trusted: true },
  allowedScopes: ON.scopes,
});

test('HF15-01 foreground viewId 绑 epoch/授权 scope/查询条件', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const ids = seed(core);
    const epoch = core.store.restoreEpoch();
    const p1 = observationMaintenanceForegroundItems(core.db, {
      limit: 1, offset: 0, restoreEpoch: epoch, governance: gov('conv-p2'),
    }) as any;
    assert.equal(p1.total, 1);
    assert.equal(p1.viewStatus, 'current');
    // 同世代同授权同查询续页稳定。
    const again = observationMaintenanceForegroundItems(core.db, {
      limit: 1, offset: 0, viewId: p1.viewId, restoreEpoch: epoch, governance: gov('conv-p2'),
    }) as any;
    assert.equal(again.viewStatus, 'current');
    assert.equal(again.viewId, p1.viewId);
    // epoch 变更（恢复同列表）旧 view stale。
    const epochStale = observationMaintenanceForegroundItems(core.db, {
      limit: 1, offset: 0, viewId: p1.viewId, restoreEpoch: 'other-epoch', governance: gov('conv-p2'),
    }) as any;
    assert.equal(epochStale.viewStatus, 'stale');
    assert.equal(epochStale.restart, true);
    // 跨 caller（未绑定）旧 view 不接受、且只见 global（此处无 global 项）。
    const cross = observationMaintenanceForegroundItems(core.db, {
      limit: 1, offset: 0, viewId: p1.viewId, restoreEpoch: epoch, governance: gov('live'),
    }) as any;
    assert.equal(cross.viewStatus, 'stale');
    assert.equal(cross.total, 0);
    assert.ok(!JSON.stringify(cross).includes(ids.identityId));
    // 查询条件变化（显式 scope）旧 view stale。
    const scoped = observationMaintenanceForegroundItems(core.db, {
      limit: 1, offset: 0, viewId: p1.viewId, scope: 'project', scopeId: ids.p2,
      restoreEpoch: epoch, governance: gov('conv-p2'),
    }) as any;
    assert.equal(scoped.viewStatus, 'stale');
    // offset-only 保留 unbound_legacy。
    const legacy = observationMaintenanceForegroundItems(core.db, {
      limit: 1, offset: 1, restoreEpoch: epoch, governance: gov('conv-p2'),
    }) as any;
    assert.equal(legacy.viewStatus, 'unbound_legacy');
  } finally { core.close(); removeRoot(root); }
});

test('HF15-04 精确证据完整 linked 集 vs mixed 候选膨胀；detail 授权投影', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const ids = seed(core);
    const base = {
      conversationId: 'conv-p2', sourceId: SRC, targetMemoryId: ids.facts[1],
      targetRevision: 1, limit: 20, offset: 0, callerTrusted: true,
      allowedScopes: ON.scopes, governance: gov('conv-p2'),
      targetEvidenceMode: 'linked_current' as const,
      restoreEpoch: core.store.restoreEpoch(),
    };
    const linked = collaborativeEvidenceView(core.db, core.store,
      { ...base, evidenceScope: 'linked_only' }) as any;
    assert.equal(linked.evidenceScope, 'linked_only');
    assert.equal(linked.total, 1);
    assert.equal(linked.target.linkedTotal, 1);
    assert.ok(JSON.stringify(linked.items).includes(ids.raws[1]));
    const mixed = collaborativeEvidenceView(core.db, core.store,
      { ...base, evidenceScope: 'mixed' }) as any;
    assert.equal(mixed.evidenceScope, 'mixed');
    assert.ok(mixed.total > linked.total, `mixed=${mixed.total} linked=${linked.total}`);
    assert.ok(JSON.stringify(mixed).length > JSON.stringify(linked).length);
    // 未绑定 linked_only 不回退原文/计数。
    const denied = collaborativeEvidenceView(core.db, core.store, {
      ...base, conversationId: 'live', governance: gov('live'), evidenceScope: 'linked_only',
    }) as any;
    assert.equal(denied.total, null);
    assert.equal(denied.items.length, 0);
    assert.ok(!JSON.stringify(denied).includes(ids.raws[1]));
    // detail 授权投影随 caller 变化 viewId 不同（治理页不与普通页拼接）。
    const own = collaborativeDetail(core.db, core.store, ids.facts[1]!, Date.now(),
      { governance: gov('conv-p2') }) as any;
    const other = collaborativeDetail(core.db, core.store, ids.facts[1]!, Date.now(),
      { governance: gov('live') }) as any;
    assert.equal(own.sourcesTotal, 1);
    assert.equal(other.sourcesTotal, 0);
    assert.notEqual(own.viewId, other.viewId);
  } finally { core.close(); removeRoot(root); }
});

test('HF15-01 scoped proof 只在 adapter 门禁路径发，owner 不冒充', async () => {
  const root = tempRoot(); const core = openCore(root);
  const ids = seed(core);
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs,
    logger: new Logger(paths.logsDir),
    runtime: { instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0 },
    secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    sourceBindings: { adapterSourceId: SRC },
    onStop: () => server.close(),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, token: string) => {
    const res = await fetch(`${base}${path}`, { method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() as any, headers: res.headers };
  };
  try {
    const adapter = await post('/v1/memory/detail',
      { memoryId: ids.facts[1], callerContext: { sourceId: SRC, conversationId: 'conv-p2' } },
      secrets.adapterToken);
    assert.equal(adapter.status, 200);
    assert.equal(adapter.headers.get('x-umcm-scoped-governance'), 'scoped-governance-v1');
    assert.ok(adapter.headers.get('x-umcm-instance-id'));
    assert.equal(adapter.json.data.sourcesTotal, 1);
    const owner = await post('/v1/memory/detail',
      { memoryId: ids.facts[1] }, secrets.ownerToken);
    assert.equal(owner.status, 200);
    assert.equal(owner.headers.get('x-umcm-scoped-governance'), null,
      'owner 路径不发 scoped governance proof');
    const fg = await post('/v1/memory/observation/maintenance',
      { mode: 'foreground', limit: 50, callerContext: { sourceId: SRC, conversationId: 'live' } },
      secrets.adapterToken);
    assert.equal(fg.headers.get('x-umcm-scoped-governance'), 'scoped-governance-v1');
    assert.equal(fg.json.data.total, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    core.close(); removeRoot(root);
  }
});
