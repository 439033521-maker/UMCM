#!/usr/bin/env node
/**
 * S5-M3.2 F02：实体索引化消歧规模复测（1万/10万别名）。
 * 填充别名以单事务批量 SQL 播种（隔离登记路径的超线性成本，单独采样
 * API 登记：外层批量事务 vs 逐条事务）；目标实体经 entity API 登记在
 * 填充之后，验证文本消歧/扩展/诊断/归并建议不再被旧 5000/20000
 * 全载上限截断漏检。用法：
 *   node scripts/perf/m32f-entity-scale.mjs [--sizes 10000,100000] [--out report.json]
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const { DbAdapter } = require(join(ROOT, 'dist/src/core/db.js'));
const { migrate } = require(join(ROOT, 'dist/src/core/migrate.js'));
const { resolveConfig, pathsOf, ensureDirs } = require(join(ROOT, 'dist/src/runtime/config.js'));
const entity = require(join(ROOT, 'dist/src/core/entity.js'));
const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const SIZES = arg('sizes', '10000,100000').split(',').map(Number);
const OUT = arg('out', null);
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const pct = (sorted, p) => Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(3));
function timed(fn, rounds = 30) {
  const times = []; let out;
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now(); out = fn(i); times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return { p50Ms: pct(times, 50), p95Ms: pct(times, 95), sample: out };
}

function runSize(aliasTarget) {
  const root = mkdtempSync(join(tmpdir(), 'umcm-m32f-entity-'));
  try {
    const cfg = resolveConfig({ dataRoot: root, port: 8799 });
    const paths = pathsOf(cfg); ensureDirs(paths);
    const db = new DbAdapter(paths.dbFile); db.applyPragmas();
    migrate(db, join(ROOT, 'migrations'));
    const tSeed = performance.now();
    db.transaction(() => {
      for (let i = 0; i < aliasTarget; i += 1) {
        const name = `填充实体${String(i).padStart(6, '0')}号`;
        db.run(`INSERT INTO entities(id,entity_key,canonical_name,canonical_norm,entity_type,scope,scope_id,
          status,source_kind,certainty,created_via,created_ms,updated_ms)
          VALUES(?,?,?,?,'other','global','*','active','user_declared','confirmed','user',?,?)`,
        `ent_fill_${i}`, `fill-${i}`, name, name, NOW, NOW);
        db.run(`INSERT INTO entity_aliases(id,entity_id,alias_text,alias_norm,scope,scope_id,
          status,certainty,source_kind,created_ms,updated_ms)
          VALUES(?,?,?,?, 'global','*','active','confirmed','user_declared',?,?)`,
        `alias_fill_${i}`, `ent_fill_${i}`, name, name, NOW, NOW);
      }
    });
    const seedMs = performance.now() - tSeed;
    const user = { sourceKind: 'user_declared' };
    const target = entity.createEntity(db, { canonicalName: '目标实体甲', entityType: 'person', ...user });
    entity.registerAlias(db, { entityId: target.entityId, aliasText: '目标别名甲', ...user });
    const other = entity.createEntity(db, { canonicalName: '目标实体乙', entityType: 'person', ...user });
    entity.registerAlias(db, { entityId: other.entityId, aliasText: '目标别名甲', ...user });
    // 100 个同名冲突（诊断漏检复核，G03 曾 ambiguous=0 漏报 100 个）
    for (let i = 0; i < 100; i += 1) {
      const a = entity.createEntity(db, { canonicalName: `冲突实体甲${i}`, ...user });
      entity.registerAlias(db, { entityId: a.entityId, aliasText: `冲突别名${i}`, ...user });
      const b = entity.createEntity(db, { canonicalName: `冲突实体乙${i}`, ...user });
      entity.registerAlias(db, { entityId: b.entityId, aliasText: `冲突别名${i}`, ...user });
    }
    const resolveText = timed(() => {
      const r = entity.resolveEntitiesForText(db, '请确认目标别名甲的安排');
      return { mentions: r.mentions.length, ambiguous: r.ambiguous, candidates: r.mentions[0]?.candidates.length ?? 0 };
    });
    const resolveUnique = timed(() => {
      const r = entity.resolveEntitiesForText(db, '目标实体甲负责复核');
      return { mentions: r.mentions.length, chosen: r.mentions[0]?.chosenEntityId === target.entityId };
    });
    const expansion = timed(() => entity.expansionTermsForText(db, '目标实体甲的安排').terms);
    const candidateTerms = timed(() => entity.entityCandidateTerms(db, undefined, { limit: 200 }).length, 10);
    const tDiag = performance.now();
    const diag = entity.diagnoseEntityConflicts(db);
    const diagnoseMs = performance.now() - tDiag;
    const tSug = performance.now();
    const suggestions = entity.suggestEntityMerges(db, undefined, 500);
    const suggestMs = performance.now() - tSug;
    // API 登记采样：外层批量事务 500 条 vs 逐条事务 50 条（语义不变）
    const tBatch = performance.now();
    db.transaction(() => {
      for (let i = 0; i < 500; i += 1) {
        entity.createEntity(db, { canonicalName: `批量登记实体${aliasTarget}-${i}`, ...user });
      }
    });
    const batchMs = performance.now() - tBatch;
    const tSingle = performance.now();
    for (let i = 0; i < 50; i += 1) {
      entity.createEntity(db, { canonicalName: `逐条登记实体${aliasTarget}-${i}`, ...user });
    }
    const singleMs = performance.now() - tSingle;
    const result = {
      aliasTarget, seedBulkMs: Number(seedMs.toFixed(1)),
      resolveTextAmbiguous: resolveText, resolveTextUnique: resolveUnique,
      expansionTerms: expansion, candidateTermsCount: candidateTerms,
      diagnose: {
        ms: Number(diagnoseMs.toFixed(1)),
        ambiguousAliasNormCount: diag.ambiguousAliasNormCount,
        conflictsExpressed: diag.conflictsExpressed,
        targetFound: diag.ambiguousAliasNorms.some((x) => x.aliasNorm === '目标别名甲'),
      },
      suggestMerges: {
        ms: Number(suggestMs.toFixed(1)), count: suggestions.length,
        targetFound: suggestions.some((s) => s.sharedAliasNorms.includes('目标别名甲')),
      },
      registration: {
        batchOuterTx500Ms: Number(batchMs.toFixed(1)),
        batchPerEntityMs: Number((batchMs / 500).toFixed(3)),
        singleTx50Ms: Number(singleMs.toFixed(1)),
        singlePerEntityMs: Number((singleMs / 50).toFixed(3)),
      },
      correct: resolveText.sample.mentions === 1 && resolveText.sample.candidates === 2
        && resolveUnique.sample.chosen === true
        && expansion.sample.includes('目标别名甲')
        && diag.ambiguousAliasNormCount >= 101
        && suggestions.some((s) => s.sharedAliasNorms.includes('目标别名甲')),
    };
    db.close();
    return result;
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const report = { generatedAt: new Date().toISOString(), node: process.version, sizes: SIZES.map(runSize) };
console.log(JSON.stringify(report, null, 2));
if (OUT) writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
if (!report.sizes.every((s) => s.correct)) process.exit(1);
