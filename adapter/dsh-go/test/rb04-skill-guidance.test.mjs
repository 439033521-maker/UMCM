/**
 * RB04 定向测试：Skill 执行效率/终止语义、短指导生成一致、references 7/7、长度预算。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOrCheck, parseShortGuidance } from '../scripts/build-skill-guidance.mjs';
import { MEMORY_SKILL_SHORT_GUIDANCE, MEMORY_SKILL_GUIDANCE_SOURCE_SHA256 } from '../lib/skill-guidance.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const SKILL_DIR = join(ROOT, 'skill', 'umcm-memory-management');
const skill = readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8');
const manifest = JSON.parse(readFileSync(join(SKILL_DIR, 'manifest.json'), 'utf8'));
const refs = manifest.references.map((r) => readFileSync(join(SKILL_DIR, r), 'utf8'));
const all = [skill, ...refs].join('\n');

test('RB04 references 7/7 存在且与 manifest 一致', () => {
  assert.equal(manifest.references.length, 7);
  for (const ref of manifest.references) assert.ok(existsSync(join(SKILL_DIR, ref)), ref);
  assert.equal(readdirSync(join(SKILL_DIR, 'references')).filter((f) => f.endsWith('.md')).length, 7);
  for (const ref of manifest.references) assert.ok(skill.includes(ref), `SKILL 未索引 ${ref}`);
});

test('RB04 短指导由 SKILL 生成且一致（--check 同口径）', () => {
  const { guidance, changed } = buildOrCheck({
    skillPath: join(SKILL_DIR, 'SKILL.md'),
    outPath: join(ROOT, 'lib', 'skill-guidance.js'),
    check: true,
  });
  assert.equal(changed, false);
  assert.equal(guidance.sourceSha256, MEMORY_SKILL_GUIDANCE_SOURCE_SHA256);
  assert.equal(guidance.contextLookup, MEMORY_SKILL_SHORT_GUIDANCE.contextLookup);
  assert.equal(guidance.memorySearch, MEMORY_SKILL_SHORT_GUIDANCE.memorySearch);
  const parsed = parseShortGuidance(skill);
  assert.ok(parsed.contextLookup.includes('充分即停'));
  assert.ok(parsed.memorySearch.includes('微小词形变体'));
  assert.ok(parsed.contextLookup.length < 260);
});

test('RB04 行为策略要点齐全（先判断/窄查综合/充分即停/最短链/终止/正例/自然回复）', () => {
  const required = [
    '先判断是否需要记忆',
    '综合查询',
    '窄查',
    '充分即停',
    '最短合法链',
    '不强制先调 `umcm_status`',
    '正常结束记忆子任务',
    '不循环',
    '探查插件源码/日志/测试资产',
    '单次午餐',
    '童年孤立喜好',
    '当前轮懂了',
    '多证据正例保留',
    '自然回复',
    '内部执行计划',
  ];
  for (const phrase of required) assert.ok(all.includes(phrase), `缺失策略要点：${phrase}`);
});

test('RB04 长度预算：主 Skill 与常驻段不堆砌加长', () => {
  const est = (s) => [...s].reduce((a, c) => a + (c.codePointAt(0) > 0x2e7f ? 1 : 0.25), 0);
  const resident = skill.split('## 统一决策表')[0];
  assert.ok(est(resident) < 900, `常驻段估算 ${Math.round(est(resident))}`);
  assert.ok(est(skill) < 3200, `主 Skill 估算 ${Math.round(est(skill))}`);
});
