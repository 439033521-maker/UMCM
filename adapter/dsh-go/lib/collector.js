/**
 * 事件采集器：实时事件 + 历史补采 → 去重 → 合并批 → 异步提交 Core。
 *
 * HF8-03 两条独立状态线：
 *   1. 实时可信 turn tracker：仅消费顺序受核验（native seq 单调）的 live
 *      生命周期事件，立即更新当前 live 轮与真人 eventKey；上传队列满、
 *      补采/恢复/重试/迟到 ACK 都不延迟、不覆盖、不复活它。
 *      dispose / turn/end / 切换 turn 立即清空授权。
 *   2. 归档接受器：事件分类、原始记录、历史 turnKey（按各自 native seq
 *      的轮次段确定，不借用 live turnKey）、有界队列与 ACK。
 *      补采以一次快照读取 + 有序游标分片驱动（条数/字节/同步时间预算），
 *      raw/base64/hash 仅在有容量时生成；延后用有界游标/区间记录，
 *      不可读时有限退避，绝不 0ms 热循环、绝不静默丢弃。
 *
 * 关键约束（§9.2 / A01 / A04 / E05）：
 *   - 不阻塞宿主原生聊天：提交异步有界；失败只退避重试。
 *   - 稳定事件标识：(sourceId, conversationId=sessionId, eventKey=`s{seq}`)。
 *   - 同一事件重发由 Core 判 duplicate；本地 ACK 进度避免重复提交。
 *   - 继承/分支会话的继承记录只归档、不重复自动提取。
 *   - 断线恢复：未 ACK 事件保留队列/延后区间，恢复后补采；
 *     checkpoint 只推进到连续已解决水位，不虚假推进。
 */

import { createHash, randomUUID } from 'node:crypto';
import { classifyEvent, turnKeyOf } from './classify.js';
import { readSessionEvents, resolveBoundary, sessionIdOf, detectSessionApi } from './session-source.js';
import { AdapterState } from './state.js';
import { formatVersion } from './config.js';
import { CoreError, operationGateOf, isLifecycleError } from './core-client.js';

/**
 * HF8-03 有界同步默认值（工程压测选定，见证据 hf8-03）：
 * 普通队列总预算 48MiB（施工单建议验证 32–64MiB 区间内），
 * 每会话 24MiB；单条超预算事件单独导入、不拒绝、不设历史总量上限。
 * 队列字节按 raw + base64 + text 近似开销计入。
 */
export const COLLECTOR_DEFAULTS = Object.freeze({
  queueGlobalBytes: 48 * 1024 * 1024,
  queuePerSessionBytes: 24 * 1024 * 1024,
  queueMaxPerSession: 2000,
  queueMaxGlobal: 10000,
  intakeSliceEvents: 256,
  intakeSliceBytes: 1024 * 1024,
  intakeSliceMs: 8,
  batchBytes: 2 * 1024 * 1024,
});

/**
 * A05：无效回执属于「响应不明确」——可能已提交也可能未提交，一律不得永久跳过。
 * 重试次数不设上限（按有限退避重提，Core 侧幂等去重）；尝试次数如实记录并在 status() 报告。
 */
const KNOWN_COMMIT_STATUSES = new Set(['new', 'duplicate', 'suppressed', 'conflict']);

/**
 * A05：回执必须与本次提交逐条对应，且状态、事件 ID、批次身份都合法。
 * 缺项、未知状态、重复键、批次身份不匹配一律不得视为成功。
 * @param {{envelope:{eventKey:string}}[]} entries 本次提交的事件
 * @param {unknown} receipt Core 返回的回执
 * @param {string|null} [expectedBatchId] 本次提交的 batchId（身份核对）
 * @returns {string|null} 不合法原因；合法返回 null
 */
export function validateReceipt(entries, receipt, expectedBatchId = null, expectedIdentity = null) {
  if (receipt === null || typeof receipt !== 'object') return 'receipt_not_object';
  if (expectedIdentity !== null) {
    if (typeof receipt.dbId !== 'string' || receipt.dbId.length === 0) return 'receipt_missing_db_id';
    if (typeof receipt.restoreEpoch !== 'string' || receipt.restoreEpoch.length === 0) return 'receipt_missing_restore_epoch';
    if (receipt.dbId !== expectedIdentity.dbId || receipt.restoreEpoch !== expectedIdentity.restoreEpoch) return 'receipt_identity_mismatch';
  }
  if (typeof expectedBatchId === 'string' && receipt.batchId !== expectedBatchId) return 'batch_id_mismatch';
  const committed = receipt.committed;
  if (!Array.isArray(committed)) return 'committed_not_array';
  const seen = new Set();
  for (const c of committed) {
    if (c === null || typeof c !== 'object') return 'committed_item_not_object';
    const key = c.eventKey;
    if (typeof key !== 'string' || key.length === 0) return 'committed_item_missing_key';
    if (seen.has(key)) return 'duplicate_event_key';
    seen.add(key);
    if (typeof c.status !== 'string' || !KNOWN_COMMIT_STATUSES.has(c.status)) return 'unknown_status';
    if (c.status === 'suppressed') {
      if (c.eventId !== null && c.eventId !== undefined) return 'suppressed_with_event_id';
    } else if (typeof c.eventId !== 'number' || !Number.isInteger(c.eventId) || c.eventId <= 0) {
      return 'invalid_event_id';
    }
  }
  if (committed.length !== entries.length) return 'committed_length_mismatch';
  for (const entry of entries) {
    if (!seen.has(entry.envelope.eventKey)) return 'missing_committed_item';
  }
  return null;
}
const MAX_RAW_BYTES = 4 * 1024 * 1024; // Core LIMITS.maxSingleEventBytes
const MAX_RAW_HARD_BYTES = 64 * 1024 * 1024;

/**
 * HF24 §3.2.7 登记登记表（Symbol.for 全局，同进程模块副本共享）：
 * 每键（stateDir+coreUrl+sourceId）一条常数空间记录，分离三类状态：
 *   waiters  —— 正在协商/等待的本地实例（不阻塞他人）；
 *   senders  —— 已真实发送 POST、尚未 settle 的实例；
 *   unresolvedLegacy / unresolvedOrdered —— 已发送但结果 unknown 的
 *     未决标记（只留 entryId/reason/coreInstanceId，不持有 session、
 *     请求正文或失权实例引用）。
 * legacy 未决标记传后继：后继零发送、如实 unknown，读回/到期/新进程
 * 都不算解除证明；仅明确结果或 ordered 协商成立（CAS 保护）解除。
 * ordered 未决不阻塞后继（条件协议处理迟到），同实例精确重试靠
 * 实例自身保存的不可变 attempt。记录在无等待者/发送者/未决时删除。
 */
const REGISTRATION_REGISTRY_KEY = Symbol.for('umcm.adapter.registrationInFlight.v2');
function registrationRegistry() {
  let reg = globalThis[REGISTRATION_REGISTRY_KEY];
  if (!(reg instanceof Map)) {
    reg = new Map();
    Object.defineProperty(globalThis, REGISTRATION_REGISTRY_KEY, {
      value: reg, writable: false, enumerable: false, configurable: false,
    });
  }
  return reg;
}
function registrationRecord(regKey) {
  const registry = registrationRegistry();
  let rec = registry.get(regKey);
  if (rec === undefined) {
    rec = { waiters: new Set(), senders: new Set(), unresolvedLegacy: null, unresolvedOrdered: null };
    registry.set(regKey, rec);
  }
  return rec;
}
function cleanupRegistrationRecord(regKey, rec) {
  if (rec.waiters.size === 0 && rec.senders.size === 0
    && rec.unresolvedLegacy === null && rec.unresolvedOrdered === null) {
    const registry = registrationRegistry();
    if (registry.get(regKey) === rec) registry.delete(regKey);
  }
}
/** 诊断/测试快照：每键计数与未决布尔，不暴露正文/实例引用。 */
export function registrationRegistrySnapshot() {
  return [...registrationRegistry().entries()].map(([key, rec]) => ({
    key,
    waiters: rec.waiters.size,
    senders: rec.senders.size,
    unresolvedLegacy: rec.unresolvedLegacy !== null,
    unresolvedOrdered: rec.unresolvedOrdered !== null,
  }));
}

const REG_MAX_CONFLICT_ROUNDS = 5;
const REG_MAX_UNKNOWN_RETRIES = 2;
const REG_MAX_RENEGOTIATE = 3;
const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;
const isTokenValue = (v) => v === null || isNonEmptyString(v)
  || (typeof v === 'number' && Number.isFinite(v));
const isEpochValue = (v) => isNonEmptyString(v)
  || (typeof v === 'number' && Number.isFinite(v));

/**
 * HF24 §3.2.1 登记发送结果分类（真实发送边界）：
 * not_sent 仅凭证据（sent=false/notSent/生命周期拒绝）；rejected 仅
 * 可信服务端明确零更新（409 条件冲突、带 coreCode 的校验/鉴权拒绝）；
 * 其余已发送后超时/断连/5xx/解析失败一律 unknown，不机械归未提交。
 */
function classifyRegistrationError(err) {
  if (err !== null && typeof err === 'object'
    && (err.sent === false || err.notSent === true || isLifecycleError(err))) {
    return { state: 'not_sent', reason: err.code ?? 'not_sent' };
  }
  const status = typeof err?.status === 'number' ? err.status : 0;
  if (status === 409) return { state: 'rejected', reason: err.coreCode ?? err.code ?? 'registration_conflict', conflict: true };
  if ((status === 400 || status === 401 || status === 403 || status === 422)
    && (isNonEmptyString(err?.coreCode) || err?.code === 'UNAUTHORIZED')) {
    return { state: 'rejected', reason: err.coreCode ?? err.code };
  }
  return { state: 'unknown', reason: err?.code ?? 'registration_unknown' };
}

/** health 能力协商校验：不完整/畸形返回 null（未知，不猜测 legacy）。 */
function negotiateHealth(health) {
  if (health === null || typeof health !== 'object' || Array.isArray(health)) return null;
  // apiVersion 实测为数字（Core API_VERSION=1），字符串亦接受。
  if (!(isNonEmptyString(health.apiVersion) || Number.isFinite(health.apiVersion))
    || !isNonEmptyString(health.instanceId)) return null;
  if (health.ready === false) return { protocol: 'unknown', reason: 'core_not_ready', instanceId: health.instanceId };
  const cas = health.sourceRegistrationCasV1;
  if (cas === true) return { protocol: 'ordered_v1', instanceId: health.instanceId };
  if (cas === undefined || cas === false) return { protocol: 'legacy', instanceId: health.instanceId };
  return null;
}

/** registration-state 校验：字段缺失/畸形返回 null（不 fallback）。 */
function validateRegistrationState(data, sourceId) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return null;
  if (data.sourceId !== sourceId) return null;
  if (!isNonEmptyString(data.coreInstanceId)) return null;
  if (!isEpochValue(data.restoreEpoch)) return null;
  if (data.dbId !== undefined && data.dbId !== null && !isNonEmptyString(data.dbId)) return null;
  if (!('registrationToken' in data) || !isTokenValue(data.registrationToken)) return null;
  if (data.sourceRegistrationCasV1 !== true) return null;
  if (data.conditionalMode === undefined
    || (typeof data.conditionalMode !== 'boolean' && !isNonEmptyString(data.conditionalMode))) return null;
  return {
    coreInstanceId: data.coreInstanceId,
    restoreEpoch: data.restoreEpoch,
    dbId: data.dbId ?? null,
    registrationToken: data.registrationToken,
    conditionalMode: data.conditionalMode,
  };
}

/** HF25：Core 身份三元组规范化（未知字段为 null，不伪造）。 */
function normalizeCoreIdentity(v) {
  if (v === null || typeof v !== 'object') return null;
  const f = (x) => (isNonEmptyString(x) || (typeof x === 'number' && Number.isFinite(x)) ? String(x) : null);
  const id = {
    instanceId: f(v.instanceId ?? v.coreInstanceId),
    dbId: f(v.dbId),
    restoreEpoch: f(v.restoreEpoch),
  };
  return (id.instanceId === null && id.dbId === null && id.restoreEpoch === null) ? null : id;
}
/** 两身份是否确证冲突：仅双方已知且不同的字段算换代；缺失/未知不误判。 */
function coreIdentityConflicts(a, b) {
  if (a === null || b === null) return false;
  return ['instanceId', 'dbId', 'restoreEpoch'].some(
    (k) => a[k] !== null && b[k] !== null && a[k] !== b[k]);
}
/** 合并观测：新观测已知字段优先，未知字段保留旧值（不以缺失抹除事实）。 */
function mergeCoreIdentity(base, next) {
  if (next === null) return base;
  if (base === null) return { ...next };
  return {
    instanceId: next.instanceId ?? base.instanceId,
    dbId: next.dbId ?? base.dbId,
    restoreEpoch: next.restoreEpoch ?? base.restoreEpoch,
  };
}

function eventKeyOf(seq) {
  return `s${seq}`;
}

function seqOfEventKey(key) {
  const m = /^s(\d+)$/.exec(typeof key === 'string' ? key : '');
  return m === null ? null : Number(m[1]);
}

function limitOf(config, key, fallback, min, max) {
  const v = config?.[key];
  return Number.isSafeInteger(v) && v >= min && v <= max ? v : fallback;
}

/**
 * U08：宿主快照必须按唯一 native seq 排序；数组返回顺序或时间戳不得冒充宿主顺序。
 * 已有序时直接复用原数组（不复制）；无有效 seq 的条目保持相对顺序并置于末尾，
 * 后续归档接受会如实拒绝。只在安装快照时执行一次，游标推进不再重排。
 */
function orderSessionEvents(events) {
  let ordered = true;
  let prev = null;
  for (const event of events) {
    const seq = typeof event?.seq === 'number' ? event.seq : null;
    if (seq === null) { ordered = false; break; }
    if (prev !== null && seq < prev) { ordered = false; break; }
    prev = seq;
  }
  if (ordered) return events;
  return [...events].map((event, index) => ({ event, index })).sort((a, b) => {
    const as = typeof a.event?.seq === 'number' ? a.event.seq : null;
    const bs = typeof b.event?.seq === 'number' ? b.event.seq : null;
    if (as === null && bs === null) return a.index - b.index;
    if (as === null) return 1;
    if (bs === null) return -1;
    return as !== bs ? as - bs : a.index - b.index;
  }).map((x) => x.event);
}

/** 在有序 seq 数组中二分查找 seq 的下标（找不到返回 -1）。 */
function indexOfSeq(seqs, seq) {
  let lo = 0;
  let hi = seqs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = seqs[mid];
    if (v === seq) return mid;
    if (v === null || v < seq) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/**
 * HF8-03：容量判定前的保守字节估算（不生成 raw/base64/hash）。
 * 迭代遍历字符串 UTF-8 字节，节点数与总量有界、提前截断；
 * 入队后按实际 raw+base64+text 记账，估算只决定「现在是否生成原文」。
 */
function estimateEntryBytes(event, text) {
  const CAP = MAX_RAW_HARD_BYTES;
  let rawEst = 64;
  let nodes = 0;
  const stack = [event];
  while (stack.length > 0) {
    const cur = stack.pop();
    nodes += 1;
    if (nodes > 100_000) { rawEst = CAP + 1; break; }
    if (typeof cur === 'string') {
      // UTF-8 实际字节（原生扫描、无分配）+ JSON 转义余量
      rawEst += Buffer.byteLength(cur, 'utf8') + Math.ceil(cur.length / 16) + 2;
    } else if (Array.isArray(cur)) {
      rawEst += 16;
      for (const item of cur) stack.push(item);
    } else if (cur !== null && typeof cur === 'object') {
      for (const [k, v] of Object.entries(cur)) {
        rawEst += Buffer.byteLength(k, 'utf8') + 8;
        stack.push(v);
      }
    } else {
      rawEst += 8;
    }
    if (rawEst > CAP) break;
  }
  const base64Est = Math.ceil(rawEst / 3) * 4;
  const textBytes = typeof text === 'string' ? text.length * 2 : 0;
  return rawEst + base64Est + textBytes + 512;
}

export class Collector {
  /**
   * @param {object} opts
   * @param {object} opts.config
   * @param {import('./core-client.js').CoreClient} opts.client
   * @param {import('./state.js').AdapterState} opts.state
   * @param {import('./log.js').AdapterLogger} opts.logger
   * @param {object|null} [opts.evidence]
   * @param {() => number} [opts.now]
   * @param {Function|object} [opts.operationGuard] HF23 与 index/
   *   CoreClient/tools/UsageObserver 共用的同一生命周期 guard；
   *   缺省直接消费 state 的 operationGate/canStartOperation。
   */
  constructor({ config, client, state, logger, evidence = null, now = () => Date.now(), operationGuard = null }) {
    this.operationGuard = operationGuard ?? null;
    /** HF23 兼容镜像：unknown/失权原因（null=无未决）。 */
    this.registrationUnknown = null;
    /** HF24 §3.2 登记结果状态：protocol/state/reason/当前确认分离。 */
    this.registrationProtocol = 'unknown';
    this.registrationState = 'not_sent';
    this.registrationReason = null;
    this.registrationConfirmed = false;
    this._registrationIdentity = null; // 最近协商的 Core 身份（协议翻转判定）
    this._pendingRegistrationAttempt = null; // ordered unknown 的不可变 attempt（同实例精确重试）
    /** HF25 登记换代：本地 generation 绑定登记 run 与确认有效期；
     * 仅确证身份变化（instanceId/dbId/restoreEpoch 双方已知且不同）
     * 时递增，断线/超时/字段缺失不递增。 */
    this._regGeneration = 0;
    this._observedCoreIdentity = null; // 最近可信观测身份（status/health/state）
    this._confirmedRegIdentity = null; // 最近真正确认登记所属身份（含 protocol）
    this._pendingRegIntent = null; // 待登记 generation（失败/换代后保留，探测重试）
    this._regFailures = 0;
    this._regRetryAfterMs = 0;
    this._registerRunGeneration = null; // 在途 registerPromise 所属 generation
    this._chainedRegisterPromise = null; // 旧代在途时新代意图的链式 Promise
    this._seenCoreInstanceIds = []; // 有界历史实例（迟到旧 status 识别）
    this._suspectStaleInstanceId = null; // 单次旧身份观测待下一次探测裁决
    /** A04：最近一次与 Core 核对身份的时间戳（节流，避免每次刷新都多一次往返）。 */
    this.lastIdentityProbeAtMs = 0;
    this.identityProbeInFlight = null;
    this.identityTimer = null;
    this.coreInstanceId = null;
    this.config = config;
    this.client = client;
    this.state = state;
    this.logger = logger;
    this.evidence = evidence;
    this.now = now;
    this.limits = {
      queueGlobalBytes: limitOf(config, 'collectorQueueGlobalBytes', COLLECTOR_DEFAULTS.queueGlobalBytes, 1024, 512 * 1024 * 1024),
      queuePerSessionBytes: limitOf(config, 'collectorQueuePerSessionBytes', COLLECTOR_DEFAULTS.queuePerSessionBytes, 1024, 512 * 1024 * 1024),
      queueMaxPerSession: limitOf(config, 'collectorQueueMaxPerSession', COLLECTOR_DEFAULTS.queueMaxPerSession, 1, 100_000),
      queueMaxGlobal: limitOf(config, 'collectorQueueMaxGlobal', COLLECTOR_DEFAULTS.queueMaxGlobal, 1, 1_000_000),
      intakeSliceEvents: limitOf(config, 'collectorIntakeSliceEvents', COLLECTOR_DEFAULTS.intakeSliceEvents, 1, 100_000),
      intakeSliceBytes: limitOf(config, 'collectorIntakeSliceBytes', COLLECTOR_DEFAULTS.intakeSliceBytes, 1024, 512 * 1024 * 1024),
      intakeSliceMs: limitOf(config, 'collectorIntakeSliceMs', COLLECTOR_DEFAULTS.intakeSliceMs, 1, 1000),
      batchBytes: limitOf(config, 'collectorBatchBytes', COLLECTOR_DEFAULTS.batchBytes, 1024, 512 * 1024 * 1024),
    };
    this.sessions = new Map();
    this.timer = null;
    this.intakeTimer = null;
    this.intakeRotate = 0;
    this.stopped = false;
    this.registered = false;
    this.registerPromise = null;
    this.inflight = false;
    this.inflightPromise = null;
    this.stopPromise = null;
    /** R13：draining 期间只允许 stop 循环驱动 flush，不收新事件、不排定时器。 */
    this.draining = false;
    this.drainAborted = false;
    /** A19：在途提交期间又有人请求刷新时置位，提交结束后必须补一次唤醒。 */
    this.flushPending = false;
    /** A19：已回收的会话（仅保留最近若干条用于如实报告，避免 Map 无界增长）。 */
    this.reclaimed = [];
    /** HF8-03：全局队列字节记账（仅本采集器入队条目；峰值如实报告）。 */
    this.queueBytesTotal = 0;
    this.queuePeakBytes = 0;
    /** ensureTurnEvidenceAcked 等待者：conversationId → Set<resolve>。 */
    this.ackWaiters = new Map();
    this.stats = {
      reconciles: 0,
      eventsSeen: 0,
      eventsEnqueued: 0,
      eventsSkippedLocal: 0,
      /** A06/HF8-03：因容量上限延后采集（未跳过、未丢弃）的事件数。 */
      eventsDeferred: 0,
      batchesSubmitted: 0,
      batchesFailed: 0,
      backfills: 0,
      flushes: 0,
      snapshotReads: 0,
      intakeSlices: 0,
      deferredRecovered: 0,
    };
    this.sessionApi = { snapshotEvents: false, events: false, firstLiveSeq: false, headerSeedLength: false, headerParentSession: false, headerOrigin: false };
    // HF23 A09：失权一次性通知只用于及时清 timer/唤醒等待者，
    // 最终判断仍在各操作点查 operationGate()。通知失败/旧 state
    // 无此方法时不影响接管与既有 gate 判定。
    try {
      if (typeof state?.onOwnershipRevoked === 'function') {
        this._unsubscribeRevoked = state.onOwnershipRevoked(() => {
          this.#clearTimersOnRevoke();
          for (const rec of this.sessions.values()) {
            rec.live.human = null;
            rec.live.openTurn = null;
          }
          for (const id of [...this.ackWaiters.keys()]) this.#notifyAckWaiters(id);
        });
      }
    } catch { /* 通知订阅失败不阻断构造，gate 仍实时判定 */ }
  }

  /* ------------------------------ 会话跟踪 ------------------------------ */

  #sessionRecord(session) {
    const id = sessionIdOf(session);
    if (id === null) return null;
    let rec = this.sessions.get(id);
    if (rec === undefined) {
      rec = {
        id,
        session,
        boundary: { seedBoundary: null, seedSource: 'unknown', inheritedBoundary: null, parentSession: null, fork: false },
        /** 兼容镜像：最近 live turn（仅 tracker 写；归档路径绝不改写）。 */
        currentTurn: null,
        /**
         * HF8-03 实时可信 turn tracker（与归档接受器独立）：
         * openTurn=当前打开轮，lastTurn=最近轮，human=当轮真人（仅内存），
         * lastSeq=已核验 live 顺序水位（迟到/重复 live 事件不得改写状态）。
         */
        live: { openTurn: null, lastTurn: null, human: null, lastSeq: -1 },
        queue: [],
        pendingSeqs: new Set(),
        queuedBytes: 0,
        priorityCount: 0,
        /** 补采游标：{events, seqs, cursor, turn, via, total, deferredCounted, headEstimate} */
        backfill: null,
        /** 延后区间（有界记录，不存原文）：[{from,to,priority,turnKey}] */
        deferredRanges: [],
        /** 已在补采快照内、需优先取得的 live 真人 seq → turnKey（有界）。 */
        prioritySeqs: new Map(),
        /** 延后事件宿主不可读时的退避状态（partial 诚实报告）。 */
        deferredUnavailable: null,
        backfilled: false,
        disposed: false,
      };
      this.sessions.set(id, rec);
    } else {
      rec.session = session;
      rec.disposed = false;
    }
    return rec;
  }

  /**
   * 当前轮仍然存活的真人消息；turn/end 之后或不属于当前轮时返回 null。
   * 这是写授权与显式原件查询的唯一真人证据来源（仅 live tracker）。
   */
  /**
   * HF23 R01 本实例生命周期 gate（实时判定，不缓存布尔）：优先
   * index 传入的共用 guard，否则直接消费 state.operationGate()/
   * canStartOperation()（防御性兼容旧形状，见 core-client）。
   */
  operationGate() {
    return operationGateOf(this.operationGuard ?? this.state);
  }

  canStartOperation() {
    return this.operationGate().ok === true;
  }

  /** 失权观测：清全部待执行定时器，不再排新 timer（A09）。 */
  #clearTimersOnRevoke() {
    this.registrationConfirmed = false; // 失权后历史确认不再是当前确认
    for (const key of ['timer', 'intakeTimer', 'identityTimer']) {
      if (this[key] !== null) { clearTimeout(this[key]); this[key] = null; }
    }
  }

  /**
   * HF15-02 共用身份 gate + HF23 生命周期：持久身份可读且本实例
   * 仍可开始操作才 ready。被 B 接管/finalize 后 identityReady
   * 立即 false，ensureRegistered/flush/probe/重试/resume 一致拒绝。
   */
  identityReady() {
    return this.state.stateUnavailable !== true
      && this.state.identityReady !== false
      && typeof this.state.sourceId === 'string' && this.state.sourceId.length > 0
      && this.canStartOperation();
  }

  turnHuman(conversationId) {
    // HF23：失权实例的 live 授权立即失效，不供旧工具句柄使用。
    if (!this.canStartOperation()) return null;
    const rec = this.sessions.get(conversationId);
    if (rec === undefined || rec.live.human === null) return null;
    if (rec.live.human.turn !== rec.live.openTurn) return null;
    return rec.live.human;
  }

  currentTurnKey(conversationId) {
    const rec = this.sessions.get(conversationId);
    if (rec === undefined) return null;
    return turnKeyOf(rec.live.lastTurn);
  }

  /** live tracker 快照（供工具层核对当轮身份；不含授权推导）。 */
  liveTurn(conversationId) {
    const rec = this.sessions.get(conversationId);
    if (rec === undefined) return null;
    return {
      turn: rec.live.openTurn,
      lastTurn: rec.live.lastTurn,
      turnKey: turnKeyOf(rec.live.openTurn ?? rec.live.lastTurn),
      human: this.turnHuman(conversationId),
    };
  }

  /* ------------------------------ 事件入口 ------------------------------ */

  /**
   * session/created：读取快照做历史补采（分片驱动，同步首片有界）。
   * 历史不是通过 session/event 重放的，必须在这里取（§9.2 / S0 §6）。
   * 补采只进归档接受器，绝不触碰 live tracker。
   */
  onSessionCreated(session) {
    // HF23：失权后不接新宿主事件、不补采、不 probe、不排 timer。
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
    const rec = this.#sessionRecord(session);
    if (rec === null) return;
    const api = detectSessionApi(session);
    for (const k of Object.keys(this.sessionApi)) {
      if (api[k] === true) this.sessionApi[k] = true;
    }
    const { events, via } = readSessionEvents(session);
    this.stats.snapshotReads += 1;
    rec.boundary = resolveBoundary(session, events);
    this.state.setBackfill(rec.id, {
      done: events.length > 0 || via !== 'none',
      boundary: rec.boundary.inheritedBoundary ?? rec.boundary.seedBoundary ?? undefined,
      boundarySource: rec.boundary.seedSource,
      parentSession: rec.boundary.parentSession ?? undefined,
    });
    rec.backfilled = via !== 'none';
    this.stats.backfills += 1;
    this.evidence?.record('backfill', {
      conversationId: rec.id,
      via,
      events: events.length,
      seedBoundary: rec.boundary.seedBoundary,
      seedSource: rec.boundary.seedSource,
      inheritedBoundary: rec.boundary.inheritedBoundary,
      fork: rec.boundary.fork,
    });
    this.logger.info('backfill_read', {
      conversationId: rec.id,
      via,
      events: events.length,
      seedSource: rec.boundary.seedSource,
      fork: rec.boundary.fork,
    });
    if (via === 'none') {
      // 旧快照/宿主不可读：边界与覆盖继续诚实 unknown/partial，不伪造完成。
      if (this.#deferredCount(rec) > 0 || (this.state.hasConversation(rec.id) && this.state.conversation(rec.id).maxSeqSeen >= 0)) {
        this.#markDeferredUnavailable(rec, 'snapshot_unavailable');
      }
    } else {
      this.#installSnapshot(rec, events, via);
    }
    // A04：宿主生命周期入口同样核对身份（代次变化时上面的补采会被重新对账覆盖）。
    void this.#probeIdentity('session_created');
    // 同步首片有界；剩余分片由 intake 定时器在事件循环间隙推进。
    this.#pumpIntake(rec);
    this.#scheduleIntake(0);
    this.#scheduleFlush(0);
  }

  /** session/event：实时事件。tracker 先行（不受队列容量影响），归档随后。 */
  onSessionEvent(session, event) {
    if (!this.canStartOperation()) {
      this.#clearTimersOnRevoke();
      const id = sessionIdOf(session);
      const old = id === null ? undefined : this.sessions.get(id);
      if (old !== undefined) { old.live.human = null; old.live.openTurn = null; }
      return;
    }
    const rec = this.#sessionRecord(session);
    if (rec === null) return;
    if (this.stopped || this.draining) return;
    if (event === null || typeof event !== 'object' || typeof event.seq !== 'number') return;
    const info = this.#inheritedInfo(rec, event, event.seq);
    const inherited = info.inherited;
    const cls = classifyEvent(event, { currentTurn: rec.live.openTurn, inherited, config: this.config });
    const turnKeyHint = this.#trackLive(rec, event, cls);
    const priority = cls.humanCandidate === true || event.type === 'turn/end';
    const result = this.#acceptArchive(rec, event, { live: true, priority, turnKeyHint, cls, inherited, fingerprint: info.fingerprint });
    if (result === 'deferred') this.#deferLive(rec, event.seq, priority, turnKeyHint);
  }

  /** session/disposed：清空 live 授权，尽力提交该会话剩余事件。 */
  onSessionDisposed(session) {
    const id = sessionIdOf(session);
    if (id === null) return;
    const rec = this.sessions.get(id);
    if (rec !== undefined) {
      rec.disposed = true;
      rec.live.human = null;
      rec.live.openTurn = null;
    }
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
    this.#scheduleFlush(0);
    this.#scheduleIntake(0);
    this.#reclaimDisposed();
  }

  /**
   * HF8-03 实时 tracker：仅 seq 单调前进的 live 事件可改写状态。
   * 返回该事件归档 turnKey 提示（自身轮次，不借历史/未来轮次）。
   */
  #trackLive(rec, event, cls) {
    const live = rec.live;
    if (event.seq <= live.lastSeq) {
      // 迟到/重复 live 事件：归档仍可幂等处理，tracker 与授权绝不回退/复活。
      return turnKeyOf(cls.turn ?? null);
    }
    live.lastSeq = event.seq;
    if (event.type === 'turn/start' && typeof event.data?.turn === 'number') {
      live.openTurn = event.data.turn;
      live.lastTurn = event.data.turn;
      live.human = null;
      rec.currentTurn = event.data.turn;
      return turnKeyOf(event.data.turn);
    }
    if (event.type === 'turn/end') {
      const endTurn = typeof event.data?.turn === 'number' ? event.data.turn : null;
      if (endTurn !== null && live.openTurn !== null && endTurn !== live.openTurn) {
        // 旧轮次迟到结束：不得清掉当前轮授权。
        return turnKeyOf(endTurn);
      }
      const hint = turnKeyOf(endTurn ?? live.openTurn);
      live.human = null;
      live.openTurn = null;
      return hint;
    }
    if (cls.humanCandidate === true) {
      const turn = cls.turn ?? live.openTurn;
      if (cls.turn !== null && live.openTurn !== null && cls.turn !== live.openTurn) {
        // 明确属于其他轮次的真人消息：不建立当前授权。
        return turnKeyOf(cls.turn);
      }
      if (live.openTurn === null && cls.turn !== null) {
        // 启动期 turn/start 未被观测、但 live 真人消息自带轮次：采信其轮次。
        live.openTurn = cls.turn;
        live.lastTurn = cls.turn;
        rec.currentTurn = cls.turn;
      }
      live.human = {
        turn,
        seq: event.seq,
        eventKey: eventKeyOf(event.seq),
        messageId: cls.messageId,
        text: cls.text ?? '',
        atMs: this.now(),
        live: true,
      };
      return turnKeyOf(turn);
    }
    return turnKeyOf(cls.turn ?? live.openTurn);
  }

  /**
   * A19/HF8-03：回收已结束且无队列/延后工作的会话记录，避免长期多会话
   * 运行下 sessions 无界增长。仍有未 ACK/延后事件的会话不回收（不得丢事件）；
   * 回收只保留最近若干条摘要用于如实报告。
   */
  #reclaimDisposed() {
    for (const [id, rec] of this.sessions) {
      if (rec.disposed !== true) continue;
      if (rec.queue.length > 0 || rec.pendingSeqs.size > 0) continue;
      if (this.#deferredCount(rec) > 0) continue;
      // 外部直接清空 queue 的兼容情形：字节记账随回收一并归还全局预算。
      if (rec.queuedBytes !== 0) {
        this.queueBytesTotal = Math.max(0, this.queueBytesTotal - rec.queuedBytes);
        rec.queuedBytes = 0;
      }
      rec.backfill = null;
      this.sessions.delete(id);
      this.stats.sessionsReclaimed = (this.stats.sessionsReclaimed ?? 0) + 1;
      this.reclaimed.push({ conversationId: id, at: this.now() });
      while (this.reclaimed.length > 32) this.reclaimed.shift();
      this.evidence?.record('session_reclaimed', { conversationId: id });
    }
  }

  #totalQueued() {
    let n = 0;
    for (const rec of this.sessions.values()) n += rec.queue.length;
    return n;
  }

  /** 未入队待归档数：补采游标剩余 + 延后区间（有界记录的计数）。 */
  #deferredCount(rec) {
    let n = 0;
    if (rec.backfill !== null) n += Math.max(0, rec.backfill.events.length - rec.backfill.cursor);
    for (const r of rec.deferredRanges) n += r.to - r.from + 1;
    return n;
  }

  /**
   * 归档接受器（补采/实时共用归档语义，但绝不触碰 live tracker）。
   * @returns {'queued'|'deferred'|'skipped'|'duplicate'}
   */
  #acceptArchive(rec, event, { live, priority = false, turnKeyHint = null, cls = null, inherited = null, estBytes = null, fingerprint = null }) {
    // HF23：失权后不接受新归档工作（pending 原样保留，不清、不造 ACK）。
    if (!this.canStartOperation()) return 'deferred';
    // draining 期间仅 stop 循环驱动的补采/提交可继续；abort 后立即停。
    if ((this.stopped && !this.draining) || this.drainAborted) return 'deferred';
    if (event === null || typeof event !== 'object' || typeof event.seq !== 'number') return 'skipped';
    const seq = event.seq;
    this.stats.eventsSeen += 1;
    this.state.observeSeq(rec.id, seq, typeof event.time === 'number' ? event.time : undefined);

    if (this.state.isAcked(rec.id, seq) || this.state.isSkipped(rec.id, seq) || this.state.isConflict(rec.id, seq)) {
      this.stats.eventsSkippedLocal += 1;
      return 'duplicate';
    }
    if (rec.pendingSeqs.has(seq)) return 'duplicate';

    const info = inherited === null ? this.#inheritedInfo(rec, event, seq) : null;
    const inh = inherited ?? info.inherited;
    const c = cls ?? classifyEvent(event, { currentTurn: null, inherited: inh, config: this.config });
    if (c.skipReason !== null) {
      this.state.markSkipped(rec.id, seq, c.skipReason);
      this.stats.eventsSkippedLocal += 1;
      this.evidence?.record('skipped', { conversationId: rec.id, seq, reason: c.skipReason });
      return 'skipped';
    }

    // HF8-03：先估算、确认容量，再生成 raw/base64/hash。
    const est = estBytes ?? estimateEntryBytes(event, c.text);
    if (!this.#hasCapacity(rec, est, priority)) return 'deferred';

    let raw;
    try {
      raw = Buffer.from(JSON.stringify(event), 'utf8');
    } catch {
      this.state.markSkipped(rec.id, seq, 'not_json_serializable');
      return 'skipped';
    }
    if (raw.length === 0) {
      this.state.markSkipped(rec.id, seq, 'empty_raw');
      return 'skipped';
    }
    if (raw.length > MAX_RAW_HARD_BYTES) {
      this.state.markSkipped(rec.id, seq, 'raw_too_large');
      this.evidence?.record('skipped', { conversationId: rec.id, seq, reason: 'raw_too_large' });
      return 'skipped';
    }

    const turnKey = turnKeyOf(c.turn) ?? turnKeyHint;
    const envelope = {
      v: 1,
      sourceId: this.state.sourceId,
      conversationId: rec.id,
      eventKey: eventKeyOf(seq),
      nativeSeq: seq,
      turnKey: turnKey ?? undefined,
      occurredAtMs: typeof event.time === 'number' ? event.time : null,
      kind: c.kind,
      actor: c.actor,
      phase: c.phase,
      text: typeof c.text === 'string' && c.text.length > 0 ? c.text : null,
      rawEncoding: 'canonical_json',
      rawBase64: raw.toString('base64'),
      rawSha256: createHash('sha256').update(raw).digest('hex'),
      nativeType: c.nativeType,
    };

    let fp = fingerprint ?? info?.fingerprint ?? null;
    if (c.humanCandidate && fp === null) {
      fp = AdapterState.humanFingerprint({
        messageId: c.messageId,
        occurredAtMs: envelope.occurredAtMs,
        text: c.text ?? '',
      });
    }

    const bytes = raw.length + envelope.rawBase64.length + (envelope.text?.length ?? 0) * 2 + 512;
    const entry = {
      seq,
      envelope,
      raw,
      live,
      priority: priority === true,
      human: c.humanCandidate,
      fingerprint: fp,
      note: c.note,
      state: 'pending',
      attempts: 0,
      lastError: null,
      nextRetryAtMs: 0,
      bytes,
      countedBytes: bytes,
    };
    // U08：队列按宿主 native seq 有序（二分插入，不反复全量排序）。
    let lo = 0;
    let hi = rec.queue.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rec.queue[mid].seq < seq) lo = mid + 1;
      else hi = mid;
    }
    rec.queue.splice(lo, 0, entry);
    if (entry.priority) rec.priorityCount += 1;
    rec.pendingSeqs.add(seq);
    rec.queuedBytes += bytes;
    this.queueBytesTotal += bytes;
    this.queuePeakBytes = Math.max(this.queuePeakBytes, this.queueBytesTotal);
    this.stats.eventsEnqueued += 1;
    rec.prioritySeqs.delete(seq);

    this.evidence?.record('accepted', {
      conversationId: rec.id,
      seq,
      nativeType: c.nativeType,
      kind: c.kind,
      actor: c.actor,
      phase: c.phase,
      live,
      inherited: inh,
      note: c.note,
      rawBytes: raw.length,
    });

    // 当轮真人/轮次结束优先提交；历史补采不抢占实时调度。
    if (live && priority) this.#scheduleFlush(0);
    else this.#scheduleFlush(this.config.batchIntervalMs);
    return 'queued';
  }

  /**
   * 容量判定：每会话条数/字节 + 全局条数/字节。
   * - 当轮优先条目可在预算已满时单条越界入队（越界后下一条延后，有界）。
   * - 超预算单条在队列排空后单独入队导入，不拒绝、不连带跳过邻事件。
   */
  #hasCapacity(rec, estBytes, priority) {
    const L = this.limits;
    const fits = rec.queue.length < L.queueMaxPerSession
      && rec.queuedBytes + estBytes <= L.queuePerSessionBytes
      && this.#totalQueued() < L.queueMaxGlobal
      && this.queueBytesTotal + estBytes <= L.queueGlobalBytes;
    if (fits) return true;
    // 条数上限是硬界（优先条目也不越界，延后为优先区间待排空后先行）；
    // 字节预算允许当轮单条越界，避免满队列时当轮证据被历史积压饿死。
    if (priority
      && rec.queue.length < L.queueMaxPerSession
      && rec.queuedBytes <= L.queuePerSessionBytes
      && this.#totalQueued() < L.queueMaxGlobal
      && this.queueBytesTotal <= L.queueGlobalBytes) {
      return true;
    }
    const oversized = estBytes > L.queuePerSessionBytes || estBytes > L.queueGlobalBytes;
    if (oversized && rec.queue.length === 0
      && (this.queueBytesTotal + estBytes <= L.queueGlobalBytes || this.queueBytesTotal === 0)) {
      return true;
    }
    return false;
  }

  /** live 溢出延后：只记有界区间/prioritySeq，不存原文；恢复靠宿主快照。 */
  #deferLive(rec, seq, priority, turnKey) {
    // 已在补采游标剩余范围内：游标即延后记录，优先真人另记 prioritySeqs。
    if (rec.backfill !== null) {
      const idx = indexOfSeq(rec.backfill.seqs, seq);
      if (idx >= rec.backfill.cursor) {
        if (priority && rec.prioritySeqs.size < 128 && !rec.prioritySeqs.has(seq)) {
          rec.prioritySeqs.set(seq, turnKey);
          this.stats.eventsDeferred += 1;
        }
        this.#scheduleIntake(0);
        return;
      }
    }
    for (const r of rec.deferredRanges) {
      if (seq >= r.from && seq <= r.to) {
        if (priority && !r.priority) r.priority = true;
        return;
      }
    }
    rec.deferredRanges.push({ from: seq, to: seq, priority: priority === true, turnKey });
    rec.deferredRanges.sort((a, b) => a.from - b.from);
    // 合并相邻同类区间，保持区间数有界。
    const merged = [];
    for (const r of rec.deferredRanges) {
      const last = merged[merged.length - 1];
      if (last && r.from <= last.to + 1 && r.priority === last.priority && r.turnKey === last.turnKey) {
        last.to = Math.max(last.to, r.to);
      } else {
        merged.push({ ...r });
      }
    }
    rec.deferredRanges = merged;
    this.stats.eventsDeferred += 1;
    this.evidence?.record('queue_deferred', { conversationId: rec.id, seq, queued: rec.queue.length });
    this.logger.warn('queue_deferred', { conversationId: rec.id, seq, queued: rec.queue.length });
  }

  /**
   * 安装一次快照为补采游标（只排序/索引一次）。
   * 失效时机：游标耗尽即释放引用；新快照/对账时整体替换。
   */
  #installSnapshot(rec, events, via) {
    const ordered = orderSessionEvents(events);
    const seqs = ordered.map((e) => (typeof e?.seq === 'number' ? e.seq : null));
    rec.backfill = {
      events: ordered,
      seqs,
      cursor: 0,
      turn: null,
      via,
      total: ordered.length,
      deferredCounted: 0,
      headEstimate: null,
    };
    // 延后区间与新快照重叠部分由游标接管，只保留快照缺失的子区间。
    if (rec.deferredRanges.length > 0) {
      const kept = [];
      for (const r of rec.deferredRanges) {
        let cur = r.from;
        for (const s of seqs) {
          if (s === null || s < r.from) continue;
          if (s > r.to) break;
          if (s > cur) kept.push({ ...r, from: cur, to: s - 1 });
          cur = Math.max(cur, s + 1);
        }
        if (cur <= r.to) kept.push({ ...r, from: cur, to: r.to });
      }
      rec.deferredRanges = kept;
      if (kept.length === 0) rec.deferredUnavailable = null;
    }
    return rec.backfill;
  }

  #markDeferredUnavailable(rec, reason) {
    const failures = (rec.deferredUnavailable?.failures ?? 0) + 1;
    const delay = Math.min(30_000, 500 * 2 ** Math.min(failures - 1, 6));
    rec.deferredUnavailable = { failures, reason, retryAtMs: this.now() + delay };
    this.evidence?.record('deferred_unavailable', { conversationId: rec.id, reason, failures, retryInMs: delay });
    this.logger.warn('deferred_unavailable', { conversationId: rec.id, reason, failures, retryInMs: delay });
    return delay;
  }

  /**
   * 延后区间恢复：有容量且退避到期时重读一次快照。
   * 找到则安装游标并优先接受 priority 区间；找不到则有限退避、partial 诚实。
   */
  #recoverRanges(rec) {
    if (rec.deferredRanges.length === 0) return false;
    if (rec.session === null || rec.session === undefined) return false;
    if (rec.deferredUnavailable !== null && rec.deferredUnavailable.retryAtMs > this.now()) return false;
    // 队列已满时不重读快照（避免无意义复制）；排空后由 rearm 再唤醒。
    if (rec.queue.length >= this.limits.queueMaxPerSession
      || rec.queuedBytes >= this.limits.queuePerSessionBytes
      || this.queueBytesTotal >= this.limits.queueGlobalBytes) return false;
    const { events, via } = readSessionEvents(rec.session);
    this.stats.snapshotReads += 1;
    if (via === 'none' || events.length === 0) {
      this.#markDeferredUnavailable(rec, 'snapshot_unavailable');
      return false;
    }
    const priorityRanges = rec.deferredRanges.filter((r) => r.priority);
    const bf = this.#installSnapshot(rec, events, via);
    let recovered = 0;
    // priority 区间先行接受（当轮证据不排在历史游标之后）。
    for (const r of priorityRanges) {
      for (let seq = r.from; seq <= r.to; seq += 1) {
        const idx = indexOfSeq(bf.seqs, seq);
        if (idx < 0) continue;
        const result = this.#acceptArchive(rec, bf.events[idx], { live: true, priority: true, turnKeyHint: r.turnKey });
        if (result === 'queued') recovered += 1;
      }
    }
    if (rec.deferredRanges.length > 0) {
      this.#markDeferredUnavailable(rec, 'deferred_seq_missing');
    } else {
      rec.deferredUnavailable = null;
    }
    if (recovered > 0) this.stats.deferredRecovered += recovered;
    return true;
  }

  /**
   * 补采分片推进：prioritySeqs → 延后区间恢复 → 游标顺序扫描。
   * 每片受条数/字节/同步时间预算约束；返回是否有进展。
   */
  #pumpIntake(rec, { sliceMs = this.limits.intakeSliceMs } = {}) {
    if (!this.canStartOperation()) return false;
    if ((this.stopped && !this.draining) || this.drainAborted) return false;
    this.stats.intakeSlices += 1;
    const deadline = Date.now() + Math.max(1, sliceMs);
    let processed = 0;
    let bytes = 0;
    let progress = false;

    // 1) 快照内 priority 真人优先取得。
    if (rec.prioritySeqs.size > 0 && rec.backfill !== null) {
      for (const [seq, turnKey] of [...rec.prioritySeqs]) {
        const idx = indexOfSeq(rec.backfill.seqs, seq);
        if (idx < 0) { rec.prioritySeqs.delete(seq); continue; }
        const result = this.#acceptArchive(rec, rec.backfill.events[idx], { live: true, priority: true, turnKeyHint: turnKey });
        if (result === 'deferred') break;
        rec.prioritySeqs.delete(seq);
        processed += 1;
        progress = true;
        if (processed >= this.limits.intakeSliceEvents || Date.now() >= deadline) return progress;
      }
    }

    // 2) 延后区间恢复（退避门控，见 #recoverRanges）。
    if (rec.deferredRanges.length > 0) {
      if (this.#recoverRanges(rec)) progress = true;
    }

    // 3) 游标顺序扫描：历史 turn 段随游标推进，不借 live turn。
    const bf = rec.backfill;
    if (bf === null) return progress;
    while (bf.cursor < bf.events.length) {
      if (processed >= this.limits.intakeSliceEvents || bytes >= this.limits.intakeSliceBytes) break;
      if ((processed & 15) === 0 && processed > 0 && Date.now() >= deadline) break;
      // 队列已满时不触碰下一事件（避免反复估算大事件）。
      if (rec.queue.length >= this.limits.queueMaxPerSession
        || rec.queuedBytes >= this.limits.queuePerSessionBytes
        || this.queueBytesTotal >= this.limits.queueGlobalBytes) {
        this.#countBackfillDeferred(rec);
        break;
      }
      const event = bf.events[bf.cursor];
      let hint = null;
      if (event?.type === 'turn/start' && typeof event.data?.turn === 'number') {
        bf.turn = event.data.turn;
        hint = turnKeyOf(bf.turn);
      } else if (event?.type === 'turn/end') {
        hint = turnKeyOf(typeof event.data?.turn === 'number' ? event.data.turn : bf.turn);
      } else {
        hint = turnKeyOf(typeof event?.data?.turn === 'number' ? event.data.turn : bf.turn);
      }
      // 头事件估算/分类缓存：容量不足或切片字节预算不足时不反复重算大事件。
      let head = bf.headEstimate?.seq === event.seq ? bf.headEstimate : null;
      if (head === null && typeof event.seq === 'number') {
        const info = this.#inheritedInfo(rec, event, event.seq);
        const cls = classifyEvent(event, { currentTurn: null, inherited: info.inherited, config: this.config });
        head = { seq: event.seq, cls, inherited: info.inherited, fingerprint: info.fingerprint, est: estimateEntryBytes(event, cls.text) };
      }
      if (head !== null && processed > 0 && bytes + head.est > this.limits.intakeSliceBytes) {
        bf.headEstimate = head;
        break;
      }
      if (head !== null && !this.#hasCapacity(rec, head.est, false)) {
        bf.headEstimate = head;
        this.#countBackfillDeferred(rec);
        break;
      }
      const beforeBytes = rec.queuedBytes;
      const result = this.#acceptArchive(rec, event, {
        live: false, priority: false, turnKeyHint: hint,
        cls: head?.cls ?? null, inherited: head?.inherited ?? null, estBytes: head?.est ?? null, fingerprint: head?.fingerprint ?? null,
      });
      if (result === 'deferred') {
        bf.headEstimate = head;
        this.#countBackfillDeferred(rec);
        break;
      }
      bf.headEstimate = null;
      if (event?.type === 'turn/end') bf.turn = null;
      bf.cursor += 1;
      processed += 1;
      bytes += Math.max(0, rec.queuedBytes - beforeBytes);
      progress = true;
    }
    if (bf.cursor >= bf.events.length) {
      // 游标耗尽：释放快照引用；延后区间另行恢复。
      rec.backfill = null;
      this.evidence?.record('backfill_cursor_done', { conversationId: rec.id, total: bf.total });
    }
    return progress;
  }

  #countBackfillDeferred(rec) {
    const bf = rec.backfill;
    if (bf === null) return;
    const remaining = Math.max(0, bf.events.length - bf.cursor);
    if (remaining > bf.deferredCounted) {
      this.stats.eventsDeferred += remaining - bf.deferredCounted;
      bf.deferredCounted = remaining;
    }
  }

  #hasIntakeWork(rec) {
    return rec.prioritySeqs.size > 0 || rec.deferredRanges.length > 0
      || (rec.backfill !== null && rec.backfill.cursor < rec.backfill.events.length);
  }

  /** intake 调度：全局时间片轮转多会话；无进展（满队列）不热循环。 */
  #scheduleIntake(delayMs = 0) {
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
    if (this.stopped || this.draining) return;
    if (this.intakeTimer !== null) return;
    const timer = setTimeout(() => {
      this.intakeTimer = null;
      this.#intakeRound();
    }, Math.max(0, delayMs));
    if (typeof timer.unref === 'function') timer.unref();
    this.intakeTimer = timer;
  }

  #intakeRound() {
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
    if (this.stopped || this.draining) return;
    const recs = [...this.sessions.values()].filter((r) => this.#hasIntakeWork(r));
    if (recs.length === 0) return;
    const deadline = Date.now() + this.limits.intakeSliceMs;
    let progress = false;
    let unavailableDelay = null;
    const start = this.intakeRotate % recs.length;
    this.intakeRotate += 1;
    for (let i = 0; i < recs.length; i += 1) {
      const rec = recs[(start + i) % recs.length];
      const remain = deadline - Date.now();
      if (remain <= 0) break;
      if (this.#pumpIntake(rec, { sliceMs: remain })) progress = true;
      if (rec.deferredUnavailable !== null && rec.deferredRanges.length > 0) {
        unavailableDelay = Math.max(0, rec.deferredUnavailable.retryAtMs - this.now());
      }
    }
    const workLeft = [...this.sessions.values()].some((r) => this.#hasIntakeWork(r));
    if (!workLeft) {
      this.#reclaimDisposed();
      return;
    }
    if (progress) {
      this.#scheduleIntake(0);
      this.#scheduleFlush(0);
    } else if (unavailableDelay !== null && unavailableDelay > 0) {
      // 不可读延后：按退避唤醒，绝不 0ms 热循环。
      this.#scheduleIntake(unavailableDelay);
    }
    // 满队列无进展：等待 flush 排空后由 #rearm 唤醒，不自旋。
  }

  /**
   * 继承判定：
   *   1. 宿主声明 fork 继承边界（header.seedLength + parentSession）→ 边界内即继承。
   *   2. 否则用「真人事件指纹的原始来源映射」：同一指纹已在别的会话作为真人候选入过库 → 视为继承副本。
   *   3. 两者都不可得时不做猜测，交由上层如实报告覆盖范围。
   */
  #inheritedInfo(rec, event, seq) {
    const b = rec.boundary;
    if (b.inheritedBoundary !== null && seq < b.inheritedBoundary) return { inherited: true, fingerprint: null };
    if (event.type !== 'user/message') return { inherited: false, fingerprint: null };
    if (event.data?.source?.kind !== 'user') return { inherited: false, fingerprint: null };
    const text = Array.isArray(event.data?.content)
      ? event.data.content.filter((c) => c?.type === 'text').map((c) => c.text).join('\n')
      : '';
    const fp = AdapterState.humanFingerprint({
      messageId: typeof event.data?.id === 'string' ? event.data.id : null,
      occurredAtMs: typeof event.time === 'number' ? event.time : null,
      text,
    });
    const origin = this.state.lookupFingerprint(fp);
    if (origin !== null && origin.conversationId !== rec.id) return { inherited: true, fingerprint: fp };
    // A20：fork 且继承边界未知、且父会话从未被本适配器采集（没有任何指纹证据）时，
    // 无法证明这是本会话的真人新输入——只归档、不自动提取，不伪造真人新输入。
    if (b.fork === true && b.inheritedBoundary === null && b.parentSession !== null
      && this.state.hasConversation(b.parentSession) !== true) {
      this.evidence?.record('inherited_unknown_fork', { conversationId: rec.id, seq });
      return { inherited: true, fingerprint: fp };
    }
    return { inherited: false, fingerprint: fp };
  }

  /* ------------------------------ 提交 ------------------------------ */

  #scheduleFlush(delayMs) {
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
    if (this.stopped || this.draining) return;
    if (this.timer !== null) {
      if (delayMs === 0) {
        clearTimeout(this.timer);
        this.timer = null;
      } else {
        return; // 已有更早或相当的定时器
      }
    }
    const timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.timer = timer;
  }

  /**
   * A04：与 Core 核对数据库身份与恢复代次。
   * 代次变化时作废全部依赖旧代次的同步状态，并触发重新对账（重读宿主快照、重新确认）。
   * 不依赖下一条摄入回执：启动、连接恢复、宿主生命周期入口与周期探测都会执行。
   */
  async #probeIdentity(reason = 'unknown', { force = false } = {}) {
    if (!this.identityReady()) return false; // HF15-02 坏状态不发身份探测
    if (this.stopped && !this.draining) return false;
    if (this.identityProbeInFlight !== null) return this.identityProbeInFlight;
    const intervalMs = Number.isInteger(this.config.identityProbeIntervalMs) ? this.config.identityProbeIntervalMs : 5000;
    if (!force && this.now() - this.lastIdentityProbeAtMs < intervalMs) return false;
    const genAtStart = this._regGeneration;
    this.identityProbeInFlight = (async () => {
      try {
        const data = await this.client.call('GET', '/v1/status', {
          timeoutMs: this.config.toolTimeoutMs ?? 2000,
          backoff: this.#backoff,
        });
        const dbId = typeof data?.dbId === 'string' ? data.dbId : null;
        const restoreEpoch = typeof data?.restoreEpoch === 'string' ? data.restoreEpoch : null;
        // HF23：请求已发出则结果如实，但失权后不以迟到响应推进
        // 本地对账/补注册/新 batch（不覆盖新 owner 的状态）。
        if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return false; }
        const observed = normalizeCoreIdentity({
          instanceId: data?.instanceId, dbId, restoreEpoch,
        });
        // HF25：请求发出后已确立更新代身份时，迟到旧 status 不得
        // 恢复旧登记/旧对账；跳过本次应用，下一次既有探测重读。
        if (genAtStart !== this._regGeneration
          && coreIdentityConflicts(observed, this._observedCoreIdentity)) {
          this.evidence?.record('core_identity_probe_stale', { reason });
          return false;
        }
        // HF25：与已建立新代冲突的旧 instanceId 单次出现视为迟到
        // 响应，不恢复旧登记；连续下一次探测仍报告同一身份才采纳
        // （真实切回旧进程），由既有探测周期裁决。
        if (observed?.instanceId != null
          && this._observedCoreIdentity?.instanceId != null
          && observed.instanceId !== this._observedCoreIdentity.instanceId
          && this._seenCoreInstanceIds.includes(observed.instanceId)
          && this._suspectStaleInstanceId !== observed.instanceId) {
          this._suspectStaleInstanceId = observed.instanceId;
          this.lastIdentityProbeAtMs = this.now();
          this.evidence?.record('core_identity_probe_suspect_stale', { reason });
          return false;
        }
        this._suspectStaleInstanceId = null;
        if (typeof data?.instanceId === 'string') this.coreInstanceId = data.instanceId;
        this.lastIdentityProbeAtMs = this.now();
        // HF25：先对比登记身份（正常重启 instanceId 变化亦失效旧
        // 确认并自动新代登记），再走原 dbId/epoch 对账逻辑。
        this.#noteObservedCoreIdentity(observed, 'status');
        const changed = this.state.reconcileIdentity({ dbId, restoreEpoch });
        if (changed) {
          this.evidence?.record('core_identity_changed', { reason, dbId, restoreEpoch });
          this.logger.warn('core_identity_changed', { reason, dbId, restoreEpoch });
          this.#runReconcile(reason);
        }
        // 待登记意图（换代/失败）在既有探测周期内重试，空闲亦恢复；
        // 不 await，避免普通对话/flush 阻塞于登记重试。
        this.#maybeRegisterForIntent();
        return changed;
      } catch {
        // 探测失败不改变既有状态；下次探测（或下一条回执）再核对。
        return false;
      } finally {
        this.identityProbeInFlight = null;
      }
    })();
    return this.identityProbeInFlight;
  }

  /**
   * A04/HF8-03：代次变化后的重新对账（分片补采，不同步全量）。
   * Core 是实际持久化状态的权威：本地 ACK 已作废，改为重读宿主快照并重新提交，
   * 由 Core 按 eventKey 幂等去重后重新确认。宿主不可读时如实保留缺口/partial，
   * live tracker 不受对账影响（旧代次映射已由 state 作废）。
   */
  #runReconcile(reason = 'unknown') {
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
    if (this.stopped) return;
    let unreachable = 0;
    for (const rec of this.sessions.values()) {
      const stateRec = this.state.hasConversation(rec.id) ? this.state.conversation(rec.id) : null;
      if (stateRec === null || stateRec.needsReconcile !== true) continue;
      if (rec.session === null || rec.session === undefined) {
        unreachable += 1;
        continue;
      }
      let events = [];
      let via = 'none';
      try {
        ({ events, via } = readSessionEvents(rec.session));
        this.stats.snapshotReads += 1;
      } catch {
        unreachable += 1;
        continue;
      }
      if (via === 'none') {
        unreachable += 1;
        this.#markDeferredUnavailable(rec, 'reconcile_snapshot_unavailable');
        continue;
      }
      this.#installSnapshot(rec, events, via);
      const ident = this.state.coreIdentity;
      rec.reconciled = true;
      rec.reconciledDbId = ident.dbId;
      rec.reconciledEpoch = ident.restoreEpoch;
      this.evidence?.record('reconcile_requeued', {
        conversationId: rec.id,
        reason,
        hostEvents: events.length,
      });
      this.#pumpIntake(rec);
    }
    // 状态文件里存在、但宿主已不再提供的会话：无法重新确认，覆盖范围如实保留缺口。
    for (const [id, conv] of this.state.conversations()) {
      if (conv === null || typeof conv !== 'object' || conv.needsReconcile !== true) continue;
      if (this.sessions.has(id)) continue;
      unreachable += 1;
    }
    this.stats.reconciles += 1;
    this.logger.warn('reconcile_scheduled', { reason, unreachable });
    this.#scheduleIntake(0);
    this.#scheduleFlush(0);
  }

  /**
   * A04：工具层在依赖既有事件映射/证据前主动核对身份与代次（公开入口）。
   * 返回是否发生了代次变化（变化时工具层必须停止使用旧映射）。
   */
  async recheckIdentity() {
    return this.#probeIdentity('tool', { force: true });
  }

  /** HF24 登记状态落点：state/reason/protocol 与 registrationUnknown 镜像同步。 */
  #setRegistration(state, reason = null, protocol = null) {
    this.registrationState = state;
    this.registrationReason = reason;
    if (protocol !== null) this.registrationProtocol = protocol;
    if (state !== 'confirmed') this.registrationConfirmed = false;
    this.registrationUnknown = state === 'unknown'
      ? (reason ?? 'registration_unknown')
      : (state === 'not_sent' && ['state_owner_revoked', 'state_finalized'].includes(reason)
        ? reason : null);
  }

  /**
   * HF25：记录可信观测身份。确证与既有观测/确认冲突时一次性
   * 换代：递增 generation、失效旧确认、清旧协商缓存与 ordered
   * attempt、保留新代登记意图。首次观测/同身份/字段缺失不换代。
   * @returns {boolean} 是否发生换代
   */
  #rememberCoreInstance(instanceId) {
    if (instanceId === null || instanceId === undefined) return;
    if (!this._seenCoreInstanceIds.includes(instanceId)) {
      this._seenCoreInstanceIds.push(instanceId);
      if (this._seenCoreInstanceIds.length > 8) this._seenCoreInstanceIds.shift();
    }
  }

  #noteObservedCoreIdentity(observed, source = 'status') {
    if (observed === null) return false;
    const prev = this._observedCoreIdentity;
    const confirmed = this._confirmedRegIdentity;
    const conflict = coreIdentityConflicts(observed, prev)
      || (prev === null && coreIdentityConflicts(observed, confirmed));
    if (!conflict) {
      this._observedCoreIdentity = mergeCoreIdentity(prev, observed);
      this.#rememberCoreInstance(observed.instanceId);
      return false;
    }
    this._observedCoreIdentity = mergeCoreIdentity(
      // 冲突字段以新观测为准；新观测未知字段不保留旧代值冒充新代。
      { instanceId: null, dbId: null, restoreEpoch: null }, observed);
    this._regGeneration += 1;
    this._pendingRegIntent = this._regGeneration;
    this._regRetryAfterMs = 0;
    const wasConfirmed = this.registrationConfirmed === true || this.registered === true;
    this.registered = false;
    this.registrationConfirmed = false;
    this.#setRegistration('not_sent', 'core_identity_changed');
    this._pendingRegistrationAttempt = null;
    this._registrationIdentity = null;
    // 协商缓存只适用于旧身份：清除 health 复用缓存，强制 fresh 协商。
    const conn = this.client?.connection;
    if (conn !== null && typeof conn === 'object') conn.healthAtMs = null;
    this.evidence?.record('registration_identity_changed', {
      source, generation: this._regGeneration,
      instanceId: observed.instanceId, dbId: observed.dbId,
      restoreEpoch: observed.restoreEpoch, wasConfirmed,
    });
    this.logger.warn('registration_identity_changed', {
      source, generation: this._regGeneration, instanceId: observed.instanceId,
    });
    return true;
  }

  /** HF25：待登记意图的既有触发点（探测周期/旧 run 收尾后）。 */
  #maybeRegisterForIntent() {
    if (this._pendingRegIntent === null) return;
    if (this._pendingRegIntent !== this._regGeneration) {
      this._pendingRegIntent = this._regGeneration;
    }
    if (this.registered && this.registrationConfirmed) {
      this._pendingRegIntent = null;
      return;
    }
    if (!this.canStartOperation() || this.stopped) return;
    if (this.lastCapabilities === undefined || this.lastVersions === undefined) return;
    if (this.registerPromise !== null) return; // 在途收尾后由 finally 链继续
    if (this.now() < this._regRetryAfterMs) return; // 复用 backoff，不自旋
    void this.ensureRegistered(this.lastCapabilities, this.lastVersions);
  }

  /** HF25：登记失败记意图+backoff（仅当前 generation 写状态）。 */
  #noteRegistrationFailure(gen) {
    if (gen !== this._regGeneration) return;
    this._pendingRegIntent = gen;
    this._regFailures += 1;
    const base = Number.isFinite(this.config.backoffMinMs) ? this.config.backoffMinMs : 500;
    const max = Number.isFinite(this.config.backoffMaxMs) ? this.config.backoffMaxMs : 30_000;
    this._regRetryAfterMs = this.now() + Math.min(max, base * 2 ** Math.min(this._regFailures - 1, 10));
  }

  #registrationGateFail() {
    const gate = this.operationGate();
    if (gate.ok) return null;
    this.#clearTimersOnRevoke();
    return gate.reason;
  }

  /**
   * HF24 能力协商：fresh health 判定 ordered_v1/legacy；失败或不完整
   * 一律 unknown 零发送，绝不静默 fallback legacy。无 health 方法的
   * 旧 mock client 视为 legacy 测试接缝（生产 CoreClient 恒有 health）。
   * @returns {Promise<{protocol:string,instanceId:string|null}|{fail:{state:string,reason:string}}>}
   */
  async #negotiateRegistration() {
    if (typeof this.client.health !== 'function') {
      return { protocol: 'legacy', instanceId: null };
    }
    const gateReason = this.#registrationGateFail();
    if (gateReason !== null) return { fail: { state: 'not_sent', reason: gateReason } };
    // 复用 5s 内已完成的 health（index 启动链刚做过）：少一跳登记
    // 延迟；身份仍由 registration-state/冲突路径复核，缓存过期或
    // 身份不一致即 fresh 协商，不凭缓存猜测协议翻转。
    const conn = this.client.connection;
    if (conn !== null && typeof conn === 'object'
      && Number.isFinite(conn.healthAtMs) && this.now() - conn.healthAtMs <= 5000
      && isNonEmptyString(conn.healthInstanceId)
      // HF25：缓存身份与已观测身份冲突时不复用（缓存不跨身份变化）。
      && !coreIdentityConflicts(
        normalizeCoreIdentity({ instanceId: conn.healthInstanceId }),
        this._observedCoreIdentity)) {
      conn.healthAtMs = null; // 一次性消费：后续登记 fresh 协商
      if (conn.healthCasPresent !== true || conn.healthCasRaw === false) {
        return { protocol: 'legacy', instanceId: conn.healthInstanceId, fromCache: true };
      }
      if (conn.healthCasRaw === true) {
        return { protocol: 'ordered_v1', instanceId: conn.healthInstanceId, fromCache: true };
      }
      return { fail: { state: 'unknown', reason: 'registration_negotiation_incomplete' } };
    }
    let health;
    try {
      health = await this.client.health({ timeoutMs: 1500, registrationNegotiation: true });
    } catch (err) {
      if (isLifecycleError(err) || err?.sent === false) {
        return { fail: { state: 'not_sent', reason: err.code ?? 'not_sent' } };
      }
      return { fail: { state: 'unknown', reason: 'registration_negotiation_failed' } };
    }
    const gateReason2 = this.#registrationGateFail();
    if (gateReason2 !== null) return { fail: { state: 'not_sent', reason: gateReason2 } };
    const negotiated = negotiateHealth(health);
    if (negotiated === null) {
      return { fail: { state: 'unknown', reason: 'registration_negotiation_incomplete' } };
    }
    if (negotiated.protocol === 'unknown') {
      return { fail: { state: 'unknown', reason: negotiated.reason } };
    }
    // 同一 Core 实例由 ordered 翻回 legacy 不是可信降级：未知零发送。
    // 身份变化（换实例）后的 legacy 协商才是受控切换，允许。
    if (negotiated.protocol === 'legacy'
      && this._registrationIdentity?.protocol === 'ordered_v1'
      && this._registrationIdentity.coreInstanceId === negotiated.instanceId) {
      return { fail: { state: 'unknown', reason: 'registration_protocol_inconsistent' } };
    }
    return negotiated;
  }

  /**
   * HF24 单次不可变 attempt 发送（含 ordered unknown 同 attempt 有界
   * 精确重试）。结果状态：confirmed/rejected/unknown/not_sent；
   * pending 在真实发送边界（onSent）置位。回执身份核对在调用方
   * validateReceipt 回调内完成，不匹配按 unknown 处理。
   */
  async #sendRegistrationAttempt(entry, rec, body, { exactRetries = 0, validateReceipt }) {
    for (let send = 0; send <= exactRetries; send += 1) {
      // HF25：过时代次不再发后续请求（含精确重试）。
      if (entry.generation !== undefined && entry.generation !== this._regGeneration) {
        return { state: 'not_sent', reason: 'core_identity_changed' };
      }
      const gateReason = this.#registrationGateFail();
      if (gateReason !== null) return { state: 'not_sent', reason: gateReason };
      // 发送者登记先于调用（等待语义）；pending/分类以真实发送边界为准。
      rec.waiters.delete(entry);
      rec.senders.add(entry);
      entry.sent = false;
      if (entry.generation === undefined || entry.generation === this._regGeneration) {
        this.#setRegistration('pending', null, entry.protocol);
      }
      let data;
      try {
        data = await this.client.registerSource(body, {
          onSent: () => { entry.sent = true; },
        });
      } catch (err) {
        const outcome = classifyRegistrationError(err);
        if (outcome.state === 'unknown' && send < exactRetries
          && this.canStartOperation()
          && (entry.generation === undefined || entry.generation === this._regGeneration)) {
          const base = Number.isFinite(this.config.backoffMinMs) ? this.config.backoffMinMs : 500;
          await new Promise((r) => setTimeout(r, Math.min(1000, base * 2 ** send)));
          continue; // 同一不可变 body 精确重试，不构造新 attempt
        }
        return outcome;
      }
      const receiptReason = validateReceipt(data);
      if (receiptReason !== null) {
        if (send < exactRetries && this.canStartOperation()
          && (entry.generation === undefined || entry.generation === this._regGeneration)) {
          const base = Number.isFinite(this.config.backoffMinMs) ? this.config.backoffMinMs : 500;
          await new Promise((r) => setTimeout(r, Math.min(1000, base * 2 ** send)));
          continue;
        }
        return { state: 'unknown', reason: receiptReason };
      }
      return { state: 'confirmed', data };
    }
    return { state: 'unknown', reason: 'registration_unknown' };
  }

  /** 确认落点：仍 owner 才 setRegistered/registered；失权后仅历史事实。
   * HF25：过时代次回执只记历史，不写当前确认、不清新代 pending。 */
  #confirmRegistration(entry, rec, data, capabilities, versions, protocol, identity = null) {
    if (entry.generation !== undefined && entry.generation !== this._regGeneration) {
      this.evidence?.record('registered_stale_generation', {
        sourceId: this.state.sourceId, generation: entry.generation,
        currentGeneration: this._regGeneration,
      });
      this.logger.warn('source_registered_stale_generation', {
        generation: entry.generation, currentGeneration: this._regGeneration,
      });
      return false;
    }
    rec.unresolvedLegacy = null;
    rec.unresolvedOrdered = null;
    this._pendingRegistrationAttempt = null;
    if (!this.canStartOperation()) {
      this.registered = false;
      this.#setRegistration('confirmed', 'confirmed_after_revoke', protocol);
      this.evidence?.record('registered_after_revoke', { sourceId: this.state.sourceId });
      this.logger.warn('source_registered_after_revoke', {});
      this.#clearTimersOnRevoke();
      return false;
    }
    this.registered = true;
    this.#setRegistration('confirmed', null, protocol);
    this.registrationConfirmed = true;
    // HF25：确认绑定实际提交的 Core 身份+本地 generation。
    const confirmedIdentity = normalizeCoreIdentity(identity ?? {
      instanceId: entry.coreInstanceId,
    }) ?? { instanceId: null, dbId: null, restoreEpoch: null };
    if (confirmedIdentity.instanceId === null) {
      confirmedIdentity.instanceId = entry.coreInstanceId ?? null;
    }
    // legacy 未知字段仅以同实例观测补齐，不伪造。
    const obs = this._observedCoreIdentity;
    if (obs !== null && !coreIdentityConflicts(confirmedIdentity, obs)) {
      if (confirmedIdentity.dbId === null) confirmedIdentity.dbId = obs.dbId;
      if (confirmedIdentity.restoreEpoch === null) {
        confirmedIdentity.restoreEpoch = obs.restoreEpoch;
      }
      if (confirmedIdentity.instanceId === null) {
        confirmedIdentity.instanceId = obs.instanceId;
      }
    }
    this._confirmedRegIdentity = { ...confirmedIdentity, protocol };
    this._observedCoreIdentity = mergeCoreIdentity(
      this._observedCoreIdentity, confirmedIdentity);
    if (this._pendingRegIntent === this._regGeneration) {
      this._pendingRegIntent = null;
    }
    this._regFailures = 0;
    this._regRetryAfterMs = 0;
    this.state.setRegistered({
      atMs: this.now(),
      apiVersion: data?.apiVersion ?? null,
      host: this.config.host,
      profile: this.config.profile,
      versions,
      capabilities: data?.capabilities ?? capabilities,
      registrationProtocol: protocol,
    });
    this.state.scheduleSave?.();
    this.evidence?.record('registered', {
      sourceId: this.state.sourceId, apiVersion: data?.apiVersion ?? null,
      registrationProtocol: protocol,
    });
    this.logger.info('source_registered', { apiVersion: data?.apiVersion ?? null });
    return true;
  }

  /**
   * 确保 sourceId 已在 Core 登记（幂等；失败按退避重试）。
   * HF24 §3.2：先协商能力（失败/不完整零发送不 fallback）；ordered
   * 取 registration-state→复查 owner→不可变 attempt，冲突读新 token
   * 有界重试新 attempt，unknown 同 attempt 精确重试，身份变化丢弃
   * 旧条件重协商；legacy 正常路径不变，但 unknown 未决标记传后继
   * 不假恢复。失权后零新 HTTP；历史确认不成为当前确认。
   */
  async ensureRegistered(capabilities, versions) {
    this.lastCapabilities = capabilities;
    this.lastVersions = versions;
    if (!this.identityReady()) {
      const gate = this.operationGate();
      if (!gate.ok) {
        this.#setRegistration(
          this.registrationState === 'confirmed' ? 'confirmed' : 'not_sent', gate.reason);
        this.#clearTimersOnRevoke();
        this.logger.warn('source_register_blocked_lifecycle', { reason: gate.reason });
      }
      return false;
    }
    // HF25：确认仅对所绑定的 Core 身份有效；观测已换代时不早返回。
    if (this.registered && this.registrationConfirmed
      && !coreIdentityConflicts(this._confirmedRegIdentity, this._observedCoreIdentity)) {
      return true;
    }
    if (this.registerPromise !== null) {
      if (this._registerRunGeneration === this._regGeneration) {
        return this.registerPromise;
      }
      // 旧代在途：保留新代意图，旧 Promise 有界收尾后链式新登记，
      // 不把旧代结果冒充新代成功。同一新代只建一条链（单飞）。
      this._pendingRegIntent = this._regGeneration;
      if (this._chainedRegisterPromise === null) {
        const chained = this.registerPromise.then(
          () => this.ensureRegistered(capabilities, versions),
          () => this.ensureRegistered(capabilities, versions));
        this._chainedRegisterPromise = chained;
        const clearChained = () => {
          if (this._chainedRegisterPromise === chained) {
            this._chainedRegisterPromise = null;
          }
        };
        chained.then(clearChained, clearChained);
      }
      return this._chainedRegisterPromise;
    }
    this.registrationConfirmed = false;
    let gen = this._regGeneration;
    const setReg = (state, reason = null, protocol = null) => {
      if (gen === this._regGeneration) this.#setRegistration(state, reason, protocol);
    };
    const stale = () => gen !== this._regGeneration;
    // HF25：run 自行读回新身份（health/state）且此前未被外部换代
    // 作废时，采纳新代继续本 run（HF24 冲突重协商语义）；外部
    // 探测已先换代则 stale，旧 run 不得采纳/覆盖新代。
    const noteRunIdentity = (observed, source) => {
      if (stale()) return false;
      if (observed !== null && this.#noteObservedCoreIdentity(observed, source)) {
        gen = this._regGeneration;
        this._registerRunGeneration = gen;
        entry.generation = gen;
      }
      return !stale();
    };
    const regKey = [
      this.state.dir ?? '', this.config.coreUrl ?? this.client.coreUrl ?? '',
      this.state.sourceId ?? '',
    ].join('\0');
    const rec = registrationRecord(regKey);
    let settleEntry;
    const entry = {
      id: randomUUID(),
      protocol: 'unknown',
      coreInstanceId: null,
      generation: gen,
      sent: false,
      promise: new Promise((resolve) => { settleEntry = resolve; }),
    };
    rec.waiters.add(entry);
    const baseBody = () => ({
      sourceId: this.state.sourceId,
      host: this.config.host,
      profile: this.config.profile,
      version: formatVersion(versions),
      // JSON 往返冻结 wire 形状：attempt 不可变且与实际发送一致。
      capabilities: JSON.parse(JSON.stringify(capabilities ?? {})),
    });
    const run = async () => {
      let outcome = { state: 'unknown', reason: 'registration_unknown' };
      try {
        // 请求构造错误有据未发送（not_sent），不进入协商/发送。
        let capsKey;
        try {
          capsKey = JSON.stringify([this.config.host, this.config.profile,
            formatVersion(versions), capabilities ?? {}]);
          baseBody();
        } catch {
          outcome = { state: 'not_sent', reason: 'registration_construction_failed' };
          setReg('not_sent', outcome.reason);
          return false;
        }
        let negotiated = await this.#negotiateRegistration();
        if (negotiated.fail) {
          outcome = negotiated.fail;
          setReg(outcome.state, outcome.reason,
            outcome.state === 'unknown' ? 'unknown' : null);
          return false;
        }
        // HF25：协商读回的身份与观测冲突即换代，本 run 作废，
        // 新代意图由收尾链/探测继续（不跨代发送）。
        if (!noteRunIdentity(
          negotiated.instanceId === null ? null
            : normalizeCoreIdentity({ instanceId: negotiated.instanceId }), 'health')) {
          outcome = { state: 'not_sent', reason: 'core_identity_changed' };
          return false;
        }
        entry.protocol = negotiated.protocol;
        entry.coreInstanceId = negotiated.instanceId;
        this.registrationProtocol = negotiated.protocol;

        if (negotiated.protocol === 'legacy') {
          // 同实例 ordered sender 在途却协商出 legacy：协议不一致，未知零发送。
          const flip = [...rec.senders].some((e) => e !== entry
            && e.protocol === 'ordered_v1'
            && negotiated.instanceId !== null
            && e.coreInstanceId === negotiated.instanceId);
          if (flip) {
            outcome = { state: 'unknown', reason: 'registration_protocol_inconsistent' };
            setReg('unknown', outcome.reason, 'unknown');
            return false;
          }
          // 等候同键 legacy 发送者明确结果（有界）；等待者互不阻塞。
          const waitBudgetMs = Math.min(15_000, Math.max(
            1000,
            (Number.isFinite(this.config.uploadTimeoutMs) ? this.config.uploadTimeoutMs : 2000) + 1000,
            (Number.isFinite(this.client.uploadTimeoutMs) ? this.client.uploadTimeoutMs : 0) + 1000,
          ));
          const deadline = Date.now() + waitBudgetMs;
          for (;;) {
            if (rec.unresolvedLegacy !== null) {
              outcome = { state: 'unknown', reason: 'legacy_registration_unknown' };
              setReg('unknown', outcome.reason, 'legacy');
              this.evidence?.record('source_register_prior_unknown', { sourceId: this.state.sourceId });
              this.logger.warn('source_register_prior_unknown', { reason: outcome.reason });
              return false;
            }
            const priors = [...rec.senders].filter((e) => e !== entry && e.protocol === 'legacy');
            if (priors.length === 0) break;
            const remain = deadline - Date.now();
            if (remain <= 0) {
              outcome = { state: 'not_sent', reason: 'prior_registration_unknown' };
              setReg('unknown', 'prior_registration_unknown', 'legacy');
              this.evidence?.record('source_register_prior_unknown', { sourceId: this.state.sourceId });
              this.logger.warn('source_register_prior_unknown', { waitBudgetMs });
              return false;
            }
            let timer = null;
            await Promise.race([
              Promise.allSettled(priors.map((e) => e.promise)),
              new Promise((resolve) => { timer = setTimeout(resolve, remain); }),
            ]);
            if (timer !== null) clearTimeout(timer);
            const gateReason = this.#registrationGateFail();
            if (gateReason !== null) {
              outcome = { state: 'not_sent', reason: gateReason };
              setReg('not_sent', gateReason, 'legacy');
              return false;
            }
          }
          const gateReason = this.#registrationGateFail();
          if (gateReason !== null) {
            outcome = { state: 'not_sent', reason: gateReason };
            setReg('not_sent', gateReason, 'legacy');
            return false;
          }
          const body = Object.freeze(baseBody());
          outcome = await this.#sendRegistrationAttempt(entry, rec, body, {
            exactRetries: 0,
            validateReceipt: (data) => (data !== null && typeof data === 'object'
              && data.sourceId !== undefined && data.sourceId !== this.state.sourceId
              ? 'registration_receipt_mismatch' : null),
          });
          if (!stale()) {
            this._registrationIdentity = {
              protocol: 'legacy', coreInstanceId: negotiated.instanceId,
            };
          }
          if (outcome.state === 'confirmed') {
            return this.#confirmRegistration(entry, rec, outcome.data, capabilities, versions, 'legacy',
              { instanceId: negotiated.instanceId });
          }
          if (outcome.state === 'unknown') {
            // 未决标记传后继：不自动释放、不重复 legacy 覆盖。
            rec.unresolvedLegacy = {
              entryId: entry.id, reason: outcome.reason,
              coreInstanceId: negotiated.instanceId,
            };
          }
          setReg(outcome.state, outcome.reason, 'legacy');
          this.logger.warn('source_register_failed', { code: outcome.reason });
          return false;
        }

        // ---- ordered_v1 ----
        let renegotiations = 0;
        let storedChecked = false;
        for (let round = 0; round < REG_MAX_CONFLICT_ROUNDS; round += 1) {
          const gateReason = this.#registrationGateFail();
          if (gateReason !== null) {
            outcome = { state: 'not_sent', reason: gateReason };
            setReg('not_sent', gateReason, 'ordered_v1');
            return false;
          }
          let stateData;
          try {
            if (typeof this.client.getSourceRegistrationState === 'function') {
              stateData = await this.client.getSourceRegistrationState(this.state.sourceId);
            } else if (typeof this.client.call === 'function') {
              stateData = await this.client.call('GET', '/v1/sources/registration-state', {
                query: { sourceId: this.state.sourceId },
              });
            } else {
              outcome = { state: 'unknown', reason: 'registration_state_unavailable' };
              setReg('unknown', outcome.reason, 'unknown');
              return false;
            }
          } catch (err) {
            const classified = classifyRegistrationError(err);
            outcome = classified.state === 'not_sent'
              ? classified
              : { state: classified.state === 'rejected' ? 'rejected' : 'unknown',
                reason: classified.reason };
            setReg(outcome.state, outcome.reason,
              outcome.state === 'unknown' ? 'unknown' : 'ordered_v1');
            return false;
          }
          const gateReason2 = this.#registrationGateFail();
          if (gateReason2 !== null) {
            outcome = { state: 'not_sent', reason: gateReason2 };
            setReg('not_sent', gateReason2, 'ordered_v1');
            return false;
          }
          const identity = validateRegistrationState(stateData, this.state.sourceId);
          if (identity === null) {
            outcome = { state: 'unknown', reason: 'registration_state_incomplete' };
            setReg('unknown', outcome.reason, 'unknown');
            return false;
          }
          // 身份在 health 与 state 之间变化：丢弃旧条件，重新协商。
          if (negotiated.instanceId !== null
            && identity.coreInstanceId !== negotiated.instanceId) {
            if (renegotiations >= REG_MAX_RENEGOTIATE) {
              outcome = { state: 'unknown', reason: 'registration_identity_unstable' };
              setReg('unknown', outcome.reason, 'unknown');
              return false;
            }
            renegotiations += 1;
            const again = await this.#negotiateRegistration();
            if (again.fail) {
              outcome = again.fail;
              setReg(outcome.state, outcome.reason,
                outcome.state === 'unknown' ? 'unknown' : null);
              return false;
            }
            negotiated = again;
            if (!noteRunIdentity(
              negotiated.instanceId === null ? null
                : normalizeCoreIdentity({ instanceId: negotiated.instanceId }), 'health')) {
              outcome = { state: 'not_sent', reason: 'core_identity_changed' };
              return false;
            }
            entry.protocol = negotiated.protocol;
            entry.coreInstanceId = negotiated.instanceId;
            this.registrationProtocol = negotiated.protocol;
            if (negotiated.protocol !== 'ordered_v1') {
              // 身份变化后明确协商为 legacy：旧 ordered 条件作废，
              // 但本轮不跨协议发送，下一轮 ensureRegistered 走 legacy。
              outcome = { state: 'unknown', reason: 'registration_identity_changed' };
              setReg('unknown', outcome.reason, 'unknown');
              return false;
            }
            round -= 1;
            continue;
          }
          // HF25：registration-state 身份与观测冲突即换代，旧条件
          // 作废、本 run 收尾，新代重新读 token 登记。
          if (!noteRunIdentity(normalizeCoreIdentity(identity), 'registration-state')) {
            outcome = { state: 'not_sent', reason: 'core_identity_changed' };
            return false;
          }
          entry.coreInstanceId = identity.coreInstanceId;
          this._registrationIdentity = { protocol: 'ordered_v1', ...identity };
          // ordered 协商成立即有 CAS 保护：legacy 未决标记可解除；
          // 身份已变的 ordered 未决/旧 attempt 一并作废。
          rec.unresolvedLegacy = null;
          if (rec.unresolvedOrdered !== null
            && rec.unresolvedOrdered.coreInstanceId !== identity.coreInstanceId) {
            rec.unresolvedOrdered = null;
          }
          if (this._pendingRegistrationAttempt !== null
            && this._pendingRegistrationAttempt.identity.coreInstanceId !== identity.coreInstanceId) {
            this._pendingRegistrationAttempt = null;
          }

          const validateOrderedReceipt = (attempt) => (data) => {
            if (data === null || typeof data !== 'object') return 'registration_receipt_mismatch';
            if (data.sourceId !== this.state.sourceId) return 'registration_receipt_mismatch';
            if (data.attemptId !== attempt.registration.attemptId) return 'registration_receipt_mismatch';
            if (!isTokenValue(data.registrationToken) || data.registrationToken === null) {
              return 'registration_receipt_mismatch';
            }
            if (data.coreInstanceId !== attempt.registration.expectedCoreInstanceId) {
              return 'registration_receipt_mismatch';
            }
            if (data.restoreEpoch !== attempt.registration.expectedRestoreEpoch) {
              return 'registration_receipt_mismatch';
            }
            if (data.dbId !== undefined && identity.dbId !== null && data.dbId !== identity.dbId) {
              return 'registration_receipt_mismatch';
            }
            return null;
          };

          // 上一轮 unknown 的同 attempt 先精确重试取得对应回执。
          if (!storedChecked && this._pendingRegistrationAttempt !== null) {
            storedChecked = true;
            const stored = this._pendingRegistrationAttempt;
            const storedOutcome = await this.#sendRegistrationAttempt(entry, rec, stored.body, {
              exactRetries: REG_MAX_UNKNOWN_RETRIES,
              validateReceipt: validateOrderedReceipt(stored.body),
            });
            if (storedOutcome.state === 'confirmed') {
              if (!stale()) this._pendingRegistrationAttempt = null;
              if (stored.capsKey === capsKey) {
                outcome = storedOutcome;
                return this.#confirmRegistration(
                  entry, rec, storedOutcome.data, capabilities, versions, 'ordered_v1',
                  stored.identity);
              }
              continue; // 旧 attempt 已确认但能力已变：读新 token 发新 attempt
            }
            if (storedOutcome.state === 'rejected' && storedOutcome.conflict) {
              if (!stale()) this._pendingRegistrationAttempt = null;
              continue; // 已被后继取代：读新 token 发新 attempt
            }
            if (storedOutcome.state === 'unknown' && stored.capsKey === capsKey) {
              outcome = storedOutcome;
              rec.unresolvedOrdered = {
                entryId: entry.id, reason: outcome.reason,
                coreInstanceId: identity.coreInstanceId,
              };
              setReg('unknown', outcome.reason, 'ordered_v1');
              return false;
            }
            if (storedOutcome.state === 'not_sent') {
              outcome = storedOutcome;
              setReg('not_sent', outcome.reason, 'ordered_v1');
              return false;
            }
            if (storedOutcome.state === 'rejected') {
              outcome = storedOutcome;
              if (!stale()) this._pendingRegistrationAttempt = null;
              setReg('rejected', outcome.reason, 'ordered_v1');
              return false;
            }
            // unknown 且能力已变：CAS 保证新 attempt 安全，继续新登记；
            // 旧 attempt 迟到将因 expectedToken 过期冲突。
            if (!stale()) this._pendingRegistrationAttempt = null;
          }

          const gateReason3 = this.#registrationGateFail();
          if (gateReason3 !== null) {
            outcome = { state: 'not_sent', reason: gateReason3 };
            setReg('not_sent', gateReason3, 'ordered_v1');
            return false;
          }
          const attemptBody = Object.freeze({
            ...baseBody(),
            registration: Object.freeze({
              v: 1,
              expectedCoreInstanceId: identity.coreInstanceId,
              expectedRestoreEpoch: identity.restoreEpoch,
              ...(identity.dbId !== null ? { expectedDbId: identity.dbId } : {}),
              expectedToken: identity.registrationToken,
              attemptId: randomUUID(),
            }),
          });
          outcome = await this.#sendRegistrationAttempt(entry, rec, attemptBody, {
            exactRetries: REG_MAX_UNKNOWN_RETRIES,
            validateReceipt: validateOrderedReceipt(attemptBody),
          });
          if (outcome.state === 'confirmed') {
            return this.#confirmRegistration(
              entry, rec, outcome.data, capabilities, versions, 'ordered_v1', identity);
          }
          if (outcome.state === 'rejected' && outcome.conflict) {
            continue; // 读最新 token，下一轮新 attempt（有界）
          }
          if (outcome.state === 'unknown') {
            if (!stale()) {
              this._pendingRegistrationAttempt = { body: attemptBody, identity, capsKey };
            }
            rec.unresolvedOrdered = {
              entryId: entry.id, reason: outcome.reason,
              coreInstanceId: identity.coreInstanceId,
            };
          }
          setReg(outcome.state, outcome.reason, 'ordered_v1');
          this.logger.warn('source_register_failed', { code: outcome.reason });
          return false;
        }
        outcome = { state: 'rejected', reason: 'registration_conflict_exhausted' };
        setReg('rejected', outcome.reason, 'ordered_v1');
        return false;
      } catch (err) {
        // 未预期异常保守 unknown（不能证明未提交时不假恢复）。
        outcome = { state: 'unknown', reason: err?.code ?? 'registration_unknown' };
        setReg('unknown', outcome.reason);
        this.logger.warn('source_register_failed', { code: outcome.reason });
        return false;
      } finally {
        if (outcome.state !== 'confirmed') this.#noteRegistrationFailure(gen);
        rec.waiters.delete(entry);
        rec.senders.delete(entry);
        settleEntry(outcome);
        cleanupRegistrationRecord(regKey, rec);
      }
    };
    this._registerRunGeneration = gen;
    this.registerPromise = run();
    const runPromise = this.registerPromise;
    const clearPromise = () => {
      // 旧 finally 只清自己持有的 Promise/代次，不误清新代。
      if (this.registerPromise === runPromise) {
        this.registerPromise = null;
        this._registerRunGeneration = null;
      }
      // 换代意图在旧 run 收尾后继续（同代失败走 backoff+探测）。
      if (this._pendingRegIntent !== null
        && this._pendingRegIntent === this._regGeneration
        && gen !== this._regGeneration) {
        this.#maybeRegisterForIntent();
      }
    };
    runPromise.then(clearPromise, clearPromise);
    return this.registerPromise;
  }

  /**
   * HF8-03 当轮证据有界取证：只等待指定 eventKey 的 ACK（优先调度），
   * 不要求全会话历史排空。调用方仍须在等待后复核 live turn 未变、
   * dbId/restoreEpoch 与映射一致；本方法不授予任何授权。
   * @returns {Promise<{acked:boolean,eventKey:string,eventId:number|null,reason?:string,pending:number,deferred:number,dbId:string|null,restoreEpoch:string|null}>}
   */
  async ensureTurnEvidenceAcked(conversationId, eventKey, { timeoutMs = 1500 } = {}) {
    if (!this.identityReady()) {
      const ident = this.state.coreIdentity ?? {};
      const gate = this.operationGate();
      return { acked: false, eventKey, eventId: null, reason: gate.ok ? 'state_identity_unavailable' : gate.reason, pending: 0, deferred: 0, dbId: ident.dbId ?? null, restoreEpoch: ident.restoreEpoch ?? null };
    }
    const deadline = Date.now() + Math.max(0, timeoutMs);
    const seq = seqOfEventKey(eventKey);
    for (;;) {
      const rec = this.sessions.get(conversationId);
      const ident = this.state.coreIdentity;
      const eventId = typeof this.state.eventIdFor === 'function'
        ? this.state.eventIdFor(conversationId, eventKey)
        : (this.state.latestHumanEventId(conversationId)?.eventKey === eventKey
          ? this.state.latestHumanEventId(conversationId).eventId : null);
      const pending = rec ? rec.queue.length : 0;
      const deferred = rec ? this.#deferredCount(rec) : 0;
      if (eventId !== null && this.state.syncStateValid(conversationId)) {
        return { acked: true, eventKey, eventId, pending, deferred, dbId: ident.dbId, restoreEpoch: ident.restoreEpoch };
      }
      if (seq !== null && this.state.hasConversation(conversationId)) {
        if (this.state.isSkipped(conversationId, seq)) {
          return { acked: false, eventKey, eventId: null, reason: 'skipped', pending, deferred, dbId: ident.dbId, restoreEpoch: ident.restoreEpoch };
        }
        if (this.state.isConflict(conversationId, seq)) {
          return { acked: false, eventKey, eventId: null, reason: 'conflict', pending, deferred, dbId: ident.dbId, restoreEpoch: ident.restoreEpoch };
        }
      }
      if (seq !== null && this.state.hasConversation(conversationId) && this.state.isAcked(conversationId, seq)) {
        // 已 ACK 但 eventId 映射已被有界窗口淘汰：诚实报告不可用，不等待、不猜 ID。
        return { acked: false, eventKey, eventId: null, reason: 'mapping_unavailable', pending, deferred, dbId: ident.dbId, restoreEpoch: ident.restoreEpoch };
      }
      if (rec === undefined) {
        return { acked: false, eventKey, eventId: null, reason: 'session_unknown', pending, deferred, dbId: ident.dbId, restoreEpoch: ident.restoreEpoch };
      }
      if (this.stopped && !this.draining) {
        return { acked: false, eventKey, eventId: null, reason: 'collector_stopped', pending, deferred, dbId: ident.dbId, restoreEpoch: ident.restoreEpoch };
      }
      if (Date.now() >= deadline) {
        return {
          acked: false, eventKey, eventId: null,
          reason: this.client.isBackedOff?.() ? 'core_unavailable' : 'timeout',
          pending, deferred, dbId: ident.dbId, restoreEpoch: ident.restoreEpoch,
        };
      }
      // HF23：等待期间失权则不再驱动 intake/flush 发新请求。
      if (!this.canStartOperation()) {
        const ident2 = this.state.coreIdentity ?? {};
        return { acked: false, eventKey, eventId: null, reason: this.operationGate().reason, pending, deferred, dbId: ident2.dbId ?? null, restoreEpoch: ident2.restoreEpoch ?? null };
      }
      // 提升为优先条目并驱动 intake/flush（不等待历史积压）。
      if (rec !== undefined && seq !== null) {
        const entry = rec.queue.find((e) => e.seq === seq);
        if (entry !== undefined && !entry.priority) { entry.priority = true; rec.priorityCount += 1; }
        else if (rec.prioritySeqs.has(seq)) { /* 已在优先取得名单 */ }
        else {
          for (const r of rec.deferredRanges) {
            if (seq >= r.from && seq <= r.to) r.priority = true;
          }
          if (rec.backfill !== null && indexOfSeq(rec.backfill.seqs, seq) >= rec.backfill.cursor
            && rec.prioritySeqs.size < 128) {
            rec.prioritySeqs.set(seq, this.currentTurnKey(conversationId));
          }
        }
        this.#pumpIntake(rec);
      }
      this.#scheduleFlush(0);
      void this.flush();
      const remain = deadline - Date.now();
      await new Promise((resolve) => {
        let set = this.ackWaiters.get(conversationId);
        if (set === undefined) { set = new Set(); this.ackWaiters.set(conversationId, set); }
        const done = () => { set.delete(done); resolve(); };
        set.add(done);
        setTimeout(done, Math.min(50, Math.max(1, remain)));
      });
    }
  }

  #notifyAckWaiters(conversationId) {
    const set = this.ackWaiters.get(conversationId);
    if (set === undefined) return;
    for (const resolve of [...set]) resolve();
  }

  /** A05：单条目有限退避（次数不设上限，延迟有界）。 */
  #entryBackoff(attempts) {
    const base = this.config.backoffMinMs ?? 500;
    const max = this.config.backoffMaxMs ?? 30_000;
    return Math.min(max, base * 2 ** Math.max(0, Math.min(attempts - 1, 6)));
  }

  #backoff = (failures) => {
    const base = this.config.backoffMinMs;
    const max = this.config.backoffMaxMs;
    const exp = base * 2 ** Math.max(0, Math.min(failures - 1, 6));
    return Math.min(max, exp);
  };

  /** 提交所有会话的待发批次。并发安全：同一时刻只有一个在途提交。 */
  /**
   * R13 Promise 所有权：inflightPromise 只由创建它的 flush 轮次以身份校验清理；
   * 重复 flush 加入同一在途 Promise（await 者等到真实本轮结束）并置 flushPending
   * 保证补一轮，绝不以已结束 Promise 覆盖在途引用。flush resolve 只表示本轮
   * 结束，不保证队列为空；队列排空语义见 stop()。
   */
  flush() {
    if (this.inflightPromise !== null) {
      this.flushPending = true;
      return this.inflightPromise;
    }
    if (this.stopped && !this.draining) return Promise.resolve();
    // HF23：失权后不开始新 flush 轮次（在途轮次如实加入等待）。
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return Promise.resolve(); }
    const pr = this.#flushInner();
    this.inflightPromise = pr;
    this.inflight = true;
    const clear = () => {
      if (this.inflightPromise === pr) {
        this.inflightPromise = null;
        this.inflight = false;
      }
    };
    pr.then(clear, clear);
    return pr;
  }

  async #flushInner() {
    if (!this.identityReady()) return; // HF15-02 暂停身份相关同步，普通聊天不受影响
    this.stats.flushes += 1;
    try {
      // A04：提交前核对身份（节流）；代次变化时立即停止使用旧代次状态并重新对账。
      await this.#probeIdentity('flush');
      // HF23：await 后复查，失权后不开始任何 batch。
      if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
      // HF8-03：有界时间片内轮转提交（当轮优先车道先行），
      // 切片到期让出事件循环并排下一轮，不长时间占用宿主消息循环。
      const sliceMs = Math.max(8, this.limits.intakeSliceMs);
      const deadline = Date.now() + sliceMs;
      for (;;) {
        if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); break; }
        let progress = false;
        let blocked = false;
        const recs = [...this.sessions.values()];
        // 优先车道：任一会话的当轮证据先于普通历史。
        for (const rec of recs) {
          if (!rec.queue.some((e) => e.priority && this.#entryDue(e))) continue;
          const r = await this.#flushConversation(rec);
          if (r === 'progress') progress = true;
          else if (r === 'blocked') blocked = true;
          if (Date.now() >= deadline) break;
        }
        if (Date.now() < deadline) {
          for (const rec of recs) {
            if (rec.queue.length === 0 && !this.#hasIntakeWork(rec)) continue;
            const r = await this.#flushConversation(rec);
            if (r === 'progress') progress = true;
            else if (r === 'blocked') blocked = true;
            if (Date.now() >= deadline) break;
          }
        }
        const workLeft = [...this.sessions.values()].some(
          (r) => r.queue.some((e) => this.#entryDue(e)) || this.#hasIntakeWork(r),
        );
        if (!progress || !workLeft) break;
        if (Date.now() >= deadline) {
          if (!this.draining) this.#scheduleFlush(0);
          break;
        }
        if (blocked && !progress) break;
      }
      if (this.canStartOperation()) this.state.scheduleSave?.();
    } catch (err) {
      // A19：未预期异常不得让队列永久停摆，也不做无退避热循环
      this.logger.warn('flush_error', { detail: String(err?.code ?? err?.message ?? 'unknown').slice(0, 120) });
      if (this.canStartOperation()) this.#scheduleFlush(Math.max(50, this.config.backoffMinMs ?? 500));
    } finally {
      // R13：flush 不得清理 stopPromise（所有权归 stop），inflightPromise 由
      // flush() 的身份校验清理；此处只做补唤醒与会话回收。
      this.#rearm();
      this.#reclaimDisposed();
    }
  }

  #entryDue(entry) {
    return entry.state !== 'retry_wait' || entry.nextRetryAtMs <= this.now();
  }

  /** A19/HF8-03：任何退出路径后，只要仍有工作，就必须保证存在后续唤醒（有界退避）。 */
  #rearm() {
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
    if (this.stopped || this.draining) return;
    let pending = this.flushPending === true;
    this.flushPending = false;
    let intakeWork = false;
    let unavailableDelay = null;
    for (const rec of this.sessions.values()) {
      if (rec.queue.length > 0) pending = true;
      if (this.#hasIntakeWork(rec)) intakeWork = true;
      if (rec.deferredUnavailable !== null && rec.deferredRanges.length > 0) {
        unavailableDelay = Math.max(0, rec.deferredUnavailable.retryAtMs - this.now());
      }
    }
    if (intakeWork) {
      // 队列有空位时立即分片补采；满队列时 intakeRound 无进展即停，
      // 由下一次 flush 排空后的 rearm 再唤醒（不热循环）。
      const anyCapacity = [...this.sessions.values()].some(
        (r) => r.queue.length < this.limits.queueMaxPerSession
          && r.queuedBytes < this.limits.queuePerSessionBytes,
      ) && this.queueBytesTotal < this.limits.queueGlobalBytes;
      if (anyCapacity) this.#scheduleIntake(0);
      else if (unavailableDelay !== null && unavailableDelay > 0) this.#scheduleIntake(unavailableDelay);
    }
    // 已有定时器（例如退避）时不覆盖，避免热循环
    if (pending && this.timer === null) this.#scheduleFlush(0);
  }

  /**
   * HF8-03/A20：checkpoint 只推进到连续已解决水位（ACK/跳过/冲突/本批），
   * 优先车道乱序提交不得越过未 ACK 缺口虚假推进；目标只前进不后退。
   * 已知游标为 opaque 形式时不提交 target，交由 Core 保持现状。
   */
  #applyCheckpointTarget(rec, batch, entries) {
    const base = batch.checkpointBase ?? null;
    const knownSeq = base === null ? null : seqOfEventKey(base);
    if (base !== null && knownSeq === null) {
      delete batch.checkpoint;
      return;
    }
    const conv = this.state.hasConversation(rec.id) ? this.state.conversation(rec.id) : null;
    let watermark = conv?.ackedUpTo ?? -1;
    const resolved = new Set(conv?.ackedExtra ?? []);
    if (conv !== null) {
      for (const k of Object.keys(conv.skipped ?? {})) resolved.add(Number(k));
      for (const k of Object.keys(conv.conflicts ?? {})) resolved.add(Number(k));
    }
    for (const e of entries) resolved.add(e.seq);
    while (resolved.has(watermark + 1)) watermark += 1;
    const target = Math.max(watermark, knownSeq ?? -1);
    if (target >= 0) batch.checkpoint = eventKeyOf(target);
    else delete batch.checkpoint;
  }

  /** 选批：优先车道 → 普通 seq 序；条数与字节双界；超大单条单独导入。 */
  #selectEntries(rec) {
    let pool;
    if (rec.priorityCount > 0) {
      pool = rec.queue.filter((e) => e.priority && this.#entryDue(e));
      if (pool.length === 0) pool = rec.queue.filter((e) => this.#entryDue(e));
    } else {
      pool = rec.queue;
    }
    if (pool.length === 0) return [];
    const entries = [];
    let bytes = 0;
    for (const entry of pool) {
      if (entries.length >= this.config.maxBatchEvents) break;
      if (!this.#entryDue(entry)) continue;
      const oversized = entry.raw.length > MAX_RAW_BYTES;
      if (oversized) {
        if (entries.length === 0) entries.push(entry);
        break;
      }
      if (entries.length > 0 && bytes + entry.bytes > this.limits.batchBytes) break;
      entries.push(entry);
      bytes += entry.bytes;
    }
    return entries;
  }

  /** @returns {Promise<'progress'|'blocked'|'empty'>} */
  async #flushConversation(rec) {
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return 'blocked'; }
    // 队列不足一批时才在 flush 内补采；否则由 intake 定时器独立分片推进，
    // 避免 flush 时间片被补采占满、提交吞吐减半。
    if (rec.queue.length < this.config.maxBatchEvents) this.#pumpIntake(rec);
    if (this.client.isBackedOff()) {
      const waitMs = Math.max(50, this.client.connection.nextRetryAtMs - this.now());
      this.logger.debug('flush_backed_off', { conversationId: rec.id, queued: rec.queue.length, waitMs });
      this.#scheduleFlush(waitMs);
      return rec.queue.length > 0 || this.#hasIntakeWork(rec) ? 'blocked' : 'empty';
    }
    const entries = this.#selectEntries(rec);
    if (entries.length === 0) {
      if (rec.queue.length > 0) {
        // 全部条目等待重试且未到期：按最早到期唤醒，不跳过、不丢弃、不热循环。
        const earliest = Math.min(...rec.queue.map((e) => e.nextRetryAtMs || Infinity));
        if (Number.isFinite(earliest)) this.#scheduleFlush(Math.max(10, earliest - this.now()));
        return 'blocked';
      }
      return this.#hasIntakeWork(rec) ? 'blocked' : 'empty';
    }
    // A05：提交前标记「已提交未确认」，重启后仍可如实报告并重新提交。
    for (const e of entries) e.state = 'inflight';
    this.state.markInflight(rec.id, entries.map((e) => e.seq));

    // 超大单事件走受控导入路径（§2.2 / §10.1 413 指引）。
    if (entries.length === 1 && entries[0].raw.length > MAX_RAW_BYTES) {
      await this.#submitImport(rec, entries[0]);
      return 'progress';
    }
    const normal = entries;

    const batchId = randomUUID();
    const mode = normal.some((e) => e.live) ? 'live' : 'backfill';
    const batch = {
      v: 1,
      sourceId: this.state.sourceId,
      conversationId: rec.id,
      batchId,
      events: normal.map((e) => e.envelope),
      mode,
    };
    const knownCheckpoint = this.state.conversation(rec.id).coreCheckpoint;
    if (knownCheckpoint === null) {
      const fetched = await this.#fetchCheckpoint(rec.id);
      if (fetched !== null) batch.checkpointBase = fetched;
    } else {
      batch.checkpointBase = knownCheckpoint;
    }
    // HF23：await checkpoint 后、真正发送 batch 前复查 gate；
    // 失权则条目回 pending（未发送，不造 ACK/不标重试失败）。
    if (!this.canStartOperation()) {
      for (const e of normal) e.state = 'pending';
      this.state.clearInflight(rec.id, normal.map((e) => e.seq));
      this.#clearTimersOnRevoke();
      return 'blocked';
    }
    this.#applyCheckpointTarget(rec, batch, normal);

    this.stats.batchesSubmitted += 1;
    let receipt;
    try {
      receipt = await this.client.postEvents(batch, { backoff: this.#backoff });
    } catch (err) {
      if (err instanceof CoreError && err.code === 'NOT_FOUND') {
        // sourceId 未登记：重新登记后重试一次。
        this.registered = false;
        const ok = await this.ensureRegistered(this.lastCapabilities ?? {}, this.lastVersions ?? {});
        if (ok && this.canStartOperation()) {
          try {
            receipt = await this.client.postEvents(batch, { backoff: this.#backoff });
          } catch (err2) {
            await this.#onBatchFailure(rec, normal, err2);
            return 'progress';
          }
        } else {
          await this.#onBatchFailure(rec, normal, err);
          return 'progress';
        }
      } else if (err instanceof CoreError && err.code === 'PAYLOAD_TOO_LARGE') {
        // HF8-03：413 拆批；单条仍过大则走受控导入，不连带丢邻事件。
        if (normal.length > 1) await this.#submitIndividually(rec, normal);
        else await this.#submitImport(rec, normal[0]);
        return 'progress';
      } else {
        await this.#onBatchFailure(rec, normal, err);
        return 'progress';
      }
    }

    if (receipt?.checkpointStatus === 'conflict' && this.canStartOperation()) {
      // 游标基线不符：重新读取 Core checkpoint 后重试一次，避免把游标回退。
      const fresh = await this.#fetchCheckpoint(rec.id);
      if (fresh !== null && fresh !== batch.checkpointBase) {
        batch.checkpointBase = fresh;
        // 换基线重试时按连续水位重算目标，绝不写回更小游标或越过缺口。
        this.#applyCheckpointTarget(rec, batch, normal);
        try {
          receipt = await this.client.postEvents(batch, { backoff: this.#backoff });
        } catch (err) {
          await this.#onBatchFailure(rec, normal, err);
          return 'progress';
        }
      }
    }

    await this.#applyReceipt(rec, normal, receipt, batchId);
    return 'progress';
  }

  async #submitIndividually(rec, entries) {
    for (const entry of entries) {
      // HF23：逐条发送前复查，失权后不开始下一条。
      if (!this.canStartOperation()) {
        entry.state = 'pending';
        this.state.clearInflight(rec.id, [entry.seq]);
        this.#clearTimersOnRevoke();
        return;
      }
      const batch = {
        v: 1,
        sourceId: this.state.sourceId,
        conversationId: rec.id,
        batchId: randomUUID(),
        events: [entry.envelope],
        mode: entry.live ? 'live' : 'backfill',
      };
      this.#applyCheckpointTarget(rec, batch, [entry]);
      const knownCheckpoint = this.state.conversation(rec.id).coreCheckpoint;
      if (knownCheckpoint !== null) batch.checkpointBase = knownCheckpoint;
      try {
        const receipt = await this.client.postEvents(batch, { backoff: this.#backoff });
        await this.#applyReceipt(rec, [entry], receipt, batch.batchId);
      } catch (err) {
        await this.#onBatchFailure(rec, [entry], err);
        return;
      }
    }
  }

  async #submitImport(rec, entry) {
    if (!this.canStartOperation()) {
      entry.state = 'pending';
      this.state.clearInflight(rec.id, [entry.seq]);
      this.#clearTimersOnRevoke();
      return;
    }
    const batchId = randomUUID();
    try {
      const receipt = await this.client.importEvent(
        { envelope: entry.envelope, raw: entry.raw, batchId },
        { backoff: this.#backoff, mode: entry.live ? 'live' : 'backfill' },
      );
      await this.#applyReceipt(rec, [entry], receipt, batchId);
    } catch (err) {
      await this.#onBatchFailure(rec, [entry], err);
    }
  }

  async #fetchCheckpoint(conversationId) {
    if (!this.canStartOperation()) return null;
    try {
      const data = await this.client.getCheckpoint(this.state.sourceId, conversationId, { backoff: this.#backoff });
      const cp = typeof data?.checkpoint === 'string' ? data.checkpoint : null;
      // 已发请求结果如实返回给调用方判定，但失权后不推进本地状态。
      if (this.canStartOperation()) this.state.setCoreCheckpoint(conversationId, cp);
      return cp;
    } catch {
      return null;
    }
  }

  #removeQueuedMany(rec, entries) {
    if (entries.length === 0) return;
    const drop = new Set(entries);
    rec.queue = rec.queue.filter((e) => !drop.has(e));
    for (const entry of entries) {
      rec.pendingSeqs.delete(entry.seq);
      if (entry.priority) rec.priorityCount = Math.max(0, rec.priorityCount - 1);
      if (typeof entry.countedBytes === 'number' && entry.countedBytes > 0) {
        rec.queuedBytes = Math.max(0, rec.queuedBytes - entry.countedBytes);
        this.queueBytesTotal = Math.max(0, this.queueBytesTotal - entry.countedBytes);
        entry.countedBytes = 0;
      }
    }
  }

  #removeQueued(rec, entry) {
    const idx = rec.queue.indexOf(entry);
    if (idx >= 0) rec.queue.splice(idx, 1);
    if (entry.priority) rec.priorityCount = Math.max(0, rec.priorityCount - 1);
    rec.pendingSeqs.delete(entry.seq);
    if (typeof entry.countedBytes === 'number' && entry.countedBytes > 0) {
      rec.queuedBytes = Math.max(0, rec.queuedBytes - entry.countedBytes);
      this.queueBytesTotal = Math.max(0, this.queueBytesTotal - entry.countedBytes);
      entry.countedBytes = 0;
    }
  }

  async #onBatchFailure(rec, entries, err) {
    // HF23：本地生命周期拒绝 = 未发送。条目回 pending 原样保留，
    // 不计失败/重试、不标 skipped/unprocessable、不排新 timer。
    if (isLifecycleError(err)) {
      for (const entry of entries) entry.state = 'pending';
      this.state.clearInflight(rec.id, entries.map((e) => e.seq));
      this.evidence?.record('batch_blocked_lifecycle', {
        conversationId: rec.id, events: entries.length, code: err.code, committed: false,
      });
      this.logger.warn('batch_blocked_lifecycle', { conversationId: rec.id, code: err.code });
      this.#notifyAckWaiters(rec.id);
      this.#clearTimersOnRevoke();
      return;
    }
    this.stats.batchesFailed += 1;
    const code = err?.code ?? 'unknown';
    // A06：鉴权错误（401）可能是临时的（Core 重启／凭据轮换），不得永久跳过造成数据丢失；
    // 但也不得热循环重试——按失败次数退避后继续重提，条目保留在队列中。
    const retryable = err?.retryable === true || code === 'UNAUTHORIZED';
    this.evidence?.record('batch_failed', {
      conversationId: rec.id,
      events: entries.length,
      code,
      status: err?.status ?? 0,
      retryable,
    });
    this.logger.warn('batch_failed', { conversationId: rec.id, events: entries.length, code, status: err?.status ?? 0 });
    if (!retryable && entries.length > 1 && (code === 'INVALID_INPUT' || code === 'API_VERSION_UNSUPPORTED')) {
      // 整批因输入校验失败：逐条重提，只把真正有问题的那条标记跳过，
      // 绝不连带丢弃同批的合法相邻事件（例如 reasoning-only 助手消息旁的 tool/call）。
      this.evidence?.record('batch_isolated', { conversationId: rec.id, events: entries.length, code });
      this.logger.warn('batch_isolated', { conversationId: rec.id, events: entries.length, code });
      await this.#submitIndividually(rec, entries);
      return;
    }
    if (!retryable) {
      // 明确且不可重试的业务拒绝：标记为「不可处理」（覆盖范围降为 partial），不无限重试。
      this.#removeQueuedMany(rec, entries);
      for (const entry of entries) {
        entry.state = 'unprocessable';
        this.state.markSkipped(rec.id, entry.seq, `rejected:${code}`);
      }
      this.state.clearInflight(rec.id, entries.map((e) => e.seq));
      this.state.scheduleSave?.();
      this.#notifyAckWaiters(rec.id);
      this.#scheduleIntake(0);
      return;
    }
    // A05：网络错误、临时鉴权错误、离线等一律进入「等待重试」——绝不永久跳过。
    let waitOverrideMs = null;
    if (code === 'UNAUTHORIZED') {
      this.authFailures = (this.authFailures ?? 0) + 1;
      waitOverrideMs = Math.min(30000, 1000 * 2 ** Math.min(this.authFailures - 1, 5));
    }
    this.#markRetryWait(rec, entries, `batch_failed:${code}`, waitOverrideMs);
  }

  /** A05：把条目转入「等待重试」并安排有限退避；不得标记为不可处理。 */
  #markRetryWait(rec, entries, reason, waitOverrideMs = null) {
    const now = this.now();
    let waitMs = 0;
    for (const entry of entries) {
      entry.attempts = (entry.attempts ?? 0) + 1;
      entry.state = 'retry_wait';
      entry.lastError = reason;
      const backoff = waitOverrideMs ?? this.#entryBackoff(entry.attempts);
      entry.nextRetryAtMs = now + backoff;
      waitMs = Math.max(waitMs, entry.nextRetryAtMs - now);
      this.state.markRetry(rec.id, entry.seq, { attempts: entry.attempts, lastError: reason, atMs: now });
    }
    this.state.clearInflight(rec.id, entries.map((e) => e.seq));
    this.state.scheduleSave?.();
    this.evidence?.record('retry_wait', {
      conversationId: rec.id,
      events: entries.length,
      reason,
      attempts: Math.max(...entries.map((e) => e.attempts ?? 1)),
      waitMs,
    });
    this.#notifyAckWaiters(rec.id);
    this.#scheduleFlush(Math.max(10, waitMs));
  }

  async #applyReceipt(rec, entries, receipt, expectedBatchId = null) {
    // U06：首次取得回执前必须先从 Core 核对身份；探测失败不得凭回执自举身份。
    if (this.state.coreIdentity.dbId === null || this.state.coreIdentity.restoreEpoch === null) {
      await this.#probeIdentity('receipt', { force: true });
    }
    // A05：回执缺项／未知状态／重复键／批次身份不匹配时不得视为成功。
    const invalid = validateReceipt(entries, receipt, expectedBatchId, this.state.coreIdentity);
    if (invalid !== null) {
      this.stats.batchesFailed += 1;
      this.evidence?.record('receipt_invalid', { conversationId: rec.id, events: entries.length, reason: invalid });
      this.logger.warn('receipt_invalid', { conversationId: rec.id, events: entries.length, reason: invalid });
      // A05：无效回执 = 响应不明确。绝不标记为不可处理、绝不当作已提交：
      // 条目回到「等待重试」，按有限退避重提，Core 侧幂等去重。
      // HF23：失权后不排重试，条目回 pending 如实保留。
      if (!this.canStartOperation()) {
        for (const e of entries) e.state = 'pending';
        this.state.clearInflight(rec.id, entries.map((e) => e.seq));
        this.#notifyAckWaiters(rec.id);
        this.#clearTimersOnRevoke();
        return;
      }
      this.#markRetryWait(rec, entries, `receipt_invalid:${invalid}`);
      return;
    }
    this.authFailures = 0;
    const committed = Array.isArray(receipt?.committed) ? receipt.committed : [];
    const byKey = new Map(committed.map((c) => [c.eventKey, c]));
    const items = [];
    for (const entry of entries) {
      const c = byKey.get(entry.envelope.eventKey);
      const status = c?.status ?? 'new';
      items.push({
        seq: entry.seq,
        status,
        eventId: c?.eventId ?? null,
        eventKey: entry.envelope.eventKey,
        human: entry.human === true,
      });
      entry.state = status === 'conflict' ? 'conflict' : 'acked';
      if (entry.human && entry.fingerprint !== null && status === 'new') {
        this.state.recordFingerprint(entry.fingerprint, rec.id, entry.seq);
      }
    }
    this.#removeQueuedMany(rec, entries);
    // A05：有效且身份匹配的回执才记为成功——清除在途与等待重试记录。
    this.state.clearInflight(rec.id, entries.map((e) => e.seq));
    this.state.clearRetry(rec.id, entries.map((e) => e.seq));
    this.state.applyReceipt(rec.id, items, {
      checkpoint: receipt?.checkpoint,
      checkpointStatus: receipt?.checkpointStatus,
      dbId: receipt?.dbId ?? null,
      restoreEpoch: receipt?.restoreEpoch ?? null,
    });
    // A04：宿主快照已重读，且已取得「同一身份与代次」下的有效回执 → 本会话同步状态重新归属当前代次。
    // 回执身份与重读时不一致（期间又发生恢复）时不得清除对账标记。
    const ident = this.state.coreIdentity;
    if (rec.reconciled === true && rec.reconciledDbId === ident.dbId && rec.reconciledEpoch === ident.restoreEpoch) {
      this.state.clearReconcile(rec.id);
    }
    // 已发请求的真实回执如实应用到本实例（不覆盖新 owner 文件，
    // 发布 fence 保证）；失权后不落盘调度、不对账、不排新工作。
    if (this.canStartOperation()) this.state.scheduleSave?.();
    this.evidence?.record('batch_committed', {
      conversationId: rec.id,
      events: entries.length,
      statuses: items.map((i) => i.status),
      checkpointStatus: receipt?.checkpointStatus ?? null,
      archiveCoverage: receipt?.archiveCoverage ?? null,
    });
    this.logger.info('batch_committed', {
      conversationId: rec.id,
      events: entries.length,
      checkpointStatus: receipt?.checkpointStatus ?? null,
      remaining: rec.queue.length,
    });
    this.#notifyAckWaiters(rec.id);
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
    // A04：回执携带的身份变化已在 applyReceipt 内统一对账；仍有待对账会话时补一次重读。
    if (this.state.hasPendingReconcile()) this.#runReconcile('receipt');
    // 队列释放后分片补采延后事件，并继续提交。
    this.#scheduleIntake(0);
    if (rec.queue.length > 0) this.#scheduleFlush(0);
  }

  /* ------------------------------ 生命周期 ------------------------------ */

  start(capabilities, versions) {
    this.lastCapabilities = capabilities;
    this.lastVersions = versions;
    // HF22/HF23：已被接管/终结的实例不可复活，须新实例重新
    // claim；普通 stop 后仍持有 owner 时 start 正常恢复。
    if (!this.canStartOperation()) {
      this.stopped = true;
      this.#clearTimersOnRevoke();
      this.logger.warn('collector_start_owner_revoked', { reason: this.operationGate().reason });
      return false;
    }
    // R13：stop 进行中时 start 串行到 stop settle 之后，不清 stopPromise、
    // 不与 stop 的 stopped=true 互相覆盖；迟到回执在此之前落盘。
    if (this.stopPromise !== null) {
      const again = () => this.start(capabilities, versions);
      this.stopPromise.then(again, again);
      return;
    }
    this.stopped = false;
    this.draining = false;
    this.drainAborted = false;
    // A04：启动即与 Core 核对身份与代次；不依赖下一条摄入回执。
    // live 授权不因 start 恢复（stop/abort 已清空，须新 live turn 建立）。
    void this.#probeIdentity('start', { force: true });
    this.#scheduleIntake(0);
    this.#scheduleFlush(this.config.batchIntervalMs);
    this.#armIdentityTimer();
  }

  /**
   * A04：周期身份探测——队列空闲（没有任何新消息）时也必须能发现恢复代次变化，
   * 否则「恢复后、下一次有效摄入回执到达之前」会一直使用旧代次状态。
   */
  #armIdentityTimer() {
    if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
    if (this.stopped) return;
    if (this.identityTimer !== null) return;
    const intervalMs = Number.isInteger(this.config.identityProbeIntervalMs) ? this.config.identityProbeIntervalMs : 5000;
    const timer = setTimeout(() => {
      this.identityTimer = null;
      // HF23：失权后不 probe、不再排周期 timer。
      if (!this.canStartOperation()) { this.#clearTimersOnRevoke(); return; }
      void this.#probeIdentity('periodic');
      this.#armIdentityTimer();
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    this.identityTimer = timer;
  }

  /** 队列+延后中尚未 ACK 的事件数（用于卸载/退出时的如实报告）。 */
  pendingCount() {
    let n = 0;
    for (const rec of this.sessions.values()) n += rec.queue.length + this.#deferredCount(rec);
    return n;
  }

  /**
   * 同步中止：清定时器、清 live 授权、安排状态异步落盘。不提交、不阻塞。
   * 未 ACK 的事件不会标记为已 ACK，恢复时由 session 快照补采重新提交；
   * 进程立即退出时最后一次状态写可能未完成——不得承诺已安全落盘，
   * 恢复靠宿主快照 + Core eventKey 幂等重新确认。
   */
  abort(reason = 'abort') {
    if (this.identityTimer !== null) {
      clearTimeout(this.identityTimer);
      this.identityTimer = null;
    }
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.intakeTimer !== null) {
      clearTimeout(this.intakeTimer);
      this.intakeTimer = null;
    }
    // R13：drain 进行中 abort 通知 stop 循环以 aborted 退出，不再驱动新 flush。
    if (this.draining) this.drainAborted = true;
    this.stopped = true;
    for (const rec of this.sessions.values()) {
      rec.live.human = null;
      rec.live.openTurn = null;
    }
    const pending = this.pendingCount();
    this.state.scheduleSave?.();
    this.evidence?.record('collector_abort', { reason, pending });
    this.logger.warn('collector_abort', { reason, pending });
    return pending;
  }

  /**
   * 卸载清理：有界时间内尽力排空队列+延后补采并落盘状态，
   * 不关闭 Core、不阻塞宿主。超时或失败时保留队列与 ACK 进度，
   * 未 ACK 事件在恢复时由快照补采。
   *
   * R13 语义：pending=返回时刻未 ACK 条目数（queue+deferred 快照）；
   * inFlight=返回时刻是否有 flush 轮次在途，与 pending 正交；
   * drained=true 当且仅当 pending===0 && inFlight===false && 状态已落盘
   * && reason==='drained'，未完成排空绝不报告成功。
   * reason: drained|drain_timeout|pending_after_drain|state_flush_timeout|
   * drain_error:<code>|aborted。进行中重复 stop 加入同一 Promise；完成后可再次
   * stop 重新 drain（结果不缓存）。迟到回执允许落 ACK+异步落盘（幂等），
   * 但不排定时器、不清任何 Promise 字段、不改 stopped。
   * @param {{drainTimeoutMs?: number}} [opts]
   */
  stop({ drainTimeoutMs = 2000 } = {}) {
    if (this.stopPromise !== null) return this.stopPromise;
    const pr = this.#stopInner(drainTimeoutMs);
    this.stopPromise = pr;
    const clear = () => { if (this.stopPromise === pr) this.stopPromise = null; };
    pr.then(clear, clear);
    return pr;
  }

  async #stopInner(drainTimeoutMs) {
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
    if (this.intakeTimer !== null) { clearTimeout(this.intakeTimer); this.intakeTimer = null; }
    if (this.identityTimer !== null) { clearTimeout(this.identityTimer); this.identityTimer = null; }
    const pendingBefore = this.pendingCount();
    this.state.scheduleSave?.();
    let drained = false; let reason = 'drained';
    const deadline = Date.now() + Math.max(0, drainTimeoutMs);
    const raceTimeout = async (promise, ms) => {
      let timer = null;
      const timeout = new Promise((r) => { timer = setTimeout(() => r('timeout'), Math.max(0, ms)); });
      try {
        return await Promise.race([promise.then(() => 'ok', () => 'err'), timeout]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    };
    // draining 期间 flush/intake 只由本循环驱动；#acceptArchive/#scheduleFlush/
    // #scheduleIntake/#rearm 均已关闭，pending 目标不移动。每轮等待真实在途
    // Promise 或定时器，绝不微任务自旋。
    this.draining = true;
    this.drainAborted = false;
    try {
      while (true) {
        if (this.drainAborted) { reason = 'aborted'; break; }
        // HF23 A09：失权后有界收尾，不假报 drained/写成功，
        // pending 原样保留；已在途请求由其真实结果决定。
        if (!this.canStartOperation() && this.inflightPromise === null) {
          reason = this.operationGate().reason;
          break;
        }
        const cur = this.inflightPromise;
        if (cur !== null) {
          const remain = deadline - Date.now();
          if (remain <= 0) { reason = 'drain_timeout'; break; }
          if ((await raceTimeout(cur, remain)) === 'timeout') { reason = 'drain_timeout'; break; }
          continue;
        }
        if (this.pendingCount() === 0) { drained = true; break; }
        if (Date.now() >= deadline) { reason = 'drain_timeout'; break; }
        // 分片推进补采游标/延后恢复（draining 下直接驱动，不经定时器）。
        let intakeProgress = false;
        for (const rec of this.sessions.values()) {
          if (this.#hasIntakeWork(rec) && this.#pumpIntake(rec)) intakeProgress = true;
        }
        if (this.pendingCount() === 0 && this.inflightPromise === null) { drained = true; break; }
        const before = this.pendingCount();
        if ((await raceTimeout(this.flush(), deadline - Date.now())) === 'timeout') {
          reason = 'drain_timeout'; break;
        }
        if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
        if (this.intakeTimer !== null) { clearTimeout(this.intakeTimer); this.intakeTimer = null; }
        if (this.pendingCount() === 0 && this.inflightPromise === null) { drained = true; break; }
        if (!intakeProgress && this.pendingCount() >= before && this.inflightPromise === null) {
          // backed-off / retry_wait 未到期 / 延后不可读：有界等待后复查，不自旋。
          if (this.client.isBackedOff && this.client.isBackedOff()) { reason = 'pending_after_drain'; break; }
          if (Date.now() >= deadline) { reason = 'pending_after_drain'; break; }
          await new Promise((r) => setTimeout(r, Math.min(50, Math.max(0, deadline - Date.now()))));
          if (this.client.isBackedOff && this.client.isBackedOff()) { reason = 'pending_after_drain'; break; }
        }
      }
    } catch (err) { reason = `drain_error:${err?.code ?? 'unknown'}`; drained = false; }
    finally {
      this.draining = false;
      this.stopped = true;
      if (this.timer !== null) { clearTimeout(this.timer); this.timer = null; }
      if (this.intakeTimer !== null) { clearTimeout(this.intakeTimer); this.intakeTimer = null; }
      for (const rec of this.sessions.values()) {
        rec.live.human = null;
        rec.live.openTurn = null;
      }
    }
    const pending = this.pendingCount();
    const inFlight = this.inflightPromise !== null;
    if (drained && (pending !== 0 || inFlight)) drained = false;
    if (!drained && reason === 'drained') reason = 'pending_after_drain';
    // stop/drain 拥有状态落盘确认：有界等待异步 writer，不同步阻塞宿主。
    let stateFlushed = true;
    let stateFlushReason = null;
    if (typeof this.state.flush === 'function') {
      const flushed = await this.state.flush({ timeoutMs: Math.max(100, drainTimeoutMs) });
      stateFlushed = flushed.flushed === true;
      // HF22：保留外层 reason 合同，子原因如实区分 checkpoint I/O
      // 失败 / 等待超时 / 所有权已失（不把 checkpoint_failed 混成超时）。
      stateFlushReason = flushed.reason ?? null;
      if (!stateFlushed && drained) {
        drained = false;
        reason = stateFlushReason === 'state_owner_revoked'
          ? 'state_owner_revoked' : 'state_flush_timeout';
      }
      if (!this.canStartOperation() && pending > 0
        && (reason === 'pending_after_drain' || reason === 'drain_timeout')) {
        reason = this.operationGate().reason;
      }
    } else {
      stateFlushed = this.state.save() === true;
    }
    this.evidence?.record('collector_stop', { pendingBefore, pending, drained, reason, drainTimeoutMs, inFlight, stateFlushed, stateFlushReason });
    if (!drained) this.logger.warn('collector_stop_incomplete', { pendingBefore, pending, reason, inFlight, stateFlushed, stateFlushReason });
    else this.logger.info('collector_stop', { pendingBefore, pending });
    return { pendingBefore, pending, drained, reason, inFlight, stateFlushed, stateFlushReason };
  }

  status() {
    const perSession = [];
    for (const [id, rec] of this.sessions) {
      const deferred = this.#deferredCount(rec);
      perSession.push({
        conversationId: id,
        queued: rec.queue.length,
        queuedBytes: rec.queuedBytes,
        // A05：五态如实报告——待提交 / 已提交未确认 / 等待重试（已确认与不可处理在持久状态里）
        pending: rec.queue.filter((e) => e.state === 'pending').length,
        inflight: rec.queue.filter((e) => e.state === 'inflight').length,
        retryWait: rec.queue.filter((e) => e.state === 'retry_wait').length,
        deferred,
        deferredRanges: rec.deferredRanges.length,
        backfillRemaining: rec.backfill === null ? 0 : Math.max(0, rec.backfill.events.length - rec.backfill.cursor),
        /** HF8-03：延后不可读/边界未知时 partial 诚实，不冒充完整。 */
        partial: deferred > 0 || rec.deferredUnavailable !== null,
        deferredUnavailable: rec.deferredUnavailable === null ? null : { ...rec.deferredUnavailable },
        maxAttempts: rec.queue.reduce((m, e) => Math.max(m, e.attempts ?? 0), 0),
        currentTurn: rec.live.lastTurn,
        liveTurn: rec.live.openTurn,
        disposed: rec.disposed,
        boundary: rec.boundary,
        coverage: this.state.coverageReport(id),
      });
    }
    return {
      stats: { ...this.stats },
      registered: this.registered,
      // HF23 生命周期诊断（本地判定）。
      operationGate: this.operationGate(),
      identityReady: this.identityReady(),
      registrationUnknown: this.registrationUnknown,
      // HF24 §3.2.8 最少诊断（umcm_status 经 collector 透传）。
      registrationProtocol: this.registrationProtocol,
      registrationState: this.registrationState,
      registrationReason: this.registrationReason,
      registrationConfirmed: this.registrationConfirmed === true && this.registered === true,
      // HF25 最少身份诊断：确认所绑身份与当前观测对照（无凭据）。
      coreInstanceId: this.coreInstanceId,
      registrationGeneration: this._regGeneration,
      registrationIdentity: this._confirmedRegIdentity === null ? null : {
        instanceId: this._confirmedRegIdentity.instanceId,
        dbId: this._confirmedRegIdentity.dbId,
        restoreEpoch: this._confirmedRegIdentity.restoreEpoch,
        protocol: this._confirmedRegIdentity.protocol,
      },
      observedCoreIdentity: this._observedCoreIdentity === null ? null
        : { ...this._observedCoreIdentity },
      sessionApi: { ...this.sessionApi },
      sessions: perSession,
      reclaimedSessions: [...this.reclaimed],
      queueBytes: this.queueBytesTotal,
      queuePeakBytes: this.queuePeakBytes,
      queueBudgets: { ...this.limits },
      stateWrites: this.state.stats ? { ...this.state.stats } : null,
    };
  }
}
