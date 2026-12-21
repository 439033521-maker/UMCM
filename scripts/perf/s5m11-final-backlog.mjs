#!/usr/bin/env node
/**
 * S5-M1.1-Final F02：近期证据积压（待提取事件）查询专项基准。
 *
 * 口径：
 *   - 积压规模：1,000 / 10,000 / 100,000 条待提取（pending + auto_eligible + is_current + human + visible）。
 *   - 观测对象：ExtractionScheduler.claim() 的完整读取与资格过滤路径（不含模型请求）。
 *   - 记录：实际读取行数（按查询分别统计 due 主查询与其余查询）、查询次数、
 *           claim 耗时（P50/P95/最大）、内存（RSS / heapUsed 增量）。
 *   - 每一轮测量后把本轮领取的事件与 run 复位，保证每轮积压规模不变。
 *
 * 用法：node scripts/perf/s5m11-final-backlog.mjs [--sizes 1000,10000,100000] [--rounds 5] [--out report.json]
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const { DbAdapter } = require(join(ROOT, 'dist/src/core/db.js'));
const { Store } = require(join(ROOT, 'dist/src/core/store.js'));
const { migrate } = require(join(ROOT, 'dist/src/core/migrate.js'));
const { ingestBatch } = require(join(ROOT, 'dist/src/core/ingest.js'));
const { parseBatch } = require(join(ROOT, 'dist/src/contracts/events.js'));
const { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG } = require(join(ROOT, 'dist/src/core/extract.js'));
const { resolveConfig, pathsOf, ensureDirs } = require(join(ROOT, 'dist/src/runtime/config.js'));

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const SIZES = arg('sizes', '1000,10000,100000').split(',').map(Number);
const ROUNDS = Number(arg('rounds', '5'));
const OUT = arg('out', null);
const CONVS = 50;

const model = {
  name: 'bench-stub',
  maxOutputTokens: 1000,
  complete: async () => ({ text: '{"version":1,"memories":[],"tasks":[]}' }),
};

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
  // 在原型上挂钩：任何持有绑定方法的调用方（如 Store）也会被统计到。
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

function seedBacklog(db, store, n) {
  const SRC = 'bench-src';
  const { createHash, randomUUID } = require('node:crypto');
  store.registerSource({ sourceId: SRC, host: 'bench-host', profile: 'bench', version: '1', capabilities: {} });
  const byConv = new Map();
  for (let i = 0; i < n; i += 1) {
    const conv = `conv-${i % CONVS}`;
    const text = `积压事件 ${i}：用户在会话 ${i % CONVS} 中讨论部署方案与机房迁移的细节记录 ${i}`;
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
      const chunk = events.slice(i, i + 64);
      ingestBatch(db, store, parseBatch({ v: 1, sourceId: SRC, conversationId: conv, batchId: randomUUID(), mode: 'live', events: chunk }));
    }
  }
  db.run("UPDATE events SET extract_status='pending', extract_available_ms=0, extract_attempts=0, extract_run_id=NULL, extract_error=NULL WHERE actor='human' AND phase='visible'");
  return SRC;
}

function resetBacklog(db) {
  db.run("UPDATE events SET extract_status='pending', extract_available_ms=0, extract_attempts=0, extract_run_id=NULL, extract_error=NULL WHERE extract_status<>'pending' OR extract_run_id IS NOT NULL");
  db.run("DELETE FROM usage WHERE category='extraction'");
  db.run("DELETE FROM extraction_runs");
}

function pct(list, p) {
  const s = [...list].sort((a, b) => a - b);
  if (s.length === 0) return null;
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return s[idx];
}

const report = { generatedAt: new Date().toISOString(), node: process.version, sizes: [] };

for (const n of SIZES) {
  const root = mkdtempSync(join(tmpdir(), `umcm-f02-${n}-`));
  const { db, store } = openCore(root);
  const t0 = Date.now();
  seedBacklog(db, store, n);
  const seedMs = Date.now() - t0;
  const pending = db.get("SELECT COUNT(*) n FROM events WHERE extract_status='pending' AND auto_eligible=1 AND is_current=1 AND actor='human' AND phase='visible' AND text IS NOT NULL AND text!=''");
  const stats = instrument(db);
  const sched = new ExtractionScheduler(db, store, model, DEFAULT_EXTRACT_CONFIG, () => 1_800_000_000_000);
  const latencies = [];
  let lastStats = null;
  let mem = null;
  for (let r = 0; r < ROUNDS; r += 1) {
    resetBacklog(db);
    for (const v of stats.bySql.values()) { v.calls = 0; v.rows = 0; }
    stats.queries = 0;
    stats.rows = 0;
    if (global.gc) global.gc();
    const before = process.memoryUsage();
    const s = process.hrtime.bigint();
    const claimed = sched.claim({ force: true });
    const e = process.hrtime.bigint();
    const after = process.memoryUsage();
    latencies.push(Number(e - s) / 1e6);
    mem = {
      rssBeforeKb: Math.round(before.rss / 1024),
      rssAfterKb: Math.round(after.rss / 1024),
      heapUsedBeforeKb: Math.round(before.heapUsed / 1024),
      heapUsedAfterKb: Math.round(after.heapUsed / 1024),
      rssDeltaKb: Math.round((after.rss - before.rss) / 1024),
      heapUsedDeltaKb: Math.round((after.heapUsed - before.heapUsed) / 1024),
    };
    const sumCalls = [...stats.bySql.values()].reduce((a,v)=>a+v.calls,0);
    lastStats = {
      sumCalls,
      queries: stats.queries,
      rows: stats.rows,
      claimedEvents: claimed === null ? 0 : claimed.eventIds.length,
      bySql: [...stats.bySql.entries()].map(([sql, v]) => ({ sql, calls: v.calls, rows: v.rows })).sort((a, b) => b.rows - a.rows).slice(0, 200),
    };
  }
  const dueRows = db.get("SELECT COUNT(*) n FROM events WHERE extract_status='pending' AND auto_eligible=1 AND is_current=1 AND actor='human' AND phase='visible' AND text IS NOT NULL AND text!=''");
  const plan = db.all("EXPLAIN QUERY PLAN SELECT id, source_id, conversation_id, text, actor, phase, occurred_ms, received_ms, extract_status, extract_attempts, extract_run_id, extract_error FROM events WHERE extract_status='pending' AND auto_eligible=1 AND is_current=1 AND actor='human' AND phase='visible' AND text IS NOT NULL AND text!='' AND extract_available_ms<=? ORDER BY extract_available_ms ASC, id ASC", 1_800_000_000_000);
  const entry = {
    backlog: n,
    pendingEligible: pending.n,
    pendingAfterRounds: dueRows.n,
    seedMs,
    rounds: ROUNDS,
    latencyMs: { p50: pct(latencies, 50), p95: pct(latencies, 95), max: Math.max(...latencies), all: latencies.map((x) => Number(x.toFixed(3))) },
    lastRound: lastStats,
    memory: mem,
    queryPlan: plan.map((p) => p.detail ?? JSON.stringify(p)),
  };
  report.sizes.push(entry);
  console.log(`[F02] backlog=${n} pending=${pending.n} P50=${entry.latencyMs.p50?.toFixed(2)}ms P95=${entry.latencyMs.p95?.toFixed(2)}ms rows=${lastStats.rows} queries=${lastStats.queries} rssDelta=${mem.rssDeltaKb}KB`);
  db.close();
  rmSync(root, { recursive: true, force: true });
}

if (OUT !== null) writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2).slice(0, 2000));
