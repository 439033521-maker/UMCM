import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseProjectWriteRequest, parseTaskWriteRequest } from '../../src/contracts/task';
import { applyProjectWrite, applyTaskWrite, getTask } from '../../src/core/task';
import { UmcmError } from '../../src/contracts/errors';

/**
 * HF21-03 Core：bindingCondition 严格 parser、原事务同集复核、
 * 缺 proof fail closed（upgrade_required）、owner/普通进度保留、
 * proof 入 hash 且旧无 proof hash/已提交 replay 兼容。
 * 真 SQLite（openCore），零模型。Adapter 侧竞态/旧版组合见
 * adapter/dsh-go/test/hf21-03-task-project-binding.test.mjs。
 */
const SRC = 'hf21-03-src';
const CONV = 'conv-1';
let opSeq = 0;
const op = () => `hf21-03-${++opSeq}`;

function setup(): { root: string; core: Core } {
  const root = tempRoot('umcm-hf21-03-');
  const core = openCore(root);
  core.store.registerSource({
    sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {},
  });
  ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [
    envelope(SRC, CONV, { eventKey: 'k1', text: '会话开始', occurredAtMs: 1000 }),
  ])));
  return { root, core };
}
const mutations = (core: Core) =>
  core.db.get<{ n: number }>('SELECT COUNT(*) n FROM mutations')?.n ?? 0;

function ownerProject(core: Core, name: string, aliases: string[] = []): string {
  const r = applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
    operationId: op(), sourceId: SRC, action: 'create', name, aliases,
  }), { owner: true });
  return r.receipt.projectId as string;
}
function ownerTask(core: Core, title: string, goal = '目标甲'): string {
  const r = applyTaskWrite(core.db, core.store, parseTaskWriteRequest({
    operationId: op(), sourceId: SRC, action: 'create',
    patch: { title, goal, state: 'active' }, evidenceRefs: [], userAuthorized: true,
  }), { owner: true });
  return (r.receipt.task as { taskId: string }).taskId;
}
function projectProof(core: Core, slot: string, targetId: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1, mode: 'project_name_or_alias', slot, targetId,
    scopeHint: null, callerSourceId: SRC, expectedStatus: 'active',
    conversation: { sourceId: SRC, conversationId: CONV },
    restoreEpoch: core.store.restoreEpoch(), ...extra,
  };
}
function taskProof(core: Core, slot: string, targetId: string, extra: Record<string, unknown> = {}) {
  return {
    version: 1, mode: 'title', slot, targetId,
    scopeHint: null, callerSourceId: SRC, expectedRevision: 1,
    expectedStatus: 'active',
    conversation: { sourceId: SRC, conversationId: CONV },
    restoreEpoch: core.store.restoreEpoch(), ...extra,
  };
}
function bindReq(projectId: string, extra: Record<string, unknown> = {}) {
  return parseProjectWriteRequest({
    operationId: op(), sourceId: SRC, action: 'bind', projectId,
    conversation: { sourceId: SRC, conversationId: CONV },
    userAuthorized: true, ...extra,
  });
}
function boundProject(core: Core): string | null {
  return core.db.get<{ project_id: string | null }>(
    'SELECT project_id FROM conversations WHERE source_id=? AND native_id=?', SRC, CONV,
  )?.project_id ?? null;
}
function assertCode(fn: () => unknown, code: string, detail?: string): void {
  assert.throws(fn, (err: unknown) => err instanceof UmcmError
    && err.code === code && (detail === undefined || err.detail === detail));
}

test('HF21-03 parser：未知版本/字段/mode 错配/exact_id 槽不一致/动作错配一律拒绝', () => {
  const { root, core } = setup();
  try {
    const p = ownerProject(core, '项目甲');
    const bad: Record<string, unknown>[] = [
      { ...projectProof(core, '项目甲', p), version: 2 },
      { ...projectProof(core, '项目甲', p), version: '1' },
      { ...projectProof(core, '项目甲', p), extra: true },
      { ...projectProof(core, '项目甲', p), mode: 'title' },
      { ...projectProof(core, '项目甲', p), mode: 'exact_id' },
      { ...projectProof(core, '项目甲', p), slot: '  ' },
      { ...projectProof(core, '项目甲', p), slot: 'x'.repeat(513) },
      { ...projectProof(core, '项目甲', p), scopeHint: 'everywhere' },
      { ...projectProof(core, '项目甲', p), expectedStatus: 'done' },
      { ...projectProof(core, '项目甲', p), expectedRevision: 1 },
    ];
    const noConv = projectProof(core, '项目甲', p) as Record<string, unknown>;
    delete noConv.conversation;
    bad.push(noConv);
    for (const bc of bad) {
      assertCode(() => bindReq(p, { bindingCondition: bc }), 'INVALID_INPUT');
    }
    // create/archive/update 不接受 bindingCondition
    assertCode(() => parseProjectWriteRequest({
      operationId: op(), sourceId: SRC, action: 'create', name: '新项目',
      bindingCondition: projectProof(core, '项目甲', p),
    }), 'INVALID_INPUT');
    const t = ownerTask(core, '发布清单');
    assertCode(() => parseTaskWriteRequest({
      operationId: op(), sourceId: SRC, action: 'create',
      patch: { title: '新任务', goal: '目标' }, evidenceRefs: [], userAuthorized: true,
      bindingCondition: taskProof(core, '发布清单', t),
    }), 'INVALID_INPUT');
    const noRev = taskProof(core, '发布清单', t) as Record<string, unknown>;
    delete noRev.expectedRevision;
    assertCode(() => parseTaskWriteRequest({
      operationId: op(), sourceId: SRC, action: 'update', taskId: t,
      expectedRevision: 1, patch: { state: 'done' }, evidenceRefs: [],
      userAuthorized: true, bindingCondition: noRev,
    }), 'INVALID_INPUT');
    assert.equal(mutations(core), 2, 'parser 拒绝零写');
  } finally { core.close(); removeRoot(root); }
});

test('HF21-03 项目同集复核：name/alias 歧义、候选消失、archived 候选、伪造 proof 零写', () => {
  const { root, core } = setup();
  try {
    const p1 = ownerProject(core, '项目甲');
    // 合法唯一名称绑定成功
    const ok = applyProjectWrite(core.db, core.store,
      bindReq(p1, { bindingCondition: projectProof(core, '项目甲', p1) }), { owner: false });
    assert.equal(ok.replayed, false);
    assert.equal(boundProject(core), p1);
    // owner 注入 alias 同名后，同 proof 新请求事务内拒绝、绑定不变
    ownerProject(core, '项目乙', ['项目甲']);
    let n = mutations(core);
    assertCode(() => applyProjectWrite(core.db, core.store,
      bindReq(p1, { bindingCondition: projectProof(core, '项目甲', p1) }), { owner: false }),
    'OPERATION_CONFLICT', 'target_binding_conflict');
    assert.equal(mutations(core), n);
    assert.equal(boundProject(core), p1);
    // exact_id 独立快路径：alias 与 ID 字符串相同不构成歧义
    const exact = applyProjectWrite(core.db, core.store, bindReq(p1, {
      bindingCondition: projectProof(core, p1, p1, { mode: 'exact_id' }),
    }), { owner: false });
    assert.equal(exact.replayed, false);
    // 伪造：targetId/caller/conversation/epoch 错配
    const p2 = ownerProject(core, '项目丙');
    n = mutations(core);
    for (const bc of [
      projectProof(core, '项目丙', p1),
      projectProof(core, '项目丙', p2, { callerSourceId: 'other-src' }),
      projectProof(core, '项目丙', p2, { conversation: { sourceId: SRC, conversationId: 'conv-2' } }),
      projectProof(core, '项目丙', p2, { restoreEpoch: 'stale-epoch' }),
      projectProof(core, '不存在的项目', p2),
    ]) {
      assert.throws(() => applyProjectWrite(core.db, core.store,
        bindReq(p2, { bindingCondition: bc }), { owner: false }),
      (err: unknown) => err instanceof UmcmError);
    }
    assert.equal(mutations(core), n, '伪造 proof 零写');
    assert.equal(boundProject(core), p1);
    // archived 候选计入全集（原合同）：归档项目 alias 撞名即歧义
    const pArch = ownerProject(core, '项目丁', ['项目丙']);
    applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
      operationId: op(), sourceId: SRC, action: 'archive', projectId: pArch,
    }), { owner: true });
    n = mutations(core);
    assertCode(() => applyProjectWrite(core.db, core.store,
      bindReq(p2, { bindingCondition: projectProof(core, '项目丙', p2) }), { owner: false }),
    'OPERATION_CONFLICT', 'target_binding_conflict');
    assert.equal(mutations(core), n);
    // 规范化同口径：所有格前缀、大小写与空白折叠（与 Adapter
    // exactSlotEquals 一致）；标点不删除，不同标点不合并。
    const pNorm = ownerProject(core, 'Alpha Project');
    applyProjectWrite(core.db, core.store, bindReq(pNorm, {
      bindingCondition: projectProof(core, '我的alpha  project', pNorm),
    }), { owner: false });
    assert.equal(boundProject(core), pNorm);
    assertCode(() => applyProjectWrite(core.db, core.store, bindReq(pNorm, {
      bindingCondition: projectProof(core, 'Alpha-Project', pNorm),
    }), { owner: false }), 'OPERATION_CONFLICT', 'target_binding_conflict');
    // 缺 proof 旧 Adapter fail closed；owner 无 proof 保留
    assertCode(() => applyProjectWrite(core.db, core.store, bindReq(p2), { owner: false }),
      'CAPABILITY_UNSUPPORTED', 'upgrade_required');
    const ownerBind = applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
      operationId: op(), sourceId: SRC, action: 'bind', projectId: p2,
      conversation: { sourceId: SRC, conversationId: CONV },
    }), { owner: true });
    assert.equal(ownerBind.replayed, false);
    assert.equal(boundProject(core), p2);
  } finally { core.close(); removeRoot(root); }
});

test('HF21-03 项目 name↔alias 同 ID 去重与无关变化放行；aliases 损坏 unavailable', () => {
  const { root, core } = setup();
  try {
    // name 与 alias 同时命中、重复 alias：同 ID 只计一个候选
    const p1 = ownerProject(core, '项目甲', ['项目甲', '项目甲', '甲别名']);
    applyProjectWrite(core.db, core.store,
      bindReq(p1, { bindingCondition: projectProof(core, '项目甲', p1) }), { owner: false });
    assert.equal(boundProject(core), p1);
    // slot 经 alias 命中；无关项目新增/改名不误拒
    ownerProject(core, '无关项目');
    applyProjectWrite(core.db, core.store,
      bindReq(p1, { bindingCondition: projectProof(core, '甲别名', p1) }), { owner: false });
    assert.equal(boundProject(core), p1);
    // aliases_json 损坏：proof 复核 unavailable 零写，owner 保留
    const p2 = ownerProject(core, '项目乙');
    core.db.run("UPDATE projects SET aliases_json='not-json' WHERE id=?", p2);
    const n = mutations(core);
    assertCode(() => applyProjectWrite(core.db, core.store,
      bindReq(p1, { bindingCondition: projectProof(core, '项目甲', p1) }), { owner: false }),
    'OPERATION_CONFLICT', 'target_binding_unavailable');
    assert.equal(mutations(core), n);
  } finally { core.close(); removeRoot(root); }
});

test('HF21-03 任务同集复核与受保护判定：控制变化/升权须 proof，普通进度自治保留', () => {
  const { root, core } = setup();
  try {
    const t1 = ownerTask(core, '发布清单');
    const upd = (extra: Record<string, unknown>, owner = false) => applyTaskWrite(
      core.db, core.store, parseTaskWriteRequest({
        operationId: op(), sourceId: SRC, action: 'update', taskId: t1,
        expectedRevision: 1, evidenceRefs: [], ...extra,
      }), { owner });
    // 合法唯一标题 + proof 成功
    const ok = upd({
      patch: { state: 'paused' }, userAuthorized: true,
      bindingCondition: taskProof(core, '发布清单', t1),
    });
    assert.equal(ok.replayed, false);
    assert.equal(getTask(core.db, t1)?.state, 'paused');
    assert.equal(getTask(core.db, t1)?.revision, 2);
    // 同标题插入后 proof 事务拒绝（expectedRevision 前态对齐新 revision）
    ownerTask(core, '发布清单', '另一目标');
    let n = mutations(core);
    assertCode(() => applyTaskWrite(core.db, core.store, parseTaskWriteRequest({
      operationId: op(), sourceId: SRC, action: 'update', taskId: t1,
      expectedRevision: 2, patch: { state: 'done' }, evidenceRefs: [],
      userAuthorized: true,
      bindingCondition: taskProof(core, '发布清单', t1,
        { expectedRevision: 2, expectedStatus: 'paused' }),
    }), { owner: false }), 'OPERATION_CONFLICT', 'target_binding_conflict');
    assert.equal(mutations(core), n);
    assert.equal(getTask(core.db, t1)?.state, 'paused');
    // 缺 proof：authorized 升权与未授权实际控制变化均 fail closed
    const t2 = ownerTask(core, '唯一任务');
    n = mutations(core);
    assertCode(() => applyTaskWrite(core.db, core.store, parseTaskWriteRequest({
      operationId: op(), sourceId: SRC, action: 'update', taskId: t2,
      expectedRevision: 1, patch: { progress: { confirmed: ['已做'] } },
      evidenceRefs: [], userAuthorized: true,
    }), { owner: false }), 'CAPABILITY_UNSUPPORTED', 'upgrade_required');
    assert.equal(mutations(core), n);
    // inferred 任务：未授权 state 实际变化缺 proof 拒绝（不改称普通进度）
    const inferred = applyTaskWrite(core.db, core.store, parseTaskWriteRequest({
      operationId: op(), sourceId: SRC, action: 'create',
      patch: { title: '推断任务', goal: '目标' }, evidenceRefs: [], userAuthorized: false,
    }), { owner: false });
    const t3 = (inferred.receipt.task as { taskId: string }).taskId;
    assertCode(() => applyTaskWrite(core.db, core.store, parseTaskWriteRequest({
      operationId: op(), sourceId: SRC, action: 'update', taskId: t3,
      expectedRevision: 1, patch: { state: 'done' }, evidenceRefs: [],
      userAuthorized: false,
    }), { owner: false }), 'CAPABILITY_UNSUPPORTED', 'upgrade_required');
    assert.equal(getTask(core.db, t3)?.state, 'active');
    // 普通 progress/pending 自治：未授权 confirmed 进度 + 未变化 state 字段放行
    const prog = applyTaskWrite(core.db, core.store, parseTaskWriteRequest({
      operationId: op(), sourceId: SRC, action: 'update', taskId: t3,
      expectedRevision: 1,
      patch: { state: 'active', progress: { confirmed: ['进展一'] }, pending: { nextStep: '下一步' } },
      evidenceRefs: [], userAuthorized: false,
    }), { owner: false });
    assert.equal(prog.replayed, false);
    assert.equal(getTask(core.db, t3)?.revision, 2);
    // owner 无 proof 控制更新保留
    const ownerUpd = applyTaskWrite(core.db, core.store, parseTaskWriteRequest({
      operationId: op(), sourceId: SRC, action: 'update', taskId: t3,
      expectedRevision: 2, patch: { state: 'done' }, evidenceRefs: [],
      userAuthorized: true,
    }), { owner: true });
    assert.equal(ownerUpd.replayed, false);
    assert.equal(getTask(core.db, t3)?.state, 'done');
    // done 同标题候选计入全集：新任务同名 proof 拒绝
    const t4 = ownerTask(core, '推断任务', '新目标');
    assertCode(() => applyTaskWrite(core.db, core.store, parseTaskWriteRequest({
      operationId: op(), sourceId: SRC, action: 'update', taskId: t4,
      expectedRevision: 1, patch: { state: 'paused' }, evidenceRefs: [],
      userAuthorized: true,
      bindingCondition: taskProof(core, '推断任务', t4),
    }), { owner: false }), 'OPERATION_CONFLICT', 'target_binding_conflict');
  } finally { core.close(); removeRoot(root); }
});

test('HF21-03 幂等：已提交 replay 不因名称变化失败，proof 改动冲突，旧无 proof hash 兼容', () => {
  const { root, core } = setup();
  try {
    const p1 = ownerProject(core, '项目甲');
    const body = {
      operationId: 'hf21-03-replay-bind', sourceId: SRC, action: 'bind', projectId: p1,
      conversation: { sourceId: SRC, conversationId: CONV },
      userAuthorized: true,
      bindingCondition: projectProof(core, '项目甲', p1),
    };
    const first = applyProjectWrite(core.db, core.store,
      parseProjectWriteRequest(body), { owner: false });
    assert.equal(first.replayed, false);
    // 丢响应后名称变歧义：同 operationId+同请求保留 stored receipt
    ownerProject(core, '项目乙', ['项目甲']);
    const n = mutations(core);
    const replay = applyProjectWrite(core.db, core.store,
      parseProjectWriteRequest(body), { owner: false });
    assert.equal(replay.replayed, true);
    assert.equal(mutations(core), n);
    // 同 operationId 改 proof（slot 变化）按原冲突
    assertCode(() => applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
      ...body, bindingCondition: projectProof(core, '甲别名', p1),
    }), { owner: false }), 'OPERATION_CONFLICT');
    // 旧无 proof 已提交（owner）同 body 由 adapter 重放：hash 兼容保留回执
    const p2 = ownerProject(core, '项目丙');
    const legacyBody = {
      operationId: 'hf21-03-legacy-bind', sourceId: SRC, action: 'bind', projectId: p2,
      conversation: { sourceId: SRC, conversationId: CONV }, userAuthorized: true,
    };
    applyProjectWrite(core.db, core.store,
      parseProjectWriteRequest(legacyBody), { owner: true });
    const legacyReplay = applyProjectWrite(core.db, core.store,
      parseProjectWriteRequest(legacyBody), { owner: false });
    assert.equal(legacyReplay.replayed, true);
    // 旧 operationId 追加 proof = 内容改变，冲突不静默重放
    assertCode(() => applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
      ...legacyBody, bindingCondition: projectProof(core, '项目丙', p2),
    }), { owner: false }), 'OPERATION_CONFLICT');
  } finally { core.close(); removeRoot(root); }
});

test('HF21-03 候选枚举超限 unavailable（截断不当唯一）', () => {
  const { root, core } = setup();
  try {
    const p1 = ownerProject(core, '项目甲');
    core.db.transaction(() => {
      for (let i = 0; i < 10_001; i += 1) {
        core.db.run(
          "INSERT INTO projects(id,name,aliases_json,status,updated_ms) VALUES(?,?, '[]','active',0)",
          `bulk-${i}`, `批量项目${i}`,
        );
      }
    });
    const n = mutations(core);
    assertCode(() => applyProjectWrite(core.db, core.store,
      bindReq(p1, { bindingCondition: projectProof(core, '项目甲', p1) }), { owner: false }),
    'OPERATION_CONFLICT', 'target_binding_unavailable');
    assert.equal(mutations(core), n);
    assert.equal(boundProject(core), null);
  } finally { core.close(); removeRoot(root); }
});
