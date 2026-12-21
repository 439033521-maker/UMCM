/**
 * RB03 定向测试：memory_manage 集中 schema/预校验、umcm_status 有界摘要、
 * 结构化错误回执、旧调用兼容。零模型、零 Core 进程（假 deps 驱动真实 buildTools）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import {
  MANAGE_REQUIRED, classifyCoreError, memoryManageParameters, validateManageOperations,
} from '../lib/tool-contract.js';

const EXEC = { callId: 'rb03', agent: { session: { id: 'c1' } } };

function harness({ cfg = {}, coreResult = { committed: true, results: [] }, coreError = null, caps = null, coreStatus = null, sessions = 0 } = {}) {
  const calls = [];
  const sessionMap = new Map();
  for (let i = 0; i < sessions; i += 1) sessionMap.set(`conv-${i}`, { id: `conv-${i}`, disposed: false });
  const deps = {
    config: resolveConfig({ collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: true, ...cfg }),
    client: {
      call: async (method, path, opts = {}) => {
        calls.push({ method, path, body: opts.body });
        // 同响应 proof 头 meta（HF15/HF16 真实 Core 形状，含 governanceWrite）
        const meta = { instanceId: 'inst-1', callerGate: 'related-maintenance-v1', linkedGate: 'linked-current-v1', scopedGovernance: 'scoped-governance-v1', governanceWrite: 'governance-write-v1' };
        if (path === '/v1/memory/capabilities') {
          if (caps instanceof Error) throw caps;
          const data = caps ?? {
            protocolVersion: 1, enabled: true, scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready', scopes: ['global', 'project', 'conversation'],
            operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
            maxOperations: 20,
            // HF16 governanceWriteV1（来源已绑定，global/scoped readiness 分开）
            governanceWriteV1: {
              protocolVersion: 1, path: '/v1/memory/governance-write/v1',
              operations: ['memory_update', 'memory_manage', 'observation_submit',
                'observation_rescan', 'observation_maintenance_run'],
              globalReady: true, globalReason: 'ready', scopedReady: true, scopedReason: 'ready',
              readiness: {
                memory_update: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
                memory_manage: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
                observation_submit: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
                observation_rescan: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
                observation_maintenance_run: { globalReady: false, scopedReady: true, globalReason: 'binding_required', scopedReason: 'ready' },
              },
            },
            observation: { protocolVersion: 2, enabled: true, recallEnabled: false, operations: ['candidates', 'submit', 'maintenance', 'detail'] },
          };
          return opts.withMeta === true ? { data, meta } : data;
        }
        if (path === '/v1/status') {
          if (coreStatus instanceof Error) throw coreStatus;
          const data = coreStatus ?? { ready: true, apiVersion: 1, schemaVersion: 'schema008', workerState: 'paused_no_model', extractQueue: { pending: 2 } };
          return opts.withMeta === true ? { data, meta } : data;
        }
        if (coreError) throw coreError;
        return opts.withMeta === true ? { data: coreResult, meta } : coreResult;
      },
      health: async () => ({ ready: true, apiVersion: 1, instanceId: 'inst-1' }),
      status: () => ({
        state: 'connected', configured: true, coreUrl: 'http://127.0.0.1:8766',
        lastOkAtMs: 1, lastErrorAtMs: null, lastErrorCode: null, consecutiveFailures: 0,
        nextRetryAtMs: null, apiVersion: 1, instanceId: 'inst-1', ready: true,
      }),
    },
    collector: {
      sessions: sessionMap,
      status: () => ({
        stats: { eventsSeen: 9999 }, registered: true, sessionApi: {},
        sessions: [...sessionMap.keys()].map((id) => ({
          conversationId: id, queued: 2, pending: 1, inflight: 0, retryWait: 1,
          deferred: 0, maxAttempts: 1, currentTurn: 3, disposed: false,
          boundary: 'complete', coverage: { coverage: 'complete_range' },
        })),
        reclaimedSessions: [],
      }),
      flush: async () => {}, recheckIdentity: async () => {},
      currentTurnKey: () => 'turn-1', turnHuman: () => null,
    },
    state: {
      sourceId: 'src-rb03', registered: true, coreIdentity: { restoreEpoch: 'epoch-1' },
      summary: () => ({ sourceId: 'src-rb03', conversations: sessions }),
      latestHumanEventId: () => null, syncStateValid: () => true,
    },
    logger: { info() {}, warn() {}, error() {} },
    evidence: null,
    runtime: { capabilities: { recall: true }, versions: { dshGo: '2.1.0' }, facts: { node: 'v24' }, observations: { compact: { seen: 1 } } },
  };
  return { calls, deps, tools: buildTools(deps) };
}

const validOps = {
  create: { opId: 'o1', action: 'create', scope: 'global', scopeId: '*', kind: 'fact', subjectKey: 'city', text: '住杭州', reason: 'r', evidenceRefs: [{ eventId: 1, role: 'direct' }] },
  correct: { opId: 'o1', action: 'correct', scope: 'global', scopeId: '*', targetId: 'm1', expectedRevision: 2, text: '住杭州', reason: 'r', evidenceRefs: [{ eventId: 1, role: 'correction' }] },
  supersede: { opId: 'o1', action: 'supersede', scope: 'project', scopeId: 'p1', targetId: 'm1', expectedRevision: 2, text: '住杭州', reason: 'r', evidenceRefs: [{ eventId: 1 }] },
  attach_evidence: { opId: 'o1', action: 'attach_evidence', scope: 'global', scopeId: '*', targetId: 'm1', expectedRevision: 2, reason: 'r', evidenceRefs: [{ eventId: 2, role: 'support' }] },
  consolidate: { opId: 'o1', action: 'consolidate', scope: 'global', scopeId: '*', kind: 'preference', subjectKey: 'coffee', text: '不喝含糖咖啡', reason: 'r', evidenceRefs: [{ eventId: 1 }, { eventId: 2 }] },
  retire: { opId: 'o1', action: 'retire', scope: 'global', scopeId: '*', targetId: 'm1', expectedRevision: 2, reason: 'r' },
};

test('RB03 schema：六 action 必填矩阵/合法值/证据角色/上限集中可见', () => {
  const params = memoryManageParameters();
  const items = params.properties.operations.items;
  assert.equal(params.properties.operations.maxItems, 20);
  assert.equal(items.additionalProperties, false);
  assert.deepEqual(items.properties.action.enum, Object.keys(validOps));
  assert.deepEqual(items.properties.kind.enum.slice(0, 5), ['fact', 'preference', 'decision', 'constraint', 'experience']);
  assert.deepEqual(items.properties.scope.enum, ['global', 'project', 'conversation']);
  assert.deepEqual(items.properties.evidenceRefs.items.properties.role.enum.slice(0, 3), ['direct', 'support', 'correction']);
  assert.equal(items.properties.text.maxLength, 500);
  assert.equal(items.anyOf.length, 6);
  for (const branch of items.anyOf) {
    const action = branch.properties.action.const;
    assert.deepEqual(branch.required, [...MANAGE_REQUIRED[action]], action);
  }
  const { tools } = harness();
  const manage = tools.find((t) => t.name === 'memory_manage');
  assert.deepEqual(manage.parameters, params);
});

test('RB03 预校验：六 action 合法形态通过（含旧客户端显式 null）', () => {
  for (const [action, op] of Object.entries(validOps)) {
    assert.equal(validateManageOperations('b1', [op]), null, action);
  }
  // 旧合法请求：可选字段显式 null、role 省略、keywords/valid 显式 null 均与 Core 语义一致。
  const legacy = {
    ...validOps.create, targetId: null, expectedRevision: null, keywords: null,
    validFromMs: null, validToMs: null, evidenceRefs: [{ eventId: 1, quote: null, role: null }],
  };
  assert.equal(validateManageOperations('b1', [legacy]), null);
});

test('RB03 预校验：非法参数逐项拒绝且不调用 Core', async () => {
  const invalidCases = [
    [{ ...validOps.correct, targetId: undefined }, 'targetId'],
    [{ ...validOps.correct, expectedRevision: 0 }, 'expectedRevision'],
    [{ ...validOps.create, kind: 'bogus' }, 'kind'],
    [{ ...validOps.create, scopeId: 'not-star' }, 'scopeId'],
    [{ ...validOps.create, evidenceRefs: [] }, 'evidenceRefs'],
    [{ ...validOps.create, evidenceRefs: [{ eventId: 1, role: 'bogus' }] }, 'role'],
    [{ ...validOps.create, evidenceRefs: [{ eventId: 0 }] }, 'eventId'],
    [{ ...validOps.create, text: 'x'.repeat(501) }, 'text'],
    [{ ...validOps.create, unknownField: 1 }, 'unknownField'],
    [{ ...validOps.create, action: 'delete' }, 'action'],
    [{ ...validOps.create, validFromMs: 200, validToMs: 100 }, 'validFromMs'],
  ];
  for (const [op, field] of invalidCases) {
    const err = validateManageOperations('b1', [op]);
    assert.ok(err !== null && err.field.includes(field), `${field}: ${JSON.stringify(err)}`);
  }
  assert.ok(validateManageOperations('b1', [validOps.create, { ...validOps.retire, opId: 'o1' }]).field.includes('opId'));
  assert.ok(validateManageOperations('', [validOps.create]).field.includes('batchId'));
  assert.ok(validateManageOperations('b1', []).field.includes('operations'));

  const { calls, tools } = harness();
  const manage = tools.find((t) => t.name === 'memory_manage');
  const out = await manage.execute({ batchId: 'b-bad', operations: [{ ...validOps.correct, targetId: undefined }] }, EXEC);
  assert.equal(out.ok, false);
  assert.equal(out.status, 'invalid_input');
  assert.equal(out.data.error.type, 'invalid_input');
  assert.ok(out.data.error.nextStep.includes('修正参数'));
  assert.equal(out.data.error.retryable, false);
  assert.equal(calls.length, 0, '非法参数不得调用 Core');
});

test('RB03 旧合法请求原样透传（不改幂等内容）+ receiptOffset 续页不变', async () => {
  const { calls, tools } = harness();
  const manage = tools.find((t) => t.name === 'memory_manage');
  const legacy = { ...validOps.create, targetId: null, keywords: null, evidenceRefs: [{ eventId: 1, role: null }] };
  const out = await manage.execute({ batchId: 'b-legacy', operations: [legacy] }, EXEC);
  assert.equal(out.ok, true);
  assert.deepEqual(calls.at(-1).body.operations, [legacy]);
  const page = await manage.execute({ batchId: 'b-legacy', receiptOffset: 5, receiptLimit: 3 }, EXEC);
  assert.equal(page.ok, true);
  assert.equal(calls.at(-1).path, '/v1/memory/manage/receipt');
  // HF15 R1：receipt 读回携可信 callerContext 重新授权，旧字段不变。
  assert.deepEqual(calls.at(-1).body, { batchId: 'b-legacy', sourceId: 'src-rb03', offset: 5, limit: 3, callerContext: { sourceId: 'src-rb03', conversationId: 'c1', epoch: 'epoch-1' } });
});

test('RB03 业务结果 guidance：deferred 同批重提 / review 与 protected 终止探查', async () => {
  const deferred = harness({
    coreResult: { committed: false, results: [{ opId: 'o1', action: 'create', outcome: 'deferred', reason: 'evidence_not_ingested' }] },
  });
  const out1 = await deferred.tools.find((t) => t.name === 'memory_manage')
    .execute({ batchId: 'b1', operations: [validOps.create] }, EXEC);
  assert.equal(out1.data.guidance.items[0].type, 'evidence_pending');
  assert.equal(out1.data.guidance.items[0].retryable, true);
  assert.ok(out1.data.guidance.items[0].nextStep.includes('batchId'));

  const rejected = harness({
    coreResult: { committed: true, results: [{ opId: 'o1', action: 'correct', outcome: 'rejected', reason: 'user_confirmed_protected' }] },
  });
  const out2 = await rejected.tools.find((t) => t.name === 'memory_manage')
    .execute({ batchId: 'b2', operations: [validOps.correct] }, EXEC);
  // HF16-02：correct 为 target-bearing 写，走版本化治理写入口 envelope，
  // 原 operations 在 request 内不改幂等内容，零 legacy manage 发送。
  const gwCall = rejected.calls.find((c) => c.path === '/v1/memory/governance-write/v1');
  assert.equal(gwCall.body.operation, 'memory_manage');
  assert.equal(gwCall.body.expectedCoreInstanceId, 'inst-1');
  assert.deepEqual(gwCall.body.request.operations, [validOps.correct]);
  assert.ok(!rejected.calls.some((c) => c.path === '/v1/memory/manage'));
  assert.equal(out2.data.guidance.items[0].type, 'permission_denied');
  assert.equal(out2.data.guidance.items[0].terminal, true);
  assert.ok(out2.data.guidance.items[0].nextStep.includes('并列'));

  const review = harness({
    coreResult: { committed: true, results: [{ opId: 'o1', action: 'create', outcome: 'review', reason: 'pending_review_exists_not_activated' }] },
  });
  const out3 = await review.tools.find((t) => t.name === 'memory_manage')
    .execute({ batchId: 'b3', operations: [validOps.create] }, EXEC);
  assert.equal(out3.data.guidance.items[0].terminal, true);
});

test('RB03 umcm_status 摘要：多会话仍有界完整、开关实际、原生未知、无凭据', async () => {
  // RB2-03：摘要改经显式 detail='summary' 获得（无参恢复旧完整形状，见 rb2 定向测试）；断言强度不变。
  const { tools } = harness({ sessions: 60 });
  const statusTool = tools.find((t) => t.name === 'umcm_status');
  const out = await statusTool.execute({ detail: 'summary' }, EXEC);
  assert.equal(out.ok, true);
  const d = out.data;
  assert.equal(d.view, 'summary');
  assert.equal(d.connection.ready, true);
  assert.equal(d.protocol.collaborativeProtocolVersion, 1);
  assert.equal(d.protocol.schemaVersion, 'schema008');
  assert.equal(d.capabilities.collaborative.effective, true);
  assert.equal(d.capabilities.observation.effective, true);
  assert.equal(d.capabilities.extraction.workerState, 'paused_no_model');
  assert.equal(d.permissions.explicitControlWrite, 'denied');
  assert.equal(d.ingestion.queuedEvents, 120);
  assert.equal(d.ingestion.state, 'pending');
  assert.equal(d.sourceId, 'src-rb03');
  assert.deepEqual(d.memorySkill, { enabled: true, guidanceMode: 'skill_short_guidance', nativeSkillLoadState: 'unknown_unverified' });
  assert.equal(d.collector.sessions, 60);
  assert.ok(!JSON.stringify(d).includes('token'), '不含凭据字段');
  const rendered = statusTool.output.render({ detail: 'summary' }, out)[0].text;
  assert.ok(rendered.length <= 4000, `渲染 ${rendered.length}`);
  const parsed = JSON.parse(rendered.slice(rendered.indexOf('\n') + 1));
  assert.equal(parsed.capabilities.collaborative.effective, true);
});

test('RB03 umcm_status：协商失败记 unknown 不伪造；diagnostics 恢复旧形状', async () => {
  const failing = harness({ caps: new Error('down'), coreStatus: new Error('down'), sessions: 2 });
  const out = await failing.tools.find((t) => t.name === 'umcm_status').execute({ detail: 'summary' }, EXEC);
  assert.equal(out.data.capabilities.collaborative.coreEnabled, 'unknown');
  assert.equal(out.data.capabilities.collaborative.effective, 'unknown');
  assert.equal(out.data.capabilities.extraction.workerState, 'unknown');

  const { tools } = harness({ sessions: 3 });
  const diag = await tools.find((t) => t.name === 'umcm_status').execute({ detail: 'diagnostics' }, EXEC);
  assert.equal(diag.data.view, 'diagnostics');
  assert.equal(diag.data.collector.sessions.length, 3);
  assert.equal(diag.data.collector.sessions[0].conversationId, 'conv-0');
  assert.ok(diag.data.hostFacts && diag.data.observations && diag.data.state);
  const rendered = tools.find((t) => t.name === 'umcm_status').output.render({ detail: 'diagnostics' }, diag)[0].text;
  assert.ok(rendered.length <= 4000);
  JSON.parse(rendered.slice(rendered.indexOf('\n') + 1));
});

test('RB03 错误回执分类：参数/版本/权限/不可用/终止 + 旧 status 兼容', async () => {
  const table = [
    ['INVALID_INPUT', 'invalid_input', false],
    ['OPERATION_CONFLICT', 'version_conflict', false],
    ['EPOCH_MISMATCH', 'version_conflict', true],
    ['UNAUTHORIZED', 'permission_denied', false],
    ['CORE_UNAVAILABLE', 'unavailable', true],
    ['CAPABILITY_UNSUPPORTED', 'terminal', false],
    ['NOT_FOUND', 'terminal', false],
    ['CANCELLED', 'cancelled', false],
  ];
  for (const [code, type, retryable] of table) {
    const c = classifyCoreError({ code, retryable });
    assert.equal(c.type, type, code);
    assert.ok(c.nextStep.length > 0, code);
  }
  const { tools } = harness({ coreError: Object.assign(new Error('版本冲突'), { code: 'OPERATION_CONFLICT', retryable: false, status: 409 }) });
  const out = await tools.find((t) => t.name === 'memory_search').execute({ query: 'x' }, EXEC);
  assert.equal(out.ok, false);
  assert.equal(out.status, 'core_error', '旧 status 保持');
  assert.equal(out.data.code, 'OPERATION_CONFLICT', '旧 data.code 保持');
  assert.equal(out.data.error.type, 'version_conflict');
  assert.ok(out.data.error.nextStep.includes('重新读取'));
  assert.equal(out.data.error.context.httpStatus, 409);
});

test('RB03 observation schema 枚举 + 结构化不可用终止语义', async () => {
  const { deps, tools } = harness();
  const obs = tools.find((t) => t.name === 'memory_observation');
  assert.deepEqual(obs.parameters.properties.action.enum, ['candidates', 'submit', 'detail', 'maintenance']);
  assert.deepEqual(obs.parameters.properties.scope.enum, ['global', 'project', 'conversation']);
  const bad = await obs.execute({ action: 'bogus' }, EXEC);
  assert.equal(bad.status, 'invalid_input');
  assert.equal(bad.data.error.type, 'invalid_input');
  // config 已冻结：用可变副本重建工具，模拟宿主缓存旧定义而本地已关闭。
  const deps2 = { ...deps, config: { ...deps.config } };
  const obs2 = buildTools(deps2).find((t) => t.name === 'memory_observation');
  deps2.config.observationEnabled = false;
  const off = await obs2.execute({ action: 'candidates' }, EXEC);
  assert.equal(off.status, 'observation_unavailable');
  assert.equal(off.data.reason, 'local_disabled', '旧 reason 保持');
  assert.equal(off.data.error.type, 'terminal');
  assert.equal(off.data.error.terminal, true);
});
