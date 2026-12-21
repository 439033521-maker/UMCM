import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { commitCandidates, applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { parseMemoryUpdateRequest, type MemoryCandidate } from '../../src/contracts/memory';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../../src/core/extract';
import { ScriptedModelClient, estimatePhysicalInputTokens } from '../../src/runtime/model';
import { readHistory, parseReadInput, searchHistory, parseSearchInput } from '../../src/core/search';

const SRC = 's5-a09';
const CONV = 'c1';

const CFG: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0, maxAutoRetries: 1 };

function seedEvents(core: Core, events: { key: string; text: string; actor?: string; nativeSeq?: number; occurredAtMs?: number }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        SRC,
        CONV,
        events.map((e) =>
          envelope(SRC, CONV, {
            eventKey: e.key,
            text: e.text,
            actor: (e.actor ?? 'human') as 'human',
            nativeSeq: e.nativeSeq,
            occurredAtMs: e.occurredAtMs,
          }),
        ),
      ),
    ),
  );
  return r.committed.map((c) => c.eventId as number);
}

/* ------------------------------- A09：来源顺序 ------------------------------- */

test('A09-01 前序助手按 native_seq 定位：乱序摄入仍能取到真正的上一轮，且 support 排在候选之前', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    // 真人候选（seq 5）先被摄入，作为它的上一轮助手（seq 4）后到
    const [human, assistant] = seedEvents(core, [
      { key: 'h5', text: '就按第二个方案来吧', nativeSeq: 5, occurredAtMs: 3000 },
      { key: 'a4', text: '方案二是先做迁移再做双写', actor: 'assistant', nativeSeq: 4, occurredAtMs: 2000 },
    ]);
    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const claimed = sched.claim({ force: true });
    assert.notEqual(claimed, null);
    const input = sched.buildInput(claimed!.runId);
    assert.equal(input.events.length, 2, '必须同时发送上一轮助手片段');
    assert.equal(input.events[0]?.role, 'support', 'support 必须排在候选之前（真实顺序）');
    assert.equal(input.events[0]?.eventId, assistant);
    assert.equal(input.events[1]?.role, 'candidate');
    assert.equal(input.events[1]?.eventId, human);
    const t0 = input.events[0]?.occurredAtMs ?? 0;
    const t1 = input.events[1]?.occurredAtMs ?? 0;
    assert.ok(t0 < t1, '事件数组必须按真实发生顺序递增');
  } finally {
    removeRoot(root);
  }
});

test('A09-02 候选按真实发生顺序排列，而不是摄入顺序', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [later, earlier] = seedEvents(core, [
      { key: 'k-later', text: '第二句：下午三点开会', nativeSeq: 9, occurredAtMs: 9000 },
      { key: 'k-earlier', text: '第一句：上午先写文档', nativeSeq: 7, occurredAtMs: 1000 },
    ]);
    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const claimed = sched.claim({ force: true });
    assert.notEqual(claimed, null);
    const input = sched.buildInput(claimed!.runId);
    const order = input.events.filter((e) => e.role === 'candidate').map((e) => e.eventId);
    assert.deepEqual(order, [earlier, later], '必须按 occurredAtMs 升序发送真人候选');
  } finally {
    removeRoot(root);
  }
});

test('U08 同会话唯一 native_seq 权威：时间戳冲突时仍按宿主顺序，缺 seq 时如实 orderKnown=false', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [second, first] = seedEvents(core, [
      { key: 'seq2', text: '宿主顺序第二', nativeSeq: 2, occurredAtMs: 1000 },
      { key: 'seq1', text: '宿主顺序第一', nativeSeq: 1, occurredAtMs: 9000 },
    ]);
    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const claimed = sched.claim({ force: true });
    const input = sched.buildInput(claimed!.runId);
    assert.deepEqual(
      input.events.filter((e) => e.role === 'candidate').map((e) => e.eventId),
      [first, second],
      '唯一 native_seq 存在时不得用冲突时间戳重排',
    );
    const ordered = readHistory(
      core.db,
      core.store,
      parseReadInput({
        eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'seq1', eventId: first! },
        mode: 'context',
        contextWindow: 1,
      }),
    );
    assert.equal(ordered.context?.orderKnown, true);
    assert.deepEqual(ordered.context?.after.map((i) => i.eventRef.eventId), [second]);

    const [unknown] = seedEvents(core, [{ key: 'unknown', text: '无宿主序号', occurredAtMs: 5000 }]);
    const fallback = readHistory(
      core.db,
      core.store,
      parseReadInput({
        eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'unknown', eventId: unknown! },
        mode: 'context',
        contextWindow: 1,
      }),
    );
    assert.equal(fallback.context?.orderKnown, false, '任一事件缺 native_seq 时不得声明宿主顺序已知');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('U08 单会话历史检索分页按唯一 native_seq 续页，缺 seq 时如实回退', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [second, first, third] = seedEvents(core, [
      { key: 'page-2', text: '分页顺序第二', nativeSeq: 2, occurredAtMs: 1_000 },
      { key: 'page-1', text: '分页顺序第一', nativeSeq: 1, occurredAtMs: 9_000 },
      { key: 'page-3', text: '分页顺序第三', nativeSeq: 3, occurredAtMs: 2_000 },
    ]);
    const page = (cursor?: string) =>
      searchHistory(
        core.db,
        core.store,
        parseSearchInput({
          query: '分页顺序',
          filters: { sourceId: SRC, conversationId: CONV },
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        }),
      );
    const p1 = page();
    const p2 = page(p1.nextCursor);
    const p3 = page(p2.nextCursor);
    assert.equal(p1.orderKnown, true);
    assert.deepEqual([p1.items[0]?.eventRef.eventId, p2.items[0]?.eventRef.eventId, p3.items[0]?.eventRef.eventId], [first, second, third]);
    assert.equal(p3.nextCursor, undefined);

    seedEvents(core, [{ key: 'page-unknown', text: '分页顺序未知', occurredAtMs: 500 }]);
    const fallback = searchHistory(
      core.db,
      core.store,
      parseSearchInput({ query: '分页顺序', filters: { sourceId: SRC, conversationId: CONV }, limit: 10 }),
    );
    assert.equal(fallback.orderKnown, false);
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* --------------------- A09：现行记忆作用域、有效期与相关性 --------------------- */

function seedMemoriesAndPools(core: Core): { convId: number } {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'k1', text: '我最近在整理喝茶的习惯，只喝绿茶' })])),
  );
  const ev = r.committed[0]!.eventId as number;
  applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({ operationId: 'op-g', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'tea', kind: 'preference', text: '用户只喝绿茶', userAuthorized: true }),
    { owner: true },
  );
  applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({ operationId: 'op-c', sourceId: SRC, action: 'create', scope: 'conversation', scopeId: JSON.stringify([SRC, CONV]), subjectKey: 'this_thread', kind: 'decision', text: '本次会话决定先做绿茶清单', userAuthorized: true }),
    { owner: true },
  );
  applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({ operationId: 'op-e', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'old_tea', kind: 'preference', text: '用户以前只喝红茶', userAuthorized: true }),
    { owner: true },
  );
  applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({ operationId: 'op-n', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'noauto', kind: 'fact', text: '用户关闭自动召回的绿茶备注', userAuthorized: true }),
    { owner: true },
  );
  applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({ operationId: 'op-b', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*', subjectKey: 'blocked_tea', kind: 'fact', text: '被遗忘控制覆盖的绿茶记录', userAuthorized: true }),
    { owner: true },
  );
  core.db.run("UPDATE memories SET valid_to_ms=1 WHERE subject_key='old_tea'");
  core.db.run("UPDATE memories SET auto_recall=0 WHERE subject_key='noauto'");
  core.db.run(
    "INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,cutoff_event_id,cutoff_occurred_ms,created_ms,state) VALUES('ctl1','global','*','blocked_tea','[]',?,1,1,'blocked')",
    ev,
  );
  return { convId: ev };
}

test('A09-03 现行记忆覆盖 conversation 作用域，排除已失效、关闭自动召回与被控制抑制的记录', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seedMemoriesAndPools(core);
    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const claimed = sched.claim({ force: true });
    assert.notEqual(claimed, null);
    const input = sched.buildInput(claimed!.runId);
    const keys = input.existingMemories.map((m) => m.subjectKey).sort();
    assert.deepEqual(keys, ['tea', 'this_thread'], `实际基线记忆：${JSON.stringify(keys)}`);
  } finally {
    removeRoot(root);
  }
});

test('A09-04 已有记忆只在剩余预算内加入，不得再把提取请求长期撑爆（原 A07 停摆根因）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
    const r0 = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'seed', text: 'seed' })])));
    const ev = r0.committed[0]!.eventId as number;
    const long = '这是一条很早以前的长期偏好说明。'.repeat(30);
    for (let i = 0; i < 50; i += 1) {
      core.db.run(
        `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
           pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id)
         VALUES(?, 'global','*','fact',?,?,'[]','active','explicit',1,0,1,'user_confirmed',0,NULL,NULL,?,?,?)`,
        `m-${i}`,
        `k-${i}`,
        `${long}${i}`,
        i,
        i,
        ev,
      );
    }
    ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'cand', text: '我今天开始只喝绿茶' })])));
    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const claimed = sched.claim({ force: true });
    assert.notEqual(claimed, null, '大量已有记忆不得让提取调度永久停摆');
    const input = sched.buildInput(claimed!.runId);
    assert.ok(estimatePhysicalInputTokens(input) <= CFG.maxInputTokens, '完整物理请求必须仍在上限内');
    assert.ok(input.existingMemories.length < 50, '不得无条件把固定数量的已有记忆全部塞进请求');
    assert.ok(input.existingMemories.length >= 1, '仍应在剩余预算内提供相关已有记忆');
    assert.ok(input.events.some((e) => e.role === 'candidate'), '真人候选必须被完整发送');
  } finally {
    removeRoot(root);
  }
});

/* --------------------------------- A10：时序 --------------------------------- */

function cand(over: Partial<MemoryCandidate> & { subjectKey: string; text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return {
    action: 'create',
    kind: 'fact',
    scope: 'global',
    scopeId: '*',
    keywords: [],
    evidence: 'explicit',
    reason: 'test',
    ...over,
  };
}

test('A10-01 晚到的旧证据不得覆盖较新的有效记忆', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [eNew, eOld] = seedEvents(core, [
      { key: 'n1', text: '我现在住在上海', occurredAtMs: 5000 },
      { key: 'o1', text: '我住在杭州', occurredAtMs: 1000 },
    ]);
    const allowed = new Set([eNew!, eOld!]);
    const first = commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: eNew!, quote: '我现在住在上海', role: 'direct' }] })],
      { allowedEventIds: allowed },
    );
    assert.equal(first[0]?.result, 'created');
    const created = core.db.get<{ id: string; revision: number; text: string }>(
      "SELECT id, revision, text FROM memories WHERE subject_key='city' AND status='active'",
    );
    const stale = commitCandidates(
      core.db,
      core.store,
      [
        cand({
          action: 'revise',
          targetId: created!.id,
          expectedRevision: created!.revision,
          subjectKey: 'city',
          text: '用户住在杭州',
          sources: [{ eventId: eOld!, quote: '我住在杭州', role: 'correction' }],
        }),
      ],
      { allowedEventIds: allowed },
    );
    assert.equal(stale[0]?.result, 'rejected');
    assert.match(stale[0]?.reason ?? '', /stale_evidence/);
    assert.equal(getMemory(core.db, created!.id)?.text, '用户住在上海', '较新的有效记忆不得被旧证据覆盖');
  } finally {
    removeRoot(root);
  }
});

test('A10-02 发生时间未知的证据不得自动覆盖 active 记忆', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [eNew, eUnknown] = seedEvents(core, [
      { key: 'n1', text: '我现在住在上海', occurredAtMs: 5000 },
      { key: 'u1', text: '我住在杭州' },
    ]);
    const allowed = new Set([eNew!, eUnknown!]);
    commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: eNew!, quote: '我现在住在上海', role: 'direct' }] })],
      { allowedEventIds: allowed },
    );
    const created = core.db.get<{ id: string; revision: number }>("SELECT id, revision FROM memories WHERE subject_key='city' AND status='active'");
    const out = commitCandidates(
      core.db,
      core.store,
      [cand({ action: 'revise', targetId: created!.id, expectedRevision: created!.revision, subjectKey: 'city', text: '用户住在杭州', sources: [{ eventId: eUnknown!, quote: '我住在杭州', role: 'correction' }] })],
      { allowedEventIds: allowed },
    );
    assert.equal(out[0]?.result, 'rejected');
    assert.match(out[0]?.reason ?? '', /source_time_unknown/);
  } finally {
    removeRoot(root);
  }
});

test('A10-03 目标主体不匹配与 tentative 不得自动改动 active 记忆', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seedEvents(core, [
      { key: 'n1', text: '我现在住在上海', occurredAtMs: 5000 },
      { key: 'n2', text: '也许明年搬去成都', occurredAtMs: 6000 },
    ]);
    const allowed = new Set([e1!, e2!]);
    commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }] })],
      { allowedEventIds: allowed },
    );
    const created = core.db.get<{ id: string; revision: number }>("SELECT id, revision FROM memories WHERE subject_key='city' AND status='active'");
    const mismatch = commitCandidates(
      core.db,
      core.store,
      [cand({ action: 'revise', targetId: created!.id, expectedRevision: created!.revision, subjectKey: 'hobby', text: '用户喜欢下棋', sources: [{ eventId: e1!, quote: '我现在住在上海', role: 'direct' }] })],
      { allowedEventIds: allowed },
    );
    assert.match(mismatch[0]?.reason ?? '', /subject_key_mismatch/);
    const tentative = commitCandidates(
      core.db,
      core.store,
      [cand({ action: 'revise', targetId: created!.id, expectedRevision: created!.revision, subjectKey: 'city', text: '用户也许住在成都', evidence: 'tentative', sources: [{ eventId: e2!, quote: '也许明年搬去成都', role: 'direct' }] })],
      { allowedEventIds: allowed },
    );
    assert.match(tentative[0]?.reason ?? '', /tentative_cannot_modify_active/);
    assert.equal(getMemory(core.db, created!.id)?.text, '用户住在上海');
  } finally {
    removeRoot(root);
  }
});

test('A10-04 更新且同主体的证据仍可正常自动修订', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seedEvents(core, [
      { key: 'n1', text: '我住在杭州', occurredAtMs: 1000 },
      { key: 'n2', text: '我搬到上海了', occurredAtMs: 9000 },
    ]);
    const allowed = new Set([e1!, e2!]);
    commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'city', text: '用户住在杭州', sources: [{ eventId: e1!, quote: '我住在杭州', role: 'direct' }] })],
      { allowedEventIds: allowed },
    );
    const created = core.db.get<{ id: string; revision: number }>("SELECT id, revision FROM memories WHERE subject_key='city' AND status='active'");
    const out = commitCandidates(
      core.db,
      core.store,
      [cand({ action: 'revise', targetId: created!.id, expectedRevision: created!.revision, subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e2!, quote: '我搬到上海了', role: 'correction' }] })],
      { allowedEventIds: allowed },
    );
    assert.equal(out[0]?.result, 'revised');
    assert.equal(getMemory(core.db, created!.id)?.text, '用户住在上海');
  } finally {
    removeRoot(root);
  }
});
