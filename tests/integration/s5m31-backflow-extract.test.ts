// S5-M3.1 L01–L03 / E01–E02：语义防回流接入生产提取专项。
// 真实 Core 入口多轮场景：原始事实 → 提取保存 → 多轮召回上下文 → 助手改写/翻译/
// 摘要转述重新摄入 → 用户确认/补充/纠正 → 再提取写入。
// 模型输出为预设脚本（ScriptedModelClient），属契约测试，不代表真实模型质量；
// 无授权真实模型时提取质量标 NOT_RUN_MODEL（见 scripts/eval/m31/extract-model-eval.mjs）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../../src/core/extract';
import { ScriptedModelClient, EXTRACTION_SYSTEM_PROMPT } from '../../src/runtime/model';
import { applyMemoryUpdate, getMemory, listPendingConfirmations } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { evidenceSummary } from '../../src/core/evidence-identity';
import { eventClass } from '../../src/core/source-class';
import { linksFrom, provenanceTo } from '../../src/core/lineage';
import { versionState } from '../../src/core/version-state';
import { assessCandidateBackflow } from '../../src/core/backflow';
import type { MemoryCandidate } from '../../src/contracts/memory';

const SRC = 'm31-backflow-src';
const CONV = 'conv-m31-backflow';
const CFG: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0 };
const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);

type Seed = { key: string; text: string; actor?: 'human' | 'assistant'; occurredAtMs: number };

function withCore(fn: (c: Core) => Promise<void>): Promise<void> {
  const c = openCore(tempRoot('umcm-m31-backflow-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  return fn(c).finally(() => {
    c.close();
    removeRoot(c.root);
  });
}

function seed(c: Core, items: Seed[]): number[] {
  const r = ingestBatch(
    c.db, c.store,
    parseBatch(batch(SRC, CONV, items.map((e) => envelope(SRC, CONV, {
      eventKey: e.key, text: e.text, actor: e.actor ?? 'human',
      kind: e.actor === 'assistant' ? 'assistant_message' : 'user_message',
      phase: 'visible', occurredAtMs: e.occurredAtMs,
    })))),
  );
  return r.committed.map((x) => x.eventId as number);
}

function cand(partial: Partial<MemoryCandidate> & Pick<MemoryCandidate, 'subjectKey' | 'text' | 'sources'>): MemoryCandidate {
  return {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*', keywords: [],
    evidence: 'explicit', reason: '契约测试预设模型输出', ...partial,
  };
}

async function extract(c: Core, memories: MemoryCandidate[], nowMs: number) {
  const model = new ScriptedModelClient([JSON.stringify({ version: 1, memories, tasks: [] })]);
  const sched = new ExtractionScheduler(c.db, c.store, model, CFG, () => nowMs);
  const out = await sched.runNext({ force: true });
  assert.ok(out !== null, '应领取到待提取事件');
  return { out, model, sched };
}

function activeCount(c: Core, subjectKey: string): number {
  return c.db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM memories WHERE subject_key=? AND status='active'", subjectKey,
  )?.n ?? 0;
}

test('L03 多轮：原始事实→召回转述回流不虚增→确认补充保留→纠正新版本→删除抑制不被回放绕过', async () => {
  await withCore(async (c) => {
    // 轮1：原始事实提取保存。
    const [u1] = seed(c, [{ key: 'u1', text: '我住在上海浦东新区，每天乘二号线通勤。', occurredAtMs: T0 }]);
    const r1 = await extract(c, [
      cand({ subjectKey: 'city', text: '用户住在上海浦东新区', sources: [{ eventId: u1!, quote: '我住在上海浦东新区', role: 'direct' }] }),
    ], T0 + 1000);
    assert.equal(r1.out.memories[0]?.result, 'created');
    const cityId = r1.out.memories[0]!.memoryId!;
    assert.equal(evidenceSummary(c.db, cityId, 1).independent, 1);

    // 轮2：助手摘要转述召回内容 + 用户仅附和，模型误提取为同一事实。
    const [, u2] = seed(c, [
      { key: 'a2', text: '根据记录，你现居上海浦东新区。', actor: 'assistant', occurredAtMs: T0 + 2000 },
      { key: 'u2', text: '嗯。', occurredAtMs: T0 + 3000 },
    ]);
    const a2 = u2! - 1;
    const r2 = await extract(c, [
      cand({
        subjectKey: 'city', text: '用户住在上海浦东新区',
        sources: [
          { eventId: u2!, quote: '嗯。', role: 'direct' },
          { eventId: a2, quote: '你现居上海浦东新区', role: 'support' },
        ],
      }),
    ], T0 + 4000);
    assert.equal(r2.out.memories[0]?.result, 'review', '转述回流只标不确定待确认');
    assert.match(r2.out.memories[0]?.reason ?? '', /backflow_uncertain/);
    assert.equal(activeCount(c, 'city'), 1, '不重复新增 active');
    assert.equal(evidenceSummary(c.db, cityId, 1).independent, 1, '独立证据不虚增');
    const pending = listPendingConfirmations(c.db, {});
    assert.equal(pending.length, 1);
    assert.equal(pending[0]?.recallEligible, false, '待确认不进召回');

    // 轮3：翻译转述重新摄入（用户英文复述），模型提取为相同中文事实。
    const [, u3] = seed(c, [
      { key: 'a3', text: 'You currently live in Pudong, Shanghai.', actor: 'assistant', occurredAtMs: T0 + 5000 },
      { key: 'u3', text: 'I live in Pudong, Shanghai.', occurredAtMs: T0 + 6000 },
    ]);
    const r3 = await extract(c, [
      cand({ subjectKey: 'city', text: '用户住在上海浦东新区', sources: [{ eventId: u3!, quote: 'I live in Pudong, Shanghai.', role: 'direct' }] }),
    ], T0 + 7000);
    assert.equal(r3.out.memories[0]?.result, 'review', '翻译回流同主体相同事实不追加独立证据');
    assert.equal(evidenceSummary(c.db, cityId, 1).independent, 1);
    assert.equal(activeCount(c, 'city'), 1);

    // 轮4：用户确认 + 补充新事实，整条消息不被误过滤。
    const [u4] = seed(c, [{ key: 'u4', text: '对，我确实住在上海浦东新区，另外我换了工作，在陆家嘴上班。', occurredAtMs: T0 + 8000 }]);
    const r4 = await extract(c, [
      cand({ subjectKey: 'city', text: '用户住在上海浦东新区', sources: [{ eventId: u4!, quote: '对，我确实住在上海浦东新区', role: 'direct' }] }),
      cand({ subjectKey: 'workplace', text: '用户在陆家嘴上班', sources: [{ eventId: u4!, quote: '另外我换了工作，在陆家嘴上班', role: 'direct' }] }),
    ], T0 + 9000);
    assert.equal(r4.out.memories[0]?.result, 'appended', '用户确认保留并追加证据');
    assert.equal(r4.out.memories[1]?.result, 'created', '补充新事实不遗漏');
    // 独立来源的新事实（删除 city 时不应被连带撤销）。
    const [u4b] = seed(c, [{ key: 'u4b', text: '我每周三去游泳馆游泳。', occurredAtMs: T0 + 9500 }]);
    const r4b = await extract(c, [
      cand({ subjectKey: 'swim', text: '用户每周三去游泳馆游泳', sources: [{ eventId: u4b!, quote: '我每周三去游泳馆游泳。', role: 'direct' }] }),
    ], T0 + 9800);
    assert.equal(r4b.out.memories[0]?.result, 'created');
    assert.equal(evidenceSummary(c.db, cityId, 1).independent, 2, '真人确认计入独立证据');

    // 轮5：用户纠正（搬家），新版本 + 事实区间 + 来源可溯。
    const moveMs = T0 + 20 * 24 * 3600 * 1000;
    const [u5] = seed(c, [{ key: 'u5', text: '不对，我已经搬到北京朝阳区了。', occurredAtMs: moveMs }]);
    const r5 = await extract(c, [
      cand({
        subjectKey: 'city', text: '用户住在北京朝阳区', validFromMs: moveMs,
        sources: [{ eventId: u5!, quote: '不对，我已经搬到北京朝阳区了', role: 'correction' }],
      }),
    ], moveMs + 1000);
    assert.equal(r5.out.memories[0]?.result, 'revised');
    const city = getMemory(c.db, cityId)!;
    assert.equal(city.revision, 2);
    assert.equal(city.text, '用户住在北京朝阳区');
    assert.equal(city.valid_from_ms, moveMs, '版本事实区间保留');
    assert.equal(versionState(c.db, cityId, 1)?.factStatus, 'erroneous');
    assert.ok(linksFrom(c.db, { memoryId: cityId, revision: 1 }).some((l) => l.linkKind === 'user_correction'));
    assert.ok(provenanceTo(c.db, 'event', String(u5)).length > 0, '纠正来源可溯');

    // 轮6：删除（遗忘控制）后回放转述不得复活。
    applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
      operationId: 'op-m31-forget-city', sourceId: SRC, action: 'forget',
      scope: 'global', scopeId: '*', targetId: cityId, expectedRevision: 2, userAuthorized: true,
    }), { owner: true, nowMs: moveMs + 2000 });
    assert.equal(activeCount(c, 'city'), 0);
    const [u6] = seed(c, [{ key: 'u6', text: '我住在北京朝阳区。', occurredAtMs: moveMs + 3000 }]);
    const model = new ScriptedModelClient([JSON.stringify({
      version: 1,
      memories: [cand({ subjectKey: 'city', text: '用户住在北京朝阳区', sources: [{ eventId: u6!, quote: '我住在北京朝阳区。', role: 'direct' }] })],
      tasks: [],
    })]);
    const sched = new ExtractionScheduler(c.db, c.store, model, CFG, () => moveMs + 4000);
    const r6 = await sched.runNext({ force: true });
    assert.ok(r6 === null || r6.memories.every((m) => m.result !== 'created' && m.result !== 'appended'),
      '删除抑制不得被回放绕过');
    assert.equal(activeCount(c, 'city'), 0, '回放不复活已删除事实');
    assert.equal(activeCount(c, 'swim'), 1, '独立来源的其他档案完整不受影响');
  });
});

test('L01/L02 仅相似无来源关系标不确定；短文本复述不误过滤；已知派生来源剥离', async () => {
  await withCore(async (c) => {
    const [u1] = seed(c, [{ key: 'u1', text: '我住在上海浦东新区。', occurredAtMs: T0 }]);
    const r1 = await extract(c, [
      cand({ subjectKey: 'city', text: '用户住在上海浦东新区', sources: [{ eventId: u1!, quote: '我住在上海浦东新区。', role: 'direct' }] }),
    ], T0 + 1000);
    const cityId = r1.out.memories[0]!.memoryId!;

    // 无确认标记的同义复述：相似不证明同源 → 不确定待确认，血缘 certainty=unknown。
    const [u2] = seed(c, [{ key: 'u2', text: '我现居上海浦东新区。', occurredAtMs: T0 + 2000 }]);
    const r2 = await extract(c, [
      cand({ subjectKey: 'city', text: '用户现居上海浦东新区', sources: [{ eventId: u2!, quote: '我现居上海浦东新区。', role: 'direct' }] }),
    ], T0 + 3000);
    assert.equal(r2.out.memories[0]?.result, 'review');
    assert.equal(evidenceSummary(c.db, cityId, 1).independent, 1);
    const pendingId = r2.out.memories[0]!.memoryId!;
    const link = linksFrom(c.db, { memoryId: pendingId, revision: 1 }).find((l) => l.linkKind === 'duplicate_of');
    assert.equal(link?.certainty, 'unknown', '相似只标不确定，不冒充已证明派生');
    assert.ok(provenanceTo(c.db, 'memory_version', `${cityId}#1`)
      .some((e) => e.relation === 'wasDerivedFrom' && e.certainty === 'unknown'));

    // 短文本相同复述：相似度不可靠，不触发不确定标记，照常追加证据。
    const [u3] = seed(c, [{ key: 'u3', text: '我爱喝茶。', occurredAtMs: T0 + 4000 }]);
    const r3 = await extract(c, [
      cand({ subjectKey: 'tea', text: '用户爱喝茶', sources: [{ eventId: u3!, quote: '我爱喝茶。', role: 'direct' }] }),
    ], T0 + 5000);
    const teaId = r3.out.memories[0]!.memoryId!;
    const [u4] = seed(c, [{ key: 'u4', text: '我爱喝茶。', occurredAtMs: T0 + 6000 }]);
    const r4 = await extract(c, [
      cand({ subjectKey: 'tea', text: '用户爱喝茶', sources: [{ eventId: u4!, quote: '我爱喝茶。', role: 'direct' }] }),
    ], T0 + 7000);
    assert.equal(r4.out.memories[0]?.result, 'appended', '短文本不重引入指纹式误过滤');
    assert.equal(evidenceSummary(c.db, teaId, 1).independent, 2);

    // 已知派生（召回块）support 混入新事实候选：剥离后写入，派生来源不入证据。
    const [a5, u5] = seed(c, [
      { key: 'a5', text: `[记忆|${cityId}|r1] 用户住在上海浦东新区`, actor: 'assistant', occurredAtMs: T0 + 8000 },
      { key: 'u5', text: '我新买了一辆折叠自行车。', occurredAtMs: T0 + 9000 },
    ]);
    assert.equal(eventClass(c.db, a5!)?.independentOfRecall, false, '召回块为已知派生');
    const r5 = await extract(c, [
      cand({
        subjectKey: 'bike', text: '用户新买了一辆折叠自行车',
        sources: [
          { eventId: u5!, quote: '我新买了一辆折叠自行车。', role: 'direct' },
          { eventId: a5!, quote: '用户住在上海浦东新区', role: 'support' },
        ],
      }),
    ], T0 + 10000);
    assert.equal(r5.out.memories[0]?.result, 'created');
    const bikeId = r5.out.memories[0]!.memoryId!;
    const summary = evidenceSummary(c.db, bikeId, 1);
    assert.equal(summary.independent, 1);
    assert.ok(!summary.identities.some((i) => i.eventId === a5), '已知派生来源不进入证据组');
    const sentSupport = r5.model.calls[0]?.events.find((e) => e.eventId === a5);
    assert.equal(sentSupport?.sourceClass?.independentOfRecall, false, '已知派生限制随模型输入保留');
  });
});

test('E02 提取前候选与模型输入：身份/支持上下文/版本区间/来源限制保留，辅助键不作用户事实', async () => {
  await withCore(async (c) => {
    // 既有记忆：纠正目标 + 同实体不同属性 + 大量无关干扰。
    const seedMem = (op: string, subjectKey: string, text: string, keywords: string[] = []) =>
      applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
        operationId: op, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
        subjectKey, kind: 'fact', text, keywords, userAuthorized: true,
        validFromMs: T0 - 30 * 24 * 3600 * 1000,
      }), { owner: true, nowMs: T0 }).memoryId!;
    const targetId = seedMem('op-e02-target', 'copper-kettle.nickname', '用户把老铜壶称为阿响', ['aux-expansion-key-xyz']);
    const attrId = seedMem('op-e02-attr', 'copper-kettle.use', '老铜壶只烧山泉水');
    for (let i = 0; i < 30; i += 1) {
      seedMem(`op-e02-noise-${i}`, `noise-${i}`, `无关记录编号${i}号的日常琐事内容`);
    }
    const [a1, u1] = seed(c, [
      { key: 'a1', text: '你之前说老铜壶叫阿响。', actor: 'assistant', occurredAtMs: T0 + 1000 },
      { key: 'u1', text: '不对，老铜壶的昵称是阿鸣，不是阿响。', occurredAtMs: T0 + 2000 },
    ]);
    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    const sched = new ExtractionScheduler(c.db, c.store, model, CFG, () => T0 + 3000);
    const request = sched.buildRequest(SRC, CONV, [u1!]);
    const input = request.input;

    const support = input.events.find((e) => e.eventId === a1)!;
    const candidate = input.events.find((e) => e.eventId === u1)!;
    assert.equal(support.role, 'support');
    assert.equal(support.actor, 'assistant');
    assert.equal(support.occurredAtMs, T0 + 1000);
    assert.equal(support.sourceClass, undefined, '常规助手 support 身份由 actor+role 表达，无已知派生标记');
    assert.equal(candidate.role, 'candidate');
    assert.equal(candidate.actor, 'human');
    assert.equal(candidate.occurredAtMs, T0 + 2000);
    assert.equal(candidate.sourceClass, undefined, '常规真人候选无已知派生标记');

    const target = input.existingMemories.find((m) => m.id === targetId);
    assert.ok(target !== undefined, '语义候选应覆盖纠正目标');
    assert.equal(target!.revision, 1);
    assert.equal(target!.subjectKey, 'copper-kettle.nickname');
    assert.equal(target!.validFromMs, T0 - 30 * 24 * 3600 * 1000, '有效时间保留');
    assert.ok(input.existingMemories.some((m) => m.id === attrId), '同实体不同属性候选覆盖');
    assert.ok(request.retrieval.selectedMemoryIds.includes(targetId));
    // 扩展词/辅助键/关键词不进入模型输入，不得被当作用户事实。
    assert.ok(!JSON.stringify(input).includes('aux-expansion-key-xyz'));
    assert.ok(EXTRACTION_SYSTEM_PROMPT.includes('防回流'), '提示词含防回流来源限制');
  });
});

test('E01 评估器：新事实/纠正/补充受保护，改写转述不确定，相似不作来源证明', () => {
  const existing = [{ id: 'm1', revision: 3, subjectKey: 'city', text: '用户住在上海浦东新区', validFromMs: T0 }];
  const events = [{ eventId: 9, actor: 'assistant', text: '根据记录，你现居上海浦东新区。', role: 'support' as const }];
  const paraphrase = assessCandidateBackflow(
    cand({ subjectKey: 'city', text: '用户现居上海浦东新区', sources: [{ eventId: 10, quote: '我现居上海浦东新区。', role: 'direct' }] }),
    { existingMemories: existing, events },
  );
  assert.equal(paraphrase.decision, 'pending_uncertain');
  assert.ok(paraphrase.reasons.includes('similarity_not_source_proof'));
  const correction = assessCandidateBackflow(
    cand({ subjectKey: 'city', text: '用户住在北京朝阳区', sources: [{ eventId: 11, quote: '不对，我已经搬到北京朝阳区了。', role: 'correction' }] }),
    { existingMemories: existing, events },
  );
  assert.equal(correction.decision, 'pass');
  assert.equal(correction.protectedUserSignal, true);
  const supplement = assessCandidateBackflow(
    cand({ subjectKey: 'city', text: '用户住在上海浦东新区，通勤用二号线', sources: [{ eventId: 12, quote: '另外我通勤用二号线。', role: 'direct' }] }),
    { existingMemories: existing, events },
  );
  assert.equal(supplement.decision, 'pass');
});
