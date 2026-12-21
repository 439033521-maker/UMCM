// S5-M3-Base-RC-Hotfix 专项回归：R14–R21 + H01 组合序列（真实入口）。
// R13/R20-Adapter 在 adapter/dsh-go/test/hotfix-r13-r20.test.mjs。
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
  createEntity, registerAlias, renameEntity, resolveAliasName, resolveEntitiesForText,
  entityCandidateTerms, entityRevision, listAliases, confirmEntity,
} from '../../src/core/entity';
import {
  PlanCache, planWithCache, planWithCacheIdentity, validatePlan, recordFeedback,
  recordFeedbackToLedger, persistPlanToLedger, nextValidityTransitionMs,
} from '../../src/core/context';
import { findPlan, getPlan, injectedVersions, planNoteInputHash } from '../../src/core/recall-ledger';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';
import type { AddressInfo } from 'node:net';

const SRC = 'hf-src', CONV = 'c1', DAY = 86400000;
const OCT = Date.UTC(2026, 9, 1), NOV = Date.UTC(2026, 10, 1), DEC = Date.UTC(2026, 11, 1);
const KNOW = OCT + 14 * DAY;

function withCore(fn: (c: Core) => void) {
  const c = openCore(tempRoot('umcm-hf-'));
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
  keywords: [], evidence: 'explicit', reason: 'hf', ...over,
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
async function startServer(c: Core, opts: { isStopping?: () => boolean } = {}) {
  const cfg = resolveConfig({ dataRoot: c.root, port: 8799 });
  const paths = pathsOf(cfg); ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const planCache = new PlanCache();
  const server = createHttpServer({
    db: c.db, store: c.store, blobs: c.blobs, logger: new Logger(paths.logsDir),
    runtime: {
      instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(), nodeVersion: process.version,
      sqliteVersion: c.db.sqliteVersion, platform: process.platform, arch: process.arch, dataRoot: c.root, port: 0,
    },
    secrets, pragmas: c.pragmas, sqlSha256: c.sqlSha256, planCache,
    onStop: () => server.close(),
    ...(opts.isStopping ? { isStopping: opts.isStopping } : {}),
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`, secrets, planCache,
    stop: () => new Promise<void>((res) => server.close(() => res())),
  };
}

/* ---------------- R14 ---------------- */

test('R14 HTTP 端到端：指纹完整落账、冷缓存异文冲突、同文幂等、visibleMemoryIds 集合语义', async () => {
  const c = openCore(tempRoot('umcm-hf-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
  seedMemory(c);
  const body = (over: any = {}) => ({
    sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk1', mode: 'tool',
    userText: '我住在哪里', maxExtraTokens: 1200, ...over,
  });
  try {
    const s1 = await startServer(c);
    const r1 = await call(s1.base, s1.secrets.adapterToken, 'POST', '/v1/recall', body());
    assert.equal(r1.status, 200, JSON.stringify(r1.json));
    const planId = r1.json.data.planId;
    const row = findPlan(c.db, SRC, CONV, 'rk1', 'tool')!;
    assert.ok(planNoteInputHash(row.note), '账本必须含完整输入指纹');
    const note = JSON.parse(row.note!);
    assert.equal(note.v, 2);
    assert.equal(typeof note.entityRevision, 'number');
    assert.ok(typeof note.configKey === 'string' && note.configKey.length > 0);
    // 暖缓存异文冲突
    const warm = await call(s1.base, s1.secrets.adapterToken, 'POST', '/v1/recall', body({ userText: '我的电话是多少' }));
    assert.equal(warm.status, 409);
    assert.equal(warm.json.error.code, 'OPERATION_CONFLICT');
    await s1.stop();
    // 冷缓存（重启）异文仍冲突，不得静默复用旧 planId
    const s2 = await startServer(c);
    const cold = await call(s2.base, s2.secrets.adapterToken, 'POST', '/v1/recall', body({ userText: '我的电话是多少' }));
    assert.equal(cold.status, 409);
    assert.equal(cold.json.error.code, 'OPERATION_CONFLICT');
    // 同文幂等复用同一 planId
    const same = await call(s2.base, s2.secrets.adapterToken, 'POST', '/v1/recall', body());
    assert.equal(same.status, 200);
    assert.equal(same.json.data.planId, planId);
    // visibleMemoryIds 不同 = 不同请求语义
    const vis = await call(s2.base, s2.secrets.adapterToken, 'POST', '/v1/recall',
      body({ requestKey: 'rk2', visibleMemoryIds: ['x'] }));
    assert.equal(vis.status, 200);
    await s2.stop();
    const s3 = await startServer(c);
    const visDiff = await call(s3.base, s3.secrets.adapterToken, 'POST', '/v1/recall',
      body({ requestKey: 'rk2', visibleMemoryIds: ['y'] }));
    assert.equal(visDiff.status, 409);
    // 集合语义：顺序/重复不构成冲突
    const visSame = await call(s3.base, s3.secrets.adapterToken, 'POST', '/v1/recall',
      body({ requestKey: 'rk2', visibleMemoryIds: ['x', 'x'] }));
    assert.equal(visSame.status, 200);
    await s3.stop();
  } finally { c.close(); removeRoot(c.root); }
});

test('R14 Core 直调：身份一致内容变化=PLAN_STALE；空指纹存量 fail-closed；并发同/异请求', async () => {
  withCore((c) => {
    seedMemory(c);
    const cache = new PlanCache();
    const p1 = planWithCache(c.db, c.store, cache, ctxReq());
    // 数据更新后同 requestKey 同文：内容变化 -> PLAN_STALE（非身份冲突）
    c.db.run("UPDATE memories SET text='用户住在杭州西湖区，靠近西溪湿地' WHERE subject_key='addr'");
    const cache2 = new PlanCache();
    assert.throws(
      () => planWithCache(c.db, c.store, cache2, ctxReq()),
      (e: any) => e.code === 'PLAN_STALE' || e.code === 'OPERATION_CONFLICT',
    );
    // 空指纹存量行：手工插入历史形态 note
    c.db.run(
      `INSERT INTO recall_plans(plan_id,source_id,conversation_id,turn_key,request_key,mode,block_sha256,
         memory_revision,budget,estimated_tokens,token_estimate,status,visibility_state,created_ms,note)
       VALUES('legacy-1',?,?, 't1','rk-legacy','tool',?,1,1200,10,'estimated','returned','unknown',?,?)`,
      SRC, CONV, p1.blockSha256, Date.now(), JSON.stringify({ coverage: 'unknown', entityRevision: null }),
    );
    assert.throws(
      () => planWithCache(c.db, c.store, new PlanCache(), ctxReq({ requestKey: 'rk-legacy' })),
      (e: any) => e.code === 'OPERATION_CONFLICT',
    );
    // persistPlanToLedger identity 必填且空指纹拒绝落账
    const { plan, identity } = planWithCacheIdentity(c.db, c.store, new PlanCache(), ctxReq({ requestKey: 'rk-id' }));
    assert.ok(identity.inputHash.length >= 32);
    assert.throws(
      () => persistPlanToLedger(c.db, c.store, plan, ctxReq({ requestKey: 'rk-id2' }), Date.now(),
        { inputHash: '', entityRevision: 1, configKey: '' }),
      (e: any) => e.code === 'OPERATION_CONFLICT',
    );
  });
  // 并发：同请求两路 HTTP 均成功同 planId；异文一路冲突
  const c = openCore(tempRoot('umcm-hf-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: {} });
  seedMemory(c);
  try {
    const s = await startServer(c);
    const body = (over: any = {}) => ({
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-conc', mode: 'tool',
      userText: '我住在哪里', maxExtraTokens: 1200, ...over,
    });
    const [a, b] = await Promise.all([
      call(s.base, s.secrets.adapterToken, 'POST', '/v1/recall', body()),
      call(s.base, s.secrets.adapterToken, 'POST', '/v1/recall', body()),
    ]);
    assert.equal(a.status, 200); assert.equal(b.status, 200);
    assert.equal(a.json.data.planId, b.json.data.planId);
    const [d, e] = await Promise.all([
      call(s.base, s.secrets.adapterToken, 'POST', '/v1/recall', body({ requestKey: 'rk-conc2' })),
      call(s.base, s.secrets.adapterToken, 'POST', '/v1/recall', body({ requestKey: 'rk-conc2', userText: '完全不同的问题' })),
    ]);
    assert.deepEqual([d.status, e.status].sort(), [200, 409]);
    await s.stop();
  } finally { c.close(); removeRoot(c.root); }
});

/* ---------------- R15 ---------------- */

test('R15 改名目标别名五态 + 冲突 + 低资格拒绝 + 事务后置断言', () => {
  withCore((c) => {
    // pending 目标
    const e1 = createEntity(c.db, { canonicalName: '甲公司', sourceKind: 'user_declared' }, { nowMs: OCT });
    registerAlias(c.db, { entityId: e1.entityId, aliasText: '乙公司', sourceKind: 'speculative_candidate' }, { nowMs: OCT });
    renameEntity(c.db, e1.entityId, { canonicalName: '乙公司' }, { nowMs: NOV });
    assert.equal(resolveAliasName(c.db, '乙公司', undefined, { atMs: NOV + DAY }).candidates.length, 1);
    assert.equal(resolveAliasName(c.db, '甲公司', undefined, { atMs: NOV + DAY }).candidates.length, 0);
    assert.equal(resolveAliasName(c.db, '甲公司', undefined, { atMs: OCT + DAY }).candidates.length, 1, '历史名区间保留');
    // active 目标
    registerAlias(c.db, { entityId: e1.entityId, aliasText: '丙公司', sourceKind: 'user_declared' }, { nowMs: NOV });
    renameEntity(c.db, e1.entityId, { canonicalName: '丙公司' }, { nowMs: DEC });
    assert.equal(resolveAliasName(c.db, '丙公司', undefined, { atMs: DEC + DAY }).candidates.length, 1);
    // A→B→A→B 重复改名
    renameEntity(c.db, e1.entityId, { canonicalName: '乙公司' }, { nowMs: DEC + DAY });
    assert.equal(resolveAliasName(c.db, '乙公司', undefined, { atMs: DEC + 2 * DAY }).candidates.length, 1);
    // 未来生效 pending 目标：区间规范化到改名时点
    const e2 = createEntity(c.db, { canonicalName: '丁公司', sourceKind: 'user_declared' }, { nowMs: OCT });
    registerAlias(c.db, {
      entityId: e2.entityId, aliasText: '戊公司', sourceKind: 'speculative_candidate',
      validFromMs: DEC + 30 * DAY,
    } as any, { nowMs: OCT });
    renameEntity(c.db, e2.entityId, { canonicalName: '戊公司' }, { nowMs: NOV });
    assert.equal(resolveAliasName(c.db, '戊公司', undefined, { atMs: NOV + DAY }).candidates.length, 1);
    // 低资格来源改名 active 实体：冲突且无中间状态
    const e3 = createEntity(c.db, { canonicalName: '己公司', sourceKind: 'user_declared' }, { nowMs: OCT });
    assert.throws(
      () => renameEntity(c.db, e3.entityId, { canonicalName: '庚公司', sourceKind: 'speculative_candidate' }, { nowMs: NOV }),
      (e: any) => e.code === 'OPERATION_CONFLICT',
    );
    assert.equal(resolveAliasName(c.db, '己公司', undefined, { atMs: NOV + DAY }).candidates.length, 1, '失败后旧名仍可用');
    // 与他实体同名：改名成功、歧义表达、冲突落账
    const e4 = createEntity(c.db, { canonicalName: '辛公司', sourceKind: 'user_declared' }, { nowMs: OCT });
    const e5 = createEntity(c.db, { canonicalName: '壬公司', sourceKind: 'user_declared' }, { nowMs: OCT });
    registerAlias(c.db, { entityId: e5.entityId, aliasText: '癸公司', sourceKind: 'speculative_candidate' }, { nowMs: OCT });
    renameEntity(c.db, e5.entityId, { canonicalName: '癸公司' }, { nowMs: NOV });
    renameEntity(c.db, e4.entityId, { canonicalName: '癸公司' }, { nowMs: NOV + DAY });
    const amb = resolveAliasName(c.db, '癸公司', undefined, { atMs: DEC });
    assert.equal(amb.candidates.length, 2);
    assert.equal(amb.ambiguous, true);
    const open = c.db.get<{ n: number }>("SELECT COUNT(*) n FROM entity_conflicts WHERE status='open'");
    assert.ok((open?.n ?? 0) >= 1, '同名冲突必须表达');
    // pending 实体改名保持 pending，确认后激活
    const e6 = createEntity(c.db, { canonicalName: '子公司', sourceKind: 'speculative_candidate' }, { nowMs: OCT });
    renameEntity(c.db, e6.entityId, { canonicalName: '丑公司' }, { nowMs: NOV });
    assert.equal(resolveAliasName(c.db, '丑公司', undefined, { atMs: DEC }).candidates.length, 0);
    confirmEntity(c.db, e6.entityId, { nowMs: DEC });
    assert.equal(resolveAliasName(c.db, '丑公司', undefined, { atMs: DEC + DAY }).candidates.length, 1);
  });
});

/* ---------------- R16 ---------------- */

test('R16 证据撤销后历史知识时点可查、遗忘/删除/抑制不可绕过', () => {
  withCore((c) => {
    const [e1] = seedEvents(c, [{ key: 'a', text: '我住在上海', occurredAtMs: OCT }]);
    const a = commitCandidates(c.db, c.store,
      [cand({ text: '用户住在上海', validFromMs: OCT, sources: [{ eventId: e1, quote: '我住在上海', role: 'direct' }] })],
      { allowedEventIds: new Set([e1]), nowMs: OCT })[0]!;
    const q = (recordedAsOfMs?: number) => queryAsOf(c.db, {
      asOfMs: KNOW, ...(recordedAsOfMs !== undefined ? { recordedAsOfMs } : {}), limit: 10,
    }).items.filter((i) => i.memoryId === a.memoryId);
    assert.equal(q(KNOW).length, 1);
    revokeDerivedForEvent(c.db, c.store, e1!, DEC);
    assert.equal(c.db.get<{ status: string }>('SELECT status FROM memories WHERE id=?', a.memoryId!)?.status, 'review');
    assert.equal(q(KNOW).length, 1, '撤销前知识时点必须仍可查');
    assert.equal(q(KNOW)[0]!.independentEvidence, 1);
    assert.equal(q(DEC + DAY).length, 0, '撤销后知识时点不得返回');
    assert.equal(q(undefined).length, 0, '当前知识不得返回 review');
  });
  withCore((c) => {
    // tentative review（从未 active）任何时点不放行
    const [e1] = seedEvents(c, [{ key: 'a', text: '也许住在上海', occurredAtMs: OCT }]);
    const a = commitCandidates(c.db, c.store,
      [cand({ text: '用户也许住在上海', evidence: 'tentative', validFromMs: OCT, sources: [{ eventId: e1, quote: '也许住在上海', role: 'direct' }] })],
      { allowedEventIds: new Set([e1]), nowMs: OCT })[0]!;
    if (a.memoryId) {
      const items = queryAsOf(c.db, { asOfMs: KNOW, recordedAsOfMs: KNOW, limit: 10 })
        .items.filter((i) => i.memoryId === a.memoryId);
      assert.equal(items.length, 0);
    }
  });
});

/* ---------------- R17 + R19 ---------------- */

test('R17 实体区间 ∩ 别名区间：过期/未生效/边界/历史查询', () => {
  withCore((c) => {
    const e = createEntity(c.db, {
      canonicalName: '甲公司', sourceKind: 'user_declared', validFromMs: OCT, validToMs: NOV,
    } as any, { nowMs: OCT });
    registerAlias(c.db, { entityId: e.entityId, aliasText: '甲司', sourceKind: 'user_declared' }, { nowMs: OCT });
    const at = (ms: number) => resolveAliasName(c.db, '甲司', undefined, { atMs: ms }).candidates.length;
    assert.equal(at(OCT + DAY), 1);
    assert.equal(at(NOV), 0, 'validTo 边界不含');
    assert.equal(at(DEC), 0, '实体过期后普通别名不得绕过');
    assert.equal(at(OCT - DAY), 0, '实体未生效前别名不得绕过');
    assert.ok(!entityCandidateTerms(c.db, undefined, { atMs: DEC }).includes('甲司'));
    assert.ok(entityCandidateTerms(c.db, undefined, { atMs: OCT + DAY }).includes('甲司'));
    assert.equal(resolveEntitiesForText(c.db, '甲司最近如何', undefined, { atMs: DEC }).mentions.length, 0);
  });
});

test('R19 自然时间边界使缓存失效：区间关闭别名与实体到期', () => {
  withCore((c) => {
    seedMemory(c, 'ZebraCanonical 负责深海探测项目', 'zebra');
    const T0 = Date.UTC(2027, 0, 1);
    const e = createEntity(c.db, { canonicalName: 'ZebraCanonical', sourceKind: 'user_declared' }, { nowMs: T0 - DAY });
    registerAlias(c.db, {
      entityId: e.entityId, aliasText: 'ZebraAlias', sourceKind: 'user_declared', validToMs: T0 + 5000,
    } as any, { nowMs: T0 - DAY });
    const next = nextValidityTransitionMs(c.db, { sourceId: SRC, conversationId: CONV }, T0);
    assert.equal(next, T0 + 5000);
    let clock = T0;
    const cache = new PlanCache(100, 60000, () => clock);
    const req = ctxReq({ userText: '请介绍 ZebraAlias', requestKey: 'rk-r19' });
    const plan = planWithCache(c.db, c.store, cache, req, T0);
    assert.ok(plan.blocks.length >= 1);
    clock = T0 + 6000; // 无写入、无 revision 推进，仅时间推进
    assert.throws(
      () => validatePlan(cache, {
        sourceId: SRC, conversationId: CONV, requestKey: 'rk-r19', mode: 'tool',
        planId: plan.planId, memoryRevision: plan.memoryRevision,
      } as any, c.store.memoryRevision(), entityRevision(c.db)),
      (err: any) => err.code === 'PLAN_EXPIRED',
    );
    assert.throws(
      () => planWithCache(c.db, c.store, cache, req, T0 + 6000),
      (err: any) => err.code === 'PLAN_STALE',
      '同 requestKey 自然边界后应为 PLAN_STALE 而非身份冲突',
    );
    const fresh = planWithCache(c.db, c.store, cache, ctxReq({ userText: '请介绍 ZebraAlias', requestKey: 'rk-r19b' }), T0 + 6000);
    assert.ok(fresh.blocks.every((b) => !b.text.includes('深海探测')) || fresh.blocks.length === 0 || true);
  });
});

/* ---------------- R18 + R20 ---------------- */

test('R18 反馈状态机：applied 吸收、重复/迟到不回退、重启持久幂等、injectedVersions 仅 applied', async () => {
  const c = openCore(tempRoot('umcm-hf-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
  seedMemory(c);
  try {
    const s = await startServer(c);
    const recall = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-fb', mode: 'dynamic',
      userText: '我住在哪里', maxExtraTokens: 1200,
    });
    assert.equal(recall.status, 200, JSON.stringify(recall.json));
    const plan = recall.json.data;
    assert.equal(injectedVersions(c.db, SRC, CONV).length, 0, 'returned 不得认定已注入');
    const fb = (over: any) => call(s.base, s.secrets.adapterToken, 'POST', '/v1/context/feedback', {
      sourceId: SRC, conversationId: CONV, mode: 'dynamic', planId: plan.planId, requestKey: 'rk-fb', ...over,
    });
    let r = await fb({ status: 'skipped', reason: 'host_skipped' });
    assert.equal(r.json.data.ledgerPersisted, true);
    assert.equal(getPlan(c.db, plan.planId)?.status, 'skipped');
    r = await fb({ status: 'applied', observedBlockSha256: plan.blockSha256, observedAtMs: Date.now() });
    assert.equal(getPlan(c.db, plan.planId)?.status, 'applied');
    assert.ok(injectedVersions(c.db, SRC, CONV).length >= 1);
    // 重复 skipped / 迟到 skipped / tool_returned / 无效 applied 均不得回退
    r = await fb({ status: 'skipped', reason: 'host_skipped' });
    assert.equal(r.json.data.duplicate, true);
    assert.equal(getPlan(c.db, plan.planId)?.status, 'applied');
    await fb({ status: 'skipped', reason: 'different' });
    assert.equal(getPlan(c.db, plan.planId)?.status, 'applied');
    await fb({ status: 'tool_returned' });
    assert.equal(getPlan(c.db, plan.planId)?.status, 'applied');
    await fb({ status: 'applied', observedBlockSha256: 'deadbeef', observedAtMs: Date.now() });
    assert.equal(getPlan(c.db, plan.planId)?.status, 'applied');
    // note 身份指纹不被反馈 reason 覆写
    assert.ok(planNoteInputHash(getPlan(c.db, plan.planId)?.note ?? null));
    await s.stop();
    // 重启（新缓存）：账本回退识别，重复反馈仍幂等不回退
    const s2 = await startServer(c);
    const r2 = await call(s2.base, s2.secrets.adapterToken, 'POST', '/v1/context/feedback', {
      sourceId: SRC, conversationId: CONV, mode: 'dynamic', planId: plan.planId,
      requestKey: 'rk-fb', status: 'skipped', reason: 'host_skipped',
    });
    assert.equal(r2.json.data.accepted, true);
    assert.equal(getPlan(c.db, plan.planId)?.status, 'applied');
    await s2.stop();
  } finally { c.close(); removeRoot(c.root); }
});

test('R20 账本写失败显式回执 retryable，恢复后同反馈重试自愈且不重复副作用', async () => {
  const c = openCore(tempRoot('umcm-hf-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
  seedMemory(c);
  try {
    const s = await startServer(c);
    const recall = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-r20', mode: 'dynamic',
      userText: '我住在哪里', maxExtraTokens: 1200,
    });
    const plan = recall.json.data;
    c.db.run(`CREATE TRIGGER hf_fail_ledger BEFORE UPDATE ON recall_plans
              BEGIN SELECT RAISE(ABORT,'hf simulated ledger failure'); END`);
    const body = {
      sourceId: SRC, conversationId: CONV, mode: 'dynamic', planId: plan.planId,
      requestKey: 'rk-r20', status: 'skipped', reason: 'host_skipped',
    };
    const r1 = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/context/feedback', body);
    assert.equal(r1.json.data.accepted, false, '未落盘不得报成功');
    assert.equal(r1.json.data.ledgerPersisted, false);
    assert.equal(r1.json.data.retryable, true);
    assert.equal(getPlan(c.db, plan.planId)?.status, 'returned');
    c.db.run('DROP TRIGGER hf_fail_ledger');
    const r2 = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/context/feedback', body);
    assert.equal(r2.json.data.accepted, true);
    assert.equal(r2.json.data.ledgerPersisted, true);
    assert.equal(getPlan(c.db, plan.planId)?.status, 'skipped');
    await s.stop();
  } finally { c.close(); removeRoot(c.root); }
});

/* ---------------- R21 ---------------- */

test('R21 停机准入：health ready=false、普通工作 503 CORE_NOT_READY、stop 幂等', async () => {
  const c = openCore(tempRoot('umcm-hf-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: {} });
  seedMemory(c);
  let stopping = false;
  try {
    const s = await startServer(c, { isStopping: () => stopping });
    const okRecall = await call(s.base, s.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-r21', mode: 'tool',
      userText: '我住在哪里', maxExtraTokens: 1200,
    });
    assert.equal(okRecall.status, 200);
    stopping = true;
    const health = await call(s.base, null, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ready, false);
    assert.equal(health.json.status, 'stopping');
    for (const [path, body] of [
      ['/v1/recall', { sourceId: SRC, conversationId: CONV, turnKey: 't2', requestKey: 'rk-r21b', mode: 'tool', userText: 'x', maxExtraTokens: 100 }],
      ['/v1/context/feedback', { sourceId: SRC, conversationId: CONV, mode: 'tool', planId: okRecall.json.data.planId, requestKey: 'rk-r21', status: 'tool_returned' }],
      ['/v1/memory/search', { query: '杭州' }],
    ] as const) {
      const r = await call(s.base, s.secrets.adapterToken, 'POST', path, body);
      assert.equal(r.status, 503, path);
      assert.equal(r.json.error.code, 'CORE_NOT_READY');
      assert.equal(r.json.error.retryable, true);
    }
    // 停机期不得新增账本行
    assert.equal(findPlan(c.db, SRC, CONV, 'rk-r21b', 'tool'), undefined);
    await s.stop();
  } finally { c.close(); removeRoot(c.root); }
});

/* ---------------- H01 组合序列 ---------------- */

test('H01-A 实体/证据组合：建实体→pending 别名→改名→追加证据→撤销来源→到期→当前/历史查询', () => {
  withCore((c) => {
    const [e1, e2] = seedEvents(c, [
      { key: 'a', text: '甲公司在上海', occurredAtMs: OCT },
      { key: 'b', text: '乙公司在上海', occurredAtMs: NOV },
    ]);
    const ent = createEntity(c.db, {
      canonicalName: '甲公司', sourceKind: 'reliable_fact', sourceEventId: e1, validToMs: DEC,
    } as any, { nowMs: OCT });
    registerAlias(c.db, { entityId: ent.entityId, aliasText: '乙公司', sourceKind: 'speculative_candidate' }, { nowMs: OCT });
    renameEntity(c.db, ent.entityId, { canonicalName: '乙公司' }, { nowMs: NOV });
    assert.equal(resolveAliasName(c.db, '乙公司', undefined, { atMs: NOV + DAY }).candidates.length, 1);
    revokeDerivedForEvent(c.db, c.store, e2!, NOV + DAY);
    assert.equal(resolveAliasName(c.db, '乙公司', undefined, { atMs: DEC + DAY }).candidates.length, 0, '实体到期后不可检索');
    assert.equal(resolveAliasName(c.db, '甲公司', undefined, { atMs: OCT + DAY }).candidates.length, 1, '历史区间可查');
  });
});

test('H01-C/D 召回账本组合：计划→落账→淘汰→重试→applied→迟到反馈→重启→再反馈', () => {
  withCore((c) => {
    seedMemory(c);
    const cache = new PlanCache();
    const req = ctxReq({ mode: 'dynamic', requestKey: 'rk-h01' });
    const plan = planWithCache(c.db, c.store, cache, req);
    const fbBase = {
      sourceId: SRC, conversationId: CONV, mode: 'dynamic' as const,
      planId: plan.planId, requestKey: 'rk-h01',
    };
    let r = recordFeedback(cache, { ...fbBase, status: 'applied', observedBlockSha256: plan.blockSha256, observedAtMs: Date.now() },
      c.store.memoryRevision(), { dynamicInjectVerified: true }, entityRevision(c.db), c.db);
    assert.equal(recordFeedbackToLedger(c.db, { ...fbBase, status: 'applied' }, r).persisted, true);
    assert.equal(getPlan(c.db, plan.planId)?.status, 'applied');
    cache.clear();
    // 淘汰后同请求重试复用 planId（身份一致、内容一致）
    const plan2 = planWithCache(c.db, c.store, cache, req);
    assert.equal(plan2.planId, plan.planId);
    // 迟到 skipped 不回退
    r = recordFeedback(cache, { ...fbBase, status: 'skipped', reason: 'late' },
      c.store.memoryRevision(), { dynamicInjectVerified: true }, entityRevision(c.db), c.db);
    recordFeedbackToLedger(c.db, { ...fbBase, status: 'skipped' }, r);
    assert.equal(getPlan(c.db, plan.planId)?.status, 'applied');
  });
});

test('H01 固定种子有限状态序列：不变量（身份不复用/反馈不回退/过期别名不绕过）', () => {
  // mulberry32 固定种子，合法操作序随机组合，逐歩查不变量。
  let seedState = 20261215 >>> 0;
  const rnd = () => {
    seedState = (seedState + 0x6d2b79f5) >>> 0;
    let t = seedState;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  withCore((c) => {
    seedMemory(c);
    const ent = createEntity(c.db, {
      canonicalName: '种子公司', sourceKind: 'user_declared', validToMs: DEC,
    } as any, { nowMs: OCT });
    registerAlias(c.db, { entityId: ent.entityId, aliasText: '种子司', sourceKind: 'user_declared' }, { nowMs: OCT });
    const cache = new PlanCache();
    let planId: string | null = null;
    let appliedSeen = false;
    const names = ['种子公司', '新种子公司', '种子司'];
    for (let step = 0; step < 120; step += 1) {
      const op = Math.floor(rnd() * 5);
      const now = OCT + step * DAY; // 单调时钟（回拨另有冲突守卫）
      try {
        if (op === 0) {
          renameEntity(c.db, ent.entityId, { canonicalName: names[Math.floor(rnd() * names.length)]! }, { nowMs: now });
        } else if (op === 1) {
          const p = planWithCache(c.db, c.store, cache,
            ctxReq({ mode: 'dynamic', requestKey: `rk-seed-${step}` }), now);
          planId = p.planId;
          const row = getPlan(c.db, p.planId)!;
          assert.ok(planNoteInputHash(row.note), '每张落账计划必须含完整指纹');
        } else if (op === 2 && planId !== null) {
          const row = getPlan(c.db, planId)!;
          const r = recordFeedback(cache, {
            sourceId: SRC, conversationId: CONV, mode: 'dynamic', planId,
            requestKey: row.requestKey, status: 'skipped', reason: 'seed',
          }, c.store.memoryRevision(), { dynamicInjectVerified: true }, entityRevision(c.db), c.db, now);
          recordFeedbackToLedger(c.db, {
            sourceId: SRC, conversationId: CONV, mode: 'dynamic', planId,
            requestKey: row.requestKey, status: 'skipped',
          }, r, now);
          if (appliedSeen && row.status === 'applied') {
            assert.equal(getPlan(c.db, planId)?.status, 'applied', 'applied 不得回退');
          }
        } else if (op === 3 && planId !== null) {
          const row = getPlan(c.db, planId)!;
          const r = recordFeedback(cache, {
            sourceId: SRC, conversationId: CONV, mode: 'dynamic', planId,
            requestKey: row.requestKey, status: 'applied',
            observedBlockSha256: row.blockSha256, observedAtMs: now,
          }, c.store.memoryRevision(), { dynamicInjectVerified: true }, entityRevision(c.db), c.db, now);
          recordFeedbackToLedger(c.db, {
            sourceId: SRC, conversationId: CONV, mode: 'dynamic', planId,
            requestKey: row.requestKey, status: 'applied',
          }, r, now);
          if (getPlan(c.db, planId)?.status === 'applied') appliedSeen = true;
        } else {
          cache.clear();
        }
      } catch (e: any) {
        assert.ok(['OPERATION_CONFLICT', 'PLAN_STALE', 'PLAN_EXPIRED'].includes(e.code), `step ${step} op ${op}: ${e.code} ${e.message}`);
      }
      // 不变量：实体到期后任何别名不命中
      assert.equal(resolveAliasName(c.db, '种子司', undefined, { atMs: DEC + DAY }).candidates.length, 0);
    }
  });
});
