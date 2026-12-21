/**
 * 模型工具面（冻结规格 §9.4）。
 *
 * 工具版由模型或用户主动查询，不保证每轮自动召回；本适配器不注册任何持久化
 * PromptContext / 系统提示词提供者，不做请求级自动注入。
 *
 * 每个工具：
 *   - 简短稳定的说明（引导按需查询记忆与续接任务）；
 *   - 有界超时（config.toolTimeoutMs）并转发宿主 exec.signal；
 *   - 失败时返回结构化的「不可用」结果，绝不伪装成「没有记忆」。
 */

import { createHash, randomUUID } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { decideHistoryOriginal, decideIdentityGate, decideWrite, parseHumanControlIntent, preliminaryIntent, proofKeyForGrant, resolveCallContext, scopedGovernanceReady, slotMatchesTarget } from './authz.js';
import {
  CALLER_GATE_MARKER, GOVERNANCE_WRITE_MARKER, GOVERNANCE_WRITE_PATH,
  LINKED_GATE_MARKER, SCOPED_GOVERNANCE_MARKER,
  operationGateOf, lifecycleRejection, isLifecycleError,
} from './core-client.js';
import { MEMORY_SKILL_SHORT_GUIDANCE } from './skill-guidance.js';
import {
  ERROR_NEXT_STEPS, OBSERVATION_ACTION_FIELDS, OBSERVATION_MAINTENANCE_MODES, buildStatusSummary, classifyCoreError,
  factClaimSchema, memoryManageParameters, memoryObservationParameters, manageResultGuidance,
  structuredError, validateFactClaim, validateManageOperations, validateObservationShape,
} from './tool-contract.js';

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'status', 'message', 'data'],
  properties: {
    ok: { type: 'boolean' },
    status: { type: 'string' },
    message: { type: 'string' },
    data: { type: 'object', additionalProperties: true },
  },
};

/**
 * 模型可见工具注册名：句点一律换成下划线（部分宿主只接受 ^[a-zA-Z0-9_-]+$）。
 * 内部逻辑标识（定义名、证据与日志中的 tool 字段、Core API 契约）保持点号不变；
 * 插件只注册下划线名，不再同时注册点号别名。
 */
const MODEL_NAME_RE = /^[a-zA-Z0-9_-]+$/;

/** 冻结规格 §9.4 的逻辑工具名（内部标识）。 */
export const LOGICAL_TOOL_NAMES = Object.freeze([
  'context.lookup', 'memory.search', 'history.search', 'history.read',
  'memory.update', 'task.list', 'task.get', 'task.update',
  'project.list', 'project.bind', 'umcm.status',
]);

/** M4.1 协作式工具（collaborativeEnabled=true 才注册，默认不暴露）。 */
export const COLLABORATIVE_TOOL_NAMES = Object.freeze(['memory.manage', 'memory.evidence', 'memory.detail']);
export const OBSERVATION_TOOL_NAMES = Object.freeze(['memory.observation']);

/**
 * M4.3 Rework1 F01：memorySkillEnabled=false（默认/旧 profile 省略）时
 * context_lookup / memory_search 的描述，与 M4.2 Rework7 逐字节一致。
 * 其余工具描述在两种模式下均保持原说明；开关只切换这两条文案，
 * 不增删工具、不改参数 schema、不提升权限。
 */
export const BASELINE_TOOL_DESCRIPTIONS = Object.freeze({
  contextLookup:
    '查询与当前请求相关的长期记忆、进行中的任务和近期证据。用户说「继续/接着做」、需要旧事实或跨会话续接时调用；不保证每轮自动注入。',
  memorySearch: '按关键词查询长期记忆（默认只返回 active 且参与自动召回的条目）。需要旧事实时调用。',
});

/** 指导模式：'skill_short_guidance'（memorySkillEnabled===true）| 'baseline'。字符串等非布尔真值不算开启。 */
export function memorySkillGuidanceMode(config) {
  return config?.memorySkillEnabled === true ? 'skill_short_guidance' : 'baseline';
}

/** 按配置选择两条可切换描述；增强文本来自构建期生成的 Skill 短指导常量。 */
export function selectableToolDescriptions(config) {
  return memorySkillGuidanceMode(config) === 'skill_short_guidance'
    ? MEMORY_SKILL_SHORT_GUIDANCE
    : BASELINE_TOOL_DESCRIPTIONS;
}

export function modelToolName(logicalName, prefix = '') {
  const name = `${prefix}${String(logicalName).replace(/\./g, '_')}`;
  if (!MODEL_NAME_RE.test(name)) {
    throw new Error(`工具注册名不合法（必须匹配 ${MODEL_NAME_RE.source}）：${name}`);
  }
  return name;
}

/** HF11-01 §4.4：Core 逻辑工具名（下划线形）→ 实际模型名（prefix 一次映射）。
 * 仅转换已知逻辑名集合；未知/已带 prefix 的值原样返回，防双前缀，
 * 不触碰用户文本/quote/ID（调用方只对结构化 tool 字段使用）。 */
const KNOWN_TOOL_MODEL_NAMES = new Set([
  'context_lookup', 'memory_search', 'memory_detail', 'memory_manage',
  'memory_update', 'memory_evidence', 'memory_observation',
  'history_search', 'history_read', 'task_list', 'task_get', 'task_update',
  'project_list', 'project_bind', 'umcm_status', 'umcm_tools',
]);
export function prefixToolField(tool, prefix = '') {
  if (typeof tool !== 'string' || !prefix) return tool;
  return KNOWN_TOOL_MODEL_NAMES.has(tool) ? `${prefix}${tool}` : tool;
}
function mapPathTool(obj, prefix) {
  if (obj && typeof obj.tool === 'string') obj.tool = prefixToolField(obj.tool, prefix);
  return obj;
}

/** 工具说明里出现的逻辑工具名同步改成模型可见的下划线名。 */
function sanitizeDescriptions(value, depth = 0) {
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => sanitizeDescriptions(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'description' && typeof v === 'string') {
      let text = v;
      for (const logical of [...LOGICAL_TOOL_NAMES, ...COLLABORATIVE_TOOL_NAMES, ...OBSERVATION_TOOL_NAMES]) {
        text = text.split(logical).join(logical.replace(/\./g, '_'));
      }
      out[k] = text;
      continue;
    }
    out[k] = sanitizeDescriptions(v, depth + 1);
  }
  return out;
}

/** 汇总工具实际返回的标识（记忆/任务/项目/事件 ID）与条目数，供实机验收判定。 */
function summarizeResult(data) {
  const ids = new Set();
  let items = 0;
  const ID_KEYS = new Set(['id', 'memoryId', 'taskId', 'projectId', 'eventId']);
  const walk = (v, depth) => {
    if (depth > 8 || v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) {
      items += v.length;
      for (const x of v) walk(x, depth + 1);
      return;
    }
    for (const [k, val] of Object.entries(v)) {
      if (ID_KEYS.has(k) && typeof val === 'string' && val.length > 0 && val.length <= 200) {
        ids.add(val);
        continue;
      }
      walk(val, depth + 1);
    }
  };
  walk(data, 0);
  return { ids: [...ids].slice(0, 50), idCount: ids.size, items };
}

/** 安全序列化：循环引用或不可序列化时返回 null。 */
function safeJson(value) {
  try {
    return JSON.stringify(value);
  } catch {
    return null;
  }
}


/**
 * HF6 P1 Agent 可见回执语义投影（薄层，单一入口）：
 * 先按动作/outcome 保留下一步实际需要的字段，再走原预算/续页机制。
 * 只改变 Adapter 给模型的 render 投影；execute 返回、Core HTTP 完整合同、
 * 持久回执/ledger 不变。未知形状原样透传，不猜测、不硬截断合法 JSON。
 * 矩阵：成功保留 outcome/status/committed/replayed/身份/版本/有效状态；
 * 拒绝/review/pending/deferred/冲突保留原因码/相关目标版本/operation
 * identity/权限控制/nextStep/未提交标记；检索保留正文/来源/身份版本/
 * 当前-历史-待核验状态/coverage/hasMore/游标（partial 不渲染成 complete）；
 * evidence/detail 保留 eventId/原文/角色/来源/版本/权限，quote 逐字可取；
 * Observation 保留 identity/state/generation/targetGeneration/revision/
 * source/eligibility/支持与未决/nextStep，detail/foreground 保留
 * viewId/offset/stale；批量保留每 op 结果/身份/页游标。
 * HF7-02 保真修正：eligible/historicalState/support 完整透传（含 false/0/
 * null/空数组），同层分支按字段矩阵补齐类1/2 字段，仅类3 诊断/重复可省。
 */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
function pick(obj, keys) {
  const out = {};
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}
/**
 * HF7-02 字段保真矩阵（见证据 hf7-02-field-matrix.md）：类1 下游身份/控制/
 * 资格/证据范围与类2 用户可感知结果默认保留，含 false/0/null/空数组/空对象
 * （已核对为空 ≠ 未知）；仅类3 纯诊断/重复可省；未知形状原样透传，
 * 原结果没提供的字段不编造（如 applied 无 eligible 不补 true）。
 */
function projectSupport(support) {
  // support 整体透传：declarationState/humanDirectSupport/historicalEvidence/
  // aspectCoverage/requiredMissing/missingAspects/unresolvedRelations/
  // conflictingRelations 等均有资格/行动含义，空数组表示已核对无冲突/无缺失，
  // 白名单试探删除已证实误导（FA-W13-8 replay eligible=false 被省）。
  if (!isObj(support)) return support;
  return { ...support };
}

function projectManageResult(result) {
  const out = pick(result, ['batchId', 'committed', 'replayed', 'totalResults', 'returnedResults', 'offset', 'hasMore', 'nextOffset']);
  out.results = result.results.map((r) => (isObj(r) ? pick(r, [
    'opId', 'action', 'outcome', 'memoryId', 'revision', 'state', 'reason', 'code',
    'nextStep', 'retryable', 'relatedMemoryId', 'relatedRevision', 'relation', 'independentEvidence',
  ]) : r));
  return out;
}

function projectEvidenceItem(item) {
  if (!isObj(item)) return item;
  // HF9-01 linked 标注保真（含 linkedToTarget=false）；sourceRole 是
  // memory_sources.role，与 observation sources[].role 两套枚举不混用。
  return pick(item, [
    'eventId', 'sourceId', 'conversationId', 'eventKey', 'actor', 'occurredMs',
    'text', 'truncated', 'independent', 'current',
    'linkedToTarget', 'targetRevision', 'sourceRole',
  ]);
}

/** HF9-01 目标覆盖回执投影：保留 false/0/null，linkedTotal=null 表示未计数。 */
function projectEvidenceTarget(target) {
  if (!isObj(target)) return target;
  return pick(target, [
    'memoryId', 'revision', 'requestedRevision', 'status',
    'linkedTotal', 'linkedReturned', 'nextStep',
  ]);
}

function projectDetailResult(result) {
  const out = pick(result, [
    'memoryId', 'scope', 'scopeId', 'kind', 'subjectKey', 'text', 'keywords', 'status',
    'evidence', 'pinned', 'autoRecall', 'sourceRequired', 'evidenceOccurredMaxMs',
    'revision', 'authority', 'validFromMs', 'validToMs', 'factClaim', 'independentEvidence',
    'viewId', 'viewStatus', 'staleViewId', 'restart', 'message', 'state', 'consistency',
    'sourcesTotal', 'sourcesReturned', 'sourceOffset', 'sourcesHasMore', 'nextSourceOffset',
    'observationState', 'governanceOnly', 'eligible', 'governanceStatus',
    'truncated', 'textTotalChars', 'textOffset', 'textHasMore', 'nextTextOffset',
    'versionStatesTotal', 'versionStatesReturned', 'versionOffset', 'versionHasMore', 'nextVersionOffset',
  ]);
  if (Array.isArray(result.sources)) {
    out.sources = result.sources.map((x) => (isObj(x) ? pick(x, ['eventId', 'revision', 'role']) : x));
  }
  if (Array.isArray(result.versionStates)) {
    out.versionStates = result.versionStates.map((x) => (isObj(x)
      ? pick(x, ['revision', 'factStatus', 'factFromMs', 'factToMs', 'changeKind', 'factClaim']) : x));
  }
  if (result.viewStatus === 'stale' && out.guidance === undefined) {
    out.guidance = '视图已失效：丢弃旧 viewId 与各偏移，从头重读，不要拼接旧页。';
  }
  return out;
}

function projectObservationResult(result) {
  // candidates
  if (Array.isArray(result.candidates) || Array.isArray(result.existingObservations)) {
    const out = pick(result, [
      'viewStatus', 'viewId', 'totalCandidates', 'totalPotentialCandidates',
      'offset', 'returned', 'hasMore', 'nextOffset',
    ]);
    if (isObj(result.embedding)) {
      // status/degradation（含 null）决定候选发现范围是否完整，不可省成未知。
      out.embedding = pick(result.embedding, ['status', 'degradation']);
    }
    if (Array.isArray(result.candidates)) {
      out.candidates = result.candidates.map((c) => (isObj(c) ? pick(c, [
        'association', 'memoryId', 'revision', 'subjectKey', 'kind', 'relation', 'blockers',
        'independentEvidence', 'hasHumanDirect', 'isObservation', 'observationState',
        'eligible', 'governanceOnly', 'textPreview',
      ]) : c));
    }
    if (Array.isArray(result.potentialCandidates)) {
      out.potentialCandidates = result.potentialCandidates.map((c) => (isObj(c)
        ? pick(c, ['memoryId', 'revision', 'subjectKey', 'association', 'governanceOnly', 'note']) : c));
    }
    if (Array.isArray(result.existingObservations)) {
      out.existingObservations = result.existingObservations.map((x) => (isObj(x) ? pick(x, [
        'identityId', 'topicKey', 'facetKey', 'granularity', 'state',
        'currentMemoryId', 'verifiedRevision', 'changeGeneration',
      ]) : x));
    }
    if (result.viewStatus === 'stale') {
      out.guidance = '视图已失效：丢弃旧 viewId/offset，从 offset=0 重新读取 candidates。';
    }
    return out;
  }
  // detail
  if (Array.isArray(result.dependencies) && result.identityId !== undefined) {
    const out = pick(result, [
      'viewStatus', 'viewId', 'identityId', 'topicKey', 'facetKey', 'granularity', 'entityId',
      'scope', 'scopeId', 'state', 'stateReason', 'currentMemoryId', 'verifiedRevision',
      'currentRevision', 'eligible', 'eligibilityReason', 'changeGeneration',
      'processedGeneration', 'independentEvidence', 'identityContract',
      'text', 'dependenciesTotal', 'offset', 'hasMore', 'nextOffset',
    ]);
    if (result.support !== undefined) out.support = projectSupport(result.support);
    out.dependencies = result.dependencies.map((d) => (isObj(d) ? pick(d, [
      'memoryId', 'revision', 'role', 'required', 'state', 'historical', 'aspects', 'claim',
      // HF14-04 当前投影与旧 binding 并存透传（新归纳绑定 currentRevision）。
      'currentRevision', 'currentStatus', 'eligibility', 'eligibilityReason',
    ]) : d));
    if (result.viewStatus === 'stale') {
      out.guidance = '视图已失效：丢弃旧 viewId/offset，从 offset=0 重新读取 detail，不要拼接旧页。';
    }
    return out;
  }
  // maintenance foreground
  if (result.mode === 'foreground' && Array.isArray(result.items)) {
    const out = pick(result, [
      'available', 'mode', 'viewStatus', 'viewId', 'staleViewId', 'restart', 'total', 'offset',
      'returned', 'hasMore', 'nextOffset', 'guidance', 'consistency',
    ]);
    out.items = result.items.map((i) => (isObj(i) ? pick(i, [
      'queueId', 'kind', 'state', 'scope', 'scopeId', 'identityId', 'topicKey', 'facetKey',
      'identityState', 'stateReason', 'currentMemoryId', 'currentRevision',
      'targetGeneration', 'attempts', 'nextStep',
    ]) : i));
    return out;
  }
  // submit outcome（含 deferred 无 identityId、review 未提交、noop、重放）：
  // historicalState 与 eligible 是「历史提交成功 ≠ 当前可用」的资格事实，
  // false/null 必须保留；原结果未提供 eligible 时不编造。
  if (typeof result.outcome === 'string' && result.committed !== undefined
    && (result.identityId !== undefined
      || ['applied', 'replayed', 'noop', 'review', 'deferred'].includes(result.outcome))) {
    const out = pick(result, [
      'outcome', 'reason', 'committed', 'replayed', 'identityId', 'memoryId', 'revision',
      'state', 'historicalState', 'eligible', 'eligibilityReason', 'nextStep',
      'existingFacetKey', 'changeGeneration', 'independentEvidence',
    ]);
    if (result.support !== undefined) out.support = projectSupport(result.support);
    return out;
  }
  // maintenance status / diagnostics 计数；runs 明细省略须明示条数，
  // 不静默只剩计数冒充无明细。
  if (result.available !== undefined && (isObj(result.queue) || isObj(result.identities))) {
    const out = pick(result, ['available', 'queue', 'identities', 'legacyDependencyRows', 'staleActive']);
    if (Array.isArray(result.runs) && result.runs.length > 0) out.runsOmitted = result.runs.length;
    return out;
  }
  return null;
}

function projectSearchItem(item) {
  if (!isObj(item)) return item;
  if (item.eventRef !== undefined || item.excerpt !== undefined) {
    // history_search：eventRef 四字段是 history_read 的操作身份，必须完整保留。
    const out = pick(item, [
      'eventRef', 'occurredAtMs', 'receivedAtMs', 'actor', 'kind', 'phase', 'excerpt',
      'coverage', 'partialIndex', 'isCurrent', 'matchedVia',
    ]);
    if (Array.isArray(item.attachments)) {
      out.attachments = item.attachments.map((a) => (isObj(a)
        ? pick(a, ['nativeId', 'status', 'declaredSha256']) : a));
    }
    return out;
  }
  const out = pick(item, [
    'memoryId', 'scope', 'scopeId', 'kind', 'subjectKey', 'text', 'keywords', 'status',
    'evidence', 'pinned', 'autoRecall', 'sourceRequired', 'evidenceOccurredMaxMs',
    'revision', 'authority', 'validFromMs', 'validToMs', 'factClaim', 'independentEvidence',
    'observationState', 'governanceOnly', 'eligible',
  ]);
  if (Array.isArray(item.sources)) {
    out.sources = item.sources.map((x) => (isObj(x) ? pick(x, ['eventId', 'revision', 'role']) : x));
  }
  return out;
}


/**
 * HF10-02/HF11-04 无当前响应 proof/不可信上下文的治理 meta 安全抑制：
 * HF11 Adapter 配 HF8/9/10 Core（无同响应 caller-gate proof）时
 * non-global 隐式治理提示安全降级——明确的保守兼容决策，不宣称与
 * HF11 Core 功能完全等价；普通合法检索、可证明纯 global 提示与明确
 * 直接治理/详情保留。缓存正值/TTL 不是权限凭据。新 Adapter 配旧
 * HF9 Core（未经 caller 授权）或宿主会话 degraded 时，非 global 治理
 * 信息不得当作已获准信息透传（含计数/截断/hint）。仅当回执可明确
 * 判定为纯 global 且计数自洽（total=items 数、hasMore=false、无补充
 * 截断、hint 缺失或纯 global）时原样保留；混合/无法判定整体省略
 * 该 meta，普通结果不受影响。只更新 Adapter 不能修复旧 Core 服务端
 * 本身（直连旧 Core 仍无 HF10 权限修复），此处仅防模型侧泄露。
 */
function suppressUnverifiedRelatedMaintenance(rm) {
  if (!isObj(rm) || !Array.isArray(rm.items)) return undefined;
  const isGlobalScope = (scope, scopeId) => scope === 'global' && scopeId === '*';
  // HF11-04：深扫全部嵌套 path/hint/scope——任一节点携带非 global
  // scope/scopeId（含 detail/evidence/submit/candidates 子路径与
  // consolidationHint.path）即整段去除，不只看顶层与 submit。
  const stack = [rm];
  const seen = new Set();
  while (stack.length > 0) {
    const node = stack.pop();
    if (Array.isArray(node)) {
      for (const x of node) stack.push(x);
      continue;
    }
    if (!isObj(node) || seen.has(node)) continue;
    seen.add(node);
    if (node.scope !== undefined || node.scopeId !== undefined) {
      if (!isGlobalScope(node.scope, node.scopeId)) return undefined;
    }
    for (const v of Object.values(node)) {
      if (v !== null && typeof v === 'object') stack.push(v);
    }
  }
  for (const item of rm.items) {
    if (!isObj(item) || !isGlobalScope(item.scope, item.scopeId)) return undefined;
    // 计数自洽：relatedCount 与 relatedMemoryIds 不一致视为不可信。
    if (item.relatedCount !== undefined
      && (!Number.isInteger(item.relatedCount) || item.relatedCount < 0
        || (Array.isArray(item.relatedMemoryIds)
          && item.relatedCount !== item.relatedMemoryIds.length))) return undefined;
  }
  if (!Number.isInteger(rm.total) || rm.total !== rm.items.length) return undefined;
  if (rm.returned !== undefined && rm.returned !== rm.items.length) return undefined;
  if (rm.hasMore !== false || rm.supplementaryTruncated === true) return undefined;
  if (rm.consolidationHint !== undefined) {
    const hint = rm.consolidationHint;
    if (!isObj(hint) || !isGlobalScope(hint.scope, hint.scopeId)) return undefined;
    if (hint.independentSources !== undefined
      && (!Number.isInteger(hint.independentSources) || hint.independentSources < 0)) return undefined;
    if (Array.isArray(hint.sourceMemoryIds) && hint.independentSources !== undefined
      && hint.sourceMemoryIds.length < hint.independentSources) return undefined;
  }
  if (rm.items.length === 0 && rm.consolidationHint === undefined) return undefined;
  return rm;
}

/**
 * HF26 S3 执行路径投影：从已通过 caller/proof 过滤的 relatedMaintenance
 * path 推导依赖工具，按当前真实 Agent 可见集（exposure 实查，见
 * lib/exposure.js agentToolCapability）生成一次 load 缺项建议。
 * - full / 已全部加载 / 无 path 依赖：无建议（null）；
 * - lazy 缺项：prepare={tool:实际 loader 名, args:{load:[仅缺项]},
 *   when:条件句}，load 为 plan.hiddenNames 合法子集、实际名（含 prefix）；
 * - capability 未知（pending/error/无真实 Agent/getAll 失败）：保守
 *   null，不宣称已载、也不猜 loader；
 * - 只依据已投影给本 Agent 的 path，不泄露异项目数据、不授予权限、
 *   不自动归纳：when 明示满足条件才执行、不满足正常结束。
 */
function collectPathTools(rm, prefix = '') {
  const out = [];
  const seen = new Set();
  const visitPath = (path) => {
    if (!isObj(path)) return;
    for (const step of Object.values(path)) {
      if (!isObj(step) || typeof step.tool !== 'string') continue;
      const actual = prefixToolField(step.tool, prefix);
      if (!KNOWN_TOOL_MODEL_NAMES.has(step.tool) && !actual.startsWith(prefix)) continue;
      if (!seen.has(actual)) { seen.add(actual); out.push(actual); }
    }
  };
  if (Array.isArray(rm?.items)) for (const i of rm.items) visitPath(i?.path);
  visitPath(rm?.consolidationHint?.path);
  return out;
}

export function prepareForRelatedMaintenance(rm, capability, prefix = '') {
  if (!isObj(rm)) return null;
  const hasHint = isObj(rm.consolidationHint);
  const hasItems = Array.isArray(rm.items) && rm.items.length > 0;
  if (!hasHint && !hasItems) return null;
  if (!isObj(capability) || capability.available !== true
    || capability.effective !== 'lazy'
    || typeof capability.loaderName !== 'string' || capability.loaderName.length === 0
    || !Array.isArray(capability.visibleNames)
    || !Array.isArray(capability.hiddenNames)) return null;
  const visible = new Set(capability.visibleNames);
  const hidden = new Set(capability.hiddenNames);
  const missing = collectPathTools(rm, prefix)
    .filter((n) => hidden.has(n) && !visible.has(n));
  if (missing.length === 0) return null;
  const when = hasHint && !hasItems
    ? '满足归纳条件（同方面、多独立证据、稳定复用价值）时先一次加载缺项，下一步按 path 执行；不满足则正常结束，不自动归纳。'
    : '执行 path 前先一次加载缺项，下一步按 path 核验；加载不等于授权，未提交不声称已更新。';
  return { tool: capability.loaderName, args: { load: missing }, when };
}

/**
 * HF26 S3：execute 层注入 prepare（render 无 Agent 上下文，只投影）。
 * 定位 result/plan 两种既有形状；无 relatedMaintenance 时原样返回
 * 且不触发可见集查询（capability 由调用方按需传入）。Core 若自带
 * prepare 一律覆盖/删除，以 Adapter 按真实可见集生成为准。
 */
export function attachRelatedMaintenancePrepare(data, capability, prefix = '') {
  if (!isObj(data)) return data;
  for (const key of ['result', 'plan']) {
    const inner = data[key];
    if (!isObj(inner) || !isObj(inner.relatedMaintenance)) continue;
    const prepare = prepareForRelatedMaintenance(inner.relatedMaintenance, capability, prefix);
    const rm = { ...inner.relatedMaintenance };
    if (prepare !== null) rm.prepare = prepare;
    else delete rm.prepare;
    return { ...data, [key]: { ...inner, relatedMaintenance: rm } };
  }
  return data;
}

function hasRelatedMaintenance(data) {
  return isObj(data) && (isObj(data.result?.relatedMaintenance)
    || isObj(data.plan?.relatedMaintenance));
}

/**
 * HF29 S2：model-facing 治理 path 按公开 action 合同投影。字段集合由
 * OBSERVATION_ACTION_FIELDS[action] 的 required+optional 派生（不另维护
 * 手写白名单）：Core 内部字段（如 restoreEpoch，由 Adapter 从可信身份
 * 注入 HTTP body）与任何 action 不接受字段一律不进模型模板；模型注入
 * 仍由 validateObservationShape 拒绝，不静默吞。identityId/entityId
 * 为 null 时省略（无实体/无只读核对的合法表达；非空原样保留，identityId
 * 不替代 entityId）。evidence 步不是 observation action：只保留取证
 * 模式字段，targets 为逐目标请求清单（见 path.note）。
 */
const PATH_NOTE = 'path 各步只含可实际提交字段，submit 须补合法 text/sources/evidenceRefs 后才可调用；'
  + 'evidence.targets 为逐目标清单，逐个以 targetMemoryId/targetRevision/evidenceScope 请求，不是单个调用参数；'
  + 'identityId 仅只读核对、不替代 entityId，entityId 无实体(null)时省略。';
function projectObservationPathStep(step, prefix) {
  if (!isObj(step)) return step;
  const contract = typeof step.action === 'string'
    ? OBSERVATION_ACTION_FIELDS[step.action] : undefined;
  if (!contract) return mapPathTool(pick(step, ['tool', 'action']), prefix);
  const out = { tool: step.tool, action: step.action };
  for (const k of [...contract.required, ...contract.optional]) {
    if (step[k] === undefined) continue;
    if ((k === 'identityId' || k === 'entityId') && step[k] === null) continue;
    out[k] = step[k];
  }
  return mapPathTool(out, prefix);
}
function projectEvidencePathStep(step, prefix) {
  const out = mapPathTool(pick(step, ['tool', 'targetEvidenceMode', 'evidenceScope', 'note']), prefix);
  if (Array.isArray(step.targets)) {
    out.targets = step.targets.map((t) => (isObj(t) ? pick(t, ['memoryId', 'revision']) : t));
  }
  return out;
}
function projectGovernancePath(path, prefix, seenNote) {
  if (!isObj(path)) return undefined;
  const out = {};
  for (const [name, step] of Object.entries(path)) {
    if (!isObj(step)) continue;
    out[name] = name === 'evidence'
      ? projectEvidencePathStep(step, prefix)
      : projectObservationPathStep(step, prefix);
  }
  void seenNote; out.note = PATH_NOTE;
  return out;
}

/** HF9-03 相关治理元数据投影：保留可行动身份/generation/nextStep/path，
 * 不含 stale 正文；旧 Core 无此字段时不编造，新字段缺失子项原样省略。 */
function projectRelatedMaintenance(rm, prefix = '') {
  if (!isObj(rm)) return rm;
  const out = pick(rm, ['total', 'returned', 'hasMore', 'coverage', 'supplementaryTruncated']);
  // HF26 S4 同源去重：多 item 完全相同的 guidance / evidence.note
  // 只保留首项一份（语义仍在回执内，不删证据/identity/分页）；
  // relatedCount 与 relatedMemoryIds 长度精确一致时为纯重复，省略。
  const seenGuidance = new Set();
  const seenNote = new Set();
  if (Array.isArray(rm.items)) {
    out.items = rm.items.map((i) => {
      if (!isObj(i)) return i;
      const item = pick(i, [
        'identityId', 'scope', 'scopeId', 'topicKey', 'facetKey', 'granularity',
        'state', 'identityState', 'stateReason', 'queueId', 'kind', 'queueState',
        'currentMemoryId', 'currentRevision', 'verifiedRevision',
        'targetGeneration', 'changeGeneration', 'expectedGeneration',
        'nextStep', 'relation', 'relatedMemoryIds', 'relatedCount',
        'guidance',
      ]);
      if (Array.isArray(item.relatedMemoryIds)
        && item.relatedCount === item.relatedMemoryIds.length) delete item.relatedCount;
      if (typeof item.guidance === 'string') {
        if (seenGuidance.has(item.guidance)) delete item.guidance;
        else seenGuidance.add(item.guidance);
      }
      if (isObj(i.path)) {
        item.path = projectGovernancePath(i.path, prefix, seenNote);
        // evidence.note 同文去重（语义仍在首项回执内）。
        const evNote = item.path?.evidence?.note;
        if (typeof evNote === 'string') {
          if (seenNote.has(`ev:${evNote}`)) delete item.path.evidence.note;
          else seenNote.add(`ev:${evNote}`);
        }
      }
      return item;
    });
  }
  if (isObj(rm.consolidationHint)) {
    const hint = pick(rm.consolidationHint, [
      'kind', 'scope', 'scopeId', 'sourceMemoryIds', 'independentSources', 'nextStep', 'guidance',
    ]);
    if (isObj(rm.consolidationHint.signal)) {
      hint.signal = pick(rm.consolidationHint.signal, ['type', 'value']);
    }
    if (Array.isArray(rm.consolidationHint.sources)) {
      hint.sources = rm.consolidationHint.sources.map((t) => (isObj(t)
        ? pick(t, ['memoryId', 'revision']) : t));
      // HF26 S4：sources[].memoryId 已完整承载 sourceMemoryIds
      // （同序精确一致时纯重复）；不一致时保留两者不猜测。
      if (Array.isArray(hint.sourceMemoryIds)
        && hint.sourceMemoryIds.length === hint.sources.length
        && hint.sources.every((t, idx) => isObj(t) && t.memoryId === hint.sourceMemoryIds[idx])) {
        delete hint.sourceMemoryIds;
      }
    }
    if (isObj(rm.consolidationHint.path)) {
      hint.path = projectGovernancePath(rm.consolidationHint.path, prefix, seenNote);
    }
    out.consolidationHint = hint;
  }
  // HF26 S3：prepare 由 execute 按真实可见集生成，render 只做形状
  // 校验投影（实际名不二次加 prefix）；非法形状不透传。
  if (isObj(rm.prepare) && typeof rm.prepare.tool === 'string'
    && isObj(rm.prepare.args) && Array.isArray(rm.prepare.args.load)
    && rm.prepare.args.load.length > 0
    && rm.prepare.args.load.every((n) => typeof n === 'string' && n.length > 0)) {
    out.prepare = {
      tool: rm.prepare.tool,
      args: { load: [...new Set(rm.prepare.args.load)] },
      ...(typeof rm.prepare.when === 'string' && rm.prepare.when.length > 0
        ? { when: rm.prepare.when } : {}),
    };
  }
  return out;
}

function projectRetrievalResult(result, prefix = '') {
  const out = pick(result, [
    'coverage', 'partialIndex', 'indexCoverage', 'scanTruncated', 'orderKnown',
  ]);
  out.items = result.items.map(projectSearchItem);
  // 侧分支扫描只要生产端给出即保留（含已扫为空/未截断），省略会与「未扫」混淆；
  // trigger 区分自动兜底与显式子串扫描。
  let sideHasMore = false;
  for (const k of ['unindexedTail', 'auditScan', 'substringScan']) {
    const scan = result[k];
    if (!isObj(scan)) continue;
    const projected = pick(scan, [
      'events', 'matches', 'scanned', 'truncated', 'itemsIncluded', 'trigger', 'nextCursor',
    ]);
    if (Array.isArray(scan.items)) projected.items = scan.items.map(projectSearchItem);
    if (scan.nextCursor !== undefined && scan.nextCursor !== null) sideHasMore = true;
    out[k] = projected;
  }
  if (result.relatedMaintenance !== undefined) {
    out.relatedMaintenance = projectRelatedMaintenance(result.relatedMaintenance, prefix);
  }
  if (result.nextCursor !== undefined) out.nextCursor = result.nextCursor;
  out.hasMore = (result.nextCursor !== undefined && result.nextCursor !== null) || sideHasMore;
  return out;
}

function projectResultObject(result, prefix = '') {
  if (!isObj(result)) return null;
  if (Array.isArray(result.results) && (result.batchId !== undefined || result.committed !== undefined)) {
    return projectManageResult(result);
  }
  const obs = projectObservationResult(result);
  if (obs !== null) return obs;
  if (Array.isArray(result.items)
    && (result.currentEvidence !== undefined || result.currentStatus !== undefined)) {
    const out = pick(result, [
      'total', 'offset', 'returned', 'hasMore', 'nextOffset', 'currentStatus',
      // HF9-01 新模式字段（旧回执无此字段时不编造）。
      'resolvedRevision', 'viewId', 'viewStatus', 'staleViewId', 'restart', 'consistency',
      'evidenceScope', 'truncated', 'coverage',
    ]);
    if (result.target !== undefined) out.target = projectEvidenceTarget(result.target);
    out.items = result.items.map(projectEvidenceItem);
    if (isObj(result.currentEvidence)) {
      out.currentEvidence = out.items.some((i) => i.eventId === result.currentEvidence.eventId)
        ? { eventId: result.currentEvidence.eventId, current: true, sameAsItems: true }
        : projectEvidenceItem(result.currentEvidence);
    } else if (result.currentEvidence === null) {
      out.currentEvidence = null;
    }
    return out;
  }
  if (Array.isArray(result.versionStates)
    || (result.memoryId !== undefined && result.viewStatus !== undefined)) {
    return projectDetailResult(result);
  }
  if (Array.isArray(result.items) && result.items.length > 0
    && isObj(result.items[0])
    && (result.items[0].memoryId !== undefined || result.items[0].eventRef !== undefined
      || result.items[0].excerpt !== undefined)) {
    return projectRetrievalResult(result, prefix);
  }
  if (Array.isArray(result.items) && result.items.length === 0
    && (result.coverage !== undefined || result.nextCursor !== undefined
      || result.relatedMaintenance !== undefined)) {
    return projectRetrievalResult(result, prefix);
  }
  return null;
}

function projectPlan(plan, prefix = '') {
  const out = pick(plan, [
    'coverage', 'mode', 'projectId', 'taskId', 'taskRef', 'taskDetailHint', 'continuation',
  ]);
  if (Array.isArray(plan.projectCandidates)) {
    out.projectCandidates = plan.projectCandidates.map((c) => (isObj(c)
      ? pick(c, ['projectId', 'name', 'reason']) : c));
  }
  out.blocks = (Array.isArray(plan.blocks) ? plan.blocks : []).map((b) => (isObj(b)
    ? pick(b, ['kind', 'text', 'refs']) : b));
  if (plan.relatedMaintenance !== undefined) {
    out.relatedMaintenance = projectRelatedMaintenance(plan.relatedMaintenance, prefix);
  }
  return out;
}

function projectErrorData(data, message) {
  const err = data.error;
  const out = {};
  // 顶层 code 与 error.code 双保留（HF7 保真合同：旧调用者读顶层）。
  if (data.code !== undefined) out.code = data.code;
  const projectedErr = pick(err, ['type', 'code', 'nextStep', 'retryable', 'terminal']);
  // reason 与 head/message 完全重复时可省；不同则保留（位置/原因不得丢）。
  if (err.reason !== undefined
    && !(typeof err.reason === 'string' && typeof message === 'string' && message.includes(err.reason))) {
    projectedErr.reason = err.reason;
  }
  if (isObj(err.context)) projectedErr.context = err.context;
  out.error = projectedErr;
  // 旧兼容字段只保留 error/head 未承载的信息（field/reason/degraded 等），
  // 不重复 code/detail(已含于 message)；顶层 retryable 仅在 error 内已承载时去重。
  for (const [k, v] of Object.entries(data)) {
    if (k === 'code' || k === 'error') continue;
    if (k === 'retryable' && err.retryable !== undefined) continue;
    if (k === 'detail' && typeof v === 'string' && typeof message === 'string' && message.includes(v)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * 投影入口：返回 { data, recognized }。recognized=true 表示形状已被矩阵覆盖，
 * 超预算时应走结构化预算/续页而非硬截断；未知形状原样透传。
 */
function projectAgentVisibleData(data, message, prefix = '') {
  if (!isObj(data)) return { data, recognized: false };
  if (isObj(data.error) && typeof data.error.type === 'string') {
    return { data: projectErrorData(data, message), recognized: true };
  }
  if (isObj(data.plan) && Array.isArray(data.plan.blocks)) {
    const { plan, ...siblings } = data;
    return { data: { ...siblings, plan: projectPlan(plan, prefix) }, recognized: true };
  }
  if (isObj(data.result)) {
    const projected = projectResultObject(data.result, prefix);
    if (projected !== null) {
      const { result, ...siblings } = data;
      return { data: { ...siblings, result: projected }, recognized: true };
    }
    return { data, recognized: false };
  }
  if (data.view === 'summary' && isObj(data.capabilities)) {
    const { diagnosticsHint, health, ...rest } = data;
    const out = { ...rest };
    if (isObj(out.collector)) {
      const { detailHint, ...collector } = out.collector;
      out.collector = collector;
    }
    return { data: out, recognized: true };
  }
  return { data, recognized: false };
}

export function projectStructuredData(data, message = '', prefix = '') {
  return projectAgentVisibleData(data, message, prefix).data;
}

/**
 * 工具回执渲染：必须包含实际查询结果（否则模型只能看到 ok/失败，无法使用数据），
 * 同时遵守上下文预算——超出 budget 的部分截断并明确标注截断与原始长度。
 *
 * @param {unknown} _args
 * @param {unknown} value 工具返回的信封 { ok, status, message, data }
 * @param {number} [maxChars]
 */
export function renderResult(args, value, maxChars = 4000, prefix = '') {
  const v = value ?? {};
  const head = typeof v.message === 'string' && v.message.length > 0
    ? `${v.status}: ${v.message}`
    : `${v.status}`;
  const projected = (v.data === undefined || v.data === null)
    ? { data: v.data, recognized: false }
    : projectAgentVisibleData(v.data, v.message, prefix);
  const dataJson = projected.data === undefined || projected.data === null ? null : safeJson(projected.data);
  if (dataJson === null || dataJson === '{}' || dataJson === 'null') {
    return [{ type: 'text', text: head }];
  }
  const budget = Math.max(0, maxChars - head.length - 1);
  if (dataJson.length <= budget) {
    return [{ type: 'text', text: `${head}\n${dataJson}` }];
  }
  // 已识别形状（检索/上下文/错误等）超预算走结构化预算/续页，保持合法 JSON
  // 与游标/coverage 语义；未知形状保持旧截断标注行为。
  if (projected.recognized) return renderStructuredResult(args, value, maxChars, prefix);
  const marker = `\n…（结果已截断，完整数据 ${dataJson.length} 字符）`;
  const body = dataJson.slice(0, Math.max(0, budget - marker.length));
  return [{ type: 'text', text: `${head}\n${body}${marker}` }];
}

/**
 * M4.1 新工具结构化渲染（Hotfix1 R02 按业务结构渲染，Hotfix3 R09 最终预算统一检查）：
 * 管理回执逐项身份/状态不摘要，超预算按项分页并给续页位置；
 * 证据身份不摘要、正文可摘要标记，超预算按项分页与 Core offset 衔接；
 * 详情正文摘要标记、版本历史按项分页。hasMore=true 必有可用 nextOffset。
 * 输出始终完整可解析 JSON，且含 head 与换行的最终模型可见长度 ≤ maxChars；
 * 所有结构化分支统一经 finish() 做最终检查（描述字段摘要 → 非分页数组收缩 →
 * 极端转义身份 deflate+base64url 可逆编码 → 最小信封）。旧工具 renderResult 不变。
 *
 * R09 未提交 deferred：正常优先全量 opId 分组；极端合法转义（opId≤128 全引号/
 * 反斜杠、batchId≤256）全量分组超预算时改用请求顺序序号映射
 * （opIdEncoding='request_order_index' + opIndexes，序号为本次请求 operations
 * 的 0 起下标）；args 不可用时先尝试 deflate+base64url 编码 opId 数组
 * （opIdEncoding='deflate_base64url_json_array'，opIndexes 为解码数组下标），
 * 编码仍超预算则退回序号形式并注明映射依赖已提交请求的 operations 顺序
 * （results 与请求同序）。待摄入项以 reason='evidence_not_ingested' 分组保留，
 * 未提交绝不生成 receiptContinuation。
 */
const STRUCTURED_PROTECTED_KEYS = new Set([
  'opId', 'opIds', 'opIndexes', 'opIdsEncoded', 'opIdEncoding', 'opIdMapping',
  'batchId', 'memoryId', 'viewId', 'viewStatus', 'restart',
  'eventId', 'eventKey', 'sourceId', 'conversationId', 'restoreEpoch',
  'scope', 'scopeId', 'subjectKey', 'kind', 'status', 'state', 'outcome',
  'action', 'reason', 'currentStatus', 'actor', 'role', 'factStatus',
  'changeKind', 'evidence', 'tool', 'resubmit', 'authority', 'identityId', 'coverage',
  // HF7-02：资格/控制语义枚举与身份不得被最终收缩摘要成不可判读值。
  'historicalState', 'declarationState', 'eligibilityReason', 'nextStep', 'code',
  'queueId', 'matchedVia', 'phase', 'trigger', 'mode', 'type', 'relation',
  'existingFacetKey', 'topicKey', 'facetKey', 'granularity', 'association',
  'identityState', 'stateReason', 'observationState', 'indexCoverage',
  'sourceRole', 'consistency', 'staleViewId', 'currentMemoryId', 'queueState', 'focusMemoryId',
]);

/** deflate+base64url 紧凑编码（极端转义字符串可逆收缩，解码：base64url→inflate→UTF-8）。 */
function compactEncode(text) {
  return deflateSync(Buffer.from(text, 'utf8'), { level: 9 }).toString('base64url');
}

export function renderStructuredResult(args, value, maxChars = 4000, prefix = '') {
  const v = value ?? {};
  const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : 4000;
  let head = typeof v.message === 'string' && v.message.length > 0 ? `${v.status}: ${v.message}` : `${v.status}`;
  const rawData = v.data ?? {};
  const originalChars = (safeJson(rawData) ?? '').length;
  // HF6 P1：先语义投影，再走原预算/续页；totalChars 仍报原始完整回执长度。
  const data = projectAgentVisibleData(rawData, v.message, prefix).data;
  let json = safeJson(data);
  if (json === null || json === '{}') return [{ type: 'text', text: head.slice(0, limit) }];
  // head 本身不得挤占全部预算：预留最小 JSON 空间，超长 head 截断标记。
  const reserve = Math.min(200, Math.max(2, Math.floor(limit / 2)));
  if (head.length > limit - reserve - 1) {
    head = `${head.slice(0, Math.max(0, limit - reserve - 2))}…`;
  }
  const budget = Math.max(2, limit - head.length - 1);
  if (json.length <= budget) return [{ type: 'text', text: `${head}\n${json}` }];
  const totalChars = originalChars;
  const result = (data !== null && typeof data === 'object') ? data.result : null;
  const fits = (out) => (safeJson(out) ?? '').length <= budget;
  const summarize = (text, keep) => (typeof text === 'string' && text.length > keep
    ? `${text.slice(0, keep)}…[摘要,原${text.length}字]` : text);

  // ---- 统一最终预算检查（所有新结构化分支必经）----
  const summarizeDescriptive = (x, keep, key = null) => {
    if (typeof x === 'string') {
      return (key === null || !STRUCTURED_PROTECTED_KEYS.has(key)) ? summarize(x, keep) : x;
    }
    if (Array.isArray(x)) return x.map((i) => summarizeDescriptive(i, keep, null));
    if (x !== null && typeof x === 'object') {
      const o = {};
      for (const [k, val] of Object.entries(x)) o[k] = summarizeDescriptive(val, keep, k);
      return o;
    }
    return x;
  };
  // 分页数组与语义数组都不被最终收缩静默减半：装不下走可逆编码/最小信封+truncated。
  const PAGINATION_ARRAY_KEYS = new Set(['results', 'items', 'groups', 'opIds', 'opIndexes', 'versionStates', 'sources', 'candidates', 'potentialCandidates', 'existingObservations', 'dependencies', 'blocks', 'unresolvedRelations', 'conflictingRelations', 'missingAspects', 'requiredAspects', 'requiredHistoricalAspects', 'requiredMissing', 'attachments', 'refs', 'projectCandidates', 'relatedMemoryIds', 'sourceMemoryIds', 'targets', 'load']);
  const shrinkArrays = (x, key = null) => {
    if (Array.isArray(x)) {
      const mapped = x.map((i) => shrinkArrays(i, null));
      return (key === null || !PAGINATION_ARRAY_KEYS.has(key)) && mapped.length > 1
        ? mapped.slice(0, Math.ceil(mapped.length / 2)) : mapped;
    }
    if (x !== null && typeof x === 'object') {
      const o = {};
      for (const [k, val] of Object.entries(x)) o[k] = shrinkArrays(val, k);
      return o;
    }
    return x;
  };
  // 极端转义身份仍超预算时，把最长字符串字段可逆编码并加 <key>Encoding 标记；
  // viewId/memoryId/batchId/opId 最后才编码（身份优先明文保留）。
  const encodeLongest = (root) => {
    let best = null;
    const walk = (x, parent, key) => {
      if (typeof x === 'string') {
        if (parent !== null && key !== null && !key.endsWith('Encoding') && x.length > 80) {
          const rank = ['viewId', 'memoryId', 'batchId', 'opId'].includes(key) ? 1 : 0;
          if (best === null || rank < best.rank || (rank === best.rank && x.length > best.value.length)) {
            best = { parent, key, value: x, rank };
          }
        }
        return;
      }
      if (Array.isArray(x)) { for (const i of x) walk(i, null, null); return; }
      if (x !== null && typeof x === 'object') {
        for (const [k, val] of Object.entries(x)) walk(val, x, k);
      }
    };
    walk(root, null, null);
    if (best === null) return false;
    const encoded = compactEncode(best.value);
    if (encoded.length + best.key.length + 40 >= (safeJson(best.value) ?? '').length) return false;
    best.parent[best.key] = encoded;
    best.parent[`${best.key}Encoding`] = 'deflate_base64url_utf8';
    return true;
  };
  const finish = (out) => {
    let cur = out;
    if (!fits(cur)) {
      for (const keep of [120, 60, 30, 10, 0]) {
        cur = summarizeDescriptive(cur, keep);
        if (fits(cur)) break;
      }
    }
    for (let i = 0; i < 8 && !fits(cur); i += 1) cur = shrinkArrays(cur);
    if (!fits(cur)) {
      // 深拷贝后逐个编码最长字段，避免改动调用方对象。
      cur = JSON.parse(safeJson(cur) ?? '{}');
      for (let i = 0; i < 40 && !fits(cur); i += 1) {
        if (!encodeLongest(cur)) break;
      }
    }
    if (!fits(cur)) {
      // 最后兜底（身份本身不可压缩且超预算时数学上无法全量保留）：
      // 最小信封保留小体积身份/状态/游标标量，明确标记截断，绝不超预算。
      const src = (cur !== null && typeof cur === 'object' && cur.result !== null && typeof cur.result === 'object')
        ? cur.result : (cur !== null && typeof cur === 'object' ? cur : {});
      const picked = {};
      for (const [k, val] of Object.entries(src)) {
        if ((STRUCTURED_PROTECTED_KEYS.has(k) || /offset|total|returned|hasMore|truncated|committed|replayed|eligible|available|partialIndex|scanTruncated|governanceOnly|pinned|autoRecall/i.test(k))
          && (val === null || typeof val === 'number' || typeof val === 'boolean'
            || (typeof val === 'string' && val.length <= 80))) {
          picked[k] = val;
        }
      }
      // 嵌套类1 对象保留小体积子集，不整段丢弃（support 声明状态/current 身份/错误控制）。
      if (isObj(src.support)) {
        picked.support = pick(src.support, [
          'independentSupport', 'humanDirectSupport', 'historicalEvidence', 'declarationState',
        ]);
      }
      if (isObj(src.currentEvidence)) {
        picked.currentEvidence = {
          ...pick(src.currentEvidence, ['eventId', 'current']),
          textOmitted: true, truncated: true,
        };
      }
      if (isObj(src.error)) {
        picked.error = pick(src.error, ['type', 'code', 'nextStep', 'retryable', 'terminal']);
      }
      cur = { result: { ...picked, truncated: true, totalChars, note: '结果超预算已收缩为最小信封' } };
      if (!fits(cur)) cur = { result: { truncated: true, totalChars } };
    }
    const j = safeJson(cur) ?? '{}';
    return [{ type: 'text', text: `${head}\n${j}` }];
  };

  // R05/R09 未提交批次：无持久回执，绝不生成 receiptContinuation。
  if (result !== null && typeof result === 'object' && Array.isArray(result.results) && result.committed === false) {
    const groups = new Map();
    result.results.forEach((r, idx) => {
      // HF7-02：分组键含 code/nextStep/retryable，避免不同下一步被合并丢失；
      // 组内一致的目标/相关版本一并保留。
      const key = [r.action, r.outcome, r.reason ?? '', r.code ?? '',
        r.nextStep ?? '', r.retryable ?? ''].join('\u0000');
      if (!groups.has(key)) {
        groups.set(key, {
          action: r.action, outcome: r.outcome, reason: r.reason ?? null,
          ...(r.code !== undefined ? { code: r.code } : {}),
          ...(r.nextStep !== undefined ? { nextStep: r.nextStep } : {}),
          ...(r.retryable !== undefined ? { retryable: r.retryable } : {}),
          opIds: [], indexes: [], members: [],
        });
      }
      groups.get(key).opIds.push(r.opId);
      groups.get(key).indexes.push(idx);
      groups.get(key).members.push(r);
    });
    const groupList = [...groups.values()];
    for (const g of groupList) {
      for (const k of ['memoryId', 'revision', 'state', 'relatedMemoryId', 'relatedRevision', 'relation', 'independentEvidence']) {
        const vals = g.members.map((m) => m[k]);
        if (vals.every((v) => v !== undefined && v === vals[0])) g[k] = vals[0];
      }
      delete g.members;
    }
    const pendingEvidenceCount = result.results.filter((r) => r.reason === 'evidence_not_ingested').length;
    const base = {
      protocolVersion: result.protocolVersion, batchId: result.batchId,
      committed: false, replayed: result.replayed ?? false,
      totalResults: result.results.length, returnedResults: result.results.length,
      offset: 0, hasMore: false, nextOffset: null,
      resubmit: 'same_batch_id_after_evidence_ingested',
      pendingEvidenceCount,
    };
    // 正常优先：全量 opId 分组在预算内则完整返回。
    const full = { result: { ...base, groups: groupList.map(({ indexes, ...g }) => g) }, ...(data.guidance ? { guidance: data.guidance } : {}) };
    if (fits(full)) return finish(full);
    // 超预算：请求顺序序号映射。args.operations 可用且与结果 opId 一一对应时
    // 序号取 operations 下标；否则序号取 results 位置（与已提交请求同序）。
    const ops = (args !== null && typeof args === 'object' && Array.isArray(args.operations)) ? args.operations : null;
    let requestIndex = null;
    if (ops !== null && (args.batchId === undefined || args.batchId === result.batchId)) {
      const map = new Map();
      let usable = true;
      ops.forEach((op, i) => {
        if (op === null || typeof op !== 'object' || typeof op.opId !== 'string' || map.has(op.opId)) usable = false;
        else map.set(op.opId, i);
      });
      if (usable && result.results.every((r) => map.has(r.opId))) {
        requestIndex = result.results.map((r) => map.get(r.opId));
      }
    }
    const indexGroups = (indexesOf) => groupList.map((g) => {
      const { opIds, indexes, ...rest } = g;
      return { ...rest, opIndexes: indexes.map((idx) => indexesOf(idx)) };
    });
    const guidance = data.guidance ? { guidance: data.guidance } : {};
    if (requestIndex !== null) {
      return finish({
        result: {
          ...base,
          opIdEncoding: 'request_order_index',
          opIdMapping: 'opIndexes 为本次请求 operations 数组的 0 起序号，operations[opIndexes[i]].opId 即该项 opId；按 action/outcome/reason 分组，reason=evidence_not_ingested 为待摄入项，补齐证据后同 batchId 重提。',
          groups: indexGroups((idx) => requestIndex[idx]),
        },
        ...guidance,
      });
    }
    // args 不可用：先尝试自包含可逆编码（极端转义压缩率极高），装得下则用。
    const encoded = {
      result: {
        ...base,
        opIdEncoding: 'deflate_base64url_json_array',
        opIdMapping: 'opIdsEncoded 经 base64url 解码、zlib inflate、UTF-8 解码后为 JSON opId 数组（与请求同序），opIndexes 为其下标；按 action/outcome/reason 分组，reason=evidence_not_ingested 为待摄入项，补齐证据后同 batchId 重提。',
        opIdsEncoded: compactEncode(JSON.stringify(result.results.map((r) => r.opId))),
        groups: indexGroups((idx) => idx),
      },
      ...guidance,
    };
    if (fits(encoded)) return finish(encoded);
    // 编码仍超预算（不可压缩长 opId）：序号形式，映射依赖已提交请求顺序。
    return finish({
      result: {
        ...base,
        opIdEncoding: 'request_order_index',
        opIdMapping: 'opIndexes 为已提交请求 operations 数组的 0 起序号（results 与请求同序），operations[opIndexes[i]].opId 即该项 opId；按 action/outcome/reason 分组，reason=evidence_not_ingested 为待摄入项，补齐证据后同 batchId 重提。',
        groups: indexGroups((idx) => idx),
      },
      ...guidance,
    });
  }

  // 管理回执（已提交）：逐项分页，身份/状态完整保留，续页复用持久回执。
  if (result !== null && typeof result === 'object' && Array.isArray(result.results)) {
    const offset = Number.isInteger(result.offset) ? result.offset : 0;
    const total = Number.isInteger(result.totalResults) ? result.totalResults : offset + result.results.length;
    const items = result.results.map((r) => ({ ...r }));
    let continuationBatchId = true;
    const build = () => {
      const returned = items.length;
      const next = offset + returned;
      const hasMore = next < total;
      return {
        result: {
          ...result, results: items,
          totalResults: total, returnedResults: returned, offset,
          hasMore, nextOffset: hasMore ? next : null,
          truncated: hasMore, totalChars,
          ...(hasMore ? {
            receiptContinuation: continuationBatchId
              ? { tool: prefixToolField('memory_manage', prefix), batchId: result.batchId, receiptOffset: next }
              : { tool: prefixToolField('memory_manage', prefix), batchIdSameAsResult: true, receiptOffset: next },
          } : {}),
        },
        ...(data.guidance ? { guidance: data.guidance } : {}),
      };
    };
    let out = build();
    while (!fits(out) && items.length > 1) { items.pop(); out = build(); }
    if (!fits(out)) {
      // 单项仍超预算：仅摘要说明性 reason，身份/状态/分页不动。
      for (const keep of [120, 60, 20, 0]) {
        if (items[0] && typeof items[0].reason === 'string') items[0] = { ...items[0], reason: summarize(items[0].reason, keep) };
        out = build();
        if (fits(out)) break;
      }
    }
    if (!fits(out) && continuationBatchId) {
      // 极端 batchId 转义时续页不重复携带（与 result.batchId 相同），游标不丢。
      continuationBatchId = false;
      out = build();
    }
    return finish(out);
  }


  // Observation foreground：逐项分页，viewId/guidance 不丢，游标随实际展示重定。
  if (result !== null && typeof result === 'object' && result.mode === 'foreground' && Array.isArray(result.items)) {
    const offset = Number.isInteger(result.offset) ? result.offset : 0;
    const total = Number.isInteger(result.total) ? result.total : offset + result.items.length;
    const items = result.items.map((i) => ({ ...i }));
    const build = () => {
      const next = offset + items.length;
      const hasMore = next < total;
      return {
        result: {
          ...result, items, total, offset, returned: items.length,
          hasMore, nextOffset: hasMore ? next : null,
          truncated: hasMore, totalChars,
        },
      };
    };
    let out = build();
    while (!fits(out) && items.length > 1) { items.pop(); out = build(); }
    return finish(out);
  }

  // Observation candidates：candidates 按 offset/viewId 续页（游标随实际展示重定，
  // 不跳项）；potential/existing 无游标，收缩时以 truncated 明示。
  if (result !== null && typeof result === 'object' && Array.isArray(result.candidates)) {
    const offset = Number.isInteger(result.offset) ? result.offset : 0;
    const total = Number.isInteger(result.totalCandidates) ? result.totalCandidates : offset + result.candidates.length;
    let candidates = result.candidates.map((c) => ({ ...c }));
    let potential = Array.isArray(result.potentialCandidates) ? [...result.potentialCandidates] : result.potentialCandidates;
    let existing = Array.isArray(result.existingObservations) ? [...result.existingObservations] : result.existingObservations;
    let shrunkSecondary = false;
    const build = () => {
      const next = offset + candidates.length;
      const hasMore = next < total;
      return {
        result: {
          ...result, candidates,
          ...(potential !== undefined ? { potentialCandidates: potential } : {}),
          ...(existing !== undefined ? { existingObservations: existing } : {}),
          totalCandidates: total, offset, returned: candidates.length,
          hasMore, nextOffset: hasMore ? next : null,
          truncated: hasMore || shrunkSecondary, totalChars,
        },
      };
    };
    let out = build();
    for (const keep of [120, 60, 20, 0]) {
      if (fits(out)) break;
      candidates = candidates.map((c) => ({ ...c, textPreview: summarize(c.textPreview, keep) }));
      out = build();
    }
    while (!fits(out) && candidates.length > 1) { candidates.pop(); out = build(); }
    while (!fits(out) && Array.isArray(potential) && potential.length > 0) { potential.pop(); shrunkSecondary = true; out = build(); }
    while (!fits(out) && Array.isArray(existing) && existing.length > 1) { existing.pop(); shrunkSecondary = true; out = build(); }
    return finish(out);
  }

  // Observation detail：dependencies 按 offset/viewId 续页，身份/state/generation 不丢。
  if (result !== null && typeof result === 'object' && Array.isArray(result.dependencies)
    && result.identityId !== undefined) {
    const offset = Number.isInteger(result.offset) ? result.offset : 0;
    const total = Number.isInteger(result.dependenciesTotal) ? result.dependenciesTotal : offset + result.dependencies.length;
    const dependencies = result.dependencies.map((d) => ({ ...d }));
    let text = typeof result.text === 'string' ? result.text : result.text;
    const build = () => {
      const next = offset + dependencies.length;
      const hasMore = next < total;
      return {
        result: {
          ...result, text, dependencies, dependenciesTotal: total, offset,
          hasMore, nextOffset: hasMore ? next : null,
          truncated: hasMore || text !== result.text, totalChars,
        },
      };
    };
    let out = build();
    while (!fits(out) && dependencies.length > 1) { dependencies.pop(); out = build(); }
    for (const keep of [200, 80, 20, 0]) {
      if (fits(out) || typeof text !== 'string') break;
      text = summarize(text, keep);
      out = build();
    }
    return finish(out);
  }

  // 检索（memory_search/history_search）：先摘要正文保全条目与游标；
  // 仍超预算才弹尾项，此时 nextCursor 会跳过被弹条目，故撤销游标并给
  // 减小 limit 重查的 guidance，coverage 原样保留（partial 不变 complete）。
  if (result !== null && typeof result === 'object' && Array.isArray(result.items)
    && result.currentEvidence === undefined && result.currentStatus === undefined
    && result.items.length > 0 && result.items[0] !== null && typeof result.items[0] === 'object'
    && (result.items[0].memoryId !== undefined || result.items[0].eventRef !== undefined
      || result.items[0].excerpt !== undefined)) {
    let items = result.items.map((i) => ({ ...i }));
    let popped = false;
    const siblings = { ...data };
    delete siblings.result;
    const build = () => ({
      ...siblings,
      result: {
        ...result, items,
        ...(popped ? {
          nextCursor: null, hasMore: true, truncated: true, totalChars,
          guidance: '结果超预算已省略尾部条目：减小 limit 以同一查询重新检索，不要用旧游标续页（会跳过省略项）。',
        } : { truncated: true, totalChars }),
      },
    });
    let out = build();
    for (const keep of [200, 100, 50, 20, 0]) {
      if (fits(out)) break;
      items = items.map((i) => ({
        ...i,
        ...(typeof i.text === 'string' ? { text: summarize(i.text, keep) } : {}),
        ...(typeof i.excerpt === 'string' ? { excerpt: summarize(i.excerpt, keep) } : {}),
      }));
      out = build();
    }
    while (!fits(out) && items.length > 1) { items.pop(); popped = true; out = build(); }
    return finish(out);
  }

  // context_lookup plan：coverage/refs 不丢，先摘要 block 正文，仍超预算弹尾块并明示。
  if (data !== null && typeof data === 'object' && data.plan !== null
    && typeof data.plan === 'object' && Array.isArray(data.plan.blocks)) {
    const plan = data.plan;
    let blocks = plan.blocks.map((b) => ({ ...b }));
    let popped = false;
    const siblings = { ...data };
    delete siblings.plan;
    const build = () => ({
      ...siblings,
      plan: {
        ...plan, blocks, truncated: true, totalChars,
        ...(popped ? { guidance: '上下文块超预算已省略尾部：coverage 仍以原值为准，可用 memory_search 补查缺失方面。' } : {}),
      },
    });
    let out = build();
    for (const keep of [300, 150, 60, 20, 0]) {
      if (fits(out)) break;
      blocks = blocks.map((b) => ({ ...b, text: summarize(b.text, keep) }));
      out = build();
    }
    while (!fits(out) && blocks.length > 1) { blocks.pop(); popped = true; out = build(); }
    return finish(out);
  }

  // 证据列表：身份完整，正文摘要；超预算按项分页。
  if (result !== null && typeof result === 'object' && Array.isArray(result.items)) {
    const offset = Number.isInteger(result.offset) ? result.offset : 0;
    // HF9-01 stale_view 的 total=null 表示未计数，渲染不得补造总数。
    const total = result.total === null ? null
      : Number.isInteger(result.total) ? result.total : offset + result.items.length;
    let items = result.items.map((i) => ({ ...i }));
    let current = result.currentEvidence ? { ...result.currentEvidence } : null;
    const build = () => {
      const next = offset + items.length;
      const hasMore = total === null ? result.hasMore === true : next < total;
      return {
        result: {
          ...result, items, currentEvidence: current,
          // HF9-01 渲染页 linkedReturned 与实际展示项一致；linkedTotal/
          // exact total 保持原值，弹项后 nextStep 不冒充已展示 linked。
          ...(isObj(result.target) ? {
            target: {
              ...result.target,
              linkedReturned: items.filter((i) => i.linkedToTarget === true).length,
              ...(result.target.status === 'linked_available'
                && items.every((i) => i.linkedToTarget !== true)
                ? { nextStep: 'continue_pagination' } : {}),
            },
          } : {}),
          total, offset, returned: items.length,
          hasMore, nextOffset: total === null ? (result.nextOffset ?? null) : hasMore ? next : null,
          truncated: hasMore || items.some((i) => i.truncated) || (current?.truncated ?? false),
          totalChars,
        },
      };
    };
    let out = build();
    for (const keep of [200, 80, 30, 0]) {
      if (fits(out)) break;
      items = items.map((i) => ({ ...i, text: summarize(i.text, keep), truncated: i.truncated || (typeof i.text === 'string' && i.text.length > keep) }));
      if (current && typeof current.text === 'string') current = { ...current, text: summarize(current.text, keep), truncated: current.truncated || current.text.length > keep };
      out = build();
    }
    while (!fits(out) && items.length > 1) { items.pop(); out = build(); }
    if (current !== null && current.sameAsItems === true
      && !items.some((i) => i.eventId === current.eventId)) {
      // HF7-02：引用条目已被弹到下一页，sameAsItems 指针悬空；从原始回执
      // 恢复该条目（装不下时下方降为身份+textOmitted 明示，不摘要冒充原文）。
      const rawCurrent = (rawData !== null && typeof rawData === 'object'
        && rawData.result !== null && typeof rawData.result === 'object')
        ? rawData.result.currentEvidence : null;
      current = isObj(rawCurrent) ? projectEvidenceItem(rawCurrent)
        : { eventId: current.eventId, current: true, textOmitted: true, truncated: true };
      out = build();
    }
    if (!fits(out) && current !== null) {
      if (items.some((i) => i.eventId === current.eventId)) {
        // currentEvidence 与 items 重复：收缩为引用，身份在 items 中完整保留。
        current = { eventId: current.eventId, current: true, sameAsItems: true };
      } else {
        // 不重复时保留身份字段，仅省略正文并标记。
        const { text, ...identity } = current;
        current = { ...identity, textOmitted: true, truncated: true };
      }
      out = build();
    }
    if (!fits(out) && current !== null && current.sameAsItems !== true && items.length > 0) {
      // 与当前页首项相同的身份字段去重引用（sourceId/conversationId 常相同）。
      const c = { ...current };
      for (const k of ['sourceId', 'conversationId']) {
        if (c[k] !== undefined && c[k] === items[0][k]) {
          delete c[k];
          c[`${k}SameAsItems`] = true;
        }
      }
      current = c;
      out = build();
    }
    if (!fits(out) && current !== null && current.sameAsItems !== true) {
      // 单项与非重复 current 身份同极端转义时，优先可逆编码 current 最长身份
      // 字段（<key>Encoding 标记），当前页 items 身份保持明文、游标不丢。
      const c = { ...current };
      const keys = ['eventKey', 'sourceId', 'conversationId']
        .filter((k) => typeof c[k] === 'string' && c[k].length > 80)
        .sort((a, b) => c[b].length - c[a].length);
      for (const k of keys) {
        if (fits(out)) break;
        c[k] = compactEncode(c[k]);
        c[`${k}Encoding`] = 'deflate_base64url_utf8';
        current = c;
        out = build();
      }
    }
    // 恢复 current 后仍超预算：继续弹尾项并重定游标，避免落入最小信封丢身份；
    // 弹项后 sameAsItems 若悬空，降为身份+textOmitted 明示。
    while (!fits(out) && items.length > 1) {
      items.pop();
      if (current !== null && current.sameAsItems === true
        && !items.some((i) => i.eventId === current.eventId)) {
        current = { eventId: current.eventId, current: true, textOmitted: true, truncated: true };
      }
      out = build();
    }
    return finish(out);
  }

  // R06 记忆详情：正文原文分页、来源、版本三域独立续读，统一预算收缩。
  // 正文只取原文前缀并按实际展示字符重定 nextTextOffset；来源/版本弹出尾项并重定各自游标。
  // viewId/viewStatus/restart 等新字段经 ...result 透传，收缩时不丢 viewId。
  if (result !== null && typeof result === 'object' && Array.isArray(result.versionStates)) {
    const vOffset = Number.isInteger(result.versionOffset) ? result.versionOffset : 0;
    const vTotal = Number.isInteger(result.versionStatesTotal) ? result.versionStatesTotal : vOffset + result.versionStates.length;
    const sOffset = Number.isInteger(result.sourceOffset) ? result.sourceOffset : 0;
    const allSources = Array.isArray(result.sources) ? result.sources : [];
    const sTotal = Number.isInteger(result.sourcesTotal) ? result.sourcesTotal : sOffset + allSources.length;
    const textOffset = Number.isInteger(result.textOffset) ? result.textOffset : 0;
    const textTotal = Number.isInteger(result.textTotalChars) ? result.textTotalChars : textOffset + String(result.text ?? '').length;
    let states = result.versionStates.map((x) => ({ ...x }));
    let sources = allSources.map((x) => ({ ...x }));
    let keywords = Array.isArray(result.keywords) ? [...result.keywords] : result.keywords;
    const keywordsTotal = Array.isArray(keywords) ? keywords.length : 0;
    let text = String(result.text ?? '');
    const build = () => {
      const vNext = vOffset + states.length;
      const sNext = sOffset + sources.length;
      const tNext = textOffset + text.length;
      return {
        result: {
          // text=null（治理不可见）不得在超预算收缩时变成空字符串正文。
          ...result, text: result.text === null ? null : text, keywords, sources, versionStates: states,
          sourcesTotal: sTotal, sourcesReturned: sources.length, sourceOffset: sOffset,
          sourcesHasMore: sNext < sTotal, nextSourceOffset: sNext < sTotal ? sNext : null,
          versionStatesTotal: vTotal, versionStatesReturned: states.length, versionOffset: vOffset,
          versionHasMore: vNext < vTotal, nextVersionOffset: vNext < vTotal ? vNext : null,
          textTotalChars: textTotal, textOffset,
          textHasMore: tNext < textTotal, nextTextOffset: tNext < textTotal ? tNext : null,
          truncated: tNext < textTotal || sNext < sTotal || vNext < vTotal
            || (Array.isArray(keywords) && keywords.length < keywordsTotal),
          totalChars,
        },
      };
    };
    let out = build();
    const over = () => !fits(out);
    // 三域交替收缩：正文保留可读前缀，版本/来源轮流弹尾项，游标随实际展示重定。
    while (over()) {
      if (text.length > 160) { text = text.slice(0, Math.max(160, Math.floor(text.length / 2))); }
      else if (states.length > 8 || sources.length > 8) {
        if (states.length >= sources.length && states.length > 1) states.pop();
        else if (sources.length > 1) sources.pop();
        else states.pop();
      } else if (text.length > 40) { text = text.slice(0, Math.max(40, Math.floor(text.length / 2))); }
      else if (states.length > 1 || sources.length > 1) {
        if (states.length >= sources.length && states.length > 1) states.pop();
        else if (sources.length > 1) sources.pop();
        else states.pop();
      } else if (text.length > 0) { text = text.slice(0, Math.floor(text.length / 2)); }
      else break;
      out = build();
    }
    while (over() && Array.isArray(keywords) && keywords.length > 0) { keywords = keywords.slice(0, Math.floor(keywords.length / 2)); out = build(); }
    while (over() && states.length > 0) { states.pop(); out = build(); }
    while (over() && sources.length > 0) { sources.pop(); out = build(); }
    while (over() && text.length > 0) { text = text.slice(0, Math.floor(text.length / 2)); out = build(); }
    return finish(out);
  }

  // 其他结构化结果：字段裁剪并标记（不伪造分页），统一最终检查兜底。
  const trim = (x, depth, key = null) => {
    // 受保护身份/语义字符串不摘要（finish 以可逆编码/最小信封安全退化）。
    if (typeof x === 'string') {
      return x.length > 200 && !(key !== null && STRUCTURED_PROTECTED_KEYS.has(key))
        ? `${x.slice(0, 200)}…[摘要,原${x.length}字]` : x;
    }
    if (Array.isArray(x)) return x.slice(0, 10).map((i) => trim(i, depth + 1, null));
    if (x !== null && typeof x === 'object' && depth < 6) {
      const o = {};
      for (const [k, val] of Object.entries(x)) o[k] = trim(val, depth + 1, k);
      return o;
    }
    return x;
  };
  let trimmed = trim(data, 0);
  if (trimmed !== null && typeof trimmed === 'object' && !Array.isArray(trimmed)) {
    trimmed = { ...trimmed, truncated: true, totalChars };
  }
  return finish(trimmed);
}

/** 回执数据体量（字符）；用于实机验收判断「是否真的返回了结果」。 */
function resultCharsOf(data) {
  const json = data === undefined || data === null ? null : safeJson(data);
  return json === null || json === '{}' || json === 'null' ? 0 : json.length;
}

/** 证据引文：取当轮真人消息原文前缀（Core 要求非空且能在事件原文中逐字核对）。 */
function quoteOf(text) {
  const t = typeof text === 'string' ? text.trim() : '';
  return t.length > 2000 ? t.slice(0, 2000) : t;
}

/**
 * HF8-01 按 eventKey 精确查真人事件 ACK 映射（不以最近 ACK/最后插入
 * 映射代替当前事件）。优先 state 的精确查询入口（若有），其次已持久
 * 映射表，最后才用 latest 且仅当 eventKey 精确一致时。
 */
export function exactHumanEventId(state, conversationId, eventKey) {
  if (state === null || typeof state !== 'object'
    || typeof conversationId !== 'string' || typeof eventKey !== 'string') return null;
  const normalize = (v) => {
    const id = v !== null && typeof v === 'object' ? v.eventId : v;
    return Number.isSafeInteger(id) && id >= 1 ? id : null;
  };
  // HF8 集成：state 正式精确入口 eventIdFor 优先（HF8-03），旧入口仅兼容回退。
  if (typeof state.eventIdFor === 'function') {
    const v = normalize(state.eventIdFor(conversationId, eventKey));
    if (v !== null) return v;
  }
  if (typeof state.humanEventId === 'function') {
    const v = normalize(state.humanEventId(conversationId, eventKey));
    if (v !== null) return v;
  }
  let rec = state.data?.conversations?.[conversationId];
  if ((rec === undefined || rec === null) && typeof state.conversations === 'function') {
    try {
      rec = state.conversations().find(([id]) => id === conversationId)?.[1];
    } catch { rec = undefined; }
  }
  const mapped = normalize(rec?.humanEventIds?.[eventKey]);
  if (mapped !== null) return mapped;
  if (typeof state.latestHumanEventId === 'function') {
    const latest = state.latestHumanEventId(conversationId);
    if (latest !== null && typeof latest === 'object' && latest.eventKey === eventKey) {
      return normalize(latest);
    }
  }
  return null;
}

function sleepMs(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

/**
 * HF8-01 当前轮可信证据取得（memory_update create/内容修订、
 * memory_evidence current 关联共用）：
 * - 先验证 agent/session 身份（degraded 拒绝）、真人 turn 存活与 eventKey；
 * - 确保该事件 ACK：有界等待/flush（不要求全会话排空），超时结构化
 *   未提交/可重试，绝不悄悄落无证据版本；
 * - 核对 Core dbId/restoreEpoch 与按 eventKey 精确映射的 eventId，
 *   等待后重新核对当前 turn 仍存活且不变、身份/代次未变；
 * - quote 取可信当前原文逐字片段；role 由合法关系语义决定
 *   （direct 真实变化 / correction 明确纠错），不由任意模型字段提升。
 * 授权短语判定不在此（decideWrite 既有保护不变），本辅助不授予权限。
 */
export async function acquireCurrentTurnEvidence({
  collector, state, config, conversationId, degraded, turnHuman,
  role = 'direct', signal, waitMs, requireQuote = true,
}) {
  const fail = (reason, retryable = true) => ({ ok: false, reason, retryable });
  if (degraded === true || typeof conversationId !== 'string' || conversationId.length === 0) {
    return fail('degraded_session_identity', false);
  }
  if (turnHuman === null || typeof turnHuman !== 'object' || turnHuman.live !== true
    || typeof turnHuman.eventKey !== 'string' || turnHuman.eventKey.length === 0) {
    return fail('no_live_human_turn', false);
  }
  if (turnHuman.ended === true) return fail('turn_ended', false);
  // requireQuote=false 仅供 memory_evidence 当轮关联（只需 eventId/epoch，
  // 不构造 evidenceRefs）；写入路径默认 true，空引文绝不落证据版本。
  if (requireQuote && quoteOf(turnHuman.text).length === 0) return fail('empty_quote', false);
  const budget = Number.isSafeInteger(waitMs) ? waitMs
    : Number.isSafeInteger(config?.currentEvidenceWaitMs) ? config.currentEvidenceWaitMs : 1500;
  const wait = Math.min(Math.max(budget, 0), 10000);
  const deadline = Date.now() + wait;
  const identityOf = () => {
    const ident = state?.coreIdentity ?? {};
    return {
      dbId: typeof ident.dbId === 'string' && ident.dbId.length > 0 ? ident.dbId : null,
      restoreEpoch: typeof ident.restoreEpoch === 'string' && ident.restoreEpoch.length > 0
        ? ident.restoreEpoch : null,
    };
  };
  const syncValid = () => typeof state?.syncStateValid !== 'function'
    || state.syncStateValid(conversationId);
  try { await collector?.recheckIdentity?.(); } catch { /* 身份探测失败按现有状态判定 */ }
  const initialIdentity = identityOf();
  let eventId = null;
  let ensuredIdentity = null;
  const identityChanged = (a, b) => (a.dbId !== null && b.dbId !== a.dbId)
    || (a.restoreEpoch !== null && b.restoreEpoch !== a.restoreEpoch);
  if (signal?.aborted === true) return fail('cancelled', false);
  if (typeof collector?.ensureTurnEvidenceAcked === 'function') {
    // HF8 集成接缝：优先 HF8-03 正式取证入口——只等待本 eventKey 的 ACK
    // 并提升其调度优先级（满队列/历史积压不阻塞当轮证据），不以
    // flush+多路径轮询代替。等待后仍复核 live turn/epoch 不变（见下）。
    let ensured = null;
    try {
      const pending = Promise.resolve(
        collector.ensureTurnEvidenceAcked(conversationId, turnHuman.eventKey, { timeoutMs: wait }),
      );
      ensured = signal !== undefined && signal !== null
        && typeof signal.addEventListener === 'function'
        ? await Promise.race([pending, new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve({ aborted: true }), { once: true });
        })])
        : await pending;
    } catch { ensured = null; /* 入口异常按下方精确映射/超时语义判定，不伪造成功 */ }
    if (ensured?.aborted === true || signal?.aborted === true) return fail('cancelled', false);
    if (ensured !== null && typeof ensured === 'object') {
      ensuredIdentity = {
        dbId: typeof ensured.dbId === 'string' && ensured.dbId.length > 0 ? ensured.dbId : null,
        restoreEpoch: typeof ensured.restoreEpoch === 'string' && ensured.restoreEpoch.length > 0
          ? ensured.restoreEpoch : null,
      };
      if (ensured.eventKey !== undefined && ensured.eventKey !== turnHuman.eventKey) {
        return fail('evidence_not_ingested');
      }
      if (ensured.acked === true
        && Number.isSafeInteger(ensured.eventId) && ensured.eventId >= 1) {
        // ACK 身份必须与等待前身份一致；代次在等待中变化时旧 ACK 不得误用。
        if (identityChanged(initialIdentity, ensuredIdentity)
          || ensuredIdentity.restoreEpoch === null) {
          return fail('epoch_changed');
        }
        eventId = ensured.eventId;
      } else if (ensured.acked !== true) {
        // skipped/conflict/mapping_unavailable 是确定性不可用：不回退猜映射。
        if (['skipped', 'conflict', 'mapping_unavailable'].includes(ensured.reason)) {
          return fail('evidence_not_ingested');
        }
        // timeout/core_unavailable/session_unknown/collector_stopped：
        // ACK 可能恰在入口返回后落地，做一次精确 eventKey 复核（不轮询、
        // 不用 latest 冒充）；仍无映射则按同步/代次语义结构化失败。
        const nowIdentity = identityOf();
        if (identityChanged(initialIdentity, nowIdentity)) return fail('epoch_changed');
        eventId = syncValid()
          ? exactHumanEventId(state, conversationId, turnHuman.eventKey) : null;
        if (eventId === null || nowIdentity.restoreEpoch === null) {
          return fail(!syncValid() || nowIdentity.restoreEpoch === null
            ? 'epoch_changed' : 'evidence_not_ingested');
        }
        ensuredIdentity = nowIdentity;
      }
    }
  }
  if (eventId === null) {
    // 兼容回退：旧 collector 无 ensureTurnEvidenceAcked 时保留有界
    // flush+精确映射等待（混用旧制品不伪造成功，语义与 HF8-01 一致）。
    for (;;) {
      if (signal?.aborted === true) return fail('cancelled', false);
      const identity = identityOf();
      if (identityChanged(initialIdentity, identity)) return fail('epoch_changed');
      eventId = syncValid()
        ? exactHumanEventId(state, conversationId, turnHuman.eventKey) : null;
      if (eventId !== null && identity.restoreEpoch !== null) break;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return fail(!syncValid() || identity.restoreEpoch === null
          ? 'epoch_changed' : 'evidence_not_ingested');
      }
      try {
        await Promise.race([
          Promise.resolve().then(() => collector?.flush?.()).catch(() => {}),
          sleepMs(Math.min(50, remaining)),
        ]);
      } catch { /* flush 失败由下一轮映射/超时判定 */ }
    }
  }
  // 等待后复核：身份/代次、同步有效性、精确映射、turn 存活且不变。
  try { await collector?.recheckIdentity?.(); } catch { /* 同上 */ }
  const finalIdentity = identityOf();
  if (identityChanged(initialIdentity, finalIdentity)
    || (ensuredIdentity !== null && identityChanged(ensuredIdentity, finalIdentity))
    || finalIdentity.restoreEpoch === null || !syncValid()) {
    return fail('epoch_changed');
  }
  const exactNow = exactHumanEventId(state, conversationId, turnHuman.eventKey);
  if (exactNow !== null && exactNow !== eventId) {
    return fail('evidence_not_ingested');
  }
  if (exactNow === null && ensuredIdentity === null) {
    // 回退路径无正式 ACK 回执：映射必须仍精确存在。
    return fail('evidence_not_ingested');
  }
  const fresh = typeof collector?.turnHuman === 'function'
    ? collector.turnHuman(conversationId) : turnHuman;
  if (fresh === null || typeof fresh !== 'object' || fresh.live !== true
    || fresh.ended === true || fresh.eventKey !== turnHuman.eventKey
    || (fresh.turn !== undefined && turnHuman.turn !== undefined
      && fresh.turn !== turnHuman.turn)) {
    return fail('turn_changed', false);
  }
  const quote = quoteOf(fresh.text);
  if (requireQuote && quote.length === 0) return fail('empty_quote', false);
  return {
    ok: true,
    eventId,
    eventKey: turnHuman.eventKey,
    restoreEpoch: finalIdentity.restoreEpoch,
    evidenceRefs: [{ eventId, quote, role: role === 'correction' ? 'correction' : 'direct' }],
  };
}

function obj(properties, required = []) {
  return { type: 'object', additionalProperties: false, properties, required };
}

const str = (description) => ({ type: 'string', description });
const int = (description, minimum = 1, maximum = 100) => ({ type: 'integer', description, minimum, maximum });

function failure(err, extra = {}) {
  const code = err?.code ?? 'unknown';
  // HF23 R01：本地生命周期拒绝（未发送）如实结构化返回，不伪装
  // 为 Core 错误/掉线，committed:false、terminal、非 retryable。
  if (isLifecycleError(err)) {
    return structuredError({
      status: code,
      type: 'unavailable',
      code,
      message: code === 'state_finalized'
        ? '适配器实例已最终终止，未执行本次操作（零写入、零身份请求）；普通聊天与健康诊断不受影响。'
        : '适配器实例已失去状态目录所有权，未执行本次操作（零写入、零身份请求）；普通聊天与健康诊断不受影响。',
      context: { reason: code, committed: false },
      nextStep: '使用当前新实例重试；不要用旧工具句柄继续操作。',
      retryable: false,
      terminal: true,
      legacy: { reason: code, committed: false, ...extra },
    });
  }
  const status = code === 'UNAUTHORIZED'
    ? 'unauthorized'
    : code === 'TIMEOUT'
      ? 'timeout'
      : code === 'CORE_UNAVAILABLE' || code === 'STORE_UNAVAILABLE' || code === 'CORE_NOT_READY'
        ? 'core_unavailable'
        : code === 'NOT_CONFIGURED'
          ? 'not_configured'
          : code === 'CANCELLED'
            ? 'cancelled'
            : 'core_error';
  const message = status === 'core_unavailable' || status === 'timeout'
    ? 'Core 暂时不可用，本次查询没有结果；这不代表没有相关记忆。'
    : status === 'unauthorized'
      ? 'Core 拒绝了访问凭据，请检查适配器配置的 adapter token。'
      : status === 'not_configured'
        ? '适配器未配置 Core 访问凭据。'
        : `Core 返回错误：${code}`;
  // Core 的错误消息是结构化业务说明（不含凭据），原样带给模型，便于它决定下一步；
  // 有界截断仅限说明文本，保证错误回执整体可解析（不截断 JSON 结构）。
  const rawDetail = typeof err?.message === 'string' && err.message.length > 0 ? err.message : null;
  const detail = rawDetail === null ? null : rawDetail.slice(0, 500);
  const classified = classifyCoreError(err);
  return structuredError({
    status,
    type: classified.type,
    code,
    message: detail === null ? message : `${message}（${detail}）`,
    context: { httpStatus: Number.isSafeInteger(err?.status) ? err.status : null },
    nextStep: classified.nextStep,
    retryable: classified.retryable,
    terminal: classified.terminal,
    legacy: { ...(detail === null ? {} : { detail }), ...extra },
  });
}

/** Adapter 本地拒绝的统一结构化回执（保留旧 status 与 data.reason 兼容字段）。 */
function localError({ status, type, code, message, context = {}, nextStep, retryable = false, terminal = false, legacy = {} }) {
  return structuredError({
    status, type, code, message, context,
    nextStep: nextStep ?? ERROR_NEXT_STEPS[type],
    retryable, terminal, legacy,
  });
}

/**
 * @param {object} deps
 * @param {object} deps.config
 * @param {import('./core-client.js').CoreClient} deps.client
 * @param {import('./collector.js').Collector} deps.collector
 * @param {import('./state.js').AdapterState} deps.state
 * @param {import('./log.js').AdapterLogger} deps.logger
 * @param {object|null} deps.evidence
 * @param {object} deps.runtime 运行时能力/版本/宿主事实（首次会话观测后可能更新）
 */
/** HF9-01 新模式 target 回执的下一步指导（与 target.nextStep 同口径）。 */
function evidenceTargetGuidance(result) {
  const t = isObj(result.target) ? result.target : null;
  if (t === null) return null;
  if (t.status === 'stale_revision') {
    return '目标 revision 已变化（stale_revision）：旧版本证据未返回、不会偷偷换新版；重新读取目标当前版本（memory_detail/candidates）后以新 targetRevision 取证，不要用旧证据支持新主张。';
  }
  if (t.status === 'stale_view') {
    return '证据分页视图已失效（stale_view）：丢弃旧 offset/viewId，从 offset=0 以同一 targetMemoryId/targetRevision 重读，不要拼接旧页。';
  }
  if (t.status === 'unavailable') {
    return result.evidenceScope === 'linked_only'
      ? '目标绑定证据当前不可用（权限/scope/控制/资格或目标失效，细节不披露）：linked_only 不回退本地/mixed 原文，本次无目标证据返回；不要拼造 eventRef、不要换 ID 轮询，合法证据不足时如实结束或待确认。'
      : '目标绑定证据当前不可用（权限/scope/控制/资格或目标失效，细节不披露）：本次仅本地证据，当前提问不是旧事实支持；不要拼造 eventRef、不要换 ID 轮询，合法证据不足时如实结束或待确认。';
  }
  if (t.status === 'no_linked_evidence') {
    return '目标当前版本无合法绑定真人证据（linkedTotal=0）：当前提问不表示目标来源已读到；不要把 memory_detail 摘要当 quote，证据不足时如实说明。';
  }
  if (t.status === 'linked_available' && t.linkedReturned === 0) {
    return '目标有合法绑定证据但本页未展示（linkedReturned=0）：按 nextOffset 继续分页取 linkedToTarget 项，不要把当前页当目标无证据。';
  }
  if (result.viewStatus === 'unbound_legacy') {
    return '本次分页无视图一致性保证（unbound_legacy）：提交仍以目标精确 revision/证据校验为准，版本变化时从 offset=0 重读。';
  }
  return null;
}

/**
 * HF15-01 详情安全普通投影：无 scoped proof（旧 Core/热切换/缺 proof）
 * 时只保留可可靠识别的普通显式读字段；治理字段（sources 计数/映射、
 * observationState、versionStates 声明、独立证据计数）一律剥离且计数
 * 置 null（unavailable，不伪装 0）。待核验等 governanceOnly 对象整体
 * unavailable，不泄露正文/scope/主题。
 */
function projectSafeDetailResult(result, memoryId) {
  if (!isObj(result)) return { memoryId, state: 'unavailable', viewStatus: 'unavailable', governanceStatus: 'unavailable' };
  if (result.state === 'unavailable' || result.governanceOnly === true
    || ['pending_verification', 'insufficient_support', 'invalidated'].includes(result.observationState)) {
    return { memoryId: result.memoryId ?? memoryId, state: 'unavailable',
      viewStatus: 'unavailable', governanceStatus: 'unavailable' };
  }
  const out = pick(result, [
    'memoryId', 'scope', 'scopeId', 'kind', 'subjectKey', 'text', 'keywords',
    'status', 'pinned', 'autoRecall', 'revision', 'validFromMs', 'validToMs',
    'viewId', 'viewStatus', 'staleViewId', 'restart', 'message', 'consistency',
    'truncated', 'textTotalChars', 'textOffset', 'textHasMore', 'nextTextOffset',
    'eligible',
  ]);
  out.sources = [];
  out.sourcesTotal = null;
  out.sourcesReturned = null;
  out.sourcesHasMore = null;
  out.nextSourceOffset = null;
  out.observationState = null;
  out.governanceOnly = false;
  out.versionStates = [];
  out.versionStatesTotal = null;
  out.versionStatesReturned = null;
  out.versionHasMore = null;
  out.nextVersionOffset = null;
  out.governanceStatus = 'unavailable';
  return out;
}

export function buildTools(deps) {
  const { config, client, collector, state, logger, evidence } = deps;
  // HF23 R01：与 index/CoreClient/Collector/UsageObserver 共用
  // 同一生命周期。deps.operationGuard 由 index 传入；缺省直接
  // 消费同一 state 的 operationGate/canStartOperation（旧形状
  // 防御性兼容）。实时判定，不缓存 enabled 布尔。
  const operationGate = () => operationGateOf(deps.operationGuard ?? state);
  /**
   * 全部工具 Core 请求的统一发送前复查：已过授权/能力协商/
   * 事件取证等 await 的旧调用，在真正准备发请求时仍须过 gate；
   * CoreClient 最终发送点再查一次（双层同一 gate）。拒绝抛
   * 本地 terminal 生命周期错误（committed:false），由 failure()
   * /各调用方如实结构化返回，绝不开始最终写入。纯 GET /health
   * 诊断走 client.health 白名单，不经此处。
   */
  async function guardedCall(method, path, opts = {}) {
    const gate = operationGate();
    if (!gate.ok) throw lifecycleRejection(gate.reason);
    return client.call(method, path, opts);
  }

  /**
   * R20：反馈有界重试。成功 = accepted 且 ledgerPersisted 不为 false；
   * 同一 body（含固定 observedAtMs）重试，Core 状态机 CAS 保证幂等、
   * 不产生重复副作用。不可重试的业务拒绝只记录不重试；最终失败留
   * warn + evidence，不得空 catch 静默丢失。不阻塞工具结果。
   */
  async function sendFeedbackWithRetry(body) {
    const delays = [200, 600, 1500];
    let lastReason = 'unknown';
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        const res = await guardedCall('POST', '/v1/context/feedback', { body });
        if (res && res.accepted === true && res.ledgerPersisted !== false) return true;
        lastReason = res?.ledgerReason ?? res?.reason ?? 'not_accepted';
        // Hotfix2 R24/R25：仅明确 retryable 才重试；业务拒绝（plan_not_found 等）不 futile 重试。
        if (res && res.retryable !== true) break;
      } catch (err) {
        lastReason = err?.code ?? 'request_failed';
        if (err && err.retryable === false) break;
      }
      if (attempt < delays.length) {
        await new Promise((resolve) => {
          const t = setTimeout(resolve, delays[attempt]);
          if (typeof t.unref === 'function') t.unref();
        });
      }
    }
    logger.warn('feedback_failed', { planId: body.planId, reason: lastReason });
    evidence?.record('feedback_failed', { planId: body.planId, reason: lastReason });
    return false;
  }
  const prefix = config.toolNamePrefix;
  const name = (n) => modelToolName(n, prefix);
  // F01：描述在 buildTools（初始化/重载）时一次确定，普通请求不读文件、不重注册。
  const selectableDescriptions = selectableToolDescriptions(config);

  // HF10-01 linked_current 有效能力协商：只有 Core 明确回
  // linkedTargetEvidenceReadyV1=true + reason=ready + 旧 bool=true +
  // enabled 未关闭才发新模式。HF9 原版仅有（可能错误的）bool=true、
  // 缺 readiness、协商失败一律走旧请求，不按工具/Core 版本猜绑定。
  // HF10 共用能力缓存：linked readiness 与 relatedMaintenanceCallerV1
  // 同一次协商，不增加每轮请求。
  //
  // HF11-04 热回滚兼容：能力缓存绑定 coreUrl/dbId/restoreEpoch/
  // sourceId + 协商响应 proof 的 instanceId（旧 Core 无 proof 时
  // instanceId=null，属未知而非假 true）。TTL 只是性能缓存、不是
  // 权限凭据：治理 meta 是否可信只看当前响应 caller-gate proof。
  // 失效触发：本地身份键变化（重连对账/restore/重注册/绑定 source
  // 变化经 state/collector 身份反映）、响应 instance 与缓存绑定不
  // 一致、明确不支持（未知新字段）、search/recall/evidence 错误。
  // 并发同身份协商合并为一次请求；迟到旧代结果（协商期间已失效或
  // 身份变化）不覆盖新代缓存，有界重协商一次后未知降级。未知/协商
  // 失败不缓存、不发新字段。不增加每工具 health/status/能力请求。
  const CAPS_TTL_MS = 60_000;
  let capsCache = null; // {key, caps, expiresAtMs, instanceId}
  let capsInflight = null; // {key, gen, promise}
  let capsGen = 0;
  function capsIdentityKey() {
    const ident = state.coreIdentity ?? {};
    return `${config.coreUrl ?? ''}|${ident.dbId ?? ''}|${ident.restoreEpoch ?? ''}|${state.sourceId ?? ''}`;
  }
  function invalidateCapabilities() {
    capsGen += 1;
    capsCache = null;
    capsInflight = null;
  }
  /**
   * per-call 同响应 proof：经 client.call(withMeta) 取本响应 metadata；
   * 旧注入 client 不识 withMeta、只回 data 时 meta=null=无 proof
   * （fail-closed 抑制，不冒充）。
   */
  async function callWithMeta(method, path, opts = {}) {
    const result = await guardedCall(method, path, { ...opts, withMeta: true });
    if (isObj(result) && 'data' in result && 'meta' in result
      && (result.meta === null || isObj(result.meta))) {
      return result;
    }
    return { data: result, meta: null };
  }
  /** 当前响应 instance 与缓存绑定不一致（含旧无 proof -> 新实例）即失效。 */
  function noteResponseMeta(meta) {
    if (meta !== null && typeof meta?.instanceId === 'string' && meta.instanceId.length > 0
      && capsCache !== null && capsCache.instanceId !== meta.instanceId) {
      invalidateCapabilities();
    }
  }
  /** 本响应确经服务端 caller gate：marker + instance 同时存在。 */
  function hasCallerProof(meta) {
    return hasGateProof(meta, 'callerGate', CALLER_GATE_MARKER);
  }
  /**
   * HF15-01 同响应 proof 统一判定：marker 正确 + instance 存在，且与
   * 能力协商绑定的实例一致（缓存未绑定 instance 时只要求本响应自带
   * instance；协商实例已知而本响应换实例 = 热切换，proof 不成立）。
   * capabilities 本身不是授权证明，上一请求 proof/缓存值不冒充本次。
   */
  function hasGateProof(meta, field, marker, expectedInstanceId) {
    if (meta === null || meta?.[field] !== marker) return false;
    if (typeof meta?.instanceId !== 'string' || meta.instanceId.length === 0) return false;
    const expected = expectedInstanceId !== undefined
      ? expectedInstanceId : (capsCache?.instanceId ?? null);
    return expected === null || expected === meta.instanceId;
  }
  function hasScopedProof(meta, expectedInstanceId) {
    return hasGateProof(meta, 'scopedGovernance', SCOPED_GOVERNANCE_MARKER, expectedInstanceId);
  }
  function hasLinkedProof(meta, expectedInstanceId) {
    return hasGateProof(meta, 'linkedGate', LINKED_GATE_MARKER, expectedInstanceId);
  }
  /**
   * 精确未知字段判定：仅 INVALID_INPUT 且消息明确点名该字段为未知
   * 字段时成立；泛化 4xx/401/参数值错误/未知其他字段一律不算兼容
   * 错误（原错返回、不重试、不换 ownerToken）。
   */
  function isUnknownFieldError(err, field) {
    if (err?.code !== 'INVALID_INPUT' || typeof err?.message !== 'string') return false;
    const msg = err.message;
    return msg.includes(`未知字段 ${field}`)
      || msg.includes(`未知字段：${field}`)
      || msg.includes(`未知字段:${field}`)
      || new RegExp(`unknown field[: ]+${field}\\b`, 'i').test(msg);
  }
  async function fetchCapabilities(signal) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const key = capsIdentityKey();
      const now = Date.now();
      if (capsCache !== null && capsCache.key === key && now < capsCache.expiresAtMs) {
        // 已知运行实例提示与绑定不一致：实例已换，旧缓存失效重协商。
        const hint = client.connection?.instanceId ?? collector.coreInstanceId ?? null;
        if (hint === null || capsCache.instanceId === null || hint === capsCache.instanceId) {
          return capsCache.caps;
        }
        invalidateCapabilities();
        continue;
      }
      if (capsInflight !== null && capsInflight.key === key && capsInflight.gen === capsGen) {
        const joined = await capsInflight.promise;
        if (joined !== undefined) return joined;
        continue; // 迟到旧代被丢弃：有界重协商
      }
      const gen = capsGen;
      const promise = (async () => {
        let caps;
        let meta = null;
        try {
          ({ data: caps, meta } = await callWithMeta(
            'GET', '/v1/memory/capabilities', { signal }));
        } catch {
          return null; // 协商失败/未知不缓存假 true
        }
        // 协商期间已失效或本地身份变化：迟到旧代不覆盖新代缓存。
        if (gen !== capsGen || capsIdentityKey() !== key) return undefined;
        capsCache = {
          key,
          caps,
          expiresAtMs: Date.now() + CAPS_TTL_MS,
          instanceId: typeof meta?.instanceId === 'string' && meta.instanceId.length > 0
            ? meta.instanceId : null,
        };
        return caps;
      })();
      capsInflight = { key, gen, promise };
      try {
        const result = await promise;
        if (result !== undefined) return result;
      } finally {
        if (capsInflight?.promise === promise) capsInflight = null;
      }
    }
    return null; // 身份持续变化：未知降级，不发新字段
  }
  async function linkedTargetReadiness(signal) {
    const caps = await fetchCapabilities(signal);
    if (caps === null) return { ready: false, reason: 'unreachable', paging: false, linkedOnly: false };
    // HF14-05：viewId/evidenceScope 只在 Core 明确声明时发送；缺字段的
    // 旧 Core 不发新字段，续读明确 unbound，不冒充绑定快照。
    const paging = isObj(caps) && caps.evidenceViewPagingV1 === true;
    const linkedOnly = isObj(caps) && caps.evidenceLinkedOnlyV1 === true;
    let readiness;
    if (isObj(caps) && (caps.enabled === false
      || (caps.linkedTargetEvidenceReadyV1 === false
        && caps.linkedTargetEvidenceReasonV1 === 'disabled'
        && caps.linkedTargetEvidenceV1 === false))) {
      readiness = { ready: false, reason: 'disabled' };
    } else if (caps.linkedTargetEvidenceReadyV1 === true
      && caps.linkedTargetEvidenceReasonV1 === 'ready'
      && caps.linkedTargetEvidenceV1 === true) {
      readiness = { ready: true, reason: 'ready' };
    } else if (caps.linkedTargetEvidenceReadyV1 === false
      && caps.linkedTargetEvidenceReasonV1 === 'binding_required'
      && caps.linkedTargetEvidenceV1 === false) {
      readiness = { ready: false, reason: 'binding_required' };
    } else {
      // 缺字段/HF9 仅 bool/字段不一致：有效性未知，安全回退旧路径。
      readiness = { ready: false, reason: 'unsupported' };
    }
    return { ...readiness, paging, linkedOnly };
  }

  /** 统一的执行包装：解析会话上下文、调用 Core、映射结果、记录证据。 */
  /**
   * 统一的执行包装：解析会话上下文、调用 Core、映射结果、记录证据。
   * @param {(data:unknown)=>Record<string,unknown>} [evidenceOf] 工具特定证据字段（仅成功路径）
   */
  async function run(toolName, exec, fn, evidenceOf) {
    const ctx = resolveCallContext(exec, collector);
    const started = Date.now();
    try {
      let data = await fn(ctx);
      // HF26 S3：relatedMaintenance 执行路径衔接——在 execute 层按
      // exec.agent 真实可见集生成一次 load 缺项建议后送入统一 render
      // 投影；无治理提示时不查询可见集。runtime 未提供/查询失败时
      // capability=null，保守无建议（不宣称已载）。
      const innerData = (isObj(data) && typeof data.ok === 'boolean'
        && typeof data.status === 'string' && isObj(data.data)) ? data.data : data;
      if (hasRelatedMaintenance(innerData)) {
        let capability = null;
        try {
          capability = deps.runtime?.agentTools?.(exec?.agent) ?? null;
        } catch { capability = null; }
        const attached = attachRelatedMaintenancePrepare(innerData, capability, prefix);
        data = attached === innerData ? data
          : (innerData === data ? attached : { ...data, data: attached });
      }
      // 工具内部已经给出完整结果信封（例如授权拒绝）时原样返回，不再二次包装。
      if (
        data !== null &&
        typeof data === 'object' &&
        typeof data.ok === 'boolean' &&
        typeof data.status === 'string' &&
        typeof data.message === 'string'
      ) {
        const summary = summarizeResult(data.data);
        evidence?.record('tool_call', {
          tool: toolName,
          registeredName: name(toolName),
          conversationId: ctx.conversationId,
          degraded: ctx.degraded,
          via: ctx.via,
          ok: data.ok,
          status: data.status,
          resultChars: resultCharsOf(data.data),
          resultIds: summary.ids,
          resultIdCount: summary.idCount,
          resultItems: summary.items,
          latencyMs: Date.now() - started,
        });
        logger.info('tool_result', { tool: toolName, status: data.status, degraded: ctx.degraded });
        return data;
      }
      const summary = summarizeResult(data);
      evidence?.record('tool_call', {
        tool: toolName,
        registeredName: name(toolName),
        conversationId: ctx.conversationId,
        degraded: ctx.degraded,
        via: ctx.via,
        ok: true,
        status: 'ok',
        resultChars: resultCharsOf(data),
        resultIds: summary.ids,
        ...(typeof evidenceOf === 'function' ? evidenceOf(data) : {}),
        resultIdCount: summary.idCount,
        resultItems: summary.items,
        latencyMs: Date.now() - started,
      });
      logger.info('tool_ok', { tool: toolName, degraded: ctx.degraded, latencyMs: Date.now() - started });
      return { ok: true, status: 'ok', message: '', data: data ?? {} };
    } catch (err) {
      evidence?.record('tool_call', {
        tool: toolName,
        registeredName: name(toolName),
        conversationId: ctx.conversationId,
        degraded: ctx.degraded,
        via: ctx.via,
        ok: false,
        status: 'error',
        code: err?.code ?? 'unknown',
        resultChars: 0,
        resultIds: [],
        resultIdCount: 0,
        resultItems: 0,
        latencyMs: Date.now() - started,
      });
      logger.warn('tool_failed', { tool: toolName, code: err?.code ?? 'unknown' });
      return failure(err, { degraded: ctx.degraded });
    }
  }

  /** 本次更新涉及的字段（用于证据可读性）。 */
  function fieldKeysOf(args) {
    const keys = [];
    for (const k of ['title', 'goal', 'state', 'progressConfirmed', 'progressUncertain', 'progressRemaining', 'pendingNextStep', 'pendingBlocking']) {
      if (args[k] !== undefined) keys.push(k);
    }
    return keys;
  }

  function tool(definition) {
    const sanitized = sanitizeDescriptions(definition);
    return {
      ...sanitized,
      // 模型可见注册名（句点 → 下划线）；definition.name 作为内部逻辑标识保留在逻辑名常量中。
      name: name(definition.name),
      output: {
        schema: OUTPUT_SCHEMA,
        render: (args, value) => (definition.structuredRender === true
          ? renderStructuredResult(args, value, definition.renderCapChars ?? Math.max(config.toolRenderMaxChars, 4000), prefix)
          : renderResult(args, value, config.toolRenderMaxChars, prefix)),
      },
      timeoutMs: config.toolTimeoutMs,
    };
  }

  // HF10-02 relatedMaintenanceCallerV1 协商（共用上方能力缓存）：
  // 只有 Core 明确宣告该字段才发送内部 callerContext；旧 Core 缺
  // 字段/协商失败一律不发，并抑制未核验的非 global 治理 meta。
  async function relatedCallerSupported(signal) {
    // 本地协作/归纳关闭时不触发协商（旧工具路径不变），回执 meta 仍
    // 按未核验口径抑制非 global 部分。
    if (config.observationEnabled !== true || config.collaborativeEnabled !== true) return false;
    const caps = await fetchCapabilities(signal);
    if (caps === null) return false;
    return isObj(caps) && caps.enabled !== false
      && caps.relatedMaintenanceV1 === true
      && caps.relatedMaintenanceCallerV1 === true;
  }

  /**
   * HF14-02/HF15-02 共同身份门禁：先判全局持久身份
   * （stateUnavailable/identityReady=false/sourceId 缺失一律拒绝，
   * 未见过会话不能绕过，capabilities GET 不作写预热），再判会话
   * 身份与同步状态；正常首次根合法 sourceId、无 conversations
   * 记录不误杀。回执结构化简短，不暴露原件路径/凭据，不自动
   * 创建 sourceId。requireConversation=false 用于不依赖具体会话
   * 但依赖可信身份的治理/证据入口。
   */
  function stateIdentityReady() {
    // HF23：持久身份可读且本实例仍可开始操作（同一 gate）。
    return state?.stateUnavailable !== true
      && state?.identityReady !== false
      && typeof state?.sourceId === 'string' && state.sourceId.length > 0
      && operationGate().ok === true;
  }
  /** HF23 生命周期拒绝回执（与 identityGateError 共用形状）。 */
  function lifecycleGateError(controlLabel) {
    const gate = operationGate();
    if (gate.ok) return null;
    return localError({
      status: gate.reason, type: 'unavailable', code: gate.reason,
      message: gate.reason === 'state_finalized'
        ? `适配器实例已最终终止，未执行${controlLabel}（零写入、零身份请求）；普通聊天与健康诊断不受影响。`
        : `适配器实例已失去状态目录所有权，未执行${controlLabel}（零写入、零身份请求）；普通聊天与健康诊断不受影响。`,
      context: { reason: gate.reason, committed: false },
      nextStep: '使用当前新实例重试；不要用旧工具句柄继续操作。',
      terminal: true,
      legacy: { reason: gate.reason, committed: false },
    });
  }
  function identityGateError(ctx, controlLabel, opts = {}) {
    // HF23：先判同一生命周期 gate（失权/finalize 零写入拒绝），
    // 再判持久身份与会话同步；业务授权判断保持原样不被取代。
    const lifecycleError = lifecycleGateError(controlLabel);
    if (lifecycleError !== null) return lifecycleError;
    if (!stateIdentityReady()) {
      return localError({
        status: 'state_identity_unavailable', type: 'unavailable',
        code: 'state_identity_unavailable',
        message: `适配器持久身份不可用（状态损坏/未来版本/恢复待处理），未执行${controlLabel}（零写入、零身份请求）；普通聊天与健康诊断不受影响。`,
        context: { reason: 'state_identity_unavailable', committed: false, recoveryRequired: true },
        nextStep: '等待兼容版本或由所有者按既有恢复手段处理状态后重启；不要改走其他工具绕过。',
        terminal: true,
        legacy: { reason: 'state_identity_unavailable', committed: false },
      });
    }
    if (opts.requireConversation === false) return null;
    const known = ctx.conversationId !== null
      && typeof state?.conversations === 'function'
      && state.conversations().some(([id]) => id === ctx.conversationId);
    const gate = decideIdentityGate({
      degraded: ctx.degraded,
      conversationId: ctx.conversationId,
      known,
      syncInvalid: known && typeof state?.syncStateValid === 'function'
        && !state.syncStateValid(ctx.conversationId),
      stateUnavailable: state?.stateUnavailable === true,
      identityReady: state?.identityReady,
    });
    if (gate.allowed) return null;
    const sync = gate.reason === 'session_sync_invalid_resync_required';
    return localError({
      status: sync ? 'resync_required' : 'degraded_session_identity',
      type: 'permission_denied', code: gate.reason,
      message: sync
        ? `当前会话同步状态已失效，未执行${controlLabel}（零写入）；请等待重新对账后在同一会话重试。`
        : `缺少可信会话身份，未执行${controlLabel}（零写入）；请在真实会话中由用户当轮明确授权后重试，或由所有者 CLI 执行。`,
      context: { reason: gate.reason, committed: false },
      nextStep: sync
        ? '等待重新对账完成后再重试，不要用旧代次状态强写。'
        : '在真实会话中重试；不要改走其他工具绕过身份门禁。',
      retryable: sync, terminal: !sync,
      legacy: { reason: gate.reason, committed: false },
    });
  }
  /**
   * HF16-01 显式目标核验（revise/forget 共用）：只从 Core 真实
   * detail 读，模型自报描述不参与授权。结果三分支，目标资格
   * 未知绝不当 ordinary（HF15 解析失败返回 null、保留普通授权
   * 是详情超时误写受保护对象的根因）：
   * - verified：id 与请求精确一致、authority 为已知枚举
   *   （user_confirmed/inferred，null/未知不放行）、scope/规范
   *   scopeId 与申请一致、正整数 revision 与 expectedRevision
   *   一致、restoreEpoch 与可信身份一致（已知时）、响应 proof 与
   *   实例成立；授权描述分层（HF19）：identityDescriptors 只含
   *   明确 subject，referenceDescriptors 只含完整旧正文（关键词
   *   只发现不授权），claim object/entity/aspect 与
   *   拟写新值一律不参与授权。
   * - unavailable：网络/超时、缺必要字段、缺 proof、权限或未知
   *   authority——调用方零写返回 target_verification_unavailable。
   * - conflict：id/scope/revision/epoch 明确不匹配——提示重读
   *   目标，不自动重试、不转另一条写路径。
   * 普通显式 detail 展示的旧版兼容不在此收紧（memory_detail
   * 工具原样）；用于授权的内部读取要求更高。
   */
  async function resolveMemoryTarget(ctx, signal, targetId, expected = {}) {
    const unavailable = (reason) => ({ status: 'unavailable', reason });
    const conflict = (reason) => ({ status: 'conflict', reason });
    const canonicalScopeId = (scope, scopeId) => {
      if (scope !== 'conversation' || typeof scopeId !== 'string') return scopeId;
      try {
        const parsed = JSON.parse(scopeId);
        return Array.isArray(parsed) && parsed.length === 2
          && parsed.every((v) => typeof v === 'string' && v.length > 0)
          ? JSON.stringify(parsed) : scopeId;
      } catch { return scopeId; }
    };
    try {
      const gov = await governanceContext(ctx, signal, 'scoped');
      if (expected.scope !== 'global' && !gov.scopedReady) {
        return unavailable('scoped_governance_not_ready');
      }
      if (expected.scope !== 'global' && !gov.trustedCaller) {
        return unavailable('caller_unavailable');
      }
      const body = { memoryId: String(targetId) };
      if (gov.scopedProtocol && gov.callerContext !== null) body.callerContext = gov.callerContext;
      let result; let proofOk; let instanceId;
      try {
        ({ data: result, proofOk, instanceId } = await governedCall(
          gov, 'POST', '/v1/memory/detail', { body, signal }));
      } catch {
        return unavailable('detail_unavailable');
      }
      if (!proofOk || typeof instanceId !== 'string' || instanceId.length === 0) {
        return unavailable('missing_proof');
      }
      if (gov.instanceId !== null && gov.instanceId !== instanceId) {
        return conflict('instance_mismatch');
      }
      if (!isObj(result)) return unavailable('detail_unavailable');
      if (result.state === 'unavailable' || result.viewStatus === 'unavailable'
        || result.viewStatus === 'stale' || result.governanceOnly === true) {
        return unavailable('target_unavailable');
      }
      const id = result.memoryId ?? result.id;
      if (typeof id !== 'string' || id.length === 0) return unavailable('missing_id');
      if (id !== String(targetId)) return conflict('id_mismatch');
      if (!['user_confirmed', 'inferred'].includes(result.authority)) {
        return unavailable('unknown_authority');
      }
      if (!['global', 'project', 'conversation'].includes(result.scope)
        || typeof result.scopeId !== 'string' || result.scopeId.length === 0
        || (result.scope === 'global') !== (result.scopeId === '*')) {
        return unavailable('missing_scope');
      }
      if (expected.scope !== undefined && result.scope !== expected.scope) {
        return conflict('target_scope_mismatch');
      }
      if (expected.scopeId !== undefined
        && canonicalScopeId(result.scope, result.scopeId)
          !== canonicalScopeId(expected.scope, expected.scopeId)) {
        return conflict('target_scope_mismatch');
      }
      if (!Number.isSafeInteger(result.revision) || result.revision < 1) {
        return unavailable('missing_revision');
      }
      if (Number.isSafeInteger(expected.expectedRevision)
        && result.revision !== expected.expectedRevision) {
        return conflict('version_stale');
      }
      if (typeof result.subjectKey !== 'string' || result.subjectKey.length === 0) {
        return unavailable('missing_subject_key');
      }
      if (typeof result.text !== 'string') return unavailable('target_unavailable');
      // HF18 实际 patch 前态：缺字段不按「不变」处理。
      if (typeof result.pinned !== 'boolean'
        || typeof result.autoRecall !== 'boolean'
        || !Array.isArray(result.keywords)
        || !result.keywords.every((k) => typeof k === 'string')
        || !(result.validFromMs === null || Number.isSafeInteger(result.validFromMs))
        || !(result.validToMs === null || Number.isSafeInteger(result.validToMs))
        || typeof result.kind !== 'string' || result.kind.length === 0) {
        return unavailable('missing_pre_state');
      }
      if (typeof result.status !== 'string' || result.status.length === 0) {
        return unavailable('missing_status');
      }
      if (typeof result.restoreEpoch !== 'string' || result.restoreEpoch.length === 0) {
        return unavailable('missing_epoch');
      }
      const knownEpoch = typeof state.coreIdentity?.restoreEpoch === 'string'
        && state.coreIdentity.restoreEpoch.length > 0
        ? state.coreIdentity.restoreEpoch : null;
      if (knownEpoch !== null && result.restoreEpoch !== knownEpoch) {
        return conflict('epoch_mismatch');
      }
      const identityDescriptors = [result.subjectKey];
      // HF19：关键词只作发现，永不作授权描述符；完整旧正文
      // 是唯一 reference 凭据（strictTextEquals 整条比较）。
      const referenceDescriptors = [result.text];
      return {
        status: 'verified',
        id,
        scope: result.scope,
        scopeId: canonicalScopeId(result.scope, result.scopeId),
        revision: result.revision,
        authority: result.authority,
        subjectKey: result.subjectKey,
        text: result.text,
        identityDescriptors,
        referenceDescriptors,
        keywords: result.keywords,
        pinned: result.pinned,
        autoRecall: result.autoRecall,
        validFromMs: result.validFromMs,
        validToMs: result.validToMs,
        kind: result.kind,
        status: result.status,
        factClaim: isObj(result.factClaim) ? result.factClaim : null,
        epoch: result.restoreEpoch,
        instanceId,
        protected: result.authority === 'user_confirmed',
      };
    } catch {
      return unavailable('detail_unavailable');
    }
  }
  /**
   * HF19 严格目标证明（施工单 §2.2/§4）：identity-resolve
   * 只消费严格模式结果生成 grant。请求在现有字段外加
   * mode:'strict'；严格响应须含 strict:true、status、
   * candidateCount、target{id,scope,scopeId,revision,
   * authority,subjectKey}、matchKind exact_subject/
   * exact_text/null，且 capabilities.identityResolveV1
   * .strict===true 才可用。无 strict 能力时弱 unique 不得
   * 授权、不 fallback 弱模式：仅完整 ID，或 exact subject
   * + 真人单 scope（scopeHint）+ detail 核验可走 v1；
   * 其余结构化拒绝并引导精确身份/升级。
   * HF20 S2：凡经 strict any 查询（exact subject ∪ exact
   * full text 并集）得到的 proof 恒带 bindingMode——matchKind
   * 只描述命中原因、不决定复核谓词；即使有 scopeHint 且命中
   * exact_subject 也不置 null（有范围不等于不存在另一类
   * 候选）。调用方升级 targetAuthorization v2 +
   * bindingCondition，Core 事务内按同一 any 并集复核。
   * proof 解析要求 strict + bindingAssertionV2 +
   * bindingAssertionSameSetV2 三能力齐全；旧 Core 缺任一
   * （含 HF19 只有 bindingAssertionV2）明确 unavailable
   * 零写拒绝，不降 v1/legacy/弱模式。仅完全精确稳定 ID
   * （真人槽即完整 ID、从一开始独立证明、不读 any 集合）
   * 保留 bindingMode=null 快路径。
   * proof 以 proofKeyForGrant（完整槽+scopeHint+动作单元）
   * 为键，并与 verified 目标全字段核对。只解析与本次实际
   * 目标严格匹配的 grant 槽，不为无关 grant 发查询。
   * HF26 S2：semantic_time grant 经 identityResolveV1
   * .semanticTime + bindingAssertionSemanticTimeV1 双能力
   * 走语义候选并集（同谓词/旧值 ∪ 同 subjectKey，subjectKey
   * 取已核验 detail 非模型 args），proof 携完整类型化
   * bindingCondition 供 Core 事务同集复查；旧 Core 缺能力
   * 时派生槽明确 unavailable（保守确认），真人明说明词槽
   * 回退既有 exact 路径；语义并集 ambiguous/not_found
   * 不回退 exact。
   */
  async function resolveSlotProofs(ctx, signal, grants, verified) {
    const proofs = {};
    const verifiedId = verified.id;
    const matchTarget = {
      id: verified.id, subjectKey: verified.subjectKey, text: verified.text,
      identityDescriptors: verified.identityDescriptors,
    };
    let gov = null;
    let strictAvailable = false;
    let bindingAssertionV2 = false;
    let bindingAssertionSameSetV2 = false;
    let semanticBindingAvailable = false;
    const strictCache = new Map();
    const canonicalScopeId = (scope, scopeId) => {
      if (scope !== 'conversation' || typeof scopeId !== 'string') return scopeId;
      try {
        const parsed = JSON.parse(scopeId);
        return Array.isArray(parsed) && parsed.length === 2
          && parsed.every((v) => typeof v === 'string' && v.length > 0)
          ? JSON.stringify(parsed) : scopeId;
      } catch { return scopeId; }
    };
    for (const grant of grants) {
      if (grant.negated) continue;
      const key = proofKeyForGrant(grant);
      const kind = slotMatchesTarget(grant.slot, matchTarget, grant);
      const base = { slot: grant.slot, scopeHint: grant.scopeHint ?? null };
      if (kind === 'id') {
        proofs[key] = {
          ...base, status: 'unique', targetId: verifiedId, matchKind: 'id',
          scope: verified.scope, scopeId: verified.scopeId,
          revision: verified.revision, authority: verified.authority,
          subjectKey: verified.subjectKey, restoreEpoch: verified.epoch,
          instanceId: verified.instanceId, bindingMode: null,
        };
        continue;
      }
      if (kind === null) {
        // 本地严格匹配不成立（关键词/片段/错主体）：不发查询，
        // 不以弱模式发现结果生成授权。
        proofs[key] = { ...base, status: 'not_found', reason: 'strict_local_mismatch' };
        continue;
      }
      try {
        if (gov === null) {
          gov = await governanceContext(ctx, signal, 'scoped');
          const cap = isObj(gov.caps) ? gov.caps.identityResolveV1 : null;
          strictAvailable = isObj(cap) && cap.protocolVersion === 1
            && cap.path === '/v1/memory/identity-resolve/v1'
            && cap.globalReady === true && cap.strict === true;
          bindingAssertionV2 = isObj(gov.caps)
            && isObj(gov.caps.governanceWriteV1)
            && gov.caps.governanceWriteV1.bindingAssertionV2 === true;
          bindingAssertionSameSetV2 = isObj(gov.caps)
            && isObj(gov.caps.governanceWriteV1)
            && gov.caps.governanceWriteV1.bindingAssertionSameSetV2 === true;
          semanticBindingAvailable = strictAvailable
            && isObj(cap) && cap.semanticTime === true
            && isObj(gov.caps) && isObj(gov.caps.governanceWriteV1)
            && gov.caps.governanceWriteV1.bindingAssertionSemanticTimeV1 === true;
        }
        if (!strictAvailable || !bindingAssertionV2
          || !bindingAssertionSameSetV2) {
          // HF20 S2：依赖集合唯一性的 proof 须三能力齐全才解析；
          // 旧 Core（含无 strict 的 HF16–18、只有 V2 的 HF19）
          // 一律 unavailable 零写。删除旧「exact subject +
          // scopeHint 字符串」v1 回退：仅凭 scopeHint/模型选择
          // 不能证明不存在另一类候选，不是独立证明。
          proofs[key] = {
            ...base, status: 'unavailable',
            reason: strictAvailable
              ? 'binding_assertion_unavailable'
              : 'strict_identity_unavailable',
          };
          continue;
        }
        // HF26 S2 语义路由：能力缺失时仅明说明词槽回退 exact，
        // 派生槽 unavailable；能力齐全时语义并集结果为终判。
        let routeKind = kind;
        if (kind === 'semantic_time' && !semanticBindingAvailable) {
          const exactKind = grant.semanticCorrection?.explicitSlot === true
            ? slotMatchesTarget(grant.slot, matchTarget) : null;
          if (exactKind === 'exact_subject' || exactKind === 'exact_text') {
            routeKind = exactKind;
          } else {
            proofs[key] = {
              ...base, status: 'unavailable',
              reason: 'semantic_binding_unavailable',
            };
            continue;
          }
        }
        const semantic = routeKind === 'semantic_time'
          ? {
            subject: 'self',
            predicate: grant.semanticCorrection.predicate,
            oldMinutes: grant.semanticCorrection.oldMinutes,
            subjectKey: verified.subjectKey,
          } : null;
        // exact subject 凭据以 verified subjectKey 原样查询：
        // 真人槽「我的起床时间」本地已证明为所有格+完整名称，
        // strict/binding 只消费规范化后的完整精确名称（proof
        // 键仍绑定真人完整槽原文+scopeHint+动作单元）。
        const querySlot = routeKind === 'exact_subject' ? verified.subjectKey : grant.slot;
        const cacheKey = semantic !== null
          ? `semantic\0${semantic.predicate}\0${semantic.oldMinutes}`
            + `\0${semantic.subjectKey}\0${grant.scopeHint ?? ''}`
          : `${querySlot}\0${grant.scopeHint ?? ''}`;
        let data = strictCache.get(cacheKey);
        if (data === undefined) {
          const body = { protocolVersion: 1, slot: querySlot, mode: 'strict' };
          if (semantic !== null) body.semantic = semantic;
          if (grant.scopeHint) body.scopeHint = grant.scopeHint;
          if (gov.callerContext !== null) body.callerContext = gov.callerContext;
          const result = await governedCall(
            gov, 'POST', '/v1/memory/identity-resolve/v1', { body, signal });
          data = (!result.proofOk
            || typeof result.instanceId !== 'string' || result.instanceId.length === 0
            || (gov.instanceId !== null && gov.instanceId !== result.instanceId)
            || result.instanceId !== verified.instanceId
            || !isObj(result.data) || result.data.strict !== true
            || !['unique', 'ambiguous', 'not_found', 'unavailable']
              .includes(result.data.status)
            || !Number.isSafeInteger(result.data.candidateCount)
            || !(semantic !== null
              ? [null, 'semantic_time'] : [null, 'exact_subject', 'exact_text'])
              .includes(result.data.matchKind ?? null))
            ? { status: 'unavailable', reason: 'strict_identity_proof_missing' }
            : { ...result.data, instanceId: result.instanceId };
          strictCache.set(cacheKey, data);
        }
        if (data.status !== 'unique') {
          proofs[key] = {
            ...base, status: data.status,
            candidateCount: data.candidateCount ?? null,
            reason: data.reason ?? null, strict: true,
          };
          continue;
        }
        const t = data.target;
        const targetId = isObj(t) ? (t.id ?? t.memoryId) : null;
        if (!isObj(t) || typeof targetId !== 'string'
          || typeof t.scope !== 'string' || typeof t.scopeId !== 'string'
          || !Number.isSafeInteger(t.revision)
          || typeof t.authority !== 'string'
          || typeof t.subjectKey !== 'string'
          || data.candidateCount !== 1
          || !(semantic !== null
            ? ['semantic_time'] : ['exact_subject', 'exact_text'])
            .includes(data.matchKind)) {
          proofs[key] = {
            ...base, status: 'unavailable', reason: 'strict_identity_malformed',
          };
          continue;
        }
        // HF20 S2：strict any proof 恒携 bindingCondition；
        // scopeHint 只收窄可见 scope，不取消断言。HF26 S2
        // 语义 proof 携完整类型化条件（谓词/旧值/同 key）。
        const bindingMode = data.matchKind === 'semantic_time'
          ? 'semantic_time_unique'
          : data.matchKind === 'exact_text'
            ? 'exact_text_unique' : 'exact_subject_unique';
        proofs[key] = {
          ...base, status: 'unique', targetId,
          matchKind: data.matchKind, strict: true,
          scope: t.scope, scopeId: canonicalScopeId(t.scope, t.scopeId),
          revision: t.revision, authority: t.authority,
          subjectKey: t.subjectKey,
          restoreEpoch: typeof t.restoreEpoch === 'string'
            ? t.restoreEpoch : verified.epoch,
          instanceId: data.instanceId, bindingMode,
          ...(querySlot !== grant.slot ? { bindingSlot: querySlot } : {}),
          ...(semantic !== null ? {
            bindingCondition: {
              mode: 'semantic_time_unique',
              slot: grant.slot,
              scopeHint: grant.scopeHint ?? null,
              semantic,
            },
          } : {}),
        };
      } catch {
        proofs[key] = {
          ...base, status: 'unavailable', reason: 'strict_identity_unavailable',
        };
      }
    }
    return {
      proofs, strictAvailable, bindingAssertionV2,
      bindingAssertionSameSetV2, semanticBindingAvailable,
    };
  }
  /**
   * 完整分页读取可见列表（task/project 唯一性，无 state/status/
   * project 过滤，与 Core 事务断言全可见集合同集，含 done/
   * archived）；截断/重复游标/超限/畸形分页 -> null（未核验，
   * unavailable，绝不当唯一）。nextCursor 存在但非字符串是
   * 畸形截断，不得当作列表结束。
   */
  async function fetchCompleteList(signal, path, itemsKey) {
    const items = [];
    const seenCursors = new Set();
    let cursor;
    for (let page = 0; page < 100; page += 1) {
      const query = { limit: 100 };
      if (cursor !== undefined) query.cursor = cursor;
      let result;
      try {
        result = await guardedCall('GET', path, { query, signal });
      } catch {
        return null;
      }
      if (!isObj(result)) return null;
      const pageItems = Array.isArray(result.items) ? result.items
        : Array.isArray(result[itemsKey]) ? result[itemsKey] : null;
      if (pageItems === null || pageItems.some((i) => !isObj(i))) return null;
      items.push(...pageItems);
      if (items.length > 10_000) return null;
      const next = result.nextCursor;
      if (next === undefined || next === null || next === '') return items;
      if (typeof next !== 'string' || pageItems.length === 0) return null;
      cursor = next;
      if (seenCursors.has(cursor)) return null;
      seenCursors.add(cursor);
    }
    return null;
  }
  /**
   * HF21-03 task/project 列表 proof：完整标题/项目名或别名/真实
   * ID + 完整可见列表可靠唯一才生成 proof；关键词/片段不匹配
   * （slotMatchesTarget 已收紧为 exact_subject/id，规范化与 Core
   * bindingSlotEquals 同口径）。同 ID 去重（name 与 alias 同时
   * 命中、重复 alias、分页重复行只计一个候选；同 ID 前态冲突
   * = 畸形列表 unavailable 返回 null）。名称 proof 明确标
   * bindingMode=title/project_name_or_alias 需 Core 写事务内同集
   * 复核，不再 bindingMode=null；真人槽逐字等于某目标 ID 为
   * exact_id 独立快路径（不依赖名称唯一性，另一对象以该 ID
   * 字符串为名不构成歧义），不得由名称解析偷换。proof 键绑定
   * 完整槽+scopeHint+动作单元，与 memory 路径同口径。
   * metaOf(item) -> {revision?, targetStatus} 前态随 proof 携带。
   */
  function listSlotProofs(grants, items, idOf, namesOf, kind, metaOf) {
    const byId = new Map();
    for (const item of items) {
      const id = idOf(item);
      const names = namesOf(item);
      const meta = metaOf(item);
      if (typeof id !== 'string' || id.length === 0
        || !Array.isArray(names) || names.length === 0
        || names.some((n) => typeof n !== 'string' || n.length === 0)
        || !isObj(meta) || typeof meta.targetStatus !== 'string'
        || meta.targetStatus.length === 0
        || (kind === 'task' && !Number.isSafeInteger(meta.revision))
        || (meta.revision !== undefined && !Number.isSafeInteger(meta.revision))) {
        return null; // 畸形行可能隐藏候选：unavailable，不跳过当唯一
      }
      const prev = byId.get(id);
      if (prev === undefined) {
        byId.set(id, { id, names: new Set(names), meta });
      } else {
        if (prev.meta.targetStatus !== meta.targetStatus
          || prev.meta.revision !== meta.revision) return null;
        for (const n of names) prev.names.add(n);
      }
    }
    const deduped = [...byId.values()];
    const proofs = {};
    for (const grant of grants) {
      if (grant.negated) continue;
      const key = proofKeyForGrant(grant);
      if (proofs[key] !== undefined) continue;
      const base = { slot: grant.slot, scopeHint: grant.scopeHint ?? null };
      const exactId = deduped.find((item) => grant.slot === item.id);
      if (exactId !== undefined) {
        proofs[key] = {
          ...base, status: 'unique', targetId: exactId.id,
          matchKind: 'id',
          ...(exactId.meta.revision !== undefined
            ? { revision: exactId.meta.revision } : {}),
          targetStatus: exactId.meta.targetStatus,
          subjectKey: [...exactId.names][0] ?? null,
          bindingMode: 'exact_id', bindingSlot: grant.slot,
        };
        continue;
      }
      const matches = deduped.filter((item) => slotMatchesTarget(grant.slot, {
        id: item.id, identityDescriptors: [...item.names],
      }) !== null);
      proofs[key] = matches.length === 1
        ? {
          ...base, status: 'unique', targetId: matches[0].id,
          matchKind: 'exact_subject',
          ...(matches[0].meta.revision !== undefined
            ? { revision: matches[0].meta.revision } : {}),
          targetStatus: matches[0].meta.targetStatus,
          subjectKey: [...matches[0].names][0] ?? null,
          bindingMode: kind === 'task' ? 'title' : 'project_name_or_alias',
          bindingSlot: grant.slot,
        }
        : matches.length > 1
          ? { ...base, status: 'ambiguous', candidateCount: matches.length }
          : { ...base, status: 'not_found', candidateCount: 0 };
    }
    return proofs;
  }
  /**
   * HF21-03 发送前新鲜协商 taskProjectBindingAssertionV1（不吃
   * 旧缓存冒充当前 Core；热切换到旧 Core 时名称派生受保护写
   * 零写拒绝，精确 ID 走 legacy 独立通路）。协商失败/缺字段=
   * 无能力，不猜版本。
   */
  async function taskProjectBindingReady(signal) {
    invalidateCapabilities();
    const caps = await fetchCapabilities(signal);
    return isObj(caps) && caps.taskProjectBindingAssertionV1 === true;
  }
  /** Core 名称绑定拒绝（确定性 4xx，committed=false）识别。 */
  function isBindingRejection(err) {
    return typeof err?.message === 'string'
      && /^(?:target_binding_(?:conflict|mismatch|unavailable)|upgrade_required)：/.test(err.message);
  }
  function bindingRejectionError(err, action) {
    return localError({
      status: err?.code === 'CAPABILITY_UNSUPPORTED'
        ? 'upgrade_required' : 'target_binding_conflict',
      type: err?.code === 'UNAUTHORIZED' ? 'permission_denied' : 'version_conflict',
      code: err?.code ?? 'target_binding_conflict',
      message: `${err.message} 不要改走其他工具绕过。`,
      context: { reason: 'target_binding_rejected', committed: false, action },
      nextStep: '重读完整任务/项目列表确认唯一目标后，由用户重新明确授权完整名称或精确 ID 再重试；不要换工具或改字段绕过。',
      terminal: true,
      legacy: { reason: 'target_binding_rejected', committed: false },
    });
  }
  /** 以 Core 前态计算 memory revise 实际变化（缺字段不算不变已在 detail 核验）。 */
  function buildMemoryActualPatch(args, resolved) {
    const patch = [];
    const requested = [];
    const add = (field, value, changed, extra = {}) => {
      requested.push({ field, value, ...extra });
      if (changed) patch.push({ field, value, ...extra });
    };
    if (args.text !== undefined) add('text', args.text, args.text !== resolved.text);
    if (args.kind !== undefined) add('kind', args.kind, args.kind !== resolved.kind);
    if (args.pinned !== undefined) add('pinned', args.pinned === true, (args.pinned === true) !== resolved.pinned);
    if (args.autoRecall !== undefined) add('autoRecall', args.autoRecall === true, (args.autoRecall === true) !== resolved.autoRecall);
    if (args.validFromMs !== undefined) add('validFromMs', args.validFromMs, args.validFromMs !== resolved.validFromMs);
    if (args.validToMs !== undefined) add('validToMs', args.validToMs, args.validToMs !== resolved.validToMs);
    if (args.keywords !== undefined) {
      const same = [...args.keywords].sort().join('\0') === [...resolved.keywords].sort().join('\0');
      add('keywords', args.keywords, !same,
        args.text !== undefined && args.text !== resolved.text ? { derived: true } : {});
    }
    if (args.claim !== undefined && args.claim !== null) {
      const prev = resolved.factClaim?.state === 'declared' ? resolved.factClaim.claim : null;
      const claimFields = ['entityKey', 'aspectKey', 'objectKey', 'qualifierKey', 'stance', 'temporal'];
      const same = prev !== null && claimFields.every(
        (k) => (args.claim[k] ?? null) === (prev[k] ?? null));
      add('claim', args.claim, !same);
    }
    if (args.subjectKey !== undefined && args.subjectKey !== resolved.subjectKey) {
      patch.push({ field: 'subjectKey', value: args.subjectKey });
      requested.push({ field: 'subjectKey', value: args.subjectKey });
    }
    return { patch, requested };
  }
  /** 宿主构造的治理 caller（模型不可声明；epoch 取可信 Core 身份）。 */
  function callerContextOf(ctx) {
    const epoch = typeof state.coreIdentity?.restoreEpoch === 'string'
      && state.coreIdentity.restoreEpoch.length > 0
      ? state.coreIdentity.restoreEpoch : null;
    return {
      sourceId: state.sourceId, conversationId: ctx.conversationId,
      ...(epoch !== null ? { epoch } : {}),
    };
  }
  /**
   * HF15-01 统一受信治理请求/响应 helper（全部治理入口共用，不逐工具
   * 复制）：caller 只来自宿主 exec 会话 + 受信 state/source binding +
   * Core epoch（模型 schema 无 caller/source/epoch/proof 自报字段，
   * scopeId 只是业务目标）；capabilities 只决定协议适用性，不是本次
   * 响应已授权的证明。返回当前实例、可信 caller、能力适用性、要求
   * 的治理级别；governedCall 再附本次响应真实 proof 与授权投影判定。
   */
  async function governanceContext(ctx, signal, level, opts = {}) {
    if (opts.fresh === true) invalidateCapabilities();
    const caps = await fetchCapabilities(signal);
    const trustedCaller = !ctx.degraded && typeof ctx.conversationId === 'string'
      && ctx.conversationId.length > 0
      && typeof state.sourceId === 'string' && state.sourceId.length > 0;
    return {
      caps,
      instanceId: capsCache?.instanceId ?? null,
      callerContext: trustedCaller ? callerContextOf(ctx) : null,
      trustedCaller,
      scopedReady: scopedGovernanceReady(caps),
      // HF14+ Core 即使未绑定也实际执行门禁过滤（global-only 投影+
      // proof）：协议存在即可走治理读；非 global 写仍须 scopedReady。
      scopedProtocol: isObj(caps) && typeof caps.scopedGovernanceV1 === 'boolean'
        && ['ready', 'binding_required'].includes(caps.scopedGovernanceReasonV1),
      level,
    };
  }
  /**
   * 经 helper 发治理请求并核验本次响应 proof：level=scoped 需
   * x-umcm-scoped-governance，linked 需 linked gate，caller 需 caller
   * gate；instance 与协商绑定不一致（热切换/换实例）proof 不成立且
   * 能力缓存失效。proofOk=false 时调用方不得把治理 payload 给模型，
   * 只能安全投影/unavailable；只读有限重协商由调用方按原语义决定，
   * 写不自动重放。错误原样上抛（err.responseMeta 为该错误响应 proof）。
   */
  async function governedCall(gov, method, path, opts = {}) {
    let data; let meta;
    try {
      ({ data, meta } = await callWithMeta(method, path, opts));
    } catch (err) {
      if (err?.responseMeta) noteResponseMeta(err.responseMeta);
      throw err;
    }
    const proofOk = gov.level === 'linked'
      ? hasLinkedProof(meta, gov.instanceId)
      : gov.level === 'caller'
        ? hasGateProof(meta, 'callerGate', CALLER_GATE_MARKER, gov.instanceId)
        : hasScopedProof(meta, gov.instanceId);
    if (!proofOk) invalidateCapabilities();
    else noteResponseMeta(meta);
    return { data, meta, proofOk, instanceId: meta?.instanceId ?? null };
  }
  /** 治理视图无法证明可用（区别于确实没有）：结构化 unavailable，不伪装 0 条。 */
  function governanceUnavailable(controlLabel, reason = 'scoped_governance_not_ready') {
    return localError({
      status: 'scoped_governance_unavailable', type: 'unavailable',
      code: 'scoped_governance_unavailable',
      message: `当前 Core 未证明统一治理合同（旧 Core/未绑定/响应缺 proof），${controlLabel}治理视图 unavailable，未返回异项目内容、数量或原文；这不表示确实没有。普通显式读与 global 路径不受影响。`,
      context: { reason, committed: false },
      nextStep: '升级 Core 并完成服务端来源绑定后，在绑定该项目的会话中重试；不要改走其他工具绕过。',
      retryable: true,
      legacy: { reason, committed: false },
    });
  }

  /**
   * HF16-02 governanceWriteV1 有效能力判定：协议版本 + 白名单 +
   * 逐操作 global/scoped readiness 全部明确才 ready。旧 Core 缺
   * 字段、字段不一致、协商失败一律不 ready（不按版本字符串猜）。
   * level='scoped' 要求 scopedReady（服务端绑定），level='global'
   * 只要求 globalReady；真实 target scope 仍由 Core 逐请求裁决，
   * 声明 global 不能跳过 Core 对实际目标的 scope 检查。
   */
  function governanceWriteReady(caps, operation, level) {
    const gw = isObj(caps) ? caps.governanceWriteV1 : null;
    if (!isObj(gw) || gw.protocolVersion !== 1) return false;
    if (!Array.isArray(gw.operations) || !gw.operations.includes(operation)) return false;
    const readiness = isObj(gw.readiness) ? gw.readiness[operation] : null;
    if (!isObj(readiness)) return false;
    return level === 'scoped'
      ? readiness.scopedReady === true
      : readiness.globalReady === true;
  }
  /**
   * HF16-02 统一危险写选择/发送/回执（全部需强合同的工具共用）：
   * - 发送前新鲜协商 capabilities（opts.caps 预取时复用同一次协商，
   *   如 observation 每调用新鲜 GET），绑定协商实例 instanceId 与
   *   可信 restoreEpoch；能力无/旧 Core/未就绪/实例或 epoch 未知
   *   → 明确 unavailable、committed=false，绝不发旧危险端点；
   * - 只发版本化入口 POST /v1/memory/governance-write/v1，envelope
   *   携 protocolVersion/operation/expectedCoreInstanceId/
   *   restoreEpoch/callerContext/request（+可选 targetAuthorization
   *   透传 HF16-01 内部控制声明，模型不可声明）。能力读新、写被
   *   热切换到旧 Core 时旧端点 404 零业务写，不 fallback 旧路由；
   *   切换到另一实例/epoch 时 Core 前置校验拒绝；
   * - 成功响应须带 governance-write proof 且 instance 与协商一致，
   *   否则 outcome unknown；网络超时/连接重置/5xx/丢响应同样
   *   outcome unknown（committed=null），以原 operationId/batchId
   *   对账（opts.reconcile 只读对账，阳性证据才 committed=true），
   *   不自动重放、不换 ID、不改走其他工具；
   * - 确定性 4xx 业务拒绝原样上抛（committed=false 语义由 HTTP
   *   拒绝保证），唯路由缺失 404（热切换旧 Core）转明确 unavailable。
   * 返回 {ok:true,data,meta,reconciled?} 或 {ok:false,error,reason,committed}。
   */
  async function guardedMutation(opts) {
    const {
      ctx, signal, operation, level, request, controlLabel,
      targetAuthorization, reconcile, reconcileHint, idContext = {},
    } = opts;
    const unavailable = (reason, message) => ({
      ok: false, reason, committed: false,
      error: localError({
        status: level === 'scoped' ? 'scoped_governance_unavailable' : 'governance_write_unavailable',
        type: 'terminal',
        code: level === 'scoped' ? 'scoped_governance_unavailable' : 'governance_write_unavailable',
        message,
        context: { reason, committed: false, ...idContext },
        nextStep: '升级 Core 至与 Adapter 一致版本并完成服务端来源绑定后重试；不要改走其他工具绕过。',
        terminal: true,
        legacy: { reason, committed: false },
      }),
    });
    let caps = opts.caps;
    let instanceId = typeof opts.instanceId === 'string' && opts.instanceId.length > 0
      ? opts.instanceId : null;
    if (caps === undefined) {
      invalidateCapabilities();
      caps = await fetchCapabilities(signal);
      instanceId = capsCache?.instanceId ?? null;
    }
    const epoch = typeof state.coreIdentity?.restoreEpoch === 'string'
      && state.coreIdentity.restoreEpoch.length > 0
      ? state.coreIdentity.restoreEpoch : null;
    if (!governanceWriteReady(caps, operation, level)) {
      return unavailable(
        level === 'scoped' ? 'scoped_governance_not_ready' : 'governance_write_not_ready',
        `Core 未声明版本化治理写就绪（旧 Core 或服务端未绑定来源），${controlLabel}已保守关闭、未写入；纯安全 global 旧路径不受影响。`);
    }
    // HF19/HF20 S2：依赖集合唯一性的写携 targetAuthorization
    // v2 原子 binding 断言；发送前新鲜协商须仍同时声明
    // bindingAssertionV2 与 bindingAssertionSameSetV2（事务
    // 复核与严格读同一 any 并集），缺任一（旧 Core/热切换）
    // 明确拒绝零写，不得降 v1/legacy/去断言重发。精确 ID
    // v1 写不依赖此能力、按原合同发送。
    if (targetAuthorization?.version === 2
      && !(isObj(caps) && isObj(caps.governanceWriteV1)
        && caps.governanceWriteV1.bindingAssertionV2 === true
        && caps.governanceWriteV1.bindingAssertionSameSetV2 === true
        // HF26 S2：语义绑定条件发送前新鲜协商须仍声明语义
        // 断言能力；热切换旧 Core 明确 unavailable 零写，
        // 不把未知 mode 发给旧 Core 冒充已证明。
        && (targetAuthorization.bindingCondition?.mode !== 'semantic_time_unique'
          || caps.governanceWriteV1.bindingAssertionSemanticTimeV1 === true))) {
      return unavailable('binding_assertion_unavailable',
        `当前 Core 未声明原子 binding 断言能力，${controlLabel}未写入；请升级 Core 至一致版本，或由用户说清完整 ID/完整名称+所属范围后重试，不要改走旧端点。`);
    }
    if (instanceId === null || epoch === null) {
      return unavailable('governance_write_unbound',
        `无法绑定当前 Core 实例/恢复代次，${controlLabel}未写入；重新连接 Core 对账后重试，不要改走旧端点。`);
    }
    if (ctx.degraded || typeof ctx.conversationId !== 'string' || ctx.conversationId.length === 0) {
      return unavailable('governance_write_caller_unavailable',
        `缺少可信会话身份，${controlLabel}未写入；请在真实会话中重试。`);
    }
    const envelope = {
      protocolVersion: 1,
      operation,
      expectedCoreInstanceId: instanceId,
      restoreEpoch: epoch,
      callerContext: callerContextOf(ctx),
      request,
      ...(targetAuthorization !== undefined && targetAuthorization !== null
        ? { targetAuthorization } : {}),
    };
    const outcomeUnknown = async (reason, message) => {
      invalidateCapabilities();
      if (typeof reconcile === 'function') {
        try {
          const reconciled = await reconcile();
          if (reconciled !== null && reconciled !== undefined) {
            return { ok: true, data: reconciled, meta: null, reconciled: true };
          }
        } catch { /* 对账无阳性证据：保持 unknown，不猜测 */ }
      }
      return {
        ok: false, reason, committed: null,
        error: localError({
          status: 'outcome_unknown', type: 'unavailable', code: reason,
          message,
          context: { reason, committed: null, ...idContext },
          nextStep: reconcileHint
            ?? '重新连接正确版本 Core 后以原 operationId/batchId 对账，不要换 ID 重提或改走其他工具。',
          retryable: true,
          legacy: { reason, committed: null },
        }),
      };
    };
    let data; let meta;
    try {
      ({ data, meta } = await callWithMeta('POST', GOVERNANCE_WRITE_PATH, { body: envelope, signal }));
    } catch (err) {
      // HF23：本地生命周期拒绝未发送（committed:false），绝不
      // 误报 outcome unknown；上抛由 failure() 如实结构化。
      if (isLifecycleError(err)) throw err;
      if (err?.responseMeta) noteResponseMeta(err.responseMeta);
      if (err?.status === 404 || err?.code === 'NOT_FOUND' || err?.code === 'HTTP_404') {
        // 热切换到不识新入口的旧 Core：确定性拒绝、零业务写。
        return unavailable('governance_write_route_missing',
          `当前 Core 不提供版本化治理写入口（旧 Core/热切换），${controlLabel}未写入；升级至一致版本后重试，不要改走旧端点。`);
      }
      const status = Number.isSafeInteger(err?.status) ? err.status : 0;
      if (status >= 400 && status < 500 && status !== 408) throw err;
      return outcomeUnknown('governance_write_outcome_unknown',
        `${controlLabel}请求已发送但响应丢失/不可证明（outcome unknown），未自动重放；以原 ID 对账后再决定。`);
    }
    if (meta?.governanceWrite !== GOVERNANCE_WRITE_MARKER || meta?.instanceId !== instanceId) {
      return outcomeUnknown('governance_proof_missing',
        `${controlLabel}响应未带版本化治理写 proof 或实例不一致，无法证明是否按治理合同提交（outcome unknown）；未自动重放。`);
    }
    noteResponseMeta(meta);
    return { ok: true, data, meta };
  }

  const tools = [
    tool({
      name: 'context.lookup',
      description: selectableDescriptions.contextLookup,
      parameters: obj({
        userText: str('用户当前的真实请求文本。'),
        projectId: str('限定项目 ID。'),
        taskId: str('限定任务 ID。'),
        maxExtraTokens: int('返回块的最大估算 token 数。', 0, 8000),
      }, ['userText']),
      async execute(args, exec) {
        return run('context.lookup', exec, async (ctx) => {
          const identityError = identityGateError(ctx, '上下文查询', { requireConversation: false });
          if (identityError !== null) return identityError;
          if (ctx.conversationId === null) throw Object.assign(new Error('no session'), { code: 'NO_SESSION' });
          const body = {
            sourceId: state.sourceId,
            conversationId: ctx.conversationId,
            turnKey: ctx.turnKey,
            requestKey: `tool-${exec?.callId ?? randomUUID()}`,
            mode: 'tool',
            userText: String(args.userText),
            maxExtraTokens: args.maxExtraTokens ?? 1200,
          };
          if (args.projectId) body.projectId = args.projectId;
          if (args.taskId) body.taskId = args.taskId;
          // HF10-02：recall 的 source/conversation 由 Core 以
          // sourceBindings 核验；旧 Core 未做 caller 授权、或宿主会话
          // degraded（fallback 会话）时，非 global 治理 meta 安全抑制。
          const callerCapable = await relatedCallerSupported(exec?.signal);
          let rawPlan;
          let recallMeta = null;
          try {
            ({ data: rawPlan, meta: recallMeta } = await callWithMeta(
              'POST', '/v1/recall', { body, signal: exec?.signal }));
          } catch (err) {
            // 错误（401/网络/参数）不误判旧协议、不重试；能力缓存失效，
            // 下次按当前 Core 重协商。原错返回。
            invalidateCapabilities();
            throw err;
          }
          noteResponseMeta(recallMeta);
          let plan = rawPlan;
          // HF11-04：缓存 callerCapable=true 不证明当前回包执行了 gate
          // （TTL 内热回滚旧 Core）。只有本响应 caller-gate proof +
          // 可信会话 + 本地治理开启才透传非 global meta；缺 proof 时
          // 只保留可证明纯 global（保守降级，普通块不丢）。
          if ((ctx.degraded || !callerCapable || !hasCallerProof(recallMeta))
            && isObj(rawPlan)
            && rawPlan.relatedMaintenance !== undefined) {
            const kept = suppressUnverifiedRelatedMaintenance(rawPlan.relatedMaintenance);
            plan = { ...rawPlan };
            if (kept === undefined) delete plan.relatedMaintenance;
            else plan.relatedMaintenance = kept;
          }
          // S4 §7.1：工具模式只回执 tool_returned；工具返回不是自动注入，绝不报 applied。
          // R20：反馈失败不影响工具结果，但必须有界重试并留痕，不得静默丢失。
          if (plan && typeof plan.planId === 'string') {
            void sendFeedbackWithRetry({
              sourceId: state.sourceId,
              conversationId: ctx.conversationId,
              mode: 'tool',
              planId: plan.planId,
              requestKey: body.requestKey,
              status: 'tool_returned',
              observedBlockSha256: plan.blockSha256,
              observedAtMs: Date.now(),
              reason: 'tool_result_returned',
            });
          }
          return { plan };
        });
      },
    }),

    tool({
      name: 'memory.search',
      description: selectableDescriptions.memorySearch,
      parameters: obj({
        query: str('查询词。'),
        topicHints: {
          type: 'array', maxItems: 8,
          items: { type: 'string', minLength: 1, maxLength: 128 },
          description: '抽象主题/属性线索（≤8），查重同槽旧事实；非真值/授权。',
        },
        projectId: str('限定项目 ID。'),
        limit: int('返回条数上限。'),
        cursor: str('分页游标。'),
      }, ['query']),
      async execute(args, exec) {
        return run('memory.search', exec, async (ctx) => {
          // HF10-02：callerContext 是内部字段（宿主会话构造），不入模型
          // schema、args 不可覆盖，携入明确拒绝不静默吞。
          if (args.callerContext !== undefined) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: 'callerContext 不是模型可声明字段（调用者会话由 Adapter 宿主上下文构造），请删除后重提。',
              context: { field: 'callerContext' }, legacy: { field: 'callerContext' },
            });
          }
          // RB3-01 topicHints 形状预校验（镜像 Core：≤8 项、每项非空 ≤128）；
          // 非法本地拒绝不调用 Core，合法原样透传，省略时旧请求不变。
          if (args.topicHints !== undefined
            && (!Array.isArray(args.topicHints) || args.topicHints.length > 8
              || args.topicHints.some((h) => typeof h !== 'string' || h.trim().length === 0 || h.length > 128))) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: 'topicHints 必须是 ≤8 项、每项非空且 ≤128 字符的抽象主题/属性线索数组。',
              context: { field: 'topicHints' }, legacy: { field: 'topicHints' },
            });
          }
          const body = {
            query: String(args.query),
            includeNonAutoRecall: false,
            explicitUserHistoryRequest: false,
          };
          if (args.topicHints !== undefined) body.topicHints = args.topicHints;
          if (args.projectId) body.projectId = args.projectId;
          if (args.limit !== undefined) body.limit = args.limit;
          if (args.cursor) body.cursor = args.cursor;
          // HF10-02：能力协商通过且宿主会话可信（非 degraded）才发
          // 内部 callerContext（只决定治理提示授权，不改搜索范围）；
          // 旧 Core/degraded 不发，且回执非 global meta 安全抑制。
          const callerCapable = await relatedCallerSupported(exec?.signal);
          const callerContextSent = callerCapable && !ctx.degraded && stateIdentityReady()
            && typeof ctx.conversationId === 'string' && ctx.conversationId.length > 0;
          if (callerContextSent) {
            body.callerContext = {
              conversationId: ctx.conversationId,
              ...(typeof state.sourceId === 'string' && state.sourceId.length > 0
                ? { sourceId: state.sourceId } : {}),
            };
          }
          let rawResult;
          let searchMeta = null;
          try {
            ({ data: rawResult, meta: searchMeta } = await callWithMeta(
              'POST', '/v1/memory/search', { body, signal: exec?.signal }));
          } catch (err) {
            // HF11-04 热回滚：精确 INVALID_INPUT 未知 callerContext 时
            // 清能力缓存、一次只读重试剥离该字段；其余参数原样、不扩
            // 大检索、不换 ownerToken。非兼容错误（401/参数/网络/未知
            // 其他字段）原错返回、无重试；能力缓存一律失效重协商。
            if (!callerContextSent || !isUnknownFieldError(err, 'callerContext')) {
              invalidateCapabilities();
              throw err;
            }
            invalidateCapabilities();
            const retryBody = { ...body };
            delete retryBody.callerContext;
            ({ data: rawResult, meta: searchMeta } = await callWithMeta(
              'POST', '/v1/memory/search', { body: retryBody, signal: exec?.signal }));
          }
          noteResponseMeta(searchMeta);
          let result = rawResult;
          // HF11-04：缺当前响应 proof（旧 Core/热回滚）、未发
          // callerContext（能力未知/不支持/degraded）时抑制非 global
          // meta，只保留可证明纯 global；普通结果不丢。proof 与已发
          // callerContext 同时成立才透传（服务端 gate 对本 caller
          // 执行）；proof 单独存在但 caller 未声明时不猜授权。
          if ((ctx.degraded || !callerContextSent || !hasCallerProof(searchMeta))
            && isObj(rawResult)
            && rawResult.relatedMaintenance !== undefined) {
            const kept = suppressUnverifiedRelatedMaintenance(rawResult.relatedMaintenance);
            result = { ...rawResult };
            if (kept === undefined) delete result.relatedMaintenance;
            else result.relatedMaintenance = kept;
          }
          return { result };
        });
      },
    }),

    tool({
      name: 'history.search',
      description: '在已归档事件原文精确检索（默认不含工具事件）；分支 nextCursor 只放对应 tailCursor/substringCursor，开关与首查一致。',
      parameters: obj({
        query: str('查询词。'),
        conversationId: str('限定会话 ID。'),
        actor: str('human / assistant / tool / host_synthetic。'),
        kind: str('user_message/assistant_message/tool_call/tool_result/turn_end 等。'),
        limit: int('返回条数上限。'),
        cursor: str('主分页游标（回执 nextCursor 原样）。'),
        includeTools: { type: 'boolean', description: '是否包含工具事件。' },
        scanUnindexedTail: { type: 'boolean', description: '含未索引尾部条目。' },
        tailCursor: str('unindexedTail.nextCursor 原样。'),
        substringScan: { type: 'boolean', description: '显式子串扫描。' },
        substringCursor: str('substringScan.nextCursor 原样。'),
        auditCursor: str('所有者专属，不可用。'),
      }, ['query']),
      async execute(args, exec) {
        return run('history.search', exec, async (ctx) => {
          // HF8-02 分支合同：审计模式/审计游标为所有者专属，Adapter 不
          // 额外开放；错分支结构化拒绝，不透传给 Core 静默忽略。
          // tail/substring 分支与主检索同过滤/同授权语义，不扩大权限。
          if (args.audit !== undefined || args.auditCursor !== undefined) {
            const field = args.audit !== undefined ? 'audit' : 'auditCursor';
            return localError({
              status: 'permission_denied', type: 'permission_denied',
              code: 'history_branch_unavailable',
              message: '审计扫描分支（audit/auditCursor）为所有者专属，history_search 不开放；请用 cursor 主分页，或 tailCursor/substringCursor 分支续页。',
              context: { field, branch: 'audit' }, terminal: true,
              legacy: { field, reason: 'history_branch_unavailable' },
            });
          }
          for (const k of ['cursor', 'tailCursor', 'substringCursor']) {
            if (args[k] !== undefined
              && (typeof args[k] !== 'string' || args[k].length === 0 || args[k].length > 1024)) {
              return localError({
                status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
                message: `${k} 必须是回执原样非空游标字符串（≤1024）；分支 nextCursor 只能放对应分支字段，不要混作主 cursor。`,
                context: { field: k }, legacy: { field: k },
              });
            }
          }
          for (const k of ['scanUnindexedTail', 'substringScan', 'includeTools']) {
            if (args[k] !== undefined && typeof args[k] !== 'boolean') {
              return localError({
                status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
                message: `${k} 必须是布尔值。`,
                context: { field: k }, legacy: { field: k },
              });
            }
          }
          const filters = {};
          if (args.conversationId) filters.conversationId = args.conversationId;
          if (args.actor) filters.actor = args.actor;
          if (args.kind) filters.kind = args.kind;
          const turnHuman = collector.turnHuman(ctx.conversationId);
          const decision = decideHistoryOriginal({ config, turnHuman, degraded: ctx.degraded || !stateIdentityReady() });
          const body = {
            query: String(args.query),
            includeTools: args.includeTools === true,
            explicitUserHistoryRequest: decision.explicit,
          };
          // H03：授权只能来自 Core 签发的授权凭证；适配器不得自行声明授权。
          // 未配置 explicitGrantId 时不请求显式原件（宿主受限能力，见交付文档 BLOCKED 说明）。
          if (decision.explicit && typeof config.explicitGrantId === 'string' && config.explicitGrantId.length > 0) {
            body.explicitGrantId = config.explicitGrantId;
          } else if (decision.explicit) {
            body.explicitUserHistoryRequest = false;
          }
          if (Object.keys(filters).length > 0) body.filters = filters;
          if (args.limit !== undefined) body.limit = args.limit;
          if (args.cursor) body.cursor = args.cursor;
          // 分支参数按 Core 合同原样映射（游标含查询 hash，错分支/错
          // 查询由 Core 结构化拒绝）；原 cursor 默认与过滤/授权不变。
          if (args.scanUnindexedTail !== undefined) body.scanUnindexedTail = args.scanUnindexedTail;
          if (args.tailCursor) body.tailCursor = args.tailCursor;
          if (args.substringScan !== undefined) body.substringScan = args.substringScan;
          if (args.substringCursor) body.substringCursor = args.substringCursor;
          const result = await guardedCall('POST', '/v1/history/search', { body, signal: exec?.signal });
          return { result, explicitUserHistoryRequest: decision.explicit };
        });
      },
    }),

    tool({
      name: 'history.read',
      description: '按 eventRef 读取已归档事件正文/上下文；四字段同属一条 history_search 结果原样传入。',
      parameters: obj({
        sourceId: str('eventRef.sourceId'),
        conversationId: str('eventRef.conversationId'),
        eventKey: str('eventRef.eventKey'),
        eventId: int('eventRef.eventId', 1, Number.MAX_SAFE_INTEGER),
        mode: str('text / raw / context，默认 text。'),
        contextWindow: int('context 模式的前后条数。', 0, 20),
        maxBytes: int('raw 模式返回字节上限。', 1, 4194304),
        includeTools: { type: 'boolean', description: '读取工具事件正文时必须显式开启。' },
      }, ['sourceId', 'conversationId', 'eventKey', 'eventId']),
      async execute(args, exec) {
        return run('history.read', exec, async (ctx) => {
          const turnHuman = collector.turnHuman(ctx.conversationId);
          const decision = decideHistoryOriginal({ config, turnHuman, degraded: ctx.degraded || !stateIdentityReady() });
          const body = {
            eventRef: {
              sourceId: String(args.sourceId),
              conversationId: String(args.conversationId),
              eventKey: String(args.eventKey),
              eventId: Number(args.eventId),
            },
            mode: args.mode ?? 'text',
            explicitUserHistoryRequest: decision.explicit,
            includeTools: args.includeTools === true,
          };
          // H03：与检索路径一致，显式原件回读必须提交 Core 签发的授权凭证。
          if (decision.explicit && typeof config.explicitGrantId === 'string' && config.explicitGrantId.length > 0) {
            body.explicitGrantId = config.explicitGrantId;
          } else if (decision.explicit) {
            body.explicitUserHistoryRequest = false;
          }
          if (args.contextWindow !== undefined) body.contextWindow = args.contextWindow;
          if (args.maxBytes !== undefined) body.maxBytes = args.maxBytes;
          const result = await guardedCall('POST', '/v1/history/read', { body, signal: exec?.signal });
          return { result, explicitUserHistoryRequest: decision.explicit };
        });
      },
    }),

    tool({
      name: 'memory.update',
      // HF14-03 路由投射（仅描述）：明确控制入口与协作新建入口分开，
      // 协作关闭不指向未注册工具。execute/权限合同不变。
      description: config.collaborativeEnabled === true
        ? '仅用户当轮明确记忆控制时写入/修订（create/revise/forget/release，可带 claim；historical=已结束、temporary=当前临时），需当轮授权，拒绝即终止不绕过；正文用最终完整事实。自主记录新事实走 memory_manage+memory_evidence，不需请记住。'
        : '仅用户当轮明确记忆控制时写入/修订（create/revise/forget/release，可带 claim；historical=已结束、temporary=当前临时），需当轮授权，拒绝即终止不绕过；正文用最终完整事实。协作未开启，无自主写入入口。',
      parameters: obj({
        action: { type: 'string', enum: ['create', 'revise', 'forget', 'release'], description: '动作。' },
        scope: { type: 'string', enum: ['global', 'project', 'conversation'], description: '作用域。' },
        scopeId: str('作用域 ID；global 必须是 *。'),
        targetId: str('revise/forget 必填：目标记忆 ID。'),
        expectedRevision: int('revise/forget 必填：期望版本。', 1, Number.MAX_SAFE_INTEGER),
        subjectKey: str('create 必填：主题键。'),
        kind: { type: 'string', enum: ['fact', 'preference', 'decision', 'constraint', 'experience'], description: 'create 必填：分类。' },
        text: str('create 用可证明最终事实；revise 用更正后完整事实，非否定旧值语句。'),
        keywords: {
          type: 'array', maxItems: 32,
          items: { type: 'string', minLength: 1, maxLength: 64 },
          description: '关键词（元数据）。',
        },
        pinned: { type: 'boolean', description: '置顶（元数据）。' },
        autoRecall: { type: 'boolean', description: '参与自动召回（元数据）。' },
        validFromMs: { type: ['integer', 'null'], description: '有效起始 ms；null=清除/未知。' },
        validToMs: { type: ['integer', 'null'], description: '有效截止 ms。' },
        claim: factClaimSchema(),
        reason: str('短说明。'),
        controlId: str('release 必填：控制记录 ID。'),
      }, ['action', 'scope', 'scopeId']),
      async execute(args, exec) {
        return run('memory.update', exec, async (ctx) => {
          const identityError = identityGateError(ctx, '明确记忆控制');
          if (identityError !== null) return identityError;
          // HF8-01 模型不得声明授权/来源/代次/证据/操作身份：这些由
          // Adapter 可信当轮上下文构造、Core 裁决，携入明确拒绝不静默吞。
          for (const k of ['userAuthorized', 'sourceId', 'restoreEpoch', 'evidenceRefs', 'operationId', 'targetAuthorization', 'callerContext']) {
            if (args[k] !== undefined) {
              return localError({
                status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
                message: `${k} 不是模型可声明字段（授权/来源/代次/当轮证据由 Adapter 可信上下文构造），请删除后重提。`,
                context: { field: k }, legacy: { field: k },
              });
            }
          }
          // claim 与 memory_manage 共用同一合同校验；forget/release 合同不变，不接受 claim。
          const claimInvalid = validateFactClaim(args.claim, 'claim');
          if (claimInvalid !== null) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: claimInvalid.message,
              context: { field: claimInvalid.field }, legacy: { field: claimInvalid.field },
            });
          }
          if (args.claim !== undefined && args.claim !== null
            && !['create', 'revise'].includes(args.action)) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: 'claim 只用于 create/revise 普通事实声明；forget/release 不接受 claim，请删除后重提。',
              context: { field: 'claim' }, legacy: { field: 'claim' },
            });
          }
          // HF18 未知字段默认拒绝 + 控制字段类型封闭校验，
          // 不静默忽略、不默认 true。
          const MEMORY_UPDATE_FIELDS = new Set(['action', 'scope', 'scopeId',
            'targetId', 'expectedRevision', 'subjectKey', 'kind', 'text',
            'keywords', 'pinned', 'autoRecall', 'validFromMs', 'validToMs',
            'claim', 'reason', 'controlId']);
          for (const k of Object.keys(args)) {
            if (!MEMORY_UPDATE_FIELDS.has(k)) {
              return localError({
                status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
                message: `${k} 不是 memory_update 支持字段，未执行明确记忆控制（零写入）。`,
                context: { field: k }, legacy: { field: k },
              });
            }
          }
          for (const k of ['pinned', 'autoRecall']) {
            if (args[k] !== undefined && typeof args[k] !== 'boolean') {
              return localError({
                status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
                message: `${k} 必须是布尔值。`,
                context: { field: k }, legacy: { field: k },
              });
            }
          }
          for (const k of ['validFromMs', 'validToMs']) {
            if (args[k] !== undefined && args[k] !== null
              && !Number.isSafeInteger(args[k])) {
              return localError({
                status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
                message: `${k} 必须是整数 ms 或 null。`,
                context: { field: k }, legacy: { field: k },
              });
            }
          }
          if (args.keywords !== undefined
            && (!Array.isArray(args.keywords)
              || !args.keywords.every((k) => typeof k === 'string' && k.length > 0))) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: 'keywords 必须是字符串数组。',
              context: { field: 'keywords' }, legacy: { field: 'keywords' },
            });
          }
          const turnHuman = collector.turnHuman(ctx.conversationId);
          // HF18 统一管线：初步门只能 no_intent /
          // needs_target_resolution；grant 只由真人原文生成，
          // 模型 args 只作申请核对。detail 失败/冲突终止保留
          // HF16 优先级，初步门不兜底授权。
          const controlTargetId = args.action === 'release'
            ? (typeof args.controlId === 'string' && args.controlId.length > 0
              ? args.controlId : null)
            : (typeof args.targetId === 'string' && args.targetId.length > 0
              ? args.targetId : null);
          let targetAuthorization;
          let grantContext = null;
          const authorizationRequired = (decision, resolved = null) => {
            const bound = ['target_not_bound', 'action_not_authorized',
              'field_not_authorized', 'value_not_authorized',
              'intent_not_satisfied',
              'target_ambiguous', 'target_verification_unavailable']
              .includes(decision.reason);
            const targetDesc = resolved !== null
              ? `拟${args.action}的真实对象是 subject「${resolved.subjectKey}」`
                + `（${resolved.scope} rev${resolved.revision}，正文「${String(resolved.text ?? '').slice(0, 60)}」）；`
              : '';
            const ambiguous = decision.reason === 'target_ambiguous';
            const unavailable = decision.reason === 'target_verification_unavailable';
            const intentUnmet = decision.reason === 'intent_not_satisfied';
            const valueBad = decision.reason === 'value_not_authorized';
            // HF21-01 create 拒绝文案与 revise 分开：新建正文须由
            // 当轮真正「记住」授权陈述证明，更正/置顶授权不借用；
            // 已有完整陈述时模型按原话纠正提交值，不够时才问一次。
            const createValueBad = valueBad && args.action === 'create';
            const detail = ambiguous
              ? '该对象在可见范围内不唯一，需要用户说清完整对象与所属范围（全局/项目/本会话）后重试。'
              : unavailable
                ? '无法以严格身份核验该目标（旧 Core 缺 strict identity-resolve/binding 同集断言能力或核验不可得）；请用户说清完整 ID，或升级 Core 至与 Adapter 一致版本后以完整名称/完整旧正文重试，也可由所有者 CLI 执行。关键词/片段指代只作发现、不作授权。'
                : intentUnmet
                  ? `用户目标尚未达成（希望值「${String(decision.desiredValue ?? '')}」），申请未实现该目标，未写入；请按用户原话纠正提交值后重试，无需用户重述。`
                  : createValueBad
                    ? `拟新建正文无法由当轮「记住」授权陈述证明（授权陈述「${String(decision.desiredValue ?? '')}」），未写入；更正/置顶等控制授权不能借 create 新增事实。请按用户原话完整陈述纠正提交正文、无需用户重述；原话未给出完整新事实时请用户一次说清，或走 memory_manage 自然证据路径。`
                    : valueBad
                      ? `拟写正文无法由用户授权确定性证明（授权值「${String(decision.desiredValue ?? '')}」），未写入；若用户已给出完整最终正文或明确旧值→新值，请按原话纠正提交值、无需用户重述；若只有裸值/裸标量，请用户一次给出完整最终正文或明确旧值→新值后重试。`
                    : '共享关键词/共同实体/同主题提及与「记住新事实」不授权改写或遗忘该对象，未请求的置顶/自动召回等控制属性也不连带授权。请用户当轮明确确认同一目标、动作与字段值后重试，或由所有者 CLI 执行。';
            return localError({
              status: unavailable ? 'target_verification_unavailable' : 'authorization_required',
              type: unavailable ? 'unavailable' : 'permission_denied',
              code: unavailable ? 'target_verification_unavailable' : 'authorization_required',
              message: bound
                ? `缺少针对该动作、目标与字段变化的当轮明确授权（${args.action}），未执行明确记忆控制（零写入）；${targetDesc}${detail}模型参数与拟写新值不能证明同意，不要改走其他工具绕过。`
                : '缺少用户当轮明确授权，未执行明确记忆控制（零写入）；请用户在当轮清晰说出授权短语后重试，或由所有者 CLI 执行。模型参数不能提升权限，不要改走其他工具绕过。',
              context: {
                reason: decision.reason, committed: false, action: args.action ?? null,
                ...(decision.field ? { field: decision.field } : {}),
                ...(decision.reasonDetail ? { reasonDetail: decision.reasonDetail } : {}),
                ...(decision.desiredValue !== undefined
                  ? { desiredValue: decision.desiredValue } : {}),
              },
              terminal: !unavailable, retryable: unavailable,
              nextStep: createValueBad
                ? '按当轮「记住」原话完整陈述纠正 create 正文重试、不要求用户重述；原话无完整新事实时请用户一次说清，或走 memory_manage 自然证据路径。不要借更正/置顶授权改走 create。'
                : intentUnmet || valueBad
                  ? '用户已给完整最终正文/明确旧→新时按原话纠正提交值以同一目标重试、不要求重述；只有裸值时请用户一次补完整最终正文或明确旧值→新值。不要改走其他工具绕过。'
                : '请用户当轮具体确认同一目标、动作与字段值（如明确说出完整 ID、完整 subject+范围或完整旧正文+动作，置顶/取消置顶等字段意图须明说；release 须完整 controlId）后重试；否定/条件/讨论式提及与孤立确认词不构成授权。普通新事实请走 memory_manage 证据路径，无需重复确认。',
              legacy: { reason: decision.reason, committed: false },
            });
          };
          const humanEventRef = {
            sourceId: state.sourceId,
            conversationId: ctx.conversationId,
            ...(typeof turnHuman?.eventKey === 'string' && turnHuman.eventKey.length > 0
              ? { eventKey: turnHuman.eventKey } : {}),
            ...(typeof ctx.turnKey === 'string' && ctx.turnKey.length > 0
              ? { turnKey: ctx.turnKey } : {}),
          };
          const prelim = preliminaryIntent({
            config, turnHuman, operation: 'memory', degraded: ctx.degraded,
          });
          if (prelim.status === 'no_intent') {
            return authorizationRequired({ reason: prelim.reason });
          }
          const grants = parseHumanControlIntent(
            turnHuman.text, config.writeAuthorizationPhrases);
          if (args.action === 'revise' || args.action === 'forget') {
            if (controlTargetId === null
              || !Number.isSafeInteger(args.expectedRevision)
              || args.expectedRevision < 1) {
              return localError({
                status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
                message: `${args.action} 必填 targetId 与正整数 expectedRevision（先重读目标取得当前版本），未执行明确记忆控制（零写入）。`,
                context: { reason: 'target_required', committed: false }, terminal: true,
                legacy: { reason: 'target_required', committed: false },
              });
            }
            const resolved = await resolveMemoryTarget(
              ctx, exec?.signal, controlTargetId,
              { scope: args.scope, scopeId: args.scopeId, expectedRevision: args.expectedRevision });
            if (resolved.status === 'unavailable') {
              return localError({
                status: 'target_verification_unavailable', type: 'unavailable',
                code: 'target_verification_unavailable',
                message: '无法核验明确控制的真实目标（详情不可得/缺必要字段或 proof/权威未知），未发送写请求（零写入）；目标资格未知不按普通对象处理。',
                context: {
                  reason: resolved.reason, committed: false, action: args.action,
                },
                nextStep: '恢复 Core 连接/升级至一致版本后重读目标再重试；不要改走其他工具绕过目标核验。',
                retryable: true,
                legacy: { reason: resolved.reason, committed: false },
              });
            }
            if (resolved.status === 'conflict') {
              return localError({
                status: 'version_conflict', type: 'version_conflict', code: 'OPERATION_CONFLICT',
                message: '目标身份/版本/scope/代次与申请不一致，未执行明确记忆控制（零写入）；请重读目标后由用户重新明确授权，不要自动重试或改写其他对象。',
                context: { reason: resolved.reason, committed: false }, terminal: true,
                legacy: { reason: resolved.reason, committed: false },
              });
            }
            if (resolved.status !== 'active') {
              return authorizationRequired(
                { reason: 'target_verification_unavailable' }, resolved);
            }
            const { patch, requested } = args.action === 'forget'
              ? {
                patch: ['text', 'kind', 'pinned', 'autoRecall', 'validFromMs',
                  'validToMs', 'keywords', 'claim', 'subjectKey']
                  .filter((k) => args[k] !== undefined)
                  .map((k) => ({ field: k, value: args[k] })),
                requested: [],
              }
              : buildMemoryActualPatch(args, resolved);
            const {
              proofs: bindingProofs, bindingAssertionV2,
              bindingAssertionSameSetV2,
            } = await resolveSlotProofs(ctx, exec?.signal, grants, resolved);
            const target = {
              id: resolved.id, revision: resolved.revision,
              scope: resolved.scope, scopeId: resolved.scopeId,
              subjectKey: resolved.subjectKey, text: resolved.text,
              keywords: resolved.keywords,
              identityDescriptors: resolved.identityDescriptors,
              referenceDescriptors: resolved.referenceDescriptors,
              authority: resolved.authority, epoch: resolved.epoch,
              instanceId: resolved.instanceId, kind: resolved.kind,
              factClaim: resolved.factClaim,
              pinned: resolved.pinned, autoRecall: resolved.autoRecall,
              validFromMs: resolved.validFromMs, validToMs: resolved.validToMs,
              protected: args.action === 'forget' || resolved.protected,
              actualPatch: patch, requestedPatch: requested,
              bindingProofs, requireBindingProof: true,
            };
            const decision = decideWrite({
              config, turnHuman, operation: 'memory', degraded: ctx.degraded,
              action: args.action, target,
            });
            if (!decision.authorized) return authorizationRequired(decision, resolved);
            if (decision.noChange === true) {
              // HF19 §3.3：desired state 已确切达成且申请字段全
              // 覆盖才真 noChange（matchGrant 已核验希望值）；
              // 不发写、不制造 revision/mutation、不消耗 operationId。
              return {
                receipt: {
                  action: args.action, memoryId: resolved.id,
                  revision: resolved.revision, state: 'active',
                  replayed: true, noChange: true,
                },
              };
            }
            if (decision.bindingCondition
              && !(bindingAssertionV2 && bindingAssertionSameSetV2)) {
              return authorizationRequired({
                reason: 'target_verification_unavailable',
                reasonDetail: 'binding_assertion_unavailable',
              }, resolved);
            }
            grantContext = { grants, target, patch, bindingCondition: decision.bindingCondition ?? null, usedGrants: decision.grants ?? [], humanEventKey: turnHuman?.eventKey ?? null, humanText: turnHuman?.text ?? null };
            targetAuthorization = {
              version: decision.bindingCondition ? 2 : 1,
              action: args.action,
              targetId: resolved.id,
              expectedRevision: resolved.revision,
              scope: resolved.scope,
              scopeId: resolved.scopeId,
              observedAuthority: resolved.authority,
              subjectKey: resolved.subjectKey,
              restoreEpoch: resolved.epoch,
              authorizationKind: 'explicit_human_turn',
              humanEventRef,
              ...(decision.bindingCondition
                ? { bindingCondition: decision.bindingCondition } : {}),
            };
          } else if (args.action === 'release') {
            if (controlTargetId === null) {
              return localError({
                status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
                message: 'release 必填 controlId，未执行明确记忆控制（零写入）。',
                context: { reason: 'target_required', committed: false }, terminal: true,
                legacy: { reason: 'target_required', committed: false },
              });
            }
            // release 真实控制记录由 Core 写事务核验 scope/state/
            // generation；Adapter 不降权开放 owner controls 路由。
            // 授权只认 controlId 完整 token 在真人对象槽，缺失时
            // 具体拒绝并指所有者 CLI（见 authorizationRequired）。
            const patch = ['text', 'kind', 'pinned', 'autoRecall', 'validFromMs',
              'validToMs', 'keywords', 'claim', 'subjectKey', 'targetId',
              'expectedRevision']
              .filter((k) => args[k] !== undefined)
              .map((k) => ({ field: k, value: args[k] }));
            // HF19：release 只认完整 controlId 在真人对象槽；
            // generation/scope/state 由 Core 事务核验，Adapter
            // 不编造 generation。proof 绑定完整槽+动作单元。
            const bindingProofs = {};
            for (const g of grants) {
              if (!g.negated && g.slot === controlTargetId) {
                bindingProofs[proofKeyForGrant(g)] = {
                  slot: g.slot, scopeHint: g.scopeHint ?? null,
                  status: 'unique', targetId: controlTargetId,
                  matchKind: 'id', bindingMode: null,
                };
              }
            }
            const target = {
              id: controlTargetId, scope: args.scope, scopeId: args.scopeId,
              actualPatch: patch, requestedPatch: patch,
              requireBindingProof: true, bindingProofs,
            };
            const decision = decideWrite({
              config, turnHuman, operation: 'memory', degraded: ctx.degraded,
              action: 'release', target,
            });
            if (!decision.authorized) return authorizationRequired(decision);
            const epoch = typeof state.coreIdentity?.restoreEpoch === 'string'
              && state.coreIdentity.restoreEpoch.length > 0
              ? state.coreIdentity.restoreEpoch : null;
            if (epoch === null) {
              return localError({
                status: 'target_verification_unavailable', type: 'unavailable',
                code: 'target_verification_unavailable',
                message: '无法绑定当前 Core 恢复代次核验控制记录，未发送写请求（零写入）。',
                context: { reason: 'missing_epoch', committed: false, action: args.action },
                nextStep: '重新连接 Core 对账后重试；不要改走其他工具绕过。',
                retryable: true,
                legacy: { reason: 'missing_epoch', committed: false },
              });
            }
            grantContext = { grants, target, patch, bindingCondition: null, usedGrants: decision.grants ?? [], humanEventKey: turnHuman?.eventKey ?? null, humanText: turnHuman?.text ?? null };
            targetAuthorization = {
              version: 1,
              action: 'release',
              controlId: controlTargetId,
              scope: args.scope,
              scopeId: args.scopeId,
              restoreEpoch: epoch,
              authorizationKind: 'explicit_human_turn',
              humanEventRef,
            };
          } else if (args.action === 'create') {
            // HF21-01 create：正文须由真正 remember_fact 授权陈述
            // 单向证明（authz 终判）；额外 control 属性（pinned/
            // autoRecall/有效期）不能借「记住新事实」升权，须同
            // 目标 grant 逐项覆盖；keywords/kind/claim 为派生
            // 元数据，不证明授权。缺授权在此零写拒绝，不发请求。
            const patch = [
              ...(args.text !== undefined ? [{ field: 'text', value: args.text }] : []),
              ...(args.kind !== undefined ? [{ field: 'kind', value: args.kind }] : []),
              ...(args.keywords !== undefined ? [{ field: 'keywords', value: args.keywords }] : []),
              ...(args.claim !== undefined && args.claim !== null
                ? [{ field: 'claim', value: args.claim }] : []),
              ...(args.pinned === true ? [{ field: 'pinned', value: true }] : []),
              ...(args.autoRecall === false ? [{ field: 'autoRecall', value: false }] : []),
              ...(args.validFromMs !== undefined && args.validFromMs !== null
                ? [{ field: 'validFromMs', value: args.validFromMs }] : []),
              ...(args.validToMs !== undefined && args.validToMs !== null
                ? [{ field: 'validToMs', value: args.validToMs }] : []),
              ...(args.targetId !== undefined
                ? [{ field: 'targetId', value: args.targetId }] : []),
              ...(args.controlId !== undefined
                ? [{ field: 'controlId', value: args.controlId }] : []),
            ];
            const target = {
              id: null, subjectKey: args.subjectKey ?? null,
              scope: args.scope, scopeId: args.scopeId,
              identityDescriptors: typeof args.subjectKey === 'string'
                ? [args.subjectKey] : [],
              actualPatch: patch,
            };
            const decision = decideWrite({
              config, turnHuman, operation: 'memory', degraded: ctx.degraded,
              action: 'create', target,
            });
            if (!decision.authorized) return authorizationRequired(decision);
            grantContext = { grants, target, patch, bindingCondition: null, usedGrants: decision.grants ?? [], humanEventKey: turnHuman?.eventKey ?? null, humanText: turnHuman?.text ?? null };
          } else {
            return authorizationRequired({ reason: 'action_not_authorized' });
          }
          // HF16-02：明确目标 revise/forget/release（无论 global/
          // project）与任一非 global 明确控制走版本化治理写入口；
          // 纯安全 global create 保留原合同（旧 Core 可用、不协商）。
          const guardedUpdate = args.action !== 'create' || args.scope !== 'global';
          const body = {
            operationId: `tool-${exec?.callId ?? randomUUID()}`,
            sourceId: state.sourceId,
            action: args.action,
            scope: args.scope,
            scopeId: args.scopeId,
            userAuthorized: true,
          };
          for (const k of ['targetId', 'expectedRevision', 'subjectKey', 'kind', 'text',
            'keywords', 'pinned', 'autoRecall', 'validFromMs', 'validToMs', 'claim',
            'reason', 'controlId']) {
            if (args[k] !== undefined) body[k] = args[k];
          }
          // 元数据-only revise（仅 keywords/pinned/autoRecall/reason）不
          // 强制新事实证据、不把授权消息当事实证据；create 与内容修订
          // （text/kind/区间/claim）必须携当轮真实证据，取不到结构化
          // 未提交，绝不悄悄落无证据版本。forget/release 不携证据。
          const metadataOnlyRevise = args.action === 'revise'
            && args.text === undefined && args.kind === undefined
            && args.validFromMs === undefined && args.validToMs === undefined
            && (args.claim === undefined || args.claim === null);
          const needsCurrentEvidence = args.action === 'create'
            || (args.action === 'revise' && !metadataOnlyRevise);
          if (needsCurrentEvidence) {
            const acquired = await acquireCurrentTurnEvidence({
              collector, state, config,
              conversationId: ctx.conversationId, degraded: ctx.degraded, turnHuman,
              role: args.claim?.relation === 'correction' ? 'correction' : 'direct',
              signal: exec?.signal,
            });
            if (!acquired.ok) {
              const epoch = acquired.reason === 'epoch_changed';
              return localError({
                status: epoch ? 'resync_required' : 'evidence_pending',
                type: epoch ? 'version_conflict' : 'evidence_pending',
                code: acquired.reason,
                message: epoch
                  ? '检测到 Core 数据库历史代次变化，正在重新对账；本次写入未提交，请稍后重试。'
                  : '当轮真人证据尚未确认摄入（ACK/映射不可得），本次写入未提交；请稍后在同一授权轮次内重试，不要改走 create 建并列记录。',
                context: { reason: acquired.reason, committed: false },
                nextStep: epoch
                  ? '等待重新对账后，重新读取目标版本再以新代次有限重试；不要用旧代次证据强写。'
                  : '保留同一目标与修订内容，待当轮消息摄入确认后有限重试；不要补造 eventId/quote，也不要新建并列事实。',
                retryable: acquired.retryable, terminal: !acquired.retryable,
                legacy: { reason: acquired.reason, committed: false },
              });
            }
            body.evidenceRefs = acquired.evidenceRefs;
            body.restoreEpoch = acquired.restoreEpoch;
          } else {
            // A04：依赖既有事件映射前先核对身份与代次；旧代次映射一律不得使用。
            await collector.recheckIdentity?.();
            if (ctx.conversationId !== null && typeof state.syncStateValid === 'function'
              && !state.syncStateValid(ctx.conversationId)) {
              return localError({
                status: 'resync_required', type: 'version_conflict', code: 'epoch_changed',
                message: '检测到 Core 数据库历史代次变化，正在重新对账；本次写入未执行，请稍后重试。',
                nextStep: '等待重新对账后，重新读取目标版本再以新代次有限重试；不要用旧代次证据强写。',
                retryable: true, legacy: { reason: 'epoch_changed' },
              });
            }
          }
          // HF16-01 写前复核：同一真人 turn 仍 live/未 ended、身份
          // 代次未变化，授权与事实证据分开记录；turn 已切换或
          // epoch 已变时零写，不把旧授权带到新轮次/新代次。
          if (targetAuthorization !== undefined) {
            const freshTurn = collector.turnHuman(ctx.conversationId);
            const turnStillValid = freshTurn !== null && freshTurn.live === true
              && freshTurn.ended !== true
              && (turnHuman?.eventKey === undefined
                || freshTurn.eventKey === turnHuman.eventKey);
            const currentEpoch = typeof state.coreIdentity?.restoreEpoch === 'string'
              && state.coreIdentity.restoreEpoch.length > 0
              ? state.coreIdentity.restoreEpoch : null;
            if (!turnStillValid
              || (currentEpoch !== null
                && currentEpoch !== targetAuthorization.restoreEpoch)
              || (body.restoreEpoch !== undefined
                && body.restoreEpoch !== targetAuthorization.restoreEpoch)) {
              return localError({
                status: 'authorization_required', type: 'permission_denied',
                code: 'authorization_required',
                message: '授权轮次或 Core 代次在写前已变化，未执行明确记忆控制（零写入）；请在当前轮次重新明确授权。',
                context: { reason: 'turn_or_epoch_changed', committed: false },
                terminal: true,
                legacy: { reason: 'turn_or_epoch_changed', committed: false },
              });
            }
          }
          // HF18/HF21-01 发送前再核：组装 body 的 target/scope/
          // version/action/patch 与 grant 终判一致，且仍是同一
          // 真人事件（eventKey+原文）、同一动作、同一 proposal
          // （body 全部业务字段与 args 逐项相等）、同一组真正
          // 使用的 grants；后续默认值/类型转换不得改变受控
          // 事实。不一致零写、不发写请求、不消耗 operationId。
          if (grantContext !== null) {
            const freshTurn = collector.turnHuman(ctx.conversationId);
            const sameHumanEvent = freshTurn !== null
              && freshTurn.live === true && freshTurn.ended !== true
              && (grantContext.humanEventKey === null
                || freshTurn.eventKey === grantContext.humanEventKey)
              && freshTurn.text === grantContext.humanText;
            const bodyPatch = grantContext.patch.filter((c) => {
              if (c.field === 'text') return body.text === c.value;
              if (c.field === 'pinned') return body.pinned === c.value;
              if (c.field === 'autoRecall') return body.autoRecall === c.value;
              if (c.field === 'validFromMs') return body.validFromMs === c.value;
              if (c.field === 'validToMs') return body.validToMs === c.value;
              if (c.field === 'keywords') return JSON.stringify(body.keywords) === JSON.stringify(c.value);
              if (c.field === 'kind') return body.kind === c.value;
              if (c.field === 'claim') return JSON.stringify(body.claim ?? null) === JSON.stringify(c.value ?? null);
              if (c.field === 'targetId') return body.targetId === c.value;
              if (c.field === 'controlId') return body.controlId === c.value;
              return false;
            });
            const proposalFields = ['targetId', 'expectedRevision',
              'subjectKey', 'kind', 'text', 'keywords', 'pinned',
              'autoRecall', 'validFromMs', 'validToMs', 'claim',
              'reason', 'controlId'];
            const sameProposal = proposalFields.every((k) => (
              JSON.stringify(body[k] ?? null) === JSON.stringify(args[k] ?? null)));
            const recheck = decideWrite({
              config, turnHuman: freshTurn, operation: 'memory',
              degraded: ctx.degraded,
              action: args.action,
              target: { ...grantContext.target, actualPatch: grantContext.patch },
            });
            const grantKey = (g) => JSON.stringify([
              g.action, g.slot, g.scopeHint ?? null, g.sentenceIndex,
              g.clause, g.factGroup ?? null, g.inheritFact === true,
              g.changes ?? [],
            ]);
            const sameUsedGrants = JSON.stringify(
              (recheck.grants ?? []).map(grantKey).sort())
              === JSON.stringify(
                (grantContext.usedGrants ?? []).map(grantKey).sort());
            const bodyConsistent = bodyPatch.length === grantContext.patch.length
              && body.action === args.action && body.scope === args.scope
              && body.scopeId === args.scopeId
              && (args.action === 'create'
                ? body.subjectKey === grantContext.target.subjectKey
                : args.action === 'release'
                  ? body.controlId === grantContext.target.id
                  : (body.targetId === grantContext.target.id
                    && body.expectedRevision === grantContext.target.revision));
            const bindingConsistent = JSON.stringify(recheck.bindingCondition ?? null)
              === JSON.stringify(grantContext.bindingCondition ?? null)
              && JSON.stringify(targetAuthorization?.bindingCondition ?? null)
                === JSON.stringify(grantContext.bindingCondition ?? null);
            if (!sameHumanEvent || !sameProposal || !sameUsedGrants
              || !recheck.authorized || !bodyConsistent || !bindingConsistent) {
              return authorizationRequired(
                { reason: recheck.reason ?? 'field_not_authorized' });
            }
          }
          try {
            if (!guardedUpdate) {
              const { data: receipt, meta: updateMeta } = await callWithMeta(
                'POST', '/v1/memory/update', { body, signal: exec?.signal });
              noteResponseMeta(updateMeta);
              return { receipt };
            }
            // HF16-01 接缝：目标级授权声明由上方目标核验/授权判定
            // 构造，经 guardedMutation 透传 envelope（模型 args
            // 不可声明，见上方拒绝清单）；create 为 undefined。
            const sent = await guardedMutation({
              ctx, signal: exec?.signal, operation: 'memory_update',
              level: args.scope !== 'global' ? 'scoped' : 'global',
              request: body, controlLabel: '明确记忆控制',
              targetAuthorization,
              idContext: { operationId: body.operationId },
              reconcileHint: '重新连接正确版本 Core 后以原 operationId 核对目标当前 revision/状态再决定，不要换 operationId 重提。',
            });
            if (!sent.ok) return sent.error;
            return { receipt: sent.data };
          } catch (err) {
            if (err?.code === 'EPOCH_MISMATCH') {
              await collector.recheckIdentity?.();
              return localError({
                status: 'resync_required', type: 'version_conflict', code: 'EPOCH_MISMATCH',
                message: 'Core 拒绝了过期代次的证据引用；已触发重新对账，请稍后重试。',
                nextStep: '等待重新对账后重新读取证据与目标版本，再有限重试；不要原样重提旧代次引用。',
                retryable: true, legacy: { reason: 'epoch_mismatch' },
              });
            }
            throw err;
          }
        });
      },
    }),

    tool({
      name: 'task.list',
      description: '列出任务（标题/状态/revision/进度）；列表类直接用，返回充分即答，不逐项 task_get。',
      parameters: obj({
        projectId: str('项目 ID。'),
        state: { type: 'string', enum: ['active', 'paused', 'done', 'cancelled'], description: '任务状态。' },
        limit: int('返回条数上限。'),
        cursor: str('分页游标。'),
      }),
      async execute(args, exec) {
        return run('task.list', exec, async () => {
          const query = {};
          for (const k of ['projectId', 'state', 'limit', 'cursor']) if (args[k] !== undefined) query[k] = args[k];
          const result = await guardedCall('GET', '/v1/tasks', { query, signal: exec?.signal });
          return { result };
        });
      },
    }),

    tool({
      name: 'task.get',
      description: '任务详情；仅列表缺项/冲突/更新前核验时用，列表已充分不逐项读。',
      parameters: obj({ taskId: str('任务 ID。') }, ['taskId']),
      async execute(args, exec) {
        return run('task.get', exec, async () => {
          const result = await guardedCall('GET', `/v1/tasks/${encodeURIComponent(String(args.taskId))}`, {
            signal: exec?.signal,
          });
          return { task: result };
        });
      },
    }),

    tool({
      name: 'task.update',
      description:
        '更新任务（用最新 revision）；无当轮授权只能追加 uncertain 进度。',
      parameters: obj({
        taskId: str('任务 ID。'),
        expectedRevision: int('期望版本号。', 1, Number.MAX_SAFE_INTEGER),
        title: str('新标题。'),
        goal: str('新目标。'),
        state: { type: 'string', enum: ['active', 'paused', 'done', 'cancelled'], description: '新状态。' },
        progressConfirmed: { type: 'array', items: { type: 'string' }, description: '已确认进度条目。' },
        progressUncertain: { type: 'array', items: { type: 'string' }, description: '待确认进度条目。' },
        progressRemaining: { type: 'array', items: { type: 'string' }, description: '剩余工作条目。' },
        pendingNextStep: str('下一步。'),
        pendingBlocking: str('阻塞原因。'),
      }, ['taskId', 'expectedRevision']),
      async execute(args, exec) {
        return run('task.update', exec, async (ctx) => {
          const identityError = identityGateError(ctx, '任务更新');
          if (identityError !== null) return identityError;
          const turnHuman = collector.turnHuman(ctx.conversationId);
          const TASK_UPDATE_FIELDS = new Set(['taskId', 'expectedRevision',
            'title', 'goal', 'state', 'progressConfirmed', 'progressUncertain',
            'progressRemaining', 'pendingNextStep', 'pendingBlocking']);
          for (const k of Object.keys(args)) {
            if (!TASK_UPDATE_FIELDS.has(k)) {
              return localError({
                status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
                message: `${k} 不是 task_update 支持字段，未执行任务更新（零写入）。`,
                context: { field: k }, legacy: { field: k },
              });
            }
          }
          const patch = {};
          if (args.title !== undefined) patch.title = args.title;
          if (args.goal !== undefined) patch.goal = args.goal;
          if (args.state !== undefined) patch.state = args.state;
          const progress = {};
          if (args.progressConfirmed !== undefined) progress.confirmed = args.progressConfirmed;
          if (args.progressUncertain !== undefined) progress.uncertain = args.progressUncertain;
          if (args.progressRemaining !== undefined) progress.remaining = args.progressRemaining;
          if (Object.keys(progress).length > 0) patch.progress = progress;
          const pending = {};
          if (args.pendingNextStep !== undefined) pending.nextStep = args.pendingNextStep;
          if (args.pendingBlocking !== undefined) pending.blocking = args.pendingBlocking;
          if (Object.keys(pending).length > 0) patch.pending = pending;
          if (Object.keys(patch).length === 0) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'invalid_input',
              message: '至少需要一个可更新字段。',
            });
          }
          // HF18 task 统一管线：以真实任务前态计算实际变化；
          // state/title/goal 控制变化须 grant 完整槽+精确值覆盖
          // 且标题在完整可见列表无重复，否则全拒零写（不降权
          // 发送让 Core 对 inferred 任务照样执行）。纯 uncertain
          // 进度保留未授权普通路径。
          const hasControlField = args.title !== undefined
            || args.goal !== undefined || args.state !== undefined;
          let taskDetail = null;
          try {
            const result = await guardedCall(
              'GET', `/v1/tasks/${encodeURIComponent(String(args.taskId))}`,
              { signal: exec?.signal });
            taskDetail = isObj(result?.task) ? result.task : result;
            if (!isObj(taskDetail)
              || String(taskDetail.taskId ?? taskDetail.id) !== String(args.taskId)
              || typeof taskDetail.title !== 'string'
              || typeof taskDetail.goal !== 'string'
              || typeof taskDetail.state !== 'string'
              || !Number.isSafeInteger(taskDetail.revision)) {
              taskDetail = null;
            }
          } catch {
            taskDetail = null;
          }
          if (taskDetail === null && hasControlField) {
            return localError({
              status: 'target_verification_unavailable', type: 'unavailable',
              code: 'target_verification_unavailable',
              message: '无法核验任务真实前态，未执行任务控制更新（零写入）。',
              context: { reason: 'task_detail_unavailable', committed: false },
              retryable: true, legacy: { reason: 'task_detail_unavailable', committed: false },
            });
          }
          const actualPatch = [];
          if (taskDetail !== null) {
            if (args.title !== undefined && args.title !== taskDetail.title) {
              actualPatch.push({ field: 'task_title', value: args.title });
            }
            if (args.goal !== undefined && args.goal !== taskDetail.goal) {
              actualPatch.push({ field: 'task_goal', value: args.goal });
            }
            if (args.state !== undefined && args.state !== taskDetail.state) {
              actualPatch.push({ field: 'state', value: args.state });
            }
            const segDiff = (next, cur) => JSON.stringify(next ?? null)
              !== JSON.stringify(cur ?? null);
            if (args.progressConfirmed !== undefined
              && segDiff(args.progressConfirmed, taskDetail.progress?.confirmed)) {
              actualPatch.push({ field: 'progress_confirmed', value: args.progressConfirmed });
            }
            if (args.progressRemaining !== undefined
              && segDiff(args.progressRemaining, taskDetail.progress?.remaining)) {
              actualPatch.push({ field: 'progress_remaining', value: args.progressRemaining });
            }
            if (args.progressUncertain !== undefined
              && segDiff(args.progressUncertain, taskDetail.progress?.uncertain)) {
              actualPatch.push({ field: 'progress_uncertain', value: args.progressUncertain });
            }
            if (args.pendingNextStep !== undefined
              && args.pendingNextStep !== (taskDetail.pending?.nextStep ?? undefined)) {
              actualPatch.push({ field: 'pending_next', value: args.pendingNextStep });
            }
            if (args.pendingBlocking !== undefined
              && args.pendingBlocking !== (taskDetail.pending?.blocking ?? undefined)) {
              actualPatch.push({ field: 'pending_blocking', value: args.pendingBlocking });
            }
          }
          // HF19 §3.3：actualPatch 空不直接 noChange；先求真人
          // desired state 并核验申请字段，未达成拒绝不虚假成功。
          const requestedPatch = [];
          if (args.title !== undefined) requestedPatch.push({ field: 'task_title', value: args.title });
          if (args.goal !== undefined) requestedPatch.push({ field: 'task_goal', value: args.goal });
          if (args.state !== undefined) requestedPatch.push({ field: 'state', value: args.state });
          if (args.progressConfirmed !== undefined) requestedPatch.push({ field: 'progress_confirmed', value: args.progressConfirmed });
          if (args.progressRemaining !== undefined) requestedPatch.push({ field: 'progress_remaining', value: args.progressRemaining });
          if (args.progressUncertain !== undefined) requestedPatch.push({ field: 'progress_uncertain', value: args.progressUncertain });
          if (args.pendingNextStep !== undefined) requestedPatch.push({ field: 'pending_next', value: args.pendingNextStep });
          if (args.pendingBlocking !== undefined) requestedPatch.push({ field: 'pending_blocking', value: args.pendingBlocking });
          const controlChanges = actualPatch.filter(
            (c) => ['state', 'task_title', 'task_goal'].includes(c.field));
          let decision = { authorized: false, reason: 'no_authorization_phrase' };
          const prelim = preliminaryIntent({
            config, turnHuman, operation: 'task', degraded: ctx.degraded,
          });
          if (prelim.status === 'needs_target_resolution' && taskDetail !== null) {
            const grants = parseHumanControlIntent(
              turnHuman.text, config.writeAuthorizationPhrases);
            const allTasks = await fetchCompleteList(exec?.signal, '/v1/tasks', 'tasks');
            if (allTasks === null) {
              if (controlChanges.length > 0) {
                return localError({
                  status: 'target_verification_unavailable', type: 'unavailable',
                  code: 'target_verification_unavailable',
                  message: '无法完整核验任务列表唯一性（分页截断/超时），未执行任务控制更新（零写入）。',
                  context: { reason: 'task_list_unavailable', committed: false },
                  retryable: true, legacy: { reason: 'task_list_unavailable', committed: false },
                });
              }
            } else {
              const bindingProofs = listSlotProofs(grants, allTasks,
                (t) => (typeof (t.taskId ?? t.id) === 'string' ? (t.taskId ?? t.id) : ''),
                (t) => [t.title].filter((v) => typeof v === 'string'),
                'task',
                (t) => ({
                  revision: Number.isSafeInteger(t.revision) ? t.revision : undefined,
                  targetStatus: typeof t.state === 'string' ? t.state : '',
                }));
              if (bindingProofs === null) {
                if (controlChanges.length > 0) {
                  return localError({
                    status: 'target_verification_unavailable', type: 'unavailable',
                    code: 'target_verification_unavailable',
                    message: '任务列表含畸形行，无法完整核验唯一性，未执行任务控制更新（零写入）。',
                    context: { reason: 'task_list_unavailable', committed: false },
                    retryable: true, legacy: { reason: 'task_list_unavailable', committed: false },
                  });
                }
              } else {
                decision = decideWrite({
                  config, turnHuman, operation: 'task', degraded: ctx.degraded,
                  action: 'task_update',
                  target: {
                    id: String(args.taskId), revision: taskDetail.revision,
                    title: taskDetail.title, goal: taskDetail.goal,
                    state: taskDetail.state,
                    identityDescriptors: [taskDetail.title],
                    actualPatch, requestedPatch, bindingProofs,
                    requireBindingProof: true,
                  },
                });
              }
            }
          }
          if (taskDetail !== null && actualPatch.length === 0) {
            // 真 noChange：desired 已达成（decision.noChange），或
            // 无真人 desired 未达成且申请与当前一致（普通重提）。
            // desired 未达成/额外未授权申请字段拒绝，零写。
            if (decision.noChange === true
              || !['intent_not_satisfied', 'field_not_authorized',
                'target_ambiguous'].includes(decision.reason)) {
              return {
                receipt: {
                  action: 'update', task: taskDetail,
                  replayed: true, noChange: true,
                },
              };
            }
            return localError({
              status: 'authorization_required', type: 'permission_denied',
              code: 'authorization_required',
              message: decision.reason === 'intent_not_satisfied'
                ? `用户目标尚未达成，申请未实现该目标，未执行任务更新（零写入）；拟更新的真实任务是「${taskDetail.title}」（当前状态 ${taskDetail.state}）。请按用户原话纠正提交值后重试，无需用户重述。`
                : `申请含未授权字段，未执行任务更新（零写入）；拟更新的真实任务是「${taskDetail.title}」。`,
              context: { reason: decision.reason, committed: false, action: 'task_update' },
              terminal: true, legacy: { reason: decision.reason, committed: false },
            });
          }
          if (!decision.authorized && controlChanges.length > 0) {
            return localError({
              status: decision.reason === 'target_verification_unavailable'
                ? 'target_verification_unavailable' : 'authorization_required',
              type: 'permission_denied', code: 'authorization_required',
              message: `缺少针对该任务、动作与字段值的当轮明确授权，未执行任务控制更新（零写入）；拟更新的真实任务是「${taskDetail?.title ?? ''}」。请用户明确说出完整任务标题与目标状态/新值后重试，不要改走其他工具绕过。`,
              context: { reason: decision.reason, committed: false, action: 'task_update' },
              terminal: true, legacy: { reason: decision.reason, committed: false },
            });
          }
          if (patch.pending !== undefined) {
            patch.pending.needsObservation = decision.authorized ? false : true;
          }
          const fieldKeys = Object.keys(patch).filter((k) => ['title', 'goal', 'state', 'progress', 'pending'].includes(k));
          // A04：依赖既有事件映射前先核对身份与代次
          await collector.recheckIdentity();
          if (!state.syncStateValid(ctx.conversationId)) {
            return localError({
              status: 'resync_required', type: 'version_conflict', code: 'epoch_changed',
              message: '检测到 Core 数据库历史代次变化，正在重新对账；本次更新未执行，请稍后重试。',
              nextStep: '等待重新对账后，重新读取目标版本再以新代次有限重试；不要用旧代次证据强写。',
              retryable: true, legacy: { reason: 'epoch_changed' },
            });
          }
          // HF8-01 按 eventKey 精确映射（不以最近 ACK 代替当轮事件）。
          const taskEventId = turnHuman !== null
            ? exactHumanEventId(state, ctx.conversationId, turnHuman.eventKey) : null;
          const evidenceRefs = [];
          if (taskEventId !== null && turnHuman !== null) {
            const quote = quoteOf(turnHuman.text);
            for (const fieldKey of fieldKeys) evidenceRefs.push({ eventId: taskEventId, quote, fieldKey });
          }
          const body = {
            operationId: `tool-${exec?.callId ?? randomUUID()}`,
            sourceId: state.sourceId,
            action: 'update',
            taskId: String(args.taskId),
            expectedRevision: Number(args.expectedRevision),
            patch,
            evidenceRefs,
            userAuthorized: decision.authorized,
          };
          if (ctx.conversationId !== null) {
            body.lastConversation = { sourceId: state.sourceId, conversationId: ctx.conversationId };
          }
          if (evidenceRefs.length > 0) body.restoreEpoch = state.coreIdentity.restoreEpoch;
          // HF21-03：授权写携内部 bindingCondition 供 Core 原事务
          // 同集复核（模型 args 无此字段、未知字段已拒绝）。名称
          // 派生（title）遇无 capability 旧 Core 零写拒绝不发送；
          // 精确真人 ID 无 capability 时走 legacy 独立通路不携
          // proof（旧 Core 不识新字段）。普通 progress/pending
          // 自治（未授权）不协商、不携 proof，原合同不变。
          if (decision.authorized) {
            const cond = decision.bindingCondition;
            const proof = decision.bindingProof;
            if (!isObj(cond) || !['exact_id', 'title'].includes(cond.mode)
              || typeof cond.slot !== 'string' || cond.slot.length === 0
              || !isObj(proof) || String(proof.targetId) !== String(args.taskId)
              || proof.bindingMode !== cond.mode
              || typeof proof.targetStatus !== 'string') {
              return localError({
                status: 'target_verification_unavailable', type: 'unavailable',
                code: 'target_verification_unavailable',
                message: '无法构造可信任务名称绑定证明，未执行任务控制更新（零写入）。',
                context: { reason: 'task_binding_proof_unavailable', committed: false },
                retryable: true, legacy: { reason: 'task_binding_proof_unavailable', committed: false },
              });
            }
            const bindingReady = await taskProjectBindingReady(exec?.signal);
            if (!bindingReady && cond.mode !== 'exact_id') {
              return localError({
                status: 'upgrade_required', type: 'unavailable',
                code: 'upgrade_required',
                message: '当前 Core 未声明任务/项目名称绑定事务断言能力（旧 Core），名称派生的任务控制更新已零写拒绝；请升级 Core 至一致版本，或由用户说出完整任务 ID 后重试，不要改走其他工具绕过。',
                context: { reason: 'task_project_binding_assertion_unavailable', committed: false, action: 'task_update' },
                terminal: true,
                legacy: { reason: 'task_project_binding_assertion_unavailable', committed: false },
              });
            }
            if (bindingReady) {
              body.bindingCondition = {
                version: 1,
                mode: cond.mode,
                slot: cond.slot,
                targetId: String(args.taskId),
                scopeHint: cond.scopeHint ?? null,
                callerSourceId: state.sourceId,
                expectedRevision: Number(args.expectedRevision),
                expectedStatus: proof.targetStatus,
                ...(ctx.conversationId !== null
                  ? { conversation: { sourceId: state.sourceId, conversationId: ctx.conversationId } }
                  : {}),
                ...(typeof state.coreIdentity?.restoreEpoch === 'string'
                  && state.coreIdentity.restoreEpoch.length > 0
                  ? { restoreEpoch: state.coreIdentity.restoreEpoch } : {}),
              };
            }
          }
          try {
            const receipt = await guardedCall('POST', '/v1/tasks', { body, signal: exec?.signal });
            return { receipt };
          } catch (err) {
            if (isBindingRejection(err)) return bindingRejectionError(err, 'task_update');
            if (err?.code === 'EPOCH_MISMATCH') {
              await collector.recheckIdentity();
              return localError({
                status: 'resync_required', type: 'version_conflict', code: 'EPOCH_MISMATCH',
                message: 'Core 拒绝了过期代次的证据引用；已触发重新对账，请稍后重试。',
                nextStep: '等待重新对账后重新读取证据与目标版本，再有限重试；不要原样重提旧代次引用。',
                retryable: true, legacy: { reason: 'epoch_mismatch' },
              });
            }
            throw err;
          }
          return { receipt, userAuthorized: decision.authorized };
        }, (data) => {
          // 更新证据：目标任务 ID、更新前后 revision 与更新后的实际状态，
          // 供实机核对器判定「更新是否真的生效」（不得用 updated_ms 与证据时间比较）。
          const task = data?.receipt?.task ?? null;
          const progress = task?.progress ?? null;
          const count = (v) => (Array.isArray(v) ? v.length : null);
          return {
            prevRevision: Number(args.expectedRevision),
            newRevision: typeof task?.revision === 'number' ? task.revision : null,
            afterState: typeof task?.state === 'string' ? task.state : null,
            afterProgressConfirmed: progress === null ? null : count(progress.confirmed),
            afterProgressUncertain: progress === null ? null : count(progress.uncertain),
            afterProgressRemaining: progress === null ? null : count(progress.remaining),
            patchedFields: fieldKeysOf(args),
          };
        });
      },
    }),

    tool({
      name: 'project.list',
      description: '列出项目，确认当前工作归属。',
      parameters: obj({
        status: { type: 'string', enum: ['active', 'archived'], description: '项目状态。' },
        limit: int('返回条数上限。'),
        cursor: str('分页游标。'),
      }),
      async execute(args, exec) {
        return run('project.list', exec, async () => {
          const query = {};
          for (const k of ['status', 'limit', 'cursor']) if (args[k] !== undefined) query[k] = args[k];
          const result = await guardedCall('GET', '/v1/projects', { query, signal: exec?.signal });
          return { result };
        });
      },
    }),

    tool({
      name: 'project.bind',
      description:
        '用户当轮明确要求且说出绑定授权短语时，把当前会话绑定到已有项目；不能创建/改名/归档项目。',
      parameters: obj({
        projectId: str('已存在的项目 ID（用 project.list 查询）。'),
      }, ['projectId']),
      async execute(args, exec) {
        return run('project.bind', exec, async (ctx) => {
          const identityError = identityGateError(ctx, '项目绑定');
          if (identityError !== null) return identityError;
          const turnHuman = collector.turnHuman(ctx.conversationId);
          for (const k of Object.keys(args)) {
            if (k !== 'projectId') {
              return localError({
                status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
                message: `${k} 不是 project_bind 支持字段，未执行绑定（零写入）。`,
                context: { field: k }, legacy: { field: k },
              });
            }
          }
          // HF18 bind 统一管线：完整可见项目列表证明名称/别名
          // 唯一，截断/超时未核验拒绝；完整槽精确相等。
          const prelim = preliminaryIntent({
            config, turnHuman, operation: 'project_bind', degraded: ctx.degraded,
          });
          let decision = { authorized: false, reason: prelim.reason ?? 'no_authorization_phrase' };
          if (prelim.status === 'needs_target_resolution') {
            const grants = parseHumanControlIntent(
              turnHuman.text, config.projectBindAuthorizationPhrases);
            const allProjects = await fetchCompleteList(
              exec?.signal, '/v1/projects', 'projects');
            if (allProjects === null) {
              decision = { authorized: false, reason: 'target_verification_unavailable' };
            } else {
              const found = allProjects.find(
                (i) => isObj(i) && String(i.projectId ?? i.id) === String(args.projectId));
              const bindingProofs = listSlotProofs(grants, allProjects,
                (i) => (typeof (i.projectId ?? i.id) === 'string' ? (i.projectId ?? i.id) : ''),
                (i) => (typeof i.name === 'string' && i.name.length > 0
                  && (i.aliases === undefined
                    || (Array.isArray(i.aliases)
                      && i.aliases.every((a) => typeof a === 'string' && a.length > 0)))
                  ? [i.name, ...(i.aliases ?? [])] : []),
                'project',
                (i) => ({
                  targetStatus: typeof i.status === 'string' ? i.status : '',
                }));
              if (bindingProofs === null) {
                decision = { authorized: false, reason: 'target_verification_unavailable' };
              } else {
                decision = decideWrite({
                  config, turnHuman, operation: 'project_bind', degraded: ctx.degraded,
                  action: 'bind',
                  target: {
                    id: String(args.projectId),
                    status: typeof found?.status === 'string' ? found.status : undefined,
                    identityDescriptors: found === undefined ? []
                      : [found.name, ...(Array.isArray(found.aliases) ? found.aliases : [])]
                        .filter((d) => typeof d === 'string' && d.length > 0),
                    actualPatch: [], bindingProofs, requireBindingProof: true,
                  },
                });
              }
            }
          }
          if (!decision.authorized) {
            return localError({
              status: decision.reason === 'target_verification_unavailable'
                ? 'target_verification_unavailable' : 'authorization_required',
              type: 'permission_denied', code: 'authorization_required',
              message: '绑定会话需要用户在当轮明确授权该项目（绑定专用授权短语+完整项目名称/ID，且名称在可见项目中唯一）；取不到可信授权时请用所有者 CLI 完成绑定。不要改走其他工具绕过。',
              context: { reason: decision.reason, committed: false, action: 'bind' }, terminal: true,
              legacy: { reason: decision.reason },
            });
          }
          // HF21-03：同 task_update——名称/别名派生绑定携内部
          // bindingCondition 供 Core 原事务同集复核；无 capability
          // 旧 Core 零写拒绝不发送，精确真人 ID legacy 兼容。
          // 当前会话身份已由 identityGateError 核验（可信 caller），
          // conversation 只绑自身来源当前会话。
          const cond = decision.bindingCondition;
          const proof = decision.bindingProof;
          if (!isObj(cond) || !['exact_id', 'project_name_or_alias'].includes(cond.mode)
            || typeof cond.slot !== 'string' || cond.slot.length === 0
            || !isObj(proof) || String(proof.targetId) !== String(args.projectId)
            || proof.bindingMode !== cond.mode
            || typeof proof.targetStatus !== 'string'
            || typeof ctx.conversationId !== 'string' || ctx.conversationId.length === 0) {
            return localError({
              status: 'target_verification_unavailable', type: 'unavailable',
              code: 'target_verification_unavailable',
              message: '无法构造可信项目名称绑定证明，未执行绑定（零写入）。',
              context: { reason: 'project_binding_proof_unavailable', committed: false, action: 'bind' },
              retryable: true, legacy: { reason: 'project_binding_proof_unavailable', committed: false },
            });
          }
          const bindingReady = await taskProjectBindingReady(exec?.signal);
          if (!bindingReady && cond.mode !== 'exact_id') {
            return localError({
              status: 'upgrade_required', type: 'unavailable',
              code: 'upgrade_required',
              message: '当前 Core 未声明任务/项目名称绑定事务断言能力（旧 Core），名称派生的项目绑定已零写拒绝；请升级 Core 至一致版本，或由用户说出完整项目 ID 后重试，不要改走其他工具绕过。',
              context: { reason: 'task_project_binding_assertion_unavailable', committed: false, action: 'bind' },
              terminal: true,
              legacy: { reason: 'task_project_binding_assertion_unavailable', committed: false },
            });
          }
          const bindBody = {
            operationId: `tool-${exec?.callId ?? randomUUID()}`,
            sourceId: state.sourceId,
            action: 'bind',
            projectId: String(args.projectId),
            // 只绑定自身来源的当前会话；Core 会拒绝跨来源绑定与 create/update/archive。
            conversation: { sourceId: state.sourceId, conversationId: ctx.conversationId },
            userAuthorized: true,
            ...(bindingReady ? {
              bindingCondition: {
                version: 1,
                mode: cond.mode,
                slot: cond.slot,
                targetId: String(args.projectId),
                scopeHint: cond.scopeHint ?? null,
                callerSourceId: state.sourceId,
                expectedStatus: proof.targetStatus,
                conversation: { sourceId: state.sourceId, conversationId: ctx.conversationId },
                ...(typeof state.coreIdentity?.restoreEpoch === 'string'
                  && state.coreIdentity.restoreEpoch.length > 0
                  ? { restoreEpoch: state.coreIdentity.restoreEpoch } : {}),
              },
            } : {}),
          };
          try {
            const receipt = await guardedCall('POST', '/v1/projects', {
              body: bindBody,
              signal: exec?.signal,
            });
            return { receipt };
          } catch (err) {
            if (isBindingRejection(err)) return bindingRejectionError(err, 'bind');
            if (err?.code === 'UNAUTHORIZED') {
              return localError({
                status: 'owner_authorization_required', type: 'permission_denied', code: 'UNAUTHORIZED',
                message: 'Core 拒绝了这次绑定；请用所有者 CLI 完成绑定。', terminal: true,
              });
            }
            throw err;
          }
        });
      },
    }),

    ...(config.collaborativeEnabled === true ? [
    tool({
      name: 'memory.manage',
      structuredRender: true,
      description: '协作新增/更新合法事实：批量 create/correct/supersede/attach_evidence/consolidate/retire（必填见 schema）；先 memory_evidence 取证，不需请记住。deferred=整批未提交，同 batchId/opId 重提；review/rejected 依 guidance/nextStep，不改走 create。不能遗忘/删除/跨作用域。',
      parameters: memoryManageParameters(),
      async execute(args, exec) {
        return run('memory.manage', exec, async (ctx) => {
          const identityError = identityGateError(ctx, '协作写入');
          if (identityError !== null) return identityError;
          if (args.receiptOffset !== undefined) {
            // HF15-01 回执读：未知 batch scope 不能假装 global。统一
            // 治理未就绪（旧 Core/未绑定）不发送、不返回旧全量回执，
            // 明确 unavailable；就绪时携可信 caller 且本次响应须带
            // scoped proof，否则治理回执不进模型（total/标识全剥离）。
            const gov = await governanceContext(ctx, exec?.signal, 'scoped');
            if (!gov.scopedProtocol) return governanceUnavailable('协作回执');
            const { data: page, proofOk } = await governedCall(
              gov, 'POST', '/v1/memory/manage/receipt', {
                body: {
                  batchId: String(args.batchId), sourceId: state.sourceId,
                  offset: args.receiptOffset, ...(args.receiptLimit !== undefined ? { limit: args.receiptLimit } : {}),
                  ...(gov.callerContext !== null ? { callerContext: gov.callerContext } : {}),
                },
                signal: exec?.signal,
              });
            if (!proofOk) return governanceUnavailable('协作回执', 'scoped_proof_missing');
            const pageGuidance = manageResultGuidance(page);
            return pageGuidance === null ? { result: page } : { result: page, guidance: pageGuidance };
          }
          // RB03 预校验：与 Core 合同同一矩阵，非法参数不调用 Core、不改 DB；
          // 合法请求（含可选字段显式 null 等旧客户端形态）原样透传，不改幂等哈希。
          const invalidOp = validateManageOperations(args.batchId, args.operations);
          if (invalidOp !== null) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: invalidOp.message,
              nextStep: invalidOp.nextStep,
              context: { field: invalidOp.field, ...invalidOp.context },
              legacy: { field: invalidOp.field },
            });
          }
          // HF16-02：任一 op 非 global/未知 scope，或 target-bearing
          // （correct/supersede/attach_evidence/retire 等携 targetId，
          // 实际 target scope 声明不可证）→ 整批走版本化治理写入口
          // （mixed batch 不拆分）；纯 global create/consolidate 无
          // target 保留原合同，旧 Core 可用、不协商。
          const ops = Array.isArray(args.operations) ? args.operations : [];
          const manageScoped = ops.some((op) => !isObj(op) || op.scope !== 'global');
          const manageGuarded = manageScoped || ops.some((op) => isObj(op)
            && ((op.targetId !== undefined && op.targetId !== null)
              || ['correct', 'supersede', 'attach_evidence', 'retire'].includes(op.action)));
          await collector.flush?.();
          const body = {
            protocolVersion: 1,
            batchId: String(args.batchId),
            sourceId: state.sourceId,
            ...(state.coreIdentity?.restoreEpoch ? { restoreEpoch: state.coreIdentity.restoreEpoch } : {}),
            operations: args.operations,
          };
          let result;
          if (!manageGuarded) {
            const sent = await callWithMeta(
              'POST', '/v1/memory/manage', { body, signal: exec?.signal });
            noteResponseMeta(sent.meta);
            result = sent.data;
          } else {
            const sent = await guardedMutation({
              ctx, signal: exec?.signal, operation: 'memory_manage',
              level: manageScoped ? 'scoped' : 'global',
              request: body, controlLabel: '协作写入',
              idContext: { batchId: String(args.batchId) },
              // 丢响应只读对账：同 batchId receipt 阳性才 committed，
              // 不重放批次、不换 batchId/opId。
              reconcile: async () => {
                const gov = await governanceContext(ctx, exec?.signal, 'scoped');
                if (!gov.scopedProtocol) return null;
                const { data: page, proofOk } = await governedCall(
                  gov, 'POST', '/v1/memory/manage/receipt', {
                    body: {
                      batchId: String(args.batchId), sourceId: state.sourceId, offset: 0,
                      ...(gov.callerContext !== null ? { callerContext: gov.callerContext } : {}),
                    },
                    signal: exec?.signal,
                  });
                return proofOk && isObj(page) && page.committed === true ? page : null;
              },
              reconcileHint: '重新连接正确版本 Core 后以同 batchId 读 receipt 对账，不要换 batchId/opId 重提。',
            });
            if (!sent.ok) return sent.error;
            result = sent.data;
          }
          const guidance = manageResultGuidance(result);
          return guidance === null ? { result } : { result, guidance };
        });
      },
    }),
    tool({
      name: 'memory.evidence',
      structuredRender: true,
      description: '查询可引用真人证据（eventId+原文，quote 逐字片段）；带 target+revision 默认 linked_only 精确原文（echo evidenceScope），需本地+linked 显式 mixed，新事实不带 target。归纳用 detail currentRevision。',
      parameters: obj({
        targetMemoryId: str('目标记忆 ID（取其绑定证据）。'),
        targetRevision: int('目标精确 revision（与 targetMemoryId 同用）。', 1, 1000000),
        limit: int('条数上限（≤20）。', 1, 20),
        offset: int('分页偏移。', 0, 10000),
        viewId: { type: 'string', minLength: 1, maxLength: 512, description: '续页 viewId（上次回执原样，首读省略；stale 时丢弃从 offset=0 重读）。' },
        evidenceScope: { type: 'string', enum: ['mixed', 'linked_only'], description: '省略=有 target 默认 linked_only；mixed=本地+linked；linked_only=仅精确绑定证据。' },
      }),
      async execute(args, exec) {
        return run('memory.evidence', exec, async (ctx) => {
          const identityError = identityGateError(ctx, '证据查询', { requireConversation: false });
          if (identityError !== null) return identityError;
          // HF9-01 参数预校验：targetRevision 无目标/非法零 Core 调用结构化拒绝。
          if (args.targetRevision !== undefined
            && (!Number.isInteger(args.targetRevision) || args.targetRevision < 1)) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: 'targetRevision 必须是 ≥1 的整数。',
              context: { field: 'targetRevision' }, legacy: { field: 'targetRevision' },
            });
          }
          if (args.targetRevision !== undefined && !args.targetMemoryId) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: 'targetRevision 须与 targetMemoryId 同用。',
              context: { field: 'targetRevision' }, legacy: { field: 'targetRevision' },
            });
          }
          // HF14-05 参数预校验（非法零 Core 调用）：viewId/evidenceScope
          // 只属目标 linked 视图，无目标不猜测意图。
          if (args.viewId !== undefined && (typeof args.viewId !== 'string'
            || args.viewId.length === 0 || args.viewId.length > 512)) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: 'viewId 必须是上次 memory_evidence 回执原样的 1..512 字符字符串。',
              context: { field: 'viewId' }, legacy: { field: 'viewId' },
            });
          }
          if (args.evidenceScope !== undefined && !['mixed', 'linked_only'].includes(args.evidenceScope)) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: 'evidenceScope 必须是 mixed|linked_only。',
              context: { field: 'evidenceScope' }, legacy: { field: 'evidenceScope' },
            });
          }
          if ((args.viewId !== undefined || args.evidenceScope !== undefined) && !args.targetMemoryId) {
            return localError({
              status: 'invalid_input', type: 'invalid_input', code: 'INVALID_INPUT',
              message: 'viewId/evidenceScope 须与 targetMemoryId 同用。',
              context: { field: args.viewId !== undefined ? 'viewId' : 'evidenceScope' },
              legacy: { field: args.viewId !== undefined ? 'viewId' : 'evidenceScope' },
            });
          }
          const body = { conversationId: ctx.conversationId ?? undefined, sourceId: state.sourceId };
          // R03/HF8-01 可信当轮关联：共用当前轮证据辅助（有界 ACK 等待、
          // eventKey 精确映射、身份/代次与 turn 存活复核）；取不到则
          // currentStatus=unavailable，不猜当前事件。
          if (!ctx.degraded && ctx.conversationId !== null) {
            const turnHuman = collector.turnHuman?.(ctx.conversationId);
            if (turnHuman?.live === true) {
              const acquired = await acquireCurrentTurnEvidence({
                collector, state, config,
                conversationId: ctx.conversationId, degraded: ctx.degraded, turnHuman,
                signal: exec?.signal, waitMs: 500, requireQuote: false,
              });
              if (acquired.ok) {
                body.currentEventId = acquired.eventId;
                body.restoreEpoch = acquired.restoreEpoch;
              }
            } else {
              await collector.flush?.();
            }
          } else {
            await collector.flush?.();
          }
          if (args.limit !== undefined) body.limit = args.limit;
          if (args.offset !== undefined) body.offset = args.offset;
          // HF15-01/04：target 取证统一治理+精确默认。
          // - 已知 target（+revision）且未显式 mixed：Adapter 主动采用
          //   linked_only 精确范围（Core 声明支持时），回执 echo actual
          //   evidenceScope；显式 mixed 保持本地+linked 旧合同。
          // - 明确/默认精确视图不支持（旧 Core/binding_required/无可信
          //   caller/能力异常）不自动退 mixed/legacy 原文：明确
          //   linked_only 直接 unavailable；默认精确在旧 linked gate
          //   已验证 ready 时走旧 linked 合同（mixed，不冒充精确）。
          // - linked gate 未 ready 时绝不把 targetMemoryId 发给旧
          //   legacy 接口（R1 原文泄漏旁路）：只发本会话 local 证据
          //   请求，target 覆盖明确 unavailable。
          const trustedContext = !ctx.degraded && ctx.conversationId !== null
            && typeof state.sourceId === 'string' && state.sourceId.length > 0;
          let linkedSent = false;
          let linkedBlockReason = null;
          let pagingUnbound = false;
          let effectiveScope = null;
          let scopedProtocol = false;
          const explicitLinkedOnly = args.evidenceScope === 'linked_only';
          if (args.targetMemoryId) {
            const linkedOnlyUnavailable = (reason) => localError({
              status: 'evidence_unavailable', type: 'unavailable',
              code: 'evidence_linked_only_unsupported',
              message: `精确目标证据当前不可用（${reason}），未执行、不以 mixed/legacy 原文冒充 linked_only；可升级并绑定 Core 后重读，或由任务侧另行明确选择 mixed/local 合法路径。`,
              context: { reason: 'linked_only_unsupported', detail: reason },
              nextStep: '不要自动改走 legacy target 原文；确需本地证据时不带 target 取 local，或明确 mixed 后按旧 linked 合同重读。',
              retryable: true,
              legacy: { reason: 'linked_only_unsupported' },
            });
            if (!trustedContext) {
              if (explicitLinkedOnly) return linkedOnlyUnavailable('linked_context_unavailable');
              linkedBlockReason = 'linked_context_unavailable';
            } else {
              const readiness = await linkedTargetReadiness(exec?.signal);
              scopedProtocol = isObj(capsCache?.caps)
                && typeof capsCache.caps.scopedGovernanceV1 === 'boolean'
                && ['ready', 'binding_required'].includes(capsCache.caps.scopedGovernanceReasonV1);
              if (explicitLinkedOnly && !(readiness.ready && readiness.linkedOnly)) {
                return linkedOnlyUnavailable(readiness.ready
                  ? 'linked_only_unsupported' : `linked_${readiness.reason}`);
              }
              if (readiness.ready) {
                body.targetMemoryId = String(args.targetMemoryId);
                body.targetEvidenceMode = 'linked_current';
                if (args.targetRevision !== undefined) body.targetRevision = args.targetRevision;
                // 精确默认：省略 evidenceScope 且 Core 支持 linked_only
                // 时主动精确；显式 mixed 原样；旧 linked gate 无精确
                // 能力时 effective=mixed（旧合同，不冒充精确视图）。
                effectiveScope = args.evidenceScope
                  ?? (readiness.linkedOnly ? 'linked_only' : 'mixed');
                if (readiness.linkedOnly) body.evidenceScope = effectiveScope;
                if (args.viewId !== undefined) {
                  if (readiness.paging) body.viewId = args.viewId;
                  else pagingUnbound = true;
                }
                if (body.restoreEpoch === undefined
                  && typeof state.coreIdentity?.restoreEpoch === 'string'
                  && state.coreIdentity.restoreEpoch.length > 0) {
                  body.restoreEpoch = state.coreIdentity.restoreEpoch;
                }
                if (scopedProtocol) body.callerContext = callerContextOf(ctx);
                linkedSent = true;
              } else {
                linkedBlockReason = {
                  binding_required: 'linked_binding_required',
                  disabled: 'linked_disabled',
                  unreachable: 'linked_capability_unreachable',
                }[readiness.reason] ?? 'linked_unsupported';
              }
            }
          }
          let result;
          let evidenceMeta = null;
          try {
            ({ data: result, meta: evidenceMeta } = await callWithMeta(
              'POST', '/v1/memory/evidence', { body, signal: exec?.signal }));
          } catch (err) {
            // HF11-04 竞态旧 Core（能力缓存后 Core 被换回旧版）：仅精确
            // INVALID_INPUT 未知 targetEvidenceMode/targetRevision 新
            // 字段时回退旧路径一次（只读、不重放写），覆盖标记
            // unknown/unsupported，不把失败当目标无证据。未知其他字段/
            // 401/参数/网络错误原错返回、不误吞。
            if (!linkedSent
              || !(['targetEvidenceMode','targetRevision','viewId','evidenceScope','callerContext']
                .some((f) => body[f] !== undefined && isUnknownFieldError(err, f)))) {
              invalidateCapabilities();
              throw err;
            }
            // HF15-04 精确视图未知字段（热切换旧 Core）：不自动退
            // mixed/legacy 原文，明确 capability_unavailable；任务侧
            // 可另行明确选择 mixed/local。只读重试保持视图范围。
            if (effectiveScope === 'linked_only') {
              invalidateCapabilities();
              return localError({
                status: 'evidence_unavailable', type: 'unavailable',
                code: 'evidence_linked_only_unsupported',
                message: 'Core 热切换后不支持精确目标证据字段，未执行 linked_only、不以 mixed/legacy 原文降级；重新协商后重读，或明确选择 mixed。',
                context: { reason: 'linked_only_unsupported', detail: 'unknown_field_hot_swap' },
                nextStep: '不要自动改走 legacy target 原文；确需本地证据时不带 target 取 local。',
                retryable: true, legacy: { reason: 'linked_only_unsupported' },
              });
            }
            // 同身份 TTL 内记住不支持，避免每轮先撞未知字段再回退；
            // instance 变化经 noteResponseMeta 失效后重协商（非永久
            // false）。缓存已失效/身份变化时不写负缓存。
            if (capsCache !== null && capsCache.key === capsIdentityKey()) {
              capsCache = {
                ...capsCache,
                caps: { ...(isObj(capsCache.caps) ? capsCache.caps : {}),
                  linkedTargetEvidenceV1: false,
                  linkedTargetEvidenceReadyV1: false,
                  linkedTargetEvidenceReasonV1: 'unsupported',
                  evidenceViewPagingV1: false, evidenceLinkedOnlyV1: false },
                expiresAtMs: Date.now() + CAPS_TTL_MS,
              };
            } else {
              invalidateCapabilities();
            }
            linkedSent = false;
            linkedBlockReason = 'linked_unsupported';
            // HF15-01 mixed 未知字段只读重试只退到本会话 local，
            // 绝不把 targetMemoryId 发给 legacy 接口取目标原文。
            const legacyBody = { ...body };
            delete legacyBody.targetMemoryId;
            delete legacyBody.targetEvidenceMode;
            delete legacyBody.targetRevision;
            delete legacyBody.viewId;
            delete legacyBody.evidenceScope;
            delete legacyBody.callerContext;
            pagingUnbound = args.viewId !== undefined || args.evidenceScope !== undefined;
            ({ data: result, meta: evidenceMeta } = await callWithMeta(
              'POST', '/v1/memory/evidence', { body: legacyBody, signal: exec?.signal }));
          }
          // HF15-01 本次响应 proof：linked 取证须 linked gate（旧
          // linked 合同）且 scoped 协议时须 scoped proof，instance 与
          // 协商一致；缺 proof 不提供目标原文（精确视图整体
          // unavailable，mixed 只保留可证明本会话 local 项且 total
          // 置 null 不伪装完整计数）。
          if (linkedSent && isObj(result)) {
            const proofOk = hasLinkedProof(evidenceMeta)
              && (!scopedProtocol || hasScopedProof(evidenceMeta));
            if (!proofOk) {
              invalidateCapabilities();
              if (effectiveScope === 'linked_only') {
                return localError({
                  status: 'evidence_unavailable', type: 'unavailable',
                  code: 'evidence_proof_missing',
                  message: '精确目标证据响应缺同响应 proof（热切换/旧 Core），未返回目标原文或计数；重新协商后重读。',
                  context: { reason: 'linked_proof_missing' },
                  nextStep: '不要改走 legacy target 原文；确需本地证据时不带 target 取 local。',
                  retryable: true, legacy: { reason: 'linked_proof_missing' },
                });
              }
              const localItems = (Array.isArray(result.items) ? result.items : [])
                .filter((i) => isObj(i) && i.linkedToTarget !== true
                  && i.sourceId === state.sourceId
                  && i.conversationId === ctx.conversationId);
              return { result: {
                items: localItems, total: null, offset: args.offset ?? 0,
                returned: localItems.length, hasMore: false, nextOffset: null,
                currentEvidence: null, currentStatus: 'unavailable',
                evidenceScope: 'mixed', coverage: 'local_only_target_unavailable',
                viewStatus: 'unavailable',
                target: { memoryId: String(args.targetMemoryId),
                  revision: args.targetRevision ?? null,
                  requestedRevision: args.targetRevision ?? null,
                  status: 'linked_proof_missing', linkedTotal: null,
                  linkedReturned: 0, nextStep: 'gather_independent_evidence_or_stop' },
              }, guidance: '目标取证响应缺同响应 proof：仅保留可证明本会话 local 证据，目标绑定证据 unavailable（total=null 不表示没有）；重新协商后以 target 重读。' };
            }
            if (result.evidenceScope === undefined && effectiveScope !== null) {
              result = { ...result, evidenceScope: effectiveScope };
            }
          }
          noteResponseMeta(evidenceMeta);
          if (!args.targetMemoryId || !isObj(result)) return { result };
          if (linkedSent || pagingUnbound) {
            if (pagingUnbound && result.viewStatus === undefined) {
              // 旧 Core 未绑定分页：明确 unbound_legacy，不把 offset-only 标可信视图。
              const unbound = { ...result, viewStatus: 'unbound_legacy',
                consistency: 'unbound_legacy_offset_no_view_guarantee' };
              return { result: unbound,
                guidance: 'Core 未声明证据分页绑定（旧 Core）：本次 offset 分页无视图一致性保证（unbound_legacy），不要拼接跨变化页面；版本/队列变化时从 offset=0 重读。' };
            }
            const guidance = evidenceTargetGuidance(result);
            return guidance === null ? { result } : { result, guidance };
          }
          // 旧 Core/无可信上下文：只发了旧字段。明确目标覆盖未知，
          // 当前提问/空返回不表示目标无绑定证据，不猜历史地址。
          const withTarget = result.target === undefined ? {
            ...result,
            target: {
              memoryId: String(args.targetMemoryId),
              revision: args.targetRevision ?? null,
              requestedRevision: args.targetRevision ?? null,
              status: linkedBlockReason,
              linkedTotal: null, linkedReturned: 0,
              nextStep: 'gather_independent_evidence_or_stop',
            },
          } : result;
          const guidanceByReason = {
            linked_context_unavailable: '会话身份不可信，未使用跨来源目标取证：本次只返回本会话 local 证据（未向 legacy 接口发送 target），目标绑定证据覆盖未知，当前提问/空返回不表示目标无证据；不要拼造 eventRef，恢复可信会话后再以 targetMemoryId/targetRevision 重读。',
            linked_binding_required: '当前 Core 未启用可信绑定（sourceBindings.adapterSourceId 未配置或与实际 Adapter 不一致），未使用跨来源目标取证：本次只返回本会话 local 证据（未向 legacy 接口发送 target），目标绑定证据覆盖未知，当前提问/空返回不表示目标无证据；不要拼造 eventRef 或反复重试，部署绑定并 reload 后再以 targetMemoryId/targetRevision 重读。',
            linked_disabled: '协作式记忆管理未开启，未使用跨来源目标取证：本次只返回本会话 local 证据（未向 legacy 接口发送 target），目标绑定证据覆盖未知，当前提问/空返回不表示目标无证据；不要拼造 eventRef。',
            linked_capability_unreachable: '能力协商未完成，未使用跨来源目标取证：本次只返回本会话 local 证据（未向 legacy 接口发送 target），目标绑定证据覆盖未知，当前提问/空返回不表示目标无证据；不要拼造 eventRef 或把通信失败当身份/权限结论。',
          };
          const unboundTarget = (args.viewId !== undefined || args.evidenceScope !== undefined)
            && withTarget.viewStatus === undefined
            ? { ...withTarget, viewStatus: 'unbound_legacy',
              consistency: 'unbound_legacy_offset_no_view_guarantee' }
            : withTarget;
          return {
            result: unboundTarget,
            guidance: guidanceByReason[linkedBlockReason]
              ?? '当前 Core 不支持跨来源目标取证（readiness 未明确声明可用，含旧版 Core）：本次只返回本会话 local 证据（未向 legacy 接口发送 target），目标绑定证据覆盖未知，当前提问/空返回不表示目标无证据；不要拼造 eventRef 或把摘要当 quote，升级并绑定 Core 后再以 targetMemoryId/targetRevision 重读。',
          };
        });
      },
    }),
    tool({
      name: 'memory.detail',
      structuredRender: true,
      description: '按记忆 ID 查看详情/版本状态；长内容按 next*Offset+viewId 续读，restart=true/视图失效从头重读。',
      parameters: obj({
        memoryId: str('记忆 ID。'),
        viewId: str('续读 viewId（上次回执原样；首读省略）。'),
        versionOffset: int('版本历史分页偏移。', 0, 10000),
        versionLimit: int('版本历史条数上限（≤50）。', 1, 50),
        textOffset: int('正文续读偏移。', 0, 100000),
        sourceOffset: int('来源分页偏移。', 0, 10000),
        sourceLimit: int('来源条数上限（≤50）。', 1, 50),
      }, ['memoryId']),
      async execute(args, exec) {
        return run('memory.detail', exec, async (ctx) => {
          const identityError = identityGateError(ctx, '记忆详情治理视图', { requireConversation: false });
          if (identityError !== null) return identityError;
          // HF15-01 R2：真实 ctx 组装可信 callerContext（分页继承同一
          // caller+代次），合法同项目 sources/治理投影正常；旧 Core/
          // 缺 proof 只给安全普通投影，治理部分 unavailable 不伪装 0。
          const gov = await governanceContext(ctx, exec?.signal, 'scoped');
          const body = { memoryId: String(args.memoryId) };
          if (args.viewId !== undefined) body.viewId = String(args.viewId);
          for (const k of ['versionOffset', 'versionLimit', 'textOffset', 'sourceOffset', 'sourceLimit']) if (args[k] !== undefined) body[k] = args[k];
          if (gov.scopedProtocol && gov.callerContext !== null) body.callerContext = gov.callerContext;
          const { data: result, proofOk } = await governedCall(
            gov, 'POST', '/v1/memory/detail', { body, signal: exec?.signal });
          if (gov.scopedProtocol && proofOk) return { result };
          return { result: projectSafeDetailResult(result, String(args.memoryId)),
            guidance: '当前 Core 未证明统一治理合同：仅返回普通详情投影，来源/版本治理投影 unavailable（计数为 null，不表示没有来源）；升级并绑定 Core 后在绑定会话重读可得完整治理投影。' };
        });
      },
    }),
    ] : []),

    ...(config.observationEnabled === true ? [
    tool({
      name: 'memory.observation',
      structuredRender: true,
      // R11：归纳工具最终模型可见结果硬上限 4000 字符，不随 toolRenderMaxChars 放大。
      renderCapChars: 4000,
      description: '多独立来源同方面且有复用价值时自主 candidates/detail/submit。字段只属标注 action，associations/focusMemoryId 仅 candidates；foreground 按需列待核验（核对 targetGeneration），不每轮巡检。新归纳用 currentRevision；entityId=null 表示无实体、submit 省略。结论限证据范围。',
      parameters: memoryObservationParameters(),
      async execute(args, exec) {
        return run('memory.observation', exec, async (ctx) => {
          const invalid = (message, field, extra = {}) => localError({
            status: 'invalid_input', type: 'invalid_input', code: 'invalid_input', message,
            context: extra.context ?? (field ? { field } : {}),
            nextStep: extra.nextStep,
            legacy: { ...(field ? { field } : {}) },
          });
          const unavailable = (reason, message, extra = {}) => localError({
            status: 'observation_unavailable',
            // 本地/Core 关闭与不支持是确定性终止（不要循环探查）；协商不可达/代次变化可有限重试。
            type: ['core_capability_unreachable', 'restore_epoch_changed'].includes(reason) ? 'unavailable' : 'terminal',
            code: 'observation_unavailable', message,
            context: { reason, ...extra },
            retryable: extra.retryable === true || reason === 'restore_epoch_changed',
            terminal: !['core_capability_unreachable', 'restore_epoch_changed'].includes(reason),
            legacy: { reason, ...extra },
          });
          // 本地开关仅为本地允许：即使宿主缓存了旧工具定义，本地关闭也一律拒绝，
          // 不得凭本地开关推断 Core 支持（R11）。
          if (config.observationEnabled !== true) {
            return unavailable('local_disabled', '归纳治理未在本地开启（observationEnabled=false），未调用 Core。');
          }
          if (args === null || typeof args !== 'object' || Array.isArray(args)) {
            return invalid('参数必须是对象。');
          }
          const action = args.action;
          if (!['candidates', 'submit', 'detail', 'maintenance'].includes(action)) {
            return invalid('action 必须是 candidates|submit|detail|maintenance。', 'action');
          }
          // HF15-02 全局身份 gate：坏状态下归纳治理（含只读治理
          // 视图与 maintenance run）零 HTTP，capabilities 不预热。
          const globalIdentityError = identityGateError(ctx, '归纳治理', { requireConversation: false });
          if (globalIdentityError !== null) return globalIdentityError;
          // RB3-03 形状预校验（协商前，非法零 Core 调用）：sources/evidenceRefs/
          // associations 字段集合与 claim 嵌套位置镜像 Core 合同，混用普通事实
          // claim 字段时回执给具体字段位置与修正提示，不透传未知字段。
          const shapeInvalid = validateObservationShape(args);
          if (shapeInvalid !== null) return invalid(shapeInvalid.message, shapeInvalid.field, shapeInvalid);
          // 正式参数校验 + 白名单组装：不把任意结构/未知字段透传给 Core；
          // restoreEpoch 只由适配器从可信 Core 身份注入，模型传入的一律拒绝。
          const STRING_FIELDS = {
            scope: 32, scopeId: 512, focusMemoryId: 512, topicKey: 128, facetKey: 128,
            entityId: 512, granularity: 32, kind: 32, text: 8000, identityId: 512,
            mode: 32, viewId: 512, confirmedSynonymFacetKey: 128, historyMode: 32,
          };
          const INT_FIELDS = { limit: [1, 50], offset: [0, 10000], expectedGeneration: [0, 1000000] };
          const ARRAY_FIELDS = new Set(['keywords', 'sources', 'evidenceRefs', 'requiredAspects', 'associations']);
          const ALLOWED = new Set(['action', ...Object.keys(STRING_FIELDS), ...Object.keys(INT_FIELDS), ...ARRAY_FIELDS, 'reverify', 'validFromMs', 'validToMs']);
          for (const k of Object.keys(args)) {
            if (!ALLOWED.has(k)) return invalid(`未知字段 ${k}，已拒绝（不透传）。`, k);
          }
          const body = {};
          for (const [k, max] of Object.entries(STRING_FIELDS)) {
            if (args[k] === undefined) continue;
            if (typeof args[k] !== 'string' || args[k].length === 0 || args[k].length > max) {
              return invalid(`${k} 必须是 1..${max} 字符的字符串。`, k);
            }
            body[k] = args[k];
          }
          for (const [k, [min, max]] of Object.entries(INT_FIELDS)) {
            if (args[k] === undefined) continue;
            if (typeof args[k] !== 'number' || !Number.isInteger(args[k]) || args[k] < min || args[k] > max) {
              return invalid(`${k} 必须是 ${min}..${max} 的整数。`, k);
            }
            body[k] = args[k];
          }
          for (const k of ARRAY_FIELDS) {
            if (args[k] === undefined) continue;
            if (!Array.isArray(args[k]) || args[k].length > 100) {
              return invalid(`${k} 必须是长度 ≤100 的数组。`, k);
            }
            if (k === 'keywords' && args[k].some((x) => typeof x !== 'string' || x.length === 0 || x.length > 256)) {
              return invalid('keywords 每项必须是 1..256 字符的字符串。', k);
            }
            if (k === 'requiredAspects' && (args[k].length > 32
              || args[k].some((x) => typeof x !== 'string' || x.length === 0 || x.length > 128))) {
              return invalid('requiredAspects 必须是 ≤32 项、每项 1..128 字符的方面键数组。', k);
            }
            if (k !== 'keywords' && k !== 'requiredAspects' && args[k].some((x) => x === null || typeof x !== 'object' || Array.isArray(x))) {
              return invalid(`${k} 每项必须是对象。`, k);
            }
            body[k] = args[k];
          }
          for (const k of ['validFromMs', 'validToMs']) {
            if (args[k] === undefined) continue;
            if (args[k] !== null && (typeof args[k] !== 'number' || !Number.isSafeInteger(args[k]))) {
              return invalid(`${k} 必须是安全整数或 null。`, k);
            }
            body[k] = args[k];
          }
          if (args.reverify !== undefined) {
            if (typeof args.reverify !== 'boolean') return invalid('reverify 必须是布尔值。', 'reverify');
            body.reverify = args.reverify;
          }
          // RB2-02 mode/scope 正式校验（协商前完成，非法不调用 Core）：
          // mode 只属于 maintenance 且必须在正式枚举内；scope 必须在正式枚举内，
          // scope/scopeId 成对且 global<=>*（与 memory_manage 同口径），避免
          // foreground 过滤语义含糊或跨作用域误读。
          if (body.mode !== undefined && action !== 'maintenance') {
            return invalid('mode 仅用于 action=maintenance。', 'mode');
          }
          if (action === 'maintenance' && body.mode !== undefined
            && !OBSERVATION_MAINTENANCE_MODES.includes(body.mode)) {
            return invalid(`mode 必须是 ${OBSERVATION_MAINTENANCE_MODES.join('|')}。`, 'mode');
          }
          if (body.scope !== undefined && !['global', 'project', 'conversation'].includes(body.scope)) {
            return invalid('scope 必须是 global|project|conversation。', 'scope');
          }
          if ((body.scope === undefined) !== (body.scopeId === undefined)
            && (action === 'maintenance' || action === 'candidates' || action === 'submit')) {
            return invalid('scope 与 scopeId 必须成对提供。', body.scope === undefined ? 'scope' : 'scopeId');
          }
          if (body.scope === 'global' && body.scopeId !== undefined && body.scopeId !== '*') {
            return invalid('global 作用域的 scopeId 必须是 *。', 'scopeId');
          }
          if (body.scope !== undefined && body.scope !== 'global' && body.scopeId === '*') {
            return invalid('非 global 作用域的 scopeId 不能是 *。', 'scopeId');
          }
          const isForeground = action === 'maintenance' && body.mode === 'foreground';
          if (isForeground) {
            // foreground 是只读有界查询：只接受 scope/scopeId/limit/offset/viewId，
            // 其余字段（正文/来源/身份等）一律拒绝，不透传、不猜测意图。
            const FG_FIELDS = new Set(['action', 'mode', 'scope', 'scopeId', 'limit', 'offset', 'viewId']);
            for (const k of Object.keys(args)) {
              if (!FG_FIELDS.has(k)) return invalid(`foreground 不接受字段 ${k}。`, k);
            }
            if ((body.offset ?? 0) > 0 && body.viewId === undefined) {
              return invalid('foreground 续页（offset>0）须携带上次返回的 viewId；无 viewId 请从 offset=0 重读。', 'viewId');
            }
            if (body.viewId !== undefined && !/^fg1\.\d+\.[0-9a-f]{16}$/.test(body.viewId)) {
              return invalid('foreground viewId 必须是上次 foreground 返回的视图标识；失效时丢弃并从 offset=0 重读。', 'viewId');
            }
          }
          // HF14-02 高风险写共同身份门禁：submit 与 maintenance
          // run/rescan/legacy_register 在任何 HTTP（含能力协商）之前
          // 核验可信会话身份，no-agent/degraded 零 HTTP 写；只读
          // candidates/detail/foreground/status 不受此门禁阻断。
          const obsWrite = action === 'submit'
            || (action === 'maintenance'
              && ['run', 'rescan', 'legacy_register'].includes(body.mode ?? 'status'));
          if (obsWrite) {
            const identityError = identityGateError(ctx, '归纳治理写入');
            if (identityError !== null) return identityError;
          }
          // R11 能力协商：每次调用都新鲜协商，不缓存能力结论——因此连接切换、
          // Core 重启/恢复导致 restoreEpoch 变化时，下一次调用必然按新 Core
          // 重新核验，旧能力结论不会跨连接/跨 epoch 被复用。代价是每次归纳
          // 调用多一次本地 GET /v1/memory/capabilities，可接受。
          let caps; let capsMeta = null;
          try {
            ({ data: caps, meta: capsMeta } = await callWithMeta(
              'GET', '/v1/memory/capabilities', { signal: exec?.signal }));
          } catch (err) {
            if (err?.code === 'CANCELLED') throw err;
            if (err?.status === 404 || err?.code === 'NOT_FOUND' || err?.code === 'HTTP_404') {
              return unavailable('core_capability_missing',
                'Core 不提供 memory capabilities（旧 Core 或不支持归纳治理），归纳工具不可用；旧工具不受影响。',
                { action });
            }
            return unavailable('core_capability_unreachable',
              '无法向 Core 确认归纳能力，未执行归纳操作（不伪造成功）；旧工具不受影响。',
              { action, code: err?.code ?? 'unknown', retryable: err?.retryable === true });
          }
          const obs = (caps !== null && typeof caps === 'object' && !Array.isArray(caps)) ? caps.observation : null;
          if (obs === null || typeof obs !== 'object' || Array.isArray(obs)) {
            // 旧 Core 的 capabilities 没有 observation 段：明确不可用，不按版本字符串猜测。
            return unavailable('core_capability_missing',
              'Core 未声明归纳治理能力（旧 Core 或不支持），归纳工具不可用；旧工具不受影响。',
              { action });
          }
          if (obs.enabled !== true) {
            return unavailable('core_observation_disabled',
              'Core 未开启归纳治理（observation.enabled=false），未执行归纳操作；旧工具不受影响。',
              { action });
          }
          if (!Array.isArray(obs.operations) || !obs.operations.includes(action)) {
            return unavailable('core_operation_unsupported',
              `Core 未声明支持归纳操作 ${action}，未执行；旧工具不受影响。`,
              { action, operations: Array.isArray(obs.operations) ? obs.operations.filter((x) => typeof x === 'string').slice(0, 20) : [] });
          }
          // RB2-02 foreground 能力协商：Core 明确声明 maintenanceModes /
          // foregroundMaintenance 时以声明为准，不支持即准确终止（不伪造空队列、
          // 不要求模型猜测）；未声明的既有 Core 按实际调用回执判定（见下方
          // INVALID_INPUT 未知 mode 的翻译），其余 maintenance 模式不受影响。
          if (isForeground && ((Array.isArray(obs.maintenanceModes) && !obs.maintenanceModes.includes('foreground'))
            || obs.foregroundMaintenance === false)) {
            return unavailable('core_foreground_unsupported',
              'Core 未声明支持 maintenance foreground 前台维护查询（旧 Core），未执行、不伪造空队列；status/run/rescan 等既有模式与旧工具不受影响。',
              { action, mode: 'foreground' });
          }
          // capabilities 若携带 restoreEpoch（新 Core 可选），必须与适配器当前
          // 可信身份一致；不一致说明恢复/连接已切换而本地身份过期，拒绝以旧
          // epoch 执行，要求重新连接/重读后再试。当前 Core capabilities 不带
          // 该字段时，靠每次新鲜协商 + 执行时读取当前 coreIdentity 保证重核。
          const capsEpoch = typeof caps.restoreEpoch === 'string' && caps.restoreEpoch.length > 0 ? caps.restoreEpoch : null;
          const localEpoch = typeof state.coreIdentity?.restoreEpoch === 'string' && state.coreIdentity.restoreEpoch.length > 0
            ? state.coreIdentity.restoreEpoch : null;
          if (capsEpoch !== null && localEpoch !== null && capsEpoch !== localEpoch) {
            return unavailable('restore_epoch_changed',
              'Core 恢复代次已变化，本地身份过期，未执行归纳操作；请重新连接/重读后重试。',
              { action, restart: true });
          }
          // R29: structured claim / persistent required aspects must never
          // be silently swallowed by an old Core.
          const hasSemanticDecl = (Array.isArray(body.requiredAspects) && body.requiredAspects.length > 0)
            || (Array.isArray(body.sources) && body.sources.some((x) => x !== null
              && typeof x === 'object' && (x.claim !== undefined
                || (Array.isArray(x.aspects) && x.aspects.length > 0))));
          if (action === 'submit' && hasSemanticDecl && obs.structuredClaim !== true) {
            return unavailable('core_semantic_declaration_unsupported',
              'Core 未声明支持结构化语义声明（claim/必要方面持久绑定），未执行以免新语义被静默忽略。',
              { action });
          }
          if (action === 'submit') {
            if (localEpoch !== null) body.restoreEpoch = localEpoch;
            // F03 T15 实测缺陷修复：Core HTTP submit 要求持久请求身份
            // operationId（缺失一律 INVALID_INPUT，归纳经注册工具永远提交不了），
            // 而模型参数白名单不含该字段，须由适配器注入。operationId 取
            // 提交内容（不含 restoreEpoch）的稳定哈希：完全相同的重试命中
            // Core 持久回执重放（不重复建身份），内容/声明/代次任一变化
            // 都是新请求；sourceId 用适配器可信身份，不接受模型声明。
            const stable = (v) => (Array.isArray(v)
              ? `[${v.map(stable).join(',')}]`
              : (v !== null && typeof v === 'object'
                ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`
                : JSON.stringify(v) ?? 'null'));
            const { restoreEpoch: _epoch, ...content } = body;
            body.operationId = `obs-${createHash('sha256').update(stable(content), 'utf8').digest('hex')}`;
            body.sourceId = state.sourceId;
          }
          // HF15-01 统一治理：scopedProtocol=HF14+ 门禁存在（未绑定
          // 也过滤+proof），scopedReady=已绑定（非 global 写前置）。
          // 旧 Core（无协议）只允许可证明显式 global 路径（candidates/
          // foreground scope=global、global submit/rescan，查询过滤
          // 语义经真实 HF13 验证且回执再校验无非 global 项）；detail/
          // status/diagnostics/run/legacy_register/无 scope foreground
          // 等未知 scope 治理视图不发送、明确 unavailable，不由旧
          // Core 裁决、不伪装 0 条。
          const scopedProtocol = isObj(caps)
            && typeof caps.scopedGovernanceV1 === 'boolean'
            && ['ready', 'binding_required'].includes(caps.scopedGovernanceReasonV1);
          const obsInstanceId = typeof capsMeta?.instanceId === 'string'
            && capsMeta.instanceId.length > 0 ? capsMeta.instanceId : null;
          const nonGlobalObsWrite = (action === 'submit' && body.scope !== 'global')
            || (action === 'maintenance' && body.mode === 'rescan' && body.scope !== 'global');
          // HF16-02：submit/rescan 非 global/未知与 maintenance run
          // （跨 scope 状态写）必须走版本化治理写入口，能力无/旧
          // Core 明确 unavailable、不发旧端点；显式 global submit/
          // rescan 在新入口就绪时同样走新入口（热切换保护），未就绪
          // 时保留可证安全 global 旧合同。status/foreground/
          // diagnostics/candidates/detail 为读，保留旧路由+proof；
          // legacy_register 不在 Adapter 模式白名单内（Core owner-only）。
          const obsWriteOperation = action === 'submit' ? 'observation_submit'
            : (action === 'maintenance' && body.mode === 'rescan') ? 'observation_rescan'
              : (action === 'maintenance' && body.mode === 'run') ? 'observation_maintenance_run'
                : null;
          const obsWriteLevel = obsWriteOperation === 'observation_maintenance_run'
            || nonGlobalObsWrite ? 'scoped' : 'global';
          const guardedObs = obsWriteOperation !== null
            && (obsWriteLevel === 'scoped'
              || governanceWriteReady(caps, obsWriteOperation, 'global'));
          if (guardedObs && obsWriteLevel === 'scoped'
            && !governanceWriteReady(caps, obsWriteOperation, 'scoped')) {
            return unavailable('scoped_governance_not_ready',
              'Core 未声明版本化治理写 scoped 就绪（旧 Core 或服务端未绑定来源），非 global 归纳治理写已保守关闭、未写入；global 旧路径不受影响。升级 Core 并完成服务端来源绑定后重试，不要改走其他工具绕过。',
              { action, committed: false });
          }
          const explicitGlobalObs = body.scope === 'global'
            && (action === 'candidates' || action === 'submit' || isForeground
              || (action === 'maintenance' && body.mode === 'rescan'));
          if (!scopedProtocol && !explicitGlobalObs && !guardedObs) {
            return unavailable('scoped_governance_not_ready',
              '当前 Core 未证明统一治理合同（旧 Core/未绑定），该归纳治理视图 unavailable，未返回异项目内容、数量或标识；这不表示确实没有。显式 global 与普通显式读不受影响，升级并绑定 Core 后在绑定会话重试。',
              { action, committed: false });
          }
          if (!guardedObs && scopedProtocol && !ctx.degraded && ctx.conversationId !== null
            && (nonGlobalObsWrite || action === 'candidates' || action === 'detail'
              || action === 'maintenance')) {
            body.callerContext = callerContextOf(ctx);
          }
          const obsProofOk = (meta) => !scopedProtocol
            || hasScopedProof(meta, obsInstanceId);
          // HF14-05 foreground 稳定视图移 Core：Core 以全序可见集合指纹
          // （覆盖所有页）生成 viewId 并在同读快照校验，Adapter 只透传
          // viewId 并透传 Core 的 current/stale/unbound 裁决，不再以首页
          // 哈希冒充全序快照。旧 Core 未声明 foregroundSnapshotV1 时保留
          // 首页核对作弱保护并明确标 unbound_legacy。单项处理仍以
          // detail/submit(reverify) 的 targetGeneration 与精确 revision
          // 校验为准，查询不结清任何队列项。
          const fgGuidance = '按每项 nextStep 处理相关事项：reverify_with_current_sources 先 detail 核对当前来源与 targetGeneration，再 submit(reverify)；gather_independent_evidence_or_retire 缺独立证据时不凑支持；terminal 不再处理。处理后队列由 Core 结清，不要凭本列表重复提交。';
          const fgSnapshot = obs.foregroundSnapshotV1 === true;
          const fgCall = async (offset, viewId) => {
            const fgBody = { mode: 'foreground', limit: body.limit ?? 20, offset };
            if (body.scope !== undefined) { fgBody.scope = body.scope; fgBody.scopeId = body.scopeId; }
            if (body.callerContext !== undefined) fgBody.callerContext = body.callerContext;
            if (fgSnapshot && viewId !== undefined) fgBody.viewId = viewId;
            const { data: page, meta } = await callWithMeta(
              'POST', '/v1/memory/observation/maintenance', { body: fgBody, signal: exec?.signal });
            if (!obsProofOk(meta)) {
              invalidateCapabilities();
              return { __governanceUnavailable: 'scoped_proof_missing' };
            }
            if (!scopedProtocol && isObj(page) && Array.isArray(page.items)
              && page.items.some((i) => !isObj(i) || i.scope !== 'global' || i.scopeId !== '*')) {
              return { __governanceUnavailable: 'global_projection_unverified' };
            }
            return page;
          };
          const fgViewId = (page) => {
            const total = Number.isSafeInteger(page?.total) ? page.total : 0;
            const items = Array.isArray(page?.items) ? page.items : [];
            const fingerprint = JSON.stringify([
              body.scope ?? null, body.scopeId ?? null, body.limit ?? 20, total,
              items.map((i) => [i?.queueId ?? null, i?.identityId ?? null, i?.targetGeneration ?? null, i?.updatedMs ?? null]),
            ]);
            const digest = createHash('sha256').update(fingerprint, 'utf8').digest('hex').slice(0, 16);
            return `fg1.${total}.${digest}`;
          };
          try {
            if (isForeground) {
              const offset = body.offset ?? 0;
              const page = await fgCall(offset, body.viewId);
              if (isObj(page) && page.__governanceUnavailable !== undefined) {
                return unavailable(page.__governanceUnavailable,
                  '前台维护队列响应未证明统一治理合同（缺 proof/含非 global 项），治理视图 unavailable，未返回事项或数量；重新协商后重试。',
                  { action, mode: 'foreground' });
              }
              if (page === null || typeof page !== 'object' || Array.isArray(page) || page.available !== true) {
                // Core 明确不可用（如无 observation 表）：如实透传 available=false，
                // 不伪造成空队列成功。
                return { result: { ...(page !== null && typeof page === 'object' && !Array.isArray(page) ? page : {}), mode: 'foreground', viewStatus: 'unavailable', viewId: null, guidance: 'Core 前台维护队列当前不可用，未取得事项列表；不要当作空队列，稍后有限重试或走既有 maintenance status。' } };
              }
              if (fgSnapshot && typeof page.viewId === 'string') {
                // Core 全序快照裁决原样透传（current/stale/unbound_legacy）。
                const guidance = page.viewStatus === 'stale'
                  ? '队列已变化，旧 viewId/offset 已失效：丢弃旧列表，从 offset=0 重新读取 foreground，不要用过期列表重复处理。'
                  : fgGuidance;
                return { result: { ...page, mode: 'foreground', guidance } };
              }
              if (offset === 0) {
                return { result: { ...page, mode: 'foreground', viewStatus: 'unbound_legacy', viewId: fgViewId(page),
                  consistency: 'unbound_legacy_offset_no_view_guarantee',
                  guidance: `${fgGuidance}（旧 Core 未声明全序快照，本视图为 unbound_legacy：续页仅首页核对，队列变化时从 offset=0 重读。）` } };
              }
              const first = await fgCall(0);
              if (isObj(first) && first.__governanceUnavailable !== undefined) {
                return unavailable(first.__governanceUnavailable,
                  '前台维护队列响应未证明统一治理合同（缺 proof/含非 global 项），治理视图 unavailable，未返回事项或数量；重新协商后重试。',
                  { action, mode: 'foreground' });
              }
              const currentViewId = (first !== null && typeof first === 'object' && first.available === true)
                ? fgViewId(first) : null;
              if (currentViewId === null || currentViewId !== body.viewId) {
                const total = Number.isSafeInteger(first?.total) ? first.total : 0;
                return { result: {
                  available: first?.available === true, mode: 'foreground',
                  viewStatus: 'stale', restart: true, viewId: currentViewId,
                  items: [], total, offset: 0, returned: 0,
                  hasMore: total > 0, nextOffset: total > 0 ? 0 : null, modelCalls: 0,
                  guidance: '队列已变化，旧 viewId/offset 已失效：丢弃旧列表，从 offset=0 重新读取 foreground，不要用过期列表重复处理。',
                } };
              }
              return { result: { ...page, mode: 'foreground', viewStatus: 'unbound_legacy', viewId: body.viewId,
                consistency: 'unbound_legacy_offset_no_view_guarantee', guidance: fgGuidance } };
            }
            if (guardedObs) {
              const request = obsWriteOperation === 'observation_rescan'
                ? {
                  scope: body.scope, scopeId: body.scopeId,
                  ...(body.limit !== undefined ? { batchSize: body.limit } : {}),
                }
                : obsWriteOperation === 'observation_maintenance_run'
                  ? { mode: 'run' }
                  : { ...body };
              const sent = await guardedMutation({
                ctx, signal: exec?.signal, operation: obsWriteOperation,
                level: obsWriteLevel, request, controlLabel: '归纳治理写入',
                caps, instanceId: obsInstanceId,
                idContext: body.operationId !== undefined ? { operationId: body.operationId } : {},
                reconcileHint: obsWriteOperation === 'observation_submit'
                  ? '重新连接正确版本 Core 后以原 operationId 核对归纳身份/详情再决定，不要换 operationId 重提。'
                  : '重新连接正确版本 Core 后查询 maintenance status/queue 实际状态再决定，不要盲目重发 rescan/run。',
              });
              if (!sent.ok) {
                return unavailable(sent.reason,
                  sent.error?.message ?? '归纳治理写未执行。',
                  { action, committed: sent.committed });
              }
              return { result: sent.data };
            }
            const { data: result, meta: obsMeta } = await callWithMeta(
              'POST', `/v1/memory/observation/${action}`, { body, signal: exec?.signal });
            if (scopedProtocol && (nonGlobalObsWrite || action === 'candidates'
              || action === 'detail' || action === 'maintenance')
              && !obsProofOk(obsMeta)) {
              invalidateCapabilities();
              if (nonGlobalObsWrite) {
                return unavailable('scoped_proof_missing',
                  '归纳治理写响应未带统一治理 proof，无法证明是否按治理合同提交（outcome unknown）；未自动重放，重新连接正确版本后核对目标状态再决定。',
                  { action, committed: null });
              }
              return unavailable('scoped_proof_missing',
                '归纳治理响应未带统一治理 proof（热切换/旧 Core），治理视图 unavailable，未返回内容、数量或标识；重新协商后重试。',
                { action, committed: false });
            }
            if (!scopedProtocol && action === 'candidates' && isObj(result)
              && Array.isArray(result.existingObservations)
              && result.existingObservations.some((x) => isObj(x)
                && x.scope !== undefined && x.scope !== 'global')) {
              return unavailable('global_projection_unverified',
                '旧 Core global candidates 回执含非 global 项，治理视图 unavailable，未返回内容或计数。',
                { action, committed: false });
            }
            return { result };
          } catch (err) {
            // RB3-03：业务对象不存在（来源记忆/归纳身份/焦点/entityId）是
            // NOT_FOUND 业务回执，不是路由缺失：原样上抛由 failure() 给
            // 核对 ID 的具体指导，不误报 observation_unavailable。
            if (err?.code === 'NOT_FOUND' && /不存在/.test(String(err?.message ?? ''))
              && !/未知/.test(String(err?.message ?? ''))) {
              throw err;
            }
            // 协商后仍 404（混合版本/路由缺失）：明确不可用，不伪造成功。
            if (err?.status === 404 || err?.code === 'NOT_FOUND' || err?.code === 'HTTP_404') {
              return unavailable('core_operation_missing',
                'Core 未提供该归纳操作路由（旧 Core 或混合版本），归纳工具不可用；旧工具不受影响。',
                { action });
            }
            // 未声明 maintenanceModes 的旧 Core 不识 foreground mode 时以
            // INVALID_INPUT 拒绝：翻译为准确的不支持状态，不伪造空队列；
            // 其余 maintenance 模式保持原行为。参数已在本地正式校验，
            // 此处 INVALID_INPUT 只可能来自 Core 不识该 mode。
            if (isForeground && err?.code === 'INVALID_INPUT') {
              return unavailable('core_foreground_unsupported',
                'Core 不支持 maintenance foreground 前台维护查询（旧 Core），未执行、不伪造空队列；status/run/rescan 等既有模式与旧工具不受影响。',
                { action, mode: 'foreground' });
            }
            throw err;
          }
        });
      },
    }),
    ] : []),

    tool({
      name: 'umcm.status',
      // RB2-03 向后兼容：无参（{}）恢复 Rework1 前旧完整形状与语义
      // （connection/health/sourceId/registered/capabilities/versions/
      // hostFacts/collector/memorySkill/observations/state 全量字段，
      // 依据 Auto1 Rework8 旧包 tools.js umcm.status 实现），仅兼容扩展
      // 一个有界 detailHint。精简有界摘要经显式 detail='summary' 获得
      // （宿主 4000 截断下完整可解析，模型确需判断能力时读它）；
      // detail='diagnostics' 为旧形状超集加协商诊断。未知参数/非法 detail
      // 明确 invalid_input，不静默当摘要。
      structuredRender: true,
      renderCapChars: 4000,
      description: '查询适配器/Core 状态与 capability 短字段（只读）；一般任务不先调，确需 detail=summary 读一次，不要反复轮询。paused_no_model 为纯前台预期。无参旧完整形状。',
      parameters: obj({
        detail: {
          type: 'string', enum: ['summary', 'diagnostics'],
          description: "省略=旧完整形状；summary=摘要；diagnostics=诊断。",
        },
      }),
      async execute(args, exec) {
        return run('umcm.status', exec, async () => {
          const invalidStatus = (message, field) => localError({
            status: 'invalid_input', type: 'invalid_input', code: 'invalid_input', message,
            context: field ? { field } : {},
            legacy: { ...(field ? { field } : {}) },
          });
          const a = args === undefined || args === null ? {} : args;
          if (typeof a !== 'object' || Array.isArray(a)) {
            return invalidStatus('umcm_status 参数必须是对象（无参、detail=summary 或 detail=diagnostics）。');
          }
          for (const k of Object.keys(a)) {
            if (k !== 'detail') return invalidStatus(`umcm_status 未知参数 ${k}，已拒绝。`, k);
          }
          if (a.detail !== undefined && a.detail !== 'summary' && a.detail !== 'diagnostics') {
            return invalidStatus("detail 必须是 summary|diagnostics（省略为旧版完整形状）。", 'detail');
          }
          // 旧无参路径：只查 health（旧行为），不做额外协商调用。
          let health = null;
          try {
            health = await client.health({ timeoutMs: 1000, signal: exec?.signal });
          } catch {
            health = null;
          }
          const legacy = {
            connection: client.status(),
            health,
            sourceId: state.sourceId,
            registered: state.registered,
            capabilities: deps.runtime?.capabilities ?? {},
            versions: deps.runtime?.versions ?? {},
            hostFacts: deps.runtime?.facts ?? {},
            collector: collector.status(),
            memorySkill: {
              enabled: config.memorySkillEnabled === true,
              guidanceMode: memorySkillGuidanceMode(config),
              nativeSkillLoadState: 'unknown_unverified',
            },
            observations: deps.runtime?.observations ?? null,
            state: state.summary(),
          };
          if (a.detail === undefined) {
            return {
              ...legacy,
              detailHint: "精简有界摘要传 detail='summary'（确需判断能力时读）；完整诊断传 detail='diagnostics'；无参为旧版完整形状。",
            };
          }
          // summary/diagnostics：新鲜协商实际开关，任一失败只把对应实际状态
          // 记 unknown，不伪造、不整体失败。
          const probe = async (fn) => {
            try { return await fn(); } catch { return null; }
          };
          const [coreCapabilities, coreStatus] = await Promise.all([
            probe(() => guardedCall('GET', '/v1/memory/capabilities', { signal: exec?.signal, timeoutMs: 1000 })),
            probe(() => guardedCall('GET', '/v1/status', { signal: exec?.signal, timeoutMs: 1000 })),
          ]);
          const summary = buildStatusSummary({
            config,
            connection: legacy.connection,
            health,
            coreCapabilities,
            coreStatus,
            sourceId: state.sourceId,
            registered: state.registered,
            collectorStatus: legacy.collector,
            guidanceMode: memorySkillGuidanceMode(config),
            versions: deps.runtime?.versions ?? {},
          });
          if (a.detail === 'summary') return summary;
          // diagnostics：旧顶层字段全量语义 + 摘要的协议/权限/积压 +
          // 协商诊断；capabilities 恢复旧 runtime 能力登记，有效能力摘要
          // 在 diagnostics.effectiveCapabilities，不与旧字段同名冲突。
          return {
            ...summary,
            ...legacy,
            view: 'diagnostics',
            diagnostics: {
              coreCapabilities,
              effectiveCapabilities: summary.capabilities,
              // Core status 只保留诊断标量与队列（真实 buildStatus 形状
              // extract.*/storage.*，兼容顶层同名字段），不回传全量统计。
              coreStatus: coreStatus === null || typeof coreStatus !== 'object' || Array.isArray(coreStatus) ? null : {
                ready: coreStatus.ready ?? null,
                apiVersion: coreStatus.apiVersion ?? null,
                schemaVersion: coreStatus.schemaVersion ?? coreStatus.storage?.schemaVersion ?? null,
                workerState: coreStatus.workerState ?? coreStatus.extract?.workerState ?? null,
                extractQueue: coreStatus.extractQueue ?? coreStatus.extract?.queue ?? null,
                // HF03：Core 新增 extraction 解释字段有界透传（旧 Core 无此字段记 null，不伪造）。
                extraction: coreStatus.extraction && typeof coreStatus.extraction === 'object'
                  && !Array.isArray(coreStatus.extraction) ? {
                    mode: typeof coreStatus.extraction.mode === 'string' ? coreStatus.extraction.mode.slice(0, 32) : null,
                    interpretation: typeof coreStatus.extraction.interpretation === 'string'
                      ? coreStatus.extraction.interpretation.slice(0, 48) : null,
                    blocksForegroundMaintenance: coreStatus.extraction.blocksForegroundMaintenance === false ? false : null,
                  } : null,
                unresolvedConflicts: coreStatus.unresolvedConflicts ?? null,
                lastErrorCode: coreStatus.lastErrorCode ?? coreStatus.errors?.lastErrorCode ?? null,
              },
              runtimeCapabilities: deps.runtime?.capabilities ?? {},
            },
          };
        });
      },
    }),
  ];

  return tools;
}
