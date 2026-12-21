import { invalid } from './errors';
import {
  assertObject,
  optInt,
  optString,
  optStringArray,
  rejectUnknown,
  reqEnum,
  reqId,
  reqString,
} from './validate';

/** §7.1 ContextPlan 统一契约（本阶段只实现召回所需的基础契约，不做完整上下文治理）。 */
export type ContextRequest = {
  sourceId: string;
  conversationId: string;
  turnKey: string;
  requestKey: string;
  mode: 'tool' | 'dynamic';
  userText: string;
  projectId?: string;
  taskId?: string;
  maxExtraTokens: number;
  visibleMemoryIds?: string[];
  remainingTokens?: number;
  contextLimit?: number;
  /** R04：IANA 时区；省略时由 Core 按明确回退规则解析。 */
  timeZone?: string;
};

export type ContextBlock = { kind: 'task' | 'memory' | 'recent_evidence'; text: string; refs: string[] };

export type ContextPlan = {
  planId: string;
  memoryRevision: number;
  turnKey: string;
  requestKey: string;
  mode: 'tool' | 'dynamic';
  blocks: ContextBlock[];
  blockSha256: string;
  estimatedTokens: number;
  /** 'host' 仅在该来源登记 verified tokenizer 能力且本进程已注入宿主 tokenizer 时出现。 */
  tokenEstimate: 'estimated' | 'host';
  budget: number;
  coverage: 'complete_range' | 'partial' | 'unknown';
  projectId?: string;
  projectCandidates?: { projectId: string; name: string; reason: string }[];
  taskId?: string;
  /** R07：预算极端不足时仍保留的任务引用（不占注入预算）。 */
  taskRef?: string;
  /** R07：按需读取任务详情的明确提示（不占注入预算）。 */
  taskDetailHint?: string;
  continuation?: boolean;
  /** HF9-03：仅 tool mode 的相关治理元数据；不入 blocks/blockSha256/账本/覆盖统计。 */
  relatedMaintenance?: RelatedMaintenance;
};

/** HF9-03 相关治理提示元数据（工具回执层，非事实、非注入块）。 */
export type RelatedMaintenanceHit = { memoryId: string; revision: number };
export type RelatedMaintenanceItem = {
  identityId: string;
  scope: string; scopeId: string;
  topicKey: string; facetKey: string; granularity: string;
  state: string; identityState: string; stateReason: string | null;
  queueId: string; kind: string; queueState: 'awaiting_foreground';
  currentMemoryId: string | null; currentRevision: number | null;
  verifiedRevision: number | null;
  targetGeneration: number | null;
  changeGeneration: number; expectedGeneration: number;
  restoreEpoch: string;
  nextStep: string;
  relation: 'dependency' | 'topic';
  relatedMemoryIds: string[]; relatedCount: number;
  path: {
    detail: { tool: 'memory_observation'; action: 'detail'; identityId: string };
    evidence: {
      tool: 'memory_evidence'; targetEvidenceMode: 'linked_current'; evidenceScope: 'linked_only';
      targets: { memoryId: string; revision: number }[];
      note: string;
    };
    submit: {
      tool: 'memory_observation'; action: 'submit'; reverify: true;
      identityId: string; scope: string; scopeId: string;
      topicKey: string; facetKey: string; granularity: string;
      expectedGeneration: number; restoreEpoch: string;
    };
  };
  guidance: string;
};
export type ConsolidationHint = {
  kind: 'consider_consolidation';
  scope: string; scopeId: string;
  signal: { type: 'topic_hint' | 'query_fragment' | 'subject_token'; value: string };
  sourceMemoryIds: string[];
  sources: { memoryId: string; revision: number }[];
  independentSources: number;
  nextStep: 'assess_consolidation_value';
  path: {
    candidates: { tool: 'memory_observation'; action: 'candidates'; scope: string; scopeId: string; focusMemoryId: string };
    evidence: { tool: 'memory_evidence'; targetEvidenceMode: 'linked_current'; evidenceScope: 'linked_only'; targets: { memoryId: string; revision: number }[] };
    submit: { tool: 'memory_observation'; action: 'submit'; scope: string; scopeId: string };
  };
  guidance: string;
};
export type RelatedMaintenance = {
  items: RelatedMaintenanceItem[];
  total: number; returned: number; hasMore: boolean;
  coverage: 'related_only';
  supplementaryTruncated?: boolean;
  consolidationHint?: ConsolidationHint;
};
export type PlanFeedback = {
  sourceId: string;
  conversationId: string;
  mode: 'tool' | 'dynamic';
  planId: string;
  requestKey: string;
  status: 'applied' | 'unsupported' | 'skipped' | 'unverified' | 'tool_returned';
  observedBlockSha256?: string;
  observedAtMs?: number;
  reason?: string;
};

const REQUEST_FIELDS = [
  'sourceId', 'conversationId', 'turnKey', 'requestKey', 'mode', 'userText', 'projectId', 'taskId',
  'maxExtraTokens', 'visibleMemoryIds', 'remainingTokens', 'contextLimit', 'timeZone',
] as const;

export const DEFAULT_RECALL_BUDGET = 1200;
export const MAX_RECALL_BUDGET = 8000;

export function parseContextRequest(raw: unknown): ContextRequest {
  const obj = assertObject(raw, '请求体');
  rejectUnknown(obj, REQUEST_FIELDS, 'recall');
  const req: ContextRequest = {
    sourceId: reqId(obj, 'sourceId', 512),
    conversationId: reqId(obj, 'conversationId', 512),
    turnKey: reqId(obj, 'turnKey', 256),
    requestKey: reqId(obj, 'requestKey', 256),
    mode: reqEnum(obj, 'mode', ['tool', 'dynamic'] as const),
    userText: reqString(obj, 'userText', 8000),
    maxExtraTokens: DEFAULT_RECALL_BUDGET,
  };
  if (obj.projectId !== undefined && obj.projectId !== null) req.projectId = reqId(obj, 'projectId', 256);
  if (obj.taskId !== undefined && obj.taskId !== null) req.taskId = reqId(obj, 'taskId', 256);
  if (obj.maxExtraTokens !== undefined && obj.maxExtraTokens !== null) {
    const n = optInt(obj, 'maxExtraTokens');
    if (n === undefined || n < 0 || n > MAX_RECALL_BUDGET) throw invalid(`maxExtraTokens 必须在 0..${MAX_RECALL_BUDGET} 之间`);
    req.maxExtraTokens = n;
    (req as ContextRequest & { maxExtraTokensSpecified?: boolean }).maxExtraTokensSpecified = true;
  }
  const visible = optStringArray(obj, 'visibleMemoryIds', 64, 256);
  if (visible !== undefined) req.visibleMemoryIds = visible;
  const remaining = optInt(obj, 'remainingTokens');
  if (remaining !== undefined) {
    if (remaining < 0) throw invalid('remainingTokens 不能为负');
    req.remainingTokens = remaining;
  }
  const limit = optInt(obj, 'contextLimit');
  if (limit !== undefined) {
    if (limit < 1) throw invalid('contextLimit 必须为正整数');
    req.contextLimit = limit;
  }
  const timeZone = optString(obj, 'timeZone', 128);
  if (timeZone !== undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
    } catch {
      throw invalid('timeZone 不是有效的 IANA 时区');
    }
    req.timeZone = timeZone;
  }
  return req;
}

const FEEDBACK_FIELDS = [
  'sourceId', 'conversationId', 'mode', 'planId', 'requestKey', 'status',
  'observedBlockSha256', 'observedAtMs', 'reason',
] as const;

export function parsePlanFeedback(raw: unknown): PlanFeedback {
  const obj = assertObject(raw, '请求体');
  rejectUnknown(obj, FEEDBACK_FIELDS, 'context/feedback');
  const fb: PlanFeedback = {
    sourceId: reqId(obj, 'sourceId', 512),
    conversationId: reqId(obj, 'conversationId', 512),
    mode: reqEnum(obj, 'mode', ['tool', 'dynamic'] as const),
    planId: reqId(obj, 'planId', 256),
    requestKey: reqId(obj, 'requestKey', 256),
    status: reqEnum(obj, 'status', ['applied', 'unsupported', 'skipped', 'unverified', 'tool_returned'] as const),
  };
  const sha = optString(obj, 'observedBlockSha256', 128);
  if (sha !== undefined) fb.observedBlockSha256 = sha;
  const at = optInt(obj, 'observedAtMs');
  if (at !== undefined) fb.observedAtMs = at;
  const reason = optString(obj, 'reason', 256);
  if (reason !== undefined) fb.reason = reason;
  return fb;
}

const VALIDATE_FIELDS = ['sourceId', 'conversationId', 'mode', 'requestKey', 'planId', 'memoryRevision'] as const;

export type PlanValidateRequest = {
  sourceId: string;
  conversationId: string;
  mode: 'tool' | 'dynamic';
  requestKey: string;
  planId: string;
  memoryRevision: number;
};

export function parsePlanValidateRequest(raw: unknown): PlanValidateRequest {
  const obj = assertObject(raw, '请求体');
  rejectUnknown(obj, VALIDATE_FIELDS, 'context/validate');
  const rev = optInt(obj, 'memoryRevision');
  if (rev === undefined || rev < 1) throw invalid('memoryRevision 必须是正整数');
  return {
    sourceId: reqId(obj, 'sourceId', 512),
    conversationId: reqId(obj, 'conversationId', 512),
    mode: reqEnum(obj, 'mode', ['tool', 'dynamic'] as const),
    requestKey: reqId(obj, 'requestKey', 256),
    planId: reqId(obj, 'planId', 256),
    memoryRevision: rev,
  };
}
