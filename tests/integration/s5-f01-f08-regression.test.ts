import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate, commitCandidates, runOperation } from '../../src/core/memory';
import { memorySearch } from '../../src/core/retrieve';
import { parseMemoryUpdateRequest, parseMemorySearchRequest, type MemoryCandidate } from '../../src/contracts/memory';
import { applyTaskWrite, getTask } from '../../src/core/task';
import { parseTaskWriteRequest } from '../../src/contracts/task';
import { searchHistory, readHistory, parseSearchInput, parseReadInput } from '../../src/core/search';
import { PlanCache, planWithCache, validatePlan } from '../../src/core/context';
import { UmcmError } from '../../src/contracts/errors';
import { listControlScopeExpansions, resolveControlScopeAmbiguity } from '../../src/core/controls';
import { quarantineSuppressedMemories } from '../../src/core/controls';

const SRC = 's5-f';
const CONV = 'c1';

function seed(core: Core, items: { key: string; text: string; actor?: 'human' | 'assistant' | 'tool' | 'host_synthetic' }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, items.map((e) => ({ ...envelope(SRC, CONV, { eventKey: e.key, text: e.text }), ...(e.actor !== undefined ? { actor: e.actor } : {}) })))),
  );
  return r.committed.map((c) => c.eventId as number);
}

function cand(over: Partial<MemoryCandidate> & { subjectKey: string; text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return { action: 'create', kind: 'fact', scope: 'global', scopeId: '*', keywords: [], evidence: 'explicit', reason: 'test', ...over };
}

/* ------------------------------ F01 / D01、E05 ------------------------------ */

test('F01-D01 受遗忘控制的事件不得通过显式任务写入成为有效证据', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我的生日是 3 月 4 日' },
      { key: 'k2', text: '任务目标来源' },
    ]);
    const created = applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op1', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'birthday', kind: 'fact', text: '用户生日是 3 月 4 日', evidenceRefs: [{ eventId: e1!, quote: '我的生日是 3 月 4 日', role: 'direct' }], userAuthorized: true }),
      { owner: true },
    );
    applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op2', sourceId: SRC, action: 'forget', scope: 'global', scopeId: '*', targetId: created.memoryId, expectedRevision: 1, userAuthorized: true }),
      { owner: true },
    );
    assert.throws(
      () =>
        applyTaskWrite(
          core.db, core.store,
          parseTaskWriteRequest({ operationId: 't1', sourceId: SRC, action: 'create', patch: { title: 'T', goal: 'G' }, evidenceRefs: [{ eventId: e1!, quote: '我的生日是 3 月 4 日', fieldKey: 'goal' }], userAuthorized: true }),
          { owner: true },
        ),
      (err: unknown) => err instanceof UmcmError && /source_controlled|source_revoked/.test(String((err as Error).message)),
      '受控证据不得被显式任务写入接受',
    );
    void e2;
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('F01-E05 host_synthetic 事件在任何角色下都不得成为证据', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '宿主合成上下文', actor: 'host_synthetic' }]);
    core.db.run("UPDATE events SET actor='host_synthetic', phase='visible' WHERE id=?", e1!);
    const out = commitCandidates(
      core.db, core.store,
      [cand({ subjectKey: 'synthetic', text: '合成事实', sources: [{ eventId: e1!, quote: '宿主合成上下文', role: 'support' }] })],
      { allowedEventIds: new Set([e1!]) },
    );
    assert.equal(out[0]?.result, 'rejected');
    assert.match(out[0]?.reason ?? '', /source_host_synthetic/);
    assert.throws(
      () =>
        applyMemoryUpdate(
          core.db, core.store,
          parseMemoryUpdateRequest({ operationId: 'op1', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'synthetic2', kind: 'fact', text: '合成事实', evidenceRefs: [{ eventId: e1!, quote: '宿主合成上下文', role: 'direct' }], userAuthorized: true }),
          { owner: true },
        ),
      (err: unknown) => err instanceof UmcmError,
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ F02 / D02 ------------------------------ */

test('F02-D02 未修改分段的来源关系必须保留，已修改分段按本轮证据替换', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '已确认进度来源' },
      { key: 'k2', text: '剩余工作来源' },
    ]);
    const created = applyTaskWrite(
      core.db, core.store,
      parseTaskWriteRequest({
        operationId: 't1', sourceId: SRC, action: 'create',
        patch: { title: 'T', goal: 'G', progress: { confirmed: ['已完成 A'], remaining: ['待做 B'] } },
        evidenceRefs: [
          { eventId: e1!, quote: '已确认进度来源', fieldKey: 'progress', segment: 'confirmed' },
          { eventId: e2!, quote: '剩余工作来源', fieldKey: 'progress', segment: 'remaining' },
        ],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const taskId = (created.receipt.task as { taskId: string }).taskId;
    const revision = getTask(core.db, taskId)?.revision ?? 0;

    applyTaskWrite(
      core.db, core.store,
      parseTaskWriteRequest({
        operationId: 't2', sourceId: SRC, action: 'update', taskId, expectedRevision: revision,
        patch: { progress: { remaining: ['待做 C'] } },
        evidenceRefs: [{ eventId: e2!, quote: '剩余工作来源', fieldKey: 'progress', segment: 'remaining' }],
        userAuthorized: true,
      }),
      { owner: true },
    );

    const confirmed = core.db.all<{ event_id: number }>(
      "SELECT event_id FROM task_sources WHERE task_id=? AND field_key='progress' AND segment='confirmed'",
      taskId,
    );
    const remaining = core.db.all<{ event_id: number }>(
      "SELECT event_id FROM task_sources WHERE task_id=? AND field_key='progress' AND segment='remaining'",
      taskId,
    );
    assert.deepEqual(confirmed.map((r) => r.event_id), [e1!], '未修改的 confirmed 分段必须保留原来源');
    assert.deepEqual(remaining.map((r) => r.event_id), [e2!], '已修改的 remaining 分段按本轮证据替换');
    const view = getTask(core.db, taskId);
    assert.deepEqual(JSON.parse(view?.progress_json ?? '{}').confirmed, ['已完成 A'], '未修改分段正文不得变化');
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ F03 / D03、D05 ------------------------------ */

test('F03-D03 持久回执不得包含任务正文；D05 历史嵌套回执重放不得误报 deleted', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '任务标题来源' }]);
    applyTaskWrite(
      core.db, core.store,
      parseTaskWriteRequest({
        operationId: 't1', sourceId: SRC, action: 'create',
        patch: { title: '机密标题', goal: '机密目标' },
        evidenceRefs: [{ eventId: e1!, quote: '任务标题来源', fieldKey: 'title' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const stored = core.db.get<{ receipt_json: string }>("SELECT receipt_json FROM mutations WHERE operation_id='t1'");
    assert.ok(stored);
    assert.equal(stored?.receipt_json.includes('机密标题'), false, '回执不得保存任务正文');
    assert.equal(stored?.receipt_json.includes('机密目标'), false, '回执不得保存任务目标');
    assert.match(stored?.receipt_json ?? '', /"objectKind":"task"/);

    // 001 原始嵌套回执：重放必须定位到仍然存在的对象，而不是误报 deleted
    const taskRow = core.db.get<{ id: string }>('SELECT id FROM tasks LIMIT 1');
    core.db.run(
      "UPDATE mutations SET receipt_json=? WHERE operation_id='t1'",
      JSON.stringify({ action: 'create', task: { id: taskRow?.id, title: '机密标题', goal: '机密目标' } }),
    );
    const replay = applyTaskWrite(
      core.db, core.store,
      parseTaskWriteRequest({
        operationId: 't1', sourceId: SRC, action: 'create',
        patch: { title: '机密标题', goal: '机密目标' },
        evidenceRefs: [{ eventId: e1!, quote: '任务标题来源', fieldKey: 'title' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    assert.equal(replay.replayed, true);
    assert.notEqual((replay.receipt as { state?: string }).state, 'deleted', '仍存在的对象不得被误报为 deleted');
    assert.ok((replay.receipt as { task?: unknown }).task, '重放必须按当前状态重新投影');
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ F04 / D04 ------------------------------ */

test('F04-D04 003 迁移后来源关系与证据组重新具备引用完整性与取值约束', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '来源' }]);
    const task = applyTaskWrite(
      core.db, core.store,
      parseTaskWriteRequest({ operationId: 't1', sourceId: SRC, action: 'create', patch: { title: 'T', goal: 'G' }, evidenceRefs: [{ eventId: e1!, quote: '来源', fieldKey: 'title' }], userAuthorized: true }),
      { owner: true },
    );
    const taskId = (task.receipt.task as { taskId: string }).taskId;
    assert.throws(
      () => core.db.run('INSERT INTO task_sources(task_id,event_id,field_key,segment) VALUES(?,?,?,?)', taskId, 999999, 'title', 'whole'),
      /FOREIGN KEY|constraint/i,
      '不存在的 event_id 必须被外键拒绝',
    );
    assert.throws(
      () => core.db.run('INSERT INTO task_sources(task_id,event_id,field_key,segment) VALUES(?,?,?,?)', taskId, e1!, 'progress', '非法分段'),
      /CHECK|constraint/i,
      '非法 segment 必须被 CHECK 拒绝',
    );
    assert.throws(
      () => core.db.run('INSERT INTO memory_evidence_members(memory_id,revision,group_key,event_id,role) VALUES(?,?,?,?,?)', 'nope', 1, 'g', e1!, 'direct'),
      /FOREIGN KEY|constraint/i,
      '证据成员必须引用真实证据组',
    );
    const check = core.db.all<{ fk: number }>('PRAGMA foreign_key_check');
    assert.equal(check.length, 0, '迁移后不得残留外键违规');
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ F05 / E01、E06 ------------------------------ */

test('F05-E01 恢复旧备份不得复活 release 之前的记录；E06 release 后手工重建必须允许', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    const created = applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op1', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'city', kind: 'fact', text: '用户住在杭州', evidenceRefs: [{ eventId: e1!, quote: '我住在杭州', role: 'direct' }], userAuthorized: true }),
      { owner: true },
    );
    const forgotten = applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op2', sourceId: SRC, action: 'forget', scope: 'global', scopeId: '*', targetId: created.memoryId, expectedRevision: 1, userAuthorized: true }),
      { owner: true },
    );
    const controlId = forgotten.controlId as string;
    applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op3', sourceId: SRC, action: 'release', scope: 'global', scopeId: '*', controlId, userAuthorized: true }),
      { owner: true },
    );

    // 模拟「恢复旧备份」：旧记录行连同旧代次一起回到数据库
    core.db.run(
      `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
         pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id,control_generation)
       VALUES(?,?,?,?,?,?,?,'active','explicit',1,0,1,'user_confirmed',1,NULL,NULL,?,?,?,0)`,
      'restored-row', 'global', '*', 'fact', 'city', '用户住在杭州', '[]', Date.now(), Date.now(), e1!,
    );
    const revived = memorySearch(core.db, parseMemorySearchRequest({ query: '杭州' }), { management: true, store: core.store });
    assert.equal(revived.items.some((i) => i.memoryId === 'restored-row'), false, '恢复的旧记录不得复活');
    // 恢复流程的隔离步骤：置为 superseded（不删除），同时释放 active 唯一键
    const quarantined = quarantineSuppressedMemories(core.db, core.store, Date.now());
    assert.deepEqual(quarantined, ['restored-row']);
    const row = core.db.get<{ status: string }>("SELECT status FROM memories WHERE id='restored-row'");
    assert.equal(row?.status, 'superseded', '隔离不得删除历史资料');

    // release 之后所有者新建的独立手工记忆必须被允许（无需 evidenceRefs）
    const rebuilt = applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op4', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'city', kind: 'fact', text: '用户现在住在上海', userAuthorized: true }),
      { owner: true },
    );
    assert.ok(rebuilt.memoryId, 'release 后的新手工记忆必须成功');
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ F06 / E03 ------------------------------ */

test('F06-E03 history.read 必须支持 includeTools，且默认仍拒绝工具正文', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '工具输出正文' }]);
    core.db.run("UPDATE events SET actor='tool', kind='tool_result' WHERE id=?", e1!);
    const ref = { sourceId: SRC, conversationId: CONV, eventKey: 'k1', eventId: e1! };
    assert.throws(
      () => readHistory(core.db, core.store, parseReadInput({ eventRef: ref, mode: 'text' })),
      (err: unknown) => err instanceof UmcmError && err.code === 'NOT_FOUND',
      '默认不得回读工具事件',
    );
    const withTools = readHistory(core.db, core.store, parseReadInput({ eventRef: ref, mode: 'text', includeTools: true }));
    assert.equal(withTools.text, '工具输出正文');
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ F07 / E04、E08 ------------------------------ */

test('F07-E04 等价但非规范的会话身份不得形成第二个有效身份', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '会话内事实' }]);
    const canonical = JSON.stringify([SRC, CONV]);
    const nonCanonical = `[ "${SRC}" , "${CONV}" ]`;
    applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op1', sourceId: SRC, action: 'create', scope: 'conversation', scopeId: nonCanonical, subjectKey: 'topic', kind: 'fact', text: '会话事实', evidenceRefs: [{ eventId: e1!, quote: '会话内事实', role: 'direct' }], userAuthorized: true }),
      { owner: true },
    );
    const rows = core.db.all<{ scope_id: string }>("SELECT scope_id FROM memories WHERE scope='conversation'");
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.scope_id, canonical, '必须收敛为唯一规范编码');
    assert.throws(
      () =>
        applyMemoryUpdate(
          core.db, core.store,
          parseMemoryUpdateRequest({ operationId: 'op2', sourceId: SRC, action: 'create', scope: 'conversation', scopeId: nonCanonical, subjectKey: 'topic', kind: 'fact', text: '另一个事实', userAuthorized: true }),
          { owner: true },
        ),
      (err: unknown) => err instanceof UmcmError,
      '同一会话身份不得并存第二条 active 记录',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('F07-E08 歧义旧控制必须通过作用域扩展保守保护，不得被新写入绕过', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    const created = applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op1', sourceId: SRC, action: 'create', scope: 'conversation', scopeId: JSON.stringify([SRC, CONV]), subjectKey: 'city', kind: 'fact', text: '用户住在杭州', evidenceRefs: [{ eventId: e1!, quote: '我住在杭州', role: 'direct' }], userAuthorized: true }),
      { owner: true },
    );
    const forgotten = applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op2', sourceId: SRC, action: 'forget', scope: 'conversation', scopeId: JSON.stringify([SRC, CONV]), targetId: created.memoryId, expectedRevision: 1, userAuthorized: true }),
      { owner: true },
    );
    // 把控制退回「歧义旧键」并登记扩展，模拟 002 残留歧义控制
    core.db.run("UPDATE memory_controls SET scope_id='legacy:key' WHERE id=?", forgotten.controlId as string);
    core.db.run(
      'INSERT INTO control_scope_expansions(control_id,scope,scope_id,reason,created_ms) VALUES(?,?,?,?,?)',
      forgotten.controlId as string, 'conversation', '*', 'unresolved_legacy_scope', Date.now(),
    );
    assert.throws(
      () =>
        applyMemoryUpdate(
          core.db, core.store,
          parseMemoryUpdateRequest({ operationId: 'op3', sourceId: SRC, action: 'create', scope: 'conversation', scopeId: JSON.stringify([SRC, CONV]), subjectKey: 'city', kind: 'fact', text: '用户住在上海', userAuthorized: true }),
          { owner: true },
        ),
      (err: unknown) => err instanceof UmcmError,
      '未解决的旧控制不得被新写入绕过',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ F08 / E07 ------------------------------ */

test('F08-E07 计划缓存必须受记忆时间有效性边界约束', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '计划缓存来源' }]);
    const base = Date.now();
    const validTo = base + 60_000;
    applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op1', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'plan', kind: 'fact', text: '用户下周开始晨跑', validToMs: validTo, userAuthorized: true }),
      { owner: true, nowMs: base },
    );
    const cache = new PlanCache(100, 600_000, () => base);
    const req = {
      sourceId: SRC, conversationId: CONV, requestKey: 'rk1', mode: 'tool' as const,
      userText: '晨跑计划', turnKey: 'turn1', budget: 2000,
    };
    const plan = planWithCache(core.db, core.store, cache, req as never, base);
    const validated = validatePlan(cache, { sourceId: SRC, conversationId: CONV, requestKey: 'rk1', mode: 'tool', planId: plan.planId, memoryRevision: plan.memoryRevision } as never, plan.memoryRevision);
    assert.ok(validated.expiresAtMs <= validTo, '计划有效期不得越过所含记忆的 valid_to');
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ 统一回执契约 ------------------------------ */

test('F03 幂等账本落盘前统一收敛为最小回执', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
    const result = runOperation(core.db, SRC, 'op-x', 'memory.create', 'hash-x', () => ({ action: 'create', memoryId: 'm1', revision: 1, state: 'active', text: '不应落盘的正文' }), Date.now());
    const stored = core.db.get<{ receipt_json: string }>("SELECT receipt_json FROM mutations WHERE operation_id='op-x'");
    assert.equal(stored?.receipt_json.includes('不应落盘的正文'), false);
    assert.equal(result.replayed, false);
  } finally {
    core.close();
    removeRoot(root);
  }
});

void searchHistory;

test('F07-E08 所有者确认歧义作用域后：仅解除被确认的作用域，其余作用域恢复可用', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    const scopeC1 = JSON.stringify([SRC, CONV]);
    const created = applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op1', sourceId: SRC, action: 'create', scope: 'conversation', scopeId: scopeC1, subjectKey: 'city', kind: 'fact', text: '用户住在杭州', evidenceRefs: [{ eventId: e1!, quote: '我住在杭州', role: 'direct' }], userAuthorized: true }),
      { owner: true },
    );
    const forgotten = applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op2', sourceId: SRC, action: 'forget', scope: 'conversation', scopeId: scopeC1, targetId: created.memoryId, expectedRevision: 1, userAuthorized: true }),
      { owner: true },
    );
    const controlId = forgotten.controlId as string;
    core.db.run("UPDATE memory_controls SET scope_id='legacy:key' WHERE id=?", controlId);
    core.db.run(
      'INSERT INTO control_scope_expansions(control_id,scope,scope_id,reason,created_ms) VALUES(?,?,?,?,?)',
      controlId, 'conversation', '*', 'unresolved_legacy_scope', Date.now(),
    );
    assert.equal(listControlScopeExpansions(core.db, controlId).length, 1);

    const resolved = resolveControlScopeAmbiguity(core.db, core.store, { controlId, scope: 'conversation', scopeId: scopeC1 }, Date.now());
    assert.equal(resolved.removedExpansions, 1);
    assert.equal(listControlScopeExpansions(core.db, controlId).length, 0, '确认后扩展必须清除');
    const issue = core.db.get<{ issue_kind: string }>("SELECT issue_kind FROM migration_issues WHERE object_id=? AND issue_kind='control_scope_resolved'", controlId);
    assert.equal(issue?.issue_kind, 'control_scope_resolved', '确认必须留痕');

    // 被确认的作用域仍受该控制约束
    assert.throws(
      () =>
        applyMemoryUpdate(
          core.db, core.store,
          parseMemoryUpdateRequest({ operationId: 'op3', sourceId: SRC, action: 'create', scope: 'conversation', scopeId: scopeC1, subjectKey: 'city', kind: 'fact', text: '用户住在上海', userAuthorized: true }),
          { owner: true },
        ),
      (err: unknown) => err instanceof UmcmError,
      '确认的作用域本身不得因此被绕过',
    );

    // 其他会话作用域不再受该控制约束
    ingestBatch(
      core.db,
      core.store,
      parseBatch(batch(SRC, 'c2', [envelope(SRC, 'c2', { eventKey: 'k9', text: '另一个会话的事件' })])),
    );
    const other = applyMemoryUpdate(
      core.db, core.store,
      parseMemoryUpdateRequest({ operationId: 'op4', sourceId: SRC, action: 'create', scope: 'conversation', scopeId: JSON.stringify([SRC, 'c2']), subjectKey: 'city', kind: 'fact', text: '用户在另一个会话里的记录', userAuthorized: true }),
      { owner: true },
    );
    assert.ok(other.memoryId, '未被确认的作用域必须恢复可用');
  } finally {
    core.close();
    removeRoot(root);
  }
});
