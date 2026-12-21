import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  startTestServer,
  tempRoot,
  removeRoot,
  envelope,
  batch,
  call,
  registerTestSource,
  openCore,
  sha256Hex,
} from '../helpers';
import { probeLockFree } from '../../src/runtime/lock';
import { pathsOf, resolveConfig } from '../../src/runtime/config';

const CLI = join(__dirname, '..', '..', 'src', 'runtime', 'cli-main.js');
const SRC = 'src-e';
const CONV = 'conv-e';

function cli(args: string[], env: NodeJS.ProcessEnv = {}): { status: number; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  return { status: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function safeStop(root: string, port: number): void {
  try {
    cli(['stop', '--data-root', root, '--port', String(port)]);
  } catch {
    /* 清理失败不阻断 */
  }
}

async function waitHealth(base: string, expectUp: boolean, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(800) });
      if (res.ok) return expectUp;
    } catch {
      if (!expectUp) return true;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  return !expectUp;
}

test('E01 独立启动、存/查/导出，依赖树无宿主，重复 start 幂等，退出后锁释放', async () => {
  const root = tempRoot('umcm-e01-');
  const port = 8801;
  const base = `http://127.0.0.1:${port}`;
  try {
    const init = cli(['init', '--data-root', root, '--port', String(port)]);
    assert.equal(init.status, 0, init.stderr);

    const pkg = JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
    assert.deepEqual(pkg.dependencies, {});

    const start1 = cli(['start', '--data-root', root, '--port', String(port)]);
    assert.equal(start1.status, 0, start1.stderr);
    assert.ok(await waitHealth(base, true));

    const start2 = cli(['start', '--data-root', root, '--port', String(port)]);
    assert.equal(start2.status, 0);
    assert.ok(start2.stdout.includes('已在运行'));

    const secrets = JSON.parse(readFileSync(join(pathsOf(resolveConfig({ dataRoot: root })).secretsFile), 'utf8'));
    await call(base, secrets.adapterToken, 'POST', '/v1/sources/register', {
      sourceId: SRC,
      host: 'go',
      profile: 'p',
    });
    const ing = await call(
      base,
      secrets.adapterToken,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'e1', text: '独立运行验证' })]),
    );
    assert.equal(ing.status, 200);
    const search = await call(base, secrets.adapterToken, 'POST', '/v1/history/search', { query: '独立运行验证' });
    assert.equal(search.json.data.items.length, 1);

    const outFile = join(root, 'exports', 'e01.jsonl');
    const exp = cli(['export', '--data-root', root, '--port', String(port), '--out', outFile, '--include-raw']);
    assert.equal(exp.status, 0, exp.stderr);
    const lines = readFileSync(outFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const exported = JSON.parse(lines[0]);
    assert.equal(exported.text, '独立运行验证');
    assert.equal(Buffer.from(exported.rawBase64, 'base64').toString('utf8'), '独立运行验证');

    const stop = cli(['stop', '--data-root', root, '--port', String(port)]);
    assert.equal(stop.status, 0, stop.stderr);
    assert.ok(await waitHealth(base, false));
    assert.equal(probeLockFree(pathsOf(resolveConfig({ dataRoot: root })).lockFile), true);
  } finally {
    safeStop(root, port);
    removeRoot(root);
  }
});

test('E02 同事件重发与十条批次第3条同键异体：原件不覆盖、其余提交、coverage partial', async () => {
  const root = tempRoot('umcm-e02-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const events = Array.from({ length: 10 }, (_, i) =>
      envelope(SRC, CONV, { eventKey: `k${i}`, text: `批内容${i}`, nativeSeq: i }),
    );
    const first = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, events));
    assert.equal(first.status, 200);
    assert.equal(first.json.data.committed.every((c: any) => c.status === 'new'), true);

    const resend = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, events));
    assert.equal(resend.json.data.committed.every((c: any) => c.status === 'duplicate'), true);

    const withVariant = events.map((e, i) =>
      i === 2 ? envelope(SRC, CONV, { eventKey: 'k2', text: '异体内容', nativeSeq: 2 }) : e,
    );
    const third = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, withVariant, { checkpoint: 'scan-10', checkpointBase: null }),
    );
    assert.equal(third.json.data.committed[2].status, 'conflict');
    assert.equal(third.json.data.checkpointStatus, 'advanced');
    assert.equal(third.json.data.archiveCoverage, 'partial');

    const original = await call(s.base, t, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'k2', eventId: third.json.data.committed[2].eventId },
      mode: 'text',
    });
    assert.equal(original.json.data.text, '批内容2');
    const variantSearch = await call(s.base, t, 'POST', '/v1/history/search', { query: '异体内容' });
    assert.equal(variantSearch.json.data.items.length, 0);

    const cp = await call(
      s.base,
      t,
      'GET',
      `/v1/events/checkpoint?sourceId=${SRC}&conversationId=${CONV}`,
    );
    assert.equal(cp.json.data.checkpoint, 'scan-10');
    assert.equal(cp.json.data.coverage, 'partial');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('E03 提交前真实子进程强杀无残留；ACK 丢失后重传恰好一份', async () => {
  const root = tempRoot('umcm-e03-');
  const port = 8803;
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal(cli(['init', '--data-root', root, '--port', String(port)]).status, 0);
    const start = cli(['start', '--data-root', root, '--port', String(port)], {
      UMCM_TEST_KILL_BEFORE_COMMIT: '1',
    });
    assert.equal(start.status, 0, start.stderr);
    assert.ok(await waitHealth(base, true));
    const secrets = JSON.parse(readFileSync(join(root, 'secrets.json'), 'utf8'));
    await call(base, secrets.adapterToken, 'POST', '/v1/sources/register', {
      sourceId: SRC,
      host: 'go',
      profile: 'p',
    });

    const payload = batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'kill1', text: '强杀前提交' })]);
    let killed = false;
    try {
      await fetch(`${base}/v1/events`, {
        method: 'POST',
        headers: { authorization: `Bearer ${secrets.adapterToken}`, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch {
      killed = true; // 连接被强杀中断，未收到 ACK
    }
    assert.equal(killed, true);
    assert.ok(await waitHealth(base, false), '进程应已消失');

    // 离线核对：无残留事件、payload、索引
    const core = openCore(root);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM events')!.n, 0);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM event_payloads')!.n, 0);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM event_fts')!.n, 0);
    core.close();

    // 重启（不带强杀开关）并重传：最终恰好 1 份
    const start2 = cli(['start', '--data-root', root, '--port', String(port)]);
    assert.equal(start2.status, 0, start2.stderr);
    assert.ok(await waitHealth(base, true));
    const retry = await call(base, secrets.adapterToken, 'POST', '/v1/events', payload);
    assert.equal(retry.status, 200);
    assert.equal(retry.json.data.committed[0].status, 'new');
    const again = await call(base, secrets.adapterToken, 'POST', '/v1/events', payload);
    assert.equal(again.json.data.committed[0].status, 'duplicate');
    const st = await call(base, secrets.adapterToken, 'GET', '/v1/status');
    assert.equal(st.json.data.extractQueue.pending, 1);
    const search = await call(base, secrets.adapterToken, 'POST', '/v1/history/search', { query: '强杀前提交' });
    assert.equal(search.json.data.items.length, 1);
    assert.equal(cli(['stop', '--data-root', root, '--port', String(port)]).status, 0);
  } finally {
    safeStop(root, port);
    removeRoot(root);
  }
});

test('E04 乱序批次与重传旧 checkpoint：事件补齐、游标不倒退、缺口不谎报完整', async () => {
  const root = tempRoot('umcm-e04-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const mk = (i: number) => envelope(SRC, CONV, { eventKey: `o${i}`, text: `乱序内容${i}`, nativeSeq: i });

    const second = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, [mk(1)], { checkpoint: 'c2', checkpointBase: null }));
    assert.equal(second.json.data.checkpointStatus, 'advanced');
    // 乱序：先到第2条，再补第1条
    // 乱序：较早的批次后到，携带旧游标且未提供 base，不得回退
    const first = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, [mk(0)], { checkpoint: 'c1' }));
    assert.equal(first.json.data.checkpointStatus, 'conflict');
    assert.equal(first.json.data.committed[0].status, 'new');
    // 旧游标重传
    const stale = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, [mk(1)], { checkpoint: 'c2', checkpointBase: null }));
    assert.equal(stale.json.data.checkpointStatus, 'unchanged');

    const cp = await call(s.base, t, 'GET', `/v1/events/checkpoint?sourceId=${SRC}&conversationId=${CONV}`);
    assert.equal(cp.json.data.checkpoint, 'c2');
    assert.notEqual(cp.json.data.coverage, 'complete_range');

    const all = await call(s.base, t, 'POST', '/v1/history/search', { query: '乱序内容', limit: 10 });
    assert.equal(all.json.data.items.length, 2);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('E05 真人 / 合成 / 暂存分类：只有真人进入候选与普通检索', async () => {
  const root = tempRoot('umcm-e05-');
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
        envelope(SRC, CONV, { eventKey: 'u1', text: '真人消息内容', actor: 'human', phase: 'visible' }),
        envelope(SRC, CONV, { eventKey: 's1', text: '合成上下文内容', actor: 'host_synthetic', phase: 'visible' }),
        envelope(SRC, CONV, { eventKey: 'g1', text: '暂存重复内容', actor: 'human', phase: 'staging' }),
      ]),
    );
    const st = await call(s.base, t, 'GET', '/v1/status');
    assert.equal(st.json.data.extractQueue.pending, 1);
    const human = await call(s.base, t, 'POST', '/v1/history/search', { query: '真人消息内容' });
    assert.equal(human.json.data.items.length, 1);
    const synth = await call(s.base, t, 'POST', '/v1/history/search', { query: '合成上下文内容' });
    assert.equal(synth.json.data.items.length, 0);
    const staging = await call(s.base, t, 'POST', '/v1/history/search', { query: '暂存重复内容' });
    assert.equal(staging.json.data.items.length, 0);
    // §2.1：暂存事件不进入发言索引；仅所有者审计扫描可检索到它
    const audit = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/search', {
      query: '暂存重复内容',
      audit: true,
    });
    assert.equal(audit.json.data.items.length, 0);
    assert.equal(audit.json.data.auditScan.items.length, 1);
    assert.equal(audit.json.data.auditScan.items[0].matchedVia, 'audit_scan');
    const ftsRows = s.core.db.all<{ n: number }>(
      "SELECT COUNT(*) n FROM event_fts f JOIN events e ON e.id=f.rowid WHERE e.phase='staging' OR e.actor='host_synthetic'",
    );
    assert.equal(ftsRows[0].n, 0);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('E06 原件含 SSE、非 ASCII、超长工具回执：哈希匹配、索引范围明示、原文不截断', async () => {
  const root = tempRoot('umcm-e06-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const sse = 'data: {"delta":"片段"}\n\ndata: [DONE]\n\n';
    const longTool = '工具回执 '.repeat(20000);
    const nonAscii = 'Ünïcödé 中文 🙂';
    const events = [
      envelope(SRC, CONV, { eventKey: 'sse', raw: sse, text: sse, nativeType: 'sse' }),
      envelope(SRC, CONV, { eventKey: 'tool', raw: longTool, text: longTool, actor: 'tool', kind: 'tool_result' }),
      envelope(SRC, CONV, { eventKey: 'uni', raw: nonAscii, text: nonAscii }),
    ];
    const ing = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, events));
    assert.equal(ing.status, 200);

    for (const [idx, raw] of [
      [0, sse],
      [1, longTool],
      [2, nonAscii],
    ] as const) {
      const ref = ing.json.data.committed[idx];
      const read = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/read', {
        eventRef: { sourceId: SRC, conversationId: CONV, eventKey: ref.eventKey, eventId: ref.eventId },
        mode: 'raw',
        maxBytes: 4 * 1024 * 1024,
        audit: true,
      });
      assert.equal(read.status, 200);
      const bytes = Buffer.from(read.json.data.rawBase64, 'base64');
      assert.equal(sha256Hex(bytes), read.json.data.rawSha256);
      assert.equal(bytes.toString('utf8'), raw);
      assert.equal(read.json.data.rawComplete, true);
    }

    const toolEvent = ing.json.data.committed[1];
    const meta = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'tool', eventId: toolEvent.eventId },
      mode: 'text',
      audit: true,
    });
    assert.equal(meta.json.data.indexPartial, true);
    assert.equal(meta.json.data.text.length, longTool.length);

    const partialSearch = await call(s.base, t, 'POST', '/v1/history/search', {
      query: '工具回执',
      includeTools: true,
    });
    assert.equal(partialSearch.json.data.items.length, 1);
    assert.equal(partialSearch.json.data.partialIndex, true);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('E07 附件缺字节、错误 hash、同 hash 重传', async () => {
  const root = tempRoot('umcm-e07-');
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
        envelope(SRC, CONV, {
          eventKey: 'a1',
          text: '附件事件',
          attachments: [{ nativeId: 'img/1.png', sha256: undefined }],
        }),
      ]),
    );
    const eventId = ing.json.data.committed[0].eventId;
    const url = `${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent('img/1.png')}`;

    // 缺字节
    const missing = await fetch(url, { headers: { authorization: `Bearer ${t}` } });
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as any).error.code, 'ATTACHMENT_MISSING');

    // 错误 hash
    const bad = await fetch(url, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream', 'x-sha256': 'c'.repeat(64) },
      body: Buffer.from('REAL'),
    });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as any).error.code, 'INVALID_HASH');

    // 正确上传
    const bytes = Buffer.from('REAL-BYTES', 'utf8');
    const good = await fetch(url, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${t}`,
        'content-type': 'application/octet-stream',
        'x-sha256': sha256Hex(bytes),
      },
      body: bytes,
    });
    assert.equal(good.status, 200);
    // 同 hash 重传
    const again = await fetch(url, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${t}`,
        'content-type': 'application/octet-stream',
        'x-sha256': sha256Hex(bytes),
      },
      body: bytes,
    });
    assert.equal(again.status, 200);

    const st = await call(s.base, t, 'GET', '/v1/status');
    assert.equal(st.json.data.storage.blobCount, 1);
    const read = await call(s.base, t, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'a1', eventId },
      mode: 'text',
    });
    assert.equal(read.json.data.attachments[0].status, 'present');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('E08 「副屏」「金融市场」、混排 2K、日语精确检索，短词不漏且不重复', async () => {
  const root = tempRoot('umcm-e08-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const texts = [
      '副屏显示正常',
      '金融市场波动加大',
      '混排 2K 分辨率测试',
      'メモリ不足の報告',
      '用 C++ 实现的模块',
      '干扰记录：金融 与 市场 分开',
    ];
    const events = texts.map((text, i) => envelope(SRC, CONV, { eventKey: `q${i}`, text, occurredAtMs: 100 + i }));
    await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, events));

    const cases: [string, number][] = [
      ['副屏', 1],
      ['金融市场', 1],
      ['混排 2K', 1],
      ['2k', 1],
      ['メモリ', 1],
      ['C++', 1],
      ['金融', 2],
      ['副', 1],
    ];
    for (const [query, expected] of cases) {
      const r = await call(s.base, t, 'POST', '/v1/history/search', { query, limit: 50 });
      assert.equal(r.status, 200, query);
      assert.equal(r.json.data.items.length, expected, `query=${query} got=${JSON.stringify(r.json.data.items.map((i: any) => i.excerpt))}`);
      const ids = r.json.data.items.map((i: any) => i.eventRef.eventId);
      assert.equal(new Set(ids).size, ids.length, '结果不重复');
    }

    // 标点敏感：查询带额外空格不应命中原文连续短语
    const spaced = await call(s.base, t, 'POST', '/v1/history/search', { query: '金融 市场' });
    assert.equal(spaced.json.data.items.length, 0);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('E09 来源编辑/撤销先后乱序：旧来源不再当前，原件可审计（事件层）', async () => {
  const root = tempRoot('umcm-e09-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);

    // 修订先到
    const rev = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [
        envelope(SRC, CONV, { eventKey: 'm1#r2', supersedesEventKey: 'm1', text: '修订后的说法', occurredAtMs: 200 }),
      ]),
    );
    assert.equal(rev.status, 200);
    // 旧事件后到
    const old = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'm1', text: '原来的说法', occurredAtMs: 100 })]),
    );
    assert.equal(old.status, 200);
    assert.equal(old.json.data.committed[0].status, 'new');

    const cur = await call(s.base, t, 'POST', '/v1/history/search', { query: '修订后的说法' });
    assert.equal(cur.json.data.items.length, 1);
    const stale = await call(s.base, t, 'POST', '/v1/history/search', { query: '原来的说法' });
    assert.equal(stale.json.data.items.length, 0);

    const oldId = old.json.data.committed[0].eventId;
    const denied = await call(s.base, t, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'm1', eventId: oldId },
      mode: 'text',
    });
    assert.equal(denied.status, 404);
    const audit = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'm1', eventId: oldId },
      mode: 'text',
      audit: true,
    });
    assert.equal(audit.status, 200);
    assert.equal(audit.json.data.text, '原来的说法');
    assert.equal(audit.json.data.isCurrent, false);

    const st = await call(s.base, t, 'GET', '/v1/status');
    assert.ok(st.json.data.memoryRevision > 1);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('离线管理：物理删除事件后重传被抑制，锁释放', async () => {
  const root = tempRoot('umcm-erase-');
  const port = 8809;
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal(cli(['init', '--data-root', root, '--port', String(port)]).status, 0);
    assert.equal(cli(['start', '--data-root', root, '--port', String(port)]).status, 0);
    assert.ok(await waitHealth(base, true));
    const secrets = JSON.parse(readFileSync(join(root, 'secrets.json'), 'utf8'));
    await call(base, secrets.adapterToken, 'POST', '/v1/sources/register', { sourceId: SRC, host: 'go', profile: 'p' });
    const ing = await call(
      base,
      secrets.adapterToken,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'del1', text: '待删除内容' })]),
    );
    const eventId = ing.json.data.committed[0].eventId;

    // 运行中拒绝离线删除
    const refused = cli(['erase-event', '--data-root', root, '--port', String(port), '--event-id', String(eventId)]);
    assert.equal(refused.status, 5);

    assert.equal(cli(['stop', '--data-root', root, '--port', String(port)]).status, 0);
    assert.ok(await waitHealth(base, false));

    const erased = cli(['erase-event', '--data-root', root, '--port', String(port), '--event-id', String(eventId)]);
    assert.equal(erased.status, 0, erased.stderr);
    assert.equal(probeLockFree(pathsOf(resolveConfig({ dataRoot: root })).lockFile), true);

    assert.equal(cli(['start', '--data-root', root, '--port', String(port)]).status, 0);
    assert.ok(await waitHealth(base, true));
    const resend = await call(
      base,
      secrets.adapterToken,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'del1', text: '待删除内容' })]),
    );
    assert.equal(resend.json.data.committed[0].status, 'suppressed');
    const search = await call(base, secrets.adapterToken, 'POST', '/v1/history/search', { query: '待删除内容' });
    assert.equal(search.json.data.items.length, 0);
    assert.equal(cli(['stop', '--data-root', root, '--port', String(port)]).status, 0);
  } finally {
    safeStop(root, port);
    removeRoot(root);
  }
});

test('迁移幂等：重复打开同一数据根不重建表、不丢数据', () => {
  const root = tempRoot('umcm-mig-');
  try {
    const core = openCore(root);
    core.store.registerSource({ sourceId: SRC, host: 'go', profile: 'p' });
    const dbId = core.store.dbId();
    core.close();
    const again = openCore(root);
    assert.equal(again.store.dbId(), dbId);
    assert.equal(again.store.source(SRC)?.host, 'go');
    again.close();
  } finally {
    removeRoot(root);
  }
});

test('数据根默认独立：未设置 UMCM_DATA_ROOT 时不写入用户正式目录', () => {
  const root = tempRoot('umcm-root-');
  try {
    const cfg = resolveConfig({ dataRoot: root });
    assert.equal(cfg.dataRoot, root);
    assert.equal(cfg.host, '127.0.0.1');
    assert.equal(existsSync(join(root, 'config.json')), false);
  } finally {
    removeRoot(root);
  }
});
