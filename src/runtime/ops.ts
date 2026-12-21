import { existsSync, statSync } from 'node:fs';
import type { DbAdapter } from '../core/db';
import type { Store } from '../core/store';
import type { BlobStore } from '../core/blobs';
import { usageOverview } from '../core/usage';
import type { RuntimeInfo } from '../core/diagnostics';
import type { Logger } from './logger';
import type { RuntimeSettings } from './config';
import { versionInfo } from './version';

/** 视为「宿主工具调用」的 Core 侧路由（Core 只看到适配器发来的请求，不看到宿主内部工具实现）。 */
const TOOL_ROUTES = new Set([
  '/v1/recall',
  '/v1/memory/search',
  '/v1/memory/update',
  '/v1/projects',
  '/v1/tasks',
  '/v1/history/search',
  '/v1/history/read',
  '/v1/context/validate',
  '/v1/context/feedback',
]);

export type RequestSample = {
  at: number;
  method: string;
  route: string;
  status: number;
  latencyMs: number;
  code: string | null;
};

export type FeedbackSample = { at: number; status: string; reason: string | null; accepted: boolean };

/** 归一化路径：数字或超长片段替换为 :id，避免把会话/任务标识原样留在 RAM 摘要里。 */
export function normalizeRoute(path: string): string {
  return path
    .split('/')
    .map((seg) => (seg.length === 0 ? seg : /^\d+$/.test(seg) || seg.length > 32 ? ':id' : seg))
    .join('/');
}

/**
 * S5 §11.2 可观测性：RAM 环形缓冲，只保留路由/状态码/时延/错误码，
 * 不保存请求体、提示词、记忆正文或凭据；进程重启即丢失（调用方必须如实标注）。
 */
export class OpsRecorder {
  private readonly max: number;
  private samples: RequestSample[] = [];
  private feedback: FeedbackSample[] = [];

  constructor(max = 500) {
    this.max = max;
  }

  record(sample: RequestSample): void {
    this.samples.push(sample);
    if (this.samples.length > this.max) this.samples.splice(0, this.samples.length - this.max);
  }

  recordFeedback(f: FeedbackSample): void {
    this.feedback.push(f);
    if (this.feedback.length > 200) this.feedback.splice(0, this.feedback.length - 200);
  }

  get size(): number {
    return this.samples.length;
  }

  summary(): {
    requests: { total: number; errors: number; byCode: Record<string, number>; latency: LatencyStats };
    toolReturns: {
      total: number;
      lastAtMs: number | null;
      lastRoute: string | null;
      lastStatus: number | null;
      errors: number;
      latency: LatencyStats;
      byRoute: Record<string, number>;
    };
    planFeedback: { total: number; byStatus: Record<string, number>; lastAtMs: number | null; lastReason: string | null };
    ramOnly: true;
    persisted: false;
    note: string;
  } {
    const byCode: Record<string, number> = {};
    let errors = 0;
    for (const s of this.samples) {
      if (s.status >= 400 || s.code !== null) {
        errors += 1;
        const code = s.code ?? `HTTP_${s.status}`;
        byCode[code] = (byCode[code] ?? 0) + 1;
      }
    }
    const tool = this.samples.filter((s) => TOOL_ROUTES.has(s.route));
    const toolByRoute: Record<string, number> = {};
    for (const s of tool) toolByRoute[s.route] = (toolByRoute[s.route] ?? 0) + 1;
    const lastTool = tool.length > 0 ? tool[tool.length - 1] : null;
    const fbByStatus: Record<string, number> = {};
    for (const f of this.feedback) fbByStatus[f.status] = (fbByStatus[f.status] ?? 0) + 1;
    const lastFb = this.feedback.length > 0 ? this.feedback[this.feedback.length - 1] : null;
    return {
      requests: { total: this.samples.length, errors, byCode, latency: latencyStats(this.samples.map((s) => s.latencyMs)) },
      toolReturns: {
        total: tool.length,
        lastAtMs: lastTool?.at ?? null,
        lastRoute: lastTool?.route ?? null,
        lastStatus: lastTool?.status ?? null,
        errors: tool.filter((s) => s.status >= 400).length,
        latency: latencyStats(tool.map((s) => s.latencyMs)),
        byRoute: toolByRoute,
      },
      planFeedback: {
        total: this.feedback.length,
        byStatus: fbByStatus,
        lastAtMs: lastFb?.at ?? null,
        lastReason: lastFb?.reason ?? null,
      },
      ramOnly: true,
      persisted: false,
      note: 'RAM 环形缓冲，进程重启后丢失；不构成持久历史。',
    };
  }
}

export type LatencyStats = { count: number; p50Ms: number | null; p95Ms: number | null; maxMs: number | null };

/** 分位数用最近秩法，不做插值；样本为空时全部为 null（不伪造 0）。 */
export function latencyStats(values: number[]): LatencyStats {
  if (values.length === 0) return { count: 0, p50Ms: null, p95Ms: null, maxMs: null };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
    return sorted[idx];
  };
  return { count: sorted.length, p50Ms: pick(0.5), p95Ms: pick(0.95), maxMs: sorted[sorted.length - 1] };
}

export type OpsSummary = ReturnType<typeof buildOpsSummary>;

/**
 * S5 §11.2 运维摘要：运行 PID/启动时间/实例与版本、数据根、数据库状态、档案大小、
 * 最近 ACK 与补采覆盖缺口、提取队列与 worker、最近提取成功、最近工具返回与计划反馈摘要（RAM）、
 * 用量未知状态、未决冲突数、错误码与请求耗时。不含任何正文、提示词或凭据。
 */
export function buildOpsSummary(
  db: DbAdapter,
  store: Store,
  blobs: BlobStore,
  runtime: RuntimeInfo,
  logger: Logger,
  recorder: OpsRecorder,
  settings: RuntimeSettings,
  extra: { wakeLockHeld?: boolean | null; workerState?: string } = {},
): {
  instance: {
    instanceId: string;
    pid: number;
    startedAtMs: number;
    uptimeMs: number;
    nodeVersion: string;
    sqliteVersion: string;
    platform: string;
    arch: string;
    product: string;
    spec: string;
    stage: string;
    version: string;
  };
  run: { mode: string; wakeLockRequested: boolean; wakeLockHeld: boolean | null; releaseWakeLockOnStop: boolean };
  storage: { dataRoot: string; dbId: string; schemaVersion: string; dbBytes: number; walBytes: number; blobBytes: number; blobCount: number; archiveBytes: number };
  ack: {
    lastEventMs: number | null;
    conversations: number;
    withCheckpoint: number;
    coverage: Record<string, number>;
    coverageGaps: { total: number; sample: { sourceId: string; conversationId: string; coverage: string }[] };
  };
  extract: {
    workerState: string;
    queue: Record<string, number>;
    lastSuccessMs: number | null;
    runningRuns: number;
    failedRuns: number;
  };
  usage: ReturnType<typeof usageOverview>;
  unresolvedConflicts: number;
  errors: { lastErrorCode: string | null; logWriteError: string | null; logFile: string; rotate: { maxBytes: number; maxAgeMs: number; keep: number } };
  ram: ReturnType<OpsRecorder['summary']>;
} {
  const dbPath = db.path;
  const dbBytes = existsSync(dbPath) ? statSync(dbPath).size : 0;
  const walPath = `${dbPath}-wal`;
  const walBytes = existsSync(walPath) ? statSync(walPath).size : 0;
  const blobBytes = blobs.totalBlobBytes();
  const blobCount = db.get<{ n: number }>('SELECT COUNT(*) n FROM blobs')?.n ?? 0;

  const coverageRows = db.all<{ coverage: string; n: number }>('SELECT coverage, COUNT(*) n FROM conversations GROUP BY coverage');
  const coverage: Record<string, number> = {};
  for (const r of coverageRows) coverage[r.coverage] = r.n;
  const gapRows = db.all<{ source_id: string; native_id: string; coverage: string }>(
    "SELECT source_id, native_id, coverage FROM conversations WHERE coverage!='complete_range' ORDER BY source_id, native_id LIMIT 20",
  );
  const gapTotal = db.get<{ n: number }>("SELECT COUNT(*) n FROM conversations WHERE coverage!='complete_range'")?.n ?? 0;

  const queue: Record<string, number> = {};
  for (const row of db.all<{ extract_status: string; n: number }>(
    'SELECT extract_status, COUNT(*) n FROM events GROUP BY extract_status',
  )) {
    queue[row.extract_status] = row.n;
  }
  const lastSuccess = db.get<{ m: number | null }>(
    "SELECT MAX(finished_ms) m FROM extraction_runs WHERE state='done'",
  )?.m ?? null;
  const runningRuns = db.get<{ n: number }>("SELECT COUNT(*) n FROM extraction_runs WHERE state='running'")?.n ?? 0;
  const failedRuns = db.get<{ n: number }>("SELECT COUNT(*) n FROM extraction_runs WHERE state='failed'")?.n ?? 0;

  const v = versionInfo();
  return {
    instance: {
      instanceId: runtime.instanceId,
      pid: runtime.pid,
      startedAtMs: runtime.startedAtMs,
      uptimeMs: Date.now() - runtime.startedAtMs,
      nodeVersion: runtime.nodeVersion,
      sqliteVersion: runtime.sqliteVersion,
      platform: runtime.platform,
      arch: runtime.arch,
      product: v.product,
      spec: v.spec,
      stage: v.stage,
      version: v.version,
    },
    run: {
      mode: settings.runMode,
      wakeLockRequested: settings.wakeLock,
      wakeLockHeld: extra.wakeLockHeld ?? null,
      releaseWakeLockOnStop: settings.releaseWakeLockOnStop,
    },
    storage: {
      dataRoot: runtime.dataRoot,
      dbId: store.dbId(),
      schemaVersion: store.meta('schema_version') ?? 'unknown',
      dbBytes,
      walBytes,
      blobBytes,
      blobCount,
      archiveBytes: blobBytes,
    },
    ack: {
      lastEventMs: db.get<{ m: number | null }>('SELECT MAX(last_event_ms) m FROM conversations')?.m ?? null,
      conversations: db.get<{ n: number }>('SELECT COUNT(*) n FROM conversations')?.n ?? 0,
      withCheckpoint: db.get<{ n: number }>('SELECT COUNT(*) n FROM conversations WHERE checkpoint IS NOT NULL')?.n ?? 0,
      coverage,
      coverageGaps: {
        total: gapTotal,
        sample: gapRows.map((r) => ({ sourceId: r.source_id, conversationId: r.native_id, coverage: r.coverage })),
      },
    },
    extract: {
      workerState: extra.workerState ?? 'unknown',
      queue,
      lastSuccessMs: lastSuccess,
      runningRuns,
      failedRuns,
    },
    usage: usageOverview(db),
    unresolvedConflicts: store.unresolvedConflicts(),
    errors: {
      lastErrorCode: logger.lastErrorCode,
      logWriteError: logger.lastWriteError,
      logFile: logger.logFile,
      rotate: logger.rotate,
    },
    ram: recorder.summary(),
  };
}
