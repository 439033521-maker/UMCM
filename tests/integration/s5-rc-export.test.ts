/**
 * S5-RC R06：整源导出（分批读取 + 流式输出）兼容性与完整性测试。
 *
 * 覆盖：
 *  - 导出内容、字段、顺序、NDJSON 格式与原实现逐字节一致（独立参考实现比对）；
 *  - 分批边界（事件数 > 批大小）下内容完整、顺序仍为 id 升序；
 *  - 过滤条件（sourceId / conversationId / includeRaw）；
 *  - 完成 trailer 与导出行数一致；
 *  - 中止或写失败时必须抛出 ExportAbortedError（不得产生「看起来完整」的产物）；
 *  - 导出期间健康检查不被饿死（事件循环让出）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { startTestServer, tempRoot, removeRoot, envelope, batch, call, registerTestSource } from '../helpers';
import { streamEventsNdjson, ExportAbortedError, EXPORT_BATCH_SIZE } from '../../src/core/export';
import { decompressPayload } from '../../src/core/ingest';
import type { DbAdapter } from '../../src/core/db';

const SRC = 'src-rc-export';
const CONV = 'conv-rc-export';
const OTHER_CONV = 'conv-rc-other';

/** 原实现（一次性读取 + 逐行 payload + 同步 stringify）的独立参考实现，用于逐字节比对。 */
function referenceExport(
  db: DbAdapter,
  filter: { sourceId?: string; conversationId?: string; includeRaw?: boolean },
): string {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (filter.sourceId !== undefined) {
    where.push('source_id=?');
    params.push(filter.sourceId);
  }
  if (filter.conversationId !== undefined) {
    where.push('conversation_id=?');
    params.push(filter.conversationId);
  }
  const rows = db.all(
    `SELECT * FROM events ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id ASC`,
    ...params,
  ) as Record<string, unknown>[];
  let out = '';
  for (const row of rows) {
    const eventId = Number(row.id);
    const payload = db.get('SELECT codec,raw FROM event_payloads WHERE event_id=?', eventId) as
      | { codec: string; raw: Buffer }
      | undefined;
    let rawBase64: string | undefined;
    if (filter.includeRaw === true && payload !== undefined) {
      rawBase64 = decompressPayload(payload.codec, payload.raw).toString('base64');
    }
    out += `${JSON.stringify({
      eventRef: {
        sourceId: row.source_id,
        conversationId: row.conversation_id,
        eventKey: row.event_key,
        eventId,
      },
      kind: row.kind,
      actor: row.actor,
      phase: row.phase,
      nativeType: row.native_type,
      occurredAtMs: row.occurred_ms,
      receivedAtMs: row.received_ms,
      isCurrent: row.is_current === 1,
      indexPartial: row.index_partial === 1,
      rawEncoding: row.raw_encoding,
      rawSha256: row.raw_sha256,
      rawLen: row.raw_len,
      text: row.text,
      rawBase64,
    })}\n`;
  }
  return out;
}

async function seedEvents(
  base: string,
  adapterToken: string,
  count: number,
  conversationId = CONV,
): Promise<void> {
  const perBatch = 50; // 单批事件上限为 64 条
  for (let i = 0; i < count; i += perBatch) {
    const events = [];
    for (let j = i; j < Math.min(count, i + perBatch); j += 1) {
      events.push(
        envelope(SRC, conversationId, {
          eventKey: `k${j}`,
          nativeSeq: j,
          text: j % 7 === 0 ? null : `事件 ${j} 的正文，用于验证分批导出内容一致`,
          raw: `raw-bytes-${j}`,
          actor: j % 3 === 0 ? 'assistant' : 'human',
          phase: j % 5 === 0 ? 'internal' : 'visible',
        }),
      );
    }
    const r = await call(base, adapterToken, 'POST', '/v1/events', batch(SRC, conversationId, events));
    assert.equal(r.status, 200, `写入第 ${i} 批失败：${JSON.stringify(r.json)}`);
  }
}

type RawExport = { status: number; body: string; trailers: Record<string, string | string[] | undefined> };

function rawExport(base: string, token: string, body: unknown): Promise<RawExport> {
  const url = new URL(`${base}/v1/admin/export`);
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise<RawExport>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': String(payload.byteLength),
        },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => {
          text += c;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: text, trailers: res.trailers }));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

test('R06-01 分批流式导出与原实现逐字节一致（超过批大小，含 includeRaw）', async () => {
  const root = tempRoot('umcm-rc-export-');
  const s = await startTestServer(root);
  try {
    await registerTestSource(s.base, s.secrets.adapterToken, SRC);
    const total = EXPORT_BATCH_SIZE * 2 + 37; // 跨 3 个批次
    await seedEvents(s.base, s.secrets.adapterToken, total);

    for (const includeRaw of [false, true]) {
      const got = await rawExport(s.base, s.secrets.ownerToken, { includeRaw });
      assert.equal(got.status, 200);
      const expected = referenceExport(s.core.db, { includeRaw });
      assert.equal(got.body, expected, `includeRaw=${includeRaw} 时导出内容必须与原实现逐字节一致`);
      const lines = got.body.split('\n').filter((l) => l.length > 0);
      assert.equal(lines.length, total);
      const ids = lines.map((l) => Number(JSON.parse(l).eventRef.eventId));
      const sorted = [...ids].sort((a, b) => a - b);
      assert.deepEqual(ids, sorted, '导出顺序必须保持 id 升序');
      assert.equal(got.trailers['x-umcm-export-complete'], '1', '必须给出完成 trailer');
      assert.equal(got.trailers['x-umcm-export-count'], String(total), '完成 trailer 行数必须一致');
    }
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('R06-02 过滤条件与原实现一致（sourceId / conversationId）', async () => {
  const root = tempRoot('umcm-rc-export-filter-');
  const s = await startTestServer(root);
  try {
    await registerTestSource(s.base, s.secrets.adapterToken, SRC);
    await seedEvents(s.base, s.secrets.adapterToken, 120, CONV);
    await seedEvents(s.base, s.secrets.adapterToken, 45, OTHER_CONV);

    const byConv = await rawExport(s.base, s.secrets.ownerToken, { conversationId: OTHER_CONV });
    assert.equal(byConv.status, 200);
    assert.equal(byConv.body, referenceExport(s.core.db, { conversationId: OTHER_CONV }));
    assert.equal(byConv.body.split('\n').filter((l) => l.length > 0).length, 45);
    assert.equal(byConv.trailers['x-umcm-export-count'], '45');

    const bySource = await rawExport(s.base, s.secrets.ownerToken, { sourceId: SRC });
    assert.equal(bySource.status, 200);
    assert.equal(bySource.body, referenceExport(s.core.db, { sourceId: SRC }));
    assert.equal(bySource.body.split('\n').filter((l) => l.length > 0).length, 165);

    const empty = await rawExport(s.base, s.secrets.ownerToken, { sourceId: 'no-such-source' });
    assert.equal(empty.status, 200);
    assert.equal(empty.body, '');
    assert.equal(empty.trailers['x-umcm-export-complete'], '1');
    assert.equal(empty.trailers['x-umcm-export-count'], '0');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('R06-03 未知字段仍被拒绝（接口契约不变）', async () => {
  const root = tempRoot('umcm-rc-export-bad-');
  const s = await startTestServer(root);
  try {
    await registerTestSource(s.base, s.secrets.adapterToken, SRC);
    const r = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/export', { nope: 1 });
    assert.equal(r.status, 400);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('R06-04 导出期间健康检查不被饿死（事件循环必须让出）', async () => {
  const root = tempRoot('umcm-rc-export-health-');
  const s = await startTestServer(root);
  try {
    await registerTestSource(s.base, s.secrets.adapterToken, SRC);
    await seedEvents(s.base, s.secrets.adapterToken, 8000);

    let maxLatencyMs = 0;
    let probes = 0;
    let stop = false;
    const prober = (async () => {
      while (!stop) {
        const t0 = Date.now();
        const r = await fetch(`${s.base}/health`);
        await r.text();
        const dt = Date.now() - t0;
        if (dt > maxLatencyMs) maxLatencyMs = dt;
        probes += 1;
        await new Promise((r2) => setTimeout(r2, 5));
      }
    })();

    const got = await rawExport(s.base, s.secrets.ownerToken, { includeRaw: true });
    stop = true;
    await prober;

    assert.equal(got.status, 200);
    assert.equal(got.trailers['x-umcm-export-count'], '8000');
    assert.ok(probes >= 5, `导出期间健康探测次数过少（${probes}），无法证明事件循环未被阻塞`);
    assert.ok(maxLatencyMs < 1000, `导出期间健康检查最大延迟 ${maxLatencyMs}ms 超过 1000ms`);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('R06-05 中止或写失败必须抛出 ExportAbortedError（不得产生看似完整的产物）', async () => {
  const root = tempRoot('umcm-rc-export-abort-');
  const s = await startTestServer(root);
  try {
    await registerTestSource(s.base, s.secrets.adapterToken, SRC);
    await seedEvents(s.base, s.secrets.adapterToken, 1200);
    const dbPath = s.core.db.path;

    // 客户端中途断开
    let written = 0;
    await assert.rejects(
      () =>
        streamEventsNdjson({
          dbPath,
          filter: { includeRaw: false },
          write: () => {
            written += 1;
            return true;
          },
          waitDrain: async () => undefined,
          yieldToEventLoop: async () => undefined,
          isAborted: () => written >= 2,
        }),
      (err: unknown) => err instanceof ExportAbortedError,
      '客户端断开必须中止导出',
    );

    // 写失败
    await assert.rejects(
      () =>
        streamEventsNdjson({
          dbPath,
          filter: { includeRaw: true },
          write: () => {
            throw new Error('socket closed');
          },
          waitDrain: async () => undefined,
          yieldToEventLoop: async () => undefined,
          isAborted: () => false,
        }),
      (err: unknown) => err instanceof ExportAbortedError,
      '写失败必须中止导出',
    );

    // 正常完成必须给出准确条数
    let total = 0;
    const res = await streamEventsNdjson({
      dbPath,
      filter: { includeRaw: false },
      write: (chunk) => {
        total += chunk.split('\n').filter((l) => l.length > 0).length;
        return true;
      },
      waitDrain: async () => undefined,
      yieldToEventLoop: async () => undefined,
      isAborted: () => false,
    });
    assert.equal(res.rows, 1200);
    assert.equal(total, 1200);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});
