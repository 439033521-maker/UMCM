import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, DEFAULT_COLLABORATIVE_POLICY, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe, collaborativeDetail, collaborativeEvidenceView } from '../../src/core/collaborative';
import { getMemory } from '../../src/core/memory';
import { versionStatesOf } from '../../src/core/version-state';

const SRC = 'm41-src';
const CONV = 'c1';
const ON: CollaborativePolicy = { enabled: true, scopes: ['global', 'project', 'conversation'], operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'] };

function seed(core: Core, events: { key: string; text: string; actor?: string; occurredAtMs?: number }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, events.map((e) =>
    envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: (e.actor ?? 'human') as 'human', occurredAtMs: e.occurredAtMs })))));
  return r.committed.map((c) => c.eventId as number);
}

function manage(core: Core, batchId: string, operations: unknown[], policy: CollaborativePolicy = ON) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), policy);
}

test('M4.1-01 关闭时拒绝且不写库', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我叫林小岚' }]);
    assert.throws(() => manage(core, 'b-off', [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'name',
      text: '用户叫林小岚', reason: 'explicit', evidenceRefs: [{ eventId: e1, quote: '我叫林小岚', role: 'direct' }],
    }], DEFAULT_COLLABORATIVE_POLICY), /未由所有者开启/);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n, 0);
  } finally { core.close(); removeRoot(root); }
});

test('M4.1-02 六操作正例与历史语义', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3, e4] = seed(core, [
      { key: 'k1', text: '我住在上海', occurredAtMs: 1000 },
      { key: 'k2', text: '更正一下我住在杭州不是上海', occurredAtMs: 2000 },
      { key: 'k3', text: '我搬到郑州了', occurredAtMs: 3000 },
      { key: 'k4', text: '我平时做插画也接商稿', occurredAtMs: 4000 },
    ]);
    const created = manage(core, 'b1', [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'city',
      text: '用户住在上海', reason: 'explicit', evidenceRefs: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
    }]);
    assert.equal(created.results[0].outcome, 'applied');
    const id = created.results[0].memoryId as string;
    // 重复同事实 noop；同主体不同事实 review
    const dup = manage(core, 'b2', [
      { opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'city', text: '用户住在上海', reason: 'dup', evidenceRefs: [{ eventId: e1, quote: '我住在上海', role: 'direct' }] },
      { opId: 'o2', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'city', text: '用户住在北京', reason: 'conflict', evidenceRefs: [{ eventId: e2, quote: '更正一下我住在杭州不是上海', role: 'direct' }] },
    ]);
    assert.equal(dup.results[0].outcome, 'noop');
    assert.equal(dup.results[1].outcome, 'review');
    // T02-04 correct：旧 erroneous
    const corrected = manage(core, 'b3', [{
      opId: 'o1', action: 'correct', targetId: id, expectedRevision: 1, scope: 'global', scopeId: '*',
      text: '用户住在杭州', reason: 'user correction', evidenceRefs: [{ eventId: e2, quote: '更正一下我住在杭州不是上海', role: 'correction' }],
    }]);
    assert.equal(corrected.results[0].outcome, 'applied');
    assert.equal(corrected.results[0].revision, 2);
    let states = versionStatesOf(core.db, id);
    assert.equal(states[0].factStatus, 'erroneous');
    assert.equal(states[1].factStatus, 'asserted');
    // T02-05 supersede：旧 superseded、新 active、未知时间不冒充
    const superseded = manage(core, 'b4', [{
      opId: 'o1', action: 'supersede', targetId: id, expectedRevision: 2, scope: 'global', scopeId: '*',
      text: '用户住在郑州', reason: 'moved', evidenceRefs: [{ eventId: e3, quote: '我搬到郑州了', role: 'direct' }],
    }]);
    assert.equal(superseded.results[0].outcome, 'applied');
    states = versionStatesOf(core.db, id);
    assert.equal(states[1].factStatus, 'superseded');
    assert.equal(states[2].factStatus, 'asserted');
    assert.equal(states[2].factFromMs, null);
    assert.equal(getMemory(core.db, id)?.status, 'active');
    // attach 重复 noop
    const attached = manage(core, 'b5', [{
      opId: 'o1', action: 'attach_evidence', targetId: id, expectedRevision: 3, scope: 'global', scopeId: '*',
      reason: 'more evidence', evidenceRefs: [{ eventId: e3, quote: '我搬到郑州了', role: 'direct' }],
    }]);
    assert.equal(attached.results[0].outcome, 'noop');
    // consolidate 两条独立
    const consolidated = manage(core, 'b6', [{
      opId: 'o1', action: 'consolidate', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'work_profile',
      text: '用户从事插画并接商稿', reason: 'two evidence',
      evidenceRefs: [
        { eventId: e4, quote: '我平时做插画也接商稿', role: 'direct' },
        { eventId: e1, quote: '我住在上海', role: 'support' },
      ],
    }]);
    assert.equal(consolidated.results[0].outcome, 'applied');
    const cid = consolidated.results[0].memoryId as string;
    assert.equal(getMemory(core.db, cid)?.authority, 'inferred');
    assert.equal(getMemory(core.db, cid)?.evidence, 'supported');
    // consolidate 单证据 rejected
    const single = manage(core, 'b7', [{
      opId: 'o1', action: 'consolidate', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'single',
      text: '单证据归纳', reason: 'one', evidenceRefs: [{ eventId: e4, quote: '我平时做插画也接商稿', role: 'direct' }],
    }]);
    assert.equal(single.results[0].outcome, 'rejected');
    // retire 保留历史
    const retired = manage(core, 'b8', [{
      opId: 'o1', action: 'retire', targetId: cid, expectedRevision: 1, scope: 'global', scopeId: '*', reason: 'no longer used', evidenceRefs: [],
    }]);
    assert.equal(retired.results[0].outcome, 'applied');
    assert.equal(getMemory(core.db, cid)?.status, 'expired');
    assert.ok(versionStatesOf(core.db, cid).length >= 1);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memory_controls')?.n, 0);
    // attach 不复活
    const revive = manage(core, 'b9', [{
      opId: 'o1', action: 'attach_evidence', targetId: cid, expectedRevision: 1, scope: 'global', scopeId: '*',
      reason: 'revive', evidenceRefs: [{ eventId: e4, quote: '我平时做插画也接商稿', role: 'direct' }],
    }]);
    assert.equal(revive.results[0].outcome, 'rejected');
  } finally { core.close(); removeRoot(root); }
});

test('M4.1-03 事务原子/幂等/冲突/deferred', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我喜欢喝茶' }]);
    const op = {
      opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*', subjectKey: 'drink',
      text: '用户喜欢喝茶', reason: 'explicit', evidenceRefs: [{ eventId: e1, quote: '我喜欢喝茶', role: 'direct' }],
    };
    // 批内第二项版本冲突 → 整批回滚
    assert.throws(() => manage(core, 'b-atomic', [op, {
      opId: 'o2', action: 'retire', targetId: 'missing', expectedRevision: 1, scope: 'global', scopeId: '*', reason: 'x', evidenceRefs: [],
    }]));
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n, 0);
    assert.equal(core.db.get<{ n: number }>("SELECT COUNT(*) n FROM mutations WHERE action='memory.manage'")?.n, 0);
    const first = manage(core, 'b-idem', [op]);
    const replay = manage(core, 'b-idem', [op]);
    assert.equal(first.replayed, false);
    assert.equal(replay.replayed, true);
    assert.equal(replay.results[0].memoryId, first.results[0].memoryId);
    assert.throws(() => manage(core, 'b-idem', [{ ...op, text: '用户喜欢喝咖啡' }]), /不同内容/);
    // 未摄入 deferred 不占键，补齐后同 batchId 可提交
    const deferred = manage(core, 'b-def', [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'later',
      text: '稍后事实', reason: 'pending', evidenceRefs: [{ eventId: 99999, quote: '稍后', role: 'direct' }],
    }]);
    assert.equal(deferred.committed, false);
    assert.equal(deferred.results[0].outcome, 'deferred');
    const [e2] = seed(core, [{ key: 'k2', text: '稍后事实的证据' }]);
    const retry = manage(core, 'b-def', [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'later',
      text: '稍后事实', reason: 'pending', evidenceRefs: [{ eventId: e2, quote: '稍后事实的证据', role: 'direct' }],
    }]);
    assert.equal(retry.committed, true);
  } finally { core.close(); removeRoot(root); }
});

test('M4.1-04 证据视图排除合成/助手，当前真人优先；详情有界', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [, , h1] = seed(core, [
      { key: 's1', text: '宿主合成指导内容', actor: 'host_synthetic' },
      { key: 'a1', text: '助手回复内容', actor: 'assistant' },
      { key: 'h1', text: '我是真人消息' },
    ]);
    // Hotfix1 R03：无可信当轮关联不声明当前证据；传入 currentEventId 才确认。
    const unconfirmed = collaborativeEvidenceView(core.db, core.store, { conversationId: CONV, sourceId: SRC });
    assert.equal(unconfirmed.items.length, 1);
    assert.equal(unconfirmed.currentEvidence, null);
    assert.equal(unconfirmed.currentStatus, 'unavailable');
    const view = collaborativeEvidenceView(core.db, core.store, {
      conversationId: CONV, sourceId: SRC, currentEventId: h1, restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(view.items.length, 1);
    assert.equal(view.currentEvidence?.text, '我是真人消息');
    assert.equal(view.currentStatus, 'confirmed');
    const created = manage(core, 'b-view', [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'human',
      text: '真人事实', reason: 'x', evidenceRefs: [{ eventId: view.currentEvidence?.eventId, quote: '我是真人消息', role: 'direct' }],
    }]);
    const detail = collaborativeDetail(core.db, core.store, created.results[0].memoryId as string);
    assert.equal(detail.state, undefined);
    assert.ok(Array.isArray(detail.versionStates));
  } finally { core.close(); removeRoot(root); }
});

test('M4.1-05 作用域/操作开关默认拒绝越界', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '全局事实证据' }]);
    const limited: CollaborativePolicy = { enabled: true, scopes: ['conversation'], operations: ['create'] };
    assert.throws(() => manage(core, 'b-scope', [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'x',
      text: '越界', reason: 'x', evidenceRefs: [{ eventId: e1, quote: '全局事实证据', role: 'direct' }],
    }], limited), /不在所有者允许范围/);
  } finally { core.close(); removeRoot(root); }
});
