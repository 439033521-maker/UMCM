import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, tempRoot, removeRoot, envelope, batch, call, registerTestSource, sha256Hex } from '../helpers';

const SRC = 'src-fix';
const CONV = 'conv-fix';

test('修复2：中英日混排技术词检索（C++/C/C#/.NET/Node.js）', async () => {
  const root = tempRoot('umcm-tech-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const texts = [
      '学习C++编程',
      'C语言基础',
      '用C#写代码',
      '基于.NET框架',
      '用Node.js开发服务',
      'メモリとC++の混排',
    ];
    await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(
        SRC,
        CONV,
        texts.map((text, i) => envelope(SRC, CONV, { eventKey: `t${i}`, text, occurredAtMs: 100 + i })),
      ),
    );

    const cases: [string, number][] = [
      ['C++', 2],
      ['c++', 2],
      ['C', 1],
      ['C#', 1],
      ['.NET', 1],
      ['Node.js', 1],
      ['cpp', 0],
      ['net', 0],
      ['node', 0],
    ];
    for (const [query, expected] of cases) {
      const r = await call(s.base, t, 'POST', '/v1/history/search', { query, limit: 50 });
      assert.equal(r.status, 200, query);
      assert.equal(
        r.json.data.items.length,
        expected,
        `query=${query} items=${JSON.stringify(r.json.data.items.map((i: any) => i.excerpt))}`,
      );
    }
    // 「C」只命中 C语言，不命中 C++/C#
    const c = await call(s.base, t, 'POST', '/v1/history/search', { query: 'C', limit: 50 });
    assert.ok(c.json.data.items[0].excerpt.includes('C语言'));
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('修复3：未索引尾部不误报不存在，并支持显式分页扫尾', async () => {
  const root = tempRoot('umcm-tail-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    // 索引上限 64 KiB：HEADTOKEN 在已索引前缀，尾部关键词在未索引尾部
    const head = `HEADTOKEN ${'a'.repeat(70000)}`;
    const events = [1, 2, 3].map((i) =>
      envelope(SRC, CONV, {
        eventKey: `big${i}`,
        text: `${head}尾部关键词${i}`,
        occurredAtMs: 100 + i,
      }),
    );
    await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, events));

    // 前缀可检索
    const prefix = await call(s.base, t, 'POST', '/v1/history/search', { query: 'HEADTOKEN', limit: 10 });
    assert.equal(prefix.json.data.items.length, 3);

    // 关键词只在未索引尾部：不得报「不存在」
    const dflt = await call(s.base, t, 'POST', '/v1/history/search', { query: '尾部关键词', limit: 10 });
    assert.equal(dflt.status, 200);
    assert.equal(dflt.json.data.items.length, 0);
    assert.equal(dflt.json.data.partialIndex, true);
    assert.equal(dflt.json.data.indexCoverage, 'partial');
    assert.equal(dflt.json.data.unindexedTail.events, 3);
    assert.equal(dflt.json.data.unindexedTail.matches, 3);
    assert.equal(dflt.json.data.unindexedTail.itemsIncluded, false);
    assert.equal(dflt.json.data.unindexedTail.items, undefined);

    // 显式扫尾（分页）
    const page1 = await call(s.base, t, 'POST', '/v1/history/search', {
      query: '尾部关键词',
      limit: 2,
      scanUnindexedTail: true,
    });
    assert.equal(page1.json.data.unindexedTail.items.length, 2);
    assert.equal(page1.json.data.unindexedTail.items[0].matchedVia, 'unindexed_tail');
    assert.ok(page1.json.data.unindexedTail.nextCursor);
    const page2 = await call(s.base, t, 'POST', '/v1/history/search', {
      query: '尾部关键词',
      limit: 2,
      scanUnindexedTail: true,
      tailCursor: page1.json.data.unindexedTail.nextCursor,
    });
    assert.equal(page2.json.data.unindexedTail.items.length, 1);
    const ids = [...page1.json.data.unindexedTail.items, ...page2.json.data.unindexedTail.items].map(
      (i: any) => i.eventRef.eventId,
    );
    assert.equal(new Set(ids).size, 3);

    // 游标与查询条件绑定
    const mismatch = await call(s.base, t, 'POST', '/v1/history/search', {
      query: '其他关键词',
      limit: 2,
      scanUnindexedTail: true,
      tailCursor: page1.json.data.unindexedTail.nextCursor,
    });
    assert.equal(mismatch.status, 400);

    // 同一范围内仍有 partial 事件：覆盖保持 partial
    const clean = await call(s.base, t, 'POST', '/v1/history/search', { query: 'HEADTOKEN', limit: 1 });
    assert.equal(clean.json.data.indexCoverage, 'partial');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('修复3b：范围内无超长事件时 indexCoverage=complete', async () => {
  const root = tempRoot('umcm-tail2-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'small', text: '短文本内容' })]),
    );
    const r = await call(s.base, t, 'POST', '/v1/history/search', { query: '短文本内容' });
    assert.equal(r.json.data.indexCoverage, 'complete');
    assert.equal(r.json.data.partialIndex, false);
    assert.equal(r.json.data.unindexedTail.events, 0);
    assert.equal(r.json.data.unindexedTail.matches, 0);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('修复4：超 4 MiB 事件走显式导入（上限 64 MiB，流式校验，原文保真，提交后 ACK）', async () => {
  const root = tempRoot('umcm-import-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const body = Buffer.concat([
      Buffer.from('导入事件开头 '.repeat(1000), 'utf8'),
      Buffer.from('尾部唯一标记TAILMARK', 'utf8'),
      Buffer.alloc(5 * 1024 * 1024 - 20000, 0x61),
    ]);
    assert.ok(body.length > 4 * 1024 * 1024 && body.length < 64 * 1024 * 1024);
    const sha = sha256Hex(body);
    const base = `${s.base}/v1/events/import`;
    const q = `sourceId=${SRC}&conversationId=${CONV}&eventKey=imp1&kind=assistant_message&actor=assistant&phase=visible&rawEncoding=source_bytes&nativeType=import&text=raw_utf8`;

    // 错误哈希：拒绝且不落库
    const bad = await fetch(`${base}?${q}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream', 'x-sha256': 'd'.repeat(64) },
      body,
    });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as any).error.code, 'INVALID_HASH');
    const st0 = await call(s.base, t, 'GET', '/v1/status');
    assert.equal(st0.json.data.eventCount ?? st0.json.data.events?.total ?? 0, 0);

    // 正确导入
    const good = await fetch(`${base}?${q}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream', 'x-sha256': sha },
      body,
    });
    assert.equal(good.status, 200);
    const receipt = (await good.json()) as any;
    assert.equal(receipt.data.committed[0].status, 'new');
    const eventId = receipt.data.committed[0].eventId;

    // 原文保真：分片读回后哈希一致
    const chunkSize = 4 * 1024 * 1024;
    const parts: Buffer[] = [];
    for (let offset = 0; offset < body.length; offset += chunkSize) {
      const r = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/read', {
        eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'imp1', eventId },
        mode: 'raw',
        offset,
        maxBytes: chunkSize,
        audit: true,
      });
      assert.equal(r.status, 200);
      parts.push(Buffer.from(r.json.data.rawBase64, 'base64'));
    }
    const back = Buffer.concat(parts);
    assert.equal(back.length, body.length);
    assert.equal(sha256Hex(back), sha);
    assert.equal(back.toString('utf8', 0, 60), body.toString('utf8', 0, 60));

    // 索引部分截断但披露覆盖范围
    const search = await call(s.base, t, 'POST', '/v1/history/search', { query: '尾部唯一标记TAILMARK' });
    assert.equal(search.json.data.indexCoverage, 'partial');
    assert.equal(search.json.data.unindexedTail.matches, 1);

    // 同键同哈希重传幂等
    const again = await fetch(`${base}?${q}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream', 'x-sha256': sha },
      body,
    });
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as any).data.committed[0].status, 'duplicate');

    // 声明长度超过 64 MiB：413
    const tooBig = await fetch(`${base}?${q}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${t}`,
        'content-type': 'application/octet-stream',
        'x-sha256': sha,
        'content-length': String(64 * 1024 * 1024 + 1),
      },
      body,
      duplex: 'half',
    } as RequestInit);
    assert.equal(tooBig.status, 413);

    // 普通批次路径仍受 4 MiB 单条上限约束
    const viaBatch = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'big2', text: 'x'.repeat(4 * 1024 * 1024 + 1) })]),
    );
    assert.equal(viaBatch.status, 413);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('修复4b：导入参数严格校验（未知参数、缺哈希、非法 text/mode）', async () => {
  const root = tempRoot('umcm-import2-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const bytes = Buffer.from('小事件', 'utf8');
    const base = `${s.base}/v1/events/import`;
    const common = `sourceId=${SRC}&conversationId=${CONV}&eventKey=imp2&kind=user_message&actor=human&phase=visible&rawEncoding=source_bytes&nativeType=import`;

    const unknown = await fetch(`${base}?${common}&bogus=1`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream', 'x-sha256': sha256Hex(bytes) },
      body: bytes,
    });
    assert.equal(unknown.status, 400);

    const noHash = await fetch(`${base}?${common}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream' },
      body: bytes,
    });
    assert.equal(noHash.status, 400);

    const badText = await fetch(`${base}?${common}&text=whatever`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream', 'x-sha256': sha256Hex(bytes) },
      body: bytes,
    });
    assert.equal(badText.status, 400);

    const badMode = await fetch(`${base}?${common}&mode=weird`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream', 'x-sha256': sha256Hex(bytes) },
      body: bytes,
    });
    assert.equal(badMode.status, 400);

    const okImport = await fetch(`${base}?${common}&text=none`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream', 'x-sha256': sha256Hex(bytes) },
      body: bytes,
    });
    assert.equal(okImport.status, 200);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('修复5：暂存事件不进入发言索引（§2.1），审计扫描可检索', async () => {
  const root = tempRoot('umcm-staging-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const ing = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [
        envelope(SRC, CONV, { eventKey: 'vis', text: '可见内容ABC' }),
        envelope(SRC, CONV, { eventKey: 'stg', text: '暂存内容ABC', phase: 'staging' }),
        envelope(SRC, CONV, { eventKey: 'syn', text: '合成内容ABC', actor: 'host_synthetic' }),
      ]),
    );
    assert.equal(ing.status, 200);

    const rows = s.core.db.all<{ event_key: string; n: number }>(
      `SELECT e.event_key, (SELECT COUNT(*) FROM event_fts f WHERE f.rowid=e.id) n
       FROM events e ORDER BY e.id`,
    );
    assert.deepEqual(
      rows.map((r) => [r.event_key, r.n]),
      [
        ['vis', 1],
        ['stg', 0],
        ['syn', 0],
      ],
    );

    const normal = await call(s.base, t, 'POST', '/v1/history/search', { query: '内容ABC', limit: 10 });
    assert.equal(normal.json.data.items.length, 1);

    const audit = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/search', {
      query: '内容ABC',
      audit: true,
      limit: 10,
    });
    assert.equal(audit.status, 200);
    assert.equal(audit.json.data.items.length, 1);
    assert.equal(audit.json.data.auditScan.items.length, 2);

    const doctor = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/doctor', {});
    assert.equal(doctor.json.data.ok, true);
    const check = doctor.json.data.checks.find((c: any) => c.name === 'fts_excludes_staging');
    assert.ok(check);
    assert.equal(check.ok, true);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});
