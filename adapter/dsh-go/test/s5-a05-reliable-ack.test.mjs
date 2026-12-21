/**
 * A05：可靠 ACK —— 无效回执 / 网络错误 / 响应不明确时不得永久跳过。
 * 必须能区分：待提交、已提交未确认、等待重试、已确认、不可处理。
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
import { FakeSession, userMessage, resetSeq, waitFor } from './harness.mjs';

function newCollector(client) {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-a05r-'));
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
  return { collector, state, dir };
}

function okReceipt(batch, eventIdStart = 1) {
  return {
    batchId: batch.batchId,
    dbId: 'db-A',
    committed: batch.events.map((e, i) => ({ eventKey: e.eventKey, eventId: eventIdStart + i, status: 'new' })),
    checkpoint: null,
    checkpointStatus: 'unchanged',
  };
}

test('A05-C01 连续 4 次无效回执不得永久跳过：恢复后必须最终确认', async () => {
  resetSeq(0);
  let calls = 0;
  const client = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    postEvents: async (batch) => {
      calls += 1;
      // 前 4 次返回缺项回执（响应不明确），之后恢复正常
      if (calls <= 4) return { batchId: batch.batchId, committed: [] };
      return okReceipt(batch);
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector, state } = newCollector(client);
  const session = new FakeSession({ id: 'c1', seed: [] });
  const ev = userMessage('无效回执不得永久丢失');
  session.append(ev);
  collector.onSessionEvent(session, ev);

  await waitFor(() => state.isAcked('c1', ev.seq), 8000, '事件最终确认');
  assert.equal(state.isSkipped('c1', ev.seq), false, '无效回执不得把事件标记为不可处理');
  assert.equal(state.isAcked('c1', ev.seq), true, '恢复后必须最终确认');
  assert.ok(calls >= 5, '必须经过重试才最终确认');
});

test('A05-C02 等待重试期间状态可区分：未确认、未不可处理，且如实报告', async () => {
  resetSeq(0);
  let calls = 0;
  let mode = 'invalid';
  const client = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    postEvents: async (batch) => {
      calls += 1;
      if (mode === 'invalid') return { batchId: batch.batchId, committed: [] };
      return okReceipt(batch);
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector, state } = newCollector(client);
  const session = new FakeSession({ id: 'c1', seed: [] });
  const ev = userMessage('状态必须可区分');
  session.append(ev);
  collector.onSessionEvent(session, ev);

  await waitFor(() => calls >= 2, 8000, '至少两次提交');
  const st = collector.status().sessions.find((s) => s.conversationId === 'c1');
  assert.ok(st !== undefined, '必须如实报告会话状态');
  assert.equal(state.isAcked('c1', ev.seq), false, '等待重试期间不得视为已确认');
  assert.equal(state.isSkipped('c1', ev.seq), false, '等待重试期间不得视为不可处理');
  assert.ok(st.retryWait >= 1, '必须如实报告「等待重试」数量');
  assert.ok(st.maxAttempts >= 1, '必须如实报告重试次数');
  assert.equal(state.retryInfo('c1', ev.seq)?.attempts >= 1, true, '重试记录必须持久化');

  // 恢复后必须最终确认
  mode = 'valid';
  await waitFor(() => state.isAcked('c1', ev.seq), 8000, '恢复后最终确认');
  assert.equal(state.retryInfo('c1', ev.seq), null, '确认后必须清除重试记录');
});

test('A05-C03 网络错误与响应不明确不得永久跳过', async () => {
  resetSeq(0);
  let calls = 0;
  const client = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    postEvents: async (batch) => {
      calls += 1;
      if (calls === 1) throw new CoreError('NETWORK', '连接中断', { status: 0, retryable: true });
      if (calls === 2) throw new CoreError('UNAUTHORIZED', '临时鉴权失败', { status: 401, retryable: false });
      if (calls === 3) return null; // 响应不明确
      return okReceipt(batch);
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector, state } = newCollector(client);
  const session = new FakeSession({ id: 'c1', seed: [] });
  const ev = userMessage('网络错误不得永久丢失');
  session.append(ev);
  collector.onSessionEvent(session, ev);

  await waitFor(() => state.isAcked('c1', ev.seq), 8000, '网络恢复后最终确认');
  assert.equal(state.isSkipped('c1', ev.seq), false, '网络/鉴权/不明确响应不得标记为不可处理');
});

test('A05-C04 提交成功但回执丢失：重试幂等，最终确认且逻辑事件不重复', async () => {
  resetSeq(0);
  let calls = 0;
  const seen = new Set();
  const client = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    postEvents: async (batch) => {
      calls += 1;
      for (const e of batch.events) seen.add(e.eventKey);
      if (calls === 1) throw new CoreError('NETWORK', '回执丢失', { status: 0, retryable: true });
      // Core 已提交过：返回 duplicate（幂等去重）
      return {
        batchId: batch.batchId,
        dbId: 'db-A',
        committed: batch.events.map((e, i) => ({ eventKey: e.eventKey, eventId: 100 + i, status: 'duplicate' })),
        checkpoint: null,
        checkpointStatus: 'unchanged',
      };
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector, state } = newCollector(client);
  const session = new FakeSession({ id: 'c1', seed: [] });
  const ev = userMessage('回执丢失后必须幂等重试');
  session.append(ev);
  collector.onSessionEvent(session, ev);

  await waitFor(() => state.isAcked('c1', ev.seq), 8000, '幂等重试后确认');
  assert.equal(seen.size, 1, '逻辑事件不得重复');
  assert.equal(state.isSkipped('c1', ev.seq), false);
});

test('A05-C05 明确业务拒绝才标记不可处理（单条隔离，不连带同批）', async () => {
  resetSeq(0);
  let calls = 0;
  const client = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    postEvents: async (batch) => {
      calls += 1;
      if (batch.events.length > 1) {
        throw new CoreError('INVALID_INPUT', '整批校验失败', { status: 400, retryable: false });
      }
      if (batch.events[0].eventKey === 's0') {
        throw new CoreError('INVALID_INPUT', '单条非法', { status: 400, retryable: false });
      }
      return okReceipt(batch, 500);
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector, state } = newCollector(client);
  const session = new FakeSession({ id: 'c1', seed: [] });
  const bad = userMessage('非法事件');
  const good = userMessage('合法事件');
  session.append(bad);
  session.append(good);
  collector.onSessionEvent(session, bad);
  collector.onSessionEvent(session, good);

  await waitFor(() => state.isAcked('c1', good.seq), 8000, '合法相邻事件必须确认');
  assert.equal(state.isSkipped('c1', bad.seq), true, '明确业务拒绝才标记不可处理');
  assert.equal(state.isAcked('c1', good.seq), true, '不得连带丢弃同批合法事件');
});

test('A05-C06 重启后未确认工作必须恢复并最终确认', async () => {
  resetSeq(0);
  let calls = 0;
  const client = {
    connection: { nextRetryAtMs: 0, state: 'connected' },
    isBackedOff: () => false,
    postEvents: async (batch) => {
      calls += 1;
      if (calls === 1) throw new CoreError('NETWORK', '提交后进程退出', { status: 0, retryable: true });
      return okReceipt(batch);
    },
    getCheckpoint: async () => null,
    registerSource: async () => ({ sourceId: 's', created: true, capabilities: {} }),
  };
  const { collector, state, dir } = newCollector(client);
  const session = new FakeSession({ id: 'c1', seed: [] });
  const ev = userMessage('重启后必须恢复');
  session.append(ev);
  collector.onSessionEvent(session, ev);
  await waitFor(() => calls >= 1, 5000, '首次提交');
  collector.abort('simulated_restart');
  state.save();

  // 重启：同一状态目录重新加载，会话快照重新补采
  const logger = new AdapterLogger({ level: 'silent' });
  const state2 = new AdapterState({ dir, logger });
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
  const session2 = new FakeSession({ id: 'c1', seed: [ev] });
  collector2.onSessionCreated(session2);

  await waitFor(() => state2.isAcked('c1', ev.seq), 8000, '重启后最终确认');
  assert.equal(state2.isSkipped('c1', ev.seq), false, '重启不得把未确认事件当作不可处理');
});
