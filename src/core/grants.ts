import { randomUUID } from 'node:crypto';
import { DbAdapter } from './db';
import { Store } from './store';
import { currentControlGeneration } from './controls';
import { UmcmError } from '../contracts/errors';
import { conversationScopeId } from './identity';

/**
 * H03：显式历史查阅授权凭证。
 *
 * 授权只能由可信入口签发（所有者管理入口 / 已配置的可信宿主入口）。
 * 客户端提交的 sourceId、conversationId、actor、布尔值、事件引用都只是「用途声明」，
 * 不构成授权；调用者身份来自服务端凭据绑定，授权范围来自本表。
 */

export const GRANT_OPERATIONS = ['history_search', 'history_read', 'original', 'context', 'attachments', 'memory_explicit'] as const;
export type GrantOperation = (typeof GRANT_OPERATIONS)[number];

export type GrantRow = {
  id: string;
  caller_principal: string;
  caller_source_id: string;
  target_source_id: string | null;
  target_conversation_id: string | null;
  target_event_id: number | null;
  operations_json: string;
  issued_by: string;
  issued_ms: number;
  expires_ms: number | null;
  revoked_ms: number | null;
  control_generation: number;
  note: string | null;
};

export type IssueGrantRequest = {
  callerPrincipal: 'adapter' | 'trusted_host';
  callerSourceId: string;
  targetSourceId?: string | null;
  targetConversationId?: string | null;
  targetEventId?: number | null;
  operations: GrantOperation[];
  issuedBy: 'owner' | 'trusted_host';
  expiresMs?: number | null;
  note?: string | null;
};

const ID_PATTERN = /^[A-Za-z0-9._:@-]{1,256}$/;

/** 需要目标范围的操作：缺少范围字段即等于隐式扩大查询范围，一律拒绝签发。 */
const SCOPE_REQUIRED_OPERATIONS: readonly GrantOperation[] = [
  'history_search',
  'history_read',
  'original',
  'context',
  'attachments',
  'memory_explicit',
];

/**
 * S5 收口：签发参数一致性校验。
 *
 * 校验目标事件真实存在、目标来源/会话/事件归属一致、ID 格式、操作与范围字段完整、
 * 有效期合法、调用方绑定合法。owner 管理入口与可信宿主签发入口共用本函数，
 * 不存在「缺少必要字段即退化为全范围」的路径。
 */
export function validateIssueGrantRequest(db: DbAdapter, req: IssueGrantRequest, nowMs: number): void {
  if (!Array.isArray(req.operations) || req.operations.length === 0) {
    throw new UmcmError('INVALID_INPUT', '授权至少需要一个操作');
  }
  for (const op of req.operations) {
    if (!(GRANT_OPERATIONS as readonly string[]).includes(op)) {
      throw new UmcmError('INVALID_INPUT', `未知授权操作 ${String(op)}`);
    }
  }
  if (req.callerPrincipal !== 'adapter' && req.callerPrincipal !== 'trusted_host') {
    throw new UmcmError('INVALID_INPUT', 'callerPrincipal 非法');
  }
  if (req.issuedBy !== 'owner' && req.issuedBy !== 'trusted_host') {
    throw new UmcmError('INVALID_INPUT', 'issuedBy 非法');
  }
  if (typeof req.callerSourceId !== 'string' || !ID_PATTERN.test(req.callerSourceId)) {
    throw new UmcmError('INVALID_INPUT', 'callerSourceId 非法');
  }
  for (const [name, value] of [
    ['targetSourceId', req.targetSourceId],
    ['targetConversationId', req.targetConversationId],
  ] as const) {
    if (value !== undefined && value !== null && (typeof value !== 'string' || !ID_PATTERN.test(value))) {
      throw new UmcmError('INVALID_INPUT', `${name} 非法`);
    }
  }
  if (req.targetEventId !== undefined && req.targetEventId !== null) {
    if (!Number.isSafeInteger(req.targetEventId) || req.targetEventId <= 0) {
      throw new UmcmError('INVALID_INPUT', 'targetEventId 非法');
    }
  }
  if (req.expiresMs !== undefined && req.expiresMs !== null) {
    if (!Number.isSafeInteger(req.expiresMs) || req.expiresMs <= nowMs) {
      throw new UmcmError('INVALID_INPUT', 'expiresMs 必须晚于签发时间');
    }
  }
  if (req.note !== undefined && req.note !== null && (typeof req.note !== 'string' || req.note.length > 512)) {
    throw new UmcmError('INVALID_INPUT', 'note 非法');
  }

  const targetSourceId = req.targetSourceId ?? null;
  const targetConversationId = req.targetConversationId ?? null;
  const targetEventId = req.targetEventId ?? null;

  // 范围字段完整性：任何需要范围的操作都必须同时限定来源与会话。
  const needsScope = req.operations.some((op) => SCOPE_REQUIRED_OPERATIONS.includes(op));
  if (needsScope && (targetSourceId === null || targetConversationId === null)) {
    throw new UmcmError('INVALID_INPUT', '授权必须同时限定 targetSourceId 与 targetConversationId');
  }
  if (targetConversationId !== null && targetSourceId === null) {
    throw new UmcmError('INVALID_INPUT', '限定会话时必须同时限定来源');
  }
  if (targetEventId !== null && (targetSourceId === null || targetConversationId === null)) {
    throw new UmcmError('INVALID_INPUT', '限定事件时必须同时限定来源与会话');
  }

  // 目标真实存在性与归属一致性。
  if (targetSourceId !== null) {
    const src = db.get<{ id: string }>('SELECT id FROM sources WHERE id=?', targetSourceId);
    if (src === undefined) throw new UmcmError('INVALID_INPUT', 'targetSourceId 不存在');
  }
  if (targetSourceId !== null && targetConversationId !== null) {
    const conv = db.get<{ source_id: string }>(
      'SELECT source_id FROM conversations WHERE source_id=? AND native_id=?',
      targetSourceId,
      targetConversationId,
    );
    if (conv === undefined) throw new UmcmError('INVALID_INPUT', '目标会话不存在或不属于目标来源');
  }
  if (targetEventId !== null) {
    const ev = db.get<{ id: number; source_id: string; conversation_id: string }>(
      'SELECT id,source_id,conversation_id FROM events WHERE id=?',
      targetEventId,
    );
    if (ev === undefined) throw new UmcmError('INVALID_INPUT', '目标事件不存在');
    if (ev.source_id !== targetSourceId || ev.conversation_id !== targetConversationId) {
      throw new UmcmError('INVALID_INPUT', '目标事件不属于目标来源或目标会话');
    }
  }
}

export function issueGrant(db: DbAdapter, store: Store, req: IssueGrantRequest, nowMs: number): GrantRow {
  validateIssueGrantRequest(db, req, nowMs);
  const id = randomUUID();
  const generation = currentControlGeneration(db, store);
  db.run(
    `INSERT INTO explicit_read_grants(
       id,caller_principal,caller_source_id,target_source_id,target_conversation_id,target_event_id,
       operations_json,issued_by,issued_ms,expires_ms,revoked_ms,control_generation,note)
     VALUES(?,?,?,?,?,?,?,?,?,?,NULL,?,?)`,
    id,
    req.callerPrincipal,
    req.callerSourceId,
    req.targetSourceId ?? null,
    req.targetConversationId ?? null,
    req.targetEventId ?? null,
    JSON.stringify(req.operations),
    req.issuedBy,
    nowMs,
    req.expiresMs ?? null,
    generation,
    req.note ?? null,
  );
  return getGrant(db, id) as GrantRow;
}

export function getGrant(db: DbAdapter, id: string): GrantRow | undefined {
  return db.get<GrantRow>('SELECT * FROM explicit_read_grants WHERE id=?', id);
}

export function listGrants(db: DbAdapter): GrantRow[] {
  return db.all<GrantRow>('SELECT * FROM explicit_read_grants ORDER BY issued_ms DESC, id ASC');
}

export function revokeGrant(db: DbAdapter, id: string, nowMs: number): boolean {
  const before = getGrant(db, id);
  if (before === undefined) return false;
  db.run('UPDATE explicit_read_grants SET revoked_ms=COALESCE(revoked_ms,?) WHERE id=?', nowMs, id);
  return true;
}

export type GrantTarget = {
  sourceId?: string;
  conversationId?: string;
  eventId?: number;
};

export type GrantCheck =
  | { ok: true; grant: GrantRow }
  | { ok: false; reason: string };

export function verifyGrant(
  db: DbAdapter,
  store: Store,
  params: {
    grantId: string;
    callerPrincipal: 'adapter' | 'trusted_host';
    callerSourceId: string | null;
    operation: GrantOperation;
    target?: GrantTarget;
    nowMs: number;
  },
): GrantCheck {
  const grant = getGrant(db, params.grantId);
  if (grant === undefined) return { ok: false, reason: 'grant_not_found' };
  if (grant.revoked_ms !== null) return { ok: false, reason: 'grant_revoked' };
  if (grant.expires_ms !== null && grant.expires_ms <= params.nowMs) return { ok: false, reason: 'grant_expired' };
  if (grant.caller_principal !== params.callerPrincipal) return { ok: false, reason: 'grant_principal_mismatch' };
  // 调用者身份必须来自服务端凭据绑定；未绑定即视为无授权。
  if (params.callerSourceId === null) return { ok: false, reason: 'caller_source_unbound' };
  if (grant.caller_source_id !== params.callerSourceId) return { ok: false, reason: 'grant_caller_mismatch' };
  let operations: string[] = [];
  try {
    const parsed: unknown = JSON.parse(grant.operations_json);
    if (Array.isArray(parsed)) operations = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    operations = [];
  }
  if (!operations.includes(params.operation)) return { ok: false, reason: 'grant_operation_not_allowed' };
  const target = params.target ?? {};
  if (grant.target_source_id !== null && target.sourceId !== undefined && target.sourceId !== grant.target_source_id) {
    return { ok: false, reason: 'grant_scope_mismatch' };
  }
  if (
    grant.target_conversation_id !== null &&
    target.conversationId !== undefined &&
    target.conversationId !== grant.target_conversation_id
  ) {
    return { ok: false, reason: 'grant_scope_mismatch' };
  }
  if (grant.target_event_id !== null && target.eventId !== undefined && target.eventId !== grant.target_event_id) {
    return { ok: false, reason: 'grant_scope_mismatch' };
  }
  // 控制生命周期发生变化（新建/释放遗忘控制）后，既有授权一律失效，必须重新签发。
  if (currentControlGeneration(db, store) > grant.control_generation) {
    return { ok: false, reason: 'grant_control_generation_changed' };
  }
  return { ok: true, grant };
}

/**
 * S5 收口：统一的凭证范围判定。
 *
 * 规则（对事件与记忆共用）：
 * - 凭证限定了来源/会话/事件时，被判定对象必须落在该范围内；
 * - 凭证限定了来源/会话而调用方未提供对应参数时，按凭证自动收敛（由调用入口负责）；
 * - 参数与凭证冲突由调用入口在查询前显式拒绝；
 * - 无法证明满足范围的对象一律不纳入结果。
 */
export type GrantScope = {
  sourceId: string | null;
  conversationId: string | null;
  eventId: number | null;
};

export function grantScopeOf(grant: GrantRow): GrantScope {
  return {
    sourceId: grant.target_source_id,
    conversationId: grant.target_conversation_id,
    eventId: grant.target_event_id,
  };
}

/** 事件是否落在凭证范围内（三段约束全部满足）。 */
export function eventWithinGrantScope(
  scope: GrantScope,
  event: { id: number; source_id: string; conversation_id: string },
): boolean {
  if (scope.sourceId !== null && event.source_id !== scope.sourceId) return false;
  if (scope.conversationId !== null && event.conversation_id !== scope.conversationId) return false;
  if (scope.eventId !== null && event.id !== scope.eventId) return false;
  return true;
}

/** 调用方提供的目标参数是否与凭证冲突；冲突返回原因，未冲突返回 null。 */
export function grantTargetConflict(scope: GrantScope, target: GrantTarget): string | null {
  if (scope.sourceId !== null && target.sourceId !== undefined && target.sourceId !== scope.sourceId) {
    return '查询来源超出授权凭证限定的来源';
  }
  if (
    scope.conversationId !== null &&
    target.conversationId !== undefined &&
    target.conversationId !== scope.conversationId
  ) {
    return '查询会话超出授权凭证限定的会话';
  }
  if (scope.eventId !== null && target.eventId !== undefined && target.eventId !== scope.eventId) {
    return '查询事件超出授权凭证限定的事件';
  }
  return null;
}

/**
 * S5 收口：记忆是否落在凭证范围内。
 *
 * 判定规则（保守，宁可少返回）：
 * 1. 记忆当前版本的全部关联证据事件（memory_sources + memory_evidence_members + basis_event_id）
 *    必须全部落在凭证范围内；只要有一条证据越界，即无法证明该记忆满足当前范围，不纳入结果；
 * 2. 没有任何关联证据的记忆无法证明范围，不纳入结果；
 * 3. 会话作用域的记忆，其 scope_id 必须等于凭证限定的会话身份。
 */
export function memoryEvidenceEventIds(
  db: DbAdapter,
  memory: { id: string; revision: number; basis_event_id?: number | null },
): number[] {
  const ids = new Set<number>();
  for (const row of db.all<{ event_id: number }>(
    'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?',
    memory.id,
    memory.revision,
  )) {
    ids.add(row.event_id);
  }
  for (const row of db.all<{ event_id: number }>(
    'SELECT event_id FROM memory_evidence_members WHERE memory_id=? AND revision=?',
    memory.id,
    memory.revision,
  )) {
    ids.add(row.event_id);
  }
  if (typeof memory.basis_event_id === 'number') ids.add(memory.basis_event_id);
  return [...ids].sort((a, b) => a - b);
}

export function memoryWithinGrantScope(
  db: DbAdapter,
  memory: { id: string; revision: number; scope: string; scope_id: string; basis_event_id?: number | null },
  scope: GrantScope,
): boolean {
  if (memory.scope === 'conversation' && scope.conversationId !== null) {
    if (scope.sourceId === null) return false;
    if (memory.scope_id !== conversationScopeId(scope.sourceId, scope.conversationId)) return false;
  }
  const eventIds = memoryEvidenceEventIds(db, memory);
  if (eventIds.length === 0) return false;
  for (const eventId of eventIds) {
    const ev = db.get<{ id: number; source_id: string; conversation_id: string }>(
      'SELECT id,source_id,conversation_id FROM events WHERE id=?',
      eventId,
    );
    if (ev === undefined) return false;
    if (!eventWithinGrantScope(scope, ev)) return false;
  }
  return true;
}
