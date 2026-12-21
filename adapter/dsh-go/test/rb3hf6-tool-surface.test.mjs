/**
 * HF6 P1 专项：工具描述/Schema 瘦身 + Agent 可见回执语义投影。
 * - 描述预算上限与稀有细节移出常驻面（动态回执携带）；
 * - Schema 结构与 Hotfix5 基线 diff 仅 evidenceRefs.role 必填（P0）；
 * - 投影矩阵各 outcome 必要字段保留、调试/重复字段去除、体积对比；
 * - 极端长 ID / 分页 / deferred / partial 语义不丢、合法 JSON。
 * 投影只作用于 render；execute 返回与 Core 完整合同不在本文件改动范围。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildTools, renderResult, renderStructuredResult, BASELINE_TOOL_DESCRIPTIONS } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

function toolsFor(memorySkillEnabled) {
  const config = resolveConfig({
    collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled,
  });
  return buildTools({
    config,
    client: { call: async () => ({}), health: async () => null, status: () => ({}) },
    collector: { status: () => ({}), flush: async () => {} },
    state: { sourceId: 's', registered: false, coreIdentity: {}, summary: () => ({}) },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  });
}
const byName = (tools, name) => tools.find((t) => t.name === name);
function parse(part) {
  return JSON.parse(part.text.slice(part.text.indexOf('\n') + 1));
}
function paramDescriptions(value, out = []) {
  if (value === null || typeof value !== 'object') return out;
  if (Array.isArray(value)) { for (const v of value) paramDescriptions(v, out); return out; }
  for (const [k, v] of Object.entries(value)) {
    if (k === 'description' && typeof v === 'string') out.push(v);
    else paramDescriptions(v, out);
  }
  return out;
}

test('HF6 P1 描述预算：manage/observation 等瘦身，稀有映射细节不在常驻面', () => {
  const tools = toolsFor(false);
  const budgets = {
    memory_manage: 260, memory_observation: 260, memory_evidence: 180,
    memory_detail: 140, umcm_status: 180, history_read: 120,
  };
  for (const [name, cap] of Object.entries(budgets)) {
    const d = byName(tools, name).description;
    assert.ok(d.length <= cap, `${name} description ${d.length} <= ${cap}`);
  }
  const descTotal = tools.reduce((n, t) => n + t.description.length, 0);
  const paramDescTotal = tools.reduce(
    (n, t) => n + paramDescriptions(t.parameters).join('').length, 0);
  const listJson = JSON.stringify(tools.map((t) => ({
    name: t.name, description: t.description, parameters: t.parameters,
  })));
  // Hotfix5 基线 A：descriptions 2957 / paramDescriptions 4886 / listJson 21489 chars
  // HF8-01/02 合法新增常驻结构：memory_update claim（与 manage 共用合同）
  // 与 history_search 分支游标；描述总量仍守 HF6 预算，listJson 上限按
  // 新增结构实测上调（19629），不以长描述换结构。
  assert.ok(descTotal <= 1400, `descriptions total ${descTotal}`);
  assert.ok(paramDescTotal <= 3200, `param descriptions total ${paramDescTotal}`);
  assert.ok(listJson.length <= 20200, `tool list JSON ${listJson.length}`); // HF14-05 viewId/evidenceScope 合法结构增量
  const resident = listJson;
  assert.ok(!resident.includes('deflate_base64url'), 'deflate 细节移出常驻面');
  assert.ok(!resident.includes('request_order_index'), '序号映射细节移出常驻面');
  // 核心约束仍在描述内可判读
  assert.match(byName(tools, 'memory_manage').description, /deferred/);
  assert.match(byName(tools, 'memory_observation').description, /foreground/);
  assert.match(byName(tools, 'memory_observation').description, /不每轮巡检/);
  assert.match(byName(tools, 'memory_detail').description, /viewId/);
  assert.match(byName(tools, 'umcm_status').description, /detail=summary/);
});

test('HF6 P1 A baseline 两条逐字节冻结，B 仅切换 context/search 描述', () => {
  const a = toolsFor(false);
  const b = toolsFor(true);
  assert.equal(byName(a, 'context_lookup').description, BASELINE_TOOL_DESCRIPTIONS.contextLookup);
  assert.equal(byName(a, 'memory_search').description, BASELINE_TOOL_DESCRIPTIONS.memorySearch);
  assert.equal(
    byName(a, 'context_lookup').description,
    '查询与当前请求相关的长期记忆、进行中的任务和近期证据。用户说「继续/接着做」、需要旧事实或跨会话续接时调用；不保证每轮自动注入。',
  );
  for (const t of a) {
    const other = byName(b, t.name);
    assert.deepEqual(other.parameters, t.parameters, `${t.name} schema A/B 一致`);
    if (!['context_lookup', 'memory_search'].includes(t.name)) {
      assert.equal(other.description, t.description, `${t.name} 描述不受 B 规则污染`);
    }
  }
  assert.notEqual(byName(b, 'context_lookup').description, byName(a, 'context_lookup').description);
});

function skeleton(value) {
  if (Array.isArray(value)) return value.map(skeleton);
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (k === 'description') continue;
      out[k] = skeleton(value[k]);
    }
    return out;
  }
  return value;
}

test('HF6/HF8/HF9 Schema 结构：role 必填 + HF8 claim/分支游标 + HF9 targetRevision（相对 Hotfix5 基线）', () => {
  const tools = toolsFor(false);
  assert.deepEqual(tools.map((t) => t.name), [
    'context_lookup', 'memory_search', 'history_search', 'history_read', 'memory_update',
    'task_list', 'task_get', 'task_update', 'project_list', 'project_bind',
    'memory_manage', 'memory_evidence', 'memory_detail', 'memory_observation', 'umcm_status',
  ]);
  const obs = byName(tools, 'memory_observation');
  const evidenceRef = obs.parameters.properties.evidenceRefs.items;
  assert.deepEqual(evidenceRef.required, ['eventId', 'quote', 'role'], 'P0 role 必填保留');
  assert.deepEqual(evidenceRef.properties.role.enum, ['direct', 'support', 'correction']);
  assert.deepEqual(obs.parameters.properties.action.enum,
    ['candidates', 'submit', 'detail', 'maintenance']);
  assert.deepEqual(obs.parameters.properties.mode.enum,
    ['status', 'run', 'rescan', 'diagnostics', 'foreground']);
  const update = byName(tools, 'memory_update');
  assert.deepEqual(update.parameters.properties.claim.required,
    ['aspectKey', 'objectKey', 'stance'], 'HF8 memory_update claim 共用合同');
  const history = byName(tools, 'history_search');
  for (const k of ['scanUnindexedTail', 'tailCursor', 'substringScan', 'substringCursor', 'auditCursor']) {
    assert.ok(history.parameters.properties[k], `HF8 history_search ${k}`);
  }
  const manage = byName(tools, 'memory_manage');
  assert.deepEqual(
    manage.parameters.properties.operations.items.properties.action.enum,
    ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
  );
  assert.ok(byName(tools, 'memory_evidence').parameters.properties.targetRevision,
    'HF9 memory_evidence targetRevision 可选参数');
  // 剥离全部 description 后的结构骨架哈希：HF8 diff 仅 memory_update
  // claim/元数据字段与 history_search 分支游标参数（+HF6 role 必填），
  // HF9 diff 仅 memory_evidence.targetRevision 可选参数，
  // HF11 diff 仅 memory_observation anyOf action required 分支
  // （共用 properties，字段集不变）；哈希随合同更新，新增结构须在此登记。
  const skel = tools.map((t) => ({
    name: t.name, parameters: skeleton(t.parameters), output: skeleton(t.output.schema),
  }));
  const obsSkel = skel.find((t) => t.name === 'memory_observation');
  const req = obsSkel.parameters.properties.evidenceRefs.items.required;
  obsSkel.parameters.properties.evidenceRefs.items.required = req.filter((x) => x !== 'role');
  const hash = createHash('sha256').update(JSON.stringify(skel)).digest('hex');
  assert.equal(hash, 'e72d8b4dcf632da30e38538a80d0d0105db30a1615eb68169a1119c5ddc6b0be',
    'schema 结构 diff 仅既有登记 + HF14-05 evidence viewId/evidenceScope');
});

test('HF6 P1 投影：manage 成功/拒绝/review 保留身份原因下一步，去调试包装', () => {
  const data = {
    result: {
      protocolVersion: 1, batchId: 'b1', committed: true, replayed: false,
      totalResults: 3, returnedResults: 3, offset: 0, hasMore: false, nextOffset: null,
      internalAudit: { traceId: 'x'.repeat(200), spans: [1, 2, 3] },
      results: [
        { opId: 'o1', action: 'create', outcome: 'applied', memoryId: 'm1', revision: 1, state: 'active', debug: 'y'.repeat(100) },
        { opId: 'o2', action: 'correct', outcome: 'rejected', memoryId: 'm2', revision: 4, state: 'active', reason: 'user_confirmed_protected', code: 'user_confirmed_protected', nextStep: 'user_decision', retryable: false, relatedMemoryId: 'm2', relatedRevision: 4 },
        { opId: 'o3', action: 'create', outcome: 'review', memoryId: 'm3', revision: 1, state: 'review', reason: 'pending_review_exists_not_activated', code: 'pending_review_exists', nextStep: 'user_decision', retryable: false, relatedMemoryId: 'm9', relatedRevision: 7 },
      ],
    },
    guidance: { items: [{ outcome: 'rejected', reason: 'user_confirmed_protected', type: 'permission_denied', nextStep: '目标受保护：终止，不要建并列记录。', retryable: false, terminal: true }] },
  };
  const before = JSON.stringify(data);
  const [part] = renderStructuredResult({}, { ok: true, status: 'ok', message: '', data }, 4000);
  const out = parse(part);
  assert.equal(JSON.stringify(data), before, 'render 不改动原始回执对象');
  assert.equal(out.result.committed, true);
  assert.equal(out.result.replayed, false);
  assert.equal(out.result.results[0].memoryId, 'm1');
  assert.equal(out.result.results[0].revision, 1);
  assert.equal(out.result.results[1].outcome, 'rejected', '拒绝不渲染成成功');
  assert.equal(out.result.results[1].code, 'user_confirmed_protected');
  assert.equal(out.result.results[1].relatedRevision, 4);
  assert.equal(out.result.results[2].outcome, 'review');
  assert.equal(out.result.results[2].relatedMemoryId, 'm9');
  assert.ok(out.guidance.items[0].nextStep.includes('不要建并列'));
  assert.equal(out.result.protocolVersion, undefined);
  assert.equal(out.result.internalAudit, undefined);
  assert.equal(out.result.results[0].debug, undefined);
  assert.ok(part.text.length < before.length, `体积 ${part.text.length} < 原始 ${before.length}`);
});

test('HF6 P1 投影：deferred 未提交无续页，极端长 ID 映射由回执 guidance 携带', () => {
  const esc = '"'.repeat(120);
  const results = Array.from({ length: 20 }, (_, i) => ({
    opId: `${esc}${i}`, action: 'create', outcome: 'deferred',
    reason: i % 2 ? 'evidence_not_ingested' : 'batch_deferred_not_committed',
    code: 'evidence_not_ingested', nextStep: 'retry_after_ingest', retryable: true,
  }));
  const data = {
    result: {
      protocolVersion: 1, batchId: 'b'.repeat(200), committed: false, replayed: false,
      results, totalResults: 20, returnedResults: 20, offset: 0, hasMore: false, nextOffset: null,
    },
    guidance: { items: [{ outcome: 'deferred', reason: 'evidence_not_ingested', type: 'evidence_pending', nextStep: '同 batchId/opId 稍后重提。', retryable: true, terminal: false }] },
  };
  const [part] = renderStructuredResult(
    { batchId: data.result.batchId, operations: results.map((r) => ({ opId: r.opId })) },
    { ok: true, status: 'ok', message: '', data }, 4000,
  );
  assert.ok(part.text.length <= 4000);
  const out = parse(part);
  assert.equal(out.result.committed, false, '未提交明示');
  assert.equal(out.result.receiptContinuation, undefined, 'deferred 无回执续页');
  assert.ok(out.result.pendingEvidenceCount >= 1);
  assert.match(part.text, /opIdMapping|opIds|groups/, '映射/分组说明在动态回执');
  assert.match(part.text, /evidence_not_ingested/);
});

test('HF6 P1 投影：已提交批量分页续页只读，hasMore/nextOffset 一致', () => {
  const results = Array.from({ length: 20 }, (_, i) => ({
    opId: `op-${i}-${'x'.repeat(80)}`, action: 'create', outcome: 'applied',
    memoryId: `mem-${i}-${'y'.repeat(60)}`, revision: 1, state: 'active', reason: 'r'.repeat(120),
  }));
  const data = {
    result: {
      protocolVersion: 1, batchId: 'b20', committed: true, replayed: true,
      results, totalResults: 20, returnedResults: 20, offset: 0, hasMore: false, nextOffset: null,
    },
  };
  const [part] = renderStructuredResult({}, { ok: true, status: 'ok', message: '', data }, 4000);
  assert.ok(part.text.length <= 4000);
  const r = parse(part).result;
  assert.equal(r.replayed, true);
  assert.equal(r.hasMore, true, 'partial 页不渲染 complete');
  assert.equal(r.nextOffset, r.results.length);
  assert.equal(r.receiptContinuation.receiptOffset, r.nextOffset);
  assert.equal(r.receiptContinuation.batchId, 'b20');
  assert.equal(r.results[0].memoryId, results[0].memoryId, '长 ID 不摘要');
});

test('HF6 P1 投影：错误信封去重复但不吞 400/500 性质与 nextStep', () => {
  for (const [status, code, http] of [
    ['invalid_input', 'INVALID_INPUT', 400],
    ['core_error', 'INTERNAL', 500],
  ]) {
    const message = `Core 返回错误：${code}（evidenceRefs[0].role 缺失）`;
    const data = {
      code, retryable: false, detail: 'evidenceRefs[0].role 缺失', field: 'evidenceRefs[0].role',
      error: {
        type: code === 'INTERNAL' ? 'unavailable' : 'invalid_input', code,
        reason: message, context: { httpStatus: http, field: 'evidenceRefs[0].role' },
        nextStep: '补齐 role 后重提，不要原样重试。', retryable: false, terminal: false,
      },
    };
    const [part] = renderStructuredResult({}, { ok: false, status, message, data }, 4000);
    assert.ok(part.text.startsWith(`${status}:`), 'head 保留失败状态，不渲染 ok');
    const out = parse(part);
    assert.equal(out.code, code);
    assert.equal(out.error.context.httpStatus, http, '400/500 性质保留');
    assert.match(out.error.nextStep, /补齐 role/);
    assert.equal(out.field, 'evidenceRefs[0].role');
    assert.equal(out.retryable, undefined, '顶层重复 retryable 去除（error 内保留）');
    assert.equal(out.error.retryable, false);
    assert.equal(out.error.reason, undefined, '与 head 重复的 reason 去除');
    assert.equal(out.detail, undefined, '已含于 message 的 detail 去除');
  }
});

test('HF6 P1 投影：检索 partial/coverage/游标/来源保留，去评分调试字段', () => {
  const item = {
    memoryId: 'm1', scope: 'global', scopeId: '*', kind: 'preference', subjectKey: 'coffee',
    text: '平时喝美式咖啡', keywords: ['咖啡'], status: 'active', evidence: 'explicit',
    revision: 3, pinned: false, autoRecall: true, authority: 'user_confirmed',
    sourceRequired: true, validFromMs: null, validToMs: null,
    createdAtMs: 1, updatedAtMs: 2, sources: [{ eventId: 9, revision: 3, role: 'direct' }],
    independentEvidence: 1, duplicateEvidence: 0, evidenceOccurredMaxMs: 5,
    evidenceWeight: 0.9, factClaim: { state: 'declared', revision: 3, claim: { aspectKey: 'drink', objectKey: 'americano', stance: 'affirm' } },
    score: 12.3,
  };
  const data = { result: { items: [item], nextCursor: 'cursor-abc' } };
  const [part] = renderResult({}, { ok: true, status: 'ok', message: '', data }, 4000);
  const out = parse(part);
  assert.equal(out.result.hasMore, true);
  assert.equal(out.result.nextCursor, 'cursor-abc');
  assert.equal(out.result.items[0].text, '平时喝美式咖啡');
  assert.equal(out.result.items[0].revision, 3);
  assert.deepEqual(out.result.items[0].sources, [{ eventId: 9, revision: 3, role: 'direct' }]);
  assert.equal(out.result.items[0].score, undefined);
  assert.equal(out.result.items[0].evidenceWeight, undefined);
  assert.ok(part.text.length < JSON.stringify(data).length, '体积小于原始');

  // history_search partial 不得渲染成 complete
  const hist = {
    result: {
      items: [{
        eventRef: { sourceId: 's', conversationId: 'c', eventKey: 'k1', eventId: 7 },
        occurredAtMs: 10, receivedAtMs: 11, actor: 'human', kind: 'user_message',
        phase: 'visible', nativeType: 'x', excerpt: '原话片段', coverage: 'partial',
        partialIndex: true, isCurrent: false, matchedVia: 'index', attachments: [],
      }],
      nextCursor: 'hc', coverage: 'partial', partialIndex: true, indexCoverage: 'partial',
      scanned: 999, scanTruncated: true,
      unindexedTail: { events: 3, matches: 1, scanned: 3, truncated: true, itemsIncluded: false },
    },
    explicitUserHistoryRequest: false,
  };
  const [hpart] = renderResult({}, { ok: true, status: 'ok', message: '', data: hist }, 4000);
  const hout = parse(hpart);
  assert.equal(hout.result.coverage, 'partial');
  assert.equal(hout.result.indexCoverage, 'partial');
  assert.equal(hout.result.items[0].eventRef.eventKey, 'k1', 'history_read 操作身份完整');
  assert.equal(hout.result.items[0].excerpt, '原话片段');
  assert.equal(hout.result.scanned, undefined);
  assert.equal(hout.result.unindexedTail.truncated, true);
  assert.equal(hout.explicitUserHistoryRequest, false);
});

test('HF6 P1 投影：检索超预算合法 JSON，弹尾项撤销游标并给重查 guidance', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({
    memoryId: `m${i}-${'z'.repeat(120)}`, text: '正文'.repeat(200), status: 'active',
    revision: 1, scope: 'global', scopeId: '*', kind: 'fact', subjectKey: `s${i}`,
    sources: [{ eventId: i + 1, revision: 1, role: 'direct' }],
  }));
  const data = { result: { items, nextCursor: 'cursor-xyz' } };
  const [part] = renderResult({}, { ok: true, status: 'ok', message: '', data }, 4000);
  assert.ok(part.text.length <= 4000);
  const out = parse(part);
  assert.ok(out.result.items.length >= 1);
  if (out.result.items.length < 20) {
    assert.equal(out.result.nextCursor, null, '弹项后旧游标会跳项，必须撤销');
    assert.equal(out.result.hasMore, true);
    assert.match(out.result.guidance, /减小 limit/);
  }
});

test('HF6 P1 投影：context plan partial 保留 coverage/refs，去计划调试字段', () => {
  const data = {
    plan: {
      planId: 'p1', memoryRevision: 9, turnKey: 't', requestKey: 'r', mode: 'tool',
      blocks: [{ kind: 'memory', text: '相关记忆正文', refs: ['m1'] }],
      blockSha256: 'a'.repeat(64), estimatedTokens: 100, tokenEstimate: 'estimated',
      budget: 1200, coverage: 'partial', taskId: 'task1',
    },
  };
  const [part] = renderResult({}, { ok: true, status: 'ok', message: '', data }, 4000);
  const out = parse(part);
  assert.equal(out.plan.coverage, 'partial', 'partial 不渲染 complete');
  assert.equal(out.plan.blocks[0].text, '相关记忆正文');
  assert.deepEqual(out.plan.blocks[0].refs, ['m1']);
  assert.equal(out.plan.planId, undefined);
  assert.equal(out.plan.blockSha256, undefined);
  assert.ok(part.text.length < JSON.stringify(data).length);
});

test('HF6 P1 投影：evidence 原文逐字可取、current 去重、去 restoreEpoch', () => {
  const item = {
    eventId: 42, sourceId: 'src', conversationId: 'c1', eventKey: 'k42', actor: 'human',
    occurredMs: 123, text: '我平时早上六点半起床，喝美式。', truncated: false,
    independent: true, current: true,
  };
  const data = {
    result: {
      items: [item], total: 1, offset: 0, returned: 1, hasMore: false, nextOffset: null,
      currentEvidence: item, currentStatus: 'confirmed', restoreEpoch: 'epoch-1',
    },
  };
  const [part] = renderStructuredResult({}, { ok: true, status: 'ok', message: '', data }, 4000);
  const out = parse(part);
  assert.ok(out.result.items[0].text.includes('六点半起床'), 'quote 可逐字取自 text');
  assert.equal(out.result.items[0].eventId, 42);
  assert.equal(out.result.currentStatus, 'confirmed');
  assert.deepEqual(out.result.currentEvidence, { eventId: 42, current: true, sameAsItems: true });
  assert.equal(out.result.restoreEpoch, undefined);
});

test('HF6 P1 投影：detail 身份/版本/来源/权限保留，stale 给重读 guidance', () => {
  const data = {
    result: {
      memoryId: 'm1', scope: 'global', scopeId: '*', kind: 'fact', subjectKey: 'residence',
      text: '住在杭州', keywords: ['杭州'], status: 'active', evidence: 'explicit', revision: 2,
      pinned: false, autoRecall: true, authority: 'user_confirmed', sourceRequired: true,
      validFromMs: null, validToMs: null, createdAtMs: 1, updatedAtMs: 2,
      sources: [{ eventId: 5, revision: 2, role: 'direct' }],
      independentEvidence: 1, duplicateEvidence: 0, evidenceWeight: 1,
      factClaim: { state: 'declared', revision: 2, claim: { aspectKey: 'residence_city', objectKey: 'hangzhou', stance: 'affirm' } },
      viewId: 'v1.abc', viewStatus: 'current', restoreEpoch: 'e1', memoryRevision: 44,
      sourcesTotal: 1, sourcesReturned: 1, sourceOffset: 0, sourcesHasMore: false, nextSourceOffset: null,
      observationState: null, governanceOnly: false, truncated: false, textTotalChars: 4,
      textOffset: 0, textHasMore: false, nextTextOffset: null, eligible: true,
      versionStates: [{ revision: 2, factStatus: 'asserted', factFromMs: null, factToMs: null, changeKind: 'fact_change', factClaim: { state: 'declared', claim: { aspectKey: 'residence_city', objectKey: 'hangzhou', stance: 'affirm' } } }],
      versionStatesTotal: 1, versionStatesReturned: 1, versionOffset: 0,
      versionHasMore: false, nextVersionOffset: null,
    },
  };
  const [part] = renderStructuredResult({}, { ok: true, status: 'ok', message: '', data }, 4000);
  const out = parse(part);
  assert.equal(out.result.text, '住在杭州');
  assert.equal(out.result.authority, 'user_confirmed');
  assert.deepEqual(out.result.sources, [{ eventId: 5, revision: 2, role: 'direct' }]);
  assert.equal(out.result.versionStates[0].factClaim.claim.objectKey, 'hangzhou');
  assert.equal(out.result.viewId, 'v1.abc');
  assert.equal(out.result.restoreEpoch, undefined);
  assert.equal(out.result.evidenceWeight, undefined);
  assert.ok(part.text.length < JSON.stringify(data).length);

  const stale = {
    result: {
      memoryId: 'm1', viewStatus: 'stale', viewId: 'v1.new', staleViewId: 'v1.old',
      revision: 3, restoreEpoch: 'e1', memoryRevision: 45,
      restart: { textOffset: 0, sourceOffset: 0, versionOffset: 0, viewId: 'v1.new' },
      message: 'detail_view_changed_restart_from_beginning',
    },
  };
  const [spart] = renderStructuredResult({}, { ok: true, status: 'ok', message: '', data: stale }, 4000);
  const sout = parse(spart);
  assert.equal(sout.result.viewStatus, 'stale');
  assert.equal(sout.result.restart.viewId, 'v1.new');
  assert.match(sout.result.guidance, /从头重读/);
});

test('HF6 P1 投影：Observation submit/candidates/detail/foreground 矩阵', () => {
  // submit applied
  const submit = {
    result: {
      outcome: 'applied', committed: true, identityId: 'id1', identityKey: 'k'.repeat(80),
      memoryId: 'm9', revision: 2, state: 'active', independentEvidence: 2,
      support: {
        independentSupport: 2, humanDirectSupport: 2, supportSources: 2, contextSources: 0,
        contradictSources: 1, historicalDependencies: 0, historicalEvidence: 0,
        requiredAspects: ['routine'], missingAspects: [], aspectCoverage: { routine: 2 },
        declarationState: 'declared', unresolvedRelations: ['m7'], conflictingRelations: [],
      },
      changeGeneration: 5,
    },
  };
  let out = parse(renderStructuredResult({}, { ok: true, status: 'ok', message: '', data: submit }, 4000)[0]);
  assert.equal(out.result.outcome, 'applied');
  assert.equal(out.result.identityId, 'id1');
  assert.equal(out.result.changeGeneration, 5);
  assert.deepEqual(out.result.support.unresolvedRelations, ['m7'], '未决关系保留');
  assert.equal(out.result.identityKey, undefined);
  // HF7-02：原断言 aspectCoverage===undefined 把删除业务判断字段当优化目标，
  // 已证实误导（FA-W13-8 replay eligible=false/declarationState 被省）；
  // 改为值保真：support 完整透传，含空数组（已核对无冲突 ≠ 未知）。
  assert.deepEqual(out.result.support.aspectCoverage, { routine: 2 }, 'aspectCoverage 值保真');
  assert.equal(out.result.support.declarationState, 'declared');
  assert.equal(out.result.support.humanDirectSupport, 2);
  assert.equal(out.result.support.historicalEvidence, 0);
  assert.deepEqual(out.result.support.missingAspects, []);
  assert.deepEqual(out.result.support.conflictingRelations, []);

  // submit review 未提交
  const review = {
    result: {
      outcome: 'review', reason: 'identity_retired_requires_reverify',
      committed: false, identityId: 'id2', state: 'retired',
    },
  };
  out = parse(renderStructuredResult({}, { ok: true, status: 'ok', message: '', data: review }, 4000)[0]);
  assert.equal(out.result.committed, false);
  assert.equal(out.result.reason, 'identity_retired_requires_reverify');

  // candidates
  const cand = {
    result: {
      protocolVersion: 2, viewStatus: 'current', viewId: 'cv1', stageRows: [1, 2],
      embedding: { hits: 0, degradation: null, status: 'not_provided' },
      scannedRows: 500, scanBound: 500, totalCandidates: 1, totalPotentialCandidates: 0,
      offset: 0, returned: 1, hasMore: false, nextOffset: null,
      candidates: [{
        association: 'confirmed', candidateId: 'h'.repeat(32), memoryId: 'm1', revision: 1,
        subjectKey: 'routine', kind: 'fact', score: 3.2, relation: 'support', blockers: [],
        independentEvidence: 1, hasHumanDirect: true, isObservation: false,
        observationState: null, eligible: true, governanceOnly: false, textPreview: '六点半起床',
      }],
      potentialCandidates: [],
      existingObservations: [{
        identityId: 'id1', topicKey: 'routine', facetKey: 'morning', granularity: 'aspect',
        state: 'pending_verification', currentMemoryId: 'm9', verifiedRevision: 1, changeGeneration: 4,
      }],
    },
  };
  out = parse(renderStructuredResult({}, { ok: true, status: 'ok', message: '', data: cand }, 4000)[0]);
  assert.equal(out.result.candidates[0].memoryId, 'm1');
  assert.equal(out.result.candidates[0].eligible, true);
  assert.equal(out.result.existingObservations[0].state, 'pending_verification');
  assert.equal(out.result.viewId, 'cv1');
  assert.equal(out.result.scannedRows, undefined);
  assert.equal(out.result.candidates[0].candidateId, undefined);
  assert.equal(out.result.candidates[0].score, undefined);

  // detail stale
  const detail = {
    result: {
      identityId: 'id1', viewStatus: 'stale', viewId: 'dv2', state: 'pending_verification',
      eligible: false, dependencies: [], dependenciesTotal: 3, offset: 20,
      hasMore: false, nextOffset: null, text: null,
    },
  };
  out = parse(renderStructuredResult({}, { ok: true, status: 'ok', message: '', data: detail }, 4000)[0]);
  assert.equal(out.result.viewStatus, 'stale');
  assert.equal(out.result.viewId, 'dv2');
  assert.equal(out.result.offset, 20);
  assert.match(out.result.guidance, /从 offset=0/);

  // foreground
  const fg = {
    result: {
      available: true, mode: 'foreground', viewStatus: 'current', viewId: 'fg1.1.abcdef0123456789',
      items: [{
        queueId: 'q1', kind: 'reverify', state: 'awaiting_foreground', scope: 'global', scopeId: '*',
        identityId: 'id1', topicKey: 'routine', facetKey: 'morning',
        identityState: 'pending_verification', stateReason: 'source_changed',
        currentMemoryId: 'm9', currentRevision: 2, targetGeneration: 5, attempts: 1,
        updatedMs: 999, nextStep: 'reverify_with_current_sources',
      }],
      total: 1, offset: 0, returned: 1, hasMore: false, nextOffset: null, modelCalls: 0,
      guidance: '按 nextStep 处理，核对 targetGeneration。',
    },
  };
  out = parse(renderStructuredResult({}, { ok: true, status: 'ok', message: '', data: fg }, 4000)[0]);
  assert.equal(out.result.items[0].identityId, 'id1');
  assert.equal(out.result.items[0].targetGeneration, 5);
  assert.equal(out.result.items[0].currentRevision, 2);
  assert.equal(out.result.items[0].nextStep, 'reverify_with_current_sources');
  // HF7-02：queueId/kind 是队列事项身份与类型（run_maintenance≠reverify），
  // 原删字段断言改为值保真。
  assert.equal(out.result.items[0].queueId, 'q1');
  assert.equal(out.result.items[0].kind, 'reverify');
  assert.equal(out.result.modelCalls, undefined);
  assert.match(out.result.guidance, /targetGeneration/);

  // maintenance status 计数保留、runs 明细去除
  const maint = {
    result: {
      available: true, queue: { awaiting_foreground: 1, done: 3 },
      identities: { active: 2, pending_verification: 1 },
      runs: [{ id: 'r1', detail: 'x'.repeat(200) }], modelCalls: 0,
    },
  };
  out = parse(renderStructuredResult({}, { ok: true, status: 'ok', message: '', data: maint }, 4000)[0]);
  assert.equal(out.result.queue.awaiting_foreground, 1);
  assert.equal(out.result.runs, undefined);
  assert.equal(out.result.modelCalls, undefined);
});

test('HF6 P1 投影：status summary 去重复 hint，能力字段保留；未知形状透传', () => {
  const data = {
    view: 'summary',
    connection: { state: 'connected', configured: true, ready: true },
    health: { ready: true, apiVersion: 1 },
    capabilities: { collaborative: { effective: true }, extraction: { workerState: 'paused_no_model' } },
    collector: { registered: true, sessions: 2, detailHint: 'diagnostics 按需' },
    diagnosticsHint: '完整诊断用 diagnostics',
  };
  const out = parse(renderStructuredResult({}, { ok: true, status: 'ok', message: '', data }, 4000)[0]);
  assert.equal(out.capabilities.extraction.workerState, 'paused_no_model');
  assert.equal(out.diagnosticsHint, undefined);
  assert.equal(out.health, undefined);
  assert.equal(out.collector.sessions, 2);

  const unknown = { blob: 'x'.repeat(5000) };
  const [part] = renderResult({}, { ok: true, status: 'ok', message: '', data: unknown }, 400);
  assert.ok(part.text.includes('已截断'), '未知形状保持旧截断标注');
  assert.ok(part.text.length <= 400);
});
