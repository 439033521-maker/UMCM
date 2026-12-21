import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { batch, call, envelope, openCore, removeRoot, tempRoot } from '../helpers';
import { DbAdapter } from '../../src/core/db';
import {
  createBackup,
  readRootIdentity,
  recoverInterruptedSwitch,
  restoreBackup,
  switchJournalPath,
} from '../../src/runtime/backup';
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

type SwitchCtx = {
  root: string;
  backupDir: string;
  intoDir: string;
  replaced: string;
  originalDbId: string;
  expectedDbId: string;
};

function writeJournal(ctx: SwitchCtx, version = 2): string {
  const journalPath = switchJournalPath(ctx.root);
  const base = {
    liveRoot: ctx.root,
    intoDir: ctx.intoDir,
    replaced: ctx.replaced,
    stamp: Date.now(),
    createdAtMs: Date.now(),
  };
  const journal = version === 2 ? { version: 2, ...base, expectedDbId: ctx.expectedDbId, originalDbId: ctx.originalDbId } : { version: 1, ...base };
  writeFileSync(journalPath, JSON.stringify(journal, null, 2));
  return journalPath;
}

/** 构造「切换中断」现场：旧根已改名为 .replaced-，恢复副本未就位，切换日志存在。 */
function makeInterruptedSwitch(tag: string): SwitchCtx {
  const root = tempRoot(`umcm-n02-${tag}-`);
  const backupDir = join(root, '..', `n02-bk-${tag}-${Date.now()}`);
  const intoDir = join(root, '..', `n02-into-${tag}-${Date.now()}`);
  initDataRoot(root);
  createBackup({ dataRoot: root, outDir: backupDir });
  restoreBackup({ backupDir, intoDir, liveDataRoot: root });
  const originalDbId = readRootIdentity(root).dbId as string;
  const expectedDbId = readRootIdentity(intoDir).dbId as string;
  assert.notEqual(originalDbId, null, '运行数据根必须有可确认的数据库身份');
  assert.notEqual(expectedDbId, null, '恢复副本必须有可确认的数据库身份');
  const replaced = `${root}.replaced-${Date.now()}`;
  renameSync(root, replaced);
  const ctx: SwitchCtx = { root, backupDir, intoDir, replaced, originalDbId, expectedDbId };
  writeJournal(ctx);
  return ctx;
}

/* ---------------- N01 / A02：所有写入型运行入口必须真实持有 OS 独占锁 ---------------- */

test('N01-01 他进程持有两把独占锁时，直接执行 main.js 必须拒绝（退出码 5）且不写入', async () => {
  const root = tempRoot('umcm-n01-busy-');
  const port = await freePort();
  const holder = spawn(
    'flock',
    ['-n', join(root, 'umcm.lock'), 'flock', '-n', `${root}.umcm.lock`, 'sleep', '20'],
    { detached: true, stdio: 'ignore' },
  );
  try {
    initDataRoot(root);
    await new Promise((r) => setTimeout(r, 400));
    const r = spawnSync(process.execPath, [MAIN_ENTRY, '--data-root', root, '--port', String(port)], { encoding: 'utf8' });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.match(r.stderr, /未持有数据根的独占文件锁/);
    assert.equal(await health(port), false, '被拒绝的入口不得对外提供服务');
  } finally {
    try {
      if (holder.pid !== undefined) process.kill(-holder.pid, 'SIGKILL');
    } catch {
      /* 已退出 */
    }
    cleanup(root);
  }
});

test('N01-02 未持锁直接执行 main.js 必须拒绝（退出码 5）且不得创建数据根', () => {
  const root = join(tempRoot('umcm-n01-noroot-'), 'never-created');
  try {
    const r = spawnSync(process.execPath, [MAIN_ENTRY, '--data-root', root, '--port', '8799'], { encoding: 'utf8' });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(existsSync(root), false, '未持锁的入口不得创建数据根');
  } finally {
    cleanup(root);
  }
});

test('N01-03 未持锁直接执行 main.js 不得改动已有数据根（配置、凭据、数据库均不变）', () => {
  const root = tempRoot('umcm-n01-nowrite-');
  try {
    initDataRoot(root);
    const cfg = resolveConfig({ dataRoot: root, port: 8799 });
    const paths = pathsOf(cfg);
    const before = {
      secrets: require('node:fs').readFileSync(paths.secretsFile, 'utf8'),
      dbId: readRootIdentity(root).dbId,
    };
    const r = spawnSync(process.execPath, [MAIN_ENTRY, '--data-root', root, '--port', '8799'], { encoding: 'utf8' });
    assert.equal(r.status, 5, r.stdout + r.stderr);
    assert.equal(require('node:fs').readFileSync(paths.secretsFile, 'utf8'), before.secrets, '凭据不得被改写');
    assert.equal(readRootIdentity(root).dbId, before.dbId, '数据库身份不得改变');
  } finally {
    cleanup(root);
  }
});

/* ---------------- N02 / K01：恢复协调必须先于创建数据根，且不得凭目录存在判断成功 ---------------- */

test('N02-01 切换中断后执行公共 umcm init：不得初始化空数据库，必须前向完成切换', () => {
  const ctx = makeInterruptedSwitch('init');
  try {
    assert.equal(existsSync(ctx.root), false, '前置条件：运行数据根缺失');
    const r = spawnSync(process.execPath, [CLI_ENTRY, 'init', '--data-root', ctx.root], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(
      readRootIdentity(ctx.root).dbId,
      ctx.expectedDbId,
      'init 后运行数据根必须是恢复副本，不得是被重新初始化的空数据库',
    );
    assert.equal(existsSync(ctx.replaced), true, '旧数据根必须保留');
    assert.equal(existsSync(ctx.intoDir), false, '恢复副本应已就位为运行数据根');
    assert.equal(existsSync(switchJournalPath(ctx.root)), false, '切换完成后日志应删除');
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

test('N02-02 切换中断后执行公共 umcm start：先完成恢复再启动，身份为恢复副本', async () => {
  const ctx = makeInterruptedSwitch('start');
  const port = await freePort();
  try {
    const r = spawnSync(
      process.execPath,
      [CLI_ENTRY, 'start', '--data-root', ctx.root, '--port', String(port)],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readRootIdentity(ctx.root).dbId, ctx.expectedDbId, '运行数据根必须是恢复副本');
    assert.equal(existsSync(switchJournalPath(ctx.root)), false);
    assert.equal(await health(port), true, '恢复后 Core 应就绪');
  } finally {
    spawnSync(process.execPath, [CLI_ENTRY, 'stop', '--data-root', ctx.root, '--port', String(port)], { encoding: 'utf8' });
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

test('N02-03 数据根已存在但为空（被提前创建）时：拒绝自动恢复并保留全部材料', () => {
  const ctx = makeInterruptedSwitch('empty');
  try {
    mkdirSync(ctx.root, { recursive: true });
    assert.throws(
      () => recoverInterruptedSwitch(ctx.root),
      (err: unknown) => err instanceof UmcmError && err.detail === 'switch_recovery_identity_mismatch',
    );
    assert.equal(existsSync(switchJournalPath(ctx.root)), true, '切换日志必须保留');
    assert.equal(existsSync(ctx.replaced), true, '旧数据根必须保留');
    assert.equal(existsSync(ctx.intoDir), true, '恢复副本必须保留');
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

test('N02-04 缺少数据库身份信息的旧版切换日志：拒绝自动恢复（fail-closed）', () => {
  const ctx = makeInterruptedSwitch('v1');
  try {
    writeJournal(ctx, 1);
    assert.throws(
      () => recoverInterruptedSwitch(ctx.root),
      (err: unknown) => err instanceof UmcmError && err.detail === 'switch_journal_identity_missing',
    );
    assert.equal(existsSync(switchJournalPath(ctx.root)), true, '切换日志必须保留');
    assert.equal(existsSync(ctx.replaced), true, '旧数据根必须保留');
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

test('N02-05 切换日志已写但旧根从未改名：回滚并保留原数据根', () => {
  const root = tempRoot('umcm-n02-norename-');
  const backupDir = join(root, '..', `n02-bk-nr-${Date.now()}`);
  const intoDir = join(root, '..', `n02-into-nr-${Date.now()}`);
  try {
    initDataRoot(root);
    createBackup({ dataRoot: root, outDir: backupDir });
    restoreBackup({ backupDir, intoDir, liveDataRoot: root });
    const ctx: SwitchCtx = {
      root,
      backupDir,
      intoDir,
      replaced: `${root}.replaced-${Date.now()}`,
      originalDbId: readRootIdentity(root).dbId as string,
      expectedDbId: readRootIdentity(intoDir).dbId as string,
    };
    writeJournal(ctx);
    const rec = recoverInterruptedSwitch(root);
    assert.equal(rec.action, 'rolled_back');
    assert.equal(readRootIdentity(root).dbId, ctx.originalDbId, '运行数据根必须仍是原根');
    assert.equal(existsSync(switchJournalPath(root)), false, '日志应删除');
    assert.equal(existsSync(intoDir), true, '恢复副本保留供人工处理');
  } finally {
    cleanup(root, backupDir, intoDir, `${root}.replaced-${Date.now()}`);
  }
});

test('N02-06 恢复副本身份与日志不符时：拒绝自动恢复并保留全部材料', () => {
  const ctx = makeInterruptedSwitch('mismatch');
  try {
    // 把恢复副本的数据库身份改掉，模拟「目录存在但不是预期恢复副本」。
    const cfg = resolveConfig({ dataRoot: ctx.intoDir, port: 8799 });
    const paths = pathsOf(cfg);
    writeFileSync(join(paths.root, 'state', 'db_id'), 'tampered-identity');
    rmSync(paths.dbFile, { force: true });
    assert.throws(
      () => recoverInterruptedSwitch(ctx.root),
      (err: unknown) => err instanceof UmcmError && err.detail === 'switch_recovery_identity_mismatch',
    );
    assert.equal(existsSync(switchJournalPath(ctx.root)), true, '切换日志必须保留');
    assert.equal(existsSync(ctx.replaced), true, '旧数据根必须保留');
  } finally {
    cleanup(ctx.root, ctx.backupDir, ctx.intoDir, ctx.replaced);
  }
});

/* ---------------- A03：恢复旧备份必须合并物理删除 tombstone ---------------- */

test('A03 恢复旧备份必须合并物理删除 tombstone：已物理删除的事件不得复活、不可被再次摄入', async () => {
  const root = tempRoot('umcm-a03-');
  const port = await freePort();
  const backupDir = join(root, 'backups', `a03-${Date.now()}`);
  const intoDir = join(root, '..', `a03-into-${Date.now()}`);
  const SRC = 'a03-src';
  const CONV = 'a03-conv';
  const KEY = 'a03-key';
  const base = `http://127.0.0.1:${port}`;
  const cli = (args: string[]): ReturnType<typeof spawnSync> =>
    spawnSync(process.execPath, [CLI_ENTRY, ...args], { encoding: 'utf8' });
  try {
    assert.equal(cli(['init', '--data-root', root, '--port', String(port)]).status, 0);
    assert.equal(cli(['start', '--data-root', root, '--port', String(port)]).status, 0);
    assert.equal(await health(port), true);
    const secrets = JSON.parse(readFileSync(join(root, 'secrets.json'), 'utf8')) as { adapterToken: string };
    await call(base, secrets.adapterToken, 'POST', '/v1/sources/register', { sourceId: SRC, host: 'go', profile: 'p' });
    const ing = await call(
      base,
      secrets.adapterToken,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: KEY, text: 'A03 待物理删除内容' })]),
    );
    const eventId = ing.json.data.committed[0].eventId as number;
    assert.equal(cli(['stop', '--data-root', root, '--port', String(port)]).status, 0);

    // 备份时该事件仍然存在。
    createBackup({ dataRoot: root, outDir: backupDir });

    // 之后物理删除该事件（写入 erased_event_keys）。
    const er = cli(['erase-event', '--data-root', root, '--port', String(port), '--event-id', String(eventId)]);
    assert.equal(er.status, 0, String(er.stdout) + String(er.stderr));

    // 恢复旧备份（同一实例，合并当前控制与 tombstone）。
    restoreBackup({ backupDir, intoDir, liveDataRoot: root });

    const db = new DbAdapter(join(intoDir, 'state', 'umcm.sqlite'));
    try {
      const ev = db.get('SELECT id FROM events WHERE source_id=? AND conversation_id=? AND event_key=?', SRC, CONV, KEY);
      assert.equal(ev, undefined, '已物理删除的事件不得因恢复旧备份而复活');
      const tomb = db.get(
        'SELECT event_key FROM erased_event_keys WHERE source_id=? AND conversation_id=? AND event_key=?',
        SRC,
        CONV,
        KEY,
      );
      assert.notEqual(tomb, undefined, '物理删除 tombstone 必须合并进恢复副本');
    } finally {
      db.close();
    }
  } finally {
    cli(['stop', '--data-root', root, '--port', String(port)]);
    cleanup(root, intoDir);
  }
});

/* ---------------- A04：Core 回执必须携带数据库身份 ---------------- */

test('A04 Core 提交回执必须携带数据库身份 dbId（供适配器作废过期 eventId 映射）', async () => {
  const root = tempRoot('umcm-a04-');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const SRC = 'a04-src';
  const CONV = 'a04-conv';
  const cli = (args: string[]): ReturnType<typeof spawnSync> =>
    spawnSync(process.execPath, [CLI_ENTRY, ...args], { encoding: 'utf8' });
  try {
    assert.equal(cli(['init', '--data-root', root, '--port', String(port)]).status, 0);
    assert.equal(cli(['start', '--data-root', root, '--port', String(port)]).status, 0);
    assert.equal(await health(port), true);
    const secrets = JSON.parse(readFileSync(join(root, 'secrets.json'), 'utf8')) as { adapterToken: string };
    await call(base, secrets.adapterToken, 'POST', '/v1/sources/register', { sourceId: SRC, host: 'go', profile: 'p' });
    const ing = await call(
      base,
      secrets.adapterToken,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'a04-key', text: 'A04 身份回执' })]),
    );
    const dbId = readFileSync(join(root, 'state', 'db_id'), 'utf8').trim();
    assert.ok(dbId.length > 0, '数据根必须具备数据库身份');
    assert.equal(ing.json.data.dbId, dbId, '回执必须携带与 state/db_id 一致的数据库身份');
  } finally {
    cli(['stop', '--data-root', root, '--port', String(port)]);
    cleanup(root, join(root, '..', 'a04-none'));
  }
});
