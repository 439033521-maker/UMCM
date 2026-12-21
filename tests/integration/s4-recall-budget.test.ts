import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { parseContextRequest } from '../../src/contracts/context';
import { planContext, blockCost, PLAN_ENVELOPE_OVERHEAD } from '../../src/core/context';
import { estimateTokens } from '../../src/runtime/model';

const SRC = 's4-budget';
const CONV = 'c1';

function seed(core: Core, events: { key: string; text: string }[]): void {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, events.map((e) => envelope(SRC, CONV, { eventKey: e.key, text: e.text })))),
  );
}

function memory(core: Core, op: string, subjectKey: string, text: string): string {
  const r = applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: op,
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey,
      kind: 'fact',
      text,
      userAuthorized: true,
    }),
    { owner: true },
  );
  return r.memoryId as string;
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

test('R03 预算：标签/引用/格式开销全部计入，且总量不超过预算', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    memory(core, 'op1', 'city', '用户住在杭州');
    const plan = planContext(core.db, core.store, req());
    assert.equal(plan.tokenEstimate, 'estimated');
    assert.ok(plan.blocks.length > 0);
    const counted = { kind: 'estimated' as const, count: estimateTokens };
    const sum = plan.blocks.reduce((acc, b) => acc + blockCost(b, counted), 0);
    // 每块按完整 JSON（标签+正文+引用+结构）计数，另加固定外层开销。
    assert.equal(plan.estimatedTokens, PLAN_ENVELOPE_OVERHEAD + sum);
    assert.ok(plan.estimatedTokens <= plan.budget);
    // 只算正文会低估：块开销必须大于正文长度。
    const first = plan.blocks[0]!;
    assert.ok(blockCost(first, counted) > estimateTokens(first.text));
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('R03 预算耗尽：整条选择、不截断；零预算与无命中返回空块', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    for (let i = 0; i < 6; i += 1) {
      memory(core, `op${i}`, `city_${i}`, `用户住在杭州，编号 ${i}，${'补充说明'.repeat(20)}`);
    }
    const tight = planContext(core.db, core.store, req({ maxExtraTokens: 400 }));
    assert.ok(tight.estimatedTokens <= 400);
    for (const b of tight.blocks) assert.equal(b.text.includes('…'), false);

    const zero = planContext(core.db, core.store, req({ maxExtraTokens: 0, requestKey: 'r0' }));
    assert.equal(zero.blocks.length, 0);
    assert.equal(zero.estimatedTokens, 0);

    const miss = planContext(core.db, core.store, req({ userText: '今天天气怎么样', requestKey: 'r2' }));
    assert.equal(miss.blocks.length, 0);
    assert.equal(miss.estimatedTokens, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('R03 已在上下文的内容不重复注入', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    const id = memory(core, 'op1', 'city', '用户住在杭州');
    const visible = planContext(core.db, core.store, req({ visibleMemoryIds: [id] }));
    assert.equal(visible.blocks.filter((b) => b.kind === 'memory').length, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('R03 实际预算取用户配置、请求预算与宿主剩余预算的最小值', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    memory(core, 'op1', 'city', '用户住在杭州');
    const config = { maxExtraTokens: 300 };
    // 请求预算更小
    const a = planContext(core.db, core.store, req({ maxExtraTokens: 150 }), Date.now(), { config });
    assert.equal(a.budget, 150);
    // 用户配置更小
    const b = planContext(core.db, core.store, req({ maxExtraTokens: 1000, requestKey: 'r2' }), Date.now(), { config });
    assert.equal(b.budget, 300);
    // 宿主剩余预算最小
    const c = planContext(core.db, core.store, req({ maxExtraTokens: 1000, remainingTokens: 80, requestKey: 'r3' }), Date.now(), { config });
    assert.equal(c.budget, 80);
    assert.ok(c.estimatedTokens <= 80);
    // 任务与近期证据各自受上限约束，记忆只用剩余预算
    const d = planContext(core.db, core.store, req({ requestKey: 'r4' }), Date.now(), {
      config: { maxExtraTokens: 1200, taskBudget: 400, evidenceBudget: 500 },
    });
    assert.equal(d.budget, 1200);
  } finally {
    core.close();
    removeRoot(root);
  }
});
