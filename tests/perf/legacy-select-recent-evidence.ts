/**
 * S5-M2 T17：S5-M1.1-Final 基线 selectRecentEvidence() 的逐字快照，仅用于 A/B 等价性与性能对照。
 * 本文件不参与运行时与交付路径（tests/perf 仅供评测脚本引用）。
 * 来源：UMCM_S5_交付包.zip 内 app/src/core/retrieve.ts（基线 SHA-256 见交付清单）。
 */
import type { DbAdapter } from '../../src/core/db';
import type { Store } from '../../src/core/store';
import { prepareControls, isSuppressedPrepared } from '../../src/core/controls';
import { REVOKED_MARK } from '../../src/core/revoke';
import { tokenize } from '../../src/core/tokenize';
import type { RecentEvidence, RecentEvidenceResult } from '../../src/core/retrieve';

export function selectRecentEvidenceLegacy(
  db: DbAdapter,
  store: Store,
  opts: {
    /** 当前会话身份：当前会话自身的近期未整理证据始终可作为候选。 */
    sourceId: string;
    conversationId: string;
    /**
     * A16：跨会话/跨宿主的唯一关联依据是「明确项目关联」。
     * 未绑定项目时不得因为同一 source、更新时间较新或存在 pending 就扩大作用域。
     */
    projectId?: string;
    maxItems: number;
    maxChars: number;
    /** A16：跨会话项的确定性词法相关性排序依据（不做语义判断）。 */
    focusText?: string;
  },
): RecentEvidenceResult {
  const where = [
    'e.is_current=1',
    "e.phase!='staging'",
    "e.actor IN ('human','assistant')",
    '(e.extract_error IS NULL OR e.extract_error NOT LIKE ?)',
    'e.text IS NOT NULL',
    "e.text!=''",
    // 块上标注「未整理成长期记忆」，因此只允许确实尚未整理（待提取/提取中）的事件进入
    "e.extract_status IN ('pending','running')",
  ];
  const params: (string | number)[] = [`${REVOKED_MARK}%`];
  // A16：作用域 = 当前会话自身 ∪（项目已知时）明确绑定同一项目的会话。
  // 同一 source 不构成关联；其他项目、无项目会话一律不进入。
  const scopeClause =
    opts.projectId !== undefined
      ? '((e.source_id=? AND e.conversation_id=?) OR c.project_id=?)'
      : '(e.source_id=? AND e.conversation_id=?)';
  const scopeParams: (string | number)[] =
    opts.projectId !== undefined
      ? [opts.sourceId, opts.conversationId, opts.projectId]
      : [opts.sourceId, opts.conversationId];
  where.push(scopeClause);
  params.push(...scopeParams);

  type EvidenceRow = {
    id: number;
    source_id: string;
    conversation_id: string;
    event_key: string;
    actor: string;
    occurred_ms: number | null;
    received_ms: number;
    native_seq: number | null;
    extract_error: string | null;
    text: string;
  };
  type ScoredRow = { row: EvidenceRow; own: number; score: number; recency: number; rank: number };
  type GroupRow = { source_id: string; conversation_id: string; n: number; nonnull: number; distinct_n: number };
  const BATCH_SIZE = 256;
  const GROUP_BATCH_SIZE = 32;
  const prepared = prepareControls(db, store);
  const focus = new Set(tokenize(opts.focusText ?? ''));
  const scoreOf = (text: string): number => {
    if (focus.size === 0) return 0;
    let n = 0;
    for (const token of new Set(tokenize(text))) if (focus.has(token)) n += 1;
    return n;
  };
  const compare = (a: ScoredRow, b: ScoredRow): number =>
    a.own !== b.own ? b.own - a.own
      : a.score !== b.score ? b.score - a.score
        : a.recency !== b.recency ? b.recency - a.recency
          : a.rank !== b.rank ? b.rank - a.rank
            : a.row.id !== b.row.id ? a.row.id - b.row.id : 0;

  // R10：先按会话组做有界 keyset 分页，再在组内按可信顺序分批读取。
  // 应用层只保留每组与全局的 top-K，不累计全部 pending 事件。
  const globalTop: ScoredRow[] = [];
  const nativeKnownByGroup = new Map<string, boolean>();
  let groupSource: string | null = null;
  let groupConversation: string | null = null;
  for (;;) {
    const groups: GroupRow[] = db.all<GroupRow>(
      `SELECT e.source_id, e.conversation_id, COUNT(*) n, COUNT(e.native_seq) nonnull, COUNT(DISTINCT e.native_seq) distinct_n
         FROM events e JOIN conversations c ON c.source_id=e.source_id AND c.native_id=e.conversation_id
        WHERE ${where.join(' AND ')}
          ${groupSource === null ? '' : 'AND (e.source_id>? OR (e.source_id=? AND e.conversation_id>?))'}
        GROUP BY e.source_id,e.conversation_id ORDER BY e.source_id ASC,e.conversation_id ASC LIMIT ?`,
      ...params,
      ...(groupSource === null ? [] : [groupSource, groupSource, groupConversation as string]),
      GROUP_BATCH_SIZE,
    );
    if (groups.length === 0) break;
    const lastGroup: GroupRow = groups[groups.length - 1]!;
    groupSource = lastGroup.source_id;
    groupConversation = lastGroup.conversation_id;
    for (const group of groups) {
      const nativeKnown = group.n > 0 && group.nonnull === group.n && group.distinct_n === group.n;
      nativeKnownByGroup.set(`${group.source_id}\u0000${group.conversation_id}`, nativeKnown);
      const orderBy = nativeKnown ? 'e.native_seq ASC,e.id ASC' : 'COALESCE(e.occurred_ms,e.received_ms) ASC,e.id ASC';
      const groupTop: ScoredRow[] = [];
      let recency = 0;
      let rank = 0;
      for (let offset = 0; ; offset += BATCH_SIZE) {
        const batch = db.all<EvidenceRow>(
          `SELECT e.id, e.source_id, e.conversation_id, e.event_key, e.actor, e.occurred_ms, e.received_ms,
                  e.native_seq, e.extract_error, e.text
             FROM events e JOIN conversations c ON c.source_id=e.source_id AND c.native_id=e.conversation_id
            WHERE ${where.join(' AND ')} AND e.source_id=? AND e.conversation_id=?
            ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
          ...params, group.source_id, group.conversation_id, BATCH_SIZE, offset,
        );
        if (batch.length === 0) break;
        for (const row of batch) {
          if (isSuppressedPrepared(prepared, row)) continue;
          const at = row.occurred_ms ?? row.received_ms;
          recency = Math.max(recency, at);
          const scored: ScoredRow = {
            row,
            own: row.source_id === opts.sourceId && row.conversation_id === opts.conversationId ? 1 : 0,
            score: scoreOf(row.text),
            recency: 0,
            rank,
          };
          rank += 1;
          groupTop.push(scored);
          groupTop.sort(compare);
          if (groupTop.length > opts.maxItems) groupTop.length = opts.maxItems;
        }
        if (batch.length < BATCH_SIZE) break;
      }
      for (const item of groupTop) item.recency = recency;
      groupTop.sort(compare);
      globalTop.push(...groupTop);
      globalTop.sort(compare);
      if (globalTop.length > opts.maxItems) globalTop.length = opts.maxItems;
    }
    if (groups.length < GROUP_BATCH_SIZE) break;
  }
  const selected = globalTop.map((item) => item.row);
  // 输出时同会话按共享可信顺序排列；会话组仍保持“当前会话优先、相关性、近期性”的确定性次序。
  const selectedGroups = new Map<string, EvidenceRow[]>();
  for (const row of selected) selectedGroups.set(`${row.source_id}\u0000${row.conversation_id}`, [...(selectedGroups.get(`${row.source_id}\u0000${row.conversation_id}`) ?? []), row]);
  const rows = [...selectedGroups.entries()]
    .map(([key, groupRows]) => {
      const nativeKnown = nativeKnownByGroup.get(key) === true;
      const ordered = [...groupRows].sort((a, b) => {
        if (nativeKnown) return (a.native_seq as number) - (b.native_seq as number) || a.id - b.id;
        const at = a.occurred_ms ?? a.received_ms;
        const bt = b.occurred_ms ?? b.received_ms;
        return at !== bt ? at - bt : a.id - b.id;
      });
      const first = groupRows[0]!;
      return { key, rows: ordered, own: first.source_id === opts.sourceId && first.conversation_id === opts.conversationId ? 1 : 0, score: Math.max(...groupRows.map((r) => scoreOf(r.text))), recency: Math.max(...groupRows.map((r) => r.occurred_ms ?? r.received_ms)) };
    })
    .sort((a, b) => a.own !== b.own ? b.own - a.own : a.score !== b.score ? b.score - a.score : a.recency !== b.recency ? b.recency - a.recency : a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .flatMap((group) => group.rows);
  // A16：待提取计数必须使用同一作用域，否则无关会话/项目的积压会触发本会话注入近期证据
  const pending = db.get<{ n: number }>(
    `SELECT COUNT(*) n FROM events e
     JOIN conversations c ON c.source_id=e.source_id AND c.native_id=e.conversation_id
     WHERE e.extract_status IN ('pending','running') AND ${scopeClause}`,
    ...scopeParams,
  );
  return {
    items: rows.map((r) => ({
      eventId: r.id,
      sourceId: r.source_id,
      conversationId: r.conversation_id,
      eventKey: r.event_key,
      actor: r.actor,
      occurredAtMs: r.occurred_ms,
      text: r.text.slice(0, opts.maxChars),
    })),
    extractionPending: (pending?.n ?? 0) > 0,
  };
}
