#!/usr/bin/env node
// M3.1 独立泛化评测集：规模统计 + 结构/防泄漏校验（无依赖，JSON 可解析性一并验证）。
// 用法：node scripts/eval/m31/stats.mjs [--json]
// 校验失败时退出码为 1 并在 stderr 列出问题；成功时打印统计（默认人类可读，--json 输出 JSON）。
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const load = (name) => JSON.parse(readFileSync(join(here, name), 'utf8'));
const errors = [];
const check = (cond, msg) => { if (!cond) errors.push(msg); };
const countBy = (rows, key) => {
  const out = {};
  for (const r of rows) { const k = typeof key === 'function' ? key(r) : r[key]; out[k] = (out[k] ?? 0) + 1; }
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
};
const countTags = (rows, field) => {
  const out = {};
  for (const r of rows) for (const t of r[field] ?? []) out[t] = (out[t] ?? 0) + 1;
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
};
// 分组字段不得跨 split（防泄漏核心不变量）
const checkGroupSplit = (rows, field, label) => {
  const seen = new Map();
  for (const r of rows) {
    if (seen.has(r[field]) && seen.get(r[field]) !== r.split) {
      errors.push(`${label}: ${field}=${r[field]} 跨 split (${seen.get(r[field])} vs ${r.split})`);
    }
    seen.set(r[field], r.split);
  }
};
const uniqueIds = (rows, label) => {
  const ids = rows.map((r) => r.id);
  check(new Set(ids).size === ids.length, `${label}: id 重复`);
};

/* ---------------- retrieval ---------------- */
const retrieval = load('retrieval-new.json');
const { factGroups, facts, cases: rcases } = retrieval;
check(rcases.length >= 240, `retrieval: 查询数 ${rcases.length} < 240`);
uniqueIds(rcases, 'retrieval.cases'); uniqueIds(facts, 'retrieval.facts');
const factById = new Map(facts.map((f) => [f.id, f]));
const groupById = new Map(factGroups.map((g) => [g.factGroup, g]));
for (const f of facts) {
  check(Boolean(f.text && f.subject && f.attribute), `retrieval fact ${f.id}: 缺 text/subject/attribute`);
  check(Boolean(f.scope?.type && f.scope?.id), `retrieval fact ${f.id}: 缺 scope`);
  check(Boolean(f.time?.validFrom && f.time?.observedAt && f.time?.temporalStatus), `retrieval fact ${f.id}: 缺 time`);
  const grp = groupById.get(f.factGroup);
  check(Boolean(grp), `retrieval fact ${f.id}: factGroup 不存在`);
  if (grp) {
    check(grp.split === f.split && grp.entityGroup === f.entityGroup && grp.domain === f.domain,
      `retrieval fact ${f.id}: 与 factGroup 分组字段不一致`);
    const evIds = new Set((grp.evidence ?? []).map((e) => e.id));
    check((f.evidenceRefs ?? []).every((id) => evIds.has(id)), `retrieval fact ${f.id}: evidenceRefs 指向不存在的证据`);
    check((grp.evidence ?? []).every((e) => e.quote && e.actor), `retrieval group ${grp.factGroup}: 证据缺 quote/actor`);
  }
}
const seenQueries = new Set();
for (const c of rcases) {
  check(!seenQueries.has(c.query), `retrieval case ${c.id}: 查询文本重复`);
  seenQueries.add(c.query);
  check(c.noAnswer === (c.answerFactIds.length === 0), `retrieval case ${c.id}: noAnswer 与 answerFactIds 不一致`);
  for (const id of c.answerFactIds) {
    const f = factById.get(id);
    check(Boolean(f), `retrieval case ${c.id}: 答案事实 ${id} 不存在`);
    if (f) check(f.split === c.split && f.factGroup === c.factGroup, `retrieval case ${c.id}: 答案事实跨 split/factGroup`);
  }
  check(c.answerFactIds.every((id) => c.candidateFactIds.includes(id)), `retrieval case ${c.id}: candidateFactIds 未包含答案`);
  check(c.distractorFactIds.every((id) => !c.answerFactIds.includes(id)), `retrieval case ${c.id}: distractor 与答案重叠`);
  for (const field of ['factGroup', 'entityGroup', 'patternGroup', 'domain', 'split']) {
    check(Boolean(c[field]), `retrieval case ${c.id}: 缺分组字段 ${field}`);
  }
}
checkGroupSplit(rcases, 'factGroup', 'retrieval');
checkGroupSplit(rcases, 'entityGroup', 'retrieval');
checkGroupSplit(rcases, 'patternGroup', 'retrieval');
checkGroupSplit(facts, 'entityGroup', 'retrieval.facts');
for (const domain of retrieval.meta.holdoutOnlyDomains ?? []) {
  check(rcases.filter((c) => c.domain === domain).every((c) => c.split === 'holdout'),
    `retrieval: holdout 专属领域 ${domain} 出现在 dev`);
  check(rcases.some((c) => c.domain === domain), `retrieval: holdout 专属领域 ${domain} 无案例`);
}

/* ---------------- merge ---------------- */
const merge = load('merge-new.json');
const mcases = merge.cases;
check(mcases.length >= 150, `merge: 场景数 ${mcases.length} < 150`);
uniqueIds(mcases, 'merge.cases');
checkGroupSplit(mcases, 'patternGroup', 'merge');
const RELATIONS = new Set(merge.meta.relationVocabulary);
const BEHAVIORS = new Set(merge.meta.writeBehaviorVocabulary);
for (const c of mcases) {
  check(RELATIONS.has(c.expectedRelation), `merge case ${c.id}: 未知关系 ${c.expectedRelation}`);
  check(BEHAVIORS.has(c.expectedWriteBehavior), `merge case ${c.id}: 未知写入行为 ${c.expectedWriteBehavior}`);
  check(c.expectedAutoMergeAllowed === (c.expectedRelation === 'identical'),
    `merge case ${c.id}: 仅 identical 允许自动归并`);
  for (const side of ['factA', 'factB']) {
    const f = c[side];
    check(Boolean(f.text && f.subjectKey && f.scope && f.scopeId && f.validFrom && f.temporalStatus && f.status),
      `merge case ${c.id} ${side}: 缺字段`);
  }
  check(Boolean(c.rationale), `merge case ${c.id}: 缺 rationale`);
}
const blockerCounts = countTags(mcases, 'hardBlockers');
for (const b of ['number', 'time', 'state', 'subject', 'scope', 'negation', 'plan_vs_completed', 'like_vs_own', 'self_vs_other']) {
  check((blockerCounts[b] ?? 0) > 0, `merge: 硬阻断类型 ${b} 无覆盖`);
}
for (const r of RELATIONS) check(mcases.some((c) => c.expectedRelation === r), `merge: 关系 ${r} 无覆盖`);

/* ---------------- extract ---------------- */
const extract = load('extract-new.json');
const ecases = extract.cases;
check(ecases.length >= 100, `extract: 场景数 ${ecases.length} < 100`);
uniqueIds(ecases, 'extract.cases');
checkGroupSplit(ecases, 'patternGroup', 'extract');
for (const c of ecases) {
  check(c.dialogue.length >= 2, `extract case ${c.id}: 非多轮对话`);
  check(new Set(c.dialogue.map((t) => t.role)).size >= 2, `extract case ${c.id}: 对话角色单一`);
  check(Array.isArray(c.shouldNotExtract) && c.shouldNotExtract.length > 0, `extract case ${c.id}: 缺 shouldNotExtract`);
  for (const x of c.expectedExtractions) {
    check(Boolean(x.text && x.subject && x.attribute && x.status && x.temporalStatus && x.scope?.type),
      `extract case ${c.id}: 期望提取缺字段`);
    check(Boolean(x.targetMemory?.action && x.targetMemory?.subjectKey && x.writeBehavior),
      `extract case ${c.id}: 缺 targetMemory/writeBehavior`);
    const turns = x.evidence?.turns ?? [];
    check(turns.length > 0 && turns.every((t) => c.dialogue[t]), `extract case ${c.id}: 证据轮次非法`);
    const quote = turns.map((t) => c.dialogue[t].text).join(' ');
    check(x.evidence.quote === quote, `extract case ${c.id}: 证据 quote 与对话原文不一致`);
  }
  for (const x of c.shouldNotExtract) {
    check(Boolean(x.text && x.reason) && x.writeBehavior === 'no_write', `extract case ${c.id}: shouldNotExtract 缺字段`);
  }
}

/* 跨集防泄漏：holdout 专属领域关键词不得出现在 merge/extract 的 dev 案例 */
const TIDAL = ['潮间带', '盐沼', '碱蓬', '招潮蟹', '沉积物', '水位计', '牡蛎礁', '红树林', '夜鹭', '微塑料', '潮汐表', '样方', '滩面'];
for (const c of mcases) {
  if (c.split === 'dev') check(!TIDAL.some((k) => (c.factA.text + c.factB.text).includes(k)),
    `merge case ${c.id}: holdout 专属领域关键词出现在 dev`);
}
for (const c of ecases) {
  if (c.split === 'dev') check(!TIDAL.some((k) => c.dialogue.map((t) => t.text).join('').includes(k)),
    `extract case ${c.id}: holdout 专属领域关键词出现在 dev`);
}

const summary = {
  retrieval: {
    factGroups: factGroups.length, facts: facts.length, cases: rcases.length,
    noAnswer: rcases.filter((c) => c.noAnswer).length,
    bySplit: countBy(rcases, 'split'),
    byDomain: countBy(rcases, 'domain'),
    byDomainSplit: Object.fromEntries([...new Set(rcases.map((c) => c.domain))].sort().map((d) => [
      d, countBy(rcases.filter((c) => c.domain === d), 'split')])),
    byPattern: countBy(rcases, 'pattern'),
    byTag: countTags(rcases, 'challengeTags'),
  },
  merge: {
    cases: mcases.length, bySplit: countBy(mcases, 'split'),
    byRelation: countBy(mcases, 'expectedRelation'),
    byWriteBehavior: countBy(mcases, 'expectedWriteBehavior'),
    byHardBlocker: blockerCounts,
    autoMergeAllowed: mcases.filter((c) => c.expectedAutoMergeAllowed).length,
  },
  extract: {
    cases: ecases.length, bySplit: countBy(ecases, 'split'),
    byDomain: countBy(ecases, 'domain'),
    byTag: countTags(ecases, 'challengeTags'),
    expectedExtractions: ecases.reduce((s, c) => s + c.expectedExtractions.length, 0),
    shouldNotExtract: ecases.reduce((s, c) => s + c.shouldNotExtract.length, 0),
    emptyExpectedCases: ecases.filter((c) => c.expectedExtractions.length === 0).length,
  },
  errors,
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  const line = (label, obj) => console.log(`${label}: ${Object.entries(obj).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join('  ')}`);
  console.log(`retrieval: factGroups=${summary.retrieval.factGroups} facts=${summary.retrieval.facts} cases=${summary.retrieval.cases} noAnswer=${summary.retrieval.noAnswer}`);
  line('  bySplit', summary.retrieval.bySplit);
  line('  byDomain', summary.retrieval.byDomain);
  line('  byDomainSplit', summary.retrieval.byDomainSplit);
  line('  byPattern', summary.retrieval.byPattern);
  line('  byTag', summary.retrieval.byTag);
  console.log(`merge: cases=${summary.merge.cases} autoMergeAllowed=${summary.merge.autoMergeAllowed}`);
  line('  bySplit', summary.merge.bySplit);
  line('  byRelation', summary.merge.byRelation);
  line('  byWriteBehavior', summary.merge.byWriteBehavior);
  line('  byHardBlocker', summary.merge.byHardBlocker);
  console.log(`extract: cases=${summary.extract.cases} expectedExtractions=${summary.extract.expectedExtractions} shouldNotExtract=${summary.extract.shouldNotExtract} emptyExpectedCases=${summary.extract.emptyExpectedCases}`);
  line('  bySplit', summary.extract.bySplit);
  line('  byDomain', summary.extract.byDomain);
  line('  byTag', summary.extract.byTag);
}
if (errors.length > 0) {
  console.error(`\nVALIDATION FAILED (${errors.length}):`);
  for (const e of errors) console.error(`- ${e}`);
  process.exit(1);
}
console.log('\nVALIDATION OK');
