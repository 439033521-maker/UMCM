import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCore, tempRoot, removeRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { createBackup, restoreBackup } from '../../src/runtime/backup';
import { issueGrant, verifyGrant } from '../../src/core/grants';

const SRC = 's5-rg';
const CONV = 'c1';

function setup(): { root: string; core: Core; eventId: number } {
  const root = tempRoot();
  const core = openCore(root);
  core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
  const receipt = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'k1', text: '旧备份凭证范围测试' })])),
  );
  return { root, core, eventId: receipt.committed[0]!.eventId as number };
}

function issue(core: Core, eventId: number): string {
  return issueGrant(core.db, core.store, {
    callerPrincipal: 'adapter',
    callerSourceId: SRC,
    targetSourceId: SRC,
    targetConversationId: CONV,
    targetEventId: eventId,
    operations: ['history_search', 'history_read'],
    issuedBy: 'owner',
    note: 'restore-test',
  }, Date.now()).id;
}

test('CE-R1 恢复旧备份后，备份时刻仍有效的旧凭证必须全部作废且保留历史', () => {
  const { root, core, eventId } = setup();
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-rg-bk-'));
  const grantId = issue(core, eventId);
  createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });
  core.close();

  const intoDir = `${root}.restore-${Date.now()}`;
  restoreBackup({
    backupDir, intoDir, liveDataRoot: root, switchDataRoot: true,
    acceptUnverifiedControls: true, nowMs: Date.now(),
  });

  const after = openCore(root);
  try {
    const row = after.db.get<{ id: string; revoked_ms: number | null }>(
      'SELECT id, revoked_ms FROM explicit_read_grants WHERE id=?', grantId);
    assert.ok(row !== undefined, '凭证历史记录必须保留，不得删除整表');
    assert.notEqual(row!.revoked_ms, null, '恢复后旧凭证必须标记为已撤销');
    const check = verifyGrant(after.db, after.store, {
      grantId, callerPrincipal: 'adapter', callerSourceId: SRC, operation: 'history_search', nowMs: Date.now(),
    });
    assert.equal(check.ok, false, '恢复后的旧凭证不得继续通过校验');
  } finally {
    after.close();
    removeRoot(root);
  }
});

test('CE-R2 恢复不得让备份之后已撤销的凭证复活；恢复后可重新签发新凭证', () => {
  const { root, core, eventId } = setup();
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-rg-bk2-'));
  const grantId = issue(core, eventId);
  createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });
  // 备份之后撤销
  core.db.run('UPDATE explicit_read_grants SET revoked_ms=? WHERE id=?', Date.now(), grantId);
  core.close();

  const intoDir = `${root}.restore-${Date.now()}`;
  restoreBackup({
    backupDir, intoDir, liveDataRoot: root, switchDataRoot: true,
    acceptUnverifiedControls: true, nowMs: Date.now(),
  });

  const after = openCore(root);
  try {
    const row = after.db.get<{ revoked_ms: number | null }>('SELECT revoked_ms FROM explicit_read_grants WHERE id=?', grantId);
    assert.notEqual(row?.revoked_ms ?? null, null, '备份后已撤销的凭证不得因恢复快照而复活');
    // 恢复后允许重新签发符合当前状态的新凭证
    const fresh = issue(after, eventId);
    const check = verifyGrant(after.db, after.store, {
      grantId: fresh, callerPrincipal: 'adapter', callerSourceId: SRC, operation: 'history_search', nowMs: Date.now(),
    });
    assert.equal(check.ok, true, '恢复后重新签发的新凭证必须可用');
  } finally {
    after.close();
    removeRoot(root);
  }
});

test('CE-R3 恢复失败不得修改原运行数据根中的有效凭证', () => {
  const { root, core, eventId } = setup();
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-rg-bk3-'));
  const grantId = issue(core, eventId);
  createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });
  core.close();

  // 破坏备份内容 → 恢复在切换前失败（不得触碰原运行数据根）
  const { writeFileSync, readFileSync, readdirSync } = require('node:fs') as typeof import('node:fs');
  const stateDir = join(backupDir, 'state');
  const target = readdirSync(stateDir).find((f) => f.endsWith('.sqlite')) as string;
  writeFileSync(join(stateDir, target), Buffer.concat([readFileSync(join(stateDir, target)), Buffer.from('corrupt')]));
  const intoDir = `${root}.restore-fail-${Date.now()}`;
  assert.throws(() => restoreBackup({
    backupDir, intoDir, liveDataRoot: root, switchDataRoot: true,
    acceptUnverifiedControls: true, nowMs: Date.now(),
  }), '损坏备份必须导致恢复失败');

  const after = openCore(root);
  try {
    const row = after.db.get<{ revoked_ms: number | null }>('SELECT revoked_ms FROM explicit_read_grants WHERE id=?', grantId);
    assert.equal(row?.revoked_ms ?? null, null, '恢复失败不得撤销原运行数据根中的有效凭证');
  } finally {
    after.close();
    removeRoot(root);
  }
});

test('CE-R4 重复恢复同一备份：凭证保持已撤销，不得二次复活', () => {
  const { root, core, eventId } = setup();
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-rg-bk4-'));
  const grantId = issue(core, eventId);
  createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });
  core.close();

  const firstInto = `${root}.restore1-${Date.now()}`;
  restoreBackup({ backupDir, intoDir: firstInto, liveDataRoot: root, switchDataRoot: true, acceptUnverifiedControls: true, nowMs: Date.now() });
  const secondInto = `${root}.restore2-${Date.now()}`;
  restoreBackup({ backupDir, intoDir: secondInto, liveDataRoot: root, switchDataRoot: true, acceptUnverifiedControls: true, nowMs: Date.now() + 1000 });

  const after = openCore(root);
  try {
    const rows = after.db.all<{ id: string; revoked_ms: number | null }>('SELECT id, revoked_ms FROM explicit_read_grants');
    assert.ok(rows.length >= 1, '凭证历史必须保留');
    for (const r of rows) assert.notEqual(r.revoked_ms, null, '重复恢复后旧凭证仍必须为已撤销');
  } finally {
    after.close();
    removeRoot(root);
  }
});
