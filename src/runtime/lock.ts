import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { UmcmError } from '../contracts/errors';

/**
 * §11.1：唯一写入进程通过 OS 文件锁控制，锁随进程退出释放。
 * 使用系统 flock 包装（Termux util-linux 提供），不开发 PID 租约系统。
 *
 * 实机首轮缺陷修复（Android 恢复切换兼容性）：
 *   - 权威锁位于数据根**之外**的稳定兄弟路径 `<数据根>.umcm.lock`，恢复切换只 rename 数据根目录，
 *     锁路径与锁 inode 全程不变，因此不再需要硬链接（Android 上硬链接返回 EACCES），
 *     也不使用复制锁文件、内存锁或 PID 判断替代真实互斥。
 *   - 为防止「旧入口持旧锁、新入口持新锁」导致互斥失效，新入口**同时**持有旧锁
 *     `<数据根>/umcm.lock`（不存在时由 flock 创建），旧版本进程因此仍被正确阻塞；
 *     旧锁文件不做自动删除，迁移方式见《升级卸载备份恢复说明.md》。
 */

export type LockPaths = { lockFile: string; legacyLockFile: string };

/** 固定加锁顺序（旧锁 → 稳定锁），避免多个新进程之间死锁。 */
export function lockFilesOf(p: LockPaths): string[] {
  return [p.legacyLockFile, p.lockFile];
}

export function probeLockFree(lockFile: string): boolean {
  const r = spawnSync('flock', ['-n', lockFile, 'true'], { stdio: 'ignore' });
  return r.status === 0;
}

/** 全部锁都空闲才算可进入。 */
export function probeLocksFree(files: string[]): boolean {
  return files.every((f) => probeLockFree(f));
}

/** 嵌套 flock 参数：外层持第一把锁，内层持第二把锁，子进程继承全部锁 fd。 */
export function flockArgv(files: string[], argv: string[]): string[] {
  const out: string[] = [];
  // -E 5：锁被占用时直接以退出码 5 结束（与 CLI 的锁冲突退出码一致），不运行被包装命令。
  for (const f of files) out.push('-n', '-E', '5', f, 'flock');
  out.pop(); // 去掉最后一个多余的 flock
  return [...out, ...argv];
}

/** 第一阶段：只在稳定锁（数据根之外，始终可建立）下运行；锁被占用时退出码 5。 */
export function stableLockArgv(stableLock: string, argv: string[]): string[] {
  return ['-n', '-E', '5', stableLock, ...argv];
}

/** 以 flock 包装启动常驻进程；锁由 flock 持有，随子进程退出释放。 */
export function spawnLocked(files: string[], argv: string[], opts: { logFile?: string } = {}): ChildProcess {
  return spawn('flock', flockArgv(files, argv), {
    detached: true,
    stdio: opts.logFile === undefined ? ['ignore', 'ignore', 'ignore'] : ['ignore', 'ignore', 'ignore'],
  });
}

/** 离线维护：在同一组锁下同步执行命令；锁被占用则失败，不杀陌生进程。 */
export function runLockedSync(files: string[], argv: string[]): { status: number; stdout: string; stderr: string } {
  const r = spawnSync('flock', flockArgv(files, argv), { encoding: 'utf8' });
  if (r.error !== undefined) {
    throw new UmcmError('STORE_UNAVAILABLE', '无法执行 flock', 'flock_unavailable');
  }
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

/**
 * 本进程是否**真正持有**该锁文件的独占 flock。
 *
 * 依据本进程自身继承的锁 fd（`/proc/self/fdinfo/<fd>` 中的 `FLOCK/POSIX ADVISORY WRITE` 记录）
 * 判定，而不是父进程命令行或「锁被占用」的推断：
 *   - 共享锁（`flock -s`）只会有 READ 记录 → 拒绝；
 *   - 其他进程持锁时本进程没有指向该文件的锁 fd → 拒绝；
 *   - 直接调用内部命令时本进程没有任何锁 fd → 拒绝。
 */
export function holdsExclusiveLock(lockFile: string): boolean {
  let want: { dev: number; ino: number };
  try {
    const st = statSync(lockFile);
    want = { dev: st.dev, ino: st.ino };
  } catch {
    return false;
  }
  let fds: string[] = [];
  try {
    fds = readdirSync('/proc/self/fd');
  } catch {
    return false;
  }
  for (const fd of fds) {
    if (!/^\d+$/.test(fd)) continue;
    let st;
    try {
      st = statSync(`/proc/self/fd/${fd}`);
    } catch {
      continue;
    }
    if (st.dev !== want.dev || st.ino !== want.ino) continue;
    let info = '';
    try {
      info = readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
    } catch {
      continue;
    }
    for (const line of info.split('\n')) {
      if (!line.startsWith('lock:')) continue;
      if (/\bWRITE\b/.test(line)) return true;
    }
  }
  return false;
}

/** 必须**每一把**锁都由本进程以独占（WRITE）方式持有。 */
export function holdsExclusiveLocks(files: string[]): boolean {
  return files.length > 0 && files.every((f) => holdsExclusiveLock(f));
}
