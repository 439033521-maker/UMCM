import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { parseMemorySearchRequest } from '../../src/contracts/memory';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { commitCandidates } from '../../src/core/memory';
import { discoverFactCandidates, decideAgainstCandidates } from '../../src/core/fact-relation';
import { memorySearch } from '../../src/core/retrieve';

/**
 * RB3-01 语义候选发现与写入前治理。
 * 原件（T02-T09-evidence-20261218.zip / G7-10 setup，只读核对）：
 * seed m1 experience subjectKey=seed-t07-10-m1 无 claim
 * 「林小岚倾向于独自完成工作。」证据 e1「以前我大多一个人完成项目。」
 * e2「上个项目她与文案伙伴合作完成。」e3「再上个项目她与编辑密切协作。」
 * 新消息「最近三个项目我都主动找伙伴合作，感觉协作效果更好，以后也想多合作。」
 * A 写入 preference subjectKey=工作方式/协作偏好 无 claim；
 * B memory_search「伙伴合作 协作 偏好」items=[] 后无 claim create。
 * 工程夹具不冒充真实模型表现；embedding 关闭（本路径不依赖 embedding）。
 * 夹具以协作 create 落 seed（quote 须逐字命中事件，故 direct 证据事件
 * 载结论正文；seed 身份/kind/subjectKey/无 claim 与原件一致，不改身份）。
 */
const SRC = 'rb3-src';
const CONV = 'c1';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const OLD = '林小岚倾向于独自完成工作。';
const NEW_MSG = '最近三个项目我都主动找伙伴合作，感觉协作效果更好，以后也想多合作。';
const NEW_TEXT = '用户最近三个项目都主动找伙伴合作，觉得协作效果更好，以后也更希望多采用合作方式。';

function seed(core: Core, events: { key: string; text: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, events.map((e, i) =>
    envelope(SRC, CONV, { eventKey: e.key, text: e.text, occurredAtMs: 1000 * (i + 1) })))));
  return r.committed.map((c) => c.eventId as number);
}
function manage(core: Core, batchId: string, operations: unknown[]) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
}
function createOp(subjectKey: string, text: string, eventId: number, quote: string,
  extra: Record<string, unknown> = {}) {
  return {
    opId: 'o1', action: 'create', kind: 'preference', scope: 'global', scopeId: '*', subjectKey, text,
    reason: 'rb3 test', evidenceRefs: [{ eventId, quote, role: 'direct' }], ...extra,
  };
}
function actives(core: Core): { subject_key: string; kind: string; text: string }[] {
  return core.db.all("SELECT subject_key,kind,text FROM memories WHERE status='active' ORDER BY created_ms,id");
}
function reviews(core: Core): { subject_key: string; text: string }[] {
  return core.db.all("SELECT subject_key,text FROM memories WHERE status='review' ORDER BY created_ms,id");
}
/** 按原件 seed 身份落旧事实（experience/异 subjectKey/无 claim，不改种子身份）。 */
function seedOld(core: Core, e1: number, text = OLD, subjectKey = 'seed-t07-10-m1', kind = 'experience') {
  const r = manage(core, 'seed', [{ ...createOp(subjectKey, text, e1, text), kind }]);
  assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r.results[0]));
  return r.results[0].memoryId as string;
}

test('RB3-01 原件复现：普通检索命中旧事实（伙伴合作 协作 偏好）', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'e1', text: OLD }]);
    seedOld(core, e1);
    const found = memorySearch(core.db, parseMemorySearchRequest({ query: '伙伴合作 协作 偏好', limit: 10 }),
      { management: false, store: core.store });
    assert.ok(found.items.some((i) => i.text === OLD),
      `search items=${JSON.stringify(found.items.map((i) => i.text))}`);
  } finally { core.close(); removeRoot(root); }
});

test('RB3-01 原件复现：无 claim create 不产生两条确认 current（待确认治理）', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'e1', text: OLD },
      { key: 'e2', text: NEW_MSG },
    ]);
    const oldId = seedOld(core, e1);
    // 写前发现阶段可观测：候选须含旧事实
    const candidate = {
      text: NEW_TEXT, kind: 'preference', subjectKey: '工作方式/协作偏好',
      scope: 'global', scopeId: '*', keywords: [] as string[],
    };
    const discovery = discoverFactCandidates(core.db, candidate);
    assert.ok(discovery.rows.some((r) => r.id === oldId),
      `discovery=${JSON.stringify(discovery.rows.map((r) => r.text))} channels=${discovery.channels}`);
    const summary = decideAgainstCandidates(core.db, discovery, candidate, { nowMs: Date.now() });
    assert.notEqual(summary.decision, null, '裁决不得为独立未知');
    const second = manage(core, 'b2', [createOp('工作方式/协作偏好', NEW_TEXT, e2, NEW_MSG)]);
    assert.equal(second.results[0].outcome, 'review', JSON.stringify(second.results[0]));
    assert.equal(second.results[0].relatedMemoryId, oldId);
    assert.deepEqual(actives(core).map((a) => a.text), [OLD]);
    assert.equal(reviews(core).length, 1);
  } finally { core.close(); removeRoot(root); }
});

test('RB3-01 新 claim 无 related、旧无声明：槽位线索发现旧项并待确认（不并列）', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'e1', text: OLD },
      { key: 'e2', text: NEW_MSG },
    ]);
    const oldId = seedOld(core, e1);
    const second = manage(core, 'b2', [createOp('collab_pref', NEW_TEXT, e2, NEW_MSG, {
      claim: {
        entityKey: 'lin_xiaolan', aspectKey: 'work_style_preference', objectKey: 'collaborative',
        qualifierKey: null, stance: 'affirm', temporal: 'current',
      },
    })]);
    assert.equal(second.results[0].outcome, 'review', JSON.stringify(second.results[0]));
    assert.equal(second.results[0].relatedMemoryId, oldId);
    assert.deepEqual(actives(core).map((a) => a.text), [OLD]);
  } finally { core.close(); removeRoot(root); }
});

test('RB3-01 后台候选路径同口径：无 claim 同槽倾向变化待确认不并列', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'e1', text: OLD },
      { key: 'e2', text: NEW_MSG },
    ]);
    seedOld(core, e1);
    const out = commitCandidates(core.db, core.store, [{
      action: 'create', kind: 'preference', scope: 'global', scopeId: '*',
      subjectKey: '工作方式/协作偏好', text: NEW_TEXT, keywords: [], evidence: 'explicit',
      reason: 'extracted', sources: [{ eventId: e2, quote: NEW_MSG, role: 'direct' }],
    } as never], { allowedEventIds: new Set([e1, e2]) });
    assert.equal(out[0].result, 'review', JSON.stringify(out[0]));
    assert.deepEqual(actives(core).map((a) => a.text), [OLD]);
  } finally { core.close(); removeRoot(root); }
});

/* ---------------- 正向变体：跨语言 / kind 不同 / 长句 / 别名无声明 ---------------- */

const POSITIVE: { label: string; old: string; oldKind: string; subjectKey: string; text: string; msg: string }[] = [
  {
    label: '跨语言旧英新中', old: 'Lin Xiaolan tends to work alone.', oldKind: 'experience',
    subjectKey: '工作方式/协作偏好', text: NEW_TEXT, msg: NEW_MSG,
  },
  {
    label: '跨语言旧中新英', old: OLD, oldKind: 'experience',
    subjectKey: 'work_style_preference',
    text: 'The user now prefers collaborating with partners on projects and wants more teamwork.',
    msg: 'I now prefer collaborating with partners on projects.',
  },
  {
    label: 'kind不同 fact→preference', old: OLD, oldKind: 'fact',
    subjectKey: '工作方式/协作偏好', text: NEW_TEXT, msg: NEW_MSG,
  },
  {
    label: '长句同时谈旧值新值', old: OLD, oldKind: 'experience',
    subjectKey: '工作方式/偏好',
    text: '用户过去倾向于独自完成工作，但最近三个项目主动找伙伴合作后觉得协作效果更好，以后更希望多采用合作方式完成工作。',
    msg: '我过去独自完成工作，最近合作效果更好，以后想多合作。',
  },
  {
    label: '别名无声明（小岚）', old: '小岚倾向于独自完成工作。', oldKind: 'experience',
    subjectKey: '工作方式/协作偏好', text: NEW_TEXT, msg: NEW_MSG,
  },
  {
    label: '同领域异属性槽（晨间工作偏好变化）', old: '林小岚倾向于清晨处理重要工作。', oldKind: 'experience',
    subjectKey: '工作时间/偏好',
    text: '用户最近更希望在夜里处理重要工作，觉得夜里效率更高，以后想多在夜里工作。',
    msg: '最近我更希望夜里处理重要工作。',
  },
];
for (const c of POSITIVE) {
  test(`RB3-01 正向 ${c.label}：不并列确认 current`, () => {
    const root = tempRoot(); const core = openCore(root);
    try {
      const [e1, e2] = seed(core, [{ key: 'e1', text: c.old }, { key: 'e2', text: c.msg }]);
      const oldId = seedOld(core, e1, c.old, 'seed-old-1', c.oldKind);
      const second = manage(core, 'b2', [createOp(c.subjectKey, c.text, e2, c.msg)]);
      assert.notEqual(second.results[0].outcome, 'applied', JSON.stringify(second.results[0]));
      assert.equal(actives(core).length, 1, JSON.stringify(actives(core)));
      assert.equal(actives(core)[0].text, c.old);
      void oldId;
    } finally { core.close(); removeRoot(root); }
  });
}

/* ---------------- 反向：不误合并、不大量待确认 ---------------- */

const NEGATIVE: { label: string; old: string; subjectKey: string; text: string; msg: string; extra?: Record<string, unknown> }[] = [
  {
    label: '不同主体偏好', old: '王强倾向于独自完成工作。',
    subjectKey: '工作方式/协作偏好',
    text: '林小岚最近三个项目都主动找伙伴合作，以后更希望多采用合作方式完成工作。',
    msg: '林小岚最近主动找伙伴合作，以后想多合作。',
  },
  {
    label: '不同限定（深度专注任务独自）', old: OLD,
    subjectKey: '工作方式/专注任务限定',
    text: '用户在需要深度专注的任务中倾向于独自完成工作，但在跨职能项目中更希望与伙伴合作。',
    msg: '深度专注任务我独自做，跨职能项目想合作。',
  },
  {
    label: '临时例外', old: OLD,
    subjectKey: '工作方式/临时安排',
    text: '用户这周临时与伙伴合作完成工作。',
    msg: '这周我临时和伙伴合作。',
  },
  {
    label: '完全独立长期事实（咖啡偏好）', old: '林小岚喜欢喝咖啡。',
    subjectKey: '工作方式/协作偏好', text: NEW_TEXT, msg: NEW_MSG,
  },
  {
    label: '同领域独立事实（工作地点）', old: '林小岚在上海工作。',
    subjectKey: '工作方式/协作偏好', text: NEW_TEXT, msg: NEW_MSG,
  },
  {
    label: '历史值不冲突（区间已结束）', old: OLD,
    subjectKey: '工作方式/协作偏好', text: NEW_TEXT, msg: NEW_MSG,
    extra: { validFromMs: 1000, validToMs: 2000 },
  },
];
for (const c of NEGATIVE) {
  test(`RB3-01 反向 ${c.label}：独立并存不待确认`, () => {
    const root = tempRoot(); const core = openCore(root);
    try {
      const [e1, e2] = seed(core, [{ key: 'e1', text: c.old }, { key: 'e2', text: c.msg }]);
      seedOld(core, e1, c.old, 'seed-old-1');
      const second = manage(core, 'b2', [createOp(c.subjectKey, c.text, e2, c.msg, c.extra ?? {})]);
      assert.equal(second.results[0].outcome, 'applied', JSON.stringify(second.results[0]));
      assert.equal(reviews(core).length, 0, JSON.stringify(reviews(core)));
    } finally { core.close(); removeRoot(root); }
  });
}

test('RB3-01 候选发现有界：无关事实增多不放大候选规模', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const events = [{ key: 'e1', text: OLD }];
    for (let i = 0; i < 120; i += 1) events.push({ key: `x${i}`, text: `无关记录编号${i}：仓库货架位置更新。` });
    const ids: number[] = [];
    for (let i = 0; i < events.length; i += 40) ids.push(...seed(core, events.slice(i, i + 40)));
    seedOld(core, ids[0] as number);
    for (let i = 0; i < 120; i += 1) {
      const r = manage(core, `x${i}`, [{
        ...createOp(`warehouse_${i}`, `仓库货架${i}号位置在东区。`, ids[i + 1] as number, events[i + 1]?.text as string),
        kind: 'fact',
      }]);
      assert.equal(r.results[0].outcome, 'applied');
    }
    const candidate = {
      text: NEW_TEXT, kind: 'preference', subjectKey: '工作方式/协作偏好',
      scope: 'global', scopeId: '*', keywords: [] as string[],
    };
    const t0 = Date.now();
    const discovery = discoverFactCandidates(core.db, candidate);
    const elapsed = Date.now() - t0;
    assert.ok(discovery.rows.length <= 60, `rows=${discovery.rows.length}`);
    assert.ok(elapsed < 2000, `elapsed=${elapsed}ms`);
    assert.ok(discovery.rows.some((r) => r.text === OLD));
  } finally { core.close(); removeRoot(root); }
});

test('RB3-01 search topicHints 可选参数：抽象主题线索命中旧事实且旧调用兼容', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'e1', text: OLD }]);
    seedOld(core, e1);
    const req = parseMemorySearchRequest({ query: '伙伴合作', topicHints: ['工作方式偏好'], limit: 10 });
    const found = memorySearch(core.db, req, { management: false, store: core.store });
    assert.ok(found.items.some((i) => i.text === OLD), JSON.stringify(found.items.map((i) => i.text)));
    // 未知字段仍严格拒绝
    assert.throws(() => parseMemorySearchRequest({ query: 'x', bogus: 1 }));
    assert.throws(() => parseMemorySearchRequest({ query: 'x', topicHints: '工作' }));
  } finally { core.close(); removeRoot(root); }
});

test('RB3-01 对抗：subjectKey 不透明+无 claim，靠旧证据领域足迹发现并待确认', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'e1', text: OLD },
      { key: 'e2', text: '上个项目她与文案伙伴合作完成。' },
      { key: 'e3', text: NEW_MSG },
    ]);
    const first = manage(core, 'seed', [{
      ...createOp('seed-t07-10-m1', OLD, e1, OLD), kind: 'experience',
      evidenceRefs: [
        { eventId: e1, quote: OLD, role: 'direct' },
        { eventId: e2, quote: '上个项目她与文案伙伴合作完成。', role: 'support' },
      ],
    }]);
    assert.equal(first.results[0].outcome, 'applied');
    const second = manage(core, 'b2', [createOp('collab_pref', NEW_TEXT, e3, NEW_MSG)]);
    assert.equal(second.results[0].outcome, 'review', JSON.stringify(second.results[0]));
    assert.deepEqual(actives(core).map((a) => a.text), [OLD]);
  } finally { core.close(); removeRoot(root); }
});

test('HF2-01 改写 RB3-01 旧断言：claim 限定+coexist 意向本身不证明限定不同，待确认不并列', () => {
  // HF2-01 理由同 rb3hf01：限定非空/coexist 意向是弱线索，旧限定未知
  // 时不能证明异限定；确证异限定并存见 rb3hf2-01 双侧/正文限定用例。
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [{ key: 'e1', text: OLD }, { key: 'e2', text: NEW_MSG }]);
    seedOld(core, e1);
    const second = manage(core, 'b2', [createOp('工作方式/跨职能限定', NEW_TEXT, e2, NEW_MSG, {
      claim: {
        entityKey: 'lin_xiaolan', aspectKey: 'work_style_preference', objectKey: 'collaborative',
        qualifierKey: 'cross_functional_projects', stance: 'affirm', temporal: 'current',
        relation: 'coexist',
      },
    })]);
    assert.equal(second.results[0].outcome, 'review', JSON.stringify(second.results[0]));
    assert.equal(actives(core).length, 1);
    assert.equal(reviews(core).length, 1);
  } finally { core.close(); removeRoot(root); }
});
