// S5-M3.1 D06：事实关系判断泛化——通用语言结构（主体/属性/值/时间/状态/
// 极性/来源角色），不依赖领域词表。自动归并仅完全相同；同义/补充待确认。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessFactPair, type FactInput } from '../../src/core/merge';

const G = { scope: 'global', scopeId: '*', subjectKey: 'k' } as const;
const pair = (a: FactInput, b: FactInput) => assessFactPair({ ...G, ...a }, { ...G, ...b });

test('M31-D06 同义改写（重排/换说法）判 synonymous 且不自动归并', () => {
  for (const [a, b] of [
    ['用户每周三去游泳', '游泳是用户每周三的安排'],
    ['会议室在三楼', '三楼是会议室所在楼层'],
    ['用户住在上海', '用户现居上海'],
  ] as const) {
    const r = pair({ text: a }, { text: b });
    assert.equal(r.relation, 'synonymous', `${a} / ${b}`);
    assert.equal(r.autoMergeAllowed, false);
    assert.equal(r.decision, 'pending_confirmation');
  }
});

test('M31-D06 同主体不同属性判 independent_attribute，不误判冲突', () => {
  const r = pair({ text: '用户的笔记本内存十六吉字节' }, { text: '用户的笔记本屏幕十四英寸' });
  assert.equal(r.relation, 'independent_attribute');
  assert.equal(r.decision, 'independent');
  const attr = pair({ text: '用户手机型号为 X1' }, { text: '用户手机壳颜色为蓝色' });
  assert.equal(attr.relation, 'independent_attribute');
});

test('M31-D06 数值/极性/同槽换值判 conflict（含中文数）', () => {
  assert.equal(pair({ text: '用户的笔记本内存十六吉字节' }, { text: '用户的笔记本内存三十二吉字节' }).relation, 'conflict');
  assert.equal(pair({ text: '用户不喝酒' }, { text: '用户每天喝一杯酒' }).relation, 'conflict');
  assert.equal(pair({ text: '用户住在上海' }, { text: '用户住在北京' }).relation, 'conflict');
  assert.equal(pair({ text: '项目甲的接口只接受本地调用' }, { text: '项目甲的接口接受远程调用' }).relation, 'conflict');
});

test('M31-D06 区间后继判 fact_change、候选更早判 historical_backfill', () => {
  const t0 = Date.UTC(2025, 0, 1);
  const t1 = Date.UTC(2026, 0, 1);
  const change = pair(
    { text: '用户清晨跑步', validFromMs: t0, validToMs: t1, temporalStatus: 'historical' },
    { text: '用户现在改成清晨游泳', validFromMs: t1, temporalStatus: 'current' },
  );
  assert.equal(change.relation, 'fact_change');
  assert.equal(change.decision, 'new_version');
  const backfill = pair(
    { text: '用户现在清晨游泳', validFromMs: t1, temporalStatus: 'current' },
    { text: '用户二零二五年清晨跑步', validFromMs: t0, validToMs: t1, temporalStatus: 'historical' },
  );
  assert.equal(backfill.relation, 'historical_backfill');
  assert.equal(backfill.decision, 'keep_historical');
});

test('M31-D06 派生来源（字段/推断标记）判 derived 待确认，不因相似度低漏判', () => {
  const byRole = pair({ text: '用户每周开三次会' }, { text: '用户讨厌开会', sourceRole: 'derived' });
  assert.equal(byRole.relation, 'derived');
  assert.equal(byRole.decision, 'pending_confirmation');
  const byText = pair({ text: '用户每周开三次会' }, { text: '据此推断：用户讨厌开会' });
  assert.equal(byText.relation, 'derived');
  assert.equal(byText.autoMergeAllowed, false);
});

test('M31-D06 补充/模态差异/未知与完全相同自动归并边界', () => {
  const supplement = pair(
    { text: '用户把备用钥匙放在鞋柜' },
    { text: '用户把备用钥匙放在鞋柜抽屉里，上面压着说明书' },
  );
  assert.equal(supplement.relation, 'supplement');
  assert.equal(supplement.autoMergeAllowed, false);
  assert.equal(pair({ text: '用户打算明年换工作' }, { text: '用户已经换了工作' }).relation, 'topic_similar');
  assert.equal(pair({ text: '用户可能对猫毛过敏' }, { text: '用户确认对猫毛过敏' }).relation, 'topic_similar');
  assert.equal(pair({ text: '沈岚在药房上夜班' }, { text: '用户的皮划艇长三米六' }).relation, 'unknown');
  const identical = pair({ text: '用户住在上海' }, { text: '用户住在上海' });
  assert.equal(identical.relation, 'identical');
  assert.equal(identical.autoMergeAllowed, true, '仅完全相同且无阻断项自动归并');
  const scoped = assessFactPair(
    { text: '队列只存本地', subjectKey: 'k', scope: 'project', scopeId: 'a' },
    { text: '队列同步到云端', subjectKey: 'k', scope: 'project', scopeId: 'b' },
  );
  assert.equal(scoped.relation, 'topic_similar', '作用域不同可同时成立，不判冲突');
  assert.ok(scoped.blockers.includes('scope-mismatch'), 'mergeBlockers 不降低');
});
