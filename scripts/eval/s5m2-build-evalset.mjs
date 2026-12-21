#!/usr/bin/env node
// S5-M2 Q02/Q03：生成固定评测集（完全确定性，无随机数）。
// 用法：node scripts/eval/s5m2-build-evalset.mjs --out scripts/eval/s5m2-evalset.json
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const out = argv[argv.indexOf('--out') + 1] ?? join(here, 's5m2-evalset.json');

const NOW = '2026-12-13T12:00:00+08:00';

// 36 条事实：覆盖四种时间形态（长期有效 / 已过期 / 未来生效 / 有界现行）。
const TOPICS = [
  ['city', '我住在上海', ['居住', '城市']],
  ['company', '我在星云科技工作', ['工作', '公司']],
  ['role', '我担任后端架构师', ['职位', '角色']],
  ['coffee', '我每天早上喝美式咖啡', ['咖啡', '偏好']],
  ['trip', '我计划三月去京都旅行', ['旅行', '计划']],
  ['device', '我主力手机是 Vivo V2505A', ['设备', '手机']],
  ['meeting', '我们每周三上午十点开例会', ['会议', '例会']],
  ['budget', '本季度预算是一百二十万', ['预算', '季度']],
  ['language', '我主要使用 TypeScript 开发', ['语言', '开发']],
  ['pet', '我养了一只叫团子的猫', ['宠物', '猫']],
  ['editor', '我习惯用 Neovim 写代码', ['编辑器', '工具']],
  ['sport', '我每周二晚上打羽毛球', ['运动', '羽毛球']],
  ['city2', '我老家在成都', ['老家', '城市']],
  ['team', '我们团队有六个人', ['团队', '人数']],
  ['server', '生产服务器部署在东京机房', ['服务器', '部署']],
  ['backup', '备份策略是每日全量加增量', ['备份', '策略']],
  ['deadline', '交付截止日期是十二月三十一日', ['截止', '交付']],
  ['database', '主数据库使用 SQLite 单进程', ['数据库', '存储']],
  ['review', '代码评审至少需要两个人', ['评审', '流程']],
  ['salary', '我的期望薪资是每月四万', ['薪资', '期望']],
  ['vendor', '我们采购了青云的云服务', ['采购', '供应商']],
  ['license', '产品采用商业授权许可', ['授权', '许可']],
  ['train', '我通勤坐地铁二号线', ['通勤', '地铁']],
  ['gym', '我办了健身房的年卡', ['健身', '年卡']],
  ['book', '我在读《数据密集型应用系统设计》', ['阅读', '书籍']],
  ['music', '我写代码时听爵士乐', ['音乐', '习惯']],
  ['phone', '我工作手机号是尾号 8821', ['手机号', '联系方式']],
  ['holiday', '我去年在冰岛度过假期', ['假期', '旅行']],
  ['framework', '前端使用 React 框架', ['前端', '框架']],
  ['monitor', '监控告警走企业微信', ['监控', '告警']],
  ['oncall', '我负责周一到周三的值班', ['值班', '排班']],
  ['deploy', '发布窗口固定在周四晚上', ['发布', '窗口']],
  ['kpi', '我的季度目标是零故障', ['目标', '季度']],
  ['mentor', '我的导师是李老师', ['导师', '同事']],
  ['chair', '我坐人体工学椅', ['办公', '座椅']],
  ['browser', '我主要用 Firefox 浏览网页', ['浏览器', '工具']],
];

// 时间形态：[validFrom, validTo, 类别]
const SHAPES = [
  [null, null, 'always'],
  ['2026-01-01T00:00:00+08:00', null, 'always'],
  ['2025-06-01T00:00:00+08:00', '2026-06-01T00:00:00+08:00', 'expired'],
  ['2026-07-01T00:00:00+08:00', '2026-09-01T00:00:00+08:00', 'expired'],
  ['2027-03-01T00:00:00+08:00', null, 'future'],
  ['2027-01-01T00:00:00+08:00', '2027-12-31T00:00:00+08:00', 'future'],
  ['2026-09-01T00:00:00+08:00', '2027-09-01T00:00:00+08:00', 'bounded'],
  [null, '2026-10-01T00:00:00+08:00', 'expired'],
];

const facts = TOPICS.map(([key, text, keywords], i) => {
  const [validFromMs, validToMs, shape] = SHAPES[i % SHAPES.length];
  return {
    key,
    text,
    keywords,
    scope: 'global',
    scopeId: '*',
    shape,
    validFromMs,
    validToMs,
    createdMs: '2026-12-01T10:00:00+08:00',
    eventText: `${text}（原始对话记录）`,
    occurredAtMs: validFromMs ?? '2026-11-20T09:00:00+08:00',
  };
});

const byKey = new Map(facts.map((f) => [f.key, f]));
const isValidNow = (f) =>
  (f.validFromMs === null || Date.parse(f.validFromMs) <= Date.parse(NOW)) &&
  (f.validToMs === null || Date.parse(f.validToMs) > Date.parse(NOW));

const queries = [];
let qn = 0;
for (const f of facts) {
  const expectValid = isValidNow(f) ? [f.key] : [];
  const expectInvalid = isValidNow(f) ? [] : [f.key];
  // 直接查询
  queries.push({
    id: `q${String(++qn).padStart(3, '0')}`,
    group: 'current',
    type: `shape:${f.shape}`,
    // 直接查询不得与记忆正文逐字相同：冻结规则「与当轮用户原文相同不重复注入」会抑制它。
    query: `${f.text}，帮我确认一下`,
    expectValid,
    expectInvalid,
  });
  // 关键词查询
  queries.push({
    id: `q${String(++qn).padStart(3, '0')}`,
    group: 'current',
    type: `shape:${f.shape}`,
    query: `${f.keywords[0]}相关：${f.text}`,
    expectValid,
    expectInvalid,
  });
}

// 8 条时间解析/无答案查询（T07 覆盖面）
const specials = [
  ['2026年11月12日至15日的记录', 'range'],
  ['2026年11月123日的记录', 'invalid'],
  ['2026年12月31日至1月2日的记录', 'range'],
  ['2026-11-12 至 2026-11-15 的记录', 'range'],
  ['最近 7 天的记录', 'relative'],
  ['今年 2 月的记录', 'month'],
  ['什么时候都行', 'ambiguous'],
  ['我的护照号码是多少', 'no-answer'],
];
for (const [query, type] of specials) {
  queries.push({
    id: `q${String(++qn).padStart(3, '0')}`,
    group: 'current',
    type: `temporal:${type}`,
    query,
    expectValid: [],
    expectInvalid: [],
    noAnswer: true,
  });
}

// Q03：40 个生命周期与证据治理场景（M2 机制；基线树按能力缺失如实记录）。
const scenarioTopics = facts.slice(0, 6).map((f) => f.key);
const scenarios = [];
let sn = 0;
const push = (kind, key, extra) =>
  scenarios.push({ id: `s${String(++sn).padStart(3, '0')}`, kind, key, ...extra });

for (const key of scenarioTopics) {
  push('historical-write', key, { expect: 'historical' });
  push('conflict-identity', key, { expect: 'stable-conflict-key' });
  push('out-of-order-import', key, { expect: 'historical' });
  push('independent-evidence', key, { expect: 'independent=1,duplicate=1' });
  push('evidence-revoke-demotion', key, { expect: 'review' });
  push('as-of-read', key, { expect: 'as-of-fact-time' });
}
for (const key of scenarioTopics.slice(0, 4)) {
  push('extraction-context-time', key, { expect: 'dual-time-fields' });
}

// Q02 历史时点（as-of）查询：仅 M2 具备能力，基线如实记为能力缺失。
const asOfQueries = facts.slice(0, 12).map((f, i) => {
  const at = f.validFromMs ?? '2026-01-01T00:00:00+08:00';
  return {
    id: `a${String(i + 1).padStart(3, '0')}`,
    group: 'asof',
    type: `asof:${f.shape}`,
    key: f.key,
    asOfMs: at,
    recordedAsOfMs: '2026-12-13T12:00:00+08:00',
    expectValid: [f.key],
  };
});

const set = {
  version: 's5m2-1',
  now: NOW,
  sourceId: 's5m2-eval',
  facts,
  queries,
  asOfQueries,
  scenarios,
  counts: { facts: facts.length, queries: queries.length, asOfQueries: asOfQueries.length, scenarios: scenarios.length },
};
writeFileSync(out, `${JSON.stringify(set, null, 2)}\n`, 'utf8');
process.stdout.write(`${out} facts=${facts.length} queries=${queries.length} asof=${asOfQueries.length} scenarios=${scenarios.length}\n`);
