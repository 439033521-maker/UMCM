#!/usr/bin/env node
// UMCM 首版 RC 发布包复验（对打包产物 ZIP 实际执行，不是对工作树）。
//
// 产物合同（与 scripts/package.sh 一致，ZIP 根即包根，无外层目录）：
//   UMCM-rc-delivery.zip  app/ + SHA256SUMS.txt
//   UMCM-rc-termux.zip    install.sh/upgrade.sh/uninstall.sh + lib/umcm-common.sh
//                         + app/ + SHA256SUMS.txt
//   UMCM-rc-plugin.zip    adapter/dsh-go 内容 + LICENSE/NOTICE + SHA256SUMS.txt
//   UMCM-rc-skill.zip     umcm-memory-management/ + LICENSE + SHA256SUMS.txt
//   同目录外部清单 SHA256SUMS.txt（四个 ZIP 的 SHA-256）
//
//   P1 外部 SHA-256 与 SHA256SUMS.txt 一致
//   P2 CRC：unzip -t 全量校验
//   P3 解包后内部 SHA256SUMS.txt 全量哈希校验（且不自引用）
//   P4 清单覆盖：磁盘文件集合 == 清单集合（不多不少）
//   P5 公共文件同源：delivery app/ ↔ termux app/、termux 根脚本 ↔ app/scripts/、
//      plugin 包根 ↔ app/adapter/dsh-go、skill 包 ↔ app/skill/umcm-memory-management
//   P6 可执行位：包内脚本 0755（含 ZIP 内记录的权限位）
//   P7 SQL fixture：用解包后的 delivery 包实际执行
//   P8 schema008：dist SCHEMA_VERSION/MIN_WRITER、migrations 001–008、
//      m007+m006 迁移套件用解包后的 dist 实际执行
//   P9 版本/布局一致性：产品/适配器/插件版本、README 标识、许可证与文档齐全、
//      Termux 包根布局
//   P10 零 npm 运行时依赖、包内无 node_modules/.git
//
// 用法：node scripts/verify/verify-package.mjs --dir <含四个 ZIP 与 SHA256SUMS.txt 的目录> --out <日志>
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i < 0 ? d : argv[i + 1]; };
const dir = resolve(arg('--dir', process.cwd()));
const outPath = resolve(arg('--out', join(process.cwd(), 'verify-package.log')));

const ZIPS = {
  delivery: 'UMCM-rc-delivery.zip',
  termux: 'UMCM-rc-termux.zip',
  plugin: 'UMCM-rc-plugin.zip',
  skill: 'UMCM-rc-skill.zip',
};

const lines = [];
let failures = 0;
function say(line) { console.log(line); lines.push(line); }
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  say(`${ok ? 'PASS' : 'FAIL'} ${name}${detail.length > 0 ? ` ${detail}` : ''}`);
}
function section(t) { say(`== ${t} ==`); }
function sha256File(p) { return createHash('sha256').update(readFileSync(p)).digest('hex'); }
function walk(root) {
  const out = [];
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const ent of readdirSync(cur, { withFileTypes: true })) {
      const p = join(cur, ent.name);
      if (ent.isDirectory()) stack.push(p);
      else if (ent.isFile()) out.push(relative(root, p).split('\\').join('/'));
    }
  }
  return out.sort();
}
function tail(text, n = 3) {
  return String(text ?? '').trim().split('\n').slice(-n).join(' | ');
}
function finish() {
  say(failures === 0 ? 'VERIFY_PACKAGE_ALL_PASS' : `VERIFY_PACKAGE_FAILURES=${failures}`);
  writeFileSync(outPath, `${lines.join('\n')}\n`);
  process.exit(failures === 0 ? 0 : 1);
}

// ---------------------------------------------------------------- P1
section('P1 外部 SHA-256');
const externalPath = join(dir, 'SHA256SUMS.txt');
const external = new Map();
if (!existsSync(externalPath)) {
  check('外部清单 SHA256SUMS.txt 存在', false, externalPath);
} else {
  for (const line of readFileSync(externalPath, 'utf8').trim().split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m !== null) external.set(m[2].trim(), m[1]);
  }
}
const present = {};
for (const [key, name] of Object.entries(ZIPS)) {
  const p = join(dir, name);
  present[key] = existsSync(p);
  if (!present[key]) { check(`存在 ${name}`, false, '文件缺失'); continue; }
  const actual = sha256File(p);
  check(`外部 SHA-256 ${name}`, external.get(name) === actual, `expected=${external.get(name) ?? '未登记'} actual=${actual} bytes=${statSync(p).size}`);
}

// ---------------------------------------------------------------- P2
section('P2 CRC 全量校验');
for (const [key, name] of Object.entries(ZIPS)) {
  if (!present[key]) { check(`CRC ${name}`, false, '文件缺失，跳过'); continue; }
  const r = spawnSync('unzip', ['-t', join(dir, name)], { encoding: 'utf8' });
  check(`CRC ${name}`, r.status === 0, tail(r.stdout, 1));
}
if (!Object.values(present).every(Boolean)) {
  say('产物不齐：后续解包校验无法执行');
  finish();
}

// ---------------------------------------------------------------- 解包
// ZIP 根即包根：每包解到独立目录，避免根文件互相覆盖。
const work = mkdtempSync(join(tmpdir(), 'umcm-verify-pkg-'));
const roots = {};
for (const [key, name] of Object.entries(ZIPS)) {
  roots[key] = join(work, key);
  mkdirSync(roots[key], { recursive: true });
  execFileSync('unzip', ['-q', join(dir, name), '-d', roots[key]]);
}

// ---------------------------------------------------------------- P3/P4
section('P3 内部 SHA-256 清单校验 + P4 清单覆盖');
for (const [key, root] of Object.entries(roots)) {
  const manifestPath = join(root, 'SHA256SUMS.txt');
  if (!existsSync(manifestPath)) { check(`${key} 内部清单存在`, false, manifestPath); continue; }
  const listed = [];
  const hashes = new Map();
  for (const line of readFileSync(manifestPath, 'utf8').trim().split('\n')) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m !== null) {
      const rel = m[2].trim().replace(/^\.\//, '');
      listed.push(rel);
      hashes.set(rel, m[1]);
    }
  }
  check(`${key} 内部清单不自引用`, !listed.includes('SHA256SUMS.txt'));
  const dup = listed.filter((f, i) => listed.indexOf(f) !== i);
  check(`${key} 内部清单无重复条目`, dup.length === 0, `重复=${JSON.stringify(dup.slice(0, 3))}`);
  const r = spawnSync('sha256sum', ['-c', 'SHA256SUMS.txt'], { cwd: root, encoding: 'utf8' });
  check(`${key} 内部清单哈希校验`, r.status === 0, `条目=${listed.length} ${tail(r.stdout, 1)}`);
  const onDisk = walk(root).filter((f) => f !== 'SHA256SUMS.txt');
  const listedSet = new Set(listed);
  const onDiskSet = new Set(onDisk);
  const missing = onDisk.filter((f) => !listedSet.has(f));
  const extra = listed.filter((f) => !onDiskSet.has(f));
  check(`${key} 清单覆盖（不多不少）`, missing.length === 0 && extra.length === 0, `磁盘=${onDisk.length} 清单=${listed.length} 缺失=${JSON.stringify(missing.slice(0, 3))} 多余=${JSON.stringify(extra.slice(0, 3))}`);
}

// ---------------------------------------------------------------- P5
section('P5 公共文件同源');
function sameSource(label, a, b, onlyInAAllowed = [], onlyInBAllowed = []) {
  const fa = walk(a);
  const fb = walk(b);
  const setB = new Set(fb);
  const setA = new Set(fa);
  const common = fa.filter((f) => setB.has(f));
  const diff = common.filter((f) => sha256File(join(a, f)) !== sha256File(join(b, f)));
  const onlyA = fa.filter((f) => !setB.has(f));
  const onlyB = fb.filter((f) => !setA.has(f));
  const badOnlyA = onlyA.filter((f) => !onlyInAAllowed.includes(f));
  const badOnlyB = onlyB.filter((f) => !onlyInBAllowed.includes(f));
  check(`${label} 公共文件逐字节一致`, diff.length === 0 && badOnlyA.length === 0 && badOnlyB.length === 0,
    `公共=${common.length} 不一致=${JSON.stringify(diff.slice(0, 3))} 仅A异常=${JSON.stringify(badOnlyA.slice(0, 3))} 仅B异常=${JSON.stringify(badOnlyB.slice(0, 3))}`);
}
sameSource('delivery app/ ↔ termux app/', join(roots.delivery, 'app'), join(roots.termux, 'app'));
// Termux 根只映射 4 个脚本，逐文件核对同源（其余 app/scripts 不入 Termux 根）。
for (const [a, b] of [['install.sh', 'install.sh'], ['upgrade.sh', 'upgrade.sh'], ['uninstall.sh', 'uninstall.sh'], ['lib/umcm-common.sh', 'lib/umcm-common.sh']]) {
  const pa = join(roots.delivery, 'app', 'scripts', a);
  const pb = join(roots.termux, b);
  check(`Termux 根脚本同源 ${b}`, existsSync(pa) && existsSync(pb) && sha256File(pa) === sha256File(pb));
}
sameSource('delivery app/adapter/dsh-go ↔ plugin 包根', join(roots.delivery, 'app', 'adapter', 'dsh-go'), roots.plugin,
  [], ['LICENSE', 'NOTICE', 'SHA256SUMS.txt']);
sameSource('delivery app/skill/umcm-memory-management ↔ skill 包', join(roots.delivery, 'app', 'skill', 'umcm-memory-management'),
  join(roots.skill, 'umcm-memory-management'));

// ---------------------------------------------------------------- P6
section('P6 可执行位');
function modeOf(p) { return (statSync(p).mode & 0o777).toString(8); }
const appExec = ['scripts/install.sh', 'scripts/upgrade.sh', 'scripts/uninstall.sh', 'scripts/lib/umcm-common.sh', 'scripts/termux-boot/umcm-boot.sh', 'scripts/field/p01-resource.sh', 'scripts/field/p02-background.sh', 'scripts/field/p03-lifecycle.sh', 'scripts/field/p04-uninstall.sh', 'tests/lifecycle/h06-lifecycle.sh'];
const execTargets = [
  ['delivery 包', join(roots.delivery, 'app'), appExec],
  ['termux 包根', roots.termux, ['install.sh', 'upgrade.sh', 'uninstall.sh', 'lib/umcm-common.sh']],
  ['termux app/', join(roots.termux, 'app'), appExec],
];
for (const [label, root, files] of execTargets) {
  const bad = files.filter((f) => !existsSync(join(root, f)) || modeOf(join(root, f)) !== '755');
  check(`${label} 脚本 0755`, bad.length === 0, `检查=${files.length} 异常=${JSON.stringify(bad)}`);
}
const zipExec = {
  delivery: appExec.map((f) => `app/${f}`),
  termux: ['install.sh', 'upgrade.sh', 'uninstall.sh', 'lib/umcm-common.sh', ...appExec.map((f) => `app/${f}`)],
  plugin: [],
  skill: [],
};
for (const [key, name] of Object.entries(ZIPS)) {
  const r = spawnSync('unzip', ['-Z', join(dir, name)], { encoding: 'utf8' });
  const rows = new Map();
  for (const line of String(r.stdout).split('\n')) {
    const m = /^(\S+)\s+.*\s(\S+)$/.exec(line.trim());
    if (m !== null && !line.includes('Archive:')) rows.set(m[2], m[1]);
  }
  const want = zipExec[key];
  const bad = want.filter((f) => rows.get(f) !== '-rwxr-xr-x');
  check(`${key} ZIP 内记录的权限位`, bad.length === 0, `检查=${want.length} 异常=${JSON.stringify(bad.slice(0, 3))}`);
}

// ---------------------------------------------------------------- P7
section('P7 SQL fixture（解包后的 delivery 包实际执行）');
{
  const r = spawnSync('python3', ['fixtures/UMCM_V2_R2.1_schema_check.py'], { cwd: join(roots.delivery, 'app'), encoding: 'utf8' });
  check('SQL fixture 通过', r.status === 0 && /TOTAL \d+ PASS/.test(r.stdout), tail(r.stdout, 2));
}

// ---------------------------------------------------------------- P8
section('P8 schema008 与迁移套件（解包后的 dist 实际执行）');
{
  const appRoot = join(roots.delivery, 'app');
  const { createRequire } = await import('node:module');
  const req = createRequire(join(appRoot, 'package.json'));
  const migrate = req(join(appRoot, 'dist/src/core/migrate.js'));
  check('dist 内 SCHEMA_VERSION=008', migrate.SCHEMA_VERSION === '008', `SCHEMA_VERSION=${migrate.SCHEMA_VERSION}`);
  check('dist 内 MIN_WRITER_VERSION 与 008 匹配', String(migrate.MIN_WRITER_VERSION).endsWith('-008'), `MIN_WRITER_VERSION=${migrate.MIN_WRITER_VERSION}`);
  const migFiles = readdirSync(join(appRoot, 'migrations')).filter((f) => f.endsWith('.sql')).sort();
  check('migrations 恰为 001–008', migFiles.join(',') === '001.sql,002.sql,003.sql,004.sql,005.sql,006.sql,007.sql,008.sql', migFiles.join(','));
  const r = spawnSync(process.execPath, ['--test', 'dist/tests/integration/s5m32-m007-migration.test.js', 'dist/tests/integration/s5m21-m006-migration.test.js'], { cwd: appRoot, encoding: 'utf8' });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  const m = /(?:^|\n)(?:#|ℹ) pass (\d+)/.exec(out);
  const f = /(?:^|\n)(?:#|ℹ) fail (\d+)/.exec(out);
  check('m007+m006 迁移套件全绿', r.status === 0 && f !== null && f[1] === '0', `pass=${m ? m[1] : '?'} fail=${f ? f[1] : '?'}`);
}

// ---------------------------------------------------------------- P9
section('P9 版本与布局一致性');
{
  const appRoot = join(roots.delivery, 'app');
  const appVersion = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8')).version;
  const adapterVersion = JSON.parse(readFileSync(join(appRoot, 'adapter/dsh-go/package.json'), 'utf8')).version;
  const pluginVersion = JSON.parse(readFileSync(join(roots.plugin, 'package.json'), 'utf8')).version;
  const { createRequire } = await import('node:module');
  const req = createRequire(join(appRoot, 'package.json'));
  const versionMod = req(join(appRoot, 'dist/src/runtime/version.js'));
  check('产品版本 == 适配器版本', appVersion === adapterVersion, `app=${appVersion} adapter=${adapterVersion}`);
  check('插件包版本 == 适配器版本', pluginVersion === adapterVersion, `plugin=${pluginVersion}`);
  check('dist 内 PRODUCT_VERSION == 产品版本', versionMod.PRODUCT_VERSION === appVersion, `PRODUCT_VERSION=${versionMod.PRODUCT_VERSION} app=${appVersion}`);
  const readme = readFileSync(join(appRoot, 'README.md'), 'utf8');
  check('README 标题标明 UMCM', /^# UMCM/m.test(readme));
  check('README 标明产品版本与 schema008', readme.includes(appVersion) && readme.includes('schema008'), `version=${appVersion}`);
  const appDocs = ['LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'README.md',
    'docs/install.md', 'docs/architecture.md', 'docs/api.md', 'docs/adapter-guide.md'];
  for (const [label, root] of [['delivery app', appRoot], ['termux app', join(roots.termux, 'app')]]) {
    const missing = appDocs.filter((f) => !existsSync(join(root, f)));
    check(`${label} 许可证/文档齐全`, missing.length === 0, `检查=${appDocs.length} 缺失=${JSON.stringify(missing)}`);
  }
  check('plugin 包根 LICENSE/NOTICE 齐全', existsSync(join(roots.plugin, 'LICENSE')) && existsSync(join(roots.plugin, 'NOTICE')));
  check('skill 包 LICENSE 齐全', existsSync(join(roots.skill, 'LICENSE')) && existsSync(join(roots.skill, 'umcm-memory-management/SKILL.md')));
  const termuxRoot = ['install.sh', 'upgrade.sh', 'uninstall.sh', 'lib/umcm-common.sh', 'app/package.json',
    'app/dist/src/runtime/cli-main.js', 'app/migrations/001.sql', 'app/adapter/dsh-go/package.json'];
  const missingRoot = termuxRoot.filter((f) => !existsSync(join(roots.termux, f)));
  check('Termux 包根布局（根脚本 + app/ 兄弟目录）', missingRoot.length === 0, `缺失=${JSON.stringify(missingRoot)}`);
}

// ---------------------------------------------------------------- P10
section('P10 零 npm 运行时依赖');
{
  const appRoot = join(roots.delivery, 'app');
  const pkg = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8'));
  const deps = Object.keys(pkg.dependencies ?? {});
  check('package.json 无运行时依赖', deps.length === 0, `dependencies=${JSON.stringify(deps)}`);
  for (const [key, root] of Object.entries(roots)) {
    const bad = walk(root).filter((f) => f.split('/').includes('node_modules') || f.split('/').includes('.git'));
    check(`${key} 包内无 node_modules/.git`, bad.length === 0, `异常=${JSON.stringify(bad.slice(0, 3))}`);
  }
}

finish();
