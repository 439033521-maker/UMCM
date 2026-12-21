import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { DbAdapter } from '../../src/core/db';
import { Store } from '../../src/core/store';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { applyProjectWrite } from '../../src/core/task';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { parseProjectWriteRequest } from '../../src/contracts/task';
import { parseContextRequest, parsePlanFeedback, parsePlanValidateRequest } from '../../src/contracts/context';
import { PlanCache, planWithCache, validatePlan, recordFeedback } from '../../src/core/context';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 's4-life';
const CONV = 'c1';

function seed(core: Core): void {
  core.store.registerSource({
    sourceId: SRC,
    host: 'test-host',
    profile: 'test',
    version: '1',
    capabilities: { dynamicInject: 'verified' },
  });
  ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'k1', text: '我住在杭州' })])),
  );
}

function createMemory(core: Core, op: string, text: string): { memoryId: string; revision: number } {
  const r = applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: op,
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: `city_${op}`,
      kind: 'fact',
      text,
      userAuthorized: true,
    }),
    { owner: true },
  );
  return { memoryId: r.memoryId as string, revision: r.revision as number };
}

function req(over: Record<string, unknown> = {}) {
  return parseContextRequest({
    sourceId: SRC,
    conversationId: CONV,
    turnKey: 't1',
    requestKey: 'r1',
    mode: 'tool',
    userText: '杭州',
    ...over,
  });
}

test('H02 recall 在同步只读快照内读取：只读连接可规划、写入被拒绝', () => {
  const root = tempRoot();
  const core = openCore(root);
  const ro = new DbAdapter(core.db.path, { readOnly: true });
  try {
    seed(core);
    createMemory(core, 'op1', '用户住在杭州');
    ro.applyPragmas();
    const roStore = new Store(ro);
    const before = core.store.memoryRevision();
    const cache = new PlanCache();
    const plan = planWithCache(ro, roStore, cache, req(), Date.now(), { persist: 'deferred' }); // Hotfix2 R22：只读连接只计算，主连接落账后才确认
    assert.ok(plan.blocks.length > 0);
    // 只读连接拒绝任何写入：recall 热路径不可能写 SQLite。
    assert.throws(() => ro.run("INSERT INTO meta(key,value) VALUES('x','y')"));
    assert.equal(core.store.memoryRevision(), before);
    assert.equal(ro.readOnly, true);
  } finally {
    ro.close();
    core.close();
    removeRoot(root);
  }
});

test('H02 普通新事件追加不使同轮计划失效；新真实用户轮与异输入冲突', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core);
    createMemory(core, 'op1', '用户住在杭州');
    const cache = new PlanCache();
    const first = planWithCache(core.db, core.store, cache, req());
    // 普通追加事件（无来源编辑/撤销）：memory_revision 不变，同 key 同输入返回原计划
    ingestBatch(
      core.db,
      core.store,
      parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'k2', text: '今天继续做召回' })])),
    );
    const second = planWithCache(core.db, core.store, cache, req());
    assert.equal(second.planId, first.planId);
    // 同 key 异输入
    assert.throws(
      () => planWithCache(core.db, core.store, cache, req({ userText: '上海' })),
      (e: unknown) => e instanceof UmcmError && e.code === 'OPERATION_CONFLICT',
    );
    // 新的真实用户轮必须重新选择：同 requestKey 换 turnKey 视为异输入
    assert.throws(
      () => planWithCache(core.db, core.store, cache, req({ turnKey: 't2' })),
      (e: unknown) => e instanceof UmcmError && e.code === 'OPERATION_CONFLICT',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('H02 用户纠错、遗忘与项目状态变化使旧计划失效（PLAN_STALE）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core);
    const m = createMemory(core, 'op1', '用户住在杭州');
    const cache = new PlanCache();
    const plan = planWithCache(core.db, core.store, cache, req());
    const validate = () =>
      validatePlan(
        cache,
        parsePlanValidateRequest({
          sourceId: SRC,
          conversationId: CONV,
          mode: 'tool',
          requestKey: 'r1',
          planId: plan.planId,
          memoryRevision: core.store.memoryRevision(),
        }),
        core.store.memoryRevision(),
      );

    // 用户纠错
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op2',
        sourceId: SRC,
        action: 'revise',
        scope: 'global',
        scopeId: '*',
        targetId: m.memoryId,
        expectedRevision: m.revision,
        text: '用户住在上海',
        userAuthorized: true,
      }),
      { owner: true },
    );
    assert.throws(validate, (e: unknown) => e instanceof UmcmError && e.code === 'PLAN_STALE');
    assert.throws(
      () => planWithCache(core.db, core.store, cache, req()),
      (e: unknown) => e instanceof UmcmError && e.code === 'PLAN_STALE',
    );

    // 遗忘
    const fresh = planWithCache(core.db, core.store, cache, req({ requestKey: 'r2' }));
    const m2 = createMemory(core, 'op3', '用户喜欢喝绿茶');
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op4',
        sourceId: SRC,
        action: 'forget',
        scope: 'global',
        scopeId: '*',
        targetId: m2.memoryId,
        expectedRevision: m2.revision,
        userAuthorized: true,
      }),
      { owner: true },
    );
    assert.throws(
      () =>
        validatePlan(
          cache,
          parsePlanValidateRequest({
            sourceId: SRC,
            conversationId: CONV,
            mode: 'tool',
            requestKey: 'r2',
            planId: fresh.planId,
            memoryRevision: core.store.memoryRevision(),
          }),
          core.store.memoryRevision(),
        ),
      (e: unknown) => e instanceof UmcmError && e.code === 'PLAN_STALE',
    );

    // 项目状态变化（归档）
    const project = applyProjectWrite(
      core.db,
      core.store,
      parseProjectWriteRequest({ operationId: 'p1', sourceId: SRC, action: 'create', name: 'UMCM' }),
      { owner: true },
    );
    const third = planWithCache(core.db, core.store, cache, req({ requestKey: 'r3' }));
    applyProjectWrite(
      core.db,
      core.store,
      parseProjectWriteRequest({
        operationId: 'p2',
        sourceId: SRC,
        action: 'archive',
        projectId: project.receipt.projectId as string,
      }),
      { owner: true },
    );
    assert.throws(
      () =>
        validatePlan(
          cache,
          parsePlanValidateRequest({
            sourceId: SRC,
            conversationId: CONV,
            mode: 'tool',
            requestKey: 'r3',
            planId: third.planId,
            memoryRevision: core.store.memoryRevision(),
          }),
          core.store.memoryRevision(),
        ),
      (e: unknown) => e instanceof UmcmError && e.code === 'PLAN_STALE',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('H02 TTL 到期、LRU 淘汰与 Core 重启后旧计划返回 PLAN_EXPIRED', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core);
    createMemory(core, 'op1', '用户住在杭州');

    // TTL 到期
    let now = 1_000_000;
    const ttlCache = new PlanCache(100, 1000, () => now);
    const plan = planWithCache(core.db, core.store, ttlCache, req(), now);
    now += 1001;
    assert.throws(
      () =>
        validatePlan(
          ttlCache,
          parsePlanValidateRequest({
            sourceId: SRC,
            conversationId: CONV,
            mode: 'tool',
            requestKey: 'r1',
            planId: plan.planId,
            memoryRevision: core.store.memoryRevision(),
          }),
          core.store.memoryRevision(),
        ),
      (e: unknown) => e instanceof UmcmError && e.code === 'PLAN_EXPIRED',
    );

    // LRU 淘汰
    const lru = new PlanCache(1, 60_000, () => now);
    const p1 = planWithCache(core.db, core.store, lru, req({ requestKey: 'a' }), now);
    planWithCache(core.db, core.store, lru, req({ requestKey: 'b' }), now);
    assert.equal(lru.size(), 1);
    assert.throws(
      () =>
        validatePlan(
          lru,
          parsePlanValidateRequest({
            sourceId: SRC,
            conversationId: CONV,
            mode: 'tool',
            requestKey: 'a',
            planId: p1.planId,
            memoryRevision: core.store.memoryRevision(),
          }),
          core.store.memoryRevision(),
        ),
      (e: unknown) => e instanceof UmcmError && e.code === 'PLAN_EXPIRED',
    );

    // Core 重启：新的 RAM LRU 里没有旧计划
    const restarted = new PlanCache();
    assert.throws(
      () =>
        validatePlan(
          restarted,
          parsePlanValidateRequest({
            sourceId: SRC,
            conversationId: CONV,
            mode: 'tool',
            requestKey: 'b',
            planId: plan.planId,
            memoryRevision: core.store.memoryRevision(),
          }),
          core.store.memoryRevision(),
        ),
      (e: unknown) => e instanceof UmcmError && e.code === 'PLAN_EXPIRED',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('H02 模式不匹配一律拒绝（validate 与 feedback）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core);
    createMemory(core, 'op1', '用户住在杭州');
    const cache = new PlanCache();
    const plan = planWithCache(core.db, core.store, cache, req());
    assert.throws(
      () =>
        validatePlan(
          cache,
          parsePlanValidateRequest({
            sourceId: SRC,
            conversationId: CONV,
            mode: 'dynamic',
            requestKey: 'r1',
            planId: plan.planId,
            memoryRevision: core.store.memoryRevision(),
          }),
          core.store.memoryRevision(),
        ),
      (e: unknown) => e instanceof UmcmError && e.code === 'OPERATION_CONFLICT',
    );
    assert.throws(
      () =>
        recordFeedback(
          cache,
          parsePlanFeedback({
            sourceId: SRC,
            conversationId: CONV,
            mode: 'dynamic',
            planId: plan.planId,
            requestKey: 'r1',
            status: 'tool_returned',
          }),
          core.store.memoryRevision(),
        ),
      (e: unknown) => e instanceof UmcmError && e.code === 'OPERATION_CONFLICT',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('S4 PlanFeedback：applied 必须有 verified 动态注入能力 + 匹配 hash + 观测时间', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core);
    createMemory(core, 'op1', '用户住在杭州');
    const cache = new PlanCache();
    const toolPlan = planWithCache(core.db, core.store, cache, req());
    const rev = core.store.memoryRevision();

    // 工具模式：即使 hash 匹配也不是 applied
    const toolApplied = recordFeedback(
      cache,
      parsePlanFeedback({
        sourceId: SRC,
        conversationId: CONV,
        mode: 'tool',
        planId: toolPlan.planId,
        requestKey: 'r1',
        status: 'applied',
        observedBlockSha256: toolPlan.blockSha256,
        observedAtMs: Date.now(),
      }),
      rev,
      { dynamicInjectVerified: true },
    );
    assert.equal(toolApplied.status, 'unverified');
    assert.match(toolApplied.reason ?? '', /applied_requires_dynamic_mode/);

    // 工具回执：tool_returned 正常受理（R28：观察时间须在因果区间内）
    const returnedObservedAtMs = Date.now();
    const returned = recordFeedback(
      cache,
      parsePlanFeedback({
        sourceId: SRC,
        conversationId: CONV,
        mode: 'tool',
        planId: toolPlan.planId,
        requestKey: 'r1',
        status: 'tool_returned',
        observedBlockSha256: toolPlan.blockSha256,
        observedAtMs: returnedObservedAtMs,
      }),
      rev,
      { dynamicInjectVerified: false },
    );
    assert.equal(returned.status, 'tool_returned');
    assert.equal(returned.duplicate, false);
    const again = recordFeedback(
      cache,
      parsePlanFeedback({
        sourceId: SRC,
        conversationId: CONV,
        mode: 'tool',
        planId: toolPlan.planId,
        requestKey: 'r1',
        status: 'tool_returned',
        observedBlockSha256: toolPlan.blockSha256,
        observedAtMs: returnedObservedAtMs,
      }),
      rev,
      { dynamicInjectVerified: false },
    );
    assert.equal(again.duplicate, true);

    // dynamic 模式：能力未核实 → 不接受 applied
    const dynPlan = planWithCache(core.db, core.store, cache, req({ mode: 'dynamic', requestKey: 'r2' }));
    const noCapability = recordFeedback(
      cache,
      parsePlanFeedback({
        sourceId: SRC,
        conversationId: CONV,
        mode: 'dynamic',
        planId: dynPlan.planId,
        requestKey: 'r2',
        status: 'applied',
        observedBlockSha256: dynPlan.blockSha256,
        observedAtMs: Date.now(),
      }),
      rev,
      { dynamicInjectVerified: false },
    );
    assert.equal(noCapability.status, 'unverified');
    assert.match(noCapability.reason ?? '', /applied_requires_verified_dynamic_inject/);

    // hash 不匹配 → 不接受 applied
    const wrongHash = recordFeedback(
      cache,
      parsePlanFeedback({
        sourceId: SRC,
        conversationId: CONV,
        mode: 'dynamic',
        planId: dynPlan.planId,
        requestKey: 'r2',
        status: 'applied',
        observedBlockSha256: 'deadbeef',
        observedAtMs: Date.now(),
      }),
      rev,
      { dynamicInjectVerified: true },
    );
    assert.equal(wrongHash.status, 'unverified');

    // 缺观测时间 → 不接受 applied
    const noTime = recordFeedback(
      cache,
      parsePlanFeedback({
        sourceId: SRC,
        conversationId: CONV,
        mode: 'dynamic',
        planId: dynPlan.planId,
        requestKey: 'r2',
        status: 'applied',
        observedBlockSha256: dynPlan.blockSha256,
      }),
      rev,
      { dynamicInjectVerified: true },
    );
    assert.equal(noTime.status, 'unverified');

    // 全部证据齐备（verified 能力 + dynamic + hash + 观测时间）才记 applied
    const applied = recordFeedback(
      cache,
      parsePlanFeedback({
        sourceId: SRC,
        conversationId: CONV,
        mode: 'dynamic',
        planId: dynPlan.planId,
        requestKey: 'r2',
        status: 'applied',
        observedBlockSha256: dynPlan.blockSha256,
        observedAtMs: Date.now(),
      }),
      rev,
      { dynamicInjectVerified: true },
    );
    assert.equal(applied.status, 'applied');

    // 已过期计划的反馈只回执 unverified，不补写历史
    const empty = new PlanCache();
    const expired = recordFeedback(
      empty,
      parsePlanFeedback({
        sourceId: SRC,
        conversationId: CONV,
        mode: 'tool',
        planId: toolPlan.planId,
        requestKey: 'r1',
        status: 'tool_returned',
      }),
      rev,
    );
    assert.equal(expired.accepted, false);
    assert.equal(expired.status, 'unverified');
  } finally {
    core.close();
    removeRoot(root);
  }
});
