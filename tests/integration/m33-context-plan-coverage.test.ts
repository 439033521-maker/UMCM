// S5-M3.3 D 专项：ContextPlan 多事实覆盖确定性修复。
// 机制：子句事实需求（判别二元组，子句间共享的实体/主题二元组不算
// 区分证据）+ 候选池 df 加权增量增益；覆盖未满足需求的互补候选豁免
// 首块主导存在性裁剪，无增益无新分面者延迟第二轮不先占预算。
// 合成领域（茶窑/织机），不引用评测实体。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { parseContextRequest } from '../../src/contracts/context';
import { planContext } from '../../src/core/context';
import { clauseNeeds, clauseNeedHits } from '../../src/core/retrieval';

const SRC = 'm33d-test';
const CONV = 'c1';

function seed(core: Core, facts: { key: string; text: string }[]): Map<string, string> {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV,
    facts.map((f) => envelope(SRC, CONV, { eventKey: f.key, text: f.text })))));
  const ids = new Map<string, string>();
  for (const f of facts) {
    const r = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: `op-${f.key}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
      subjectKey: f.key, kind: 'fact', text: f.text, userAuthorized: true,
    }), { owner: true });
    ids.set(f.key, r.memoryId as string);
  }
  return ids;
}

function planKeys(core: Core, ids: Map<string, string>, userText: string, maxExtraTokens = 800): string[] {
  const keyById = new Map([...ids].map(([k, id]) => [id, k]));
  const plan = planContext(core.db, core.store, parseContextRequest({
    sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: `r-${userText}-${maxExtraTokens}`,
    mode: 'tool', userText, maxExtraTokens,
  }));
  assert.ok(plan.estimatedTokens <= maxExtraTokens, '计划不得超预算');
  return plan.blocks.filter((b) => b.kind === 'memory')
    .flatMap((b) => b.refs.map((r) => keyById.get(r.split('@')[0]!.replace('memory:', '')) ?? r));
}

test('m33d 子句需求：共享实体二元组不算判别证据，单子句无需求', () => {
  const needs = clauseNeeds('巡窑师沈青的巡窑班次和账房保管沈青的验账标记分别是什么');
  assert.equal(needs.length, 2);
  // 两子句共享的人名二元组不得出现在任一需求的判别集合中。
  for (const need of needs) {
    assert.equal(need.discriminative.includes('沈青'), false);
  }
  assert.ok(needs[0]!.discriminative.includes('巡窑'));
  assert.ok(needs[1]!.discriminative.includes('验账'));
  // 账房事实只命中第二需求，不冒充覆盖第一需求。
  const hits = clauseNeedHits(needs, '账房保管沈青给每本账册贴上蓝色验账标记才准入库');
  assert.equal(hits[0]!.includes('巡窑'), false);
  assert.ok(hits[1]!.length >= 2);
  // 单子句查询无子句需求（单事实保持严格裁剪）。
  assert.deepEqual(clauseNeeds('茶窑开窑前要先做什么预热'), []);
});

test('m33d 多属性互补：结果子句事实不被首块存在性裁剪误排', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core, [
      { key: 'preheat', text: '茶窑开窑前须先用小火预热窑膛两小时以免陶坯开裂' },
      { key: 'result', text: '茶窑封窑后窑温曲线明显更平稳，成品釉色也更均匀' },
      { key: 'other', text: '茶窑的烟囱每季度清理一次积灰' },
    ]);
    const keys = planKeys(core, ids, '茶窑开窑前要先做什么预热，封窑后效果如何');
    assert.ok(keys.includes('preheat'), `预热事实应在计划中: ${keys}`);
    assert.ok(keys.includes('result'), `结果事实应在计划中: ${keys}`);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('m33d 多实体同名：兄弟事实延迟，预算内互补事实优先', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core, [
      { key: 'keeper-mark', text: '账房保管沈青给每本账册贴上蓝色验账标记才准入库' },
      { key: 'keeper-lock', text: '账房保管沈青把账册锁在账房木柜的第二层抽屉' },
      { key: 'keeper-damp', text: '账房保管沈青把受潮的账册单独放在通风架上等待晾干' },
      { key: 'patrol-shift', text: '巡窑师沈青只在周一至周四巡窑，周五上午复盘窑温记录' },
    ]);
    // 预算只够约两块：无增益的兄弟事实不得先占预算挤出巡窑班次。
    const keys = planKeys(core, ids, '巡窑师沈青的巡窑班次和账房保管沈青的验账标记分别是什么', 500);
    assert.ok(keys.includes('keeper-mark'), `验账标记应在计划中: ${keys}`);
    assert.ok(keys.includes('patrol-shift'), `巡窑班次应在计划中: ${keys}`);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('m33d 部分答案：有答案子句注入，无增益同主题块仍被裁剪', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core, [
      { key: 'preheat', text: '茶窑开窑前须先用小火预热窑膛两小时以免陶坯开裂' },
      { key: 'chimney', text: '茶窑的烟囱每季度清理一次积灰并检查砖缝' },
      { key: 'fuel', text: '茶窑烧窑用的松木柴堆在窑棚东侧的干燥处' },
    ]);
    // 第二子句（封窑效果）无任何事实覆盖：不得为凑覆盖注入同主题异属性块。
    const keys = planKeys(core, ids, '茶窑开窑前要先做什么预热，封窑后效果如何');
    assert.ok(keys.includes('preheat'), `预热事实应在计划中: ${keys}`);
    assert.equal(keys.includes('chimney'), false, `无增益块不应注入: ${keys}`);
    assert.equal(keys.includes('fuel'), false, `无增益块不应注入: ${keys}`);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('m33d 全无答案多子句：不因需求豁免注入无关事实', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core, [
      { key: 'preheat', text: '茶窑开窑前须先用小火预热窑膛两小时以免陶坯开裂' },
      { key: 'chimney', text: '茶窑的烟囱每季度清理一次积灰并检查砖缝' },
    ]);
    const keys = planKeys(core, ids, '织机综框是什么材质，帆船桅杆有多高');
    assert.deepEqual(keys, [], `全无答案不应注入: ${keys}`);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('m33d 单事实严格裁剪不变：同主题异属性后续块仍被存在性裁剪', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core, [
      { key: 'preheat', text: '茶窑开窑前须先用小火预热窑膛两小时以免陶坯开裂' },
      { key: 'chimney', text: '茶窑的烟囱每季度清理一次积灰并检查砖缝' },
      { key: 'fuel', text: '茶窑烧窑用的松木柴堆在窑棚东侧的干燥处' },
    ]);
    const keys = planKeys(core, ids, '茶窑开窑前要先做什么预热处理');
    assert.ok(keys.includes('preheat'), `答案应在计划中: ${keys}`);
    assert.equal(keys.includes('chimney'), false, `单事实同主题块不应注入: ${keys}`);
    assert.equal(keys.includes('fuel'), false, `单事实同主题块不应注入: ${keys}`);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('m33d 预算不足记录：整条选择不截断，需求覆盖优先于重复块', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core, [
      { key: 'preheat', text: '茶窑开窑前须先用小火预热窑膛两小时以免陶坯开裂' },
      { key: 'preheat-dup', text: '茶窑开窑前预热窑膛是老师傅传下来的规矩' },
      { key: 'result', text: '茶窑封窑后窑温曲线明显更平稳，成品釉色也更均匀' },
    ]);
    // 紧预算下重复预热块不得挤出结果事实；计划总量不超预算（planKeys 内断言）。
    const keys = planKeys(core, ids, '茶窑开窑前要先做什么预热，封窑后效果如何', 500);
    assert.ok(keys.includes('preheat'), `预热事实应在计划中: ${keys}`);
    assert.ok(keys.includes('result'), `结果事实应在计划中: ${keys}`);
  } finally {
    core.close();
    removeRoot(root);
  }
});
