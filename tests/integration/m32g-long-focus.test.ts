// S5-M3.2 G01：长焦点倒排计数策略 EXACT 等价性专项。
// 对照 tests/perf 旧全扫描快照，覆盖稀疏/稠密/Zipf/CJK/抑制/partial/
// 多会话/无重合/超长焦点回退，断言 Top-K 逐项一致（遗漏 0）且策略选择正确。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, type Core } from '../helpers';
import {
  selectRecentEvidence,
  selectRecentEvidenceDiagnostics,
} from '../../src/core/retrieve';
import { selectRecentEvidenceLegacy } from '../perf/legacy-select-recent-evidence';
import { textSelector } from '../../src/core/controls';
import { toSpaced } from '../../src/core/tokenize';

const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const SRC = 'm32g-src';
const FILLER = Array.from({ length: 80 }, (_, i) => `filler${i}`);
const LONG_FOCUS = `${FILLER.join(' ')} zebra9 斑马`;
const TOPICS = ['咖啡', '会议', '旅行', '手机', '电脑', '预算', '城市', '音乐'];

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-m32g-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  try {
    fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

type Row = { text: string; at?: number; partial?: boolean };

function seed(c: Core, conv: string, rows: Row[], projectId?: string): void {
  c.db.run(
    'INSERT OR IGNORE INTO conversations(source_id,native_id,project_id) VALUES(?,?,?)',
    SRC, conv, projectId ?? null,
  );
  if (projectId !== undefined) {
    c.db.run('UPDATE conversations SET project_id=? WHERE source_id=? AND native_id=?', projectId, SRC, conv);
  }
  const insEvent = c.db.raw.prepare(
    `INSERT INTO events(source_id,conversation_id,event_key,native_seq,occurred_ms,is_current,received_ms,
       kind,native_type,actor,phase,raw_encoding,raw_sha256,raw_len,text,index_partial,extract_status,extract_error)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ) as { run: (...p: unknown[]) => { lastInsertRowid: number | bigint } };
  const insFts = c.db.raw.prepare('INSERT INTO event_fts(rowid,event_id,spaced) VALUES(?,?,?)') as {
    run: (...p: unknown[]) => unknown;
  };
  c.db.transaction(() => {
    rows.forEach((r, idx) => {
      const seq = idx + 1;
      const at = r.at ?? NOW + seq;
      const res = insEvent.run(
        SRC, conv, `k-${conv}-${seq}`, seq, at, 1, at,
        'user_message', 'message', 'human', 'visible',
        'source_bytes', 'sha', r.text.length, r.text, r.partial ? 1 : 0, 'pending', null,
      );
      const id = Number(res.lastInsertRowid);
      insFts.run(id, id, toSpaced(r.partial ? r.text.slice(0, 40) : r.text));
    });
  });
}

type Opts = {
  sourceId: string; conversationId: string; projectId?: string;
  maxItems: number; maxChars: number; focusText?: string;
};

function checkExact(c: Core, name: string, opts: Opts): void {
  const expected = selectRecentEvidenceLegacy(c.db, c.store, opts);
  const actual = selectRecentEvidence(c.db, c.store, opts);
  assert.deepEqual(
    actual.items.map((i) => i.eventId),
    expected.items.map((i) => i.eventId),
    `${name}: Top-K 必须与旧全扫描逐项一致（EXACT，遗漏 0）`,
  );
  assert.equal(actual.extractionPending, expected.extractionPending, `${name}: extractionPending`);
  assert.equal(selectRecentEvidenceDiagnostics.last?.exact, true, `${name}: diag.exact`);
}

function rng(seedValue: number): () => number {
  let s = seedValue >>> 0;
  return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 0xffffffff; };
}

test('G01 稀疏长焦点 83 词走 postings 且 EXACT（末尾重要词旧事件入选）', () => {
  withCore((c) => {
    const rows: Row[] = [];
    for (let i = 1; i <= 3000; i += 1) {
      rows.push({ text: i === 10
        ? `关键结论 zebra9 斑马 ${FILLER.slice(0, 30).join(' ')}`
        : `事件记录 ${i} ${TOPICS[i % 8]} 偏好安排 ${FILLER[i % 80]} beta` });
    }
    seed(c, 'conv-a', rows);
    checkExact(c, 'sparse83', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: LONG_FOCUS,
    });
    const diag = selectRecentEvidenceDiagnostics.last!;
    assert.equal(diag.strategy, 'postings');
    assert.equal(diag.focusTokens, 83);
    assert.ok(diag.dfSum !== null && diag.dfSum > 0);
    assert.ok(diag.postingsRead > 0 && diag.postingsRead <= 512, '候选三元组有界');
  });
});

test('G01 稠密全命中长焦点 postings EXACT（同分新旧定序）', () => {
  withCore((c) => {
    const rows: Row[] = [];
    for (let i = 1; i <= 2000; i += 1) {
      rows.push({ text: `记录 ${i} ${FILLER.join(' ')}${i % 97 === 0 ? ' zebra9' : ''}${i === 5 ? ' zebra9 斑马' : ''}` });
    }
    seed(c, 'conv-a', rows);
    checkExact(c, 'dense83', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: LONG_FOCUS,
    });
    assert.equal(selectRecentEvidenceDiagnostics.last?.strategy, 'postings');
  });
});

test('G01 Zipf 与长 CJK 焦点 postings EXACT', () => {
  withCore((c) => {
    const rand = rng(42);
    const rows: Row[] = [];
    for (let i = 1; i <= 3000; i += 1) {
      const toks = new Set<string>();
      for (let j = 0; j < 12; j += 1) {
        toks.add(FILLER[Math.min(79, Math.floor(80 * Math.pow(rand(), 2.2)))]!);
      }
      rows.push({ text: `事件 ${i} ${[...toks].join(' ')} ${TOPICS[i % 8]}` });
    }
    rows[10] = { text: `关键 zebra9 斑马 ${FILLER.slice(40, 70).join(' ')}` };
    seed(c, 'conv-a', rows);
    checkExact(c, 'zipf83', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: LONG_FOCUS,
    });
  });
  withCore((c) => {
    const chars = [...'铁路信号联锁道岔轨道电路应答器列车运行控制系统调度集中行车指挥维修天窗施工防护驻站联络员现场防护员作业负责人'];
    const rand = rng(7);
    const rows: Row[] = [];
    for (let i = 1; i <= 3000; i += 1) {
      const picked = Array.from({ length: 10 }, () => chars[Math.floor(rand() * chars.length)]).join('');
      rows.push({ text: `记录${i} ${picked} 备注` });
    }
    rows[20] = { text: `关键 ${chars.slice(0, 40).join('')}` };
    seed(c, 'conv-a', rows);
    checkExact(c, 'cjk-long', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: chars.join(''),
    });
    assert.equal(selectRecentEvidenceDiagnostics.last?.strategy, 'postings');
  });
});

test('G01 长焦点 + 大量高分抑制：几何放大越过抑制洪流且 EXACT', () => {
  withCore((c) => {
    const suppressedText = `秘密结论 ${FILLER.slice(0, 40).join(' ')} zebra9 斑马`;
    const rows: Row[] = [];
    for (let i = 1; i <= 4000; i += 1) {
      rows.push({ text: i > 3000 ? suppressedText
        : i === 10 ? `关键结论 zebra9 斑马 ${FILLER.slice(0, 30).join(' ')}`
          : `事件记录 ${i} ${TOPICS[i % 8]} ${FILLER[i % 80]} beta` });
    }
    seed(c, 'conv-a', rows);
    c.db.run(
      `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      'ctl-g', 'global', '*', 'ctl-g',
      JSON.stringify([textSelector(c.db, c.store, suppressedText)]), 0, 0, NOW, 'blocked',
    );
    checkExact(c, 'suppressed-long', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: LONG_FOCUS,
    });
    assert.ok((selectRecentEvidenceDiagnostics.last?.suppressedSkipped ?? 0) >= 1000);
  });
});

test('G01 index_partial 尾部重要词经全文注入且 postings EXACT', () => {
  withCore((c) => {
    const rows: Row[] = [];
    for (let i = 1; i <= 3000; i += 1) {
      rows.push(i % 1000 === 0
        ? { text: `${'长文本填充 '.repeat(10)}关键 zebra9 斑马 ${FILLER.slice(0, 35).join(' ')}`, partial: true }
        : { text: `事件记录 ${i} ${TOPICS[i % 8]} ${FILLER[i % 80]} beta` });
    }
    seed(c, 'conv-a', rows);
    checkExact(c, 'partial-long', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: LONG_FOCUS,
    });
    assert.ok((selectRecentEvidenceDiagnostics.last?.partialRowsRead ?? 0) >= 1);
  });
});

test('G01 多会话项目长焦点逐组 postings EXACT；无重合长焦点零分回退 EXACT', () => {
  withCore((c) => {
    c.db.run("INSERT OR IGNORE INTO projects(id,name,aliases_json,status,updated_ms) VALUES('proj-g','proj-g','[]','active',?)", NOW);
    for (let conv = 0; conv < 5; conv += 1) {
      const rows: Row[] = [];
      for (let i = 1; i <= 600; i += 1) {
        rows.push({
          text: conv === 2 && i === 10
            ? `关键结论 zebra9 斑马 ${FILLER.slice(0, 30).join(' ')}`
            : `事件 ${conv}-${i} ${TOPICS[i % 8]} ${FILLER[(i + conv) % 80]} beta`,
          at: NOW + conv * 100000 + i,
        });
      }
      seed(c, `conv-${conv}`, rows, 'proj-g');
    }
    checkExact(c, 'multi-session', {
      sourceId: SRC, conversationId: 'conv-0', projectId: 'proj-g',
      maxItems: 8, maxChars: 200, focusText: LONG_FOCUS,
    });
    checkExact(c, 'no-overlap-long', {
      sourceId: SRC, conversationId: 'conv-0', projectId: 'proj-g',
      maxItems: 8, maxChars: 200,
      focusText: Array.from({ length: 60 }, (_, i) => `absent${i}`).join(' '),
    });
  });
});

test('G01 超长焦点 >512 词回退分块路径且 EXACT；短焦点保持 chunk', () => {
  withCore((c) => {
    const rows: Row[] = [];
    for (let i = 1; i <= 1000; i += 1) {
      rows.push({ text: i === 10
        ? `关键 zebra9 ${FILLER.slice(0, 30).join(' ')}`
        : `事件记录 ${i} ${TOPICS[i % 8]} 咖啡 偏好 ${FILLER[i % 80]}` });
    }
    seed(c, 'conv-a', rows);
    const hugeFocus = `${Array.from({ length: 600 }, (_, i) => `tok${i}`).join(' ')} ${FILLER.join(' ')} zebra9`;
    checkExact(c, 'huge-focus-fallback', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: hugeFocus,
    });
    assert.equal(selectRecentEvidenceDiagnostics.last?.strategy, 'chunk');
    checkExact(c, 'short-focus', {
      sourceId: SRC, conversationId: 'conv-a', maxItems: 8, maxChars: 200, focusText: '咖啡偏好',
    });
    assert.equal(selectRecentEvidenceDiagnostics.last?.strategy, 'chunk');
  });
});
