/**
 * HF13-02/HF13-03 · Go 测试部署生成与真实 Skill 绑定校验（共享库）。
 *
 * HF12 的三处缺陷与本轮修法：
 *   1. 预检适用性（HF13-02）：合法 A-full 没有 resolverMode、合法 D-off
 *      没有 Core/Adapter/workerState，旧校验器一律判 UNKNOWN。本库用
 *      统一适用性矩阵（APPLICABILITY，施工单 §4.2）生成检查项：N/A 是
 *      明确不适用（不计失败），缺适用证据 UNKNOWN，错误 FAIL；不适用项
 *      出现意外非空值（D 出现 Adapter/UMCM Skill/tool/status、A 出现
 *      native resolverMode）判冲突 FAIL，不能借 N/A 隐藏污染。
 *   2. 生成器路径安全（HF13-03）：旧生成器只做词面路径检查，随后
 *      rmSync(destDir, recursive) 沿 symlink 删除外部目录文件。现 spec
 *      必须显式指定本轮独立 testRoot，三组根目录在其内派生；写入前
 *      lstat+realpath 全量 preflight（拒 testRoot 内 symlink/别名/越界/
 *      未受管目录/他 run 产物），staging 构造后原子 rename 提交，失败
 *      回滚；只替换同 run 同组受管产物，永不删除未受管内容。
 *   3. 真实配置形态（HF13-03）：旧生成物是自制方言（顶层
 *      insert:{plugins:[skill-filesystem/umcm-dsh-go]}、无
 *      includeDefaultRoots=false）。现生成对齐 HF11 实机 standard 形态
 *      的最小 patch 片段（顶层 insert 数组、preset-standard 内
 *      skill-filesystem、session/storage 独立根、package.json link
 *      dependency）。片段不是全量 profile：须合并进 Go 已验证的
 *      standard 基线；施工端无宿主，宿主合成一律标 NOT_RUN，不冒充
 *      DSH 已验证。含 !!js/baseUrl 的宿主模板不经自制 parser 重写。
 *
 * 两条不可混淆的证据链（不变）：
 *   1. 磁盘/配置面（本库可查）：生成配置、active roots realpath、九文件
 *      hash、跨组/旧目录/错误 symlink/重复入口。磁盘 hash 只证明物料
 *      正确，不能算 native 已加载。
 *   2. 真实消费端（只能由 Go 诊断 Agent 从真实宿主取得）：catalog
 *      available_skills、skill 正文 Base directory、canonical hash、
 *      references realpath、D 读取失败、agent-visible 工具 schema、
 *      exposure requested/effective。施工端拿不到时一律 UNKNOWN，
 *      绝不读安装文件冒充。本库只消费 Go 回传的证据 JSON 并判定。
 */

import { createHash, randomBytes } from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
// HF14-03：expected 初始集合与 loader 目录由 exposure plan 同源派生，
// 生成器/preflight 不再各自维护计数（A15/B4/B3/D0 同一 plan）。
import { planExposure } from '../lib/exposure.js';

export const UMCM_SKILL_NAME = 'umcm-memory-management';
export const BINDING_SCHEMA = 'umcm-go-profile-binding/v1';
export const HOST_EVIDENCE_SCHEMA = 'umcm-go-host-evidence/v1';
export const PREFLIGHT_SCHEMA = 'umcm-go-preflight/v1';
export const TESTROOT_MARKER_SCHEMA = 'umcm-go-testroot/v1';
export const MANAGED_MARKER_SCHEMA = 'umcm-go-managed/v1';
export const MERGE_INSTRUCTIONS_SCHEMA = 'umcm-go-merge-instructions/v1';
export const ACTUAL_SCHEMA_COMPARE_SCHEMA = 'umcm-go-actual-schema-compare/v1';
export const GROUPS = Object.freeze(['A', 'B', 'D']);
/** 标准基线：A=full、B=lazy、D=无 Adapter 无 native UMCM。不允许逐组改策略。 */
export const GROUP_EXPOSURE = Object.freeze({ A: 'full', B: 'lazy', D: null });
/** A full 的 15 个 UMCM 工具（与官方 Skill manifest.tools 一致，生成时再核对）。 */
export const FULL_UMCM_TOOLS = Object.freeze([
  'context_lookup', 'memory_search', 'history_search', 'history_read',
  'memory_update', 'task_list', 'task_get', 'task_update', 'project_list',
  'project_bind', 'umcm_status', 'memory_manage', 'memory_evidence',
  'memory_detail', 'memory_observation',
]);
/** 由 exposure plan 派生某组计划（工具全集为 FULL_UMCM_TOOLS 实际名）。 */
export function exposurePlanFor(group, lazyResidentProfile = 'default') {
  if (group === 'D') return null;
  return planExposure({
    tools: FULL_UMCM_TOOLS.map((name) => ({ name })),
    config: {
      exposureStrategy: GROUP_EXPOSURE[group],
      lazyResidentProfile, toolNamePrefix: '',
    },
  });
}
/** B lazy 初始可见：default=B4 常驻三入口+loader；read_only=B3 两查询+loader。 */
export const LAZY_INITIAL_TOOLS = Object.freeze([
  ...exposurePlanFor('B', 'default').residentNames, 'umcm_tools',
]);
export const LAZY_READ_ONLY_INITIAL_TOOLS = Object.freeze([
  ...exposurePlanFor('B', 'read_only').residentNames, 'umcm_tools',
]);
export function expectedUmcmTools(group, lazyResidentProfile = 'default') {
  const plan = exposurePlanFor(group, lazyResidentProfile);
  if (plan === null) return [];
  return group === 'A' ? [...plan.allNames] : [...plan.residentNames, plan.loaderName];
}
/** HF14-03 实验标签：A-full / B4-lazy / B3-read_only / D-off（兼容 B 命名）。 */
export function experimentLabel(group, lazyResidentProfile = 'default') {
  if (group === 'A') return 'A-full';
  if (group === 'D') return 'D-off';
  return lazyResidentProfile === 'read_only' ? 'B3-read_only' : 'B4-lazy';
}

/**
 * HF13-02 统一适用性矩阵（施工单 §4.2）。检查项由矩阵生成，不给单题/
 * 单 profile 加特判：
 *   required          缺证据 UNKNOWN、错误 FAIL
 *   required-absent   必须证明不存在（D catalog 无 UMCM、读取失败、工具 0）
 *   na                明确不适用：不计失败；出现意外非空值判冲突 FAIL
 */
export const APPLICABILITY = Object.freeze({
  A: Object.freeze({
    catalog: 'required', skillBody: 'required', refs: 'required',
    tools: 'required', exposure: 'required', resolver: 'na',
    status: 'required', worker: 'required', initialCapture: 'na',
  }),
  B: Object.freeze({
    catalog: 'required', skillBody: 'required', refs: 'required',
    tools: 'required', exposure: 'required', resolver: 'required',
    status: 'required', worker: 'required', initialCapture: 'required',
  }),
  D: Object.freeze({
    catalog: 'required-absent', skillBody: 'required-absent', refs: 'na',
    tools: 'required-absent', exposure: 'na', resolver: 'na',
    status: 'na', worker: 'na', initialCapture: 'na',
  }),
});

/**
 * schema 显式等价映射：宿主/Core 实际 schemaVersion 是 '008'
 * （Core SCHEMA_VERSION='008'，buildStatus 顶层 schemaVersion），
 * 清单口径是 'schema008'。只认这组已知等价，其他 schema 不放过。
 */
export function normalizeSchemaVersion(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (s === '008' || s === 'schema008') return 'schema008';
  return s;
}

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_OFFICIAL_SKILL_DIR = resolve(SCRIPTS_DIR, '..', 'skill', UMCM_SKILL_NAME);

export class GoProfileError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GoProfileError';
    this.code = code;
  }
}
function fail(code, message) { throw new GoProfileError(code, message); }

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}
function sha256File(p) { return sha256Hex(readFileSync(p)); }

/**
 * Skill 正文 canonical 形式（宿主解析正文与官方正文比对的唯一口径）：
 * 去 BOM、CRLF/CR→LF、去掉 frontmatter 块、去掉首尾空行、单尾换行。
 * 若宿主返回文本首行是 `Base directory: <path>`，由调用方先抽出该行
 * 单独核对路径，再对剩余正文做 canonical（见 checkHostEvidence）。
 */
export function canonicalSkillBody(text) {
  let t = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (t.startsWith('---\n')) {
    const end = t.indexOf('\n---\n', 4);
    if (end >= 0) t = t.slice(end + 5);
    else if (t.endsWith('\n---')) t = '';
  }
  t = t.replace(/^\n+/, '').replace(/\n+$/, '');
  return t.length ? `${t}\n` : '';
}
export function canonicalSkillHash(text) {
  return sha256Hex(Buffer.from(canonicalSkillBody(text), 'utf8'));
}

/** 解析 SKILL.md frontmatter 的 name/version（仅顶层标量，足够绑定核对）。 */
export function parseSkillFrontmatter(text) {
  const out = {};
  const t = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!t.startsWith('---\n')) return out;
  const end = t.indexOf('\n---\n', 4);
  const block = end >= 0 ? t.slice(4, end) : '';
  for (const line of block.split('\n')) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* YAML 子集：生成器只写此子集；解析器覆盖生成物与 HF11 式手写 patch。 */
/* 不支持流式 {} / []、锚点、别名、多行块标量、!!js 等宿主标签——    */
/* 遇到即明确报错，校验器据此 FAIL（不可判定不得 PASS），而不是猜测。  */
/* 含宿主标签的 standard 模板不经本 parser 读取后整体重写（HF13-03）。 */
/* ------------------------------------------------------------------ */

function yamlScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  return JSON.stringify(String(v));
}
export function emitYaml(value, indent = 0) {
  const pad = ' '.repeat(indent);
  const lines = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item !== null && typeof item === 'object') {
        const sub = emitYaml(item, indent + 2).split('\n');
        lines.push(`${pad}- ${sub[0].trimStart()}`);
        lines.push(...sub.slice(1));
      } else {
        lines.push(`${pad}- ${yamlScalar(item)}`);
      }
    }
    return lines.join('\n');
  }
  for (const [k, v] of Object.entries(value)) {
    if (v !== null && typeof v === 'object') {
      if (Array.isArray(v) && v.length === 0) lines.push(`${pad}${k}: []`);
      else { lines.push(`${pad}${k}:`); lines.push(emitYaml(v, indent + 2)); }
    } else {
      lines.push(`${pad}${k}: ${yamlScalar(v)}`);
    }
  }
  return lines.join('\n');
}

function parseYamlScalar(raw, lineNo) {
  const s = raw.trim();
  if (s === '' || s === '~' || s === 'null') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s.startsWith('"')) {
    try { return JSON.parse(s); } catch { fail('yaml_parse', `第 ${lineNo} 行双引号标量无法解析`); }
  }
  if (s.startsWith("'") && s.endsWith("'") && s.length >= 2) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  if (s.startsWith('{') || s.startsWith('[')) {
    if (s === '[]') return [];
    if (s === '{}') return {};
    fail('yaml_parse', `第 ${lineNo} 行流式 YAML 不在支持子集内，拒绝猜测解析`);
  }
  if (s.startsWith('!')) {
    fail('yaml_parse', `第 ${lineNo} 行含 YAML 标签（!!js 等宿主语义），自制 parser 拒绝解析/重写，须走宿主配置合成`);
  }
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return s;
}

export function parsePatchYaml(text) {
  const rawLines = String(text).replace(/\r\n?/g, '\n').split('\n');
  const lines = [];
  rawLines.forEach((raw, i) => {
    if (/^\s*$/.test(raw) || /^\s*#/.test(raw)) return;
    if (raw.includes('\t')) fail('yaml_parse', `第 ${i + 1} 行含 tab 缩进，不在支持子集内`);
    const indent = raw.length - raw.trimStart().length;
    lines.push({ indent, content: raw.trim(), lineNo: i + 1 });
  });
  if (lines.length === 0) return null;
  let pos = 0;
  function parseBlock(indent) {
    if (pos >= lines.length || lines[pos].indent < indent) return null;
    if (lines[pos].content.startsWith('- ') || lines[pos].content === '-') {
      const arr = [];
      while (pos < lines.length && lines[pos].indent === indent
        && (lines[pos].content.startsWith('- ') || lines[pos].content === '-')) {
        const { content, lineNo } = lines[pos];
        const rest = content === '-' ? '' : content.slice(2);
        if (rest === '') {
          pos += 1;
          arr.push(parseBlock(indent + 1));
        } else if (/^[^:\s][^:]*:(\s|$)/.test(rest) && !rest.startsWith('"')) {
          lines[pos] = { indent: indent + 2, content: rest, lineNo };
          arr.push(parseBlock(indent + 2));
        } else {
          pos += 1;
          arr.push(parseYamlScalar(rest, lineNo));
        }
      }
      return arr;
    }
    const obj = {};
    while (pos < lines.length && lines[pos].indent === indent
      && !lines[pos].content.startsWith('- ')) {
      const { content, lineNo } = lines[pos];
      const m = /^([^:]+):(\s+(.*))?$/.exec(content);
      if (!m) fail('yaml_parse', `第 ${lineNo} 行不是 key: value 形式，拒绝猜测解析`);
      const key = m[1].trim();
      pos += 1;
      if (m[3] !== undefined && m[3] !== '') {
        obj[key] = parseYamlScalar(m[3], lineNo);
      } else if (pos < lines.length && lines[pos].indent > indent) {
        obj[key] = parseBlock(lines[pos].indent);
      } else {
        obj[key] = null;
      }
    }
    return obj;
  }
  const value = parseBlock(lines[0].indent);
  if (pos < lines.length) fail('yaml_parse', `第 ${lines[pos].lineNo} 行缩进无法归入结构，拒绝猜测解析`);
  return value;
}

/** 从 patch 结构提取插件条目：兼容旧 `- insert: {plugins:[...]}` 块式写法。 */
export function extractPatchPlugins(patch) {
  const plugins = [];
  const walk = (node) => {
    if (Array.isArray(node)) { node.forEach(walk); return; }
    if (node && typeof node === 'object') {
      if (Array.isArray(node.plugins)) {
        for (const p of node.plugins) {
          if (p && typeof p === 'object' && typeof p.name === 'string') plugins.push(p);
        }
      }
      for (const v of Object.values(node)) walk(v);
    }
  };
  walk(patch);
  return plugins;
}

/**
 * 提取全部插件条目并记录容器（HF11 形态：顶层 insert 数组条目；
 * preset-standard 条目的 config.plugins 内含 skill-filesystem）。
 * 返回 [{entry, container}]，container 为直接包含它的条目或 null。
 */
export function extractPatchEntries(patch) {
  const out = [];
  const isEntry = (n) => n && typeof n === 'object' && !Array.isArray(n)
    && (typeof n.name === 'string' || typeof n.id === 'string');
  const walk = (node, container) => {
    if (Array.isArray(node)) { node.forEach((n) => walk(n, container)); return; }
    if (!node || typeof node !== 'object') return;
    if (isEntry(node)) {
      out.push({ entry: node, container });
      for (const v of Object.values(node)) walk(v, node);
      return;
    }
    for (const v of Object.values(node)) walk(v, container);
  };
  walk(patch, null);
  return out;
}

/* ------------------------------------------------------------------ */
/* 路径安全基础（HF13-03）：真实 containment、canonical 化、lstat。    */
/* ------------------------------------------------------------------ */

function requireAbsPath(value, label) {
  if (typeof value !== 'string' || value.length === 0) fail('spec', `${label} 必须是非空绝对路径字符串`);
  if (!value.startsWith('/')) fail('spec', `${label} 必须是绝对路径（相对路径基准不明，拒绝）：${value}`);
  return resolve(value);
}
/** 真实 path containment（relative 判定，非 startsWith 前缀字符串）。 */
function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}
function overlaps(a, b) { return isInside(a, b) || isInside(b, a); }
function realpathOrNull(p) {
  try { return realpathSync(p); } catch { return null; }
}
function lstatOrNull(p) {
  try { return lstatSync(p); } catch { return null; }
}
/**
 * canonical 化：最接近的已有祖先取 realpath（外层目录映射在此明确），
 * 其余不存在的尾段词面拼接。返回 {canonical, existingAncestor, exists}。
 */
function canonicalize(p) {
  let cur = resolve(p);
  const tail = [];
  for (;;) {
    const st = lstatOrNull(cur);
    if (st) {
      const real = realpathSync(cur);
      return {
        canonical: tail.length ? join(real, ...tail.reverse()) : real,
        existingAncestor: cur,
        exists: tail.length === 0,
        ancestorIsSymlink: st.isSymbolicLink(),
      };
    }
    const parent = dirname(cur);
    if (parent === cur) fail('path_safety', `路径无已有祖先，无法 canonical 化：${p}`);
    tail.push(cur.slice(parent.length + (parent.endsWith(sep) ? 0 : 1)));
    cur = parent;
  }
}
function listFilesRecursive(dir, base = dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isSymbolicLink()) fail('symlink', `物料目录含 symlink，拒绝复制/判定：${p}`);
    if (entry.isDirectory()) listFilesRecursive(p, base, out);
    else if (entry.isFile()) out.push(p.slice(base.length + 1));
    else fail('material', `物料含非常规文件：${p}`);
  }
  return out.sort();
}

/** 读取并核验官方九文件物料，返回绑定所需的版本与逐文件 hash。源只读。 */
export function readOfficialSkill(officialSkillDir) {
  const dir = requireAbsPath(officialSkillDir, 'officialSkillDir');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) fail('material', `官方 Skill 目录不存在：${dir}`);
  const manifestPath = join(dir, 'manifest.json');
  if (!existsSync(manifestPath)) fail('material', `官方 Skill 缺 manifest.json：${dir}`);
  let manifest;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); }
  catch (e) { fail('material', `官方 manifest.json 不是合法 JSON：${e.message}`); }
  if (manifest.name !== UMCM_SKILL_NAME) fail('material', `官方 manifest name 不是 ${UMCM_SKILL_NAME}：${manifest.name}`);
  const references = manifest.references;
  if (!Array.isArray(references) || references.length !== 7) {
    fail('material', `官方 manifest references 必须恰好 7 项，实际 ${Array.isArray(references) ? references.length : '非数组'}`);
  }
  const files = ['SKILL.md', ...references, 'manifest.json'];
  const onDisk = listFilesRecursive(dir);
  if (JSON.stringify(onDisk) !== JSON.stringify([...files].sort())) {
    fail('material', `官方 Skill 必须是恰好九文件（SKILL.md+7 references+manifest），实际：${onDisk.join(', ')}`);
  }
  const skillText = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const fm = parseSkillFrontmatter(skillText);
  if (fm.name !== UMCM_SKILL_NAME) fail('material', `官方 SKILL.md frontmatter name 不符：${fm.name}`);
  if (!manifest.version || fm.version !== manifest.version) {
    fail('material', `官方 SKILL.md version（${fm.version}）与 manifest version（${manifest.version}）不一致`);
  }
  if (Array.isArray(manifest.tools)
    && JSON.stringify([...manifest.tools].sort()) !== JSON.stringify([...FULL_UMCM_TOOLS].sort())) {
    fail('material', '官方 manifest tools 与 A full 15 工具基线不一致，拒绝生成（先核对版本）');
  }
  const fileHashes = {};
  for (const rel of files) fileHashes[rel] = sha256File(join(dir, rel));
  return {
    dir, realpath: realpathSync(dir), name: UMCM_SKILL_NAME, version: manifest.version,
    schemaVersion: manifest.protocol?.schema ?? null,
    references: [...references], files, fileHashes,
    bodyCanonicalSha256: canonicalSkillHash(skillText),
  };
}

function readCommonSkills(spec) {
  const list = [];
  const seen = new Set();
  const add = (name, sourceDir) => {
    if (typeof name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) {
      fail('spec', `公共 Skill 名非法：${name}`);
    }
    if (name === UMCM_SKILL_NAME) fail('spec', '公共 Skill 集合不得含 UMCM Skill（D 组会因此污染）');
    if (seen.has(name)) fail('spec', `公共 Skill 重复：${name}`);
    seen.add(name);
    const dir = requireAbsPath(sourceDir, `commonSkills[${name}].sourceDir`);
    if (!existsSync(join(dir, 'SKILL.md'))) fail('material', `公共 Skill ${name} 缺 SKILL.md：${dir}`);
    const fm = parseSkillFrontmatter(readFileSync(join(dir, 'SKILL.md'), 'utf8'));
    if (fm.name && fm.name !== name) fail('material', `公共 Skill 目录 ${name} 的 frontmatter name 是 ${fm.name}，不一致`);
    if (fm.name === UMCM_SKILL_NAME) fail('material', `公共 Skill ${name} 实际是 UMCM Skill，拒绝`);
    const files = listFilesRecursive(dir);
    const fileHashes = {};
    for (const rel of files) fileHashes[rel] = sha256File(join(dir, rel));
    list.push({ name, sourceDir: dir, realpath: realpathSync(dir), files, fileHashes });
  };
  if (Array.isArray(spec.commonSkills)) {
    for (const c of spec.commonSkills) add(c?.name, c?.sourceDir);
  }
  if (spec.commonSkillSourceRoot !== undefined && spec.commonSkillSourceRoot !== null) {
    const root = requireAbsPath(spec.commonSkillSourceRoot, 'commonSkillSourceRoot');
    if (!existsSync(root)) fail('material', `commonSkillSourceRoot 不存在：${root}`);
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && existsSync(join(root, entry.name, 'SKILL.md'))) {
        add(entry.name, join(root, entry.name));
      }
    }
  }
  return list.sort((a, b) => a.name.localeCompare(b.name));
}

function scanSkillRoot(root) {
  // 返回 [{name, dir, realpath, isSymlink}]；无 SKILL.md 的子目录记为 name=null 的残留。
  const out = [];
  if (!existsSync(root)) return out;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const dir = join(root, entry.name);
    const isSymlink = entry.isSymbolicLink();
    let isDir = entry.isDirectory();
    if (isSymlink) { try { isDir = statSync(dir).isDirectory(); } catch { isDir = false; } }
    if (!isDir) { out.push({ name: null, dir, realpath: realpathOrNull(dir), isSymlink, stray: 'file' }); continue; }
    const skillMd = join(dir, 'SKILL.md');
    if (!existsSync(skillMd)) { out.push({ name: null, dir, realpath: realpathOrNull(dir), isSymlink, stray: 'dir-without-SKILL.md' }); continue; }
    let name = entry.name;
    try {
      const fm = parseSkillFrontmatter(readFileSync(skillMd, 'utf8'));
      if (fm.name) name = fm.name;
    } catch { /* 读取失败由 hash 检查定位 */ }
    out.push({ name, dir, realpath: realpathOrNull(dir), isSymlink, stray: null });
  }
  return out.sort((a, b) => a.dir.localeCompare(b.dir));
}

/* ------------------------------------------------------------------ */
/* 生成器 spec 校验（HF13-03）：testRoot 受管根 + HF11 standard 形态。 */
/* 本阶段零写入；任何拒绝都在写/删之前。                                */
/* ------------------------------------------------------------------ */

const DEFAULT_STANDARD = Object.freeze({
  presetId: 'preset-standard',
  presetName: 'preset-standard',
  skillFilesystemId: 'skill-filesystem',
  skillFilesystemName: '@deepseek-ai/dsh-skill-filesystem',
  adapterId: 'umcm-dsh-go-adapter',
  adapterName: 'umcm-dsh-go-adapter',
  sessionPersistence: Object.freeze({ id: 'session-persistence-jsonl', name: 'session-persistence-jsonl', rootConfigKey: 'root' }),
  storage: Object.freeze({ id: 'storage-json', name: 'storage-json', rootConfigKey: 'root' }),
});

function validateStandard(spec) {
  const raw = spec.standard ?? {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('spec', 'spec.standard 必须是对象');
  const str = (v, dflt, label) => {
    if (v === undefined || v === null) return dflt;
    if (typeof v !== 'string' || v.length === 0) fail('spec', `${label} 必须是非空字符串`);
    return v;
  };
  const plugin = (v, dflt, label) => {
    if (v === undefined || v === null) return { ...dflt };
    if (!v || typeof v !== 'object') fail('spec', `${label} 必须是对象`);
    return {
      id: str(v.id, dflt.id, `${label}.id`),
      name: str(v.name, dflt.name, `${label}.name`),
      rootConfigKey: str(v.rootConfigKey, dflt.rootConfigKey, `${label}.rootConfigKey`),
    };
  };
  const standard = {
    presetId: str(raw.presetId, DEFAULT_STANDARD.presetId, 'standard.presetId'),
    presetName: str(raw.presetName, DEFAULT_STANDARD.presetName, 'standard.presetName'),
    skillFilesystemId: str(raw.skillFilesystemId, DEFAULT_STANDARD.skillFilesystemId, 'standard.skillFilesystemId'),
    skillFilesystemName: str(raw.skillFilesystemName, DEFAULT_STANDARD.skillFilesystemName, 'standard.skillFilesystemName'),
    adapterId: str(raw.adapterId, DEFAULT_STANDARD.adapterId, 'standard.adapterId'),
    adapterName: str(raw.adapterName, DEFAULT_STANDARD.adapterName, 'standard.adapterName'),
    sessionPersistence: plugin(raw.sessionPersistence, DEFAULT_STANDARD.sessionPersistence, 'standard.sessionPersistence'),
    storage: plugin(raw.storage, DEFAULT_STANDARD.storage, 'standard.storage'),
  };
  // 继承配置：从 Go 已验证 standard 基线继承并读回；授权短语只记数量，
  // 永不写入生成物（token/短语不导出，合并时由 Go 从自身基线保留）。
  const inh = raw.inherited ?? {};
  if (!inh || typeof inh !== 'object' || Array.isArray(inh)) fail('spec', 'standard.inherited 必须是对象');
  const bool = (v, dflt, label) => {
    if (v === undefined || v === null) return dflt;
    if (typeof v !== 'boolean') fail('spec', `${label} 必须是布尔值`);
    return v;
  };
  let phrasesCount = 0;
  if (Array.isArray(inh.writeAuthorizationPhrases)) phrasesCount = inh.writeAuthorizationPhrases.length;
  else if (Number.isSafeInteger(inh.writeAuthorizationPhrasesCount)) phrasesCount = inh.writeAuthorizationPhrasesCount;
  const inherited = {
    model: inh.model === undefined || inh.model === null ? null : str(inh.model, null, 'standard.inherited.model'),
    writePolicy: str(inh.writePolicy, 'deny', 'standard.inherited.writePolicy'),
    writeAuthorizationPhrasesCount: phrasesCount,
    historyOriginalPolicy: str(inh.historyOriginalPolicy, 'deny', 'standard.inherited.historyOriginalPolicy'),
    collaborativeEnabled: bool(inh.collaborativeEnabled, false, 'standard.inherited.collaborativeEnabled'),
    observationEnabled: bool(inh.observationEnabled, false, 'standard.inherited.observationEnabled'),
  };
  if (!['deny', 'human_turn'].includes(inherited.writePolicy)) {
    fail('spec', `standard.inherited.writePolicy 只能是 deny|human_turn：${inherited.writePolicy}`);
  }
  if (inherited.writePolicy === 'human_turn' && phrasesCount === 0) {
    fail('spec', 'writePolicy=human_turn 但未声明 writeAuthorizationPhrases 数量（继承读回不齐，拒绝生成）');
  }
  return { standard, inherited };
}

function validateSpec(spec, official, commonSkills) {
  if (!spec || typeof spec !== 'object') fail('spec', 'spec 必须是 JSON 对象');
  if (typeof spec.runId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(spec.runId)) {
    fail('spec', 'spec.runId 必须是非空 [A-Za-z0-9._-] 字符串（进入受管 marker 与目录名）');
  }
  if (!spec.groups || typeof spec.groups !== 'object') fail('spec', 'spec.groups 缺失');
  for (const g of Object.keys(spec.groups)) {
    if (!GROUPS.includes(g)) fail('spec', `未知组 ${g}（只允许 A/B/D）`);
  }
  for (const g of GROUPS) if (!spec.groups[g]) fail('spec', `spec.groups.${g} 缺失（三组必须同批由同一基线生成）`);

  // testRoot：本轮独立私有目录。先解析受信根 realpath（外层映射在此
  // 明确），其内部不接受任何重定向。testRoot 本身若已存在不得是 symlink。
  const testRootDeclared = requireAbsPath(spec.testRoot, 'spec.testRoot（HF13-03 必填：本轮独立受管生成根）');
  const testRootLstat = lstatOrNull(testRootDeclared);
  if (testRootLstat?.isSymbolicLink()) {
    fail('path_safety', `testRoot 本身是 symlink，拒绝（先明确 canonical 受信根再传入真实目录）：${testRootDeclared} -> ${realpathOrNull(testRootDeclared)}`);
  }
  if (testRootLstat && !testRootLstat.isDirectory()) fail('path_safety', `testRoot 已存在且不是目录：${testRootDeclared}`);
  const testRoot = canonicalize(testRootDeclared).canonical;
  if (testRoot === '/' || testRoot.split(sep).filter(Boolean).length < 2) {
    fail('path_safety', `testRoot 路径过浅，拒绝在其下生成/清理：${testRoot}`);
  }

  // 宿主自带（内置）Skill 根：只读，真实路径；不得含 UMCM（D 无法干净
  // 关闭、A/B 重复入口），不得与公共 Skill 同名（duplicate discovery）。
  const hostSkillRoots = (spec.hostSkillRoots ?? []).map((p, i) => requireAbsPath(p, `hostSkillRoots[${i}]`));
  const hostReal = [];
  for (const p of hostSkillRoots) {
    if (!existsSync(p) || !statSync(p).isDirectory()) {
      fail('spec', `宿主自带 Skill 根不存在或不是目录：${p}（须用宿主真实路径接口取得，不照搬旧 profile）`);
    }
    const rp = realpathSync(p);
    if (hostReal.includes(rp)) fail('spec', `hostSkillRoots 重复入口（realpath 相同）：${p}`);
    hostReal.push(rp);
    const names = scanSkillRoot(p).map((s) => s.name);
    if (names.includes(UMCM_SKILL_NAME)) {
      fail('spec', `宿主自带根含 UMCM Skill，D 组无法干净关闭、A/B 会重复入口，拒绝生成（换宿主根或先经宿主受支持方式禁用）：${p}`);
    }
    for (const c of commonSkills) {
      if (names.includes(c.name)) {
        fail('spec', `宿主自带根已含公共 Skill ${c.name}，与本组复制入口 duplicate，拒绝生成：${p}`);
      }
    }
    if (overlaps(rp, testRoot)) fail('path_safety', `hostSkillRoots 与 testRoot 重叠（宿主公共根不得成为生成写目标）：${p} vs ${testRoot}`);
  }

  // 正式 Adapter 包（package.json link dependency 指向它）：只读核验。
  const adapterPackageDir = requireAbsPath(spec.adapterPackageDir, 'spec.adapterPackageDir（本轮正式 Adapter 包目录）');
  let adapterPackageVersion = null;
  {
    const pkgPath = join(adapterPackageDir, 'package.json');
    if (!existsSync(pkgPath)) fail('material', `adapterPackageDir 缺 package.json：${adapterPackageDir}`);
    let pkg;
    try { pkg = JSON.parse(readFileSync(pkgPath, 'utf8')); }
    catch (e) { fail('material', `adapterPackageDir/package.json 不是合法 JSON：${e.message}`); }
    if (pkg.name !== 'umcm-dsh-go-adapter') {
      fail('material', `adapterPackageDir package.json name 不是 umcm-dsh-go-adapter：${pkg.name}（link dependency 必须指本轮正式包）`);
    }
    adapterPackageVersion = pkg.version ?? null;
    if (overlaps(realpathSync(adapterPackageDir), testRoot)) {
      fail('path_safety', `adapterPackageDir 与 testRoot 重叠（源/输出重叠）：${adapterPackageDir}`);
    }
  }
  // 源材料与输出重叠一律写前拒绝（源只读）。
  const sources = [
    ['officialSkillDir', official.realpath],
    ...commonSkills.map((c) => [`commonSkills[${c.name}].sourceDir`, c.realpath]),
  ];
  if (spec.commonSkillSourceRoot) {
    sources.push(['commonSkillSourceRoot', realpathSync(requireAbsPath(spec.commonSkillSourceRoot, 'commonSkillSourceRoot'))]);
  }
  for (const [label, rp] of sources) {
    if (overlaps(rp, testRoot)) fail('path_safety', `${label} 与 testRoot 重叠（源/输出重叠，拒绝）：${rp} vs ${testRoot}`);
  }

  const { standard, inherited } = validateStandard(spec);

  const groups = {};
  for (const g of GROUPS) {
    const raw = spec.groups[g];
    const groupRoot = join(testRoot, 'groups', g);
    // 根目录默认在 testRoot 内派生；可选 override 只能落在自组 groupRoot
    // 内（越出/跨组/指向既有目录在 preflight 阶段再查受管标记）。
    const rootOf = (key, dfltName, label) => {
      if (raw[key] === undefined || raw[key] === null) return join(groupRoot, dfltName);
      const p = requireAbsPath(raw[key], `groups.${g}.${key}`);
      const canon = canonicalize(p).canonical;
      if (!isInside(canon, groupRoot) || canon === groupRoot) {
        fail('path_safety', `${label} 必须位于本组受管目录 ${groupRoot} 内（根外/跨组写入拒绝）：${p}`);
      }
      return canon;
    };
    const profileRoot = rootOf('profileRoot', 'profile', `${g}.profileRoot`);
    const skillRoot = rootOf('skillRoot', 'skills', `${g}.skillRoot`);
    const sessionRoot = rootOf('sessionRoot', 'session', `${g}.sessionRoot`);
    const storageRoot = rootOf('storageRoot', 'storage', `${g}.storageRoot`);
    const expectedExposure = GROUP_EXPOSURE[g];
    if (g === 'D') {
      for (const k of ['coreUrl', 'adapterStateDir', 'sourceId', 'sourceBindings',
        'nativeRegistryHostAnchor', 'nativeRegistryEntryUrl', 'tokenFile',
        'adapterPluginPath', 'adapterConfig', 'evidenceDir']) {
        if (raw[k] !== undefined && raw[k] !== null) {
          fail('spec', `D 组不得配置 ${k}（D 无 UMCM Adapter/short guidance/context）`);
        }
      }
      if (raw.exposureStrategy !== undefined && raw.exposureStrategy !== null) {
        fail('spec', 'D 组不得配置 exposureStrategy（无 Adapter 即无暴露策略）');
      }
      if (raw.lazyResidentProfile !== undefined && raw.lazyResidentProfile !== null) {
        fail('spec', 'D 组不得配置 lazyResidentProfile（无 Adapter 即无常驻子集）');
      }
      groups[g] = { group: g, groupRoot, profileRoot, skillRoot, sessionRoot, storageRoot, adapter: null };
      continue;
    }
    if (raw.exposureStrategy !== expectedExposure) {
      fail('spec', `${g} 组 exposureStrategy 必须是 ${expectedExposure}（标准基线），实际 ${raw.exposureStrategy}`);
    }
    const lazyResidentProfile = raw.lazyResidentProfile ?? 'default';
    if (!['default', 'read_only'].includes(lazyResidentProfile)) {
      fail('spec', `${g} 组 lazyResidentProfile 只能是 default|read_only，实际 ${raw.lazyResidentProfile}`);
    }
    if (g === 'A' && lazyResidentProfile !== 'default') {
      fail('spec', 'A-full 不得配置 lazyResidentProfile=read_only（full 全部直接注册）');
    }
    if (typeof raw.coreUrl !== 'string' || !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(raw.coreUrl)) {
      fail('spec', `${g} 组 coreUrl 必须是本机 http URL：${raw.coreUrl}`);
    }
    if (typeof raw.sourceId !== 'string' || !/^[\x20-\x7e]{1,128}$/.test(raw.sourceId)) {
      fail('spec', `${g} 组 sourceId 必须是 1..128 可打印 ASCII`);
    }
    const sourceBindings = raw.sourceBindings ?? { adapterSourceId: raw.sourceId };
    if (sourceBindings.adapterSourceId !== raw.sourceId) {
      fail('spec', `${g} 组 sourceBindings.adapterSourceId（${sourceBindings.adapterSourceId}）必须等于实际 sourceId（${raw.sourceId}），错绑定拒绝生成`);
    }
    // HF13-02：A-full 不解析 native，不要求 anchor；B-lazy 必须有真实
    // native 接入配置（anchor 或宿主 entryUrl，HF13-01 机制二选一）。
    const anchor = raw.nativeRegistryHostAnchor ?? null;
    const entryUrl = raw.nativeRegistryEntryUrl ?? null;
    for (const [label, v] of [['nativeRegistryHostAnchor', anchor], ['nativeRegistryEntryUrl', entryUrl]]) {
      if (v !== null && (typeof v !== 'string' || v.length === 0)) {
        fail('spec', `${g} 组 ${label} 必须是非空字符串或省略`);
      }
    }
    if (g === 'B' && !anchor && !entryUrl) {
      fail('spec', 'B 组必须配置 nativeRegistryHostAnchor 或 nativeRegistryEntryUrl（lazy 真实 native 接入；缺失则只能 fallback full，拒绝生成假 B）');
    }
    const extraConfig = raw.adapterConfig ?? {};
    if (!extraConfig || typeof extraConfig !== 'object' || Array.isArray(extraConfig)) {
      fail('spec', `${g} 组 adapterConfig 必须是对象`);
    }
    for (const k of Object.keys(extraConfig)) {
      if (['coreUrl', 'stateDir', 'sourceId', 'host', 'profile', 'memorySkillEnabled',
        'exposureStrategy', 'lazyResidentProfile', 'nativeRegistryHostAnchor', 'nativeRegistryEntryUrl',
        'token', 'tokenFile', 'evidenceDir', 'writePolicy', 'writeAuthorizationPhrases',
        'historyOriginalPolicy', 'collaborativeEnabled', 'observationEnabled'].includes(k)) {
        fail('spec', `${g} 组 adapterConfig 不得覆盖受管/继承字段 ${k}（绑定字段只能来自 spec；token 只用 tokenFile；权限/协作/观察从 standard.inherited 继承）`);
      }
    }
    const insideGroup = (value, label) => {
      if (value === undefined || value === null) return null;
      const p = requireAbsPath(value, label);
      const canon = canonicalize(p).canonical;
      if (!isInside(canon, groupRoot)) fail('path_safety', `${label} 必须位于本组受管目录内（隔离）：${p}`);
      return canon;
    };
    groups[g] = {
      group: g, groupRoot, profileRoot, skillRoot, sessionRoot, storageRoot,
      adapter: {
        coreUrl: raw.coreUrl.replace(/\/$/, ''),
        stateDir: rootOf('adapterStateDir', 'adapter-state', `${g}.adapterStateDir`),
        sourceId: raw.sourceId,
        sourceBindings: { adapterSourceId: sourceBindings.adapterSourceId },
        nativeRegistryHostAnchor: anchor,
        nativeRegistryEntryUrl: entryUrl,
        exposureStrategy: expectedExposure,
        lazyResidentProfile,
        memorySkillEnabled: true,
        tokenFile: insideGroup(raw.tokenFile, `groups.${g}.tokenFile`),
        evidenceDir: insideGroup(raw.evidenceDir, `groups.${g}.evidenceDir`),
        extraConfig,
      },
    };
  }
  // 全部受管根两两不重叠（同组/跨组真实路径冲突；override 已 canonical）。
  const roots = [];
  for (const g of GROUPS) {
    roots.push([`${g}.profileRoot`, groups[g].profileRoot], [`${g}.skillRoot`, groups[g].skillRoot],
      [`${g}.sessionRoot`, groups[g].sessionRoot], [`${g}.storageRoot`, groups[g].storageRoot]);
    if (groups[g].adapter) roots.push([`${g}.adapterStateDir`, groups[g].adapter.stateDir]);
  }
  for (let i = 0; i < roots.length; i += 1) {
    for (let j = i + 1; j < roots.length; j += 1) {
      const [na, a] = roots[i]; const [nb, b] = roots[j];
      if (overlaps(a, b)) fail('path_safety', `受管根目录重叠/别名重合：${na}=${a} 与 ${nb}=${b}`);
    }
  }
  if (groups.A.adapter.sourceId === groups.B.adapter.sourceId) fail('spec', 'A/B sourceId 必须各自独立，不得复制一组配置');
  if (groups.A.adapter.coreUrl === groups.B.adapter.coreUrl) fail('spec', 'A/B coreUrl 必须各自独立（各自 Core 配置与 sourceBindings）');
  return {
    runId: spec.runId, testRoot, hostSkillRoots, groups, standard, inherited,
    adapterPackageDir, adapterPackageVersion,
    expectedWorkerState: spec.expectedWorkerState ?? 'paused_no_model',
  };
}

/* ------------------------------------------------------------------ */
/* 生成内容（纯函数构造，先全部进 staging 再提交）                      */
/* ------------------------------------------------------------------ */

const TESTROOT_MARKER = '.umcm-go-testroot.json';
const MANAGED_MARKER = '.umcm-go-managed.json';
const PROFILE_MANAGED_FILES = Object.freeze([
  'cordis.patch.yml', 'package.json', 'umcm-go-profile.json',
  'umcm-go-merge-instructions.json', 'umcm-core-source-bindings.json',
]);

function managedSkillNames(group, commonSkills) {
  return [...commonSkills.map((c) => c.name), ...(group === 'D' ? [] : [UMCM_SKILL_NAME])];
}

function buildGroupContents(ctx, grp, official, commonSkills, siblings) {
  const { runId, testRoot, hostSkillRoots, standard, inherited, adapterPackageDir, adapterPackageVersion } = ctx;
  const g = grp.group;
  const patchPath = join(grp.profileRoot, 'cordis.patch.yml');
  const packageJsonPath = join(grp.profileRoot, 'package.json');
  const bindingPath = join(grp.profileRoot, 'umcm-go-profile.json');
  const mergeInstructionsPath = join(grp.profileRoot, 'umcm-go-merge-instructions.json');
  const coreSourceBindingsPath = grp.adapter ? join(grp.profileRoot, 'umcm-core-source-bindings.json') : null;

  // HF11 实机 standard 形态的最小 patch 片段（顶层 insert 数组）。
  // 这是合并片段，不是全量 profile；宿主合成施工端 NOT_RUN。
  const insert = [
    {
      id: standard.sessionPersistence.id, name: standard.sessionPersistence.name,
      config: { [standard.sessionPersistence.rootConfigKey]: grp.sessionRoot },
    },
    {
      id: standard.storage.id, name: standard.storage.name,
      config: { [standard.storage.rootConfigKey]: grp.storageRoot },
    },
    {
      id: standard.presetId, name: standard.presetName,
      config: {
        plugins: [{
          id: standard.skillFilesystemId, name: standard.skillFilesystemName,
          config: {
            includeDefaultRoots: false,
            customSkillDirs: [grp.skillRoot, ...hostSkillRoots],
          },
        }],
      },
    },
  ];
  if (grp.adapter) {
    const cfg = {
      coreUrl: grp.adapter.coreUrl,
      stateDir: grp.adapter.stateDir,
      sourceId: grp.adapter.sourceId,
      host: 'dsh-go',
      profile: `${runId}-${g.toLowerCase()}`,
      memorySkillEnabled: true,
      exposureStrategy: grp.adapter.exposureStrategy,
      collaborativeEnabled: inherited.collaborativeEnabled,
      observationEnabled: inherited.observationEnabled,
      writePolicy: inherited.writePolicy,
      historyOriginalPolicy: inherited.historyOriginalPolicy,
      ...grp.adapter.extraConfig,
    };
    // HF14-03：B3 显式写 lazyResidentProfile=read_only；B4 省略维持旧 patch。
    if (grp.adapter.lazyResidentProfile === 'read_only') cfg.lazyResidentProfile = 'read_only';
    // A-full 无 anchor 时不写该键（full 不解析 native）；B 必有其一。
    if (grp.adapter.nativeRegistryHostAnchor) cfg.nativeRegistryHostAnchor = grp.adapter.nativeRegistryHostAnchor;
    if (grp.adapter.nativeRegistryEntryUrl) cfg.nativeRegistryEntryUrl = grp.adapter.nativeRegistryEntryUrl;
    if (grp.adapter.tokenFile) cfg.tokenFile = grp.adapter.tokenFile;
    if (grp.adapter.evidenceDir) cfg.evidenceDir = grp.adapter.evidenceDir;
    insert.push({ id: standard.adapterId, name: standard.adapterName, config: cfg });
  }
  const patchText = [
    `# Go 测试部署 patch 片段（HF13-03）：run=${runId} group=${g} version=${official.version}`,
    '# 最小合并片段，不是全量 profile：合并进已验证 standard 基线，保留其',
    '# preset/persona/model/permissions/会话能力；不得整文件覆盖旧 patch。',
    '# 宿主配置合成施工端未验证（NOT_RUN），Go 现场合成读取后再启用。',
    emitYaml([{ insert }]),
    '',
  ].join('\n');

  const packageJson = {
    name: `umcm-go-profile-${runId}-${g.toLowerCase()}`,
    private: true,
    dependencies: grp.adapter ? { 'umcm-dsh-go-adapter': `link:${adapterPackageDir}` } : {},
  };

  const binding = {
    schema: BINDING_SCHEMA,
    runId, group: g,
    productVersion: official.version,
    schemaVersion: official.schemaVersion,
    expectedWorkerState: ctx.expectedWorkerState,
    testRoot,
    groupRoot: grp.groupRoot,
    profileRoot: grp.profileRoot,
    skillRoot: grp.skillRoot,
    sessionRoot: grp.sessionRoot,
    storageRoot: grp.storageRoot,
    patchPath, packageJsonPath, mergeInstructionsPath,
    adapterPackageDir, adapterPackageVersion,
    hostSkillRoots,
    hostConfig: {
      presetId: standard.presetId, presetName: standard.presetName,
      skillFilesystemId: standard.skillFilesystemId,
      skillFilesystemName: standard.skillFilesystemName,
      adapterId: standard.adapterId, adapterName: standard.adapterName,
      sessionPersistence: standard.sessionPersistence, storage: standard.storage,
      includeDefaultRoots: false,
      hostSynthesis: 'NOT_RUN',
    },
    inherited,
    commonSkills: commonSkills.map((c) => ({ name: c.name, fileHashes: c.fileHashes })),
    officialSkill: {
      name: official.name, version: official.version, installed: g !== 'D',
      references: official.references, fileHashes: official.fileHashes,
      bodyCanonicalSha256: official.bodyCanonicalSha256,
    },
    adapter: grp.adapter ? {
      coreUrl: grp.adapter.coreUrl, stateDir: grp.adapter.stateDir,
      sourceId: grp.adapter.sourceId, sourceBindings: grp.adapter.sourceBindings,
      nativeRegistryHostAnchor: grp.adapter.nativeRegistryHostAnchor,
      nativeRegistryEntryUrl: grp.adapter.nativeRegistryEntryUrl,
      exposureStrategy: grp.adapter.exposureStrategy,
      lazyResidentProfile: grp.adapter.lazyResidentProfile, memorySkillEnabled: true,
      tokenFile: grp.adapter.tokenFile, evidenceDir: grp.adapter.evidenceDir,
    } : null,
    coreSourceBindingsPath,
    experimentLabel: experimentLabel(g, grp.adapter?.lazyResidentProfile ?? 'default'),
    expectedUmcmTools: expectedUmcmTools(g, grp.adapter?.lazyResidentProfile ?? 'default'),
    loaderCatalogTools: g === 'B'
      ? [...exposurePlanFor('B', grp.adapter.lazyResidentProfile).hiddenNames] : [],
    applicability: APPLICABILITY[g],
    siblings,
  };

  const mergeInstructions = {
    schema: MERGE_INSTRUCTIONS_SCHEMA,
    runId, group: g,
    hostSynthesis: 'NOT_RUN',
    warning: 'cordis.patch.yml 是最小合并片段，不能当全量 profile 覆盖；含 !!js/baseUrl 的宿主模板不得用自制 parser 整体重写。',
    steps: [
      '从已验证 standard 基线复制 profile 到本组 profileRoot 对应的宿主 profile 位置，先去除旧 UMCM Adapter 条目与旧 skill roots，保留原生工具/preset/persona/model route/权限/会话能力。',
      `把 cordis.patch.yml 的 insert 条目合并进基线：session-persistence-jsonl/storage-json 独立根、preset-standard 内 skill-filesystem（includeDefaultRoots=false，customSkillDirs 仅宿主内置根+本组 skillRoot）${grp.adapter ? '、顶层 umcm-dsh-go-adapter 条目' : '；D 组不加任何 Adapter 条目'}。不新增第二个 skill-filesystem，不覆盖整个 preset，不用全局 Skill/插件目录。`,
      grp.adapter
        ? `profile package.json 的 umcm-dsh-go-adapter dependency 用 link:${adapterPackageDir}（本轮正式包）。`
        : 'D 组 package.json 不得含 umcm-dsh-go-adapter dependency。',
      '模型/权限/write auth 短语/collaborative/observation 从 standard 基线继承并读回（见 inherited 期望值；短语与 token 不经生成器导出）。后台 worker 不启用（workerState=paused_no_model 为预期）。',
      '宿主合成/启动后跑 skill-binding-check preflight 并回传真实宿主证据；合成未验证前本片段标 NOT_RUN。',
    ],
    inherited,
    roots: {
      profileRoot: grp.profileRoot, skillRoot: grp.skillRoot,
      sessionRoot: grp.sessionRoot, storageRoot: grp.storageRoot,
      adapterStateDir: grp.adapter?.stateDir ?? null,
    },
  };

  const files = new Map([
    ['cordis.patch.yml', patchText],
    ['package.json', `${JSON.stringify(packageJson, null, 2)}\n`],
    ['umcm-go-profile.json', `${JSON.stringify(binding, null, 2)}\n`],
    ['umcm-go-merge-instructions.json', `${JSON.stringify(mergeInstructions, null, 2)}\n`],
  ]);
  if (grp.adapter) {
    files.set('umcm-core-source-bindings.json', `${JSON.stringify({
      _comment: '合并进本组 Core 数据根 config.json（与 collaborative 同级）；不是 Adapter 配置。',
      sourceBindings: grp.adapter.sourceBindings,
    }, null, 2)}\n`);
  }
  return { binding, files, patchPath, packageJsonPath, bindingPath, mergeInstructionsPath, coreSourceBindingsPath };
}

/* ------------------------------------------------------------------ */
/* 既有树 preflight：三组统一检查后才写；快照供提交前复核防置换。      */
/* ------------------------------------------------------------------ */

function readMarker(path, label) {
  const st = lstatOrNull(path);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) fail('path_safety', `${label} 不是普通文件（symlink/非常规），拒绝：${path}`);
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (e) { fail('path_safety', `${label} 不是合法 JSON，拒绝：${path}（${e.message}）`); }
}

function pathSignature(p) {
  const st = lstatOrNull(p);
  if (!st) return null;
  // 目录只核身份（dev/ino）：合法写入子项会改 mtime/size，不算置换；
  // 文件核全量元数据，防内容被换。
  if (st.isDirectory() && !st.isSymbolicLink()) return `${st.dev}:${st.ino}:dir`;
  return `${st.dev}:${st.ino}:${st.mtimeMs}:${st.size}:${st.isSymbolicLink() ? 'link' : 'file'}`;
}
function snapshotPath(map, p) { map.set(p, pathSignature(p)); }

/** 递归检查受管目录内部：拒 symlink/非常规文件，条目必须在白名单内。 */
function walkManagedDir(dir, allowedFiles, snapshot, label) {
  // allowedFiles: Set of relative file paths；目录由其前缀推导。
  const allowedDirs = new Set();
  for (const rel of allowedFiles) {
    let d = dirname(rel);
    while (d !== '.') { allowedDirs.add(d); d = dirname(d); }
  }
  const walk = (cur, relBase) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const p = join(cur, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      snapshotPath(snapshot, p);
      if (entry.isSymbolicLink()) {
        fail('path_safety', `${label} 内含 symlink，拒绝生成（写/删前阻断）：${p} -> ${realpathOrNull(p)}`);
      }
      if (entry.isDirectory()) {
        if (!allowedDirs.has(rel)) fail('path_safety', `${label} 含未受管目录，拒绝覆盖/删除：${p}`);
        walk(p, rel);
      } else if (entry.isFile()) {
        if (!allowedFiles.has(rel)) fail('path_safety', `${label} 含未受管文件，拒绝覆盖/删除：${p}`);
      } else {
        fail('path_safety', `${label} 含非常规文件，拒绝：${p}`);
      }
    }
  };
  walk(dir, '');
}

function preflightExistingTree(ctx, official, commonSkills) {
  const { runId, testRoot, groups } = ctx;
  const snapshot = new Map();
  snapshotPath(snapshot, testRoot);
  const testRootSt = lstatOrNull(testRoot);
  if (!testRootSt) return snapshot; // 全新根：提交阶段创建
  const entries = readdirSync(testRoot);
  if (entries.length > 0) {
    const marker = readMarker(join(testRoot, TESTROOT_MARKER), 'testRoot 受管 marker');
    if (!marker) {
      fail('path_safety', `testRoot 已存在且非空但无本轮受管 marker，拒绝在其内生成/清理（未受管目录/旧 profile/正式数据？换新独立 testRoot）：${testRoot}`);
    }
    if (marker.schema !== TESTROOT_MARKER_SCHEMA || marker.runId !== runId) {
      fail('path_safety', `testRoot 属其他 run（marker runId=${marker.runId}，本轮 ${runId}），拒绝覆盖：${testRoot}`);
    }
    for (const e of entries) {
      if (e !== TESTROOT_MARKER && e !== 'groups') {
        fail('path_safety', `testRoot 含未受管条目，拒绝生成：${join(testRoot, e)}`);
      }
    }
  }
  snapshotPath(snapshot, join(testRoot, TESTROOT_MARKER));
  const groupsDir = join(testRoot, 'groups');
  snapshotPath(snapshot, groupsDir);
  const groupsSt = lstatOrNull(groupsDir);
  if (groupsSt) {
    if (groupsSt.isSymbolicLink() || !groupsSt.isDirectory()) {
      fail('path_safety', `testRoot/groups 不是真实目录（symlink 重定向拒绝）：${groupsDir}`);
    }
    for (const e of readdirSync(groupsDir)) {
      if (!GROUPS.includes(e)) fail('path_safety', `testRoot/groups 含未受管条目，拒绝：${join(groupsDir, e)}`);
    }
  }
  for (const g of GROUPS) {
    const grp = groups[g];
    snapshotPath(snapshot, grp.groupRoot);
    const gst = lstatOrNull(grp.groupRoot);
    if (!gst) continue;
    if (gst.isSymbolicLink() || !gst.isDirectory()) {
      fail('path_safety', `${g} 组目录不是真实目录（symlink 重定向拒绝，外部文件不触碰）：${grp.groupRoot} -> ${realpathOrNull(grp.groupRoot)}`);
    }
    const marker = readMarker(join(grp.groupRoot, MANAGED_MARKER), `${g} 组受管 marker`);
    const groupEntries = readdirSync(grp.groupRoot);
    if (groupEntries.length > 0 && !marker) {
      fail('path_safety', `${g} 组目录已存在且非空但无受管 marker，拒绝覆盖/删除未受管内容：${grp.groupRoot}`);
    }
    if (marker && (marker.schema !== MANAGED_MARKER_SCHEMA || marker.runId !== runId || marker.group !== g)) {
      fail('path_safety', `${g} 组目录属其他 run/组（marker runId=${marker.runId} group=${marker.group}），拒绝覆盖：${grp.groupRoot}`);
    }
    snapshotPath(snapshot, join(grp.groupRoot, MANAGED_MARKER));
    // groupRoot 顶层条目白名单：marker + 各受管根的相对首段。
    const roots = [grp.profileRoot, grp.skillRoot, grp.sessionRoot, grp.storageRoot,
      ...(grp.adapter ? [grp.adapter.stateDir] : [])];
    const allowedTop = new Set([MANAGED_MARKER]);
    for (const r of roots) allowedTop.add(relative(grp.groupRoot, r).split(sep)[0]);
    for (const e of groupEntries) {
      if (!allowedTop.has(e)) fail('path_safety', `${g} 组目录含未受管条目，拒绝：${join(grp.groupRoot, e)}`);
    }
    // 各根：存在则必须真实目录；profile/skills 内部全量白名单+symlink 检查；
    // state/session/storage 内部是宿主运行数据，只查根自身、永不清理内部。
    for (const r of roots) {
      // 根的中间祖先（override 深层路径）逐段查 symlink。
      let cur = grp.groupRoot;
      for (const seg of relative(grp.groupRoot, r).split(sep)) {
        cur = join(cur, seg);
        snapshotPath(snapshot, cur);
        const st = lstatOrNull(cur);
        if (st && (st.isSymbolicLink() || !st.isDirectory())) {
          fail('path_safety', `受管根路径段不是真实目录（symlink 重定向拒绝）：${cur} -> ${realpathOrNull(cur)}`);
        }
      }
    }
    if (lstatOrNull(grp.profileRoot)) {
      const allowed = new Set(PROFILE_MANAGED_FILES.filter((f) => grp.adapter || f !== 'umcm-core-source-bindings.json'));
      // tokenFile 若落在 profileRoot 内是用户文件：允许存在但不触碰（须普通文件）。
      if (grp.adapter?.tokenFile && isInside(grp.adapter.tokenFile, grp.profileRoot)) {
        allowed.add(relative(grp.profileRoot, grp.adapter.tokenFile));
      }
      walkManagedDir(grp.profileRoot, allowed, snapshot, `${g} profileRoot`);
    }
    if (lstatOrNull(grp.skillRoot)) {
      const allowed = new Set();
      for (const c of commonSkills) for (const rel of c.files) allowed.add(`${c.name}/${rel}`);
      if (g !== 'D') for (const rel of official.files) allowed.add(`${UMCM_SKILL_NAME}/${rel}`);
      // D 的 skillRoot 若已有非受管 UMCM：白名单不含它 -> 在此报错不删。
      walkManagedDir(grp.skillRoot, allowed, snapshot, `${g} skillRoot`);
    }
    // tokenFile 本身不得是 symlink（指向根外凭据文件不读不写，但拒绝别名）。
    if (grp.adapter?.tokenFile) {
      snapshotPath(snapshot, grp.adapter.tokenFile);
      const tst = lstatOrNull(grp.adapter.tokenFile);
      if (tst?.isSymbolicLink()) fail('path_safety', `${g} tokenFile 是 symlink，拒绝：${grp.adapter.tokenFile}`);
    }
  }
  return snapshot;
}

function recheckSnapshot(snapshot) {
  for (const [p, sig] of snapshot) {
    const now = pathSignature(p);
    if (now !== sig) {
      fail('path_safety', `提交前复核发现路径已被置换/修改，拒绝继续（防检查-使用竞态）：${p}`);
    }
  }
}

/**
 * 生成三组受管产物。顺序：读源（只读）→ spec 校验 → 既有树 preflight
 * → staging 构造+核验 → 提交前复核快照 → 原子 rename 提交（旧受管
 * 产物进 staging 备份）→ 成功清 staging / 失败回滚。任一组失败不把
 * 部分组冒充完整生成（抛错且回滚本次全部提交）。
 */
export function generateGoProfiles(spec) {
  const official = readOfficialSkill(spec?.officialSkillDir ?? DEFAULT_OFFICIAL_SKILL_DIR);
  const commonSkills = readCommonSkills(spec ?? {});
  const ctx = validateSpec(spec, official, commonSkills);
  const { runId, testRoot, groups } = ctx;
  const snapshot = preflightExistingTree(ctx, official, commonSkills);

  const siblings = {};
  for (const g of GROUPS) siblings[g] = { profileRoot: groups[g].profileRoot, skillRoot: groups[g].skillRoot };
  const contents = {};
  for (const g of GROUPS) contents[g] = buildGroupContents(ctx, groups[g], official, commonSkills, siblings);

  // ---- staging（testRoot 内新建私有目录；testRoot 不存在时先建根+marker）----
  const createdDirs = [];
  const ensureDir = (dir) => {
    // 逐段创建：已存在段必须真实目录（preflight 已查，此处再防置换）。
    const rel = relative(testRoot, dir);
    let cur = testRoot;
    const segs = rel === '' ? [] : rel.split(sep);
    for (const seg of segs) {
      cur = join(cur, seg);
      const st = lstatOrNull(cur);
      if (!st) { mkdirSync(cur, { mode: 0o700 }); createdDirs.push(cur); }
      else if (st.isSymbolicLink() || !st.isDirectory()) {
        fail('path_safety', `生成路径段不是真实目录（symlink 重定向拒绝）：${cur}`);
      }
    }
  };
  let stagingDir = null;
  const ops = []; // 回滚记录：{target, backup|null}
  try {
    if (!lstatOrNull(testRoot)) {
      // testRoot 的祖先已 canonical 化；逐段创建缺失尾段并复核非 symlink。
      const { existingAncestor } = canonicalize(testRoot);
      let cur = existingAncestor;
      for (const seg of relative(existingAncestor, testRoot).split(sep).filter(Boolean)) {
        cur = join(cur, seg);
        if (!lstatOrNull(cur)) { mkdirSync(cur, { mode: 0o700 }); createdDirs.push(cur); }
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) fail('path_safety', `testRoot 路径段不是真实目录：${cur}`);
      }
      writeFileSync(join(testRoot, TESTROOT_MARKER),
        `${JSON.stringify({ schema: TESTROOT_MARKER_SCHEMA, runId, productVersion: official.version }, null, 2)}\n`,
        { encoding: 'utf8', flag: 'wx' });
      snapshotPath(snapshot, join(testRoot, TESTROOT_MARKER));
    } else if (!lstatOrNull(join(testRoot, TESTROOT_MARKER))) {
      writeFileSync(join(testRoot, TESTROOT_MARKER),
        `${JSON.stringify({ schema: TESTROOT_MARKER_SCHEMA, runId, productVersion: official.version }, null, 2)}\n`,
        { encoding: 'utf8', flag: 'wx' });
      snapshotPath(snapshot, join(testRoot, TESTROOT_MARKER));
    }
    snapshotPath(snapshot, testRoot); // 本次新建的根/marker 不算置换
    const stagingName = `.staging-${randomBytes(6).toString('hex')}`;
    stagingDir = join(testRoot, stagingName);
    mkdirSync(stagingDir, { mode: 0o700 });
    writeFileSync(join(stagingDir, '.umcm-staging.json'),
      `${JSON.stringify({ schema: 'umcm-go-staging/v1', runId, token: stagingName })}\n`, 'utf8');
    const backupDir = join(stagingDir, '.backup');
    mkdirSync(backupDir, { mode: 0o700 });

    // staging 内构造三组全部受管文件与 Skill 目录并核验 hash。
    for (const g of GROUPS) {
      const sGroup = join(stagingDir, g);
      mkdirSync(join(sGroup, 'profile'), { recursive: true, mode: 0o700 });
      mkdirSync(join(sGroup, 'skills'), { recursive: true, mode: 0o700 });
      for (const [name, text] of contents[g].files) {
        writeFileSync(join(sGroup, 'profile', name), text, 'utf8');
      }
      writeFileSync(join(sGroup, MANAGED_MARKER),
        `${JSON.stringify({ schema: MANAGED_MARKER_SCHEMA, runId, group: g, productVersion: official.version }, null, 2)}\n`,
        'utf8');
      for (const c of commonSkills) {
        for (const rel of c.files) {
          mkdirSync(dirname(join(sGroup, 'skills', c.name, rel)), { recursive: true });
          cpSync(join(c.sourceDir, rel), join(sGroup, 'skills', c.name, rel));
          if (sha256File(join(sGroup, 'skills', c.name, rel)) !== c.fileHashes[rel]) {
            fail('material', `staging 公共 Skill ${c.name}/${rel} hash 核验失败`);
          }
        }
      }
      if (g !== 'D') {
        for (const rel of official.files) {
          mkdirSync(dirname(join(sGroup, 'skills', UMCM_SKILL_NAME, rel)), { recursive: true });
          cpSync(join(official.dir, rel), join(sGroup, 'skills', UMCM_SKILL_NAME, rel));
          if (sha256File(join(sGroup, 'skills', UMCM_SKILL_NAME, rel)) !== official.fileHashes[rel]) {
            fail('material', `staging UMCM Skill ${rel} hash 核验失败`);
          }
        }
      }
    }

    // ---- 提交前复核：preflight 快照未被置换 ----
    recheckSnapshot(snapshot);

    let backupSeq = 0;
    const replacePath = (staged, target) => {
      const st = lstatOrNull(target);
      let backup = null;
      if (st) {
        if (st.isSymbolicLink()) fail('path_safety', `提交目标是 symlink，拒绝替换：${target}`);
        backup = join(backupDir, `${backupSeq += 1}`);
        renameSync(target, backup);
      }
      try {
        renameSync(staged, target);
      } catch (e) {
        if (backup) { try { renameSync(backup, target); } catch { /* 回滚阶段再报 */ } }
        throw e;
      }
      ops.push({ target, backup });
    };

    for (const g of GROUPS) {
      const grp = groups[g];
      ensureDir(grp.groupRoot);
      ensureDir(grp.profileRoot);
      ensureDir(grp.skillRoot);
      ensureDir(grp.sessionRoot);
      ensureDir(grp.storageRoot);
      if (grp.adapter) ensureDir(grp.adapter.stateDir);
      replacePath(join(stagingDir, g, MANAGED_MARKER), join(grp.groupRoot, MANAGED_MARKER));
      for (const name of contents[g].files.keys()) {
        replacePath(join(stagingDir, g, 'profile', name), join(grp.profileRoot, name));
      }
      for (const name of managedSkillNames(g, commonSkills)) {
        replacePath(join(stagingDir, g, 'skills', name), join(grp.skillRoot, name));
      }
    }
  } catch (e) {
    // 回滚本次提交：逆序恢复备份/移除新产物；只清本次 staging。
    const rollbackErrors = [];
    for (const op of [...ops].reverse()) {
      try {
        rmSync(op.target, { recursive: true, force: true });
        if (op.backup) renameSync(op.backup, op.target);
      } catch (re) { rollbackErrors.push(`${op.target}: ${re.message}`); }
    }
    for (const d of [...createdDirs].reverse()) {
      try { rmSync(d, { recursive: false, force: true }); } catch { /* 非空保留 */ }
    }
    if (stagingDir) cleanupStaging(testRoot, stagingDir);
    if (e instanceof GoProfileError && rollbackErrors.length === 0) throw e;
    fail('generate_failed',
      `生成失败并已回滚本次提交：${e.message}${rollbackErrors.length ? `；回滚异常：${rollbackErrors.join('；')}` : ''}`);
  }
  cleanupStaging(testRoot, stagingDir);

  const summary = {
    runId, testRoot, productVersion: official.version,
    hostSynthesis: 'NOT_RUN', groups: {},
  };
  for (const g of GROUPS) {
    const grp = groups[g];
    summary.groups[g] = {
      groupRoot: grp.groupRoot, profileRoot: grp.profileRoot, skillRoot: grp.skillRoot,
      sessionRoot: grp.sessionRoot, storageRoot: grp.storageRoot,
      adapterStateDir: grp.adapter?.stateDir ?? null,
      patchPath: contents[g].patchPath, bindingPath: contents[g].bindingPath,
      packageJsonPath: contents[g].packageJsonPath,
      mergeInstructionsPath: contents[g].mergeInstructionsPath,
      coreSourceBindingsPath: contents[g].coreSourceBindingsPath,
    };
  }
  return summary;
}

/** 只清本次创建且 marker 核验通过的 staging（testRoot 内 .staging-*）。 */
function cleanupStaging(testRoot, stagingDir) {
  if (!stagingDir) return;
  const rel = relative(testRoot, stagingDir);
  if (rel.startsWith('..') || !rel.startsWith('.staging-') || rel.includes(sep)) return;
  try {
    const marker = JSON.parse(readFileSync(join(stagingDir, '.umcm-staging.json'), 'utf8'));
    if (marker.schema !== 'umcm-go-staging/v1' || marker.token !== rel) return;
  } catch { return; }
  rmSync(stagingDir, { recursive: true, force: true });
}

/* ------------------------------------------------------------------ */
/* 校验器 + preflight                                                  */
/* ------------------------------------------------------------------ */

export function checkGoProfile(binding, hostEvidence = null) {
  const checks = [];
  const add = (id, status, detail) => checks.push({ id, status, detail });
  const pass = (id, detail) => add(id, 'PASS', detail);
  const failCheck = (id, detail) => add(id, 'FAIL', detail);
  const unknown = (id, detail) => add(id, 'UNKNOWN', detail);
  const na = (id, detail) => add(id, 'N/A', detail);
  const info = (id, detail) => add(id, 'INFO', detail);

  const group = binding?.group;
  const preflight = {
    schema: PREFLIGHT_SCHEMA,
    runId: binding?.runId ?? null,
    group: group ?? null,
    verdict: 'UNKNOWN',
    applicability: GROUPS.includes(group) ? APPLICABILITY[group] : null,
    // 停损范围：单组 FAIL/UNKNOWN 只停该组（B native 不满足只停 B，
    // A/D 独立继续），不因另一组 N/A/UNKNOWN 阻塞无关场景。
    blockingScope: GROUPS.includes(group) ? `${group}-only` : null,
    hostSynthesis: binding?.hostConfig?.hostSynthesis ?? 'NOT_RUN',
    effectiveRoots: [],
    catalog: null,
    skillBodyHash: {
      diskCanonicalSha256: null,
      officialCanonicalSha256: binding?.officialSkill?.bodyCanonicalSha256 ?? null,
      hostCanonicalSha256: null,
      note: '磁盘 hash 只证明物料正确，不能算 native 已加载；hostCanonicalSha256 只能来自真实宿主正文证据。',
    },
    refs: (binding?.officialSkill?.references ?? []).map((rel) => ({
      path: rel,
      diskSha256: binding?.officialSkill?.fileHashes?.[rel] ?? null,
      hostRealpath: null, hostReadable: null,
    })),
    actualSchema: {
      expectedUmcmToolNames: binding?.expectedUmcmTools ?? [],
      umcmToolNames: null, schemaHash: null,
      commonToolDefinitions: null, commonToolHash: null, commonCatalog: null,
    },
    captureGaps: [],
    resolverMode: null,
    exposure: {
      requested: binding?.adapter?.exposureStrategy ?? null,
      lazyResidentProfile: binding?.adapter?.lazyResidentProfile ?? null,
      experimentLabel: binding?.experimentLabel
        ?? experimentLabel(group, binding?.adapter?.lazyResidentProfile ?? 'default'),
      effective: null, fallbackReason: null,
    },
    core: { url: binding?.adapter?.coreUrl ?? null, version: null },
    adapter: {
      version: null, stateDir: binding?.adapter?.stateDir ?? null,
      nativeRegistryHostAnchor: binding?.adapter?.nativeRegistryHostAnchor ?? null,
      nativeRegistryEntryUrl: binding?.adapter?.nativeRegistryEntryUrl ?? null,
    },
    schemaVersion: binding?.schemaVersion ?? null,
    productVersion: binding?.productVersion ?? null,
    source: {
      sourceId: binding?.adapter?.sourceId ?? null,
      sourceBindingsAdapterSourceId: binding?.adapter?.sourceBindings?.adapterSourceId ?? null,
    },
    workerState: null,
    checks, failures: [], unknowns: [],
  };

  if (!binding || binding.schema !== BINDING_SCHEMA || !GROUPS.includes(group)) {
    failCheck('binding', `binding 不是 ${BINDING_SCHEMA} 或 group 非法，无法判定`);
    return finish(preflight);
  }
  pass('binding', `run=${binding.runId} group=${group} version=${binding.productVersion}`);
  const hc = binding.hostConfig ?? null; // HF13 binding 才有；旧 binding 走兼容判定
  if (hc) {
    info('host-synthesis', '宿主配置合成施工端 NOT_RUN：patch 为最小合并片段，须 Go 现场按 standard 基线合成读取后以真实证据判定，不以 YAML/JSON 读回冒充 DSH 合成');
  }

  /* ---- patch 与 active roots ---- */
  let entries = [];
  let declaredRoots = null;
  if (!existsSync(binding.patchPath)) {
    failCheck('patch', `cordis.patch.yml 不存在：${binding.patchPath}`);
  } else {
    try {
      entries = extractPatchEntries(parsePatchYaml(readFileSync(binding.patchPath, 'utf8')));
      const sfNames = new Set([hc?.skillFilesystemName ?? '@deepseek-ai/dsh-skill-filesystem', 'skill-filesystem']);
      const sf = entries.filter(({ entry }) => sfNames.has(entry.name));
      if (sf.length !== 1) {
        failCheck('patch', `skill-filesystem 条目必须恰好 1 个（不新增第二个），实际 ${sf.length}`);
      } else {
        const { entry, container } = sf[0];
        if (hc && entry.id !== hc.skillFilesystemId) {
          failCheck('patch', `skill-filesystem id=${entry.id}，预期 ${hc.skillFilesystemId}（standard preset 内实际 id）`);
        }
        if (hc && entry.name !== hc.skillFilesystemName) {
          failCheck('patch', `skill-filesystem name=${entry.name}，预期 ${hc.skillFilesystemName}`);
        }
        if (hc && (!container || container.id !== hc.presetId)) {
          failCheck('patch', `skill-filesystem 必须位于 ${hc.presetId} 的 config.plugins 内，实际容器=${container?.id ?? '顶层'}`);
        }
        if (entry.config?.includeDefaultRoots !== false) {
          failCheck('patch', `skill-filesystem includeDefaultRoots=${JSON.stringify(entry.config?.includeDefaultRoots)}，必须显式 false（默认根开启会带入全局/旧 Skill，D 无法干净关闭）`);
        }
        if (!Array.isArray(entry.config?.customSkillDirs)) {
          failCheck('patch', 'skill-filesystem config.customSkillDirs 不是列表');
        } else {
          declaredRoots = entry.config.customSkillDirs.map(String);
          if (!checks.some((c) => c.id === 'patch' && c.status === 'FAIL')) {
            pass('patch', `preset 内 skill-filesystem includeDefaultRoots=false customSkillDirs=${JSON.stringify(declaredRoots)}`);
          }
        }
      }
      if (hc) {
        const presets = entries.filter(({ entry }) => entry.id === hc.presetId);
        if (presets.length !== 1) failCheck('patch', `${hc.presetId} 条目必须恰好 1 个，实际 ${presets.length}`);
        for (const [label, plug, root] of [
          ['session-persistence', hc.sessionPersistence, binding.sessionRoot],
          ['storage', hc.storage, binding.storageRoot],
        ]) {
          const found = entries.filter(({ entry }) => entry.id === plug.id);
          if (found.length !== 1) failCheck('patch', `${label} 条目（id=${plug.id}）必须恰好 1 个，实际 ${found.length}`);
          else if (found[0].entry.config?.[plug.rootConfigKey] !== root) {
            failCheck('patch', `${label} 独立根 config.${plug.rootConfigKey}=${JSON.stringify(found[0].entry.config?.[plug.rootConfigKey])}，与绑定 ${root} 不一致（三组 session/storage 须隔离）`);
          }
        }
      }
    } catch (e) {
      failCheck('patch', `cordis.patch.yml 无法按支持子集解析：${e.message}`);
    }
  }

  const expectedRoots = [binding.skillRoot, ...(binding.hostSkillRoots ?? [])];
  const siblingRoots = Object.entries(binding.siblings ?? {})
    .filter(([g]) => g !== group).map(([g, s]) => [g, s.skillRoot]);
  if (declaredRoots) {
    const declaredReal = declaredRoots.map((r) => realpathOrNull(r));
    declaredRoots.forEach((r, i) => {
      if (!existsSync(r) || !statSync(r).isDirectory()) {
        failCheck('active-roots', `customSkillDirs[${i}] 无效 root（不存在/非目录）：${r}`);
      }
    });
    const seenReal = new Set();
    declaredReal.forEach((rp, i) => {
      if (rp && seenReal.has(rp)) failCheck('active-roots', `customSkillDirs 重复入口（realpath 相同）：${declaredRoots[i]} -> ${rp}`);
      if (rp) seenReal.add(rp);
    });
    for (const r of declaredRoots) {
      const rp = realpathOrNull(r);
      const matchExpected = expectedRoots.some((e) => resolve(e) === resolve(r) || (rp && realpathOrNull(e) === rp));
      if (!matchExpected) {
        const sibling = siblingRoots.find(([, s]) => resolve(s) === resolve(r) || (rp && realpathOrNull(s) === rp));
        failCheck('active-roots', sibling
          ? `customSkillDirs 指向其他组（${sibling[0]}）的 skillRoot，跨组污染：${r}`
          : `customSkillDirs 含非本轮预期 root（旧 profile/旧产品残留？）：${r}`);
      }
    }
    for (const e of expectedRoots) {
      const present = declaredRoots.some((r) => resolve(r) === resolve(e)
        || (realpathOrNull(r) && realpathOrNull(r) === realpathOrNull(e)));
      if (!present) failCheck('active-roots', `预期 root 未出现在 customSkillDirs（落盘但不会被加载）：${e}`);
    }
    if (!checks.some((c) => c.id === 'active-roots' && c.status === 'FAIL')) {
      pass('active-roots', 'active roots 与本组 skillRoot + 宿主内置根一致（realpath 核对）');
    }
    try {
      if (lstatSync(binding.skillRoot).isSymbolicLink()) {
        failCheck('active-roots', `本组 skillRoot 是 symlink，拒绝（错误 symlink 可指向别组/旧目录）：${binding.skillRoot} -> ${realpathOrNull(binding.skillRoot)}`);
      }
    } catch { failCheck('active-roots', `本组 skillRoot 不存在：${binding.skillRoot}`); }

    preflight.effectiveRoots = declaredRoots.map((r) => ({
      declared: r,
      realpath: realpathOrNull(r),
      role: resolve(r) === resolve(binding.skillRoot) ? 'own'
        : (binding.hostSkillRoots ?? []).some((h) => resolve(h) === resolve(r)) ? 'host' : 'unexpected',
      skills: scanSkillRoot(r).map((s) => s.name ?? `(残留:${s.dir})`),
    }));
    // duplicate Skill：同名 Skill 出现在多个 active root 时发现结果不确定。
    const nameCount = new Map();
    for (const r of preflight.effectiveRoots) {
      for (const n of r.skills) if (!n.startsWith('(残留')) nameCount.set(n, (nameCount.get(n) ?? 0) + 1);
    }
    for (const [n, c] of nameCount) {
      if (c > 1) failCheck('skill-discovery', `duplicate Skill：${n} 在 active roots 中出现 ${c} 次（旧根/宿主根与本组入口重复）`);
    }
  }

  /* ---- Skill 发现面（磁盘） ---- */
  const ownSkills = scanSkillRoot(binding.skillRoot);
  const expectedOwn = new Set([
    ...(binding.commonSkills ?? []).map((c) => c.name),
    ...(group === 'D' ? [] : [UMCM_SKILL_NAME]),
  ]);
  for (const s of ownSkills) {
    if (s.stray) failCheck('skill-discovery', `本组 skillRoot 含残留条目（${s.stray}）：${s.dir}`);
    else if (!expectedOwn.has(s.name)) {
      failCheck('skill-discovery', s.name === UMCM_SKILL_NAME
        ? `D 组 skillRoot 含可发现的 UMCM Skill（native 未关）：${s.dir}`
        : `本组 skillRoot 含预期外 Skill（旧目录残留？）：${s.name} @ ${s.dir}`);
    } else if (s.isSymlink) {
      failCheck('skill-discovery', `本组 Skill 入口是 symlink，拒绝（须为本轮复制的真实目录）：${s.dir} -> ${s.realpath}`);
    }
  }
  for (const name of expectedOwn) {
    if (!ownSkills.some((s) => s.name === name)) failCheck('skill-discovery', `本组 skillRoot 缺预期 Skill：${name}`);
  }
  for (const h of binding.hostSkillRoots ?? []) {
    for (const s of scanSkillRoot(h)) {
      if (s.name === UMCM_SKILL_NAME) {
        failCheck('skill-discovery', `宿主自带根含 UMCM Skill（${group === 'D' ? 'D catalog 将含 UMCM' : '与本组入口重复'}）：${s.dir}`);
      }
    }
  }
  if (declaredRoots) {
    for (const r of declaredRoots) {
      if (resolve(r) === resolve(binding.skillRoot)) continue;
      if ((binding.hostSkillRoots ?? []).some((h) => resolve(h) === resolve(r))) continue;
      if (scanSkillRoot(r).some((s) => s.name === UMCM_SKILL_NAME)) {
        failCheck('skill-discovery', `非预期 root 含 UMCM Skill，宿主将从此处发现（旧版/跨组正文）：${r}`);
      }
    }
  }
  if (!checks.some((c) => c.id === 'skill-discovery' && c.status === 'FAIL')) {
    pass('skill-discovery', group === 'D'
      ? 'D 组 active roots 无可发现 UMCM Skill；公共 Skill 集合与基线一致'
      : '本组恰好一个 UMCM 入口且为真实目录；公共 Skill 集合与基线一致；宿主内置根无 UMCM');
  }

  /* ---- 九文件物料（磁盘 hash ≠ 已加载） ---- */
  if (group !== 'D') {
    const umcmDir = join(binding.skillRoot, UMCM_SKILL_NAME);
    let diskFiles = [];
    try { diskFiles = listFilesRecursive(umcmDir); }
    catch (e) { failCheck('skill-material', e.message); }
    const expectedFiles = Object.keys(binding.officialSkill.fileHashes).sort();
    if (JSON.stringify(diskFiles) !== JSON.stringify(expectedFiles)) {
      failCheck('skill-material', `UMCM Skill 文件集不是官方九文件：实际 [${diskFiles.join(', ')}]`);
    } else {
      let hashOk = true;
      for (const rel of expectedFiles) {
        const actual = sha256File(join(umcmDir, rel));
        if (actual !== binding.officialSkill.fileHashes[rel]) {
          hashOk = false;
          failCheck('skill-material', `${rel} hash 与本轮官方物料不一致（旧版残留？）：${actual} != ${binding.officialSkill.fileHashes[rel]}`);
        }
      }
      const fm = parseSkillFrontmatter(readFileSync(join(umcmDir, 'SKILL.md'), 'utf8'));
      if (fm.name !== UMCM_SKILL_NAME || fm.version !== binding.officialSkill.version) {
        hashOk = false;
        failCheck('skill-material', `SKILL.md frontmatter name/version 不符：${fm.name}/${fm.version}，预期 ${UMCM_SKILL_NAME}/${binding.officialSkill.version}`);
      }
      preflight.skillBodyHash.diskCanonicalSha256 = canonicalSkillHash(readFileSync(join(umcmDir, 'SKILL.md'), 'utf8'));
      if (hashOk) pass('skill-material', `九文件 hash 与本轮官方物料一致（版本 ${binding.officialSkill.version}）；仅证明物料，不证明已加载`);
    }
  } else if (existsSync(join(binding.skillRoot, UMCM_SKILL_NAME))) {
    failCheck('skill-material', `D 组 skillRoot 仍有 UMCM Skill 目录：${join(binding.skillRoot, UMCM_SKILL_NAME)}`);
  } else {
    pass('skill-material', 'D 组无 UMCM Skill 物料');
  }
  for (const c of binding.commonSkills ?? []) {
    const dir = join(binding.skillRoot, c.name);
    let files = [];
    try { files = listFilesRecursive(dir); } catch (e) { failCheck('common-skills', e.message); continue; }
    if (JSON.stringify(files) !== JSON.stringify(Object.keys(c.fileHashes).sort())) {
      failCheck('common-skills', `公共 Skill ${c.name} 文件集与基线不一致`);
      continue;
    }
    for (const rel of files) {
      if (sha256File(join(dir, rel)) !== c.fileHashes[rel]) {
        failCheck('common-skills', `公共 Skill ${c.name}/${rel} hash 与基线不一致（三组公共集合须一致）`);
      }
    }
  }
  if ((binding.commonSkills ?? []).length
    && !checks.some((c) => c.id === 'common-skills' && c.status === 'FAIL')) {
    pass('common-skills', `公共非 UMCM Skill ${(binding.commonSkills).length} 个与基线一致`);
  }

  /* ---- Adapter 配置面 ---- */
  const adapterNames = new Set([hc?.adapterName ?? 'umcm-dsh-go-adapter', 'umcm-dsh-go']);
  const adapterEntries = entries.filter(({ entry }) => adapterNames.has(entry.name)
    || (hc && entry.id === hc.adapterId));
  if (group === 'D') {
    if (adapterEntries.length) failCheck('adapter-config', 'D 组 patch 含 UMCM Adapter 条目（须完全关闭）');
    const patchText = existsSync(binding.patchPath) ? readFileSync(binding.patchPath, 'utf8') : '';
    if (/memorySkillEnabled/.test(patchText)) failCheck('adapter-config', 'D 组 patch 含 memorySkillEnabled/short guidance 配置');
    if (!checks.some((c) => c.id === 'adapter-config' && c.status === 'FAIL')) {
      pass('adapter-config', 'D 组无 UMCM Adapter、无 short guidance 配置');
    }
  } else if (adapterEntries.length !== 1) {
    failCheck('adapter-config', `UMCM Adapter 条目必须恰好 1 个，实际 ${adapterEntries.length}`);
  } else {
    const { entry } = adapterEntries[0];
    const cfg = entry.config ?? {};
    let ok = true;
    if (hc && (entry.id !== hc.adapterId || entry.name !== hc.adapterName)) {
      ok = false;
      failCheck('adapter-config', `Adapter id/name=${entry.id}/${entry.name}，预期 ${hc.adapterId}/${hc.adapterName}（顶层 insert 真实条目，不是名字相似的新插件）`);
    }
    const expect = {
      coreUrl: binding.adapter.coreUrl,
      stateDir: binding.adapter.stateDir,
      sourceId: binding.adapter.sourceId,
      exposureStrategy: binding.adapter.exposureStrategy,
      memorySkillEnabled: true,
    };
    if (binding.inherited) {
      expect.collaborativeEnabled = binding.inherited.collaborativeEnabled;
      expect.observationEnabled = binding.inherited.observationEnabled;
      expect.writePolicy = binding.inherited.writePolicy;
    }
    for (const [k, v] of Object.entries(expect)) {
      if (cfg[k] !== v) { ok = false; failCheck('adapter-config', `Adapter config.${k}=${JSON.stringify(cfg[k])}，与绑定 ${JSON.stringify(v)} 不一致`); }
    }
    // HF14-03 lazyResidentProfile：B3 绑定 read_only 配置必须一致；
    // B4/A 绑定 default 配置省略或 default 均可，read_only 冒出判冲突。
    {
      const boundProfile = binding.adapter.lazyResidentProfile ?? 'default';
      const actualProfile = cfg.lazyResidentProfile ?? 'default';
      if (actualProfile !== boundProfile) {
        ok = false;
        failCheck('adapter-config', `Adapter config.lazyResidentProfile=${JSON.stringify(cfg.lazyResidentProfile)}，与绑定 ${boundProfile} 不一致`);
      }
    }
    // anchor/entryUrl：绑定有则配置必须一致；绑定无（A-full）配置不得冒出。
    for (const k of ['nativeRegistryHostAnchor', 'nativeRegistryEntryUrl']) {
      const bound = binding.adapter[k] ?? null;
      const actual = cfg[k] ?? null;
      if (bound !== actual) {
        ok = false;
        failCheck('adapter-config', `Adapter config.${k}=${JSON.stringify(actual)}，与绑定 ${JSON.stringify(bound)} 不一致`);
      }
    }
    if ('token' in cfg) { ok = false; failCheck('adapter-config', 'Adapter config 含明文 token（只允许 tokenFile）'); }
    if (!existsSync(binding.adapter.stateDir)) { ok = false; failCheck('adapter-config', `Adapter stateDir 不存在：${binding.adapter.stateDir}`); }
    try {
      const frag = JSON.parse(readFileSync(binding.coreSourceBindingsPath, 'utf8'));
      if (frag.sourceBindings?.adapterSourceId !== binding.adapter.sourceId) {
        ok = false;
        failCheck('adapter-config', `Core sourceBindings.adapterSourceId=${frag.sourceBindings?.adapterSourceId} 与实际 sourceId=${binding.adapter.sourceId} 不一致`);
      }
    } catch (e) {
      ok = false;
      failCheck('adapter-config', `Core sourceBindings 片段不可读：${binding.coreSourceBindingsPath}（${e.message}）`);
    }
    if (ok) pass('adapter-config', `Adapter 配置与绑定一致（exposure=${binding.adapter.exposureStrategy}，sourceBindings 对齐 sourceId，继承开关读回一致）`);
  }

  /* ---- package.json link dependency（HF13 binding） ---- */
  if (hc && binding.packageJsonPath) {
    try {
      const pkg = JSON.parse(readFileSync(binding.packageJsonPath, 'utf8'));
      const dep = pkg.dependencies?.['umcm-dsh-go-adapter'] ?? null;
      if (group === 'D') {
        if (dep !== null) failCheck('package-link', `D 组 package.json 含 umcm-dsh-go-adapter dependency：${dep}`);
        else pass('package-link', 'D 组 package.json 无 Adapter dependency');
      } else if (dep !== `link:${binding.adapterPackageDir}`) {
        failCheck('package-link', `package.json umcm-dsh-go-adapter dependency=${JSON.stringify(dep)}，预期 link:${binding.adapterPackageDir}（本轮正式包）`);
      } else {
        pass('package-link', `package.json link dependency 指向本轮正式包（version=${binding.adapterPackageVersion ?? '未记录'}）`);
      }
    } catch (e) {
      failCheck('package-link', `profile package.json 不可读：${binding.packageJsonPath}（${e.message}）`);
    }
  }

  /* ---- 真实消费端（Go 证据；适用性矩阵判定） ---- */
  checkHostEvidence(binding, hostEvidence, preflight, { pass, failCheck, unknown, na, info });
  return finish(preflight);
}

function finish(preflight) {
  preflight.failures = preflight.checks.filter((c) => c.status === 'FAIL');
  preflight.unknowns = preflight.checks.filter((c) => c.status === 'UNKNOWN');
  // N/A（明确不适用）与 INFO（capture 不足单列/NOT_RUN）不计失败。
  preflight.verdict = preflight.failures.length ? 'FAIL'
    : preflight.unknowns.length ? 'UNKNOWN' : 'PASS';
  return preflight;
}

function catalogNames(evidence) {
  const raw = evidence?.catalog?.available_skills ?? evidence?.catalog?.availableSkills
    ?? evidence?.available_skills ?? evidence?.availableSkills;
  if (!Array.isArray(raw)) return null;
  return raw.map((e) => (typeof e === 'string' ? e : e?.name)).filter((n) => typeof n === 'string');
}

/**
 * status 字段归一：依真实形状读，不臆造路径。
 *  - 证据合同扁平形：{coreVersion, adapterVersion, schema|schemaVersion, sourceId, workerState}
 *  - umcm_status summary：{sourceId, protocol:{schemaVersion},
 *    capabilities:{extraction:{workerState}}}
 *  - umcm_status diagnostics：{sourceId, diagnostics:{coreStatus:{schemaVersion, workerState}}}
 *  - Core /v1/status（buildStatus）：{schemaVersion:'008', workerState,
 *    sources:[{sourceId,host,profile}]}
 */
function extractStatus(binding, evidence) {
  const s = evidence?.status;
  if (!s || typeof s !== 'object') return null;
  const coreStatus = s.diagnostics?.coreStatus ?? s.coreStatus ?? null;
  let sourceId = s.sourceId ?? null;
  if (sourceId === null && Array.isArray(s.sources)) {
    const want = binding.adapter?.sourceId;
    sourceId = s.sources.some((x) => x?.sourceId === want)
      ? want
      : (s.sources[0]?.sourceId ?? null);
  }
  return {
    raw: s,
    coreVersion: s.coreVersion ?? s.versions?.core ?? null,
    adapterVersion: s.adapterVersion ?? s.versions?.adapter ?? null,
    schema: s.schema ?? s.schemaVersion ?? s.protocol?.schemaVersion
      ?? coreStatus?.schemaVersion ?? s.storage?.schemaVersion ?? null,
    sourceId,
    workerState: s.workerState ?? s.capabilities?.extraction?.workerState
      ?? coreStatus?.workerState ?? s.extract?.workerState ?? null,
  };
}

const NON_NATIVE_RESOLVER_MODES = new Set(['injected', 'mock', 'fallback', 'static', 'none']);

function checkHostEvidence(binding, evidence, preflight, { pass, failCheck, unknown, na, info }) {
  const group = binding.group;
  const matrix = APPLICABILITY[group];
  if (!evidence) {
    unknown('host-catalog', '无真实宿主 catalog 证据（available_skills 未回传）：UNKNOWN，不得读安装文件冒充');
    unknown('host-skill-body', group === 'D'
      ? '无 D 组「读取 UMCM Skill 应失败」宿主证据：UNKNOWN'
      : '无真实宿主 skill 正文/Base directory 证据：UNKNOWN（磁盘 hash≠已加载）');
    if (matrix.refs === 'required') unknown('host-refs', '无 references 真实读取证据：UNKNOWN');
    else na('host-refs', 'D 组无 UMCM Skill，references 不适用（N/A）');
    unknown('host-tools', '无 agent-visible 工具名单证据：UNKNOWN');
    if (matrix.exposure === 'required') unknown('host-exposure', '无 exposure requested/effective 证据：UNKNOWN');
    else na('host-exposure', 'D 组无 Adapter，exposure 不适用（N/A）');
    if (matrix.resolver === 'required') unknown('host-resolver', '无 B 组 native resolver/身份证据：UNKNOWN');
    else na('host-resolver', group === 'A' ? 'A-full 不解析 native，resolverMode 不适用（N/A）' : 'D 组无 Adapter，resolver 不适用（N/A）');
    if (matrix.status === 'required') unknown('host-status', '无 Core/Adapter/schema/source/workerState 证据：UNKNOWN');
    else na('host-status', 'D 组无 Core/Adapter，status/workerState 不适用（N/A，不要求不存在的 worker）');
    preflight.captureGaps.push('common-surface', 'environment');
    return;
  }
  if (evidence.schema !== HOST_EVIDENCE_SCHEMA) {
    failCheck('host-evidence', `宿主证据 schema 不是 ${HOST_EVIDENCE_SCHEMA}：${evidence.schema}`);
    return;
  }
  if (evidence.runId !== binding.runId || evidence.group !== group) {
    failCheck('host-evidence', `宿主证据身份不符（run=${evidence.runId} group=${evidence.group}，预期 run=${binding.runId} group=${group}）：其他 run/组证据不能证明本组`);
    return;
  }
  pass('host-evidence', `宿主证据身份绑定 run=${evidence.runId} group=${group}${evidence.agentId ? ` agent=${evidence.agentId}` : ''}`);

  // catalog（矩阵：A/B 恰好一个 UMCM；D 必须无 UMCM）
  const catalog = catalogNames(evidence);
  preflight.catalog = catalog;
  if (catalog === null) {
    unknown('host-catalog', '宿主证据缺 catalog.available_skills：UNKNOWN');
  } else {
    preflight.actualSchema.commonCatalog = catalog.filter((n) => n !== UMCM_SKILL_NAME).sort();
    const umcmCount = catalog.filter((n) => n === UMCM_SKILL_NAME).length;
    const dupes = catalog.filter((n, i) => catalog.indexOf(n) !== i);
    if (dupes.length) failCheck('host-catalog', `catalog 含 duplicate Skill：${[...new Set(dupes)].join(', ')}`);
    if (group === 'D' && umcmCount !== 0) failCheck('host-catalog', `D 组 catalog 仍含 UMCM Skill（${umcmCount} 项）：native discovery 未关，受影响对照阻断`);
    else if (group !== 'D' && umcmCount !== 1) failCheck('host-catalog', `${group} 组 catalog 中 UMCM Skill 必须恰好 1 项，实际 ${umcmCount}`);
    else if (!dupes.length) pass('host-catalog', `catalog available_skills 共 ${catalog.length} 项，UMCM ${umcmCount} 项，符合 ${group} 组预期`);
    for (const c of binding.commonSkills ?? []) {
      if (!catalog.includes(c.name)) failCheck('host-catalog', `catalog 缺公共 Skill ${c.name}（三组公共集合须一致）`);
    }
  }

  // skill 正文 / references / D 读取失败（比对 host 返回正文，非安装文件）
  const ownUmcmDir = join(binding.skillRoot, UMCM_SKILL_NAME);
  if (group === 'D') {
    const failure = evidence.skillReadFailure;
    if (evidence.skillRead?.body || evidence.skillRead?.baseDirectory) {
      failCheck('host-skill-body', 'D 组宿主证据含 UMCM Skill 正文/Base directory：native 未关（N/A 项意外非空，冲突）');
    } else if (!failure) {
      unknown('host-skill-body', 'D 组缺「正常读取 UMCM Skill 应失败」的宿主证据：UNKNOWN');
    } else if (failure.attempted !== true || failure.ok !== false) {
      failCheck('host-skill-body', `D 组 UMCM Skill 读取未按预期失败：attempted=${failure.attempted} ok=${failure.ok}`);
    } else {
      pass('host-skill-body', `D 组正常读取 UMCM Skill 失败（${failure.error ?? '无错误文本'}），且 catalog 无该项须同时成立`);
    }
    na('host-refs', 'D 组无 UMCM Skill，references 不适用（N/A）');
  } else {
    const read = evidence.skillRead;
    if (!read) {
      unknown('host-skill-body', '缺真实宿主 skill 正文证据（skillRead）：UNKNOWN（磁盘 hash≠已加载）');
      unknown('host-refs', '缺 references 真实读取证据：UNKNOWN');
    } else {
      let body = typeof read.body === 'string' ? read.body : null;
      let baseDir = read.baseDirectory ?? null;
      if (body) {
        const m = /^Base directory:\s*(.+)\n/.exec(body.replace(/\r\n?/g, '\n'));
        if (m) { baseDir = baseDir ?? m[1].trim(); body = body.replace(/\r\n?/g, '\n').slice(m[0].length); }
      }
      if (!baseDir) unknown('host-skill-body', 'skillRead 缺 baseDirectory：UNKNOWN');
      else if (realpathOrNull(baseDir) !== realpathOrNull(ownUmcmDir)) {
        failCheck('host-skill-body', `宿主实际 Base directory 不是本组 UMCM 目录：${baseDir}（realpath=${realpathOrNull(baseDir)}），预期 ${ownUmcmDir}——旧版/跨组正文，受影响尝试 INVALID，先修配置重做`);
      } else pass('host-skill-body', `Base directory 属本组：${baseDir}`);
      const hostHash = body ? canonicalSkillHash(body)
        : (typeof read.bodySha256Canonical === 'string' ? read.bodySha256Canonical : null);
      preflight.skillBodyHash.hostCanonicalSha256 = hostHash;
      if (!hostHash) unknown('host-skill-body', 'skillRead 缺 body/bodySha256Canonical：UNKNOWN');
      else if (hostHash !== binding.officialSkill.bodyCanonicalSha256) {
        failCheck('host-skill-body', `宿主正文 canonical hash 与本轮官方正文不一致：${hostHash} != ${binding.officialSkill.bodyCanonicalSha256}（实际加载的不是本轮正文）`);
      } else pass('host-skill-body', '宿主正文 canonical hash 与本轮官方正文一致');
      const refs = read.references;
      if (!Array.isArray(refs)) {
        unknown('host-refs', 'skillRead 缺 references 真实读取证据：UNKNOWN');
      } else {
        const byPath = new Map(refs.map((r) => [r.path, r]));
        let ok = true;
        for (const rel of binding.officialSkill.references) {
          const r = byPath.get(rel);
          const slot = preflight.refs.find((x) => x.path === rel);
          if (!r) { ok = false; failCheck('host-refs', `references 缺 ${rel} 的真实读取证据`); continue; }
          if (slot) { slot.hostRealpath = r.realpath ?? null; slot.hostReadable = r.readable ?? null; }
          if (r.readable !== true) { ok = false; failCheck('host-refs', `${rel} 经正常 read 路径不可读`); }
          const rp = r.realpath ? realpathOrNull(r.realpath) : null;
          if (!rp || !isInside(rp, realpathOrNull(ownUmcmDir) ?? ownUmcmDir)) {
            ok = false;
            failCheck('host-refs', `${rel} realpath 不属本组 UMCM 目录：${r.realpath}`);
          }
          if (r.sha256 && r.sha256 !== binding.officialSkill.fileHashes[rel]) {
            ok = false;
            failCheck('host-refs', `${rel} 宿主读取 hash 与官方物料不一致`);
          }
        }
        for (const r of refs) {
          if (!binding.officialSkill.references.includes(r.path)) {
            ok = false;
            failCheck('host-refs', `references 含预期外项：${r.path}`);
          }
        }
        if (ok) pass('host-refs', '7 references 经正常 read 路径可读且 realpath 属本组');
      }
    }
  }

  // agent-visible 工具（按名精确集合；B 初始名单须 loader 前固化）
  const toolNames = evidence.tools?.umcmToolNames ?? evidence.tools?.actualUmcmToolNames
    ?? evidence.umcmToolNames;
  if (!Array.isArray(toolNames)) {
    unknown('host-tools', '缺 agent-visible UMCM 工具名单证据：UNKNOWN（不得仅因数量判 PASS）');
  } else {
    preflight.actualSchema.umcmToolNames = [...toolNames];
    preflight.actualSchema.schemaHash = evidence.tools?.schemaHash ?? null;
    const expected = new Set(binding.expectedUmcmTools);
    const actual = new Set(toolNames);
    const missing = [...expected].filter((n) => !actual.has(n));
    const extra = [...actual].filter((n) => !expected.has(n));
    if (missing.length || extra.length || toolNames.length !== actual.size) {
      failCheck('host-tools', `${group} 组 UMCM 工具名集合不符：缺 [${missing.join(', ')}] 多 [${extra.join(', ')}]${toolNames.length !== actual.size ? '（含重复名）' : ''}，预期 ${binding.expectedUmcmTools.length} 个 [${binding.expectedUmcmTools.join(', ')}]${group === 'D' && extra.length ? '（D 出现 UMCM tool，N/A 项冲突）' : ''}`);
    } else {
      pass('host-tools', `${group} 组 agent-visible UMCM 工具恰好 ${toolNames.length} 个且名字集合精确一致`);
    }
    if (matrix.initialCapture === 'required') {
      const captured = evidence.tools?.capturedBeforeLoader;
      if (captured === undefined || captured === null) {
        unknown('host-tools', 'B 组缺 capturedBeforeLoader 证据：初始名单须在任何 loader 调用前固化，未声明记 UNKNOWN（不拿加载后名单测 initial）');
      } else if (captured !== true) {
        failCheck('host-tools', `B 组初始工具名单在 loader 调用后采集，不能证明 initial ${binding.expectedUmcmTools.length} 个（${binding.experimentLabel ?? 'B4-lazy'}）`);
      }
    }
  }
  if (evidence.adapterRegistered === true && group === 'D') {
    failCheck('host-tools', 'D 组证据显示 Adapter 已注册（N/A 项意外非空，冲突）');
  }
  if (evidence.adapterRegistered === false && group !== 'D') {
    failCheck('host-tools', `${group} 组证据显示 Adapter 未注册`);
  }

  // 公共面 actual schema：记录公共工具定义/哈希；capture 不足单列，
  // 不逼手工填、也不阻塞单组判定（三组一致性由 compareActualSchema 裁决）。
  const commonDefs = extractCommonToolDefinitions(evidence);
  if (commonDefs === null) {
    preflight.captureGaps.push('common-surface');
    info('host-common-surface', '未 capture 公共工具定义/哈希：单列 capture 不足，三组公共面一致性未裁决（不手工填造）');
  } else {
    preflight.actualSchema.commonToolDefinitions = commonDefs;
    preflight.actualSchema.commonToolHash = commonToolHash(commonDefs);
    const umcmInCommon = commonDefs.filter((d) => FULL_UMCM_TOOLS.includes(d.name) || d.name === 'umcm_tools');
    const dupes = commonDefs.filter((d, i) => commonDefs.findIndex((x) => x.name === d.name) !== i);
    if (umcmInCommon.length) failCheck('host-common-surface', `公共工具定义含 UMCM 专属工具：${umcmInCommon.map((d) => d.name).join(', ')}`);
    else if (dupes.length) failCheck('host-common-surface', `公共工具定义含重复名：${[...new Set(dupes.map((d) => d.name))].join(', ')}`);
    else pass('host-common-surface', `公共工具定义 ${commonDefs.length} 项已 capture（hash=${preflight.actualSchema.commonToolHash.slice(0, 12)}…），三组一致性另行 compare`);
  }

  // exposure / resolver（矩阵）
  const exposure = evidence.exposure ?? null;
  preflight.exposure.effective = exposure?.effective ?? null;
  preflight.exposure.fallbackReason = exposure?.fallbackReason ?? null;
  preflight.resolverMode = exposure?.resolverMode ?? evidence.resolverMode ?? null;
  if (matrix.exposure === 'na') {
    const eff = exposure?.effective ?? null;
    const req = exposure?.requested ?? null;
    if ((eff && eff !== 'none') || (req && req !== 'none')) {
      failCheck('host-exposure', `D 组 exposure requested/effective=${req}/${eff}，应无 UMCM 暴露（N/A 项意外非空，冲突）`);
    } else {
      na('host-exposure', 'D 组无 Adapter，exposure 不适用（N/A）');
    }
  } else if (!exposure || !exposure.effective) {
    unknown('host-exposure', '缺 exposure.effective 证据：UNKNOWN');
  } else {
    if (exposure.requested && exposure.requested !== binding.adapter.exposureStrategy) {
      failCheck('host-exposure', `exposure.requested=${exposure.requested} 与绑定 ${binding.adapter.exposureStrategy} 不一致`);
    }
    const boundProfile = binding.adapter.lazyResidentProfile ?? 'default';
    if (exposure.lazyResidentProfile !== undefined && exposure.lazyResidentProfile !== null
      && exposure.lazyResidentProfile !== boundProfile) {
      failCheck('host-exposure', `exposure.lazyResidentProfile=${exposure.lazyResidentProfile} 与绑定 ${boundProfile} 不一致`);
    } else if (boundProfile === 'read_only'
      && (exposure.lazyResidentProfile === undefined || exposure.lazyResidentProfile === null)) {
      unknown('host-exposure', 'B3 绑定缺 exposure.lazyResidentProfile 证据：UNKNOWN（不拿 B4 证据冒充 B3）');
    }
    if (exposure.effective !== binding.adapter.exposureStrategy) {
      failCheck('host-exposure', group === 'B'
        ? `B 组 exposure.effective=${exposure.effective}（fallback full）：只停 B 模型测试，先修宿主接入，A/D 独立继续（fallbackReason=${exposure.fallbackReason ?? '未报告'}）`
        : `${group} 组 exposure.effective=${exposure.effective}，预期 ${binding.adapter.exposureStrategy}（fallbackReason=${exposure.fallbackReason ?? '未报告'}）`);
    } else if (!exposure.requested) {
      unknown('host-exposure', '缺 exposure.requested 证据：UNKNOWN');
    } else {
      pass('host-exposure', `exposure requested/effective=${exposure.effective}`);
    }
  }
  if (matrix.resolver === 'na') {
    if (preflight.resolverMode !== null && preflight.resolverMode !== undefined) {
      failCheck('host-resolver', `${group} 组 resolverMode=${preflight.resolverMode}，${group === 'A' ? 'full 不解析 native' : 'D 无 Adapter'}，不应出现 native resolver（N/A 项意外非空，冲突）`);
    } else {
      na('host-resolver', group === 'A'
        ? 'A-full 不解析 native，resolverMode=null 正常（N/A）'
        : 'D 组无 Adapter，resolver 不适用（N/A）');
    }
  } else {
    // B：真实 native 证据。injected/mock/静态字符串不算 PASS；
    // 实例证据（moduleIdentity/packageVersion）缺失明确 UNKNOWN。
    const mode = preflight.resolverMode;
    if (!mode) {
      unknown('host-resolver', 'B 组缺实际 resolverMode 证据：UNKNOWN（只停 B，A/D 独立继续）');
    } else if (NON_NATIVE_RESOLVER_MODES.has(mode)) {
      failCheck('host-resolver', `B 组 resolverMode=${mode} 不是真实宿主 native 接入（injected/mock/fallback 不算 PASS）`);
    } else {
      const capability = exposure?.capabilityCheck ?? evidence.capabilityCheck ?? null;
      const identity = exposure?.moduleIdentity ?? evidence.moduleIdentity ?? null;
      const pkgVersion = exposure?.packageVersion ?? evidence.packageVersion ?? null;
      if (capability !== null && capability !== 'ok') {
        failCheck('host-resolver', `B 组 native capabilityCheck=${capability}，预期 ok`);
      } else if (capability === null) {
        unknown('host-resolver', 'B 组缺 native capabilityCheck 证据：UNKNOWN');
      } else if (!identity && !pkgVersion) {
        unknown('host-resolver', 'B 组缺 native 实例证据（moduleIdentity/packageVersion）：同一实例未证，记 UNKNOWN，不虚构');
      } else {
        pass('host-resolver', `B 组真实 native resolverMode=${mode} capabilityCheck=ok identity=${identity ?? `packageVersion=${pkgVersion}`}（同一实例以宿主证据为准，校验器不冒充实机）`);
      }
    }
  }

  // status：Core/Adapter/schema/source/workerState（矩阵）
  const status = extractStatus(binding, evidence);
  if (matrix.status === 'na') {
    const present = status && [status.coreVersion, status.adapterVersion, status.schema,
      status.sourceId, status.workerState].some((v) => v !== null && v !== undefined);
    if (present) {
      failCheck('host-status', 'D 组证据含 Core/Adapter/schema/source/workerState：D 无 Adapter/Core，不应有 status（N/A 项意外非空，冲突）');
    } else {
      na('host-status', 'D 组无 Core/Adapter，status/workerState 不适用（N/A）');
    }
  } else if (!status) {
    unknown('host-status', '缺 status 证据（Core/Adapter/schema/source/workerState）：UNKNOWN');
  } else {
    preflight.core.version = status.coreVersion;
    preflight.adapter.version = status.adapterVersion;
    preflight.workerState = status.workerState;
    const missing = [];
    const wrong = [];
    const cmp = (label, actual, expected) => {
      if (actual === undefined || actual === null) missing.push(label);
      else if (expected !== null && expected !== undefined && actual !== expected) wrong.push(`${label}=${actual}（预期 ${expected}）`);
    };
    cmp('coreVersion', status.coreVersion, binding.productVersion);
    cmp('adapterVersion', status.adapterVersion, binding.productVersion);
    // schema 显式等价：008 ≡ schema008，其他不放过。
    if (status.schema === null) missing.push('schema');
    else if (normalizeSchemaVersion(status.schema) !== normalizeSchemaVersion(binding.schemaVersion)) {
      wrong.push(`schema=${status.schema}（预期 ${binding.schemaVersion}，仅 008≡schema008 等价）`);
    }
    cmp('sourceId', status.sourceId, binding.adapter.sourceId);
    cmp('workerState', status.workerState, binding.expectedWorkerState);
    if (wrong.length) failCheck('host-status', `status 不符：${wrong.join('；')}`);
    if (missing.length) unknown('host-status', `status 缺字段：${missing.join(', ')}（UNKNOWN，不估造）`);
    if (!wrong.length && !missing.length) {
      pass('host-status', `Core/Adapter/schema/source/workerState 与绑定一致（schema=${status.schema}，workerState=${status.workerState}）`);
    }
  }

  // 模型与环境读回：有证据则与继承期望比对；缺失单列 capture 不足。
  const env = evidence.environment ?? evidence.permissions ?? null;
  if (!env) {
    preflight.captureGaps.push('environment');
    info('host-environment', '未 capture 模型/权限环境读回：单列 capture 不足（三组一致性未裁决）');
  } else if (binding.inherited) {
    const wrong = [];
    const cmpEnv = (label, actual, expected) => {
      if (actual !== undefined && actual !== null && expected !== null && expected !== undefined && actual !== expected) {
        wrong.push(`${label}=${actual}（预期继承 ${expected}）`);
      }
    };
    cmpEnv('model', env.model, binding.inherited.model);
    cmpEnv('writePolicy', env.writePolicy, binding.inherited.writePolicy);
    cmpEnv('collaborativeEnabled', env.collaborativeEnabled, binding.inherited.collaborativeEnabled);
    cmpEnv('observationEnabled', env.observationEnabled, binding.inherited.observationEnabled);
    if (wrong.length) failCheck('host-environment', `环境读回与 standard 继承期望不符：${wrong.join('；')}`);
    else pass('host-environment', '模型/权限/协作/观察读回与继承期望一致');
  }
}

function extractCommonToolDefinitions(evidence) {
  const raw = evidence?.tools?.commonToolDefinitions ?? evidence?.commonToolDefinitions
    ?? evidence?.actualSchema?.commonToolDefinitions ?? null;
  if (!Array.isArray(raw)) return null;
  const out = [];
  for (const d of raw) {
    if (!d || typeof d.name !== 'string') return null;
    const hash = d.sha256 ?? d.hash ?? d.definitionHash ?? null;
    if (typeof hash !== 'string' || hash.length === 0) return null;
    out.push({ name: d.name, sha256: hash });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
function commonToolHash(defs) {
  return sha256Hex(Buffer.from(defs.map((d) => `${d.name}:${d.sha256}`).join('\n'), 'utf8'));
}

/**
 * 三组 actual schema 公共面比较：公共工具定义/哈希与公共 Skill catalog
 * 排除 UMCM 专属项后必须一致；差异阻断精确效率对照（FAIL 并列明），
 * capture 不足单列 UNKNOWN，不要求手工填写不可得字段。
 * entries: [{group, evidence}] 或直接 evidence 数组（带 group 字段）。
 */
export function compareActualSchema(entries) {
  const list = (entries ?? []).map((e) => (e?.evidence ? e : { group: e?.group, evidence: e }));
  const checks = [];
  const byGroup = {};
  for (const g of GROUPS) {
    const found = list.filter((e) => e.group === g);
    if (found.length !== 1) {
      checks.push({ id: 'actual-schema-compare', status: 'UNKNOWN', detail: `${g} 组证据缺失或重复（${found.length} 份），公共面一致性未裁决` });
      continue;
    }
    const ev = found[0].evidence;
    const defs = extractCommonToolDefinitions(ev);
    const catalog = catalogNames(ev);
    byGroup[g] = {
      commonToolDefinitions: defs,
      commonToolHash: defs ? commonToolHash(defs) : null,
      commonCatalog: catalog ? catalog.filter((n) => n !== UMCM_SKILL_NAME).sort() : null,
    };
    if (!defs) checks.push({ id: 'actual-schema-compare', status: 'UNKNOWN', detail: `${g} 组未 capture 公共工具定义/哈希（capture 不足单列）` });
    if (!catalog) checks.push({ id: 'actual-schema-compare', status: 'UNKNOWN', detail: `${g} 组未 capture catalog（capture 不足单列）` });
    if (defs?.some((d) => FULL_UMCM_TOOLS.includes(d.name) || d.name === 'umcm_tools')) {
      checks.push({ id: 'actual-schema-compare', status: 'FAIL', detail: `${g} 组公共工具定义含 UMCM 专属工具` });
    }
  }
  const present = GROUPS.filter((g) => byGroup[g]?.commonToolDefinitions);
  if (present.length === 3) {
    const [a, b, d] = GROUPS.map((g) => byGroup[g].commonToolDefinitions);
    const names = new Set([...a, ...b, ...d].map((x) => x.name));
    const diffs = [];
    for (const name of [...names].sort()) {
      const hashes = GROUPS.map((g) => byGroup[g].commonToolDefinitions.find((x) => x.name === name)?.sha256 ?? '(缺)');
      if (new Set(hashes).size !== 1) diffs.push(`${name}: A=${hashes[0]} B=${hashes[1]} D=${hashes[2]}`);
    }
    if (diffs.length) {
      checks.push({ id: 'actual-schema-compare', status: 'FAIL', detail: `三组公共工具定义不一致，阻断精确效率对照（或给出解释）：${diffs.join('；')}` });
    } else {
      checks.push({ id: 'actual-schema-compare', status: 'PASS', detail: `三组公共工具定义一致（${a.length} 项，hash=${byGroup.A.commonToolHash.slice(0, 12)}…）` });
    }
  }
  const catalogPresent = GROUPS.filter((g) => byGroup[g]?.commonCatalog);
  if (catalogPresent.length === 3) {
    const [a, b, d] = GROUPS.map((g) => byGroup[g].commonCatalog);
    if (JSON.stringify(a) !== JSON.stringify(b) || JSON.stringify(a) !== JSON.stringify(d)) {
      checks.push({ id: 'actual-schema-compare', status: 'FAIL', detail: `三组公共 Skill catalog（排除 UMCM）不一致：A=[${a.join(', ')}] B=[${b.join(', ')}] D=[${d.join(', ')}]` });
    } else {
      checks.push({ id: 'actual-schema-compare', status: 'PASS', detail: `三组公共 Skill catalog 一致（${a.length} 项）` });
    }
  }
  const failures = checks.filter((c) => c.status === 'FAIL');
  const unknowns = checks.filter((c) => c.status === 'UNKNOWN');
  return {
    schema: ACTUAL_SCHEMA_COMPARE_SCHEMA,
    verdict: failures.length ? 'FAIL' : unknowns.length ? 'UNKNOWN' : 'PASS',
    groups: byGroup, checks, failures, unknowns,
  };
}
