#!/usr/bin/env node
/**
 * S5-M3.2 G01：长焦点多分布 EXACT 等价 + 计时。
 * 对照 tests/perf/legacy-select-recent-evidence.ts 旧全扫描，逐项比对 Top-K
 * （遗漏率必须为 0），记录诊断（策略/读行/SQL）与 P50/P95/P99。
 * 分布：稀疏填充词 / 稠密全命中 / Zipf / 长 CJK / 多会话项目 / 抑制洪流 /
 * index_partial / 长焦点无重合。默认每分布 2 万积压（主档 10 万见
 * s5m31-recent-evidence-equivalence.mjs）。
 * 用法：node scripts/perf/m32g-long-focus-distributions.mjs [--size 20000]
 *       [--rounds 7] [--only name1,name2] [--out report.json]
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
const SIZE = Number(arg('size', '20000'));
const ROUNDS = Number(arg('rounds', '7'));
const OUT = arg('out', null);
const ONLY = arg('only', null)?.split(',') ?? null;
const SRC = 'm32g-src';
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const FILLER = Array.from({ length: 80 }, (_, i) => `filler${i}`);
const LONG_FOCUS = `${FILLER.join(' ')} zebra9 斑马`;

const pct = (sorted, p) => (sorted.length === 0 ? null
  : Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(2)));

// 确定性伪随机（LCG），分布可复现。
function rng(seed) {
  let s = seed >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0xffffffff; };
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

function seedRows(db, conv, rows, projectId = null) {
  db.run('INSERT OR IGNORE INTO conversations(source_id,native_id,project_id) VALUES(?,?,?)', SRC, conv, projectId);
  if (projectId !== null) db.run('UPDATE conversations SET project_id=? WHERE source_id=? AND native_id=?', projectId, SRC, conv);
  const insEvent = db.raw.prepare(
    `INSERT INTO events(source_id,conversation_id,event_key,native_seq,occurred_ms,is_current,received_ms,
       kind,native_type,actor,phase,raw_encoding,raw_sha256,raw_len,text,index_partial,extract_status,extract_error)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insFts = db.raw.prepare('INSERT INTO event_fts(rowid,event_id,spaced) VALUES(?,?,?)');
  db.transaction(() => {
    rows.forEach((r, idx) => {
      const seq = r.seq ?? idx + 1;
      const at = r.at ?? NOW + seq;
      const res = insEvent.run(SRC, conv, `k-${conv}-${seq}`, seq, at, 1, at,
        'user_message', 'message', 'human', 'visible', 'source_bytes', 'sha',
        r.text.length, r.text, r.partial ? 1 : 0, 'pending', null);
      const id = Number(res.lastInsertRowid);
      // partial 行只索引截断前缀（模拟 64KiB 截断），尾部重要词不在 FTS 中。
      insFts.run(id, id, toSpaced(r.partial ? r.text.slice(0, 40) : r.text));
    });
  });
}

const TOPICS = ['咖啡', '会议', '旅行', '手机', '电脑', '预算', '城市', '音乐'];
const DISTRIBUTIONS = [
  {
    name: 'sparse83',
    seed(db, size) {
      const rows = [];
      for (let i = 1; i <= size; i += 1) {
        rows.push({ text: i === 100
          ? `关键结论 zebra9 斑马 ${FILLER.slice(0, 30).join(' ')}`
          : `事件记录 ${i} ${TOPICS[i % 8]} 偏好安排 ${FILLER[i % 80]} beta` });
      }
      seedRows(db, 'conv-a', rows);
      return { conversationId: 'conv-a', focusText: LONG_FOCUS };
    },
  },
  {
    name: 'dense83-allhit',
    seed(db, size) {
      // 每条都含全部 80 个 filler（Σdf≈80×size），仅分数靠 zebra/斑马 与新旧区分。
      const rows = [];
      for (let i = 1; i <= size; i += 1) {
        rows.push({ text: `记录 ${i} ${FILLER.join(' ')}${i % 997 === 0 ? ' zebra9' : ''}${i === 50 ? ' zebra9 斑马' : ''}` });
      }
      seedRows(db, 'conv-a', rows);
      return { conversationId: 'conv-a', focusText: LONG_FOCUS };
    },
  },
  {
    name: 'zipf83',
    seed(db, size) {
      const rand = rng(42);
      const rows = [];
      for (let i = 1; i <= size; i += 1) {
        const toks = [];
        for (let j = 0; j < 12; j += 1) {
          // Zipf 风格：低编号词高频
          const idx = Math.min(79, Math.floor(80 * Math.pow(rand(), 2.2)));
          toks.push(FILLER[idx]);
        }
        rows.push({ text: `事件 ${i} ${[...new Set(toks)].join(' ')} ${TOPICS[i % 8]}` });
      }
      rows[10] = { text: `关键 zebra9 斑马 ${FILLER.slice(40, 70).join(' ')}` };
      seedRows(db, 'conv-a', rows);
      return { conversationId: 'conv-a', focusText: LONG_FOCUS };
    },
  },
  {
    name: 'cjk-long60',
    seed(db, size) {
      const chars = [...'铁路信号联锁道岔轨道电路应答器列车运行控制系统调度集中行车指挥维修天窗施工防护驻站联络员现场防护员作业负责人'];
      const rand = rng(7);
      const rows = [];
      for (let i = 1; i <= size; i += 1) {
        const picked = Array.from({ length: 10 }, () => chars[Math.floor(rand() * chars.length)]).join('');
        rows.push({ text: `记录${i} ${picked} 备注` });
      }
      rows[20] = { text: `关键 ${chars.slice(0, 40).join('')}` };
      seedRows(db, 'conv-a', rows);
      return { conversationId: 'conv-a', focusText: chars.join('') };
    },
  },
  {
    name: 'multi-session-project',
    seed(db, size) {
      db.run("INSERT OR IGNORE INTO projects(id,name,aliases_json,status,updated_ms) VALUES('proj-g','proj-g','[]','active',?)", NOW);
      const per = Math.floor(size / 10);
      for (let c = 0; c < 10; c += 1) {
        const rows = [];
        for (let i = 1; i <= per; i += 1) {
          rows.push({ text: c === 3 && i === 10
            ? `关键结论 zebra9 斑马 ${FILLER.slice(0, 30).join(' ')}`
            : `事件 ${c}-${i} ${TOPICS[i % 8]} ${FILLER[(i + c) % 80]} beta`, at: NOW + c * 100000 + i });
        }
        seedRows(db, `conv-${c}`, rows, 'proj-g');
      }
      return { conversationId: 'conv-0', projectId: 'proj-g', focusText: LONG_FOCUS };
    },
  },
  {
    name: 'suppressed-long',
    seed(db, size, store) {
      const suppressedText = `秘密结论 ${FILLER.slice(0, 40).join(' ')} zebra9 斑马`;
      const rows = [];
      for (let i = 1; i <= size; i += 1) {
        rows.push({ text: i > size - 2000 ? suppressedText
          : i === 100 ? `关键结论 zebra9 斑马 ${FILLER.slice(0, 30).join(' ')}`
            : `事件记录 ${i} ${TOPICS[i % 8]} ${FILLER[i % 80]} beta` });
      }
      seedRows(db, 'conv-a', rows);
      db.run(
        `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state)
         VALUES(?,?,?,?,?,?,?,?,?)`,
        'ctl-g', 'global', '*', 'ctl-g',
        JSON.stringify([textSelector(db, store, suppressedText)]), 0, 0, NOW, 'blocked',
      );
      return { conversationId: 'conv-a', focusText: LONG_FOCUS };
    },
  },
  {
    name: 'partial-index-long',
    seed(db, size) {
      const rows = [];
      for (let i = 1; i <= size; i += 1) {
        rows.push(i % 5000 === 0
          ? { text: `${'长文本填充 '.repeat(10)}关键 zebra9 斑马 ${FILLER.slice(0, 35).join(' ')}`, partial: true }
          : { text: `事件记录 ${i} ${TOPICS[i % 8]} ${FILLER[i % 80]} beta` });
      }
      seedRows(db, 'conv-a', rows);
      return { conversationId: 'conv-a', focusText: LONG_FOCUS };
    },
  },
  {
    name: 'no-overlap-long83',
    seed(db, size) {
      const rows = [];
      for (let i = 1; i <= size; i += 1) rows.push({ text: `事件记录 ${i} ${TOPICS[i % 8]} 偏好安排 beta` });
      seedRows(db, 'conv-a', rows);
      return { conversationId: 'conv-a', focusText: LONG_FOCUS };
    },
  },
  {
    name: 'short-focus-typical',
    seed(db, size) {
      const rows = [];
      for (let i = 1; i <= size; i += 1) {
        rows.push({ text: i <= 10 ? `咖啡 偏好 记录 ${i}` : `事件记录 ${i} ${TOPICS[i % 8]} 偏好安排 ${FILLER[i % 80]} beta` });
      }
      seedRows(db, 'conv-a', rows);
      return { conversationId: 'conv-a', focusText: '咖啡偏好' };
    },
  },
];

const results = [];
for (const dist of DISTRIBUTIONS) {
  if (ONLY !== null && !ONLY.includes(dist.name)) continue;
  const root = mkdtempSync(join(tmpdir(), 'umcm-m32g-dist-'));
  try {
    const { db, store } = openCore(root);
    const seedStart = performance.now();
    const spec = dist.seed(db, SIZE, store);
    const seedMs = performance.now() - seedStart;
    const opts = {
      sourceId: SRC, conversationId: spec.conversationId, maxItems: 8, maxChars: 200,
      ...(spec.projectId ? { projectId: spec.projectId } : {}),
      focusText: spec.focusText,
    };
    const expected = selectRecentEvidenceLegacy(db, store, opts);
    const actual = selectRecentEvidence(db, store, opts);
    const exact = JSON.stringify(actual.items.map((i) => i.eventId))
      === JSON.stringify(expected.items.map((i) => i.eventId))
      && actual.extractionPending === expected.extractionPending;
    const latencies = [];
    for (let r = 0; r < ROUNDS; r += 1) {
      const t0 = performance.now();
      selectRecentEvidence(db, store, opts);
      latencies.push(performance.now() - t0);
    }
    latencies.sort((a, b) => a - b);
    const diag = selectRecentEvidenceDiagnostics.last;
    const row = {
      distribution: dist.name, size: SIZE, exact,
      topKConsistency: exact ? 1 : 0, omissionRate: exact ? 0 : null,
      focusTokens: diag.focusTokens, chunks: diag.chunks,
      strategy: diag.strategy ?? null, postingsRead: diag.postingsRead ?? null,
      dfSum: diag.dfSum ?? null,
      sqlQueries: diag.sqlQueries, rowsRead: diag.rowsRead,
      candidateRowsRead: diag.candidateRowsRead, fallbackRowsRead: diag.fallbackRowsRead,
      suppressedSkipped: diag.suppressedSkipped,
      boundTerminations: diag.boundTerminations, exhaustedGroups: diag.exhaustedGroups,
      seedMs: Number(seedMs.toFixed(1)),
      p50Ms: pct(latencies, 50), p95Ms: pct(latencies, 95), p99Ms: pct(latencies, 99),
      minMs: pct(latencies, 0),
    };
    results.push(row);
    console.log(JSON.stringify(row));
    if (!exact) process.exitCode = 1;
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const report = {
  generatedAt: new Date().toISOString(), node: process.version,
  size: SIZE, rounds: ROUNDS, equivalence: 'EXACT vs legacy full scan', results,
};
if (OUT) writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
