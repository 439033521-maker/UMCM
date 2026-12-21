import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { parseMemorySearchRequest } from '../../src/contracts/memory';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { toGramText } from '../../src/core/tokenize';
import { memorySearch, memorySearchDiagnostics } from '../../src/core/retrieve';
import { conversationScopeId } from '../../src/core/identity';

/**
 * HF2-02 普通记忆搜索完整稳定分页。
 * 基线 Hotfix1 复现（evidence/hf2-02/repro-baseline.log）：rb3hf02
 * seedScale 放大到 721/3001、query「伙伴合作 协作 偏好」无 hints、
 * limit=100 沿 nextCursor 遍历只得 509/721、2051/3001（目标 rank=1）；
 * 根因是分通道限额候选池随 offset 扩大、新入池高分被 score/id
 * keyset 游标过滤、hasMore 提前结束。修复为首次查询确定候选全集、
 * 同一评分全局全序（分降序、memoryId 升序）的有界短期视图，
 * 后续页只切同一视图；代次/资格变化明确要求重新查询。
 */
const SRC = 'rb3hf2-02-src';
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

function insertMemory(core: Core, opts: {
  id: string; text: string; subjectKey?: string; scope?: string; scopeId?: string;
  kind?: string; status?: string; autoRecall?: number;
  validFromMs?: number | null; validToMs?: number | null; fts?: boolean;
}): void {
  const now = Date.now();
  const subjectKey = opts.subjectKey ?? opts.id;
  core.db.run(
    `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,auto_recall,valid_from_ms,valid_to_ms,created_ms,updated_ms)
     VALUES(?,?,?,?,?,?,'[]',?,'explicit',1,?,?,?,?,?)`,
    opts.id, opts.scope ?? 'global', opts.scopeId ?? '*', opts.kind ?? 'preference',
    subjectKey, opts.text, opts.status ?? 'active', opts.autoRecall ?? 1,
    opts.validFromMs ?? null, opts.validToMs ?? null, now, now,
  );
  core.db.run(
    'INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,1,?,?,?)',
    opts.id, opts.text, 'hf2-02 fixture', now,
  );
  if (opts.fts !== false && (opts.status ?? 'active') === 'active') {
    core.db.run('INSERT INTO memory_fts(memory_id,grams) VALUES(?,?)',
      opts.id, toGramText(`${opts.text} ${subjectKey}`));
  }
}

/** 与 rb3hf02 seedScale 同口径：旧目标正式写入 + 干扰批量插库写真实 FTS。 */
function seedScale(core: Core, noiseCount: number): string {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [
    envelope(SRC, CONV, { eventKey: 'e1', text: OLD, occurredAtMs: 1000 }),
  ])));
  const e1 = r.committed[0]?.eventId as number;
  const m = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId: 'seed', sourceId: SRC, restoreEpoch: core.store.restoreEpoch(),
    operations: [{
      opId: 'o1', action: 'create', kind: 'experience', scope: 'global', scopeId: '*',
      subjectKey: 'seed-t07-10-m1', text: OLD, reason: 'hf2-02 seed',
      evidenceRefs: [{ eventId: e1, quote: OLD, role: 'direct' }],
    }],
  }), ON);
  assert.equal(m.results[0]?.outcome, 'applied', JSON.stringify(m.results[0]));
  core.db.transaction(() => {
    for (let i = 0; i < noiseCount; i += 1) {
      insertMemory(core, {
        id: `hf02-noise-${i}`, text: noiseText(i), subjectKey: `noise-pref-${i}`,
      });
    }
  });
  return m.results[0]?.memoryId as string;
}

function search(core: Core, req: Record<string, unknown>, opts: Record<string, unknown> = {}) {
  return memorySearch(core.db, parseMemorySearchRequest(req),
    { management: false, store: core.store, ...opts } as Parameters<typeof memorySearch>[2]);
}

type Traversal = {
  ids: string[]; revisions: number[]; scores: number[]; pageSizes: number[];
};

function traverse(
  core: Core,
  limits: number[],
  extra: Record<string, unknown> = {},
  opts: Record<string, unknown> = {},
): Traversal {
  const out: Traversal = { ids: [], revisions: [], scores: [], pageSizes: [] };
  let cursor: string | undefined;
  for (let page = 0; ; page += 1) {
    assert.ok(page < 5000, '分页必须终止');
    const limit = limits[page % limits.length] as number;
    const result = search(core, {
      query: QUERY, limit, ...extra,
      ...(cursor === undefined ? {} : { cursor }),
    }, opts);
    out.pageSizes.push(result.items.length);
    for (const item of result.items) {
      out.ids.push(item.memoryId);
      out.revisions.push(item.revision);
      out.scores.push(item.score);
    }
    if (result.nextCursor === undefined) break;
    assert.equal(result.items.length, limit, '有下一页时本页必须满页');
    cursor = result.nextCursor;
  }
  return out;
}

function assertTotalOrder(t: Traversal, label: string): void {
  for (let i = 1; i < t.ids.length; i += 1) {
    const prevScore = t.scores[i - 1] as number;
    const score = t.scores[i] as number;
    assert.ok(
      prevScore > score
        || (prevScore === score && (t.ids[i - 1] as string) < (t.ids[i] as string)),
      `${label} 全序破坏 at ${i}: ${t.ids[i - 1]}(${prevScore}) -> ${t.ids[i]}(${score})`,
    );
  }
}

function assertComplete(t: Traversal, expectedIds: Set<string>, label: string): void {
  assert.equal(t.ids.length, expectedIds.size, `${label} 总数`);
  assert.equal(new Set(t.ids).size, t.ids.length, `${label} 无重复`);
  assert.deepEqual(new Set(t.ids), expectedIds, `${label} 集合等于合法集（无遗漏）`);
  assertTotalOrder(t, label);
}

function activeIds(core: Core): Set<string> {
  return new Set(core.db.all<{ id: string }>(
    "SELECT id FROM memories WHERE status='active'",
  ).map((r) => r.id));
}

for (const total of [361, 721, 3001]) {
  test(`HF2-02 ${total} 条原 query 无/有 hints、limit 10/25/100 与混合遍历同集同序`, () => {
    const root = tempRoot(); const core = openCore(root);
    try {
      const oldId = seedScale(core, total - 1);
      const expected = activeIds(core);
      assert.equal(expected.size, total);
      const reference = traverse(core, [100]);
      assertComplete(reference, expected, `${total}/limit100`);
      const targetRank = reference.ids.indexOf(oldId) + 1;
      assert.ok(targetRank >= 1 && targetRank <= 10, `目标 rank=${targetRank}`);
      // 默认 limit=10 首查目标仍在前十，且与全序前缀一致
      const first10 = search(core, { query: QUERY, limit: 10 });
      assert.deepEqual(first10.items.map((i) => i.memoryId), reference.ids.slice(0, 10));
      for (const limits of [[10], [25], [10, 25, 100, 7, 100, 25]]) {
        const t = traverse(core, limits);
        assertComplete(t, expected, `${total}/limits=${limits.join('/')}`);
        assert.deepEqual(t.ids, reference.ids, `${total} limit 变化不改变总序`);
        assert.deepEqual(t.revisions, reference.revisions, `${total} revision 集合一致`);
      }
      const hintedRef = traverse(core, [100], { topicHints: ['工作方式偏好'] });
      assertComplete(hintedRef, expected, `${total}/hints limit100`);
      const hinted = traverse(core, [10, 25], { topicHints: ['工作方式偏好'] });
      assertComplete(hinted, expected, `${total}/hints mixed`);
      assert.deepEqual(hinted.ids, hintedRef.ids, `${total} hints 下 limit 变化不改变总序`);
      assert.ok(hinted.ids.indexOf(oldId) < 10, 'hints 下目标仍在前十');
      console.log(
        `[hf2-02] total=${total} pages100=${reference.pageSizes.length} `
        + `targetRank=${targetRank} diag=${JSON.stringify(memorySearchDiagnostics.last)}`,
      );
    } finally { core.close(); removeRoot(root); }
  });
}

test('HF2-02 超过旧 POOL_CAP=16384 的真实命中集完整遍历', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const oldId = seedScale(core, 17000);
    const expected = activeIds(core);
    assert.equal(expected.size, 17001);
    const t0 = performance.now();
    const t = traverse(core, [100]);
    const ms = performance.now() - t0;
    assertComplete(t, expected, '17001/limit100');
    assert.ok(t.ids.indexOf(oldId) < 10, `目标 rank=${t.ids.indexOf(oldId) + 1}`);
    const diag = memorySearchDiagnostics.last;
    assert.ok((diag?.candidatesScanned ?? 0) >= 17001, JSON.stringify(diag));
    assert.equal(diag?.eligibleEntries, 17001);
    console.log(`[hf2-02] 17001 traversalMs=${ms.toFixed(1)} diag=${JSON.stringify(diag)}`);
  } finally { core.close(); removeRoot(root); }
});

test('HF2-02 同分稳定、通道不均衡与强直接/扩展/主题混合完整遍历', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const oldId = seedScale(core, 200);
    // 同分候选：正文/主题长度一致，id 升序 tie-break
    core.db.transaction(() => {
      for (let i = 0; i < 30; i += 1) {
        const suffix = String(i).padStart(2, '0');
        insertMemory(core, {
          id: `tie-${suffix}`, subjectKey: `tie-pref-${suffix}`,
          text: '用户偏好协作安排晨间阅读，记录编号相同。',
        });
      }
    });
    // 强直接命中与主题线索命中
    insertMemory(core, {
      id: 'strong-direct', subjectKey: 'collab-direct',
      text: '用户偏好与伙伴合作，协作效果更好。',
    });
    insertMemory(core, {
      id: 'hint-topic', subjectKey: '工作方式偏好',
      text: '用户的工作方式偏好是先列提纲再动手。',
    });
    const expected = activeIds(core);
    const t = traverse(core, [10, 25, 100]);
    assertComplete(t, expected, 'mixed-channels');
    assert.equal(t.ids[0], 'strong-direct', '强直接命中居首');
    assert.ok(t.ids.indexOf(oldId) < 10, '扩展候选仍在前十');
    const hinted = traverse(core, [25], { topicHints: ['工作方式偏好'] });
    assertComplete(hinted, expected, 'mixed-channels/hints');
    assert.ok(hinted.ids.indexOf('hint-topic') < hinted.ids.length);
  } finally { core.close(); removeRoot(root); }
});

test('HF2-02 低命中/无结果/精确单事实与跨项目会话范围', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    insertMemory(core, { id: 'g1', text: '用户偏好与伙伴合作完成季度复盘。' });
    insertMemory(core, {
      id: 'p1', text: '用户偏好与伙伴合作完成季度复盘。',
      scope: 'project', scopeId: 'proj-a',
    });
    insertMemory(core, {
      id: 'p2', text: '用户偏好与伙伴合作完成季度复盘。',
      scope: 'project', scopeId: 'proj-b',
    });
    insertMemory(core, {
      id: 'c1m', text: '用户偏好与伙伴合作完成季度复盘。',
      scope: 'conversation', scopeId: conversationScopeId(SRC, CONV),
    });
    insertMemory(core, { id: 'exact', text: '用户收藏了一枚紫檀木镇纸。' });
    assert.deepEqual(
      new Set(traverse(core, [2], { projectId: 'proj-a' }).ids), new Set(['p1']));
    assert.deepEqual(
      new Set(traverse(core, [2], { conversation: { sourceId: SRC, conversationId: CONV } }).ids),
      new Set(['c1m']));
    assert.equal(search(core, { query: '火星基地建设进度', limit: 10 }).items.length, 0);
    assert.equal(search(core, { query: '火星基地建设进度', limit: 10 }).nextCursor, undefined);
    const exact = search(core, { query: '紫檀木镇纸', limit: 10 });
    assert.equal(exact.items[0]?.memoryId, 'exact');
    assert.equal(exact.nextCursor, undefined);
  } finally { core.close(); removeRoot(root); }
});

test('HF2-02 有效期/抑制/状态资格不被视图放松', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seedScale(core, 60);
    const now = Date.now();
    insertMemory(core, {
      id: 'expired-validity', text: '用户偏好与伙伴合作处理过期事项。',
      validToMs: now - 1000,
    });
    insertMemory(core, {
      id: 'future-validity', text: '用户偏好与伙伴合作处理未来事项。',
      validFromMs: now + 86_400_000,
    });
    insertMemory(core, {
      id: 'non-auto', text: '用户偏好与伙伴合作处理静默事项。', autoRecall: 0,
    });
    insertMemory(core, {
      id: 'review-item', text: '用户偏好与伙伴合作处理待审事项。', status: 'review',
    });
    insertMemory(core, {
      id: 'suppressed-item', subjectKey: 'suppressed-pref',
      text: '用户偏好与伙伴合作处理被抑制事项。',
    });
    core.db.run(
      `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state)
       VALUES('ctl-hf202','global','*','suppressed-pref','[]',0,0,?,'blocked')`,
      now,
    );
    const t = traverse(core, [10]);
    for (const banned of ['expired-validity', 'future-validity', 'non-auto', 'review-item', 'suppressed-item']) {
      assert.ok(!t.ids.includes(banned), `${banned} 不得返回`);
    }
    assert.equal(t.ids.length, 61);
    assert.equal(new Set(t.ids).size, 61);
  } finally { core.close(); removeRoot(root); }
});

test('HF2-02 并发正式写入后旧 cursor 明确重查，不跨代次拼接', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seedScale(core, 60);
    const p1 = search(core, { query: QUERY, limit: 10 });
    assert.ok(p1.nextCursor !== undefined);
    const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'e2', text: '用户养了一只名叫团团的橘猫。', occurredAtMs: 2000 }),
    ])));
    const m = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: 'concurrent', sourceId: SRC,
      restoreEpoch: core.store.restoreEpoch(),
      operations: [{
        opId: 'o2', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
        subjectKey: '宠物猫', text: '用户养了一只名叫团团的橘猫。',
        reason: 'hf2-02 concurrent',
        evidenceRefs: [{ eventId: r.committed[0]?.eventId as number, quote: '用户养了一只名叫团团的橘猫。', role: 'direct' }],
      }],
    }), ON);
    assert.equal(m.results[0]?.outcome, 'applied', JSON.stringify(m.results[0]));
    assert.throws(
      () => search(core, { query: QUERY, limit: 10, cursor: p1.nextCursor }),
      /重新查询/,
    );
    // 重新查询后遍历仍完整，新事实可被其自身查询命中
    const t = traverse(core, [10]);
    assert.equal(t.ids.length, 61);
    const cat = search(core, { query: '橘猫团团', limit: 10 });
    assert.ok(cat.items.some((i) => i.memoryId === m.results[0]?.memoryId));
  } finally { core.close(); removeRoot(root); }
});

test('HF2-02 后续页条目被修订/失效/抑制时明确重查，不靠快照返回', () => {
  for (const mutate of ['revision', 'status', 'suppress'] as const) {
    const root = tempRoot(); const core = openCore(root);
    try {
      seedScale(core, 60);
      const order = traverse(core, [100]).ids;
      const victim = order[15] as string;
      const p1 = search(core, { query: QUERY, limit: 10 });
      assert.ok(p1.nextCursor !== undefined);
      if (mutate === 'revision') {
        core.db.run('UPDATE memories SET revision=revision+1 WHERE id=?', victim);
      } else if (mutate === 'status') {
        core.db.run("UPDATE memories SET status='superseded' WHERE id=?", victim);
      } else {
        const row = core.db.get<{ subject_key: string }>(
          'SELECT subject_key FROM memories WHERE id=?', victim);
        core.db.run(
          `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state)
           VALUES('ctl-victim','global','*',?,'[]',0,0,?,'blocked')`,
          row?.subject_key as string, Date.now(),
        );
      }
      assert.throws(
        () => search(core, { query: QUERY, limit: 10, cursor: p1.nextCursor }),
        /重新查询/,
        `${mutate} 后不得返回失效快照`,
      );
    } finally { core.close(); removeRoot(root); }
  }
});

test('HF2-02 视图过期/淘汰/重启与旧 cursor/篡改 cursor/换身份明确重查', () => {
  const root = tempRoot(); let core = openCore(root);
  try {
    seedScale(core, 60);
    const t0 = Date.now();
    const p1 = search(core, { query: QUERY, limit: 10 }, { nowMs: t0 });
    assert.ok(p1.nextCursor !== undefined);
    // TTL 过期
    assert.throws(
      () => search(core, { query: QUERY, limit: 10, cursor: p1.nextCursor },
        { nowMs: t0 + 6 * 60_000 }),
      /重新查询/,
    );
    // 旧版 v2 cursor 与无版本 cursor
    const v2 = Buffer.from(JSON.stringify({
      v: 2, mode: 'rank', score: 1, id: 'hf02-noise-1', offset: 10, fp: 'x',
    }), 'utf8').toString('base64url');
    assert.throws(() => search(core, { query: QUERY, limit: 10, cursor: v2 }), /重新查询/);
    const legacy = Buffer.from(JSON.stringify({ s: -1.5, id: 'hf02-noise-1' }), 'utf8')
      .toString('base64url');
    assert.throws(() => search(core, { query: QUERY, limit: 10, cursor: legacy }), /重新查询/);
    // 篡改 offset 与视图锚点不一致
    const fresh = search(core, { query: QUERY, limit: 10 });
    const decoded = JSON.parse(
      Buffer.from(fresh.nextCursor as string, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    const tampered = Buffer.from(JSON.stringify({ ...decoded, offset: 11 }), 'utf8')
      .toString('base64url');
    assert.throws(
      () => search(core, { query: QUERY, limit: 10, cursor: tampered }), /重新查询/);
    // 换调用身份复用 cursor
    const asA = search(core, { query: QUERY, limit: 10 }, { callerSourceId: 'caller-a' });
    assert.throws(
      () => search(core, { query: QUERY, limit: 10, cursor: asA.nextCursor },
        { callerSourceId: 'caller-b' }),
      /重新查询/,
    );
    // 有界视图：9 个不同查询视图淘汰最旧者
    const cursors: string[] = [];
    for (let i = 0; i < 9; i += 1) {
      const page = search(core, {
        query: QUERY, topicHints: [`主题线索${i}`], limit: 10,
      });
      assert.ok(page.nextCursor !== undefined);
      cursors.push(page.nextCursor as string);
    }
    assert.ok((memorySearchDiagnostics.last?.viewsCached ?? 99) <= 8,
      JSON.stringify(memorySearchDiagnostics.last));
    assert.throws(
      () => search(core, {
        query: QUERY, topicHints: ['主题线索0'], limit: 10, cursor: cursors[0],
      }),
      /重新查询/,
      '被淘汰视图 cursor 明确重查',
    );
    // 服务重启（新连接）后视图不存在
    const beforeRestart = search(core, { query: QUERY, limit: 10 });
    core.close();
    core = openCore(root);
    assert.throws(
      () => search(core, { query: QUERY, limit: 10, cursor: beforeRestart.nextCursor }),
      /重新查询/,
    );
    // 重启后重新查询完整
    assert.equal(traverse(core, [25]).ids.length, 61);
  } finally { core.close(); removeRoot(root); }
});

test('HF2-02 direct 管理扫描完整 id 全序且代次变化明确重查', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seedScale(core, 10);
    core.db.transaction(() => {
      for (let i = 0; i < 250; i += 1) {
        insertMemory(core, {
          id: `review-${String(i).padStart(3, '0')}`,
          text: `待审核稀土记录${i}。`, status: 'review', kind: 'fact',
        });
      }
    });
    const manage = (req: Record<string, unknown>) =>
      memorySearch(core.db, parseMemorySearchRequest(req),
        { management: true, store: core.store });
    const ids: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; ; page += 1) {
      assert.ok(page < 10);
      const result = manage({
        query: '稀土', status: 'review', limit: 100,
        ...(cursor === undefined ? {} : { cursor }),
      });
      ids.push(...result.items.map((i) => i.memoryId));
      if (result.nextCursor === undefined) break;
      cursor = result.nextCursor;
    }
    assert.equal(ids.length, 250);
    assert.deepEqual(ids, [...ids].sort(), 'direct 扫描 id 全序无重无漏');
    const p1 = manage({ query: '稀土', status: 'review', limit: 100 });
    core.store.bumpMemoryRevision();
    assert.throws(
      () => manage({ query: '稀土', status: 'review', limit: 100, cursor: p1.nextCursor }),
      /重新查询/,
    );
  } finally { core.close(); removeRoot(root); }
});

test('HF2-02 有效期跨界后旧 cursor 明确重查、首查自动重建排除失效项', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seedScale(core, 60);
    const t0 = Date.now();
    insertMemory(core, {
      id: 'short-lived', text: '用户偏好与伙伴合作处理短期事项。',
      validToMs: t0 + 60_000,
    });
    const p1 = search(core, { query: QUERY, limit: 10 }, { nowMs: t0 });
    assert.ok(p1.nextCursor !== undefined);
    assert.throws(
      () => search(core, { query: QUERY, limit: 10, cursor: p1.nextCursor },
        { nowMs: t0 + 61_000 }),
      /重新查询/,
    );
    const after = traverse(core, [25], {}, { nowMs: t0 + 61_000 });
    assert.equal(after.ids.length, 61);
    assert.ok(!after.ids.includes('short-lived'));
  } finally { core.close(); removeRoot(root); }
});

test('HF2-02 管理 rank 查询后续页状态直改同样明确重查', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seedScale(core, 60);
    const manage = (req: Record<string, unknown>) =>
      memorySearch(core.db, parseMemorySearchRequest(req),
        { management: true, store: core.store });
    const order = traverse(core, [100]).ids;
    const p1 = manage({ query: QUERY, limit: 10 });
    assert.ok(p1.nextCursor !== undefined);
    core.db.run("UPDATE memories SET status='review' WHERE id=?", order[12] as string);
    assert.throws(
      () => manage({ query: QUERY, limit: 10, cursor: p1.nextCursor }),
      /重新查询/,
    );
  } finally { core.close(); removeRoot(root); }
});
