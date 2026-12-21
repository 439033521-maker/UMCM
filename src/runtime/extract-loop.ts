import { ExtractionScheduler } from '../core/extract';
import type { Logger } from './logger';

export type ExtractLoopOptions = {
  /** 单定时器周期：覆盖空闲提取、退避到期与预算恢复 */
  pollMs: number;
  /**
   * S5-M3.2 D2：提取提交后的记忆变更钩子（Embedding 增量索引）。
   * 收到本次 outcome 涉及的 memoryId（含 relatedMemoryId）；异步有界
   * 处理由接收方负责，钩子不得阻塞调度循环、不得抛错影响提取。
   */
  onMemoriesChanged?: (memoryIds: string[]) => void;
};

/**
 * §5.1/§5.2 运行时调度：只有一个定时器，外加事件写入后的即时唤醒。
 * - 触发阈值（条数/内容量/空闲）在 scheduler.claim 内判定；
 * - 退避到期、预算窗口恢复由定时器重新评估；
 * - 实际执行统一走 scheduler.runNext（进程内互斥，任意时刻只有一个在途模型请求）。
 */
export class ExtractLoop {
  private timer: NodeJS.Timeout | null = null;
  private wakePending = false;
  private stopped = false;
  private inflight: Promise<void> | null = null;
  private stopPromise: Promise<{drained:boolean}> | null = null;

  constructor(
    private readonly scheduler: ExtractionScheduler,
    private readonly logger: Logger,
    private readonly opts: ExtractLoopOptions = { pollMs: 5_000 },
  ) {}

  start(): void {
    if (this.timer !== null) return;
    this.stopped = false; this.stopPromise = null;
    this.timer = setInterval(() => {
      void this.tick('timer');
    }, this.opts.pollMs);
    this.timer.unref();
    void this.tick('startup');
  }

  /** X01: stop 后不再领取新工作；等待在途 tick 排空（超时如实返回 drained=false，
   * 在途 run 由 recoverOnStart 在下次启动恢复）。幂等：并发 stop 共享同一结果。 */
  stop(drainTimeoutMs = 2000): Promise<{drained:boolean}> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    if (this.timer !== null) { clearInterval(this.timer); this.timer = null; }
    const inflight = this.inflight;
    this.stopPromise = (async () => {
      if (!inflight) return {drained:true};
      let timer: NodeJS.Timeout|undefined;
      const timeout = new Promise<'timeout'>(r=>{ timer=setTimeout(()=>r('timeout'), Math.max(0,drainTimeoutMs)); timer.unref?.(); });
      const res = await Promise.race([inflight.then(()=>'done' as const), timeout]);
      if (timer) clearTimeout(timer);
      return {drained: res==='done'};
    })();
    return this.stopPromise;
  }

  /** 事件写入后唤醒：多次唤醒合并为一次即时评估。 */
  wake(reason = 'ingest'): void {
    if (this.stopped) return;
    if (this.wakePending) return;
    this.wakePending = true;
    setImmediate(() => {
      this.wakePending = false;
      void this.tick(reason);
    });
  }

  /** 一次评估：串行执行直到当前没有可领取的工作或已有在途请求。 */
  async tick(reason: string): Promise<void> {
    if (this.stopped || this.scheduler.isBusy()) return;
    const run = this.tickInner(reason);
    this.inflight = run;
    try { await run; } finally { if (this.inflight===run) this.inflight=null; }
  }
  private async tickInner(reason: string): Promise<void> {
    for (let i = 0; i < 8; i += 1) {
      if (this.stopped) return;
      let outcome;
      try {
        outcome = await this.scheduler.runNext();
      } catch (err) {
        this.logger.log('error', 'extract_tick_failed', {
          reason,
          detail: err instanceof Error ? err.message : 'unknown',
        });
        return;
      }
      if (outcome === null) return;
      if (outcome.state === 'skipped' && outcome.reason === 'busy') return;
      if (this.opts.onMemoriesChanged !== undefined && outcome.memories.length > 0) {
        try {
          const ids = outcome.memories.flatMap((m) => [
            ...(m.memoryId !== undefined ? [m.memoryId] : []),
            ...(m.relatedMemoryId !== undefined ? [m.relatedMemoryId] : []),
          ]);
          if (ids.length > 0) this.opts.onMemoriesChanged(ids);
        } catch {
          /* 索引钩子失败不影响提取调度 */
        }
      }
      this.logger.log('info', 'extract_run', {
        reason,
        runId: outcome.runId,
        state: outcome.state,
        ...(outcome.reason === undefined ? {} : { detail: outcome.reason }),
        events: outcome.eventIds.length,
        memories: outcome.memories.length,
        tasks: outcome.tasks.length,
      });
      if (outcome.state === 'retry' || outcome.state === 'cancelled' || outcome.state === 'failed') return;
    }
  }
}
