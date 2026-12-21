import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates, getMemory, conflictKey, memoryView } from '../../src/core/memory';
import type { MemoryCandidate } from '../../src/contracts/memory';
import { queryMemoriesAsOf } from '../../src/core/asof';
import { evidenceSummary, governanceWeight } from '../../src/core/evidence-identity';
import { revokeDerivedForEvent } from '../../src/core/revoke';
import { factValidAt, recordedBy, memoryEligible } from '../../src/core/validity';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../../src/core/extract';
import { ScriptedModelClient } from '../../src/runtime/model';

// S5-M2：双时间语义、事实生命周期、独立证据身份与证据变化重评。
// 全部能力均基于冻结的 schema001–004 实现，不依赖 migration 005。

const DAY = 86_400_000;
const T_OCT = Date.UTC(2026, 9, 1); // 2026-10-01
const T_NOV = Date.UTC(2026, 10, 1); // 2026-11-01
const T_DEC = Date.UTC(2026, 11, 1); // 2026-12-01
const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);

const CFG: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0, maxAutoRetries: 1 };

function seed(core: Core, sourceId: string, conversationId: string, items: { key: string; text: string; actor?: string; occurredAtMs?: number }[]): number[] {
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

/* ------------------------------ T06 时间语义 ------------------------------ */

test('T06-01 事实区间为半开 [from, to)：边界时点不成立', () => {
  const row = { valid_from_ms: T_OCT, valid_to_ms: T_NOV };
  assert.equal(factValidAt(row, T_OCT - 1), false);
  assert.equal(factValidAt(row, T_OCT), true);
  assert.equal(factValidAt(row, T_NOV - 1), true);
  assert.equal(factValidAt(row, T_NOV), false, '终点时点已失效（半开）');
  assert.equal(factValidAt({ valid_from_ms: null, valid_to_ms: null }, T_DEC), true, '未知边界视为开放区间');
});

test('T06-02 记录时间与事实时间分离：晚创建的记忆在早时点不可见', () => {
  assert.equal(recordedBy({ created_ms: T_DEC }, T_NOV), false);
  assert.equal(recordedBy({ created_ms: T_DEC }, T_DEC), true);
});

test('T06-03 memoryEligible 的 asOf 参数只改变判定时点，不改变缺省行为', () => {
  const row = {
    id: 'm', scope: 'global', scope_id: '*', kind: 'fact', subject_key: 'k', text: 't', keywords_json: '[]',
    status: 'active', evidence: 'explicit', revision: 1, pinned: 0, auto_recall: 1, authority: 'inferred',
    source_required: 1, valid_from_ms: T_NOV, valid_to_ms: null, created_ms: T_DEC, updated_ms: T_DEC, basis_event_id: null,
  };
  assert.equal(memoryEligible(row, 'auto_recall', T_DEC), true);
  assert.equal(memoryEligible(row, 'auto_recall', T_OCT), false, '事实尚未生效');
  assert.equal(memoryEligible(row, 'auto_recall', T_DEC, T_NOV), false, 'asOf 早于记录时间：系统当时尚未获知');
  assert.equal(memoryEligible(row, 'auto_recall', T_DEC, T_DEC), true);
});

/* ------------------------------ T09 历史事实 ------------------------------ */

test('T09-01 事实时间更早的同 key 候选写为历史事实（superseded + 事实区间），不覆盖现行事实', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, 'm2-a', 'c1', [
      { key: 'k1', text: '我现在住在上海', occurredAtMs: T_NOV },
      { key: 'k2', text: '我以前住在杭州', occurredAtMs: T_NOV },
    ]);
    const first = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }], validFromMs: T_NOV }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    assert.equal(first[0]?.result, 'created');
    const activeId = first[0]!.memoryId!;

    const second = commitCandidates(core.db, core.store, [
      cand({ text: '曾居杭州', sources: [{ eventId: e2!, quote: '我以前住在杭州', role: 'direct' }], validFromMs: T_OCT }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    assert.equal(second[0]?.result, 'historical', '更早的事实不得当作未解决冲突');
    assert.equal(second[0]?.reason, 'historical_fact_before_active');

    const hist = getMemory(core.db, second[0]!.memoryId!)!;
    assert.equal(hist.status, 'superseded');
    assert.equal(hist.auto_recall, 0);
    assert.equal(hist.valid_from_ms, T_OCT);
    assert.equal(hist.valid_to_ms, T_NOV, '历史事实区间终点为后继事实的生效时间');
    assert.equal(core.db.get('SELECT 1 FROM memory_fts WHERE memory_id=?', hist.id), undefined, '历史事实不进入自动召回索引');

    const active = getMemory(core.db, activeId)!;
    assert.equal(active.status, 'active');
    assert.equal(active.text, '现居上海');
    assert.equal(active.revision, 1, '现行事实不得被历史事实改动');
  } finally {
    removeRoot(root);
  }
});

test('T09-02 事实时间未知时保持 review，并给出稳定冲突身份', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, 'm2-b', 'c1', [
      { key: 'k1', text: '我现在住在上海', occurredAtMs: T_NOV },
      { key: 'k2', text: '我住在广州', occurredAtMs: T_NOV },
    ]);
    const first = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }], validFromMs: T_NOV }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    const activeId = first[0]!.memoryId!;

    const conflict = cand({ text: '现居广州', sources: [{ eventId: e2!, quote: '我住在广州', role: 'direct' }] });
    const r1 = commitCandidates(core.db, core.store, [conflict], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    const r2 = commitCandidates(core.db, core.store, [conflict], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW + DAY });
    assert.equal(r1[0]?.result, 'review', '事实时间未知不得猜测为历史事实');
    assert.equal(r2[0]?.result, 'review');
    assert.ok(r1[0]?.conflictKey?.startsWith('ck-'));
    assert.equal(r1[0]?.conflictKey, r2[0]?.conflictKey, '同一冲突在重复导入下必须得到同一身份');
    assert.equal(getMemory(core.db, activeId)?.status, 'active');
    // 身份由业务内容决定，与随机 memory id 无关
    assert.equal(r1[0]?.conflictKey, conflictKey('global', '*', 'city', '现居上海', '现居广州'));
    assert.notEqual(r1[0]?.conflictKey, conflictKey('global', '*', 'city', '现居上海', '现居深圳'));
  } finally {
    removeRoot(root);
  }
});

test('T09-03 现行事实生效时间未知时不得把更早候选判定为历史事实', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, 'm2-c', 'c1', [
      { key: 'k1', text: '我现在住在上海', occurredAtMs: T_NOV },
      { key: 'k2', text: '我以前住在杭州', occurredAtMs: T_NOV },
    ]);
    commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '曾居杭州', sources: [{ eventId: e2!, quote: '我以前住在杭州', role: 'direct' }], validFromMs: T_OCT }),
    ], { allowedEventIds: new Set([e1!, e2!]), nowMs: NOW });
    assert.equal(out[0]?.result, 'review');
  } finally {
    removeRoot(root);
  }
});

test('T09-04 事实区间不自洽（终点不晚于起点）一律拒绝，不做修正', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, 'm2-d', 'c1', [{ key: 'k1', text: '我住在上海', occurredAtMs: T_NOV }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }], validFromMs: T_NOV, validToMs: T_NOV }),
    ], { allowedEventIds: new Set([e1!]), nowMs: NOW });
    assert.equal(out[0]?.result, 'rejected');
    assert.equal(out[0]?.reason, 'invalid_validity_interval');
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ T10 乱序导入 ------------------------------ */

test('T10-01 延迟导入的更早事实按历史事实落库；未提供事实时间时维持 stale_evidence 拒绝', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, eOld, eLate] = seed(core, 'm2-e', 'c1', [
      { key: 'k1', text: '我现在住在上海', occurredAtMs: T_NOV },
      { key: 'k-old', text: '我十月住在杭州', occurredAtMs: T_OCT },
      { key: 'k-late', text: '我十月还住在苏州', occurredAtMs: T_OCT },
    ]);
    const created = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }], validFromMs: T_NOV }),
    ], { allowedEventIds: new Set([e1!, eOld!, eLate!]), nowMs: NOW });
    const targetId = created[0]!.memoryId!;

    const stale = commitCandidates(core.db, core.store, [
      cand({
        action: 'revise', targetId, expectedRevision: 1, text: '曾居杭州',
        sources: [{ eventId: eOld!, quote: '我十月住在杭州', role: 'correction' }],
      }),
    ], { allowedEventIds: new Set([e1!, eOld!, eLate!]), nowMs: NOW });
    assert.equal(stale[0]?.result, 'rejected');
    assert.equal(stale[0]?.reason, 'stale_evidence', '未给出事实时间时保持冻结基线行为');

    const historical = commitCandidates(core.db, core.store, [
      cand({
        action: 'revise', targetId, expectedRevision: 1, text: '曾居苏州', validFromMs: T_OCT,
        sources: [{ eventId: eLate!, quote: '我十月还住在苏州', role: 'correction' }],
      }),
    ], { allowedEventIds: new Set([e1!, eOld!, eLate!]), nowMs: NOW });
    assert.equal(historical[0]?.result, 'historical');
    assert.equal(historical[0]?.reason, 'historical_fact_before_target');
    assert.equal(getMemory(core.db, targetId)?.revision, 1, '现行事实不得被更早的证据改写');
    const hist = getMemory(core.db, historical[0]!.memoryId!)!;
    assert.equal(hist.status, 'superseded');
    assert.equal(hist.valid_from_ms, T_OCT);
    assert.equal(hist.valid_to_ms, T_NOV);
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ T06/T10 历史时点查询 ------------------------------ */

test('T06-04 as-of 查询按事实时间与记录时间两个维度分别判定', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, 'm2-f', 'c1', [
      { key: 'k1', text: '我现在住在上海', occurredAtMs: T_NOV },
      { key: 'k2', text: '我以前住在杭州', occurredAtMs: T_NOV },
      { key: 'k3', text: '我改住北京了', occurredAtMs: T_DEC },
    ]);
    const created = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }], validFromMs: T_NOV }),
    ], { allowedEventIds: new Set([e1!, e2!, e3!]), nowMs: NOW });
    const activeId = created[0]!.memoryId!;
    const hist = commitCandidates(core.db, core.store, [
      cand({ text: '曾居杭州', sources: [{ eventId: e2!, quote: '我以前住在杭州', role: 'direct' }], validFromMs: T_OCT }),
    ], { allowedEventIds: new Set([e1!, e2!, e3!]), nowMs: NOW });
    const histId = hist[0]!.memoryId!;

    const oct = queryMemoriesAsOf(core.db, { asOfMs: T_OCT + DAY });
    assert.deepEqual(oct.map((m) => m.memoryId), [histId], '10 月时点只有历史事实成立');
    const nov = queryMemoriesAsOf(core.db, { asOfMs: T_NOV + DAY });
    assert.deepEqual(nov.map((m) => m.memoryId), [activeId], '11 月时点历史事实已失效');

    // 记录时间维度：12 月才入库的历史事实，在 11 月的系统视角下并不存在
    const unknownThen = queryMemoriesAsOf(core.db, { asOfMs: T_OCT + DAY, recordedAsOfMs: T_NOV });
    assert.deepEqual(unknownThen, [], '系统当时尚未获知该事实（记录时间维度）');

    // 记录时间：修订后，as-of 早于修订时刻应还原旧 revision 文本
    const revised = commitCandidates(core.db, core.store, [
      cand({
        action: 'revise', targetId: activeId, expectedRevision: 1, text: '现居北京',
        sources: [{ eventId: e3!, quote: '我改住北京了', role: 'correction' }],
      }),
    ], { allowedEventIds: new Set([e1!, e2!, e3!]), nowMs: NOW + DAY });
    assert.equal(revised[0]?.result, 'revised');
    const beforeRevise = queryMemoriesAsOf(core.db, { asOfMs: T_DEC, recordedAsOfMs: NOW + 1 });
    const row = beforeRevise.find((m) => m.memoryId === activeId)!;
    assert.equal(row.revisionAtAsOf, 1);
    assert.equal(row.textAtAsOf, '现居上海', 'as-of 必须还原系统当时掌握的文本');
    assert.equal(row.currentRevision, 2);
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ T11 独立证据身份 ------------------------------ */

test('T11-01 跨来源重复导入的同一份证据只计一次；发生时间不同则仍视为独立', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [a] = seed(core, 'm2-g1', 'c1', [{ key: 'k1', text: '我住在上海', occurredAtMs: T_NOV }]);
    const [b] = seed(core, 'm2-g2', 'c1', [{ key: 'k1', text: '我住在上海', occurredAtMs: T_NOV }]);
    const [c] = seed(core, 'm2-g3', 'c1', [{ key: 'k1', text: '我住在上海', occurredAtMs: T_DEC }]);
    const out = commitCandidates(core.db, core.store, [
      cand({
        text: '现居上海',
        sources: [
          { eventId: a!, quote: '我住在上海', role: 'direct' },
          { eventId: b!, quote: '我住在上海', role: 'direct' },
          { eventId: c!, quote: '我住在上海', role: 'direct' },
        ],
      }),
    ], { allowedEventIds: new Set([a!, b!, c!]), nowMs: NOW });
    assert.equal(out[0]?.result, 'created');
    const summary = evidenceSummary(core.db, out[0]!.memoryId!, 1);
    assert.equal(summary.total, 3);
    assert.equal(summary.independent, 2, '内容与发生时间均相同的重复导入只算一份证据');
    assert.deepEqual(summary.duplicateEventIds, [b!]);
    assert.equal(summary.evidenceOccurredMaxMs, T_DEC, '证据发生时间不等于事实生效时间，只作统计');
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ T13 证据变化重评 ------------------------------ */

test('T13-01 真人直接证据被撤销后，仅剩 support 的证据组不得继续支撑 active 事实', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [human, assistant] = seed(core, 'm2-h', 'c1', [
      { key: 'k1', text: '我住在上海', occurredAtMs: T_NOV },
      { key: 'k2', text: '好的，已记下您住在上海', actor: 'assistant', occurredAtMs: T_NOV },
    ]);
    const created = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: human!, quote: '我住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([human!, assistant!]), nowMs: NOW });
    const memoryId = created[0]!.memoryId!;
    // 第二组证据只含 support（助手回执），形成独立证据组
    const appended = commitCandidates(core.db, core.store, [
      cand({
        text: '现居上海', evidence: 'tentative',
        sources: [{ eventId: assistant!, quote: '好的，已记下您住在上海', role: 'support' }],
      }),
    ], { allowedEventIds: new Set([human!, assistant!]), nowMs: NOW });
    assert.equal(appended[0]?.result, 'appended');

    const result = revokeDerivedForEvent(core.db, core.store, human!, NOW);
    assert.deepEqual(result.memoriesAffected, [memoryId]);
    assert.equal(getMemory(core.db, memoryId)?.status, 'review', '失去真人直接证据后必须降级为待审核');
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ T16 提取前结构化上下文 ------------------------------ */

test('T16-01 提取输入携带双时间语义：事件接收时间与现行事实区间', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, 'm2-i', 'c1', [{ key: 'k1', text: '我现在住在上海', occurredAtMs: T_NOV }]);
    commitCandidates(core.db, core.store, [
      cand({ text: '我现在住在上海', sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }], validFromMs: T_NOV, validToMs: T_DEC + 365 * DAY }),
    ], { allowedEventIds: new Set([e1!]), nowMs: NOW });
    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const claimed = sched.claim({ force: true });
    assert.notEqual(claimed, null);
    const input = sched.buildInput(claimed!.runId);
    const ev = input.events.find((e) => e.eventId === e1)!;
    assert.equal(ev.occurredAtMs, T_NOV, '证据发生时间');
    assert.equal(typeof ev.receivedAtMs, 'number', '系统接收时间必须与发生时间分开提供');
    assert.ok(ev.receivedAtMs! >= T_NOV, '12 月导入 10 月记录时，接收时间不等于发生时间');
    const mem = input.existingMemories.find((m) => m.text === '我现在住在上海')!;
    assert.equal(mem.validFromMs, T_NOV);
    assert.equal(mem.validToMs, T_DEC + 365 * DAY);
    assert.equal(typeof mem.createdAtMs, 'number');
  } finally {
    removeRoot(root);
  }
});

/* ------------------------------ T12 证据质量权重 ------------------------------ */

test('T12-01 治理权重确定且不改变冻结的 evidence 等级与排序语义', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, 'm2-j', 'c1', [{ key: 'k1', text: '我住在上海', occurredAtMs: T_NOV }]);
    const out = commitCandidates(core.db, core.store, [
      cand({ text: '现居上海', sources: [{ eventId: e1!, quote: '我住在上海', role: 'direct' }] }),
    ], { allowedEventIds: new Set([e1!]), nowMs: NOW });
    const row = getMemory(core.db, out[0]!.memoryId!)!;
    const view = memoryView(core.db, row);
    assert.equal(view.evidence, 'explicit', '冻结的 evidence 等级不受治理字段影响');
    assert.equal(view.independentEvidence, 1);
    assert.equal(view.duplicateEvidence, 0);
    assert.equal(view.evidenceOccurredMaxMs, T_NOV);
    assert.equal(view.evidenceWeight, governanceWeight({ independent: 1, directCount: 1, correctionCount: 0, total: 1 }));
    assert.ok(view.evidenceWeight > 0 && view.evidenceWeight <= 1);
    assert.equal(governanceWeight({ independent: 0, directCount: 0, correctionCount: 0, total: 0 }), 0);
  } finally {
    removeRoot(root);
  }
});
