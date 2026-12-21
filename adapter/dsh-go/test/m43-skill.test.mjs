import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools, BASELINE_TOOL_DESCRIPTIONS } from '../lib/tools.js';
import { MEMORY_SKILL_SHORT_GUIDANCE } from '../lib/skill-guidance.js';
import { resolveConfig } from '../lib/config.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL = join(HERE, '..', 'skill', 'umcm-memory-management');
const EXEC = { callId: 'm43-1', agent: { session: { id: 'sess1' } } };

function harness(cfg = {}) {
  const calls = [];
  const deps = {
    config: resolveConfig(cfg),
    client: { call: async (m, p, o = {}) => { calls.push({ m, p, body: o.body }); return { items: [], planId: 'p1' }; }, health: async () => null, status: () => ({}) },
    collector: { status: () => ({}), flush: async () => {}, sessions: new Map(), currentTurnKey: () => 't1', turnHuman: () => null },
    state: { sourceId: 's', registered: false, coreIdentity: { dbId: 'db', restoreEpoch: 'e' }, summary: () => ({}) },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  };
  return { calls, tools: buildTools(deps) };
}

test('M43-T01 Skill 文件/manifest/references 完整且无实验残留', () => {
  const manifest = JSON.parse(readFileSync(join(SKILL, 'manifest.json'), 'utf8'));
  assert.equal(manifest.name, 'umcm-memory-management');
  assert.equal(manifest.version, '2.3.0-s5-m4.4-realbehavior-rework3-hotfix29');
  for (const ref of manifest.references) assert.ok(existsSync(join(SKILL, ref)), ref);
  const all = ['SKILL.md', ...manifest.references].map((f) => readFileSync(join(SKILL, f), 'utf8')).join('\n');
  for (const bad of ['memory_search_exp', 'memory_get_exp', 'memory_evidence_exp', 'memory_maintenance_exp', 'm40_test_control', '18766', '实验库']) {
    assert.ok(!all.includes(bad), `实验残留 ${bad}`);
  }
  for (const tool of manifest.tools) assert.ok(all.includes(tool), `SKILL 未提正式工具 ${tool}`);
});

test('M43-T02/T03 五层分离：工具指导可见，原生加载未声称', () => {
  const skill = readFileSync(join(SKILL, 'SKILL.md'), 'utf8');
  assert.match(skill, /不是系统提示注入/);
  assert.match(skill, /不保证每轮自动加载/);
  // F01 新默认：省略 memorySkillEnabled=false，描述为 Rework7 基线逐字节，
  // 不得出现增强短指导；显式 true 才切换为增强描述（断言不删不弱化）。
  const { tools: defaultTools } = harness();
  const defaultCtx = defaultTools.find((t) => t.name === 'context_lookup');
  const defaultSearch = defaultTools.find((t) => t.name === 'memory_search');
  assert.equal(defaultCtx.description, BASELINE_TOOL_DESCRIPTIONS.contextLookup);
  assert.equal(defaultSearch.description, BASELINE_TOOL_DESCRIPTIONS.memorySearch);
  assert.doesNotMatch(defaultCtx.description, /独立判断/);
  const { tools } = harness({ memorySkillEnabled: true });
  const ctx = tools.find((t) => t.name === 'context_lookup');
  const search = tools.find((t) => t.name === 'memory_search');
  assert.equal(ctx.description, MEMORY_SKILL_SHORT_GUIDANCE.contextLookup);
  assert.equal(search.description, MEMORY_SKILL_SHORT_GUIDANCE.memorySearch);
  assert.match(ctx.description, /独立判断/);
  assert.match(ctx.description, /普通闲聊\/通用任务\/上下文充分时不查/);
  assert.match(ctx.description, /召回不等于写入/);
  assert.ok(ctx.description.length < 260, '常驻指导保持短');
});

test('M43-T06/T07/T21 默认开关：无协作/Observation 工具，基础工具可用不协商', async () => {
  const { tools, calls } = harness();
  const names = tools.map((t) => t.name);
  for (const n of ['context_lookup', 'memory_search', 'history_search', 'history_read', 'memory_update', 'task_list', 'project_list', 'umcm_status']) assert.ok(names.includes(n), n);
  for (const n of ['memory_manage', 'memory_evidence', 'memory_detail', 'memory_observation']) assert.ok(!names.includes(n), `默认应关闭 ${n}`);
  const out = await tools.find((t) => t.name === 'memory_search').execute({ query: '咖啡' }, EXEC);
  assert.equal(out.ok, true);
  assert.deepEqual(calls.map((c) => `${c.m} ${c.p}`), ['POST /v1/memory/search']);
});

test('M43-T21 开启协作+Observation 后正式工具齐全', () => {
  const { tools } = harness({ collaborativeEnabled: true, observationEnabled: true });
  const names = tools.map((t) => t.name);
  for (const n of ['memory_manage', 'memory_evidence', 'memory_detail', 'memory_observation']) assert.ok(names.includes(n), n);
  const obs = tools.find((t) => t.name === 'memory_observation');
  assert.match(JSON.stringify(obs.parameters), /requiredAspects/);
  assert.match(JSON.stringify(obs.parameters), /qualifierKey/);
});

test('M43-T24 策略长度预算（估算，真实 tokenizer 不可用）', () => {
  const skill = readFileSync(join(SKILL, 'SKILL.md'), 'utf8');
  const resident = skill.split('## 统一决策表')[0];
  // 粗估：CJK 约 1 token/字，其余约 1 token/4 字符；仅作预算量级证据
  const est = (s) => [...s].reduce((a, c) => a + (c.codePointAt(0) > 0x2e7f ? 1 : 0.25), 0);
  assert.ok(est(resident) < 900, `常驻段估算 ${est(resident)}`);
  assert.ok(est(skill) < 3200, `主 Skill 估算 ${est(skill)}`);
});
