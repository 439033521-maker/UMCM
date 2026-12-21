import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import type { MemoryCandidate } from '../../src/contracts/memory';
import {
  applyCollaborativeBatchSafe, collaborativeDetail, collaborativeReceiptPage,
} from '../../src/core/collaborative';
import { applyMemoryUpdate, commitCandidates } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { appendEvidenceToVersion } from '../../src/core/evidence-append';
import { decodeBatchReceipt, decodeStoredReceipt } from '../../src/core/receipt';
import { createBackup, restoreBackup, verifyBackup } from '../../src/runtime/backup';

const SRC = 'm41h3-src';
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

function attachOp(opId: string, targetId: string, refs: { eventId: number; quote: string; role: string }[]) {
  return {
    opId, action: 'attach_evidence', targetId, expectedRevision: 1, scope: 'global', scopeId: '*',
    reason: 'attach', evidenceRefs: refs,
  };
}

const groupsOf = (core: Core, id: string) =>
  core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memory_evidence_groups WHERE memory_id=?', id)?.n ?? -1;
const membersOf = (core: Core, id: string) =>
  core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memory_evidence_members WHERE memory_id=?', id)?.n ?? -1;

/* ---------------- R11 证据组真实变化 ---------------- */

test('Hotfix3 R11 已有两来源重新组成新组：推进修订+通知，完全重复幂等', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '用户住在上海' }, { key: 'k2', text: '用户确实住在上海' },
    ]);
    const notes: string[][] = [];
    const notify = { onCommitted: (ids: string[]) => notes.push([...ids]) };
    const created = manage(core, 'b1', [createOp('o1', 'city', '用户住在上海', e1, '用户住在上海')], notify);
    const id = created.results[0].memoryId as string;
    manage(core, 'b2', [attachOp('o1', id, [{ eventId: e2, quote: '用户确实住在上海', role: 'direct' }])], notify);
    assert.equal(groupsOf(core, id), 2);
    const rev0 = core.store.memoryRevision();
    const notes0 = notes.length;
    // 两条已存在事件组成新证据组：来源不变，组 2→3 为真实变化
    const regroup = manage(core, 'b3', [attachOp('o1', id, [
      { eventId: e1, quote: '用户住在上海', role: 'direct' },
      { eventId: e2, quote: '用户确实住在上海', role: 'direct' },
    ])], notify);
    assert.equal(groupsOf(core, id), 3, '新证据组落盘');
    assert.equal(membersOf(core, id), 4);
    assert.equal(regroup.results[0].outcome, 'applied');
    assert.equal(regroup.results[0].reason, 'evidence_group_changed');
    assert.equal(core.store.memoryRevision(), rev0 + 1, '组变化推进全局修订');
    assert.equal(notes.length, notes0 + 1, '组变化通知一次');
    assert.deepEqual(notes[notes.length - 1], [id]);
    // 详情视图反映新组（independent 不虚增）
    const detail = collaborativeDetail(core.db, core.store, id);
    assert.equal(detail.independentEvidence, 2);
    assert.equal(detail.sourcesTotal, 2);
    // 已有组完全重复：幂等无变化
    const again = manage(core, 'b4', [attachOp('o1', id, [
      { eventId: e1, quote: '用户住在上海', role: 'direct' },
      { eventId: e2, quote: '用户确实住在上海', role: 'direct' },
    ])], notify);
    assert.equal(again.results[0].outcome, 'noop');
    assert.equal(again.results[0].reason, 'evidence_already_attached');
    assert.equal(groupsOf(core, id), 3);
    assert.equal(core.store.memoryRevision(), rev0 + 1, '幂等不推进');
    assert.equal(notes.length, notes0 + 1, '幂等不通知');
    // 已提交批次重放不重复
    const replay = manage(core, 'b3', [attachOp('o1', id, [
      { eventId: e1, quote: '用户住在上海', role: 'direct' },
      { eventId: e2, quote: '用户确实住在上海', role: 'direct' },
    ])], notify);
    assert.equal(replay.replayed, true);
    assert.equal(groupsOf(core, id), 3);
    assert.equal(core.store.memoryRevision(), rev0 + 1);
    assert.equal(notes.length, notes0 + 1);
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix3 R11 共享原语变化类别：组新增/成员补齐/成员升级/无变化', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '用户喜欢茶' }, { key: 'k2', text: '用户确实喜欢茶' },
    ]);
    const created = manage(core, 'b1', [createOp('o1', 'tea', '用户喜欢茶', e1, '用户喜欢茶')]);
    const id = created.results[0].memoryId as string;
    const now = Date.now();
    // 新组（已有来源 e1 + 新来源 e2）
    const a = appendEvidenceToVersion(core.db, {
      memoryId: id, revision: 1, nowMs: now,
      sources: [
        { eventId: e1, quote: '', role: 'direct' },
        { eventId: e2, quote: '', role: 'support' },
      ],
    });
    assert.equal(a.changed, true);
    assert.ok(a.changeKinds.includes('evidence_group_added'));
    assert.ok(a.changeKinds.includes('source_added'));
    assert.equal(a.groupAdded, true);
    // 完全重复
    const b = appendEvidenceToVersion(core.db, {
      memoryId: id, revision: 1, nowMs: now,
      sources: [
        { eventId: e1, quote: '', role: 'direct' },
        { eventId: e2, quote: '', role: 'support' },
      ],
    });
    assert.equal(b.changed, false);
    assert.deepEqual(b.changeKinds, []);
    // 成员角色升级（同组 support→direct，同时来源升级）
    const c = appendEvidenceToVersion(core.db, {
      memoryId: id, revision: 1, nowMs: now,
      sources: [
        { eventId: e1, quote: '', role: 'direct' },
        { eventId: e2, quote: '', role: 'direct' },
      ],
    });
    // 角色变化生成新确定性组键（eventId:role），属组新增+来源升级
    assert.equal(c.changed, true);
    assert.ok(c.upgradedEventIds.includes(e2));
    // 组内成员补齐：删成员后同批追加只补成员
    core.db.run('DELETE FROM memory_evidence_members WHERE memory_id=? AND group_key=? AND event_id=?', id, c.groupKey, e2);
    const d = appendEvidenceToVersion(core.db, {
      memoryId: id, revision: 1, nowMs: now,
      sources: [
        { eventId: e1, quote: '', role: 'direct' },
        { eventId: e2, quote: '', role: 'direct' },
      ],
    });
    assert.equal(d.groupAdded, false);
    assert.deepEqual(d.memberAddedEventIds, [e2]);
    assert.ok(d.changeKinds.includes('group_member_added'));
    assert.equal(d.changed, true);
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix3 R11 双路径交叉与批内去重、deferred 回滚后重提', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: '用户养了一只猫' }, { key: 'k2', text: '用户确实养了一只猫' },
      { key: 'k3', text: '用户养了一只猫。' },
    ]);
    const notes: string[][] = [];
    const notify = { onCommitted: (ids: string[]) => notes.push([...ids]) };
    // 旧路径先建 + 旧路径追加第二来源
    const cand = (eventId: number, quote: string): MemoryCandidate => ({
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'cat',
      text: '用户养了一只猫', keywords: [], evidence: 'explicit', reason: 'cross',
      sources: [{ eventId, quote, role: 'direct' }],
    });
    const first = commitCandidates(core.db, core.store, [cand(e1, '用户养了一只猫')], { allowedEventIds: new Set([e1]) });
    const id = first[0].memoryId as string;
    commitCandidates(core.db, core.store, [cand(e2, '用户确实养了一只猫')], { allowedEventIds: new Set([e2]) });
    assert.equal(groupsOf(core, id), 2);
    // 新路径把已有两来源组成新组 → 真实变化
    const rev0 = core.store.memoryRevision();
    const regroup = manage(core, 'x1', [attachOp('o1', id, [
      { eventId: e1, quote: '用户养了一只猫', role: 'direct' },
      { eventId: e2, quote: '用户确实养了一只猫', role: 'direct' },
    ])], notify);
    assert.equal(regroup.results[0].outcome, 'applied');
    assert.equal(groupsOf(core, id), 3);
    assert.equal(core.store.memoryRevision(), rev0 + 1);
    // 新→旧：旧路径同文新来源追加仍真实变化；旧路径完全重复不推进
    const rev1 = core.store.memoryRevision();
    commitCandidates(core.db, core.store, [cand(e3, '用户养了一只猫。')], { allowedEventIds: new Set([e3]) });
    assert.equal(core.store.memoryRevision(), rev1 + 1, '旧路径新来源推进');
    const rev2 = core.store.memoryRevision();
    commitCandidates(core.db, core.store, [cand(e3, '用户养了一只猫。')], { allowedEventIds: new Set([e3]) });
    assert.equal(core.store.memoryRevision(), rev2, '旧路径完全重复不推进（R11 共用判定）');
    // 批内同一对象两项真实变化只通知一次、修订只推进一次
    const notes0 = notes.length;
    const rev3 = core.store.memoryRevision();
    const batchRes = manage(core, 'x2', [
      attachOp('o1', id, [
        { eventId: e1, quote: '用户养了一只猫', role: 'direct' },
        { eventId: e3, quote: '用户养了一只猫。', role: 'direct' },
      ]),
      attachOp('o2', id, [
        { eventId: e2, quote: '用户确实养了一只猫', role: 'direct' },
        { eventId: e3, quote: '用户养了一只猫。', role: 'direct' },
      ]),
    ], notify);
    assert.equal(batchRes.committed, true);
    assert.equal(core.store.memoryRevision(), rev3 + 1, '批内多项只推进一次');
    assert.equal(notes.length, notes0 + 1, '批内通知归并一次');
    assert.deepEqual(notes[notes.length - 1], [id]);
    // deferred 整批回滚：组变化不落盘、不推进、不通知；补齐后同 batchId 重提
    const groups0 = groupsOf(core, id);
    const rev4 = core.store.memoryRevision();
    const notes1 = notes.length;
    const deferredOps = [
      attachOp('o1', id, [
        { eventId: e1, quote: '用户养了一只猫', role: 'direct' },
        { eventId: e2, quote: '用户确实养了一只猫', role: 'direct' },
        { eventId: e3, quote: '用户养了一只猫。', role: 'direct' },
      ]),
      {
        opId: 'o2', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'later',
        text: '待摄入事实', reason: 'pending', evidenceRefs: [{ eventId: 99999, quote: '待摄入', role: 'direct' }],
      },
    ];
    const def = manage(core, 'x3', deferredOps, notify);
    assert.equal(def.committed, false);
    assert.equal(groupsOf(core, id), groups0, '回滚组不落盘');
    assert.equal(core.store.memoryRevision(), rev4);
    assert.equal(notes.length, notes1);
    const [e4] = seed(core, [{ key: 'k4', text: '待摄入事实' }]);
    const retryOps = [
      deferredOps[0],
      { ...deferredOps[1], evidenceRefs: [{ eventId: e4, quote: '待摄入事实', role: 'direct' }] },
    ];
    const retry = manage(core, 'x3', retryOps, notify);
    assert.equal(retry.committed, true, '补齐后同 batchId 重提成功');
    assert.equal(groupsOf(core, id), groups0 + 1);
  } finally { core.close(); removeRoot(root); }
});

/* ---------------- R10 详情视图一致性 ---------------- */

function detail(core: Core, id: string, paging: Record<string, unknown> = {}) {
  return collaborativeDetail(core.db, core.store, id, Date.now(), paging as never);
}

test('Hotfix3 R10 稳定视图三域组合续读逐字逐项一致', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const text = Array.from({ length: 400 }, (_, i) => String(i % 10)).join('');
    const events = Array.from({ length: 30 }, (_, i) => ({ key: `s${i}`, text: `来源事件${i} ${text.slice(0, 20)}` }));
    const ids = seed(core, events);
    const created = manage(core, 'd1', [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'long',
      text, reason: 'x',
      evidenceRefs: ids.slice(0, 16).map((eventId, i) => ({ eventId, quote: `来源事件${i}`, role: 'direct' })),
    }]);
    const id = created.results[0].memoryId as string;
    manage(core, 'd1b', [attachOp('o1', id,
      ids.slice(16).map((eventId, i) => ({ eventId, quote: `来源事件${i + 16}`, role: 'direct' })))]);
    const first = detail(core, id, { sourceLimit: 10 });
    assert.equal(first.viewStatus, 'current');
    assert.ok(typeof first.viewId === 'string' && (first.viewId as string).startsWith('v1.'));
    assert.equal(first.sourcesTotal, 30);
    // 来源三页累积无遗漏重复
    const seen: number[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = detail(core, id, { sourceOffset: offset, sourceLimit: 10, viewId: first.viewId });
      assert.equal(page.viewStatus, 'current');
      assert.equal(page.viewId, first.viewId);
      seen.push(...(page.sources as { eventId: number }[]).map((s) => s.eventId));
      offset = page.nextSourceOffset as number | null;
    }
    assert.deepEqual(seen, ids);
    // 正文分段累积逐字（Core 页 500，手工偏移模拟 Adapter 缩短后偏移）
    const part1 = detail(core, id, { textOffset: 0, viewId: first.viewId });
    const part2 = detail(core, id, { textOffset: 200, viewId: first.viewId });
    assert.equal(String(part1.text).slice(0, 200) + String(part2.text), text);
    // 版本历史续读
    const v = detail(core, id, { versionOffset: 0, versionLimit: 1, viewId: first.viewId });
    assert.equal((v.versionStates as unknown[]).length, 1);
    // 无 viewId 旧偏移：兼容返回但明确 unbound
    const legacy = detail(core, id, { textOffset: 200 });
    assert.equal(legacy.viewStatus, 'unbound_legacy');
    assert.equal(legacy.consistency, 'unbound_legacy_offset_no_view_guarantee');
    assert.equal(String(legacy.text), text.slice(200));
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix3 R10 页间变化明确失效不跨拼，无关写入不失效，重启从头可读', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3, e4] = seed(core, [
      { key: 'k1', text: '甲'.repeat(50) }, { key: 'k2', text: '乙'.repeat(50) },
      { key: 'k3', text: '甲'.repeat(50) + '补充' }, { key: 'k4', text: '无关事实' },
    ]);
    const textA = '甲'.repeat(400);
    const created = manage(core, 'd1', [createOp('o1', 'long', textA, e1, '甲'.repeat(50))]);
    const id = created.results[0].memoryId as string;
    const first = detail(core, id);
    const viewId = first.viewId as string;
    // 无关写入不失效
    manage(core, 'd2', [createOp('o1', 'other', '无关事实', e4, '无关事实')]);
    const still = detail(core, id, { textOffset: 200, viewId });
    assert.equal(still.viewStatus, 'current', '无关变化不使本视图失效');
    assert.equal(String(still.text), textA.slice(200));
    // 同版本新增证据 → 失效（来源集合变化）
    manage(core, 'd3', [attachOp('o1', id, [{ eventId: e3, quote: '甲'.repeat(50), role: 'direct' }])]);
    const stale1 = detail(core, id, { sourceOffset: 1, viewId });
    assert.equal(stale1.viewStatus, 'stale');
    assert.equal(stale1.text, undefined, '失效不返回可拼接片段');
    assert.equal(stale1.sources, undefined);
    assert.deepEqual((stale1.restart as Record<string, unknown>).textOffset, 0);
    const restarted = detail(core, id, { viewId: stale1.viewId });
    assert.equal(restarted.viewStatus, 'current');
    assert.equal(restarted.sourcesTotal, 2);
    // correct → 旧 viewId 失效，新视图正文为新版本
    const view2 = restarted.viewId as string;
    manage(core, 'd4', [{
      opId: 'o1', action: 'correct', targetId: id, expectedRevision: 1, scope: 'global', scopeId: '*',
      text: '乙'.repeat(400), reason: 'fix', evidenceRefs: [{ eventId: e2, quote: '乙'.repeat(50), role: 'correction' }],
    }]);
    const stale2 = detail(core, id, { textOffset: 200, viewId: view2 });
    assert.equal(stale2.viewStatus, 'stale');
    assert.equal(stale2.revision, 2);
    const fresh = detail(core, id);
    assert.equal(String(fresh.text), '乙'.repeat(400));
    // retire → 失效
    const view3 = fresh.viewId as string;
    manage(core, 'd5', [{
      opId: 'o1', action: 'retire', targetId: id, expectedRevision: 2, scope: 'global', scopeId: '*',
      reason: 'retire', evidenceRefs: [],
    }]);
    const stale3 = detail(core, id, { versionOffset: 1, viewId: view3 });
    assert.equal(stale3.viewStatus, 'stale');
    // 恢复代次变化 → 旧标识失效
    const fresh2 = detail(core, id);
    core.store.bumpRestoreEpoch();
    const stale4 = detail(core, id, { textOffset: 10, viewId: fresh2.viewId });
    assert.equal(stale4.viewStatus, 'stale', '恢复后旧 viewId 不误用');
    assert.notEqual(stale4.restoreEpoch, fresh2.restoreEpoch);
  } finally { core.close(); removeRoot(root); }
});

/* ---------------- R09 Core 侧极端标识与回执 ---------------- */

test('Hotfix3 R09 极端合法标识批次：暂缓不占键、补齐重提、回执续页重放', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '极端标识事实' }]);
    const batchId = '"\\'.repeat(128); // 256 字符，全部需 JSON 转义
    const ops = Array.from({ length: 20 }, (_, i) => ({
      opId: (`"${i}\\`).padEnd(128, '"'),
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: `subj-${i}`,
      text: `极端标识事实${i}`, reason: 'x',
      evidenceRefs: [{ eventId: i === 19 ? 99999 : e1, quote: '极端标识事实', role: 'direct' }],
    }));
    const def = manage(core, batchId, ops);
    assert.equal(def.committed, false);
    assert.equal(def.results.length, 20);
    assert.equal(def.results.filter((r) => r.reason === 'evidence_not_ingested').length, 1);
    // 暂缓无持久回执
    assert.throws(
      () => collaborativeReceiptPage(core.db, core.store, { batchId, sourceId: SRC }, ON),
      /回执不存在/,
    );
    const mutations = core.db.get<{ n: number }>('SELECT COUNT(*) n FROM mutations WHERE operation_id=?', batchId)?.n;
    assert.equal(mutations, 0, '暂缓不写 mutations 不占幂等键');
    // 补齐重提成功，完整 HTTP 结果不缩水
    const fixed = ops.map((o, i) => (i === 19
      ? { ...o, evidenceRefs: [{ eventId: e1, quote: '极端标识事实', role: 'direct' }] } : o));
    const done = manage(core, batchId, fixed);
    assert.equal(done.committed, true);
    assert.equal(done.results.length, 20);
    assert.deepEqual(done.results.map((r) => r.opId), fixed.map((o) => o.opId));
    // 只读回执续页逐项完整
    const page1 = collaborativeReceiptPage(core.db, core.store, { batchId, sourceId: SRC, offset: 0, limit: 7 }, ON);
    const page2 = collaborativeReceiptPage(core.db, core.store, { batchId, sourceId: SRC, offset: 7, limit: 20 }, ON);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextOffset, 7);
    assert.deepEqual(
      [...page1.results, ...page2.results].map((r) => r.opId),
      fixed.map((o) => o.opId),
    );
    // 重放不重复执行
    const replay = manage(core, batchId, fixed);
    assert.equal(replay.replayed, true);
    const memCount = core.db.get<{ n: number }>("SELECT COUNT(*) n FROM memories WHERE subject_key LIKE 'subj-%'")?.n;
    assert.equal(memCount, 20);
  } finally { core.close(); removeRoot(root); }
});

/* ---------------- C05/C08 备份恢复 v2/v3 共存 ---------------- */

test('Hotfix3 C05/C08 正式备份恢复后 v2/v3 回执共存、组合读取与重放不重复', () => {
  const root = tempRoot();
  const backupDir = mkdtempSync(join(tmpdir(), 'umcm-h3-bk-'));
  let core = openCore(root);
  let memoryId = '';
  let viewIdBefore = '';
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '恢复组合事实甲' }, { key: 'k2', text: '恢复组合事实乙' },
    ]);
    // 旧路径 v2 回执（显式 memory/update 写 mutations 最小回执）
    applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: 'restore-op-a', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
      subjectKey: 'restore-a', kind: 'fact', text: '恢复组合事实甲', userAuthorized: true,
      evidenceRefs: [{ eventId: e1, quote: '恢复组合事实甲', role: 'direct' }],
    }), { owner: true });
    // 协作路径 v3 回执
    const done = manage(core, 'restore-batch', [createOp('o1', 'restore-b', '恢复组合事实乙', e2, '恢复组合事实乙')]);
    memoryId = done.results[0].memoryId as string;
    viewIdBefore = detail(core, memoryId).viewId as string;
    const rows = core.db.all<{ action: string; receipt_json: string }>('SELECT action, receipt_json FROM mutations');
    assert.ok(rows.some((r) => decodeBatchReceipt(r.receipt_json) !== null), 'v3 批量回执存在');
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
    // 恢复后两类回执仍可解析、记忆可读
    const rowsAfter = core.db.all<{ action: string; receipt_json: string }>('SELECT action, receipt_json FROM mutations');
    assert.ok(rowsAfter.some((r) => decodeBatchReceipt(r.receipt_json) !== null), '恢复后 v3 可解析');
    assert.ok(rowsAfter.some((r) => r.action !== 'memory.manage'
      && decodeStoredReceipt(r.action, r.receipt_json) !== null), '恢复后 v2 可解析');
    const after = detail(core, memoryId);
    assert.equal(after.viewStatus, 'current');
    assert.equal(String(after.text), '恢复组合事实乙');
    // 恢复前 viewId 因代次变化失效
    const stale = detail(core, memoryId, { textOffset: 1, viewId: viewIdBefore });
    assert.equal(stale.viewStatus, 'stale', '恢复后旧视图标识不误用');
    // 只读回执续页与同批次重放（新代次）不重复落库
    const page = collaborativeReceiptPage(core.db, core.store, { batchId: 'restore-batch', sourceId: SRC }, ON);
    assert.equal(page.results.length, 1);
    assert.equal(page.results[0].memoryId, memoryId);
    const memBefore = core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n;
    const replay = manage(core, 'restore-batch', [createOp('o1', 'restore-b', '恢复组合事实乙', e2, '恢复组合事实乙')]);
    assert.equal(replay.replayed, true);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories')?.n, memBefore, '重放不重复写入');
  } finally {
    try { core.close(); } catch { /* 已关闭 */ }
    removeRoot(root); removeRoot(backupDir);
  }
});

test('Hotfix3 R10 真实 HTTP 详情 viewId 契约：续读携带、变化失效、非法字段拒绝', async () => {
  const { createHttpServer } = await import('../../src/transport/http');
  const { Logger } = await import('../../src/runtime/logger');
  const { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } = await import('../../src/runtime/config');
  const { randomUUID } = await import('node:crypto');
  const root = tempRoot();
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const core = openCore(root);
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs, logger: new Logger(paths.logsDir),
    runtime: {
      instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0,
    },
    secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    onStop: () => { server.close(); },
    collaborativePolicy: ON,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  const headers = { authorization: `Bearer ${secrets.ownerToken}`, 'content-type': 'application/json' };
  try {
    const [e1, e2] = seed(core, [{ key: 'k1', text: '甲'.repeat(50) }, { key: 'k2', text: '乙'.repeat(50) }]);
    const created = manage(core, 'h1', [createOp('o1', 'long', '甲'.repeat(400), e1, '甲'.repeat(50))]);
    const id = created.results[0].memoryId as string;
    const post = async (body: unknown) => {
      const res = await fetch(`${base}/v1/memory/detail`, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() as { data?: Record<string, unknown> } };
    };
    const first = await post({ memoryId: id });
    assert.equal(first.status, 200);
    assert.equal(first.body.data?.viewStatus, 'current');
    const viewId = first.body.data?.viewId as string;
    assert.ok(viewId.startsWith('v1.'));
    const cont = await post({ memoryId: id, textOffset: 200, viewId });
    assert.equal(cont.body.data?.viewStatus, 'current');
    assert.equal(String(cont.body.data?.text), '甲'.repeat(200));
    manage(core, 'h2', [{
      opId: 'o1', action: 'correct', targetId: id, expectedRevision: 1, scope: 'global', scopeId: '*',
      text: '乙'.repeat(400), reason: 'fix', evidenceRefs: [{ eventId: e2, quote: '乙'.repeat(50), role: 'correction' }],
    }]);
    const stale = await post({ memoryId: id, textOffset: 200, viewId });
    assert.equal(stale.body.data?.viewStatus, 'stale');
    assert.equal(stale.body.data?.text, undefined);
    const bad = await post({ memoryId: id, viewId: 123 });
    assert.equal(bad.status, 400, '非法 viewId 拒绝');
    const unknown = await post({ memoryId: id, bogus: 1 });
    assert.equal(unknown.status, 400, '未知字段拒绝');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    core.close(); removeRoot(root);
  }
});
