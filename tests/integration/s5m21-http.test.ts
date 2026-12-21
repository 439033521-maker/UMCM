// S5-M2.1：M2.1 管理入口（as-of 严格查询、冲突、来源血缘、召回可见性）的 HTTP 契约。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, removeRoot, tempRoot, envelope, batch, call } from '../helpers';
import { commitCandidates } from '../../src/core/memory';
import type { MemoryCandidate } from '../../src/contracts/memory';

const T_NOV = Date.UTC(2026, 10, 1);
const T_DEC = Date.UTC(2026, 11, 1);
const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'm21-http';
const CONV = 'c1';

function cand(over: Partial<MemoryCandidate> & { text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'city',
    keywords: [], evidence: 'explicit', reason: 'test', ...over,
  };
}

async function seedServer() {
  const root = tempRoot('umcm-m21-http-');
  const s = await startTestServer(root);
  await call(s.base, s.secrets.adapterToken, 'POST', '/v1/sources/register', {
    sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {},
  });
  const ingest = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/events', batch(SRC, CONV, [
    envelope(SRC, CONV, { eventKey: 'k1', text: '我现在住在上海', occurredAtMs: T_DEC }),
    envelope(SRC, CONV, { eventKey: 'k2', text: '十一月其实住在杭州', occurredAtMs: T_NOV }),
  ]));
  assert.equal(ingest.status, 200);
  const ids = ingest.json.data.committed.map((c: { eventId: number }) => c.eventId) as number[];
  const created = commitCandidates(s.core.db, s.core.store, [
    cand({ text: '现居上海', validFromMs: T_NOV, sources: [{ eventId: ids[0]!, quote: '我现在住在上海', role: 'direct' }] }),
  ], { allowedEventIds: new Set(ids), nowMs: NOW });
  return { root, s, ids, memoryId: created[0]!.memoryId! };
}

test('A01-01 as-of 严格查询：definite 只返回可断言成立的事实，adapter 无权访问', async () => {
  const { root, s, memoryId } = await seedServer();
  try {
    const strict = await call(s.base, s.secrets.ownerToken, 'GET', `/v1/admin/m21/as-of?asOfMs=${T_DEC}&minMatch=definite`);
    assert.equal(strict.status, 200);
    assert.equal(strict.json.ok, true);
    assert.equal(strict.json.data.items.length, 0, '事实终点未知时不得断言成立');

    const loose = await call(s.base, s.secrets.ownerToken, 'GET', `/v1/admin/m21/as-of?asOfMs=${T_DEC}`);
    assert.equal(loose.json.data.items[0].memoryId, memoryId);
    assert.equal(loose.json.data.items[0].factMatch, 'possible');

    const denied = await call(s.base, s.secrets.adapterToken, 'GET', `/v1/admin/m21/as-of?asOfMs=${T_DEC}`);
    assert.equal(denied.status, 401, '管理入口必须拒绝 adapter');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('A02-01 冲突可列出并由所有者解决，且不可重复解决', async () => {
  const { root, s, ids } = await seedServer();
  try {
    const second = commitCandidates(s.core.db, s.core.store, [
      cand({ text: '现居杭州', subjectKey: 'city2', sources: [{ eventId: ids[1]!, quote: '十一月其实住在杭州', role: 'direct' }] }),
    ], { allowedEventIds: new Set(ids), nowMs: NOW });
    const third = commitCandidates(s.core.db, s.core.store, [
      cand({ text: '现居苏州', subjectKey: 'city3', sources: [{ eventId: ids[1]!, quote: '十一月其实住在杭州', role: 'direct' }] }),
    ], { allowedEventIds: new Set(ids), nowMs: NOW });
    const otherId = second[0]!.memoryId!;
    const { recordConflict } = await import('../../src/core/lineage');
    recordConflict(s.core.db, {
      scope: 'global', scopeId: '*', subjectKey: 'city',
      a: { memoryId: otherId, revision: 1 },
      b: { memoryId: third[0]!.memoryId!, revision: 1 },
      conflictKind: 'contradictory_fact', nowMs: NOW,
    });
    const list = await call(s.base, s.secrets.ownerToken, 'GET', '/v1/admin/m21/conflicts?status=open');
    assert.equal(list.status, 200);
    // RB02：候选冲突自动登记，列表含自动冲突与人工登记冲突；定位人工登记的那条。
    const manual = list.json.data.conflicts.filter((c: { subjectKey: string }) => c.subjectKey === 'city');
    assert.equal(manual.length, 1);
    const key = manual[0].conflictKey;

    const resolved = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/m21/conflicts/resolve', {
      conflictKey: key, status: 'resolved', resolutionKind: 'kept_left',
      resolution: { memoryId: otherId, revision: 1 }, note: '人工判定',
    });
    assert.equal(resolved.status, 200);
    assert.equal(resolved.json.data.status, 'resolved');

    const again = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/m21/conflicts/resolve', {
      conflictKey: key, status: 'dismissed', resolutionKind: 'dismissed_unproven',
    });
    assert.notEqual(again.status, 200, '已解决冲突不得再次解决');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('A03-01 版本状态与来源血缘可查询', async () => {
  const { root, s, memoryId } = await seedServer();
  try {
    const state = await call(s.base, s.secrets.ownerToken, 'GET', `/v1/admin/m21/version-states?memoryId=${memoryId}&revision=1`);
    assert.equal(state.status, 200);
    assert.equal(state.json.data.state.factStatus, 'asserted');
    assert.equal(state.json.data.state.factFromMs, T_NOV);

    const prov = await call(s.base, s.secrets.ownerToken, 'GET', `/v1/admin/m21/provenance?kind=memory_version&id=${memoryId}%231`);
    assert.equal(prov.status, 200);
    assert.ok(Array.isArray(prov.json.data.from));
    assert.ok(Array.isArray(prov.json.data.to));

    const missing = await call(s.base, s.secrets.ownerToken, 'GET', '/v1/admin/m21/version-states?memoryId=nope&revision=1');
    assert.equal(missing.status, 404);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('A04-01 召回可见性：无证据的可见被拒绝；宿主压缩后必须显式重新核对', async () => {
  const { root, s } = await seedServer();
  try {
    const recall = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'r1', mode: 'tool', userText: '我在哪',
    });
    assert.equal(recall.status, 200);
    const planId = recall.json.data.planId as string;

    const noEvidence = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/m21/recall-visibility', {
      planId, state: 'visible', source: 'host',
    });
    assert.equal(noEvidence.status, 400, '无证据的可见必须拒绝');

    const visible = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/m21/recall-visibility', {
      planId, state: 'visible', source: 'host', evidence: 'msg:12',
    });
    assert.equal(visible.status, 200);
    assert.equal(visible.json.data.visibilityState, 'visible');

    const compacted = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/m21/host-change', {
      sourceId: SRC, conversationId: CONV, kind: 'host_compacted', evidence: 'host:compaction',
    });
    assert.equal(compacted.status, 200);
    assert.equal(compacted.json.data.marked, 1);

    const stale = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/m21/recall-visibility', {
      planId, state: 'visible', source: 'host', evidence: 'msg:12',
    });
    assert.equal(stale.status, 409, '压缩后不得凭旧证据直接恢复可见');

    const recheck = await call(s.base, s.secrets.ownerToken, 'POST', '/v1/admin/m21/recall-visibility', {
      planId, state: 'visible', source: 'host', evidence: 'recheck:msg:20', recheck: true,
    });
    assert.equal(recheck.status, 200);
    assert.equal(recheck.json.data.visibilityState, 'visible');

    const plans = await call(s.base, s.secrets.ownerToken, 'GET', `/v1/admin/m21/recall-plans?sourceId=${SRC}&conversationId=${CONV}&requestKey=r1&mode=tool`);
    assert.equal(plans.status, 200);
    assert.equal(plans.json.data.plan.planId, planId);
  } finally {
    await s.stop();
    removeRoot(root);
  }
});
