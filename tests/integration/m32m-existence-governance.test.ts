// S5-M3.2 精准治理第二轮专项：枚举槽位 / 通用单位 / 身份限定存在性 /
// 领属实体存在性 / 长槽位头覆盖 / 存在性综合分数。合成领域（陶窑/茶园/
// 织机/帆船），不引用评测实体。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  assessFacetRelevance, existenceScore, querySlots,
} from '../../src/core/retrieval';

function facet(query: string, doc: string, fragments: string[] = []) {
  return assessFacetRelevance({ queryText: query, docText: doc, queryFragments: fragments });
}
function absolute(query: string, doc: string, fragments: string[] = []): boolean {
  const f = facet(query, doc, fragments);
  return f.hardMismatch && f.hardKind === 'absolute';
}

test('m32m 枚举槽位：哪几种/哪几类/哪些+类属名词，未枚举的同主题文档拒绝', () => {
  assert.ok(querySlots('茶园水塘里放养了哪几种鱼苗').some((s) => s.enumeration === true && s.head === '鱼苗'));
  assert.ok(querySlots('邻村茶仓常备哪几类茶坯').some((s) => s.enumeration === true));
  assert.ok(querySlots('旧茶楼由哪些建筑组成').some((s) => s.enumeration === true && s.head === '建筑'));
  // 同主题但未枚举所问类属（只讲水深/面积）。
  assert.equal(absolute('茶园水塘里放养了哪几种鱼苗', '茶园水塘最深处水深四米，塘底是青泥', ['水塘', '放养']), true);
  // 枚举形态在场（顿号列举）不拒绝。
  assert.equal(absolute('茶园水塘里放养了哪几种鱼苗', '茶园水塘放养了鲢鱼、草鱼和鲫鱼', ['水塘', '放养']), false);
  // 谓词强绑定（由…组成）下位词枚举不误杀。
  assert.equal(absolute('旧茶楼由哪些建筑组成', '旧茶楼由三座拼装舱和一座仓库组成', ['茶楼', '组成']), false);
});

test('m32m 通用单位补全：单/册/颗/开尔文等量词与温度单位槽位抽取', () => {
  assert.ok(querySlots('老茶厂今年接了多少单制茶活').some((s) => s.unit === '单'));
  assert.ok(querySlots('茶谱共印多少册').some((s) => s.unit === '册'));
  assert.ok(querySlots('窑顶校准源有多少颗').some((s) => s.unit === '颗'));
  assert.ok(querySlots('织机台灯色温是多少开尔文').some((s) => s.unit === '开尔文'));
  // 单位在场但属性未绑定（异属性同单位数值）拒绝。
  assert.equal(absolute('织机台灯色温是多少开尔文', '冷库把茶坯冷到十五开尔文以防霉', ['色温']), true);
  assert.equal(absolute('织机台灯色温是多少开尔文', '织机台灯色温为四千开尔文', ['台灯', '色温']), false);
});

test('m32m 身份限定存在性：序数/他者限定/角色+人名不在文档中拒绝', () => {
  // 序数限定：裸名实体文档未必是所问序数实体。
  assert.equal(absolute('二号织机的综框是什么材质', '织机使用无齿的金刚砂综框以减少断线', ['织机', '综框']), true);
  assert.equal(absolute('二号织机的综框是什么材质', '二号织机综框是竹制材质', ['织机', '综框']), false);
  // 他者限定：邻县/邻近所指为他方实体，本方文档不冒充。
  assert.equal(absolute('邻县茶仓常备哪几类茶坯', '工坊茶仓常备绿茶坯、红茶坯和乌龙茶坯三大类', ['茶仓', '常备']), true);
  assert.equal(absolute('邻近茶园的灌溉渠有多少条', '灌溉渠用四十条支渠做全园供水网格', ['灌溉渠']), true);
  // 角色+人名：所问人物不在文档中，异人同构事实不冒充。
  assert.equal(absolute('制茶师傅沈青保管的茶单锁在哪个抽屉', '后勤调度韩澈把燃料单锁在营地铁柜的下层抽屉', ['保管', '抽屉']), true);
  assert.equal(absolute('制茶师傅沈青保管的茶单锁在哪个抽屉', '制茶师傅沈青把茶单锁在账房木柜的第二层抽屉', ['沈青', '抽屉']), false);
  // 学徒+人名近形异名不归并。
  assert.equal(absolute('学徒阿青的月度考核标准是什么', '小青山的月度考核是半小时内炒出一锅无焦叶清茶', ['考核']), true);
  // 人名领起+时间限定。
  assert.equal(absolute('周伯今年在茶厂炒了多少锅茶', '晾布架共十二层，每层可摊放布匹二十卷', ['茶厂', '炒']), true);
  // 假人名形态（全长/生长的长、手套的手）不触发身份拒绝。
  assert.equal(absolute('引水渠全长多少米', '引水渠全长四十米，中途没有闸门', ['引水渠', '全长']), false);
});

test('m32m 领属实体存在性与长槽位头覆盖：值形态不冒充绑定', () => {
  // 领属实体不在文档中，量词名词/单位出现只证明同类数值存在。
  assert.equal(absolute('字模修复桌的台灯色温是多少开尔文', '接收机把放大器冷到十五开尔文', ['色温']), true);
  // 长槽位头量纲尾词单独出现不绑定，判别性前缀须共现。
  assert.equal(absolute('茶窑升级后实际测得的系统噪声温度是多少', '冷头温度升到二十五度时系统自动报警', ['温度']), true);
  assert.equal(absolute('茶窑升级后实际测得的系统噪声温度是多少', '升级后系统噪声温度测得为三点五度', ['噪声', '温度']), false);
  // 描述性领属（常听的歌曲类型）实体段是谓词，实例答案不绝对拒绝。
  assert.equal(absolute('常听的歌曲类型', '用户常听爵士乐', ['常听']), false);
  // 抽象疑问名词（讲究/风格）低覆盖改写答案不绝对拒绝。
  assert.equal(absolute('老周还东西时有什么讲究', '老周归还借用物品前会擦干净', ['老周']), false);
  // 具体疑问名词低覆盖同主题其他方面绝对拒绝。
  assert.equal(absolute('晾布架的木材防腐处理用了什么药剂', '晾布架共十二层，每层可摊放布匹二十卷', ['晾布架']), true);
});

test('m32m 计划vs结果：实际/最终压过计划提及，问计划本身不受影响', () => {
  assert.equal(absolute('下季茶园计划最终实际推进了多少米', '下季茶园计划打算把水渠推进到一千一百米', ['计划', '推进']), true);
  assert.equal(absolute('下季茶园计划打算推进到多少米', '下季茶园计划打算把水渠推进到一千一百米', ['计划', '推进']), false);
});

test('m32m 存在性综合分数：覆盖/子句/槽位绑定组合，短查询二元组不足', () => {
  const strong = existenceScore('茶园水塘里放养了哪几种鱼苗', '茶园水塘放养了鲢鱼、草鱼和鲫鱼', ['slot:鱼苗']);
  const weak = existenceScore('茶园水塘里放养了哪几种鱼苗', '窑顶校准源用四十颗强光源做网格', []);
  assert.ok(strong.score > weak.score);
  assert.ok(strong.queryBigrams >= 5);
  // 多子句互补事实按最佳子句覆盖，不按全查询稀释。
  const comp = existenceScore('茶园水渠的位置和荧光标记的结论分别是什么',
    '茶园曾在水渠上游投放荧光标记，确认它与山外泉眼连通', ['clause:1']);
  assert.ok(comp.bestClauseCoverage > comp.wholeCoverage);
  // 短查询内容二元组不足，裁剪分级不触发。
  const short = existenceScore('常听的歌曲类型', '用户常听爵士乐', []);
  assert.ok(short.queryBigrams < 8);
});
