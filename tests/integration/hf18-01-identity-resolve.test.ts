import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyProjectWrite } from '../../src/core/task';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF18 §3.3 窄只读身份解析：可见 scope 内精确候选唯一性
 * （unique/ambiguous/not_found/unavailable），不回正文、
 * 不开放 owner controls、严格字段与能力协商。
 */
const SRC = 'hf18-01-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const SECRETS = { adapterToken: 'hf18-adapter', ownerToken: 'hf18-owner' };
let seq = 0;
function ingest(core: Core, conv: string, text: string): number {
  seq += 1;
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, conv, [
    envelope(SRC, conv, { eventKey: `k${seq}-${randomUUID()}`, text, occurredAtMs: 1000 * seq }),
  ])));
  return r.committed[0]!.eventId as number;
}
function createFact(core: Core, scope: string, scopeId: string, subject: string,
  text: string, eventId: number, quote: string, keywords: string[] = []): string {
  const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `hf18-${randomUUID()}`, sourceId: SRC,
    restoreEpoch: core.store.restoreEpoch(),
    operations: [{ opId: 'o1', action: 'create', kind: 'fact', scope, scopeId,
      subjectKey: subject, text, keywords, reason: 'seed',
      evidenceRefs: [{ eventId, quote, role: 'direct' }] }],
  }), ON);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
  return r.results[0].memoryId as string;
}

test('HF18 identity-resolve 唯一/歧义/未找到/scope 可见性/严格字段', async () => {
  const root = tempRoot('umcm-hf18-identity-');
  const core = openCore(root);
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs,
    logger: new Logger(paths.logsDir),
    runtime: {
      instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0,
    },
    secrets: SECRETS, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    sourceBindings: { adapterSourceId: SRC },
    onStop: () => server.close(),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, token = SECRETS.adapterToken) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any, headers: res.headers };
  };
  try {
    const ev = ingest(core, 'conv-p1', '晨会九点');
    const proj = applyProjectWrite(core.db, core.store, {
      operationId: `hf18-proj-${randomUUID()}`, sourceId: SRC,
      action: 'create', name: 'HF18项目',
    }, { owner: true });
    const projectId = (proj.receipt as any).projectId as string;
    applyProjectWrite(core.db, core.store, {
      operationId: `hf18-bind-${randomUUID()}`, sourceId: SRC,
      action: 'bind', projectId,
      conversation: { sourceId: SRC, conversationId: 'conv-p1' },
      userAuthorized: true,
    }, { owner: true });
    const g = createFact(core, 'global', '*', '晨会时间', '晨会时间是上午九点', ev, '晨会九点', ['晨会']);
    const p = createFact(core, 'project', projectId, '晨会时间', '晨会时间是上午十点', ev, '晨会九点', ['晨会']);
    const wake = createFact(core, 'global', '*', '起床时间', '用户每天六点起床', ev, '晨会九点', ['起床']);
    const caller = { sourceId: SRC, conversationId: 'conv-p1', epoch: core.store.restoreEpoch() };
    const resolve = (slot: string, scopeHint?: string, conv = 'conv-p1') => call(
      'POST', '/v1/memory/identity-resolve/v1',
      { protocolVersion: 1, slot, ...(scopeHint ? { scopeHint } : {}),
        callerContext: { ...caller, conversationId: conv } });

    // 多 scope 同名未指定 -> ambiguous，不回正文
    const amb = await resolve('晨会时间');
    assert.equal(amb.status, 200, JSON.stringify(amb.json));
    assert.equal(amb.json.data.status, 'ambiguous');
    assert.equal(JSON.stringify(amb.json).includes('上午九点'), false);
    // 指定 scope -> unique 且身份精确
    const gp = await resolve('晨会时间', 'project');
    assert.equal(gp.json.data.status, 'unique');
    assert.equal(gp.json.data.target.memoryId, p);
    assert.equal(gp.json.data.target.scope, 'project');
    const gg = await resolve('晨会时间', 'global');
    assert.equal(gg.json.data.target.memoryId, g);
    // 未绑定会话看不到 project 候选（只剩 global unique）
    ingest(core, 'conv-other', '别的会话');
    const other = await resolve('晨会时间', undefined, 'conv-other');
    assert.equal(other.json.data.status, 'unique');
    assert.equal(other.json.data.target.memoryId, g);
    // 前缀槽不匹配长 subject；完整参考唯一；未找到
    assert.equal((await resolve('起床')).json.data.status, 'not_found');
    const ref = await resolve('每天六点起床');
    assert.equal(ref.json.data.status, 'unique');
    assert.equal(ref.json.data.target.memoryId, wake);
    assert.equal((await resolve('不存在的主题甲')).json.data.status, 'not_found');
    // 严格字段/协议/能力
    const bad = await call('POST', '/v1/memory/identity-resolve/v1',
      { protocolVersion: 1, slot: '起床时间', targetId: wake, callerContext: caller });
    assert.equal(bad.status, 400);
    const badProto = await call('POST', '/v1/memory/identity-resolve/v1',
      { protocolVersion: 2, slot: '起床时间', callerContext: caller });
    assert.equal(badProto.status, 400);
    const caps = await call('GET', '/v1/memory/capabilities');
    assert.equal(caps.json.data.identityResolveV1.protocolVersion, 1);
    assert.equal(caps.json.data.identityResolveV1.globalReady, true);
    assert.equal(caps.json.data.identityResolveV1.scopedReady, true);
    assert.ok(amb.headers.get('x-umcm-instance-id'));
    assert.equal(amb.headers.get('x-umcm-scoped-governance'), 'scoped-governance-v1');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    core.close();
    removeRoot(root);
  }
});
