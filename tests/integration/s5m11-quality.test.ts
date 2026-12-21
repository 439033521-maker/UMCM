import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate, reindexMemory } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { planContext } from '../../src/core/context';
import { parseContextRequest } from '../../src/contracts/context';
import { retrieveCandidates } from '../../src/core/candidates';

const SRC = 's5m11-q04';
const CONV = 'q04';
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);

function seed(core: Core, items: { key: string; text: string; occurredAtMs: number }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const out = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, items.map((e) => envelope(SRC, CONV, {
    eventKey: e.key, text: e.text, actor: 'human', occurredAtMs: e.occurredAtMs,
  })))));
  return out.committed.map((c) => c.eventId as number);
}

function plan(core: Core, text: string) {
  return planContext(core.db, core.store, parseContextRequest({
    sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: `r-${Math.random()}`, mode: 'tool', userText: text, maxExtraTokens: 1200,
  }), NOW);
}

test('Q04 更正后的当前版本替代错误旧版本，实际 ContextPlan 不注入旧事实', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [oldEvent, correction] = seed(core, [
      { key: 'old', text: '生产数据库端口是 3306', occurredAtMs: 1000 },
      { key: 'correction', text: '更正：生产数据库端口是 5432', occurredAtMs: 2000 },
    ]);
    const created = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'q04-create', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'db-port', kind: 'fact',
      text: '生产数据库端口是 3306', evidenceRefs: [{ eventId: oldEvent!, quote: '生产数据库端口是 3306', role: 'direct' }], userAuthorized: true,
    }), { owner: true, nowMs: 1000 });
    const revised = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'q04-revise', sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*', targetId: created.memoryId,
      expectedRevision: 1, text: '生产数据库端口是 5432', evidenceRefs: [{ eventId: correction!, quote: '更正：生产数据库端口是 5432', role: 'correction' }], userAuthorized: true,
    }), { owner: true, nowMs: 2000 });
    assert.equal(revised.revision, 2);
    const text = plan(core, '生产数据库端口是多少').blocks.filter((b) => b.kind === 'memory').map((b) => b.text).join('\n');
    assert.match(text, /5432/);
    assert.doesNotMatch(text, /3306/);
    assert.throws(() => applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'q04-stale', sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*', targetId: created.memoryId,
      expectedRevision: 1, text: '生产数据库端口是 3307', userAuthorized: true,
    }), { owner: true, nowMs: 3000 }));
  } finally { core.close(); removeRoot(root); }
});

test('Q04 已过期、尚未生效及 superseded 的错误记忆不进入候选与 ContextPlan', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [event] = seed(core, [{ key: 'event', text: '缓存过期时间曾被错误记录为 30 分钟', occurredAtMs: 1000 }]);
    const make = (key: string, text: string, extra: Record<string, unknown>) => applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: `q04-${key}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: key, kind: 'fact', text,
      evidenceRefs: [{ eventId: event!, quote: '缓存过期时间曾被错误记录为 30 分钟', role: 'direct' }], userAuthorized: true, ...extra,
    }), { owner: true, nowMs: 1000 }).memoryId!;
    const expired = make('cache-expired', '缓存过期时间是 30 分钟', { validToMs: NOW - 1 });
    const future = make('cache-future', '缓存过期时间是 30 分钟', { validFromMs: NOW + 1 });
    const superseded = make('cache-superseded', '缓存过期时间是 30 分钟', {});
    core.db.run("UPDATE memories SET status='superseded' WHERE id=?", superseded);
    reindexMemory(core.db, superseded);
    const candidates = retrieveCandidates(core.db, { text: '缓存过期时间', nowMs: NOW, intent: 'auto_recall', maxCandidates: 100 }).candidates.map((c) => c.row.id);
    for (const id of [expired, future, superseded]) assert.ok(!candidates.includes(id));
    const text = plan(core, '缓存过期时间是多少').blocks.filter((b) => b.kind === 'memory').map((b) => b.text).join('\n');
    assert.doesNotMatch(text, /30 分钟/);
  } finally { core.close(); removeRoot(root); }
});

test('Q04 同一错误来源重复引用不增加独立证据；用户确认事实优先于模型推断', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [event] = seed(core, [{ key: 'event', text: '回滚窗口是三十分钟', occurredAtMs: 1000 }]);
    const create = (key: string, authority: 'user_confirmed' | 'inferred') => {
      const id = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
        operationId: `q04-${key}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: key, kind: 'fact',
        text: '回滚窗口是三十分钟', evidenceRefs: [{ eventId: event!, quote: '回滚窗口是三十分钟', role: 'direct' }], userAuthorized: true,
      }), { owner: true, nowMs: 1000 }).memoryId!;
      core.db.run('UPDATE memories SET authority=? WHERE id=?', authority, id);
      reindexMemory(core.db, id);
      return id;
    };
    const inferred = create('rollback-inferred', 'inferred');
    const confirmed = create('rollback-confirmed', 'user_confirmed');
    const result = retrieveCandidates(core.db, { text: '回滚窗口', nowMs: NOW, intent: 'auto_recall', maxCandidates: 100 });
    assert.equal(result.candidates[0]?.row.id, confirmed);
    assert.ok(result.candidates.find((c) => c.row.id === inferred));
    assert.equal(result.candidates.find((c) => c.row.id === confirmed)?.explain.factors.evidence, result.candidates.find((c) => c.row.id === inferred)?.explain.factors.evidence);
  } finally { core.close(); removeRoot(root); }
});
