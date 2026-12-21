import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { commitCandidates } from '../../src/core/memory';

/**
 * Rework3 Hotfix1 HF01：发现宽、裁决精确。
 * 共享领域只证明值得成为候选，不证明同槽/冲突；已确定的
 * independent_attribute 不被弱领域信号推翻；同槽待确认须有具体
 * 属性槽同一的正面依据（变化信号 / claim 槽位 / 非独立评估）。
 * 合成 fixture，非模型评分；embedding 关闭。
 */
const SRC = 'hf01-src';
const CONV = 'c1';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};

function seed(core: Core, events: { key: string; text: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, events.map((e, i) =>
    envelope(SRC, CONV, { eventKey: e.key, text: e.text, occurredAtMs: 1000 * (i + 1) })))));
  return r.committed.map((c) => c.eventId as number);
}
function manage(core: Core, batchId: string, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function createOp(subjectKey: string, text: string, eventId: number, quote: string,
  extra: Record<string, unknown> = {}) {
  return {
    opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*', subjectKey, text,
    reason: 'hf01 test', evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  };
}
function rows(core: Core, status: string) {
  return core.db.all<{ id: string; subject_key: string; revision: number; text: string }>(
    'SELECT id,subject_key,revision,text FROM memories WHERE status=? ORDER BY created_ms,id', status);
}
/** 旧事实 experience/old-opaque/无 claim 落库，返回 id。 */
function seedOld(core: Core, e1: number, text: string, subjectKey = 'old-opaque', kind = 'experience') {
  const r = manage(core, 'seed', [{ ...createOp(subjectKey, text, e1, text), kind }]);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
  return r.results[0].memoryId as string;
}
function runPair(oldText: string, newText: string, subjectKey: string,
  extra: Record<string, unknown> = {}, oldSubjectKey = 'old-opaque', oldKind = 'experience') {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [{ key: 'e1', text: oldText }, { key: 'e2', text: newText }]);
    const oldId = seedOld(core, e1, oldText, oldSubjectKey, oldKind);
    const second = manage(core, 'b2', [createOp(subjectKey, newText, e2, newText, extra)]);
    return { core, root, oldId, result: second.results[0] };
  } catch (err) {
    core.close(); removeRoot(root); throw err;
  }
}
function finish(ctx: { core: Core; root: string }) { ctx.core.close(); removeRoot(ctx.root); }

/* ---- 施工单三反例：同领域同主体同为偏好、属性不同 -> applied ---- */
const INDEPENDENT: [string, string, string][] = [
  ['用户倾向于独自完成工作。', '用户偏好在清晨处理重要工作。', '工作时间/偏好'],
  ['用户倾向于线上参加项目会议。', '用户偏好下午召开项目会议。', '会议时间/偏好'],
  ['用户喜欢在开发项目中使用SQLite数据库。', '用户偏好用Python编写开发项目。', '编程语言/偏好'],
];
for (const [oldText, newText, key] of INDEPENDENT) {
  test(`HF01 独立属性不待确认：${newText}`, () => {
    const ctx = runPair(oldText, newText, key);
    try {
      assert.equal(ctx.result.outcome, 'applied', JSON.stringify(ctx.result));
      assert.equal(rows(ctx.core, 'active').length, 2);
      assert.equal(rows(ctx.core, 'review').length, 0);
      const old = rows(ctx.core, 'active').find((r) => r.id === ctx.oldId);
      assert.equal(old?.revision, 1, '原事实 revision 未被改变');
      assert.equal(old?.text, oldText);
    } finally { finish(ctx); }
  });
}

test('HF01 同限定正例保留：深度工作独自->合作 claim 同限定落 review', () => {
  const ctx = runPair(
    '用户在深度工作时倾向于单独完成任务。',
    '用户现在在深度工作时偏好与伙伴合作完成任务。',
    '工作方式/协作偏好',
    { claim: { aspectKey: 'work-style', objectKey: 'collaboration', stance: 'affirm', qualifierKey: 'deep-work' } },
  );
  try {
    assert.equal(ctx.result.outcome, 'review', JSON.stringify(ctx.result));
    assert.equal(rows(ctx.core, 'active').length, 1);
  } finally { finish(ctx); }
});

test('HF01 T07-10 原始场景不回归：无 claim 低词面变化待确认不并列', () => {
  const ctx = runPair(
    '林小岚倾向于独自完成工作。',
    '用户最近三个项目都主动找伙伴合作，觉得协作效果更好，以后也更希望多采用合作方式。',
    '工作方式/协作偏好',
  );
  try {
    assert.equal(ctx.result.outcome, 'review', JSON.stringify(ctx.result));
    assert.equal(ctx.result.relatedMemoryId, ctx.oldId);
    assert.equal(rows(ctx.core, 'active').length, 1);
  } finally { finish(ctx); }
});

/* ---- 同领域多事实独立样例 ---- */
const MORE_INDEPENDENT: { label: string; old: string; oldKey: string; text: string; key: string }[] = [
  { label: '设备型号与存储容量', old: '用户手机型号是甲型。', oldKey: '手机/型号', text: '用户手机存储容量是256GB。', key: '手机/存储容量' },
  { label: '阅读形式与阅读时间', old: '用户偏好纸质阅读。', oldKey: '阅读形式/偏好', text: '用户偏好晚上阅读。', key: '阅读时间/偏好' },
  { label: '项目协作与技术工具', old: '用户倾向于独自完成项目。', oldKey: 'old-opaque', text: '用户偏好使用协作工具管理项目。', key: '项目/协作工具' },
  { label: '两个主体', old: '王强倾向于独自完成工作。', oldKey: 'old-opaque', text: '林小岚最近更希望与伙伴合作完成工作。', key: '工作方式/协作偏好' },
  { label: '临时例外', old: '用户倾向于独自完成工作。', oldKey: 'old-opaque', text: '用户这周临时与伙伴合作完成工作。', key: '工作方式/临时安排' },
  { label: '共存多值偏好', old: '用户喜欢喝咖啡。', oldKey: 'old-opaque', text: '用户也喜欢喝茶。', key: '饮食/偏好' },
];
for (const c of MORE_INDEPENDENT) {
  test(`HF01 独立并存 ${c.label}`, () => {
    const ctx = runPair(c.old, c.text, c.key, {}, c.oldKey);
    try {
      assert.equal(ctx.result.outcome, 'applied', JSON.stringify(ctx.result));
      assert.equal(rows(ctx.core, 'review').length, 0);
    } finally { finish(ctx); }
  });
}

/* ---- 真正同槽：变化信号/claim/双侧声明 ---- */
test('HF01 同槽变化（变化信号）待确认不并列', () => {
  const ctx = runPair('用户倾向于清晨处理重要工作。',
    '用户最近更希望在夜里处理重要工作，以后想多在夜里工作。', '工作时间/偏好');
  try {
    assert.equal(ctx.result.outcome, 'review', JSON.stringify(ctx.result));
    assert.equal(rows(ctx.core, 'active').length, 1);
  } finally { finish(ctx); }
});

test('HF01 单侧 claim 槽位对齐旧领域：待确认（claim 是线索）', () => {
  const ctx = runPair('林小岚倾向于独自完成工作。',
    '用户偏好与伙伴合作完成工作。', 'collab_pref',
    { claim: { aspectKey: 'work_style_preference', objectKey: 'collaborative', qualifierKey: null, stance: 'affirm', temporal: 'current' } });
  try {
    assert.equal(ctx.result.outcome, 'review', JSON.stringify(ctx.result));
    assert.equal(rows(ctx.core, 'active').length, 1);
  } finally { finish(ctx); }
});

test('HF01 限定未知不推断不同：claim 限定无 coexist 意向、旧无限定 -> 待确认', () => {
  const ctx = runPair('林小岚倾向于独自完成工作。',
    '用户最近更希望与伙伴合作完成工作。', '工作方式/跨职能限定',
    { claim: { aspectKey: 'work_style_preference', objectKey: 'collaborative', qualifierKey: 'cross_functional_projects', stance: 'affirm', temporal: 'current' } });
  try {
    assert.equal(ctx.result.outcome, 'review', JSON.stringify(ctx.result));
  } finally { finish(ctx); }
});

test('HF2-01 改写 HF01 旧断言：claim 限定+coexist 意向本身不证明限定不同 -> 待确认', () => {
  // HF2-01 理由：旧断言把限定非空/coexist 意向当作异限定证明，旧事实
  // 限定未知时可能同槽并列确认；异限定须正文/双侧声明确证（见 rb3hf2-01）。
  const ctx = runPair('林小岚倾向于独自完成工作。',
    '用户最近更希望与伙伴合作完成工作。', '工作方式/跨职能限定',
    { claim: { aspectKey: 'work_style_preference', objectKey: 'collaborative', qualifierKey: 'cross_functional_projects', stance: 'affirm', temporal: 'current', relation: 'coexist' } });
  try {
    assert.equal(ctx.result.outcome, 'review', JSON.stringify(ctx.result));
    assert.equal(rows(ctx.core, 'active').length, 1);
    assert.equal(rows(ctx.core, 'review').length, 1);
  } finally { finish(ctx); }
});

test('HF01 后台候选路径同口径：独立属性 applied 不待确认', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'e1', text: '用户倾向于独自完成工作。' },
      { key: 'e2', text: '用户偏好在清晨处理重要工作。' },
    ]);
    seedOld(core, e1, '用户倾向于独自完成工作。');
    const out = commitCandidates(core.db, core.store, [{
      action: 'create', kind: 'preference', scope: 'global', scopeId: '*',
      subjectKey: '工作时间/偏好', text: '用户偏好在清晨处理重要工作。', keywords: [],
      evidence: 'explicit', reason: 'extracted',
      sources: [{ eventId: e2, quote: '用户偏好在清晨处理重要工作。', role: 'direct' }],
    } as never], { allowedEventIds: new Set([e1, e2]) });
    assert.notEqual(out[0].result, 'review', JSON.stringify(out[0]));
    assert.equal(rows(core, 'active').length, 2);
    assert.equal(rows(core, 'review').length, 0);
  } finally { core.close(); removeRoot(root); }
});
