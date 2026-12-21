// S5-M1.1 R05：验证同一数据、同一 nowMs 下，提取前检索与实际模型输入可重复。
// 只调用真实 ExtractionScheduler.buildRequest；不调用模型，不生成或回填评测标签。
import { createHash } from 'node:crypto';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as helpers from '../../dist/tests/helpers.js';
import { ingestBatch } from '../../dist/src/core/ingest.js';
import { parseBatch } from '../../dist/src/contracts/events.js';
import { applyMemoryUpdate } from '../../dist/src/core/memory.js';
import { parseMemoryUpdateRequest } from '../../dist/src/contracts/memory.js';
import { applyTaskWrite } from '../../dist/src/core/task.js';
import { parseTaskWriteRequest } from '../../dist/src/contracts/task.js';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG } from '../../dist/src/core/extract.js';

const here = dirname(fileURLToPath(import.meta.url));
const out = resolve(here, '../../tests/evidence/s5m11/r05-extraction-determinism.json');
const SRC = 's5m11-r05';
const CONV = 'r05';
const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const RUNS = 20;
const root = helpers.tempRoot('umcm-s5m11-r05-');
const core = helpers.openCore(root);
try {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const receipt = ingestBatch(core.db, core.store, parseBatch(helpers.batch(SRC, CONV, [
    helpers.envelope(SRC, CONV, { eventKey: 'incident', text: '事故编号 A-17，设备故障已处理，负责人是张三', actor: 'human', occurredAtMs: NOW - 60_000 }),
    helpers.envelope(SRC, CONV, { eventKey: 'followup', text: '请继续跟进 A-17 的设备恢复情况', actor: 'human', occurredAtMs: NOW - 30_000 }),
  ])));
  const eventIds = receipt.committed.map((item) => item.eventId);
  const event = core.db.get('SELECT id, text FROM events WHERE id=?', eventIds[0]);
  applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: 'r05-memory', sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey: 'incident-a17', kind: 'fact', text: '事故编号 A-17，设备故障已处理，负责人是张三',
    evidenceRefs: [{ eventId: event.id, quote: event.text, role: 'direct' }], userAuthorized: true,
  }), { owner: true, nowMs: NOW - 20_000 });
  applyTaskWrite(core.db, core.store, parseTaskWriteRequest({
    operationId: 'r05-task', sourceId: SRC, action: 'create',
    patch: { title: '跟进 A-17', goal: '确认设备恢复并关闭事故', pending: { nextStep: '检查设备状态' } },
    evidenceRefs: [{ eventId: event.id, fieldKey: 'goal' }], userAuthorized: true,
  }), { owner: true, nowMs: NOW - 10_000 });

  const scheduler = new ExtractionScheduler(core.db, core.store, null, DEFAULT_EXTRACT_CONFIG, () => NOW);
  const snapshots = [];
  for (let i = 0; i < RUNS; i += 1) {
    const request = scheduler.buildRequest(SRC, CONV, eventIds);
    snapshots.push({
      input: request.input,
      evidenceEventIds: request.evidenceEventIds,
      coverageEventIds: request.coverageEventIds,
      sentText: [...request.sentText.entries()].sort((a, b) => a[0] - b[0]),
      inputTokens: request.inputTokens,
      retrieval: request.retrieval,
    });
  }
  const serialized = snapshots.map((item) => JSON.stringify(item));
  const unique = [...new Set(serialized)];
  const digest = createHash('sha256').update(serialized[0]).digest('hex');
  const first = snapshots[0];
  const report = {
    purpose: 'R05 提取前检索及实际模型输入确定性证据；真实 buildRequest，固定数据与 nowMs，无模型调用。',
    generatedAt: new Date().toISOString(),
    environment: { node: process.version, platform: process.platform, arch: process.arch },
    dataset: { sourceId: SRC, conversationId: CONV, eventIds, nowMs: NOW },
    runs: RUNS,
    uniqueSnapshots: unique.length,
    allEqual: unique.length === 1,
    snapshotSha256: digest,
    candidateMemoryIds: first.retrieval.candidateMemoryIds,
    selectedMemoryIds: first.retrieval.selectedMemoryIds,
    selectedTaskIds: first.retrieval.selectedTaskIds,
    inputTokens: first.inputTokens,
    coverageEventIds: first.coverageEventIds,
    evidenceEventIds: first.evidenceEventIds,
    diagnostics: first.retrieval.diagnostics,
    input: first.input,
  };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ out, runs: RUNS, uniqueSnapshots: unique.length, allEqual: report.allEqual, snapshotSha256: digest }, null, 2));
  if (!report.allEqual) process.exitCode = 1;
} finally {
  core.close();
  helpers.removeRoot(root);
}
