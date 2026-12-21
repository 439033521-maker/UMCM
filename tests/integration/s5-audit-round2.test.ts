import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemorySearchRequest, parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { memorySearch } from '../../src/core/retrieve';
import { createBackup, restoreBackup, verifyBackup } from '../../src/runtime/backup';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig, writeConfigFile } from '../../src/runtime/config';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 'r2-src';
const CONV = 'c1';
const CLI_ENTRY = join(__dirname, '..', '..', 'src', 'runtime', 'cli-main.js');
const QUERY = '简体中文';

function seed(core: Core, text: string): number {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'k1', text, actor: 'human' as const })])),
  );
  return r.committed[0].eventId as number;
}

function createMemory(core: Core, eventId: number, subjectKey: string, text: string): string {
  const created = applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: `op-${subjectKey}`,
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey,
      kind: 'fact',
      text,
      evidenceRefs: [{ eventId, quote: text, role: 'direct' }],
      userAuthorized: true,
    }),
    { owner: true },
  );
  return created.memoryId as string;
}

function forgetMemory(core: Core, memoryId: string): void {
  const row = core.db.get<{ revision: number }>('SELECT revision FROM memories WHERE id=?', memoryId);
  applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: 'op-forget-r2',
      sourceId: SRC,
      action: 'forget',
      scope: 'global',
      scopeId: '*',
      targetId: memoryId,
      expectedRevision: row?.revision ?? 1,
      userAuthorized: true,
    }),
    { owner: true },
  );
}

function recallCount(root: string): number {
  const core = openCore(root);
  try {
    return memorySearch(core.db, parseMemorySearchRequest({ query: QUERY }), { management: false, store: core.store }).items.length;
  } finally {
    core.close();
  }
}

function initDataRoot(root: string): { dbId: string } {
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  writeConfigFile(paths, cfg);
  loadOrCreateSecrets(paths);
  const core = openCore(root);
  const dbId = core.store.dbId();
  core.close();
  return { dbId };
}

/* ---------------- 1. 路径包含判断（`..data` 不得被当作外部路径） ---------------- */

test('R2-01 数据根名为 `..data`、输出目录为其父目录：必须拒绝（此前会被放行并删除原数据）', () => {
  const parent = tempRoot('umcm-r2-dotdot-');
  const root = join(parent, '..data');
  try {
    mkdirSync(root, { recursive: true });
    initDataRoot(root);
    const core = openCore(root);
    seed(core, '路径包含判断回归');
    core.close();
    const before = readFileSync(join(root, 'secrets.json'));

    assert.throws(
      () => createBackup({ dataRoot: root, outDir: parent, force: true }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_target_contains_data_root',
    );
    assert.equal(existsSync(join(root, 'state', 'umcm.sqlite')), true, '数据库不得被删除');
    assert.equal(readFileSync(join(root, 'secrets.json')).equals(before), true, '凭据不得被删除或改动');
  } finally {
    removeRoot(parent);
  }
});

test('R2-01 `..data` 只在真正的父级路径段时才算向外：同级目录与 backups 子目录仍然可用', () => {
  const parent = tempRoot('umcm-r2-dotdot-ok-');
  const root = join(parent, '..data');
  try {
    mkdirSync(root, { recursive: true });
    initDataRoot(root);

    // 同级目录（不是数据根的祖先）→ 允许
    const sibling = join(parent, 'other');
    const report = createBackup({ dataRoot: root, outDir: sibling });
    assert.equal(report.verified, true);
    assert.equal(existsSync(join(sibling, 'manifest.json')), true);

    // <数据根>/backups/ 下的子目录 → 允许
    const legal = join(root, 'backups', 'b1');
    const report2 = createBackup({ dataRoot: root, outDir: legal });
    assert.equal(report2.verified, true);
  } finally {
    removeRoot(parent);
  }
});

test('R2-01 数据根内的 backups 容器目录本身不作为单个备份目标', () => {
  const root = tempRoot('umcm-r2-backups-dir-');
  try {
    initDataRoot(root);
    assert.throws(
      () => createBackup({ dataRoot: root, outDir: join(root, 'backups') }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_target_inside_data_root',
    );
  } finally {
    removeRoot(root);
  }
});

/* ---------------- 1b. 强制覆盖必须先完整校验 ---------------- */

test('R2-01 有效备份目录里多出 important.txt：--force 必须拒绝且不得删除该文件', () => {
  const root = tempRoot('umcm-r2-force-extra-');
  const out = join(root, '..', `r2-force-extra-${Date.now()}`);
  try {
    initDataRoot(root);
    createBackup({ dataRoot: root, outDir: out });
    const manifestBefore = readFileSync(join(out, 'manifest.json'), 'utf8');
    const keep = join(out, 'important.txt');
    writeFileSync(keep, 'keep me');

    assert.throws(
      () => createBackup({ dataRoot: root, outDir: out, force: true }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_force_target_not_verified',
    );
    assert.equal(existsSync(keep), true, '未列入 manifest 的文件不得被删除');
    assert.equal(readFileSync(keep, 'utf8'), 'keep me');
    assert.equal(readFileSync(join(out, 'manifest.json'), 'utf8'), manifestBefore, '原备份 manifest 不得被改动');
    assert.equal(existsSync(join(out, 'state', 'umcm.sqlite')), true, '原备份数据库不得被删除');
  } finally {
    removeRoot(root);
    rmSync(out, { recursive: true, force: true });
  }
});

test('R2-01 现有备份内容被篡改：--force 必须拒绝并保留旧备份', () => {
  const root = tempRoot('umcm-r2-force-tamper-');
  const out = join(root, '..', `r2-force-tamper-${Date.now()}`);
  try {
    initDataRoot(root);
    createBackup({ dataRoot: root, outDir: out });
    const dbFile = join(out, 'state', 'umcm.sqlite');
    const original = readFileSync(dbFile);
    writeFileSync(dbFile, Buffer.concat([original, Buffer.from('tamper')]));

    assert.throws(
      () => createBackup({ dataRoot: root, outDir: out, force: true }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_force_target_not_verified',
    );
    assert.equal(existsSync(dbFile), true, '旧备份必须保留');
  } finally {
    removeRoot(root);
    rmSync(out, { recursive: true, force: true });
  }
});

test('R2-01 新备份失败时保留旧备份（先完成并校验新备份，再替换）', () => {
  const root = tempRoot('umcm-r2-force-fail-');
  const out = join(root, '..', `r2-force-fail-${Date.now()}`);
  try {
    // 故意不生成 secrets.json，使 includeSecrets 的新备份在写入中途失败
    const cfg = resolveConfig({ dataRoot: root, port: 8799 });
    const paths = pathsOf(cfg);
    ensureDirs(paths);
    writeConfigFile(paths, cfg);
    const core = openCore(root);
    seed(core, '新备份失败时保留旧备份');
    core.close();

    createBackup({ dataRoot: root, outDir: out });
    const before = readFileSync(join(out, 'manifest.json'), 'utf8');

    assert.throws(
      () => createBackup({ dataRoot: root, outDir: out, force: true, includeSecrets: true }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'secrets_missing',
    );
    assert.equal(existsSync(out), true, '旧备份目录必须保留');
    assert.equal(readFileSync(join(out, 'manifest.json'), 'utf8'), before, '旧备份内容不得被改动');
    assert.equal(verifyBackup(out).ok, true, '旧备份仍然通过完整校验');
    const leftovers = readdirSync(join(root, '..')).filter((n) => n.includes('.umcm-staging-'));
    assert.equal(leftovers.length, 0, `不得留下临时备份目录：${leftovers.join(',')}`);
  } finally {
    removeRoot(root);
    rmSync(out, { recursive: true, force: true });
  }
});

test('R2-01 合法 --force：先在暂存目录完成并校验新备份，再替换旧备份', () => {
  const root = tempRoot('umcm-r2-force-ok-');
  const out = join(root, '..', `r2-force-ok-${Date.now()}`);
  try {
    initDataRoot(root);
    const first = createBackup({ dataRoot: root, outDir: out });
    const second = createBackup({ dataRoot: root, outDir: out, force: true });
    assert.equal(second.verified, true);
    assert.ok(second.manifest.createdAtMs >= first.manifest.createdAtMs);
    assert.equal(verifyBackup(out).ok, true);
    const base = out.split('/').pop() as string;
    const leftovers = readdirSync(join(root, '..')).filter(
      (n) => n.startsWith(base) && (n.includes('.umcm-staging-') || n.includes('.replaced-')),
    );
    assert.equal(leftovers.length, 0, `不得留下临时目录：${leftovers.join(',')}`);
  } finally {
    removeRoot(root);
    rmSync(out, { recursive: true, force: true });
  }
});

/* ---------------- 2. 独占锁 ---------------- */

test('R2-02 共享锁（flock -s）包装内部命令：必须拒绝且不产生写入', () => {
  const root = tempRoot('umcm-r2-shared-');
  const out = join(root, '..', `r2-shared-${Date.now()}`);
  try {
    initDataRoot(root);
    const r = spawnSync('flock', ['-s', '-n', join(root, 'umcm.lock'), process.execPath, CLI_ENTRY, 'offline-backup', '--data-root', root, '--out', out], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(existsSync(out), false, '共享锁下不得创建备份目录');
  } finally {
    removeRoot(root);
    rmSync(out, { recursive: true, force: true });
  }
});

test('R2-02 同时持有旧锁与稳定锁（嵌套 flock）包装内部命令：正常执行', () => {
  const root = tempRoot('umcm-r2-exclusive-');
  const out = join(root, '..', `r2-exclusive-${Date.now()}`);
  try {
    initDataRoot(root);
    const r = spawnSync(
      'flock',
      [
        '-n',
        join(root, 'umcm.lock'),
        'flock',
        '-n',
        `${root}.umcm.lock`,
        process.execPath,
        CLI_ENTRY,
        'offline-backup',
        '--data-root',
        root,
        '--out',
        out,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(existsSync(join(out, 'manifest.json')), true);
  } finally {
    removeRoot(root);
    rmSync(`${root}.umcm.lock`, { force: true });
    rmSync(out, { recursive: true, force: true });
  }
});

test('R2-02 其他进程持有独占锁时 umcm init 必须拒绝（不得返回 0）', async () => {
  const root = tempRoot('umcm-r2-init-locked-');
  try {
    mkdirSync(root, { recursive: true });
    const lockFile = join(root, 'umcm.lock');
    writeFileSync(lockFile, '');
    const holder = spawn('flock', ['-n', lockFile, 'sleep', '5'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 400));
    const r = spawnSync(process.execPath, [CLI_ENTRY, 'init', '--data-root', root, '--port', '8799'], { encoding: 'utf8' });
    assert.notEqual(r.status, 0, '持锁时 init 不得成功');
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(existsSync(join(root, 'secrets.json')), false, '不得写入凭据');
    holder.kill('SIGTERM');
  } finally {
    removeRoot(root);
  }
});

test('R2-02 锁空闲时 umcm init 正常完成；直接调用 offline-init 被拒绝', () => {
  const root = tempRoot('umcm-r2-init-ok-');
  try {
    const direct = spawnSync(process.execPath, [CLI_ENTRY, 'offline-init', '--data-root', root, '--port', '8799'], {
      encoding: 'utf8',
    });
    assert.equal(direct.status, 5, direct.stdout + direct.stderr);
    assert.equal(existsSync(join(root, 'secrets.json')), false, '直接调用内部命令不得写入');

    const ok = spawnSync(process.execPath, [CLI_ENTRY, 'init', '--data-root', root, '--port', '8799'], { encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(existsSync(join(root, 'secrets.json')), true);
  } finally {
    removeRoot(root);
  }
});

test('R2-02 其他进程持锁时 umcm mode 写入被拒绝', async () => {
  const root = tempRoot('umcm-r2-mode-locked-');
  try {
    initDataRoot(root);
    const lockFile = join(root, 'umcm.lock');
    writeFileSync(lockFile, '');
    const before = readFileSync(join(root, 'config.json'), 'utf8');
    const holder = spawn('flock', ['-n', lockFile, 'sleep', '5'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 400));
    const r = spawnSync(process.execPath, [CLI_ENTRY, 'mode', '--data-root', root, '--set', 'manual'], { encoding: 'utf8' });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(readFileSync(join(root, 'config.json'), 'utf8'), before, '配置不得被修改');
    holder.kill('SIGTERM');
  } finally {
    removeRoot(root);
  }
});

test('R2-02 切换不依赖数据根内的锁文件（Android 硬链接不可用时的兼容性）', () => {
  const root = tempRoot('umcm-r2-switch-nolock-');
  const backupDir = join(root, '..', `r2-bk-nolock-${Date.now()}`);
  const intoDir = join(root, '..', `r2-into-nolock-${Date.now()}`);
  try {
    initDataRoot(root);
    createBackup({ dataRoot: root, outDir: backupDir });
    const report = restoreBackup({ backupDir, intoDir, liveDataRoot: root, switchDataRoot: true });
    assert.equal(report.switched, true, '数据根内没有锁文件时也必须能完成切换');
    assert.equal(existsSync(join(root, 'umcm.lock')), false, '不得在数据根内创建或复制锁文件');
    assert.equal(existsSync(join(report.replacedDataRoot as string, 'umcm.lock')), false);
    assert.equal(existsSync(join(root, 'state', 'umcm.sqlite')), true, '切换后数据根必须可用');
    assert.equal(existsSync(`${root}.umcm-switch.json`), false, '切换完成后不得残留切换日志');
  } finally {
    removeRoot(root);
    rmSync(`${root}.umcm.lock`, { force: true });
    rmSync(`${root}.umcm-switch.json`, { force: true });
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
    for (const entry of readdirSync(join(root, '..'))) {
      if (entry.startsWith('umcm-r2-switch-nolock-') && entry.includes('.replaced-')) {
        rmSync(join(root, '..', entry), { recursive: true, force: true });
      }
    }
  }
});

test('R2-02 切换失败（恢复副本在另一文件系统）时回滚并保留原数据与恢复副本', (t) => {
  let shm: string | null = null;
  try {
    shm = mkdtempSync('/dev/shm/umcm-r2-xdev-');
  } catch {
    t.skip('当前环境没有 /dev/shm，跳过跨文件系统用例');
    return;
  }
  if (statSync(shm).dev === statSync(tmpdir()).dev) {
    rmSync(shm, { recursive: true, force: true });
    t.skip('/dev/shm 与临时目录在同一文件系统，无法构造切换失败');
    return;
  }
  const root = tempRoot('umcm-r2-xdev-root-');
  const backupDir = join(root, '..', `r2-bk-xdev-${Date.now()}`);
  const intoDir = join(shm, 'into');
  try {
    initDataRoot(root);
    const lockFile = join(root, 'umcm.lock');
    writeFileSync(lockFile, '');
    const lockIno = statSync(lockFile).ino;
    createBackup({ dataRoot: root, outDir: backupDir });

    assert.throws(
      () => restoreBackup({ backupDir, intoDir, liveDataRoot: root, switchDataRoot: true }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'restore_switch_failed',
    );
    assert.equal(existsSync(join(root, 'state', 'umcm.sqlite')), true, '原数据根必须完好（已回滚）');
    assert.equal(existsSync(join(root, 'secrets.json')), true, '原凭据必须完好');
    assert.equal(statSync(lockFile).ino, lockIno, '原锁文件不得被替换');
    assert.equal(existsSync(join(intoDir, 'state', 'umcm.sqlite')), true, '恢复副本保留在独立目录');
    assert.equal(existsSync(join(intoDir, 'umcm.lock')), false, '不得在恢复副本中复制锁文件');
    assert.equal(existsSync(`${root}.umcm-switch.json`), false, '回滚成功后不得残留切换日志');
  } finally {
    removeRoot(root);
    rmSync(`${root}.umcm.lock`, { force: true });
    rmSync(`${root}.umcm-switch.json`, { force: true });
    rmSync(backupDir, { recursive: true, force: true });
    if (shm !== null) rmSync(shm, { recursive: true, force: true });
    for (const entry of readdirSync(join(root, '..'))) {
      if (entry.startsWith('umcm-r2-xdev-root-') && entry.includes('.replaced-')) {
        rmSync(join(root, '..', entry), { recursive: true, force: true });
      }
    }
  }
});

/* ---------------- 3. 恢复与遗忘控制 ---------------- */

test('R2-03 同一实例恢复禁止用 --merge-live-controls false 绕过控制合并', () => {
  const root = tempRoot('umcm-r2-merge-required-');
  const backupDir = join(root, '..', `r2-bk-merge-${Date.now()}`);
  const intoDir = join(root, '..', `r2-into-merge-${Date.now()}`);
  try {
    const core = openCore(root);
    const eventId = seed(core, `用户要求始终用${QUERY}回答`);
    const memoryId = createMemory(core, eventId, 'pref_lang', `用户要求始终用${QUERY}回答`);
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir });

    const live = openCore(root);
    forgetMemory(live, memoryId);
    live.close();

    assert.throws(
      () => restoreBackup({ backupDir, intoDir, liveDataRoot: root, switchDataRoot: true, mergeLiveControls: false }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'live_controls_merge_required',
    );
    assert.equal(existsSync(intoDir), false, '拒绝时不得留下恢复目录');
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('R2-03 备份后遗忘，再恢复并切换：普通召回不得重新命中（真实 memorySearch）', () => {
  const root = tempRoot('umcm-r2-forget-switch-');
  const backupDir = join(root, '..', `r2-bk-forget-${Date.now()}`);
  const intoDir = join(root, '..', `r2-into-forget-${Date.now()}`);
  try {
    const core = openCore(root);
    const eventId = seed(core, `用户要求始终用${QUERY}回答`);
    const memoryId = createMemory(core, eventId, 'pref_lang', `用户要求始终用${QUERY}回答`);
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir });

    const live = openCore(root);
    forgetMemory(live, memoryId);
    live.close();
    assert.equal(recallCount(root), 0, '遗忘后当前数据根普通召回必须为 0');

    writeFileSync(join(root, 'umcm.lock'), '');
    const report = restoreBackup({ backupDir, intoDir, liveDataRoot: root, switchDataRoot: true });
    assert.equal(report.switched, true);
    assert.equal(report.controls.status, 'merged');
    assert.equal(report.reviewRequired, false);

    // 切换后的运行数据根：真实执行普通召回
    assert.equal(recallCount(root), 0, '恢复切换后已遗忘内容不得重新进入自动召回');
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
    for (const entry of readdirSync(join(root, '..'))) {
      if (entry.startsWith('umcm-r2-forget-switch-') && entry.includes('.replaced-')) {
        rmSync(join(root, '..', entry), { recursive: true, force: true });
      }
    }
  }
});

test('R2-03 无法充分核对控制记录（其他实例）：只允许独立待审核目录，不得切换', () => {
  const live = tempRoot('umcm-r2-foreign-live-');
  const other = tempRoot('umcm-r2-foreign-other-');
  const backupDir = join(other, '..', `r2-bk-foreign-${Date.now()}`);
  const intoDir = join(live, '..', `r2-into-foreign-${Date.now()}`);
  try {
    const { dbId } = initDataRoot(live);
    initDataRoot(other);
    createBackup({ dataRoot: other, outDir: backupDir });
    writeFileSync(join(live, 'umcm.lock'), '');

    const report = restoreBackup({
      backupDir,
      intoDir,
      liveDataRoot: live,
      allowForeignInstance: true,
      switchDataRoot: true,
    });
    assert.equal(report.switched, false, '控制记录未合并时不得切换为运行数据根');
    assert.equal(report.reviewRequired, true);
    assert.equal(report.controls.status, 'not_merged');
    assert.ok(report.warnings.some((w) => w.includes('已拒绝切换')), report.warnings.join('；'));
    assert.equal(existsSync(intoDir), true, '恢复副本必须保留在独立待审核目录');
    assert.equal(existsSync(join(live, 'state', 'umcm.sqlite')), true, '当前数据根不得被替换');
    const liveDb = openCore(live);
    assert.equal(liveDb.store.dbId(), dbId, '当前实例身份不得被替换');
    liveDb.close();
    const report2 = JSON.parse(readFileSync(join(intoDir, 'restore-report.json'), 'utf8')) as { reviewRequired?: boolean };
    assert.equal(report2.reviewRequired, true, '待审核目录的报告必须标记需要人工复核');
  } finally {
    removeRoot(live);
    removeRoot(other);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('R2-03 无法核对当前控制（no_live_controls）：即使显式接受也不得切换', () => {
  const root = tempRoot('umcm-r2-nolive-');
  const backupDir = join(root, '..', `r2-bk-nolive-${Date.now()}`);
  const intoDir = join(root, '..', `r2-into-nolive-${Date.now()}`);
  const missingLive = join(root, '..', `r2-missing-${Date.now()}`);
  try {
    initDataRoot(root);
    createBackup({ dataRoot: root, outDir: backupDir });

    const report = restoreBackup({
      backupDir,
      intoDir,
      liveDataRoot: missingLive,
      acceptUnverifiedControls: true,
      switchDataRoot: true,
    });
    assert.equal(report.controls.status, 'no_live_controls');
    assert.equal(report.switched, false);
    assert.equal(report.reviewRequired, true);
    assert.equal(existsSync(intoDir), true);
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});
