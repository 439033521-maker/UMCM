import { createHash } from 'node:crypto';
import type { DbAdapter } from './db';
import type { MemorySourceRef } from '../contracts/memory';
import { addProvenanceEdge, recordVersionLink, resolveConflict, type VersionRef } from './lineage';
import { assessFactPair } from './merge';
import { evidenceIdentities, evidenceSummary } from './evidence-identity';
import { syncCurrentProjection, versionState } from './version-state';
import { toGramText } from './tokenize';

/**
 * S5-M3.1 D05（P1）：统一证据追加流程。
 *
 * 所有新增写入路径（精确重复 / 规范化重复 / 语义等价确认 / 用户确认 /
 * 证据补充 / 批次内重复 / 既有记忆追加 / 新建 / 修订 / 历史补录 / 待确认）
 * 必须经此入口把证据挂到某个记忆版本上，保证同一事务内：
 *   memory_sources、memory_evidence_groups/members、provenance_edges、
 *   evidence_identity_map、独立证据统计、当前投影（valid_from/to）一致。
 * 调用方负责事务边界（commitCandidates 逐候选 SAVEPOINT、显式写入与
 * 治理确认各自 db.transaction）；本函数在事务内失败即抛错，由调用方回滚，
 * 不留下「有来源无血缘 / 有血缘无身份」的半成品。
 *
 * 幂等：证据组 group_key 由 (memoryId, revision, 排序后的 eventId:role)
 * 确定性派生，重复追加同一批证据不新增组/成员/来源/血缘边；
 * 同一事件以更强角色再次引用（support < direct < correction）只升级角色。
 */

const ROLE_RANK: Record<string, number> = { support: 0, direct: 1, correction: 2 };

export type EvidenceChangeKind =
  | 'source_added' | 'source_role_upgraded'
  | 'evidence_group_added' | 'group_member_added' | 'group_member_role_upgraded';

export type AppendEvidenceResult = {
  addedEventIds: number[];
  duplicateEventIds: number[];
  upgradedEventIds: number[];
  groupKey: string | null;
  /** R11 共享原语真实语义变化（兼容扩展，旧字段含义不变）：
   * 新证据组/组成员新增/成员角色升级与来源新增/升级同属真实持久变化；
   * 完全幂等重复 changed=false、changeKinds=[]。新旧入口据此推进修订/通知，
   * 不再由调用方重读或猜测。 */
  groupAdded: boolean;
  memberAddedEventIds: number[];
  memberUpgradedEventIds: number[];
  changed: boolean;
  changeKinds: EvidenceChangeKind[];
  /** 追加后该版本的独立证据数（去重 + 排除已知召回派生）。 */
  independentEvidence: number;
  totalEvidence: number;
  /** 当前版本缺少版本状态（旧数据）；追加不凭空补造时间状态，交诊断/修复报告。 */
  versionStateMissing: boolean;
};

export function deterministicGroupKey(memoryId: string, revision: number, sources: MemorySourceRef[]): string {
  const payload = [...sources]
    .sort((a, b) => a.eventId - b.eventId)
    .map((s) => `${s.eventId}:${s.role}`)
    .join(',');
  return `g-${createHash('sha256').update(`${memoryId}\u0000${revision}\u0000${payload}`).digest('hex').slice(0, 32)}`;
}

/** 同一事件多次引用只保留最强角色；返回去重后列表（按 eventId 排序）。 */
export function dedupeSources(sources: MemorySourceRef[]): MemorySourceRef[] {
  const byEvent = new Map<number, MemorySourceRef>();
  for (const s of sources) {
    const prev = byEvent.get(s.eventId);
    if (prev === undefined || (ROLE_RANK[s.role] ?? 0) > (ROLE_RANK[prev.role] ?? 0)) byEvent.set(s.eventId, s);
  }
  return [...byEvent.values()].sort((a, b) => a.eventId - b.eventId);
}

export function appendEvidenceToVersion(
  db: DbAdapter,
  input: {
    memoryId: string;
    revision: number;
    sources: MemorySourceRef[];
    nowMs: number;
    /** 'none'：来源/成员已由证据组复制路径写入，只补血缘/身份/投影校验。 */
    groupMode?: 'batch' | 'none';
    /** 追加到当前版本且确有新增/升级时推进 memories.updated_ms（默认 true）。 */
    touchMemory?: boolean;
  },
): AppendEvidenceResult {
  const sources = dedupeSources(input.sources);
  const memory = db.get<{ revision: number; status: string }>(
    'SELECT revision, status FROM memories WHERE id=?',
    input.memoryId,
  );
  if (memory === undefined) throw new Error(`evidence_append_memory_missing:${input.memoryId}`);
  const rev = db.get<{ revision: number }>(
    'SELECT revision FROM memory_revisions WHERE memory_id=? AND revision=?',
    input.memoryId,
    input.revision,
  );
  if (rev === undefined) throw new Error(`evidence_append_revision_missing:${input.memoryId}#${input.revision}`);
  if (sources.length === 0) {
    const summary = evidenceSummary(db, input.memoryId, input.revision);
    return {
      addedEventIds: [],
      duplicateEventIds: [],
      upgradedEventIds: [],
      groupKey: null,
      groupAdded: false,
      memberAddedEventIds: [],
      memberUpgradedEventIds: [],
      changed: false,
      changeKinds: [],
      independentEvidence: summary.independent,
      totalEvidence: summary.total,
      versionStateMissing: versionState(db, input.memoryId, input.revision) === undefined,
    };
  }

  const before = new Map(
    db
      .all<{ event_id: number; role: string }>(
        'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=?',
        input.memoryId,
        input.revision,
      )
      .map((r) => [r.event_id, r.role] as const),
  );
  const added: number[] = [];
  const duplicates: number[] = [];
  const upgraded: number[] = [];
  for (const s of sources) {
    const prevRole = before.get(s.eventId);
    if (prevRole === undefined) added.push(s.eventId);
    else if ((ROLE_RANK[s.role] ?? 0) > (ROLE_RANK[prevRole] ?? 0)) upgraded.push(s.eventId);
    else duplicates.push(s.eventId);
  }

  let groupKey: string | null = null;
  let groupAdded = false;
  const memberAdded: number[] = [];
  const memberUpgraded: number[] = [];
  if (input.groupMode !== 'none') {
    groupKey = deterministicGroupKey(input.memoryId, input.revision, sources);
    // R11 写入前确认组/成员既有状态：确定性组身份已存在且成员齐全才是幂等重复；
    // 已有来源重新组成新组、组内补成员、成员角色升级均为真实语义变化。
    groupAdded = db.get<{ group_key: string }>(
      'SELECT group_key FROM memory_evidence_groups WHERE memory_id=? AND revision=? AND group_key=?',
      input.memoryId, input.revision, groupKey,
    ) === undefined;
    const memberBefore = new Map(
      db.all<{ event_id: number; role: string }>(
        'SELECT event_id, role FROM memory_evidence_members WHERE memory_id=? AND revision=? AND group_key=?',
        input.memoryId, input.revision, groupKey,
      ).map((r) => [r.event_id, r.role] as const),
    );
    for (const s of sources) {
      const prevRole = memberBefore.get(s.eventId);
      if (prevRole === undefined) memberAdded.push(s.eventId);
      else if ((ROLE_RANK[s.role] ?? 0) > (ROLE_RANK[prevRole] ?? 0)) memberUpgraded.push(s.eventId);
    }
    db.run(
      `INSERT INTO memory_evidence_groups(memory_id,revision,group_key,created_ms,invalid_ms,invalid_reason)
       VALUES(?,?,?,?,NULL,NULL) ON CONFLICT(memory_id,revision,group_key) DO NOTHING`,
      input.memoryId,
      input.revision,
      groupKey,
      input.nowMs,
    );
  }
  for (const s of sources) {
    db.run(
      `INSERT INTO memory_sources(memory_id,revision,event_id,role) VALUES(?,?,?,?)
       ON CONFLICT(memory_id,revision,event_id) DO UPDATE SET role=excluded.role
       WHERE (CASE excluded.role WHEN 'correction' THEN 2 WHEN 'direct' THEN 1 ELSE 0 END)
           > (CASE memory_sources.role WHEN 'correction' THEN 2 WHEN 'direct' THEN 1 ELSE 0 END)`,
      input.memoryId,
      input.revision,
      s.eventId,
      s.role,
    );
    if (groupKey !== null) {
      db.run(
        `INSERT INTO memory_evidence_members(memory_id,revision,group_key,event_id,role) VALUES(?,?,?,?,?)
         ON CONFLICT(memory_id,revision,group_key,event_id) DO UPDATE SET role=excluded.role
         WHERE (CASE excluded.role WHEN 'correction' THEN 2 WHEN 'direct' THEN 1 ELSE 0 END)
             > (CASE memory_evidence_members.role WHEN 'correction' THEN 2 WHEN 'direct' THEN 1 ELSE 0 END)`,
        input.memoryId,
        input.revision,
        groupKey,
        s.eventId,
        s.role,
      );
    }
    // 来源血缘与来源映射同事务写入；重复追加由唯一键收敛为同一条边。
    addProvenanceEdge(db, {
      fromKind: 'memory_version',
      fromId: `${input.memoryId}#${input.revision}`,
      toKind: 'event',
      toId: String(s.eventId),
      relation: s.role === 'support' ? 'used' : 'wasQuotedFrom',
      certainty: 'confirmed',
      eventId: s.eventId,
      nowMs: input.nowMs,
      note: `evidence_role:${s.role}`,
    });
  }

  // 证据身份在写入路径落盘并复核：persistIdentities 的静默失败在此被检出并回滚。
  const summary = evidenceSummary(db, input.memoryId, input.revision);
  for (const identity of summary.identities) {
    const row = db.get<{ event_id: number }>(
      'SELECT event_id FROM evidence_identity_map WHERE event_id=?',
      identity.eventId,
    );
    if (row === undefined) throw new Error(`evidence_identity_persist_failed:${identity.eventId}`);
  }

  const state = versionState(db, input.memoryId, input.revision);
  if (state !== undefined && memory.revision === input.revision) {
    syncCurrentProjection(db, input.memoryId, input.revision);
  }
  const changeKinds: EvidenceChangeKind[] = [
    ...(added.length > 0 ? ['source_added' as const] : []),
    ...(upgraded.length > 0 ? ['source_role_upgraded' as const] : []),
    ...(groupAdded ? ['evidence_group_added' as const] : []),
    ...(!groupAdded && memberAdded.length > 0 ? ['group_member_added' as const] : []),
    ...(memberUpgraded.length > 0 ? ['group_member_role_upgraded' as const] : []),
  ];
  const changed = changeKinds.length > 0;
  if ((input.touchMemory ?? true) && memory.revision === input.revision && changed) {
    db.run('UPDATE memories SET updated_ms=? WHERE id=?', input.nowMs, input.memoryId);
  }
  return {
    addedEventIds: added,
    duplicateEventIds: duplicates,
    upgradedEventIds: upgraded,
    groupKey,
    groupAdded,
    memberAddedEventIds: memberAdded,
    memberUpgradedEventIds: memberUpgraded,
    changed,
    changeKinds,
    independentEvidence: summary.independent,
    totalEvidence: summary.total,
    versionStateMissing: state === undefined,
  };
}

/** memory_fts 只索引 active + auto_recall 条目（与 memory.reindexMemory 同一规则，单一实现）。 */
export function syncMemoryFts(db: DbAdapter, memoryId: string): void {
  db.run('DELETE FROM memory_fts WHERE memory_id=?', memoryId);
  const row = db.get<{ text: string; subject_key: string; keywords_json: string; status: string; auto_recall: number }>(
    'SELECT text, subject_key, keywords_json, status, auto_recall FROM memories WHERE id=?',
    memoryId,
  );
  if (row === undefined || row.status !== 'active' || row.auto_recall !== 1) return;
  const keywords = JSON.parse(row.keywords_json) as string[];
  const grams = toGramText([row.text, row.subject_key, ...keywords].join(' '));
  if (grams.length === 0) return;
  db.run('INSERT INTO memory_fts(memory_id,grams) VALUES(?,?)', memoryId, grams);
}

/* ------------------------------ 幂等诊断 + 确定性修复 ------------------------------ */

export type EvidenceIssueKind =
  | 'source_without_member'
  | 'member_without_source'
  | 'member_role_mismatch'
  | 'source_without_provenance'
  | 'source_without_identity'
  | 'identity_mismatch'
  | 'missing_version_state'
  | 'projection_mismatch'
  | 'empty_evidence_group'
  | 'active_without_valid_evidence_group'
  | 'fts_mismatch';

export type EvidenceIssue = {
  kind: EvidenceIssueKind;
  memoryId: string;
  revision: number;
  eventId?: number;
  detail: string;
  /** 能否由既有来源确定性修复（不凭空生成来源/时间）。 */
  repairable: boolean;
};

export type EvidenceConsistencyReport = {
  scope: string;
  scopeId: string;
  scannedMemories: number;
  truncated: boolean;
  issues: EvidenceIssue[];
  counts: Partial<Record<EvidenceIssueKind, number>>;
};

type MemoryScopeRow = {
  id: string;
  revision: number;
  status: string;
  auto_recall: number;
  source_required: number;
  valid_from_ms: number | null;
  valid_to_ms: number | null;
};

function scopedMemories(
  db: DbAdapter,
  scope: string,
  scopeId: string,
  limit: number,
  memoryId?: string,
): { rows: MemoryScopeRow[]; truncated: boolean } {
  const rows = db.all<MemoryScopeRow>(
    `SELECT id, revision, status, auto_recall, source_required, valid_from_ms, valid_to_ms
       FROM memories
      WHERE scope=? AND scope_id=? AND (? IS NULL OR id=?)
      ORDER BY id ASC LIMIT ?`,
    scope,
    scopeId,
    memoryId ?? null,
    memoryId ?? null,
    limit + 1,
  );
  return { rows: rows.slice(0, limit), truncated: rows.length > limit };
}

/**
 * 有界诊断：必须指定作用域（或单条 memoryId 仍须带作用域核对），不默认全库扫描。
 * 只读：不写身份表、不修任何数据（identity_mismatch 以重算结果与落盘行比对）。
 */
export function diagnoseEvidenceConsistency(
  db: DbAdapter,
  opts: { scope: string; scopeId: string; limit?: number; memoryId?: string },
): EvidenceConsistencyReport {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
  const { rows, truncated } = scopedMemories(db, opts.scope, opts.scopeId, limit, opts.memoryId);
  const issues: EvidenceIssue[] = [];
  const push = (issue: EvidenceIssue): void => {
    issues.push(issue);
  };
  for (const m of rows) {
    const revisions = db
      .all<{ revision: number }>('SELECT revision FROM memory_revisions WHERE memory_id=? ORDER BY revision ASC', m.id)
      .map((r) => r.revision);
    for (const revision of revisions) {
      const sources = db.all<{ event_id: number; role: string }>(
        'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id ASC',
        m.id,
        revision,
      );
      const members = db.all<{ group_key: string; event_id: number; role: string }>(
        'SELECT group_key, event_id, role FROM memory_evidence_members WHERE memory_id=? AND revision=? ORDER BY event_id ASC',
        m.id,
        revision,
      );
      const memberByEvent = new Map<number, { group_key: string; role: string }[]>();
      for (const mem of members) {
        const list = memberByEvent.get(mem.event_id) ?? [];
        list.push(mem);
        memberByEvent.set(mem.event_id, list);
      }
      const sourceByEvent = new Map(sources.map((s) => [s.event_id, s.role] as const));
      for (const s of sources) {
        const mems = memberByEvent.get(s.event_id);
        if (mems === undefined) {
          push({ kind: 'source_without_member', memoryId: m.id, revision, eventId: s.event_id, detail: 'memory_sources 有来源但无证据组成员', repairable: true });
        } else if (mems.every((x) => x.role !== s.role)) {
          push({ kind: 'member_role_mismatch', memoryId: m.id, revision, eventId: s.event_id, detail: `成员角色 ${mems.map((x) => x.role).join('/')} 与来源角色 ${s.role} 不一致`, repairable: true });
        }
        const relation = s.role === 'support' ? 'used' : 'wasQuotedFrom';
        const edge = db.get<{ edge_id: number }>(
          `SELECT edge_id FROM provenance_edges
            WHERE from_kind='memory_version' AND from_id=? AND to_kind='event' AND to_id=? AND relation=?`,
          `${m.id}#${revision}`,
          String(s.event_id),
          relation,
        );
        if (edge === undefined) {
          push({ kind: 'source_without_provenance', memoryId: m.id, revision, eventId: s.event_id, detail: `缺少 ${relation} 来源血缘边`, repairable: true });
        }
      }
      for (const mem of members) {
        if (!sourceByEvent.has(mem.event_id)) {
          push({ kind: 'member_without_source', memoryId: m.id, revision, eventId: mem.event_id, detail: '证据组成员无对应 memory_sources 来源', repairable: true });
        }
      }
      // 身份落盘与重算比对（只读重算，不触发 persist）。
      const identities = evidenceIdentities(db, m.id, revision);
      for (const identity of identities) {
        const row = db.get<{ duplicate_of: number | null; independent: number }>(
          'SELECT duplicate_of, independent FROM evidence_identity_map WHERE event_id=?',
          identity.eventId,
        );
        if (row === undefined) {
          push({ kind: 'source_without_identity', memoryId: m.id, revision, eventId: identity.eventId, detail: 'evidence_identity_map 缺少该事件身份行', repairable: true });
        } else {
          const expectedIndependent = identity.valid && identity.duplicateOf === null && !identity.recallDerived ? 1 : 0;
          if (row.duplicate_of !== identity.duplicateOf || row.independent !== expectedIndependent) {
            push({ kind: 'identity_mismatch', memoryId: m.id, revision, eventId: identity.eventId, detail: '落盘身份与按当前来源重算结果不一致', repairable: true });
          }
        }
      }
      const groups = db.all<{ group_key: string; invalid_ms: number | null; members: number }>(
        `SELECT g.group_key, g.invalid_ms,
                (SELECT COUNT(*) FROM memory_evidence_members x
                  WHERE x.memory_id=g.memory_id AND x.revision=g.revision AND x.group_key=g.group_key) AS members
           FROM memory_evidence_groups g WHERE g.memory_id=? AND g.revision=?`,
        m.id,
        revision,
      );
      for (const g of groups) {
        if (g.members === 0 && g.invalid_ms === null) {
          push({ kind: 'empty_evidence_group', memoryId: m.id, revision, detail: `有效证据组 ${g.group_key} 无成员`, repairable: true });
        }
      }
      if (revision === m.revision) {
        const state = versionState(db, m.id, revision);
        if (state === undefined) {
          push({ kind: 'missing_version_state', memoryId: m.id, revision, detail: '当前版本无版本状态；记录/事实时间不可凭空补造', repairable: false });
        } else if (state.factFromMs !== m.valid_from_ms || state.factToMs !== m.valid_to_ms) {
          push({ kind: 'projection_mismatch', memoryId: m.id, revision, detail: 'memories 事实区间投影与版本状态不一致', repairable: true });
        }
        if (m.status === 'active' && m.source_required === 1) {
          const validGroup = db.get<{ n: number }>(
            `SELECT COUNT(*) n FROM memory_evidence_groups g
              WHERE g.memory_id=? AND g.revision=? AND g.invalid_ms IS NULL
                AND EXISTS (SELECT 1 FROM memory_evidence_members x
                             WHERE x.memory_id=g.memory_id AND x.revision=g.revision AND x.group_key=g.group_key
                               AND x.role IN ('direct','correction'))
                AND NOT EXISTS (SELECT 1 FROM memory_evidence_members x
                                 JOIN events e ON e.id=x.event_id
                                 WHERE x.memory_id=g.memory_id AND x.revision=g.revision AND x.group_key=g.group_key
                                   AND (e.is_current=0 OR (e.extract_error IS NOT NULL AND e.extract_error LIKE 'forget_control:%')))`,
            m.id,
            revision,
          );
          if ((validGroup?.n ?? 0) === 0) {
            push({ kind: 'active_without_valid_evidence_group', memoryId: m.id, revision, detail: 'active 且 source_required 但无完整有效证据组', repairable: false });
          }
        }
        const fts = db.get<{ n: number }>('SELECT COUNT(*) n FROM memory_fts WHERE memory_id=?', m.id);
        const shouldIndex = m.status === 'active' && m.auto_recall === 1;
        if (shouldIndex !== ((fts?.n ?? 0) > 0)) {
          push({ kind: 'fts_mismatch', memoryId: m.id, revision, detail: shouldIndex ? 'active+auto_recall 但无 FTS 行' : '非召回资格记忆残留 FTS 行', repairable: true });
        }
      }
    }
  }
  const counts: Partial<Record<EvidenceIssueKind, number>> = {};
  for (const i of issues) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
  return { scope: opts.scope, scopeId: opts.scopeId, scannedMemories: rows.length, truncated, issues, counts };
}

export type EvidenceRepairReport = {
  before: EvidenceConsistencyReport;
  repaired: Partial<Record<EvidenceIssueKind, number>>;
  after: EvidenceConsistencyReport;
};

/**
 * 确定性修复：只依据已存在的来源/成员/版本状态重建派生结构
 * （成员、来源映射、血缘边、身份行、投影、FTS、空组清理），
 * 绝不凭空生成来源事件或时间；不可修复项如实保留在 after 中。
 * 幂等：第二次运行 repaired 全为 0（除不可修复项外 after 无问题）。
 */
export function repairEvidenceConsistency(
  db: DbAdapter,
  opts: { scope: string; scopeId: string; limit?: number; memoryId?: string; nowMs: number },
): EvidenceRepairReport {
  return db.transaction((): EvidenceRepairReport => {
    const before = diagnoseEvidenceConsistency(db, opts);
    const repaired: Partial<Record<EvidenceIssueKind, number>> = {};
    const bump = (kind: EvidenceIssueKind): void => {
      repaired[kind] = (repaired[kind] ?? 0) + 1;
    };
    const touchedVersions = new Set<string>();
    for (const issue of before.issues) {
      if (!issue.repairable) continue;
      const { memoryId, revision, eventId } = issue;
      if (issue.kind === 'member_without_source' && eventId !== undefined) {
        const mem = db.get<{ role: string }>(
          'SELECT role FROM memory_evidence_members WHERE memory_id=? AND revision=? AND event_id=? ORDER BY group_key ASC LIMIT 1',
          memoryId,
          revision,
          eventId,
        );
        if (mem !== undefined) {
          db.run(
            'INSERT INTO memory_sources(memory_id,revision,event_id,role) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
            memoryId,
            revision,
            eventId,
            mem.role,
          );
          touchedVersions.add(`${memoryId}#${revision}`);
          bump(issue.kind);
        }
      } else if (
        (issue.kind === 'source_without_member' || issue.kind === 'member_role_mismatch' || issue.kind === 'source_without_provenance') &&
        eventId !== undefined
      ) {
        const src = db.get<{ role: string }>(
          'SELECT role FROM memory_sources WHERE memory_id=? AND revision=? AND event_id=?',
          memoryId,
          revision,
          eventId,
        );
        if (src !== undefined) {
          // 以该版本全部现有来源为一批走统一追加：补成员/角色/血缘/身份，来源集合不变。
          const all = db.all<{ event_id: number; role: string }>(
            'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id ASC',
            memoryId,
            revision,
          );
          appendEvidenceToVersion(db, {
            memoryId,
            revision,
            sources: all.map((r) => ({ eventId: r.event_id, role: r.role as MemorySourceRef['role'], quote: '' })),
            nowMs: opts.nowMs,
            touchMemory: false,
          });
          touchedVersions.add(`${memoryId}#${revision}`);
          bump(issue.kind);
        }
      } else if (issue.kind === 'source_without_identity' || issue.kind === 'identity_mismatch') {
        touchedVersions.add(`${memoryId}#${revision}`);
        bump(issue.kind);
      } else if (issue.kind === 'projection_mismatch') {
        syncCurrentProjection(db, memoryId, revision);
        bump(issue.kind);
      } else if (issue.kind === 'empty_evidence_group') {
        const r = db.run(
          `DELETE FROM memory_evidence_groups
            WHERE memory_id=? AND revision=? AND invalid_ms IS NULL
              AND NOT EXISTS (SELECT 1 FROM memory_evidence_members x
                               WHERE x.memory_id=memory_evidence_groups.memory_id
                                 AND x.revision=memory_evidence_groups.revision
                                 AND x.group_key=memory_evidence_groups.group_key)`,
          memoryId,
          revision,
        );
        if (r.changes > 0) bump(issue.kind);
      } else if (issue.kind === 'fts_mismatch') {
        syncMemoryFts(db, memoryId);
        bump(issue.kind);
      }
    }
    // 身份行统一按当前来源重算落盘（只写已存在事件的身份，不生成来源）。
    for (const key of touchedVersions) {
      const idx = key.lastIndexOf('#');
      evidenceSummary(db, key.slice(0, idx), Number(key.slice(idx + 1)));
    }
    const after = diagnoseEvidenceConsistency(db, opts);
    return { before, repaired, after };
  });
}

/* ---------------- S5-M3.2 A06：待确认版本一致性诊断与确定性修复 ----------------
 * 针对修复前已产生的错误数据（测试库/既有库）：待确认关联丢失/歧义、
 * 目标已变化、错误追加证据（上海证据进杭州版）、血缘/独立证据异常、
 * 决定记录缺失、已处理待确认残留 open 冲突。
 * 纪律：诊断只读且有界（必须指定作用域）；修复必须显式 confirm=true，
 * 只执行可确定证明的修复（证据批次组键证明错误追加批次、状态 note
 * 记录证明原始关联、决定记录证明冲突处理），不可证的一律 needsReview
 * 保留待审核；修复可预览（preview）、幂等可重复、修复动作写入
 * 版本状态/link note 留记录。调用方应在修复前备份（见脚本）。
 */


export type PendingVersionIssueKind =
  | 'pending_association_lost'
  | 'pending_association_ambiguous'
  | 'pending_target_changed'
  | 'pending_target_missing'
  | 'wrong_append_evidence'
  | 'wrong_append_suspected'
  | 'decision_record_missing'
  | 'processed_pending_open_conflict'
  | 'lineage_independent_anomaly';

export type PendingVersionIssue = {
  kind: PendingVersionIssueKind;
  severity: 'error' | 'review' | 'info';
  pendingId: string;
  pendingRevision: number;
  targetRef: VersionRef | null;
  /** 错误追加实际落入的版本（wrong_append_*）。 */
  wrongRef?: VersionRef;
  /** 可确定证明的正确版本（wrong_append_evidence）。 */
  correctRef?: VersionRef;
  eventIds: number[];
  detail: string;
  /** 能否确定性修复；false 时 needsReview=true 进待审核，不猜测。 */
  repairable: boolean;
  needsReview: boolean;
  repairAction?: string;
};

export type PendingVersionDiagnosis = {
  scope: string;
  scopeId: string;
  scannedPendings: number;
  truncated: boolean;
  issues: PendingVersionIssue[];
  counts: Partial<Record<PendingVersionIssueKind, number>>;
};

type PendingDiagRow = {
  id: string; revision: number; scope: string; scope_id: string;
  subject_key: string; text: string; status: string;
  valid_from_ms: number | null; valid_to_ms: number | null;
};

const DIAG_HARD_BLOCKERS = new Set([
  'negation-mismatch', 'number-mismatch', 'entity-mismatch', 'scope-mismatch',
  'disjoint-fact-interval', 'attribution-mismatch', 'value-token-mismatch',
]);

function diagEquivalent(
  pending: PendingDiagRow,
  target: { subject_key: string; scope: string; scope_id: string },
  targetText: string,
): boolean {
  const a = assessFactPair(
    { text: targetText, subjectKey: target.subject_key, scope: target.scope, scopeId: target.scope_id },
    {
      text: pending.text, subjectKey: pending.subject_key, scope: pending.scope, scopeId: pending.scope_id,
      validFromMs: pending.valid_from_ms, validToMs: pending.valid_to_ms,
    },
  );
  return (a.relation === 'identical' || a.relation === 'synonymous' || a.relation === 'derived')
    && !a.blockers.some((b) => DIAG_HARD_BLOCKERS.has(b));
}

function diagRecordedRef(note: string | null): VersionRef | null {
  if (note === null) return null;
  const m = /(?:^|;)related:([^;#]+)#(\d+)(?:;|$)/.exec(note);
  return m === null ? null : { memoryId: m[1] as string, revision: Number(m[2]) };
}

function diagDecision(note: string | null): string | null {
  if (note === null) return null;
  const m = /pending_decision:(append_evidence|activate_independent|apply_as_revision|dismiss)/.exec(note);
  if (m !== null) return m[1] as string;
  if (note.includes('pending_confirmed_same_fact')) return 'append_evidence';
  if (note.includes('pending_confirmed_independent_by_owner')) return 'activate_independent';
  if (note.includes('pending_applied_as_revision')) return 'apply_as_revision';
  if (note.includes('pending_dismissed_by_owner')) return 'dismiss';
  return null;
}

function diagAssociationRefs(db: DbAdapter, pendingId: string, pendingRevision: number): VersionRef[] {
  const refs = new Map<string, VersionRef>();
  for (const l of db.all<{ to_memory_id: string; to_revision: number }>(
    `SELECT to_memory_id, to_revision FROM memory_version_links
      WHERE from_memory_id=? AND from_revision=?
        AND link_kind IN ('duplicate_of','evidence_supported_change','conflict_with')
        AND (created_by='commit_candidates_pending' OR note LIKE 'pending_relation:%')`,
    pendingId, pendingRevision,
  )) refs.set(`${l.to_memory_id}#${l.to_revision}`, { memoryId: l.to_memory_id, revision: l.to_revision });
  for (const c of db.all<{
    left_memory_id: string; left_revision: number; right_memory_id: string; right_revision: number;
  }>(
    `SELECT left_memory_id, left_revision, right_memory_id, right_revision FROM memory_conflicts
      WHERE (left_memory_id=? AND left_revision=?) OR (right_memory_id=? AND right_revision=?)`,
    pendingId, pendingRevision, pendingId, pendingRevision,
  )) {
    const other = c.left_memory_id === pendingId && c.left_revision === pendingRevision
      ? { memoryId: c.right_memory_id, revision: c.right_revision }
      : { memoryId: c.left_memory_id, revision: c.left_revision };
    refs.set(`${other.memoryId}#${other.revision}`, other);
  }
  return [...refs.values()];
}

export function diagnosePendingVersionConsistency(
  db: DbAdapter,
  opts: { scope: string; scopeId: string; limit?: number; memoryId?: string },
): PendingVersionDiagnosis {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
  const rows = db.all<PendingDiagRow>(
    `SELECT m.id, m.revision, m.scope, m.scope_id, m.subject_key, m.text, m.status,
            m.valid_from_ms, m.valid_to_ms
       FROM memories m
      WHERE m.scope=? AND m.scope_id=? AND (? IS NULL OR m.id=?)
        AND (
          EXISTS (SELECT 1 FROM memory_version_states s
                   WHERE s.memory_id=m.id AND s.revision=m.revision
                     AND (s.fact_status='pending_confirmation'
                          OR s.note LIKE '%pending_relation:%'
                          OR s.note LIKE '%pending_decision:%'
                          OR s.note LIKE '%pending_confirmed%'
                          OR s.note LIKE '%pending_applied_as_revision%'
                          OR s.note LIKE '%pending_dismissed_by_owner%'))
          OR EXISTS (SELECT 1 FROM memory_version_links l
                      WHERE l.from_memory_id=m.id
                        AND (l.created_by IN ('commit_candidates_pending','owner_pending_confirmation')
                             OR l.note LIKE 'pending_relation:%'
                             OR l.note LIKE '%pending_decision:%'))
        )
      ORDER BY m.id ASC LIMIT ?`,
    opts.scope, opts.scopeId, opts.memoryId ?? null, opts.memoryId ?? null, limit + 1,
  );
  const scanned = rows.slice(0, limit);
  const issues: PendingVersionIssue[] = [];
  const push = (issue: PendingVersionIssue): void => { issues.push(issue); };

  for (const pending of scanned) {
    const state = versionState(db, pending.id, pending.revision);
    const note = state?.note ?? null;
    const isPending = pending.status === 'review' && state?.factStatus === 'pending_confirmation';
    const decision = diagDecision(note);
    const recordedRef = diagRecordedRef(note);
    const refs = diagAssociationRefs(db, pending.id, pending.revision);
    const pendingSources = db.all<{ event_id: number; role: string }>(
      'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id ASC',
      pending.id, pending.revision,
    );
    const eventIds = pendingSources.map((s) => s.event_id);

    if (isPending) {
      if (refs.length > 1 || (refs.length === 1 && recordedRef !== null
        && `${refs[0]!.memoryId}#${refs[0]!.revision}` !== `${recordedRef.memoryId}#${recordedRef.revision}`)) {
        push({
          kind: 'pending_association_ambiguous', severity: 'error',
          pendingId: pending.id, pendingRevision: pending.revision,
          targetRef: recordedRef, eventIds,
          detail: `固定关联不唯一：refs=${refs.map((r) => `${r.memoryId}#${r.revision}`).join(',')} recorded=${recordedRef === null ? 'null' : `${recordedRef.memoryId}#${recordedRef.revision}`}`,
          repairable: false, needsReview: true,
        });
      } else if (refs.length === 0 && recordedRef !== null) {
        const targetRev = db.get<{ text: string }>(
          'SELECT text FROM memory_revisions WHERE memory_id=? AND revision=?',
          recordedRef.memoryId, recordedRef.revision,
        );
        push({
          kind: 'pending_association_lost', severity: 'error',
          pendingId: pending.id, pendingRevision: pending.revision,
          targetRef: recordedRef, eventIds,
          detail: targetRev === undefined
            ? 'link/conflict 关联丢失且记录目标版本不存在，不得按 subject_key 重绑'
            : 'link/conflict 关联丢失，但版本状态 note 记录了原始关联，可确定性恢复 link',
          repairable: targetRev !== undefined, needsReview: targetRev === undefined,
          ...(targetRev === undefined ? {} : { repairAction: 'recreate_pending_link_from_recorded_ref' }),
        });
      } else if (refs.length === 1) {
        const ref = refs[0] as VersionRef;
        const target = db.get<{ revision: number; text: string; status: string }>(
          'SELECT revision, text, status FROM memories WHERE id=?', ref.memoryId,
        );
        const originalRev = db.get<{ text: string }>(
          'SELECT text FROM memory_revisions WHERE memory_id=? AND revision=?', ref.memoryId, ref.revision,
        );
        if (target === undefined || originalRev === undefined) {
          push({
            kind: 'pending_target_missing', severity: 'error',
            pendingId: pending.id, pendingRevision: pending.revision,
            targetRef: ref, eventIds,
            detail: '固定关联目标记忆或原始版本不存在（可能已删除/遗忘）',
            repairable: false, needsReview: true,
          });
        } else if (target.revision !== ref.revision || target.text !== originalRev.text || target.status !== 'active') {
          push({
            kind: 'pending_target_changed', severity: 'info',
            pendingId: pending.id, pendingRevision: pending.revision,
            targetRef: ref, eventIds,
            detail: `原始版 ${ref.memoryId}#${ref.revision}「${originalRev.text}」→ 当前版 #${target.revision}「${target.text}」status=${target.status}；确认时须按原始版复核`,
            repairable: false, needsReview: false,
          });
        }
      }
    }

    if (!isPending && decision === null && state !== undefined
      && (note?.includes('pending_relation:') === true || refs.length > 0)) {
      push({
        kind: 'decision_record_missing', severity: 'review',
        pendingId: pending.id, pendingRevision: pending.revision,
        targetRef: refs[0] ?? recordedRef, eventIds,
        detail: `已不在待确认状态（status=${pending.status}, factStatus=${state.factStatus}）但无可辨认决定记录`,
        repairable: false, needsReview: true,
      });
    }

    // 已处理待确认残留 open 冲突：决定记录可证明处理方式时可确定性关闭。
    const openConflicts = db.all<{ conflict_key: string }>(
      `SELECT conflict_key FROM memory_conflicts
        WHERE status='open' AND (left_memory_id=? OR right_memory_id=?)`,
      pending.id, pending.id,
    );
    if (!isPending && openConflicts.length > 0) {
      push({
        kind: 'processed_pending_open_conflict', severity: 'error',
        pendingId: pending.id, pendingRevision: pending.revision,
        targetRef: refs[0] ?? recordedRef, eventIds,
        detail: `已处理待确认仍有 ${openConflicts.length} 条 open 冲突（decision=${decision ?? 'unknown'}）`,
        repairable: decision !== null, needsReview: decision === null,
        ...(decision === null ? {} : { repairAction: 'resolve_open_conflicts_by_decision_record' }),
      });
    }

    // 错误追加：已确认 duplicate_of link 指向与待确认不等价的版本，
    // 且同记忆另一版本与待确认等价。确定性证明还要求：待确认来源整批
    // 出现在错误版来源中、确定性证据组键与该批一致、且这些事件不属于
    // 错误版的其他证据组（排除同一事件独立支撑错误版的情形）。
    const confirmedLinks = db.all<{ to_memory_id: string; to_revision: number; note: string | null }>(
      `SELECT to_memory_id, to_revision, note FROM memory_version_links
        WHERE from_memory_id=? AND from_revision=? AND link_kind='duplicate_of' AND certainty='confirmed'
          AND (created_by='owner_pending_confirmation' OR note LIKE '%pending_decision:append_evidence%'
               OR note LIKE '%pending_confirmed_same_fact%')`,
      pending.id, pending.revision,
    );
    for (const link of confirmedLinks) {
      const wrongRef: VersionRef = { memoryId: link.to_memory_id, revision: link.to_revision };
      const target = db.get<{ subject_key: string; scope: string; scope_id: string; revision: number }>(
        'SELECT subject_key, scope, scope_id, revision FROM memories WHERE id=?', wrongRef.memoryId,
      );
      const wrongRev = db.get<{ text: string }>(
        'SELECT text FROM memory_revisions WHERE memory_id=? AND revision=?', wrongRef.memoryId, wrongRef.revision,
      );
      if (target === undefined || wrongRev === undefined) continue;
      if (diagEquivalent(pending, target, wrongRev.text)) continue;
      const revisions = db.all<{ revision: number; text: string }>(
        'SELECT revision, text FROM memory_revisions WHERE memory_id=? ORDER BY revision ASC', wrongRef.memoryId,
      );
      const correct = revisions.find((r) => r.revision !== wrongRef.revision && diagEquivalent(pending, target, r.text));
      if (correct === undefined) {
        push({
          kind: 'wrong_append_suspected', severity: 'review',
          pendingId: pending.id, pendingRevision: pending.revision,
          targetRef: recordedRef, wrongRef, eventIds,
          detail: `确认追加目标 ${wrongRef.memoryId}#${wrongRef.revision}「${wrongRev.text}」与待确认「${pending.text}」不等价，且无等价的同记忆版本可证明正确落点`,
          repairable: false, needsReview: true,
        });
        continue;
      }
      const correctRef: VersionRef = { memoryId: wrongRef.memoryId, revision: correct.revision };
      const wrongSources = new Set(db.all<{ event_id: number }>(
        'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?', wrongRef.memoryId, wrongRef.revision,
      ).map((r) => r.event_id));
      const allInWrong = eventIds.length > 0 && eventIds.every((id) => wrongSources.has(id));
      const batchKey = deterministicGroupKey(
        wrongRef.memoryId, wrongRef.revision,
        pendingSources.map((s) => ({ eventId: s.event_id, role: s.role as MemorySourceRef['role'], quote: '' })),
      );
      const batchGroup = db.get<{ group_key: string }>(
        'SELECT group_key FROM memory_evidence_groups WHERE memory_id=? AND revision=? AND group_key=?',
        wrongRef.memoryId, wrongRef.revision, batchKey,
      );
      const otherGroupMembers = eventIds.length === 0 ? 0 : (db.get<{ n: number }>(
        `SELECT COUNT(*) n FROM memory_evidence_members
          WHERE memory_id=? AND revision=? AND group_key<>?
            AND event_id IN (${eventIds.map(() => '?').join(',')})`,
        wrongRef.memoryId, wrongRef.revision, batchKey, ...eventIds,
      )?.n ?? 0);
      const wrongIndependent = evidenceIdentities(db, wrongRef.memoryId, wrongRef.revision)
        .filter((i) => i.valid && i.duplicateOf === null && !i.recallDerived).length;
      const deterministic = allInWrong && batchGroup !== undefined && otherGroupMembers === 0;
      push({
        kind: deterministic ? 'wrong_append_evidence' : 'wrong_append_suspected',
        severity: deterministic ? 'error' : 'review',
        pendingId: pending.id, pendingRevision: pending.revision,
        targetRef: recordedRef, wrongRef, correctRef, eventIds,
        detail: `待确认「${pending.text}」证据 ${eventIds.join(',')} 落入不等价版本 #${wrongRef.revision}「${wrongRev.text}」`
          + `（该版独立证据现为 ${wrongIndependent}），等价版本为 #${correct.revision}「${correct.text}」`
          + (deterministic
            ? '；确定性证据组键证明整批追加落点，可确定性迁移'
            : `；不可确定证明（allInWrong=${allInWrong}, batchGroup=${batchGroup !== undefined}, otherGroupMembers=${otherGroupMembers}）`),
        repairable: deterministic, needsReview: !deterministic,
        ...(deterministic ? { repairAction: 'move_appended_evidence_to_correct_revision' } : {}),
      });
      if (deterministic) {
        push({
          kind: 'lineage_independent_anomaly', severity: 'error',
          pendingId: pending.id, pendingRevision: pending.revision,
          targetRef: recordedRef, wrongRef, correctRef, eventIds,
          detail: `错误版 #${wrongRef.revision} 独立证据含待确认事件 ${eventIds.join(',')} 的血缘边/证据组成员，迁移后须重算独立证据`,
          repairable: true, needsReview: false,
          repairAction: 'move_appended_evidence_to_correct_revision',
        });
      }
    }
  }

  const counts: Partial<Record<PendingVersionIssueKind, number>> = {};
  for (const i of issues) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
  return {
    scope: opts.scope, scopeId: opts.scopeId,
    scannedPendings: scanned.length, truncated: rows.length > limit,
    issues, counts,
  };
}

export type PendingVersionRepairPreview = {
  diagnosis: PendingVersionDiagnosis;
  actions: { pendingId: string; action: string; detail: string }[];
  needsReview: PendingVersionIssue[];
};

/** 修复预览：只读列出将执行的确定性动作与待审核项，不写库。 */
export function previewPendingVersionRepair(
  db: DbAdapter,
  opts: { scope: string; scopeId: string; limit?: number; memoryId?: string },
): PendingVersionRepairPreview {
  const diagnosis = diagnosePendingVersionConsistency(db, opts);
  const seen = new Set<string>();
  const actions: PendingVersionRepairPreview['actions'] = [];
  for (const issue of diagnosis.issues) {
    if (!issue.repairable || issue.repairAction === undefined) continue;
    const key = `${issue.pendingId}\u0000${issue.repairAction}`;
    if (seen.has(key)) continue;
    seen.add(key);
    actions.push({ pendingId: issue.pendingId, action: issue.repairAction, detail: issue.detail });
  }
  return { diagnosis, actions, needsReview: diagnosis.issues.filter((i) => i.needsReview) };
}

export type PendingVersionRepairReport = {
  before: PendingVersionDiagnosis;
  actions: { pendingId: string; action: string; detail: string }[];
  after: PendingVersionDiagnosis;
};

/**
 * 确定性修复：必须显式 confirm=true（调用方应先 preview 并备份）。
 * 只执行诊断中 repairable 的动作，单事务；重复运行无动作（幂等）；
 * 修复记录追加到待确认版本状态 note 与 link note。
 */
export function repairPendingVersionConsistency(
  db: DbAdapter,
  opts: { scope: string; scopeId: string; limit?: number; memoryId?: string; nowMs: number; confirm: boolean },
): PendingVersionRepairReport {
  if (opts.confirm !== true) throw new Error('pending_version_repair_requires_confirm_true');
  return db.transaction((): PendingVersionRepairReport => {
    const before = diagnosePendingVersionConsistency(db, opts);
    const actions: PendingVersionRepairReport['actions'] = [];
    const done = new Set<string>();

    for (const issue of before.issues) {
      if (!issue.repairable || issue.repairAction === undefined) continue;
      const key = `${issue.pendingId}\u0000${issue.repairAction}`;
      if (done.has(key)) continue;
      done.add(key);
      const pending = db.get<PendingDiagRow>(
        `SELECT id, revision, scope, scope_id, subject_key, text, status, valid_from_ms, valid_to_ms
           FROM memories WHERE id=?`,
        issue.pendingId,
      );
      if (pending === undefined) continue;
      const state = versionState(db, pending.id, pending.revision);
      const appendRepairRecord = (extra: string): void => {
        if (state === undefined) return;
        const current = versionState(db, pending.id, pending.revision);
        const base = current?.note ?? '';
        if (base.includes(extra)) return;
        db.run(
          'UPDATE memory_version_states SET note=?, updated_ms=? WHERE memory_id=? AND revision=?',
          base.length > 0 ? `${base};${extra}` : extra, opts.nowMs, pending.id, pending.revision,
        );
      };

      if (issue.repairAction === 'recreate_pending_link_from_recorded_ref' && issue.targetRef !== null) {
        const relation = /pending_relation:([^;]*)/.exec(state?.note ?? '')?.[1] ?? 'unknown';
        recordVersionLink(db, {
          from: { memoryId: pending.id, revision: pending.revision },
          to: issue.targetRef,
          linkKind: relation === 'identical' || relation === 'synonymous' || relation === 'derived'
            ? 'duplicate_of' : 'evidence_supported_change',
          certainty: 'unknown',
          createdBy: 'commit_candidates_pending',
          nowMs: opts.nowMs,
          note: `pending_relation:${relation};recovered_from_recorded_ref;m32_repair:recreate_link@${opts.nowMs}`,
        });
        appendRepairRecord(`m32_repair:recreate_link@${opts.nowMs}`);
        actions.push({ pendingId: pending.id, action: issue.repairAction, detail: issue.detail });
      } else if (issue.repairAction === 'resolve_open_conflicts_by_decision_record') {
        const decision = diagDecision(state?.note ?? null);
        const open = db.all<{
          conflict_key: string; left_memory_id: string; left_revision: number;
          right_memory_id: string; right_revision: number;
        }>(
          `SELECT conflict_key, left_memory_id, left_revision, right_memory_id, right_revision
             FROM memory_conflicts WHERE status='open' AND (left_memory_id=? OR right_memory_id=?)`,
          pending.id, pending.id,
        );
        for (const c of open) {
          const other = c.left_memory_id === pending.id
            ? { memoryId: c.right_memory_id, revision: c.right_revision }
            : { memoryId: c.left_memory_id, revision: c.left_revision };
          if (decision === 'dismiss') {
            resolveConflict(db, {
              conflictKey: c.conflict_key, status: 'dismissed', resolutionKind: 'dismissed_unproven',
              resolution: other, resolvedBy: 'm32_pending_version_repair', nowMs: opts.nowMs,
              note: 'pending_confirmation_decision_repair',
            });
          } else if (decision === 'activate_independent') {
            resolveConflict(db, {
              conflictKey: c.conflict_key, status: 'resolved',
              resolutionKind: c.left_memory_id === pending.id ? 'kept_left' : 'kept_right',
              resolution: { memoryId: pending.id, revision: pending.revision },
              resolvedBy: 'm32_pending_version_repair', nowMs: opts.nowMs,
              note: 'pending_confirmation_decision_repair',
            });
          } else {
            resolveConflict(db, {
              conflictKey: c.conflict_key, status: 'resolved',
              resolutionKind: decision === 'apply_as_revision' ? 'new_version'
                : (c.left_memory_id === other.memoryId ? 'kept_left' : 'kept_right'),
              resolution: other, resolvedBy: 'm32_pending_version_repair', nowMs: opts.nowMs,
              note: 'pending_confirmation_decision_repair',
            });
          }
        }
        appendRepairRecord(`m32_repair:resolve_open_conflicts@${opts.nowMs}`);
        actions.push({ pendingId: pending.id, action: issue.repairAction, detail: issue.detail });
      } else if (
        issue.repairAction === 'move_appended_evidence_to_correct_revision'
        && issue.wrongRef !== undefined && issue.correctRef !== undefined
      ) {
        const pendingSources = db.all<{ event_id: number; role: string }>(
          'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id ASC',
          pending.id, pending.revision,
        ).map((s) => ({ eventId: s.event_id, role: s.role as MemorySourceRef['role'], quote: '' }));
        const batchKey = deterministicGroupKey(issue.wrongRef.memoryId, issue.wrongRef.revision, pendingSources);
        for (const s of pendingSources) {
          db.run(
            `DELETE FROM provenance_edges
              WHERE from_kind='memory_version' AND from_id=? AND to_kind='event' AND to_id=?`,
            `${issue.wrongRef.memoryId}#${issue.wrongRef.revision}`, String(s.eventId),
          );
          db.run(
            'DELETE FROM memory_evidence_members WHERE memory_id=? AND revision=? AND group_key=? AND event_id=?',
            issue.wrongRef.memoryId, issue.wrongRef.revision, batchKey, s.eventId,
          );
          db.run(
            'DELETE FROM memory_sources WHERE memory_id=? AND revision=? AND event_id=?',
            issue.wrongRef.memoryId, issue.wrongRef.revision, s.eventId,
          );
        }
        db.run(
          `DELETE FROM memory_evidence_groups
            WHERE memory_id=? AND revision=? AND group_key=?
              AND NOT EXISTS (SELECT 1 FROM memory_evidence_members x
                               WHERE x.memory_id=memory_evidence_groups.memory_id
                                 AND x.revision=memory_evidence_groups.revision
                                 AND x.group_key=memory_evidence_groups.group_key)`,
          issue.wrongRef.memoryId, issue.wrongRef.revision, batchKey,
        );
        appendEvidenceToVersion(db, {
          memoryId: issue.correctRef.memoryId, revision: issue.correctRef.revision,
          sources: pendingSources, nowMs: opts.nowMs, touchMemory: false,
        });
        // 独立证据身份按迁移后来源重算落盘（错误版与正确版）。
        evidenceSummary(db, issue.wrongRef.memoryId, issue.wrongRef.revision);
        evidenceSummary(db, issue.correctRef.memoryId, issue.correctRef.revision);
        db.run(
          `DELETE FROM memory_version_links
            WHERE from_memory_id=? AND from_revision=? AND to_memory_id=? AND to_revision=? AND link_kind='duplicate_of'`,
          pending.id, pending.revision, issue.wrongRef.memoryId, issue.wrongRef.revision,
        );
        const correctIsCurrent = db.get<{ revision: number }>(
          'SELECT revision FROM memories WHERE id=?', issue.correctRef.memoryId,
        )?.revision === issue.correctRef.revision;
        const repairMode = correctIsCurrent ? 'current' : 'historical';
        const repairNote = `pending_decision:append_evidence;decision_target:${issue.correctRef.memoryId}#${issue.correctRef.revision}`
          + `;decision_result:${issue.correctRef.memoryId}#${issue.correctRef.revision};decided_ms:${opts.nowMs}`
          + `;append_mode:${repairMode};m32_repair:move_appended_evidence@${opts.nowMs}`;
        recordVersionLink(db, {
          from: { memoryId: pending.id, revision: pending.revision },
          to: issue.correctRef,
          linkKind: 'duplicate_of', certainty: 'confirmed',
          evidenceEventId: pendingSources[0]?.eventId ?? null,
          createdBy: 'owner_pending_confirmation', nowMs: opts.nowMs,
          note: repairNote,
        });
        if (state !== undefined) {
          const base = (versionState(db, pending.id, pending.revision)?.note ?? '')
            .replace(/decision_target:[^;#]+#\d+/, `decision_target:${issue.correctRef.memoryId}#${issue.correctRef.revision}`)
            .replace(/decision_result:[^;#]+#\d+/, `decision_result:${issue.correctRef.memoryId}#${issue.correctRef.revision}`);
          const withRefs = base.includes('decision_target:')
            ? base
            : `${base.length > 0 ? `${base};` : ''}decision_target:${issue.correctRef.memoryId}#${issue.correctRef.revision}`
              + `;decision_result:${issue.correctRef.memoryId}#${issue.correctRef.revision}`;
          db.run(
            'UPDATE memory_version_states SET note=?, updated_ms=? WHERE memory_id=? AND revision=?',
            withRefs.includes('m32_repair:move_appended_evidence')
              ? withRefs
              : `${withRefs};append_mode:${repairMode};m32_repair:move_appended_evidence@${opts.nowMs}`,
            opts.nowMs, pending.id, pending.revision,
          );
        }
        actions.push({ pendingId: pending.id, action: issue.repairAction, detail: issue.detail });
      }
    }

    const after = diagnosePendingVersionConsistency(db, opts);
    return { before, actions, after };
  });
}
