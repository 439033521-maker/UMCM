import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { commitCandidates, listPendingConfirmations } from '../../src/core/memory';
import { versionState } from '../../src/core/version-state';

/**
 * Hotfix5 待确认候选精确匹配与查询收尾：
 * - HF5-01 时间区间不匹配的候选不得被修订误结束；
 * - HF5-02 目标候选位于前 100 条待确认之后仍须精确结束（定向查询）；
 * - 相邻路径（exactPendingCandidates / insertPendingCandidate 去重）
 *   同类截断与身份缺漏一并修正。
 * 合成 fixture，global、真实 fixture 人类事件、collaborative 入口；
 * 旧库形态（note-only/关联歧义/同键积压）以标注的 fixture 塑形模拟，
 * 主流程均经正常入口，不直接改状态制造通过。
 */
const SRC = 'hf5-src';
const CONV = 'c1';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
function seed(core: Core, events: { key: string; text: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const ids: number[] = [];
  for (let i = 0; i < events.length; i += 20) {
    const chunk = events.slice(i, i + 20);
    const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, chunk.map((e, j) =>
      envelope(SRC, CONV, { eventKey: e.key, text: e.text, occurredAtMs: 1000 * (i + j + 1) })))));
    ids.push(...r.committed.map((c) => c.eventId as number));
  }
  return ids;
}
function manage(core: Core, batchId: string, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function createOp(subjectKey: string, text: string, eventId: number, quote: string,
  extra: Record<string, unknown> = {}) {
  return {
    opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*', subjectKey, text,
    reason: 'hf5 test', evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  };
}
type Row = {
  id: string; subject_key: string; revision: number; text: string; status: string;
  authority: string; valid_from_ms: number | null; valid_to_ms: number | null;
};
function rows(core: Core, status: string): Row[] {
  return core.db.all<Row>(
    `SELECT id,subject_key,revision,text,status,authority,valid_from_ms,valid_to_ms
       FROM memories WHERE status=? ORDER BY created_ms,id`, status);
}
function rowOf(core: Core, id: string): Row {
  return core.db.get<Row>(
    `SELECT id,subject_key,revision,text,status,authority,valid_from_ms,valid_to_ms
       FROM memories WHERE id=?`, id) as Row;
}
function openConflicts(core: Core): number {
  return core.db.get<{ n: number }>("SELECT COUNT(*) n FROM memory_conflicts WHERE status='open'")?.n ?? 0;
}
const OLD = '用户在独立开发时倾向于独自完成任务。';
const SAMEQ = '用户在独立开发时倾向于与伙伴完成任务。';
const TEAM = '用户在团队开发时倾向于与伙伴完成任务。';
function setup(events: { key: string; text: string }[]) {
  const root = tempRoot(); const core = openCore(root);
  const ids = seed(core, events);
  return { root, core, ids };
}
function seedOld(core: Core, e1: number, text = OLD, key = '独立开发工作方式',
  extra: Record<string, unknown> = {}): string {
  const first = manage(core, 'seed', [{ ...createOp(key, text, e1, text, extra), kind: 'experience' }]);
  assert.equal(first.results[0].outcome, 'applied', JSON.stringify(first.results[0]));
  return first.results[0].memoryId as string;
}
function supersedeOp(oldId: string, text: string, eventId: number, extra: Record<string, unknown> = {}) {
  return {
    opId: 'o1', action: 'supersede', targetId: oldId, expectedRevision: 1,
    scope: 'global', scopeId: '*', text, reason: 'foreground declared change',
    evidenceRefs: [{ eventId, quote: text, role: 'direct' }],
    claim: {
      aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'independent_development',
      stance: 'affirm', temporal: 'current', relation: 'change',
      relatedMemoryId: oldId, relatedRevision: 1,
    },
    ...extra,
  };
}

test('HF5-01 时间起点不同：validFrom=1000 候选不被 validFrom=2000 修订误关闭', () => {
  const { root, core, ids } = setup([
    { key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }, { key: 'e3', text: SAMEQ },
  ]);
  try {
    const oldId = seedOld(core, ids[0]!);
    const doubt = manage(core, 'b2', [createOp('工作协作', SAMEQ, ids[1]!, SAMEQ, { validFromMs: 1000 })]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    assert.equal(doubt.results[0].relatedMemoryId, oldId);
    assert.equal(doubt.results[0].relatedRevision, 1);
    const pendingId = doubt.results[0].memoryId as string;
    const done = manage(core, 'b3', [supersedeOp(oldId, SAMEQ, ids[2]!, { validFromMs: 2000 })]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(done.results[0].revision, 2);
    const target = rowOf(core, oldId);
    assert.equal(target.status, 'active');
    assert.equal(target.text, SAMEQ);
    assert.equal(target.valid_from_ms, 2000);
    assert.equal(versionState(core.db, oldId, 2)?.factFromMs, 2000);
    assert.equal(versionState(core.db, oldId, 1)?.factStatus, 'superseded');
    // 原候选不同时间主张保留待确认、来源/关联不变
    const cand = rowOf(core, pendingId);
    assert.equal(cand.status, 'review', '不同时间区间候选不得误结束');
    assert.equal(cand.valid_from_ms, 1000);
    const pending = listPendingConfirmations(core.db, {});
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.memoryId, pendingId);
    assert.equal(pending[0]?.targetChanged, true, '读回如实表示目标已变化');
    assert.equal(pending[0]?.currentRelated?.revision, 2);
    assert.equal(pending[0]?.related?.revision, 1);
  } finally { core.close(); removeRoot(root); }
});

function phoneScale(n: number) {
  const events = [{ key: 'e0', text: '用户目前使用iQOO15手机。' }];
  for (let i = 0; i < n; i++) events.push({ key: `p${i}`, text: `用户目前使用iQOO${200 + i}手机。` });
  events.push({ key: 'target', text: '用户目前使用iQOO13手机。' });
  events.push({ key: 'src', text: '用户目前使用iQOO13手机。' });
  const { root, core, ids } = setup(events);
  try {
    const oldId = seedOld(core, ids[0]!, '用户目前使用iQOO15手机。', '手机型号');
    for (let i = 0; i < n; i++) {
      const text = `用户目前使用iQOO${200 + i}手机。`;
      const r = manage(core, `p${i}`, [createOp(`手机型号${i}`, text, ids[1 + i]!, text)]);
      assert.equal(r.results[0].outcome, 'review', `前置 ${i}: ${JSON.stringify(r.results[0])}`);
    }
    const targetText = '用户目前使用iQOO13手机。';
    const doubt = manage(core, 'target', [createOp('主力手机型号', targetText, ids[1 + n]!, targetText)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    assert.equal(doubt.results[0].relatedMemoryId, oldId);
    const pendingId = doubt.results[0].memoryId as string;
    assert.equal(rows(core, 'review').length, n + 1);
    const done = manage(core, 'fix', [{
      opId: 'o1', action: 'supersede', targetId: oldId, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: targetText, reason: 'foreground declared change',
      evidenceRefs: [{ eventId: ids[2 + n]!, quote: targetText, role: 'direct' }],
      claim: {
        aspectKey: 'phone_model', objectKey: 'iqoo13', qualifierKey: null,
        stance: 'affirm', temporal: 'current', relation: 'change',
        relatedMemoryId: oldId, relatedRevision: 1,
      },
    }]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(done.results[0].revision, 2);
    assert.equal(rowOf(core, oldId).text, targetText);
    assert.notEqual(rowOf(core, pendingId).status, 'review', '第 N+1 条精确候选须结束');
    assert.equal(rows(core, 'review').length, n, '其他待确认不受影响');
    assert.equal(listPendingConfirmations(core.db, { limit: 200 }).length, Math.min(n, 200));
    assert.equal(openConflicts(core), n, '仅目标冲突结算');
    return { root, core };
  } catch (err) {
    core.close(); removeRoot(root);
    throw err;
  }
}

test('HF5-02 第102条：101 条前置 review 不受影响，目标候选精确结束剩101', () => {
  const { root, core } = phoneScale(101);
  core.close(); removeRoot(root);
});

test('HF5-02b 300 规模：查询不依赖固定样本规模', () => {
  const { root, core } = phoneScale(300);
  core.close(); removeRoot(root);
});

test('HF5-03 精确时间正例：相同有效区间正常结束；correct 继承区间按实际新版本核验', () => {
  const a = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }, { key: 'e3', text: SAMEQ }]);
  try {
    const oldId = seedOld(a.core, a.ids[0]!);
    const doubt = manage(a.core, 'b2', [createOp('工作协作', SAMEQ, a.ids[1]!, SAMEQ,
      { validFromMs: 1000 })]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    assert.notEqual(rowOf(a.core, pendingId).subject_key, rowOf(a.core, oldId).subject_key,
      '合法跨键候选');
    const done = manage(a.core, 'b3', [supersedeOp(oldId, SAMEQ, a.ids[2]!,
      { validFromMs: 1000 })]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(done.results[0].revision, 2);
    assert.equal(versionState(a.core.db, oldId, 2)?.factFromMs, 1000);
    assert.equal(versionState(a.core.db, oldId, 2)?.factToMs, null);
    assert.notEqual(rowOf(a.core, pendingId).status, 'review', '精确区间候选正常结束');
    assert.equal(listPendingConfirmations(a.core.db, {}).length, 0);
    assert.equal(openConflicts(a.core), 0);
  } finally { a.core.close(); removeRoot(a.root); }
  // correct 不带区间继承旧版：按实际新版本有效区间（继承值）核验
  const b = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }, { key: 'e3', text: SAMEQ }]);
  try {
    const oldId = seedOld(b.core, b.ids[0]!, OLD, '独立开发工作方式', { validFromMs: 1000 });
    const doubt = manage(b.core, 'b2', [createOp('工作协作', SAMEQ, b.ids[1]!, SAMEQ,
      { validFromMs: 1000 })]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    const done = manage(b.core, 'b3', [{
      opId: 'o1', action: 'correct', targetId: oldId, expectedRevision: 1,
      scope: 'global', scopeId: '*', text: SAMEQ, reason: 'foreground declared correction',
      evidenceRefs: [{ eventId: b.ids[2]!, quote: SAMEQ, role: 'correction' }],
      claim: {
        aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'independent_development',
        stance: 'affirm', temporal: 'current', relation: 'correction',
        relatedMemoryId: oldId, relatedRevision: 1,
      },
    }]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(versionState(b.core.db, oldId, 2)?.factFromMs, 1000, 'correct 继承区间');
    assert.notEqual(rowOf(b.core, pendingId).status, 'review', '继承区间精确匹配候选结束');
    assert.equal(listPendingConfirmations(b.core.db, {}).length, 0);
    assert.equal(versionState(b.core.db, oldId, 1)?.factStatus, 'erroneous');
  } finally { b.core.close(); removeRoot(b.root); }
});

test('HF5-04 时间/身份反例：结束时间不同、未知与明确、其他限定、无关候选不误关闭', () => {
  const FUTURE = 4102444800000;
  const FUTURE2 = 4133980800000;
  const cases: {
    name: string;
    candidateExtra: Record<string, unknown>;
    supersedeExtra: Record<string, unknown>;
  }[] = [
    { name: 'validTo 不同', candidateExtra: { validToMs: FUTURE },
      supersedeExtra: { validToMs: FUTURE2 } },
    { name: '候选未知、修订明确', candidateExtra: {}, supersedeExtra: { validFromMs: 2000 } },
    { name: '候选明确、修订未知', candidateExtra: { validFromMs: 1000 }, supersedeExtra: {} },
    { name: '区间包含不证明完整解决', candidateExtra: { validToMs: FUTURE },
      supersedeExtra: { validFromMs: 1000, validToMs: FUTURE } },
  ];
  for (const c of cases) {
    const { root, core, ids } = setup([
      { key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }, { key: 'e3', text: SAMEQ },
    ]);
    try {
      const oldId = seedOld(core, ids[0]!);
      const doubt = manage(core, 'b2', [createOp('工作协作', SAMEQ, ids[1]!, SAMEQ, c.candidateExtra)]);
      assert.equal(doubt.results[0].outcome, 'review', `${c.name}: ${JSON.stringify(doubt.results[0])}`);
      const pendingId = doubt.results[0].memoryId as string;
      const done = manage(core, 'b3', [supersedeOp(oldId, SAMEQ, ids[2]!, c.supersedeExtra)]);
      assert.equal(done.results[0].outcome, 'applied', `${c.name}: ${JSON.stringify(done.results[0])}`);
      assert.equal(rowOf(core, pendingId).status, 'review', `${c.name} 不得误关闭`);
      assert.equal(listPendingConfirmations(core.db, {}).length, 1, c.name);
    } finally { core.close(); removeRoot(root); }
  }
  // 其他限定声明：候选带 coexist/team 限定声明，修订声明 independent 限定
  const q = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }, { key: 'e3', text: SAMEQ }]);
  try {
    const oldId = seedOld(q.core, q.ids[0]!);
    const doubt = manage(q.core, 'b2', [createOp('工作协作', SAMEQ, q.ids[1]!, SAMEQ, {
      claim: {
        aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'team_development',
        stance: 'affirm', temporal: 'current', relation: 'coexist',
        relatedMemoryId: oldId, relatedRevision: 1,
      },
    })]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    const done = manage(q.core, 'b3', [supersedeOp(oldId, SAMEQ, q.ids[2]!)]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(rowOf(q.core, pendingId).status, 'review', '不同限定声明候选不误关闭');
  } finally { q.core.close(); removeRoot(q.root); }
  // 真实无关候选与精确候选并存：只结束精确者
  const u = setup([
    { key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ },
    { key: 'e3', text: TEAM }, { key: 'e4', text: SAMEQ },
  ]);
  try {
    const oldId = seedOld(u.core, u.ids[0]!);
    const exact = manage(u.core, 'b2', [createOp('工作协作', SAMEQ, u.ids[1]!, SAMEQ)]);
    assert.equal(exact.results[0].outcome, 'review', JSON.stringify(exact.results[0]));
    const other = manage(u.core, 'b3', [createOp('团队开发工作方式', TEAM, u.ids[2]!, TEAM)]);
    assert.equal(other.results[0].outcome, 'review', JSON.stringify(other.results[0]));
    const done = manage(u.core, 'b4', [supersedeOp(oldId, SAMEQ, u.ids[3]!)]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.notEqual(rowOf(u.core, exact.results[0].memoryId as string).status, 'review');
    assert.equal(rowOf(u.core, other.results[0].memoryId as string).status, 'review', '无关候选保留');
    assert.equal(listPendingConfirmations(u.core.db, {}).length, 1);
  } finally { u.core.close(); removeRoot(u.root); }
});

test('HF5-05 关联索引/旧候选：link 路径、可信 note-only 结束；无唯一可信关联保留', () => {
  // link 路径（同义候选 duplicate_of link）：same_fact 去重结束精确候选
  const claim = {
    entityKey: 'user', aspectKey: 'residence', objectKey: 'shanghai',
    qualifierKey: null, stance: 'affirm',
  };
  const a = setup([
    { key: 'e1', text: '用户目前居住在上海。' }, { key: 'e2', text: '用户现居上海。' },
    { key: 'e3', text: '用户现居上海。' },
  ]);
  try {
    const first = manage(a.core, 'seed', [{
      ...createOp('居住城市', '用户目前居住在上海。', a.ids[0]!, '用户目前居住在上海。', { claim }),
      kind: 'experience',
    }]);
    assert.equal(first.results[0].outcome, 'applied', JSON.stringify(first.results[0]));
    const oldId = first.results[0].memoryId as string;
    const doubt = manage(a.core, 'b2', [createOp('居住地点', '用户现居上海。', a.ids[1]!, '用户现居上海。')]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    const links = a.core.db.all<{ link_kind: string }>(
      'SELECT link_kind FROM memory_version_links WHERE from_memory_id=? AND to_memory_id=?',
      pendingId, oldId);
    assert.ok(links.length > 0, '候选经 version link 关联目标');
    const done = manage(a.core, 'b3', [createOp('居住地点', '用户现居上海。', a.ids[2]!, '用户现居上海。', {
      claim: { ...claim, relation: 'same_fact', relatedMemoryId: oldId, relatedRevision: 1 },
    })]);
    assert.equal(done.results[0].outcome, 'noop', JSON.stringify(done.results[0]));
    assert.notEqual(rowOf(a.core, pendingId).status, 'review', 'link 关联精确候选结束');
    assert.equal(listPendingConfirmations(a.core.db, {}).length, 0);
  } finally { a.core.close(); removeRoot(a.root); }
  // 可信 note-only 旧候选（fixture 塑形：删 conflict/link，仅留 note related+origin）
  const b = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }, { key: 'e3', text: SAMEQ }]);
  try {
    const oldId = seedOld(b.core, b.ids[0]!);
    const doubt = manage(b.core, 'b2', [createOp('工作协作', SAMEQ, b.ids[1]!, SAMEQ)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    b.core.db.run('DELETE FROM memory_conflicts WHERE left_memory_id=? OR right_memory_id=?',
      pendingId, pendingId);
    b.core.db.run(
      `DELETE FROM memory_version_links
        WHERE (from_memory_id=? AND to_memory_id=?) OR (from_memory_id=? AND to_memory_id=?)`,
      pendingId, oldId, oldId, pendingId);
    const done = manage(b.core, 'b3', [supersedeOp(oldId, SAMEQ, b.ids[2]!)]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.notEqual(rowOf(b.core, pendingId).status, 'review', '可信 note-only 关联精确结束');
    assert.equal(listPendingConfirmations(b.core.db, {}).length, 0);
  } finally { b.core.close(); removeRoot(b.root); }
  // 关联歧义（fixture 塑形：候选另有一条指向其他 active 的待确认 link）保留
  const c = setup([
    { key: 'e1', text: OLD }, { key: 'e2', text: '用户偏好在清晨处理重要工作。' },
    { key: 'e3', text: SAMEQ }, { key: 'e4', text: SAMEQ },
  ]);
  try {
    const oldId = seedOld(c.core, c.ids[0]!);
    const other = manage(c.core, 'seed2', [{
      ...createOp('工作时间偏好', '用户偏好在清晨处理重要工作。', c.ids[1]!, '用户偏好在清晨处理重要工作。'),
      kind: 'experience',
    }]);
    assert.equal(other.results[0].outcome, 'applied', JSON.stringify(other.results[0]));
    const doubt = manage(c.core, 'b2', [createOp('工作协作', SAMEQ, c.ids[2]!, SAMEQ)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    c.core.db.run(
      `INSERT INTO memory_version_links(from_memory_id,from_revision,to_memory_id,to_revision,
         link_kind,certainty,created_by,created_ms,note)
       VALUES(?,1,?,1,'duplicate_of','unknown','collaborative_pending',?,
         'pending_relation:synonymous;pending_origin:collaborative')`,
      pendingId, other.results[0].memoryId as string, Date.now());
    const done = manage(c.core, 'b3', [supersedeOp(oldId, SAMEQ, c.ids[3]!)]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(rowOf(c.core, pendingId).status, 'review', '无唯一可信关联保留');
  } finally { c.core.close(); removeRoot(c.root); }
  // 来源不可证明的旧 review（fixture 塑形：抹除 origin/fact_relation 并删关联行）保留
  const d = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }, { key: 'e3', text: SAMEQ }]);
  try {
    const oldId = seedOld(d.core, d.ids[0]!);
    const doubt = manage(d.core, 'b2', [createOp('工作协作', SAMEQ, d.ids[1]!, SAMEQ)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    d.core.db.run('DELETE FROM memory_conflicts WHERE left_memory_id=? OR right_memory_id=?',
      pendingId, pendingId);
    d.core.db.run(
      `DELETE FROM memory_version_links
        WHERE (from_memory_id=? AND to_memory_id=?) OR (from_memory_id=? AND to_memory_id=?)`,
      pendingId, oldId, oldId, pendingId);
    const note = versionState(d.core.db, pendingId, 1)?.note ?? '';
    d.core.db.run(
      'UPDATE memory_version_states SET note=? WHERE memory_id=? AND revision=1',
      note.replace(/;pending_origin:collaborative/g, '').replace(/;fact_relation:[^;]*/g, ''),
      pendingId);
    const done = manage(d.core, 'b3', [supersedeOp(oldId, SAMEQ, d.ids[2]!)]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(rowOf(d.core, pendingId).status, 'review', '来源不可证明不自动结束');
  } finally { d.core.close(); removeRoot(d.root); }
});

test('HF5-06 接续与重试：同文不同时间不误去重、>100 精确匹配、幂等与事务回滚', () => {
  // 同文不同有效时间：不得合并为同一候选；精确重复才去重
  const a = setup([
    { key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ },
    { key: 'e3', text: SAMEQ }, { key: 'e4', text: SAMEQ },
  ]);
  try {
    seedOld(a.core, a.ids[0]!);
    const first = manage(a.core, 'b2', [createOp('工作协作甲', SAMEQ, a.ids[1]!, SAMEQ,
      { validFromMs: 1000 })]);
    assert.equal(first.results[0].outcome, 'review', JSON.stringify(first.results[0]));
    const second = manage(a.core, 'b3', [createOp('工作协作乙', SAMEQ, a.ids[2]!, SAMEQ,
      { validFromMs: 2000 })]);
    assert.equal(second.results[0].outcome, 'review', JSON.stringify(second.results[0]));
    assert.notEqual(second.results[0].memoryId, first.results[0].memoryId,
      '同文不同有效时间不得误去重合并');
    assert.equal(rows(a.core, 'review').length, 2);
    assert.equal(rowOf(a.core, first.results[0].memoryId as string).valid_from_ms, 1000);
    assert.equal(rowOf(a.core, second.results[0].memoryId as string).valid_from_ms, 2000);
    const repeat = manage(a.core, 'b4', [createOp('工作协作乙', SAMEQ, a.ids[3]!, SAMEQ,
      { validFromMs: 2000 })]);
    assert.equal(repeat.results[0].outcome, 'review', JSON.stringify(repeat.results[0]));
    assert.equal(repeat.results[0].memoryId, second.results[0].memoryId, '精确重复去重到同一候选');
    assert.equal(rows(a.core, 'review').length, 2);
  } finally { a.core.close(); removeRoot(a.root); }
  // >100 同文不同时间候选：精确重复须命中第 102 条而非前 100 条任一
  const events = [{ key: 'e0', text: OLD }];
  for (let i = 0; i < 102; i++) events.push({ key: `s${i}`, text: SAMEQ });
  events.push({ key: 'repeat', text: SAMEQ });
  const b = setup(events);
  try {
    seedOld(b.core, b.ids[0]!);
    let lastId = '';
    for (let i = 0; i < 102; i++) {
      const r = manage(b.core, `s${i}`, [createOp(`工作协作${i}`, SAMEQ, b.ids[1 + i]!, SAMEQ,
        { validFromMs: 1000 + i })]);
      assert.equal(r.results[0].outcome, 'review', `${i}: ${JSON.stringify(r.results[0])}`);
      lastId = r.results[0].memoryId as string;
    }
    assert.equal(rows(b.core, 'review').length, 102);
    const repeat = manage(b.core, 'repeat', [createOp('工作协作101', SAMEQ, b.ids[103]!, SAMEQ,
      { validFromMs: 1101 })]);
    assert.equal(repeat.results[0].outcome, 'review', JSON.stringify(repeat.results[0]));
    assert.equal(repeat.results[0].memoryId, lastId, '精确匹配越过前 100 条');
    assert.equal(rows(b.core, 'review').length, 102, '不新增平行候选');
  } finally { b.core.close(); removeRoot(b.root); }
  // 批次幂等 + 事务失败回滚（supersede 关闭候选路径）
  const c = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }, { key: 'e3', text: SAMEQ }]);
  try {
    const oldId = seedOld(c.core, c.ids[0]!);
    const doubt = manage(c.core, 'b2', [createOp('工作协作', SAMEQ, c.ids[1]!, SAMEQ)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    assert.throws(() => manage(c.core, 'b3', [
      supersedeOp(oldId, SAMEQ, c.ids[2]!),
      { ...createOp('另一主题', '用户偏好清晨处理重要工作。', c.ids[2]!, '不存在的引用文本'), opId: 'o2' },
    ]));
    assert.equal(rowOf(c.core, oldId).revision, 1, '失败整批回滚目标未修订');
    assert.equal(rowOf(c.core, pendingId).status, 'review', '失败无半完成关闭');
    const done = manage(c.core, 'b4', [supersedeOp(oldId, SAMEQ, c.ids[2]!)]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.notEqual(rowOf(c.core, pendingId).status, 'review');
    const replay = manage(c.core, 'b4', [supersedeOp(oldId, SAMEQ, c.ids[2]!)]);
    assert.equal(replay.replayed, true);
    assert.equal(rowOf(c.core, oldId).revision, 2, '重放不重复修订');
    assert.equal(rows(c.core, 'review').length, 0);
  } finally { c.core.close(); removeRoot(c.root); }
});

test('HF5-06b exactPending 同键积压 >100 与 owner 去重区间身份', () => {
  // 同键积压（fixture 塑形：101 条异键 review 后归入同一 subjectKey，
  // 模拟旧库同键待确认积压）；目标候选位于第 102 条，补声明须接续。
  const events = [{ key: 'e0', text: OLD }, { key: 'phone', text: '用户目前使用iQOO15手机。' }];
  for (let i = 0; i < 101; i++) {
    events.push({ key: `v${i}`, text: `用户目前使用iQOO${200 + i}手机。` });
  }
  events.push({ key: 'team', text: TEAM });
  const { root, core, ids } = setup(events);
  try {
    const oldId = seedOld(core, ids[0]!);
    const phone = manage(core, 'seed-phone', [{
      ...createOp('手机型号', '用户目前使用iQOO15手机。', ids[1]!, '用户目前使用iQOO15手机。'),
      kind: 'experience',
    }]);
    assert.equal(phone.results[0].outcome, 'applied', JSON.stringify(phone.results[0]));
    for (let i = 0; i < 101; i++) {
      const text = `用户目前使用iQOO${200 + i}手机。`;
      const r = manage(core, `v${i}`, [createOp(`手机型号${i}`, text, ids[2 + i]!, text)]);
      assert.equal(r.results[0].outcome, 'review', `${i}: ${JSON.stringify(r.results[0])}`);
    }
    const doubt = manage(core, 'team', [createOp('团队开发工作方式', TEAM, ids[103]!, TEAM)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    core.db.run(
      "UPDATE memories SET subject_key='团队开发工作方式' WHERE status='review' AND id<>?",
      pendingId);
    const done = manage(core, 'fix', [createOp('团队开发工作方式', TEAM, ids[103]!, TEAM, {
      claim: {
        aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'team_development',
        stance: 'affirm', temporal: 'current', relation: 'coexist',
        relatedMemoryId: oldId, relatedRevision: 1,
      },
    })]);
    // 精确候选位于同键积压第 102 条：接续入口须定位到它（回执指向
    // 原候选并进入统一裁决）；同键积压使发现截断时按既有机制保留
    // review reread，不误报 pending_review_exists、不猜选激活。
    assert.equal(done.results[0].outcome, 'review', JSON.stringify(done.results[0]));
    assert.equal(done.results[0].memoryId, pendingId, '越过前 100 条定位精确候选');
    assert.equal(done.results[0].code, 'fact_claim_insufficient_discovery');
    assert.equal(rowOf(core, pendingId).status, 'review');
    assert.equal(rows(core, 'review').length, 102, '积压候选不受影响');
  } finally { core.close(); removeRoot(root); }
  // owner 候选路径：同文不同有效区间不误合并，精确重复才去重
  const b = setup([
    { key: 'e1', text: '我住在上海' }, { key: 'e2', text: '我现居上海' },
    { key: 'e3', text: '我现居上海' }, { key: 'e4', text: '我现居上海' },
  ]);
  try {
    const cand = (text: string, eventId: number, quote: string, extra: Record<string, unknown> = {}) => ({
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'city', text,
      keywords: [], evidence: 'explicit', reason: 'hf5 owner dedup',
      sources: [{ eventId, quote, role: 'direct' }], ...extra,
    }) as never;
    const A = commitCandidates(b.core.db, b.core.store,
      [cand('用户住在上海', b.ids[0]!, '我住在上海')], { allowedEventIds: new Set(b.ids) })[0]!;
    assert.equal(A.result, 'created', JSON.stringify(A));
    const first = commitCandidates(b.core.db, b.core.store,
      [cand('用户现居上海', b.ids[1]!, '我现居上海', { validFromMs: 1000 })],
      { allowedEventIds: new Set(b.ids) })[0]!;
    assert.equal(first.result, 'review', JSON.stringify(first));
    const second = commitCandidates(b.core.db, b.core.store,
      [cand('用户现居上海', b.ids[2]!, '我现居上海', { validFromMs: 2000 })],
      { allowedEventIds: new Set(b.ids) })[0]!;
    assert.equal(second.result, 'review', JSON.stringify(second));
    assert.notEqual(second.memoryId, first.memoryId, 'owner 同文不同区间不误合并');
    assert.equal(rows(b.core, 'review').length, 2);
    const repeat = commitCandidates(b.core.db, b.core.store,
      [cand('用户现居上海', b.ids[3]!, '我现居上海', { validFromMs: 2000 })],
      { allowedEventIds: new Set(b.ids) })[0]!;
    assert.equal(repeat.result, 'review', JSON.stringify(repeat));
    assert.equal(repeat.memoryId, second.memoryId, 'owner 精确重复去重');
    assert.equal(rows(b.core, 'review').length, 2);
  } finally { b.core.close(); removeRoot(b.root); }
});
