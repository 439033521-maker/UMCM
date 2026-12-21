import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCore, tempRoot, removeRoot, envelope, batch } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { createBackup, restoreBackup } from '../../src/runtime/backup';
import { eraseEvent } from '../../src/core/erase';

/**
 * R01 / R07：恢复链路端到端反例（真实备份 + 真实恢复切换 + 真实 Core 存储）。
 * R01 同库恢复必须生成新的 restoreEpoch；
 * R07 恢复旧备份后，已物理删除的事件不得复活（删除控制必须合并）。
 */

const SRC = 's5-r01';

function setup() {
  const root = tempRoot();
  const core = openCore(root);
  core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
  const receipt = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, 'c1', [envelope(SRC, 'c1', { eventKey: 'k1', text: '杭州的天气' })])),
  );
  const eventId = receipt.committed[0].eventId;
  if (typeof eventId !== 'number') throw new Error('摄入回执必须返回 eventId');
  return { root, core, eventId };
}

test('R01 同库恢复：恢复旧备份并切换数据根必须生成新的 restoreEpoch', () => {
  const { root, core } = setup();
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-r01-bk-'));
  const epochBefore = core.store.restoreEpoch();
  const dbIdBefore = core.store.dbId();
  createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });
  core.close();

  const intoDir = `${root}.restore-${Date.now()}`;
  const report = restoreBackup({
    backupDir,
    intoDir,
    liveDataRoot: root,
    switchDataRoot: true,
    acceptUnverifiedControls: true,
    nowMs: Date.now(),
  });
  assert.equal(report.switched, true, '恢复必须完成切换');

  const after = openCore(root);
  try {
    assert.notEqual(after.store.restoreEpoch(), epochBefore, '恢复切换必须生成新的 restoreEpoch');
    assert.equal(after.store.dbId(), dbIdBefore, '同一实例恢复不得改变 dbId');
    const n = after.db.get<{ n: number }>('SELECT COUNT(*) n FROM events WHERE event_key=?', 'k1')?.n ?? 0;
    assert.equal(n, 1, '恢复后备份中的事件必须仍然存在');
  } finally {
    after.close();
    removeRoot(root);
  }
});

test('R01b 恢复未提交（未切换）不得改变当前有效 restoreEpoch', () => {
  const { root, core } = setup();
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-r01b-bk-'));
  const epochBefore = core.store.restoreEpoch();
  createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });
  core.close();

  const intoDir = `${root}.restore-${Date.now()}`;
  const report = restoreBackup({
    backupDir,
    intoDir,
    liveDataRoot: root,
    switchDataRoot: false, // 只准备恢复副本，不切换
    acceptUnverifiedControls: true,
    nowMs: Date.now(),
  });
  assert.equal(report.switched, false, '不得切换运行数据根');

  const after = openCore(root);
  try {
    assert.equal(after.store.restoreEpoch(), epochBefore, '未提交的恢复不得改变当前有效代次');
  } finally {
    after.close();
    removeRoot(root);
  }
});

test('R07 恢复并删除控制：已物理删除的事件在恢复旧备份后不得复活', () => {
  const { root, core, eventId } = setup();
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-r07-bk-'));
  createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() }); // 备份时事件仍在
  eraseEvent(core.db, core.store, eventId); // 物理删除（产生删除控制）
  const afterErase = core.db.get<{ n: number }>('SELECT COUNT(*) n FROM events WHERE id=?', eventId)?.n ?? -1;
  assert.equal(afterErase, 0, '删除后事件必须消失');
  core.close();

  const intoDir = `${root}.restore-${Date.now()}`;
  const report = restoreBackup({
    backupDir,
    intoDir,
    liveDataRoot: root,
    switchDataRoot: true,
    nowMs: Date.now(),
  });
  assert.equal(report.switched, true, '恢复必须完成切换');

  const after = openCore(root);
  try {
    const n = after.db.get<{ n: number }>('SELECT COUNT(*) n FROM events WHERE event_key=?', 'k1')?.n ?? -1;
    assert.equal(n, 0, '已物理删除的事件不得在恢复旧备份后复活');
  } finally {
    after.close();
    removeRoot(root);
  }
});
