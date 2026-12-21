// S5-M3：语义候选、实体别名、归并治理、回流与索引生命周期专项。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate, commitCandidates } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { retrieveCandidates } from '../../src/core/candidates';
import { selectMemories, selectRecentEvidence } from '../../src/core/retrieve';
import { conversationScopeId } from '../../src/core/identity';
import {
  FixedVectorProvider, InMemoryVectorIndex, resolveAlias, semanticSimilarity, understandQuery,
} from '../../src/core/semantic';
import { assessFactPair, assessSemanticBackflow, diagnoseDuplicates } from '../../src/core/merge';

const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const SRC = 'm3-src';
const CONV = 'conv-m3';

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-m3-'));
  c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try { fn(c); } finally { c.close(); removeRoot(c.root); }
}

function addFact(c: Core, key: string, text: string): string {
  const receipt = ingestBatch(c.db, c.store, parseBatch(batch(SRC, `conv-${key}`, [
    envelope(SRC, `conv-${key}`, { eventKey: `ev-${key}`, text, actor: 'human', occurredAtMs: NOW - 86400000 }),
  ])));
  const eventId = receipt.committed[0]!.eventId;
  return applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
    operationId: `op-${key}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey: key, kind: 'fact', text, keywords: [], userAuthorized: true,
    evidenceRefs: [{ eventId, quote: text, role: 'direct' }],
  }), { owner: true, nowMs: NOW - 86400000 }).memoryId!;
}

test('M3-S01 换说法仍可召回：主力手机同义/英文查询命中语义路径', () => {
  withCore((c) => {
    const id = addFact(c, 'phone', '用户主力手机为 iQOO 15');
    addFact(c, 'case', '用户手机壳颜色为蓝色');
    for (const q of ['我现在用的是什么手机', '我主力机的型号', 'What phone am I currently using']) {
      const result = retrieveCandidates(c.db, { text: q, nowMs: NOW, intent: 'auto_recall', conversationKey: conversationScopeId(SRC, CONV), maxCandidates: 10 });
      assert.ok(result.candidates.some((x) => x.row.id === id), q);
      assert.ok(result.diagnostics.semanticConcepts.includes('phone'), q);
    }
    const ranked = selectMemories(c.db, { store: c.store, userText: '我现在用的是什么手机', conversationKey: conversationScopeId(SRC, CONV), visibleMemoryIds: [], nowMs: NOW });
    assert.equal(ranked[0]?.row.id, id);
  });
});

test('M3-S02 无答案属性查询不因实体相同而误注入', () => {
  withCore((c) => {
    addFact(c, 'phone', '用户主力手机为 iQOO 15');
    const ranked = selectMemories(c.db, { store: c.store, userText: '我手机的 IMEI 号码是多少', conversationKey: conversationScopeId(SRC, CONV), visibleMemoryIds: [], nowMs: NOW });
    assert.equal(ranked.length, 0);
  });
});

test('M3-D02 别名消歧：Go 语言与 DSH Go 不自动归并', () => {
  assert.equal(resolveAlias('Go 语言的 goroutine').canonical, 'go-language');
  assert.equal(resolveAlias('DSH Go 插件').canonical, 'dsh-go');
  assert.equal(resolveAlias('Go').certainty, 'unknown');
  assert.equal(resolveAlias('Go 插件宿主适配').certainty, 'candidate');
});

test('M3-D04 易误归并硬检查：冲突/计划/否定不自动合并', () => {
  const city = assessFactPair({ text: '我住在上海', subjectKey: 'city' }, { text: '我住在北京', subjectKey: 'city' });
  assert.equal(city.relation, 'conflict');
  assert.equal(city.autoMergeAllowed, false);
  const plan = assessFactPair({ text: '我计划购买电脑' }, { text: '我已经购买了电脑' });
  assert.equal(plan.autoMergeAllowed, false);
  assert.ok(plan.blockers.includes('plan-vs-completed'));
  const identical = assessFactPair({ text: '我住在上海' }, { text: '我住在上海' });
  assert.equal(identical.autoMergeAllowed, true);
  const synonymous = assessFactPair({ text: '我住在上海' }, { text: '我现居上海' });
  assert.equal(synonymous.relation, 'synonymous');
  assert.equal(synonymous.autoMergeAllowed, false, '同义待确认，不自动合并');
});

test('M3-D06 既有重复诊断只预览不自动全库合并', () => {
  const diagnostics = diagnoseDuplicates([
    { id: 'a', text: '我住在上海', subjectKey: 'city' },
    { id: 'b', text: '我住在上海', subjectKey: 'city2' },
    { id: 'c', text: '我住在北京', subjectKey: 'city3' },
  ]);
  assert.ok(diagnostics.length >= 1);
  assert.ok(diagnostics.every((d) => d.preview.note.length > 0));
});

test('M3-D07 语义回流不误伤用户确认与新事实', () => {
  assert.equal(assessSemanticBackflow('用户现居上海', ['用户住在上海']).likelyDerived, true);
  assert.equal(assessSemanticBackflow('对，我确实住在上海，另外换了工作', ['用户住在上海'], { userConfirmed: true, hasNewFact: true }).likelyDerived, false);
});

test('M3-S04/S05 向量索引生命周期与版本降级', async () => {
  const identity = { providerId: 'fixed', modelId: 'fixed', modelVersion: '1', dimension: 384, normalizationVersion: 'normalize-v1', remote: false, userConfigured: false };
  const provider = new FixedVectorProvider(identity);
  const index = new InMemoryVectorIndex(identity);
  const [v1, v2] = await provider.embed(['用户主力手机为 iQOO 15', '用户现居上海'], { timeoutMs: 1000, kind: 'memory' });
  index.upsert('m1', 1, v1!);
  index.upsert('m2', 1, v2!);
  const [query] = await provider.embed(['我现在用的是什么手机'], { timeoutMs: 1000, kind: 'query' });
  assert.equal(index.search(query!, 1)[0]?.memoryId, 'm1');
  index.remove('m1');
  assert.equal(index.size, 1);
  assert.equal(index.compatibleWith({ ...identity, modelVersion: '2' }), false);
  assert.equal(index.search([1, 2, 3], 5).length, 0, '维度不一致降级为空，不阻塞基础召回');
});

test('M3-E06 提取确定性验证：计划不得升级为已完成', () => {
  withCore((c) => {
    const receipt = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'e1', text: '我可能买一台电脑', actor: 'human', occurredAtMs: NOW }),
    ])));
    const eventId = receipt.committed[0]!.eventId;
    const out = commitCandidates(c.db, c.store, [{
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'computer',
      text: '用户已经购买电脑', keywords: [], evidence: 'explicit', reason: 'test',
      sources: [{ eventId: eventId!, quote: '我可能买一台电脑', role: 'direct' }],
    }], { allowedEventIds: new Set([eventId!]), nowMs: NOW });
    assert.equal(out[0]?.result, 'rejected');
    assert.equal(out[0]?.reason, 'modality_upgrade_plan_to_completed');
  });
});

test('M3-S09 多事实联合召回覆盖手机与电脑', () => {
  withCore((c) => {
    addFact(c, 'phone', '用户主力手机为 iQOO 15');
    addFact(c, 'computer', '用户主力电脑为 ThinkPad X1');
    addFact(c, 'case', '用户手机壳颜色为蓝色');
    const ranked = selectMemories(c.db, { store: c.store, userText: '我现在用的手机和电脑分别是什么', conversationKey: conversationScopeId(SRC, CONV), visibleMemoryIds: [], nowMs: NOW, maxCandidates: 8 });
    const keys = ranked.map((r) => r.row.subject_key);
    assert.ok(keys.includes('phone') && keys.includes('computer'), keys.join(','));
    assert.ok(understandQuery('我现在用的手机和电脑分别是什么').multiFact);
  });
});

test('M3-G01 有焦点近期证据 FTS 路径结果正确', () => {
  withCore((c) => {
    const events = [];
    for (let i = 1; i <= 200; i += 1) {
      events.push(envelope(SRC, CONV, {
        eventKey: `k-${i}`, nativeSeq: i, actor: 'human', occurredAtMs: NOW + i,
        text: i % 50 === 0 ? `第${i}条 咖啡偏好记录` : `第${i}条 普通记录`,
      }));
    }
    for (let i = 0; i < events.length; i += 50) ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, events.slice(i, i + 50))));
    const result = selectRecentEvidence(c.db, c.store, { sourceId: SRC, conversationId: CONV, maxItems: 4, maxChars: 200, focusText: '咖啡偏好' });
    assert.ok(result.items.length > 0);
    assert.ok(result.items.every((item) => item.text.includes('咖啡')));
    assert.ok(semanticSimilarity('咖啡偏好', '咖啡偏好记录').score > 0.3);
  });
});
