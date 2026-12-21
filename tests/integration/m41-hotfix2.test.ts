import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import type { MemoryCandidate } from '../../src/contracts/memory';
import {
  applyCollaborativeBatchSafe, collaborativeDetail,
} from '../../src/core/collaborative';
import { commitCandidates, getMemory } from '../../src/core/memory';
import { createEntity, registerAlias } from '../../src/core/entity';
import { assessFactPairWithEntities } from '../../src/core/merge';

const SRC = 'm41h2-src';
const CONV = 'c1';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};

function seed(core: Core, events: { key: string; text: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const ids: number[] = [];
  for (let i = 0; i < events.length; i += 40) {
    const chunk = events.slice(i, i + 40);
    const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, chunk.map((e) =>
      envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: 'human' as const })))));
    ids.push(...r.committed.map((c) => c.eventId as number));
  }
  return ids;
}

function manage(core: Core, batchId: string, operations: unknown[], ctx: { onCommitted?: (ids: string[]) => void } = {}) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON, ctx);
}

function createOp(opId: string, subject: string, text: string, eventId: number, quote: string) {
  return {
    opId, action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: subject,
    text, reason: 'explicit', evidenceRefs: [{ eventId, quote, role: 'direct' }],
  };
}

function candidate(subject: string, text: string, eventId: number, quote: string): MemoryCandidate {
  return {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: subject,
    text, keywords: [], evidence: 'explicit', reason: 'hotfix2-cross',
    sources: [{ eventId, quote, role: 'direct' }],
  };
}

const sourcesOf = (core: Core, id: string) =>
  core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memory_sources WHERE memory_id=?', id)?.n ?? -1;

test('Hotfix2 R07 同文追加真实变化推进 memoryRevision 并通知一次，重复/回滚/重放不重复', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '用户住在上海' }, { key: 'k2', text: '用户住在上海。' },
    ]);
    const notes: string[][] = [];
    const notify = { onCommitted: (ids: string[]) => notes.push([...ids]) };
    const first = manage(core, 'b1', [createOp('o1', 'city', '用户住在上海', e1, '用户住在上海')], notify);
    const id = first.results[0].memoryId as string;
    const rev1 = core.store.memoryRevision();
    // 同文 + 新独立证据：outcome noop 但真实追加 → 推进 + 通知含 ID
    const second = manage(core, 'b2', [createOp('o1', 'city', '用户住在上海', e2, '用户住在上海。')], notify);
    assert.equal(second.results[0].outcome, 'noop');
    assert.equal(second.results[0].reason, 'already_active_same_fact_evidence_appended');
    assert.equal(sourcesOf(core, id), 2);
    assert.equal(core.store.memoryRevision(), rev1 + 1, '真实追加推进全局修订');
    assert.deepEqual(notes[1], [id], '通知含真实变更 ID 且归并一次');
    // 完全同事件重复：无变化不推进不通知
    const rev2 = core.store.memoryRevision();
    const third = manage(core, 'b3', [createOp('o1', 'city', '用户住在上海', e2, '用户住在上海。')], notify);
    assert.equal(third.results[0].reason, 'already_active_same_fact');
    assert.equal(sourcesOf(core, id), 2);
    assert.equal(core.store.memoryRevision(), rev2, '无变化不推进');
    assert.equal(notes.length, 2, '无变化不通知');
    // 已提交批次重放：不推进不通知
    const replay = manage(core, 'b2', [createOp('o1', 'city', '用户住在上海', e2, '用户住在上海。')], notify);
    assert.equal(replay.replayed, true);
    assert.equal(core.store.memoryRevision(), rev2);
    assert.equal(notes.length, 2);
    // deferred 回滚：不推进不通知
    const def = manage(core, 'b4', [
      createOp('o1', 'city', '用户住在上海', e1, '用户住在上海'),
      {
        opId: 'o2', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'later',
        text: '待摄入事实', reason: 'pending', evidenceRefs: [{ eventId: 99999, quote: '待摄入', role: 'direct' }],
      },
    ], notify);
    assert.equal(def.committed, false);
    assert.equal(core.store.memoryRevision(), rev2, '回滚不推进');
    assert.equal(notes.length, 2, '回滚不通知');
    // 详情证据计数与上下文可见性一致
    const detail = collaborativeDetail(core.db, core.store, id);
    assert.equal(detail.independentEvidence, 2);
    assert.equal(detail.sourcesTotal, 2);
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix2 R07 attach 角色升级与显式追加同属真实变化', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '用户喜欢茶' }, { key: 'k2', text: '用户确实喜欢茶' },
    ]);
    const notes: string[][] = [];
    const notify = { onCommitted: (ids: string[]) => notes.push([...ids]) };
    const created = manage(core, 'b1', [{
      opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*', subjectKey: 'tea',
      text: '用户喜欢茶', reason: 'explicit',
      evidenceRefs: [{ eventId: e1, quote: '用户喜欢茶', role: 'support' }, { eventId: e2, quote: '用户确实喜欢茶', role: 'direct' }],
    }], notify);
    const id = created.results[0].memoryId as string;
    const rev = core.store.memoryRevision();
    // support → direct 角色升级
    const up = manage(core, 'b2', [{
      opId: 'o1', action: 'attach_evidence', targetId: id, expectedRevision: 1, scope: 'global', scopeId: '*',
      reason: 'upgrade', evidenceRefs: [{ eventId: e1, quote: '用户喜欢茶', role: 'direct' }],
    }], notify);
    assert.equal(up.results[0].outcome, 'applied');
    assert.equal(core.store.memoryRevision(), rev + 1);
    assert.deepEqual(notes[1], [id]);
    // 重复 attach 无变化
    const again = manage(core, 'b3', [{
      opId: 'o1', action: 'attach_evidence', targetId: id, expectedRevision: 1, scope: 'global', scopeId: '*',
      reason: 'again', evidenceRefs: [{ eventId: e1, quote: '用户喜欢茶', role: 'direct' }],
    }], notify);
    assert.equal(again.results[0].outcome, 'noop');
    assert.equal(core.store.memoryRevision(), rev + 1);
    assert.equal(notes.length, 2);
  } finally { core.close(); removeRoot(root); }
});

function setupAmbiguous(core: Core): number[] {
  const user = { sourceKind: 'user_declared' as const };
  const a = createEntity(core.db, { canonicalName: '小满育苗员', entityType: 'person', ...user });
  const b = createEntity(core.db, { canonicalName: '小满推车员', entityType: 'person', ...user });
  registerAlias(core.db, { entityId: a.entityId, aliasText: '小满', ...user });
  registerAlias(core.db, { entityId: b.entityId, aliasText: '小满', ...user });
  return seed(core, [
    { key: 'ev-1', text: '小满负责育苗' }, { key: 'ev-2', text: '小满负责育苗' },
  ]);
}

test('Hotfix2 R08 同名歧义双路径对照：正式 review 与协作 review 一致，不追加', () => {
  // 正式路径
  {
    const root = tempRoot(); const core = openCore(root);
    try {
      const [e1, e2] = setupAmbiguous(core);
      const assess = assessFactPairWithEntities(core.db,
        { text: '小满负责育苗' }, { text: '小满负责育苗' });
      assert.equal(assess.entity?.relation, 'ambiguous');
      assert.equal(assess.decision, 'pending_confirmation');
      const first = commitCandidates(core.db, core.store,
        [candidate('xiaoman-duty', '小满负责育苗', e1, '小满负责育苗')],
        { allowedEventIds: new Set([e1]) });
      const id = first[0].memoryId as string;
      const second = commitCandidates(core.db, core.store,
        [candidate('xiaoman-duty', '小满负责育苗', e2, '小满负责育苗')],
        { allowedEventIds: new Set([e2]) });
      assert.equal(second[0].result, 'review');
      assert.equal(sourcesOf(core, id), 1, '正式路径歧义不追加');
    } finally { core.close(); removeRoot(root); }
  }
  // 协作路径（同构造独立库）
  {
    const root = tempRoot(); const core = openCore(root);
    try {
      const [e1, e2] = setupAmbiguous(core);
      const first = manage(core, 'b1', [createOp('o1', 'xiaoman-duty', '小满负责育苗', e1, '小满负责育苗')]);
      assert.equal(first.results[0].outcome, 'applied');
      const id = first.results[0].memoryId as string;
      const rev = core.store.memoryRevision();
      const second = manage(core, 'b2', [createOp('o1', 'xiaoman-duty', '小满负责育苗', e2, '小满负责育苗')]);
      assert.equal(second.results[0].outcome, 'review', '协作路径歧义转 review');
      assert.match(second.results[0].reason ?? '', /entity-ambiguous/);
      assert.equal(sourcesOf(core, id), 1, '协作路径歧义不追加');
      assert.equal(core.store.memoryRevision(), rev, 'review 无真实变化不推进');
    } finally { core.close(); removeRoot(root); }
  }
});

test('Hotfix2 C02/C03 交叉组合：旧→新与新→旧同文追加终态一致', () => {
  // 旧建新追加
  {
    const root = tempRoot(); const core = openCore(root);
    try {
      const [e1, e2] = seed(core, [
        { key: 'k1', text: '用户住在上海' }, { key: 'k2', text: '用户住在上海。' },
      ]);
      const old = commitCandidates(core.db, core.store,
        [candidate('city', '用户住在上海', e1, '用户住在上海')], { allowedEventIds: new Set([e1]) });
      const id = old[0].memoryId as string;
      const rev = core.store.memoryRevision();
      const neo = manage(core, 'b1', [createOp('o1', 'city', '用户住在上海', e2, '用户住在上海。')]);
      assert.equal(neo.results[0].outcome, 'noop');
      assert.equal(neo.results[0].memoryId, id, '新路径追加到旧记忆不新建');
      assert.equal(sourcesOf(core, id), 2);
      assert.equal(core.store.memoryRevision(), rev + 1);
      assert.equal(getMemory(core.db, id)?.status, 'active');
    } finally { core.close(); removeRoot(root); }
  }
  // 新建旧追加
  {
    const root = tempRoot(); const core = openCore(root);
    try {
      const [e1, e2] = seed(core, [
        { key: 'k1', text: '用户住在上海' }, { key: 'k2', text: '用户住在上海。' },
      ]);
      const neo = manage(core, 'b1', [createOp('o1', 'city', '用户住在上海', e1, '用户住在上海')]);
      const id = neo.results[0].memoryId as string;
      const rev = core.store.memoryRevision();
      const old = commitCandidates(core.db, core.store,
        [candidate('city', '用户住在上海', e2, '用户住在上海。')], { allowedEventIds: new Set([e2]) });
      assert.equal(old[0].result, 'appended');
      assert.equal(old[0].memoryId, id, '旧路径追加到新记忆不新建');
      assert.equal(sourcesOf(core, id), 2);
      assert.ok(core.store.memoryRevision() > rev, '旧路径真实追加推进修订');
    } finally { core.close(); removeRoot(root); }
  }
});

test('Hotfix2 C02 同主题不同事实双路径均不静默覆盖', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '用户住在上海' }, { key: 'k2', text: '用户住在北京' },
    ]);
    const first = manage(core, 'b1', [createOp('o1', 'city', '用户住在上海', e1, '用户住在上海')]);
    const id = first.results[0].memoryId as string;
    const neo = manage(core, 'b2', [createOp('o1', 'city', '用户住在北京', e2, '用户住在北京')]);
    assert.equal(neo.results[0].outcome, 'review');
    assert.equal(getMemory(core.db, id)?.text, '用户住在上海', '协作 create 不覆盖');
    const old = commitCandidates(core.db, core.store,
      [candidate('city', '用户住在北京', e2, '用户住在北京')], { allowedEventIds: new Set([e2]) });
    assert.equal(old[0].result, 'review', '正式候选同样转待确认');
    assert.equal(getMemory(core.db, id)?.text, '用户住在上海');
    assert.equal(getMemory(core.db, id)?.revision, 1);
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix2 R06 Core 详情来源独立分页：累计无遗漏/重复，重复读无副作用', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const events = seed(core, Array.from({ length: 45 }, (_, i) => ({
      key: `k${i}`, text: `来源证据 ${i}`,
    })));
    const created = manage(core, 'b1', [createOp('o1', 'srcs', '来源事实', events[0], '来源证据 0')]);
    const id = created.results[0].memoryId as string;
    for (let i = 1; i < events.length; i += 1) {
      const r = manage(core, `b-attach-${i}`, [{
        opId: 'o1', action: 'attach_evidence', targetId: id, expectedRevision: 1,
        scope: 'global', scopeId: '*', reason: 'attach',
        evidenceRefs: [{ eventId: events[i], quote: `来源证据 ${i}`, role: 'direct' }],
      }]);
      assert.equal(r.results[0].outcome, 'applied');
    }
    const rev = core.store.memoryRevision();
    const seen: number[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const d = collaborativeDetail(core.db, core.store, id, Date.now(),
        { sourceOffset: offset, sourceLimit: 20 });
      assert.equal(d.sourcesTotal, 45);
      assert.equal(d.sourceOffset, offset);
      for (const s of d.sources as { eventId: number }[]) seen.push(s.eventId);
      offset = d.nextSourceOffset as number | null;
    }
    assert.deepEqual(seen, events, '来源分页顺序完整');
    assert.equal(new Set(seen).size, 45);
    // 默认页有界
    const def = collaborativeDetail(core.db, core.store, id);
    assert.equal((def.sources as unknown[]).length, 20);
    assert.equal(def.sourcesHasMore, true);
    assert.equal(def.nextSourceOffset, 20);
    // 重复读无副作用
    collaborativeDetail(core.db, core.store, id);
    assert.equal(core.store.memoryRevision(), rev);
    assert.equal(sourcesOf(core, id), 45);
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix2 C04/C05 交叉生命周期：协作 correct 后正式读取历史，retire 后 attach 不复活', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '用户住在上海' }, { key: 'k2', text: '更正：用户住在苏州' },
    ]);
    const old = commitCandidates(core.db, core.store,
      [candidate('city', '用户住在上海', e1, '用户住在上海')], { allowedEventIds: new Set([e1]) });
    const id = old[0].memoryId as string;
    const corrected = manage(core, 'b1', [{
      opId: 'o1', action: 'correct', targetId: id, expectedRevision: 1, scope: 'global', scopeId: '*',
      text: '用户住在苏州', reason: 'correction',
      evidenceRefs: [{ eventId: e2, quote: '更正：用户住在苏州', role: 'correction' }],
    }]);
    assert.equal(corrected.results[0].outcome, 'applied');
    assert.equal(getMemory(core.db, id)?.text, '用户住在苏州');
    assert.equal(getMemory(core.db, id)?.revision, 2);
    const detail = collaborativeDetail(core.db, core.store, id);
    const states = detail.versionStates as { revision: number; factStatus: string }[];
    assert.equal(states.find((s) => s.revision === 1)?.factStatus, 'erroneous');
    assert.equal(states.find((s) => s.revision === 2)?.factStatus, 'asserted');
    const retired = manage(core, 'b2', [{
      opId: 'o1', action: 'retire', targetId: id, expectedRevision: 2, scope: 'global', scopeId: '*',
      reason: 'retire', evidenceRefs: [],
    }]);
    assert.equal(retired.results[0].outcome, 'applied');
    const attach = manage(core, 'b3', [{
      opId: 'o1', action: 'attach_evidence', targetId: id, expectedRevision: 2, scope: 'global', scopeId: '*',
      reason: 'attach', evidenceRefs: [{ eventId: e1, quote: '用户住在上海', role: 'direct' }],
    }]);
    assert.equal(attach.results[0].outcome, 'rejected', 'retire 后不复活');
    assert.equal(getMemory(core.db, id)?.status, 'expired');
  } finally { core.close(); removeRoot(root); }
});
