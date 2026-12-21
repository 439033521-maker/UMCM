// S5-M2.1 M2.1-L03：自身召回识别（Self-recall Identification）。
// 六类信号：召回计划 ID、记忆版本 ID、工具调用关联、宿主消息 ID、结构化元数据、块指纹。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { persistPlan, detectSelfRecall, contentFingerprint } from '../../src/core/recall-ledger';
import { eventClass, isExtractEligible } from '../../src/core/source-class';
import { derivedFromRecall } from '../../src/core/lineage';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { evidenceSummary } from '../../src/core/evidence-identity';
import { createMemoryAtRevision } from '../m21-fixtures';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'l03-src';
const CONV = 'conv-l03';
const MEM_TEXT = '用户每周三下午三点有固定评审会议';

function core(): Core {
  const c = openCore(tempRoot('umcm-l03-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  return c;
}

function plan(c: Core, opts: { planId: string; mode?: 'tool' | 'dynamic'; toolCallRef?: string | null; hostMessageRef?: string | null; revision?: number; text?: string }): { block: string; memoryId: string; revision: number } {
  const text = opts.text ?? MEM_TEXT;
  const revision = opts.revision ?? 2;
  // 账本条目必须引用真实存在的记忆版本（外键完整），不得伪造 ID。
  const ref = createMemoryAtRevision(c, {
    sourceId: SRC,
    operationId: `l03-${opts.planId}`,
    subjectKey: `l03.${opts.planId}`,
    text,
    revision,
    nowMs: NOW,
  });
  const memoryId = ref.memoryId;
  const block = `[记忆|${memoryId}|r${ref.revision}] ${text}`;
  persistPlan(c.db, { inputHash: 'test-input-hash',
    planId: opts.planId,
    sourceId: SRC,
    conversationId: CONV,
    turnKey: 'turn-1',
    requestKey: `rk-${opts.planId}`,
    mode: opts.mode ?? 'tool',
    blockSha256: createHash('sha256').update(block).digest('hex'),
    memoryRevision: 1,
    budget: 1200,
    estimatedTokens: 64,
    tokenEstimate: 'estimated',
    toolCallRef: opts.toolCallRef ?? null,
    items: [
      {
        memoryId,
        revision: ref.revision,
        contentSha256: contentFingerprint(text),
        blockSha256: createHash('sha256').update(block).digest('hex'),
        charLen: text.length,
        estimatedTokens: 32,
        itemStatus: 'selected',
      },
    ],
    nowMs: NOW,
  });
  if (opts.hostMessageRef !== undefined && opts.hostMessageRef !== null) {
    c.db.run('UPDATE recall_plans SET host_message_ref=? WHERE plan_id=?', opts.hostMessageRef, opts.planId);
  }
  return { block, memoryId, revision: ref.revision };
}

function ingestOne(c: Core, input: { key: string; text?: string; raw?: string; rawEncoding?: string; actor?: string; kind?: string }): number {
  const r = ingestBatch(
    c.db,
    c.store,
    parseBatch(
      batch(SRC, CONV, [
        envelope(SRC, CONV, {
          eventKey: input.key,
          text: input.text ?? null,
          raw: input.raw,
          rawEncoding: (input.rawEncoding ?? (input.raw === undefined ? 'source_bytes' : 'canonical_json')) as never,
          actor: (input.actor ?? 'human') as never,
          kind: (input.kind ?? 'user_message') as never,
          phase: 'visible',
        }),
      ]),
    ),
  );
  const id = r.committed[0].eventId;
  assert.ok(typeof id === 'number');
  return id as number;
}

test('L03-01 块标记信号：召回块标记可识别', () => {
  const c = core();
  const m = detectSelfRecall(c.db, '[记忆|mem-l03|r2] 任意正文');
  assert.equal(m.matched, true);
  assert.ok(m.basis.includes('recall_block_marker'));
  c.close();
  removeRoot(c.root);
});

test('L03-02 块指纹信号：整段注入块指纹命中', () => {
  const c = core();
  const { block } = plan(c, { planId: 'p02' });
  const m = detectSelfRecall(c.db, block);
  assert.equal(m.matched, true);
  assert.ok(m.basis.includes('ledger_block_fingerprint'));
  assert.ok(m.planIds.includes('p02'));
  c.close();
  removeRoot(c.root);
});

test('L03-03 正文指纹信号：仅正文（无标记）也能命中', () => {
  const c = core();
  plan(c, { planId: 'p03' });
  // 正文出现在独立一行（无块标记）：按行指纹命中账本条目。
  const m = detectSelfRecall(c.db, `用户提到：\n${MEM_TEXT}`);
  assert.equal(m.matched, true);
  assert.ok(m.basis.includes('ledger_content_fingerprint'));
  c.close();
  removeRoot(c.root);
});

test('L03-04 结构化元数据：召回计划 ID 命中账本', () => {
  const c = core();
  plan(c, { planId: 'p04' });
  const id = ingestOne(c, {
    key: 'e04',
    text: '宿主重放的助手历史文本',
    raw: JSON.stringify({ umcm: { planId: 'p04' }, text: '宿主重放的助手历史文本' }),
  });
  const cls = eventClass(c.db, id);
  assert.ok(cls !== undefined);
  assert.equal(cls.originKind, 'umcm_recall_block');
  assert.equal(cls.extractEligible, false);
  assert.equal(cls.independentOfRecall, false);
  assert.ok((cls.basis.selfRecall as string[]).includes('ledger_plan_id'));
  assert.equal(isExtractEligible(c.db, id), false);
  c.close();
  removeRoot(c.root);
});

test('L03-05 结构化元数据：记忆版本 ID 命中账本条目', () => {
  const c = core();
  const p05 = plan(c, { planId: 'p05', revision: 4 });
  const id = ingestOne(c, {
    key: 'e05',
    text: '宿主压缩摘要中的记忆片段',
    raw: JSON.stringify({ umcm: { memoryVersions: [`${p05.memoryId}@4`] } }),
  });
  const cls = eventClass(c.db, id);
  assert.ok(cls !== undefined);
  assert.equal(cls.originKind, 'umcm_recall_block');
  assert.ok((cls.basis.selfRecall as string[]).includes('ledger_memory_version'));
  assert.deepEqual(derivedFromRecall(c.db, id).planIds, ['p05']);
  c.close();
  removeRoot(c.root);
});

test('L03-06 结构化元数据：工具调用关联命中账本（context_lookup / memory_search 等记忆工具）', () => {
  const c = core();
  plan(c, { planId: 'p06', toolCallRef: 'call-77' });
  const id = ingestOne(c, {
    key: 'e06',
    actor: 'tool',
    kind: 'tool_result',
    text: 'memory_search 返回：与查询相关的记忆',
    raw: JSON.stringify({ toolCallId: 'call-77', name: 'memory_search', content: '与查询相关的记忆' }),
  });
  const cls = eventClass(c.db, id);
  assert.ok(cls !== undefined);
  assert.ok((cls.basis.selfRecall as string[]).includes('ledger_tool_call'));
  assert.equal(cls.extractEligible, false);
  c.close();
  removeRoot(c.root);
});

test('L03-07 结构化元数据：宿主消息 ID 命中账本', () => {
  const c = core();
  plan(c, { planId: 'p07', hostMessageRef: 'host-msg-9' });
  const id = ingestOne(c, {
    key: 'e07',
    text: '宿主历史回放包装',
    raw: JSON.stringify({ hostMessageId: 'host-msg-9', text: '宿主历史回放包装' }),
  });
  const cls = eventClass(c.db, id);
  assert.ok(cls !== undefined);
  assert.ok((cls.basis.selfRecall as string[]).includes('ledger_host_message'));
  c.close();
  removeRoot(c.root);
});

test('L03-08 自动召回（dynamic 模式）同样可识别', () => {
  const c = core();
  const { block } = plan(c, { planId: 'p08', mode: 'dynamic' });
  const m = detectSelfRecall(c.db, block);
  assert.equal(m.matched, true);
  assert.ok(m.planIds.includes('p08'));
  c.close();
  removeRoot(c.root);
});

test('L03-09 未来临时注入块：宿主声明的计划 ID 未进账本也按声明识别', () => {
  const c = core();
  const id = ingestOne(c, {
    key: 'e09',
    text: '临时注入块内容',
    raw: JSON.stringify({ umcm: { planId: 'future-plan-1' }, text: '临时注入块内容' }),
  });
  const cls = eventClass(c.db, id);
  assert.ok(cls !== undefined);
  assert.equal(cls.originKind, 'umcm_recall_block');
  assert.ok((cls.basis.selfRecall as string[]).includes('declared_plan_id'));
  assert.equal(cls.extractEligible, false);
  c.close();
  removeRoot(c.root);
});

test('L03-10 无任何信号时不得误判为自身召回', () => {
  const c = core();
  plan(c, { planId: 'p10' });
  const id = ingestOne(c, { key: 'e10', text: '我下周要去上海出差三天，请帮我记一下' });
  const cls = eventClass(c.db, id);
  assert.ok(cls !== undefined);
  assert.equal(cls.originKind, 'user_message');
  assert.equal(cls.extractEligible, true);
  assert.equal(cls.independentOfRecall, true);
  c.close();
  removeRoot(c.root);
});

test('L03-11 非 canonical_json 原文与非法 JSON 不产生结构化信号', () => {
  const c = core();
  const a = ingestOne(c, { key: 'e11a', text: '普通文本', raw: JSON.stringify({ umcm: { planId: 'x' } }), rawEncoding: 'source_bytes' });
  const b = ingestOne(c, { key: 'e11b', text: '普通文本', raw: '{not json', rawEncoding: 'canonical_json' });
  for (const id of [a, b]) {
    const cls = eventClass(c.db, id);
    assert.ok(cls !== undefined);
    assert.equal(cls.originKind, 'user_message');
    assert.equal(cls.basis.recallMeta, undefined);
  }
  c.close();
  removeRoot(c.root);
});

test('L03-12 自身召回内容保留原始归档与审计，但不得单独成为新增事实的直接证据', () => {
  const c = core();
  plan(c, { planId: 'p12' });
  const id = ingestOne(c, {
    key: 'e12',
    text: '宿主回放的召回内容',
    raw: JSON.stringify({ umcm: { planId: 'p12' } }),
  });
  // 原始归档保留
  const row = c.db.get<{ text: string; raw_sha256: string }>('SELECT text, raw_sha256 FROM events WHERE id=?', id);
  assert.ok(row !== undefined);
  assert.equal(row.text, '宿主回放的召回内容');
  assert.equal(row.raw_sha256.length, 64);
  // 审计：分类与血缘都在
  assert.equal(derivedFromRecall(c.db, id).derived, true);
  // 单独作为 direct 证据写入被拒绝
  assert.throws(
    () =>
      applyMemoryUpdate(
        c.db,
        c.store,
        parseMemoryUpdateRequest({
          operationId: 'op-l03-12',
          sourceId: SRC,
          action: 'create',
          scope: 'global',
          scopeId: '*',
          subjectKey: 'l03.backflow',
          kind: 'fact',
          text: '由召回内容派生的事实',
          evidenceRefs: [{ eventId: id, role: 'direct' }],
        }),
        { owner: true, nowMs: NOW },
      ),
    /召回|recall_derived|校验失败/,
  );
  c.close();
  removeRoot(c.root);
});

test('L03-13 与真人证据同时引用时：可作为补充，但不计入独立证据数量', () => {
  const c = core();
  plan(c, { planId: 'p13' });
  const human = ingestOne(c, { key: 'e13h', text: '我确认每周三下午三点有评审会议' });
  const recall = ingestOne(c, { key: 'e13r', text: '召回内容', raw: JSON.stringify({ umcm: { planId: 'p13' } }) });
  const receipt = applyMemoryUpdate(
    c.db,
    c.store,
    parseMemoryUpdateRequest({
      operationId: 'op-l03-13',
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'l03.mixed',
      kind: 'fact',
      text: '每周三下午三点有评审会议',
      evidenceRefs: [
        { eventId: human, quote: '我确认每周三下午三点有评审会议', role: 'direct' },
        { eventId: recall, quote: '召回内容', role: 'direct' },
      ],
    }),
    { owner: true, nowMs: NOW },
  );
  const memoryId = receipt.memoryId;
  assert.ok(memoryId, '创建必须返回 memoryId');
  const summary = evidenceSummary(c.db, memoryId, receipt.revision ?? 1);
  assert.equal(summary.total, 2);
  assert.equal(summary.independent, 1, '召回派生证据不计入独立证据');
  assert.deepEqual(summary.recallDerivedEventIds, [recall]);
  c.close();
  removeRoot(c.root);
});
