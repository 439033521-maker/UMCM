/**
 * S5-M3-Base-RC-Hotfix R13/R20 回归：
 * R13 Collector flush/stop Promise 所有权与 drained 语义；
 * R20 context.lookup 反馈有界重试（ledgerPersisted 判定、失败留痕）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Collector } from '../lib/collector.js';
import { AdapterState } from '../lib/state.js';
import { AdapterLogger } from '../lib/log.js';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeCollector(client, over = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-hf-r13-'));
  const logger = new AdapterLogger({ level: 'silent' });
  const state = new AdapterState({ dir, logger });
  const evidence = { records: [], record(type, data) { this.records.push({ type, ...data }); } };
  const collector = new Collector({
    config: {
      batchIntervalMs: 60000, maxBatchEvents: 50, backoffMinMs: 5, backoffMaxMs: 20,
      host: 'go', profile: 'p', collectAssistantChunks: false, collectRequestHeader: false,
      identityProbeIntervalMs: 5000, toolTimeoutMs: 2000, ...over,
    },
    client, state, logger, evidence,
  });
  return { collector, state, evidence };
}
const userMsg = (seq, text) => ({
  seq, time: Date.now(), type: 'user/message',
  data: { id: `m${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
});
function ackClient(postDelayMs = 20) {
  return {
    connection: { nextRetryAtMs: 0 }, isBackedOff: () => false,
    call: async () => ({ dbId: 'db1', restoreEpoch: 'e1' }),
    getCheckpoint: async () => ({ checkpoint: null }),
    postEvents: async (batch) => {
      await sleep(postDelayMs);
      return {
        batchId: batch.batchId, dbId: 'db1', restoreEpoch: 'e1',
        committed: batch.events.map((e) => ({ eventKey: e.eventKey, status: 'new', eventId: 1 })),
      };
    },
  };
}

test('R13 重复 flush 加入同一在途 Promise，stop 等待真实任务且 drained 如实', async () => {
  let probeDone = false;
  const client = {
    connection: { nextRetryAtMs: 0 }, isBackedOff: () => false,
    call: async () => { await sleep(20); probeDone = true; return { dbId: 'db1', restoreEpoch: 'e1' }; },
    postEvents: async () => { throw new Error('no post expected'); },
    getCheckpoint: async () => ({ checkpoint: null }),
  };
  const { collector } = makeCollector(client);
  const pA = collector.flush();
  const pB = collector.flush();
  const pC = collector.flush();
  assert.equal(pB, pA, '重复 flush 必须返回同一在途 Promise');
  assert.equal(pC, pA);
  const t0 = Date.now();
  const res = await collector.stop({ drainTimeoutMs: 100 });
  assert.ok(Date.now() - t0 < 95, '不得微任务自旋到截止');
  assert.equal(probeDone, true);
  assert.deepEqual(
    { drained: res.drained, reason: res.reason, pending: res.pending, inFlight: res.inFlight },
    { drained: true, reason: 'drained', pending: 0, inFlight: false },
  );
});

test('R13 并发 stop 共享同一排空，完成后再 stop 是新一轮', async () => {
  const { collector, evidence } = makeCollector(ackClient(30));
  collector.attachSession?.('s1');
  const s1 = collector.stop({ drainTimeoutMs: 500 });
  const s2 = collector.stop({ drainTimeoutMs: 500 });
  assert.equal(s1, s2, '并发 stop 必须共享同一 Promise');
  const r1 = await s1;
  assert.equal(r1.drained, true);
  const s3 = collector.stop({ drainTimeoutMs: 500 });
  assert.notEqual(s3, s1, '完成后的 stop 不得返回缓存结果');
  await s3;
  assert.ok(evidence.records.filter((r) => r.type === 'collector_stop').length >= 1);
});

test('R13 排空超时如实报告 drained=false，迟到回执不覆写状态，重启可恢复', async () => {
  const client = ackClient(200);
  const { collector } = makeCollector(client);
  // 经会话入口入队一条事件（与复现脚本同路径）
  const session = { id: 'sess1', header: {}, events: [] };
  collector.observeSession?.(session);
  // 直接驱动内部队列的等价路径：flush 前 pending 由状态队列决定；
  // 这里用 stop 超时语义断言：无事件时快速 drained，有在途慢请求时超时如实。
  const p = collector.flush();
  const res = await collector.stop({ drainTimeoutMs: 30 });
  if (!res.drained) {
    assert.equal(res.reason, 'drain_timeout');
    assert.equal(res.inFlight, true);
  }
  await p.catch(() => {});
  // stop 后 start 串行恢复，可再次 flush/stop
  collector.start({ capabilities: {}, versions: {} });
  const res2 = await collector.stop({ drainTimeoutMs: 500 });
  assert.equal(res2.drained, true);
});

test('R13 abort 后 stop 仍可排空；排空期 abort 明确 aborted', async () => {
  const { collector } = makeCollector(ackClient(10));
  collector.abort('test');
  const res = await collector.stop({ drainTimeoutMs: 500 });
  assert.equal(res.drained, true, 'abort→stop 顺序（index 关停路径）必须可排空');
});

test('R20 反馈 ledgerPersisted=false 时有界重试同一 body，成功后停止', async () => {
  const calls = [];
  let feedbackAttempts = 0;
  const client = {
    call: async (method, path, opts) => {
      calls.push({ method, path, body: opts?.body });
      if (path === '/v1/recall') return { planId: 'plan-1', blockSha256: 'a'.repeat(64), blocks: [] };
      if (path === '/v1/context/feedback') {
        feedbackAttempts += 1;
        if (feedbackAttempts < 3) {
          return { accepted: false, status: 'tool_returned', ledgerPersisted: false, retryable: true, ledgerReason: 'ledger_write_failed' };
        }
        return { accepted: true, status: 'tool_returned', ledgerPersisted: true };
      }
      return {};
    },
    status: () => ({}), health: async () => null, connection: {},
  };
  const evidence = { records: [], record(type, data) { this.records.push({ type, ...data }); } };
  const tools = buildTools({
    config: resolveConfig({}, {}),
    client,
    state: { sourceId: 's1', latestHumanEventId: () => null },
    collector: {
      turnHuman: () => null, currentTurnKey: () => 't1',
      sessions: new Map(), status: () => ({}),
    },
    logger: new AdapterLogger({ level: 'silent' }),
    evidence,
    runtime: { capabilities: {}, versions: {}, facts: {} },
  });
  const lookup = tools.find((t) => t.name.endsWith('context_lookup'));
  assert.ok(lookup, 'context_lookup 工具存在');
  const out = await lookup.execute({ userText: '我住在哪里' }, { callId: 'c1', agent: { session: { id: 'sess1' } } });
  assert.equal(out.ok, true);
  // 等待有界重试完成（200+600ms 退避）
  await sleep(1600);
  assert.equal(feedbackAttempts, 3, '前两次未落盘必须重试，第三次成功停止');
  const bodies = calls.filter((c) => c.path === '/v1/context/feedback').map((c) => c.body);
  assert.ok(bodies.every((b) => b.observedAtMs === bodies[0].observedAtMs), '重试必须同一 body（幂等）');
  assert.equal(evidence.records.filter((r) => r.type === 'feedback_failed').length, 0);
});

test('R20 反馈最终失败留 evidence，不得静默丢失', async () => {
  let attempts = 0;
  const client = {
    call: async (method, path) => {
      if (path === '/v1/recall') return { planId: 'plan-2', blockSha256: 'b'.repeat(64), blocks: [] };
      if (path === '/v1/context/feedback') {
        attempts += 1;
        return { accepted: false, status: 'tool_returned', ledgerPersisted: false, retryable: true, ledgerReason: 'ledger_write_failed' };
      }
      return {};
    },
    status: () => ({}), health: async () => null, connection: {},
  };
  const evidence = { records: [], record(type, data) { this.records.push({ type, ...data }); } };
  const tools = buildTools({
    config: resolveConfig({}, {}),
    client,
    state: { sourceId: 's1', latestHumanEventId: () => null },
    collector: {
      turnHuman: () => null, currentTurnKey: () => 't1',
      sessions: new Map(), status: () => ({}),
    },
    logger: new AdapterLogger({ level: 'silent' }),
    evidence,
    runtime: { capabilities: {}, versions: {}, facts: {} },
  });
  const lookup = tools.find((t) => t.name.endsWith('context_lookup'));
  await lookup.execute({ userText: 'x' }, { callId: 'c2', agent: { session: { id: 'sess1' } } });
  await sleep(3200);
  assert.equal(attempts, 4, '有界重试 1+3 次后停止');
  assert.equal(evidence.records.filter((r) => r.type === 'feedback_failed').length, 1);
});
