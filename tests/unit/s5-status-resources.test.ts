import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, tempRoot, removeRoot } from '../helpers';
import { buildStatus } from '../../src/core/diagnostics';

/** S5 收口：/v1/status 必须如实暴露进程资源快照（只读观测）。 */
test('status.resources 暴露 RSS / JS heap / external / arrayBuffers 与 SQLite 配置值', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const status = buildStatus(core.db, core.store, core.blobs, {
      instanceId: 'i-1',
      pid: process.pid,
      startedAtMs: Date.now(),
      nodeVersion: process.version,
      sqliteVersion: core.db.sqliteVersion,
      platform: process.platform,
      arch: process.arch,
      dataRoot: root,
      port: 0,
    }, null, 'paused_no_model');
    const r = status.resources;
    assert.ok(r.rssBytes > 0, 'RSS 必须为正数');
    assert.ok(r.heapUsedBytes > 0 && r.heapTotalBytes >= r.heapUsedBytes, 'JS heap 必须自洽');
    assert.ok(r.externalBytes >= 0 && r.arrayBuffersBytes >= 0, 'external / arrayBuffers 必须非负');
    assert.ok(r.sqlite.pageSize > 0, 'page_size 必须可读');
    assert.ok(r.sqlite.pageCount > 0, 'page_count 必须可读');
    assert.ok(r.sqlite.cacheBytesConfigured > 0, '页缓存配置上限必须可折算');
  } finally {
    core.close();
    removeRoot(root);
  }
});
