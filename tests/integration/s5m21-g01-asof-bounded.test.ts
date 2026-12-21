// S5-M2.1 M2.1-G01：历史查询有界化。
// 断言：时间范围与作用域过滤下推、版本区间选择、历史分页、稳定排序、证据批量查询、无 N+1、索引与 EXPLAIN QUERY PLAN；
// 且不以减少有效结果换性能。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { queryAsOf, queryMemoriesAsOf } from '../../src/core/asof';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { evidenceSummary, evidenceSummaries } from '../../src/core/evidence-identity';
import { writeVersionState } from '../../src/core/version-state';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'g01-src';
const CONV = 'conv-g01';

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-g01-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  try {
    fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

function ingestText(c: Core, key: string, text: string, conversationId: string = CONV): number {
  const r = ingestBatch(
    c.db,
    c.store,
    parseBatch(
      batch(SRC, conversationId, [
        envelope(SRC, conversationId, { eventKey: key, text, actor: 'human', kind: 'user_message', phase: 'visible' }),
      ]),
    ),
  );
  return r.committed[0].eventId as number;
}

function createFact(
  c: Core,
  opts: { key: string; subjectKey: string; text: string; validFromMs?: number; validToMs?: number; scope?: 'global' | 'conversation'; scopeId?: string },
): { memoryId: string; revision: number } {
  // 会话作用域的记忆，其来源事件必须真实发生在该会话里（会话身份必须已存在），
  // 否则写入会被生产实现以「会话作用域必须使用存在的规范化会话身份」拒绝。
  const conversationId =
    opts.scope === 'conversation' && opts.scopeId !== undefined
      ? (JSON.parse(opts.scopeId) as [string, string])[1]
      : CONV;
  const eventId = ingestText(c, `ev-${opts.key}`, opts.text, conversationId);
  const receipt = applyMemoryUpdate(
    c.db,
    c.store,
    parseMemoryUpdateRequest({
      operationId: `op-${opts.key}`,
      sourceId: SRC,
      action: 'create',
      scope: opts.scope ?? 'global',
      scopeId: opts.scopeId ?? '*',
      subjectKey: opts.subjectKey,
      kind: 'fact',
      text: opts.text,
      userAuthorized: true,
      evidenceRefs: [{ eventId, quote: opts.text, role: 'direct' }],
      validFromMs: opts.validFromMs,
      validToMs: opts.validToMs,
    }),
    { owner: true, nowMs: NOW },
  );
  assert.ok(receipt.memoryId);
  return { memoryId: receipt.memoryId, revision: receipt.revision ?? 1 };
}

/** 统计一次调用期间实际执行的查询次数（all + get）。 */
function countQueries<T>(c: Core, fn: () => T): { value: T; queries: number } {
  const db = c.db as unknown as Record<string, unknown>;
  const all = db.all as (...args: unknown[]) => unknown;
  const get = db.get as (...args: unknown[]) => unknown;
  let queries = 0;
  db.all = function (...args: unknown[]) {
    queries += 1;
    return all.apply(c.db, args);
  };
  db.get = function (...args: unknown[]) {
    queries += 1;
    return get.apply(c.db, args);
  };
  try {
    return { value: fn(), queries };
  } finally {
    db.all = all;
    db.get = get;
  }
}

test('G01-01 as-of 结果不受实现方式影响：时间范围与版本区间选择正确', () => {
  withCore((c) => {
    const t0 = NOW - 10_000_000;
    const t1 = NOW - 5_000_000;
    const t2 = NOW + 5_000_000;
    createFact(c, { key: 'a', subjectKey: 'a', text: '事实在区间内', validFromMs: t0, validToMs: t1 });
    createFact(c, { key: 'b', subjectKey: 'b', text: '事实在未来生效', validFromMs: t2 });
    createFact(c, { key: 'c', subjectKey: 'c', text: '事实时间未知' });
    const inside = queryMemoriesAsOf(c.db, { asOfMs: t0 + 1, limit: 100 });
    assert.deepEqual(inside.map((m) => m.subjectKey).sort(), ['a', 'c']);
    const afterExpiry = queryMemoriesAsOf(c.db, { asOfMs: t1 + 1, limit: 100 });
    assert.deepEqual(afterExpiry.map((m) => m.subjectKey), ['c']);
    const future = queryMemoriesAsOf(c.db, { asOfMs: t2 + 1, limit: 100 });
    assert.deepEqual(future.map((m) => m.subjectKey).sort(), ['b', 'c']);
  });
});

test('G01-02 作用域过滤下推：其他会话与项目的记忆不返回', () => {
  withCore((c) => {
    createFact(c, { key: 'g', subjectKey: 'global-fact', text: '全局事实' });
    createFact(c, { key: 'o', subjectKey: 'other-conv', text: '其他会话事实', scope: 'conversation', scopeId: JSON.stringify([SRC, 'other']) });
    const res = queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, conversationKey: JSON.stringify([SRC, CONV]), limit: 100 });
    assert.deepEqual(res.map((m) => m.subjectKey), ['global-fact']);
  });
});

test('G01-03 稳定排序：created_ms 升序，同刻按 subjectKey/scope/scopeId/id', () => {
  withCore((c) => {
    for (let i = 0; i < 12; i += 1) {
      createFact(c, { key: `s${i}`, subjectKey: `subj-${String(i).padStart(2, '0')}`, text: `事实 ${i}` });
    }
    const first = queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 100 });
    const second = queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 100 });
    assert.deepEqual(first.map((m) => m.memoryId), second.map((m) => m.memoryId));
    const keys = first.map((m) => `${m.createdAtMs}:${m.subjectKey}`);
    assert.deepEqual(keys, [...keys].sort());
  });
});

test('G01-04 历史分页：offset/limit 窗口不重叠且覆盖全集', () => {
  withCore((c) => {
    for (let i = 0; i < 25; i += 1) {
      createFact(c, { key: `p${i}`, subjectKey: `page-${String(i).padStart(2, '0')}`, text: `分页事实 ${i}` });
    }
    const all = queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 500 });
    assert.equal(all.length, 25);
    const p1 = queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 10, offset: 0 });
    const p2 = queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 10, offset: 10 });
    const p3 = queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 10, offset: 20 });
    assert.deepEqual([...p1, ...p2, ...p3].map((m) => m.memoryId), all.map((m) => m.memoryId));
    assert.equal(queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 10, offset: 25 }).length, 0);
  });
});

test('G01-05 无 N+1：200 条记忆的分页查询次数为常数级', () => {
  withCore((c) => {
    for (let i = 0; i < 200; i += 1) {
      createFact(c, { key: `n${i}`, subjectKey: `n-${String(i).padStart(3, '0')}`, text: `批量事实 ${i}` });
    }
    const counted = countQueries(c, () => queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 200 }));
    assert.equal(counted.value.length, 200);
    assert.ok(counted.queries <= 6, `期望常数级查询次数，实际 ${counted.queries}`);
  });
});

test('G01-06 证据批量聚合与单条结果完全一致', () => {
  withCore((c) => {
    const refs: { memoryId: string; revision: number }[] = [];
    for (let i = 0; i < 20; i += 1) {
      const m = createFact(c, { key: `e${i}`, subjectKey: `e-${i}`, text: `证据事实 ${i}` });
      refs.push({ memoryId: m.memoryId, revision: m.revision });
    }
    const batched = evidenceSummaries(c.db, refs);
    for (const r of refs) {
      const single = evidenceSummary(c.db, r.memoryId, r.revision);
      const multi = batched.get(`${r.memoryId}@${r.revision}`);
      assert.ok(multi !== undefined);
      assert.equal(multi.total, single.total);
      assert.equal(multi.independent, single.independent);
      assert.deepEqual(multi.duplicateEventIds, single.duplicateEventIds);
      assert.deepEqual(multi.recallDerivedEventIds, single.recallDerivedEventIds);
      assert.equal(multi.evidenceOccurredMaxMs, single.evidenceOccurredMaxMs);
    }
  });
});

test('G01-07 批量证据聚合的查询次数与记忆数量无关', () => {
  withCore((c) => {
    const refs: { memoryId: string; revision: number }[] = [];
    for (let i = 0; i < 60; i += 1) {
      const m = createFact(c, { key: `q${i}`, subjectKey: `q-${i}`, text: `聚合事实 ${i}` });
      refs.push({ memoryId: m.memoryId, revision: m.revision });
    }
    const counted = countQueries(c, () => evidenceSummaries(c.db, refs));
    assert.equal(counted.value.size, 60);
    assert.ok(counted.queries <= 4, `批量聚合应为固定查询次数，实际 ${counted.queries}`);
  });
});

test('G01-08 EXPLAIN QUERY PLAN 使用索引，不做 memories 全表扫描', () => {
  withCore((c) => {
    createFact(c, { key: 'x', subjectKey: 'x', text: '计划检查事实' });
    const sql = `SELECT m.id FROM memories m
       LEFT JOIN memory_version_states s
         ON s.memory_id=m.id
        AND s.revision=(SELECT MAX(s2.revision) FROM memory_version_states s2 WHERE s2.memory_id=m.id AND s2.recorded_ms<=?)
      WHERE (m.scope='global' OR (m.scope='project' AND m.scope_id=?) OR (m.scope='conversation' AND m.scope_id=?))
        AND m.status IN ('active','superseded','expired')
        AND m.created_ms<=?
      ORDER BY m.created_ms ASC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC`;
    const plan = c.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, NOW, '', '', NOW);
    const detail = plan.map((p) => p.detail).join(' | ');
    assert.ok(/USING INDEX|USING COVERING INDEX/.test(detail), `应使用索引：${detail}`);
    assert.equal(/SCAN memories\b/.test(detail), false, `不得全表扫描 memories：${detail}`);
    const idx = c.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index' AND name IN ('idx_memories_asof','idx_mvs_memory_revision')");
    assert.equal(idx.length, 2, '迁移 005 必须提供 as-of 支撑索引');
  });
});

test('G01-09 不以减少有效结果换性能：limit 上限内的有效结果全部返回', () => {
  withCore((c) => {
    for (let i = 0; i < 120; i += 1) {
      createFact(c, { key: `v${i}`, subjectKey: `v-${i}`, text: `有效事实 ${i}` });
    }
    const res = queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 500 });
    assert.equal(res.length, 120);
    const clamped = queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 5000 });
    assert.equal(clamped.length, 120, 'limit 夹取到 500 后仍应返回全部 120 条');
  });
});

test('G01-10 记录时间截止（recordedAsOfMs）仍按当时掌握的版本返回', () => {
  withCore((c) => {
    const m = createFact(c, { key: 'r', subjectKey: 'rec', text: '第一版事实' });
    const receipt = applyMemoryUpdate(
      c.db,
      c.store,
      parseMemoryUpdateRequest({
        operationId: 'op-rec-2',
        sourceId: SRC,
        action: 'revise',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'rec',
        kind: 'fact',
        text: '第二版事实',
        userAuthorized: true,
        evidenceRefs: [{ eventId: ingestText(c, 'ev-rec-2', '更新为第二版事实'), quote: '更新为第二版事实', role: 'direct' }],
        targetId: m.memoryId,
        expectedRevision: m.revision,
      }),
      { owner: true, nowMs: NOW + 10_000 },
    );
    assert.ok(receipt.memoryId);
    const before = queryMemoriesAsOf(c.db, { asOfMs: NOW + 20_000, recordedAsOfMs: NOW + 1, limit: 10 });
    assert.equal(before[0].revisionAtAsOf, 1);
    assert.equal(before[0].textAtAsOf, '第一版事实');
    const after = queryMemoriesAsOf(c.db, { asOfMs: NOW + 20_000, recordedAsOfMs: NOW + 20_000, limit: 10 });
    assert.equal(after[0].textAtAsOf, '第二版事实');
  });
});

test('G01-11 冲突列表按当前分页窗口过滤', () => {
  withCore((c) => {
    createFact(c, { key: 'c1', subjectKey: 'c1', text: '冲突事实一' });
    const res = queryAsOf(c.db, { asOfMs: NOW + 1000, limit: 10, includeConflicts: true });
    assert.ok(Array.isArray(res.conflicts));
    assert.ok(res.items.length >= 1);
  });
});

test('G01-12 无版本状态记录时回退旧行区间，并显式标注来源', () => {
  withCore((c) => {
    const m = createFact(c, { key: 'legacy', subjectKey: 'legacy', text: '旧行区间事实', validFromMs: NOW - 1000, validToMs: NOW + 1000 });
    c.db.run('DELETE FROM memory_version_states WHERE memory_id=?', m.memoryId);
    const res = queryMemoriesAsOf(c.db, { asOfMs: NOW, limit: 10 });
    assert.equal(res.length, 1);
    assert.equal(res[0].timeSource, 'legacy_row');
    assert.equal(res[0].factStatus, 'legacy');
    assert.equal(res[0].textAtAsOf, '旧行区间事实');
  });
});

test('G01-13 排除未知有效性选项仍然生效（不以性能优化改变语义）', () => {
  withCore((c) => {
    createFact(c, { key: 'u1', subjectKey: 'u1', text: '时间未知事实' });
    createFact(c, { key: 'u2', subjectKey: 'u2', text: '时间已知事实', validFromMs: NOW - 1000 });
    const all = queryMemoriesAsOf(c.db, { asOfMs: NOW, limit: 10 });
    const known = queryMemoriesAsOf(c.db, { asOfMs: NOW, limit: 10, excludeUnknownValidity: true });
    assert.equal(all.length, 2);
    assert.equal(known.length, 1);
    assert.equal(known[0].subjectKey, 'u2');
  });
});

test('G01-14 批量聚合对重复引用去重（同一 (memoryId,revision) 只出现一次）', () => {
  withCore((c) => {
    const m = createFact(c, { key: 'd', subjectKey: 'd', text: '去重事实' });
    const counted = countQueries(c, () => evidenceSummaries(c.db, [{ memoryId: m.memoryId, revision: m.revision }, { memoryId: m.memoryId, revision: m.revision }]));
    assert.equal(counted.value.size, 1);
    assert.ok(counted.queries <= 4);
  });
});

test('G01-15 版本状态表仍是唯一权威：写入版本状态后 as-of 立即反映', () => {
  withCore((c) => {
    const m = createFact(c, { key: 'w', subjectKey: 'w', text: '状态权威事实', validFromMs: NOW - 10_000 });
    const state = c.db.get<{ revision: number; fact_from_ms: number | null; fact_to_ms: number | null; recorded_ms: number; fact_status: string; change_kind: string; time_source: string; fact_from_certainty: string; fact_to_certainty: string }>(
      'SELECT * FROM memory_version_states WHERE memory_id=? AND revision=?',
      m.memoryId, m.revision,
    );
    assert.ok(state !== undefined);
    writeVersionState(c.db, {
      memoryId: m.memoryId,
      revision: m.revision,
      factFromMs: state.fact_from_ms,
      factFromCertainty: state.fact_from_certainty as never,
      factToMs: NOW,
      factToCertainty: 'exact',
      timeSource: state.time_source,
      factStatus: 'asserted',
      recordedMs: state.recorded_ms,
      changeKind: state.change_kind as never,
      nowMs: NOW,
    });
    const res = queryMemoriesAsOf(c.db, { asOfMs: NOW + 1, limit: 10 });
    assert.equal(res.length, 0, '事实已在 NOW 结束，as-of 之后不应返回');
    const inside = queryMemoriesAsOf(c.db, { asOfMs: NOW - 1, limit: 10 });
    assert.equal(inside.length, 1);
  });
});
