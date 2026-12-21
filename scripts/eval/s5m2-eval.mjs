#!/usr/bin/env node
// S5-M2 Q02/Q03/Q04：时间语义、事实有效性与多证据治理评测。
//
// 同条件对照：--app 指向任意一棵已构建的 UMCM 工作树（dist 已生成），
// 同一评测集、同一 NOW、同一检索入口，因此 M1.1-Final 与 M2 的数字可直接比较。
// 基线树缺失的 M2 能力一律记为 capability-missing，不伪造为 0 分或满分。
//
// 用法：node scripts/eval/s5m2-eval.mjs --app <appRoot> --set <evalset.json> --name <name> --out <json>
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (n) => { const i = argv.indexOf(n); return i < 0 ? undefined : argv[i + 1]; };
const appRoot = resolve(arg('--app') ?? join(here, '..', '..'));
const setPath = arg('--set') ?? join(here, 's5m2-evalset.json');
const name = arg('--name') ?? 'm2';
const outPath = arg('--out');
if (!outPath) throw new Error('missing --out');

process.env.UMCM_TIMEZONE = 'Asia/Shanghai';
const require = createRequire(join(appRoot, 'package.json'));
const helpers = require(join(appRoot, 'dist/tests/helpers.js'));
const { ingestBatch } = require(join(appRoot, 'dist/src/core/ingest.js'));
const { parseBatch } = require(join(appRoot, 'dist/src/contracts/events.js'));
const memory = require(join(appRoot, 'dist/src/core/memory.js'));
const { parseMemoryUpdateRequest } = require(join(appRoot, 'dist/src/contracts/memory.js'));
const { selectMemories } = require(join(appRoot, 'dist/src/core/retrieve.js'));
const { conversationScopeId } = require(join(appRoot, 'dist/src/core/identity.js'));
const extractMod = require(join(appRoot, 'dist/src/core/extract.js'));
const modelMod = require(join(appRoot, 'dist/src/runtime/model.js'));

function optional(rel) {
  try {
    return require(join(appRoot, rel));
  } catch {
    return null;
  }
}
const asofMod = optional('dist/src/core/asof.js');
const identityMod = optional('dist/src/core/evidence-identity.js');

const set = JSON.parse(readFileSync(setPath, 'utf8'));
const NOW = Date.parse(set.now);
const DAY = 86_400_000;
const SRC = set.sourceId;
const QUERY_CONV = 'query';
const root = helpers.tempRoot(`umcm-${name}-`);
const core = helpers.openCore(root);
core.store.registerSource({ sourceId: SRC, host: 'eval', profile: 'eval', version: '1', capabilities: {} });

/* ------------------------------ 语料构建 ------------------------------ */
const memoryIds = new Map();
for (const f of set.facts) {
  const occurred = Date.parse(f.occurredAtMs);
  const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, `conv-${f.key}`, [
    helpers.envelope(SRC, `conv-${f.key}`, { eventKey: `ev-${f.key}`, text: f.eventText, actor: 'human', occurredAtMs: occurred }),
  ])));
  const eventId = receipt.committed[0].eventId;
  const created = memory.applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `op-${f.key}`, sourceId: SRC, action: 'create', scope: f.scope, scopeId: f.scopeId,
    subjectKey: f.key, kind: 'fact', text: f.text, keywords: f.keywords,
    evidenceRefs: [{ eventId, quote: f.eventText, role: 'direct' }], userAuthorized: true,
    ...(f.validFromMs !== null ? { validFromMs: Date.parse(f.validFromMs) } : {}),
    ...(f.validToMs !== null ? { validToMs: Date.parse(f.validToMs) } : {}),
  }), { owner: true, nowMs: Date.parse(f.createdMs) });
  const id = created.memoryId;
  core.db.run('UPDATE memories SET created_ms=?, updated_ms=? WHERE id=?', Date.parse(f.createdMs), Date.parse(f.createdMs), id);
  memory.reindexMemory(core.db, id);
  memoryIds.set(f.key, id);
}
const keyById = new Map([...memoryIds].map(([k, id]) => [id, k]));
const factByKey = new Map(set.facts.map((f) => [f.key, f]));

/* ------------------------------ Q02：现行有效性 ------------------------------ */
const rankingMs = [];
const currentRows = [];
for (const q of set.queries) {
  const t0 = performance.now();
  const ranked = selectMemories(core.db, {
    store: core.store, userText: q.query, conversationKey: conversationScopeId(SRC, QUERY_CONV),
    visibleMemoryIds: [], nowMs: NOW, maxCandidates: 20,
  });
  rankingMs.push(performance.now() - t0);
  const keys = ranked.map((c) => keyById.get(c.row.id)).filter(Boolean);
  const validHits = q.expectValid.filter((k) => keys.includes(k)).length;
  const invalidInjected = q.expectInvalid.filter((k) => keys.includes(k)).length;
  const injected = keys.length;
  currentRows.push({
    id: q.id, type: q.type, query: q.query, keys,
    expectValid: q.expectValid, expectInvalid: q.expectInvalid,
    validRecall: q.expectValid.length === 0 ? null : validHits / q.expectValid.length,
    invalidInjected,
    injected,
    noAnswer: q.noAnswer === true,
  });
}

/* ------------------------------ Q02：历史时点 as-of ------------------------------ */
const asOfRows = [];
for (const q of set.asOfQueries) {
  if (asofMod === null) {
    asOfRows.push({ id: q.id, key: q.key, status: 'capability-missing' });
    continue;
  }
  const rows = asofMod.queryMemoriesAsOf(core.db, {
    asOfMs: Date.parse(q.asOfMs),
    recordedAsOfMs: Date.parse(q.recordedAsOfMs),
    limit: 100,
  });
  const keys = rows.map((r) => keyById.get(r.memoryId)).filter(Boolean);
  asOfRows.push({
    id: q.id, key: q.key, type: q.type, keys,
    status: keys.includes(q.key) ? 'pass' : 'fail',
    validityKnown: rows.find((r) => keyById.get(r.memoryId) === q.key)?.validityKnown ?? null,
  });
}

/* ------------------------------ Q03：生命周期与证据治理场景 ------------------------------ */
const T1 = Date.parse('2026-10-01T00:00:00+08:00');
const T2 = Date.parse('2026-11-01T00:00:00+08:00');
const scenarioRows = [];

function seedConv(core, conv, items, sourceId = `${SRC}-sc`) {
  core.store.registerSource({ sourceId, host: 'eval', profile: 'eval', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(sourceId, conv, items.map((it) =>
    helpers.envelope(sourceId, conv, { eventKey: it.key, text: it.text, actor: it.actor ?? 'human', occurredAtMs: it.occurredAtMs }),
  ))));
  return r.committed.map((c) => c.eventId);
}

const baseCandidate = (over) => ({
  action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'sc', keywords: [],
  evidence: 'explicit', reason: 's5m2-eval', ...over,
});

for (const s of set.scenarios) {
  const f = factByKey.get(s.key);
  const conv = `sc-${s.id}`;
  let status = 'fail';
  let detail = '';
  // S5-M3.1 Q01 隔离：每个生命周期场景在独立 core 中运行。旧口径与语料共用
  // global 作用域，场景候选正文由语料事实派生（`${f.text}-现行` 等），会被
  // D01/D02 跨 subjectKey 待确认闭环正确拦截为 review，从而连锁污染
  // historical/out-of-order/extraction 场景——那是评测隔离问题而非生产回归，
  // 不得通过削弱待确认闭环来「修复」。as-of-read 场景单独种入目标事实。
  const scRoot = helpers.tempRoot(`umcm-${name}-sc-${s.id}-`);
  const core = helpers.openCore(scRoot);
  try {
    if (s.kind === 'as-of-read') {
      core.store.registerSource({ sourceId: SRC, host: 'eval', profile: 'eval', version: '1', capabilities: {} });
      const occurred = Date.parse(f.occurredAtMs);
      const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, `conv-${f.key}`, [
        helpers.envelope(SRC, `conv-${f.key}`, { eventKey: `ev-${f.key}`, text: f.eventText, actor: 'human', occurredAtMs: occurred }),
      ])));
      const created = memory.applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
        operationId: `op-${f.key}`, sourceId: SRC, action: 'create', scope: f.scope, scopeId: f.scopeId,
        subjectKey: f.key, kind: 'fact', text: f.text, keywords: f.keywords,
        evidenceRefs: [{ eventId: receipt.committed[0].eventId, quote: f.eventText, role: 'direct' }], userAuthorized: true,
        ...(f.validFromMs !== null ? { validFromMs: Date.parse(f.validFromMs) } : {}),
        ...(f.validToMs !== null ? { validToMs: Date.parse(f.validToMs) } : {}),
      }), { owner: true, nowMs: Date.parse(f.createdMs) });
      core.db.run('UPDATE memories SET created_ms=?, updated_ms=? WHERE id=?', Date.parse(f.createdMs), Date.parse(f.createdMs), created.memoryId);
      memory.reindexMemory(core.db, created.memoryId);
      s._seededMemoryId = created.memoryId;
    }
    if (s.kind === 'historical-write') {
      const [e1, e2] = seedConv(core, conv, [
        { key: 'k1', text: `${f.text}（现行）`, occurredAtMs: T2 },
        { key: 'k2', text: `${f.text}（更早）`, occurredAtMs: T2 },
      ]);
      const first = memory.commitCandidates(core.db, core.store, [
        baseCandidate({ subjectKey: `sc-${s.id}`, text: `${f.text}-现行`, sources: [{ eventId: e1, quote: `${f.text}（现行）`, role: 'direct' }], validFromMs: T2 }),
      ], { allowedEventIds: new Set([e1, e2]), nowMs: NOW });
      const second = memory.commitCandidates(core.db, core.store, [
        baseCandidate({ subjectKey: `sc-${s.id}`, text: `${f.text}-更早`, sources: [{ eventId: e2, quote: `${f.text}（更早）`, role: 'direct' }], validFromMs: T1 }),
      ], { allowedEventIds: new Set([e1, e2]), nowMs: NOW });
      const row = second[0]?.memoryId ? memory.getMemory(core.db, second[0].memoryId) : null;
      status = second[0]?.result === 'historical' && row?.status === 'superseded' && row?.valid_from_ms === T1 && row?.valid_to_ms === T2 ? 'pass' : 'fail';
      detail = `result=${second[0]?.result} status=${row?.status ?? '-'} interval=${row?.valid_from_ms ?? '-'}/${row?.valid_to_ms ?? '-'}`;
      if (first[0]?.result !== 'created') detail += ` first=${first[0]?.result}`;
    } else if (s.kind === 'conflict-identity') {
      const [e1, e2] = seedConv(core, conv, [
        { key: 'k1', text: `${f.text}（A）`, occurredAtMs: T2 },
        { key: 'k2', text: `${f.text}（B）`, occurredAtMs: T2 },
      ]);
      memory.commitCandidates(core.db, core.store, [
        baseCandidate({ subjectKey: `sc-${s.id}`, text: `${f.text}-A`, sources: [{ eventId: e1, quote: `${f.text}（A）`, role: 'direct' }] }),
      ], { allowedEventIds: new Set([e1, e2]), nowMs: NOW });
      const c = baseCandidate({ subjectKey: `sc-${s.id}`, text: `${f.text}-B`, sources: [{ eventId: e2, quote: `${f.text}（B）`, role: 'direct' }] });
      const r1 = memory.commitCandidates(core.db, core.store, [c], { allowedEventIds: new Set([e1, e2]), nowMs: NOW });
      const r2 = memory.commitCandidates(core.db, core.store, [c], { allowedEventIds: new Set([e1, e2]), nowMs: NOW + DAY });
      if (typeof memory.conflictKey !== 'function') {
        status = 'capability-missing';
        detail = `baseline result=${r1[0]?.result}`;
      } else {
        status = r1[0]?.result === 'review' && r1[0]?.conflictKey === r2[0]?.conflictKey ? 'pass' : 'fail';
        detail = `result=${r1[0]?.result} key=${r1[0]?.conflictKey ?? '-'}`;
      }
    } else if (s.kind === 'out-of-order-import') {
      const [e1, eOld] = seedConv(core, conv, [
        { key: 'k1', text: `${f.text}（现行）`, occurredAtMs: T2 },
        { key: 'k-old', text: `${f.text}（十月）`, occurredAtMs: T1 },
      ]);
      const created = memory.commitCandidates(core.db, core.store, [
        baseCandidate({ subjectKey: `sc-${s.id}`, text: `${f.text}-现行`, sources: [{ eventId: e1, quote: `${f.text}（现行）`, role: 'direct' }], validFromMs: T2 }),
      ], { allowedEventIds: new Set([e1, eOld]), nowMs: NOW });
      const targetId = created[0].memoryId;
      const out = memory.commitCandidates(core.db, core.store, [
        baseCandidate({
          action: 'revise', targetId, expectedRevision: 1, subjectKey: `sc-${s.id}`, text: `${f.text}-十月`, validFromMs: T1,
          sources: [{ eventId: eOld, quote: `${f.text}（十月）`, role: 'correction' }],
        }),
      ], { allowedEventIds: new Set([e1, eOld]), nowMs: NOW });
      status = out[0]?.result === 'historical' ? 'pass' : 'fail';
      detail = `result=${out[0]?.result} targetRevision=${memory.getMemory(core.db, targetId)?.revision}`;
    } else if (s.kind === 'independent-evidence') {
      if (identityMod === null) {
        status = 'capability-missing';
        detail = 'evidence-identity 模块缺失';
      } else {
        const [a] = seedConv(core, `${conv}-a`, [{ key: 'k1', text: `${f.text}（同源）`, occurredAtMs: T2 }], `${SRC}-sa`);
        const [b] = seedConv(core, `${conv}-b`, [{ key: 'k1', text: `${f.text}（同源）`, occurredAtMs: T2 }], `${SRC}-sb`);
        const out = memory.commitCandidates(core.db, core.store, [
          baseCandidate({
            subjectKey: `sc-${s.id}`, text: `${f.text}-证据`,
            sources: [
              { eventId: a, quote: `${f.text}（同源）`, role: 'direct' },
              { eventId: b, quote: `${f.text}（同源）`, role: 'direct' },
            ],
          }),
        ], { allowedEventIds: new Set([a, b]), nowMs: NOW });
        const summary = identityMod.evidenceSummary(core.db, out[0].memoryId, 1);
        status = summary.independent === 1 && summary.duplicateEventIds.length === 1 ? 'pass' : 'fail';
        detail = `total=${summary.total} independent=${summary.independent}`;
      }
    } else if (s.kind === 'evidence-revoke-demotion') {
      const [human, assistant] = seedConv(core, conv, [
        { key: 'k1', text: `${f.text}（真人）`, occurredAtMs: T2 },
        { key: 'k2', text: `好的，已记录${f.text}`, actor: 'assistant', occurredAtMs: T2 },
      ]);
      const created = memory.commitCandidates(core.db, core.store, [
        baseCandidate({ subjectKey: `sc-${s.id}`, text: `${f.text}-撤销`, sources: [{ eventId: human, quote: `${f.text}（真人）`, role: 'direct' }] }),
      ], { allowedEventIds: new Set([human, assistant]), nowMs: NOW });
      const memoryId = created[0].memoryId;
      memory.commitCandidates(core.db, core.store, [
        baseCandidate({ subjectKey: `sc-${s.id}`, text: `${f.text}-撤销`, evidence: 'tentative', sources: [{ eventId: assistant, quote: `好的，已记录${f.text}`, role: 'support' }] }),
      ], { allowedEventIds: new Set([human, assistant]), nowMs: NOW });
      const { revokeDerivedForEvent } = require(join(appRoot, 'dist/src/core/revoke.js'));
      revokeDerivedForEvent(core.db, core.store, human, NOW);
      const st = memory.getMemory(core.db, memoryId)?.status;
      status = st === 'review' ? 'pass' : 'fail';
      detail = `status=${st}`;
    } else if (s.kind === 'as-of-read') {
      if (asofMod === null) {
        status = 'capability-missing';
        detail = 'asof 模块缺失';
      } else {
        const rows = asofMod.queryMemoriesAsOf(core.db, { asOfMs: T1 + DAY, recordedAsOfMs: NOW, limit: 200 });
        const returned = rows.some((r) => r.memoryId === s._seededMemoryId);
        const f2 = factByKey.get(s.key);
        const expectValidAtT1 =
          (f2.validFromMs === null || Date.parse(f2.validFromMs) <= T1 + DAY) &&
          (f2.validToMs === null || Date.parse(f2.validToMs) > T1 + DAY);
        status = returned === expectValidAtT1 ? 'pass' : 'fail';
        detail = `returned=${returned} expect=${expectValidAtT1}`;
      }
    } else if (s.kind === 'extraction-context-time') {
      const [e1] = seedConv(core, conv, [{ key: 'k1', text: `${f.text}（提取）`, occurredAtMs: T2 }]);
      memory.commitCandidates(core.db, core.store, [
        baseCandidate({ subjectKey: `sc-${s.id}`, text: `${f.text}（提取）`, sources: [{ eventId: e1, quote: `${f.text}（提取）`, role: 'direct' }], validFromMs: T2 }),
      ], { allowedEventIds: new Set([e1]), nowMs: NOW });
      const model = new modelMod.ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
      const cfg = { ...extractMod.DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0, maxAutoRetries: 1 };
      const sched = new extractMod.ExtractionScheduler(core.db, core.store, model, cfg);
      const claimed = sched.claim({ force: true });
      const input = claimed === null ? null : sched.buildInput(claimed.runId);
      // claim 可能取得任意待提取会话；此处校验机制本身：本批全部事件都带接收时间，
      // 且现行事实带事实区间与记录时间（两者不得互相冒充）。
      const events = input?.events ?? [];
      const allReceived = events.length > 0 && events.every((e) => typeof e.receivedAtMs === 'number');
      const mem = input?.existingMemories.find((m) => m.text === `${f.text}（提取）`) ?? null;
      const hasDual = allReceived && mem !== null && mem.validFromMs === T2 && typeof mem.createdAtMs === 'number';
      status = hasDual ? 'pass' : 'fail';
      detail = `events=${events.length} allReceived=${allReceived} memValidFrom=${mem?.validFromMs ?? '-'} memCreated=${mem?.createdAtMs ?? '-'}`;
    }
  } catch (err) {
    status = 'error';
    detail = String(err?.message ?? err);
  } finally {
    try { core.close(); } catch { /* ignore */ }
    helpers.removeRoot(scRoot);
  }
  scenarioRows.push({ id: s.id, kind: s.kind, key: s.key, expect: s.expect, status, detail });
}

/* ------------------------------ Q04：指标汇总 ------------------------------ */
const mean = (v) => (v.length === 0 ? null : v.reduce((a, b) => a + b, 0) / v.length);
const pct = (v, p) => {
  if (v.length === 0) return null;
  const s = [...v].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)];
};
const withExpect = currentRows.filter((r) => r.validRecall !== null);
const invalidRows = currentRows.filter((r) => r.expectInvalid.length > 0);
const noAnswerRows = currentRows.filter((r) => r.noAnswer);
const scenarioKinds = [...new Set(scenarioRows.map((r) => r.kind))];
const scenarioByKind = Object.fromEntries(scenarioKinds.map((k) => {
  const rows = scenarioRows.filter((r) => r.kind === k);
  return [k, {
    total: rows.length,
    pass: rows.filter((r) => r.status === 'pass').length,
    fail: rows.filter((r) => r.status === 'fail').length,
    capabilityMissing: rows.filter((r) => r.status === 'capability-missing').length,
    error: rows.filter((r) => r.status === 'error').length,
  }];
}));

const summary = {
  name,
  appRoot,
  setVersion: set.version,
  counts: set.counts,
  current: {
    queries: currentRows.length,
    validRecallRate: mean(withExpect.map((r) => r.validRecall)),
    expiredOrFutureInjectionRate: invalidRows.length === 0 ? null : invalidRows.filter((r) => r.invalidInjected > 0).length / invalidRows.length,
    noAnswerInjectionRate: noAnswerRows.length === 0 ? null : noAnswerRows.filter((r) => r.injected > 0).length / noAnswerRows.length,
    rankingMsP50: pct(rankingMs, 0.5),
    rankingMsP95: pct(rankingMs, 0.95),
  },
  asOf: {
    queries: asOfRows.length,
    capability: asofMod === null ? 'missing' : 'present',
    accuracy: asofMod === null ? null : asOfRows.filter((r) => r.status === 'pass').length / asOfRows.length,
  },
  scenarios: {
    total: scenarioRows.length,
    pass: scenarioRows.filter((r) => r.status === 'pass').length,
    fail: scenarioRows.filter((r) => r.status === 'fail').length,
    capabilityMissing: scenarioRows.filter((r) => r.status === 'capability-missing').length,
    error: scenarioRows.filter((r) => r.status === 'error').length,
    byKind: scenarioByKind,
  },
  capabilities: {
    asOf: asofMod !== null,
    evidenceIdentity: identityMod !== null,
    conflictKey: typeof memory.conflictKey === 'function',
  },
};

writeFileSync(outPath, `${JSON.stringify({ summary, currentRows, asOfRows, scenarioRows }, null, 2)}\n`, 'utf8');
core.close();
helpers.removeRoot(root);
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
