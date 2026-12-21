import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DbAdapter } from './db';
import { UmcmError } from '../contracts/errors';
import { conversationScopeId, legacyConversationScopeId, parseConversationScopeId, canonicalConversationScopeId } from './identity';
import { normalizeStoredReceipt, encodeStoredReceipt } from './receipt';
import { rebuildMemoryFts } from './memory';

function isRecordReceipt(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

export const SCHEMA_VERSION = '008';
export const PREVIOUS_SCHEMA_VERSIONS = ['001', '002', '003', '004', '005', '006', '007'] as const;
/**
 * S5-M2.1 A02 / S5-M3.2：可写入本 schema 的最低程序版本（写入 meta，供旧程序与审计核对）。
 * 007 迁移把该标记从 schema006 时代的值推进到本值：只支持到 006 的旧程序
 * 既无法通过 schema_version 兼容检查，也无法通过本标记检查（双重阻断旧写）。
 */
export const MIN_WRITER_VERSION = '2.1-s5-m4.2-008';
/** schema007 时代写入的最低程序版本标记（显式保留原值，不得丢失）。 */
export const MIN_WRITER_VERSION_007 = '2.0-r2.1-s5-m3.2-007';
/** schema006 时代写入的最低程序版本标记；007 迁移据此判断是否可原地推进。 */
export const PREVIOUS_MIN_WRITER_VERSION = '2.0-r2.1-s5-m2.1-006';
/** schema005 时代写入的最低程序版本标记。 */
export const MIN_WRITER_VERSION_005 = '2.0-r2.1-s5-m2.1';
/**
 * 全部已知历史 min_writer 标记：迁移推进时只认这些值（或缺失）；
 * 未知更高标记保持原样，由启动核对拒绝写入，绝不把更高版本数据库降级标记。
 */
export const KNOWN_MIN_WRITER_VERSIONS = [
  MIN_WRITER_VERSION_005,
  PREVIOUS_MIN_WRITER_VERSION,
  MIN_WRITER_VERSION_007,
  MIN_WRITER_VERSION,
] as const;
export const FROZEN_SQL_SHA256 = '5980e7ab41cef11517e361c578c9d28bb2d5d73878fc6858a2f8f8aafd195869';

export type MigrationResult = { applied: boolean; schemaVersion: string; sqlSha256: string };

type ScopeRow = { id: string; scope_id: string; subject_key: string; status: string };

function compactReceipt(action: string, value: unknown): Record<string, unknown> {
  const source = value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { action: source.action ?? action.split('.')[1] ?? action };
  if (action.startsWith('task.')) {
    const task = source.task !== null && typeof source.task === 'object' ? (source.task as Record<string, unknown>) : source;
    if (typeof task.taskId === 'string') out.taskId = task.taskId;
    if (typeof task.revision === 'number') out.revision = task.revision;
  } else if (action.startsWith('memory.')) {
    for (const key of ['memoryId', 'revision', 'state', 'controlId'] as const) {
      if (typeof source[key] === 'string' || typeof source[key] === 'number') out[key] = source[key];
    }
  } else if (action.startsWith('project.')) {
    for (const key of ['projectId', 'status'] as const) if (typeof source[key] === 'string') out[key] = source[key];
  }
  return out;
}

function addIssue(db: DbAdapter, kind: string, objectType: string, objectId: string, detail: unknown, now: number): void {
  db.run(
    'INSERT INTO migration_issues(id,issue_kind,object_type,object_id,detail_json,created_ms) VALUES(?,?,?,?,?,?)',
    randomUUID(), kind, objectType, objectId, JSON.stringify(detail), now,
  );
}

function migrateConversationScopes(db: DbAdapter, now: number): void {
  const conversations = db.all<{ source_id: string; native_id: string }>('SELECT source_id,native_id FROM conversations');
  const canonical = new Map<string, { sourceId: string; conversationId: string }>();
  const legacy = new Map<string, { sourceId: string; conversationId: string }[]>();
  const native = new Map<string, { sourceId: string; conversationId: string }[]>();
  for (const c of conversations) {
    const pair = { sourceId: c.source_id, conversationId: c.native_id };
    canonical.set(conversationScopeId(pair.sourceId, pair.conversationId), pair);
    const old = legacyConversationScopeId(pair.sourceId, pair.conversationId);
    legacy.set(old, [...(legacy.get(old) ?? []), pair]);
    native.set(pair.conversationId, [...(native.get(pair.conversationId) ?? []), pair]);
  }
  const resolve = (scopeId: string): { pair: { sourceId: string; conversationId: string } | null; ambiguous: boolean } => {
    const parsed = parseConversationScopeId(scopeId);
    if (parsed !== null) return { pair: canonical.get(scopeId) ?? null, ambiguous: false };
    const candidates = [...(legacy.get(scopeId) ?? []), ...(native.get(scopeId) ?? [])]
      .filter((v, i, all) => all.findIndex((x) => x.sourceId === v.sourceId && x.conversationId === v.conversationId) === i);
    if (candidates.length === 1) return { pair: candidates[0]!, ambiguous: false };
    return { pair: null, ambiguous: candidates.length > 1 };
  };

  for (const row of db.all<ScopeRow>("SELECT id,scope_id,subject_key,status FROM memories WHERE scope='conversation'")) {
    const { pair, ambiguous } = resolve(row.scope_id);
    if (pair === null) {
      if (row.status === 'active') db.run("UPDATE memories SET status='review',updated_ms=? WHERE id=?", now, row.id);
      addIssue(db, ambiguous ? 'ambiguous_conversation_scope' : 'unresolved_conversation_scope', 'memory', row.id, { scopeId: row.scope_id }, now);
      continue;
    }
    const target = conversationScopeId(pair.sourceId, pair.conversationId);
    if (target === row.scope_id) continue;
    const collision = db.get<{ id: string }>(
      "SELECT id FROM memories WHERE scope='conversation' AND scope_id=? AND subject_key=? AND status='active' AND id<>?",
      target, row.subject_key, row.id,
    );
    if (collision !== undefined && row.status === 'active') {
      db.run("UPDATE memories SET status='review',updated_ms=? WHERE id=?", now, row.id);
      addIssue(db, 'conversation_scope_collision', 'memory', row.id, { from: row.scope_id, to: target, other: collision.id }, now);
      continue;
    }
    db.run('UPDATE memories SET scope_id=?,updated_ms=? WHERE id=?', target, now, row.id);
  }

  for (const row of db.all<{ id: string; scope_id: string }>("SELECT id,scope_id FROM memory_controls WHERE scope='conversation'")) {
    const { pair, ambiguous } = resolve(row.scope_id);
    if (pair === null) {
      addIssue(db, ambiguous ? 'ambiguous_conversation_scope' : 'unresolved_conversation_scope', 'memory_control', row.id, { scopeId: row.scope_id }, now);
      continue;
    }
    const target = conversationScopeId(pair.sourceId, pair.conversationId);
    if (target !== row.scope_id) db.run('UPDATE memory_controls SET scope_id=? WHERE id=?', target, row.id);
  }
}

function migrateEvidenceGroups(db: DbAdapter, now: number): void {
  db.run(
    `INSERT OR IGNORE INTO memory_evidence_groups(memory_id,revision,group_key,created_ms,invalid_ms,invalid_reason)
     SELECT memory_id,revision,'legacy-joint',MIN(?),NULL,NULL FROM memory_sources GROUP BY memory_id,revision`,
    now,
  );
  db.run(
    `INSERT OR IGNORE INTO memory_evidence_members(memory_id,revision,group_key,event_id,role)
     SELECT memory_id,revision,'legacy-joint',event_id,role FROM memory_sources`,
  );
}

/** F03：全部历史回执统一收敛为最小持久回执（001 原始、002 压缩、备份导入均走同一入口）。 */
function migrateReceipts(db: DbAdapter, now: number): void {
  const rows = db.all<{ source_id: string; operation_id: string; action: string; receipt_json: string }>(
    'SELECT source_id,operation_id,action,receipt_json FROM mutations',
  );
  for (const row of rows) {
    let parsed: unknown = {};
    try {
      parsed = JSON.parse(row.receipt_json) as unknown;
    } catch {
      parsed = {};
    }
    // M4.1 批量回执 v3 已是最小定位格式，不经单对象收敛（防清空 items）。
    if (isRecordReceipt(parsed) && parsed.v === 3) continue;
    const stored = normalizeStoredReceipt(row.action, parsed);
    if (stored === null) {
      // 无法定位对象身份的历史回执不得继续作为可重放业务内容；保留诊断并清空正文。
      addIssue(db, 'unresolvable_receipt', 'mutation', `${row.source_id}:${row.operation_id}`, { action: row.action }, now);
      db.run(
        'UPDATE mutations SET receipt_json=? WHERE source_id=? AND operation_id=?',
        encodeStoredReceipt({ v: 2, action: row.action.split('.')[1] ?? row.action, objectKind: 'memory', objectId: '' }),
        row.source_id,
        row.operation_id,
      );
      continue;
    }
    db.run(
      'UPDATE mutations SET receipt_json=? WHERE source_id=? AND operation_id=?',
      encodeStoredReceipt(stored),
      row.source_id,
      row.operation_id,
    );
  }
}

/**
 * F04：恢复约束前扫描 002 及更早数据库中的不合法关系。
 * 不静默删除历史资料：每条异常都写入 migration_issues 并保留原始行内容，
 * 同时按实际影响暂停不安全的派生数据使用（needsReview / 失效证据组 / review 记忆）。
 */
function scanInvalidRelations(db: DbAdapter, now: number): void {
  const taskRows = db.all<Record<string, unknown>>('SELECT * FROM task_sources');
  for (const r of taskRows) {
    const taskId = String(r.task_id);
    const eventId = Number(r.event_id);
    const fieldKey = String(r.field_key);
    const segment = String(r.segment);
    const problems: string[] = [];
    if (db.get('SELECT 1 FROM tasks WHERE id=?', taskId) === undefined) problems.push('task_missing');
    if (db.get('SELECT 1 FROM events WHERE id=?', eventId) === undefined) problems.push('event_missing');
    if (!['title', 'goal', 'state', 'progress', 'pending'].includes(fieldKey)) problems.push('field_key_invalid');
    if (!['whole', 'confirmed', 'uncertain', 'remaining', 'observedAtMs', 'needsReview', 'nextStep', 'blocking', 'needsObservation', 'unconfirmedAction'].includes(segment)) {
      problems.push('segment_invalid');
    }
    if (problems.length === 0) continue;
    addIssue(db, 'invalid_task_source', 'task_source', `${taskId}:${eventId}:${fieldKey}:${segment}`, { row: r, problems }, now);
    db.run('DELETE FROM task_sources WHERE task_id=? AND event_id=? AND field_key=? AND segment=?', taskId, eventId, fieldKey, segment);
    const task = db.get<{ progress_json: string; pending_json: string }>('SELECT progress_json,pending_json FROM tasks WHERE id=?', taskId);
    if (task !== undefined) {
      const progress = JSON.parse(task.progress_json) as Record<string, unknown>;
      progress.needsReview = true;
      db.run('UPDATE tasks SET progress_json=? WHERE id=?', JSON.stringify(progress), taskId);
    }
  }
  const groupRows = db.all<Record<string, unknown>>('SELECT * FROM memory_evidence_groups');
  for (const g of groupRows) {
    const memoryId = String(g.memory_id);
    const revision = Number(g.revision);
    const groupKey = String(g.group_key);
    if (db.get('SELECT 1 FROM memory_revisions WHERE memory_id=? AND revision=?', memoryId, revision) !== undefined) continue;
    addIssue(db, 'invalid_evidence_group', 'memory_evidence_group', `${memoryId}:${revision}:${groupKey}`, { row: g }, now);
    db.run('DELETE FROM memory_evidence_members WHERE memory_id=? AND revision=? AND group_key=?', memoryId, revision, groupKey);
    db.run('DELETE FROM memory_evidence_groups WHERE memory_id=? AND revision=? AND group_key=?', memoryId, revision, groupKey);
  }
  const memberRows = db.all<Record<string, unknown>>('SELECT * FROM memory_evidence_members');
  for (const m of memberRows) {
    const memoryId = String(m.memory_id);
    const revision = Number(m.revision);
    const groupKey = String(m.group_key);
    const eventId = Number(m.event_id);
    const role = String(m.role);
    const problems: string[] = [];
    if (db.get('SELECT 1 FROM memory_evidence_groups WHERE memory_id=? AND revision=? AND group_key=?', memoryId, revision, groupKey) === undefined) {
      problems.push('group_missing');
    }
    if (db.get('SELECT 1 FROM events WHERE id=?', eventId) === undefined) problems.push('event_missing');
    if (!['direct', 'support', 'correction'].includes(role)) problems.push('role_invalid');
    if (problems.length === 0) continue;
    addIssue(db, 'invalid_evidence_member', 'memory_evidence_member', `${memoryId}:${revision}:${groupKey}:${eventId}`, { row: m, problems }, now);
    db.run(
      'DELETE FROM memory_evidence_members WHERE memory_id=? AND revision=? AND group_key=? AND event_id=?',
      memoryId, revision, groupKey, eventId,
    );
    db.run(
      `UPDATE memory_evidence_groups SET invalid_ms=COALESCE(invalid_ms,?), invalid_reason=COALESCE(invalid_reason,'invalid_member')
       WHERE memory_id=? AND revision=? AND group_key=?`,
      now, memoryId, revision, groupKey,
    );
    db.run("UPDATE memories SET status='review', updated_ms=? WHERE id=? AND status='active'", now, memoryId);
  }
}

/**
 * F07：把残留的非规范会话身份收敛为唯一规范编码；控制歧义通过作用域扩展保守保护。
 */
function migrateCanonicalIdentities(db: DbAdapter, now: number): void {
  for (const row of db.all<{ id: string; scope_id: string }>("SELECT id,scope_id FROM memories WHERE scope='conversation'")) {
    const canonical = canonicalConversationScopeId(row.scope_id);
    if (canonical === null || canonical === row.scope_id) continue;
    const collision = db.get<{ id: string }>(
      "SELECT id FROM memories WHERE scope='conversation' AND scope_id=? AND subject_key=(SELECT subject_key FROM memories WHERE id=?) AND status='active' AND id<>?",
      canonical, row.id, row.id,
    );
    if (collision !== undefined) {
      db.run("UPDATE memories SET status='review',updated_ms=? WHERE id=? AND status='active'", now, row.id);
      addIssue(db, 'conversation_scope_collision', 'memory', row.id, { from: row.scope_id, to: canonical, other: collision.id }, now);
      continue;
    }
    db.run('UPDATE memories SET scope_id=?,updated_ms=? WHERE id=?', canonical, now, row.id);
  }
  const conversations = db.all<{ source_id: string; native_id: string }>('SELECT source_id,native_id FROM conversations');
  for (const row of db.all<{ id: string; scope_id: string; state: string }>(
    "SELECT id,scope_id,state FROM memory_controls WHERE scope='conversation'",
  )) {
    const canonical = canonicalConversationScopeId(row.scope_id);
    if (canonical !== null && canonical !== row.scope_id) {
      db.run('UPDATE memory_controls SET scope_id=? WHERE id=?', canonical, row.id);
      continue;
    }
    if (canonical !== null) continue;
    // 旧键或不可解析键：按「所有可能受影响的作用域」保守保护，不扩大至无关来源/主题。
    const candidates = conversations.filter(
      (c) => legacyConversationScopeId(c.source_id, c.native_id) === row.scope_id || c.native_id === row.scope_id,
    );
    const targets = candidates.length > 0
      ? candidates.map((c) => conversationScopeId(c.source_id, c.native_id))
      : ['*'];
    for (const scopeId of targets) {
      db.run(
        `INSERT INTO control_scope_expansions(control_id,scope,scope_id,reason,created_ms)
         VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`,
        row.id, 'conversation', scopeId, candidates.length > 0 ? 'ambiguous_legacy_scope' : 'unresolved_legacy_scope', now,
      );
    }
    addIssue(
      db,
      candidates.length > 0 ? 'ambiguous_control_scope' : 'unresolved_control_scope',
      'memory_control',
      row.id,
      { scopeId: row.scope_id, protectedScopes: targets },
      now,
    );
  }
}

/**
 * H01（3.6）：历史 Schema 003 数据的控制生命周期检测与处理。
 *
 * 规则：
 * - 能根据可信历史记录确定状态的，做确定性修复（全局代次分配状态不得倒退或重复）；
 * - 不能可靠恢复的（缺失释放代次、释放时间未知），保留原始数据、记录 migration_issues，
 *   并在受影响范围内实施保守保护（把未知释放代次钉在迁移时刻的代次上限，
 *   使迁移前建立的全部同目标记录都被抑制，迁移后的新写入仍可正常进行）；
 * - 禁止伪造缺失的历史生命周期信息：只写入可证明的下界/上界，并在 lifecycle_note 标明来源。
 */
function repairControlLifecycle(db: DbAdapter, now: number): void {
  const controls = db.all<{
    id: string;
    state: string;
    created_generation: number;
    released_generation: number | null;
  }>('SELECT id, state, created_generation, released_generation FROM memory_controls');
  if (controls.length === 0) {
    // 无控制：仍然建立代次分配状态，避免后续写入与历史行使用重复代次。
    const maxMem = db.get<{ m: number }>('SELECT COALESCE(MAX(control_generation),0) m FROM memories')?.m ?? 0;
    const raw = db.get<{ value: string }>("SELECT value FROM meta WHERE key='control_generation'")?.value;
    const current = raw === undefined ? 0 : Number(raw);
    const next = Math.max(Number.isSafeInteger(current) ? current : 0, maxMem);
    db.run("INSERT INTO meta(key,value) VALUES('control_generation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(next));
    return;
  }
  const maxMem = db.get<{ m: number }>('SELECT COALESCE(MAX(control_generation),0) m FROM memories')?.m ?? 0;
  const maxControl = controls.reduce(
    (m, c) => Math.max(m, c.created_generation, c.released_generation ?? 0),
    0,
  );
  const raw = db.get<{ value: string }>("SELECT value FROM meta WHERE key='control_generation'")?.value;
  const current = raw === undefined ? 0 : Number(raw);
  const ceiling = Math.max(Number.isSafeInteger(current) ? current : 0, maxMem, maxControl);
  db.run(
    "INSERT INTO meta(key,value) VALUES('control_generation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    String(ceiling),
  );

  for (const c of controls) {
    if (c.state !== 'released') continue;
    if (c.released_generation !== null && c.released_generation >= c.created_generation) continue;
    // 释放代次缺失或早于建立代次：无法可靠还原，保守保护并记录。
    db.run(
      'UPDATE memory_controls SET released_generation=?, lifecycle_note=? WHERE id=?',
      ceiling,
      'release_generation_unknown_conservative',
      c.id,
    );
    addIssue(db, 'control_release_generation_unknown', 'memory_control', c.id, {
      previousReleasedGeneration: c.released_generation,
      createdGeneration: c.created_generation,
      appliedConservativeGeneration: ceiling,
      effect: '迁移前建立的同目标记录一律抑制；迁移后新写入使用更高代次',
    }, now);
  }

  // 歧义保护缺失检测：migration_issues 记录过歧义作用域，但保护行不存在时按记录重建。
  const issues = db.all<{ object_id: string; detail_json: string }>(
    "SELECT object_id, detail_json FROM migration_issues WHERE issue_kind IN ('ambiguous_control_scope','unresolved_control_scope')",
  );
  for (const issue of issues) {
    const exists = db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM control_scope_expansions WHERE control_id=?',
      issue.object_id,
    )?.n ?? 0;
    if (exists > 0) continue;
    const control = db.get<{ id: string }>('SELECT id FROM memory_controls WHERE id=?', issue.object_id);
    if (control === undefined) continue;
    let protectedScopes: string[] = ['*'];
    try {
      const detail = JSON.parse(issue.detail_json) as { protectedScopes?: unknown };
      if (Array.isArray(detail.protectedScopes) && detail.protectedScopes.length > 0) {
        protectedScopes = detail.protectedScopes.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      /* 保留保守的 * */
    }
    for (const scopeId of protectedScopes) {
      db.run(
        `INSERT INTO control_scope_expansions(control_id,scope,scope_id,reason,created_ms)
         VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`,
        issue.object_id,
        'conversation',
        scopeId,
        'restored_from_migration_issue',
        now,
      );
    }
    addIssue(db, 'control_scope_expansion_restored', 'memory_control', issue.object_id, { protectedScopes }, now);
  }
}


/* ------------------------------ S5-M2.1 迁移005 回填 ------------------------------ */

/**
 * D02 回填：为每个已存在的事实版本建立版本级双时间记录。
 *
 * 只写入可由既有数据证明的内容：
 * - 记录时间 recorded_ms = memory_revisions.created_ms（可证明）；
 * - 旧版本被停止认可的时间 recognized_until_ms = 下一个 revision 的 created_ms（可证明）；
 * - 当前版本的事实区间取 memories 当前行，但确定性只按证据等级保守标注
 *   （explicit 用户确认 → exact；其余非空边界 → coarse；NULL → unknown）；
 * - 旧版本的事实区间一律 unknown：既有数据没有保存旧版本的独立事实区间，不得由当前行推断。
 * 缺失 revision 行的记忆只记录 migration_issues，不伪造版本。
 */
function backfillVersionStates(db: DbAdapter, now: number): void {
  const memories = db.all<{
    id: string; revision: number; status: string; evidence: string;
    valid_from_ms: number | null; valid_to_ms: number | null; updated_ms: number;
  }>('SELECT id, revision, status, evidence, valid_from_ms, valid_to_ms, updated_ms FROM memories ORDER BY id ASC');

  for (const m of memories) {
    const revs = db.all<{ revision: number; created_ms: number }>(
      'SELECT revision, created_ms FROM memory_revisions WHERE memory_id=? ORDER BY revision ASC',
      m.id,
    );
    if (revs.length === 0) {
      addIssue(db, 'missing_memory_revisions', 'memory', m.id, { revision: m.revision }, now);
      continue;
    }
    if (!revs.some((r) => r.revision === m.revision)) {
      addIssue(db, 'current_revision_missing', 'memory', m.id, { currentRevision: m.revision, stored: revs.map((r) => r.revision) }, now);
    }
    for (let i = 0; i < revs.length; i += 1) {
      const r = revs[i]!;
      const next = revs[i + 1];
      const isCurrent = r.revision === m.revision;
      if (isCurrent) {
        const fromCertainty = m.valid_from_ms === null ? 'unknown' : m.evidence === 'explicit' ? 'exact' : 'coarse';
        const toCertainty = m.valid_to_ms === null ? 'unknown' : m.evidence === 'explicit' ? 'exact' : 'coarse';
        const factStatus =
          m.status === 'active' ? 'asserted'
            : m.status === 'superseded' ? 'superseded'
              : m.status === 'expired' ? 'retracted'
                : 'pending_confirmation';
        const recognizedUntil =
          m.status === 'active' || m.status === 'review' ? null : m.updated_ms;
        db.run(
          `INSERT INTO memory_version_states(memory_id,revision,fact_from_ms,fact_from_certainty,fact_to_ms,fact_to_certainty,
             time_source,fact_status,recorded_ms,recognized_until_ms,change_kind,note,created_ms,updated_ms)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(memory_id,revision) DO NOTHING`,
          m.id, r.revision, m.valid_from_ms, fromCertainty, m.valid_to_ms, toCertainty,
          'backfill_from_current_row', factStatus, r.created_ms, recognizedUntil,
          r.revision === 1 ? 'initial' : 'revise',
          'migration_005_backfill: 当前版本事实区间取 memories 当前行，确定性按证据等级保守标注',
          now, now,
        );
      } else {
        db.run(
          `INSERT INTO memory_version_states(memory_id,revision,fact_from_ms,fact_from_certainty,fact_to_ms,fact_to_certainty,
             time_source,fact_status,recorded_ms,recognized_until_ms,change_kind,note,created_ms,updated_ms)
           VALUES(?,?,NULL,'unknown',NULL,'unknown',?,?,?,?,?,?,?,?)
           ON CONFLICT(memory_id,revision) DO NOTHING`,
          m.id, r.revision, 'backfill_unknown', 'superseded', r.created_ms,
          next !== undefined ? next.created_ms : null,
          r.revision === 1 ? 'initial' : 'revise',
          'migration_005_backfill: 旧版本没有独立事实区间记录，事实时间保持未知',
          now, now,
        );
      }
    }
  }
}

/**
 * D04 回填：只建立可证明的版本关系（同记忆内 revision 递增 → revises）。
 * 不生成任何跨记忆的替代/取代关系：既有数据无法证明两个记忆之间存在替代关系。
 * revision 出现空洞时只在相邻存在的版本之间建立关系，不跨空洞推断。
 */
function backfillVersionLinks(db: DbAdapter, now: number): void {
  const ids = db.all<{ memory_id: string }>('SELECT DISTINCT memory_id FROM memory_revisions ORDER BY memory_id ASC');
  for (const { memory_id } of ids) {
    const revs = db.all<{ revision: number }>(
      'SELECT revision FROM memory_revisions WHERE memory_id=? ORDER BY revision ASC',
      memory_id,
    );
    for (let i = 0; i + 1 < revs.length; i += 1) {
      const from = revs[i]!;
      const to = revs[i + 1]!;
      if (to.revision !== from.revision + 1) {
        addIssue(db, 'revision_gap_no_link', 'memory', memory_id, { from: from.revision, to: to.revision }, now);
        continue;
      }
      db.run(
        `INSERT INTO memory_version_links(from_memory_id,from_revision,to_memory_id,to_revision,link_kind,certainty,
           created_by,created_ms,note)
         VALUES(?,?,?,?,'revises','confirmed','migration_005_backfill',?,?)
         ON CONFLICT DO NOTHING`,
        memory_id, from.revision, memory_id, to.revision, now,
        '同记忆内 revision 递增，可由 memory_revisions 直接证明',
      );
    }
  }
}

/**
 * E01 回填：按既有 actor/kind/phase 确定性列建立事件来源分类。
 * 迁移前不存在召回账本，因此历史事件与召回内容的独立性无法验证：
 * certainty 一律 unknown，independent_of_recall 保持 1（没有已知重叠），不得声称已验证独立。
 */
function backfillEventSourceClass(db: DbAdapter, now: number): void {
  db.run(
    `INSERT INTO event_source_class(event_id,origin_kind,extract_eligible,independent_of_recall,certainty,classifier,basis_json,classified_ms)
     SELECT e.id,
       CASE
         WHEN e.actor='human' AND e.phase='visible' THEN 'user_message'
         WHEN e.actor='assistant' THEN 'assistant_reply'
         WHEN e.actor='tool' AND e.kind='tool_call' THEN 'tool_call'
         WHEN e.actor='tool' THEN 'tool_return'
         WHEN e.actor='host_synthetic' THEN 'host_synthetic'
         ELSE 'unknown'
       END,
       CASE WHEN e.actor='human' AND e.phase='visible' THEN e.auto_eligible ELSE 0 END,
       1,
       'unknown',
       'migration_005_backfill',
       json_object('actor', e.actor, 'phase', e.phase, 'kind', e.kind, 'autoEligible', e.auto_eligible),
       ?
     FROM events e
     WHERE true
     ON CONFLICT(event_id) DO NOTHING`,
    now,
  );
}

/**
 * E02 回填：把既有证据身份判定结果固化为权威表（与 evidence-identity.ts 同一规则）。
 * 内容重复只在 raw_sha256 相同且 occurred_ms 均已知且相同时判定；发生时间未知不合并。
 */
function backfillEvidenceIdentity(db: DbAdapter, now: number): void {
  db.run(
    `INSERT INTO evidence_identity_map(event_id,identity_key,content_key,canonical_event_id,duplicate_of,independent,basis,updated_ms)
     SELECT e.id,
            'ev:' || e.source_id || char(0) || e.conversation_id || char(0) || e.event_key,
            CASE WHEN e.occurred_ms IS NULL THEN NULL ELSE 'raw:' || e.raw_sha256 || char(0) || e.occurred_ms END,
            NULL, NULL, 1, 'migration_005_backfill', ?
       FROM events e
      WHERE true
      ON CONFLICT(event_id) DO NOTHING`,
    now,
  );
  // 内容重复：同 content_key 取最小 event_id 为规范身份，其余标记 duplicate_of。
  const dupes = db.all<{ event_id: number; content_key: string }>(
    `SELECT event_id, content_key FROM evidence_identity_map
      WHERE content_key IS NOT NULL ORDER BY content_key ASC, event_id ASC`,
  );
  const canonical = new Map<string, number>();
  for (const row of dupes) {
    const first = canonical.get(row.content_key);
    if (first === undefined) {
      canonical.set(row.content_key, row.event_id);
      db.run('UPDATE evidence_identity_map SET canonical_event_id=? WHERE event_id=?', row.event_id, row.event_id);
    } else {
      db.run(
        'UPDATE evidence_identity_map SET canonical_event_id=?, duplicate_of=?, independent=0 WHERE event_id=?',
        first, first, row.event_id,
      );
    }
  }
}

function addColumnIfMissing(db: DbAdapter, table: string, column: string, definition: string): void {
  const cols = db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (cols.some((c) => c.name === column)) return;
  db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** 迁移006 的执行结果：用于审计「列是本次新增」还是「列已存在（改版 005 数据库）」。 */
export type Migration006Outcome = {
  addedColumns: string[];
  preexistingColumns: string[];
  statements: number;
};

const ADD_COLUMN_RE = /^ALTER\s+TABLE\s+([A-Za-z_][A-Za-z0-9_]*)\s+ADD\s+COLUMN\s+([A-Za-z_][A-Za-z0-9_]*)\s+[\s\S]+$/i;

/** 按语句切分迁移 SQL：先去掉整行 `--` 注释，再按 `;` 拆分；006.sql 不含字符串字面量。 */
function splitMigrationStatements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/**
 * 迁移006 执行器：可重复检查，不产生 duplicate column 错误。
 *
 * - `ALTER TABLE ... ADD COLUMN ...`：先按 PRAGMA table_info 预检，列已存在则跳过
 *   （已经使用改版 005 的数据库走这条路径），不关闭任何约束；
 * - 其余语句（CREATE INDEX IF NOT EXISTS）原样执行，索引已存在时由 SQLite 幂等处理。
 */
export function execMigration006(db: DbAdapter, sql: string): Migration006Outcome {
  const outcome: Migration006Outcome = { addedColumns: [], preexistingColumns: [], statements: 0 };
  for (const statement of splitMigrationStatements(sql)) {
    const match = ADD_COLUMN_RE.exec(statement);
    if (match !== null) {
      const table = match[1]!;
      const column = match[2]!;
      const cols = db.all<{ name: string }>(`PRAGMA table_info(${table})`);
      if (cols.some((c) => c.name === column)) {
        outcome.preexistingColumns.push(`${table}.${column}`);
        continue;
      }
      db.run(statement);
      outcome.addedColumns.push(`${table}.${column}`);
      outcome.statements += 1;
      continue;
    }
    db.exec(statement);
    outcome.statements += 1;
  }
  return outcome;
}

/** 冻结 001.sql 原样执行；002.sql 只做版本化增量扩展。 */
export function migrate(db: DbAdapter, migrationsDir: string): MigrationResult {
  const sqlPath = join(migrationsDir, '001.sql');
  const sql = readFileSync(sqlPath);
  const sqlSha256 = createHash('sha256').update(sql).digest('hex');
  if (sqlSha256 !== FROZEN_SQL_SHA256) {
    throw new UmcmError('STORE_UNAVAILABLE', 'migrations/001.sql 与冻结哈希不一致', 'sql_hash_mismatch');
  }
  const hasMeta = db.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'");
  const now = Date.now();
  if (hasMeta === undefined) {
    // X06: 001 全量在单事务内安装，中断整体回滚；若发现旧版非事务安装的半截状态
    // （meta 缺失但 001 表已存在）：全部为空才清理重装，有数据则明确拒绝不销毁。
    const existingTables=db.all<{name:string}>("SELECT name FROM sqlite_master WHERE type IN ('table','index') AND name NOT LIKE 'sqlite_%'").map(r=>r.name);
    const known001=new Set(['sources','projects','conversations','events','event_payloads','event_conflicts','erased_event_keys','blobs','event_attachments','memories','memory_revisions','memory_sources','memory_controls','extraction_runs','tasks','task_sources','usage','mutations','event_fts','memory_fts']);
    const present=existingTables.filter(n=>known001.has(n));
    if(present.length>0){
      let hasData=false;
      for(const t of present){ if(t==='event_fts'||t==='memory_fts') continue; const c=db.get<{n:number}>(`SELECT COUNT(*) AS n FROM "${t}"`); if((c?.n??0)>0){hasData=true;break;} }
      if(hasData) throw new UmcmError('STORE_UNAVAILABLE',`检测到初始化半截状态（meta 缺失但表 ${present.join(',')} 含数据），拒绝自动销毁，请人工恢复`,'init_half_state');
      db.transaction(()=>{ for(const t of [...present].reverse()) db.exec(`DROP TABLE IF EXISTS "${t}"`); });
    }
    db.transaction(() => {
      db.exec(sql.toString('utf8'));
      db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'schema_version', '001');
      db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'db_id', randomUUID());
      db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'restore_epoch', randomUUID());
      db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'memory_revision', '1');
      db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'config_version', '1');
      db.run('INSERT INTO meta(key,value) VALUES(?,?)', 'created_ms', String(now));
    });
  } else {
    const row = db.get<{ value: string }>("SELECT value FROM meta WHERE key='schema_version'");
    if (row === undefined || (row.value !== SCHEMA_VERSION && !(PREVIOUS_SCHEMA_VERSIONS as readonly string[]).includes(row.value))) {
      throw new UmcmError('STORE_UNAVAILABLE', '数据库 schema_version 与本程序不兼容，拒绝写入', 'schema_incompatible');
    }
  }

  const schemaAt = (): string => db.get<{ value: string }>("SELECT value FROM meta WHERE key='schema_version'")?.value ?? '000';
  const below = (target: number): boolean => Number(schemaAt()) < target;
  let applied = hasMeta === undefined;
  if (below(2)) {
    const sql2 = readFileSync(join(migrationsDir, '002.sql'), 'utf8');
    db.transaction(() => {
      db.exec(sql2);
      migrateConversationScopes(db, now);
      migrateEvidenceGroups(db, now);
      migrateReceipts(db, now);
      db.run("INSERT INTO meta(key,value) VALUES('schema_version','002') ON CONFLICT(key) DO UPDATE SET value='002'");
    });
    applied = true;
  }
  if (below(3)) {
    const sql3 = readFileSync(join(migrationsDir, '003.sql'), 'utf8');
    db.transaction(() => {
      // 先修复不合法关系（保留诊断证据），再恢复约束；任一步失败整体回滚。
      scanInvalidRelations(db, now);
      db.exec(sql3);
      addColumnIfMissing(db, 'memories', 'control_generation', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'memory_controls', 'created_generation', 'INTEGER NOT NULL DEFAULT 0');
      addColumnIfMissing(db, 'memory_controls', 'released_generation', 'INTEGER');
      migrateReceipts(db, now);
      migrateCanonicalIdentities(db, now);
      db.run("INSERT INTO meta(key,value) VALUES('schema_version','003') ON CONFLICT(key) DO UPDATE SET value='003'");
    });
    applied = true;
  }
  if (below(4)) {
    const sql4 = readFileSync(join(migrationsDir, '004.sql'), 'utf8');
    db.transaction(() => {
      db.exec(sql4);
      addColumnIfMissing(db, 'memory_controls', 'released_ms', 'INTEGER');
      addColumnIfMissing(db, 'memory_controls', 'lifecycle_note', 'TEXT');
      repairControlLifecycle(db, now);
      db.run("INSERT INTO meta(key,value) VALUES('schema_version','004') ON CONFLICT(key) DO UPDATE SET value='004'");
    });
    applied = true;
  }
  if (below(5)) {
    const sql5 = readFileSync(join(migrationsDir, '005.sql'), 'utf8');
    db.transaction(() => {
      db.exec(sql5);
      backfillVersionStates(db, now);
      backfillVersionLinks(db, now);
      backfillEventSourceClass(db, now);
      backfillEvidenceIdentity(db, now);
      db.run("INSERT INTO meta(key,value) VALUES('schema_version','005') ON CONFLICT(key) DO UPDATE SET value='005'");
      // 中间态标记写本时代的值：中断在 005 后重跑仍可逐级推进，不提前宣称 007 写入资格。
      db.run(
        "INSERT INTO meta(key,value) VALUES('min_writer_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        MIN_WRITER_VERSION_005,
      );
    });
    applied = true;
  }
  if (below(6)) {
    const sql6 = readFileSync(join(migrationsDir, '006.sql'), 'utf8');
    db.transaction(() => {
      const outcome = execMigration006(db, sql6);
      db.run("INSERT INTO meta(key,value) VALUES('schema_version','006') ON CONFLICT(key) DO UPDATE SET value='006'");
      // 版本兼容：只在标记缺失或仍是上一正式 M2.1 发行包写入的值时推进；
      // 更高的未知标记保持原样，由下面的启动核对拒绝写入（不得把更高版本的数据库降级标记）。
      const minWriter = db.get<{ value: string }>("SELECT value FROM meta WHERE key='min_writer_version'")?.value;
      if (minWriter === undefined || (KNOWN_MIN_WRITER_VERSIONS as readonly string[]).includes(minWriter)) {
        db.run(
          "INSERT INTO meta(key,value) VALUES('min_writer_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          PREVIOUS_MIN_WRITER_VERSION,
        );
      }
      // 审计：记录 006 的列来源（本次新增 / 已存在），供「改版 005 数据库 → 006」复核。
      db.run(
        "INSERT INTO meta(key,value) VALUES('schema_006_columns',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        JSON.stringify({ added: outcome.addedColumns, preexisting: outcome.preexistingColumns }),
      );
    });
    applied = true;
  }
  if (below(7)) {
    // S5-M3.2 迁移007（用户正式授权，仅实体身份/别名/来源有效性/冲突待确认/必要索引）：
    // 只建空表与索引，不在升级事务内回填（大库升级有界，回填显式分批触发）；
    // 全部 IF NOT EXISTS，中断回滚后重跑或表已存在而 schema 仍为 006 时可重复检查。
    const sql7 = readFileSync(join(migrationsDir, '007.sql'), 'utf8');
    db.transaction(() => {
      const preexisting = db.all<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type='table'
           AND name IN ('entities','entity_aliases','entity_conflicts','entity_lifecycle_events','entity_backfill_runs')`,
      ).map((r) => r.name);
      db.exec(sql7);
      db.run("INSERT INTO meta(key,value) VALUES('schema_version','007') ON CONFLICT(key) DO UPDATE SET value='007'");
      const minWriter = db.get<{ value: string }>("SELECT value FROM meta WHERE key='min_writer_version'")?.value;
      if (minWriter === undefined || (KNOWN_MIN_WRITER_VERSIONS as readonly string[]).includes(minWriter)) {
        db.run(
          "INSERT INTO meta(key,value) VALUES('min_writer_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          MIN_WRITER_VERSION_007,
        );
      }
      // 审计：记录 007 表是本次新建还是已存在（中断恢复/部分预建复核）。
      db.run(
        "INSERT INTO meta(key,value) VALUES('schema_007_tables',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        JSON.stringify({ preexisting }),
      );
    });
    applied = true;
  }
  if (below(8)) {
    // M4.2 迁移008（用户明确批准修订版）：归纳身份/维护队列/扫描运行/依赖语义。
    // 单事务 DDL + meta 同提交；形同约束不一致明确诊断，不以 IF NOT EXISTS 当成功。
    const sql8 = readFileSync(join(migrationsDir, '008.sql'), 'utf8');
    db.transaction(() => {
      const preexisting = db.all<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type='table'
           AND name IN ('consolidation_identities','maintenance_queue','maintenance_runs')`,
      ).map((r) => r.name);
      if (preexisting.length > 0) {
        // 部分预建：核对关键列，约束不一致拒绝而非静默接受。
        const cols = (t: string): string[] => db.all<{ name: string }>(`PRAGMA table_info(${t})`).map((r) => r.name);
        const need: Record<string, string[]> = {
          consolidation_identities: ['id','identity_key','facet_key','current_memory_id','verified_revision','verified_fingerprint','state','change_generation'],
          maintenance_queue: ['id','dedupe_key','identity_id','target_generation','restore_epoch','state','claim_token'],
          maintenance_runs: ['id','kind','scope','scope_id','cursor_memory_id','watermark_ms','status'],
        };
        for (const t of preexisting) {
          const have = new Set(cols(t));
          const missing = (need[t] ?? []).filter((c) => !have.has(c));
          if (missing.length > 0) {
            throw new UmcmError('STORE_UNAVAILABLE', `迁移008 预建表 ${t} 缺列 ${missing.join(',')}，约束不一致拒绝迁移`, 'schema008_shape_mismatch');
          }
        }
      }
      const linkCols = new Set(db.all<{ name: string }>('PRAGMA table_info(memory_version_links)').map((r) => r.name));
      if (linkCols.has('dep_role') || linkCols.has('dep_required') || linkCols.has('dep_state')) {
        if (!(linkCols.has('dep_role') && linkCols.has('dep_required') && linkCols.has('dep_state'))) {
          throw new UmcmError('STORE_UNAVAILABLE', '迁移008 依赖列部分预建，约束不一致拒绝迁移', 'schema008_shape_mismatch');
        }
        // 三列已存在（中断恢复）：跳过 ADD COLUMN 段，只建表/索引/触发器。
        const head = sql8.split('-- 精确依赖语义扩展')[0] as string;
        const tail = sql8.slice(sql8.indexOf('CREATE INDEX IF NOT EXISTS idx_mvl_dep_to'));
        db.exec(head);
        db.exec(tail);
      } else {
        db.exec(sql8);
      }
      db.run("INSERT INTO meta(key,value) VALUES('schema_version','008') ON CONFLICT(key) DO UPDATE SET value='008'");
      const minWriter = db.get<{ value: string }>("SELECT value FROM meta WHERE key='min_writer_version'")?.value;
      if (minWriter === undefined || (KNOWN_MIN_WRITER_VERSIONS as readonly string[]).includes(minWriter)) {
        db.run(
          "INSERT INTO meta(key,value) VALUES('min_writer_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          MIN_WRITER_VERSION,
        );
      }
      db.run(
        "INSERT INTO meta(key,value) VALUES('schema_008_tables',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        JSON.stringify({ preexisting }),
      );
    });
    applied = true;
  }
  // A02：每次启动都核对最低写入程序版本；只读打开（readOnly）路径不经过本函数。
  const minWriter = db.get<{ value: string }>("SELECT value FROM meta WHERE key='min_writer_version'");
  if (minWriter !== undefined && minWriter.value !== MIN_WRITER_VERSION) {
    throw new UmcmError('STORE_UNAVAILABLE', '数据库要求的最低写入程序版本与本程序不一致，拒绝写入', 'writer_version_incompatible');
  }
  // 每次启动都重建自动索引：只索引 active + auto_recall，避免关闭自动召回的记录进入自动索引。
  rebuildMemoryFts(db);
  // M4.2：预热归纳身份索引，使召回查询次数首轮即恒定（有界批量加载）。
  try {
    const { identityByMemory } = require('./observation') as typeof import('./observation');
    identityByMemory(db, '__warm__');
  } catch { /* 旧库无归纳表时跳过 */ }
  return { applied, schemaVersion: SCHEMA_VERSION, sqlSha256 };
}
