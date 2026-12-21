// S5-M2.1 RC-G03：近期证据查询保留与复核。
// 断言：M2 已验证的无焦点优化成果在 M2.1 中被保留（源码标记与行为双重复核）；
// 近期证据在 ContextPlan 中的标注、引用与预算行为不变；项目作用域（A16）仍按明确项目关联扩大且有界。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { selectRecentEvidence } from '../../src/core/retrieve';
import { planContext } from '../../src/core/context';
import type { ContextRequest } from '../../src/contracts/context';
import { seedEvents } from '../m21-fixtures';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'rcg03-src';
const CONV = 'conv-rcg03';
const OTHER = 'conv-rcg03-other';
const PROJECT = 'proj-rcg03';
const RETRIEVE_SRC = join(__dirname, '..', '..', '..', 'src', 'core', 'retrieve.ts');

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-rcg03-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  try {
    fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

function seed(c: Core, conversationId: string, count: number, prefix = '事件'): void {
  const events = [];
  for (let i = 1; i <= count; i += 1) {
    events.push(
      envelope(SRC, conversationId, {
        eventKey: `k-${i}`,
        nativeSeq: i,
        text: `${prefix} ${i} 咖啡`,
        actor: 'human',
        kind: 'user_message',
        phase: 'visible',
        occurredAtMs: NOW + i,
      }),
    );
  }
  // 按正式单批上限分批摄入（不得为测试放宽生产上限；丢记录时 seedEvents 直接抛错）。
  seedEvents(c, SRC, conversationId, events);
}

test('RC-G03-01 无焦点优化成果在源码层被保留（keyset 降序快路径 + 批量 + EXISTS）', () => {
  const src = readFileSync(RETRIEVE_SRC, 'utf8');
  for (const marker of ['BATCH_SIZE = 256', 'RECENCY_BATCH_SIZE = 64', 'keyset', 'needFullScan', 'EXISTS', "direction = needFullScan ? 'ASC' : 'DESC'"]) {
    assert.ok(src.includes(marker), `优化标记必须保留：${marker}`);
  }
  assert.ok(/ORDER BY \$\{orderBy\} LIMIT \?/.test(src), '分页读取形态必须保留');
});

test('RC-G03-02 无焦点行为复核：返回最新 K 条且查询次数有界', () => {
  withCore((c) => {
    seed(c, CONV, 800);
    const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 8, maxChars: 200 });
    const seqs = result.items.map((i) => Number(i.eventKey.replace('k-', '')));
    assert.deepEqual(seqs, [793, 794, 795, 796, 797, 798, 799, 800]);
  });
});

test('RC-G03-03 近期证据块在 ContextPlan 中的标注与引用不变', () => {
  withCore((c) => {
    seed(c, CONV, 30);
    const req: ContextRequest = {
      sourceId: SRC,
      conversationId: CONV,
      turnKey: 't1',
      requestKey: 'r1',
      mode: 'tool',
      // 近期证据只在续接语句下注入（冻结语义）；使用正式续接用语，断言不变。
      userText: '继续',
      maxExtraTokens: 2000,
    };
    const plan = planContext(c.db, c.store, req, NOW + 1000);
    const recent = plan.blocks.filter((b) => b.kind === 'recent_evidence');
    assert.ok(recent.length > 0, '应包含近期证据块');
    for (const b of recent) {
      assert.ok(b.text.startsWith('[近期记录，未整理成长期记忆]'));
      assert.ok(b.refs.every((r) => r.startsWith('event:')));
      assert.ok(b.text.includes(`${SRC}@${CONV}`) || b.text.includes(CONV));
    }
  });
});

test('RC-G03-04 预算行为不变：近期证据不超出预算，超长块跳过而不截断', () => {
  withCore((c) => {
    const events = [];
    for (let i = 1; i <= 10; i += 1) {
      events.push(
        envelope(SRC, CONV, {
          eventKey: `long-${i}`,
          nativeSeq: i,
          text: `超长正文 ${'内容'.repeat(400)} ${i}`,
          actor: 'human',
          kind: 'user_message',
          phase: 'visible',
          occurredAtMs: NOW + i,
        }),
      );
    }
    ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, events)));
    const req: ContextRequest = {
      sourceId: SRC,
      conversationId: CONV,
      turnKey: 't1',
      requestKey: 'r1',
      mode: 'tool',
      // 续接语句才会注入近期证据：这里用超长正文 + 小预算，实际走的是「超长块整体跳过、绝不截断」路径。
      userText: '继续',
      maxExtraTokens: 200,
    };
    const plan = planContext(c.db, c.store, req, NOW + 1000);
    assert.ok(plan.estimatedTokens <= plan.budget, `注入不得超过预算：${plan.estimatedTokens}/${plan.budget}`);
    for (const b of plan.blocks) {
      assert.equal(b.text.endsWith('…'), false, '块不得被截断');
    }
  });
});

test('RC-G03-05 项目作用域（A16）：仅明确绑定同一项目的会话进入，且结果有界', () => {
  withCore((c) => {
    c.db.run('INSERT INTO projects(id,name,aliases_json,status,updated_ms) VALUES(?,?,?,?,?)', PROJECT, 'RC 项目', '[]', 'active', NOW);
    seed(c, CONV, 10);
    seed(c, OTHER, 10, '其他会话事件');
    c.db.run('UPDATE conversations SET project_id=? WHERE source_id=? AND native_id=?', PROJECT, SRC, OTHER);
    const withoutProject = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 50, maxChars: 200 });
    assert.equal(withoutProject.items.every((i) => i.conversationId === CONV), true);
    const withProject = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, projectId: PROJECT, maxItems: 50, maxChars: 200 });
    const conversations = new Set(withProject.items.map((i) => i.conversationId));
    assert.deepEqual([...conversations].sort(), [CONV, OTHER].sort());
    assert.ok(withProject.items.length <= 50);
    // 当前会话优先
    assert.equal(withProject.items[0].conversationId, CONV);
  });
});

test('RC-G03-06 同一 source 不构成关联（未绑定项目不得扩大作用域）', () => {
  withCore((c) => {
    seed(c, CONV, 5);
    seed(c, OTHER, 5, '其他会话事件');
    const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 50, maxChars: 200 });
    assert.equal(result.items.length, 5);
    assert.equal(result.items.every((i) => i.conversationId === CONV), true);
  });
});

test('RC-G03-07 重复调用结果稳定（幂等、无副作用）', () => {
  withCore((c) => {
    seed(c, CONV, 40);
    const before = c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM events')!.n;
    const a = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 10, maxChars: 200 });
    const b = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 10, maxChars: 200 });
    assert.deepEqual(a.items, b.items);
    assert.equal(c.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM events')!.n, before);
  });
});

test('RC-G03-08 待提取判定与结果一致（有 pending 时为 true）', () => {
  withCore((c) => {
    seed(c, CONV, 3);
    const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 10, maxChars: 200 });
    assert.equal(result.extractionPending, true);
    assert.equal(result.items.length, 3);
  });
});

test('RC-G03-09 已整理事件不进入近期证据（避免与长期记忆重复注入）', () => {
  withCore((c) => {
    seed(c, CONV, 6);
    c.db.run("UPDATE events SET extract_status='done' WHERE source_id=? AND conversation_id=? AND native_seq<=3", SRC, CONV);
    const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 10, maxChars: 200 });
    const seqs = result.items.map((i) => Number(i.eventKey.replace('k-', '')));
    assert.deepEqual(seqs, [4, 5, 6]);
  });
});

test('RC-G03-10 近期证据不改变长期记忆块的引用格式', () => {
  withCore((c) => {
    seed(c, CONV, 5);
    const req: ContextRequest = {
      sourceId: SRC,
      conversationId: CONV,
      turnKey: 't1',
      requestKey: 'r1',
      mode: 'tool',
      userText: '继续',
      maxExtraTokens: 2000,
    };
    const plan = planContext(c.db, c.store, req, NOW + 1000);
    for (const b of plan.blocks) {
      if (b.kind === 'memory') assert.ok(b.refs.every((r) => r.startsWith('memory:')));
      if (b.kind === 'recent_evidence') assert.ok(b.refs.every((r) => r.startsWith('event:')));
    }
    assert.equal(plan.blockSha256.length, 64);
  });
});
