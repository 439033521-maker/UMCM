import { DbAdapter } from './db';
import { Store } from './store';
import { suppressionReason } from './controls';

/**
 * F06：显式原件查阅的可信授权。
 *
 * H03 修正：客户端提交的事件引用不构成授权（普通 Adapter 可以先灌入一条真人事件再读取原文）。
 * 本模块的旧校验已整体废弃，显式原件权限改由 core/grants.ts 的授权凭证决定。
 * 保留类型与函数仅用于向后兼容解析；调用方不得再用它授予权限。
 *
 *
 * 客户端布尔值只表达「用途」，不表达「授权」。adapter 不得仅凭 true 把普通模型查询
 * 提升为显式原件权限；必须同时给出可核验的授权依据：授权来源、当前会话与授权事件。
 *
 * Core 校验（全部满足才授予）：
 * 1. 授权来源必须等于调用者来源（adapter 不得冒用其他来源的授权）；
 * 2. 授权事件按完整复合身份精确命中，且为当前版本；
 * 3. 授权事件必须是可见的真人事件（不得由工具/合成/暂存事件授权）；
 * 4. 授权事件本身不得受遗忘控制或撤销约束；
 * 5. 授权事件必须是该会话中最新的一条真人可见事件（当前轮授权）。
 */
export type ExplicitOriginalAuthorization = {
  sourceId: string;
  conversationId: string;
  eventKey: string;
};

export type AuthorizationCheck = { ok: true; eventId: number } | { ok: false; reason: string };

/** @deprecated H03：不得再用于授予显式原件权限；保留仅供历史解析兼容。 */
export function verifyExplicitOriginalAuthorization(
  db: DbAdapter,
  store: Store,
  callerSourceId: string,
  auth: ExplicitOriginalAuthorization,
): AuthorizationCheck {
  void db;
  void store;
  void callerSourceId;
  void auth;
  return { ok: false, reason: 'explicit_authorization_not_supported' };
}
