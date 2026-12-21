// S5-M2.1：迁移005 落地后的版本级双时间、时间不确定性、版本关系、冲突身份、
// 来源血缘、召回账本与防回流验证。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates, getMemory } from '../../src/core/memory';
import type { MemoryCandidate } from '../../src/contracts/memory';
import { queryAsOf } from '../../src/core/asof';
import {
  versionState,
  factMatchAt,
  recognitionAt,
  verifyProjection,
} from '../../src/core/version-state';
import {
  recordVersionLink,
  linksFrom,
  conflictIdentityKey,
  recordConflict,
  resolveConflict,
  listConflicts,
  addProvenanceEdge,
  provenanceFrom,
} from '../../src/core/lineage';
import {
  persistPlan,
  findPlan,
  planItems,
  recordVisibility,
  markHostChange,
  injectedVersions,
  recordPlanStatus,
  memoryChangedSince,
  detectSelfRecall,
  contentFingerprint,
} from '../../src/core/recall-ledger';
import { eventClass, isExtractEligible, evidenceIndependence } from '../../src/core/source-class';
import { evidenceSummary } from '../../src/core/evidence-identity';

const DAY = 86_400_000;
const T_OCT = Date.UTC(2026, 9, 1);
const T_NOV = Date.UTC(2026, 10, 1);
const T_DEC = Date.UTC(2026, 11, 1);
const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);

function seed(
  core: Core,
  sourceId: string,
  conversationId: string,
  items: { key: string; text: string; actor?: string; occurredAtMs?: number }[],
): number[] {
  core.store.registerSource({ sourceId, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        sourceId,
        conversationId,
        items.map((e) =>
          envelope(sourceId, conversationId, {
            eventKey: e.key,
            text: e.text,
            actor: (e.actor ?? 'human') as 'human',
            occurredAtMs: e.occurredAtMs,
          }),
        ),
      ),
    ),
  );
  return r.committed.map((c) => c.eventId as number);
}

function cand(over: Partial<MemoryCandidate> & { text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return {
    action: 'create',
    kind: 'fact',
    scope: 'global',
    scopeId: '*',
    subjectKey: 'city',
    keywords: [],
    evidence: 'explicit',
    reason: 'test',
    ...over,
  };
}


/** UmcmError 的 detail 不出现在 message 中：断言错误标识时同时匹配 message 与 detail。 */
function detailOf(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    const err = e as { message?: string; detail?: string };
    return `${err.message ?? ''}|${err.detail ?? ''}`;
  }
  return 'no-throw';
}

/* ------------------------------ T01 同期间纠错 ------------------------------ */

test('T01-01 同期纠错：旧版本记为 erroneous、新版本 user_correction，且旧版本区间被关闭', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, eOld] = seed(core, 'm21-t01', 'c1', [
      { key: 'k1', text: '我现在住在上海', occurredAtMs: T_DEC },
      { key: 'k-old', text: '十一月其实住在杭州', occurredAtMs: T_NOV },
    ]);
    const created = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', validFromMs: T_NOV, sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, eOld!]), nowMs: NOW });
    const id = created[0]!.memoryId!;
    assert.equal(versionState(core.db, id, 1)?.factStatus, 'asserted');

    const revised = commitCandidates(core.db, core.store, [
      cand({
        action: 'revise', targetId: id, expectedRevision: 1, text: '现居杭州',
        validFromMs: T_NOV,
        sources: [{ eventId: eOld!, quote: '十一月其实住在杭州', role: 'correction' }],
      }),
    ], { allowedEventIds: new Set([e1!, eOld!]), nowMs: NOW });
    assert.equal(revised[0]?.result, 'revised');

    const v1 = versionState(core.db, id, 1)!;
    const v2 = versionState(core.db, id, 2)!;
    assert.equal(v1.factStatus, 'erroneous', '被纠错的旧版本必须标记为错误');
    assert.equal(v1.recognizedUntilMs, NOW, '旧版本的认可区间必须关闭');
    assert.equal(v2.factStatus, 'asserted');
    assert.equal(v2.changeKind, 'user_correction');
    assert.equal(v2.recordedMs, NOW, '记录时间必须等于系统实际写入时间');

    const links = linksFrom(core.db, { memoryId: id, revision: 1 });
    assert.ok(links.some((l) => l.linkKind === 'user_correction'), '必须建立 user_correction 版本关系');
    assert.deepEqual(verifyProjection(core.db), [], '当前投影必须与版本状态一致');
  } finally {
    removeRoot(root);
  }
});

test('T01-02 纠错前后的历史还原：记录时间截止在纠错之前时不得提前使用纠错结论', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, eOld] = seed(core, 'm21-t01b', 'c1', [
      { key: 'k1', text: '我现在住在上海', occurredAtMs: T_DEC },
      { key: 'k-old', text: '十一月其实住在杭州', occurredAtMs: T_NOV },
    ]);
    const created = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', validFromMs: T_NOV, sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, eOld!]), nowMs: NOW - 2 * DAY });
    const id = created[0]!.memoryId!;
    commitCandidates(core.db, core.store, [
      cand({
        action: 'revise', targetId: id, expectedRevision: 1, text: '现居杭州', validFromMs: T_NOV,
        sources: [{ eventId: eOld!, quote: '十一月其实住在杭州', role: 'correction' }],
      }),
    ], { allowedEventIds: new Set([e1!, eOld!]), nowMs: NOW });

    const before = queryAsOf(core.db, { asOfMs: T_DEC, recordedAsOfMs: NOW - DAY });
    assert.equal(before.items.length, 1);
    assert.equal(before.items[0]!.textAtAsOf, '现居上海', '纠错之前系统掌握的是旧版本');
    assert.equal(before.items[0]!.recognition, 'recognized');

    const after = queryAsOf(core.db, { asOfMs: T_DEC, recordedAsOfMs: NOW });
    assert.equal(after.items[0]!.textAtAsOf, '现居杭州');
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ T02/T03 双时间与不确定性 ------------------------------ */

test('T02-01 事实时间与记录时间分离：更早的事实、较晚的记录', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, 'm21-t02', 'c1', [{ key: 'k1', text: '十月在杭州', occurredAtMs: T_OCT }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '曾居杭州', validFromMs: T_OCT, validToMs: T_NOV, sources: [{ eventId: e1!, quote: '十月在杭州', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    const st = versionState(core.db, id, 1)!;
    assert.equal(st.factFromMs, T_OCT);
    assert.equal(st.factToMs, T_NOV);
    assert.equal(st.recordedMs, NOW);
    assert.equal(recognitionAt(st, NOW - DAY), 'not_yet_recorded', '记录之前不存在于系统');
    assert.equal(recognitionAt(st, NOW), 'recognized');
    assert.equal(factMatchAt(st, T_OCT + DAY).match, 'definite');
    assert.equal(factMatchAt(st, T_DEC).match, 'excluded', '事实失效后不得再成立');
  } finally {
    removeRoot(root);
  }
});

test('T03-01 两侧时间未知一律 unknown，不得默认在任意时点成立', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, 'm21-t03', 'c1', [{ key: 'k1', text: '我在某地住过' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '曾居住某地', sources: [{ eventId: e1!, quote: '我在某地住过', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!]), nowMs: NOW });
    const st = versionState(core.db, out[0]!.memoryId!, 1)!;
    assert.equal(st.factFromCertainty, 'unknown');
    assert.equal(st.factToCertainty, 'unknown');
    assert.equal(factMatchAt(st, T_OCT).match, 'unknown');
    const strict = queryAsOf(core.db, { asOfMs: T_OCT, recordedAsOfMs: NOW, minMatch: 'definite' });
    assert.equal(strict.items.length, 0, '严格查询不得返回事实时间未知的版本');
    const loose = queryAsOf(core.db, { asOfMs: T_OCT, recordedAsOfMs: NOW });
    assert.equal(loose.items[0]!.factMatch, 'unknown');
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ T04 投影一致性 ------------------------------ */

test('T04-01 当前行投影由版本状态生成且可校验', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, 'm21-t04', 'c1', [{ key: 'k1', text: '现居上海' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', validFromMs: T_NOV, sources: [{ eventId: e1!, quote: '现居上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    assert.deepEqual(verifyProjection(core.db), []);
    core.db.run('UPDATE memories SET valid_to_ms=? WHERE id=?', T_DEC, id);
    const problems = verifyProjection(core.db, id);
    assert.equal(problems.length, 1, '手工改写投影必须被检出');
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ T05 版本关系与冲突 ------------------------------ */

test('T05-01 冲突身份对称且稳定，重复登记不产生新冲突', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, 'm21-t05', 'c1', [
      { key: 'k1', text: '现居上海' },
      { key: 'k2', text: '现居杭州' },
    ]);
    const outA = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', subjectKey: 'city_a', sources: [{ eventId: e1!, quote: '现居上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    const outB = commitCandidates(core.db, core.store, [
      cand({ text: '现居杭州', subjectKey: 'city_b', sources: [{ eventId: e2!, quote: '现居杭州', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    const a = { memoryId: outA[0]!.memoryId!, revision: 1 };
    const b = { memoryId: outB[0]!.memoryId!, revision: 1 };
    const k1 = conflictIdentityKey('global', '*', 'city', a, b).key;
    const k2 = conflictIdentityKey('global', '*', 'city', b, a).key;
    assert.equal(k1, k2, '登记顺序不得改变冲突身份');
    recordConflict(core.db, {
      scope: 'global', scopeId: '*', subjectKey: 'city',
      a, b, conflictKind: 'contradictory_fact', nowMs: NOW,
    });
    recordConflict(core.db, {
      scope: 'global', scopeId: '*', subjectKey: 'city',
      a: b, b: a, conflictKind: 'contradictory_fact', nowMs: NOW + 1,
    });
    const openConflicts = listConflicts(core.db, { status: 'open' });
    assert.equal(openConflicts.length, 1, '同一对版本只存在一个冲突（RB02 自动登记与人工登记同对去重）');
    const storedKey = openConflicts[0]!.conflictKey;
    assert.match(detailOf(() => { recordConflict(core.db, {
      scope: 'global', scopeId: '*', subjectKey: 'city',
      a, b: a, conflictKind: 'contradictory_fact', nowMs: NOW,
    }); }), /conflict_self_reference/);
    const resolved = resolveConflict(core.db, {
      conflictKey: storedKey, status: 'resolved', resolutionKind: 'kept_left',
      resolution: a, resolvedBy: 'owner', nowMs: NOW + 2, note: '人工判定',
    });
    assert.equal(resolved.status, 'resolved');
    assert.match(detailOf(() => { resolveConflict(core.db, {
      conflictKey: storedKey, status: 'dismissed', resolutionKind: 'dismissed_unproven',
      resolvedBy: 'owner', nowMs: NOW + 3,
    }); }), /conflict_already_resolved/);
  } finally {
    removeRoot(root);
  }
});

test('T05-02 版本关系禁止自引用与有向环', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, eOld] = seed(core, 'm21-t05b', 'c1', [
      { key: 'k1', text: '我现在住在上海', occurredAtMs: T_DEC },
      { key: 'k-old', text: '十一月其实住在杭州', occurredAtMs: T_NOV },
    ]);
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', validFromMs: T_NOV, sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, eOld!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    const revised = commitCandidates(core.db, core.store, [
      cand({
        action: 'revise', targetId: id, expectedRevision: 1, text: '现居杭州', validFromMs: T_NOV,
        sources: [{ eventId: eOld!, quote: '十一月其实住在杭州', role: 'correction' }],
      }),
    ], { allowedEventIds: new Set([e1!, eOld!]), nowMs: NOW });
    assert.equal(revised[0]?.result, 'revised');
    const a = { memoryId: id, revision: 1 };
    const b = { memoryId: id, revision: 2 };
    assert.match(detailOf(() => { recordVersionLink(core.db, {
      from: a, to: a, linkKind: 'revises', createdBy: 'test', nowMs: NOW,
    }); }), /version_link_self_reference/);
    // 修订路径已经建立 rev1→rev2 的 revises 关系；此处再登记一次应幂等合并。
    recordVersionLink(core.db, { from: a, to: b, linkKind: 'revises', createdBy: 'test', nowMs: NOW });
    assert.equal(linksFrom(core.db, a).filter((l) => l.linkKind === 'revises').length, 1);
    assert.match(detailOf(() => { recordVersionLink(core.db, {
      from: b, to: a, linkKind: 'supersedes', createdBy: 'test', nowMs: NOW,
    }); }), /version_link_cycle/);
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ E01–E03 来源分类与证据 ------------------------------ */

test('E01-01 自身召回块不得进入提取，且独立性与血缘被记录', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, 'm21-e01', 'c1', [{ key: 'k1', text: '现居上海' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: e1!, quote: '现居上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    const memText = getMemory(core.db, id)!.text;

    // 宿主把注入块原样回灌为一条事件。
    const [eRecall] = seed(core, 'm21-e01', 'c1', [
      { key: 'k-recall', text: `[记忆|fact|global] ${memText}` },
    ]);
    const cls = eventClass(core.db, eRecall!)!;
    assert.equal(cls.originKind, 'umcm_recall_block');
    assert.equal(isExtractEligible(core.db, eRecall!), false);
    assert.equal(evidenceIndependence(core.db, eRecall!).independent, false, '召回派生事件不得视为独立');

    const plain = eventClass(core.db, e1!)!;
    assert.equal(plain.originKind, 'user_message');
    assert.equal(isExtractEligible(core.db, e1!), true);

    // 无分类记录不得默认合格。
    assert.equal(isExtractEligible(core.db, 999999), false);
  } finally {
    removeRoot(root);
  }
});

test('E02-01 召回派生证据不计入独立证据', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, 'm21-e02', 'c1', [{ key: 'k1', text: '现居上海' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: e1!, quote: '现居上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    const [eRecall] = seed(core, 'm21-e02', 'c1', [
      { key: 'k-recall', text: `[记忆|fact|global] ${getMemory(core.db, id)!.text}` },
    ]);
    assert.equal(isExtractEligible(core.db, eRecall!), false, '召回块不得进入提取');
    const derived = commitCandidates(core.db, core.store, [
      cand({
        // 宿主把召回块伪装成真人直接证据：治理层必须识别它是召回派生，不得计为独立证据。
        // 候选同时引用原始真人事件 e1（独立）与召回块 eRecall（派生）：L05 写入复核禁止「直接证据
        // 全部来自召回派生」的新增事实（该拒绝路径由 L05-07/L05-08 覆盖），本用例保留
        // 「派生证据不得计为独立证据」这一断言对象，断言本身未改。
        text: '现居上海（回灌）', subjectKey: 'city_recall', evidence: 'explicit',
        sources: [
          { eventId: e1!, quote: '现居上海', role: 'direct' },
          { eventId: eRecall!, quote: getMemory(core.db, id)!.text, role: 'direct' },
        ],
      }),
    ], { allowedEventIds: new Set([e1!, eRecall!]), nowMs: NOW });
    const summary = evidenceSummary(core.db, derived[0]!.memoryId!, 1);
    assert.ok(summary.recallDerivedEventIds.includes(eRecall!), '必须识别召回派生证据');
    assert.ok(!summary.identities.some((i) => i.eventId === eRecall && !i.recallDerived), '召回派生不得计为独立证据');
  } finally {
    removeRoot(root);
  }
});

test('E03-01 血缘边可查询且禁止自引用', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    addProvenanceEdge(core.db, {
      fromKind: 'memory_version', fromId: 'm1#1', toKind: 'event', toId: '7',
      relation: 'used', nowMs: NOW,
    });
    const edges = provenanceFrom(core.db, 'memory_version', 'm1#1');
    assert.equal(edges.length, 1);
    assert.match(detailOf(() => { addProvenanceEdge(core.db, {
      fromKind: 'event', fromId: '7', toKind: 'event', toId: '7', relation: 'used', nowMs: NOW,
    }); }), /provenance_self_reference/);
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ L01/L02 防回流 ------------------------------ */

test('L01-01 自召回检测同时覆盖标记与账本指纹', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, 'm21-l01', 'c1', [{ key: 'k1', text: '现居上海' }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: e1!, quote: '现居上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!]), nowMs: NOW });
    const m1 = out[0]!.memoryId!;
    const text = '[记忆|fact|global] 现居上海';
    persistPlan(core.db, { inputHash: 'test-input-hash',
      planId: 'p-1', sourceId: 'm21-l01', conversationId: 'c1', turnKey: 't', requestKey: 'r', mode: 'tool',
      blockSha256: 'block', memoryRevision: 1, budget: 100, estimatedTokens: 10, tokenEstimate: 'estimated',
      items: [{
        memoryId: m1, revision: 1,
        contentSha256: contentFingerprint('现居上海'),
        blockSha256: contentFingerprint(text),
        charLen: text.length, estimatedTokens: 5,
      }],
      nowMs: NOW,
    });
    const byMarker = detectSelfRecall(core.db, text);
    assert.equal(byMarker.matched, true);
    assert.ok(byMarker.basis.includes('recall_block_marker'));
    const byFingerprint = detectSelfRecall(core.db, '前缀无关的一行\n现居上海');
    assert.equal(byFingerprint.matched, true, '去掉标记后的同内容也必须命中账本指纹');
    const unrelated = detectSelfRecall(core.db, '完全无关的一句用户输入');
    assert.equal(unrelated.matched, false);
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ V01–V04 召回账本 ------------------------------ */

test('V01-01 同 requestKey 重试幂等；不同指纹必须冲突', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const base = {
      sourceId: 's', conversationId: 'c', turnKey: 't', requestKey: 'r', mode: 'tool' as const,
      blockSha256: 'b1', memoryRevision: 1, budget: 100, estimatedTokens: 10,
      tokenEstimate: 'estimated' as const, items: [], nowMs: NOW,
    };
    const first = persistPlan(core.db, { inputHash: 'test-input-hash', ...base, planId: 'p-1' });
    assert.equal(first.idempotent, false);
    const retry = persistPlan(core.db, { inputHash: 'test-input-hash', ...base, planId: 'p-2' });
    assert.equal(retry.idempotent, true);
    assert.equal(retry.planId, 'p-1', '同轮请求重试不得产生第二个计划');
    assert.match(detailOf(() => { persistPlan(core.db, { inputHash: 'test-input-hash', ...base, planId: 'p-3', blockSha256: 'b2' }); }), /recall_plan_stale/);
    assert.equal(planItems(core.db, 'p-1').length, 0);
    assert.equal(findPlan(core.db, 's', 'c', 'r', 'tool')?.planId, 'p-1');
  } finally {
    removeRoot(root);
  }
});

test('V03-01 可见性：无来源或无证据的可见一律拒绝，宿主压缩后需重新核对', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    persistPlan(core.db, { inputHash: 'test-input-hash',
      planId: 'p-v', sourceId: 's', conversationId: 'c', turnKey: 't', requestKey: 'r', mode: 'tool',
      blockSha256: 'b', memoryRevision: 1, budget: 1, estimatedTokens: 1, tokenEstimate: 'estimated',
      items: [], nowMs: NOW,
    });
    assert.match(detailOf(() => { recordVisibility(core.db, { planId: 'p-v', state: 'visible', source: '  ', nowMs: NOW }); }), /visibility_source_required/);
    assert.match(detailOf(() => { recordVisibility(core.db, { planId: 'p-v', state: 'visible', source: 'host', nowMs: NOW }); }), /visibility_evidence_required/);
    assert.equal(recordVisibility(core.db, {
      planId: 'p-v', state: 'visible', source: 'host', evidence: 'msg:12', nowMs: NOW,
    }).visibilityState, 'visible');
    markHostChange(core.db, { sourceId: 's', conversationId: 'c', kind: 'host_compacted', nowMs: NOW + 1 });
    assert.equal(findPlan(core.db, 's', 'c', 'r', 'tool')?.visibilityState, 'host_compacted');
    assert.match(detailOf(() => { recordVisibility(core.db, {
      planId: 'p-v', state: 'visible', source: 'host', evidence: 'msg:12', nowMs: NOW + 2,
    }); }), /visibility_recheck_required/);
  } finally {
    removeRoot(root);
  }
});

test('V04-01 已注入版本在新版本或时间状态变化后必须重新注入', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, eOld] = seed(core, 'm21-v04', 'c1', [
      { key: 'k1', text: '我现在住在上海', occurredAtMs: T_DEC },
      { key: 'k-old', text: '十一月其实住在杭州', occurredAtMs: T_NOV },
    ]);
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', validFromMs: T_NOV, sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, eOld!]), nowMs: NOW });
    const id = out[0]!.memoryId!;
    persistPlan(core.db, { inputHash: 'test-input-hash',
      planId: 'p-1', sourceId: 'm21-v04', conversationId: 'c1', turnKey: 't', requestKey: 'r', mode: 'tool',
      blockSha256: 'b', memoryRevision: 1, budget: 1, estimatedTokens: 1, tokenEstimate: 'estimated',
      items: [{
        memoryId: id, revision: 1, contentSha256: contentFingerprint('现居上海'),
        blockSha256: 'bb', charLen: 4, estimatedTokens: 1,
      }],
      nowMs: NOW,
    });
    recordPlanStatus(core.db, 'p-1', 'applied', NOW);
    const injected = injectedVersions(core.db, 'm21-v04', 'c1');
    assert.equal(injected.length, 1);
    assert.equal(memoryChangedSince(core.db, id, 1, NOW).changed, false);
    commitCandidates(core.db, core.store, [
      cand({
        action: 'revise', targetId: id, expectedRevision: 1, text: '现居杭州', validFromMs: T_NOV,
        sources: [{ eventId: eOld!, quote: '十一月其实住在杭州', role: 'correction' }],
      }),
    ], { allowedEventIds: new Set([e1!, eOld!]), nowMs: NOW + DAY });
    const changed = memoryChangedSince(core.db, id, 1, NOW);
    assert.equal(changed.changed, true);
    assert.equal(changed.reason, 'new_revision');
  } finally {
    removeRoot(root);
  }
});
