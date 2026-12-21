#!/usr/bin/env node
/**
 * M4.3 Rework1 F01：从 Skill 权威短指导区段生成工具描述常量。
 * HF14-03：同源解析 UMCM_CAPABILITY_ROUTING 路由表区段，生成
 * CAPABILITY_ROUTING 与 LOADER_CATALOG_LABELS，投射到常驻描述
 * （tools.js 按实际协作开关选句）、loader 标签（exposure.js）；
 * SKILL 主路由与 references 为同一文本的人读面，--check 一并校验
 * references 含关键入口（防 Skill 与 schema 独立演化）。
 *
 * 单一策略来源：skill/umcm-memory-management/SKILL.md 中
 *   <!-- UMCM_SHORT_GUIDANCE_BEGIN --> ... <!-- UMCM_SHORT_GUIDANCE_END -->
 * 区段内的两行（context_lookup / memory_search）。
 * 生成物 lib/skill-guidance.js 随包发布；运行时只 import 常量，
 * 不在每次请求/工具执行/每轮对话时读文件。
 *
 * 用法：
 *   node scripts/build-skill-guidance.mjs           # 重新生成 lib/skill-guidance.js
 *   node scripts/build-skill-guidance.mjs --check   # 校验生成物与 Skill 区段一致，
 *                                                   # 不一致/缺失/区段非法时显式报错并 exit 1，
 *                                                   # 不得带着不一致文案发布
 * 可选：--skill <SKILL.md 路径> --out <生成物路径>（测试用）。
 */
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const GUIDANCE_BEGIN = '<!-- UMCM_SHORT_GUIDANCE_BEGIN -->';
export const GUIDANCE_END = '<!-- UMCM_SHORT_GUIDANCE_END -->';
export const ROUTING_BEGIN = '<!-- UMCM_CAPABILITY_ROUTING_BEGIN -->';
export const ROUTING_END = '<!-- UMCM_CAPABILITY_ROUTING_END -->';
const EXPECTED_KEYS = ['context_lookup', 'memory_search'];
/** HF14-03 路由表必须齐全的 route 与 loader 标签（逻辑名）。 */
export const EXPECTED_ROUTE_IDS = Object.freeze([
  'direct', 'recall', 'collaborative_write', 'explicit_control', 'consolidate',
]);
export const EXPECTED_LABEL_LOGICAL_NAMES = Object.freeze([
  'memory.update', 'memory.manage', 'memory.evidence', 'memory.detail',
  'memory.observation', 'history.search', 'history.read', 'task.list',
  'task.get', 'task.update', 'project.list', 'project.bind', 'umcm.status',
]);
const KNOWN_MODEL_NAMES = Object.freeze([
  'context_lookup', 'memory_search', 'memory_update', 'memory_manage',
  'memory_evidence', 'memory_detail', 'memory_observation', 'history_search',
  'history_read', 'task_list', 'task_get', 'task_update', 'project_list',
  'project_bind', 'umcm_status', 'umcm_tools',
]);

/** 解析短指导区段；非法时抛错（构建校验失败必须显式，不得静默降级）。 */
export function parseShortGuidance(skillText) {
  if (typeof skillText !== 'string') throw new Error('SKILL.md 内容必须是字符串');
  const begin = skillText.indexOf(GUIDANCE_BEGIN);
  const end = skillText.indexOf(GUIDANCE_END);
  if (begin < 0 || end < 0 || end <= begin) {
    throw new Error(`SKILL.md 缺少短指导标记区段（${GUIDANCE_BEGIN} ... ${GUIDANCE_END}）`);
  }
  if (skillText.indexOf(GUIDANCE_BEGIN, begin + 1) >= 0 || skillText.indexOf(GUIDANCE_END, end + 1) >= 0) {
    throw new Error('SKILL.md 短指导标记区段必须恰好出现一次');
  }
  const block = skillText.slice(begin + GUIDANCE_BEGIN.length, end).trim();
  const found = {};
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const m = line.match(/^- (context_lookup|memory_search): (.+)$/);
    if (!m) throw new Error(`短指导区段存在无法解析的行：${line.slice(0, 80)}`);
    const [, key, text] = m;
    if (found[key] !== undefined) throw new Error(`短指导区段重复定义 ${key}`);
    const value = text.trim();
    if (value.length < 20 || value.length > 400) {
      throw new Error(`短指导 ${key} 长度必须为 20..400 字符（实际 ${value.length}）`);
    }
    found[key] = value;
  }
  for (const key of EXPECTED_KEYS) {
    if (found[key] === undefined) throw new Error(`短指导区段缺少 ${key}`);
    // HF26 S3：统一执行路径指引同源校验（回执 prepare 一次加载缺项）。
    if (!found[key].includes('prepare') || !found[key].includes('一次加载缺项')) {
      throw new Error(`短指导 ${key} 缺统一 prepare 加载指引，与 SKILL 主文不一致`);
    }
  }
  const sourceSha256 = createHash('sha256').update(block, 'utf8').digest('hex');
  return { contextLookup: found.context_lookup, memorySearch: found.memory_search, sourceSha256 };
}

/**
 * HF14-03 解析能力路由表区段：route 行（id+文本，工具名从文本提取）
 * 与 label 行（模型名→逻辑名标签）。缺项/重复/超长显式失败。
 */
export function parseCapabilityRouting(skillText) {
  if (typeof skillText !== 'string') throw new Error('SKILL.md 内容必须是字符串');
  const begin = skillText.indexOf(ROUTING_BEGIN);
  const end = skillText.indexOf(ROUTING_END);
  if (begin < 0 || end < 0 || end <= begin) {
    throw new Error(`SKILL.md 缺少能力路由标记区段（${ROUTING_BEGIN} ... ${ROUTING_END}）`);
  }
  if (skillText.indexOf(ROUTING_BEGIN, begin + 1) >= 0
    || skillText.indexOf(ROUTING_END, end + 1) >= 0) {
    throw new Error('SKILL.md 能力路由标记区段必须恰好出现一次');
  }
  const block = skillText.slice(begin + ROUTING_BEGIN.length, end).trim();
  const routes = [];
  const labels = {};
  for (const rawLine of block.split('\n')) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const route = line.match(/^- route ([a-z_]+): (.+)$/);
    const label = line.match(/^- label ([a-z_]+): (.+)$/);
    if (route) {
      const [, id, text] = route;
      if (!EXPECTED_ROUTE_IDS.includes(id)) throw new Error(`能力路由未知 route ${id}`);
      if (routes.some((r) => r.id === id)) throw new Error(`能力路由重复 route ${id}`);
      const value = text.trim();
      if (value.length < 10 || value.length > 220) {
        throw new Error(`能力路由 ${id} 长度必须为 10..220 字符（实际 ${value.length}）`);
      }
      routes.push({
        id, text: value,
        tools: KNOWN_MODEL_NAMES.filter((n) => value.includes(n)),
      });
    } else if (label) {
      const [, modelName, text] = label;
      const logical = modelName.replace(/_/g, '.');
      // umcm_status -> umcm.status；memory_update -> memory.update 等一一对应。
      if (!EXPECTED_LABEL_LOGICAL_NAMES.includes(logical)) {
        throw new Error(`能力路由未知 label ${modelName}`);
      }
      if (labels[logical] !== undefined) throw new Error(`能力路由重复 label ${modelName}`);
      const value = text.trim();
      if (value.length < 4 || value.length > 60) {
        throw new Error(`能力路由 label ${modelName} 长度必须为 4..60 字符（实际 ${value.length}）`);
      }
      labels[logical] = value;
    } else {
      throw new Error(`能力路由区段存在无法解析的行：${line.slice(0, 80)}`);
    }
  }
  for (const id of EXPECTED_ROUTE_IDS) {
    if (!routes.some((r) => r.id === id)) throw new Error(`能力路由缺少 route ${id}`);
  }
  for (const logical of EXPECTED_LABEL_LOGICAL_NAMES) {
    if (labels[logical] === undefined) throw new Error(`能力路由缺少 label ${logical}`);
  }
  routes.sort((a, b) => EXPECTED_ROUTE_IDS.indexOf(a.id) - EXPECTED_ROUTE_IDS.indexOf(b.id));
  const sourceSha256 = createHash('sha256').update(block, 'utf8').digest('hex');
  return { routes, labels, sourceSha256 };
}

export function renderGuidanceModule(guidance) {
  return `/**
 * 自动生成，请勿手改。单一策略来源：
 * skill/umcm-memory-management/SKILL.md 的 UMCM_SHORT_GUIDANCE 标记区段。
 * 重新生成：node scripts/build-skill-guidance.mjs
 * 构建校验：node scripts/build-skill-guidance.mjs --check（不一致时显式失败）
 * 运行时只 import 本常量，不逐请求/逐轮读文件。
 */

export const MEMORY_SKILL_GUIDANCE_SOURCE =
  'skill/umcm-memory-management/SKILL.md#UMCM_SHORT_GUIDANCE';

export const MEMORY_SKILL_GUIDANCE_SOURCE_SHA256 = ${JSON.stringify(guidance.sourceSha256)};

/** memorySkillEnabled=true 时 context_lookup / memory_search 的增强描述。 */
export const MEMORY_SKILL_SHORT_GUIDANCE = Object.freeze({
  contextLookup: ${JSON.stringify(guidance.contextLookup)},
  memorySearch: ${JSON.stringify(guidance.memorySearch)},
});

export const CAPABILITY_ROUTING_SOURCE_SHA256 = ${JSON.stringify(guidance.routing.sourceSha256)};

/**
 * HF14-03 能力路由表（唯一来源投射）：常驻描述按实际 enabled 选句、
 * loader 目录标签、SKILL 主路由与 references 同源。tools 为该 route
 * 文本点名的模型工具名（生成期提取，顺序为已知工具表序）。
 */
export const CAPABILITY_ROUTING = Object.freeze(${JSON.stringify(guidance.routing.routes, null, 2)}.map((r) => Object.freeze({ ...r, tools: Object.freeze(r.tools) })));

/** loader 目录短标签（逻辑名键；目录本身由实际定义派生）。 */
export const LOADER_CATALOG_LABELS = Object.freeze(${JSON.stringify(guidance.routing.labels, null, 2)});
`;
}

function argValue(argv, flag) {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
}

export function buildOrCheck({ skillPath, outPath, check }) {
  const skillText = readFileSync(skillPath, 'utf8');
  const guidance = { ...parseShortGuidance(skillText), routing: parseCapabilityRouting(skillText) };
  const rendered = renderGuidanceModule(guidance);
  if (check) {
    if (!existsSync(outPath)) {
      throw new Error(`短指导生成物缺失：${outPath}；请先运行 node scripts/build-skill-guidance.mjs`);
    }
    // HF14-03：references 人读面与路由表同源校验（关键入口不得漂移）。
    const refsDir = join(dirname(skillPath), 'references');
    const refChecks = [
      ['write-policy.md', ['memory_manage', 'memory_evidence', '不需用户说「请记住」', 'memory_update']],
      ['consolidation-policy.md', ['currentRevision', 'entityId=null', '样本内', 'prepare', '一次加载缺项']],
      ['evidence-policy.md', ['currentRevision']],
    ];
    for (const [file, phrases] of refChecks) {
      const refPath = join(refsDir, file);
      if (!existsSync(refPath)) throw new Error(`references 缺失：${refPath}`);
      const refText = readFileSync(refPath, 'utf8');
      for (const phrase of phrases) {
        if (!refText.includes(phrase)) {
          throw new Error(`references/${file} 缺路由关键入口「${phrase}」，与能力路由表不一致，禁止发布`);
        }
      }
    }
    const current = readFileSync(outPath, 'utf8');
    if (current !== rendered) {
      throw new Error(
        '短指导生成物与 Skill 权威区段不一致，禁止发布：'
        + '请运行 node scripts/build-skill-guidance.mjs 重新生成后复核 diff',
      );
    }
    return { guidance, changed: false };
  }
  const before = existsSync(outPath) ? readFileSync(outPath, 'utf8') : null;
  if (before !== rendered) writeFileSync(outPath, rendered, 'utf8');
  return { guidance, changed: before !== rendered };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const skillPath = argValue(argv, '--skill') ?? join(ROOT, 'skill', 'umcm-memory-management', 'SKILL.md');
  const outPath = argValue(argv, '--out') ?? join(ROOT, 'lib', 'skill-guidance.js');
  const check = argv.includes('--check');
  try {
    const { guidance, changed } = buildOrCheck({ skillPath, outPath, check });
    console.log(
      check
        ? `skill-guidance check OK sha256=${guidance.sourceSha256}`
        : `skill-guidance ${changed ? 'generated' : 'unchanged'} sha256=${guidance.sourceSha256}`,
    );
  } catch (err) {
    console.error(`skill-guidance ${check ? 'check' : 'build'} FAILED: ${err?.message ?? err}`);
    process.exit(1);
  }
}
