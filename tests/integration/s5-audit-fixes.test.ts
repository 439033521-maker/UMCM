import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { createBackup, restoreBackup, verifyBackup } from '../../src/runtime/backup';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig, writeConfigFile } from '../../src/runtime/config';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 'audit-src';
const CONV = 'c1';
const CLI_ENTRY = join(__dirname, '..', '..', 'src', 'runtime', 'cli-main.js');
const MAIN_ENTRY = join(__dirname, '..', '..', 'src', 'runtime', 'main.js');
const SCRIPTS_DIR = join(__dirname, '..', '..', '..', 'scripts');
const PROJECT_ROOT = join(__dirname, '..', '..', '..');

/** 构造最小发行包布局（app/ 用符号链接指向工程目录，避免复制整个 dist）。 */
function makeReleaseDir(base: string): string {
  const rel = join(base, 'release');
  mkdirSync(join(rel, 'app'), { recursive: true });
  copyFileSync(join(SCRIPTS_DIR, 'install.sh'), join(rel, 'install.sh'));
  mkdirSync(join(rel, 'lib'), { recursive: true });
  copyFileSync(join(SCRIPTS_DIR, 'lib', 'umcm-common.sh'), join(rel, 'lib', 'umcm-common.sh'));
  copyFileSync(join(SCRIPTS_DIR, 'uninstall.sh'), join(rel, 'uninstall.sh'));
  copyFileSync(join(PROJECT_ROOT, 'package.json'), join(rel, 'app', 'package.json'));
  symlinkSync(join(PROJECT_ROOT, 'dist'), join(rel, 'app', 'dist'));
  symlinkSync(join(PROJECT_ROOT, 'migrations'), join(rel, 'app', 'migrations'));
  symlinkSync(join(PROJECT_ROOT, 'adapter'), join(rel, 'app', 'adapter'));
  return rel;
}

function seed(core: Core, text = '审计修复用例事件'): number {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'k1', text, actor: 'human' as const })])),
  );
  return r.committed[0].eventId as number;
}

function initDataRoot(root: string, port = 8799): { dbId: string; adapterToken: string; ownerToken: string } {
  const cfg = resolveConfig({ dataRoot: root, port });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  writeConfigFile(paths, cfg);
  const secrets = loadOrCreateSecrets(paths);
  const core = openCore(root);
  const dbId = core.store.dbId();
  core.close();
  return { dbId, adapterToken: secrets.adapterToken, ownerToken: secrets.ownerToken };
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

/* ------------------------------ P1-01 备份路径 ------------------------------ */

test('P1-01 备份输出目录等于数据根：拒绝，且原始数据完好', () => {
  const root = tempRoot('umcm-p101-same-');
  try {
    initDataRoot(root);
    const core = openCore(root);
    seed(core);
    core.close();
    const before = readFileSync(join(root, 'secrets.json'));
    assert.throws(
      () => createBackup({ dataRoot: root, outDir: root, force: true }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_target_is_data_root',
    );
    assert.equal(existsSync(join(root, 'state', 'umcm.sqlite')), true, '数据库不得被删除');
    assert.equal(readFileSync(join(root, 'secrets.json')).equals(before), true, '凭据不得被改动');
  } finally {
    removeRoot(root);
  }
});

test('P1-01 备份输出目录包含数据根（父目录）：拒绝，且原始数据完好', () => {
  const parent = tempRoot('umcm-p101-parent-');
  const root = join(parent, 'data');
  try {
    mkdirSync(root, { recursive: true });
    initDataRoot(root);
    assert.throws(
      () => createBackup({ dataRoot: root, outDir: parent, force: true }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_target_contains_data_root',
    );
    assert.equal(existsSync(join(root, 'state', 'umcm.sqlite')), true);
  } finally {
    removeRoot(parent);
  }
});

test('P1-01 符号链接别名指向数据根：拒绝，且原始数据完好', () => {
  const parent = tempRoot('umcm-p101-link-');
  const root = join(parent, 'data');
  try {
    mkdirSync(root, { recursive: true });
    initDataRoot(root);
    const alias = join(parent, 'alias');
    symlinkSync(root, alias);
    assert.throws(
      () => createBackup({ dataRoot: root, outDir: alias, force: true }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_target_is_data_root',
    );
    assert.equal(existsSync(join(root, 'state', 'umcm.sqlite')), true);
  } finally {
    removeRoot(parent);
  }
});

test('P1-01 数据根内非 backups 子目录：拒绝；合法 backups 子目录：允许', () => {
  const root = tempRoot('umcm-p101-inside-');
  try {
    initDataRoot(root);
    assert.throws(
      () => createBackup({ dataRoot: root, outDir: join(root, 'state') }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_target_inside_data_root',
    );
    const legal = join(root, 'backups', 'b1');
    const report = createBackup({ dataRoot: root, outDir: legal });
    assert.equal(report.verified, true);
    assert.equal(existsSync(join(legal, 'manifest.json')), true);
  } finally {
    removeRoot(root);
  }
});

test('P1-01 --force 只覆盖可确认属于备份的目录，不递归删除任意非空目录', () => {
  const root = tempRoot('umcm-p101-force-');
  const other = tempRoot('umcm-p101-other-');
  try {
    initDataRoot(root);
    writeFileSync(join(other, 'important.txt'), 'keep me');
    assert.throws(
      () => createBackup({ dataRoot: root, outDir: other, force: true }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_force_target_not_backup',
    );
    assert.equal(existsSync(join(other, 'important.txt')), true, '非备份目录内容不得被删除');

    // 合法备份目录可被 --force 覆盖
    const legal = join(root, 'backups', 'b1');
    createBackup({ dataRoot: root, outDir: legal });
    const again = createBackup({ dataRoot: root, outDir: legal, force: true });
    assert.equal(again.verified, true);
  } finally {
    removeRoot(root);
    removeRoot(other);
  }
});

/* ------------------------------ P1-03 文件锁 ------------------------------ */

test('P1-03 直接调用内部命令（无锁父进程）被拒绝且不产生任何写入', () => {
  const root = tempRoot('umcm-p103-direct-');
  const out = join(root, '..', `direct-${Date.now()}`);
  try {
    initDataRoot(root);
    const r = spawnSync(process.execPath, [CLI_ENTRY, 'offline-backup', '--data-root', root, '--out', out], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.stderr, /独占文件锁/);
    assert.equal(existsSync(out), false, '不得创建备份目录');
  } finally {
    removeRoot(root);
    rmSync(out, { recursive: true, force: true });
  }
});

test('P1-03 其他进程持锁时直接调用内部命令仍被拒绝（不以探测冒充持锁）', async () => {
  const root = tempRoot('umcm-p103-held-');
  const out = join(root, '..', `held-${Date.now()}`);
  try {
    initDataRoot(root);
    const lockFile = join(root, 'umcm.lock');
    writeFileSync(lockFile, '');
    const holder = spawn('flock', ['-n', lockFile, 'sleep', '5'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 400));
    const r = spawnSync(process.execPath, [CLI_ENTRY, 'offline-backup', '--data-root', root, '--out', out], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(existsSync(out), false);
    holder.kill('SIGTERM');
  } finally {
    removeRoot(root);
    rmSync(out, { recursive: true, force: true });
  }
});

test('P1-03 公开 backup 仍在独占锁保护下成功执行', () => {
  const root = tempRoot('umcm-p103-public-');
  const out = join(root, '..', `public-${Date.now()}`);
  try {
    initDataRoot(root);
    const r = spawnSync(process.execPath, [CLI_ENTRY, 'backup', '--data-root', root, '--port', '8799', '--out', out], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(existsSync(join(out, 'manifest.json')), true);
  } finally {
    removeRoot(root);
    rmSync(out, { recursive: true, force: true });
  }
});

test('P1-03 restore --switch 后稳定锁与旧锁保持同一 inode（写者唯一，且不依赖硬链接）', () => {
  const root = tempRoot('umcm-p103-switch-');
  const backupDir = join(root, '..', `bk-switch-${Date.now()}`);
  const intoDir = join(root, '..', `into-switch-${Date.now()}`);
  const stableLock = `${root}.umcm.lock`;
  try {
    initDataRoot(root);
    const legacyLock = join(root, 'umcm.lock');
    writeFileSync(legacyLock, '');
    writeFileSync(stableLock, '');
    const legacyIno = statSync(legacyLock).ino;
    const stableIno = statSync(stableLock).ino;
    createBackup({ dataRoot: root, outDir: backupDir });
    const report = restoreBackup({
      backupDir,
      intoDir,
      liveDataRoot: root,
      switchDataRoot: true,
    });
    assert.equal(report.switched, true);
    const replaced = report.replacedDataRoot as string;
    // 权威锁在数据根之外，切换全程不被触碰（路径与 inode 都不变）。
    assert.equal(existsSync(stableLock), true);
    assert.equal(statSync(stableLock).ino, stableIno, '稳定锁不得被替换');
    // 旧锁文件用 rename 移回运行数据根：同一 inode，且旧数据根中不再有锁文件。
    assert.equal(existsSync(legacyLock), true, '旧锁文件必须回到运行数据根');
    assert.equal(statSync(legacyLock).ino, legacyIno, '旧锁必须保持同一 inode');
    assert.equal(existsSync(join(replaced, 'umcm.lock')), false);
    // 不得使用硬链接（Android 上硬链接返回 EACCES）。
    assert.equal(statSync(legacyLock).nlink, 1, '不得依赖硬链接');
    assert.equal(existsSync(`${root}.umcm-switch.json`), false, '切换完成后不得残留切换日志');
  } finally {
    removeRoot(root);
    rmSync(stableLock, { force: true });
    rmSync(`${root}.umcm-switch.json`, { force: true });
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
    for (const entry of readdirSync(join(root, '..'))) {
      if (entry.startsWith('umcm-p103-switch-') && entry.includes('.replaced-')) {
        rmSync(join(root, '..', entry), { recursive: true, force: true });
      }
    }
  }
});

/* ------------------------------ P1-04 可用性 ------------------------------ */

test('P1-04 同一实例恢复切换后保留凭据：start 成功且原适配器 token 仍可用', async () => {
  const root = tempRoot('umcm-p104-same-');
  const backupDir = join(root, '..', `bk-104-${Date.now()}`);
  const intoDir = join(root, '..', `into-104-${Date.now()}`);
  try {
    const ids = initDataRoot(root);
    // 第二轮审计：切换要求当前数据根确实存在独占锁文件（CLI 路径由 flock 建立）。
    writeFileSync(join(root, 'umcm.lock'), '');
    createBackup({ dataRoot: root, outDir: backupDir });
    const report = restoreBackup({ backupDir, intoDir, liveDataRoot: root, switchDataRoot: true });
    assert.equal(report.switched, true);
    assert.equal(report.controls.status, 'merged', '同一实例默认合并当前控制');
    assert.equal(existsSync(join(root, 'secrets.json')), true, '恢复后必须保留本地凭据');
    const secrets = JSON.parse(readFileSync(join(root, 'secrets.json'), 'utf8')) as { adapterToken: string };
    assert.equal(secrets.adapterToken, ids.adapterToken, '适配器 token 不得变化');

    const port = await freePort();
    // N01/A02：运行入口必须由嵌套 flock 包装（旧锁 + 稳定锁）启动，直接执行 main.js 会被拒绝（退出码 5）。
    const child = spawn(
      'flock',
      [
        '-n',
        '-E',
        '5',
        join(root, 'umcm.lock'),
        'flock',
        '-n',
        '-E',
        '5',
        `${root}.umcm.lock`,
        process.execPath,
        MAIN_ENTRY,
        '--data-root',
        root,
        '--port',
        String(port),
      ],
      // detached：flock 包装后必须按进程组清理，否则只杀 flock 会留下孤儿 node 进程。
      { stdio: 'ignore', detached: true },
    );
    try {
      let ready = false;
      for (let i = 0; i < 100 && !ready; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        try {
          const h = await fetch(`http://127.0.0.1:${port}/health`);
          ready = h.ok;
        } catch {
          /* 尚未就绪 */
        }
      }
      assert.equal(ready, true, '恢复后必须能直接启动');
      const st = await fetch(`http://127.0.0.1:${port}/v1/status`, {
        headers: { authorization: `Bearer ${ids.adapterToken}` },
      });
      assert.equal(st.status, 200, '原适配器 token 必须仍可用');
    } finally {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGTERM');
      } catch {
        /* 进程组已退出 */
      }
    }
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('P1-04 其他实例的备份：默认拒绝；显式确认后不混用身份与控制记录', () => {
  const live = tempRoot('umcm-p104-live-');
  const other = tempRoot('umcm-p104-other-');
  const backupDir = join(other, '..', `bk-foreign-${Date.now()}`);
  const intoDir = join(live, '..', `into-foreign-${Date.now()}`);
  try {
    initDataRoot(live);
    initDataRoot(other);
    createBackup({ dataRoot: other, outDir: backupDir });

    assert.throws(
      () => restoreBackup({ backupDir, intoDir, liveDataRoot: live }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'foreign_instance',
    );
    assert.equal(existsSync(intoDir), false);

    const report = restoreBackup({
      backupDir,
      intoDir,
      liveDataRoot: live,
      allowForeignInstance: true,
    });
    assert.equal(report.controls.status, 'not_merged', '其他实例默认不合并控制记录');
    assert.equal(existsSync(join(intoDir, 'secrets.json')), false, '不得把当前实例凭据写入其他实例的恢复副本');
  } finally {
    removeRoot(live);
    removeRoot(other);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('P1-04 mode 仅指定 --wake-lock 时必须真正保存', () => {
  const root = tempRoot('umcm-p104-mode-');
  try {
    initDataRoot(root);
    const r = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'mode', '--data-root', root, '--wake-lock', 'on'],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const raw = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(raw.wakeLock, true, 'wakeLock 必须写入 config.json');
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ P1-05 备份校验覆盖 ------------------------------ */

test('P1-05 manifest 缺少必需文件条目：校验必须失败', () => {
  const root = tempRoot('umcm-p105-missing-');
  const backupDir = join(root, '..', `bk-105a-${Date.now()}`);
  try {
    initDataRoot(root);
    createBackup({ dataRoot: root, outDir: backupDir });
    const manifestPath = join(backupDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files: { path: string }[] };
    manifest.files = manifest.files.filter((f) => f.path !== 'state/umcm.sqlite');
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const verify = verifyBackup(backupDir);
    assert.equal(verify.ok, false);
    assert.ok(verify.problems.some((p) => p.includes('未列出必需文件')), verify.problems.join('；'));
    assert.throws(
      () => restoreBackup({ backupDir, intoDir: join(root, '..', `into-105a-${Date.now()}`), liveDataRoot: root }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_invalid',
    );
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
  }
});

test('P1-05 manifest 重复条目、路径逃逸与未列出的多余文件：校验必须失败', () => {
  const root = tempRoot('umcm-p105-structure-');
  const backupDir = join(root, '..', `bk-105b-${Date.now()}`);
  try {
    initDataRoot(root);
    createBackup({ dataRoot: root, outDir: backupDir });
    const manifestPath = join(backupDir, 'manifest.json');
    const original = readFileSync(manifestPath, 'utf8');

    const dup = JSON.parse(original) as { files: unknown[] };
    dup.files.push(dup.files[0]);
    writeFileSync(manifestPath, JSON.stringify(dup));
    assert.ok(verifyBackup(backupDir).problems.some((p) => p.includes('路径重复')));

    const escape = JSON.parse(original) as { files: { path: string; sha256: string; bytes: number }[] };
    escape.files.push({ path: '../outside.txt', sha256: 'a'.repeat(64), bytes: 1 });
    writeFileSync(manifestPath, JSON.stringify(escape));
    assert.ok(verifyBackup(backupDir).problems.some((p) => p.includes('不安全') || p.includes('越界')));

    writeFileSync(manifestPath, original);
    writeFileSync(join(backupDir, 'extra.txt'), 'unlisted');
    assert.ok(verifyBackup(backupDir).problems.some((p) => p.includes('未列入 manifest')));
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
  }
});

test('P1-05 备份中的符号链接被拒绝', () => {
  const root = tempRoot('umcm-p105-link-');
  const backupDir = join(root, '..', `bk-105c-${Date.now()}`);
  try {
    initDataRoot(root);
    createBackup({ dataRoot: root, outDir: backupDir });
    symlinkSync('/etc/hostname', join(backupDir, 'link.txt'));
    const verify = verifyBackup(backupDir);
    assert.equal(verify.ok, false);
    assert.ok(verify.problems.some((p) => p.includes('符号链接')), verify.problems.join('；'));
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
  }
});

test('P1-05 附件内容哈希与文件名不符：校验必须失败', () => {
  const root = tempRoot('umcm-p105-blob-');
  const backupDir = join(root, '..', `bk-105d-${Date.now()}`);
  try {
    const cfg = resolveConfig({ dataRoot: root, port: 8799 });
    const paths = pathsOf(cfg);
    ensureDirs(paths);
    writeConfigFile(paths, cfg);
    loadOrCreateSecrets(paths);
    const core = openCore(root);
    const eventId = seed(core);
    const fakeHash = createHash('sha256').update('expected-content').digest('hex');
    core.db.run('INSERT INTO blobs(sha256,byte_len,mime,created_ms) VALUES(?,?,?,?)', fakeHash, 7, 'text/plain', Date.now());
    core.db.run(
      `INSERT INTO event_attachments(event_id,native_id,blob_hash,mime,byte_len,status) VALUES(?,?,?,?,?,'present')`,
      eventId,
      'a1',
      fakeHash,
      'text/plain',
      7,
    );
    core.close();
    const blobFile = join(paths.blobsDir, 'sha256', fakeHash.slice(0, 2), fakeHash);
    mkdirSync(join(blobFile, '..'), { recursive: true });
    writeFileSync(blobFile, 'expected-content');

    const report = createBackup({ dataRoot: root, outDir: backupDir });
    assert.equal(report.blobsCopied, 1);

    // 篡改备份中的附件内容（保持大小不变）
    const backupBlob = join(backupDir, 'archive', 'blobs', 'sha256', fakeHash.slice(0, 2), fakeHash);
    writeFileSync(backupBlob, 'TAMPERED');
    const verify = verifyBackup(backupDir);
    assert.equal(verify.ok, false);
    assert.ok(
      verify.problems.some((p) => p.includes('哈希不符') || p.includes('附件内容哈希')),
      verify.problems.join('；'),
    );
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
  }
});

test('P1-05 恢复失败只清理本次创建的临时恢复目录', () => {
  // Hotfix2 测试隔离：全部路径收在本用例唯一父目录内，断言只扫描该父目录，
  // 并行用例在共享临时目录创建的恢复目录不再被误计；无关目录不得被清理。
  const parent = tempRoot('umcm-p105-parent-');
  const root = join(parent, 'data');
  const backupDir = join(parent, 'backup');
  const intoDir = join(parent, 'into');
  const unrelated = join(parent, 'other.umcm-restore-unrelated');
  try {
    mkdirSync(root, { recursive: true });
    mkdirSync(unrelated, { recursive: true });
    writeFileSync(join(unrelated, 'keep.txt'), 'keep');
    initDataRoot(root);
    createBackup({ dataRoot: root, outDir: backupDir });
    const missingLive = join(parent, 'missing-live');
    assert.throws(
      () => restoreBackup({ backupDir, intoDir, liveDataRoot: missingLive }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'controls_unverified',
    );
    assert.equal(existsSync(intoDir), false, '不得留下恢复目录');
    const leftovers = readdirSync(parent).filter((n) => n.startsWith('into.umcm-restore-'));
    assert.equal(leftovers.length, 0, `不得留下本次临时恢复目录：${leftovers.join(',')}`);
    assert.equal(existsSync(join(unrelated, 'keep.txt')), true, '无关恢复目录不得被清理');
  } finally {
    removeRoot(parent);
  }
});

/* ------------------------------ P1-02 安装/卸载脚本 ------------------------------ */

test('P1-02 程序目录与数据目录重叠：安装与卸载都拒绝，且不删除任何文件', () => {
  const base = tempRoot('umcm-p102-overlap-');
  try {
    const prefix = join(base, 'prefix');
    const data = join(prefix, 'inner');
    mkdirSync(data, { recursive: true });
    writeFileSync(join(data, 'keep.txt'), 'keep');
    const rel = makeReleaseDir(base);
    const install = spawnSync('bash', [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--no-start'], {
      encoding: 'utf8',
    });
    assert.equal(install.status, 3, install.stdout + install.stderr);
    const uninstall = spawnSync('bash', [join(SCRIPTS_DIR, 'uninstall.sh'), '--prefix', prefix, '--data-root', data], {
      encoding: 'utf8',
    });
    assert.equal(uninstall.status, 3, uninstall.stdout + uninstall.stderr);
    assert.equal(existsSync(join(data, 'keep.txt')), true, '重叠时不得删除数据');
  } finally {
    removeRoot(base);
  }
});

test('P1-02 卸载 dry-run 不写盘、不删文件；其他实例的启动脚本不被删除', () => {
  const base = tempRoot('umcm-p102-dry-');
  const home = join(base, 'home');
  try {
    const prefix = join(base, 'prefix');
    const data = join(base, 'data');
    const rel = makeReleaseDir(base);
    const install = spawnSync(
      'bash',
      [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', '8799', '--no-start'],
      { encoding: 'utf8' },
    );
    assert.equal(install.status, 0, install.stdout + install.stderr);
    assert.equal(existsSync(join(prefix, '.umcm-install.json')), true, '必须写入安装标记');

    const bootDir = join(home, '.termux', 'boot');
    mkdirSync(bootDir, { recursive: true });
    const bootFile = join(bootDir, 'umcm-boot.sh');
    writeFileSync(bootFile, '#!/usr/bin/env bash\nexec node "/other/prefix/dist/src/runtime/cli-main.js" start\n');

    const before = readdirSync(prefix).sort();
    const dry = spawnSync(
      'bash',
      [join(rel, 'uninstall.sh'), '--prefix', prefix, '--data-root', data, '--dry-run'],
      { encoding: 'utf8', env: { ...process.env, HOME: home } },
    );
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.deepEqual(readdirSync(prefix).sort(), before, 'dry-run 不得改动程序目录');
    assert.equal(existsSync(join(data, 'secrets.json')), true, 'dry-run 不得删除数据');
    assert.equal(existsSync(bootFile), true, 'dry-run 不得删除启动脚本');

    const real = spawnSync('bash', [join(rel, 'uninstall.sh'), '--prefix', prefix, '--data-root', data], {
      encoding: 'utf8',
      env: { ...process.env, HOME: home },
    });
    assert.equal(real.status, 0, real.stdout + real.stderr);
    assert.equal(existsSync(prefix), false, '确认属于本安装的程序目录应被清理');
    assert.equal(existsSync(join(data, 'secrets.json')), true, '默认保留数据');
    assert.equal(existsSync(bootFile), true, '其他实例的启动脚本必须保留');
  } finally {
    removeRoot(base);
  }
});

test('P1-04 已安装 CLI 在不同工作目录下访问同一实例', () => {
  const base = tempRoot('umcm-p104-cwd-');
  const other = tempRoot('umcm-p104-cwd-other-');
  try {
    const prefix = join(base, 'prefix');
    const data = join(base, 'data');
    const rel = makeReleaseDir(base);
    const install = spawnSync(
      'bash',
      [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', '8799', '--no-start'],
      { encoding: 'utf8' },
    );
    assert.equal(install.status, 0, install.stdout + install.stderr);
    const r = spawnSync(join(prefix, 'bin', 'umcm'), ['init'], { encoding: 'utf8', cwd: other });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(data.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(existsSync(join(other, '.umcm-data')), false, '不得在当前工作目录创建数据根');
  } finally {
    removeRoot(base);
    removeRoot(other);
  }
});
