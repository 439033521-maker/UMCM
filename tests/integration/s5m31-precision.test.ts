// S5-M3.1 R02/S01–S04：检索开关消融与属性/关系级精准化专项。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { maxPathFusion, reciprocalRankFusion, retrieveCandidates } from '../../src/core/candidates';
import { selectMemories } from '../../src/core/retrieve';
import { planContext, type RetrievalPlanDiagnostics } from '../../src/core/context';
import { conversationScopeId } from '../../src/core/identity';
import { assessFacetRelevance, resolveRetrievalConfig } from '../../src/core/retrieval';
import type { MemoryRow } from '../../src/core/memory';

const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const SRC = 'm31-src';
const CONV = 'conv-m31';

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-m31-precision-'));
  c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try { fn(c); } finally { c.close(); removeRoot(c.root); }
}

function addFact(c: Core, key: string, text: string, keywords: string[] = []): string {
  const receipt = ingestBatch(c.db, c.store, parseBatch(batch(SRC, `conv-${key}`, [
    envelope(SRC, `conv-${key}`, { eventKey: `ev-${key}`, text, actor: 'human', occurredAtMs: NOW - 86400000 }),
  ])));
  const eventId = receipt.committed[0]!.eventId;
  return applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
    operationId: `op-${key}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey: key, kind: 'fact', text, keywords, userAuthorized: true,
    evidenceRefs: [{ eventId, quote: text, role: 'direct' }],
  }), { owner: true, nowMs: NOW - 86400000 }).memoryId!;
}

function select(c: Core, query: string, retrieval?: Parameters<typeof selectMemories>[1]['retrieval']): string[] {
  return selectMemories(c.db, {
    store: c.store, userText: query, conversationKey: conversationScopeId(SRC, CONV),
    visibleMemoryIds: [], nowMs: NOW, ...(retrieval !== undefined ? { retrieval } : {}),
  }).map((x) => x.row.subject_key);
}

test('M3.1-R02 九开关独立可启停且等价配置标记', () => {
  const base = resolveRetrievalConfig(undefined);
  assert.equal(base.embeddingStatus, 'off');
  for (const name of ['queryExpansion', 'conceptVocabulary', 'entityAliases', 'ngramPath', 'rrfFusion', 'semanticRerank', 'relevanceAdmission', 'multiFactCoverage'] as const) {
    const off = resolveRetrievalConfig({ [name]: false });
    assert.equal(off.switches[name], false, name);
    assert.notEqual(off.equivalenceKey, base.equivalenceKey, name);
  }
  // Embedding 开但无真实 Provider：NOT_RUN_MODEL/DEFERRED，结果等价于关。
  const emb = resolveRetrievalConfig({ embeddingPath: true });
  assert.equal(emb.embeddingStatus, 'NOT_RUN_MODEL/DEFERRED');
  assert.equal(emb.equivalenceKey, base.equivalenceKey);
  assert.ok(emb.equivalentNotes.some((n) => n.includes('NOT_RUN_MODEL')));
  // conceptVocabulary 关 ⇒ queryExpansion 无效，等价键相同。
  assert.equal(
    resolveRetrievalConfig({ conceptVocabulary: false }).equivalenceKey,
    resolveRetrievalConfig({ conceptVocabulary: false, queryExpansion: false }).equivalenceKey,
  );
  // admissionStrength=0 ≡ relevanceAdmission 关。
  assert.equal(
    resolveRetrievalConfig({ admissionStrength: 0 }).equivalenceKey,
    resolveRetrievalConfig({ relevanceAdmission: false }).equivalenceKey,
  );
});

test('M3.1-R02 开关贯穿 candidates/context 并记录每路径诊断', () => {
  withCore((c) => {
    addFact(c, 'phone', '用户主力手机为 iQOO 15', ['主力机']);
    addFact(c, 'case', '用户手机壳颜色为蓝色');
    const run = (retrieval: Parameters<typeof retrieveCandidates>[1]['retrieval']) => retrieveCandidates(c.db, {
      text: '我主力机的型号', nowMs: NOW, intent: 'auto_recall',
      conversationKey: conversationScopeId(SRC, CONV), maxCandidates: 10, retrieval,
    });
    const full = run({});
    assert.ok(full.diagnostics.retrieval.perPath.lexical !== undefined);
    assert.ok(full.diagnostics.retrieval.timingMs.total >= 0);
    assert.equal(full.diagnostics.retrieval.config.embeddingStatus, 'off');
    const noExpansion = run({ queryExpansion: false });
    assert.deepEqual(noExpansion.diagnostics.semanticExpandedTerms, []);
    const noConcept = run({ conceptVocabulary: false });
    assert.deepEqual(noConcept.diagnostics.semanticConcepts, []);
    const noRrf = run({ rrfFusion: false });
    assert.equal(noRrf.diagnostics.retrieval.fusionEffective, 'max');
    const embNoProvider = run({ embeddingPath: true });
    assert.equal(embNoProvider.diagnostics.retrieval.config.embeddingStatus, 'NOT_RUN_MODEL/DEFERRED');
    assert.deepEqual(
      embNoProvider.candidates.map((x) => x.row.id),
      full.candidates.map((x) => x.row.id),
      '无 Provider 时不得伪造向量候选，结果与关等价',
    );
    // ContextPlan 层诊断回调：等价键 + 入选 + plan 引用 + 耗时。
    let diag: RetrievalPlanDiagnostics | null = null;
    const plan = planContext(c.db, c.store, {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'r1',
      mode: 'tool', userText: '我主力机的型号', visibleMemoryIds: [], maxExtraTokens: 1200,
    }, NOW, { retrieval: {}, onRetrievalDiagnostics: (d) => { diag = d; } });
    assert.ok(plan.blocks.some((b) => b.kind === 'memory'));
    assert.ok(diag !== null);
    assert.equal((diag as RetrievalPlanDiagnostics).equivalenceKey, full.diagnostics.retrieval.config.equivalenceKey);
    assert.ok((diag as RetrievalPlanDiagnostics).planMemoryRefs.length >= 1);
  });
});

test('M3.1-R02 Embedding 注入检索走统一准入，无注入不伪造', () => {
  withCore((c) => {
    const id = addFact(c, 'phone', '用户主力手机为 iQOO 15');
    addFact(c, 'case', '用户手机壳颜色为蓝色');
    const result = retrieveCandidates(c.db, {
      text: '我主力机的型号', nowMs: NOW, intent: 'auto_recall',
      conversationKey: conversationScopeId(SRC, CONV), maxCandidates: 10,
      retrieval: {
        embeddingPath: true, embeddingProviderId: 'test-fixed',
        embeddingSearch: () => [{ memoryId: id, score: 0.9 }],
      },
    });
    assert.equal(result.diagnostics.retrieval.config.embeddingStatus, 'ready');
    assert.ok(result.candidates.some((x) => x.row.id === id && x.explain.paths.includes('embedding')));
    assert.ok((result.diagnostics.retrieval.perPath.embedding?.admittedHits ?? 0) >= 1);
  });
});

test('M3.1-S01 主力机查询不注入喜好/计划/保护壳/备用机', () => {
  withCore((c) => {
    addFact(c, 'phone', '用户主力手机为 iQOO 15');
    addFact(c, 'like-phone', '用户喜欢 iPhone 的外观');
    addFact(c, 'plan-phone', '用户计划购买新手机');
    addFact(c, 'case', '用户手机壳颜色为蓝色');
    addFact(c, 'spare', '用户备用手机为旧款 Pixel');
    const keys = select(c, '我现在的主力机是什么型号');
    assert.equal(keys[0], 'phone');
    for (const bad of ['like-phone', 'plan-phone', 'case', 'spare']) {
      assert.ok(!keys.includes(bad), `${bad} 不应注入: ${keys.join(',')}`);
    }
    // 消融对照：关准入后干扰事实重新进入，证明准入是精准化来源。
    const offKeys = select(c, '我现在的主力机是什么型号', { relevanceAdmission: false });
    assert.ok(offKeys.length > keys.length);
  });
});

test('M3.1-S01 现居城市不注入家人/好友住处，问家人则保留', () => {
  withCore((c) => {
    addFact(c, 'city', '用户现居上海');
    addFact(c, 'family', '用户的母亲住在杭州');
    addFact(c, 'friend', '用户的好友小明住在北京');
    const keys = select(c, '我现在住在哪个城市');
    assert.equal(keys[0], 'city');
    assert.ok(!keys.includes('family') && !keys.includes('friend'), keys.join(','));
    const familyKeys = select(c, '我母亲住在哪里');
    assert.equal(familyKeys[0], 'family');
  });
});

test('M3.1-S03 属性无答案不以同实体事实冒充，属性-only 查询可召回', () => {
  withCore((c) => {
    addFact(c, 'phone', '用户主力手机为 iQOO 15');
    addFact(c, 'cat', '用户养了一只叫团子的猫');
    addFact(c, 'role', '用户担任后端架构师');
    assert.deepEqual(select(c, '我手机的 IMEI 号码是多少'), []);
    assert.deepEqual(select(c, '我家猫的体重是多少'), []);
    assert.equal(select(c, '我的职位是什么')[0], 'role');
  });
});

test('M3.1-S02 仅关系命中无对象共现不注入（早上爱喝什么）', () => {
  withCore((c) => {
    addFact(c, 'coffee', '用户每天早上喝美式咖啡');
    addFact(c, 'game', '用户喜欢玩原神');
    addFact(c, 'music', '用户喜欢听爵士音乐');
    const keys = select(c, '我早上爱喝什么');
    assert.equal(keys[0], 'coffee');
    assert.ok(!keys.includes('game') && !keys.includes('music'), keys.join(','));
  });
});

test('M3.1-S02 极性：不喜欢不计正偏好，否定查询匹配否定事实', () => {
  const facet = assessFacetRelevance({ queryText: '我不喜欢什么饮料', docText: '用户喜欢喝咖啡' });
  assert.ok(facet.hardMismatch);
  withCore((c) => {
    addFact(c, 'dislike', '用户不喜欢香菜');
    addFact(c, 'like', '用户喜欢芹菜');
    const keys = select(c, '我不喜欢吃什么');
    assert.equal(keys[0], 'dislike');
  });
});

test('M3.1-S04 多事实覆盖不固定召回一条，近义去重保留历史价值', () => {
  withCore((c) => {
    addFact(c, 'phone', '用户主力手机为 iQOO 15');
    addFact(c, 'computer', '用户主力电脑为 ThinkPad X1');
    const keys = select(c, '我现在用的手机和电脑分别是什么');
    assert.ok(keys.includes('phone') && keys.includes('computer'), keys.join(','));
    const offKeys = select(c, '我现在用的手机和电脑分别是什么', { multiFactCoverage: false });
    assert.ok(offKeys.length >= 1);
  });
  withCore((c) => {
    addFact(c, 'city-now', '用户现居上海');
    addFact(c, 'city-old', '用户以前住在北京');
    const historyKeys = select(c, '我以前住在哪里');
    assert.ok(historyKeys.includes('city-old'), historyKeys.join(','));
  });
});

test('M3.1-S02 RRF 相关路径重复命中衰减叠加，max 融合不叠加', () => {
  const row = (id: string): MemoryRow => ({
    id, scope: 'global', scope_id: '*', kind: 'fact', subject_key: id, text: id,
    keywords_json: '[]', status: 'active', evidence: 'explicit', revision: 1, pinned: 0,
    auto_recall: 1, authority: 'user_confirmed', source_required: 0,
    valid_from_ms: null, valid_to_ms: null, created_ms: NOW, updated_ms: NOW, basis_event_id: null,
  });
  const lists = [
    { path: 'lexical' as const, rows: [row('a')], capped: 0 },
    { path: 'semantic' as const, rows: [row('a')], capped: 0 },
    { path: 'evidence' as const, rows: [row('a')], capped: 0 },
  ];
  const rrf = reciprocalRankFusion(lists, 60).get('a')!.fused;
  const naive = 1 / 61 + 1.6 / 61 + 1.5 / 61;
  assert.ok(rrf < naive, '同族相关路径不得全额重复加分');
  assert.ok(rrf > 1.6 / 61, '独立证据族仍叠加');
  const max = maxPathFusion(lists, 60).get('a')!.fused;
  assert.equal(max, 1.6 / 61);
});
