import { DbAdapter } from './db';
import { Store } from './store';
import { hasValidEvidenceGroup } from './memory';
import { revokeEntitySource } from './entity';
import { propagateObservationChange } from './observation';

/** 事件被遗忘控制撤下资格时写入 events.extract_error 的标记前缀（不改冻结 SQL）。 */
export const REVOKED_MARK = 'forget_control:';

export type RevokeResult = { memoriesAffected: string[]; tasksAffected: string[]; changed: boolean };

type TaskSourceRow = { task_id: string; field_key: string; segment: string };

function parseObject(json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * U04：撤销以指定事件为必要来源的派生。
 * 记忆按证据组共同依赖判定：组内任一成员失效，该组整体失效；仍有另一完整组时记忆保持 active。
 * 任务按字段段判定：仅失去最后来源的字段段撤下内容，任何证据依赖变化都推进 revision。
 */
export function revokeDerivedForEvent(
  db: DbAdapter,
  store: Store,
  eventId: number,
  nowMs = Date.now(),
  bumpMemoryRevision = true,
): RevokeResult {
  const memoriesAffected: string[] = [];
  const tasksAffected = new Set<string>();
  let changed = false;

  // R03：撤销覆盖全部受影响版本（含 M3.2 向历史版本追加的证据与 superseded 历史记忆），
  // 不只当前 revision/active。旧版只失效证据组并删该版来源映射，保留历史与来源记录；
  // review/关认可动作仍只限当前版（下方 revision=当前版判定）。
  const groups = db.all<{ memory_id: string; revision: number; group_key: string; invalid_ms: number | null }>(
    `SELECT DISTINCT g.memory_id,g.revision,g.group_key,grp.invalid_ms AS invalid_ms
       FROM memory_evidence_members g
       JOIN memories m ON m.id=g.memory_id
       LEFT JOIN memory_evidence_groups grp
         ON grp.memory_id=g.memory_id AND grp.revision=g.revision AND grp.group_key=g.group_key
      WHERE g.event_id=?`,
    eventId,
  );
  for (const g of groups) {
    const upd = db.run(
      `UPDATE memory_evidence_groups SET invalid_ms=COALESCE(invalid_ms,?),invalid_reason=COALESCE(invalid_reason,?)
       WHERE memory_id=? AND revision=? AND group_key=? AND invalid_ms IS NULL`,
      nowMs, `event_revoked:${eventId}`, g.memory_id, g.revision, g.group_key,
    );
    const del = db.run('DELETE FROM memory_sources WHERE memory_id=? AND revision=? AND event_id=?', g.memory_id, g.revision, eventId);
    // 幂等：组已失效且来源已删时重复撤销不报告 changed。
    if (upd.changes > 0 || del.changes > 0) changed = true;
    const mem = db.get<{ id: string; revision: number; source_required: number; status: string }>(
      'SELECT id,revision,source_required,status FROM memories WHERE id=?', g.memory_id);
    if (mem?.status === 'active' && mem.revision === g.revision && mem.source_required === 1
      && !hasValidEvidenceGroup(db, g.memory_id, g.revision)) {
      db.run("UPDATE memories SET status='review',updated_ms=? WHERE id=? AND status='active'", nowMs, g.memory_id);
      db.run('DELETE FROM memory_fts WHERE memory_id=?', g.memory_id);
      // S5-M2.1 D02：失去真人直接证据后，该版本不再被认可为当前认识（记录时间维度关闭）。
      // 事实区间与记录时间本身不变：这是「不再确认」，不是「事实被改写」。
      // R16：note 编码撤销前 fact_status，知识时点历史查询可如实还原当时状态，
      // 不伪造；旧数据无 from: 后缀时历史查询如实报 pending_confirmation。
      const prior = db.get<{ fact_status: string }>(
        'SELECT fact_status FROM memory_version_states WHERE memory_id=? AND revision=?',
        g.memory_id, g.revision,
      );
      db.run(
        `UPDATE memory_version_states
            SET fact_status='pending_confirmation',
                recognized_until_ms=COALESCE(recognized_until_ms, ?),
                note=COALESCE(note,'') || ' evidence_revoked:' || ? || ':from:' || ?,
                updated_ms=?
          WHERE memory_id=? AND revision=?`,
        nowMs, String(eventId), prior?.fact_status ?? 'unknown', nowMs, g.memory_id, g.revision,
      );
      memoriesAffected.push(g.memory_id);
    }
  }
  // 兼容迁移前或异常缺失组元数据的来源映射：不得凭猜测继续自动使用。
  const orphan = db.all<{ memory_id: string; revision: number; cur_revision: number; status: string; source_required: number; role: string }>(
    `SELECT DISTINCT ms.memory_id,ms.revision,m.revision AS cur_revision,m.status,m.source_required,ms.role
       FROM memory_sources ms JOIN memories m ON m.id=ms.memory_id
      WHERE ms.event_id=?
        AND NOT EXISTS (SELECT 1 FROM memory_evidence_members g
                         WHERE g.memory_id=ms.memory_id AND g.revision=ms.revision AND g.event_id=ms.event_id)`,
    eventId,
  );
  for (const o of orphan) {
    // Hotfix2 R26 遗留证据保守重建：只恢复可从原始记录证明的信息。
    // - 可证明直证：原来源映射 role=direct/correction + 事件为真人可见
    //   消息 + 来源分类 user_message 且独立于召回 + 版本状态
    //   evidence_event_id 指向该事件（加入时间=版本记录时间可证明）；
    // - 已知派生：分类为助手/工具/宿主合成/派生/召回块或独立性=0；
    // - 其余为未知：保留留档与历史可见，但角色降 support、不计独立、
    //   加入时间标记 unknown（created_ms 仅为不晚于撤销的下界占位，
    //   evidence-identity 据 group_key 前缀保守计数，不虚构确定性）。
    const revCreated = db.get<{ created_ms: number }>(
      'SELECT created_ms FROM memory_revisions WHERE memory_id=? AND revision=?',
      o.memory_id, o.revision,
    );
    const vstate = db.get<{ recorded_ms: number; evidence_event_id: number | null }>(
      'SELECT recorded_ms,evidence_event_id FROM memory_version_states WHERE memory_id=? AND revision=?',
      o.memory_id, o.revision,
    );
    const ev = db.get<{ actor: string; phase: string; received_ms: number; occurred_ms: number | null }>(
      'SELECT actor,phase,received_ms,occurred_ms FROM events WHERE id=?', eventId,
    );
    let cls: { origin_kind: string; independent_of_recall: number } | undefined;
    try {
      cls = db.get<{ origin_kind: string; independent_of_recall: number }>(
        'SELECT origin_kind,independent_of_recall FROM event_source_class WHERE event_id=?', eventId,
      );
    } catch { cls = undefined; }
    const derivedOrigins = new Set([
      'assistant_reply', 'tool_call', 'tool_return', 'host_synthetic',
      'umcm_recall_block', 'umcm_tool_return', 'host_summary', 'derived',
    ]);
    const knownDirect = (o.role === 'direct' || o.role === 'correction')
      && ev?.actor === 'human' && ev?.phase === 'visible'
      && cls?.origin_kind === 'user_message' && cls?.independent_of_recall === 1
      && vstate?.evidence_event_id === eventId;
    const derived = cls !== undefined
      && (derivedOrigins.has(cls.origin_kind) || cls.independent_of_recall === 0);
    const provenance = knownDirect ? `known-${o.role}` : derived ? 'derived' : 'unknown';
    const groupKey = `orphan-legacy-${provenance}:${eventId}`;
    const boundMs = vstate?.recorded_ms ?? revCreated?.created_ms ?? ev?.occurred_ms ?? nowMs;
    const createdMs = Math.min(boundMs, nowMs);
    db.run(
      `INSERT OR IGNORE INTO memory_evidence_groups
         (memory_id,revision,group_key,created_ms,invalid_ms,invalid_reason)
       VALUES(?,?,?,?,?,?)`,
      o.memory_id, o.revision, groupKey, createdMs, nowMs,
      `event_revoked:${eventId}:orphan_legacy:${provenance}:joined_at_${knownDirect ? 'known' : 'unknown'}`,
    );
    db.run(
      `INSERT OR IGNORE INTO memory_evidence_members
         (memory_id,revision,group_key,event_id,role)
       VALUES(?,?,?,?,?)`,
      o.memory_id, o.revision, groupKey, eventId, knownDirect ? o.role : 'support',
    );
    const del = db.run('DELETE FROM memory_sources WHERE memory_id=? AND revision=? AND event_id=?', o.memory_id, o.revision, eventId);
    if (del.changes === 0) continue;
    changed = true;
    if (o.status === 'active' && o.cur_revision === o.revision && o.source_required === 1) {
      db.run("UPDATE memories SET status='review',updated_ms=? WHERE id=? AND status='active'", nowMs, o.memory_id);
      db.run('DELETE FROM memory_fts WHERE memory_id=?', o.memory_id);
      const prior = db.get<{ fact_status: string }>(
        'SELECT fact_status FROM memory_version_states WHERE memory_id=? AND revision=?',
        o.memory_id, o.revision,
      );
      db.run(
        `UPDATE memory_version_states
            SET fact_status='pending_confirmation',
                recognized_until_ms=COALESCE(recognized_until_ms, ?),
                note=COALESCE(note,'') || ' evidence_revoked:' || ? || ':from:' || ? || ':orphan_legacy',
                updated_ms=?
          WHERE memory_id=? AND revision=?`,
        nowMs, String(eventId), prior?.fact_status ?? 'unknown', nowMs, o.memory_id, o.revision,
      );
      if (!memoriesAffected.includes(o.memory_id)) memoriesAffected.push(o.memory_id);
    }
  }

  const taskFields = db.all<TaskSourceRow>('SELECT task_id,field_key,segment FROM task_sources WHERE event_id=?', eventId);
  for (const tf of taskFields) {
    db.run('DELETE FROM task_sources WHERE task_id=? AND event_id=? AND field_key=? AND segment=?', tf.task_id, eventId, tf.field_key, tf.segment);
    changed = true;
    tasksAffected.add(tf.task_id);
    const left = db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM task_sources WHERE task_id=? AND field_key=? AND segment=?',
      tf.task_id, tf.field_key, tf.segment,
    );
    if ((left?.n ?? 0) > 0) continue;
    const task = db.get<{ title: string; goal: string; state: string; progress_json: string; pending_json: string }>(
      'SELECT title,goal,state,progress_json,pending_json FROM tasks WHERE id=?', tf.task_id,
    );
    if (task === undefined) continue;
    if (tf.field_key === 'title') {
      db.run("UPDATE tasks SET title='[待确认]',updated_ms=? WHERE id=?", nowMs, tf.task_id);
    } else if (tf.field_key === 'goal') {
      db.run("UPDATE tasks SET goal='[待确认]',updated_ms=? WHERE id=?", nowMs, tf.task_id);
    } else if (tf.field_key === 'state') {
      db.run("UPDATE tasks SET state='paused',updated_ms=? WHERE id=? AND state<>'paused'", nowMs, tf.task_id);
    } else if (tf.field_key === 'progress') {
      const progress = parseObject(task.progress_json);
      const whole = tf.segment === 'whole';
      if (whole) {
        progress.confirmed = []; progress.uncertain = []; progress.remaining = []; delete progress.observedAtMs;
      } else if (tf.segment === 'observedAtMs') delete progress.observedAtMs;
      else if (['confirmed', 'uncertain', 'remaining'].includes(tf.segment)) progress[tf.segment] = [];
      else delete progress[tf.segment];
      progress.needsReview = true;
      db.run('UPDATE tasks SET progress_json=?,updated_ms=? WHERE id=?', JSON.stringify(progress), nowMs, tf.task_id);
    } else if (tf.field_key === 'pending') {
      const pending = parseObject(task.pending_json);
      if (tf.segment === 'whole') {
        delete pending.nextStep; delete pending.blocking; delete pending.unconfirmedAction;
      } else if (tf.segment !== 'needsObservation') delete pending[tf.segment];
      pending.needsObservation = true;
      db.run('UPDATE tasks SET pending_json=?,updated_ms=? WHERE id=?', JSON.stringify(pending), nowMs, tf.task_id);
    }
  }
  for (const taskId of tasksAffected) {
    db.run(
      `UPDATE tasks SET revision=revision+1,updated_ms=?,
         last_confirmed_event_id=CASE WHEN last_confirmed_event_id=? THEN NULL ELSE last_confirmed_event_id END
       WHERE id=?`,
      nowMs, eventId, taskId,
    );
  }

  // R04：实体/别名来源生命周期与统一撤销链联动（必须在事件行删除前执行，
  // 否则 FK ON DELETE SET NULL 销毁联结）。覆盖 erase/supersede/forget/backup。
  const entityResult = revokeEntitySource(db, { eventId }, { nowMs });
  if (entityResult.revokedAliasIds.length > 0 || entityResult.revokedEntityIds.length > 0) changed = true;

  // M4.2 F03：事件撤销同事务传播归纳失效（删除/级联前捕获）。
  const obsChanged = propagateObservationChange(db, store, {
    eventIds: [eventId], memoryIds: memoriesAffected,
    entityIds: entityResult.revokedEntityIds,
    reason: 'source_revoked', nowMs, hardInvalidate: true,
  });
  for (const id of obsChanged) if (!memoriesAffected.includes(id)) memoriesAffected.push(id);
  if (obsChanged.size > 0) changed = true;
  if (changed && bumpMemoryRevision) store.bumpMemoryRevision();
  return { memoriesAffected, tasksAffected: [...tasksAffected], changed };
}

/** 事件是否已被遗忘控制撤下自动使用资格。 */
export function isRevokedEvent(db: DbAdapter, eventId: number): boolean {
  const row = db.get<{ extract_error: string | null }>('SELECT extract_error FROM events WHERE id=?', eventId);
  return row !== undefined && row.extract_error !== null && row.extract_error.startsWith(REVOKED_MARK);
}
