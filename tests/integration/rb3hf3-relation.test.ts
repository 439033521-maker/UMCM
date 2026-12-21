import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { decideAgainstCandidates, discoverFactCandidates } from '../../src/core/fact-relation';

/**
 * Hotfix3 前台语义决策与 Core 确定性治理：文字启发式（数字值/编号、
 * 无关多实体字样、限定短语字面不同）不能单独推翻已识别同槽疑点；
 * 前台 Agent 经回执 related 引用 + claim 声明完成语义闭环，Core 核验
 * 身份/版本/来源/保护。合成 fixture，embedding 关闭、global、真实
 * fixture 人类事件引用、旧 experience 新 preference、collaborative 入口。
 * 断言 assessment->decision->回执->DB 状态/ID/revision。
 */
const SRC = 'hf3-src';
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
    reason: 'hf3 test', evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  };
}
function rows(core: Core, status: string) {
  return core.db.all<{ id: string; subject_key: string; revision: number; text: string }>(
    'SELECT id,subject_key,revision,text FROM memories WHERE status=? ORDER BY created_ms,id', status);
}
type PairOpts = { oldKey?: string; oldExtra?: Record<string, unknown>; newExtra?: Record<string, unknown> };
function runPair(oldText: string, newText: string, newKey: string, opts: PairOpts = {}) {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [{ key: 'e1', text: oldText }, { key: 'e2', text: newText }]);
    const first = manage(core, 'seed', [{
      ...createOp(opts.oldKey ?? 'old-opaque', oldText, e1, oldText, opts.oldExtra), kind: 'experience',
    }]);
    assert.equal(first.results[0].outcome, 'applied', JSON.stringify(first.results[0]));
    const oldId = first.results[0].memoryId as string;
    const candidate = {
      text: newText, kind: 'preference', subjectKey: newKey.replace(/\//g, ''),
      scope: 'global', scopeId: '*',
      ...((opts.newExtra?.claim as never) !== undefined ? { claim: opts.newExtra?.claim as never } : {}),
    };
    const summary = decideAgainstCandidates(core.db, discoverFactCandidates(core.db, candidate as never),
      candidate as never, { nowMs: Date.now() });
    const trace = summary.decisions.map((d) => ({
      assessment: d.assessment.relation, sim: Number(d.assessment.similarity.toFixed(3)),
      kind: d.kind, code: d.code, reasons: d.reasons, related: d.relatedMemoryId === oldId,
    }));
    const second = manage(core, 'b2', [createOp(newKey, newText, e2, newText, opts.newExtra)]);
    return { core, root, oldId, e1, e2, result: second.results[0], trace };
  } catch (err) { core.close(); removeRoot(root); throw err; }
}
function finish(ctx: { core: Core; root: string }) { ctx.core.close(); removeRoot(ctx.root); }
function expectReview(ctx: ReturnType<typeof runPair>, oldText: string) {
  assert.equal(ctx.result.outcome, 'review',
    `trace=${JSON.stringify(ctx.trace)} result=${JSON.stringify(ctx.result)}`);
  assert.equal(rows(ctx.core, 'active').length, 1, '仅一个确认 current');
  assert.equal(rows(ctx.core, 'active')[0]?.id, ctx.oldId);
  assert.equal(rows(ctx.core, 'active')[0]?.text, oldText);
  assert.equal(rows(ctx.core, 'active')[0]?.revision, 1, '旧事实未被自动替换');
  assert.equal(rows(ctx.core, 'review').length, 1);
  assert.equal(ctx.result.relatedMemoryId, ctx.oldId, '回执带相关旧事实');
  assert.equal(ctx.result.relatedRevision, 1, '回执带精确 revision');
  assert.ok(ctx.result.nextStep, '回执带下一步');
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

/* ---- A.1.1 四场景精确复现（无声明：保留疑点、仅一确认 current） ---- */
test('HF3-A 生活费1800人民币->1500人民币：数字值不是实体编号，review', () => {
  const ctx = runPair('用户每月生活费1800人民币。', '用户每月生活费1500人民币。', '生活费标准',
    { oldKey: '生活费金额' });
  try {
    expectReview(ctx, '用户每月生活费1800人民币。');
    assert.ok(!ctx.trace.some((t) => t.reasons.includes('multi-entity-evidence') && t.kind === 'coexist'),
      JSON.stringify(ctx.trace));
  } finally { finish(ctx); }
});
test('HF3-A 体重70公斤->80公斤：数值变化 review', () => {
  const ctx = runPair('用户当前体重70公斤。', '用户当前体重80公斤。', '当前体重重量',
    { oldKey: '当前体重数值' });
  try { expectReview(ctx, '用户当前体重70公斤。'); } finally { finish(ctx); }
});
test('HF3-A 深度工作独自->专注工作伙伴：限定字面不同不证明异限定，review', () => {
  const ctx = runPair('用户在深度工作时倾向于独自完成任务。',
    '用户在专注工作时倾向于与伙伴完成任务。', '专注工作方式', { oldKey: '深度工作方式' });
  try {
    expectReview(ctx, '用户在深度工作时倾向于独自完成任务。');
    assert.ok(!ctx.trace.some((t) => t.reasons.includes('qualifier-difference-proven-by-text')),
      JSON.stringify(ctx.trace));
  } finally { finish(ctx); }
});
test('HF3-A 主要iQOO15->主要iQOO13+备用其他：无关备用字样不放行，review', () => {
  const ctx = runPair('用户当前主要使用iQOO15手机。',
    '用户当前主要使用iQOO13手机，备用手机为其他设备。', '主力手机机型', { oldKey: '主力手机型号' });
  try { expectReview(ctx, '用户当前主要使用iQOO15手机。'); } finally { finish(ctx); }
});
test('HF3-A 阅读时->看书时同义限定不放行；虚词变体不放行', () => {
  const ctx = runPair('用户在阅读时倾向于保持安静。', '用户在看书时倾向于播放音乐。', '看书环境偏好',
    { oldKey: '阅读环境偏好' });
  try { expectReview(ctx, '用户在阅读时倾向于保持安静。'); } finally { finish(ctx); }
  const ctx2 = runPair('用户在深度工作的时候倾向于独自完成任务。',
    '用户在深度工作时倾向于与伙伴完成任务。', '深度工作协作方式', { oldKey: '深度工作方式' });
  try { expectReview(ctx2, '用户在深度工作的时候倾向于独自完成任务。'); } finally { finish(ctx2); }
});
test('HF3-A 控制正例保留：存储512GB->256GB review 仅一 active', () => {
  const ctx = runPair('用户当前手机存储容量512GB。', '用户当前手机存储容量256GB。', '手机存储',
    { oldKey: '手机容量' });
  try { expectReview(ctx, '用户当前手机存储容量512GB。'); } finally { finish(ctx); }
});

/* ---- A 独立留出：冲突类（跨领域、不同文案） ---- */
test('HF3-A 留出冲突：订阅价格/团队人数/会议时刻/公司地址/项目负责人 review', () => {
  const cases: [string, string, string, string][] = [
    ['用户订阅服务每月30元。', '用户订阅服务每月45元。', '订阅费用', '订阅价格'],
    ['用户所在团队成员共12人。', '用户所在团队成员共15人。', '团队数量', '团队人数'],
    ['用户项目例会定在下午3点。', '用户项目例会定在下午4点。', '例会时刻', '例会时间'],
    ['用户公司地址在中山路1号。', '用户公司地址在解放路2号。', '公司位置', '公司地址'],
    ['用户负责的项目负责人是张三。', '用户负责的项目负责人是李四。', '项目主管', '项目负责人'],
  ];
  for (const [oldText, newText, newKey, oldKey] of cases) {
    const ctx = runPair(oldText, newText, newKey, { oldKey });
    try { expectReview(ctx, oldText); } finally { finish(ctx); }
  }
});
test('HF3-A 无关编号不放行：同工号居住城市变化 review', () => {
  const ctx = runPair('用户工号12345，目前居住在上海。', '用户工号12345，目前居住在杭州。', '居住地点',
    { oldKey: '居住城市' });
  try { expectReview(ctx, '用户工号12345，目前居住在上海。'); } finally { finish(ctx); }
});
test('HF3-A 一消息多主体限定不误放行：同限定合作+他人协作 review', () => {
  const ctx = runPair('用户在深度工作时倾向于独自完成任务。',
    '用户在深度工作时倾向于与伙伴完成任务，王强开会时也倾向协作。', '深度工作协作方式',
    { oldKey: '深度工作方式' });
  try { expectReview(ctx, '用户在深度工作时倾向于独自完成任务。'); } finally { finish(ctx); }
});

/* ---- A 独立留出：正向并存（不以全 review 通过） ---- */
test('HF3-A 并存：主/备用明确两台、编号实体、多值偏好、可证异条件', () => {
  const spare = runPair('用户当前主要使用iQOO15手机。', '用户的备用手机是iQOO13手机。', '备用手机机型',
    { oldKey: '主力手机型号' });
  try { expectApplied(spare, '用户当前主要使用iQOO15手机。'); } finally { finish(spare); }
  const shelf = runPair('仓库货架1号位置在东区。', '仓库货架2号位置在西区。', 'warehouse2',
    { oldKey: 'warehouse1' });
  try { expectApplied(shelf, '仓库货架1号位置在东区。'); } finally { finish(shelf); }
  const dev = runPair('设备A123的电量为80%。', '设备B456的电量为60%。', '设备b456电量',
    { oldKey: '设备a123电量' });
  try { expectApplied(dev, '设备A123的电量为80%。'); } finally { finish(dev); }
  const multi = runPair('用户喜欢喝咖啡。', '用户也喜欢喝茶。', '饮食偏好');
  try { expectApplied(multi, '用户喜欢喝咖啡。'); } finally { finish(multi); }
  const cond = runPair('用户工作时偏好独自完成。', '用户开会时偏好与人协作讨论。', 'meeting_style',
    { oldKey: 'work_style' });
  try { expectApplied(cond, '用户工作时偏好独自完成。'); } finally { finish(cond); }
});
test('HF3-A 三独立属性+上海/生活费元/iQOO/T07 回归', () => {
  const ind: [string, string, string][] = [
    ['用户倾向于独自完成工作。', '用户偏好在清晨处理重要工作。', '工作时间/偏好'],
    ['用户倾向于线上参加项目会议。', '用户偏好下午召开项目会议。', '会议时间/偏好'],
    ['用户喜欢在开发项目中使用SQLite数据库。', '用户偏好用Python编写开发项目。', '编程语言/偏好'],
  ];
  for (const [o, n, k] of ind) {
    const ctx = runPair(o, n, k);
    try { expectApplied(ctx, o); } finally { finish(ctx); }
  }
  const city = runPair('用户目前居住在上海。', '用户目前居住在杭州。', '居住地点', { oldKey: '居住城市' });
  try { expectReview(city, '用户目前居住在上海。'); } finally { finish(city); }
  const fee = runPair('用户的月生活费为1800元。', '用户的月生活费为1500元。', '生活费标准',
    { oldKey: '生活费金额' });
  try { expectReview(fee, '用户的月生活费为1800元。'); } finally { finish(fee); }
  const phone = runPair('用户目前使用iQOO15手机。', '用户目前使用iQOO13手机。', '手机机型',
    { oldKey: '手机型号' });
  try { expectReview(phone, '用户目前使用iQOO15手机。'); } finally { finish(phone); }
  const t07 = runPair('林小岚倾向于独自完成工作。',
    '用户最近三个项目都主动找伙伴合作，觉得协作效果更好，以后也更希望多采用合作方式。',
    '工作方式/协作偏好', { oldKey: 'seed-t07-10-m1' });
  try { expectReview(t07, '林小岚倾向于独自完成工作。'); } finally { finish(t07); }
});

/* ---- B 前台闭环模拟（机制可用，非真实模型评测） ---- */
test('HF3-B 疑点回执->前台声明 change 接续：单 current rev2，旧版保留', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'e1', text: '用户每月生活费1500人民币。' },
      { key: 'e2', text: '用户每月生活费1800人民币。' },
      { key: 'e3', text: '用户确认每月生活费现在是1800人民币。' },
    ]);
    const first = manage(core, 'seed', [{
      ...createOp('生活费金额', '用户每月生活费1500人民币。', e1, '用户每月生活费1500人民币。'),
      kind: 'experience',
    }]);
    const oldId = first.results[0].memoryId as string;
    const doubt = manage(core, 'b2', [createOp('生活费标准', '用户每月生活费1800人民币。', e2,
      '用户每月生活费1800人民币。')]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    assert.equal(doubt.results[0].relatedMemoryId, oldId);
    assert.equal(doubt.results[0].relatedRevision, 1);
    assert.ok(doubt.results[0].nextStep);
    // 前台读回执后按 nextStep 以 supersede+claim 声明同槽变化（真实来源 e3）
    const done = manage(core, 'b3', [{
      opId: 'o1', action: 'supersede', targetId: oldId, expectedRevision: 1,
      scope: 'global', scopeId: '*', subjectKey: '生活费金额',
      text: '用户每月生活费1800人民币。', reason: 'foreground declared change',
      evidenceRefs: [{ eventId: e3, quote: '用户确认每月生活费现在是1800人民币。', role: 'direct' }],
      claim: {
        aspectKey: 'monthly_living_expense', objectKey: '1800', qualifierKey: null,
        stance: 'affirm', temporal: 'current', relation: 'change',
        relatedMemoryId: oldId, relatedRevision: 1,
      },
    }]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(rows(core, 'active').length, 1);
    assert.equal(rows(core, 'active')[0]?.id, oldId);
    assert.equal(rows(core, 'active')[0]?.revision, 2);
    assert.match(rows(core, 'active')[0]?.text ?? '', /1800/);
  } finally { core.close(); removeRoot(root); }
});
test('HF3-B 前台声明 coexist（异限定+related）并存；同限定声明不放行', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'e1', text: '用户深度工作时倾向于独自完成工作。' },
      { key: 'e2', text: '用户开会时偏好与伙伴合作完成工作。' },
    ]);
    const first = manage(core, 'seed', [{
      ...createOp('old-opaque', '用户深度工作时倾向于独自完成工作。', e1, '用户深度工作时倾向于独自完成工作。'),
      kind: 'experience',
    }]);
    const oldId = first.results[0].memoryId as string;
    const ok = manage(core, 'b2', [createOp('工作方式会议协作', '用户开会时偏好与伙伴合作完成工作。', e2,
      '用户开会时偏好与伙伴合作完成工作。', {
        claim: {
          aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'meeting',
          stance: 'affirm', relation: 'coexist', relatedMemoryId: oldId, relatedRevision: 1,
        },
      })]);
    assert.equal(ok.results[0].outcome, 'applied', JSON.stringify(ok.results[0]));
    assert.equal(rows(core, 'active').length, 2);
    assert.equal(rows(core, 'review').length, 0);
  } finally { core.close(); removeRoot(root); }
  // 同限定正文 + coexist 声明：硬约束冲突，待核对不并列
  const root2 = tempRoot(); const core2 = openCore(root2);
  try {
    const [e1, e2] = seed(core2, [
      { key: 'e1', text: '用户深度工作时倾向于独自完成工作。' },
      { key: 'e2', text: '用户深度工作时偏好与伙伴合作完成工作。' },
    ]);
    const first = manage(core2, 'seed', [{
      ...createOp('old-opaque', '用户深度工作时倾向于独自完成工作。', e1, '用户深度工作时倾向于独自完成工作。'),
      kind: 'experience',
    }]);
    const oldId = first.results[0].memoryId as string;
    const bad = manage(core2, 'b2', [createOp('工作方式协作', '用户深度工作时偏好与伙伴合作完成工作。', e2,
      '用户深度工作时偏好与伙伴合作完成工作。', {
        claim: {
          aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'meeting',
          stance: 'affirm', relation: 'coexist', relatedMemoryId: oldId, relatedRevision: 1,
        },
      })]);
    assert.equal(bad.results[0].outcome, 'review', JSON.stringify(bad.results[0]));
    assert.equal(rows(core2, 'active').length, 1);
  } finally { core2.close(); removeRoot(root2); }
});
test('HF3-B 过期 revision/不存在目标声明不生效，不产生另一 active', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'e1', text: '用户目前居住在上海。' }, { key: 'e2', text: '用户目前居住在杭州。' },
    ]);
    const first = manage(core, 'seed', [{
      ...createOp('居住城市', '用户目前居住在上海。', e1, '用户目前居住在上海。'), kind: 'experience',
    }]);
    const oldId = first.results[0].memoryId as string;
    const claim = (relatedMemoryId: string, relatedRevision: number) => ({
      aspectKey: 'residence', objectKey: 'hangzhou', qualifierKey: null, stance: 'affirm',
      relation: 'change', relatedMemoryId, relatedRevision,
    });
    const stale = manage(core, 'b2', [createOp('居住地点', '用户目前居住在杭州。', e2,
      '用户目前居住在杭州。', { claim: claim(oldId, 99) })]);
    assert.equal(stale.results[0].outcome, 'review', JSON.stringify(stale.results[0]));
    assert.equal(rows(core, 'active').length, 1);
    assert.equal(rows(core, 'active')[0]?.revision, 1);
    const missing = manage(core, 'b3', [createOp('居住地点2', '用户目前居住在杭州。', e2,
      '用户目前居住在杭州。', { claim: claim('mem_does_not_exist', 1) })]);
    assert.notEqual(missing.results[0].outcome, 'applied', JSON.stringify(missing.results[0]));
    assert.equal(rows(core, 'active').length, 1);
    assert.equal(rows(core, 'active')[0]?.text, '用户目前居住在上海。');
  } finally { core.close(); removeRoot(root); }
});
test('HF3-B 同事实声明去重 noop 单 active', () => {
  const claim = {
    entityKey: 'user', aspectKey: 'residence', objectKey: 'shanghai',
    qualifierKey: null, stance: 'affirm',
  };
  const ctx = runPair('用户目前居住在上海。', '用户现居上海。', '居住地点',
    { oldKey: '居住城市', oldExtra: { claim }, newExtra: { claim } });
  try {
    assert.equal(ctx.result.outcome, 'noop', JSON.stringify(ctx.result));
    assert.equal(rows(ctx.core, 'active').length, 1);
    assert.equal(rows(ctx.core, 'review').length, 0);
  } finally { finish(ctx); }
});
