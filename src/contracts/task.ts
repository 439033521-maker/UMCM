import { invalid } from './errors';
import {
  assertObject,
  optCursor,
  optInt,
  optString,
  optStringArray,
  rejectUnknown,
  reqEnum,
  reqId,
  reqString,
  strictBool,
} from './validate';

export const TASK_STATES = ['active', 'paused', 'done', 'cancelled'] as const;
export type TaskStateName = (typeof TASK_STATES)[number];

export const TASK_FIELD_KEYS = ['title', 'goal', 'state', 'progress', 'pending'] as const;
export type TaskFieldKey = (typeof TASK_FIELD_KEYS)[number];

export const PROJECT_STATUSES = ['active', 'archived'] as const;

export type TaskProgress = {
  confirmed: string[];
  uncertain: string[];
  remaining: string[];
  observedAtMs?: number;
  needsReview?: boolean;
};

export type TaskPending = {
  nextStep?: string;
  blocking?: string;
  needsObservation: boolean;
  unconfirmedAction?: string;
};

/**
 * S5-M1 M11：可选标量段的三态表达。
 * - 未提供 = 保持不变；
 * - 给出值 = 替换；
 * - 给出 `clear` 列表 = 显式清空该可选段（现有协议无法用 null/undefined 表达清空）。
 */
export const TASK_PROGRESS_CLEARABLE = ['observedAtMs', 'needsReview'] as const;
export const TASK_PENDING_CLEARABLE = ['nextStep', 'blocking', 'unconfirmedAction'] as const;

export type TaskPatch = {
  title?: string;
  goal?: string;
  state?: TaskStateName;
  progress?: Partial<TaskProgress> & { clear?: string[] };
  pending?: Partial<TaskPending> & { clear?: string[] };
};

/** §8.1 TaskCandidate：D3 提取结果中的任务变化，由 D6 验证。 */
export type TaskCandidate = {
  action: 'create' | 'update';
  projectId?: string;
  targetId?: string;
  expectedRevision?: number;
  patch: TaskPatch;
  sources: { eventId: number; quote: string; fieldKey: TaskFieldKey; segment?: TaskSegment }[];
};

export type TaskSegment =
  | 'whole'
  | 'confirmed' | 'uncertain' | 'remaining' | 'observedAtMs' | 'needsReview'
  | 'nextStep' | 'blocking' | 'needsObservation' | 'unconfirmedAction';

export type TaskEvidenceRef = { eventId: number; quote?: string; fieldKey: TaskFieldKey; segment?: TaskSegment };

const TASK_SEGMENTS: readonly TaskSegment[] = [
  'whole', 'confirmed', 'uncertain', 'remaining', 'observedAtMs', 'needsReview',
  'nextStep', 'blocking', 'needsObservation', 'unconfirmedAction',
];

/** U04：段必须属于字段；缺省保持旧协议兼容并表示 whole。 */
export function parseTaskSegment(fieldKey: TaskFieldKey, value: unknown): TaskSegment {
  if (value === undefined || value === null) return 'whole';
  if (typeof value !== 'string' || !(TASK_SEGMENTS as readonly string[]).includes(value)) throw invalid('evidenceRefs.segment 非法');
  const segment = value as TaskSegment;
  if (segment === 'whole') return segment;
  const allowed = fieldKey === 'progress'
    ? ['confirmed', 'uncertain', 'remaining', 'observedAtMs', 'needsReview']
    : fieldKey === 'pending'
      ? ['nextStep', 'blocking', 'needsObservation', 'unconfirmedAction']
      : [];
  if (!allowed.includes(segment)) throw invalid(`字段 ${fieldKey} 不接受 segment ${segment}`);
  return segment;
}

const PATCH_FIELDS = ['title', 'goal', 'state', 'progress', 'pending'] as const;

export function parseTaskPatch(v: unknown): TaskPatch {
  const o = assertObject(v, 'patch');
  rejectUnknown(o, PATCH_FIELDS, 'patch');
  const patch: TaskPatch = {};
  if (o.title !== undefined && o.title !== null) patch.title = reqString(o, 'title', 500);
  if (o.goal !== undefined && o.goal !== null) patch.goal = reqString(o, 'goal', 2000);
  if (o.state !== undefined && o.state !== null) patch.state = reqEnum(o, 'state', TASK_STATES);
  if (o.progress !== undefined && o.progress !== null) {
    const p = assertObject(o.progress, 'patch.progress');
    rejectUnknown(p, ['confirmed', 'uncertain', 'remaining', 'observedAtMs', 'needsReview', 'clear'], 'patch.progress');
    const progress: Partial<TaskProgress> & { clear?: string[] } = {};
    const confirmed = optStringArray(p, 'confirmed', 200, 500);
    if (confirmed !== undefined) progress.confirmed = confirmed;
    const uncertain = optStringArray(p, 'uncertain', 200, 500);
    if (uncertain !== undefined) progress.uncertain = uncertain;
    const remaining = optStringArray(p, 'remaining', 200, 500);
    if (remaining !== undefined) progress.remaining = remaining;
    const observedAtMs = optInt(p, 'observedAtMs');
    if (observedAtMs !== undefined) progress.observedAtMs = observedAtMs;
    if (p.needsReview !== undefined && p.needsReview !== null) progress.needsReview = strictBool(p.needsReview, 'patch.progress.needsReview');
    // S5-M1 M11：clear 只能列可清空的可选段；必需段（confirmed/uncertain/remaining）用空数组表达清空。
    if (p.clear !== undefined && p.clear !== null) {
      const clear = optStringArray(p, 'clear', 8, 40);
      if (clear !== undefined) {
        for (const seg of clear) {
          if (!(TASK_PROGRESS_CLEARABLE as readonly string[]).includes(seg)) throw invalid(`progress 不支持清空 ${seg}`);
        }
        progress.clear = clear;
      }
    }
    patch.progress = progress;
  }
  if (o.pending !== undefined && o.pending !== null) {
    const p = assertObject(o.pending, 'patch.pending');
    rejectUnknown(p, ['nextStep', 'blocking', 'needsObservation', 'unconfirmedAction', 'clear'], 'patch.pending');
    const pending: Partial<TaskPending> & { clear?: string[] } = {};
    const nextStep = optString(p, 'nextStep', 500);
    if (nextStep !== undefined) pending.nextStep = nextStep;
    const blocking = optString(p, 'blocking', 500);
    if (blocking !== undefined) pending.blocking = blocking;
    if (p.needsObservation !== undefined && p.needsObservation !== null) {
      pending.needsObservation = strictBool(p.needsObservation, 'patch.pending.needsObservation');
    }
    const unconfirmedAction = optString(p, 'unconfirmedAction', 500);
    if (unconfirmedAction !== undefined) pending.unconfirmedAction = unconfirmedAction;
    if (p.clear !== undefined && p.clear !== null) {
      const clear = optStringArray(p, 'clear', 8, 40);
      if (clear !== undefined) {
        for (const seg of clear) {
          if (!(TASK_PENDING_CLEARABLE as readonly string[]).includes(seg)) throw invalid(`pending 不支持清空 ${seg}`);
        }
        pending.clear = clear;
      }
    }
    patch.pending = pending;
  }
  if (Object.keys(patch).length === 0) throw invalid('patch 至少需要一个字段');
  return patch;
}

/**
 * HF21-03 任务/项目名称绑定的内部事务断言条件（bindingCondition）。
 * 由可信 Adapter 在核验当轮真人授权（完整标题/项目名或别名/精确
 * 稳定 ID 在完整可见列表中唯一）后构造，不入模型 tool schema，
 * 模型 args 透传一律在 Adapter 未知字段拒绝。它是已认证 Adapter
 * 的控制声明，不是密码学证明；Core 在原写事务内以与 Adapter 读
 * 完全相同的候选谓词（全可见列表含 done/archived、同一 slot
 * normalization、title / name+aliases、同 ID 去重）重算候选集合，
 * 必须仍唯一且等于 targetId，否则零写拒绝。exact_id 为真人亲自
 * 提供完整稳定 ID 的独立快路径（slot 必须逐字等于 targetId），
 * 不依赖名称唯一性，也不得由名称解析结果偷换 mode。
 * version 未知一律拒绝，不降级执行。
 */
export const TASK_PROJECT_BINDING_MODES = ['exact_id', 'title', 'project_name_or_alias'] as const;
export type TaskProjectBindingMode = (typeof TASK_PROJECT_BINDING_MODES)[number];

export type TaskProjectBindingCondition = {
  version: 1;
  mode: TaskProjectBindingMode;
  /** 真人原始对象槽（完整标题/项目名或别名/完整稳定 ID）。 */
  slot: string;
  /** Adapter 读时唯一选定的目标 ID；Core 事务内复核仍为唯一候选。 */
  targetId: string;
  /** 真人槽的范围提示（只记录授权语境，不收窄全可见候选集合）。 */
  scopeHint: 'global' | 'project' | 'conversation' | null;
  /** 可信 caller 来源，必须与请求 sourceId 一致。 */
  callerSourceId: string;
  /** 任务：读时 revision，必须与请求 expectedRevision 一致。 */
  expectedRevision?: number;
  /** 读时目标前态（任务 state / 项目 status），事务内须仍一致。 */
  expectedStatus: string;
  /** 项目绑定必填且须与请求 conversation 一致；任务可选（当前会话）。 */
  conversation?: { sourceId: string; conversationId: string };
  /** Adapter 核验时所见 Core 恢复代次（已知时携带，事务内须一致）。 */
  restoreEpoch?: string;
};

const BINDING_CONDITION_FIELDS = [
  'version', 'mode', 'slot', 'targetId', 'scopeHint', 'callerSourceId',
  'expectedRevision', 'expectedStatus', 'conversation', 'restoreEpoch',
] as const;

/** 严格解析 bindingCondition：未知版本/字段/枚举/类型/超长/动作组合非法一律拒绝。 */
export function parseTaskProjectBindingCondition(
  raw: unknown,
  kind: 'task' | 'project',
): TaskProjectBindingCondition {
  const b = assertObject(raw, 'bindingCondition');
  rejectUnknown(b, BINDING_CONDITION_FIELDS, 'bindingCondition');
  if (b.version !== 1) {
    throw invalid('bindingCondition.version 未知（仅支持 1，不降级执行）', 'binding_condition_version_unsupported');
  }
  const mode = reqEnum(b, 'mode', TASK_PROJECT_BINDING_MODES);
  if (kind === 'task' && mode === 'project_name_or_alias') {
    throw invalid('bindingCondition.mode project_name_or_alias 不适用于任务更新');
  }
  if (kind === 'project' && mode === 'title') {
    throw invalid('bindingCondition.mode title 不适用于项目绑定');
  }
  const slot = reqString(b, 'slot', 512);
  if (slot.trim().length === 0) throw invalid('bindingCondition.slot 修剪后为空');
  const targetId = reqId(b, 'targetId', 256);
  if (mode === 'exact_id' && slot !== targetId) {
    throw invalid('bindingCondition exact_id 的 slot 必须逐字等于 targetId');
  }
  let scopeHint: TaskProjectBindingCondition['scopeHint'] = null;
  if (b.scopeHint !== undefined && b.scopeHint !== null) {
    scopeHint = reqEnum(b, 'scopeHint', ['global', 'project', 'conversation'] as const);
  }
  const out: TaskProjectBindingCondition = {
    version: 1,
    mode,
    slot,
    targetId,
    scopeHint,
    callerSourceId: reqId(b, 'callerSourceId', 512),
    expectedStatus: kind === 'task'
      ? reqEnum(b, 'expectedStatus', TASK_STATES)
      : reqEnum(b, 'expectedStatus', PROJECT_STATUSES),
  };
  if (kind === 'task') {
    const revision = optInt(b, 'expectedRevision');
    if (revision === undefined || revision < 1) {
      throw invalid('bindingCondition.expectedRevision 任务绑定必填且为正整数');
    }
    out.expectedRevision = revision;
  } else if (b.expectedRevision !== undefined && b.expectedRevision !== null) {
    throw invalid('bindingCondition.expectedRevision 不适用于项目绑定');
  }
  if (b.conversation !== undefined && b.conversation !== null) {
    const c = assertObject(b.conversation, 'bindingCondition.conversation');
    rejectUnknown(c, ['sourceId', 'conversationId'], 'bindingCondition.conversation');
    out.conversation = {
      sourceId: reqId(c, 'sourceId', 512),
      conversationId: reqId(c, 'conversationId', 512),
    };
  } else if (kind === 'project') {
    throw invalid('bindingCondition.conversation 项目绑定必填');
  }
  if (b.restoreEpoch !== undefined && b.restoreEpoch !== null) {
    if (typeof b.restoreEpoch !== 'string' || b.restoreEpoch.length === 0 || b.restoreEpoch.length > 128) {
      throw invalid('bindingCondition.restoreEpoch 必须是非空字符串（≤128）');
    }
    out.restoreEpoch = b.restoreEpoch;
  }
  return out;
}

const TASK_FIELDS = [
  'operationId', 'sourceId', 'action', 'taskId', 'projectId', 'expectedRevision', 'patch',
  'evidenceRefs', 'restoreEpoch', 'userAuthorized', 'lastConversation', 'bindingCondition',
] as const;

export type TaskWriteRequest = {
  operationId: string;
  sourceId: string;
  action: 'create' | 'update';
  taskId?: string;
  projectId?: string;
  expectedRevision?: number;
  patch: TaskPatch;
  evidenceRefs: TaskEvidenceRef[];
  /** A04：客户端解析 evidenceRefs 时所处的 Core 恢复代次；带事件证据的写入必须提供。 */
  restoreEpoch?: string;
  userAuthorized: boolean;
  lastConversation?: { sourceId: string; conversationId: string };
  /** HF21-03 内部名称绑定断言（仅 update；非模型可见，见上）。 */
  bindingCondition?: TaskProjectBindingCondition;
};

export function parseTaskEvidenceRefs(v: unknown): TaskEvidenceRef[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw invalid('evidenceRefs 必须是数组');
  if (v.length > 64) throw invalid('evidenceRefs 超过 64 项上限');
  return v.map((item) => {
    const o = assertObject(item, 'evidenceRefs');
    rejectUnknown(o, ['eventId', 'quote', 'fieldKey', 'segment'], 'evidenceRefs');
    const eventId = optInt(o, 'eventId');
    if (eventId === undefined || eventId < 1) throw invalid('evidenceRefs.eventId 必须是非负整数');
    const quote = optString(o, 'quote', 2000);
    const fieldKey = reqEnum(o, 'fieldKey', TASK_FIELD_KEYS);
    const segment = parseTaskSegment(fieldKey, o.segment);
    return quote === undefined ? { eventId, fieldKey, segment } : { eventId, quote, fieldKey, segment };
  });
}

export function parseTaskWriteRequest(raw: unknown): TaskWriteRequest {
  const obj = assertObject(raw, '请求体');
  rejectUnknown(obj, TASK_FIELDS, 'tasks');
  const action = reqEnum(obj, 'action', ['create', 'update'] as const);
  const req: TaskWriteRequest = {
    operationId: reqId(obj, 'operationId', 256),
    sourceId: reqId(obj, 'sourceId', 512),
    action,
    patch: parseTaskPatch(obj.patch),
    evidenceRefs: parseTaskEvidenceRefs(obj.evidenceRefs),
    userAuthorized: strictBool(obj.userAuthorized, 'userAuthorized'),
  };
  if (obj.taskId !== undefined && obj.taskId !== null) req.taskId = reqId(obj, 'taskId', 256);
  if (obj.projectId !== undefined && obj.projectId !== null) req.projectId = reqId(obj, 'projectId', 256);
  if (obj.expectedRevision !== undefined && obj.expectedRevision !== null) {
    const r = optInt(obj, 'expectedRevision');
    if (r === undefined || r < 1) throw invalid('expectedRevision 必须是正整数');
    req.expectedRevision = r;
  }
  if (obj.restoreEpoch !== undefined && obj.restoreEpoch !== null) {
    if (typeof obj.restoreEpoch !== 'string' || obj.restoreEpoch.length === 0 || obj.restoreEpoch.length > 128) {
      throw invalid('restoreEpoch 必须是非空字符串（≤128）');
    }
    req.restoreEpoch = obj.restoreEpoch;
  }
  if (obj.lastConversation !== undefined && obj.lastConversation !== null) {
    const c = assertObject(obj.lastConversation, 'lastConversation');
    rejectUnknown(c, ['sourceId', 'conversationId'], 'lastConversation');
    req.lastConversation = { sourceId: reqId(c, 'sourceId', 512), conversationId: reqId(c, 'conversationId', 512) };
  }
  if (obj.bindingCondition !== undefined && obj.bindingCondition !== null) {
    if (action !== 'update') throw invalid('bindingCondition 仅适用于任务 update');
    req.bindingCondition = parseTaskProjectBindingCondition(obj.bindingCondition, 'task');
  }
  if (action === 'create') {
    if (req.patch.title === undefined || req.patch.goal === undefined) throw invalid('create 必填 patch.title 与 patch.goal');
  } else {
    if (req.taskId === undefined) throw invalid('update 必填 taskId');
    if (req.expectedRevision === undefined) throw invalid('update 必填 expectedRevision');
  }
  return req;
}

const PROJECT_FIELDS = ['operationId', 'sourceId', 'action', 'name', 'projectId', 'aliases', 'conversation', 'userAuthorized', 'bindingCondition'] as const;

export type ProjectWriteRequest = {
  operationId: string;
  sourceId: string;
  action: 'create' | 'update' | 'bind' | 'archive';
  name?: string;
  projectId?: string;
  aliases?: string[];
  conversation?: { sourceId: string; conversationId: string };
  /** 仅 bind 使用：适配器声明已取得真实用户授权；create/update/archive 不接受该字段。 */
  userAuthorized?: boolean;
  /** HF21-03 内部名称绑定断言（仅 bind；非模型可见，见上）。 */
  bindingCondition?: TaskProjectBindingCondition;
};

export function parseProjectWriteRequest(raw: unknown): ProjectWriteRequest {
  const obj = assertObject(raw, '请求体');
  rejectUnknown(obj, PROJECT_FIELDS, 'projects');
  const action = reqEnum(obj, 'action', ['create', 'update', 'bind', 'archive'] as const);
  const req: ProjectWriteRequest = {
    operationId: reqId(obj, 'operationId', 256),
    sourceId: reqId(obj, 'sourceId', 512),
    action,
  };
  if (obj.name !== undefined && obj.name !== null) req.name = reqString(obj, 'name', 256);
  if (obj.projectId !== undefined && obj.projectId !== null) req.projectId = reqId(obj, 'projectId', 256);
  const aliases = optStringArray(obj, 'aliases', 32, 256);
  if (aliases !== undefined) req.aliases = aliases;
  if (obj.conversation !== undefined && obj.conversation !== null) {
    const c = assertObject(obj.conversation, 'conversation');
    rejectUnknown(c, ['sourceId', 'conversationId'], 'conversation');
    req.conversation = { sourceId: reqId(c, 'sourceId', 512), conversationId: reqId(c, 'conversationId', 512) };
  }
  if (obj.userAuthorized !== undefined && obj.userAuthorized !== null) {
    if (action !== 'bind') throw invalid('userAuthorized 仅适用于 bind');
    req.userAuthorized = strictBool(obj.userAuthorized, 'userAuthorized');
  }
  if (obj.bindingCondition !== undefined && obj.bindingCondition !== null) {
    if (action !== 'bind') throw invalid('bindingCondition 仅适用于项目 bind');
    req.bindingCondition = parseTaskProjectBindingCondition(obj.bindingCondition, 'project');
  }
  if (action === 'create') {
    if (req.name === undefined) throw invalid('create 必填 name');
  } else if (action === 'update') {
    if (req.projectId === undefined) throw invalid('update 必填 projectId');
    if (req.name === undefined && req.aliases === undefined) throw invalid('update 至少需要 name 或 aliases');
  } else if (action === 'archive') {
    if (req.projectId === undefined) throw invalid('archive 必填 projectId');
  } else {
    if (req.projectId === undefined) throw invalid('bind 必填 projectId');
    if (req.conversation === undefined) throw invalid('bind 必填 conversation');
  }
  return req;
}

export type TaskListQuery = { projectId?: string; state?: string; limit: number; cursor?: string };

export function parseTaskListQuery(params: URLSearchParams): TaskListQuery {
  for (const k of params.keys()) {
    if (!['projectId', 'state', 'limit', 'cursor'].includes(k)) throw invalid(`未知查询参数 ${k}`);
  }
  const q: TaskListQuery = { limit: 20 };
  const projectId = params.get('projectId');
  if (projectId !== null) q.projectId = projectId;
  const state = params.get('state');
  if (state !== null) {
    if (!(TASK_STATES as readonly string[]).includes(state)) throw invalid('state 非法');
    q.state = state;
  }
  const limit = params.get('limit');
  if (limit !== null) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > 100) throw invalid('limit 必须在 1..100 之间');
    q.limit = n;
  }
  const cursor = optCursor(params.get('cursor'), 'cursor');
  if (cursor !== undefined) q.cursor = cursor;
  return q;
}

export type ProjectListQuery = { status?: string; limit: number; cursor?: string };

export function parseProjectListQuery(params: URLSearchParams): ProjectListQuery {
  for (const k of params.keys()) {
    if (!['status', 'limit', 'cursor'].includes(k)) throw invalid(`未知查询参数 ${k}`);
  }
  const q: ProjectListQuery = { limit: 20 };
  const status = params.get('status');
  if (status !== null) {
    if (!(PROJECT_STATUSES as readonly string[]).includes(status)) throw invalid('status 非法');
    q.status = status;
  }
  const limit = params.get('limit');
  if (limit !== null) {
    const n = Number(limit);
    if (!Number.isInteger(n) || n < 1 || n > 100) throw invalid('limit 必须在 1..100 之间');
    q.limit = n;
  }
  const cursor = optCursor(params.get('cursor'), 'cursor');
  if (cursor !== undefined) q.cursor = cursor;
  return q;
}
