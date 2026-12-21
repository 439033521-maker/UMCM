import { UmcmError } from '../contracts/errors';
import type { DbAdapter } from './db';
import { canonicalConversationScopeId, conversationScopeId } from './identity';

/**
 * HF10-02 统一 scope 读取授权（linked_target 与 relatedMaintenance 共用）。
 *
 * 合同（确定性、只读、每次快照最多一次会话/项目解析 SQL）：
 * - caller 只能由服务端可信边界构造：HTTP 以 sourceBindings 核验
 *   adapterSourceId 后才标 trusted 并携带宿主会话 conversationId；
 *   模型自报 sourceId/conversationId/projectId、查询范围参数、知道
 *   目标 ID/名称、事实命中本身都不是许可。trusted 缺失/false 时
 *   非 global 一律 fail closed（普通旧检索语义不受影响）。
 * - global：scopeId='*' 且策略 allowedScopes 包含 global（allowedScopes
 *   未传 = 策略不收紧，沿用 linked 旧口径）。global 普通资格
 *   （model_query/控制/observation 当前资格）仍由调用方逐行核验；
 *   global 不自动扩展为任何项目/会话或原始事件权限。无可信上下文的
 *   老请求允许普通合格 global 提示，不意味着 linked_current 可用。
 * - conversation：严格完整 sourceId+conversationId pair，且该会话在
 *   conversations 表有真实记录；单比 conversationId 不成立。
 * - project：当前真实 caller pair 已绑定同一个 active project
 *   （conversations.project_id + projects.status='active' 一次解析）；
 *   未绑定/另一项目/解绑/停用/未知项目一律不可读。既有 grant 的
 *   原件读取授权不复用为治理授权，owner_audit 不经此冒充普通治理。
 * - helper 只负责 scope 授权，不混入模型可见性、owner、原件读取或
 *   写操作授权；目标 revision/控制/资格仍由各调用方原逻辑核验。
 */
export type CallerScopeContext = {
  sourceId?: string | null;
  conversationId?: string | null;
  /** Adapter 构造 caller 时所处的恢复代次；HTTP 与当前代次核对后才可信。 */
  epoch?: string | null;
  /** 仅服务端核验（sourceBindings/owner 既有语义）后为 true。 */
  trusted?: boolean;
};

/**
 * HF14-01 唯一可信治理上下文：所有治理读/写入口（manage/receipt/
 * detail/evidence、observation candidates/detail/foreground/submit、
 * memory.update 明确控制）共用同一派生，不按工具复制判断。
 * - principal='owner'：ownerToken 既有管理合同，不冒充普通治理；
 * - principal='adapter'：caller 由 HTTP 以 sourceBindings 核验
 *   adapterSourceId 后构造（模型自报 sourceId/scopeId/agentId 不是
 *   caller）；无 caller/未绑定/异项目时非 global fail closed，
 *   global 合法旧接口与普通显式读保持；
 * - governance 未传（undefined）仅限服务端内部可信直调（Core 内部
 *   维护/测试夹具经正式接口建数据）；HTTP 入口恒构造并传入，
 *   旧 Adapter 无 callerContext 字段时传入无 caller 的 adapter 上下文。
 * 信任边界：持有 adapterToken 的受信本地 Adapter 与模型工具输入
 * 不是同等级；自报 conversationId 本身不构成外部攻击防护，
 * 可信性来自 token + 服务端 sourceBindings + 会话/项目真实记录。
 */
export type GovernanceContext = {
  principal: 'owner' | 'adapter';
  caller?: CallerScopeContext;
  allowedScopes?: readonly string[];
};

export type GovernanceAccess = {
  /** owner 或服务端内部可信直调。 */
  owner: boolean;
  access: CallerScopeAccess;
};

export function resolveGovernanceAccess(
  db: DbAdapter,
  governance: GovernanceContext | undefined,
): GovernanceAccess {
  if (governance === undefined || governance.principal === 'owner') {
    return {
      owner: true,
      access: resolveCallerScopeAccess(db, undefined, governance?.allowedScopes),
    };
  }
  return {
    owner: false,
    access: resolveCallerScopeAccess(db, governance.caller, governance.allowedScopes),
  };
}

/** 治理作用域判定：owner 全通；adapter 走 canReadScope（conversation 先规范化）。 */
export function canGovernScope(
  governance: GovernanceAccess,
  scope: string,
  scopeId: string,
): boolean {
  if (governance.owner) return true;
  const normalized = scope === 'conversation'
    ? (canonicalConversationScopeId(scopeId) ?? scopeId) : scopeId;
  return canReadScope(governance.access, scope, normalized);
}

/**
 * 治理 mutation/回执硬门禁：未绑定/异项目/缺身份整单 UNAUTHORIZED，
 * 调用方须在写事务内、任何副作用/凭证/revision 之前对全部目标调用。
 */
export function assertGovernScope(
  governance: GovernanceAccess,
  scope: string,
  scopeId: string,
  what = '治理操作',
): void {
  if (canGovernScope(governance, scope, scopeId)) return;
  throw new UmcmError('UNAUTHORIZED',
    `${what}需要当前会话真实绑定该作用域（scopedGovernanceV1）：未绑定/异项目/缺可信 caller 时非 global 治理已关闭；`
    + '请在绑定该项目的会话中重试，或由所有者执行。global 与普通显式读不受影响。',
    'scoped_governance_denied');
}

export type CallerScopeAccess = {
  /** null = 策略未收紧（linked 旧口径）；否则为允许的 scope 集合。 */
  allowedScopes: ReadonlySet<string> | null;
  /** 可信 pair 且会话记录存在时为规范 conversation scopeId，否则 null。 */
  conversationScopeId: string | null;
  /** 可信 pair 绑定的 active projectId，否则 null。 */
  projectId: string | null;
  hasTrustedPair: boolean;
};

export function resolveCallerScopeAccess(
  db: DbAdapter,
  caller: CallerScopeContext | undefined,
  allowedScopes?: readonly string[],
): CallerScopeAccess {
  const allowed = allowedScopes === undefined ? null : new Set(allowedScopes);
  const sourceId = typeof caller?.sourceId === 'string' && caller.sourceId.length > 0
    ? caller.sourceId : null;
  const conversationId = typeof caller?.conversationId === 'string' && caller.conversationId.length > 0
    ? caller.conversationId : null;
  if (caller?.trusted !== true || sourceId === null || conversationId === null) {
    return { allowedScopes: allowed, conversationScopeId: null, projectId: null, hasTrustedPair: false };
  }
  // 一次解析：真实会话记录 + active 项目绑定（不逐命中重复加载）。
  const bound = db.get<{ project_id: string | null; status: string | null }>(
    `SELECT c.project_id AS project_id, p.status AS status
     FROM conversations c LEFT JOIN projects p ON p.id=c.project_id
     WHERE c.source_id=? AND c.native_id=?`,
    sourceId, conversationId,
  );
  if (bound === undefined) {
    return { allowedScopes: allowed, conversationScopeId: null, projectId: null, hasTrustedPair: false };
  }
  return {
    allowedScopes: allowed,
    conversationScopeId: conversationScopeId(sourceId, conversationId),
    projectId: bound.project_id !== null && bound.status === 'active' ? bound.project_id : null,
    hasTrustedPair: true,
  };
}

export function canReadScope(
  access: CallerScopeAccess,
  scope: string,
  scopeId: string,
): boolean {
  if (access.allowedScopes !== null && !access.allowedScopes.has(scope)) return false;
  if (scope === 'global') return scopeId === '*';
  if (scope === 'conversation') {
    return access.conversationScopeId !== null && scopeId === access.conversationScopeId;
  }
  if (scope === 'project') {
    return access.projectId !== null && scopeId === access.projectId;
  }
  return false;
}
