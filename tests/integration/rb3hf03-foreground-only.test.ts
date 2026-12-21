import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { parseMemorySearchRequest } from '../../src/contracts/memory';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { memorySearch } from '../../src/core/retrieve';
import { searchHistory, parseSearchInput } from '../../src/core/search';
import { buildStatus } from '../../src/core/diagnostics';
import { ExtractionScheduler } from '../../src/core/extract';
import {
  observationCandidates, observationDetail, submitObservation,
  observationMaintenanceForegroundItems, observationCurrentEligible, identityByMemory,
} from '../../src/core/observation';
import { DEFAULT_MODEL_CONFIG, buildModelClient } from '../../src/runtime/model';
import { loadEmbeddingRuntimeConfig } from '../../src/runtime/embedding-runtime';

/**
 * HF03 纯前台 Agent 主运行验收（施工单 §3.3）：零后台模型（默认配置）下
 * 模拟宿主验证——事件摄入归档、跨会话读取、前台 create/更正/附证据、
 * Observation candidates/detail/submit/reverify、来源修订后归纳失效+
 * 前台复验+维护队列收尾、三独立证据样本限定归纳、低价值闲聊不误写、
 * 无额外模型请求、旧 worker 状态真实显示不阻塞。
 * 模拟宿主只证明通路，不宣称真实模型已按策略自主操作；embedding=false。
 * 旧提取器是既有可选能力：paused_no_model 为纯前台预期状态，不是故障；
 * 积压如实计数，不清空/吞掉/伪造静稳。
 */
const SRC = 'hf03-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};

function ingest(core: Core, conv: string, events: { key: string; text: string; actor?: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, conv, events.map((e, i) =>
    envelope(SRC, conv, {
      eventKey: e.key, text: e.text, occurredAtMs: 1000 * (i + 1),
      ...(e.actor !== undefined ? { actor: e.actor as never } : {}),
    })))));
  return r.committed.map((c) => c.eventId as number);
}
function manage(core: Core, batchId: string, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function createOp(subjectKey: string, text: string, eventId: number, quote: string,
  extra: Record<string, unknown> = {}) {
  return {
    opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey, text,
    reason: 'hf03 foreground', evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  };
}
/** 零后台调度器：默认配置不构造模型客户端，worker 恒 paused_no_model。 */
function zeroBackgroundScheduler(core: Core): ExtractionScheduler {
  const model = buildModelClient(DEFAULT_MODEL_CONFIG, undefined);
  assert.equal(model, null, '默认配置不得构造后台模型客户端');
  return new ExtractionScheduler(core.db, core.store, model);
}
function statusOf(core: Core, workerState?: 'idle' | 'running' | 'paused_no_model' | 'paused_budget') {
  return buildStatus(core.db, core.store, core.blobs, {
    instanceId: 'hf03-instance', pid: process.pid, startedAtMs: Date.now(),
    nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
    platform: process.platform, arch: process.arch, dataRoot: core.root, port: 0,
  }, null, workerState ?? zeroBackgroundScheduler(core).workerState());
}
function assertNoBackgroundModelWork(core: Core): void {
  assert.equal(
    core.db.get<{ n: number }>('SELECT COUNT(*) n FROM extraction_runs')?.n, 0,
    '零后台：不得产生 extraction run');
  assert.equal(
    core.db.get<{ n: number }>("SELECT COUNT(*) n FROM usage WHERE category='extraction'")?.n, 0,
    '零后台：不得产生 extraction 用量/模型请求记录');
}

test('HF03-01 默认配置零后台：模型/embedding 关闭，status 语义 expected_foreground_only 且旧字段兼容', async () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    // 默认模型配置关闭；即使误传凭据也不构造客户端（不配置第二模型）。
    assert.equal(DEFAULT_MODEL_CONFIG.enabled, false);
    assert.equal(buildModelClient(DEFAULT_MODEL_CONFIG, 'unused-credential'), null);
    // embedding=false 合法默认：无配置文件时关闭，不是前置要求。
    const emb = loadEmbeddingRuntimeConfig({ dataRoot: root, env: {} });
    assert.equal(emb.input.enabled ?? false, false);

    const [e1] = ingest(core, 'conv-a', [{ key: 'k1', text: '我长期住在临江市' }]);
    assert.ok(e1 > 0);
    const sched = zeroBackgroundScheduler(core);
    assert.equal(sched.workerState(), 'paused_no_model');
    // 无模型时不领取、不发包：claim/runNext 均为无操作。
    assert.equal(sched.claim(), null);
    assert.equal(await sched.runNext(), null);
    assertNoBackgroundModelWork(core);

    const st = statusOf(core);
    assert.equal(st.ready, true, 'paused_no_model 不得使实例不就绪');
    // 旧字段/枚举原样保留（兼容旧客户端），积压如实计数不吞。
    assert.equal(st.workerState, 'paused_no_model');
    assert.ok((st.extractQueue.pending ?? 0) >= 1,
      `extractQueue 应如实保留 pending，实际 ${JSON.stringify(st.extractQueue)}`);
    // 新增解释字段：纯前台预期状态、不阻塞前台维护。
    assert.deepEqual(st.extraction, {
      mode: 'legacy_optional',
      interpretation: 'expected_foreground_only',
      blocksForegroundMaintenance: false,
    });
    // 其余旧状态取值映射如实，同样不阻塞前台（旧可选能力状态与主路径分离）。
    assert.equal(statusOf(core, 'paused_budget').extraction.interpretation,
      'legacy_optional_paused_budget');
    assert.equal(statusOf(core, 'idle').extraction.interpretation, 'legacy_optional_active');
    assert.equal(statusOf(core, 'running').extraction.interpretation, 'legacy_optional_active');
    for (const ws of ['paused_budget', 'idle', 'running'] as const) {
      const s = statusOf(core, ws);
      assert.equal(s.workerState, ws);
      assert.equal(s.extraction.mode, 'legacy_optional');
      assert.equal(s.extraction.blocksForegroundMaintenance, false);
    }
  } finally { core.close(); removeRoot(root); }
});

test('HF03-02 纯前台模拟宿主：摄入归档/跨会话/明确写入/create/更正/附证据/低价值不误写', async () => {
  const root = tempRoot(); let core = openCore(root);
  try {
    const sched = zeroBackgroundScheduler(core);
    assert.equal(sched.workerState(), 'paused_no_model');

    // 会话 A：原始事件摄入归档（无后台提取参与）。
    const [eHome, eRelease] = ingest(core, 'conv-a', [
      { key: 'a1', text: '我长期住在临江市' },
      { key: 'a2', text: '请记住，我的项目发布窗口是周五下午' },
    ]);
    const archived = core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM events WHERE source_id=? AND conversation_id='conv-a' AND is_current=1", SRC);
    assert.equal(archived?.n, 2, '原始事件应可靠摄入归档');
    // 摄入本身不自动写长期记忆（无后台提取器代劳，前台未判价值前不落库）。
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n, 0);

    // 前台自主 create（无「记住」触发短语依赖）+ 明确用户写入（既有控制路径）。
    const created = manage(core, 'fg-1', [
      createOp('residence_city', '用户长期住在临江市', eHome, '我长期住在临江市')]);
    assert.equal(created.results[0].outcome, 'applied', JSON.stringify(created.results[0]));
    const homeId = created.results[0].memoryId as string;
    const explicit = applyMemoryUpdate(core.db, core.store, {
      action: 'create', sourceId: SRC, operationId: 'exp-1', scope: 'global', scopeId: '*',
      kind: 'fact', subjectKey: 'release_window', text: '用户项目发布窗口是周五下午',
      userAuthorized: true, restoreEpoch: core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: eRelease, quote: '请记住，我的项目发布窗口是周五下午', role: 'direct' }],
    } as never, { owner: false });
    assert.equal(explicit.state, 'active');

    // 会话 B（跨会话）：前台更正 + 附真新增证据，均不依赖后台 worker。
    const [eFix, eConfirm] = ingest(core, 'conv-b', [
      { key: 'b1', text: '更正一下，我从来不住临江市，我长期住在望海市' },
      { key: 'b2', text: '对，我现在就住在望海市，工作室也在这边' },
    ]);
    const corrected = manage(core, 'fg-2', [{
      opId: 'o1', action: 'correct', targetId: homeId, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: '用户长期住在望海市', reason: 'foreground correction',
      evidenceRefs: [{ eventId: eFix, quote: '更正一下，我从来不住临江市，我长期住在望海市', role: 'correction' }],
    }]);
    assert.equal(corrected.results[0].outcome, 'applied', JSON.stringify(corrected.results[0]));
    assert.equal(corrected.results[0].revision, 2);
    const attached = manage(core, 'fg-3', [{
      opId: 'o1', action: 'attach_evidence', targetId: homeId, expectedRevision: 2,
      scope: 'global', scopeId: '*', reason: 'foreground attach',
      evidenceRefs: [{ eventId: eConfirm, quote: '对，我现在就住在望海市，工作室也在这边', role: 'direct' }],
    }]);
    assert.equal(attached.results[0].outcome, 'applied', JSON.stringify(attached.results[0]));
    assert.equal(getMemory(core.db, homeId)?.text, '用户长期住在望海市');
    assert.equal(getMemory(core.db, homeId)?.revision, 2, 'attach_evidence 不建新版本');

    // 跨会话读取：新会话语境下检索到 A 会话写入的事实与 A 会话原始事件。
    const found = memorySearch(core.db,
      parseMemorySearchRequest({ query: '发布窗口 周五下午', limit: 10 }),
      { management: false, store: core.store });
    assert.ok(found.items.some((i) => i.text.includes('周五下午')),
      `跨会话 memory_search 应命中，实际 ${JSON.stringify(found.items.map((i) => i.text))}`);
    const hist = searchHistory(core.db, core.store, parseSearchInput({ query: '发布窗口是周五下午' }));
    assert.ok(hist.items.some((i) => i.eventRef.conversationId === 'conv-a'),
      '跨会话 history_search 应定位 conv-a 原始事件');

    // 低价值闲聊：事件照常归档，但前台不判长期价值即不误写、无待确认制造。
    const beforeMemories = core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n;
    ingest(core, 'conv-b', [
      { key: 'b3', text: '哈哈，今天天气不错，随便聊聊' },
      { key: 'b4', text: '是啊，适合出去走走', actor: 'assistant' },
    ]);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n, beforeMemories,
      '低价值闲聊不得误写长期记忆');
    assert.equal(core.db.get<{ n: number }>("SELECT COUNT(*) n FROM memories WHERE status='review'")?.n, 0);

    // 全程零后台模型请求；旧 worker 状态真实显示、积压不吞、不阻塞已完成的前台维护。
    assert.equal(sched.claim(), null);
    assert.equal(await sched.runNext(), null);
    assertNoBackgroundModelWork(core);
    const st = statusOf(core);
    assert.equal(st.workerState, 'paused_no_model');
    assert.equal(st.extraction.interpretation, 'expected_foreground_only');
    assert.ok((st.extractQueue.pending ?? 0) >= 1, '积压须如实保留，不得为静稳清空');
    assert.ok((core.db.get<{ n: number }>("SELECT COUNT(*) n FROM memories WHERE status='active'")?.n ?? 0) >= 2,
      'paused_no_model 下前台写入应已真实落库');

    // 重开同一数据根（新会话进程）：跨会话共享不依赖后台提取补齐。
    core.close();
    core = openCore(root);
    const afterRestart = memorySearch(core.db,
      parseMemorySearchRequest({ query: '望海市 住', limit: 10 }),
      { management: false, store: core.store });
    assert.ok(afterRestart.items.some((i) => i.text === '用户长期住在望海市'),
      '重启后前台写入事实应可跨会话读取');
    assert.equal(zeroBackgroundScheduler(core).workerState(), 'paused_no_model');
    assertNoBackgroundModelWork(core);
  } finally { core.close(); removeRoot(root); }
});

test('HF03-03 三独立证据样本限定归纳：candidates/detail/submit，来源修订失效后前台复验收尾', async () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    assert.equal(zeroBackgroundScheduler(core).workerState(), 'paused_no_model');
    // 三条独立真人证据（跨两会话），前台逐条 create 为来源事实。
    const [e1, e2] = ingest(core, 'conv-a', [
      { key: 'a1', text: '我这个月已经第三次在周末去爬山了' },
      { key: 'a2', text: '上周末我又去骑行了四十公里' },
    ]);
    const [e3] = ingest(core, 'conv-b', [
      { key: 'b1', text: '上上周末我参加了社区羽毛球活动' },
    ]);
    const mk = (batchId: string, subject: string, text: string, eventId: number, quote: string) => {
      const r = manage(core, batchId, [createOp(subject, text, eventId, quote)]);
      assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
      return r.results[0].memoryId as string;
    };
    const m1 = mk('fg-m1', 'weekend_hiking', '用户本月已三次在周末爬山', e1, '我这个月已经第三次在周末去爬山了');
    const m2 = mk('fg-m2', 'weekend_cycling', '用户上周末骑行四十公里', e2, '上周末我又去骑行了四十公里');
    const m3 = mk('fg-m3', 'weekend_badminton', '用户上上周末参加社区羽毛球活动', e3, '上上周末我参加了社区羽毛球活动');

    // candidates：有界发现、无副作用；embedding=false 时如实 not_provided，不作前置。
    const before = core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n;
    const cand = observationCandidates(core.db, core.store,
      { scope: 'global', scopeId: '*', focusMemoryId: m1, limit: 20 });
    assert.ok((cand.scannedRows as number) <= (cand.scanBound as number));
    assert.equal((cand.embedding as { status: string }).status, 'not_provided');
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n, before,
      'candidates 只读不得落库');

    // submit：三独立证据、样本限定表述（不夸大为全部周末习惯）。
    const claim = { objectKey: 'outdoor_sport', qualifierKey: null, stance: 'affirm' as const };
    const sub = submitObservation(core.db, core.store, {
      scope: 'global', scopeId: '*', topicKey: 'weekend_activity', facetKey: 'sample_pattern',
      granularity: 'aspect', kind: 'fact',
      text: '在已记录的三次周末活动中，用户都选择了运动类活动（样本限定，不代表全部周末）',
      keywords: ['周末', '运动'],
      sources: [
        { memoryId: m1, revision: 1, role: 'support', required: true, claim },
        { memoryId: m2, revision: 1, role: 'support', required: true, claim },
        { memoryId: m3, revision: 1, role: 'support', required: true, claim },
      ],
      evidenceRefs: [
        { eventId: e1, quote: '我这个月已经第三次在周末去爬山了', role: 'direct' },
        { eventId: e2, quote: '上周末我又去骑行了四十公里', role: 'direct' },
        { eventId: e3, quote: '上上周末我参加了社区羽毛球活动', role: 'direct' },
      ],
      reason: 'foreground_consolidation', restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
    assert.equal(sub.state, 'active');
    const identityId = sub.identityId as string;
    const obsId = sub.memoryId as string;
    const detail1 = observationDetail(core.db, core.store, identityId);
    assert.equal(detail1.state, 'active');
    assert.equal(detail1.eligible, true);
    assert.equal(detail1.dependenciesTotal, 3);
    assert.equal(observationCurrentEligible(core.db, core.store, getMemory(core.db, obsId)!, Date.now()), true);

    // 来源修订（前台 supersede m1）：归纳同步失效、不作当前确认，维护队列待前台。
    const [e4] = ingest(core, 'conv-b', [{ key: 'b2', text: '这个月我第四次在周末去爬山了' }]);
    const revised = manage(core, 'fg-m1-rev', [{
      opId: 'o1', action: 'supersede', targetId: m1, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: '用户本月已四次在周末爬山', reason: 'count updated',
      evidenceRefs: [{ eventId: e4, quote: '这个月我第四次在周末去爬山了', role: 'direct' }],
    }]);
    assert.equal(revised.results[0].outcome, 'applied', JSON.stringify(revised.results[0]));
    assert.equal(revised.results[0].revision, 2);
    const identity = identityByMemory(core.db, obsId)!;
    assert.notEqual(identity.state, 'active', '来源修订后归纳不得仍为 active 当前确认');
    assert.equal(observationCurrentEligible(core.db, core.store, getMemory(core.db, obsId)!, Date.now()), false,
      '失效归纳不得作当前确认召回');

    // 前台维护队列有界列出（不每轮巡检、零模型调用），下一步明确。
    const fg = observationMaintenanceForegroundItems(core.db, {});
    assert.equal(fg.available, true);
    assert.equal(fg.modelCalls, 0);
    const items = fg.items as Record<string, unknown>[];
    const item = items.find((i) => i.identityId === identityId);
    assert.ok(item, `foreground 队列应含待复验归纳，实际 ${JSON.stringify(items)}`);
    assert.equal(item.nextStep, 'reverify_with_current_sources');
    const detail2 = observationDetail(core.db, core.store, identityId);
    assert.equal(detail2.eligible, false);

    // 前台复验：以当前来源版本重新 submit(reverify)，核对 targetGeneration/代次。
    const reverify = submitObservation(core.db, core.store, {
      scope: 'global', scopeId: '*', topicKey: 'weekend_activity', facetKey: 'sample_pattern',
      granularity: 'aspect', kind: 'fact',
      text: '在已记录的周末活动中，用户多次选择运动类活动（样本限定，不代表全部周末）',
      keywords: ['周末', '运动'],
      sources: [
        { memoryId: m1, revision: 2, role: 'support', required: true, claim },
        { memoryId: m2, revision: 1, role: 'support', required: true, claim },
        { memoryId: m3, revision: 1, role: 'support', required: true, claim },
      ],
      evidenceRefs: [
        { eventId: e4, quote: '这个月我第四次在周末去爬山了', role: 'direct' },
        { eventId: e2, quote: '上周末我又去骑行了四十公里', role: 'direct' },
        { eventId: e3, quote: '上上周末我参加了社区羽毛球活动', role: 'direct' },
      ],
      reason: 'foreground_reverify', restoreEpoch: core.store.restoreEpoch(),
      reverify: true, expectedGeneration: detail2.changeGeneration as number,
    });
    assert.equal(reverify.outcome, 'applied', JSON.stringify(reverify));
    assert.equal(reverify.identityId, identityId, '复验应复用同一归纳身份，不新建并列归纳');
    const detail3 = observationDetail(core.db, core.store, identityId);
    assert.equal(detail3.state, 'active');
    assert.equal(detail3.eligible, true);
    // 维护队列收尾：该身份不再 awaiting_foreground。
    const fgAfter = observationMaintenanceForegroundItems(core.db, {});
    assert.ok(!(fgAfter.items as Record<string, unknown>[]).some((i) => i.identityId === identityId),
      '复验后维护队列应结清该事项');
    assert.equal(
      core.db.get<{ n: number }>(
        "SELECT COUNT(*) n FROM maintenance_queue WHERE identity_id=? AND state='awaiting_foreground'",
        identityId)?.n, 0);

    // 全程零后台模型；旧 worker 状态真实显示且未阻塞归纳/复验/队列收尾。
    assertNoBackgroundModelWork(core);
    const st = statusOf(core);
    assert.equal(st.workerState, 'paused_no_model');
    assert.equal(st.extraction.interpretation, 'expected_foreground_only');
    assert.equal(st.extraction.blocksForegroundMaintenance, false);
    assert.ok((st.extractQueue.pending ?? 0) >= 1, '旧提取积压如实保留，不伪造静稳');
  } finally { core.close(); removeRoot(root); }
});
