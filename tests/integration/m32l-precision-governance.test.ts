// S5-M3.2 精准治理专项：实体-属性绑定 / 多子句覆盖 / 同名限定词 /
// 计划vs结果 / 历史vs当前。合成领域（陶窑/帆船/茶园/织机），不引用评测实体。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assessFacetRelevance, coveredClauses, isMultiClauseQuery, qualifiedNames, queryClauses, querySlots,
} from '../../src/core/retrieval';

function facet(query: string, doc: string, fragments: string[] = []) {
  return assessFacetRelevance({ queryText: query, docText: doc, queryFragments: fragments });
}
function absolute(query: string, doc: string, fragments: string[] = []): boolean {
  const f = facet(query, doc, fragments);
  return f.hardMismatch && f.hardKind === 'absolute';
}

test('m32l 槽位抽取泛化：多字单位/量词名词/动词+了多少/几+量词', () => {
  assert.ok(querySlots('蓄水池每秒的流量是多少立方米').some((s) => s.unit === '立方米'));
  assert.ok(querySlots('茶园今年一共产了多少蜜').some((s) => s.measureNoun === '蜜'));
  assert.ok(querySlots('织机一共有多少个综框，精确到个').some((s) => s.unit === '个' && s.measureNoun === '综框'));
  assert.ok(querySlots('修船用了几张帆布').some((s) => s.unit === '张' && s.measureNoun === '帆布'));
  assert.ok(querySlots('去年一共培育了多少株茶苗').some((s) => s.unit === '株' || s.measureNoun === '茶苗'));
  assert.ok(querySlots('大修实际一共花了多少钱').some((s) => s.kind === 'money'));
  // 为什么不是疑问名词槽位。
  assert.equal(querySlots('茶衣为什么每周漂洗').some((s) => s.interrogativeNoun === true), false);
});

test('m32l 实体-属性绑定：同单位异属性/同量词异名词不冒充', () => {
  // 同单位（毫米）异属性：窑砖厚度问句，石笋生长量不是答案。
  assert.equal(absolute('陶窑窑门的钢板厚度是多少毫米', '监测点的石笋每年生长约零点一毫米', ['钢板', '厚度']), true);
  assert.equal(absolute('陶窑窑门的钢板厚度是多少毫米', '陶窑窑门钢板厚五毫米', ['钢板', '厚度']), false);
  // 同量词（个）异名词：综框数问句，音栓数不是答案；含综框名词才绑定。
  assert.equal(absolute('三层织机一共有多少个综框，精确到个', '管风琴共有四十八个音栓，分属三个键盘', ['织机', '综框']), true);
  assert.equal(absolute('三层织机一共有多少个综框，精确到个', '三层织机共有十二个综框', ['织机', '综框']), false);
  // 属性核缺失：水深问句，全长数值不冒充。
  assert.equal(absolute('引水渠水深最深处是多少米', '引水渠全长四十米，中途没有闸门', ['引水渠', '水深']), true);
  assert.equal(absolute('引水渠水深最深处是多少米', '引水渠最深处水深三米', ['引水渠', '水深']), false);
  // 率须百分比值形态；几成与百分之等价。
  assert.equal(absolute('茶苗去年冬天的死亡率是多少', '茶苗每亩预留十五公斤底肥', ['茶苗', '死亡率']), true);
  assert.equal(absolute('窑内湿度下限是几成', '陶窑湿度保持在百分之四十五以上', ['湿度']), false);
  // 总量问句下单数事件不是总量答案。
  assert.equal(absolute('织机连杆一共有多少根木条', '一根连杆木条去年断裂，临时用绳绑扎', ['连杆', '木条']), true);
});

test('m32l 计划vs结果/历史vs当前：前置状态与终止状态不冒充', () => {
  assert.equal(absolute('明年夏天的窑体大修实际一共花了多少钱', '窑体大修预算已获批准，专款存入维修基金', ['大修']), true);
  assert.equal(absolute('西坡茶园清理后一共推进了多少米', '茶园计划明年清理西坡后继续推进，尚未动工', ['茶园', '推进']), true);
  assert.equal(absolute('老茶厂旧址现在每月能产多少公斤茶叶', '老茶厂旧址上世纪九十年代制茶，现已改为育苗圃', ['旧址']), true);
  // 问计划本身不受影响。
  assert.equal(absolute('西坡茶园明年的推进计划是什么', '茶园计划明年清理西坡后继续推进，尚未动工', ['茶园', '推进']), false);
});

test('m32l 同名限定词：另一限定词同名实体拒绝，裸名保留，身份声明不答属性', () => {
  assert.equal(absolute('制茶师沈青修复的茶匣用了几张竹皮', '木工修复师沈青给茶匣换了三张竹皮', ['沈青', '茶匣']), true);
  assert.equal(absolute('制茶师沈青修复的茶匣用了几张竹皮', '制茶师沈青给茶匣换了三张竹皮', ['沈青', '茶匣']), false);
  // 文档裸名无限定词：歧义保留，不绝对拒绝。
  assert.equal(absolute('制茶师沈青修复的茶匣用了几张竹皮', '沈青给茶匣换了三张竹皮', ['沈青', '茶匣']), false);
  assert.equal(absolute('制茶师沈青修复的茶匣用了几张竹皮', '木工修复师沈青与制茶师沈青仅是同名，并非同一人', ['沈青']), true);
  assert.ok(qualifiedNames('制茶师沈青和木工修复师沈青分别负责什么').length >= 2);
});

test('m32l 多子句结构识别与子句覆盖（不依赖概念词表）', () => {
  assert.equal(isMultiClauseQuery('茶园水渠的位置和荧光标记的结论分别是什么'), true);
  assert.equal(isMultiClauseQuery('我住在哪里又在哪个公司工作'), true);
  assert.equal(isMultiClauseQuery('茶园水渠的位置在哪里'), false);
  const clauses = queryClauses('茶园水渠的位置和荧光标记的结论分别是什么');
  assert.equal(clauses.length, 2);
  // 互补事实只覆盖一个子句。
  const covered = coveredClauses('茶园水渠的位置和荧光标记的结论分别是什么',
    '茶园曾在水渠上游投放荧光标记，确认它与山外泉眼连通');
  assert.ok(covered.includes(1));
  // 多子句互补事实不因另一子句槽位被绝对拒绝。
  const f = facet('茶园水渠的位置和荧光标记的结论分别是什么',
    '茶园曾在水渠上游投放荧光标记，确认它与山外泉眼连通', ['荧光标记']);
  assert.equal(f.hardKind === 'absolute', false);
  assert.ok(f.coverage.some((c) => c.startsWith('clause')));
});

test('m32l 疑问名词：长具体查询名词核缺失拒绝，短查询类属名词不误杀', () => {
  assert.equal(absolute('旧茶楼现在每周日茶会时演奏什么曲目', '茶楼师傅演奏渐强段落时提前半拍踩下踏板', ['茶楼', '演奏']), true);
  assert.equal(absolute('我现在住在哪个城市', '我住在上海', ['住在']), false);
  assert.equal(absolute('表里那根细弹簧是什么材质？', '用户所修老表的游丝为蓝钢材质', ['弹簧', '材质']), false);
});
