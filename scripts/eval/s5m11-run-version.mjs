#!/usr/bin/env node
// S5-M1.1 Q01/Q02：同一数据、查询、作用域、预算、标签与环境下，
// 对指定版本执行候选集、最终排序、实际 ContextPlan 三层评测。
// 用法：node scripts/eval/s5m11-run-version.mjs --version-root <app> --name <name> --out <json>
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (name) => argv[argv.indexOf(name) + 1];
const versionRoot = arg('--version-root');
const versionName = arg('--name');
const outPath = arg('--out');
const hasArg = (name) => argv.includes(name);
const enabledPaths = !hasArg('--paths') ? undefined : arg('--paths').split(',').filter(Boolean);
const rankingVariant = arg('--variant');
if (!versionRoot || !versionName || !outPath) throw new Error('missing --version-root/--name/--out');

process.env.UMCM_TIMEZONE = 'Asia/Shanghai';
const require = createRequire(join(versionRoot, 'package.json'));
const helpers = require(join(versionRoot, 'dist/tests/helpers.js'));
const { ingestBatch } = require(join(versionRoot, 'dist/src/core/ingest.js'));
const { parseBatch } = require(join(versionRoot, 'dist/src/contracts/events.js'));
const { applyMemoryUpdate, reindexMemory } = require(join(versionRoot, 'dist/src/core/memory.js'));
const { parseMemoryUpdateRequest } = require(join(versionRoot, 'dist/src/contracts/memory.js'));
const { applyProjectWrite } = require(join(versionRoot, 'dist/src/core/task.js'));
const { parseProjectWriteRequest } = require(join(versionRoot, 'dist/src/contracts/task.js'));
const { selectMemories } = require(join(versionRoot, 'dist/src/core/retrieve.js'));
const { planContext } = require(join(versionRoot, 'dist/src/core/context.js'));
const { parseContextRequest } = require(join(versionRoot, 'dist/src/contracts/context.js'));
const { conversationScopeId } = require(join(versionRoot, 'dist/src/core/identity.js'));
let retrieveCandidates = null;
try { ({ retrieveCandidates } = require(join(versionRoot, 'dist/src/core/candidates.js'))); } catch { /* S5-RC 无统一候选引擎 */ }
const currentRoot = join(here, '..', '..');
const currentRequire = createRequire(join(currentRoot, 'package.json'));
const { buildRecallExpression, recallFragments } = currentRequire(join(currentRoot, 'dist/src/core/tokenize.js'));

const set = JSON.parse(readFileSync(join(here, 's5m11-evalset.json'), 'utf8'));
const NOW = Date.parse(set.now);
const DAY = 86_400_000;
const SRC = 's5m11-eval';
const QUERY_CONV = 'query';
const root = helpers.tempRoot(`umcm-${versionName}-`);
const core = helpers.openCore(root);
core.store.registerSource({ sourceId: SRC, host: 'eval', profile: 'eval', version: '1', capabilities: {} });

const projects = {};
for (const [alias, name] of [['p1', '项目一'], ['p2', '项目二']]) {
  projects[alias] = applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
    operationId: `create-${alias}`, sourceId: SRC, action: 'create', name,
  }), { owner: true, nowMs: NOW - 30 * DAY }).receipt.projectId;
}

const occurred = {
  yesterday: Date.UTC(2026, 11, 13, 2),
  last_month: Date.UTC(2026, 10, 20, 3),
  this_week: Date.UTC(2026, 11, 10, 3),
  last_year: Date.UTC(2025, 11, 20, 3),
  date: Date.UTC(2026, 10, 28, 3),
};
const eventIds = new Map();
const conversations = ['global', 'p1', 'p2'];
for (const conv of conversations) {
  const facts = set.facts.filter((f) => (f.project ?? 'global') === conv);
  for (let i = 0; i < facts.length; i += 60) {
    const chunk = facts.slice(i, i + 60);
    const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, conv, chunk.map((f) => helpers.envelope(SRC, conv, {
      eventKey: `fact-${f.key}`, text: f.eventText, actor: 'human', occurredAtMs: f.occurred ? occurred[f.occurred] : NOW - 10 * DAY,
    })))));
    receipt.committed.forEach((c, idx) => eventIds.set(chunk[idx].key, c.eventId));
  }
}
for (const alias of ['p1', 'p2']) {
  applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
    operationId: `bind-${alias}`, sourceId: SRC, action: 'bind', projectId: projects[alias],
    conversation: { sourceId: SRC, conversationId: alias }, userAuthorized: true,
  }), { owner: true, nowMs: NOW - 29 * DAY });
}

const memoryIds = new Map();
for (const f of set.facts) {
  const scope = f.scope === 'project' ? 'project' : 'global';
  const scopeId = f.scope === 'project' ? projects[f.project] : '*';
  const eventId = eventIds.get(f.key);
  const quote = core.db.get('SELECT text FROM events WHERE id=?', eventId).text;
  const updatedMs = f.occurred === 'last_year' ? NOW - 2 * DAY : NOW - 20 * DAY + (memoryIds.size % 10) * DAY;
  const out = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `op-${f.key}`, sourceId: SRC, action: 'create', scope, scopeId,
    subjectKey: f.key, kind: 'fact', text: f.text, keywords: f.keywords,
    evidenceRefs: [{ eventId, quote, role: 'direct' }], userAuthorized: true,
  }), { owner: true, nowMs: updatedMs });
  const id = out.memoryId;
  core.db.run('UPDATE memories SET evidence=?, authority=?, updated_ms=? WHERE id=?', f.evidence, f.authority, updatedMs, id);
  reindexMemory(core.db, id);
  memoryIds.set(f.key, id);
}
for (let i = 0; i < set.noise.count; i += 1) {
  applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `noise-${i}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey: `noise-${i}`, kind: 'fact', text: set.noise.template.replace('{i}', String(i)), userAuthorized: true,
  }), { owner: true, nowMs: NOW - 3 * DAY });
}

const keyById = new Map([...memoryIds].map(([key, id]) => [id, key]));
const lexical = (q, projectId) => {
  const expression = buildRecallExpression(recallFragments(q.query));
  if (expression.length === 0) return [];
  const params = [expression, NOW, NOW, projectId ?? '', conversationScopeId(SRC, QUERY_CONV)];
  return core.db.all(
    `SELECT m.*, bm25(memory_fts) AS raw FROM memory_fts JOIN memories m ON m.id=memory_fts.memory_id
      WHERE memory_fts MATCH ? AND m.status='active' AND m.auto_recall=1
        AND (m.valid_from_ms IS NULL OR m.valid_from_ms<=?) AND (m.valid_to_ms IS NULL OR m.valid_to_ms>?)
        AND (m.scope='global' OR (m.scope='project' AND m.scope_id=?) OR (m.scope='conversation' AND m.scope_id=?))
      ORDER BY raw ASC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC LIMIT 100`, ...params,
  ).map((r) => r.subject_key);
};
const percentile = (values, p) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
};
const mean = (values) => values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
const rankMetrics = (list, expect) => {
  const pos = list.findIndex((k) => expect.includes(k));
  const out = { mrr: pos >= 0 ? 1 / (pos + 1) : 0 };
  for (const k of [1, 5, 10, 20]) {
    const hit = pos >= 0 && pos < k;
    out[`recallAt${k}`] = hit ? 1 : 0;
    out[`ndcgAt${k}`] = hit ? 1 / Math.log2(pos + 2) : 0;
    out[`precisionAt${k}`] = hit ? 1 / k : 0;
  }
  return out;
};

const rows = [];
for (const q of set.queries) {
  const projectId = q.project ? projects[q.project] : undefined;
  const base = {
    text: q.query, nowMs: NOW, intent: 'auto_recall', conversationKey: conversationScopeId(SRC, QUERY_CONV),
    ...(projectId !== undefined ? { projectId } : {}), maxCandidates: 100, perPathLimit: 100,
    ...(enabledPaths !== undefined ? { enabledPaths } : {}),
    ...(rankingVariant !== undefined ? { rankingVariant } : {}),
  };
  let candidateKeys = null;
  let candidateDetails = null;
  let candidateMs = null;
  if (retrieveCandidates !== null) {
    const t0 = performance.now();
    const result = retrieveCandidates(core.db, base);
    candidateMs = performance.now() - t0;
    candidateKeys = result.candidates.map((c) => c.row.subject_key);
    candidateDetails = result.candidates.map((c) => ({ key: c.row.subject_key, score: c.score, paths: c.explain.paths, admission: c.explain.admission, factors: c.explain.factors }));
  }
  const t1 = performance.now();
  const ranked = selectMemories(core.db, {
    store: core.store, userText: q.query, conversationKey: conversationScopeId(SRC, QUERY_CONV),
    visibleMemoryIds: [], nowMs: NOW, maxCandidates: 20,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(enabledPaths !== undefined ? { enabledPaths } : {}),
    ...(rankingVariant !== undefined ? { rankingVariant } : {}),
  });
  const rankingMs = performance.now() - t1;
  const rankingKeys = ranked.map((c) => c.row.subject_key);
  const t2 = performance.now();
  const plan = planContext(core.db, core.store, parseContextRequest({
    sourceId: SRC, conversationId: QUERY_CONV, turnKey: `turn-${q.id}`, requestKey: `req-${q.id}`,
    mode: 'tool', userText: q.query, maxExtraTokens: 800,
    ...(projectId !== undefined ? { projectId } : {}),
  }), NOW, {
    ...(enabledPaths !== undefined ? { enabledPaths } : {}),
    ...(rankingVariant !== undefined ? { rankingVariant } : {}),
  });
  const planMs = performance.now() - t2;
  const planKeys = plan.blocks.filter((b) => b.kind === 'memory').flatMap((b) => b.refs.map((r) => keyById.get(r.split('@')[0].replace('memory:', '')))).filter(Boolean);
  const t3 = performance.now();
  const lexicalKeys = lexical(q, projectId);
  const lexicalMs = performance.now() - t3;
  rows.push({
    id: q.id, split: q.split, type: q.type, query: q.query, expect: q.expect, project: q.project,
    candidateKeys, candidateDetails, rankingKeys, planKeys, lexicalKeys,
    candidateMs, rankingMs, planMs, lexicalMs,
    estimatedTokens: plan.estimatedTokens, budget: plan.budget,
  });
}

function summarize(subset) {
  const valid = subset.filter((r) => r.expect.length > 0);
  const noAnswer = subset.filter((r) => r.expect.length === 0);
  const aggregate = (name, getter) => {
    const vals = valid.map((r) => rankMetrics(getter(r), r.expect));
    const out = { cases: valid.length };
    for (const key of ['recallAt1', 'recallAt5', 'recallAt10', 'recallAt20', 'mrr', 'ndcgAt1', 'ndcgAt5', 'ndcgAt10', 'ndcgAt20', 'precisionAt1', 'precisionAt5', 'precisionAt10', 'precisionAt20']) out[key] = mean(vals.map((v) => v[key]));
    return [name, out];
  };
  const planCoverage = mean(valid.map((r) => r.planKeys.some((k) => r.expect.includes(k)) ? 1 : 0));
  const planMemoryBlocks = valid.reduce((n, r) => n + r.planKeys.length, 0);
  const planRelevantBlocks = valid.reduce((n, r) => n + r.planKeys.filter((k) => r.expect.includes(k)).length, 0);
  return {
    validCases: valid.length,
    noAnswerCases: noAnswer.length,
    candidate: retrieveCandidates === null ? null : aggregate('candidate', (r) => r.candidateKeys)[1],
    ranking: aggregate('ranking', (r) => r.rankingKeys)[1],
    lexical: aggregate('lexical', (r) => r.lexicalKeys)[1],
    budgetFactCoverage: planCoverage,
    planRelevantBlocks,
    planMemoryBlocks,
    planIrrelevantBlockRatio: planMemoryBlocks === 0 ? 0 : 1 - planRelevantBlocks / planMemoryBlocks,
    noAnswerRankingInjectionRate: mean(noAnswer.map((r) => r.rankingKeys.length > 0 ? 1 : 0)),
    noAnswerPlanInjectionRate: mean(noAnswer.map((r) => r.planKeys.length > 0 ? 1 : 0)),
    latencyMs: {
      candidate: { mean: mean(subset.map((r) => r.candidateMs).filter((v) => v !== null)), p95: percentile(subset.map((r) => r.candidateMs).filter((v) => v !== null), 0.95) },
      ranking: { mean: mean(subset.map((r) => r.rankingMs)), p95: percentile(subset.map((r) => r.rankingMs), 0.95) },
      plan: { mean: mean(subset.map((r) => r.planMs)), p95: percentile(subset.map((r) => r.planMs), 0.95) },
      lexical: { mean: mean(subset.map((r) => r.lexicalMs)), p95: percentile(subset.map((r) => r.lexicalMs), 0.95) },
    },
  };
}
const byType = {};
for (const type of [...new Set(set.queries.map((q) => q.type))]) byType[type] = summarize(rows.filter((r) => r.type === type));
const output = {
  generatedAt: new Date().toISOString(), version: versionName, versionRoot,
  evaluation: { enabledPaths: enabledPaths ?? null, rankingVariant: rankingVariant ?? 'm11' },
  environment: { node: process.version, platform: process.platform, arch: process.arch, now: set.now, timeZone: process.env.UMCM_TIMEZONE },
  data: { facts: set.facts.length, noise: set.noise.count, memories: core.db.get('SELECT COUNT(*) n FROM memories').n, events: core.db.get('SELECT COUNT(*) n FROM events').n },
  labels: { valid: set.queries.filter((q) => q.expect.length > 0).length, noAnswer: set.queries.filter((q) => q.expect.length === 0).length, method: '人工先验标签；未使用当前引擎输出生成标签' },
  candidateApiAvailable: retrieveCandidates !== null,
  overall: summarize(rows), dev: summarize(rows.filter((r) => r.split === 'dev')),
  independent: summarize(rows.filter((r) => r.split === 'independent')), byType, rows,
};
writeFileSync(outPath, JSON.stringify(output, null, 2));
console.log(JSON.stringify({ version: versionName, overall: output.overall, dev: output.dev, independent: output.independent }, null, 2));
core.close();
helpers.removeRoot(root);
