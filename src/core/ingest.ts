import { createHash } from 'node:crypto';
import { gunzipSync, gzipSync } from 'node:zlib';
import { DbAdapter } from './db';
import { Store } from './store';
import { toSpaced, truncateUtf8 } from './tokenize';
import {
  CommittedItem,
  EventEnvelope,
  IngestBatch,
  IngestReceipt,
  LIMITS,
  isHumanCandidate,
} from '../contracts/events';
import { UmcmError, invalid } from '../contracts/errors';
import { revokeDerivedForEvent } from './revoke';
import { classifyIngestEvent } from './source-class';
import { extractRecallMeta } from './structured-meta';

export type PreparedEvent = {
  envelope: EventEnvelope;
  raw: Buffer;
  codec: 'raw' | 'gzip';
  payload: Buffer;
  spaced: string | null;
  indexPartial: 0 | 1;
};

export type IngestOptions = {
  /** 测试用故障注入：COMMIT 前立即强杀本进程（E03）。 */
  killBeforeCommit?: boolean;
  nowMs?: number;
};

function decodeBase64Strict(value: string): Buffer {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    throw invalid('rawBase64 不是合法 base64');
  }
  const buf = Buffer.from(value, 'base64');
  if (buf.toString('base64') !== value) throw invalid('rawBase64 不是规范 base64');
  return buf;
}

/** 单条事件的压缩与索引准备（原文字节已知；供批次与受控导入共用）。 */
export function prepareEventFromBytes(
  envelope: EventEnvelope,
  raw: Buffer,
  maxBytes: number = LIMITS.maxSingleEventBytes,
): PreparedEvent {
  if (raw.length > maxBytes) {
    throw new UmcmError('PAYLOAD_TOO_LARGE', `单条事件原文超过 ${maxBytes} 字节上限`);
  }
  const digest = createHash('sha256').update(raw).digest('hex');
  if (digest !== envelope.rawSha256) {
    throw new UmcmError('INVALID_HASH', `事件 ${envelope.eventKey} 的 rawSha256 与实际字节不符`);
  }
  let codec: 'raw' | 'gzip' = 'raw';
  let payload = raw;
  if (raw.length >= LIMITS.gzipMinBytes) {
    const gz = gzipSync(raw, { level: 6 });
    if (gz.length < raw.length) {
      codec = 'gzip';
      payload = gz;
    }
  }
  let spaced: string | null = null;
  let indexPartial: 0 | 1 = 0;
  if (envelope.text !== undefined && envelope.text !== null && envelope.text.length > 0) {
    const cut = truncateUtf8(envelope.text, LIMITS.maxIndexBytesPerEvent);
    indexPartial = cut.truncated ? 1 : 0;
    spaced = toSpaced(cut.text);
    if (spaced.length === 0) spaced = null;
  }
  return { envelope, raw, codec, payload, spaced, indexPartial };
}

/** §2.3 第1步：解码、哈希校验、压缩与索引准备，全部在事务外完成。 */
export function prepareEvents(batch: IngestBatch): PreparedEvent[] {
  let total = 0;
  const prepared: PreparedEvent[] = [];
  for (const envelope of batch.events) {
    const raw = decodeBase64Strict(envelope.rawBase64);
    const p = prepareEventFromBytes(envelope, raw, LIMITS.maxSingleEventBytes);
    total += raw.length;
    if (total > LIMITS.maxBatchDecodedBytes) {
      throw new UmcmError('PAYLOAD_TOO_LARGE', `批次解码原文超过 ${LIMITS.maxBatchDecodedBytes} 字节上限`);
    }
    prepared.push(p);
  }
  return prepared;
}

export function decompressPayload(codec: string, payload: Buffer | Uint8Array): Buffer {
  const buf = Buffer.from(payload as Uint8Array);
  return codec === 'gzip' ? Buffer.from(gunzipSync(buf)) : buf;
}

function resolveCheckpoint(
  current: string | null,
  target: string | undefined,
  base: string | null | undefined,
): { next: string | null; status: 'advanced' | 'unchanged' | 'conflict' } {
  if (target === undefined) return { next: current, status: 'unchanged' };
  if (target === current) return { next: current, status: 'unchanged' };
  if (base === undefined) {
    // 未提供 base：只有当前为空才允许推进，避免把未知游标覆盖
    return current === null ? { next: target, status: 'advanced' } : { next: current, status: 'conflict' };
  }
  if (base === current) return { next: target, status: 'advanced' };
  return { next: current, status: 'conflict' };
}

/**
 * §2.3 统一摄入事务。全部持久结果（新增/重复/抑制/已登记冲突）齐备后才返回回执，
 * 调用方在返回后 ACK；COMMIT 前崩溃整体回滚。
 */
export function ingestBatch(db: DbAdapter, store: Store, batch: IngestBatch, opts: IngestOptions = {}): IngestReceipt {
  if (store.source(batch.sourceId) === undefined) {
    throw new UmcmError('NOT_FOUND', 'sourceId 未注册');
  }
  return commitPrepared(db, store, batch, prepareEvents(batch), opts);
}

/** 事务内提交已准备好的事件（批次与受控导入共用同一条事务路径）。 */
export function commitPrepared(
  db: DbAdapter,
  store: Store,
  batch: IngestBatch,
  prepared: PreparedEvent[],
  opts: IngestOptions = {},
): IngestReceipt {
  if (store.source(batch.sourceId) === undefined) {
    throw new UmcmError('NOT_FOUND', 'sourceId 未注册');
  }
  const now = opts.nowMs ?? Date.now();

  const receipt = db.transaction((): IngestReceipt => {
    const conv = store.ensureConversation(batch.sourceId, batch.conversationId);
    const committed: CommittedItem[] = [];
    let sawConflict = false;
    let revisionTouched = false;
    let latestMs = conv.last_event_ms ?? 0;

    for (const p of prepared) {
      const e = p.envelope;
      const erased = db.get<{ event_key: string }>(
        'SELECT event_key FROM erased_event_keys WHERE source_id=? AND conversation_id=? AND event_key=?',
        e.sourceId,
        e.conversationId,
        e.eventKey,
      );
      if (erased !== undefined) {
        committed.push({ eventKey: e.eventKey, eventId: null, status: 'suppressed' });
        continue;
      }

      const existing = store.event(e.sourceId, e.conversationId, e.eventKey);
      if (existing !== undefined) {
        if (existing.raw_sha256 === e.rawSha256 && existing.raw_encoding === e.rawEncoding) {
          committed.push({ eventKey: e.eventKey, eventId: existing.id, status: 'duplicate' });
          continue;
        }
        // 同键异内容：不覆盖原件，异体入 event_conflicts（§2.1/§2.3）
        const dup = db.get<{ id: number }>(
          'SELECT id FROM event_conflicts WHERE event_id=? AND raw_sha256=? AND raw_encoding=?',
          existing.id,
          e.rawSha256,
          e.rawEncoding,
        );
        let conflictId: number;
        if (dup !== undefined) {
          conflictId = dup.id;
        } else {
          const r = db.run(
            `INSERT INTO event_conflicts(event_id,raw_encoding,raw_sha256,raw_len,codec,raw,received_ms)
             VALUES(?,?,?,?,?,?,?)`,
            existing.id,
            e.rawEncoding,
            e.rawSha256,
            p.raw.length,
            p.codec,
            p.payload,
            now,
          );
          conflictId = r.lastInsertRowid;
        }
        sawConflict = true;
        committed.push({ eventKey: e.eventKey, eventId: existing.id, status: 'conflict', conflictId });
        continue;
      }

      // 新事件：判定是否已被更新的修订抢先 supersede（乱序修订，不允许恢复为当前版本）
      const newer = db.get<{ id: number }>(
        'SELECT id FROM events WHERE source_id=? AND conversation_id=? AND supersedes_key=? LIMIT 1',
        e.sourceId,
        e.conversationId,
        e.eventKey,
      );
      const isCurrent = newer === undefined ? 1 : 0;
      if (isCurrent === 0) revisionTouched = true;
      const humanCandidate = isHumanCandidate(e);
      const autoEligible = humanCandidate && isCurrent === 1 ? 1 : 0;
      const extractStatus =
        humanCandidate && isCurrent === 1 && batch.mode !== 'historical_import' ? 'pending' : 'none';

      const ins = db.run(
        `INSERT INTO events(source_id,conversation_id,event_key,native_seq,turn_key,occurred_ms,supersedes_key,
           is_current,received_ms,kind,native_type,actor,phase,raw_encoding,raw_sha256,raw_len,text,
           index_partial,auto_eligible,extract_status)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        e.sourceId,
        e.conversationId,
        e.eventKey,
        e.nativeSeq ?? null,
        e.turnKey ?? null,
        e.occurredAtMs ?? null,
        e.supersedesEventKey ?? null,
        isCurrent,
        now,
        e.kind,
        e.nativeType,
        e.actor,
        e.phase,
        e.rawEncoding,
        e.rawSha256,
        p.raw.length,
        e.text ?? null,
        p.indexPartial,
        autoEligible,
        extractStatus,
      );
      const eventId = ins.lastInsertRowid;
      db.run('INSERT INTO event_payloads(event_id,codec,raw) VALUES(?,?,?)', eventId, p.codec, p.payload);

      // S5-M2.1 E01/L02：摄入即分类。自身召回内容、工具回执与宿主合成内容不得进入提取，
      // 派生自召回的事件不得作为独立证据。
      classifyIngestEvent(db, {
        eventId,
        sourceId: e.sourceId,
        conversationId: e.conversationId,
        actor: e.actor,
        phase: e.phase,
        kind: e.kind,
        text: e.text ?? null,
        autoEligible,
        nowMs: now,
        // L03：只在原文是 canonical_json 且含固定键名时才有值；否则保持 undefined。
        meta: extractRecallMeta(p.raw, e.rawEncoding),
      });

      // §2.1：agent/inbox/spliced 暂存事件与 host_synthetic 合成事件保留原文，但不进入发言索引；
      // 仅所有者审计扫描可检索（§6.1）。工具正文仍入索引，查询时按 includeTools 显式启用。
      const indexable = isCurrent === 1 && p.spaced !== null && e.phase !== 'staging' && e.actor !== 'host_synthetic';
      if (indexable) {
        db.run('INSERT INTO event_fts(rowid,event_id,spaced) VALUES(?,?,?)', eventId, eventId, p.spaced);
      }

      if (e.attachments !== undefined) {
        for (const a of e.attachments) {
          db.run(
            `INSERT INTO event_attachments(event_id,native_id,declared_sha256,mime,byte_len,status)
             VALUES(?,?,?,?,?,'missing')
             ON CONFLICT(event_id,native_id) DO NOTHING`,
            eventId,
            a.nativeId,
            a.sha256 ?? null,
            a.mime ?? null,
            a.size ?? null,
          );
        }
      }

      // 处理本事件对旧版本的修订
      if (e.supersedesEventKey !== undefined) {
        revisionTouched = true;
        const target = store.event(e.sourceId, e.conversationId, e.supersedesEventKey);
        if (target !== undefined && target.is_current === 1) {
          db.run('UPDATE events SET is_current=0, auto_eligible=0 WHERE id=?', target.id);
          db.run('DELETE FROM event_fts WHERE rowid=?', target.id);
          // §4.4/§8.1 E09：被 supersede 的旧版本不再作为记忆/任务的有效来源，派生内容按来源撤销
          revokeDerivedForEvent(db, store, target.id, now);
        }
      }

      const occurred = e.occurredAtMs ?? now;
      if (occurred > latestMs) latestMs = occurred;
      committed.push({ eventKey: e.eventKey, eventId, status: 'new' });
    }

    const cp = resolveCheckpoint(conv.checkpoint, batch.checkpoint, batch.checkpointBase);
    if (cp.status === 'advanced') {
      db.run('UPDATE conversations SET checkpoint=? WHERE source_id=? AND native_id=?', cp.next, batch.sourceId, batch.conversationId);
    }
    if (latestMs > 0) store.touchConversation(batch.sourceId, batch.conversationId, latestMs);
    // 来源编辑/撤销变化增加 memory_revision（每批至多一次；普通新事件追加不增加）
    if (revisionTouched) store.bumpMemoryRevision();
    if (sawConflict || cp.status === 'conflict') {
      store.degradeCoverage(batch.sourceId, batch.conversationId);
    }

    if (opts.killBeforeCommit === true) {
      // 真实强杀：事务尚未 COMMIT，进程立即消失（E03）
      process.kill(process.pid, 'SIGKILL');
    }

    const coverage = (store.conversation(batch.sourceId, batch.conversationId)?.coverage ?? 'unknown') as IngestReceipt['archiveCoverage'];
    return {
      batchId: batch.batchId,
      dbId: store.dbId(),
      // A04：双端对账需要显式代次；普通重启不变，恢复/切换后改变
      restoreEpoch: store.restoreEpoch(),
      committed,
      checkpoint: cp.next ?? undefined,
      checkpointStatus: cp.status,
      archiveCoverage: coverage,
    };
  });

  return receipt;
}
