// S5-M2.1 Q02：防回流 20 个确定性场景。
// 逐项验证：档案（来源分类）、提取资格、数量、版本、独立证据、血缘、新增信息、召回。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { selectMemories } from '../../src/core/retrieve';
import { conversationScopeId } from '../../src/core/identity';
import { persistPlan, contentFingerprint } from '../../src/core/recall-ledger';
import { eventClass, isExtractEligible, evidenceIndependence } from '../../src/core/source-class';
import { evidenceSummary } from '../../src/core/evidence-identity';
import { provenanceFrom, derivedFromRecall } from '../../src/core/lineage';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'q02-src';

type SeedItem = { key: string; text: string; actor?: 'human' | 'assistant' | 'tool' | 'host_synthetic'; kind?: string; phase?: 'visible' | 'internal' | 'staging' };

function seed(core: Core, conversationId: string, items: SeedItem[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        SRC,
        conversationId,
        items.map((e) =>
          envelope(SRC, conversationId, {
            eventKey: e.key,
            text: e.text,
            actor: e.actor ?? 'human',
            kind: e.kind ?? 'user_message',
            phase: e.phase ?? 'visible',
          }),
        ),
      ),
    ),
  );
  return r.committed.map((c) => c.eventId as number);
}

/** 登记一次召回注入：返回 { planId, block, memoryText }。 */
function inject(core: Core, opts: { planId: string; conversationId: string; memoryId: string; text: string; revision?: number; turnKey: string }): { block: string } {
  const revision = opts.revision ?? 1;
  const block = `[记忆|${opts.memoryId}|r${revision}] ${opts.text}`;
  persistPlan(core.db, { inputHash: 'test-input-hash',
    planId: opts.planId,
    sourceId: SRC,
    conversationId: opts.conversationId,
    turnKey: opts.turnKey,
    requestKey: `rk-${opts.planId}`,
    mode: 'tool',
    blockSha256: createHash('sha256').update(block).digest('hex'),
    memoryRevision: core.store.memoryRevision(),
    budget: 1200,
    estimatedTokens: 64,
    tokenEstimate: 'estimated',
    items: [
      {
        memoryId: opts.memoryId,
        revision,
        contentSha256: contentFingerprint(opts.text),
        blockSha256: createHash('sha256').update(block).digest('hex'),
        charLen: opts.text.length,
        estimatedTokens: 32,
        itemStatus: 'selected',
      },
    ],
    nowMs: NOW,
  });
  return { block };
}

function createMemory(core: Core, opts: { operationId: string; subjectKey: string; text: string; eventId: number; conversationId: string }): string {
  const receipt = applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: opts.operationId,
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: opts.subjectKey,
      kind: 'fact',
      text: opts.text,
      keywords: [opts.subjectKey],
      evidenceRefs: [{ eventId: opts.eventId, quote: opts.text, role: 'direct' }],
      userAuthorized: true,
    }),
    { owner: true, nowMs: NOW },
  );
  const id = (receipt as { memoryId?: string }).memoryId;
  assert.ok(id, '创建必须返回 memoryId');
  return id;
}

function detailOf(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    const err = e as { message?: string; detail?: string };
    return `${err.message ?? ''}|${err.detail ?? ''}`;
  }
  return 'no-throw';
}

function withCore(fn: (core: Core) => void): void {
  const root = tempRoot('umcm-q02-');
  const core = openCore(root);
  try {
    fn(core);
  } finally {
    core.close();
    removeRoot(root);
  }
}

function countRows(core: Core, sql: string, ...params: (string | number | null)[]): number {
  const row = core.db.get<{ n: number }>(sql, ...params);
  return row?.n ?? 0;
}

/* ------------------------------ 档案与提取资格 ------------------------------ */

test('Q02-01 档案：命中 Core 注入块标记的事件归类为 umcm_recall_block 且不合格', () => {
  withCore((core) => {
    const [e] = seed(core, 'c1', [{ key: 'k1', text: '我住在上海' }]);
    const id = createMemory(core, { operationId: 'op-01', subjectKey: 'city', text: '我住在上海', eventId: e!, conversationId: 'c1' });
    const { block } = inject(core, { planId: 'p-01', conversationId: 'c1', memoryId: id, text: '我住在上海', turnKey: 't-01' });
    const [back] = seed(core, 'c1', [{ key: 'k-back-01', text: block }]);
    const cls = eventClass(core.db, back!)!;
    assert.equal(cls.originKind, 'umcm_recall_block');
    assert.equal(cls.extractEligible, false);
    assert.equal(cls.independentOfRecall, false);
    assert.equal(cls.certainty, 'verified');
    assert.equal(isExtractEligible(core.db, back!), false);
  });
});

test('Q02-02 档案：近期记录标记同样不得进入提取', () => {
  withCore((core) => {
    const [back] = seed(core, 'c2', [{ key: 'k-back-02', text: '[近期记录，未整理成长期记忆] 昨天讨论了露营基地报表' }]);
    const cls = eventClass(core.db, back!)!;
    assert.equal(cls.originKind, 'umcm_recall_block');
    assert.equal(cls.extractEligible, false);
  });
});

test('Q02-03 档案：整段注入块指纹命中（无标记）同样识别为回流', () => {
  withCore((core) => {
    const [e] = seed(core, 'c3', [{ key: 'k1', text: '我在星云科技工作' }]);
    const id = createMemory(core, { operationId: 'op-03', subjectKey: 'company', text: '我在星云科技工作', eventId: e!, conversationId: 'c3' });
    const { block } = inject(core, { planId: 'p-03', conversationId: 'c3', memoryId: id, text: '我在星云科技工作', turnKey: 't-03' });
    const [back] = seed(core, 'c3', [{ key: 'k-back-03', text: block }]);
    const cls = eventClass(core.db, back!)!;
    assert.equal(cls.originKind, 'umcm_recall_block');
    assert.ok((cls.basis.selfRecall as string[]).includes('recall_block_marker'));
  });
});

test('Q02-04 档案：仅正文指纹命中（宿主重述、无标记）仍识别为回流', () => {
  withCore((core) => {
    const [e] = seed(core, 'c4', [{ key: 'k1', text: '我担任后端架构师' }]);
    const id = createMemory(core, { operationId: 'op-04', subjectKey: 'role', text: '我担任后端架构师', eventId: e!, conversationId: 'c4' });
    inject(core, { planId: 'p-04', conversationId: 'c4', memoryId: id, text: '我担任后端架构师', turnKey: 't-04' });
    const [back] = seed(core, 'c4', [{ key: 'k-back-04', text: '我担任后端架构师' }]);
    const cls = eventClass(core.db, back!)!;
    assert.equal(cls.originKind, 'umcm_recall_block');
    assert.equal(cls.extractEligible, false);
    assert.ok((cls.basis.selfRecall as string[]).some((b) => b.includes('fingerprint')));
  });
});

test('Q02-05 档案：规范化指纹命中（全角与多余空白）仍识别为回流', () => {
  withCore((core) => {
    const [e] = seed(core, 'c5', [{ key: 'k1', text: '我每天早上喝美式咖啡' }]);
    const id = createMemory(core, { operationId: 'op-05', subjectKey: 'coffee', text: '我每天早上喝美式咖啡', eventId: e!, conversationId: 'c5' });
    inject(core, { planId: 'p-05', conversationId: 'c5', memoryId: id, text: '我每天早上喝美式咖啡', turnKey: 't-05' });
    const [back] = seed(core, 'c5', [{ key: 'k-back-05', text: '我每天早上喝美式咖啡　　' }]);
    assert.equal(eventClass(core.db, back!)!.originKind, 'umcm_recall_block');
  });
});

test('Q02-06 档案：多行宿主事件中单行命中注入正文即判定回流', () => {
  withCore((core) => {
    const [e] = seed(core, 'c6', [{ key: 'k1', text: '我计划三月去京都旅行' }]);
    const id = createMemory(core, { operationId: 'op-06', subjectKey: 'trip', text: '我计划三月去京都旅行', eventId: e!, conversationId: 'c6' });
    inject(core, { planId: 'p-06', conversationId: 'c6', memoryId: id, text: '我计划三月去京都旅行', turnKey: 't-06' });
    const [back] = seed(core, 'c6', [{ key: 'k-back-06', text: '好的，我记下了。\n我计划三月去京都旅行\n还需要别的吗？' }]);
    assert.equal(eventClass(core.db, back!)!.originKind, 'umcm_recall_block');
    assert.equal(isExtractEligible(core.db, back!), false);
  });
});

test('Q02-07 档案：短片段（少于 4 字符）不参与指纹比对，不得误判为回流', () => {
  withCore((core) => {
    const [e] = seed(core, 'c7', [{ key: 'k1', text: '我住在上海' }]);
    const id = createMemory(core, { operationId: 'op-07', subjectKey: 'city7', text: '我住在上海', eventId: e!, conversationId: 'c7' });
    inject(core, { planId: 'p-07', conversationId: 'c7', memoryId: id, text: '我住在上海', turnKey: 't-07' });
    const [ok] = seed(core, 'c7', [{ key: 'k-ok-07', text: '上海\n杭州' }]);
    const cls = eventClass(core.db, ok!)!;
    assert.equal(cls.originKind, 'user_message');
    assert.equal(cls.extractEligible, true);
    assert.deepEqual(cls.basis.selfRecall, []);
  });
});

test('Q02-08 档案：无已知重叠不等于已验证独立（certainty 保持 unknown）', () => {
  withCore((core) => {
    const [e] = seed(core, 'c8', [{ key: 'k1', text: '露营基地五月报表已提交' }]);
    const cls = eventClass(core.db, e!)!;
    assert.equal(cls.originKind, 'user_message');
    assert.equal(cls.extractEligible, true);
    assert.equal(cls.independentOfRecall, true);
    assert.equal(cls.certainty, 'unknown');
    const ind = evidenceIndependence(core.db, e!);
    assert.equal(ind.independent, true);
    assert.equal(ind.certainty, 'unknown');
  });
});

test('Q02-09 档案：助手回复不得进入提取', () => {
  withCore((core) => {
    const [e] = seed(core, 'c9', [{ key: 'k1', text: '好的，已记录您住在上海', actor: 'assistant', kind: 'assistant_message' }]);
    const cls = eventClass(core.db, e!)!;
    assert.equal(cls.originKind, 'assistant_reply');
    assert.equal(cls.extractEligible, false);
  });
});

test('Q02-10 档案：工具调用与工具回执不得进入提取', () => {
  withCore((core) => {
    const [call] = seed(core, 'c10', [{ key: 'k1', text: '{"tool":"search"}', actor: 'tool', kind: 'tool_call' }]);
    const [ret] = seed(core, 'c10', [{ key: 'k2', text: '{"result":"ok"}', actor: 'tool', kind: 'tool_result' }]);
    assert.equal(eventClass(core.db, call!)!.originKind, 'tool_call');
    assert.equal(eventClass(core.db, ret!)!.originKind, 'tool_return');
    assert.equal(isExtractEligible(core.db, call!), false);
    assert.equal(isExtractEligible(core.db, ret!), false);
  });
});

test('Q02-11 档案：宿主合成内容不得进入提取', () => {
  withCore((core) => {
    const [e] = seed(core, 'c11', [{ key: 'k1', text: '会话摘要：用户住在上海', actor: 'host_synthetic', kind: 'compaction' }]);
    assert.equal(eventClass(core.db, e!)!.originKind, 'host_synthetic');
    assert.equal(isExtractEligible(core.db, e!), false);
  });
});

test('Q02-12 档案：非可见阶段或非当前版本的真人事件不自动合格', () => {
  withCore((core) => {
    const [staged] = seed(core, 'c12', [{ key: 'k1', text: '暂存片段', phase: 'staging' }]);
    assert.equal(eventClass(core.db, staged!)!.originKind, 'unknown');
    assert.equal(isExtractEligible(core.db, staged!), false);
  });
});

/* ------------------------------ 数量与版本 ------------------------------ */

test('Q02-13 数量：回流事件不增加可提取事件数量', () => {
  withCore((core) => {
    const [e] = seed(core, 'c13', [{ key: 'k1', text: '生态农场六月报表已提交' }]);
    const id = createMemory(core, { operationId: 'op-13', subjectKey: 'farm', text: '生态农场六月报表已提交', eventId: e!, conversationId: 'c13' });
    const { block } = inject(core, { planId: 'p-13', conversationId: 'c13', memoryId: id, text: '生态农场六月报表已提交', turnKey: 't-13' });
    const before = countRows(core, 'SELECT COUNT(*) AS n FROM event_source_class WHERE extract_eligible=1');
    seed(core, 'c13', [{ key: 'k-back-13', text: block }]);
    const after = countRows(core, 'SELECT COUNT(*) AS n FROM event_source_class WHERE extract_eligible=1');
    assert.equal(after, before, '回流事件不得成为可提取事件');
  });
});

test('Q02-14 版本：同一 operationId 重放不产生新记忆也不产生新版本', () => {
  withCore((core) => {
    const [e] = seed(core, 'c14', [{ key: 'k1', text: '我住在成都' }]);
    const id = createMemory(core, { operationId: 'op-14', subjectKey: 'city14', text: '我住在成都', eventId: e!, conversationId: 'c14' });
    const revisionBefore = getMemory(core.db, id)!.revision;
    const countBefore = countRows(core, 'SELECT COUNT(*) AS n FROM memories');
    createMemory(core, { operationId: 'op-14', subjectKey: 'city14', text: '我住在成都', eventId: e!, conversationId: 'c14' });
    assert.equal(getMemory(core.db, id)!.revision, revisionBefore);
    assert.equal(countRows(core, 'SELECT COUNT(*) AS n FROM memories'), countBefore);
  });
});

test('Q02-15 版本：同一 operationId 携带不同内容必须冲突', () => {
  withCore((core) => {
    const [e] = seed(core, 'c15', [{ key: 'k1', text: '我住在武汉' }]);
    createMemory(core, { operationId: 'op-15', subjectKey: 'city15', text: '我住在武汉', eventId: e!, conversationId: 'c15' });
    const d = detailOf(() =>
      createMemory(core, { operationId: 'op-15', subjectKey: 'city15', text: '我住在武汉（改写）', eventId: e!, conversationId: 'c15' }),
    );
    assert.match(d, /OPERATION_CONFLICT|同一 operationId/);
  });
});

/* ------------------------------ 独立证据与血缘 ------------------------------ */

test('Q02-16 独立证据：派生自召回的事件不得计入独立证据', () => {
  withCore((core) => {
    const [human] = seed(core, 'c16', [{ key: 'k1', text: '我住在西安' }]);
    const id = createMemory(core, { operationId: 'op-16', subjectKey: 'city16', text: '我住在西安', eventId: human!, conversationId: 'c16' });
    const { block } = inject(core, { planId: 'p-16', conversationId: 'c16', memoryId: id, text: '我住在西安', turnKey: 't-16' });
    const [back] = seed(core, 'c16', [{ key: 'k-back-16', text: block }]);
    const ind = evidenceIndependence(core.db, back!);
    assert.equal(ind.independent, false);
    assert.equal(ind.certainty, 'verified');
    // 单独以回流事件作为 support 证据不得支撑记忆
    const rejected = detailOf(() =>
      applyMemoryUpdate(
        core.db,
        core.store,
        parseMemoryUpdateRequest({
          operationId: 'op-16-support',
          sourceId: SRC,
          action: 'revise',
          targetId: id,
          expectedRevision: 1,
          scope: 'global',
          scopeId: '*',
          subjectKey: 'city16',
          kind: 'fact',
          text: '我住在西安（回流复述）',
          keywords: ['city16'],
          evidenceRefs: [{ eventId: back!, quote: block, role: 'support' }],
          userAuthorized: true,
        }),
        { owner: true, nowMs: NOW + 1 },
      ),
    );
    assert.match(rejected, /support 证据不能单独支撑记忆/);
    // 真人 direct + 回流 direct：回流证据被记录但不得计入独立证据
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op-16-mixed',
        sourceId: SRC,
        action: 'revise',
        targetId: id,
        expectedRevision: 1,
        scope: 'global',
        scopeId: '*',
        subjectKey: 'city16',
        kind: 'fact',
        text: '我住在西安（复核）',
        keywords: ['city16'],
        evidenceRefs: [
          { eventId: human!, quote: '我住在西安', role: 'direct' },
          { eventId: back!, quote: block, role: 'direct' },
        ],
        userAuthorized: true,
      }),
      { owner: true, nowMs: NOW + 2 },
    );
    const summary = evidenceSummary(core.db, id, 2);
    assert.equal(summary.total, 2);
    assert.deepEqual(summary.recallDerivedEventIds, [back!]);
    assert.equal(summary.independent, 1, '回流证据不得计入独立证据');
    assert.equal(summary.unverifiedIndependence, 1, '真人证据的独立性未经核实，必须可审计');
  });
});

test('Q02-17 血缘：回流事件登记 recall_plan → event 的 recalledInto 边', () => {
  withCore((core) => {
    const [e] = seed(core, 'c17', [{ key: 'k1', text: '我住在青岛' }]);
    const id = createMemory(core, { operationId: 'op-17', subjectKey: 'city17', text: '我住在青岛', eventId: e!, conversationId: 'c17' });
    const { block } = inject(core, { planId: 'p-17', conversationId: 'c17', memoryId: id, text: '我住在青岛', turnKey: 't-17' });
    const [back] = seed(core, 'c17', [{ key: 'k-back-17', text: block }]);
    const edges = provenanceFrom(core.db, 'recall_plan', 'p-17');
    assert.ok(edges.some((edge) => edge.relation === 'recalledInto' && edge.toId === String(back)), '必须存在 recalledInto 血缘边');
    const derived = derivedFromRecall(core.db, back!);
    assert.equal(derived.derived, true);
    assert.ok(derived.planIds.includes('p-17'));
  });
});

test('Q02-18 血缘：跨会话回流同样被识别并归属到原计划', () => {
  withCore((core) => {
    const [e] = seed(core, 'c18a', [{ key: 'k1', text: '我住在广州' }]);
    const id = createMemory(core, { operationId: 'op-18', subjectKey: 'city18', text: '我住在广州', eventId: e!, conversationId: 'c18a' });
    const { block } = inject(core, { planId: 'p-18', conversationId: 'c18a', memoryId: id, text: '我住在广州', turnKey: 't-18' });
    const [back] = seed(core, 'c18b', [{ key: 'k-back-18', text: block }]);
    assert.equal(eventClass(core.db, back!)!.originKind, 'umcm_recall_block');
    const derived = derivedFromRecall(core.db, back!);
    assert.equal(derived.derived, true);
    assert.ok(derived.planIds.includes('p-18'));
  });
});

/* ------------------------------ 新增信息与召回 ------------------------------ */

test('Q02-19 新增信息：真实新增的真人信息仍可写入并产生新版本', () => {
  withCore((core) => {
    const [e1] = seed(core, 'c19', [{ key: 'k1', text: '我住在南京' }]);
    const id = createMemory(core, { operationId: 'op-19a', subjectKey: 'city19', text: '我住在南京', eventId: e1!, conversationId: 'c19' });
    const [e2] = seed(core, 'c19', [{ key: 'k2', text: '我搬到苏州了' }]);
    const receipt = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op-19b',
        sourceId: SRC,
        action: 'revise',
        targetId: id,
        expectedRevision: 1,
        scope: 'global',
        scopeId: '*',
        subjectKey: 'city19',
        kind: 'fact',
        text: '我住在苏州',
        keywords: ['city19'],
        evidenceRefs: [{ eventId: e2!, quote: '我搬到苏州了', role: 'correction' }],
        userAuthorized: true,
      }),
      { owner: true, nowMs: NOW + 1000 },
    );
    assert.equal((receipt as { revision?: number }).revision, 2);
    assert.equal(getMemory(core.db, id)!.revision, 2);
    assert.equal(isExtractEligible(core.db, e2!), true, '新增真人信息必须保持可提取');
  });
});

test('Q02-20 召回：防回流不得阻止正常召回，注入过的记忆仍可被再次选出', () => {
  withCore((core) => {
    const [e] = seed(core, 'c20', [{ key: 'k1', text: '我住在杭州' }]);
    const id = createMemory(core, { operationId: 'op-20', subjectKey: 'city20', text: '我住在杭州', eventId: e!, conversationId: 'c20' });
    const { block } = inject(core, { planId: 'p-20', conversationId: 'c20', memoryId: id, text: '我住在杭州', turnKey: 't-20' });
    seed(core, 'c20', [{ key: 'k-back-20', text: block }]);
    const ranked = selectMemories(core.db, {
      store: core.store,
      userText: '我住在杭州，帮我确认一下',
      conversationKey: conversationScopeId(SRC, 'c20'),
      visibleMemoryIds: [],
      nowMs: NOW,
      maxCandidates: 20,
    });
    assert.ok(ranked.some((c) => c.row.id === id), '曾注入且发生回流的记忆仍必须可被召回');
  });
});
