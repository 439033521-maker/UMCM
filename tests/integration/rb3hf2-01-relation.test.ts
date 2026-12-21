import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, commitCandidates } from '../../src/core/memory';
import { decideAgainstCandidates, discoverFactCandidates } from '../../src/core/fact-relation';

/**
 * HF2-01 统一事实关系裁决：强关系证据（同槽冲突/同义换值/槽位信号/
 * 双侧声明）不被弱线索（键维度后缀、编号、标识符、叠加标记、单侧
 * coexist 意向、限定对比构造）提前覆盖；独立并存须有可信属性/主体/
 * 限定/多实体证据。合成 fixture，embedding 关闭、无 claim 为主，
 * global、真实 fixture 人类事件引用、旧 experience 新 preference、
 * 正式 collaborative create 入口。断言含 assessment->decision->回执->DB。
 */
const SRC = 'hf2-01-src';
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
    reason: 'hf2-01 test', evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  };
}
function rows(core: Core, status: string) {
  return core.db.all<{ id: string; subject_key: string; revision: number; text: string }>(
    'SELECT id,subject_key,revision,text FROM memories WHERE status=? ORDER BY created_ms,id', status);
}
type PairOpts = {
  oldKey?: string; oldKind?: string; newKind?: string;
  oldExtra?: Record<string, unknown>; newExtra?: Record<string, unknown>;
};
function runPair(oldText: string, newText: string, newKey: string, opts: PairOpts = {}) {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [{ key: 'e1', text: oldText }, { key: 'e2', text: newText }]);
    const first = manage(core, 'seed', [{
      ...createOp(opts.oldKey ?? 'old-opaque', oldText, e1, oldText, opts.oldExtra),
      kind: opts.oldKind ?? 'experience',
    }]);
    assert.equal(first.results[0].outcome, 'applied', JSON.stringify(first.results[0]));
    const oldId = first.results[0].memoryId as string;
    // 写前裁决轨迹：assessment -> decision.kind/reasons
    const candidate = {
      text: newText, kind: opts.newKind ?? 'preference', subjectKey: newKey.replace(/\//g, ''),
      scope: 'global', scopeId: '*',
      ...((opts.newExtra?.claim as never) !== undefined ? { claim: opts.newExtra?.claim as never } : {}),
    };
    const summary = decideAgainstCandidates(core.db, discoverFactCandidates(core.db, candidate as never),
      candidate as never, { nowMs: Date.now() });
    const trace = summary.decisions.map((d) => ({
      assessment: d.assessment.relation, sim: Number(d.assessment.similarity.toFixed(3)),
      kind: d.kind, code: d.code, reasons: d.reasons, related: d.relatedMemoryId === oldId,
    }));
    const second = manage(core, 'b2', [{
      ...createOp(newKey, newText, e2, newText, opts.newExtra), kind: opts.newKind ?? 'preference',
    }]);
    return { core, root, oldId, e1, e2, result: second.results[0], trace, summary };
  } catch (err) {
    core.close(); removeRoot(root); throw err;
  }
}
function finish(ctx: { core: Core; root: string }) { ctx.core.close(); removeRoot(ctx.root); }
function expectReview(ctx: ReturnType<typeof runPair>, oldText: string) {
  assert.equal(ctx.result.outcome, 'review',
    `trace=${JSON.stringify(ctx.trace)} result=${JSON.stringify(ctx.result)}`);
  assert.equal(rows(ctx.core, 'active').length, 1, '仅一个确认 current');
  assert.equal(rows(ctx.core, 'active')[0]?.text, oldText);
  assert.equal(rows(ctx.core, 'active')[0]?.revision, 1, '旧事实未被自动替换');
  assert.equal(rows(ctx.core, 'review').length, 1);
}
function expectApplied(ctx: ReturnType<typeof runPair>, oldText: string) {
  assert.equal(ctx.result.outcome, 'applied',
    `trace=${JSON.stringify(ctx.trace)} result=${JSON.stringify(ctx.result)}`);
  assert.equal(rows(ctx.core, 'active').length, 2);
  assert.equal(rows(ctx.core, 'review').length, 0);
  const old = rows(ctx.core, 'active').find((r) => r.id === ctx.oldId);
  assert.equal(old?.revision, 1, '原 ID/revision 不变');
  assert.equal(old?.text, oldText);
}

/* ---- 两新回归 + iQOO 旧缺陷（基线 Hotfix1 错误 applied 2active） ---- */
test('HF2-01 居住城市->居住地点同槽别名：review 仅一 current，不自动替换', () => {
  const ctx = runPair('用户目前居住在上海。', '用户目前居住在杭州。', '居住地点', { oldKey: '居住城市' });
  try {
    expectReview(ctx, '用户目前居住在上海。');
    assert.ok(ctx.trace.some((t) => t.assessment === 'conflict' && t.kind === 'conflict_pending'),
      JSON.stringify(ctx.trace));
  } finally { finish(ctx); }
});
test('HF2-01 生活费金额->生活费标准同槽别名：review 仅一 current', () => {
  const ctx = runPair('用户的月生活费为1800元。', '用户的月生活费为1500元。', '生活费标准', { oldKey: '生活费金额' });
  try { expectReview(ctx, '用户的月生活费为1800元。'); } finally { finish(ctx); }
});
test('HF2-01 iQOO15/手机型号->iQOO13/手机机型：语义不足 review 不并列确认', () => {
  const ctx = runPair('用户目前使用iQOO15手机。', '用户目前使用iQOO13手机。', '手机机型', { oldKey: '手机型号' });
  try {
    expectReview(ctx, '用户目前使用iQOO15手机。');
    assert.ok(!ctx.trace.some((t) => t.reasons.includes('identifier-token-differs') && t.kind === 'unknown'),
      JSON.stringify(ctx.trace));
  } finally { finish(ctx); }
});
test('HF2-01 确有两部手机证据：并存 applied', () => {
  const ctx = runPair('用户目前使用iQOO15手机。',
    '用户同时使用两部手机，另一部是iQOO13手机。', '手机机型', { oldKey: '手机型号' });
  try { expectApplied(ctx, '用户目前使用iQOO15手机。'); } finally { finish(ctx); }
});
test('HF2-01 维度别名同义变体不并存：住在上海/居住城市 -> 现在住杭州/居住地点', () => {
  const ctx = runPair('用户住在上海。', '用户现在住杭州。', '居住地点', { oldKey: '居住城市' });
  try { expectReview(ctx, '用户住在上海。'); } finally { finish(ctx); }
});

/* ---- 三旧反例保留 ---- */
const INDEPENDENT: [string, string, string][] = [
  ['用户倾向于独自完成工作。', '用户偏好在清晨处理重要工作。', '工作时间/偏好'],
  ['用户倾向于线上参加项目会议。', '用户偏好下午召开项目会议。', '会议时间/偏好'],
  ['用户喜欢在开发项目中使用SQLite数据库。', '用户偏好用Python编写开发项目。', '编程语言/偏好'],
];
for (const [oldText, newText, key] of INDEPENDENT) {
  test(`HF2-01 三旧反例保留 applied：${newText}`, () => {
    const ctx = runPair(oldText, newText, key);
    try { expectApplied(ctx, oldText); } finally { finish(ctx); }
  });
}
test('HF2-01 阅读形式/阅读时间可信不同属性并存', () => {
  const ctx = runPair('用户偏好纸质阅读。', '用户偏好晚上阅读。', '阅读时间/偏好', { oldKey: '阅读形式/偏好' });
  try { expectApplied(ctx, '用户偏好纸质阅读。'); } finally { finish(ctx); }
});

/* ---- 同事实异键去重 / 多值与单值 / 叠加标记 ---- */
test('HF2-01 同事实异键不产生并列 active（去重核对）', () => {
  const ctx = runPair('用户目前居住在上海。', '用户目前居住在上海。', '居住地点', { oldKey: '居住城市' });
  try {
    assert.notEqual(ctx.result.outcome, 'applied', JSON.stringify(ctx.result));
    assert.equal(rows(ctx.core, 'active').length, 1);
  } finally { finish(ctx); }
});
test('HF2-01 同值改写异键不并列 active', () => {
  const ctx = runPair('用户目前居住在上海。', '用户现居上海。', '居住地点', { oldKey: '居住城市' });
  try {
    assert.equal(rows(ctx.core, 'active').length, 1, JSON.stringify(ctx.result));
  } finally { finish(ctx); }
});
test('HF2-01 多值偏好叠加并存：咖啡+也喜欢茶', () => {
  const ctx = runPair('用户喜欢喝咖啡。', '用户也喜欢喝茶。', '饮食/偏好');
  try { expectApplied(ctx, '用户喜欢喝咖啡。'); } finally { finish(ctx); }
});
test('HF2-01 叠加标记不绕互斥单值：清晨工作+也偏好夜里工作 review', () => {
  const ctx = runPair('用户偏好清晨处理重要工作。', '用户也偏好在夜里处理重要工作。', '工作时段/偏好',
    { oldKey: '工作时间/偏好' });
  try { expectReview(ctx, '用户偏好清晨处理重要工作。'); } finally { finish(ctx); }
});

/* ---- 编号/标识符：实体 ID 与属性值 ---- */
test('HF2-01 型号作实体ID：不同设备电量并存', () => {
  const ctx = runPair('设备A123的电量为80%。', '设备B456的电量为60%。', '设备b456电量', { oldKey: '设备a123电量' });
  try { expectApplied(ctx, '设备A123的电量为80%。'); } finally { finish(ctx); }
});
test('HF2-01 编号键不绕同槽换值：居住城市1上海->居住城市2杭州 review', () => {
  const ctx = runPair('用户目前居住在上海。', '用户目前居住在杭州。', '居住城市2', { oldKey: '居住城市1' });
  try { expectReview(ctx, '用户目前居住在上海。'); } finally { finish(ctx); }
});
test('HF2-01 编号条目确有不同实体：第一台/第二台手机并存', () => {
  const ctx = runPair('用户的第一台手机是iQOO15。', '用户的第二台手机是iQOO13。', '手机2型号', { oldKey: '手机1型号' });
  try { expectApplied(ctx, '用户的第一台手机是iQOO15。'); } finally { finish(ctx); }
});

/* ---- 主体/限定同异未知/临时长期 ---- */
test('HF2-01 不同主体并存', () => {
  const ctx = runPair('王强倾向于独自完成工作。', '林小岚最近更希望与伙伴合作完成工作。', '工作方式/协作偏好');
  try { expectApplied(ctx, '王强倾向于独自完成工作。'); } finally { finish(ctx); }
});
test('HF2-01 深度工作同限定正例：双侧 claim 同限定异值 review', () => {
  const ctx = runPair('用户在深度工作时倾向于单独完成任务。',
    '用户现在在深度工作时偏好与伙伴合作完成任务。', '工作方式/协作偏好', {
      oldExtra: { claim: { aspectKey: 'work-style', objectKey: 'solo', stance: 'affirm', qualifierKey: 'deep-work' } },
      newExtra: { claim: { aspectKey: 'work-style', objectKey: 'collaboration', stance: 'affirm', qualifierKey: 'deep-work' } },
    });
  try { expectReview(ctx, '用户在深度工作时倾向于单独完成任务。'); } finally { finish(ctx); }
});
test('HF2-01 单侧 claim 同限定（正文同限定）coexist 意向不放行', () => {
  const ctx = runPair('用户在深度工作时倾向于独自完成工作。',
    '用户在深度工作时偏好与伙伴合作完成工作。', '工作方式/协作偏好', {
      newExtra: { claim: { aspectKey: 'work_style_preference', objectKey: 'collaborative', qualifierKey: 'deep_work', stance: 'affirm', temporal: 'current', relation: 'coexist' } },
    });
  try { expectReview(ctx, '用户在深度工作时倾向于独自完成工作。'); } finally { finish(ctx); }
});
test('HF2-01 限定未知：单侧 claim 限定+coexist 意向本身不证明不同，review', () => {
  const ctx = runPair('林小岚倾向于独自完成工作。',
    '用户最近更希望与伙伴合作完成工作。', '工作方式/跨职能限定', {
      newExtra: { claim: { aspectKey: 'work_style_preference', objectKey: 'collaborative', qualifierKey: 'cross_functional_projects', stance: 'affirm', temporal: 'current', relation: 'coexist' } },
    });
  try { expectReview(ctx, '林小岚倾向于独自完成工作。'); } finally { finish(ctx); }
});
test('HF2-01 限定明确不同：双侧 claim 异限定并存', () => {
  const ctx = runPair('林小岚深度工作时倾向独自完成。', '林小岚开会时倾向与人协作。', 'meeting_collab', {
    oldKey: 'work_solo',
    oldExtra: { claim: { entityKey: 'lin', aspectKey: 'work_style', objectKey: 'solo', qualifierKey: 'deep_work', stance: 'affirm' } },
    newExtra: { claim: { entityKey: 'lin', aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'meeting', stance: 'affirm', relation: 'coexist' } },
  });
  try { expectApplied(ctx, '林小岚深度工作时倾向独自完成。'); } finally { finish(ctx); }
});
test('HF2-01 限定对比构造同限定不放行：深度工作时合作但… review', () => {
  const ctx = runPair('用户在深度工作时倾向于独自完成工作。',
    '用户在深度工作时偏好与伙伴合作，但也希望提高效率。', '工作方式/协作偏好');
  try { expectReview(ctx, '用户在深度工作时倾向于独自完成工作。'); } finally { finish(ctx); }
});
test('HF2-01 限定对比确证异限定并存：深度独自但开会合作', () => {
  const ctx = runPair('用户倾向于独自完成工作。',
    '用户深度工作时独自完成，但开会时偏好与伙伴合作。', '工作方式/会议协作');
  try { expectApplied(ctx, '用户倾向于独自完成工作。'); } finally { finish(ctx); }
});
test('HF2-01 临时例外并存、长期同槽 review', () => {
  const tmp = runPair('用户倾向于独自完成工作。', '用户这周临时与伙伴合作完成工作。', '工作方式/临时安排');
  try { expectApplied(tmp, '用户倾向于独自完成工作。'); } finally { finish(tmp); }
  const long = runPair('用户长期居住在上海。', '用户长期居住在杭州。', '居住地点', { oldKey: '居住城市' });
  try { expectReview(long, '用户长期居住在上海。'); } finally { finish(long); }
});

/* ---- 数字变化 / 无单双 claim / 不透明与清晰 key / 跨领域泛化 ---- */
test('HF2-01 数字变化跨领域：体重数值->体重重量 review；身高与体重并存', () => {
  const ctx = runPair('用户的体重为70公斤。', '用户的体重为65公斤。', '体重重量', { oldKey: '体重数值' });
  try { expectReview(ctx, '用户的体重为70公斤。'); } finally { finish(ctx); }
  const ind = runPair('用户的身高为175厘米。', '用户的体重为70公斤。', '体重数值', { oldKey: '身高数值' });
  try { expectApplied(ind, '用户的身高为175厘米。'); } finally { finish(ind); }
});
test('HF2-01 无/单/双 claim 同逻辑：居住同槽均 review', () => {
  const claim = (objectKey: string) => ({
    entityKey: 'user', aspectKey: 'residence', objectKey, qualifierKey: null, stance: 'affirm', temporal: 'current',
  });
  const single = runPair('用户目前居住在上海。', '用户目前居住在杭州。', '居住地点',
    { oldKey: '居住城市', newExtra: { claim: claim('hangzhou') } });
  try { expectReview(single, '用户目前居住在上海。'); } finally { finish(single); }
  const dbl = runPair('用户目前居住在上海。', '用户目前居住在杭州。', '居住地点',
    { oldKey: '居住城市', oldExtra: { claim: claim('shanghai') }, newExtra: { claim: claim('hangzhou') } });
  try { expectReview(dbl, '用户目前居住在上海。'); } finally { finish(dbl); }
});
test('HF2-01 双侧 claim aspect 误拆同槽不盲判并存', () => {
  const ctx = runPair('用户目前居住在上海。', '用户目前居住在杭州。', '居住地点', {
    oldKey: '居住城市',
    oldExtra: { claim: { aspectKey: 'residence_city', objectKey: 'shanghai', qualifierKey: null, stance: 'affirm' } },
    newExtra: { claim: { aspectKey: 'residence_place', objectKey: 'hangzhou', qualifierKey: null, stance: 'affirm' } },
  });
  try { expectReview(ctx, '用户目前居住在上海。'); } finally { finish(ctx); }
});
test('HF2-01 旧不透明 key 同槽冲突 review；清晰 key 独立属性 applied', () => {
  const ctx = runPair('用户目前居住在上海。', '用户目前居住在杭州。', '居住地点');
  try { expectReview(ctx, '用户目前居住在上海。'); } finally { finish(ctx); }
  const ind = runPair('用户偏好纸质阅读。', '用户偏好晚上阅读。', '阅读时间偏好', { oldKey: '阅读形式偏好' });
  try { expectApplied(ind, '用户偏好纸质阅读。'); } finally { finish(ind); }
});
test('HF2-01 跨领域泛化：跑步时间同槽 review、跑步地点独立 applied', () => {
  const ctx = runPair('用户偏好清晨跑步。', '用户偏好夜里跑步。', '跑步时段偏好', { oldKey: '跑步时间偏好' });
  try { expectReview(ctx, '用户偏好清晨跑步。'); } finally { finish(ctx); }
  const ind = runPair('用户偏好清晨跑步。', '用户偏好在公园跑步。', '跑步地点偏好', { oldKey: '跑步时间偏好' });
  try { expectApplied(ind, '用户偏好清晨跑步。'); } finally { finish(ind); }
});
test('HF2-01 T07-10 低相似无声明旧 seed 不两确认 current', () => {
  const ctx = runPair('林小岚倾向于独自完成工作。',
    '用户最近三个项目都主动找伙伴合作，觉得协作效果更好，以后也更希望多采用合作方式。',
    '工作方式/协作偏好', { oldKey: 'seed-t07-10-m1' });
  try {
    expectReview(ctx, '林小岚倾向于独自完成工作。');
    assert.equal(ctx.result.relatedMemoryId, ctx.oldId);
  } finally { finish(ctx); }
});

/* ---- 合法接续/去重/保护/证据不足/多候选/截断/待确认去重 ---- */
test('HF2-01 合法纠正接续：双侧 claim correction 单 current rev2', () => {
  const claim = (objectKey: string, extra: Record<string, unknown> = {}) => ({
    entityKey: 'user', aspectKey: 'residence', objectKey, qualifierKey: null, stance: 'affirm', ...extra,
  });
  const ctx = runPair('用户目前居住在上海。', '用户一直居住在杭州。', '居住地点', {
    oldKey: '居住城市', oldExtra: { claim: claim('shanghai') },
    newExtra: { claim: claim('hangzhou', { relation: 'correction' }) },
  });
  try {
    assert.equal(ctx.result.outcome, 'applied', JSON.stringify(ctx.result));
    assert.equal(rows(ctx.core, 'active').length, 1);
    assert.equal(rows(ctx.core, 'active')[0]?.id, ctx.oldId);
    assert.equal(rows(ctx.core, 'active')[0]?.revision, 2);
  } finally { finish(ctx); }
});
test('HF2-01 双侧 claim 同事实去重附证据 noop 单 active', () => {
  const claim = { entityKey: 'user', aspectKey: 'residence', objectKey: 'shanghai', qualifierKey: null, stance: 'affirm' };
  const ctx = runPair('用户目前居住在上海。', '用户现居上海。', '居住地点',
    { oldKey: '居住城市', oldExtra: { claim }, newExtra: { claim } });
  try {
    assert.equal(ctx.result.outcome, 'noop', JSON.stringify(ctx.result));
    assert.equal(rows(ctx.core, 'active').length, 1);
    assert.equal(rows(ctx.core, 'review').length, 0);
  } finally { finish(ctx); }
});
test('HF2-01 保护事实：user_confirmed 不被 claim change 绕过', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'e1', text: '用户目前居住在上海。' }, { key: 'e2', text: '用户目前居住在杭州。' },
    ]);
    const explicit = applyMemoryUpdate(core.db, core.store, {
      action: 'create', sourceId: SRC, operationId: 'exp1', scope: 'global', scopeId: '*',
      kind: 'fact', subjectKey: '居住城市', text: '用户目前居住在上海。', userAuthorized: true,
      restoreEpoch: core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: e1, quote: '用户目前居住在上海。', role: 'direct' }],
    } as never, { owner: false });
    const oldId = (explicit as { memoryId?: string }).memoryId;
    const second = manage(core, 'b2', [createOp('居住地点', '用户目前居住在杭州。', e2, '用户目前居住在杭州。', {
      claim: { aspectKey: 'residence', objectKey: 'hangzhou', qualifierKey: null, stance: 'affirm', relation: 'change', relatedMemoryId: oldId, relatedRevision: 1 },
    })]);
    assert.equal(second.results[0].outcome, 'review', JSON.stringify(second.results[0]));
    assert.equal(rows(core, 'active').length, 1);
    assert.equal(rows(core, 'active')[0]?.text, '用户目前居住在上海。');
    assert.equal(rows(core, 'active')[0]?.revision, 1);
  } finally { core.close(); removeRoot(root); }
});
test('HF2-01 证据授权不足：tentative 候选不自动接续冲突事实', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'e1', text: '用户目前居住在上海。' }, { key: 'e2', text: '用户目前居住在杭州。' },
    ]);
    const first = manage(core, 'seed', [{ ...createOp('居住城市', '用户目前居住在上海。', e1, '用户目前居住在上海。'), kind: 'experience' }]);
    assert.equal(first.results[0].outcome, 'applied');
    const out = commitCandidates(core.db, core.store, [{
      action: 'create', kind: 'preference', scope: 'global', scopeId: '*',
      subjectKey: '居住地点', text: '用户目前居住在杭州。', keywords: [],
      evidence: 'tentative', reason: 'inferred',
      sources: [{ eventId: e2, quote: '用户目前居住在杭州。', role: 'direct' }],
    } as never], { allowedEventIds: new Set([e1, e2]) });
    assert.equal(out[0].result, 'review', JSON.stringify(out[0]));
    assert.equal(rows(core, 'active').length, 1);
    assert.equal(rows(core, 'active')[0]?.revision, 1);
  } finally { core.close(); removeRoot(root); }
});
test('HF2-01 多候选不遗漏决定性冲突；待确认重复提交去重', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'e1', text: '用户偏好晚上阅读。' },
      { key: 'e2', text: '用户目前居住在上海。' },
      { key: 'e3', text: '用户目前居住在杭州。' },
    ]);
    manage(core, 's1', [{ ...createOp('阅读时间偏好', '用户偏好晚上阅读。', e1, '用户偏好晚上阅读。'), kind: 'experience' }]);
    const second = manage(core, 's2', [{ ...createOp('居住城市', '用户目前居住在上海。', e2, '用户目前居住在上海。'), kind: 'experience' }]);
    const residenceId = second.results[0].memoryId;
    const create = createOp('居住地点', '用户目前居住在杭州。', e3, '用户目前居住在杭州。');
    const r1 = manage(core, 'b2', [create]);
    assert.equal(r1.results[0].outcome, 'review', JSON.stringify(r1.results[0]));
    assert.equal(r1.results[0].relatedMemoryId, residenceId);
    assert.equal(rows(core, 'active').length, 2);
    assert.equal(rows(core, 'review').length, 1);
    const r2 = manage(core, 'b3', [{ ...create, opId: 'o2' }]);
    assert.equal(r2.results[0].outcome, 'review', JSON.stringify(r2.results[0]));
    assert.equal(rows(core, 'review').length, 1, '待确认去重');
    assert.equal(rows(core, 'active').length, 2);
  } finally { core.close(); removeRoot(root); }
});
test('HF2-01 发现截断显式不确定：截断时 change 不直接接续', () => {
  const ctx = runPair('用户目前居住在上海。', '用户偏好晚上阅读。', '阅读时间偏好', { oldKey: '居住城市' });
  try {
    const row = ctx.core.db.get('SELECT * FROM memories WHERE id=?', ctx.oldId) as never;
    const candidate = {
      text: '用户目前居住在杭州。', kind: 'preference', subjectKey: '居住地点',
      scope: 'global', scopeId: '*',
      claim: {
        aspectKey: 'residence', objectKey: 'hangzhou', qualifierKey: null, stance: 'affirm',
        relation: 'change', relatedMemoryId: ctx.oldId, relatedRevision: 1,
      },
    };
    const summary = decideAgainstCandidates(ctx.core.db,
      { rows: [row], truncated: true, channels: ['test'] }, candidate as never, { nowMs: Date.now() });
    assert.equal(summary.sufficient, false);
    assert.equal(summary.decision?.kind, 'conflict_pending', JSON.stringify(summary.decision));
    assert.ok(summary.decision?.reasons.some((r) => r.includes('truncated')));
  } finally { finish(ctx); }
});

/* ---- 对抗变体 ---- */
test('HF2-01 维度键误标不覆盖强冲突：居住城市上海->居住时间杭州 review', () => {
  const ctx = runPair('用户目前居住在上海。', '用户目前居住在杭州。', '居住时间', { oldKey: '居住城市' });
  try { expectReview(ctx, '用户目前居住在上海。'); } finally { finish(ctx); }
});
test('HF2-01 双侧 claim aspect 确实不同属性并存：阅读形式/阅读时间', () => {
  const ctx = runPair('用户偏好纸质阅读。', '用户偏好晚上阅读。', '阅读时间偏好', {
    oldKey: '阅读形式偏好',
    oldExtra: { claim: { aspectKey: 'reading_form', objectKey: 'paper', qualifierKey: null, stance: 'affirm' } },
    newExtra: { claim: { aspectKey: 'reading_time', objectKey: 'evening', qualifierKey: null, stance: 'affirm' } },
  });
  try { expectApplied(ctx, '用户偏好纸质阅读。'); } finally { finish(ctx); }
});
test('HF2-01 单侧 related coexist 正文确证异限定并存', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'e1', text: '用户深度工作时倾向于独自完成工作。' },
      { key: 'e2', text: '用户开会时偏好与伙伴合作完成工作。' },
    ]);
    const first = manage(core, 'seed', [{ ...createOp('old-opaque', '用户深度工作时倾向于独自完成工作。', e1, '用户深度工作时倾向于独自完成工作。'), kind: 'experience' }]);
    const oldId = first.results[0].memoryId;
    const second = manage(core, 'b2', [createOp('工作方式会议协作', '用户开会时偏好与伙伴合作完成工作。', e2, '用户开会时偏好与伙伴合作完成工作。', {
      claim: {
        aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'meeting',
        stance: 'affirm', relation: 'coexist', relatedMemoryId: oldId, relatedRevision: 1,
      },
    })]);
    assert.equal(second.results[0].outcome, 'applied', JSON.stringify(second.results[0]));
    assert.equal(rows(core, 'active').length, 2);
    assert.equal(rows(core, 'review').length, 0);
  } finally { core.close(); removeRoot(root); }
});
test('HF2-01 还/另外叠加不绕单值；编号实体条目并存', () => {
  const ctx = runPair('用户偏好清晨跑步。', '用户还偏好在夜里跑步。', '跑步时段偏好', { oldKey: '跑步时间偏好' });
  try { expectReview(ctx, '用户偏好清晨跑步。'); } finally { finish(ctx); }
  const ind = runPair('仓库货架1号位置在东区。', '仓库货架2号位置在西区。', 'warehouse2', { oldKey: 'warehouse1' });
  try { expectApplied(ind, '仓库货架1号位置在东区。'); } finally { finish(ind); }
});
