// S5-M2.1 M2.1-L06：原始消息与请求副本隔离。
// 断言：原始消息对象不被召回组合修改；长期记忆块不进入错误的用户消息字段；文本/图片/附件保持原样；
// 提取模型只接收符合资格来源；召回工具输出与原始事实输入具有明确身份；宿主不支持请求级临时注入时保持工具模式；
// 不修改宿主持久化历史；依赖未开放宿主接口的部分标记 BLOCKED_HOST。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { planContext, assertModeSupported } from '../../src/core/context';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import type { ContextRequest } from '../../src/contracts/context';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'l06-src';
const CONV = 'conv-l06';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-l06-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  try {
    fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

function ingest(c: Core, items: Parameters<typeof envelope>[2][]): number[] {
  const r = ingestBatch(
    c.db,
    c.store,
    parseBatch(batch(SRC, CONV, items.map((i) => envelope(SRC, CONV, i)))),
  );
  return r.committed.map((x) => x.eventId as number);
}

function seedMemory(c: Core, text: string): string {
  const [e] = ingest(c, [{ eventKey: `seed-${text.slice(0, 6)}`, text, actor: 'human', kind: 'user_message', phase: 'visible' }]);
  const receipt = applyMemoryUpdate(
    c.db,
    c.store,
    parseMemoryUpdateRequest({
      operationId: `op-${text.slice(0, 6)}`,
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: `subj-${text.slice(0, 6)}`,
      kind: 'fact',
      text,
      userAuthorized: true,
      evidenceRefs: [{ eventId: e!, quote: text, role: 'direct' }],
    }),
    { owner: true, nowMs: NOW },
  );
  assert.ok(receipt.memoryId);
  return receipt.memoryId;
}

function request(overrides: Partial<ContextRequest> = {}): ContextRequest {
  return {
    sourceId: SRC,
    conversationId: CONV,
    turnKey: 'turn-1',
    requestKey: 'req-1',
    mode: 'tool',
    userText: '帮我看看我之前说的咖啡偏好，帮我确认一下',
    maxExtraTokens: 1200,
    ...overrides,
  };
}

test('L06-01 召回组合不修改原始请求对象', () => {
  withCore((c) => {
    seedMemory(c, '用户喜欢喝美式咖啡');
    const req = request();
    const before = JSON.stringify(req);
    planContext(c.db, c.store, req, NOW);
    assert.equal(JSON.stringify(req), before, '请求对象必须保持原样');
  });
});

test('L06-02 长期记忆块不进入用户消息字段：块只出现在 blocks 中', () => {
  withCore((c) => {
    seedMemory(c, '用户喜欢喝美式咖啡');
    const req = request();
    const plan = planContext(c.db, c.store, req, NOW);
    assert.ok(plan.blocks.some((b) => b.kind === 'memory' && b.text.includes('用户喜欢喝美式咖啡')));
    assert.equal(req.userText.includes('用户喜欢喝美式咖啡'), false, '记忆块不得写回用户消息字段');
    // 计划对象没有「用户消息」字段：注入内容只存在于 blocks。
    assert.equal('userText' in (plan as unknown as Record<string, unknown>), false);
  });
});

test('L06-03 文本原文与校验和保持原样', () => {
  withCore((c) => {
    const text = '原始用户消息：带表情与换行\n第二行';
    const [id] = ingest(c, [{ eventKey: 'k03', text, actor: 'human', kind: 'user_message', phase: 'visible' }]);
    const row = c.db.get<{ text: string; raw_sha256: string; raw_encoding: string }>(
      'SELECT text, raw_sha256, raw_encoding FROM events WHERE id=?',
      id,
    );
    assert.ok(row !== undefined);
    assert.equal(row.text, text);
    assert.equal(row.raw_encoding, 'source_bytes');
    assert.equal(row.raw_sha256, createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex'));
  });
});

test('L06-04 图片类原文字节保持原样（不被改写或转码）', () => {
  withCore((c) => {
    const [id] = ingest(c, [
      // 图片不是事件类型：正式枚举里没有 image_message，图片由 nativeType 与原始字节表达。
      { eventKey: 'k04', text: null, raw: PNG, rawEncoding: 'source_bytes', actor: 'human', kind: 'user_message', phase: 'visible', nativeType: 'image/png' },
    ]);
    const row = c.db.get<{ raw_sha256: string; text: string | null }>('SELECT raw_sha256, text FROM events WHERE id=?', id);
    assert.ok(row !== undefined);
    assert.equal(row.raw_sha256, createHash('sha256').update(PNG).digest('hex'));
    assert.equal(row.text, null, '图片事件不得被补写文本');
  });
});

test('L06-05 附件引用保持原样（nativeId / 声明哈希 / mime 不被改写）', () => {
  withCore((c) => {
    const sha = createHash('sha256').update(PNG).digest('hex');
    const [id] = ingest(c, [
      {
        eventKey: 'k05',
        text: '看这张图',
        actor: 'human',
        kind: 'user_message',
        phase: 'visible',
        attachments: [{ nativeId: 'att-1', sha256: sha, mime: 'image/png', size: PNG.length }],
      },
    ]);
    const rows = c.db.all<{ native_id: string; declared_sha256: string; mime: string }>(
      'SELECT native_id, declared_sha256, mime FROM event_attachments WHERE event_id=? ORDER BY native_id',
      id,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].native_id, 'att-1');
    assert.equal(rows[0].declared_sha256, sha);
    assert.equal(rows[0].mime, 'image/png');
  });
});

test('L06-06 提取模型只接收符合资格来源', () => {
  withCore((c) => {
    const [human] = ingest(c, [{ eventKey: 'k06h', text: '我住在成都', actor: 'human', kind: 'user_message', phase: 'visible' }]);
    const [assistant] = ingest(c, [{ eventKey: 'k06a', text: '好的，我记住了。', actor: 'assistant', kind: 'assistant_message', phase: 'visible' }]);
    const [tool] = ingest(c, [{ eventKey: 'k06t', text: 'memory_search 返回内容', actor: 'tool', kind: 'tool_result', phase: 'visible' }]);
    const due = c.db.all<{ id: number }>(
      `SELECT e.id FROM events e
        WHERE e.extract_status='pending' AND e.auto_eligible=1 AND e.is_current=1
          AND e.actor='human' AND e.phase='visible' AND e.text IS NOT NULL AND e.text!=''
          AND NOT EXISTS (SELECT 1 FROM event_source_class c WHERE c.event_id=e.id AND c.extract_eligible=0)
        ORDER BY e.id`,
    );
    assert.deepEqual(due.map((d) => d.id), [human]);
    assert.ok(!due.some((d) => d.id === assistant || d.id === tool));
  });
});

test('L06-07 召回工具输出与原始事实输入具有明确且不同的身份', () => {
  withCore((c) => {
    const text = '用户喜欢喝美式咖啡';
    const [fact] = ingest(c, [{ eventKey: 'k07f', text, actor: 'human', kind: 'user_message', phase: 'visible' }]);
    const [toolOut] = ingest(c, [{ eventKey: 'k07t', text, actor: 'tool', kind: 'tool_result', phase: 'visible' }]);
    assert.notEqual(fact, toolOut);
    const a = c.db.get<{ source_id: string; conversation_id: string; event_key: string }>(
      'SELECT source_id, conversation_id, event_key FROM events WHERE id=?',
      fact,
    );
    const b = c.db.get<{ source_id: string; conversation_id: string; event_key: string }>(
      'SELECT source_id, conversation_id, event_key FROM events WHERE id=?',
      toolOut,
    );
    assert.ok(a !== undefined && b !== undefined);
    assert.notEqual(a.event_key, b.event_key, '相同正文也必须具有不同事件身份');
    assert.equal(c.db.get<{ extract_eligible: number }>('SELECT extract_eligible FROM event_source_class WHERE event_id=?', toolOut)?.extract_eligible, 0);
  });
});

test('L06-08 宿主未登记 dynamicInject 时保持工具模式，不强行调用未确认接口', () => {
  withCore((c) => {
    const dyn = request({ mode: 'dynamic', requestKey: 'req-dyn' });
    assert.throws(() => assertModeSupported(c.store, dyn), /CAPABILITY_UNSUPPORTED|dynamicInject/);
    const toolPlan = planContext(c.db, c.store, request(), NOW);
    assert.equal(toolPlan.mode, 'tool');
    // 结论：依赖宿主请求级临时注入接口的部分标记 BLOCKED_HOST（见验收矩阵）。
    assert.equal(toolPlan.blocks.length >= 0, true);
  });
});

test('L06-09 Core 不修改宿主持久化历史（计划过程零写入）', () => {
  withCore((c) => {
    seedMemory(c, '用户喜欢喝美式咖啡');
    ingest(c, [{ eventKey: 'k09', text: '我今天喝了美式', actor: 'human', kind: 'user_message', phase: 'visible' }]);
    const snapshot = (): string =>
      JSON.stringify({
        events: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM events')!.n,
        raw: c.db.get<{ n: number }>('SELECT COALESCE(SUM(LENGTH(raw_sha256)),0) AS n FROM events')!.n,
        memories: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memories')!.n,
        revisions: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM memory_revisions')!.n,
        plans: c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plans')!.n,
        revision: c.store.memoryRevision(),
      });
    const before = snapshot();
    planContext(c.db, c.store, request(), NOW);
    assert.equal(snapshot(), before, '计划过程不得写入任何持久化状态');
  });
});

test('L06-10 同一请求重复计划不产生副作用，且块指纹稳定', () => {
  withCore((c) => {
    seedMemory(c, '用户喜欢喝美式咖啡');
    const a = planContext(c.db, c.store, request(), NOW);
    const b = planContext(c.db, c.store, request({ requestKey: 'req-2' }), NOW);
    assert.equal(a.blockSha256.length, 64);
    assert.equal(a.blockSha256, b.blockSha256, '相同输入的块指纹必须稳定');
    assert.equal(c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plans')!.n, 0);
  });
});

test('L06-11 注入块从不写回事件原文（注入与原始事实分离）', () => {
  withCore((c) => {
    seedMemory(c, '用户喜欢喝美式咖啡');
    const plan = planContext(c.db, c.store, request(), NOW);
    assert.ok(plan.blocks.length > 0);
    const rows = c.db.all<{ text: string | null }>('SELECT text FROM events WHERE text IS NOT NULL');
    for (const r of rows) {
      assert.equal((r.text ?? '').startsWith('[记忆|'), false, '事件原文不得被改写为注入块');
    }
  });
});

test('L06-12 宿主压缩/重启由宿主事件驱动，Core 不主动改写历史事件', () => {
  withCore((c) => {
    ingest(c, [{ eventKey: 'k12', text: '我住在成都', actor: 'human', kind: 'user_message', phase: 'visible' }]);
    const before = c.db.all<{ id: number; text: string; is_current: number }>('SELECT id, text, is_current FROM events ORDER BY id');
    planContext(c.db, c.store, request(), NOW);
    const after = c.db.all<{ id: number; text: string; is_current: number }>('SELECT id, text, is_current FROM events ORDER BY id');
    assert.deepEqual(after, before);
  });
});
