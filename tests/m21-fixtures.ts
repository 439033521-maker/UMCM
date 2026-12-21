// S5-M2.1 测试夹具：真实账本/记忆引用与正式分批契约。
//
// 约束（不得为了让测试通过而放宽）：
// - 召回账本条目必须引用真实存在的 memory_revisions（外键完整），不得关闭外键或伪造 ID；
// - 事件摄入必须遵守正式契约的单批上限（src/contracts/events.ts LIMITS.maxEventsPerBatch），
//   超出时按正式分批方式摄入，不得降低生产上限，也不得丢记录。
import { ingestBatch } from '../src/core/ingest';
import { parseBatch, LIMITS } from '../src/contracts/events';
import { applyMemoryUpdate } from '../src/core/memory';
import { parseMemoryUpdateRequest } from '../src/contracts/memory';
import type { EventEnvelope } from '../src/contracts/events';
import { batch, type Core } from './helpers';

/** 按正式单批上限分批摄入，返回全部事件 ID（顺序与输入一致）。 */
export function seedEvents(
  c: Core,
  sourceId: string,
  conversationId: string,
  events: EventEnvelope[],
): number[] {
  const ids: number[] = [];
  const size = LIMITS.maxEventsPerBatch;
  for (let i = 0; i < events.length; i += size) {
    const chunk = events.slice(i, i + size);
    const r = ingestBatch(c.db, c.store, parseBatch(batch(sourceId, conversationId, chunk)));
    if (r.committed.length !== chunk.length) {
      throw new Error(`分批摄入丢记录：期望 ${chunk.length}，实际 ${r.committed.length}`);
    }
    for (const x of r.committed) ids.push(x.eventId as number);
  }
  return ids;
}

export type MemoryRef = { memoryId: string; revision: number };

/**
 * 通过生产写入路径创建一条记忆，并把它推进到指定 revision。
 * 账本/血缘测试只要求「引用真实存在且版本一致」，因此不附证据引用，
 * 以免向待提取队列注入额外事件而改变被测断言的基线。
 */
export function createMemoryAtRevision(
  c: Core,
  opts: {
    sourceId: string;
    operationId: string;
    subjectKey: string;
    text: string;
    revision?: number;
    scope?: 'global' | 'project' | 'conversation';
    scopeId?: string;
    kind?: 'fact' | 'preference' | 'decision' | 'constraint' | 'experience';
    nowMs: number;
  },
): MemoryRef {
  const revision = opts.revision ?? 1;
  const scope = opts.scope ?? 'global';
  const scopeId = opts.scopeId ?? '*';
  const kind = opts.kind ?? 'fact';
  const created = applyMemoryUpdate(
    c.db,
    c.store,
    parseMemoryUpdateRequest({
      operationId: `${opts.operationId}-r1`,
      sourceId: opts.sourceId,
      action: 'create',
      scope,
      scopeId,
      subjectKey: opts.subjectKey,
      kind,
      text: opts.text,
      userAuthorized: true,
    }),
    { owner: true, nowMs: opts.nowMs },
  );
  const memoryId = created.memoryId;
  if (!memoryId) throw new Error('createMemoryAtRevision: 创建未返回 memoryId');
  let current = created.revision ?? 1;
  while (current < revision) {
    const next = applyMemoryUpdate(
      c.db,
      c.store,
      parseMemoryUpdateRequest({
        operationId: `${opts.operationId}-r${current + 1}`,
        sourceId: opts.sourceId,
        action: 'revise',
        scope,
        scopeId,
        subjectKey: opts.subjectKey,
        kind,
        text: opts.text,
        userAuthorized: true,
        targetId: memoryId,
        expectedRevision: current,
      }),
      { owner: true, nowMs: opts.nowMs },
    );
    current = next.revision ?? current + 1;
  }
  return { memoryId, revision: current };
}
