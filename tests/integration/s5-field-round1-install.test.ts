/**
 * S5 实机首轮缺陷修复：安装幂等与端口冲突回归（install.sh）。
 *
 * 覆盖：运行中重复安装对同版本同配置实例幂等返回；运行中版本不一致在写程序目录与安装标记之前拒绝；
 * 非 Core 进程占用端口时退出码 4 且不结束该进程；端口上是另一个 Core 实例时退出码 4。
 *
 * 声明：这里在云端 Linux 容器内执行，验证的是脚本与 Core 的真实交互，
 * 不代表 Android/Termux 实机行为；兼容性最终由 Go 实机复测裁决。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { tempRoot, removeRoot } from '../helpers';

const PROJECT_ROOT = join(__dirname, '..', '..', '..');
const SCRIPTS_DIR = join(PROJECT_ROOT, 'scripts');
const CLI = join(__dirname, '..', '..', 'src', 'runtime', 'cli-main.js');

/** 构造最小发行包布局（app/ 用符号链接指向工程目录，避免复制整个 dist）。 */
function makeReleaseDir(base: string, versionOverride?: string): string {
  const rel = join(base, 'release');
  mkdirSync(join(rel, 'app'), { recursive: true });
  copyFileSync(join(SCRIPTS_DIR, 'install.sh'), join(rel, 'install.sh'));
  mkdirSync(join(rel, 'lib'), { recursive: true });
  copyFileSync(join(SCRIPTS_DIR, 'lib', 'umcm-common.sh'), join(rel, 'lib', 'umcm-common.sh'));
  copyFileSync(join(PROJECT_ROOT, 'package.json'), join(rel, 'app', 'package.json'));
  if (versionOverride !== undefined) {
    const pkg = JSON.parse(readFileSync(join(rel, 'app', 'package.json'), 'utf8')) as Record<string, unknown>;
    pkg.version = versionOverride;
    writeFileSync(join(rel, 'app', 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
  }
  symlinkSync(join(PROJECT_ROOT, 'dist'), join(rel, 'app', 'dist'));
  symlinkSync(join(PROJECT_ROOT, 'migrations'), join(rel, 'app', 'migrations'));
  symlinkSync(join(PROJECT_ROOT, 'adapter'), join(rel, 'app', 'adapter'));
  // 发行包布局自检要求 app/dist/src/runtime/cli-main.js 与 app/adapter/dsh-go/package.json 存在
  mkdirSync(join(rel, 'app', 'dist', 'src', 'runtime'), { recursive: true });
  return rel;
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

async function healthOk(port: number, timeoutMs = 15_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      if (res.ok) return true;
    } catch {
      // 尚未就绪
    }
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
}

function listen(port: number): Promise<Server> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(port, '127.0.0.1', () => resolve(s));
  });
}

function closeServer(s: Server): Promise<void> {
  return new Promise((resolve) => s.close(() => resolve()));
}

test('F4-01 运行中重复安装（同版本同配置）幂等返回，安装标记与实例都不被改动', async () => {
  const base = tempRoot('umcm-f401-');
  const prefix = join(base, 'prefix');
  const data = join(base, 'data');
  const port = await freePort();
  const rel = makeReleaseDir(base);
  const installedCli = join(prefix, 'dist', 'src', 'runtime', 'cli-main.js');
  try {
    const first = spawnSync(
      'bash',
      [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', String(port), '--no-start'],
      { encoding: 'utf8' },
    );
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const markerBefore = readFileSync(join(prefix, '.umcm-install.json'), 'utf8');

    const start = spawnSync('node', [installedCli, 'start', '--data-root', data, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(start.status, 0, start.stdout + start.stderr);
    assert.equal(await healthOk(port), true, '实例应已启动');

    const second = spawnSync(
      'bash',
      [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', String(port)],
      { encoding: 'utf8' },
    );
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.match(second.stdout, /幂等/);
    assert.equal(readFileSync(join(prefix, '.umcm-install.json'), 'utf8'), markerBefore, '安装标记不得被重写');
    assert.equal(await healthOk(port), true, '幂等返回不得中断运行中的实例');
  } finally {
    spawnSync('node', [installedCli, 'stop', '--data-root', data, '--port', String(port)], { encoding: 'utf8' });
    removeRoot(base);
  }
});

test('F4-02 运行中版本不一致时在写程序目录与安装标记之前拒绝（退出码 7）', async () => {
  const base = tempRoot('umcm-f402-');
  const prefix = join(base, 'prefix');
  const data = join(base, 'data');
  const port = await freePort();
  const rel = makeReleaseDir(base);
  const relNext = makeReleaseDir(join(base, 'next'), '2.0.0-s5-next');
  const installedCli = join(prefix, 'dist', 'src', 'runtime', 'cli-main.js');
  try {
    const first = spawnSync(
      'bash',
      [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', String(port), '--no-start'],
      { encoding: 'utf8' },
    );
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const markerBefore = readFileSync(join(prefix, '.umcm-install.json'), 'utf8');
    const pkgBefore = readFileSync(join(prefix, 'package.json'), 'utf8');

    const start = spawnSync('node', [installedCli, 'start', '--data-root', data, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(start.status, 0, start.stdout + start.stderr);
    assert.equal(await healthOk(port), true);

    const upgrade = spawnSync(
      'bash',
      [join(relNext, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', String(port)],
      { encoding: 'utf8' },
    );
    assert.equal(upgrade.status, 7, upgrade.stdout + upgrade.stderr);
    assert.equal(readFileSync(join(prefix, '.umcm-install.json'), 'utf8'), markerBefore, '拒绝时不得改写安装标记');
    assert.equal(readFileSync(join(prefix, 'package.json'), 'utf8'), pkgBefore, '拒绝时不得覆盖程序目录');
    assert.equal(await healthOk(port), true, '拒绝时不得中断运行中的实例');
  } finally {
    spawnSync('node', [installedCli, 'stop', '--data-root', data, '--port', String(port)], { encoding: 'utf8' });
    removeRoot(base);
  }
});

test('F4-03 端口被非 Core 进程占用时退出码 4、不结束该进程、不写程序目录与安装标记', async () => {
  const base = tempRoot('umcm-f403-');
  const prefix = join(base, 'prefix');
  const data = join(base, 'data');
  const port = await freePort();
  const rel = makeReleaseDir(base);
  const blocker = await listen(port);
  try {
    const install = spawnSync(
      'bash',
      [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', String(port), '--no-start'],
      { encoding: 'utf8' },
    );
    assert.equal(install.status, 4, install.stdout + install.stderr);
    assert.match(install.stderr, /非 Core/);
    assert.match(install.stderr, /不会结束该进程/);
    assert.equal(blocker.listening, true, '不得结束占用端口的陌生进程');
    assert.equal(existsSync(join(prefix, '.umcm-install.json')), false, '拒绝时不得写安装标记');
    assert.equal(existsSync(join(prefix, 'dist')), false, '拒绝时不得写程序目录');
  } finally {
    await closeServer(blocker);
    removeRoot(base);
  }
});

test('F4-04 端口上是另一个 Core 实例时退出码 4，不写程序目录与安装标记', async () => {
  const base = tempRoot('umcm-f404-');
  const prefix = join(base, 'prefix');
  const data = join(base, 'data');
  const other = join(base, 'other-data');
  const port = await freePort();
  const rel = makeReleaseDir(base);
  try {
    const initOther = spawnSync('node', [CLI, 'init', '--data-root', other, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(initOther.status, 0, initOther.stdout + initOther.stderr);
    const startOther = spawnSync('node', [CLI, 'start', '--data-root', other, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(startOther.status, 0, startOther.stdout + startOther.stderr);
    assert.equal(await healthOk(port), true);

    const install = spawnSync(
      'bash',
      [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', String(port), '--no-start'],
      { encoding: 'utf8' },
    );
    assert.equal(install.status, 4, install.stdout + install.stderr);
    assert.match(install.stderr, /另一个 Core 实例/);
    assert.equal(existsSync(join(prefix, '.umcm-install.json')), false, '拒绝时不得写安装标记');
    assert.equal(existsSync(join(prefix, 'dist')), false, '拒绝时不得写程序目录');
    assert.equal(await healthOk(port), true, '不得中断占用端口的另一个实例');
  } finally {
    spawnSync('node', [CLI, 'stop', '--data-root', other, '--port', String(port)], { encoding: 'utf8' });
    removeRoot(base);
  }
});

test('F4-05 端口空闲时正常安装并写入安装标记（回归）', () => {
  const base = tempRoot('umcm-f405-');
  const prefix = join(base, 'prefix');
  const data = join(base, 'data');
  const rel = makeReleaseDir(base);
  try {
    const install = spawnSync(
      'bash',
      [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', '8799', '--no-start'],
      { encoding: 'utf8' },
    );
    assert.equal(install.status, 0, install.stdout + install.stderr);
    assert.equal(existsSync(join(prefix, '.umcm-install.json')), true, '必须写入安装标记');
    const marker = JSON.parse(readFileSync(join(prefix, '.umcm-install.json'), 'utf8')) as {
      product: string;
      installId: string;
      port: number;
    };
    assert.equal(marker.product, 'UMCM');
    assert.equal(typeof marker.installId, 'string');
    assert.equal(marker.port, 8799);
  } finally {
    removeRoot(base);
  }
});

test('A01-01 程序目录非空且不属于本产品时，安装必须拒绝且不改动该目录（不得补写归属标记）', async () => {
  const base = tempRoot('umcm-a01-');
  const prefix = join(base, 'prefix');
  const data = join(base, 'data');
  const port = await freePort();
  const rel = makeReleaseDir(base);
  try {
    mkdirSync(prefix, { recursive: true });
    writeFileSync(join(prefix, 'important.txt'), 'user data\n', 'utf8');
    const r = spawnSync(
      'bash',
      [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', String(port), '--no-start'],
      { encoding: 'utf8' },
    );
    assert.equal(r.status, 8, r.stdout + r.stderr);
    assert.match(r.stderr, /非空且不是本产品确认的安装目录/);
    assert.equal(readFileSync(join(prefix, 'important.txt'), 'utf8'), 'user data\n', '既有文件不得被改动');
    assert.equal(existsSync(join(prefix, '.umcm-install.json')), false, '不得给已有任意目录补写归属标记');
    assert.deepEqual(readdirSync(prefix), ['important.txt'], '不得写入任何其他文件');
  } finally {
    removeRoot(base);
  }
});

test('A01-02 合法安装可卸载且数据保留；安装标记不匹配时不得删除程序目录', async () => {
  const base = tempRoot('umcm-a01b-');
  const prefix = join(base, 'prefix');
  const data = join(base, 'data');
  const port = await freePort();
  const rel = makeReleaseDir(base);
  const markerPath = join(prefix, '.umcm-install.json');
  try {
    const install = spawnSync(
      'bash',
      [join(rel, 'install.sh'), '--prefix', prefix, '--data-root', data, '--port', String(port), '--no-start'],
      { encoding: 'utf8' },
    );
    assert.equal(install.status, 0, install.stdout + install.stderr);
    assert.equal(existsSync(markerPath), true, '合法安装应写入安装标记');

    // 篡改标记的 dataRoot：归属无法确认，默认卸载不得递归删除程序目录。
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
    marker.dataRoot = join(base, 'other-data');
    writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
    spawnSync(
      'bash',
      [join(SCRIPTS_DIR, 'uninstall.sh'), '--prefix', prefix, '--data-root', data, '--port', String(port)],
      { encoding: 'utf8' },
    );
    assert.equal(existsSync(prefix), true, '标记不匹配时不得删除程序目录');

    // 恢复标记后正常卸载：程序目录删除、数据根保留。
    marker.dataRoot = data;
    writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
    const un = spawnSync(
      'bash',
      [join(SCRIPTS_DIR, 'uninstall.sh'), '--prefix', prefix, '--data-root', data, '--port', String(port)],
      { encoding: 'utf8' },
    );
    assert.equal(un.status, 0, un.stdout + un.stderr);
    assert.equal(existsSync(prefix), false, '合法安装应可卸载');
    assert.equal(existsSync(data), true, '默认卸载必须保留数据根');
  } finally {
    removeRoot(base);
  }
});
