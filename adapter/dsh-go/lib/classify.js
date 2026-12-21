/**
 * 宿主会话事件 → Core 事件信封的分类与映射。
 *
 * 依据 S0 实测字段路径（handoff/S0_DSH_Go_R2.1_实测报告.md §4）与公开包类型：
 *   - 真实用户消息：type==='user/message' 且 data.source.kind==='user'
 *   - 宿主合成上下文：type==='user/message' 但 source.kind 为 agent-instructions /
 *     runtime-context / skill-catalog / plugin 等（不能仅凭 role==='user' 判断）
 *   - inbox 暂存：type==='agent/inbox/spliced'（data.inserted[] / data.removedCount）
 *   - 助手消息：type==='assistant/message'，正文取 data.message.content 中 type==='text' 的块
 *   - 工具事件：type==='tool/call' 与 type==='tool/result'
 *   - 轮次结束：type==='turn/end'
 *   - 恢复标记：type==='session/end-seed'（不是业务消息）
 *
 * 分类只决定 kind/actor/phase/text；原始事件 JSON 始终完整保留在 raw 中。
 */

/** 递归提取可见文本块（跳过 reasoning / image / tool-call）。 */
export function extractText(blocks, depth = 0) {
  if (!Array.isArray(blocks) || depth > 6) return '';
  const parts = [];
  for (const block of blocks) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'tool-result' && Array.isArray(block.content)) {
      const nested = extractText(block.content, depth + 1);
      if (nested.length > 0) parts.push(nested);
    }
  }
  return parts.join('\n');
}

function messageText(message) {
  if (message === null || typeof message !== 'object') return '';
  return extractText(message.content);
}

function sourceKind(message) {
  const k = message?.source?.kind;
  return typeof k === 'string' ? k : null;
}

/**
 * @typedef {object} Classification
 * @property {string} kind
 * @property {'human'|'assistant'|'tool'|'host_synthetic'|'unknown'} actor
 * @property {'visible'|'internal'|'staging'} phase
 * @property {string|null} text
 * @property {string} nativeType
 * @property {number|null} turn
 * @property {string|null} messageId
 * @property {boolean} humanCandidate
 * @property {string|null} skipReason
 * @property {string} note
 */

/**
 * @param {object} event 宿主会话事件
 * @param {object} ctx
 * @param {number|null} ctx.currentTurn 当前轮次（由采集器按 turn/start 维护）
 * @param {boolean} ctx.inherited 该事件是否落在继承/种子历史范围
 * @param {object} ctx.config
 * @returns {Classification}
 */
export function classifyEvent(event, ctx) {
  const type = typeof event?.type === 'string' ? event.type : 'unknown';
  const data = event?.data ?? {};
  const base = {
    kind: 'host_other',
    actor: 'host_synthetic',
    phase: 'internal',
    text: null,
    nativeType: type,
    turn: typeof data.turn === 'number' ? data.turn : null,
    messageId: null,
    humanCandidate: false,
    skipReason: null,
    note: '',
  };

  switch (type) {
    case 'user/message': {
      const message = data;
      const kind = sourceKind(message);
      base.messageId = typeof message.id === 'string' ? message.id : null;
      if (kind === 'user') {
        base.kind = 'user_message';
        base.actor = 'human';
        base.phase = 'visible';
        base.text = messageText(message);
        base.humanCandidate = true;
        base.note = 'real_user';
      } else {
        // 宿主合成上下文：保留原文，不进发言索引，也不作为真人候选（E05）。
        base.kind = 'host_other';
        base.actor = 'host_synthetic';
        base.phase = 'internal';
        base.text = null;
        base.note = `synthetic_user_message:${kind ?? 'unknown'}`;
      }
      break;
    }
    case 'agent/inbox/spliced': {
      const inserted = Array.isArray(data.inserted) ? data.inserted : [];
      if (inserted.length > 0) {
        const first = inserted[0];
        const kind = sourceKind(first);
        base.kind = 'user_message';
        base.actor = kind === 'user' ? 'human' : 'host_synthetic';
        base.phase = 'staging';
        base.text = null;
        base.messageId = typeof first?.id === 'string' ? first.id : null;
        base.note = `inbox_staged:${kind ?? 'unknown'}`;
      } else {
        base.kind = 'host_other';
        base.actor = 'host_synthetic';
        base.phase = 'staging';
        base.note = 'inbox_removed';
      }
      break;
    }
    case 'assistant/message': {
      const message = data.message ?? null;
      base.kind = 'assistant_message';
      base.actor = 'assistant';
      base.phase = 'visible';
      base.text = messageText(message);
      base.messageId = typeof message?.id === 'string' ? message.id : null;
      base.note = 'assistant';
      break;
    }
    case 'tool/call': {
      base.kind = 'tool_call';
      base.actor = 'tool';
      base.phase = 'visible';
      const name = typeof data.name === 'string' ? data.name : '';
      const args = typeof data.arguments === 'string' ? data.arguments : '';
      base.text = args.length > 0 ? `${name}\n${args}` : name;
      base.messageId = typeof data.callId === 'string' ? data.callId : null;
      base.note = 'tool_call';
      break;
    }
    case 'tool/result': {
      const message = data.message ?? null;
      base.kind = 'tool_result';
      base.actor = 'tool';
      base.phase = 'visible';
      base.text = messageText(message);
      base.messageId = typeof message?.source?.callId === 'string' ? message.source.callId : null;
      base.note = typeof data.error?.code === 'string' ? `tool_result_error:${data.error.code}` : 'tool_result';
      break;
    }
    case 'turn/end': {
      base.kind = 'turn_end';
      base.actor = 'host_synthetic';
      base.phase = 'internal';
      base.note = `turn_end:${data.reason?.kind ?? 'unknown'}`;
      break;
    }
    case 'turn/start':
    case 'step/start':
    case 'step/end': {
      base.kind = 'host_other';
      base.actor = 'host_synthetic';
      base.phase = 'internal';
      base.note = type;
      break;
    }
    case 'session/end-seed': {
      base.kind = 'host_other';
      base.actor = 'host_synthetic';
      base.phase = 'internal';
      base.note = 'resume_marker';
      break;
    }
    case 'assistant/chunk': {
      if (ctx.config?.collectAssistantChunks !== true) {
        base.skipReason = 'assistant_chunk_not_collected';
        base.note = 'skipped';
      } else {
        base.kind = 'host_other';
        base.actor = 'assistant';
        base.phase = 'internal';
        base.note = 'assistant_chunk';
      }
      break;
    }
    case 'request/header': {
      if (ctx.config?.collectRequestHeader !== true) {
        base.skipReason = 'request_header_not_collected';
        base.note = 'skipped';
      } else {
        base.kind = 'host_other';
        base.actor = 'host_synthetic';
        base.phase = 'internal';
        base.note = 'request_header';
      }
      break;
    }
    case 'request/context': {
      base.kind = 'host_other';
      base.actor = 'host_synthetic';
      base.phase = 'internal';
      base.note = 'request_context';
      break;
    }
    case 'todo/write': {
      base.kind = 'host_other';
      base.actor = 'assistant';
      base.phase = 'internal';
      base.note = 'todo_write';
      break;
    }
    default: {
      // 插件扩展事件（system/message、session/title、session-log-* 等）：
      // 原文归档但不进发言索引，也不作为真人候选。
      base.kind = 'host_other';
      base.actor = 'host_synthetic';
      base.phase = 'internal';
      base.note = 'plugin_event';
      break;
    }
  }

  // 合法无正文事件（reasoning-only 助手消息、无参数工具调用、无文本的工具结果等）：
  // text 必须是 null —— 不生成空串或虚假正文；完整原文始终保留在 raw 中。
  // （Core 契约要求 text 若给出则必须是非空字符串；空串会让整批提交失败并连带丢失相邻合法事件。）
  if (typeof base.text === 'string' && base.text.length === 0) {
    base.text = null;
  }

  if (ctx.inherited === true && base.phase === 'visible') {
    // 继承/种子历史：原件保留，但不得作为本会话的新真人候选重复自动提取（§9.2）。
    base.phase = 'internal';
    base.humanCandidate = false;
    base.note = `${base.note}|inherited`;
  }

  return base;
}

/** turnKey 形态：同一会话内按轮次编号稳定标识。 */
export function turnKeyOf(turn) {
  return typeof turn === 'number' && Number.isSafeInteger(turn) && turn >= 0 ? `t${turn}` : null;
}
