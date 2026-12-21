import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate, reindexMemory } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { retrieveCandidates, detectTemporalIntent, resolveTimeZone, RANK_ALPHA } from '../../src/core/candidates';
import { selectMemories } from '../../src/core/retrieve';
import { planContext } from '../../src/core/context';
import { parseContextRequest } from '../../src/contracts/context';
import { applyProjectWrite, applyTaskWrite, getTask } from '../../src/core/task';
import { parseProjectWriteRequest, parseTaskWriteRequest } from '../../src/contracts/task';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG } from '../../src/core/extract';
import { exactTerms, recallFragments, toGramText } from '../../src/core/tokenize';
import { memorySearch } from '../../src/core/retrieve';
import { parseMemorySearchRequest } from '../../src/contracts/memory';
import { readHistory, searchHistory, parseSearchInput, SCAN_LIMITS } from '../../src/core/search';

const SRC = 's5m11';
const CONV = 'c1';
const NOW = Date.UTC(2026, 11, 13, 12, 0, 0);
const DAY = 86_400_000;

function seed(core: Core, items: { key: string; text: string; occurredAtMs?: number }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const ids: number[] = [];
  for (let i = 0; i < items.length; i += 60) {
    const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, items.slice(i, i + 60).map((e) => envelope(SRC, CONV, {
      eventKey: e.key, text: e.text, actor: 'human', ...(e.occurredAtMs !== undefined ? { occurredAtMs: e.occurredAtMs } : {}),
    })))));
    ids.push(...r.committed.map((c) => c.eventId as number));
  }
  return ids;
}

function add(core: Core, subjectKey: string, text: string, opts: { eventId?: number; scope?: string; scopeId?: string; nowMs?: number; authority?: boolean } = {}): string {
  const quote = opts.eventId === undefined ? text : (core.db.get<{ text: string }>('SELECT text FROM events WHERE id=?', opts.eventId)?.text ?? text);
  const out = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `op-${subjectKey}-${Math.random().toString(36).slice(2)}`, sourceId: SRC, action: 'create',
    scope: opts.scope ?? 'global', scopeId: opts.scopeId ?? '*', subjectKey, kind: 'fact', text,
    ...(opts.eventId !== undefined ? { evidenceRefs: [{ eventId: opts.eventId, quote, role: 'direct' }] } : {}),
    userAuthorized: true,
  }), { owner: true, ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}) });
  return out.memoryId!;
}

function context(core: Core, userText: string, extra: Record<string, unknown> = {}) {
  return planContext(core.db, core.store, parseContextRequest({
    sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: `r-${Math.random()}`, mode: 'tool',
    userText, maxExtraTokens: 1200, ...extra,
  }), NOW);
}

test('R01 主题相关但正文无词法片段：实际 ContextPlan 保留有效候选', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seed(core, [{ key: 'k', text: '发布负责人是张三' }]);
    const id = add(core, '发布负责人', '张三');
    core.db.run('DELETE FROM memory_fts WHERE memory_id=?', id);
    core.db.run('INSERT INTO memory_fts(memory_id,grams) VALUES(?,?)', id, toGramText('张三'));
    const plan = context(core, '发布负责人是谁');
    assert.ok(plan.blocks.some((b) => b.kind === 'memory' && b.text.includes('张三')));
    const direct = retrieveCandidates(core.db, { text: '发布负责人是谁', nowMs: NOW, intent: 'auto_recall', maxCandidates: 100 });
    assert.ok(direct.candidates.find((c) => c.row.id === id)?.explain.paths.includes('subject'));
    assert.ok(!direct.candidates.find((c) => c.row.id === id)?.explain.paths.includes('lexical'));
  } finally { core.close(); removeRoot(root); }
});

test('R01 历史回指长问句允许单个可靠词法片段准入', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const ids = seed(core, [{ key: 'city', text: '我住在杭州' }]);
    const id = add(core, 'city', '用户住在杭州', { eventId: ids[0] });
    core.db.run("UPDATE memories SET authority='inferred' WHERE id=?", id);
    reindexMemory(core.db, id);
    const plan = context(core, '我之前说住在哪里？');
    assert.ok(plan.blocks.some((b) => b.kind === 'memory' && b.text.includes('杭州')));
    assert.equal(context(core, '量子计算机采购流程').blocks.filter((b) => b.kind === 'memory').length, 0);
  } finally { core.close(); removeRoot(root); }
});

test('R01 时间路径使用事实发生时间，updated_ms 不得冒充发生时间', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [old] = seed(core, [{ key: 'old', text: '去年完成机房迁移', occurredAtMs: Date.UTC(2025, 5, 1) }]);
    const [unknown] = seed(core, [{ key: 'unknown', text: '历史记录' }]);
    add(core, 'migration', '机房迁移完成', { eventId: old, nowMs: NOW });
    add(core, 'unknown-time', '历史记录', { eventId: unknown, nowMs: NOW });
    const result = retrieveCandidates(core.db, { text: '去年', nowMs: NOW, intent: 'auto_recall', timeZone: 'UTC', maxCandidates: 100 });
    assert.ok(result.candidates.some((c) => c.row.subject_key === 'migration'));
    assert.ok(!result.candidates.some((c) => c.row.subject_key === 'unknown-time'));
  } finally { core.close(); removeRoot(root); }
});

test('R01 同项目无关、近期无关、无答案与作用域外候选均不进入最终 ContextPlan', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seed(core, [{ key: 'k', text: '项目资料' }]);
    const p1 = applyProjectWrite(core.db, core.store, parseProjectWriteRequest({ operationId: 'p1', sourceId: SRC, action: 'create', name: '项目一' }), { owner: true }).receipt.projectId as string;
    const p2 = applyProjectWrite(core.db, core.store, parseProjectWriteRequest({ operationId: 'p2', sourceId: SRC, action: 'create', name: '项目二' }), { owner: true }).receipt.projectId as string;
    add(core, 'same-project', '财务报销规则', { scope: 'project', scopeId: p1, nowMs: NOW });
    add(core, 'recent-unrelated', '午饭吃了面', { nowMs: NOW });
    add(core, 'other-project', '部署负责人是李四', { scope: 'project', scopeId: p2, nowMs: NOW });
    const plan = context(core, '部署负责人是谁', { projectId: p1 });
    const text = plan.blocks.map((b) => b.text).join('\n');
    assert.doesNotMatch(text, /财务报销规则|午饭吃了面|部署负责人是李四/);
    assert.equal(context(core, '量子计算机采购流程').blocks.filter((b) => b.kind === 'memory').length, 0);
  } finally { core.close(); removeRoot(root); }
});

test('R01 证据路径低词法候选可准入；提取请求记录实际进入模型的候选', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const ids = seed(core, [{ key: 'k', text: '事故编号 A-17，设备故障已处理' }]);
    const id = add(core, 'incident', '设备故障已处理', { eventId: ids[0] });
    const result = retrieveCandidates(core.db, { text: '事故编号', nowMs: NOW, intent: 'extract_baseline', eventIds: ids, maxCandidates: 100 });
    const hit = result.candidates.find((c) => c.row.id === id);
    assert.ok(hit?.explain.paths.includes('evidence'));
    const scheduler = new ExtractionScheduler(core.db, core.store, null, DEFAULT_EXTRACT_CONFIG, () => NOW);
    const request = scheduler.buildRequest(SRC, CONV, ids);
    assert.ok(request.retrieval.candidateMemoryIds.includes(id));
    assert.ok(request.retrieval.selectedMemoryIds.includes(id));
    assert.ok(request.input.existingMemories.some((m) => m.id === id));
  } finally { core.close(); removeRoot(root); }
});

test('R01 多路命中只保留一个身份；路径数不增加独立证据数', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const ids = seed(core, [{ key: 'k', text: '缓存策略' }]);
    const direct = add(core, '缓存策略', '缓存策略采用 TTL 60 秒', { eventId: ids[0] });
    const lexical = add(core, 'cache', '缓存策略采用 TTL 60 秒', { eventId: ids[0] });
    const result = retrieveCandidates(core.db, { text: '缓存策略', nowMs: NOW, intent: 'auto_recall', eventIds: ids, maxCandidates: 100 });
    assert.equal(result.candidates.filter((c) => c.row.id === direct).length, 1);
    assert.ok(result.candidates.find((c) => c.row.id === direct)!.explain.paths.length >= 2);
    const a = result.candidates.find((c) => c.row.id === direct)!;
    const b = result.candidates.find((c) => c.row.id === lexical)!;
    assert.equal(a.explain.factors.evidence, b.explain.factors.evidence);
  } finally { core.close(); removeRoot(root); }
});

test('R02 质量信号有界；明确陈述优先于模型推断', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seed(core, [{ key: 'k', text: '部署窗口' }]);
    const inferred = add(core, 'deploy-inferred', '部署窗口是周日');
    const confirmed = add(core, 'deploy-confirmed', '部署窗口是周日');
    core.db.run("UPDATE memories SET authority='inferred' WHERE id=?", inferred);
    core.db.run("UPDATE memories SET authority='user_confirmed' WHERE id=?", confirmed);
    reindexMemory(core.db, inferred); reindexMemory(core.db, confirmed);
    const result = retrieveCandidates(core.db, { text: '部署窗口', nowMs: NOW, intent: 'auto_recall', maxCandidates: 100 });
    assert.equal(result.candidates[0]?.row.id, confirmed);
    const lower = Object.values(RANK_ALPHA).reduce((x, y) => x * (1 - y / 2), 1);
    const upper = Object.values(RANK_ALPHA).reduce((x, y) => x * (1 + y / 2), 1);
    for (const c of result.candidates) {
      assert.ok(c.explain.factors.qualityMultiplier >= lower - 1e-9 && c.explain.factors.qualityMultiplier <= upper + 1e-9);
    }
  } finally { core.close(); removeRoot(root); }
});

test('R03 中文双字、英文停用词、日文、混排、标识符与长查询', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seed(core, [{ key: 'k', text: '检索评测' }]);
    add(core, 'zh', '数据库回滚窗口是三十分钟');
    add(core, 'en', 'The rollback window is thirty minutes');
    add(core, 'ja', 'データベースの移行手順');
    add(core, 'tech', 'Node.js 部署使用 v2.1.0');
    add(core, 'file', '源码位于 src/core/candidates.ts');
    const query = (text: string) => retrieveCandidates(core.db, { text, nowMs: NOW, intent: 'auto_recall', maxCandidates: 100 }).candidates.map((c) => c.row.subject_key);
    assert.ok(query('数据库回滚窗口').includes('zh'));
    assert.ok(query('what is the rollback window').includes('en'));
    assert.ok(query('データベース 移行').includes('ja'));
    assert.ok(query('Node.js 部署 v2.1.0').includes('tech'));
    assert.ok(query('请告诉我 src/core/candidates.ts 在哪里').includes('file'));
    assert.ok(query('在很多不重要的背景描述之后，请告诉我数据库回滚窗口到底是多少').includes('zh'));
    assert.ok(!recallFragments('what is the rollback window').some((f) => ['what', 'is', 'the'].includes(f.token)));
    assert.deepEqual(exactTerms('src/core/candidates.ts v2.1.0'), ['src/core/candidates.ts', 'v2.1.0']);
  } finally { core.close(); removeRoot(root); }
});

test('R04 日历边界、滚动窗口、时区来源与无效时区拒绝', () => {
  assert.equal(resolveTimeZone('Asia/Shanghai').source, 'caller');
  assert.equal(resolveTimeZone(undefined).timeZone.length > 0, true);
  const now = Date.UTC(2026, 11, 13, 20, 0, 0);
  const today = detectTemporalIntent('今天', now, 'Asia/Shanghai')!;
  assert.equal(today.fromMs, Date.UTC(2026, 11, 13, 16, 0, 0));
  assert.equal(today.toMs, Date.UTC(2026, 11, 14, 16, 0, 0));
  assert.deepEqual([detectTemporalIntent('本周', now, 'Asia/Shanghai')!.fromMs, detectTemporalIntent('本周', now, 'Asia/Shanghai')!.toMs], [Date.UTC(2026, 11, 13, 16), Date.UTC(2026, 11, 20, 16)]);
  assert.deepEqual([detectTemporalIntent('上月', now, 'Asia/Shanghai')!.fromMs, detectTemporalIntent('上月', now, 'Asia/Shanghai')!.toMs], [Date.UTC(2026, 9, 31, 16), Date.UTC(2026, 10, 30, 16)]);
  assert.equal(detectTemporalIntent('最近 7 天', now, 'UTC')!.toMs - detectTemporalIntent('最近 7 天', now, 'UTC')!.fromMs, 7 * DAY);
  assert.throws(() => parseContextRequest({ sourceId: SRC, conversationId: CONV, turnKey: 't', requestKey: 'r', mode: 'tool', userText: '今天', maxExtraTokens: 100, timeZone: 'Mars/Olympus' }));
});

test('R06 实际 ContextPlan 按预算选择 full / compact / minimal，任务身份不断链', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [eventId] = seed(core, [{ key: 'k', text: '创建任务' }]);
    applyTaskWrite(core.db, core.store, parseTaskWriteRequest({
      operationId: 'task-levels', sourceId: SRC, action: 'create',
      patch: {
        title: '发布', goal: '完成发布',
        progress: { confirmed: ['已完成备份'], uncertain: ['窗口未确认'], remaining: ['执行发布'] },
        pending: { nextStep: '灰度', blocking: '等待窗口', needsObservation: false, unconfirmedAction: '删除旧库' },
      },
      evidenceRefs: [{ eventId, fieldKey: 'goal' }], userAuthorized: true,
    }), { owner: true, nowMs: NOW });
    const taskId = core.db.get<{ id: string }>('SELECT id FROM tasks ORDER BY id LIMIT 1')!.id;
    const taskText = (budget: number): string | undefined => context(core, '继续', { taskId, maxExtraTokens: budget })
      .blocks.find((block) => block.kind === 'task')?.text;
    const full = taskText(600)!;
    const compact = taskText(400)!;
    const minimal = taskText(300)!;
    assert.match(full, /已确认进度/);
    assert.match(full, /未确认动作/);
    assert.doesNotMatch(compact, /已确认进度|未确认动作/);
    assert.match(compact, /下一步：灰度/);
    assert.doesNotMatch(minimal, /下一步：灰度|已确认进度|未确认动作/);
    assert.match(minimal, /发布/);
    assert.equal(taskText(0), undefined);
  } finally { core.close(); removeRoot(root); }
});

test('R07 极端预算实际调用 planContext：保留任务引用与按需详情提示', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [eventId] = seed(core, [{ key: 'k', text: '创建任务' }]);
    applyTaskWrite(core.db, core.store, parseTaskWriteRequest({ operationId: 'task-create', sourceId: SRC, action: 'create', patch: { title: '发布', goal: '完成发布' }, evidenceRefs: [{ eventId, fieldKey: 'goal' }], userAuthorized: true }), { owner: true, nowMs: NOW });
    const taskId = core.db.get<{ id: string }>('SELECT id FROM tasks ORDER BY id LIMIT 1')!.id;
    const plan = context(core, '继续', { taskId, maxExtraTokens: 0 });
    assert.equal(plan.taskRef, `task:${taskId}`);
    assert.match(plan.taskDetailHint ?? '', /按需读取/);
    assert.ok(!plan.blocks.some((b) => b.kind === 'task'));
  } finally { core.close(); removeRoot(root); }
});

test('R08 同字段同时 update+clear：clear 胜出；未列字段保持', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [eventId] = seed(core, [{ key: 'k', text: '更新任务' }]);
    applyTaskWrite(core.db, core.store, parseTaskWriteRequest({ operationId: 'tc', sourceId: SRC, action: 'create', patch: { title: '发布', goal: '完成发布', pending: { nextStep: '灰度' } }, evidenceRefs: [{ eventId, fieldKey: 'goal' }], userAuthorized: true }), { owner: true, nowMs: NOW });
    const taskId = core.db.get<{ id: string }>('SELECT id FROM tasks ORDER BY id LIMIT 1')!.id;
    applyTaskWrite(core.db, core.store, parseTaskWriteRequest({ operationId: 'tu', sourceId: SRC, action: 'update', taskId, expectedRevision: 1, patch: { pending: { nextStep: '全量', clear: ['nextStep'] } }, evidenceRefs: [{ eventId, fieldKey: 'pending', segment: 'nextStep' }], userAuthorized: true }), { owner: true, nowMs: NOW });
    const pending = JSON.parse(getTask(core.db, taskId)!.pending_json) as Record<string, unknown>;
    assert.equal(pending.nextStep, undefined);
    assert.equal(pending.needsObservation, true);
  } finally { core.close(); removeRoot(root); }
});

test('R09/R12 分页稳定、计数不缩减；历史窗口在访问过滤后仍给足可见条数', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seed(core, [{ key: 'k', text: '分页' }]);
    for (let i = 0; i < 260; i += 1) add(core, `page-${String(i).padStart(3, '0')}`, `分页记录 ${i}`);
    const one = memorySearch(core.db, parseMemorySearchRequest({ query: '分页记录', limit: 100 }), { management: false, store: core.store, nowMs: NOW });
    assert.equal(one.items.length, 100); assert.ok(one.nextCursor);
    const two = memorySearch(core.db, parseMemorySearchRequest({ query: '分页记录', limit: 100, cursor: one.nextCursor }), { management: false, store: core.store, nowMs: NOW });
    assert.equal(two.items.length, 100);
    assert.equal(new Set([...one.items, ...two.items].map((x) => x.memoryId)).size, 200);
    const events = seed(core, Array.from({ length: 90 }, (_, i) => ({ key: `h${i}`, text: `历史 ${i}` })));
    const anchor = events[30]!;
    const history = readHistory(core.db, core.store, { eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'h30', eventId: anchor }, mode: 'context', contextWindow: 20 });
    assert.equal(history.context!.before.length, 20);
    assert.deepEqual(history.context!.before.map((x) => x.eventRef.eventId), events.slice(10, 30));
  } finally { core.close(); removeRoot(root); }
});

test('R11 扫描结果不因预算缩减；精确子串与续扫语义保持', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const noise = Array.from({ length: 200 }, (_, i) => ({ key: `n${i}`, text: `噪声 ${i}` }));
    const ids = seed(core, [...noise, { key: 'hit', text: 'needle exact', occurredAtMs: 5000 }]);
    assert.ok(ids.length === 201);
    const saved = { ...SCAN_LIMITS };
    try {
      Object.assign(SCAN_LIMITS, { main: 100, substring: 1, page: 2 });
      const result = searchHistory(core.db, core.store, parseSearchInput({ query: 'needle exact', limit: 5 }));
      assert.equal(result.items.length, 1);
      assert.match(result.items[0]!.excerpt, /needle exact/);
    } finally {
      Object.assign(SCAN_LIMITS, saved);
    }
  } finally { core.close(); removeRoot(root); }
});
