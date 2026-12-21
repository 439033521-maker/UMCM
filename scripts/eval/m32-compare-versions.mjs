#!/usr/bin/env node
// UMCM S5-M3.2 Q：版本对照包装脚本（复用 M3.1 compare-versions.mjs，不改旧脚本）。
//
// 映射（相对 umcm_m32 根，--root 可覆盖）：
//   final5 -> refs/final5/UMCM_S5_交付包/app
//   m3     -> refs/m3/UMCM_S5_交付包/app        （旧脚本内名为 m3orig，此处统一传 m3）
//   m31    -> refs/m31orig/UMCM_S5_交付包/app
//   m32    -> work/UMCM_S5_交付包/app           （施工树；冻结前禁止执行，须 --allow-m32）
//
// 用法：
//   node scripts/eval/m32-compare-versions.mjs --check
//   node scripts/eval/m32-compare-versions.mjs --dry-run [--trees final5,m3,m31,m32] \
//     [--split dev|holdout] [--sets 140,21,215,new,merge] [--out-dir <dir>] [--mark-final]
//   node scripts/eval/m32-compare-versions.mjs --trees final5,m3,m31 --split holdout --out-dir <dir>
//   # m32 模式仅协调者在算法冻结后加 --allow-m32 执行（Q 子任务未执行）
//
// 已知缺口（旧脚本硬编码，本包装不掩盖）：
//  1. sets 仅 140/21/215/new/merge；m32 新留出集（work_aux/m32-holdout）无 builder，
//     须协调者新增 set 或另写 runner 后才能跑，禁止把新集塞进 new 冒充。
//  2. new/merge/extract 数据取自旧脚本所在树的 scripts/eval/m31/*.json（HERE 相对），
//     与被测树无关；打包/迁移时须保证该目录存在。
//  3. provisional 仅对树名 m31 生效，m32 施工中结果不会自动标 provisional，
//     冻结前靠本包装 --allow-m32 门禁 + 报告人工标注。
//  4. renderMd 汇总表 set 列表、params.budgetBySet、NOW(2026-12-14) 均硬编码；
//     新增 set 须同步改旧脚本或另写汇总。
//  5. worker 强制加载 dist 的 helpers/ingest/memory/task/retrieve/context/identity
//     及 contracts；m32 若改这些 API 签名，旧框架会直接报错（candidates/merge 为可选）。
//  6. 事实写入 subjectKey=fact key、keywords=[]，不注入实体/别名注册信息；
//     实体消歧质量不能由此框架单独证明，须用实体专项场景另行验证。
//  7. fingerprint capabilities 只探 candidates/semantic/merge/evidence-append，
//     不含实体/embedding 模块；schema 靠正则读 dist migrate.js（007 可读）。
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url)); // work app/scripts/eval
const APP = resolve(HERE, '..', '..');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes(n);
const root = resolve(arg('--root', join(APP, '..', '..', '..'))); // umcm_m32
const trees = {
  final5: join(root, 'refs/final5/UMCM_S5_交付包/app'),
  m3: join(root, 'refs/m3/UMCM_S5_交付包/app'),
  m31: join(root, 'refs/m31orig/UMCM_S5_交付包/app'),
  m32: APP,
};
const order = arg('--trees', 'final5,m3,m31').split(',').filter(Boolean);
const split = arg('--split', 'dev');
const sets = arg('--sets', '140,21,215,new,merge');
const outDir = resolve(arg('--out-dir', join(root, 'evidence/m32q-compare')));
const KNOWN_SETS = ['140', '21', '215', 'new', 'merge'];

if (has('--check') || has('--dry-run')) {
  const check = {
    root, compareScript: join(APP, 'scripts/eval/m31/compare-versions.mjs'),
    compareScriptExists: existsSync(join(APP, 'scripts/eval/m31/compare-versions.mjs')),
    trees: Object.fromEntries(Object.entries(trees).map(([k, v]) => [k, {
      app: v, distRetrieve: existsSync(join(v, 'dist/src/core/retrieve.js')),
      distMerge: existsSync(join(v, 'dist/src/core/merge.js')),
    }])),
    knownSets: KNOWN_SETS,
    requestedSets: sets.split(','),
    unknownSets: sets.split(',').filter((s) => !KNOWN_SETS.includes(s)),
    m32Gate: order.includes('m32') && !has('--allow-m32')
      ? 'BLOCKED: m32 模式须冻结后由协调者加 --allow-m32' : 'ok',
  };
  console.log(JSON.stringify(check, null, 2));
  if (has('--check')) process.exit(check.compareScriptExists && !check.unknownSets.length ? 0 : 1);
}
if (!['dev', 'holdout'].includes(split)) { console.error(`--split must be dev|holdout`); process.exit(2); }
for (const s of sets.split(',')) {
  if (!KNOWN_SETS.includes(s)) { console.error(`unknown set ${s}; known=${KNOWN_SETS.join(',')}（新留出集无 builder，见脚本头缺口1）`); process.exit(2); }
}
for (const name of order) {
  if (!trees[name]) { console.error(`unknown tree ${name}`); process.exit(2); }
  if (!existsSync(join(trees[name], 'dist/src/core/retrieve.js'))) {
    console.error(`tree ${name} dist missing: ${trees[name]}`); process.exit(2);
  }
}
if (order.includes('m32') && !has('--allow-m32') && !has('--dry-run')) {
  console.error('BLOCKED: m32 模式冻结前禁止执行；协调者冻结后加 --allow-m32。');
  process.exit(3);
}
const cmd = [
  join(APP, 'scripts/eval/m31/compare-versions.mjs'),
  '--split', split, '--sets', sets, '--trees', order.join(','),
  ...order.flatMap((name) => ['--tree', `${name}=${trees[name]}`]),
  '--out-dir', outDir, ...(has('--mark-final') ? ['--mark-final'] : []),
];
console.log(JSON.stringify({ command: [process.execPath, ...cmd] }, null, 2));
if (has('--dry-run')) process.exit(0);
const r = spawnSync(process.execPath, cmd, { stdio: 'inherit', env: { ...process.env, TZ: 'Asia/Shanghai' } });
process.exit(r.status ?? 1);
