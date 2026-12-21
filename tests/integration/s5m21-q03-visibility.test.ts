// S5-M2.1 Q03：留存感知可见性 15 类确定性场景。
// 覆盖：历史返回不得当作当前可见；曾召回不得阻止必要召回。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates, getMemory, reindexMemory } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import type { MemoryCandidate } from '../../src/contracts/memory';
import {
  persistPlan,
  findPlan,
  getPlan,
  planItems,
  recordPlanStatus,
  recordVisibility,
  markHostChange,
  injectedVersions,
  memoryChangedSince,
  contentFingerprint,
} from '../../src/core/recall-ledger';
import { createHash } from 'node:crypto';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'q03-src';
const CONV = 'q03-conv';

function seed(core: Core, conversationId: string, items: { key: string; text: string; actor?: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        SRC,
        conversationId,
        items.map((e) => envelope(SRC, conversationId, { eventKey: e.key, text: e.text, actor: (e.actor ?? 'human') as 'human' })),
      ),
    ),
  );
  return r.committed.map((c) => c.eventId as number);
}

function makeMemory(core: Core, key: string, text: string, conversationId = CONV): string {
  const [eventId] = seed(core, conversationId, [{ key: `ev-${key}`, text: `${text}（原始记录）` }]);
  const out = commitCandidates(
    core.db,
    core.store,
    [
      {
        action: 'create',
        kind: 'fact',
        scope: 'global',
        scopeId: '*',
        subjectKey: key,
        keywords: [key],
        evidence: 'explicit',
        reason: 'q03',
        text,
        sources: [{ eventId: eventId!, quote: `${text}（原始记录）`, role: 'direct' }],
      } satisfies MemoryCandidate,
    ],
    { allowedEventIds: new Set([eventId!]), nowMs: NOW },
  );
  const id = out[0]!.memoryId!;
  assert.ok(id);
  return id;
}

function makePlan(
  core: Core,
  opts: { planId: string; conversationId?: string; requestKey: string; turnKey: string; memoryId: string; revision?: number; text: string; nowMs?: number },
): string {
  const revision = opts.revision ?? 1;
  const block = `[记忆|${opts.memoryId}|r${revision}] ${opts.text}`;
  persistPlan(core.db, { inputHash: 'test-input-hash',
    planId: opts.planId,
    sourceId: SRC,
    conversationId: opts.conversationId ?? CONV,
    turnKey: opts.turnKey,
    requestKey: opts.requestKey,
    mode: 'tool',
    blockSha256: createHash('sha256').update(block).digest('hex'),
    memoryRevision: core.store.memoryRevision(),
    budget: 1200,
    estimatedTokens: 64,
    tokenEstimate: 'estimated',
    items: [
      {
        memoryId: opts.memoryId,
        revision,
        contentSha256: contentFingerprint(opts.text),
        blockSha256: createHash('sha256').update(block).digest('hex'),
        charLen: opts.text.length,
        estimatedTokens: 32,
        itemStatus: 'selected',
      },
    ],
    nowMs: opts.nowMs ?? NOW,
  });
  return opts.planId;
}

function detailOf(fn: () => void): string {
  try {
    fn();
  } catch (e) {
    const err = e as { message?: string; detail?: string };
    return `${err.message ?? ''}|${err.detail ?? ''}`;
  }
  return 'no-throw';
}

function withCore(fn: (core: Core) => void): void {
  const root = tempRoot('umcm-q03-');
  const core = openCore(root);
  try {
    fn(core);
  } finally {
    core.close();
    removeRoot(root);
  }
}

/* ------------------------------ 15 类场景 ------------------------------ */

test('Q03-01 新计划可见性为 unknown，应用后不得自动升级为 visible', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-01', '我住在上海');
    const planId = makePlan(core, { planId: 'p-q03-01', requestKey: 'rk-01', turnKey: 't-01', memoryId: id, text: '我住在上海' });
    assert.equal(getPlan(core.db, planId)?.visibilityState, 'unknown');
    recordPlanStatus(core.db, planId, 'applied', NOW + 1);
    assert.equal(getPlan(core.db, planId)?.visibilityState, 'unknown', '应用不得隐式改变可见性');
    assert.equal(getPlan(core.db, planId)?.status, 'applied');
  });
});

test('Q03-02 标记 visible 必须带来源', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-02', '我在星云科技工作');
    const planId = makePlan(core, { planId: 'p-q03-02', requestKey: 'rk-02', turnKey: 't-02', memoryId: id, text: '我在星云科技工作' });
    const d = detailOf(() => recordVisibility(core.db, { planId, state: 'visible', source: '   ', evidence: 'host-msg-1', nowMs: NOW }));
    assert.match(d, /visibility_source_required/);
    assert.equal(getPlan(core.db, planId)?.visibilityState, 'unknown');
  });
});

test('Q03-03 标记 visible 必须带核对证据', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-03', '我担任后端架构师');
    const planId = makePlan(core, { planId: 'p-q03-03', requestKey: 'rk-03', turnKey: 't-03', memoryId: id, text: '我担任后端架构师' });
    const d = detailOf(() => recordVisibility(core.db, { planId, state: 'visible', source: 'host-observer', nowMs: NOW }));
    assert.match(d, /visibility_evidence_required/);
    const d2 = detailOf(() => recordVisibility(core.db, { planId, state: 'visible', source: 'host-observer', evidence: '  ', nowMs: NOW }));
    assert.match(d2, /visibility_evidence_required/);
  });
});

test('Q03-04 带来源与证据时可标记 visible，并记录核对时间', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-04', '我每天早上喝美式咖啡');
    const planId = makePlan(core, { planId: 'p-q03-04', requestKey: 'rk-04', turnKey: 't-04', memoryId: id, text: '我每天早上喝美式咖啡' });
    const rec = recordVisibility(core.db, { planId, state: 'visible', source: 'host-observer', evidence: 'host-msg-42', nowMs: NOW + 10, hostMessageRef: 'msg-42' });
    assert.equal(rec.visibilityState, 'visible');
    assert.equal(rec.visibilitySource, 'host-observer');
    assert.equal(rec.visibilityEvidence, 'host-msg-42');
    assert.equal(rec.visibilityCheckedMs, NOW + 10);
    assert.equal(rec.hostMessageRef, 'msg-42');
  });
});

test('Q03-05 not_visible 只需来源，不得伪造可见', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-05', '我计划三月去京都旅行');
    const planId = makePlan(core, { planId: 'p-q03-05', requestKey: 'rk-05', turnKey: 't-05', memoryId: id, text: '我计划三月去京都旅行' });
    const rec = recordVisibility(core.db, { planId, state: 'not_visible', source: 'host-observer', nowMs: NOW + 5 });
    assert.equal(rec.visibilityState, 'not_visible');
    assert.equal(rec.visibilityEvidence, null);
  });
});

test('Q03-06 宿主压缩批量把会话内 unknown/visible/not_visible 标记为 host_compacted', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-06', '露营基地五月报表已提交');
    const p1 = makePlan(core, { planId: 'p-q03-06a', requestKey: 'rk-06a', turnKey: 't-06a', memoryId: id, text: '露营基地五月报表已提交' });
    const p2 = makePlan(core, { planId: 'p-q03-06b', requestKey: 'rk-06b', turnKey: 't-06b', memoryId: id, text: '露营基地五月报表已提交' });
    recordVisibility(core.db, { planId: p1, state: 'visible', source: 'host-observer', evidence: 'msg-1', nowMs: NOW });
    const changed = markHostChange(core.db, { sourceId: SRC, conversationId: CONV, kind: 'host_compacted', nowMs: NOW + 100, evidence: 'compaction#1' });
    assert.equal(changed, 2);
    assert.equal(getPlan(core.db, p1)?.visibilityState, 'host_compacted');
    assert.equal(getPlan(core.db, p2)?.visibilityState, 'host_compacted');
    assert.equal(getPlan(core.db, p1)?.visibilitySource, 'host_change');
  });
});

test('Q03-07 宿主重启批量标记为 host_restarted，且不覆盖已是压缩状态的计划', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-07', '生态农场六月报表已提交');
    const p1 = makePlan(core, { planId: 'p-q03-07a', requestKey: 'rk-07a', turnKey: 't-07a', memoryId: id, text: '生态农场六月报表已提交' });
    const p2 = makePlan(core, { planId: 'p-q03-07b', requestKey: 'rk-07b', turnKey: 't-07b', memoryId: id, text: '生态农场六月报表已提交' });
    markHostChange(core.db, { sourceId: SRC, conversationId: CONV, kind: 'host_compacted', nowMs: NOW, evidence: 'compaction#1' });
    const changed = markHostChange(core.db, { sourceId: SRC, conversationId: CONV, kind: 'host_restarted', nowMs: NOW + 200, evidence: 'restart#1' });
    assert.equal(changed, 0, '已处于压缩状态的计划不得被重启覆盖');
    assert.equal(getPlan(core.db, p1)?.visibilityState, 'host_compacted');
    assert.equal(getPlan(core.db, p2)?.visibilityState, 'host_compacted');
  });
});

test('Q03-08 host_compacted 回到 visible 必须显式 recheck', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-08', '我住在杭州');
    const planId = makePlan(core, { planId: 'p-q03-08', requestKey: 'rk-08', turnKey: 't-08', memoryId: id, text: '我住在杭州' });
    markHostChange(core.db, { sourceId: SRC, conversationId: CONV, kind: 'host_compacted', nowMs: NOW, evidence: 'compaction#1' });
    const d = detailOf(() => recordVisibility(core.db, { planId, state: 'visible', source: 'host-recheck', evidence: 'msg-9', nowMs: NOW + 10 }));
    assert.match(d, /visibility_recheck_required/);
    assert.equal(getPlan(core.db, planId)?.visibilityState, 'host_compacted');
  });
});

test('Q03-09 recheck 的来源必须不同于原压缩来源', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-09', '我住在苏州');
    const planId = makePlan(core, { planId: 'p-q03-09', requestKey: 'rk-09', turnKey: 't-09', memoryId: id, text: '我住在苏州' });
    markHostChange(core.db, { sourceId: SRC, conversationId: CONV, kind: 'host_compacted', nowMs: NOW, evidence: 'compaction#1' });
    const d = detailOf(() =>
      recordVisibility(core.db, { planId, state: 'visible', source: 'host_change', evidence: 'msg-9', recheck: true, nowMs: NOW + 10 }),
    );
    assert.match(d, /visibility_recheck_required/);
    const rec = recordVisibility(core.db, { planId, state: 'visible', source: 'host-recheck', evidence: 'msg-9', recheck: true, nowMs: NOW + 20 });
    assert.equal(rec.visibilityState, 'visible');
    assert.equal(rec.visibilitySource, 'host-recheck');
  });
});

test('Q03-10 host_restarted 回到 visible 同样必须 recheck', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-10', '我住在南京');
    const planId = makePlan(core, { planId: 'p-q03-10', requestKey: 'rk-10', turnKey: 't-10', memoryId: id, text: '我住在南京' });
    markHostChange(core.db, { sourceId: SRC, conversationId: CONV, kind: 'host_restarted', nowMs: NOW, evidence: 'restart#1' });
    const d = detailOf(() => recordVisibility(core.db, { planId, state: 'visible', source: 'host-recheck', evidence: 'msg-10', nowMs: NOW + 10 }));
    assert.match(d, /visibility_recheck_required/);
    const rec = recordVisibility(core.db, { planId, state: 'visible', source: 'host-recheck', evidence: 'msg-10', recheck: true, nowMs: NOW + 20 });
    assert.equal(rec.visibilityState, 'visible');
  });
});

test('Q03-11 历史返回不得当作当前可见：压缩后的计划即使内容仍在账本中也不得视为当前可见', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-11', '我住在广州');
    const planId = makePlan(core, { planId: 'p-q03-11', requestKey: 'rk-11', turnKey: 't-11', memoryId: id, text: '我住在广州' });
    recordVisibility(core.db, { planId, state: 'visible', source: 'host-observer', evidence: 'msg-11', nowMs: NOW });
    markHostChange(core.db, { sourceId: SRC, conversationId: CONV, kind: 'host_compacted', nowMs: NOW + DAY, evidence: 'compaction#2' });
    // 账本仍保留历史注入记录（用于审计与血缘），但当前可见性状态必须是 host_compacted。
    assert.equal(planItems(core.db, planId).length, 1);
    recordPlanStatus(core.db, planId, 'applied', NOW);
    assert.equal(injectedVersions(core.db, SRC, CONV).length, 1);
    assert.equal(getPlan(core.db, planId)?.visibilityState, 'host_compacted');
    assert.notEqual(getPlan(core.db, planId)?.visibilityState, 'visible');
  });
});

test('Q03-12 曾召回不得阻止必要召回：注入后产生新版本必须判定为需要重新注入', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-12', '我住在成都');
    makePlan(core, { planId: 'p-q03-12', requestKey: 'rk-12', turnKey: 't-12', memoryId: id, text: '我住在成都' });
    const before = memoryChangedSince(core.db, id, 1, NOW);
    assert.equal(before.changed, false);
    // 记忆产生新版本
    const row = getMemory(core.db, id)!;
    core.db.run('UPDATE memories SET revision=revision+1, updated_ms=? WHERE id=?', NOW + DAY, id);
    reindexMemory(core.db, id);
    const after = memoryChangedSince(core.db, id, 1, NOW);
    assert.equal(after.changed, true, '新版本必须重新注入');
    assert.equal(after.reason, 'new_revision');
    assert.equal(after.currentRevision, row.revision + 1);
  });
});

test('Q03-13 版本时间状态更新（版本号不变）同样必须重新注入', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-13', '我住在武汉');
    makePlan(core, { planId: 'p-q03-13', requestKey: 'rk-13', turnKey: 't-13', memoryId: id, text: '我住在武汉' });
    const state = core.db.get<{ updated_ms: number }>('SELECT updated_ms FROM memory_version_states WHERE memory_id=? AND revision=1', id);
    assert.ok(state, '版本状态必须存在');
    core.db.run('UPDATE memory_version_states SET updated_ms=? WHERE memory_id=? AND revision=1', NOW + DAY, id);
    const after = memoryChangedSince(core.db, id, 1, NOW);
    assert.equal(after.changed, true);
    assert.equal(after.reason, 'version_state_updated');
  });
});

test('Q03-14 记忆已不存在时必须按需重新注入，不得静默沿用历史注入', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-14', '我住在西安');
    makePlan(core, { planId: 'p-q03-14', requestKey: 'rk-14', turnKey: 't-14', memoryId: id, text: '我住在西安' });
    core.db.run('DELETE FROM memories WHERE id=?', id);
    const after = memoryChangedSince(core.db, id, 1, NOW);
    assert.equal(after.changed, true);
    assert.equal(after.reason, 'memory_missing');
    assert.equal(after.currentRevision, null);
  });
});

test('Q03-15 会话与轮次隔离：其他会话的注入不得影响本会话，turnKey 过滤只取本轮', () => {
  withCore((core) => {
    const id = makeMemory(core, 'q03-15', '我住在青岛');
    makePlan(core, { planId: 'p-q03-15a', requestKey: 'rk-15a', turnKey: 't-15a', memoryId: id, text: '我住在青岛' });
    makePlan(core, { planId: 'p-q03-15b', requestKey: 'rk-15b', turnKey: 't-15b', memoryId: id, text: '我住在青岛', conversationId: 'other-conv' });
    recordPlanStatus(core.db, 'p-q03-15a', 'applied', NOW);
    recordPlanStatus(core.db, 'p-q03-15b', 'applied', NOW);
    const mine = injectedVersions(core.db, SRC, CONV);
    const other = injectedVersions(core.db, SRC, 'other-conv');
    assert.equal(mine.length, 1);
    assert.equal(other.length, 1);
    assert.equal(mine[0]!.planId, 'p-q03-15a');
    assert.equal(other[0]!.planId, 'p-q03-15b');
    const thisTurn = injectedVersions(core.db, SRC, CONV, { turnKey: 't-15a' });
    assert.equal(thisTurn.length, 1);
    const otherTurn = injectedVersions(core.db, SRC, CONV, { turnKey: 't-15b' });
    assert.equal(otherTurn.length, 0);
    // 同一 requestKey 指纹不同必须冲突；指纹相同必须幂等
    const conflict = detailOf(() =>
      makePlan(core, { planId: 'p-q03-15c', requestKey: 'rk-15a', turnKey: 't-15a', memoryId: id, text: '我住在青岛（不同内容）' }),
    );
    assert.match(conflict, /recall_plan_stale/); // R14：身份指纹相同、内容不同 = PLAN_STALE
    assert.ok(findPlan(core.db, SRC, CONV, 'rk-15a', 'tool'));
  });
});
