#!/usr/bin/env node
/**
 * S5-M2 T17：selectRecentEvidence() 专项基准与 A/B 等价性核对。
 *
 * 口径：
 *   - 观测对象：src/core/retrieve.ts 的 selectRecentEvidence()（不是 extract.ts 的 claim()）。
 *   - 对照：tests/perf/legacy-select-recent-evidence.ts 中逐字保留的 S5-M1.1-Final 基线实现。
 *   - 形状：single（全部积压集中在当前会话，基线 OFFSET 分页的最坏情形）与 spread（50 个会话）。
 *   - 焦点：focusText 为空（无相关性焦点）与非空（需要全组打分）。
 *   - 记录：查询次数、实际读取行数、P50/P95/最大耗时、RSS 增量；并逐项比对两侧输出是否完全一致。
 *
 * 用法：node scripts/perf/s5m2-recent-evidence.mjs [--sizes 1000,10000,100000] [--rounds 5]
 *        [--shapes single,spread] [--max-items 8] [--out report.json]
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';

const require = createRequire(import.meta.url);
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const { DbAdapter } = require(join(ROOT, 'dist/src/core/db.js'));
const { Store } = require(join(ROOT, 'dist/src/core/store.js'));
const { migrate } = require(join(ROOT, 'dist/src/core/migrate.js'));
const { ingestBatch } = require(join(ROOT, 'dist/src/core/ingest.js'));
const { parseBatch } = require(join(ROOT, 'dist/src/contracts/events.js'));
const { resolveConfig, pathsOf, ensureDirs } = require(join(ROOT, 'dist/src/runtime/config.js'));
const { selectRecentEvidence } = require(join(ROOT, 'dist/src/core/retrieve.js'));
const { selectRecentEvidenceLegacy } = require(join(ROOT, 'dist/tests/perf/legacy-select-recent-evidence.js'));

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const SIZES = arg('sizes', '1000,10000,100000').split(',').map(Number);
const SHAPES = arg('shapes', 'single,spread').split(',');
const ROUNDS = Number(arg('rounds', '5'));
const MAX_ITEMS = Number(arg('max-items', '8'));
const OUT = arg('out', null);
const SRC = 'bench-src';
const CONVS = 50;
const FOCUS_CASES = [
  { name: 'no-focus', focusText: undefined },
  { name: 'focus', focusText: '部署方案 机房迁移' },
];

function openCore(root) {
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const db = new DbAdapter(paths.dbFile);
  db.applyPragmas();
  migrate(db, join(ROOT, 'migrations'));
  const store = new Store(db);
  store.ensureCoreSource();
  return { db, store };
}

function instrument(db) {
  const stats = { queries: 0, rows: 0, bySql: new Map() };
  const note = (sql, n) => {
    stats.queries += 1;
    stats.rows += n;
    const key = String(sql).replace(/\s+/g, ' ').trim();
    const cur = stats.bySql.get(key) ?? { calls: 0, rows: 0 };
    cur.calls += 1;
    cur.rows += n;
    stats.bySql.set(key, cur);
  };
  for (const name of ['all', 'get']) {
    const orig = DbAdapter.prototype[name];
    DbAdapter.prototype[name] = function patched(sql, ...rest) {
      const res = orig.call(this, sql, ...rest);
      note(sql, Array.isArray(res) ? res.length : res === undefined || res === null ? 0 : 1);
      return res;
    };
  }
  const origPrepare = DbAdapter.prototype.prepare;
  DbAdapter.prototype.prepare = function patchedPrepare(sql, ...rest) {
    const stmt = origPrepare.call(this, sql, ...rest);
    return {
      run: (...p) => stmt.run(...p),
      get: (...p) => {
        const r = stmt.get(...p);
        note(sql, r === undefined || r === null ? 0 : 1);
        return r;
      },
      all: (...p) => {
        const r = stmt.all(...p);
        note(sql, r.length);
        return r;
      },
    };
  };
  return stats;
}

function seed(db, store, n, shape) {
  store.registerSource({ sourceId: SRC, host: 'bench-host', profile: 'bench', version: '1', capabilities: {} });
  const byConv = new Map();
  for (let i = 0; i < n; i += 1) {
    const conv = shape === 'single' ? 'conv-0' : `conv-${i % CONVS}`;
    const text = `积压事件 ${i}：用户在会话 ${conv} 中讨论部署方案与机房迁移的细节记录 ${i}`;
    const raw = Buffer.from(text, 'utf8');
    const env = {
      v: 1,
      sourceId: SRC,
      conversationId: conv,
      eventKey: `k${i}`,
      nativeSeq: i,
      occurredAtMs: 1_700_000_000_000 + i * 1000,
      kind: 'user_message',
      actor: 'human',
      phase: 'visible',
      text,
      rawEncoding: 'source_bytes',
      rawBase64: raw.toString('base64'),
      rawSha256: createHash('sha256').update(raw).digest('hex'),
      nativeType: 'bench',
    };
    if (!byConv.has(conv)) byConv.set(conv, []);
    byConv.get(conv).push(env);
  }
  for (const [conv, events] of byConv) {
    for (let i = 0; i < events.length; i += 64) {
      ingestBatch(db, store, parseBatch({ v: 1, sourceId: SRC, conversationId: conv, batchId: randomUUID(), mode: 'live', events: events.slice(i, i + 64) }));
    }
  }
  db.run("UPDATE events SET extract_status='pending', extract_available_ms=0, extract_attempts=0, extract_run_id=NULL, extract_error=NULL WHERE actor='human' AND phase='visible'");
  // 项目绑定：spread 形状下把全部会话绑定到同一项目，覆盖跨会话组路径。
  db.run("INSERT OR IGNORE INTO projects(id,name,status,updated_ms) VALUES('p-bench','bench','active',?)", Date.now());
  db.run('UPDATE conversations SET project_id=? WHERE source_id=?', 'p-bench', SRC);
}

function pct(list, p) {
  const s = [...list].sort((a, b) => a - b);
  if (s.length === 0) return null;
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}

function measure(fn, stats, rounds) {
  const latencies = [];
  let snapshot = null;
  let rssDeltaKb = 0;
  for (let r = 0; r < rounds; r += 1) {
    for (const v of stats.bySql.values()) { v.calls = 0; v.rows = 0; }
    stats.queries = 0;
    stats.rows = 0;
    const before = process.memoryUsage();
    const s = process.hrtime.bigint();
    const result = fn();
    const e = process.hrtime.bigint();
    const after = process.memoryUsage();
    latencies.push(Number(e - s) / 1e6);
    rssDeltaKb = Math.max(rssDeltaKb, Math.round((after.rss - before.rss) / 1024));
    snapshot = { result, queries: stats.queries, rows: stats.rows };
  }
  return {
    latencyMs: { p50: pct(latencies, 50), p95: pct(latencies, 95), max: Math.max(...latencies), all: latencies.map((x) => Number(x.toFixed(3))) },
    queries: snapshot.queries,
    rows: snapshot.rows,
    rssDeltaKb,
    result: snapshot.result,
  };
}

const report = { generatedAt: new Date().toISOString(), node: process.version, maxItems: MAX_ITEMS, rounds: ROUNDS, cases: [] };

for (const size of SIZES) {
  for (const shape of SHAPES) {
    const root = mkdtempSync(join(tmpdir(), `umcm-t17-${shape}-${size}-`));
    const { db, store } = openCore(root);
    const t0 = Date.now();
    seed(db, store, size, shape);
    const seedMs = Date.now() - t0;
    const stats = instrument(db);
    const pending = db.get("SELECT COUNT(*) n FROM events WHERE extract_status='pending' AND is_current=1 AND actor='human' AND phase='visible' AND text IS NOT NULL AND text!=''");
    for (const focusCase of FOCUS_CASES) {
      const opts = {
        sourceId: SRC,
        conversationId: 'conv-0',
        projectId: shape === 'spread' ? 'p-bench' : undefined,
        maxItems: MAX_ITEMS,
        maxChars: 400,
        focusText: focusCase.focusText,
      };
      const legacy = measure(() => selectRecentEvidenceLegacy(db, store, opts), stats, ROUNDS);
      const current = measure(() => selectRecentEvidence(db, store, opts), stats, ROUNDS);
      const legacyJson = JSON.stringify(legacy.result);
      const currentJson = JSON.stringify(current.result);
      const entry = {
        backlog: size,
        shape,
        focus: focusCase.name,
        pendingEligible: pending.n,
        seedMs,
        identicalOutput: legacyJson === currentJson,
        legacy: { latencyMs: legacy.latencyMs, queries: legacy.queries, rows: legacy.rows, rssDeltaKb: legacy.rssDeltaKb, items: legacy.result.items.length, extractionPending: legacy.result.extractionPending },
        current: { latencyMs: current.latencyMs, queries: current.queries, rows: current.rows, rssDeltaKb: current.rssDeltaKb, items: current.result.items.length, extractionPending: current.result.extractionPending },
      };
      report.cases.push(entry);
      console.log(`[T17] size=${size} shape=${shape} focus=${focusCase.name} identical=${entry.identicalOutput} ` +
        `legacy P95=${legacy.latencyMs.p95.toFixed(2)}ms q=${legacy.queries} rows=${legacy.rows} | ` +
        `current P95=${current.latencyMs.p95.toFixed(2)}ms q=${current.queries} rows=${current.rows}`);
      if (!entry.identicalOutput) {
        console.log('legacy:', legacyJson.slice(0, 600));
        console.log('current:', currentJson.slice(0, 600));
      }
    }
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
}

report.allIdentical = report.cases.every((c) => c.identicalOutput);
if (OUT !== null) writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ allIdentical: report.allIdentical, cases: report.cases.length }, null, 2));
