import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyProjectWrite, applyTaskWrite, applyTaskCandidates, getTask, listTasks, taskView } from '../../src/core/task';
import { parseProjectWriteRequest, parseTaskWriteRequest } from '../../src/contracts/task';
import { searchHistory, parseSearchInput } from '../../src/core/search';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 's2-task';
const CONV = 'c1';

function seed(core: Core, events: { key: string; text: string; actor?: 'human' | 'assistant'; occurredAtMs?: number; supersedesEventKey?: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, events.map((e) => envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: e.actor ?? 'human', occurredAtMs: e.occurredAtMs, supersedesEventKey: e.supersedesEventKey })))),
  );
  return r.committed.map((c) => c.eventId as number);
}

test('T01 项目与任务创建：权限、字段级证据与 revision', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我们要做 UMCM 记忆系统' }]);
    const project = applyProjectWrite(
      core.db,
      core.store,
      parseProjectWriteRequest({ operationId: 'p1', sourceId: SRC, action: 'create', name: 'UMCM' }),
      { owner: true },
    );
    const projectId = project.receipt.projectId as string;
    assert.equal(project.receipt.status, 'active');

    const created = applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't1',
        sourceId: SRC,
        action: 'create',
        projectId,
        patch: { title: '实现记忆系统', goal: '完成 S2' },
        evidenceRefs: [{ eventId: e1, quote: '我们要做 UMCM 记忆系统', fieldKey: 'goal' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const task = created.receipt.task as { taskId: string; authority: string; revision: number; fieldSources: { fieldKey: string; eventId: number }[] };
    assert.equal(task.authority, 'user_confirmed');
    assert.equal(task.revision, 1);
    assert.equal(task.fieldSources.length, 1);
    assert.equal(task.fieldSources[0]?.fieldKey, 'goal');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('T02 revision 并发：过期 expectedRevision 返回 TASK_CONFLICT', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '开始做任务' }]);
    const created = applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't1',
        sourceId: SRC,
        action: 'create',
        patch: { title: 'T', goal: 'G' },
        evidenceRefs: [{ eventId: e1, quote: '开始做任务', fieldKey: 'goal' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const taskId = (created.receipt.task as { taskId: string }).taskId;
    applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({ operationId: 't2', sourceId: SRC, action: 'update', taskId, expectedRevision: 1, patch: { state: 'paused' }, userAuthorized: true }),
      { owner: true },
    );
    assert.throws(
      () =>
        applyTaskWrite(
          core.db,
          core.store,
          parseTaskWriteRequest({ operationId: 't3', sourceId: SRC, action: 'update', taskId, expectedRevision: 1, patch: { state: 'done' }, userAuthorized: true }),
          { owner: true },
        ),
      (err: unknown) => err instanceof UmcmError && err.code === 'TASK_CONFLICT',
    );
    assert.equal(getTask(core.db, taskId)?.revision, 2);
    assert.equal(getTask(core.db, taskId)?.state, 'paused');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('T03 用户确认保护：未授权更新只能追加 uncertain，不得重开 done', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '目标：上线' },
      { key: 'k2', text: '看起来测试还没跑完' },
    ]);
    const created = applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't1',
        sourceId: SRC,
        action: 'create',
        patch: { title: '上线', goal: '完成上线' },
        evidenceRefs: [{ eventId: e1, quote: '目标：上线', fieldKey: 'goal' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const taskId = (created.receipt.task as { taskId: string }).taskId;

    // 未授权：改标题被拒绝
    assert.throws(
      () =>
        applyTaskWrite(
          core.db,
          core.store,
          parseTaskWriteRequest({ operationId: 't2', sourceId: SRC, action: 'update', taskId, expectedRevision: 1, patch: { title: '改标题' } }),
          { owner: false },
        ),
      (err: unknown) => err instanceof UmcmError && err.code === 'TASK_CONFLICT',
    );
    // 未授权：追加 uncertain 允许
    applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't3',
        sourceId: SRC,
        action: 'update',
        taskId,
        expectedRevision: 1,
        patch: { progress: { uncertain: ['测试可能未跑完'] } },
        evidenceRefs: [{ eventId: e2, quote: '看起来测试还没跑完', fieldKey: 'progress' }],
        // A04：非所有者写入携带事件证据时必须声明当前恢复代次
        restoreEpoch: core.store.restoreEpoch(),
      }),
      { owner: false },
    );
    const view = taskView(core.db, getTask(core.db, taskId)!);
    assert.deepEqual(view.progress.uncertain, ['测试可能未跑完']);
    assert.equal(view.title, '上线');

    // D3 候选同样只能追加 uncertain
    const outcome = applyTaskCandidates(
      core.db,
      core.store,
      [
        {
          action: 'update',
          targetId: taskId,
          expectedRevision: 2,
          patch: { state: 'done' },
          sources: [{ eventId: e2, quote: '看起来测试还没跑完', fieldKey: 'state' }],
        },
      ],
      { allowedEventIds: new Set([e1!, e2!]) },
    );
    assert.equal(outcome[0]?.result, 'rejected');
    assert.match(outcome[0]?.reason ?? '', /confirmed_task_only_uncertain/);

    // 授权用户可完成；之后未授权不得重开
    applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({ operationId: 't4', sourceId: SRC, action: 'update', taskId, expectedRevision: 2, patch: { state: 'done' }, userAuthorized: true }),
      { owner: true },
    );
    assert.throws(
      () =>
        applyTaskWrite(
          core.db,
          core.store,
          parseTaskWriteRequest({ operationId: 't5', sourceId: SRC, action: 'update', taskId, expectedRevision: 3, patch: { state: 'active' } }),
          { owner: false },
        ),
      (err: unknown) => err instanceof UmcmError && err.code === 'TASK_CONFLICT',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('T04/E09 来源撤销：supersede 与删除事件撤销派生记忆与任务字段', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '上线时间定在 6 月 1 日' }]);
    const created = applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't1',
        sourceId: SRC,
        action: 'create',
        patch: { title: '上线', goal: '6 月 1 日上线' },
        evidenceRefs: [{ eventId: e1, quote: '上线时间定在 6 月 1 日', fieldKey: 'goal' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const taskId = (created.receipt.task as { taskId: string }).taskId;
    const revBefore = core.store.memoryRevision();

    // supersede 旧事件：派生撤销
    const [e2] = seed(core, [{ key: 'k2', text: '上线时间改到 7 月 1 日', supersedesEventKey: 'k1' }]);
    assert.ok(e2 > e1!);
    const view = taskView(core.db, getTask(core.db, taskId)!);
    assert.equal(view.goal, '[待确认]');
    assert.ok(core.store.memoryRevision() > revBefore);
    const old = core.db.get<{ is_current: number }>('SELECT is_current FROM events WHERE id=?', e1);
    assert.equal(old?.is_current, 0);
    const listed = listTasks(core.db, { limit: 10 });
    assert.equal(listed.items.length, 1);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('E09 撤销后的旧事件不再进入普通历史检索', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我的密码是 hunter2abc' }]);
    core.db.run("UPDATE events SET extract_error='forget_control:x', auto_eligible=0 WHERE id=?", e1);
    const normal = searchHistory(core.db, core.store, parseSearchInput({ query: 'hunter2abc' }));
    assert.equal(normal.items.length, 0);
    const audit = searchHistory(core.db, core.store, parseSearchInput({ query: 'hunter2abc', audit: true }));
    assert.ok(audit.items.length + (audit.auditScan?.items.length ?? 0) >= 1);
  } finally {
    core.close();
    removeRoot(root);
  }
});
