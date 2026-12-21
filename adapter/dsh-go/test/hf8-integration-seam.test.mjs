/**
 * HF8 集成接缝：tools.acquireCurrentTurnEvidence 优先调用 HF8-03
 * collector.ensureTurnEvidenceAcked（满队列/迟到 ACK 当轮证据可得），
 * 等待后复核 live turn/epoch 不变，旧授权不复活、旧代次 ACK 不误用。
 * 合成夹具，零模型。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../lib/collector.js';
import { AdapterState } from '../lib/state.js';
import { AdapterLogger } from '../lib/log.js';
import { acquireCurrentTurnEvidence } from '../lib/tools.js';
import { FakeSession, waitFor } from './harness.mjs';

const silent = () => new AdapterLogger({ level: 'silent' });
const ev = (seq, type, data = {}) => ({ seq, time: 1_700_000_000_000 + seq * 1000, type, data });
const user = (seq, text) => ev(seq, 'user/message', {
  id: `m${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
});
const asst = (seq, text) => ev(seq, 'assistant/message', {
  message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text }] },
});
const turnStart = (seq, turn) => ev(seq, 'turn/start', { turn });
const turnEnd = (seq, turn) => ev(seq, 'turn/end', { turn, reason: { kind: 'completed' } });

function coreClient() {
  const store = new Map();
  let nextId = 1;
  const client = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => client.backedOff === true,
    backedOff: false,
    store,
    batches: [],
    epoch: 'epoch-A',
    call: async () => ({ dbId: 'db-A', restoreEpoch: client.epoch, instanceId: 'fake' }),
    postEvents: async (batch) => {
      client.batches.push(JSON.parse(JSON.stringify(batch)));
      return {
        batchId: batch.batchId, dbId: 'db-A', restoreEpoch: client.epoch,
        committed: batch.events.map((e) => {
          const k = `${batch.conversationId}:${e.eventKey}`;
          if (store.has(k)) return { eventKey: e.eventKey, eventId: store.get(k), status: 'duplicate' };
          const id = nextId; nextId += 1; store.set(k, id);
          return { eventKey: e.eventKey, eventId: id, status: 'new' };
        }),
        checkpoint: batch.checkpoint ?? null, checkpointStatus: 'advanced',
      };
    },
    importEvent: async ({ envelope, batchId }) => {
      const k = `${envelope.conversationId}:${envelope.eventKey}`;
      if (!store.has(k)) { store.set(k, nextId); nextId += 1; }
      return {
        batchId, dbId: 'db-A', restoreEpoch: client.epoch,
        committed: [{ eventKey: envelope.eventKey, eventId: store.get(k), status: 'new' }],
        checkpoint: envelope.eventKey, checkpointStatus: 'advanced',
      };
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ apiVersion: 'fake', capabilities: {} }),
  };
  return client;
}

function newCollector(client, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-hf8seam-'));
  const logger = silent();
  const state = new AdapterState({ dir, logger });
  state.reconcileIdentity({ dbId: 'db-A', restoreEpoch: 'epoch-A' });
  const collector = new Collector({
    config: {
      batchIntervalMs: 5, maxBatchEvents: 50, backoffMinMs: 5, backoffMaxMs: 40,
      host: 'go', profile: 'p', collectAssistantChunks: false, collectRequestHeader: false,
      identityProbeIntervalMs: 60_000, ...over,
    },
    client, state, logger,
  });
  return { collector, state };
}

test('HF8-SEAM-01 满队列+迟到 ACK：acquire 经 ensure 取得当轮精确证据，不等历史排空', async () => {
  const client = coreClient();
  client.backedOff = true;
  client.connection.nextRetryAtMs = Date.now() + 60_000;
  const { collector, state } = newCollector(client, {
    collectorQueueGlobalBytes: 64 * 1024,
    collectorQueuePerSessionBytes: 64 * 1024,
    collectorIntakeSliceEvents: 500,
  });
  const seed = Array.from({ length: 200 }, (_, i) => asst(i, 'z'.repeat(2048)));
  const session = new FakeSession({ id: 'c1', seed });
  collector.onSessionCreated(session);
  await waitFor(() => collector.sessions.get('c1').queue.length > 5, 5000, '队列填满');
  await new Promise((r) => setTimeout(r, 100));
  collector.onSessionEvent(session, turnStart(200, 9));
  collector.onSessionEvent(session, user(201, '请记住当轮证据在杭州'));
  const turnHuman = collector.turnHuman('c1');
  assert.equal(turnHuman?.eventKey, 's201');

  // offline：有界失败，不伪造证据、不复活任何授权
  const t0 = Date.now();
  const offline = await acquireCurrentTurnEvidence({
    collector, state, config: {}, conversationId: 'c1', degraded: false, turnHuman, waitMs: 300,
  });
  assert.equal(offline.ok, false);
  assert.equal(offline.reason, 'evidence_not_ingested');
  assert.ok(Date.now() - t0 < 2000, '取证等待有界');

  // 恢复后迟到 ACK：当轮证据优先取得，eventId 精确绑定 s201
  client.backedOff = false;
  client.connection.nextRetryAtMs = 0;
  const got = await acquireCurrentTurnEvidence({
    collector, state, config: {}, conversationId: 'c1', degraded: false, turnHuman, waitMs: 5000,
  });
  assert.equal(got.ok, true, JSON.stringify(got));
  assert.equal(got.eventKey, 's201');
  assert.equal(got.eventId, client.store.get('c1:s201'));
  assert.equal(got.eventId, state.eventIdFor('c1', 's201'));
  assert.equal(got.restoreEpoch, 'epoch-A');
  assert.deepEqual(got.evidenceRefs, [{ eventId: got.eventId, quote: '请记住当轮证据在杭州', role: 'direct' }]);
  assert.ok(client.store.size < 202, `不应等全部历史排空（已 ACK ${client.store.size}）`);

  // turn 结束后旧 turnHuman 不得复活授权/证据
  collector.onSessionEvent(session, turnEnd(202, 9));
  const stale = await acquireCurrentTurnEvidence({
    collector, state, config: {}, conversationId: 'c1', degraded: false, turnHuman, waitMs: 300,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, 'turn_changed');
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-SEAM-02 等待中 turn 切换/epoch 变化：迟到 ACK 不误用', async () => {
  const baseState = (ident) => ({
    coreIdentity: ident,
    syncStateValid: () => true,
    eventIdFor: () => 42,
    latestHumanEventId: () => ({ eventKey: 's7', eventId: 42 }),
  });
  const turnHuman = { live: true, eventKey: 's7', turn: 3, text: '请记住旧轮次' };

  // turn 在等待中切换
  let live = turnHuman;
  const collectorTurn = {
    recheckIdentity: async () => {},
    ensureTurnEvidenceAcked: async () => {
      live = { live: true, eventKey: 's9', turn: 4, text: '新轮次' };
      return { acked: true, eventKey: 's7', eventId: 42, pending: 0, deferred: 0, dbId: 'db-A', restoreEpoch: 'epoch-A' };
    },
    turnHuman: () => live,
  };
  const r1 = await acquireCurrentTurnEvidence({
    collector: collectorTurn, state: baseState({ dbId: 'db-A', restoreEpoch: 'epoch-A' }),
    config: {}, conversationId: 'c1', degraded: false, turnHuman, waitMs: 1000,
  });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'turn_changed');

  // epoch 在等待中变化：ensure 返回旧代次 ACK 亦拒绝
  const ident = { dbId: 'db-A', restoreEpoch: 'epoch-A' };
  const collectorEpoch = {
    recheckIdentity: async () => {},
    ensureTurnEvidenceAcked: async () => {
      ident.restoreEpoch = 'epoch-B';
      return { acked: true, eventKey: 's7', eventId: 42, pending: 0, deferred: 0, dbId: 'db-A', restoreEpoch: 'epoch-A' };
    },
    turnHuman: () => turnHuman,
  };
  const r2 = await acquireCurrentTurnEvidence({
    collector: collectorEpoch, state: baseState(ident),
    config: {}, conversationId: 'c1', degraded: false, turnHuman, waitMs: 1000,
  });
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'epoch_changed');

  // ensure 确定性不可用（mapping_unavailable）不回退 latest 冒充
  const collectorGone = {
    recheckIdentity: async () => {},
    ensureTurnEvidenceAcked: async () => ({
      acked: false, eventKey: 's7', eventId: null, reason: 'mapping_unavailable',
      pending: 0, deferred: 0, dbId: 'db-A', restoreEpoch: 'epoch-A',
    }),
    turnHuman: () => turnHuman,
  };
  const r3 = await acquireCurrentTurnEvidence({
    collector: collectorGone, state: baseState({ dbId: 'db-A', restoreEpoch: 'epoch-A' }),
    config: {}, conversationId: 'c1', degraded: false, turnHuman, waitMs: 1000,
  });
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'evidence_not_ingested');
});
