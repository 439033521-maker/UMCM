/**
 * HF14-04 归纳 detail/dependencies 当前投影（adapter 侧测试，Core 用 dist 真实模块）。
 * 旧 binding 与 currentRevision/currentStatus/eligibility 并存、批量无 N+1、
 * identity/entityId=null 合同、render 透传、Skill 通用范围规则。
 * 语义结论质量（长 T09/F02）仍须真实 Go 实机，本文件只验结构合同。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openCore, removeRoot, tempRoot, envelope, batch } from '../../../dist/tests/helpers.js';
import { ingestBatch } from '../../../dist/src/core/ingest.js';
import { parseBatch } from '../../../dist/src/contracts/events.js';
import { parseCollaborativeBatch } from '../../../dist/src/contracts/collaborative.js';
import { applyCollaborativeBatchSafe } from '../../../dist/src/core/collaborative.js';
import { submitObservation, observationDetail } from '../../../dist/src/core/observation.js';
import { renderStructuredResult } from '../lib/tools.js';

const SRC = 'hf14-src'; const CONV = 'c1';
const ON = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
function setup() {
  const root = tempRoot('hf14-04-'); const core = openCore(root);
  core.store.registerSource({
    sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {},
  });
  const texts = ['我每周跑步三次', '我饮食偏清淡少油', '我现在每周跑步四次'];
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV,
    texts.map((text, i) => envelope(SRC, CONV, {
      eventKey: `k${i}`, text, actor: 'human', occurredAtMs: 1000 + i * 1000,
    })))));
  const [e1, e2, e3] = r.committed.map((c) => c.eventId);
  const createFact = (batchId, subject, text, eventId, quote) => {
    const res = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(),
      operations: [{
        opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
        subjectKey: subject, text, reason: 'seed',
        evidenceRefs: [{ eventId, quote, role: 'direct' }],
      }],
    }), ON);
    assert.equal(res.results[0].outcome, 'applied', JSON.stringify(res));
    return res.results[0].memoryId;
  };
  const m1 = createFact('b1', 'exercise_habit', '用户每周跑步三次', e1, '我每周跑步三次');
  const m2 = createFact('b2', 'diet_habit', '用户饮食清淡少油', e2, '我饮食偏清淡少油');
  const sub = submitObservation(core.db, core.store, {
    scope: 'global', scopeId: '*', topicKey: 'health_habit', facetKey: 'exercise_diet',
    granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
    keywords: ['健康', '习惯'],
    sources: [
      { memoryId: m1, revision: 1, role: 'support', required: true },
      { memoryId: m2, revision: 1, role: 'support', required: true },
    ],
    evidenceRefs: [
      { eventId: e1, quote: '我每周跑步三次', role: 'direct' },
      { eventId: e2, quote: '我饮食偏清淡少油', role: 'direct' },
    ],
    reason: 'foreground_consolidation', restoreEpoch: core.store.restoreEpoch(),
  });
  assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
  return { root, core, e1, e2, e3, m1, m2, sub };
}

test('HF14-04 detail 旧 binding 与 current 并存 + identity/null 合同', () => {
  const { root, core, m1, sub } = setup();
  try {
    const detail = observationDetail(core.db, core.store, sub.identityId);
    assert.equal(detail.dependenciesTotal, 2);
    for (const d of detail.dependencies) {
      assert.equal(d.revision, 1, '旧 binding revision 保留');
      assert.equal(d.currentRevision, 1);
      assert.equal(d.currentStatus, 'active');
      assert.equal(d.eligibility, true);
      assert.equal(d.eligibilityReason, 'eligible');
    }
    assert.equal(detail.entityId, null);
    assert.deepEqual(detail.identityContract, {
      identityId: sub.identityId,
      targetMemoryId: detail.currentMemoryId,
      generation: detail.changeGeneration,
      entityId: null,
      reuse: 'identity_target_generation_and_entity_null_verbatim',
    });
    assert.equal(detail.support.independentSupport, detail.independentEvidence);
    assert.ok(m1);
  } finally { core.close(); removeRoot(root); }
});

test('HF14-04 来源修订后 currentRevision 直达新版, 旧 binding 不变', () => {
  const { root, core, e3, m1, sub } = setup();
  try {
    const r = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
      protocolVersion: 1, batchId: 'fix1', sourceId: SRC,
      restoreEpoch: core.store.restoreEpoch(),
      operations: [{
        opId: 'o1', action: 'correct', targetId: m1, expectedRevision: 1,
        scope: 'global', scopeId: '*', text: '用户现在每周跑步四次', reason: 'correction',
        evidenceRefs: [{ eventId: e3, quote: '我现在每周跑步四次', role: 'correction' }],
      }],
    }), ON);
    assert.equal(r.results[0].outcome, 'applied', JSON.stringify(r));
    const detail = observationDetail(core.db, core.store, sub.identityId);
    const dep = detail.dependencies.find((d) => d.memoryId === m1);
    assert.equal(dep.revision, 1, '旧 binding 仍为审计事实 revision=1');
    assert.equal(dep.currentRevision, 2, 'current 直达现行 revision=2, 无需 stale 试探');
    assert.equal(dep.currentStatus, 'active');
    assert.equal(dep.eligibility, true);
    assert.equal(detail.identityContract.identityId, sub.identityId);
    assert.equal(detail.identityContract.entityId, null);
  } finally { core.close(); removeRoot(root); }
});

test('HF14-04 eligibility 反例: 非 active 与 scope 不一致不跨 scope 补信息', () => {
  const { root, core, m2, sub } = setup();
  try {
    // 合成夹具: 直接改行状态模拟来源退役/被替代后的当前投影判定。
    core.db.run("UPDATE memories SET status='superseded' WHERE id=?", m2);
    let detail = observationDetail(core.db, core.store, sub.identityId);
    let dep = detail.dependencies.find((d) => d.memoryId === m2);
    assert.equal(dep.currentStatus, 'superseded');
    assert.equal(dep.eligibility, false);
    assert.equal(dep.eligibilityReason, 'not_active');
    assert.equal(dep.revision, 1, '旧 binding 不受当前状态影响');

    core.db.run("UPDATE memories SET status='active', scope='project', scope_id='p-other' WHERE id=?", m2);
    detail = observationDetail(core.db, core.store, sub.identityId);
    dep = detail.dependencies.find((d) => d.memoryId === m2);
    assert.equal(dep.currentRevision, null, '跨 scope 不补 current 信息');
    assert.equal(dep.currentStatus, null);
    assert.equal(dep.eligibility, false);
    assert.equal(dep.eligibilityReason, 'scope_mismatch');
  } finally { core.close(); removeRoot(root); }
});

test('HF14-04 批量投影无 N+1: detail 只发一次依赖批量查询', () => {
  const { root, core, sub } = setup();
  try {
    const origAll = core.db.all.bind(core.db);
    let batchQueries = 0;
    core.db.all = (sql, ...args) => {
      if (typeof sql === 'string' && sql.includes('FROM memories WHERE id IN')) batchQueries += 1;
      return origAll(sql, ...args);
    };
    try {
      const detail = observationDetail(core.db, core.store, sub.identityId,
        Date.now(), { offset: 0, limit: 1 });
      assert.equal(detail.dependencies.length, 1);
      assert.equal(detail.dependencies[0].currentRevision, 1);
    } finally { core.db.all = origAll; }
    assert.equal(batchQueries, 1, `依赖当前投影批量查询次数=${batchQueries}`);
  } finally { core.close(); removeRoot(root); }
});

test('HF14-04 render 透传 current 投影与 identityContract', () => {
  const { root, core, sub } = setup();
  try {
    const detail = observationDetail(core.db, core.store, sub.identityId);
    const rendered = renderStructuredResult(
      { action: 'detail' },
      { ok: true, status: 'ok', message: '', data: { result: detail } }, 4000);
    const text = rendered.map((x) => x.text).join('\n');
    assert.match(text, /"currentRevision":1/);
    assert.match(text, /"currentStatus":"active"/);
    assert.match(text, /"eligibility":true/);
    assert.match(text, /identityContract/);
    assert.match(text, /"entityId":null/);
  } finally { core.close(); removeRoot(root); }
});

test('HF14-04 Skill 通用范围规则进 references（无题目规则）', () => {
  const read = (rel) => readFileSync(
    fileURLToPath(new URL(`../skill/umcm-memory-management/${rel}`, import.meta.url)), 'utf8');
  const consolidation = read('references/consolidation-policy.md');
  assert.match(consolidation, /原归纳适用范围和当前证据覆盖范围/);
  assert.match(consolidation, /部分样本不能冒充全部事实/);
  assert.match(consolidation, /丢弃样本内已确定的结果/);
  assert.match(consolidation, /currentRevision/);
  assert.match(consolidation, /entityId=null/);
  assert.doesNotMatch(consolidation, /水彩|丙烯|林小岚/, '不得写入题目规则');
  const skill = read('SKILL.md');
  assert.match(skill, /样本内已确定的结果/);
  assert.doesNotMatch(skill, /水彩|丙烯|林小岚/);
});
