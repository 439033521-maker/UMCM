// S5-M3-Base-RC-Hotfix3 专项：R28 观察时间资格 A–E + 遗留兼容 + 时间组合序列。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, call, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates, applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { parseContextRequest, parsePlanFeedback } from '../../src/contracts/context';
import {
  PlanCache, planWithCacheIdentity, recordFeedback, recordFeedbackToLedger,
  observedAtProblem, OBSERVED_AT_TOLERANCE_MS,
} from '../../src/core/context';
import { getPlan, injectedVersions } from '../../src/core/recall-ledger';
import { createEntity, renameEntity, entityRevision } from '../../src/core/entity';
import { revokeDerivedForEvent } from '../../src/core/revoke';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';
import type { AddressInfo } from 'node:net';

const SRC = 'h3-src', CONV = 'c1', DAY = 86400000;
const TOL = OBSERVED_AT_TOLERANCE_MS;

function withCore(fn: (c: Core) => void) {
  const c = openCore(tempRoot('umcm-h3-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
  try { fn(c); } finally { c.close(); removeRoot(c.root); }
}
function seedMemory(c: Core, text = '用户住在杭州西湖区', key = 'addr') {
  const r = applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
    operationId: `op-${key}-${randomUUID()}`, sourceId: SRC, action: 'create', scope: 'global',
    scopeId: '*', subjectKey: key, kind: 'fact', text, userAuthorized: true,
  }), { owner: true });
  return r.memoryId as string;
}
const ctxReq = (over: any = {}) => parseContextRequest({
  sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk1', mode: 'dynamic',
  userText: '我住在哪里', maxExtraTokens: 1200, ...over,
});
function dynamicPlan(c: Core, cache: PlanCache, rk = 'rk-fb', nowMs = Date.now()) {
  seedMemory(c, '用户住在杭州西湖区', `addr-${rk}-${randomUUID().slice(0, 8)}`);
  const { plan } = planWithCacheIdentity(c.db, c.store, cache, ctxReq({ requestKey: rk }), nowMs);
  return plan;
}
function fbOf(plan: any, rk: string, over: any = {}) {
  return {
    sourceId: SRC, conversationId: CONV, requestKey: rk, mode: 'dynamic',
    planId: plan.planId, status: 'applied',
    observedBlockSha256: plan.blockSha256, observedAtMs: Date.now(), ...over,
  };
}
function submit(c: Core, cache: PlanCache, fb: any, receivedMs = Date.now()) {
  const r = recordFeedback(cache, fb, c.store.memoryRevision(),
    { dynamicInjectVerified: true }, entityRevision(c.db), c.db, receivedMs);
  const led = recordFeedbackToLedger(c.db, fb, r, receivedMs);
  return { r, led, state: getPlan(c.db, fb.planId)?.status };
}
async function startServer(c: Core) {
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
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`, secrets, planCache, server,
    stop: () => new Promise<void>((res) => server.close(() => res())),
  };
}

/* ---------------- A 组：基本时间边界 ---------------- */

test('R28-A 原始三计划反例：创建前24h/正常/接收后24h', () => {
  for (const [label, obs, ok] of [
    ['before-24h', (created: number) => created - DAY, false],
    ['normal', () => Date.now(), true],
    ['after-24h', () => Date.now() + DAY, false],
  ] as const) {
    withCore((c) => {
      const cache = new PlanCache();
      const plan = dynamicPlan(c, cache, `rk-${label}`);
      const created = getPlan(c.db, plan.planId)!.createdMs;
      const { r, state } = submit(c, cache, fbOf(plan, `rk-${label}`, { observedAtMs: obs(created) }));
      assert.equal(r.accepted, ok, label);
      assert.equal(state, ok ? 'applied' : 'returned', label);
      assert.equal(injectedVersions(c.db, SRC, CONV).length, ok ? 1 : 0, label);
    });
  }
});

test('R28-A 边界矩阵：容忍内/外、恰等创建、恰等接收、刚刚越界', () => {
  const created = 1_800_000_000_000, received = created + 60_000;
  const cases: [number, string | null][] = [
    [created - DAY, 'observed_at_before_plan'],
    [created - 3600_000, 'observed_at_before_plan'],
    [created - TOL - 1, 'observed_at_before_plan'],
    [created - TOL, null],
    [created - 1, null], // 容忍内（时钟误差）
    [created, null],
    [created + 30_000, null],
    [received, null],
    [received + 1, null],
    [received + TOL, null],
    [received + TOL + 1, 'observed_at_after_receive'],
    [received + 3600_000, 'observed_at_after_receive'],
    [received + DAY, 'observed_at_after_receive'],
  ];
  for (const [obs, want] of cases) {
    assert.equal(observedAtProblem(obs, created, received, true), want, `obs=${obs}`);
  }
  assert.equal(TOL, 120_000, '容忍值冻结为120秒，非一天级宽限');
});

/* ---------------- B 组：异常输入 ---------------- */

test('R28-B 异常输入：缺失/null/字符串/负数/非有限/超范围/秒毫秒混用/回拨', () => {
  const created = Date.now(), received = created + 1000;
  assert.equal(observedAtProblem(undefined, created, received, true), 'missing_observed_at');
  assert.equal(observedAtProblem(null, created, received, true), 'missing_observed_at');
  assert.equal(observedAtProblem(undefined, created, received, false), null);
  for (const bad of ['now', NaN, Infinity, -Infinity, -1, 0, 1.5, Number.MAX_SAFE_INTEGER,
    253_402_300_800_000, {}, []]) {
    assert.equal(observedAtProblem(bad, created, received, true), 'observed_at_invalid', String(bad));
  }
  // 秒级时间戳误作毫秒 / 微秒误作毫秒：只诊断不换算
  assert.equal(observedAtProblem(Math.floor(created / 1000), created, received, true), 'observed_at_unit_suspect');
  assert.equal(observedAtProblem(created * 1000, created, received, true), 'observed_at_unit_suspect');
  // HTTP 解析层：非整数类型明确 400 类错误，不静默替代当前时间
  assert.throws(() => parsePlanFeedback({
    sourceId: SRC, conversationId: CONV, mode: 'dynamic', planId: 'p', requestKey: 'r',
    status: 'applied', observedAtMs: 'yesterday',
  }));
  const nulled = parsePlanFeedback({
    sourceId: SRC, conversationId: CONV, mode: 'dynamic', planId: 'p', requestKey: 'r',
    status: 'applied', observedAtMs: null,
  });
  assert.equal(nulled.observedAtMs, undefined, 'null 按缺失处理，由 Core 保守拒绝');
  // 直接 Core 调用异常值：不推进账本
  withCore((c) => {
    const cache = new PlanCache();
    const plan = dynamicPlan(c, cache, 'rk-bad');
    for (const bad of [NaN, Infinity, -5, 'x', Math.floor(Date.now() / 1000)]) {
      const { r, state } = submit(c, cache, fbOf(plan, 'rk-bad', { observedAtMs: bad }));
      assert.equal(r.accepted, false, String(bad));
      assert.equal(state, 'returned', String(bad));
    }
    assert.equal(injectedVersions(c.db, SRC, CONV).length, 0);
    // 修正后合法反馈可重试，不被非法反馈锁死
    const ok = submit(c, cache, fbOf(plan, 'rk-bad'));
    assert.equal(ok.r.accepted, true); assert.equal(ok.state, 'applied');
  });
});

/* ---------------- C 组：迟到反馈及版本变化 ---------------- */

test('R28-C 合法迟到保留；失效后/非法时间交叉保守拒绝；遗忘不恢复资格', () => {
  // 真实观察在撤销前、反馈在撤销后（合法迟到）
  withCore((c) => {
    const r0 = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV,
      [envelope(SRC, CONV, { eventKey: 'x1', text: '我住在杭州西湖区', actor: 'human' })])));
    const e1 = r0.committed[0]!.eventId as number;
    commitCandidates(c.db, c.store, [{
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'city',
      keywords: [], evidence: 'explicit', reason: 'h3', text: '用户住在杭州西湖区',
      sources: [{ eventId: e1, quote: '我住在杭州西湖区', role: 'direct' }],
    } as any], { allowedEventIds: new Set([e1]), nowMs: Date.now() - 1000 });
    const cache = new PlanCache();
    const { plan } = planWithCacheIdentity(c.db, c.store, cache, ctxReq({ requestKey: 'rk-late' }));
    const observed = Date.now();
    revokeDerivedForEvent(c.db, c.store, e1, Date.now() + 10);
    const { r, state } = submit(c, cache, fbOf(plan, 'rk-late', { observedAtMs: observed }), Date.now() + DAY);
    assert.equal(r.accepted, true, '合法迟到反馈（接收晚于失效）仍接受');
    assert.equal(state, 'applied');
    // 当前召回资格不因历史注入恢复：记忆已 review，新计划不含该块
    const cache2 = new PlanCache();
    const { plan: plan2 } = planWithCacheIdentity(c.db, c.store, cache2, ctxReq({ requestKey: 'rk-late-2' }));
    assert.ok(!JSON.stringify(plan2.blocks).includes('杭州西湖区'));
  });
  // 观察在失效后 / 非法未来 / 非法过去与失效交叉
  for (const [label, obsFn] of [
    ['after-invalidation', () => Date.now() + 100],
    ['illegal-future', () => Date.now() + DAY],
    ['illegal-past', (created: number) => created - DAY],
  ] as const) {
    withCore((c) => {
      const cache = new PlanCache();
      const plan = dynamicPlan(c, cache, `rk-${label}`);
      const created = getPlan(c.db, plan.planId)!.createdMs;
      seedMemory(c, '用户喜欢喝茶', 'tea'); // 记忆版本推进
      const ent = createEntity(c.db, { canonicalName: '西湖区', sourceKind: 'user_declared' }, { nowMs: Date.now() });
      renameEntity(c.db, ent.entityId, { canonicalName: '西湖新村' }, { nowMs: Date.now() + 1 });
      const { r, state } = submit(c, cache, fbOf(plan, `rk-${label}`, { observedAtMs: obsFn(created) }));
      if (label === 'after-invalidation') {
        // 无关版本推进/实体改名本身不使观察失效（R24），时间合法则接受
        assert.equal(r.accepted, true, label);
      } else {
        assert.equal(r.accepted, false, label);
        assert.equal(state, 'returned', label);
      }
    });
  }
  // 遗忘后非法时间反馈不恢复资格；合法历史观察仍可记录
  withCore((c) => {
    const cache = new PlanCache();
    const plan = dynamicPlan(c, cache, 'rk-forget');
    const observed = Date.now();
    const mid = c.db.get<any>("SELECT id FROM memories WHERE subject_key LIKE 'addr-rk-forget%'")?.id;
    applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
      operationId: `op-forget-${randomUUID()}`, sourceId: SRC, action: 'forget', scope: 'global',
      scopeId: '*', targetId: mid, expectedRevision: 1, userAuthorized: true,
    }), { owner: true });
    const bad = submit(c, cache, fbOf(plan, 'rk-forget', { observedAtMs: Date.now() + DAY }));
    assert.equal(bad.r.accepted, false);
    assert.equal(bad.state, 'returned');
    const good = submit(c, cache, fbOf(plan, 'rk-forget', { observedAtMs: observed }));
    assert.equal(good.r.accepted, true, '遗忘前真实观察的合法迟到记录保留');
  });
});

/* ---------------- D 组：缓存及重启一致性 ---------------- */

test('R28-D 暖缓存/冷缓存/重启三状态八项输出一致', () => {
  const root = tempRoot('umcm-h3-');
  const mk = () => {
    const c = openCore(root);
    c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
    return c;
  };
  let c = mk();
  try {
    const cache = new PlanCache();
    const plan = dynamicPlan(c, cache, 'rk-d');
    const created = getPlan(c.db, plan.planId)!.createdMs;
    const scenarios: [string, number][] = [
      ['legal', Date.now()],
      ['illegal-past', created - DAY],
      ['illegal-future', Date.now() + DAY],
    ];
    for (const [label, obs] of scenarios) {
      const fb = fbOf(plan, 'rk-d', { observedAtMs: obs });
      const snap = (cc: Core, ch: PlanCache) => {
        const before = getPlan(cc.db, plan.planId)?.status;
        const { r, led, state } = submit(cc, ch, fb);
        return {
          accepted: r.accepted, reason: r.reason ?? null, submittedStatus: r.submittedStatus,
          persistedStatus: led.persistedStatus, transitioned: led.persisted ? led.transitioned : false,
          state, injected: injectedVersions(cc.db, SRC, CONV).length,
          visibility: getPlan(cc.db, plan.planId)?.visibilityState, before,
        };
      };
      const warm = snap(c, cache);
      // 复位账本后冷缓存重放
      c.db.run("UPDATE recall_plans SET status='returned' WHERE plan_id=?", plan.planId);
      const cold = snap(c, new PlanCache());
      // 重启（关库重开同 root）后重放
      c.db.run("UPDATE recall_plans SET status='returned' WHERE plan_id=?", plan.planId);
      c.close(); c = mk();
      const restarted = snap(c, new PlanCache());
      for (const k of ['accepted', 'reason', 'submittedStatus', 'persistedStatus', 'transitioned', 'state', 'injected', 'visibility'] as const) {
        assert.equal(cold[k], warm[k], `${label} cold ${k}`);
        assert.equal(restarted[k], warm[k], `${label} restart ${k}`);
      }
      c.db.run("UPDATE recall_plans SET status='returned' WHERE plan_id=?", plan.planId);
    }
  } finally { c.close(); removeRoot(root); }
});

/* ---------------- E 组：异常及重复反馈 ---------------- */

test('R28-E 非法→合法、合法→非法/重复/迟到skipped、并发、写失败重试', async () => {
  withCore((c) => {
    const cache = new PlanCache();
    const plan = dynamicPlan(c, cache, 'rk-e');
    const bad = submit(c, cache, fbOf(plan, 'rk-e', { observedAtMs: Date.now() + DAY }));
    assert.equal(bad.r.accepted, false); assert.equal(bad.state, 'returned');
    const good = submit(c, cache, fbOf(plan, 'rk-e'));
    assert.equal(good.state, 'applied');
    const note = JSON.parse(getPlan(c.db, plan.planId)!.note ?? '{}');
    assert.equal(typeof note.feedbackObservedAtMs, 'number', '新 applied 记录观察时间供审计');
    const badAfter = submit(c, cache, fbOf(plan, 'rk-e', { observedAtMs: Date.now() - DAY }));
    assert.equal(badAfter.r.accepted, false);
    assert.equal(badAfter.state, 'applied', '非法反馈不破坏已确认 applied');
    const dup = submit(c, cache, fbOf(plan, 'rk-e', { observedAtMs: note.feedbackObservedAtMs }));
    assert.equal(dup.state, 'applied');
    const lateSkip = submit(c, cache, {
      ...fbOf(plan, 'rk-e'), status: 'skipped', observedBlockSha256: undefined, observedAtMs: undefined,
    });
    assert.equal(lateSkip.state, 'applied', '迟到 skipped 不回退');
    // 账本写失败后重试：触发器模拟，合法反馈恢复后自愈
    const plan2 = dynamicPlan(c, cache, 'rk-e2');
    c.db.exec("CREATE TRIGGER h3_fail BEFORE UPDATE ON recall_plans BEGIN SELECT RAISE(ABORT,'sim'); END");
    const fail = submit(c, cache, fbOf(plan2, 'rk-e2'));
    assert.equal(fail.led.persisted, false);
    c.db.exec('DROP TRIGGER h3_fail');
    const retry = submit(c, cache, fbOf(plan2, 'rk-e2'));
    assert.equal(retry.state, 'applied');
  });
  // 并发合法/非法（同进程串行化 CAS 语义下交错提交）
  withCore((c) => {
    const cache = new PlanCache();
    const plan = dynamicPlan(c, cache, 'rk-conc');
    const results = [
      fbOf(plan, 'rk-conc', { observedAtMs: Date.now() + DAY }),
      fbOf(plan, 'rk-conc'),
      fbOf(plan, 'rk-conc', { observedAtMs: Date.now() - DAY }),
    ].map((fb) => submit(c, cache, fb));
    assert.deepEqual(results.map((x) => x.r.accepted), [false, true, false]);
    assert.equal(getPlan(c.db, plan.planId)?.status, 'applied');
    assert.equal(injectedVersions(c.db, SRC, CONV).length, 1, '无重复注入计数');
  });
});

test('R28-E 真实 HTTP 端到端：非法时间拒绝语义与 Adapter 重试口径一致', async () => {
  const c = openCore(tempRoot('umcm-h3-'));
  c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
  seedMemory(c);
  const srv = await startServer(c);
  try {
    const recall = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/recall', {
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'rk-http', mode: 'dynamic',
      userText: '我住在哪里', maxExtraTokens: 1200,
    });
    assert.equal(recall.status, 200);
    const base = {
      sourceId: SRC, conversationId: CONV, requestKey: 'rk-http', mode: 'dynamic',
      planId: recall.json.data.planId, status: 'applied',
      observedBlockSha256: recall.json.data.blockSha256,
    };
    for (const [label, obs] of [['past', Date.now() - DAY], ['future', Date.now() + DAY],
      ['seconds', Math.floor(Date.now() / 1000)], ['null', null]] as const) {
      const r = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/context/feedback',
        { ...base, observedAtMs: obs });
      assert.equal(r.json.data.accepted, false, label);
      assert.equal(r.json.data.retryable, false, `${label} 业务拒绝不重试`);
      assert.equal(r.json.data.persistedStatus, 'returned', label);
      assert.match(r.json.data.reason ?? '', /observed_at|missing_observed_at/, label);
    }
    const badType = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/context/feedback',
      { ...base, observedAtMs: 'yesterday' });
    assert.equal(badType.status, 400, '非法类型明确拒绝不替代当前时间');
    const ok = await call(srv.base, srv.secrets.adapterToken, 'POST', '/v1/context/feedback',
      { ...base, observedAtMs: Date.now() });
    assert.equal(ok.json.data.accepted, true);
    assert.equal(ok.json.data.persistedStatus, 'applied');
  } finally { await srv.stop(); c.close(); removeRoot(c.root); }
});

/* ---------------- R28-E 遗留记录兼容 ---------------- */

test('R28-E 遗留 applied 记录：不删改重分类、重启不重新提升、诊断计数', () => {
  const root = tempRoot('umcm-h3-');
  const mk = () => {
    const c = openCore(root);
    c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
    return c;
  };
  let c = mk();
  try {
    const cache = new PlanCache();
    const plan = dynamicPlan(c, cache, 'rk-legacy');
    // 模拟遗留异常 applied：无观察时间字段、状态已 applied
    c.db.run("UPDATE recall_plans SET status='applied' WHERE plan_id=?", plan.planId);
    const before = getPlan(c.db, plan.planId)!;
    assert.equal(JSON.parse(before.note ?? '{}').feedbackObservedAtMs, undefined);
    c.close(); c = mk();
    const after = getPlan(c.db, plan.planId)!;
    assert.equal(after.status, 'applied', '遗留记录保守保留不批量重分类');
    assert.equal(after.note, before.note, '不重写遗留记录');
    const diag = c.db.get<any>(
      "SELECT COUNT(*) n FROM recall_plans WHERE status='applied' AND json_extract(note,'$.feedbackObservedAtMs') IS NULL");
    assert.equal(diag.n, 1, '遗留无观察时间 applied 可诊断计数');
    // 新非法反馈不能借遗留 applied 获得新资格，合法重复不产生新转换
    const bad = submit(c, new PlanCache(), fbOf(plan, 'rk-legacy', { observedAtMs: Date.now() + DAY }));
    assert.equal(bad.r.accepted, false);
    assert.equal(getPlan(c.db, plan.planId)?.status, 'applied');
  } finally { c.close(); removeRoot(root); }
});

/* ---------------- 时间组合状态序列 ---------------- */

test('R28 时间组合序列：推进/回拨/版本更新/重试/重启不变量', () => {
  const root = tempRoot('umcm-h3-');
  const mk = () => {
    const c = openCore(root);
    c.store.registerSource({ sourceId: SRC, host: 't', profile: 't', version: '1', capabilities: { dynamicInject: 'verified' } });
    return c;
  };
  let c = mk();
  try {
    let seedState = 20261215 >>> 0;
    const rnd = () => {
      seedState = (seedState + 0x6d2b79f5) >>> 0;
      let t = seedState; t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const cache = new PlanCache();
    let clock = Date.now();
    const plans: { plan: any; rk: string; created: number }[] = [];
    for (let step = 0; step < 90; step += 1) {
      const op = Math.floor(rnd() * 6);
      clock += Math.floor(rnd() * 3600_000); // 时间推进
      if (op === 0 || plans.length === 0) {
        const rk = `rk-seq-${step}`;
        const plan = dynamicPlan(c, cache, rk, clock);
        plans.push({ plan, rk, created: getPlan(c.db, plan.planId)!.createdMs });
      } else if (op === 1) { // 合法反馈（观察在创建后、接收前）
        const { plan, rk, created } = plans[Math.floor(rnd() * plans.length)]!;
        const obs = Math.min(clock, created + 1000);
        const { r } = submit(c, cache, fbOf(plan, rk, { observedAtMs: obs }), clock);
        assert.equal(r.accepted, true, `step ${step} legal`);
      } else if (op === 2) { // 时钟回拨/非法过去
        const { plan, rk, created } = plans[Math.floor(rnd() * plans.length)]!;
        const before = getPlan(c.db, plan.planId)?.status;
        const { r, state } = submit(c, cache, fbOf(plan, rk, { observedAtMs: created - DAY }), clock);
        assert.equal(r.accepted, false, `step ${step} past`);
        assert.equal(state, before, '非法反馈不推进账本');
      } else if (op === 3) { // 非法未来
        const { plan, rk } = plans[Math.floor(rnd() * plans.length)]!;
        const before = getPlan(c.db, plan.planId)?.status;
        const { r, state } = submit(c, cache, fbOf(plan, rk, { observedAtMs: clock + DAY }), clock);
        assert.equal(r.accepted, false, `step ${step} future`);
        assert.equal(state, before);
      } else if (op === 4) { // 版本更新
        seedMemory(c, `用户偏好${step}`, `pref-${step}`);
      } else { // 重启 + 冷缓存
        c.close(); c = mk(); cache.clear();
      }
      // 不变量：applied 计划必有合法观察记录或为遗留（本序列无遗留）
      const bad = c.db.get<any>(
        `SELECT COUNT(*) n FROM recall_plans WHERE status='applied'
           AND json_extract(note,'$.feedbackObservedAtMs') IS NOT NULL
           AND (json_extract(note,'$.feedbackObservedAtMs') < created_ms - ${TOL}
             OR json_extract(note,'$.feedbackObservedAtMs') > json_extract(note,'$.feedbackPersistedMs') + ${TOL})`);
      assert.equal(bad.n, 0, `step ${step} applied 观察时间必在因果区间`);
    }
  } finally { c.close(); removeRoot(root); }
});
