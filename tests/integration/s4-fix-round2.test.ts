import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, tempRoot, type Core } from '../helpers';
import { parseUsageIngestRequest } from '../../src/contracts/usage';
import { ingestUsage, listUsage, summarizeUsage, usageOverview, type UsageRates } from '../../src/core/usage';

const SRC = 's4-fix2';
const RATES: UsageRates = {
  r1: { currency: 'CNY', perMillionMicros: { uncachedIn: 1000, cachedIn: 200, cacheWrite: 1200, outTokens: 4000 } },
};

function core(): Core {
  const root = tempRoot('umcm-s4-fix2-');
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

/* ---------------- 反例 1：deriveTotalIn ---------------- */

test('修复1 缓存写明确不重叠但数量未知、或分区语义不明确时不得给出精确总输入', () => {
  const c = core();
  try {
    // 验收反例：uncachedIn=100、cachedIn=50、cacheWrite=null、cacheWriteOverlaps=false、verified → 不得返回 150
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'r-a', normalized: { uncachedIn: 100, cachedIn: 50, fieldSemantics: 'verified', cacheWriteOverlaps: false } }),
      RATES,
    );
    assert.equal(listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'r-a')!.totalIn, null);

    // 分区语义不明确（重叠关系未给出），即使缓存写已知也不得给精确总输入
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'r-b', attemptKey: 'a2', normalized: { uncachedIn: 100, cachedIn: 50, cacheWrite: 30, fieldSemantics: 'verified' } }),
      RATES,
    );
    assert.equal(listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'r-b')!.totalIn, null);

    // 明确不重叠且数量已知：可以求和
    ingestUsage(
      c.db,
      c.store,
      body({
        requestKey: 'r-c',
        attemptKey: 'a3',
        normalized: { uncachedIn: 100, cachedIn: 50, cacheWrite: 30, fieldSemantics: 'verified', cacheWriteOverlaps: false },
      }),
      RATES,
    );
    assert.equal(listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'r-c')!.totalIn, 180);

    // 明确重叠：缓存写已含在输入分项内，不重复计入（数量未知也可给出精确总输入）
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'r-d', attemptKey: 'a4', normalized: { uncachedIn: 100, cachedIn: 50, fieldSemantics: 'verified', cacheWriteOverlaps: true } }),
      RATES,
    );
    assert.equal(listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'r-d')!.totalIn, 150);
  } finally {
    c.close();
  }
});

/* ---------------- 反例 2：sumCosts 顺序无关 ---------------- */

test('修复2 分组费用状态与遍历顺序无关；没有可计算费用时不得描述成已知零', () => {
  const c = core();
  try {
    // 同一组内：一条 partial（已知 4000 微单位）、一条 unknown（无任何可计算费用）
    const partialRow = (requestKey: string, attemptKey: string, occurredAtMs: number) =>
      body({
        requestKey,
        attemptKey,
        rateVersion: 'r1',
        status: 'partial',
        normalized: { outTokens: 1_000_000, fieldSemantics: 'verified' },
        rawUsage: { nativeType: 'test', occurredAtMs },
      });
    const unknownRow = (requestKey: string, attemptKey: string, occurredAtMs: number) =>
      body({
        requestKey,
        attemptKey,
        rateVersion: 'r1',
        status: 'unknown',
        normalized: { fieldSemantics: 'verified' },
        rawUsage: { nativeType: 'test', occurredAtMs },
      });

    // 组 A：partial 在前（occurred 更晚）
    ingestUsage(c.db, c.store, partialRow('order-a', 'p1', 2000), RATES);
    ingestUsage(c.db, c.store, unknownRow('order-a', 'u1', 1000), RATES);
    // 组 B：unknown 在前（occurred 更晚），仅交换顺序
    ingestUsage(c.db, c.store, unknownRow('order-b', 'u1', 2000), RATES);
    ingestUsage(c.db, c.store, partialRow('order-b', 'p1', 1000), RATES);

    const groups = summarizeUsage(c.db, { limit: 10 }).groups;
    const a = groups.find((g) => g.requestKey === 'order-a')!.physical!.cost[0]!;
    const b = groups.find((g) => g.requestKey === 'order-b')!.physical!.cost[0]!;
    assert.equal(a.status, b.status);
    assert.equal(a.knownCostMicros, b.knownCostMicros);
    assert.equal(a.costMicros, b.costMicros);
    assert.equal(a.status, 'partial');
    assert.equal(a.knownCostMicros, 4000);
    assert.equal(a.costMicros, null);

    // 整组没有任何可计算费用：未知就是未知，不得给出「已知 0」
    ingestUsage(c.db, c.store, unknownRow('order-c', 'u1', 2000), RATES);
    ingestUsage(c.db, c.store, unknownRow('order-c', 'u2', 1000), RATES);
    const cc = summarizeUsage(c.db, { limit: 10 }).groups.find((g) => g.requestKey === 'order-c')!.physical!.cost[0]!;
    assert.equal(cc.status, 'unknown');
    assert.equal(cc.costMicros, null);
    assert.equal(cc.knownCostMicros, null);
  } finally {
    c.close();
  }
});

/* ---------------- 反例 3：usageOverview 复用既有账本状态 ---------------- */

test('修复3 缺少 derived.costStatus 的 S2 extraction 旧记录按账本状态计入未知费用', () => {
  const c = core();
  try {
    // S2 提取账本旧记录：raw_json 没有 derived，账本未记录任何费用
    c.db.run(
      `INSERT INTO usage(source_id,request_key,attempt_key,granularity,revision,category,occurred_ms,status,raw_json)
       VALUES(?,?,?,?,?,?,?,?,?)`,
      SRC,
      's2-old-unknown',
      'att-1',
      'attempt',
      1,
      'extraction',
      1,
      'reserved',
      JSON.stringify({ v: 1, raw: { note: 's2 legacy' }, normalized: {} }),
    );
    // 另一条旧记录：账本已记录费用（cost_micros 非空）→ 不计入未知
    c.db.run(
      `INSERT INTO usage(source_id,request_key,attempt_key,granularity,revision,category,occurred_ms,status,cost_micros,raw_json)
       VALUES(?,?,?,?,?,?,?,?,?,?)`,
      SRC,
      's2-old-known',
      'att-1',
      'attempt',
      1,
      'extraction',
      2,
      'final',
      1234,
      JSON.stringify({ v: 1, raw: { note: 's2 legacy' }, normalized: {} }),
    );
    const before = c.db.get<{ raw_json: string; cost_micros: number | null; category: string }>(
      'SELECT raw_json, cost_micros, category FROM usage WHERE request_key=?',
      's2-old-unknown',
    );
    const overview = usageOverview(c.db);
    assert.equal(overview.rows, 2);
    assert.equal(overview.unknownCostRows, 1);
    assert.equal(overview.partialCostRows, 0);
    // 未迁移、未修改 S2 原有数据
    const after = c.db.get<{ raw_json: string; cost_micros: number | null; category: string }>(
      'SELECT raw_json, cost_micros, category FROM usage WHERE request_key=?',
      's2-old-unknown',
    );
    assert.deepEqual(after, before);
  } finally {
    c.close();
  }
});
