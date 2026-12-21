import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { parseContextRequest } from '../../src/contracts/context';
import { parseUsageIngestRequest } from '../../src/contracts/usage';
import { ingestUsage, listUsage, summarizeUsage, type UsageRates } from '../../src/core/usage';
import { PlanCache, planWithCache } from '../../src/core/context';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 's4-fix1';
const RATES: UsageRates = {
  r1: { currency: 'CNY', perMillionMicros: { uncachedIn: 1000, cachedIn: 200, cacheWrite: 1200, outTokens: 4000 } },
};

function core(): Core {
  const root = tempRoot('umcm-s4-fix1-');
  const c = openCore(root);
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  return c;
}

function body(over: Record<string, unknown> = {}) {
  return parseUsageIngestRequest({
    sourceId: SRC,
    requestKey: 'req-1',
    attemptKey: 'att-1',
    granularity: 'attempt',
    revision: 1,
    category: 'host_chat',
    rawUsage: { nativeType: 'test' },
    normalized: { fieldSemantics: 'verified' },
    status: 'partial',
    ...over,
  });
}

/* ---------------- 反例 1：费用 ---------------- */

test('修复1 输入未知、仅输出已知时不得返回 known；未核实语义不得给完整费用', () => {
  const c = core();
  try {
    // 反例：输入 token 未知，仅输出已知
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'r-in-unknown', rateVersion: 'r1', normalized: { outTokens: 1_000_000, fieldSemantics: 'verified' }, status: 'partial' }),
      RATES,
    );
    const item = listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'r-in-unknown')!;
    assert.notEqual(item.costStatus, 'known');
    assert.equal(item.costStatus, 'partial');
    assert.equal(item.costMicros, null);
    assert.equal(item.knownCostMicros, 4000); // 已知部分单独展示（1e6 × 4000/百万）
    // 缺缓存读/缓存写分项同样不得 known
    ingestUsage(
      c.db,
      c.store,
      body({
        requestKey: 'r-partial',
        attemptKey: 'a2',
        rateVersion: 'r1',
        normalized: { uncachedIn: 1_000_000, outTokens: 0, fieldSemantics: 'verified' },
        status: 'final',
      }),
      RATES,
    );
    const p = listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'r-partial')!;
    assert.equal(p.costStatus, 'partial');
    assert.equal(p.costMicros, null);

    // 全部分项已知且语义已核实 → known
    ingestUsage(
      c.db,
      c.store,
      body({
        requestKey: 'r-full',
        attemptKey: 'a3',
        rateVersion: 'r1',
        normalized: { uncachedIn: 1_000_000, cachedIn: 0, cacheWrite: 0, outTokens: 0, fieldSemantics: 'verified', cacheWriteOverlaps: false },
        status: 'final',
      }),
      RATES,
    );
    const full = listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'r-full')!;
    assert.equal(full.costStatus, 'known');
    assert.equal(full.costMicros, 1000);

    // 未经核实的字段语义：即使分项齐全也不得给完整费用结论
    ingestUsage(
      c.db,
      c.store,
      body({
        requestKey: 'r-unverified',
        attemptKey: 'a4',
        rateVersion: 'r1',
        normalized: { uncachedIn: 10, cachedIn: 0, cacheWrite: 0, outTokens: 0, fieldSemantics: 'unverified', cacheWriteOverlaps: false },
        status: 'final',
      }),
      RATES,
    );
    const unver = listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'r-unverified')!;
    assert.equal(unver.costStatus, 'partial');
    assert.equal(unver.costMicros, null);
  } finally {
    c.close();
  }
});

test('修复1 分母组成不明确时不得给缓存命中比例', () => {
  const c = core();
  try {
    // 缓存写重叠关系未知 → 分母组成不明确
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'hit-unknown', normalized: { uncachedIn: 100, cachedIn: 50, fieldSemantics: 'verified', cacheWriteOverlaps: null } }),
      RATES,
    );
    assert.equal(listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'hit-unknown')!.cacheHitRatio, null);

    // 明确不重叠但缓存写 token 未知 → 分母仍不明确
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'hit-missing-cw', attemptKey: 'b2', normalized: { uncachedIn: 100, cachedIn: 50, fieldSemantics: 'verified', cacheWriteOverlaps: false } }),
      RATES,
    );
    assert.equal(listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'hit-missing-cw')!.cacheHitRatio, null);

    // 语义未核实 → 不给比例
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'hit-unverified', attemptKey: 'b3', normalized: { uncachedIn: 100, cachedIn: 50, fieldSemantics: 'unverified', cacheWriteOverlaps: true } }),
      RATES,
    );
    assert.equal(listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'hit-unverified')!.cacheHitRatio, null);

    // 组成明确（明确重叠，分母 = 未缓存 + 缓存）→ 给出比例
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'hit-ok', attemptKey: 'b4', normalized: { uncachedIn: 100, cachedIn: 50, fieldSemantics: 'verified', cacheWriteOverlaps: true } }),
      RATES,
    );
    const ok = listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'hit-ok')!;
    assert.ok(ok.cacheHitRatio !== null && Math.abs(ok.cacheHitRatio - 1 / 3) < 1e-9);
  } finally {
    c.close();
  }
});

/* ---------------- 反例 2：汇总 ---------------- */

test('修复2 汇总按完整分组选择：501 条物理记录全部计入，较早 aggregate 不被遗漏', () => {
  const c = core();
  try {
    // 较早的一条高层汇总（occurred_ms 最小）
    ingestUsage(
      c.db,
      c.store,
      body({
        requestKey: 'big',
        attemptKey: '@aggregate',
        granularity: 'aggregate',
        revision: 1,
        status: 'partial',
        normalized: { uncachedIn: 999_999, outTokens: 1, fieldSemantics: 'verified' },
        rawUsage: { nativeType: 'test', occurredAtMs: 1 },
      }),
      RATES,
    );
    for (let i = 0; i < 501; i += 1) {
      ingestUsage(
        c.db,
        c.store,
        body({
          requestKey: 'big',
          attemptKey: `att-${i}`,
          revision: 1,
          status: 'final',
          normalized: { uncachedIn: 1, cachedIn: 0, cacheWrite: 0, outTokens: 0, fieldSemantics: 'verified', cacheWriteOverlaps: false },
          rawUsage: { nativeType: 'test', occurredAtMs: 1000 + i },
        }),
        RATES,
      );
    }
    const summary = summarizeUsage(c.db, { limit: 10 });
    assert.equal(summary.truncated, false);
    assert.equal(summary.totalGroups, 1);
    const g = summary.groups[0]!;
    assert.equal(g.physical?.attempts, 501);
    assert.equal(g.physical?.tokens.uncachedIn, 501);
    // 较早的 aggregate 记录没有被截断丢弃
    assert.equal(g.aggregate?.rows, 1);
    assert.equal(g.aggregate?.tokens.uncachedIn, 999_999);
  } finally {
    c.close();
  }
});

test('修复2 limit 限制分组数量而非组内记录；截断必须显式报告', () => {
  const c = core();
  try {
    for (let g = 0; g < 3; g += 1) {
      for (let i = 0; i < 3; i += 1) {
        ingestUsage(
          c.db,
          c.store,
          body({
            requestKey: `req-${g}`,
            attemptKey: `att-${i}`,
            status: 'final',
            normalized: { uncachedIn: 1, cachedIn: 0, cacheWrite: 0, outTokens: 0, fieldSemantics: 'verified', cacheWriteOverlaps: false },
            rawUsage: { nativeType: 'test', occurredAtMs: 10_000 - g * 100 - i },
          }),
          RATES,
        );
      }
    }
    const page = summarizeUsage(c.db, { limit: 2 });
    assert.equal(page.groups.length, 2);
    assert.equal(page.totalGroups, 3);
    assert.equal(page.truncated, true);
    assert.match(page.note, /limit/);
    // 组内物理记录未被截断
    for (const g of page.groups) assert.equal(g.physical?.attempts, 3);
    const all = summarizeUsage(c.db, { limit: 10 });
    assert.equal(all.truncated, false);
    assert.equal(all.groups.length, 3);
  } finally {
    c.close();
  }
});

test('修复2 aggregate 只有高层汇总时不得直接标 final', () => {
  const c = core();
  try {
    const r = ingestUsage(
      c.db,
      c.store,
      body({
        requestKey: 'agg-only',
        attemptKey: '@aggregate',
        granularity: 'aggregate',
        status: 'final',
        normalized: { uncachedIn: 10, cachedIn: 0, cacheWrite: 0, outTokens: 0, fieldSemantics: 'verified', cacheWriteOverlaps: false },
      }),
      RATES,
    );
    assert.equal(r.result, 'stored');
    const stored = listUsage(c.db, { limit: 10 }).items[0]!;
    assert.equal(stored.status, 'partial');
    const g = summarizeUsage(c.db, { limit: 10 }).groups[0]!;
    assert.equal(g.coverage, 'aggregate_only');
    assert.equal(g.aggregate?.statuses.final, undefined);
    assert.equal(g.aggregate?.statuses.partial, 1);
  } finally {
    c.close();
  }
});

/* ---------------- 反例 3：保护 S2 账本 ---------------- */

test('修复3 不得用相同唯一键与更高 revision 覆盖已有 extraction 记录；身份字段不可变', () => {
  const c = core();
  try {
    // 模拟 S2 提取账本已有记录（同一唯一键）
    c.db.run(
      `INSERT INTO usage(source_id,request_key,attempt_key,granularity,revision,category,occurred_ms,status,raw_json)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      SRC,
      'req-extract',
      'att-1',
      'attempt',
      1,
      'extraction',
      1,
      'reserved',
      JSON.stringify({ v: 1, contentSha256: 'x', raw: {}, normalized: {}, derived: {} }),
    );
    assert.throws(
      () => ingestUsage(c.db, c.store, body({ requestKey: 'req-extract', attemptKey: 'att-1', revision: 2 }), RATES),
      (e: unknown) => e instanceof UmcmError && e.code === 'OPERATION_CONFLICT',
    );
    const row = c.db.get<{ category: string; revision: number }>(
      'SELECT category, revision FROM usage WHERE source_id=? AND request_key=? AND attempt_key=?',
      SRC,
      'req-extract',
      'att-1',
    );
    assert.equal(row?.category, 'extraction');
    assert.equal(row?.revision, 1);

    // 同一尝试不得随 revision 改变 category
    ingestUsage(c.db, c.store, body({ requestKey: 'req-cat', attemptKey: 'a1', category: 'host_chat', revision: 1 }), RATES);
    assert.throws(
      () => ingestUsage(c.db, c.store, body({ requestKey: 'req-cat', attemptKey: 'a1', category: 'host_embed', revision: 2 }), RATES),
      (e: unknown) => e instanceof UmcmError && e.code === 'USAGE_CONFLICT',
    );
    // granularity 同理
    assert.throws(
      () =>
        ingestUsage(
          c.db,
          c.store,
          body({ requestKey: 'req-cat', attemptKey: 'a1', granularity: 'aggregate', attemptKeyOverride: undefined, revision: 3 } as Record<string, unknown>),
          RATES,
        ),
      (e: unknown) => e instanceof UmcmError,
    );
    const kept = listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'req-cat')!;
    assert.equal(kept.category, 'host_chat');
    assert.equal(kept.granularity, 'attempt');
    assert.equal(kept.revision, 1);
    // extraction 分类仍被解析层拒绝（不得新建第二套账本）
    assert.throws(() => body({ category: 'extraction' }), (e: unknown) => e instanceof UmcmError);
  } finally {
    c.close();
  }
});

/* ---------------- 反例 4：计划身份 ---------------- */

function seedPlan(core2: Core): void {
  ingestBatch(
    core2.db,
    core2.store,
    parseBatch(batch(SRC, 'c1', [envelope(SRC, 'c1', { eventKey: 'k1', text: '我住在杭州' })])),
  );
  applyMemoryUpdate(
    core2.db,
    core2.store,
    parseMemoryUpdateRequest({
      operationId: 'op1',
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'city',
      kind: 'fact',
      text: '用户住在杭州',
      userAuthorized: true,
    }),
    { owner: true },
  );
}

function ctxReq(over: Record<string, unknown> = {}) {
  return parseContextRequest({
    sourceId: SRC,
    conversationId: 'c1',
    turnKey: 't1',
    requestKey: 'r1',
    mode: 'tool',
    userText: '杭州',
    ...over,
  });
}

test('修复4 含空格的合法 ID 不得跨来源/跨会话碰撞', () => {
  const root = tempRoot('umcm-s4-fix1-key-');
  const c = openCore(root);
  try {
    c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
    seedPlan(c);
    const cache = new PlanCache();
    // 拼接会碰撞的两组 ID：("a b","c") 与 ("a","b c")
    const k1 = cache.key('a b', 'c', 'r1', 'tool');
    const k2 = cache.key('a', 'b c', 'r1', 'tool');
    assert.notEqual(k1, k2);
    const k3 = cache.key('a b', 'c', 'r1', 'tool');
    assert.equal(k1, k3);
  } finally {
    c.close();
    removeRoot(root);
  }
});

test('修复4 同 requestKey 改变原请求预算或 contextLimit 必须 OPERATION_CONFLICT；省略预算采用所有者配置', () => {
  const root = tempRoot('umcm-s4-fix1-hash-');
  const c = openCore(root);
  try {
    c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
    seedPlan(c);
    const cache = new PlanCache();
    const big = { config: { maxExtraTokens: 8000 } };
    const base = planWithCache(c.db, c.store, cache, ctxReq({ maxExtraTokens: 2000 }), Date.now(), big);
    assert.equal(base.budget, 2000);
    // 2000 → 3000：必须冲突，不得复用旧 planId
    assert.throws(
      () => planWithCache(c.db, c.store, cache, ctxReq({ maxExtraTokens: 3000 }), Date.now(), big),
      (e: unknown) => e instanceof UmcmError && e.code === 'OPERATION_CONFLICT',
    );
    // contextLimit 变化：必须冲突
    assert.throws(
      () => planWithCache(c.db, c.store, cache, ctxReq({ maxExtraTokens: 2000, contextLimit: 4096 }), Date.now(), big),
      (e: unknown) => e instanceof UmcmError && e.code === 'OPERATION_CONFLICT',
    );
    // 相同输入仍复用原计划
    const again = planWithCache(c.db, c.store, cache, ctxReq({ maxExtraTokens: 2000 }), Date.now(), big);
    assert.equal(again.planId, base.planId);
    // 即使两者都被所有者配置夹到同一有效预算，原请求预算变化也必须冲突（不因夹取而误判为同一输入）
    const clamped = { config: { maxExtraTokens: 1200 } };
    planWithCache(c.db, c.store, cache, ctxReq({ requestKey: 'r-clamp', maxExtraTokens: 2000 }), Date.now(), clamped);
    assert.throws(
      () => planWithCache(c.db, c.store, cache, ctxReq({ requestKey: 'r-clamp', maxExtraTokens: 3000 }), Date.now(), clamped),
      (e: unknown) => e instanceof UmcmError && e.code === 'OPERATION_CONFLICT',
    );

    // 省略 maxExtraTokens：采用所有者配置（此处配置为 500），而不是默认 1200
    const cache2 = new PlanCache();
    const omitted = planWithCache(c.db, c.store, cache2, ctxReq({ requestKey: 'r2' }), Date.now(), {
      config: { maxExtraTokens: 500 },
    });
    assert.equal(omitted.budget, 500);
    // 省略与显式 1200 在所有者配置为 500 时不是同一输入
    assert.throws(
      () =>
        planWithCache(c.db, c.store, cache2, ctxReq({ requestKey: 'r2', maxExtraTokens: 1200 }), Date.now(), {
          config: { maxExtraTokens: 500 },
        }),
      (e: unknown) => e instanceof UmcmError && e.code === 'OPERATION_CONFLICT',
    );
  } finally {
    c.close();
    removeRoot(root);
  }
});
