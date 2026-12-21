/**
 * S4 C02：宿主真实用量观察与映射（只采集可核实的公开数据）。
 *
 * 严格边界（§7.3 与任务书第 5 节）：
 *   - 默认不采集（usageEventTypes 为空）；未配置可核实字段路径时一律不写账本；
 *   - attemptKey 必须来自可验证的物理尝试标识；取不到时登记 aggregate/@aggregate，
 *     绝不默认假造 attempt=1；
 *   - 没有 revision 证据时不摄入（避免把 start/final 累计相加或互相覆盖错乱）；
 *   - 未知 token 保持 null，绝不写 0；
 *   - 不实现任何经济型主动压缩；
 *   - 只写 Core 的 /v1/usage，不触碰 S2 提取账本（category 不得为 extraction）。
 */

import { operationGateOf, isLifecycleError } from './core-client.js';

const MAX_PENDING = 64;

function getPath(obj, path) {
  if (typeof path !== 'string' || path.length === 0) return undefined;
  let cur = obj;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[part];
  }
  return cur;
}

function intOrNull(v) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return null;
  return v;
}

/**
 * 把一个宿主事件映射为 /v1/usage 请求体；无法可靠映射时返回 { skip: reason }。
 * 纯函数，便于测试。
 */
export function mapUsageEvent(event, config) {
  const paths = config.usagePaths;
  const type = typeof event?.type === 'string' ? event.type : 'unknown';
  if (!config.usageEventTypes.includes(type)) return { skip: 'type_not_configured' };

  const requestKey = getPath(event, paths.requestKey);
  if (typeof requestKey !== 'string' || requestKey.length === 0) return { skip: 'no_request_key' };

  const rawAttempt = getPath(event, paths.attemptKey);
  const hasAttempt = typeof rawAttempt === 'string' && rawAttempt.length > 0;
  // 物理尝试标识缺失：只登记逻辑请求汇总，不假造底层尝试。
  const granularity = hasAttempt ? 'attempt' : 'aggregate';
  const attemptKey = hasAttempt ? rawAttempt : '@aggregate';

  const revision = intOrNull(getPath(event, paths.revision));
  if (revision === null || revision < 1) return { skip: 'no_revision_evidence' };

  const uncachedIn = intOrNull(getPath(event, paths.uncachedIn));
  const cachedIn = intOrNull(getPath(event, paths.cachedIn));
  const cacheWrite = intOrNull(getPath(event, paths.cacheWrite));
  const outTokens = intOrNull(getPath(event, paths.outTokens));

  const finalFlag = paths.final === null ? undefined : getPath(event, paths.final);
  const anyToken = uncachedIn !== null || cachedIn !== null || cacheWrite !== null || outTokens !== null;
  let status;
  if (finalFlag === true) status = 'final';
  else if (anyToken) status = 'partial';
  else status = 'unknown';

  return {
    body: {
      sourceId: undefined, // 由调用方填入适配器 sourceId
      requestKey,
      attemptKey,
      granularity,
      revision,
      category: config.usageCategory,
      rawUsage: { nativeType: type, seq: typeof event?.seq === 'number' ? event.seq : null },
      normalized: {
        uncachedIn,
        cachedIn,
        cacheWrite,
        outTokens,
        fieldSemantics: config.usageFieldSemantics,
        // 重叠关系未经核实即不声明，Core 不会据此把 cache_write 计入总输入。
        cacheWriteOverlaps: null,
      },
      status,
    },
  };
}

export class UsageObserver {
  /**
   * @param {object} opts
   * @param {object} opts.config
   * @param {string} opts.sourceId
   * @param {object} opts.client CoreClient
   * @param {object} [opts.logger]
   * @param {object} [opts.evidence]
   * @param {() => number} [opts.now]
   * @param {Function|object} [opts.operationGuard] HF23 与 index/
   *   CoreClient/Collector/tools 共用的同一生命周期 guard；
   *   也可传 state。缺省无运行态约束（旧独立构造保持原行为），
   *   实际 index 必须传入，POST /v1/usage 纳入同一 gate。
   * @param {object} [opts.state] operationGuard 的别名来源
   */
  constructor({ config, sourceId, client, logger = null, evidence = null, now = () => Date.now(), operationGuard = null, state = null }) {
    this.operationGuard = operationGuard ?? state ?? null;
    this.config = config;
    this.sourceId = sourceId;
    this.client = client;
    this.logger = logger;
    this.evidence = evidence;
    this.now = now;
    this.stats = { eventsSeen: 0, mapped: 0, skipped: 0, submitted: 0, failed: 0, dropped: 0, restored: 0 };
    this.skipReasons = new Map();
    this.pending = [];
    this.inflight = false;
  }

  /** HF23 生命周期 gate（实时判定）。 */
  operationGate() {
    return operationGateOf(this.operationGuard);
  }

  get enabled() {
    return this.config.usageEventTypes.length > 0 && this.config.usagePaths.requestKey !== null;
  }

  observe(event) {
    this.stats.eventsSeen += 1;
    // HF23：失权/finalize 后不排队、不发送新用量。
    const gate = this.operationGate();
    if (!gate.ok) {
      this.#skip(gate.reason);
      return;
    }
    if (typeof this.sourceId !== 'string' || this.sourceId.length === 0) {
      // HF15-02 持久身份不可用：用量是需身份写，不排队不发送。
      this.#skip('state_identity_unavailable');
      return;
    }
    if (!this.enabled) {
      this.#skip('not_configured');
      return;
    }
    const mapped = mapUsageEvent(event, this.config);
    if (mapped.skip !== undefined) {
      this.#skip(mapped.skip);
      return;
    }
    this.stats.mapped += 1;
    const body = { ...mapped.body, sourceId: this.sourceId };
    this.pending.push(body);
    // A19：超限丢弃必须如实计数并留痕，不得静默丢旧项
    while (this.pending.length > MAX_PENDING) {
      const dropped = this.pending.shift();
      this.stats.dropped += 1;
      this.evidence?.record('usage_dropped', { requestKey: dropped?.requestKey ?? null, attemptKey: dropped?.attemptKey ?? null });
      this.logger?.warn('usage_dropped', { reason: 'queue_overflow' });
    }
    void this.flush();
  }

  #skip(reason) {
    this.stats.skipped += 1;
    this.skipReasons.set(reason, (this.skipReasons.get(reason) ?? 0) + 1);
  }

  /** 提交待发用量；失败只记录，不阻塞宿主、不重试风暴。 */
  async flush() {
    if (typeof this.sourceId !== 'string' || this.sourceId.length === 0) return;
    if (this.inflight || this.pending.length === 0) return;
    // HF23：最终终止/失权后不启动新 usage flush/重试；pending
    // 原样保留如实报告，不静默丢弃、不冒充已提交。
    if (!this.operationGate().ok) return;
    this.inflight = true;
    try {
      while (this.pending.length > 0) {
        // 每条发送前复查（await 后续条目前回到 gate）。
        if (!this.operationGate().ok) break;
        const body = this.pending.shift();
        try {
          const receipt = await this.client.call('POST', '/v1/usage', { body });
          this.stats.submitted += 1;
          this.evidence?.record('usage_submitted', {
            requestKey: body.requestKey,
            attemptKey: body.attemptKey,
            granularity: body.granularity,
            revision: body.revision,
            status: body.status,
            result: receipt?.result ?? null,
          });
        } catch (err) {
          if (isLifecycleError(err)) {
            // 本地拒绝未发送：放回队首保留，不计网络失败、不重试风暴。
            this.pending.unshift(body);
            this.stats.restored += 1;
            this.logger?.warn('usage_submit_blocked_lifecycle', { code: err.code });
            break;
          }
          this.stats.failed += 1;
          this.logger?.warn('usage_submit_failed', { code: err?.code ?? 'unknown' });
          // A19：提交失败必须把条目放回队首等待后续重试，不得静默丢失；
          // 同时立即停止本次排空，避免失败风暴。
          this.pending.unshift(body);
          this.stats.restored += 1;
          break;
        }
      }
    } finally {
      this.inflight = false;
    }
  }

  snapshot() {
    return {
      enabled: this.enabled,
      capability: this.enabled ? 'unverified' : 'unsupported',
      configuredTypes: [...this.config.usageEventTypes],
      fieldSemantics: this.config.usageFieldSemantics,
      stats: { ...this.stats },
      operationGate: this.operationGate(),
      skipReasons: Object.fromEntries(this.skipReasons),
      pending: this.pending.length,
      fabricatedAttemptKeys: 0,
    };
  }
}
