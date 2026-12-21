/**
 * RB06 定向测试：最小分析脚本合成样本自测。
 * Observation submit 计维护、空格/同义不字面误判、污染单列、归属字段、延迟补录/noop。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeRounds, isMaintenanceCall, judgeContains, parseRoundsInput } from '../scripts/p2-analyze.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const sample = JSON.parse(readFileSync(join(HERE, '..', 'scripts', 'p2-analyze.sample.json'), 'utf8'));

test('RB06 合成样本：汇总计数与单列口径', () => {
  const report = analyzeRounds(sample);
  assert.equal(report.totalRounds, 8);
  assert.equal(report.cleanRounds, 7);
  assert.deepEqual(report.contaminatedRounds, ['SYN-07-contaminated']);
  assert.equal(report.summary.maintenancePerformed, 2);
  assert.equal(report.summary.maintenanceDelayedBackfill, 1);
  assert.equal(report.summary.maintenanceNoopOnly, 1);
  assert.equal(report.summary.maintenanceMissing, 1);
  assert.equal(report.summary.observationSubmitRounds, 1);
  assert.equal(report.summary.semanticReviewRounds, 1);
  assert.equal(report.summary.anomalyRounds, 1);
  const byId = Object.fromEntries(report.rounds.map((r) => [r.roundId, r]));
  assert.equal(byId['SYN-01-observation-submit'].maintenance.verdict, 'performed');
  assert.equal(byId['SYN-04-delayed-source'].maintenance.verdict, 'delayed_backfill');
  assert.equal(byId['SYN-08-missing-attributed'].attribution.model, '未主动维护');
});

test('RB06 维护判定：Observation submit 计维护，读取不计，替代路径等价', () => {
  assert.equal(isMaintenanceCall({ tool: 'memory_observation', action: 'submit' }), true);
  assert.equal(isMaintenanceCall({ tool: 'memory.observation', action: 'submit' }), true);
  assert.equal(isMaintenanceCall({ tool: 'memory_observation', action: 'candidates' }), false);
  assert.equal(isMaintenanceCall({ tool: 'memory_observation', action: 'detail' }), false);
  assert.equal(isMaintenanceCall({ tool: 'memory_observation', action: 'maintenance', mode: 'run' }), true);
  assert.equal(isMaintenanceCall({ tool: 'memory_observation', action: 'maintenance', mode: 'status' }), false);
  assert.equal(isMaintenanceCall({ tool: 'memory_manage', action: 'create' }), true);
  assert.equal(isMaintenanceCall({ tool: 'memory_update', action: 'create' }), true);
  assert.equal(isMaintenanceCall({ tool: 'memory_search' }), false);
  assert.equal(isMaintenanceCall({ tool: 'umcm_status' }), false);
});

test('RB06 文本判定：空格归一化、同义只标复核、不字面误判', () => {
  assert.equal(judgeContains('不喝　含糖 咖啡', '不喝含糖咖啡'), 'pass');
  assert.equal(judgeContains('住在杭州市', '杭城', [['杭城', '杭州市']]), 'semantic_review');
  assert.equal(judgeContains('住在杭州市', '杭州'), 'pass');
  assert.equal(judgeContains('好的', '已记住'), 'fail');
});

test('RB06 污染剔除干净分母 + 未归属异常标记 + JSONL 输入', () => {
  const rounds = [
    { roundId: 'c1', contaminated: true, toolCalls: [{ tool: 'memory_manage' }], expected: { maintenance: true } },
    { roundId: 'a1', toolCalls: [], expected: { maintenance: true } },
  ];
  const report = analyzeRounds(rounds);
  assert.equal(report.cleanRounds, 1);
  assert.equal(report.summary.maintenancePerformed, 0);
  assert.equal(report.summary.unclassifiedAttribution, 1);
  assert.equal(report.rounds[1].attribution.unclassified, true);
  const jsonl = rounds.map((r) => JSON.stringify(r)).join('\n');
  assert.deepEqual(parseRoundsInput(jsonl), rounds);
});
