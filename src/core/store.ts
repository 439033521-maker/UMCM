import { randomUUID } from 'node:crypto';
import { DbAdapter, SqlParam } from './db';
import { UmcmError, invalid } from '../contracts/errors';

export const CORE_SOURCE_ID = 'umcm-core';

export type SourceRow = {
  id: string;
  host: string;
  profile: string;
  version: string | null;
  created_ms: number;
  capabilities_json: string;
};

export type ConversationRow = {
  source_id: string;
  native_id: string;
  project_id: string | null;
  title: string | null;
  last_event_ms: number | null;
  checkpoint: string | null;
  coverage: string;
};

export type EventRow = {
  id: number;
  source_id: string;
  conversation_id: string;
  event_key: string;
  native_seq: number | null;
  turn_key: string | null;
  occurred_ms: number | null;
  supersedes_key: string | null;
  is_current: number;
  received_ms: number;
  kind: string;
  native_type: string;
  actor: string;
  phase: string;
  raw_encoding: string;
  raw_sha256: string;
  raw_len: number;
  text: string | null;
  index_partial: number;
  auto_eligible: number;
  extract_status: string;
  extract_error?: string | null;
  extract_run_id?: string | null;
  extract_attempts?: number;
};

/** D1 Store：原始事件、会话来源、游标、附件、索引的唯一写入口（§1.1）。 */
export class Store {
  constructor(readonly db: DbAdapter) {}

  meta(key: string): string | undefined {
    return this.db.get<{ value: string }>('SELECT value FROM meta WHERE key=?', key)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.run('INSERT INTO meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, value);
  }

  memoryRevision(): number {
    return Number(this.meta('memory_revision') ?? '1');
  }

  /** §3：来源编辑/删除、记忆、遗忘控制、任务、项目变更均增加；普通新事件追加不增加。 */
  bumpMemoryRevision(): number {
    const next = this.memoryRevision() + 1;
    this.setMeta('memory_revision', String(next));
    return next;
  }

  dbId(): string {
    return this.meta('db_id') ?? 'unknown';
  }

  /**
   * A04：数据库历史代次。普通重启保持不变；恢复旧备份或切换数据根必须生成新值。
   * 不得用 PID、启动时间或临时连接推断回滚——代次是显式持久事实。
   */
  restoreEpoch(): string {
    return this.meta('restore_epoch') ?? 'unknown';
  }

  /** 首次启动补写代次（升级前的旧库没有该键）。已存在时保持不变。 */
  ensureRestoreEpoch(): string {
    const cur = this.meta('restore_epoch');
    if (cur !== undefined && cur.length > 0) return cur;
    const next = randomUUID();
    this.setMeta('restore_epoch', next);
    return next;
  }

  /** 恢复/切换时生成新代次（调用方负责与恢复事务一起落盘）。 */
  bumpRestoreEpoch(): string {
    const next = randomUUID();
    this.setMeta('restore_epoch', next);
    return next;
  }

  source(sourceId: string): SourceRow | undefined {
    return this.db.get<SourceRow>('SELECT * FROM sources WHERE id=?', sourceId);
  }

  /** Core 自身注册来源（§3：用于自身提取请求和 CLI mutation）。 */
  ensureCoreSource(): void {
    this.db.transaction(() => {
      if (this.source(CORE_SOURCE_ID) === undefined) {
        this.db.run(
          'INSERT INTO sources(id,host,profile,version,created_ms,capabilities_json) VALUES(?,?,?,?,?,?)',
          CORE_SOURCE_ID,
          'umcm',
          'core',
          '2.0.0-s1',
          Date.now(),
          '{}',
        );
      }
    });
  }

  registerSource(input: {
    sourceId: string;
    host: string;
    profile: string;
    version?: string | null;
    capabilities?: Record<string, unknown>;
  }): { sourceId: string; created: boolean; capabilities: Record<string, unknown> } {
    if (!/^[^\u0000-\u001f]{1,512}$/.test(input.sourceId)) throw invalid('sourceId 非法');
    if (input.host.length === 0 || input.host.length > 256) throw invalid('host 非法');
    if (input.profile.length === 0 || input.profile.length > 256) throw invalid('profile 非法');
    const caps = input.capabilities ?? {};
    if (typeof caps !== 'object' || caps === null || Array.isArray(caps)) throw invalid('capabilities 必须是对象');
    const capsJson = JSON.stringify(caps);
    if (capsJson.length > 8192) throw invalid('capabilities 超过长度上限');
    return this.db.transaction(() => {
      const existing = this.source(input.sourceId);
      if (existing === undefined) {
        this.db.run(
          'INSERT INTO sources(id,host,profile,version,created_ms,capabilities_json) VALUES(?,?,?,?,?,?)',
          input.sourceId,
          input.host,
          input.profile,
          input.version ?? null,
          Date.now(),
          capsJson,
        );
        return { sourceId: input.sourceId, created: true, capabilities: caps };
      }
      // host/profile 不可偷换（§10.1）
      if (existing.host !== input.host || existing.profile !== input.profile) {
        throw new UmcmError('OPERATION_CONFLICT', '已注册来源的 host/profile 不可变更');
      }
      this.db.run('UPDATE sources SET version=?, capabilities_json=? WHERE id=?', input.version ?? null, capsJson, input.sourceId);
      return { sourceId: input.sourceId, created: false, capabilities: caps };
    });
  }

  conversation(sourceId: string, conversationId: string): ConversationRow | undefined {
    return this.db.get<ConversationRow>(
      'SELECT * FROM conversations WHERE source_id=? AND native_id=?',
      sourceId,
      conversationId,
    );
  }

  ensureConversation(sourceId: string, conversationId: string): ConversationRow {
    const existing = this.conversation(sourceId, conversationId);
    if (existing !== undefined) return existing;
    this.db.run('INSERT INTO conversations(source_id,native_id) VALUES(?,?)', sourceId, conversationId);
    return this.conversation(sourceId, conversationId) as ConversationRow;
  }

  event(sourceId: string, conversationId: string, eventKey: string): EventRow | undefined {
    return this.db.get<EventRow>(
      'SELECT * FROM events WHERE source_id=? AND conversation_id=? AND event_key=?',
      sourceId,
      conversationId,
      eventKey,
    );
  }

  eventById(eventId: number): EventRow | undefined {
    return this.db.get<EventRow>('SELECT * FROM events WHERE id=?', eventId);
  }

  unresolvedConflicts(sourceId?: string, conversationId?: string): number {
    if (sourceId !== undefined && conversationId !== undefined) {
      const row = this.db.get<{ n: number }>(
        `SELECT COUNT(*) n FROM event_conflicts c JOIN events e ON e.id=c.event_id
         WHERE c.resolved_ms IS NULL AND e.source_id=? AND e.conversation_id=?`,
        sourceId,
        conversationId,
      );
      return row?.n ?? 0;
    }
    const row = this.db.get<{ n: number }>('SELECT COUNT(*) n FROM event_conflicts WHERE resolved_ms IS NULL');
    return row?.n ?? 0;
  }

  /** 覆盖状态：只有证明无缺失且冲突已处理才能 complete_range；无证明保持 unknown。 */
  degradeCoverage(sourceId: string, conversationId: string): void {
    this.db.run(
      "UPDATE conversations SET coverage='partial' WHERE source_id=? AND native_id=? AND coverage!='partial'",
      sourceId,
      conversationId,
    );
  }

  setCoverage(sourceId: string, conversationId: string, coverage: 'complete_range' | 'partial' | 'unknown'): void {
    this.db.run('UPDATE conversations SET coverage=? WHERE source_id=? AND native_id=?', coverage, sourceId, conversationId);
  }

  touchConversation(sourceId: string, conversationId: string, lastEventMs: number): void {
    this.db.run(
      'UPDATE conversations SET last_event_ms=CASE WHEN last_event_ms IS NULL OR last_event_ms<? THEN ? ELSE last_event_ms END WHERE source_id=? AND native_id=?',
      lastEventMs,
      lastEventMs,
      sourceId,
      conversationId,
    );
  }

  run(sql: string, ...params: SqlParam[]): { changes: number; lastInsertRowid: number } {
    return this.db.run(sql, ...params);
  }
}

export function newId(): string {
  return randomUUID();
}
