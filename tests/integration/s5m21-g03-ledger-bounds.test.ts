// S5-M2.1 M2.1-G03：来源账本及血缘资源约束。
// 断言：账本只保存身份/版本引用与必要指纹；账本不无界增长；血缘不无限递归；
// 多层派生证据不重复计数；血缘查询不阻塞常规召回；清理兼顾可见性/历史审计/防回流/来源追踪，
// 且不得清理仍被防回流依赖的来源关系。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { persistPlan, pruneRecallLedger, contentFingerprint, findPlan, planItems } from '../../src/core/recall-ledger';
import { addProvenanceEdge, traceProvenance } from '../../src/core/lineage';
import { planContext } from '../../src/core/context';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { evidenceSummary } from '../../src/core/evidence-identity';
import type { ContextRequest } from '../../src/contracts/context';
import { createMemoryAtRevision, type MemoryRef } from '../m21-fixtures';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'g03-src';
const CONV = 'conv-g03';

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-g03-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  try {
    fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

function ingestText(c: Core, key: string, text: string, actor: 'human' | 'assistant' | 'tool' = 'human'): number {
  const r = ingestBatch(
    c.db,
    c.store,
    parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: key, text, actor, kind: actor === 'tool' ? 'tool_result' : actor === 'assistant' ? 'assistant_message' : 'user_message', phase: 'visible' })])),
  );
  return r.committed[0].eventId as number;
}

const LEDGER_MEMORY_TEXT = '账本条目引用的真实记忆正文';
const ledgerMemoryCache = new WeakMap<Core, MemoryRef>();

/**
 * 账本条目引用的记忆必须真实存在：recall_plan_items 对 memory_revisions 有外键，
 * 不允许关闭外键或伪造 memoryId。同一 Core 实例内复用同一条真实记忆，
 * 避免夹具为每个计划额外造记忆而改变被测的候选集基线。
 */
function ledgerMemory(c: Core): MemoryRef {
  let ref = ledgerMemoryCache.get(c);
  if (ref === undefined) {
    ref = createMemoryAtRevision(c, {
      sourceId: SRC,
      operationId: 'op-g03-ledger-mem',
      subjectKey: 'ledger-ref',
      text: LEDGER_MEMORY_TEXT,
      nowMs: NOW,
    });
    ledgerMemoryCache.set(c, ref);
  }
  return ref;
}

function makePlan(c: Core, planId: string, opts: { createdMs?: number; status?: string; visibility?: string; expiresMs?: number | null } = {}): void {
  const mem = ledgerMemory(c);
  const text = LEDGER_MEMORY_TEXT;
  const block = `[记忆|${mem.memoryId}|r${mem.revision}] ${text}`;
  persistPlan(c.db, { inputHash: 'test-input-hash',
    planId,
    sourceId: SRC,
    conversationId: CONV,
    turnKey: `t-${planId}`,
    requestKey: `rk-${planId}`,
    mode: 'tool',
    blockSha256: createHash('sha256').update(block).digest('hex'),
    memoryRevision: c.store.memoryRevision(),
    budget: 1200,
    estimatedTokens: 64,
    tokenEstimate: 'estimated',
    items: [
      {
        memoryId: mem.memoryId,
        revision: mem.revision,
        // 指纹必须是被引用版本真实正文的指纹，不伪造。
        contentSha256: contentFingerprint(text),
        blockSha256: createHash('sha256').update(block).digest('hex'),
        charLen: text.length,
        estimatedTokens: 32,
        itemStatus: 'selected',
      },
    ],
    nowMs: opts.createdMs ?? NOW,
  });
  c.db.run(
    'UPDATE recall_plans SET status=?, visibility_state=?, created_ms=?, expires_ms=? WHERE plan_id=?',
    opts.status ?? 'planned',
    opts.visibility ?? 'unknown',
    opts.createdMs ?? NOW,
    opts.expiresMs === undefined ? null : opts.expiresMs,
    planId,
  );
}

function countQueries<T>(c: Core, fn: () => T): { value: T; queries: number; sql: string[] } {
  const db = c.db as unknown as Record<string, unknown>;
  const all = db.all as (...args: unknown[]) => unknown;
  const get = db.get as (...args: unknown[]) => unknown;
  const run = db.run as (...args: unknown[]) => unknown;
  let queries = 0;
  const sql: string[] = [];
  const wrap = (orig: (...a: unknown[]) => unknown, name: string) =>
    function (...args: unknown[]) {
      queries += 1;
      sql.push(String(args[0]));
      return (orig as (...a: unknown[]) => unknown).apply(c.db, args);
    };
  db.all = wrap(all, 'all');
  db.get = wrap(get, 'get');
  db.run = wrap(run, 'run');
  try {
    return { value: fn(), queries, sql };
  } finally {
    db.all = all;
    db.get = get;
    db.run = run;
  }
}

test('G03-01 账本只保存身份/版本引用与必要指纹，不重复保存正文', () => {
  withCore((c) => {
    makePlan(c, 'p01');
    const cols = c.db.all<{ name: string }>("SELECT name FROM pragma_table_info('recall_plans')");
    const itemCols = c.db.all<{ name: string }>("SELECT name FROM pragma_table_info('recall_plan_items')");
    const names = [...cols, ...itemCols].map((x) => x.name);
    for (const forbidden of ['text', 'body', 'content', 'raw', 'block_text']) {
      assert.equal(names.includes(forbidden), false, `账本不得保存正文列：${forbidden}`);
    }
    for (const required of ['plan_id', 'memory_id', 'revision', 'content_sha256', 'block_sha256']) {
      assert.equal(names.includes(required), true, `账本必须保存引用列：${required}`);
    }
    const item = planItems(c.db, 'p01')[0];
    assert.equal(item.contentSha256.length, 64);
    assert.equal(item.blockSha256.length, 64);
  });
});

test('G03-02 清理只删除已终结、不再可见、且无防回流依赖的计划', () => {
  withCore((c) => {
    const old = NOW - 1_000_000;
    makePlan(c, 'prune-ok', { createdMs: old, status: 'expired', visibility: 'unknown' });
    makePlan(c, 'keep-active', { createdMs: old, status: 'planned', visibility: 'unknown' });
    makePlan(c, 'keep-visible', { createdMs: old, status: 'expired', visibility: 'visible' });
    makePlan(c, 'keep-edge', { createdMs: old, status: 'expired', visibility: 'unknown' });
    makePlan(c, 'keep-class', { createdMs: old, status: 'expired', visibility: 'unknown' });
    addProvenanceEdge(c.db, { fromKind: 'recall_plan', fromId: 'keep-edge', toKind: 'event', toId: '1', relation: 'recalledInto', planId: 'keep-edge', nowMs: old });
    const e = ingestText(c, 'k-class', '宿主回放内容');
    c.db.run('UPDATE event_source_class SET basis_json=? WHERE event_id=?', JSON.stringify({ selfRecall: ['ledger_plan_id'], planIds: ['keep-class'] }), e);
    const result = pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW });
    assert.deepEqual(result.planIds, ['prune-ok']);
    assert.equal(result.pruned, 1);
    assert.equal(result.retainedActive, 1);
    assert.equal(result.retainedVisible, 1);
    assert.equal(result.retainedAntiBackflow, 2);
    assert.equal(findPlan(c.db, SRC, CONV, `rk-prune-ok`, 'tool'), undefined);
    assert.equal(planItems(c.db, 'prune-ok').length, 0);
    for (const keep of ['keep-active', 'keep-visible', 'keep-edge', 'keep-class']) {
      assert.ok(findPlan(c.db, SRC, CONV, `rk-${keep}`, 'tool') !== undefined, `${keep} 不得被清理`);
    }
  });
});

test('G03-03 清理受单次预算约束，账本不会一次性无界删除', () => {
  withCore((c) => {
    const old = NOW - 1_000_000;
    for (let i = 0; i < 20; i += 1) {
      makePlan(c, `bulk-${String(i).padStart(2, '0')}`, { createdMs: old + i, status: 'expired', visibility: 'unknown' });
    }
    const first = pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW, maxPlans: 5 });
    assert.equal(first.pruned, 5);
    assert.equal(first.scanned, 20);
    const second = pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW, maxPlans: 5 });
    assert.equal(second.pruned, 5);
    assert.equal(c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plans')!.n, 10);
  });
});

test('G03-04 清理按 created_ms 稳定顺序执行（可预期、不随机）', () => {
  withCore((c) => {
    const old = NOW - 1_000_000;
    makePlan(c, 'ord-b', { createdMs: old + 20, status: 'expired', visibility: 'unknown' });
    makePlan(c, 'ord-a', { createdMs: old + 10, status: 'expired', visibility: 'unknown' });
    makePlan(c, 'ord-c', { createdMs: old + 30, status: 'expired', visibility: 'unknown' });
    const result = pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW, maxPlans: 2 });
    assert.deepEqual(result.planIds, ['ord-a', 'ord-b']);
  });
});

test('G03-05 已过期（expires_ms 已过）但状态未终结的计划也可清理', () => {
  withCore((c) => {
    const old = NOW - 1_000_000;
    makePlan(c, 'exp-1', { createdMs: old, status: 'planned', visibility: 'unknown', expiresMs: NOW - 1 });
    const result = pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW });
    assert.deepEqual(result.planIds, ['exp-1']);
  });
});

test('G03-06 多层派生证据不重复计数', () => {
  withCore((c) => {
    const text = '原始事实：我在南京工作';
    // 1) 原始真人事件先于任何召回账本摄入：分类为 user_message，independent_of_recall=1。
    const original = ingestText(c, 'k-orig', text);
    // 2) 该事实被召回并注入宿主：账本条目引用真实存在的记忆版本（外键完整，不伪造 ID）。
    const mem = createMemoryAtRevision(c, {
      sourceId: SRC,
      operationId: 'op-g03-06-mem',
      subjectKey: 'city-recalled',
      text,
      nowMs: NOW,
    });
    const block = `[记忆|${mem.memoryId}|r${mem.revision}] ${text}`;
    persistPlan(c.db, { inputHash: 'test-input-hash',
      planId: 'g03-06-plan',
      sourceId: SRC,
      conversationId: CONV,
      turnKey: 't-g03-06',
      requestKey: 'rk-g03-06',
      mode: 'tool',
      blockSha256: createHash('sha256').update(block).digest('hex'),
      memoryRevision: c.store.memoryRevision(),
      budget: 1200,
      estimatedTokens: 64,
      tokenEstimate: 'estimated',
      items: [
        {
          memoryId: mem.memoryId,
          revision: mem.revision,
          contentSha256: contentFingerprint(text),
          blockSha256: createHash('sha256').update(block).digest('hex'),
          charLen: text.length,
          estimatedTokens: 32,
          itemStatus: 'selected',
        },
      ],
      nowMs: NOW,
    });
    // 3) 宿主把同一段召回内容再写回会话：助手转述与工具回执都由生产分类器按账本指纹
    //    判定为「已知派生自召回内容」（independent_of_recall=0），不依赖任何提示词。
    const d1 = ingestText(c, 'k-d1', `${text}`, 'assistant');
    const d2 = ingestText(c, 'k-d2', `${text}`, 'tool');
    // 多层派生链：原始事件 → 助手转述 → 工具回执（血缘与独立性判定各自独立可审计）。
    addProvenanceEdge(c.db, { fromKind: 'event', fromId: String(d1), toKind: 'event', toId: String(original), relation: 'wasDerivedFrom', nowMs: NOW });
    addProvenanceEdge(c.db, { fromKind: 'event', fromId: String(d2), toKind: 'event', toId: String(d1), relation: 'wasDerivedFrom', nowMs: NOW });
    const receipt = applyMemoryUpdate(
      c.db,
      c.store,
      parseMemoryUpdateRequest({
        operationId: 'op-g03-06',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'city',
        kind: 'fact',
        text,
        userAuthorized: true,
        evidenceRefs: [
          { eventId: original, quote: text, role: 'direct' },
          { eventId: d1, quote: text, role: 'support' },
          { eventId: d2, quote: text, role: 'support' },
        ],
      }),
      { owner: true, nowMs: NOW },
    );
    assert.ok(receipt.memoryId);
    const summary = evidenceSummary(c.db, receipt.memoryId, receipt.revision ?? 1);
    assert.equal(summary.total, 3);
    assert.equal(summary.independent, 1, '同一原始内容的多层派生只计一次独立证据');
  });
});

test('G03-07 血缘遍历在深层宽图上仍然有界', () => {
  withCore((c) => {
    for (let d = 0; d < 30; d += 1) {
      for (let w = 0; w < 5; w += 1) {
        addProvenanceEdge(c.db, {
          fromKind: 'event',
          fromId: `d${d}-w${w}`,
          toKind: 'event',
          toId: `d${d + 1}-w${w}`,
          relation: 'wasDerivedFrom',
          nowMs: NOW + d,
        });
      }
    }
    const counted = countQueries(c, () => traceProvenance(c.db, 'event', 'd0-w0'));
    assert.equal(counted.value.truncated, true);
    assert.equal(counted.value.truncatedReason, 'max_depth');
    assert.ok(counted.queries <= counted.value.maxDepth + 1, `遍历查询次数必须有界，实际 ${counted.queries}`);
  });
});

test('G03-08 血缘查询不阻塞常规召回：计划过程不访问血缘表', () => {
  withCore((c) => {
    const e = ingestText(c, 'k-seed', '我住在苏州');
    applyMemoryUpdate(
      c.db,
      c.store,
      parseMemoryUpdateRequest({
        operationId: 'op-g03-08',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'city',
        kind: 'fact',
        text: '我住在苏州',
        userAuthorized: true,
        evidenceRefs: [{ eventId: e, quote: '我住在苏州', role: 'direct' }],
      }),
      { owner: true, nowMs: NOW },
    );
    const req: ContextRequest = {
      sourceId: SRC,
      conversationId: CONV,
      turnKey: 't1',
      requestKey: 'r1',
      mode: 'tool',
      userText: '我之前说我住在哪，帮我确认一下',
      maxExtraTokens: 1200,
    };
    const before = countQueries(c, () => planContext(c.db, c.store, req, NOW));
    for (let i = 0; i < 500; i += 1) {
      addProvenanceEdge(c.db, { fromKind: 'event', fromId: String(e), toKind: 'event', toId: `noise-${i}`, relation: 'used', nowMs: NOW + i });
    }
    const after = countQueries(c, () => planContext(c.db, c.store, req, NOW));
    assert.equal(after.queries, before.queries, '血缘规模不得改变常规召回的查询次数');
    assert.equal(after.sql.some((s) => s.includes('provenance_edges')), false, '常规召回不得查询血缘表');
    assert.equal(after.value.blocks.length, before.value.blocks.length);
  });
});

test('G03-09 账本规模不影响常规召回的查询次数', () => {
  withCore((c) => {
    const e = ingestText(c, 'k-seed2', '我住在成都');
    applyMemoryUpdate(
      c.db,
      c.store,
      parseMemoryUpdateRequest({
        operationId: 'op-g03-09',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'city2',
        kind: 'fact',
        text: '我住在成都',
        userAuthorized: true,
        evidenceRefs: [{ eventId: e, quote: '我住在成都', role: 'direct' }],
      }),
      { owner: true, nowMs: NOW },
    );
    const req: ContextRequest = {
      sourceId: SRC,
      conversationId: CONV,
      turnKey: 't1',
      requestKey: 'r1',
      mode: 'tool',
      userText: '我之前说我住在哪，帮我确认一下',
      maxExtraTokens: 1200,
    };
    // 预置账本条目引用的真实记忆：否则它会在 before/after 之间被创建，改变被测的候选集基线。
    ledgerMemory(c);
    const before = countQueries(c, () => planContext(c.db, c.store, req, NOW));
    for (let i = 0; i < 400; i += 1) makePlan(c, `ledger-${i}`);
    const after = countQueries(c, () => planContext(c.db, c.store, req, NOW));
    assert.equal(after.queries, before.queries, '账本规模不得改变常规召回的查询次数');
  });
});

test('G03-10 清理后历史审计仍然一致：可见性记录与计划条目一起删除，无悬挂引用', () => {
  withCore((c) => {
    const old = NOW - 1_000_000;
    makePlan(c, 'audit-1', { createdMs: old, status: 'expired', visibility: 'unknown' });
    pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW });
    const dangling = c.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM recall_plan_items i LEFT JOIN recall_plans p ON p.plan_id=i.plan_id WHERE p.plan_id IS NULL',
    );
    assert.equal(dangling?.n ?? 0, 0, '不得留下悬挂的计划条目');
    const fk = c.db.all('PRAGMA foreign_key_check');
    assert.equal(fk.length, 0);
  });
});

test('G03-11 清理不删除仍被防回流依赖的来源关系（basis_json 引用）', () => {
  withCore((c) => {
    const old = NOW - 1_000_000;
    makePlan(c, 'dep-1', { createdMs: old, status: 'expired', visibility: 'unknown' });
    const e = ingestText(c, 'k-dep', '宿主回放内容');
    c.db.run('UPDATE event_source_class SET basis_json=? WHERE event_id=?', JSON.stringify({ planIds: ['dep-1'] }), e);
    const result = pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW });
    assert.equal(result.pruned, 0);
    assert.equal(result.retainedAntiBackflow, 1);
    assert.ok(findPlan(c.db, SRC, CONV, `rk-dep-1`, 'tool') !== undefined);
  });
});

test('G03-12 账本条目不随记忆版本数无界增长（单计划条目数 = 计划实际注入数）', () => {
  withCore((c) => {
    makePlan(c, 'size-1');
    const items = c.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM recall_plan_items WHERE plan_id='size-1'")!;
    assert.equal(items.n, 1);
    const total = c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plan_items')!;
    assert.equal(total.n, 1);
  });
});

test('G03-13 备份恢复与用户删除不因清理而失效（结构完整性）', () => {
  withCore((c) => {
    makePlan(c, 'bk-1', { createdMs: NOW - 1_000_000, status: 'expired', visibility: 'unknown' });
    pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW });
    const integrity = c.db.get<{ integrity_check: string }>('PRAGMA integrity_check');
    assert.equal(integrity?.integrity_check, 'ok');
    const fk = c.db.all('PRAGMA foreign_key_check');
    assert.equal(fk.length, 0);
  });
});

test('G03-14 清理预算被夹取到安全范围（1–5000）', () => {
  withCore((c) => {
    const old = NOW - 1_000_000;
    for (let i = 0; i < 3; i += 1) makePlan(c, `clamp-${i}`, { createdMs: old + i, status: 'expired', visibility: 'unknown' });
    const zero = pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW, maxPlans: 0 });
    assert.equal(zero.pruned, 1, '预算下限夹取为 1');
    const huge = pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW, maxPlans: 999_999 });
    assert.equal(huge.pruned, 2);
  });
});

test('G03-15 清理不影响仍在有效期内的计划（nowMs 语义）', () => {
  withCore((c) => {
    makePlan(c, 'future-1', { createdMs: NOW - 1_000_000, status: 'planned', visibility: 'unknown', expiresMs: NOW + 1_000_000 });
    const result = pruneRecallLedger(c.db, { sourceId: SRC, beforeMs: NOW, nowMs: NOW });
    assert.equal(result.pruned, 0);
    assert.equal(result.retainedActive, 1);
    assert.ok(findPlan(c.db, SRC, CONV, `rk-future-1`, 'tool') !== undefined);
  });
});
