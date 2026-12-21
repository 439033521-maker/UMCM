// S5-M1.1：把已完成的跨版本评测 JSON 汇总为可审查的 JSON/CSV/Markdown。
// 只读取评测输出，不重新运行引擎，不生成或回填标签。
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const value = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
};
const inputRoot = resolve(value('--input', process.env.S5M11_EVAL_ROOT ?? '/tmp/s5m11-eval/latest'));
const outDir = resolve(value('--out', join(here, '../../tests/evidence/s5m11')));
const load = (relative) => JSON.parse(readFileSync(join(inputRoot, relative), 'utf8'));
const fixed = (number) => number === null || number === undefined ? '' : Number(number).toFixed(4);
const pct = (number) => number === null || number === undefined ? 'N/A' : `${(Number(number) * 100).toFixed(2)}%`;
const sha = (text) => createHash('sha256').update(text).digest('hex');

const groups = {
  default: ['default/default1.json', 'default/default2.json', 'default/stable1.json', 'default/stable2.json'],
  variants: [
    'variants/legacy.json', 'variants/m11.json', 'variants/m11_no_lexical.json',
    'variants/m11_lexical_primary.json', 'variants/rrf.json', 'variants/rrf_evidence.json',
    'variants/rrf_scope.json', 'variants/rrf_temporal.json', 'variants/rrf_relevance.json',
  ],
  ablation: [
    'ablation/all.json', 'ablation/no-lexical.json', 'ablation/no-subject.json',
    'ablation/no-temporal.json', 'ablation/no-scope.json', 'ablation/no-evidence.json',
    'ablation/no-recent.json', 'ablation/no-exact.json', 'ablation/lexical-only.json',
    'ablation/subject-only.json', 'ablation/temporal-only.json', 'ablation/exact-only.json',
  ],
  versions: ['versions/rc.json', 'versions/rc1.json', 'versions/rc2.json', 'versions/rc3.json', 'versions/m1.json', 'versions/m11-final.json'],
};
const runs = [];
for (const [group, files] of Object.entries(groups)) {
  for (const relative of files) {
    const data = load(relative);
    runs.push({ group, relative, data });
  }
}
const splitMetric = (data, split) => {
  const value = data[split];
  const ranking = value.ranking;
  return {
    validCases: value.validCases,
    noAnswerCases: value.noAnswerCases,
    recallAt1: ranking.recallAt1,
    recallAt5: ranking.recallAt5,
    recallAt10: ranking.recallAt10,
    recallAt20: ranking.recallAt20,
    mrr: ranking.mrr,
    ndcgAt1: ranking.ndcgAt1,
    ndcgAt5: ranking.ndcgAt5,
    ndcgAt10: ranking.ndcgAt10,
    ndcgAt20: ranking.ndcgAt20,
    precisionAt1: ranking.precisionAt1,
    precisionAt5: ranking.precisionAt5,
    precisionAt10: ranking.precisionAt10,
    precisionAt20: ranking.precisionAt20,
    budgetFactCoverage: value.budgetFactCoverage,
    planRelevantBlocks: value.planRelevantBlocks,
    planMemoryBlocks: value.planMemoryBlocks,
    planIrrelevantBlockRatio: value.planIrrelevantBlockRatio,
    noAnswerRankingInjectionRate: value.noAnswerRankingInjectionRate,
    noAnswerPlanInjectionRate: value.noAnswerPlanInjectionRate,
    candidateP95Ms: value.latencyMs.candidate.p95,
    rankingP95Ms: value.latencyMs.ranking.p95,
    planP95Ms: value.latencyMs.plan.p95,
  };
};
const rows = [];
for (const run of runs) {
  for (const split of ['overall', 'dev', 'independent']) {
    rows.push({ group: run.group, run: run.data.version, relative: run.relative, split, ...splitMetric(run.data, split) });
  }
}
const csvColumns = Object.keys(rows[0]);
const csv = [csvColumns.join(','), ...rows.map((row) => csvColumns.map((key) => {
  const value = row[key];
  return typeof value === 'number' ? String(value) : JSON.stringify(value ?? '');
}).join(','))].join('\n') + '\n';

const default1 = load('default/default1.json');
const default2 = load('default/default2.json');
const stable1 = load('default/stable1.json');
const stable2 = load('default/stable2.json');
const rowIdentity = (data) => data.rows.map((row) => JSON.stringify({
  id: row.id, split: row.split, type: row.type, query: row.query, expect: row.expect,
  candidateKeys: row.candidateKeys, rankingKeys: row.rankingKeys, planKeys: row.planKeys, lexicalKeys: row.lexicalKeys,
}));
const repeat = (left, right) => {
  const a = rowIdentity(left); const b = rowIdentity(right);
  return { equal: JSON.stringify(a) === JSON.stringify(b), differences: a.reduce((n, item, index) => n + (item === b[index] ? 0 : 1), 0) };
};
const repeatability = {
  default1VsDefault2: repeat(default1, default2),
  stable1VsStable2: repeat(stable1, stable2),
};
const quantile = (values, q) => {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[index];
};
const candidateDetails = default1.rows.flatMap((row) => row.candidateDetails ?? []);
const top1 = default1.rows.map((row) => row.candidateDetails?.[0]).filter(Boolean);
const scoreDistribution = {
  candidates: candidateDetails.length,
  note: 'candidateDetails 是 retrieveCandidates 返回的准入后候选；不能据此计算准入前拒绝率。',
  top1Score: {
    count: top1.length,
    min: top1.length ? Math.min(...top1.map((item) => item.score)) : null,
    p50: quantile(top1.map((item) => item.score), 0.5),
    p95: quantile(top1.map((item) => item.score), 0.95),
    max: top1.length ? Math.max(...top1.map((item) => item.score)) : null,
  },
  top1PathCount: Object.fromEntries([...new Set(top1.map((item) => item.paths.length))].sort((a, b) => a - b).map((count) => [count, top1.filter((item) => item.paths.length === count).length])),
  top1PathCombination: Object.fromEntries([...new Set(top1.map((item) => item.paths.join('+')))].sort().map((key) => [key, top1.filter((item) => item.paths.join('+') === key).length])),
};
const errors = {
  rankingMisses: default1.rows.filter((row) => row.expect.length > 0 && !row.expect.every((key) => row.rankingKeys.includes(key))).map((row) => ({
    id: row.id, split: row.split, type: row.type, query: row.query, expect: row.expect, rankingKeys: row.rankingKeys, planKeys: row.planKeys,
  })),
  planMisses: default1.rows.filter((row) => row.expect.length > 0 && !row.expect.every((key) => row.planKeys.includes(key))).map((row) => ({
    id: row.id, split: row.split, type: row.type, query: row.query, expect: row.expect, rankingKeys: row.rankingKeys, planKeys: row.planKeys,
  })),
  noAnswerRankingInjections: default1.rows.filter((row) => row.expect.length === 0 && row.rankingKeys.length > 0).map((row) => ({ id: row.id, type: row.type, query: row.query, rankingKeys: row.rankingKeys })),
  noAnswerPlanInjections: default1.rows.filter((row) => row.expect.length === 0 && row.planKeys.length > 0).map((row) => ({ id: row.id, type: row.type, query: row.query, planKeys: row.planKeys })),
};
const byType = Object.fromEntries(Object.entries(default1.byType).map(([type, value]) => [type, splitMetric({ overall: value }, 'overall')]));
const summary = {
  purpose: 'S5-M1.1 评测汇总；标签为人工预标，汇总脚本不生成或回填标签。',
  generatedAt: new Date().toISOString(),
  inputRoot,
  inputDigest: sha(JSON.stringify(runs.map((run) => ({ relative: run.relative, generatedAt: run.data.generatedAt, overall: run.data.overall })))),
  dataset: default1.data,
  labels: default1.labels,
  evaluation: default1.evaluation,
  environment: default1.environment,
  repeatability,
  default: {
    overall: splitMetric(default1, 'overall'),
    dev: splitMetric(default1, 'dev'),
    independent: splitMetric(default1, 'independent'),
    lexicalOverall: default1.overall.lexical,
    byType,
    latencyMs: default1.overall.latencyMs,
    scoreDistribution,
    errors,
  },
  variants: runs.filter((run) => run.group === 'variants').map((run) => ({ run: run.data.version, overall: splitMetric(run.data, 'overall'), dev: splitMetric(run.data, 'dev'), independent: splitMetric(run.data, 'independent') })),
  ablation: runs.filter((run) => run.group === 'ablation').map((run) => ({ run: run.data.version, enabledPaths: run.data.evaluation.enabledPaths, overall: splitMetric(run.data, 'overall'), dev: splitMetric(run.data, 'dev'), independent: splitMetric(run.data, 'independent') })),
  versions: runs.filter((run) => run.group === 'versions').map((run) => ({ run: run.data.version, relative: run.relative, overall: splitMetric(run.data, 'overall'), dev: splitMetric(run.data, 'dev'), independent: splitMetric(run.data, 'independent') })),
};

const metricTable = (items, label = 'run') => [
  `| ${label} | R@1 | R@5 | R@10 | R@20 | MRR | nDCG@20 | P@20 | 预算事实覆盖 | Plan无关块 | NA排序注入 | NA计划注入 |`,
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...items.map((item) => `| ${item.run ?? item.label} | ${fixed(item.overall.recallAt1)} | ${fixed(item.overall.recallAt5)} | ${fixed(item.overall.recallAt10)} | ${fixed(item.overall.recallAt20)} | ${fixed(item.overall.mrr)} | ${fixed(item.overall.ndcgAt20)} | ${fixed(item.overall.precisionAt20)} | ${fixed(item.overall.budgetFactCoverage)} | ${fixed(item.overall.planIrrelevantBlockRatio)} | ${fixed(item.overall.noAnswerRankingInjectionRate)} | ${fixed(item.overall.noAnswerPlanInjectionRate)} |`),
].join('\n');
const splitTable = (data) => [
  '| split | R@1 | R@20 | MRR | nDCG@20 | P@20 | 预算事实覆盖 | Plan无关块 | NA计划注入 |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
  ...['overall', 'dev', 'independent'].map((split) => { const metric = splitMetric(data, split); return `| ${split} | ${fixed(metric.recallAt1)} | ${fixed(metric.recallAt20)} | ${fixed(metric.mrr)} | ${fixed(metric.ndcgAt20)} | ${fixed(metric.precisionAt20)} | ${fixed(metric.budgetFactCoverage)} | ${fixed(metric.planIrrelevantBlockRatio)} | ${fixed(metric.noAnswerPlanInjectionRate)} |`; }),
].join('\n');
const byTypeTable = [
  '| type | valid | R@1 | R@20 | MRR | nDCG@20 | 预算事实覆盖 | Plan无关块 |',
  '|---|---:|---:|---:|---:|---:|---:|---:|',
  ...Object.entries(byType).map(([type, metric]) => `| ${type} | ${metric.validCases} | ${fixed(metric.recallAt1)} | ${fixed(metric.recallAt20)} | ${fixed(metric.mrr)} | ${fixed(metric.ndcgAt20)} | ${fixed(metric.budgetFactCoverage)} | ${fixed(metric.planIrrelevantBlockRatio)} |`),
].join('\n');
const errorLines = (items) => items.length === 0 ? '- 无。' : items.map((item) => `- ${item.id} [${item.split}/${item.type}] ${item.query}；expect=${JSON.stringify(item.expect)}；ranking=${JSON.stringify(item.rankingKeys)}；plan=${JSON.stringify(item.planKeys)}`).join('\n');
const markdown = `# S5-M1.1 评测汇总\n\n- 生成时间：${summary.generatedAt}\n- 数据：${default1.data.facts} 人工事实、${default1.data.noise} 条无关流水、${default1.data.memories} 条记忆、${default1.data.events} 条事件。\n- 标签：${default1.labels.valid} 个有效查询、${default1.labels.noAnswer} 个无答案查询；${default1.labels.method}\n- 环境：Node ${default1.environment.node}，${default1.environment.platform}/${default1.environment.arch}，固定 now=${default1.environment.now}，时区=${default1.environment.timeZone}。\n- 本文件只汇总既有输出，不重跑引擎，不生成或回填标签。\n\n## 默认方案与重复性\n\n${splitTable(default1)}\n\n- default1/default2 行差异：${repeatability.default1VsDefault2.differences}；stable1/stable2 行差异：${repeatability.stable1VsStable2.differences}。\n- 纯词法基线 overall：R@1 ${fixed(default1.overall.lexical.recallAt1)}，R@20 ${fixed(default1.overall.lexical.recallAt20)}，MRR ${fixed(default1.overall.lexical.mrr)}，nDCG@20 ${fixed(default1.overall.lexical.ndcgAt20)}。\n- 默认延迟 P95：candidate ${fixed(default1.overall.latencyMs.candidate.p95)}ms，ranking ${fixed(default1.overall.latencyMs.ranking.p95)}ms，plan ${fixed(default1.overall.latencyMs.plan.p95)}ms。\n\n## 排序方案对照（overall）\n\n${metricTable(summary.variants)}\n\n## 路径消融（overall）\n\n${metricTable(summary.ablation)}\n\n## 跨版本对照（overall）\n\n${metricTable(summary.versions)}\n\n## 默认方案按查询类型\n\n${byTypeTable}\n\n## 分数与路径分布\n\n- 准入后候选详情数：${scoreDistribution.candidates}。${scoreDistribution.note}\n- top1 分数：min ${fixed(scoreDistribution.top1Score.min)}，p50 ${fixed(scoreDistribution.top1Score.p50)}，p95 ${fixed(scoreDistribution.top1Score.p95)}，max ${fixed(scoreDistribution.top1Score.max)}。\n- top1 路径数分布：${JSON.stringify(scoreDistribution.top1PathCount)}。\n- top1 路径组合：${JSON.stringify(scoreDistribution.top1PathCombination)}。\n\n## 默认方案错误记忆\n\n### 排序未覆盖\n\n${errorLines(errors.rankingMisses)}\n\n### ContextPlan 未覆盖\n\n${errorLines(errors.planMisses)}\n\n### 无答案排序注入\n\n${errorLines(errors.noAnswerRankingInjections)}\n\n### 无答案 ContextPlan 注入\n\n${errorLines(errors.noAnswerPlanInjections)}\n\n## 限制\n\n- 这是 Linux/x64 沙箱中的确定性检索层评测，不是手机实机、真实模型或完整跨 Agent 体验。\n- Precision@K 按每个查询只有一个或少量相关事实计算，数值天然较低；应结合预算事实覆盖与无关块比例解释。\n- S5-RC 的 UUID tie 会造成小幅运行波动；M1.1 已改用稳定业务键 tie-break。\n`;
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, 'eval-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
writeFileSync(join(outDir, 'eval-summary.csv'), csv);
writeFileSync(join(outDir, 'eval-summary.md'), markdown);
console.log(JSON.stringify({ outDir, runs: runs.length, rows: rows.length, inputDigest: summary.inputDigest, repeatability, errors: Object.fromEntries(Object.entries(errors).map(([key, value]) => [key, value.length])) }, null, 2));
