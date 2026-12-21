import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, sha256Hex, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyTaskWrite, applyTaskCandidates, getTask } from '../../src/core/task';
import { parseTaskWriteRequest } from '../../src/contracts/task';
import { eraseEvent } from '../../src/core/erase';
import { revokeDerivedForEvent } from '../../src/core/revoke';
import { LIMITS } from '../../src/contracts/events';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 's5-a11';
const CONV = 'c1';

function seed(core: Core, items: { key: string; text: string; attachments?: { nativeId: string; mime?: string }[] }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, items.map((e) => envelope(SRC, CONV, { eventKey: e.key, text: e.text, attachments: e.attachments })))),
  );
  return r.committed.map((c) => c.eventId as number);
}

/* --------------------------------- A11 --------------------------------- */

test('A11-01 撤销任务来源必须推进 tasks.revision，旧 expectedRevision 不得再通过 CAS', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '任务标题来源' },
      { key: 'k2', text: '任务目标来源' },
    ]);
    const created = applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't1', sourceId: SRC, action: 'create',
        patch: { title: '交付 S5', goal: '完成全部修复' },
        evidenceRefs: [{ eventId: e1!, quote: '任务标题来源', fieldKey: 'title' }, { eventId: e2!, quote: '任务目标来源', fieldKey: 'goal' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const taskId = (created.receipt.task as { taskId: string }).taskId;
    assert.equal(getTask(core.db, taskId)?.revision, 1);
    const before = core.store.memoryRevision();

    revokeDerivedForEvent(core.db, core.store, e1!);

    const after = getTask(core.db, taskId);
    assert.equal(after?.revision, 2, '任务实质变化必须推进自身 revision');
    assert.equal(after?.title, '[待确认]');
    assert.equal(after?.goal, '完成全部修复', '只撤销有依据关系的字段组，不得牵连其他字段');
    assert.ok(core.store.memoryRevision() > before);

    assert.throws(
      () =>
        applyTaskWrite(
          core.db,
          core.store,
          parseTaskWriteRequest({
            operationId: 't2', sourceId: SRC, action: 'update', taskId, expectedRevision: 1,
            patch: { title: '被旧修订覆盖' }, evidenceRefs: [], userAuthorized: true,
          }),
          { owner: true },
        ),
      (e: unknown) => e instanceof UmcmError && e.code === 'TASK_CONFLICT',
    );
    const ok = applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't3', sourceId: SRC, action: 'update', taskId, expectedRevision: 2,
        patch: { title: '重新确认的标题' }, evidenceRefs: [], userAuthorized: true,
      }),
      { owner: true },
    );
    assert.equal((ok.receipt.task as { revision: number }).revision, 3);
  } finally {
    removeRoot(root);
  }
});

/* --------------------------------- A12 --------------------------------- */

test('A12-01 自动候选：未覆盖的改动字段不得伪称有依据', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '先把标题定下来' }]);
    const allowed = new Set([e1!]);
    const out = applyTaskCandidates(
      core.db,
      core.store,
      [
        {
          action: 'create',
          patch: { title: '标题', goal: '目标' },
          sources: [{ eventId: e1!, quote: '先把标题定下来', fieldKey: 'title' }],
        },
      ],
      { allowedEventIds: allowed },
    );
    assert.equal(out[0]?.result, 'rejected');
    assert.match(out[0]?.reason ?? '', /missing_field_evidence:goal/);
  } finally {
    removeRoot(root);
  }
});

test('A12-02 撤销 progress 来源不得同时清空 pending；标量字段来源按替换而非合并', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: '目标依据一' },
      { key: 'k2', text: '进展：已完成审计' },
      { key: 'k3', text: '下一步：等待复验' },
    ]);
    const made = applyTaskCandidates(
      core.db,
      core.store,
      [
        {
          action: 'create',
          patch: { title: '任务', goal: '目标依据一', progress: { confirmed: ['完成审计'] }, pending: { nextStep: '等待复验', needsObservation: false } },
          sources: [
            { eventId: e1!, quote: '目标依据一', fieldKey: 'title' },
            { eventId: e1!, quote: '目标依据一', fieldKey: 'goal' },
            { eventId: e2!, quote: '进展：已完成审计', fieldKey: 'progress' },
            { eventId: e3!, quote: '下一步：等待复验', fieldKey: 'pending' },
          ],
        },
      ],
      { allowedEventIds: new Set([e1!, e2!, e3!]) },
    );
    assert.equal(made[0]?.result, 'created');
    const taskId = made[0]!.taskId!;

    revokeDerivedForEvent(core.db, core.store, e2!);
    const after = getTask(core.db, taskId)!;
    const progress = JSON.parse(after.progress_json) as { confirmed: string[]; needsReview?: boolean };
    const pending = JSON.parse(after.pending_json) as { nextStep?: string };
    assert.deepEqual(progress.confirmed, [], 'progress 组已无来源，内容应撤下');
    assert.equal(progress.needsReview, true);
    assert.equal(pending.nextStep, '等待复验', 'pending 与 progress 无关，不得一起清空');

    // 自动路径：标量字段（goal）内容整体替换时，旧来源必须被替换而不是继续挂在新内容上
    const [e4] = seed(core, [{ key: 'k4', text: '目标改为上线' }]);
    const out = applyTaskCandidates(
      core.db,
      core.store,
      [{ action: 'update', targetId: taskId, expectedRevision: after.revision, patch: { goal: '上线' }, sources: [{ eventId: e4!, quote: '目标改为上线', fieldKey: 'goal' }] }],
      { allowedEventIds: new Set([e4!]) },
    );
    assert.equal(out[0]?.result, 'updated');
    const goalSources = core.db.all<{ event_id: number }>("SELECT event_id FROM task_sources WHERE task_id=? AND field_key='goal'", taskId);
    assert.deepEqual(goalSources.map((r) => r.event_id), [e4!], '标量字段来源必须替换，不得与旧来源合并');
  } finally {
    removeRoot(root);
  }
});

test('U04 任务字段段：撤销 confirmed 来源不得清空 remaining 或 pending.nextStep', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2, e3, e4] = seed(core, [
      { key: 'k1', text: '任务目标' },
      { key: 'k2', text: '已完成审计' },
      { key: 'k3', text: '仍需回归' },
      { key: 'k4', text: '等待复验' },
    ]);
    const created = applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 'seg-create', sourceId: SRC, action: 'create',
        patch: { title: '任务', goal: '任务目标' },
        evidenceRefs: [{ eventId: e1!, quote: '任务目标', fieldKey: 'title' }, { eventId: e1!, quote: '任务目标', fieldKey: 'goal' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const taskId = (created.receipt.task as { taskId: string }).taskId;
    applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 'seg-update', sourceId: SRC, action: 'update', taskId, expectedRevision: 1,
        patch: { progress: { confirmed: ['完成审计'], remaining: ['仍需回归'] }, pending: { nextStep: '等待复验', needsObservation: false } },
        evidenceRefs: [
          { eventId: e2!, quote: '已完成审计', fieldKey: 'progress', segment: 'confirmed' },
          { eventId: e3!, quote: '仍需回归', fieldKey: 'progress', segment: 'remaining' },
          { eventId: e4!, quote: '等待复验', fieldKey: 'pending', segment: 'nextStep' },
        ],
        userAuthorized: true,
      }),
      { owner: true },
    );
    revokeDerivedForEvent(core.db, core.store, e2!);
    const after = getTask(core.db, taskId)!;
    const progress = JSON.parse(after.progress_json) as { confirmed: string[]; remaining: string[]; needsReview?: boolean };
    const pending = JSON.parse(after.pending_json) as { nextStep?: string };
    assert.deepEqual(progress.confirmed, []);
    assert.deepEqual(progress.remaining, ['仍需回归']);
    assert.equal(progress.needsReview, true);
    assert.equal(pending.nextStep, '等待复验');
    const segments = core.db.all<{ field_key: string; segment: string }>(
      'SELECT field_key,segment FROM task_sources WHERE task_id=? ORDER BY field_key,segment',
      taskId,
    );
    assert.deepEqual(segments.map((r) => ({ field_key: r.field_key, segment: r.segment })), [
      { field_key: 'goal', segment: 'whole' },
      { field_key: 'pending', segment: 'nextStep' },
      { field_key: 'progress', segment: 'remaining' },
      { field_key: 'title', segment: 'whole' },
    ]);
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* --------------------------------- A13 --------------------------------- */

test('A13-01 事件已声明的哈希不得被上传头覆盖', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '带声明附件', attachments: [{ nativeId: 'a.bin' }] }]);
    const bytes = Buffer.from('CONTENT', 'utf8');
    core.db.run("UPDATE event_attachments SET declared_sha256=? WHERE event_id=? AND native_id='a.bin'", sha256Hex(bytes), e1!);
    await assert.rejects(
      () => core.blobs.put(e1!, 'a.bin', Readable.from([bytes]), { declaredSha256: 'b'.repeat(64) }),
      (err: unknown) => err instanceof UmcmError && err.code === 'INVALID_HASH',
    );
    // 与事件声明一致的上传头仍然是允许的
    const ok = await core.blobs.put(e1!, 'a.bin', Readable.from([bytes]), { declaredSha256: sha256Hex(bytes) });
    assert.equal(ok.hash, sha256Hex(bytes));
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A13-02 读取损坏附件必须拒绝并标记 corrupt，不得把损坏文件当作完整原始附件返回', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '附件', attachments: [{ nativeId: 'a.bin' }] }]);
    const bytes = Buffer.from('ORIGINAL-BYTES', 'utf8');
    const r = await core.blobs.put(e1!, 'a.bin', Readable.from([bytes]));
    const path = join(root, 'archive', 'blobs', 'sha256', r.hash.slice(0, 2), r.hash);
    writeFileSync(path, 'REPLACED-CONTENT-LONGER');
    assert.throws(
      () => core.blobs.read(e1!, 'a.bin'),
      (err: unknown) => err instanceof UmcmError && err.code === 'ARCHIVE_CORRUPT',
    );
    assert.equal(core.blobs.attachment(e1!, 'a.bin')!.status, 'corrupt');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A13-03 内容寻址配额：相同内容重复上传不得重复计入配额', async () => {
  const root = tempRoot();
  const core = openCore(root);
  const original = LIMITS.maxTotalAttachmentBytes;
  try {
    (LIMITS as { maxTotalAttachmentBytes: number }).maxTotalAttachmentBytes = 6;
    const [e1] = seed(core, [{ key: 'k1', text: 'x', attachments: [{ nativeId: 'a.bin' }] }]);
    const bytes = Buffer.from('abcd', 'utf8');
    await core.blobs.put(e1!, 'a.bin', Readable.from([bytes]));
    assert.equal(core.blobs.totalBlobBytes(), 4);
    // 同一内容重传：不得因为再次叠加 size 而触发配额拒绝
    await core.blobs.put(e1!, 'a.bin', Readable.from([bytes]));
    assert.equal(core.blobs.totalBlobBytes(), 4);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM blobs')!.n, 1);
    // 不同内容仍受配额约束
    core.db.run("INSERT INTO event_attachments(event_id,native_id,status) VALUES(?, 'b.bin','missing')", e1!);
    await assert.rejects(
      () => core.blobs.put(e1!, 'b.bin', Readable.from([Buffer.from('wxyz', 'utf8')])),
      (err: unknown) => err instanceof UmcmError && err.code === 'ATTACHMENT_QUOTA',
    );
  } finally {
    (LIMITS as { maxTotalAttachmentBytes: number }).maxTotalAttachmentBytes = original;
    core.close();
    removeRoot(root);
  }
});

/* --------------------------------- A14 --------------------------------- */

function runReferencing(core: Core, eventIds: number[], state: 'running' | 'retry' = 'running'): string {
  const runId = `run-${Math.random().toString(16).slice(2)}`;
  core.db.run(
    'INSERT INTO extraction_runs(id,source_id,conversation_id,state,event_ids_json,trigger_kind,scope_revision,started_ms) VALUES(?,?,?,?,?,?,?,?)',
    runId, SRC, CONV, state, JSON.stringify(eventIds), 'manual', 1, Date.now(),
  );
  for (const id of eventIds) {
    core.db.run("UPDATE events SET extract_status='running', extract_run_id=? WHERE id=?", runId, id);
  }
  return runId;
}

test('A14-01 提取记录释放必须按精确事件身份判定，禁止子串包含匹配', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core, Array.from({ length: 11 }, (_, i) => ({ key: `k${i + 1}`, text: `事件 ${i + 1}` })));
    assert.equal(ids.length, 11);
    const one = ids[0]!;
    const eleven = ids[10]!;
    // 运行记录只包含事件 11，删除事件 1 不得把它误判为成员（旧实现用 LIKE '%1%'）
    const runRefsEleven = runReferencing(core, [eleven]);
    const res = eraseEvent(core.db, core.store, one);
    assert.equal(res.eventId, one);
    const elevenRow = core.db.get<{ extract_status: string; extract_run_id: string | null }>('SELECT extract_status, extract_run_id FROM events WHERE id=?', eleven);
    assert.equal(elevenRow?.extract_status, 'running', '无关事件不得被误释放');
    assert.equal(elevenRow?.extract_run_id, runRefsEleven);
    const run = core.db.get<{ state: string }>('SELECT state FROM extraction_runs WHERE id=?', runRefsEleven);
    assert.equal(run?.state, 'running', '无关运行记录状态不得被改动');

    // 精确命中：删除事件 11 时该运行必须结束持有，其他成员回到 pending
    const other = ids[9]!;
    const runMixed = runReferencing(core, [eleven, other]);
    eraseEvent(core.db, core.store, eleven);
    const otherRow = core.db.get<{ extract_status: string; extract_run_id: string | null }>('SELECT extract_status, extract_run_id FROM events WHERE id=?', other);
    assert.equal(otherRow?.extract_status, 'pending');
    assert.equal(otherRow?.extract_run_id, null);
    const runAfter = core.db.get<{ state: string }>('SELECT state FROM extraction_runs WHERE id=?', runMixed);
    assert.equal(runAfter?.state, 'retry');
  } finally {
    removeRoot(root);
  }
});

test('A14-02 共享附件：仍有其他事件引用时不得回收，最后引用移除后回收记录', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '共享附件一', attachments: [{ nativeId: 'shared.bin' }] },
      { key: 'k2', text: '共享附件二', attachments: [{ nativeId: 'shared.bin' }] },
    ]);
    const bytes = Buffer.from('SHARED-CONTENT', 'utf8');
    const h = sha256Hex(bytes);
    await core.blobs.put(e1!, 'shared.bin', Readable.from([bytes]));
    core.db.run("UPDATE event_attachments SET blob_hash=?, status='present', byte_len=? WHERE event_id=? AND native_id='shared.bin'", h, bytes.length, e2!);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM blobs WHERE sha256=?', h)!.n, 1);

    const first = eraseEvent(core.db, core.store, e1!);
    assert.deepEqual(first.prunedBlobs, [], '仍被其他事件引用时不得回收');
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM blobs WHERE sha256=?', h)!.n, 1);

    const second = eraseEvent(core.db, core.store, e2!);
    assert.deepEqual(second.prunedBlobs, [h], '最后一个引用移除后回收 blob 记录');
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM blobs WHERE sha256=?', h)!.n, 0);
    assert.ok(core.blobs.scan().orphanFiles.includes(h), 'CAS 文件由 doctor/清理流程回收（可恢复）');
  } finally {
    core.close();
    removeRoot(root);
  }
});
