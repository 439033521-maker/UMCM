import { createHash } from 'node:crypto';
import type { DbAdapter } from './db';

/**
 * S5-M2.1 D04/D05/L01–L03：版本关系、冲突身份与轻量来源血缘。
 *
 * 冲突身份是对称的：同一对版本无论登记顺序如何都得到同一个 conflict_key。
 * 版本关系必须指向真实存在的 memory_revisions 行（引用完整性由外键保证），
 * 且不允许自引用；派生与取代关系不允许成环。
 */

export const LINK_KINDS = [
  'revises', 'fact_change', 'user_correction', 'supersedes', 'earlier_history',
  'explicit_invalidation', 'evidence_supported_change', 'derived_from', 'duplicate_of', 'conflict_with',
] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

export const CONFLICT_KINDS = [
  'contradictory_fact', 'competing_value', 'scope_overlap', 'evidence_disagreement', 'stale_versus_new',
] as const;
export type ConflictKind = (typeof CONFLICT_KINDS)[number];

export const CONFLICT_STATUSES = ['open', 'resolved', 'dismissed', 'superseded'] as const;
export type ConflictStatus = (typeof CONFLICT_STATUSES)[number];

export const RESOLUTION_KINDS = [
  'kept_left', 'kept_right', 'new_version', 'both_historical', 'dismissed_unproven', 'superseded_by_time',
] as const;
export type ResolutionKind = (typeof RESOLUTION_KINDS)[number];

export const PROV_NODE_KINDS = [
  'event', 'memory_version', 'recall_plan', 'tool_return', 'assistant_turn', 'host_summary', 'derived_content', 'agent',
] as const;
export type ProvNodeKind = (typeof PROV_NODE_KINDS)[number];

export const PROV_RELATIONS = [
  'wasGeneratedBy', 'used', 'wasDerivedFrom', 'wasQuotedFrom', 'wasRevisionOf',
  'wasAttributedTo', 'wasInvalidatedBy', 'recalledInto',
] as const;
export type ProvRelation = (typeof PROV_RELATIONS)[number];

export type VersionRef = { memoryId: string; revision: number };

export function versionNodeId(ref: VersionRef): string {
  return `${ref.memoryId}#${ref.revision}`;
}

export function parseVersionNodeId(id: string): VersionRef | null {
  const idx = id.lastIndexOf('#');
  if (idx <= 0) return null;
  const revision = Number(id.slice(idx + 1));
  if (!Number.isSafeInteger(revision) || revision < 1) return null;
  return { memoryId: id.slice(0, idx), revision };
}

/* ------------------------------ 版本关系 ------------------------------ */

export type VersionLink = {
  from: VersionRef;
  to: VersionRef;
  linkKind: LinkKind;
  certainty: 'confirmed' | 'probable' | 'unknown';
  evidenceEventId: number | null;
  createdBy: string;
  createdMs: number;
  note: string | null;
};

type LinkRow = {
  from_memory_id: string; from_revision: number; to_memory_id: string; to_revision: number;
  link_kind: string; certainty: string; evidence_event_id: number | null;
  created_by: string; created_ms: number; note: string | null;
};

function toLink(r: LinkRow): VersionLink {
  return {
    from: { memoryId: r.from_memory_id, revision: r.from_revision },
    to: { memoryId: r.to_memory_id, revision: r.to_revision },
    linkKind: r.link_kind as LinkKind,
    certainty: r.certainty as VersionLink['certainty'],
    evidenceEventId: r.evidence_event_id,
    createdBy: r.created_by,
    createdMs: r.created_ms,
    note: r.note,
  };
}

const DIRECTED_KINDS = new Set<LinkKind>(['revises', 'supersedes', 'derived_from', 'fact_change', 'user_correction']);

/** 取代/派生类关系不允许成环：有向路径 to → from 已存在时拒绝。 */
function wouldCreateCycle(db: DbAdapter, from: VersionRef, to: VersionRef): boolean {
  const start = versionNodeId(to);
  const goal = versionNodeId(from);
  const seen = new Set<string>([start]);
  const queue: string[] = [start];
  while (queue.length > 0) {
    const node = queue.shift()!;
    if (node === goal) return true;
    const rows = db.all<{ to_memory_id: string; to_revision: number }>(
      `SELECT to_memory_id, to_revision FROM memory_version_links
        WHERE from_memory_id=? AND from_revision=?`,
      node.slice(0, node.lastIndexOf('#')),
      Number(node.slice(node.lastIndexOf('#') + 1)),
    );
    for (const r of rows) {
      const next = `${r.to_memory_id}#${r.to_revision}`;
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return false;
}

export function recordVersionLink(
  db: DbAdapter,
  input: {
    from: VersionRef;
    to: VersionRef;
    linkKind: LinkKind;
    certainty?: VersionLink['certainty'];
    evidenceEventId?: number | null;
    createdBy: string;
    nowMs: number;
    note?: string | null;
    depRole?: 'support' | 'contradict' | 'context';
    depRequired?: boolean;
    depState?: 'ok' | 'stale' | 'invalidated';
  },
): void {
  if (input.from.memoryId === input.to.memoryId && input.from.revision === input.to.revision) {
    throw new Error('version_link_self_reference');
  }
  if (DIRECTED_KINDS.has(input.linkKind) && wouldCreateCycle(db, input.from, input.to)) {
    throw new Error('version_link_cycle');
  }
  const hasDepCols = db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM pragma_table_info('memory_version_links') WHERE name='dep_role'",
  )?.n === 1;
  if (hasDepCols) {
    db.run(
      `INSERT INTO memory_version_links(from_memory_id,from_revision,to_memory_id,to_revision,link_kind,certainty,
         evidence_event_id,created_by,created_ms,note,dep_role,dep_required,dep_state)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(from_memory_id,from_revision,to_memory_id,to_revision,link_kind) DO UPDATE SET
         certainty=excluded.certainty, evidence_event_id=COALESCE(excluded.evidence_event_id, memory_version_links.evidence_event_id),
         note=COALESCE(excluded.note, memory_version_links.note),
         dep_role=COALESCE(excluded.dep_role, memory_version_links.dep_role),
         dep_required=COALESCE(excluded.dep_required, memory_version_links.dep_required),
         dep_state=COALESCE(excluded.dep_state, memory_version_links.dep_state)`,
      input.from.memoryId, input.from.revision, input.to.memoryId, input.to.revision, input.linkKind,
      input.certainty ?? 'confirmed', input.evidenceEventId ?? null, input.createdBy, input.nowMs, input.note ?? null,
      input.depRole ?? null,
      input.depRequired === undefined ? null : input.depRequired ? 1 : 0,
      input.depState ?? null,
    );
  } else {
    db.run(
      `INSERT INTO memory_version_links(from_memory_id,from_revision,to_memory_id,to_revision,link_kind,certainty,
         evidence_event_id,created_by,created_ms,note)
       VALUES(?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(from_memory_id,from_revision,to_memory_id,to_revision,link_kind) DO UPDATE SET
         certainty=excluded.certainty, evidence_event_id=COALESCE(excluded.evidence_event_id, memory_version_links.evidence_event_id),
         note=COALESCE(excluded.note, memory_version_links.note)`,
      input.from.memoryId, input.from.revision, input.to.memoryId, input.to.revision, input.linkKind,
      input.certainty ?? 'confirmed', input.evidenceEventId ?? null, input.createdBy, input.nowMs, input.note ?? null,
    );
  }
}

export function linksFrom(db: DbAdapter, ref: VersionRef): VersionLink[] {
  return db
    .all<LinkRow>(
      `SELECT * FROM memory_version_links WHERE from_memory_id=? AND from_revision=? ORDER BY created_ms ASC, link_kind ASC`,
      ref.memoryId, ref.revision,
    )
    .map(toLink);
}

export function linksTo(db: DbAdapter, ref: VersionRef): VersionLink[] {
  return db
    .all<LinkRow>(
      `SELECT * FROM memory_version_links WHERE to_memory_id=? AND to_revision=? ORDER BY created_ms ASC, link_kind ASC`,
      ref.memoryId, ref.revision,
    )
    .map(toLink);
}

/* ------------------------------ 冲突身份与处理记录 ------------------------------ */

export type Conflict = {
  conflictKey: string;
  scope: string;
  scopeId: string;
  subjectKey: string;
  left: VersionRef;
  right: VersionRef;
  conflictKind: ConflictKind;
  status: ConflictStatus;
  firstSeenMs: number;
  lastSeenMs: number;
  evidenceEventId: number | null;
  resolutionKind: ResolutionKind | null;
  resolution: VersionRef | null;
  resolvedMs: number | null;
  resolvedBy: string | null;
  note: string | null;
};

type ConflictRow = {
  conflict_key: string; scope: string; scope_id: string; subject_key: string;
  left_memory_id: string; left_revision: number; right_memory_id: string; right_revision: number;
  conflict_kind: string; status: string; first_seen_ms: number; last_seen_ms: number;
  evidence_event_id: number | null; resolution_kind: string | null;
  resolution_memory_id: string | null; resolution_revision: number | null;
  resolved_ms: number | null; resolved_by: string | null; note: string | null;
};

function toConflict(r: ConflictRow): Conflict {
  return {
    conflictKey: r.conflict_key,
    scope: r.scope,
    scopeId: r.scope_id,
    subjectKey: r.subject_key,
    left: { memoryId: r.left_memory_id, revision: r.left_revision },
    right: { memoryId: r.right_memory_id, revision: r.right_revision },
    conflictKind: r.conflict_kind as ConflictKind,
    status: r.status as ConflictStatus,
    firstSeenMs: r.first_seen_ms,
    lastSeenMs: r.last_seen_ms,
    evidenceEventId: r.evidence_event_id,
    resolutionKind: r.resolution_kind === null ? null : (r.resolution_kind as ResolutionKind),
    resolution:
      r.resolution_memory_id === null || r.resolution_revision === null
        ? null
        : { memoryId: r.resolution_memory_id, revision: r.resolution_revision },
    resolvedMs: r.resolved_ms,
    resolvedBy: r.resolved_by,
    note: r.note,
  };
}

/**
 * 对称冲突身份：两端版本身份排序后参与哈希，因此登记顺序不影响键。
 * 键只包含身份，不含时间戳与随机数，重复登记只会刷新 last_seen_ms。
 */
export function conflictIdentityKey(
  scope: string,
  scopeId: string,
  subjectKey: string,
  a: VersionRef,
  b: VersionRef,
): { key: string; left: VersionRef; right: VersionRef } {
  const aId = versionNodeId(a);
  const bId = versionNodeId(b);
  const [leftId, rightId] = aId <= bId ? [aId, bId] : [bId, aId];
  const left = aId <= bId ? a : b;
  const right = aId <= bId ? b : a;
  const payload = [scope, scopeId, subjectKey, leftId, rightId].join('\u0000');
  return { key: `cf-${createHash('sha256').update(payload).digest('hex').slice(0, 32)}`, left, right };
}

export function recordConflict(
  db: DbAdapter,
  input: {
    scope: string;
    scopeId: string;
    subjectKey: string;
    a: VersionRef;
    b: VersionRef;
    conflictKind: ConflictKind;
    nowMs: number;
    evidenceEventId?: number | null;
    note?: string | null;
  },
): Conflict {
  if (input.a.memoryId === input.b.memoryId && input.a.revision === input.b.revision) {
    throw new Error('conflict_self_reference');
  }
  const { key: computedKey, left, right } = conflictIdentityKey(input.scope, input.scopeId, input.subjectKey, input.a, input.b);
  // RB02：同一版本对的冲突身份不因登记方 subjectKey 不同而分裂（自动登记与
  // 人工登记同一对只保留一行，沿用既有 conflict_key，旧库键不变）。
  const existingPair = db.get<ConflictRow>(
    `SELECT * FROM memory_conflicts WHERE scope=? AND scope_id=?
       AND left_memory_id=? AND left_revision=? AND right_memory_id=? AND right_revision=?`,
    input.scope, input.scopeId, left.memoryId, left.revision, right.memoryId, right.revision,
  );
  const key = existingPair?.conflict_key ?? computedKey;
  db.run(
    `INSERT INTO memory_conflicts(conflict_key,scope,scope_id,subject_key,left_memory_id,left_revision,
       right_memory_id,right_revision,conflict_kind,status,first_seen_ms,last_seen_ms,evidence_event_id,note)
     VALUES(?,?,?,?,?,?,?,?,?, 'open', ?,?,?,?)
     ON CONFLICT(conflict_key) DO UPDATE SET
       last_seen_ms=excluded.last_seen_ms,
       evidence_event_id=COALESCE(excluded.evidence_event_id, memory_conflicts.evidence_event_id),
       note=COALESCE(excluded.note, memory_conflicts.note)`,
    key, input.scope, input.scopeId, input.subjectKey, left.memoryId, left.revision,
    right.memoryId, right.revision, input.conflictKind, input.nowMs, input.nowMs,
    input.evidenceEventId ?? null, input.note ?? null,
  );
  // 冲突对同时登记为版本关系，便于按版本查询。
  recordVersionLink(db, {
    from: left, to: right, linkKind: 'conflict_with', certainty: 'confirmed',
    createdBy: 'conflict_registry', nowMs: input.nowMs,
    note: `conflict:${key}`,
  });
  const row = db.get<ConflictRow>('SELECT * FROM memory_conflicts WHERE conflict_key=?', key);
  if (row === undefined) throw new Error('conflict_write_failed');
  return toConflict(row);
}

/** 完整处理记录：只有离开 open 时才写入 resolution 字段，且必须一次性写全。 */
export function resolveConflict(
  db: DbAdapter,
  input: {
    conflictKey: string;
    status: Exclude<ConflictStatus, 'open'>;
    resolutionKind: ResolutionKind;
    resolution?: VersionRef | null;
    resolvedBy: string;
    nowMs: number;
    note?: string | null;
  },
): Conflict {
  const existing = db.get<ConflictRow>('SELECT * FROM memory_conflicts WHERE conflict_key=?', input.conflictKey);
  if (existing === undefined) throw new Error('conflict_missing');
  if (existing.status !== 'open') throw new Error('conflict_already_resolved');
  if (input.status === 'resolved' && input.resolution === undefined) {
    throw new Error('conflict_resolution_requires_version');
  }
  db.run(
    `UPDATE memory_conflicts
        SET status=?, resolution_kind=?, resolution_memory_id=?, resolution_revision=?, resolved_ms=?, resolved_by=?, note=?
      WHERE conflict_key=?`,
    input.status, input.resolutionKind, input.resolution?.memoryId ?? null, input.resolution?.revision ?? null,
    input.nowMs, input.resolvedBy, input.note ?? existing.note, input.conflictKey,
  );
  const row = db.get<ConflictRow>('SELECT * FROM memory_conflicts WHERE conflict_key=?', input.conflictKey);
  if (row === undefined) throw new Error('conflict_missing');
  return toConflict(row);
}

export function listConflicts(
  db: DbAdapter,
  q: { status?: ConflictStatus; scope?: string; scopeId?: string; subjectKey?: string; limit?: number } = {},
): Conflict[] {
  const limit = Math.min(Math.max(q.limit ?? 50, 1), 200);
  const rows = db.all<ConflictRow>(
    `SELECT * FROM memory_conflicts
      WHERE (? IS NULL OR status=?)
        AND (? IS NULL OR scope=?)
        AND (? IS NULL OR scope_id=?)
        AND (? IS NULL OR subject_key=?)
      ORDER BY last_seen_ms DESC, conflict_key ASC
      LIMIT ?`,
    q.status ?? null, q.status ?? null,
    q.scope ?? null, q.scope ?? null,
    q.scopeId ?? null, q.scopeId ?? null,
    q.subjectKey ?? null, q.subjectKey ?? null,
    limit,
  );
  return rows.map(toConflict);
}

/* ------------------------------ 来源血缘（PROV 轻量模型） ------------------------------ */

export type ProvenanceEdge = {
  edgeId: number;
  fromKind: ProvNodeKind;
  fromId: string;
  toKind: ProvNodeKind;
  toId: string;
  relation: ProvRelation;
  certainty: 'confirmed' | 'probable' | 'unknown';
  planId: string | null;
  eventId: number | null;
  createdMs: number;
  note: string | null;
};

type EdgeRow = {
  edge_id: number; from_kind: string; from_id: string; to_kind: string; to_id: string;
  relation: string; certainty: string; plan_id: string | null; event_id: number | null;
  created_ms: number; note: string | null;
};

function toEdge(r: EdgeRow): ProvenanceEdge {
  return {
    edgeId: r.edge_id,
    fromKind: r.from_kind as ProvNodeKind,
    fromId: r.from_id,
    toKind: r.to_kind as ProvNodeKind,
    toId: r.to_id,
    relation: r.relation as ProvRelation,
    certainty: r.certainty as ProvenanceEdge['certainty'],
    planId: r.plan_id,
    eventId: r.event_id,
    createdMs: r.created_ms,
    note: r.note,
  };
}

export function addProvenanceEdge(
  db: DbAdapter,
  input: {
    fromKind: ProvNodeKind;
    fromId: string;
    toKind: ProvNodeKind;
    toId: string;
    relation: ProvRelation;
    certainty?: ProvenanceEdge['certainty'];
    planId?: string | null;
    eventId?: number | null;
    nowMs: number;
    note?: string | null;
  },
): void {
  if (input.fromKind === input.toKind && input.fromId === input.toId) {
    throw new Error('provenance_self_reference');
  }
  db.run(
    `INSERT INTO provenance_edges(from_kind,from_id,to_kind,to_id,relation,certainty,plan_id,event_id,created_ms,note)
     VALUES(?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(from_kind,from_id,to_kind,to_id,relation) DO UPDATE SET
       certainty=excluded.certainty,
       plan_id=COALESCE(excluded.plan_id, provenance_edges.plan_id),
       event_id=COALESCE(excluded.event_id, provenance_edges.event_id),
       note=COALESCE(excluded.note, provenance_edges.note)`,
    input.fromKind, input.fromId, input.toKind, input.toId, input.relation,
    input.certainty ?? 'confirmed', input.planId ?? null, input.eventId ?? null,
    input.nowMs, input.note ?? null,
  );
}

export function provenanceFrom(db: DbAdapter, kind: ProvNodeKind, id: string): ProvenanceEdge[] {
  return db
    .all<EdgeRow>(
      'SELECT * FROM provenance_edges WHERE from_kind=? AND from_id=? ORDER BY created_ms ASC, edge_id ASC',
      kind, id,
    )
    .map(toEdge);
}

export function provenanceTo(db: DbAdapter, kind: ProvNodeKind, id: string): ProvenanceEdge[] {
  return db
    .all<EdgeRow>(
      'SELECT * FROM provenance_edges WHERE to_kind=? AND to_id=? ORDER BY created_ms ASC, edge_id ASC',
      kind, id,
    )
    .map(toEdge);
}

/**
 * L04：某条事件是否可证明派生自 UMCM 召回内容。
 * 只认「已登记且有明确边」的派生关系；没有边不等于已验证独立（由 event_source_class.certainty 表达）。
 */
export function derivedFromRecall(db: DbAdapter, eventId: number): { derived: boolean; planIds: string[] } {
  const rows = db.all<{ plan_id: string | null; from_id: string }>(
    `SELECT plan_id, from_id FROM provenance_edges
      WHERE relation='recalledInto' AND from_kind='recall_plan' AND to_kind='event' AND to_id=?`,
    String(eventId),
  );
  const planIds = rows.map((r) => r.plan_id ?? r.from_id);
  return { derived: planIds.length > 0, planIds };
}

/* ------------------------------ L04：有界血缘遍历 ------------------------------ */

export type ProvenanceNode = { kind: ProvNodeKind; id: string; depth: number };

export type ProvenanceTrace = {
  nodes: ProvenanceNode[];
  edges: ProvenanceEdge[];
  /** 是否因预算或深度上限而提前停止。 */
  truncated: boolean;
  truncatedReason: string | null;
  /** 遍历中遇到的「指回已访问节点」的边数量（非法循环不会导致死循环，也不会被重复展开）。 */
  cyclesDetected: number;
  maxDepth: number;
  maxNodes: number;
  maxEdges: number;
  /** 实际执行的 SQL 查询次数（每层一次，不随节点数线性增长）。 */
  queries: number;
};

export type TraceOptions = {
  direction?: 'from' | 'to';
  maxDepth?: number;
  maxNodes?: number;
  maxEdges?: number;
};

const TRACE_DEFAULTS = { maxDepth: 8, maxNodes: 200, maxEdges: 500 };

/**
 * S5-M2.1 L04：有界的来源血缘遍历。
 *
 * - 深度、节点数与边数都有上限，触顶即停止并如实标记 truncated；
 * - 已访问节点不重复展开，指回已访问节点的边只计数（cyclesDetected），不会造成死循环；
 * - 每层只执行一次批量查询，避免逐节点 N+1；
 * - 不做任何语义推断：只有已登记的边才会被遍历，无法确定的关系保持 certainty='unknown'。
 */
export function traceProvenance(
  db: DbAdapter,
  kind: ProvNodeKind,
  id: string,
  opts: TraceOptions = {},
): ProvenanceTrace {
  const maxDepth = Math.min(Math.max(opts.maxDepth ?? TRACE_DEFAULTS.maxDepth, 0), 64);
  const maxNodes = Math.min(Math.max(opts.maxNodes ?? TRACE_DEFAULTS.maxNodes, 1), 5000);
  const maxEdges = Math.min(Math.max(opts.maxEdges ?? TRACE_DEFAULTS.maxEdges, 1), 20000);
  const direction = opts.direction ?? 'from';

  const visited = new Set<string>([`${kind}\u0000${id}`]);
  const nodes: ProvenanceNode[] = [{ kind, id, depth: 0 }];
  const edges: ProvenanceEdge[] = [];
  const edgeIds = new Set<number>();
  let truncated = false;
  let truncatedReason: string | null = null;
  let cyclesDetected = 0;
  let queries = 0;
  let frontier: ProvenanceNode[] = [{ kind, id, depth: 0 }];
  /** 已发现节点是否仍有未展开的相邻边（来自上一层的批量查询结果）。 */
  const hasMore = new Map<string, boolean>();

  const stop = (reason: string): void => {
    if (!truncated) {
      truncated = true;
      truncatedReason = reason;
    }
  };

  while (frontier.length > 0 && !truncated) {
    const depth = frontier[0].depth;
    const cond = frontier.map(() => '(from_kind=? AND from_id=?)').join(' OR ');
    const condTo = frontier.map(() => '(to_kind=? AND to_id=?)').join(' OR ');
    const params: string[] = [];
    for (const n of frontier) {
      params.push(n.kind, n.id);
    }
    if (depth >= maxDepth) {
      // S5-M2.1 RC-G02-03：到达深度上限时只有「确实还有未发现的节点」才算被截断。
      // 每层查询已顺带返回下一层是否存在出边（EXISTS 子查询），因此这里不再追加探测查询，
      // 遍历仍是每层恰好一次批量查询；判断方向保守：只要仍有出边就如实标记 truncated。
      if (frontier.some((n) => hasMore.get(`${n.kind}\u0000${n.id}`) === true)) stop('max_depth');
      break;
    }
    queries += 1;
    const rows = db.all<EdgeRow & { next_has_edges: number }>(
      `SELECT e.*,
              EXISTS(SELECT 1 FROM provenance_edges n
                      WHERE ${direction === 'from' ? 'n.from_kind=e.to_kind AND n.from_id=e.to_id' : 'n.to_kind=e.from_kind AND n.to_id=e.from_id'}) AS next_has_edges
         FROM provenance_edges e
        WHERE ${direction === 'from' ? cond.replace(/from_kind/g, 'e.from_kind').replace(/from_id/g, 'e.from_id') : condTo.replace(/to_kind/g, 'e.to_kind').replace(/to_id/g, 'e.to_id')}
        ORDER BY e.created_ms ASC, e.edge_id ASC`,
      ...params,
    );
    const next: ProvenanceNode[] = [];
    for (const r of rows) {
      const edge = toEdge(r);
      if (!edgeIds.has(edge.edgeId)) {
        if (edges.length >= maxEdges) {
          stop('max_edges');
          break;
        }
        edgeIds.add(edge.edgeId);
        edges.push(edge);
      }
      const otherKind = direction === 'from' ? edge.toKind : edge.fromKind;
      const otherId = direction === 'from' ? edge.toId : edge.fromId;
      const key = `${otherKind}\u0000${otherId}`;
      hasMore.set(key, r.next_has_edges === 1);
      if (visited.has(key)) {
        cyclesDetected += 1;
        continue;
      }
      if (nodes.length >= maxNodes) {
        stop('max_nodes');
        break;
      }
      visited.add(key);
      const node: ProvenanceNode = { kind: otherKind, id: otherId, depth: depth + 1 };
      nodes.push(node);
      next.push(node);
    }
    if (truncated) break;
    frontier = next;
  }

  return { nodes, edges, truncated, truncatedReason, cyclesDetected, maxDepth, maxNodes, maxEdges, queries };
}
