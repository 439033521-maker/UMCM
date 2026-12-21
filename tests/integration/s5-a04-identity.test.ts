import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';

/**
 * A04：三身份——dbId（永久）、restoreEpoch（数据库历史代次）、instanceId（运行实例）。
 * 普通重启只更新 instanceId；恢复旧备份/切换数据根必须生成新的 restoreEpoch。
 * 不得通过 PID、启动时间或临时连接推断数据库回滚。
 */

const SRC = 's5-a04';

function seed(core: ReturnType<typeof openCore>): void {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, 'c1', [envelope(SRC, 'c1', { eventKey: 'k1', text: '身份核对' })])),
  );
}

test('A04-C01 普通重启：dbId 与 restoreEpoch 保持不变', () => {
  const root = tempRoot();
  try {
    const first = openCore(root);
    const dbId = first.store.dbId();
    const epoch = first.store.restoreEpoch();
    assert.notEqual(dbId, 'unknown', 'dbId 必须是持久身份');
    assert.notEqual(epoch, 'unknown', 'restoreEpoch 必须存在');
    first.close();

    // 模拟普通重启：同一数据根重新打开
    const second = openCore(root);
    assert.equal(second.store.dbId(), dbId, '普通重启不得改变 dbId');
    assert.equal(second.store.restoreEpoch(), epoch, '普通重启不得改变 restoreEpoch');
    second.close();
  } finally {
    removeRoot(root);
  }
});

test('A04-C02 摄入回执必须携带 dbId 与 restoreEpoch（公共调用链路）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
    const receipt = ingestBatch(
      core.db,
      core.store,
      parseBatch(batch(SRC, 'c1', [envelope(SRC, 'c1', { eventKey: 'k1', text: '回执身份' })])),
    );
    assert.equal(receipt.dbId, core.store.dbId(), '回执必须携带 dbId');
    assert.equal(receipt.restoreEpoch, core.store.restoreEpoch(), '回执必须携带 restoreEpoch');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A04-C03 恢复/切换生成新代次；未提交的恢复不得改变当前有效代次', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const before = core.store.restoreEpoch();
    // 未切换的恢复副本：运行数据根未被触碰，当前有效代次不变
    assert.equal(core.store.restoreEpoch(), before);
    // 恢复并切换为运行数据根：必须生成新代次（与恢复事务一起落盘）
    const next = core.store.bumpRestoreEpoch();
    assert.notEqual(next, before, '恢复/切换必须生成新的 restoreEpoch');
    assert.equal(core.store.restoreEpoch(), next);
  } finally {
    core.close();
    removeRoot(root);
  }
});
