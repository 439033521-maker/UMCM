import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { streamEventsNdjson } from '../core/export';
import { timingSafeEqual } from 'node:crypto';
import { createHash } from 'node:crypto';
import { DbAdapter } from '../core/db';
import { Store } from '../core/store';
import { BlobStore } from '../core/blobs';
import { decideEventAccess } from '../core/policy';
import { listControlScopeExpansions, resolveControlScopeAmbiguity } from '../core/controls';
import { commitPrepared, ingestBatch, prepareEventFromBytes } from '../core/ingest';
import { parseSearchInput, parseReadInput, searchHistory, readHistory } from '../core/search';
import { GRANT_OPERATIONS, issueGrant, listGrants, revokeGrant } from '../core/grants';
import { buildStatus, runDoctor, type RuntimeInfo } from '../core/diagnostics';
import { Logger } from '../runtime/logger';
import { OpsRecorder, buildOpsSummary, normalizeRoute } from '../runtime/ops';
import { DEFAULT_RUNTIME_SETTINGS, type RuntimeSettings } from '../runtime/config';
import { parseCallerContextInput, parseMemorySearchRequest, parseMemoryUpdateRequest, parseSemanticTimeBinding, parseTargetAuthorization } from '../contracts/memory';
import { parseCollaborativeBatch, DEFAULT_COLLABORATIVE_POLICY, isValidSourceBindingId, type CollaborativePolicy } from '../contracts/collaborative';
import { applyCollaborativeBatchSafe, collaborativeCapabilities, collaborativeDetail, collaborativeEvidenceView, collaborativeReceiptPage, linkedTargetEvidenceReadiness, scopedGovernanceReadiness } from '../core/collaborative';
import type { GovernanceContext } from '../core/scope-access';
import {
  DEFAULT_OBSERVATION_POLICY, observationCandidates, submitObservation, runMaintenance,
  runRescan, observationMaintenanceStatus, observationMaintenanceForegroundItems, observationDetail, registerLegacyConsolidations,
  observationDiagnostics, parseObservationSubmitRequest, type ObservationPolicy,
} from '../core/observation';
import { parseTaskWriteRequest, parseProjectWriteRequest, parseTaskListQuery, parseProjectListQuery } from '../contracts/task';
import { parseContextRequest, parsePlanFeedback, parsePlanValidateRequest } from '../contracts/context';
import {
  applyMemoryUpdate, listControls, listPendingConfirmations, confirmPending,
  scanDuplicates, applyDuplicateGovernance, resolveCustomAlias, getPendingDecision,
} from '../core/memory';
import {
  diagnoseEvidenceConsistency, repairEvidenceConsistency,
  diagnosePendingVersionConsistency, previewPendingVersionRepair,
  repairPendingVersionConsistency,
} from '../core/evidence-append';
import type { EmbeddingRuntime } from '../runtime/embedding-runtime';
import type { OnlineBackupResult } from '../runtime/online-backup';
import {
  createEntity, getEntity, listEntities, registerAlias, listAliases, listPendingAliases,
  confirmAlias, rejectAlias, revokeAlias, correctAlias, confirmEntity, rejectEntity,
  revokeEntity, renameEntity, resolveAliasName, resolveEntitiesForText, entityCandidateTerms,
  entityHistory, entitySources, listEntityConflicts, diagnoseEntityConflicts,
  resolveEntityConflict, backfillEntityCandidates, entityBackfillStatus, revokeEntitySource, entityRevision,
  suggestEntityMerges, applyEntityMerge, assessEntityPair,
  type EntityScope,
} from '../core/entity';
import { applyTaskWrite, applyProjectWrite, getTask, listProjects, listTasks, taskView } from '../core/task';
import { memorySearch } from '../core/retrieve';
import {
  resolveMemoryIdentity,
  resolveSemanticTimeIdentity,
} from '../core/identity-resolve';
import {
  PlanCache,
  planWithCacheIdentity,
  validatePlan,
  recordFeedback,
  persistPlanToLedger,
  commitPlanCache,
  recordFeedbackToLedger,
  sourceCapability,
  type RecallConfig,
} from '../core/context';
import { parseUsageIngestRequest } from '../contracts/usage';
import { ingestUsage, listUsage, summarizeUsage, type UsageRates } from '../core/usage';
import type { ExtractionScheduler } from '../core/extract';
import { UmcmError, invalid } from '../contracts/errors';
import { queryAsOf } from '../core/asof';
import { versionState } from '../core/version-state';
import { linksFrom, listConflicts, provenanceFrom, provenanceTo, resolveConflict } from '../core/lineage';
import { findPlan, markHostChange, planItems, recordVisibility } from '../core/recall-ledger';
import { randomUUID } from 'node:crypto';
import {
  API_VERSION,
  INGEST_MODES,
  LIMITS,
  parseBatch,
  parseImportEnvelope,
  type EventEnvelope,
  type IngestBatch,
} from '../contracts/events';

export type HttpDeps = {
  db: DbAdapter;
  store: Store;
  blobs: BlobStore;
  logger: Logger;
  runtime: RuntimeInfo;
  secrets: { adapterToken: string; ownerToken: string };
  pragmas: Record<string, string | number>;
  sqlSha256: string;
  onStop: () => void;
  /** 测试用：COMMIT 前强杀（E03）。 */
  killBeforeCommit?: () => boolean;
  /** S2：提取调度器（未提供时提取管理路由返回 501）。 */
  scheduler?: ExtractionScheduler;
  /** S2：召回计划缓存（默认每服务器一个 RAM LRU）。 */
  planCache?: PlanCache;
  /**
   * S4 §7.1：recall 使用的只读连接。缺省时由本服务器按同一数据库文件另开一个
   * SQLite readOnly 连接（任何写入尝试由 SQLite 直接拒绝），服务器关闭时一并关闭。
   */
  readDb?: DbAdapter;
  /** S4：召回预算与计划生命周期配置（缺省用 DEFAULT_RECALL_CONFIG）。 */
  recallConfig?: Partial<RecallConfig>;
  /** S4：价格表（config.json 的 usageRates 段；缺省为空表，费用一律 unknown）。 */
  usageRates?: UsageRates;
  /** S2：事件写入后的调度唤醒钩子（§5.1 事件唤醒）。 */
  onIngest?: () => void;
  /** S5 §11.2：RAM 运维记录器（只记录路由/状态码/时延/错误码，不含正文与凭据）。 */
  ops?: OpsRecorder;
  /** S5：运行模式与唤醒锁设置（仅用于 /v1/admin/ops 展示）。 */
  settings?: RuntimeSettings;
  wakeLockHeld?: boolean;
  /**
   * H03：服务端凭据绑定。Adapter 凭据对应的来源身份只能由服务端配置给出，
   * 不得由客户端在请求体中声明；未绑定时 Adapter 不具备任何显式原件权限。
   */
  sourceBindings?: { adapterSourceId?: string; hostSourceId?: string };
  /** H03：可信宿主入口凭据；未配置时宿主签发授权的入口不可用（BLOCKED）。 */
  hostToken?: string;
  /**
   * S5-M3.2 D2：Embedding 运行时协调层（默认关闭、零调用）。
   * 未挂载时四入口走既有路径，embedding 管理入口如实报告未挂载。
   */
  embeddingRuntime?: EmbeddingRuntime;
  /** M4.1 协作式管理所有者策略（默认关闭）。 */
  collaborativePolicy?: CollaborativePolicy;
  /** M4.2 归纳治理策略（默认关闭）。 */
  observationPolicy?: ObservationPolicy;
  /**
   * S5-M3.2 D2：待确认版本修复的强制前置备份（在线 DB 快照）。
   * 未提供时修复入口拒绝执行（备份强制，不可跳过）。
   */
  createRepairBackup?: () => OnlineBackupResult;
  /**
   * R21：停机准入边界。返回 true 后除 /health（ready=false）与
   * /v1/admin/stop（幂等）外一律 503 CORE_NOT_READY（retryable），
   * 不再接受产生持久化工作的新请求；已准入请求不中断。
   */
  isStopping?: () => boolean;
};

export type UmcmHttpServer = Server & {
  /** Hotfix2 R27：真实业务任务在途数（handle 完成才递减，客户端断开不递减；
   * 停机控制请求明确排除，不依赖固定减一假设）。 */
  umcmInFlight: () => number;
  /** HTTP 连接在途数（仅诊断，不作排空依据）。 */
  umcmConnections: () => number;
};

/** §10.1 S2 路由：召回、记忆控制、项目/任务、用量与提取管理。 */
const S2_ROUTES = [
  '/v1/recall',
  '/v1/context/validate',
  '/v1/context/feedback',
  '/v1/memory/search',
  '/v1/memory/update',
  '/v1/memory/manage',
  '/v1/memory/capabilities',
  '/v1/memory/evidence',
  '/v1/memory/detail',
  '/v1/memory/observation',
  // HF16-02 版本化治理写入口：刻意不在任何旧路由前缀之下
  // （update/manage/observation 均非其前缀），真实 HF13/14/15 对该
  // 路径一律 404 未知路由、零业务写（已实测，见 HF16-02 证据）。
  '/v1/memory/governance-write/v1',
  // HF18 §3.3 窄只读身份解析：旧 Core 无此路由一律 404，
  // 新 Adapter 对需要候选唯一性证明的控制保守拒绝，不 fallback。
  '/v1/memory/identity-resolve/v1',
  '/v1/memory/controls',
  '/v1/projects',
  '/v1/tasks',
  '/v1/usage',
  '/v1/admin/extract',
];

function isS2Route(path: string): boolean {
  return S2_ROUTES.some((p) => path === p || path.startsWith(`${p}/`));
}

function sendJson(
  res: ServerResponse, status: number, body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

function ok(
  res: ServerResponse, data: unknown, status = 200,
  extraHeaders?: Record<string, string>,
): void {
  sendJson(res, status, { ok: true, data }, extraHeaders);
}

/**
 * HF11-04 同响应证明（可选兼容 HTTP 响应头，命名与 Adapter
 * core-client.js PROOF_HEADERS 一致，不依赖版本号）：
 * - `x-umcm-instance-id`：产生本响应的 Core 运行实例 ID；
 * - `x-umcm-caller-gate: related-maintenance-v1`：本响应
 *   relatedMaintenance 已经服务端 caller scope gate 过滤；
 * - `x-umcm-linked-gate: linked-current-v1`：本响应实际走了
 *   linked_current 目标取证校验路径（或 capabilities 有效宣告）。
 * marker 只在实际完成相关校验的路径产生，不从请求自报/模型参数获得，
 * 不代表 caller 对所有 scope 自动有授权；未走 gate 分支（owner_audit、
 * 治理关闭、旧 evidence 路径等）不冒充 proof。旧 Adapter 忽略响应头，
 * 原请求/返回合同不变；不新增 endpoint/DB schema。
 */
const PROOF_INSTANCE_HEADER = 'x-umcm-instance-id';
const PROOF_CALLER_GATE_HEADER = 'x-umcm-caller-gate';
const PROOF_LINKED_GATE_HEADER = 'x-umcm-linked-gate';
const PROOF_SCOPED_GOVERNANCE_HEADER = 'x-umcm-scoped-governance';
const PROOF_GOVERNANCE_WRITE_HEADER = 'x-umcm-governance-write';
const CALLER_GATE_MARKER = 'related-maintenance-v1';
const LINKED_GATE_MARKER = 'linked-current-v1';
const SCOPED_GOVERNANCE_MARKER = 'scoped-governance-v1';
const GOVERNANCE_WRITE_MARKER = 'governance-write-v1';

function proofHeaders(
  deps: HttpDeps,
  gates: {
    callerGate?: boolean; linkedGate?: boolean; scopedGovernance?: boolean;
    governanceWrite?: boolean;
  } = {},
): Record<string, string> {
  return {
    [PROOF_INSTANCE_HEADER]: deps.runtime.instanceId,
    ...(gates.callerGate === true
      ? { [PROOF_CALLER_GATE_HEADER]: CALLER_GATE_MARKER } : {}),
    ...(gates.linkedGate === true
      ? { [PROOF_LINKED_GATE_HEADER]: LINKED_GATE_MARKER } : {}),
    ...(gates.scopedGovernance === true
      ? { [PROOF_SCOPED_GOVERNANCE_HEADER]: SCOPED_GOVERNANCE_MARKER } : {}),
    ...(gates.governanceWrite === true
      ? { [PROOF_GOVERNANCE_WRITE_HEADER]: GOVERNANCE_WRITE_MARKER } : {}),
  };
}

/**
 * HF14-01 唯一可信治理上下文派生（全部治理入口共用）：
 * - owner token → owner；
 * - adapter caller 可信 ⟺ 服务端 sourceBindings 合法绑定存在，
 *   且 callerContext.sourceId（若携带）与绑定一致、body sourceId
 *   （若携带）与绑定一致，并携带真实 conversationId；
 * - 无绑定/缺 caller/旧 Adapter → 无可信 caller：global 与普通显式
 *   读保持，非 global 治理在 Core fail closed；
 * - callerContext.epoch 与当前 restoreEpoch 不一致 → 409；
 * - 模型自报 sourceId/conversationId 本身不构成授权，可信性来自
 *   adapterToken + 服务端绑定 + 会话/项目真实记录（scope-access）。
 */
function deriveGovernance(
  deps: HttpDeps, isOwner: boolean, rawCallerContext: unknown,
  opts: { bodySourceId?: string; legacyConversationId?: string } = {},
): GovernanceContext {
  const caller = parseCallerContextInput(rawCallerContext);
  if (caller?.epoch !== undefined && caller.epoch !== deps.store.restoreEpoch()) {
    throw new UmcmError('EPOCH_MISMATCH', 'callerContext.epoch 与当前恢复代际不一致，请重新协商能力与绑定后重试');
  }
  if (isOwner) return { principal: 'owner' };
  const boundSource = isValidSourceBindingId(deps.sourceBindings?.adapterSourceId)
    ? deps.sourceBindings.adapterSourceId : undefined;
  if (boundSource !== undefined && opts.bodySourceId !== undefined
    && opts.bodySourceId !== boundSource) {
    throw new UmcmError('UNAUTHORIZED', 'sourceId 与服务端绑定身份不一致');
  }
  if (boundSource !== undefined && caller?.sourceId !== undefined
    && caller.sourceId !== boundSource) {
    throw new UmcmError('UNAUTHORIZED', 'callerContext.sourceId 与服务端绑定身份不一致');
  }
  if (caller !== undefined && opts.legacyConversationId !== undefined
    && caller.conversationId !== opts.legacyConversationId) {
    throw new UmcmError('UNAUTHORIZED', 'callerContext.conversationId 与请求会话不一致');
  }
  const conversationId = caller?.conversationId ?? opts.legacyConversationId ?? null;
  return {
    principal: 'adapter',
    caller: {
      sourceId: boundSource ?? caller?.sourceId ?? null,
      conversationId,
      trusted: boundSource !== undefined && conversationId !== null,
      epoch: caller?.epoch ?? null,
    },
    allowedScopes: (deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY).scopes,
  };
}

/**
 * HF16-02 版本化治理写入口（POST /v1/memory/governance-write/v1）。
 * 危险写请求本身在旧 Core 不可能按旧语义执行：旧版无此路由且不在
 * 任何通配/前缀派发之下（HF13/14/15 实测 404、零写）。新 Core 在
 * 进入业务写前校验 protocolVersion/operation 白名单/认证（S2 路由
 * 鉴权）/expectedCoreInstanceId/restoreEpoch/callerContext 一致性，
 * 再复用既有 parse + 业务函数（deriveGovernance + scope-access +
 * 既有事务），不复制业务逻辑。capabilities 宣告只是发现/预检，
 * 不是授权；每次请求仍逐项裁决。
 *
 * maintenance 其他 mode 清单（route/scope/理由）：
 * - status/foreground/diagnostics：只读，保留旧 observation 路由 +
 *   同响应 proof，治理投影由 deriveGovernance/scope-access 裁决；
 * - rescan：显式 scope 状态写（入队+run），纳入本入口
 *   （observation_rescan），旧路由保留 HF15 治理门禁供旧 Adapter；
 * - run：跨全部 scope 的确定性队列处理（状态写、无 scope 参数），
 *   纳入本入口（observation_maintenance_run，要求 owner 或可信
 *   绑定 caller）；旧路由收紧为 owner-only，Adapter 不得借旧路由
 *   触发跨 scope 处理，内部确定性维护语义不变；
 * - legacy_register：多 scope 身份登记，限制 owner/内部通道
 *   （旧路由 owner-only + 业务层 owner 校验），不进 Adapter 白名单。
 */
const GOVERNANCE_WRITE_PATH = '/v1/memory/governance-write/v1';
const GOVERNANCE_WRITE_OPERATIONS = [
  'memory_update', 'memory_manage', 'observation_submit',
  'observation_rescan', 'observation_maintenance_run',
] as const;
type GovernanceWriteOperation = (typeof GOVERNANCE_WRITE_OPERATIONS)[number];

/** governanceWriteV1 有效能力：global 与 scoped 就绪分开、逐操作宣告。 */
function governanceWriteCapability(deps: HttpDeps, isOwner: boolean): Record<string, unknown> {
  const policy = deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY;
  const obs = deps.observationPolicy ?? DEFAULT_OBSERVATION_POLICY;
  const bound = isOwner || isValidSourceBindingId(deps.sourceBindings?.adapterSourceId);
  const scopedReason = bound ? 'ready' : 'binding_required';
  const op = (globalReady: boolean, scopedReady: boolean, globalReason: string) => ({
    globalReady, scopedReady,
    globalReason: globalReady ? 'ready' : globalReason,
    scopedReason: scopedReady ? 'ready' : (globalReady ? scopedReason : globalReason),
  });
  return {
    protocolVersion: 1,
    path: GOVERNANCE_WRITE_PATH,
    operations: [...GOVERNANCE_WRITE_OPERATIONS],
    // HF19 §4：targetAuthorization v2 binding assertion（事务内
    // 严格候选集合复核）。旧 Core 缺字段 = 不支持，新 Adapter 对
    // 依赖唯一性的危险写明确 unavailable，不降级 v1/旧端点。
    bindingAssertionV2: true,
    // HF20 S2：binding assertion 事务复核与严格读使用完全相同
    // 的 strict any 并集候选集合（不按 mode 收窄）。HF19 及更旧
    // Core 无此字段：新 Adapter 对依赖集合唯一性的写明确拒绝、
    // 零写，不降 v1/legacy；精确 ID 路径不依赖此能力。
    bindingAssertionSameSetV2: true,
    // HF26 S2：semantic_time_unique 类型化绑定断言（语义候选
    // 并集事务复查）。旧 Core 缺字段：新 Adapter 不发送语义
    // 条件，保守 unavailable/明确确认（明说明词槽可 exact 回退）。
    bindingAssertionSemanticTimeV1: true,
    // global 安全操作（显式 global 目标/声明 global 治理写）与必须
    // 绑定 caller 的 scoped 操作就绪分开，不混写成一个假布尔值。
    globalReady: true,
    globalReason: 'ready',
    scopedReady: bound,
    scopedReason,
    readiness: {
      memory_update: op(true, bound, 'ready'),
      memory_manage: op(policy.enabled === true, policy.enabled === true && bound, 'disabled'),
      observation_submit: op(obs.enabled === true, obs.enabled === true && bound, 'disabled'),
      observation_rescan: op(obs.enabled === true, obs.enabled === true && bound, 'disabled'),
      // run 跨全部 scope：无 global 就绪口径，必须 owner/可信绑定。
      observation_maintenance_run: op(false, obs.enabled === true && bound,
        obs.enabled === true ? 'binding_required' : 'disabled'),
    },
  };
}

type GovernanceWriteEnvelope = {
  operation: GovernanceWriteOperation;
  callerContext: ReturnType<typeof parseCallerContextInput>;
  request: Record<string, unknown>;
  targetAuthorization?: Record<string, unknown>;
};

/**
 * envelope 严格解析（业务写前）：未知字段/未知 operation/缺关键字段
 * 一律拒绝；实例与 epoch 前置条件不符在任何业务函数调用前拒绝，
 * 不产生 revision/receipt/queue/run 副作用。targetAuthorization 为
 * HF16-01 内部控制声明预留字段，仅 memory_update 可携、原样透传
 * 业务层（其结构校验与事务内裁决属 HF16-01 合同）。
 */
function parseGovernanceWriteEnvelope(
  deps: HttpDeps, isOwner: boolean, raw: unknown,
): GovernanceWriteEnvelope {
  const body = assertObject(raw, 'governance-write 请求体');
  for (const k of Object.keys(body)) {
    if (!['protocolVersion', 'operation', 'expectedCoreInstanceId', 'restoreEpoch',
      'callerContext', 'request', 'targetAuthorization'].includes(k)) {
      throw invalid(`未知字段 ${k}`);
    }
  }
  if (body.protocolVersion !== 1) {
    throw invalid('governance-write protocolVersion 必须是 1', 'governance_write_protocol_unsupported');
  }
  if (typeof body.operation !== 'string'
    || !(GOVERNANCE_WRITE_OPERATIONS as readonly string[]).includes(body.operation)) {
    throw invalid(`未知 governance-write operation ${String(body.operation)}`,
      'governance_write_operation_unsupported');
  }
  const operation = body.operation as GovernanceWriteOperation;
  if (typeof body.expectedCoreInstanceId !== 'string'
    || body.expectedCoreInstanceId.length === 0 || body.expectedCoreInstanceId.length > 512) {
    throw invalid('expectedCoreInstanceId 必填');
  }
  if (body.expectedCoreInstanceId !== deps.runtime.instanceId) {
    throw new UmcmError('OPERATION_CONFLICT',
      'expectedCoreInstanceId 与当前 Core 实例不一致（热切换/换实例），未执行治理写',
      'instance_mismatch');
  }
  if (typeof body.restoreEpoch !== 'string'
    || body.restoreEpoch.length === 0 || body.restoreEpoch.length > 128) {
    throw invalid('restoreEpoch 必填');
  }
  if (body.restoreEpoch !== deps.store.restoreEpoch()) {
    throw new UmcmError('EPOCH_MISMATCH',
      'restoreEpoch 与当前恢复代际不一致，未执行治理写，请重新协商后重试');
  }
  const callerContext = parseCallerContextInput(body.callerContext);
  if (!isOwner && (callerContext === undefined
    || typeof callerContext.conversationId !== 'string'
    || callerContext.conversationId.length === 0)) {
    throw new UmcmError('UNAUTHORIZED', 'governance-write 需要可信 callerContext（宿主会话）');
  }
  if (callerContext?.epoch !== undefined && callerContext.epoch !== body.restoreEpoch) {
    throw new UmcmError('EPOCH_MISMATCH', 'callerContext.epoch 与 envelope restoreEpoch 不一致');
  }
  const request = assertObject(body.request, 'governance-write request');
  // request 内 callerContext/restoreEpoch/sourceId 与 envelope 不得冲突；
  // 缺 callerContext 时以 envelope 为准注入（业务 parse 仍严格校验）。
  const innerCaller = parseCallerContextInput(request.callerContext);
  if (innerCaller !== undefined && callerContext !== undefined
    && (innerCaller.sourceId !== callerContext.sourceId
      || innerCaller.conversationId !== callerContext.conversationId
      || (innerCaller.epoch !== undefined && callerContext.epoch !== undefined
        && innerCaller.epoch !== callerContext.epoch))) {
    throw new UmcmError('UNAUTHORIZED', 'request.callerContext 与 envelope callerContext 不一致');
  }
  if (request.restoreEpoch !== undefined && request.restoreEpoch !== null
    && request.restoreEpoch !== body.restoreEpoch) {
    throw new UmcmError('EPOCH_MISMATCH', 'request.restoreEpoch 与 envelope restoreEpoch 不一致');
  }
  if (!isOwner && callerContext?.sourceId !== undefined
    && typeof request.sourceId === 'string' && request.sourceId !== callerContext.sourceId) {
    throw new UmcmError('UNAUTHORIZED', 'request.sourceId 与 callerContext.sourceId 不一致');
  }
  let targetAuthorization: Record<string, unknown> | undefined;
  if (body.targetAuthorization !== undefined && body.targetAuthorization !== null) {
    if (operation !== 'memory_update') {
      throw invalid('targetAuthorization 仅用于 memory_update');
    }
    targetAuthorization = assertObject(body.targetAuthorization, 'targetAuthorization');
  }
  return {
    operation,
    callerContext,
    request: callerContext === undefined || innerCaller !== undefined
      ? request : { ...request, callerContext },
    ...(targetAuthorization !== undefined ? { targetAuthorization } : {}),
  };
}

function fail(res: ServerResponse, err: unknown): void {
  if (err instanceof UmcmError) {
    sendJson(res, err.status, { ok: false, error: { code: err.code, message: err.message, retryable: err.retryable } });
    return;
  }
  sendJson(res, 500, {
    ok: false,
    error: { code: 'INTERNAL', message: '内部错误', retryable: false },
  });
}

/**
 * HF11-04：task/project 写边界的已注册来源校验。未注册 sourceId 以
 * 结构化 INVALID_INPUT 拒绝（无写入），不落入 mutations 外键裸 500；
 * 不放宽注册授权，合法已注册来源路径不变。
 */
function requireRegisteredSource(deps: HttpDeps, sourceId: string): void {
  if (deps.store.source(sourceId) === undefined) {
    throw invalid(`sourceId 未注册：${sourceId}（请先经正式源注册）`);
  }
}

function tokenEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = /^Bearer\s+(.+)$/.exec(h.trim());
  return m === null ? null : m[1];
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > maxBytes) {
      throw new UmcmError('PAYLOAD_TOO_LARGE', `请求体超过 ${maxBytes} 字节上限`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const ct = req.headers['content-type'];
  if (typeof ct !== 'string' || !ct.toLowerCase().startsWith('application/json')) {
    throw invalid('Content-Type 必须是 application/json');
  }
  const body = await readBody(req, maxBytes);
  if (body.length === 0) throw invalid('请求体为空');
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw invalid('请求体不是合法 JSON');
  }
}

function requireAdapter(req: IncomingMessage, deps: HttpDeps): void {
  const token = bearer(req);
  if (token === null || !tokenEquals(token, deps.secrets.adapterToken)) {
    throw new UmcmError('UNAUTHORIZED', '缺少或无效的访问凭据');
  }
}

function requireOwner(req: IncomingMessage, deps: HttpDeps): void {
  const token = bearer(req);
  if (token === null || !tokenEquals(token, deps.secrets.ownerToken)) {
    throw new UmcmError('UNAUTHORIZED', '缺少或无效的所有者管理凭据');
  }
}

function assertObject(v: unknown, where: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid(`${where} 必须是对象`);
  return v as Record<string, unknown>;
}

/**
 * HF24 §3.1 来源条件登记（sourceRegistrationCasV1）：内存协调器，
 * 作用域为单个 createHttpServer 运行实例，按 sourceId 至多一条记录，
 * 绑定 coreInstanceId + restoreEpoch + dbId。只处理来源登记，不写
 * capabilities_json、不改业务表/migration、无定时器、不维护请求历史。
 * 检查→Store.registerSource 同步事务→推进 token 连续执行（中间无
 * await）；事务失败不推进 token。旧 token 迟到提交条件冲突零更新，
 * 精确重放（当前 attemptId + 同指纹）先于 token 冲突判断回放原回执。
 */
type SourceRegistrationCondition = {
  v: 1;
  expectedCoreInstanceId: string;
  expectedRestoreEpoch: string;
  expectedDbId?: string;
  expectedToken: string | null;
  attemptId: string;
};

type SourceRegistrationIdentity = {
  coreInstanceId: string;
  restoreEpoch: string;
  dbId: string;
};

type SourceRegistrationRecord = {
  identity: SourceRegistrationIdentity;
  token: string;
  conditionalMode: boolean;
  attemptId: string | null;
  fingerprint: string | null;
  receipt: Record<string, unknown> | null;
};

function registrationString(v: unknown, field: string, max: number): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max
    || /[\u0000-\u001f\u007f]/.test(v)) {
    throw invalid(`registration.${field} 必须是非空字符串（≤${max}）`);
  }
  return v;
}

/** registration 条件对象严格校验：未知/缺失/畸形字段一律拒绝（400）。 */
function parseSourceRegistration(raw: unknown): SourceRegistrationCondition {
  const body = assertObject(raw, 'registration');
  for (const k of Object.keys(body)) {
    if (!['v', 'expectedCoreInstanceId', 'expectedRestoreEpoch', 'expectedDbId',
      'expectedToken', 'attemptId'].includes(k)) {
      throw invalid(`registration 未知字段 ${k}`);
    }
  }
  if (body.v !== 1) throw invalid('registration.v 必须是 1');
  const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(body, k);
  if (!has('expectedToken')) throw invalid('registration.expectedToken 必填（允许 null）');
  const expectedToken = body.expectedToken === null
    ? null
    : registrationString(body.expectedToken, 'expectedToken', 1024);
  return {
    v: 1,
    expectedCoreInstanceId: registrationString(
      body.expectedCoreInstanceId, 'expectedCoreInstanceId', 512),
    expectedRestoreEpoch: registrationString(
      body.expectedRestoreEpoch, 'expectedRestoreEpoch', 128),
    ...(has('expectedDbId')
      ? { expectedDbId: registrationString(body.expectedDbId, 'expectedDbId', 512) }
      : {}),
    expectedToken,
    attemptId: registrationString(body.attemptId, 'attemptId', 128),
  };
}

function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const obj = v as Record<string, unknown>;
  return `{${Object.keys(obj).sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}

/** 指纹覆盖原登记字段与条件身份，不依赖模型数据或时间戳。 */
function sourceRegistrationFingerprint(input: {
  sourceId: string; host: string; profile: string;
  version: string | null; capabilities: Record<string, unknown>;
  registration: SourceRegistrationCondition;
}): string {
  return createHash('sha256').update(stableStringify({
    sourceId: input.sourceId,
    host: input.host,
    profile: input.profile,
    version: input.version,
    capabilities: input.capabilities,
    registration: {
      v: input.registration.v,
      expectedCoreInstanceId: input.registration.expectedCoreInstanceId,
      expectedRestoreEpoch: input.registration.expectedRestoreEpoch,
      expectedDbId: input.registration.expectedDbId ?? null,
      expectedToken: input.registration.expectedToken,
      attemptId: input.registration.attemptId,
    },
  }), 'utf8').digest('hex');
}

const defaultPlanCache = new PlanCache();

export function createHttpServer(deps: HttpDeps): UmcmHttpServer {
  // recall 热路径的只读连接与只读 Store（不写 SQLite、不等待模型）。
  const ownsReadDb = deps.readDb === undefined;
  const readDb = deps.readDb ?? new DbAdapter(deps.db.path, { readOnly: true });
  if (ownsReadDb) readDb.applyPragmas();
  const readStore = new Store(readDb);
  const usageRates: UsageRates = deps.usageRates ?? {};
  // HF24 §3.1：本运行实例的来源登记协调器（每 source 至多一条）。
  const sourceRegistrations = new Map<string, SourceRegistrationRecord>();
  let sourceRegistrationRevision = 0;
  const registrationIdentity = (): SourceRegistrationIdentity => ({
    coreInstanceId: deps.runtime.instanceId,
    restoreEpoch: deps.store.restoreEpoch(),
    dbId: deps.store.dbId(),
  });
  const registrationRecord = (
    sourceId: string, identity: SourceRegistrationIdentity,
  ): SourceRegistrationRecord | undefined => {
    const record = sourceRegistrations.get(sourceId);
    if (record === undefined) return undefined;
    // 实例/恢复代次/数据库身份变化后旧令牌与条件模式一并失效。
    if (record.identity.coreInstanceId !== identity.coreInstanceId
      || record.identity.restoreEpoch !== identity.restoreEpoch
      || record.identity.dbId !== identity.dbId) {
      sourceRegistrations.delete(sourceId);
      return undefined;
    }
    return record;
  };
  const nextRegistrationToken = (identity: SourceRegistrationIdentity): string => {
    sourceRegistrationRevision += 1;
    return `sr1:${sourceRegistrationRevision}:${identity.coreInstanceId}`
      + `:${identity.restoreEpoch}:${identity.dbId}`;
  };
  let connections = 0;
  let activeTasks = 0;
  const server = createServer((req, res) => {
    connections += 1;
    let connCounted = true;
    const decConn = (): void => { if (connCounted) { connCounted = false; connections -= 1; } };
    res.on('finish', decConn);
    res.on('close', decConn);
    const started = Date.now();
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname;
    // R27：业务任务生命周期与连接生命周期分离。停机控制请求以明确身份
    // 排除在排空计数外；其余请求在 handle() 真正 settle 后才递减，
    // 客户端提前断开（close）不误报排空完成。
    const isStopControl = method === 'POST' && path === '/v1/admin/stop';
    if (!isStopControl) activeTasks += 1;
    let taskCounted = !isStopControl;
    const decTask = (): void => { if (taskCounted) { taskCounted = false; activeTasks -= 1; } };

    const handle = async (): Promise<void> => {
      const stopping = deps.isStopping?.() === true;
      if (method === 'GET' && path === '/health') {
        // 健康检查只给运行状态与协议版本，不给数据库内容、路径和密钥（§10）。
        // R21：停机中仍 200（CLI 以不可达判停），但 ready=false 如实报告。
        sendJson(res, 200, {
          status: stopping ? 'stopping' : 'ok',
          apiVersion: API_VERSION,
          instanceId: deps.runtime.instanceId,
          ready: !stopping,
          // HF24 §3.1：条件登记能力声明；老 Core 无此字段，
          // Adapter 不得据任意网络错误猜测支持情况。
          sourceRegistrationCasV1: true,
        });
        return;
      }
      // R21 准入边界：进入 STOPPING 后不再接受普通新工作（含只读查询，
      // 避免排空后新增持久化/回调）；stop 本身幂等放行。
      if (stopping && !(method === 'POST' && path === '/v1/admin/stop')) {
        res.setHeader('connection', 'close');
        throw new UmcmError('CORE_NOT_READY', 'Core 正在停机，请在重启后重试');
      }

      if (isS2Route(path)) {
        const token = bearer(req);
        const isOwner = token !== null && tokenEquals(token, deps.secrets.ownerToken);
        const isAdapter = token !== null && tokenEquals(token, deps.secrets.adapterToken);
        if (!isOwner && !isAdapter) throw new UmcmError('UNAUTHORIZED', '缺少或无效的访问凭据');
        const planCache = deps.planCache ?? defaultPlanCache;
        const requireOwnerRoute = (): void => {
          if (!isOwner) throw new UmcmError('UNAUTHORIZED', '该路由需要所有者管理凭据');
        };

        if (method === 'POST' && path === '/v1/recall') {
          // 召回计划在同步只读快照内生成；Embedding 启用时先在快照外
          // 异步预计算查询候选再注入（外部耗时与 Core 耗时分别记录），
          // 关闭/失败时 retrieval=undefined/降级注入，结果等价基础路径。
          const req2 = parseContextRequest(await readJson(req, 256 * 1024));
          // HF10-02：req2 自报 sourceId 不可信；仅普通 adapterToken 且
          // sourceBindings 核验一致时，caller pair 才可信（会话/项目
          // 记录在 Core 内按 pair 解析）。owner_audit 不冒充普通治理，
          // source 不匹配/未绑定时普通召回不变、非 global meta 不返回。
          const recallBoundSource = isValidSourceBindingId(deps.sourceBindings?.adapterSourceId)
            ? deps.sourceBindings.adapterSourceId : undefined;
          const recallCallerContext = {
            sourceId: req2.sourceId,
            conversationId: req2.conversationId,
            trusted: !isOwner && recallBoundSource !== undefined
              && recallBoundSource === req2.sourceId,
          };
          const recallRelated = {
            // HF9-03：tool mode 才附加治理元数据；recallEnabled=false
            // 只约束派生召回，不关闭前台维护发现。
            enabled: !isOwner && req2.mode === 'tool'
              && deps.observationPolicy?.enabled === true
              && (deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY).enabled === true,
            allowedScopes: (deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY).scopes,
          };
          const { plan, identity, pendingCache } = deps.embeddingRuntime !== undefined
            ? (await deps.embeddingRuntime.runEntrance('auto_recall', req2.userText, (retrieval) =>
                planWithCacheIdentity(readDb, readStore, planCache, req2, Date.now(), {
                  persist: 'deferred',
                  ...(deps.recallConfig !== undefined ? { config: deps.recallConfig } : {}),
                  observationRecallEnabled: (deps.observationPolicy?.enabled === true
                    && deps.observationPolicy?.recallEnabled === true),
                  relatedMaintenance: recallRelated,
                  callerContext: recallCallerContext,
                  ...(retrieval !== undefined ? { retrieval } : {}),
                }))).result
            : planWithCacheIdentity(readDb, readStore, planCache, req2, Date.now(), {
                persist: 'deferred',
                ...(deps.recallConfig !== undefined ? { config: deps.recallConfig } : {}),
                observationRecallEnabled: (deps.observationPolicy?.enabled === true
                  && deps.observationPolicy?.recallEnabled === true),
                relatedMaintenance: recallRelated,
                callerContext: recallCallerContext,
              });
          // 只记录计数与覆盖，不记录任何记忆块正文。
          deps.logger.log('info', 'recall_planned', {
            blocks: plan.blocks.length,
            estimatedTokens: plan.estimatedTokens,
            tokenEstimate: plan.tokenEstimate,
            budget: plan.budget,
            coverage: plan.coverage,
            latencyMs: Date.now() - started,
          });
          // 召回计划在只读快照内生成；召回账本必须写入主连接，否则账本永远为空。
          // 同 requestKey 的不同指纹必须冲突；其他写入失败不得改变召回语义。
          try {
            // R14/Hotfix2 R22：主连接以生成时冻结的 identity 完整持久化；
            // 落账成功后才确认 planId、写成功缓存并返回。持久化失败为
            // 可重试错误，不返回记忆块/临时 planId，不登记 returned。
            plan.planId = persistPlanToLedger(deps.db, deps.store, plan, req2, Date.now(), identity);
            commitPlanCache(planCache, pendingCache);
          } catch (err) {
            planCache.deleteByPlanId(plan.planId);
            deps.logger.log('warn', 'recall_ledger_persist_failed', {
              detail: err instanceof UmcmError ? (err.detail ?? err.code) : 'unknown',
            });
            throw err;
          }
          // HF11-04：治理 meta 实际经 caller gate 计算时才发 proof。
          ok(res, plan, 200, proofHeaders(deps, { callerGate: recallRelated.enabled, scopedGovernance: recallRelated.enabled }));
          return;
        }

        if (method === 'POST' && path === '/v1/context/validate') {
          const v = parsePlanValidateRequest(await readJson(req, 64 * 1024));
          const revision = readDb.readSnapshot(() => readStore.memoryRevision());
          const entRevision = readDb.readSnapshot(() => entityRevision(readDb));
          ok(res, validatePlan(planCache, v, revision, entRevision));
          return;
        }

        if (method === 'POST' && path === '/v1/context/feedback') {
          const fb = parsePlanFeedback(await readJson(req, 64 * 1024));
          const revision = readDb.readSnapshot(() => readStore.memoryRevision());
          // applied 的能力证据只来自 Core 侧登记的来源能力，不信任请求自行声明。
          const dynamicInjectVerified = sourceCapability(deps.store, fb.sourceId, 'dynamicInject') === 'verified';
          const entRevision = readDb.readSnapshot(() => entityRevision(readDb));
          // R28：接收时间取请求入口时刻，与宿主观察时间区分并统一判定。
          const fbResult = recordFeedback(planCache, fb, revision, { dynamicInjectVerified }, entRevision, deps.db, started);
          // R20：账本落盘结果必须进入回执；未落盘不得报成功，Adapter 据
          // ledgerPersisted/retryable 有界重试同一反馈（CAS 保证不重复副作用）。
          const ledger = recordFeedbackToLedger(deps.db, fb, fbResult, Date.now());
          const ledgerPersisted = ledger.persisted;
          if (!ledgerPersisted && fbResult.accepted) {
            deps.logger.log('warn', 'feedback_ledger_failed', { reason: ledger.reason });
          }
          deps.ops?.recordFeedback({
            at: Date.now(),
            status: String(fbResult.status),
            reason: fbResult.reason ?? null,
            accepted: fbResult.accepted === true && ledgerPersisted,
          });
          // Hotfix2 R25 回执契约：status=裁决后有效提交状态（兼容字段），
          // submittedStatus=提交原值，persistedStatus=落账后账本实际状态，
          // transitioned=是否真正转换，duplicate=无转换的重复/迟到反馈。
          ok(res, {
            ...fbResult,
            accepted: fbResult.accepted && ledgerPersisted,
            ledgerPersisted,
            persistedStatus: ledger.persistedStatus,
            transitioned: ledgerPersisted ? ledger.transitioned : false,
            duplicate: ledgerPersisted ? !ledger.transitioned && fbResult.accepted : fbResult.duplicate,
            retryable: !ledgerPersisted && fbResult.accepted,
            ...(!ledgerPersisted && fbResult.accepted
              ? { ledgerReason: ledger.reason }
              : {}),
          });
          return;
        }

        if (method === 'POST' && path === '/v1/memory/search') {
          const searchReq = parseMemorySearchRequest(await readJson(req, 256 * 1024));
          // U02：显式原件请求不是管理权限；只有所有者凭据进入 owner_audit。
          const management = isOwner;
          // HF10-02：内部 callerContext 只决定治理提示授权，与搜索筛选
          // projectId/conversation 隔离。source 只认服务端 sourceBindings
          // 核验：普通 adapterToken + 合法绑定 + callerContext.sourceId
          // （若携带）与绑定一致才可信；未绑定/陌生/冒充/owner 时
          // 普通旧检索照常，非 global 治理 meta fail closed。
          const searchBoundSource = isValidSourceBindingId(deps.sourceBindings?.adapterSourceId)
            ? deps.sourceBindings.adapterSourceId : undefined;
          const searchCallerContext = {
            sourceId: searchBoundSource ?? searchReq.callerContext?.sourceId ?? null,
            conversationId: searchReq.callerContext?.conversationId ?? null,
            trusted: !isOwner && searchBoundSource !== undefined
              && searchReq.callerContext !== undefined
              && (searchReq.callerContext.epoch === undefined
                || searchReq.callerContext.epoch === deps.store.restoreEpoch())
              && (searchReq.callerContext.sourceId === undefined
                || searchReq.callerContext.sourceId === searchBoundSource),
          };
          const searchRelated = {
            enabled: deps.observationPolicy?.enabled === true
              && (deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY).enabled === true,
            allowedScopes: (deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY).scopes,
          };
          // G12/G14：统一控制判断必须带 store；主动查阅授权由 Core 核验，调用者身份只来自服务端绑定。
          // S5-M3.2 D2：Embedding 启用时经明确查询入口增广（不放大权限，
          // 见 EmbeddingRuntime.explicitSearch）；关闭时与 memorySearch 一致。
          // HF10-02：embedding on/off/fallback 透传同一 callerContext。
          if (deps.embeddingRuntime !== undefined) {
            const { result } = await deps.embeddingRuntime.explicitSearch(searchReq, {
              management,
              ...(isOwner ? {} : { callerSourceId: searchBoundSource ?? null }),
              callerContext: searchCallerContext,
              relatedMaintenance: searchRelated,
            });
            ok(res, result, 200, proofHeaders(deps, {
              callerGate: !isOwner && searchRelated.enabled,
              scopedGovernance: !isOwner && searchRelated.enabled,
            }));
          } else {
            ok(
              res,
              memorySearch(deps.db, searchReq, {
                management,
                store: deps.store,
                ...(searchReq.explicitGrantId !== undefined ? { explicitGrantId: searchReq.explicitGrantId } : {}),
                ...(isOwner ? {} : { callerSourceId: searchBoundSource ?? null }),
                callerContext: searchCallerContext,
                relatedMaintenance: searchRelated,
              }),
              200,
              proofHeaders(deps, { callerGate: !isOwner && searchRelated.enabled, scopedGovernance: !isOwner && searchRelated.enabled }),
            );
          }
          return;
        }

        if (method === 'POST' && path === '/v1/memory/update') {
          const updateReq = parseMemoryUpdateRequest(await readJson(req, 256 * 1024));
          const receipt = applyMemoryUpdate(deps.db, deps.store, updateReq, {
            owner: isOwner,
            governance: deriveGovernance(deps, isOwner, updateReq.callerContext,
              { bodySourceId: updateReq.sourceId }),
          });
          // S5-M3.2 D2：写入提交后增量索引（异步有界，不阻塞回执；
          // forget/release 由 notify 按权威当前状态移除/重加，防复活）。
          deps.embeddingRuntime?.notifyMemoryIds([receipt.memoryId, updateReq.targetId]);
          deps.logger.log('info', 'memory_update', { action: receipt.action, replayed: receipt.replayed });
          ok(res, receipt, 200, proofHeaders(deps, { scopedGovernance: !isOwner }));
          return;
        }

        if (method === 'GET' && path === '/v1/memory/capabilities') {
          // HF10-01：按本次认证调用者类别+协作开关+合法服务端绑定返回
          // 有效能力（未绑定 adapter=false/binding_required），不泄露
          // token/绑定 sourceId；模型自报 sourceId 不参与判定。
          const policy = deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY;
          const caps: Record<string, unknown> = {
            ...collaborativeCapabilities(
              policy,
              deps.observationPolicy ?? DEFAULT_OBSERVATION_POLICY,
              linkedTargetEvidenceReadiness(policy, {
                isOwner,
                adapterSourceId: deps.sourceBindings?.adapterSourceId,
              }),
              scopedGovernanceReadiness({
                isOwner,
                adapterSourceId: deps.sourceBindings?.adapterSourceId,
              }),
            ),
            // HF16-02：版本化治理写有效能力（global/scoped 分开、
            // 逐操作 readiness，不泄露绑定 sourceId）。旧 Core 缺
            // 该字段 = 不支持，新 Adapter 对危险写明确 unavailable，
            // 不退旧端点；宣告本身不是授权，写时逐项裁决。
            governanceWriteV1: governanceWriteCapability(deps, isOwner),
            // HF21-03：任务/项目名称绑定事务断言（bindingCondition
            // v1，applyTaskWrite/applyProjectWrite 原事务内同集复核）
            // 完整实现才宣告。旧 Core 缺字段：新 Adapter 不发送名称
            // 派生的受保护写入（零写拒绝），精确真人 ID 按独立快
            // 路径兼容；宣告本身不是授权，写时逐项裁决。
            taskProjectBindingAssertionV1: true,
            // HF24 §3.1：来源条件登记（CAS）能力；老 Core 缺字段
            // = 不支持，Adapter 经明确协商走 legacy，不静默降级。
            sourceRegistrationCasV1: true,
            // HF18 §3.3 身份解析有效能力：global 恒可解析（可见
            // scope 由服务端绑定派生），scoped 须绑定；旧 Core
            // 缺字段 = 不支持，Adapter 保守拒绝需证明的控制。
            identityResolveV1: {
              protocolVersion: 1,
              path: '/v1/memory/identity-resolve/v1',
              globalReady: true,
              scopedReady: isOwner
                || isValidSourceBindingId(deps.sourceBindings?.adapterSourceId),
              // HF19 §2.2：严格身份模式（exact subject / exact full
              // text）。discovery 弱模式只作候选发现、不能生成
              // ExactGrant；旧 Core 缺 strict 字段时新 Adapter 不得
              // 把弱 unique 当严格证明。
              strict: true,
              modes: ['discovery', 'strict'],
              // HF26 S2：strict + semantic 有限语义候选并集解析。
              semanticTime: true,
            },
          };
          // HF11-04：capabilities proof 与本次有效能力宣告一致才发
          // marker（caller/linked 未就绪不冒充），instance 供 Adapter
          // 把能力缓存绑定到本运行实例。
          ok(res, caps, 200, proofHeaders(deps, {
            callerGate: caps.relatedMaintenanceCallerV1 === true,
            linkedGate: caps.linkedTargetEvidenceReadyV1 === true,
            scopedGovernance: caps.scopedGovernanceV1 === true,
            governanceWrite: true,
          }));
          return;
        }

        if (method === 'POST' && path === GOVERNANCE_WRITE_PATH) {
          // HF16-02：envelope 前置校验（协议/白名单/实例/epoch/caller
          // 一致性）在业务写前完成；dispatch 只复用既有 parse/业务
          // 函数与 deriveGovernance+scope-access 门禁，mixed batch
          // 整批经此入口、保持原逐 op/批事务与回执合同。
          const env = parseGovernanceWriteEnvelope(
            deps, isOwner, await readJson(req, 256 * 1024));
          const gwProof = proofHeaders(deps, {
            scopedGovernance: !isOwner, governanceWrite: true,
          });
          if (env.operation === 'memory_update') {
            const updateReq = parseMemoryUpdateRequest(env.request);
            const updateCtx: Record<string, unknown> = {
              owner: isOwner,
              governance: deriveGovernance(deps, isOwner, env.callerContext,
                { bodySourceId: updateReq.sourceId }),
            };
            if (env.targetAuthorization !== undefined) {
              // HF16-01 接缝：内部控制声明透传业务层（opts 与请求对象
              // 双通道，结构校验/事务裁决由 HF16-01 合同负责）。
              // HF19：request 内与 envelope 双通道同时携带时必须经
              // 严格解析后完全一致；不一致（尤其 v2 bindingCondition
              // 被 v1 覆盖）一律拒绝，不静默降级/丢弃集合断言。
              const envTa = parseTargetAuthorization(env.targetAuthorization);
              if (updateReq.targetAuthorization !== undefined
                && JSON.stringify(parseTargetAuthorization(updateReq.targetAuthorization))
                  !== JSON.stringify(envTa)) {
                throw invalid('targetAuthorization 请求内与 envelope 不一致（不降级执行）');
              }
              updateCtx.targetAuthorization = env.targetAuthorization;
              Object.assign(updateReq, { targetAuthorization: env.targetAuthorization });
            }
            const receipt = applyMemoryUpdate(
              deps.db, deps.store, updateReq,
              updateCtx as Parameters<typeof applyMemoryUpdate>[3]);
            deps.embeddingRuntime?.notifyMemoryIds([receipt.memoryId, updateReq.targetId]);
            deps.logger.log('info', 'memory_update', { action: receipt.action, replayed: receipt.replayed });
            ok(res, receipt, 200, gwProof);
            return;
          }
          if (env.operation === 'memory_manage') {
            const batch = parseCollaborativeBatch(env.request);
            const result = applyCollaborativeBatchSafe(deps.db, deps.store, batch, deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY, {
              onCommitted: (ids) => deps.embeddingRuntime?.notifyMemoryIds(ids),
              governance: deriveGovernance(deps, isOwner, env.callerContext,
                { bodySourceId: batch.sourceId }),
            });
            deps.logger.log('info', 'memory_manage', { committed: result.committed, replayed: result.replayed, operations: result.results.length });
            ok(res, result, 200, gwProof);
            return;
          }
          const obsPolicy = deps.observationPolicy ?? DEFAULT_OBSERVATION_POLICY;
          if (obsPolicy.enabled !== true) throw new UmcmError('UNAUTHORIZED', '归纳治理未由所有者开启');
          if (env.operation === 'observation_submit') {
            const submitInput = parseObservationSubmitRequest(env.request, {
              fallbackSourceId: isValidSourceBindingId(deps.sourceBindings?.adapterSourceId)
                ? deps.sourceBindings.adapterSourceId : undefined,
            });
            const result = submitObservation(deps.db, deps.store, submitInput, Date.now(), {
              governance: deriveGovernance(deps, isOwner, env.callerContext, {
                bodySourceId: submitInput.sourceId,
              }),
            });
            if (result.committed && typeof result.memoryId === 'string') {
              deps.embeddingRuntime?.notifyMemoryIds([result.memoryId]);
            }
            ok(res, result, 200, gwProof);
            return;
          }
          if (env.operation === 'observation_rescan') {
            for (const k of Object.keys(env.request)) {
              if (!['scope', 'scopeId', 'batchSize', 'callerContext'].includes(k)) {
                throw invalid(`未知字段 ${k}`);
              }
            }
            const scope = env.request.scope;
            const scopeId = env.request.scopeId;
            if (typeof scope !== 'string'
              || !['global', 'project', 'conversation'].includes(scope)
              || typeof scopeId !== 'string' || scopeId.length === 0 || scopeId.length > 512
              || (scope === 'global') !== (scopeId === '*')) {
              throw invalid('rescan 需要合法 scope/scopeId（global<=>*）');
            }
            const batchSize = env.request.batchSize;
            if (batchSize !== undefined && batchSize !== null
              && (typeof batchSize !== 'number' || !Number.isInteger(batchSize)
                || batchSize < 1 || batchSize > 500)) {
              throw invalid('batchSize 必须是 1..500 整数');
            }
            ok(res, runRescan(deps.db, deps.store, {
              scope: scope as never, scopeId,
              batchSize: typeof batchSize === 'number' ? batchSize : undefined,
              governance: deriveGovernance(deps, isOwner, env.callerContext),
            }), 200, gwProof);
            return;
          }
          // observation_maintenance_run：跨 scope 确定性队列处理，
          // 仅 owner 或可信绑定 caller 可触发；回执 status 按同一
          // governance 投影，不返回异项目数据。
          for (const k of Object.keys(env.request)) {
            if (!['mode', 'callerContext'].includes(k)) throw invalid(`未知字段 ${k}`);
          }
          if (env.request.mode !== undefined && env.request.mode !== 'run') {
            throw invalid('observation_maintenance_run 的 mode 必须是 run');
          }
          const runGovernance = deriveGovernance(deps, isOwner, env.callerContext);
          if (!isOwner && !(runGovernance.principal === 'adapter'
            && runGovernance.caller?.trusted === true)) {
            throw new UmcmError('UNAUTHORIZED',
              'maintenance run 需要所有者或可信绑定 caller（跨 scope 状态写）',
              'scoped_governance_denied');
          }
          const r = runMaintenance(deps.db, deps.store, obsPolicy);
          ok(res, { ...r, status: observationMaintenanceStatus(deps.db, runGovernance) }, 200, gwProof);
          return;
        }

        if (method === 'POST' && path === '/v1/memory/manage') {
          const batch = parseCollaborativeBatch(await readJson(req, 256 * 1024));
          // HF14-01 身份由服务端绑定决定（deriveGovernance 统一核验
          // body/caller source 与 epoch），模型声明不构成身份。
          const result = applyCollaborativeBatchSafe(deps.db, deps.store, batch, deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY, {
            onCommitted: (ids) => deps.embeddingRuntime?.notifyMemoryIds(ids),
            governance: deriveGovernance(deps, isOwner, batch.callerContext,
              { bodySourceId: batch.sourceId }),
          });
          deps.logger.log('info', 'memory_manage', { committed: result.committed, replayed: result.replayed, operations: result.results.length });
          ok(res, result, 200, proofHeaders(deps, { scopedGovernance: !isOwner }));
          return;
        }

        if (method === 'POST' && path === '/v1/memory/manage/receipt') {
          const body = assertObject(await readJson(req, 64 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['batchId', 'sourceId', 'offset', 'limit', 'callerContext'].includes(k)) throw invalid(`未知字段 ${k}`);
          }
          if (typeof body.batchId !== 'string' || body.batchId.length === 0 || body.batchId.length > 256) throw invalid('batchId 必填');
          if (typeof body.sourceId !== 'string' || body.sourceId.length === 0 || body.sourceId.length > 512) throw invalid('sourceId 必填');
          const num = (v: unknown, name: string): number | undefined => {
            if (v === undefined || v === null) return undefined;
            if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw invalid(`${name} 非法`);
            return v;
          };
          ok(res, collaborativeReceiptPage(deps.db, deps.store, {
            batchId: body.batchId, sourceId: body.sourceId,
            offset: num(body.offset, 'offset'), limit: num(body.limit, 'limit'),
            governance: deriveGovernance(deps, isOwner, body.callerContext,
              { bodySourceId: body.sourceId }),
          }, deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY),
          200, proofHeaders(deps, { scopedGovernance: !isOwner }));
          return;
        }

        if (method === 'POST' && path === '/v1/memory/evidence') {
          // R03：证据视图属协作能力，所有者未开启时不报可用、不返回证据。
          if ((deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY).enabled !== true) {
            throw new UmcmError('UNAUTHORIZED', '协作式记忆管理未由所有者开启');
          }
          const body = assertObject(await readJson(req, 64 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['conversationId', 'sourceId', 'targetMemoryId', 'limit', 'offset', 'currentEventId', 'restoreEpoch', 'targetEvidenceMode', 'targetRevision', 'viewId', 'evidenceScope', 'callerContext'].includes(k)) throw invalid(`未知字段 ${k}`);
          }
          const num = (v: unknown, name: string): number | undefined => {
            if (v === undefined || v === null) return undefined;
            if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw invalid(`${name} 非法`);
            return v;
          };
          const str = (v: unknown, name: string): string | undefined => {
            if (v === undefined || v === null) return undefined;
            if (typeof v !== 'string' || v.length === 0 || v.length > 512) throw invalid(`${name} 非法`);
            return v;
          };
          const evidenceSourceId = str(body.sourceId, 'sourceId');
          // HF10-01：空白/非法绑定不构成绑定（与 capabilities 同口径），
          // 不得据此拒绝旧路径或把 caller 当可信。
          const boundEvidenceSource = isValidSourceBindingId(deps.sourceBindings?.adapterSourceId)
            ? deps.sourceBindings.adapterSourceId : undefined;
          if (!isOwner && boundEvidenceSource !== undefined && evidenceSourceId !== boundEvidenceSource) {
            throw new UmcmError('UNAUTHORIZED', 'sourceId 与服务端绑定身份不一致');
          }
          // HF9-01：caller 身份只来自服务端绑定（adapterSourceId 核验不变）
          // 或 owner；无绑定旧配置不自动成为 owner，新模式 fail closed。
          // target 授权/scope/控制在 Core 同一 readSnapshot 内统一判定。
          const evidenceInput = {
            conversationId: str(body.conversationId, 'conversationId'),
            sourceId: evidenceSourceId,
            targetMemoryId: str(body.targetMemoryId, 'targetMemoryId'),
            limit: num(body.limit, 'limit'),
            offset: num(body.offset, 'offset'),
            currentEventId: num(body.currentEventId, 'currentEventId'),
            restoreEpoch: str(body.restoreEpoch, 'restoreEpoch'),
            targetRevision: num(body.targetRevision, 'targetRevision'),
            viewId: str(body.viewId, 'viewId'),
            evidenceScope: str(body.evidenceScope, 'evidenceScope'),
            callerTrusted: isOwner || boundEvidenceSource !== undefined,
            allowedScopes: (deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY).scopes,
            governance: deriveGovernance(deps, isOwner, body.callerContext, {
              bodySourceId: evidenceSourceId,
              legacyConversationId: str(body.conversationId, 'conversationId'),
            }),
          };
          const evidenceMode = str(body.targetEvidenceMode, 'targetEvidenceMode');
          const evidenceResult = evidenceMode === undefined
            ? collaborativeEvidenceView(deps.db, deps.store, evidenceInput)
            : collaborativeEvidenceView(deps.db, deps.store, {
              ...evidenceInput, targetEvidenceMode: evidenceMode as 'linked_current',
            });
          // HF11-04：只有实际走 linked_current 校验路径才发 linked
          // proof；旧路径只带 instance，不冒充 linked gate。
          ok(res, evidenceResult, 200, proofHeaders(deps, {
            linkedGate: evidenceMode === 'linked_current',
            scopedGovernance: !isOwner,
          }));
          return;
        }

        if (method === 'POST' && path === '/v1/memory/detail') {
          if ((deps.collaborativePolicy ?? DEFAULT_COLLABORATIVE_POLICY).enabled !== true) {
            throw new UmcmError('UNAUTHORIZED', '协作式记忆管理未由所有者开启');
          }
          const body = assertObject(await readJson(req, 64 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['memoryId', 'versionOffset', 'versionLimit', 'textOffset', 'sourceOffset', 'sourceLimit', 'viewId', 'callerContext'].includes(k)) throw invalid(`未知字段 ${k}`);
          }
          if (typeof body.memoryId !== 'string' || body.memoryId.length === 0) throw invalid('memoryId 必填');
          const num = (v: unknown, name: string): number | undefined => {
            if (v === undefined || v === null) return undefined;
            if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw invalid(`${name} 非法`);
            return v;
          };
          if (body.viewId !== undefined && body.viewId !== null
            && (typeof body.viewId !== 'string' || body.viewId.length === 0 || body.viewId.length > 128)) {
            throw invalid('viewId 非法');
          }
          ok(res, collaborativeDetail(deps.db, deps.store, body.memoryId, Date.now(), {
            viewId: typeof body.viewId === 'string' ? body.viewId : undefined,
            versionOffset: num(body.versionOffset, 'versionOffset'),
            versionLimit: num(body.versionLimit, 'versionLimit'),
            textOffset: num(body.textOffset, 'textOffset'),
            sourceOffset: num(body.sourceOffset, 'sourceOffset'),
            sourceLimit: num(body.sourceLimit, 'sourceLimit'),
            governance: deriveGovernance(deps, isOwner, body.callerContext),
          }), 200, proofHeaders(deps, { scopedGovernance: !isOwner }));
          return;
        }


        if (method === 'POST' && path === '/v1/memory/identity-resolve/v1') {
          // HF18 §3.3：只读身份解析。严格字段、协议版本、caller
          // 一致性在查询前核验；slot 只能来自真人对象槽（Adapter
          // 构造），scope 可见性由 deriveGovernance + 服务端
          // sourceBindings 决定，不信任 args scope 自报。
          const body = assertObject(await readJson(req, 64 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['protocolVersion', 'slot', 'scopeHint', 'callerContext', 'mode', 'semantic'].includes(k)) {
              throw invalid(`未知字段 ${k}`);
            }
          }
          if (body.protocolVersion !== 1) throw invalid('protocolVersion 必须是 1');
          // HF19 §2.2：mode 严校验。缺省/discovery/weak = 弱发现
          // （响应 strict:false，不能生成 ExactGrant）；strict =
          // 严格身份（exact subject / exact full text）；未知 mode
          // 一律拒绝，不猜测降级。
          let mode: 'discovery' | 'strict' = 'discovery';
          if (body.mode !== undefined && body.mode !== null) {
            if (body.mode === 'strict') mode = 'strict';
            else if (body.mode === 'discovery' || body.mode === 'weak') mode = 'discovery';
            else throw invalid('mode 非法（仅 discovery/strict）');
          }
          if (typeof body.slot !== 'string'
            || (mode === 'strict'
              ? (body.slot.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '').length < 1
                || body.slot.length > 512)
              : (body.slot.trim().length < 2 || body.slot.length > 256))) {
            throw invalid(mode === 'strict'
              ? 'slot 必须是 1..512 字符的完整对象槽'
              : 'slot 必须是 2..256 字符的完整对象槽');
          }
          if (body.scopeHint !== undefined && body.scopeHint !== null
            && !['global', 'project', 'conversation'].includes(body.scopeHint as string)) {
            throw invalid('scopeHint 非法');
          }
          // HF26 S2：semantic 仅 strict 模式、slot 须为谓词槽
          // 规范形式；候选并集与治理写事务复查同一入口。
          let result;
          if (body.semantic !== undefined && body.semantic !== null) {
            if (mode !== 'strict') throw invalid('semantic 仅 strict 模式可携带');
            const semantic = parseSemanticTimeBinding(body.semantic);
            if (body.slot !== `我${semantic.predicate}时间`
              && body.slot !== `我的${semantic.predicate}时间`) {
              throw invalid('slot 与 semantic.predicate 不一致');
            }
            result = resolveSemanticTimeIdentity(deps.db, deps.store, {
              semantic,
              scopeHint: typeof body.scopeHint === 'string' ? body.scopeHint : null,
              governance: deriveGovernance(deps, isOwner, body.callerContext),
            });
          } else {
            result = resolveMemoryIdentity(deps.db, deps.store, {
              slot: body.slot,
              scopeHint: typeof body.scopeHint === 'string' ? body.scopeHint : null,
              governance: deriveGovernance(deps, isOwner, body.callerContext),
              mode,
            });
          }
          ok(res, result, 200, proofHeaders(deps, { scopedGovernance: !isOwner }));
          return;
        }

        if (method === 'POST' && path.startsWith('/v1/memory/observation/')) {
          const obsPolicy = deps.observationPolicy ?? DEFAULT_OBSERVATION_POLICY;
          if (obsPolicy.enabled !== true) throw new UmcmError('UNAUTHORIZED', '归纳治理未由所有者开启');
          const body = assertObject(await readJson(req, 256 * 1024), '请求体');
          const action = path.slice('/v1/memory/observation/'.length);
          const str = (v: unknown, name: string, max = 512): string | undefined => {
            if (v === undefined || v === null) return undefined;
            if (typeof v !== 'string' || v.length === 0 || v.length > max) throw invalid(`${name} 非法`);
            return v;
          };
          const num = (v: unknown, name: string): number | undefined => {
            if (v === undefined || v === null) return undefined;
            if (typeof v !== 'number' || !Number.isInteger(v)) throw invalid(`${name} 非法`);
            return v;
          };
          // HF14-01 observation 全部动作同治理上下文（callerContext
          // 与 viewId 共存；submit 的 body source 在解析后单独核验）。
          const obsGovernance = deriveGovernance(deps, isOwner, body.callerContext, {
            bodySourceId: action === 'submit' ? undefined : str(body.sourceId, 'sourceId'),
          });
          const obsProof = proofHeaders(deps, { scopedGovernance: !isOwner });
          if (action === 'candidates') {
            const candScope = str(body.scope, 'scope', 32); const candScopeId = str(body.scopeId, 'scopeId');
            if (candScope === undefined || candScopeId === undefined) throw invalid('candidates 需要 scope/scopeId');
            const candInput = {
              scope: candScope as never, scopeId: candScopeId,
              focusMemoryId: str(body.focusMemoryId, 'focusMemoryId'), topicKey: str(body.topicKey, 'topicKey', 256),
              facetKey: str(body.facetKey, 'facetKey', 128), entityId: str(body.entityId, 'entityId', 512),
              associations: Array.isArray(body.associations) ? body.associations as never : undefined,
              limit: num(body.limit, 'limit'), offset: num(body.offset, 'offset'),
              viewId: str(body.viewId, 'viewId', 128),
              governance: obsGovernance,
            };
            ok(res, deps.embeddingRuntime !== undefined
              ? (await deps.embeddingRuntime.observationCandidatesWithEmbedding(candInput)).result
              : observationCandidates(deps.db, deps.store, candInput), 200, obsProof);
            return;
          }
          if (action === 'detail') {
            const identityId = str(body.identityId, 'identityId');
            if (identityId === undefined) throw invalid('identityId 必填');
            ok(res, observationDetail(deps.db, deps.store, identityId, Date.now(), {
              offset: num(body.offset, 'offset'), limit: num(body.limit, 'limit'),
              viewId: str(body.viewId, 'viewId', 128),
              governance: obsGovernance,
            }), 200, obsProof);
            return;
          }
          if (action === 'maintenance') {
            const mode = str(body.mode, 'mode', 32) ?? 'status';
            if (mode === 'status') { ok(res, observationMaintenanceStatus(deps.db, obsGovernance), 200, obsProof); return; }
            if (mode === 'foreground') {
              ok(res, observationMaintenanceForegroundItems(deps.db, {
                limit: num(body.limit, 'limit'), offset: num(body.offset, 'offset'),
                scope: str(body.scope, 'scope', 32), scopeId: str(body.scopeId, 'scopeId'),
                viewId: str(body.viewId, 'viewId'),
                restoreEpoch: deps.store.restoreEpoch(),
                governance: obsGovernance,
              }), 200, obsProof);
              return;
            }
            if (mode === 'diagnostics') { ok(res, observationDiagnostics(deps.db, obsGovernance), 200, obsProof); return; }
            if (mode === 'run') {
              // HF16-02：run 是跨 scope 状态写，旧路由收紧 owner-only；
              // Adapter 经 governance-write/v1（可信绑定 caller）触发，
              // 不得借旧路由绕过实例/epoch/caller 前置校验。
              requireOwnerRoute();
              const r = runMaintenance(deps.db, deps.store, obsPolicy);
              ok(res, { ...r, status: observationMaintenanceStatus(deps.db, obsGovernance) }, 200, obsProof);
              return;
            }
            if (mode === 'rescan') {
              const scope = str(body.scope, 'scope', 32); const scopeId = str(body.scopeId, 'scopeId');
              if (scope === undefined || scopeId === undefined) throw invalid('rescan 需要 scope/scopeId');
              ok(res, runRescan(deps.db, deps.store, {
                scope: scope as never, scopeId, batchSize: num(body.batchSize, 'batchSize'),
                governance: obsGovernance,
              }), 200, obsProof);
              return;
            }
            if (mode === 'legacy_register') {
              // HF16-02：多 scope 身份登记限制 owner/内部通道（业务层
              // 同口径校验），不进 Adapter governance-write 白名单。
              requireOwnerRoute();
              ok(res, registerLegacyConsolidations(deps.db, deps.store, Date.now(), obsGovernance), 200, obsProof);
              return;
            }
            throw invalid(`未知 maintenance mode ${mode}`);
          }
          if (action === 'submit') {
            // HF6 P0：统一契约解析（嵌套 sources/evidenceRefs/claim 结构校验
            // 在 Core 写事务/幂等消费前完成，直接 HTTP 绕过 Adapter 同样
            // 安全拒绝；禁止把类型断言当运行时校验）。
            const submitInput = parseObservationSubmitRequest(body, {
              fallbackSourceId: isValidSourceBindingId(deps.sourceBindings?.adapterSourceId)
                ? deps.sourceBindings.adapterSourceId : undefined,
            });
            const result = submitObservation(deps.db, deps.store, submitInput, Date.now(), {
              governance: deriveGovernance(deps, isOwner, submitInput.callerContext, {
                bodySourceId: submitInput.sourceId,
              }),
            });
            if (result.committed && typeof result.memoryId === 'string') {
              deps.embeddingRuntime?.notifyMemoryIds([result.memoryId]);
            }
            ok(res, result, 200, obsProof);
            return;
          }
          throw new UmcmError('NOT_FOUND', `未知 observation action ${action}`);
        }

        if (method === 'GET' && path === '/v1/memory/controls') {
          requireOwnerRoute();
          const params = url.searchParams;
          for (const k of params.keys()) {
            if (!['scope', 'scopeId', 'limit', 'cursor'].includes(k)) throw invalid(`未知查询参数 ${k}`);
          }
          const scope = params.get('scope') ?? undefined;
          const scopeId = params.get('scopeId') ?? undefined;
          const limitRaw = params.get('limit');
          let limit = 20;
          if (limitRaw !== null) {
            const n = Number(limitRaw);
            if (!Number.isInteger(n) || n < 1 || n > 100) throw invalid('limit 必须在 1..100 之间');
            limit = n;
          }
          const cursor = params.get('cursor') ?? undefined;
          ok(res, listControls(deps.db, { scope, scopeId, limit, cursor }));
          return;
        }

        if (path === '/v1/projects') {
          if (method === 'GET') {
            ok(res, listProjects(deps.db, parseProjectListQuery(url.searchParams)));
            return;
          }
          if (method === 'POST') {
            // 按 action 做权限校验：create/update/archive 仍需所有者；bind 在满足
            // 「已声明真实用户授权 + 只绑定自身来源会话」时允许适配器 token。
            const req2 = parseProjectWriteRequest(await readJson(req, 256 * 1024));
            requireRegisteredSource(deps, req2.sourceId);
            if (!isOwner && req2.action !== 'bind') {
              throw new UmcmError('UNAUTHORIZED', '项目创建/更新/归档需要所有者管理凭据');
            }
            const r = applyProjectWrite(deps.db, deps.store, req2, { owner: isOwner });
            ok(res, { ...r.receipt, replayed: r.replayed });
            return;
          }
          throw new UmcmError('NOT_FOUND', '未知方法');
        }

        if (path === '/v1/tasks') {
          if (method === 'GET') {
            ok(res, listTasks(deps.db, parseTaskListQuery(url.searchParams)));
            return;
          }
          if (method === 'POST') {
            const req2 = parseTaskWriteRequest(await readJson(req, 256 * 1024));
            requireRegisteredSource(deps, req2.sourceId);
            const r = applyTaskWrite(deps.db, deps.store, req2, { owner: isOwner });
            ok(res, { ...r.receipt, replayed: r.replayed });
            return;
          }
          throw new UmcmError('NOT_FOUND', '未知方法');
        }

        if (method === 'GET' && path.startsWith('/v1/tasks/')) {
          const taskId = decodeURIComponent(path.slice('/v1/tasks/'.length));
          const row = getTask(deps.db, taskId);
          if (row === undefined) throw new UmcmError('NOT_FOUND', '任务不存在');
          ok(res, taskView(deps.db, row));
          return;
        }

        if (method === 'POST' && path === '/v1/usage') {
          // 真实用量摄入：适配器或所有者凭据均可；只接受宿主真实回执，不代造尝试。
          const u = parseUsageIngestRequest(await readJson(req, 256 * 1024));
          const receipt = ingestUsage(deps.db, deps.store, u, usageRates);
          deps.logger.log('info', 'usage_ingested', {
            result: receipt.result,
            granularity: u.granularity,
            category: u.category,
            revision: u.revision,
            costStatus: receipt.costStatus,
          });
          ok(res, receipt);
          return;
        }

        if (method === 'GET' && path === '/v1/usage') {
          requireOwnerRoute();
          const params = url.searchParams;
          for (const k of params.keys()) {
            if (!['limit', 'category', 'sourceId', 'requestKey'].includes(k)) throw invalid(`未知查询参数 ${k}`);
          }
          const limitRaw = params.get('limit');
          let limit = 50;
          if (limitRaw !== null) {
            const n = Number(limitRaw);
            if (!Number.isInteger(n) || n < 1 || n > 500) throw invalid('limit 必须在 1..500 之间');
            limit = n;
          }
          const category = params.get('category') ?? undefined;
          const sourceId = params.get('sourceId') ?? undefined;
          const requestKey = params.get('requestKey') ?? undefined;
          ok(
            res,
            listUsage(deps.db, {
              limit,
              ...(category !== undefined ? { category } : {}),
              ...(sourceId !== undefined ? { sourceId } : {}),
              ...(requestKey !== undefined ? { requestKey } : {}),
            }),
          );
          return;
        }

        if (method === 'GET' && path === '/v1/usage/summary') {
          requireOwnerRoute();
          const params = url.searchParams;
          for (const k of params.keys()) {
            if (!['limit', 'category', 'sourceId', 'requestKey'].includes(k)) throw invalid(`未知查询参数 ${k}`);
          }
          const limitRaw = params.get('limit');
          let limit = 100;
          if (limitRaw !== null) {
            const n = Number(limitRaw);
            if (!Number.isInteger(n) || n < 1 || n > 500) throw invalid('limit 必须在 1..500 之间');
            limit = n;
          }
          const category = params.get('category') ?? undefined;
          const sourceId = params.get('sourceId') ?? undefined;
          const requestKey = params.get('requestKey') ?? undefined;
          ok(
            res,
            summarizeUsage(deps.db, {
              limit,
              ...(category !== undefined ? { category } : {}),
              ...(sourceId !== undefined ? { sourceId } : {}),
              ...(requestKey !== undefined ? { requestKey } : {}),
            }),
          );
          return;
        }

        if (path.startsWith('/v1/admin/extract')) {
          requireOwnerRoute();
          if (deps.scheduler === undefined) {
            throw new UmcmError('CAPABILITY_UNSUPPORTED', '本次运行未启用提取调度器');
          }
          if (method === 'GET' && path === '/v1/admin/extract/runs') {
            const limitRaw = url.searchParams.get('limit');
            let limit = 50;
            if (limitRaw !== null) {
              const n = Number(limitRaw);
              if (!Number.isInteger(n) || n < 1 || n > 200) throw invalid('limit 必须在 1..200 之间');
              limit = n;
            }
            ok(res, { workerState: deps.scheduler.workerState(), budget: deps.scheduler.budgetUsage(), items: deps.scheduler.listRuns(limit) });
            return;
          }
          if (method === 'POST' && path === '/v1/admin/extract/retry') {
            const body = assertObject(await readJson(req, 64 * 1024), '请求体');
            for (const k of Object.keys(body)) {
              if (k !== 'eventIds') throw invalid(`未知字段 ${k}`);
            }
            if (!Array.isArray(body.eventIds) || body.eventIds.length === 0 || body.eventIds.length > 200) {
              throw invalid('eventIds 必须是非空数组（≤200）');
            }
            const ids: number[] = [];
            for (const v of body.eventIds) {
              if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) throw invalid('eventIds 含非法项');
              ids.push(v);
            }
            ok(res, deps.scheduler.retryEvents(ids));
            return;
          }
          if (method === 'POST' && path === '/v1/admin/extract/run') {
            const body = assertObject(await readJson(req, 16 * 1024), '请求体');
            for (const k of Object.keys(body)) {
              if (k !== 'force') throw invalid(`未知字段 ${k}`);
            }
            const force = body.force === true;
            // 人工触发与自动调度共用同一互斥入口：已有在途请求时拒绝，不并发发包
            if (deps.scheduler.isBusy()) throw new UmcmError('QUEUE_BUSY', '已有在途提取请求');
            const outcome = await deps.scheduler.runNext({ force });
            if (outcome !== null && outcome.state === 'skipped' && outcome.reason === 'busy') {
              throw new UmcmError('QUEUE_BUSY', '已有在途提取请求');
            }
            ok(res, { workerState: deps.scheduler.workerState(), outcome });
            return;
          }
          throw new UmcmError('NOT_FOUND', '未知方法');
        }

        throw new UmcmError('NOT_FOUND', '未知路由');
      }

      // U02：附件读取允许 adapter（受普通数据资格约束）或 owner（审计）；上传仍仅 adapter。
      const attachmentGet = method === 'GET' && /^\/v1\/attachments\/(\d+)$/.test(path);
      let attachmentOwner = false;
      if (attachmentGet) {
        const token = bearer(req);
        attachmentOwner = token !== null && tokenEquals(token, deps.secrets.ownerToken);
        const attachmentAdapter = token !== null && tokenEquals(token, deps.secrets.adapterToken);
        if (!attachmentOwner && !attachmentAdapter) throw new UmcmError('UNAUTHORIZED', '缺少或无效的访问凭据');
      }

      // 历史查询：先由业务层严格解析（布尔字段只接受 true/false），再按同一解析结果判定权限。
      // 权限层与业务层共用同一个 audit 值，避免 "false"/1 之类的真值绕过。
      const isHistoryRoute =
        method === 'POST' && (path === '/v1/history/search' || path === '/v1/history/read');
      let parsedSearch: ReturnType<typeof parseSearchInput> | undefined;
      let parsedRead: ReturnType<typeof parseReadInput> | undefined;
      let historyOwner = false;
      let callerSourceId: string | null = null;
      if (isHistoryRoute) {
        // 先确认凭据有效（未鉴权请求不解析请求体，直接 401），再按解析结果判定角色
        const token = bearer(req);
        const isAdapter = token !== null && tokenEquals(token, deps.secrets.adapterToken);
        const isOwner = token !== null && tokenEquals(token, deps.secrets.ownerToken);
        if (!isAdapter && !isOwner) {
          throw new UmcmError('UNAUTHORIZED', '缺少或无效的访问凭据');
        }
        const body = await readJson(req, 1024 * 1024);
        if (path === '/v1/history/search') parsedSearch = parseSearchInput(body);
        else parsedRead = parseReadInput(body);
        historyOwner = isOwner;
        // H03：adapter 的来源身份只能来自服务端配置绑定（缺省未绑定 → 无法获得显式原件权限）。
        callerSourceId = isOwner ? null : (deps.sourceBindings?.adapterSourceId ?? null);
        const audit = (parsedSearch ?? parsedRead)?.audit === true;
        if (audit && !isOwner) {
          throw new UmcmError('UNAUTHORIZED', '审计模式需要所有者管理凭据');
        }
        if (!audit && !isAdapter) {
          throw new UmcmError('UNAUTHORIZED', '缺少或无效的访问凭据');
        }
      } else if (path.startsWith('/v1/admin/')) {
        requireOwner(req, deps);
      } else if (!attachmentGet) {
        requireAdapter(req, deps);
      }

      // HF24 §3.1：登记状态只读接口（与原登记一致的 adapter 鉴权，
      // 上方 requireAdapter 已执行）。不分配记录、不创建 sources 行，
      // 不返回用户原文/凭据，不扩大 sourceBindings 授权含义。
      if (method === 'GET' && path === '/v1/sources/registration-state') {
        const keys = [...url.searchParams.keys()];
        if (keys.length !== 1 || keys[0] !== 'sourceId') {
          throw invalid('registration-state 只接受单个 sourceId 查询参数');
        }
        const sourceId = url.searchParams.get('sourceId') ?? '';
        if (!/^[^\u0000-\u001f]{1,512}$/.test(sourceId)) throw invalid('sourceId 非法');
        const identity = registrationIdentity();
        const record = registrationRecord(sourceId, identity);
        ok(res, {
          sourceId,
          coreInstanceId: identity.coreInstanceId,
          restoreEpoch: identity.restoreEpoch,
          dbId: identity.dbId,
          registrationToken: record?.token ?? null,
          sourceRegistrationCasV1: true,
          conditionalMode: record?.conditionalMode ?? false,
        });
        return;
      }

      if (method === 'POST' && path === '/v1/sources/register') {
        const body = assertObject(await readJson(req, 256 * 1024), '请求体');
        for (const k of Object.keys(body)) {
          if (!['sourceId', 'host', 'profile', 'version', 'capabilities', 'registration'].includes(k)) {
            throw invalid(`未知字段 ${k}`);
          }
        }
        if (typeof body.sourceId !== 'string' || typeof body.host !== 'string' || typeof body.profile !== 'string') {
          throw invalid('sourceId/host/profile 必须是非空字符串');
        }
        // 与 Store.registerSource 相同的前置校验口径与顺序；条件判断
        // 不得把既有 400 变成冲突，也不得绕过 host/profile 一致性。
        if (!/^[^\u0000-\u001f]{1,512}$/.test(body.sourceId)) throw invalid('sourceId 非法');
        if (body.host.length === 0 || body.host.length > 256) throw invalid('host 非法');
        if (body.profile.length === 0 || body.profile.length > 256) throw invalid('profile 非法');
        const version = body.version === undefined || body.version === null ? null : String(body.version);
        const capabilities =
          body.capabilities === undefined || body.capabilities === null
            ? {}
            : (assertObject(body.capabilities, 'capabilities') as Record<string, unknown>);
        if (JSON.stringify(capabilities).length > 8192) {
          throw invalid('capabilities 超过长度上限');
        }
        const registration = body.registration === undefined
          ? undefined
          : parseSourceRegistration(body.registration);
        const input = {
          sourceId: body.sourceId,
          host: body.host,
          profile: body.profile,
          version,
          capabilities,
        };
        // —— 同步提交边界：以下检查→Store 事务→推进 token 无 await ——
        const identity = registrationIdentity();
        const record = registrationRecord(input.sourceId, identity);
        if (registration === undefined) {
          // legacy 无条件登记：未进条件模式按旧行为（原回执），成功
          // 同时推进 token 使条件写能发现中间旧提交；已进条件模式
          // 的同来源在本实例/代次内拒绝旧格式迟到覆盖。
          if (record?.conditionalMode === true) {
            throw new UmcmError('OPERATION_CONFLICT',
              'source_registration_legacy_rejected: 该来源已进入条件登记模式，'
              + '无条件旧登记被拒绝，未更新来源登记',
              'source_registration_legacy_rejected');
          }
          const r = deps.store.registerSource(input);
          sourceRegistrations.set(input.sourceId, {
            identity,
            token: nextRegistrationToken(identity),
            conditionalMode: false,
            attemptId: null,
            fingerprint: null,
            receipt: null,
          });
          ok(res, { sourceId: r.sourceId, apiVersion: API_VERSION, created: r.created, capabilities: r.capabilities });
          return;
        }
        const fingerprint = sourceRegistrationFingerprint({ ...input, registration });
        const checkIdentity = (): void => {
          if (registration.expectedCoreInstanceId !== identity.coreInstanceId) {
            throw new UmcmError('OPERATION_CONFLICT',
              'source_registration_identity_mismatch: expectedCoreInstanceId '
              + '与当前 Core 实例不一致，未更新来源登记',
              'source_registration_identity_mismatch');
          }
          if (registration.expectedRestoreEpoch !== identity.restoreEpoch) {
            throw new UmcmError('EPOCH_MISMATCH',
              'source_registration_identity_mismatch: expectedRestoreEpoch '
              + '与当前恢复代际不一致，未更新来源登记',
              'source_registration_identity_mismatch');
          }
          if (registration.expectedDbId !== undefined
            && registration.expectedDbId !== identity.dbId) {
            throw new UmcmError('OPERATION_CONFLICT',
              'source_registration_identity_mismatch: expectedDbId '
              + '与当前数据库不一致，未更新来源登记',
              'source_registration_identity_mismatch');
          }
        };
        // 精确重放先于 expectedToken 冲突判断：当前 token 对应
        // attemptId + 同指纹回放原回执不二次更新；同 attempt 改
        // payload 冲突。旧 attempt 被取代后 attemptId 不再是当前
        // 记录，走下方 token 冲突，不回放。
        if (record !== undefined && record.attemptId === registration.attemptId) {
          checkIdentity();
          if (record.fingerprint === fingerprint && record.receipt !== null) {
            ok(res, JSON.parse(JSON.stringify(record.receipt)) as Record<string, unknown>);
            return;
          }
          throw new UmcmError('OPERATION_CONFLICT',
            'source_registration_attempt_conflict: attemptId 已用于不同登记请求，'
            + '未更新来源登记',
            'source_registration_attempt_conflict');
        }
        const existing = deps.store.source(input.sourceId);
        if (existing !== undefined
          && (existing.host !== input.host || existing.profile !== input.profile)) {
          throw new UmcmError('OPERATION_CONFLICT', '已注册来源的 host/profile 不可变更');
        }
        checkIdentity();
        if (registration.expectedToken !== (record?.token ?? null)) {
          throw new UmcmError('OPERATION_CONFLICT',
            'source_registration_conflict: expectedToken 与当前 registrationToken '
            + '不一致，未更新来源登记',
            'source_registration_conflict');
        }
        const r = deps.store.registerSource(input);
        const receipt: Record<string, unknown> = {
          sourceId: r.sourceId,
          apiVersion: API_VERSION,
          created: r.created,
          capabilities: r.capabilities,
          registrationToken: nextRegistrationToken(identity),
          attemptId: registration.attemptId,
          coreInstanceId: identity.coreInstanceId,
          restoreEpoch: identity.restoreEpoch,
          dbId: identity.dbId,
        };
        sourceRegistrations.set(input.sourceId, {
          identity,
          token: receipt.registrationToken as string,
          conditionalMode: true,
          attemptId: registration.attemptId,
          fingerprint,
          receipt: JSON.parse(JSON.stringify(receipt)) as Record<string, unknown>,
        });
        ok(res, receipt);
        return;
      }

      if (method === 'POST' && path === '/v1/events') {
        const raw = await readJson(req, 16 * 1024 * 1024);
        const batch = parseBatch(raw);
        const receipt = ingestBatch(deps.db, deps.store, batch, {
          killBeforeCommit: deps.killBeforeCommit?.() === true,
        });
        deps.logger.log('info', 'events_ingested', {
          batchEvents: batch.events.length,
          committed: receipt.committed.length,
          checkpointStatus: receipt.checkpointStatus,
          latencyMs: Date.now() - started,
        });
        if (receipt.committed.length > 0) deps.onIngest?.();
        ok(res, receipt);
        return;
      }

      if (method === 'PUT' && path === '/v1/events/import') {
        // §2.2：超过 4 MiB 的事件走单条受控上传（上限 64 MiB），原文字节流式校验，
        // 提交后返回回执（ACK）。
        const IMPORT_PARAMS = [
          'sourceId',
          'conversationId',
          'eventKey',
          'kind',
          'actor',
          'phase',
          'rawEncoding',
          'nativeType',
          'sha256',
          'text',
          'mode',
          'occurredAtMs',
          'turnKey',
          'nativeSeq',
          'supersedesEventKey',
          'batchId',
        ];
        const rawParams: Record<string, unknown> = {};
        for (const [k, v] of url.searchParams.entries()) {
          if (!IMPORT_PARAMS.includes(k)) throw invalid(`未知查询参数 ${k}`);
          rawParams[k] = v;
        }
        const sourceId = url.searchParams.get('sourceId');
        const conversationId = url.searchParams.get('conversationId');
        if (sourceId === null || conversationId === null) throw invalid('sourceId 与 conversationId 必填');
        const headerSha = req.headers['x-sha256'];
        if (typeof headerSha === 'string') rawParams.sha256 = headerSha;
        if (typeof rawParams.sha256 !== 'string') throw invalid('必须提供 x-sha256 头或 sha256 查询参数');
        rawParams.rawSha256 = rawParams.sha256;
        delete rawParams.sha256;
        const textMode = url.searchParams.get('text') ?? 'none';
        if (textMode !== 'none' && textMode !== 'raw_utf8') throw invalid('text 只能是 none 或 raw_utf8');
        const mode = url.searchParams.get('mode') ?? 'historical_import';
        if (!(INGEST_MODES as readonly string[]).includes(mode)) throw invalid('mode 非法');
        rawParams.text = null;

        const declaredLength = req.headers['content-length'];
        if (declaredLength !== undefined && Number(declaredLength) > LIMITS.maxImportEventBytes) {
          throw new UmcmError('PAYLOAD_TOO_LARGE', `导入事件超过 ${LIMITS.maxImportEventBytes} 字节上限`);
        }
        // 流式读取 + 流式哈希校验
        const hash = createHash('sha256');
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of req) {
          const buf = chunk as Buffer;
          size += buf.length;
          if (size > LIMITS.maxImportEventBytes) {
            req.destroy();
            throw new UmcmError('PAYLOAD_TOO_LARGE', `导入事件超过 ${LIMITS.maxImportEventBytes} 字节上限`);
          }
          hash.update(buf);
          chunks.push(buf);
        }
        if (size === 0) throw invalid('请求体为空');
        const raw = Buffer.concat(chunks);
        const digest = hash.digest('hex');
        if (digest !== String(rawParams.rawSha256)) {
          throw new UmcmError('INVALID_HASH', 'rawSha256 与实际字节不符');
        }

        const envelope = parseImportEnvelope(rawParams, sourceId, conversationId);
        if (textMode === 'raw_utf8') {
          // 原文保真由 raw 保证；text 仅用于检索，索引部分按 64 KiB 上限截断并标记 index_partial
          envelope.text = raw.toString('utf8');
        }
        const prepared = prepareEventFromBytes(envelope as EventEnvelope, raw, LIMITS.maxImportEventBytes);
        const batch = {
          v: 1,
          sourceId,
          conversationId,
          batchId: url.searchParams.get('batchId') ?? randomUUID(),
          mode,
          events: [envelope],
        } as unknown as IngestBatch;
        const receipt = commitPrepared(deps.db, deps.store, batch, [prepared], {
          killBeforeCommit: deps.killBeforeCommit?.() === true,
        });
        deps.logger.log('info', 'event_imported', {
          eventKey: envelope.eventKey,
          rawLen: raw.length,
          committed: receipt.committed[0]?.status ?? 'unknown',
          latencyMs: Date.now() - started,
        });
        ok(res, receipt);
        return;
      }

      if (method === 'GET' && path === '/v1/events/checkpoint') {
        const sourceId = url.searchParams.get('sourceId');
        const conversationId = url.searchParams.get('conversationId');
        if (sourceId === null || conversationId === null) throw invalid('sourceId 与 conversationId 必填');
        const conv = deps.store.conversation(sourceId, conversationId);
        ok(res, {
          sourceId,
          conversationId,
          checkpoint: conv?.checkpoint ?? null,
          coverage: conv?.coverage ?? null,
        });
        return;
      }

      const attMatch = /^\/v1\/attachments\/(\d+)$/.exec(path);
      if (attMatch !== null) {
        const eventId = Number(attMatch[1]);
        // nativeId 只作数据库键；URL 编码在此处已由 URL 解析单次解码，不作为文件路径
        const nativeId = url.searchParams.get('nativeId');
        if (nativeId === null || nativeId.length === 0) throw invalid('nativeId 必填');
        if (method === 'PUT') {
          const declared = req.headers['x-sha256'];
          const contentLength = req.headers['content-length'];
          const mime = req.headers['content-type'];
          const result = await deps.blobs.put(eventId, nativeId, req, {
            declaredSha256: typeof declared === 'string' ? declared : undefined,
            contentLength: contentLength === undefined ? undefined : Number(contentLength),
            mime: typeof mime === 'string' && !mime.startsWith('application/json') ? mime : undefined,
          });
          deps.logger.log('info', 'attachment_stored', { eventId, size: result.size, latencyMs: Date.now() - started });
          ok(res, result);
          return;
        }
        if (method === 'GET') {
          // U02：附件与所属事件共用同一资格判定；受控事件对 adapter 一律按不存在处理。
          const event = deps.store.eventById(eventId);
          if (event === undefined) throw new UmcmError('NOT_FOUND', '事件不存在');
          const decision = decideEventAccess(deps.db, deps.store, event, {
            principal: attachmentOwner ? 'owner' : 'adapter',
            mode: attachmentOwner ? 'owner_audit' : 'model_query',
          });
          if (!decision.allowed) throw new UmcmError('NOT_FOUND', '事件不存在');
          const { row, path: filePath, size } = deps.blobs.read(eventId, nativeId);
          res.writeHead(200, {
            'content-type': row.mime ?? 'application/octet-stream',
            'content-length': size,
            'x-sha256': row.blob_hash ?? '',
            'cache-control': 'no-store',
          });
          const stream = deps.blobs.openReadStream(filePath);
          stream.pipe(res);
          await new Promise<void>((resolve, reject) => {
            stream.on('end', () => resolve());
            stream.on('error', (e) => reject(e));
          });
          return;
        }
        throw new UmcmError('NOT_FOUND', '未知方法');
      }

      if (method === 'POST' && path === '/v1/history/search') {
        const input = parsedSearch!;
        const result = searchHistory(deps.db, deps.store, input, {
          principal: historyOwner ? 'owner' : 'adapter',
          // H03：调用者身份只来自服务端凭据绑定；请求体中的 sourceId 不构成身份。
          ...(deps.sourceBindings?.adapterSourceId !== undefined
            ? { callerSourceId: callerSourceId ?? undefined }
            : {}),
        });
        deps.logger.log('info', 'history_search', {
          items: result.items.length,
          scanned: result.scanned,
          latencyMs: Date.now() - started,
        });
        ok(res, result);
        return;
      }

      if (method === 'POST' && path === '/v1/history/read') {
        const input = parsedRead!;
        const result = readHistory(deps.db, deps.store, input, {
          principal: historyOwner ? 'owner' : 'adapter',
          ...(deps.sourceBindings?.adapterSourceId !== undefined
            ? { callerSourceId: callerSourceId ?? undefined }
            : {}),
        });
        ok(res, result);
        return;
      }

      if (method === 'GET' && path === '/v1/status') {
        ok(
          res,
          {
            ...buildStatus(
              deps.db,
              deps.store,
              deps.blobs,
              deps.runtime,
              deps.logger.lastErrorCode,
              deps.scheduler?.workerState() ?? 'paused_no_model',
            ),
            // A18：就绪判定需要本实例身份，status 与 /health 必须指向同一实例
            instanceId: deps.runtime.instanceId,
            // A04：三身份——dbId（永久）/ restoreEpoch（数据库历史代次）/ instanceId（运行实例）
            dbId: deps.store.dbId(),
            restoreEpoch: deps.store.restoreEpoch(),
          },
        );
        return;
      }

      // H03：显式历史查阅授权（所有者管理入口）。
      if (method === 'POST' && path === '/v1/admin/grants') {
        requireOwner(req, deps);
        const body = assertObject(await readJson(req, 16 * 1024), '请求体');
        for (const k of Object.keys(body)) {
          if (!['callerSourceId', 'targetSourceId', 'targetConversationId', 'targetEventId', 'operations', 'expiresMs', 'note'].includes(k)) {
            throw invalid(`未知字段 ${k}`);
          }
        }
        const callerSourceId = body.callerSourceId;
        if (typeof callerSourceId !== 'string' || callerSourceId.length === 0) throw invalid('callerSourceId 非法');
        const operations = body.operations;
        if (!Array.isArray(operations) || operations.length === 0) throw invalid('operations 必须是非空数组');
        for (const op of operations) {
          if (typeof op !== 'string' || !(GRANT_OPERATIONS as readonly string[]).includes(op)) throw invalid(`未知操作 ${String(op)}`);
        }
        const expiresMs = body.expiresMs === undefined || body.expiresMs === null ? null : Number(body.expiresMs);
        if (expiresMs !== null && !Number.isSafeInteger(expiresMs)) throw invalid('expiresMs 必须是非负整数');
        const targetEventId = body.targetEventId === undefined || body.targetEventId === null ? null : Number(body.targetEventId);
        if (targetEventId !== null && !Number.isSafeInteger(targetEventId)) throw invalid('targetEventId 必须是非负整数');
        const grant = issueGrant(
          deps.db,
          deps.store,
          {
            callerPrincipal: 'adapter',
            callerSourceId,
            targetSourceId: typeof body.targetSourceId === 'string' ? body.targetSourceId : null,
            targetConversationId: typeof body.targetConversationId === 'string' ? body.targetConversationId : null,
            targetEventId,
            operations: operations as (typeof GRANT_OPERATIONS)[number][],
            issuedBy: 'owner',
            expiresMs,
            note: typeof body.note === 'string' ? body.note : null,
          },
          Date.now(),
        );
        ok(res, { grantId: grant.id, controlGeneration: grant.control_generation, issuedMs: grant.issued_ms });
        return;
      }

      if (method === 'POST' && path === '/v1/admin/grants/revoke') {
        requireOwner(req, deps);
        const body = assertObject(await readJson(req, 4 * 1024), '请求体');
        if (typeof body.grantId !== 'string' || body.grantId.length === 0) throw invalid('grantId 非法');
        ok(res, { revoked: revokeGrant(deps.db, body.grantId, Date.now()) });
        return;
      }

      if (method === 'GET' && path === '/v1/admin/grants') {
        requireOwner(req, deps);
        ok(res, { grants: listGrants(deps.db) });
        return;
      }

      // H03：可信宿主签发入口。未配置 hostToken 时不可用（宿主受限能力，标记 BLOCKED）。
      if (method === 'POST' && path === '/v1/grants/host') {
        if (deps.hostToken === undefined || deps.hostToken.length === 0) {
          throw new UmcmError('CAPABILITY_UNSUPPORTED', '本实例未配置可信宿主凭据，宿主签发授权入口不可用');
        }
        const provided = req.headers['x-umcm-host-token'];
        const token = Array.isArray(provided) ? provided[0] : provided;
        if (typeof token !== 'string' || !tokenEquals(token, deps.hostToken)) {
          throw new UmcmError('UNAUTHORIZED', '缺少或无效的可信宿主凭据');
        }
        const hostSourceId = deps.sourceBindings?.hostSourceId;
        if (hostSourceId === undefined) throw new UmcmError('CAPABILITY_UNSUPPORTED', '本实例未绑定可信宿主来源');
        const body = assertObject(await readJson(req, 16 * 1024), '请求体');
        const operations = Array.isArray(body.operations) ? body.operations : ['history_search', 'history_read'];
        for (const op of operations) {
          if (typeof op !== 'string' || !(GRANT_OPERATIONS as readonly string[]).includes(op)) throw invalid(`未知操作 ${String(op)}`);
        }
        const grant = issueGrant(
          deps.db,
          deps.store,
          {
            callerPrincipal: 'adapter',
            callerSourceId: deps.sourceBindings?.adapterSourceId ?? hostSourceId,
            targetSourceId: typeof body.targetSourceId === 'string' ? body.targetSourceId : null,
            targetConversationId: typeof body.targetConversationId === 'string' ? body.targetConversationId : null,
            targetEventId: null,
            operations: operations as (typeof GRANT_OPERATIONS)[number][],
            issuedBy: 'trusted_host',
            expiresMs: typeof body.expiresMs === 'number' ? body.expiresMs : null,
            note: typeof body.note === 'string' ? body.note : null,
          },
          Date.now(),
        );
        ok(res, { grantId: grant.id, controlGeneration: grant.control_generation });
        return;
      }

      if (method === 'GET' && path === '/v1/admin/controls/scope-expansions') {
        const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const controlId = q.get('controlId');
        ok(res, { expansions: listControlScopeExpansions(deps.db, controlId ?? undefined) });
        return;
      }

      if (method === 'POST' && path === '/v1/admin/controls/resolve-scope') {
        const body = assertObject(await readJson(req, 16 * 1024), '请求体');
        for (const k of Object.keys(body)) {
          if (!['controlId', 'scope', 'scopeId'].includes(k)) throw invalid(`未知字段 ${k}`);
        }
        const { controlId, scope, scopeId } = body;
        if (typeof controlId !== 'string' || controlId.length === 0) throw invalid('controlId 非法');
        if (scope !== 'global' && scope !== 'project' && scope !== 'conversation') throw invalid('scope 非法');
        if (typeof scopeId !== 'string' || scopeId.length === 0) throw invalid('scopeId 非法');
        const resolveResult = resolveControlScopeAmbiguity(deps.db, deps.store, { controlId, scope, scopeId });
        // 控制作用域变化可能批量抑制/释放：异步对账派生索引，防抑制事实复活。
        deps.embeddingRuntime?.scheduleSync();
        ok(res, resolveResult);
        return;
      }

      // ------------------------------------------------------------------
      // S5-M2.1：版本级双时间、冲突、来源血缘与召回账本查询（全部仅所有者）。
      // 这些入口只读或只追加审计状态，不修改任何既有事实。
      // ------------------------------------------------------------------
      if (path.startsWith('/v1/admin/m21/')) {
        const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const intParam = (name: string): number | undefined => {
          const raw = q.get(name);
          if (raw === null) return undefined;
          if (!/^-?\d+$/.test(raw)) throw invalid(`${name} 必须为整数毫秒`);
          return Number(raw);
        };

        if (method === 'GET' && path === '/v1/admin/m21/as-of') {
          const asOfMs = intParam('asOfMs');
          if (asOfMs === undefined) throw invalid('asOfMs 必填');
          const minMatch = q.get('minMatch');
          if (minMatch !== null && minMatch !== 'definite' && minMatch !== 'possible' && minMatch !== 'any') {
            throw invalid('minMatch 非法');
          }
          ok(res, queryAsOf(deps.db, {
            asOfMs,
            recordedAsOfMs: intParam('recordedAsOfMs'),
            projectId: q.get('projectId') ?? undefined,
            conversationKey: q.get('conversationKey') ?? undefined,
            limit: intParam('limit'),
            offset: intParam('offset'),
            excludeUnknownValidity: q.get('excludeUnknownValidity') === 'true',
            minMatch: minMatch ?? undefined,
            includeConflicts: q.get('includeConflicts') === 'true',
          }));
          return;
        }

        if (method === 'GET' && path === '/v1/admin/m21/version-states') {
          const memoryId = q.get('memoryId');
          if (memoryId === null || memoryId.length === 0) throw invalid('memoryId 必填');
          const revision = intParam('revision');
          if (revision === undefined) throw invalid('revision 必填');
          const state = versionState(deps.db, memoryId, revision);
          if (state === undefined) throw new UmcmError('NOT_FOUND', '版本状态不存在');
          ok(res, { state, links: linksFrom(deps.db, { memoryId, revision }) });
          return;
        }

        if (method === 'GET' && path === '/v1/admin/m21/conflicts') {
          const status = q.get('status');
          if (status !== null && !['open', 'resolved', 'dismissed', 'superseded'].includes(status)) {
            throw invalid('status 非法');
          }
          ok(res, {
            conflicts: listConflicts(deps.db, {
              status: (status ?? undefined) as 'open' | 'resolved' | 'dismissed' | 'superseded' | undefined,
              scope: q.get('scope') ?? undefined,
              scopeId: q.get('scopeId') ?? undefined,
              subjectKey: q.get('subjectKey') ?? undefined,
              limit: intParam('limit'),
            }),
          });
          return;
        }

        if (method === 'POST' && path === '/v1/admin/m21/conflicts/resolve') {
          const body = assertObject(await readJson(req, 16 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['conflictKey', 'status', 'resolutionKind', 'resolution', 'note'].includes(k)) {
              throw invalid(`未知字段 ${k}`);
            }
          }
          const { conflictKey, status, resolutionKind, resolution, note } = body;
          if (typeof conflictKey !== 'string' || conflictKey.length === 0) throw invalid('conflictKey 非法');
          if (status !== 'resolved' && status !== 'dismissed' && status !== 'superseded') throw invalid('status 非法');
          if (!['kept_left', 'kept_right', 'new_version', 'both_historical', 'dismissed_unproven', 'superseded_by_time'].includes(String(resolutionKind))) {
            throw invalid('resolutionKind 非法');
          }
          let ref: { memoryId: string; revision: number } | null = null;
          if (resolution !== undefined && resolution !== null) {
            const r = assertObject(resolution, 'resolution');
            if (typeof r.memoryId !== 'string' || typeof r.revision !== 'number') throw invalid('resolution 非法');
            ref = { memoryId: r.memoryId, revision: r.revision };
          }
          ok(res, resolveConflict(deps.db, {
            conflictKey,
            status,
            resolutionKind: resolutionKind as Parameters<typeof resolveConflict>[1]['resolutionKind'],
            resolution: ref,
            resolvedBy: 'owner',
            nowMs: Date.now(),
            note: typeof note === 'string' ? note : null,
          }));
          return;
        }

        if (method === 'GET' && path === '/v1/admin/m21/provenance') {
          const kind = q.get('kind');
          const id = q.get('id');
          if (kind === null || id === null) throw invalid('kind 与 id 必填');
          if (!['memory_version', 'event', 'plan', 'evidence'].includes(kind)) throw invalid('kind 非法');
          ok(res, {
            from: provenanceFrom(deps.db, kind as Parameters<typeof provenanceFrom>[1], id),
            to: provenanceTo(deps.db, kind as Parameters<typeof provenanceTo>[1], id),
          });
          return;
        }

        if (method === 'GET' && path === '/v1/admin/m21/recall-plans') {
          const sourceId = q.get('sourceId');
          const conversationId = q.get('conversationId');
          const requestKey = q.get('requestKey');
          const mode = q.get('mode') ?? 'tool';
          if (sourceId === null || conversationId === null || requestKey === null) {
            throw invalid('sourceId、conversationId、requestKey 必填');
          }
          if (mode !== 'tool' && mode !== 'dynamic') throw invalid('mode 非法');
          const plan = findPlan(deps.db, sourceId, conversationId, requestKey, mode);
          if (plan === undefined) throw new UmcmError('NOT_FOUND', '召回计划不存在');
          ok(res, { plan, items: planItems(deps.db, plan.planId) });
          return;
        }

        if (method === 'POST' && path === '/v1/admin/m21/recall-visibility') {
          const body = assertObject(await readJson(req, 16 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['planId', 'state', 'source', 'evidence', 'hostMessageRef', 'recheck'].includes(k)) {
              throw invalid(`未知字段 ${k}`);
            }
          }
          const { planId, state, source, evidence, hostMessageRef, recheck } = body;
          if (typeof planId !== 'string' || planId.length === 0) throw invalid('planId 非法');
          if (!['unknown', 'visible', 'not_visible', 'host_compacted', 'host_restarted'].includes(String(state))) {
            throw invalid('state 非法');
          }
          if (typeof source !== 'string' || source.length === 0) throw invalid('source 必填');
          ok(res, recordVisibility(deps.db, {
            planId,
            state: state as Parameters<typeof recordVisibility>[1]['state'],
            source,
            evidence: typeof evidence === 'string' ? evidence : null,
            hostMessageRef: typeof hostMessageRef === 'string' ? hostMessageRef : null,
            recheck: recheck === true,
            nowMs: Date.now(),
          }));
          return;
        }

        if (method === 'POST' && path === '/v1/admin/m21/host-change') {
          const body = assertObject(await readJson(req, 16 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['sourceId', 'conversationId', 'kind', 'evidence'].includes(k)) throw invalid(`未知字段 ${k}`);
          }
          const { sourceId, conversationId, kind, evidence } = body;
          if (typeof sourceId !== 'string' || typeof conversationId !== 'string') throw invalid('sourceId/conversationId 非法');
          if (kind !== 'host_compacted' && kind !== 'host_restarted') throw invalid('kind 非法');
          ok(res, {
            marked: markHostChange(deps.db, {
              sourceId, conversationId, kind, nowMs: Date.now(),
              evidence: typeof evidence === 'string' ? evidence : null,
            }),
          });
          return;
        }

        throw new UmcmError('NOT_FOUND', '未知路由');
      }


      // S5-M3.2 阶段B：通用实体身份/别名/待确认/冲突/回填（migration 007）。
      // 全部位于 /v1/admin/ 下（所有者凭据，复用既有授权）；未知字段拒绝、limit 有界；
      // actor='owner_http' 写入 entity_lifecycle_events 审计。归并必须显式 confirm=true。
      if (path.startsWith('/v1/admin/m32/entities')) {
        const q = url.searchParams;
        const actorOpts = { actor: 'owner_http' };
        const intParam = (name: string): number | undefined => {
          const raw = q.get(name);
          if (raw === null) return undefined;
          if (!/^-?\d+$/.test(raw)) throw invalid(`${name} 必须为整数`);
          return Number(raw);
        };
        const queryScope = (): EntityScope | undefined => {
          const scope = q.get('scope');
          if (scope === null) return undefined;
          if (scope !== 'global' && scope !== 'project' && scope !== 'conversation') {
            throw invalid('scope 必须是 global/project/conversation');
          }
          const scopeId = q.get('scopeId') ?? (scope === 'global' ? '*' : null);
          if (scopeId === null || scopeId.length === 0) throw invalid('scopeId 必填');
          return { scope, scopeId };
        };
        const bodyOf = async (allowed: string[]): Promise<Record<string, unknown>> => {
          const body = assertObject(await readJson(req, 64 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!allowed.includes(k)) throw invalid(`未知字段 ${k}`);
          }
          return body;
        };
        const strField = (body: Record<string, unknown>, name: string, required = true): string | undefined => {
          const v = body[name];
          if (v === undefined || v === null) {
            if (required) throw invalid(`${name} 必填`);
            return undefined;
          }
          if (typeof v !== 'string' || v.length === 0) throw invalid(`${name} 必须是非空字符串`);
          return v;
        };
        const base = '/v1/admin/m32/entities';

        if (method === 'GET' && path === base) {
          ok(res, {
            items: listEntities(deps.db, {
              scope: q.get('scope') ?? undefined, scopeId: q.get('scopeId') ?? undefined,
              status: q.get('status') ?? undefined, query: q.get('query') ?? undefined,
              limit: intParam('limit'), offset: intParam('offset'),
            }),
          });
          return;
        }
        if (method === 'POST' && path === base) {
          const body = await bodyOf(['canonicalName', 'entityKey', 'entityType', 'scope', 'scopeId',
            'sourceKind', 'sourceRef', 'sourceEventId', 'sourceMemoryId', 'validFromMs', 'validToMs',
            'allowDuplicateKey', 'detail']);
          ok(res, createEntity(deps.db, {
            canonicalName: strField(body, 'canonicalName') as string,
            entityKey: strField(body, 'entityKey', false),
            entityType: strField(body, 'entityType', false) as never,
            scope: strField(body, 'scope', false) as never,
            scopeId: strField(body, 'scopeId', false),
            sourceKind: (strField(body, 'sourceKind', false) ?? 'user_declared') as never,
            sourceRef: strField(body, 'sourceRef', false) ?? null,
            sourceEventId: typeof body.sourceEventId === 'number' ? body.sourceEventId : null,
            sourceMemoryId: strField(body, 'sourceMemoryId', false) ?? null,
            validFromMs: typeof body.validFromMs === 'number' ? body.validFromMs : null,
            validToMs: typeof body.validToMs === 'number' ? body.validToMs : null,
            allowDuplicateKey: body.allowDuplicateKey === true,
            detail: assertObject(body.detail ?? {}, 'detail'),
          }, actorOpts));
          return;
        }
        if (method === 'GET' && path === `${base}/pending`) {
          ok(res, listPendingAliases(deps.db, {
            scope: q.get('scope') ?? undefined, scopeId: q.get('scopeId') ?? undefined,
            limit: intParam('limit'),
          }));
          return;
        }
        if (method === 'GET' && path === `${base}/aliases`) {
          ok(res, {
            items: listAliases(deps.db, {
              entityId: q.get('entityId') ?? undefined, aliasNorm: q.get('alias') ?? undefined,
              status: q.get('status') ?? undefined, scope: q.get('scope') ?? undefined,
              scopeId: q.get('scopeId') ?? undefined, limit: intParam('limit'),
            }),
          });
          return;
        }
        if (method === 'POST' && path === `${base}/aliases`) {
          const body = await bodyOf(['entityId', 'aliasText', 'scope', 'scopeId', 'sourceKind',
            'sourceRef', 'sourceEventId', 'sourceMemoryId', 'validFromMs', 'validToMs', 'detail']);
          ok(res, registerAlias(deps.db, {
            entityId: strField(body, 'entityId') as string,
            aliasText: strField(body, 'aliasText') as string,
            scope: strField(body, 'scope', false) as never,
            scopeId: strField(body, 'scopeId', false),
            sourceKind: (strField(body, 'sourceKind', false) ?? 'user_declared') as never,
            sourceRef: strField(body, 'sourceRef', false) ?? null,
            sourceEventId: typeof body.sourceEventId === 'number' ? body.sourceEventId : null,
            sourceMemoryId: strField(body, 'sourceMemoryId', false) ?? null,
            validFromMs: typeof body.validFromMs === 'number' ? body.validFromMs : null,
            validToMs: typeof body.validToMs === 'number' ? body.validToMs : null,
            detail: assertObject(body.detail ?? {}, 'detail'),
          }, actorOpts));
          return;
        }
        if (method === 'POST' && path === `${base}/aliases/confirm`) {
          const body = await bodyOf(['aliasId', 'reason']);
          ok(res, confirmAlias(deps.db, strField(body, 'aliasId') as string,
            { ...actorOpts, reason: strField(body, 'reason', false) }));
          return;
        }
        if (method === 'POST' && path === `${base}/aliases/reject`) {
          const body = await bodyOf(['aliasId', 'reason']);
          ok(res, rejectAlias(deps.db, strField(body, 'aliasId') as string,
            { ...actorOpts, reason: strField(body, 'reason', false) }));
          return;
        }
        if (method === 'POST' && path === `${base}/aliases/revoke`) {
          const body = await bodyOf(['aliasId', 'reason']);
          ok(res, revokeAlias(deps.db, strField(body, 'aliasId') as string,
            { ...actorOpts, reason: strField(body, 'reason', false) }));
          return;
        }
        if (method === 'POST' && path === `${base}/aliases/correct`) {
          const body = await bodyOf(['aliasId', 'aliasText', 'entityId', 'sourceKind', 'sourceRef', 'reason']);
          ok(res, correctAlias(deps.db, strField(body, 'aliasId') as string, {
            aliasText: strField(body, 'aliasText', false),
            entityId: strField(body, 'entityId', false),
            sourceKind: strField(body, 'sourceKind', false) as never,
            sourceRef: strField(body, 'sourceRef', false) ?? null,
          }, { ...actorOpts, reason: strField(body, 'reason', false) }));
          return;
        }
        if (method === 'POST' && path === `${base}/confirm`) {
          const body = await bodyOf(['entityId', 'reason']);
          ok(res, confirmEntity(deps.db, strField(body, 'entityId') as string,
            { ...actorOpts, reason: strField(body, 'reason', false) }));
          return;
        }
        if (method === 'POST' && path === `${base}/reject`) {
          const body = await bodyOf(['entityId', 'reason']);
          ok(res, rejectEntity(deps.db, strField(body, 'entityId') as string,
            { ...actorOpts, reason: strField(body, 'reason', false) }));
          return;
        }
        if (method === 'POST' && path === `${base}/revoke`) {
          const body = await bodyOf(['entityId', 'reason']);
          ok(res, revokeEntity(deps.db, strField(body, 'entityId') as string,
            { ...actorOpts, reason: strField(body, 'reason', false) }));
          return;
        }
        if (method === 'POST' && path === `${base}/rename`) {
          const body = await bodyOf(['entityId', 'canonicalName', 'sourceKind', 'reason']);
          ok(res, renameEntity(deps.db, strField(body, 'entityId') as string, {
            canonicalName: strField(body, 'canonicalName') as string,
            sourceKind: strField(body, 'sourceKind', false) as never,
          }, { ...actorOpts, reason: strField(body, 'reason', false) }));
          return;
        }
        if (method === 'GET' && path === `${base}/resolve`) {
          const name = q.get('name');
          const text = q.get('text');
          const opts = {
            atMs: intParam('atMs'), includePending: q.get('includePending') === 'true',
            allScopes: q.get('allScopes') === 'true', limit: intParam('limit'),
          };
          if (name !== null && name.length > 0) {
            ok(res, resolveAliasName(deps.db, name, queryScope(), opts));
            return;
          }
          if (text !== null && text.length > 0) {
            ok(res, resolveEntitiesForText(deps.db, text, queryScope(), opts));
            return;
          }
          throw invalid('name 或 text 必填其一');
        }
        if (method === 'GET' && path === `${base}/terms`) {
          ok(res, { terms: entityCandidateTerms(deps.db, queryScope(), { limit: intParam('limit') }) });
          return;
        }
        if (method === 'GET' && path === `${base}/history`) {
          const entityId = q.get('entityId');
          if (entityId === null || entityId.length === 0) throw invalid('entityId 必填');
          ok(res, entityHistory(deps.db, entityId, intParam('limit')));
          return;
        }
        if (method === 'GET' && path === `${base}/sources`) {
          const entityId = q.get('entityId');
          if (entityId === null || entityId.length === 0) throw invalid('entityId 必填');
          ok(res, entitySources(deps.db, entityId));
          return;
        }
        if (method === 'GET' && path === `${base}/conflicts`) {
          ok(res, {
            items: listEntityConflicts(deps.db, {
              status: q.get('status') ?? undefined, scope: q.get('scope') ?? undefined,
              scopeId: q.get('scopeId') ?? undefined, limit: intParam('limit'),
            }),
          });
          return;
        }
        if (method === 'GET' && path === `${base}/diagnose`) {
          ok(res, diagnoseEntityConflicts(deps.db, queryScope(), { ...actorOpts, limit: intParam('limit') }));
          return;
        }
        if (method === 'POST' && path === `${base}/conflicts/resolve`) {
          const body = await bodyOf(['conflictId', 'resolution', 'dismiss', 'note']);
          ok(res, resolveEntityConflict(deps.db, strField(body, 'conflictId') as string, {
            resolution: strField(body, 'resolution') as string,
            dismiss: body.dismiss === true, note: strField(body, 'note', false),
          }, actorOpts));
          return;
        }
        if (method === 'POST' && path === `${base}/backfill`) {
          const body = await bodyOf(['batchSize', 'maxMemories', 'maxBatches', 'runId', 'cursor', 'includeProjects']);
          ok(res, backfillEntityCandidates(deps.db, {
            batchSize: typeof body.batchSize === 'number' ? body.batchSize : undefined,
            maxMemories: typeof body.maxMemories === 'number' ? body.maxMemories : undefined,
            maxBatches: typeof body.maxBatches === 'number' ? body.maxBatches : undefined,
            runId: strField(body, 'runId', false), cursor: strField(body, 'cursor', false),
            includeProjects: body.includeProjects !== false,
          }, actorOpts));
          return;
        }
        if (method === 'GET' && path === `${base}/backfill/status`) {
          ok(res, entityBackfillStatus(deps.db, q.get('runId') ?? undefined));
          return;
        }
        if (method === 'POST' && path === `${base}/sources/revoke`) {
          const body = await bodyOf(['eventId', 'memoryId', 'sourceRef', 'reason']);
          ok(res, revokeEntitySource(deps.db, {
            eventId: typeof body.eventId === 'number' ? body.eventId : undefined,
            memoryId: strField(body, 'memoryId', false),
            sourceRef: strField(body, 'sourceRef', false),
          }, { ...actorOpts, reason: strField(body, 'reason', false) }));
          return;
        }
        if (method === 'GET' && path === `${base}/merges/suggest`) {
          ok(res, { items: suggestEntityMerges(deps.db, queryScope(), intParam('limit')) });
          return;
        }
        if (method === 'POST' && path === `${base}/merges/apply`) {
          const body = await bodyOf(['keepId', 'retireId', 'confirm', 'reason']);
          ok(res, applyEntityMerge(deps.db, {
            keepId: strField(body, 'keepId') as string,
            retireId: strField(body, 'retireId') as string,
            confirm: body.confirm === true,
          }, { ...actorOpts, reason: strField(body, 'reason', false) }));
          return;
        }
        if (method === 'GET' && path === `${base}/pair`) {
          const a = q.get('a');
          const b = q.get('b');
          if (a === null || b === null) throw invalid('a 与 b 必填');
          ok(res, assessEntityPair(deps.db, a, b));
          return;
        }
        if (method === 'GET' && path.startsWith(`${base}/`)) {
          const entityId = decodeURIComponent(path.slice(base.length + 1));
          const entity = getEntity(deps.db, entityId);
          if (entity === undefined) throw new UmcmError('NOT_FOUND', `实体不存在: ${entityId}`);
          ok(res, entity);
          return;
        }
        throw new UmcmError('NOT_FOUND', '未知路由');
      }

      // S5-M3.2 D2：Embedding 管理入口 + 待确认版本一致性诊断入口。
      // 全部位于 /v1/admin/ 下（所有者凭据，已在上方统一校验）。
      // Embedding 默认关闭、零调用；probe 仅显式触发才调用 Provider。
      // pending 诊断/preview 只读；repair 必须 confirm=true 且服务端
      // 强制先备份（不可跳过），备份入口未配置时拒绝修复。
      if (path.startsWith('/v1/admin/m32/embedding') || path.startsWith('/v1/admin/m32/pending')) {
        const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const rt = deps.embeddingRuntime;
        const requireRuntime = (): NonNullable<typeof rt> => {
          if (rt === undefined) {
            throw new UmcmError('CAPABILITY_UNSUPPORTED', '本次运行未挂载 Embedding 运行时');
          }
          return rt;
        };
        const emptyBody = async (): Promise<Record<string, unknown>> => {
          const body = assertObject(await readJson(req, 16 * 1024), '请求体');
          for (const k of Object.keys(body)) throw invalid(`未知字段 ${k}`);
          return body;
        };

        if (method === 'GET' && path === '/v1/admin/m32/embedding/status') {
          ok(res, rt === undefined
            ? { mounted: false, enabled: false, configStatus: 'off', note: '本次运行未挂载 Embedding 运行时（默认关闭、零调用）' }
            : { mounted: true, ...rt.status() });
          return;
        }
        if (method === 'GET' && path === '/v1/admin/m32/embedding/stats') {
          ok(res, rt === undefined
            ? { mounted: false, enabled: false, providerCalls: 0, entrances: {} }
            : { mounted: true, ...rt.stats() });
          return;
        }
        if (method === 'POST' && path === '/v1/admin/m32/embedding/enable') {
          const body = assertObject(await readJson(req, 16 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (k !== 'config') throw invalid(`未知字段 ${k}`);
          }
          const config = body.config === undefined
            ? undefined
            : assertObject(body.config, 'config');
          const r = requireRuntime().setEnabled(true, config);
          deps.logger.log('info', 'embedding_enable', {
            enabled: r.status.enabled === true,
            configStatus: String(r.status.configStatus),
            persisted: r.persisted,
          });
          ok(res, r);
          return;
        }
        if (method === 'POST' && path === '/v1/admin/m32/embedding/disable') {
          await emptyBody();
          const r = requireRuntime().setEnabled(false);
          deps.logger.log('info', 'embedding_disable', { persisted: r.persisted });
          ok(res, r);
          return;
        }
        if (method === 'POST' && path === '/v1/admin/m32/embedding/rebuild') {
          await emptyBody();
          const r = requireRuntime().rebuild();
          if (!r.ok) throw new UmcmError('CAPABILITY_UNSUPPORTED', `Embedding 未启用或未配置（${r.reason ?? 'disabled'}），无法重建`);
          ok(res, r);
          return;
        }
        if (method === 'POST' && path === '/v1/admin/m32/embedding/sync') {
          await emptyBody();
          const runtime = requireRuntime();
          const r = runtime.syncNow();
          if (!r.ok) throw new UmcmError('CAPABILITY_UNSUPPORTED', 'Embedding 未启用或未配置，无法对账');
          ok(res, { ...r, status: runtime.status() });
          return;
        }
        if (method === 'POST' && path === '/v1/admin/m32/embedding/probe') {
          await emptyBody();
          // 显式触发才调用 Provider（消耗一次额度）；关闭时零调用如实返回。
          ok(res, await requireRuntime().probe());
          return;
        }

        const pendingScope = (): { scope: string; scopeId: string; limit?: number; memoryId?: string } => {
          const scope = q.get('scope');
          const scopeId = q.get('scopeId');
          if (scope !== 'global' && scope !== 'project' && scope !== 'conversation') {
            throw invalid('scope 必须指定（global/project/conversation），不默认全库扫描');
          }
          if (scopeId === null || scopeId.length === 0) throw invalid('scopeId 必填，不默认全库扫描');
          const limitRaw = q.get('limit');
          let limit: number | undefined;
          if (limitRaw !== null) {
            if (!/^\d+$/.test(limitRaw)) throw invalid('limit 必须为正整数');
            limit = Number(limitRaw);
            if (limit < 1 || limit > 1000) throw invalid('limit 必须在 1..1000 之间');
          }
          return { scope, scopeId, limit, memoryId: q.get('memoryId') ?? undefined };
        };

        if (method === 'GET' && path === '/v1/admin/m32/pending/diagnose') {
          ok(res, diagnosePendingVersionConsistency(deps.db, pendingScope()));
          return;
        }
        if (method === 'GET' && path === '/v1/admin/m32/pending/preview') {
          // 只读预览：将执行的确定性动作与待审核项，不写库、不备份。
          ok(res, previewPendingVersionRepair(deps.db, pendingScope()));
          return;
        }
        if (method === 'GET' && path === '/v1/admin/m32/pending/decision') {
          const memoryId = q.get('memoryId');
          if (memoryId === null || memoryId.length === 0) throw invalid('memoryId 必填');
          const record = getPendingDecision(deps.db, memoryId);
          if (record === null) throw new UmcmError('NOT_FOUND', `记忆不存在: ${memoryId}`);
          ok(res, record);
          return;
        }
        if (method === 'POST' && path === '/v1/admin/m32/pending/repair') {
          const body = assertObject(await readJson(req, 16 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['scope', 'scopeId', 'limit', 'memoryId', 'confirm', 'backup'].includes(k)) {
              throw invalid(`未知字段 ${k}`);
            }
          }
          const { scope, scopeId, limit, memoryId, confirm, backup } = body;
          if (scope !== 'global' && scope !== 'project' && scope !== 'conversation') {
            throw invalid('scope 必须指定，不默认全库修复');
          }
          if (typeof scopeId !== 'string' || scopeId.length === 0) throw invalid('scopeId 必填');
          if (confirm !== true) throw invalid('待确认版本修复必须显式 confirm=true（先 preview 再修复）');
          if (backup === false) throw invalid('修复前备份强制执行，不可跳过（backup=false 被拒绝）');
          if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 1000)) {
            throw invalid('limit 必须在 1..1000 之间');
          }
          if (memoryId !== undefined && (typeof memoryId !== 'string' || memoryId.length === 0)) {
            throw invalid('memoryId 非法');
          }
          if (deps.createRepairBackup === undefined) {
            throw new UmcmError(
              'CAPABILITY_UNSUPPORTED',
              '修复前备份入口未配置，拒绝修复（备份强制）',
            );
          }
          // 先备份（失败抛错中止，修复不执行），再确定性修复。
          const backupResult = deps.createRepairBackup();
          const report = repairPendingVersionConsistency(deps.db, {
            scope, scopeId,
            limit: typeof limit === 'number' ? limit : undefined,
            memoryId: typeof memoryId === 'string' ? memoryId : undefined,
            nowMs: Date.now(),
            confirm: true,
          });
          deps.embeddingRuntime?.scheduleSync();
          deps.logger.log('info', 'pending_version_repair', {
            scope, actions: report.actions.length,
            backupRef: backupResult.backupRef, backupBytes: backupResult.bytes,
          });
          ok(res, {
            backup: {
              backupRef: backupResult.backupRef,
              bytes: backupResult.bytes,
              createdAtMs: backupResult.createdAtMs,
            },
            ...report,
          });
          return;
        }

        throw new UmcmError('NOT_FOUND', '未知路由');
      }

      // S5-M3.1 D02/D04/D05：待确认确认、既有重复治理、证据一致性诊断/修复、别名解析。
      // 全部位于 /v1/admin/ 下（所有者凭据）；重复治理不默认全库自动归并，
      // 扫描必须指定作用域且有界，处理必须显式 confirm=true。
      if (path.startsWith('/v1/admin/m31/')) {
        const q = new URL(req.url ?? '/', 'http://localhost').searchParams;
        const intParam = (name: string): number | undefined => {
          const raw = q.get(name);
          if (raw === null) return undefined;
          if (!/^-?\d+$/.test(raw)) throw invalid(`${name} 必须为整数`);
          return Number(raw);
        };
        const scopeParams = (): { scope: string; scopeId: string } => {
          const scope = q.get('scope');
          const scopeId = q.get('scopeId');
          if (scope !== 'global' && scope !== 'project' && scope !== 'conversation') throw invalid('scope 必须指定（global/project/conversation），不默认全库扫描');
          if (scopeId === null || scopeId.length === 0) throw invalid('scopeId 必填，不默认全库扫描');
          return { scope, scopeId };
        };

        if (method === 'GET' && path === '/v1/admin/m31/pending') {
          ok(res, {
            items: listPendingConfirmations(deps.db, {
              scope: q.get('scope') ?? undefined,
              scopeId: q.get('scopeId') ?? undefined,
              limit: intParam('limit'),
            }),
          });
          return;
        }

        if (method === 'POST' && path === '/v1/admin/m31/pending/confirm') {
          const body = assertObject(await readJson(req, 16 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['memoryId', 'decision'].includes(k)) throw invalid(`未知字段 ${k}`);
          }
          const { memoryId, decision } = body;
          if (typeof memoryId !== 'string' || memoryId.length === 0) throw invalid('memoryId 非法');
          if (!['append_evidence', 'activate_independent', 'apply_as_revision', 'dismiss'].includes(String(decision))) {
            throw invalid('decision 非法');
          }
          const confirmResult = confirmPending(deps.db, deps.store, {
            memoryId,
            decision: decision as Parameters<typeof confirmPending>[2]['decision'],
          });
          deps.embeddingRuntime?.notifyMemoryIds([memoryId, confirmResult.relatedMemoryId]);
          ok(res, confirmResult);
          return;
        }

        if (method === 'GET' && path === '/v1/admin/m31/duplicates') {
          const { scope, scopeId } = scopeParams();
          const minSimilarityRaw = q.get('minSimilarity');
          const minSimilarity = minSimilarityRaw === null ? undefined : Number(minSimilarityRaw);
          if (minSimilarity !== undefined && (!Number.isFinite(minSimilarity) || minSimilarity < 0 || minSimilarity > 1)) {
            throw invalid('minSimilarity 必须在 0..1 之间');
          }
          // S5-M3.2 D2：重复候选发现入口（Embedding 启用时补充发现，
          // 相似只发现候选、不自动归并；关闭时与 scanDuplicates 一致）。
          if (deps.embeddingRuntime !== undefined) {
            ok(res, await deps.embeddingRuntime.scanDuplicatesWithEmbedding({
              scope, scopeId, limit: intParam('limit'), maxPairs: intParam('maxPairs'), minSimilarity,
            }));
          } else {
            ok(res, scanDuplicates(deps.db, {
              scope, scopeId, limit: intParam('limit'), maxPairs: intParam('maxPairs'), minSimilarity,
            }));
          }
          return;
        }

        if (method === 'POST' && path === '/v1/admin/m31/duplicates/apply') {
          const body = assertObject(await readJson(req, 16 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['keepId', 'retireId', 'decision', 'confirm'].includes(k)) throw invalid(`未知字段 ${k}`);
          }
          const { keepId, retireId, decision, confirm } = body;
          if (typeof keepId !== 'string' || keepId.length === 0) throw invalid('keepId 非法');
          if (typeof retireId !== 'string' || retireId.length === 0) throw invalid('retireId 非法');
          if (decision !== 'append_evidence' && decision !== 'keep_both') throw invalid('decision 非法');
          const govResult = applyDuplicateGovernance(deps.db, deps.store, {
            keepId, retireId, decision, confirm: confirm === true,
          });
          deps.embeddingRuntime?.notifyMemoryIds([keepId, retireId]);
          ok(res, govResult);
          return;
        }

        if (method === 'GET' && path === '/v1/admin/m31/evidence-consistency') {
          const { scope, scopeId } = scopeParams();
          ok(res, diagnoseEvidenceConsistency(deps.db, {
            scope, scopeId, limit: intParam('limit'), memoryId: q.get('memoryId') ?? undefined,
          }));
          return;
        }

        if (method === 'POST' && path === '/v1/admin/m31/evidence-consistency/repair') {
          const body = assertObject(await readJson(req, 16 * 1024), '请求体');
          for (const k of Object.keys(body)) {
            if (!['scope', 'scopeId', 'limit', 'memoryId', 'confirm'].includes(k)) throw invalid(`未知字段 ${k}`);
          }
          const { scope, scopeId, limit, memoryId, confirm } = body;
          if (scope !== 'global' && scope !== 'project' && scope !== 'conversation') throw invalid('scope 必须指定，不默认全库修复');
          if (typeof scopeId !== 'string' || scopeId.length === 0) throw invalid('scopeId 必填');
          if (confirm !== true) throw invalid('证据一致性修复必须显式 confirm=true');
          ok(res, repairEvidenceConsistency(deps.db, {
            scope, scopeId,
            limit: typeof limit === 'number' ? limit : undefined,
            memoryId: typeof memoryId === 'string' ? memoryId : undefined,
            nowMs: Date.now(),
          }));
          return;
        }

        if (method === 'GET' && path === '/v1/admin/m31/aliases') {
          const alias = q.get('alias');
          if (alias === null || alias.length === 0) throw invalid('alias 必填');
          ok(res, resolveCustomAlias(deps.db, alias, q.get('context') ?? ''));
          return;
        }

        throw new UmcmError('NOT_FOUND', '未知路由');
      }

      if (method === 'POST' && path === '/v1/admin/doctor') {
        ok(res, runDoctor(deps.db, deps.store, deps.blobs, deps.pragmas, deps.sqlSha256, true));
        return;
      }

      if (method === 'POST' && path === '/v1/admin/coverage') {
        const body = assertObject(await readJson(req, 64 * 1024), '请求体');
        for (const k of Object.keys(body)) {
          if (!['sourceId', 'conversationId', 'coverage'].includes(k)) throw invalid(`未知字段 ${k}`);
        }
        const { sourceId, conversationId, coverage } = body;
        if (typeof sourceId !== 'string' || typeof conversationId !== 'string') throw invalid('sourceId/conversationId 非法');
        if (coverage !== 'complete_range' && coverage !== 'partial' && coverage !== 'unknown') {
          throw invalid('coverage 非法');
        }
        if (deps.store.conversation(sourceId, conversationId) === undefined) {
          throw new UmcmError('NOT_FOUND', '会话不存在');
        }
        if (coverage === 'complete_range' && deps.store.unresolvedConflicts(sourceId, conversationId) > 0) {
          throw new UmcmError('OPERATION_CONFLICT', '仍有未处理冲突，不能声明 complete_range');
        }
        deps.store.setCoverage(sourceId, conversationId, coverage);
        ok(res, { sourceId, conversationId, coverage });
        return;
      }

      if (method === 'POST' && path === '/v1/admin/export') {
        const body = assertObject(await readJson(req, 64 * 1024), '请求体');
        for (const k of Object.keys(body)) {
          if (!['sourceId', 'conversationId', 'includeRaw'].includes(k)) throw invalid(`未知字段 ${k}`);
        }
        const sourceId = typeof body.sourceId === 'string' ? body.sourceId : undefined;
        const conversationId = typeof body.conversationId === 'string' ? body.conversationId : undefined;
        const includeRaw = body.includeRaw === true;
        // R06：分批读取 + 流式输出。导出内容、字段、顺序与 NDJSON 格式保持不变；
        // 只有在全部批次写完且连接正常关闭时才写出「完成」trailer，任何失败都销毁响应。
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          trailer: 'x-umcm-export-complete, x-umcm-export-count',
        });
        let aborted = false;
        const onClose = (): void => {
          aborted = true;
        };
        req.on('aborted', onClose);
        res.on('close', onClose);
        try {
          const result = await streamEventsNdjson({
            dbPath: deps.db.path,
            filter: { sourceId, conversationId, includeRaw },
            write: (chunk) => res.write(chunk),
            waitDrain: () => new Promise<void>((resolveDrain, rejectDrain) => {
              // E01：背压等待必须可被断连/错误打断，不能在客户端消失后永久挂起。
              if (aborted || res.destroyed || res.writableEnded) {
                rejectDrain(new Error('导出客户端已断开'));
                return;
              }
              const cleanup = (): void => {
                res.off('drain', onDrain);
                res.off('close', onClose);
                res.off('error', onError);
              };
              const onDrain = (): void => { cleanup(); resolveDrain(); };
              const onClose = (): void => { cleanup(); rejectDrain(new Error('导出客户端已断开')); };
              const onError = (err: Error): void => { cleanup(); rejectDrain(err); };
              res.on('drain', onDrain);
              res.on('close', onClose);
              res.on('error', onError);
            }),
            yieldToEventLoop: () => new Promise<void>((resolve) => setImmediate(resolve)),
            isAborted: () => aborted || res.writableEnded || res.destroyed,
          });
          req.off('aborted', onClose);
          res.off('close', onClose);
          res.addTrailers({
            'x-umcm-export-complete': '1',
            'x-umcm-export-count': String(result.rows),
          });
          res.end();
        } catch (err) {
          // 失败绝不产生「看起来完整」的产物：销毁响应，客户端只能看到被截断的流且没有完成 trailer。
          req.off('aborted', onClose);
          res.off('close', onClose);
          deps.logger.log('error', 'export_failed', {
            reason: err instanceof Error ? err.message : String(err),
          });
          res.destroy(err instanceof Error ? err : new Error(String(err)));
        }
        return;
      }

      if (method === 'GET' && path === '/v1/admin/ops') {
        ok(
          res,
          buildOpsSummary(
            deps.db,
            deps.store,
            deps.blobs,
            deps.runtime,
            deps.logger,
            deps.ops ?? new OpsRecorder(),
            deps.settings ?? DEFAULT_RUNTIME_SETTINGS,
            {
              workerState: deps.scheduler?.workerState() ?? 'paused_no_model',
              wakeLockHeld: deps.wakeLockHeld ?? null,
            },
          ),
        );
        return;
      }

      if (method === 'POST' && path === '/v1/admin/stop') {
        const body = assertObject(await readJson(req, 16 * 1024), '请求体');
        if (body.instanceId !== deps.runtime.instanceId) {
          throw new UmcmError('OPERATION_CONFLICT', 'instanceId 不匹配，拒绝停止其他实例');
        }
        ok(res, { stopping: true, instanceId: deps.runtime.instanceId });
        setTimeout(() => deps.onStop(), 20);
        return;
      }

      throw new UmcmError('NOT_FOUND', '未知路由');
    };

    const record = (code: string | null): void => {
      deps.ops?.record({
        at: Date.now(),
        method,
        route: normalizeRoute(path),
        status: res.statusCode,
        latencyMs: Date.now() - started,
        code,
      });
    };

    handle().then(
      () => { decTask(); record(null); },
      (err: unknown) => {
      decTask();
      const code = err instanceof UmcmError ? err.code : 'INTERNAL';
      deps.logger.log(err instanceof UmcmError && err.status < 500 ? 'warn' : 'error', code, {
        method,
        route: path,
        latencyMs: Date.now() - started,
        detail: err instanceof UmcmError ? (err.detail ?? null) : 'unhandled',
      });
      if (!res.headersSent) fail(res, err);
      else res.end();
      record(code);
      },
    );
  });

  if (ownsReadDb) {
    server.on('close', () => {
      try {
        readDb.close();
      } catch {
        /* 已关闭 */
      }
    });
  }
  (server as UmcmHttpServer).umcmInFlight = () => activeTasks;
  (server as UmcmHttpServer).umcmConnections = () => connections;
  return server as UmcmHttpServer;
}

export const HTTP_LIMITS = LIMITS;
export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}
