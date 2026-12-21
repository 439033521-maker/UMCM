/** HF29 S1/S3/S4：统一决策表、任务停止、归纳复用、明确控制正文（文案同源）。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import { CAPABILITY_ROUTING, LOADER_CATALOG_LABELS, MEMORY_SKILL_SHORT_GUIDANCE } from '../lib/skill-guidance.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const skillDir = join(ROOT, 'skill', 'umcm-memory-management');
const skill = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
const ref = (n) => readFileSync(join(skillDir, 'references', n), 'utf8');

test('HF29 S1 三步决策表：综合补查、hasMore/coverage、consider_consolidation 必走 path、prepare 一次', () => {
  for (const phrase of [
    '统一决策表（三步', '① 证据是否充分', '② 是否维护', '③ 最短合法动作',
    '单例只证明该例', '互补检索', '反例/替代类别', '不只围绕首命中值过滤同答案',
    'hasMore=false', 'coverage=partial', 'consider_consolidation',
    '不因已能回答、未说记住、工具隐藏跳过', 'prepare 一次加载实际缺项',
    '不为凑三条归纳',
  ]) assert.ok(skill.includes(phrase), `SKILL 缺 ${phrase}`);
  // 短指导同源三步
  for (const text of Object.values(MEMORY_SKILL_SHORT_GUIDANCE)) {
    assert.match(text, /三步/);
    assert.match(text, /prepare 先一次加载缺项/);
  }
  const consolidate = CAPABILITY_ROUTING.find((r) => r.id === 'consolidate');
  assert.match(consolidate.text, /consider_consolidation/);
  assert.match(consolidate.text, /不因已能回答跳过/);
  // references 只展开调用、不另设门槛
  assert.match(ref('retrieval-policy.md'), /不另设门槛/);
  assert.match(ref('consolidation-policy.md'), /不在此另设门槛/);
  assert.match(ref('retrieval-policy.md'), /hasMore=false/);
});

test('HF29 S3 任务停止与归纳复用：Skill/loader 标签/工具描述同源', () => {
  assert.match(LOADER_CATALOG_LABELS['task.list'], /充分即答，不逐项详情/);
  assert.match(LOADER_CATALOG_LABELS['task.get'], /列表缺项\/冲突\/更新前核验/);
  for (const phrase of [
    '返回充分即停止回答，不逐项 `task_get`', '不先空查 context_lookup',
    '已足不重复 `memory_detail` 逐项读', '旧 dependency.revision 只作审计',
    '旧归纳 currentMemoryId 不作现行证据', '独立只读取证可并行，submit 等证据',
    'evidence.targets 为逐目标清单',
  ]) assert.ok((skill + ref('consolidation-policy.md') + ref('maintenance-policy.md') + ref('retrieval-policy.md')).includes(phrase), phrase);
  const tools = buildTools({
    config: resolveConfig({ collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: true }),
    client: { call: async () => ({}) },
    collector: { sessions: new Map(), status: () => ({}), flush: async () => {}, turnHuman: () => null, currentTurnKey: () => null },
    state: { sourceId: 's', registered: true, coreIdentity: {}, data: { conversations: {} }, summary: () => ({}), latestHumanEventId: () => null, syncStateValid: () => true },
    logger: { info() {}, warn() {}, error() {} }, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.match(byName.task_list.description, /返回充分即答，不逐项 task_get/);
  assert.match(byName.task_get.description, /列表已充分不逐项读/);
  assert.match(byName.memory_observation.description, /entityId=null 表示无实体、submit 省略/);
});

test('HF29 S4 明确控制正文构造：create/revise/回执纠正一次，授权准入不变', () => {
  const all = skill + ref('write-policy.md');
  for (const phrase of [
    'create(text) 用当轮授权可直接证明的最终事实', '不自由摘要、改时间格式、附加未授权声明',
    'revise(text) 用更正后完整事实', '不是旧值而是新值',
    '回执给确切授权值时同目标按值纠正一次', '不换工具/subjectKey 绕过', '不自动改写',
  ]) assert.ok(all.includes(phrase), phrase);
  const route = CAPABILITY_ROUTING.find((r) => r.id === 'explicit_control');
  assert.match(route.text, /create 用可证明最终事实、revise 用更正后完整事实/);
  // 字节预算：Skill+references 不明显膨胀（HF28 合计 34894）
  const total = Buffer.byteLength(skill, 'utf8')
    + ['retrieval-policy.md', 'write-policy.md', 'correction-policy.md', 'consolidation-policy.md', 'evidence-policy.md', 'maintenance-policy.md', 'examples.md']
      .reduce((n, f) => n + Buffer.byteLength(ref(f), 'utf8'), 0);
  assert.ok(total < 34894 * 1.08, `Skill+refs ${total} 膨胀超 8%`);
});
