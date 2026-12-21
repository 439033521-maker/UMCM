/**
 * A05：ACK 回执缺项／未知状态／重复键／批次身份不匹配一律不得视为成功。
 * 校验函数为纯函数，不依赖宿主；不代表真实 DSH Go 实测。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { validateReceipt } from '../lib/collector.js';

const entries = [{ envelope: { eventKey: 'k1' } }, { envelope: { eventKey: 'k2' } }];

function okReceipt() {
  return {
    batchId: 'b1',
    committed: [
      { eventKey: 'k1', eventId: 11, status: 'new' },
      { eventKey: 'k2', eventId: 12, status: 'duplicate' },
    ],
  };
}

test('A05-01 合法回执通过校验（含 suppressed/conflict 形态）', () => {
  assert.equal(validateReceipt(entries, okReceipt(), 'b1'), null);
  const r = {
    batchId: 'b1',
    committed: [
      { eventKey: 'k1', eventId: null, status: 'suppressed' },
      { eventKey: 'k2', eventId: 12, status: 'conflict' },
    ],
  };
  assert.equal(validateReceipt(entries, r, 'b1'), null);
  assert.equal(validateReceipt(entries, okReceipt(), null), null, '未提供批次身份时不做身份核对');
});

test('A05-02 回执缺项不得视为成功', () => {
  const short = okReceipt();
  short.committed = [short.committed[0]];
  assert.equal(validateReceipt(entries, short, 'b1'), 'committed_length_mismatch');

  const wrongKey = {
    batchId: 'b1',
    committed: [
      { eventKey: 'k1', eventId: 11, status: 'new' },
      { eventKey: 'kX', eventId: 12, status: 'new' },
    ],
  };
  assert.equal(validateReceipt(entries, wrongKey, 'b1'), 'missing_committed_item');
});

test('A05-03 未知状态／重复键／非法事件 ID／批次身份不匹配一律拒绝', () => {
  const unknown = okReceipt();
  unknown.committed[0].status = 'accepted';
  assert.equal(validateReceipt(entries, unknown, 'b1'), 'unknown_status');

  const dup = okReceipt();
  dup.committed[1] = { eventKey: 'k1', eventId: 12, status: 'duplicate' };
  assert.equal(validateReceipt(entries, dup, 'b1'), 'duplicate_event_key');

  const badId = okReceipt();
  badId.committed[0].eventId = '11';
  assert.equal(validateReceipt(entries, badId, 'b1'), 'invalid_event_id');

  const zeroId = okReceipt();
  zeroId.committed[0].eventId = 0;
  assert.equal(validateReceipt(entries, zeroId, 'b1'), 'invalid_event_id');

  const suppressedWithId = okReceipt();
  suppressedWithId.committed[0] = { eventKey: 'k1', eventId: 11, status: 'suppressed' };
  assert.equal(validateReceipt(entries, suppressedWithId, 'b1'), 'suppressed_with_event_id');

  assert.equal(validateReceipt(entries, okReceipt(), 'other-batch'), 'batch_id_mismatch');
  assert.equal(validateReceipt(entries, null, 'b1'), 'receipt_not_object');
  assert.equal(validateReceipt(entries, { batchId: 'b1' }, 'b1'), 'committed_not_array');
});
