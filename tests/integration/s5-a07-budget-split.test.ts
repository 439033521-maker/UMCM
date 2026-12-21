import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../../src/core/extract';
import { ScriptedModelClient } from '../../src/runtime/model';

/**
 * A07：触发预算 / 完整请求预算 / 费用与调度预算 三类预算分离。
 * 仅预算与调度（Core 职责），不涉及任何语义判断；模拟模型，未调用真实付费模型。
 */

const SRC = 's5-a07b';
const CONV = 'c1';
const EMPTY_OUT = '{"version":1,"memories":[],"tasks":[]}';

function seed(core: Core, texts: string[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        SRC,
        CONV,
        texts.map((text, i) => envelope(SRC, CONV, { eventKey: `e-${i}`, text, nativeSeq: i })),
      ),
    ),
  );
  return r.committed.map((c) => c.eventId as number);
}

function fillMemories(core: Core, n: number, textLen: number): void {
  const now = Date.now();
  for (let i = 0; i < n; i += 1) {
    core.db.run(
      `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,created_ms,updated_ms)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      `m-${i}`,
      'global',
      '*',
      'fact',
      `subject-${i}`,
      `记忆 ${i} ` + '内容'.repeat(Math.max(1, Math.floor(textLen / 6))),
      '[]',
      'active',
      'explicit',
      1,
      now,
      now,
    );
  }
}

function fillTasks(core: Core, n: number, goalLen: number): void {
  const now = Date.now();
  for (let i = 0; i < n; i += 1) {
    core.db.run(
      `INSERT INTO tasks(id,title,goal,state,progress_json,pending_json,revision,updated_ms)
       VALUES(?,?,?,?,?,?,?,?)`,
      `t-${i}`,
      `任务 ${i}`,
      `目标 ${i} ` + '细节'.repeat(Math.max(1, Math.floor(goalLen / 6))),
      'active',
      '[]',
      '[]',
      1,
      now,
    );
  }
}

function newSched(core: Core, cfg: ExtractConfig = DEFAULT_EXTRACT_CONFIG, clock?: () => number): ExtractionScheduler {
  const model = new ScriptedModelClient([EMPTY_OUT, EMPTY_OUT, EMPTY_OUT]);
  return new ExtractionScheduler(core.db, core.store, model, cfg, clock ?? (() => Date.now()));
}

/* ------------------------------ 反例：触发预算 ------------------------------ */

test('A07-B01 空记忆库 + 一句「你好」：不得仅因系统提示词很长而触发 token_volume', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core, ['你好']);
    const sched = newSched(core);
    // 完整请求预算确实远超内容量阈值——修复不得靠压低真实请求预算来「达标」
    const req = sched.buildRequest(SRC, CONV, ids);
    assert.ok(
      req.inputTokens > DEFAULT_EXTRACT_CONFIG.batchMinTokens,
      `完整请求估算 ${req.inputTokens} 应大于内容量阈值 ${DEFAULT_EXTRACT_CONFIG.batchMinTokens}`,
    );
    assert.equal(sched.claim(), null, '新增内容量未达阈值时不得启动提取');
  } finally {
    removeRoot(root);
  }
});

test('A07-B02 未达消息数量 / 内容量 / 等待时间阈值时不启动提取', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, ['你好', '在吗', '嗯']);
    const sched = newSched(core);
    assert.equal(sched.claim(), null, '三条短消息不得触发提取');
  } finally {
    removeRoot(root);
  }
});

test('A07-B03 达到消息数量阈值时正常触发（event_count）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, Array.from({ length: DEFAULT_EXTRACT_CONFIG.batchMinEvents }, (_, i) => `短消息 ${i}`));
    const sched = newSched(core);
    const claimed = sched.claim();
    assert.notEqual(claimed, null, '达到条数阈值必须触发');
    assert.equal(claimed!.trigger, 'event_count');
  } finally {
    removeRoot(root);
  }
});

test('A07-B04 达到新增内容量阈值时正常触发（token_volume）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const long = '这是一段较长的真人陈述内容，用于验证新增内容量触发。'.repeat(20);
    seed(core, [long, long]);
    const sched = newSched(core);
    const claimed = sched.claim();
    assert.notEqual(claimed, null, '新增内容量达到阈值必须触发');
    assert.equal(claimed!.trigger, 'token_volume');
    assert.ok(claimed!.eventIds.length < DEFAULT_EXTRACT_CONFIG.batchMinEvents, '本例必须由内容量而非条数触发');
  } finally {
    removeRoot(root);
  }
});

test('A07-B05 达到等待时间阈值时正常触发（idle）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, ['你好']);
    const base = Date.now();
    const sched = newSched(core, DEFAULT_EXTRACT_CONFIG, () => base + DEFAULT_EXTRACT_CONFIG.idleMs + 1000);
    const claimed = sched.claim();
    assert.notEqual(claimed, null, '达到等待时间阈值必须触发');
    assert.equal(claimed!.trigger, 'idle');
  } finally {
    removeRoot(root);
  }
});

test('A07-B06 大量已有记忆与任务不得阻止合理候选完成提取', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    fillMemories(core, 300, 600);
    fillTasks(core, 100, 600);
    seed(core, Array.from({ length: DEFAULT_EXTRACT_CONFIG.batchMinEvents }, (_, i) => `短消息 ${i}`));
    const sched = newSched(core);
    const claimed = sched.claim();
    assert.notEqual(claimed, null, '已有记忆/任务再多，也不得让已达阈值的候选无法领取');
  } finally {
    removeRoot(root);
  }
});

test('A07-B07 已有记忆只影响完整请求预算，不影响新增内容量触发', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const ids = seed(core, ['你好']);
    const bare = newSched(core).buildRequest(SRC, CONV, ids);
    fillMemories(core, 200, 600);
    fillTasks(core, 60, 600);
    const loaded = newSched(core);
    const withPool = loaded.buildRequest(SRC, CONV, ids);
    assert.ok(withPool.inputTokens >= bare.inputTokens, '已有记忆会进入完整请求预算');
    assert.equal(loaded.claim(), null, '新增内容量不变时，触发结论不得因记忆池而改变');
  } finally {
    removeRoot(root);
  }
});

test('A07-B08 合法空提取结果正常结案，不得反复调用模型', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, Array.from({ length: DEFAULT_EXTRACT_CONFIG.batchMinEvents }, (_, i) => `短消息 ${i}`));
    const model = new ScriptedModelClient([EMPTY_OUT]);
    const sched = new ExtractionScheduler(core.db, core.store, model, DEFAULT_EXTRACT_CONFIG);
    const out = await sched.runNext();
    assert.notEqual(out, null);
    assert.equal(out!.state, 'done', '合法空结果必须正常结案');
    assert.equal(model.calls.length, 1, '只允许一次模型调用');
    assert.equal(await sched.runNext(), null, '结案后不得再次为同一批事件调用模型');
  } finally {
    removeRoot(root);
  }
});

test('A07-B09 请求次数、已知费用计量与预算上限仍然正确', async () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, Array.from({ length: DEFAULT_EXTRACT_CONFIG.batchMinEvents * 2 }, (_, i) => `短消息 ${i}`));
    const cfg: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, budgetMaxRequests: 1, maxEventsPerRun: 8 };
    const model = new ScriptedModelClient((_input, i) => ({
      text: EMPTY_OUT,
      usage: i === 0 ? { inputTokens: 123, outputTokens: 45 } : { inputTokens: 10, outputTokens: 5 },
    }));
    const sched = new ExtractionScheduler(core.db, core.store, model, cfg);
    const first = await sched.runNext();
    assert.equal(first!.state, 'done');
    const usage = sched.budgetUsage();
    assert.equal(usage.requests, 1, '请求次数必须计量');
    assert.equal(usage.inputTokens, 123, '已知输入计量必须保留');
    assert.equal(usage.outputTokens, 45, '已知输出计量必须保留');
    // 超出每日请求上限：既不领取也不发包（§5.2 预算暂停），不产生新的运行记录
    const second = await sched.runNext();
    assert.equal(second, null, '超出每日请求上限必须暂停，不得领取新运行');
    assert.equal(sched.workerState(), 'paused_budget', '运行态必须如实反映预算暂停');
    assert.equal(model.calls.length, 1, '预算暂停不得调用模型');
    const runs = core.db.all<{ n: number }>("SELECT COUNT(*) n FROM extraction_runs WHERE state='running'");
    assert.equal(runs[0]?.n, 0, '预算暂停不得留下在途运行');
  } finally {
    removeRoot(root);
  }
});
