/**
 * A06：有界队列 + 长会话补采闭环。
 * 队列容量只限制在途数量，不限制历史总量；队列释放后必须自动补齐剩余事件。
 * 宿主为模拟对象（fake client + FakeSession），不代表真实 DSH Go 实测。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../lib/collector.js';
import { AdapterState } from '../lib/state.js';
import { AdapterLogger } from '../lib/log.js';
import { CoreError } from '../lib/core-client.js';
import { FakeSession, userMessage, resetSeq, waitFor } from './harness.mjs';

const CAPACITY = 2000;
const TOTAL = 4560;

function newCollector(client, state = null, dir = null) {
  const logger = new AdapterLogger({ level: 'silent' });
  const useDir = dir ?? mkdtempSync(join(tmpdir(), 'umcm-a06c-'));
  const useState = state ?? new AdapterState({ dir: useDir, logger });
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
    },
    client: strictClient,
    state: useState,
    logger,
    now: () => Date.now(),
  });
  return { collector, state: useState, dir: useDir };
}

/** 模拟 Core：按 eventKey 幂等去重，返回合法回执。 */
function coreClient() {
  const store = new Map();
  let nextId = 1;
  const client = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    store,
    submissions: 0,
    maxQueueSeen: 0,
    collectorRef: null,
    postEvents: async (batch) => {
      client.submissions += 1;
      const rec = client.collectorRef?.sessions.get('c1');
      if (rec !== undefined) client.maxQueueSeen = Math.max(client.maxQueueSeen, rec.queue.length);
      const committed = batch.events.map((e) => {
        const existing = store.get(e.eventKey);
        if (existing !== undefined) return { eventKey: e.eventKey, eventId: existing, status: 'duplicate' };
        const id = nextId;
        nextId += 1;
        store.set(e.eventKey, id);
        return { eventKey: e.eventKey, eventId: id, status: 'new' };
      });
      return {
        batchId: batch.batchId,
        dbId: 'db-A',
        restoreEpoch: 'epoch-A',
        committed,
        checkpoint: batch.checkpoint ?? null,
        checkpointStatus: 'advanced',
      };
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  return client;
}

test('A06-C01 4560 条长会话：队列释放后必须自动补齐，全部到达 Core 且无重复逻辑事件', async () => {
  resetSeq(0);
  const seed = Array.from({ length: TOTAL }, (_, i) => userMessage(`消息 ${i}`));
  const client = coreClient();
  const { collector, state } = newCollector(client);
  client.collectorRef = collector;
  const session = new FakeSession({ id: 'c1', seed });
  collector.onSessionCreated(session);

  await waitFor(() => client.store.size === TOTAL, 60_000, `全部 ${TOTAL} 条必须到达 Core`);
  assert.equal(client.store.size, TOTAL, '全部事件必须到达 Core');
  assert.equal(collector.stats.eventsEnqueued, TOTAL, '全部事件必须入队');
  // HF8-03 分片补采后延后计数随调度变化（队列边排空边补入），
  // 不变量是延后不丢弃、最终归零，而非旧同步全量扫描的精确延后数。
  assert.ok(collector.stats.eventsDeferred <= TOTAL, '延后数量必须如实统计');
  assert.ok(client.maxQueueSeen <= CAPACITY, `队列峰值 ${client.maxQueueSeen} 不得超过容量 ${CAPACITY}`);
  const rec = collector.sessions.get('c1');
  assert.equal(collector.status().sessions[0].deferred, 0, '延后区间必须归零');
  assert.equal(rec.queue.length, 0, '队列必须排空');
  assert.equal(state.isAcked('c1', TOTAL - 1), true, '最后一条必须确认');
  assert.equal(state.conversation('c1').coreCheckpoint, `s${TOTAL - 1}`, 'checkpoint 必须与存储一致');
});

test('A06-C02 补采期间断线与临时鉴权失败后仍能继续完成', async () => {
  resetSeq(0);
  const seed = Array.from({ length: 2600 }, (_, i) => userMessage(`消息 ${i}`));
  const client = coreClient();
  const base = client.postEvents.bind(client);
  let calls = 0;
  client.postEvents = async (batch) => {
    calls += 1;
    if (calls === 3) throw new CoreError('NETWORK', '断线', { status: 0, retryable: true });
    if (calls === 7) throw new CoreError('UNAUTHORIZED', '临时鉴权失败', { status: 401, retryable: false });
    return base(batch);
  };
  const { collector, state } = newCollector(client);
  client.collectorRef = collector;
  const session = new FakeSession({ id: 'c1', seed });
  collector.onSessionCreated(session);

  await waitFor(() => client.store.size === 2600, 60_000, '故障恢复后必须补齐');
  assert.equal(client.store.size, 2600, '断线/鉴权失败不得造成永久丢失');
  assert.equal(state.isSkipped('c1', 2599), false, '不得把未完成事件标记为不可处理');
  assert.equal(collector.status().sessions[0].deferred, 0, '延后区间必须归零');
});

test('A06-C03 重启后未完成的补采必须继续完成', async () => {
  resetSeq(0);
  const seed = Array.from({ length: 2600 }, (_, i) => userMessage(`消息 ${i}`));
  const client = coreClient();
  // 第一次运行：提交若干批后中止（模拟进程退出）
  const first = newCollector(client);
  client.collectorRef = first.collector;
  const session = new FakeSession({ id: 'c1', seed });
  // HF8-03 后吞吐提高：500 条后闸住提交，保证中止时确有未完成工作（不靠时序猜测）。
  const basePost = client.postEvents;
  let releaseGate;
  const gate = new Promise((r) => { releaseGate = r; });
  client.postEvents = async (batch) => {
    if (client.store.size >= 500) await gate;
    return basePost(batch);
  };
  first.collector.onSessionCreated(session);
  await waitFor(() => client.store.size >= 500, 30_000, '首批提交');
  first.collector.abort('simulated_restart');
  await first.state.flush({ timeoutMs: 2000 });
  releaseGate();
  client.postEvents = basePost;
  const before = client.store.size;
  assert.ok(before < 2600, '中止时必须仍有未完成工作');

  // 第二次运行：同一状态目录 + 同一 Core（已提交部分保持幂等）
  const logger = new AdapterLogger({ level: 'silent' });
  const state2 = new AdapterState({ dir: first.dir, logger });
  const collector2 = new Collector({
    config: {
      batchIntervalMs: 5,
      maxBatchEvents: 50,
      backoffMinMs: 5,
      backoffMaxMs: 20,
      host: 'go',
      profile: 'p',
      collectAssistantChunks: false,
      collectRequestHeader: false,
    },
    client,
    state: state2,
    logger,
    now: () => Date.now(),
  });
  client.collectorRef = collector2;
  const session2 = new FakeSession({ id: 'c1', seed });
  collector2.onSessionCreated(session2);

  await waitFor(() => client.store.size === 2600, 60_000, '重启后必须补齐');
  assert.equal(client.store.size, 2600, '重启后未完成的补采必须继续完成');
  assert.equal(state2.isAcked('c1', 2599), true);
});
