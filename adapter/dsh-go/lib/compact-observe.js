/**
 * S4 C01：宿主原生压缩观察（只观察，不改写）。
 *
 * 严格边界（§7.2 与任务书第 4 节）：
 *   - 只通过公开 `session/event` 观察；不调用任何压缩接口，不实现独立压缩器；
 *   - 不实现 requestCompact / 经济型主动压缩；
 *   - 不改写宿主历史、不破坏工具调用与结果配对；
 *   - 不把压缩映射为来源编辑/撤销/supersede，因此不会让原始事件或记忆失效；
 *   - 没有 projection 证据时，不声称任何历史已从模型上下文移除。
 *
 * 宿主公开事件里是否存在压缩语义，S0 实测未覆盖；因此本模块默认不声明任何压缩事件名
 * （config.compactEventTypes 为空），并且能力始终保持 unverified：即使配置了事件名，
 * 观察记录也只是「看到了一个该类型的事件」，不构成对压缩语义的验证。
 */

/** 观察记录上限（RAM 有界，不落盘、不含正文）。 */
const MAX_OBSERVATIONS = 200;
const MAX_TYPE_KEYS = 200;

export class CompactionObserver {
  /**
   * @param {object} opts
   * @param {object} opts.config
   * @param {object} [opts.logger]
   * @param {object} [opts.evidence]
   * @param {() => number} [opts.now]
   */
  constructor({ config, logger = null, evidence = null, now = () => Date.now() }) {
    this.config = config;
    this.logger = logger;
    this.evidence = evidence;
    this.now = now;
    this.types = new Map();
    this.observations = [];
    this.stats = { eventsSeen: 0, compactionEventsSeen: 0, unknownTypes: 0 };
  }

  /** 事件类型名是否被配置为「需要观察的压缩相关事件」。 */
  isCompactType(type) {
    return this.config.compactEventTypes.includes(type);
  }

  /**
   * 观察一个公开会话事件。只读：不修改事件、不产生任何写回宿主的动作。
   * @param {string|null} conversationId
   * @param {object} event
   */
  observe(conversationId, event) {
    if (event === null || typeof event !== 'object') return;
    const type = typeof event.type === 'string' ? event.type : 'unknown';
    this.stats.eventsSeen += 1;
    const known = this.types.get(type) ?? 0;
    if (this.types.has(type) || this.types.size < MAX_TYPE_KEYS) this.types.set(type, known + 1);

    if (!this.isCompactType(type)) return;
    this.stats.compactionEventsSeen += 1;
    const record = {
      conversationId: conversationId ?? null,
      seq: typeof event.seq === 'number' ? event.seq : null,
      nativeType: type,
      atMs: this.now(),
      // 语义一律未验证：不得据此声称历史被移除、也不得据此做 supersede 映射。
      semantics: 'unverified',
      action: 'observed_only',
      projectionClaim: null,
      supersedes: null,
    };
    this.observations.push(record);
    while (this.observations.length > MAX_OBSERVATIONS) this.observations.shift();
    this.evidence?.record('compaction_observed', record);
    this.logger?.info('compaction_observed', {
      conversationId: record.conversationId,
      seq: record.seq,
      nativeType: type,
      semantics: record.semantics,
    });
  }

  /** 供状态查询与实机核对：只给类型直方图与观察计数，不含任何正文。 */
  snapshot() {
    return {
      configuredTypes: [...this.config.compactEventTypes],
      capability: 'unverified',
      eventsSeen: this.stats.eventsSeen,
      compactionEventsSeen: this.stats.compactionEventsSeen,
      observedTypes: Object.fromEntries(this.types),
      observations: this.observations.slice(-20),
      claims: {
        historyRewritten: false,
        supersedeMapped: false,
        projectionClaimed: false,
        activeCompaction: false,
      },
    };
  }
}
