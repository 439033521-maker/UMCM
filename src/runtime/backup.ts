import { createHash, createHmac } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DbAdapter } from '../core/db';
import { Store } from '../core/store';
import { migrate, SCHEMA_VERSION, PREVIOUS_SCHEMA_VERSIONS, FROZEN_SQL_SHA256 } from '../core/migrate';
import {
  quarantineSuppressedMemories,
  appendControlLifecycleEvent,
  controlDataProblems,
  maxObservedControlGeneration,
} from '../core/controls';
import { normalizeEventText, isTextSelector, suppressionReason, TEXT_SELECTOR_PREFIX } from '../core/controls';
import { eraseEvent } from '../core/erase';
import { REVOKED_MARK, revokeDerivedForEvent } from '../core/revoke';
import { UmcmError } from '../contracts/errors';
import { pathsOf, resolveConfig, type Paths } from './config';
import { PRODUCT, PRODUCT_VERSION, SPEC_VERSION, STAGE } from './version';

/**
 * S5 §11.3 离线完整备份与恢复。
 *
 * 备份（必须在 Core 已停止且持有独占锁的前提下调用）：
 *   1. WAL checkpoint(TRUNCATE) 成功后复制主库文件（不复制运行中的 .sqlite 而遗漏 WAL）；
 *   2. 复制全部仍被引用的附件（event_attachments.blob_hash）；
 *   3. 写 manifest（schema/产品版本/db_id/时间/逐文件哈希）；
 *   4. 默认只导出不含密钥的配置副本；密钥导出必须显式选择。
 *
 * 恢复：
 *   1. 校验 manifest、逐文件哈希、schema 兼容、磁盘空间与附件完整性；
 *   2. 先恢复到独立新目录，验证数据库可打开、完整性与基本查询，再由用户显式切换；
 *   3. 失败不覆盖现有数据库；不自动把旧备份当作回退数据；
 *   4. 遗忘/删除控制：旧备份可能含用户已忘记的内容，恢复必须合并「当前」控制记录，
 *      并对命中控制的事件与派生记忆做与遗忘一致的撤下处理；无法核对时不自动启用召回。
 */

export const BACKUP_FORMAT_VERSION = 1;

export type ManifestFile = { path: string; sha256: string; bytes: number };

export type BackupManifest = {
  formatVersion: number;
  product: string;
  productVersion: string;
  spec: string;
  stage: string;
  schemaVersion: string;
  sqlSha256: string;
  dbId: string;
  createdAtMs: number;
  createdAtIso: string;
  sourceDataRoot: string;
  counts: { events: number; conversations: number; memories: number; attachments: number; blobs: number };
  files: ManifestFile[];
  secretsIncluded: boolean;
  note: string;
};

export type BackupReport = {
  outDir: string;
  manifest: BackupManifest;
  walCheckpoint: { busy: number; log: number; checkpointed: number };
  blobsCopied: number;
  blobsMissing: string[];
  secretsIncluded: boolean;
  verified: boolean;
};

export type ControlsMergeReport = {
  status: 'merged' | 'partial' | 'no_live_controls' | 'not_merged';
  liveControls: number;
  importedControls: number;
  updatedControls: number;
  blockedControls: number;
  releasedControlsClamped: number;
  markedEvents: number;
  revokedMemories: number;
  revokedTasks: number;
  /** F05：恢复后被生命周期抑制并置为 superseded 的记忆行数（不删除）。 */
  quarantinedMemories: number;
  strippedSelectors: number;
  /** A03：合并进恢复副本的物理删除 tombstone 条数。 */
  erasedKeysImported: number;
  /** A03：因当前数据根已物理删除而从恢复副本中删除的事件数。 */
  erasedEventsApplied: number;
  keyAligned: boolean;
  /** H01：合并进恢复副本的歧义作用域保护条数。 */
  importedScopeExpansions: number;
  /** H01：合并进恢复副本的控制生命周期事件条数。 */
  importedLifecycleEvents: number;
  /** H01：合并进恢复副本的控制—证据关系条数。 */
  importedEvidenceLinks: number;
  /** H01：恢复后重建的控制代次分配状态。 */
  controlGeneration: number;
  /** H01：当前控制数据的兼容性/完整性问题（非空时必须人工复核）。 */
  controlProblems: string[];
  warnings: string[];
};

export type RestoreReport = {
  backupDir: string;
  intoDir: string;
  verified: boolean;
  switched: boolean;
  /** 第二轮审计：控制记录未能充分核对时为 true，只允许人工复核，不得作为运行数据根。 */
  reviewRequired?: boolean;
  replacedDataRoot: string | null;
  backup: { createdAtMs: number; createdAtIso: string; dbId: string; schemaVersion: string; counts: BackupManifest['counts'] };
  controls: ControlsMergeReport;
  verification: { integrity: string; schemaVersion: string; events: number; memories: number; conversations: number };
  /** S5 收口：恢复时在恢复副本中作废的旧显式查阅凭证数量（凭证历史保留，不删除）。 */
  revokedGrants?: number;
  warnings: string[];
};

export type VerifyReport = {
  ok: boolean;
  problems: string[];
  manifest: BackupManifest | null;
  freeBytes: number | null;
  requiredBytes: number;
};

/** dist/src/runtime → 工程根下的 migrations。 */
const MIGRATIONS_DIR = join(__dirname, '..', '..', '..', 'migrations');

function sha256File(path: string): string {
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(1024 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function blobPath(blobsDir: string, hash: string): string {
  // 与 BlobStore.casPath 相同的布局（此处只读，不改动已验收的 blobs 模块）。
  return join(blobsDir, 'sha256', hash.slice(0, 2), hash);
}

function freeBytesOf(dir: string): number | null {
  try {
    const st = statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return null;
  }
}

/**
 * P1-01：解析真实路径（跟随符号链接）。目标不存在时解析最近的存在祖先并拼接剩余段，
 * 使「符号链接别名」与「尚未创建的目录」都能得到确定的规范化实际路径。
 */
export function realPathOf(target: string): string {
  const abs = resolve(target);
  const tail: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length === 0 ? real : join(real, ...tail.slice().reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * 第二轮审计：child 是否位于 parent 之内。
 * 只有**真正的父级路径段**（`..`）或以 `../` 开头的相对路径才表示向外；
 * `..data` 这类合法目录名不得被误判为外部路径。
 */
function isInsideDir(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  if (rel === '' || isAbsolute(rel)) return false;
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../')) return false;
  return true;
}

/**
 * P1-01：备份输出目录安全检查（必须在任何 mkdir / rm / rename / 复制之前执行）。
 * 禁止：等于数据根、包含数据根、位于数据根内（<数据根>/backups/ 下的子目录除外）。
 */
export function assertSafeBackupTarget(dataRoot: string, outDir: string): { realOut: string; realRoot: string } {
  const realRoot = realPathOf(dataRoot);
  const realOut = realPathOf(outDir);
  if (realOut === realRoot) {
    throw new UmcmError('OPERATION_CONFLICT', '备份输出目录不能等于数据根（会删除原始数据）', 'backup_target_is_data_root');
  }
  if (isInsideDir(realOut, realRoot)) {
    throw new UmcmError(
      'OPERATION_CONFLICT',
      '备份输出目录不能包含数据根（会删除原始数据）',
      'backup_target_contains_data_root',
    );
  }
  if (isInsideDir(realRoot, realOut)) {
    const rel = relative(realRoot, realOut).split(sep).join('/');
    // 只允许 <数据根>/backups/ 下的子目录（backups 本身是容器目录，不作为单个备份目标）。
    const allowed = rel.startsWith('backups/');
    if (!allowed) {
      throw new UmcmError(
        'OPERATION_CONFLICT',
        `备份输出目录不能位于数据根内（仅允许 <数据根>/backups/ 下的子目录）：${rel}`,
        'backup_target_inside_data_root',
      );
    }
  }
  assertNotReservedPath(realOut, [realRoot, resolve(dataRoot)], '备份输出目录');
  return { realOut, realRoot };
}

/**
 * 实机首轮缺陷修复：锁文件与切换日志是**保留路径**，备份/恢复目标不得占用，
 * 否则会把正在使用的锁文件或崩溃恢复日志改名/删除。
 */
function reservedPathsOf(root: string): string[] {
  return [`${root}.umcm.lock`, `${root}.umcm-switch.json`, join(root, 'umcm.lock')];
}

function assertNotReservedPath(target: string, roots: string[], what: string): void {
  const realTarget = resolve(target);
  for (const root of roots) {
    for (const reserved of reservedPathsOf(root)) {
      if (realTarget === resolve(reserved)) {
        throw new UmcmError(
          'OPERATION_CONFLICT',
          `${what}不能是锁文件或恢复切换日志路径（${reserved}）`,
          'target_is_reserved_lock_path',
        );
      }
    }
  }
}

/** P1-01：--force 只允许覆盖可确认属于本产品备份的目录。 */
export function looksLikeBackupDir(dir: string): boolean {
  try {
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    return m?.product === PRODUCT && m?.formatVersion === BACKUP_FORMAT_VERSION && typeof m?.dbId === 'string';
  } catch {
    return false;
  }
}

/** 目录中任意层级的符号链接（备份不允许符号链接）。 */
function findSymlinks(root: string, base = root): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isSymbolicLink()) out.push(relative(base, full));
    else if (entry.isDirectory()) out.push(...findSymlinks(full, base));
  }
  return out.sort();
}

function hasSymlinkComponent(dir: string, relPath: string): boolean {
  let cur = dir;
  for (const part of relPath.split('/')) {
    cur = join(cur, part);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function nearestExistingDir(target: string): string {
  let cur = resolve(target);
  for (;;) {
    try {
      if (statSync(cur).isDirectory()) return cur;
    } catch {
      /* 继续向上 */
    }
    const parent = dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

/** P1-05：manifest 必须列出的文件。 */
export const REQUIRED_MANIFEST_FILES = ['state/umcm.sqlite', 'config.json', 'controls.json'] as const;

/** P1-01/P1-05：恢复目标不得与数据根或备份目录发生危险重叠。 */
export function assertSafeRestoreTarget(liveDataRoot: string, intoDir: string, backupDir: string): void {
  const realLive = realPathOf(liveDataRoot);
  const realInto = realPathOf(intoDir);
  const realBackup = realPathOf(backupDir);
  if (realInto === realLive || isInsideDir(realLive, realInto) || isInsideDir(realInto, realLive)) {
    throw new UmcmError(
      'OPERATION_CONFLICT',
      '恢复目标目录不能等于、包含或位于当前数据根内（会覆盖现有数据）',
      'restore_target_overlaps_data_root',
    );
  }
  if (realInto === realBackup || isInsideDir(realBackup, realInto) || isInsideDir(realInto, realBackup)) {
    throw new UmcmError('OPERATION_CONFLICT', '恢复目标目录不能与备份目录重叠', 'restore_target_overlaps_backup');
  }
  assertNotReservedPath(realInto, [realLive, resolve(liveDataRoot)], '恢复目标目录');
}

/* ------------------------------ 切换日志与崩溃恢复 ------------------------------ */

export type SwitchJournal = {
  version: 2;
  liveRoot: string;
  intoDir: string;
  replaced: string;
  stamp: number;
  createdAtMs: number;
  /** 切换完成后运行数据根应具有的 db_id（恢复副本的 db_id）。 */
  expectedDbId: string;
  /** 切换前运行数据根的 db_id（用于识别「切换从未改名旧根」的回滚场景）。 */
  originalDbId: string;
};

/** 读取数据根的数据库身份；缺失或不可读一律返回 null（调用方按状态不明确处理）。 */
export function readRootIdentity(root: string): { dbId: string | null; hasDb: boolean } {
  const dbFile = join(root, 'state', 'umcm.sqlite');
  if (!existsSync(dbFile)) return { dbId: null, hasDb: false };
  // 权威来源是数据库内的 meta（db_id）；`state/db_id` 只是 init 写出的便捷副本，
  // 老数据根或测试夹具可能没有该文件，因此缺失时回退到数据库（只读打开，绝不新建数据库文件）。
  let dbDbId: string | null = null;
  try {
    const db = new DbAdapter(dbFile);
    try {
      const row = db.get('SELECT value FROM meta WHERE key=?', 'db_id') as { value?: string } | undefined;
      if (row !== undefined && typeof row.value === 'string' && row.value.length > 0) dbDbId = row.value;
    } finally {
      db.close();
    }
  } catch {
    dbDbId = null;
  }
  if (dbDbId !== null) return { dbId: dbDbId, hasDb: true };
  let fileDbId: string | null = null;
  try {
    const raw = readFileSync(join(root, 'state', 'db_id'), 'utf8').trim();
    fileDbId = raw.length > 0 ? raw : null;
  } catch {
    fileDbId = null;
  }
  return { dbId: fileDbId, hasDb: true };
}

/** 切换日志位于数据根**之外**，因此不会被切换过程中的目录改名带走。 */
export function switchJournalPath(root: string): string {
  return `${resolve(root)}.umcm-switch.json`;
}

function writeSwitchJournal(
  liveRoot: string,
  intoDir: string,
  replaced: string,
  stamp: number,
  expectedDbId: string,
  originalDbId: string,
): string {
  const journalPath = switchJournalPath(liveRoot);
  const journal: SwitchJournal = {
    version: 2,
    liveRoot: resolve(liveRoot),
    intoDir: resolve(intoDir),
    replaced: resolve(replaced),
    stamp,
    createdAtMs: Date.now(),
    expectedDbId,
    originalDbId,
  };
  writeFileSync(journalPath, `${JSON.stringify(journal, null, 2)}\n`, { mode: 0o600 });
  return journalPath;
}

/**
 * 旧锁文件（`<数据根>/umcm.lock`）随旧数据根被改名带走；这里用 **rename**（同一 inode，
 * 本进程持有的 flock 仍然有效）把它移回运行数据根，使旧版本入口仍被正确阻塞。
 * 不使用硬链接（Android 返回 EACCES），也不复制（复制会得到不同 inode、失去同一把锁）。
 */
function moveLegacyLockBack(
  liveRoot: string,
  replaced: string | null,
): { moved: boolean; pending: boolean; detail: string } {
  if (replaced === null) return { moved: false, pending: false, detail: '无旧数据根，无需处理旧锁文件' };
  const from = join(replaced, 'umcm.lock');
  const to = join(liveRoot, 'umcm.lock');
  if (!existsSync(from)) return { moved: false, pending: false, detail: '旧数据根中没有旧锁文件，无需移回' };
  try {
    if (existsSync(to)) unlinkSync(to); // 目标不应存在；若存在则它不是本进程持有的那把锁
    renameSync(from, to);
    return { moved: true, pending: false, detail: `已把旧锁文件移回运行数据根：${to}` };
  } catch (err) {
    return {
      moved: false,
      pending: true,
      detail: `旧锁文件移回失败（${err instanceof Error ? err.message : String(err)}）：${from}`,
    };
  }
}

export type SwitchRecovery = { action: 'none' | 'cleaned' | 'completed' | 'rolled_back'; detail: string };

/**
 * 恢复切换的崩溃恢复：必须在持有两把锁的前提下调用。
 *
 *   - 数据根已存在 → 切换已完成或尚未开始：只需收尾（把旧锁文件移回）并删除日志；
 *   - 数据根缺失、恢复副本仍在 → 前向完成切换；
 *   - 数据根缺失、恢复副本不在但旧数据根在 → 回滚到旧数据根；
 *   - 其余情况 → 拒绝自动恢复并要求人工介入（不猜、不静默覆盖）。
 */
export function recoverInterruptedSwitch(dataRoot: string): SwitchRecovery {
  const root = resolve(dataRoot);
  const journalPath = switchJournalPath(root);
  if (!existsSync(journalPath)) return { action: 'none', detail: '' };

  let journal: SwitchJournal;
  try {
    const raw = JSON.parse(readFileSync(journalPath, 'utf8')) as Partial<SwitchJournal>;
    if (typeof raw.intoDir !== 'string' || typeof raw.replaced !== 'string') throw new Error('缺少 intoDir/replaced');
    journal = {
      version: Number(raw.version ?? 1),
      liveRoot: root,
      intoDir: resolve(raw.intoDir),
      replaced: resolve(raw.replaced),
      stamp: Number(raw.stamp ?? 0),
      createdAtMs: Number(raw.createdAtMs ?? 0),
      expectedDbId: typeof raw.expectedDbId === 'string' ? raw.expectedDbId : null,
      originalDbId: typeof raw.originalDbId === 'string' ? raw.originalDbId : null,
    } as SwitchJournal;
  } catch (err) {
    throw new UmcmError(
      'OPERATION_CONFLICT',
      `恢复切换日志无法解析（${journalPath}：${err instanceof Error ? err.message : String(err)}），` +
        '为避免误判已拒绝自动恢复；请人工核对数据根与恢复副本后处理该文件。',
      'switch_journal_unreadable',
    );
  }

  // N02：没有身份信息的旧版日志无法判断「切换是否真的完成」，按状态不明确处理（fail-closed）。
  if (journal.version < 2 || journal.expectedDbId === null || journal.originalDbId === null) {
    throw new UmcmError(
      'OPERATION_CONFLICT',
      `切换日志 ${journalPath} 缺少数据库身份信息（version=${journal.version}），无法判断切换是否真的完成；` +
        '已拒绝自动恢复，切换日志与全部恢复材料均已保留，请人工核对数据根、恢复副本与旧数据根后处理。',
      'switch_journal_identity_missing',
    );
  }

  const replacedExists = existsSync(journal.replaced);
  const intoExists = existsSync(journal.intoDir);
  const unverified = (what: string, got: string | null, want: string, hasDb: boolean): UmcmError =>
    new UmcmError(
      'OPERATION_CONFLICT',
      `${what}的数据库身份与预期不符（实际 db_id=${got ?? '缺失'}，数据库文件${hasDb ? '存在' : '缺失'}；预期 ${want}）。` +
        '为避免启用错误或空数据库，已拒绝自动恢复；切换日志与全部恢复材料均已保留，请人工核对后处理。',
      'switch_recovery_identity_mismatch',
    );

  if (existsSync(root)) {
    const id = readRootIdentity(root);
    if (replacedExists) {
      // 旧根已被改名 → 切换已进入第二阶段；运行数据根必须是恢复副本且身份匹配。
      if (id.dbId !== journal.expectedDbId || !id.hasDb) {
        throw unverified(`运行数据根 ${root} `, id.dbId, journal.expectedDbId, id.hasDb);
      }
      const lock = moveLegacyLockBack(root, journal.replaced);
      if (lock.pending) {
        throw new UmcmError(
          'OPERATION_CONFLICT',
          `切换已完成但${lock.detail}；为避免新旧入口各持不同锁，已拒绝继续。` +
            `请人工把 ${join(journal.replaced, 'umcm.lock')} 移到 ${join(root, 'umcm.lock')} 后重试。`,
          'switch_lock_moveback_pending',
        );
      }
      unlinkSync(journalPath);
      return {
        action: 'cleaned',
        detail: `数据根已就位且数据库身份核对通过（db_id=${id.dbId}）；${lock.detail}；已删除切换日志 ${journalPath}`,
      };
    }
    if (intoExists) {
      // 旧根从未被改名 → 切换尚未开始；运行数据根必须仍是原根且身份匹配。
      if (id.dbId !== journal.originalDbId || !id.hasDb) {
        throw unverified(`运行数据根 ${root} `, id.dbId, journal.originalDbId, id.hasDb);
      }
      unlinkSync(journalPath);
      return {
        action: 'rolled_back',
        detail:
          `切换从未改名旧数据根，运行数据根 ${root} 保持不变（db_id=${id.dbId}）；已删除切换日志 ${journalPath}；` +
          `恢复副本 ${journal.intoDir} 未被启用，保留供人工处理`,
      };
    }
    throw new UmcmError(
      'OPERATION_CONFLICT',
      `切换中断且状态不明确：数据根 ${root} 存在，但旧数据根 ${journal.replaced} 与恢复副本 ${journal.intoDir} 均不存在；` +
        `已拒绝自动恢复并保留切换日志 ${journalPath}，请人工核对后处理。`,
      'switch_recovery_ambiguous',
    );
  }

  if (intoExists) {
    const id = readRootIdentity(journal.intoDir);
    if (id.dbId !== journal.expectedDbId || !id.hasDb) {
      throw unverified(`恢复副本 ${journal.intoDir} `, id.dbId, journal.expectedDbId, id.hasDb);
    }
    renameSync(journal.intoDir, root);
    const lock = moveLegacyLockBack(root, journal.replaced);
    if (lock.pending) {
      throw new UmcmError(
        'OPERATION_CONFLICT',
        `已前向完成切换但${lock.detail}；为避免新旧入口各持不同锁，已拒绝继续。` +
          `请人工把 ${join(journal.replaced, 'umcm.lock')} 移到 ${join(root, 'umcm.lock')} 后重试。`,
        'switch_lock_moveback_pending',
      );
    }
    unlinkSync(journalPath);
    return {
      action: 'completed',
      detail: `已把恢复副本 ${journal.intoDir} 切换为运行数据根 ${root}（前向完成，db_id=${id.dbId}）；${lock.detail}`,
    };
  }

  if (replacedExists) {
    const id = readRootIdentity(journal.replaced);
    if (id.dbId !== journal.originalDbId || !id.hasDb) {
      throw unverified(`旧数据根 ${journal.replaced} `, id.dbId, journal.originalDbId, id.hasDb);
    }
    renameSync(journal.replaced, root);
    unlinkSync(journalPath);
    return {
      action: 'rolled_back',
      detail: `已把旧数据根 ${journal.replaced} 恢复为运行数据根 ${root}（回滚，db_id=${id.dbId}）`,
    };
  }

  throw new UmcmError(
    'OPERATION_CONFLICT',
    `切换中断且无法自动恢复：数据根 ${root}、恢复副本 ${journal.intoDir}、旧数据根 ${journal.replaced} 均不存在；` +
      `请人工核对后处理（切换日志保留在 ${journalPath}）。`,
    'switch_recovery_ambiguous',
  );
}


/** 递归剔除任何看起来像凭据的键（配置副本默认不含密钥）。 */
export function stripSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((v) => stripSecrets(v));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/(token|secret|api[_-]?key|password|credential|authorization)/i.test(k)) continue;
      out[k] = stripSecrets(v);
    }
    return out;
  }
  return value;
}

function listFilesRecursive(root: string, base = root): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, base));
    else if (entry.isFile()) out.push(relative(base, full));
  }
  return out.sort();
}

/**
 * 校验/恢复时以只读方式打开 SQLite 会在同目录生成 -wal/-shm 旁路文件；
 * 它们不属于备份内容，也不应被当作「未列入 manifest 的文件」。
 */
const TRANSIENT_DB_FILES = ['state/umcm.sqlite-wal', 'state/umcm.sqlite-shm', 'state/umcm.sqlite-journal'];

function manifestFiles(dir: string): ManifestFile[] {
  return listFilesRecursive(dir)
    .filter((p) => p !== 'manifest.json' && !TRANSIENT_DB_FILES.includes(p))
    .map((p) => {
      const full = join(dir, p);
      return { path: p, sha256: sha256File(full), bytes: statSync(full).size };
    });
}

function openOffline(paths: Paths): { db: DbAdapter; store: Store } {
  const db = new DbAdapter(paths.dbFile);
  db.applyPragmas();
  const store = new Store(db);
  return { db, store };
}

/* ------------------------------ 备份 ------------------------------ */

export type BackupOptions = {
  dataRoot: string;
  outDir: string;
  includeSecrets?: boolean;
  force?: boolean;
  nowMs?: number;
};

export function createBackup(opts: BackupOptions): BackupReport {
  const cfg = resolveConfig({ dataRoot: opts.dataRoot });
  const paths = pathsOf(cfg);
  if (!existsSync(paths.dbFile)) {
    throw new UmcmError('STORE_UNAVAILABLE', '数据根中没有数据库，无法备份', 'db_missing');
  }
  // 第二轮审计：任何 mkdir / rm / rename / 复制之前先做规范化实际路径检查。
  const safe = assertSafeBackupTarget(opts.dataRoot, opts.outDir);
  const outDir = safe.realOut;
  const nowMs = opts.nowMs ?? Date.now();
  if (existsSync(outDir)) {
    const st = lstatSync(outDir);
    if (st.isSymbolicLink()) {
      throw new UmcmError('OPERATION_CONFLICT', `备份输出目录是符号链接，拒绝写入/删除：${outDir}`, 'backup_target_symlink');
    }
    if (!st.isDirectory()) {
      throw new UmcmError('OPERATION_CONFLICT', `备份输出路径不是目录：${outDir}`, 'backup_target_not_dir');
    }
    if (readdirSync(outDir).length > 0) {
      if (opts.force !== true) {
        throw new UmcmError('OPERATION_CONFLICT', `备份目录非空：${outDir}（需要 --force 才会覆盖）`, 'backup_dir_not_empty');
      }
      // 第二轮审计：不得仅凭 manifest 的 product/formatVersion/dbId 认定目录所有权；
      // 必须完整校验现有备份（结构、必需文件、文件覆盖、逐文件哈希、数据库与附件），否则拒绝覆盖。
      if (!looksLikeBackupDir(outDir)) {
        throw new UmcmError(
          'OPERATION_CONFLICT',
          `拒绝覆盖非备份目录：${outDir}（--force 只允许覆盖可确认属于本产品备份的目录）`,
          'backup_force_target_not_backup',
        );
      }
      const existing = verifyBackup(outDir);
      if (!existing.ok) {
        throw new UmcmError(
          'OPERATION_CONFLICT',
          `拒绝覆盖未通过完整校验的目录：${outDir}（${existing.problems.join('；')}）`,
          'backup_force_target_not_verified',
        );
      }
      // 校验只读打开数据库可能留下空的旁路文件；清理掉，避免污染现有备份目录。
      for (const rel of TRANSIENT_DB_FILES) {
        const full = join(outDir, rel);
        try {
          if (existsSync(full) && statSync(full).size === 0) unlinkSync(full);
        } catch {
          /* 忽略清理失败 */
        }
      }
    }
  }

  // 先在暂存目录完成新备份并自校验，成功后才替换旧备份；新备份失败时旧备份保持不变。
  const target = `${outDir}.umcm-staging-${nowMs}`;
  assertSafeBackupTarget(opts.dataRoot, target);
  if (existsSync(target)) {
    throw new UmcmError('OPERATION_CONFLICT', `临时备份目录已存在：${target}`, 'backup_staging_exists');
  }

  let manifest: BackupManifest;
  let walCheckpoint = { busy: -1, log: -1, checkpointed: -1 };
  let blobsCopied = 0;
  let blobsMissing: string[] = [];
  let includeSecrets = false;
  try {
    mkdirSync(join(target, 'state'), { recursive: true });
    mkdirSync(join(target, 'archive', 'blobs', 'sha256'), { recursive: true });

    const { db, store } = openOffline(paths);
    let counts: BackupManifest['counts'];
    let dbId: string;
    let schemaVersion: string;
    let referenced: { sha256: string; byte_len: number }[];
    try {
      // §11.3：先 checkpoint，成功后复制主库文件；不得只复制运行中的 .sqlite 而遗漏 WAL。
      const cp = db.get<{ busy: number; log: number; checkpointed: number }>('PRAGMA wal_checkpoint(TRUNCATE)');
      walCheckpoint = {
        busy: Number(cp?.busy ?? -1),
        log: Number(cp?.log ?? -1),
        checkpointed: Number(cp?.checkpointed ?? -1),
      };
      if (walCheckpoint.busy !== 0) {
        throw new UmcmError('STORE_UNAVAILABLE', 'WAL checkpoint 被占用，未备份', 'wal_checkpoint_busy');
      }
      counts = {
        events: db.get<{ n: number }>('SELECT COUNT(*) n FROM events')?.n ?? 0,
        conversations: db.get<{ n: number }>('SELECT COUNT(*) n FROM conversations')?.n ?? 0,
        memories: db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n ?? 0,
        attachments: db.get<{ n: number }>("SELECT COUNT(*) n FROM event_attachments WHERE status='present'")?.n ?? 0,
        blobs: db.get<{ n: number }>('SELECT COUNT(*) n FROM blobs')?.n ?? 0,
      };
      dbId = store.dbId();
      schemaVersion = store.meta('schema_version') ?? 'unknown';
      referenced = db.all<{ sha256: string; byte_len: number }>(
        `SELECT DISTINCT b.sha256, b.byte_len FROM blobs b
         JOIN event_attachments a ON a.blob_hash=b.sha256 WHERE a.status='present'`,
      );
    } finally {
      db.close();
    }

    // checkpoint 后 WAL 应为空；若仍有残留则拒绝（避免备份遗漏 WAL 内容）。
    const walPath = `${paths.dbFile}-wal`;
    if (existsSync(walPath) && statSync(walPath).size > 0) {
      throw new UmcmError('STORE_UNAVAILABLE', 'checkpoint 后 WAL 仍有内容，拒绝备份', 'wal_not_empty');
    }
    copyFileSync(paths.dbFile, join(target, 'state', 'umcm.sqlite'));

    for (const b of referenced) {
      const src = blobPath(paths.blobsDir, b.sha256);
      if (!existsSync(src)) {
        blobsMissing.push(b.sha256);
        continue;
      }
      const dst = blobPath(join(target, 'archive', 'blobs'), b.sha256);
      mkdirSync(join(dst, '..'), { recursive: true });
      copyFileSync(src, dst);
      blobsCopied += 1;
    }

    // 配置副本：默认不含密钥。
    let configCopy: unknown = {};
    if (existsSync(paths.configFile)) {
      try {
        configCopy = stripSecrets(JSON.parse(readFileSync(paths.configFile, 'utf8')));
      } catch {
        configCopy = { error: 'config.json 无法解析，未复制' };
      }
    }
    writeFileSync(join(target, 'config.json'), `${JSON.stringify(configCopy, null, 2)}\n`, { mode: 0o600 });

    includeSecrets = opts.includeSecrets === true;
    if (includeSecrets) {
      if (!existsSync(paths.secretsFile)) {
        throw new UmcmError('NOT_FOUND', '数据根中没有 secrets.json，无法导出密钥', 'secrets_missing');
      }
      copyFileSync(paths.secretsFile, join(target, 'secrets.json'));
    }

    // 遗忘/删除控制记录快照（不含被删正文；控制选择器密钥不导出）。
    const controlRows = (() => {
      const db2 = new DbAdapter(paths.dbFile, { readOnly: true });
      try {
        return db2.all<Record<string, unknown>>('SELECT * FROM memory_controls ORDER BY id ASC');
      } finally {
        db2.close();
      }
    })();
    writeFileSync(
      join(target, 'controls.json'),
      `${JSON.stringify({ exportedAtMs: nowMs, controls: controlRows }, null, 2)}\n`,
      { mode: 0o600 },
    );

    manifest = {
      formatVersion: BACKUP_FORMAT_VERSION,
      product: PRODUCT,
      productVersion: PRODUCT_VERSION,
      spec: SPEC_VERSION,
      stage: STAGE,
      schemaVersion,
      sqlSha256: FROZEN_SQL_SHA256,
      dbId,
      createdAtMs: nowMs,
      createdAtIso: new Date(nowMs).toISOString(),
      sourceDataRoot: paths.root,
      counts,
      files: manifestFiles(target),
      secretsIncluded: includeSecrets,
      note: '离线完整备份：主库为 WAL checkpoint 后的副本；附件仅含仍被引用的 blob；config.json 为去密钥副本。',
    };
    writeFileSync(join(target, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

    const verify = verifyBackup(target);
    if (!verify.ok) {
      throw new UmcmError('STORE_UNAVAILABLE', `备份自检失败：${verify.problems.join('；')}`, 'backup_selfcheck_failed');
    }
    // 自检只读打开数据库会生成空的旁路文件；清理掉，保持备份目录只含 manifest 列出的文件。
    for (const rel of TRANSIENT_DB_FILES) {
      const full = join(target, rel);
      try {
        if (existsSync(full) && statSync(full).size === 0) unlinkSync(full);
      } catch {
        /* 忽略清理失败：不影响备份内容 */
      }
    }
  } catch (err) {
    // 新备份失败：只清理本次创建的暂存目录，旧备份保持不变。
    rmSync(target, { recursive: true, force: true });
    throw err;
  }

  // 新备份已通过完整校验：此时才替换旧备份。
  if (existsSync(outDir)) {
    const aside = `${outDir}.replaced-${nowMs}`;
    renameSync(outDir, aside);
    try {
      renameSync(target, outDir);
    } catch (err) {
      try {
        renameSync(aside, outDir);
      } catch {
        /* 回滚失败时如实抛出原始错误 */
      }
      rmSync(target, { recursive: true, force: true });
      throw err;
    }
    rmSync(aside, { recursive: true, force: true });
  } else {
    renameSync(target, outDir);
  }

  return { outDir, manifest, walCheckpoint, blobsCopied, blobsMissing, secretsIncluded: includeSecrets, verified: true };
}

/**
 * 第三轮独立验收：待审核恢复副本的识别与运行入口拒绝。
 *
 * 复用 restore 时写入的 `restore-report.json` 审核标记（`reviewRequired`），
 * 不新增数据库表、额外服务或审核状态机：
 *   - `reviewRequired === true` 的数据根**不是**运行数据根，普通 start 与实际运行入口必须拒绝启动；
 *   - 报告缺失（普通数据根）或 `reviewRequired === false`（正常合并后的恢复副本）不受影响；
 *   - 报告存在但无法解析时按「需要审核」处理（fail-closed），避免绕过。
 */
export const RESTORE_REPORT_FILE = 'restore-report.json';

export type ReviewState = {
  reviewRequired: boolean;
  controlsStatus: string | null;
  reportPath: string;
  reason: 'ok' | 'marked' | 'unreadable';
};

export function readReviewState(dataRoot: string): ReviewState {
  const reportPath = join(dataRoot, RESTORE_REPORT_FILE);
  if (!existsSync(reportPath)) {
    return { reviewRequired: false, controlsStatus: null, reportPath, reason: 'ok' };
  }
  try {
    const raw = JSON.parse(readFileSync(reportPath, 'utf8')) as {
      reviewRequired?: unknown;
      controls?: { status?: unknown };
    };
    const controlsStatus = typeof raw.controls?.status === 'string' ? raw.controls.status : null;
    if (raw.reviewRequired === true) {
      return { reviewRequired: true, controlsStatus, reportPath, reason: 'marked' };
    }
    return { reviewRequired: false, controlsStatus, reportPath, reason: 'ok' };
  } catch {
    return { reviewRequired: true, controlsStatus: null, reportPath, reason: 'unreadable' };
  }
}

/** 供 start / 实际运行入口 / init 复用的拒绝提示。 */
export function reviewRefusalMessage(state: ReviewState): string {
  const detail =
    state.reason === 'unreadable'
      ? `${state.reportPath} 无法解析`
      : `${state.reportPath} 标记 reviewRequired=true（controls.status=${state.controlsStatus ?? 'unknown'}）`;
  return (
    `该数据根是待审核的恢复副本，不是运行数据根，拒绝启动/初始化：${detail}。` +
    '请先人工复核该目录的 restore-report.json，再按《升级卸载备份恢复说明.md》重新执行带控制合并的恢复' +
    '（只有 controls.status=merged 的恢复副本才允许作为运行数据根）。'
  );
}

/* ------------------------------ 校验 ------------------------------ */

export function verifyBackup(backupDir: string): VerifyReport {
  const dir = resolve(backupDir);
  const problems: string[] = [];
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    return { ok: false, problems: ['缺少 manifest.json'], manifest: null, freeBytes: null, requiredBytes: 0 };
  }
  let manifest: BackupManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
  } catch {
    return { ok: false, problems: ['manifest.json 无法解析'], manifest: null, freeBytes: null, requiredBytes: 0 };
  }
  if (manifest === null || typeof manifest !== 'object') {
    return { ok: false, problems: ['manifest.json 结构非法'], manifest: null, freeBytes: null, requiredBytes: 0 };
  }
  if (manifest.formatVersion !== BACKUP_FORMAT_VERSION) {
    problems.push(`manifest formatVersion 不受支持：${String(manifest.formatVersion)}`);
  }
  const compatibleSchemas: readonly string[] = [SCHEMA_VERSION, ...PREVIOUS_SCHEMA_VERSIONS];
  if (!compatibleSchemas.includes(String(manifest.schemaVersion))) {
    problems.push(`备份 schema_version=${String(manifest.schemaVersion)} 与本程序 ${SCHEMA_VERSION} 不兼容`);
  }
  if (manifest.sqlSha256 !== FROZEN_SQL_SHA256) {
    problems.push('备份记录的冻结 SQL 哈希与本程序不一致');
  }
  if (typeof manifest.dbId !== 'string' || manifest.dbId.length === 0) problems.push('manifest 缺少 dbId');
  if (manifest.counts === null || typeof manifest.counts !== 'object') problems.push('manifest 缺少 counts');

  // P1-05：备份目录中不允许任何符号链接（否则恢复可能越界读取或写入）。
  for (const link of findSymlinks(dir)) problems.push(`备份中存在不允许的符号链接：${link}`);

  let requiredBytes = 0;
  const files: unknown = manifest.files;
  if (!Array.isArray(files)) {
    problems.push('manifest.files 不是数组');
  } else {
    const seen = new Set<string>();
    for (const raw of files) {
      if (raw === null || typeof raw !== 'object') {
        problems.push('manifest.files 存在非对象条目');
        continue;
      }
      const f = raw as ManifestFile;
      const rel = f.path;
      if (typeof rel !== 'string' || rel.length === 0) {
        problems.push('manifest.files 存在缺少 path 的条目');
        continue;
      }
      const segments = rel.split('/');
      if (isAbsolute(rel) || rel.includes('\\') || segments.some((x) => x === '' || x === '.' || x === '..')) {
        problems.push(`manifest 路径不安全（越界或非规范）：${rel}`);
        continue;
      }
      if (typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256)) {
        problems.push(`manifest 哈希格式非法：${rel}`);
        continue;
      }
      if (!Number.isSafeInteger(f.bytes) || f.bytes < 0) {
        problems.push(`manifest 字节数非法：${rel}`);
        continue;
      }
      if (seen.has(rel)) {
        problems.push(`manifest 中路径重复：${rel}`);
        continue;
      }
      seen.add(rel);
      const full = join(dir, rel);
      if (!isInsideDir(dir, full)) {
        problems.push(`manifest 路径越界：${rel}`);
        continue;
      }
      if (hasSymlinkComponent(dir, rel)) {
        problems.push(`备份中存在不允许的符号链接：${rel}`);
        continue;
      }
      if (!existsSync(full)) {
        problems.push(`缺少文件 ${rel}`);
        continue;
      }
      const st = lstatSync(full);
      if (!st.isFile()) {
        problems.push(`不是普通文件：${rel}`);
        continue;
      }
      requiredBytes += st.size;
      if (st.size !== f.bytes) problems.push(`文件大小不符 ${rel}（${st.size} ≠ ${f.bytes}）`);
      else if (sha256File(full) !== f.sha256) problems.push(`文件哈希不符 ${rel}`);
    }
    for (const req of REQUIRED_MANIFEST_FILES) {
      if (!seen.has(req)) problems.push(`manifest 未列出必需文件 ${req}`);
    }
    for (const onDisk of listFilesRecursive(dir)) {
      if (onDisk === 'manifest.json') continue;
      if (TRANSIENT_DB_FILES.includes(onDisk)) {
        const full = join(dir, onDisk);
        if (onDisk.endsWith('-wal') && existsSync(full) && statSync(full).size > 0) {
          problems.push('备份包含非空 WAL（备份不完整）');
        }
        continue;
      }
      if (!seen.has(onDisk)) problems.push(`备份目录中存在未列入 manifest 的文件：${onDisk}`);
    }
  }

  const dbFile = join(dir, 'state', 'umcm.sqlite');
  if (!existsSync(dbFile)) problems.push('缺少 state/umcm.sqlite');
  else {
    let db: DbAdapter | null = null;
    try {
      db = new DbAdapter(dbFile, { readOnly: true });
      const integrity = db.get<{ integrity_check: string }>('PRAGMA integrity_check');
      if (integrity?.integrity_check !== 'ok') {
        problems.push(`备份数据库完整性检查失败：${String(integrity?.integrity_check)}`);
      }
      const fk = db.all<Record<string, unknown>>('PRAGMA foreign_key_check');
      if (fk.length > 0) problems.push(`备份数据库外键检查失败：${fk.length} 处`);
      const schema = db.get<{ value: string }>("SELECT value FROM meta WHERE key='schema_version'");
      if (!compatibleSchemas.includes(String(schema?.value))) problems.push(`备份库内 schema_version=${String(schema?.value)} 不兼容`);
      const dbId = db.get<{ value: string }>("SELECT value FROM meta WHERE key='db_id'");
      if (dbId?.value !== manifest.dbId) problems.push('备份库 db_id 与 manifest 不一致');
      // 附件完整性：库内仍被引用的 blob 必须在备份目录中，且内容哈希必须与文件名一致。
      const refs = db.all<{ sha256: string }>(
        `SELECT DISTINCT b.sha256 FROM blobs b JOIN event_attachments a ON a.blob_hash=b.sha256 WHERE a.status='present'`,
      );
      for (const r of refs) {
        const blobFile = blobPath(join(dir, 'archive', 'blobs'), r.sha256);
        if (!existsSync(blobFile)) {
          problems.push(`备份缺少仍被引用的附件 ${r.sha256}`);
          continue;
        }
        if (sha256File(blobFile) !== r.sha256) {
          problems.push(`附件内容哈希与文件名不符：${r.sha256}`);
        }
      }
    } catch (err) {
      problems.push(`备份数据库无法打开：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      db?.close();
    }
  }
  // 磁盘空间在恢复时按实际目标位置检查（此处只如实报告备份所在位置，不作为阻断项）。
  const free = freeBytesOf(dir);
  return { ok: problems.length === 0, problems, manifest, freeBytes: free, requiredBytes };
}

/* ------------------------------ 遗忘控制合并 ------------------------------ */

type ControlRow = {
  id: string;
  scope: string;
  scope_id: string;
  subject_key: string;
  aliases_json: string;
  cutoff_event_id: number;
  cutoff_occurred_ms: number;
  created_ms: number;
  state: string;
  created_generation?: number;
  released_generation?: number | null;
  released_ms?: number | null;
  lifecycle_note?: string | null;
};

/** H01：控制行的完整持久化列（合并时逐列处理，不允许遗漏代次与生命周期字段）。 */
const CONTROL_COLUMNS = [
  'scope',
  'scope_id',
  'subject_key',
  'aliases_json',
  'cutoff_event_id',
  'cutoff_occurred_ms',
  'created_ms',
  'state',
  'created_generation',
  'released_generation',
  'released_ms',
  'lifecycle_note',
] as const;

function controlColumnsOf(db: DbAdapter): string[] {
  const present = new Set(db.all<{ name: string }>('PRAGMA table_info(memory_controls)').map((c) => c.name));
  return CONTROL_COLUMNS.filter((c) => present.has(c));
}

function selectorWithKey(key: string, text: string): string {
  const digest = createHmac('sha256', key).update(normalizeEventText(text), 'utf8').digest('hex');
  return `${TEXT_SELECTOR_PREFIX}${digest.slice(0, 32)}`;
}

function parseAliases(json: string): string[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * 把「当前」数据根的遗忘/删除控制合并进恢复副本。
 * 关键点：控制记录里的原文选择器由各库自己的 control_text_key 计算，
 * 因此不能只拷行——必须先用各自密钥把命中事件与派生记忆撤下，再统一密钥并导入行。
 */
export function mergeControls(
  restoredDb: DbAdapter,
  restoredStore: Store,
  liveDb: DbAdapter | null,
  options: { skipLive?: boolean } = {},
): ControlsMergeReport {
  const report: ControlsMergeReport = {
    status: 'not_merged',
    liveControls: 0,
    importedControls: 0,
    updatedControls: 0,
    blockedControls: 0,
    releasedControlsClamped: 0,
    markedEvents: 0,
    revokedMemories: 0,
    revokedTasks: 0,
    quarantinedMemories: 0,
    strippedSelectors: 0,
    erasedKeysImported: 0,
    erasedEventsApplied: 0,
    keyAligned: true,
    importedScopeExpansions: 0,
    importedLifecycleEvents: 0,
    importedEvidenceLinks: 0,
    controlGeneration: 0,
    controlProblems: [],
    warnings: [],
  };
  const now = Date.now();
  const backupRows = restoredDb.all<ControlRow>('SELECT * FROM memory_controls ORDER BY id ASC');
  const backupKey = restoredStore.meta('control_text_key');
  const maxEventId = restoredDb.get<{ m: number }>('SELECT COALESCE(MAX(id),0) m FROM events')?.m ?? 0;

  const skipLive = options.skipLive === true || liveDb === null;
  const liveRows: ControlRow[] = skipLive ? [] : liveDb.all<ControlRow>('SELECT * FROM memory_controls ORDER BY id ASC');
  const liveKey = skipLive
    ? undefined
    : liveDb.get<{ value: string }>("SELECT value FROM meta WHERE key='control_text_key'")?.value;
  report.liveControls = liveRows.length;

  // A03：当前数据根的物理删除 tombstone（erased_event_keys）。
  // 旧备份可能仍包含已被物理删除的事件；不合并 tombstone 会让这些内容复活。
  const liveErased =
    skipLive || liveDb === null
      ? []
      : liveDb.all<{ source_id: string; conversation_id: string; event_key: string; erased_ms: number }>(
          'SELECT source_id, conversation_id, event_key, erased_ms FROM erased_event_keys ORDER BY source_id, conversation_id, event_key',
        );

  // 事件文本只读一次；两个密钥各算一遍选择器。
  const events = restoredDb.all<{ id: number; text: string | null; extract_error: string | null }>(
    "SELECT id, text, extract_error FROM events WHERE text IS NOT NULL AND text != ''",
  );

  const markMatching = (key: string, rows: ControlRow[]): void => {
    const blocked = rows.filter((r) => r.state === 'blocked');
    if (blocked.length === 0) return;
    const selectorToControl = new Map<string, string>();
    for (const r of blocked) {
      for (const a of parseAliases(r.aliases_json)) {
        if (isTextSelector(a)) selectorToControl.set(a, r.id);
      }
    }
    if (selectorToControl.size === 0) return;
    for (const ev of events) {
      if (ev.text === null) continue;
      if (ev.extract_error !== null && ev.extract_error.startsWith(REVOKED_MARK)) continue;
      const controlId = selectorToControl.get(selectorWithKey(key, ev.text));
      if (controlId === undefined) continue;
      restoredDb.run(
        `UPDATE events SET auto_eligible=0,
           extract_status=CASE WHEN extract_status IN ('pending','running') THEN 'skipped' ELSE extract_status END,
           extract_run_id=CASE WHEN extract_status IN ('pending','running') THEN NULL ELSE extract_run_id END,
           extract_error=? WHERE id=?`,
        `${REVOKED_MARK}${controlId}`,
        ev.id,
      );
      const revoked = revokeDerivedForEvent(restoredDb, restoredStore, ev.id, now);
      report.markedEvents += 1;
      report.revokedMemories += revoked.memoriesAffected.length;
      report.revokedTasks += revoked.tasksAffected.length;
    }
  };

  restoredDb.transaction(() => {
    // 1) 备份自身的控制（用备份密钥）——保证恢复副本不会复活备份时代已遗忘的内容。
    if (backupKey !== undefined) markMatching(backupKey, backupRows);
    // 2) 当前数据根的控制（用当前密钥）——覆盖「备份后遗忘」的内容。
    if (liveKey !== undefined) markMatching(liveKey, liveRows);

    // 3) 统一密钥：有当前密钥就用当前密钥（当前控制记录的选择器才有意义）。
    if (liveKey !== undefined && backupKey !== liveKey) {
      if (backupKey !== undefined) {
        report.keyAligned = false;
        report.warnings.push(
          '备份与当前数据根的原文选择器密钥不同：备份内控制记录的选择器已按备份密钥对现有事件生效，' +
            '导入当前控制后改用当前密钥；备份独有的旧选择器不再覆盖未来新事件。',
        );
      }
      restoredDb.run(
        "INSERT INTO meta(key,value) VALUES('control_text_key',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        liveKey,
      );
    }

    // 4) 导入当前控制行（当前优先）；备份独有行保留 subject_key 级抑制，必要时剥离失效选择器。
    const liveIds = new Set(liveRows.map((r) => r.id));
    const restoredColumns = controlColumnsOf(restoredDb);
    const liveColumns = new Set(liveDb === null ? [] : controlColumnsOf(liveDb));
    for (const r of liveRows) {
      const exists = restoredDb.get<{ id: string }>('SELECT id FROM memory_controls WHERE id=?', r.id) !== undefined;
      const cutoffEventId = r.state === 'released' ? Math.max(r.cutoff_event_id, maxEventId) : r.cutoff_event_id;
      if (r.state === 'released' && cutoffEventId !== r.cutoff_event_id) report.releasedControlsClamped += 1;
      if (r.state === 'blocked') report.blockedControls += 1;
      // H01：逐列导入全部控制字段；当前数据根缺失的列不覆盖恢复副本已有值（不伪造）。
      const columns = restoredColumns.filter((c) => liveColumns.has(c));
      const values: (string | number | null)[] = columns.map((c) => {
        if (c === 'cutoff_event_id') return cutoffEventId;
        const v = (r as unknown as Record<string, unknown>)[c];
        if (v === null || v === undefined) return null;
        if (typeof v === 'string' || typeof v === 'number') return v;
        return String(v);
      });
      if (exists) {
        restoredDb.run(
          `UPDATE memory_controls SET ${columns.map((c) => `${c}=?`).join(', ')} WHERE id=?`,
          ...values,
          r.id,
        );
        report.updatedControls += 1;
      } else {
        restoredDb.run(
          `INSERT INTO memory_controls(id,${columns.join(',')}) VALUES(${['?', ...columns.map(() => '?')].join(',')})`,
          r.id,
          ...values,
        );
        report.importedControls += 1;
      }
      appendControlLifecycleEvent(restoredDb, r.id, 'merged', r.created_generation ?? 0, now, {
        source: 'live_merge',
        state: r.state,
        restoredScopeId: r.scope_id,
      }, `${r.id}:merged:${now}`);
    }

    // H01：歧义作用域保护必须随控制一并合并（并集，幂等）。
    if (liveDb !== null) {
      const expansions = liveDb.all<{
        control_id: string; scope: string; scope_id: string; reason: string; created_ms: number;
      }>('SELECT control_id,scope,scope_id,reason,created_ms FROM control_scope_expansions');
      for (const e of expansions) {
        const control = restoredDb.get<{ id: string }>('SELECT id FROM memory_controls WHERE id=?', e.control_id);
        if (control === undefined) {
          report.controlProblems.push(`作用域扩展指向不存在的控制 ${e.control_id}`);
          continue;
        }
        restoredDb.run(
          `INSERT INTO control_scope_expansions(control_id,scope,scope_id,reason,created_ms)
           VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING`,
          e.control_id,
          e.scope,
          e.scope_id,
          e.reason,
          e.created_ms,
        );
        report.importedScopeExpansions += 1;
      }

      // H01：控制生命周期审计事件（并集，幂等）。
      const lifecycle = liveDb.all<{
        id: string; control_id: string; seq: number; event_kind: string; generation: number; at_ms: number; detail_json: string;
      }>('SELECT id,control_id,seq,event_kind,generation,at_ms,detail_json FROM control_lifecycle_events');
      for (const ev of lifecycle) {
        const control = restoredDb.get<{ id: string }>('SELECT id FROM memory_controls WHERE id=?', ev.control_id);
        if (control === undefined) continue;
        restoredDb.run(
          `INSERT INTO control_lifecycle_events(id,control_id,seq,event_kind,generation,at_ms,detail_json)
           VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
          ev.id,
          ev.control_id,
          ev.seq,
          ev.event_kind,
          ev.generation,
          ev.at_ms,
          ev.detail_json,
        );
        report.importedLifecycleEvents += 1;
      }

      // H01：控制—证据关系；只导入恢复副本中仍然存在的事件。
      const links = liveDb.all<{ control_id: string; event_id: number; link_kind: string; created_ms: number }>(
        'SELECT control_id,event_id,link_kind,created_ms FROM control_evidence_links',
      );
      for (const l of links) {
        const control = restoredDb.get<{ id: string }>('SELECT id FROM memory_controls WHERE id=?', l.control_id);
        const event = restoredDb.get<{ id: number }>('SELECT id FROM events WHERE id=?', l.event_id);
        if (control === undefined || event === undefined) continue;
        restoredDb.run(
          `INSERT INTO control_evidence_links(control_id,event_id,link_kind,created_ms)
           VALUES(?,?,?,?) ON CONFLICT DO NOTHING`,
          l.control_id,
          l.event_id,
          l.link_kind,
          l.created_ms,
        );
        report.importedEvidenceLinks += 1;
      }

      // H01：当前控制数据的兼容性与完整性检查。
      for (const problem of controlDataProblems(liveDb)) report.controlProblems.push(problem);
    }

    // H01：重建全局控制代次分配状态（单调不倒退、不重复）。
    const liveMetaGen = liveDb === null
      ? 0
      : Number(liveDb.get<{ value: string }>("SELECT value FROM meta WHERE key='control_generation'")?.value ?? '0');
    const restoredMetaGen = Number(
      restoredDb.get<{ value: string }>("SELECT value FROM meta WHERE key='control_generation'")?.value ?? '0',
    );
    const aligned = Math.max(
      Number.isSafeInteger(liveMetaGen) ? liveMetaGen : 0,
      Number.isSafeInteger(restoredMetaGen) ? restoredMetaGen : 0,
      maxObservedControlGeneration(restoredDb),
    );
    restoredDb.run(
      "INSERT INTO meta(key,value) VALUES('control_generation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      String(aligned),
    );
    report.controlGeneration = aligned;
    // A03：合并物理删除 tombstone。恢复副本中仍存在的、已被当前数据根物理删除的事件，
    // 必须按同一套撤销派生流程删除；并写入 tombstone 防止宿主补采再次摄入。
    for (const t of liveErased) {
      const ev = restoredDb.get<{ id: number }>(
        'SELECT id FROM events WHERE source_id=? AND conversation_id=? AND event_key=?',
        t.source_id,
        t.conversation_id,
        t.event_key,
      );
      if (ev !== undefined) {
        eraseEvent(restoredDb, restoredStore, ev.id);
        report.erasedEventsApplied += 1;
      }
      restoredDb.run(
        'INSERT INTO erased_event_keys(source_id,conversation_id,event_key,erased_ms) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
        t.source_id,
        t.conversation_id,
        t.event_key,
        t.erased_ms,
      );
      report.erasedKeysImported += 1;
    }

    // released 控制在导入并夹紧 cutoff 后会抑制旧备份事件；这些事件派生的记忆/任务
    // 必须与运行时使用同一失效规则，不能继续作为 active 事实。
    const liveControlIds = new Set(liveRows.map((r) => r.id));
    const suppressedEvents = restoredDb.all<{
      id: number; text: string | null; occurred_ms: number | null; received_ms: number | null; extract_error: string | null;
    }>('SELECT id,text,occurred_ms,received_ms,extract_error FROM events');
    for (const ev of suppressedEvents) {
      const reason = suppressionReason(restoredDb, restoredStore, ev);
      if (reason === null || !liveControlIds.has(reason.controlId) || reason.reason === 'revoked_mark') continue;
      const revoked = revokeDerivedForEvent(restoredDb, restoredStore, ev.id, now);
      report.revokedMemories += revoked.memoriesAffected.length;
      report.revokedTasks += revoked.tasksAffected.length;
    }

    if (backupKey !== undefined && liveKey !== undefined && backupKey !== liveKey) {
      for (const r of backupRows) {
        if (liveIds.has(r.id)) continue;
        const aliases = parseAliases(r.aliases_json);
        const kept = aliases.filter((a) => !isTextSelector(a));
        const stripped = aliases.length - kept.length;
        if (stripped > 0) {
          restoredDb.run('UPDATE memory_controls SET aliases_json=? WHERE id=?', JSON.stringify(kept), r.id);
          report.strippedSelectors += stripped;
        }
      }
    }
  });

  if (options.skipLive === true) {
    report.status = 'not_merged';
    report.warnings.push(
      '按要求未合并当前实例的遗忘/删除控制记录；恢复副本仅保留备份自身的控制，需人工复核后再启用召回。',
    );
  } else if (liveDb === null) {
    report.status = 'no_live_controls';
    report.warnings.push(
      '未找到当前数据根，无法核对当前遗忘/删除控制；旧备份内容可能可被自动召回，需人工复核后再启用召回。',
    );
  } else if (report.keyAligned && report.controlProblems.length === 0) {
    report.status = 'merged';
  } else {
    report.status = 'partial';
  }
  if (report.controlProblems.length > 0) {
    report.warnings.push(
      '当前控制记录存在兼容性/完整性问题，已按保守原则合并并要求人工复核：' + report.controlProblems.join('；'),
    );
  }
  if (report.erasedKeysImported > 0) {
    report.warnings.push(
      `已合并当前数据根的 ${report.erasedKeysImported} 条物理删除记录；` +
        `其中 ${report.erasedEventsApplied} 个旧备份中的事件已按物理删除处理（不再可检索、不可被再次摄入）。`,
    );
  }
  if (report.releasedControlsClamped > 0) {
    report.warnings.push(
      `已把 ${report.releasedControlsClamped} 条 released 控制的 cutoff_event_id 夹到恢复副本的最大事件 ID，` +
        '使旧备份中已释放的内容默认仍被抑制，需所有者复核后再次释放。',
    );
  }
  // F05：合并控制之后隔离无法证明「晚于 release 建立」的恢复记录（不删除，置为 superseded）。
  const quarantined = quarantineSuppressedMemories(restoredDb, restoredStore, now);
  report.quarantinedMemories = quarantined.length;
  if (quarantined.length > 0) {
    report.warnings.push(
      `已隔离 ${quarantined.length} 条恢复记录：这些记录无法证明在控制 release 之后建立，按保守原则不再复活。`,
    );
  }
  return report;
}

/* ------------------------------ 恢复 ------------------------------ */

export type RestoreOptions = {
  backupDir: string;
  intoDir: string;
  liveDataRoot: string;
  acceptUnverifiedControls?: boolean;
  switchDataRoot?: boolean;
  /** P1-04：恢复其他实例的备份必须显式确认，且默认不混用身份与控制记录。 */
  allowForeignInstance?: boolean;
  /** 是否合并当前实例的遗忘/删除控制（同一实例默认合并；其他实例默认不合并）。 */
  mergeLiveControls?: boolean;
  nowMs?: number;
};

function readLiveDbId(liveRoot: string): string | null {
  const idFile = join(liveRoot, 'state', 'db_id');
  if (existsSync(idFile)) {
    const v = readFileSync(idFile, 'utf8').trim();
    if (v.length > 0) return v;
  }
  const dbFile = join(liveRoot, 'state', 'umcm.sqlite');
  if (!existsSync(dbFile)) return null;
  try {
    const db = new DbAdapter(dbFile, { readOnly: true });
    try {
      return db.get<{ value: string }>("SELECT value FROM meta WHERE key='db_id'")?.value ?? null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function restoreBackup(opts: RestoreOptions): RestoreReport {
  const backupDir = resolve(opts.backupDir);
  const verify = verifyBackup(backupDir);
  if (!verify.ok || verify.manifest === null) {
    throw new UmcmError('STORE_UNAVAILABLE', `备份校验失败：${verify.problems.join('；')}`, 'backup_invalid');
  }
  const manifest = verify.manifest;
  const liveRoot = resolve(opts.liveDataRoot);
  const intoDir = resolve(opts.intoDir);

  // P1-01/P1-05：恢复目标不得与数据根或备份目录重叠；空间在**实际目标位置**检查。
  assertSafeRestoreTarget(liveRoot, intoDir, backupDir);
  const free = freeBytesOf(nearestExistingDir(intoDir));
  if (free !== null && free < verify.requiredBytes * 2) {
    throw new UmcmError(
      'STORE_UNAVAILABLE',
      `恢复目标位置磁盘空间不足：可用 ${free} 字节，约需 ${verify.requiredBytes * 2} 字节`,
      'restore_no_space',
    );
  }
  if (existsSync(intoDir)) {
    const st = lstatSync(intoDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new UmcmError('OPERATION_CONFLICT', `恢复目标路径不是目录：${intoDir}`, 'restore_target_not_dir');
    }
    if (readdirSync(intoDir).length > 0) {
      throw new UmcmError('OPERATION_CONFLICT', `恢复目标目录非空：${intoDir}`, 'restore_dir_not_empty');
    }
  }

  // P1-04：实例身份核对。
  const liveDbFile = join(liveRoot, 'state', 'umcm.sqlite');
  const liveExists = existsSync(liveDbFile);
  const liveDbId = liveExists ? readLiveDbId(liveRoot) : null;
  const sameInstance = liveDbId !== null && liveDbId === manifest.dbId;
  const foreign = liveExists && !sameInstance;
  if (foreign && opts.allowForeignInstance !== true) {
    throw new UmcmError(
      'OPERATION_CONFLICT',
      `备份属于其他实例（备份 db_id=${manifest.dbId}，当前 db_id=${String(liveDbId)}）；` +
        '确认要恢复其他实例的数据后使用 --allow-foreign-instance（默认不混用身份与控制记录）。',
      'foreign_instance',
    );
  }
  // 第二轮审计：同一实例恢复旧备份必须合并当前遗忘/删除控制，不允许通过关闭合并选项绕过。
  if (sameInstance && opts.mergeLiveControls === false) {
    throw new UmcmError(
      'OPERATION_CONFLICT',
      '同一实例恢复必须合并当前遗忘/删除控制记录，不允许使用 --merge-live-controls false 绕过（未写入任何数据）。',
      'live_controls_merge_required',
    );
  }
  const mergeLive = foreign ? opts.mergeLiveControls === true : opts.mergeLiveControls !== false;

  const stamp = opts.nowMs ?? Date.now();
  const staging = `${intoDir}.umcm-restore-${stamp}`;
  if (existsSync(staging)) {
    throw new UmcmError('OPERATION_CONFLICT', `临时恢复目录已存在：${staging}`, 'restore_staging_exists');
  }
  mkdirSync(staging, { recursive: true });
  let stagingOwned = true;

  let controls: ControlsMergeReport;
  let verification: RestoreReport['verification'];
  let revokedGrants = 0;
  try {
    // 复制（不移动）备份内容，并逐文件复核哈希；失败只清理本次创建的临时目录。
    for (const f of manifest.files) {
      const src = join(backupDir, f.path);
      const dst = join(staging, f.path);
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(src, dst);
      if (sha256File(dst) !== f.sha256) {
        throw new UmcmError('STORE_UNAVAILABLE', `恢复副本哈希复核失败：${f.path}`, 'restore_hash_mismatch');
      }
    }
    copyFileSync(join(backupDir, 'manifest.json'), join(staging, 'manifest.json'));

    // P1-04：同一实例保留当前本地鉴权凭据与必要运行配置（默认备份本身仍不含密钥）。
    if (sameInstance) {
      const liveSecrets = join(liveRoot, 'secrets.json');
      if (existsSync(liveSecrets)) copyFileSync(liveSecrets, join(staging, 'secrets.json'));
      if (!existsSync(join(staging, 'config.json'))) {
        const liveConfig = join(liveRoot, 'config.json');
        if (existsSync(liveConfig)) copyFileSync(liveConfig, join(staging, 'config.json'));
      }
      for (const name of ['db_id', 'schema_version', 'product_version']) {
        const src = join(liveRoot, 'state', name);
        if (existsSync(src)) {
          mkdirSync(join(staging, 'state'), { recursive: true });
          copyFileSync(src, join(staging, 'state', name));
        }
      }
    }

    const cfg = resolveConfig({ dataRoot: staging });
    const paths = pathsOf(cfg);
    const { db, store } = openOffline(paths);
    try {
      migrate(db, MIGRATIONS_DIR);
      const integrity = db.get<{ integrity_check: string }>('PRAGMA integrity_check');
      const fk = db.all<Record<string, unknown>>('PRAGMA foreign_key_check');
      verification = {
        integrity: String(integrity?.integrity_check ?? 'unknown'),
        schemaVersion: store.meta('schema_version') ?? 'unknown',
        events: db.get<{ n: number }>('SELECT COUNT(*) n FROM events')?.n ?? 0,
        memories: db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n ?? 0,
        conversations: db.get<{ n: number }>('SELECT COUNT(*) n FROM conversations')?.n ?? 0,
      };
      if (verification.integrity !== 'ok') {
        throw new UmcmError('STORE_UNAVAILABLE', `恢复副本完整性检查失败：${verification.integrity}`, 'restore_integrity_failed');
      }
      if (fk.length > 0) {
        throw new UmcmError('STORE_UNAVAILABLE', `恢复副本外键检查失败：${fk.length} 处`, 'restore_fk_failed');
      }
      // 基本查询：确认核心表可读。
      db.all('SELECT id FROM events ORDER BY id DESC LIMIT 1');
      db.all('SELECT id FROM memories ORDER BY id DESC LIMIT 1');

      // S5 收口：恢复旧备份不得让备份时刻的旧授权继续生效。
      // 在**恢复副本**中把尚未失效（未撤销且未过期）的旧凭证统一标记为 revoked_ms=now：
      // - 凭证历史记录保留，不删除整表；
      // - 备份之后才撤销/签发的凭证也不会因快照回滚而复活（未撤销的一律作废）；
      // - 恢复失败时原运行数据根未被触碰，其有效凭证不受影响；
      // - 恢复完成后可按当前状态重新签发新凭证。
      // 不额外绑定 restoreEpoch：凭证在恢复时已全部作废，且 control_generation 机制继续
      // 保证控制生命周期变化后旧凭证失效，restoreEpoch 只用于宿主对账，不参与授权判定。
      const hasGrants = db.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='explicit_read_grants'",
      );
      if (hasGrants !== undefined) {
        const before = db.get<{ n: number }>(
          'SELECT COUNT(*) n FROM explicit_read_grants WHERE revoked_ms IS NULL AND (expires_ms IS NULL OR expires_ms>?)',
          stamp,
        )?.n ?? 0;
        db.run(
          'UPDATE explicit_read_grants SET revoked_ms=? WHERE revoked_ms IS NULL AND (expires_ms IS NULL OR expires_ms>?)',
          stamp,
          stamp,
        );
        revokedGrants = before;
      }

      let liveDb: DbAdapter | null = null;
      if (mergeLive && liveExists && resolve(liveRoot) !== resolve(paths.root)) {
        try {
          liveDb = new DbAdapter(liveDbFile, { readOnly: true });
        } catch {
          liveDb = null;
        }
      }
      try {
        controls = mergeControls(db, store, liveDb, { skipLive: !mergeLive });
      } finally {
        liveDb?.close();
      }
      // A04：恢复/切换必须生成新的 restoreEpoch，且与恢复事务一起落盘。
      // 只在真正切换为运行数据根时生成；失败或未提交时运行数据根未被触碰，当前有效代次不变。
      if (opts.switchDataRoot === true) {
        store.bumpRestoreEpoch();
      }
      // 合并结果先落盘，避免切换后控制记录仍在 WAL 中。
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      db.close();
    }

    if (controls.status === 'no_live_controls' && opts.acceptUnverifiedControls !== true) {
      throw new UmcmError(
        'OPERATION_CONFLICT',
        '无法核对当前遗忘/删除控制记录，已放弃恢复（未覆盖现有数据库）。确认风险后使用 --accept-unverified-controls 重试。',
        'controls_unverified',
      );
    }

    const prelim: RestoreReport = {
      backupDir,
      intoDir,
      verified: true,
      switched: false,
      revokedGrants,
      reviewRequired: controls.status !== 'merged',
      replacedDataRoot: null,
      backup: {
        createdAtMs: manifest.createdAtMs,
        createdAtIso: manifest.createdAtIso,
        dbId: manifest.dbId,
        schemaVersion: manifest.schemaVersion,
        counts: manifest.counts,
      },
      controls,
      verification,
      warnings: [...controls.warnings],
    };
    writeFileSync(join(staging, 'restore-report.json'), `${JSON.stringify(prelim, null, 2)}\n`, { mode: 0o600 });

    if (existsSync(intoDir)) rmdirSync(intoDir); // 只可能是空目录（上面已校验）
    renameSync(staging, intoDir);
    stagingOwned = false;
  } catch (err) {
    if (stagingOwned) {
      rmSync(staging, { recursive: true, force: true });
    }
    throw err;
  }

  // 切换必须显式请求；旧数据根保留为 .replaced-<时间戳>，不自动当作回退数据。
  let switched = false;
  let replaced: string | null = null;
  const livePaths = pathsOf(resolveConfig({ dataRoot: liveRoot }));
  const switchWarnings: string[] = [];
  // 第二轮审计：只有控制记录被充分核对（merged）时才允许切换为运行数据根；
  // partial / no_live_controls / not_merged 只能恢复到独立待审核目录。
  const reviewRequired = controls.status !== 'merged';
  const switchRequested = opts.switchDataRoot === true;
  if (switchRequested && reviewRequired) {
    switchWarnings.push(
      `控制记录未能充分核对（status=${controls.status}），已拒绝切换为运行数据根；` +
        `恢复副本保留在独立待审核目录 ${intoDir}，需人工复核后按《升级卸载备份恢复说明.md》重新执行带合并的恢复。`,
    );
  }
  if (switchRequested && !reviewRequired) {
    // 实机首轮缺陷修复（Android 恢复切换兼容性）：
    //   - 权威锁位于数据根**之外**的稳定路径 `<数据根>.umcm.lock`，切换只 rename 数据根目录本身，
    //     锁路径与锁 inode 全程不变，因此不需要硬链接（Android 上硬链接返回 EACCES），
    //     也不使用复制锁文件 / 内存锁 / PID 判断替代真实互斥；
    //   - 旧锁 `<数据根>/umcm.lock` 随旧数据根被改名，切换后用 rename 把同一 inode 移回运行数据根，
    //     防止旧版本入口与新入口各持不同锁；
    //   - 先写切换日志，崩溃后由 recoverInterruptedSwitch 前向完成或回滚。
    replaced = `${livePaths.root}.replaced-${stamp}`;
    // N02：切换日志必须记录切换前后的数据库身份，崩溃恢复据此判断「切换是否真的完成」，
    // 不再仅凭目录存在判断；身份不可确定时拒绝切换（不做任何目录改名）。
    const originalId = readRootIdentity(livePaths.root);
    const restoredId = readRootIdentity(intoDir);
    if (originalId.dbId === null || !originalId.hasDb || restoredId.dbId === null || !restoredId.hasDb) {
      throw new UmcmError(
        'OPERATION_CONFLICT',
        `无法确认切换前后的数据库身份（运行数据根 db_id=${originalId.dbId ?? '缺失'}，` +
          `恢复副本 db_id=${restoredId.dbId ?? '缺失'}），已拒绝切换数据根（未做任何目录改名）；` +
          `恢复副本保留在 ${intoDir}。`,
        'restore_switch_identity_unknown',
      );
    }
    const journalPath = writeSwitchJournal(
      livePaths.root,
      intoDir,
      replaced,
      stamp,
      restoredId.dbId,
      originalId.dbId,
    );
    try {
      if (existsSync(livePaths.root)) renameSync(livePaths.root, replaced);
      renameSync(intoDir, livePaths.root);
      switched = true;
    } catch (err) {
      // P1-04：切换失败不得留下当前数据根缺失。
      let rolledBack = false;
      if (!existsSync(livePaths.root) && replaced !== null && existsSync(replaced)) {
        try {
          renameSync(replaced, livePaths.root);
          rolledBack = true;
        } catch {
          /* 回滚失败时保留切换日志，交由崩溃恢复处理 */
        }
      }
      if (rolledBack) {
        try {
          unlinkSync(journalPath);
        } catch {
          /* 忽略 */
        }
      }
      throw new UmcmError(
        'STORE_UNAVAILABLE',
        `切换数据根失败，${rolledBack ? '已回滚（当前数据根保持不变）' : `回滚失败，已保留切换日志 ${journalPath} 供下次自动恢复`}：` +
          `${err instanceof Error ? err.message : String(err)}`,
        'restore_switch_failed',
      );
    }
    const lock = moveLegacyLockBack(livePaths.root, replaced);
    if (lock.pending) {
      // 保留切换日志：下次入口会在持锁状态下重试移回，避免新旧入口各持不同锁。
      switchWarnings.push(
        `切换已完成，但${lock.detail}；已保留切换日志 ${journalPath}，下次启动/维护时会在持锁状态下重试。`,
      );
    } else {
      try {
        unlinkSync(journalPath);
      } catch {
        /* 忽略 */
      }
    }
  }

  const reportDir = switched ? livePaths.root : intoDir;
  const report: RestoreReport = {
    backupDir,
    intoDir: switched ? livePaths.root : intoDir,
    verified: true,
    switched,
    reviewRequired,
    replacedDataRoot: replaced,
    backup: {
      createdAtMs: manifest.createdAtMs,
      createdAtIso: manifest.createdAtIso,
      dbId: manifest.dbId,
      schemaVersion: manifest.schemaVersion,
      counts: manifest.counts,
    },
    controls,
    verification,
    warnings: [...controls.warnings, ...switchWarnings],
  };
  if (sameInstance) {
    report.warnings.push('同一实例恢复：已保留当前本地鉴权凭据与必要运行配置（备份本身仍不含密钥）。');
  }
  try {
    writeFileSync(join(reportDir, 'restore-report.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  } catch (err) {
    report.warnings.push(`恢复报告写入失败（数据已就位）：${err instanceof Error ? err.message : String(err)}`);
  }
  return report;
}

/** 备份内容摘要（用于恢复前提示备份时间与范围）。 */
export function describeBackup(
  backupDir: string,
): { createdAtIso: string; dbId: string; counts: BackupManifest['counts']; secretsIncluded: boolean } | null {
  const manifestPath = join(resolve(backupDir), 'manifest.json');
  if (!existsSync(manifestPath)) return null;
  try {
    const m = JSON.parse(readFileSync(manifestPath, 'utf8')) as BackupManifest;
    return { createdAtIso: m.createdAtIso, dbId: m.dbId, counts: m.counts, secretsIncluded: m.secretsIncluded };
  } catch {
    return null;
  }
}
