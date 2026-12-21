// S5-M3.3-Base B04 补充反例：正常补充 / 正常纠正不被治理误过滤。
// 待确认版本一致性（上海/杭州）等既有专项见 m32-pending-version；
// 本文件只补「治理收紧不得误伤正常演进」的正向确认，针对稳定 Core API。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import {
  commitCandidates, confirmPending, getMemory, listPendingConfirmations,
} from '../../src/core/memory';
import { evidenceSummary } from '../../src/core/evidence-identity';
import { versionState } from '../../src/core/version-state';
import { memorySearch } from '../../src/core/retrieve';
import type { MemoryCandidate } from '../../src/contracts/memory';

const NOW = Date.UTC(2026, 11, 15, 4, 0, 0);
const DAY = 86400000;
const T0 = NOW - 90 * DAY;
const SRC = 'm33b-gov-src';
const CONV = 'conv-m33b-gov';

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-m33b-gov-'));
  c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try { fn(c); } finally { c.close(); removeRoot(c.root); }
}

function seed(c: Core, events: { key: string; text: string; occurredAtMs: number }[]): number[] {
  const r = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, events.map((e) =>
    envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: 'human', occurredAtMs: e.occurredAtMs }),
  ))));
  return r.committed.map((x) => x.eventId as number);
}

function cand(over: Partial<MemoryCandidate> & { subjectKey: string; text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
    keywords: [], evidence: 'explicit', reason: 'm33b-gov-test', ...over,
  } as MemoryCandidate;
}

function commit(c: Core, candidates: MemoryCandidate[], allowed: number[], nowMs: number) {
  return commitCandidates(c.db, c.store, candidates, { allowedEventIds: new Set(allowed), nowMs });
}

function searchIds(c: Core, query: string): string[] {
  return memorySearch(c.db, {
    query, limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false,
  }, { management: false, store: c.store }).items.map((i) => i.memoryId);
}

test('M33B-B04-01 正常补充：同义待确认 append 进当前版，独立证据增加且仍可召回', () => {
  withCore((c) => {
    const ids = seed(c, [
      { key: 'a1', text: '我住在上海', occurredAtMs: T0 },
      { key: 'a2', text: '我现居上海', occurredAtMs: T0 + DAY },
    ]);
    const [e1, e2] = ids as [number, number];
    const A = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海', validFromMs: T0,
      sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
    })], ids, T0)[0]!.memoryId!;
    const syn = commit(c, [cand({
      subjectKey: 'city', text: '用户现居上海',
      sources: [{ eventId: e2, quote: '我现居上海', role: 'direct' }],
    })], ids, T0 + DAY)[0]!;
    assert.equal(syn.result, 'review');
    const confirmed = confirmPending(c.db, c.store, {
      memoryId: syn.memoryId!, decision: 'append_evidence', nowMs: NOW,
    });
    assert.equal(confirmed.outcome, 'executed', '正常补充不得被阻断');
    assert.equal(confirmed.appendMode, 'current');
    assert.equal(evidenceSummary(c.db, A, 1).independent, 2, '补充证据应计入独立证据');
    assert.equal(listPendingConfirmations(c.db, {}).length, 0);
    assert.ok(searchIds(c, '上海').includes(A), '补充后事实仍可召回');
  });
});

test('M33B-B04-02 正常纠正：纠正候选演进为新版，当前召回新值、旧值标 erroneous', () => {
  withCore((c) => {
    const ids = seed(c, [
      { key: 'a1', text: '我住在上海', occurredAtMs: T0 },
      { key: 'fix', text: '纠正一下，我住在苏州不是上海', occurredAtMs: T0 + 2 * DAY },
    ]);
    const [e1, eFix] = ids as [number, number];
    const A = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海', validFromMs: T0,
      sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
    })], ids, T0)[0]!.memoryId!;
    const corrected = commit(c, [cand({
      subjectKey: 'city', text: '用户住在苏州', validFromMs: T0,
      sources: [{ eventId: eFix, quote: '纠正一下，我住在苏州不是上海', role: 'correction' }],
    })], ids, T0 + 2 * DAY)[0]!;
    assert.equal(corrected.result, 'revised', '正常纠正不得被误过滤为重复/回流');
    assert.equal(corrected.revision, 2);
    assert.equal(getMemory(c.db, A)?.text, '用户住在苏州');
    assert.equal(versionState(c.db, A, 1)?.factStatus, 'erroneous');
    assert.ok(searchIds(c, '苏州').includes(A), '当前召回应命中纠正后的苏州');
    assert.ok(!searchIds(c, '上海').includes(A), '当前召回不应再命中被纠正的上海');
  });
});

test('M33B-B04-03 正常新事实补充：不同主题新事实不被归并/抑制误伤', () => {
  withCore((c) => {
    const ids = seed(c, [
      { key: 'a1', text: '我住在上海', occurredAtMs: T0 },
      { key: 'b1', text: '我养了一只橘猫，名字叫团团', occurredAtMs: T0 + DAY },
    ]);
    const [e1, e2] = ids as [number, number];
    const A = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海', validFromMs: T0,
      sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
    })], ids, T0)[0]!.memoryId!;
    const B = commit(c, [cand({
      subjectKey: 'pet-cat', text: '用户养了一只橘猫，名字叫团团', validFromMs: T0 + DAY,
      sources: [{ eventId: e2, quote: '我养了一只橘猫，名字叫团团', role: 'direct' }],
    })], ids, T0 + DAY)[0]!;
    assert.equal(B.result, 'created', '新主题事实应正常创建');
    assert.notEqual(B.memoryId, A);
    assert.ok(searchIds(c, '上海').includes(A));
    assert.ok(searchIds(c, '橘猫').includes(B.memoryId!));
  });
});
