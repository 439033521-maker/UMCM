import { existsSync, statSync } from 'node:fs';
import { DbAdapter } from './db';
import { Store } from './store';
import { BlobStore } from './blobs';
import { API_VERSION } from '../contracts/events';
import { usageOverview } from './usage';

export type RuntimeInfo = {
  instanceId: string;
  pid: number;
  startedAtMs: number;
  nodeVersion: string;
  sqliteVersion: string;
  platform: string;
  arch: string;
  dataRoot: string;
  port: number;
};

export type StatusReport = {
  apiVersion: number;
  instanceId: string;
  pid: number;
  startedAtMs: number;
  ready: boolean;
  nodeVersion: string;
  sqliteVersion: string;
  platform: string;
  arch: string;
  dbId: string;
  schemaVersion: string;
  memoryRevision: number;
  /**
   * 旧可选提取 worker 状态（枚举与字段兼容保留，不改名不删值）。
   * HF03 纯前台口径：M4 主运行是当前前台 Agent 语义判断 + Core 确定性
   * 维护，旧提取器默认关闭（DEFAULT_MODEL_CONFIG.enabled=false）；
   * paused_no_model 是纯前台部署的预期状态，不是故障、不阻塞前台
   * 写入/归纳/维护。解释语义见下方 extraction 说明字段。
   */
  workerState: 'idle' | 'running' | 'paused_no_model' | 'paused_budget';
  /** 旧提取口径队列如实计数（pending 不清空/不吞/不伪造静稳；不代表原始事件未摄入或前台维护未完成）。 */
  extractQueue: Record<string, number>;
  /**
   * HF03 新增说明字段（加性，旧客户端可忽略）：把旧可选提取状态与
   * 前台主路径分开表达。mode 恒为 legacy_optional——旧提取器是既有
   * 可选能力、不是 M4 主路径，不强制迁移或启用；
   * interpretation=expected_foreground_only 表示 paused_no_model 为
   * 纯前台预期状态；blocksForegroundMaintenance 恒 false，提取状态
   * 任何取值都不阻塞前台合法维护。原始事件摄入、前台写入/归纳、
   * 确定性维护队列与本字段分别展示，不互相冒充。
   */
  extraction: {
    mode: 'legacy_optional';
    interpretation:
      | 'expected_foreground_only'
      | 'legacy_optional_active'
      | 'legacy_optional_paused_budget';
    blocksForegroundMaintenance: false;
  };
  unresolvedConflicts: number;
  sources: { sourceId: string; host: string; profile: string; conversations: number; coverage: Record<string, number> }[];
  storage: { dbBytes: number; walBytes: number; blobBytes: number; blobCount: number; attachmentRefs: number };
  /** S4：真实用量账本概览（无正文；未知费用不当作 0）。 */
  usage: {
    rows: number;
    attempts: number;
    aggregates: number;
    byStatus: Record<string, number>;
    unknownCostRows: number;
    partialCostRows: number;
  };
  lastErrorCode: string | null;
  /**
   * S5 收口：进程资源快照（只读观测，不改变任何运行时行为）。
   * 用于 P01 资源占用专项与实机取证：RSS / JS heap / external / arrayBuffers，
   * 以及 SQLite 页缓存的**配置值**与库页数（页缓存实际占用无法从 SQLite 直接读取，如实只给配置）。
   */
  resources: {
    rssBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    externalBytes: number;
    arrayBuffersBytes: number;
    sqlite: { pageSize: number; cacheSizePages: number; pageCount: number; cacheBytesConfigured: number };
  };
};

export function buildStatus(
  db: DbAdapter,
  store: Store,
  blobs: BlobStore,
  runtime: RuntimeInfo,
  lastErrorCode: string | null,
  workerState: StatusReport['workerState'] = 'paused_no_model',
): StatusReport {
  const queue: Record<string, number> = {};
  for (const row of db.all<{ extract_status: string; n: number }>(
    'SELECT extract_status, COUNT(*) n FROM events GROUP BY extract_status',
  )) {
    queue[row.extract_status] = row.n;
  }
  const sources = db.all<{ id: string; host: string; profile: string }>('SELECT id,host,profile FROM sources ORDER BY id');
  const coverageRows = db.all<{ source_id: string; coverage: string; n: number }>(
    'SELECT source_id,coverage,COUNT(*) n FROM conversations GROUP BY source_id,coverage',
  );
  const convCounts = db.all<{ source_id: string; n: number }>(
    'SELECT source_id, COUNT(*) n FROM conversations GROUP BY source_id',
  );
  const dbPath = db.path;
  const dbBytes = existsSync(dbPath) ? statSync(dbPath).size : 0;
  const walPath = `${dbPath}-wal`;
  const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;

  const usage = process.memoryUsage();
  const pragmaNumber = (sql: string): number => {
    const row = db.all<Record<string, unknown>>(sql)[0];
    if (row === undefined) return 0;
    const value = Object.values(row)[0];
    return typeof value === 'number' ? value : Number(value ?? 0);
  };
  const pageSize = pragmaNumber('PRAGMA page_size');
  const cacheSizePages = pragmaNumber('PRAGMA cache_size');
  const pageCount = pragmaNumber('PRAGMA page_count');

  return {
    resources: {
      rssBytes: usage.rss,
      heapUsedBytes: usage.heapUsed,
      heapTotalBytes: usage.heapTotal,
      externalBytes: usage.external,
      arrayBuffersBytes: usage.arrayBuffers,
      sqlite: {
        pageSize,
        cacheSizePages,
        pageCount,
        // cache_size 为负数时表示按 KiB 计；这里统一折算为「配置上限字节数」。
        cacheBytesConfigured: cacheSizePages >= 0 ? cacheSizePages * pageSize : Math.abs(cacheSizePages) * 1024,
      },
    },
    apiVersion: API_VERSION,
    instanceId: runtime.instanceId,
    pid: runtime.pid,
    startedAtMs: runtime.startedAtMs,
    ready: true,
    nodeVersion: runtime.nodeVersion,
    sqliteVersion: runtime.sqliteVersion,
    platform: runtime.platform,
    arch: runtime.arch,
    dbId: store.dbId(),
    schemaVersion: store.meta('schema_version') ?? 'unknown',
    memoryRevision: store.memoryRevision(),
    workerState,
    extractQueue: queue,
    extraction: {
      mode: 'legacy_optional',
      interpretation:
        workerState === 'paused_no_model'
          ? 'expected_foreground_only'
          : workerState === 'paused_budget'
            ? 'legacy_optional_paused_budget'
            : 'legacy_optional_active',
      blocksForegroundMaintenance: false,
    },
    unresolvedConflicts: store.unresolvedConflicts(),
    sources: sources.map((s) => {
      const coverage: Record<string, number> = {};
      for (const c of coverageRows) {
        if (c.source_id === s.id) coverage[c.coverage] = c.n;
      }
      return {
        sourceId: s.id,
        host: s.host,
        profile: s.profile,
        conversations: convCounts.find((c) => c.source_id === s.id)?.n ?? 0,
        coverage,
      };
    }),
    usage: usageOverview(db),
    storage: {
      dbBytes,
      walBytes,
      blobBytes: blobs.totalBlobBytes(),
      blobCount: db.get<{ n: number }>('SELECT COUNT(*) n FROM blobs')?.n ?? 0,
      attachmentRefs: db.get<{ n: number }>('SELECT COUNT(*) n FROM event_attachments')?.n ?? 0,
    },
    lastErrorCode,
  };
}

export type DoctorReport = {
  ok: boolean;
  checks: { name: string; ok: boolean; detail: string }[];
  pragmas: Record<string, string | number>;
  schemaVersion: string;
  sqlSha256: string;
};

export function runDoctor(
  db: DbAdapter,
  store: Store,
  blobs: BlobStore,
  pragmas: Record<string, string | number>,
  sqlSha256: string,
  lockHeld: boolean,
): DoctorReport {
  const checks: { name: string; ok: boolean; detail: string }[] = [];
  const add = (name: string, ok: boolean, detail: string): void => {
    checks.push({ name, ok, detail });
  };

  const integrity = db.get<{ integrity_check: string }>('PRAGMA integrity_check');
  add('integrity_check', integrity?.integrity_check === 'ok', String(integrity?.integrity_check));
  const fk = db.all('PRAGMA foreign_key_check');
  add('foreign_key_check', fk.length === 0, `${fk.length} violations`);

  const missingPayload = db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM events e LEFT JOIN event_payloads p ON p.event_id=e.id WHERE p.event_id IS NULL',
  );
  add('payload_1to1', (missingPayload?.n ?? 0) === 0, `缺 payload 事件 ${missingPayload?.n ?? 0}`);

  const orphanFts = db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM event_fts f LEFT JOIN events e ON e.id=f.rowid WHERE e.id IS NULL',
  );
  add('fts_no_orphan', (orphanFts?.n ?? 0) === 0, `孤儿索引行 ${orphanFts?.n ?? 0}`);

  const missingIndex = db.get<{ n: number }>(
    `SELECT COUNT(*) n FROM events e LEFT JOIN event_fts f ON f.rowid=e.id
     WHERE e.is_current=1 AND e.text IS NOT NULL AND e.text!=''
       AND e.phase!='staging' AND e.actor!='host_synthetic' AND f.rowid IS NULL`,
  );
  // §2.1：暂存与 host_synthetic 事件按规格不进入发言索引，不计入「缺索引」
  add('fts_current_indexed', (missingIndex?.n ?? 0) === 0, `当前版本缺索引 ${missingIndex?.n ?? 0}`);

  const unindexedByDesign = db.get<{ n: number }>(
    `SELECT COUNT(*) n FROM events e LEFT JOIN event_fts f ON f.rowid=e.id
     WHERE e.is_current=1 AND (e.phase='staging' OR e.actor='host_synthetic') AND f.rowid IS NOT NULL`,
  );
  add(
    'fts_excludes_staging',
    (unindexedByDesign?.n ?? 0) === 0,
    `暂存/合成事件误入索引 ${unindexedByDesign?.n ?? 0}`,
  );

  const staleIndex = db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM event_fts f JOIN events e ON e.id=f.rowid WHERE e.is_current=0',
  );
  add('fts_only_current', (staleIndex?.n ?? 0) === 0, `非当前版本仍在索引 ${staleIndex?.n ?? 0}`);

  const conflictNoPayload = db.get<{ n: number }>(
    'SELECT COUNT(*) n FROM event_conflicts c LEFT JOIN events e ON e.id=c.event_id WHERE e.id IS NULL',
  );
  add('conflict_fk', (conflictNoPayload?.n ?? 0) === 0, `孤儿冲突 ${conflictNoPayload?.n ?? 0}`);

  const scan = blobs.scan();
  add('blob_files_present', scan.referencedMissing.length === 0, `缺失 ${scan.referencedMissing.length}`);
  add('blob_no_orphan', scan.orphanFiles.length === 0, `孤立文件 ${scan.orphanFiles.length}（可清理）`);
  add('blob_tmp_clean', scan.tmpFiles.length === 0, `临时残留 ${scan.tmpFiles.length}（可清理）`);

  add('pragmas', true, JSON.stringify(pragmas));
  add('lock', lockHeld, lockHeld ? '本进程持有启动锁' : '未持锁（离线维护模式）');

  return {
    // blob 残留与锁状态为提示项，不计入总体失败（离线维护本就不持锁）
    ok: checks.every((c) => c.ok || c.name === 'blob_no_orphan' || c.name === 'blob_tmp_clean' || c.name === 'lock'),
    checks,
    pragmas,
    schemaVersion: store.meta('schema_version') ?? 'unknown',
    sqlSha256,
  };
}
