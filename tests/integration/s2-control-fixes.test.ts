import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate, commitCandidates } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { searchHistory, parseSearchInput, readHistory, parseReadInput } from '../../src/core/search';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../../src/core/extract';
import { ScriptedModelClient } from '../../src/runtime/model';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 'ctl-fix';
const CONV = 'c1';
const CONV2 = 'c2';
const CFG: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0 };

type SeedEvent = { key: string; text: string; actor?: 'human' | 'assistant'; occurredAtMs?: number };

function seed(core: Core, conversationId: string, events: SeedEvent[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'host-a', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        SRC,
        conversationId,
        events.map((e) =>
          envelope(SRC, conversationId, {
            eventKey: e.key,
            text: e.text,
            actor: e.actor ?? 'human',
            ...(e.occurredAtMs === undefined ? {} : { occurredAtMs: e.occurredAtMs }),
          }),
        ),
      ),
    ),
  );
  return r.committed.map((c) => c.eventId as number);
}

function ref(core: Core, eventId: number): { sourceId: string; conversationId: string; eventKey: string; eventId: number } {
  const row = core.db.get<{ source_id: string; conversation_id: string; event_key: string }>(
    'SELECT source_id, conversation_id, event_key FROM events WHERE id=?',
    eventId,
  );
  return { sourceId: row!.source_id, conversationId: row!.conversation_id, eventKey: row!.event_key, eventId };
}

/** 创建一条记忆并遗忘，返回控制 ID。 */
function forgetBirthday(core: Core, eventId: number): string {
  const created = applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: 'op1',
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'birthday',
      kind: 'fact',
      text: '用户生日是 3 月 4 日',
      evidenceRefs: [{ eventId, quote: '我的生日是 3 月 4 日', role: 'direct' }],
      userAuthorized: true,
    }),
    { owner: true },
  );
  const forgotten = applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: 'op2',
      sourceId: SRC,
      action: 'forget',
      scope: 'global',
      scopeId: '*',
      targetId: created.memoryId,
      expectedRevision: 1,
      userAuthorized: true,
    }),
    { owner: true },
  );
  return forgotten.controlId as string;
}

/* ------------------------------ 1. readHistory ------------------------------ */

test('P1-2a 补采的已忘事件不得通过 eventRef 直接读取（仅 owner audit 可读）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, CONV, [{ key: 'k1', text: '我的生日是 3 月 4 日' }]);
    forgetBirthday(core, e1!);
    // 另一会话补采同样的旧原文：全新事件，无撤销标记
    const [backfill] = seed(core, CONV2, [{ key: 'b1', text: '我的生日是 3 月 4 日' }]);

    assert.throws(
      () => readHistory(core.db, core.store, parseReadInput({ eventRef: ref(core, backfill!), mode: 'text' })),
      (err: unknown) => err instanceof UmcmError && err.code === 'NOT_FOUND',
      '普通读取必须按不存在处理',
    );
    assert.throws(
      () => readHistory(core.db, core.store, parseReadInput({ eventRef: ref(core, backfill!), mode: 'raw' })),
      (err: unknown) => err instanceof UmcmError && err.code === 'NOT_FOUND',
    );
    // U02：客户端显式历史请求不得提升为管理提权；仅 owner audit 可读留存原件。
    assert.throws(
      () => readHistory(core.db, core.store, parseReadInput({ eventRef: ref(core, backfill!), mode: 'text', explicitUserHistoryRequest: true })),
      (err: unknown) => err instanceof UmcmError && err.code === 'NOT_FOUND',
      '客户端显式请求仍受遗忘控制约束',
    );
    const audit = readHistory(
      core.db,
      core.store,
      parseReadInput({ eventRef: ref(core, backfill!), mode: 'text', audit: true }),
    );
    assert.equal(audit.text, '我的生日是 3 月 4 日');
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ 2. context 模式 ------------------------------ */

test('P1-2b context 模式读取无关事件的附近上下文不得返回已忘内容', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, CONV, [{ key: 'k1', text: '我的生日是 3 月 4 日', occurredAtMs: 1_000 }]);
    forgetBirthday(core, e1!);
    const ids = seed(core, CONV, [
      { key: 'n1', text: '今天下雨了', occurredAtMs: 2_000 },
      { key: 'n2', text: '晚饭吃什么', occurredAtMs: 4_000 },
    ]);
    const before = seed(core, CONV, [{ key: 'b1', text: '我的生日是 3 月 4 日', occurredAtMs: 3_000 }]);

    const ctx = readHistory(
      core.db,
      core.store,
      parseReadInput({ eventRef: ref(core, ids[1]!), mode: 'context', contextWindow: 3 }),
    );
    const texts = [...(ctx.context?.before ?? []), ...(ctx.context?.after ?? [])].map((i) => i.excerpt);
    assert.equal(texts.filter((t) => t.includes('3 月 4 日')).length, 0, '附近上下文不得返回已忘内容');
    assert.ok(texts.some((t) => t.includes('今天下雨了')), '无关邻居仍应返回');
    assert.ok(!texts.some((t) => t.includes('3 月 4 日')));
    void before;

    // U02：显式客户端请求也不能在附近上下文中复活已忘内容；owner audit 才可复核。
    const ctxExplicit = readHistory(
      core.db,
      core.store,
      parseReadInput({ eventRef: ref(core, ids[1]!), mode: 'context', contextWindow: 3, explicitUserHistoryRequest: true }),
    );
    const explicitTexts = [...(ctxExplicit.context?.before ?? []), ...(ctxExplicit.context?.after ?? [])].map((i) => i.excerpt);
    assert.ok(!explicitTexts.some((t) => t.includes('3 月 4 日')));
    const ctxAudit = readHistory(
      core.db,
      core.store,
      parseReadInput({ eventRef: ref(core, ids[1]!), mode: 'context', contextWindow: 3, audit: true }),
    );
    const auditTexts = [...(ctxAudit.context?.before ?? []), ...(ctxAudit.context?.after ?? [])].map((i) => i.excerpt);
    assert.ok(auditTexts.some((t) => t.includes('3 月 4 日')));
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ 3. 提取候选 ------------------------------ */

test('P1-2c 已忘原文的补采副本不得被领取或发送给提取模型', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, CONV, [{ key: 'k1', text: '我的生日是 3 月 4 日' }]);
    forgetBirthday(core, e1!);
    const [backfill] = seed(core, CONV2, [{ key: 'b1', text: '我的生日是 3 月 4 日' }]);
    const [normal] = seed(core, CONV2, [{ key: 'n1', text: '我住在杭州' }]);

    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const out = await sched.runNext({ force: true });

    // 模型收到的输入里没有任何受控事件
    for (const call of model.calls) {
      assert.equal(call.events.filter((e) => e.eventId === backfill).length, 0, '受控事件不得发送给模型');
      assert.equal(call.events.filter((e) => e.text.includes('3 月 4 日')).length, 0);
    }
    assert.equal(out?.state, 'done');
    assert.ok((out?.eventIds ?? []).includes(normal!), '无关候选仍应正常提取');
    assert.ok(!(out?.eventIds ?? []).includes(backfill!));

    // 受控事件的提取状态：skipped + 可追溯标记，不占用运行、不被标记完成
    const ev = core.db.get<{ extract_status: string; extract_error: string | null; extract_run_id: string | null }>(
      'SELECT extract_status, extract_error, extract_run_id FROM events WHERE id=?',
      backfill,
    );
    assert.equal(ev?.extract_status, 'skipped');
    assert.match(ev?.extract_error ?? '', /^control_suppressed:/);
    assert.equal(ev?.extract_run_id, null);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('P1-2c 全部候选受控时：不发包，运行被取消并如实返回', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, CONV, [{ key: 'k1', text: '我的生日是 3 月 4 日' }]);
    forgetBirthday(core, e1!);
    seed(core, CONV2, [{ key: 'b1', text: '我的生日是 3 月 4 日' }]);

    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const out = await sched.runNext({ force: true });
    assert.equal(model.calls.length, 0, '不得向模型发包');
    assert.equal(out, null);
    const ev = core.db.get<{ extract_status: string }>('SELECT extract_status FROM events WHERE event_key=?', 'b1');
    assert.equal(ev?.extract_status, 'skipped');
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ 4. 发生时间未知 ------------------------------ */

test('P1-2d release 后发生时间未知（occurred_ms=NULL）的补采不得通过截断线', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, CONV, [{ key: 'k1', text: '我住在杭州', occurredAtMs: 1_000 }]);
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
        evidenceRefs: [{ eventId: e1, quote: '我住在杭州', role: 'direct' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const forgotten = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op2',
        sourceId: SRC,
        action: 'forget',
        scope: 'global',
        scopeId: '*',
        targetId: created.memoryId,
        expectedRevision: 1,
        userAuthorized: true,
      }),
      { owner: true },
    );
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op3',
        sourceId: SRC,
        action: 'release',
        scope: 'global',
        scopeId: '*',
        controlId: forgotten.controlId,
        userAuthorized: true,
      }),
      { owner: true },
    );

    // 补采：事件 ID 在 cutoff 之后，但发生时间未知（occurred_ms=NULL）
    const [backfill] = seed(core, CONV2, [{ key: 'b1', text: '我住在杭州' }]);
    const ev = core.db.get<{ occurred_ms: number | null }>('SELECT occurred_ms FROM events WHERE id=?', backfill);
    assert.equal(ev?.occurred_ms, null);

    // 普通历史搜索不得命中
    const normal = searchHistory(core.db, core.store, parseSearchInput({ query: '我住在杭州' }));
    assert.equal(normal.items.length, 0, '发生时间未知不得用接收时间通过截断线');

    // 换 subjectKey 也不得创建新记忆
    const out = commitCandidates(
      core.db,
      core.store,
      [
        {
          action: 'create',
          kind: 'fact',
          scope: 'global',
          scopeId: '*',
          subjectKey: 'city_alt',
          text: '用户住在杭州',
          keywords: [],
          evidence: 'explicit',
          reason: 'r',
          sources: [{ eventId: backfill!, quote: '我住在杭州', role: 'direct' }],
        },
      ],
      { allowedEventIds: new Set([backfill!]) },
    );
    assert.equal(out[0]?.result, 'rejected');
    assert.match(out[0]?.reason ?? '', /control_cutoff_time_unknown/);

    // 读取同样按不存在处理
    assert.throws(
      () => readHistory(core.db, core.store, parseReadInput({ eventRef: ref(core, backfill!), mode: 'text' })),
      (err: unknown) => err instanceof UmcmError && err.code === 'NOT_FOUND',
    );

    // 发生时间明确晚于 cutoff 的新事件仍然可见（release 的正常路径不被破坏）
    const [fresh] = seed(core, CONV2, [{ key: 'b2', text: '我住在杭州', occurredAtMs: Date.now() + 10_000 }]);
    void fresh;
    const after = searchHistory(core.db, core.store, parseSearchInput({ query: '我住在杭州' }));
    assert.equal(after.items.length, 1, 'cutoff 之后可信发生时间的新事件恢复可见');
  } finally {
    core.close();
    removeRoot(root);
  }
});
