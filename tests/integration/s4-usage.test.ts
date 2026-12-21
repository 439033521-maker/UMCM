import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, startTestServer, call, registerTestSource, type Core } from '../helpers';
import { parseUsageIngestRequest } from '../../src/contracts/usage';
import { ingestUsage, listUsage, summarizeUsage, type UsageRates } from '../../src/core/usage';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 's4-usage';

const RATES: UsageRates = {
  r1: { currency: 'CNY', perMillionMicros: { uncachedIn: 1000, cachedIn: 200, cacheWrite: 1200, outTokens: 4000 } },
  r2: { currency: 'USD', perMillionMicros: { uncachedIn: 500, outTokens: 2000 } },
};

function core(): Core {
  const root = tempRoot('umcm-s4-usage-');
  const c = openCore(root);
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  return c;
}

function body(over: Record<string, unknown> = {}): ReturnType<typeof parseUsageIngestRequest> {
  return parseUsageIngestRequest({
    sourceId: SRC,
    requestKey: 'req-1',
    attemptKey: 'att-1',
    granularity: 'attempt',
    revision: 1,
    category: 'host_chat',
    rawUsage: { nativeType: 'test' },
    normalized: { uncachedIn: 100, cachedIn: 50, outTokens: 20, fieldSemantics: 'verified', cacheWriteOverlaps: null },
    status: 'partial',
    ...over,
  });
}

test('C02 同物理尝试：更高 revision 覆盖（不相加）、同 revision 同内容 duplicate、异内容冲突、旧 revision 忽略', () => {
  const c = core();
  try {
    const first = ingestUsage(c.db, c.store, body(), RATES);
    assert.equal(first.result, 'stored');
    // 流式累计：revision 2 覆盖而不是与 revision 1 相加
    const second = ingestUsage(
      c.db,
      c.store,
      body({ revision: 2, status: 'final', normalized: { uncachedIn: 300, cachedIn: 60, outTokens: 40, fieldSemantics: 'verified' } }),
      RATES,
    );
    assert.equal(second.result, 'updated');
    const items = listUsage(c.db, { limit: 10 }).items;
    assert.equal(items.length, 1);
    assert.equal(items[0]?.revision, 2);
    assert.equal(items[0]?.uncachedIn, 300);
    assert.equal(items[0]?.outTokens, 40);
    // 同 revision 同内容
    const dup = ingestUsage(
      c.db,
      c.store,
      body({ revision: 2, status: 'final', normalized: { uncachedIn: 300, cachedIn: 60, outTokens: 40, fieldSemantics: 'verified' } }),
      RATES,
    );
    assert.equal(dup.result, 'duplicate');
    // 同 revision 异内容
    assert.throws(
      () =>
        ingestUsage(
          c.db,
          c.store,
          body({ revision: 2, status: 'final', normalized: { uncachedIn: 999, fieldSemantics: 'verified' } }),
          RATES,
        ),
      (e: unknown) => e instanceof UmcmError && e.code === 'USAGE_CONFLICT',
    );
    // 旧 revision 忽略，不回退
    const older = ingestUsage(c.db, c.store, body({ revision: 1 }), RATES);
    assert.equal(older.result, 'older');
    assert.equal(listUsage(c.db, { limit: 10 }).items[0]?.uncachedIn, 300);
  } finally {
    c.close();
  }
});

test('C02 物理重试独立计量；聚合与物理不相加', () => {
  const c = core();
  try {
    ingestUsage(c.db, c.store, body({ attemptKey: 'att-1', normalized: { uncachedIn: 100, outTokens: 10, fieldSemantics: 'verified' } }), RATES);
    ingestUsage(c.db, c.store, body({ attemptKey: 'att-2', normalized: { uncachedIn: 200, outTokens: 20, fieldSemantics: 'verified' } }), RATES);
    let summary = summarizeUsage(c.db, { limit: 10 }).groups[0]!;
    assert.equal(summary.coverage, 'attempt_only');
    assert.equal(summary.selected, 'attempt');
    assert.equal(summary.physical?.attempts, 2);
    assert.equal(summary.physical?.tokens.uncachedIn, 300);
    assert.equal(summary.aggregate, null);
    assert.equal(summary.total, null);

    // 加入高层汇总：无法证明物理覆盖完整 → 分别展示，不给总额
    ingestUsage(
      c.db,
      c.store,
      body({
        attemptKey: '@aggregate',
        granularity: 'aggregate',
        status: 'partial',
        normalized: { uncachedIn: 1000, outTokens: 100, fieldSemantics: 'verified', attemptCoverage: 'unverified' },
      }),
      RATES,
    );
    summary = summarizeUsage(c.db, { limit: 10 }).groups[0]!;
    assert.equal(summary.coverage, 'unproven');
    assert.equal(summary.selected, null);
    assert.equal(summary.physical?.tokens.uncachedIn, 300);
    assert.equal(summary.aggregate?.tokens.uncachedIn, 1000);
    assert.equal(summary.total, null);

    // 证明物理覆盖完整（声明尝试数=实际行数、覆盖已核实、全部 final）→ 仅采用物理记录
    ingestUsage(
      c.db,
      c.store,
      body({
        attemptKey: 'att-1',
        revision: 2,
        status: 'final',
        normalized: { uncachedIn: 100, outTokens: 10, fieldSemantics: 'verified' },
      }),
      RATES,
    );
    ingestUsage(
      c.db,
      c.store,
      body({
        attemptKey: 'att-2',
        revision: 2,
        status: 'final',
        normalized: { uncachedIn: 200, outTokens: 20, fieldSemantics: 'verified' },
      }),
      RATES,
    );
    ingestUsage(
      c.db,
      c.store,
      body({
        attemptKey: '@aggregate',
        granularity: 'aggregate',
        revision: 2,
        status: 'partial',
        normalized: {
          uncachedIn: 1000,
          outTokens: 100,
          fieldSemantics: 'verified',
          attemptsDeclared: 2,
          attemptCoverage: 'verified',
        },
      }),
      RATES,
    );
    summary = summarizeUsage(c.db, { limit: 10 }).groups[0]!;
    assert.equal(summary.coverage, 'proven_complete');
    assert.equal(summary.selected, 'attempt');
  } finally {
    c.close();
  }
});

test('C02 缓存分项：未核实字段语义不计算总输入与缓存命中', () => {
  const c = core();
  try {
    ingestUsage(
      c.db,
      c.store,
      body({ normalized: { uncachedIn: 100, cachedIn: 50, cacheWrite: 30, outTokens: 20, fieldSemantics: 'unverified' } }),
      RATES,
    );
    let item = listUsage(c.db, { limit: 1 }).items[0]!;
    assert.equal(item.totalIn, null);
    assert.equal(item.cacheHitRatio, null);
    assert.equal(item.cachedIn, 50);

    // 语义已核实且 cache_write 明确不重叠：total_in = uncached + cached + cache_write
    ingestUsage(
      c.db,
      c.store,
      body({
        revision: 2,
        normalized: { uncachedIn: 100, cachedIn: 50, cacheWrite: 30, outTokens: 20, fieldSemantics: 'verified', cacheWriteOverlaps: false },
      }),
      RATES,
    );
    item = listUsage(c.db, { limit: 1 }).items[0]!;
    assert.equal(item.totalIn, 180);
    assert.ok(item.cacheHitRatio !== null && item.cacheHitRatio > 0);

    // 重叠关系未知：不猜
    ingestUsage(
      c.db,
      c.store,
      body({
        revision: 3,
        normalized: { uncachedIn: 100, cachedIn: 50, cacheWrite: 30, outTokens: 20, fieldSemantics: 'verified', cacheWriteOverlaps: null },
      }),
      RATES,
    );
    assert.equal(listUsage(c.db, { limit: 1 }).items[0]?.totalIn, null);
  } finally {
    c.close();
  }
});

test('C02 未知用量保持 null（不写 0）；不同币种不相加；费用为整数微单位', () => {
  const c = core();
  try {
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'req-unknown', normalized: { uncachedIn: null, cachedIn: null, outTokens: null }, status: 'unknown' }),
      RATES,
    );
    const unknown = listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'req-unknown')!;
    assert.equal(unknown.uncachedIn, null);
    assert.equal(unknown.outTokens, null);
    assert.equal(unknown.costMicros, null);
    assert.equal(unknown.costStatus, 'unknown');
    const group = summarizeUsage(c.db, { limit: 10 }).groups.find((g) => g.requestKey === 'req-unknown')!;
    assert.deepEqual(group.physical?.tokens.unknownComponents.sort(), ['cachedIn', 'cacheWrite', 'outTokens', 'totalIn', 'uncachedIn'].sort());

    // 同一逻辑请求里出现两种币种：分别呈现，不相加
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'req-fx', attemptKey: 'a1', rateVersion: 'r1', normalized: { uncachedIn: 1_000_000, outTokens: 0, fieldSemantics: 'verified' }, status: 'final' }),
      RATES,
    );
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'req-fx', attemptKey: 'a2', rateVersion: 'r2', normalized: { uncachedIn: 1_000_000, outTokens: 0, fieldSemantics: 'verified' }, status: 'final' }),
      RATES,
    );
    const fx = summarizeUsage(c.db, { limit: 10 }).groups.find((g) => g.requestKey === 'req-fx')!;
    const currencies = (fx.physical?.cost ?? []).map((x) => x.currency).sort();
    assert.deepEqual(currencies, ['CNY', 'USD']);
    const cny = fx.physical?.cost.find((x) => x.currency === 'CNY')!;
    // r1 为缓存读/缓存写配置了价格，而这两项 token 未知：只能报可计算部分，不得给完整费用。
    assert.equal(cny.costMicros, null);
    assert.equal(cny.knownCostMicros, 1000); // 1e6 token × 1000 微单位/百万 = 1000 微单位（整数）
    assert.equal(cny.status, 'partial');
    const usd = fx.physical?.cost.find((x) => x.currency === 'USD')!;
    // r2 只为未缓存输入与输出定价，且这两项均已知、语义已核实：费用完整。
    assert.equal(usd.costMicros, 500);
    assert.equal(usd.status, 'known');

    // 未配置价格：费用未知，不当作 0
    ingestUsage(
      c.db,
      c.store,
      body({ requestKey: 'req-noprice', rateVersion: 'r-missing', normalized: { uncachedIn: 10, outTokens: 5, fieldSemantics: 'verified' } }),
      RATES,
    );
    const noPrice = listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'req-noprice')!;
    assert.equal(noPrice.costMicros, null);
    assert.equal(noPrice.costStatus, 'unknown');

    // 分项不全（缓存写缺价）：只报可计算部分
    ingestUsage(
      c.db,
      c.store,
      body({
        requestKey: 'req-partial',
        rateVersion: 'r2',
        normalized: { uncachedIn: 1_000_000, cachedIn: 500_000, outTokens: 0, fieldSemantics: 'verified' },
      }),
      RATES,
    );
    const partial = listUsage(c.db, { limit: 10 }).items.find((i) => i.requestKey === 'req-partial')!;
    assert.equal(partial.costStatus, 'partial');
    assert.equal(partial.costMicros, null);
    assert.equal(partial.knownCostMicros, 500);
  } finally {
    c.close();
  }
});

test('C02 不建设第二套提取账本：extraction 分类被拒绝，S2 预留/结算不受影响', () => {
  const c = core();
  try {
    assert.throws(
      () => body({ category: 'extraction' }),
      (e: unknown) => e instanceof UmcmError && e.code === 'INVALID_INPUT',
    );
    // 聚合行必须使用 @aggregate；物理行不得使用
    assert.throws(() => body({ granularity: 'aggregate', attemptKey: 'att-1' }), (e: unknown) => e instanceof UmcmError);
    assert.throws(() => body({ granularity: 'attempt', attemptKey: '@aggregate' }), (e: unknown) => e instanceof UmcmError);
    // 物理尝试标识不得缺省
    assert.throws(() => body({ attemptKey: '' }), (e: unknown) => e instanceof UmcmError);
    const extractionRows = c.db.get<{ n: number }>("SELECT COUNT(*) n FROM usage WHERE category='extraction'");
    assert.equal(extractionRows?.n, 0);
  } finally {
    c.close();
  }
});

test('C02 HTTP：POST /v1/usage 摄入；列表与汇总仅所有者可读', async () => {
  const root = tempRoot('umcm-s4-usage-http-');
  const s = await startTestServer(root);
  try {
    await registerTestSource(s.base, s.secrets.adapterToken, SRC);
    const post = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/usage', {
      sourceId: SRC,
      requestKey: 'req-http',
      attemptKey: 'att-http',
      granularity: 'attempt',
      revision: 1,
      category: 'host_chat',
      rawUsage: { nativeType: 'usage/test' },
      normalized: { uncachedIn: 10, outTokens: 2, fieldSemantics: 'unverified' },
      status: 'partial',
    });
    assert.equal(post.status, 200);
    assert.equal(post.json.data.result, 'stored');

    // 未知字段拒绝
    const bad = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/usage', {
      sourceId: SRC,
      requestKey: 'req-http',
      attemptKey: 'att-http',
      granularity: 'attempt',
      revision: 2,
      category: 'host_chat',
      rawUsage: {},
      normalized: {},
      status: 'partial',
      extra: 1,
    });
    assert.equal(bad.status, 400);

    const denied = await call(s.base, s.secrets.adapterToken, 'GET', '/v1/usage');
    assert.equal(denied.status, 401);
    const list = await call(s.base, s.secrets.ownerToken, 'GET', '/v1/usage?limit=10');
    assert.equal(list.status, 200);
    assert.equal(list.json.data.items.length, 1);
    const summary = await call(s.base, s.secrets.ownerToken, 'GET', '/v1/usage/summary');
    assert.equal(summary.status, 200);
    assert.equal(summary.json.data.groups[0].coverage, 'attempt_only');

    const status = await call(s.base, s.secrets.adapterToken, 'GET', '/v1/status');
    assert.equal(status.status, 200);
    assert.equal(status.json.data.usage.rows, 1);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});
