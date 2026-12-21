import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, tempRoot, removeRoot, type Core } from '../helpers';
import { collaborativeEvidenceView, type EvidenceViewItem } from '../../src/core/collaborative';
import { checkEventEvidence, checkEvidenceList, loadEvidenceEvent } from '../../src/core/evidence';
import { evidenceIndependence, evidenceIndependenceFromRow, hasIndependentDirectEvidence } from '../../src/core/source-class';
import { memorySuppressionReason, textSelector } from '../../src/core/controls';
import { assertEvidenceEpoch } from '../../src/core/epoch';
import { getMemory } from '../../src/core/memory';
import type { DbAdapter } from '../../src/core/db';
import type { Store } from '../../src/core/store';

/**
 * HF8-04 保真矩阵：HF7 旧路径留作测试侧黄金参考（不在生产双跑）。
 * goldenEvidenceView 逐字复刻 HF7 collaborativeEvidenceView：全量候选载入、
 * 每行 loadEvidenceEvent + 单条证据判定（逐行重载控制）+ evidenceIndependence、
 * JS 全量排序后 slice。HF8 实现须与之逐字段一致（deepEqual 全对象）。
 */
type ViewInput = {
  conversationId?: string; sourceId?: string; targetMemoryId?: string; limit?: number; offset?: number;
  currentEventId?: number; restoreEpoch?: string;
};

function goldenEvidenceView(db: DbAdapter, store: Store, input: ViewInput) {
  if (input.currentEventId !== undefined) {
    assertEvidenceEpoch(store, input.restoreEpoch, [{ eventId: input.currentEventId }]);
  }
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 20);
  const offset = Math.max(input.offset ?? 0, 0);
  const targetEventIds = new Set<number>();
  if (input.targetMemoryId !== undefined) {
    const target = getMemory(db, input.targetMemoryId);
    if (target !== undefined && memorySuppressionReason(db, store, target) === null) {
      for (const r of db.all<{ event_id: number }>('SELECT event_id FROM memory_sources WHERE memory_id=?', input.targetMemoryId)) {
        targetEventIds.add(r.event_id);
      }
    }
  }
  const clauses = [
    "actor='human'", "phase='visible'", 'is_current=1',
    "(extract_error IS NULL OR extract_error NOT LIKE 'forget_control:%')",
  ];
  const params: (string | number)[] = [];
  if (input.sourceId !== undefined) { clauses.push('source_id=?'); params.push(input.sourceId); }
  if (input.conversationId !== undefined) {
    if (targetEventIds.size > 0) {
      clauses.push(`(conversation_id=? OR id IN (${[...targetEventIds].map(() => '?').join(',')}))`);
      params.push(input.conversationId, ...targetEventIds);
    } else {
      clauses.push('conversation_id=?');
      params.push(input.conversationId);
    }
  }
  const rows = db.all<{
    id: number; source_id: string; conversation_id: string; event_key: string;
    text: string | null; actor: string; occurred_ms: number | null; received_ms: number;
    native_seq: number | null;
  }>(
    `SELECT id, source_id, conversation_id, event_key, text, actor, occurred_ms, received_ms, native_seq FROM events
     WHERE ${clauses.join(' AND ')}
     ORDER BY CASE WHEN native_seq IS NULL THEN 1 ELSE 0 END, native_seq DESC,
       occurred_ms DESC, received_ms DESC, id DESC`,
    ...params,
  );
  const eligible = rows.filter((r) => {
    const ev = loadEvidenceEvent(db, r.id);
    if (ev === undefined) return false;
    const check = checkEventEvidence(db, store, { eventId: r.id, role: 'direct', quote: (r.text ?? '').slice(0, 200) }, { purpose: 'memory' });
    return check.ok && evidenceIndependence(db, r.id).independent;
  });
  const currentRow = input.currentEventId === undefined ? undefined : eligible.find((r) =>
    r.id === input.currentEventId
    && (input.conversationId === undefined || r.conversation_id === input.conversationId)
    && (input.sourceId === undefined || r.source_id === input.sourceId));
  const rank = (r: (typeof eligible)[number]): number => {
    if (currentRow !== undefined && r.id === currentRow.id) return 0;
    if (targetEventIds.has(r.id)) return 1;
    return 2;
  };
  const sorted = [...eligible].sort((a, b) => rank(a) - rank(b)
    || Number(a.native_seq === null) - Number(b.native_seq === null)
    || (b.native_seq ?? 0) - (a.native_seq ?? 0)
    || (b.occurred_ms ?? 0) - (a.occurred_ms ?? 0)
    || b.received_ms - a.received_ms || b.id - a.id);
  const toItem = (r: (typeof sorted)[number], current: boolean): EvidenceViewItem => {
    const text = r.text ?? '';
    return {
      eventId: r.id, sourceId: r.source_id, conversationId: r.conversation_id, eventKey: r.event_key,
      actor: r.actor, occurredMs: r.occurred_ms,
      text: text.slice(0, 500), truncated: text.length > 500,
      independent: true, current,
    };
  };
  const page = sorted.slice(offset, offset + limit);
  return {
    items: page.map((r) => toItem(r, currentRow !== undefined && r.id === currentRow.id)),
    total: sorted.length,
    offset,
    returned: page.length,
    hasMore: offset + limit < sorted.length,
    nextOffset: offset + limit < sorted.length ? offset + limit : null,
    currentEvidence: currentRow === undefined ? null : toItem(currentRow, true),
    currentStatus: currentRow === undefined ? 'unavailable' : 'confirmed',
    restoreEpoch: store.restoreEpoch(),
  };
}

let seq = 0;
function insertEvent(core: Core, opts: {
  source?: string; conv?: string; text?: string | null; actor?: string; phase?: string;
  isCurrent?: number; nativeSeq?: number | null; occurredMs?: number | null; receivedMs?: number;
  extractError?: string | null; cls?: { independent: number; certainty: string } | null;
}): number {
  seq += 1;
  const source = opts.source ?? 's1';
  const conv = opts.conv ?? 'c1';
  const r = core.db.run(
    `INSERT INTO events(source_id,conversation_id,event_key,native_seq,occurred_ms,is_current,
       received_ms,kind,native_type,actor,phase,raw_encoding,raw_sha256,raw_len,text,extract_error)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    source, conv, `k${seq}`, opts.nativeSeq === undefined ? seq : opts.nativeSeq,
    opts.occurredMs === undefined ? 1000 + seq : opts.occurredMs,
    opts.isCurrent ?? 1, opts.receivedMs ?? 5000 + seq, 'message', 'message',
    opts.actor ?? 'human', opts.phase ?? 'visible', 'canonical_json',
    `sha${seq}`, (opts.text ?? '').length, opts.text === undefined ? `证据文本${seq}` : opts.text,
    opts.extractError ?? null,
  );
  const id = r.lastInsertRowid;
  if (opts.cls) {
    core.db.run(
      `INSERT INTO event_source_class(event_id,origin_kind,extract_eligible,independent_of_recall,certainty,classifier,basis_json,classified_ms)
       VALUES(?,?,?,?,?,?,?,?)`,
      id, opts.cls.independent === 1 ? 'user_message' : 'umcm_recall_block',
      opts.cls.independent, opts.cls.independent, opts.cls.certainty, 'test', '{}', 1,
    );
  }
  return id;
}

function insertMemory(core: Core, id: string, subjectKey: string, text: string, sources: [number, number][]): void {
  core.db.run(
    `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,created_ms,updated_ms)
     VALUES(?,'global','*','fact',?,?,'[]','active','explicit',2,1,1)`,
    id, subjectKey, text,
  );
  for (const rev of [1, 2]) {
    core.db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,1)', id, rev, text, 'test');
  }
  for (const [rev, eventId] of sources) {
    core.db.run('INSERT INTO memory_sources(memory_id,revision,event_id,role) VALUES(?,?,?,?)', id, rev, eventId, 'direct');
  }
}

function buildFixture(core: Core): Record<string, number> {
  for (const s of ['s1', 's2']) {
    core.db.run("INSERT INTO sources(id,host,profile,created_ms) VALUES(?,'h','p',1)", s);
  }
  for (const [s, c] of [['s1', 'c1'], ['s1', 'c2'], ['s2', 'c1'], ['s2', 'c9']] as const) {
    core.db.run('INSERT INTO conversations(source_id,native_id) VALUES(?,?)', s, c);
  }
  const ids: Record<string, number> = {};
  ids.a1 = insertEvent(core, { text: '我住在上海', nativeSeq: 10, occurredMs: 1000 });
  ids.a2 = insertEvent(core, { text: '我住在杭州', nativeSeq: 20, occurredMs: 2000, cls: { independent: 1, certainty: 'verified' } });
  ids.long = insertEvent(core, { text: '长'.repeat(600), nativeSeq: 30 });
  ids.exact500 = insertEvent(core, { text: '五'.repeat(500), nativeSeq: 31 });
  ids.over501 = insertEvent(core, { text: '六'.repeat(501), nativeSeq: 32 });
  ids.emoji = insertEvent(core, { text: `x${'😀'.repeat(300)}`, nativeSeq: 33 });
  ids.techBoundary = insertEvent(core, { text: `${'a'.repeat(199)}C++ 后续说明`, nativeSeq: 34 });
  ids.empty = insertEvent(core, { text: '', nativeSeq: 40 });
  ids.nullText = insertEvent(core, { text: null, nativeSeq: 41 });
  ids.spaces = insertEvent(core, { text: '   \n\t ', nativeSeq: 42 });
  ids.lateText = insertEvent(core, { text: `${' '.repeat(210)}后文内容`, nativeSeq: 43 });
  ids.assistant = insertEvent(core, { text: '助手回复', actor: 'assistant', nativeSeq: 90 });
  ids.tool = insertEvent(core, { text: '工具回执', actor: 'tool', nativeSeq: 91 });
  ids.synthetic = insertEvent(core, { text: '宿主合成', actor: 'host_synthetic', nativeSeq: 92 });
  ids.unknownActor = insertEvent(core, { text: '未知角色', actor: 'unknown', nativeSeq: 93 });
  ids.internal = insertEvent(core, { text: '内部阶段', phase: 'internal', nativeSeq: 94 });
  ids.staging = insertEvent(core, { text: '暂存阶段', phase: 'staging', nativeSeq: 95 });
  ids.notCurrent = insertEvent(core, { text: '旧版本事件', isCurrent: 0, nativeSeq: 96 });
  ids.revoked = insertEvent(core, { text: '已撤销证据', extractError: 'forget_control:ctl-x', nativeSeq: 97 });
  ids.likeWildcard = insertEvent(core, { text: '通配撤销口径', extractError: 'forgetXcontrol:foo', nativeSeq: 98 });
  ids.otherError = insertEvent(core, { text: '其他错误标记仍可用', extractError: 'some_error', nativeSeq: 99 });
  ids.derived = insertEvent(core, { text: '召回派生内容', nativeSeq: 100, cls: { independent: 0, certainty: 'verified' } });
  ids.unknownCertainty = insertEvent(core, { text: '独立性未验证但未派生', nativeSeq: 101, cls: { independent: 1, certainty: 'unknown' } });
  ids.missingClass = insertEvent(core, { text: '旧缺分类记录', nativeSeq: 102 });
  // 同排序键：native_seq 相同，occurred 含 null/负/零/正，received 部分相同靠 id 决胜
  ids.tie1 = insertEvent(core, { text: '同键一', nativeSeq: 50, occurredMs: null, receivedMs: 7000 });
  ids.tie2 = insertEvent(core, { text: '同键二', nativeSeq: 50, occurredMs: -5, receivedMs: 7000 });
  ids.tie3 = insertEvent(core, { text: '同键三', nativeSeq: 50, occurredMs: 0, receivedMs: 7000 });
  ids.tie4 = insertEvent(core, { text: '同键四', nativeSeq: 50, occurredMs: 5000, receivedMs: 6000 });
  ids.tie5 = insertEvent(core, { text: '同键五', nativeSeq: 50, occurredMs: 5000, receivedMs: 6000 });
  ids.nativeNull = insertEvent(core, { text: '无原生序号但时间最新', nativeSeq: null, occurredMs: 999999 });
  ids.nativeNeg = insertEvent(core, { text: '负原生序号', nativeSeq: -3, occurredMs: 8000 });
  ids.nativeZero = insertEvent(core, { text: '零原生序号', nativeSeq: 0, occurredMs: 8000 });
  ids.otherConv = insertEvent(core, { conv: 'c2', text: '其他会话证据', nativeSeq: 999 });
  ids.targetOtherConv = insertEvent(core, { conv: 'c2', text: '目标跨会话来源', nativeSeq: 5 });
  ids.otherSource = insertEvent(core, { source: 's2', conv: 'c1', text: '异源同会话证据', nativeSeq: 999 });
  ids.targetOtherSource = insertEvent(core, { source: 's2', conv: 'c1', text: '目标异源来源', nativeSeq: 6 });
  ids.unrelated = insertEvent(core, { source: 's2', conv: 'c9', text: '无关会话证据', nativeSeq: 999 });
  // 受控（blocked 文本选择器）与 released 截断线
  ids.controlled = insertEvent(core, { text: '被遗忘的秘密', nativeSeq: 110 });
  core.db.run(
    `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state,created_generation)
     VALUES('ctl-blocked','global','*','blocked-subj',?,0,0,1,'blocked',1)`,
    JSON.stringify([textSelector(core.db, core.store, '被遗忘的秘密')]),
  );
  ids.releasedOld = insertEvent(core, { text: '释放后旧闻', nativeSeq: 111, occurredMs: 3000 });
  core.db.run(
    `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state,created_generation,released_generation)
     VALUES('ctl-released','global','*','released-subj',?,?,4000,1,'released',1,2)`,
    JSON.stringify([textSelector(core.db, core.store, '释放后旧闻')]), ids.releasedOld,
  );
  ids.releasedNew = insertEvent(core, { text: '释放后旧闻', nativeSeq: 112, occurredMs: 5000 });
  ids.releasedUnknownTime = insertEvent(core, { text: '释放后旧闻', nativeSeq: 113, occurredMs: null });
  // 目标记忆：多 revision 来源（含跨会话/异源/派生/重复事件）
  insertMemory(core, 'mem-target', 'city', '用户住在杭州', [
    [1, ids.a1], [1, ids.targetOtherConv], [1, ids.a2], [2, ids.a2],
    [2, ids.targetOtherSource], [2, ids.derived],
  ]);
  insertMemory(core, 'mem-controlled', 'secret-subject', '受控目标正文', [
    [1, ids.targetOtherConv], [2, ids.long],
  ]);
  core.db.run(
    `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state,created_generation)
     VALUES('ctl-target','global','*','secret-subject','[]',0,0,1,'blocked',1)`,
  );
  insertMemory(core, 'mem-empty', 'empty-subj', '无来源目标', []);
  return ids;
}

function compare(core: Core, name: string, input: ViewInput): void {
  let golden: unknown; let goldenErr: string | null = null;
  let actual: unknown; let actualErr: string | null = null;
  try { golden = goldenEvidenceView(core.db, core.store, input); } catch (e) { goldenErr = e instanceof Error ? e.message : String(e); }
  try { actual = collaborativeEvidenceView(core.db, core.store, input); } catch (e) { actualErr = e instanceof Error ? e.message : String(e); }
  assert.equal(actualErr, goldenErr, `${name}: 错误口径不一致`);
  if (goldenErr === null) assert.deepEqual(actual, golden, `${name}: 逐字段不一致`);
}

test('HF8-04 证据视图保真矩阵：HF7 黄金 vs HF8 逐字段一致', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const ids = buildFixture(core);
    const epoch = core.store.restoreEpoch();
    const cases: [string, ViewInput][] = [
      ['无范围全量', {}],
      ['limit1', { limit: 1 }],
      ['limit10', { limit: 10 }],
      ['limit20', { limit: 20 }],
      ['limit0钳制', { limit: 0 }],
      ['limit25钳制', { limit: 25 }],
      ['offset1', { offset: 1, limit: 5 }],
      ['offset越界', { offset: 1000, limit: 10 }],
      ['offset恰末尾', { offset: 20, limit: 10 }],
      ['source s1', { sourceId: 's1' }],
      ['source s2', { sourceId: 's2' }],
      ['source不存在无结果', { sourceId: 'nope' }],
      ['conv c1', { conversationId: 'c1' }],
      ['conv c1+source s1', { conversationId: 'c1', sourceId: 's1' }],
      ['conv c1+source s2', { conversationId: 'c1', sourceId: 's2' }],
      ['conv不存在无结果', { conversationId: 'nope', sourceId: 's1' }],
      ['目标多版本来源', { targetMemoryId: 'mem-target' }],
      ['目标+conv跨会话来源', { targetMemoryId: 'mem-target', conversationId: 'c1', sourceId: 's1' }],
      ['目标+conv无source', { targetMemoryId: 'mem-target', conversationId: 'c1' }],
      ['目标受控不提rank不跨会话', { targetMemoryId: 'mem-controlled', conversationId: 'c1', sourceId: 's1' }],
      ['目标不存在', { targetMemoryId: 'mem-nope', conversationId: 'c1', sourceId: 's1' }],
      ['目标无来源', { targetMemoryId: 'mem-empty', conversationId: 'c1', sourceId: 's1' }],
      ['目标分页limit1', { targetMemoryId: 'mem-target', conversationId: 'c1', sourceId: 's1', limit: 1 }],
      ['目标分页offset2', { targetMemoryId: 'mem-target', conversationId: 'c1', sourceId: 's1', limit: 2, offset: 2 }],
      ['当前非最新', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.a1, restoreEpoch: epoch }],
      ['当前长文本截断', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.long, restoreEpoch: epoch }],
      ['当前页外独立返回', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.a1, restoreEpoch: epoch, offset: 5, limit: 3 }],
      ['当前同时是目标来源', { targetMemoryId: 'mem-target', conversationId: 'c1', sourceId: 's1', currentEventId: ids.a1, restoreEpoch: epoch }],
      ['当前派生不合格', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.derived, restoreEpoch: epoch }],
      ['当前受控不合格', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.controlled, restoreEpoch: epoch }],
      ['当前撤销不合格', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.revoked, restoreEpoch: epoch }],
      ['当前助手不合格', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.assistant, restoreEpoch: epoch }],
      ['当前其他会话不声明', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.otherConv, restoreEpoch: epoch }],
      ['当前目标跨会话不声明但rank1', { targetMemoryId: 'mem-target', conversationId: 'c1', sourceId: 's1', currentEventId: ids.targetOtherConv, restoreEpoch: epoch }],
      ['当前无范围跨会话确认', { currentEventId: ids.otherConv, restoreEpoch: epoch }],
      ['当前不存在', { conversationId: 'c1', sourceId: 's1', currentEventId: 99999, restoreEpoch: epoch }],
      ['当前错epoch拒绝', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.a2, restoreEpoch: 'stale-epoch' }],
      ['当前缺epoch拒绝', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.a2 }],
      ['无当前错epoch忽略', { conversationId: 'c1', sourceId: 's1', restoreEpoch: 'stale-epoch' }],
      ['当前source不匹配', { sourceId: 's1', currentEventId: ids.otherSource, restoreEpoch: epoch }],
      ['非整数offset/limit页窗口', { conversationId: 'c1', sourceId: 's1', offset: 0.5, limit: 10 }],
      ['非整数offset进位', { conversationId: 'c1', sourceId: 's1', offset: 1.9, limit: 1 }],
    ];
    for (const [name, input] of cases) compare(core, name, input);

    // 状态变化后下一次查询按新状态判定（无资格/total 缓存）
    const added = insertEvent(core, { text: '变化后新证据', nativeSeq: 200 });
    compare(core, '新事件后', { conversationId: 'c1', sourceId: 's1', currentEventId: added, restoreEpoch: epoch });
    core.db.run('UPDATE event_source_class SET independent_of_recall=1 WHERE event_id=?', ids.derived);
    compare(core, '分类变化后派生转独立', { conversationId: 'c1', sourceId: 's1' });
    core.db.run("DELETE FROM memory_controls WHERE id='ctl-blocked'");
    compare(core, '控制解除后', { conversationId: 'c1', sourceId: 's1' });
    core.db.run('INSERT INTO memory_sources(memory_id,revision,event_id,role) VALUES(?,?,?,?)', 'mem-target', 2, ids.otherConv, 'direct');
    compare(core, '目标来源新增后', { targetMemoryId: 'mem-target', conversationId: 'c1', sourceId: 's1' });
    core.db.run("UPDATE events SET extract_error='forget_control:ctl-late' WHERE id=?", ids.a2);
    compare(core, '当前事件被撤销后', { conversationId: 'c1', sourceId: 's1', currentEventId: ids.a2, restoreEpoch: epoch });
    // 选择器密钥缺失（旧库异常状态）：判定中惰性重建密钥不崩溃，口径与黄金一致
    core.db.run("DELETE FROM meta WHERE key='control_text_key'");
    compare(core, '选择器密钥缺失重建', { conversationId: 'c1', sourceId: 's1' });
    assert.ok(core.store.meta('control_text_key') !== undefined, '密钥应已重建持久化');
  } finally { core.close(); removeRoot(root); }
});

test('HF8-04 证据视图 SQL 数量有界且控制只预加载一次', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    core.db.run("INSERT INTO sources(id,host,profile,created_ms) VALUES('s1','h','p',1)");
    core.db.run("INSERT INTO conversations(source_id,native_id) VALUES('s1','c1')");
    core.db.transaction(() => {
      for (let i = 0; i < 400; i += 1) {
        insertEvent(core, { text: `批量证据${i}号内容`, nativeSeq: i, cls: i % 3 === 0 ? { independent: 0, certainty: 'verified' } : null });
      }
    });
    const sqlLog: string[] = [];
    const db = core.db as unknown as Record<string, (...args: any[]) => any>;
    const orig = { get: db.get.bind(core.db), all: db.all.bind(core.db), run: db.run.bind(core.db), iterate: db.iterate.bind(core.db) };
    db.get = (sql: string, ...p: unknown[]) => { sqlLog.push(sql); return orig.get(sql, ...p); };
    db.all = (sql: string, ...p: unknown[]) => { sqlLog.push(sql); return orig.all(sql, ...p); };
    db.run = (sql: string, ...p: unknown[]) => { sqlLog.push(sql); return orig.run(sql, ...p); };
    db.iterate = function* (sql: string, ...p: unknown[]) { sqlLog.push(sql); yield* orig.iterate(sql, ...p) as Iterable<unknown>; };
    let view: ReturnType<typeof collaborativeEvidenceView>;
    try {
      view = collaborativeEvidenceView(core.db, core.store, {
        conversationId: 'c1', sourceId: 's1', limit: 20,
        currentEventId: 1, restoreEpoch: core.store.restoreEpoch(),
      });
    } finally {
      db.get = orig.get; db.all = orig.all; db.run = orig.run; db.iterate = orig.iterate;
    }
    assert.ok(view.total > 200, `total 应为精确计数，实际 ${view.total}`);
    assert.ok(sqlLog.length <= 8, `SQL 数量应有界（与事件数无关），实际 ${sqlLog.length}: ${sqlLog.join(' | ')}`);
    const controlLoads = sqlLog.filter((s) => s.includes('FROM memory_controls WHERE'));
    assert.equal(controlLoads.length, 1, 'prepareControls 应只预加载一次');
    assert.equal(sqlLog.some((s) => /FROM events WHERE id=\?/.test(s)), false, '不得逐行按 ID 加载事件');
  } finally { core.close(); removeRoot(root); }
});

test('HF8-04 共享判定抽取：checkEvidenceList 控制预加载一次、独立性纯判定与批量口径', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const ids = buildFixture(core);
    // 独立性纯判定：缺分类 / 派生 / 独立
    assert.deepEqual(evidenceIndependenceFromRow(undefined), { independent: true, certainty: 'unknown' });
    assert.deepEqual(evidenceIndependenceFromRow(null), { independent: true, certainty: 'unknown' });
    assert.deepEqual(evidenceIndependenceFromRow({ independent_of_recall: 0, certainty: 'verified' }), { independent: false, certainty: 'verified' });
    assert.deepEqual(evidenceIndependenceFromRow({ independent_of_recall: 1, certainty: 'unknown' }), { independent: true, certainty: 'unknown' });
    // hasIndependentDirectEvidence 批量口径与 HF7 一致（含重复引用逐条计数）
    assert.equal(hasIndependentDirectEvidence(core.db, [{ eventId: ids.derived, role: 'direct' }]).ok, false);
    assert.equal(hasIndependentDirectEvidence(core.db, [
      { eventId: ids.derived, role: 'direct' }, { eventId: ids.derived, role: 'direct' },
    ]).ok, false);
    assert.equal(hasIndependentDirectEvidence(core.db, [
      { eventId: ids.derived, role: 'direct' }, { eventId: ids.missingClass, role: 'direct' },
    ]).ok, true);
    assert.equal(hasIndependentDirectEvidence(core.db, [{ eventId: ids.derived, role: 'support' }]).ok, true);
    // checkEvidenceList：受控行失败原因不变，控制只加载一次
    const sqlLog: string[] = [];
    const db = core.db as unknown as Record<string, (...args: any[]) => any>;
    const origAll = db.all.bind(core.db);
    db.all = (sql: string, ...p: unknown[]) => { sqlLog.push(sql); return origAll(sql, ...p); };
    let result: ReturnType<typeof checkEvidenceList>;
    try {
      result = checkEvidenceList(core.db, core.store, [
        { eventId: ids.a1, role: 'direct', quote: '我住在上海' },
        { eventId: ids.a2, role: 'direct', quote: '我住在杭州' },
        { eventId: ids.controlled, role: 'direct', quote: '被遗忘的秘密' },
      ], { purpose: 'memory' });
    } finally { db.all = origAll; }
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.reason, /^source_controlled:control_blocked_text:ctl-blocked:/);
    assert.equal(sqlLog.filter((s) => s.includes('FROM memory_controls WHERE')).length, 1);
  } finally { core.close(); removeRoot(root); }
});
