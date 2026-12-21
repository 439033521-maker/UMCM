#!/usr/bin/env node
// UMCM S5-M3.2 Q：新独立留出集 + 实体专项场景校验（只读数据，不运行被测引擎、不调参）。
// 用法：node scripts/eval/m32-validate-holdout.mjs \
//   --holdout <m32-holdout-retrieval.json> --entity <m32-entity-scenarios.json> \
//   --existing-dir <refs/m31orig/.../app/scripts/eval> [--out <report.json>]
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const holdoutPath = resolve(arg('--holdout'));
const entityPath = arg('--entity') ? resolve(arg('--entity')) : null;
const existingDir = arg('--existing-dir') ? resolve(arg('--existing-dir')) : null;
const errors = []; const warnings = [];
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const grams = (s) => {
  const t = String(s).replace(/[^0-9A-Za-z\u4e00-\u9fff]/g, '');
  const g = new Set(); for (let i = 0; i + 1 < t.length; i += 1) g.add(t.slice(i, i + 2));
  return g;
};
const jaccard = (a, b) => {
  if (!a.size || !b.size) return 0;
  let inter = 0; for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
};

const d = JSON.parse(readFileSync(holdoutPath, 'utf8'));
const facts = new Map(d.facts.map((f) => [f.id, f]));
const answered = d.cases.filter((c) => !c.noAnswer);
const noAns = d.cases.filter((c) => c.noAnswer);
const multi = d.cases.filter((c) => c.answerFactIds.length > 1);
const countBy = (xs, k) => Object.fromEntries([...xs.reduce((m, x) => m.set(x[k], (m.get(x[k]) ?? 0) + 1), new Map())].sort());
const tagCount = {};
for (const c of d.cases) for (const t of c.challengeTags) tagCount[t] = (tagCount[t] ?? 0) + 1;

if (answered.length < 160) errors.push(`answered ${answered.length} < 160`);
if (noAns.length < 40) errors.push(`noAnswer ${noAns.length} < 40`);
if (multi.length < 60) errors.push(`multiFact ${multi.length} < 60`);
const domains = countBy(d.cases, 'domain');
const realDomains = Object.keys(domains).filter((x) => x !== 'cross_domain');
if (realDomains.length < 2) errors.push('new domains < 2');
for (const [name, xs] of [['fact', d.facts], ['case', d.cases], ['factGroup', d.factGroups]]) {
  const ids = xs.map((x) => x.id ?? x.factGroup);
  if (new Set(ids).size !== ids.length) errors.push(`duplicate ${name} id`);
}
for (const c of d.cases) {
  if (c.split !== 'holdout') errors.push(`${c.id} split != holdout`);
  if (c.noAnswer && c.answerFactIds.length) errors.push(`${c.id} noAnswer with answers`);
  if (!c.noAnswer && !c.answerFactIds.length) errors.push(`${c.id} answered without answers`);
  for (const id of c.answerFactIds) if (!facts.has(id)) errors.push(`${c.id} missing fact ${id}`);
  if (c.challengeTags.includes('no_lexical_overlap')) {
    const q = grams(c.query);
    const a = new Set(c.answerFactIds.flatMap((id) => [...grams(facts.get(id).text)]));
    let inter = 0; for (const x of q) if (a.has(x)) inter += 1;
    const ratio = inter / Math.max(1, q.size);
    if (ratio > 0.10) errors.push(`${c.id} no_lexical_overlap ratio ${ratio.toFixed(3)} > 0.10`);
  }
}
// 分组划分：factGroup/entityGroup/patternGroup 不跨 domain/split（cross 组除外）
for (const key of ['factGroup', 'patternGroup']) {
  const seen = new Map();
  for (const c of d.cases) {
    const v = `${c.domain}|${c.split}`;
    if (seen.has(c[key]) && seen.get(c[key]) !== v && c.domain !== 'cross_domain') {
      errors.push(`${key} ${c[key]} crosses partition`);
    }
    seen.set(c[key], v);
  }
}
for (const kind of ['attribute_unrelated', 'history_no_current', 'plan_no_result', 'homonym_wrong_entity']) {
  if (!noAns.some((c) => c.noAnswerKind === kind)) errors.push(`noAnswerKind missing ${kind}`);
}
for (const tag of ['no_lexical_overlap', 'cross_lingual', 'homonym', 'multi_entity', 'multi_attribute']) {
  if (!tagCount[tag]) errors.push(`challengeTag missing ${tag}`);
}
// 集内近重复（机械替换批量制造的代理检查）：事实/查询两两 bigram Jaccard
function nearDup(items, label, threshold) {
  const gs = items.map((x) => grams(x.text ?? x.query));
  const hits = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const s = jaccard(gs[i], gs[j]);
      if (s >= threshold) hits.push({ a: items[i].id, b: items[j].id, jaccard: Number(s.toFixed(3)) });
    }
  }
  if (hits.length) warnings.push(`${label} near-duplicates >=${threshold}: ${hits.length}`);
  return hits;
}
const factNearDup = nearDup(d.facts, 'facts', 0.85);
const queryNearDup = nearDup(d.cases, 'queries', 0.85);

// 泄漏自查：与既有评测集事实/查询的精确匹配与高相似
let leakage = null;
if (existingDir && existsSync(existingDir)) {
  const existingTexts = [];
  const collect = (node, file) => {
    if (typeof node === 'string') {
      if (/[\u4e00-\u9fff]/.test(node) && node.length >= 6) existingTexts.push({ file, text: node });
    } else if (Array.isArray(node)) node.forEach((x) => collect(x, file));
    else if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (['text', 'query', 'quote'].includes(k) && typeof v === 'string') collect(v, file);
        else if (typeof v === 'object') collect(v, file);
      }
    }
  };
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.json')) { try { collect(JSON.parse(readFileSync(p, 'utf8')), e.name); } catch { /* ignore */ } }
    }
  };
  walk(existingDir);
  const exact = new Set(existingTexts.map((x) => x.text.trim()));
  const newTexts = [...d.facts.map((f) => ({ id: f.id, text: f.text })),
    ...d.cases.map((c) => ({ id: c.id, text: c.query }))];
  const exactHits = newTexts.filter((x) => exact.has(x.text.trim())).map((x) => x.id);
  const exGrams = existingTexts.map((x) => ({ ...x, g: grams(x.text) }));
  const highSim = [];
  for (const x of newTexts) {
    const g = grams(x.text);
    for (const e of exGrams) {
      const s = jaccard(g, e.g);
      if (s >= 0.70) highSim.push({ id: x.id, existingFile: e.file, jaccard: Number(s.toFixed(3)) });
    }
  }
  // 新领域关键词在既有集中的出现（领域未参与规则开发的代理证据）
  const domainKeywords = ['铁路', '信号机', '转辙机', '轨道电路', '舞台灯光', '调光台', '面光桥', '温室', '育苗', '穴盘', '遮阳网'];
  const keywordHits = Object.fromEntries(domainKeywords.map((k) => [
    k, existingTexts.filter((x) => x.text.includes(k)).length]));
  leakage = { existingTexts: existingTexts.length, exactHits, highSimGE070: highSim, domainKeywordHitsInExisting: keywordHits };
  if (exactHits.length) errors.push(`leakage exact hits: ${exactHits.join(',')}`);
  if (highSim.length) warnings.push(`leakage high-similarity >=0.70: ${highSim.length}`);
}

let entity = null;
if (entityPath) {
  const e = JSON.parse(readFileSync(entityPath, 'utf8'));
  const cats = countBy(e.cases, 'category');
  if (e.cases.length < 80) errors.push(`entity scenarios ${e.cases.length} < 80`);
  for (const c of e.cases) {
    if (!c.expected?.entityResolution || !c.expected?.writeBehavior
      || !c.expected?.retrievalExpectation || !c.expected?.mergeExpectation
      || !Array.isArray(c.expected?.mustNot) || !c.expected.mustNot.length) {
      errors.push(`${c.id} expected incomplete`);
    }
  }
  entity = { cases: e.cases.length, byCategory: cats, sha256: sha(entityPath) };
}

const report = {
  generatedAt: new Date().toISOString(),
  holdout: {
    path: holdoutPath, sha256: sha(holdoutPath),
    factGroups: d.factGroups.length, facts: d.facts.length, cases: d.cases.length,
    answered: answered.length, noAnswer: noAns.length, multiFact: multi.length,
    byDomain: domains, byPattern: countBy(d.cases, 'pattern'),
    byNoAnswerKind: countBy(noAns, 'noAnswerKind'), challengeTags: tagCount,
    entityGroups: new Set(d.factGroups.map((g) => g.entityGroup)).size,
    patternGroups: new Set(d.cases.map((c) => c.patternGroup)).size,
  },
  entity, leakage,
  nearDuplicates: { factsGE085: factNearDup, queriesGE085: queryNearDup },
  errors, warnings, ok: errors.length === 0,
};
const out = arg('--out');
if (out) writeFileSync(resolve(out), `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify(report, null, 2));
process.exit(errors.length ? 1 : 0);
