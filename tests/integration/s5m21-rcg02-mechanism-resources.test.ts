// S5-M2.1 RC-G02：新增机制资源专项（双时间、证据聚合、来源血缘、召回账本、多轮召回、数据库修复）。
// 断言：各新增机制的访问形态均为有界/批量，不引入逐条查询、不随数据规模线性增长，
// 且不因机制叠加而影响常规召回。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, MIGRATIONS_DIR, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { migrate } from '../../src/core/migrate';
import { runDoctor } from '../../src/core/diagnostics';
import { planContext } from '../../src/core/context';
import { queryMemoriesAsOf } from '../../src/core/asof';
import { evidenceSummaries } from '../../src/core/evidence-identity';
import { addProvenanceEdge, traceProvenance } from '../../src/core/lineage';
import { persistPlan, contentFingerprint } from '../../src/core/recall-ledger';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { createMemoryAtRevision } from '../m21-fixtures';
import type { ContextRequest } from '../../src/contracts/context';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'rcg02-src';
const CONV = 'conv-rcg02';

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-rcg02-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  try {
    fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

function ingestText(c: Core, key: string, text: string): number {
  const r = ingestBatch(
    c.db,
    c.store,
    parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: key, text, actor: 'human', kind: 'user_message', phase: 'visible' })])),
  );
  return r.committed[0].eventId as number;
}

function createFact(c: Core, i: number): { memoryId: string; revision: number } {
  const text = `资源专项事实 ${i}`;
  const eventId = ingestText(c, `ev-${i}`, text);
  const receipt = applyMemoryUpdate(
    c.db,
    c.store,
    parseMemoryUpdateRequest({
      operationId: `op-${i}`,
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: `rc-${String(i).padStart(3, '0')}`,
      kind: 'fact',
      text,
      userAuthorized: true,
      evidenceRefs: [{ eventId, quote: text, role: 'direct' }],
    }),
    { owner: true, nowMs: NOW },
  );
  assert.ok(receipt.memoryId);
  return { memoryId: receipt.memoryId, revision: receipt.revision ?? 1 };
}

function countQueries<T>(c: Core, fn: () => T): { value: T; queries: number; sql: string[] } {
  const db = c.db as unknown as Record<string, unknown>;
  const all = db.all as (...args: unknown[]) => unknown;
  const get = db.get as (...args: unknown[]) => unknown;
  const run = db.run as (...args: unknown[]) => unknown;
  let queries = 0;
  const sql: string[] = [];
  const wrap = (orig: (...a: unknown[]) => unknown) =>
    function (...args: unknown[]) {
      queries += 1;
      sql.push(String(args[0]));
      return (orig as (...a: unknown[]) => unknown).apply(c.db, args);
    };
  db.all = wrap(all);
  db.get = wrap(get);
  db.run = wrap(run);
  try {
    return { value: fn(), queries, sql };
  } finally {
    db.all = all;
    db.get = get;
    db.run = run;
  }
}

test('RC-G02-01 双时间：版本状态每个版本只写一行，as-of 查询次数与记忆数量无关', () => {
  withCore((c) => {
    const refs: { memoryId: string; revision: number }[] = [];
    for (let i = 0; i < 150; i += 1) refs.push(createFact(c, i));
    const states = c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memory_version_states')!;
    assert.equal(states.n, refs.length, '每个版本恰好一行状态');
    const small = countQueries(c, () => queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 50 }));
    const large = countQueries(c, () => queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 500 }));
    assert.equal(large.value.length, 150);
    assert.equal(small.queries, large.queries, '分页大小不得改变查询次数');
    assert.ok(large.queries <= 7, `实际 ${large.queries}`); // R16 新增 1 次常数抑制控制查询（与记忆数量无关）
  });
});

test('RC-G02-02 证据聚合：200 条引用仍为固定查询次数', () => {
  withCore((c) => {
    const refs: { memoryId: string; revision: number }[] = [];
    for (let i = 0; i < 200; i += 1) refs.push(createFact(c, i));
    const counted = countQueries(c, () => evidenceSummaries(c.db, refs));
    assert.equal(counted.value.size, 200);
    assert.ok(counted.queries <= 4, `实际 ${counted.queries}`);
    assert.equal(counted.sql.some((s) => /evidence_identity_map/.test(s) && /INSERT/.test(s)), true, '身份仍需持久化');
  });
});

test('RC-G02-03 来源血缘：遍历按层批量查询，不逐节点查询', () => {
  withCore((c) => {
    // 宽图：每层 10 个节点，下一层全部可达（逐节点实现会产生数十次查询，按层实现恒为每层一次）。
    // 起点 d0-w0 位于第 0 层，深度 0..6 共 1 + 6×10 = 61 个可达节点，恰好用尽 maxDepth。
    for (let w = 0; w < 10; w += 1) {
      addProvenanceEdge(c.db, { fromKind: 'event', fromId: 'd0-w0', toKind: 'event', toId: `d1-w${w}`, relation: 'wasDerivedFrom', nowMs: NOW });
    }
    for (let d = 1; d < 6; d += 1) {
      for (let w = 0; w < 10; w += 1) {
        for (let w2 = 0; w2 < 10; w2 += 1) {
          addProvenanceEdge(c.db, { fromKind: 'event', fromId: `d${d}-w${w}`, toKind: 'event', toId: `d${d + 1}-w${w2}`, relation: 'wasDerivedFrom', nowMs: NOW + d });
        }
      }
    }
    const counted = countQueries(c, () => traceProvenance(c.db, 'event', 'd0-w0', { maxDepth: 6, maxNodes: 500, maxEdges: 1000 }));
    assert.equal(counted.value.truncated, false, '恰好在深度上限处遍历完的图不得谎报截断');
    assert.equal(counted.value.nodes.length, 61);
    assert.ok(counted.queries <= 7, `按层查询上限为 maxDepth，实际 ${counted.queries}`);
  });
});

test('RC-G02-04 召回账本：常规召回不读取账本表', () => {
  withCore((c) => {
    const fact = createFact(c, 0);
    // 账本条目必须引用真实存在的记忆版本（外键完整），不得伪造 ID。
    const block = `[记忆|${fact.memoryId}|r${fact.revision}] 资源专项事实 0`;
    persistPlan(c.db, { inputHash: 'test-input-hash',
      planId: 'rc-plan-1',
      sourceId: SRC,
      conversationId: CONV,
      turnKey: 't1',
      requestKey: 'rk1',
      mode: 'tool',
      blockSha256: createHash('sha256').update(block).digest('hex'),
      memoryRevision: c.store.memoryRevision(),
      budget: 1200,
      estimatedTokens: 64,
      tokenEstimate: 'estimated',
      items: [{ memoryId: fact.memoryId, revision: fact.revision, contentSha256: contentFingerprint('资源专项事实 0'), blockSha256: createHash('sha256').update(block).digest('hex'), charLen: 8, estimatedTokens: 8, itemStatus: 'selected' }],
      nowMs: NOW,
    });
    const req: ContextRequest = { sourceId: SRC, conversationId: CONV, turnKey: 't2', requestKey: 'r2', mode: 'tool', userText: '资源专项事实 0，帮我确认一下', maxExtraTokens: 1200 };
    const counted = countQueries(c, () => planContext(c.db, c.store, req, NOW));
    assert.equal(counted.sql.some((s) => /recall_plans|recall_plan_items/.test(s)), false, '计划过程不得读取召回账本');
    assert.equal(counted.value.blocks.length >= 0, true);
  });
});

test('RC-G02-05 多轮召回：8 轮计划每轮查询次数恒定，且不写入任何持久化状态', () => {
  withCore((c) => {
    for (let i = 0; i < 20; i += 1) createFact(c, i);
    const snapshot = (): string =>
      JSON.stringify({
        events: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM events')!.n,
        memories: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories')!.n,
        plans: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plans')!.n,
        edges: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM provenance_edges')!.n,
        revision: c.store.memoryRevision(),
      });
    const before = snapshot();
    const perRound: number[] = [];
    for (let round = 0; round < 8; round += 1) {
      const req: ContextRequest = {
        sourceId: SRC,
        conversationId: CONV,
        turnKey: `turn-${round}`,
        requestKey: `req-${round}`,
        mode: 'tool',
        userText: `第 ${round} 轮：资源专项事实 ${round}，帮我确认一下`,
        maxExtraTokens: 1200,
      };
      perRound.push(countQueries(c, () => planContext(c.db, c.store, req, NOW)).queries);
    }
    assert.equal(new Set(perRound).size, 1, `每轮查询次数必须恒定：${perRound.join(',')}`);
    assert.equal(snapshot(), before, '多轮召回不得写入持久化状态');
  });
});

test('RC-G02-06 多轮召回不产生账本与血缘的隐式增长', () => {
  withCore((c) => {
    for (let i = 0; i < 5; i += 1) createFact(c, i);
    const edgesBefore = c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM provenance_edges')!.n;
    const plansBefore = c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plans')!.n;
    for (let round = 0; round < 8; round += 1) {
      planContext(
        c.db,
        c.store,
        { sourceId: SRC, conversationId: CONV, turnKey: `t${round}`, requestKey: `r${round}`, mode: 'tool', userText: `第 ${round} 轮，帮我确认一下`, maxExtraTokens: 1200 },
        NOW,
      );
    }
    // 多轮召回不得产生账本与血缘的隐式增长：轮次前后快照必须完全一致。
    assert.equal(c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plans')!.n, plansBefore, '多轮召回不得写入账本');
    assert.equal(plansBefore, 0, '本用例不预置账本');
    assert.equal(c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM provenance_edges')!.n, edgesBefore, '多轮召回不得新增血缘边');
    assert.equal(c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM evidence_identity_map')!.n > 0, true, '证据身份仍按写入路径持久化');
  });
});

test('RC-G02-07 数据库完整性：doctor 全部检查通过', () => {
  withCore((c) => {
    for (let i = 0; i < 30; i += 1) createFact(c, i);
    const report = runDoctor(c.db, c.store, c.blobs, c.pragmas, c.sqlSha256, true);
    const failed = report.checks.filter((k) => !k.ok);
    assert.deepEqual(failed, [], `doctor 存在失败项：${JSON.stringify(failed)}`);
    assert.equal(c.db.get<{ integrity_check: string }>('PRAGMA integrity_check')?.integrity_check, 'ok');
    assert.equal(c.db.all('PRAGMA foreign_key_check').length, 0);
  });
});

test('RC-G02-08 重复迁移幂等且不产生额外数据', () => {
  withCore((c) => {
    createFact(c, 0);
    const before = JSON.stringify({
      memories: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories')!.n,
      states: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memory_version_states')!.n,
      meta: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta')!.n,
      sqlSha256: c.sqlSha256,
    });
    const counted = countQueries(c, () => migrate(c.db, MIGRATIONS_DIR));
    const after = JSON.stringify({
      memories: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories')!.n,
      states: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memory_version_states')!.n,
      meta: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM meta')!.n,
      sqlSha256: counted.value.sqlSha256,
    });
    assert.equal(after, before, '重复迁移不得改变数据');
    assert.ok(counted.queries <= 60, `重复迁移查询次数应有界，实际 ${counted.queries}`);
  });
});

test('RC-G02-09 机制叠加不放大常规召回成本（账本+血缘+双时间同时存在）', () => {
  withCore((c) => {
    const facts: { memoryId: string; revision: number }[] = [];
    for (let i = 0; i < 40; i += 1) {
      const m = createFact(c, i);
      facts.push(m);
      addProvenanceEdge(c.db, { fromKind: 'event', fromId: `ev-${i}`, toKind: 'memory_version', toId: `${m.memoryId}@${m.revision}`, relation: 'wasGeneratedBy', nowMs: NOW });
    }
    for (let i = 0; i < 50; i += 1) {
      // 账本条目引用真实存在的记忆版本（外键完整），不得伪造 ID。
      const ref = facts[i % facts.length]!;
      const block = `[记忆|${ref.memoryId}|r${ref.revision}] 资源专项事实 ${i}`;
      persistPlan(c.db, { inputHash: 'test-input-hash',
        planId: `rc-plan-${i}`,
        sourceId: SRC,
        conversationId: CONV,
        turnKey: `t${i}`,
        requestKey: `rk${i}`,
        mode: 'tool',
        blockSha256: createHash('sha256').update(block).digest('hex'),
        memoryRevision: c.store.memoryRevision(),
        budget: 1200,
        estimatedTokens: 64,
        tokenEstimate: 'estimated',
        items: [{ memoryId: ref.memoryId, revision: ref.revision, contentSha256: contentFingerprint(`资源专项事实 ${i}`), blockSha256: createHash('sha256').update(block).digest('hex'), charLen: 10, estimatedTokens: 8, itemStatus: 'selected' }],
        nowMs: NOW,
      });
    }
    const req: ContextRequest = { sourceId: SRC, conversationId: CONV, turnKey: 'tx', requestKey: 'rx', mode: 'tool', userText: '资源专项事实 7，帮我确认一下', maxExtraTokens: 1200 };
    const counted = countQueries(c, () => planContext(c.db, c.store, req, NOW));
    assert.ok(counted.queries <= 30, `机制叠加后常规召回查询次数仍应有界，实际 ${counted.queries}`);
    assert.equal(counted.sql.some((s) => /provenance_edges|recall_plans/.test(s)), false);
  });
});

test('RC-G02-10 事件与 payload 保持 1:1，不因机制新增而出现悬挂', () => {
  withCore((c) => {
    for (let i = 0; i < 50; i += 1) ingestText(c, `p-${i}`, `事件 ${i}`);
    const missing = c.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM events e LEFT JOIN event_payloads p ON p.event_id=e.id WHERE p.event_id IS NULL',
    );
    assert.equal(missing?.n ?? 0, 0);
  });
});

test('RC-G02-11 分类表覆盖全部事件（来源分类不漏行）', () => {
  withCore((c) => {
    for (let i = 0; i < 40; i += 1) ingestText(c, `c-${i}`, `分类事件 ${i}`);
    const unclassified = c.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM events e LEFT JOIN event_source_class s ON s.event_id=e.id WHERE s.event_id IS NULL',
    );
    assert.equal(unclassified?.n ?? 0, 0);
  });
});

test('RC-G02-12 as-of 与常规召回共用批量证据路径，不重复查询', () => {
  withCore((c) => {
    const refs: { memoryId: string; revision: number }[] = [];
    for (let i = 0; i < 30; i += 1) refs.push(createFact(c, i));
    const counted = countQueries(c, () => queryMemoriesAsOf(c.db, { asOfMs: NOW + 1000, limit: 30 }));
    const evidenceQueries = counted.sql.filter((s) => /memory_sources|memory_evidence_members|event_source_class/.test(s));
    assert.ok(evidenceQueries.length <= 3, `证据查询必须批量：${evidenceQueries.length}`);
  });
});
