import { DbAdapter } from './db';
import { Store, type EventRow } from './store';
import { suppressionReason } from './controls';

export type Principal = 'adapter' | 'owner' | 'internal';
export type AccessMode = 'auto_recall' | 'model_query' | 'explicit_original' | 'owner_audit' | 'maintenance';

export type AccessRequest = {
  principal: Principal;
  mode: AccessMode;
  includeTools?: boolean;
};

/** U02：客户端布尔值只能选择「显式原件」用途，不能提升为所有者管理权限。 */
export function resolveAccessMode(principal: Principal, requested?: { audit?: boolean; explicit?: boolean }): AccessMode {
  if (principal === 'owner') return requested?.audit === false ? 'explicit_original' : 'owner_audit';
  if (principal === 'internal') return requested?.audit === true ? 'owner_audit' : 'maintenance';
  return requested?.explicit === true ? 'explicit_original' : 'model_query';
}

export type EventDecision = { allowed: boolean; reason?: string; controlled?: boolean };

/**
 * U02/U03：事件访问与使用资格的权威判定。
 * - owner_audit/maintenance：所有者审计或内部维护可读取全部留存原件；
 * - explicit_original：仅当前版本、可见且非工具/合成/暂存；这是「所有者明确要求查阅仍留存的原件」，
 *   因此遗忘控制不阻断查阅（原件按契约保留），但结果必须标记 controlled，
 *   且受控事件一律不得作为当前事实的有效证据（由 evidence.ts 独立强制）。
 * - model_query/auto_recall：同 explicit_original，且工具正文必须显式 includeTools。
 */
export function decideEventAccess(
  db: DbAdapter,
  store: Store,
  event: Pick<EventRow, 'id' | 'text' | 'actor' | 'phase' | 'kind' | 'is_current' | 'extract_error'> & {
    occurred_ms?: number | null;
    received_ms?: number | null;
  },
  request: AccessRequest,
): EventDecision {
  if (request.mode === 'owner_audit' || request.mode === 'maintenance') return { allowed: true };
  if (event.is_current !== 1) return { allowed: false, reason: 'not_current' };
  if (event.phase === 'staging') return { allowed: false, reason: 'staging' };
  if (event.actor === 'host_synthetic') return { allowed: false, reason: 'host_synthetic' };
  if (event.actor === 'tool' || event.kind === 'tool_call' || event.kind === 'tool_result') {
    if (request.includeTools !== true) return { allowed: false, reason: 'tool_content' };
  }
  const suppression = suppressionReason(db, store, event);
  if (suppression !== null) {
    if (request.mode === 'explicit_original') return { allowed: true, controlled: true };
    return { allowed: false, reason: `controlled:${suppression.reason}` };
  }
  return { allowed: true };
}
