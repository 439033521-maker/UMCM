/**
 * S5-RC R06：整源证据导出的分批读取与流式输出。
 *
 * 背景：原实现一次性 `SELECT * FROM events` 取回全部行，再逐行查询 event_payloads 并
 * 同步 JSON.stringify 后整块写出，10 万事件规模下会在单个事件循环 tick 内阻塞约 3.5 秒，
 * 并把全部行与全部 payload 常驻内存（压力峰值 RSS 约 859 MiB）。
 *
 * 本模块保持导出内容、字段、顺序与 NDJSON 格式逐字节不变，只改变取数与写出方式：
 *   1. 专用只读连接（不复用召回的只读连接，避免与召回事务互相干扰）；
 *   2. 显式 BEGIN 取得稳定读快照（WAL 下不阻塞写入），保证整次导出看到同一快照；
 *   3. keyset 分页（`id > ? ORDER BY id ASC LIMIT n`），每批只保留 n 行；
 *   4. 需要 raw 时按批的 id 区间一次性批量取 payload，而不是逐行查询；
 *   5. 每批写出后按背压等待 drain，并主动让出事件循环，避免健康检查与召回被饿死。
 *
 * 完整性：只有在全部批次写完且连接正常关闭时才允许调用方写出「完成」trailer；
 * 任何异常都通过抛出 ExportAbortedError 让调用方销毁响应，绝不产生「看起来完整」的产物。
 */
import { DbAdapter } from './db';

export const EXPORT_BATCH_SIZE = 500;

export type ExportFilter = {
  sourceId?: string;
  conversationId?: string;
  includeRaw: boolean;
};

export type ExportProgress = {
  batches: number;
  rows: number;
  lastId: number;
};

export class ExportAbortedError extends Error {
  constructor(readonly reason: string) {
    super(`导出中止：${reason}`);
    this.name = 'ExportAbortedError';
  }
}

type EventRow = Record<string, unknown>;

export type ExportLineInput = {
  row: EventRow;
  rawBase64?: string;
};

/** 与原实现逐字段一致的导出行（顺序即 JSON 键顺序，不得调整）。 */
export function formatExportLine({ row, rawBase64 }: ExportLineInput): string {
  const eventId = Number(row.id);
  return JSON.stringify({
    eventRef: {
      sourceId: row.source_id,
      conversationId: row.conversation_id,
      eventKey: row.event_key,
      eventId,
    },
    kind: row.kind,
    actor: row.actor,
    phase: row.phase,
    nativeType: row.native_type,
    occurredAtMs: row.occurred_ms,
    receivedAtMs: row.received_ms,
    isCurrent: row.is_current === 1,
    indexPartial: row.index_partial === 1,
    rawEncoding: row.raw_encoding,
    rawSha256: row.raw_sha256,
    rawLen: row.raw_len,
    text: row.text,
    rawBase64,
  });
}

export type StreamExportOptions = {
  /** 数据库文件路径（导出专用只读连接）。 */
  dbPath: string;
  filter: ExportFilter;
  /** 写出一批数据；返回 false 表示需要等待背压。 */
  write: (chunk: string) => boolean;
  /** 背压等待（通常是 response 的 drain）。 */
  waitDrain: () => Promise<void>;
  /** 每批之间让出事件循环。 */
  yieldToEventLoop: () => Promise<void>;
  /** 客户端是否已断开。 */
  isAborted: () => boolean;
  batchSize?: number;
  onProgress?: (p: ExportProgress) => void;
};

export type StreamExportResult = {
  rows: number;
  batches: number;
};

/**
 * 以分批 + 流式方式导出全部匹配事件（id 升序）。
 * 成功返回导出条数；任何失败抛出 ExportAbortedError（调用方必须销毁响应）。
 */
export async function streamEventsNdjson(opts: StreamExportOptions): Promise<StreamExportResult> {
  const batchSize = opts.batchSize !== undefined && opts.batchSize > 0 ? Math.floor(opts.batchSize) : EXPORT_BATCH_SIZE;
  const db = new DbAdapter(opts.dbPath, { readOnly: true });
  let open = true;
  let inTx = false;
  try {
    db.applyPragmas();
    // 稳定读快照：整次导出看到同一份数据，避免分批读取期间写入导致行缺失或重复。
    db.raw.exec('BEGIN');
    inTx = true;

    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.filter.sourceId !== undefined) {
      where.push('source_id=?');
      params.push(opts.filter.sourceId);
    }
    if (opts.filter.conversationId !== undefined) {
      where.push('conversation_id=?');
      params.push(opts.filter.conversationId);
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')} AND id > ?` : 'WHERE id > ?';
    const pageStmt = db.raw.prepare(
      `SELECT * FROM events ${whereSql} ORDER BY id ASC LIMIT ${batchSize}`,
    );
    const payloadStmt = opts.filter.includeRaw
      ? db.raw.prepare('SELECT event_id, codec, raw FROM event_payloads WHERE event_id >= ? AND event_id <= ?')
      : undefined;
    const decompress = opts.filter.includeRaw
      ? (await import('./ingest')).decompressPayload
      : undefined;

    let lastId = 0;
    let rows = 0;
    let batches = 0;
    for (;;) {
      if (opts.isAborted()) throw new ExportAbortedError('客户端已断开');
      const page = pageStmt.all(...params, lastId) as EventRow[];
      if (page.length === 0) break;
      const firstId = Number(page[0]?.id);
      const endId = Number(page[page.length - 1]?.id);
      if (!Number.isFinite(firstId) || !Number.isFinite(endId) || endId <= lastId) {
        throw new ExportAbortedError('事件 id 序列不单调，无法保证导出顺序与完整性');
      }

      let payloads: Map<number, { codec: string; raw: Buffer }> | undefined;
      if (payloadStmt !== undefined && decompress !== undefined) {
        payloads = new Map();
        const pr = payloadStmt.all(firstId, endId) as { event_id: number; codec: string; raw: Buffer }[];
        for (const p of pr) payloads.set(Number(p.event_id), { codec: p.codec, raw: p.raw as Buffer });
      }

      const lines: string[] = new Array(page.length);
      for (let i = 0; i < page.length; i += 1) {
        const row = page[i]!;
        const eventId = Number(row.id);
        let rawBase64: string | undefined;
        if (payloads !== undefined && decompress !== undefined) {
          const payload = payloads.get(eventId);
          if (payload !== undefined) rawBase64 = decompress(payload.codec, payload.raw).toString('base64');
        }
        lines[i] = formatExportLine({ row, rawBase64 });
      }
      // 每批一个分块：行内 JSON 与换行语义与原实现完全一致。
      const chunk = `${lines.join('\n')}\n`;
      if (!opts.write(chunk)) await opts.waitDrain();
      rows += page.length;
      batches += 1;
      lastId = endId;
      opts.onProgress?.({ batches, rows, lastId });
      // 即使客户端消费很快也必须让出事件循环，避免健康检查/召回被导出饿死。
      await opts.yieldToEventLoop();
    }

    db.raw.exec('COMMIT');
    inTx = false;
    db.close();
    open = false;
    return { rows, batches };
  } catch (err) {
    if (inTx) {
      try {
        db.raw.exec('ROLLBACK');
      } catch {
        /* 只读连接回滚失败不影响中止语义 */
      }
    }
    if (open) {
      try {
        db.close();
      } catch {
        /* 关闭失败不影响中止语义 */
      }
      open = false;
    }
    if (err instanceof ExportAbortedError) throw err;
    throw new ExportAbortedError(err instanceof Error ? err.message : String(err));
  }
}
