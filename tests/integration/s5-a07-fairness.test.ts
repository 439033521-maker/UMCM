import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../../src/core/extract';
import { ScriptedModelClient } from '../../src/runtime/model';

/**
 * A07：提取请求基线挤满预算造成长期停摆与会话间调度公平。
 * 仅调度层（预算与调度属 Core 职责），不涉及任何语义判断；模拟模型，未调用真实付费模型。
 */

const SRC = 's5-a07';

function seedConv(core: Core, conv: string, n: number, prefix: string): void {
  ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        SRC,
        conv,
        Array.from({ length: n }, (_, i) => envelope(SRC, conv, { eventKey: `${prefix}-${i}`, text: `${prefix} 第 ${i} 条真人消息` })),
      ),
    ),
  );
}

// 触发条件：必须攒够 5 条才触发；关闭 idle 与 token 触发，确保只有「条数达标」才可领取。
const CFG: ExtractConfig = {
  ...DEFAULT_EXTRACT_CONFIG,
  batchMinEvents: 5,
  maxEventsPerRun: 5,
  idleMs: 10_000_000,
  batchMinTokens: 10_000_000,
  maxAutoRetries: 2,
};

function convOf(core: Core, runId: string): string {
  const r = core.db.get<{ conversation_id: string }>('SELECT conversation_id FROM extraction_runs WHERE id=?', runId);
  return r?.conversation_id ?? '';
}

test('A07-01 未达触发条件的会话不得阻塞已就绪的会话（修复前 claim 恒为 null）', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
    seedConv(core, 'convA', 1, 'a'); // 排最前但只有 1 条，未达触发条件
    seedConv(core, 'convB', 5, 'b'); // 已达触发条件
    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const claimed = sched.claim();
    assert.notEqual(claimed, null, '已就绪的会话必须能被领取，不得被未就绪会话阻塞');
    assert.equal(convOf(core, claimed!.runId), 'convB', '必须领取到已就绪的会话 B');
  } finally {
    removeRoot(root);
  }
});

test('A07-02 会话间调度公平：连续领取必须轮转，不得长期独占同一会话', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
    seedConv(core, 'convA', 20, 'a');
    seedConv(core, 'convB', 20, 'b');
    const model = new ScriptedModelClient(['{"version":1,"memories":[],"tasks":[]}']);
    // 推进时钟：让「最近被领取」的先后可判定（真实运行用 Date.now()）。
    let t = Date.now();
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG, () => (t += 10));
    const seq: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const c = sched.claim();
      assert.notEqual(c, null, `第 ${i + 1} 次领取不应为空`);
      seq.push(convOf(core, c!.runId));
    }
    assert.deepEqual(seq, ['convA', 'convB', 'convA', 'convB'], '两个会话必须交替领取，不得独占');
  } finally {
    removeRoot(root);
  }
});
