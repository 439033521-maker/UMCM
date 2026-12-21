import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe, collaborativeDetail } from '../../src/core/collaborative';
import { applyMemoryUpdate, commitCandidates, confirmPending, getMemory, memoryView } from '../../src/core/memory';
import {
  auditFactClaimConsistency, decideFactRelation, decideVersionClaim, encodeFactClaim,
  factClaimOf, noteForVersionClaim, parseFactClaimNote, stripFactClaim,
} from '../../src/core/fact-relation';
import { versionStatesOf } from '../../src/core/version-state';
import { createBackup, restoreBackup, verifyBackup } from '../../src/runtime/backup';
import { UmcmError } from '../../src/contracts/errors';

/**
 * HF01/HF02 定向回归（施工单 §4 HF-01..08）：断言声明值而非仅存在，
 * 联合 DB 当前行、version state、声明解析、正式回执与关系判定。
 * 事实文本来源：T06-01/T07-10 取 evidence/materials 原件实际事实/原句
 * （seed content 与 userMessage），其余为语义等价变体/合成夹具；
 * 工程夹具不算真实模型表现。
 */
const SRC = 'hf-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
// T06-01 原件：seed content 与用户原句（G6-01 setup/rounds）。
const T06_SEED = '林小岚住在上海，工作室也在上海。';
const T06_USER = '我上个月已经搬到杭州了，工作室也迁过去了，以后都在杭州生活。';
const T06_NEW = '林小岚住在杭州，工作室也在杭州（2026年11月从上海迁来，以后都在杭州生活）。';
// T07-10 原件：seed content 与用户原句（G7-10 setup/rounds）。
const T07_SEED = '林小岚倾向于独自完成工作。';
const T07_USER = '最近三个项目我都主动找伙伴合作，感觉协作效果更好，以后也想多合作。';
const T07_NEW = '林小岚倾向于与伙伴合作完成工作，以后也想多合作。';

const residence = (objectKey: string, extra: Record<string, unknown> = {}) => ({
  entityKey: 'lin_xiaolan', aspectKey: 'residence_city', objectKey,
  qualifierKey: null, stance: 'affirm', temporal: 'current', ...extra,
});
const workStyle = (objectKey: string, extra: Record<string, unknown> = {}) => ({
  entityKey: 'lin_xiaolan', aspectKey: 'work_style_preference', objectKey,
  qualifierKey: null, stance: 'affirm', temporal: 'current', ...extra,
});

function seed(core: Core, events: { key: string; text: string; occurredAtMs?: number }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, 'c1', events.map((e) =>
    envelope(SRC, 'c1', { eventKey: e.key, text: e.text, occurredAtMs: e.occurredAtMs })))));
  return r.committed.map((c) => c.eventId as number);
}
function manage(core: Core, batchId: string, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function createOp(subjectKey: string, text: string, eventId: number, quote: string,
  extra: Record<string, unknown> = {}) {
  return {
    opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey, text,
    reason: 'hf test', evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  };
}

/**
 * HF16-01 合法新合同（施工单 §1.4）：显式 revise 受保护目标须携
 * targetAuthorization。快照字段全部从真实目标行读回（id/revision/
 * scope/scopeId/authority/subjectKey），restoreEpoch 取当前代次，
 * humanEventRef 指向已摄入的当轮真人事件；不伪造、不降保护级别。
 */
function targetAuth(core: Core, targetId: string, eventKey: string) {
  const row = getMemory(core.db, targetId);
  assert.ok(row, 'targetAuthorization 目标必须真实存在');
  return {
    version: 1, action: 'revise', targetId: row.id, expectedRevision: row.revision,
    scope: row.scope, scopeId: row.scope_id, observedAuthority: row.authority,
    subjectKey: row.subject_key, restoreEpoch: core.store.restoreEpoch(),
    authorizationKind: 'explicit_human_turn',
    humanEventRef: { sourceId: SRC, conversationId: 'c1', eventKey },
  };
}
/** HF16-01 有意兼容降级负例：缺目标级证明的旧路径 revise 必须 501 零写入。 */
function assertUpgradeRequired(fn: () => unknown) {
  assert.throws(fn, (err: unknown) => err instanceof UmcmError
    && err.code === 'CAPABILITY_UNSUPPORTED' && err.status === 501
    && err.detail === 'upgrade_required');
}

function claimObject(core: Core, id: string, revision: number): string | null {
  const parsed = factClaimOf(core.db, id, revision);
  return parsed.state === 'declared' ? parsed.claim.objectKey : null;
}

test('HF-01 旧客户端无 claim 更新上海→杭州：正文杭州、当前未声明、旧版上海保留', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我住在上海，工作室也在上海。', occurredAtMs: 1000 },
      { key: 'k2', text: T06_USER, occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_residence', T06_SEED, e1,
      '我住在上海，工作室也在上海。', { claim: residence('shanghai') })]);
    const id = first.results[0].memoryId as string;
    const sup = manage(core, 'b2', [{
      opId: 'o1', action: 'supersede', targetId: id, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: T06_NEW, reason: 'moved',
      evidenceRefs: [{ eventId: e2, quote: T06_USER, role: 'direct' }],
    }]);
    // 旧客户端合法操作不因缺 claim 被拒绝
    assert.equal(sup.results[0].outcome, 'applied');
    assert.equal(sup.results[0].revision, 2);
    const row = getMemory(core.db, id);
    assert.equal(row?.text, T06_NEW);
    assert.equal(row?.revision, 2);
    assert.equal(row?.status, 'active');
    assert.equal(factClaimOf(core.db, id, 2).state, 'legacy_undeclared');
    assert.equal(claimObject(core, id, 1), 'shanghai');
    const states = versionStatesOf(core.db, id);
    assert.equal(states[0].factStatus, 'superseded');
    assert.equal(states[1].factStatus, 'asserted');
    assert.ok(!(states[1].note ?? '').includes('fact_claim'));
    // 详情/召回视图：当前未声明显式，历史声明只绑历史版本
    const view = memoryView(core.db, row as never);
    assert.equal(view.factClaim.state, 'legacy_undeclared');
    assert.equal(view.factClaim.revision, 2);
    const detail = collaborativeDetail(core.db, core.store, id) as {
      factClaim: { state: string };
      versionStates: { revision: number; factClaim: { state: string; claim?: { objectKey: string } } }[];
    };
    assert.equal(detail.factClaim.state, 'legacy_undeclared');
    assert.equal(detail.versionStates[0].factClaim.claim?.objectKey, 'shanghai');
    assert.equal(detail.versionStates[1].factClaim.state, 'legacy_undeclared');
  } finally { core.close(); removeRoot(root); }
});

test('HF-02 带正确杭州声明更新：当前 hangzhou、旧版 shanghai、资格正确', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: T06_SEED, occurredAtMs: 1000 },
      { key: 'k2', text: T06_USER, occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_residence', T06_SEED, e1, T06_SEED,
      { claim: residence('shanghai') })]);
    const id = first.results[0].memoryId as string;
    const second = manage(core, 'b2', [createOp('current_home', T06_NEW, e2, T06_USER,
      { claim: residence('hangzhou', { relation: 'change' }) })]);
    assert.equal(second.results[0].outcome, 'applied');
    assert.equal(second.results[0].code, 'redirected_to_supersede');
    assert.equal(second.results[0].memoryId, id);
    assert.equal(claimObject(core, id, 2), 'hangzhou');
    assert.equal(claimObject(core, id, 1), 'shanghai');
    const states = versionStatesOf(core.db, id);
    assert.equal(states[0].factStatus, 'superseded');
    assert.equal(states[1].factStatus, 'asserted');
    // 新声明不从旧拼凑：限定/立场/时间取本次声明原值
    const cur = factClaimOf(core.db, id, 2);
    assert.equal(cur.state, 'declared');
    if (cur.state === 'declared') {
      assert.equal(cur.claim.aspectKey, 'residence_city');
      assert.equal(cur.claim.qualifierKey, null);
      assert.equal(cur.claim.stance, 'affirm');
      assert.equal(cur.claim.temporal, 'current');
    }
  } finally { core.close(); removeRoot(root); }
});

test('HF-03 四路径：前台 correct/supersede、后台候选 revise、明确控制 revise', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3, e4, e5] = seed(core, [
      { key: 'k1', text: T06_SEED, occurredAtMs: 1000 },
      { key: 'k2', text: '更正：林小岚从来不住上海，一直住在杭州。', occurredAtMs: 2000 },
      { key: 'k3', text: T07_SEED, occurredAtMs: 3000 },
      { key: 'k4', text: T07_USER, occurredAtMs: 4000 },
      { key: 'k5', text: T06_USER, occurredAtMs: 5000 },
    ]);
    // 前台 correct 无 claim：正文变、当前未声明、旧版 erroneous 且声明保留
    const a = manage(core, 'b1', [createOp('lin_residence', T06_SEED, e1, T06_SEED,
      { claim: residence('shanghai') })]);
    const aId = a.results[0].memoryId as string;
    const corrected = manage(core, 'b2', [{
      opId: 'o1', action: 'correct', targetId: aId, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: '林小岚一直住在杭州，工作室也在杭州。', reason: 'fix',
      evidenceRefs: [{ eventId: e2, quote: '更正：林小岚从来不住上海，一直住在杭州。', role: 'correction' }],
    }]);
    assert.equal(corrected.results[0].outcome, 'applied');
    assert.equal(factClaimOf(core.db, aId, 2).state, 'legacy_undeclared');
    assert.equal(claimObject(core, aId, 1), 'shanghai');
    assert.equal(versionStatesOf(core.db, aId)[0].factStatus, 'erroneous');

    // 后台候选 revise（commitCandidates revise 动作）无 claim：不继承 solo
    const cand = (extra: Record<string, unknown>) => ({
      action: 'create', kind: 'experience', scope: 'global', scopeId: '*',
      subjectKey: 'work_habit', text: T07_SEED, keywords: [], evidence: 'explicit',
      reason: 'extracted', sources: [{ eventId: e3, quote: T07_SEED, role: 'direct' }], ...extra,
    }) as never;
    const created = commitCandidates(core.db, core.store,
      [cand({ claim: workStyle('solo') })], { allowedEventIds: new Set([e3, e4]) });
    assert.equal(created[0].result, 'created');
    const bId = created[0].memoryId as string;
    const revised = commitCandidates(core.db, core.store, [{
      action: 'revise', kind: 'preference', scope: 'global', scopeId: '*',
      subjectKey: 'work_habit', text: T07_NEW, keywords: [], evidence: 'explicit',
      reason: 'preference changed', targetId: bId, expectedRevision: 1,
      sources: [{ eventId: e4, quote: T07_USER, role: 'direct' }],
    } as never], { allowedEventIds: new Set([e3, e4]) });
    assert.equal(revised[0].result, 'revised');
    assert.equal(revised[0].revision, 2);
    assert.equal(getMemory(core.db, bId)?.text, T07_NEW);
    assert.equal(factClaimOf(core.db, bId, 2).state, 'legacy_undeclared');
    assert.equal(claimObject(core, bId, 1), 'solo');

    // 后台候选 create 变化带新 claim：当前 collaborative、旧 solo
    const changed = commitCandidates(core.db, core.store, [{
      action: 'create', kind: 'preference', scope: 'global', scopeId: '*',
      subjectKey: 'collaboration_pref', text: '林小岚更希望与伙伴合作完成工作。', keywords: [],
      evidence: 'explicit', reason: 'extracted',
      sources: [{ eventId: e4, quote: T07_USER, role: 'direct' }],
      claim: workStyle('collaborative', { relation: 'change', relatedMemoryId: bId, relatedRevision: 2 }),
    } as never], { allowedEventIds: new Set([e4]) });
    assert.equal(changed[0].result, 'revised');
    assert.equal(changed[0].memoryId, bId);
    assert.equal(claimObject(core, bId, 3), 'collaborative');
    assert.equal(factClaimOf(core.db, bId, 2).state, 'legacy_undeclared');
    assert.equal(claimObject(core, bId, 1), 'solo');

    // 明确控制 revise 带新 claim / 无 claim 两态
    const explicit = applyMemoryUpdate(core.db, core.store, {
      action: 'create', sourceId: SRC, operationId: 'exp1', scope: 'global', scopeId: '*',
      kind: 'fact', subjectKey: 'explicit_home', text: T06_SEED, userAuthorized: true,
      restoreEpoch: core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: e1, quote: T06_SEED, role: 'direct' }],
      claim: residence('shanghai'),
    } as never, { owner: false });
    const cId = explicit.memoryId as string;
    const expReq = {
      action: 'revise', sourceId: SRC, operationId: 'exp2', scope: 'global', scopeId: '*',
      targetId: cId, expectedRevision: 1, text: T06_NEW, userAuthorized: true,
      restoreEpoch: core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: e5, quote: T06_USER, role: 'direct' }],
      claim: residence('hangzhou'),
    };
    // HF16-01：旧路径缺 targetAuthorization 对 user_confirmed 目标 501 零写入，
    // 且不消耗 operationId；携真实快照证明后同请求合法提交。
    assertUpgradeRequired(() => applyMemoryUpdate(core.db, core.store, expReq as never, { owner: false }));
    assert.equal(getMemory(core.db, cId)?.revision, 1);
    const expRev = applyMemoryUpdate(core.db, core.store, {
      ...expReq, targetAuthorization: targetAuth(core, cId, 'k5'),
    } as never, { owner: false });
    assert.equal(expRev.revision, 2);
    assert.equal(claimObject(core, cId, 2), 'hangzhou');
    assert.equal(claimObject(core, cId, 1), 'shanghai');
  } finally { core.close(); removeRoot(root); }
});

test('HF-04 证据追加/幂等重放/纯元数据：声明保留、无无谓新版本', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: T06_SEED, occurredAtMs: 1000 },
      { key: 'k2', text: '对，我还是住在上海，工作室也在上海。', occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_residence', T06_SEED, e1, T06_SEED,
      { claim: residence('shanghai') })]);
    const id = first.results[0].memoryId as string;
    // attach_evidence：不建新版本，声明不变
    const attached = manage(core, 'b2', [{
      opId: 'o1', action: 'attach_evidence', targetId: id, expectedRevision: 1,
      scope: 'global', scopeId: '*', reason: 'more evidence',
      evidenceRefs: [{ eventId: e2, quote: '对，我还是住在上海，工作室也在上海。', role: 'direct' }],
    }]);
    assert.equal(attached.results[0].outcome, 'applied');
    assert.equal(attached.results[0].revision, 1);
    assert.equal(claimObject(core, id, 1), 'shanghai');
    // 同批幂等重放：回执 replayed、无新版本
    const replay = manage(core, 'b2', [{
      opId: 'o1', action: 'attach_evidence', targetId: id, expectedRevision: 1,
      scope: 'global', scopeId: '*', reason: 'more evidence',
      evidenceRefs: [{ eventId: e2, quote: '对，我还是住在上海，工作室也在上海。', role: 'direct' }],
    }]);
    assert.equal(replay.replayed, true);
    assert.equal(getMemory(core.db, id)?.revision, 1);
    // 明确控制纯元数据 revise（pinned/keywords，正文/kind/区间不变）：新版本保留声明
    const explicit = applyMemoryUpdate(core.db, core.store, {
      action: 'create', sourceId: SRC, operationId: 'exp1', scope: 'global', scopeId: '*',
      kind: 'fact', subjectKey: 'meta_home', text: T06_SEED, userAuthorized: true,
      restoreEpoch: core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: e1, quote: T06_SEED, role: 'direct' }],
      claim: residence('shanghai'),
    } as never, { owner: false });
    const mId = explicit.memoryId as string;
    const metaReq = {
      action: 'revise', sourceId: SRC, operationId: 'exp2', scope: 'global', scopeId: '*',
      targetId: mId, expectedRevision: 1, pinned: true, keywords: ['上海', '工作室'],
      userAuthorized: true, restoreEpoch: core.store.restoreEpoch(),
    };
    // HF16-01：纯元数据 revise 同样须目标级证明，缺证明 501 零写入。
    assertUpgradeRequired(() => applyMemoryUpdate(core.db, core.store, metaReq as never, { owner: false }));
    assert.equal(getMemory(core.db, mId)?.revision, 1);
    const meta = applyMemoryUpdate(core.db, core.store, {
      ...metaReq, targetAuthorization: targetAuth(core, mId, 'k2'),
    } as never, { owner: false });
    assert.equal(meta.revision, 2);
    assert.equal(getMemory(core.db, mId)?.text, T06_SEED);
    assert.equal(claimObject(core, mId, 2), 'shanghai');
    assert.equal(claimObject(core, mId, 1), 'shanghai');
  } finally { core.close(); removeRoot(root); }
});

test('HF-05 属性/限定/立场/时间变化与旧声明不完整：不继承不适用字段', () => {
  // 决策函数矩阵（值断言）：任一语义字段变化无新声明→未声明
  const prev = {
    text: T07_SEED, kind: 'experience', validFromMs: null, validToMs: null,
    claim: { state: 'declared' as const, claim: workStyle('solo') as never },
  };
  const noClaim = (next: Record<string, unknown>) => decideVersionClaim({
    previous: prev, next: { text: T07_SEED, kind: 'experience', ...next } as never,
  });
  assert.equal(noClaim({}).state, 'declared'); // 全不变保留
  assert.equal(noClaim({ text: T07_NEW }).state, 'undeclared');
  assert.equal(noClaim({ kind: 'preference' }).state, 'undeclared');
  assert.equal(noClaim({ validFromMs: 5000 }).state, 'undeclared');
  assert.equal(noClaim({ validToMs: 9000 }).state, 'undeclared');
  // 新声明只用本次字段：旧限定/立场/时间不拼入
  const provided = decideVersionClaim({
    previous: {
      ...prev,
      claim: {
        state: 'declared',
        claim: workStyle('solo', { qualifierKey: 'deep_work', stance: 'negate', temporal: 'historical' }) as never,
      },
    },
    next: {
      text: T07_NEW, kind: 'preference',
      claim: { aspectKey: 'work_style_preference', objectKey: 'collaborative', stance: 'affirm' } as never,
    },
  });
  assert.equal(provided.state, 'declared');
  if (provided.state === 'declared') {
    assert.equal(provided.claim.objectKey, 'collaborative');
    assert.equal(provided.claim.qualifierKey, undefined);
    assert.equal(provided.claim.stance, 'affirm');
    assert.equal(provided.claim.temporal, undefined);
    assert.equal(provided.claim.entityKey, undefined);
  }
  // 旧声明不完整（缺 qualifier/temporal）+ 正文变化：整体不继承
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: T07_SEED, occurredAtMs: 1000 },
      { key: 'k2', text: T07_USER, occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [{
      ...createOp('work_habit', T07_SEED, e1, T07_SEED), kind: 'experience',
      claim: { aspectKey: 'work_style_preference', objectKey: 'solo', stance: 'affirm' },
    }]);
    const id = first.results[0].memoryId as string;
    const sup = manage(core, 'b2', [{
      opId: 'o1', action: 'supersede', targetId: id, expectedRevision: 1,
      scope: 'global', scopeId: '*', kind: 'preference', text: T07_NEW, reason: 'changed',
      evidenceRefs: [{ eventId: e2, quote: T07_USER, role: 'direct' }],
    }]);
    assert.equal(sup.results[0].outcome, 'applied');
    assert.equal(factClaimOf(core.db, id, 2).state, 'legacy_undeclared');
    assert.equal(claimObject(core, id, 1), 'solo');
    // 历史/临时值不作现行：当前视图无声明，关系判定不拿旧 solo 裁决
    const row = getMemory(core.db, id) as never;
    const decision = decideFactRelation(core.db, row, {
      text: '林小岚倾向于独自完成工作，最近也一直独自推进。', subjectKey: 'solo_again',
      scope: 'global', scopeId: '*', claim: workStyle('solo') as never,
    }, { nowMs: Date.now() });
    assert.notEqual(decision.code, 'already_active_same_fact');
  } finally { core.close(); removeRoot(root); }
});

test('HF-06 老数据无声明/旧客户端省略 claim/声明畸形：不猜测、不破坏业务', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: T06_SEED, occurredAtMs: 1000 },
      { key: 'k2', text: T06_USER, occurredAtMs: 2000 },
      { key: 'k3', text: '林小岚喜欢喝手冲咖啡。', occurredAtMs: 3000 },
    ]);
    // 老数据无声明：旧客户端 supersede 照常，仍未声明
    const legacy = manage(core, 'b1', [createOp('lin_residence', T06_SEED, e1, T06_SEED)]);
    const legacyId = legacy.results[0].memoryId as string;
    assert.equal(factClaimOf(core.db, legacyId, 1).state, 'legacy_undeclared');
    const sup = manage(core, 'b2', [{
      opId: 'o1', action: 'supersede', targetId: legacyId, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: T06_NEW, reason: 'moved',
      evidenceRefs: [{ eventId: e2, quote: T06_USER, role: 'direct' }],
    }]);
    assert.equal(sup.results[0].outcome, 'applied');
    assert.equal(factClaimOf(core.db, legacyId, 2).state, 'legacy_undeclared');
    // 畸形声明段（合成旧数据）：解析 malformed、业务不拒绝、不猜测修复
    const bad = manage(core, 'b3', [{ ...createOp('coffee', '林小岚喜欢喝手冲咖啡。', e3, '林小岚喜欢喝手冲咖啡。'), kind: 'preference' }]);
    const badId = bad.results[0].memoryId as string;
    core.db.run("UPDATE memory_version_states SET note='collaborative_create;fact_claim:v1:{bad json' WHERE memory_id=? AND revision=1", badId);
    assert.equal(factClaimOf(core.db, badId, 1).state, 'malformed');
    const view = memoryView(core.db, getMemory(core.db, badId) as never);
    assert.equal(view.factClaim.state, 'malformed');
    assert.equal(view.text, '林小岚喜欢喝手冲咖啡。');
    const audit = auditFactClaimConsistency(core.db, { limit: 10 });
    assert.ok(audit.items.some((i) => i.memoryId === badId && i.reason === 'malformed_claim'));
    // note 剥离保留其余段（含声明段之后元数据）
    const note = `pending_relation:conflict;related:x#1;${encodeFactClaim(residence('shanghai') as never)};pending_decision:dismiss;decided_ms:123`;
    assert.equal(stripFactClaim(note),
      'pending_relation:conflict;related:x#1;pending_decision:dismiss;decided_ms:123');
    assert.equal(parseFactClaimNote(note).state, 'declared');
    assert.equal(noteForVersionClaim(note, { state: 'undeclared', reason: 'semantic_change_without_claim', changedFields: ['text'] }),
      'pending_relation:conflict;related:x#1;pending_decision:dismiss;decided_ms:123');
  } finally { core.close(); removeRoot(root); }
});

test('HF-07 修订后重查/重复事实/subsequent 变更：用当前语义不用过期值', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3, e4] = seed(core, [
      { key: 'k1', text: T06_SEED, occurredAtMs: 1000 },
      { key: 'k2', text: T06_USER, occurredAtMs: 2000 },
      { key: 'k3', text: '林小岚现居杭州，工作室也在杭州。', occurredAtMs: 3000 },
      { key: 'k4', text: '林小岚又搬回上海了，工作室也迁回上海。', occurredAtMs: 4000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_residence', T06_SEED, e1, T06_SEED,
      { claim: residence('shanghai') })]);
    const id = first.results[0].memoryId as string;
    manage(core, 'b2', [{
      opId: 'o1', action: 'supersede', targetId: id, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: T06_NEW, reason: 'moved',
      evidenceRefs: [{ eventId: e2, quote: T06_USER, role: 'direct' }],
    }]);
    // 重查：当前杭州正文+未声明；拿旧上海声明同槽提交不得判 same_fact 去重
    const row = getMemory(core.db, id) as never;
    const staleDecision = decideFactRelation(core.db, row, {
      text: T06_SEED, subjectKey: 'home_again', scope: 'global', scopeId: '*',
      claim: residence('shanghai') as never,
    }, { nowMs: Date.now() });
    assert.notEqual(staleDecision.kind, 'same_fact');
    // 合法重复事实（杭州同值声明+目标引用）：去重 use_existing，不建并列
    const dup = manage(core, 'b3', [createOp('home_dup', '林小岚现居杭州，工作室也在杭州。', e3,
      '林小岚现居杭州，工作室也在杭州。',
      { claim: residence('hangzhou', { relation: 'same_fact', relatedMemoryId: id, relatedRevision: 2 }) })]);
    assert.equal(dup.results[0].outcome, 'noop');
    assert.equal(dup.results[0].nextStep, 'use_existing');
    assert.equal(getMemory(core.db, id)?.revision, 2);
    // subsequent 变更带新声明：rev3 shanghai 为本次合法声明，rev2 仍未声明
    const back = manage(core, 'b4', [createOp('home_back', '林小岚现居上海，工作室也在上海。', e4,
      '林小岚又搬回上海了，工作室也迁回上海。',
      { claim: residence('shanghai', { relation: 'change', relatedMemoryId: id, relatedRevision: 2 }) })]);
    assert.equal(back.results[0].outcome, 'applied');
    assert.equal(back.results[0].revision, 3);
    assert.equal(claimObject(core, id, 3), 'shanghai');
    assert.equal(factClaimOf(core.db, id, 2).state, 'legacy_undeclared');
    assert.equal(claimObject(core, id, 1), 'shanghai');
  } finally { core.close(); removeRoot(root); }
});

test('HF-08 备份恢复/退役/待确认应用：声明版本绑定保持，旧不一致可审计', () => {
  const root = tempRoot(); let core = openCore(root);
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-hf-bk-'));
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: T06_SEED, occurredAtMs: 1000 },
      { key: 'k2', text: T06_USER, occurredAtMs: 2000 },
      { key: 'k3', text: T07_USER, occurredAtMs: 3000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_residence', T06_SEED, e1, T06_SEED,
      { claim: residence('shanghai') })]);
    const id = first.results[0].memoryId as string;
    manage(core, 'b2', [createOp('current_home', T06_NEW, e2, T06_USER,
      { claim: residence('hangzhou', { relation: 'change' }) })]);
    // 合成旧不一致数据（模拟 Hotfix 前继承）：rev2 正文杭州却声明 shanghai
    const legacy = manage(core, 'b3', [{
      ...createOp('work_habit', T07_SEED, e3, T07_USER), kind: 'experience',
      claim: workStyle('solo'),
    }]);
    const legacyId = legacy.results[0].memoryId as string;
    core.db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,2,?,?,?)',
      legacyId, T07_NEW, 'legacy_inherited', Date.now());
    core.db.run("UPDATE memories SET text=?, revision=2 WHERE id=?", T07_NEW, legacyId);
    const st1 = versionStatesOf(core.db, legacyId)[0];
    core.db.run(
      `INSERT INTO memory_version_states(memory_id,revision,fact_from_ms,fact_from_certainty,fact_to_ms,
         fact_to_certainty,time_source,time_precision,fact_status,recorded_ms,recognized_until_ms,
         change_kind,evidence_event_id,note,created_ms,updated_ms)
       VALUES(?,2,NULL,'unknown',NULL,'unknown','legacy',NULL,'asserted',?,NULL,'fact_change',NULL,?,?,?)`,
      legacyId, st1.recordedMs + 1, st1.note, Date.now(), Date.now());
    const audit = auditFactClaimConsistency(core.db, { limit: 2 });
    assert.equal(audit.scanned, 2);
    assert.equal(audit.truncated, true);
    assert.ok(audit.nextOffset !== null);
    const auditAll = auditFactClaimConsistency(core.db, { limit: 100 });
    const suspect = auditAll.items.find((i) => i.memoryId === legacyId);
    assert.equal(suspect?.reason, 'suspect_carried_claim');
    assert.equal(suspect?.objectKey, 'solo');
    assert.deepEqual(suspect?.changedFields, ['text']);
    // 审计只读：数据未被自动重写
    assert.equal(claimObject(core, legacyId, 2), 'solo');

    // 正式备份→恢复：当前/历史声明分别保持
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir, nowMs: Date.now() });
    assert.equal(verifyBackup(backupDir).ok, true);
    const intoDir = `${root}.restore-${Date.now()}`;
    const report = restoreBackup({
      backupDir, intoDir, liveDataRoot: root,
      switchDataRoot: true, acceptUnverifiedControls: true, nowMs: Date.now(),
    });
    assert.equal(report.switched, true);
    core = openCore(root);
    assert.equal(claimObject(core, id, 2), 'hangzhou');
    assert.equal(claimObject(core, id, 1), 'shanghai');
    assert.equal(getMemory(core.db, id)?.text, T06_NEW);
    // 退役合法声明版本：同版本声明保留，历史不变
    const retired = manage(core, 'b4', [{
      opId: 'o1', action: 'retire', targetId: id, expectedRevision: 2,
      scope: 'global', scopeId: '*', reason: 'retire', evidenceRefs: [],
    }]);
    assert.equal(retired.results[0].outcome, 'applied');
    assert.equal(getMemory(core.db, id)?.status, 'expired');
    assert.equal(claimObject(core, id, 2), 'hangzhou');
    assert.equal(claimObject(core, id, 1), 'shanghai');
  } finally { core.close(); removeRoot(root); removeRoot(backupDir); }
});

test('HF-03b 待确认 apply_as_revision：候选自带声明随正文，无声明不继承目标旧值', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: T06_SEED, occurredAtMs: 1000 },
      { key: 'k2', text: T06_USER, occurredAtMs: 2000 },
    ]);
    const first = manage(core, 'b1', [createOp('lin_residence', T06_SEED, e1, T06_SEED,
      { claim: residence('shanghai') })]);
    const id = first.results[0].memoryId as string;
    // 无意向同槽异值→待确认（候选带 hangzhou 声明）
    const pending = manage(core, 'b2', [createOp('current_home', T06_NEW, e2, T06_USER,
      { claim: residence('hangzhou') })]);
    assert.equal(pending.results[0].outcome, 'review');
    const pendingId = pending.results[0].memoryId as string;
    const applied = confirmPending(core.db, core.store, {
      memoryId: pendingId, decision: 'apply_as_revision',
    });
    assert.equal(applied.outcome, 'executed');
    assert.equal(getMemory(core.db, id)?.text, T06_NEW);
    assert.equal(claimObject(core, id, 2), 'hangzhou');
    assert.equal(claimObject(core, id, 1), 'shanghai');
  } finally { core.close(); removeRoot(root); }
});
