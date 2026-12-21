#!/usr/bin/env node
/**
 * S5-M3.2 F：新独立留出集 runner（及同格式 dev 集消融）。
 *
 * 纪律：本 runner 不把新集塞进 M3.1 new 集；数据文件由 --data 显式给出，
 * 主口径为全集 facts 为语料（跨组干扰），subjectKey=fact id、keywords=[]，
 * 不注入 subject/attribute/实体标签。执行新留出集须 --allow-holdout，
 * 调用方须先记录算法冻结指纹，执行后不得据结果调参。
 *
 * 变体（消融，每档只差一个机制）：
 *   base           entityRegistry=false, embeddingPath=false
 *   entity         entityRegistry=true（语料无预登记实体时与 base 等价，
 *                  实体质量由实体专项场景/显式登记验证，不在此注入标签）
 *   embedding-mock entityRegistry=false + LocalHashEmbeddingProvider 工程
 *                  mock（CONTRACT_TEST_NOT_MODEL_QUALITY，非语义质量；
 *                  真实模型 NOT_RUN_MODEL）
 *   full           entityRegistry=true + embedding-mock（完整工程链路）
 * 默认变体 full 之外不含 mock 时即生产默认（entity on / embedding off）。
 *
 * 用法：
 *   node scripts/eval/m32-holdout-runner.mjs --data <json> [--split dev|holdout|all]
 *     [--variants base,entity,embedding-mock,full] [--out report.json] [--allow-holdout]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const require = createRequire(join(ROOT, 'package.json'));
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes(n);
const dataPath = resolve(arg('--data', ''));
const split = arg('--split', 'all');
const variants = arg('--variants', 'base,entity,embedding-mock,full').split(',').filter(Boolean);
const outPath = arg('--out', null);
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const DAY = 86400000;
const TZ = 'Asia/Shanghai';
process.env.UMCM_TIMEZONE = TZ;

const raw = readFileSync(dataPath);
const dataSha256 = createHash('sha256').update(raw).digest('hex');
const data = JSON.parse(raw.toString('utf8'));
const isHoldout = (data.meta?.dataset ?? '').includes('m32-holdout') || split === 'holdout';
if (isHoldout && !has('--allow-holdout')) {
  console.error('BLOCKED: 新留出集须算法冻结后由协调者加 --allow-holdout 执行。');
  process.exit(3);
}

const helpers = require(join(ROOT, 'dist/tests/helpers.js'));
const { ingestBatch } = require(join(ROOT, 'dist/src/core/ingest.js'));
const { parseBatch } = require(join(ROOT, 'dist/src/contracts/events.js'));
const { applyMemoryUpdate, reindexMemory } = require(join(ROOT, 'dist/src/core/memory.js'));
const { parseMemoryUpdateRequest } = require(join(ROOT, 'dist/src/contracts/memory.js'));
const { applyProjectWrite } = require(join(ROOT, 'dist/src/core/task.js'));
const { parseProjectWriteRequest } = require(join(ROOT, 'dist/src/contracts/task.js'));
const { selectMemories } = require(join(ROOT, 'dist/src/core/retrieve.js'));
const { planContext } = require(join(ROOT, 'dist/src/core/context.js'));
const { parseContextRequest } = require(join(ROOT, 'dist/src/contracts/context.js'));
const { conversationScopeId } = require(join(ROOT, 'dist/src/core/identity.js'));
const { retrieveCandidates } = require(join(ROOT, 'dist/src/core/candidates.js'));
const { EmbeddingService, LocalHashEmbeddingProvider } = require(join(ROOT, 'dist/src/core/embedding.js'));

const mean = (xs) => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
const pctile = (xs, p) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)];
};
const dedupe = (xs) => [...new Set(xs)];
const dateMs = (v) => (v == null ? null : Date.parse(v.length <= 10 ? `${v}T00:00:00+08:00` : v));

function layerMetrics(rows, get) {
  const ans = rows.filter((r) => r.expect.length > 0);
  const per = ans.map((r) => {
    const list = dedupe(get(r) ?? []);
    const exp = new Set(r.expect);
    const hitsAt = (k) => list.slice(0, k).filter((x) => exp.has(x)).length;
    const first = list.findIndex((x) => exp.has(x));
    return {
      any1: hitsAt(1) > 0 ? 1 : 0, any3: hitsAt(3) > 0 ? 1 : 0, any5: hitsAt(5) > 0 ? 1 : 0,
      all5: hitsAt(5) === exp.size ? 1 : 0,
      p5: list.length === 0 ? 0 : hitsAt(5) / Math.min(5, list.length),
      mrr: first >= 0 ? 1 / (first + 1) : 0,
      coverage: hitsAt(100000) / exp.size, returned: list.length,
      any1Count: hitsAt(1) > 0 ? 1 : 0,
    };
  });
  const m = (k) => mean(per.map((x) => x[k]));
  const count = (k) => per.reduce((s, x) => s + x[k], 0);
  return {
    denominatorAnswered: ans.length,
    recallAnyAt1: m('any1'), recallAnyAt1Count: count('any1'),
    recallAnyAt3: m('any3'), recallAnyAt3Count: count('any3'),
    recallAnyAt5: m('any5'), recallAnyAt5Count: count('any5'),
    recallAllAt5: m('all5'), recallAllAt5Count: count('all5'),
    precisionAt5: m('p5'), mrr: m('mrr'), coverage: m('coverage'), meanReturned: m('returned'),
  };
}
function summarizeRows(rows) {
  const ans = rows.filter((r) => r.expect.length > 0);
  const noAns = rows.filter((r) => r.expect.length === 0);
  const multi = ans.filter((r) => r.expect.length > 1);
  const planOf = (r) => dedupe(r.planKeys ?? []);
  const injected = ans.reduce((n, r) => n + planOf(r).length, 0);
  const relevant = ans.reduce((n, r) => n + planOf(r).filter((k) => r.expect.includes(k)).length, 0);
  const inj = (get) => noAns.filter((r) => (get(r) ?? []).length > 0).length;
  return {
    cases: rows.length, denominatorAnswered: ans.length, denominatorNoAnswer: noAns.length,
    denominatorMultiFact: multi.length, errors: rows.filter((r) => r.error).length,
    candidate: layerMetrics(rows, (r) => r.candidateKeys),
    ranking: layerMetrics(rows, (r) => r.rankingKeys),
    plan: layerMetrics(rows, (r) => r.planKeys),
    multiFact: {
      denominator: multi.length,
      rankingRecallAllAt5: layerMetrics(multi, (r) => r.rankingKeys).recallAllAt5,
      rankingRecallAllAt5Count: layerMetrics(multi, (r) => r.rankingKeys).recallAllAt5Count,
      planCoverage: layerMetrics(multi, (r) => r.planKeys).coverage,
      planAllCount: multi.filter((r) => r.expect.every((e) => planOf(r).includes(e))).length,
    },
    contextPlan: {
      coverage: layerMetrics(rows, (r) => r.planKeys).coverage,
      injectedMemoryRefsAnswered: injected, relevantMemoryRefsAnswered: relevant,
      irrelevantRatioPooled: injected === 0 ? 0 : 1 - relevant / injected,
      irrelevantRatioMeanPerQuery: mean(ans.map((r) => {
        const p = planOf(r);
        return p.length === 0 ? 0 : p.filter((k) => !r.expect.includes(k)).length / p.length;
      })),
    },
    noAnswer: {
      denominator: noAns.length,
      candidateInjected: inj((r) => r.candidateKeys),
      rankingInjected: inj((r) => r.rankingKeys),
      planInjected: inj((r) => r.planKeys),
      planInjectedRefs: noAns.reduce((n, r) => n + planOf(r).length, 0),
    },
    latencyMs: Object.fromEntries(['candidateMs', 'rankingMs', 'planMs', 'embeddingPrepareMs'].map((k) => [k, {
      mean: mean(rows.map((r) => r[k]).filter((v) => typeof v === 'number')),
      p95: pctile(rows.map((r) => r[k]).filter((v) => typeof v === 'number'), 0.95),
    }])),
  };
}

async function main() {
  const groups = new Map(data.factGroups.map((g) => [g.factGroup, g]));
  const facts = data.facts.filter((f) => split === 'all' || f.split === split);
  const cases = data.cases.filter((c) => split === 'all' || c.split === split);
  const SRC = 'm32-holdout-runner';
  const root = helpers.tempRoot('umcm-m32holdout-');
  const core = helpers.openCore(root);
  try {
    core.store.registerSource({ sourceId: SRC, host: 'eval', profile: 'eval', version: '1', capabilities: {} });
    const projectAliases = dedupe(facts.filter((f) => f.scope.type === 'project').map((f) => f.scope.id));
    const projects = {};
    for (const alias of projectAliases) {
      projects[alias] = applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
        operationId: `create-${alias}`, sourceId: SRC, action: 'create', name: alias,
      }), { owner: true, nowMs: NOW - 30 * DAY }).receipt.projectId;
    }
    const eventIds = new Map(); const byConv = new Map();
    for (const f of facts) {
      const g = groups.get(f.factGroup);
      const conv = f.scope.type === 'project' ? f.scope.id : 'global';
      if (!byConv.has(conv)) byConv.set(conv, []);
      byConv.get(conv).push({ key: f.id, text: g.evidence[0].quote, occurredMs: dateMs(g.evidence[0].observedAt) ?? NOW - 4 * DAY });
    }
    for (const [conv, items] of byConv) {
      for (let i = 0; i < items.length; i += 60) {
        const chunk = items.slice(i, i + 60);
        const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, conv, chunk.map((it) => helpers.envelope(SRC, conv, {
          eventKey: `fact-${it.key}`, text: it.text, actor: 'human', occurredAtMs: it.occurredMs,
        })))));
        receipt.committed.forEach((c, idx) => eventIds.set(chunk[idx].key, c.eventId));
      }
    }
    for (const alias of projectAliases) {
      applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
        operationId: `bind-${alias}`, sourceId: SRC, action: 'bind', projectId: projects[alias],
        conversation: { sourceId: SRC, conversationId: alias }, userAuthorized: true,
      }), { owner: true, nowMs: NOW - 29 * DAY });
    }
    const memoryIds = new Map();
    for (const f of facts) {
      const eventId = eventIds.get(f.id);
      const quote = core.db.get('SELECT text FROM events WHERE id=?', eventId).text;
      const out = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
        operationId: `op-${f.id}`, sourceId: SRC, action: 'create',
        scope: f.scope.type === 'project' ? 'project' : 'global',
        scopeId: f.scope.type === 'project' ? projects[f.scope.id] : '*',
        subjectKey: f.id, kind: 'fact', text: f.text, keywords: [],
        evidenceRefs: [{ eventId, quote, role: 'direct' }], userAuthorized: true,
      }), { owner: true, nowMs: dateMs(f.time.observedAt) ?? NOW - 4 * DAY });
      const uncertain = f.status === 'uncertain' || f.status === 'tentative';
      core.db.run('UPDATE memories SET evidence=?, authority=?, updated_ms=?, valid_from_ms=?, valid_to_ms=? WHERE id=?',
        uncertain ? 'tentative' : 'explicit', uncertain ? 'inferred' : 'user_confirmed',
        dateMs(f.time.observedAt) ?? NOW - 4 * DAY, dateMs(f.time.validFrom), dateMs(f.time.validTo), out.memoryId);
      reindexMemory(core.db, out.memoryId);
      memoryIds.set(f.id, out.memoryId);
    }
    const keyById = new Map([...memoryIds].map(([k, id]) => [id, k]));

    // Embedding 工程 mock 索引（仅 embedding-mock/full 变体使用）
    let embeddingService = null;
    if (variants.some((v) => v.includes('embedding') || v === 'full')) {
      embeddingService = new EmbeddingService({ provider: new LocalHashEmbeddingProvider({ dimension: 384 }) });
      embeddingService.enqueue(facts.map((f) => ({
        memoryId: memoryIds.get(f.id), revision: 1, text: f.text,
      })));
      await embeddingService.processQueue();
    }

    const variantConfig = {
      base: { entityRegistry: false, embeddingPath: false },
      entity: { entityRegistry: true, embeddingPath: false },
      'embedding-mock': { entityRegistry: false, embeddingPath: true },
      full: { entityRegistry: true, embeddingPath: true },
      production: { entityRegistry: true, embeddingPath: false },
    };
    const results = {};
    for (const variant of variants) {
      const cfg = variantConfig[variant];
      if (!cfg) throw new Error(`unknown variant ${variant}`);
      const rows = [];
      for (const c of cases) {
        const g = groups.get(c.factGroup);
        const projectId = g?.scope.type === 'project' ? projects[g.scope.id] : undefined;
        const row = {
          id: c.id, query: c.query, expect: c.answerFactIds, noAnswer: c.noAnswer,
          domain: c.domain, pattern: c.pattern, challengeTags: c.challengeTags,
          noAnswerKind: c.noAnswerKind ?? null, split: c.split,
          candidateKeys: null, rankingKeys: null, planKeys: null, error: null,
        };
        try {
          let retrieval = { ...cfg };
          if (cfg.embeddingPath && embeddingService) {
            const te = performance.now();
            const prep = await embeddingService.prepareQueryCandidates(c.query, 50);
            row.embeddingPrepareMs = performance.now() - te;
            row.embeddingStatus = prep.status;
            retrieval = {
              ...cfg,
              embeddingCandidates: prep.hits,
              embeddingIdentity: prep.identity,
              ...(prep.degradation ? { embeddingDegradation: prep.degradation.category } : {}),
            };
          }
          const t0 = performance.now();
          const cand = retrieveCandidates(core.db, {
            text: c.query, nowMs: NOW, intent: 'auto_recall',
            conversationKey: conversationScopeId(SRC, 'query'),
            ...(projectId !== undefined ? { projectId } : {}),
            maxCandidates: 100, perPathLimit: 100, timeZone: TZ, retrieval,
          });
          row.candidateMs = performance.now() - t0;
          row.candidateKeys = cand.candidates.map((x) => x.row.subject_key);
          const t1 = performance.now();
          const ranked = selectMemories(core.db, {
            store: core.store, userText: c.query, conversationKey: conversationScopeId(SRC, 'query'),
            visibleMemoryIds: [], nowMs: NOW, maxCandidates: 20, timeZone: TZ, retrieval,
            ...(projectId !== undefined ? { projectId } : {}),
          });
          row.rankingMs = performance.now() - t1;
          row.rankingKeys = ranked.map((x) => x.row.subject_key);
          const t2 = performance.now();
          const plan = planContext(core.db, core.store, parseContextRequest({
            sourceId: SRC, conversationId: 'query', turnKey: `turn-${variant}-${c.id}`,
            requestKey: `req-${variant}-${c.id}`, mode: 'tool', userText: c.query,
            maxExtraTokens: 800,
            ...(projectId !== undefined ? { projectId } : {}),
          }), NOW, { retrieval });
          row.planMs = performance.now() - t2;
          row.planKeys = plan.blocks.filter((b) => b.kind === 'memory')
            .flatMap((b) => b.refs.map((r) => keyById.get(r.split('@')[0].replace('memory:', '')) ?? `unmapped:${r}`));
        } catch (e) { row.error = String(e?.stack ?? e); }
        rows.push(row);
      }
      const byDomain = {};
      for (const d of dedupe(rows.map((r) => r.domain))) {
        byDomain[d] = summarizeRows(rows.filter((r) => r.domain === d));
      }
      results[variant] = {
        config: cfg,
        note: variant.includes('embedding') || variant === 'full'
          ? 'LocalHash 工程 mock，CONTRACT_TEST_NOT_MODEL_QUALITY；真实模型 NOT_RUN_MODEL'
          : variant === 'entity' || variant === 'production'
            ? 'entityRegistry 开；语料无预登记实体（不注入标签），实体质量见实体专项'
            : 'entityRegistry/embedding 均关',
        summary: summarizeRows(rows), byDomain, rows,
      };
      const s = results[variant].summary;
      console.log(`${variant}: ranking R@5 ${s.ranking.recallAnyAt5Count}/${s.denominatorAnswered}`
        + ` multiAll@5 ${s.multiFact.rankingRecallAllAt5Count}/${s.denominatorMultiFact}`
        + ` noAnswerPlan ${s.noAnswer.planInjected}/${s.denominatorNoAnswer}`
        + ` irrelevantMean ${s.contextPlan.irrelevantRatioMeanPerQuery?.toFixed(4)}`);
    }
    const report = {
      generatedAt: new Date().toISOString(), dataset: data.meta?.dataset, dataPath, dataSha256,
      split, facts: facts.length, cases: cases.length,
      answered: cases.filter((c) => !c.noAnswer).length,
      noAnswer: cases.filter((c) => c.noAnswer).length,
      multiFact: cases.filter((c) => c.answerFactIds.length > 1).length,
      modelQuality: 'NOT_RUN_MODEL', variants: results,
    };
    if (outPath) writeFileSync(resolve(outPath), `${JSON.stringify(report, null, 2)}\n`);
  } finally {
    try { core.close(); } catch { /* ignore */ }
    try { helpers.removeRoot(root); } catch { /* ignore */ }
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
