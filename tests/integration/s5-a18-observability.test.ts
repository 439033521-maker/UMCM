import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../../src/core/extract';
import { Logger, sanitizeFields } from '../../src/runtime/logger';
import { isExtractConfigValueInRange } from '../../src/runtime/config-bounds';
import type { ModelClient, ModelResponse } from '../../src/runtime/model';
import type { ExtractionInput } from '../../src/contracts/extract';

const SRC = 's5-a18';
const CONV = 'c1';
const CFG: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0 };

function seed(root: string) {
  const core = openCore(root);
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'k1', text: '今天把可观测性补齐' })])));
  return core;
}

test('A18-01 模型输出无效但已有真实用量时，必须保留已知计量而不是全部结算为 unknown', async () => {
  const root = tempRoot();
  const core = seed(root);
  try {
    const model: ModelClient = {
      name: 'fake',
      maxOutputTokens: 1000,
      async complete(_input: ExtractionInput): Promise<ModelResponse> {
        return { text: '这不是 JSON', provider: 'fake', model: 'fake-1', usage: { inputTokens: 321, outputTokens: 45 } };
      },
    };
    const sched = new ExtractionScheduler(core.db, core.store, model, CFG);
    const out = await sched.runNext({ force: true });
    assert.notEqual(out?.state, 'done', '无效输出不得被当作成功');
    assert.equal(out?.reason, 'invalid_output');
    const row = core.db.get<{ status: string; total_in: number | null; out_tokens: number | null }>(
      "SELECT status, total_in, out_tokens FROM usage WHERE category='extraction' ORDER BY id DESC LIMIT 1",
    );
    assert.equal(row?.status, 'final', '计量已知时不得结算为 unknown');
    assert.equal(row?.total_in, 321);
    assert.equal(row?.out_tokens, 45);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('A18-02 日志按文件创建时间轮转：持续追加刷新 mtime 也不得让超期文件逃过轮转', () => {
  const root = tempRoot('umcm-s5-a18-log-');
  try {
    const logsDir = join(root, 'logs');
    mkdirSync(logsDir, { recursive: true });
    const file = join(logsDir, 'umcm.log');
    const created = Date.now() - 10 * 24 * 3600 * 1000;
    writeFileSync(file, '{"ts":"old"}\n');
    writeFileSync(`${file}.created`, String(created));
    // 模拟「持续追加」：把 mtime 刷新到现在；按 mtime 判定将永不轮转
    const now = new Date();
    utimesSync(file, now, now);

    const logger = new Logger(logsDir, { maxBytes: 10 * 1024 * 1024, maxAgeMs: 7 * 24 * 3600 * 1000, keep: 3 });
    logger.log('info', 'events_ingested', { batchEvents: 1 });
    assert.equal(existsSync(`${file}.1`), true, '超过创建时间上限必须轮转');

    // 新建的文件在未超期前不因追加而轮转
    const fresh = new Logger(logsDir, { maxBytes: 10 * 1024 * 1024, maxAgeMs: 7 * 24 * 3600 * 1000, keep: 3 });
    fresh.log('info', 'events_ingested', { batchEvents: 2 });
    assert.equal(existsSync(`${file}.2`), false, '未超期不得因追加轮转');
  } finally {
    removeRoot(root);
  }
});

test('A18-03 自由文本字段不得承载任意正文', () => {
  const sanitized = sanitizeFields({
    detail: '解析失败：用户说「我的生日是 3 月 4 日」',
    reason: 'quote_mismatch',
    errorMessage: 'SQLITE_ERROR: near "SELECT * FROM memories WHERE text=..."',
    latencyMs: 5,
  });
  assert.equal(sanitized.detail, 'redacted', '含用户正文的 detail 必须收敛');
  assert.equal(sanitized.reason, 'quote_mismatch', '短 ASCII 诊断记号仍可保留');
  assert.equal(sanitized.errorMessage, 'redacted');
  assert.equal(sanitized.latencyMs, 5);
});

test('A18-04 提取配置越界值不生效', () => {
  assert.equal(isExtractConfigValueInRange('maxEventsPerRun', 32), true);
  assert.equal(isExtractConfigValueInRange('maxEventsPerRun', -5), false);
  assert.equal(isExtractConfigValueInRange('maxEventsPerRun', 1e9), false);
  assert.equal(isExtractConfigValueInRange('requestTimeoutMs', 100), false);
  assert.equal(isExtractConfigValueInRange('requestTimeoutMs', 60000), true);
  assert.equal(isExtractConfigValueInRange('idleMs', Number.NaN), false);
});
