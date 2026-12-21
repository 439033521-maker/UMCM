import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, tempRoot, removeRoot, envelope, batch, call, registerTestSource, sha256Hex } from '../helpers';
import { registerTextSelectors } from '../../src/core/controls';

const SRC = 'src-http';
const CONV = 'conv-http';

async function withServer(fn: (s: Awaited<ReturnType<typeof startTestServer>>) => Promise<void>): Promise<void> {
  const root = tempRoot('umcm-http-');
  const s = await startTestServer(root);
  try {
    await registerTestSource(s.base, s.secrets.adapterToken, SRC);
    await fn(s);
  } finally {
    await s.stop();
    removeRoot(root);
  }
}

test('/health 免鉴权且不含数据库内容、路径或密钥', async () => {
  await withServer(async (s) => {
    const r = await call(s.base, null, 'GET', '/health');
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'ok');
    assert.equal(r.json.apiVersion, 1);
    assert.equal(r.json.ready, true);
    const text = JSON.stringify(r.json);
    assert.ok(!text.includes('sqlite'));
    assert.ok(!text.includes('token'));
    assert.ok(!text.includes('/tmp'));
  });
});

test('除 /health 外全部鉴权：401 且不泄露细节', async () => {
  await withServer(async (s) => {
    for (const [method, path] of [
      ['POST', '/v1/events'],
      ['GET', '/v1/status'],
      ['POST', '/v1/history/search'],
      ['POST', '/v1/sources/register'],
    ] as const) {
      const r = await call(s.base, null, method, path, method === 'GET' ? undefined : {});
      assert.equal(r.status, 401, `${method} ${path}`);
      assert.equal(r.json.error.code, 'UNAUTHORIZED');
      assert.equal(r.json.error.retryable, false);
    }
    const wrong = await call(s.base, 'deadbeef', 'GET', '/v1/status');
    assert.equal(wrong.status, 401);
  });
});

test('所有者与适配器凭据分离：适配器 token 不能调用管理端点', async () => {
  await withServer(async (s) => {
    const r = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/admin/doctor', {});
    assert.equal(r.status, 401);
    const ok = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/doctor', {});
    assert.equal(ok.status, 200);
    assert.equal(ok.json.data.ok, true);
  });
});

test('400：未知字段、非法 JSON、错误 Content-Type、非法枚举', async () => {
  await withServer(async (s) => {
    const t = s.secrets.adapterToken;
    const unknown = await call(s.base, t, 'POST', '/v1/sources/register', {
      sourceId: 'x',
      host: 'h',
      profile: 'p',
      bogus: 1,
    });
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json.error.code, 'INVALID_INPUT');

    const badJson = await fetch(`${s.base}/v1/history/search`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/json' },
      body: '{not json',
    });
    assert.equal(badJson.status, 400);

    const badCt = await fetch(`${s.base}/v1/history/search`, {
      method: 'POST',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'text/plain' },
      body: '{}',
    });
    assert.equal(badCt.status, 400);

    const badActor = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'x', text: 'x', actor: 'robot' as never }),
    ]));
    assert.equal(badActor.status, 400);
  });
});

test('426：主版本不兼容', async () => {
  await withServer(async (s) => {
    const r = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', {
      ...batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'x', text: 'x' })]),
      v: 2,
    });
    assert.equal(r.status, 426);
    assert.equal(r.json.error.code, 'API_VERSION_UNSUPPORTED');
  });
});

test('413：超过 64 条批次上限', async () => {
  await withServer(async (s) => {
    const events = Array.from({ length: 65 }, (_, i) => envelope(SRC, CONV, { eventKey: `k${i}`, text: 'x' }));
    const r = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', batch(SRC, CONV, events));
    assert.equal(r.status, 413);
    assert.equal(r.json.error.code, 'PAYLOAD_TOO_LARGE');
  });
});

test('404：未知路由与伪造 eventRef', async () => {
  await withServer(async (s) => {
    const t = s.secrets.adapterToken;
    const route = await call(s.base, t, 'GET', '/v1/nope');
    assert.equal(route.status, 404);
    const fake = await call(s.base, t, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'nope', eventId: 999 },
      mode: 'text',
    });
    assert.equal(fake.status, 404);
  });
});

test('S2 路由：已实现并按角色鉴权（未授权 401 / 管理路由仅所有者 / 缺参 400）', async () => {
  await withServer(async (s) => {
    // 未授权一律 401
    for (const p of ['/v1/recall', '/v1/memory/search', '/v1/memory/update', '/v1/tasks', '/v1/projects']) {
      const r = await call(s.base, 'not-a-token', 'POST', p, {});
      assert.equal(r.status, 401, p);
      assert.equal(r.json.error.code, 'UNAUTHORIZED');
    }
    // 适配器凭据：已实现的读取/写入路由按请求体严格校验（空体 400，不再是 501）
    for (const p of ['/v1/recall', '/v1/memory/search', '/v1/memory/update', '/v1/tasks']) {
      const r = await call(s.base, s.secrets.adapterToken, 'POST', p, {});
      assert.equal(r.status, 400, p);
      assert.equal(r.json.error.code, 'INVALID_INPUT');
    }
    // 项目 create/update/archive、遗忘控制、用量与提取管理仅所有者；
    // 项目 bind 在「声明真实用户授权 + 只绑定自身来源会话」时对适配器开放（S3a 局部改动）。
    for (const [m, p] of [
      ['POST', '/v1/projects'],
      ['GET', '/v1/memory/controls'],
      ['GET', '/v1/usage'],
      ['GET', '/v1/admin/extract/runs'],
    ] as const) {
      const deniedBody = m === 'GET'
        ? undefined
        : p === '/v1/projects'
          ? { operationId: 'op-denied', sourceId: SRC, action: 'create', name: 'n' }
          : {};
      const denied = await call(s.base, s.secrets.adapterToken, m, p, deniedBody);
      assert.equal(denied.status, 401, p);
      // 所有者凭据通过鉴权：GET 返回 200，POST 空体进入请求体校验（400）
      const allowed = await call(s.base, s.secrets.ownerToken, m, p, m === 'GET' ? undefined : {});
      // 本测试服务器未装配提取调度器：提取管理路由如实返回 501，不假装完成
      const expectedStatus = p.startsWith('/v1/admin/extract/') ? 501 : m === 'GET' ? 200 : 400;
      assert.equal(allowed.status, expectedStatus, p);
    }
    // 适配器 bind：未声明真实用户授权一律 401（空体先进入请求体校验 400）
    const bindNoAuth = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/projects', {
      operationId: 'op-bind-noauth',
      sourceId: SRC,
      action: 'bind',
      projectId: 'p-none',
      conversation: { sourceId: SRC, conversationId: CONV },
    });
    assert.equal(bindNoAuth.status, 401);
    assert.equal(bindNoAuth.json.error.code, 'UNAUTHORIZED');
  });
});

test('U02 记忆显式原件请求不得提升为管理审计权限', async () => {
  await withServer(async (s) => {
    const event = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'u02-memory', text: '显式请求不得越权' }),
    ]));
    const eventId = event.json.data.committed[0].eventId as number;
    const created = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/memory/update', {
      operationId: 'u02-memory-create',
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'u02_explicit',
      kind: 'fact',
      text: '显式请求不得越权',
      evidenceRefs: [{ eventId, quote: '显式请求不得越权', role: 'direct' }],
      userAuthorized: true,
    });
    assert.equal(created.status, 200);
    s.core.db.run("UPDATE memories SET status='review' WHERE subject_key='u02_explicit'");
    s.core.db.run("DELETE FROM memory_fts WHERE memory_id=?", created.json.data.memoryId);

    const explicit = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/memory/search', {
      query: '显式请求不得越权', status: 'review', includeNonAutoRecall: false, explicitUserHistoryRequest: true,
    });
    assert.equal(explicit.status, 400, JSON.stringify(explicit.json));
    assert.equal(explicit.json.error.code, 'INVALID_INPUT');
    assert.match(explicit.json.error.message, /仅管理查询可用/);

    const audit = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/memory/search', {
      query: '显式请求不得越权', status: 'review', includeNonAutoRecall: false, explicitUserHistoryRequest: true,
    });
    assert.equal(audit.status, 200);
    assert.equal(audit.json.data.items.length, 1, '所有者管理凭据仍可审计 review 状态');
  });
});

test('来源注册：host/profile 不可偷换（409）', async () => {
  await withServer(async (s) => {
    const r = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/sources/register', {
      sourceId: SRC,
      host: 'other-host',
      profile: 'other',
    });
    assert.equal(r.status, 409);
    assert.equal(r.json.error.code, 'OPERATION_CONFLICT');
  });
});

test('checkpoint 查询：未知会话返回 null', async () => {
  await withServer(async (s) => {
    const r = await call(
      s.base,
      s.secrets.adapterToken,
      'GET',
      `/v1/events/checkpoint?sourceId=${SRC}&conversationId=unknown`,
    );
    assert.equal(r.status, 200);
    assert.equal(r.json.data.checkpoint, null);
    assert.equal(r.json.data.coverage, null);
  });
});

test('分页：limit、nextCursor 与游标绑定查询条件', async () => {
  await withServer(async (s) => {
    const t = s.secrets.adapterToken;
    const events = Array.from({ length: 7 }, (_, i) =>
      envelope(SRC, CONV, { eventKey: `p${i}`, text: `分页内容 ${i}`, occurredAtMs: 1000 + i }),
    );
    const ing = await call(s.base, t, 'POST', '/v1/events', batch(SRC, CONV, events));
    assert.equal(ing.status, 200);

    const page1 = await call(s.base, t, 'POST', '/v1/history/search', { query: '分页内容', limit: 3 });
    assert.equal(page1.status, 200);
    assert.equal(page1.json.data.items.length, 3);
    assert.ok(page1.json.data.nextCursor);

    const page2 = await call(s.base, t, 'POST', '/v1/history/search', {
      query: '分页内容',
      limit: 3,
      cursor: page1.json.data.nextCursor,
    });
    assert.equal(page2.json.data.items.length, 3);
    const ids1 = page1.json.data.items.map((i: any) => i.eventRef.eventId);
    const ids2 = page2.json.data.items.map((i: any) => i.eventRef.eventId);
    assert.equal(new Set([...ids1, ...ids2]).size, 6);

    // 游标与查询条件绑定：换查询必须拒绝
    const mismatch = await call(s.base, t, 'POST', '/v1/history/search', {
      query: '其他内容',
      limit: 3,
      cursor: page1.json.data.nextCursor,
    });
    assert.equal(mismatch.status, 400);

    const over = await call(s.base, t, 'POST', '/v1/history/search', { query: '分页内容', limit: 101 });
    assert.equal(over.status, 400);
  });
});

test('附件：URL 编码 nativeId（含 / 与空格）单次解码，仅作数据库键', async () => {
  await withServer(async (s) => {
    const t = s.secrets.adapterToken;
    const nativeId = 'dir/sub/截图 01.png';
    const ing = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'att', text: '带附件', attachments: [{ nativeId }] })]),
    );
    assert.equal(ing.status, 200);
    const eventId = ing.json.data.committed[0].eventId;
    const bytes = Buffer.from('BINARY-内容', 'utf8');

    const put = await fetch(
      `${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`,
      {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${t}`,
          'content-type': 'application/octet-stream',
          'x-sha256': sha256Hex(bytes),
        },
        body: bytes,
      },
    );
    assert.equal(put.status, 200);
    const putJson = (await put.json()) as any;
    assert.equal(putJson.data.hash, sha256Hex(bytes));

    const get = await fetch(`${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`, {
      headers: { authorization: `Bearer ${t}` },
    });
    assert.equal(get.status, 200);
    assert.equal(await get.text(), 'BINARY-内容');

    // 错误 hash 拒绝
    const bad = await fetch(`${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${t}`,
        'content-type': 'application/octet-stream',
        'x-sha256': 'b'.repeat(64),
      },
      body: Buffer.from('OTHER'),
    });
    assert.equal(bad.status, 400);
    const badJson = (await bad.json()) as any;
    assert.equal(badJson.error.code, 'INVALID_HASH');

    // 未登记 nativeId
    const missing = await fetch(`${s.base}/v1/attachments/${eventId}?nativeId=nope`, {
      headers: { authorization: `Bearer ${t}` },
    });
    assert.equal(missing.status, 404);
  });
});

test('U02 附件读取复用事件资格：adapter 受控不可见，owner audit 可复核', async () => {
  await withServer(async (s) => {
    const t = s.secrets.adapterToken;
    const nativeId = 'policy.bin';
    const ing = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'att-policy', text: '受控附件事件', attachments: [{ nativeId }] })]),
    );
    const eventId = ing.json.data.committed[0].eventId;
    const bytes = Buffer.from('POLICY-BYTES', 'utf8');
    const put = await fetch(`${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${t}`, 'content-type': 'application/octet-stream', 'x-sha256': sha256Hex(bytes) },
      body: bytes,
    });
    assert.equal(put.status, 200);

    s.core.db.run(
      "INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state) VALUES('ctl-att','global','*','att-policy','[]',?,0,?, 'blocked')",
      eventId,
      Date.now(),
    );
    registerTextSelectors(s.core.db, s.core.store, 'ctl-att', ['受控附件事件']);

    const adapterGet = await fetch(`${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`, {
      headers: { authorization: `Bearer ${t}` },
    });
    assert.equal(adapterGet.status, 404);
    const ownerGet = await fetch(`${s.base}/v1/attachments/${eventId}?nativeId=${encodeURIComponent(nativeId)}`, {
      headers: { authorization: `Bearer ${s.secrets.ownerToken}` },
    });
    assert.equal(ownerGet.status, 200);
    assert.equal(await ownerGet.text(), 'POLICY-BYTES');
  });
});

test('原文回读：raw 分片、哈希与完整标志', async () => {
  await withServer(async (s) => {
    const t = s.secrets.adapterToken;
    const rawText = '原始字节 '.repeat(50);
    const ing = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'raw1', raw: rawText, text: '摘要文本' })]),
    );
    const ref = ing.json.data.committed[0];
    const first = await call(s.base, t, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'raw1', eventId: ref.eventId },
      mode: 'raw',
      offset: 0,
      maxBytes: 10,
    });
    assert.equal(first.status, 200);
    assert.equal(first.json.data.rawComplete, false);
    assert.equal(first.json.data.rawReturnedBytes, 10);
    const chunk1 = Buffer.from(first.json.data.rawBase64, 'base64');
    const second = await call(s.base, t, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'raw1', eventId: ref.eventId },
      mode: 'raw',
      offset: 10,
      maxBytes: 10 * 1024,
    });
    const chunk2 = Buffer.from(second.json.data.rawBase64, 'base64');
    assert.equal(Buffer.concat([chunk1, chunk2]).toString('utf8'), rawText);
    assert.equal(second.json.data.rawSha256, sha256Hex(Buffer.from(rawText, 'utf8')));
  });
});

test('受限事件（暂存/工具）默认不可读，所有者审计模式可读', async () => {
  await withServer(async (s) => {
    const t = s.secrets.adapterToken;
    const ing = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [
        envelope(SRC, CONV, { eventKey: 'st', text: '暂存内容', phase: 'staging' }),
        envelope(SRC, CONV, { eventKey: 'tool', text: '工具回执', actor: 'tool', kind: 'tool_result' }),
      ]),
    );
    const stId = ing.json.data.committed[0].eventId;
    const toolId = ing.json.data.committed[1].eventId;

    const denied = await call(s.base, t, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'st', eventId: stId },
      mode: 'text',
    });
    assert.equal(denied.status, 404);

    const search = await call(s.base, t, 'POST', '/v1/history/search', { query: '暂存内容' });
    assert.equal(search.json.data.items.length, 0);
    const toolSearch = await call(s.base, t, 'POST', '/v1/history/search', { query: '工具回执' });
    assert.equal(toolSearch.json.data.items.length, 0);
    const toolIncluded = await call(s.base, t, 'POST', '/v1/history/search', {
      query: '工具回执',
      includeTools: true,
    });
    assert.equal(toolIncluded.json.data.items.length, 1);

    const audit = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'st', eventId: stId },
      mode: 'text',
      audit: true,
    });
    assert.equal(audit.status, 200);
    assert.equal(audit.json.data.text, '暂存内容');
    const toolAudit = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'tool', eventId: toolId },
      mode: 'text',
      audit: true,
    });
    assert.equal(toolAudit.status, 200);
  });
});

test('status 不含正文与凭据', async () => {
  await withServer(async (s) => {
    const t = s.secrets.adapterToken;
    await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'secret', text: '敏感正文内容' })]),
    );
    const r = await call(s.base, t, 'GET', '/v1/status');
    assert.equal(r.status, 200);
    const text = JSON.stringify(r.json);
    assert.ok(!text.includes('敏感正文内容'));
    assert.ok(!text.includes(s.secrets.adapterToken));
    assert.ok(!text.includes(s.secrets.ownerToken));
    assert.equal(r.json.data.workerState, 'paused_no_model');
  });
});
