import { DbAdapter } from './db';
import { Store } from './store';
import { UmcmError } from '../contracts/errors';
import { revokeDerivedForEvent } from './revoke';
import { propagateObservationChange } from './observation';

export type EraseResult = {
  eventId: number;
  eventKey: string;
  erasedAttachments: number;
  /** A14：删除后不再被任何事件引用的 blob 记录（配额已回收；对应 CAS 文件由 doctor/清理流程回收）。 */
  prunedBlobs: string[];
  memoriesAffected: string[];
  tasksAffected: string[];
  memoryRevision: number;
};

/**
 * §2.3 唯一管理事务：物理删除单个事件。
 * 顺序：撤销派生（记忆必要来源、任务字段组）→ 写 erased_event_keys → 删除索引/原文/异体/引用（外键级联）
 * → 精确释放提取执行记录引用 → 回收无引用 blob 记录。禁止裸 DELETE 路径。
 *
 * A12/A14：派生撤销与遗忘控制路径共用同一实现（revokeDerivedForEvent），
 * 避免两条路径对「字段组是否已无来源」「progress/pending 是否同清」给出不同语义；
 * 提取记录释放按精确事件身份判定，不再使用 event_ids_json 的子串包含匹配。
 */
export function eraseEvent(db: DbAdapter, store: Store, eventId: number): EraseResult {
  const row = store.eventById(eventId);
  if (row === undefined) throw new UmcmError('NOT_FOUND', '事件不存在');

  return db.transaction(() => {
    const nowMs = Date.now();
    // 1/2. 撤销派生：记忆必要来源与任务字段组（与遗忘控制同一实现，bump 由本函数统一处理）
    // M4.2 F03：删除前捕获受影响归纳并同步降级，不依赖 FK CASCADE 后反查。
    propagateObservationChange(db, store, {
      eventIds: [eventId], reason: 'source_erased', nowMs, hardInvalidate: true,
    });
    const revoke = revokeDerivedForEvent(db, store, eventId, nowMs, false);
    const memoryIds = revoke.memoriesAffected;
    const taskIds = revoke.tasksAffected;

    // 3. 附件引用：登记的引用先取出（事件行删除后 event_attachments 由外键级联清理）
    const attachmentRows = db.all<{ native_id: string; blob_hash: string | null }>(
      'SELECT native_id, blob_hash FROM event_attachments WHERE event_id=?',
      eventId,
    );
    const erasedAttachments = attachmentRows.length;

    // 4. 抑制键 + 索引 + 事件行（payload/conflict/attachment 由 ON DELETE CASCADE 清理）
    db.run(
      'INSERT INTO erased_event_keys(source_id,conversation_id,event_key,erased_ms) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
      row.source_id,
      row.conversation_id,
      row.event_key,
      nowMs,
    );
    db.run('DELETE FROM event_fts WHERE rowid=?', eventId);
    db.run('DELETE FROM events WHERE id=?', eventId);

    // 5. 共享附件回收：只有不再被任何事件引用的 blob 记录才回收，绝不误删共享附件
    const prunedBlobs: string[] = [];
    for (const h of new Set(attachmentRows.map((a) => a.blob_hash).filter((h): h is string => h !== null))) {
      const still = db.get<{ n: number }>('SELECT COUNT(*) n FROM event_attachments WHERE blob_hash=?', h);
      if ((still?.n ?? 0) > 0) continue;
      db.run('DELETE FROM blobs WHERE sha256=?', h);
      prunedBlobs.push(h);
    }

    // 6. 精确释放仍被该事件占用的提取执行记录引用（按解析后的精确成员判定，禁止子串匹配）
    for (const run of db.all<{ id: string; event_ids_json: string }>(
      "SELECT id, event_ids_json FROM extraction_runs WHERE state IN ('running','retry')",
    )) {
      let members: unknown;
      try {
        members = JSON.parse(run.event_ids_json) as unknown;
      } catch {
        continue; // 结构不可解析：不强行动作，交由后续诊断
      }
      if (!Array.isArray(members) || !members.includes(eventId)) continue;
      db.run(
        "UPDATE events SET extract_status='pending', extract_run_id=NULL, extract_available_ms=? WHERE extract_run_id=?",
        nowMs,
        run.id,
      );
      db.run(
        "UPDATE extraction_runs SET state='retry', finished_ms=?, last_error='member_erased' WHERE id=?",
        nowMs,
        run.id,
      );
    }

    const revision = store.bumpMemoryRevision();
    return {
      eventId,
      eventKey: row.event_key,
      erasedAttachments,
      prunedBlobs,
      memoriesAffected: memoryIds,
      tasksAffected: taskIds,
      memoryRevision: revision,
    };
  });
}
