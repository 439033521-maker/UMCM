// S5-M3.2 收口2：无答案槽位准入治理专项（dev 驱动，通用分面规则）。
// 类型化槽位（数值/计数/时间/金额/编号/颜色/购买地点）值形态缺失绝对拒绝；
// 通用领属属性实体在、属性不在绝对拒绝；抽象/描述性多事实只软降权或相对拒绝，
// 不误杀改写答案与多属性识别事实。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assessFacetRelevance, querySlots } from '../../src/core/retrieval';

function facet(query: string, doc: string, fragments: string[] = []) {
  return assessFacetRelevance({ queryText: query, docText: doc, queryFragments: fragments });
}
function absolute(query: string, doc: string, fragments: string[] = []): boolean {
  const f = facet(query, doc, fragments);
  return f.hardMismatch && f.hardKind === 'absolute';
}

test('m32i 类型化槽位：主题相关属性不相关绝对拒绝', () => {
  // 金额槽位：同实体规模事实的数值不是金额值形态。
  assert.equal(absolute('合唱团下次演出的票价是多少？', '社区合唱团约三十人', ['合唱团', '票价']), true);
  // 编号/坐标槽位：无编码值形态。
  assert.equal(absolute('这辆车的车架号是多少？', '红灯笼一号是去年留种的第二代', ['车架号']), true);
  assert.equal(absolute('柳树下那个钓位的坐标是多少？', '用户在城郊河回水湾柳树下钓鱼', ['柳树', '钓位', '坐标']), true);
  // 计数槽位：无数量值形态（年份分信封不是张数）。
  assert.equal(absolute('照片一共有多少张？', '用户旧照片装在无酸纸盒并按年份分信封', ['照片']), true);
  // 时间槽位：无日期/时刻值形态（年份一词本身不是时间值）。
  assert.equal(absolute('最早那张照片是哪一年拍的？', '用户照片盒放在衣柜顶层', ['照片']), true);
  // 购买地点槽位：存放事实不是购买来源。
  assert.equal(absolute('无酸纸盒是在哪家店买的？', '用户旧照片装在无酸纸盒并按年份分信封', ['无酸纸盒']), true);
  // 单位兼容：功率槽位须瓦，同实体其他数值不冒充。
  assert.equal(absolute('台锯的电机功率是多少瓦？', '用户台锯锯片为二十四齿', ['台锯', '电机功率']), true);
  // 颜色槽位：无颜色值形态。
  assert.equal(absolute('帆船的船体是什么颜色？', '用户帆船停在码头东侧泊位', ['帆船', '船体']), true);
});

test('m32i 类型化槽位：有答案（含改写/中文数词/ISO 日期）不误杀', () => {
  assert.equal(absolute('合唱团下次演出的票价是多少？', '社区合唱团演出票价为八十元', ['合唱团', '票价']), false);
  assert.equal(absolute('照片一共有多少张？', '用户旧照片一共三百张', ['照片']), false);
  assert.equal(absolute('项目一什么时候交付', '项目一的交付截止日是 2026-12-20', ['项目一', '交付']), false);
  assert.equal(absolute('旺季去青禾民宿要提前多久订？', '青禾民宿旺季需提前两个月预订', ['青禾民宿', '旺季']), false);
  assert.equal(absolute('采样筛孔径是多少？', '微塑料采样用一毫米孔径不锈钢筛', ['采样筛', '孔径']), false);
  assert.equal(absolute('双色印刷第二版偏多少整页就废了？', '用户双色活字印刷套准偏差半毫米即报废', ['双色印刷']), false);
  assert.equal(absolute('老周的儿子和我年纪差多少？', '老周是开锁匠，其儿子与用户同岁', ['老周', '儿子']), false);
  assert.equal(absolute('帆船的船体是什么颜色？', '用户帆船船体为深蓝色', ['帆船', '船体']), false);
});

test('m32i 通用领属属性：实体在属性不在绝对拒绝，抽象/主题回忆不绝对拒绝', () => {
  assert.equal(absolute('望远镜的镜筒材质是什么？', '用户的望远镜配经纬仪支架', ['望远镜']), true);
  // 抽象槽位（原理/报酬）答案常改写，只软降权。
  assert.equal(absolute('移轴的原理是动了什么？', '移轴镜头靠偏移光轴校正透视', ['移轴']), false);
  assert.equal(absolute('唐师傅要的报酬是什么？', '唐师傅修表不收用户钱，只让陪下棋', ['唐师傅']), false);
  // 主题回忆类（我的兴趣是什么）无具体实体段，不绝对拒绝。
  assert.equal(absolute('我的兴趣是什么', '用户爱好摄影', ['兴趣']), false);
  // 描述性识别 + 属性多事实：识别事实不含槽位值形态时不硬拒绝。
  assert.equal(absolute('看昆虫的那台显微镜倍率范围是多少？', '用户的体视显微镜主要看昆虫标本，不看切片', ['昆虫', '显微镜']), false);
});

test('m32i 槽位抽取：描述性领属不抽取，类型化优先', () => {
  assert.ok(querySlots('合唱团下次演出的票价是多少？').some((s) => s.kind === 'money' && s.head === '票价'));
  assert.ok(querySlots('照片一共有多少张？').some((s) => s.kind === 'count' && s.unit === '张'));
  assert.ok(querySlots('这辆车的车架号是多少？').some((s) => s.kind === 'identifier'));
  // 装旧信的盒子叫什么：实体识别而非属性槽位，不产生通用槽位头。
  assert.equal(querySlots('装旧信的盒子叫什么？').filter((s) => s.kind === 'generic').length, 0);
  // 英文条件 when 不是时间槽位；句首 when 是。
  assert.equal(querySlots('What does it do when unplugged?').some((s) => s.kind === 'time'), false);
  assert.equal(querySlots('When is the meeting?').some((s) => s.kind === 'time'), true);
});

test('m32i 历史无当前/计划无结果：显式当前与结果问句不以过去/计划冒充', () => {
  assert.equal(absolute('我现在住在哪个城市', '用户以前住在杭州', ['住在', '城市']), true);
  assert.equal(absolute('新锯买了吗，结果如何？', '用户计划买新锯，尚未决定', ['新锯']), true);
});
