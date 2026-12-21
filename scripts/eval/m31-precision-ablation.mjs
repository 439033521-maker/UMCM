#!/usr/bin/env node
// S5-M3.1 R02/S01–S04：新评测集 dev 切片上的九开关消融 + 准入强度曲线。
//
// 纪律：只读取 split=dev 的事实与查询；holdout（含 tidal 整域）不读取、不调参，
// 冻结后由协调层运行。语料口径：dev 全部事实为语料（跨组即强干扰）；
// scope 统一按 global 注入以隔离检索精准化本身（作用域治理由既有测试覆盖，
// 协调层主口径可能不同，报告须注明）。subjectKey 取事实 subject:attribute
// （提取层可产生的元数据），keywords 为空，不使用答案标签。
//
// 每档记录：各路径候选数/准入命中/仅经该路径准入、相对 m31_full 的排序变化
// （top5 重叠、平均名次位移）、ContextPlan 键、耗时、等价键与等价标记。
// Embedding 无真实 Provider：embedding_on 档标 NOT_RUN_MODEL/DEFERRED，不伪造。
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const require = createRequire(join(root, 'package.json'));
const helpers = require(join(root, 'dist/tests/helpers.js'));
const { ingestBatch } = require(join(root, 'dist/src/core/ingest.js'));
const { parseBatch } = require(join(root, 'dist/src/contracts/events.js'));
const { applyMemoryUpdate } = require(join(root, 'dist/src/core/memory.js'));
const { parseMemoryUpdateRequest } = require(join(root, 'dist/src/contracts/memory.js'));
const { selectMemories } = require(join(root, 'dist/src/core/retrieve.js'));
const { planContext } = require(join(root, 'dist/src/core/context.js'));
const { conversationScopeId } = require(join(root, 'dist/src/core/identity.js'));

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const outPath = resolve(arg('--out', join(here, 'm31-precision-ablation-result.json')));
const SRC = 'm31-precision';
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);

const data = JSON.parse(readFileSync(join(here, 'm31', 'retrieval-new.json'), 'utf8'));
const facts = data.facts.filter((f) => f.split === 'dev');
const cases = data.cases.filter((c) => c.split === 'dev');

const core = helpers.openCore(helpers.tempRoot('umcm-m31-precision-'));
core.store.registerSource({ sourceId: SRC, host: 'eval', profile: 'eval', version: '1', capabilities: {} });
const factIdByMemoryId = new Map();
try {
  for (const fact of facts) {
    const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, `conv-${fact.id}`, [
      helpers.envelope(SRC, `conv-${fact.id}`, {
        eventKey: `ev-${fact.id}`, text: fact.text, actor: 'human',
        occurredAtMs: Date.parse(fact.time.observedAt ?? '2026-11-01'),
      }),
    ])));
    const created = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: `op-${fact.id}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
      subjectKey: `${fact.subject}:${fact.attribute}`, kind: 'fact', text: fact.text, keywords: [],
      userAuthorized: true,
      ...(fact.time.validFrom ? { validFromMs: Date.parse(fact.time.validFrom) } : {}),
      ...(fact.time.validTo ? { validToMs: Date.parse(fact.time.validTo) } : {}),
      evidenceRefs: [{ eventId: receipt.committed[0].eventId, quote: fact.text, role: 'direct' }],
    }), { owner: true, nowMs: NOW - 86400000 });
    factIdByMemoryId.set(created.memoryId, fact.id);
  }

  const VARIANTS = {
    m31_full: {},
    no_query_expansion: { queryExpansion: false },
    no_concept_vocabulary: { conceptVocabulary: false },
    no_entity_aliases: { entityAliases: false },
    no_ngram: { ngramPath: false },
    embedding_on_no_provider: { embeddingPath: true },
    no_rrf: { rrfFusion: false },
    no_semantic_rerank: { semanticRerank: false },
    no_admission: { relevanceAdmission: false },
    no_multifact: { multiFactCoverage: false },
    strength_050: { admissionStrength: 0.5 },
    strength_075: { admissionStrength: 0.75 },
    strength_125: { admissionStrength: 1.25 },
    strength_150: { admissionStrength: 1.5 },
  };
  const only = arg('--variants', '').split(',').map((s) => s.trim()).filter(Boolean);

  function runVariant(retrieval) {
    const rows = [];
    const perPathTotals = {};
    let equivalenceKey = null;
    let equivalentNotes = [];
    let embeddingStatus = null;
    const started = performance.now();
    for (const c of cases) {
      const ranked = selectMemories(core.db, {
        store: core.store, userText: c.query, conversationKey: conversationScopeId(SRC, 'query'),
        visibleMemoryIds: [], nowMs: NOW, maxCandidates: 20, retrieval,
      });
      const keys = ranked.map((x) => factIdByMemoryId.get(x.row.id)).filter(Boolean);
      let diag = null;
      const plan = planContext(core.db, core.store, {
        sourceId: SRC, conversationId: 'query', turnKey: `t-${c.id}`, requestKey: `r-${c.id}`,
        mode: 'tool', userText: c.query, visibleMemoryIds: [],
      }, NOW, { retrieval, onRetrievalDiagnostics: (d) => { diag = d; } });
      const planKeys = plan.blocks.flatMap((b) => b.refs).map((ref) => {
        const m = /^memory:([^@]+)@/.exec(ref);
        return m ? factIdByMemoryId.get(m[1]) : null;
      }).filter(Boolean);
      if (diag !== null) {
        equivalenceKey = diag.equivalenceKey;
        equivalentNotes = diag.equivalentNotes;
        embeddingStatus = diag.embeddingStatus;
        const perPath = diag.candidates?.retrieval?.perPath ?? {};
        for (const [path, v] of Object.entries(perPath)) {
          const t = perPathTotals[path] ?? { count: 0, admittedHits: 0, admittedOnlyVia: 0, timingMs: 0 };
          t.count += v.count; t.admittedHits += v.admittedHits;
          t.admittedOnlyVia += v.admittedOnlyVia; t.timingMs += v.timingMs;
          perPathTotals[path] = t;
        }
      }
      rows.push({ id: c.id, domain: c.domain, expect: c.answerFactIds, noAnswer: c.noAnswer, keys, planKeys });
    }
    const answered = rows.filter((r) => !r.noAnswer);
    const noAnswer = rows.filter((r) => r.noAnswer);
    const n = answered.length || 1;
    const metric = {
      cases: rows.length, answered: answered.length, noAnswerCases: noAnswer.length,
      recallAnyAt1: answered.filter((r) => r.expect.some((e) => r.keys.slice(0, 1).includes(e))).length / n,
      recallAnyAt3: answered.filter((r) => r.expect.some((e) => r.keys.slice(0, 3).includes(e))).length / n,
      recallAnyAt5: answered.filter((r) => r.expect.some((e) => r.keys.slice(0, 5).includes(e))).length / n,
      recallAllAt5: answered.filter((r) => r.expect.every((e) => r.keys.slice(0, 5).includes(e))).length / n,
      precisionAt5: answered.reduce((s, r) => s + r.keys.slice(0, 5).filter((k) => r.expect.includes(k)).length
        / Math.max(1, Math.min(5, r.keys.length)), 0) / n,
      mrr: answered.reduce((s, r) => {
        const idx = r.keys.findIndex((k) => r.expect.includes(k));
        return s + (idx >= 0 ? 1 / (idx + 1) : 0);
      }, 0) / n,
      planCoverage: answered.reduce((s, r) => s + r.expect.filter((e) => r.planKeys.includes(e)).length / r.expect.length, 0) / n,
      irrelevantPlanRatio: answered.reduce((s, r) => s + (r.planKeys.length === 0 ? 0
        : r.planKeys.filter((k) => !r.expect.includes(k)).length / r.planKeys.length), 0) / n,
      noAnswerInjectionRate: noAnswer.length === 0 ? 0
        : noAnswer.filter((r) => r.planKeys.length > 0).length / noAnswer.length,
      meanPlanBlocks: rows.reduce((s, r) => s + r.planKeys.length, 0) / rows.length,
    };
    return {
      metric, rows, perPathTotals, equivalenceKey, equivalentNotes, embeddingStatus,
      timingMs: performance.now() - started,
    };
  }

  const results = {};
  for (const [name, retrieval] of Object.entries(VARIANTS)) {
    if (only.length > 0 && !only.includes(name)) continue;
    results[name] = runVariant(retrieval);
  }
  // 排序变化：相对 m31_full 的 top5 重叠与平均名次位移（共同出现键）。
  const base = results.m31_full;
  if (base !== undefined) {
    for (const [name, r] of Object.entries(results)) {
      let overlap = 0; let displacement = 0; let compared = 0; let planChanged = 0;
      r.rows.forEach((row, i) => {
        const b = base.rows[i];
        const top = new Set(row.keys.slice(0, 5));
        overlap += b.keys.slice(0, 5).filter((k) => top.has(k)).length / Math.max(1, Math.min(5, b.keys.length));
        for (const k of b.keys.slice(0, 5)) {
          const idx = row.keys.indexOf(k);
          if (idx >= 0) { displacement += Math.abs(idx - b.keys.indexOf(k)); compared += 1; }
        }
        if (JSON.stringify(row.planKeys) !== JSON.stringify(b.planKeys)) planChanged += 1;
      });
      r.rankChangeVsFull = {
        meanTop5Overlap: overlap / r.rows.length,
        meanRankDisplacement: compared === 0 ? 0 : displacement / compared,
        planChangedCases: planChanged,
      };
    }
  }
  const summary = Object.fromEntries(Object.entries(results).map(([name, r]) => [name, {
    ...r.metric, equivalenceKey: r.equivalenceKey, equivalentNotes: r.equivalentNotes,
    embeddingStatus: r.embeddingStatus, perPathTotals: r.perPathTotals,
    rankChangeVsFull: r.rankChangeVsFull ?? null, timingMs: Math.round(r.timingMs),
  }]));
  writeFileSync(outPath, `${JSON.stringify({
    generatedAt: new Date().toISOString(), split: 'dev', facts: facts.length, cases: cases.length,
    corpusNote: 'dev 全部事实为语料，scope 按 global 注入隔离检索精准化；holdout 未读取',
    embedding: 'NOT_RUN_MODEL/DEFERRED（无真实 Provider）',
    variants: summary,
    fullRows: base?.rows ?? [],
  }, null, 2)}\n`);
  console.log(JSON.stringify(Object.fromEntries(Object.entries(summary).map(([k, v]) => [k, {
    recall5: +v.recallAnyAt5.toFixed(4), recallAll5: +v.recallAllAt5.toFixed(4),
    precision5: +v.precisionAt5.toFixed(4), irrelevant: +v.irrelevantPlanRatio.toFixed(4),
    noAnswer: +v.noAnswerInjectionRate.toFixed(4), planBlocks: +v.meanPlanBlocks.toFixed(2),
    embeddingStatus: v.embeddingStatus, timingMs: v.timingMs,
  }])), null, 2));
} finally {
  core.close();
}
