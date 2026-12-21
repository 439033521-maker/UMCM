import { invalid } from './errors';
import { MEMORY_KINDS, MEMORY_SCOPES, MEMORY_TEXT_MAX, parseCallerContextInput, parseEvidenceRefs, parseFactClaim, type CallerContextInput, type FactClaim, type MemoryEvidenceRef, type MemoryKind, type MemoryScope } from './memory';
import { assertObject, optInt, optNullableInt, optString, optStringArray, rejectUnknown, reqEnum, reqId, reqString } from './validate';

/** M4.1 协作式记忆管理协议 v1（独立正式入口，与 memory/update 显式授权语义分离）。 */
export const COLLABORATIVE_PROTOCOL_VERSION = 1;
export const COLLABORATIVE_ACTIONS = ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'] as const;
export type CollaborativeAction = (typeof COLLABORATIVE_ACTIONS)[number];
export const COLLABORATIVE_MAX_OPERATIONS = 20;

export type CollaborativeOperation = {
  opId: string;
  action: CollaborativeAction;
  targetId?: string;
  expectedRevision?: number;
  kind?: MemoryKind;
  scope: MemoryScope;
  scopeId: string;
  subjectKey?: string;
  text?: string;
  keywords?: string[];
  evidenceRefs: MemoryEvidenceRef[];
  validFromMs?: number | null;
  validToMs?: number | null;
  reason: string;
  /** RB2-01 可选语义声明；缺省走既有路径。 */
  claim?: FactClaim;
};

export type CollaborativeBatch = {
  protocolVersion: number;
  batchId: string;
  sourceId: string;
  restoreEpoch?: string;
  operations: CollaborativeOperation[];
  /** HF14-01 内部治理 caller（见 CallerContextInput）；不入幂等哈希。 */
  callerContext?: CallerContextInput;
};

const BATCH_FIELDS = ['protocolVersion', 'batchId', 'sourceId', 'restoreEpoch', 'operations', 'callerContext'] as const;
const OP_FIELDS = ['opId', 'action', 'targetId', 'expectedRevision', 'kind', 'scope', 'scopeId', 'subjectKey', 'text', 'keywords', 'evidenceRefs', 'validFromMs', 'validToMs', 'reason', 'claim'] as const;

export function parseCollaborativeBatch(raw: unknown): CollaborativeBatch {
  const obj = assertObject(raw, '请求体');
  rejectUnknown(obj, BATCH_FIELDS, 'memory/manage');
  const protocolVersion = optInt(obj, 'protocolVersion');
  if (protocolVersion !== COLLABORATIVE_PROTOCOL_VERSION) {
    throw invalid(`protocolVersion 必须是 ${COLLABORATIVE_PROTOCOL_VERSION}`);
  }
  const batch: CollaborativeBatch = {
    protocolVersion,
    batchId: reqId(obj, 'batchId', 256),
    sourceId: reqId(obj, 'sourceId', 512),
    operations: [],
  };
  if (obj.restoreEpoch !== undefined && obj.restoreEpoch !== null) {
    if (typeof obj.restoreEpoch !== 'string' || obj.restoreEpoch.length === 0 || obj.restoreEpoch.length > 128) {
      throw invalid('restoreEpoch 必须是非空字符串（≤128）');
    }
    batch.restoreEpoch = obj.restoreEpoch;
  }
  const callerContext = parseCallerContextInput(obj.callerContext);
  if (callerContext !== undefined) batch.callerContext = callerContext;
  if (!Array.isArray(obj.operations) || obj.operations.length < 1 || obj.operations.length > COLLABORATIVE_MAX_OPERATIONS) {
    throw invalid(`operations 必须是 1..${COLLABORATIVE_MAX_OPERATIONS} 项数组`);
  }
  const seen = new Set<string>();
  batch.operations = obj.operations.map((item, idx) => {
    const o = assertObject(item, `operations[${idx}]`);
    rejectUnknown(o, OP_FIELDS, `operations[${idx}]`);
    const op: CollaborativeOperation = {
      opId: reqId(o, 'opId', 128),
      action: reqEnum(o, 'action', COLLABORATIVE_ACTIONS),
      scope: reqEnum(o, 'scope', MEMORY_SCOPES),
      scopeId: reqId(o, 'scopeId', 512),
      evidenceRefs: parseEvidenceRefs(o.evidenceRefs, `operations[${idx}].evidenceRefs`) ?? [],
      reason: reqString(o, 'reason', 256),
    };
    if (seen.has(op.opId)) throw invalid(`opId 重复：${op.opId}`);
    seen.add(op.opId);
    if (op.scope === 'global' && op.scopeId !== '*') throw invalid('global 作用域的 scopeId 必须是 *');
    if (op.scope !== 'global' && op.scopeId === '*') throw invalid('非 global 作用域的 scopeId 不能是 *');
    if (o.targetId !== undefined && o.targetId !== null) op.targetId = reqId(o, 'targetId', 256);
    if (o.expectedRevision !== undefined && o.expectedRevision !== null) {
      const r = optInt(o, 'expectedRevision');
      if (r === undefined || r < 1) throw invalid('expectedRevision 必须是正整数');
      op.expectedRevision = r;
    }
    if (o.kind !== undefined && o.kind !== null) op.kind = reqEnum(o, 'kind', MEMORY_KINDS);
    if (o.subjectKey !== undefined && o.subjectKey !== null) op.subjectKey = reqString(o, 'subjectKey', 256);
    if (o.text !== undefined && o.text !== null) {
      op.text = reqString(o, 'text', MEMORY_TEXT_MAX);
      if (op.text.trim().length === 0) throw invalid('text 不能为空');
    }
    const keywords = optStringArray(o, 'keywords', 32, 64);
    if (keywords !== undefined) op.keywords = keywords;
    const claim = parseFactClaim(o.claim, `operations[${idx}].claim`);
    if (claim !== undefined) op.claim = claim;
    const vf = optNullableInt(o, 'validFromMs');
    if (vf !== undefined) op.validFromMs = vf;
    const vt = optNullableInt(o, 'validToMs');
    if (vt !== undefined) op.validToMs = vt;
    if (op.validFromMs != null && op.validToMs != null && op.validFromMs >= op.validToMs) {
      throw invalid('validFromMs 必须早于 validToMs');
    }
    const needTarget = op.action === 'correct' || op.action === 'supersede' || op.action === 'attach_evidence' || op.action === 'retire';
    if (needTarget && (op.targetId === undefined || op.expectedRevision === undefined)) {
      throw invalid(`${op.action} 必填 targetId 与 expectedRevision`);
    }
    if ((op.action === 'create' || op.action === 'consolidate') && (op.kind === undefined || op.subjectKey === undefined || op.text === undefined)) {
      throw invalid(`${op.action} 必填 kind、subjectKey、text`);
    }
    if ((op.action === 'correct' || op.action === 'supersede') && op.text === undefined) {
      throw invalid(`${op.action} 必填 text`);
    }
    if (op.action !== 'retire' && op.evidenceRefs.length === 0) {
      throw invalid(`${op.action} 必填 evidenceRefs（协作写入必须有可核验证据）`);
    }
    return op;
  });
  return batch;
}

export type CollaborativePolicy = {
  enabled: boolean;
  scopes: MemoryScope[];
  operations: CollaborativeAction[];
};

export const DEFAULT_COLLABORATIVE_POLICY: CollaborativePolicy = {
  enabled: false,
  scopes: ['global', 'project', 'conversation'],
  operations: [...COLLABORATIVE_ACTIONS],
};

/**
 * HF10-01 服务端来源绑定（config.json 的 sourceBindings 段）。
 * adapterSourceId 是部署时由所有者写入的实际 Adapter sourceId（正常注册/
 * status 读回确认），不是模型/客户端可自报的身份；缺失=旧配置兼容分支
 * （旧功能照常、linked_current 有效能力明确不可用）。空白/非法值一律
 * 不构成绑定：解析时剔除并给出非敏感诊断码，绝不回显配置值、不阻启动。
 */
export type SourceBindings = { adapterSourceId?: string; hostSourceId?: string };

/** 合法绑定 ID：非空、无首尾空白、无控制字符、长度有界（与 HTTP sourceId 上限一致）。 */
export function isValidSourceBindingId(value: unknown): value is string {
  return typeof value === 'string'
    && value.length >= 1 && value.length <= 512
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value);
}

export function parseSourceBindings(raw: unknown): {
  bindings: SourceBindings | undefined;
  diagnostics: string[];
} {
  if (raw === undefined) return { bindings: undefined, diagnostics: [] };
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { bindings: undefined, diagnostics: ['source_bindings_not_object'] };
  }
  const o = raw as Record<string, unknown>;
  const diagnostics: string[] = [];
  const bindings: SourceBindings = {};
  for (const key of Object.keys(o)) {
    if (key !== 'adapterSourceId' && key !== 'hostSourceId') {
      diagnostics.push('source_bindings_unknown_key');
    }
  }
  for (const key of ['adapterSourceId', 'hostSourceId'] as const) {
    if (o[key] === undefined) continue;
    if (isValidSourceBindingId(o[key])) bindings[key] = o[key];
    else diagnostics.push(`${key === 'adapterSourceId' ? 'adapter' : 'host'}_source_id_invalid`);
  }
  return {
    bindings: Object.keys(bindings).length > 0 ? bindings : undefined,
    diagnostics,
  };
}

/** 所有者配置解析：非法字段一律收紧（默认拒绝），不静默放宽。 */
export function parseCollaborativePolicy(raw: unknown): CollaborativePolicy {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_COLLABORATIVE_POLICY };
  const o = raw as Record<string, unknown>;
  const enabled = o.enabled === true;
  const scopes = Array.isArray(o.scopes)
    ? (o.scopes.filter((s) => (MEMORY_SCOPES as readonly string[]).includes(s as string)) as MemoryScope[])
    : [...DEFAULT_COLLABORATIVE_POLICY.scopes];
  const operations = Array.isArray(o.operations)
    ? (o.operations.filter((s) => (COLLABORATIVE_ACTIONS as readonly string[]).includes(s as string)) as CollaborativeAction[])
    : [...DEFAULT_COLLABORATIVE_POLICY.operations];
  return { enabled, scopes, operations };
}
