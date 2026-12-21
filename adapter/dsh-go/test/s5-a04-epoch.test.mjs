/**
 * A04：三身份（dbId 永久 / restoreEpoch 数据库历史代次 / instanceId 运行实例）与检查点对账。
 * 适配器只能依据显式身份作废跨代次状态，不得通过 PID、启动时间或临时连接推断回滚。
 * 宿主为模拟对象，不代表真实 DSH Go 实测。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AdapterState } from '../lib/state.js';
import { AdapterLogger } from '../lib/log.js';

function newState() {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-a04e-'));
  return new AdapterState({ dir, logger: new AdapterLogger({ level: 'silent' }) });
}

test('A04-E01 普通重启：dbId 与 restoreEpoch 保持不变，映射与游标不得作废', () => {
  const s = newState();
  s.observeSeq('c1', 0, 1);
  s.applyReceipt('c1', [{ seq: 0, status: 'new', eventId: 7, eventKey: 'k1', human: true }], {
    dbId: 'db-A',
    restoreEpoch: 'epoch-1',
    checkpoint: 's0',
    checkpointStatus: 'advanced',
  });
  assert.deepEqual(s.latestHumanEventId('c1'), { eventKey: 'k1', eventId: 7 });
  assert.equal(s.conversation('c1').coreCheckpoint, 's0');

  // 普通重启：同一 dbId + 同一代次（instanceId 不参与持久状态）
  s.applyReceipt('c1', [{ seq: 1, status: 'new', eventId: 8, eventKey: 'k2', human: true }], {
    dbId: 'db-A',
    restoreEpoch: 'epoch-1',
    checkpoint: 's1',
    checkpointStatus: 'advanced',
  });
  assert.deepEqual(s.latestHumanEventId('c1'), { eventKey: 'k2', eventId: 8 }, '同代次不得误作废');
  assert.equal(s.conversation('c1').coreCheckpoint, 's1', '同代次游标不得重置');
});

test('A04-E02 恢复旧备份/切换数据根：restoreEpoch 变化必须作废映射并重置本地游标（重新对账）', () => {
  const s = newState();
  s.observeSeq('c1', 0, 1);
  s.observeSeq('c2', 0, 1);
  s.applyReceipt('c1', [{ seq: 0, status: 'new', eventId: 7, eventKey: 'k1', human: true }], {
    dbId: 'db-A',
    restoreEpoch: 'epoch-1',
    checkpoint: 's0',
    checkpointStatus: 'advanced',
  });
  s.applyReceipt('c2', [{ seq: 0, status: 'new', eventId: 8, eventKey: 'k2', human: true }], {
    dbId: 'db-A',
    restoreEpoch: 'epoch-1',
    checkpoint: 's0',
    checkpointStatus: 'advanced',
  });

  // 同一 dbId，但代次变化（恢复旧备份）：跨代次映射与游标一律作废
  s.applyReceipt('c1', [{ seq: 1, status: 'new', eventId: 9, eventKey: 'k3', human: true }], {
    dbId: 'db-A',
    restoreEpoch: 'epoch-2',
  });
  assert.deepEqual(s.latestHumanEventId('c1'), { eventKey: 'k3', eventId: 9 }, '只保留新代次映射');
  assert.equal(s.latestHumanEventId('c2'), null, '其他会话的旧代次映射必须一并作废');
  assert.equal(s.conversation('c1').coreCheckpoint, null, '本地游标必须重置，交由 Core 权威游标对账');
  assert.equal(s.conversation('c2').coreCheckpoint, null, '其他会话的本地游标同样重置');
});

test('A04-E03 代次跨重启持久化；旧状态首次绑定时作废', () => {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-a04e-'));
  const logger = new AdapterLogger({ level: 'silent' });
  const s1 = new AdapterState({ dir, logger });
  s1.observeSeq('c1', 0, 1);
  s1.applyReceipt('c1', [{ seq: 0, status: 'new', eventId: 7, eventKey: 'k1', human: true }], {
    dbId: 'db-A',
    restoreEpoch: 'epoch-1',
  });
  assert.equal(s1.save(), true);

  const s2 = new AdapterState({ dir, logger });
  assert.deepEqual(s2.latestHumanEventId('c1'), { eventKey: 'k1', eventId: 7 }, '同代次跨重启保留');
  s2.applyReceipt('c1', [{ seq: 1, status: 'new', eventId: 11, eventKey: 'k2', human: true }], {
    dbId: 'db-A',
    restoreEpoch: 'epoch-2',
  });
  assert.deepEqual(s2.latestHumanEventId('c1'), { eventKey: 'k2', eventId: 11 }, '重启后仍能识别代次变化');

  // 升级前的旧状态：既无 dbId 也无代次，首次绑定必须作废既有映射
  const legacy = newState();
  legacy.observeSeq('c9', 0, 1);
  legacy.applyReceipt('c9', [{ seq: 0, status: 'new', eventId: 42, eventKey: 'legacy', human: true }], {});
  assert.deepEqual(legacy.latestHumanEventId('c9'), { eventKey: 'legacy', eventId: 42 });
  legacy.applyReceipt('c9', [{ seq: 1, status: 'duplicate', eventId: 42, eventKey: 'legacy', human: false }], {
    dbId: 'db-A',
    restoreEpoch: 'epoch-9',
  });
  assert.equal(legacy.latestHumanEventId('c9'), null, '未绑定身份的既有映射必须作废');
});
