#!/usr/bin/env node
// S5-M1.1-Final F03：记忆质量评测（新口径）。
//
// 与 scripts/eval/s5m11-run-version.mjs 的关系：
//   - 原评测集 scripts/eval/s5m11-evalset.json 与原脚本保持不变，旧口径仍由原脚本产出；
//   - 本脚本可对「原评测集」或「Final 专项评测集」执行，并同时输出旧口径与新口径，
//     两套口径分别报告，不做跨口径数字比较。
//
// 新口径要点：
//   1. ContextPlan 中无法映射到目标事实键的记忆（噪声/其它记忆）不再被排除，
//      一律计入注入量、相关性、噪声与预算统计（以 unmapped:<memoryId> 标记）。
//   2. 分别报告 Recall Any、Recall All、Precision、MRR、nDCG 与预算内事实覆盖率。
//   3. 无答案查询单独统计实际错误注入率（候选层 / 排序层 / ContextPlan 层）。
//
// 用法：node scripts/eval/s5m11-final-eval.mjs --set <evalset.json> --name <name> --out <json>
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (name) => argv[argv.indexOf(name) + 1];
const setPath = arg('--set') ?? join(here, 's5m11-final-evalset.json');
const versionName = arg('--name') ?? 'final';
const outPath = arg('--out');
const rankingVariant = argv.includes('--variant') ? arg('--variant') : undefined;
if (!outPath) throw new Error('missing --out');

process.env.UMCM_TIMEZONE = 'Asia/Shanghai';
const root0 = join(here, '..', '..');
const require = createRequire(join(root0, 'package.json'));
const helpers = require(join(root0, 'dist/tests/helpers.js'));
const { ingestBatch } = require(join(root0, 'dist/src/core/ingest.js'));
const { parseBatch } = require(join(root0, 'dist/src/contracts/events.js'));
const { applyMemoryUpdate, reindexMemory } = require(join(root0, 'dist/src/core/memory.js'));
const { parseMemoryUpdateRequest } = require(join(root0, 'dist/src/contracts/memory.js'));
const { applyProjectWrite } = require(join(root0, 'dist/src/core/task.js'));
const { parseProjectWriteRequest } = require(join(root0, 'dist/src/contracts/task.js'));
const { selectMemories } = require(join(root0, 'dist/src/core/retrieve.js'));
const { planContext } = require(join(root0, 'dist/src/core/context.js'));
const { parseContextRequest } = require(join(root0, 'dist/src/contracts/context.js'));
const { conversationScopeId } = require(join(root0, 'dist/src/core/identity.js'));
const { retrieveCandidates } = require(join(root0, 'dist/src/core/candidates.js'));
const { buildRecallExpression, recallFragments } = require(join(root0, 'dist/src/core/tokenize.js'));

const set = JSON.parse(readFileSync(setPath, 'utf8'));
const NOW = Date.parse(set.now);
const DAY = 86_400_000;
const SRC = 's5m11-final-eval';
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
const convOf = (f) => f.conv ?? f.project ?? 'global';

// 事件：按会话分组、每批 ≤60 条；extraEvents 作为同一事实的补充证据事件。
const eventIds = new Map();
const extraEventIds = new Map();
const byConv = new Map();
for (const f of set.facts) {
  const conv = convOf(f);
  if (!byConv.has(conv)) byConv.set(conv, []);
  byConv.get(conv).push({ key: f.key, text: f.eventText, occurred: f.occurred ? occurred[f.occurred] : NOW - 10 * DAY });
  (f.extraEvents ?? []).forEach((x, i) => {
    byConv.get(conv).push({ key: `${f.key}#extra${i}`, text: x.text, occurred: x.occurred ? occurred[x.occurred] : NOW - 9 * DAY });
  });
}
for (const [conv, items] of byConv) {
  for (let i = 0; i < items.length; i += 60) {
    const chunk = items.slice(i, i + 60);
    const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, conv, chunk.map((it) => helpers.envelope(SRC, conv, {
      eventKey: `fact-${it.key}`, text: it.text, actor: 'human', occurredAtMs: it.occurred,
    })))));
    receipt.committed.forEach((c, idx) => {
      const k = chunk[idx].key;
      if (k.includes('#extra')) extraEventIds.set(k, c.eventId);
      else eventIds.set(k, c.eventId);
    });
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
  const quoteOf = (id) => core.db.get('SELECT text FROM events WHERE id=?', id).text;
  const evidenceRefs = [{ eventId, quote: quoteOf(eventId), role: 'direct' }];
  (f.extraEvents ?? []).forEach((_, i) => {
    const eid = extraEventIds.get(`${f.key}#extra${i}`);
    evidenceRefs.push({ eventId: eid, quote: quoteOf(eid), role: 'support' });
  });
  const updatedMs = f.updatedMs ? Date.parse(f.updatedMs) : f.occurred === 'last_year' ? NOW - 2 * DAY : NOW - 20 * DAY + (memoryIds.size % 10) * DAY;
  const out = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `op-${f.key}`, sourceId: SRC, action: 'create', scope, scopeId,
    subjectKey: f.key, kind: 'fact', text: f.text, keywords: f.keywords ?? [],
    evidenceRefs, userAuthorized: true,
  }), { owner: true, nowMs: updatedMs });
  const id = out.memoryId;
  core.db.run(
    'UPDATE memories SET evidence=?, authority=?, updated_ms=?, valid_from_ms=?, valid_to_ms=? WHERE id=?',
    f.evidence, f.authority, updatedMs,
    f.validFromMs ? Date.parse(f.validFromMs) : null,
    f.validToMs ? Date.parse(f.validToMs) : null,
    id,
  );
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

const mean = (values) => values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
const percentile = (values, p) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
};

// 旧口径：与 s5m11-run-version.mjs 的 rankMetrics 完全一致（单命中、命中即 1）。
const legacyRankMetrics = (list, expect) => {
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

// 新口径：多正确事实、Any/All 分离、Precision 以实际返回条数为分母、nDCG 以 IDCG 归一。
const newRankMetrics = (list, expect) => {
  const exp = new Set(expect);
  const rel = list.map((k) => (exp.has(k) ? 1 : 0));
  const firstPos = rel.findIndex((v) => v === 1);
  const out = { mrr: firstPos >= 0 ? 1 / (firstPos + 1) : 0 };
  for (const k of [1, 5, 10, 20]) {
    const top = rel.slice(0, k);
    const hits = top.reduce((a, b) => a + b, 0);
    out[`recallAnyAt${k}`] = hits > 0 ? 1 : 0;
    out[`recallAllAt${k}`] = hits === exp.size ? 1 : 0;
    out[`precisionAt${k}`] = top.length === 0 ? 0 : hits / top.length;
    const dcg = top.reduce((acc, g, i) => acc + g / Math.log2(i + 2), 0);
    const ideal = Math.min(exp.size, k);
    const idcg = Array.from({ length: ideal }, (_, i) => 1 / Math.log2(i + 2)).reduce((a, b) => a + b, 0);
    out[`ndcgAt${k}`] = idcg === 0 ? 0 : dcg / idcg;
  }
  return out;
};

const rows = [];
for (const q of set.queries) {
  const projectId = q.project ? projects[q.project] : undefined;
  const base = {
    text: q.query, nowMs: NOW, intent: 'auto_recall', conversationKey: conversationScopeId(SRC, QUERY_CONV),
    ...(projectId !== undefined ? { projectId } : {}), maxCandidates: 100, perPathLimit: 100,
    ...(rankingVariant !== undefined ? { rankingVariant } : {}),
  };
  const t0 = performance.now();
  const result = retrieveCandidates(core.db, base);
  const candidateMs = performance.now() - t0;
  const candidateKeys = result.candidates.map((c) => c.row.subject_key);

  const t1 = performance.now();
  const ranked = selectMemories(core.db, {
    store: core.store, userText: q.query, conversationKey: conversationScopeId(SRC, QUERY_CONV),
    visibleMemoryIds: [], nowMs: NOW, maxCandidates: 20,
    ...(projectId !== undefined ? { projectId } : {}),
    ...(rankingVariant !== undefined ? { rankingVariant } : {}),
  });
  const rankingMs = performance.now() - t1;
  const rankingKeys = ranked.map((c) => c.row.subject_key);

  const t2 = performance.now();
  const plan = planContext(core.db, core.store, parseContextRequest({
    sourceId: SRC, conversationId: QUERY_CONV, turnKey: `turn-${q.id}`, requestKey: `req-${q.id}`,
    mode: 'tool', userText: q.query, maxExtraTokens: 800,
    ...(projectId !== undefined ? { projectId } : {}),
  }), NOW, rankingVariant !== undefined ? { rankingVariant } : {});
  const planMs = performance.now() - t2;
  // F03：无法映射到目标事实键的记忆不得被排除，统一以 unmapped:<id> 计入注入量与噪声。
  const planMemoryRefs = plan.blocks.filter((b) => b.kind === 'memory').flatMap((b) => b.refs);
  const planKeysAll = planMemoryRefs.map((r) => {
    const id = r.split('@')[0].replace('memory:', '');
    return keyById.get(id) ?? `unmapped:${id}`;
  });
  const planUnmapped = planKeysAll.filter((k) => k.startsWith('unmapped:')).length;

  const t3 = performance.now();
  const lexicalKeys = lexical(q, projectId);
  const lexicalMs = performance.now() - t3;

  rows.push({
    id: q.id, split: q.split, type: q.type, query: q.query, expect: q.expect, project: q.project,
    candidateKeys, rankingKeys, planKeys: planKeysAll, planUnmapped, lexicalKeys,
    candidateMs, rankingMs, planMs, lexicalMs,
    estimatedTokens: plan.estimatedTokens, budget: plan.budget,
  });
}

const LAYERS = { candidate: (r) => r.candidateKeys, ranking: (r) => r.rankingKeys, plan: (r) => r.planKeys, lexical: (r) => r.lexicalKeys };

function summarize(subset) {
  const answered = subset.filter((r) => r.expect.length > 0);
  const noAnswer = subset.filter((r) => r.expect.length === 0);
  const legacy = {};
  const modern = {};
  for (const [layer, getter] of Object.entries(LAYERS)) {
    const lv = answered.map((r) => legacyRankMetrics(getter(r), r.expect));
    const nv = answered.map((r) => newRankMetrics(getter(r), r.expect));
    const l = { cases: answered.length };
    for (const key of ['recallAt1', 'recallAt5', 'recallAt10', 'recallAt20', 'mrr', 'ndcgAt1', 'ndcgAt5', 'ndcgAt10', 'ndcgAt20', 'precisionAt1', 'precisionAt5', 'precisionAt10', 'precisionAt20']) l[key] = mean(lv.map((v) => v[key]));
    legacy[layer] = l;
    const m = { cases: answered.length };
    for (const key of ['recallAnyAt1', 'recallAnyAt5', 'recallAnyAt10', 'recallAnyAt20', 'recallAllAt1', 'recallAllAt5', 'recallAllAt10', 'recallAllAt20', 'mrr', 'ndcgAt1', 'ndcgAt5', 'ndcgAt10', 'ndcgAt20', 'precisionAt1', 'precisionAt5', 'precisionAt10', 'precisionAt20']) m[key] = mean(nv.map((v) => v[key]));
    modern[layer] = m;
  }
  // ContextPlan 注入统计：全部注入记忆（含无法映射者）均计入。
  const planInjected = answered.reduce((n, r) => n + r.planKeys.length, 0);
  const planRelevant = answered.reduce((n, r) => n + r.planKeys.filter((k) => r.expect.includes(k)).length, 0);
  const planUnmapped = answered.reduce((n, r) => n + r.planUnmapped, 0);
  const budgetCoverage = mean(answered.map((r) => {
    const hit = r.planKeys.filter((k) => r.expect.includes(k)).length;
    return r.expect.length === 0 ? null : hit / r.expect.length;
  }).filter((v) => v !== null));
  const budgetCoverageAll = mean(answered.map((r) => (r.expect.every((k) => r.planKeys.includes(k)) ? 1 : 0)));
  return {
    answeredCases: answered.length,
    noAnswerCases: noAnswer.length,
    legacy,
    modern,
    plan: {
      injectedMemoryBlocks: planInjected,
      relevantBlocks: planRelevant,
      unmappedBlocks: planUnmapped,
      irrelevantBlockRatio: planInjected === 0 ? 0 : 1 - planRelevant / planInjected,
      budgetFactCoverage: budgetCoverage,
      budgetFactCoverageAll: budgetCoverageAll,
    },
    noAnswer: {
      candidateInjectionRate: mean(noAnswer.map((r) => r.candidateKeys.length > 0 ? 1 : 0)),
      rankingInjectionRate: mean(noAnswer.map((r) => r.rankingKeys.length > 0 ? 1 : 0)),
      planInjectionRate: mean(noAnswer.map((r) => r.planKeys.length > 0 ? 1 : 0)),
      planInjectedBlocks: noAnswer.reduce((n, r) => n + r.planKeys.length, 0),
    },
    latencyMs: {
      candidate: { mean: mean(subset.map((r) => r.candidateMs)), p95: percentile(subset.map((r) => r.candidateMs), 0.95) },
      ranking: { mean: mean(subset.map((r) => r.rankingMs)), p95: percentile(subset.map((r) => r.rankingMs), 0.95) },
      plan: { mean: mean(subset.map((r) => r.planMs)), p95: percentile(subset.map((r) => r.planMs), 0.95) },
      lexical: { mean: mean(subset.map((r) => r.lexicalMs)), p95: percentile(subset.map((r) => r.lexicalMs), 0.95) },
    },
  };
}

const byType = {};
for (const type of [...new Set(set.queries.map((q) => q.type))]) byType[type] = summarize(rows.filter((r) => r.type === type));
const output = {
  generatedAt: new Date().toISOString(),
  version: versionName,
  rankingVariant: rankingVariant ?? 'm11',
  evalSet: setPath,
  evalSetName: set.name ?? null,
  environment: { node: process.version, platform: process.platform, arch: process.arch, now: set.now, timeZone: process.env.UMCM_TIMEZONE },
  data: {
    facts: set.facts.length, noise: set.noise.count,
    memories: core.db.get('SELECT COUNT(*) n FROM memories').n,
    events: core.db.get('SELECT COUNT(*) n FROM events').n,
  },
  labels: {
    answered: set.queries.filter((q) => q.expect.length > 0).length,
    multiFact: set.queries.filter((q) => q.expect.length > 1).length,
    noAnswer: set.queries.filter((q) => q.expect.length === 0).length,
    method: '人工先验标签；未使用当前引擎输出生成标签',
  },
  caliber: {
    legacy: '旧口径：单命中判定（任一正确事实命中即记 1），Precision 分母为截断位置 k；ContextPlan 仅统计可映射到目标事实键的记忆。',
    modern: '新口径：Recall Any/All 分离、Precision 分母为实际返回条数、nDCG 以 IDCG 归一；ContextPlan 全部注入记忆（含无法映射者）计入注入量、相关性与噪声统计。',
    note: '两套口径分别报告，不做跨口径数字比较。',
  },
  overall: summarize(rows),
  byType,
  rows,
};
writeFileSync(outPath, JSON.stringify(output, null, 2));
console.log(JSON.stringify({ version: versionName, evalSet: set.name, labels: output.labels, overall: output.overall }, null, 2));
core.close();
helpers.removeRoot(root);
