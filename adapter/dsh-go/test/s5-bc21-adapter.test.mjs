import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validateReceipt } from '../lib/collector.js';
import { AdapterState } from '../lib/state.js';
import { AdapterLogger } from '../lib/log.js';

function state() {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-bc21-adapter-'));
  const value = new AdapterState({ dir, logger: new AdapterLogger({ level: 'silent' }) });
  value.reconcileIdentity({ dbId: 'db-A', restoreEpoch: 'epoch-A' });
  return { dir, value };
}

test('B07 conflict 回执持久登记且覆盖不得报告 complete_range', () => {
  const { dir, value } = state();
  try {
    value.setBackfill('c', { done: true });
    value.observeSeq('c', 0, 1000);
    value.applyReceipt('c', [{ seq: 0, status: 'conflict', reason: 'core_conflict' }], { dbId: 'db-A', restoreEpoch: 'epoch-A' });
    const report = value.coverageReport('c');
    assert.equal(report.coverage, 'partial', JSON.stringify(report));
    assert.equal(report.ackedUpTo, -1, JSON.stringify(report));
    assert.equal(report.maxSeqSeen, 0, JSON.stringify(report));
    assert.equal(report.conflicts, 1, JSON.stringify(report));
    assert.equal(report.counters.conflict, 1, JSON.stringify(report));
    assert.equal(value.isConflict('c', 0), true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('B08 要求代次的回执缺字段、类型异常与身份不匹配均拒绝', () => {
  const entries = [{ envelope: { eventKey: 'k1' } }];
  const identity = { dbId: 'db-A', restoreEpoch: 'epoch-A' };
  const base = { batchId: 'b1', committed: [{ eventKey: 'k1', eventId: 11, status: 'new' }] };
  assert.equal(validateReceipt(entries, { ...base }, 'b1', identity), 'receipt_missing_db_id');
  assert.equal(validateReceipt(entries, { ...base, dbId: 'db-A' }, 'b1', identity), 'receipt_missing_restore_epoch');
  assert.equal(validateReceipt(entries, { ...base, dbId: 1, restoreEpoch: 'epoch-A' }, 'b1', identity), 'receipt_missing_db_id');
  assert.equal(validateReceipt(entries, { ...base, dbId: 'db-A', restoreEpoch: 1 }, 'b1', identity), 'receipt_missing_restore_epoch');
  assert.equal(validateReceipt(entries, { ...base, dbId: 'db-B', restoreEpoch: 'epoch-A' }, 'b1', identity), 'receipt_identity_mismatch');
  assert.equal(validateReceipt(entries, { ...base, dbId: 'db-A', restoreEpoch: 'epoch-B' }, 'b1', identity), 'receipt_identity_mismatch');
  assert.equal(validateReceipt(entries, { ...base, dbId: 'db-A', restoreEpoch: 'epoch-A' }, 'b1', identity), null);
});
