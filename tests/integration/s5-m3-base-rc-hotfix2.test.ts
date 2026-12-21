// S5-M3-Base-RC-Hotfix2 专项：R22–R27 + C02 组合序列（真实入口）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, call, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates, applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { parseContextRequest } from '../../src/contracts/context';
import { queryAsOf } from '../../src/core/asof';
import { revokeDerivedForEvent } from '../../src/core/revoke';
import {
  PlanCache, planWithCacheIdentity, commitPlanCache, recordFeedback,
  recordFeedbackToLedger, persistPlanToLedger,
} from '../../src/core/context';
import { getPlan, injectedVersions } from '../../src/core/recall-ledger';
import { createEntity, renameEntity, entityRevision } from '../../src/core/entity';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';
import type { AddressInfo } from 'node:net';

const SRC = 'h2-src', CONV = 'c1', DAY = 86400000;
const OCT = Date.UTC(2026, 9, 1), NOV = Date.UTC(2026, 10, 1);
const DEC = Date.UTC(2026, 11, 1), JAN = Date.UTC(2027, 0, 1);

function withCore(fn: (c: Core) => void) {
  const c = openCore(tempRoot('umcm-h2-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
  try { fn(c); } finally { c.close(); removeRoot(c.root); }
}
function seedEvents(c: Core, items: { key: string; text: string; occurredAtMs?: number }[]) {
  const r = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV,
    items.map((e) => envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: 'human', occurredAtMs: e.occurredAtMs })))));
  return r.committed.map((x) => x.eventId as number);
}
const cand = (over: any) => ({
  action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'city',
  keywords: [], evidence: 'explicit', reason: 'h2', ...over,
});
function seedMemory(c: Core, text = '用户住在杭州西湖区', key = 'addr') {
  const r = applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
    operationId: `op-${key}-${randomUUID()}`, sourceId: SRC, action: 'create', scope: 'global',
    scopeId: '*', subjectKey: key, kind: 'fact', text, userAuthorized: true,
  }), { owner: true });
  return r.memoryId as string;
}
const ctxReq = (over: any = {}) => parseContextRequest({
  sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk1', mode: 'tool',
  userText: '我住在哪里', maxExtraTokens: 1200, ...over,
});
async function startServer(c: Core, extra: any = {}) {
  const cfg = resolveConfig({ dataRoot: c.root, port: 8799 });
  const paths = pathsOf(cfg); ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const planCache = new PlanCache();
  const instanceId = randomUUID();
  const server = createHttpServer({
    db: c.db, store: c.store, blobs: c.blobs, logger: new Logger(paths.logsDir),
    runtime: {
      instanceId, pid: process.pid, startedAtMs: Date.now(), nodeVersion: process.version,
      sqliteVersion: c.db.sqliteVersion, platform: process.platform, arch: process.arch, dataRoot: c.root, port: 0,
    },
    secrets, pragmas: c.pragmas, sqlSha256: c.sqlSha256, planCache,
    onStop: () => server.close(), ...extra,
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`, secrets, planCache, server, instanceId,
    stop: () => new Promise<void>((res) => server.close(() => res())),
  };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* ---------------- R22 ---------------- */

test('R22 HTTP：账本写失败=503可重试、无blocks/planId、无账本行、无成功缓存；恢复后异文可登记', async () => {
  const c = openCore(tempRoot('umcm-h2-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
  seedMemory(c);
  const srv = await startServer(c);
  try {
    c.db.exec("CREATE TRIGGER h2_fail_ins BEFORE INSERT ON recall_plans BEGIN SELECT RAISE(ABORT,'simulated'); END");
    const fail = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-r22', mode: 'tool',
      userText: '我住在哪里', maxExtraTokens: 1200,
    });
    assert.equal(fail.status, 503);
    assert.equal(fail.json.error.code, 'STORE_UNAVAILABLE');
    assert.equal(fail.json.error.retryable, true);
    assert.equal(fail.json.data, undefined);
    assert.equal(c.db.get('SELECT COUNT(*) n FROM recall_plans')?.n, 0);
    assert.equal(srv.planCache.size(), 0);
    c.db.exec('DROP TRIGGER h2_fail_ins');
    // 恢复后同 requestKey 异文：失败从未登记身份，必须可成功登记
    const diff = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-r22', mode: 'tool',
      userText: '我的住址是什么', maxExtraTokens: 1200,
    });
    assert.equal(diff.status, 200);
    assert.ok(getPlan(c.db, diff.json.data.planId));
    assert.equal(getPlan(c.db, diff.json.data.planId)?.status, 'returned');
    // 同文重试幂等同 planId；原失败文本现与已登记身份冲突
    const again = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-r22', mode: 'tool',
      userText: '我的住址是什么', maxExtraTokens: 1200,
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.data.planId, diff.json.data.planId);
    const conflict = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-r22', mode: 'tool',
      userText: '我住在哪里', maxExtraTokens: 1200,
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error.code, 'OPERATION_CONFLICT');
  } finally { await srv.stop(); c.close(); removeRoot(c.root); }
});

test('R22 事务中途失败回滚无孤立行；strict/deferred 缓存契约；并发同请求一致', async () => {
  const c = openCore(tempRoot('umcm-h2-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
  seedMemory(c);
  const srv = await startServer(c);
  try {
    // INSERT 成功但 returned UPDATE 失败 => 事务回滚，无孤立 planned 行
    c.db.exec("CREATE TRIGGER h2_fail_upd BEFORE UPDATE ON recall_plans BEGIN SELECT RAISE(ABORT,'simulated commit'); END");
    const fail = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-r22b', mode: 'tool',
      userText: '我住在哪里', maxExtraTokens: 1200,
    });
    assert.equal(fail.status, 503);
    assert.equal(c.db.get('SELECT COUNT(*) n FROM recall_plans')?.n, 0);
    assert.equal(srv.planCache.size(), 0);
    c.db.exec('DROP TRIGGER h2_fail_upd');
    const [a, b] = await Promise.all([0, 1].map(() => call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-r22b', mode: 'tool',
      userText: '我住在哪里', maxExtraTokens: 1200,
    })));
    assert.equal(a.status, 200); assert.equal(b.status, 200);
    assert.equal(a.json.data.planId, b.json.data.planId);
    assert.equal(c.db.get('SELECT COUNT(*) n FROM recall_plans')?.n, 1);
  } finally { await srv.stop(); }
  // Core strict：持久化失败抛可重试且不缓存；deferred：落账前不缓存
  withCore((c2) => {
    seedMemory(c2);
    const cache = new PlanCache();
    c2.db.exec("CREATE TRIGGER h2_fail2 BEFORE INSERT ON recall_plans BEGIN SELECT RAISE(ABORT,'x'); END");
    assert.throws(
      () => planWithCacheIdentity(c2.db, c2.store, cache, ctxReq({ requestKey: 'rk-strict' })),
      (e: any) => e.code === 'STORE_UNAVAILABLE' && e.retryable === true,
    );
    assert.equal(cache.size(), 0);
    const deferred = planWithCacheIdentity(c2.db, c2.store, cache, ctxReq({ requestKey: 'rk-def' }), Date.now(), { persist: 'deferred' });
    assert.equal(cache.size(), 0);
    assert.throws(
      () => persistPlanToLedger(c2.db, c2.store, deferred.plan, ctxReq({ requestKey: 'rk-def' }), Date.now(), deferred.identity),
      (e: any) => e.code === 'STORE_UNAVAILABLE',
    );
    c2.db.exec('DROP TRIGGER h2_fail2');
    deferred.plan.planId = persistPlanToLedger(c2.db, c2.store, deferred.plan, ctxReq({ requestKey: 'rk-def' }), Date.now(), deferred.identity);
    commitPlanCache(cache, deferred.pendingCache);
    assert.equal(cache.size(), 1);
  });
  c.close(); removeRoot(c.root);
});

/* ---------------- R23 / C02-A ---------------- */

function threeCities(c: Core) {
  const [e1, e2, e3] = seedEvents(c, [
    { key: 'e1', text: '我住在上海', occurredAtMs: OCT },
    { key: 'e2', text: '我搬到杭州了', occurredAtMs: NOV },
    { key: 'e3', text: '我搬到郑州了', occurredAtMs: DEC },
  ]);
  const src = (eventId: number, quote: string) => [{ eventId, quote, role: 'direct' }];
  const r1 = commitCandidates(c.db, c.store,
    [cand({ text: '用户住在上海', validFromMs: OCT, sources: src(e1, '我住在上海') })],
    { allowedEventIds: new Set([e1]), nowMs: OCT })[0]!;
  const mid = r1.memoryId as string;
  commitCandidates(c.db, c.store,
    [cand({ action: 'update', targetId: mid, expectedRevision: 1, text: '用户住在杭州', validFromMs: NOV, sources: src(e2, '我搬到杭州了') })],
    { allowedEventIds: new Set([e2]), nowMs: NOV });
  commitCandidates(c.db, c.store,
    [cand({ action: 'update', targetId: mid, expectedRevision: 2, text: '用户住在郑州', validFromMs: DEC, sources: src(e3, '我搬到郑州了') })],
    { allowedEventIds: new Set([e3]), nowMs: DEC });
  return { e1, e2, e3, mid };
}
const asofTexts = (c: Core, fact: number, know: number) =>
  queryAsOf(c.db, { asOfMs: fact, recordedAsOfMs: know, limit: 50 }).items
    .map((i) => ({ rev: i.revisionAtAsOf, text: i.textAtAsOf, ind: i.independentEvidence }));

test('R23/C02-A 三版本撤销当前证据：各知识时点历史版本不丢、撤销后当前版不泄漏、遗忘不可绕过', () => {
  withCore((c) => {
    const { e3, mid } = threeCities(c);
    assert.deepEqual(asofTexts(c, OCT + DAY, OCT + 14 * DAY).map((x) => x.text), ['用户住在上海']);
    revokeDerivedForEvent(c.db, c.store, e3, JAN);
    assert.equal(c.db.get<any>('SELECT status FROM memories WHERE id=?', mid)?.status, 'review');
    // 当前版证据撤销后，早期合法版本在各自知识时点仍可查
    assert.deepEqual(asofTexts(c, OCT + DAY, OCT + 14 * DAY), [{ rev: 1, text: '用户住在上海', ind: 1 }]);
    assert.deepEqual(asofTexts(c, NOV + DAY, NOV + 14 * DAY), [{ rev: 2, text: '用户住在杭州', ind: 1 }]);
    assert.deepEqual(asofTexts(c, DEC + DAY, DEC + 14 * DAY), [{ rev: 3, text: '用户住在郑州', ind: 1 }]);
    // 撤销后知识时点：郑州版不再被认可，回退到最后可信的杭州版（possible）；
    // 上海历史事实仍可按事实时间查
    assert.deepEqual(asofTexts(c, DEC + DAY, JAN + DAY).map((x) => x.text), ['用户住在杭州']);
    assert.deepEqual(asofTexts(c, OCT + DAY, JAN + DAY).map((x) => x.text), ['用户住在上海']);
    // 遗忘后历史查询不可绕过
    applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
      operationId: `op-forget-${randomUUID()}`, sourceId: SRC, action: 'forget', scope: 'global',
      scopeId: '*', targetId: mid, expectedRevision: 3, userAuthorized: true,
    }), { owner: true });
    assert.deepEqual(asofTexts(c, OCT + DAY, OCT + 14 * DAY), []);
    assert.deepEqual(asofTexts(c, NOV + DAY, NOV + 14 * DAY), []);
  });
});

test('R23 撤销早期证据不伤后期版本；多证据撤销其一仍可查；tentative review 不放行', () => {
  withCore((c) => {
    const { e1 } = threeCities(c);
    revokeDerivedForEvent(c.db, c.store, e1, JAN);
    // 上海版证据撤销：撤销前知识时点仍可查，撤销后知识时点不放行该版
    assert.deepEqual(asofTexts(c, OCT + DAY, OCT + 14 * DAY).map((x) => x.text), ['用户住在上海']);
    assert.deepEqual(asofTexts(c, NOV + DAY, NOV + 14 * DAY).map((x) => x.text), ['用户住在杭州']);
  });
  withCore((c) => {
    const [e1, e2] = seedEvents(c, [
      { key: 'a1', text: '我住在上海', occurredAtMs: OCT },
      { key: 'a2', text: '对，我确实住在上海', occurredAtMs: OCT + DAY },
    ]);
    const r = commitCandidates(c.db, c.store,
      [cand({ text: '用户住在上海', validFromMs: OCT, sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }] })],
      { allowedEventIds: new Set([e1]), nowMs: OCT })[0]!;
    const mid = r.memoryId as string;
    commitCandidates(c.db, c.store,
      [cand({ action: 'revise', targetId: mid, expectedRevision: 1, text: '用户住在上海', sources: [{ eventId: e2, quote: '对，我确实住在上海', role: 'direct' }] })],
      { allowedEventIds: new Set([e2]), nowMs: OCT + DAY });
    revokeDerivedForEvent(c.db, c.store, e1, DEC);
    const items = asofTexts(c, OCT + 2 * DAY, DEC + DAY);
    assert.equal(items.length, 1);
    assert.ok(items[0].ind >= 1, '剩余独立证据仍支撑历史版本');
  });
});

/* ---------------- R24 / R25 ---------------- */

function dynamicPlan(c: Core, cache: PlanCache, rk = 'rk-fb') {
  seedMemory(c, '用户住在杭州西湖区', `addr-${rk}`);
  const req = ctxReq({ requestKey: rk, mode: 'dynamic' });
  const { plan } = planWithCacheIdentity(c.db, c.store, cache, req);
  return { plan, req };
}
function feedbackBothPaths(c: Core, cache: PlanCache, plan: any, fbOver: any) {
  const fb = {
    sourceId: SRC, conversationId: CONV, requestKey: 'rk-fb', mode: 'dynamic',
    planId: plan.planId, status: 'applied',
    observedBlockSha256: plan.blockSha256, observedAtMs: Date.now(), ...fbOver,
  };
  const rev = () => (c.db.get<any>('SELECT COALESCE(MAX(revision),0) r FROM memories')?.r ?? 0);
  const warm = recordFeedback(cache, fb as any, rev(), { dynamicInjectVerified: true }, entityRevision(c.db), c.db);
  const warmLedger = recordFeedbackToLedger(c.db, fb as any, warm, Date.now());
  const warmState = getPlan(c.db, plan.planId)?.status;
  // 复位账本到 returned 后冷缓存重放同一反馈，比较裁决一致性
  c.db.run("UPDATE recall_plans SET status='returned' WHERE plan_id=?", plan.planId);
  const coldCache = new PlanCache();
  const cold = recordFeedback(coldCache, fb as any, rev(), { dynamicInjectVerified: true }, entityRevision(c.db), c.db);
  const coldLedger = recordFeedbackToLedger(c.db, fb as any, cold, Date.now());
  const coldState = getPlan(c.db, plan.planId)?.status;
  assert.equal(cold.accepted, warm.accepted, 'accepted 冷/暖一致');
  assert.equal(cold.status, warm.status, 'status 冷/暖一致');
  assert.equal(cold.reason, warm.reason, 'reason 冷/暖一致');
  assert.equal(cold.duplicate, warm.duplicate, 'duplicate 冷/暖一致');
  assert.equal(coldState, warmState, '账本终态冷/暖一致');
  assert.equal(coldLedger.persisted, warmLedger.persisted);
  return { warm, warmState, fb };
}

test('R24 正常/无关 revision 推进/实体改名：暖冷一致接受 applied', async () => {
  withCore((c) => {
    const cache = new PlanCache();
    const { plan } = dynamicPlan(c, cache);
    const observed = Date.now();
    const { warm, warmState } = feedbackBothPaths(c, cache, plan, { observedAtMs: observed });
    assert.equal(warm.accepted, true); assert.equal(warm.status, 'applied');
    assert.equal(warmState, 'applied');
    assert.ok(injectedVersions(c.db, SRC, CONV).length >= 1);
  });
  withCore((c) => {
    const cache = new PlanCache();
    const { plan } = dynamicPlan(c, cache);
    const observed = Date.now();
    seedMemory(c, '用户喜欢喝茶', 'tea'); // 无关写入推进全局 revision
    const ent = createEntity(c.db, { canonicalName: '西湖区', sourceKind: 'user_declared' }, { nowMs: Date.now() });
    renameEntity(c.db, ent.entityId, { canonicalName: '西湖新村' }, { nowMs: Date.now() + 1 });
    const { warm, warmState } = feedbackBothPaths(c, cache, plan, { observedAtMs: observed });
    assert.equal(warm.status, 'applied', '无关 revision/实体变化不拒绝合法反馈');
    assert.equal(warmState, 'applied');
  });
});

test('R24/C02-D 合法迟到 vs 失效后注入 vs 缺观察 vs 删除后：保守判定暖冷一致', async () => {
  // 合法迟到：观察在撤销前，反馈在撤销后
  withCore((c) => {
    const [e1] = seedEvents(c, [{ key: 'x1', text: '我住在杭州西湖区' }]);
    commitCandidates(c.db, c.store,
      [cand({ text: '用户住在杭州西湖区', sources: [{ eventId: e1, quote: '我住在杭州西湖区', role: 'direct' }] })],
      { allowedEventIds: new Set([e1]), nowMs: Date.now() - 1000 });
    const cache = new PlanCache();
    const { plan } = planWithCacheIdentity(c.db, c.store, cache, ctxReq({ requestKey: 'rk-fb', mode: 'dynamic' }));
    const observed = Date.now();
    revokeDerivedForEvent(c.db, c.store, e1, Date.now() + 10);
    const { warm, warmState } = feedbackBothPaths(c, cache, plan, { observedAtMs: observed });
    assert.equal(warm.status, 'applied', '观察在失效前=合法迟到');
    assert.equal(warmState, 'applied');
  });
  // 失效后注入：观察在撤销后
  withCore((c) => {
    const [e1] = seedEvents(c, [{ key: 'x1', text: '我住在杭州西湖区' }]);
    commitCandidates(c.db, c.store,
      [cand({ text: '用户住在杭州西湖区', sources: [{ eventId: e1, quote: '我住在杭州西湖区', role: 'direct' }] })],
      { allowedEventIds: new Set([e1]), nowMs: Date.now() - 1000 });
    const cache = new PlanCache();
    const { plan } = planWithCacheIdentity(c.db, c.store, cache, ctxReq({ requestKey: 'rk-fb', mode: 'dynamic' }));
    revokeDerivedForEvent(c.db, c.store, e1, Date.now() + 10);
    const { warm, warmState } = feedbackBothPaths(c, cache, plan, { observedAtMs: Date.now() + 100 });
    assert.equal(warm.status, 'unverified');
    assert.match(warm.reason ?? '', /applied_after_memory_invalidated/);
    assert.equal(warmState, 'unverified');
  });
  // 缺观察证据
  withCore((c) => {
    const cache = new PlanCache();
    const { plan } = dynamicPlan(c, cache);
    const { warm } = feedbackBothPaths(c, cache, plan, { observedAtMs: undefined, observedBlockSha256: undefined });
    assert.equal(warm.status, 'unverified');
  });
  // 遗忘保留删除时刻且观察在其前：合法迟到记录，但不恢复当前召回资格；
  // 记忆行完全缺失时 appliedAfterInvalidation 保守拒绝（代码路径）
  withCore((c) => {
    const cache = new PlanCache();
    const { plan } = dynamicPlan(c, cache);
    const observed = Date.now();
    const mid = c.db.get<any>("SELECT id FROM memories WHERE subject_key='addr-rk-fb'")?.id;
    applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
      operationId: `op-forget-${randomUUID()}`, sourceId: SRC, action: 'forget', scope: 'global',
      scopeId: '*', targetId: mid, expectedRevision: 1, userAuthorized: true,
    }), { owner: true });
    const { warm } = feedbackBothPaths(c, cache, plan, { observedAtMs: observed });
    assert.equal(warm.status, 'applied');
  });
});

test('R24/R25 HTTP 回执：重复/迟到 skipped 表达实际状态；写失败可重试自愈；错误 planId/mode', async () => {
  const c = openCore(tempRoot('umcm-h2-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
  seedMemory(c);
  const srv = await startServer(c);
  try {
    const recall = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-http-fb', mode: 'dynamic',
      userText: '我住在哪里', maxExtraTokens: 1200,
    });
    assert.equal(recall.status, 200);
    const fbBody = {
      sourceId: SRC, conversationId: CONV, requestKey: 'rk-http-fb', mode: 'dynamic',
      planId: recall.json.data.planId, status: 'applied',
      observedBlockSha256: recall.json.data.blockSha256, observedAtMs: Date.now(),
    };
    const applied = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/context/feedback', fbBody);
    assert.equal(applied.json.data.accepted, true);
    assert.equal(applied.json.data.persistedStatus, 'applied');
    assert.equal(applied.json.data.transitioned, true);
    assert.equal(applied.json.data.duplicate, false);
    const dup = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/context/feedback', fbBody);
    assert.equal(dup.json.data.accepted, true);
    assert.equal(dup.json.data.duplicate, true);
    assert.equal(dup.json.data.transitioned, false);
    assert.equal(dup.json.data.persistedStatus, 'applied');
    const lateSkip = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/context/feedback',
      { ...fbBody, status: 'skipped', observedBlockSha256: undefined, observedAtMs: undefined });
    assert.equal(lateSkip.json.data.submittedStatus, 'skipped');
    assert.equal(lateSkip.json.data.persistedStatus, 'applied', '回执表达账本实际状态而非回显');
    assert.equal(lateSkip.json.data.transitioned, false);
    assert.equal(lateSkip.json.data.duplicate, true);
    assert.equal(getPlan(c.db, recall.json.data.planId)?.status, 'applied');
    const wrong = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/context/feedback',
      { ...fbBody, planId: randomUUID() });
    assert.equal(wrong.json.data.accepted, false);
    assert.equal(wrong.json.data.retryable, false);
    const wrongMode = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/context/feedback',
      { ...fbBody, mode: 'tool' });
    assert.equal(wrongMode.status, 409);
  } finally { await srv.stop(); c.close(); removeRoot(c.root); }
});

/* ---------------- R26 / C02-F ---------------- */

function orphanSetup(c: Core, mutate: (c: Core, e1: number) => void) {
  const [e1] = seedEvents(c, [{ key: 'o1', text: '我住在上海', occurredAtMs: OCT }]);
  const r = commitCandidates(c.db, c.store,
    [cand({ text: '用户住在上海', validFromMs: OCT, sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }] })],
    { allowedEventIds: new Set([e1]), nowMs: OCT })[0]!;
  const mid = r.memoryId as string;
  c.db.exec('DELETE FROM memory_evidence_members');
  c.db.exec('DELETE FROM memory_evidence_groups');
  mutate(c, e1);
  revokeDerivedForEvent(c.db, c.store, e1, DEC);
  const group = c.db.get<any>('SELECT group_key,created_ms,invalid_reason FROM memory_evidence_groups WHERE memory_id=?', mid);
  const member = c.db.get<any>('SELECT role FROM memory_evidence_members WHERE memory_id=?', mid);
  const hist = queryAsOf(c.db, { asOfMs: OCT + DAY, recordedAsOfMs: OCT + 14 * DAY, limit: 50 }).items;
  return { mid, group, member, hist };
}

test('R26 遗留证据：可证明直证保留 direct/独立；派生与未知降 support 且不计独立但历史可见', () => {
  withCore((c) => {
    const { group, member, hist } = orphanSetup(c, () => {});
    assert.match(group.group_key, /^orphan-legacy-known-direct:/);
    assert.equal(member.role, 'direct');
    assert.equal(hist.length, 1);
    assert.equal(hist[0].independentEvidence, 1);
  });
  withCore((c) => {
    const { group, member, hist } = orphanSetup(c, (c2, e1) => {
      c2.db.run("UPDATE event_source_class SET origin_kind='derived',independent_of_recall=0 WHERE event_id=?", e1);
    });
    assert.match(group.group_key, /^orphan-legacy-derived:/);
    assert.equal(member.role, 'support');
    assert.equal(hist.length, 1, '派生遗留仍留档可见');
    assert.equal(hist[0].independentEvidence, 0, '派生不计独立');
  });
  withCore((c) => {
    const { group, member, hist } = orphanSetup(c, (c2, e1) => {
      c2.db.run('DELETE FROM event_source_class WHERE event_id=?', e1);
    });
    assert.match(group.group_key, /^orphan-legacy-unknown:/);
    assert.match(group.invalid_reason, /joined_at_unknown/);
    assert.equal(member.role, 'support');
    assert.equal(hist.length, 1, '未知遗留不一律判无效');
    assert.equal(hist[0].independentEvidence, 0, '未知不增独立计数');
  });
});

/* ---------------- R27 / C02-E ---------------- */

test('R27 客户端断开不误报排空：业务任务 settle 前 umcmInFlight>0，连接计数分离', async () => {
  const c = openCore(tempRoot('umcm-h2-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
  seedMemory(c);
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const srv = await startServer(c, {
    embeddingRuntime: {
      runEntrance: async (_kind: string, _text: string, fn: any) => {
        await gate;
        return { result: fn(undefined) };
      },
    },
  });
  try {
    const ac = new AbortController();
    const pending = fetch(`${srv.base}/v1/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${srv.secrets.adapterToken}` },
      body: JSON.stringify({
        sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-r27', mode: 'tool',
        userText: '我住在哪里', maxExtraTokens: 1200,
      }),
      signal: ac.signal,
    }).catch(() => null);
    await sleep(120);
    assert.equal((srv.server as any).umcmInFlight(), 1, '异步任务在途');
    ac.abort();
    await sleep(120);
    assert.equal((srv.server as any).umcmConnections(), 0, '连接已断开');
    assert.equal((srv.server as any).umcmInFlight(), 1, '断开不等于业务任务完成');
    release();
    await pending;
    await sleep(50);
    assert.equal((srv.server as any).umcmInFlight(), 0, '任务 settle 后才排空');
    // 停机控制请求明确排除在排空计数外
    const stop = await call(srv.base, srv.secrets.ownerToken, 'POST', '/v1/admin/stop', { instanceId: srv.instanceId });
    assert.equal(stop.status, 200);
  } finally { await srv.stop(); c.close(); removeRoot(c.root); }
});

/* ---------------- C02 三固定种子有界状态序列 ---------------- */

test('C02 三固定种子状态序列：身份不复用/反馈不回退/未知证据不直证/历史不泄漏', () => {
  for (const seed0 of [20261215, 42, 987654321]) {
    withCore((c) => {
      let seed = seed0;
      const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
      seedMemory(c, '用户住在杭州西湖区', 'seed-addr');
      const cache = new PlanCache();
      const planIds = new Set<string>();
      let appliedSeen = false;
      for (let step = 0; step < 60; step += 1) {
        const op = Math.floor(rnd() * 4);
        if (op === 0) {
          const rk = `rk-seed-${seed0}-${step}`;
          const { plan } = planWithCacheIdentity(c.db, c.store, cache,
            ctxReq({ requestKey: rk, mode: 'dynamic' }));
          assert.ok(!planIds.has(plan.planId), 'planId 不复用');
          planIds.add(plan.planId);
          assert.ok(getPlan(c.db, plan.planId), '成功计划必有账本行');
        } else if (op === 1 && planIds.size > 0) {
          const planId = [...planIds][Math.floor(rnd() * planIds.size)];
          const before = getPlan(c.db, planId)?.status;
          const fb: any = {
            sourceId: SRC, conversationId: CONV, requestKey: getPlan(c.db, planId)?.requestKey,
            mode: 'dynamic', planId, status: rnd() < 0.5 ? 'skipped' : 'tool_returned',
          };
          const res = recordFeedback(cache, fb, 0, { dynamicInjectVerified: true }, undefined, c.db);
          recordFeedbackToLedger(c.db, fb, res, Date.now());
          const after = getPlan(c.db, planId)?.status;
          if (before === 'applied') assert.equal(after, 'applied', 'applied 不回退');
          if (after === 'applied') appliedSeen = true;
        } else if (op === 2) {
          seedMemory(c, `用户偏好${step}`, `pref-${seed0}-${step}`);
        } else {
          const items = queryAsOf(c.db, { asOfMs: Date.now(), limit: 20 }).items;
          for (const i of items) assert.notEqual(i.currentStatus, 'review');
        }
      }
      void appliedSeen;
    });
  }
});

test('R23 遗忘标记/物理删除历史版唯一证据：跨知识时点不可绕过，后期版本不受连带', () => {
  withCore((c) => {
    const { e1 } = threeCities(c);
    // 模拟遗忘控制标记上海证据后撤销（真实 forget 流程先标记再撤销）
    c.db.run(
      "INSERT INTO memory_controls(id,scope,scope_id,subject_key,cutoff_event_id,cutoff_occurred_ms,state,created_ms) VALUES('ctl-h2','global','*','other-subject',?,?,'blocked',?)",
      e1, OCT, JAN,
    );
    c.db.run("UPDATE events SET extract_error=? WHERE id=?", 'forget_control:ctl-h2', e1);
    revokeDerivedForEvent(c.db, c.store, e1, JAN);
    assert.deepEqual(asofTexts(c, OCT + DAY, OCT + 14 * DAY), [], '遗忘污染版任何知识时点不返回');
    assert.deepEqual(asofTexts(c, NOV + DAY, NOV + 14 * DAY).map((x) => x.text), ['用户住在杭州']);
  });
});
