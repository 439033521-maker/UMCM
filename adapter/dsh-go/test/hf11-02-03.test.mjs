/**
 * HF11-02/03 定向测试：Skill 统一决策、observation action 单一合同、
 * 统一拒绝格式、描述标注、回执投影去重保真。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OBSERVATION_ACTIONS, OBSERVATION_ALL_FIELDS, OBSERVATION_ACTION_FIELDS,
  memoryObservationParameters, validateObservationShape, validateManageOperations,
  validateFactClaim, factClaimSchema, observationAllowedActions,
} from '../lib/tool-contract.js';
import { buildTools, projectStructuredData } from '../lib/tools.js';
import { buildOrCheck } from '../scripts/build-skill-guidance.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const APP = join(ROOT, '..', '..');
const validSubmit = () => ({
  action: 'submit', scope: 'global', scopeId: '*', topicKey: 't', facetKey: 'f',
  text: '有界归纳',
  sources: [
    { memoryId: 'm1', revision: 1, role: 'support' },
    { memoryId: 'm2', revision: 1, role: 'support' },
  ],
  evidenceRefs: [{ eventId: 1, quote: '原文', role: 'direct' }],
});

test('HF11-03 action 表与 schema 一致：字段集/anyOf required/标注', () => {
  const params = memoryObservationParameters();
  assert.deepEqual(Object.keys(params.properties).sort(), [...OBSERVATION_ALL_FIELDS].sort());
  for (const action of OBSERVATION_ACTIONS) {
    const branch = params.anyOf.find((b) => b.properties.action.const === action);
    assert.ok(branch, action);
    assert.deepEqual(branch.required, ['action', ...OBSERVATION_ACTION_FIELDS[action].required], action);
    const t = OBSERVATION_ACTION_FIELDS[action];
    const all = [...t.required, ...t.optional, ...t.forbidden, ...t.ignoredLegacy];
    assert.deepEqual(all.sort(), OBSERVATION_ALL_FIELDS.filter((f) => f !== 'action').sort(), action);
  }
  assert.match(params.properties.associations.description, /candidates 专有/);
  assert.match(params.properties.focusMemoryId.description, /candidates 专有/);
  assert.match(params.properties.mode.description, /maintenance 专有/);
  assert.match(params.properties.sources.description, /submit/);
  assert.deepEqual(observationAllowedActions('associations'), ['candidates']);
  assert.deepEqual(observationAllowedActions('mode'), ['maintenance']);
  assert.deepEqual(observationAllowedActions('nope'), []);
});

test('HF11-03 各 action 合法最小形状通过，旧正例不拒绝', () => {
  assert.equal(validateObservationShape({ action: 'candidates', scope: 'global', scopeId: '*', associations: [{ memoryId: 'm1' }], focusMemoryId: 'm1' }), null);
  assert.equal(validateObservationShape({ action: 'detail', identityId: 'i1', limit: 5, offset: 0, viewId: 'v1' }), null);
  assert.equal(validateObservationShape(validSubmit()), null);
  assert.equal(validateObservationShape({ ...validSubmit(), identityId: 'i1', reverify: true, expectedGeneration: 2 }), null);
  assert.equal(validateObservationShape({ action: 'maintenance', mode: 'status' }), null);
  assert.equal(validateObservationShape({ action: 'maintenance', mode: 'foreground', scope: 'global', scopeId: '*', limit: 5 }), null);
  assert.equal(validateObservationShape({ action: 'maintenance', mode: 'rescan', scope: 'global', scopeId: '*' }), null);
  // 读 action 已知多余字段保持既有忽略语义（兼容，不新增拒绝）
  assert.equal(validateObservationShape({ action: 'detail', identityId: 'i1', scope: 'global', scopeId: '*' }), null);
  assert.equal(validateObservationShape({ action: 'candidates', scope: 'global', scopeId: '*', identityId: 'i1' }), null);
});

test('HF11-03 跨 action/未知/必填拒绝统一 field/action/allowedActions/nextStep', () => {
  // F02：candidates associations 混入 submit
  const f02 = validateObservationShape({ ...validSubmit(), associations: [{ memoryId: 'm1' }] });
  assert.equal(f02.field, 'associations');
  assert.deepEqual(f02.context, { field: 'associations', action: 'submit', allowedActions: ['candidates'] });
  assert.match(f02.nextStep, /删除 associations.*sources\/evidenceRefs/);
  for (const [args, field, allowed] of [
    [{ ...validSubmit(), focusMemoryId: 'm1' }, 'focusMemoryId', ['candidates']],
    [{ ...validSubmit(), limit: 5 }, 'limit', ['candidates', 'detail', 'maintenance']],
    [{ ...validSubmit(), mode: 'status' }, 'mode', ['maintenance']],
    [{ action: 'candidates', scope: 'global', scopeId: '*', mode: 'foreground' }, 'mode', ['maintenance']],
    [{ action: 'detail', identityId: 'i1', mode: 'status' }, 'mode', ['maintenance']],
    [{ action: 'maintenance', mode: 'foreground', text: 'x' }, 'text', ['submit']],
    [{ action: 'maintenance', mode: 'foreground', identityId: 'i1' }, 'identityId', ['detail', 'submit']],
    [{ action: 'candidates', scopeId: '*' }, 'scope', ['candidates', 'submit', 'maintenance']],
    [{ action: 'detail' }, 'identityId', ['detail', 'submit']],
    [{ action: 'maintenance', mode: 'rescan' }, 'scope', ['candidates', 'submit', 'maintenance']],
    [{ action: 'maintenance', mode: 'bogus' }, 'mode', ['maintenance']],
    [{ ...validSubmit(), bogusField: 1 }, 'bogusField', []],
  ]) {
    const bad = validateObservationShape(args);
    assert.ok(bad !== null, JSON.stringify(args));
    assert.equal(bad.field, field, JSON.stringify(args));
    assert.equal(bad.context.action, args.action);
    assert.deepEqual(bad.context.allowedActions, allowed, field);
    assert.ok(typeof bad.nextStep === 'string' && bad.nextStep.length > 0, field);
  }
});

test('HF11-03 manage 拒绝带 nextStep；fact claim temporal 语义且仍可选', () => {
  const bad = validateManageOperations('b1', [{ opId: 'o1', action: 'create', scope: 'global', scopeId: '*', reason: 'r' }]);
  assert.ok(bad !== null && typeof bad.nextStep === 'string');
  assert.equal(validateFactClaim(null), null);
  assert.equal(validateFactClaim(undefined), null);
  assert.match(factClaimSchema().properties.temporal.description, /historical=已结束/);
  assert.match(factClaimSchema().properties.temporal.description, /temporary=当前临时/);
});

test('HF11-02 Skill 统一决策：七 refs/loader/temporal/无 A-B/短指导一致', () => {
  const skillDir = join(ROOT, 'skill', 'umcm-memory-management');
  const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
  const manifest = JSON.parse(readFileSync(join(skillDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.references.length, 7);
  for (const ref of manifest.references) assert.ok(skill.includes(ref), ref);
  assert.ok(!skill.includes('A baseline'), '删除 A/B 实验说明');
  assert.match(skill, /umcm_tools/);
  assert.match(skill, /temporal=historical/);
  assert.match(skill, /temporal=temporary|当前临时用 `temporary`/);
  assert.match(skill, /单次行为不升长期习惯/);
  assert.match(skill, /原七授权短语/);
  const est = (s) => [...s].reduce((a, c) => a + (c.codePointAt(0) > 0x2e7f ? 1 : 0.25), 0);
  assert.ok(est(skill) < 2900, `主文件估算 ${Math.round(est(skill))}（HF14 路由表唯一来源增量）`);
  const { changed } = buildOrCheck({
    skillPath: join(skillDir, 'SKILL.md'),
    outPath: join(ROOT, 'lib', 'skill-guidance.js'),
    check: true,
  });
  assert.equal(changed, false);
  // Core hint 文案：条件满足按路径维护、不满足正常结束（仅文案）
  const core = readFileSync(join(APP, 'src', 'core', 'observation.ts'), 'utf8');
  assert.match(core, /条件不满足则正常结束，不机械强制/);
  assert.match(core, /nextStep: 'assess_consolidation_value'/);
});

test('HF11-03 回执投影：错误去重复包装，review/deferred/partial 保真', () => {
  const err = projectStructuredData({
    code: 'invalid_input', field: 'associations',
    error: {
      type: 'invalid_input', code: 'invalid_input', reason: 'submit 不接受字段 associations',
      nextStep: '删除 associations 后重提', retryable: false, terminal: false,
      context: { field: 'associations', action: 'submit', allowedActions: ['candidates'] },
    },
  }, 'submit 不接受字段 associations');
  assert.equal(err.code, 'invalid_input', '顶层 code 按 HF7 保真合同保留');
  assert.equal(err.field, 'associations', 'legacy field 按保真合同保留');
  assert.equal(err.error.code, 'invalid_input');
  assert.deepEqual(err.error.context.allowedActions, ['candidates']);
  const review = projectStructuredData({ result: {
    batchId: 'b1', committed: false, totalResults: 1, returnedResults: 1, offset: 0, hasMore: false, nextOffset: null,
    results: [{ opId: 'o1', action: 'create', outcome: 'review', nextStep: 'correct_or_supersede_target', relatedMemoryId: 'm9', relatedRevision: 3 }],
  } }, '');
  assert.equal(review.result.results[0].relatedMemoryId, 'm9');
  assert.equal(review.result.committed, false);
  const deferred = projectStructuredData({ result: { outcome: 'deferred', reason: 'evidence_not_ingested', committed: false, nextStep: 'retry_after_ingest' } }, '');
  assert.deepEqual(deferred.result, { outcome: 'deferred', reason: 'evidence_not_ingested', committed: false, nextStep: 'retry_after_ingest' });
  const partial = projectStructuredData({ result: { coverage: 'partial', nextCursor: 'c1', items: [{ memoryId: 'm1', text: '正文', revision: 2, sources: [{ eventId: 7, revision: 2, role: 'direct' }] }] } }, '');
  assert.equal(partial.result.coverage, 'partial');
  assert.equal(partial.result.hasMore, true);
  assert.equal(partial.result.items[0].sources[0].eventId, 7);
});

test('HF11-03 15 definitions 存在且 observation 描述标注 action', () => {
  const tools = buildTools({
    config: { toolNamePrefix: '', toolTimeoutMs: 1000, toolRenderMaxChars: 4000, collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: true },
    client: { call: async () => { throw new Error('measure-only'); } },
    collector: {}, state: {}, logger: { info() {}, warn() {} }, evidence: null,
  });
  assert.equal(tools.length, 15);
  const obs = tools.find((t) => t.name === 'memory_observation');
  assert.match(obs.description, /associations\/focusMemoryId 仅 candidates/);
  assert.ok(Array.isArray(obs.parameters.anyOf));
});
