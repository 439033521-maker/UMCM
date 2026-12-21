import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { retrieveCandidates, detectTemporalIntent, scoreCandidate, RANK_ALPHA } from '../../src/core/candidates';
import { selectMemories, selectMemoriesDiagnostics } from '../../src/core/retrieve';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG } from '../../src/core/extract';
import { applyTaskWrite, getTask } from '../../src/core/task';
import { parseTaskWriteRequest } from '../../src/contracts/task';
import { taskBlock } from '../../src/core/context';

const SRC = 's5m1';
const CONV = 'c1';

function seed(core: Core, events: { key: string; text: string; actor?: 'human' | 'assistant' }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, events.map((e) => envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: e.actor ?? 'human' })))),
  );
  return r.committed.map((c) => c.eventId as number);
}

function addMemory(core: Core, subjectKey: string, text: string, opts: { scope?: string; scopeId?: string; nowMs?: number } = {}): void {
  applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: `op-${subjectKey}-${Math.random().toString(36).slice(2)}`,
      sourceId: SRC,
      action: 'create',
      scope: opts.scope ?? 'global',
      scopeId: opts.scopeId ?? '*',
      subjectKey,
      kind: 'fact',
      text,
      userAuthorized: true,
    }),
    { owner: true, ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}) },
  );
}

test('M02/M03 多路径召回：主题路径可补回被词法路径截断的候选', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '我们讨论一下部署方案' }]);
    // 词法噪声：大量含查询词的近似记忆，把真正的主题记忆挤出词法前排。
    for (let i = 0; i < 120; i += 1) addMemory(core, `noise-${i}`, `部署方案讨论记录 ${i}：与主题无关的填充文本`);
    // 目标记忆的 subject_key 含查询词（实体命中），正文词法名次被噪声挤到深处。
    addMemory(core, '部署方案-target', '生产环境部署目标是杭州机房');
    const result = retrieveCandidates(core.db, {
      text: '部署方案',
      nowMs: Date.now(),
      intent: 'auto_recall',
      maxCandidates: 50,
      perPathLimit: 20,
    });
    assert.ok(result.diagnostics.pathsRun.includes('lexical'));
    assert.ok(result.diagnostics.pathsRun.includes('subject'));
    // 主题路径按 subject_key/keywords/text 命中，结果里必须出现该主题记忆（哪怕词法名次靠后）。
    const hit = result.candidates.find((c) => c.row.subject_key === '部署方案-target');
    assert.ok(hit !== undefined, '主题路径应补回目标记忆');
    assert.ok(hit!.explain.paths.includes('subject'));
    assert.equal(hit!.explain.hits.find((h) => h.path === 'subject')!.rank, 1, '实体命中应排在主题路径首位');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M04 融合去重：同一候选跨路径只出现一次并保留全部命中路径', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '缓存策略' }]);
    // subject_key 含查询词，确保同时被词法路径（正文）与主题路径（实体）命中，用于验证跨路径去重。
    addMemory(core, '缓存策略-policy', '缓存策略采用 TTL 60 秒');
    const result = retrieveCandidates(core.db, {
      text: '缓存策略 TTL',
      nowMs: Date.now(),
      intent: 'auto_recall',
      maxCandidates: 20,
      perPathLimit: 10,
    });
    const ids = result.candidates.map((c) => c.row.id);
    assert.equal(new Set(ids).size, ids.length, '候选不得重复');
    const target = result.candidates.find((c) => c.row.subject_key === '缓存策略-policy');
    assert.ok(target !== undefined);
    assert.ok(target!.explain.hits.length >= 2, '应同时记录词法与主题两条命中');
    const hitPaths = [...new Set(target!.explain.hits.map((h) => h.path))];
    assert.ok(hitPaths.includes('lexical') && hitPaths.includes('subject'), '命中路径应包含词法与主题（M3 另可含 semantic）');
    assert.ok(target!.explain.hits.every((h) => h.rank >= 1));
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M05 有界排序：乘性因子严格落在 [0.81, 1.21] 内，无时间意图时时间因子为中性', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '排序' }]);
    addMemory(core, 'a', '排序因子测试');
    const row = core.db.get<Parameters<typeof scoreCandidate>[0]>('SELECT * FROM memories LIMIT 1');
    assert.ok(row !== undefined);
    const f = scoreCandidate(row!, 1, 5, Date.now(), null);
    assert.equal(f.temporal, 0.5);
    const max = (1 + RANK_ALPHA.recency / 2) * (1 + RANK_ALPHA.temporal / 2) * (1 + RANK_ALPHA.evidence / 2);
    const min = (1 - RANK_ALPHA.recency / 2) * (1 - RANK_ALPHA.temporal / 2) * (1 - RANK_ALPHA.evidence / 2);
    assert.ok(f.multiplier <= max + 1e-9 && f.multiplier >= min - 1e-9);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M03 时间路径：仅在查询含明确时间表达时启用', () => {
  const now = Date.UTC(2026, 11, 13, 12, 0, 0);
  assert.equal(detectTemporalIntent('缓存策略是什么', now), null);
  const w = detectTemporalIntent('昨天的部署记录', now);
  assert.ok(w !== null && w.reason === 'yesterday');
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '昨天我们聊了部署' }]);
    const result = retrieveCandidates(core.db, { text: '昨天的部署', nowMs: now, intent: 'auto_recall', maxCandidates: 10 });
    assert.ok(result.diagnostics.pathsRun.includes('temporal'));
    const noIntent = retrieveCandidates(core.db, { text: '部署', nowMs: now, intent: 'auto_recall', maxCandidates: 10 });
    assert.ok(noIntent.diagnostics.pathsSkipped.includes('temporal'));
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M06 提取前检索：最早的强相关记忆不再被「最近 200 条」截断排除', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core, [{ key: 'k1', text: '请确认数据库迁移的回滚窗口是多少' }]);
    // 最早创建、且与本次候选高度相关的记忆（旧实现按 updated_ms DESC 截断 200 条时必然被排除）。
    addMemory(core, 'rollback-window', '数据库迁移的回滚窗口是 30 分钟');
    // 之后写入 210 条无关记忆，制造超过 200 条的规模。
    for (let i = 0; i < 210; i += 1) addMemory(core, `filler-${i}`, `无关记忆 ${i}：与迁移回滚无关的日常记录`);
    const scheduler = new ExtractionScheduler(core.db, core.store, null, DEFAULT_EXTRACT_CONFIG);
    const built = scheduler.buildRequest(SRC, CONV, ids);
    const keys = built.input.existingMemories.map((m) => m.subjectKey);
    assert.ok(keys.includes('rollback-window'), '最早的强相关记忆必须进入提取基线');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M02 自动召回：复用统一候选引擎并输出路径诊断', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    addMemory(core, 'city', '用户住在杭州');
    const picked = selectMemories(core.db, {
      store: core.store,
      userText: '我住在杭州吗',
      conversationKey: `${SRC}\u0000${CONV}`,
      visibleMemoryIds: [],
    });
    assert.ok(picked.length >= 1);
    assert.ok(picked[0]!.explain !== undefined);
    assert.ok(selectMemoriesDiagnostics.last !== null);
    assert.ok(selectMemoriesDiagnostics.last!.pathsRun.includes('lexical'));
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M09 任务块分级：full / compact / minimal 输出字段随之收敛', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '任务开始' }]);
    const eventId = core.db.get<{ id: number }>("SELECT id FROM events WHERE source_id=? AND conversation_id=? LIMIT 1", SRC, CONV)!.id;
    applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't1',
        sourceId: SRC,
        action: 'create',
        patch: {
          title: '迁移数据库',
          goal: '把旧库迁到新库',
          progress: { confirmed: ['已完成备份'], uncertain: ['回滚窗口未确认'], remaining: ['执行迁移'] },
          pending: { nextStep: '执行迁移', blocking: '等待窗口', needsObservation: false, unconfirmedAction: '删除旧库' },
        },
        evidenceRefs: [{ eventId, fieldKey: 'title' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const task = core.db.get<Parameters<typeof taskBlock>[1]>("SELECT * FROM tasks LIMIT 1")!;
    const full = taskBlock(core.db, task, 'full');
    const compact = taskBlock(core.db, task, 'compact');
    const minimal = taskBlock(core.db, task, 'minimal');
    assert.ok(full.text.includes('未确认动作：删除旧库'));
    assert.ok(full.text.includes('已确认进度'));
    assert.ok(!compact.text.includes('已确认进度'));
    assert.ok(compact.text.includes('下一步：执行迁移'));
    assert.ok(!minimal.text.includes('下一步：执行迁移'));
    assert.ok(minimal.text.includes('迁移数据库'));
    assert.ok(full.text.length > compact.text.length && compact.text.length > minimal.text.length);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M11 字段三态：clear 显式清空可选段，未提供则保持', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '任务开始' }]);
    const eventId = core.db.get<{ id: number }>("SELECT id FROM events WHERE source_id=? AND conversation_id=? LIMIT 1", SRC, CONV)!.id;
    const created = applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't2',
        sourceId: SRC,
        action: 'create',
        patch: {
          title: '发布',
          goal: '发布 2.1',
          pending: { nextStep: '灰度', blocking: '等待审批', needsObservation: false, unconfirmedAction: '全量发布' },
        },
        evidenceRefs: [{ eventId, fieldKey: 'title' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    void created;
    const taskId = core.db.get<{ id: string }>('SELECT id FROM tasks ORDER BY id ASC LIMIT 1')!.id;
    assert.ok(typeof taskId === 'string');
    // 未提供 clear：保持不变
    applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't3',
        sourceId: SRC,
        action: 'update',
        taskId,
        expectedRevision: getTask(core.db, taskId as string)!.revision,
        patch: { pending: { needsObservation: true } },
        evidenceRefs: [{ eventId, fieldKey: 'pending' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    let row = getTask(core.db, taskId as string)!;
    assert.equal(JSON.parse(row.pending_json).nextStep, '灰度');
    // 显式 clear：清空可选段
    applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't4',
        sourceId: SRC,
        action: 'update',
        taskId,
        expectedRevision: getTask(core.db, taskId as string)!.revision,
        patch: { pending: { clear: ['blocking', 'unconfirmedAction'] } },
        evidenceRefs: [{ eventId, fieldKey: 'pending', segment: 'blocking' }, { eventId, fieldKey: 'pending', segment: 'unconfirmedAction' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    row = getTask(core.db, taskId as string)!;
    const pending = JSON.parse(row.pending_json) as Record<string, unknown>;
    assert.equal(pending.nextStep, '灰度', '未列出的段必须保持');
    assert.equal(pending.blocking, undefined);
    assert.equal(pending.unconfirmedAction, undefined);
    // 非法清空目标必须被拒绝
    assert.throws(() =>
      parseTaskWriteRequest({
        operationId: 't5',
        sourceId: SRC,
        action: 'update',
        taskId,
        expectedRevision: 1,
        patch: { progress: { clear: ['confirmed'] } },
        evidenceRefs: [{ eventId, fieldKey: 'progress' }],
        userAuthorized: true,
      }),
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});
