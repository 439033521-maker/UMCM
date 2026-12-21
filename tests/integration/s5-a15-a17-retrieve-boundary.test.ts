import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates, applyMemoryUpdate } from '../../src/core/memory';
import { memorySearch, selectMemories } from '../../src/core/retrieve';
import { parseMemoryUpdateRequest, parseMemorySearchRequest, type MemoryCandidate } from '../../src/contracts/memory';
import { searchHistory, parseSearchInput } from '../../src/core/search';
import { issueGrant } from '../../src/core/grants';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 's5-a15';
const CONV = 'c1';

function seed(core: Core, items: { key: string; text: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, items.map((e) => envelope(SRC, CONV, { eventKey: e.key, text: e.text })))));
  return r.committed.map((c) => c.eventId as number);
}

function cand(over: Partial<MemoryCandidate> & { subjectKey: string; text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*', keywords: [], evidence: 'explicit', reason: 'test',
    ...over,
  };
}

test('A15-01 管理查询必须能查到 review 条目，普通查询不得返回', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我可能在研究稀土材料' },
      { key: 'k2', text: '也许喜欢稀土收藏' },
    ]);
    const out = commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'material', text: '用户可能在研究稀土材料', evidence: 'tentative', sources: [{ eventId: e1!, quote: '我可能在研究稀土材料', role: 'support' }] })],
      { allowedEventIds: new Set([e1!, e2!]) },
    );
    assert.equal(out[0]?.result, 'review');
    const auto = memorySearch(core.db, parseMemorySearchRequest({ query: '稀土材料' }), { management: false, store: core.store });
    assert.equal(auto.items.length, 0, 'review 条目不得出现在普通查询里');
    const managed = memorySearch(core.db, parseMemorySearchRequest({ query: '稀土材料', status: 'review' }), { management: true, store: core.store });
    assert.equal(managed.items.length, 1, '管理查询必须能发现待审核条目');
    assert.equal(managed.items[0]?.status, 'review');
    assert.throws(
      () => memorySearch(core.db, parseMemorySearchRequest({ query: '稀土材料', status: 'review' }), { management: false, store: core.store }),
      (e: unknown) => e instanceof UmcmError && e.code === 'INVALID_INPUT',
    );
  } finally {
    removeRoot(root);
  }
});

test('A15-02 非自动召回条目需要明确用户查阅或管理权限，不得因 includeNonAutoRecall 静默放开', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '生日是 3 月 4 日' }]);
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({ operationId: 'op1', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'birthday', kind: 'fact', text: '用户生日是 3 月 4 日', autoRecall: false, userAuthorized: true }),
      { owner: true },
    );
    assert.throws(
      () => memorySearch(core.db, parseMemorySearchRequest({ query: '生日', includeNonAutoRecall: true }), { management: false, store: core.store }),
      (e: unknown) => e instanceof UmcmError && e.code === 'INVALID_INPUT',
    );
    assert.equal(memorySearch(core.db, parseMemorySearchRequest({ query: '生日' }), { management: false, store: core.store }).items.length, 0);
    const explicit = memorySearch(
      core.db,
      parseMemorySearchRequest({ query: '生日', includeNonAutoRecall: true, explicitUserHistoryRequest: true }),
      { management: true, store: core.store },
    );
    assert.equal(explicit.items.length, 1);
    const owner = memorySearch(core.db, parseMemorySearchRequest({ query: '生日', includeNonAutoRecall: true }), { management: true, store: core.store });
    assert.equal(owner.items.length, 1);
  } finally {
    removeRoot(root);
  }
});

test('A15-03 非 active 状态管理查询分页有效', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '或许在做稀土研究' },
      { key: 'k2', text: '或许在做稀土收藏' },
    ]);
    commitCandidates(
      core.db,
      core.store,
      [
        cand({ subjectKey: 'm1', text: '用户或许在做稀土研究', evidence: 'tentative', sources: [{ eventId: e1!, quote: '或许在做稀土研究', role: 'support' }] }),
        cand({ subjectKey: 'm2', text: '用户或许在做稀土收藏', evidence: 'tentative', sources: [{ eventId: e2!, quote: '或许在做稀土收藏', role: 'support' }] }),
      ],
      { allowedEventIds: new Set([e1!, e2!]) },
    );
    const page1 = memorySearch(core.db, parseMemorySearchRequest({ query: '稀土', status: 'review', limit: 1 }), { management: true, store: core.store });
    assert.equal(page1.items.length, 1);
    assert.ok(typeof page1.nextCursor === 'string' && page1.nextCursor.length > 0, '管理查询必须给出可用游标');
    const page2 = memorySearch(core.db, parseMemorySearchRequest({ query: '稀土', status: 'review', limit: 1, cursor: page1.nextCursor }), { management: true, store: core.store });
    assert.equal(page2.items.length, 1);
    assert.notEqual(page2.items[0]?.memoryId, page1.items[0]?.memoryId);
  } finally {
    removeRoot(root);
  }
});

test('A17-01 尚未生效的记忆不得作为现行事实参与自动召回', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '还要继续写文档' }]);
    const base = Date.now();
    const future = base + 30 * 86_400_000;
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({ operationId: 'op1', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'plan', kind: 'fact', text: '用户下周开始晨跑', validFromMs: future, userAuthorized: true }),
      { owner: true },
    );
    const before = selectMemories(core.db, { store: core.store, userText: '我今天要不要晨跑', conversationKey: `${SRC}:${CONV}`, visibleMemoryIds: [], nowMs: base, projectId: undefined });
    assert.equal(before.length, 0, '未生效记忆不得进入自动召回');
    const after = selectMemories(core.db, { store: core.store, userText: '我今天要不要晨跑', conversationKey: `${SRC}:${CONV}`, visibleMemoryIds: [], nowMs: future + 1000, projectId: undefined });
    assert.equal(after.length, 1, '生效后应正常参与自动召回');
  } finally {
    removeRoot(root);
  }
});

test('A17-02 显式原件查阅：布尔值不提权，可信授权可查阅留存原件，伪造授权无效', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我的生日是 3 月 4 日' },
      { key: 'k2', text: '今天天气不错' },
    ]);
    const created = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({ operationId: 'op1', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'birthday', kind: 'fact', text: '用户生日是 3 月 4 日', evidenceRefs: [{ eventId: e1!, quote: '我的生日是 3 月 4 日', role: 'direct' }], userAuthorized: true }),
      { owner: true },
    );
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({ operationId: 'op2', sourceId: SRC, action: 'forget', scope: 'global', scopeId: '*', targetId: created.memoryId, expectedRevision: 1, userAuthorized: true }),
      { owner: true },
    );
    const marked = core.db.get<{ extract_error: string | null }>('SELECT extract_error FROM events WHERE id=?', e1!);
    assert.match(marked?.extract_error ?? '', /forget_control:/, '原事件应带遗忘标记但仍留存');

    const normal = searchHistory(core.db, core.store, parseSearchInput({ query: '我的生日是 3 月 4 日' }));
    assert.equal(normal.items.length, 0, '普通路径不得复活已忘内容');

    // 仅布尔值：不得提权
    const explicitOnly = searchHistory(core.db, core.store, parseSearchInput({ query: '我的生日是 3 月 4 日', explicitUserHistoryRequest: true }));
    assert.equal(explicitOnly.items.length, 0, '客户端布尔值不得提升为显式原件权限');

    // 非当前轮/非真人授权：不得提权
    const stale = searchHistory(
      core.db,
      core.store,
      parseSearchInput({
        query: '我的生日是 3 月 4 日',
        explicitUserHistoryRequest: true,
        explicitAuthorization: { sourceId: SRC, conversationId: CONV, eventKey: 'k1' },
      }),
      { callerSourceId: SRC },
    );
    assert.equal(stale.items.length, 0, '非当前轮真人授权不得提权');

    // 跨来源冒用授权：不得提权
    const forged = searchHistory(
      core.db,
      core.store,
      parseSearchInput({
        query: '我的生日是 3 月 4 日',
        explicitUserHistoryRequest: true,
        explicitAuthorization: { sourceId: SRC, conversationId: CONV, eventKey: 'k2' },
      }),
      { callerSourceId: 'other-source' },
    );
    assert.equal(forged.items.length, 0, '授权来源与调用者不一致不得提权');

    // H03：没有 Core 签发的授权凭证时，任何事件引用都不得提权。
    const noGrant = searchHistory(
      core.db,
      core.store,
      parseSearchInput({
        query: '我的生日是 3 月 4 日',
        explicitUserHistoryRequest: true,
        explicitAuthorization: { sourceId: SRC, conversationId: CONV, eventKey: 'k2' },
      }),
      { callerSourceId: SRC },
    );
    assert.equal(noGrant.items.length, 0, '客户端事件引用不构成授权');

    // 所有者签发授权凭证后：必须能查阅仍留存的原件（A17 原始契约）
    const grant = issueGrant(
      core.db,
      core.store,
      {
        callerPrincipal: 'adapter',
        callerSourceId: SRC,
        targetSourceId: SRC,
        targetConversationId: CONV,
        operations: ['history_search', 'history_read'],
        issuedBy: 'owner',
        note: 'a17-contract',
      },
      Date.now(),
    );
    const authorized = searchHistory(
      core.db,
      core.store,
      parseSearchInput({
        query: '我的生日是 3 月 4 日',
        explicitUserHistoryRequest: true,
        explicitGrantId: grant.id,
      }),
      { callerSourceId: SRC },
    );
    assert.ok(authorized.items.some((i) => i.eventRef.eventId === e1), '经核验的显式原件请求必须能找到仍留存的原事件');

    // 其他来源冒用同一凭证：不得提权
    const stolen = searchHistory(
      core.db,
      core.store,
      parseSearchInput({
        query: '我的生日是 3 月 4 日',
        explicitUserHistoryRequest: true,
        explicitGrantId: grant.id,
      }),
      { callerSourceId: 'other-source' },
    );
    assert.equal(stolen.items.length, 0, '凭证与调用者来源绑定，冒用不得提权');

    // 受控原件不得因此重新成为有效证据
    assert.throws(
      () =>
        applyMemoryUpdate(
          core.db,
          core.store,
          parseMemoryUpdateRequest({ operationId: 'op3', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'birthday_again', kind: 'fact', text: '用户生日是 3 月 4 日', evidenceRefs: [{ eventId: e1!, quote: '我的生日是 3 月 4 日', role: 'direct' }], userAuthorized: true }),
          { owner: true },
        ),
      (err: unknown) => err instanceof UmcmError,
      '可查阅不等于可作为当前事实证据',
    );

    const audit = searchHistory(core.db, core.store, parseSearchInput({ query: '我的生日是 3 月 4 日', audit: true }));
    assert.ok(audit.items.some((i) => i.eventRef.eventId === e1), 'owner audit 必须能复核仍留存的原事件');
    void e2;
  } finally {
    core.close();
    removeRoot(root);
  }
});
