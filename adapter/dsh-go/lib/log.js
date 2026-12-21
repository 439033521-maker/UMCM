/**
 * 结构化日志：只记录事件名与计数字段，绝不记录用户原文、助手原文、工具参数正文或凭据。
 * 最近若干条保留在内存环形缓冲中，供 umcm.status 工具与实机验收脚本核对。
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

/** 禁止进入日志的字段名（防止误传原文/凭据）。 */
const FORBIDDEN_FIELDS = new Set([
  'text', 'userText', 'content', 'arguments', 'raw', 'rawBase64', 'token', 'authorization',
  'password', 'secret', 'excerpt', 'query', 'body',
]);

export class AdapterLogger {
  /**
   * @param {object} opts
   * @param {string} opts.level
   * @param {(level: string, event: string, fields: object) => void} [opts.sink] 可选外部输出（如 ctx.logger）
   * @param {number} [opts.ringSize]
   */
  constructor({ level = 'info', sink = null, ringSize = 200 } = {}) {
    this.threshold = LEVELS[level] ?? LEVELS.info;
    this.sink = sink;
    this.ringSize = ringSize;
    this.ring = [];
    this.counters = { debug: 0, info: 0, warn: 0, error: 0 };
    this.lastErrorCode = null;
  }

  log(level, event, fields = {}) {
    this.counters[level] = (this.counters[level] ?? 0) + 1;
    const safe = {};
    for (const [k, v] of Object.entries(fields ?? {})) {
      if (FORBIDDEN_FIELDS.has(k)) continue;
      if (typeof v === 'string' && v.length > 200) {
        safe[k] = `${v.slice(0, 200)}…(truncated)`;
        continue;
      }
      safe[k] = v;
    }
    if (level === 'error') this.lastErrorCode = typeof safe.code === 'string' ? safe.code : event;
    const entry = { atMs: Date.now(), level, event, ...safe };
    this.ring.push(entry);
    if (this.ring.length > this.ringSize) this.ring.shift();
    if ((LEVELS[level] ?? 0) < this.threshold) return;
    if (typeof this.sink === 'function') {
      try {
        this.sink(level, event, safe);
      } catch {
        /* 宿主日志失败不影响采集 */
      }
    }
  }

  debug(event, fields) { this.log('debug', event, fields); }
  info(event, fields) { this.log('info', event, fields); }
  warn(event, fields) { this.log('warn', event, fields); }
  error(event, fields) { this.log('error', event, fields); }

  recent(limit = 20) {
    return this.ring.slice(-Math.max(1, Math.min(limit, this.ringSize)));
  }
}
