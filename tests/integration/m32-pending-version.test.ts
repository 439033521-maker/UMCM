// S5-M3.2 阶段A：待确认版本一致性专项（R01–R06 / Q02 清单）。
// 核心反例：A「用户住在上海」rev1 → B「用户现居上海」同义待确认（关联 A#1）
// → A 真实变化「用户住在杭州」rev2 → B append_evidence。
// 修复前（m31orig）：上海证据误入杭州 rev2，杭州独立证据 1→2（见 evidence 日志）。
// 修复后：上海证据只进上海历史版 rev1，杭州 rev2 独立证据不变。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import {
  openCore, removeRoot, tempRoot, envelope, batch, type Core,
} from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import {
  commitCandidates, getMemory, listPendingConfirmations, confirmPending,
  getPendingDecision, applyMemoryUpdate,
} from '../../src/core/memory';
import {
  appendEvidenceToVersion,
  diagnosePendingVersionConsistency, previewPendingVersionRepair, repairPendingVersionConsistency,
} from '../../src/core/evidence-append';
import { recordVersionLink } from '../../src/core/lineage';
import { evidenceSummary } from '../../src/core/evidence-identity';
import { versionState } from '../../src/core/version-state';
import type { MemoryCandidate } from '../../src/contracts/memory';
import { createBackup, restoreBackup } from '../../src/runtime/backup';

const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const DAY = 86400000;
const T0 = NOW - 90 * DAY;
const SRC = 'm32a-src';
const CONV = 'conv-m32a';

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-m32a-'));
  c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try { fn(c); } finally { c.close(); removeRoot(c.root); }
}

function seed(c: Core, events: { key: string; text: string; occurredAtMs?: number }[]): number[] {
  const r = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, events.map((e) =>
    envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: 'human', occurredAtMs: e.occurredAtMs ?? T0 }),
  ))));
  return r.committed.map((x) => x.eventId as number);
}

function cand(over: Partial<MemoryCandidate> & { subjectKey: string; text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
    keywords: [], evidence: 'explicit', reason: 'm32a-test', ...over,
  } as MemoryCandidate;
}

function commit(c: Core, candidates: MemoryCandidate[], allowed: number[], nowMs = NOW) {
  return commitCandidates(c.db, c.store, candidates, { allowedEventIds: new Set(allowed), nowMs });
}

function count(c: Core, sql: string, ...params: (string | number)[]): number {
  return (c.db.get<{ n: number }>(sql, ...params)?.n) ?? 0;
}

function sourcesOf(c: Core, memoryId: string, revision: number): number[] {
  return c.db.all<{ event_id: number }>(
    'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id ASC',
    memoryId, revision,
  ).map((r) => r.event_id);
}

/** A 上海 rev1 + B 现居上海同义待确认（固定关联 A#1）。 */
function shanghaiPending(c: Core, extra: { key: string; text: string; occurredAtMs?: number }[] = []) {
  const ids = seed(c, [
    { key: 'a1', text: '我住在上海', occurredAtMs: T0 },
    { key: 'a2', text: '我现居上海', occurredAtMs: T0 + DAY },
    { key: 'a3', text: '我搬到了杭州', occurredAtMs: T0 + 60 * DAY },
    ...extra,
  ]);
  const [e1, e2, e3] = ids as [number, number, number];
  const A = commit(c, [cand({
    subjectKey: 'city', text: '用户住在上海', validFromMs: T0,
    sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
  })], ids, T0)[0]!.memoryId!;
  const syn = commit(c, [cand({
    subjectKey: 'city', text: '用户现居上海',
    sources: [{ eventId: e2, quote: '我现居上海', role: 'direct' }],
  })], ids, T0 + DAY)[0]!;
  assert.equal(syn.result, 'review');
  assert.equal(syn.relation, 'synonymous');
  return { ids, e1, e2, e3, A, B: syn.memoryId! };
}

function moveToHangzhou(c: Core, ids: number[], e3: number, nowMs = T0 + 60 * DAY) {
  const changed = commit(c, [cand({
    subjectKey: 'city', text: '用户住在杭州', validFromMs: T0 + 60 * DAY,
    sources: [{ eventId: e3, quote: '我搬到了杭州', role: 'direct' }],
  })], ids, nowMs)[0]!;
  assert.equal(changed.result, 'revised');
  assert.equal(changed.revision, 2);
  return changed;
}

test('M32A-R01/R02 主反例：目标真实变化后上海证据只进历史版，杭州独立证据不变', () => {
  withCore((c) => {
    const { ids, e1, e2, e3, A, B } = shanghaiPending(c);
    moveToHangzhou(c, ids, e3);
    assert.equal(evidenceSummary(c.db, A, 1).independent, 1);
    assert.equal(evidenceSummary(c.db, A, 2).independent, 1);

    const pending = listPendingConfirmations(c.db, {});
    assert.equal(pending.length, 1);
    const p = pending[0]!;
    assert.equal(p.associationStatus, 'associated');
    assert.equal(p.targetRevision, 1, '原始关联版本固定为 1');
    assert.equal(p.originalRelated?.revision, 1);
    assert.equal(p.originalRelated?.text, '用户住在上海');
    assert.equal(p.originalRelated?.factStatus, 'superseded');
    assert.equal(p.currentRelated?.revision, 2);
    assert.equal(p.currentRelated?.text, '用户住在杭州');
    assert.equal(p.related?.revision, 1, 'related 兼容字段指向原始版而非当前版');
    assert.equal(p.targetChanged, true);
    assert.ok(p.changeReasons.includes('revision_advanced'));
    assert.equal(p.directlyExecutable, true);
    assert.deepEqual(p.executableDecisions.sort(), ['append_evidence', 'dismiss']);
    const evalOf = (d: string) => p.decisionEvaluations.find((e) => e.decision === d)!;
    assert.equal(evalOf('append_evidence').appendMode, 'historical');
    assert.equal(evalOf('append_evidence').appendRevision, 1);
    assert.equal(evalOf('apply_as_revision').executable, false);
    assert.match(evalOf('apply_as_revision').reason ?? '', /target_changed/);
    assert.equal(evalOf('activate_independent').executable, false);

    const confirmed = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(confirmed.outcome, 'executed');
    assert.equal(confirmed.appendMode, 'historical');
    assert.equal(confirmed.relatedRevision, 1);
    assert.equal(confirmed.currentRevision, 2);
    assert.equal(confirmed.independentEvidence, 2, '上海历史版独立证据 1→2');
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2]);
    assert.deepEqual(sourcesOf(c, A, 2), [e3], '上海证据绝不进杭州版');
    assert.equal(evidenceSummary(c.db, A, 2).independent, 1, '杭州独立证据不变');
    assert.equal(getMemory(c.db, A)?.text, '用户住在杭州');
    assert.equal(getMemory(c.db, A)?.revision, 2);
    assert.equal(count(c, "SELECT COUNT(*) n FROM provenance_edges WHERE from_id=? AND to_kind='event'", `${A}#1`), 2);
    assert.equal(count(c, "SELECT COUNT(*) n FROM provenance_edges WHERE from_id=? AND to_kind='event'", `${A}#2`), 1);
    assert.equal(listPendingConfirmations(c.db, {}).length, 0);

    const record = getPendingDecision(c.db, B)!;
    assert.equal(record.decision, 'append_evidence');
    assert.equal(record.targetRef?.revision, 1);
    assert.equal(record.resultRef?.revision, 1);
    assert.equal(record.appendMode, 'historical');
    // 同决定重试幂等；不同决定第二次不得假 alreadyProcessed。
    const retry = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW + 1000 });
    assert.equal(retry.alreadyProcessed, true);
    assert.equal(retry.outcome, 'already_processed');
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2], '重试不重复追加');
    assert.throws(
      () => confirmPending(c.db, c.store, { memoryId: B, decision: 'dismiss', nowMs: NOW + 2000 }),
      /已按决定 append_evidence 处理，不能再执行 dismiss/,
    );
  });
});

test('M32A 目标未变：append 进当前版，列表原始=当前，决定可查', () => {
  withCore((c) => {
    const { e1, e2, A, B } = shanghaiPending(c);
    const p = listPendingConfirmations(c.db, {})[0]!;
    assert.equal(p.targetChanged, false);
    assert.equal(p.originalRelated?.revision, 1);
    assert.equal(p.currentRelated?.revision, 1);
    assert.equal(p.decisionEvaluations.find((e) => e.decision === 'append_evidence')?.appendMode, 'current');
    const confirmed = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(confirmed.appendMode, 'current');
    assert.equal(confirmed.independentEvidence, 2);
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2]);
    assert.equal(getPendingDecision(c.db, B)?.decision, 'append_evidence');
  });
});

test('M32A 纠正：原始版 erroneous 时 append/apply 阻断保留待确认，dismiss 只终止关系', () => {
  withCore((c) => {
    const { ids, e3, A, B } = shanghaiPending(c, [
      { key: 'fix', text: '纠正一下，我住在苏州不是上海', occurredAtMs: T0 + 2 * DAY },
    ]);
    const eFix = ids[3]!;
    void e3;
    const corrected = commit(c, [cand({
      subjectKey: 'city', text: '用户住在苏州', validFromMs: T0,
      sources: [{ eventId: eFix, quote: '纠正一下，我住在苏州不是上海', role: 'correction' }],
    })], ids, T0 + 2 * DAY)[0]!;
    assert.equal(corrected.result, 'revised');
    assert.equal(versionState(c.db, A, 1)?.factStatus, 'erroneous');

    const blocked = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(blocked.outcome, 'blocked');
    assert.match(blocked.reason ?? '', /original_version_erroneous/);
    assert.equal(blocked.alreadyProcessed, false);
    assert.equal(listPendingConfirmations(c.db, {}).length, 1, '阻断后保留待确认');
    assert.deepEqual(sourcesOf(c, A, 2), [eFix], '上海证据不进苏州版');
    const blockedApply = confirmPending(c.db, c.store, { memoryId: B, decision: 'apply_as_revision', nowMs: NOW });
    assert.equal(blockedApply.outcome, 'blocked');
    assert.equal(getMemory(c.db, A)?.text, '用户住在苏州');

    const dismissed = confirmPending(c.db, c.store, { memoryId: B, decision: 'dismiss', nowMs: NOW + 1000 });
    assert.equal(dismissed.outcome, 'executed');
    assert.equal(getMemory(c.db, A)?.text, '用户住在苏州', 'dismiss 不影响目标事实');
    assert.equal(getMemory(c.db, A)?.revision, 2);
    assert.equal(getPendingDecision(c.db, B)?.decision, 'dismiss');
    assert.throws(
      () => confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW + 2000 }),
      /已按决定 dismiss 处理/,
    );
  });
});

test('M32A 多次变化：上海→杭州→北京，证据仍只进 rev1', () => {
  withCore((c) => {
    const { ids, e1, e2, e3, A, B } = shanghaiPending(c, [
      { key: 'bj', text: '我搬到了北京', occurredAtMs: T0 + 80 * DAY },
    ]);
    moveToHangzhou(c, ids, e3);
    const eBj = ids[3]!;
    const changed2 = commit(c, [cand({
      subjectKey: 'city', text: '用户住在北京', validFromMs: T0 + 80 * DAY,
      sources: [{ eventId: eBj, quote: '我搬到了北京', role: 'direct' }],
    })], ids, T0 + 80 * DAY)[0]!;
    assert.equal(changed2.revision, 3);
    const p = listPendingConfirmations(c.db, {})[0]!;
    assert.equal(p.targetRevision, 1);
    assert.equal(p.currentRelated?.revision, 3);
    const confirmed = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(confirmed.appendMode, 'historical');
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2]);
    assert.deepEqual(sourcesOf(c, A, 2), [e3]);
    assert.deepEqual(sourcesOf(c, A, 3), [eBj]);
    assert.equal(evidenceSummary(c.db, A, 3).independent, 1);
    assert.equal(getMemory(c.db, A)?.text, '用户住在北京');
  });
});

test('M32A 晚于变化：待确认事实严格晚于当前事实时 apply 按复核演进；证据晚于原区间时 append 阻断', () => {
  withCore((c) => {
    const ids = seed(c, [
      { key: 'a1', text: '我住在上海', occurredAtMs: T0 },
      { key: 'a2', text: '我现居上海', occurredAtMs: T0 + 70 * DAY },
      { key: 'a3', text: '我搬到了杭州', occurredAtMs: T0 + 60 * DAY },
    ]);
    const [e1, e2, e3] = ids as [number, number, number];
    // 目标为 user_confirmed：自动候选不得直接演进，晚于现行的事实先落待确认。
    const created = applyMemoryUpdate(c.db, c.store, {
      operationId: 'm32a-later-create', sourceId: SRC, action: 'create',
      scope: 'global', scopeId: '*', subjectKey: 'city', kind: 'fact',
      text: '用户住在上海', validFromMs: T0,
      evidenceRefs: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
      userAuthorized: true,
    }, { owner: true, nowMs: T0 });
    const A = created.memoryId!;
    // 待确认事实区间晚于后来杭州的生效时间（搬回上海），但创建时目标仍是上海 rev1。
    const pendingOut = commit(c, [cand({
      subjectKey: 'city', text: '用户现居上海', validFromMs: T0 + 70 * DAY,
      sources: [{ eventId: e2, quote: '我现居上海', role: 'direct' }],
    })], ids, T0 + 70 * DAY)[0]!;
    assert.equal(pendingOut.result, 'review');
    const B = pendingOut.memoryId!;
    applyMemoryUpdate(c.db, c.store, {
      operationId: 'm32a-later-revise', sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: A, expectedRevision: 1,
      text: '用户住在杭州', validFromMs: T0 + 60 * DAY,
      evidenceRefs: [{ eventId: e3, quote: '我搬到了杭州', role: 'direct' }],
      userAuthorized: true,
    }, { owner: true, nowMs: T0 + 71 * DAY });
    assert.equal(getMemory(c.db, A)?.revision, 2);
    const blockedAppend = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(blockedAppend.outcome, 'blocked');
    assert.match(blockedAppend.reason ?? '', /pending_fact_after_target_change/);
    assert.deepEqual(sourcesOf(c, A, 2), [e3]);
    const applied = confirmPending(c.db, c.store, { memoryId: B, decision: 'apply_as_revision', nowMs: NOW });
    assert.equal(applied.outcome, 'executed');
    assert.equal(applied.relatedRevision, 3);
    assert.equal(getMemory(c.db, A)?.text, '用户现居上海');
    assert.equal(versionState(c.db, A, 2)?.factStatus, 'superseded');
  });
  withCore((c) => {
    // 证据发生在杭州生效之后、无事实区间：可能是搬回，append 历史路径阻断待重新评审。
    const ids = seed(c, [
      { key: 'a1', text: '我住在上海', occurredAtMs: T0 },
      { key: 'a2', text: '我现居上海', occurredAtMs: T0 + 70 * DAY },
      { key: 'a3', text: '我搬到了杭州', occurredAtMs: T0 + 60 * DAY },
    ]);
    const [e1, e2, e3] = ids as [number, number, number];
    const A = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海', validFromMs: T0,
      sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
    })], ids, T0)[0]!.memoryId!;
    const B = commit(c, [cand({
      subjectKey: 'city', text: '用户现居上海',
      sources: [{ eventId: e2, quote: '我现居上海', role: 'direct' }],
    })], ids, T0 + 70 * DAY)[0]!.memoryId!;
    moveToHangzhou(c, ids, e3, T0 + 71 * DAY);
    const blocked = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(blocked.outcome, 'blocked');
    assert.match(blocked.reason ?? '', /evidence_after_original_interval/);
    assert.deepEqual(sourcesOf(c, A, 1), [e1]);
    assert.deepEqual(sourcesOf(c, A, 2), [e3]);
    assert.equal(listPendingConfirmations(c.db, {}).length, 1);
  });
});

test('M32A 目标删除/遗忘：关联丢失明确状态，不按 subject_key 重绑', () => {
  withCore((c) => {
    const { A, B } = shanghaiPending(c);
    applyMemoryUpdate(c.db, c.store, {
      operationId: 'm32a-forget-a', sourceId: SRC, action: 'forget',
      scope: 'global', scopeId: '*', targetId: A, expectedRevision: 1, userAuthorized: true,
    }, { owner: true, nowMs: NOW });
    assert.equal(getMemory(c.db, A), undefined);
    const p = listPendingConfirmations(c.db, {})[0]!;
    assert.equal(p.associationStatus, 'lost');
    assert.equal(p.related, null);
    assert.equal(p.recordedTarget?.memoryId, A);
    assert.equal(p.recordedTarget?.revision, 1);
    assert.equal(p.directlyExecutable, false);
    assert.deepEqual(p.executableDecisions, ['dismiss']);
    for (const decision of ['append_evidence', 'activate_independent', 'apply_as_revision'] as const) {
      const r = confirmPending(c.db, c.store, { memoryId: B, decision, nowMs: NOW });
      assert.equal(r.outcome, 'blocked', decision);
      assert.equal(r.reason, 'association_lost', decision);
    }
    assert.equal(listPendingConfirmations(c.db, {}).length, 1, '阻断不算已处理');
    const dismissed = confirmPending(c.db, c.store, { memoryId: B, decision: 'dismiss', nowMs: NOW + 1000 });
    assert.equal(dismissed.outcome, 'executed');
  });
});

test('M32A 证据撤销与遗忘控制抑制：append/activate/apply 阻断，证据不落入目标', () => {
  withCore((c) => {
    const { e1, e2, A, B } = shanghaiPending(c);
    c.db.run("UPDATE events SET extract_error='forget_control:test-control' WHERE id=?", e2);
    const blocked = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(blocked.outcome, 'blocked');
    assert.match(blocked.reason ?? '', /evidence_revoked/);
    assert.deepEqual(sourcesOf(c, A, 1), [e1]);
    assert.equal(listPendingConfirmations(c.db, {}).length, 1);
  });
  withCore((c) => {
    const { e1, A, B } = shanghaiPending(c);
    c.db.run(
      `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state)
       VALUES('m32a-ctl','global','*','city','[]',999,?,?,'blocked')`,
      NOW, NOW,
    );
    const blocked = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(blocked.outcome, 'blocked');
    assert.match(blocked.reason ?? '', /control_blocked|pending_suppressed|evidence_suppressed/);
    assert.deepEqual(sourcesOf(c, A, 1), [e1]);
  });
});

test('M32A apply_as_revision：未变演进新版本；变化后补充待确认不覆盖当前', () => {
  withCore((c) => {
    const ids = seed(c, [
      { key: 'a1', text: '我住在上海', occurredAtMs: T0 },
      { key: 'a2', text: '我住在上海浦东新区', occurredAtMs: T0 + DAY },
      { key: 'a3', text: '我搬到了杭州', occurredAtMs: T0 + 60 * DAY },
    ]);
    const [e1, e2, e3] = ids as [number, number, number];
    const A = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海', validFromMs: T0,
      sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
    })], ids, T0)[0]!.memoryId!;
    const B = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海浦东新区',
      sources: [{ eventId: e2, quote: '我住在上海浦东新区', role: 'direct' }],
    })], ids, T0 + DAY)[0]!.memoryId!;
    moveToHangzhou(c, ids, e3);
    const blocked = confirmPending(c.db, c.store, { memoryId: B, decision: 'apply_as_revision', nowMs: NOW });
    assert.equal(blocked.outcome, 'blocked');
    assert.match(blocked.reason ?? '', /target_changed_requires_rereview/);
    assert.equal(getMemory(c.db, A)?.text, '用户住在杭州', '历史补充不覆盖当前');
    assert.equal(getMemory(c.db, A)?.revision, 2);
    assert.equal(listPendingConfirmations(c.db, {}).length, 1);
    confirmPending(c.db, c.store, { memoryId: B, decision: 'dismiss', nowMs: NOW + 1000 });
    assert.equal(getPendingDecision(c.db, B)?.decision, 'dismiss');
  });
  withCore((c) => {
    const ids = seed(c, [
      { key: 'a1', text: '我住在上海', occurredAtMs: T0 },
      { key: 'a2', text: '我住在上海浦东新区', occurredAtMs: T0 + DAY },
    ]);
    const [e1, e2] = ids as [number, number];
    const A = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海', validFromMs: T0,
      sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
    })], ids, T0)[0]!.memoryId!;
    const B = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海浦东新区',
      sources: [{ eventId: e2, quote: '我住在上海浦东新区', role: 'direct' }],
    })], ids, T0 + DAY)[0]!.memoryId!;
    const applied = confirmPending(c.db, c.store, { memoryId: B, decision: 'apply_as_revision', nowMs: NOW });
    assert.equal(applied.outcome, 'executed');
    assert.equal(applied.relatedRevision, 2);
    assert.equal(getMemory(c.db, A)?.text, '用户住在上海浦东新区');
    assert.equal(versionState(c.db, A, 1)?.factStatus, 'superseded');
    assert.equal(count(c, "SELECT COUNT(*) n FROM memory_version_links WHERE from_memory_id=? AND from_revision=1 AND to_revision=2 AND link_kind='fact_change'", A), 1);
    assert.throws(
      () => confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW + 1000 }),
      /已按决定 apply_as_revision 处理/,
    );
  });
});

test('M32A activate_independent：无关联独立事实不丢；变化后等价历史事实不复活', () => {
  withCore((c) => {
    const [e1] = seed(c, [{ key: 't1', text: '我喜欢手冲咖啡', occurredAtMs: T0 }]);
    const B = commit(c, [cand({
      subjectKey: 'drink', text: '用户喜欢手冲咖啡', evidence: 'tentative',
      sources: [{ eventId: e1!, quote: '我喜欢手冲咖啡', role: 'direct' }],
    })], [e1!], T0)[0]!.memoryId!;
    const p = listPendingConfirmations(c.db, {})[0]!;
    assert.equal(p.associationStatus, 'none');
    assert.ok(p.executableDecisions.includes('activate_independent'));
    const blockedAppend = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(blockedAppend.outcome, 'blocked');
    assert.equal(blockedAppend.reason, 'association_none');
    const activated = confirmPending(c.db, c.store, { memoryId: B, decision: 'activate_independent', nowMs: NOW });
    assert.equal(activated.outcome, 'executed');
    assert.equal(getMemory(c.db, B)?.status, 'active');
    assert.equal(getPendingDecision(c.db, B)?.decision, 'activate_independent');
    const retry = confirmPending(c.db, c.store, { memoryId: B, decision: 'activate_independent', nowMs: NOW + 1000 });
    assert.equal(retry.alreadyProcessed, true);
  });
  withCore((c) => {
    // 跨主体完全相同待确认；目标 city 上海→杭州后独立激活会复活历史事实，阻断；
    // append 历史版仍合法。
    const ids = seed(c, [
      { key: 'a1', text: '我住在上海', occurredAtMs: T0 },
      { key: 'a2', text: '我住在上海', occurredAtMs: T0 + DAY },
      { key: 'a3', text: '我搬到了杭州', occurredAtMs: T0 + 60 * DAY },
    ]);
    const [e1, e2, e3] = ids as [number, number, number];
    const A = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海', validFromMs: T0,
      sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
    })], ids, T0)[0]!.memoryId!;
    const B = commit(c, [cand({
      subjectKey: 'residence', text: '用户住在上海',
      sources: [{ eventId: e2, quote: '我住在上海', role: 'direct' }],
    })], ids, T0 + DAY)[0]!.memoryId!;
    moveToHangzhou(c, ids, e3);
    const blocked = confirmPending(c.db, c.store, { memoryId: B, decision: 'activate_independent', nowMs: NOW });
    assert.equal(blocked.outcome, 'blocked');
    assert.match(blocked.reason ?? '', /equivalent_to_historical_original/);
    assert.equal(getMemory(c.db, B)?.status, 'review');
    const appended = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(appended.appendMode, 'historical');
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2]);
    assert.deepEqual(sourcesOf(c, A, 2), [e3]);
  });
});

test('M32A 重复候选在目标变化后不改绑关联；先后确认多待确认互不干扰', () => {
  withCore((c) => {
    const { ids, e1, e2, e3, A, B } = shanghaiPending(c, [
      { key: 'a4', text: '我现居上海', occurredAtMs: T0 + 2 * DAY },
      { key: 'a5', text: '我住在上海浦东新区', occurredAtMs: T0 + 3 * DAY },
    ]);
    const e4 = ids[3]!;
    const e5 = ids[4]!;
    const supplement = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海浦东新区',
      sources: [{ eventId: e5, quote: '我住在上海浦东新区', role: 'direct' }],
    })], ids, T0 + 3 * DAY)[0]!.memoryId!;
    moveToHangzhou(c, ids, e3);
    // 目标已是杭州时重复提交同义候选：证据追加到既有待确认，关联仍固定 A#1。
    const dup = commit(c, [cand({
      subjectKey: 'city', text: '用户现居上海',
      sources: [{ eventId: e4, quote: '我现居上海', role: 'direct' }],
    })], ids, T0 + 61 * DAY)[0]!;
    assert.equal(dup.memoryId, B);
    const pending = listPendingConfirmations(c.db, {});
    assert.equal(pending.length, 2);
    const pB = pending.find((p) => p.memoryId === B)!;
    assert.equal(pB.associationStatus, 'associated');
    assert.equal(pB.targetRevision, 1, '重复候选不得把关联改绑到杭州 rev2');
    assert.equal(pB.sources.length, 2);
    const confirmed = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(confirmed.appendMode, 'historical');
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2, e4]);
    assert.deepEqual(sourcesOf(c, A, 2), [e3]);
    // 另一条补充待确认随后处理：apply 阻断，dismiss 终止，不影响已确认结果。
    const blocked = confirmPending(c.db, c.store, { memoryId: supplement, decision: 'apply_as_revision', nowMs: NOW });
    assert.equal(blocked.outcome, 'blocked');
    confirmPending(c.db, c.store, { memoryId: supplement, decision: 'dismiss', nowMs: NOW + 1000 });
    assert.equal(getMemory(c.db, A)?.text, '用户住在杭州');
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2, e4]);
  });
});

test('M32A 中断事务：确认中途失败整体回滚，修复后重试成功', () => {
  withCore((c) => {
    const { ids, e1, e2, e3, A, B } = shanghaiPending(c);
    moveToHangzhou(c, ids, e3);
    c.db.exec(
      `CREATE TRIGGER m32a_interrupt BEFORE UPDATE OF status ON memories
        WHEN OLD.id='${B}' AND NEW.status='superseded'
        BEGIN SELECT RAISE(ABORT, 'm32a_interrupt'); END`,
    );
    assert.throws(
      () => confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW }),
      /m32a_interrupt/,
    );
    assert.equal(getMemory(c.db, B)?.status, 'review', '中断后待确认保持');
    assert.deepEqual(sourcesOf(c, A, 1), [e1], '中断后证据追加回滚');
    assert.deepEqual(sourcesOf(c, A, 2), [e3]);
    assert.equal(getPendingDecision(c.db, B)?.decision, null);
    c.db.exec('DROP TRIGGER m32a_interrupt');
    const confirmed = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW + 1000 });
    assert.equal(confirmed.outcome, 'executed');
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2]);
  });
});

test('M32A 重启与备份恢复：原始/当前版本与决定记录保持，恢复后确认仍走历史版', () => {
  const root = tempRoot('umcm-m32a-restart-');
  const backupDir = join(root, '..', `bk-m32a-${Date.now()}`);
  const intoDir = join(root, '..', `into-m32a-${Date.now()}`);
  let A = '';
  let B = '';
  let e1 = 0; let e2 = 0; let e3 = 0;
  try {
    const c = openCore(root);
    c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
    const s = shanghaiPending(c);
    ({ A, B, e1, e2, e3 } = s);
    moveToHangzhou(c, s.ids, e3);
    c.close();
    const reopened = openCore(root);
    const p = listPendingConfirmations(reopened.db, {})[0]!;
    assert.equal(p.originalRelated?.text, '用户住在上海');
    assert.equal(p.currentRelated?.text, '用户住在杭州');
    assert.equal(p.targetRevision, 1);
    reopened.close();

    createBackup({ dataRoot: root, outDir: backupDir });
    restoreBackup({ backupDir, intoDir, liveDataRoot: root });
    const restored = openCore(intoDir);
    try {
      const confirmed = confirmPending(restored.db, restored.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
      assert.equal(confirmed.appendMode, 'historical');
      assert.deepEqual(sourcesOf(restored, A, 1), [e1, e2]);
      assert.deepEqual(sourcesOf(restored, A, 2), [e3]);
      assert.equal(getPendingDecision(restored.db, B)?.appendMode, 'historical');
      const retry = confirmPending(restored.db, restored.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW + 1000 });
      assert.equal(retry.alreadyProcessed, true);
      assert.throws(
        () => confirmPending(restored.db, restored.store, { memoryId: B, decision: 'apply_as_revision', nowMs: NOW + 2000 }),
        /已按决定 append_evidence 处理/,
      );
    } finally {
      restored.close();
    }
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('M32A 作用域变化与目标过期：scope 不一致阻断；过期历史版可合法追加', () => {
  withCore((c) => {
    const { e1, A, B } = shanghaiPending(c);
    c.db.run("UPDATE memories SET scope='conversation', scope_id='[\"x\",\"y\"]' WHERE id=?", A);
    const blocked = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(blocked.outcome, 'blocked');
    assert.equal(blocked.reason, 'scope_mismatch');
    assert.deepEqual(sourcesOf(c, A, 1), [e1]);
    assert.equal(listPendingConfirmations(c.db, {}).length, 1);
  });
  withCore((c) => {
    const { ids, e1, e2, A, B } = shanghaiPending(c, [
      { key: 'exp', text: '我已经不住在上海了', occurredAtMs: T0 + 60 * DAY },
    ]);
    const eExp = ids[3]!;
    const expired = commit(c, [cand({
      action: 'expire', subjectKey: 'city', text: '用户住在上海',
      targetId: A, expectedRevision: 1, validToMs: T0 + 60 * DAY,
      sources: [{ eventId: eExp, quote: '我已经不住在上海了', role: 'direct' }],
    })], ids, T0 + 60 * DAY)[0]!;
    assert.equal(expired.result, 'expired');
    assert.equal(getMemory(c.db, A)?.status, 'expired');
    const confirmed = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(confirmed.outcome, 'executed');
    assert.equal(confirmed.appendMode, 'historical');
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2]);
    assert.equal(getMemory(c.db, A)?.status, 'expired', '历史追加不复活当前事实');
  });
});

test('M32A-R06 错误诊断与修复：模拟旧错误追加，预览/备份/确定性迁移/重复运行', () => {
  const root = tempRoot('umcm-m32a-diag-');
  const backupDir = join(root, '..', `bk-m32a-diag-${Date.now()}`);
  try {
    const c = openCore(root);
    c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
    const { ids, e1, e2, e3, A, B } = shanghaiPending(c);
    moveToHangzhou(c, ids, e3);
    // 模拟 M3.1 旧行为：上海证据整批追加到当前杭州 rev2 并退役待确认。
    appendEvidenceToVersion(c.db, {
      memoryId: A, revision: 2, nowMs: NOW,
      sources: [{ eventId: e2, role: 'direct', quote: '' }],
    });
    recordVersionLink(c.db, {
      from: { memoryId: B, revision: 1 }, to: { memoryId: A, revision: 2 },
      linkKind: 'duplicate_of', certainty: 'confirmed', evidenceEventId: e2,
      createdBy: 'owner_pending_confirmation', nowMs: NOW,
      note: 'pending_confirmed_same_fact_by_owner',
    });
    c.db.run("UPDATE memories SET status='superseded', auto_recall=0 WHERE id=?", B);
    c.db.run(
      "UPDATE memory_version_states SET fact_status='superseded', recognized_until_ms=?, note='pending_confirmed_same_fact' WHERE memory_id=? AND revision=1",
      NOW, B,
    );
    assert.deepEqual(sourcesOf(c, A, 2), [e2, e3]);
    assert.equal(evidenceSummary(c.db, A, 2).independent, 2, '错误状态：杭州独立证据被抬高');

    const diag = diagnosePendingVersionConsistency(c.db, { scope: 'global', scopeId: '*' });
    const wrong = diag.issues.find((i) => i.kind === 'wrong_append_evidence');
    assert.ok(wrong !== undefined, JSON.stringify(diag.issues));
    assert.equal(wrong.repairable, true);
    assert.equal(wrong.wrongRef?.revision, 2);
    assert.equal(wrong.correctRef?.revision, 1);
    assert.ok(diag.issues.some((i) => i.kind === 'lineage_independent_anomaly'));
    const preview = previewPendingVersionRepair(c.db, { scope: 'global', scopeId: '*' });
    assert.equal(preview.actions.length, 1);
    assert.deepEqual(sourcesOf(c, A, 2), [e2, e3], '预览不写库');
    assert.throws(
      () => repairPendingVersionConsistency(c.db, { scope: 'global', scopeId: '*', nowMs: NOW, confirm: false }),
      /requires_confirm/,
    );
    createBackup({ dataRoot: root, outDir: backupDir });
    const repaired = repairPendingVersionConsistency(c.db, {
      scope: 'global', scopeId: '*', nowMs: NOW + 1000, confirm: true,
    });
    assert.equal(repaired.actions.length, 1);
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2], '上海证据迁回历史版');
    assert.deepEqual(sourcesOf(c, A, 2), [e3], '杭州版只剩自身证据');
    assert.equal(evidenceSummary(c.db, A, 1).independent, 2);
    assert.equal(evidenceSummary(c.db, A, 2).independent, 1);
    assert.equal(count(c, "SELECT COUNT(*) n FROM provenance_edges WHERE from_id=? AND to_kind='event'", `${A}#2`), 1);
    assert.equal(repaired.after.issues.filter((i) => i.kind.startsWith('wrong_append')).length, 0);
    assert.equal(getPendingDecision(c.db, B)?.targetRef?.revision, 1);
    const again = repairPendingVersionConsistency(c.db, {
      scope: 'global', scopeId: '*', nowMs: NOW + 2000, confirm: true,
    });
    assert.equal(again.actions.length, 0, '修复可重复运行且幂等');
    c.close();
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
  }
});

test('M32A-R06 关联丢失可确定恢复、歧义进待审核、不可证错误追加不自动修', () => {
  withCore((c) => {
    const { ids, e1, e2, e3, A, B } = shanghaiPending(c);
    moveToHangzhou(c, ids, e3);
    // 人工删除 link 模拟关联丢失：诊断可由记录恢复，修复后确认走历史版。
    c.db.run("DELETE FROM memory_version_links WHERE from_memory_id=? AND created_by='commit_candidates_pending'", B);
    assert.equal(listPendingConfirmations(c.db, {})[0]?.associationStatus, 'lost');
    const preview = previewPendingVersionRepair(c.db, { scope: 'global', scopeId: '*' });
    assert.ok(preview.actions.some((a) => a.action === 'recreate_pending_link_from_recorded_ref'));
    repairPendingVersionConsistency(c.db, { scope: 'global', scopeId: '*', nowMs: NOW, confirm: true });
    assert.equal(listPendingConfirmations(c.db, {})[0]?.associationStatus, 'associated');
    const confirmed = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW + 1000 });
    assert.equal(confirmed.appendMode, 'historical');
    assert.deepEqual(sourcesOf(c, A, 1), [e1, e2]);
    assert.deepEqual(sourcesOf(c, A, 2), [e3]);
  });
  withCore((c) => {
    const { ids, e3, A, B } = shanghaiPending(c, [
      { key: 'other', text: '我喜欢咖啡', occurredAtMs: T0 },
    ]);
    moveToHangzhou(c, ids, e3);
    const other = commit(c, [cand({
      subjectKey: 'drink', text: '用户喜欢咖啡',
      sources: [{ eventId: ids[3]!, quote: '我喜欢咖啡', role: 'direct' }],
    })], ids, T0)[0]!.memoryId!;
    recordVersionLink(c.db, {
      from: { memoryId: B, revision: 1 }, to: { memoryId: other, revision: 1 },
      linkKind: 'duplicate_of', certainty: 'unknown',
      createdBy: 'commit_candidates_pending', nowMs: NOW,
      note: 'pending_relation:synonymous',
    });
    const p = listPendingConfirmations(c.db, {})[0]!;
    assert.equal(p.associationStatus, 'ambiguous');
    assert.equal(p.related, null);
    const diag = diagnosePendingVersionConsistency(c.db, { scope: 'global', scopeId: '*' });
    const amb = diag.issues.find((i) => i.kind === 'pending_association_ambiguous');
    assert.equal(amb?.needsReview, true);
    assert.equal(amb?.repairable, false);
    const blocked = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(blocked.outcome, 'blocked');
    assert.equal(blocked.reason, 'association_ambiguous');
    assert.deepEqual(sourcesOf(c, A, 2), [e3], '歧义时零错误追加');
    confirmPending(c.db, c.store, { memoryId: B, decision: 'dismiss', nowMs: NOW + 1000 });
  });
  withCore((c) => {
    // 错误追加但事件同时属于错误版另一证据组：不可确定证明，进待审核不自动迁移。
    const { ids, e2, e3, A, B } = shanghaiPending(c);
    moveToHangzhou(c, ids, e3);
    appendEvidenceToVersion(c.db, {
      memoryId: A, revision: 2, nowMs: NOW,
      sources: [{ eventId: e2, role: 'direct', quote: '' }],
    });
    c.db.run(
      "INSERT INTO memory_evidence_groups(memory_id,revision,group_key,created_ms,invalid_ms,invalid_reason) VALUES(?,2,'g-manual-other',?,NULL,NULL)",
      A, NOW,
    );
    c.db.run(
      "INSERT INTO memory_evidence_members(memory_id,revision,group_key,event_id,role) VALUES(?,2,'g-manual-other',?,'direct')",
      A, e2,
    );
    recordVersionLink(c.db, {
      from: { memoryId: B, revision: 1 }, to: { memoryId: A, revision: 2 },
      linkKind: 'duplicate_of', certainty: 'confirmed', evidenceEventId: e2,
      createdBy: 'owner_pending_confirmation', nowMs: NOW,
      note: 'pending_confirmed_same_fact_by_owner',
    });
    c.db.run("UPDATE memories SET status='superseded', auto_recall=0 WHERE id=?", B);
    c.db.run(
      "UPDATE memory_version_states SET fact_status='superseded', recognized_until_ms=?, note='pending_confirmed_same_fact' WHERE memory_id=? AND revision=1",
      NOW, B,
    );
    const diag = diagnosePendingVersionConsistency(c.db, { scope: 'global', scopeId: '*' });
    const suspected = diag.issues.find((i) => i.kind === 'wrong_append_suspected');
    assert.ok(suspected !== undefined, JSON.stringify(diag.issues));
    assert.equal(suspected.repairable, false);
    assert.equal(suspected.needsReview, true);
    const repaired = repairPendingVersionConsistency(c.db, {
      scope: 'global', scopeId: '*', nowMs: NOW + 1000, confirm: true,
    });
    assert.equal(repaired.actions.length, 0, '不可证不自动修');
    assert.deepEqual(sourcesOf(c, A, 2), [e2, e3], '待审核期间保持原样');
  });
});

test('M32A 冲突待确认 dismiss：只终止对应冲突，目标变化后当前事实不受影响', () => {
  withCore((c) => {
    const ids = seed(c, [
      { key: 'a1', text: '我住在上海', occurredAtMs: T0 },
      { key: 'a2', text: '我住在北京', occurredAtMs: T0 + DAY },
      { key: 'a3', text: '我搬到了杭州', occurredAtMs: T0 + 60 * DAY },
    ]);
    const [e1, e2, e3] = ids as [number, number, number];
    const A = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海', validFromMs: T0,
      sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }],
    })], ids, T0)[0]!.memoryId!;
    const B = commit(c, [cand({
      subjectKey: 'city', text: '用户住在北京',
      sources: [{ eventId: e2, quote: '我住在北京', role: 'direct' }],
    })], ids, T0 + DAY)[0]!.memoryId!;
    assert.equal(count(c, "SELECT COUNT(*) n FROM memory_conflicts WHERE status='open'"), 1);
    moveToHangzhou(c, ids, e3);
    const p = listPendingConfirmations(c.db, {})[0]!;
    assert.equal(p.targetRevision, 1, '冲突关联同样固定原始版');
    assert.equal(p.currentRelated?.text, '用户住在杭州');
    const blockedAppend = confirmPending(c.db, c.store, { memoryId: B, decision: 'append_evidence', nowMs: NOW });
    assert.equal(blockedAppend.outcome, 'blocked', '冲突事实不得 append 为等价证据');
    const dismissed = confirmPending(c.db, c.store, { memoryId: B, decision: 'dismiss', nowMs: NOW });
    assert.equal(dismissed.outcome, 'executed');
    assert.equal(count(c, "SELECT COUNT(*) n FROM memory_conflicts WHERE status='dismissed'"), 1);
    assert.equal(getMemory(c.db, A)?.text, '用户住在杭州');
    assert.deepEqual(sourcesOf(c, A, 2), [e3]);
  });
});
