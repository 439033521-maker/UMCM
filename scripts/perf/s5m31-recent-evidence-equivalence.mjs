#!/usr/bin/env node
/**
 * S5-M3.1 G01–G04：有焦点近期证据等价性 + 规模计时。
 *
 * 对照：tests/perf/legacy-select-recent-evidence.ts 的旧全扫描实现（逐字快照）。
 * 每个场景逐项比对 Top-K 输出（EXACT 要求完全一致，遗漏率 0），并记录
 * 生产路径的 SQL 次数 / 读行数（selectRecentEvidenceDiagnostics）与
 * P50/P95/P99 耗时。默认 10 万级单会话积压一档。
 *
 * 用法：node scripts/perf/s5m31-recent-evidence-equivalence.mjs
 *        [--size 100000] [--rounds 9] [--out report.json]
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
const { resolveConfig, pathsOf, ensureDirs } = require(join(ROOT, 'dist/src/runtime/config.js'));
const { selectRecentEvidence, selectRecentEvidenceDiagnostics } = require(join(ROOT, 'dist/src/core/retrieve.js'));
const { selectRecentEvidenceLegacy } = require(join(ROOT, 'dist/tests/perf/legacy-select-recent-evidence.js'));
const { toSpaced } = require(join(ROOT, 'dist/src/core/tokenize.js'));
const { textSelector } = require(join(ROOT, 'dist/src/core/controls.js'));

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const SIZE = Number(arg('size', '100000'));
const ROUNDS = Number(arg('rounds', '9'));
const OUT = arg('out', null);
const SRC = 'm31-bench-src';
const CONV = 'conv-bench';
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const TOPICS = ['咖啡', '会议', '旅行', '手机', '电脑', '预算', '城市', '音乐'];
const SUPPRESSED_TEXT = '咖啡 偏好 秘密 结论 记录';

function pct(sorted, p) {
  if (sorted.length === 0) return null;
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(2));
}

function openCore(root) {
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const db = new DbAdapter(paths.dbFile);
  db.applyPragmas();
  migrate(db, join(ROOT, 'migrations'));
  const store = new Store(db);
  store.ensureCoreSource();
  store.registerSource({ sourceId: SRC, host: 'bench', profile: 'bench', version: '1', capabilities: {} });
  return { db, store };
}

function seed(db, size) {
  db.run('INSERT INTO conversations(source_id,native_id,project_id) VALUES(?,?,NULL)', SRC, CONV);
  const insEvent = db.raw.prepare(
    `INSERT INTO events(source_id,conversation_id,event_key,native_seq,occurred_ms,is_current,received_ms,
       kind,native_type,actor,phase,raw_encoding,raw_sha256,raw_len,text,index_partial,extract_status,extract_error)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insFts = db.raw.prepare('INSERT INTO event_fts(rowid,event_id,spaced) VALUES(?,?,?)');
  const filler = Array.from({ length: 80 }, (_, i) => `filler${i}`);
  db.transaction(() => {
    for (let i = 1; i <= size; i += 1) {
      let text;
      if (i <= 10) text = `咖啡 偏好 记录 ${i}`; // 旧合格正分
      else if (i > size - 5000) text = SUPPRESSED_TEXT; // 近期 5000 条高分被抑制
      else if (i === 100) text = `关键结论 zebra9 斑马 ${filler.slice(0, 30).join(' ')}`;
      else text = `事件记录 ${i} ${TOPICS[i % TOPICS.length]} 偏好安排 ${filler[i % 80]} beta`;
      const r = insEvent.run(
        SRC, CONV, `k-${i}`, i, NOW + i, 1, NOW + i,
        'user_message', 'message', 'human', 'visible',
        'source_bytes', 'sha', text.length, text, 0, 'pending', null,
      );
      const id = Number(r.lastInsertRowid);
      insFts.run(id, id, toSpaced(text));
    }
  });
}

const root = mkdtempSync(join(tmpdir(), 'umcm-m31-bench-'));
try {
  const { db, store } = openCore(root);
  const seedStart = performance.now();
  seed(db, SIZE);
  const seedMs = performance.now() - seedStart;
  const filler = Array.from({ length: 80 }, (_, i) => `filler${i}`);
  // 前四档无文本控制（典型路径）；最后一档插入控制，测抑制重载。
  const scenarios = [
    { name: 'typical-short-focus', focusText: '咖啡偏好' },
    { name: 'long-focus-86tok-tail-important', focusText: `${filler.join(' ')} zebra9 斑马` },
    { name: 'no-lexical-overlap', focusText: 'quantum zebra9x 斑马纹' },
    { name: 'empty-focus', focusText: undefined },
    { name: 'suppressed-mass-5000', focusText: '咖啡偏好秘密结论', suppress: true },
  ];
  const results = [];
  for (const scenario of scenarios) {
    if (scenario.suppress) {
      db.run(
        `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state)
         VALUES(?,?,?,?,?,?,?,?,?)`,
        'ctl-bench', 'global', '*', 'ctl-bench',
        JSON.stringify([textSelector(db, store, SUPPRESSED_TEXT)]), 0, 0, NOW, 'blocked',
      );
    }
    const opts = {
      sourceId: SRC, conversationId: CONV, maxItems: 8, maxChars: 200,
      ...(scenario.focusText !== undefined ? { focusText: scenario.focusText } : {}),
    };
    const expected = selectRecentEvidenceLegacy(db, store, opts);
    const actual = selectRecentEvidence(db, store, opts);
    const exact = JSON.stringify(actual.items.map((i) => i.eventId))
      === JSON.stringify(expected.items.map((i) => i.eventId))
      && actual.extractionPending === expected.extractionPending;
    const latencies = [];
    for (let round = 0; round < ROUNDS; round += 1) {
      const start = performance.now();
      selectRecentEvidence(db, store, opts);
      latencies.push(performance.now() - start);
    }
    latencies.sort((a, b) => a - b);
    const legacyStart = performance.now();
    selectRecentEvidenceLegacy(db, store, opts);
    const legacyMs = performance.now() - legacyStart;
    const diag = selectRecentEvidenceDiagnostics.last;
    const row = {
      scenario: scenario.name,
      size: SIZE,
      exact,
      topKConsistency: exact ? 1 : 0,
      omissionRate: exact ? 0 : null,
      errors: exact ? 0 : 1,
      focusTokens: diag.focusTokens,
      chunks: diag.chunks,
      sqlQueries: diag.sqlQueries,
      rowsRead: diag.rowsRead,
      candidateRowsRead: diag.candidateRowsRead,
      fallbackRowsRead: diag.fallbackRowsRead,
      suppressedSkipped: diag.suppressedSkipped,
      boundTerminations: diag.boundTerminations,
      exhaustedGroups: diag.exhaustedGroups,
      p50Ms: pct(latencies, 50),
      p95Ms: pct(latencies, 95),
      p99Ms: pct(latencies, 99),
      legacyFullScanMs: Number(legacyMs.toFixed(2)),
    };
    results.push(row);
    console.log(JSON.stringify(row));
    if (!exact) process.exitCode = 1;
  }
  const report = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    size: SIZE,
    rounds: ROUNDS,
    seedMs: Number(seedMs.toFixed(1)),
    equivalence: 'EXACT',
    results,
  };
  if (OUT) writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
  db.close();
} finally {
  rmSync(root, { recursive: true, force: true });
}
