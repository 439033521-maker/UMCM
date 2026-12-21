/**
 * HF8-03：历史补采/实时轮次分离与有界同步（合成夹具，非手机实测）。
 * 覆盖：live tracker 独立、补采分片、全局/每会话字节预算、超大单条、
 * 当轮证据优先、延后退避不热循环、offline/401/413 隔离、epoch、dispose、
 * 重启、stop 超时、state 异步串行原子写与旧文件兼容。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Collector } from '../lib/collector.js';
import { AdapterState } from '../lib/state.js';
import { AdapterLogger } from '../lib/log.js';
import { CoreError } from '../lib/core-client.js';
import { FakeSession, waitFor } from './harness.mjs';

const silent = () => new AdapterLogger({ level: 'silent' });

function ev(seq, type, data = {}) {
  return { seq, time: 1_700_000_000_000 + seq * 1000, type, data };
}
function user(seq, text, id = `m${seq}`) {
  return ev(seq, 'user/message', { id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
}
function asst(seq, text) {
  return ev(seq, 'assistant/message', { message: { id: `a${seq}`, role: 'assistant', content: [{ type: 'text', text }] } });
}
function turnStart(seq, turn) { return ev(seq, 'turn/start', { turn }); }
function turnEnd(seq, turn) { return ev(seq, 'turn/end', { turn, reason: { kind: 'completed' } }); }

/** 模拟 Core：eventKey 幂等、身份回执、记录批次。 */
function coreClient(over = {}) {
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
      client.batches.push({ import: true, conversationId: envelope.conversationId, events: [envelope] });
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
    ...over,
  };
  return client;
}

function newCollector(client, over = {}, stateOver = {}) {
  const dir = stateOver.dir ?? mkdtempSync(join(tmpdir(), 'umcm-hf803-'));
  const logger = silent();
  const state = stateOver.state ?? new AdapterState({ dir, logger, ...(stateOver.opts ?? {}) });
  if (!stateOver.noIdentity) state.reconcileIdentity({ dbId: 'db-A', restoreEpoch: 'epoch-A' });
  const collector = new Collector({
    config: {
      batchIntervalMs: 5, maxBatchEvents: 50, backoffMinMs: 5, backoffMaxMs: 40,
      host: 'go', profile: 'p', collectAssistantChunks: false, collectRequestHeader: false,
      identityProbeIntervalMs: 60_000,
      ...over,
    },
    client, state, logger,
  });
  return { collector, state, dir };
}

function queueBytes(rec) {
  return rec.queue.reduce((n, e) => n + (e.raw?.length ?? 0) + (e.envelope?.rawBase64?.length ?? 0) + (e.envelope?.text?.length ?? 0) * 2, 0);
}

test('HF8-03-01 补采/恢复不覆盖 live turn、不复活旧授权；历史 turnKey 按自身 seq', async () => {
  const client = coreClient();
  const { collector } = newCollector(client);
  const session = new FakeSession({ id: 'c1', seed: [] });
  collector.onSessionEvent(session, turnStart(100, 5));
  collector.onSessionEvent(session, user(101, '请记住我住在杭州'));
  assert.equal(collector.turnHuman('c1')?.seq, 101);
  assert.equal(collector.currentTurnKey('c1'), 't5');

  // 迟到的历史快照（旧轮次真人话语）只能归档，不得改写当前轮/授权
  const seed = [turnStart(0, 1), user(1, '请记住我住在上海'), asst(2, '好的'), turnEnd(3, 1)];
  const snapshot = new FakeSession({ id: 'c1', seed });
  collector.onSessionCreated(snapshot);
  assert.equal(collector.turnHuman('c1')?.seq, 101, '补采不得覆盖当轮真人');
  assert.equal(collector.turnHuman('c1')?.text, '请记住我住在杭州');
  assert.equal(collector.currentTurnKey('c1'), 't5', '补采不得覆盖 live turn');
  await waitFor(() => client.store.size >= 6, 5000, '历史与当轮均归档');
  const histBatch = client.batches.flatMap((b) => b.events).find((e) => e.eventKey === 's1');
  assert.equal(histBatch.turnKey, 't1', '历史事件按自身轮次归档，不借 live turnKey');
  const liveBatch = client.batches.flatMap((b) => b.events).find((e) => e.eventKey === 's101');
  assert.equal(liveBatch.turnKey, 't5');
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-02 turn 切换/迟到 turn-end/dispose 立即清空授权，旧轮次不复活', async () => {
  const client = coreClient();
  const { collector } = newCollector(client);
  const session = new FakeSession({ id: 'c1', seed: [] });
  collector.onSessionEvent(session, turnStart(10, 2));
  collector.onSessionEvent(session, user(11, '请记住第二轮'));
  // 迟到的旧轮次 turn/end（seq 更大但 turn 更旧）不得清掉当前授权
  collector.onSessionEvent(session, turnEnd(12, 1));
  assert.equal(collector.turnHuman('c1')?.seq, 11, '旧 turn/end 不得清当前轮');
  // 切换 turn 立即清空
  collector.onSessionEvent(session, turnStart(13, 3));
  assert.equal(collector.turnHuman('c1'), null, '切换 turn 清空旧授权');
  collector.onSessionEvent(session, user(14, '请记住第三轮'));
  assert.equal(collector.turnHuman('c1')?.seq, 14);
  collector.onSessionEvent(session, turnEnd(15, 3));
  assert.equal(collector.turnHuman('c1'), null, 'turn/end 清空授权');
  // 旧真人事件迟到重放不得复活
  collector.onSessionEvent(session, user(14, '请记住第三轮'));
  assert.equal(collector.turnHuman('c1'), null, '迟到旧事件不复活授权');
  collector.onSessionEvent(session, turnStart(16, 4));
  collector.onSessionEvent(session, user(17, '请记住第四轮'));
  assert.equal(collector.turnHuman('c1')?.seq, 17);
  collector.onSessionDisposed(session);
  assert.equal(collector.turnHuman('c1'), null, 'dispose 清空授权');
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-03 两会话切换：补采与 dispose 只影响各自会话', async () => {
  const client = coreClient();
  const { collector } = newCollector(client);
  const a = new FakeSession({ id: 'ca', seed: [] });
  const b = new FakeSession({ id: 'cb', seed: [] });
  collector.onSessionEvent(a, turnStart(0, 1));
  collector.onSessionEvent(a, user(1, '请记住 A'));
  collector.onSessionEvent(b, turnStart(0, 1));
  collector.onSessionEvent(b, user(1, '请记住 B'));
  collector.onSessionCreated(new FakeSession({ id: 'ca', seed: [turnStart(0, 1), user(1, '请记住 A')] }));
  assert.equal(collector.turnHuman('ca')?.text, '请记住 A');
  assert.equal(collector.turnHuman('cb')?.text, '请记住 B');
  collector.onSessionDisposed(b);
  assert.equal(collector.turnHuman('cb'), null);
  assert.equal(collector.turnHuman('ca')?.text, '请记住 A', '另一会话 dispose 不影响本会话');
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-04 补采分片：onSessionCreated 同步有界、快照只读一次、延后最终完整', async () => {
  const client = coreClient();
  const { collector, state } = newCollector(client, { collectorIntakeSliceEvents: 100 });
  const seed = Array.from({ length: 3000 }, (_, i) => asst(i, `历史 ${i} ${'x'.repeat(200)}`));
  let reads = 0;
  const session = {
    id: 'c1', header: {}, firstLiveSeq: 0,
    snapshotEvents: () => { reads += 1; return seed.map((e) => ({ ...e })); },
    get events() { return seed; },
  };
  collector.onSessionCreated(session);
  const rec = collector.sessions.get('c1');
  assert.ok(rec.queue.length <= 100, `同步首片必须有界，实际入队 ${rec.queue.length}`);
  assert.ok(collector.pendingCount() > 0, '剩余补采必须如实计入 pending');
  await waitFor(() => client.store.size === 3000, 30_000, '延后补采最终完整');
  assert.equal(reads, 1, '分片补采不得反复重读快照');
  assert.equal(state.isAcked('c1', 2999), true);
  assert.equal(collector.pendingCount(), 0);
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-05 全局+每会话字节预算生效，多会话不突破总预算，恢复后完整', async () => {
  const client = coreClient();
  client.backedOff = true;
  client.connection.nextRetryAtMs = Date.now() + 60_000;
  const { collector } = newCollector(client, {
    collectorQueueGlobalBytes: 256 * 1024,
    collectorQueuePerSessionBytes: 128 * 1024,
    collectorIntakeSliceEvents: 500,
  });
  const mk = (id) => new FakeSession({
    id,
    seed: Array.from({ length: 400 }, (_, i) => asst(i, 'y'.repeat(4096))),
  });
  for (const id of ['c1', 'c2', 'c3']) collector.onSessionCreated(mk(id));
  // 等分片把队列填到预算附近并稳定
  await waitFor(() => {
    let total = 0;
    for (const rec of collector.sessions.values()) total += queueBytes(rec);
    return total > 200 * 1024 ? total : null;
  }, 10_000, '队列填至预算附近');
  await new Promise((r) => setTimeout(r, 150));
  let total = 0;
  for (const rec of collector.sessions.values()) {
    total += queueBytes(rec);
    assert.ok(queueBytes(rec) <= 128 * 1024 + 16 * 1024, `每会话字节预算突破: ${queueBytes(rec)}`);
  }
  assert.ok(total <= 256 * 1024 + 16 * 1024, `全局字节预算突破: ${total}`);
  assert.ok(collector.pendingCount() > 1000, '超预算部分延后而非丢弃');
  client.backedOff = false;
  client.connection.nextRetryAtMs = 0;
  await collector.flush();
  await waitFor(() => client.store.size === 1200, 30_000, '恢复后全部补齐');
  assert.equal(collector.pendingCount(), 0);
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-06 满队列真人：tracker 立即更新、当轮证据优先 ACK、checkpoint 不虚假推进', async () => {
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
  // 启动期/满队列下新 live turn：授权状态不得被队列延迟
  collector.onSessionEvent(session, turnStart(200, 9));
  collector.onSessionEvent(session, user(201, '请记住当轮证据'));
  assert.equal(collector.turnHuman('c1')?.seq, 201, '满队列时 live tracker 仍立即更新');
  // offline 时有界等待：不得等全部积压、不得假报 ACK
  const t0 = Date.now();
  const offline = await collector.ensureTurnEvidenceAcked('c1', 's201', { timeoutMs: 300 });
  assert.equal(offline.acked, false);
  assert.ok(Date.now() - t0 < 2000, '取证等待必须有界');
  // 恢复后当轮证据优先于历史积压 ACK
  client.backedOff = false;
  client.connection.nextRetryAtMs = 0;
  const res = await collector.ensureTurnEvidenceAcked('c1', 's201', { timeoutMs: 5000 });
  assert.equal(res.acked, true, '当轮证据必须取得 ACK');
  assert.equal(typeof res.eventId, 'number');
  assert.ok(client.store.size < 202, `不应等全部历史排空才 ACK 当轮证据（已 ACK ${client.store.size}）`);
  const prioBatch = client.batches.find((b) => b.events.some((e) => e.eventKey === 's201'));
  assert.ok(prioBatch, '当轮证据批次存在');
  const cpSeq = typeof prioBatch.checkpoint === 'string' ? Number(prioBatch.checkpoint.slice(1)) : -1;
  assert.ok(cpSeq < 201, `checkpoint 不得越过未 ACK 缺口虚假推进: ${prioBatch.checkpoint}`);
  assert.equal(state.latestHumanEventId('c1')?.eventKey, 's201');
  await waitFor(() => client.store.size === 202, 30_000, '历史最终完整');
  assert.equal(state.conversation('c1').ackedUpTo, 201, 'ACK 水位最终连续');
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-07 超大单条单独导入不拒绝、不连带跳过邻事件；空/tool 事件正常', async () => {
  const client = coreClient();
  const { collector, state } = newCollector(client, {
    collectorQueueGlobalBytes: 128 * 1024,
    collectorQueuePerSessionBytes: 128 * 1024,
  });
  const seed = [
    asst(0, ''),
    ev(1, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'memory_search', arguments: '' }),
    ev(2, 'tool/result', { message: { role: 'tool', source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'tool-result', content: [] }] } }),
    user(3, '邻事件一'),
    asst(4, 'q'.repeat(4_400_000)), // >4MiB 走 import
    user(5, '邻事件二'),
    asst(6, 'w'.repeat(900_000)), // 超队列预算但 <4MiB
    user(7, '邻事件三'),
  ];
  collector.onSessionCreated(new FakeSession({ id: 'c1', seed }));
  await waitFor(() => client.store.size === 8, 30_000, '超大单条与邻事件全部到达');
  assert.equal(state.isSkipped('c1', 4), false);
  assert.equal(state.isSkipped('c1', 6), false);
  assert.equal(collector.pendingCount(), 0);
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-08 延后事件宿主不可读：有限退避不热循环、partial 诚实', async () => {
  const client = coreClient();
  client.backedOff = true;
  client.connection.nextRetryAtMs = Date.now() + 60_000;
  const { collector } = newCollector(client, {
    collectorQueueGlobalBytes: 32 * 1024,
    collectorQueuePerSessionBytes: 32 * 1024,
    collectorIntakeSliceEvents: 500,
  });
  const seed = Array.from({ length: 100 }, (_, i) => asst(i, 'v'.repeat(2048)));
  let reads = 0;
  let hostEvents = seed;
  const session = {
    id: 'c1', header: {}, firstLiveSeq: 0,
    snapshotEvents: () => { reads += 1; return hostEvents.map((e) => ({ ...e })); },
    get events() { return hostEvents; },
  };
  collector.onSessionCreated(session);
  await waitFor(() => collector.sessions.get('c1').queue.length > 2, 5000, '队列填满');
  await new Promise((r) => setTimeout(r, 100));
  // live 溢出事件（不在已读快照内）延后；随后宿主丢失该事件
  collector.onSessionEvent(session, asst(500, 'u'.repeat(4096)));
  hostEvents = [];
  client.backedOff = false;
  client.connection.nextRetryAtMs = 0;
  await collector.flush();
  await waitFor(() => client.store.size >= 100, 30_000, '快照内历史完成');
  const readsBefore = reads;
  await new Promise((r) => setTimeout(r, 400));
  const extraReads = reads - readsBefore;
  assert.ok(extraReads <= 4, `不可读延后不得 0ms 热循环重读快照（400ms 内 ${extraReads} 次）`);
  const st = collector.status().sessions.find((s) => s.conversationId === 'c1');
  assert.ok(st.deferred >= 1, '不可恢复延后必须如实报告');
  assert.notEqual(st.coverage.coverage, 'complete_range', '缺口存在时不得报完整');
  await collector.stop({ drainTimeoutMs: 300 });
});

test('HF8-03-09 offline/401/413 分类隔离：拆批重试、不丢邻事件', async () => {
  const client = coreClient();
  const base = client.postEvents;
  let calls = 0;
  client.postEvents = async (batch) => {
    calls += 1;
    if (calls === 1) throw new CoreError('NETWORK', 'offline', { status: 0, retryable: true });
    if (calls === 2) throw new CoreError('UNAUTHORIZED', '401', { status: 401, retryable: false });
    if (batch.events.length > 1 && calls <= 6) {
      throw new CoreError('PAYLOAD_TOO_LARGE', '413', { status: 413, retryable: false });
    }
    return base(batch);
  };
  const { collector, state } = newCollector(client);
  const seed = Array.from({ length: 30 }, (_, i) => user(i, `消息 ${i}`));
  collector.onSessionCreated(new FakeSession({ id: 'c1', seed }));
  await waitFor(() => client.store.size === 30, 30_000, '故障隔离后全部到达');
  for (let i = 0; i < 30; i += 1) assert.equal(state.isSkipped('c1', i), false, `邻事件 ${i} 不得被连带跳过`);
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-10 epoch 变化：旧映射作废、当轮证据重新确认前不误用', async () => {
  const client = coreClient();
  const { collector, state } = newCollector(client);
  const session = new FakeSession({ id: 'c1', seed: [] });
  collector.onSessionEvent(session, turnStart(0, 1));
  const msg = user(1, '请记住代次');
  session.append(msg);
  collector.onSessionEvent(session, msg);
  const first = await collector.ensureTurnEvidenceAcked('c1', 's1', { timeoutMs: 5000 });
  assert.equal(first.acked, true);
  // Core 恢复到新代次且暂时 offline：旧 eventId 不得继续当作当前证据
  client.epoch = 'epoch-B';
  client.backedOff = true;
  client.connection.nextRetryAtMs = Date.now() + 60_000;
  const changed = await collector.recheckIdentity();
  assert.equal(changed, true);
  assert.equal(state.latestHumanEventId('c1'), null, '旧代次映射必须作废');
  const during = await collector.ensureTurnEvidenceAcked('c1', 's1', { timeoutMs: 300 });
  assert.equal(during.acked, false, '新代次未重新确认前不得报 ACK');
  client.backedOff = false;
  client.connection.nextRetryAtMs = 0;
  const again = await collector.ensureTurnEvidenceAcked('c1', 's1', { timeoutMs: 5000 });
  assert.equal(again.acked, true, '重新对账后当轮证据重新确认');
  assert.equal(again.restoreEpoch, 'epoch-B');
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-11 重启：补采继续、live 授权不从快照复活、无重复逻辑事件', async () => {
  const client = coreClient();
  client.backedOff = true;
  client.connection.nextRetryAtMs = Date.now() + 60_000;
  const first = newCollector(client, { collectorIntakeSliceEvents: 50 });
  const seed = [turnStart(0, 1), user(1, '请记住重启前'), ...Array.from({ length: 200 }, (_, i) => asst(i + 2, `h${i}`))];
  first.collector.onSessionCreated(new FakeSession({ id: 'c1', seed }));
  await new Promise((r) => setTimeout(r, 100));
  first.collector.abort('simulated_restart');
  await first.state.flush({ timeoutMs: 2000 });

  const logger = silent();
  const state2 = new AdapterState({ dir: first.dir, logger });
  const second = newCollector(client, {}, { state: state2, dir: first.dir });
  second.collector.onSessionCreated(new FakeSession({ id: 'c1', seed }));
  assert.equal(second.collector.turnHuman('c1'), null, '重启后历史话语不得建立活跃授权');
  client.backedOff = false;
  client.connection.nextRetryAtMs = 0;
  await second.collector.flush();
  await waitFor(() => client.store.size === 202, 30_000, '重启后补采完成');
  assert.equal(state2.isAcked('c1', 201), true);
  await second.collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-12 stop 超时如实报告、状态落盘、迟到 ACK 后可再 drain', async () => {
  const client = coreClient();
  const base = client.postEvents;
  let release;
  const gate = new Promise((r) => { release = r; });
  let gated = true;
  client.postEvents = async (batch) => {
    if (gated) await gate;
    return base(batch);
  };
  const { collector, state, dir } = newCollector(client);
  const session = new FakeSession({ id: 'c1', seed: [] });
  collector.onSessionEvent(session, turnStart(0, 1));
  collector.onSessionEvent(session, user(1, '请记住停止'));
  const res = await collector.stop({ drainTimeoutMs: 80 });
  assert.equal(res.drained, false);
  assert.equal(res.reason, 'drain_timeout');
  assert.ok(res.pending > 0);
  assert.equal(existsSync(join(dir, 'state.json')), true, 'stop 必须落盘状态');
  assert.equal(state.dirty, false, 'stop 后状态不得仍 dirty 未落盘');
  gated = false;
  release();
  await waitFor(() => client.store.size >= 1, 5000, '迟到 ACK 落账');
  const res2 = await collector.stop({ drainTimeoutMs: 2000 });
  assert.equal(res2.drained, true);
  assert.equal(res2.pending, 0);
});

test('HF8-03-13 state 异步串行原子写：合并、generation 防旧覆盖、失败保留 dirty 退避', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-hf803-state-'));
  const logger = silent();
  // 注入慢 rename：第一次写进行中再变更，旧快照不得覆盖新状态
  const fs = await import('node:fs/promises');
  let renames = 0;
  const io = {
    mkdir: (...a) => fs.mkdir(...a),
    writeFile: (...a) => fs.writeFile(...a),
    chmod: (...a) => fs.chmod(...a),
    // HF22：慢发布注入点适配为 beforePublish 屏障（同步发布段之前）。
    beforePublish: async () => {
      renames += 1;
      if (renames === 1) await new Promise((r) => setTimeout(r, 60));
    },
    unlink: (...a) => fs.unlink(...a),
  };
  const s = new AdapterState({ dir, logger, io, saveCoalesceMs: 5 });
  s.observeSeq('c1', 0, 1);
  const flushing = s.flush({ timeoutMs: 5000 });
  await new Promise((r) => setTimeout(r, 20));
  s.observeSeq('c1', 99, 2);
  s.applyReceipt('c1', [{ seq: 0, status: 'new', eventId: 7, eventKey: 's0', human: true }], {});
  const done = await flushing;
  assert.equal(done.flushed, true);
  const onDisk = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
  assert.equal(onDisk.conversations.c1.maxSeqSeen, 99, '旧写不得覆盖新状态');
  assert.equal(onDisk.conversations.c1.humanEventIds.s0, 7);
  assert.equal(s.dirty, false);
  assert.ok(s.stats.writes >= 1 && s.stats.writeBytes > 0);

  // 高频 dirty 合并：多次变更只产生少量写
  const writesBefore = s.stats.writes;
  for (let i = 0; i < 200; i += 1) s.observeSeq('c1', 100 + i, i);
  await s.flush({ timeoutMs: 5000 });
  assert.ok(s.stats.writes - writesBefore <= 2, `dirty 必须合并（实际 ${s.stats.writes - writesBefore} 次写）`);

  // 写失败：保留 dirty、如实报告、恢复后可落盘
  const dir2 = mkdtempSync(join(tmpdir(), 'umcm-hf803-state2-'));
  let failWrites = true;
  const io2 = {
    ...io,
    writeFile: async (...a) => {
      if (failWrites) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return fs.writeFile(...a);
    },
  };
  const s2 = new AdapterState({ dir: dir2, logger, io: io2, saveCoalesceMs: 5, saveRetryMinMs: 20 });
  s2.observeSeq('c9', 3, 1);
  const failed = await s2.flush({ timeoutMs: 2000 });
  assert.equal(failed.flushed, false, '写失败不得假报落盘');
  assert.equal(s2.dirty, true, '失败保留 dirty');
  failWrites = false;
  const recovered = await s2.flush({ timeoutMs: 5000 });
  assert.equal(recovered.flushed, true);
  assert.equal(s2.dirty, false);
});

test('HF8-03-14 老 state 文件结构兼容：读回、异步写回、sourceId/映射保留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-hf803-legacy-'));
  const legacy = {
    v: 1,
    sourceId: 'legacy-source',
    createdAtMs: 123,
    registered: null,
    coreDbId: 'db-A',
    conversations: {
      c1: {
        firstSeenMs: 1, lastEventMs: 2, ackedUpTo: 5, ackedExtra: [], skipped: {},
        maxSeqSeen: 5, backfillDone: true, inheritedBoundary: null, boundarySource: 'unknown',
        parentSession: null, coreCheckpoint: 's5', coverage: 'complete_range',
        counters: { ingested: 6, duplicate: 0, suppressed: 0, conflict: 0, inherited: 0, skipped: 0, failed: 0 },
        humanEventIds: { s5: 42 },
      },
    },
    humanFingerprints: {},
  };
  writeFileSync(join(dir, 'state.json'), JSON.stringify(legacy), 'utf8');
  const s = new AdapterState({ dir, logger: silent() });
  assert.equal(s.sourceId, 'legacy-source');
  assert.deepEqual(s.latestHumanEventId('c1'), { eventKey: 's5', eventId: 42 });
  s.observeSeq('c1', 6, 3);
  const done = await s.flush({ timeoutMs: 5000 });
  assert.equal(done.flushed, true);
  const s2 = new AdapterState({ dir, logger: silent() });
  assert.equal(s2.sourceId, 'legacy-source');
  assert.equal(s2.conversation('c1').maxSeqSeen, 6);
  assert.deepEqual(s2.latestHumanEventId('c1'), { eventKey: 's5', eventId: 42 });
  // 同步 save 相容入口仍可用且返回布尔
  s2.observeSeq('c1', 7, 4);
  assert.equal(s2.save(), true);
  const s3 = new AdapterState({ dir, logger: silent() });
  assert.equal(s3.conversation('c1').maxSeqSeen, 7);
});

test('HF8-03-15 第二条满队列真人延后为优先区间，恢复后优先 ACK 不丢', async () => {
  const client = coreClient();
  client.backedOff = true;
  client.connection.nextRetryAtMs = Date.now() + 60_000;
  const { collector } = newCollector(client, {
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
  collector.onSessionEvent(session, user(201, '请记住第一条'));
  collector.onSessionEvent(session, user(202, '请记住第二条'));
  assert.equal(collector.turnHuman('c1')?.seq, 202, 'tracker 始终跟随最新 live 真人');
  // 第二条可能延后（优先区间）或已入队；两种情形都不得丢失
  session.append(turnStart(200, 9));
  session.append(user(201, '请记住第一条'));
  session.append(user(202, '请记住第二条'));
  client.backedOff = false;
  client.connection.nextRetryAtMs = 0;
  const res = await collector.ensureTurnEvidenceAcked('c1', 's202', { timeoutMs: 5000 });
  assert.equal(res.acked, true, '延后优先真人必须恢复并 ACK');
  assert.ok(client.store.size < 203, '不应等全部历史排空');
  await waitFor(() => client.store.size === 203, 30_000, '最终完整');
  await collector.stop({ drainTimeoutMs: 1000 });
});

test('HF8-03-16 dispose 后补采继续完成并回收空会话；旧快照无边界诚实 unknown', async () => {
  const client = coreClient();
  const { collector } = newCollector(client, { collectorIntakeSliceEvents: 50 });
  const seed = Array.from({ length: 500 }, (_, i) => asst(i, `历史 ${i}`));
  // 无 header 边界信息、无 firstLiveSeq 的旧快照形态
  const session = {
    id: 'c-old',
    snapshotEvents: () => seed.map((e) => ({ ...e })),
    get events() { return seed; },
  };
  collector.onSessionCreated(session);
  const st0 = collector.status().sessions.find((s) => s.conversationId === 'c-old');
  assert.equal(st0.boundary.seedSource, 'unknown', '无可靠边界必须诚实 unknown');
  collector.onSessionDisposed(session);
  await waitFor(() => client.store.size === 500, 30_000, 'dispose 后补采完成');
  await waitFor(() => !collector.sessions.has('c-old') ? true : null, 5000, '空会话回收');
  assert.equal(collector.status().reclaimedSessions.length, 1);
  await collector.stop({ drainTimeoutMs: 1000 });
});
