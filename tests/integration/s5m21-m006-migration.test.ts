// S5-M2.1 迁移006：最小范围补齐（recall_plans 两列 + 三个支撑索引）与版本兼容。
//
// 覆盖四条升级路径 + 可重复检查 + 冻结哈希：
//   1) 全新 006 安装；
//   2) 004 → 006；
//   3) 原始（冻结）005 → 006；
//   4) 已经使用「改版 005」的数据库 → 006（列与索引已存在，必须跳过 ADD COLUMN，不产生 duplicate column）；
//   5) 字段/索引已存在时的可重复检查（重复迁移、重复执行 006）；
//   6) 001–005 逐字节冻结；不支持的 schema 与更高的最低写入版本一律拒绝写入。
//
// 约束：不关闭外键、不删除约束、不降低断言、不伪造 ID；所有数据库都是临时文件，不触碰用户真实数据库。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DbAdapter } from '../../src/core/db';
import {
  migrate,
  execMigration006,
  SCHEMA_VERSION,
  PREVIOUS_SCHEMA_VERSIONS,
  MIN_WRITER_VERSION,
  MIN_WRITER_VERSION_005,
} from '../../src/core/migrate';
import { persistPlan, recordPlanStatus, getPlan } from '../../src/core/recall-ledger';
import { openCore, removeRoot, tempRoot, MIGRATIONS_DIR } from '../helpers';

/** 施工期落在 005.sql 的改版（上一轮工作树实际使用的文件），用于还原「改版 005 数据库」。 */
const LEGACY_MODIFIED_005 = join(__dirname, '..', '..', '..', 'tests', 'fixtures', 'legacy-modified-005.sql');
const LEGACY_MODIFIED_005_SHA256 = '93b2360fcc45efed7c2b6c77d84da2ffd2ef55e6b9e4931b36db14b308c6c7ce';

/** 001–005 冻结哈希：任何改动都必须在本测试失败，而不是悄悄进入发行包。 */
const FROZEN_MIGRATIONS: Record<string, string> = {
  '001.sql': '5980e7ab41cef11517e361c578c9d28bb2d5d73878fc6858a2f8f8aafd195869',
  '002.sql': '54350b6707b07e78d40a803ff11dd51aae4f1fc35a755e988ea29e772034644c',
  '003.sql': 'cd942dd5d067b9233ceda9d6deda9d4089e7cd242644ccdd20caa0b0d075611b',
  '004.sql': '3149a743bea96de9e540f18afeb921c18c06d1b078db7e4b5b3bdc90ea067719',
  '005.sql': 'ac0989c9a47b0ebc694fdef2c317ddb5711e47ac222477f9336fa0e5d1bd9237',
};

const SQL_006 = readFileSync(join(MIGRATIONS_DIR, '006.sql'), 'utf8');

function sha256Hex(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

function setSchema(db: DbAdapter, version: string): void {
  db.run("INSERT INTO meta(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", version);
}

function addColumnIfMissing(db: DbAdapter, table: string, column: string, definition: string): void {
  const cols = db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (cols.some((c) => c.name === column)) return;
  db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

type Target = '001' | '002' | '003' | '004' | '005';

/**
 * 用冻结 SQL 逐版本构建一个「真实处于 target」的数据库（空数据）。
 * 与 migrate() 的结构步骤保持一致；数据回填在空库上是空操作，不需要在这里复制。
 */
function buildDbAt(file: string, target: Target, opts: { modified005?: boolean } = {}): DbAdapter {
  const db = new DbAdapter(file);
  db.applyPragmas();
  db.exec(readFileSync(join(MIGRATIONS_DIR, '001.sql'), 'utf8'));
  db.transaction(() => {
    db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'schema_version', '001');
    db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'db_id', randomUUID());
    db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'restore_epoch', randomUUID());
    db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'memory_revision', '1');
    db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'config_version', '1');
    db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'created_ms', String(Date.now()));
  });
  if (target >= '002') {
    db.exec(readFileSync(join(MIGRATIONS_DIR, '002.sql'), 'utf8'));
    setSchema(db, '002');
  }
  if (target >= '003') {
    db.exec(readFileSync(join(MIGRATIONS_DIR, '003.sql'), 'utf8'));
    addColumnIfMissing(db, 'memories', 'control_generation', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'memory_controls', 'created_generation', 'INTEGER NOT NULL DEFAULT 0');
    addColumnIfMissing(db, 'memory_controls', 'released_generation', 'INTEGER');
    setSchema(db, '003');
  }
  if (target >= '004') {
    db.exec(readFileSync(join(MIGRATIONS_DIR, '004.sql'), 'utf8'));
    addColumnIfMissing(db, 'memory_controls', 'released_ms', 'INTEGER');
    addColumnIfMissing(db, 'memory_controls', 'lifecycle_note', 'TEXT');
    db.run("INSERT INTO meta(key,value) VALUES('control_generation','0') ON CONFLICT(key) DO UPDATE SET value='0'");
    setSchema(db, '004');
  }
  if (target >= '005') {
    const sql5 = opts.modified005 === true
      ? readFileSync(LEGACY_MODIFIED_005, 'utf8')
      : readFileSync(join(MIGRATIONS_DIR, '005.sql'), 'utf8');
    db.exec(sql5);
    setSchema(db, '005');
    // 上一正式 M2.1 发行包写入的最低程序版本标记。
    db.run(
      "INSERT INTO meta(key,value) VALUES('min_writer_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      MIN_WRITER_VERSION_005,
    );
  }
  return db;
}

function withDbAt(target: Target, opts: { modified005?: boolean }, fn: (db: DbAdapter, file: string) => void): void {
  const root = tempRoot('umcm-m006-');
  const file = join(root, 'umcm.sqlite');
  const db = buildDbAt(file, target, opts);
  try {
    fn(db, file);
  } finally {
    db.close();
    removeRoot(root);
  }
}

function columnNames(db: DbAdapter, table: string): string[] {
  return db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name);
}

function indexNames(db: DbAdapter): string[] {
  return db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index'").map((r) => r.name);
}

function schema006Columns(db: DbAdapter): { added: string[]; preexisting: string[] } {
  const raw = db.get<{ value: string }>("SELECT value FROM meta WHERE key='schema_006_columns'")?.value;
  assert.ok(raw !== undefined, '006 迁移必须留下列来源审计记录');
  return JSON.parse(raw) as { added: string[]; preexisting: string[] };
}

function assertSchema006(db: DbAdapter): void {
  assert.equal(db.get<{ value: string }>("SELECT value FROM meta WHERE key='schema_version'")?.value, '008'); // M4.2: 继续推进到 008
  const cols = columnNames(db, 'recall_plans');
  assert.ok(cols.includes('returned_ms'), 'recall_plans.returned_ms 必须存在');
  assert.ok(cols.includes('tool_call_ref'), 'recall_plans.tool_call_ref 必须存在');
  const idx = indexNames(db);
  for (const name of ['idx_mvs_memory_revision', 'idx_memories_asof', 'idx_recall_plans_tool_call']) {
    assert.ok(idx.includes(name), `索引 ${name} 必须存在`);
  }
  assert.equal(db.get<{ value: string }>("SELECT value FROM meta WHERE key='min_writer_version'")?.value, MIN_WRITER_VERSION);
  assert.deepEqual(db.all('PRAGMA foreign_key_check'), [], '不得存在外键违规');
  assert.equal(db.get<{ integrity_check: string }>('PRAGMA integrity_check')?.integrity_check, 'ok');
}

test('M006-01 迁移文件冻结：001–005 逐字节不变，改版 005 夹具与施工期文件一致', () => {
  for (const [name, expected] of Object.entries(FROZEN_MIGRATIONS)) {
    assert.equal(sha256Hex(readFileSync(join(MIGRATIONS_DIR, name))), expected, `${name} 与冻结哈希不一致`);
  }
  assert.equal(sha256Hex(readFileSync(LEGACY_MODIFIED_005)), LEGACY_MODIFIED_005_SHA256, '改版 005 夹具必须与施工期文件逐字节一致');
  assert.equal(SCHEMA_VERSION, '008');
  assert.deepEqual([...PREVIOUS_SCHEMA_VERSIONS], ['001', '002', '003', '004', '005', '006', '007']);
});

test('M006-02 全新安装直接得到 schema006（两列 + 三个索引）', () => {
  const c = openCore(tempRoot('umcm-m006-fresh-'));
  try {
    assertSchema006(c.db);
    const audit = schema006Columns(c.db);
    assert.deepEqual(audit.added.sort(), ['recall_plans.returned_ms', 'recall_plans.tool_call_ref']);
    assert.deepEqual(audit.preexisting, []);
  } finally {
    c.close();
    removeRoot(c.root);
  }
});

test('M006-03 004 → 006：跳过 005 之外不丢 005 的表，006 补齐两列与三个索引', () => {
  withDbAt('004', {}, (db) => {
    const result = migrate(db, MIGRATIONS_DIR);
    assert.equal(result.applied, true);
    assert.equal(result.schemaVersion, '008');
    assertSchema006(db);
    const tables = db
      .all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('memory_version_states','memory_version_links','memory_conflicts','provenance_edges','recall_plans','recall_plan_items','event_source_class','evidence_identity_map')",
      )
      .map((r) => r.name);
    assert.equal(tables.length, 8, '迁移005 的八张表必须全部存在');
    assert.deepEqual(schema006Columns(db).added.sort(), ['recall_plans.returned_ms', 'recall_plans.tool_call_ref']);
  });
});

test('M006-04 原始（冻结）005 → 006：只执行 006，不重复执行 005', () => {
  withDbAt('005', {}, (db) => {
    const before = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name).sort();
    const result = migrate(db, MIGRATIONS_DIR);
    assert.equal(result.applied, true);
    assertSchema006(db);
    const after = db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name).sort();
    assert.deepEqual(after.filter((t) => !before.includes(t)).sort(),
      ['consolidation_identities', 'entities', 'entity_aliases', 'entity_backfill_runs', 'entity_conflicts', 'entity_lifecycle_events', 'maintenance_queue', 'maintenance_runs'],
      '005 → 007 只新增 007 实体五表');
    assert.deepEqual(before.filter((t) => !after.includes(t)), [], '不得删除任何表');
    assert.deepEqual(schema006Columns(db).added.sort(), ['recall_plans.returned_ms', 'recall_plans.tool_call_ref']);
    assert.deepEqual(schema006Columns(db).preexisting, []);
  });
});

test('M006-05 改版 005 数据库 → 006：列与索引已存在时跳过，不产生 duplicate column', () => {
  withDbAt('005', { modified005: true }, (db) => {
    // 前提：改版 005 数据库本身已经带两列与三个索引。
    assert.ok(columnNames(db, 'recall_plans').includes('returned_ms'));
    assert.ok(columnNames(db, 'recall_plans').includes('tool_call_ref'));
    const idxBefore = indexNames(db);
    for (const name of ['idx_mvs_memory_revision', 'idx_memories_asof', 'idx_recall_plans_tool_call']) {
      assert.ok(idxBefore.includes(name), `改版 005 数据库应已含 ${name}`);
    }
    const result = migrate(db, MIGRATIONS_DIR);
    assert.equal(result.applied, true);
    assertSchema006(db);
    const audit = schema006Columns(db);
    assert.deepEqual(audit.added, [], '列已存在时不得重复新增');
    assert.deepEqual(audit.preexisting.sort(), ['recall_plans.returned_ms', 'recall_plans.tool_call_ref']);
    // 重复迁移仍然幂等。
    const again = migrate(db, MIGRATIONS_DIR);
    assert.equal(again.applied, false, '006 数据库重复迁移必须是无操作');
    assertSchema006(db);
  });
});

test('M006-06 可重复检查：006 语句在列/索引已存在时重复执行不报错', () => {
  withDbAt('005', { modified005: true }, (db) => {
    migrate(db, MIGRATIONS_DIR);
    const first = execMigration006(db, SQL_006);
    assert.deepEqual(first.addedColumns, []);
    assert.deepEqual(first.preexistingColumns.sort(), ['recall_plans.returned_ms', 'recall_plans.tool_call_ref']);
    assert.equal(first.statements, 3, '仅三个 CREATE INDEX IF NOT EXISTS 需要执行');
    const second = execMigration006(db, SQL_006);
    assert.deepEqual(second.addedColumns, []);
    assert.equal(second.statements, 3);
    assertSchema006(db);
    // 列数不得因为重复执行而增加。
    assert.equal(columnNames(db, 'recall_plans').filter((n) => n === 'returned_ms').length, 1);
    assert.equal(columnNames(db, 'recall_plans').filter((n) => n === 'tool_call_ref').length, 1);
  });
});

test('M006-07 版本兼容：不支持的 schema 与更高的最低写入版本一律拒绝写入', () => {
  withDbAt('005', {}, (db) => {
    migrate(db, MIGRATIONS_DIR);
    // 未来 schema：本程序不认，必须拒绝且不改动数据库。
    db.run("UPDATE meta SET value='009' WHERE key='schema_version'");
    assert.throws(() => migrate(db, MIGRATIONS_DIR), /schema_version/);
    db.run("UPDATE meta SET value='008' WHERE key='schema_version'");
    // 更高的最低写入程序版本：不得被 006 迁移降级标记。
    db.run("UPDATE meta SET value='2.0-r2.1-s5-m3' WHERE key='min_writer_version'");
    assert.throws(() => migrate(db, MIGRATIONS_DIR), /最低写入程序版本/);
    assert.equal(db.get<{ value: string }>("SELECT value FROM meta WHERE key='min_writer_version'")?.value, '2.0-r2.1-s5-m3');
  });
  withDbAt('005', {}, (db) => {
    // 只支持到 005 的旧程序面对 006 数据库：schema_version 不在支持集合内，拒绝写入。
    migrate(db, MIGRATIONS_DIR);
    const supported = new Set(['005', '001', '002', '003', '004']);
    const recorded = db.get<{ value: string }>("SELECT value FROM meta WHERE key='schema_version'")?.value ?? '';
    assert.equal(supported.has(recorded), false, '007 必须落在只支持到 005 的旧程序支持集合之外');
  });
});

test('M006-08 006 迁移后的账本列语义可用（returned_ms 首次写入不覆盖、tool_call_ref 可检索）', () => {
  withDbAt('005', {}, (db) => {
    migrate(db, MIGRATIONS_DIR);
    db.run("INSERT INTO sources(id,host,profile,created_ms) VALUES('s','test-host','test',0)");
    db.run("INSERT INTO conversations(source_id,native_id) VALUES('s','c')");
    const persisted = persistPlan(db, { inputHash: 'test-input-hash',
      planId: 'plan-1',
      sourceId: 's',
      conversationId: 'c',
      turnKey: 'turn-1',
      requestKey: 'req-1',
      mode: 'tool',
      blockSha256: 'a'.repeat(64),
      memoryRevision: 1,
      budget: 100,
      estimatedTokens: 10,
      tokenEstimate: 'estimated',
      toolCallRef: 'call-1',
      items: [],
      nowMs: 1000,
    });
    assert.deepEqual(persisted, { planId: 'plan-1', idempotent: false });
    // 首次返回写入 returned_ms；重复反馈（重试）不得覆盖首次值。
    recordPlanStatus(db, 'plan-1', 'returned', 2000);
    recordPlanStatus(db, 'plan-1', 'returned', 3000);
    const plan = getPlan(db, 'plan-1');
    assert.equal(plan?.returnedMs, 2000, '重复返回反馈不得覆盖首次返回时间');
    assert.equal(plan?.toolCallRef, 'call-1');
    assert.equal(plan?.status, 'returned');
    // 同一 requestKey 重试且 toolCallRef 一致 → 幂等；不一致 → 冲突。
    assert.deepEqual(
      persistPlan(db, { inputHash: 'test-input-hash',
        planId: 'plan-2',
        sourceId: 's',
        conversationId: 'c',
        turnKey: 'turn-1',
        requestKey: 'req-1',
        mode: 'tool',
        blockSha256: 'a'.repeat(64),
        memoryRevision: 1,
        budget: 100,
        estimatedTokens: 10,
        tokenEstimate: 'estimated',
        toolCallRef: 'call-1',
        items: [],
        nowMs: 1500,
      }),
      { planId: 'plan-1', idempotent: true },
    );
    // 按宿主工具调用标识定位计划走 idx_recall_plans_tool_call。
    const explained = db.all<{ detail: string }>(
      'EXPLAIN QUERY PLAN SELECT plan_id FROM recall_plans WHERE tool_call_ref=?',
      'call-1',
    );
    assert.ok(
      explained.some((p) => p.detail.includes('idx_recall_plans_tool_call')),
      `应命中索引：${JSON.stringify(explained)}`,
    );
    assert.deepEqual(db.all('PRAGMA foreign_key_check'), []);
  });
});
