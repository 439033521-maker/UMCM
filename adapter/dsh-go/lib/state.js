/**
 * 适配器自有持久状态（§9.2：source_id 与 ACK checkpoint 放在宿主专属适配器配置目录，不放 Core 数据）。
 *
 * 内容：
 *   - sourceId（首次生成后不再变化）
 *   - 每个会话的 ACK 进度（连续前缀 + 乱序集合）、覆盖范围、跳过原因
 *   - 真人事件指纹索引（跨会话/分支继承去重，避免重复自动提取继承记录）
 *   - 真人事件 eventKey → Core eventId 映射（写操作授权时提供证据引用）
 *
 * 不包含：任何用户/助手原文、任何凭据。
 */

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fchmodSync, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { chmod as chmodAsync, mkdir as mkdirAsync, open as openAsync, unlink as unlinkAsync, writeFile as writeFileAsync } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalStateDir, claimStateOwnership, ensureCanonicalStateDir } from './state-ownership.js';

const STATE_VERSION = 1;
/** HF14-06 last-known-good checkpoint（同根同身份核验后才可恢复）。 */
const CHECKPOINT_KIND = 'umcm-adapter-state-checkpoint';
const MAX_CHECKPOINT_BYTES = 32 * 1024 * 1024;
/** HF23 R03：清理失败待处理 tmp 的有界上限；达上限先清后写，不无界堆积。 */
const MAX_PENDING_TMP_CLEANUP = 4;

/**
 * HF23 R02 安全读取普通文件（active/checkpoint/坏原件读回共用）：
 * 先 lstat 核验类型，非普通文件（FIFO/目录/文件 symlink/设备）
 * 直接返回不打开，绝不阻塞等待写端；普通文件以
 * O_RDONLY|O_NOFOLLOW|O_NONBLOCK（平台无此 flag 时退化为
 * lstat+fstat 同 dev/ino 核验）打开同一 fd，fstat 确认为普通
 * 文件且与 lstat 同一文件后单次读完并 close。
 * @returns {{kind:'read',raw:Buffer}|{kind:'missing'|'non_regular'|'too_large'}|{kind:'io_error',code:string}}
 */
function readRegularFileOnce(path, { maxBytes = null } = {}) {
  let lst;
  try {
    lst = lstatSync(path);
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'io_error', code: err?.code ?? 'unknown' };
  }
  if (!lst.isFile()) return { kind: 'non_regular' };
  if (maxBytes !== null && lst.size > maxBytes) return { kind: 'too_large' };
  const flags = fsConstants.O_RDONLY
    | (fsConstants.O_NOFOLLOW ?? 0)
    | (fsConstants.O_NONBLOCK ?? 0);
  let fd;
  try {
    fd = openSync(path, flags);
  } catch (err) {
    if (err?.code === 'ENOENT') return { kind: 'missing' };
    if (err?.code === 'ELOOP') return { kind: 'non_regular' };
    return { kind: 'io_error', code: err?.code ?? 'unknown' };
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) return { kind: 'non_regular' };
    if (fst.dev !== lst.dev || fst.ino !== lst.ino) {
      return { kind: 'io_error', code: 'file_identity_changed' };
    }
    if (maxBytes !== null && fst.size > maxBytes) return { kind: 'too_large' };
    return { kind: 'read', raw: readFileSync(fd) };
  } catch (err) {
    return { kind: 'io_error', code: err?.code ?? 'unknown' };
  } finally {
    try { closeSync(fd); } catch { /* 读结果已定，close 失败不改判 */ }
  }
}

/**
 * HF23 P01：stateJson 与 payload（stateJson+'\n'）双摘要只哈希
 * 一遍正文——Hash.copy() 取 state 摘要后原 hash 续加换行；
 * 无 copy 的运行环境退化为两次哈希，摘要值不变。
 */
function snapshotHashes(stateJson) {
  const hash = createHash('sha256').update(stateJson, 'utf8');
  const stateSha256 = typeof hash.copy === 'function'
    ? hash.copy().digest('hex')
    : createHash('sha256').update(stateJson, 'utf8').digest('hex');
  const payloadSha256 = hash.update('\n', 'utf8').digest('hex');
  return { stateSha256, payloadSha256 };
}

function isPlainObject(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
const isNonNegInt = (v) => Number.isSafeInteger(v) && v >= 0;
const isSeqInt = (v) => Number.isSafeInteger(v) && v >= -1;
const isOptString = (v) => v === undefined || v === null || typeof v === 'string';
const isOptBool = (v) => v === undefined || typeof v === 'boolean';
const isOptMs = (v) => v === undefined || v === null
  || (typeof v === 'number' && Number.isFinite(v) && v >= 0);

/**
 * HF15-02 已落盘 state 深度结构校验：合法旧格式缺可选字段按旧
 * 转换（undefined 放行），但已出现字段类型/边界不合法一律损坏，
 * 绝不吞错生成新身份；未知可选字段保留兼容，未知未来版本永不
 * 由此迁移。返回 null=合法，字符串=损坏原因码。
 */
function validatePersistedState(parsed) {
  if (!isPlainObject(parsed)) return 'not_object';
  if (parsed.v !== STATE_VERSION && parsed.v !== undefined && parsed.v !== 0) return 'unknown_version';
  if (typeof parsed.sourceId !== 'string' || parsed.sourceId.length === 0
    || parsed.sourceId.length > 512) return 'missing_source_id';
  if (!isOptMs(parsed.createdAtMs)) return 'bad_created_at';
  if (!(parsed.registered === undefined || parsed.registered === null
    || isPlainObject(parsed.registered))) return 'bad_registered';
  if (!isOptString(parsed.coreDbId) || !isOptString(parsed.coreRestoreEpoch)) {
    return 'bad_core_identity';
  }
  if (parsed.conversations !== undefined && !isPlainObject(parsed.conversations)) return 'bad_conversations';
  for (const conv of Object.values(parsed.conversations ?? {})) {
    if (!isPlainObject(conv)) return 'bad_conversation_entry';
    if (!isOptMs(conv.firstSeenMs) || !isOptMs(conv.lastEventMs)) return 'bad_conversation_time';
    if (conv.ackedUpTo !== undefined && !isSeqInt(conv.ackedUpTo)) return 'bad_ack';
    if (conv.maxSeqSeen !== undefined && !isSeqInt(conv.maxSeqSeen)) return 'bad_ack';
    if (conv.ackedExtra !== undefined
      && (!Array.isArray(conv.ackedExtra) || !conv.ackedExtra.every(isNonNegInt))) return 'bad_ack';
    for (const k of ['skipped', 'conflicts', 'humanEventIds', 'retryWait']) {
      if (conv[k] !== undefined && !isPlainObject(conv[k])) return 'bad_conversation_map';
    }
    if (conv.humanEventIds !== undefined
      && !Object.values(conv.humanEventIds).every((v) => Number.isSafeInteger(v))) {
      return 'bad_human_event_ids';
    }
    if (conv.retryWait !== undefined && !Object.values(conv.retryWait).every((v) => isPlainObject(v)
      && (v.attempts === undefined || isNonNegInt(v.attempts))
      && (v.atMs === undefined || isOptMs(v.atMs))
      && (v.lastError === undefined || typeof v.lastError === 'string'))) return 'bad_retry_wait';
    if (conv.inflight !== undefined
      && (!Array.isArray(conv.inflight) || !conv.inflight.every(isNonNegInt))) return 'bad_inflight';
    if (conv.counters !== undefined && (!isPlainObject(conv.counters)
      || !Object.values(conv.counters).every((v) => typeof v === 'number'
        && Number.isFinite(v) && v >= 0))) return 'bad_counters';
    if (!isOptBool(conv.backfillDone) || !isOptBool(conv.needsReconcile)) return 'bad_conversation_flag';
    if (!(conv.inheritedBoundary === undefined || conv.inheritedBoundary === null
      || isNonNegInt(conv.inheritedBoundary))) return 'bad_boundary';
    if (!isOptString(conv.boundarySource) || !isOptString(conv.parentSession)
      || !isOptString(conv.coreCheckpoint) || !isOptString(conv.ackDbId)
      || !isOptString(conv.ackEpoch) || !isOptString(conv.coverage)) return 'bad_conversation_string';
  }
  if (parsed.humanFingerprints !== undefined && !isPlainObject(parsed.humanFingerprints)) return 'bad_fingerprints';
  if (parsed.humanFingerprints !== undefined
    && !Object.values(parsed.humanFingerprints).every((v) => isPlainObject(v)
      && (v.conversationId === undefined || typeof v.conversationId === 'string')
      && (v.seq === undefined || isNonNegInt(v.seq))
      && isOptMs(v.atMs))) return 'bad_fingerprints';
  return null;
}

/** 配置的 sourceId 与已持久化身份冲突：不得静默替换，必须明确提示。 */
export class StateConflictError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'StateConflictError';
    this.detail = detail;
  }
}
const MAX_ACKED_EXTRA = 5000;
const MAX_SKIPPED = 2000;
const MAX_EVENT_IDS = 200;
/** A05：在途与等待重试记录的有界上限（只为如实报告与重启恢复，不新增状态表）。 */
const MAX_INFLIGHT = 2000;
const MAX_RETRY_WAIT = 2000;

function emptyConversation(nowMs) {
  return {
    firstSeenMs: nowMs,
    lastEventMs: null,
    /** 已连续 ACK 的最大 seq（从 0 起）；-1 表示尚未 ACK 任何事件。 */
    ackedUpTo: -1,
    /** 乱序 ACK 的 seq（尚未并入连续前缀）。 */
    ackedExtra: [],
    /** 明确跳过且不再重试的 seq → 原因码。 */
    skipped: {},
    /** U06：Core 明确冲突但未归档的 seq；传输结束但覆盖不得报 complete_range。 */
    conflicts: {},
    maxSeqSeen: -1,
    /** 是否完成过一次历史快照补采。 */
    backfillDone: false,
    /** 宿主声明的继承边界（seq < boundary 视为继承/种子历史）。 */
    inheritedBoundary: null,
    boundarySource: 'unknown',
    parentSession: null,
    /** Core 侧 checkpoint（用于 checkpointBase，避免游标回退）。 */
    coreCheckpoint: null,
    coverage: 'unknown',
    counters: {
      ingested: 0,
      duplicate: 0,
      suppressed: 0,
      conflict: 0,
      inherited: 0,
      skipped: 0,
      failed: 0,
    },
    /**
     * A04：本会话 ACK/映射/游标状态所属的 Core 数据库身份与恢复代次。
     * 与当前已核对身份不一致时，这些状态一律不得作为当前数据库事实使用。
     */
    ackDbId: null,
    ackEpoch: null,
    /** A04：代次变化后需要与 Core 重新对账（重读宿主快照并重新确认）。 */
    needsReconcile: false,
    /** 真人事件 eventKey → Core eventId（最近 MAX_EVENT_IDS 条）。 */
    humanEventIds: {},
    /** A05：已提交未确认（in-flight）的 seq。重启后仍可如实报告，并重新提交。 */
    inflight: [],
    /** A05：等待重试（retry-wait）的 seq → { attempts, lastError, atMs }。 */
    retryWait: {},
  };
}

/**
 * A04：作废依赖 Core 已持久化结果的同步状态（ACK、水位、稀疏集合、跳过结论、
 * Core 游标、eventKey→eventId 映射、覆盖范围与计数）。
 * 宿主侧事实（firstSeenMs/lastEventMs/maxSeqSeen/backfillDone/继承边界/父会话）保持不变。
 */
/** 该会话是否已经产生过依赖 Core 身份的 ACK 派生状态（决定代次变化时是否需要作废）。 */
function hasAckDerivedState(conv) {
  if (typeof conv.ackedUpTo === 'number' && conv.ackedUpTo >= 0) return true;
  if (Array.isArray(conv.ackedExtra) && conv.ackedExtra.length > 0) return true;
  if (conv.skipped !== null && typeof conv.skipped === 'object' && Object.keys(conv.skipped).length > 0) return true;
  if (typeof conv.coreCheckpoint === 'string' && conv.coreCheckpoint.length > 0) return true;
  if (conv.humanEventIds !== null && typeof conv.humanEventIds === 'object' && Object.keys(conv.humanEventIds).length > 0) return true;
  if (conv.coverage !== undefined && conv.coverage !== null && conv.coverage !== 'unknown') return true;
  return false;
}

function resetConversationSyncState(conv) {
  conv.ackedUpTo = -1;
  conv.ackedExtra = [];
  conv.skipped = {};
  conv.conflicts = {};
  conv.coreCheckpoint = null;
  conv.humanEventIds = {};
  conv.coverage = 'unknown';
  conv.counters = { ingested: 0, duplicate: 0, suppressed: 0, conflict: 0, inherited: 0, skipped: 0, failed: 0 };
  conv.inflight = [];
  conv.retryWait = {};
  conv.needsReconcile = true;
}

export class AdapterState {
  /**
   * @param {object} opts
   * @param {string} opts.dir 状态目录
   * @param {import('./log.js').AdapterLogger} opts.logger
   * @param {number} [opts.maxFingerprints]
   * @param {string|null} [opts.sourceId] 配置里声明的 sourceId（首次初始化时使用）
   * @param {() => number} [opts.now]
   */
  constructor({ dir, logger, maxFingerprints = 5000, sourceId = null, now = () => Date.now(), saveCoalesceMs = 200, saveRetryMinMs = 500, saveRetryMaxMs = 30_000, io = null, checkpointMinIntervalMs = 60_000 }) {
    this.logger = logger;
    // HF22：owner 资源标识 = 规范化状态根目录（realpath 归一别名）。
    this.dir = canonicalStateDir(dir);
    this._ownership = null;
    this._ownershipFinalized = false;
    this._ownerRevokedNoted = false;
    this._publishAttempt = 0;
    // HF23：终结原因（state_owner_revoked/state_finalized）与
    // tmp 清理待处理集合（只含本实例确认创建的 tmp，有界）。
    this._terminalReason = null;
    this._pendingTmpCleanup = new Set();
    this._tmpCleanupError = null;
    this.maxFingerprints = maxFingerprints;
    this.now = now;
    // HF8-03：串行异步原子写。dirty 合并（coalesce）后由单一 writer 落盘；
    // generation 区分快照新旧，旧写完成不得把 dirty 误清、不得覆盖更新状态。
    this.saveCoalesceMs = Number.isSafeInteger(saveCoalesceMs) && saveCoalesceMs >= 0 ? saveCoalesceMs : 200;
    this.saveRetryMinMs = Number.isSafeInteger(saveRetryMinMs) && saveRetryMinMs >= 1 ? saveRetryMinMs : 500;
    this.saveRetryMaxMs = Number.isSafeInteger(saveRetryMaxMs) && saveRetryMaxMs >= this.saveRetryMinMs ? saveRetryMaxMs : 30_000;
    // HF22 发布缝：异步准备（mkdir/writeFile/chmod）+ 可选
    // beforePublish 屏障/故障注入钩子，正式发布只走同步
    // owner 校验 + renameSync 发布段；io.rename 不再用于正式
    // 发布，避免已提交的异步 rename 跨 owner 生效。HF23 准备段
    // 先 io.open('wx') 独占创建 tmp 取得 fd 再 io.writeFile(fd)，
    // 创建归属可证；注入 io 无 open 时退化为 writeFile flag:'wx'
    // （EEXIST 不删他人文件），既有故障注入 seam 保持。
    this.io = io ?? {
      mkdir: mkdirAsync, open: openAsync, writeFile: writeFileAsync,
      chmod: chmodAsync, unlink: unlinkAsync,
    };
    this.generation = 0;
    this.persistedGeneration = 0;
    this.stats = { writes: 0, writeBytes: 0, failures: 0, lastError: null, checkpointWrites: 0, checkpointBytes: 0, recoveries: 0 };
    this.checkpointMinIntervalMs = Number.isSafeInteger(checkpointMinIntervalMs) && checkpointMinIntervalMs >= 0
      ? checkpointMinIntervalMs : 60_000;
    this._lastCheckpointMs = null;
    this._checkpointPending = false;
    this._lastCheckpointStateSha = null;
    // HF21-04：checkpoint 去重/节流绑定身份；identity 变化不复用旧 hash，
    // 且首次新身份 checkpoint 不受普通节流延迟。
    this._lastCheckpointIdentity = null;
    this._checkpointError = null;
    this._checkpointFailures = 0;
    this._checkpointTimer = null;
    this._lastPersistedPayloadSha = null;
    // HF21-04：最近一次真实成功落盘的不可变快照（force flush 只用它，
    // 绝不 serialize 尚未落盘的 mutable state）。
    this._lastPersistedSnapshot = null;
    // HF14-06：损坏/未知版本/权限错误时 stateUnavailable，暂停身份相关同步，
    // 不生成新身份、不覆盖原件；checkpoint 核验通过才恢复。
    this.stateUnavailable = false;
    this.recoveryRequired = false;
    this.loadError = null;
    this.recoveredFromCheckpoint = false;
    this.preservedCorruptFile = null;
    this._dirty = false;
    this._saveTimer = null;
    this._writer = null;
    this._writeFailures = 0;
    this._flushUrgent = 0;
    this._fingerprintCount = null;
    this._humanIdCounts = new WeakMap();
    Object.defineProperty(this, 'dirty', {
      enumerable: true,
      get() { return this._dirty; },
      set(v) {
        if (v && this.stateUnavailable) return; // HF14-06：不可信状态绝不 scheduleSave 覆盖原件
        if (v) {
          this._dirty = true;
          this.generation += 1;
          // HF22：失权实例只收尾内存变更，不再排写入任务。
          if (this.isStateOwner()) this.scheduleSave();
        } else {
          this._dirty = false;
        }
      },
    });
    this.configuredSourceId = typeof sourceId === 'string' && sourceId.length > 0 ? sourceId : null;
    // HF23 R02 启动单次读取流程（全同步、无 await，inspect 结果
    // 不跨异步边界缓存）：ensure 规范目录 → inspectActiveOnce
    // （lstat 先验类型、非普通文件不打开、合法文件单次
    // read/parse/validate）→ source 冲突在 claim 前拒绝（不撤销
    // 原 owner、不改文件）→ claim（旧 token 立即失效）→
    // load(inspection) 复用同一结果 adopt/recover。
    let ensureError = null;
    try {
      this.dir = ensureCanonicalStateDir(dir);
    } catch (err) {
      // 目录初始化失败（如路径为文件）：不取得写权，load 状态机
      // 将如实 markUnavailable；无 owner 绝不发布正式文件。
      ensureError = err;
      this.dir = canonicalStateDir(dir);
    }
    this.file = join(this.dir, 'state.json');
    this.checkpointFile = join(this.dir, 'state.checkpoint.json');
    const inspection = this.#inspectActiveOnce();
    if (inspection.kind === 'parsed' && inspection.invalidReason === null
      && this.configuredSourceId !== null
      && inspection.parsed.sourceId !== this.configuredSourceId) {
      throw new StateConflictError(
        `适配器状态目录已绑定 sourceId=${inspection.parsed.sourceId}，与配置的 sourceId=${this.configuredSourceId} 冲突；` +
          '请改用原 sourceId、换一个 stateDir，或先人工确认后删除旧状态目录。',
        { persisted: inspection.parsed.sourceId, configured: this.configuredSourceId },
      );
    }
    if (ensureError !== null) {
      this._ownership = null;
      this.logger.warn('state_ownership_claim_failed', { code: ensureError?.code ?? 'unknown' });
    } else {
      try {
        this._ownership = claimStateOwnership(this.dir, { ensure: false, canonicalDir: this.dir });
        this.dir = this._ownership.dir;
        this.file = join(this.dir, 'state.json');
        this.checkpointFile = join(this.dir, 'state.checkpoint.json');
        // HF23：失权通知驱动自身 timer 清理（microtask 派发，
        // 不进发布临界段）；最终判断仍在各操作点实时检查。
        this._ownership.onRevoked(({ reason }) => {
          if (this._terminalReason === null) this._terminalReason = reason;
          if (reason === 'state_owner_revoked') this.#noteRevoked();
        });
      } catch (err) {
        this._ownership = null;
        this.logger.warn('state_ownership_claim_failed', { code: err?.code ?? 'unknown' });
      }
    }
    this._initialInspection = inspection;
    this.data = {
      v: STATE_VERSION,
      sourceId: null,
      createdAtMs: null,
      registered: null,
      /** A04：最近一次回执携带的 Core 数据库身份；变化即作废 eventKey → eventId 映射。 */
      coreDbId: null,
      conversations: {},
      /** 指纹 → { conversationId, seq, atMs } */
      humanFingerprints: {},
    };
    try {
      this.load(this._initialInspection);
    } catch (err) {
      // 初始化失败清理自身登记，不复活已被撤销的旧 owner。
      this._ownership?.release();
      this._ownership = null;
      throw err;
    } finally {
      this._initialInspection = null;
    }
  }

  /** HF22：当前是否仍持有本目录发布权。 */
  isStateOwner() {
    return this._ownership !== null && !this._ownershipFinalized && this._ownership.isOwner();
  }

  /** HF22：active / draining / revoked。 */
  get ownershipStatus() {
    if (this._ownership === null || this._ownershipFinalized) return 'revoked';
    return this._ownership.status();
  }

  /** 失权首次观测：清自身 timer、记一条边界日志（不重复刷）。 */
  #noteRevoked() {
    if (this._ownerRevokedNoted) return;
    this._ownerRevokedNoted = true;
    if (this._saveTimer !== null) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    this.#clearCheckpointTimer();
    this.logger.warn('state_owner_revoked', { dir: this.dir });
  }

  /**
   * HF23 R01 共用实例生命周期 gate（collector/tools/core-client
   * 在开始新操作及每个 await 后真正发送前消费）：以同一 owner
   * token 实时检查为准，不复制可能过期的 enabled 布尔。
   * active 可开始新操作；draining（最终 dispose 收尾中）只可
   * 完成已接收工作、不再开始新操作；被接管 state_owner_revoked；
   * 本实例最终终结 state_finalized。普通 Collector.stop 不改变
   * owner，gate 保持放行（stop 语义由 Collector 自身管理）。
   * @returns {{ok:true}|{ok:false,reason:'state_owner_revoked'|'state_finalized'}}
   */
  operationGate() {
    if (this._terminalReason !== null) return { ok: false, reason: this._terminalReason };
    if (this._ownershipFinalized) return { ok: false, reason: 'state_finalized' };
    if (this._ownership === null || !this._ownership.isOwner()) {
      return { ok: false, reason: 'state_owner_revoked' };
    }
    if (this._ownership.status() === 'draining') {
      return { ok: false, reason: 'state_finalized' };
    }
    return { ok: true };
  }

  /** HF23：本实例是否可以开始新操作（operationGate 的布尔形）。 */
  canStartOperation() {
    return this.operationGate().ok;
  }

  /**
   * HF23 失权一次性通知：被接管或最终终结时经 microtask 调用
   * 一次 cb({dir, reason})，reason 与 operationGate 一致；token
   * 切换同步完成，回调不进文件发布临界段、失败不影响接管。
   * 已失权后订阅同样异步补发一次。返回退订函数。消费方只用
   * 它及时清 timer/唤醒等待者，最终判断仍查 operationGate()。
   */
  onOwnershipRevoked(cb) {
    if (typeof cb !== 'function') {
      throw new TypeError('onOwnershipRevoked callback must be a function');
    }
    if (this._ownership !== null) return this._ownership.onRevoked(cb);
    // claim 失败实例从未持有写权：同样一次性异步通知。
    let active = true;
    const reason = this._terminalReason
      ?? (this._ownershipFinalized ? 'state_finalized' : 'state_owner_revoked');
    queueMicrotask(() => {
      if (!active) return;
      try {
        const r = cb(Object.freeze({ dir: this.dir, reason }));
        if (r !== null && typeof r === 'object' && typeof r.catch === 'function') r.catch(() => {});
      } catch { /* 通知失败不影响接管 */ }
    });
    return () => { active = false; };
  }

  /**
   * HF22 最终卸载终结写权（与普通 Collector.stop 区分）：幂等，
   * 匹配 token 才清理登记，迟到 finalize 不删后继 owner；终结后
   * 不可恢复写权、不可重新排写入任务。已在途的异步准备由发布段
   * fence 拒绝，只清自身 tmp。HF23：终结原因供 operationGate/
   * 失权通知区分（已被接管后迟到 finalize 仍报 revoked）。
   */
  finalizeOwnership(reason = 'dispose') {
    if (this._ownershipFinalized) return false;
    const takenOver = this._ownership !== null && !this._ownership.isOwner();
    this._ownershipFinalized = true;
    if (this._terminalReason === null) {
      this._terminalReason = takenOver ? 'state_owner_revoked' : 'state_finalized';
    }
    if (this._saveTimer !== null) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    this.#clearCheckpointTimer();
    const released = this._ownership?.revoke('state_finalized') ?? false;
    // 本实例确认持有的待清理 tmp 在终结时再试清一次（不发布）。
    this.#retryPendingTmpCleanupSync();
    this.logger.info('state_ownership_finalized', { reason, releasedOwnRegistration: released });
    return true;
  }

  /**
   * HF23 R02 active 单次 inspect（constructor 预检与 load 共用，
   * 无副作用）：missing/non_regular/io_error/parsed（含
   * invalidReason，null=合法）。合法文件只 read/parse/validate
   * 一遍，结果在同一同步初始化内复用。
   */
  #inspectActiveOnce() {
    const r = readRegularFileOnce(this.file);
    if (r.kind !== 'read') return r;
    let parsed = null;
    let invalidReason = null;
    try {
      parsed = JSON.parse(r.raw.toString('utf8'));
      invalidReason = validatePersistedState(parsed);
    } catch {
      invalidReason = 'corrupt_json';
    }
    return { kind: 'parsed', raw: r.raw, parsed, invalidReason };
  }

  /* -------- HF23 R03 统一 tmp attempt：创建/发布/失败清理 -------- */

  /**
   * 一次发布尝试的 tmp 资源：名含完整 owner token + attempt +
   * 随机标记（不再只用 token 前 8 字符），同 pid/同 generation/
   * A-B 同目录也不撞名。created 只在独占创建成功后置位，
   * 清理只删本次真正创建的 tmp；corrupt-* 副本不属 tmp。
   */
  #beginTmpAttempt(target, generation = null) {
    this._publishAttempt += 1;
    const ownerToken = this._ownership?.token ?? 'noowner';
    const genTag = generation === null ? '' : `-${generation}`;
    const tmp = `${target}.tmp-${process.pid}-${ownerToken}-${this._publishAttempt}-${randomUUID()}${genTag}`;
    return { tmp, created: false, published: false };
  }

  /** 记录 close/cleanup 独立失败原因（不覆盖首发写失败）。 */
  #noteTmpCleanupFailure(code) {
    this._tmpCleanupError = code ?? 'unknown';
    this.logger.warn('state_tmp_cleanup_failed', { code: this._tmpCleanupError });
  }

  /**
   * 同步清理本次 tmp（未发布才清）：成功/已不存在即完成；
   * 失败登记有界 pending 并记录原因，绝不抛错掩盖首发失败。
   */
  #cleanupTmpAttemptSync(attempt) {
    if (!attempt.created || attempt.published) return true;
    try {
      unlinkSync(attempt.tmp);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        this._pendingTmpCleanup.add(attempt.tmp);
        this.#noteTmpCleanupFailure(err?.code);
        return false;
      }
    }
    this._pendingTmpCleanup.delete(attempt.tmp);
    if (this._pendingTmpCleanup.size === 0) this._tmpCleanupError = null;
    return true;
  }

  /** 异步清理本次 tmp（writer 统一清理边界；语义同同步版）。 */
  async #cleanupTmpAttemptAsync(attempt) {
    if (!attempt.created || attempt.published) return true;
    try {
      const unlink = typeof this.io.unlink === 'function' ? this.io.unlink : unlinkAsync;
      await unlink(attempt.tmp);
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        this._pendingTmpCleanup.add(attempt.tmp);
        this.#noteTmpCleanupFailure(err?.code);
        return false;
      }
    }
    this._pendingTmpCleanup.delete(attempt.tmp);
    if (this._pendingTmpCleanup.size === 0) this._tmpCleanupError = null;
    return true;
  }

  /** 重试清理本实例待处理 tmp（恢复权限后只清确认持有的）。 */
  #retryPendingTmpCleanupSync() {
    for (const tmp of [...this._pendingTmpCleanup]) {
      this.#cleanupTmpAttemptSync({ tmp, created: true, published: false });
    }
    return this._pendingTmpCleanup.size;
  }

  async #retryPendingTmpCleanupAsync() {
    for (const tmp of [...this._pendingTmpCleanup]) {
      await this.#cleanupTmpAttemptAsync({ tmp, created: true, published: false });
    }
    return this._pendingTmpCleanup.size;
  }

  /**
   * 待清理 tmp 达有界上限时拒绝再创建新快照 tmp（先清后写，
   * 避免清理持续失败时无界堆积大快照）；调用方先重试清理。
   */
  #assertTmpCleanupCapacity() {
    if (this._pendingTmpCleanup.size >= MAX_PENDING_TMP_CLEANUP) {
      throw Object.assign(
        new Error('pending tmp cleanup limit reached'),
        { code: 'tmp_cleanup_pending' },
      );
    }
  }

  /**
   * 同步独占创建并写入 tmp：openSync 'wx' 成功才标记 created，
   * EEXIST 不删他人文件；全量写 + 可选 fsync + fchmod + 可选
   * 长度核验；close 失败不覆盖首发错误（独立记录）。
   * @returns {number} 写入字节数
   */
  #writeTmpSync(attempt, payload, { fsync = false, verifyBytes = null } = {}) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
    const fd = openSync(attempt.tmp, 'wx', 0o600);
    attempt.created = true;
    let primary = null;
    try {
      let offset = 0;
      while (offset < buf.length) {
        offset += writeSync(fd, buf, offset, buf.length - offset);
      }
      if (fsync) fsyncSync(fd);
      fchmodSync(fd, 0o600);
      if (verifyBytes !== null && fstatSync(fd).size !== verifyBytes) {
        throw Object.assign(
          new Error('tmp write verify failed'),
          { code: 'checkpoint_write_verify_failed' },
        );
      }
    } catch (err) {
      primary = err;
    }
    try {
      closeSync(fd);
    } catch (err) {
      if (primary === null) primary = err;
      else this.#noteTmpCleanupFailure(err?.code);
    }
    if (primary !== null) throw primary;
    return buf.length;
  }

  /**
   * HF22 同步原子发布段：owner 最后校验与真实 renameSync 之间无
   * await、无用户回调，同一 JS 运行域内不可与接管交错。失权
   * 返回 'revoked'、rename 失败抛错，二者都由调用方统一清理
   * 边界删除本次 tmp（HF23：真正 renameSync 在清理范围内）。
   * 所有正式目标（active/checkpoint/recovery）共用此机制。
   */
  #publishTmpAttemptSync(attempt, target) {
    if (!this.isStateOwner()) {
      this.#noteRevoked();
      return 'revoked';
    }
    renameSync(attempt.tmp, target);
    attempt.published = true;
    return 'published';
  }

  #adoptParsed(parsed) {
    const conversations = parsed.conversations ?? {};
    for (const conv of Object.values(conversations)) {
      if (conv !== null && typeof conv === 'object') {
        if (!Array.isArray(conv.inflight)) conv.inflight = [];
        if (conv.retryWait === null || typeof conv.retryWait !== 'object') conv.retryWait = {};
        if (typeof conv.ackDbId !== 'string') conv.ackDbId = null;
        if (typeof conv.ackEpoch !== 'string') conv.ackEpoch = null;
        if (typeof conv.needsReconcile !== 'boolean') conv.needsReconcile = false;
        if (conv.conflicts === null || typeof conv.conflicts !== 'object') conv.conflicts = {};
      }
    }
    // HF15-02：保留原版本未知可选字段（兼容），已知字段归一化；
    // 未知未来版本根本不进 adopt，不存在降级 normalize。
    this.data = {
      ...parsed,
      v: STATE_VERSION,
      sourceId: parsed.sourceId,
      createdAtMs: parsed.createdAtMs ?? null,
      registered: parsed.registered ?? null,
      coreDbId: parsed.coreDbId ?? null,
      coreRestoreEpoch: parsed.coreRestoreEpoch ?? null,
      conversations,
      humanFingerprints: parsed.humanFingerprints ?? {},
    };
  }

  /** HF14-06/HF15-02 读取并核验 checkpoint：同根（本目录普通文件、
   * 不跟随 symlink）、同身份、完整性哈希、版本与深度结构。 */
  #readCheckpoint() {
    try {
      // HF23 R02：checkpoint 同样先验类型，非普通文件不打开不阻塞。
      const r = readRegularFileOnce(this.checkpointFile, { maxBytes: MAX_CHECKPOINT_BYTES });
      if (r.kind !== 'read') return null;
      const parsed = JSON.parse(r.raw.toString('utf8'));
      if (!isPlainObject(parsed) || parsed.kind !== CHECKPOINT_KIND || parsed.v !== STATE_VERSION) return null;
      if (parsed.savedAtMs !== undefined && !isOptMs(parsed.savedAtMs)) return null;
      if (validatePersistedState(parsed.state) !== null) return null;
      if (parsed.sourceId !== parsed.state.sourceId) return null;
      if ((parsed.coreDbId ?? null) !== (parsed.state.coreDbId ?? null)) return null;
      if ((parsed.coreRestoreEpoch ?? null) !== (parsed.state.coreRestoreEpoch ?? null)) return null;
      const digest = createHash('sha256').update(JSON.stringify(parsed.state), 'utf8').digest('hex');
      if (parsed.stateSha256 !== digest) return null;
      if (this.configuredSourceId !== null && parsed.sourceId !== this.configuredSourceId) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  #markUnavailable(reason, code, detail = {}) {
    this.stateUnavailable = true;
    this.recoveryRequired = true;
    // 只读报告：原因/版本/身份是否可读，不含原件路径与凭据。
    this.loadError = { reason, code: code ?? reason, ...detail };
    this.data.sourceId = null;
    this._dirty = false;
    this.logger.error('state_unavailable', { reason, code: this.loadError.code, recoveryRequired: true });
  }

  /**
   * HF14-06/HF15-02 损坏恢复（仅 corrupt_json / 已支持版本结构
   * 损坏 / state 缺失且 checkpoint 存在；unknown_version 与 IO
   * 错误永不走此路）：先把坏原件逐字节保留为
   * state.json.corrupt-<sha12> 并读回核验（已有副本哈希不符绝不
   * 覆盖），再以核验通过的 checkpoint 原子替换并读回核验；
   * 任一步失败都不覆盖原件、保持不可用。恢复后 ACK 派生状态
   * 一律 needsReconcile，旧水位不假定最新，gate 待对账/readback
   * 后由既有 reconcile 流程放开。
   * @param {Buffer|null} corruptBytes
   * @param {string} reason
   * @param {string|null} readableSourceId 坏原件可读出的 sourceId
   *   （结构损坏时）；与 checkpoint/config 不匹配即拒绝恢复。
   */
  #recoverFromCheckpoint(corruptBytes, reason, readableSourceId = null, readableCoreIdentity = null) {
    const checkpoint = this.#readCheckpoint();
    if (checkpoint === null) return false;
    if (readableSourceId !== null && readableSourceId !== checkpoint.sourceId) return false;
    // HF21-04：坏原件可读出的 Core 身份/代次与 checkpoint 不一致时
    // 拒绝恢复——旧身份 checkpoint 不得取代已知的更新身份（原件保留、
    // fail closed）；不可读时仍走既有同根+哈希+needsReconcile 合同。
    if (readableCoreIdentity !== null) {
      if (readableCoreIdentity.coreDbId !== null
        && readableCoreIdentity.coreDbId !== (checkpoint.coreDbId ?? null)) return false;
      if (readableCoreIdentity.coreRestoreEpoch !== null
        && readableCoreIdentity.coreRestoreEpoch !== (checkpoint.coreRestoreEpoch ?? null)) return false;
    }
    try {
      if (corruptBytes !== null) {
        const sha = createHash('sha256').update(corruptBytes).digest('hex');
        const preserved = `${this.file}.corrupt-${sha.slice(0, 12)}`;
        const existing = (() => {
          try { return lstatSync(preserved); } catch { return null; }
        })();
        if (existing !== null) {
          // 已有未核验副本：普通文件且哈希逐字节一致才可复用，
          // 否则不覆盖、不恢复（HF23：读回同样先验类型不阻塞）。
          if (!existing.isFile()) return false;
          const existingRead = readRegularFileOnce(preserved);
          if (existingRead.kind !== 'read') return false;
          const existingSha = createHash('sha256')
            .update(existingRead.raw).digest('hex');
          if (existingSha !== sha) return false;
        } else {
          const fd = openSync(preserved, 'wx', 0o600);
          try {
            let offset = 0;
            while (offset < corruptBytes.length) {
              offset += writeSync(fd, corruptBytes, offset, corruptBytes.length - offset);
            }
            fsyncSync(fd);
          } finally { closeSync(fd); }
          const verifyRead = readRegularFileOnce(preserved);
          if (verifyRead.kind !== 'read') return false;
          const verifySha = createHash('sha256')
            .update(verifyRead.raw).digest('hex');
          if (verifySha !== sha) return false;
        }
        this.preservedCorruptFile = preserved;
      }
      // HF23 R03：recovery 与 save/checkpoint/writer 同一 tmp
      // attempt 清理边界；corrupt-* 副本不是 tmp，永不自动删除。
      this.#retryPendingTmpCleanupSync();
      this.#assertTmpCleanupCapacity();
      const payload = `${JSON.stringify(checkpoint.state)}\n`;
      const attempt = this.#beginTmpAttempt(this.file);
      try {
        this.#writeTmpSync(attempt, payload, { fsync: true });
        if (this.#publishTmpAttemptSync(attempt, this.file) !== 'published') return false;
      } finally {
        this.#cleanupTmpAttemptSync(attempt);
      }
      // readback 核验：替换后 active 必须可解析、结构合法、身份一致。
      const readbackRead = readRegularFileOnce(this.file);
      const readback = readbackRead.kind === 'read'
        ? JSON.parse(readbackRead.raw.toString('utf8')) : null;
      if (readback === null || validatePersistedState(readback) !== null
        || readback.sourceId !== checkpoint.sourceId) {
        this.logger.error('state_recovery_readback_failed', { reason });
        return false;
      }
    } catch (err) {
      this.logger.error('state_recovery_failed', { reason, code: err?.code ?? 'unknown' });
      return false;
    }
    this.#adoptParsed(checkpoint.state);
    for (const conv of Object.values(this.data.conversations)) {
      if (isPlainObject(conv) && hasAckDerivedState(conv)) conv.needsReconcile = true;
    }
    this.recoveredFromCheckpoint = true;
    this._lastCheckpointStateSha = checkpoint.stateSha256;
    this._lastCheckpointIdentity = {
      sourceId: checkpoint.sourceId,
      coreDbId: checkpoint.coreDbId ?? null,
      coreRestoreEpoch: checkpoint.coreRestoreEpoch ?? null,
    };
    if (typeof checkpoint.savedAtMs === 'number') this._lastCheckpointMs = checkpoint.savedAtMs;
    this.stats.recoveries += 1;
    this.logger.warn('state_recovered_from_checkpoint', {
      reason, sourceId: this.data.sourceId, checkpointSavedAtMs: checkpoint.savedAtMs ?? null,
    });
    this.dirty = true; // 落盘 needsReconcile 标记（原件已保留，不覆盖坏文件证据）
    return true;
  }

  /** 目录内是否残留能证明既有身份的原件（corrupt 副本等）。 */
  #hasIdentityRemnants() {
    try {
      return readdirSync(this.dir).some((name) => name.startsWith('state.json.corrupt-')
        || name.startsWith('state.checkpoint.json'));
    } catch {
      return false;
    }
  }

  /**
   * HF15-02 load 恢复状态机：
   * - 确实新根（state/checkpoint 均不存在且无身份残留）才初始化；
   * - 合法旧版本（v 缺失/0/1）按既有转换 adopt；
   * - unknown_version：禁止 checkpoint 恢复/重写 active，原字节
   *   与 SHA 保留只读报告，等待兼容版本或用户明确恢复手段；
   * - corrupt_json/已支持版本结构损坏：同源核验通过才 checkpoint
   *   恢复；可读 sourceId 与 checkpoint/config 不匹配拒绝；
   *   结构损坏且身份不可读时须配置身份与 checkpoint 一致才证明
   *   同源（自动身份不凭同目录残留 checkpoint 冒认）；
   * - IO/权限/非普通文件：与损坏分离，不生成身份、不覆盖。
   */
  load(inspection = null) {
    // HF23 R02：constructor 与 load 共用 inspectActiveOnce 结果，
    // 合法文件不重复 read/parse；单独调用 load 时现场 inspect。
    const insp = inspection ?? this.#inspectActiveOnce();
    if (insp.kind === 'non_regular') {
      this.#markUnavailable('not_regular_file', 'state_not_regular_file');
      return;
    }
    if (insp.kind === 'io_error') {
      this.logger.warn('state_load_failed', { code: insp.code ?? 'unknown' });
      this.#markUnavailable('io_error', insp.code ?? 'unknown');
      return;
    }
    if (insp.kind === 'missing') {
      let checkpointPresent = false;
      try {
        lstatSync(this.checkpointFile);
        checkpointPresent = true;
      } catch (e) {
        if (e?.code !== 'ENOENT') {
          this.#markUnavailable('io_error', e?.code ?? 'unknown');
          return;
        }
      }
      if (checkpointPresent) {
        if (this.#recoverFromCheckpoint(null, 'state_missing_checkpoint_present')) return;
        this.#markUnavailable('state_missing_checkpoint_invalid', 'ENOENT');
        return;
      }
      if (this.#hasIdentityRemnants()) {
        this.#markUnavailable('identity_remnants_without_state', 'identity_remnants');
        return;
      }
      // 合法首次初始化（新根）：优先配置 sourceId，未配置才生成。
      this.data.sourceId = this.configuredSourceId ?? `dsh-go-${randomUUID().slice(0, 12)}`;
      this.data.createdAtMs = this.now();
      this.dirty = true;
      return;
    }
    const raw = insp.raw;
    const parsed = insp.parsed;
    const invalidReason = insp.invalidReason;
    if (invalidReason !== null) {
      this.logger.warn('state_load_failed', { code: invalidReason });
      if (invalidReason === 'unknown_version') {
        // 未来版本：不恢复、不重写、不落 checkpoint=旧数据。
        this.#markUnavailable('unknown_version', 'unknown_version', {
          persistedVersion: typeof parsed?.v === 'number' || typeof parsed?.v === 'string'
            ? parsed.v : null,
          activeSha256: createHash('sha256').update(raw).digest('hex'),
        });
        return;
      }
      const readableSourceId = isPlainObject(parsed)
        && typeof parsed.sourceId === 'string' && parsed.sourceId.length > 0
        ? parsed.sourceId : null;
      const readableCoreIdentity = isPlainObject(parsed) ? {
        coreDbId: typeof parsed.coreDbId === 'string' && parsed.coreDbId.length > 0
          ? parsed.coreDbId : null,
        coreRestoreEpoch: typeof parsed.coreRestoreEpoch === 'string'
          && parsed.coreRestoreEpoch.length > 0 ? parsed.coreRestoreEpoch : null,
      } : null;
      // 结构损坏且身份不可读：须可信配置身份证明同源才恢复；
      // corrupt_json 无法读出身份时以 checkpoint 完整性哈希 +
      // 同根 + 无冲突配置为据（HF14 既有恢复合同）。
      const identityProven = invalidReason === 'corrupt_json'
        || readableSourceId !== null
        || this.configuredSourceId !== null;
      if (identityProven
        && this.#recoverFromCheckpoint(raw, invalidReason, readableSourceId, readableCoreIdentity)) return;
      this.#markUnavailable(invalidReason, invalidReason, {
        activeSha256: createHash('sha256').update(raw).digest('hex'),
      });
      return;
    }
    this.#adoptParsed(parsed);
    // 已有同身份 checkpoint 与当前 payload 一致时登记 SHA，避免
    // 重启后 flush 无变化重写完整 checkpoint。
    const existingCheckpoint = this.#readCheckpoint();
    if (existingCheckpoint !== null
      && existingCheckpoint.sourceId === this.data.sourceId) {
      this._lastCheckpointStateSha = existingCheckpoint.stateSha256;
      this._lastCheckpointIdentity = {
        sourceId: existingCheckpoint.sourceId,
        coreDbId: existingCheckpoint.coreDbId ?? null,
        coreRestoreEpoch: existingCheckpoint.coreRestoreEpoch ?? null,
      };
      if (typeof existingCheckpoint.savedAtMs === 'number') {
        this._lastCheckpointMs = existingCheckpoint.savedAtMs;
      }
    }
    if (this.configuredSourceId !== null && this.configuredSourceId !== this.data.sourceId) {
      throw new StateConflictError(
        `适配器状态目录已绑定 sourceId=${this.data.sourceId}，与配置的 sourceId=${this.configuredSourceId} 冲突；` +
          '请改用原 sourceId、换一个 stateDir，或先人工确认后删除旧状态目录。',
        { persisted: this.data.sourceId, configured: this.configuredSourceId },
      );
    }
  }

  /** HF14-06 身份是否可信可用（采集同步/治理写入前置）。 */
  get identityReady() {
    return !this.stateUnavailable && typeof this.data.sourceId === 'string' && this.data.sourceId.length > 0;
  }

  /**
   * HF15-02 共用身份 gate（collector/tools/index 同一 state 实例）：
   * 先全局（unavailable/身份缺失拒绝，未见过会话不绕过），再会话
   * 同步状态；正常首次无 conversations 记录放行首轮。
   */
  identityGate(conversationId = null) {
    if (!this.isStateOwner()) return { allowed: false, reason: 'state_owner_revoked' };
    if (!this.identityReady) return { allowed: false, reason: 'state_identity_unavailable' };
    if (conversationId !== null && conversationId !== undefined
      && this.hasConversation(conversationId)
      && !this.syncStateValid(conversationId)) {
      return { allowed: false, reason: 'session_sync_invalid_resync_required' };
    }
    return { allowed: true, reason: 'trusted_session_identity' };
  }

  /** HF14-06 health/status 实际能力（不含原文/凭据）。 */
  health() {
    return {
      stateUnavailable: this.stateUnavailable,
      recoveryRequired: this.recoveryRequired,
      readable: !this.stateUnavailable,
      identityReady: this.identityReady,
      sourceId: this.identityReady ? this.data.sourceId : null,
      loadError: this.loadError,
      recoveredFromCheckpoint: this.recoveredFromCheckpoint,
      // HF21-04：pending/dirty 与 checkpoint 失败可观察，不无声清除义务。
      dirty: this._dirty,
      generation: this.generation,
      persistedGeneration: this.persistedGeneration,
      checkpointPending: this._checkpointPending,
      checkpointError: this._checkpointError,
      // HF22：所有权可观测（失权不报 writable）。
      ownershipStatus: this.ownershipStatus,
      ownerRevoked: !this.isStateOwner(),
      writable: !this.stateUnavailable && this.isStateOwner(),
      // HF23 R03：tmp 清理失败待处理数与独立清理原因（不掩盖
      // 首发 write_failed；恢复后重试清理只清本实例 tmp）。
      tmpCleanupPending: this._pendingTmpCleanup.size,
      tmpCleanupError: this._tmpCleanupError,
    };
  }

  /**
   * HF21-04 同步快照捕获（writer / 同步 save / force flush checkpoint
   * 共用同一捕获点）：同一同步点取得不可变 JSON 与全部原始标量
   * （generation/sourceId/coreDbId/coreRestoreEpoch/identityReady/摘要）。
   * await 之后只读 snapshot，绝不读 mutable this.data 补 checkpoint 头。
   * 只做一次完整序列化；摘要针对最终 stateJson（不含 active 换行）。
   */
  #captureSnapshot() {
    const generation = this.generation;
    const sourceId = this.data.sourceId ?? null;
    const coreDbId = this.data.coreDbId ?? null;
    const coreRestoreEpoch = this.data.coreRestoreEpoch ?? null;
    const identityReady = !this.stateUnavailable
      && typeof sourceId === 'string' && sourceId.length > 0;
    const stateVersion = this.data.v;
    const stateJson = JSON.stringify(this.data);
    const payload = `${stateJson}\n`;
    // HF23 P01：双摘要单遍哈希（Hash.copy），值与旧实现逐字一致。
    const { stateSha256, payloadSha256 } = snapshotHashes(stateJson);
    return Object.freeze({
      stateJson,
      payload,
      generation,
      sourceId,
      coreDbId,
      coreRestoreEpoch,
      identityReady,
      stateVersion,
      stateSha256,
      payloadSha256,
    });
  }

  /** HF21-04 从已真实落盘的 active 文件重建快照（force flush 无缓存快照时）。 */
  #snapshotFromPersistedFile() {
    try {
      const r = readRegularFileOnce(this.file);
      if (r.kind !== 'read') return null;
      const parsed = JSON.parse(r.raw.toString('utf8'));
      if (validatePersistedState(parsed) !== null) return null;
      const stateJson = JSON.stringify(parsed);
      const payload = `${stateJson}\n`;
      const { stateSha256, payloadSha256 } = snapshotHashes(stateJson);
      return Object.freeze({
        stateJson,
        payload,
        generation: this.persistedGeneration,
        sourceId: parsed.sourceId ?? null,
        coreDbId: parsed.coreDbId ?? null,
        coreRestoreEpoch: parsed.coreRestoreEpoch ?? null,
        identityReady: !this.stateUnavailable
          && typeof parsed.sourceId === 'string' && parsed.sourceId.length > 0,
        stateVersion: parsed.v ?? STATE_VERSION,
        stateSha256,
        payloadSha256,
      });
    } catch {
      return null;
    }
  }

  static #sameIdentity(a, b) {
    return a !== null && b !== null
      && a.sourceId === b.sourceId
      && (a.coreDbId ?? null) === (b.coreDbId ?? null)
      && (a.coreRestoreEpoch ?? null) === (b.coreRestoreEpoch ?? null);
  }

  /** HF21-04 checkpoint pending 的有界定时重试/节流到期调度（合并为一个 timer）。 */
  #scheduleCheckpointTimer(delayMs) {
    if (this._checkpointTimer !== null || this.stateUnavailable) return;
    if (!this.isStateOwner()) { this.#noteRevoked(); return; }
    const timer = setTimeout(() => {
      this._checkpointTimer = null;
      if (!this._checkpointPending || this.stateUnavailable) return;
      if (!this.isStateOwner()) { this.#noteRevoked(); return; }
      // 只发布已落盘快照；身份已变的旧快照不发布，等新身份落盘触发。
      const snap = this._lastPersistedSnapshot;
      if (snap !== null && AdapterState.#sameIdentity(snap, {
        sourceId: this.data.sourceId ?? null,
        coreDbId: this.data.coreDbId ?? null,
        coreRestoreEpoch: this.data.coreRestoreEpoch ?? null,
      })) {
        this.#writeCheckpoint(true, snap);
      } else if (!this._dirty) {
        this.#writeCheckpoint(true, null);
      }
    }, Math.max(0, delayMs));
    if (typeof timer.unref === 'function') timer.unref();
    this._checkpointTimer = timer;
  }

  #clearCheckpointTimer() {
    if (this._checkpointTimer !== null) {
      clearTimeout(this._checkpointTimer);
      this._checkpointTimer = null;
    }
  }

  /**
   * HF14-06/HF21-04 写 last-known-good checkpoint：只发布已经真实成功
   * 落盘、且身份/代次仍允许恢复的快照。头/正文/SHA/size/版本全部取自
   * 同一 snapshot，自校验（按 #readCheckpoint 不变量）后原子 rename；
   * envelope 不超 reader 上限。失败保留原件与 pending、可观察错误、
   * 有界重试；同身份同 SHA 跳过，identity 变不复用旧 hash 且首次
   * 新身份不受普通节流延迟。
   * @param {boolean} force 绕过普通最小间隔（flush/stop/定时到期）
   * @param {object|null} snapshot 已落盘快照；null 时用最近落盘快照/文件
   * @returns {boolean} 本次是否新写入 checkpoint
   */
  #writeCheckpoint(force = false, snapshot = null) {
    if (this.stateUnavailable) return false;
    if (!this.isStateOwner()) {
      this.#noteRevoked();
      this.#retryPendingTmpCleanupSync();
      this._checkpointError = 'state_owner_revoked';
      return false;
    }
    this.#retryPendingTmpCleanupSync();
    let snap = snapshot ?? this._lastPersistedSnapshot;
    const currentIdentity = {
      sourceId: this.data.sourceId ?? null,
      coreDbId: this.data.coreDbId ?? null,
      coreRestoreEpoch: this.data.coreRestoreEpoch ?? null,
    };
    if (snap === null || !AdapterState.#sameIdentity(snap, currentIdentity)) {
      // 缓存快照身份已变：若 active 文件已是当前身份的真实落盘内容，
      // 用文件快照；否则跳过旧代次（不能用 A 取代有效 B），pending
      // 保留到下一次新身份成功落盘时及时建 checkpoint。
      const fromFile = this.#snapshotFromPersistedFile();
      if (fromFile !== null && AdapterState.#sameIdentity(fromFile, currentIdentity)) {
        snap = fromFile;
        this._lastPersistedSnapshot = fromFile;
      } else if (snap !== null && snapshot !== null) {
        this._checkpointPending = true;
        return false;
      } else if (snap === null) {
        this._checkpointPending = true;
        this._checkpointError = 'no_persisted_snapshot';
        return false;
      } else {
        this._checkpointPending = true;
        return false;
      }
    }
    if (!snap.identityReady) {
      this._checkpointPending = true;
      this._checkpointError = 'identity_not_ready';
      return false;
    }
    // dirty 在 writer 清理前仍为真，但若 generation 与快照相同，
    // 待落盘的正是本快照且已落盘；只有更新 generation 才算 pending。
    const newerPending = snap.generation < this.generation;
    // 同身份同 SHA 已落盘：跳过重写；有更新 generation 时 pending 保留。
    if (AdapterState.#sameIdentity(this._lastCheckpointIdentity, snap)
      && snap.stateSha256 === this._lastCheckpointStateSha) {
      this._checkpointPending = newerPending;
      this._checkpointError = null;
      if (!newerPending) this.#clearCheckpointTimer();
      return false;
    }
    const nowMs = this.now();
    const firstForIdentity = !AdapterState.#sameIdentity(this._lastCheckpointIdentity, snap);
    if (!force && !firstForIdentity && this._lastCheckpointMs !== null
      && nowMs - this._lastCheckpointMs < this.checkpointMinIntervalMs) {
      this._checkpointPending = true;
      this.#scheduleCheckpointTimer(
        this.checkpointMinIntervalMs - (nowMs - this._lastCheckpointMs),
      );
      return false;
    }
    const head = JSON.stringify({
      kind: CHECKPOINT_KIND, v: STATE_VERSION, savedAtMs: nowMs,
      sourceId: snap.sourceId,
      coreDbId: snap.coreDbId,
      coreRestoreEpoch: snap.coreRestoreEpoch,
      stateSha256: snap.stateSha256,
    });
    const payload = `${head.slice(0, -1)},"state":${snap.stateJson}}\n`;
    // HF23 P01：一次编码同时得字节数与写入缓冲，不再 byteLength 全量扫描。
    const payloadBuf = Buffer.from(payload, 'utf8');
    const payloadBytes = payloadBuf.length;
    if (payloadBytes > MAX_CHECKPOINT_BYTES) {
      // 不写入未来 reader 无法读的文件；pending/错误可观察，
      // 状态缩小后下一次落盘自然重试（不设定时重试空转）。
      this._checkpointPending = true;
      this._checkpointError = 'checkpoint_too_large';
      this.logger.warn('state_checkpoint_failed', { code: 'checkpoint_too_large' });
      return false;
    }
    // 发布前按 reader 不变量自校验（廉价版，避免每 checkpoint 全量
    // parse/stringify/validate 增前台税）：头解析核对 kind/版本/身份/
    // SHA 与 snapshot 标量一致，正文 SHA/版本/身份标量均在同一同步
    // 捕获点取得，envelope size 已核上限；reader 恢复时仍全量核验。
    try {
      const headParsed = JSON.parse(head);
      if (headParsed.kind !== CHECKPOINT_KIND || headParsed.v !== STATE_VERSION
        || snap.stateVersion !== STATE_VERSION
        || headParsed.sourceId !== snap.sourceId
        || (headParsed.coreDbId ?? null) !== snap.coreDbId
        || (headParsed.coreRestoreEpoch ?? null) !== snap.coreRestoreEpoch
        || headParsed.stateSha256 !== snap.stateSha256
        || !/^[0-9a-f]{64}$/.test(snap.stateSha256)
        || snap.stateJson.charCodeAt(0) !== 0x7b
        || snap.stateJson.charCodeAt(snap.stateJson.length - 1) !== 0x7d) {
        throw Object.assign(new Error('checkpoint self-check failed'), { code: 'checkpoint_self_check_failed' });
      }
    } catch (err) {
      this._checkpointPending = true;
      this._checkpointError = err?.code ?? 'checkpoint_self_check_failed';
      this.logger.warn('state_checkpoint_failed', { code: this._checkpointError });
      return false;
    }
    // HF23 R03：checkpoint 与 active 同一 tmp attempt 清理边界，
    // 真正 renameSync 失败/失权都清本次 tmp，EEXIST 不删他人。
    const attempt = this.#beginTmpAttempt(this.checkpointFile, snap.generation);
    try {
      this.#assertTmpCleanupCapacity();
      // tmp 落盘长度核验（fstat）后再进同步发布段，失败保留
      // 有效原件（全量 SHA 核验在 reader 恢复时执行）。
      this.#writeTmpSync(attempt, payloadBuf, { verifyBytes: payloadBytes });
      if (this.#publishTmpAttemptSync(attempt, this.checkpointFile) !== 'published') {
        this._checkpointPending = true;
        this._checkpointError = 'state_owner_revoked';
        return false;
      }
    } catch (err) {
      this._checkpointPending = true;
      this._checkpointError = err?.code ?? 'unknown';
      this._checkpointFailures += 1;
      this.logger.warn('state_checkpoint_failed', { code: this._checkpointError });
      const delay = Math.min(
        this.saveRetryMaxMs,
        this.saveRetryMinMs * 2 ** Math.min(this._checkpointFailures - 1, 6),
      );
      this.#scheduleCheckpointTimer(delay);
      return false;
    } finally {
      this.#cleanupTmpAttemptSync(attempt);
    }
    this._lastCheckpointMs = nowMs;
    this._lastCheckpointStateSha = snap.stateSha256;
    this._lastCheckpointIdentity = {
      sourceId: snap.sourceId,
      coreDbId: snap.coreDbId,
      coreRestoreEpoch: snap.coreRestoreEpoch,
    };
    this._checkpointPending = newerPending;
    this._checkpointError = null;
    this._checkpointFailures = 0;
    this.stats.checkpointWrites += 1;
    this.stats.checkpointBytes += payloadBytes;
    if (newerPending) this.#scheduleCheckpointTimer(this.checkpointMinIntervalMs);
    else this.#clearCheckpointTimer();
    return true;
  }

  /**
   * 同步 save 相容入口（旧调用者/测试依赖同步落盘与布尔返回值）。
   * 运行时路径（Collector）只走 scheduleSave()/flush() 异步有界写入；
   * 若异步 writer 在途，同步写会与之竞态覆盖——此时不写、返回 false，
   * 最新 generation 由在途 writer 串行落盘（调用方可用 flush() 等待确认）。
   */
  save() {
    if (this.stateUnavailable) return false;
    // HF22：失权实例不写、去重短路也不报有效成功。
    if (!this.isStateOwner()) {
      this.#noteRevoked();
      this.#retryPendingTmpCleanupSync();
      return false;
    }
    if (!this._dirty) return true;
    if (this._writer !== null) {
      this.scheduleSave();
      return false;
    }
    if (this._saveTimer !== null) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    this.#retryPendingTmpCleanupSync();
    try {
      // HF21-04：同步 save 与 writer 共用同一快照捕获。
      const snapshot = this.#captureSnapshot();
      const payload = snapshot.payload;
      if (snapshot.payloadSha256 === this._lastPersistedPayloadSha && existsSync(this.file)) {
        this._lastPersistedSnapshot = snapshot;
        this.persistedGeneration = snapshot.generation;
        this._dirty = false;
        if (this._checkpointPending) this.#writeCheckpoint(false, snapshot);
        return true;
      }
      mkdirSync(this.dir, { recursive: true });
      // HF23 R03：同步 save 同一 tmp attempt 清理边界。
      this.#assertTmpCleanupCapacity();
      const attempt = this.#beginTmpAttempt(this.file, snapshot.generation);
      let writtenBytes;
      try {
        writtenBytes = this.#writeTmpSync(attempt, payload);
        if (this.#publishTmpAttemptSync(attempt, this.file) !== 'published') return false;
      } finally {
        this.#cleanupTmpAttemptSync(attempt);
      }
      this._lastPersistedPayloadSha = snapshot.payloadSha256;
      this._lastPersistedSnapshot = snapshot;
      this.persistedGeneration = snapshot.generation;
      this._dirty = false;
      this._writeFailures = 0;
      // HF21-05：_flushUrgent 只由 flush() 增减，save 成功分支不触碰。
      this._fingerprintCount = null;
      this._humanIdCounts = new WeakMap();
      this.stats.writes += 1;
      this.stats.writeBytes += writtenBytes;
      this.stats.lastError = null;
      this.#writeCheckpoint(false, snapshot);
      return true;
    } catch (err) {
      this.stats.failures += 1;
      this.stats.lastError = err?.code ?? 'unknown';
      this.logger.error('state_save_failed', { code: err?.code ?? 'unknown' });
      this.#scheduleRetry();
      return false;
    }
  }

  /** HF8-03：合并 dirty 后异步落盘（不阻塞宿主消息循环）。 */
  scheduleSave(delayMs = this.saveCoalesceMs) {
    if (this.stateUnavailable || !this._dirty || this._writer !== null || this._saveTimer !== null) return;
    if (!this.isStateOwner()) { this.#noteRevoked(); return; }
    const timer = setTimeout(() => {
      this._saveTimer = null;
      if (!this.isStateOwner()) { this.#noteRevoked(); return; }
      this.#startWriter();
    }, Math.max(0, delayMs));
    if (typeof timer.unref === 'function') timer.unref();
    this._saveTimer = timer;
  }

  #scheduleRetry() {
    this._writeFailures += 1;
    const delay = Math.min(this.saveRetryMaxMs, this.saveRetryMinMs * 2 ** Math.min(this._writeFailures - 1, 6));
    if (this._saveTimer !== null) { clearTimeout(this._saveTimer); this._saveTimer = null; }
    this.scheduleSave(delay);
  }

  /** 单一串行 writer：快照 generation 落盘后若又有新变更，继续写最新快照。 */
  #startWriter() {
    if (this._writer !== null || !this._dirty) return this._writer;
    if (!this.isStateOwner()) { this.#noteRevoked(); return null; }
    const pr = (async () => {
      try {
        while (this._dirty && this.isStateOwner()) {
          // HF21-04：await 前同步捕获不可变快照；await 后头/正文/SHA
          // 全部取自 snapshot，不读 mutable this.data。
          const snapshot = this.#captureSnapshot();
          const gen = snapshot.generation;
          const payload = snapshot.payload;
          if (snapshot.payloadSha256 === this._lastPersistedPayloadSha && existsSync(this.file)) {
            await Promise.resolve(); // 让 writer Promise 先完成赋值再清理
            // HF22：去重短路也须仍持有写权，失权不报有效落盘。
            if (!this.isStateOwner()) { this.#noteRevoked(); return; }
            // HF15-02 无变化 payload 不重复落盘（flush/stop 合并）。
            this._lastPersistedSnapshot = snapshot;
            this.persistedGeneration = Math.max(this.persistedGeneration, gen);
            if (this._checkpointPending) this.#writeCheckpoint(false, snapshot);
            if (this.generation === gen) this._dirty = false;
            else if (this._flushUrgent === 0) {
              if (this._writer === pr) this._writer = null;
              this.scheduleSave();
              return;
            }
            continue;
          }
          // HF23 R03：prepare+publish 同一 tmp attempt 清理边界。
          // 先重试本实例待清理 tmp；达有界上限拒绝再造新快照。
          if (this._pendingTmpCleanup.size > 0) {
            await this.#retryPendingTmpCleanupAsync();
          }
          this.#assertTmpCleanupCapacity();
          const attempt = this.#beginTmpAttempt(this.file, gen);
          try {
            // 异步准备段：mkdir/open/write/chmod 与可选
            // beforePublish 屏障均可被接管打断；正式发布只在
            // 同步发布段发生（owner 校验→renameSync 无 await）。
            await this.io.mkdir(this.dir, { recursive: true });
            if (typeof this.io.open === 'function') {
              // 独占创建取得 fd 后才标记 created，写入走此 fd；
              // EEXIST 时 created=false，清理不删他人文件。
              const handle = await this.io.open(attempt.tmp, 'wx', 0o600);
              attempt.created = true;
              let primary = null;
              try {
                await this.io.writeFile(handle, payload, { encoding: 'utf8' });
              } catch (err) {
                primary = err;
              }
              try {
                await handle.close();
              } catch (err) {
                // close 失败独立记录，不覆盖首发写失败。
                if (primary === null) primary = err;
                else this.#noteTmpCleanupFailure(err?.code);
              }
              if (primary !== null) throw primary;
            } else {
              // 注入 io 无 open 的兼容路径：writeFile 'wx' 独占
              // 创建；EEXIST 证明非本次创建，不清理；其他失败
              // 时唯一名 tmp 归本次尝试，统一清理。
              try {
                await this.io.writeFile(attempt.tmp, payload, {
                  encoding: 'utf8', mode: 0o600, flag: 'wx',
                });
                attempt.created = true;
              } catch (err) {
                if (err?.code !== 'EEXIST') attempt.created = true;
                throw err;
              }
            }
            await this.io.chmod(attempt.tmp, 0o600);
            if (typeof this.io.beforePublish === 'function') {
              await this.io.beforePublish(attempt.tmp, this.file);
            }
            if (this.#publishTmpAttemptSync(attempt, this.file) !== 'published') {
              // 失权：旧 snapshot 不发布、不报成功、不重新排任务；
              // finally 清本次 tmp。
              return;
            }
          } finally {
            // 成功发布后 tmp 路径已不存在，不清理目标（也不多
            // 一次 await 隔开 publish 与后续记账）；失败/失权/
            // rename EISDIR 都只清本次创建的 tmp，清理失败
            // 登记 pending 且不覆盖首发原因。
            if (attempt.created && !attempt.published) {
              await this.#cleanupTmpAttemptAsync(attempt);
            }
          }
          this._lastPersistedPayloadSha = snapshot.payloadSha256;
          this._lastPersistedSnapshot = snapshot;
          this.persistedGeneration = Math.max(this.persistedGeneration, gen);
          this.#writeCheckpoint(false, snapshot);
          this.stats.writes += 1;
          this.stats.writeBytes += Buffer.byteLength(payload, 'utf8');
          this.stats.lastError = null;
          this._writeFailures = 0;
          // HF21-05：_flushUrgent 只由 flush() 增减，writer 成功分支不触碰。
          this._fingerprintCount = null;
          this._humanIdCounts = new WeakMap();
          if (this.generation === gen) this._dirty = false;
          else if (this._flushUrgent === 0) {
            // 持续变更期间不在 writer 内背靠背重写：退出后按 coalesce 窗口合并。
            if (this._writer === pr) this._writer = null;
            this.scheduleSave();
            return;
          }
        }
      } catch (err) {
        // 失败保留 dirty 并有限退避重试；绝不假报已落盘。
        // HF22：失权后失败不重新排任务（新 owner 从已发布状态对账）。
        this.stats.failures += 1;
        this.stats.lastError = err?.code ?? 'unknown';
        this.logger.error('state_save_failed', { code: err?.code ?? 'unknown' });
        if (this._writer === pr) this._writer = null;
        if (this.isStateOwner()) this.#scheduleRetry();
        else this.#noteRevoked();
      } finally {
        if (this._writer === pr) this._writer = null;
      }
    })();
    this._writer = pr;
    return pr;
  }

  /**
   * 等待当前 generation 落盘（stop/drain 所有权入口）。
   * HF21-05：_flushUrgent 所有权只归 flush——进入 +1、finally -1，
   * 并发/超时/失败/放弃等待各释放恰好一次，永不负（不用 Math.max 掩盖）。
   * HF21-04：force checkpoint 只用已真实落盘 snapshot；active 已落盘
   * 但 checkpoint 失败时 flushed=false + reason=checkpoint_failed +
   * checkpointPending=true，不报全成功（dirty=false 表示 active 已落盘）。
   * @returns {Promise<{flushed:boolean, dirty:boolean, generation:number, persistedGeneration:number, checkpointPending:boolean, reason?:string, error?:string|null}>}
   */
  async flush({ timeoutMs = null } = {}) {
    this._flushUrgent += 1;
    try {
      return await this.#flushInner(timeoutMs);
    } finally {
      this._flushUrgent -= 1;
    }
  }

  async #flushInner(timeoutMs) {
    if (!this.isStateOwner()) {
      // HF22：失权 flush 迅速如实失败，不等待旧资源、不假报成功。
      this.#noteRevoked();
      this.#retryPendingTmpCleanupSync();
      return { flushed: false, dirty: this._dirty, generation: this.generation,
        persistedGeneration: this.persistedGeneration, checkpointPending: this._checkpointPending,
        reason: 'state_owner_revoked', error: 'state_owner_revoked' };
    }
    if (this.stateUnavailable) {
      return { flushed: false, dirty: false, generation: this.generation,
        persistedGeneration: this.persistedGeneration, checkpointPending: this._checkpointPending,
        reason: 'state_unavailable', error: this.loadError?.code ?? null };
    }
    const deadline = timeoutMs === null ? null : Date.now() + Math.max(0, timeoutMs);
    for (;;) {
      if (!this.isStateOwner()) {
        this.#noteRevoked();
        return { flushed: false, dirty: this._dirty, generation: this.generation,
          persistedGeneration: this.persistedGeneration, checkpointPending: this._checkpointPending,
          reason: 'state_owner_revoked', error: 'state_owner_revoked' };
      }
      if (!this._dirty && this._writer === null) {
        // force flush：以已持久化 snapshot 刷新 checkpoint（同身份同
        // SHA 去重跳过）；绝不 serialize 尚未落盘的 mutable state。
        this.#writeCheckpoint(true, this._lastPersistedSnapshot);
        if (this._checkpointPending) {
          return { flushed: false, dirty: false, generation: this.generation,
            persistedGeneration: this.persistedGeneration, checkpointPending: true,
            reason: 'checkpoint_failed', error: this._checkpointError };
        }
        return { flushed: true, dirty: false, generation: this.generation,
          persistedGeneration: this.persistedGeneration, checkpointPending: false };
      }
      if (this._saveTimer !== null) { clearTimeout(this._saveTimer); this._saveTimer = null; }
      const failuresBefore = this.stats.failures;
      const writer = this.#startWriter();
      if (writer === null) continue;
      if (deadline === null) {
        await writer;
      } else {
        const remain = deadline - Date.now();
        if (remain <= 0) {
          return { flushed: false, dirty: this._dirty, generation: this.generation, persistedGeneration: this.persistedGeneration, checkpointPending: this._checkpointPending, reason: 'timeout' };
        }
        let timer = null;
        const timedOut = await Promise.race([
          writer.then(() => false),
          new Promise((r) => { timer = setTimeout(() => r(true), remain); }),
        ]);
        if (timer !== null) clearTimeout(timer);
        if (timedOut) {
          return { flushed: false, dirty: this._dirty, generation: this.generation, persistedGeneration: this.persistedGeneration, checkpointPending: this._checkpointPending, reason: 'timeout' };
        }
      }
      if (this._dirty && this.stats.failures > failuresBefore) {
        return { flushed: false, dirty: true, generation: this.generation, persistedGeneration: this.persistedGeneration, checkpointPending: this._checkpointPending, reason: 'write_failed', error: this.stats.lastError };
      }
    }
  }

  get sourceId() {
    return this.data.sourceId;
  }

  /** A04：最近一次与 Core 核对到的数据库身份与恢复代次。 */
  get coreIdentity() {
    return { dbId: this.data.coreDbId, restoreEpoch: this.data.coreRestoreEpoch };
  }

  get registered() {
    return this.data.registered;
  }

  setRegistered(info) {
    if (this.stateUnavailable) return;
    this.data.registered = info;
    this.dirty = true;
  }

  conversation(conversationId) {
    if (this.stateUnavailable) return emptyConversation(this.now()); // 不落盘的临时视图
    let rec = this.data.conversations[conversationId];
    if (rec === undefined) {
      rec = emptyConversation(this.now());
      this.data.conversations[conversationId] = rec;
      this.dirty = true;
    }
    if (!Array.isArray(rec.inflight)) rec.inflight = [];
    if (rec.retryWait === null || typeof rec.retryWait !== 'object') rec.retryWait = {};
    if (typeof rec.ackDbId !== 'string') rec.ackDbId = null;
    if (typeof rec.ackEpoch !== 'string') rec.ackEpoch = null;
    if (typeof rec.needsReconcile !== 'boolean') rec.needsReconcile = false;
    if (rec.conflicts === null || typeof rec.conflicts !== 'object') rec.conflicts = {};
    return rec;
  }

  hasConversation(conversationId) {
    return this.data.conversations[conversationId] !== undefined;
  }

  conversations() {
    return Object.entries(this.data.conversations);
  }

  /** A04：本会话的同步状态是否对当前已核对的 Core 身份与代次仍然有效。 */
  /**
   * A04：本会话的 Core 派生同步状态是否仍然可信。
   * 身份/代次变化时 reconcileIdentity 会整体作废 ACK 派生状态并置 needsReconcile，
   * 在重新对账完成（clearReconcile）之前一律视为不可信。
   */
  syncStateValid(conversationId) {
    if (this.stateUnavailable) return false;
    const rec = this.data.conversations[conversationId];
    if (rec === undefined) return false;
    return rec.needsReconcile !== true;
  }

  isAcked(conversationId, seq) {
    if (!this.syncStateValid(conversationId)) return false;
    const rec = this.data.conversations[conversationId];
    return seq <= rec.ackedUpTo || rec.ackedExtra.includes(seq);
  }

  isConflict(conversationId, seq) {
    if (!this.syncStateValid(conversationId)) return false;
    const rec = this.data.conversations[conversationId];
    return rec !== undefined && Object.hasOwn(rec.conflicts, String(seq));
  }

  isSkipped(conversationId, seq) {
    if (!this.syncStateValid(conversationId)) return false;
    const rec = this.data.conversations[conversationId];
    return Object.hasOwn(rec.skipped, String(seq));
  }

  /** A04：是否仍有会话等待与 Core 重新对账。 */
  hasPendingReconcile() {
    for (const conv of Object.values(this.data.conversations)) {
      if (conv !== null && typeof conv === 'object' && conv.needsReconcile === true) return true;
    }
    return false;
  }

  /** A04：与 Core 核对身份与代次；变化时作废全部依赖旧代次的同步状态并要求重新对账。 */
  reconcileIdentity({ dbId = null, restoreEpoch = null } = {}) {
    if (this.stateUnavailable) return false;
    // 身份值统一归一化为「非空字符串或 null」，避免 undefined / null 混用导致反复判定为「身份变化」
    const norm = (v) => (typeof v === 'string' && v.length > 0 ? v : null);
    const nextDbId = norm(dbId) ?? norm(this.data.coreDbId);
    const nextEpoch = norm(restoreEpoch) ?? norm(this.data.coreRestoreEpoch);
    let reset = 0;
    for (const conv of Object.values(this.data.conversations)) {
      if (conv === null || typeof conv !== 'object') continue;
      // 已属于当前身份与代次的会话不再重复作废（等待对账完成即可）
      if (conv.ackDbId === nextDbId && conv.ackEpoch === nextEpoch) continue;
      // 从未在任何身份下产生过 ACK 派生状态的新会话：没有可作废的旧结论，直接归属当前代次
      if (conv.ackDbId === null && conv.ackEpoch === null && !hasAckDerivedState(conv)) {
        conv.ackDbId = nextDbId;
        conv.ackEpoch = nextEpoch;
        continue;
      }
      resetConversationSyncState(conv);
      conv.ackDbId = nextDbId;
      conv.ackEpoch = nextEpoch;
      reset += 1;
    }
    const dbChanged = nextDbId !== this.data.coreDbId;
    const epochChanged = nextEpoch !== this.data.coreRestoreEpoch;
    if (!dbChanged && !epochChanged && reset === 0) return false;
    const previous = this.data.coreDbId;
    const previousEpoch = this.data.coreRestoreEpoch;
    this.data.coreDbId = nextDbId;
    this.data.coreRestoreEpoch = nextEpoch;
    this.dirty = true;
    this.logger.warn('core_identity_reconciled', {
      previous,
      dbId: nextDbId,
      previousEpoch,
      restoreEpoch: nextEpoch,
      conversationsReset: reset,
    });
    return true;
  }

  /** A04：对账完成后清除标记（由采集端在重新确认后调用）。 */
  clearReconcile(conversationId) {
    const rec = this.data.conversations[conversationId];
    if (rec === undefined) return;
    if (rec.needsReconcile === true) {
      rec.needsReconcile = false;
      this.dirty = true;
    }
  }

  /** 记录观测到的最大 seq（用于覆盖范围计算）。 */
  observeSeq(conversationId, seq, eventMs) {
    const rec = this.conversation(conversationId);
    if (seq > rec.maxSeqSeen) {
      rec.maxSeqSeen = seq;
      this.dirty = true;
    }
    if (typeof eventMs === 'number' && (rec.lastEventMs === null || eventMs > rec.lastEventMs)) {
      rec.lastEventMs = eventMs;
      this.dirty = true;
    }
  }

  setBackfill(conversationId, { done, boundary, boundarySource, parentSession }) {
    const rec = this.conversation(conversationId);
    if (done === true && rec.backfillDone !== true) {
      rec.backfillDone = true;
      this.dirty = true;
    }
    if (boundary !== undefined && rec.inheritedBoundary !== boundary) {
      rec.inheritedBoundary = boundary;
      this.dirty = true;
    }
    if (boundarySource !== undefined && rec.boundarySource !== boundarySource) {
      rec.boundarySource = boundarySource;
      this.dirty = true;
    }
    if (parentSession !== undefined && rec.parentSession !== parentSession) {
      rec.parentSession = parentSession;
      this.dirty = true;
    }
  }

  /**
   * 记录一次提交回执：更新 ACK 进度、计数与 Core checkpoint。
   * @param {string} conversationId
   * @param {{seq:number, status:string, eventId?:number|null, eventKey?:string}[]} items
   * @param {{checkpoint?:string|null, checkpointStatus?:string}} receipt
   */
  applyReceipt(conversationId, items, receipt = {}) {
    if (this.stateUnavailable) return;
    // A04：身份/代次变化一律走统一对账入口：作废全部依赖旧代次的同步状态。
    this.reconcileIdentity({ dbId: receipt.dbId ?? null, restoreEpoch: receipt.restoreEpoch ?? null });
    const rec = this.conversation(conversationId);
    for (const item of items) {
      const seq = item.seq;
      if (item.status === 'skipped_local') {
        rec.skipped[String(seq)] = item.reason ?? 'skipped';
        rec.counters.skipped += 1;
        this.dirty = true;
        continue;
      }
      if (item.status === 'failed') {
        rec.counters.failed += 1;
        this.dirty = true;
        continue;
      }
      if (item.status === 'conflict') {
        rec.counters.conflict += 1;
        rec.conflicts[String(seq)] = { reason: item.reason ?? 'core_conflict', atMs: this.now() };
        this.dirty = true;
        continue;
      }
      if (rec.counters[item.status] !== undefined) rec.counters[item.status] += 1;
      else rec.counters.ingested += 1;
      if (!this.isAcked(conversationId, seq)) {
        if (seq === rec.ackedUpTo + 1) {
          rec.ackedUpTo = seq;
          this.#advance(conversationId, rec);
        } else if (seq > rec.ackedUpTo) {
          if (!rec.ackedExtra.includes(seq)) {
            rec.ackedExtra.push(seq);
            if (rec.ackedExtra.length > MAX_ACKED_EXTRA) {
              // 只保留最近的一批；更早的乱序缺口会在覆盖范围里如实体现为 partial。
              rec.ackedExtra.sort((a, b) => a - b);
              rec.ackedExtra = rec.ackedExtra.slice(-MAX_ACKED_EXTRA);
            }
          }
          this.#advance(conversationId, rec);
        }
        this.dirty = true;
      }
      // A04：本次回执确认的 ACK 状态属于回执携带的当前身份与代次
      rec.ackDbId = this.data.coreDbId;
      rec.ackEpoch = this.data.coreRestoreEpoch;
      if (
        typeof item.eventId === 'number' &&
        typeof item.eventKey === 'string' &&
        item.human === true
      ) {
        const isNewKey = !Object.hasOwn(rec.humanEventIds, item.eventKey);
        rec.humanEventIds[item.eventKey] = item.eventId;
        let idCount = this._humanIdCounts.get(rec);
        if (idCount === undefined) idCount = Object.keys(rec.humanEventIds).length;
        else if (isNewKey) idCount += 1;
        if (idCount > MAX_EVENT_IDS) {
          const keys = Object.keys(rec.humanEventIds);
          for (const k of keys.slice(0, keys.length - MAX_EVENT_IDS)) { delete rec.humanEventIds[k]; idCount -= 1; }
        }
        this._humanIdCounts.set(rec, idCount);
        this.dirty = true;
      }
    }
    if (receipt.checkpointStatus === 'advanced' && typeof receipt.checkpoint === 'string') {
      rec.coreCheckpoint = receipt.checkpoint;
      this.dirty = true;
    }
    rec.coverage = this.computeCoverage(conversationId);
    this.dirty = true;
  }

  #advance(conversationId, rec) {
    let moved = true;
    while (moved) {
      moved = false;
      const next = rec.ackedUpTo + 1;
      const idx = rec.ackedExtra.indexOf(next);
      if (idx >= 0) {
        rec.ackedExtra.splice(idx, 1);
        rec.ackedUpTo = next;
        moved = true;
      }
    }
  }

  setCoreCheckpoint(conversationId, checkpoint) {
    const rec = this.conversation(conversationId);
    if (rec.coreCheckpoint !== checkpoint) {
      rec.coreCheckpoint = checkpoint;
      this.dirty = true;
    }
  }

  /** A05：标记「已提交未确认」。提交前调用，收到有效回执或转入等待重试时清除。 */
  markInflight(conversationId, seqs) {
    const rec = this.conversation(conversationId);
    const existing = new Set(rec.inflight);
    for (const seq of seqs) {
      if (!existing.has(seq)) { rec.inflight.push(seq); existing.add(seq); }
    }
    if (rec.inflight.length > MAX_INFLIGHT) rec.inflight = rec.inflight.slice(-MAX_INFLIGHT);
    this.dirty = true;
  }

  clearInflight(conversationId, seqs) {
    const rec = this.conversation(conversationId);
    if (rec.inflight.length === 0) return;
    const drop = new Set(seqs);
    rec.inflight = rec.inflight.filter((s) => !drop.has(s));
    this.dirty = true;
  }

  /** A05：标记「等待重试」（响应不明确／网络／临时鉴权）。绝不等于不可处理。 */
  markRetry(conversationId, seq, info) {
    const rec = this.conversation(conversationId);
    rec.retryWait[String(seq)] = {
      attempts: Number(info.attempts ?? 1),
      lastError: String(info.lastError ?? 'unknown').slice(0, 120),
      atMs: Number(info.atMs ?? this.now()),
    };
    const keys = Object.keys(rec.retryWait);
    if (keys.length > MAX_RETRY_WAIT) {
      keys.sort((a, b) => (rec.retryWait[a].atMs ?? 0) - (rec.retryWait[b].atMs ?? 0));
      for (const k of keys.slice(0, keys.length - MAX_RETRY_WAIT)) delete rec.retryWait[k];
    }
    this.dirty = true;
  }

  clearRetry(conversationId, seqs) {
    const rec = this.conversation(conversationId);
    for (const seq of seqs) delete rec.retryWait[String(seq)];
    this.dirty = true;
  }

  inflightSeqs(conversationId) {
    return [...this.conversation(conversationId).inflight];
  }

  retryInfo(conversationId, seq) {
    return this.conversation(conversationId).retryWait[String(seq)] ?? null;
  }

  markSkipped(conversationId, seq, reason) {
    const rec = this.conversation(conversationId);
    const key = String(seq);
    // A05：进入「不可处理」后不再属于在途或等待重试
    rec.inflight = rec.inflight.filter((s) => s !== seq);
    delete rec.retryWait[key];
    if (!Object.hasOwn(rec.skipped, key)) {
      rec.skipped[key] = reason;
      rec.counters.skipped += 1;
      if (Object.keys(rec.skipped).length > MAX_SKIPPED) {
        const keys = Object.keys(rec.skipped).sort((a, b) => Number(a) - Number(b));
        for (const k of keys.slice(0, keys.length - MAX_SKIPPED)) delete rec.skipped[k];
      }
      rec.coverage = this.computeCoverage(conversationId);
      this.dirty = true;
    }
  }

  /** 覆盖范围：只有在完整读过快照且 0..maxSeqSeen 全部 ACK（或明确跳过）时才报 complete_range。 */
  computeCoverage(conversationId) {
    const rec = this.data.conversations[conversationId];
    if (rec === undefined) return 'unknown';
    if (!rec.backfillDone) return 'unknown';
    if (rec.maxSeqSeen < 0) return 'unknown';
    if (Object.keys(rec.skipped).length > 0 || Object.keys(rec.conflicts).length > 0) return 'partial';
    if (rec.ackedUpTo >= rec.maxSeqSeen) return 'complete_range';
    return 'partial';
  }

  /** 覆盖范围明细（供 status 工具与实机验收核对）。 */
  coverageReport(conversationId) {
    const rec = this.data.conversations[conversationId];
    if (rec === undefined) return null;
    const missing = [];
    const extra = new Set(rec.ackedExtra);
    const limit = Math.min(rec.maxSeqSeen, rec.ackedUpTo + 200);
    for (let s = rec.ackedUpTo + 1; s <= limit; s += 1) {
      if (!extra.has(s) && !Object.hasOwn(rec.skipped, String(s))) missing.push(s);
    }
    const valid = this.syncStateValid(conversationId);
    return {
      conversationId,
      coverage: valid ? rec.coverage : 'reconciling',
      /** A04：与 Core 重新对账尚未完成；此期间不得把本地 ACK 当作当前数据库事实。 */
      reconciling: rec.needsReconcile === true,
      syncStateValid: valid,
      backfillDone: rec.backfillDone,
      ackedUpTo: rec.ackedUpTo,
      maxSeqSeen: rec.maxSeqSeen,
      outOfOrderAcked: rec.ackedExtra.length,
      skipped: Object.keys(rec.skipped).length,
      conflicts: Object.keys(rec.conflicts).length,
      missingInWindow: missing.length,
      missingSample: missing.slice(0, 20),
      inheritedBoundary: rec.inheritedBoundary,
      boundarySource: rec.boundarySource,
      parentSession: rec.parentSession,
      coreCheckpoint: rec.coreCheckpoint,
      counters: { ...rec.counters },
    };
  }

  /* --------------------------- 真人事件指纹（继承去重） --------------------------- */

  /** 指纹只覆盖「规范化后逐字相同」的真人消息，不做语义判断。 */
  static humanFingerprint({ messageId, occurredAtMs, text }) {
    return createHash('sha256')
      .update(JSON.stringify({ m: messageId ?? null, t: occurredAtMs ?? null, x: text }))
      .digest('hex')
      .slice(0, 32);
  }

  lookupFingerprint(fp) {
    return this.data.humanFingerprints[fp] ?? null;
  }

  recordFingerprint(fp, conversationId, seq) {
    if (this.stateUnavailable) return;
    if (Object.hasOwn(this.data.humanFingerprints, fp)) return;
    this.data.humanFingerprints[fp] = { conversationId, seq, atMs: this.now() };
    if (this._fingerprintCount === null) this._fingerprintCount = Object.keys(this.data.humanFingerprints).length;
    else this._fingerprintCount += 1;
    if (this._fingerprintCount > this.maxFingerprints) {
      const keys = Object.keys(this.data.humanFingerprints);
      const sorted = keys.sort(
        (a, b) => (this.data.humanFingerprints[a]?.atMs ?? 0) - (this.data.humanFingerprints[b]?.atMs ?? 0),
      );
      for (const k of sorted.slice(0, keys.length - this.maxFingerprints)) {
        delete this.data.humanFingerprints[k];
        this._fingerprintCount -= 1;
      }
    }
    this.dirty = true;
  }

  /** 最近一次已 ACK 的真人事件（写操作授权时用于证据引用）。 */
  latestHumanEventId(conversationId) {
    // A04：身份/代次变化时 humanEventIds 已被整体作废，此后只会有当前身份下的回执写入新映射；
    // 工具层在使用映射前会强制 recheckIdentity()，旧代次映射不会在恢复后被继续使用。
    const rec = this.data.conversations[conversationId];
    if (rec === undefined) return null;
    const entries = Object.entries(rec.humanEventIds);
    if (entries.length === 0) return null;
    const last = entries[entries.length - 1];
    return { eventKey: last[0], eventId: last[1] };
  }

  /** 精确 eventKey → Core eventId（当前代次映射；代次变化后旧映射已被作废）。 */
  eventIdFor(conversationId, eventKey) {
    const rec = this.data.conversations[conversationId];
    if (rec === undefined || typeof eventKey !== 'string') return null;
    const id = rec.humanEventIds?.[eventKey];
    return typeof id === 'number' ? id : null;
  }

  /** 状态摘要（不含原文与凭据）。 */
  summary() {
    const conversations = this.conversations().map(([id]) => this.coverageReport(id));
    return {
      sourceId: this.identityReady ? this.data.sourceId : null,
      stateUnavailable: this.stateUnavailable,
      recoveryRequired: this.recoveryRequired,
      loadError: this.loadError,
      recoveredFromCheckpoint: this.recoveredFromCheckpoint,
      checkpointPending: this._checkpointPending,
      checkpointError: this._checkpointError,
      createdAtMs: this.data.createdAtMs,
      registered: this.data.registered,
      conversations: conversations.length,
      fingerprints: Object.keys(this.data.humanFingerprints).length,
      coverage: {
        complete_range: conversations.filter((c) => c.coverage === 'complete_range').length,
        partial: conversations.filter((c) => c.coverage === 'partial').length,
        unknown: conversations.filter((c) => c.coverage === 'unknown').length,
      },
    };
  }
}
