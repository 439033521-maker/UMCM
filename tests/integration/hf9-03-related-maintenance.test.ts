import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { parseMemorySearchRequest, parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { memorySearch } from '../../src/core/retrieve';
import { planContext, PlanCache, planWithCacheIdentity } from '../../src/core/context';
import {
  submitObservation, observationMaintenanceForegroundItems, observationDetail,
  identityByMemory, relatedMaintenanceForHits,
} from '../../src/core/observation';
import { EmbeddingRuntime, loadEmbeddingRuntimeConfig } from '../../src/runtime/embedding-runtime';
import { applyProjectWrite } from '../../src/core/task';
import { EMBEDDING_NORMALIZATION_VERSION } from '../../src/core/embedding';
import type { EmbeddingProvider } from '../../src/core/semantic';

/**
 * HF9-03 相关治理事项随正常检索自然发现（施工单 §5/§7 HF9-03a/b）。
 * fixture 全部经正式 ingest/collaborative/submit/update 构造（无关队列
 * 规模夹具除外，见 SQL 有界用例注释）；目标读操作走正式
 * memorySearch/planContext/explicitSearch。合成夹具不冒充真实用户历史。
 */
const SRC = 'hf9-03-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const RELATED = { enabled: true, allowedScopes: ['global', 'project', 'conversation'] } as const;
let seq = 0;

function ingest(core: Core, conv: string, text: string, occurredAtMs?: number): number {
  seq += 1;
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, conv, [
    envelope(SRC, conv, { eventKey: `k${seq}`, text, occurredAtMs: occurredAtMs ?? 1000 * seq }),
  ])));
  return r.committed[0]!.eventId as number;
}
function manage(core: Core, operations: unknown[]) {
  seq += 1;
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `hf9-03-${seq}`, sourceId: SRC,
    restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function createFact(
  core: Core, subjectKey: string, text: string, eventId: number, quote: string,
  extra: Record<string, unknown> = {},
): string {
  const r = manage(core, [{
    opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
    subjectKey, text, reason: 'hf9-03 fixture',
    evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  }]);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
  return r.results[0].memoryId as string;
}
function reviseFact(core: Core, targetId: string, revision: number, text: string, eventId: number, quote: string): void {
  const r = manage(core, [{
    opId: 'o1', action: 'supersede', targetId, expectedRevision: revision,
    scope: 'global', scopeId: '*', text, reason: 'hf9-03 revise',
    evidenceRefs: [{ eventId, quote, role: 'direct' }],
  }]);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
}

type Weekend = {
  m1: string; m2: string; m3: string;
  e1: number; e2: number; e3: number;
  identityId: string; obsId: string;
};
/** 三独立来源 -> 旧 observation -> 源修订 -> awaiting_foreground。 */
function weekendPending(core: Core): Weekend {
  const e1 = ingest(core, 'conv-a', '我这个月已经第三次在周末去爬山了');
  const e2 = ingest(core, 'conv-a', '上周末我又去骑行了四十公里');
  const e3 = ingest(core, 'conv-b', '上上周末我参加了社区羽毛球活动');
  const m1 = createFact(core, 'weekend_hiking', '用户本月已三次在周末爬山', e1, '我这个月已经第三次在周末去爬山了');
  const m2 = createFact(core, 'weekend_cycling', '用户上周末骑行四十公里', e2, '上周末我又去骑行了四十公里');
  const m3 = createFact(core, 'weekend_badminton', '用户上上周末参加社区羽毛球活动', e3, '上上周末我参加了社区羽毛球活动');
  const claim = { objectKey: 'outdoor_sport', qualifierKey: null, stance: 'affirm' as const };
  const sub = submitObservation(core.db, core.store, {
    scope: 'global', scopeId: '*', topicKey: 'weekend_activity', facetKey: 'sample_pattern',
    granularity: 'aspect', kind: 'fact',
    text: '在已记录的三次周末活动中，用户都选择了运动类活动（样本限定）',
    keywords: ['周末', '运动'],
    sources: [m1, m2, m3].map((memoryId) => ({ memoryId, revision: 1, role: 'support' as const, required: true, claim })),
    evidenceRefs: [
      { eventId: e1, quote: '我这个月已经第三次在周末去爬山了', role: 'direct' as const },
      { eventId: e2, quote: '上周末我又去骑行了四十公里', role: 'direct' as const },
      { eventId: e3, quote: '上上周末我参加了社区羽毛球活动', role: 'direct' as const },
    ],
    reason: 'hf9-03 consolidation', restoreEpoch: core.store.restoreEpoch(),
  });
  assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
  const e4 = ingest(core, 'conv-b', '这个月我第四次在周末去爬山了');
  reviseFact(core, m1, 1, '用户本月已四次在周末爬山', e4, '这个月我第四次在周末去爬山了');
  const identity = identityByMemory(core.db, sub.memoryId as string)!;
  assert.equal(identity.state, 'pending_verification');
  const fg = observationMaintenanceForegroundItems(core.db, {});
  assert.ok((fg.items as Record<string, unknown>[]).some(
    (i) => i.identityId === sub.identityId && i.state === 'awaiting_foreground'));
  return { m1, m2, m3, e1, e2, e3, identityId: sub.identityId as string, obsId: sub.memoryId as string };
}
function search(core: Core, query: string, extra: Record<string, unknown> = {}, related: unknown = RELATED) {
  return memorySearch(core.db, parseMemorySearchRequest({ query, limit: 10, ...extra }), {
    management: false, store: core.store,
    ...(related === null ? {} : { relatedMaintenance: related as never }),
  });
}
function counts(core: Core): Record<string, number> {
  const tables = ['memories', 'maintenance_queue', 'consolidation_identities',
    'evidence_identity_map', 'mutations', 'memory_sources'];
  return Object.fromEntries(tables.map((t) => [
    t, core.db.get<{ n: number }>(`SELECT COUNT(*) n FROM ${t}`)?.n ?? -1,
  ]));
}

test('HF9-03a 相关检索出 meta 无 stale 正文，context tool 同结构，零副作用', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const w = weekendPending(core);
    search(core, '周末 爬山 骑行 羽毛球 运动', { topicHints: ['周末活动'] }); // 暖机既有视图/证据身份映射
    const before = counts(core);
    const result = search(core, '周末 爬山 骑行 羽毛球 运动', { topicHints: ['周末活动'] });
    assert.equal(result.items.length, 3);
    assert.ok(!result.items.some((i) => i.memoryId === w.obsId), 'pending 正文不得恢复召回');
    assert.ok(!JSON.stringify(result).includes('样本限定'), 'meta 不得含 stale 正文');
    const rm = result.relatedMaintenance;
    assert.ok(rm, '相关检索应带 relatedMaintenance');
    assert.equal(rm.total, 1); assert.equal(rm.returned, 1);
    assert.equal(rm.hasMore, false); assert.equal(rm.coverage, 'related_only');
    const item = rm.items[0]!;
    assert.equal(item.identityId, w.identityId);
    assert.equal(item.scope, 'global'); assert.equal(item.scopeId, '*');
    assert.equal(item.currentMemoryId, w.obsId); assert.equal(item.currentRevision, 1);
    assert.equal(item.state, 'pending_verification');
    assert.equal(item.queueState, 'awaiting_foreground');
    assert.equal(item.targetGeneration, item.changeGeneration);
    assert.equal(item.expectedGeneration, item.changeGeneration);
    assert.equal(item.nextStep, 'reverify_with_current_sources');
    assert.equal(item.relation, 'dependency');
    // 源已改 revision 仍通过 ID/依赖发现，related 带现行 revision 目标。
    assert.ok(item.relatedMemoryIds.includes(w.m1));
    assert.ok(item.path.evidence.targets.some((t) => t.memoryId === w.m1 && t.revision === 2));
    assert.equal(item.path.detail.identityId, w.identityId);
    assert.equal(item.path.evidence.targetEvidenceMode, 'linked_current');
    assert.equal(item.path.submit.reverify, true);
    assert.equal(item.path.submit.expectedGeneration, item.changeGeneration);
    assert.equal(item.restoreEpoch, core.store.restoreEpoch());

    // context tool mode 同一信号同一结构；dynamic 不附加且 blocks/sha 不变。
    const reqBase = {
      sourceId: SRC, conversationId: 'conv-c', turnKey: 't1', requestKey: 'r1',
      userText: '用户周末爬山骑行羽毛球活动', maxExtraTokens: 1200,
    };
    const toolPlan = planContext(core.db, core.store,
      { ...reqBase, mode: 'tool' }, Date.now(),
      { observationRecallEnabled: false, relatedMaintenance: RELATED });
    assert.ok(toolPlan.relatedMaintenance, 'recallEnabled=false 不得关闭前台维护发现');
    assert.equal(toolPlan.relatedMaintenance.items[0]?.identityId, w.identityId);
    assert.deepEqual(
      Object.keys(toolPlan.relatedMaintenance.items[0]!).sort(),
      Object.keys(item).sort(), 'search/context 同一结构');
    assert.ok(!toolPlan.blocks.some((b) => b.text.includes('样本限定')));
    const dynPlan = planContext(core.db, core.store,
      { ...reqBase, mode: 'dynamic' }, Date.now(),
      { observationRecallEnabled: false, relatedMaintenance: RELATED });
    assert.equal(dynPlan.relatedMaintenance, undefined, 'dynamic/自动注入不附加 meta');
    assert.equal(dynPlan.blockSha256, toolPlan.blockSha256);
    assert.equal(dynPlan.coverage, toolPlan.coverage);
    assert.equal(dynPlan.estimatedTokens, toolPlan.estimatedTokens);
    assert.deepEqual(dynPlan.blocks, toolPlan.blocks);

    // 开关关闭/未启用：既有输出不变（无新增字段）。
    assert.equal(search(core, '周末 爬山 骑行 羽毛球', {}, { enabled: false }).relatedMaintenance, undefined);
    assert.equal(search(core, '周末 爬山 骑行 羽毛球', {}, null).relatedMaintenance, undefined);
    // 无命中/闲聊式查询不输出大段提示。
    assert.equal(search(core, '量子计算机超导比特').relatedMaintenance, undefined);
    assert.deepEqual(counts(core), before, '读操作零写副作用');
  } finally { core.close(); removeRoot(root); }
});

test('HF9-03a 补充主题路径、异 scope/无关队列不混入、分页旧门禁', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const w = weekendPending(core);
    // 同 scope 主题事实（非依赖来源）命中 -> 补充路径发现。
    const eTopic = ingest(core, 'conv-c', '我的周末活动安排表放在书桌抽屉里');
    const topicFact = createFact(core, 'weekend_activity', '用户周末活动安排表放在书桌抽屉里',
      eTopic, '我的周末活动安排表放在书桌抽屉里');
    const supp = search(core, '安排表 书桌抽屉');
    assert.ok(supp.items.some((i) => i.memoryId === topicFact));
    assert.equal(supp.relatedMaintenance?.items[0]?.identityId, w.identityId);
    assert.equal(supp.relatedMaintenance?.items[0]?.relation, 'topic');

    // 异 scope（project）同 topic 待核验身份：global 命中不得混入/泄露。
    const proj = applyProjectWrite(core.db, core.store, {
      operationId: 'hf9-03-proj', sourceId: SRC, action: 'create', name: 'HF9-03 项目',
    } as never, { owner: true });
    const projectId = (proj.receipt as { projectId: string }).projectId;
    const pTexts = ['项目里第一次在清晨跑步训练', '项目里第二次在清晨游泳训练', '项目里第三次在清晨瑜伽训练'];
    const pEvents = pTexts.map((t) => ingest(core, 'conv-p', t));
    applyProjectWrite(core.db, core.store, {
      operationId: 'hf9-03-bind', sourceId: SRC, action: 'bind', projectId,
      conversation: { sourceId: SRC, conversationId: 'conv-p' }, userAuthorized: true,
    } as never, { owner: true });

    const pFacts = pTexts.map((t, i) => applyMemoryUpdate(core.db, core.store,
      parseMemoryUpdateRequest({
        operationId: `hf9-03-proj-fact-${i}`, sourceId: SRC, action: 'create',
        scope: 'project', scopeId: projectId, subjectKey: `proj_training_${i}`, kind: 'fact',
        text: `项目成员${t}`, userAuthorized: true,
        evidenceRefs: [{ eventId: pEvents[i], quote: t, role: 'direct' }],
      }), { owner: true }).memoryId as string);
    const claim = { objectKey: 'training', qualifierKey: null, stance: 'affirm' as const };
    const pSub = submitObservation(core.db, core.store, {
      scope: 'project', scopeId: projectId, topicKey: 'weekend_activity', facetKey: 'sample_pattern',
      granularity: 'aspect', kind: 'fact', text: '项目清晨训练样本限定归纳',
      sources: pFacts.map((memoryId) => ({ memoryId, revision: 1, role: 'support' as const, required: true, claim })),
      evidenceRefs: pEvents.map((eventId, i) => ({ eventId, quote: pTexts[i]!, role: 'direct' as const })),
      reason: 'fixture', restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(pSub.outcome, 'applied', JSON.stringify(pSub));
    const pRevEvent = ingest(core, 'conv-p', '项目里第四次在清晨跑步训练');
    applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'hf9-03-proj-revise', sourceId: SRC, action: 'revise',
      scope: 'project', scopeId: projectId, targetId: pFacts[0], expectedRevision: 1,
      text: '项目成员项目里第四次在清晨跑步训练', userAuthorized: true,
      evidenceRefs: [{ eventId: pRevEvent, quote: '项目里第四次在清晨跑步训练', role: 'direct' }],
    }), { owner: true });
    const globalOnly = search(core, '周末 爬山 骑行 羽毛球');
    assert.ok(globalOnly.relatedMaintenance);
    assert.ok(!globalOnly.relatedMaintenance.items.some((i) => i.identityId === pSub.identityId),
      '异 scope 队列不混入');
    assert.ok(!JSON.stringify(globalOnly.relatedMaintenance).includes(projectId),
      '不得泄露其他项目 ID');
    // allowedScopes 收紧时同样不输出。
    assert.equal(
      search(core, '周末 爬山', {}, { enabled: true, allowedScopes: ['project'] }).relatedMaintenance,
      undefined);

    // 分页：limit=1 逐页遍历不丢不重，至少一页带 meta，stale 永不出现。
    const seen: string[] = [];
    let cursor: string | undefined;
    let metaPages = 0;
    for (let page = 0; page < 10; page += 1) {
      const r = search(core, '周末 爬山 骑行 羽毛球 运动',
        { limit: 1, ...(cursor !== undefined ? { cursor } : {}) });
      for (const i of r.items) {
        assert.notEqual(i.memoryId, w.obsId);
        assert.ok(!seen.includes(i.memoryId), '分页不得重复');
        seen.push(i.memoryId);
      }
      if (r.relatedMaintenance !== undefined) metaPages += 1;
      cursor = r.nextCursor;
      if (cursor === undefined) break;
    }
    assert.ok(seen.includes(w.m1) && seen.includes(w.m2) && seen.includes(w.m3));
    assert.ok(metaPages >= 1, '分页中相关页应带 meta');
  } finally { core.close(); removeRoot(root); }
});

test('HF9-03b done/generation/恢复代次/forget/block/release 反映', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const w = weekendPending(core);
    const gen1 = search(core, '周末 爬山 骑行').relatedMaintenance!.items[0]!.expectedGeneration;
    // generation 变化：再修订另一来源，meta 反映新 generation。
    const e5 = ingest(core, 'conv-b', '下周末我计划骑行六十公里');
    reviseFact(core, w.m2, 1, '用户下周末计划骑行六十公里', e5, '下周末我计划骑行六十公里');
    const gen2 = search(core, '周末 爬山 骑行').relatedMaintenance!.items[0]!.expectedGeneration;
    assert.ok(gen2 > gen1, `generation 应前进 ${gen1} -> ${gen2}`);
    // 恢复代次变化：meta 携带当前 epoch，旧 epoch submit 明确拒绝。
    const oldEpoch = core.store.restoreEpoch();
    const newEpoch = core.store.bumpRestoreEpoch();
    const afterRestore = search(core, '周末 爬山 骑行').relatedMaintenance!.items[0]!;
    assert.equal(afterRestore.restoreEpoch, newEpoch);
    assert.equal(afterRestore.path.submit.restoreEpoch, newEpoch);
    assert.notEqual(newEpoch, oldEpoch);
    // forget 一个来源：其余来源仍发现，meta 不含被忘正文。
    applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'hf9-03-forget-m3', sourceId: SRC, action: 'forget',
      scope: 'global', scopeId: '*', targetId: w.m3, expectedRevision: 1, userAuthorized: true,
    }), { owner: true });
    const afterForget = search(core, '周末 爬山 骑行');
    assert.ok(afterForget.relatedMaintenance, '剩余来源仍应发现治理事项');
    assert.ok(!JSON.stringify(afterForget.relatedMaintenance).includes('羽毛球活动'),
      'meta 不得泄露被忘来源正文');
    // done：以当前来源复验（m3 已忘，改用 m1/m2 + 新独立来源）后不再提示。
    const e6 = ingest(core, 'conv-c', '这个周末我去湖边徒步了');
    const m4 = createFact(core, 'weekend_hiking_lake', '用户这个周末去湖边徒步', e6, '这个周末我去湖边徒步了');
    const detail = observationDetail(core.db, core.store, w.identityId);
    const claim = { objectKey: 'outdoor_sport', qualifierKey: null, stance: 'affirm' as const };
    const m1Events = core.db.all<{ event_id: number }>(
      'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=2', w.m1);
    const final = submitObservation(core.db, core.store, {
      scope: 'global', scopeId: '*', topicKey: 'weekend_activity', facetKey: 'sample_pattern',
      granularity: 'aspect', kind: 'fact',
      text: '在已记录的周末活动中，用户多次选择运动类活动（样本限定）',
      keywords: ['周末', '运动'],
      sources: [
        { memoryId: w.m1, revision: 2, role: 'support', required: true, claim },
        { memoryId: w.m2, revision: 2, role: 'support', required: true, claim },
        { memoryId: m4, revision: 1, role: 'support', required: true, claim },
      ],
      evidenceRefs: [
        { eventId: m1Events[0]!.event_id, quote: '这个月我第四次在周末去爬山了', role: 'direct' },
        { eventId: e5, quote: '下周末我计划骑行六十公里', role: 'direct' },
        { eventId: e6, quote: '这个周末我去湖边徒步了', role: 'direct' },
      ],
      reason: 'hf9-03 reverify', restoreEpoch: core.store.restoreEpoch(),
      reverify: true, expectedGeneration: detail.changeGeneration as number,
    });
    assert.equal(final.outcome, 'applied', JSON.stringify(final));
    assert.equal(observationDetail(core.db, core.store, w.identityId).state, 'active');
    assert.equal(
      core.db.get<{ n: number }>(
        "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
        w.identityId)?.n, 0, 'queue done');
    assert.equal(search(core, '周末 爬山 骑行 徒步').relatedMaintenance, undefined,
      'done 后不持续提示（已有归纳覆盖来源时也不叠加归纳指引）');
  } finally { core.close(); removeRoot(root); }
});

test('HF9-03b terminal/block/release 不提示与恢复；计划缓存刷新 meta', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const w = weekendPending(core);
    const cache = new PlanCache();
    const req = {
      sourceId: SRC, conversationId: 'conv-c', turnKey: 't1', requestKey: 'cache-1',
      mode: 'tool' as const, userText: '用户周末爬山骑行羽毛球活动', maxExtraTokens: 1200,
    };
    const first = planWithCacheIdentity(core.db, core.store, cache, req, Date.now(),
      { observationRecallEnabled: false, relatedMaintenance: RELATED });
    assert.ok(first.plan.relatedMaintenance);
    const second = planWithCacheIdentity(core.db, core.store, cache, req, Date.now(),
      { observationRecallEnabled: false, relatedMaintenance: { enabled: false } });
    assert.equal(second.plan.relatedMaintenance, undefined, '开关关闭后缓存复用不带旧 meta');
    assert.equal(second.plan.planId, first.plan.planId);
    assert.equal(second.plan.blockSha256, first.plan.blockSha256);
    const third = planWithCacheIdentity(core.db, core.store, cache, req, Date.now(),
      { observationRecallEnabled: false, relatedMaintenance: RELATED });
    assert.ok(third.plan.relatedMaintenance, '开关恢复后缓存复用刷新 meta');
    // block/release：遗忘 topic 事实形成阻断控制后不提示，release 后恢复。
    const eTopic = ingest(core, 'conv-c', '周末活动这个主题不要再提了');
    const topicFact = createFact(core, 'weekend_activity', '用户周末活动主题待处理',
      eTopic, '周末活动这个主题不要再提了');
    const forgotten = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'hf9-03-forget-topic', sourceId: SRC, action: 'forget',
      scope: 'global', scopeId: '*', targetId: topicFact, expectedRevision: 1, userAuthorized: true,
    }), { owner: true });
    assert.equal(search(core, '周末 爬山 骑行').relatedMaintenance, undefined,
      'topic 受阻断控制时不提示');
    applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'hf9-03-release-topic', sourceId: SRC, action: 'release',
      scope: 'global', scopeId: '*', controlId: forgotten.controlId, userAuthorized: true,
    }), { owner: true });
    assert.ok(search(core, '周末 爬山 骑行').relatedMaintenance, 'release 后恢复提示');
    // forget 归纳本身 -> identity retired/队列结清 -> 不再提示。
    const obs = getMemory(core.db, w.obsId)!;
    applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'hf9-03-forget-obs', sourceId: SRC, action: 'forget',
      scope: 'global', scopeId: '*', targetId: w.obsId, expectedRevision: obs.revision,
      userAuthorized: true,
    }), { owner: true });
    assert.equal(search(core, '周末 爬山 骑行 羽毛球').relatedMaintenance, undefined,
      'terminal 不持续提示');
  } finally { core.close(); removeRoot(root); }
});

test('HF9-03b 三独立来源归纳指引正例与单事件/复述/反例不升格', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const e1 = ingest(core, 'conv-a', '我这个月已经第三次在周末去爬山了');
    const e2 = ingest(core, 'conv-a', '上周末我又去骑行了四十公里');
    const e3 = ingest(core, 'conv-b', '上上周末我参加了社区羽毛球活动');
    const m1 = createFact(core, 'weekend_hiking', '用户本月已三次在周末爬山', e1, '我这个月已经第三次在周末去爬山了');
    const m2 = createFact(core, 'weekend_cycling', '用户上周末骑行四十公里', e2, '上周末我又去骑行了四十公里');
    const m3 = createFact(core, 'weekend_badminton', '用户上上周末参加社区羽毛球活动', e3, '上上周末我参加了社区羽毛球活动');
    const before = counts(core);
    const result = search(core, '周末 爬山 骑行 羽毛球', { topicHints: ['周末活动'] });
    const hint = result.relatedMaintenance?.consolidationHint;
    assert.ok(hint, '三独立来源应给可考虑归纳指引');
    assert.equal(hint.kind, 'consider_consolidation');
    assert.equal(hint.independentSources, 3);
    assert.deepEqual(new Set(hint.sourceMemoryIds), new Set([m1, m2, m3]));
    assert.equal(result.relatedMaintenance?.items.length, 0);
    assert.deepEqual(counts(core), before, '指引不自动发布/落库');
    // 依指引正式 submit 限定派生（真实合法取证能力）。
    const claim = { objectKey: 'outdoor_sport', qualifierKey: null, stance: 'affirm' as const };
    const sub = submitObservation(core.db, core.store, {
      scope: 'global', scopeId: '*', topicKey: 'weekend_activity', facetKey: 'sample_pattern',
      granularity: 'aspect', kind: 'fact',
      text: '在已记录的三次周末活动中，用户都选择了运动类活动（样本限定）',
      sources: hint.sources.map((s) => ({ ...s, role: 'support' as const, required: true, claim })),
      evidenceRefs: [
        { eventId: e1, quote: '我这个月已经第三次在周末去爬山了', role: 'direct' },
        { eventId: e2, quote: '上周末我又去骑行了四十公里', role: 'direct' },
        { eventId: e3, quote: '上上周末我参加了社区羽毛球活动', role: 'direct' },
      ],
      reason: 'hint consolidation', restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
    assert.equal(search(core, '周末 爬山 骑行 羽毛球').relatedMaintenance, undefined,
      '已归纳覆盖后不重复指引');
  } finally { core.close(); removeRoot(root); }

  // 单事件三事实 / 同源复述 / 反例 claim：均不报足够独立。
  const root2 = tempRoot(); const core2 = openCore(root2);
  try {
    const eSame = ingest(core2, 'conv-a', '我周末去爬山也骑行还打羽毛球');
    createFact(core2, 'weekend_a', '用户周末爬山记录甲', eSame, '我周末去爬山也骑行还打羽毛球');
    createFact(core2, 'weekend_b', '用户周末骑行记录乙', eSame, '我周末去爬山也骑行还打羽毛球');
    createFact(core2, 'weekend_c', '用户周末羽毛球记录丙', eSame, '我周末去爬山也骑行还打羽毛球');
    assert.equal(search(core2, '周末 爬山 骑行 羽毛球').relatedMaintenance, undefined,
      '单事件重复不算三独立来源');
  } finally { core2.close(); removeRoot(root2); }

  const root3 = tempRoot(); const core3 = openCore(root3);
  try {
    // 同一原始消息跨会话重复导入（同 raw+occurred），拆成三条不同方面事实：
    // 证据内容身份重叠，不得算三独立来源。
    const aspects = ['用户周末爬山次数有记录', '用户周末爬山地点有记录', '用户周末爬山装备有记录'];
    for (let i = 0; i < 3; i += 1) {
      const e = ingest(core3, `conv-r${i}`, '我周末通常去爬山锻炼身体', 5000);
      applyMemoryUpdate(core3.db, core3.store, parseMemoryUpdateRequest({
        operationId: `hf9-03-repeat-${i}`, sourceId: SRC, action: 'create',
        scope: 'global', scopeId: '*', subjectKey: `weekend_repeat_${i}`, kind: 'fact',
        text: aspects[i]!, userAuthorized: true,
        evidenceRefs: [{ eventId: e, quote: '我周末通常去爬山锻炼身体', role: 'direct' }],
      }), { owner: true });
    }
    assert.equal(search(core3, '周末 爬山 锻炼').relatedMaintenance, undefined,
      '同源复述/重复导入不升格');
  } finally { core3.close(); removeRoot(root3); }

  const root4 = tempRoot(); const core4 = openCore(root4);
  try {
    const mkClaim = (stance: string) => ({
      claim: { aspectKey: 'weekend_sport', objectKey: 'outdoor', qualifierKey: null, stance },
    });
    const e1 = ingest(core4, 'conv-a', '我周末去爬山了');
    const e2 = ingest(core4, 'conv-a', '我周末去骑行了');
    const e3 = ingest(core4, 'conv-b', '我周末没有去运动，在家休息');
    for (const [i, subject, text, ev, quote] of [
      [1, 'weekend_hiking', '用户周末爬山', e1, '我周末去爬山了'],
      [2, 'weekend_cycling', '用户周末骑行', e2, '我周末去骑行了'],
    ] as const) {
      applyMemoryUpdate(core4.db, core4.store, parseMemoryUpdateRequest({
        operationId: `hf9-03-affirm-${i}`, sourceId: SRC, action: 'create',
        scope: 'global', scopeId: '*', subjectKey: subject, kind: 'fact',
        text, userAuthorized: true,
        evidenceRefs: [{ eventId: ev, quote, role: 'direct' }],
        ...mkClaim('affirm'),
      }), { owner: true });
    }
    applyMemoryUpdate(core4.db, core4.store, parseMemoryUpdateRequest({
      operationId: 'hf9-03-counterexample', sourceId: SRC, action: 'create',
      scope: 'global', scopeId: '*', subjectKey: 'weekend_rest', kind: 'fact',
      text: '用户周末在家休息未运动', userAuthorized: true,
      evidenceRefs: [{ eventId: e3, quote: '我周末没有去运动，在家休息', role: 'direct' }],
      ...mkClaim('negate'),
    }), { owner: true });
    const r = search(core4, '周末 爬山 骑行 运动');
    assert.equal(r.relatedMaintenance?.consolidationHint, undefined,
      '反例不计入支持组，剩余两条不报足够独立');
  } finally { core4.close(); removeRoot(root4); }
});

test('HF9-03b metadata 有界：大量无关队列下 SQL 次数不增长、截断明示', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const w = weekendPending(core);
    const countSql = (fn: () => unknown): number => {
      let n = 0;
      const db = core.db as unknown as Record<string, (...a: unknown[]) => unknown>;
      const origAll = db.all.bind(core.db); const origGet = db.get.bind(core.db);
      const origRun = db.run.bind(core.db);
      db.all = (...a: unknown[]) => { n += 1; return origAll(...a); };
      db.get = (...a: unknown[]) => { n += 1; return origGet(...a); };
      db.run = (...a: unknown[]) => { n += 1; return origRun(...a); };
      try { fn(); } finally { db.all = origAll; db.get = origGet; db.run = origRun; }
      return n;
    };
    // 暖机（缓存/视图）后计数。
    search(core, '周末 爬山 骑行 羽毛球');
    const before = countSql(() => search(core, '周末 爬山 骑行 羽毛球'));
    // 无关队列规模夹具：直接插入 identity/queue 行（仅规模 setup，
    // 目标读操作仍走正式检索；不冒充正式治理历史）。
    const now = Date.now();
    core.db.transaction(() => {
      for (let i = 0; i < 200; i += 1) {
        const id = `unrelated-identity-${i}`;
        core.db.run(
          `INSERT INTO consolidation_identities(id,identity_key,scope,scope_id,topic_key,facet_key,
             entity_id,granularity,current_memory_id,verified_revision,verified_fingerprint,state,
             state_reason,state_since_ms,last_verified_ms,change_generation,processed_generation,
             created_ms,updated_ms)
           VALUES(?,?,'global','*',?,'facet',NULL,'aspect',NULL,NULL,NULL,
             'pending_verification','source_changed',?,NULL,2,0,?,?)`,
          id, `unrelated-key-${i}`, `unrelated_topic_${i}`, now, now, now);
        core.db.run(
          `INSERT INTO maintenance_queue(id,kind,dedupe_key,scope,scope_id,identity_id,
             target_generation,restore_epoch,state,priority,attempts,max_attempts,
             available_ms,created_ms,updated_ms)
           VALUES(?,'verify_consolidation',?,'global','*',?,2,?,'awaiting_foreground',0,0,3,?,?,?)`,
          `unrelated-queue-${i}`, `verify:${id}`, id, core.store.restoreEpoch(), now, now, now);
      }
    });
    let result: ReturnType<typeof search> | undefined;
    const after = countSql(() => { result = search(core, '周末 爬山 骑行 羽毛球'); });
    assert.ok(result?.relatedMaintenance);
    assert.equal(result.relatedMaintenance.items[0]?.identityId, w.identityId);
    assert.ok(result.relatedMaintenance.returned <= 3, '默认最多 3 项');
    assert.equal(result.relatedMaintenance.supplementaryTruncated, true,
      '补充扫描截断须明示，不称全量');
    assert.equal(result.relatedMaintenance.hasMore, true);
    assert.ok(after <= before + 2,
      `无关队列增长不得放大 SQL 次数：before=${before} after=${after}`);
    // limit 有界与去重。
    const limited = relatedMaintenanceForHits(core.db, core.store,
      [{ memoryId: w.m1, revision: 2 }, { memoryId: w.m2, revision: 1 }, { memoryId: w.m3, revision: 1 }],
      { ...RELATED, limit: 1, queryText: '周末' });
    assert.equal(limited?.returned, 1);
    assert.equal(new Set(limited?.items.map((i) => i.identityId)).size, 1);
  } finally { core.close(); removeRoot(root); }
});

class MockProvider implements EmbeddingProvider {
  readonly identity = {
    providerId: 'mock-provider', modelId: 'mock-emb-1', modelVersion: '1',
    dimension: 16, normalizationVersion: EMBEDDING_NORMALIZATION_VERSION,
    remote: false, userConfigured: true,
  };
  readonly maxBatch = 64;
  calls = 0;
  async embed(texts: string[]): Promise<number[][]> {
    this.calls += 1;
    return texts.map((text) => {
      const v = new Array<number>(16).fill(0);
      v[/周末|爬山|骑行|羽毛球/.test(text) ? 0 : 8] = 1;
      return v;
    });
  }
}

test('HF9-03b embedding on/off 同语义（本地 mock，不启真实后台）', async () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const w = weekendPending(core);
    const req = parseMemorySearchRequest({ query: '周末 爬山 骑行 羽毛球', limit: 10 });
    // off：runtime 未启用时 explicitSearch 与基础检索同 meta、零 provider 调用。
    const offConfig = loadEmbeddingRuntimeConfig({ dataRoot: root, env: {} });
    const offRt = new EmbeddingRuntime(core.db, core.store, { config: offConfig });
    const off = await offRt.explicitSearch(req, { management: false, relatedMaintenance: RELATED });
    assert.equal(off.augmented, false);
    assert.equal(off.result.relatedMaintenance?.items[0]?.identityId, w.identityId);
    // on：本地 mock 索引后 explicitSearch 仍带同一治理事项。
    const provider = new MockProvider();
    const onConfig = loadEmbeddingRuntimeConfig({
      dataRoot: root, env: {},
      override: {
        admission: { floor: 0.1, noOverlapFloor: 0.1, minGap: 0, minZScore: 0 },
        persistIntervalMs: 0,
        input: { enabled: true, indexPath: join(root, 'state', 'embedding-index.bin') },
      },
    });
    const onRt = new EmbeddingRuntime(core.db, core.store, { config: onConfig, provider });
    assert.equal(onRt.start().started, true);
    assert.equal(await onRt.whenIdle(), true);
    const on = await onRt.explicitSearch(req, { management: false, relatedMaintenance: RELATED });
    assert.ok(provider.calls > 0, 'mock provider 应被调用（仅本地工程链路）');
    assert.equal(on.result.relatedMaintenance?.items[0]?.identityId, w.identityId);
    assert.ok(!on.result.items.some((i) => i.memoryId === w.obsId), 'embedding 不得复活 stale 正文');
    await onRt.stop?.();
  } finally { core.close(); removeRoot(root); }
});
