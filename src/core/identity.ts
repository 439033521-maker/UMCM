/**
 * U01：唯一规范化复合身份编码。
 * 数组 JSON 编码可避免分隔符碰撞，并保持 Unicode/空格原样可逆。
 *
 * E04：JSON 可解析不等于身份已规范化。`["src","conv"]` 与 `["src", "conv"]` 表达同一会话，
 * 但字符串不同。所有写入、检索、控制、迁移与恢复必须使用 canonicalConversationScopeId()
 * 把外部输入收敛到唯一规范表示；不得把未经规范化的原始字符串保存为第二个有效身份。
 */
export function conversationScopeId(sourceId: string, conversationId: string): string {
  return JSON.stringify([sourceId, conversationId]);
}

export function parseConversationScopeId(scopeId: string): { sourceId: string; conversationId: string } | null {
  try {
    const value: unknown = JSON.parse(scopeId);
    if (!Array.isArray(value) || value.length !== 2) return null;
    const [sourceId, conversationId] = value;
    if (typeof sourceId !== 'string' || typeof conversationId !== 'string') return null;
    if (sourceId.length === 0 || conversationId.length === 0) return null;
    return { sourceId, conversationId };
  } catch {
    return null;
  }
}

/**
 * E04：把任意合法会话身份输入收敛为唯一规范编码。
 * - 规范 JSON（无多余空白）→ 原样返回；
 * - 等价但非规范的 JSON（含空白、等价转义）→ 返回规范编码；
 * - 结构非法 → null（调用方必须拒绝，不得退化为「只要能解析就接受」）。
 */
export function canonicalConversationScopeId(scopeId: string): string | null {
  const parsed = parseConversationScopeId(scopeId);
  if (parsed === null) return null;
  return conversationScopeId(parsed.sourceId, parsed.conversationId);
}

/** 是否为规范编码（用于迁移与恢复时识别残留的非规范身份）。 */
export function isCanonicalConversationScopeId(scopeId: string): boolean {
  return canonicalConversationScopeId(scopeId) === scopeId;
}

/** 旧版 `${sourceId}:${conversationId}` 仅用于迁移匹配，绝不再用于新写入。 */
export function legacyConversationScopeId(sourceId: string, conversationId: string): string {
  return `${sourceId}:${conversationId}`;
}

/** §4.2 subjectKey 规范化与长度检查（identity 与 controls 共用，避免跨模块循环依赖）。 */
export const SUBJECT_KEY_MAX = 128;

export function normalizeSubjectKey(raw: string): string {
  const key = raw
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_')
    .replace(/[^a-z0-9_.\-\u3400-\u9fff\u3041-\u30ff]/g, '');
  if (key.length === 0) throw new Error('subjectKey 规范化后为空');
  if (key.length > SUBJECT_KEY_MAX) throw new Error(`subjectKey 超过 ${SUBJECT_KEY_MAX} 字符上限`);
  return key;
}
