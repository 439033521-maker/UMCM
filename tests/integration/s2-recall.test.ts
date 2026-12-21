import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { applyProjectWrite, applyTaskWrite } from '../../src/core/task';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { parseProjectWriteRequest, parseTaskWriteRequest } from '../../src/contracts/task';
import { parseContextRequest, parsePlanFeedback, parsePlanValidateRequest } from '../../src/contracts/context';
import { PlanCache, planWithCache, validatePlan, recordFeedback, planContext } from '../../src/core/context';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 's2-recall';
const CONV = 'c1';
const OTHER = 'c2';

function seed(core: Core, conversationId: string, events: { key: string; text: string; actor?: 'human' | 'assistant' }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: { dynamicInject: 'verified' } });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, conversationId, events.map((e) => envelope(SRC, conversationId, { eventKey: e.key, text: e.text, actor: e.actor ?? 'human' })))),
  );
  return r.committed.map((c) => c.eventId as number);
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

test('R01/R02 词法门槛：唯一词命中才注入，无关词不召回', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, CONV, [{ key: 'k1', text: '我住在杭州' }]);
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op1',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'city',
        kind: 'fact',
        text: '用户住在杭州',
        userAuthorized: true,
      }),
      { owner: true },
    );
    const hit = planContext(core.db, core.store, req());
    const mem = hit.blocks.filter((b) => b.kind === 'memory');
    assert.equal(mem.length, 1);
    assert.match(mem[0]?.text ?? '', /用户住在杭州/);
    assert.match(mem[0]?.refs[0] ?? '', /^memory:/);
    // 无关词：门槛拦截，不注入
    const miss = planContext(core.db, core.store, req({ userText: '今天天气怎么样', requestKey: 'r2' }));
    assert.equal(miss.blocks.filter((b) => b.kind === 'memory').length, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('R03 去重：已在上下文或与用户原话相同的记忆不重复注入', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, CONV, [{ key: 'k1', text: '我住在杭州' }]);
    const created = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op1',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'city',
        kind: 'fact',
        text: '用户住在杭州',
        userAuthorized: true,
      }),
      { owner: true },
    );
    const visible = planContext(core.db, core.store, req({ visibleMemoryIds: [created.memoryId as string] }));
    assert.equal(visible.blocks.filter((b) => b.kind === 'memory').length, 0);
    const same = planContext(core.db, core.store, req({ userText: '用户住在杭州', requestKey: 'r3' }));
    assert.equal(same.blocks.filter((b) => b.kind === 'memory').length, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('R04 续接：无词短句走任务与近期证据分支', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, CONV, [{ key: 'k1', text: '把 UMCM 的召回做完' }]);
    seed(core, OTHER, [{ key: 'o1', text: '昨天我们讨论过召回的预算上限' }]);
    const project = applyProjectWrite(
      core.db,
      core.store,
      parseProjectWriteRequest({ operationId: 'p1', sourceId: SRC, action: 'create', name: 'UMCM' }),
      { owner: true },
    );
    const projectId = project.receipt.projectId as string;
    core.db.run('UPDATE conversations SET project_id=? WHERE source_id=? AND native_id IN (?,?)', projectId, SRC, CONV, OTHER);
    applyTaskWrite(
      core.db,
      core.store,
      parseTaskWriteRequest({
        operationId: 't1',
        sourceId: SRC,
        action: 'create',
        projectId,
        patch: { title: '实现召回', goal: '完成 D4 召回选择' },
        evidenceRefs: [{ eventId: e1, quote: '把 UMCM 的召回做完', fieldKey: 'goal' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const plan = planContext(core.db, core.store, req({ userText: '继续' }));
    assert.equal(plan.continuation, true);
    assert.equal(plan.projectId, projectId);
    const taskBlock = plan.blocks.find((b) => b.kind === 'task');
    assert.ok(taskBlock);
    assert.match(taskBlock?.text ?? '', /完成 D4 召回选择/);
    const evidence = plan.blocks.filter((b) => b.kind === 'recent_evidence');
    const evidenceText = evidence.map((b) => b.text ?? '').join('\n');
    // A16 新契约：当前会话自身的近期未整理证据同样可作为候选；同项目其他会话仍可用
    assert.ok(evidence.length >= 1, '必须注入近期证据');
    assert.match(evidenceText, /近期记录，未整理成长期记忆/);
    assert.match(evidenceText, /召回的预算上限/, '同项目其他会话的近期证据仍可用于续接');
    assert.match(evidenceText, /把 UMCM 的召回做完/, '当前会话自身的近期未整理证据可作为候选');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('R05 预算：按整条选择，放不下不截断', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, CONV, [{ key: 'k1', text: '我住在杭州' }]);
    for (let i = 0; i < 3; i += 1) {
      applyMemoryUpdate(
        core.db,
        core.store,
        parseMemoryUpdateRequest({
          operationId: `op${i}`,
          sourceId: SRC,
          action: 'create',
          scope: 'global',
          scopeId: '*',
          subjectKey: `city_${i}`,
          kind: 'fact',
          text: `用户住在杭州，编号 ${i}，${'补充说明'.repeat(20)}`,
          userAuthorized: true,
        }),
        { owner: true },
      );
    }
    const tight = planContext(core.db, core.store, req({ maxExtraTokens: 60 }));
    assert.ok(tight.estimatedTokens <= 60);
    for (const b of tight.blocks) {
      // 整条注入，不出现截断标记
      assert.equal(b.text.includes('…'), false);
    }
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('H01/H02 计划缓存：同 key 复用、异输入 409、版本变化 PLAN_STALE、校验与反馈', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, CONV, [{ key: 'k1', text: '我住在杭州' }]);
    const cache = new PlanCache();
    const first = planWithCache(core.db, core.store, cache, req());
    const second = planWithCache(core.db, core.store, cache, req());
    assert.equal(first.planId, second.planId);
    assert.throws(
      () => planWithCache(core.db, core.store, cache, req({ userText: '上海' })),
      (err: unknown) => err instanceof UmcmError && err.code === 'OPERATION_CONFLICT',
    );
    // 版本变化后同 key 拒绝
    core.store.bumpMemoryRevision();
    assert.throws(
      () => planWithCache(core.db, core.store, cache, req()),
      (err: unknown) => err instanceof UmcmError && err.code === 'PLAN_STALE',
    );
    // 校验：过期计划 PLAN_EXPIRED
    assert.throws(
      () =>
        validatePlan(
          cache,
          parsePlanValidateRequest({ sourceId: SRC, conversationId: CONV, mode: 'tool', requestKey: 'r1', planId: first.planId, memoryRevision: core.store.memoryRevision() }),
          core.store.memoryRevision(),
        ),
      (err: unknown) => err instanceof UmcmError && err.code === 'PLAN_STALE',
    );
    const fresh = planWithCache(core.db, core.store, cache, req({ requestKey: 'r9' }));
    const valid = validatePlan(
      cache,
      parsePlanValidateRequest({ sourceId: SRC, conversationId: CONV, mode: 'tool', requestKey: 'r9', planId: fresh.planId, memoryRevision: core.store.memoryRevision() }),
      core.store.memoryRevision(),
    );
    assert.equal(valid.planId, fresh.planId);
    // 反馈：applied 必须有实际出站证据且 hash 匹配
    const noEvidence = recordFeedback(
      cache,
      parsePlanFeedback({ sourceId: SRC, conversationId: CONV, mode: 'tool', planId: fresh.planId, requestKey: 'r9', status: 'applied' }),
      core.store.memoryRevision(),
    );
    assert.equal(noEvidence.status, 'unverified');
    const wrongHash = recordFeedback(
      cache,
      parsePlanFeedback({ sourceId: SRC, conversationId: CONV, mode: 'tool', planId: fresh.planId, requestKey: 'r9', status: 'applied', observedBlockSha256: 'deadbeef' }),
      core.store.memoryRevision(),
    );
    assert.equal(wrongHash.status, 'unverified');
    // S4 §7.1 修订：工具模式的工具回执不构成 applied（工具返回不是自动注入），
    // 即使 block hash 匹配也只记 unverified，并给出来源原因码。
    const toolApplied = recordFeedback(
      cache,
      parsePlanFeedback({ sourceId: SRC, conversationId: CONV, mode: 'tool', planId: fresh.planId, requestKey: 'r9', status: 'applied', observedBlockSha256: fresh.blockSha256 }),
      core.store.memoryRevision(),
    );
    assert.equal(toolApplied.status, 'unverified');
    assert.match(toolApplied.reason ?? '', /applied_requires_dynamic_mode/);
    // Hotfix3 R28：缺观察时间的非法 applied 不推进、不记 RAM 重复，
    // 重复提交仍明确拒绝（修正后合法反馈可重试，不被锁死）
    const again = recordFeedback(
      cache,
      parsePlanFeedback({ sourceId: SRC, conversationId: CONV, mode: 'tool', planId: fresh.planId, requestKey: 'r9', status: 'applied', observedBlockSha256: fresh.blockSha256 }),
      core.store.memoryRevision(),
    );
    assert.equal(again.accepted, false);
    assert.equal(again.duplicate, false);
    assert.match(again.reason ?? '', /missing_observed_at/);
    // LRU 丢失后 PLAN_EXPIRED
    cache.clear();
    assert.throws(
      () =>
        validatePlan(
          cache,
          parsePlanValidateRequest({ sourceId: SRC, conversationId: CONV, mode: 'tool', requestKey: 'r9', planId: fresh.planId, memoryRevision: core.store.memoryRevision() }),
          core.store.memoryRevision(),
        ),
      (err: unknown) => err instanceof UmcmError && err.code === 'PLAN_EXPIRED',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('R06 dynamic 模式需要 verified 能力；recall 只读不写库', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, CONV, [{ key: 'k1', text: '我住在杭州' }]);
    const before = core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories');
    const plan = planContext(core.db, core.store, req({ mode: 'dynamic' }));
    assert.equal(plan.mode, 'dynamic');
    const after = core.db.get<{ n: number }>('SELECT COUNT(*) n FROM memories');
    assert.equal(after?.n, before?.n);
    const rev = core.store.memoryRevision();
    planContext(core.db, core.store, req({ requestKey: 'r2', userText: '上海' }));
    assert.equal(core.store.memoryRevision(), rev);
  } finally {
    core.close();
    removeRoot(root);
  }
});
