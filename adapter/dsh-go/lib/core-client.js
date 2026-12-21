/**
 * Core HTTP 客户端（§10）。
 *
 * - 只访问 127.0.0.1 / localhost（由 config 校验保证）。
 * - 全部请求带 `Authorization: Bearer <adapterToken>`；凭据不出现在任何返回值、日志或错误消息中。
 * - 每次请求都有有界超时；Core 不可用时快速失败，绝不阻塞宿主原生聊天（§9.2 / A04）。
 * - 连接状态（connected / offline / unauthorized / unknown）由本类维护，供状态查询与退避使用。
 */

export class CoreError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {{status?:number, retryable?:boolean, coreCode?:string|null}} [info]
   */
  constructor(code, message, info = {}) {
    super(message);
    this.name = 'CoreError';
    this.code = code;
    this.status = info.status ?? 0;
    this.retryable = info.retryable ?? false;
    this.coreCode = info.coreCode ?? null;
  }
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/**
 * HF23 R01 实例生命周期 gate 的统一归一化（collector/tools/index/
 * UsageObserver/CoreClient 共用同一判定，不复制过期布尔状态）。
 * 约定形状：state.operationGate() → {ok:true} |
 * {ok:false, reason:'state_owner_revoked'|'state_finalized'}；
 * state.canStartOperation() → boolean。防御性兼容旧形状：
 * identityGate() 的 {allowed,reason}（仅生命周期原因阻断，身份/
 * 同步原因由各自既有 gate 处理）、isStateOwner()、ownershipStatus，
 * 以及直接传入的 guard 函数。无任何生命周期方法的旧 mock/独立
 * transport 构造视为无运行态约束（合法通用调用保持原 API）。
 * guard 抛错一律 fail-closed（不发送），不冒充网络错误。
 */
export const LIFECYCLE_REASONS = Object.freeze(['state_owner_revoked', 'state_finalized']);

function normalizeGateResult(result) {
  if (result === true) return { ok: true };
  if (result === false) return { ok: false, reason: 'state_owner_revoked' };
  if (result !== null && typeof result === 'object') {
    if (result.ok === true || result.allowed === true) return { ok: true };
    if (result.ok === false || result.allowed === false) {
      const reason = typeof result.reason === 'string' && result.reason.length > 0
        ? result.reason : 'state_owner_revoked';
      return { ok: false, reason };
    }
  }
  return { ok: true };
}

export function operationGateOf(source) {
  try {
    if (source === null || source === undefined) return { ok: true };
    if (typeof source === 'function') return normalizeGateResult(source());
    if (typeof source.operationGate === 'function') {
      return normalizeGateResult(source.operationGate());
    }
    if (typeof source.canStartOperation === 'function') {
      if (source.canStartOperation() === true) return { ok: true };
      // 区分 finalized / revoked 仅作如实报告，阻断语义相同。
      let reason = 'state_owner_revoked';
      if (typeof source.identityGate === 'function') {
        const g = source.identityGate();
        if (g?.reason === 'state_finalized') reason = 'state_finalized';
      } else if (source.ownershipStatus === 'finalized') {
        reason = 'state_finalized';
      }
      return { ok: false, reason };
    }
    if (typeof source.isStateOwner === 'function') {
      return source.isStateOwner() === true
        ? { ok: true } : { ok: false, reason: 'state_owner_revoked' };
    }
    if (typeof source.identityGate === 'function') {
      const g = source.identityGate();
      if (g !== null && typeof g === 'object' && g.allowed === false
        && LIFECYCLE_REASONS.includes(g.reason)) {
        return { ok: false, reason: g.reason };
      }
      return { ok: true };
    }
    return { ok: true };
  } catch {
    return { ok: false, reason: 'state_owner_revoked' };
  }
}

/**
 * 本地生命周期拒绝：请求未发送（committed:false）、terminal、
 * 非 retryable、不计网络 backoff。不得伪装为掉线/401/500。
 */
export function lifecycleRejection(reason = 'state_owner_revoked') {
  const code = LIFECYCLE_REASONS.includes(reason) ? reason : 'state_owner_revoked';
  const err = new CoreError(
    code,
    code === 'state_finalized'
      ? '适配器实例已最终终止，本次请求未发送（零写入）'
      : '适配器实例已失去状态目录所有权，本次请求未发送（零写入）',
    { status: 0, retryable: false },
  );
  err.committed = false;
  err.terminal = true;
  err.lifecycle = true;
  err.notSent = true;
  err.sent = false; // HF24 真实发送边界：未调用 fetch
  return err;
}

export function isLifecycleError(err) {
  return err !== null && typeof err === 'object'
    && LIFECYCLE_REASONS.includes(err.code)
    && (err.lifecycle === true || err.committed === false);
}

/**
 * HF11-04 同响应证明（兼容 HTTP 响应头，命名与 Core http.ts 一致）：
 * - `x-umcm-instance-id`：产生本响应的 Core 运行实例 ID；
 * - `x-umcm-caller-gate: related-maintenance-v1`：本响应 relatedMaintenance
 *   已经服务端 caller scope gate 过滤（recall/search/capabilities）；
 * - `x-umcm-linked-gate: linked-current-v1`：本响应实际走了 linked_current
 *   目标取证校验路径（evidence/capabilities 宣告）；
 * - `x-umcm-scoped-governance: scoped-governance-v1`（HF15-01）：本响应
 *   实际走了统一治理门禁+授权投影（deriveGovernance/scope-access）。
 *   capabilities 宣告不是业务授权证明；只有本次响应 proof + instance
 *   一致才可向模型暴露治理结果。
 * marker 只由服务端在实际完成相关校验的路径产生，不代表 caller 对任何
 * scope 自动有授权；旧 Core 无此头 = 无当前响应 proof。proof 必须取自
 * 本次调用的响应（per-call metadata），严禁用全局 last header 冒充。
 */
export const PROOF_HEADERS = Object.freeze({
  instanceId: 'x-umcm-instance-id',
  callerGate: 'x-umcm-caller-gate',
  linkedGate: 'x-umcm-linked-gate',
  scopedGovernance: 'x-umcm-scoped-governance',
  // HF16-02：本响应实际由版本化治理写入口处理（旧 Core 无此头）。
  governanceWrite: 'x-umcm-governance-write',
});
export const CALLER_GATE_MARKER = 'related-maintenance-v1';
export const LINKED_GATE_MARKER = 'linked-current-v1';
export const SCOPED_GOVERNANCE_MARKER = 'scoped-governance-v1';
export const GOVERNANCE_WRITE_MARKER = 'governance-write-v1';
/** HF16-02 版本化治理写入口（旧 Core 不识此路径，404 零业务写）。 */
export const GOVERNANCE_WRITE_PATH = '/v1/memory/governance-write/v1';

/** 从单个响应提取 proof metadata；无头/非法值一律 null（未知不冒充）。 */
function responseMetaOf(res) {
  const get = (name) => {
    try {
      const v = res?.headers?.get?.(name);
      return typeof v === 'string' && v.length > 0 && v.length <= 512 ? v : null;
    } catch {
      return null;
    }
  };
  return {
    status: typeof res?.status === 'number' ? res.status : 0,
    instanceId: get(PROOF_HEADERS.instanceId),
    callerGate: get(PROOF_HEADERS.callerGate),
    linkedGate: get(PROOF_HEADERS.linkedGate),
    scopedGovernance: get(PROOF_HEADERS.scopedGovernance),
    governanceWrite: get(PROOF_HEADERS.governanceWrite),
  };
}

export class CoreClient {
  /**
   * HF23 R01：实例绑定的 operation guard（私有字段，构造后不可经
   * 任何 request/call/register 等 options 清除或替换）。index 实际
   * 运行态必须传入（如 operationGuard: () => state.operationGate()）；
   * 无 guard 的独立 transport 单测/通用调用保持原 API。
   */
  #operationGuard;

  /**
   * @param {object} opts
   * @param {string} opts.coreUrl
   * @param {string|null} opts.token
   * @param {import('./log.js').AdapterLogger} opts.logger
   * @param {number} opts.uploadTimeoutMs
   * @param {number} opts.toolTimeoutMs
   * @param {typeof fetch} [opts.fetchImpl]
   * @param {() => number} [opts.now]
   * @param {Function|object} [opts.operationGuard] 生命周期 guard
   *   函数或带 operationGate/canStartOperation 的 state 对象
   */
  constructor({ coreUrl, token, logger, uploadTimeoutMs, toolTimeoutMs, fetchImpl = fetch, now = () => Date.now(), operationGuard = null }) {
    this.coreUrl = coreUrl;
    this.token = token;
    this.logger = logger;
    this.uploadTimeoutMs = uploadTimeoutMs;
    this.toolTimeoutMs = toolTimeoutMs;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.#operationGuard = operationGuard ?? null;
    this.connection = {
      state: token ? 'unknown' : 'unconfigured',
      lastOkAtMs: null,
      lastErrorAtMs: null,
      lastErrorCode: null,
      consecutiveFailures: 0,
      nextRetryAtMs: 0,
      apiVersion: null,
      instanceId: null,
      ready: null,
      // HF24：最近一次 health 声明的 sourceRegistrationCasV1
      // （true/false；无字段或未探测为 null，不猜测）。
      sourceRegistrationCasV1: null,
      // HF24 health 缓存（供登记协商复用 index 已做的 health，避免
      // 重复一跳；原始 cas 值保留以区分缺失/畸形，不猜测）。
      healthAtMs: null,
      healthInstanceId: null,
      healthCasPresent: false,
      healthCasRaw: null,
    };
  }

  get hasToken() {
    return typeof this.token === 'string' && this.token.length > 0;
  }

  /** 是否绑定了实例生命周期 guard（诊断；guard 本身不外泄）。 */
  get hasOperationGuard() {
    return this.#operationGuard !== null;
  }

  /** 当前生命周期 gate（实时判定，不缓存）。 */
  operationGate() {
    return operationGateOf(this.#operationGuard);
  }

  /** 退避是否仍在生效（调用方据此决定是否只排队不重试）。 */
  isBackedOff() {
    return this.connection.nextRetryAtMs > this.now();
  }

  #markOk() {
    const c = this.connection;
    c.state = 'connected';
    c.lastOkAtMs = this.now();
    c.consecutiveFailures = 0;
    c.nextRetryAtMs = 0;
    c.lastErrorCode = null;
  }

  #markFailure(err, backoff) {
    const c = this.connection;
    c.lastErrorAtMs = this.now();
    c.lastErrorCode = err.code;
    if (err.code === 'UNAUTHORIZED') {
      c.state = 'unauthorized';
      c.nextRetryAtMs = 0;
      return;
    }
    c.state = 'offline';
    c.consecutiveFailures += 1;
    if (backoff) c.nextRetryAtMs = this.now() + backoff(c.consecutiveFailures);
  }

  /**
   * 统一请求入口。
   * @param {object} opts
   * @param {string} opts.method
   * @param {string} opts.path
   * @param {unknown} [opts.body] JSON 请求体
   * @param {Record<string,string|number>} [opts.query]
   * @param {number} [opts.timeoutMs]
   * @param {AbortSignal} [opts.signal] 调用方取消信号（工具执行时由宿主提供）
   * @param {boolean} [opts.anonymous] 免鉴权（仅 /health）
   * @param {Buffer|Uint8Array} [opts.rawBody]
   * @param {Record<string,string>} [opts.headers]
   * @param {(n:number)=>number} [opts.backoff]
   * @param {boolean} [opts.withMeta] true 时返回 {data, meta}（HF11-04
   *   per-call 同响应 proof）；缺省只返回 data，原合同不变。错误时
   *   CoreError.responseMeta 携带该错误响应的 proof metadata。
   * @returns {Promise<any>} data 字段（withMeta 时为 {data, meta}）
   */
  async request({ method, path, body, query, timeoutMs, signal, anonymous = false, rawBody, headers = {}, backoff, withMeta = false, onSent = null }) {
    // HF24 真实发送边界：构造（URL/JSON 序列化）失败有证据证明未调用
    // fetch，标 sent=false 后原样抛出（不改变非登记请求错误形状）；
    // fetch 一旦调用，后续超时/断连/解析失败一律 sent=true。
    let url;
    try {
      url = new URL(path, this.coreUrl);
    } catch (e) {
      if (e !== null && typeof e === 'object') { e.sent = false; e.notSent = true; }
      throw e;
    }
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }
    const timeout = timeoutMs ?? this.toolTimeoutMs;
    const signals = [AbortSignal.timeout(timeout)];
    if (signal) signals.push(signal);
    const combined = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

    const init = {
      method,
      headers: {
        accept: 'application/json',
        ...(anonymous ? {} : { authorization: `Bearer ${this.token}` }),
        ...headers,
      },
      signal: combined,
    };
    try {
      if (rawBody !== undefined) {
        init.body = rawBody;
      } else if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
    } catch (e) {
      if (e !== null && typeof e === 'object') { e.sent = false; e.notSent = true; }
      throw e;
    }

    // HF23 R01 最终发送点检查：JSON 序列化完成后、fetchImpl 调用
    // 之前实时判定（跨过任何 await 后都回到此处，不在函数入口
    // 预检冒充）。register/events/import/usage/治理/身份查询等
    // 全部重载方法最终都经此发送，默认遵守生命周期；唯一白名单
    // 是纯诊断 GET /health（不依赖身份、不授权继续操作）。
    // options 不得清除/替换 guard（本方法不读取此类字段）。
    // 拒绝为本地 terminal：未发送、committed:false、非 retryable，
    // 不 markFailure、不累计 backoff、不排队重试。
    const isHealthDiagnostic = String(method).toUpperCase() === 'GET' && url.pathname === '/health';
    if (!isHealthDiagnostic && this.#operationGuard !== null) {
      const gate = operationGateOf(this.#operationGuard);
      if (!gate.ok) throw lifecycleRejection(gate.reason);
    }
    if (!anonymous && !this.hasToken) {
      const err = new CoreError('NOT_CONFIGURED', '未配置 Core 访问凭据');
      err.sent = false;
      err.notSent = true;
      this.#markFailure(err, backoff);
      throw err;
    }
    // 调用方信号在发送前已取消：fetch 不会被调用，未发送有据。
    if (signal?.aborted === true) {
      const err = new CoreError('CANCELLED', '调用已取消', { retryable: false });
      err.sent = false;
      err.notSent = true;
      throw err;
    }

    let res;
    try {
      // HF24：onSent 在 fetchImpl 调用前同步触发，登记状态机据此把
      // attempt 从 not_sent 转 pending（真实发送边界，非 Promise 边界）。
      if (typeof onSent === 'function') { try { onSent(); } catch { /* 观察者不阻断发送 */ } }
      res = await this.fetchImpl(url, init);
    } catch (e) {
      const code = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'TIMEOUT' : 'CORE_UNAVAILABLE';
      const aborted = signal?.aborted === true;
      const err = new CoreError(
        aborted ? 'CANCELLED' : code,
        aborted ? '调用已取消' : code === 'TIMEOUT' ? 'Core 请求超时' : 'Core 不可达',
        { retryable: !aborted },
      );
      err.sent = true; // 已交予 fetch：超时/断连不能证明服务端未受理
      if (!aborted) this.#markFailure(err, backoff);
      throw err;
    }

    // HF11-04：proof 只绑定本响应；instanceId 记为 last-seen 诊断/缓存
    // 身份提示，本身不是授权 proof（迟到旧响应可使其回退，调用方须以
    // per-call meta 为准）。
    const meta = responseMetaOf(res);
    meta.sent = true;
    if (meta.instanceId !== null) this.connection.instanceId = meta.instanceId;
    let text;
    try {
      text = await res.text();
    } catch (e) {
      if (e !== null && typeof e === 'object') e.sent = true;
      throw e;
    }
    let parsed = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    if (!res.ok) {
      const coreCode = parsed?.error?.code ?? null;
      const retryable = parsed?.error?.retryable ?? RETRYABLE_STATUS.has(res.status);
      const code = res.status === 401 ? 'UNAUTHORIZED' : (coreCode ?? `HTTP_${res.status}`);
      const err = new CoreError(code, parsed?.error?.message ?? `Core 返回 HTTP ${res.status}`, {
        status: res.status,
        retryable,
        coreCode,
      });
      err.responseMeta = meta;
      err.sent = true;
      // 4xx 业务错误（除 401/408/425/429）不算连接故障，不触发退避。
      if (res.status === 401 || RETRYABLE_STATUS.has(res.status) || res.status >= 500) {
        this.#markFailure(err, backoff);
      }
      throw err;
    }

    if (anonymous) {
      this.connection.apiVersion = parsed?.apiVersion ?? null;
      this.connection.instanceId = parsed?.instanceId ?? meta.instanceId;
      this.connection.ready = parsed?.ready ?? null;
      if (url.pathname === '/health') {
        // HF24 能力声明只认 health 原字段：true/false 如实记录，
        // 缺失或畸形记 null（未知不冒充支持/不支持）。
        this.connection.sourceRegistrationCasV1 = parsed?.sourceRegistrationCasV1 === true
          ? true
          : parsed?.sourceRegistrationCasV1 === false ? false : null;
        this.connection.healthAtMs = this.now();
        this.connection.healthInstanceId = typeof parsed?.instanceId === 'string'
          ? parsed.instanceId : null;
        this.connection.healthCasPresent = parsed !== null && typeof parsed === 'object'
          && 'sourceRegistrationCasV1' in parsed;
        this.connection.healthCasRaw = this.connection.healthCasPresent
          ? parsed.sourceRegistrationCasV1 : null;
      }
      this.#markOk();
      return withMeta ? { data: parsed, meta } : parsed;
    }
    if (parsed === null || parsed.ok !== true) {
      const err = new CoreError('BAD_RESPONSE', 'Core 响应不是合法成功信封', { status: res.status, retryable: false });
      err.responseMeta = meta;
      err.sent = true; // 响应解析失败不能证明未提交
      throw err;
    }
    this.#markOk();
    return withMeta ? { data: parsed.data, meta } : parsed.data;
  }

  /** GET /health（免鉴权，只给运行状态与协议版本）。 */
  async health({ timeoutMs = 1500, signal, backoff, registrationNegotiation = false } = {}) {
    const data = await this.request({ method: 'GET', path: '/health', anonymous: true, timeoutMs, signal, backoff });
    // 登记协商自身的 health 不入缓存：下一次登记必须 fresh 协商，
    // 避免协议翻转被旧缓存粘住；index/status 的 health 可被复用一次。
    if (registrationNegotiation) this.connection.healthAtMs = null;
    return data;
  }

  /**
   * POST /v1/sources/register。HF24：registration 为可选条件登记对象
   * （v=1/expectedCoreInstanceId/expectedRestoreEpoch/expectedDbId?/
   * expectedToken/attemptId），缺省不发送该字段（legacy 原请求不变）；
   * opts.onSent 在真实 fetch 前同步触发（发送边界）。
   */
  async registerSource({ sourceId, host, profile, version, capabilities, registration }, opts = {}) {
    return this.request({
      method: 'POST',
      path: '/v1/sources/register',
      body: {
        sourceId, host, profile, version, capabilities,
        ...(registration !== undefined ? { registration } : {}),
      },
      timeoutMs: opts.timeoutMs ?? this.uploadTimeoutMs,
      signal: opts.signal,
      backoff: opts.backoff,
      onSent: opts.onSent,
    });
  }

  /** HF24 GET /v1/sources/registration-state?sourceId=（只读条件登记状态）。 */
  async getSourceRegistrationState(sourceId, opts = {}) {
    return this.request({
      method: 'GET',
      path: '/v1/sources/registration-state',
      query: { sourceId },
      timeoutMs: opts.timeoutMs ?? this.uploadTimeoutMs,
      signal: opts.signal,
      backoff: opts.backoff,
    });
  }

  /** POST /v1/events */
  async postEvents(batch, opts = {}) {
    return this.request({
      method: 'POST',
      path: '/v1/events',
      body: batch,
      timeoutMs: opts.timeoutMs ?? this.uploadTimeoutMs,
      signal: opts.signal,
      backoff: opts.backoff,
    });
  }

  /** PUT /v1/events/import（超大单事件的受控导入路径，§2.2）。 */
  async importEvent({ envelope, raw, batchId }, opts = {}) {
    const query = {
      sourceId: envelope.sourceId,
      conversationId: envelope.conversationId,
      eventKey: envelope.eventKey,
      kind: envelope.kind,
      actor: envelope.actor,
      phase: envelope.phase,
      rawEncoding: envelope.rawEncoding,
      nativeType: envelope.nativeType,
      sha256: envelope.rawSha256,
      text: envelope.text === null || envelope.text === undefined ? 'none' : 'raw_utf8',
      mode: opts.mode ?? 'backfill',
      occurredAtMs: envelope.occurredAtMs ?? undefined,
      turnKey: envelope.turnKey ?? undefined,
      nativeSeq: envelope.nativeSeq ?? undefined,
      supersedesEventKey: envelope.supersedesEventKey ?? undefined,
      batchId,
    };
    return this.request({
      method: 'PUT',
      path: '/v1/events/import',
      query,
      rawBody: raw,
      headers: { 'content-type': 'application/octet-stream', 'x-sha256': envelope.rawSha256 },
      timeoutMs: opts.timeoutMs ?? Math.max(this.uploadTimeoutMs, 10000),
      signal: opts.signal,
      backoff: opts.backoff,
    });
  }

  /** GET /v1/events/checkpoint */
  async getCheckpoint(sourceId, conversationId, opts = {}) {
    return this.request({
      method: 'GET',
      path: '/v1/events/checkpoint',
      query: { sourceId, conversationId },
      timeoutMs: opts.timeoutMs ?? this.uploadTimeoutMs,
      signal: opts.signal,
      backoff: opts.backoff,
    });
  }

  /**
   * 供工具使用的通用调用（路径与查询由工具层给出）。缺省返回 data
   * （原合同不变）；opts.withMeta=true 时返回 {data, meta} per-call
   * proof（HF11-04）。
   */
  async call(method, path, { body, query, signal, timeoutMs, withMeta = false } = {}) {
    return this.request({ method, path, body, query, signal, timeoutMs, withMeta });
  }

  /**
   * HF11-04：同 call()，但返回 {data, meta}，meta 为本响应 proof 头
   * （instanceId/callerGate/linkedGate/scopedGovernance，缺失为 null）。data 形状与
   * call() 完全一致；并发调用各自绑定自己的响应，无全局 last header。
   */
  async callWithMeta(method, path, { body, query, signal, timeoutMs } = {}) {
    return this.request({ method, path, body, query, signal, timeoutMs, withMeta: true });
  }

  /** 连接状态摘要（不含凭据）。 */
  status() {
    const c = this.connection;
    return {
      state: c.state,
      configured: this.hasToken,
      coreUrl: this.coreUrl,
      lastOkAtMs: c.lastOkAtMs,
      lastErrorAtMs: c.lastErrorAtMs,
      lastErrorCode: c.lastErrorCode,
      consecutiveFailures: c.consecutiveFailures,
      nextRetryAtMs: c.nextRetryAtMs,
      apiVersion: c.apiVersion,
      instanceId: c.instanceId,
      ready: c.ready,
      sourceRegistrationCasV1: c.sourceRegistrationCasV1,
      // HF23 R01 生命周期诊断（本地判定，不发请求）。
      hasOperationGuard: this.hasOperationGuard,
      operationGate: this.operationGate(),
    };
  }
}
