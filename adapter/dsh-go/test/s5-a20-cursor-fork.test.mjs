/**
 * A20：游标只前进不后退；未知 fork 继承范围不自动提取。
 * 宿主为模拟对象（fake client），不代表真实 DSH Go 实测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../lib/collector.js';
import { AdapterState } from '../lib/state.js';
import { AdapterLogger } from '../lib/log.js';
import { FakeSession, userMessage, resetSeq, waitFor } from './harness.mjs';

function newCollector(client, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-a20-'));
  const logger = new AdapterLogger({ level: 'silent' });
  const state = new AdapterState({ dir, logger });
  const recorded = [];
  // U06：新契约要求 fake Core 与真实 Core 一样返回并匹配数据库身份/恢复代次。
  const strictClient = {
    ...client,
    postEvents: async (...args) => {
      const receipt = await client.postEvents(...args);
      return receipt !== null && typeof receipt === 'object' ? { dbId: 'db-A', restoreEpoch: 'epoch-A', ...receipt } : receipt;
    },
    ...(typeof client.importEvent === 'function' ? { importEvent: async (...args) => {
      const receipt = await client.importEvent(...args);
      return receipt !== null && typeof receipt === 'object' ? { dbId: 'db-A', restoreEpoch: 'epoch-A', ...receipt } : receipt;
    } } : {}),
  };
  const stateForCollector = typeof useState !== 'undefined' ? useState : typeof state !== 'undefined' ? state : null;
  if (stateForCollector !== null) stateForCollector.reconcileIdentity({ dbId: 'db-A', restoreEpoch: 'epoch-A' });
  const collector = new Collector({
    config: {
      batchIntervalMs: 5,
      maxBatchEvents: 50,
      backoffMinMs: 5,
      backoffMaxMs: 20,
      host: 'go',
      profile: 'p',
      collectAssistantChunks: false,
      collectRequestHeader: false,
      ...over,
    },
    client: strictClient,
    state,
    logger,
    evidence: { record: (kind, payload) => recorded.push({ kind, payload }) },
    now: () => Date.now(),
  });
  return { collector, state, recorded };
}

function ackClient(batches) {
  return {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    postEvents: async (batch) => {
      batches.push(JSON.parse(JSON.stringify(batch)));
      return {
        batchId: batch.batchId,
        committed: batch.events.map((e, i) => ({ eventKey: e.eventKey, eventId: 1000 + batches.length * 10 + i, status: 'new' })),
        checkpointStatus: 'advanced',
        checkpoint: batch.checkpoint ?? null,
        archiveCoverage: 'complete_range',
      };
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
}

function rawEntry(conversationId, sourceId, seq) {
  const raw = Buffer.from(JSON.stringify({ type: 'user/message', seq }), 'utf8');
  return {
    seq,
    raw,
    live: false,
    fingerprint: null,
    envelope: {
      v: 1,
      sourceId,
      conversationId,
      eventKey: `s${seq}`,
      nativeSeq: seq,
      kind: 'host_other',
      actor: 'host_synthetic',
      phase: 'internal',
      text: null,
      rawEncoding: 'canonical_json',
      rawBase64: raw.toString('base64'),
    },
  };
}

test('A20-01 乱序重传：旧批次以最新基线重试时不得把游标写回更小的 s{seq}', async () => {
  resetSeq(0);
  const batches = [];
  const { collector, state } = newCollector(ackClient(batches));
  const session = { id: 'c1' };
  for (let i = 0; i < 3; i += 1) collector.onSessionEvent(session, userMessage(`消息 ${i}`));
  await waitFor(() => batches.length >= 1, 5000, '等待首批提交');
  assert.equal(state.conversation('c1').coreCheckpoint, 's2', '首批应推进游标到最大 native seq');

  // 模拟旧批次（seq 更小）在更新基线后重试
  const rec = collector.sessions.get('c1');
  const old = rawEntry('c1', state.sourceId, 0);
  rec.queue.push(old);
  rec.pendingSeqs.add(old.seq);
  await collector.flush();
  const last = batches.at(-1);
  assert.equal(last.checkpointBase, 's2');
  assert.equal(last.checkpoint, 's2', '目标游标必须只前进不后退');
});

test('A20-02 已知游标为 opaque 形式时不得提交 target，交由 Core 保持现状', async () => {
  resetSeq(0);
  const batches = [];
  const { collector, state } = newCollector(ackClient(batches));
  const session = { id: 'c1' };
  state.setCoreCheckpoint('c1', 'opaque-token');
  collector.onSessionEvent(session, userMessage('一条消息'));
  await waitFor(() => batches.length >= 1, 5000, '等待提交');
  const last = batches.at(-1);
  assert.equal(last.checkpointBase, 'opaque-token');
  assert.equal('checkpoint' in last, false, '无法比较先后时不得提交目标游标');
});

test('U08 宿主快照与实时乱序到达均按 native seq 进入队列', () => {
  resetSeq(1);
  const backedOff = {
    connection: { nextRetryAtMs: Date.now() + 60_000, state: 'offline' },
    isBackedOff: () => true,
    postEvents: async () => {
      throw new Error('不应提交');
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const earlier = userMessage('宿主顺序第一');
  const later = userMessage('宿主顺序第二');
  const snapshot = new FakeSession({ id: 'c-snapshot', seed: [later, earlier] });
  const first = newCollector(backedOff);
  first.collector.onSessionCreated(snapshot);
  assert.deepEqual(
    first.collector.sessions.get('c-snapshot').queue.map((e) => e.seq),
    [earlier.seq, later.seq],
    '快照数组顺序不得冒充宿主顺序',
  );

  resetSeq(10);
  const liveEarlier = userMessage('实时顺序第一');
  const liveLater = userMessage('实时顺序第二');
  const second = newCollector(backedOff);
  const liveSession = { id: 'c-live' };
  second.collector.onSessionEvent(liveSession, liveLater);
  second.collector.onSessionEvent(liveSession, liveEarlier);
  assert.deepEqual(
    second.collector.sessions.get('c-live').queue.map((e) => e.seq),
    [liveEarlier.seq, liveLater.seq],
    '实时乱序到达也必须按 native seq 排序',
  );
});

test('A20-03 未知 fork 边界且父会话未采集：只归档，不自动提取，不伪造真人新输入', () => {
  resetSeq(0);
  const backedOff = {
    connection: { nextRetryAtMs: Date.now() + 60_000, state: 'offline' },
    isBackedOff: () => true,
    postEvents: async () => {
      throw new Error('不应提交');
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector, state, recorded } = newCollector(backedOff);
  const fork = new FakeSession({ id: 'c1', header: { parentSession: 'conv-parent' } });
  collector.onSessionCreated(fork);
  assert.equal(collector.sessions.get('c1').boundary.fork, true);
  assert.equal(collector.sessions.get('c1').boundary.inheritedBoundary, null, '未知继承边界');
  collector.onSessionEvent(fork, userMessage('无法证明来源的真人消息'));
  const entry = collector.sessions.get('c1').queue.at(-1);
  assert.equal(entry.envelope.phase, 'internal', '未知继承范围不得作为本会话真人新输入');
  assert.ok(recorded.some((r) => r.kind === 'inherited_unknown_fork'), '必须留痕');
  assert.equal(state.isSkipped('c1', entry.seq), false, '历史归档必须保留');

  // 父会话已被本适配器采集（有指纹证据）时，不受该保守规则影响
  const { collector: c2, state: s2 } = newCollector(backedOff);
  s2.conversation('conv-parent');
  const fork2 = new FakeSession({ id: 'c2', header: { parentSession: 'conv-parent' } });
  c2.onSessionCreated(fork2);
  c2.onSessionEvent(fork2, userMessage('父会话已采集时的真人消息'));
  const entry2 = c2.sessions.get('c2').queue.at(-1);
  assert.equal(entry2.envelope.phase, 'visible', '有指纹证据时保持原有判定');
});
