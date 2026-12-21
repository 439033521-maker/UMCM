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
import { observationMaintenanceForegroundItems } from '../../src/core/observation';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF14-05 证据分页真实绑定与 foreground 全序快照：
 * - evidenceScope=linked_only 目标精确视图与 mixed 的合格 linked 集一致；
 * - viewId 绑定 scope/目标/revision/caller，后页变化 stale+restart；
 * - target unavailable 时 linked_only 不回退本地原文；
 * - foreground Core 全序指纹覆盖所有页，后页等量变化（首页/total 不变）stale。
 */
const SEED = 'hf14-seed';
const ADAPTER = 'hf14-adapter';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
let evSeq = 0;
function ingest(core: Core, source: string, conv: string, text: string): number {
  evSeq += 1;
  const r = ingestBatch(core.db, core.store, parseBatch(batch(source, conv, [
    envelope(source, conv, {
      eventKey: `k${evSeq}-${randomUUID()}`, text, actor: 'human' as never,
      occurredAtMs: 1000 + evSeq * 1000,
    }),
  ])));
  return r.committed[0]?.eventId as number;
}
function linked(core: Core, targetMemoryId: string, over: Record<string, unknown> = {}) {
  return collaborativeEvidenceView(core.db, core.store, {
    conversationId: 'live', sourceId: ADAPTER, targetMemoryId,
    targetEvidenceMode: 'linked_current', callerTrusted: true,
    restoreEpoch: core.store.restoreEpoch(), ...over,
  } as never);
}
async function setup() {
  const root = tempRoot('hf14-05-');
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
    sourceBindings: { adapterSourceId: ADAPTER },
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  for (const s of [SEED, ADAPTER]) {
    core.store.registerSource({ sourceId: s, host: 'test', profile: 'test', version: '1', capabilities: {} });
  }
  return {
    root, core, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    token: secrets.adapterToken,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      core.close(); removeRoot(root);
    },
  };
}
function seedTarget(core: Core): { target: string; linkedIds: number[] } {
  const texts = ['第一件作品是水彩。', '第二件作品也是水彩。', '第三件作品是丙烯。'];
  const linkedIds = texts.map((t) => ingest(core, SEED, 'old', t));
  const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `b-${randomUUID()}`, sourceId: SEED,
    restoreEpoch: core.store.restoreEpoch(),
    operations: [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: 'works_medium', text: '已知三件作品中两件水彩一件丙烯。', reason: 'seed',
      evidenceRefs: linkedIds.map((eventId, i) => ({ eventId, quote: texts[i], role: 'direct' })),
    }],
  }), ON);
  assert.equal(r.results[0]?.outcome, 'applied', JSON.stringify(r));
  return { target: r.results[0]?.memoryId as string, linkedIds };
}

test('HF14-05a linked_only 与 mixed 合格 linked 集一致，exact total/hasMore/viewId', async () => {
  const f = await setup();
  try {
    const { target, linkedIds } = seedTarget(f.core);
    for (let i = 0; i < 5; i += 1) ingest(f.core, ADAPTER, 'live', `本地无关消息 ${i}。`);
    const mixed = linked(f.core, target, { limit: 20 });
    assert.equal(mixed.evidenceScope, 'mixed');
    const mixedLinked = mixed.items.filter((i) => i.linkedToTarget).map((i) => i.eventId).sort();
    assert.deepEqual(mixedLinked, [...linkedIds].sort());
    // linked_only 分两页读全，无漏重，total 精确为 linked 数。
    const p1 = linked(f.core, target, { evidenceScope: 'linked_only', limit: 2, offset: 0 });
    assert.equal(p1.evidenceScope, 'linked_only');
    assert.equal(p1.total, 3);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.nextOffset, 2);
    assert.equal(p1.viewStatus, 'current');
    assert.ok(p1.items.every((i) => i.linkedToTarget === true));
    const p2 = linked(f.core, target, {
      evidenceScope: 'linked_only', limit: 2, offset: 2, viewId: p1.viewId,
    });
    assert.equal(p2.viewStatus, 'current');
    assert.equal(p2.hasMore, false);
    const all = [...p1.items, ...p2.items].map((i) => i.eventId).sort();
    assert.deepEqual(all, mixedLinked);
    // 本地新增不使 linked_only view stale；mixed view 则 stale。
    ingest(f.core, ADAPTER, 'live', '本地又来一条。');
    const p2b = linked(f.core, target, {
      evidenceScope: 'linked_only', limit: 2, offset: 2, viewId: p1.viewId,
    });
    assert.equal(p2b.viewStatus, 'current');
    const mixedStale = linked(f.core, target, { limit: 2, offset: 2, viewId: mixed.viewId });
    assert.equal(mixedStale.viewStatus, 'stale');
    assert.equal(mixedStale.restart?.offset, 0);
    assert.deepEqual(mixedStale.items, []);
    // viewId 跨 scope 借用（mixed 的 viewId 读 linked_only）明确 stale。
    const cross = linked(f.core, target, {
      evidenceScope: 'linked_only', limit: 2, offset: 0, viewId: mixed.viewId,
    });
    assert.equal(cross.viewStatus, 'stale');
    // offset>0 无 viewId 明确 unbound。
    const unbound = linked(f.core, target, { evidenceScope: 'linked_only', limit: 2, offset: 2 });
    assert.equal(unbound.viewStatus, 'unbound_legacy');
    // 非法 scope / 无 linked 模式带 scope 结构化拒绝。
    assert.throws(() => linked(f.core, target, { evidenceScope: 'bogus' }), /evidenceScope/);
    assert.throws(() => collaborativeEvidenceView(f.core.db, f.core.store, {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target,
      evidenceScope: 'linked_only',
    } as never), /evidenceScope/);
    // 能力声明。
    const caps = collaborativeCapabilities(ON, { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 });
    assert.equal(caps.evidenceViewPagingV1, true);
    assert.equal(caps.evidenceLinkedOnlyV1, true);
    assert.equal((caps.observation as Record<string, unknown>).foregroundSnapshotV1, true);
  } finally { await f.stop(); }
});

test('HF14-05b linked_only target unavailable/stale 不回退本地原文', async () => {
  const f = await setup();
  try {
    const { target } = seedTarget(f.core);
    ingest(f.core, ADAPTER, 'live', '本地原文不应在 linked_only 出现。');
    const untrusted = linked(f.core, target, { evidenceScope: 'linked_only', callerTrusted: false });
    assert.equal(untrusted.target?.status, 'unavailable');
    assert.deepEqual(untrusted.items, []);
    assert.equal(untrusted.total, null);
    assert.equal(untrusted.hasMore, false);
    const staleRev = linked(f.core, target, { evidenceScope: 'linked_only', targetRevision: 99 });
    assert.equal(staleRev.target?.status, 'stale_revision');
    assert.deepEqual(staleRev.items, []);
    const missing = linked(f.core, 'no-such-memory', { evidenceScope: 'linked_only' });
    assert.equal(missing.target?.status, 'unavailable');
    assert.deepEqual(missing.items, []);
  } finally { await f.stop(); }
});

test('HF14-05c HTTP viewId/evidenceScope 透传与 foreground viewId 透传', async () => {
  const f = await setup();
  try {
    const { target } = seedTarget(f.core);
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`${f.base}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${f.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() as any };
    };
    const p1 = await post('/v1/memory/evidence', {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target, targetRevision: 1,
      targetEvidenceMode: 'linked_current', evidenceScope: 'linked_only', limit: 2, offset: 0,
      restoreEpoch: f.core.store.restoreEpoch(),
    });
    assert.equal(p1.status, 200, JSON.stringify(p1.json));
    assert.equal(p1.json.data.evidenceScope, 'linked_only');
    assert.equal(p1.json.data.total, 3);
    const p2 = await post('/v1/memory/evidence', {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target, targetRevision: 1,
      targetEvidenceMode: 'linked_current', evidenceScope: 'linked_only', limit: 2, offset: 2,
      viewId: p1.json.data.viewId, restoreEpoch: f.core.store.restoreEpoch(),
    });
    assert.equal(p2.json.data.viewStatus, 'current');
    assert.equal(p2.json.data.returned, 1);
    const bad = await post('/v1/memory/evidence', {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target,
      targetEvidenceMode: 'linked_current', evidenceScope: 'bogus',
    });
    assert.equal(bad.status, 400);
  } finally { await f.stop(); }
});

test('HF14-05d foreground 全序快照：后页等量变化 stale，首页/total 不变', async () => {
  const f = await setup();
  try {
    const db = f.core.db;
    const mk = (n: number) => {
      db.run(
        `INSERT INTO consolidation_identities(id,identity_key,scope,scope_id,topic_key,facet_key,
           granularity,state,state_reason,state_since_ms,change_generation,processed_generation,created_ms,updated_ms)
         VALUES(?,?,?,?,?,'f','overview','pending_verification','submitted',1,1,0,1,?)`,
        `id-${n}`, `key-${n}`, 'global', '*', `topic-${n}`, n,
      );
      db.run(
        `INSERT INTO maintenance_queue(id,kind,dedupe_key,scope,scope_id,identity_id,
           target_generation,state,priority,attempts,available_ms,created_ms,updated_ms)
         VALUES(?,'verify_consolidation',?,'global','*',?,1,'awaiting_foreground',0,0,1,1,?)`,
        `q-${n}`, `dedupe-${n}`, `id-${n}`, n,
      );
    };
    mk(1); mk(2); mk(3);
    const p1 = observationMaintenanceForegroundItems(db, { limit: 2, offset: 0 }) as any;
    assert.equal(p1.viewStatus, 'current');
    assert.equal(p1.total, 3);
    assert.match(p1.viewId, /^fg1\.3\.[0-9a-f]{16}$/);
    const p2 = observationMaintenanceForegroundItems(db, { limit: 2, offset: 2, viewId: p1.viewId }) as any;
    assert.equal(p2.viewStatus, 'current');
    assert.equal(p2.items.length, 1);
    // 后页等量变化：第三项 identity 状态/generation 变，首页与 total 不变。
    db.run("UPDATE consolidation_identities SET state='insufficient_support', change_generation=2 WHERE id='id-3'");
    const stale = observationMaintenanceForegroundItems(db, { limit: 2, offset: 2, viewId: p1.viewId }) as any;
    assert.equal(stale.viewStatus, 'stale');
    assert.equal(stale.restart, true);
    assert.deepEqual(stale.items, []);
    assert.equal(stale.total, 3);
    assert.notEqual(stale.viewId, p1.viewId);
    // offset>0 无 viewId 明确 unbound；非法 viewId 拒绝。
    const unbound = observationMaintenanceForegroundItems(db, { limit: 2, offset: 2 }) as any;
    assert.equal(unbound.viewStatus, 'unbound_legacy');
    assert.throws(() => observationMaintenanceForegroundItems(db, { viewId: '' }), /viewId/);
    // scope 过滤口径绑定：同 viewId 换 scope 过滤 stale。
    const crossScope = observationMaintenanceForegroundItems(db, {
      limit: 2, offset: 0, scope: 'global', scopeId: '*', viewId: stale.viewId,
    }) as any;
    assert.equal(crossScope.viewStatus, 'stale');
  } finally { await f.stop(); }
});
