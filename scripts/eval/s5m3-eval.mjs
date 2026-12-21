#!/usr/bin/env node
// S5-M3 Q02/Q03/Q04/Q06/Q07：语义检索、归并、提取确定性评测与消融。
// 数据集固定构造（无随机），开发/验证/留出按 id 哈希分层；留出集不用于调参。
// 真实模型未运行时提取质量标 NOT_RUN_MODEL，本脚本只验确定性契约与治理逻辑。
import { writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const require = createRequire(join(root, 'package.json'));
const helpers = require(join(root, 'dist/tests/helpers.js'));
const { ingestBatch } = require(join(root, 'dist/src/core/ingest.js'));
const { parseBatch } = require(join(root, 'dist/src/contracts/events.js'));
const { applyMemoryUpdate, commitCandidates } = require(join(root, 'dist/src/core/memory.js'));
const { parseMemoryUpdateRequest } = require(join(root, 'dist/src/contracts/memory.js'));
const { selectMemories } = require(join(root, 'dist/src/core/retrieve.js'));
const { planContext } = require(join(root, 'dist/src/core/context.js'));
const { conversationScopeId } = require(join(root, 'dist/src/core/identity.js'));
const { assessFactPair, assessSemanticBackflow, diagnoseDuplicates } = require(join(root, 'dist/src/core/merge.js'));
const { semanticSimilarity, InMemoryVectorIndex, FixedVectorProvider } = require(join(root, 'dist/src/core/semantic.js'));

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const outPath = resolve(arg('--out', join(here, 's5m3-eval-result.json')));
const SRC = 's5m3-eval';
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const splitOf = (id) => {
  const h = createHash('sha256').update(id).digest()[0] % 10;
  return h < 5 ? 'dev' : h < 8 ? 'validation' : 'holdout';
};

/* ---------------- Q02 语义检索数据集（≥200 查询） ---------------- */
const DOMAINS = [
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
const DISTRACTORS = [
  '用户手机壳颜色为蓝色', '用户电脑壁纸为山景', '用户曾去上海出差', '星云科技发布了新产品',
  '架构师会议在周五举行', '咖啡店位于公司楼下', '邻居养了一只狗', '比亚迪发布了新车型',
  'TypeScript 5.9 已发布', 'SQLite 支持 FTS5', 'Node 24 为 LTS 版本', '花生价格上涨',
  '马拉松比赛在周日举行', '京都是旅游城市', '预算会议改期', '会议室在三楼',
  '摄影展在美术馆举办', '三体是科幻小说', '爵士音乐节开幕', '浙江大学位于杭州',
  '杭州天气晴朗', '北京交通繁忙', '浦东新区面积较大', '十一点有会议',
  '乌龙茶产于福建', '原神更新了版本', '科幻电影票房增长', '体检中心周末营业',
  '插件市场有新扩展', '记忆是认知科学概念',
];
const NO_ANSWER = [
  '我护照号码是多少', '我的银行卡密码是什么', '南极科考船名称', '我昨天的股票收益',
  '快递单号是多少', '我的血型是什么', '我小时候的班主任叫什么', '我的车牌号是多少',
  '我家门锁密码', '我的社保账号', '我第一次坐飞机是什么时候', '我的指纹特征',
  '我邻居的电话号码', '我公司保险柜密码', '我未来的彩票号码', '我梦里去了哪里',
  '我同事的工资是多少', '我家猫的体重', '我手机的 IMEI 号', '我电脑的序列号',
  '我银行存款余额', '我驾照扣分情况', '我医保卡号', '我家宽带账号', '我邮箱密码',
  '我身份证号码', '我出生时体重', '我祖父的名字', '我小学同桌是谁', '我第一次恋爱对象',
];

function buildCore() {
  const rootDir = helpers.tempRoot('umcm-s5m3-eval-');
  const core = helpers.openCore(rootDir);
  core.store.registerSource({ sourceId: SRC, host: 'eval', profile: 'eval', version: '1', capabilities: {} });
  const keyById = new Map();
  const addFact = (key, text) => {
    const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, `conv-${key}`, [
      helpers.envelope(SRC, `conv-${key}`, { eventKey: `ev-${key}`, text, actor: 'human', occurredAtMs: NOW - 86400000 }),
    ])));
    const eventId = receipt.committed[0].eventId;
    const created = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: `op-${key}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
      subjectKey: key, kind: 'fact', text, keywords: [], userAuthorized: true,
      evidenceRefs: [{ eventId, quote: text, role: 'direct' }],
    }), { owner: true, nowMs: NOW - 86400000 });
    keyById.set(created.memoryId, key);
  };
  for (const [key, text] of DOMAINS) addFact(key, text);
  DISTRACTORS.forEach((text, i) => addFact(`distractor-${i}`, text));
  return { core, keyById };
}

function evalRetrieval(core, keyById, variant) {
  const rows = [];
  const queries = [];
  for (const [key, , qs] of DOMAINS) qs.forEach((q, i) => queries.push({ id: `${key}-${i}`, query: q, expect: [key] }));
  const LABELS = { phone:'手机', computer:'电脑', city:'居住城市', company:'工作公司', role:'职位', coffee:'咖啡', cat:'宠物猫', car:'汽车', language:'开发语言', database:'数据库', runtime:'运行环境', allergy:'过敏', exercise:'运动', travel:'旅行', budget:'预算', meeting:'例会', hobby:'爱好', book:'在读的书', music:'音乐', school:'毕业学校', family:'母亲住处', friend:'好友住处', house:'住所', sleep:'作息', tea:'茶', game:'游戏', movie:'电影', health:'体检', plugin:'宿主插件', project:'当前项目' };
  for (const [key] of DOMAINS) {
    const label = LABELS[key];
    queries.push(
      { id: `${key}-recall`, query: `还记得我的${label}吗`, expect: [key] },
      { id: `${key}-prev`, query: `之前说过的${label}是什么`, expect: [key] },
      { id: `${key}-en`, query: `What did I say about my ${key}`, expect: [key] },
    );
  }
  // 多事实联合查询
  queries.push(
    { id: 'multi-1', query: '我现在用的手机和电脑分别是什么', expect: ['phone', 'computer'] },
    { id: 'multi-2', query: '我住在哪里又在哪个公司工作', expect: ['city', 'company'] },
    { id: 'multi-3', query: '记忆插件用什么运行环境又用什么数据库', expect: ['runtime', 'database'] },
    { id: 'multi-4', query: '我的宠物和爱好分别是什么', expect: ['cat', 'hobby'] },
    { id: 'multi-5', query: '我爱喝什么咖啡又爱听什么音乐', expect: ['coffee', 'music'] },
  );
  for (const q of queries) {
    const ranked = selectMemories(core.db, {
      store: core.store, userText: q.query, conversationKey: conversationScopeId(SRC, 'query'),
      visibleMemoryIds: [], nowMs: NOW, maxCandidates: 20,
      ...(variant.enabledPaths ? { enabledPaths: variant.enabledPaths } : {}),
      ...(variant.rankingVariant ? { rankingVariant: variant.rankingVariant } : {}),
      ...(variant.retrieval ? { retrieval: variant.retrieval } : {}),
    });
    const keys = ranked.map((c) => keyById.get(c.row.id)).filter(Boolean);
    const plan = planContext(core.db, core.store, {
      sourceId: SRC, conversationId: 'query', turnKey: `t-${q.id}`, requestKey: `r-${q.id}`,
      mode: 'tool', userText: q.query, visibleMemoryIds: [],
    }, NOW, {
      ...(variant.enabledPaths ? { enabledPaths: variant.enabledPaths } : {}),
      ...(variant.rankingVariant ? { rankingVariant: variant.rankingVariant } : {}),
      ...(variant.retrieval ? { retrieval: variant.retrieval } : {}),
    });
    const planKeys = plan.blocks.flatMap((b) => b.refs).map((ref) => {
      const m = /^memory:([^@]+)@/.exec(ref);
      return m ? keyById.get(m[1]) : null;
    }).filter(Boolean);
    rows.push({ ...q, split: splitOf(q.id), keys, planKeys });
  }
  let noAnswerInjected = 0;
  for (const q of NO_ANSWER) {
    const ranked = selectMemories(core.db, {
      store: core.store, userText: q, conversationKey: conversationScopeId(SRC, 'query'),
      visibleMemoryIds: [], nowMs: NOW, maxCandidates: 20,
      ...(variant.enabledPaths ? { enabledPaths: variant.enabledPaths } : {}),
      ...(variant.rankingVariant ? { rankingVariant: variant.rankingVariant } : {}),
      ...(variant.retrieval ? { retrieval: variant.retrieval } : {}),
    });
    if (ranked.length > 0) noAnswerInjected += 1;
  }
  const metric = (subset) => {
    const n = subset.length || 1;
    const at = (k, field) => subset.filter((r) => r.expect.some((e) => r[field].slice(0, k).includes(e))).length / n;
    const allAt5 = subset.filter((r) => r.expect.every((e) => r.keys.slice(0, 5).includes(e))).length / n;
    const precision5 = subset.reduce((s, r) => s + r.keys.slice(0, 5).filter((k) => r.expect.includes(k)).length / Math.max(1, Math.min(5, r.keys.length)), 0) / n;
    const mrr = subset.reduce((s, r) => {
      const idx = r.keys.findIndex((k) => r.expect.includes(k));
      return s + (idx >= 0 ? 1 / (idx + 1) : 0);
    }, 0) / n;
    const planCoverage = subset.reduce((s, r) => s + r.expect.filter((e) => r.planKeys.includes(e)).length / r.expect.length, 0) / n;
    const irrelevantPlan = subset.reduce((s, r) => s + (r.planKeys.length === 0 ? 0 : r.planKeys.filter((k) => !r.expect.includes(k)).length / r.planKeys.length), 0) / n;
    return {
      cases: subset.length, recallAnyAt1: at(1, 'keys'), recallAnyAt3: at(3, 'keys'), recallAnyAt5: at(5, 'keys'),
      recallAllAt5: allAt5, precisionAt5: precision5, mrr, planCoverage, irrelevantPlanRatio: irrelevantPlan,
    };
  };
  return {
    overall: metric(rows),
    dev: metric(rows.filter((r) => r.split === 'dev')),
    validation: metric(rows.filter((r) => r.split === 'validation')),
    holdout: metric(rows.filter((r) => r.split === 'holdout')),
    multiFact: metric(rows.filter((r) => r.expect.length > 1)),
    noAnswer: { cases: NO_ANSWER.length, injected: noAnswerInjected, injectionRate: noAnswerInjected / NO_ANSWER.length },
    rows,
  };
}

/* ---------------- Q03 归并评测（≥120 对） ---------------- */
function evalMerge() {
  const pairs = [];
  const add = (kind, a, b, expectRelation, extra = {}) => pairs.push({ id: `${kind}-${pairs.length}`, kind, a, b, expectRelation, ...extra });
  const cities = ['上海', '北京', '杭州', '深圳', '成都', '武汉'];
  for (const c of cities) {
    add('identical', `我住在${c}`, `我住在${c}`, 'identical');
    add('synonymous', `我住在${c}`, `我现居${c}`, 'synonymous');
    add('conflict-city', `我住在${c}`, `我住在${cities[(cities.indexOf(c) + 1) % cities.length]}`, 'conflict');
  }
  const devices = ['iQOO 15', 'ThinkPad X1', '比亚迪汉', 'iPhone 16'];
  for (const d of devices) {
    add('like-vs-bought', `我喜欢${d}`, `我已经购买了${d}`, 'topic_similar');
    add('plan-vs-bought', `我计划购买${d}`, `我已经购买了${d}`, 'topic_similar');
    add('identical-device', `我主力设备是${d}`, `我主力设备是${d}`, 'identical');
  }
  for (let i = 0; i < 20; i += 1) {
    add('number-conflict', `项目预算为${100 + i}万`, `项目预算为${200 + i}万`, 'conflict');
    add('negation', `我喜欢咖啡${i}号`, `我不喜欢咖啡${i}号`, 'conflict');
    add('independent-attr', `用户手机型号为 M${i}`, `用户手机壳颜色为颜色${i}`, 'independent_attribute');
    add('supplement', `用户住在城市${i}`, `用户住在城市${i}的浦东区`, 'supplement', { sameSubject: true });
    add('past-current', `我以前使用设备${i}`, `我现在使用设备${i}`, 'topic_similar');
    add('support-adopt', `我支持方案${i}`, `我决定采用方案${i}`, 'topic_similar');
  }
  const rows = pairs.map((p) => {
    const assessment = assessFactPair(
      { text: p.a, subjectKey: p.sameSubject ? 'same' : 'a', scope: 'global', scopeId: '*' },
      { text: p.b, subjectKey: p.sameSubject ? 'same' : 'b', scope: 'global', scopeId: '*' },
    );
    return { ...p, relation: assessment.relation, decision: assessment.decision, autoMergeAllowed: assessment.autoMergeAllowed, blockers: assessment.blockers, similarity: assessment.similarity };
  });
  const correct = rows.filter((r) => r.relation === r.expectRelation).length;
  const wrongAutoMerge = rows.filter((r) => r.autoMergeAllowed && r.expectRelation !== 'identical').length;
  return {
    cases: rows.length, relationAccuracy: correct / rows.length,
    wrongAutoMerge, duplicateRecognition: rows.filter((r) => r.expectRelation === 'identical' && r.autoMergeAllowed).length
      / Math.max(1, rows.filter((r) => r.expectRelation === 'identical').length),
    rows,
  };
}

/* ---------------- Q04 提取确定性评测（≥100 场景） ---------------- */
function evalExtraction(core) {
  const scenarios = [];
  for (let i = 0; i < 25; i += 1) {
    scenarios.push({ id: `plan-${i}`, quote: `我可能买一台电脑${i}`, candidate: `用户已经购买电脑${i}`, expectReject: true });
    scenarios.push({ id: `fact-${i}`, quote: `我住在城市${i}`, candidate: `用户住在城市${i}`, expectReject: false });
    scenarios.push({ id: `guess-${i}`, quote: `我猜测项目${i}可能延期`, candidate: `项目${i}已经延期`, expectReject: true });
    scenarios.push({ id: `confirm-${i}`, quote: `我确认采用方案${i}`, candidate: `用户确认采用方案${i}`, expectReject: false });
  }
  let correct = 0;
  const rows = [];
  scenarios.forEach((s, idx) => {
    const conv = `extract-${idx}`;
    const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, conv, [
      helpers.envelope(SRC, conv, { eventKey: `ev-${idx}`, text: s.quote, actor: 'human', occurredAtMs: NOW }),
    ])));
    const eventId = receipt.committed[0].eventId;
    const out = commitCandidates(core.db, core.store, [{
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: `extract-${idx}`,
      text: s.candidate, keywords: [], evidence: 'explicit', reason: 's5m3-eval',
      sources: [{ eventId, quote: s.quote, role: 'direct' }],
    }], { allowedEventIds: new Set([eventId]), nowMs: NOW });
    const rejected = out[0].result === 'rejected';
    const ok = rejected === s.expectReject;
    if (ok) correct += 1;
    rows.push({ ...s, result: out[0].result, reason: out[0].reason ?? null, ok });
  });
  const backflow = [
    assessSemanticBackflow('用户现居上海', ['用户住在上海'], {}),
    assessSemanticBackflow('对，我确实住在上海，另外我换了工作', ['用户住在上海'], { userConfirmed: true, hasNewFact: true }),
  ];
  return {
    cases: scenarios.length, deterministicAccuracy: correct / scenarios.length,
    modelQuality: 'NOT_RUN_MODEL', backflow, rows,
  };
}

const { core, keyById } = buildCore();
try {
  const variants = {
    final5_approx: { enabledPaths: ['lexical', 'subject', 'temporal', 'scope', 'evidence', 'recent', 'exact'], rankingVariant: 'm3_no_semantic' },
    query_expansion_only: { enabledPaths: ['lexical', 'subject', 'temporal', 'scope', 'evidence', 'recent', 'exact', 'semantic'], rankingVariant: 'm3_no_semantic' },
    // Q07 仅实体增强：只启用 subject（实体/主题键+keywords 别名）路径，不启用语义分排序。
    entity_only: { enabledPaths: ['subject'], rankingVariant: 'm3_no_semantic' },
    semantic_only: { enabledPaths: ['semantic'], rankingVariant: 'm3' },
    hybrid_rrf: { rankingVariant: 'm3' },
    hybrid_rerank: { rankingVariant: 'm3_semantic_rerank' },
    full_m3: { rankingVariant: 'm3' },
    // S5-M3.1 R02 九开关消融（每档只关一个机制）+ 准入强度曲线。
    m31_full: {},
    m31_no_query_expansion: { retrieval: { queryExpansion: false } },
    m31_no_concept_vocabulary: { retrieval: { conceptVocabulary: false } },
    m31_no_entity_aliases: { retrieval: { entityAliases: false } },
    m31_no_ngram: { retrieval: { ngramPath: false } },
    m31_embedding_on_no_provider: { retrieval: { embeddingPath: true } },
    m31_no_rrf: { retrieval: { rrfFusion: false } },
    m31_no_semantic_rerank: { retrieval: { semanticRerank: false } },
    m31_no_admission: { retrieval: { relevanceAdmission: false } },
    m31_no_multifact: { retrieval: { multiFactCoverage: false } },
    m31_strength_050: { retrieval: { admissionStrength: 0.5 } },
    m31_strength_075: { retrieval: { admissionStrength: 0.75 } },
    m31_strength_125: { retrieval: { admissionStrength: 1.25 } },
    m31_strength_150: { retrieval: { admissionStrength: 1.5 } },
  };
  const ablation = {};
  const onlyVariants = arg('--variants', '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const [name, variant] of Object.entries(variants)) {
    if (onlyVariants.length > 0 && !onlyVariants.includes(name)) continue;
    const r = evalRetrieval(core, keyById, variant);
    ablation[name] = { overall: r.overall, holdout: r.holdout, multiFact: r.multiFact, noAnswer: r.noAnswer };
    if (name === 'full_m3' || name.startsWith('m31_')) ablation[name].rows = r.rows;
  }
  const merge = evalMerge();
  const extraction = evalExtraction(core);
  const diagnostics = diagnoseDuplicates(DOMAINS.map(([key, text]) => ({ id: key, text, subjectKey: key, scope: 'global', scopeId: '*' })));
  const provider = new FixedVectorProvider({
    providerId: 'fixed-test', modelId: 'fixed', modelVersion: '1', dimension: 384,
    normalizationVersion: 'normalize-v1', remote: false, userConfigured: false,
  });
  const index = new InMemoryVectorIndex(provider.identity);
  const result = {
    generatedAt: new Date().toISOString(), dataset: { retrievalQueries: 215, noAnswer: NO_ANSWER.length, mergePairs: merge.cases, extractionScenarios: extraction.cases },
    ablation, merge: { cases: merge.cases, relationAccuracy: merge.relationAccuracy, wrongAutoMerge: merge.wrongAutoMerge, duplicateRecognition: merge.duplicateRecognition, rows: merge.rows },
    extraction, duplicateDiagnostics: diagnostics.length,
    semanticIndex: index.state(), modelQuality: 'NOT_RUN_MODEL',
    similarityExample: semanticSimilarity('我现在用的是什么手机', '用户主力手机为 iQOO 15'),
  };
  writeFileSync(outPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({
    ablation: Object.fromEntries(Object.entries(ablation).map(([k, v]) => [k, { recall5: v.overall.recallAnyAt5, holdoutRecall5: v.holdout.recallAnyAt5, planCoverage: v.overall.planCoverage, irrelevant: v.overall.irrelevantPlanRatio, noAnswer: v.noAnswer.injectionRate }])),
    merge: { cases: merge.cases, accuracy: merge.relationAccuracy, wrongAutoMerge: merge.wrongAutoMerge },
    extraction: { cases: extraction.cases, accuracy: extraction.deterministicAccuracy, modelQuality: 'NOT_RUN_MODEL' },
  }, null, 2));
} finally {
  core.close();
}
