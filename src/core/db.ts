import { createRequire } from 'node:module';
import { UmcmError } from '../contracts/errors';

const nodeRequire = createRequire(__filename);

export interface Statement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  /** node:sqlite StatementSync.iterate（HF8-04 流式分批读取）；旧运行时可能缺失。 */
  iterate?(...params: unknown[]): IterableIterator<unknown>;
}

export interface RawDatabase {
  exec(sql: string): void;
  prepare(sql: string): Statement;
  close(): void;
}

export type SqlParam = string | number | bigint | Buffer | Uint8Array | null;

/**
 * §2.2 薄 DbAdapter：只封装 prepare/exec/transaction，不接受任意 SQL 入口。
 * 每次打开连接都设置并回读验证连接级 PRAGMA。
 */
export type DbAdapterOptions = {
  /**
   * S4 §7.1：recall 热路径使用的只读连接。底层以 SQLite readOnly 打开，
   * 任何写入尝试由 SQLite 直接拒绝（不依赖调用方自觉）。
   */
  readOnly?: boolean;
};

export class DbAdapter {
  readonly raw: RawDatabase;
  readonly sqliteVersion: string;
  readonly readOnly: boolean;
  private depth = 0;
  private snapshotSeq = 0;
  private activeSnapshotId = 0;
  /** PERF-A: distinguish read-only snapshot from write transaction so
   * snapshot-local memoization never crosses snapshot/write boundaries. */
  get inReadSnapshot(): boolean { return this.activeSnapshotId > 0; }
  get readSnapshotId(): number { return this.activeSnapshotId; }
  private afterCommitHooks: Array<() => void> = [];
  onAfterCommit(fn: () => void): void {
    if (this.depth > 0) this.afterCommitHooks.push(fn); else fn();
  }
  private flushAfterCommit(): void {
    const hooks = this.afterCommitHooks; this.afterCommitHooks = [];
    for (const h of hooks) { try { h(); } catch { /* cache warm best-effort */ } }
  }
  private closed=false;

  constructor(readonly path: string, opts: DbAdapterOptions = {}) {
    const { DatabaseSync } = nodeRequire('node:sqlite') as {
      DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => RawDatabase;
    };
    this.readOnly = opts.readOnly === true;
    this.raw = this.readOnly ? new DatabaseSync(path, { readOnly: true }) : new DatabaseSync(path);
    this.sqliteVersion = (process.versions as Record<string, string>).sqlite ?? 'unknown';
  }

  /**
   * 打开后必须调用：设置并验证 WAL/FULL/foreign_keys/busy_timeout。
   * 只读连接不能改 journal_mode/synchronous，只设置 busy_timeout 并回读验证。
   */
  applyPragmas(): Record<string, string | number> {
    if (this.readOnly) {
      this.raw.exec('PRAGMA busy_timeout=3000');
      const readRo = (name: string): string | number => {
        const row = this.raw.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;
        return Object.values(row)[0] as string | number;
      };
      const observedRo = {
        journal_mode: readRo('journal_mode'),
        synchronous: readRo('synchronous'),
        foreign_keys: readRo('foreign_keys'),
        busy_timeout: readRo('busy_timeout'),
      };
      if (String(observedRo.journal_mode).toLowerCase() !== 'wal') {
        throw new UmcmError('STORE_UNAVAILABLE', '只读连接未观察到 journal_mode=WAL', 'pragma_journal_mode');
      }
      if (Number(observedRo.busy_timeout) !== 3000) {
        throw new UmcmError('STORE_UNAVAILABLE', 'busy_timeout=3000 未生效', 'pragma_busy_timeout');
      }
      return observedRo;
    }
    this.raw.exec('PRAGMA journal_mode=WAL');
    this.raw.exec('PRAGMA synchronous=FULL');
    this.raw.exec('PRAGMA foreign_keys=ON');
    this.raw.exec('PRAGMA busy_timeout=3000');
    const read = (name: string): string | number => {
      const row = this.raw.prepare(`PRAGMA ${name}`).get() as Record<string, unknown>;
      return Object.values(row)[0] as string | number;
    };
    const observed = {
      journal_mode: read('journal_mode'),
      synchronous: read('synchronous'),
      foreign_keys: read('foreign_keys'),
      busy_timeout: read('busy_timeout'),
    };
    if (String(observed.journal_mode).toLowerCase() !== 'wal') {
      throw new UmcmError('STORE_UNAVAILABLE', 'journal_mode=WAL 未生效', 'pragma_journal_mode');
    }
    if (Number(observed.synchronous) !== 2) {
      throw new UmcmError('STORE_UNAVAILABLE', 'synchronous=FULL 未生效', 'pragma_synchronous');
    }
    if (Number(observed.foreign_keys) !== 1) {
      throw new UmcmError('STORE_UNAVAILABLE', 'foreign_keys=ON 未生效', 'pragma_foreign_keys');
    }
    if (Number(observed.busy_timeout) !== 3000) {
      throw new UmcmError('STORE_UNAVAILABLE', 'busy_timeout=3000 未生效', 'pragma_busy_timeout');
    }
    return observed;
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  prepare(sql: string): Statement {
    return this.raw.prepare(sql);
  }

  run(sql: string, ...params: SqlParam[]): { changes: number; lastInsertRowid: number } {
    if (this.readOnly) {
      // 只读快照连接上任何写入都是缺陷，不是可降级的错误：直接失败。
      throw new UmcmError('INTERNAL', '只读快照连接禁止写入', 'readonly_write_attempt');
    }
    const r = this.raw.prepare(sql).run(...params);
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
  }

  get<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  /**
   * HF8-04：流式迭代查询结果，JS 侧驻留有界（调用方按批消费）。
   * 一条 SQL 在同一快照内产出全部行，不物化全量数组；提前退出或抛错时
   * 关闭迭代器释放语句。运行时无 iterate 时回退 all()（语义不变、驻留退化，
   * 仅作兼容兜底，正式 Node>=24 均有 iterate）。
   */
  *iterate<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): IterableIterator<T> {
    const stmt = this.raw.prepare(sql);
    if (typeof stmt.iterate !== 'function') {
      yield* stmt.all(...params) as T[];
      return;
    }
    const it = stmt.iterate(...params) as IterableIterator<T>;
    try {
      yield* it;
    } finally {
      it.return?.();
    }
  }

  /**
   * S4 §7.1：同步只读快照。WAL 下 BEGIN(DEFERRED) 后的第一次读即固定快照，
   * 整个 recall 在同一快照内读取 revision、任务、记忆、近期证据与控制记录；
   * 期间不写 SQLite、不 await、不调用外部模型。
   */
  readSnapshot<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.raw.exec('BEGIN');
    this.depth = 1;
    this.snapshotSeq += 1;
    this.activeSnapshotId = this.snapshotSeq;
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      this.depth = 0;
      this.activeSnapshotId = 0;
      return result;
    } catch (err) {
      this.depth = 0;
      this.activeSnapshotId = 0;
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        /* 回滚失败时保留原始错误 */
      }
      throw err;
    }
  }

  /** 同步短事务；事务内禁止 await（§1.1）。嵌套调用复用外层事务。 */
  transaction<T>(fn: () => T): T {
    if (this.depth > 0) {
      // R03/R04: nested transaction uses SAVEPOINT so inner failure rolls back
      // only inner writes and never leaves shadow state in outer transaction.
      const sp = `umcm_sp_${this.depth}_${Math.random().toString(36).slice(2, 10)}`;
      this.raw.exec(`SAVEPOINT ${sp}`);
      this.depth += 1;
      try {
        const result = fn();
        this.raw.exec(`RELEASE ${sp}`);
        return result;
      } catch (err) {
        try { this.raw.exec(`ROLLBACK TO ${sp}`); this.raw.exec(`RELEASE ${sp}`); } catch { /* keep original */ }
        throw err;
      } finally {
        this.depth -= 1;
      }
    }
    this.raw.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const result = fn();
      this.raw.exec('COMMIT');
      this.depth = 0;
      this.flushAfterCommit();
      return result;
    } catch (err) {
      this.depth = 0;
      try {
        this.raw.exec('ROLLBACK');
      } catch {
        /* 回滚失败时保留原始错误 */
      }
      this.flushAfterCommit();
      throw err;
    }
  }

  get inTransaction(): boolean { return this.depth > 0; }

  close(): void { if(this.closed) return; this.closed=true; this.raw.close(); }
}
