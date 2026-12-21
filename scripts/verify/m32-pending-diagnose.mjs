#!/usr/bin/env node
// S5-M3.2 A06：待确认版本一致性诊断/修复脚本（既有错误治理）。
// 用法（在 app 根目录、已构建 dist 后）：
//   node scripts/verify/m32-pending-diagnose.mjs --data-root <数据根> --scope global --scope-id '*' [--limit 200]
//   node scripts/verify/m32-pending-diagnose.mjs --data-root <数据根> --scope global --scope-id '*' --repair --confirm --backup-dir <备份目录>
// 纪律：默认只读预览；--repair 必须同时 --confirm 且 --backup-dir（先备份再修复）；
// 不可确定证明的问题只列 needsReview，不自动修改。
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(join(here, '..', '..'));
const require = createRequire(join(appRoot, 'package.json'));
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i < 0 ? d : argv[i + 1]; };
const has = (n) => argv.includes(n);

const dataRoot = arg('--data-root', '');
const scope = arg('--scope', '');
const scopeId = arg('--scope-id', '');
const limit = Number(arg('--limit', '200'));
if (!dataRoot || !scope || !scopeId) {
  console.error('usage: m32-pending-diagnose.mjs --data-root <dir> --scope <global|project|conversation> --scope-id <id> [--limit N] [--repair --confirm --backup-dir <dir>]');
  process.exit(2);
}
const repair = has('--repair');
if (repair && (!has('--confirm') || !arg('--backup-dir', ''))) {
  console.error('--repair 必须同时提供 --confirm 与 --backup-dir（先备份再修复）');
  process.exit(2);
}

const { DbAdapter } = require(join(appRoot, 'dist/src/core/db.js'));
const { migrate } = require(join(appRoot, 'dist/src/core/migrate.js'));
const { resolveConfig, pathsOf, ensureDirs } = require(join(appRoot, 'dist/src/runtime/config.js'));
const {
  previewPendingVersionRepair, repairPendingVersionConsistency,
} = require(join(appRoot, 'dist/src/core/evidence-append.js'));

if (repair) {
  const { createBackup } = require(join(appRoot, 'dist/src/runtime/backup.js'));
  const backup = createBackup({ dataRoot: resolve(dataRoot), outDir: resolve(arg('--backup-dir', '')) });
  console.log(JSON.stringify({ backup }, null, 2));
}

const cfg = resolveConfig({ dataRoot: resolve(dataRoot), port: 8799 });
const paths = pathsOf(cfg);
ensureDirs(paths);
const db = new DbAdapter(paths.dbFile);
try {
  db.applyPragmas();
  migrate(db, join(appRoot, 'migrations'));
  const opts = { scope, scopeId, limit };
  if (!repair) {
    console.log(JSON.stringify(previewPendingVersionRepair(db, opts), null, 2));
  } else {
    const report = repairPendingVersionConsistency(db, { ...opts, nowMs: Date.now(), confirm: true });
    console.log(JSON.stringify(report, null, 2));
    if (report.after.issues.some((i) => i.repairable)) process.exitCode = 1;
  }
} finally {
  db.close();
}
