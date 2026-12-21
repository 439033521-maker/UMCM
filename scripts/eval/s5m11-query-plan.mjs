#!/usr/bin/env node
// S5-M1.1 R09/R10/R12：复用当前 Core 的真实函数，记录实际 SQL、返回行数、延迟与资源，
// 并对捕获到的 SELECT 执行 EXPLAIN QUERY PLAN。只做证据采集，不修改产品行为。
// 用法：node scripts/eval/s5m11-query-plan.mjs [--events 20000] [--memories 2000] [--rounds 20]
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
const { applyProjectWrite } = require(join(root, 'dist/src/core/task.js'));
const { parseProjectWriteRequest } = require(join(root, 'dist/src/contracts/task.js'));
const { memorySearch, selectRecentEvidence } = require(join(root, 'dist/src/core/retrieve.js'));
const { parseMemorySearchRequest } = require(join(root, 'dist/src/contracts/memory.js'));
const { readHistory } = require(join(root, 'dist/src/core/search.js'));

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const EVENTS = Number(arg('events', '20000'));
const MEMORIES = Number(arg('memories', '2000'));
const ROUNDS = Number(arg('rounds', '20'));
const OUT = arg('out', join(root, 'tests/evidence/s5m11/r09-r12-query-plan.json'));
const SRC = 's5m11-plan';
const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const DAY = 86_400_000;
const CONVERSATIONS = 40;
const TIME_EVENTS = 500;
const TIME_CONVERSATION = 'conv-time';
const perConversation = Math.floor(EVENTS / CONVERSATIONS);
if (perConversation < 20) throw new Error('events must provide at least 20 rows per conversation');

const dataRoot = helpers.tempRoot('umcm-s5m11-plan-');
const core = helpers.openCore(dataRoot);
core.store.registerSource({ sourceId: SRC, host: 'eval', profile: 'eval', version: '1', capabilities: {} });
const project = applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
  operationId: 'plan-project', sourceId: SRC, action: 'create', name: '查询计划证据项目',
}), { owner: true, nowMs: NOW - 30 * DAY }).receipt.projectId;

const eventIds = new Map();
for (let c = 0; c < CONVERSATIONS; c += 1) {
  const conversationId = `conv-${String(c).padStart(2, '0')}`;
  for (let offset = 0; offset < perConversation; offset += 64) {
    const rows = [];
    for (let i = offset; i < Math.min(perConversation, offset + 64); i += 1) {
      rows.push(helpers.envelope(SRC, conversationId, {
        eventKey: `e-${c}-${i}`,
        nativeSeq: i + 1,
        turnKey: `turn-${Math.floor(i / 2)}`,
        occurredAtMs: NOW - (perConversation - i) * 60_000,
        text: i % 17 === 0 ? `查询计划历史记录 ${c}-${i}` : `普通历史记录 ${c}-${i}`,
        actor: 'human',
      }));
    }
    const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, conversationId, rows)));
    receipt.committed.forEach((committed, idx) => eventIds.set(`${c}-${offset + idx}`, committed.eventId));
  }
}

for (let offset = 0; offset < TIME_EVENTS; offset += 64) {
  const rows = [];
  for (let i = offset; i < Math.min(TIME_EVENTS, offset + 64); i += 1) {
    rows.push(helpers.envelope(SRC, TIME_CONVERSATION, {
      eventKey: `time-${i}`,
      turnKey: `time-turn-${Math.floor(i / 2)}`,
      occurredAtMs: NOW - (TIME_EVENTS - i) * 60_000,
      text: `时间排序历史记录 ${i}`,
      actor: 'human',
    }));
  }
  const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, TIME_CONVERSATION, rows)));
  receipt.committed.forEach((committed, idx) => eventIds.set(`time-${offset + idx}`, committed.eventId));
}

for (let c = 0; c < CONVERSATIONS + 1; c += 1) {
  const bindConversation = c === CONVERSATIONS ? TIME_CONVERSATION : `conv-${String(c).padStart(2, '0')}`;
  applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
    operationId: `plan-bind-${c}`, sourceId: SRC, action: 'bind', projectId: project,
    conversation: { sourceId: SRC, conversationId: bindConversation }, userAuthorized: true,
  }), { owner: true, nowMs: NOW - 29 * DAY });
}

for (let i = 0; i < MEMORIES; i += 1) {
  applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `plan-memory-${i}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey: `query-plan-${String(i).padStart(5, '0')}`, kind: 'fact',
    text: `查询计划记录 ${i}，分页关键词 ${i % 10}`, keywords: [`分页关键词${i % 10}`, '查询计划'],
    userAuthorized: true,
  }), { owner: true, nowMs: NOW - (i % 30) * DAY });
}

const originalAll = core.db.all.bind(core.db);
let capture = null;
core.db.all = (sql, ...params) => {
  const started = performance.now();
  const rows = originalAll(sql, ...params);
  if (capture !== null) {
    capture.push({ sql, params, returnedRows: rows.length, elapsedMs: performance.now() - started });
  }
  return rows;
};

const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] ?? null;
};
const resource = () => {
  const m = process.memoryUsage();
  return { rssBytes: m.rss, heapUsedBytes: m.heapUsed, externalBytes: m.external, arrayBuffersBytes: m.arrayBuffers };
};
const explain = (entry) => originalAll(`EXPLAIN QUERY PLAN ${entry.sql}`, ...entry.params)
  .map((row) => ({ id: row.id, parent: row.parent, detail: row.detail }));
const summarize = (name, fn, resultSummary) => {
  const before = resource();
  capture = [];
  const firstStarted = performance.now();
  const first = fn();
  const firstElapsedMs = performance.now() - firstStarted;
  const statements = capture;
  capture = null;
  const durations = [];
  let last = first;
  for (let i = 0; i < ROUNDS; i += 1) {
    const started = performance.now();
    last = fn();
    durations.push(performance.now() - started);
  }
  const after = resource();
  const unique = new Map();
  for (const entry of statements) {
    const key = `${entry.sql}\u0000${JSON.stringify(entry.params)}`;
    if (!unique.has(key)) unique.set(key, entry);
  }
  return {
    id: name,
    result: resultSummary(first, last),
    firstRunElapsedMs: firstElapsedMs,
    repeatedRuns: {
      count: ROUNDS,
      p50Ms: percentile(durations, 0.5),
      p95Ms: percentile(durations, 0.95),
      maxMs: Math.max(...durations),
      minMs: Math.min(...durations),
    },
    sqlCalls: statements.length,
    returnedRowsTotal: statements.reduce((sum, item) => sum + item.returnedRows, 0),
    returnedRowsMaxPerCall: statements.reduce((max, item) => Math.max(max, item.returnedRows), 0),
    resourceBefore: before,
    resourceAfter: after,
    statements: [...unique.values()].map((entry) => ({
      sql: entry.sql,
      params: entry.params,
      returnedRows: entry.returnedRows,
      elapsedMs: entry.elapsedMs,
      queryPlan: explain(entry),
    })),
  };
};

let page1;
const r09 = summarize('R09-memory-search-keyset', () => {
  const current = memorySearch(core.db, parseMemorySearchRequest({ query: '查询计划记录', limit: 100 }), {
    management: false, store: core.store, nowMs: NOW,
  });
  if (page1 === undefined) page1 = current;
  return current;
}, (first) => ({ items: first.items.length, nextCursor: first.nextCursor !== undefined }));
const r09Page2 = summarize('R09-memory-search-keyset-page2', () => memorySearch(core.db, parseMemorySearchRequest({
  query: '查询计划记录', limit: 100, cursor: page1.nextCursor,
}), { management: false, store: core.store, nowMs: NOW }), (first) => ({ items: first.items.length, nextCursor: first.nextCursor !== undefined }));
const r10 = summarize('R10-recent-evidence-bounded-groups', () => selectRecentEvidence(core.db, core.store, {
  sourceId: SRC, conversationId: 'conv-00', projectId: project, maxItems: 50, maxChars: 4000, focusText: '查询计划历史记录',
}), (first) => ({ items: first.items.length, extractionPending: first.extractionPending }));
const anchorIndex = Math.floor(perConversation / 2);
const anchorId = eventIds.get(`0-${anchorIndex}`);
const r12 = summarize('R12-history-context-keyset', () => readHistory(core.db, core.store, {
  eventRef: { sourceId: SRC, conversationId: 'conv-00', eventKey: `e-0-${anchorIndex}`, eventId: anchorId },
  mode: 'context', contextWindow: 20,
}), (first) => ({ before: first.context.before.length, after: first.context.after.length, orderKnown: first.context.orderKnown }));

const timeAnchorIndex = Math.floor(TIME_EVENTS / 2);
const timeAnchorId = eventIds.get(`time-${timeAnchorIndex}`);
const r12Time = summarize('R12-history-context-time-fallback', () => readHistory(core.db, core.store, {
  eventRef: { sourceId: SRC, conversationId: TIME_CONVERSATION, eventKey: `time-${timeAnchorIndex}`, eventId: timeAnchorId },
  mode: 'context', contextWindow: 20,
}), (first) => ({ before: first.context.before.length, after: first.context.after.length, orderKnown: first.context.orderKnown }));

const report = {
  generatedAt: new Date().toISOString(),
  purpose: 'R09/R10/R12 查询计划与有界读取证据；不修改产品行为，不新增 migration。',
  environment: {
    node: process.version,
    sqlite: core.db.sqliteVersion,
    platform: process.platform,
    arch: process.arch,
    cpus: require('node:os').cpus().length,
    totalMemoryBytes: require('node:os').totalmem(),
  },
  dataset: {
    events: CONVERSATIONS * perConversation + TIME_EVENTS,
    memories: MEMORIES,
    conversations: CONVERSATIONS + 1,
    projectId: project,
    note: 'returnedRows 是应用层收到的 SQLite 行数，不等同于 SQLite 内部扫描行数；物理访问路径以 queryPlan 为准。',
  },
  cases: [r09, r09Page2, r10, r12, r12Time],
  schemaObjects: originalAll("SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index') ORDER BY type,name"),
  migration: { frozen: '001-004', migration005Implemented: false },
};
core.close();
helpers.removeRoot(dataRoot);
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(report, null, 2));
console.log(JSON.stringify({ out: OUT, cases: report.cases.map((item) => ({ id: item.id, result: item.result, repeatedRuns: item.repeatedRuns, sqlCalls: item.sqlCalls, returnedRowsTotal: item.returnedRowsTotal, returnedRowsMaxPerCall: item.returnedRowsMaxPerCall })) }, null, 2));
