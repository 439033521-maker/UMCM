import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../../src/core/extract';
import { ScriptedModelClient, ModelError } from '../../src/runtime/model';
import { memorySearch } from '../../src/core/retrieve';
import { getMemory } from '../../src/core/memory';

const SRC = 's2-extract';
const CONV = 'c1';

function seed(core: Core, events: { key: string; text: string; actor?: 'human' | 'assistant' }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, events.map((e) => envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: e.actor ?? 'human' })))),
  );
  return r.committed.map((c) => c.eventId as number);
}

const CFG: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0, maxAutoRetries: 2 };

function memoryOut(eventId: number, quote: string, text: string, subjectKey = 'city'): string {
  return JSON.stringify({
    version: 1,
    memories: [
      {
        action: 'create',
        kind: 'fact',
        scope: 'global',
        scopeId: '*',
        subjectKey,
        text,
        keywords: [],
        evidence: 'explicit',
        reason: '用户直接陈述',
        sources: [{ eventId, quote, role: 'direct' }],
      },
    ],
    tasks: [],
  });
}

test('X01 调度：claim → 单次模型请求 → 完成事务写入候选，事件转 done', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    const model = new ScriptedModelClient([memoryOut(e1!, '我住在杭州', '用户住在杭州')]);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    assert.equal(sched.workerState(), 'idle');
    const out = await sched.runNext();
    assert.equal(out?.state, 'done');
    assert.equal(model.calls.length, 1);
    assert.equal(out?.memories[0]?.result, 'created');
    const ev = core.db.get<{ extract_status: string; extract_run_id: string | null; extract_attempts: number }>(
      'SELECT extract_status, extract_run_id, extract_attempts FROM events WHERE id=?',
      e1,
    );
    assert.equal(ev?.extract_status, 'done');
    assert.equal(ev?.extract_run_id, null);
    assert.equal(ev?.extract_attempts, 1);
    const run = core.db.get<{ state: string; trigger_kind: string }>('SELECT state, trigger_kind FROM extraction_runs');
    assert.equal(run?.state, 'done');
    const usage = core.db.get<{ status: string; granularity: string; category: string }>("SELECT status,granularity,category FROM usage WHERE category='extraction'");
    assert.equal(usage?.granularity, 'attempt');
    assert.equal(usage?.status, 'unknown'); // 模拟模型未返回用量，按未知结算
    const found = memorySearch(core.db, { query: '杭州', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false }, { management: false, store: core.store });
    assert.equal(found.items.length, 1);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('X02 无模型时 paused_no_model，不领取也不发包', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    const sched = new ExtractionScheduler(core.db, core.store, null, CFG);
    assert.equal(sched.workerState(), 'paused_no_model');
    assert.equal(sched.claim(), null);
    assert.equal(await sched.runNext(), null);
    const n = core.db.get<{ n: number }>('SELECT COUNT(*) n FROM extraction_runs');
    assert.equal(n?.n, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('X03 非法输出与网络失败：重试退避、尝试计数与上限', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    const bad = new ScriptedModelClient(() => '这不是 JSON');
    const sched = new ExtractionScheduler(core.db, core.store, bad, CFG);
    const first = await sched.runNext();
    assert.equal(first?.state, 'retry');
    assert.equal(first?.reason, 'invalid_output');
    const ev1 = core.db.get<{ extract_status: string; extract_attempts: number; extract_available_ms: number }>(
      'SELECT extract_status, extract_attempts, extract_available_ms FROM events WHERE id=?',
      e1,
    );
    assert.equal(ev1?.extract_status, 'pending');
    assert.equal(ev1?.extract_attempts, 1);
    assert.ok((ev1?.extract_available_ms ?? 0) > Date.now() - 1000);

    // 强制立即重试并再次失败：超过 invalid_output 上限后转 failed
    const second = await sched.runNext({ force: true });
    assert.equal(second?.state, 'failed');
    const ev2 = core.db.get<{ extract_status: string }>('SELECT extract_status FROM events WHERE id=?', e1);
    assert.equal(ev2?.extract_status, 'failed');

    // 人工重试后可用
    const r = sched.retryEvents([e1!]);
    assert.deepEqual(r.reset, [e1!]);
    const ok = new ScriptedModelClient([memoryOut(e1!, '我住在杭州', '用户住在杭州')]);
    const sched2 = new ExtractionScheduler(core.db, core.store, ok, CFG);
    const third = await sched2.runNext({ force: true });
    assert.equal(third?.state, 'done');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('X04 重启恢复：running run 转 retry，事件回 pending，reserved 用量转 unknown', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    const throwing = new ScriptedModelClient(() => {
      throw new ModelError('network', 'boom');
    });
    const sched = new ExtractionScheduler(core.db, core.store, throwing, CFG);
    // 手动制造 running 状态与 reserved 用量
    const runId = 'run-manual';
    core.db.run(
      "INSERT INTO extraction_runs(id,source_id,conversation_id,state,event_ids_json,trigger_kind,scope_revision,started_ms) VALUES(?,?,?,'running',?,'manual',?,?)",
      runId,
      SRC,
      CONV,
      JSON.stringify([e1]),
      core.store.memoryRevision(),
      Date.now(),
    );
    core.db.run("UPDATE events SET extract_status='running', extract_run_id=? WHERE id=?", runId, e1);
    core.db.run(
      "INSERT INTO usage(source_id,request_key,attempt_key,granularity,revision,category,occurred_ms,status,reserved_in,reserved_out,raw_json) VALUES(?,?,?,'attempt',1,'extraction',?,'reserved',10,100,'{}')",
      SRC,
      runId,
      `${runId}:1`,
      Date.now(),
    );
    const recovered = sched.recoverOnStart();
    assert.equal(recovered.runs, 1);
    assert.equal(recovered.events, 1);
    assert.equal(recovered.usageUnknown, 1);
    const ev = core.db.get<{ extract_status: string; extract_run_id: string | null }>('SELECT extract_status, extract_run_id FROM events WHERE id=?', e1);
    assert.equal(ev?.extract_status, 'pending');
    assert.equal(ev?.extract_run_id, null);
    const run = core.db.get<{ state: string }>('SELECT state FROM extraction_runs WHERE id=?', runId);
    assert.equal(run?.state, 'retry');
    const usage = core.db.get<{ status: string }>('SELECT status FROM usage WHERE attempt_key=?', `${runId}:1`);
    assert.equal(usage?.status, 'unknown');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('X05 迟到结果保护：claim 后版本变化 → 取消旧 run，事件回 pending 重提', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    let bumped = false;
    const model = new ScriptedModelClient(() => {
      if (!bumped) {
        bumped = true;
        core.store.bumpMemoryRevision(); // 模拟并发写入使版本变化
      }
      return memoryOut(e1!, '我住在杭州', '用户住在杭州');
    });
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const out = await sched.runNext();
    assert.equal(out?.state, 'cancelled');
    assert.equal(out?.reason, 'memory_revision_changed');
    const ev = core.db.get<{ extract_status: string }>('SELECT extract_status FROM events WHERE id=?', e1);
    assert.equal(ev?.extract_status, 'pending');
    const active = core.db.all<{ id: string }>("SELECT id FROM memories WHERE status='active'");
    assert.equal(active.length, 0);
    // 以新快照重提可成功
    const ok = new ScriptedModelClient([memoryOut(e1!, '我住在杭州', '用户住在杭州')]);
    const sched2 = new ExtractionScheduler(core.db, core.store, ok, CFG);
    const second = await sched2.runNext({ force: true });
    assert.equal(second?.state, 'done');
    assert.ok(getMemory(core.db, second?.memories[0]?.memoryId as string));
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('X06 预算暂停：请求数预算耗尽时不发包，worker 状态 paused_budget', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    core.db.run(
      "INSERT INTO usage(source_id,request_key,attempt_key,granularity,revision,category,occurred_ms,status,reserved_in,reserved_out,raw_json) VALUES(?,?,?,'attempt',1,'extraction',?,'final',10,10,'{}')",
      SRC,
      'prior',
      'prior:1',
      Date.now(),
    );
    const model = new ScriptedModelClient([memoryOut(e1!, '我住在杭州', '用户住在杭州')]);
    const sched = new ExtractionScheduler(core.db, core.store, model, { ...CFG, budgetMaxRequests: 1 });
    assert.equal(sched.workerState(), 'paused_budget');
    assert.equal(sched.claim(), null);
    assert.equal(model.calls.length, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('X07 模型不得伪造 ID 或越界来源', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我住在杭州' }]);
    const fake = JSON.stringify({
      version: 1,
      memories: [
        {
          action: 'create',
          kind: 'fact',
          scope: 'global',
          scopeId: '*',
          subjectKey: 'city',
          text: '用户住在杭州',
          keywords: [],
          evidence: 'explicit',
          reason: 'r',
          sources: [{ eventId: 9999, quote: '我住在杭州', role: 'direct' }],
        },
      ],
      tasks: [],
    });
    const sched = new ExtractionScheduler(core.db, core.store, new ScriptedModelClient([fake]), CFG);
    const out = await sched.runNext();
    assert.equal(out?.state, 'retry');
    assert.equal(out?.reason, 'invalid_output');
    const active = core.db.all<{ id: string }>("SELECT id FROM memories WHERE status='active'");
    assert.equal(active.length, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});
