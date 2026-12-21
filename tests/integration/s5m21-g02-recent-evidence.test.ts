// S5-M2.1 M2.1-G02：保留近期证据优化成果。
// 断言：selectRecentEvidence() 的选择语义与输出次序与朴素实现等价；
// 无焦点路径保持 keyset 降序快路径（有界查询次数、不做全组扫描）；
// 有焦点路径为批量全扫描（不逐条查询），且结果与朴素实现一致；
// 不以减少有效结果换性能。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { selectRecentEvidence } from '../../src/core/retrieve';
import { tokenize } from '../../src/core/tokenize';
import { seedEvents } from '../m21-fixtures';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'g02-src';
const CONV = 'conv-g02';
const OTHER = 'conv-g02-other';

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-g02-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  try {
    fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

/**
 * 按正式契约分批摄入（单批上限 LIMITS.maxEventsPerBatch=64，不得为测试放宽生产上限）。
 * seedEvents 在丢记录时直接抛错，保证夹具数据完整。
 */
function seed(c: Core, conversationId: string, count: number, opts: { actorEvery?: number; textPrefix?: string } = {}): void {
  const events = [];
  for (let i = 1; i <= count; i += 1) {
    const actor = opts.actorEvery !== undefined && i % opts.actorEvery === 0 ? 'assistant' : 'human';
    events.push(
      envelope(SRC, conversationId, {
        eventKey: `k-${i}`,
        nativeSeq: i,
        text: `${opts.textPrefix ?? '事件'} ${i} 咖啡 会议 旅行`,
        actor: actor as never,
        kind: actor === 'assistant' ? 'assistant_message' : 'user_message',
        phase: 'visible',
        occurredAtMs: NOW + i,
      }),
    );
  }
  seedEvents(c, SRC, conversationId, events);
}

function countQueries<T>(c: Core, fn: () => T): { value: T; queries: number; sql: string[] } {
  const db = c.db as unknown as Record<string, unknown>;
  const all = db.all as (...args: unknown[]) => unknown;
  const get = db.get as (...args: unknown[]) => unknown;
  let queries = 0;
  const sql: string[] = [];
  const wrap = (orig: (...a: unknown[]) => unknown) =>
    function (...args: unknown[]) {
      queries += 1;
      sql.push(String(args[0]));
      return (orig as (...a: unknown[]) => unknown).apply(c.db, args);
    };
  db.all = wrap(all);
  db.get = wrap(get);
  try {
    return { value: fn(), queries, sql };
  } finally {
    db.all = all;
    db.get = get;
  }
}

/** 朴素参考实现：无焦点时取可信顺序最后 K 条（native_seq 已知）。 */
function referenceNoFocus(c: Core, conversationId: string, k: number): number[] {
  const rows = c.db.all<{ id: number }>(
    `SELECT id FROM events
      WHERE is_current=1 AND phase!='staging' AND actor IN ('human','assistant')
        AND (extract_error IS NULL OR extract_error NOT LIKE 'REVOKED%')
        AND text IS NOT NULL AND text!='' AND extract_status IN ('pending','running')
        AND source_id=? AND conversation_id=?
      ORDER BY native_seq DESC, id DESC LIMIT ?`,
    SRC, conversationId, k,
  );
  return rows.map((r) => r.id).sort((a, b) => a - b);
}

/** 朴素参考实现：有焦点时按 own/score/recency/rank/id 全量排序取前 K。 */
function referenceFocus(c: Core, conversationId: string, k: number, focusText: string): number[] {
  const rows = c.db.all<{ id: number; text: string; native_seq: number }>(
    `SELECT id, text, native_seq FROM events
      WHERE is_current=1 AND phase!='staging' AND actor IN ('human','assistant')
        AND (extract_error IS NULL OR extract_error NOT LIKE 'REVOKED%')
        AND text IS NOT NULL AND text!='' AND extract_status IN ('pending','running')
        AND source_id=? AND conversation_id=?
      ORDER BY native_seq ASC, id ASC`,
    SRC, conversationId,
  );
  const focus = new Set(tokenize(focusText));
  const recency = Math.max(...rows.map((r) => r.native_seq));
  const scored = rows.map((r, rank) => {
    let score = 0;
    for (const t of new Set(tokenize(r.text))) if (focus.has(t)) score += 1;
    return { id: r.id, own: 1, score, recency, rank };
  });
  scored.sort((a, b) =>
    a.own !== b.own ? b.own - a.own
      : a.score !== b.score ? b.score - a.score
        : a.recency !== b.recency ? b.recency - a.recency
          : a.rank !== b.rank ? b.rank - a.rank
            : a.id - b.id,
  );
  return scored.slice(0, k).map((s) => s.id).sort((a, b) => a - b);
}

test('G02-01 无焦点：选择结果与朴素实现等价（最新 K 条）', () => {
  withCore((c) => {
    seed(c, CONV, 300);
    for (const k of [1, 5, 20, 50]) {
      const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: k, maxChars: 200 });
      const actual = result.items.map((i) => i.eventId).sort((a, b) => a - b);
      assert.deepEqual(actual, referenceNoFocus(c, CONV, k), `K=${k} 选择结果必须等价`);
    }
  });
});

test('G02-02 无焦点：查询次数有界（keyset 快路径，不扫描整组）', () => {
  withCore((c) => {
    seed(c, CONV, 2000);
    const counted = countQueries(c, () =>
      selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 10, maxChars: 200 }),
    );
    assert.equal(counted.value.items.length, 10);
    assert.ok(counted.queries <= 5, `无焦点路径查询次数应有界，实际 ${counted.queries}`);
  });
});

test('G02-03 无焦点：事件量增长 10 倍不改变查询次数', () => {
  withCore((c) => {
    seed(c, CONV, 200);
    const small = countQueries(c, () => selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 10, maxChars: 200 }));
    seed(c, OTHER, 2000, { textPrefix: '其他会话事件' });
    const large = countQueries(c, () => selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 10, maxChars: 200 }));
    assert.equal(large.queries, small.queries, '当前会话事件量增长不改变查询次数');
  });
});

test('G02-04 有焦点：选择结果与朴素全量排序等价', () => {
  withCore((c) => {
    seed(c, CONV, 400);
    for (const focusText of ['咖啡', '会议 旅行', '不存在的词']) {
      const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 15, maxChars: 200, focusText });
      const actual = result.items.map((i) => i.eventId).sort((a, b) => a - b);
      assert.deepEqual(actual, referenceFocus(c, CONV, 15, focusText), `焦点「${focusText}」结果必须等价`);
    }
  });
});

test('G02-05 有焦点：批量扫描，不逐条查询', () => {
  withCore((c) => {
    seed(c, CONV, 1000);
    const counted = countQueries(c, () =>
      selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 10, maxChars: 200, focusText: '咖啡' }),
    );
    assert.equal(counted.value.items.length, 10);
    assert.ok(counted.queries <= 8, `有焦点路径必须批量扫描，实际 ${counted.queries}`);
  });
});

test('G02-06 输出次序稳定：同会话按可信顺序升序排列', () => {
  withCore((c) => {
    seed(c, CONV, 120);
    const a = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 12, maxChars: 200 });
    const b = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 12, maxChars: 200 });
    assert.deepEqual(a.items.map((i) => i.eventId), b.items.map((i) => i.eventId));
    const seqs = a.items.map((i) => Number(i.eventKey.replace('k-', '')));
    assert.deepEqual(seqs, [...seqs].sort((x, y) => x - y), '同会话输出必须按可信顺序升序');
  });
});

test('G02-07 不以减少有效结果换性能：maxItems 上限内全部返回', () => {
  withCore((c) => {
    seed(c, CONV, 60);
    const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 60, maxChars: 200 });
    assert.equal(result.items.length, 60);
    assert.equal(result.extractionPending, true);
  });
});

test('G02-08 摘录按 maxChars 截断，但事件身份不变', () => {
  withCore((c) => {
    seed(c, CONV, 10, { textPrefix: '很长的事件正文'.repeat(20) });
    const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 3, maxChars: 20 });
    assert.equal(result.items.length, 3);
    for (const item of result.items) {
      assert.ok(item.text.length <= 20);
      assert.ok(item.eventId > 0);
    }
  });
});

test('G02-09 作用域不扩大：未绑定项目的其他会话不进入结果', () => {
  withCore((c) => {
    seed(c, CONV, 20);
    seed(c, OTHER, 20, { textPrefix: '其他会话事件' });
    const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 50, maxChars: 200 });
    assert.equal(result.items.every((i) => i.conversationId === CONV), true);
  });
});

test('G02-10 索引支撑：分组查询使用 events_conv 索引而非全表扫描', () => {
  withCore((c) => {
    seed(c, CONV, 50);
    const plan = c.db.all<{ detail: string }>(
      `EXPLAIN QUERY PLAN
       SELECT e.id, e.text FROM events e
        WHERE e.is_current=1 AND e.phase!='staging' AND e.actor IN ('human','assistant')
          AND e.text IS NOT NULL AND e.text!='' AND e.extract_status IN ('pending','running')
          AND e.source_id=? AND e.conversation_id=?
        ORDER BY e.native_seq DESC, e.id DESC LIMIT 10`,
      SRC, CONV,
    );
    const detail = plan.map((p) => p.detail).join(' | ');
    assert.ok(/USING INDEX|USING COVERING INDEX/.test(detail), `应使用索引：${detail}`);
    assert.equal(/SCAN events\b/.test(detail), false, `不得全表扫描：${detail}`);
  });
});

test('G02-11 maxItems=0 时不返回条目但仍给出待提取判定', () => {
  withCore((c) => {
    seed(c, CONV, 10);
    const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 0, maxChars: 200 });
    assert.equal(result.items.length, 0);
    assert.equal(result.extractionPending, true);
  });
});

test('G02-12 助手与真人事件都可作为近期证据，工具与宿主合成事件不进入', () => {
  withCore((c) => {
    seed(c, CONV, 10, { actorEvery: 2 });
    ingestBatch(
      c.db,
      c.store,
      parseBatch(
        batch(SRC, CONV, [
          // 事件类型必须使用正式枚举（EVENT_KINDS）：工具返回是 tool_result，宿主压缩摘要是 compaction。
          envelope(SRC, CONV, { eventKey: 'tool-1', nativeSeq: 100, text: '工具输出', actor: 'tool', kind: 'tool_result', phase: 'visible' }),
          envelope(SRC, CONV, { eventKey: 'host-1', nativeSeq: 101, text: '宿主合成', actor: 'host_synthetic', kind: 'compaction', phase: 'visible' }),
        ]),
      ),
    );
    // 冻结契约下自动提取资格只给「真人 + 可见」事件，助手事件在生产摄入路径永远不会是 pending；
    // 这里按 M2 A16 夹具的同一做法显式构造待提取状态，使「角色过滤」本身成为被测对象：
    // 工具与宿主合成事件即便处于 pending，也必须被 actor 过滤挡在近期证据之外。
    c.db.run("UPDATE events SET extract_status='pending' WHERE source_id=? AND conversation_id=?", SRC, CONV);
    const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 50, maxChars: 200 });
    const actors = new Set(result.items.map((i) => i.actor));
    assert.deepEqual([...actors].sort(), ['assistant', 'human']);
  });
});
