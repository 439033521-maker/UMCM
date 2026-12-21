import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { parseMemorySearchRequest, parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { applyCollaborativeBatchSafe, collaborativeEvidenceView } from '../../src/core/collaborative';
import { applyMemoryUpdate } from '../../src/core/memory';
import { memorySearch } from '../../src/core/retrieve';
import { planContext, PlanCache, planWithCacheIdentity } from '../../src/core/context';
import { conversationScopeId } from '../../src/core/identity';
import {
  submitObservation, observationDetail, identityByMemory,
} from '../../src/core/observation';
import { EmbeddingRuntime, loadEmbeddingRuntimeConfig } from '../../src/runtime/embedding-runtime';
import { applyProjectWrite } from '../../src/core/task';
import { EMBEDDING_NORMALIZATION_VERSION } from '../../src/core/embedding';
import type { EmbeddingProvider } from '../../src/core/semantic';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';
import { randomUUID } from 'node:crypto';

/**
 * HF10-02 relatedMaintenance 治理提示接入统一调用权限（施工单 §4）。
 * 夹具经正式 ingest/manage/submit/project 构造；目标读走正式
 * memorySearch/planContext/HTTP search+recall/embedding explicitSearch。
 * HF9 上本文件应失败（无关 caller 返回项目治理 identity/scopeId/topic）。
 * 合成夹具不冒充真实用户历史，零模型。
 */
const SRC = 'hf10-02-src';
const OTHER = 'hf10-02-other';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const RELATED = { enabled: true, allowedScopes: ['global', 'project', 'conversation'] } as const;
let seq = 0;

function ingest(core: Core, source: string, conv: string, text: string, occurredAtMs?: number): number {
  seq += 1;
  core.store.registerSource({ sourceId: source, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(source, conv, [
    envelope(source, conv, { eventKey: `k${seq}-${randomUUID()}`, text, occurredAtMs: occurredAtMs ?? 1000 * seq }),
  ])));
  return r.committed[0]!.eventId as number;
}
function manage(core: Core, source: string, operations: unknown[]) {
  seq += 1;
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: `hf10-02-${seq}-${randomUUID()}`, sourceId: source,
    restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function createFact(
  core: Core, source: string, scope: string, scopeId: string,
  subjectKey: string, text: string, eventId: number, quote: string,
): string {
  const r = manage(core, source, [{
    opId: 'o1', action: 'create', kind: 'fact', scope, scopeId,
    subjectKey, text, reason: 'hf10-02 fixture',
    evidenceRefs: [{ eventId, quote, role: 'direct' }],
  }]);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
  return r.results[0].memoryId as string;
}
function reviseFact(
  core: Core, source: string, scope: string, scopeId: string,
  targetId: string, revision: number, text: string, eventId: number, quote: string,
): void {
  const r = manage(core, source, [{
    opId: 'o1', action: 'supersede', targetId, expectedRevision: revision,
    scope, scopeId, text, reason: 'hf10-02 revise',
    evidenceRefs: [{ eventId, quote, role: 'direct' }],
  }]);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
}
function createProject(core: Core, name: string): string {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = applyProjectWrite(core.db, core.store, {
    operationId: `hf10-02-proj-${randomUUID()}`, sourceId: SRC, action: 'create', name,
  } as never, { owner: true });
  return (r.receipt as { projectId: string }).projectId;
}
function bindProject(core: Core, projectId: string, source: string, conv: string): void {
  applyProjectWrite(core.db, core.store, {
    operationId: `hf10-02-bind-${randomUUID()}`, sourceId: source, action: 'bind', projectId,
    conversation: { sourceId: source, conversationId: conv }, userAuthorized: true,
  } as never, { owner: true });
}

type Pending = {
  facts: string[]; events: number[]; texts: string[];
  identityId: string; obsId: string; scope: string; scopeId: string;
};
/** 三独立来源事实 -> observation -> 修订首个来源 -> awaiting_foreground。 */
function seedPending(
  core: Core, scope: string, scopeId: string, topicKey: string,
  entries: { source: string; conv: string; subject: string; raw: string; text: string }[],
  reviseEntry: { source: string; conv: string; raw: string; text: string },
): Pending {
  const events = entries.map((e) => ingest(core, e.source, e.conv, e.raw));
  const facts = entries.map((e, i) => createFact(
    core, e.source, scope, scopeId, e.subject, e.text, events[i]!, e.raw));
  const claim = { objectKey: 'sample', qualifierKey: null, stance: 'affirm' as const };
  const sub = submitObservation(core.db, core.store, {
    scope: scope as never, scopeId, topicKey, facetKey: 'sample_pattern',
    granularity: 'aspect', kind: 'fact', text: `${topicKey} 样本限定归纳`,
    sources: facts.map((memoryId) => ({ memoryId, revision: 1, role: 'support' as const, required: true, claim })),
    evidenceRefs: events.map((eventId, i) => ({ eventId, quote: entries[i]!.raw, role: 'direct' as const })),
    reason: 'hf10-02 fixture', restoreEpoch: core.store.restoreEpoch(),
  });
  assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
  const revEvent = ingest(core, reviseEntry.source, reviseEntry.conv, reviseEntry.raw);
  reviseFact(core, reviseEntry.source, scope, scopeId, facts[0]!, 1,
    reviseEntry.text, revEvent, reviseEntry.raw);
  assert.equal(identityByMemory(core.db, sub.memoryId as string)?.state, 'pending_verification');
  return {
    facts, events, texts: entries.map((e) => e.raw),
    identityId: sub.identityId as string, obsId: sub.memoryId as string, scope, scopeId,
  };
}
function projectPending(core: Core, projectId: string, conv: string, variant: 'a' | 'b'): Pending {
  // conv 与 conv2 均绑定同一项目（跨会话取证）；绑定前先 ingest 建会话记录。
  const conv2 = `${conv}-2`;
  ingest(core, SRC, conv, variant === 'a' ? '项目甲会话开场白' : '项目乙会话开场白');
  ingest(core, SRC, conv2, variant === 'a' ? '项目甲另一会话开场白' : '项目乙另一会话开场白');
  bindProject(core, projectId, SRC, conv);
  bindProject(core, projectId, SRC, conv2);
  if (variant === 'a') {
    return seedPending(core, 'project', projectId, 'weekend_activity', [
      { source: SRC, conv, subject: 'proj_a_run', raw: '项目里第一次在清晨跑步训练', text: '项目成员在河滨步道清晨跑步五公里配速稳定' },
      { source: SRC, conv: conv2, subject: 'proj_a_swim', raw: '项目里第二次在清晨游泳训练', text: '项目成员在室内泳池清晨游泳一千米自由泳' },
      { source: SRC, conv, subject: 'proj_a_yoga', raw: '项目里第三次在清晨瑜伽训练', text: '项目成员在天台清晨瑜伽拉伸四十分钟' },
    ], { source: SRC, conv, raw: '项目里第四次在清晨跑步训练', text: '项目成员在河滨步道清晨跑步累计四次' });
  }
  return seedPending(core, 'project', projectId, 'night_strength', [
    { source: SRC, conv, subject: 'proj_b_lift', raw: '乙项目夜晚举铁训练第一次', text: '乙项目成员夜晚在力量区举铁卧推八十公斤' },
    { source: SRC, conv: conv2, subject: 'proj_b_squat', raw: '乙项目夜晚深蹲训练第二次', text: '乙项目成员夜晚深蹲架训练下肢力量' },
    { source: SRC, conv, subject: 'proj_b_dead', raw: '乙项目夜晚硬拉训练第三次', text: '乙项目成员夜晚硬拉平台训练后链肌群' },
  ], { source: SRC, conv, raw: '乙项目夜晚举铁训练第四次', text: '乙项目成员夜晚在力量区举铁卧推八十公斤四次' });
}
function globalPending(core: Core): Pending {
  return seedPending(core, 'global', '*', 'weekend_activity', [
    { source: SRC, conv: 'conv-a', subject: 'weekend_hiking', raw: '我这个月已经第三次在周末去爬山了', text: '用户本月已三次在周末爬山' },
    { source: SRC, conv: 'conv-a', subject: 'weekend_cycling', raw: '上周末我又去骑行了四十公里', text: '用户上周末骑行四十公里' },
    { source: SRC, conv: 'conv-b', subject: 'weekend_badminton', raw: '上上周末我参加了社区羽毛球活动', text: '用户上上周末参加社区羽毛球活动' },
  ], { source: SRC, conv: 'conv-b', raw: '这个月我第四次在周末去爬山了', text: '用户本月已四次在周末爬山' });
}
type Caller = { sourceId?: string | null; conversationId?: string | null; trusted?: boolean };
function search(
  core: Core, query: string,
  opts: { caller?: Caller; callerSourceId?: string | null; management?: boolean; extra?: Record<string, unknown> } = {},
) {
  return memorySearch(core.db, parseMemorySearchRequest({ query, limit: 10, ...(opts.extra ?? {}) }), {
    management: opts.management ?? false, store: core.store,
    ...(opts.callerSourceId !== undefined ? { callerSourceId: opts.callerSourceId } : {}),
    ...(opts.caller !== undefined ? { callerContext: opts.caller } : {}),
    relatedMaintenance: RELATED,
  });
}
const trusted = (sourceId: string, conversationId: string): Caller =>
  ({ sourceId, conversationId, trusted: true });

test('HF10-02 复现关闭：无关/未绑定/冒充 caller 无项目 meta，绑定 A 可见、B 不可见（dependency+topic）', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const projA = createProject(core, 'HF10-02 项目甲');
    const projB = createProject(core, 'HF10-02 项目乙');
    const a = projectPending(core, projA, 'conv-pa', 'a');
    const b = projectPending(core, projB, 'conv-pb', 'b');
    ingest(core, SRC, 'live', '当前会话普通开场白');
    ingest(core, OTHER, 'conv-pa', '陌生来源同名会话开场白');

    // 施工单原样复现口径：management:false + unrelated-adapter。
    const repro = search(core, '清晨 跑步 游泳 瑜伽 训练', { callerSourceId: 'unrelated-adapter' });
    assert.ok(a.facts.every((id) => repro.items.some((i) => i.memoryId === id)),
      '普通旧检索结果不变（项目事实仍命中）');
    assert.equal(repro.relatedMaintenance, undefined, '无关 caller 不得见项目治理 meta');

    // 无 caller / 未绑定会话 / 陌生 source 同名会话 / 未核验 pair / projectId 冒充。
    for (const [label, r] of [
      ['no-caller', search(core, '清晨 跑步 游泳 瑜伽 训练')],
      ['unbound-live', search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'live') })],
      ['stranger-source', search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(OTHER, 'conv-pa') })],
      ['untrusted-pair', search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: { sourceId: SRC, conversationId: 'conv-pa', trusted: false } })],
      ['projectId-claim', search(core, '清晨 跑步 游泳 瑜伽 训练', { extra: { projectId: projA } })],
      ['conversation-filter-claim', search(core, '清晨 跑步 游泳 瑜伽 训练', {
        extra: { conversation: { sourceId: SRC, conversationId: 'conv-pa' } },
      })],
    ] as const) {
      assert.equal(r.relatedMaintenance, undefined, `${label} 不得见项目 meta`);
    }
    // owner_audit 不冒充普通治理。
    assert.equal(search(core, '清晨 跑步 游泳 瑜伽 训练', { management: true }).relatedMaintenance, undefined);

    // 绑定 A 的 caller pair：dependency 路径可见。
    const boundA = search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pa') });
    assert.equal(boundA.relatedMaintenance?.items[0]?.identityId, a.identityId);
    assert.equal(boundA.relatedMaintenance?.items[0]?.scopeId, projA);
    assert.equal(boundA.relatedMaintenance?.items[0]?.relation, 'dependency');
    // 绑定 B 的 caller 关键词真命中 A：A meta 不可见（同页 B 命中只给 B meta）。
    const bCallerQueryA = search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pb') });
    assert.ok(bCallerQueryA.items.some((i) => i.scopeId === projA), '关键词真命中 A');
    assert.ok(!(bCallerQueryA.relatedMaintenance?.items ?? [])
      .some((i) => i.identityId === a.identityId), 'B caller 不得见 A meta');
    assert.ok(!JSON.stringify(bCallerQueryA.relatedMaintenance ?? null).includes(projA));
    const hitB = search(core, '夜晚 举铁 深蹲 硬拉 训练', { caller: trusted(SRC, 'conv-pa') });
    assert.ok(hitB.items.length >= 3 && hitB.items.every((i) => i.scopeId === projB),
      '关键词必须真命中 B');
    assert.equal(hitB.relatedMaintenance, undefined, 'A caller 不得见 B meta');
    assert.equal(search(core, '夜晚 举铁 深蹲 硬拉 训练', { caller: trusted(SRC, 'conv-pb') })
      .relatedMaintenance?.items[0]?.identityId, b.identityId);

    // topic 路径：同项目主题事实（非依赖来源）命中，授权口径相同。
    const eTopic = ingest(core, SRC, 'conv-pa', '我的周末活动安排表放在书桌抽屉里');
    const topicFact = createFact(core, SRC, 'project', projA, 'weekend_activity',
      '周末活动安排表放在书桌抽屉里', eTopic, '我的周末活动安排表放在书桌抽屉里');
    const topicBound = search(core, '安排表 书桌抽屉', { caller: trusted(SRC, 'conv-pa') });
    assert.ok(topicBound.items.some((i) => i.memoryId === topicFact));
    assert.equal(topicBound.relatedMaintenance?.items[0]?.identityId, a.identityId);
    assert.equal(topicBound.relatedMaintenance?.items[0]?.relation, 'topic');
    assert.equal(search(core, '安排表 书桌抽屉', { caller: trusted(SRC, 'live') })
      .relatedMaintenance, undefined, 'topic 路径未绑定不可见');

    // 分页逐页重算：绑定 caller limit=1 至少一页带 meta，未绑定永无。
    {
      let cursor: string | undefined;
      let metaPages = 0;
      for (let page = 0; page < 10; page += 1) {
        const r = search(core, '清晨 跑步 游泳 瑜伽 训练', {
          caller: trusted(SRC, 'conv-pa'),
          extra: { limit: 1, ...(cursor !== undefined ? { cursor } : {}) },
        });
        if ((r.relatedMaintenance?.items ?? []).some((i) => i.identityId === a.identityId)) metaPages += 1;
        cursor = r.nextCursor;
        if (cursor === undefined) break;
      }
      assert.ok(metaPages >= 1, '分页中相关页应带 meta');
    }
    // 切换绑定到 B 后 A meta 立即不可见、B 可见；解绑（状态布置）后均不可见。
    bindProject(core, projB, SRC, 'conv-pa');
    const afterSwitch = search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pa') });
    assert.ok(!(afterSwitch.relatedMaintenance?.items ?? [])
      .some((i) => i.identityId === a.identityId), '切换项目后旧项目 meta 不可见');
    assert.ok(!JSON.stringify(afterSwitch.relatedMaintenance ?? null).includes(projA));
    assert.equal(search(core, '夜晚 举铁 深蹲 硬拉 训练', { caller: trusted(SRC, 'conv-pa') })
      .relatedMaintenance?.items[0]?.identityId, b.identityId);
    core.db.run('UPDATE conversations SET project_id=NULL WHERE source_id=? AND native_id=?', SRC, 'conv-pa');
    assert.equal(search(core, '夜晚 举铁 深蹲 硬拉 训练', { caller: trusted(SRC, 'conv-pa') })
      .relatedMaintenance, undefined, '解绑后不可见');
    // 停用（archive）项目：绑定仍在但项目非 active，不可见。
    bindProject(core, projA, SRC, 'conv-pa');
    assert.ok(search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pa') })
      .relatedMaintenance);
    applyProjectWrite(core.db, core.store, {
      operationId: `hf10-02-archive-${randomUUID()}`, sourceId: SRC, action: 'archive', projectId: projA,
    } as never, { owner: true });
    assert.equal(search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pa') })
      .relatedMaintenance, undefined, '项目停用后不可见');
  } finally { core.close(); removeRoot(root); }
});

test('HF10-02 conversation pair 严格完整匹配，global 正例与混合 hasMore/配额不泄露', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const convScopeId = conversationScopeId(SRC, 'conv-a');
    const convPending = seedPending(core, 'conversation', convScopeId, 'morning_routine', [
      { source: SRC, conv: 'conv-a', subject: 'routine_wake', raw: '我每天六点起床晨读', text: '用户每天六点起床晨读' },
      { source: SRC, conv: 'conv-a', subject: 'routine_run', raw: '我晨读后去晨跑三公里', text: '用户晨读后晨跑三公里' },
      { source: SRC, conv: 'conv-a', subject: 'routine_note', raw: '我晨跑后写晨间笔记', text: '用户晨跑后写晨间笔记' },
    ], { source: SRC, conv: 'conv-a', raw: '我改成五点半起床晨读', text: '用户五点半起床晨读' });
    ingest(core, SRC, 'conv-b', '另一会话开场白');
    ingest(core, OTHER, 'conv-a', '异源同名会话开场白');
    const q = '晨读 晨跑 晨间笔记';
    assert.equal(search(core, q, { caller: trusted(SRC, 'conv-a') })
      .relatedMaintenance?.items[0]?.identityId, convPending.identityId, '正确 pair 可见');
    assert.equal(search(core, q, { caller: trusted(SRC, 'conv-b') }).relatedMaintenance, undefined,
      '同 source 其他会话不可见');
    assert.equal(search(core, q, { caller: trusted(OTHER, 'conv-a') }).relatedMaintenance, undefined,
      '异 source 同名 conversation 不可见');
    assert.equal(search(core, q).relatedMaintenance, undefined, '无上下文不可见');

    // global 正例（无可信上下文老请求仍得普通 global meta）+ 项目混合。
    const g = globalPending(core);
    const projA = createProject(core, 'HF10-02 混合项目');
    const a = projectPending(core, projA, 'conv-pa', 'a');
    ingest(core, SRC, 'live', '混合查询当前会话开场白');
    const mixedQuery = '周末 爬山 骑行 羽毛球 清晨 跑步 游泳 瑜伽';
    const unbound = search(core, mixedQuery, { caller: trusted(SRC, 'live') });
    assert.ok(unbound.items.some((i) => i.scopeId === projA), '普通结果含项目事实（旧语义）');
    assert.equal(unbound.relatedMaintenance?.total, 1, '未授权候选不占配额/计数');
    assert.equal(unbound.relatedMaintenance?.hasMore, false, 'hasMore 只反映允许集合');
    assert.equal(unbound.relatedMaintenance?.items[0]?.identityId, g.identityId);
    assert.ok(!JSON.stringify(unbound.relatedMaintenance).includes(projA), 'meta 不泄露项目 ID');
    assert.ok(!JSON.stringify(unbound.relatedMaintenance).includes(a.identityId));
    const bound = search(core, mixedQuery, { caller: trusted(SRC, 'conv-pa') });
    assert.equal(bound.relatedMaintenance?.total, 2);
    assert.deepEqual(new Set(bound.relatedMaintenance?.items.map((i) => i.identityId)),
      new Set([g.identityId, a.identityId]));
    // 开关关闭/allowedScopes 收紧保持原门禁。
    const off = memorySearch(core.db, parseMemorySearchRequest({ query: mixedQuery, limit: 10 }), {
      management: false, store: core.store, callerContext: trusted(SRC, 'conv-pa'),
      relatedMaintenance: { enabled: false },
    });
    assert.equal(off.relatedMaintenance, undefined);
  } finally { core.close(); removeRoot(root); }
});

test('HF10-02 归纳指引（T07）只基于授权命中；分页逐页重算且 cursor 不绑 callerContext', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const projA = createProject(core, 'HF10-02 指引项目');
    ingest(core, SRC, 'conv-pa', '指引项目会话开场白');
    bindProject(core, projA, SRC, 'conv-pa');
    const pTexts = ['项目里第一次在清晨跑步训练', '项目里第二次在清晨游泳训练', '项目里第三次在清晨瑜伽训练'];
    const pEvents = pTexts.map((t) => ingest(core, SRC, 'conv-pa', t));
    const pFactTexts = ['项目成员在河滨步道清晨跑步五公里配速稳定',
      '项目成员在室内泳池清晨游泳一千米自由泳', '项目成员在天台清晨瑜伽拉伸四十分钟'];
    const pFacts = pTexts.map((t, i) => createFact(core, SRC, 'project', projA,
      `hint_proj_${i}`, pFactTexts[i]!, pEvents[i]!, t));
    const gTexts = ['我这个月已经第三次在周末去爬山了', '上周末我又去骑行了四十公里', '上上周末我参加了社区羽毛球活动'];
    const gEvents = gTexts.map((t, i) => ingest(core, SRC, i === 2 ? 'conv-b' : 'conv-a', t));
    const gFacts = gTexts.map((t, i) => createFact(core, SRC, 'global', '*',
      ['weekend_hiking', 'weekend_cycling', 'weekend_badminton'][i]!,
      ['用户本月已三次在周末爬山', '用户上周末骑行四十公里', '用户上上周末参加社区羽毛球活动'][i]!,
      gEvents[i]!, t));
    ingest(core, SRC, 'live', '指引查询当前会话开场白');

    const query = '周末 爬山 骑行 羽毛球 清晨 跑步 游泳 瑜伽 训练';
    const unbound = memorySearch(core.db,
      parseMemorySearchRequest({ query, limit: 10, topicHints: ['周末活动'] }), {
        management: false, store: core.store, callerContext: trusted(SRC, 'live'),
        relatedMaintenance: RELATED,
      });
    const hint = unbound.relatedMaintenance?.consolidationHint;
    assert.ok(hint, '合法 global 三独立来源仍给 T07 指引');
    assert.equal(hint.scope, 'global');
    assert.deepEqual(new Set(hint.sourceMemoryIds), new Set(gFacts));
    assert.ok(!JSON.stringify(unbound.relatedMaintenance).includes(projA));
    // 只有项目命中时未绑定无指引，绑定后指引为项目 scope。
    const projOnlyUnbound = search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'live') });
    assert.equal(projOnlyUnbound.relatedMaintenance, undefined);
    const projOnlyBound = search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pa') });
    assert.equal(projOnlyBound.relatedMaintenance?.consolidationHint?.scope, 'project');
    assert.deepEqual(new Set(projOnlyBound.relatedMaintenance?.consolidationHint?.sourceMemoryIds),
      new Set(pFacts));

    // 分页：limit=1 逐页，绑定 caller 至少一页有 meta，未绑定永无；
    // 同一 cursor 换 callerContext 可续页（指纹不绑治理上下文），meta 逐页重算。
    const page1 = search(core, '清晨 跑步 游泳 瑜伽 训练',
      { caller: trusted(SRC, 'conv-pa'), extra: { limit: 1 } });
    assert.ok(page1.nextCursor);
    const page2Unbound = search(core, '清晨 跑步 游泳 瑜伽 训练',
      { caller: trusted(SRC, 'live'), extra: { limit: 1, cursor: page1.nextCursor } });
    assert.equal(page2Unbound.items.length, 1);
    assert.equal(page2Unbound.relatedMaintenance, undefined, '上一页权限不带到下一页');
    // 注：hint 需同页 ≥3 授权命中，limit=1 分页无 hint 属既有语义；
    // dependency 分页 meta 见首个用例。
  } finally { core.close(); removeRoot(root); }
});

test('HF10-02 context 缓存按当前权限重算；绑定变化不继承旧项目 meta', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const projA = createProject(core, 'HF10-02 缓存项目');
    const a = projectPending(core, projA, 'conv-pa', 'a');
    const cache = new PlanCache();
    const req = {
      sourceId: SRC, conversationId: 'conv-pa', turnKey: 't1', requestKey: 'hf10-02-cache',
      mode: 'tool' as const, userText: '清晨跑步游泳瑜伽训练安排', maxExtraTokens: 1200,
    };
    const first = planWithCacheIdentity(core.db, core.store, cache, req, Date.now(), {
      observationRecallEnabled: false, relatedMaintenance: RELATED,
      callerContext: trusted(SRC, 'conv-pa'),
    });
    assert.equal(first.plan.relatedMaintenance?.items[0]?.identityId, a.identityId,
      `context tool 应带项目 meta，blocks=${JSON.stringify(first.plan.blocks)}`);
    // 同一缓存计划、不可信 caller：meta 整体重算删除，块哈希不变。
    const untrusted = planWithCacheIdentity(core.db, core.store, cache, req, Date.now(), {
      observationRecallEnabled: false, relatedMaintenance: RELATED,
      callerContext: { sourceId: SRC, conversationId: 'conv-pa', trusted: false },
    });
    assert.equal(untrusted.plan.relatedMaintenance, undefined);
    assert.equal(untrusted.plan.blockSha256, first.plan.blockSha256);
    assert.equal(untrusted.plan.planId, first.plan.planId);
    // 解绑后同一缓存计划重算无 meta（状态布置：直接清绑定列）。
    core.db.run('UPDATE conversations SET project_id=NULL WHERE source_id=? AND native_id=?', SRC, 'conv-pa');
    const afterUnbind = planWithCacheIdentity(core.db, core.store, cache, req, Date.now(), {
      observationRecallEnabled: false, relatedMaintenance: RELATED,
      callerContext: trusted(SRC, 'conv-pa'),
    });
    assert.equal(afterUnbind.plan.relatedMaintenance, undefined, '缓存不继承旧项目治理对象');
    assert.equal(afterUnbind.plan.blockSha256, first.plan.blockSha256);
    // dynamic 永不附加。
    const dyn = planContext(core.db, core.store, { ...req, mode: 'dynamic', requestKey: 'hf10-02-dyn' },
      Date.now(), {
        observationRecallEnabled: false, relatedMaintenance: RELATED,
        callerContext: trusted(SRC, 'conv-pa'),
      });
    assert.equal(dyn.relatedMaintenance, undefined);
  } finally { core.close(); removeRoot(root); }
});

test('HF10-02 T09 合法依赖跨会话取证 reverify 闭环、generation/done/控制 release', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const projA = createProject(core, 'HF10-02 T09 项目');
    const a = projectPending(core, projA, 'conv-pa', 'a');
    const before = search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pa') });
    const item = before.relatedMaintenance!.items[0]!;
    assert.equal(item.identityId, a.identityId);
    const gen1 = item.expectedGeneration;
    // 三条合法当前依赖逐一 linked_current 取原文（caller 绑定会话，
    // 含另一绑定会话 conv-pa-2 的来源，跨会话精确版本）。
    for (const target of item.path.evidence.targets) {
      const view = collaborativeEvidenceView(core.db, core.store, {
        conversationId: 'conv-pa', sourceId: SRC, targetMemoryId: target.memoryId,
        targetRevision: target.revision, targetEvidenceMode: 'linked_current',
        callerTrusted: true, allowedScopes: ON.scopes,
        restoreEpoch: core.store.restoreEpoch(),
      });
      assert.equal(view.target?.status, 'linked_available', JSON.stringify(view.target));
      assert.ok(view.items.some((i) => i.linkedToTarget), '应取得绑定原文');
    }
    // generation 前进：再修订另一来源，meta 反映新 generation。
    const e5 = ingest(core, SRC, 'conv-pa-2', '项目里下周清晨游泳训练加量');
    reviseFact(core, SRC, 'project', projA, a.facts[1]!, 1,
      '项目成员在室内泳池清晨游泳加量到一千五百米', e5, '项目里下周清晨游泳训练加量');
    const gen2 = search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pa') })
      .relatedMaintenance!.items[0]!.expectedGeneration;
    assert.ok(gen2 > gen1, `generation 应前进 ${gen1} -> ${gen2}`);
    // 控制：forget topic 事实形成阻断后不提示，release 后恢复（绑定 caller）。
    const eTopic = ingest(core, SRC, 'conv-pa', '周末活动这个主题不要再提了');
    const topicFact = createFact(core, SRC, 'project', projA, 'weekend_activity',
      '项目周末活动主题待处理', eTopic, '周末活动这个主题不要再提了');
    const forgotten = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: `hf10-02-forget-topic-${randomUUID()}`, sourceId: SRC, action: 'forget',
      scope: 'project', scopeId: projA, targetId: topicFact, expectedRevision: 1, userAuthorized: true,
    }), { owner: true });
    assert.equal(search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pa') })
      .relatedMaintenance, undefined, 'topic 受阻断控制时不提示');
    applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: `hf10-02-release-topic-${randomUUID()}`, sourceId: SRC, action: 'release',
      scope: 'project', scopeId: projA, controlId: forgotten.controlId, userAuthorized: true,
    }), { owner: true });
    assert.ok(search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pa') })
      .relatedMaintenance, 'release 后恢复提示');
    // reverify 提交（当前来源精确 revision + 原文 quote）后队列 done、不再提示。
    // release 后以新摄入证据修订各来源（旧事件受 control cutoff 约束，
    // 不冒充 release 后新支持），再以新 revision 复验。
    const fresh = [
      { conv: 'conv-pa', raw: '项目里第五次在清晨跑步训练完成', text: '项目成员在河滨步道清晨跑步累计五次', from: 2 },
      { conv: 'conv-pa-2', raw: '项目里清晨游泳训练完成一千五百米', text: '项目成员在室内泳池清晨游泳完成一千五百米', from: 2 },
      { conv: 'conv-pa', raw: '项目里清晨瑜伽训练完成五十分钟', text: '项目成员在天台清晨瑜伽拉伸五十分钟', from: 1 },
    ];
    const currentEvents = fresh.map((f, i) => {
      const eventId = ingest(core, SRC, f.conv, f.raw, Date.now() + seq);
      reviseFact(core, SRC, 'project', projA, a.facts[i]!, f.from, f.text, eventId, f.raw);
      return eventId;
    });
    const detail = observationDetail(core.db, core.store, a.identityId);
    const claim = { objectKey: 'sample', qualifierKey: null, stance: 'affirm' as const };
    const quotes = fresh.map((f) => f.raw);
    const final = submitObservation(core.db, core.store, {
      scope: 'project', scopeId: projA, topicKey: 'weekend_activity', facetKey: 'sample_pattern',
      granularity: 'aspect', kind: 'fact', text: '项目清晨训练样本限定归纳（复验）',
      sources: a.facts.map((memoryId, i) => ({
        memoryId, revision: fresh[i]!.from + 1, role: 'support' as const, required: true, claim,
      })),
      evidenceRefs: currentEvents.map((eventId, i) => ({
        eventId, quote: quotes[i]!, role: 'direct' as const,
      })),
      reason: 'hf10-02 reverify', restoreEpoch: core.store.restoreEpoch(),
      reverify: true, expectedGeneration: detail.changeGeneration as number,
    });
    assert.equal(final.outcome, 'applied', JSON.stringify(final));
    assert.equal(observationDetail(core.db, core.store, a.identityId).state, 'active');
    assert.equal(core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
      a.identityId)?.n, 0, 'queue done');
    assert.equal(search(core, '清晨 跑步 游泳 瑜伽 训练', { caller: trusted(SRC, 'conv-pa') })
      .relatedMaintenance, undefined, 'done 后不持续提示');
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
  constructor(private readonly failQuery?: string) {}
  async embed(texts: string[]): Promise<number[][]> {
    this.calls += 1;
    if (this.failQuery !== undefined && texts.some((t) => t === this.failQuery)) {
      throw new Error('mock provider query failure');
    }
    return texts.map((text) => {
      const v = new Array<number>(16).fill(0);
      v[/清晨|跑步|游泳|瑜伽/.test(text) ? 0 : 8] = 1;
      return v;
    });
  }
}

test('HF10-02 embedding on/off/fallback 同权限（本地 mock）', async () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const projA = createProject(core, 'HF10-02 embedding 项目');
    const a = projectPending(core, projA, 'conv-pa', 'a');
    ingest(core, SRC, 'live', 'embedding 当前会话开场白');
    const query = '清晨 跑步 游泳 瑜伽 训练';
    const req = parseMemorySearchRequest({ query, limit: 10 });
    const boundOpts = {
      management: false, callerSourceId: SRC,
      callerContext: trusted(SRC, 'conv-pa'), relatedMaintenance: RELATED,
    };
    const unboundOpts = {
      management: false, callerSourceId: SRC,
      callerContext: trusted(SRC, 'live'), relatedMaintenance: RELATED,
    };
    // off
    const offRt = new EmbeddingRuntime(core.db, core.store, {
      config: loadEmbeddingRuntimeConfig({ dataRoot: root, env: {} }),
    });
    assert.equal((await offRt.explicitSearch(req, boundOpts)).result
      .relatedMaintenance?.items[0]?.identityId, a.identityId);
    assert.equal((await offRt.explicitSearch(req, unboundOpts)).result.relatedMaintenance, undefined);
    // on（mock 索引）
    const onConfig = loadEmbeddingRuntimeConfig({
      dataRoot: root, env: {},
      override: {
        admission: { floor: 0.1, noOverlapFloor: 0.1, minGap: 0, minZScore: 0 },
        persistIntervalMs: 0,
        input: { enabled: true, indexPath: join(root, 'state', 'embedding-index.bin') },
      },
    });
    const provider = new MockProvider();
    const onRt = new EmbeddingRuntime(core.db, core.store, { config: onConfig, provider });
    assert.equal(onRt.start().started, true);
    assert.equal(await onRt.whenIdle(), true);
    const onBound = await onRt.explicitSearch(req, boundOpts);
    assert.ok(provider.calls > 0);
    assert.equal(onBound.result.relatedMaintenance?.items[0]?.identityId, a.identityId);
    const onUnbound = await onRt.explicitSearch(req, unboundOpts);
    assert.ok(onUnbound.result.items.length >= 3, 'embedding 普通结果不变');
    assert.equal(onUnbound.result.relatedMaintenance, undefined, 'embedding on 不放大治理权限');
    await onRt.stop?.();
    // fallback：provider 查询失败降级基础路径，权限口径不变。
    const failProvider = new MockProvider(query);
    const fbRt = new EmbeddingRuntime(core.db, core.store, { config: onConfig, provider: failProvider });
    assert.equal(fbRt.start().started, true);
    assert.equal(await fbRt.whenIdle(), true);
    const fbBound = await fbRt.explicitSearch(req, boundOpts);
    assert.equal(fbBound.result.relatedMaintenance?.items[0]?.identityId, a.identityId,
      'fallback 绑定 caller 仍可见');
    const fbUnbound = await fbRt.explicitSearch(req, unboundOpts);
    assert.equal(fbUnbound.result.relatedMaintenance, undefined, 'fallback 未绑定不可见');
    await fbRt.stop?.();
  } finally { core.close(); removeRoot(root); }
});

test('HF10-02 真实 HTTP search/recall：绑定核验、冒充/owner/开关与 capability', async () => {
  const root = tempRoot(); const core = openCore(root);
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const projA = createProject(core, 'HF10-02 HTTP 项目');
  const a = projectPending(core, projA, 'conv-pa', 'a');
  const g = globalPending(core);
  ingest(core, SRC, 'live', 'HTTP 当前会话开场白');
  ingest(core, OTHER, 'conv-pa', 'HTTP 异源同名会话开场白');
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs,
    logger: new Logger(paths.logsDir),
    runtime: {
      instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0,
    },
    secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    sourceBindings: { adapterSourceId: SRC },
    onStop: () => server.close(),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, token = secrets.adapterToken) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any };
  };
  try {
    const capsRes = await fetch(`${base}/v1/memory/capabilities`, {
      headers: { authorization: `Bearer ${secrets.adapterToken}` },
    });
    const caps = (await capsRes.json() as any).data;
    assert.equal(caps.relatedMaintenanceCallerV1, true);
    assert.equal(caps.relatedMaintenanceV1, true);

    const query = '清晨 跑步 游泳 瑜伽 训练';
    const bound = await post('/v1/memory/search', {
      query, limit: 10, callerContext: { conversationId: 'conv-pa', sourceId: SRC },
    });
    assert.equal(bound.status, 200, JSON.stringify(bound.json));
    assert.equal(bound.json.data.relatedMaintenance?.items[0]?.identityId, a.identityId);
    for (const [label, body, token] of [
      ['no-callerContext', { query, limit: 10 }, secrets.adapterToken],
      ['unbound-conv', { query, limit: 10, callerContext: { conversationId: 'live', sourceId: SRC } }, secrets.adapterToken],
      ['source-spoof', { query, limit: 10, callerContext: { conversationId: 'conv-pa', sourceId: OTHER } }, secrets.adapterToken],
      ['projectId-claim', { query, limit: 10, projectId: projA }, secrets.adapterToken],
      ['owner-audit', { query, limit: 10, callerContext: { conversationId: 'conv-pa', sourceId: SRC } }, secrets.ownerToken],
    ] as const) {
      const r = await post('/v1/memory/search', body, token);
      assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
      assert.ok(r.json.data.items.length >= 3, `${label} 普通结果不变`);
      assert.equal(r.json.data.relatedMaintenance, undefined, `${label} 不得见项目 meta`);
    }
    // callerContext 未知子字段严格拒绝（不静默吞）。
    const bad = await post('/v1/memory/search', {
      query, callerContext: { conversationId: 'conv-pa', projectId: projA },
    });
    assert.equal(bad.status, 400, JSON.stringify(bad.json));
    // global 正例经 HTTP 无 callerContext 仍可见。
    const globalHttp = await post('/v1/memory/search', { query: '周末 爬山 骑行 羽毛球', limit: 10 });
    assert.equal(globalHttp.json.data.relatedMaintenance?.items[0]?.identityId, g.identityId);

    // recall(tool)：绑定会话可见项目 meta；未绑定/异源自报/owner 不可见。
    const recall = (sourceId: string, conversationId: string, requestKey: string, token = secrets.adapterToken) =>
      post('/v1/recall', {
        sourceId, conversationId, turnKey: 't1', requestKey, mode: 'tool',
        userText: '清晨跑步游泳瑜伽训练安排', maxExtraTokens: 1200,
      }, token);
    const recallBound = await recall(SRC, 'conv-pa', 'hf10-02-recall-bound');
    assert.equal(recallBound.status, 200, JSON.stringify(recallBound.json));
    assert.equal(recallBound.json.data.relatedMaintenance?.items[0]?.identityId, a.identityId,
      `recall 绑定应带项目 meta：${JSON.stringify(recallBound.json.data)}`);
    for (const [label, r] of [
      ['unbound', await recall(SRC, 'live', 'hf10-02-recall-live')],
      ['source-mismatch', await recall(OTHER, 'conv-pa', 'hf10-02-recall-other')],
      ['owner', await recall(SRC, 'conv-pa', 'hf10-02-recall-owner', secrets.ownerToken)],
    ] as const) {
      assert.equal(r.status, 200, `${label}: ${JSON.stringify(r.json)}`);
      const rm = r.json.data.relatedMaintenance;
      assert.ok(rm === undefined
        || !rm.items.some((i: any) => i.identityId === a.identityId),
      `${label} recall 不得见项目 meta`);
      assert.ok(!JSON.stringify(rm ?? null).includes(projA), `${label} meta 不泄露项目 ID`);
    }
    // dynamic 不附加。
    const dyn = await post('/v1/recall', {
      sourceId: SRC, conversationId: 'conv-pa', turnKey: 't1',
      requestKey: 'hf10-02-recall-dyn', mode: 'dynamic',
      userText: '清晨跑步游泳瑜伽训练安排', maxExtraTokens: 1200,
    });
    // dynamic 可能因来源未登记 verified 能力被拒；若成功则无 meta。
    if (dyn.status === 200) assert.equal(dyn.json.data.relatedMaintenance, undefined);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    core.close(); removeRoot(root);
  }
});
