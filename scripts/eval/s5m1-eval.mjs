#!/usr/bin/env node
// S5-M1 Q01：确定性候选检索评测（不调用任何模型）。
// 指标：recall@1/5/10、MRR、候选去重率、命中路径覆盖；并与「仅词法 top-100」基线对照。
// 用法：node scripts/eval/s5m1-eval.mjs [--out <json路径>]
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const require = createRequire(join(root, 'package.json'));
const helpers = require(join(root, 'dist/tests/helpers.js'));
const { ingestBatch } = require(join(root, 'dist/src/core/ingest.js'));
const { parseBatch } = require(join(root, 'dist/src/contracts/events.js'));
const { applyMemoryUpdate } = require(join(root, 'dist/src/core/memory.js'));
const { parseMemoryUpdateRequest } = require(join(root, 'dist/src/contracts/memory.js'));
const { retrieveCandidates } = require(join(root, 'dist/src/core/candidates.js'));
const { buildRecallExpression, recallFragments } = require(join(root, 'dist/src/core/tokenize.js'));

const SRC = 's5m1-eval';
const CONV = 'eval';
const set = JSON.parse(readFileSync(join(here, 's5m1-evalset.json'), 'utf8'));
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const DAY = 86_400_000;

const core = helpers.openCore(helpers.tempRoot('umcm-eval-'));
core.store.registerSource({ sourceId: SRC, host: 'eval', profile: 'eval', version: '1', capabilities: {} });
const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, CONV, [
  helpers.envelope(SRC, CONV, { eventKey: 'k1', text: '评测初始化', actor: 'human' }),
])));

const add = (subjectKey, text, updatedMs) =>
  applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `op-${subjectKey}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey, kind: 'fact', text, userAuthorized: true,
  }), { owner: true, ...(updatedMs !== undefined ? { nowMs: updatedMs } : {}) });

add('rollback-window', '数据库迁移的回滚窗口是 30 分钟');
add('deploy-target', '生产环境部署目标是杭州机房');
add('cache-policy', '缓存策略采用 TTL 60 秒');
add('release-canary', '发布流程先做灰度发布再全量');
add('deploy-yesterday', '昨天完成了部署并记录了回滚窗口', NOW - DAY);
add('issue-recent', '最近 7 天发现的问题集中在缓存 TTL 过期', NOW - 2 * DAY);
add('migration-sha', '迁移脚本校验和记录在 SHA256SUMS 中');
for (let i = 0; i < set.noise.count; i += 1) add(`noise-${i}`, set.noise.template.replace('{i}', String(i)), NOW - 3 * DAY);
// 词法拥挤组：大量含相同查询词的噪声，验证「仅词法 top-100」会截断丢失目标。
// 长文档目标：词法 BM25 排名被大量短文档挤到 top-100 之外，验证多路径召回的补回能力。
add(set.longTarget.subjectKey, set.longTarget.text.replace('{pad}', '与结论无关的补充说明文本。'.repeat(30)), NOW - 5 * DAY);
for (let i = 0; i < set.lexicalCrowding.count; i += 1) add(`crowd-${i}`, set.lexicalCrowding.template.replace('{i}', String(i)), NOW - 4 * DAY);

const lexicalOnly = (query, limit) => {
  const expression = buildRecallExpression(recallFragments(query));
  if (expression.length === 0) return [];
  return core.db.all(
    `SELECT m.*, bm25(memory_fts) AS raw FROM memory_fts JOIN memories m ON m.id=memory_fts.memory_id
      WHERE memory_fts MATCH ? AND m.status='active' AND m.auto_recall=1 ORDER BY raw ASC, m.id ASC LIMIT ?`,
    expression, limit,
  );
};

const metrics = { engine: { r1: 0, r5: 0, r10: 0, r100: 0, mrr: 0, n: 0 }, lexical: { r1: 0, r5: 0, r10: 0, r100: 0, mrr: 0, n: 0 } };
const pathCoverage = {};
const rows = [];
const noAnswer = [];
for (const c of set.cases) {
  const result = retrieveCandidates(core.db, { text: c.query, nowMs: NOW, intent: 'auto_recall', maxCandidates: 100, perPathLimit: 100 });
  const keys = result.candidates.map((x) => x.row.subject_key);
  const lexKeys = lexicalOnly(c.query, 100).map((x) => x.subject_key);
  const score = (list) => {
    if (c.expect.length === 0) return { hit1: list.length === 0, hit5: list.length === 0, hit10: list.length === 0, rr: list.length === 0 ? 1 : 0 };
    const pos = list.findIndex((k) => c.expect.includes(k));
    return { hit1: pos >= 0 && pos < 1, hit5: pos >= 0 && pos < 5, hit10: pos >= 0 && pos < 10, hit100: pos >= 0, rr: pos >= 0 ? 1 / (pos + 1) : 0 };
  };
  const e = score(keys);
  const l = score(lexKeys);
  if (c.expect.length === 0) {
    noAnswer.push({ id: c.id, query: c.query, engineCandidates: keys.length, lexicalCandidates: lexKeys.length });
    continue;
  }
  for (const [bucket, s] of [[metrics.engine, e], [metrics.lexical, l]]) {
    bucket.n += 1;
    bucket.r1 += s.hit1 ? 1 : 0;
    bucket.r5 += s.hit5 ? 1 : 0;
    bucket.r10 += s.hit10 ? 1 : 0;
    bucket.r100 += s.hit100 ? 1 : 0;
    bucket.mrr += s.rr;
  }
  for (const p of result.diagnostics.pathsRun) pathCoverage[p] = (pathCoverage[p] ?? 0) + 1;
  rows.push({ id: c.id, query: c.query, expect: c.expect, engineTop3: keys.slice(0, 3), lexicalTop3: lexKeys.slice(0, 3), engineHit: e.hit100, lexicalHit: l.hit100, paths: result.diagnostics.pathsRun });
}
const norm = (b) => ({ recallAt1: +(b.r1 / b.n).toFixed(3), recallAt5: +(b.r5 / b.n).toFixed(3), recallAt10: +(b.r10 / b.n).toFixed(3), recallAt100: +(b.r100 / b.n).toFixed(3), mrr: +(b.mrr / b.n).toFixed(3), cases: b.n });
const out = { generatedAt: new Date(NOW).toISOString(), note: '确定性检索层评测；不含真实模型与真实宿主', memories: core.db.get('SELECT COUNT(*) n FROM memories').n, engine: norm(metrics.engine), lexicalOnlyBaseline: norm(metrics.lexical), pathCoverage, rows, noAnswer };
const outIdx = process.argv.indexOf('--out');
if (outIdx > 0) writeFileSync(process.argv[outIdx + 1], JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
core.close();
