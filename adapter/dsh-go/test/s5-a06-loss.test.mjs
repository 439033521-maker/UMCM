/**
 * A06：大会话补采容量上限与临时鉴权错误不得造成永久丢失。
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
import { CoreError } from '../lib/core-client.js';
import { userMessage, resetSeq, waitFor } from './harness.mjs';

function newCollector(client) {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-a06-'));
  const logger = new AdapterLogger({ level: 'silent' });
  const state = new AdapterState({ dir, logger });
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
    state,
    logger,
    now: () => Date.now(),
  });
  return { collector, state };
}

test('A06-01 容量上限不得永久丢弃：超限事件延后采集，不标记跳过', () => {
  resetSeq(0);
  // 客户端始终退避：队列不会排空，超限路径必然触发。
  const client = {
    connection: { nextRetryAtMs: Date.now() + 60_000, state: 'offline' },
    isBackedOff: () => true,
    postEvents: async () => {
      throw new Error('不应提交');
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector, state } = newCollector(client);
  const session = { id: 'c1' };
  let lastSeq = 0;
  for (let i = 0; i < 2100; i += 1) {
    const ev = userMessage(`消息 ${i}`);
    lastSeq = ev.seq;
    collector.onSessionEvent(session, ev);
  }
  assert.ok(collector.stats.eventsDeferred > 0, '超限事件必须计入延后统计');
  // 超限事件既未 ACK 也未跳过：后续补采会重新读到，不会永久丢失。
  assert.equal(state.isSkipped('c1', lastSeq), false, '超限事件不得被标记为永久跳过');
  assert.equal(state.isAcked('c1', lastSeq), false, '超限事件不得被当作已提交');
});

test('A06-02 临时鉴权错误（401）不得永久丢弃：条目保留队列并按退避重试', async () => {
  resetSeq(0);
  let attempts = 0;
  const client = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    postEvents: async () => {
      attempts += 1;
      throw new CoreError('UNAUTHORIZED', '未授权', { status: 401, retryable: false });
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector, state } = newCollector(client);
  const session = { id: 'c1' };
  const ev = userMessage('鉴权失败也不得丢失');
  collector.onSessionEvent(session, ev);

  await waitFor(() => attempts > 0, 5000, '等待首次提交尝试');
  assert.equal(state.isSkipped('c1', ev.seq), false, '401 不得把事件标记为永久跳过');
  assert.equal(state.isAcked('c1', ev.seq), false, '401 不得把事件当作已提交');
  const rec = collector.sessions.get('c1');
  assert.equal(rec.queue.length, 1, '条目必须保留在队列中等待重试');
  assert.ok(collector.stats.batchesFailed >= 1, '失败必须如实计数');
});
