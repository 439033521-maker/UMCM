import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { atomicWriteFileSync, type Paths } from './config';

/**
 * S5 §11.1 唤醒锁：只在 resident 模式且用户显式选择时申请 termux-wake-lock；
 * 停止时默认不释放（Termux 唤醒锁可能被其他任务共用），仅当用户明确选择
 * releaseWakeLockOnStop 且确认是本进程申请时才释放。不做心跳保活、不强杀重启。
 */
export type RunState = {
  pid: number;
  instanceId: string | null;
  mode: 'resident' | 'manual';
  wakeLockRequested: boolean;
  wakeLockAcquired: boolean;
  startedAtMs: number;
};

export function readRunState(paths: Paths): RunState | null {
  if (!existsSync(paths.runStateFile)) return null;
  try {
    return JSON.parse(readFileSync(paths.runStateFile, 'utf8')) as RunState;
  } catch {
    return null;
  }
}

export function writeRunState(paths: Paths, state: RunState): void {
  atomicWriteFileSync(paths.runStateFile, `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

export function clearRunState(paths: Paths): void {
  try {
    if (existsSync(paths.runStateFile)) atomicWriteFileSync(paths.runStateFile, '{}\n', 0o600);
  } catch {
    /* 状态文件写失败不阻断停止 */
  }
}

export function termuxWakeLockAvailable(): boolean {
  const r = spawnSync('termux-wake-lock', ['--help'], { encoding: 'utf8' });
  return r.error === undefined;
}

/** 申请唤醒锁；不可用或失败时如实返回 false，不伪造成功。 */
export function acquireWakeLock(): { acquired: boolean; detail: string } {
  const r = spawnSync('termux-wake-lock', [], { encoding: 'utf8' });
  if (r.error !== undefined) return { acquired: false, detail: '未找到 termux-wake-lock（未申请唤醒锁）' };
  if (r.status !== 0) return { acquired: false, detail: `termux-wake-lock 退出码 ${String(r.status)}` };
  return { acquired: true, detail: '已申请 termux-wake-lock' };
}

/** 仅在确认由本进程申请且用户选择释放时才解除；否则不动其他任务可能需要的锁。 */
export function releaseWakeLock(state: RunState | null, userOptIn: boolean): { released: boolean; detail: string } {
  if (!userOptIn) return { released: false, detail: '未选择释放唤醒锁（可能与其他任务共用），保持不变' };
  if (state === null || !state.wakeLockAcquired) {
    return { released: false, detail: '没有本进程申请唤醒锁的记录，未解除任何锁' };
  }
  const r = spawnSync('termux-wake-unlock', [], { encoding: 'utf8' });
  if (r.error !== undefined) return { released: false, detail: '未找到 termux-wake-unlock，未解除' };
  if (r.status !== 0) return { released: false, detail: `termux-wake-unlock 退出码 ${String(r.status)}` };
  return { released: true, detail: '已解除本进程申请的唤醒锁' };
}
