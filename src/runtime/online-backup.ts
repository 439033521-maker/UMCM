/**
 * S5-M3.2 整合 D2：在线数据库快照备份（待确认版本修复的强制前置备份）。
 *
 * 用 SQLite `VACUUM INTO` 在服务运行中生成一致性 DB 快照（不停止 Core、
 * 不复制密钥/配置/附件——修复只改数据库行，DB 快照即 sufficient 回滚面；
 * 完整数据根备份仍走离线 createBackup）。目标文件必须不存在（VACUUM INTO
 * 语义），文件名含时间戳与随机后缀避免碰撞；目录 0700、文件 0600。
 * 失败抛错，调用方必须中止修复（备份强制，不可跳过）。
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { DbAdapter } from '../core/db';
import { UmcmError } from '../contracts/errors';

export type OnlineBackupResult = {
  /** 备份文件名（不含目录；完整路径只在服务端日志/响应中按需给出）。 */
  backupRef: string;
  path: string;
  bytes: number;
  createdAtMs: number;
};

export function createOnlineDbBackup(
  db: DbAdapter,
  backupsDir: string,
  label: string,
  nowMs = Date.now(),
): OnlineBackupResult {
  const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || 'backup';
  mkdirSync(backupsDir, { recursive: true, mode: 0o700 });
  const name = `${safeLabel}-${nowMs}-${randomBytes(4).toString('hex')}.sqlite`;
  const path = join(backupsDir, name);
  // VACUUM INTO 不接受绑定参数；路径由服务端生成，单引号转义后内联。
  const escaped = path.replace(/'/g, "''");
  try {
    db.exec(`VACUUM INTO '${escaped}'`);
  } catch (err) {
    throw new UmcmError(
      'STORE_UNAVAILABLE',
      `修复前备份失败，已中止修复：${err instanceof Error ? err.message : 'vacuum failed'}`,
      'pre_repair_backup_failed',
    );
  }
  try {
    chmodSync(path, 0o600);
  } catch {
    /* 部分平台不支持，忽略 */
  }
  const bytes = statSync(path).size;
  return { backupRef: basename(path), path, bytes, createdAtMs: nowMs };
}
