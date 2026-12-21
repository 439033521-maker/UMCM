import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import * as collaborativeContracts from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { conversationScopeId } from '../../src/core/identity';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF10-01 有效能力协商（施工单 §3）：capabilities 按本次调用者返回
 * linkedTargetEvidenceV1 + readiness，旧 bool 与 readiness 恒一致；
 * 无绑定/空白绑定/协作关闭不宣告可用且 legacy 同源跨会话不丢；
 * 已绑定 ready 且跨源精确版本取证；伪 caller/scope 不越权无 fallback。
 * 本文件在 HF9 上应失败（capabilities 无 readiness 且无绑定仍 true）。
 */
const SEED = 'hf10-seed';
const ADAPTER = 'hf10-adapter';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};

type Fixture = {
  root: string; core: Core; base: string; token: string; ownerToken: string;
  restart: (opts: SetupOpts) => Promise<void>;
  stop: () => Promise<void>;
};
type SetupOpts = { bindings?: { adapterSourceId?: string } | false; collaborative?: boolean };

async function setup(opts: SetupOpts = {}): Promise<Fixture> {
  const root = tempRoot('hf10-');
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg); ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const core = openCore(root);
  let server: Server | undefined;
  let port = 0;
  const start = async (o: SetupOpts) => {
    server = createHttpServer({
      db: core.db, store: core.store, blobs: core.blobs, logger: new Logger(paths.logsDir),
      runtime: {
        instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
        nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
        platform: process.platform, arch: process.arch, dataRoot: root, port,
      },
      secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
      onStop: () => server?.close(),
      collaborativePolicy: o.collaborative === false ? { ...ON, enabled: false } : ON,
      observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
      ...(o.bindings === false || o.bindings === undefined
        ? (o.bindings === false ? {} : { sourceBindings: { adapterSourceId: ADAPTER } })
        : { sourceBindings: o.bindings }),
    });
    await new Promise<void>((resolve) => server?.listen(port, '127.0.0.1', () => resolve()));
    port = (server.address() as AddressInfo).port;
  };
  await start(opts);
  for (const s of [SEED, ADAPTER]) {
    core.store.registerSource({ sourceId: s, host: 'test', profile: 'test', version: '1', capabilities: {} });
  }
  return {
    root, core, token: secrets.adapterToken, ownerToken: secrets.ownerToken,
    get base() { return `http://127.0.0.1:${port}`; },
    restart: async (o) => {
      await new Promise<void>((resolve) => {
        server?.close(() => resolve());
        server?.closeIdleConnections();
      });
      await start(o);
    },
    stop: async () => {
      await new Promise<void>((resolve) => server?.close(() => resolve()));
      core.close(); removeRoot(root);
    },
  } as Fixture;
}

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
async function caps(f: Fixture, token = f.token) {
  const res = await fetch(`${f.base}/v1/memory/capabilities`, {
    headers: { authorization: `Bearer ${token}`, connection: 'close' },
  });
  return { status: res.status, json: await res.json() as any };
}
async function evidence(f: Fixture, body: unknown, token = f.token) {
  const res = await fetch(`${f.base}/v1/memory/evidence`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', connection: 'close' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() as any };
}
/** 同源跨会话旧配置形状：old 原文绑定 global fact，live 当前提问。 */
function sameSourceFixture(f: Fixture) {
  const oldText = '旧会话里说过的真人原文。';
  const ev1 = ingest(f.core, ADAPTER, 'old', oldText);
  const target = createFact(f.core, ADAPTER, `hf10_fact_${randomUUID().slice(0, 8)}`,
    '旧会话事实摘要。', ev1, oldText);
  const ev2 = ingest(f.core, ADAPTER, 'live', '当前真人提问。');
  const body = {
    conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target,
    currentEventId: ev2, restoreEpoch: f.core.store.restoreEpoch(),
  };
  return { ev1, ev2, target, body };
}

test('HF10-01 无绑定：effective bool=false/binding_required，legacy [2,1] 不丢，直发 linked 仍 fail closed', async () => {
  const f = await setup({ bindings: false });
  try {
    const { ev1, ev2, body } = sameSourceFixture(f);
    const c = await caps(f);
    assert.equal(c.status, 200);
    assert.equal(c.json.data.linkedTargetEvidenceV1, false, 'HF9 Adapter 据此自动走旧路径');
    assert.equal(c.json.data.linkedTargetEvidenceReadyV1, false);
    assert.equal(c.json.data.linkedTargetEvidenceReasonV1, 'binding_required');
    assert.equal(JSON.stringify(c.json).includes(ADAPTER), false, '不泄露绑定 source');
    assert.equal(JSON.stringify(c.json).includes(f.token), false, '不泄露 token');
    // owner 既有审计权：ready（不授予普通 Adapter）。
    const ownerCaps = await caps(f, f.ownerToken);
    assert.equal(ownerCaps.json.data.linkedTargetEvidenceV1, true);
    assert.equal(ownerCaps.json.data.linkedTargetEvidenceReadyV1, true);
    assert.equal(ownerCaps.json.data.linkedTargetEvidenceReasonV1, 'ready');
    const legacy = await evidence(f, body);
    assert.equal(legacy.status, 200, JSON.stringify(legacy.json));
    assert.deepEqual(legacy.json.data.items.map((i: any) => i.eventId), [ev2, ev1]);
    assert.equal('target' in legacy.json.data, false, 'HF8 Adapter 省略新字段黄金形状');
    // callerTrusted 未被无条件放开：直发新模式仍 unavailable、无异源/计数泄露。
    const linked = await evidence(f, { ...body, targetEvidenceMode: 'linked_current' });
    assert.equal(linked.json.data.target.status, 'unavailable');
    assert.equal(linked.json.data.target.linkedTotal, null);
    assert.deepEqual(linked.json.data.items.map((i: any) => i.eventId), [ev2]);
  } finally { await f.stop(); }
});

test('HF10-01 已绑定：ready/true 一致，跨源精确版本取证 current/local/linked 去重', async () => {
  const f = await setup();
  try {
    const seedText = '异源种子原话。';
    const seedEv = ingest(f.core, SEED, 'old', seedText);
    const target = createFact(f.core, SEED, 'hf10_bound_fact', '异源事实摘要。', seedEv, seedText);
    const qText = '当前提问也是绑定证据。';
    const qEv = ingest(f.core, ADAPTER, 'live', qText);
    const att = manage(f.core, ADAPTER, [{
      opId: 'o1', action: 'attach_evidence', targetId: target, expectedRevision: 1,
      scope: 'global', scopeId: '*', reason: 'attach',
      evidenceRefs: [{ eventId: qEv, quote: qText, role: 'support' }],
    }]);
    assert.equal(att.results[0]?.outcome, 'applied', JSON.stringify(att));
    const c = await caps(f);
    assert.equal(c.json.data.linkedTargetEvidenceV1, true, 'HF9 Adapter 已绑定新模式正常');
    assert.equal(c.json.data.linkedTargetEvidenceReadyV1, true);
    assert.equal(c.json.data.linkedTargetEvidenceReasonV1, 'ready');
    const linked = await evidence(f, {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target,
      currentEventId: qEv, targetEvidenceMode: 'linked_current', targetRevision: 1,
      restoreEpoch: f.core.store.restoreEpoch(),
    });
    assert.equal(linked.status, 200, JSON.stringify(linked.json));
    assert.equal(linked.json.data.target.status, 'linked_available');
    assert.equal(linked.json.data.target.linkedTotal, 2);
    assert.deepEqual(linked.json.data.items.map((i: any) => i.eventId), [qEv, seedEv],
      'current/local/linked 重合只算一次');
    assert.equal(linked.json.data.items[1].text, seedText);
    assert.equal(linked.json.data.items[1].sourceId, SEED);
    // 错 revision 明确 stale，不偷换版本。
    const stale = await evidence(f, {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target,
      targetEvidenceMode: 'linked_current', targetRevision: 99,
      restoreEpoch: f.core.store.restoreEpoch(),
    });
    assert.equal(stale.json.data.target.status, 'stale_revision');
    assert.equal(stale.json.data.items.some((i: any) => i.linkedToTarget), false);
  } finally { await f.stop(); }
});

test('HF10-01 协作关闭：false/disabled，evidence 保持旧开关语义 401', async () => {
  const f = await setup({ collaborative: false });
  try {
    const c = await caps(f);
    assert.equal(c.json.data.enabled, false);
    assert.equal(c.json.data.linkedTargetEvidenceV1, false);
    assert.equal(c.json.data.linkedTargetEvidenceReadyV1, false);
    assert.equal(c.json.data.linkedTargetEvidenceReasonV1, 'disabled');
    const r = await evidence(f, { conversationId: 'live', sourceId: ADAPTER });
    assert.equal(r.status, 401);
  } finally { await f.stop(); }
});

test('HF10-01 空白/非法绑定：不 ready、legacy 不被拒、linked fail closed；配置解析诊断非敏感', async () => {
  for (const bad of ['', '   ', ` ${ADAPTER} `]) {
    const f = await setup({ bindings: { adapterSourceId: bad } });
    try {
      const { ev1, ev2, body } = sameSourceFixture(f);
      const c = await caps(f);
      assert.equal(c.json.data.linkedTargetEvidenceV1, false, JSON.stringify(bad));
      assert.equal(c.json.data.linkedTargetEvidenceReasonV1, 'binding_required');
      const legacy = await evidence(f, body);
      assert.equal(legacy.status, 200, '空白绑定不得拒绝旧路径');
      assert.deepEqual(legacy.json.data.items.map((i: any) => i.eventId), [ev2, ev1]);
      const linked = await evidence(f, { ...body, targetEvidenceMode: 'linked_current' });
      assert.equal(linked.json.data.target.status, 'unavailable');
    } finally { await f.stop(); }
  }
  const parse = (collaborativeContracts as any).parseSourceBindings as
    ((raw: unknown) => { bindings: unknown; diagnostics: string[] }) | undefined;
  assert.equal(typeof parse, 'function', 'HF10 新增 parseSourceBindings');
  assert.deepEqual(parse?.(undefined), { bindings: undefined, diagnostics: [] });
  assert.deepEqual(parse?.({}), { bindings: undefined, diagnostics: [] });
  assert.deepEqual(parse?.({ adapterSourceId: ADAPTER }),
    { bindings: { adapterSourceId: ADAPTER }, diagnostics: [] });
  for (const raw of [
    { adapterSourceId: '' }, { adapterSourceId: '  ' }, { adapterSourceId: 42 },
    { adapterSourceId: 'x'.repeat(513) }, { adapterSourceId: 'a\u0001b' },
    'not-an-object', [{ adapterSourceId: ADAPTER }],
  ]) {
    const r = parse?.(raw);
    assert.equal(r?.bindings, undefined, JSON.stringify(raw));
    assert.ok((r?.diagnostics.length ?? 0) >= 1);
    assert.equal(JSON.stringify(r?.diagnostics).includes('x'.repeat(20)), false,
      '诊断不回显配置值');
  }
  const typo = parse?.({ adapterSourceID: ADAPTER });
  assert.equal(typo?.bindings, undefined);
  assert.ok(typo?.diagnostics.includes('source_bindings_unknown_key'));
});

test('HF10-01 伪 caller/scope 不符：新路径拒绝，无正文/计数泄露', async () => {
  const f = await setup();
  try {
    const convText = '会话内事实原话。';
    const convEv = ingest(f.core, ADAPTER, 'live', convText);
    const target = createFact(f.core, ADAPTER, 'hf10_conv_fact', '会话事实。', convEv, convText,
      'conversation', conversationScopeId(ADAPTER, 'live'));
    // 伪 caller：sourceId 与服务端绑定不一致 401。
    const forged = await evidence(f, {
      conversationId: 'live', sourceId: SEED, targetMemoryId: target,
      targetEvidenceMode: 'linked_current',
    });
    assert.equal(forged.status, 401);
    assert.equal(JSON.stringify(forged.json).includes(convText), false);
    // scope 不符：其他会话 linked unavailable，linkedTotal=null、无原文。
    const cross = await evidence(f, {
      conversationId: 'elsewhere', sourceId: ADAPTER, targetMemoryId: target,
      targetEvidenceMode: 'linked_current', restoreEpoch: f.core.store.restoreEpoch(),
    });
    assert.equal(cross.status, 200);
    assert.equal(cross.json.data.target.status, 'unavailable');
    assert.equal(cross.json.data.target.linkedTotal, null);
    assert.equal(cross.json.data.items.some((i: any) => i.eventId === convEv), false);
  } finally { await f.stop(); }
});

test('HF10-01 绑定缺失→部署绑定→Core reload 后恢复 ready 与 linked', async () => {
  const f = await setup({ bindings: false });
  try {
    const seedText = 'reload 后可取的异源原话。';
    const seedEv = ingest(f.core, SEED, 'old', seedText);
    const target = createFact(f.core, SEED, 'hf10_reload_fact', 'reload 事实。', seedEv, seedText);
    ingest(f.core, ADAPTER, 'live', 'reload 前提问。');
    const body = {
      conversationId: 'live', sourceId: ADAPTER, targetMemoryId: target,
      targetEvidenceMode: 'linked_current', targetRevision: 1,
      restoreEpoch: f.core.store.restoreEpoch(),
    };
    assert.equal((await caps(f)).json.data.linkedTargetEvidenceReasonV1, 'binding_required');
    assert.equal((await evidence(f, body)).json.data.target.status, 'unavailable');
    await f.restart({ bindings: { adapterSourceId: ADAPTER } });
    const c = await caps(f);
    assert.equal(c.json.data.linkedTargetEvidenceV1, true);
    assert.equal(c.json.data.linkedTargetEvidenceReasonV1, 'ready');
    const linked = await evidence(f, body);
    assert.equal(linked.json.data.target.status, 'linked_available');
    assert.equal(linked.json.data.items.some(
      (i: any) => i.eventId === seedEv && i.linkedToTarget && i.text === seedText), true);
    // 绑定撤除 reload 后回到 binding_required（不永久 ready）。
    await f.restart({ bindings: false });
    assert.equal((await caps(f)).json.data.linkedTargetEvidenceReasonV1, 'binding_required');
  } finally { await f.stop(); }
});
