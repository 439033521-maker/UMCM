#!/usr/bin/env node
// S5-M2.1 迁移 006 与写入者兼容性实证（V1–V8）。
//
// 全部使用真实程序（不修改任何生产代码、不关闭外键、不伪造 ID）：
//   V1 冻结迁移 001–005 逐字节不变 + 006 内容约束
//   V2 用 M2 基线程序建立 schema004 库并写入真实记忆
//   V3 用最终程序把该库升级到 006（两列 + 三索引 + 版本标记 + 审计 meta）
//   V4 旧写入者阻断：M2 基线程序、上一轮 M2.1 候选程序（仅支持 005）打开 006 库写入必须被拒
//   V5 备份 → 校验 → 恢复到新目录 → 重新打开（schema 与数据保持）
//   V6 重复迁移：再次执行迁移不得新增列/索引，不得报错
//   V7 失败恢复：迁移中途失败必须整体回滚（不留半成品），排除故障后重试成功
//   V8 最低兼容版本：更高未知 min_writer_version 必须拒绝写入；候选程序写 005 库仍允许（正向对照）
//
// 用法：
//   node scripts/verify/verify-006.mjs --app <最终程序根> --old-m2 <M2 基线程序根> \
//        --old-candidate <上一轮候选程序根> --out <日志路径>
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i < 0 ? d : argv[i + 1]; };
const APP = resolve(arg('--app', join(here, '..', '..')));
const OLD_M2 = arg('--old-m2', '');
const OLD_CAND = arg('--old-candidate', '');
const outPath = resolve(arg('--out', join(process.cwd(), 'verify-006.log')));

const SRC = 'verify-src';
const CONV = 'conv-verify';
const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);

const FROZEN = {
  '001.sql': '5980e7ab41cef11517e361c578c9d28bb2d5d73878fc6858a2f8f8aafd195869',
  '002.sql': '54350b6707b07e78d40a803ff11dd51aae4f1fc35a755e988ea29e772034644c',
  '003.sql': 'cd942dd5d067b9233ceda9d6deda9d4089e7cd242644ccdd20caa0b0d075611b',
  '004.sql': '3149a743bea96de9e540f18afeb921c18c06d1b078db7e4b5b3bdc90ea067719',
  '005.sql': 'ac0989c9a47b0ebc694fdef2c317ddb5711e47ac222477f9336fa0e5d1bd9237',
};
const NEW_COLUMNS = ['returned_ms', 'tool_call_ref'];
const NEW_INDEXES = ['idx_mvs_memory_revision', 'idx_memories_asof', 'idx_recall_plans_tool_call'];

const lines = [];
let failures = 0;
function say(line) {
  console.log(line);
  lines.push(line);
}
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  say(`${ok ? 'PASS' : 'FAIL'} ${name}${detail.length > 0 ? ` ${detail}` : ''}`);
}
function section(title) {
  say(`== ${title} ==`);
}

function modulesOf(appRoot) {
  const req = createRequire(join(appRoot, 'package.json'));
  return {
    helpers: req(join(appRoot, 'dist/tests/helpers.js')),
    memory: req(join(appRoot, 'dist/src/core/memory.js')),
    contracts: req(join(appRoot, 'dist/src/contracts/memory.js')),
    events: req(join(appRoot, 'dist/src/contracts/events.js')),
    ingest: req(join(appRoot, 'dist/src/core/ingest.js')),
    migrate: req(join(appRoot, 'dist/src/core/migrate.js')),
    backup: req(join(appRoot, 'dist/src/runtime/backup.js')),
  };
}

/** 用指定程序在指定数据根写入一条真实事件 + 一条真实记忆（走生产写入路径）。 */
function writeOneMemory(appRoot, root, tag) {
  const m = modulesOf(appRoot);
  const c = m.helpers.openCore(root);
  try {
    c.store.registerSource({ sourceId: SRC, host: 'verify', profile: 'verify', version: '1', capabilities: {} });
    const r = m.ingest.ingestBatch(c.db, c.store, m.events.parseBatch(m.helpers.batch(SRC, CONV, [m.helpers.envelope(SRC, CONV, {
      eventKey: `${tag}-e1`, text: '我住在苏州', actor: 'human', kind: 'user_message', phase: 'visible', occurredAtMs: NOW,
    })])));
    const eventId = r.committed[0].eventId;
    const receipt = m.memory.applyMemoryUpdate(c.db, c.store, m.contracts.parseMemoryUpdateRequest({
      operationId: `${tag}-op1`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
      subjectKey: `${tag}-city`, kind: 'fact', text: '用户住在苏州', userAuthorized: true,
      evidenceRefs: [{ eventId, quote: '我住在苏州', role: 'direct' }],
    }), { owner: true, nowMs: NOW });
    return { eventId, memoryId: receipt.memoryId, revision: receipt.revision };
  } finally {
    c.close();
  }
}

function dbFile(root) {
  return join(root, 'state', 'umcm.sqlite');
}
function withRaw(root, fn) {
  const db = new DatabaseSync(dbFile(root));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
function metaOf(root, key) {
  return withRaw(root, (db) => db.prepare('SELECT value FROM meta WHERE key=?').get(key)?.value ?? null);
}
function scalar(root, sql, ...params) {
  return withRaw(root, (db) => {
    const row = db.prepare(sql).get(...params);
    return row === undefined ? null : Object.values(row)[0];
  });
}
function columnsOf(root, table) {
  return withRaw(root, (db) => db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name));
}
function indexExists(root, name) {
  return withRaw(root, (db) => db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(name) !== undefined);
}
function integrity(root) {
  return withRaw(root, (db) => db.prepare('PRAGMA integrity_check').get()?.integrity_check ?? 'unknown');
}
function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}
function openOrThrow(appRoot, root) {
  const c = modulesOf(appRoot).helpers.openCore(root);
  c.close();
}
function expectRejected(appRoot, root) {
  try {
    openOrThrow(appRoot, root);
    return { rejected: false, code: '', detail: 'no throw' };
  } catch (err) {
    return {
      rejected: true,
      code: String(err && err.code ? err.code : ''),
      detail: String(err && err.detail ? err.detail : err && err.message ? err.message : err),
    };
  }
}

// ---------------------------------------------------------------- V1
section('V1 冻结迁移 001–005 逐字节不变 + 006 内容约束');
for (const [name, expected] of Object.entries(FROZEN)) {
  const p = join(APP, 'migrations', name);
  const actual = sha256File(p);
  check(`migrations/${name}`, actual === expected, `sha256=${actual}`);
}
{
  const p = join(APP, 'migrations', '006.sql');
  const sha = sha256File(p);
  say(`INFO migrations/006.sql sha256=${sha} bytes=${statSync(p).size}`);
  const text = readFileSync(p, 'utf8');
  for (const col of NEW_COLUMNS) {
    check(`006 声明新增列 ${col}`, new RegExp(`ALTER TABLE\\s+\\w+\\s+ADD COLUMN\\s+${col}\\b`, 'i').test(text));
  }
  for (const idx of NEW_INDEXES) {
    check(`006 声明索引 ${idx}`, new RegExp(`CREATE INDEX IF NOT EXISTS\\s+${idx}\\b`, 'i').test(text));
  }
  check('006 不含破坏性语句', !/\b(DROP|DELETE FROM|UPDATE |PRAGMA foreign_keys\s*=\s*OFF|CREATE TABLE)\b/i.test(text));
}

// ---------------------------------------------------------------- V2
section('V2 用 M2 基线程序建立 schema004 库');
if (OLD_M2.length === 0 || OLD_CAND.length === 0) {
  check('必须提供 --old-m2 与 --old-candidate', false, '缺少基线程序根目录');
} else {
  const root2 = mkdtempSync(join(tmpdir(), 'umcm-verify-006-'));
  const w = writeOneMemory(OLD_M2, root2, 'm2');
  say(`INFO 数据根 ${root2} memoryId=${w.memoryId} revision=${w.revision}`);
  check('旧程序建库完成 schema_version=004', metaOf(root2, 'schema_version') === '004', `schema_version=${metaOf(root2, 'schema_version')}`);
  check('旧程序写入记忆 memories=1', Number(scalar(root2, 'SELECT COUNT(*) FROM memories')) === 1);

  // -------------------------------------------------------------- V3
  section('V3 用最终程序升级到 006');
  openOrThrow(APP, root2);
  const schemaAfter = metaOf(root2, 'schema_version');
  check('schema_version=006', schemaAfter === '006', `schema_version=${schemaAfter}`);
  const minWriter = metaOf(root2, 'min_writer_version');
  check('min_writer_version=2.0-r2.1-s5-m2.1-006', minWriter === '2.0-r2.1-s5-m2.1-006', `min_writer_version=${minWriter}`);
  const cols = columnsOf(root2, 'recall_plans');
  for (const col of NEW_COLUMNS) check(`recall_plans.${col} 已新增`, cols.includes(col), `columns=${cols.join(',')}`);
  for (const idx of NEW_INDEXES) check(`索引 ${idx} 已创建`, indexExists(root2, idx));
  check('迁移未产生 migration_issues', Number(scalar(root2, 'SELECT COUNT(*) FROM migration_issues')) === 0);
  const audit = metaOf(root2, 'schema_006_columns');
  check('审计 meta schema_006_columns 已写入', audit !== null && JSON.parse(audit).added.length === 2, `value=${audit}`);
  check('原有记忆未丢失', Number(scalar(root2, 'SELECT COUNT(*) FROM memories')) === 1);
  check('库完整性 ok', integrity(root2) === 'ok');

  // -------------------------------------------------------------- V4
  section('V4 旧写入者打开 006 库必须被拒绝');
  const r4a = expectRejected(OLD_M2, root2);
  check('M2 基线程序（≤004）写入被阻断', r4a.rejected && r4a.code === 'STORE_UNAVAILABLE', `${r4a.code}/${r4a.detail}`);
  const r4b = expectRejected(OLD_CAND, root2);
  check('上一轮候选程序（≤005）写入被阻断', r4b.rejected && r4b.code === 'STORE_UNAVAILABLE', `${r4b.code}/${r4b.detail}`);
  check('被拒后数据未被改动', Number(scalar(root2, 'SELECT COUNT(*) FROM memories')) === 1 && metaOf(root2, 'schema_version') === '006');

  // -------------------------------------------------------------- V5
  section('V5 备份 → 校验 → 恢复到新目录 → 重新打开');
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-verify-bk-'));
  const intoDir = mkdtempSync(join(tmpdir(), 'umcm-verify-rs-'));
  const bk = modulesOf(APP).backup;
  const report = bk.createBackup({ dataRoot: root2, outDir: backupDir, nowMs: NOW });
  check('备份完成', report.verified === true, `dir=${backupDir} blobs=${report.blobsCopied}`);
  const verify = bk.verifyBackup(backupDir);
  check('备份校验 ok', verify.ok === true, `problems=${JSON.stringify(verify.problems)}`);
  const restore = bk.restoreBackup({ backupDir, intoDir, liveDataRoot: root2, nowMs: NOW });
  check('恢复完成', restore.verified === true && restore.reviewRequired !== true, JSON.stringify({ switched: restore.switched, reviewRequired: restore.reviewRequired ?? false }));
  openOrThrow(APP, intoDir);
  check('恢复库 schema_version=006', metaOf(intoDir, 'schema_version') === '006', `schema_version=${metaOf(intoDir, 'schema_version')}`);
  check('恢复库记忆数保持', Number(scalar(intoDir, 'SELECT COUNT(*) FROM memories')) === 1);
  check('恢复库事件数保持', Number(scalar(intoDir, 'SELECT COUNT(*) FROM events')) === Number(scalar(root2, 'SELECT COUNT(*) FROM events')));
  for (const col of NEW_COLUMNS) check(`恢复库 recall_plans.${col} 存在`, columnsOf(intoDir, 'recall_plans').includes(col));

  // -------------------------------------------------------------- V6
  section('V6 重复迁移');
  {
    const m = modulesOf(APP);
    const c = m.helpers.openCore(root2);
    try {
      const result = m.migrate.migrate(c.db, join(APP, 'migrations'));
      check('再次迁移 applied=false', result.applied === false, `applied=${result.applied} schemaVersion=${result.schemaVersion}`);
    } finally {
      c.close();
    }
    const cols6 = columnsOf(root2, 'recall_plans');
    check('列集合未变', NEW_COLUMNS.every((x) => cols6.includes(x)) && cols6.filter((x) => NEW_COLUMNS.includes(x)).length === 2);
    check('索引集合未变', NEW_INDEXES.every((x) => indexExists(root2, x)));
    check('schema_version 仍为 006', metaOf(root2, 'schema_version') === '006');
    check('重复迁移未产生 migration_issues', Number(scalar(root2, 'SELECT COUNT(*) FROM migration_issues')) === 0);
  }

  // -------------------------------------------------------------- V7
  section('V7 失败恢复：迁移中途失败必须整体回滚');
  {
    const root7 = mkdtempSync(join(tmpdir(), 'umcm-verify-fail-'));
    writeOneMemory(OLD_CAND, root7, 'fail');
    check('失败样本库为 schema005', metaOf(root7, 'schema_version') === '005', `schema_version=${metaOf(root7, 'schema_version')}`);
    withRaw(root7, (db) => {
      db.exec(`CREATE TRIGGER verify_block_006 BEFORE UPDATE ON meta
                 WHEN NEW.key='schema_version' AND NEW.value='006'
                 BEGIN SELECT RAISE(ABORT,'verify-006: 模拟迁移中途失败'); END;`);
    });
    const r7 = expectRejected(APP, root7);
    check('迁移中途失败被抛出', r7.rejected, `${r7.code}/${r7.detail}`);
    check('失败后 schema_version 仍为 005', metaOf(root7, 'schema_version') === '005', `schema_version=${metaOf(root7, 'schema_version')}`);
    const cols7 = columnsOf(root7, 'recall_plans');
    check('失败后未留下半成品列', NEW_COLUMNS.every((x) => !cols7.includes(x)), `columns=${cols7.join(',')}`);
    check('失败后未留下半成品索引', NEW_INDEXES.every((x) => !indexExists(root7, x)));
    check('失败后库完整性 ok', integrity(root7) === 'ok');
    check('失败后原有数据完好', Number(scalar(root7, 'SELECT COUNT(*) FROM memories')) === 1);
    withRaw(root7, (db) => db.exec('DROP TRIGGER verify_block_006'));
    openOrThrow(APP, root7);
    check('排除故障后重试成功 schema_version=006', metaOf(root7, 'schema_version') === '006', `schema_version=${metaOf(root7, 'schema_version')}`);
    check('重试后两列已补齐', NEW_COLUMNS.every((x) => columnsOf(root7, 'recall_plans').includes(x)));
    check('重试后三索引已补齐', NEW_INDEXES.every((x) => indexExists(root7, x)));
  }

  // -------------------------------------------------------------- V8
  section('V8 最低兼容版本');
  {
    const root8 = mkdtempSync(join(tmpdir(), 'umcm-verify-minw-'));
    mkdirSync(join(root8, 'state'), { recursive: true });
    copyFileSync(dbFile(root2), join(root8, 'state', 'umcm.sqlite'));
    withRaw(root8, (db) => db.prepare("UPDATE meta SET value='9.9.9-unknown' WHERE key='min_writer_version'").run());
    const r8 = expectRejected(APP, root8);
    check('更高未知 min_writer_version 被拒绝', r8.rejected && r8.code === 'STORE_UNAVAILABLE' && r8.detail === 'writer_version_incompatible', `${r8.code}/${r8.detail}`);
    check('被拒后库未被降级标记', metaOf(root8, 'min_writer_version') === '9.9.9-unknown');

    const root8c = mkdtempSync(join(tmpdir(), 'umcm-verify-pos-'));
    writeOneMemory(OLD_CAND, root8c, 'pos');
    check('正向对照：候选程序写 005 库仍允许', metaOf(root8c, 'schema_version') === '005', `schema_version=${metaOf(root8c, 'schema_version')}`);
    const r8c = expectRejected(OLD_CAND, root8c);
    check('正向对照：候选程序可再次打开自身 005 库', r8c.rejected === false, `${r8c.code}/${r8c.detail}`);
  }
}

say(failures === 0 ? 'VERIFY_006_ALL_PASS' : `VERIFY_006_FAILURES=${failures}`);
writeFileSync(outPath, `${lines.join('\n')}\n`);
process.exit(failures === 0 ? 0 : 1);
