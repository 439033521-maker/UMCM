import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { applyMemoryUpdate, commitCandidates, listPendingConfirmations } from '../../src/core/memory';
import { versionState } from '../../src/core/version-state';

/**
 * Hotfix4 前台语义接续与待确认治理兼容：先 review 的协作语义候选，
 * 补结构化声明后回到同一统一裁决并结束候选；成功修订同步关闭已解决
 * 的精确候选。所有者待确认/user_confirmed/控制不被声明绕过。
 * 合成 fixture，global、真实 fixture 人类事件、collaborative 入口。
 */
const SRC = 'hf4-src';
const CONV = 'c1';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
function seed(core: Core, events: { key: string; text: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, events.map((e, i) =>
    envelope(SRC, CONV, { eventKey: e.key, text: e.text, occurredAtMs: 1000 * (i + 1) })))));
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
    opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*', subjectKey, text,
    reason: 'hf4 test', evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  };
}
type Row = { id: string; subject_key: string; revision: number; text: string; status: string; authority: string };
function rows(core: Core, status: string): Row[] {
  return core.db.all<Row>(
    'SELECT id,subject_key,revision,text,status,authority FROM memories WHERE status=? ORDER BY created_ms,id', status);
}
function openConflicts(core: Core): number {
  return core.db.get<{ n: number }>("SELECT COUNT(*) n FROM memory_conflicts WHERE status='open'")?.n ?? 0;
}
const OLD = '用户在独立开发时倾向于独自完成任务。';
const TEAM = '用户在团队开发时倾向于与伙伴完成任务。';
const SAMEQ = '用户在独立开发时倾向于与伙伴完成任务。';
function coexistClaim(oldId: string, relatedRevision = 1) {
  return {
    aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'team_development',
    stance: 'affirm', temporal: 'current', relation: 'coexist',
    relatedMemoryId: oldId, relatedRevision,
  };
}
function setup(events: { key: string; text: string }[]) {
  const root = tempRoot(); const core = openCore(root);
  const ids = seed(core, events);
  return { root, core, ids };
}
function seedOld(core: Core, e1: number, text = OLD, key = '独立开发工作方式'): string {
  const first = manage(core, 'seed', [{ ...createOp(key, text, e1, text), kind: 'experience' }]);
  assert.equal(first.results[0].outcome, 'applied', JSON.stringify(first.results[0]));
  return first.results[0].memoryId as string;
}

test('HF4-A01 直接 valid coexist：两 active 无 review（Hotfix3 行为保留）', () => {
  const { root, core, ids } = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: TEAM }]);
  try {
    const oldId = seedOld(core, ids[0]!);
    const r = manage(core, 'b2', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM,
      { claim: coexistClaim(oldId) })]);
    assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
    assert.equal(rows(core, 'active').length, 2);
    assert.equal(rows(core, 'review').length, 0);
    assert.equal(listPendingConfirmations(core.db, {}).length, 0);
    assert.equal(openConflicts(core), 0);
  } finally { core.close(); removeRoot(root); }
});

test('HF4-A02 无声明 review→同候选补 coexist：原候选接续激活，待确认/冲突结束', () => {
  const { root, core, ids } = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: TEAM }]);
  try {
    const oldId = seedOld(core, ids[0]!);
    const doubt = manage(core, 'b2', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    assert.equal(doubt.results[0].relatedMemoryId, oldId);
    assert.equal(doubt.results[0].relatedRevision, 1);
    assert.equal(doubt.results[0].nextStep, 'correct_or_supersede_target', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    assert.equal(rows(core, 'active').length, 1);
    assert.equal(listPendingConfirmations(core.db, {}).length, 1);
    // 同候选 key/正文/证据补声明（不换 key、不建平行记录）
    const done = manage(core, 'b3', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM,
      { claim: coexistClaim(oldId) })]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(done.results[0].memoryId, pendingId, '复用原候选 ID');
    assert.equal(done.results[0].state, 'active');
    assert.equal(done.results[0].nextStep, 'none');
    const actives = rows(core, 'active');
    assert.equal(actives.length, 2);
    assert.ok(actives.some((a) => a.id === oldId && a.revision === 1 && a.text === OLD));
    const activated = actives.find((a) => a.id === pendingId);
    assert.equal(activated?.text, TEAM);
    assert.equal(activated?.authority, 'inferred', '协作 authority，不伪装 user_confirmed');
    assert.equal(rows(core, 'review').length, 0);
    assert.equal(listPendingConfirmations(core.db, {}).length, 0, '正式待确认列表不再显示未处理');
    assert.equal(openConflicts(core), 0, '未决冲突结束');
    // 最新 claim 写入候选版本状态
    const note = versionState(core.db, pendingId, 1)?.note ?? '';
    assert.match(note, /team_development/);
    assert.equal(versionState(core.db, pendingId, 1)?.factStatus, 'asserted');
  } finally { core.close(); removeRoot(root); }
});

test('HF4-A03 review→supersede/change：目标 rev+1 单 current，精确候选结束旧版保留', () => {
  const { root, core, ids } = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }]);
  try {
    const oldId = seedOld(core, ids[0]!);
    const doubt = manage(core, 'b2', [createOp('独立开发协作方式', SAMEQ, ids[1]!, SAMEQ)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    const done = manage(core, 'b3', [{
      opId: 'o1', action: 'supersede', targetId: oldId, expectedRevision: 1,
      scope: 'global', scopeId: '*', subjectKey: '独立开发工作方式', text: SAMEQ,
      reason: 'foreground declared change',
      evidenceRefs: [{ eventId: ids[1]!, quote: SAMEQ, role: 'direct' }],
      claim: {
        aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'independent_development',
        stance: 'affirm', temporal: 'current', relation: 'change',
        relatedMemoryId: oldId, relatedRevision: 1,
      },
    }]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(done.results[0].memoryId, oldId);
    assert.equal(done.results[0].revision, 2);
    const actives = rows(core, 'active');
    assert.equal(actives.length, 1);
    assert.equal(actives[0]?.text, SAMEQ);
    assert.equal(rows(core, 'review').length, 0, '原候选不再待确认');
    assert.equal(listPendingConfirmations(core.db, {}).length, 0);
    assert.equal(openConflicts(core), 0);
    // 候选不物理删除，状态已结束且可追溯；旧版保留
    const cand = core.db.get<Row>('SELECT id,subject_key,revision,text,status,authority FROM memories WHERE id=?', pendingId);
    assert.ok(cand !== undefined && cand.status !== 'review', JSON.stringify(cand));
    const rev1 = core.db.get<{ text: string }>(
      'SELECT text FROM memory_revisions WHERE memory_id=? AND revision=1', oldId);
    assert.equal(rev1?.text, OLD);
    assert.equal(versionState(core.db, oldId, 1)?.factStatus, 'superseded');
  } finally { core.close(); removeRoot(root); }
});

test('HF4-A04 review→correct/correction：目标 rev+1 旧版 erroneous，候选结束', () => {
  const { root, core, ids } = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }]);
  try {
    const oldId = seedOld(core, ids[0]!);
    const doubt = manage(core, 'b2', [createOp('独立开发协作方式', SAMEQ, ids[1]!, SAMEQ)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const done = manage(core, 'b3', [{
      opId: 'o1', action: 'correct', targetId: oldId, expectedRevision: 1,
      scope: 'global', scopeId: '*', subjectKey: '独立开发工作方式', text: SAMEQ,
      reason: 'foreground declared correction',
      evidenceRefs: [{ eventId: ids[1]!, quote: SAMEQ, role: 'correction' }],
      claim: {
        aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'independent_development',
        stance: 'affirm', temporal: 'current', relation: 'correction',
        relatedMemoryId: oldId, relatedRevision: 1,
      },
    }]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(done.results[0].revision, 2);
    assert.equal(rows(core, 'active').length, 1);
    assert.equal(rows(core, 'review').length, 0);
    assert.equal(listPendingConfirmations(core.db, {}).length, 0);
    assert.equal(versionState(core.db, oldId, 1)?.factStatus, 'erroneous');
  } finally { core.close(); removeRoot(root); }
});

test('HF4-A05 同事实 review→补 same_fact 声明：复用目标无重复，候选确定关闭', () => {
  const claim = {
    entityKey: 'user', aspectKey: 'residence', objectKey: 'shanghai',
    qualifierKey: null, stance: 'affirm',
  };
  const { root, core, ids } = setup([
    { key: 'e1', text: '用户目前居住在上海。' }, { key: 'e2', text: '用户现居上海。' },
  ]);
  try {
    const first = manage(core, 'seed', [{
      ...createOp('居住城市', '用户目前居住在上海。', ids[0]!, '用户目前居住在上海。', { claim }),
      kind: 'experience',
    }]);
    assert.equal(first.results[0].outcome, 'applied', JSON.stringify(first.results[0]));
    const oldId = first.results[0].memoryId as string;
    const doubt = manage(core, 'b2', [createOp('居住地点', '用户现居上海。', ids[1]!, '用户现居上海。')]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    const done = manage(core, 'b3', [createOp('居住地点', '用户现居上海。', ids[1]!, '用户现居上海。', {
      claim: { ...claim, relation: 'same_fact', relatedMemoryId: oldId, relatedRevision: 1 },
    })]);
    assert.equal(done.results[0].outcome, 'noop', JSON.stringify(done.results[0]));
    assert.equal(done.results[0].memoryId, oldId);
    assert.equal(done.results[0].nextStep, 'use_existing');
    assert.equal(rows(core, 'active').length, 1, '无并列 active');
    assert.equal(rows(core, 'review').length, 0, '候选同步关闭');
    assert.equal(listPendingConfirmations(core.db, {}).length, 0);
    const cand = core.db.get<Row>('SELECT id,subject_key,revision,text,status,authority FROM memories WHERE id=?', pendingId);
    assert.ok(cand !== undefined && cand.status !== 'review');
  } finally { core.close(); removeRoot(root); }
});

test('HF4-A06 同限定错误 coexist 无依据：不激活，候选保留 review', () => {
  const { root, core, ids } = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }]);
  try {
    const oldId = seedOld(core, ids[0]!);
    const doubt = manage(core, 'b2', [createOp('独立开发协作方式', SAMEQ, ids[1]!, SAMEQ)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    const bad = manage(core, 'b3', [createOp('独立开发协作方式', SAMEQ, ids[1]!, SAMEQ,
      { claim: coexistClaim(oldId) })]);
    assert.equal(bad.results[0].outcome, 'review', JSON.stringify(bad.results[0]));
    assert.equal(rows(core, 'active').length, 1);
    assert.equal(rows(core, 'active')[0]?.id, oldId);
    assert.equal(rows(core, 'review').length, 1);
    assert.equal(rows(core, 'review')[0]?.id, pendingId, '不新增平行候选');
    assert.equal(listPendingConfirmations(core.db, {}).length, 1);
  } finally { core.close(); removeRoot(root); }
});

test('HF4-A07 过期/不存在 related、不同正文同 key：不误激活不误闭合', () => {
  const { root, core, ids } = setup([
    { key: 'e1', text: OLD }, { key: 'e2', text: TEAM },
    { key: 'e3', text: '用户在团队开发时倾向于独自完成任务。' },
  ]);
  try {
    const oldId = seedOld(core, ids[0]!);
    const doubt = manage(core, 'b2', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const pendingId = doubt.results[0].memoryId as string;
    const stale = manage(core, 'b3', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM,
      { claim: coexistClaim(oldId, 99) })]);
    assert.equal(stale.results[0].outcome, 'review', JSON.stringify(stale.results[0]));
    assert.equal(rows(core, 'active').length, 1);
    const missing = manage(core, 'b4', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM,
      { claim: coexistClaim('mem_does_not_exist') })]);
    assert.equal(missing.results[0].outcome, 'review', JSON.stringify(missing.results[0]));
    assert.equal(rows(core, 'active').length, 1);
    const diffText = manage(core, 'b5', [createOp('团队开发工作方式',
      '用户在团队开发时倾向于独自完成任务。', ids[2]!, '用户在团队开发时倾向于独自完成任务。',
      { claim: coexistClaim(oldId) })]);
    assert.equal(diffText.results[0].outcome, 'review', JSON.stringify(diffText.results[0]));
    assert.equal(rows(core, 'active').length, 1, '不同正文不得借候选激活');
    assert.equal(rows(core, 'review').length, 1);
    assert.equal(rows(core, 'review')[0]?.id, pendingId);
    assert.equal(rows(core, 'review')[0]?.text, TEAM, '原候选正文未被改写');
    assert.equal(listPendingConfirmations(core.db, {}).length, 1);
  } finally { core.close(); removeRoot(root); }
});

test('HF4-A08 user_confirmed 与所有者待确认不被语义声明绕过', () => {
  // user_confirmed 旧事实：候选 review 后补 change/coexist 声明仍 user_decision
  const a = setup([{ key: 'e1', text: '我长期住在临江市' }, { key: 'e2', text: '我已经搬到望海市长期住了' }]);
  try {
    const explicit = applyMemoryUpdate(a.core.db, a.core.store, {
      action: 'create', sourceId: SRC, operationId: 'exp1', scope: 'global', scopeId: '*',
      kind: 'fact', subjectKey: 'seed_home_city', text: '用户长期住在临江市', userAuthorized: true,
      restoreEpoch: a.core.store.restoreEpoch(),
      evidenceRefs: [{ eventId: a.ids[0]!, quote: '我长期住在临江市', role: 'direct' }],
    } as never, { owner: false });
    const doubt = manage(a.core, 'b1', [createOp('current_residence', '用户长期住在望海市',
      a.ids[1]!, '我已经搬到望海市长期住了')]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    assert.equal(doubt.results[0].code, 'user_confirmed_protected');
    const retry = manage(a.core, 'b2', [createOp('current_residence', '用户长期住在望海市',
      a.ids[1]!, '我已经搬到望海市长期住了', {
        claim: {
          aspectKey: 'residence', objectKey: 'wanghai', qualifierKey: null, stance: 'affirm',
          relation: 'change', relatedMemoryId: explicit.memoryId, relatedRevision: 1,
        },
      })]);
    assert.equal(retry.results[0].outcome, 'review', JSON.stringify(retry.results[0]));
    assert.equal(retry.results[0].nextStep, 'user_decision');
    assert.equal(rows(a.core, 'active').length, 1);
    assert.equal(rows(a.core, 'active')[0]?.text, '用户长期住在临江市');
    assert.equal(listPendingConfirmations(a.core.db, {}).length, 1);
  } finally { a.core.close(); removeRoot(a.root); }
  // 所有者候选路径待确认（commitCandidates）：协作补声明不得激活
  const b = setup([{ key: 'e1', text: '我住在上海' }, { key: 'e2', text: '我现居上海' }]);
  try {
    const cand = (subjectKey: string, text: string, eventId: number, quote: string) => ({
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey, text,
      keywords: [], evidence: 'explicit', reason: 'hf4 owner pending',
      sources: [{ eventId, quote, role: 'direct' }],
    }) as never;
    const A = commitCandidates(b.core.db, b.core.store,
      [cand('city', '用户住在上海', b.ids[0]!, '我住在上海')],
      { allowedEventIds: new Set(b.ids) })[0]!;
    const syn = commitCandidates(b.core.db, b.core.store,
      [cand('city', '用户现居上海', b.ids[1]!, '我现居上海')],
      { allowedEventIds: new Set(b.ids) })[0]!;
    assert.equal(syn.result, 'review', JSON.stringify(syn));
    const retry = manage(b.core, 'b1', [createOp('city', '用户现居上海', b.ids[1]!, '我现居上海', {
      claim: {
        entityKey: 'user', aspectKey: 'residence', objectKey: 'shanghai', qualifierKey: null,
        stance: 'affirm', relation: 'coexist', relatedMemoryId: A.memoryId, relatedRevision: 1,
      },
    })]);
    assert.equal(retry.results[0].outcome, 'review', JSON.stringify(retry.results[0]));
    assert.equal(retry.results[0].nextStep, 'user_decision');
    assert.equal(rows(b.core, 'active').length, 1);
    assert.equal(listPendingConfirmations(b.core.db, {}).length, 1, '所有者待确认保留原治理');
  } finally { b.core.close(); removeRoot(b.root); }
});

test('HF4-A09 两独立候选只结束精确一个；重复批次幂等；不同内容同 key 不误关', () => {
  const { root, core, ids } = setup([
    { key: 'e1', text: OLD }, { key: 'e2', text: TEAM }, { key: 'e3', text: SAMEQ },
  ]);
  try {
    const oldId = seedOld(core, ids[0]!);
    const d1 = manage(core, 'b2', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM)]);
    assert.equal(d1.results[0].outcome, 'review', JSON.stringify(d1.results[0]));
    const d2 = manage(core, 'b3', [createOp('独立开发协作方式', SAMEQ, ids[2]!, SAMEQ)]);
    assert.equal(d2.results[0].outcome, 'review', JSON.stringify(d2.results[0]));
    assert.equal(rows(core, 'review').length, 2);
    const done = manage(core, 'b4', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM,
      { claim: coexistClaim(oldId) })]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(done.results[0].memoryId, d1.results[0].memoryId);
    assert.equal(rows(core, 'active').length, 2);
    assert.equal(rows(core, 'review').length, 1, '另一候选不误关闭');
    assert.equal(rows(core, 'review')[0]?.id, d2.results[0].memoryId);
    assert.equal(listPendingConfirmations(core.db, {}).length, 1);
    // 同 batchId 重放幂等：不重复激活/不改状态
    const replay = manage(core, 'b4', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM,
      { claim: coexistClaim(oldId) })]);
    assert.equal(replay.replayed, true);
    assert.equal(rows(core, 'active').length, 2);
    assert.equal(rows(core, 'review').length, 1);
    // 不同内容同 key（已激活 key）不误关剩余候选
    const other = manage(core, 'b5', [createOp('独立开发协作方式', TEAM, ids[1]!, TEAM,
      { claim: coexistClaim(oldId) })]);
    assert.equal(other.results[0].outcome, 'review', JSON.stringify(other.results[0]));
    assert.equal(rows(core, 'review').length, 1);
    assert.equal(rows(core, 'review')[0]?.id, d2.results[0].memoryId);
  } finally { core.close(); removeRoot(root); }
});

test('HF4-A10 事务失败整批回滚无半完成；成功后重启读回一致', () => {
  const { root, core, ids } = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: TEAM }]);
  let pendingId = '';
  let oldId = '';
  try {
    oldId = seedOld(core, ids[0]!);
    const doubt = manage(core, 'b2', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    pendingId = doubt.results[0].memoryId as string;
    // 同批第二项证据引用不实硬失败：第一项接续不得半完成
    assert.throws(() => manage(core, 'b3', [
      createOp('团队开发工作方式', TEAM, ids[1]!, TEAM, { claim: coexistClaim(oldId) }),
      {
        ...createOp('另一主题', '用户偏好清晨处理重要工作。', ids[1]!, '不存在的引用文本'),
        opId: 'o2',
      },
    ]));
    assert.equal(rows(core, 'active').length, 1, '失败无半完成激活');
    assert.equal(rows(core, 'review').length, 1);
    assert.equal(rows(core, 'review')[0]?.id, pendingId);
    assert.equal(listPendingConfirmations(core.db, {}).length, 1);
    const done = manage(core, 'b4', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM,
      { claim: coexistClaim(oldId) })]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
  } finally { core.close(); }
  const reopened = openCore(root);
  try {
    assert.equal(rows(reopened, 'active').length, 2, '重启后 active 一致');
    assert.equal(rows(reopened, 'review').length, 0);
    assert.equal(listPendingConfirmations(reopened.db, {}).length, 0);
    assert.equal(openConflicts(reopened), 0);
    const activated = rows(reopened, 'active').find((r) => r.id === pendingId);
    assert.equal(activated?.text, TEAM);
    assert.match(versionState(reopened.db, pendingId, 1)?.note ?? '', /team_development/);
    // 重启后同批次重放仍幂等
    const replay = manage(reopened, 'b4', [createOp('团队开发工作方式', TEAM, ids[1]!, TEAM,
      { claim: coexistClaim(oldId) })]);
    assert.equal(replay.replayed, true);
    assert.equal(rows(reopened, 'active').length, 2);
  } finally { reopened.close(); removeRoot(root); }
});

test('HF4-A11 review→create 补 change 声明接续：目标 rev+1，候选结束', () => {
  const { root, core, ids } = setup([{ key: 'e1', text: OLD }, { key: 'e2', text: SAMEQ }]);
  try {
    const oldId = seedOld(core, ids[0]!);
    const doubt = manage(core, 'b2', [createOp('独立开发协作方式', SAMEQ, ids[1]!, SAMEQ)]);
    assert.equal(doubt.results[0].outcome, 'review', JSON.stringify(doubt.results[0]));
    const done = manage(core, 'b3', [createOp('独立开发协作方式', SAMEQ, ids[1]!, SAMEQ, {
      claim: {
        aspectKey: 'work_style', objectKey: 'collaborative', qualifierKey: 'independent_development',
        stance: 'affirm', temporal: 'current', relation: 'change',
        relatedMemoryId: oldId, relatedRevision: 1,
      },
    })]);
    assert.equal(done.results[0].outcome, 'applied', JSON.stringify(done.results[0]));
    assert.equal(done.results[0].memoryId, oldId);
    assert.equal(done.results[0].revision, 2);
    assert.equal(rows(core, 'active').length, 1);
    assert.equal(rows(core, 'review').length, 0);
    assert.equal(listPendingConfirmations(core.db, {}).length, 0);
    assert.equal(openConflicts(core), 0);
  } finally { core.close(); removeRoot(root); }
});
