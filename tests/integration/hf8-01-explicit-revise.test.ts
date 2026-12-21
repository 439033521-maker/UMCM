import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { factClaimOf } from '../../src/core/fact-relation';
import { versionState } from '../../src/core/version-state';
import { submitObservation } from '../../src/core/observation';
import { UmcmError } from '../../src/contracts/errors';

/**
 * HF8-01/HF8-02 定向回归：显式修订证据/声明治理、精确候选结清、
 * Observation 首次提交回执。T06 形状取 Go HF5 supp-T06-01-legal 原件
 * userMessage/seed 正文；ID/revision/epoch 由正式 fixture 读回。
 * 断言 memory_sources/version state/claim/link/证据组/候选，不只 current/revision。
 */
const SRC = 'hf8-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const SHANGHAI_TEXT = '林小岚住在上海，工作室也在上海。';
const HANGZHOU_TEXT = '林小岚住在杭州，工作室也迁到了杭州，以后都在杭州生活。';
const HANGZHOU_USER = '请更正：我上个月已经搬到杭州了，工作室也迁过去了，以后都在杭州生活。';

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
const residence = (objectKey: string, extra: Record<string, unknown> = {}) => ({
  entityKey: 'lin_xiaolan', aspectKey: 'residence_city', objectKey,
  qualifierKey: null, stance: 'affirm', temporal: 'current', ...extra,
});
function sourcesOf(core: Core, id: string, revision: number) {
  return core.db.all<{ event_id: number; role: string }>(
    'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id', id, revision)
    .map((r) => ({ event_id: r.event_id, role: r.role }));
}
function groupMembersOf(core: Core, id: string, revision: number) {
  return core.db.all<{ event_id: number; role: string }>(
    `SELECT m.event_id, m.role FROM memory_evidence_members m
       JOIN memory_evidence_groups g
         ON g.memory_id=m.memory_id AND g.revision=m.revision AND g.group_key=m.group_key
      WHERE m.memory_id=? AND m.revision=? AND g.invalid_ms IS NULL ORDER BY m.event_id`, id, revision)
    .map((r) => ({ event_id: r.event_id, role: r.role }));
}
function linkEvidenceOf(core: Core, id: string, fromRevision: number, toRevision: number) {
  return core.db.get<{ evidence_event_id: number | null }>(
    `SELECT evidence_event_id FROM memory_version_links
      WHERE from_memory_id=? AND from_revision=? AND to_memory_id=? AND to_revision=? AND link_kind='revises'`,
    id, fromRevision, id, toRevision)?.evidence_event_id ?? null;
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

function createShanghai(core: Core, eShanghai: number): string {
  const created = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: 'op-create-shanghai', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey: 'seed-t06-01-m1', kind: 'fact', text: SHANGHAI_TEXT,
    evidenceRefs: [{ eventId: eShanghai, quote: '我住在上海，工作室也在上海。', role: 'direct' }],
    claim: residence('shanghai'),
    restoreEpoch: core.store.restoreEpoch(), userAuthorized: true,
  }), { owner: false });
  return created.memoryId as string;
}

test('HF8-01 T06：协作受保护拒绝后授权 revise 新证据/新 claim，旧证据只留历史', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [eShanghai, eHangzhou] = seed(core, [
      { key: 's1', text: '我住在上海，工作室也在上海。', occurredAtMs: 1000 },
      { key: 's8', text: HANGZHOU_USER, occurredAtMs: 2000 },
    ]) as [number, number];
    const id = createShanghai(core, eShanghai);

    // 先协作 supersede（带新 claim+杭州证据）遭受保护拒绝，不建并列 active。
    const collab = manage(core, 'b-collab-supersede', [{
      opId: 'o1', action: 'supersede', targetId: id, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: HANGZHOU_TEXT, reason: 'moved',
      evidenceRefs: [{ eventId: eHangzhou, quote: HANGZHOU_USER, role: 'direct' }],
      claim: residence('hangzhou', { relation: 'change', relatedMemoryId: id, relatedRevision: 1 }),
    }]);
    assert.equal(collab.results[0]?.outcome, 'rejected', JSON.stringify(collab));
    assert.equal(collab.results[0]?.code, 'user_confirmed_protected');
    assert.equal(collab.results[0]?.nextStep, 'user_decision');
    assert.equal(getMemory(core.db, id)?.revision, 1);

    // 合法 memory_update revise：当轮杭州证据 + 新 claim + HF16-01 目标级证明。
    const reviseReq = {
      operationId: 'op-revise-hangzhou', sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*',
      targetId: id, expectedRevision: 1, text: HANGZHOU_TEXT,
      evidenceRefs: [{ eventId: eHangzhou, quote: HANGZHOU_USER, role: 'direct' }],
      claim: residence('hangzhou', { relation: 'change', relatedMemoryId: id, relatedRevision: 1 }),
      restoreEpoch: core.store.restoreEpoch(), userAuthorized: true,
    };
    // HF16-01 有意降级：缺证明的旧路径对 user_confirmed 目标 501 零写入、不占 opId。
    assertUpgradeRequired(() => applyMemoryUpdate(core.db, core.store,
      parseMemoryUpdateRequest(reviseReq), { owner: false }));
    assert.equal(getMemory(core.db, id)?.revision, 1);
    const auth = targetAuth(core, id, 's8');
    const revised = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      ...reviseReq, targetAuthorization: auth,
    }), { owner: false });
    assert.equal(revised.revision, 2);
    assert.equal(revised.replayed, false);
    const row = getMemory(core.db, id);
    assert.equal(row?.text, HANGZHOU_TEXT);
    assert.equal(row?.status, 'active');
    assert.equal(row?.source_required, 1);
    assert.equal(core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM memories WHERE scope='global' AND status='active'")?.n, 1, 'current=1 同身份');
    // 新版证据/指针/链接/证据组全部指向杭州事件，旧版保留上海。
    assert.deepEqual(sourcesOf(core, id, 2), [{ event_id: eHangzhou, role: 'direct' }]);
    assert.deepEqual(sourcesOf(core, id, 1), [{ event_id: eShanghai, role: 'direct' }]);
    assert.deepEqual(groupMembersOf(core, id, 2), [{ event_id: eHangzhou, role: 'direct' }]);
    assert.equal(versionState(core.db, id, 2)?.evidenceEventId, eHangzhou);
    assert.equal(versionState(core.db, id, 1)?.evidenceEventId, eShanghai);
    assert.equal(linkEvidenceOf(core, id, 1, 2), eHangzhou);
    const claim2 = factClaimOf(core.db, id, 2);
    assert.equal(claim2.state, 'declared');
    assert.equal(claim2.state === 'declared' ? claim2.claim.objectKey : null, 'hangzhou');
    const claim1 = factClaimOf(core.db, id, 1);
    assert.equal(claim1.state === 'declared' ? claim1.claim.objectKey : null, 'shanghai');

    // 精确重放同一请求：不重复版本/证据组/候选。
    const before = JSON.stringify({
      revisions: core.db.get('SELECT COUNT(*) n FROM memory_revisions WHERE memory_id=?', id),
      groups: core.db.get('SELECT COUNT(*) n FROM memory_evidence_groups WHERE memory_id=?', id),
      sources: core.db.get('SELECT COUNT(*) n FROM memory_sources WHERE memory_id=?', id),
    });
    // 精确重放携同一授权快照（expectedRevision=1）：账本回执先行，不以当前 rev2 误判未提交。
    const replay = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      ...reviseReq, targetAuthorization: auth,
    }), { owner: false });
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, 2);
    assert.equal(JSON.stringify({
      revisions: core.db.get('SELECT COUNT(*) n FROM memory_revisions WHERE memory_id=?', id),
      groups: core.db.get('SELECT COUNT(*) n FROM memory_evidence_groups WHERE memory_id=?', id),
      sources: core.db.get('SELECT COUNT(*) n FROM memory_sources WHERE memory_id=?', id),
    }), before);
  } finally { core.close(); removeRoot(root); }
});

test('HF8-01 实质变化无新证据明确缺证未提交；同 operationId 补证可重试', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [eShanghai, eHangzhou] = seed(core, [
      { key: 's1', text: '我住在上海，工作室也在上海。', occurredAtMs: 1000 },
      { key: 's8', text: HANGZHOU_USER, occurredAtMs: 2000 },
    ]) as [number, number];
    const id = createShanghai(core, eShanghai);
    // HF16-01：缺目标级证明先 501 upgrade_required 零写入（不占 opId）。
    assertUpgradeRequired(() => applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'op-revise-no-evidence', sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: id, expectedRevision: 1,
      text: HANGZHOU_TEXT, userAuthorized: true,
    }), { owner: false }));
    assert.equal(getMemory(core.db, id)?.revision, 1);
    const auth = targetAuth(core, id, 's8');
    // 携合法证明后，旧 Adapter 形状（无 claim/evidenceRefs）与带 claim 无证据
    // 仍必须因缺证拒绝，且不消耗 operationId、不产生新版本/来源。
    for (const extra of [{}, { claim: residence('hangzhou', { relation: 'change' }) }]) {
      assert.throws(
        () => applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
          operationId: 'op-revise-no-evidence', sourceId: SRC, action: 'revise',
          scope: 'global', scopeId: '*', targetId: id, expectedRevision: 1,
          text: HANGZHOU_TEXT, userAuthorized: true, targetAuthorization: auth, ...extra,
        }), { owner: false }),
        (err: unknown) => err instanceof UmcmError
          && err.detail === 'evidence_required_for_substantive_revision'
          && /未提交/.test(err.message),
      );
      assert.equal(getMemory(core.db, id)?.revision, 1);
      assert.deepEqual(sourcesOf(core, id, 1), [{ event_id: eShanghai, role: 'direct' }]);
    }
    // 所有者对 source_required=1 同样不得沿用旧证据（有意收紧）。
    assert.throws(
      () => applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
        operationId: 'op-revise-owner-no-evidence', sourceId: SRC, action: 'revise',
        scope: 'global', scopeId: '*', targetId: id, expectedRevision: 1,
        text: HANGZHOU_TEXT, userAuthorized: false,
      }), { owner: true }),
      (err: unknown) => err instanceof UmcmError
        && err.detail === 'evidence_required_for_substantive_revision',
    );
    // 同 operationId 补齐合法证据后成功（失败未占幂等账本）。
    const ok = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'op-revise-no-evidence', sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: id, expectedRevision: 1, text: HANGZHOU_TEXT,
      evidenceRefs: [{ eventId: eHangzhou, quote: HANGZHOU_USER, role: 'correction' }],
      claim: residence('hangzhou', { relation: 'correction', relatedMemoryId: id, relatedRevision: 1 }),
      restoreEpoch: core.store.restoreEpoch(), userAuthorized: true, targetAuthorization: auth,
    }), { owner: false });
    assert.equal(ok.revision, 2);
    assert.deepEqual(sourcesOf(core, id, 2), [{ event_id: eHangzhou, role: 'correction' }]);
  } finally { core.close(); removeRoot(root); }
});

test('HF8-01 元数据修改继承证据/声明；实质变化无 claim 诚实未声明', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [eShanghai, eHangzhou] = seed(core, [
      { key: 's1', text: '我住在上海，工作室也在上海。', occurredAtMs: 1000 },
      { key: 's8', text: HANGZHOU_USER, occurredAtMs: 2000 },
      { key: 's9', text: '请把我住在上海这条置顶。', occurredAtMs: 3000 },
    ]) as [number, number];
    const id = createShanghai(core, eShanghai);
    const metaReq = {
      operationId: 'op-meta', sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*',
      targetId: id, expectedRevision: 1, pinned: true, keywords: ['上海', '工作室'],
      userAuthorized: true,
    };
    // HF16-01：metadata-only 受保护 revise 缺证明同样 501 零写入。
    assertUpgradeRequired(() => applyMemoryUpdate(core.db, core.store,
      parseMemoryUpdateRequest(metaReq), { owner: false }));
    assert.equal(getMemory(core.db, id)?.revision, 1);
    const meta = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      ...metaReq, targetAuthorization: targetAuth(core, id, 's9'),
    }), { owner: false });
    assert.equal(meta.revision, 2);
    assert.deepEqual(sourcesOf(core, id, 2), [{ event_id: eShanghai, role: 'direct' }]);
    assert.deepEqual(groupMembersOf(core, id, 2), [{ event_id: eShanghai, role: 'direct' }]);
    assert.equal(versionState(core.db, id, 2)?.evidenceEventId, eShanghai);
    const metaClaim = factClaimOf(core.db, id, 2);
    assert.equal(metaClaim.state === 'declared' ? metaClaim.claim.objectKey : null, 'shanghai');

    // 实质变化带新证据但无新 claim：新版 legacy_undeclared，不沿用旧 objectKey。
    const changeReq = {
      operationId: 'op-change-no-claim', sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*',
      targetId: id, expectedRevision: 2, text: HANGZHOU_TEXT,
      evidenceRefs: [{ eventId: eHangzhou, quote: HANGZHOU_USER, role: 'direct' }],
      restoreEpoch: core.store.restoreEpoch(), userAuthorized: true,
    };
    assertUpgradeRequired(() => applyMemoryUpdate(core.db, core.store,
      parseMemoryUpdateRequest(changeReq), { owner: false }));
    assert.equal(getMemory(core.db, id)?.revision, 2);
    const changed = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      ...changeReq, targetAuthorization: targetAuth(core, id, 's8'),
    }), { owner: false });
    assert.equal(changed.revision, 3);
    assert.equal(factClaimOf(core.db, id, 3).state, 'legacy_undeclared');
    assert.deepEqual(sourcesOf(core, id, 3), [{ event_id: eHangzhou, role: 'direct' }]);
    assert.equal(versionState(core.db, id, 3)?.evidenceEventId, eHangzhou);
  } finally { core.close(); removeRoot(root); }
});

test('HF8-01 所有者无来源控制保留原边界不造 direct；旧精确重放不受新规则破坏', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seed(core, [{ key: 's1', text: '任意真人消息', occurredAtMs: 1000 }]);
    const created = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'op-owner-create', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
      subjectKey: 'owner_note', kind: 'fact', text: '所有者手工事实甲', userAuthorized: false,
    }), { owner: true });
    const id = created.memoryId as string;
    assert.equal(getMemory(core.db, id)?.source_required, 0);
    const req = {
      operationId: 'op-owner-revise', sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*',
      targetId: id, expectedRevision: 1, text: '所有者手工事实乙', userAuthorized: false,
    };
    const revised = applyMemoryUpdate(core.db, core.store,
      parseMemoryUpdateRequest(req), { owner: true });
    assert.equal(revised.revision, 2);
    assert.deepEqual(sourcesOf(core, id, 2), [], '不继承、不造 direct');
    assert.equal(versionState(core.db, id, 2)?.evidenceEventId, null);
    assert.equal(linkEvidenceOf(core, id, 1, 2), null);
    assert.equal(getMemory(core.db, id)?.source_required, 0, '不静默改变无来源资格');
    // 非所有者同类修订：缺目标级证明先 501 upgrade_required（HF16-01 有意降级）；
    assertUpgradeRequired(() => applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'op-nonowner-revise', sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*',
      targetId: id, expectedRevision: 2, text: '所有者手工事实丙', userAuthorized: true,
    }), { owner: false }));
    assert.equal(getMemory(core.db, id)?.revision, 2);
    // 携合法证明后仍因无证据实质修订被拒（原业务断言保留）。
    assert.throws(
      () => applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
        operationId: 'op-nonowner-revise', sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*',
        targetId: id, expectedRevision: 2, text: '所有者手工事实丙', userAuthorized: true,
        targetAuthorization: targetAuth(core, id, 's1'),
      }), { owner: false }),
      (err: unknown) => err instanceof UmcmError
        && err.detail === 'evidence_required_for_substantive_revision',
    );
    // 旧精确已提交 operationId 重放（即使以非所有者身份重提同一请求）
    // 由账本先行裁决，不受新写入规则破坏、不重复写。
    const replay = applyMemoryUpdate(core.db, core.store,
      parseMemoryUpdateRequest({ ...req, userAuthorized: true }), { owner: false });
    assert.equal(replay.replayed, true);
    assert.equal(replay.revision, 2);
    assert.equal(getMemory(core.db, id)?.revision, 2);
  } finally { core.close(); removeRoot(root); }
});

test('HF8-01 显式 revise 精确结清协作候选，不误关相似/其他槽候选', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: '我倾向于独自完成工作。', occurredAtMs: 1000 },
      { key: 'k2', text: '最近三个项目我都主动找伙伴合作，感觉协作效果更好，以后也想多合作。', occurredAtMs: 2000 },
      { key: 'k3', text: '请记住：以后也想多和伙伴合作完成工作。', occurredAtMs: 3000 },
    ]) as [number, number, number];
    const created = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'op-create-work', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
      subjectKey: 'work_style', kind: 'preference', text: '林小岚倾向于独自完成工作。',
      evidenceRefs: [{ eventId: e1, quote: '我倾向于独自完成工作。', role: 'direct' }],
      claim: {
        entityKey: 'lin_xiaolan', aspectKey: 'work_style_preference', objectKey: 'solo',
        qualifierKey: null, stance: 'affirm', temporal: 'current',
      },
      restoreEpoch: core.store.restoreEpoch(), userAuthorized: true,
    }), { owner: false });
    const id = created.memoryId as string;
    const collabClaim = (objectKey: string, extra: Record<string, unknown> = {}) => ({
      entityKey: 'lin_xiaolan', aspectKey: 'work_style_preference', objectKey,
      qualifierKey: null, stance: 'affirm', temporal: 'current',
      relation: 'change', relatedMemoryId: id, relatedRevision: 1, ...extra,
    });
    // 未经明确授权的协作 create 形成待确认候选，不构造第二条 active。
    const cand1 = manage(core, 'b-cand1', [{
      opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*',
      subjectKey: 'work_style_collab', text: '林小岚倾向于与伙伴合作完成工作，以后也想多合作。',
      reason: 'changed', evidenceRefs: [{ eventId: e2, quote: '最近三个项目我都主动找伙伴合作', role: 'direct' }],
    }]);
    assert.equal(cand1.results[0]?.outcome, 'review', JSON.stringify(cand1));
    const pending1 = cand1.results[0]?.memoryId as string;
    // 同正文但不同时间区间候选（不同主张）不得被误关。
    const cand2 = manage(core, 'b-cand2', [{
      opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*',
      subjectKey: 'work_style_collab_since', text: '林小岚倾向于与伙伴合作完成工作，以后也想多合作。',
      validFromMs: 1000,
      reason: 'qualified', evidenceRefs: [{ eventId: e2, quote: '最近三个项目我都主动找伙伴合作', role: 'direct' }],
    }]);
    assert.equal(cand2.results[0]?.outcome, 'review', JSON.stringify(cand2));
    const pending2 = cand2.results[0]?.memoryId as string;
    assert.notEqual(pending1, pending2);
    assert.equal(core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM memories WHERE status='active'")?.n, 1, '无第二条 active');

    // 正式当轮授权后同身份 revise（新证据+新 claim+目标级证明）精确结清 cand1。
    const reviseReq = {
      operationId: 'op-revise-work', sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*',
      targetId: id, expectedRevision: 1,
      text: '林小岚倾向于与伙伴合作完成工作，以后也想多合作。',
      evidenceRefs: [{ eventId: e3, quote: '请记住：以后也想多和伙伴合作完成工作。', role: 'direct' }],
      claim: collabClaim('collaborative'),
      restoreEpoch: core.store.restoreEpoch(), userAuthorized: true,
    };
    // HF16-01：缺证明 501 零写入，候选不得被误结清。
    assertUpgradeRequired(() => applyMemoryUpdate(core.db, core.store,
      parseMemoryUpdateRequest(reviseReq), { owner: false }));
    assert.equal(getMemory(core.db, id)?.revision, 1);
    assert.equal(getMemory(core.db, pending1)?.status, 'review');
    const revised = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      ...reviseReq, targetAuthorization: targetAuth(core, id, 'k3'),
    }), { owner: false });
    assert.equal(revised.revision, 2);
    assert.deepEqual(sourcesOf(core, id, 2), [{ event_id: e3, role: 'direct' }]);
    assert.equal(getMemory(core.db, pending1)?.status, 'superseded', '精确候选结清');
    assert.match(versionState(core.db, pending1, 1)?.note ?? '',
      /pending_resolved:explicit_revise/);
    assert.match(versionState(core.db, pending1, 1)?.note ?? '',
      /resolved_by:memory_update/);
    assert.equal(getMemory(core.db, pending2)?.status, 'review', '不同区间候选不误关');
    assert.equal(core.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM memories WHERE status='active'")?.n, 1);
  } finally { core.close(); removeRoot(root); }
});

test('HF8-02 Observation 首次 applied/noop 非 replayed，精确重放 replayed 且 hash 不变', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我每周跑步三次', occurredAtMs: 1000 },
      { key: 'k2', text: '我饮食偏清淡少油', occurredAtMs: 2000 },
    ]) as [number, number];
    const mk = (subject: string, text: string, eventId: number, quote: string) => {
      const r = manage(core, `b-${subject}`, [{
        opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
        subjectKey: subject, text, reason: 'seed',
        evidenceRefs: [{ eventId, quote, role: 'direct' }],
      }]);
      assert.equal(r.results[0]?.outcome, 'applied', JSON.stringify(r));
      return r.results[0]?.memoryId as string;
    };
    const m1 = mk('exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
    const m2 = mk('diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
    const input = {
      scope: 'global' as const, scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
      granularity: 'aspect' as const, kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
      keywords: ['健康'], requiredAspects: ['exercise', 'diet'],
      sources: [
        { memoryId: m1, revision: 1, role: 'support' as const, required: true, aspects: ['exercise'],
          claim: { objectKey: 'regular_exercise', qualifierKey: null, aspectKey: 'exercise', stance: 'affirm' as const } },
        { memoryId: m2, revision: 1, role: 'support' as const, required: true, aspects: ['diet'],
          claim: { objectKey: 'light_diet', qualifierKey: null, aspectKey: 'diet', stance: 'affirm' as const } },
      ],
      evidenceRefs: [
        { eventId: e1, quote: '我每周跑步三次', role: 'direct' as const },
        { eventId: e2, quote: '我饮食偏清淡少油', role: 'direct' as const },
      ],
      reason: 'hf8', sourceId: SRC, operationId: 'op-obs-first',
      restoreEpoch: core.store.restoreEpoch(),
    };
    const now = Date.now();
    const first = submitObservation(core.db, core.store, input, now);
    assert.equal(first.outcome, 'applied', JSON.stringify(first));
    assert.equal(first.replayed, false, '首次 submit 不得 replayed=true');
    assert.equal(first.committed, true);
    assert.equal(first.eligible, true, 'HF7 实时资格保留');
    assert.equal(first.historicalState, 'active');
    assert.ok(first.support !== undefined && first.support !== null, 'support 完整保留');
    const hash = core.db.get<{ request_sha256: string }>(
      'SELECT request_sha256 FROM mutations WHERE source_id=? AND operation_id=?',
      SRC, 'op-obs-first')?.request_sha256;
    assert.ok(hash);
    const revisionCount = () => core.db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM memory_revisions WHERE memory_id=?', first.memoryId as string)?.n;

    const replay = submitObservation(core.db, core.store, input, now + 1000);
    assert.equal(replay.outcome, 'replayed');
    assert.equal(replay.replayed, true);
    assert.equal(replay.eligible, true);
    assert.equal(revisionCount(), 1, '重放不新增版本');
    assert.equal(core.db.get<{ request_sha256: string }>(
      'SELECT request_sha256 FROM mutations WHERE source_id=? AND operation_id=?',
      SRC, 'op-obs-first')?.request_sha256, hash, '旧 receipt/hash 不变');

    // 新 operationId 同内容真实 noop：outcome=noop 且非 replayed。
    const noop = submitObservation(core.db, core.store,
      { ...input, operationId: 'op-obs-again' }, now + 2000);
    assert.equal(noop.outcome, 'noop', JSON.stringify(noop));
    assert.equal(noop.replayed, false);
    assert.equal(noop.committed, true);
    assert.equal(revisionCount(), 1, 'noop 不新增版本');
  } finally { core.close(); removeRoot(root); }
});
