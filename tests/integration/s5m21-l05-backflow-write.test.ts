// S5-M2.1 M2.1-L05：提取前防回流复核。
// 六类输入链路全部覆盖：自身召回工具回执、助手转述召回内容、宿主压缩摘要、历史回放召回包装、
// 同一原始事件多次提交、已成功持久化的提取结果；并验证确定性来源过滤 + 证据资格判断 + 写入验证，
// 以及用户明确补充/确认/纠正/偏好变化/新增独立证据必须保留。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { persistPlan, contentFingerprint } from '../../src/core/recall-ledger';
import { eventClass, isExtractEligible } from '../../src/core/source-class';
import { applyMemoryUpdate, commitCandidates, getMemory } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { evidenceSummary } from '../../src/core/evidence-identity';
import type { MemoryCandidate } from '../../src/contracts/memory';
import { createMemoryAtRevision } from '../m21-fixtures';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'l05-src';
const CONV = 'conv-l05';

/** 与 src/core/extract.ts 中 dueEvents() 相同的选择条件（确定性过滤的唯一权威）。 */
const DUE_SQL = `SELECT COUNT(*) AS n FROM events e
   WHERE e.extract_status='pending' AND e.auto_eligible=1 AND e.is_current=1
     AND e.actor='human' AND e.phase='visible' AND e.text IS NOT NULL AND e.text!=''
     AND NOT EXISTS (SELECT 1 FROM event_source_class c WHERE c.event_id=e.id AND c.extract_eligible=0)`;

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-l05-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  try {
    fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

type Seed = { key: string; text?: string; raw?: string; rawEncoding?: string; actor?: string; kind?: string; occurredAtMs?: number };

function ingest(c: Core, items: Seed[]): number[] {
  const r = ingestBatch(
    c.db,
    c.store,
    parseBatch(
      batch(SRC, CONV, [
        ...items.map((e) =>
          envelope(SRC, CONV, {
            eventKey: e.key,
            text: e.text ?? null,
            raw: e.raw,
            rawEncoding: (e.rawEncoding ?? (e.raw === undefined ? 'source_bytes' : 'canonical_json')) as never,
            actor: (e.actor ?? 'human') as never,
            kind: (e.kind ?? 'user_message') as never,
            phase: 'visible',
            occurredAtMs: e.occurredAtMs,
          }),
        ),
      ]),
    ),
  );
  return r.committed.map((x) => x.eventId as number);
}

function plan(c: Core, planId: string, text: string, toolCallRef?: string): string {
  // 账本条目必须引用真实存在的记忆版本：recall_plan_items 对 memory_revisions 有外键，
  // 不允许关闭外键或伪造 memoryId。记忆正文即被召回的正文，指纹与块文本都取自真实内容。
  const mem = createMemoryAtRevision(c, {
    sourceId: SRC,
    operationId: `op-${planId}-ledger-mem`,
    subjectKey: `ledger-${planId}`,
    text,
    nowMs: NOW,
  });
  const block = `[记忆|${mem.memoryId}|r${mem.revision}] ${text}`;
  persistPlan(c.db, { inputHash: 'test-input-hash',
    planId,
    sourceId: SRC,
    conversationId: CONV,
    turnKey: 't1',
    requestKey: `rk-${planId}`,
    mode: 'tool',
    blockSha256: createHash('sha256').update(block).digest('hex'),
    memoryRevision: c.store.memoryRevision(),
    budget: 1200,
    estimatedTokens: 64,
    tokenEstimate: 'estimated',
    toolCallRef: toolCallRef ?? null,
    items: [
      {
        memoryId: mem.memoryId,
        revision: mem.revision,
        contentSha256: contentFingerprint(text),
        blockSha256: createHash('sha256').update(block).digest('hex'),
        charLen: text.length,
        estimatedTokens: 32,
        itemStatus: 'selected',
      },
    ],
    nowMs: NOW,
  });
  return block;
}

/** 证据引文取被引用事件的真实正文：quote 必须非空，且不得伪造与事件无关的引文。 */
function quoteOf(c: Core, eventId: number): string {
  const row = c.db.get<{ text: string | null }>('SELECT text FROM events WHERE id=?', eventId);
  const text = row?.text ?? null;
  if (text === null || text.length === 0) throw new Error(`事件 ${eventId} 没有可引用的正文`);
  return text;
}

function create(c: Core, opts: { operationId: string; subjectKey: string; text: string; refs: { eventId: number; role: 'direct' | 'support' | 'correction' }[]; action?: 'create' | 'revise'; targetId?: string }): { memoryId: string; revision: number } {
  const receipt = applyMemoryUpdate(
    c.db,
    c.store,
    parseMemoryUpdateRequest({
      operationId: opts.operationId,
      sourceId: SRC,
      action: opts.action ?? 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: opts.subjectKey,
      kind: 'fact',
      text: opts.text,
      evidenceRefs: opts.refs.map((r) => ({ eventId: r.eventId, quote: quoteOf(c, r.eventId), role: r.role })),
      targetId: opts.targetId,
    }),
    { owner: true, nowMs: NOW },
  );
  assert.ok(receipt.memoryId);
  return { memoryId: receipt.memoryId, revision: receipt.revision ?? 1 };
}

/* ------------------------- 六类输入链路的确定性过滤 ------------------------- */

test('L05-01 自身召回工具回执不进入待提取队列', () => {
  withCore((c) => {
    plan(c, 'p01', '用户喜欢喝美式咖啡', 'call-1');
    const [id] = ingest(c, [
      { key: 'k01', actor: 'tool', kind: 'tool_result', text: 'memory_search 返回：用户喜欢喝美式咖啡', raw: JSON.stringify({ toolCallId: 'call-1' }) },
    ]);
    const cls = eventClass(c.db, id!);
    assert.ok(cls !== undefined);
    assert.equal(cls.extractEligible, false);
    assert.equal(isExtractEligible(c.db, id!), false);
    assert.equal(c.db.get<{ n: number }>(DUE_SQL)!.n, 0);
  });
});

test('L05-02 助手转述召回内容不进入待提取队列', () => {
  withCore((c) => {
    plan(c, 'p02', '用户喜欢喝美式咖啡');
    const [id] = ingest(c, [{ key: 'k02', actor: 'assistant', kind: 'assistant_message', text: '根据记忆，您喜欢喝美式咖啡。' }]);
    const cls = eventClass(c.db, id!);
    assert.ok(cls !== undefined);
    assert.equal(cls.originKind, 'assistant_reply');
    assert.equal(cls.extractEligible, false);
    assert.equal(c.db.get<{ n: number }>(DUE_SQL)!.n, 0);
  });
});

test('L05-03 宿主压缩摘要不进入待提取队列', () => {
  withCore((c) => {
    const [id] = ingest(c, [{ key: 'k03', actor: 'host_synthetic', kind: 'compaction', text: '对话摘要：用户讨论了咖啡偏好。' }]);
    const cls = eventClass(c.db, id!);
    assert.ok(cls !== undefined);
    assert.equal(cls.originKind, 'host_synthetic');
    assert.equal(cls.extractEligible, false);
    assert.equal(c.db.get<{ n: number }>(DUE_SQL)!.n, 0);
  });
});

test('L05-04 历史回放召回包装不进入待提取队列', () => {
  withCore((c) => {
    plan(c, 'p04', '用户喜欢喝美式咖啡');
    const [id] = ingest(c, [
      { key: 'k04', text: '历史回放：用户喜欢喝美式咖啡', raw: JSON.stringify({ umcm: { planId: 'p04' } }) },
    ]);
    const cls = eventClass(c.db, id!);
    assert.ok(cls !== undefined);
    assert.equal(cls.originKind, 'umcm_recall_block');
    assert.equal(cls.extractEligible, false);
    assert.equal(c.db.get<{ n: number }>(DUE_SQL)!.n, 0);
  });
});

test('L05-05 同一原始事件多次提交：只保留一条独立证据', () => {
  withCore((c) => {
    const text = '我的邮箱是 a@example.com';
    const [a, b] = ingest(c, [
      { key: 'k05a', text, occurredAtMs: NOW },
      { key: 'k05b', text, occurredAtMs: NOW },
    ]);
    const m = create(c, { operationId: 'op-05', subjectKey: 'email', text, refs: [{ eventId: a!, role: 'direct' }, { eventId: b!, role: 'direct' }] });
    const summary = evidenceSummary(c.db, m.memoryId, m.revision);
    assert.equal(summary.total, 2);
    assert.equal(summary.independent, 1);
    assert.equal(summary.duplicateEventIds.length, 1);
  });
});

test('L05-06 已成功持久化的提取结果不会被再次提取', () => {
  withCore((c) => {
    const [human] = ingest(c, [{ key: 'k06h', text: '我住在苏州' }]);
    const m = create(c, { operationId: 'op-06', subjectKey: 'city', text: '我住在苏州', refs: [{ eventId: human!, role: 'direct' }] });
    assert.ok(getMemory(c.db, m.memoryId) !== undefined);
    // 提取结果作为助手/工具事件回写时不再进入待提取队列
    const [result] = ingest(c, [{ key: 'k06r', actor: 'assistant', kind: 'assistant_message', text: '已提取事实：用户住在苏州' }]);
    assert.equal(isExtractEligible(c.db, result!), false);
    assert.equal(c.db.get<{ n: number }>(DUE_SQL)!.n, 1, '待提取队列中只剩原始真人事件');
  });
});

/* ------------------------- 写入验证（不依赖提示词） ------------------------- */

test('L05-07 写入验证：直接证据全部来自召回派生时，自动候选被拒绝', () => {
  withCore((c) => {
    plan(c, 'p07', '用户喜欢喝美式咖啡');
    const [derived] = ingest(c, [{ key: 'k07', text: '召回内容', raw: JSON.stringify({ umcm: { planId: 'p07' } }) }]);
    const candidate: MemoryCandidate = {
      action: 'create',
      kind: 'fact',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'coffee',
      text: '用户喜欢喝美式咖啡',
      keywords: ['coffee'],
      evidence: 'explicit',
      sources: [{ eventId: derived!, quote: '召回内容', role: 'direct' }],
      reason: 'test',
    };
    const outcomes = commitCandidates(c.db, c.store, [candidate], {
      allowedEventIds: new Set([derived!]),
      sentText: new Map([[derived!, '召回内容']]),
      nowMs: NOW,
    });
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].result, 'rejected');
    assert.match(String(outcomes[0].reason ?? ''), /recall_derived_direct_only/);
  });
});

test('L05-08 写入验证：显式写入同样拒绝仅由召回派生支撑的新增事实', () => {
  withCore((c) => {
    plan(c, 'p08', '用户喜欢喝美式咖啡');
    const [d1, d2] = ingest(c, [
      { key: 'k08a', text: '召回内容 A', raw: JSON.stringify({ umcm: { planId: 'p08' } }) },
      { key: 'k08b', text: '召回内容 B', raw: JSON.stringify({ umcm: { planId: 'p08' } }) },
    ]);
    assert.throws(
      () => create(c, { operationId: 'op-08', subjectKey: 'coffee', text: '用户喜欢喝美式咖啡', refs: [{ eventId: d1!, role: 'direct' }, { eventId: d2!, role: 'direct' }] }),
      /召回|recall_derived/,
    );
  });
});

test('L05-09 防回流不禁止已有记忆的合法更新', () => {
  withCore((c) => {
    const [human] = ingest(c, [{ key: 'k09h', text: '我住在苏州' }]);
    const m = create(c, { operationId: 'op-09a', subjectKey: 'city', text: '我住在苏州', refs: [{ eventId: human!, role: 'direct' }] });
    plan(c, 'p09', '用户住在苏州');
    const [derived] = ingest(c, [{ key: 'k09d', text: '召回内容', raw: JSON.stringify({ umcm: { planId: 'p09' } }) }]);
    const [newHuman] = ingest(c, [{ key: 'k09n', text: '我搬到杭州了' }]);
    const receipt = applyMemoryUpdate(
      c.db,
      c.store,
      parseMemoryUpdateRequest({
        operationId: 'op-09b',
        sourceId: SRC,
        action: 'revise',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'city',
        kind: 'fact',
        text: '我住在杭州',
        evidenceRefs: [
          { eventId: newHuman!, quote: quoteOf(c, newHuman!), role: 'direct' },
          { eventId: derived!, quote: quoteOf(c, derived!), role: 'support' },
        ],
        targetId: m.memoryId,
        expectedRevision: m.revision,
      }),
      { owner: true, nowMs: NOW + 1 },
    );
    assert.ok(receipt.memoryId);
    const updated = getMemory(c.db, m.memoryId);
    assert.ok(updated !== undefined);
    assert.equal(updated.text, '我住在杭州');
  });
});

/* ------------------------- 必须保留的真实用户输入 ------------------------- */

test('L05-10 用户明确补充的新信息必须保留', () => {
  withCore((c) => {
    const [human] = ingest(c, [{ key: 'k10', text: '补充一下：我对花生过敏' }]);
    const m = create(c, { operationId: 'op-10', subjectKey: 'allergy', text: '用户对花生过敏', refs: [{ eventId: human!, role: 'direct' }] });
    assert.equal(getMemory(c.db, m.memoryId)?.text, '用户对花生过敏');
  });
});

test('L05-11 用户纠正必须保留并产生新版本', () => {
  withCore((c) => {
    const [h1] = ingest(c, [{ key: 'k11a', text: '我住在苏州' }]);
    const m = create(c, { operationId: 'op-11a', subjectKey: 'city', text: '我住在苏州', refs: [{ eventId: h1!, role: 'direct' }] });
    const [h2] = ingest(c, [{ key: 'k11b', text: '不对，我住在南京' }]);
    const receipt = applyMemoryUpdate(
      c.db,
      c.store,
      parseMemoryUpdateRequest({
        operationId: 'op-11b',
        sourceId: SRC,
        action: 'revise',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'city',
        kind: 'fact',
        text: '我住在南京',
        evidenceRefs: [{ eventId: h2!, quote: quoteOf(c, h2!), role: 'correction' }],
        targetId: m.memoryId,
        expectedRevision: m.revision,
      }),
      { owner: true, nowMs: NOW + 1 },
    );
    assert.ok((receipt.revision ?? 0) > m.revision, '纠正必须产生新版本');
    assert.equal(getMemory(c.db, m.memoryId)?.text, '我住在南京');
  });
});

test('L05-12 偏好变化必须保留', () => {
  withCore((c) => {
    const [h1] = ingest(c, [{ key: 'k12a', text: '我习惯用深色主题' }]);
    const m = create(c, { operationId: 'op-12a', subjectKey: 'theme', text: '用户偏好深色主题', refs: [{ eventId: h1!, role: 'direct' }] });
    const [h2] = ingest(c, [{ key: 'k12b', text: '以后请用浅色主题' }]);
    const receipt = applyMemoryUpdate(
      c.db,
      c.store,
      parseMemoryUpdateRequest({
        operationId: 'op-12b',
        sourceId: SRC,
        action: 'revise',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'theme',
        kind: 'preference',
        text: '用户偏好浅色主题',
        evidenceRefs: [{ eventId: h2!, quote: quoteOf(c, h2!), role: 'direct' }],
        targetId: m.memoryId,
        expectedRevision: m.revision,
      }),
      { owner: true, nowMs: NOW + 1 },
    );
    assert.ok(receipt.memoryId);
    assert.equal(getMemory(c.db, m.memoryId)?.text, '用户偏好浅色主题');
  });
});

test('L05-13 新增独立证据必须保留并计入独立证据', () => {
  withCore((c) => {
    plan(c, 'p13', '用户喜欢喝美式咖啡');
    const [derived] = ingest(c, [{ key: 'k13d', text: '召回内容', raw: JSON.stringify({ umcm: { planId: 'p13' } }) }]);
    const [human] = ingest(c, [{ key: 'k13h', text: '我今天点了美式咖啡' }]);
    const m = create(c, {
      operationId: 'op-13',
      subjectKey: 'coffee',
      text: '用户喜欢喝美式咖啡',
      refs: [{ eventId: human!, role: 'direct' }, { eventId: derived!, role: 'direct' }],
    });
    const summary = evidenceSummary(c.db, m.memoryId, m.revision);
    assert.equal(summary.independent, 1);
    assert.deepEqual(summary.recallDerivedEventIds, [derived]);
  });
});

test('L05-14 用户确认刚被召回的内容不得自动增加独立原始事实数量', () => {
  withCore((c) => {
    plan(c, 'p14', '用户喜欢喝美式咖啡');
    const [derived] = ingest(c, [{ key: 'k14d', text: '召回内容', raw: JSON.stringify({ umcm: { planId: 'p14' } }) }]);
    const [confirm] = ingest(c, [{ key: 'k14c', text: '是的，我确认我喜欢美式咖啡' }]);
    const m = create(c, {
      operationId: 'op-14',
      subjectKey: 'coffee',
      text: '用户喜欢喝美式咖啡',
      refs: [{ eventId: confirm!, role: 'direct' }, { eventId: derived!, role: 'direct' }],
    });
    const summary = evidenceSummary(c.db, m.memoryId, m.revision);
    assert.equal(summary.total, 2);
    assert.equal(summary.independent, 1, '用户确认不把召回内容变成新的独立原始事实');
  });
});

test('L05-15 确定性过滤发生在摄入时（不依赖任何提示词或模型调用）', () => {
  withCore((c) => {
    plan(c, 'p15', '用户喜欢喝美式咖啡');
    const [derived] = ingest(c, [{ key: 'k15', text: '召回内容', raw: JSON.stringify({ umcm: { planId: 'p15' } }) }]);
    // 分类在摄入返回前即已写入权威表
    const cls = eventClass(c.db, derived!);
    assert.ok(cls !== undefined);
    assert.equal(cls.classifier.length > 0, true);
    assert.equal(cls.extractEligible, false);
    // 该过滤与提示词无关：同一文本在没有账本计划时不会被判为召回派生
    const c2 = openCore(tempRoot('umcm-l05b-'));
    c2.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
    const r = ingestBatch(
      c2.db,
      c2.store,
      parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'k15b', text: '召回内容', actor: 'human', kind: 'user_message', phase: 'visible' })])),
    );
    const id2 = r.committed[0].eventId as number;
    assert.equal(eventClass(c2.db, id2)?.originKind, 'user_message');
    c2.close();
    removeRoot(c2.root);
  });
});
