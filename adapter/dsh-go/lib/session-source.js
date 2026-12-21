/**
 * 会话数据源封装。
 *
 * 已弃用的 `session.snapshotEvents()` 只在本文件内使用（任务要求：历史补采用它，
 * 弃用接口封装在适配器内部，不影响 Core）。若宿主版本只提供公开的 `session.events`
 * 快照，则回退到该只读访问器——两者都只读，不修改宿主会话。
 *
 * HF26 S1：瞬态读取失败（如宿主 session 文件 ENOENT）必须结构化报告
 * unavailable，绝不与真实空会话混同。readSessionEvents 返回
 * { events, via, status, errorCode, retryable }：
 *   - status='ok'：读到事件数组（含真实空数组，via=snapshotEvents/events）；
 *   - status='unavailable'：两个只读入口都抛错/返回非数组，events=[] 仅为
 *     兼容占位，via='none'，errorCode 为宿主错误码（如 ENOENT）或
 *     'snapshot_invalid'/'session_unavailable'；调用方须按 partial/未覆盖
 *     处理、保留待采集状态，不得当作空会话或已完整覆盖，不得搜其他路径、
 *     不得用旧快照假装最新、不得直接读取/重建宿主归档文件。
 *   - retryable=true 仅表示同一 session 实例下一次读取可再试（瞬态读
 *     失败）；不承诺重试成功，不在本层自动重试/合并并发（宿主契约未
 *     明确可重试语义时不擅自短重试）。
 * 旧调用方只读 events/via 时行为不变（via='none' 仍为不可读信号）。
 *
 * 边界判定（用于「继承/分支会话不重复自动提取」与「重启补采」）：
 *   - header.seedLength：宿主持久化的 fork 继承边界（公开包 SessionHeader 字段）
 *   - firstLiveSeq：本进程构造种子长度（种子事件不会在 session/event 上发布）
 *   - session/end-seed：种子结束标记（重启恢复时由宿主追加，位置即边界）
 * 三者都不可得时返回 unknown，由调用方按「指纹映射 + 保守不自动提取」处理并如实报告 partial。
 */

function errorCodeOf(err) {
  const code = err?.code;
  return typeof code === 'string' && code.length > 0 && code.length <= 64
    ? code : 'session_read_failed';
}

/** 安全读取属性：宿主 getter 抛错（如 ENOENT）不向外传播。 */
function safeGet(obj, key) {
  try {
    return { ok: true, value: obj?.[key] };
  } catch (err) {
    return { ok: false, value: undefined, errorCode: errorCodeOf(err) };
  }
}

/** 读取会话当前事件快照（只读）。失败结构化 unavailable，不假装空会话。 */
export function readSessionEvents(session) {
  if (session === null || typeof session !== 'object') {
    return {
      events: [], via: 'none', status: 'unavailable',
      errorCode: 'session_unavailable', retryable: false,
    };
  }
  let firstErrorCode = null;
  const snapshot = safeGet(session, 'snapshotEvents');
  if (snapshot.ok && typeof snapshot.value === 'function') {
    try {
      const events = snapshot.value.call(session);
      if (Array.isArray(events)) {
        return { events, via: 'snapshotEvents', status: 'ok', errorCode: null, retryable: false };
      }
      firstErrorCode = 'snapshot_invalid';
    } catch (err) {
      firstErrorCode = errorCodeOf(err);
    }
  } else if (!snapshot.ok) {
    firstErrorCode = snapshot.errorCode;
  }
  const eventsGet = safeGet(session, 'events');
  if (eventsGet.ok && Array.isArray(eventsGet.value)) {
    return {
      events: Array.from(eventsGet.value), via: 'events',
      status: 'ok', errorCode: null, retryable: false,
      ...(firstErrorCode !== null ? { degradedFrom: firstErrorCode } : {}),
    };
  }
  const errorCode = firstErrorCode
    ?? (eventsGet.ok ? 'snapshot_invalid' : eventsGet.errorCode);
  return {
    events: [], via: 'none', status: 'unavailable',
    errorCode, retryable: true,
  };
}

/** 探测会话对象上可用的公开能力（用于状态展示与能力判定）。getter 抛错按不可用。 */
export function detectSessionApi(session) {
  const header = safeGet(session, 'header').value;
  const events = safeGet(session, 'events');
  return {
    snapshotEvents: typeof safeGet(session, 'snapshotEvents').value === 'function',
    events: events.ok && (Array.isArray(events.value) || typeof events.value === 'object'),
    firstLiveSeq: typeof safeGet(session, 'firstLiveSeq').value === 'number',
    headerSeedLength: typeof safeGet(header, 'seedLength').value === 'number',
    headerParentSession: typeof safeGet(header, 'parentSession').value === 'string',
    headerOrigin: typeof safeGet(header, 'origin').value === 'string',
  };
}

/**
 * 解析种子/继承边界。
 * @param {object} session
 * @param {readonly object[]} events 已读取的事件快照
 * @returns {{seedBoundary:number|null, seedSource:string, inheritedBoundary:number|null, parentSession:string|null, fork:boolean}}
 */
export function resolveBoundary(session, events) {
  const header = safeGet(session, 'header').value ?? null;
  const parentRaw = safeGet(header, 'parentSession').value;
  const parentSession = typeof parentRaw === 'string' ? parentRaw : null;
  const headerSeedRaw = safeGet(header, 'seedLength').value;
  const headerSeed = typeof headerSeedRaw === 'number' && Number.isSafeInteger(headerSeedRaw) && headerSeedRaw >= 0
    ? headerSeedRaw
    : null;
  const firstLiveRaw = safeGet(session, 'firstLiveSeq').value;
  const firstLive = typeof firstLiveRaw === 'number' && Number.isSafeInteger(firstLiveRaw) && firstLiveRaw >= 0
    ? firstLiveRaw
    : null;

  let markerBoundary = null;
  for (const ev of events) {
    if (ev?.type === 'session/end-seed' && typeof ev.seq === 'number') markerBoundary = ev.seq + 1;
  }

  // 种子范围（本进程未发布、只能靠快照取得）：取可得的最小可信值。
  const candidates = [firstLive, markerBoundary].filter((v) => v !== null);
  let seedBoundary = candidates.length > 0 ? Math.min(...candidates) : null;
  let seedSource = firstLive !== null && (markerBoundary === null || firstLive <= markerBoundary)
    ? 'firstLiveSeq'
    : markerBoundary !== null
      ? 'end-seed-marker'
      : 'unknown';
  if (seedBoundary === null && headerSeed !== null) {
    // 只有持久化 fork 边界时，保守地把该前缀也视为种子历史。
    seedBoundary = headerSeed;
    seedSource = 'header.seedLength';
  }
  if (seedBoundary === null) seedSource = 'unknown';

  return {
    seedBoundary,
    seedSource,
    // 只有存在父会话时，fork 前缀才是「继承自父会话」的记录。
    inheritedBoundary: parentSession !== null ? headerSeed : null,
    parentSession,
    fork: parentSession !== null,
  };
}

/** 会话身份（会话 ID 同时作为 Core 的 conversationId）。getter 抛错返回 null。 */
export function sessionIdOf(session) {
  const id = safeGet(session, 'id').value;
  return typeof id === 'string' && id.length > 0 ? id : null;
}
