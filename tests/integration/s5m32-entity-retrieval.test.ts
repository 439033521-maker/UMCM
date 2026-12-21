// S5-M3.2 D1：实体注册表生产接入（候选引擎/提取前/归并辅助）专项。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { retrieveCandidates } from '../../src/core/candidates';
import { selectMemories } from '../../src/core/retrieve';
import { planContext } from '../../src/core/context';
import { conversationScopeId } from '../../src/core/identity';
import { createEntity, registerAlias } from '../../src/core/entity';
import { assessFactPair, assessFactPairWithEntities, diagnoseDuplicates } from '../../src/core/merge';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG } from '../../src/core/extract';
import { ScriptedModelClient } from '../../src/runtime/model';

const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const SRC = 'm32d-src';
const CONV = 'conv-m32d';
const user = { sourceKind: 'user_declared' as const };

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-m32d-'));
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

function query(c: Core, text: string, retrieval?: Parameters<typeof retrieveCandidates>[1]['retrieval']) {
  return retrieveCandidates(c.db, {
    text, nowMs: NOW, intent: 'auto_recall',
    conversationKey: conversationScopeId(SRC, CONV), maxCandidates: 20,
    ...(retrieval !== undefined ? { retrieval } : {}),
  });
}

test('D1 用户声明别名可检索规范名事实，注册表/静态开关独立', () => {
  withCore((c) => {
    addFact(c, 'bike', '白色电动车换了电池');
    addFact(c, 'other', '用户喜欢喝美式咖啡');
    const entity = createEntity(c.db, { canonicalName: '白色电动车', entityType: 'product', ...user });
    registerAlias(c.db, { entityId: entity.entityId, aliasText: '小白', ...user });

    const on = query(c, '小白怎么样了');
    assert.ok(on.candidates.some((x) => x.row.subject_key === 'bike'), '别名召回规范名事实');
    assert.equal(on.diagnostics.retrieval.entity.status, 'ready');
    assert.ok(on.diagnostics.retrieval.entity.expansionTerms.includes('白色电动车'));
    assert.ok(on.candidates.find((x) => x.row.subject_key === 'bike')?.explain.entity !== undefined);

    const registryOff = query(c, '小白怎么样了', { entityRegistry: false });
    assert.equal(registryOff.diagnostics.retrieval.entity.status, 'off');
    assert.ok(!registryOff.candidates.some((x) => x.row.subject_key === 'bike'), '关注册表后别名不扩展');

    const staticOff = query(c, '小白怎么样了', { entityAliases: false });
    assert.ok(staticOff.candidates.some((x) => x.row.subject_key === 'bike'), '关静态别名不影响注册表');
    assert.equal(staticOff.diagnostics.retrieval.entity.staticAliasesEnabled, false);
    assert.equal(staticOff.diagnostics.retrieval.entity.registryEnabled, true);

    // ContextPlan 层同样召回。
    const plan = planContext(c.db, c.store, {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'r1',
      mode: 'tool', userText: '小白怎么样了', visibleMemoryIds: [], maxExtraTokens: 1200,
    }, NOW, {});
    assert.ok(plan.blocks.some((b) => b.kind === 'memory'));
    const selected = selectMemories(c.db, {
      store: c.store, userText: '小白怎么样了',
      conversationKey: conversationScopeId(SRC, CONV), visibleMemoryIds: [], nowMs: NOW,
    });
    assert.ok(selected.some((x) => x.row.subject_key === 'bike'));
  });
});

test('D1 Go 三义：歧义多候选保留不强选，区分信息命中对应实体', () => {
  withCore((c) => {
    addFact(c, 'golang', 'Go语言的版本为1.22');
    addFact(c, 'dshgo', 'DSH Go是宿主插件');
    addFact(c, 'weiqi', '围棋对弈讲究布局');
    const lang = createEntity(c.db, { canonicalName: 'Go语言', entityType: 'technology', ...user });
    registerAlias(c.db, { entityId: lang.entityId, aliasText: 'Go', ...user });
    const dsh = createEntity(c.db, { canonicalName: 'DSH Go', entityType: 'technology', ...user });
    registerAlias(c.db, { entityId: dsh.entityId, aliasText: 'Go', ...user });
    const weiqi = createEntity(c.db, { canonicalName: '围棋', entityType: 'concept', ...user });
    registerAlias(c.db, { entityId: weiqi.entityId, aliasText: 'Go', ...user });

    const ambiguous = query(c, 'Go是什么');
    const mention = ambiguous.diagnostics.retrieval.entity.mentions.find((m) => m.aliasText === 'go');
    assert.ok(mention !== undefined, 'Go 提及被识别');
    assert.equal(mention.ambiguous, true);
    assert.equal(mention.chosenEntityId, null, '歧义不强选');
    assert.equal(mention.entityIds.length, 3, '三候选保留');
    assert.equal(ambiguous.diagnostics.retrieval.entity.ambiguous, true);

    const resolved = query(c, 'Go语言的版本是什么');
    assert.ok(resolved.candidates.some((x) => x.row.subject_key === 'golang'));
    const golang = resolved.candidates.find((x) => x.row.subject_key === 'golang');
    assert.ok(golang?.explain.entity?.entityIds.includes(lang.entityId));
  });
});

test('D1 推测/pending 别名不进扩展，实体命中不绕属性无答案准入', () => {
  withCore((c) => {
    addFact(c, 'bike', '白色电动车换了电池');
    const entity = createEntity(c.db, { canonicalName: '白色电动车', ...user });
    registerAlias(c.db, {
      entityId: entity.entityId, aliasText: '小灰', sourceKind: 'speculative_candidate',
    });
    const speculative = query(c, '小灰怎么样了');
    assert.equal(speculative.diagnostics.retrieval.entity.mentions.length, 0, '推测别名不提及');
    assert.ok(!speculative.candidates.some((x) => x.row.subject_key === 'bike'));

    registerAlias(c.db, { entityId: entity.entityId, aliasText: '小白', ...user });
    const noAnswer = query(c, '小白的保修期到什么时候');
    assert.ok(!noAnswer.candidates.some((x) => x.row.subject_key === 'bike'),
      '实体在、所问属性不在时不注入');
  });
});

test('D1 作用域感知：项目别名不泄漏到全局查询', () => {
  withCore((c) => {
    addFact(c, 'projfact', '雾桥支持离线同步');
    const entity = createEntity(c.db, {
      canonicalName: '雾桥', scope: 'project', scopeId: 'proj-1', ...user,
    });
    registerAlias(c.db, {
      entityId: entity.entityId, aliasText: '小桥', scope: 'project', scopeId: 'proj-1', ...user,
    });
    const globalQuery = query(c, '小桥怎么样了');
    assert.equal(globalQuery.diagnostics.retrieval.entity.mentions.length, 0, '全局查询不见项目别名');
    const projectQuery = retrieveCandidates(c.db, {
      text: '小桥怎么样了', nowMs: NOW, intent: 'auto_recall', projectId: 'proj-1',
      conversationKey: conversationScopeId(SRC, CONV), maxCandidates: 20,
    });
    assert.ok(projectQuery.diagnostics.retrieval.entity.mentions.length >= 1, '项目查询见项目别名');
  });
});

test('D1 归并实体辅助：同实体不同属性独立、同名不同实体不自动归并、歧义待确认', () => {
  withCore((c) => {
    const bike = createEntity(c.db, { canonicalName: '白色电动车', ...user });
    registerAlias(c.db, { entityId: bike.entityId, aliasText: '小白', ...user });
    const zhouA = createEntity(c.db, { canonicalName: '财务部周宁', entityType: 'person', ...user });
    registerAlias(c.db, { entityId: zhouA.entityId, aliasText: '周宁', ...user });
    const zhouB = createEntity(c.db, { canonicalName: '工程部周宁', entityType: 'person', ...user });
    registerAlias(c.db, { entityId: zhouB.entityId, aliasText: '周宁', ...user });

    const sameAttr = assessFactPairWithEntities(c.db,
      { text: '小白换了电池', entityIds: [bike.entityId] },
      { text: '白色电动车的续航为八十公里', entityIds: [bike.entityId] });
    assert.equal(sameAttr.entity?.relation, 'same');
    assert.equal(sameAttr.entity?.factEquality, 'not_determined_by_entity');
    assert.equal(sameAttr.autoMergeAllowed, false, '实体同≠合并');
    assert.equal(sameAttr.relation, 'independent_attribute');

    const homonym = assessFactPairWithEntities(c.db,
      { text: '周宁负责报销', entityIds: [zhouA.entityId] },
      { text: '周宁负责报销', entityIds: [zhouB.entityId] });
    assert.equal(homonym.entity?.relation, 'different');
    assert.equal(homonym.autoMergeAllowed, false, '同名不同人正文相同也不自动归并');
    assert.ok(homonym.blockers.includes('entity-different'));

    const ambiguous = assessFactPairWithEntities(c.db,
      { text: '周宁负责报销' }, { text: '周宁负责报销' });
    assert.equal(ambiguous.entity?.relation, 'ambiguous');
    assert.equal(ambiguous.autoMergeAllowed, false);
    assert.equal(ambiguous.decision, 'pending_confirmation');

    const numeric = assessFactPair(
      { text: '白色电动车续航八十公里', entityRelation: 'same' },
      { text: '白色电动车续航五十公里', entityRelation: 'same' });
    assert.equal(numeric.autoMergeAllowed, false, '同实体数值冲突仍阻断');
    assert.ok(numeric.blockers.length > 0);

    const diagnostics = diagnoseDuplicates([
      { id: 'a', text: '小白换了电池', entityIds: [bike.entityId] },
      { id: 'b', text: '白色电动车更换了电池', entityIds: [bike.entityId] },
    ], { db: c.db });
    assert.ok(diagnostics.length >= 1, '同实体别名表述进重复诊断');
    assert.equal(diagnostics[0]?.assessment.entity?.relation, 'same');
  });
});

test('D1 提取前：实体别名/待确认/历史纳入预算并标注非事实', () => {
  withCore((c) => {
    addFact(c, 'bike', '白色电动车换了电池');
    const entity = createEntity(c.db, { canonicalName: '白色电动车', ...user });
    registerAlias(c.db, { entityId: entity.entityId, aliasText: '小白', ...user });
    // 待确认与历史相关记忆（直接落库构造状态）。
    const seedRow = (id: string, status: string, text: string): void => {
      c.db.run(
        `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
           authority,source_required,created_ms,updated_ms)
         VALUES(?,'global','*','fact',?,?,?,?,'tentative',1,'inferred',0,?,?)`,
        id, `seed-${id}`, text, '[]', status, NOW - 1000, NOW - 1000,
      );
      c.db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,1,?,?,?)',
        id, text, 'seed', NOW - 1000);
    };
    seedRow('pending-bike', 'review', '白色电动车可能要换电机');
    seedRow('history-bike', 'superseded', '白色电动车原来用铅酸电池');

    const receipt = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, [
      envelope(SRC, CONV, {
        eventKey: 'ev-extract', text: '小白今天骑起来有点异响', actor: 'human', occurredAtMs: NOW,
      }),
    ])));
    const eventId = receipt.committed[0]!.eventId as number;
    const model = new ScriptedModelClient([JSON.stringify({ version: 1, memories: [], tasks: [] })]);
    const sched = new ExtractionScheduler(c.db, c.store, model,
      { ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0 }, () => NOW);
    const request = sched.buildRequest(SRC, CONV, [eventId]);
    const texts = request.input.existingMemories.map((m) => m.text);
    assert.ok(texts.some((t) => t.includes('实体别名') && t.includes('小白')), '别名说明进提取上下文');
    assert.ok(texts.some((t) => t.includes('待确认·非已确认事实')), '待确认标注非事实');
    assert.ok(texts.some((t) => t.includes('历史·非当前事实')), '历史标注非当前');
    assert.ok(request.retrieval.entityContext?.pendingMemoryIds.includes('pending-bike'));
    assert.ok(request.retrieval.entityContext?.historicalMemoryIds.includes('history-bike'));
    assert.ok(request.inputTokens <= DEFAULT_EXTRACT_CONFIG.maxInputTokens, '纳入既有预算');
  });
});
