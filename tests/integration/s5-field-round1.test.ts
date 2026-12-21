import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot } from '../helpers';
import { createBackup, readRootIdentity, recoverInterruptedSwitch, restoreBackup, switchJournalPath } from '../../src/runtime/backup';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig, writeConfigFile } from '../../src/runtime/config';
import { UmcmError } from '../../src/contracts/errors';

const CLI_ENTRY = join(__dirname, '..', '..', 'src', 'runtime', 'cli-main.js');
const MAIN_ENTRY = join(__dirname, '..', '..', 'src', 'runtime', 'main.js');

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error('无法取得空闲端口'))));
    });
  });
}

function initDataRoot(root: string): void {
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  writeConfigFile(paths, cfg);
  loadOrCreateSecrets(paths);
  const core = openCore(root);
  core.close();
}

async function health(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

function cleanup(root: string, ...dirs: string[]): void {
  removeRoot(root);
  rmSync(`${root}.umcm.lock`, { force: true });
  rmSync(`${root}.umcm-switch.json`, { force: true });
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  const parent = join(root, '..');
  const base = root.split('/').pop() as string;
  try {
    for (const entry of readdirSync(parent)) {
      if (entry.startsWith(base) && entry.includes('.replaced-')) rmSync(join(parent, entry), { recursive: true, force: true });
    }
  } catch {
    /* 忽略 */
  }
}

/* ---------------- 1. 新旧入口互锁（防止各持不同锁） ---------------- */

test('F1-01 仅持有旧锁（模拟旧版本入口）时，新内部命令必须拒绝', () => {
  const root = tempRoot('umcm-f1-legacy-only-');
  const out = join(root, '..', `f1-legacy-${Date.now()}`);
  try {
    initDataRoot(root);
    const r = spawnSync(
      'flock',
      ['-n', join(root, 'umcm.lock'), process.execPath, CLI_ENTRY, 'offline-backup', '--data-root', root, '--out', out],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(existsSync(out), false, '不得创建备份目录');
  } finally {
    cleanup(root, out);
  }
});

test('F1-02 仅持有稳定锁时内部命令同样被拒绝（必须两把锁都持有）', () => {
  const root = tempRoot('umcm-f1-stable-only-');
  const out = join(root, '..', `f1-stable-${Date.now()}`);
  try {
    initDataRoot(root);
    const r = spawnSync(
      'flock',
      ['-n', `${root}.umcm.lock`, process.execPath, CLI_ENTRY, 'offline-backup', '--data-root', root, '--out', out],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(existsSync(out), false, '不得创建备份目录');
  } finally {
    cleanup(root, out);
  }
});

test('F1-03 新入口持两把锁时：旧式入口被阻塞，公开 init / start / backup 全部拒绝', async () => {
  const root = tempRoot('umcm-f1-interlock-');
  const out = join(root, '..', `f1-interlock-${Date.now()}`);
  const port = await freePort();
  try {
    initDataRoot(root);
    const holder = spawn('flock', ['-n', join(root, 'umcm.lock'), 'flock', '-n', `${root}.umcm.lock`, 'sleep', '8'], {
      stdio: 'ignore',
    });
    await new Promise((r) => setTimeout(r, 500));
    try {
      // 旧版本入口只取旧锁 → 必须被阻塞
      const old = spawnSync('flock', ['-n', join(root, 'umcm.lock'), 'true'], { encoding: 'utf8' });
      assert.notEqual(old.status, 0, '旧版本入口必须被阻塞');
      // 新版本公开入口 → 必须拒绝
      const init = spawnSync(process.execPath, [CLI_ENTRY, 'init', '--data-root', root, '--port', String(port)], {
        encoding: 'utf8',
      });
      assert.equal(init.status, 5, init.stdout + init.stderr);
      const start = spawnSync(process.execPath, [CLI_ENTRY, 'start', '--data-root', root, '--port', String(port)], {
        encoding: 'utf8',
      });
      assert.equal(start.status, 5, start.stdout + start.stderr);
      assert.equal(await health(port), false, '不得启动 Core');
      const backup = spawnSync(
        process.execPath,
        [CLI_ENTRY, 'backup', '--data-root', root, '--out', out, '--port', String(port)],
        { encoding: 'utf8' },
      );
      assert.equal(backup.status, 5, backup.stdout + backup.stderr);
      assert.equal(existsSync(out), false, '不得创建备份目录');
    } finally {
      holder.kill('SIGTERM');
    }
  } finally {
    cleanup(root, out);
  }
});

/* ---------------- 2. 切换崩溃恢复 ---------------- */

function makeSwitchState(tag: string): {
  root: string;
  backupDir: string;
  intoDir: string;
  replaced: string;
  originalDbId: string;
  expectedDbId: string;
} {
  const root = tempRoot(`umcm-f1-${tag}-`);
  const backupDir = join(root, '..', `f1-bk-${tag}-${Date.now()}`);
  const intoDir = join(root, '..', `f1-into-${tag}-${Date.now()}`);
  initDataRoot(root);
  createBackup({ dataRoot: root, outDir: backupDir });
  restoreBackup({ backupDir, intoDir, liveDataRoot: root });
  // N02：切换日志必须带切换前后的数据库身份，崩溃恢复据此判断切换是否真的完成。
  const originalDbId = readRootIdentity(root).dbId as string;
  const expectedDbId = readRootIdentity(intoDir).dbId as string;
  assert.notEqual(originalDbId, null, '运行数据根必须有可确认的数据库身份');
  assert.notEqual(expectedDbId, null, '恢复副本必须有可确认的数据库身份');
  return { root, backupDir, intoDir, replaced: `${root}.replaced-${Date.now()}`, originalDbId, expectedDbId };
}

function writeJournal(ctx: {
  root: string;
  intoDir: string;
  replaced: string;
  originalDbId: string;
  expectedDbId: string;
}): string {
  const journalPath = switchJournalPath(ctx.root);
  writeFileSync(
    journalPath,
    JSON.stringify(
      {
        version: 2,
        liveRoot: ctx.root,
        intoDir: ctx.intoDir,
        replaced: ctx.replaced,
        stamp: Date.now(),
        createdAtMs: Date.now(),
        expectedDbId: ctx.expectedDbId,
        originalDbId: ctx.originalDbId,
      },
      null,
      2,
    ),
  );
  return journalPath;
}

test('F1-04 崩溃恢复：数据根缺失且恢复副本仍在 → 前向完成切换', () => {
  const ctx = makeSwitchState('fwd');
  try {
    renameSync(ctx.root, ctx.replaced);
    writeJournal(ctx);
    const rec = recoverInterruptedSwitch(ctx.root);
    assert.equal(rec.action, 'completed');
    assert.equal(existsSync(ctx.root), true, '恢复副本应成为运行数据根');
    assert.equal(existsSync(ctx.intoDir), false);
    assert.equal(existsSync(switchJournalPath(ctx.root)), false, '切换日志应被删除');
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

test('F1-05 崩溃恢复：数据根与恢复副本都不在、旧数据根在 → 回滚', () => {
  const ctx = makeSwitchState('rb');
  try {
    renameSync(ctx.root, ctx.replaced);
    rmSync(ctx.intoDir, { recursive: true, force: true });
    writeJournal(ctx);
    const rec = recoverInterruptedSwitch(ctx.root);
    assert.equal(rec.action, 'rolled_back');
    assert.equal(existsSync(ctx.root), true, '旧数据根应恢复为运行数据根');
    assert.equal(existsSync(ctx.replaced), false);
    assert.equal(existsSync(switchJournalPath(ctx.root)), false);
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

test('F1-06 崩溃恢复：三者都不存在 → 拒绝自动恢复并保留日志', () => {
  const ctx = makeSwitchState('amb');
  try {
    const gone = `${ctx.root}.gone-${Date.now()}`;
    renameSync(ctx.root, gone);
    rmSync(ctx.intoDir, { recursive: true, force: true });
    const journalPath = writeJournal(ctx);
    assert.throws(
      () => recoverInterruptedSwitch(ctx.root),
      (err: unknown) => err instanceof UmcmError && err.detail === 'switch_recovery_ambiguous',
    );
    assert.equal(existsSync(journalPath), true, '日志必须保留供人工处理');
    rmSync(gone, { recursive: true, force: true });
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

test('F1-07 崩溃恢复：切换日志无法解析 → 安全拒绝且不改动任何目录', () => {
  const ctx = makeSwitchState('bad');
  try {
    const journalPath = switchJournalPath(ctx.root);
    writeFileSync(journalPath, '{ not json');
    assert.throws(
      () => recoverInterruptedSwitch(ctx.root),
      (err: unknown) => err instanceof UmcmError && err.detail === 'switch_journal_unreadable',
    );
    assert.equal(readFileSync(journalPath, 'utf8'), '{ not json');
    assert.equal(existsSync(ctx.root), true);
    assert.equal(existsSync(ctx.intoDir), true);
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

test('F1-08 崩溃恢复：数据根已就位 → 只做收尾并把旧锁文件移回运行数据根', () => {
  const ctx = makeSwitchState('clean');
  try {
    // 模拟「切换已完成但旧锁文件仍留在旧数据根」
    mkdirSync(ctx.replaced, { recursive: true });
    const movedLock = join(ctx.replaced, 'umcm.lock');
    writeFileSync(movedLock, '');
    const lockIno = statSync(movedLock).ino;
    writeJournal(ctx);
    rmSync(ctx.intoDir, { recursive: true, force: true });

    const rec = recoverInterruptedSwitch(ctx.root);
    assert.equal(rec.action, 'cleaned');
    assert.equal(existsSync(join(ctx.root, 'umcm.lock')), true, '旧锁文件必须回到运行数据根');
    assert.equal(statSync(join(ctx.root, 'umcm.lock')).ino, lockIno, '必须是同一 inode（rename 而非复制）');
    assert.equal(existsSync(movedLock), false);
    assert.equal(existsSync(switchJournalPath(ctx.root)), false);
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

test('F1-09 存在切换日志且未持锁时，实际运行入口拒绝启动（退出码 10）', async () => {
  const ctx = makeSwitchState('main');
  const port = await freePort();
  try {
    writeJournal(ctx);
    const r = spawnSync(process.execPath, [MAIN_ENTRY, '--data-root', ctx.root, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 10, r.stdout + r.stderr);
    assert.match(r.stderr, /切换/);
    assert.equal(await health(port), false);
    assert.equal(existsSync(switchJournalPath(ctx.root)), true, '未持锁时不得擅自做恢复');
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

test('F1-10 持锁状态下 offline-recover 可完成收尾；umcm start 遇到无法解析的日志时拒绝（退出码 10）', async () => {
  const ctx = makeSwitchState('cli');
  const port = await freePort();
  try {
    mkdirSync(ctx.replaced, { recursive: true });
    writeFileSync(join(ctx.replaced, 'umcm.lock'), '');
    writeJournal(ctx);
    rmSync(ctx.intoDir, { recursive: true, force: true });

    const rec = spawnSync(
      'flock',
      [
        '-n',
        join(ctx.root, 'umcm.lock'),
        'flock',
        '-n',
        `${ctx.root}.umcm.lock`,
        process.execPath,
        CLI_ENTRY,
        'offline-recover',
        '--data-root',
        ctx.root,
        '--port',
        String(port),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(rec.status, 0, rec.stdout + rec.stderr);
    assert.equal(existsSync(switchJournalPath(ctx.root)), false);

    // 无法解析的日志：公开 start 必须在持锁恢复阶段拒绝，且不启动 Core
    writeFileSync(switchJournalPath(ctx.root), '{ not json');
    const start = spawnSync(process.execPath, [CLI_ENTRY, 'start', '--data-root', ctx.root, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(start.status, 10, start.stdout + start.stderr);
    assert.equal(await health(port), false);
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

/* ---------------- 3. 保留路径保护 ---------------- */

test('F1-11 备份与恢复目标不得占用锁文件或切换日志路径', () => {
  const root = tempRoot('umcm-f1-reserved-');
  const backupDir = join(root, '..', `f1-bk-reserved-${Date.now()}`);
  try {
    initDataRoot(root);
    createBackup({ dataRoot: root, outDir: backupDir });
    // 数据根**之外**的保留路径（稳定锁、切换日志）由保留路径保护拒绝。
    for (const reserved of [`${root}.umcm.lock`, `${root}.umcm-switch.json`]) {
      assert.throws(
        () => createBackup({ dataRoot: root, outDir: reserved }),
        (err: unknown) => err instanceof UmcmError && err.detail === 'target_is_reserved_lock_path',
        `备份目标 ${reserved}`,
      );
      assert.throws(
        () => restoreBackup({ backupDir, intoDir: reserved, liveDataRoot: root }),
        (err: unknown) => err instanceof UmcmError && err.detail === 'target_is_reserved_lock_path',
        `恢复目标 ${reserved}`,
      );
    }
    // 数据根**之内**的旧锁路径由既有的重叠检查拒绝（先于保留路径保护触发）。
    assert.throws(
      () => createBackup({ dataRoot: root, outDir: join(root, 'umcm.lock') }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_target_inside_data_root',
    );
    assert.throws(
      () => restoreBackup({ backupDir, intoDir: join(root, 'umcm.lock'), liveDataRoot: root }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'restore_target_overlaps_data_root',
    );
    assert.equal(existsSync(`${root}.umcm.lock`), false, '不得创建稳定锁文件');
    assert.equal(existsSync(`${root}.umcm-switch.json`), false, '不得创建切换日志');
  } finally {
    cleanup(root, backupDir);
  }
});
