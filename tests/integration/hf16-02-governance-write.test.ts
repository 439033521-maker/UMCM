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
 * HF16-02 Core：版本化治理写入口 envelope 前置校验（协议/白名单/
 * 实例/epoch/caller 一致性）+ 白名单 dispatch 复用既有业务事务；
 * capabilities governanceWriteV1 global/scoped 分开宣告；maintenance
 * run 纳入新入口、旧路由 run/legacy_register owner-only。
 * 真实旧 Core 404/热切换矩阵见证据包 HF16-02（历史 dist 原件）。
 */
const SRC = 'hf16-02-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const SECRETS = { adapterToken: 'hf16-02-adapter', ownerToken: 'hf16-02-owner' };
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
  text: string, eventId: number, quote: string): string {
  const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `hf16-${randomUUID()}`, sourceId: SRC,
    restoreEpoch: core.store.restoreEpoch(),
    operations: [{ opId: 'o1', action: 'create', kind: 'fact', scope, scopeId,
      subjectKey: subject, text, reason: 'seed',
      evidenceRefs: [{ eventId, quote, role: 'direct' }] }],
  }), ON);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
  return r.results[0].memoryId as string;
}

async function start(root: string, bindings = true) {
  const core = openCore(root);
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const instanceId = randomUUID();
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs,
    logger: new Logger(paths.logsDir),
    runtime: {
      instanceId, pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0,
    },
    secrets: SECRETS, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    ...(bindings ? { sourceBindings: { adapterSourceId: SRC } } : {}),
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
  return {
    core, base, instanceId, call,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      core.close();
    },
  };
}

function seed(core: Core) {
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  const proj = applyProjectWrite(core.db, core.store, {
    operationId: `hf16-proj-${randomUUID()}`, sourceId: SRC, action: 'create', name: 'HF16 项目',
  } as never, { owner: true });
  const p1 = (proj.receipt as { projectId: string }).projectId;
  ingest(core, 'conv-p1', '项目会话开场');
  ingest(core, 'conv-unbound', '未绑定开场');
  applyProjectWrite(core.db, core.store, {
    operationId: `hf16-bind-${randomUUID()}`, sourceId: SRC, action: 'bind', projectId: p1,
    conversation: { sourceId: SRC, conversationId: 'conv-p1' }, userAuthorized: true,
  } as never, { owner: true });
  const e1 = ingest(core, 'conv-p1', '项目清晨跑步五公里');
  const e2 = ingest(core, 'conv-p1', '项目清晨游泳一千米');
  const f1 = createFact(core, 'project', p1, 'p1_run', '项目成员清晨跑步五公里配速稳定', e1, '项目清晨跑步五公里');
  const f2 = createFact(core, 'project', p1, 'p1_swim', '项目成员清晨游泳一千米自由泳', e2, '项目清晨游泳一千米');
  const e3 = ingest(core, 'conv-p1', '我每天六点起床');
  const g1 = createFact(core, 'global', '*', 'wake_time', '用户每天六点起床', e3, '我每天六点起床');
  return { p1, f1, f2, e1, e2, g1 };
}

test('HF16-02 governance-write envelope 正负例 + capabilities 分开宣告', async () => {
  const root = tempRoot();
  const h = await start(root);
  try {
    const fx = seed(h.core);
    const epoch = h.core.store.restoreEpoch();
    const caps = await h.call('GET', '/v1/memory/capabilities');
    const gw = caps.json.data.governanceWriteV1;
    assert.equal(gw.protocolVersion, 1);
    assert.equal(gw.globalReady, true);
    assert.equal(gw.scopedReady, true);
    assert.equal(gw.readiness.observation_maintenance_run.globalReady, false);
    assert.equal(gw.readiness.observation_maintenance_run.scopedReady, true);
    assert.equal(caps.headers.get('x-umcm-governance-write'), 'governance-write-v1');
    assert.ok(!JSON.stringify(gw).includes(SRC), 'capabilities 不泄露绑定 sourceId');

    const env = (operation: string, request: unknown, conv = 'conv-p1') => ({
      protocolVersion: 1, operation, expectedCoreInstanceId: h.instanceId,
      restoreEpoch: epoch,
      callerContext: { sourceId: SRC, conversationId: conv, epoch },
      request,
    });
    // scoped rescan 正例 + proof 头
    const rs = await h.call('POST', '/v1/memory/governance-write/v1',
      env('observation_rescan', { scope: 'project', scopeId: fx.p1 }));
    assert.equal(rs.status, 200, JSON.stringify(rs.json));
    assert.equal(rs.headers.get('x-umcm-governance-write'), 'governance-write-v1');
    assert.equal(rs.headers.get('x-umcm-instance-id'), h.instanceId);
    // 未绑定会话 scoped rescan 拒绝且 runs 不增
    const runsBefore = (h.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM maintenance_runs') as any).n;
    const rsBad = await h.call('POST', '/v1/memory/governance-write/v1',
      env('observation_rescan', { scope: 'project', scopeId: fx.p1 }, 'conv-unbound'));
    assert.equal(rsBad.status, 401);
    assert.equal((h.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM maintenance_runs') as any).n, runsBefore);
    // explicit target update 正例
    const upd = await h.call('POST', '/v1/memory/governance-write/v1',
      env('memory_update', {
        operationId: 'hf16-upd-1', sourceId: SRC, action: 'revise', scope: 'global',
        scopeId: '*', targetId: fx.g1, expectedRevision: 1, pinned: true, userAuthorized: true,
      }));
    assert.equal(upd.status, 200, JSON.stringify(upd.json));
    assert.equal((h.core.db.get('SELECT revision FROM memories WHERE id=?', fx.g1) as any).revision, 2);
    // envelope 负例零写
    const memBefore = (h.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories') as any).n;
    for (const bad of [
      { ...env('observation_rescan', { scope: 'project', scopeId: fx.p1 }), operation: 'delete_all' },
      { ...env('observation_rescan', { scope: 'project', scopeId: fx.p1 }), protocolVersion: 2 },
      { ...env('observation_rescan', { scope: 'project', scopeId: fx.p1 }), expectedCoreInstanceId: 'other' },
      { ...env('observation_rescan', { scope: 'project', scopeId: fx.p1 }), restoreEpoch: 'stale' },
      { ...env('observation_rescan', { scope: 'project', scopeId: fx.p1 }), targetAuthorization: { a: 1 } },
      { ...env('observation_rescan', { scope: 'project', scopeId: fx.p1 }), extra: 1 },
    ]) {
      const r = await h.call('POST', '/v1/memory/governance-write/v1', bad);
      assert.ok(r.status >= 400 && r.status < 500, `${r.status} ${JSON.stringify(r.json)}`);
    }
    assert.equal((h.core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories') as any).n, memBefore);
    // maintenance run：新入口可信 caller 可用，旧路由 adapter 401 / owner 200
    const run = await h.call('POST', '/v1/memory/governance-write/v1',
      env('observation_maintenance_run', { mode: 'run' }));
    assert.equal(run.status, 200, JSON.stringify(run.json));
    const runOldAdapter = await h.call('POST', '/v1/memory/observation/maintenance', { mode: 'run' });
    assert.equal(runOldAdapter.status, 401);
    const legacyAdapter = await h.call('POST', '/v1/memory/observation/maintenance', { mode: 'legacy_register' });
    assert.equal(legacyAdapter.status, 401);
    const runOwner = await h.call('POST', '/v1/memory/observation/maintenance',
      { mode: 'run' }, SECRETS.ownerToken);
    assert.equal(runOwner.status, 200);
  } finally {
    await h.close();
    removeRoot(root);
  }
});

test('HF16-02 未绑定 capabilities scopedReady=false 而 globalReady=true', async () => {
  const root = tempRoot();
  const h = await start(root, false);
  try {
    const caps = await h.call('GET', '/v1/memory/capabilities');
    const gw = caps.json.data.governanceWriteV1;
    assert.equal(gw.globalReady, true);
    assert.equal(gw.scopedReady, false);
    assert.equal(gw.scopedReason, 'binding_required');
    assert.equal(gw.readiness.memory_update.globalReady, true);
    assert.equal(gw.readiness.memory_update.scopedReady, false);
  } finally {
    await h.close();
    removeRoot(root);
  }
});
