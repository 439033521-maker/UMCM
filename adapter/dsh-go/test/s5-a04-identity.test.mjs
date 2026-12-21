/**
 * A04：Core 数据库身份变化（恢复／切换／换实例）后，适配器持久化的
 * eventKey → Core eventId 映射必须作废，避免写操作授权引用过期事件。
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
  const dir = mkdtempSync(join(tmpdir(), 'umcm-a04-'));
  return new AdapterState({ dir, logger: new AdapterLogger({ level: 'silent' }) });
}

test('A04-01 回执 dbId 变化时，作废全部 eventKey → eventId 映射（跨会话）', () => {
  const s = newState();
  s.observeSeq('c1', 0, 1);
  s.observeSeq('c2', 0, 1);
  s.applyReceipt('c1', [{ seq: 0, status: 'new', eventId: 7, eventKey: 'k1', human: true }], { dbId: 'db-A' });
  s.applyReceipt('c2', [{ seq: 0, status: 'new', eventId: 8, eventKey: 'k2', human: true }], { dbId: 'db-A' });
  assert.deepEqual(s.latestHumanEventId('c1'), { eventKey: 'k1', eventId: 7 });
  assert.deepEqual(s.latestHumanEventId('c2'), { eventKey: 'k2', eventId: 8 });

  // 恢复/切换后 Core 身份变化：旧代次的映射必须全部作废（含其他会话）。
  s.applyReceipt('c1', [{ seq: 1, status: 'new', eventId: 9, eventKey: 'k3', human: true }], { dbId: 'db-B' });
  assert.deepEqual(s.latestHumanEventId('c1'), { eventKey: 'k3', eventId: 9 }, '只保留新代次的映射');
  assert.equal(s.latestHumanEventId('c2'), null, '其他会话的旧代次映射必须一并作废');
});

test('A04-02 同一 dbId 不作废；未绑定身份的旧状态在首次绑定时作废', () => {
  const s = newState();
  s.observeSeq('c1', 0, 1);
  s.observeSeq('c1', 1, 2);
  s.applyReceipt('c1', [{ seq: 0, status: 'new', eventId: 7, eventKey: 'k1', human: true }], { dbId: 'db-A' });
  s.applyReceipt('c1', [{ seq: 1, status: 'new', eventId: 8, eventKey: 'k2', human: true }], { dbId: 'db-A' });
  assert.deepEqual(s.latestHumanEventId('c1'), { eventKey: 'k2', eventId: 8 }, '同一代次不得误作废');

  // 升级前的旧状态：未绑定 coreDbId，既有映射无法证明属于当前数据库 → 首次绑定即作废。
  const legacy = newState();
  legacy.observeSeq('c9', 0, 1);
  legacy.applyReceipt('c9', [{ seq: 0, status: 'new', eventId: 42, eventKey: 'legacy', human: true }], {});
  assert.deepEqual(legacy.latestHumanEventId('c9'), { eventKey: 'legacy', eventId: 42 }, '无 dbId 的旧回执保持兼容');
  // 第二次回执带 dbId（首次绑定）且不含真人条目：既有映射必须被作废。
  legacy.applyReceipt('c9', [{ seq: 1, status: 'duplicate', eventId: 42, eventKey: 'legacy', human: false }], { dbId: 'db-A' });
  assert.equal(legacy.latestHumanEventId('c9'), null, '未绑定身份的既有映射必须作废');
});

test('A04-03 coreDbId 跨重启持久化；恢复后仍能识别身份变化', () => {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-a04-'));
  const logger = new AdapterLogger({ level: 'silent' });
  const s1 = new AdapterState({ dir, logger });
  s1.observeSeq('c1', 0, 1);
  s1.applyReceipt('c1', [{ seq: 0, status: 'new', eventId: 7, eventKey: 'k1', human: true }], { dbId: 'db-A' });
  assert.equal(s1.save(), true);

  const s2 = new AdapterState({ dir, logger });
  assert.deepEqual(s2.latestHumanEventId('c1'), { eventKey: 'k1', eventId: 7 }, '同代次跨重启保留');
  s2.observeSeq('c1', 1, 2);
  s2.applyReceipt('c1', [{ seq: 1, status: 'new', eventId: 11, eventKey: 'k2', human: true }], { dbId: 'db-B' });
  assert.deepEqual(s2.latestHumanEventId('c1'), { eventKey: 'k2', eventId: 11 }, '重启后仍能识别身份变化并作废旧映射');
});
