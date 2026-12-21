import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate, commitCandidates, getMemory } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { searchHistory, parseSearchInput } from '../../src/core/search';
import { selectRecentEvidence } from '../../src/core/retrieve';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../../src/core/extract';
import { ScriptedModelClient } from '../../src/runtime/model';
import { estimatePhysicalInputTokens, EXTRACTION_SYSTEM_PROMPT } from '../../src/runtime/model';

const SRC = 's2-fix';
const SRC2 = 's2-fix-other-host';
const CONV = 'c1';
const CONV2 = 'c2';

function seed(core: Core, sourceId: string, conversationId: string, events: { key: string; text: string; actor?: 'human' | 'assistant'; occurredAtMs?: number; nativeSeq?: number; supersedesEventKey?: string }[]): number[] {
  core.store.registerSource({ sourceId, host: sourceId === SRC ? 'host-a' : 'host-b', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        sourceId,
        conversationId,
        events.map((e) =>
          envelope(sourceId, conversationId, {
            eventKey: e.key,
            text: e.text,
            actor: e.actor ?? 'human',
            occurredAtMs: e.occurredAtMs,
            nativeSeq: e.nativeSeq,
            supersedesEventKey: e.supersedesEventKey,
          }),
        ),
      ),
    ),
  );
  return r.committed.map((c) => c.eventId as number);
}

const CFG: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0 };

/* ------------------------------ P1-2 统一控制过滤 ------------------------------ */

test('P1-2 遗忘控制覆盖历史检索与近期证据（跨会话 / 跨宿主 / 补采 / 旧版本）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, SRC, CONV, [{ key: 'k1', text: '我的生日是 3 月 4 日' }]);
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
        evidenceRefs: [{ eventId: e1, quote: '我的生日是 3 月 4 日', role: 'direct' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    applyMemoryUpdate(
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

    // 另一会话、另一宿主补采同样的旧原文（全新事件，历史上从未被标记）
    seed(core, SRC, CONV2, [{ key: 'b1', text: '我的生日是 3 月 4 日' }]);
    seed(core, SRC2, CONV, [{ key: 'b2', text: '我的生日是  3 月 4 日' }]);
    // 旧版本来源（被 supersede 的历史版本）
    seed(core, SRC, CONV, [
      { key: 'old1', text: '我的生日是 3 月 4 日' },
      { key: 'new1', text: '生日这件事先不说了', supersedesEventKey: 'old1' },
    ]);

    const normal = searchHistory(core.db, core.store, parseSearchInput({ query: '我的生日是 3 月 4 日' }));
    assert.equal(normal.items.length, 0, '普通历史检索不得返回已忘内容');
    // A16：近期证据必须给出授权边界；这里把两个 source 的会话绑定到同一项目，
    // 以便继续覆盖「跨会话 / 跨宿主」两条抑制路径。
    core.db.run("INSERT INTO projects(id,name,status,updated_ms) VALUES('p-s2fix','t','active',?)", Date.now());
    core.db.run('UPDATE conversations SET project_id=? WHERE source_id IN (?,?)', 'p-s2fix', SRC, SRC2);
    const recent = selectRecentEvidence(core.db, core.store, {
      sourceId: 'none',
      conversationId: 'none',
      projectId: 'p-s2fix',
      maxItems: 20,
      maxChars: 4000,
    });
    assert.equal(recent.items.filter((i) => i.text.includes('3 月 4 日')).length, 0, '近期证据不得包含已忘内容');

    // U02：客户端显式请求不得提升为 owner audit。
    const explicit = searchHistory(
      core.db,
      core.store,
      parseSearchInput({ query: '我的生日是 3 月 4 日', explicitUserHistoryRequest: true }),
    );
    assert.equal(explicit.items.length, 0, '客户端显式请求仍受遗忘控制约束');
    const audit = searchHistory(core.db, core.store, parseSearchInput({ query: '我的生日是 3 月 4 日', audit: true }));
    assert.ok(audit.items.length + (audit.auditScan?.items.length ?? 0) >= 1, 'audit 路径仍可见');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('U08 近期证据同会话按 native_seq 输出，时间戳冲突不得重排', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [second, first] = seed(core, SRC, CONV, [
      { key: 'recent-2', text: '宿主顺序第二', nativeSeq: 2, occurredAtMs: 1_000 },
      { key: 'recent-1', text: '宿主顺序第一', nativeSeq: 1, occurredAtMs: 9_000 },
    ]);
    const recent = selectRecentEvidence(core.db, core.store, {
      sourceId: SRC,
      conversationId: CONV,
      maxItems: 2,
      maxChars: 200,
    });
    assert.deepEqual(recent.items.map((item) => item.eventId), [first, second]);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('P1-2 release 后：cutoff 之前仍不可见，cutoff 之后的新事件恢复可见', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, SRC, CONV, [{ key: 'k1', text: '我住在杭州', occurredAtMs: 1_000 }]);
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
    // cutoff 之前的补采（事件 ID 与发生时间都在 cutoff 之前）
    seed(core, SRC, CONV2, [{ key: 'b1', text: '我住在杭州', occurredAtMs: 1_000 }]);
    const before = searchHistory(core.db, core.store, parseSearchInput({ query: '我住在杭州' }));
    assert.equal(before.items.length, 0, 'cutoff 之前的补采仍被抑制');
    // cutoff 之后的新事件
    seed(core, SRC, CONV2, [{ key: 'b2', text: '我住在杭州', occurredAtMs: Date.now() + 5_000 }]);
    const after = searchHistory(core.db, core.store, parseSearchInput({ query: '我住在杭州' }));
    assert.equal(after.items.length, 1, 'cutoff 之后的新事件恢复可见');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('P1-2 被遗忘原文不得作为提取支持证据，也不得经自动候选复活', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, SRC, CONV, [{ key: 'k1', text: '我的生日是 3 月 4 日' }]);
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
        evidenceRefs: [{ eventId: e1, quote: '我的生日是 3 月 4 日', role: 'direct' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    applyMemoryUpdate(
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
    // 助手复述了已忘内容 + 用户新消息：支持证据必须被过滤
    // 助手复述了已忘原文（逐字相同） + 用户新消息：支持证据必须被过滤
    const [assistant] = seed(core, SRC, CONV2, [{ key: 'a1', text: '我的生日是 3 月 4 日', actor: 'assistant' }]);
    seed(core, SRC, CONV2, [{ key: 'u1', text: '今天天气不错' }]);
    const sched = new ExtractionScheduler(core.db, core.store, new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']), CFG);
    const claimed = sched.claim({ force: true });
    assert.ok(claimed);
    const input = sched.buildInput(claimed!.runId);
    assert.equal(input.events.filter((e) => e.eventId === assistant).length, 0, '被遗忘原文不得作为支持证据');

    // 自动候选引用被遗忘原文：拒绝
    const [e2] = seed(core, SRC, CONV2, [{ key: 'b1', text: '我的生日是 3 月 4 日' }]);
    const out = commitCandidates(
      core.db,
      core.store,
      [
        {
          action: 'create',
          kind: 'fact',
          scope: 'global',
          scopeId: '*',
          subjectKey: 'birthday_alt',
          text: '用户生日是 3 月 4 日',
          keywords: [],
          evidence: 'explicit',
          reason: 'r',
          sources: [{ eventId: e2!, quote: '我的生日是 3 月 4 日', role: 'direct' }],
        },
      ],
      { allowedEventIds: new Set([e2!]) },
    );
    assert.equal(out[0]?.result, 'rejected');
    assert.match(out[0]?.reason ?? '', /control_blocked_text/);
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ P1-3 支持证据范围 ------------------------------ */

test('P1-3 合法助手支持证据联合引用被接受，支持事件不参与完成结算', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [a1] = seed(core, SRC, CONV, [{ key: 'a1', text: '建议采用方案B', actor: 'assistant' }]);
    const [u1] = seed(core, SRC, CONV, [{ key: 'u1', text: '就选B' }]);
    const output = JSON.stringify({
      version: 1,
      memories: [
        {
          action: 'create',
          kind: 'fact',
          scope: 'global',
          scopeId: '*',
          subjectKey: 'plan_choice',
          text: '用户选择方案 B',
          keywords: [],
          evidence: 'explicit',
          reason: '用户确认助手建议',
          sources: [
            { eventId: a1, quote: '建议采用方案B', role: 'support' },
            { eventId: u1, quote: '就选B', role: 'direct' },
          ],
        },
      ],
      tasks: [],
    });
    const model = new ScriptedModelClient([output]);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const out = await sched.runNext({ force: true });
    assert.equal(out?.state, 'done');
    assert.equal(out?.memories[0]?.result, 'created');
    // 支持事件未被标记 done，也不占用提取尝试计数
    const sup = core.db.get<{ extract_status: string; extract_attempts: number }>(
      'SELECT extract_status, extract_attempts FROM events WHERE id=?',
      a1,
    );
    assert.notEqual(sup?.extract_status, 'done');
    assert.equal(sup?.extract_attempts, 0);
    const human = core.db.get<{ extract_status: string }>('SELECT extract_status FROM events WHERE id=?', u1);
    assert.equal(human?.extract_status, 'done');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('P1-3 引用必须落在本次实际发送的文本片段内', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const longText = `开头${'内容'.repeat(400)}结尾标记`;
    const [a1] = seed(core, SRC, CONV, [{ key: 'a1', text: longText, actor: 'assistant' }]);
    const [u1] = seed(core, SRC, CONV, [{ key: 'u1', text: '同意' }]);
    // 引用未发送的尾部片段：必须拒绝
    const output = JSON.stringify({
      version: 1,
      memories: [
        {
          action: 'create',
          kind: 'fact',
          scope: 'global',
          scopeId: '*',
          subjectKey: 'k',
          text: 'T',
          keywords: [],
          evidence: 'explicit',
          reason: 'r',
          sources: [
            { eventId: a1, quote: '结尾标记', role: 'support' },
            { eventId: u1, quote: '同意', role: 'direct' },
          ],
        },
      ],
      tasks: [],
    });
    const sched = new ExtractionScheduler(core.db, core.store, new ScriptedModelClient([output]), {
      ...CFG,
      supportPrefixChars: 50,
    });
    const out = await sched.runNext({ force: true });
    assert.equal(out?.state, 'done');
    assert.equal(out?.memories[0]?.result, 'rejected');
    assert.match(out?.memories[0]?.reason ?? '', /quote_mismatch/);
    assert.equal(out?.memories[0]?.memoryId, undefined, '未生成任何记忆');
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ P1-4 单 worker 互斥 ------------------------------ */

test('P1-4 并发触发：任意时刻只有一个在途模型请求', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, SRC, CONV, [{ key: 'k1', text: '我住在杭州' }]);
    seed(core, SRC, CONV2, [{ key: 'k2', text: '我住在上海' }]);
    let inFlight = 0;
    let maxInFlight = 0;
    const model = new ScriptedModelClient(async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 60));
      inFlight -= 1;
      return '{"version":1,"memories":[],"tasks":[]}';
    });
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const [a, b] = await Promise.all([sched.runNext({ force: true }), sched.runNext({ force: true })]);
    assert.equal(maxInFlight, 1, '不得并发发包');
    const states = [a?.state, b?.state].sort();
    assert.deepEqual(states, ['done', 'skipped']);
    const busy = [a, b].find((x) => x?.state === 'skipped');
    assert.equal(busy?.reason, 'busy');
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ P1-5 完整物理请求预算 ------------------------------ */

test('P1-5 输入预算按完整物理请求计算；放不下的候选不领取、不截断、不标记完成', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const long = '这是一段很长的用户陈述内容。'.repeat(40);
    const ids = seed(core, SRC, CONV, [
      { key: 'k1', text: `${long}A` },
      { key: 'k2', text: `${long}B` },
      { key: 'k3', text: `${long}C` },
    ]);
    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}'], 777);
    const cfg: ExtractConfig = { ...CFG, maxInputTokens: 6000, maxEventsPerRun: 32 };
    const sched = new ExtractionScheduler(core.db, core.store, model, cfg);
    const claimed = sched.claim({ force: true });
    assert.ok(claimed);
    // 领取条数必须使完整物理请求不超过上限
    const input = sched.buildInput(claimed!.runId);
    const physical = estimatePhysicalInputTokens(input);
    assert.ok(physical <= cfg.maxInputTokens, `物理估算 ${physical} 超过上限`);
    // 物理估算必须包含系统提示词与序列化结构，而不只是真人正文
    const bodyOnly = input.events.reduce((n, e) => n + Buffer.byteLength(e.text, 'utf8'), 0);
    assert.ok(physical > bodyOnly + Buffer.byteLength(EXTRACTION_SYSTEM_PROMPT, 'utf8'));
    assert.ok(claimed!.eventIds.length < ids.length, '放不下的候选不得被领取');
    // 未领取的候选保持 pending：既没有截断，也没有被标记完成
    const leftovers = core.db.all<{ id: number; extract_status: string }>(
      `SELECT id, extract_status FROM events WHERE id IN (${ids.join(',')})`,
    );
    const left = leftovers.filter((r) => !claimed!.eventIds.includes(r.id));
    assert.ok(left.length >= 1);
    for (const r of left) assert.equal(r.extract_status, 'pending');

    const out = await sched.runNext({ force: true });
    assert.equal(out?.state, 'done');
    // 预算预留与实际模型输出上限一致，且输入预留覆盖完整物理请求
    const usage = core.db.get<{ reserved_out: number; reserved_in: number; request_key: string }>(
      "SELECT reserved_out, reserved_in, request_key FROM usage WHERE category='extraction' ORDER BY occurred_ms DESC LIMIT 1",
    );
    assert.equal(usage?.reserved_out, 777);
    const runInput = sched.buildInput(usage!.request_key);
    assert.ok((usage?.reserved_in ?? 0) >= estimatePhysicalInputTokens(runInput) - 1);
    // 不变量：任何被标记 done 的事件都必须在某次运行中被完整领取（没有「截断却标记完成」）
    const done = core.db.all<{ id: number }>("SELECT id FROM events WHERE extract_status='done'");
    const runs = core.db
      .all<{ event_ids_json: string }>('SELECT event_ids_json FROM extraction_runs')
      .map((r) => JSON.parse(r.event_ids_json) as number[]);
    for (const d of done) {
      assert.ok(runs.some((r) => r.includes(d.id)), `事件 ${d.id} 未被任何运行领取却被标记完成`);
    }
  } finally {
    core.close();
    removeRoot(root);
  }
});

/* ------------------------------ P1-6 精确重提计数 ------------------------------ */

test('P1-6 重提次数按精确事件 ID 统计（不误匹配 11、21）', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, SRC, CONV, [{ key: 'k1', text: '我住在杭州' }]);
    // 伪造包含 11、21 的历史取消运行（不包含 1）
    for (const id of ['r11', 'r21']) {
      core.db.run(
        `INSERT INTO extraction_runs(id,source_id,conversation_id,state,event_ids_json,trigger_kind,scope_revision,started_ms,finished_ms,last_error)
         VALUES(?,?,?,'cancelled',?,'manual',1,1,2,'memory_revision_changed')`,
        id,
        SRC,
        CONV,
        JSON.stringify(id === 'r11' ? [11] : [21]),
      );
    }
    let bumped = false;
    const model = new ScriptedModelClient(() => {
      if (!bumped) {
        bumped = true;
        core.store.bumpMemoryRevision();
      }
      return '{"version":1,"memories":[],"tasks":[]}';
    });
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const out = await sched.runNext({ force: true });
    assert.equal(out?.state, 'cancelled');
    // 事件 1 只被取消过 1 次（本次），不得因 11/21 被误判为已达上限
    const ev = core.db.get<{ extract_status: string; extract_error: string | null }>(
      'SELECT extract_status, extract_error FROM events WHERE id=?',
      e1,
    );
    assert.equal(ev?.extract_status, 'pending');
    assert.equal(ev?.extract_error, null);
  } finally {
    core.close();
    removeRoot(root);
  }
});
