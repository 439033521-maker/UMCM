// S5-M2.1 M2.1-L02：持久化召回账本（Recall Ledger）。
// 断言：账本字段完整性、状态与可见性正交、工具返回时间、幂等重试、身份与指纹、账本不保存正文。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openCore, removeRoot, tempRoot, type Core } from '../helpers';
import { createMemoryAtRevision, type MemoryRef } from '../m21-fixtures';
import {
  persistPlan,
  findPlan,
  planItems,
  recordPlanStatus,
  recordVisibility,
  markHostChange,
  injectedVersions,
  contentFingerprint,
  PLAN_STATUSES,
  VISIBILITY_STATES,
} from '../../src/core/recall-ledger';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'l02-src';
const CONV = 'conv-l02';

function core(): Core {
  const c = openCore(tempRoot('umcm-l02-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  return c;
}

function makePlan(
  c: Core,
  opts: { planId: string; requestKey?: string; turnKey?: string; text?: string; revision?: number; memoryRef?: MemoryRef; toolCallRef?: string | null; nowMs?: number; expiresMs?: number | null },
): { block: string; contentSha: string; blockSha: string; memoryId: string; revision: number } {
  const text = opts.text ?? '用户偏好使用深色主题';
  // 账本条目必须引用真实存在的记忆版本：未显式给定引用时按生产写入路径创建。
  const ref =
    opts.memoryRef ??
    createMemoryAtRevision(c, {
      sourceId: SRC,
      operationId: `l02-${opts.planId}`,
      subjectKey: `l02.${opts.planId}`,
      text,
      revision: opts.revision ?? 1,
      nowMs: opts.nowMs ?? NOW,
    });
  const memoryId = ref.memoryId;
  const revision = ref.revision;
  const block = `[记忆|${memoryId}|r${revision}] ${text}`;
  const blockSha = createHash('sha256').update(block).digest('hex');
  const contentSha = contentFingerprint(text);
  persistPlan(c.db, { inputHash: 'test-input-hash',
    planId: opts.planId,
    sourceId: SRC,
    conversationId: CONV,
    turnKey: opts.turnKey ?? 'turn-1',
    requestKey: opts.requestKey ?? `rk-${opts.planId}`,
    mode: 'tool',
    blockSha256: blockSha,
    memoryRevision: 1,
    budget: 1200,
    estimatedTokens: 64,
    tokenEstimate: 'estimated',
    toolCallRef: opts.toolCallRef ?? null,
    items: [
      {
        memoryId,
        revision,
        contentSha256: contentSha,
        blockSha256: blockSha,
        charLen: text.length,
        estimatedTokens: 32,
        itemStatus: 'selected',
      },
    ],
    nowMs: opts.nowMs ?? NOW,
    expiresMs: opts.expiresMs ?? null,
  });
  return { block, contentSha, blockSha, memoryId, revision };
}

test('L02-01 账本记录计划身份、宿主来源、会话身份、请求与轮次身份', () => {
  const c = core();
  makePlan(c, { planId: 'p01', requestKey: 'rk-01', turnKey: 'turn-7' });
  const plan = findPlan(c.db, SRC, CONV, 'rk-01', 'tool');
  assert.ok(plan !== undefined);
  assert.equal(plan.planId, 'p01');
  assert.equal(plan.sourceId, SRC);
  assert.equal(plan.conversationId, CONV);
  assert.equal(plan.requestKey, 'rk-01');
  assert.equal(plan.turnKey, 'turn-7');
  assert.equal(plan.mode, 'tool');
  assert.equal(plan.createdMs, NOW);
  c.close();
  removeRoot(c.root);
});

test('L02-02 账本记录记忆 ID、具体记忆版本、注入内容指纹与计划创建时间', () => {
  const c = core();
  const made = makePlan(c, { planId: 'p02', revision: 3 });
  const items = planItems(c.db, 'p02');
  assert.equal(items.length, 1);
  assert.equal(items[0].memoryId, made.memoryId, '账本必须忠实记录真实记忆 ID');
  assert.equal(items[0].revision, 3, '账本必须记录具体记忆版本');
  assert.equal(items[0].contentSha256, made.contentSha);
  assert.equal(items[0].blockSha256, made.blockSha);
  assert.equal(items[0].createdMs, NOW);
  assert.equal(items[0].itemStatus, 'selected');
  c.close();
  removeRoot(c.root);
});

test('L02-03 计划生成时工具返回时间为空，且状态为 planned、可见性为 unknown', () => {
  const c = core();
  makePlan(c, { planId: 'p03' });
  const plan = findPlan(c.db, SRC, CONV, 'rk-p03', 'tool');
  assert.ok(plan !== undefined);
  assert.equal(plan.status, 'planned');
  assert.equal(plan.returnedMs, null);
  assert.equal(plan.visibilityState, 'unknown');
  c.close();
  removeRoot(c.root);
});

test('L02-04 工具返回时间在首次返回时写入', () => {
  const c = core();
  makePlan(c, { planId: 'p04' });
  recordPlanStatus(c.db, 'p04', 'returned', NOW + 500);
  const plan = findPlan(c.db, SRC, CONV, 'rk-p04', 'tool');
  assert.ok(plan !== undefined);
  assert.equal(plan.status, 'returned');
  assert.equal(plan.returnedMs, NOW + 500);
  c.close();
  removeRoot(c.root);
});

test('L02-05 重试与重复反馈幂等：返回时间不被覆盖，计划与条目数量不变', () => {
  const c = core();
  makePlan(c, { planId: 'p05' });
  recordPlanStatus(c.db, 'p05', 'returned', NOW + 500);
  recordPlanStatus(c.db, 'p05', 'returned', NOW + 9_000);
  recordPlanStatus(c.db, 'p05', 'returned', NOW + 20_000);
  const plan = findPlan(c.db, SRC, CONV, 'rk-p05', 'tool');
  assert.ok(plan !== undefined);
  assert.equal(plan.returnedMs, NOW + 500, '首次返回时间必须保持不变');
  const plans = c.db.all<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plans');
  const items = c.db.all<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plan_items');
  assert.equal(plans[0].n, 1);
  assert.equal(items[0].n, 1);
  c.close();
  removeRoot(c.root);
});

test('L02-06 工具返回不得自动认定为模型实际可见', () => {
  const c = core();
  makePlan(c, { planId: 'p06' });
  recordPlanStatus(c.db, 'p06', 'returned', NOW + 100);
  const afterReturn = findPlan(c.db, SRC, CONV, 'rk-p06', 'tool');
  assert.ok(afterReturn !== undefined);
  assert.equal(afterReturn.status, 'returned');
  assert.equal(afterReturn.visibilityState, 'unknown', 'tool_returned 不得升级为 visible');
  // 只有带来源与核对证据的显式核对才能变为 visible。
  const visible = recordVisibility(c.db, {
    planId: 'p06',
    state: 'visible',
    source: 'host-observation',
    evidence: 'host-message-42 contains block',
    nowMs: NOW + 200,
    hostMessageRef: 'host-msg-42',
  });
  assert.equal(visible.visibilityState, 'visible');
  assert.equal(visible.visibilityCheckedMs, NOW + 200);
  assert.equal(visible.hostMessageRef, 'host-msg-42');
  c.close();
  removeRoot(c.root);
});

test('L02-07 状态维度与可见性维度正交：状态流转不改变可见性', () => {
  const c = core();
  makePlan(c, { planId: 'p07' });
  recordVisibility(c.db, { planId: 'p07', state: 'visible', source: 'host', evidence: 'e1', nowMs: NOW + 10 });
  // R18 状态机合法序：returned→unverified→skipped→applied（applied 吸收）
  for (const status of ['returned', 'unverified', 'skipped', 'applied'] as const) {
    recordPlanStatus(c.db, 'p07', status, NOW + 20);
    const plan = findPlan(c.db, SRC, CONV, 'rk-p07', 'tool');
    assert.ok(plan !== undefined);
    assert.equal(plan.status, status);
    assert.equal(plan.visibilityState, 'visible', `状态 ${status} 不得改写可见性`);
  }
  c.close();
  removeRoot(c.root);
});

test('L02-08 可见性未知与确认不再可见是两个独立状态', () => {
  const c = core();
  makePlan(c, { planId: 'p08a' });
  makePlan(c, { planId: 'p08b', requestKey: 'rk-p08b' });
  const unknown = findPlan(c.db, SRC, CONV, 'rk-p08a', 'tool');
  const notVisible = recordVisibility(c.db, { planId: 'p08b', state: 'not_visible', source: 'host', nowMs: NOW + 30 });
  assert.ok(unknown !== undefined);
  assert.equal(unknown.visibilityState, 'unknown');
  assert.equal(unknown.visibilitySource, null);
  assert.equal(notVisible.visibilityState, 'not_visible');
  assert.equal(notVisible.visibilitySource, 'host');
  c.close();
  removeRoot(c.root);
});

test('L02-09 计划失效（expired/withdrawn）被记录而不是删除', () => {
  const c = core();
  makePlan(c, { planId: 'p09', expiresMs: NOW + 1000 });
  recordPlanStatus(c.db, 'p09', 'expired', NOW + 1000);
  const plan = findPlan(c.db, SRC, CONV, 'rk-p09', 'tool');
  assert.ok(plan !== undefined);
  assert.equal(plan.status, 'expired');
  assert.equal(plan.expiresMs, NOW + 1000);
  const n = c.db.all<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plans WHERE plan_id=?', 'p09');
  assert.equal(n[0].n, 1);
  c.close();
  removeRoot(c.root);
});

test('L02-10 状态与可见性取值集合完整（计划生成/工具返回/宿主应用/实际可见/未知/不再可见/失效）', () => {
  assert.deepEqual([...PLAN_STATUSES], ['planned', 'returned', 'applied', 'skipped', 'unverified', 'expired', 'withdrawn']);
  assert.deepEqual([...VISIBILITY_STATES], ['unknown', 'visible', 'not_visible', 'host_compacted', 'host_restarted']);
});

test('L02-11 工具调用关联被持久化，并参与幂等与冲突判定', () => {
  const c = core();
  const first = makePlan(c, { planId: 'p11', requestKey: 'rk-11', toolCallRef: 'tc-1' });
  const plan = findPlan(c.db, SRC, CONV, 'rk-11', 'tool');
  assert.ok(plan !== undefined);
  assert.equal(plan.toolCallRef, 'tc-1');
  // 同 requestKey + 同指纹 + 同工具调用：幂等
  // 同一请求重试：引用同一条真实记忆版本，指纹相同 → 幂等。
  const again = makePlan(c, { planId: 'p11-dup', requestKey: 'rk-11', toolCallRef: 'tc-1', memoryRef: { memoryId: first.memoryId, revision: first.revision } });
  assert.ok(again.blockSha.length > 0);
  assert.equal(again.blockSha, first.blockSha);
  assert.equal(c.db.all<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plans')[0].n, 1);
  // 同 requestKey 但工具调用不同：冲突
  assert.throws(
    () => makePlan(c, { planId: 'p11-x', requestKey: 'rk-11', toolCallRef: 'tc-2', memoryRef: { memoryId: first.memoryId, revision: first.revision } }),
    /OPERATION_CONFLICT|工具调用/,
  );
  c.close();
  removeRoot(c.root);
});

test('L02-12 同一会话不同轮次/请求的计划互不覆盖', () => {
  const c = core();
  makePlan(c, { planId: 'p12a', requestKey: 'rk-a', turnKey: 'turn-1' });
  makePlan(c, { planId: 'p12b', requestKey: 'rk-b', turnKey: 'turn-2' });
  const a = findPlan(c.db, SRC, CONV, 'rk-a', 'tool');
  const b = findPlan(c.db, SRC, CONV, 'rk-b', 'tool');
  assert.ok(a !== undefined && b !== undefined);
  assert.equal(a.planId, 'p12a');
  assert.equal(b.planId, 'p12b');
  recordPlanStatus(c.db, 'p12b', 'applied', NOW + 10);
  const injected = injectedVersions(c.db, SRC, CONV, { turnKey: 'turn-2' });
  assert.equal(injected.length, 1);
  assert.equal(injected[0].planId, 'p12b');
  c.close();
  removeRoot(c.root);
});

test('L02-13 宿主压缩/重启批量变更只改可见性，不改计划状态与返回时间', () => {
  const c = core();
  makePlan(c, { planId: 'p13' });
  recordPlanStatus(c.db, 'p13', 'returned', NOW + 5);
  const changed = markHostChange(c.db, { sourceId: SRC, conversationId: CONV, kind: 'host_compacted', nowMs: NOW + 50, evidence: 'compact-1' });
  assert.equal(changed, 1);
  const plan = findPlan(c.db, SRC, CONV, 'rk-p13', 'tool');
  assert.ok(plan !== undefined);
  assert.equal(plan.visibilityState, 'host_compacted');
  assert.equal(plan.status, 'returned');
  assert.equal(plan.returnedMs, NOW + 5);
  c.close();
  removeRoot(c.root);
});

test('L02-14 账本只保存身份与指纹，不保存注入正文', () => {
  const c = core();
  const secret = '这是一段不应进入账本的记忆正文-唯一标记-ABC123';
  makePlan(c, { planId: 'p14', text: secret });
  // pragma_table_info 不带 table_name 列：分别取两张账本表的列清单后合并。
  const cols = [
    ...c.db.all<{ name: string }>("SELECT name FROM pragma_table_info('recall_plans')").map((x) => ({ name: x.name, table_name: 'recall_plans' })),
    ...c.db.all<{ name: string }>("SELECT name FROM pragma_table_info('recall_plan_items')").map((x) => ({ name: x.name, table_name: 'recall_plan_items' })),
  ];
  for (const col of cols) {
    assert.ok(!['text', 'content', 'body', 'block_text'].includes(col.name), `账本不应有正文列：${col.table_name}.${col.name}`);
  }
  const hit = c.db.all<{ n: number }>(
    `SELECT (SELECT COUNT(*) FROM recall_plans WHERE block_sha256 LIKE '%ABC123%' OR note LIKE '%ABC123%')
          + (SELECT COUNT(*) FROM recall_plan_items WHERE content_sha256 LIKE '%ABC123%' OR block_sha256 LIKE '%ABC123%') AS n`,
  );
  assert.equal(hit[0].n, 0);
  c.close();
  removeRoot(c.root);
});

test('L02-15 未知计划的状态写入不产生新行（账本不被伪造）', () => {
  const c = core();
  recordPlanStatus(c.db, 'no-such-plan', 'returned', NOW);
  const n = c.db.all<{ n: number }>('SELECT COUNT(*) AS n FROM recall_plans');
  assert.equal(n[0].n, 0);
  assert.throws(
    () => recordVisibility(c.db, { planId: 'no-such-plan', state: 'visible', source: 'host', evidence: 'e', nowMs: NOW }),
    /NOT_FOUND|不存在/,
  );
  c.close();
  removeRoot(c.root);
});
