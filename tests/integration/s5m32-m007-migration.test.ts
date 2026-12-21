// S5-M3.2 迁移007 兼容验证：全新 007 / 004·005·006→007 / 大规模 006→007 /
// 旧写阻断 / 中断恢复 / 回填重试幂等 / 001–006 逐字节冻结 / 备份恢复。
// 旧程序真实阻断（refs 只读旧树 dist）与安装升级脚本验证见 evidence/m32b-*。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DbAdapter } from '../../src/core/db';
import {
  migrate, SCHEMA_VERSION, PREVIOUS_SCHEMA_VERSIONS,
  MIN_WRITER_VERSION, PREVIOUS_MIN_WRITER_VERSION, KNOWN_MIN_WRITER_VERSIONS,
} from '../../src/core/migrate';
import { backfillEntityCandidates } from '../../src/core/entity';
import { createBackup, restoreBackup, verifyBackup } from '../../src/runtime/backup';
import { openCore, removeRoot, tempRoot, MIGRATIONS_DIR } from '../helpers';

const FROZEN: Record<string, string> = {
  '001.sql': '5980e7ab41cef11517e361c578c9d28bb2d5d73878fc6858a2f8f8aafd195869',
  '002.sql': '54350b6707b07e78d40a803ff11dd51aae4f1fc35a755e988ea29e772034644c',
  '003.sql': 'cd942dd5d067b9233ceda9d6deda9d4089e7cd242644ccdd20caa0b0d075611b',
  '004.sql': '3149a743bea96de9e540f18afeb921c18c06d1b078db7e4b5b3bdc90ea067719',
  '005.sql': 'ac0989c9a47b0ebc694fdef2c317ddb5711e47ac222477f9336fa0e5d1bd9237',
  '006.sql': '1e72cb9616e76ff82c0613fc0311bef4556d6681b8099f32ade53baba3d02437',
};

const ENTITY_TABLES = ['entities', 'entity_aliases', 'entity_conflicts', 'entity_lifecycle_events', 'entity_backfill_runs'];

function meta(db: DbAdapter, key: string): string | undefined {
  return db.get<{ value: string }>('SELECT value FROM meta WHERE key=?', key)?.value;
}

function tableNames(db: DbAdapter): string[] {
  return db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
}

/** 按历史顺序应用 001..target 的 SQL，构造真实旧版库（含执行器补列）。 */
function buildOldDb(root: string, target: '004' | '005' | '006'): DbAdapter {
  const db = new DbAdapter(join(root, 'old.sqlite'));
  db.applyPragmas();
  const upto = Number(target);
  for (let v = 1; v <= upto; v += 1) {
    const name = `${String(v).padStart(3, '0')}.sql`;
    if (v === 6) {
      // 006 含 ADD COLUMN：旧库构造时 recall_plans 尚无两列，直接执行即可。
      db.exec(readFileSync(join(MIGRATIONS_DIR, name), 'utf8'));
    } else {
      db.exec(readFileSync(join(MIGRATIONS_DIR, name), 'utf8'));
    }
    if (v === 3) {
      db.exec('ALTER TABLE memories ADD COLUMN control_generation INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE memory_controls ADD COLUMN created_generation INTEGER NOT NULL DEFAULT 0');
      db.exec('ALTER TABLE memory_controls ADD COLUMN released_generation INTEGER');
    }
    if (v === 4) {
      db.exec('ALTER TABLE memory_controls ADD COLUMN released_ms INTEGER');
      db.exec('ALTER TABLE memory_controls ADD COLUMN lifecycle_note TEXT');
    }
  }
  db.run("INSERT INTO meta(key,value) VALUES('schema_version',?)", target);
  db.run("INSERT INTO meta(key,value) VALUES('db_id','old-db-id')");
  db.run("INSERT INTO meta(key,value) VALUES('restore_epoch','old-epoch')");
  db.run("INSERT INTO meta(key,value) VALUES('memory_revision','1')");
  db.run("INSERT INTO meta(key,value) VALUES('config_version','1')");
  if (target === '005') db.run("INSERT INTO meta(key,value) VALUES('min_writer_version','2.0-r2.1-s5-m2.1')");
  if (target === '006') db.run("INSERT INTO meta(key,value) VALUES('min_writer_version',?)", PREVIOUS_MIN_WRITER_VERSION);
  // 既有数据：一条记忆 + 一条事件，升级后必须原样保留。
  db.run("INSERT INTO sources(id,host,profile,created_ms) VALUES('src-old','h','p',0)");
  db.run("INSERT INTO conversations(source_id,native_id) VALUES('src-old','conv-old')");
  db.run(
    `INSERT INTO events(source_id,conversation_id,event_key,received_ms,kind,native_type,actor,phase,
       raw_encoding,raw_sha256,raw_len,text) VALUES('src-old','conv-old','ev-old',1000,'user_message','t',
       'human','visible','source_bytes',?,4,'旧事件')`,
    'b'.repeat(64),
  );
  db.run(
    `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
       authority,source_required,created_ms,updated_ms)
     VALUES('m-old','global','*','fact','user.city','住在杭州','["杭州"]','active','explicit',1,'inferred',0,1000,1000)`,
  );
  db.run("INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES('m-old',1,'住在杭州','seed',1000)");
  return db;
}

test('M01 全新安装直达 007 且实体表齐全', () => {
  const root = tempRoot('umcm-m007-fresh-');
  const core = openCore(root);
  try {
    assert.equal(SCHEMA_VERSION, '008');
    assert.deepEqual([...PREVIOUS_SCHEMA_VERSIONS], ['001', '002', '003', '004', '005', '006', '007']);
    assert.equal(meta(core.db, 'schema_version'), '008');
    assert.equal(meta(core.db, 'min_writer_version'), MIN_WRITER_VERSION);
    for (const t of ENTITY_TABLES) assert.ok(tableNames(core.db).includes(t), t);
  } finally {
    core.close();
    removeRoot(root);
  }
});

for (const target of ['004', '005', '006'] as const) {
  test(`M02 ${target}→007 升级保留既有数据`, () => {
    const root = tempRoot(`umcm-m007-from${target}-`);
    const db = buildOldDb(root, target);
    try {
      const result = migrate(db, MIGRATIONS_DIR);
      assert.equal(result.schemaVersion, '008');
      assert.equal(meta(db, 'schema_version'), '008');
      assert.equal(meta(db, 'min_writer_version'), MIN_WRITER_VERSION);
      for (const t of ENTITY_TABLES) assert.ok(tableNames(db).includes(t), t);
      assert.equal(db.get<{ text: string }>("SELECT text FROM memories WHERE id='m-old'")?.text, '住在杭州');
      assert.equal(db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE event_key='ev-old'")?.n, 1);
      assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM entities')?.n, 0, '迁移本身不回填');
    } finally {
      db.close();
      removeRoot(root);
    }
  });
}

test('M03 重复迁移幂等（已 007 再 migrate 无变化）', () => {
  const root = tempRoot('umcm-m007-idem-');
  const db = buildOldDb(root, '006');
  try {
    migrate(db, MIGRATIONS_DIR);
    const before = tableNames(db).sort().join(',');
    const again = migrate(db, MIGRATIONS_DIR);
    assert.equal(again.applied, false);
    assert.equal(tableNames(db).sort().join(','), before);
    assert.equal(meta(db, 'schema_version'), '008');
  } finally {
    db.close();
    removeRoot(root);
  }
});

test('M04 中断恢复：007 事务回滚后重跑成功', () => {
  const root = tempRoot('umcm-m007-interrupt-');
  const db = buildOldDb(root, '006');
  try {
    const sql7 = readFileSync(join(MIGRATIONS_DIR, '007.sql'), 'utf8');
    assert.throws(() => db.transaction(() => {
      db.exec(sql7);
      throw new Error('simulated crash before commit');
    }), /simulated crash/);
    assert.equal(meta(db, 'schema_version'), '006');
    assert.equal(tableNames(db).includes('entities'), false, '回滚后无残留表');
    migrate(db, MIGRATIONS_DIR);
    assert.equal(meta(db, 'schema_version'), '008');
    for (const t of ENTITY_TABLES) assert.ok(tableNames(db).includes(t), t);
  } finally {
    db.close();
    removeRoot(root);
  }
});

test('M05 部分预建：表已存在而 schema 仍 006 时可重复检查', () => {
  const root = tempRoot('umcm-m007-prebuilt-');
  const db = buildOldDb(root, '006');
  try {
    db.exec(readFileSync(join(MIGRATIONS_DIR, '007.sql'), 'utf8'));
    assert.equal(meta(db, 'schema_version'), '006');
    migrate(db, MIGRATIONS_DIR);
    assert.equal(meta(db, 'schema_version'), '008');
    const audit = JSON.parse(meta(db, 'schema_007_tables') ?? '{}') as { preexisting: string[] };
    assert.deepEqual(audit.preexisting.sort(), [...ENTITY_TABLES].sort());
  } finally {
    db.close();
    removeRoot(root);
  }
});

test('M06 未知更高 schema 拒绝写入', () => {
  const root = tempRoot('umcm-m007-schema008-');
  const core = openCore(root);
  try {
    core.db.run("UPDATE meta SET value='009' WHERE key='schema_version'");
    assert.throws(() => migrate(core.db, MIGRATIONS_DIR), /schema_version/);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M07 未知更高 min_writer 拒绝且不降级标记', () => {
  const root = tempRoot('umcm-m007-writer-');
  const db = buildOldDb(root, '006');
  try {
    db.run("UPDATE meta SET value='9.9-future' WHERE key='min_writer_version'");
    assert.throws(() => migrate(db, MIGRATIONS_DIR), /最低写入程序版本/);
    assert.equal(meta(db, 'min_writer_version'), '9.9-future', '不得把更高版本标记降级');
  } finally {
    db.close();
    removeRoot(root);
  }
});

test('M08 旧写阻断语义：007 不在旧程序支持集且 min_writer 不一致', () => {
  // 只支持到 006 的旧程序：SCHEMA_VERSION='006'，PREVIOUS 不含 007，
  // min_writer 期望 '2.0-r2.1-s5-m2.1-006'。真实旧树 dist 验证见 evidence。
  const oldSupported = ['006', '001', '002', '003', '004', '005'];
  assert.equal(oldSupported.includes(SCHEMA_VERSION), false);
  assert.notEqual(MIN_WRITER_VERSION, PREVIOUS_MIN_WRITER_VERSION);
  assert.ok((KNOWN_MIN_WRITER_VERSIONS as readonly string[]).includes(PREVIOUS_MIN_WRITER_VERSION));
});

test('M09 001–006 逐字节冻结', () => {
  for (const [name, expected] of Object.entries(FROZEN)) {
    const actual = createHash('sha256').update(readFileSync(join(MIGRATIONS_DIR, name))).digest('hex');
    assert.equal(actual, expected, name);
  }
});

test('M10 大规模 006→007（10k 记忆）+ 回填分批幂等', () => {
  const root = tempRoot('umcm-m007-large-');
  const db = buildOldDb(root, '006');
  try {
    const N = 10_000;
    db.transaction(() => {
      for (let i = 0; i < N; i += 1) {
        db.run(
          `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
             authority,source_required,created_ms,updated_ms)
           VALUES(?,?,?,?,?,?,?,?, 'explicit',1,'inferred',0,1000,1000)`,
          `m-large-${String(i).padStart(5, '0')}`, 'global', '*', 'fact',
          `topic_${i}`, `大规模记忆 ${i}`, JSON.stringify([`关键词${i % 200}`]),
          'active',
        );
      }
    });
    const started = Date.now();
    migrate(db, MIGRATIONS_DIR);
    const migrateMs = Date.now() - started;
    assert.equal(meta(db, 'schema_version'), '008');
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n, N + 1);
    // 回填分批：每批 1000，中断续跑至完成，再重跑幂等。
    let result = backfillEntityCandidates(db, { batchSize: 1000, maxMemories: 1000 });
    assert.equal(result.done, false);
    let guard = 0;
    while (!result.done && guard < 30) {
      result = backfillEntityCandidates(db, { runId: result.runId, batchSize: 1000, maxMemories: 2000 });
      guard += 1;
    }
    assert.equal(result.done, true);
    assert.equal(result.scanned, N + 1);
    const entitiesAfter = db.get<{ n: number }>('SELECT COUNT(*) n FROM entities')?.n ?? 0;
    assert.ok(entitiesAfter > 0);
    const rerun = backfillEntityCandidates(db, { batchSize: 1000, maxMemories: 10000 });
    assert.equal(rerun.createdEntities, 0, '回填重试幂等');
    assert.equal(db.get<{ n: number }>('SELECT COUNT(*) n FROM entities')?.n, entitiesAfter);
    // 数字供 evidence 引用（测试输出）。
    process.stdout.write(`M10 migrateMs=${migrateMs} memories=${N + 1} entities=${entitiesAfter}\n`);
  } finally {
    db.close();
    removeRoot(root);
  }
});

test('M11 007 备份可校验并恢复', () => {
  const root = tempRoot('umcm-m007-backup-');
  const backupDir = join(root, '..', `backup-m007-${Date.now()}`);
  const intoDir = join(root, '..', `restore-m007-${Date.now()}`);
  try {
    const core = openCore(root);
    core.db.run(
      `INSERT INTO entities(id,entity_key,canonical_name,canonical_norm,scope,scope_id,status,source_kind,
         certainty,created_via,created_ms,updated_ms)
       VALUES('ent_backup','k','备份实体','备份实体','global','*','active','user_declared','confirmed','user',1,1)`,
    );
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir });
    const verify = verifyBackup(backupDir);
    assert.equal(verify.ok, true, verify.problems.join('；'));
    assert.equal(verify.manifest?.schemaVersion, '008');
    const restored = restoreBackup({ backupDir, intoDir, liveDataRoot: root });
    assert.equal(restored.verified, true);
    assert.equal(restored.verification.schemaVersion, '008');
    const restoredCore = openCore(intoDir);
    assert.equal(
      restoredCore.db.get<{ n: number }>("SELECT COUNT(*) n FROM entities WHERE id='ent_backup'")?.n, 1);
    restoredCore.close();
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('M12 旧 006 备份恢复时升级到 007', () => {
  const root = tempRoot('umcm-m007-oldbackup-');
  const backupDir = join(root, '..', `backup-m006-${Date.now()}`);
  const intoDir = join(root, '..', `restore-m006-${Date.now()}`);
  try {
    const core = openCore(root);
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir });
    // 模拟 006 时代备份：降级版本标记并移除 007 表（真实旧库无此五表）。
    const dbFile = join(backupDir, 'state', 'umcm.sqlite');
    const old = new DbAdapter(dbFile);
    old.applyPragmas();
    old.exec('DROP TABLE entity_lifecycle_events');
    old.exec('DROP TABLE entity_aliases');
    old.exec('DROP TABLE entity_conflicts');
    old.exec('DROP TABLE entity_backfill_runs');
    old.exec('DROP TABLE entities');
    old.run("UPDATE meta SET value='006' WHERE key='schema_version'");
    old.run("UPDATE meta SET value=? WHERE key='min_writer_version'", PREVIOUS_MIN_WRITER_VERSION);
    old.close();
    const manifestPath = join(backupDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      schemaVersion: string;
      files: { path: string; sha256: string; bytes: number }[];
    };
    manifest.schemaVersion = '006';
    const entry = manifest.files.find((f) => f.path === 'state/umcm.sqlite');
    assert.ok(entry !== undefined);
    entry.sha256 = createHash('sha256').update(readFileSync(dbFile)).digest('hex');
    entry.bytes = statSync(dbFile).size;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const verify = verifyBackup(backupDir);
    assert.equal(verify.ok, true, verify.problems.join('；'));
    const restored = restoreBackup({ backupDir, intoDir, liveDataRoot: root });
    assert.equal(restored.verified, true);
    const restoredCore = openCore(intoDir);
    assert.equal(meta(restoredCore.db, 'schema_version'), '008');
    for (const t of ENTITY_TABLES) assert.ok(tableNames(restoredCore.db).includes(t), t);
    restoredCore.close();
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});
