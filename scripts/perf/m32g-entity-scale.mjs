#!/usr/bin/env node
/**
 * S5-M3.2 G03：实体规模专项（1 万 / 10 万别名关系）。
 * 全部经 src/core/entity.ts API（createEntity/registerAlias/resolveAliasName/
 * resolveEntitiesForText/entityCandidateTerms/expansionTermsForText/
 * listEntityConflicts/diagnoseEntityConflicts/revokeAlias/revokeEntitySource/
 * backfillEntityCandidates），备份恢复经 runtime/backup.ts 全量 API。
 * 登记分批外层事务（内层 API 事务嵌套复用）以隔离 fsync 成本，另测
 * 未分批单调用延迟（含 synchronous=FULL 落盘）。
 * 用法：node scripts/perf/m32g-entity-scale.mjs [--sizes 10000,100000] [--out report.json]
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const { DbAdapter } = require(join(ROOT, 'dist/src/core/db.js'));
const { Store } = require(join(ROOT, 'dist/src/core/store.js'));
const { migrate } = require(join(ROOT, 'dist/src/core/migrate.js'));
const { resolveConfig, pathsOf, ensureDirs } = require(join(ROOT, 'dist/src/runtime/config.js'));
const entity = require(join(ROOT, 'dist/src/core/entity.js'));
const { createBackup, restoreBackup, verifyBackup } = require(join(ROOT, 'dist/src/runtime/backup.js'));

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const SIZES = arg('sizes', '10000,100000').split(',').map(Number);
const OUT = arg('out', null);
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const ms = (x) => Number(x.toFixed(2));
function pct(sorted, p) {
  return sorted.length === 0 ? null
    : Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(3));
}
function timed(fn, rounds) {
  const times = [];
  let out;
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now();
    out = fn(i);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { p50Ms: pct(times, 50), p95Ms: pct(times, 95), p99Ms: pct(times, 99), sample: out };
}

async function runSize(aliasTarget) {
  const root = mkdtempSync(join(tmpdir(), 'umcm-m32g-entity-'));
  const backupDir = join(tmpdir(), `umcm-m32g-entity-backup-${aliasTarget}-${process.pid}`);
  const restoreDir = join(tmpdir(), `umcm-m32g-entity-restore-${aliasTarget}-${process.pid}`);
  try {
    const cfg = resolveConfig({ dataRoot: root, port: 8799 });
    const paths = pathsOf(cfg);
    ensureDirs(paths);
    const db = new DbAdapter(paths.dbFile);
    db.applyPragmas();
    migrate(db, join(ROOT, 'migrations'));
    const store = new Store(db);
    store.ensureCoreSource();
    const entityCount = Math.floor(aliasTarget / 2); // 每实体规范名 + 1 别名 = 2 条关系
    const ids = [];
    const aliasIds = [];

    // 登记：分批外层事务 1000 实体/批
    const registerStart = performance.now();
    for (let base = 0; base < entityCount; base += 1000) {
      db.transaction(() => {
        for (let i = base; i < Math.min(entityCount, base + 1000); i += 1) {
          const e = entity.createEntity(db, {
            canonicalName: `实体${i}号`, entityKey: `ent-key-${i}`, entityType: 'person',
            scope: 'global', scopeId: '*', sourceKind: 'user_declared',
            sourceRef: `bench:${i}`,
          }, { nowMs: NOW + i });
          ids.push(e.entityId);
          const a = entity.registerAlias(db, {
            entityId: e.entityId, aliasText: `别名${i}号`, sourceKind: 'user_declared',
            sourceRef: `bench:${i}`,
          }, { nowMs: NOW + i });
          aliasIds.push(a.aliasId);
        }
      });
    }
    const registerMs = performance.now() - registerStart;

    // 未分批单调用延迟（含 fsync）：另建 50 个实体
    const unbatched = timed((i) => entity.createEntity(db, {
      canonicalName: `单调用实体${aliasTarget}-${i}`, entityKey: `single-${aliasTarget}-${i}`,
      scope: 'global', scopeId: '*', sourceKind: 'user_declared',
    }, { nowMs: NOW + 900000 + i }).entityId, 50);

    const counts = db.get(
      `SELECT (SELECT COUNT(*) FROM entities) entities,
              (SELECT COUNT(*) FROM entity_aliases) aliases,
              (SELECT COUNT(*) FROM entity_lifecycle_events) lifecycle,
              (SELECT COUNT(*) FROM entity_conflicts) conflicts`,
    );

    // 查询/消歧/候选
    const resolveOne = timed((i) => {
      const r = entity.resolveAliasName(db, `别名${(i * 37) % entityCount}号`);
      return r.candidates.length;
    }, 200);
    const resolveText = timed((i) => {
      const r = entity.resolveEntitiesForText(
        db, `今天和实体${(i * 37) % entityCount}号以及别名${(i * 91) % entityCount}号开会讨论预算`,
      );
      return r.mentions.length;
    }, 50);
    const candidateTerms = timed(() => entity.entityCandidateTerms(db).length, 10);
    const expansion = timed((i) => entity.expansionTermsForText(
      db, `实体${(i * 37) % entityCount}号的安排`,
    ).terms.length, 50);
    const listQuery = timed((i) => entity.listEntities(db, { query: `实体${(i * 37) % entityCount}`, limit: 20 }).length, 50);
    const listAliases = timed((i) => entity.listAliases(db, { aliasNorm: `别名${(i * 37) % entityCount}号` }).length, 100);

    // 冲突：同别名登记到另一实体（100 次）+ 冲突列表/诊断
    const conflictStart = performance.now();
    for (let i = 0; i < 100; i += 1) {
      entity.registerAlias(db, {
        entityId: ids[(i + 1) % entityCount], aliasText: `别名${i}号`,
        sourceKind: 'user_declared', sourceRef: `bench:conflict-${i}`,
      }, { nowMs: NOW + 800000 + i });
    }
    const conflictRegisterMs = performance.now() - conflictStart;
    const conflicts = timed(() => entity.listEntityConflicts(db, { status: 'open', limit: 100 }).length, 10);
    const diagnoseStart = performance.now();
    const diagnose = entity.diagnoseEntityConflicts(db, undefined, { nowMs: NOW + 810000, limit: 100 });
    const diagnoseMs = performance.now() - diagnoseStart;
    const ambiguous = entity.resolveAliasName(db, '别名0号');

    // 撤销：别名 100 次 + 来源撤销 + 实体撤销 20 次
    const revokeAlias = timed((i) => entity.revokeAlias(db, aliasIds[entityCount - 1 - i], { nowMs: NOW + 820000 + i }).status, 100);
    const revokeSourceStart = performance.now();
    const revokedSource = entity.revokeEntitySource(db, { sourceRef: 'bench:5' }, { nowMs: NOW + 830000 });
    const revokeSourceMs = performance.now() - revokeSourceStart;
    const revokeEntity = timed((i) => entity.revokeEntity(db, ids[entityCount - 200 - i], { nowMs: NOW + 840000 + i }).status, 20);

    // 回填：种子记忆 2000 条（subject_key/keywords 产生候选），分批回填
    const insMemory = db.raw.prepare(
      `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,created_ms,updated_ms)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    db.transaction(() => {
      for (let i = 0; i < 2000; i += 1) {
        insMemory.run(`m-bench-${aliasTarget}-${i}`, 'global', '*', 'fact',
          `回填主题${i}`, `回填主题${i}的事实文本`, JSON.stringify([`回填词${i}`]),
          'active', 'explicit', 1, NOW + i, NOW + i);
      }
    });
    const backfillStart = performance.now();
    let backfill = entity.backfillEntityCandidates(db, { batchSize: 1000, maxMemories: 10000, maxBatches: 10 }, { nowMs: NOW + 850000 });
    const backfillMs = performance.now() - backfillStart;
    const backfillAgainStart = performance.now();
    const backfillAgain = entity.backfillEntityCandidates(db, { runId: backfill.runId }, { nowMs: NOW + 851000 });
    const backfillAgainMs = performance.now() - backfillAgainStart;

    const dbBytes = statSync(paths.dbFile).size;
    const plans = {
      resolveAlias: db.all(
        `EXPLAIN QUERY PLAN SELECT a.id FROM entity_aliases a JOIN entities e ON e.id=a.entity_id
          WHERE a.status IN ('active') AND e.status IN ('active') AND a.scope='global'
            AND (a.valid_from_ms IS NULL OR a.valid_from_ms<=?) AND (a.valid_to_ms IS NULL OR a.valid_to_ms>?)
            AND a.alias_norm=? ORDER BY length(a.alias_norm) DESC, a.alias_norm ASC, e.id ASC LIMIT 5000`,
        NOW, NOW, '别名1号',
      ).map((r) => r.detail),
      loadCandidatesText: db.all(
        `EXPLAIN QUERY PLAN SELECT a.id FROM entity_aliases a JOIN entities e ON e.id=a.entity_id
          WHERE a.status IN ('active') AND e.status IN ('active') AND a.scope='global'
            AND (a.valid_from_ms IS NULL OR a.valid_from_ms<=?) AND (a.valid_to_ms IS NULL OR a.valid_to_ms>?)
          ORDER BY length(a.alias_norm) DESC, a.alias_norm ASC, e.id ASC LIMIT 5000`,
        NOW, NOW,
      ).map((r) => r.detail),
    };
    db.close();

    // 备份/恢复（全量 API）
    const backupStart = performance.now();
    const backup = createBackup({ dataRoot: root, outDir: backupDir, nowMs: NOW + 860000 });
    const backupMs = performance.now() - backupStart;
    const verifyStart = performance.now();
    const verify = verifyBackup(backupDir);
    const verifyMs = performance.now() - verifyStart;
    const restoreStart = performance.now();
    const restore = restoreBackup({
      backupDir, intoDir: restoreDir, liveDataRoot: root, nowMs: NOW + 861000,
    });
    const restoreMs = performance.now() - restoreStart;
    // 恢复后核对实体计数
    const restoredCfg = resolveConfig({ dataRoot: restoreDir, port: 8799 });
    const restoredPaths = pathsOf(restoredCfg);
    const rdb = new DbAdapter(restoredPaths.dbFile, { readOnly: true });
    const restoredCounts = rdb.get(
      'SELECT (SELECT COUNT(*) FROM entities) entities, (SELECT COUNT(*) FROM entity_aliases) aliases',
    );
    rdb.close();

    return {
      aliasTarget, entityCount, counts, dbBytes,
      registerBatchedMs: ms(registerMs),
      registerPerAliasMs: Number((registerMs / aliasTarget).toFixed(3)),
      unbatchedCreate: { p50Ms: unbatched.p50Ms, p95Ms: unbatched.p95Ms, p99Ms: unbatched.p99Ms },
      resolveAliasName: { p50Ms: resolveOne.p50Ms, p95Ms: resolveOne.p95Ms, p99Ms: resolveOne.p99Ms, candidates: resolveOne.sample },
      resolveEntitiesForText: { p50Ms: resolveText.p50Ms, p95Ms: resolveText.p95Ms, p99Ms: resolveText.p99Ms, mentionsSample: resolveText.sample },
      entityCandidateTerms: { p50Ms: candidateTerms.p50Ms, p95Ms: candidateTerms.p95Ms, terms: candidateTerms.sample },
      expansionTermsForText: { p50Ms: expansion.p50Ms, p95Ms: expansion.p95Ms, termsSample: expansion.sample },
      listEntitiesQuery: { p50Ms: listQuery.p50Ms, p95Ms: listQuery.p95Ms },
      listAliasesByNorm: { p50Ms: listAliases.p50Ms, p95Ms: listAliases.p95Ms },
      conflictRegister100Ms: ms(conflictRegisterMs),
      listEntityConflicts: { p50Ms: conflicts.p50Ms, p95Ms: conflicts.p95Ms, openSample: conflicts.sample },
      diagnoseMs: ms(diagnoseMs),
      diagnoseAmbiguousSample: Array.isArray(diagnose.ambiguousAliasNorms) ? diagnose.ambiguousAliasNorms.length : null,
      ambiguousCandidates: ambiguous.candidates.length, ambiguousFlag: ambiguous.ambiguous,
      revokeAlias: { p50Ms: revokeAlias.p50Ms, p95Ms: revokeAlias.p95Ms },
      revokeSourceMs: ms(revokeSourceMs), revokedSource,
      revokeEntity: { p50Ms: revokeEntity.p50Ms, p95Ms: revokeEntity.p95Ms },
      backfill: { ms: ms(backfillMs), ...backfill },
      backfillIdempotent: { ms: ms(backfillAgainMs), scanned: backfillAgain.scanned, done: backfillAgain.done },
      backup: { ms: ms(backupMs), ok: backup !== null },
      verify: { ms: ms(verifyMs), ok: verify.ok },
      restore: { ms: ms(restoreMs), ok: restore !== null },
      restoredCounts,
      queryPlans: plans,
      notes: [
        'resolveEntitiesForText/entityCandidateTerms 经 loadCandidates 有界加载（默认5000/上限20000行，按别名长度降序），超出部分不参与文本消歧/候选词',
        '登记分批外层事务隔离 fsync；unbatchedCreate 为含落盘的单调用延迟',
      ],
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(restoreDir, { recursive: true, force: true });
  }
}

const results = [];
for (const size of SIZES) {
  const row = await runSize(size);
  results.push(row);
  console.log(JSON.stringify(row));
}
const report = { generatedAt: new Date().toISOString(), node: process.version, results };
if (OUT) writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
