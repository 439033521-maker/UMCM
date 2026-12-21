import test from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, tempRoot, removeRoot, envelope, batch, call, registerTestSource } from '../helpers';

const SRC = 'src-audit';
const CONV = 'conv-audit';

/** 反例回归：权限层与业务层必须使用同一个严格布尔解析结果。 */
test('审计绕过反例：非布尔 audit 一律 400，且不泄露受限内容', async () => {
  const root = tempRoot('umcm-audit-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const ing = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'st', text: '受限暂存内容', phase: 'staging' })]),
    );
    const eventId = ing.json.data.committed[0].eventId;

    // null 与缺省等价（安全默认 false），其余非布尔值一律拒绝
    for (const bad of ['false', 'true', '1', 1, 0, {}, []] as unknown[]) {
      const search = await call(s.base, t, 'POST', '/v1/history/search', { query: '受限暂存内容', audit: bad });
      assert.equal(search.status, 400, `audit=${JSON.stringify(bad)}`);
      assert.equal(search.json.error.code, 'INVALID_INPUT');
      assert.ok(!JSON.stringify(search.json).includes('受限暂存内容'));

      const read = await call(s.base, t, 'POST', '/v1/history/read', {
        eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'st', eventId },
        mode: 'text',
        audit: bad,
      });
      assert.equal(read.status, 400, `read audit=${JSON.stringify(bad)}`);
      assert.ok(!JSON.stringify(read.json).includes('受限暂存内容'));
    }

    // null 等同缺省：普通模式，受限内容仍不可见
    const nullAudit = await call(s.base, t, 'POST', '/v1/history/search', { query: '受限暂存内容', audit: null });
    assert.equal(nullAudit.status, 200);
    assert.equal(nullAudit.json.data.items.length, 0);
    assert.equal(nullAudit.json.data.auditScan, undefined);

    // includeTools 同样严格
    const tools = await call(s.base, t, 'POST', '/v1/history/search', { query: '受限暂存内容', includeTools: 'true' });
    assert.equal(tools.status, 400);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('审计绕过反例：adapter token 传 audit:true 仍为 401（严格布尔不再被真值绕过）', async () => {
  const root = tempRoot('umcm-audit2-');
  const s = await startTestServer(root);
  try {
    const t = s.secrets.adapterToken;
    await registerTestSource(s.base, t, SRC);
    const ing = await call(
      s.base,
      t,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'st', text: '受限暂存内容', phase: 'staging' })]),
    );
    const eventId = ing.json.data.committed[0].eventId;

    const search = await call(s.base, t, 'POST', '/v1/history/search', { query: '受限暂存内容', audit: true });
    assert.equal(search.status, 401);
    assert.equal(search.json.error.code, 'UNAUTHORIZED');

    const read = await call(s.base, t, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'st', eventId },
      mode: 'text',
      audit: true,
    });
    assert.equal(read.status, 401);

    // 所有者凭据 + audit:true 才可读
    const okRead = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'st', eventId },
      mode: 'text',
      audit: true,
    });
    assert.equal(okRead.status, 200);
    assert.equal(okRead.json.data.text, '受限暂存内容');

    // 凭据分离：所有者 token 不能走普通（适配器）读取路径
    const noAudit = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'st', eventId },
      mode: 'text',
    });
    assert.equal(noAudit.status, 401);

    // 无凭据：401，且不解析请求体
    const anon = await call(s.base, null, 'POST', '/v1/history/search', { query: '受限暂存内容', audit: true });
    assert.equal(anon.status, 401);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});
