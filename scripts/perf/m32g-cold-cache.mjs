#!/usr/bin/env node
/**
 * S5-M3.2 G02：冷缓存 / 首查专项。
 * 场景：大批量导入后首查、进程启动首查（子进程，SQLite 页缓存冷、OS 缓存热）、
 * FTS 索引重建后首查、PRAGMA shrink_memory 后首查、稳态、不同作用域
 * （own / 项目多会话 / 无项目）、单会话大量 vs 多会话、cache_size 对照。
 * 记录总时间、诊断读行/SQL、agg 与候选查询计划、页缓存配置、序列化耗时。
 * 说明：无法在本机可靠清空 OS 页缓存（无 root drop_caches 保证），
 * 「冷」指新连接/新进程的 SQLite 缓存冷；OS 层如实标注 warm。
 * 用法：node scripts/perf/m32g-cold-cache.mjs [--size 50000] [--out report.json]
 */
import { spawnSync } from 'node:child_process';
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
const { selectRecentEvidence, selectRecentEvidenceDiagnostics } = require(join(ROOT, 'dist/src/core/retrieve.js'));
const { toSpaced } = require(join(ROOT, 'dist/src/core/tokenize.js'));

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const SRC = 'm32g-cold-src';
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const FILLER = Array.from({ length: 80 }, (_, i) => `filler${i}`);
const LONG_FOCUS = `${FILLER.join(' ')} zebra9 斑马`;
const TOPICS = ['咖啡', '会议', '旅行', '手机', '电脑', '预算', '城市', '音乐'];
const ms = (x) => Number(x.toFixed(2));
function pct(sorted, p) {
  return sorted.length === 0 ? null
    : Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(2));
}

function openDb(root) {
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const db = new DbAdapter(paths.dbFile);
  db.applyPragmas();
  migrate(db, join(ROOT, 'migrations'));
  const store = new Store(db);
  store.ensureCoreSource();
  return { db, store, paths };
}

function seedConv(db, conv, size, projectId, offset = 0) {
  db.run('INSERT OR IGNORE INTO conversations(source_id,native_id,project_id) VALUES(?,?,?)', SRC, conv, projectId);
  if (projectId) db.run('UPDATE conversations SET project_id=? WHERE source_id=? AND native_id=?', projectId, SRC, conv);
  const insEvent = db.raw.prepare(
    `INSERT INTO events(source_id,conversation_id,event_key,native_seq,occurred_ms,is_current,received_ms,
       kind,native_type,actor,phase,raw_encoding,raw_sha256,raw_len,text,index_partial,extract_status,extract_error)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insFts = db.raw.prepare('INSERT INTO event_fts(rowid,event_id,spaced) VALUES(?,?,?)');
  db.transaction(() => {
    for (let i = 1; i <= size; i += 1) {
      const seq = offset + i;
      const text = i === 100
        ? `关键结论 zebra9 斑马 ${FILLER.slice(0, 30).join(' ')}`
        : `事件记录 ${seq} ${TOPICS[seq % 8]} 偏好安排 ${FILLER[seq % 80]} beta`;
      const r = insEvent.run(SRC, conv, `k-${conv}-${seq}`, seq, NOW + seq, 1, NOW + seq,
        'user_message', 'message', 'human', 'visible', 'source_bytes', 'sha',
        text.length, text, 0, 'pending', null);
      const id = Number(r.lastInsertRowid);
      insFts.run(id, id, toSpaced(text));
    }
  });
}

function measure(db, store, opts, rounds = 9) {
  const firstStart = performance.now();
  const first = selectRecentEvidence(db, store, opts);
  const firstMs = performance.now() - firstStart;
  const firstDiag = { ...selectRecentEvidenceDiagnostics.last };
  const serStart = performance.now();
  const serialized = JSON.stringify(first);
  const serializeMs = performance.now() - serStart;
  const times = [];
  for (let i = 0; i < rounds; i += 1) {
    const t0 = performance.now();
    selectRecentEvidence(db, store, opts);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return {
    firstMs: ms(firstMs), steadyP50Ms: pct(times, 50), steadyP95Ms: pct(times, 95),
    steadyP99Ms: pct(times, 99), items: first.items.length,
    serializeMs: ms(serializeMs), serializedBytes: serialized.length,
    diag: {
      strategy: firstDiag.strategy, dfSum: firstDiag.dfSum, sqlQueries: firstDiag.sqlQueries,
      rowsRead: firstDiag.rowsRead, candidateRowsRead: firstDiag.candidateRowsRead,
      postingsRead: firstDiag.postingsRead, groups: firstDiag.groups,
    },
  };
}

function pragmas(db) {
  const one = (name) => db.get(`PRAGMA ${name}`)?.[name];
  return {
    pageSize: one('page_size'), pageCount: one('page_count'),
    freelistCount: one('freelist_count'), cacheSize: one('cache_size'),
    journalMode: one('journal_mode'), mmapSize: one('mmap_size'),
    walAutocheckpoint: one('wal_autocheckpoint'),
  };
}

function queryPlans(db, conv) {
  const filters = `e.is_current=1 AND e.phase!='staging' AND e.actor IN ('human','assistant')
    AND (e.extract_error IS NULL OR e.extract_error NOT LIKE ?) AND e.text IS NOT NULL AND e.text!=''
    AND e.extract_status IN ('pending','running')`;
  const plan = (sql, ...params) => db.all(`EXPLAIN QUERY PLAN ${sql}`, ...params).map((r) => r.detail);
  const aggSql = `SELECT COUNT(*) n, COUNT(e.native_seq) nonnull, COUNT(DISTINCT e.native_seq) distinct_n,
      COALESCE(MAX(COALESCE(e.occurred_ms,e.received_ms)),0) max_at, COALESCE(SUM(e.index_partial),0) partial_n
     FROM events e WHERE ${filters} AND e.source_id=? AND e.conversation_id=?`;
  const aggTimes = [];
  for (let i = 0; i < 5; i += 1) {
    const t0 = performance.now();
    db.get(aggSql, 'forget_control:%', SRC, conv);
    aggTimes.push(performance.now() - t0);
  }
  aggTimes.sort((a, b) => a - b);
  const union = FILLER.slice(0, 4).map(() => 'SELECT rowid AS rid FROM event_fts WHERE event_fts MATCH ?').join(' UNION ALL ');
  return {
    aggPlan: plan(aggSql, 'forget_control:%', SRC, conv),
    aggMedianMs: ms(aggTimes[2]),
    postingsPlanSample: plan(
      `SELECT e.id, e.native_seq, p.c FROM (SELECT rid, COUNT(*) c FROM (${union}) GROUP BY rid) p
       JOIN events e ON e.id=p.rid WHERE ${filters} AND e.source_id=? AND e.conversation_id=?
       ORDER BY p.c DESC, e.native_seq DESC, e.id DESC LIMIT 512`,
      ...FILLER.slice(0, 4).map((t) => `"${t}"`), 'forget_control:%', SRC, conv,
    ),
  };
}

// 子进程模式：新进程打开既有库测启动首查（可选 cache_size）。
if (args.includes('--child')) {
  const root = arg('root', '');
  const conv = arg('conv', 'conv-big');
  const focus = arg('focus', 'long');
  const cacheSize = arg('cache-size', null);
  const openStart = performance.now();
  const { db, store } = openDb(root);
  if (cacheSize !== null) db.exec(`PRAGMA cache_size=${Number(cacheSize)}`);
  const openMs = performance.now() - openStart;
  const opts = {
    sourceId: SRC, conversationId: conv, maxItems: 8, maxChars: 200,
    ...(arg('project', null) ? { projectId: arg('project', null) } : {}),
    focusText: focus === 'long' ? LONG_FOCUS : '咖啡偏好',
  };
  const result = measure(db, store, opts);
  console.log(JSON.stringify({ openMs: ms(openMs), pragmas: pragmas(db), ...result }));
  db.close();
  process.exit(0);
}

const SIZE = Number(arg('size', '50000'));
const OUT = arg('out', null);
const root = mkdtempSync(join(tmpdir(), 'umcm-m32g-cold-'));
const scenarios = [];
try {
  const { db, store, paths } = openDb(root);
  store.registerSource({ sourceId: SRC, host: 'bench', profile: 'bench', version: '1', capabilities: {} });
  db.run("INSERT OR IGNORE INTO projects(id,name,aliases_json,status,updated_ms) VALUES('proj-cold','proj-cold','[]','active',?)", NOW);

  // 1) 大批量导入后首查（同进程，写缓存热）
  const importStart = performance.now();
  seedConv(db, 'conv-big', SIZE, 'proj-cold');
  const importMs = performance.now() - importStart;
  const longOpts = { sourceId: SRC, conversationId: 'conv-big', maxItems: 8, maxChars: 200, focusText: LONG_FOCUS };
  const shortOpts = { ...longOpts, focusText: '咖啡偏好' };
  scenarios.push({ name: 'import-then-first-long', importMs: ms(importMs), size: SIZE, ...measure(db, store, longOpts) });
  scenarios.push({ name: 'import-then-first-short', size: SIZE, ...measure(db, store, shortOpts) });
  scenarios.push({ name: 'no-focus-steady', size: SIZE, ...measure(db, store, { sourceId: SRC, conversationId: 'conv-big', maxItems: 8, maxChars: 200 }) });

  // 2) shrink_memory 后首查（SQLite 页缓存冷、OS 热）
  db.exec('PRAGMA shrink_memory');
  scenarios.push({ name: 'shrink-memory-first-long', size: SIZE, ...measure(db, store, longOpts) });

  // 3) FTS 索引重建后首查
  const rebuildStart = performance.now();
  db.exec("INSERT INTO event_fts(event_fts) VALUES('rebuild')");
  const rebuildMs = performance.now() - rebuildStart;
  scenarios.push({ name: 'fts-rebuild-then-first-long', rebuildMs: ms(rebuildMs), size: SIZE, ...measure(db, store, longOpts) });

  const plans = queryPlans(db, 'conv-big');
  const pragmaInfo = pragmas(db);
  const dbBytes = statSync(paths.dbFile).size;
  db.close();

  // 4) 进程启动首查（子进程）+ cache_size 对照
  for (const [name, extra] of [
    ['process-start-first-long', []],
    ['process-start-first-short', ['--focus', 'short']],
    ['process-start-cache-64mb', ['--cache-size', '-65536']],
    ['process-start-cache-2mb-default', ['--cache-size', '-2000']],
  ]) {
    const child = spawnSync(process.execPath,
      [fileURLToPath(import.meta.url), '--child', '--root', root, '--conv', 'conv-big', ...extra],
      { encoding: 'utf8', env: process.env });
    if (child.status !== 0) throw new Error(`child ${name} failed: ${child.stderr}`);
    scenarios.push({ name, size: SIZE, ...JSON.parse(child.stdout.trim().split('\n').at(-1)) });
  }

  // 5) 多会话项目 vs 单会话：另建库，50 会话 × SIZE/50
  const root2 = mkdtempSync(join(tmpdir(), 'umcm-m32g-cold-multi-'));
  try {
    const multi = openDb(root2);
    multi.store.registerSource({ sourceId: SRC, host: 'bench', profile: 'bench', version: '1', capabilities: {} });
    multi.db.run("INSERT OR IGNORE INTO projects(id,name,aliases_json,status,updated_ms) VALUES('proj-cold','proj-cold','[]','active',?)", NOW);
    const convs = 50;
    const per = Math.floor(SIZE / convs);
    const seedStart = performance.now();
    for (let c = 0; c < convs; c += 1) seedConv(multi.db, `conv-${c}`, per, 'proj-cold', c * per);
    const multiSeedMs = performance.now() - seedStart;
    scenarios.push({
      name: 'multi-session-project-long', size: SIZE, conversations: convs, perConversation: per,
      seedMs: ms(multiSeedMs),
      ...measure(multi.db, multi.store, {
        sourceId: SRC, conversationId: 'conv-0', projectId: 'proj-cold',
        maxItems: 8, maxChars: 200, focusText: LONG_FOCUS,
      }),
    });
    scenarios.push({
      name: 'multi-session-own-only-long', size: SIZE, conversations: convs, perConversation: per,
      ...measure(multi.db, multi.store, {
        sourceId: SRC, conversationId: 'conv-0', maxItems: 8, maxChars: 200, focusText: LONG_FOCUS,
      }),
    });
    scenarios.push({
      name: 'multi-session-project-short', size: SIZE, conversations: convs, perConversation: per,
      ...measure(multi.db, multi.store, {
        sourceId: SRC, conversationId: 'conv-0', projectId: 'proj-cold',
        maxItems: 8, maxChars: 200, focusText: '咖啡偏好',
      }),
    });
    multi.db.close();
    // 多会话库进程启动首查
    const child = spawnSync(process.execPath,
      [fileURLToPath(import.meta.url), '--child', '--root', root2, '--conv', 'conv-0', '--project', 'proj-cold'],
      { encoding: 'utf8', env: process.env });
    if (child.status !== 0) throw new Error(`child multi failed: ${child.stderr}`);
    scenarios.push({ name: 'process-start-multi-project-long', size: SIZE, ...JSON.parse(child.stdout.trim().split('\n').at(-1)) });
  } finally {
    rmSync(root2, { recursive: true, force: true });
  }

  const report = {
    generatedAt: new Date().toISOString(), node: process.version, size: SIZE,
    coldDefinition: 'new connection/process SQLite page cache cold; OS page cache warm (not cleared)',
    dbBytes, pragmas: pragmaInfo, queryPlans: plans, scenarios,
  };
  for (const s of scenarios) console.log(JSON.stringify(s));
  console.log(JSON.stringify({ queryPlans: plans, pragmas: pragmaInfo, dbBytes }));
  if (OUT) writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
