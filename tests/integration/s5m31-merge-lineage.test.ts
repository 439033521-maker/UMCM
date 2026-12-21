// S5-M3.1 子任务2：归并闭环 + 来源血缘 P1（D01–D06）专项。
// 真实 commitCandidates + HTTP 所有者入口；断言最终记忆数/版本/当前与历史事实/
// 独立证据/血缘/待确认/纠正/重启/备份恢复。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import {
  openCore, removeRoot, tempRoot, envelope, batch, startTestServer, call, type Core,
} from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import {
  commitCandidates, getMemory, listPendingConfirmations, confirmPending,
  scanDuplicates, applyDuplicateGovernance, resolveCustomAlias,
} from '../../src/core/memory';
import { diagnoseEvidenceConsistency, repairEvidenceConsistency } from '../../src/core/evidence-append';
import { evidenceSummary } from '../../src/core/evidence-identity';
import { versionState } from '../../src/core/version-state';
import { applyProjectWrite } from '../../src/core/task';
import { parseProjectWriteRequest } from '../../src/contracts/task';
import type { MemoryCandidate } from '../../src/contracts/memory';
import { createBackup, restoreBackup } from '../../src/runtime/backup';

const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const DAY = 86400000;
const SRC = 'm31-src';
const CONV = 'conv-m31';

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-m31-'));
  c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try { fn(c); } finally { c.close(); removeRoot(c.root); }
}

function seed(c: Core, events: { key: string; text: string; occurredAtMs?: number }[]): number[] {
  const r = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, events.map((e) =>
    envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: 'human', occurredAtMs: e.occurredAtMs ?? NOW - DAY }),
  ))));
  return r.committed.map((x) => x.eventId as number);
}

function cand(over: Partial<MemoryCandidate> & { subjectKey: string; text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
    keywords: [], evidence: 'explicit', reason: 'm31-test', ...over,
  } as MemoryCandidate;
}

function commit(c: Core, candidates: MemoryCandidate[], allowed: number[], nowMs = NOW) {
  return commitCandidates(c.db, c.store, candidates, { allowedEventIds: new Set(allowed), nowMs });
}

function count(c: Core, sql: string, ...params: (string | number)[]): number {
  return (c.db.get<{ n: number }>(sql, ...params)?.n) ?? 0;
}

test('M31-D05 精确/规范化重复追加：血缘+身份+独立证据一致，重复追加幂等', () => {
  withCore((c) => {
    const [e1, e2] = seed(c, [
      { key: 'a1', text: '我住在上海' },
      { key: 'a2', text: '我住在上海。' },
    ]);
    const first = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] })], [e1!, e2!]);
    assert.equal(first[0]?.result, 'created');
    const id = first[0]!.memoryId!;
    // 规范化相同（标点差异）→ 追加证据而非新建
    const second = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海。', sources: [{ eventId: e2!, quote: '我住在上海。', role: 'direct' }] })], [e1!, e2!], NOW + 1000);
    assert.equal(second[0]?.result, 'appended');
    assert.equal(second[0]?.relation, 'identical');
    assert.equal(second[0]?.independentEvidence, 2);
    assert.equal(count(c, 'SELECT COUNT(*) n FROM memories'), 1, '最终记忆数=1');
    assert.equal(getMemory(c.db, id)?.revision, 1, '追加证据不制造新版本');
    assert.equal(count(c, 'SELECT COUNT(*) n FROM memory_sources WHERE memory_id=?', id), 2);
    assert.equal(count(c, "SELECT COUNT(*) n FROM provenance_edges WHERE from_kind='memory_version' AND from_id=? AND to_kind='event'", `${id}#1`), 2, '两条来源血缘边');
    assert.equal(count(c, 'SELECT COUNT(*) n FROM evidence_identity_map WHERE event_id IN (?,?)', e1!, e2!), 2, '身份落盘');
    assert.equal(evidenceSummary(c.db, id, 1).independent, 2);
    const groupsBefore = count(c, 'SELECT COUNT(*) n FROM memory_evidence_groups WHERE memory_id=?', id);
    const edgesBefore = count(c, 'SELECT COUNT(*) n FROM provenance_edges');
    // 同一批证据原样重放：完全幂等
    const replay = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e2!, quote: '我住在上海。', role: 'direct' }] })], [e1!, e2!], NOW + 2000);
    assert.equal(replay[0]?.result, 'appended');
    assert.equal(count(c, 'SELECT COUNT(*) n FROM memory_sources WHERE memory_id=?', id), 2);
    assert.equal(count(c, 'SELECT COUNT(*) n FROM memory_evidence_groups WHERE memory_id=?', id), groupsBefore, '确定性组键不新增组');
    assert.equal(count(c, 'SELECT COUNT(*) n FROM provenance_edges'), edgesBefore);
    // 批次内重复：同一候选在同一批出现两次只建一条
    const [e3] = seed(c, [{ key: 'a3', text: '我喜欢咖啡' }]);
    const batchOut = commit(c, [
      cand({ subjectKey: 'drink', text: '用户喜欢咖啡', sources: [{ eventId: e3!, quote: '我喜欢咖啡', role: 'direct' }] }),
      cand({ subjectKey: 'drink', text: '用户喜欢咖啡', sources: [{ eventId: e3!, quote: '我喜欢咖啡', role: 'direct' }] }),
    ], [e3!], NOW + 3000);
    assert.equal(batchOut[0]?.result, 'created');
    assert.equal(batchOut[1]?.result, 'appended');
    assert.equal(count(c, "SELECT COUNT(*) n FROM memories WHERE subject_key='drink'"), 1);
  });
});

test('M31-D01/D02 同义待确认：不伪装冲突、防重复、确认后并入证据', () => {
  withCore((c) => {
    const [e1, e2, e3] = seed(c, [
      { key: 'b1', text: '我住在上海' },
      { key: 'b2', text: '我现居上海' },
      { key: 'b3', text: '我现居上海', occurredAtMs: NOW - DAY + 3600000 },
    ]);
    const first = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] })], [e1!, e2!, e3!]);
    const activeId = first[0]!.memoryId!;
    const syn = commit(c, [cand({ subjectKey: 'city', text: '用户现居上海', sources: [{ eventId: e2!, quote: '我现居上海', role: 'direct' }] })], [e1!, e2!, e3!], NOW + 1000);
    assert.equal(syn[0]?.result, 'review', '语义同义不自动合并');
    assert.equal(syn[0]?.reason, 'pending_confirmation');
    assert.equal(syn[0]?.relation, 'synonymous');
    assert.equal(syn[0]?.relatedMemoryId, activeId);
    const pendingId = syn[0]!.memoryId!;
    assert.equal(count(c, 'SELECT COUNT(*) n FROM memory_conflicts'), 0, '待确认不伪装已确认冲突');
    const pending = listPendingConfirmations(c.db, { scope: 'global', scopeId: '*' });
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.recallEligible, false, '待确认明确无召回资格');
    assert.equal(pending[0]?.related?.memoryId, activeId);
    assert.equal(getMemory(c.db, pendingId)?.auto_recall, 0);
    assert.equal(count(c, 'SELECT COUNT(*) n FROM memory_fts WHERE memory_id=?', pendingId), 0, '待确认不进 FTS');
    // 重复提交同一待确认候选：不新增待确认，证据追加到既有待确认
    const again = commit(c, [cand({ subjectKey: 'city', text: '用户现居上海', sources: [{ eventId: e3!, quote: '我现居上海', role: 'direct' }] })], [e1!, e2!, e3!], NOW + 2000);
    assert.equal(again[0]?.memoryId, pendingId);
    assert.equal(again[0]?.reason, 'pending_confirmation_duplicate');
    assert.equal(listPendingConfirmations(c.db, {}).length, 1);
    assert.equal(count(c, 'SELECT COUNT(*) n FROM memory_sources WHERE memory_id=?', pendingId), 2);
    // 合法确认：等价 → 证据并入 active，待确认退役，重复确认幂等
    const confirmed = confirmPending(c.db, c.store, { memoryId: pendingId, decision: 'append_evidence', nowMs: NOW + 3000 });
    assert.equal(confirmed.alreadyProcessed, false);
    assert.equal(confirmed.independentEvidence, 3);
    assert.equal(getMemory(c.db, pendingId)?.status, 'superseded');
    assert.equal(getMemory(c.db, activeId)?.revision, 1);
    assert.equal(count(c, "SELECT COUNT(*) n FROM memories WHERE status='active'"), 1);
    assert.equal(evidenceSummary(c.db, activeId, 1).independent, 3);
    assert.equal(count(c, "SELECT COUNT(*) n FROM provenance_edges WHERE from_id=? AND to_kind='event'", `${activeId}#1`), 3, '血缘随证据并入');
    const repeat = confirmPending(c.db, c.store, { memoryId: pendingId, decision: 'append_evidence', nowMs: NOW + 4000 });
    assert.equal(repeat.alreadyProcessed, true);
    assert.equal(count(c, 'SELECT COUNT(*) n FROM memory_sources WHERE memory_id=?', activeId), 3, '重复确认不重复追加');
  });
});

test('M31-D01 冲突/补充/独立属性分流与确认 apply_as_revision', () => {
  withCore((c) => {
    const [e1, e2, e3, e4] = seed(c, [
      { key: 'c1', text: '我住在上海' },
      { key: 'c2', text: '我住在北京' },
      { key: 'c3', text: '我的主力手机是 iQOO 15' },
      { key: 'c4', text: '我的手机壳是蓝色' },
    ]);
    const first = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] })], [e1!, e2!, e3!, e4!]);
    const activeId = first[0]!.memoryId!;
    // 值级冲突：review + 真实冲突登记；重复提交不新增 review
    const conflict = cand({ subjectKey: 'city', text: '用户住在北京', sources: [{ eventId: e2!, quote: '我住在北京', role: 'direct' }] });
    const r1 = commit(c, [conflict], [e1!, e2!, e3!, e4!], NOW + 1000);
    const r2 = commit(c, [conflict], [e1!, e2!, e3!, e4!], NOW + 2000);
    assert.equal(r1[0]?.result, 'review');
    assert.equal(r1[0]?.reason, 'conflicting_active_key');
    assert.equal(r1[0]?.relation, 'conflict');
    assert.ok((r1[0]?.blockers ?? []).length > 0, 'mergeBlockers 不降低');
    assert.equal(r2[0]?.memoryId, r1[0]?.memoryId, '重复冲突不新增待审核');
    assert.equal(count(c, "SELECT COUNT(*) n FROM memory_conflicts WHERE status='open'"), 1);
    // 确认冲突候选为新版本：当前事实更新、旧版本 superseded、冲突 resolved
    const applied = confirmPending(c.db, c.store, { memoryId: r1[0]!.memoryId!, decision: 'apply_as_revision', nowMs: NOW + 3000 });
    assert.equal(applied.relatedRevision, 2);
    assert.equal(getMemory(c.db, activeId)?.text, '用户住在北京');
    assert.equal(getMemory(c.db, activeId)?.revision, 2);
    assert.equal(versionState(c.db, activeId, 1)?.factStatus, 'superseded');
    assert.equal(versionState(c.db, activeId, 2)?.factStatus, 'asserted');
    assert.equal(count(c, "SELECT COUNT(*) n FROM memory_conflicts WHERE status='resolved'"), 1);
    // 独立属性：不同主体正常新建 active，不被语义相似吞掉
    const phone = commit(c, [cand({ subjectKey: 'phone', text: '用户主力手机为 iQOO 15', sources: [{ eventId: e3!, quote: '我的主力手机是 iQOO 15', role: 'direct' }] })], [e3!, e4!], NOW + 4000);
    const phoneCase = commit(c, [cand({ subjectKey: 'phone_case', text: '用户手机壳颜色为蓝色', sources: [{ eventId: e4!, quote: '我的手机壳是蓝色', role: 'direct' }] })], [e3!, e4!], NOW + 5000);
    assert.equal(phone[0]?.result, 'created');
    assert.equal(phoneCase[0]?.result, 'created');
  });
});

test('M31-D01 纠正/真实变化/历史补录：版本与当前-历史事实', () => {
  withCore((c) => {
    const t0 = NOW - 90 * DAY;
    const [e1, e2, e3, e4] = seed(c, [
      { key: 'd1', text: '我住在上海', occurredAtMs: t0 },
      { key: 'd2', text: '纠正一下，我住在苏州不是上海', occurredAtMs: t0 + DAY },
      { key: 'd3', text: '我搬到了杭州', occurredAtMs: t0 + 60 * DAY },
      { key: 'd4', text: '我以前住在南京', occurredAtMs: t0 + 61 * DAY },
    ]);
    const first = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海', validFromMs: t0,
      sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }],
    })], [e1!, e2!, e3!, e4!], t0);
    const id = first[0]!.memoryId!;
    // 纠正：correction 证据 → 新版本，旧版本 erroneous（记录错误，非真实历史）
    const corrected = commit(c, [cand({
      subjectKey: 'city', text: '用户住在苏州', validFromMs: t0,
      sources: [{ eventId: e2!, quote: '纠正一下，我住在苏州不是上海', role: 'correction' }],
    })], [e1!, e2!, e3!, e4!], t0 + DAY);
    assert.equal(corrected[0]?.result, 'revised');
    assert.equal(corrected[0]?.relation, 'correction');
    assert.equal(getMemory(c.db, id)?.revision, 2);
    assert.equal(versionState(c.db, id, 1)?.factStatus, 'erroneous');
    // 真实变化：事实时间严格更晚 → 新版本，旧版本 superseded
    const changed = commit(c, [cand({
      subjectKey: 'city', text: '用户住在杭州', validFromMs: t0 + 60 * DAY,
      sources: [{ eventId: e3!, quote: '我搬到了杭州', role: 'direct' }],
    })], [e1!, e2!, e3!, e4!], t0 + 60 * DAY);
    assert.equal(changed[0]?.result, 'revised');
    assert.equal(changed[0]?.relation, 'fact_change');
    assert.equal(getMemory(c.db, id)?.text, '用户住在杭州');
    assert.equal(getMemory(c.db, id)?.revision, 3);
    assert.equal(versionState(c.db, id, 2)?.factStatus, 'superseded');
    // 历史补录：区间严格更早 → superseded 历史事实，不改当前事实
    const hist = commit(c, [cand({
      subjectKey: 'city', text: '用户曾住在南京', validFromMs: t0 - 365 * DAY, validToMs: t0 - 300 * DAY,
      sources: [{ eventId: e4!, quote: '我以前住在南京', role: 'direct' }],
    })], [e1!, e2!, e3!, e4!], t0 + 61 * DAY);
    assert.equal(hist[0]?.result, 'historical');
    assert.equal(hist[0]?.relation, 'historical_backfill');
    assert.equal(getMemory(c.db, hist[0]!.memoryId!)?.status, 'superseded');
    assert.equal(getMemory(c.db, id)?.text, '用户住在杭州', '当前事实不变');
    assert.equal(count(c, "SELECT COUNT(*) n FROM memories WHERE status='active'"), 1);
    assert.equal(count(c, "SELECT COUNT(*) n FROM provenance_edges WHERE from_id=? AND to_kind='event'", `${id}#3`), 1);
  });
});

test('M31-D05 证据补充角色升级 + 诊断/确定性修复幂等（不凭空生成来源）', () => {
  withCore((c) => {
    const [e1, e2] = seed(c, [
      { key: 'f1', text: '我住在上海' },
      { key: 'f2', text: '确认我住在上海' },
    ]);
    const first = commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海',
      sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }, { eventId: e2!, quote: '确认我住在上海', role: 'support' }],
    })], [e1!, e2!]);
    const id = first[0]!.memoryId!;
    // 同一事件以 correction 再次引用：角色升级，不新增来源
    commit(c, [cand({
      subjectKey: 'city', text: '用户住在上海',
      sources: [{ eventId: e2!, quote: '确认我住在上海', role: 'correction' }],
    })], [e1!, e2!], NOW + 1000);
    assert.equal(c.db.get<{ role: string }>('SELECT role FROM memory_sources WHERE memory_id=? AND event_id=?', id, e2!)?.role, 'correction');
    assert.equal(count(c, 'SELECT COUNT(*) n FROM memory_sources WHERE memory_id=?', id), 2);
    // 人工破坏派生结构：删血缘边、删身份行、删成员、改投影
    c.db.run("DELETE FROM provenance_edges WHERE from_id=? AND to_id=?", `${id}#1`, String(e2!));
    c.db.run('DELETE FROM evidence_identity_map WHERE event_id=?', e2!);
    c.db.run('DELETE FROM memory_evidence_members WHERE memory_id=? AND event_id=?', id, e1!);
    c.db.run('UPDATE memories SET valid_from_ms=? WHERE id=?', 12345, id);
    const diag = diagnoseEvidenceConsistency(c.db, { scope: 'global', scopeId: '*', memoryId: id });
    const kinds = new Set(diag.issues.map((i) => i.kind));
    assert.ok(kinds.has('source_without_provenance'), [...kinds].join(','));
    assert.ok(kinds.has('source_without_identity'));
    assert.ok(kinds.has('source_without_member'));
    assert.ok(kinds.has('projection_mismatch'));
    const sourcesBefore = count(c, 'SELECT COUNT(*) n FROM memory_sources WHERE memory_id=?', id);
    const repair = repairEvidenceConsistency(c.db, { scope: 'global', scopeId: '*', memoryId: id, nowMs: NOW + 2000 });
    assert.equal(repair.after.issues.length, 0, JSON.stringify(repair.after.issues));
    assert.equal(count(c, 'SELECT COUNT(*) n FROM memory_sources WHERE memory_id=?', id), sourcesBefore, '修复不凭空生成来源');
    const repair2 = repairEvidenceConsistency(c.db, { scope: 'global', scopeId: '*', memoryId: id, nowMs: NOW + 3000 });
    assert.equal(repair2.before.issues.length, 0, '修复幂等');
    assert.deepEqual(repair2.repaired, {});
  });
});

test('M31-D03 自定义别名：项目简称/中英名确认、同名歧义、历史名、推断仅候选', () => {
  withCore((c) => {
    const p1 = applyProjectWrite(c.db, c.store, parseProjectWriteRequest({
      operationId: 'alias-p1', sourceId: SRC, action: 'create', name: '长期记忆系统', aliases: ['UMCM', '记忆插件'],
    }), { owner: true, nowMs: NOW });
    const projectId = (p1.receipt as { projectId: string }).projectId;
    const resolved = resolveCustomAlias(c.db, 'UMCM');
    assert.equal(resolved.certainty, 'confirmed');
    assert.equal(resolved.canonical, projectId);
    assert.equal(resolved.scope, `project:${projectId}`);
    assert.equal(resolveCustomAlias(c.db, '记忆插件').canonical, projectId, '中文别名');
    // 同名不同主体：第二个项目登记同一别名 → 歧义，不确认
    applyProjectWrite(c.db, c.store, parseProjectWriteRequest({
      operationId: 'alias-p2', sourceId: SRC, action: 'create', name: '另一个系统', aliases: ['UMCM'],
    }), { owner: true, nowMs: NOW });
    const ambiguous = resolveCustomAlias(c.db, 'UMCM');
    assert.equal(ambiguous.certainty, 'unknown');
    assert.equal(ambiguous.canonical, null);
    assert.equal(ambiguous.candidates.length, 2);
    // 推断别名仅候选，不改权威身份
    const inferred = resolveCustomAlias(c.db, 'Go', '插件宿主');
    assert.equal(inferred.certainty, 'candidate');
    assert.equal(inferred.source, 'inferred_builtin');
    assert.equal(resolveCustomAlias(c.db, '不存在的别名xyz').certainty, 'unknown');
  });
});

test('M31-D04 重复治理：有界扫描预览 + 确认后处理 + keep_both', () => {
  withCore((c) => {
    const [e1, e2] = seed(c, [
      { key: 'g1', text: '我住在上海' },
      { key: 'g2', text: '我住在上海', occurredAtMs: NOW - DAY + 3600000 },
    ]);
    // 两条不同主体完全相同正文：跨主体 identical → 待确认而非自动合并；
    // 为治理扫描构造既有重复：先确认独立激活，再扫描。
    const first = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] })], [e1!, e2!]);
    const second = commit(c, [cand({ subjectKey: 'residence', text: '用户住在上海', sources: [{ eventId: e2!, quote: '我住在上海', role: 'direct' }] })], [e1!, e2!], NOW + 1000);
    assert.equal(second[0]?.result, 'review', '跨主体完全相同不自动合并');
    confirmPending(c.db, c.store, { memoryId: second[0]!.memoryId!, decision: 'activate_independent', nowMs: NOW + 2000 });
    const scan = scanDuplicates(c.db, { scope: 'global', scopeId: '*', limit: 10 });
    assert.equal(scan.scanned, 2);
    assert.equal(scan.items.length, 1);
    assert.equal(scan.items[0]?.preview.requiresConfirmation, true);
    assert.equal(scan.items[0]?.preview.mergedSourceEvents, 2);
    // 未确认不处理
    assert.throws(
      () => applyDuplicateGovernance(c.db, c.store, { keepId: first[0]!.memoryId!, retireId: second[0]!.memoryId!, decision: 'append_evidence', confirm: false }),
      /confirm=true/,
    );
    const applied = applyDuplicateGovernance(c.db, c.store, {
      keepId: first[0]!.memoryId!, retireId: second[0]!.memoryId!, decision: 'append_evidence', confirm: true, nowMs: NOW + 3000,
    });
    assert.equal(applied.independentEvidence, 2);
    assert.equal(getMemory(c.db, second[0]!.memoryId!)?.status, 'superseded');
    assert.equal(count(c, "SELECT COUNT(*) n FROM memories WHERE status='active'"), 1);
    assert.equal(scanDuplicates(c.db, { scope: 'global', scopeId: '*' }).items.length, 0);
  });
});

test('M31 HTTP 入口：待确认列表/确认、重复扫描、证据诊断、别名（owner）', async () => {
  const root = tempRoot('umcm-m31-http-');
  const s = await startTestServer(root);
  try {
    const c = s.core;
    c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
    const [e1, e2] = seed(c, [
      { key: 'h1', text: '我住在上海' },
      { key: 'h2', text: '我现居上海' },
    ]);
    const first = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] })], [e1!, e2!]);
    const syn = commit(c, [cand({ subjectKey: 'city', text: '用户现居上海', sources: [{ eventId: e2!, quote: '我现居上海', role: 'direct' }] })], [e1!, e2!], NOW + 1000);
    assert.equal(syn[0]?.result, 'review');
    // adapter 凭据不得访问治理入口
    const forbidden = await call(s.base, s.secrets.adapterToken, 'GET', '/v1/admin/m31/pending');
    assert.equal(forbidden.status, 401);
    const list = await call(s.base, s.secrets.ownerToken, 'GET', '/v1/admin/m31/pending?scope=global&scopeId=*');
    assert.equal(list.status, 200);
    assert.equal(list.json.data.items.length, 1);
    assert.equal(list.json.data.items[0].recallEligible, false);
    assert.equal(list.json.data.items[0].related.memoryId, first[0]!.memoryId);
    const confirmed = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/m31/pending/confirm', {
      memoryId: syn[0]!.memoryId, decision: 'append_evidence',
    });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.json.data.independentEvidence, 2);
    // 重复扫描必须指定作用域
    const noScope = await call(s.base, s.secrets.ownerToken, 'GET', '/v1/admin/m31/duplicates');
    assert.equal(noScope.status, 400);
    const scan = await call(s.base, s.secrets.ownerToken, 'GET', '/v1/admin/m31/duplicates?scope=global&scopeId=*&limit=10');
    assert.equal(scan.status, 200);
    assert.equal(scan.json.data.scanned, 1);
    const diag = await call(s.base, s.secrets.ownerToken, 'GET', '/v1/admin/m31/evidence-consistency?scope=global&scopeId=*');
    assert.equal(diag.status, 200);
    assert.equal(diag.json.data.issues.length, 0, JSON.stringify(diag.json.data.issues));
    const alias = await call(s.base, s.secrets.ownerToken, 'GET', '/v1/admin/m31/aliases?alias=Go&context=' + encodeURIComponent('插件宿主'));
    assert.equal(alias.status, 200);
    assert.equal(alias.json.data.certainty, 'candidate');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('M31 重启与备份恢复：待确认/血缘/独立证据保持', () => {
  const root = tempRoot('umcm-m31-restart-');
  const backupDir = join(root, '..', `bk-m31-${Date.now()}`);
  const intoDir = join(root, '..', `into-m31-${Date.now()}`);
  let pendingId = '';
  let activeId = '';
  try {
    const c = openCore(root);
    c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
    const [e1, e2] = seed(c, [
      { key: 'r1', text: '我住在上海' },
      { key: 'r2', text: '我现居上海' },
    ]);
    activeId = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] })], [e1!, e2!])[0]!.memoryId!;
    pendingId = commit(c, [cand({ subjectKey: 'city', text: '用户现居上海', sources: [{ eventId: e2!, quote: '我现居上海', role: 'direct' }] })], [e1!, e2!], NOW + 1000)[0]!.memoryId!;
    c.close();
    // 重启：同一数据根重新打开
    const reopened = openCore(root);
    assert.equal(listPendingConfirmations(reopened.db, {}).length, 1, '重启后待确认保持');
    assert.equal(listPendingConfirmations(reopened.db, {})[0]?.related?.memoryId, activeId);
    assert.equal(evidenceSummary(reopened.db, activeId, 1).independent, 1);
    reopened.close();
    // 备份恢复到新目录
    createBackup({ dataRoot: root, outDir: backupDir });
    restoreBackup({ backupDir, intoDir, liveDataRoot: root });
    const restored = openCore(intoDir);
    try {
      const pending = listPendingConfirmations(restored.db, {});
      assert.equal(pending.length, 1, '恢复后待确认保持');
      assert.equal(pending[0]?.memoryId, pendingId);
      assert.equal(pending[0]?.recallEligible, false);
      assert.equal(count(restored, "SELECT COUNT(*) n FROM provenance_edges WHERE from_id=? AND to_kind='event'", `${pendingId}#1`), 1, '恢复后血缘保持');
      const diag = diagnoseEvidenceConsistency(restored.db, { scope: 'global', scopeId: '*' });
      assert.equal(diag.issues.length, 0, JSON.stringify(diag.issues));
    } finally {
      restored.close();
    }
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('M31-D01 补充关系待确认 + 独立激活冲突保护 + dismiss', () => {
  withCore((c) => {
    const [e1, e2, e3] = seed(c, [
      { key: 's1', text: '我住在上海' },
      { key: 's2', text: '我住在上海浦东新区' },
      { key: 's3', text: '我住在上海浦东新区张江' },
    ]);
    const first = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] })], [e1!, e2!, e3!]);
    const activeId = first[0]!.memoryId!;
    const supplement = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海浦东新区', sources: [{ eventId: e2!, quote: '我住在上海浦东新区', role: 'direct' }] })], [e1!, e2!, e3!], NOW + 1000);
    assert.equal(supplement[0]?.result, 'review', '补充不自动改写现行事实');
    assert.equal(supplement[0]?.relation, 'supplement');
    assert.equal(getMemory(c.db, activeId)?.text, '用户住在上海');
    // 同主体已有 active 时不能独立激活（防双 active）
    assert.throws(
      () => confirmPending(c.db, c.store, { memoryId: supplement[0]!.memoryId!, decision: 'activate_independent', nowMs: NOW + 2000 }),
      /不能独立激活/,
    );
    const applied = confirmPending(c.db, c.store, { memoryId: supplement[0]!.memoryId!, decision: 'apply_as_revision', nowMs: NOW + 3000 });
    assert.equal(applied.relatedRevision, 2);
    assert.equal(getMemory(c.db, activeId)?.text, '用户住在上海浦东新区');
    // dismiss：待确认退役，现行事实不受影响
    const again = commit(c, [cand({ subjectKey: 'city', text: '用户住在上海浦东新区张江', sources: [{ eventId: e3!, quote: '我住在上海浦东新区张江', role: 'direct' }] })], [e1!, e2!, e3!], NOW + 4000);
    assert.equal(again[0]?.result, 'review');
    confirmPending(c.db, c.store, { memoryId: again[0]!.memoryId!, decision: 'dismiss', nowMs: NOW + 5000 });
    assert.equal(getMemory(c.db, again[0]!.memoryId!)?.status, 'superseded');
    assert.equal(getMemory(c.db, activeId)?.text, '用户住在上海浦东新区');
    assert.equal(listPendingConfirmations(c.db, {}).length, 0);
  });
});
