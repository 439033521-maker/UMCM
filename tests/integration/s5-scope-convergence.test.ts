import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates } from '../../src/core/memory';
import { memorySearch } from '../../src/core/retrieve';
import { parseMemorySearchRequest, type MemoryCandidate } from '../../src/contracts/memory';
import { searchHistory, parseSearchInput, readHistory, parseReadInput } from '../../src/core/search';
import { issueGrant, type GrantOperation } from '../../src/core/grants';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 's5-scope';
const CA = 'convA';
const CB = 'convB';
const TOKEN = '钨钼合金';

function seed(core: Core): { a1: number; a2: number; b1: number } {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const ra = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CA, [
    envelope(SRC, CA, { eventKey: 'a1', text: `我关注${TOKEN}的焊接工艺` }),
    envelope(SRC, CA, { eventKey: 'a2', text: `${TOKEN}的采购渠道在华东` }),
  ])));
  const rb = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CB, [
    envelope(SRC, CB, { eventKey: 'b1', text: `${TOKEN}的回收报价偏高` }),
  ])));
  return {
    a1: ra.committed[0]!.eventId as number,
    a2: ra.committed[1]!.eventId as number,
    b1: rb.committed[0]!.eventId as number,
  };
}

function cand(over: Partial<MemoryCandidate> & { subjectKey: string; text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*', keywords: [], evidence: 'supported', reason: 'test',
    ...over,
  };
}

function seedMemories(core: Core, ids: { a1: number; a2: number; b1: number }): void {
  const q = (text: string) => ({ eventId: 0, quote: text, role: 'direct' as const });
  const out = commitCandidates(core.db, core.store, [
    cand({ subjectKey: 'mA1', text: `${TOKEN}焊接工艺要点`, sources: [{ ...q(''), eventId: ids.a1, quote: `我关注${TOKEN}的焊接工艺` }] }),
    cand({ subjectKey: 'mA2', text: `${TOKEN}采购渠道在华东`, sources: [{ ...q(''), eventId: ids.a2, quote: `${TOKEN}的采购渠道在华东` }] }),
    cand({ subjectKey: 'mB1', text: `${TOKEN}回收报价偏高`, sources: [{ ...q(''), eventId: ids.b1, quote: `${TOKEN}的回收报价偏高` }] }),
    cand({ subjectKey: 'mAB', text: `${TOKEN}跨会话混合证据`, sources: [
      { ...q(''), eventId: ids.a1, quote: `我关注${TOKEN}的焊接工艺` },
      { ...q(''), eventId: ids.b1, quote: `${TOKEN}的回收报价偏高` },
    ] }),
  ], { allowedEventIds: new Set([ids.a1, ids.a2, ids.b1]) });
  for (const o of out) assert.ok(o.result === 'created' || o.result === 'appended', `seed ${o.subjectKey}: ${o.result}`);
}

function grant(core: Core, over: Partial<Parameters<typeof issueGrant>[2]>): { id: string } {
  return issueGrant(core.db, core.store, {
    callerPrincipal: 'adapter', callerSourceId: SRC, operations: ['memory_explicit'] as GrantOperation[], issuedBy: 'owner',
    ...over,
  }, Date.now());
}

test('CE-S1 授权凭证限定的会话范围必须收敛 memory.search 结果（修复前：跨会话记忆泄漏）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core);
    seedMemories(core, ids);
    const g = grant(core, { targetSourceId: SRC, targetConversationId: CA });
    const res = memorySearch(
      core.db,
      parseMemorySearchRequest({ query: TOKEN, explicitUserHistoryRequest: true, explicitGrantId: g.id, includeNonAutoRecall: true }),
      { management: false, store: core.store, explicitGrantId: g.id, callerSourceId: SRC },
    );
    const keys = res.items.map((i) => i.subjectKey).sort();
    assert.deepEqual(keys, ['ma1', 'ma2'], '只允许返回证据全部落在授权会话内的记忆');
  } finally {
    removeRoot(root);
  }
});

test('CE-S2 授权凭证限定的事件范围必须收敛 memory.search 结果', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core);
    seedMemories(core, ids);
    const g = grant(core, { targetSourceId: SRC, targetConversationId: CA, targetEventId: ids.a1 });
    const res = memorySearch(
      core.db,
      parseMemorySearchRequest({ query: TOKEN, explicitUserHistoryRequest: true, explicitGrantId: g.id }),
      { management: false, store: core.store, explicitGrantId: g.id, callerSourceId: SRC },
    );
    assert.deepEqual(res.items.map((i) => i.subjectKey), ['ma1'], '事件级凭证只能返回由该事件支撑的记忆');
  } finally {
    removeRoot(root);
  }
});

test('CE-S3 查询参数与凭证范围冲突必须明确报错', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core);
    seedMemories(core, ids);
    const g = grant(core, { targetSourceId: SRC, targetConversationId: CA });
    assert.throws(
      () => memorySearch(
        core.db,
        parseMemorySearchRequest({ query: TOKEN, explicitUserHistoryRequest: true, explicitGrantId: g.id, conversation: { sourceId: SRC, conversationId: CB } }),
        { management: false, store: core.store, explicitGrantId: g.id, callerSourceId: SRC },
      ),
      (e: unknown) => e instanceof UmcmError && (e.code === 'INVALID_INPUT' || e.code === 'UNAUTHORIZED'),
      '查询会话与凭证范围不一致必须拒绝',
    );
  } finally {
    removeRoot(root);
  }
});

test('CE-S4 history.search 事件级凭证不得扩大到整个会话（含索引/尾部/子串路径）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core);
    // 让 a2 走未索引尾部路径，验证尾部扫描同样受事件级约束
    core.db.run('UPDATE events SET index_partial=1 WHERE id=?', ids.a2);
    const g = grant(core, {
      targetSourceId: SRC, targetConversationId: CA, targetEventId: ids.a1,
      operations: ['history_search', 'history_read', 'context', 'original', 'attachments'],
    });
    const res = searchHistory(
      core.db, core.store,
      parseSearchInput({ query: TOKEN, explicitUserHistoryRequest: true, explicitGrantId: g.id, scanUnindexedTail: true, substringScan: true }),
      { callerSourceId: SRC },
    );
    const eventIds = new Set<number>([
      ...res.items.map((i) => i.eventRef.eventId),
      ...(res.unindexedTail.items ?? []).map((i) => i.eventRef.eventId),
      ...(res.substringScan?.items ?? []).map((i) => i.eventRef.eventId),
    ]);
    assert.deepEqual([...eventIds].sort(), [ids.a1], '事件级凭证只能命中该事件本身');
  } finally {
    removeRoot(root);
  }
});

test('CE-S5 事件级凭证的上下文扩展不得带出相邻事件', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core);
    const g = grant(core, {
      targetSourceId: SRC, targetConversationId: CA, targetEventId: ids.a1,
      operations: ['history_search', 'history_read', 'context', 'original', 'attachments'],
    });
    const row = core.store.eventById(ids.a1)!;
    const read = readHistory(
      core.db, core.store,
      parseReadInput({
        eventRef: { sourceId: row.source_id, conversationId: row.conversation_id, eventKey: row.event_key, eventId: row.id },
        mode: 'context', explicitUserHistoryRequest: true, explicitGrantId: g.id,
      }),
      { callerSourceId: SRC },
    );
    assert.equal(read.context?.before.length ?? 0, 0, '事件级凭证不得带出前文事件');
    assert.equal(read.context?.after.length ?? 0, 0, '事件级凭证不得带出后文事件');
  } finally {
    removeRoot(root);
  }
});

test('CE-S6 签发参数校验：事件必须真实存在且归属一致', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core);
    assert.throws(
      () => grant(core, { targetSourceId: SRC, targetConversationId: CA, targetEventId: 999999 }),
      (e: unknown) => e instanceof UmcmError,
      '目标事件不存在必须拒绝签发',
    );
    assert.throws(
      () => grant(core, { targetSourceId: SRC, targetConversationId: CA, targetEventId: ids.b1 }),
      (e: unknown) => e instanceof UmcmError,
      '目标事件不属于目标会话必须拒绝签发',
    );
    assert.throws(
      () => grant(core, { targetSourceId: 'other-source', targetConversationId: CA }),
      (e: unknown) => e instanceof UmcmError,
      '目标来源不存在必须拒绝签发',
    );
    assert.throws(
      () => grant(core, { targetConversationId: CA }),
      (e: unknown) => e instanceof UmcmError,
      '缺少目标来源不得隐式扩大范围',
    );
    assert.throws(
      () => grant(core, { targetSourceId: SRC, targetConversationId: CA, expiresMs: Date.now() - 1000 }),
      (e: unknown) => e instanceof UmcmError,
      '已过期有效期必须拒绝签发',
    );
    assert.throws(
      () => grant(core, { operations: [] as GrantOperation[] }),
      (e: unknown) => e instanceof UmcmError,
      '空操作列表必须拒绝签发',
    );
  } finally {
    removeRoot(root);
  }
});

test('CE-S7 缺少范围字段的凭证不得签发（不得隐式扩大查询范围）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core);
    for (const op of ['memory_explicit', 'history_search', 'history_read', 'original', 'context', 'attachments'] as GrantOperation[]) {
      assert.throws(
        () => grant(core, { operations: [op] }),
        (e: unknown) => e instanceof UmcmError,
        `操作 ${op} 缺少范围字段必须拒绝签发`,
      );
    }
  } finally {
    removeRoot(root);
  }
});
