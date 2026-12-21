/**
 * HF11-04 热回滚兼容 + A4 Adapter 侧（施工单 §7）：
 * - 能力缓存绑定 instanceId/dbId/restoreEpoch/coreUrl/sourceId；并发
 *   同身份合并、迟到旧代不覆盖、错误/明确不支持失效、未知不发新字段。
 * - 同响应 proof（x-umcm-instance-id/caller-gate/linked-gate）决定
 *   non-global 治理 meta 信任；缺 proof 只保留可证明纯 global，
 *   混合/未知/嵌套非 global 整段抑制，普通结果不丢。HF11 Adapter 配
 *   HF8/9/10 无 proof 时 non-global 隐式提示安全降级（保守决策，
 *   不宣称等价），global 与直接治理保留。
 * - search callerContext 精确 INVALID_INPUT 未知字段一次只读重试；
 *   401/参数/网络/未知其他字段原错不重试。linked 精确回退同口径。
 * - 真实 HF11 Core 实例同 URL/同库 -> 旧 Core 语义 mock（无旧版
 *   二进制可用，如实标注）-> 换回真实 HF11 新 instance 恢复。
 * 零模型；夹具经正式 API 构造，不用 ownerToken 调普通查询。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { CoreClient } from '../lib/core-client.js';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const req = createRequire(import.meta.url);
const helpers = req(join(APP, 'dist/tests/helpers.js'));
const { ingestBatch } = req(join(APP, 'dist/src/core/ingest.js'));
const { parseBatch } = req(join(APP, 'dist/src/contracts/events.js'));
const { parseCollaborativeBatch } = req(join(APP, 'dist/src/contracts/collaborative.js'));
const { applyCollaborativeBatchSafe } = req(join(APP, 'dist/src/core/collaborative.js'));
const { submitObservation } = req(join(APP, 'dist/src/core/observation.js'));
const { applyProjectWrite } = req(join(APP, 'dist/src/core/task.js'));
const { createHttpServer } = req(join(APP, 'dist/src/transport/http.js'));
const { Logger } = req(join(APP, 'dist/src/runtime/logger.js'));
const runtimeCfg = req(join(APP, 'dist/src/runtime/config.js'));
const { randomUUID } = req('node:crypto');

const SRC = 'hf11-04-adapter';
const logger = { info() {}, warn() {}, error() {} };
let execSeq = 0;
const exec = (conv) => ({ callId: `hf11-04-${++execSeq}`, agent: { session: { id: conv } } });
const json = (status, body, headers = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', ...headers },
});
const proof = (instanceId) => ({
  'x-umcm-instance-id': instanceId,
  'x-umcm-caller-gate': 'related-maintenance-v1',
  'x-umcm-linked-gate': 'linked-current-v1',
});
const CAPS_NEW = {
  enabled: true, relatedMaintenanceV1: true, relatedMaintenanceCallerV1: true,
  linkedTargetEvidenceV1: true, linkedTargetEvidenceReadyV1: true,
  linkedTargetEvidenceReasonV1: 'ready',
};
const CAPS_OLD = { enabled: true, relatedMaintenanceV1: true, linkedTargetEvidenceV1: true };
const rmItem = (scope, scopeId, identityId, extra = {}) => ({
  identityId, scope, scopeId, topicKey: 'weekend_activity', facetKey: 'sample_pattern',
  state: 'pending_verification', expectedGeneration: 7,
  nextStep: 'reverify_with_current_sources', relation: 'dependency',
  relatedMemoryIds: ['m1'], relatedCount: 1,
  path: {
    detail: { tool: 'memory_observation', action: 'detail', identityId },
    evidence: { tool: 'memory_evidence', targetEvidenceMode: 'linked_current', targets: [{ memoryId: 'm1', revision: 1 }] },
    submit: {
      tool: 'memory_observation', action: 'submit', reverify: true, identityId,
      scope, scopeId, topicKey: 'weekend_activity', facetKey: 'sample_pattern',
      granularity: 'aspect', expectedGeneration: 7, restoreEpoch: 'epoch-1',
    },
  },
  ...extra,
});
const rmOf = (items, extra = {}) => ({
  items, total: items.length, returned: items.length,
  hasMore: false, coverage: 'related_only', ...extra,
});
const SEARCH_ITEMS = [{ memoryId: 'm1', revision: 1, scope: 'project', scopeId: 'proj-1', text: '项目事实' }];

/** 可编程 mock Core（fetchImpl 注入真实 CoreClient）。 */
function mockHarness(handler) {
  const calls = [];
  const client = new CoreClient({
    coreUrl: 'http://127.0.0.1:3080', token: 'adapter-token', logger,
    uploadTimeoutMs: 2000, toolTimeoutMs: 5000,
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname;
      const body = init.body ? JSON.parse(init.body) : undefined;
      calls.push({ path, body, auth: init.headers.authorization });
      return handler(path, body, calls);
    },
  });
  const state = {
    sourceId: SRC, coreIdentity: { dbId: 'db-1', restoreEpoch: 'epoch-1' },
    summary: () => ({}), syncStateValid: () => true,
  };
  const tools = buildTools({
    config: resolveConfig({
      coreUrl: 'http://127.0.0.1:3080', collaborativeEnabled: true, observationEnabled: true,
    }),
    client,
    collector: {
      sessions: new Map(), currentTurnKey: () => 'turn-1', turnHuman: () => null,
      status: () => ({}), flush: async () => {},
    },
    state, logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  return { calls, state, client, tool: (n) => tools.find((t) => t.name === n) };
}
const capsCalls = (h) => h.calls.filter((c) => c.path === '/v1/memory/capabilities').length;
const searchCalls = (h) => h.calls.filter((c) => c.path === '/v1/memory/search');

test('HF11-04 CoreClient per-call meta：call() data 不变、并发不串话、错误带 meta', async () => {
  const client = new CoreClient({
    coreUrl: 'http://127.0.0.1:3080', token: 't', logger,
    uploadTimeoutMs: 2000, toolTimeoutMs: 5000,
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body);
      if (body.q === 'slow') await new Promise((r) => setTimeout(r, 40));
      if (body.q === 'err') {
        return json(400, { ok: false, error: { code: 'INVALID_INPUT', message: 'x', retryable: false } },
          { 'x-umcm-instance-id': 'inst-err' });
      }
      return json(200, { ok: true, data: { q: body.q } }, proof(`inst-${body.q}`));
    },
  });
  const [slow, fast] = await Promise.all([
    client.callWithMeta('POST', '/v1/memory/search', { body: { q: 'slow' } }),
    client.call('POST', '/v1/memory/search', { body: { q: 'fast' }, withMeta: true }),
  ]);
  assert.equal(slow.data.q, 'slow');
  assert.equal(slow.meta.instanceId, 'inst-slow', '迟到响应 meta 绑定自身');
  assert.equal(fast.meta.instanceId, 'inst-fast');
  assert.deepEqual(await client.call('POST', '/v1/memory/search', { body: { q: 'fast' } }),
    { q: 'fast' }, '原 call() 只回 data');
  await assert.rejects(
    client.call('POST', '/v1/memory/search', { body: { q: 'err' } }),
    (err) => err.code === 'INVALID_INPUT' && err.responseMeta.instanceId === 'inst-err');
});

test('HF11-04 热回滚 mock：缓存 true 后旧 Core search 重试剥离、recall/evidence 降级、换回恢复', async () => {
  let generation = 'new';
  const h = mockHarness((path, body) => {
    const hdrs = generation === 'new' ? proof('inst-new') : {};
    if (path === '/v1/memory/capabilities') {
      return json(200, { ok: true, data: generation === 'new' ? CAPS_NEW : CAPS_OLD }, hdrs);
    }
    if (path === '/v1/memory/search') {
      if (generation === 'old' && body.callerContext !== undefined) {
        return json(400, { ok: false, error: { code: 'INVALID_INPUT', message: 'memory/search 含未知字段 callerContext', retryable: false } });
      }
      return json(200, { ok: true, data: {
        items: SEARCH_ITEMS, hasMore: false,
        relatedMaintenance: rmOf([rmItem('project', 'proj-1', 'id-proj')]),
      } }, hdrs);
    }
    if (path === '/v1/recall') {
      return json(200, { ok: true, data: {
        planId: 'plan-1', coverage: 'unknown', mode: 'tool', blocks: [{ kind: 'memory', text: '项目事实' }],
        relatedMaintenance: rmOf([rmItem('project', 'proj-1', 'id-proj')]),
      } }, hdrs);
    }
    if (path === '/v1/context/feedback') return json(200, { ok: true, data: { accepted: true, ledgerPersisted: true } });
    if (path === '/v1/memory/evidence') {
      if (generation === 'old' && body.targetEvidenceMode !== undefined) {
        return json(400, { ok: false, error: { code: 'INVALID_INPUT', message: '未知字段 targetEvidenceMode', retryable: false } });
      }
      if (body.targetEvidenceMode === 'linked_current') {
        return json(200, { ok: true, data: {
          items: [{ eventId: 1, text: '原文', linkedToTarget: true }],
          target: { memoryId: 'm1', status: 'linked_available', linkedTotal: 1, linkedReturned: 1 },
        } }, hdrs);
      }
      return json(200, { ok: true, data: { items: [] } }, hdrs);
    }
    return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
  });
  const search = () => h.tool('memory_search').execute({ query: '清晨训练', limit: 5 }, exec('conv-p1'));
  const before = await search();
  assert.equal(before.data.result.relatedMaintenance?.items[0]?.identityId, 'id-proj',
    'HF11 proof 存在时项目 meta 透传');
  assert.equal(capsCalls(h), 1);

  generation = 'old'; // TTL 内同 URL 热回滚，Adapter 不重启
  const after = await search();
  assert.equal(after.ok, true, JSON.stringify(after));
  assert.equal(after.data.result.items.length, 1, '普通结果不丢');
  assert.equal(after.data.result.relatedMaintenance, undefined, '无 proof 项目 meta 抑制');
  const retries = searchCalls(h).slice(-2);
  assert.ok(retries[0].body.callerContext !== undefined, '首次带 callerContext 被拒');
  assert.equal(retries[1].body.callerContext, undefined, '一次重试剥离');
  assert.equal(retries[1].body.query, retries[0].body.query, '其余参数原样');
  assert.equal(retries[1].body.limit, 5);
  assert.equal(retries[0].auth, retries[1].auth, '不换凭据');

  const recall = await h.tool('context_lookup').execute({ userText: '清晨训练安排' }, exec('conv-p1'));
  assert.equal(recall.ok, true, JSON.stringify(recall));
  assert.equal(recall.data.plan.blocks.length, 1, 'recall 普通块不丢');
  assert.equal(recall.data.plan.relatedMaintenance, undefined, 'recall 无 proof 抑制');

  // evidence：缓存已失效重协商旧 caps -> 不发 linked，覆盖 unknown。
  const evOld = await h.tool('memory_evidence').execute(
    { targetMemoryId: 'm1', targetRevision: 1 }, exec('conv-p1'));
  assert.equal(evOld.ok, true, JSON.stringify(evOld));
  assert.equal(evOld.data.result.target.status, 'linked_unsupported');
  assert.match(evOld.data.guidance, /覆盖未知/);

  generation = 'new'; // 换回 HF11（新 instance 语义经 proof 体现）
  const back = await search();
  assert.equal(back.data.result.relatedMaintenance, undefined,
    '旧 caps 缓存下首次 search 无 callerContext，proof 触发失效');
  const back2 = await search();
  assert.equal(back2.data.result.relatedMaintenance?.items[0]?.identityId, 'id-proj',
    '重协商后合法能力恢复，非永久 false');
  assert.ok(searchCalls(h).at(-1).body.callerContext !== undefined, '恢复后重新发 callerContext');
});

test('HF11-04 精确重试负例：401/未知其他字段/参数错误/网络不重试不误判', async () => {
  for (const [label, fail] of [
    ['401', () => json(401, { ok: false, error: { code: 'UNAUTHORIZED', message: '缺少或无效的访问凭据', retryable: false } })],
    ['unknown-other', () => json(400, { ok: false, error: { code: 'INVALID_INPUT', message: 'memory/search 含未知字段 topicHints', retryable: false } })],
    ['param-value', () => json(400, { ok: false, error: { code: 'INVALID_INPUT', message: 'callerContext.conversationId 非法', retryable: false } })],
    ['network', () => { throw new TypeError('fetch failed'); }],
  ]) {
    const h = mockHarness((path) => {
      if (path === '/v1/memory/capabilities') return json(200, { ok: true, data: CAPS_NEW }, proof('inst-1'));
      if (path === '/v1/memory/search') return fail();
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const out = await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'));
    assert.equal(out.ok, false, `${label} 应原错返回`);
    assert.equal(searchCalls(h).length, 1, `${label} 不得重试`);
  }
  // linked 未知其他字段不回退；未知 targetRevision 精确回退一次。
  {
    const h = mockHarness((path, body) => {
      if (path === '/v1/memory/capabilities') return json(200, { ok: true, data: CAPS_NEW }, proof('inst-1'));
      if (path === '/v1/memory/evidence') {
        return json(400, { ok: false, error: { code: 'INVALID_INPUT', message: '未知字段 viewId', retryable: false } });
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const out = await h.tool('memory_evidence').execute(
      { targetMemoryId: 'm1', targetRevision: 1 }, exec('conv-p1'));
    assert.equal(out.ok, false, '未知 viewId 不得吞成 linked 回退');
    assert.equal(h.calls.filter((c) => c.path === '/v1/memory/evidence').length, 1);
  }
  {
    const h = mockHarness((path, body) => {
      if (path === '/v1/memory/capabilities') return json(200, { ok: true, data: CAPS_NEW }, proof('inst-1'));
      if (path === '/v1/memory/evidence') {
        if (body.targetRevision !== undefined) {
          return json(400, { ok: false, error: { code: 'INVALID_INPUT', message: '未知字段 targetRevision', retryable: false } });
        }
        return json(200, { ok: true, data: { items: [] } });
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const out = await h.tool('memory_evidence').execute(
      { targetMemoryId: 'm1', targetRevision: 1 }, exec('conv-p1'));
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(out.data.result.target.status, 'linked_unsupported', '覆盖 unknown/unsupported');
    const evCalls = h.calls.filter((c) => c.path === '/v1/memory/evidence');
    assert.equal(evCalls.length, 2, '只回退一次');
    assert.equal(evCalls[1].body.targetEvidenceMode, undefined);
    assert.equal(evCalls[1].body.targetRevision, undefined);
    assert.equal(evCalls[1].body.targetMemoryId, undefined, 'HF15-01 重试只退 local，不把 target 发给 legacy 接口');
  }
});

test('HF11-04 无 proof 抑制矩阵：嵌套/计数/hint 不自洽整段去除，纯 global 保留', async () => {
  const hintGlobal = {
    kind: 'consider_consolidation', scope: 'global', scopeId: '*',
    sourceMemoryIds: ['m1', 'm2', 'm3'], independentSources: 3,
    nextStep: 'assess_consolidation_value', guidance: '指引',
  };
  const cases = [
    ['pure-global', rmOf([rmItem('global', '*', 'id-g')]), true],
    ['pure-global-hint', rmOf([], { consolidationHint: hintGlobal }), true],
    ['mixed', rmOf([rmItem('global', '*', 'id-g'), rmItem('project', 'proj-1', 'id-p')]), false],
    ['nested-submit-project', rmOf([rmItem('global', '*', 'id-g', {
      path: { submit: { tool: 'memory_observation', action: 'submit', scope: 'project', scopeId: 'proj-1' } },
    })]), false],
    ['hint-path-project', rmOf([], { consolidationHint: {
      ...hintGlobal,
      path: { candidates: { tool: 'memory_observation', action: 'candidates', scope: 'project', scopeId: 'proj-1' } },
    } }), false],
    ['hint-project', rmOf([], { consolidationHint: { ...hintGlobal, scope: 'project', scopeId: 'proj-1' } }), false],
    ['total-mismatch', rmOf([rmItem('global', '*', 'id-g')], { total: 5 }), false],
    ['returned-mismatch', rmOf([rmItem('global', '*', 'id-g')], { returned: 0 }), false],
    ['hasMore', rmOf([rmItem('global', '*', 'id-g')], { hasMore: true, total: 1 }), false],
    ['truncated', rmOf([rmItem('global', '*', 'id-g')], { supplementaryTruncated: true }), false],
    ['related-count-mismatch', rmOf([rmItem('global', '*', 'id-g', { relatedCount: 9 })]), false],
    ['conversation-scope', rmOf([rmItem('conversation', 'conv-x', 'id-c')]), false],
  ];
  for (const [label, rm, kept] of cases) {
    const h = mockHarness((path) => {
      if (path === '/v1/memory/capabilities') return json(200, { ok: true, data: CAPS_OLD });
      if (path === '/v1/memory/search') {
        return json(200, { ok: true, data: { items: SEARCH_ITEMS, hasMore: false, relatedMaintenance: rm } });
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const out = await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'));
    assert.equal(out.ok, true, label);
    assert.equal(out.data.result.items.length, 1, `${label} 普通结果不丢`);
    assert.equal(out.data.result.relatedMaintenance !== undefined, kept,
      `${label} kept=${kept}: ${JSON.stringify(out.data.result.relatedMaintenance ?? null)}`);
    assert.equal(searchCalls(h)[0].body.callerContext, undefined, `${label} 旧 caps 不发新字段`);
  }
  // degraded 会话即使有 proof 也抑制非 global（会话身份不可信）。
  {
    const h = mockHarness((path) => {
      if (path === '/v1/memory/capabilities') return json(200, { ok: true, data: CAPS_NEW }, proof('inst-1'));
      if (path === '/v1/memory/search') {
        return json(200, { ok: true, data: {
          items: SEARCH_ITEMS, hasMore: false,
          relatedMaintenance: rmOf([rmItem('project', 'proj-1', 'id-p')]),
        } }, proof('inst-1'));
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const out = await h.tool('memory_search').execute(
      { query: '清晨训练' }, { callId: `hf11-04-deg-${++execSeq}` });
    assert.equal(out.data.result.relatedMaintenance, undefined, 'degraded 抑制');
    assert.equal(searchCalls(h)[0].body.callerContext, undefined, 'degraded 不发 callerContext');
  }
});

test('HF11-04 并发合并/迟到旧代/身份变化失效/未知不缓存', async () => {
  // 并发同身份：3 个 search 只协商一次。
  {
    const h = mockHarness(async (path) => {
      if (path === '/v1/memory/capabilities') {
        await new Promise((r) => setTimeout(r, 30));
        return json(200, { ok: true, data: CAPS_NEW }, proof('inst-1'));
      }
      if (path === '/v1/memory/search') {
        return json(200, { ok: true, data: { items: SEARCH_ITEMS, hasMore: false } }, proof('inst-1'));
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const outs = await Promise.all([1, 2, 3].map(() =>
      h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'))));
    assert.ok(outs.every((o) => o.ok));
    assert.equal(capsCalls(h), 1, '并发同身份合并');
    assert.equal(searchCalls(h).length, 3);
  }
  // 迟到旧代：协商期间 restoreEpoch 变化，旧结果丢弃并按新身份重协商
  // （第二次 caps 为旧能力 -> 不发 callerContext）。
  {
    let capsSeen = 0;
    const h = mockHarness(async (path) => {
      if (path === '/v1/memory/capabilities') {
        capsSeen += 1;
        if (capsSeen === 1) {
          await new Promise((r) => setTimeout(r, 30));
          return json(200, { ok: true, data: CAPS_NEW }, proof('inst-old'));
        }
        return json(200, { ok: true, data: CAPS_OLD });
      }
      if (path === '/v1/memory/search') {
        return json(200, { ok: true, data: { items: SEARCH_ITEMS, hasMore: false } });
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const pending = h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'));
    await new Promise((r) => setTimeout(r, 10));
    h.state.coreIdentity = { dbId: 'db-1', restoreEpoch: 'epoch-2' }; // restore 身份变化
    const out = await pending;
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(capsCalls(h), 2, '迟到旧代丢弃后重协商');
    assert.equal(searchCalls(h)[0].body.callerContext, undefined,
      '新身份能力未知/不支持时不发新字段（旧代 true 不覆盖）');
  }
  // 未知/协商失败不缓存：caps 500 后下次重试协商，成功后才发字段。
  {
    let capsSeen = 0;
    const h = mockHarness((path) => {
      if (path === '/v1/memory/capabilities') {
        capsSeen += 1;
        if (capsSeen === 1) {
          return json(500, { ok: false, error: { code: 'INTERNAL', message: '内部错误', retryable: false } });
        }
        return json(200, { ok: true, data: CAPS_NEW }, proof('inst-1'));
      }
      if (path === '/v1/memory/search') {
        return json(200, { ok: true, data: { items: SEARCH_ITEMS, hasMore: false } }, proof('inst-1'));
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'));
    assert.equal(searchCalls(h)[0].body.callerContext, undefined, '未知不发新字段');
    await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'));
    assert.equal(capsCalls(h), 2, '失败不缓存假值');
    assert.ok(searchCalls(h)[1].body.callerContext !== undefined);
  }
  // 并发 proof 隔离：慢响应带 proof、快响应无 proof，各自判定。
  {
    const h = mockHarness(async (path, body) => {
      if (path === '/v1/memory/capabilities') return json(200, { ok: true, data: CAPS_NEW }, proof('inst-1'));
      if (path === '/v1/memory/search') {
        const rm = rmOf([rmItem('project', 'proj-1', 'id-p')]);
        if (body.query === 'slow-proof') {
          await new Promise((r) => setTimeout(r, 40));
          return json(200, { ok: true, data: { items: SEARCH_ITEMS, hasMore: false, relatedMaintenance: rm } }, proof('inst-1'));
        }
        return json(200, { ok: true, data: { items: SEARCH_ITEMS, hasMore: false, relatedMaintenance: rm } });
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const [slow, fast] = await Promise.all([
      h.tool('memory_search').execute({ query: 'slow-proof' }, exec('conv-p1')),
      h.tool('memory_search').execute({ query: 'fast-noproof' }, exec('conv-p1')),
    ]);
    assert.equal(slow.data.result.relatedMaintenance?.items[0]?.identityId, 'id-p');
    assert.equal(fast.data.result.relatedMaintenance, undefined, '无 proof 并发响应不借用他人 proof');
  }
});

test('HF11-04 TTL 到期重协商、marker 值不符不认 proof、重试有界', async () => {
  // TTL 只是性能缓存：到期重协商；未到期不每工具查 caps。
  {
    const h = mockHarness((path) => {
      if (path === '/v1/memory/capabilities') return json(200, { ok: true, data: CAPS_NEW }, proof('inst-1'));
      if (path === '/v1/memory/search') {
        return json(200, { ok: true, data: { items: SEARCH_ITEMS, hasMore: false } }, proof('inst-1'));
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const realNow = Date.now;
    try {
      await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'));
      await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'));
      assert.equal(capsCalls(h), 1, 'TTL 内不重复协商');
      const base = realNow();
      Date.now = () => base + 61_000;
      await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'));
      assert.equal(capsCalls(h), 2, 'TTL 到期重协商');
    } finally { Date.now = realNow; }
  }
  // marker 值不符 / 缺 instance：不认 proof，项目 meta 抑制。
  for (const hdrs of [
    { 'x-umcm-instance-id': 'inst-1', 'x-umcm-caller-gate': 'related-maintenance-v999' },
    { 'x-umcm-caller-gate': 'related-maintenance-v1' },
    { 'x-umcm-instance-id': 'inst-1' },
  ]) {
    const h = mockHarness((path) => {
      if (path === '/v1/memory/capabilities') return json(200, { ok: true, data: CAPS_NEW }, proof('inst-1'));
      if (path === '/v1/memory/search') {
        return json(200, { ok: true, data: {
          items: SEARCH_ITEMS, hasMore: false,
          relatedMaintenance: rmOf([rmItem('project', 'proj-1', 'id-p')]),
        } }, hdrs);
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const out = await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'));
    assert.equal(out.data.result.relatedMaintenance, undefined,
      `proof 不完整应抑制: ${JSON.stringify(hdrs)}`);
    assert.equal(out.data.result.items.length, 1);
  }
  // 重试有界：剥离后仍失败只报错，不无限重试。
  {
    let searchSeen = 0;
    const h = mockHarness((path, body) => {
      if (path === '/v1/memory/capabilities') return json(200, { ok: true, data: CAPS_NEW }, proof('inst-1'));
      if (path === '/v1/memory/search') {
        searchSeen += 1;
        if (body.callerContext !== undefined) {
          return json(400, { ok: false, error: { code: 'INVALID_INPUT', message: 'memory/search 含未知字段 callerContext', retryable: false } });
        }
        return json(500, { ok: false, error: { code: 'INTERNAL', message: '内部错误', retryable: false } });
      }
      return json(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
    });
    const out = await h.tool('memory_search').execute({ query: '清晨训练' }, exec('conv-p1'));
    assert.equal(out.ok, false);
    assert.equal(searchSeen, 2, '至多一次重试');
  }
});

/** 真实 HF11 Core + 同端口旧语义 mock + 换回真实 HF11 的热回滚探针。 */
test('HF11-04 真实 Core 热回滚探针：同 URL/同库 HF11->旧语义 mock->HF11 恢复', async () => {
  const ON = {
    enabled: true, scopes: ['global', 'project', 'conversation'],
    operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
  };
  const root = helpers.tempRoot('umcm-hf11-04-rollback-');
  const cfg = runtimeCfg.resolveConfig({ dataRoot: root, port: 8799 });
  const paths = runtimeCfg.pathsOf(cfg);
  runtimeCfg.ensureDirs(paths);
  const secrets = runtimeCfg.loadOrCreateSecrets(paths);
  const core = helpers.openCore(root);
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  let seq = 0;
  const ingest = (conv, text) => {
    seq += 1;
    const r = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, conv, [
      helpers.envelope(SRC, conv, { eventKey: `k${seq}-${randomUUID()}`, text, occurredAtMs: 1000 * seq }),
    ])));
    return r.committed[0].eventId;
  };
  const manage = (operations) => applyCollaborativeBatchSafe(
    core.db, core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: `b-${randomUUID()}`, sourceId: SRC,
      restoreEpoch: core.store.restoreEpoch(), operations,
    }), ON);
  const createFact = (scope, scopeId, subject, text, eventId, quote) => {
    const r = manage([{
      opId: 'o1', action: 'create', kind: 'fact', scope, scopeId,
      subjectKey: subject, text, reason: 'seed',
      evidenceRefs: [{ eventId, quote, role: 'direct' }],
    }]);
    assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
    return r.results[0].memoryId;
  };
  const seedPending = (scope, scopeId, topicKey, entries, revise) => {
    const events = entries.map((e) => ingest(e.conv, e.raw));
    const facts = entries.map((e, i) => createFact(scope, scopeId, e.subject, e.text, events[i], e.raw));
    const claim = { objectKey: 'sample', qualifierKey: null, stance: 'affirm' };
    const sub = submitObservation(core.db, core.store, {
      scope, scopeId, topicKey, facetKey: 'sample_pattern', granularity: 'aspect',
      kind: 'fact', text: `${topicKey} 样本限定归纳`,
      sources: facts.map((memoryId) => ({ memoryId, revision: 1, role: 'support', required: true, claim })),
      evidenceRefs: events.map((eventId, i) => ({ eventId, quote: entries[i].raw, role: 'direct' })),
      reason: 'seed', restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
    const revEvent = ingest(revise.conv, revise.raw);
    const r = manage([{
      opId: 'o1', action: 'supersede', targetId: facts[0], expectedRevision: 1,
      scope, scopeId, text: revise.text, reason: 'seed revise',
      evidenceRefs: [{ eventId: revEvent, quote: revise.raw, role: 'direct' }],
    }]);
    assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
    return { identityId: sub.identityId, facts };
  };
  const proj = applyProjectWrite(core.db, core.store, {
    operationId: `p-${randomUUID()}`, sourceId: SRC, action: 'create', name: 'HF11-04 回滚项目',
  }, { owner: true });
  const projectId = proj.receipt.projectId;
  ingest('conv-p1', '项目会话开场白');
  ingest('live', '未绑定会话开场白');
  applyProjectWrite(core.db, core.store, {
    operationId: `bind-${randomUUID()}`, sourceId: SRC, action: 'bind', projectId,
    conversation: { sourceId: SRC, conversationId: 'conv-p1' }, userAuthorized: true,
  }, { owner: true });
  const pending = seedPending('project', projectId, 'weekend_activity', [
    { conv: 'conv-p1', subject: 'rb_run', raw: '项目里第一次在清晨跑步训练', text: '项目成员在河滨步道清晨跑步五公里配速稳定' },
    { conv: 'conv-p1', subject: 'rb_swim', raw: '项目里第二次在清晨游泳训练', text: '项目成员在室内泳池清晨游泳一千米自由泳' },
    { conv: 'conv-p1', subject: 'rb_yoga', raw: '项目里第三次在清晨瑜伽训练', text: '项目成员在天台清晨瑜伽拉伸四十分钟' },
  ], { conv: 'conv-p1', raw: '项目里第四次在清晨跑步训练', text: '项目成员在河滨步道清晨跑步累计四次' });
  const globalPending = seedPending('global', '*', 'weekend_activity', [
    { conv: 'conv-a', subject: 'weekend_hiking', raw: '我这个月已经第三次在周末去爬山了', text: '用户本月已三次在周末爬山' },
    { conv: 'conv-a', subject: 'weekend_cycling', raw: '上周末我又去骑行了四十公里', text: '用户上周末骑行四十公里' },
    { conv: 'conv-b', subject: 'weekend_badminton', raw: '上上周末我参加了社区羽毛球活动', text: '用户上上周末参加社区羽毛球活动' },
  ], { conv: 'conv-b', raw: '这个月我第四次在周末去爬山了', text: '用户本月已四次在周末爬山' });

  let server = null;
  let port = 0;
  const startReal = async () => {
    server = createHttpServer({
      db: core.db, store: core.store, blobs: core.blobs,
      logger: new Logger(paths.logsDir),
      runtime: {
        instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
        nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
        platform: process.platform, arch: process.arch, dataRoot: root, port,
      },
      secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
      collaborativePolicy: ON,
      observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
      sourceBindings: { adapterSourceId: SRC },
      onStop: () => server.close(),
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
    port = server.address().port;
  };
  const stopServer = async () => {
    const s = server;
    server = null;
    s.closeAllConnections?.();
    await new Promise((resolve) => s.close(resolve));
  };
  // 旧 Core 语义 mock（HF9 形状：无 callerContext/linked 字段、无 proof，
  // recall/search 透传非 global meta）。无旧版二进制，此为混装 mock。
  const startOldMock = async () => {
    server = createServer((req2, res) => {
      let data = '';
      req2.on('data', (c) => { data += c; });
      req2.on('end', () => {
        const body = data ? JSON.parse(data) : {};
        const send = (status, payload) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        const leakRm = rmOf([rmItem('project', projectId, pending.identityId)]);
        if (req2.url === '/v1/memory/capabilities') {
          return send(200, { ok: true, data: CAPS_OLD });
        }
        if (req2.url === '/v1/memory/search') {
          if (body.callerContext !== undefined) {
            return send(400, { ok: false, error: { code: 'INVALID_INPUT', message: 'memory/search 含未知字段 callerContext', retryable: false } });
          }
          return send(200, { ok: true, data: { items: SEARCH_ITEMS, hasMore: false, relatedMaintenance: leakRm } });
        }
        if (req2.url === '/v1/recall') {
          return send(200, { ok: true, data: {
            planId: 'old-plan', coverage: 'unknown', mode: 'tool',
            blocks: [{ kind: 'memory', text: '项目事实' }], relatedMaintenance: leakRm,
          } });
        }
        if (req2.url === '/v1/context/feedback') {
          return send(200, { ok: true, data: { accepted: true, ledgerPersisted: true } });
        }
        if (req2.url === '/v1/memory/evidence') {
          if (body.targetEvidenceMode !== undefined) {
            return send(400, { ok: false, error: { code: 'INVALID_INPUT', message: '未知字段 targetEvidenceMode', retryable: false } });
          }
          return send(200, { ok: true, data: { items: [] } });
        }
        return send(404, { ok: false, error: { code: 'NOT_FOUND', message: 'nf', retryable: false } });
      });
    });
    await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  };

  await startReal();
  const base = `http://127.0.0.1:${port}`;
  const client = new CoreClient({
    coreUrl: base, token: secrets.adapterToken, logger,
    uploadTimeoutMs: 2000, toolTimeoutMs: 5000,
  });
  const tools = buildTools({
    config: resolveConfig({
      coreUrl: base, collaborativeEnabled: true, observationEnabled: true,
      toolRenderMaxChars: 20000,
    }),
    client,
    collector: {
      sessions: new Map([['live', { id: 'live', disposed: false }]]),
      currentTurnKey: () => null, turnHuman: () => null,
      status: () => ({}), flush: async () => {}, recheckIdentity: async () => {},
    },
    state: {
      sourceId: SRC, registered: true,
      coreIdentity: { dbId: core.store.dbId(), restoreEpoch: core.store.restoreEpoch() },
      data: { conversations: {} }, summary: () => ({}),
      latestHumanEventId: () => null, syncStateValid: () => true,
    },
    logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  const tool = (n) => tools.find((t) => t.name === n);
  const query = '清晨 跑步 游泳 瑜伽 训练';
  try {
    const bound = await tool('memory_search').execute({ query, limit: 10 }, exec('conv-p1'));
    assert.equal(bound.ok, true, JSON.stringify(bound));
    assert.equal(bound.data.result.relatedMaintenance?.items[0]?.identityId, pending.identityId,
      'HF11 绑定会话见项目 meta');
    const target = bound.data.result.relatedMaintenance.items[0].path.evidence.targets[0];
    const unbound = await tool('memory_search').execute({ query, limit: 10 }, exec('live'));
    assert.ok(unbound.data.result.items.length >= 3, '未绑定普通结果不丢');
    assert.ok(!JSON.stringify(unbound.data.result.relatedMaintenance ?? null)
      .includes(pending.identityId), '未绑定不见项目 meta');
    const globalOut = await tool('memory_search').execute(
      { query: '周末 爬山 骑行 羽毛球', limit: 10 }, exec('live'));
    assert.equal(globalOut.data.result.relatedMaintenance?.items[0]?.identityId,
      globalPending.identityId, 'global 合法提示保留');

    // 热回滚：同 URL/同库换旧语义 Core，Adapter 活着、TTL 内。
    await stopServer();
    await startOldMock();
    // 换进程后 keep-alive stale socket 可致首次 CORE_UNAVAILABLE
    // （不误判旧协议）；有界重试同一只读查询应恢复，不停死。
    const searchRetryStale = async () => {
      let out = await tool('memory_search').execute({ query, limit: 10 }, exec('conv-p1'));
      for (let i = 0; i < 2 && out.ok !== true && out.status === 'core_unavailable'; i += 1) {
        out = await tool('memory_search').execute({ query, limit: 10 }, exec('conv-p1'));
      }
      return out;
    };
    const rolled = await searchRetryStale();
    assert.equal(rolled.ok, true, `热回滚 search 不停死: ${JSON.stringify(rolled)}`);
    assert.equal(rolled.data.result.items.length, 1, '普通结果不丢');
    assert.equal(rolled.data.result.relatedMaintenance, undefined, '旧 Core 项目 meta 不泄露');
    const rolledRecall = await tool('context_lookup').execute(
      { userText: '清晨跑步游泳瑜伽训练安排' }, exec('conv-p1'));
    assert.equal(rolledRecall.ok, true, JSON.stringify(rolledRecall));
    assert.equal(rolledRecall.data.plan.relatedMaintenance, undefined, 'recall 不泄露');
    const rolledEv = await tool('memory_evidence').execute(
      { targetMemoryId: target.memoryId, targetRevision: target.revision }, exec('conv-p1'));
    assert.equal(rolledEv.ok, true, JSON.stringify(rolledEv));
    assert.equal(rolledEv.data.result.target.status, 'linked_unsupported',
      '旧证据覆盖 unknown，不冒充无证据');

    // 换回真实 HF11（同库、新 instance）：能力重新协商恢复。
    await stopServer();
    await startReal();
    const back1 = await searchRetryStale();
    assert.equal(back1.ok, true, JSON.stringify(back1));
    const back2 = await tool('memory_search').execute({ query, limit: 10 }, exec('conv-p1'));
    assert.equal(back2.data.result.relatedMaintenance?.items[0]?.identityId, pending.identityId,
      '换回 HF11 后项目 meta 恢复（非永久 false）');
    const evBack = await tool('memory_evidence').execute(
      { targetMemoryId: target.memoryId, targetRevision: target.revision }, exec('conv-p1'));
    assert.equal(evBack.data.result.target.status, 'linked_available',
      `linked 恢复: ${JSON.stringify(evBack.data)}`);
  } finally {
    if (server !== null) await stopServer();
    core.close(); helpers.removeRoot(root);
  }
});
