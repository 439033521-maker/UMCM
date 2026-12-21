import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statfsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { versionInfo } from './version';

/**
 * S5 §11.1 安装前自检：Node、node:sqlite、FTS5、flock、文件权限、磁盘空间与本地端口。
 * 只探测，不修改系统、不杀进程、不申请 Root/PRoot/公网服务。
 */
export type PreflightCheck = { name: string; ok: boolean; detail: string; blocking: boolean };

export type PreflightReport = {
  ok: boolean;
  product: string;
  version: string;
  spec: string;
  node: string;
  platform: string;
  arch: string;
  checks: PreflightCheck[];
};

const MIN_FREE_BYTES = 64 * 1024 * 1024;

function probePortFree(port: number): Promise<{ free: boolean; detail: string }> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once('error', (err: NodeJS.ErrnoException) => {
      resolvePromise({
        free: false,
        detail: err.code === 'EADDRINUSE' ? `端口 ${port} 已被其他进程占用（未做任何处理）` : `端口探测失败：${err.code ?? 'unknown'}`,
      });
    });
    server.listen(port, '127.0.0.1', () => {
      server.close(() => resolvePromise({ free: true, detail: `127.0.0.1:${port} 可监听` }));
    });
  });
}

export async function runPreflight(opts: { dataRoot: string; port: number }): Promise<PreflightReport> {
  const checks: PreflightCheck[] = [];
  const add = (name: string, ok: boolean, detail: string, blocking = true): void => {
    checks.push({ name, ok, detail, blocking });
  };
  const v = versionInfo();

  const major = Number(process.versions.node.split('.')[0]);
  add('node_version', major >= 24, `Node ${process.version}（要求 >= 24）`);

  // node:sqlite
  let sqliteOk = false;
  let sqliteDetail = '';
  const probeDir = mkdtempSync(join(tmpdir(), 'umcm-preflight-'));
  try {
    const nodeRequire = createRequire(__filename);
    const { DatabaseSync } = nodeRequire('node:sqlite') as {
      DatabaseSync: new (p: string) => { exec: (sql: string) => void; close: () => void };
    };
    const db = new DatabaseSync(join(probeDir, 'probe.sqlite'));
    try {
      db.exec('CREATE VIRTUAL TABLE t USING fts5(x)');
      db.exec("INSERT INTO t(x) VALUES('副屏 金融市场 メモ')");
      sqliteOk = true;
      sqliteDetail = `node:sqlite 可用，SQLite ${process.versions.sqlite ?? 'unknown'}，FTS5 可用`;
    } finally {
      db.close();
    }
  } catch (err) {
    sqliteDetail = `node:sqlite 或 FTS5 不可用：${err instanceof Error ? err.message : String(err)}`;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  add('node_sqlite_fts5', sqliteOk, sqliteDetail);

  // flock
  const flockDir = mkdtempSync(join(tmpdir(), 'umcm-flock-'));
  const lockFile = join(flockDir, 'lock');
  const flock = spawnSync('flock', ['-n', '--version'], { encoding: 'utf8' });
  if (flock.error !== undefined || flock.status !== 0) {
    add('flock', false, '未找到可用的 flock（Termux 需安装 util-linux）');
  } else {
    writeFileSync(lockFile, '');
    const r = spawnSync('flock', ['-n', lockFile, 'true'], { encoding: 'utf8' });
    add('flock', r.status === 0, r.status === 0 ? `flock 可用（${(flock.stdout ?? '').trim() || 'util-linux'}）` : 'flock 无法加锁');
  }
  rmSync(flockDir, { recursive: true, force: true });

  // 目录与权限
  const root = resolve(opts.dataRoot);
  try {
    mkdirSync(root, { recursive: true });
    const probe = join(root, '.umcm-write-probe');
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
    add('data_root_writable', true, `数据根可写：${root}`);
  } catch (err) {
    add('data_root_writable', false, `数据根不可写：${err instanceof Error ? err.message : String(err)}`);
  }

  // 磁盘空间
  try {
    const st = statfsSync(existsSync(root) ? root : tmpdir());
    const free = Number(st.bavail) * Number(st.bsize);
    add('disk_space', free >= MIN_FREE_BYTES, `可用 ${free} 字节（要求 >= ${MIN_FREE_BYTES}）`, false);
  } catch {
    add('disk_space', false, '无法读取磁盘空间（不阻断安装）', false);
  }

  // 本地端口
  const port = await probePortFree(opts.port);
  add('local_port', port.free, port.detail, false);

  return {
    ok: checks.every((c) => c.ok || !c.blocking),
    product: v.product,
    version: v.version,
    spec: v.spec,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    checks,
  };
}
