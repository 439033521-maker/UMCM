import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { parseMemorySearchRequest } from '../../src/contracts/memory';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { toGramText } from '../../src/core/tokenize';
import { memorySearch } from '../../src/core/retrieve';

/**
 * HF02 普通检索扩展后相关性排序（施工单第 2 节）。
 * 复现夹具：旧目标「林小岚倾向于独自完成工作。」（experience、subjectKey=
 * seed-t07-10-m1、无 claim，走正式 collaborative create，与 rb3-01 seed 一致）
 * + 360 条含偏好/协作/合作/伙伴及取向同义词的泛词干扰 active 事实。
 * 未改代码实测（evidence/hf02-repro.cjs，现有 dist）：query
 * 「伙伴合作 协作 偏好」limit=10 hitOld=false、全量 rank=61、searchMs≈9.8；
 * 目标仅靠属性概念扩展片段「倾向/向于」命中，被多泛词叠加 bm25 的干扰挤出。
 * 批量干扰走直接插库 + 真实 memory_fts grams 索引（与 rebuildMemoryFts
 * 同一 toGramText 口径），避免 360 次协作写入的治理裁决污染夹具规模。
 * 合成夹具不冒充真实模型/手机性能；耗时仅同条件对照记录。
 */
const SRC = 'rb3hf02-src';
const CONV = 'c1';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const OLD = '林小岚倾向于独自完成工作。';
const QUERY = '伙伴合作 协作 偏好';
const TOPICS = [
  '清晨跑步', '蓝色主题', '纸质书籍', '手冲咖啡', '绿茶', '古典音乐', '纪录电影',
  '山地旅行', '阳台园艺', '家常烹饪', '街头摄影', '恒温游泳', '晨间瑜伽', '水彩绘画',
  '围棋对弈', '湖边露营', '城市骑行', '手工烘焙', '毛笔书法', '河边钓鱼',
];

function noiseText(i: number): string {
  const topic = TOPICS[i % TOPICS.length] as string;
  switch (i % 6) {
    case 0: return `用户倾向于偏好协作安排${topic}，记录编号${i}。`;
    case 1: return `用户偏好合作处理${topic}，喜欢提前计划，记录编号${i}。`;
    case 2: return `用户喜欢与伙伴一起${topic}，希望保持习惯，记录编号${i}。`;
    case 3: return `用户倾向协作式${topic}，希望安静环境，记录编号${i}。`;
    case 4: return `用户更喜欢合作式${topic}，偏好稳定节奏，记录编号${i}。`;
    default: return `用户偏爱与伙伴${topic}，喜欢周末安排，记录编号${i}。`;
  }
}

/** 旧目标走正式写入；干扰批量直接插库并写真实 FTS grams。返回旧目标 id。 */
function seedScale(core: Core, noiseCount: number, oldText = OLD, oldSubjectKey = 'seed-t07-10-m1'): string {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [
    envelope(SRC, CONV, { eventKey: 'e1', text: oldText, occurredAtMs: 1000 }),
  ])));
  const e1 = r.committed[0]?.eventId as number;
  const m = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: 'seed', sourceId: SRC, restoreEpoch: core.store.restoreEpoch(),
    operations: [{
      opId: 'o1', action: 'create', kind: 'experience', scope: 'global', scopeId: '*',
      subjectKey: oldSubjectKey, text: oldText, reason: 'hf02 seed',
      evidenceRefs: [{ eventId: e1, quote: oldText, role: 'direct' }],
    }],
  }), ON);
  assert.equal(m.results[0]?.outcome, 'applied', JSON.stringify(m.results[0]));
  const now = Date.now();
  core.db.transaction(() => {
    for (let i = 0; i < noiseCount; i += 1) {
      const text = noiseText(i);
      const id = `hf02-noise-${i}`;
      const subjectKey = `noise-pref-${i}`;
      core.db.run(
        `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,created_ms,updated_ms)
         VALUES(?,'global','*','preference',?,?,'[]','active','explicit',1,?,?)`,
        id, subjectKey, text, now + i, now + i,
      );
      core.db.run(
        'INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,1,?,?,?)',
        id, text, 'hf02 fixture', now + i,
      );
      core.db.run('INSERT INTO memory_fts(memory_id,grams) VALUES(?,?)', id, toGramText(`${text} ${subjectKey}`));
    }
  });
  return m.results[0]?.memoryId as string;
}

function search(core: Core, req: Record<string, unknown>) {
  return memorySearch(core.db, parseMemorySearchRequest(req), { management: false, store: core.store });
}
function rankOf(items: { memoryId: string }[], id: string): number {
  const idx = items.findIndex((i) => i.memoryId === id);
  return idx < 0 ? -1 : idx + 1;
}

test('HF02 361条夹具：默认原查询 limit=10 命中旧目标（无 hints、旧无 claim）', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const oldId = seedScale(core, 360);
    const active = core.db.get<{ n: number }>("SELECT COUNT(*) n FROM memories WHERE status='active'")?.n;
    assert.equal(active, 361);
    const t0 = performance.now();
    const found = search(core, { query: QUERY, limit: 10 });
    const searchMs = performance.now() - t0;
    const rank = rankOf(found.items, oldId);
    console.log(`[hf02] 361 fixture searchMs=${searchMs.toFixed(3)} rank=${rank} items=${found.items.length}`);
    assert.equal(found.items.length, 10, '默认返回不扩大');
    assert.ok(rank >= 1 && rank <= 10, `hitOld rank=${rank} top=${JSON.stringify(found.items.map((i) => i.text))}`);
    const old = found.items[rank - 1] as unknown as { subjectKey: string; factClaim: { state: string } };
    assert.equal(old.subjectKey, 'seed-t07-10-m1');
    assert.equal(old.factClaim.state, 'legacy_undeclared', '旧数据无 claim 仍可命中');
    assert.ok(searchMs < 2000, `searchMs=${searchMs}`);
  } finally { core.close(); removeRoot(root); }
});

test('HF02 topicHints 对照：提供抽象主题线索命中且不劣于无 hints', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const oldId = seedScale(core, 360);
    const plain = search(core, { query: QUERY, limit: 10 });
    const hinted = search(core, { query: QUERY, topicHints: ['工作方式偏好'], limit: 10 });
    const plainRank = rankOf(plain.items, oldId);
    const hintedRank = rankOf(hinted.items, oldId);
    console.log(`[hf02] topicHints plainRank=${plainRank} hintedRank=${hintedRank}`);
    assert.ok(plainRank >= 1 && plainRank <= 10);
    assert.ok(hintedRank >= 1 && hintedRank <= plainRank, `hintedRank=${hintedRank}`);
    // 只给抽象线索：query 只有泛取向词，靠 topicHints 定位具体属性
    const abstractOnly = search(core, { query: '偏好', topicHints: ['工作方式'], limit: 10 });
    const abstractRank = rankOf(abstractOnly.items, oldId);
    console.log(`[hf02] abstractOnly rank=${abstractRank}`);
    assert.ok(abstractRank >= 1 && abstractRank <= 10, `abstractRank=${abstractRank}`);
    // query 无取向词、hints 提供属性槽
    const hintSlot = search(core, { query: '伙伴合作', topicHints: ['工作方式偏好'], limit: 10 });
    assert.ok(rankOf(hintSlot.items, oldId) >= 1, JSON.stringify(hintSlot.items.map((i) => i.text)));
  } finally { core.close(); removeRoot(root); }
});

test('HF02 非原题低相似变体：阅读领域旧事实同样不被泛词挤出', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const variant = '陈默倾向于独自阅读纸质书。';
    const oldId = seedScale(core, 360, variant, 'seed-variant-1');
    const found = search(core, { query: '伙伴共读 协作 偏好', limit: 10 });
    const rank = rankOf(found.items, oldId);
    console.log(`[hf02] variant rank=${rank}`);
    assert.ok(rank >= 1 && rank <= 10, `rank=${rank} top=${JSON.stringify(found.items.map((i) => i.text))}`);
  } finally { core.close(); removeRoot(root); }
});

test('HF02 直接精准查询不下降：单事实直接命中优先于扩展候选', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const oldId = seedScale(core, 60);
    // 精确长查询：旧目标本身第 1
    const exact = search(core, { query: '林小岚独自完成工作', limit: 10 });
    assert.equal(rankOf(exact.items, oldId), 1, JSON.stringify(exact.items.map((i) => i.text)));
    // 直接多片段命中（伙伴/合作/协作/偏好 全中）优先于仅扩展命中的旧目标
    const now = Date.now();
    const directText = '用户偏好与伙伴合作，协作效果更好。';
    core.db.run(
      `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,created_ms,updated_ms)
       VALUES('hf02-direct','global','*','preference','collab-direct',?,'[]','active','explicit',1,?,?)`,
      directText, now, now,
    );
    core.db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,1,?,?,?)',
      'hf02-direct', directText, 'hf02 fixture', now);
    core.db.run('INSERT INTO memory_fts(memory_id,grams) VALUES(?,?)',
      'hf02-direct', toGramText(`${directText} collab-direct`));
    const found = search(core, { query: QUERY, limit: 10 });
    assert.equal(found.items[0]?.memoryId, 'hf02-direct', JSON.stringify(found.items.map((i) => i.text)));
    assert.ok(rankOf(found.items, oldId) >= 1, '扩展候选仍在 top10 内（召回多样性）');
  } finally { core.close(); removeRoot(root); }
});

test('HF02 无结果、长短词与资格过滤不被排序改变', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const oldId = seedScale(core, 60);
    // 真实无结果（无属性概念、无任何片段命中）
    assert.equal(search(core, { query: '火星基地建设进度', limit: 10 }).items.length, 0);
    assert.equal(search(core, { query: '火星基地', topicHints: ['航天工程'], limit: 10 }).items.length, 0);
    // 短词：双字主题词（grams 双字索引下单字查询本就不命中，属既有口径）
    assert.ok(search(core, { query: '绿茶', limit: 10 }).items.length > 0);
    assert.ok(search(core, { query: '协作', limit: 10 }).items.length > 0);
    // 长句查询：旧目标靠具体片段覆盖居首
    const long = search(core, { query: '林小岚倾向于独自完成工作的原因是什么', limit: 10 });
    assert.equal(rankOf(long.items, oldId), 1, JSON.stringify(long.items.map((i) => i.text)));
    // 作用域过滤：项目范围无此事实时不得因排序返回全局项
    assert.equal(search(core, { query: QUERY, projectId: 'no-such-project', limit: 10 }).items.length, 0);
    // 非 active 状态仍仅管理查询
    assert.throws(() => search(core, { query: QUERY, status: 'review', limit: 10 }));
  } finally { core.close(); removeRoot(root); }
});

test('HF02 分页契约：新排序键下不重不漏、limit 可变、同分稳定', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const oldId = seedScale(core, 360);
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    for (;;) {
      const page = search(core, { query: QUERY, limit: 10, ...(cursor === undefined ? {} : { cursor }) });
      pages += 1;
      assert.ok(pages <= 60, '分页必须终止');
      seen.push(...page.items.map((i) => i.memoryId));
      if (page.nextCursor === undefined) break;
      cursor = page.nextCursor;
    }
    console.log(`[hf02] pagination pages=${pages} total=${seen.length}`);
    assert.equal(seen.length, 361, '全部合格项可翻完（不漏）');
    assert.equal(new Set(seen).size, 361, '不重');
    assert.ok(seen.slice(0, 10).includes(oldId));
    // limit 中途变化不重不漏
    const p1 = search(core, { query: QUERY, limit: 10 });
    const p2 = search(core, { query: QUERY, limit: 25, cursor: p1.nextCursor });
    assert.equal(p2.items.length, 25);
    const overlap = p2.items.filter((i) => p1.items.some((j) => j.memoryId === i.memoryId));
    assert.equal(overlap.length, 0);
    assert.deepEqual(
      [...p1.items, ...p2.items].map((i) => i.memoryId),
      seen.slice(0, 35),
      '不同 limit 切分与逐页 limit=10 的全序一致',
    );
  } finally { core.close(); removeRoot(root); }
});

test('HF02 旧 cursor 明确报错要求重查；cursor 与查询绑定', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seedScale(core, 60);
    const legacy = Buffer.from(JSON.stringify({ s: -1.5, id: 'hf02-noise-1' }), 'utf8').toString('base64url');
    assert.throws(
      () => search(core, { query: QUERY, limit: 10, cursor: legacy }),
      /重新查询/,
      '旧版 {s,id} cursor 不得静默沿用',
    );
    assert.throws(() => search(core, { query: QUERY, limit: 10, cursor: 'not-a-cursor!!' }), /cursor/);
    const p1 = search(core, { query: QUERY, limit: 10 });
    assert.ok(p1.nextCursor !== undefined);
    assert.throws(
      () => search(core, { query: '其他查询偏好', limit: 10, cursor: p1.nextCursor }),
      /重新查询/,
      '换查询复用 cursor 必须拒绝',
    );
    assert.throws(
      () => search(core, { query: QUERY, topicHints: ['工作方式'], limit: 10, cursor: p1.nextCursor }),
      /重新查询/,
      '换 topicHints 复用 cursor 必须拒绝',
    );
  } finally { core.close(); removeRoot(root); }
});

test('HF02 needDirectScan 路径不回归：review 管理查询分页与旧 cursor', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seedScale(core, 10);
    const now = Date.now();
    for (let i = 0; i < 3; i += 1) {
      const text = `待审核稀土记录${i}。`;
      core.db.run(
        `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,created_ms,updated_ms)
         VALUES(?,'global','*','fact',?,?,'[]','review','tentative',1,?,?)`,
        `hf02-review-${i}`, `review-${i}`, text, now + i, now + i,
      );
      core.db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,1,?,?,?)',
        `hf02-review-${i}`, text, 'hf02 fixture', now + i);
    }
    const manage = (req: Record<string, unknown>) =>
      memorySearch(core.db, parseMemorySearchRequest(req), { management: true, store: core.store });
    const p1 = manage({ query: '稀土', status: 'review', limit: 2 });
    assert.equal(p1.items.length, 2);
    assert.ok(p1.nextCursor !== undefined);
    const p2 = manage({ query: '稀土', status: 'review', limit: 2, cursor: p1.nextCursor });
    assert.equal(p2.items.length, 1);
    assert.equal(p2.nextCursor, undefined);
    assert.equal(new Set([...p1.items, ...p2.items].map((i) => i.memoryId)).size, 3);
    const legacy = Buffer.from(JSON.stringify({ s: 0, id: 'hf02-review-0' }), 'utf8').toString('base64url');
    assert.throws(() => manage({ query: '稀土', status: 'review', limit: 2, cursor: legacy }), /重新查询/);
    // rank 模式 cursor 不得用于 directScan，反之亦然
    const rankPage = search(core, { query: QUERY, limit: 5 });
    assert.throws(() => manage({ query: '稀土', status: 'review', limit: 2, cursor: rankPage.nextCursor }), /重新查询/);
  } finally { core.close(); removeRoot(root); }
});

test('HF02 规模与耗时：小夹具与更大同类偏好库同条件对照', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const smallOld = seedScale(core, 10);
    const tSmall = performance.now();
    const small = search(core, { query: QUERY, limit: 10 });
    const smallMs = performance.now() - tSmall;
    assert.ok(rankOf(small.items, smallOld) >= 1);
    console.log(`[hf02] small(11) searchMs=${smallMs.toFixed(3)} rank=${rankOf(small.items, smallOld)}`);
  } finally { core.close(); removeRoot(root); }

  const root2 = tempRoot(); const core2 = openCore(root2);
  try {
    const oldId = seedScale(core2, 3000);
    // 冷/热各测一次（同夹具同条件）
    const times: number[] = [];
    let rank = -1;
    for (let run = 0; run < 3; run += 1) {
      const t0 = performance.now();
      const found = search(core2, { query: QUERY, limit: 10 });
      times.push(performance.now() - t0);
      rank = rankOf(found.items, oldId);
      assert.equal(found.items.length, 10);
    }
    console.log(`[hf02] large(3001) searchMs=${times.map((t) => t.toFixed(3)).join('/')} rank=${rank}`);
    assert.ok(rank >= 1 && rank <= 10, `large rank=${rank}`);
    assert.ok(Math.max(...times) < 3000, `times=${times}`);
  } finally { core2.close(); removeRoot(root2); }
});
