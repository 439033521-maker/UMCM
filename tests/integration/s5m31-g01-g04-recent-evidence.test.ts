// S5-M3.1 G01–G04：有焦点近期证据正确性等价性测试。
// 对照实现为测试内旧全扫描（legacy）：全量读取作用域内合格事件，逐行抑制判定、
// 全文计分、按 own/score/recency/rank/id 全序取 Top-K，再按既有输出次序排列。
// 生产实现必须与之逐项一致（EXACT，遗漏率 0），同时读行数/SQL 次数有界。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, type Core } from '../helpers';
import {
  selectRecentEvidence,
  selectRecentEvidenceDiagnostics,
  type RecentEvidenceResult,
} from '../../src/core/retrieve';
import { prepareControls, isSuppressedPrepared, textSelector } from '../../src/core/controls';
import { tokenize, toSpaced } from '../../src/core/tokenize';

const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const SRC = 'm31-src';

type Opts = {
  sourceId: string;
  conversationId: string;
  projectId?: string;
  maxItems: number;
  maxChars: number;
  focusText?: string;
};

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-m31-g-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  try {
    fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

type SeedEvent = {
  seq: number;
  text: string;
  occurredMs?: number;
  actor?: string;
  phase?: string;
  extractStatus?: string;
  extractError?: string | null;
  isCurrent?: number;
  indexPartial?: number;
  spacedOverride?: string;
  nativeSeq?: number | null;
};

/** 直接构造事件行 + FTS 行（spaced 与生产摄入一致：toSpaced(text)）。 */
function seed(c: Core, conversationId: string, events: SeedEvent[], projectId?: string): void {
  c.db.run(
    'INSERT OR IGNORE INTO conversations(source_id,native_id,project_id) VALUES(?,?,?)',
    SRC, conversationId, projectId ?? null,
  );
  if (projectId !== undefined) {
    c.db.run('UPDATE conversations SET project_id=? WHERE source_id=? AND native_id=?', projectId, SRC, conversationId);
  }
  const insEvent = c.db.raw.prepare(
    `INSERT INTO events(source_id,conversation_id,event_key,native_seq,occurred_ms,is_current,received_ms,
       kind,native_type,actor,phase,raw_encoding,raw_sha256,raw_len,text,index_partial,extract_status,extract_error)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  const insFts = c.db.raw.prepare('INSERT INTO event_fts(rowid,event_id,spaced) VALUES(?,?,?)');
  c.db.transaction(() => {
    for (const e of events) {
      const nativeSeq = e.nativeSeq === undefined ? e.seq : e.nativeSeq;
      const r = insEvent.run(
        SRC, conversationId, `k-${conversationId}-${e.seq}`, nativeSeq,
        e.occurredMs ?? NOW + e.seq, e.isCurrent ?? 1, e.occurredMs ?? NOW + e.seq,
        'user_message', 'message', e.actor ?? 'human', e.phase ?? 'visible',
        'source_bytes', 'sha', e.text.length, e.text, e.indexPartial ?? 0,
        e.extractStatus ?? 'pending', e.extractError ?? null,
      ) as { lastInsertRowid: number | bigint };
      const id = Number(r.lastInsertRowid);
      const indexable = (e.isCurrent ?? 1) === 1 && (e.phase ?? 'visible') !== 'staging' && (e.actor ?? 'human') !== 'host_synthetic';
      if (indexable) {
        const spaced = e.spacedOverride ?? toSpaced(e.text);
        if (spaced.length > 0) insFts.run(id, id, spaced);
      }
    }
  });
}

function addProject(c: Core, projectId: string): void {
  c.db.run(
    'INSERT OR IGNORE INTO projects(id,name,aliases_json,status,updated_ms) VALUES(?,?,?,?,?)',
    projectId, projectId, '[]', 'active', NOW,
  );
}

/** 文本控制抑制：blocked 控制登记原文选择器（与生产遗忘控制同一机制）。 */
function suppressTexts(c: Core, controlId: string, texts: string[]): void {
  const selectors = texts.map((t) => textSelector(c.db, c.store, t));
  c.db.run(
    `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state)
     VALUES(?,?,?,?,?,?,?,?,?)`,
    controlId, 'global', '*', controlId, JSON.stringify(selectors), 0, 0, NOW, 'blocked',
  );
}

/** 旧全扫描对照（legacy 语义逐项复刻，含组内 rank 与输出次序）。 */
function legacy(c: Core, opts: Opts): { ids: number[]; pending: boolean } {
  const prepared = prepareControls(c.db, c.store);
  const focus = new Set(tokenize(opts.focusText ?? ''));
  const scoreOf = (text: string): number => {
    let n = 0;
    for (const t of new Set(tokenize(text))) if (focus.has(t)) n += 1;
    return n;
  };
  type Row = {
    id: number; source_id: string; conversation_id: string; native_seq: number | null;
    occurred_ms: number | null; received_ms: number; extract_error: string | null; text: string;
  };
  const groups: { sourceId: string; conversationId: string }[] = [
    { sourceId: opts.sourceId, conversationId: opts.conversationId },
  ];
  if (opts.projectId !== undefined) {
    for (const r of c.db.all<{ source_id: string; native_id: string }>(
      'SELECT source_id,native_id FROM conversations WHERE project_id=? ORDER BY source_id,native_id',
      opts.projectId,
    )) {
      if (!groups.some((g) => g.sourceId === r.source_id && g.conversationId === r.native_id)) {
        groups.push({ sourceId: r.source_id, conversationId: r.native_id });
      }
    }
  }
  type Scored = { row: Row; own: number; score: number; recency: number; rank: number };
  const all: Scored[] = [];
  const nativeKnownByGroup = new Map<string, boolean>();
  for (const g of groups) {
    const rows = c.db.all<Row>(
      `SELECT id,source_id,conversation_id,native_seq,occurred_ms,received_ms,extract_error,text FROM events
        WHERE is_current=1 AND phase!='staging' AND actor IN ('human','assistant')
          AND (extract_error IS NULL OR extract_error NOT LIKE 'forget_control:%')
          AND text IS NOT NULL AND text!='' AND extract_status IN ('pending','running')
          AND source_id=? AND conversation_id=?`,
      g.sourceId, g.conversationId,
    );
    const seqs = rows.map((r) => r.native_seq);
    const nativeKnown = rows.length > 0 && seqs.every((s) => s !== null) && new Set(seqs).size === rows.length;
    nativeKnownByGroup.set(`${g.sourceId}\0${g.conversationId}`, nativeKnown);
    const ordered = [...rows].sort((a, b) => {
      if (nativeKnown) return (a.native_seq as number) - (b.native_seq as number) || a.id - b.id;
      const at = a.occurred_ms ?? a.received_ms;
      const bt = b.occurred_ms ?? b.received_ms;
      return at !== bt ? at - bt : a.id - b.id;
    });
    const unsuppressed = ordered.filter((r) => !isSuppressedPrepared(prepared, r));
    const recency = unsuppressed.reduce((m, r) => Math.max(m, r.occurred_ms ?? r.received_ms), 0);
    unsuppressed.forEach((row, rank) => {
      all.push({
        row,
        own: row.source_id === opts.sourceId && row.conversation_id === opts.conversationId ? 1 : 0,
        score: scoreOf(row.text),
        recency,
        rank,
      });
    });
  }
  all.sort((a, b) =>
    a.own !== b.own ? b.own - a.own
      : a.score !== b.score ? b.score - a.score
        : a.recency !== b.recency ? b.recency - a.recency
          : a.rank !== b.rank ? b.rank - a.rank
            : a.row.id - b.row.id);
  const selected = all.slice(0, Math.max(0, opts.maxItems)).map((s) => s.row);
  const byGroup = new Map<string, Row[]>();
  for (const row of selected) {
    const key = `${row.source_id}\0${row.conversation_id}`;
    byGroup.set(key, [...(byGroup.get(key) ?? []), row]);
  }
  const ids = [...byGroup.entries()]
    .map(([key, groupRows]) => {
      const nativeKnown = nativeKnownByGroup.get(key) === true;
      const ordered = [...groupRows].sort((a, b) => {
        if (nativeKnown) return (a.native_seq as number) - (b.native_seq as number) || a.id - b.id;
        const at = a.occurred_ms ?? a.received_ms;
        const bt = b.occurred_ms ?? b.received_ms;
        return at !== bt ? at - bt : a.id - b.id;
      });
      const first = groupRows[0]!;
      return {
        key,
        rows: ordered,
        own: first.source_id === opts.sourceId && first.conversation_id === opts.conversationId ? 1 : 0,
        score: Math.max(...groupRows.map((r) => scoreOf(r.text))),
        recency: Math.max(...groupRows.map((r) => r.occurred_ms ?? r.received_ms)),
      };
    })
    .sort((a, b) => a.own !== b.own ? b.own - a.own : a.score !== b.score ? b.score - a.score : a.recency !== b.recency ? b.recency - a.recency : a.key < b.key ? -1 : 1)
    .flatMap((g) => g.rows.map((r) => r.id));
  const pendingRow = opts.projectId !== undefined
    ? c.db.get<{ x: number }>(
        `SELECT 1 x FROM events e JOIN conversations cv ON cv.source_id=e.source_id AND cv.native_id=e.conversation_id
          WHERE e.extract_status IN ('pending','running')
            AND ((e.source_id=? AND e.conversation_id=?) OR cv.project_id=?) LIMIT 1`,
        opts.sourceId, opts.conversationId, opts.projectId,
      )
    : c.db.get<{ x: number }>(
        `SELECT 1 x FROM events e WHERE e.extract_status IN ('pending','running')
           AND e.source_id=? AND e.conversation_id=? LIMIT 1`,
        opts.sourceId, opts.conversationId,
      );
  return { ids, pending: pendingRow !== undefined };
}

const metrics: Record<string, unknown>[] = [];
function check(c: Core, name: string, opts: Opts): RecentEvidenceResult {
  const start = performance.now();
  const result = selectRecentEvidence(c.db, c.store, opts);
  const elapsedMs = performance.now() - start;
  const expected = legacy(c, opts);
  const actualIds = result.items.map((i) => i.eventId);
  assert.deepEqual(actualIds, expected.ids, `${name}: Top-K 必须与旧全扫描逐项一致（EXACT）`);
  assert.equal(result.extractionPending, expected.pending, `${name}: extractionPending 一致`);
  const diag = selectRecentEvidenceDiagnostics.last;
  assert.ok(diag !== null && diag.exact === true, `${name}: 诊断 exact 标记`);
  metrics.push({
    scenario: name,
    focusTokens: diag.focusTokens,
    chunks: diag.chunks,
    sqlQueries: diag.sqlQueries,
    rowsRead: diag.rowsRead,
    candidateRowsRead: diag.candidateRowsRead,
    fallbackRowsRead: diag.fallbackRowsRead,
    suppressedSkipped: diag.suppressedSkipped,
    boundTerminations: diag.boundTerminations,
    exhaustedGroups: diag.exhaustedGroups,
    elapsedMs: Number(elapsedMs.toFixed(2)),
    topKConsistency: 1,
    omissionRate: 0,
    errors: 0,
  });
  return result;
}

test('G01 长焦点 >64 词：重要词在末尾 + 重复低价值词占前，不截断', () => {
  withCore((c) => {
    const filler = Array.from({ length: 140 }, (_, i) => `filler${i}`);
    const events: SeedEvent[] = [];
    for (let i = 1; i <= 300; i += 1) {
      events.push({ seq: i, text: `普通记录 ${filler.slice(i % 40, (i % 40) + 20).join(' ')}` });
    }
    // 最相关事件在最旧处，命中末尾重要词 + 30 个 filler
    events.push({ seq: 0, text: `关键结论 zebra9 斑马 ${filler.slice(0, 30).join(' ')}`, occurredMs: NOW - 1000 });
    seed(c, 'conv-a', events);
    const focusText = `${'的 了 是 '.repeat(30)}${filler.join(' ')} zebra9 斑马`;
    const result = check(c, 'long-focus-tail-important', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText,
    });
    assert.ok(result.items.some((i) => i.text.includes('zebra9')), '末尾重要词命中的旧事件必须入选');
    assert.ok((selectRecentEvidenceDiagnostics.last?.chunks ?? 0) >= 2, '长焦点应分块查询');
  });
});

test('G02 多实体 + 混合中英数字 + 技术词', () => {
  withCore((c) => {
    const events: SeedEvent[] = [];
    for (let i = 1; i <= 200; i += 1) {
      events.push({ seq: i, text: `记录${i} 手机 电脑 预算 旅行 咖啡` });
    }
    events.push({ seq: 201, text: '主力机 iQOO 15 手机 预算 2026 采用 C++ 与 node.js' });
    events.push({ seq: 202, text: 'iQOO 15 预算 2026' });
    seed(c, 'conv-a', events);
    check(c, 'multi-entity-mixed', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 6, maxChars: 200,
      focusText: 'iQOO 15 手机 C++ node.js 预算 2026 是什么',
    });
  });
});

test('G03 大量高分候选被抑制/撤销：补充分页越过旧 bound', () => {
  withCore((c) => {
    const suppressedText = '咖啡 偏好 秘密 结论 记录';
    const events: SeedEvent[] = [];
    // 旧的合格正分事件
    for (let i = 1; i <= 10; i += 1) events.push({ seq: i, text: `咖啡 偏好 记录 ${i}` });
    // 400 条同分被文本控制抑制 + 400 条撤销标记（SQL 前置过滤）
    for (let i = 11; i <= 410; i += 1) events.push({ seq: i, text: suppressedText });
    for (let i = 411; i <= 810; i += 1) {
      events.push({ seq: i, text: '咖啡 偏好 秘密 结论 记录 撤销', extractError: 'forget_control:ctl-x' });
    }
    // 大量零分近期行（旧 fallback bound 会被它们占满）
    for (let i = 811; i <= 2000; i += 1) events.push({ seq: i, text: `无关内容 ${i}` });
    seed(c, 'conv-a', events);
    suppressTexts(c, 'ctl-secret', [suppressedText]);
    const result = check(c, 'suppressed-revoked-mass', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: '咖啡偏好秘密结论',
    });
    assert.equal(result.items.length, 8);
    assert.ok(result.items.every((i) => !i.text.includes('秘密')), '被抑制文本不得入选');
    assert.ok((selectRecentEvidenceDiagnostics.last?.suppressedSkipped ?? 0) >= 400, '抑制行应被分页跳过而非截断');
  });
});

test('G04 多会话 + 作用域过滤 + 跨组同分 rank 定序', () => {
  withCore((c) => {
    addProject(c, 'proj-1');
    addProject(c, 'proj-2');
    // own 会话：少量低分
    seed(c, 'conv-own', [{ seq: 1, text: '自己会话 咖啡', occurredMs: NOW + 5000 }], 'proj-1');
    // 项目组 A：100 条，候选 rank 大、native_seq 小；组 B：5 条，native_seq 大、rank 小。
    // 两组 recency（最大 occurred）相同、候选分数相同 → 旧语义按 rank 定序（A 胜），
    // 按 native_seq 定序则 B 胜。此用例锁定跨组 tie 的 legacy rank 恢复。
    const a: SeedEvent[] = [];
    for (let i = 1; i <= 100; i += 1) a.push({ seq: i, text: '咖啡 偏好', occurredMs: NOW + 9000 });
    seed(c, 'conv-a', a, 'proj-1');
    const b: SeedEvent[] = [];
    for (let i = 1; i <= 5; i += 1) {
      b.push({ seq: 1000 + i, text: '咖啡 偏好', occurredMs: NOW + 9000, nativeSeq: 1000 + i });
    }
    seed(c, 'conv-b', b, 'proj-1');
    // 其他项目与无项目会话：高分也不得进入
    seed(c, 'conv-other-proj', [{ seq: 1, text: '咖啡 偏好 秘密 结论', occurredMs: NOW + 99999 }], 'proj-2');
    seed(c, 'conv-noproj', [{ seq: 1, text: '咖啡 偏好 秘密 结论', occurredMs: NOW + 99999 }]);
    const result = check(c, 'multi-session-scope-tie-rank', {
      sourceId: SRC, conversationId: 'conv-own', projectId: 'proj-1',
      maxItems: 4, maxChars: 200, focusText: '咖啡偏好',
    });
    assert.ok(result.items.every((i) => i.conversationId !== 'conv-other-proj' && i.conversationId !== 'conv-noproj'));
    // 无项目参数时只看 own
    check(c, 'scope-no-project', {
      sourceId: SRC, conversationId: 'conv-own', maxItems: 4, maxChars: 200, focusText: '咖啡偏好',
    });
  });
});

test('G02 高相似无效候选（staging/tool/done/非 current）不占位', () => {
  withCore((c) => {
    const events: SeedEvent[] = [];
    for (let i = 1; i <= 50; i += 1) events.push({ seq: i, text: `咖啡 偏好 记录 ${i}` });
    for (let i = 51; i <= 100; i += 1) events.push({ seq: i, text: '咖啡 偏好 秘密 结论', phase: 'staging' });
    for (let i = 101; i <= 150; i += 1) events.push({ seq: i, text: '咖啡 偏好 秘密 结论', actor: 'tool' });
    for (let i = 151; i <= 200; i += 1) events.push({ seq: i, text: '咖啡 偏好 秘密 结论', extractStatus: 'done' });
    for (let i = 201; i <= 250; i += 1) events.push({ seq: i, text: '咖啡 偏好 秘密 结论', isCurrent: 0 });
    seed(c, 'conv-a', events);
    const result = check(c, 'invalid-high-similarity', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: '咖啡偏好秘密结论',
    });
    assert.ok(result.items.every((i) => !i.text.includes('秘密')));
  });
});

test('G01 相关候选在旧截断边界之后（旧事件 + 大量近期零分）', () => {
  withCore((c) => {
    const events: SeedEvent[] = [{ seq: 1, text: '咖啡 偏好 秘密 结论 关键', occurredMs: NOW - 5000 }];
    for (let i = 2; i <= 3000; i += 1) events.push({ seq: i, text: `近期无关 ${i}` });
    seed(c, 'conv-a', events);
    const result = check(c, 'relevant-beyond-bound', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 4, maxChars: 200, focusText: '咖啡偏好秘密结论',
    });
    assert.ok(result.items.some((i) => i.text.includes('关键')));
    const diag = selectRecentEvidenceDiagnostics.last!;
    assert.ok(diag.candidateRowsRead < 200, `候选读行应有界，实际 ${diag.candidateRowsRead}`);
  });
});

test('G04 同分排序：同分取可信顺序最新 K 条', () => {
  withCore((c) => {
    const events: SeedEvent[] = [];
    for (let i = 1; i <= 500; i += 1) events.push({ seq: i, text: '咖啡 偏好' });
    seed(c, 'conv-a', events);
    const result = check(c, 'same-score-order', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: '咖啡偏好',
    });
    assert.deepEqual(result.items.map((i) => i.eventKey), [493, 494, 495, 496, 497, 498, 499, 500].map((n) => `k-conv-a-${n}`));
  });
});

test('G02 无词汇重合 + 空焦点：零分回退与无焦点快路径等价', () => {
  withCore((c) => {
    const events: SeedEvent[] = [];
    for (let i = 1; i <= 300; i += 1) events.push({ seq: i, text: `普通记录 ${i}` });
    seed(c, 'conv-a', events);
    check(c, 'no-lexical-overlap', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: 'zebra9 斑马 quantum',
    });
    check(c, 'empty-focus', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200,
    });
    check(c, 'punctuation-focus', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: '！！！。。。',
    });
  });
});

test('G03 零分凑满时近期抑制行被分页跳过', () => {
  withCore((c) => {
    const suppressedText = '被抑制的近期内容';
    const events: SeedEvent[] = [];
    for (let i = 1; i <= 100; i += 1) events.push({ seq: i, text: `旧内容 ${i}` });
    events.push({ seq: 101, text: '咖啡 偏好' });
    events.push({ seq: 102, text: '咖啡 偏好 记录' });
    for (let i = 103; i <= 402; i += 1) events.push({ seq: i, text: suppressedText });
    seed(c, 'conv-a', events);
    suppressTexts(c, 'ctl-recent', [suppressedText]);
    const result = check(c, 'zero-fill-suppressed-recent', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: '咖啡偏好',
    });
    assert.equal(result.items.length, 8);
    assert.ok(result.items.every((i) => i.text !== suppressedText));
  });
});

test('G01 index_partial：焦点词只在未索引尾部，全文评分注入', () => {
  withCore((c) => {
    const events: SeedEvent[] = [];
    for (let i = 1; i <= 100; i += 1) events.push({ seq: i, text: `咖啡 记录 ${i}` });
    // spaced 只含前部（模拟 64KiB 索引截断），焦点词 zebra9/斑马 只在尾部
    events.push({
      seq: 0,
      text: `前部内容 ${'填充 '.repeat(50)} 尾部 zebra9 斑马 咖啡`,
      occurredMs: NOW - 1000,
      indexPartial: 1,
      spacedOverride: toSpaced('前部内容 填充 咖啡'),
    });
    seed(c, 'conv-a', events);
    const result = check(c, 'index-partial-tail', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 4, maxChars: 500, focusText: 'zebra9 斑马 咖啡',
    });
    assert.ok(result.items.some((i) => i.text.includes('zebra9')));
    assert.ok((selectRecentEvidenceDiagnostics.last?.partialRowsRead ?? 0) >= 1);
  });
});

test('G04 native_seq 未知（null/重复）时按时间可信序等价', () => {
  withCore((c) => {
    const events: SeedEvent[] = [];
    for (let i = 1; i <= 200; i += 1) {
      events.push({
        seq: i,
        text: i % 10 === 0 ? '咖啡 偏好 结论' : `普通 ${i}`,
        occurredMs: NOW + (200 - i), // 时间与 seq 反序
        nativeSeq: i % 3 === 0 ? null : 7, // null + 重复 → nativeKnown=false
      });
    }
    seed(c, 'conv-a', events);
    check(c, 'native-unknown-time-order', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: '咖啡偏好结论',
    });
    check(c, 'native-unknown-no-focus', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200,
    });
  });
});

test('G01–G04 等价性指标汇总（EXACT）', () => {
  console.log(`M31_G_METRICS ${JSON.stringify(metrics)}`);
  assert.ok(metrics.length >= 10);
  assert.ok(metrics.every((m) => m.topKConsistency === 1 && m.omissionRate === 0 && m.errors === 0));
});
