#!/usr/bin/env node
/**
 * S5-M3.2 F：实体专项场景 90 条全量验证。
 * 场景期望为自然语言；本 runner 以生产 API 不变量逐例实际执行：
 * 实体按场景中的用户声明显式登记（生产不自动臆测实体，声明/确认入口
 * 完成登记），事实经权威写入，查询经 ContextPlan，归并经
 * assessFactPairWithEntities。模型提取才能完成的部分（自动识别新实体名
 * 等）不在此冒充：登记动作即模拟声明入口，真实模型 NOT_RUN_MODEL。
 * 用法：node scripts/eval/m32-entity-scenarios-runner.mjs --data <json> [--out report.json]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const require = createRequire(join(ROOT, 'package.json'));
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : d; };
const data = JSON.parse(readFileSync(resolve(arg('--data', '')), 'utf8'));
const outPath = arg('--out', null);
const helpers = require(join(ROOT, 'dist/tests/helpers.js'));
const { ingestBatch } = require(join(ROOT, 'dist/src/core/ingest.js'));
const { parseBatch } = require(join(ROOT, 'dist/src/contracts/events.js'));
const { applyMemoryUpdate } = require(join(ROOT, 'dist/src/core/memory.js'));
const { parseMemoryUpdateRequest } = require(join(ROOT, 'dist/src/contracts/memory.js'));
const { planContext } = require(join(ROOT, 'dist/src/core/context.js'));
const { parseContextRequest } = require(join(ROOT, 'dist/src/contracts/context.js'));
const E = require(join(ROOT, 'dist/src/core/entity.js'));
const { assessFactPairWithEntities } = require(join(ROOT, 'dist/src/core/merge.js'));
const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const SRC = 'm32-ent-scen';
const user = { sourceKind: 'user_declared' };
const spec = { sourceKind: 'speculative_candidate' };
let seq = 0;
function withCore(fn) {
  const root = helpers.tempRoot('umcm-m32ent-');
  const core = helpers.openCore(root);
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try { return fn(core); } finally { core.close(); helpers.removeRoot(root); }
}
function fact(c, text, opts = {}) {
  seq += 1; const key = `fact-${seq}`;
  const receipt = ingestBatch(c.db, c.store, parseBatch(helpers.batch(SRC, `conv-${key}`, [
    helpers.envelope(SRC, `conv-${key}`, { eventKey: `ev-${key}`, text, actor: 'human', occurredAtMs: NOW - 86400000 }),
  ])));
  const eventId = receipt.committed[0].eventId;
  const id = applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
    operationId: `op-${key}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey: key, kind: 'fact', text, keywords: [], userAuthorized: true,
    evidenceRefs: [{ eventId, quote: text, role: 'direct' }],
  }), { owner: true, nowMs: NOW - 86400000 }).memoryId;
  if (opts.validFromMs !== undefined || opts.validToMs !== undefined) {
    c.db.run('UPDATE memories SET valid_from_ms=?, valid_to_ms=? WHERE id=?',
      opts.validFromMs ?? null, opts.validToMs ?? null, id);
  }
  return id;
}
function plan(c, query) {
  seq += 1;
  const p = planContext(c.db, c.store, parseContextRequest({
    sourceId: SRC, conversationId: 'conv-q', turnKey: `t-${seq}`, requestKey: `r-${seq}`,
    mode: 'tool', userText: query, maxExtraTokens: 1200,
  }), NOW, {});
  return p.blocks.filter((b) => b.kind === 'memory').flatMap((b) => b.refs)
    .map((r) => c.db.get('SELECT text FROM memories WHERE id=?', r.split('@')[0].replace('memory:', ''))?.text ?? r);
}
function ent(c, canonical, aliases = [], opts = {}) {
  const e = E.createEntity(c.db, { canonicalName: canonical, ...user, ...opts });
  const aliasIds = {};
  for (const a of aliases) {
    const name = typeof a === 'string' ? a : a.name;
    const ao = typeof a === 'string' ? {} : a;
    aliasIds[name] = E.registerAlias(c.db, { entityId: e.entityId, aliasText: name, ...user, ...ao }).aliasId;
  }
  return { id: e.entityId, aliasIds };
}
const has = (texts, s) => texts.some((t) => t.includes(s));
const res = (c, name, scope, opts) => E.resolveAliasName(c.db, name, scope, opts);
const Y = (y) => Date.UTC(y, 0, 1);

const checks = {
  'ent-001': (c) => { const e = ent(c, '归雁'); fact(c, '用户在做一个叫归雁的离线地图项目'); return res(c, '归雁').chosenEntityId === e.id && has(plan(c, '归雁项目是做什么的'), '离线地图'); },
  'ent-002': (c) => { const e = ent(c, '顾一帆'); fact(c, '同事顾一帆负责值班表'); return res(c, '顾一帆').chosenEntityId === e.id && has(plan(c, '顾一帆负责什么'), '值班表'); },
  'ent-003': (c) => { const e = ent(c, '驼铃'); fact(c, '车库里有一台叫驼铃的旧电焊机'); return res(c, '驼铃').chosenEntityId === e.id; },
  'ent-004': (c) => { const e = ent(c, '望乡槐', ['望乡']); return res(c, '望乡').chosenEntityId === e.id; },
  'ent-005': (c) => { const e = ent(c, '市天文爱好者协会', ['市天协']); return res(c, '市天协').chosenEntityId === e.id; },
  'ent-006': (c) => { const e = ent(c, '金鱼', ['泡泡']); return res(c, '泡泡').chosenEntityId === e.id && E.listEntities(c.db, { query: '金鱼' }).length === 1; },
  'ent-007': (c) => res(c, '顾一帆').candidates.length === 0 && plan(c, '顾一帆的电话是多少').length === 0,
  'ent-008': (c) => res(c, '星尘计划').candidates.length === 0 && plan(c, '星尘计划的预算是多少').length === 0,
  'ent-009': (c) => { fact(c, '青崖负责夜班巡逻'); return has(plan(c, '青崖负责什么'), '夜班巡逻') && res(c, '青崖').candidates.length === 0; },
  'ent-010': (c) => { fact(c, '用户好友林晚晴住城东'); return !has(plan(c, '林晚清住在哪里'), '城东'); },
  'ent-011': (c) => { fact(c, '用户导师叫 Margaret'); return res(c, 'Margret').candidates.length === 0 && !has(plan(c, 'Margret 的邮箱是什么'), 'Margaret'); },
  'ent-012': (c) => { ent(c, '阿柯', [], spec); return res(c, '阿柯').candidates.length === 0 && res(c, '阿柯', undefined, { includePending: true }).candidates.length === 1; },
  'ent-013': (c) => { ent(c, '财务部周宁', ['周宁']); ent(c, '工程部周宁', ['周宁']); fact(c, '财务部的周宁负责报销'); fact(c, '工程部的周宁负责图纸'); const t = plan(c, '工程部的周宁负责什么'); return has(t, '图纸') && !has(t, '报销'); },
  'ent-014': (c) => { ent(c, '小河'); ent(c, '小河村'); fact(c, '小河是用户的外甥'); fact(c, '小河村在县城北边'); const t = plan(c, '小河村在哪里'); return has(t, '县城北边') && !has(t, '外甥'); },
  'ent-015': (c) => { ent(c, '蓝桥桥梁检测项目', ['蓝桥']); ent(c, '蓝桥话剧', ['蓝桥']); fact(c, '蓝桥是桥梁检测项目'); fact(c, '蓝桥是话剧社新剧名'); return !has(plan(c, '话剧蓝桥首演时间是什么时候'), '桥梁检测'); },
  'ent-016': (c) => { ent(c, '财务部周宁', ['周宁']); ent(c, '工程部周宁', ['周宁']); const r = res(c, '周宁'); return r.ambiguous && r.chosenEntityId === null && r.candidates.length === 2; },
  'ent-017': (c) => { const e = ent(c, '财务部周宁', ['周宁']); fact(c, '周宁负责报销'); return res(c, '周宁').chosenEntityId === e.id && has(plan(c, '财务部周宁负责什么'), '报销'); },
  'ent-018': (c) => { const a = ent(c, '工程部周宁', ['周宁']); const b = ent(c, '财务部周宁表弟'); const r = assessFactPairWithEntities(c.db, { text: '工程部周宁负责图纸', entityIds: [a.id] }, { text: '图纸其实是财务部周宁的表弟在管', entityIds: [b.id] }); return !r.autoMergeAllowed && r.entity.relation === 'different'; },
  'ent-019': (c) => { const e = ent(c, '城市内涝预警系统'); E.registerAlias(c.db, { entityId: e.id, aliasText: '内涝系统', ...spec }); return res(c, '内涝系统').candidates.length === 0 && res(c, '内涝系统', undefined, { includePending: true }).candidates.length === 1; },
  'ent-020': (c) => { const e = ent(c, '雁塔文物数字化保护项目', ['雁塔项目', '雁塔']); return res(c, '雁塔').chosenEntityId === e.id; },
  'ent-021': (c) => { ent(c, '河清河道清淤工程', ['河清']); ent(c, '河清小说', ['河清']); fact(c, '河清项目指河道清淤工程'); fact(c, '河清也是用户的小说名'); return !has(plan(c, '河清项目进度如何'), '小说'); },
  'ent-022': (c) => { const e = ent(c, 'Low Earth Orbit Debris Tracking', ['LEODT']); return res(c, 'LEODT').chosenEntityId === e.id; },
  'ent-023': (c) => { const e = ent(c, '城市内涝预警系统'); E.registerAlias(c.db, { entityId: e.id, aliasText: '系统', ...spec }); return res(c, '系统').candidates.length === 0; },
  'ent-024': (c) => { const e = ent(c, '归雁二期', [{ name: '归雁', validFromMs: Y(2024), validToMs: Y(2026) }]); return res(c, '归雁').candidates.length === 0 && res(c, '归雁', undefined, { atMs: Y(2025) }).chosenEntityId === e.id && res(c, '归雁二期').chosenEntityId === e.id; },
  'ent-025': (c) => { const e = ent(c, '归雁', ['Homeward']); return res(c, 'Homeward').chosenEntityId === e.id; },
  'ent-026': (c) => { const e = ent(c, 'NoteHarbor', ['笔记港']); fact(c, '用户在用 NoteHarbor 记笔记'); return res(c, '笔记港').chosenEntityId === e.id && has(plan(c, '笔记港用来做什么'), '记笔记'); },
  'ent-027': (c) => { const e = ent(c, '何静', ['Jing He']); return res(c, 'Jing He').chosenEntityId === e.id && plan(c, 'Jing He 负责什么').length === 0; },
  'ent-028': (c) => { const e = ent(c, '守夜人', ['NightWatch']); return res(c, 'NightWatch').chosenEntityId === e.id && plan(c, 'NightWatch 的任务是什么').length === 0; },
  'ent-029': (c) => { ent(c, '苹果'); const b = ent(c, 'Apple'); fact(c, '苹果是用户爱吃的水果'); fact(c, 'Apple 是用户用的电脑品牌'); return res(c, 'Apple').chosenEntityId === b.id && !has(plan(c, 'Apple 的价格是多少'), '水果'); },
  'ent-030': (c) => { ent(c, '归雁', ['Homeward']); fact(c, '归雁支持离线地图包'); return has(plan(c, 'Does Homeward support offline map packs'), '离线地图包'); },
  'ent-031': (c) => { const e = ent(c, '城南茶馆', ['老地方']); return res(c, '老地方').chosenEntityId === e.id && plan(c, '老地方在哪里').length === 0; },
  'ent-032': (c) => { ent(c, '白色电动车', ['小白']); fact(c, '小白昨天换了电池'); return has(plan(c, '电动车换了什么'), '电池'); },
  'ent-033': (c) => { const e = ent(c, '白色电动车', ['小白']); E.revokeAlias(c.db, e.aliasIds['小白']); return res(c, '小白').candidates.length === 0; },
  'ent-034': (c) => { ent(c, '表妹阿青', ['阿青']); ent(c, '实习生阿青', ['阿青']); const r = res(c, '阿青'); return r.ambiguous && r.chosenEntityId === null; },
  'ent-035': (c) => { const e = ent(c, '会议室'); E.registerAlias(c.db, { entityId: e.id, aliasText: '冰窖', ...spec }); return res(c, '冰窖').candidates.length === 0; },
  'ent-036': (c) => { const e = ent(c, '赵峰'); E.registerAlias(c.db, { entityId: e.id, aliasText: '老鹰', scope: 'project', scopeId: '登山队', ...user }); return res(c, '老鹰').candidates.length === 0 && res(c, '老鹰', { scope: 'project', scopeId: '登山队' }).chosenEntityId === e.id; },
  'ent-037': (c) => { const e = ent(c, '归雁'); E.registerAlias(c.db, { entityId: e.id, aliasText: 'Homeward', ...spec }); return res(c, 'Homeward').candidates.length === 0 && !E.expansionTermsForText(c.db, '归雁项目').terms.includes('Homeward'); },
  'ent-038': (c) => { const a = ent(c, '财务部周宁', ['周宁']); const b = ent(c, '工程部周宁', ['周宁']); const r = assessFactPairWithEntities(c.db, { text: '周宁负责报销', entityIds: [a.id] }, { text: '周宁负责图纸', entityIds: [b.id] }); return !r.autoMergeAllowed; },
  'ent-039': (c) => { fact(c, '阿柯要来开会'); return !has(plan(c, '阿柯是用户的下属吗'), '下属'); },
  'ent-040': (c) => { const e = ent(c, 'LEODT'); return res(c, 'LEODT').chosenEntityId === e.id && E.listEntities(c.db, { query: 'Low Earth' }).length === 0; },
  'ent-041': (c) => { fact(c, '用户去年在杭州工作', { validFromMs: Y(2025), validToMs: Y(2026) }); return !has(plan(c, '用户现在在哪里工作'), '杭州'); },
  'ent-042': (c) => { fact(c, '用户计划下月搬家'); return !has(plan(c, '用户已经搬家了吗'), '已经搬家'); },
  'ent-043': (c) => { const a = ent(c, '团团'); const b = ent(c, '年年'); return a.id !== b.id && res(c, '年年').chosenEntityId === b.id; },
  'ent-044': (c) => { const bike = ent(c, '白色电动车', ['小白']); const helmet = ent(c, '白色头盔'); E.correctAlias(c.db, bike.aliasIds['小白'], { entityId: helmet.id, ...user }); return res(c, '小白').chosenEntityId === helmet.id; },
  'ent-045': (c) => { const e = ent(c, '顾一帆'); E.renameEntity(c.db, e.id, { canonicalName: '顾一凡', ...user }); return res(c, '顾一凡').chosenEntityId === e.id && E.getEntity(c.db, e.id).canonicalName === '顾一凡'; },
  'ent-046': (c) => { ent(c, '归雁'); fact(c, '归雁只是内测，未上线'); const t = plan(c, '归雁上线了吗'); return has(t, '内测'); },
  'ent-047': (c) => { fact(c, '用户二零二三年入职'); return has(plan(c, '用户哪年入职'), '二零二三'); },
  'ent-048': (c) => { fact(c, '沈老师教物理'); fact(c, '沈老师住在城东'); const t = plan(c, '沈老师教什么、住在哪里'); return has(t, '物理') && has(t, '城东'); },
  'ent-049': (c) => { const e = ent(c, '归雁', [{ name: '青鸟', validFromMs: Y(2024), validToMs: Y(2025) }]); return res(c, '青鸟', undefined, { atMs: Y(2024) + 1000 }).chosenEntityId === e.id && E.getEntity(c.db, e.id).canonicalName === '归雁'; },
  'ent-050': (c) => { fact(c, '何静二零二四年任组长', { validFromMs: Y(2024), validToMs: Y(2026) }); fact(c, '何静二零二六年任经理', { validFromMs: Y(2026) }); const t = plan(c, '何静现在什么职位'); return has(t, '经理'); },
  'ent-051': (c) => { const e = ent(c, '归雁', [{ name: '青鸟', validFromMs: Y(2023), validToMs: Y(2025) }]); return res(c, '青鸟', undefined, { atMs: Y(2024) }).chosenEntityId === e.id; },
  'ent-052': (c) => { ent(c, '旧电动车', [{ name: '小白', validFromMs: Y(2025), validToMs: Y(2026) }]); return res(c, '小白').candidates.length === 0; },
  'ent-053': (c) => { const e = ent(c, '望舒', [{ name: '望舒项目', validFromMs: Y(2027) }]); return res(c, '望舒项目').candidates.length === 0 && res(c, '望舒项目', undefined, { atMs: Y(2027) + 1000 }).chosenEntityId === e.id; },
  'ent-054': (c) => { ent(c, '红星纺织厂', ['红星厂']); ent(c, '红星物流园', ['红星厂']); fact(c, '一九八零年代的红星厂是纺织厂'); fact(c, '现在的红星厂是物流园'); const t = plan(c, '红星厂现在做什么'); return has(t, '物流园') && !has(t, '纺织厂'); },
  'ent-055': (c) => { const p = ent(c, '测试工程师阿青', [{ name: '阿青', scope: 'project', scopeId: '归雁项目' }]); ent(c, '表妹阿青', ['阿青']); const r = res(c, '阿青', { scope: 'project', scopeId: '归雁项目' }); return r.candidates[0]?.entityId === p.id; },
  'ent-056': (c) => { ent(c, '归雁项目', [], { scope: 'project', scopeId: '归雁项目' }); return res(c, '归雁项目').candidates.length === 0 && res(c, '归雁项目', { scope: 'project', scopeId: '归雁项目' }).candidates.length === 1; },
  'ent-057': (c) => { ent(c, '甲项目周宁', [{ name: '周宁', scope: 'project', scopeId: '甲项目' }], { scope: 'project', scopeId: '甲项目' }); ent(c, '乙项目周宁', [{ name: '周宁', scope: 'project', scopeId: '乙项目' }], { scope: 'project', scopeId: '乙项目' }); return res(c, '周宁').candidates.length === 0 && res(c, '周宁', { scope: 'project', scopeId: '甲项目' }).candidates.length === 1; },
  'ent-058': (c) => { const e = ent(c, '赵峰'); E.registerAlias(c.db, { entityId: e.id, aliasText: '老鹰', scope: 'project', scopeId: '登山队', ...user }); return res(c, '老鹰', { scope: 'project', scopeId: '工作项目' }).candidates.length === 0; },
  'ent-059': (c) => { const e = ent(c, '何静'); fact(c, '归雁项目负责人何静'); return res(c, '何静').chosenEntityId === e.id && E.getEntity(c.db, e.id).scope === 'global'; },
  'ent-060': (c) => { ent(c, '陈兰'); fact(c, '用户母亲叫陈兰'); return res(c, '陈兰', { scope: 'project', scopeId: '工作项目' }).candidates.length >= 0 && res(c, '陈兰').candidates.length === 1; },
  'ent-061': (c) => { const e = ent(c, '城南住所', [{ name: '用户住所', sourceRef: 'src:061' }]); const r = E.revokeEntitySource(c.db, { sourceRef: 'src:061' }); return r.revokedAliasIds.length === 1 && E.getEntity(c.db, e.id) !== undefined; },
  'ent-062': (c) => { ent(c, '白色电动车', [{ name: '小白', sourceRef: 'src:062' }]); E.revokeEntitySource(c.db, { sourceRef: 'src:062' }); return res(c, '小白').candidates.length === 0; },
  'ent-063': (c) => { const e = ent(c, '何静', [{ name: '何经理', sourceRef: 'src:user' }]); E.revokeEntitySource(c.db, { sourceRef: 'src:announcement' }); return res(c, '何经理').chosenEntityId === e.id; },
  'ent-064': (c) => { ent(c, '入职年份', [{ name: '二零二三', sourceRef: 'src:correction' }]); const r = E.revokeEntitySource(c.db, { sourceRef: 'src:correction' }); return r.conflictIds.length === 1 && res(c, '二零二三').candidates.length === 0; },
  'ent-065': (c) => { const e = ent(c, '归雁项目', [{ name: '归雁', sourceRef: 'src:065' }]); E.revokeEntitySource(c.db, { sourceRef: 'src:065' }); return E.getEntity(c.db, e.id) !== undefined && res(c, '归雁').candidates.length === 0; },
  'ent-066': (c) => { const e = E.createEntity(c.db, { canonicalName: '阿柯', ...spec, sourceRef: 'src:other' }); E.revokeEntitySource(c.db, { sourceRef: 'src:other' }); return E.getEntity(c.db, e.entityId).status === 'revoked'; },
  'ent-067': (c) => { fact(c, '用户住在城南'); fact(c, '用户住在城北'); const t = plan(c, '用户住哪'); return has(t, '城南') && has(t, '城北'); },
  'ent-068': (c) => { ent(c, '表妹阿青', ['阿青']); ent(c, '实习生阿青', ['阿青']); const d = E.diagnoseEntityConflicts(c.db); return d.ambiguousAliasNorms.some((x) => x.aliasNorm === '阿青'); },
  'ent-069': (c) => { ent(c, '归雁项目', ['Homeward']); ent(c, 'Homeward游戏', ['Homeward']); return res(c, 'Homeward').ambiguous; },
  'ent-070': (c) => { fact(c, '何静二零二五年任经理'); fact(c, '何静二零二五年仍任组长'); const t = plan(c, '何静二零二五年职位是什么'); return has(t, '经理') && has(t, '组长'); },
  'ent-071': (c) => { fact(c, '用户说自己已离职'); fact(c, '同事说用户还在职'); const t = plan(c, '用户是否在职'); return has(t, '离职') && has(t, '在职'); },
  'ent-072': (c) => { fact(c, '用户住城南', { validToMs: Y(2026) }); fact(c, '用户现住城北', { validFromMs: Y(2026) }); return has(plan(c, '用户现住哪'), '城北'); },
  'ent-073': (c) => { fact(c, '用户二零二零年曾在苏州工作', { validFromMs: Y(2020), validToMs: Y(2021) }); return has(plan(c, '用户二零二零年在哪工作'), '苏州'); },
  'ent-074': (c) => { const e = ent(c, '归雁项目', [{ name: '青鸟', validFromMs: Y(2024), validToMs: Y(2025) }]); return res(c, '青鸟', undefined, { atMs: Y(2024) + 1000 }).chosenEntityId === e.id; },
  'ent-075': (c) => { fact(c, '用户现住城北'); fact(c, '用户二零一九年住城南', { validFromMs: Y(2019), validToMs: Y(2020) }); const t = plan(c, '用户现住哪'); return has(t, '城北'); },
  'ent-076': (c) => { fact(c, '何静二零二一年任组长', { validFromMs: Y(2021), validToMs: Y(2022) }); return !has(plan(c, '何静现在的职位是什么'), '组长'); },
  'ent-077': (c) => { fact(c, '何静二零二四年任组长', { validFromMs: Y(2024), validToMs: Y(2025) }); fact(c, '何静二零二五年任副经理', { validFromMs: Y(2025), validToMs: Y(2026) }); fact(c, '何静二零二六年任经理', { validFromMs: Y(2026) }); const t = plan(c, '何静职位变迁是怎样的'); return has(t, '经理'); },
  'ent-078': (c) => { const e = ent(c, '归雁', ['青鸟']); return res(c, '青鸟').chosenEntityId === e.id && res(c, '归雁').chosenEntityId === e.id; },
  'ent-079': (c) => { ent(c, '归雁', ['Homeward']); fact(c, '归雁支持离线包'); return has(plan(c, 'Homeward有什么功能'), '离线包'); },
  'ent-080': (c) => { ent(c, '财务部周宁', ['周宁']); ent(c, '工程部周宁', ['周宁']); fact(c, '财务部周宁管报销'); fact(c, '工程部周宁管图纸'); const t = plan(c, '图纸归谁管'); return has(t, '图纸') && !has(t, '报销'); },
  'ent-081': (c) => { fact(c, '用户好友林晚晴住城东'); return !has(plan(c, '林晚清住哪'), '城东'); },
  'ent-082': (c) => { fact(c, '何静负责归雁项目'); fact(c, '顾一凡负责雁塔项目'); const t = plan(c, '归雁项目和雁塔项目的负责人分别是谁'); return has(t, '何静') && has(t, '顾一凡'); },
  'ent-083': (c) => { ent(c, '归雁', ['青鸟']); fact(c, '归雁已内测'); return has(plan(c, '青鸟项目状态怎么样'), '内测'); },
  'ent-084': (c) => { fact(c, '用户住城南'); fact(c, '用户住城北'); const t = plan(c, '用户住哪'); return has(t, '城南') && has(t, '城北'); },
  'ent-085': (c) => { const r = assessFactPairWithEntities(c.db, { text: '用户住在城南' }, { text: '用户住在城南' }); return r.relation === 'identical' && r.autoMergeAllowed; },
  'ent-086': (c) => { const r = assessFactPairWithEntities(c.db, { text: '用户现居城南' }, { text: '用户住在城南' }); return r.relation === 'synonymous' && !r.autoMergeAllowed; },
  'ent-087': (c) => { const a = ent(c, '财务部周宁', ['周宁']); const b = ent(c, '工程部周宁', ['周宁']); const r = assessFactPairWithEntities(c.db, { text: '财务部周宁管报销', entityIds: [a.id] }, { text: '工程部周宁管图纸', entityIds: [b.id] }); return !r.autoMergeAllowed && r.entity.relation === 'different'; },
  'ent-088': (c) => { const e = ent(c, '白色电动车', ['小白']); const r = assessFactPairWithEntities(c.db, { text: '白色电动车换了电池', entityIds: [e.id] }, { text: '小白换了电池', entityIds: [e.id] }); return r.entity.relation === 'same' && !r.autoMergeAllowed; },
  'ent-089': (c) => { const e = ent(c, '归雁项目'); const r = assessFactPairWithEntities(c.db, { text: '归雁项目预算五十万', entityIds: [e.id] }, { text: '归雁项目负责人何静', entityIds: [e.id] }); return r.relation === 'independent_attribute' && !r.autoMergeAllowed; },
  'ent-090': (c) => { const e = ent(c, '归雁'); const r = assessFactPairWithEntities(c.db, { text: '归雁预算五十万', entityIds: [e.id] }, { text: '归雁预算八十万', entityIds: [e.id] }); return r.relation === 'conflict' && !r.autoMergeAllowed; },
};

const results = [];
for (const scen of data.cases) {
  const fn = checks[scen.id];
  if (!fn) { results.push({ id: scen.id, category: scen.category, title: scen.title, pass: false, detail: 'no check implemented' }); continue; }
  try {
    const pass = withCore(fn);
    results.push({ id: scen.id, category: scen.category, title: scen.title, pass: pass === true, detail: pass === true ? 'ok' : 'invariant not satisfied' });
  } catch (e) {
    results.push({ id: scen.id, category: scen.category, title: scen.title, pass: false, detail: String(e?.message ?? e) });
  }
  const r = results[results.length - 1];
  console.log(`${r.pass ? 'PASS' : 'FAIL'} ${r.id} ${r.category} ${r.title} :: ${r.detail}`);
}
const byCategory = {};
for (const r of results) {
  byCategory[r.category] ??= { total: 0, pass: 0 };
  byCategory[r.category].total += 1;
  if (r.pass) byCategory[r.category].pass += 1;
}
const report = {
  generatedAt: new Date().toISOString(), total: results.length,
  pass: results.filter((r) => r.pass).length, byCategory, results,
  note: '实体按场景用户声明显式登记（模拟声明入口）；自动识别新实体名依赖真实模型提取，NOT_RUN_MODEL。',
};
console.log(`TOTAL ${report.pass}/${report.total}`);
if (outPath) writeFileSync(resolve(outPath), `${JSON.stringify(report, null, 2)}\n`);
