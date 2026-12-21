import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, tempRoot, removeRoot, envelope, batch, call, registerTestSource } from '../helpers';
import { SCAN_LIMITS } from '../../src/core/search';

const SRC = 'src-scan';
const CONV = 'conv-scan';

function withLimits<T>(patch: Partial<typeof SCAN_LIMITS>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...SCAN_LIMITS };
  Object.assign(SCAN_LIMITS, patch);
  return fn().finally(() => {
    Object.assign(SCAN_LIMITS, saved);
  });
}

test('续扫1：普通检索达到扫描上限时给出基于最后扫描位置的 nextCursor，并可继续扫描', async () => {
  const root = tempRoot('umcm-cont-main-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    // 200 条「FTS 候选但原文核对失败」的事件（标点打断精确子串），用于制造主检索扫描上限
    const events = [];
    for (let i = 0; i < 200; i += 1) {
      events.push(
        envelope(SRC, CONV, { eventKey: `n${i}`, text: `噪声${i}目标关键词，命中`, occurredAtMs: 1000 + i }),
      );
    }
    events.push(envelope(SRC, CONV, { eventKey: 'hit', text: '目标关键词命中', occurredAtMs: 5000 }));
    for (let i = 0; i < events.length; i += 50) {
      const r = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, events.slice(i, i + 50)));
      assert.equal(r.status, 200);
    }

    // 同时压低子串兜底上限，确保命中只能靠主检索游标续扫得到
    await withLimits({ main: 100, substring: 1, page: 2 }, async () => {
      const p1 = await call(s.base, t, 'POST', '/v1/history/search', { query: '目标关键词命中', limit: 5 });
      assert.equal(p1.status, 200);
      assert.equal(p1.json.data.items.length, 0);
      assert.equal(p1.json.data.scanTruncated, true);
      assert.ok(p1.json.data.nextCursor, '达到上限必须给出继续游标');

      const p2 = await call(s.base, t, 'POST', '/v1/history/search', {
        query: '目标关键词命中',
        limit: 5,
        cursor: p1.json.data.nextCursor,
      });
      assert.equal(p2.status, 200);
      assert.equal(p2.json.data.items.length, 1);
      assert.equal(p2.json.data.items[0].eventRef.eventKey, 'hit');
      assert.equal(p2.json.data.items[0].matchedVia, 'index');
    });

    // 不受限：一次取回
    const full = await call(s.base, t, 'POST', '/v1/history/search', { query: '目标关键词命中', limit: 5 });
    assert.equal(full.json.data.items.length, 1);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('续扫2：unindexedTail 达到扫描上限时给出 nextCursor，并可继续扫尾', async () => {
  const root = tempRoot('umcm-cont-tail-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const head = `HEADTOKEN ${'a'.repeat(70000)}`;
    const events = [1, 2, 3, 4, 5].map((i) =>
      envelope(SRC, CONV, { eventKey: `big${i}`, text: `${head}尾部关键词${i}`, occurredAtMs: 100 + i }),
    );
    const r = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, events));
    assert.equal(r.status, 200);

    await withLimits({ page: 2, tail: 2 }, async () => {
      const p1 = await call(s.base, t, 'POST', '/v1/history/search', {
        query: '尾部关键词',
        limit: 10,
        scanUnindexedTail: true,
      });
      assert.equal(p1.json.data.items.length, 0);
      assert.equal(p1.json.data.unindexedTail.truncated, true);
      assert.ok(p1.json.data.unindexedTail.nextCursor, '扫尾达到上限必须给出继续游标');
      const got = new Set(p1.json.data.unindexedTail.items.map((i: any) => i.eventRef.eventKey));

      let cursor = p1.json.data.unindexedTail.nextCursor;
      for (let guard = 0; guard < 10 && cursor !== undefined; guard += 1) {
        const pn = await call(s.base, t, 'POST', '/v1/history/search', {
          query: '尾部关键词',
          limit: 10,
          scanUnindexedTail: true,
          tailCursor: cursor,
        });
        for (const it of pn.json.data.unindexedTail.items) got.add(it.eventRef.eventKey);
        cursor = pn.json.data.unindexedTail.nextCursor;
      }
      assert.deepEqual([...got].sort(), ['big1', 'big2', 'big3', 'big4', 'big5']);
    });
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('续扫3：auditScan 达到扫描上限时给出 nextCursor，并可继续扫描', async () => {
  const root = tempRoot('umcm-cont-audit-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const events = [1, 2, 3, 4, 5].map((i) =>
      envelope(SRC, CONV, { eventKey: `st${i}`, text: `暂存审计内容${i}`, phase: 'staging', occurredAtMs: 100 + i }),
    );
    const r = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, events));
    assert.equal(r.status, 200);

    await withLimits({ page: 2, audit: 2 }, async () => {
      const p1 = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/search', {
        query: '暂存审计内容',
        audit: true,
        limit: 10,
      });
      assert.equal(p1.json.data.auditScan.truncated, true);
      assert.ok(p1.json.data.auditScan.nextCursor, '审计扫描达到上限必须给出继续游标');
      const got = new Set(p1.json.data.auditScan.items.map((i: any) => i.eventRef.eventKey));

      let cursor = p1.json.data.auditScan.nextCursor;
      for (let guard = 0; guard < 10 && cursor !== undefined; guard += 1) {
        const pn = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/search', {
          query: '暂存审计内容',
          audit: true,
          limit: 10,
          auditCursor: cursor,
        });
        for (const it of pn.json.data.auditScan.items) got.add(it.eventRef.eventKey);
        cursor = pn.json.data.auditScan.nextCursor;
      }
      assert.deepEqual([...got].sort(), ['st1', 'st2', 'st3', 'st4', 'st5']);
    });
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('§6.1 英文精确子串：foobar 可被 foo / bar / oba 命中', async () => {
  const root = tempRoot('umcm-substr-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [
        envelope(SRC, CONV, { eventKey: 'e1', text: 'foobar', occurredAtMs: 100 }),
        envelope(SRC, CONV, { eventKey: 'e2', text: '学习C++编程', occurredAtMs: 101 }),
      ]),
    );

    for (const [query, expected] of [
      ['foo', 1],
      ['bar', 1],
      ['oba', 1],
      ['foobar', 1],
      ['baz', 0],
    ] as [string, number][]) {
      const r = await call(s.base, t, 'POST', '/v1/history/search', { query, limit: 10 });
      assert.equal(r.status, 200, query);
      assert.equal(r.json.data.items.length, expected, `query=${query}`);
    }
    // 整词命中走索引，不触发子串扫描
    const indexed = await call(s.base, t, 'POST', '/v1/history/search', { query: 'foobar', limit: 10 });
    assert.equal(indexed.json.data.substringScan, undefined);
    assert.equal(indexed.json.data.items[0].matchedVia, 'index');
    // 子串命中标注来源
    const sub = await call(s.base, t, 'POST', '/v1/history/search', { query: 'foo', limit: 10 });
    assert.equal(sub.json.data.substringScan.trigger, 'no_index_hit');
    assert.equal(sub.json.data.items[0].matchedVia, 'substring_scan');

    // 技术词边界保护仍然有效：子串扫描不得把 C 命中到 C++
    const tech = await call(s.base, t, 'POST', '/v1/history/search', { query: 'C', limit: 10 });
    assert.equal(tech.json.data.items.length, 0);
    assert.equal(tech.json.data.substringScan.matches, 0);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('§6.1 子串扫描：显式开启、游标续扫与条件绑定', async () => {
  const root = tempRoot('umcm-substr2-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const events = [1, 2, 3, 4, 5].map((i) =>
      envelope(SRC, CONV, { eventKey: `w${i}`, text: `prefixword${i} common_suffix`, occurredAtMs: 100 + i }),
    );
    await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, events));

    // 显式开启：即使索引已有命中也执行扫描（已返回的索引命中不重复计入）
    const explicit = await call(s.base, t, 'POST', '/v1/history/search', {
      query: 'common_suffix',
      limit: 10,
      substringScan: true,
    });
    assert.equal(explicit.json.data.items.length, 5);
    assert.equal(explicit.json.data.substringScan.trigger, 'explicit');
    assert.equal(explicit.json.data.substringScan.matches, 0);

    // 子串（索引不命中）显式扫描
    const sub = await call(s.base, t, 'POST', '/v1/history/search', {
      query: 'common_suf',
      limit: 10,
      substringScan: true,
    });
    assert.equal(sub.json.data.substringScan.matches, 5);

    // 达到上限 → 继续游标
    await withLimits({ page: 2, substring: 2 }, async () => {
      const p1 = await call(s.base, t, 'POST', '/v1/history/search', {
        query: 'common_suf',
        limit: 10,
        substringScan: true,
      });
      assert.equal(p1.json.data.substringScan.truncated, true);
      assert.ok(p1.json.data.substringScan.nextCursor);
      const got = new Set(p1.json.data.substringScan.items.map((i: any) => i.eventRef.eventKey));
      let cursor = p1.json.data.substringScan.nextCursor;
      for (let guard = 0; guard < 10 && cursor !== undefined; guard += 1) {
        const pn = await call(s.base, t, 'POST', '/v1/history/search', {
          query: 'common_suf',
          limit: 10,
          substringScan: true,
          substringCursor: cursor,
        });
        for (const it of pn.json.data.substringScan.items) got.add(it.eventRef.eventKey);
        cursor = pn.json.data.substringScan.nextCursor;
      }
      assert.equal(got.size, 5);
    });

    // 游标与查询条件绑定
    const first = await call(s.base, t, 'POST', '/v1/history/search', {
      query: 'common_suf',
      limit: 1,
      substringScan: true,
    });
    const mismatch = await call(s.base, t, 'POST', '/v1/history/search', {
      query: 'prefixword1',
      limit: 1,
      substringScan: true,
      substringCursor: first.json.data.substringScan.nextCursor,
    });
    assert.equal(mismatch.status, 400);

    // 严格布尔
    const bad = await call(s.base, t, 'POST', '/v1/history/search', { query: 'common_suf', substringScan: 'true' });
    assert.equal(bad.status, 400);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});
