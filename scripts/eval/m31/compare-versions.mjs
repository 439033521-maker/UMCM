#!/usr/bin/env node
// UMCM S5-M3.1 R01：真实三版本对照框架（final5 / m3orig / m3.1 施工树）。
//
// 纪律：
// - 每个版本在独立子进程中只加载该树自己的 dist（各自构建产物），不改旧引擎、
//   不用 final5_approx 之类消融冒充真实旧版（消融只能另行标注）。
// - 三版使用完全相同的事实/证据/查询/时间(NOW)/时区(Asia/Shanghai)/作用域/
//   上限(candidate max100·perPath100 / ranking max20)/预算(见 DATASETS.budget)。
// - 逐查询原始结果落 evidence 目录 JSON；汇总指标注明分母，并区分
//   候选池层(candidate) / 排序层(ranking=selectMemories) / ContextPlan 层(plan)。
// - 旧版能力缺失（如 final5 无 dist/src/core/merge.js、semantic.js）单独报告，
//   不回填、不模拟。
// - holdout 只在冻结后用 --split holdout 显式运行；默认 dev，禁止拿 holdout 调参。
// - M3.1 施工中结果默认标 provisional；冻结重跑时加 --mark-final 清除该标记。
//
// 用法（在 work app 目录或任意目录均可，默认路径按本文件位置推导）：
//   TMPDIR=~/workspace/umcm_m31/work_aux/tmp \
//   node scripts/eval/m31/compare-versions.mjs [--split dev|holdout] \
//     [--sets 140,21,215,new,merge] [--trees final5,m3orig,m31] \
//     [--tree m31=/abs/path/app] [--out-dir <evidence目录>] [--mark-final]
// 输出：<out-dir>/compare-<split>-<tree>.json（逐查询原始结果）
//       <out-dir>/compare-<split>-summary.json / .md（汇总与指纹）
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { performance } from 'node:perf_hooks';

const HERE = dirname(fileURLToPath(import.meta.url)); // .../app/scripts/eval/m31
const APP = resolve(HERE, '..', '..', '..'); // work app
const M31_ROOT = resolve(APP, '..', '..', '..'); // ~/workspace/umcm_m31（打包后可用 --tree/--out-dir 覆盖）
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0); // 与 140/21/215 原集一致
const DAY = 86_400_000;
const TZ = 'Asia/Shanghai';

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes(n);

/* ============================ 指标（父/子共用定义） ============================ */
const mean = (xs) => (xs.length === 0 ? null : xs.reduce((a, b) => a + b, 0) / xs.length);
const pctile = (xs, p) => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)];
};
const dedupe = (xs) => [...new Set(xs)];

/** 单层排序指标；list 已去重保序。分母在 summarize 中注明。 */
function layerMetrics(rows, get) {
  const ans = rows.filter((r) => r.expect.length > 0);
  const per = ans.map((r) => {
    const list = dedupe(get(r) ?? []);
    const exp = new Set(r.expect);
    const hitsAt = (k) => list.slice(0, k).filter((x) => exp.has(x)).length;
    const first = list.findIndex((x) => exp.has(x));
    const dcg = list.slice(0, 5).reduce((s, x, i) => s + (exp.has(x) ? 1 / Math.log2(i + 2) : 0), 0);
    const idcg = Array.from({ length: Math.min(5, exp.size) }, (_, i) => 1 / Math.log2(i + 2)).reduce((a, b) => a + b, 0);
    return {
      any1: hitsAt(1) > 0 ? 1 : 0, any3: hitsAt(3) > 0 ? 1 : 0, any5: hitsAt(5) > 0 ? 1 : 0,
      any20: hitsAt(20) > 0 ? 1 : 0, any100: hitsAt(100) > 0 ? 1 : 0,
      all5: hitsAt(5) === exp.size ? 1 : 0,
      // Precision@5 主口径：分母=实际返回条数（截断到5）；另给固定分母5，避免少返回刷分。
      p5: list.length === 0 ? 0 : hitsAt(5) / Math.min(5, list.length),
      p5fixed: hitsAt(5) / 5,
      mrr: first >= 0 ? 1 / (first + 1) : 0,
      ndcg5: idcg === 0 ? 0 : dcg / idcg,
      coverage: hitsAt(100000) / exp.size, // 该层全量覆盖（plan 层即 ContextPlan 覆盖）
      returned: list.length,
    };
  });
  const m = (k) => mean(per.map((x) => x[k]));
  return {
    denominatorAnswered: ans.length,
    recallAnyAt1: m('any1'), recallAnyAt3: m('any3'), recallAnyAt5: m('any5'),
    recallAnyAt20: m('any20'), recallAnyAt100: m('any100'),
    recallAllAt5: m('all5'), precisionAt5: m('p5'), precisionAt5FixedDenom5: m('p5fixed'),
    mrr: m('mrr'), ndcgAt5: m('ndcg5'), coverage: m('coverage'),
    meanReturned: m('returned'),
  };
}

function summarizeRows(rows) {
  const ans = rows.filter((r) => r.expect.length > 0);
  const noAns = rows.filter((r) => r.expect.length === 0);
  const multi = ans.filter((r) => r.expect.length > 1);
  const planOf = (r) => dedupe(r.planKeys ?? []);
  const injected = ans.reduce((n, r) => n + planOf(r).length, 0);
  const relevant = ans.reduce((n, r) => n + planOf(r).filter((k) => r.expect.includes(k)).length, 0);
  const injRate = (get) => mean(noAns.map((r) => ((get(r) ?? []).length > 0 ? 1 : 0)));
  return {
    cases: rows.length, denominatorAnswered: ans.length, denominatorNoAnswer: noAns.length,
    denominatorMultiFact: multi.length,
    errors: rows.filter((r) => r.error).length,
    candidate: layerMetrics(rows, (r) => r.candidateKeys),
    ranking: layerMetrics(rows, (r) => r.rankingKeys),
    plan: layerMetrics(rows, (r) => r.planKeys),
    multiFact: {
      denominator: multi.length,
      rankingRecallAllAt5: layerMetrics(multi, (r) => r.rankingKeys).recallAllAt5,
      candidateRecallAllAt5: layerMetrics(multi, (r) => r.candidateKeys).recallAllAt5,
      planCoverage: layerMetrics(multi, (r) => r.planKeys).coverage,
      planAllCoverage: mean(multi.map((r) => (r.expect.every((e) => planOf(r).includes(e)) ? 1 : 0))),
    },
    contextPlan: {
      coverage: layerMetrics(rows, (r) => r.planKeys).coverage, // mean(|expect∩plan|/|expect|)，分母=answered
      anyCoverage: mean(ans.map((r) => (r.expect.some((e) => planOf(r).includes(e)) ? 1 : 0))),
      allCoverage: mean(ans.map((r) => (r.expect.every((e) => planOf(r).includes(e)) ? 1 : 0))),
      injectedMemoryRefsAnswered: injected, relevantMemoryRefsAnswered: relevant,
      // 无关比例双口径：pooled=全部注入中无关占比；meanPerQuery=逐查询无关占比均值（M3 原口径，空注入记0）
      irrelevantRatioPooled: injected === 0 ? 0 : 1 - relevant / injected,
      irrelevantRatioMeanPerQuery: mean(ans.map((r) => {
        const p = planOf(r);
        return p.length === 0 ? 0 : p.filter((k) => !r.expect.includes(k)).length / p.length;
      })),
    },
    noAnswer: {
      denominator: noAns.length,
      candidateInjectionRate: injRate((r) => r.candidateKeys),
      rankingInjectionRate: injRate((r) => r.rankingKeys),
      planInjectionRate: injRate((r) => r.planKeys),
      planInjectedRefs: noAns.reduce((n, r) => n + planOf(r).length, 0),
    },
    latencyMs: Object.fromEntries(['candidateMs', 'rankingMs', 'planMs'].map((k) => [k, {
      mean: mean(rows.map((r) => r[k]).filter((v) => typeof v === 'number')),
      p95: pctile(rows.map((r) => r[k]).filter((v) => typeof v === 'number'), 0.95),
    }])),
  };
}

/* ============================ 指纹 ============================ */
function hashTree(root, sub, exts) {
  const base = join(root, sub);
  if (!existsSync(base)) return null;
  const files = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (exts.some((x) => e.name.endsWith(x))) files.push(p);
    }
  };
  walk(base);
  const h = createHash('sha256');
  let maxMtime = 0;
  for (const f of files) {
    h.update(relative(root, f)); h.update('\0'); h.update(readFileSync(f)); h.update('\0');
    maxMtime = Math.max(maxMtime, statSync(f).mtimeMs);
  }
  return { files: files.length, sha256: h.digest('hex'), maxMtime: new Date(maxMtime).toISOString() };
}
function fingerprint(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const verFile = join(root, 'dist/src/runtime/version.js');
  const verText = existsSync(verFile) ? readFileSync(verFile, 'utf8') : '';
  const prod = /PRODUCT_VERSION = '([^']+)'/.exec(verText)?.[1] ?? null;
  const mig = join(root, 'dist/src/core/migrate.js');
  const schema = existsSync(mig) ? (/SCHEMA_VERSION = '([^']+)'/.exec(readFileSync(mig, 'utf8'))?.[1] ?? null) : null;
  return {
    root, packageVersion: pkg.version, distProductVersion: prod, schemaVersion: schema,
    entry: 'dist/src/runtime/cli-main.js',
    src: hashTree(root, 'src', ['.ts']),
    distSrcJs: hashTree(root, 'dist/src', ['.js']),
    migrations: hashTree(root, 'migrations', ['.sql']),
    capabilities: {
      candidates: existsSync(join(root, 'dist/src/core/candidates.js')),
      semantic: existsSync(join(root, 'dist/src/core/semantic.js')),
      merge: existsSync(join(root, 'dist/src/core/merge.js')),
      evidenceAppend: existsSync(join(root, 'dist/src/core/evidence-append.js')),
    },
    fingerprintedAt: new Date().toISOString(),
  };
}

/* ============================ 数据集规范化（与版本无关，三版共用） ============================ */
// 评测数据始终取自本脚本所在树（work）的 scripts/eval，禁止各树用各自副本漂移；
// 被测的只是各树 dist 引擎。215 集构造逐字复刻 s5m3-eval.mjs 的 DOMAINS/DISTRACTORS/
// NO_ANSWER 与查询生成（215 有答案 + 30 无答案），140/21 复刻 s5m11-final-eval 构造。
const EVAL_DIR = resolve(HERE, '..');
const loadJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const dateMs = (d) => (d == null ? null : Date.parse(`${d}T00:00:00+08:00`));

function legacySet(file, src) {
  const set = loadJson(join(EVAL_DIR, file));
  const occurred = {
    yesterday: Date.UTC(2026, 11, 13, 2), last_month: Date.UTC(2026, 10, 20, 3),
    this_week: Date.UTC(2026, 11, 10, 3), last_year: Date.UTC(2025, 11, 20, 3),
    date: Date.UTC(2026, 10, 28, 3),
  };
  return {
    src, budget: 800, noise: set.noise,
    projects: [{ alias: 'p1', name: '项目一' }, { alias: 'p2', name: '项目二' }],
    facts: set.facts.map((f, i) => ({
      key: f.key, text: f.text, keywords: f.keywords ?? [],
      scope: f.scope === 'project' ? 'project' : 'global', projectAlias: f.project ?? null,
      conv: f.conv ?? f.project ?? 'global', eventText: f.eventText,
      occurredMs: f.occurred ? occurred[f.occurred] : NOW - 10 * DAY,
      extraEvents: (f.extraEvents ?? []).map((x) => ({ text: x.text, occurredMs: x.occurred ? occurred[x.occurred] : NOW - 9 * DAY })),
      evidence: f.evidence, authority: f.authority,
      updatedMs: f.updatedMs ? Date.parse(f.updatedMs)
        : f.occurred === 'last_year' ? NOW - 2 * DAY : NOW - 20 * DAY + (i % 10) * DAY,
      validFromMs: f.validFromMs ? Date.parse(f.validFromMs) : null,
      validToMs: f.validToMs ? Date.parse(f.validToMs) : null,
    })),
    queries: set.queries.map((q) => ({
      id: q.id, query: q.query, expect: q.expect, projectAlias: q.project ?? null,
      type: q.type, split: q.split,
    })),
  };
}

const M3_DOMAINS = [
  ['phone', '用户主力手机为 iQOO 15', ['我现在用的是什么手机', '我主力机的型号', 'What phone am I currently using', '平时带的那部移动电话是什么型号']],
  ['computer', '用户主力电脑为 ThinkPad X1', ['我平时用的笔记本是什么', 'What laptop do I use', '我的计算机型号', '主力电脑是哪台']],
  ['city', '用户现居上海', ['我现在住在哪个城市', 'Where do I live now', '我居住的城市', '现居地是哪里']],
  ['company', '用户在星云科技工作', ['我在哪个公司上班', 'Where do I work', '我的雇主是谁', '任职的企业']],
  ['role', '用户担任后端架构师', ['我的职位是什么', 'What is my role', '我担任什么岗位', '工作角色']],
  ['coffee', '用户每天早上喝美式咖啡', ['我早上爱喝什么', 'What coffee do I drink', '我的咖啡偏好', '每天喝的咖啡']],
  ['cat', '用户养了一只叫团子的猫', ['我的宠物叫什么名字', 'What is my cat called', '家里那只猫的名字', '养的宠物']],
  ['car', '用户的汽车为比亚迪汉', ['我开的是什么车', 'What car do I drive', '我的车辆型号', '汽车是什么']],
  ['language', '用户主要使用 TypeScript 开发', ['我主要用什么编程语言', 'What language do I code in', '开发语言是什么', '常用语言']],
  ['database', 'UMCM 使用 SQLite 数据库', ['记忆系统用的什么数据库', 'What database does UMCM use', '存储用的 db', '数据库选型']],
  ['runtime', 'UMCM Core 使用 Node 24 运行环境', ['记忆插件的运行时是什么', 'What runtime does the core use', '运行环境版本', 'Core 用什么环境跑']],
  ['allergy', '用户对花生过敏', ['我对什么食物过敏', 'What am I allergic to', '过敏原是什么', '不能吃什么会过敏']],
  ['exercise', '用户每周跑步三次', ['我的运动习惯', 'How often do I exercise', '锻炼频率', '跑步安排']],
  ['travel', '用户计划三月去京都旅行', ['我打算去哪里旅游', 'Where do I plan to travel', '旅行计划目的地', '出游安排']],
  ['budget', '本季度项目预算为一百二十万', ['这个季度的预算是多少', 'What is the budget', '项目经费额度', '预算金额']],
  ['meeting', '团队每周三上午十点开例会', ['例会是什么时候', 'When is the weekly meeting', '会议时间安排', '开会时间']],
  ['hobby', '用户爱好摄影', ['我的兴趣是什么', 'What is my hobby', '平时喜欢做什么', '爱好']],
  ['book', '用户最近在读《三体》', ['我最近读的书', 'What book am I reading', '阅读的书籍', '在看什么书']],
  ['music', '用户喜欢听爵士音乐', ['我爱听什么音乐', 'What music do I like', '音乐偏好', '常听的歌曲类型']],
  ['school', '用户毕业于浙江大学', ['我毕业的学校', 'Which university did I graduate from', '母校是哪所大学', '就读的学院']],
  ['family', '用户的母亲住在杭州', ['我母亲住在哪里', 'Where does my mother live', '家人居住城市', '父母住处']],
  ['friend', '用户的好友小明住在北京', ['小明住在哪个城市', 'Where does my friend live', '好友的居住地', '朋友住处']],
  ['house', '用户住在浦东的公寓', ['我的住所是什么样的', 'What kind of home do I live in', '房子类型', '住的公寓在哪里']],
  ['sleep', '用户通常晚上十一点睡觉', ['我的作息时间', 'When do I usually sleep', '睡觉时间', '睡眠习惯']],
  ['tea', '用户下午喝乌龙茶', ['我下午喝什么茶', 'What tea do I drink', '茶饮偏好', '常喝的茶']],
  ['game', '用户喜欢玩原神', ['我爱玩什么游戏', 'What game do I play', '游戏偏好', '常玩的游戏']],
  ['movie', '用户喜欢看科幻电影', ['我爱看什么类型的影片', 'What movies do I like', '电影偏好', '常看的影片类型']],
  ['health', '用户每年做一次体检', ['我的体检频率', 'How often do I get a medical check', '健康检查安排', '看医生频率']],
  ['plugin', 'DSH Go 是宿主适配插件', ['那个宿主插件叫什么', 'What is the host plugin', '适配器插件名称', 'Go 插件是做什么的']],
  ['project', '用户正在开发 UMCM 记忆插件', ['我正在做的项目是什么', 'What project am I developing', '当前工程', '开发的记忆系统叫什么']],
];
const M3_DISTRACTORS = [
  '用户手机壳颜色为蓝色', '用户电脑壁纸为山景', '用户曾去上海出差', '星云科技发布了新产品',
  '架构师会议在周五举行', '咖啡店位于公司楼下', '邻居养了一只狗', '比亚迪发布了新车型',
  'TypeScript 5.9 已发布', 'SQLite 支持 FTS5', 'Node 24 为 LTS 版本', '花生价格上涨',
  '马拉松比赛在周日举行', '京都是旅游城市', '预算会议改期', '会议室在三楼',
  '摄影展在美术馆举办', '三体是科幻小说', '爵士音乐节开幕', '浙江大学位于杭州',
  '杭州天气晴朗', '北京交通繁忙', '浦东新区面积较大', '十一点有会议',
  '乌龙茶产于福建', '原神更新了版本', '科幻电影票房增长', '体检中心周末营业',
  '插件市场有新扩展', '记忆是认知科学概念',
];
const M3_NO_ANSWER = [
  '我护照号码是多少', '我的银行卡密码是什么', '南极科考船名称', '我昨天的股票收益',
  '快递单号是多少', '我的血型是什么', '我小时候的班主任叫什么', '我的车牌号是多少',
  '我家门锁密码', '我的社保账号', '我第一次坐飞机是什么时候', '我的指纹特征',
  '我邻居的电话号码', '我公司保险柜密码', '我未来的彩票号码', '我梦里去了哪里',
  '我同事的工资是多少', '我家猫的体重', '我手机的 IMEI 号', '我电脑的序列号',
  '我银行存款余额', '我驾照扣分情况', '我医保卡号', '我家宽带账号', '我邮箱密码',
  '我身份证号码', '我出生时体重', '我祖父的名字', '我小学同桌是谁', '我第一次恋爱对象',
];
function set215() {
  const splitOf = (id) => {
    const h = createHash('sha256').update(id).digest()[0] % 10;
    return h < 5 ? 'dev' : h < 8 ? 'validation' : 'holdout';
  };
  const facts = [
    ...M3_DOMAINS.map(([key, text]) => [key, text]),
    ...M3_DISTRACTORS.map((text, i) => [`distractor-${i}`, text]),
  ].map(([key, text]) => ({
    key, text, keywords: [], scope: 'global', projectAlias: null, conv: `conv-${key}`,
    eventText: text, occurredMs: NOW - DAY, extraEvents: [],
    evidence: null, authority: null, // 原 s5m3-eval 不覆写 evidence/authority，用各版写入默认值
    updatedMs: NOW - DAY, validFromMs: null, validToMs: null,
  }));
  const queries = [];
  for (const [key, , qs] of M3_DOMAINS) qs.forEach((q, i) => queries.push({ id: `${key}-${i}`, query: q, expect: [key], projectAlias: null, type: 'domain', split: splitOf(`${key}-${i}`) }));
  const LABELS = { phone: '手机', computer: '电脑', city: '居住城市', company: '工作公司', role: '职位', coffee: '咖啡', cat: '宠物猫', car: '汽车', language: '开发语言', database: '数据库', runtime: '运行环境', allergy: '过敏', exercise: '运动', travel: '旅行', budget: '预算', meeting: '例会', hobby: '爱好', book: '在读的书', music: '音乐', school: '毕业学校', family: '母亲住处', friend: '好友住处', house: '住所', sleep: '作息', tea: '茶', game: '游戏', movie: '电影', health: '体检', plugin: '宿主插件', project: '当前项目' };
  for (const [key] of M3_DOMAINS) {
    queries.push(
      { id: `${key}-recall`, query: `还记得我的${LABELS[key]}吗`, expect: [key], projectAlias: null, type: 'recall', split: splitOf(`${key}-recall`) },
      { id: `${key}-prev`, query: `之前说过的${LABELS[key]}是什么`, expect: [key], projectAlias: null, type: 'prev', split: splitOf(`${key}-prev`) },
      { id: `${key}-en`, query: `What did I say about my ${key}`, expect: [key], projectAlias: null, type: 'en', split: splitOf(`${key}-en`) },
    );
  }
  queries.push(
    { id: 'multi-1', query: '我现在用的手机和电脑分别是什么', expect: ['phone', 'computer'], projectAlias: null, type: 'multi_fact', split: splitOf('multi-1') },
    { id: 'multi-2', query: '我住在哪里又在哪个公司工作', expect: ['city', 'company'], projectAlias: null, type: 'multi_fact', split: splitOf('multi-2') },
    { id: 'multi-3', query: '记忆插件用什么运行环境又用什么数据库', expect: ['runtime', 'database'], projectAlias: null, type: 'multi_fact', split: splitOf('multi-3') },
    { id: 'multi-4', query: '我的宠物和爱好分别是什么', expect: ['cat', 'hobby'], projectAlias: null, type: 'multi_fact', split: splitOf('multi-4') },
    { id: 'multi-5', query: '我爱喝什么咖啡又爱听什么音乐', expect: ['coffee', 'music'], projectAlias: null, type: 'multi_fact', split: splitOf('multi-5') },
  );
  M3_NO_ANSWER.forEach((q, i) => queries.push({ id: `noans-${i}`, query: q, expect: [], projectAlias: null, type: 'no_answer', split: splitOf(`noans-${i}`) }));
  // budget=null：复刻 s5m3-eval 原口径（planContext 不传 maxExtraTokens，用各版默认预算，
  // 三版同传参；实际 budget 值逐查询记录）。其余集统一 800（140/21 原口径）。
  return { src: 's5m3-eval', budget: null, noise: null, projects: [], facts, queries };
}

function newSet(split) {
  const d = loadJson(join(HERE, 'retrieval-new.json'));
  const groups = new Map(d.factGroups.map((g) => [g.factGroup, g]));
  const facts = d.facts.filter((f) => f.split === split);
  const projectAliases = dedupe(facts.filter((f) => f.scope.type === 'project').map((f) => f.scope.id));
  return {
    src: 'm31-compare-new', budget: 800, noise: null,
    projects: projectAliases.map((alias) => ({ alias, name: alias })),
    // 语料口径（README 主口径）：该 split 全部 facts；证据事件=事实组 evidence quote；
    // subjectKey=fact id（不注入 subject/attribute 词表），keywords=[]；
    // status confirmed→explicit/user_confirmed，uncertain→tentative/inferred。
    facts: facts.map((f) => {
      const g = groups.get(f.factGroup);
      const ev = g.evidence[0];
      return {
        key: f.id, text: f.text, keywords: [],
        scope: f.scope.type === 'project' ? 'project' : 'global',
        projectAlias: f.scope.type === 'project' ? f.scope.id : null,
        conv: f.scope.type === 'project' ? f.scope.id : 'global',
        eventText: ev.quote, occurredMs: dateMs(ev.observedAt), extraEvents: [],
        evidence: f.status === 'uncertain' ? 'tentative' : 'explicit',
        authority: f.status === 'uncertain' ? 'inferred' : 'user_confirmed',
        updatedMs: dateMs(f.time.observedAt),
        validFromMs: dateMs(f.time.validFrom), validToMs: dateMs(f.time.validTo),
      };
    }),
    // 查询作用域：事实组为 project 时在该 project 上下文提问，否则全局（与 140 集 project 查询同法）。
    queries: d.cases.filter((c) => c.split === split).map((c) => ({
      id: c.id, query: c.query, expect: c.answerFactIds,
      projectAlias: groups.get(c.factGroup).scope.type === 'project' ? groups.get(c.factGroup).scope.id : null,
      type: c.pattern, split: c.split, domain: c.domain, challengeTags: c.challengeTags,
    })),
  };
}

/* ============================ Worker：单树独立进程 ============================ */
function runWorker() {
  const treeRoot = resolve(arg('--tree-root'));
  const treeName = arg('--name');
  const split = arg('--split', 'dev');
  const sets = arg('--sets', '140,21,215,new,merge').split(',').filter(Boolean);
  const outPath = resolve(arg('--out'));
  process.env.UMCM_TIMEZONE = TZ;
  const require = createRequire(join(treeRoot, 'package.json'));
  const load = (p) => require(join(treeRoot, p));
  const helpers = load('dist/tests/helpers.js');
  const { ingestBatch } = load('dist/src/core/ingest.js');
  const { parseBatch } = load('dist/src/contracts/events.js');
  const { applyMemoryUpdate, reindexMemory } = load('dist/src/core/memory.js');
  const { parseMemoryUpdateRequest } = load('dist/src/contracts/memory.js');
  const { applyProjectWrite } = load('dist/src/core/task.js');
  const { parseProjectWriteRequest } = load('dist/src/contracts/task.js');
  const { selectMemories } = load('dist/src/core/retrieve.js');
  const { planContext } = load('dist/src/core/context.js');
  const { parseContextRequest } = load('dist/src/contracts/context.js');
  const { conversationScopeId } = load('dist/src/core/identity.js');
  let retrieveCandidates = null;
  try { ({ retrieveCandidates } = load('dist/src/core/candidates.js')); } catch { /* 能力缺失单独报告 */ }
  let assessFactPair = null;
  try { ({ assessFactPair } = load('dist/src/core/merge.js')); } catch { /* final5 无归并模块 */ }
  const schemaRow = (core) => core.db.get("SELECT value FROM meta WHERE key='schema_version'")?.value ?? null;

  function runRetrievalSet(name, ds) {
    const root = helpers.tempRoot(`umcm-m31cmp-${treeName}-${name}-`);
    const core = helpers.openCore(root);
    try {
      core.store.registerSource({ sourceId: ds.src, host: 'eval', profile: 'eval', version: '1', capabilities: {} });
      const projects = {};
      for (const p of ds.projects) {
        projects[p.alias] = applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
          operationId: `create-${p.alias}`, sourceId: ds.src, action: 'create', name: p.name,
        }), { owner: true, nowMs: NOW - 30 * DAY }).receipt.projectId;
      }
      // 事件：按会话分组、每批≤60；同一事实组多事实共享证据事件文本时各自一条事件
      // （eventKey=fact-<key>），与 140/21/215 原构造一致。
      const eventIds = new Map(); const extraEventIds = new Map(); const byConv = new Map();
      for (const f of ds.facts) {
        if (!byConv.has(f.conv)) byConv.set(f.conv, []);
        byConv.get(f.conv).push({ key: f.key, text: f.eventText, occurredMs: f.occurredMs });
        f.extraEvents.forEach((x, i) => byConv.get(f.conv).push({ key: `${f.key}#extra${i}`, text: x.text, occurredMs: x.occurredMs }));
      }
      for (const [conv, items] of byConv) {
        for (let i = 0; i < items.length; i += 60) {
          const chunk = items.slice(i, i + 60);
          const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(ds.src, conv, chunk.map((it) => helpers.envelope(ds.src, conv, {
            eventKey: `fact-${it.key}`, text: it.text, actor: 'human', occurredAtMs: it.occurredMs,
          })))));
          receipt.committed.forEach((c, idx) => {
            const k = chunk[idx].key;
            if (k.includes('#extra')) extraEventIds.set(k, c.eventId); else eventIds.set(k, c.eventId);
          });
        }
      }
      for (const p of ds.projects) {
        applyProjectWrite(core.db, core.store, parseProjectWriteRequest({
          operationId: `bind-${p.alias}`, sourceId: ds.src, action: 'bind', projectId: projects[p.alias],
          conversation: { sourceId: ds.src, conversationId: p.alias }, userAuthorized: true,
        }), { owner: true, nowMs: NOW - 29 * DAY });
      }
      const memoryIds = new Map();
      for (const f of ds.facts) {
        const eventId = eventIds.get(f.key);
        const quoteOf = (id) => core.db.get('SELECT text FROM events WHERE id=?', id).text;
        const evidenceRefs = [{ eventId, quote: quoteOf(eventId), role: 'direct' }];
        f.extraEvents.forEach((_, i) => {
          const eid = extraEventIds.get(`${f.key}#extra${i}`);
          evidenceRefs.push({ eventId: eid, quote: quoteOf(eid), role: 'support' });
        });
        const out = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
          operationId: `op-${f.key}`, sourceId: ds.src, action: 'create',
          scope: f.scope, scopeId: f.scope === 'project' ? projects[f.projectAlias] : '*',
          subjectKey: f.key, kind: 'fact', text: f.text, keywords: f.keywords,
          evidenceRefs, userAuthorized: true,
        }), { owner: true, nowMs: f.updatedMs });
        if (f.evidence !== null) {
          core.db.run('UPDATE memories SET evidence=?, authority=?, updated_ms=?, valid_from_ms=?, valid_to_ms=? WHERE id=?',
            f.evidence, f.authority, f.updatedMs, f.validFromMs, f.validToMs, out.memoryId);
          reindexMemory(core.db, out.memoryId);
        }
        memoryIds.set(f.key, out.memoryId);
      }
      if (ds.noise) {
        for (let i = 0; i < ds.noise.count; i += 1) {
          applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
            operationId: `noise-${i}`, sourceId: ds.src, action: 'create', scope: 'global', scopeId: '*',
            subjectKey: `noise-${i}`, kind: 'fact', text: ds.noise.template.replace('{i}', String(i)), userAuthorized: true,
          }), { owner: true, nowMs: NOW - 3 * DAY });
        }
      }
      const keyById = new Map([...memoryIds].map(([k, id]) => [id, k]));
      const rows = [];
      for (const q of ds.queries) {
        const projectId = q.projectAlias ? projects[q.projectAlias] : undefined;
        const row = {
          id: q.id, query: q.query, expect: q.expect, type: q.type, split: q.split,
          ...(q.domain ? { domain: q.domain } : {}),
          ...(q.challengeTags ? { challengeTags: q.challengeTags } : {}),
          projectAlias: q.projectAlias,
          candidateKeys: null, candidateDetails: null, rankingKeys: null, rankingDetails: null,
          planKeys: null, planBlocks: null, error: null,
        };
        try {
          if (retrieveCandidates !== null) {
            const t0 = performance.now();
            const res = retrieveCandidates(core.db, {
              text: q.query, nowMs: NOW, intent: 'auto_recall',
              conversationKey: conversationScopeId(ds.src, 'query'),
              ...(projectId !== undefined ? { projectId } : {}),
              maxCandidates: 100, perPathLimit: 100, timeZone: TZ,
            });
            row.candidateMs = performance.now() - t0;
            row.candidateKeys = res.candidates.map((c) => c.row.subject_key);
            row.candidateDetails = res.candidates.map((c) => ({
              key: c.row.subject_key, score: c.score,
              paths: c.explain?.paths ?? null, admission: c.explain?.admission ?? null,
            }));
          }
          const t1 = performance.now();
          const ranked = selectMemories(core.db, {
            store: core.store, userText: q.query, conversationKey: conversationScopeId(ds.src, 'query'),
            visibleMemoryIds: [], nowMs: NOW, maxCandidates: 20, timeZone: TZ,
            ...(projectId !== undefined ? { projectId } : {}),
          });
          row.rankingMs = performance.now() - t1;
          row.rankingKeys = ranked.map((c) => c.row.subject_key);
          row.rankingDetails = ranked.map((c) => ({ key: c.row.subject_key, score: c.score, forced: c.forced ?? null }));
          const t2 = performance.now();
          const plan = planContext(core.db, core.store, parseContextRequest({
            sourceId: ds.src, conversationId: 'query', turnKey: `turn-${name}-${q.id}`,
            requestKey: `req-${name}-${q.id}`, mode: 'tool', userText: q.query,
            ...(ds.budget !== null ? { maxExtraTokens: ds.budget } : {}),
            ...(projectId !== undefined ? { projectId } : {}),
          }), NOW, {});
          row.planMs = performance.now() - t2;
          row.planBlocks = plan.blocks.map((b) => ({ kind: b.kind, refs: b.refs }));
          // 无法映射到事实键的注入（噪声等）以 unmapped:<id> 计入，不排除。
          row.planKeys = plan.blocks.filter((b) => b.kind === 'memory')
            .flatMap((b) => b.refs.map((r) => keyById.get(r.split('@')[0].replace('memory:', '')) ?? `unmapped:${r}`));
          row.estimatedTokens = plan.estimatedTokens; row.budget = plan.budget;
        } catch (e) {
          row.error = String(e?.stack ?? e);
        }
        rows.push(row);
      }
      return {
        set: name, src: ds.src, budgetParam: ds.budget, facts: ds.facts.length,
        noise: ds.noise?.count ?? 0,
        memories: core.db.get('SELECT COUNT(*) n FROM memories').n,
        events: core.db.get('SELECT COUNT(*) n FROM events').n,
        dbSchemaVersion: schemaRow(core),
        summary: summarizeRows(rows),
        bySplit: Object.fromEntries(dedupe(rows.map((r) => r.split)).map((s) => [s, summarizeRows(rows.filter((r) => r.split === s))])),
        rows,
      };
    } finally {
      try { core.close(); } catch { /* ignore */ }
      try { helpers.removeRoot(root); } catch { /* ignore */ }
    }
  }

  function runMergeSet() {
    const d = loadJson(join(HERE, 'merge-new.json'));
    const cases = d.cases.filter((c) => c.split === split);
    if (assessFactPair === null) {
      return { set: 'merge-new', split, cases: cases.length, capabilityMissing: 'dist/src/core/merge.js 不存在（该版本无 assessFactPair 归并判定）', rows: [] };
    }
    const input = (f) => ({
      text: f.text, subjectKey: f.subjectKey, scope: f.scope, scopeId: f.scopeId,
      validFromMs: dateMs(f.validFrom), validToMs: dateMs(f.validTo),
      // S5-M3.1 D06：结构化字段（时间状态/极性/确认状态/来源角色）与文本结构共同判定；
      // 旧树 assessFactPair 忽略未知字段，同条件对照不受影响。
      temporalStatus: f.temporalStatus, polarity: f.polarity, status: f.status, sourceRole: f.sourceRole,
      ...(f.sourceRole === 'correction' ? { correction: true } : {}),
      ...(f.sourceRole === 'derived' ? { derivedFromKnown: true } : {}),
    });
    const rows = cases.map((c) => {
      const a = assessFactPair(input(c.factA), input(c.factB));
      return {
        id: c.id, category: c.category, expectedRelation: c.expectedRelation,
        expectedWriteBehavior: c.expectedWriteBehavior, expectedAutoMergeAllowed: c.expectedAutoMergeAllowed,
        relation: a.relation, decision: a.decision, autoMergeAllowed: a.autoMergeAllowed,
        blockers: a.blockers, similarity: a.similarity,
        relationOk: a.relation === c.expectedRelation,
        wrongAutoMerge: a.autoMergeAllowed && !c.expectedAutoMergeAllowed,
      };
    });
    return {
      set: 'merge-new', split, cases: rows.length,
      summary: {
        denominator: rows.length,
        relationAccuracy: mean(rows.map((r) => (r.relationOk ? 1 : 0))),
        wrongAutoMerge: rows.filter((r) => r.wrongAutoMerge).length,
        autoMergeAllowed: rows.filter((r) => r.autoMergeAllowed).length,
        expectedAutoMergeAllowed: rows.filter((r) => r.expectedAutoMergeAllowed).length,
        identicalRecognized: rows.filter((r) => r.expectedRelation === 'identical' && r.autoMergeAllowed).length,
        identicalDenominator: rows.filter((r) => r.expectedRelation === 'identical').length,
      },
      rows,
    };
  }

  const builders = {
    140: () => runRetrievalSet('140', legacySet('s5m11-evalset.json', 's5m11-eval')),
    21: () => runRetrievalSet('21', legacySet('s5m11-final-evalset.json', 's5m11-final-eval')),
    215: () => runRetrievalSet('215', set215()),
    new: () => runRetrievalSet(`new-${split}`, newSet(split)),
    merge: () => runMergeSet(),
  };
  const results = {};
  for (const s of sets) {
    const t0 = performance.now();
    results[s] = builders[s]();
    results[s].elapsedMs = performance.now() - t0;
    console.error(`[${treeName}] set ${s} done ${Math.round(results[s].elapsedMs)}ms`);
  }
  const extract = loadJson(join(HERE, 'extract-new.json'));
  const output = {
    generatedAt: new Date().toISOString(), tree: treeName, treeRoot, split,
    provisional: treeName === 'm31' && !has('--mark-final'),
    environment: { node: process.version, platform: process.platform, arch: process.arch, now: new Date(NOW).toISOString(), timeZone: TZ, tmpdir: process.env.TMPDIR ?? null },
    params: { candidate: { maxCandidates: 100, perPathLimit: 100 }, ranking: { maxCandidates: 20 }, plan: { mode: 'tool', budgetBySet: { 140: 800, 21: 800, 215: 'default(null)', new: 800 } } },
    capabilities: { retrieveCandidates: retrieveCandidates !== null, assessFactPair: assessFactPair !== null },
    extractNew: {
      status: 'NOT_RUN_MODEL', split,
      cases: extract.cases.filter((c) => c.split === split).length,
      note: '无真实模型，提取质量不运行、不冒充；本框架仅记录规模。',
    },
    results,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify({ tree: treeName, out: outPath }));
}

/* ============================ 父进程：串行三版 + 汇总 ============================ */
function main() {
  const split = arg('--split', 'dev');
  if (!['dev', 'holdout'].includes(split)) throw new Error(`--split must be dev|holdout, got ${split}`);
  const sets = arg('--sets', '140,21,215,new,merge');
  const outDir = resolve(arg('--out-dir', join(M31_ROOT, 'evidence', 'm31-compare')));
  const trees = {
    final5: join(M31_ROOT, 'refs/final5/UMCM_S5_交付包/app'),
    m3orig: join(M31_ROOT, 'refs/m3orig/UMCM_S5_交付包/app'),
    m31: APP,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--tree') {
      const [name, ...rest] = argv[i + 1].split('=');
      trees[name] = resolve(rest.join('='));
    }
  }
  const order = arg('--trees', 'final5,m3orig,m31').split(',').filter(Boolean);
  mkdirSync(outDir, { recursive: true });
  const summary = {
    generatedAt: new Date().toISOString(), split, sets: sets.split(','),
    note: '真实三版本对照：各树独立子进程加载各自 dist；final5_approx 等消融不在此表内，如需消融须另行标注。',
    holdoutDiscipline: split === 'holdout' ? 'holdout 显式运行（冻结后报告用）' : '本次未跑 holdout',
    trees: {},
  };
  for (const name of order) { // 串行：内存紧张，禁止并行
    const root = trees[name];
    if (!root || !existsSync(join(root, 'dist/src/core/retrieve.js'))) throw new Error(`tree ${name} dist missing: ${root}`);
    const before = fingerprint(root);
    const out = join(outDir, `compare-${split}-${name}.json`);
    const startedAt = new Date().toISOString();
    const r = spawnSync(process.execPath, [
      fileURLToPath(import.meta.url), '--worker', '--tree-root', root, '--name', name,
      '--split', split, '--sets', sets, '--out', out, ...(has('--mark-final') ? ['--mark-final'] : []),
    ], { stdio: 'inherit', env: { ...process.env, UMCM_TIMEZONE: TZ } });
    const after = fingerprint(root);
    if (r.status !== 0) throw new Error(`worker ${name} failed status=${r.status}`);
    const raw = loadJson(out);
    const changed = before.distSrcJs.sha256 !== after.distSrcJs.sha256 || before.src?.sha256 !== after.src?.sha256;
    summary.trees[name] = {
      provisional: name === 'm31' && !has('--mark-final'),
      startedAt, finishedAt: new Date().toISOString(),
      fingerprintBefore: before, fingerprintAfter: after, changedDuringRun: changed,
      rawFile: out, capabilities: raw.capabilities, extractNew: raw.extractNew,
      sets: Object.fromEntries(Object.entries(raw.results).map(([k, v]) => [k, {
        facts: v.facts ?? null, cases: v.cases ?? v.summary?.cases ?? null,
        capabilityMissing: v.capabilityMissing ?? null,
        summary: v.summary ?? null, bySplit: v.bySplit ?? null,
      }])),
    };
    console.error(`[${name}] fingerprint dist=${after.distSrcJs.sha256.slice(0, 12)} changedDuringRun=${changed}`);
  }
  const sumJson = join(outDir, `compare-${split}-summary.json`);
  writeFileSync(sumJson, `${JSON.stringify(summary, null, 2)}\n`);
  writeFileSync(join(outDir, `compare-${split}-summary.md`), renderMd(summary));
  console.log(JSON.stringify({ summary: sumJson, outDir }, null, 2));
}

const f4 = (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(4));
function renderMd(s) {
  const lines = [
    `# UMCM M3.1 R01 真实三版本对照（split=${s.split}）`, '',
    `生成：${s.generatedAt}。${s.note} ${s.holdoutDiscipline}。`, '',
    '指标分母：Recall/Precision/MRR/nDCG/Plan覆盖分母=有答案查询数；无答案注入分母=无答案查询数；',
    'Precision@5 分母=实际返回条数(截断5)，固定分母5另见 JSON；无关比例 pooled=无关注入/全部注入（有答案），',
    'meanPerQuery 为 M3 原口径。candidate=候选池(max100)，ranking=selectMemories(max20)，plan=ContextPlan。', '',
  ];
  for (const [name, t] of Object.entries(s.trees)) {
    const fp = t.fingerprintBefore; // worker 启动时加载的 dist；after 仅用于检测并行修改
    lines.push(`## ${name}${t.provisional ? '（provisional，施工中，冻结后须重跑）' : ''}`, '',
      `- package=${fp.packageVersion} distProductVersion=${fp.distProductVersion} schema=${fp.schemaVersion} entry=${fp.entry}`,
      `- src sha256=${fp.src?.sha256} (${fp.src?.files} files, maxMtime ${fp.src?.maxMtime})`,
      `- dist/src sha256=${fp.distSrcJs.sha256} (${fp.distSrcJs.files} files, maxMtime ${fp.distSrcJs.maxMtime})`,
      `- migrations sha256=${fp.migrations?.sha256}; capabilities=${JSON.stringify(fp.capabilities)}; changedDuringRun=${t.changedDuringRun}` +
      (t.changedDuringRun ? `（运行中树被并行修改：结束时 src=${t.fingerprintAfter.src?.sha256} dist=${t.fingerprintAfter.distSrcJs.sha256}；本表数字对应运行前/加载时指纹，须冻结后重跑）` : ''),
      `- 逐查询原始结果：${t.rawFile}`, '');
    for (const setName of ['140', '21', '215', 'new', 'merge'].filter((k) => k in t.sets)) {
      const v = t.sets[setName];
      if (v.capabilityMissing) { lines.push(`### set ${setName}：能力缺失 — ${v.capabilityMissing}（cases=${v.cases}）`, ''); continue; }
      if (setName === 'merge') {
        const m = v.summary;
        lines.push(`### merge-new (${s.split})`, '',
          `| cases | relationAcc | wrongAutoMerge | autoMerge | identical识别 |`,
          `|---|---|---|---|---|`,
          `| ${m.denominator} | ${f4(m.relationAccuracy)} | ${m.wrongAutoMerge} | ${m.autoMergeAllowed}/${m.expectedAutoMergeAllowed} | ${m.identicalRecognized}/${m.identicalDenominator} |`, '');
        continue;
      }
      const m = v.summary;
      lines.push(`### set ${setName}（facts=${v.facts}，有答案=${m.denominatorAnswered}，无答案=${m.denominatorNoAnswer}，多事实=${m.denominatorMultiFact}，errors=${m.errors}）`, '',
        '| layer | Any@1 | Any@3 | Any@5 | All@5 | P@5 | MRR | nDCG@5 | coverage | meanReturned |',
        '|---|---|---|---|---|---|---|---|---|---|');
      for (const layer of ['candidate', 'ranking', 'plan']) {
        const x = m[layer];
        lines.push(`| ${layer} | ${f4(x.recallAnyAt1)} | ${f4(x.recallAnyAt3)} | ${f4(x.recallAnyAt5)} | ${f4(x.recallAllAt5)} | ${f4(x.precisionAt5)} | ${f4(x.mrr)} | ${f4(x.ndcgAt5)} | ${f4(x.coverage)} | ${f4(x.meanReturned)} |`);
      }
      lines.push('',
        `- ContextPlan：coverage=${f4(m.contextPlan.coverage)} any=${f4(m.contextPlan.anyCoverage)} all=${f4(m.contextPlan.allCoverage)}；注入=${m.contextPlan.injectedMemoryRefsAnswered} 相关=${m.contextPlan.relevantMemoryRefsAnswered}；无关比例 pooled=${f4(m.contextPlan.irrelevantRatioPooled)} meanPerQuery=${f4(m.contextPlan.irrelevantRatioMeanPerQuery)}`,
        `- 多事实（分母=${m.multiFact.denominator}）：ranking All@5=${f4(m.multiFact.rankingRecallAllAt5)} candidate All@5=${f4(m.multiFact.candidateRecallAllAt5)} planCoverage=${f4(m.multiFact.planCoverage)} planAll=${f4(m.multiFact.planAllCoverage)}`,
        `- 无答案注入（分母=${m.noAnswer.denominator}）：candidate=${f4(m.noAnswer.candidateInjectionRate)} ranking=${f4(m.noAnswer.rankingInjectionRate)} plan=${f4(m.noAnswer.planInjectionRate)}（plan注入refs=${m.noAnswer.planInjectedRefs}）`, '');
    }
    lines.push(`- extract-new：${t.extractNew.status}（${s.split} cases=${t.extractNew.cases}，无真实模型不运行）`, '');
  }
  return `${lines.join('\n')}\n`;
}

if (has('--worker')) runWorker();
else if (has('--render-only')) {
  const sumJson = resolve(arg('--summary'));
  writeFileSync(sumJson.replace(/\.json$/, '.md'), renderMd(loadJson(sumJson)));
  console.log(JSON.stringify({ rendered: sumJson.replace(/\.json$/, '.md') }));
} else main();
