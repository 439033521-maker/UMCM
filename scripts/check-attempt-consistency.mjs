#!/usr/bin/env node
/**
 * Go 实机证据 attempt 一致性 / 完整性检查（只读，不改原件）。
 *
 * HF26 背景：HF25 长会话 A 目录混入两次尝试，须检出混用。
 * HF27 T2 收口：同一 attempt 重复传入/拷贝不得双计；rounds 清单
 * 声明的 round 文件、snapshot、eventFile 必须反查原件存在、可读、
 * 合法、hash/身份一致，缺失或损坏不得静默跳过。
 * HF28 T2 收口：身份/manifest/round/snapshot/eventFile 的所有读取
 * 先经统一 inventory/resolver 确认是本 attempt 普通原件（嵌套
 * attempt 单独 root、父不得借子文件，符号链接/目录/坏链接拒绝，
 * 旧绝对路径映射候选只来自本 inventory）；坏 rounds 清单结构化
 * 诊断不崩溃；事件覆盖以真实 envelope seq/session 绑定核对，
 * 缺/错 eventSeqStart/End 不得判完整，payload 内嵌 seq 不算。
 *
 * 三种状态分开输出，互不冒充：
 *   - 一致性 consistency：身份混用、重复 attempt、hash/内容不一致；
 *   - 证据完整性 completeness：COMPLETE / PARTIAL / NOT_RUN /
 *     INCOMPLETE（声明原件缺失损坏）/ UNKNOWN（无计划无法判定）；
 *   - 业务结果 businessResult：恒 NOT_DERIVED，本脚本不推导业务成败。
 * 显式 missing/error 快照是真实失败证据：一致性可 OK、完整性
 * PARTIAL 并保留首次失败，但不得进入完整验收统计。
 *
 * 身份 tuple：(runId, group, scenarioId, sessionId, attemptId)，
 * 前四项必需非空，attemptId 旧证据可缺（缺失不编造）；结构化
 * JSON key，避免分隔符拼接歧义。路径做 realpath 规范化：重复
 * 参数、相对/绝对别名、父子 root 重叠、软链接别名、不同目录
 * 拷贝同一身份，一律 DUPLICATE_ATTEMPT 拒绝，不合并、不双计。
 * 同 run/group/scenario 的不同 session/attempt 不自动合并，
 * 严格汇总要求明确选择单个 attempt；不同组/不同 run 的合法
 * 独立记录可分别统计。
 *
 * 计划完整性以 scenario-setup.caseIds（或 scenario/harness/清单
 * 顶层 caseIds/plannedCaseIds 等明确计划）判定；无计划记
 * UNKNOWN，不硬编码轮数（如不假设全是 15 轮）。
 *
 * 用法：
 *   node check-attempt-consistency.mjs <证据目录...> [--json]
 *   node check-attempt-consistency.mjs --summarize <尝试目录...> [--json]
 * 普通模式：一致性/声明原件错误非零；PARTIAL/NOT_RUN/UNKNOWN
 *   单列报告（真实失败轨迹可被诊断，不冒充完整）。
 * 严格 --summarize：重复/不一致/不完整/未知计划一律拒绝输出
 *   成功总数（exit 1），单列已记录轮数、完整性与首次失败。
 * 退出码：0 通过；1 检出问题或拒绝汇总；2 用法错误。
 */
import { createHash } from 'node:crypto';
import {
  existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync,
} from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const IDENTITY_KEYS = ['runId', 'group', 'scenarioId', 'attemptId', 'sessionId', 'agentId'];
const REQUIRED_IDENTITY = ['runId', 'group', 'scenarioId', 'sessionId'];
const IDENTITY_FILES = [
  /^harness\.json$/, /-rounds\.json$/, /^rounds\.json$/,
  /^scenario\.json$/, /^scenario-setup\.json$/, /^runtime-archive\.json$/,
];
const ROUNDS_MANIFEST = /^(?:(.+)-)?rounds\.json$/;
const ROUND_FILE = /^(.+?)-([A-Za-z]+\d+(?:-\d+)?)\.json$/;
const SNAPSHOT_FILE = /^(.+?)-([A-Za-z]+\d+(?:-\d+)?)-(immediate|after|before)\.json$/;
const EVENT_FILE = /^(.+)-session-events\.jsonl$/;
const EXCLUDED_SUBDIRS = new Set(['seed', 'pre-runtime', 'runtime', 't09-prep', 't09-prep-runtime']);
const KEY_ROUND_FIELDS = [
  'index', 'caseId', 'deliveredAt', 'userMessageId', 'eventSeqStart',
  'userEventSeq', 'eventSeqEnd', 'endedAt', 'eventFile',
  'immediateSnapshot', 'settledSnapshot',
];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function nonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}
export function canonicalPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}
function isInside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

/** 结构化身份 key：tuple 的 JSON 编码，无分隔符拼接歧义。 */
export function identityKey(identity) {
  return JSON.stringify([
    identity.runId ?? null, identity.group ?? null, identity.scenarioId ?? null,
    identity.sessionId ?? null, identity.attemptId ?? null,
  ]);
}

function readJsonFile(path) {
  try {
    return { ok: true, data: JSON.parse(readFileSync(path, 'utf8')) };
  } catch (e) {
    return { ok: false, error: e };
  }
}

/**
 * 从身份文件提取身份。字段存在但为空/非字符串记 invalid，不静默
 * 忽略；scenario/slug 为 scenarioId 的旧同义字段，冲突即混用。
 */
function identityOf(obj) {
  const id = {};
  const invalid = [];
  if (!isPlainObject(obj)) return { id, invalid };
  for (const k of IDENTITY_KEYS) {
    if (!(k in obj) || obj[k] === undefined || obj[k] === null) continue;
    if (nonEmptyString(obj[k])) id[k] = obj[k];
    else invalid.push(k);
  }
  for (const alias of ['scenario', 'slug']) {
    if (!(alias in obj) || obj[alias] === undefined || obj[alias] === null) continue;
    if (!nonEmptyString(obj[alias])) {
      invalid.push(alias);
    } else if (id.scenarioId === undefined) {
      id.scenarioId = obj[alias];
    } else if (id.scenarioId !== obj[alias]) {
      invalid.push(`${alias}!=scenarioId`);
    }
  }
  return { id, invalid };
}

/** 递归找 attempt 目录（含身份文件的目录）；realpath 去环/去别名。 */
export function findAttemptDirs(root) {
  const out = [];
  const visited = new Set();
  const walk = (dir, depth) => {
    if (depth > 32) return;
    const canon = canonicalPath(dir);
    if (visited.has(canon)) return;
    visited.add(canon);
    let entries;
    try {
      entries = readdirSync(canon, { withFileTypes: true });
    } catch {
      return;
    }
    const hasIdentity = entries.some((e) => e.isFile()
      && IDENTITY_FILES.some((re) => re.test(e.name)));
    const subdirs = [];
    for (const e of entries) {
      if (EXCLUDED_SUBDIRS.has(e.name)) continue;
      // 不跟随子目录软链接：链接指向的外部/嵌套 attempt 不是本
      // root 内的原件，不得借此把外部 attempt 纳入或循环遍历。
      // root 本身可为别名（已 realpath 规范化，重复计数另行拒绝）。
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) subdirs.push(join(canon, e.name));
    }
    if (hasIdentity) {
      out.push(canon);
      // attempt 内的 first-failures 等可能嵌套独立 attempt，继续找；
      // seed/runtime 等已排除，visited 保证同一物理目录只计一次。
      for (const p of subdirs) walk(p, depth + 1);
      return;
    }
    for (const p of subdirs) walk(p, depth + 1);
  };
  walk(resolve(root), 0);
  return out;
}

/**
 * 统一 attempt 文件 inventory：本 attempt 所属普通原件的唯一集合。
 * 不深入嵌套 attempt 目录与 seed/runtime 等排除目录（单独 root /
 * 不同用途），不跟随符号链接（链接本身登记为 symlink 条目，
 * 引用到它时统一拒绝）；目录/其他类型同样登记，引用时按非普通
 * 文件诊断。所有身份/manifest/round/snapshot/eventFile 读取都
 * 必须先经 inventory/resolver 确认归属，不存在绕开的直达路径。
 * 返回 { dir, files: Map<rel, {rel,path,kind}>, nestedPrefixes,
 * excludedPrefixes }，kind 为 file/symlink/directory/other。
 */
function collectAttemptFiles(dir) {
  const files = new Map();
  const nestedPrefixes = [];
  const excludedPrefixes = [];
  const walk = (cur, relPrefix, depth) => {
    if (depth > 16) return;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const p = join(cur, e.name);
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      let lst;
      try {
        lst = lstatSync(p);
      } catch {
        files.set(rel, { rel, path: p, kind: 'other' });
        continue;
      }
      if (lst.isSymbolicLink()) {
        files.set(rel, { rel, path: p, kind: 'symlink' });
      } else if (lst.isDirectory()) {
        if (EXCLUDED_SUBDIRS.has(e.name)) {
          excludedPrefixes.push(rel);
          continue;
        }
        // 嵌套 attempt 目录的文件不属于本 attempt，单独 root 检查
        let nested = false;
        try {
          nested = readdirSync(p).some((n) => IDENTITY_FILES.some((re) => re.test(n)));
        } catch { /* 不可读目录不深入 */ }
        if (nested) {
          nestedPrefixes.push(rel);
          continue;
        }
        files.set(rel, { rel, path: p, kind: 'directory' });
        walk(p, rel, depth + 1);
      } else if (lst.isFile()) {
        files.set(rel, { rel, path: p, kind: 'file' });
      } else {
        files.set(rel, { rel, path: p, kind: 'other' });
      }
    }
  };
  walk(dir, '', 0);
  return { dir, files, nestedPrefixes, excludedPrefixes };
}

function underAnyPrefix(rel, prefixes) {
  return prefixes.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`));
}

/** inventory 条目须为普通原件才可读；链接/目录/其他类型统一拒绝。 */
function resolveInventoryEntry(inventory, entry, refLabel) {
  if (entry.kind === 'file') return { path: entry.path, rel: entry.rel };
  if (entry.kind === 'symlink') {
    const broken = !existsSync(entry.path);
    // 指向 attempt 外/嵌套/排除目录或坏链接沿用 ESCAPE 诊断；
    // 指向本 attempt 内部文件同样拒绝，记 SYMLINK。
    let escape = broken;
    if (!broken) {
      const target = canonicalPath(entry.path);
      const relToDir = relative(inventory.dir, target);
      escape = relToDir.startsWith(`..${sep}`) || relToDir === '..'
        || isAbsolute(relToDir)
        || underAnyPrefix(relToDir.split(sep).join('/'),
          [...inventory.nestedPrefixes, ...inventory.excludedPrefixes]);
    }
    return {
      error: escape ? 'REFERENCE_ESCAPE' : 'REFERENCE_SYMLINK',
      detail: `引用 ${refLabel} 是符号链接${broken ? '（坏链接，目标不存在）' : ''}：${entry.rel}（不跟随链接取原件，指向 attempt 外/嵌套/排除目录或归属不明确一律拒绝）`,
    };
  }
  return {
    error: 'REFERENCE_NOT_REGULAR',
    detail: `引用 ${refLabel} 不是普通文件（${entry.kind === 'directory' ? '目录' : '特殊文件'}）：${entry.rel}`,
  };
}

/** 按 attempt 内相对路径取原件（身份/manifest/round 直读入口）。 */
function resolveInventoryFile(inventory, rel) {
  const entry = inventory.files.get(rel);
  if (!entry) {
    return { error: 'REFERENCE_MISSING', detail: `attempt 内找不到原件 ${rel}` };
  }
  return resolveInventoryEntry(inventory, entry, rel);
}

/**
 * 把声明引用（旧设备绝对路径 / 相对路径 / basename）映射到当前
 * attempt inventory 内的原件。相对路径只通过 inventory 查找，
 * 即使直接路径存在也不能绕开嵌套 attempt/排除目录；旧绝对路径
 * 保留归档映射（结构后缀优先、唯一 basename），但候选只来自本
 * inventory，绝不访问原设备路径或向其他 attempt 借文件。
 */
function resolveReference(inventory, ref) {
  const { dir } = inventory;
  const norm = ref.replace(/\\/g, '/').trim();
  const segments = norm.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0) return { error: 'REFERENCE_INVALID', detail: `引用为空：${ref}` };
  const base = segments[segments.length - 1];
  const isAbs = isAbsolute(norm) || /^[A-Za-z]:\//.test(norm);
  if (!isAbs) {
    const stack = [];
    let escape = false;
    for (const s of segments) {
      if (s === '..') {
        if (stack.length > 0) stack.pop();
        else escape = true;
      } else {
        stack.push(s);
      }
    }
    if (escape) {
      return { error: 'REFERENCE_ESCAPE', detail: `引用逸出 attempt 目录：${ref}` };
    }
    const rel = stack.join('/');
    if (underAnyPrefix(rel, inventory.nestedPrefixes)) {
      return {
        error: 'REFERENCE_ESCAPE',
        detail: `引用 ${ref} 指向嵌套独立 attempt（${rel}），父 attempt 不得借子 attempt 文件`,
      };
    }
    if (underAnyPrefix(rel, inventory.excludedPrefixes)) {
      return {
        error: 'REFERENCE_ESCAPE',
        detail: `引用 ${ref} 指向排除目录（${rel}），不属于本 attempt 原件`,
      };
    }
    const entry = inventory.files.get(rel);
    if (entry) return resolveInventoryEntry(inventory, entry, ref);
    if (stack.length === 1) {
      // 单 basename 引用：可在本 inventory 子目录中唯一匹配
      const candidates = [...inventory.files.values()]
        .filter((e) => basename(e.rel) === base);
      if (candidates.length > 1) {
        return {
          error: 'REFERENCE_AMBIGUOUS',
          detail: `引用 ${ref} 在 attempt 内同 basename 多义：${candidates.map((e) => e.rel).join(', ')}`,
        };
      }
      if (candidates.length === 1) return resolveInventoryEntry(inventory, candidates[0], ref);
    }
    return { error: 'REFERENCE_MISSING', detail: `attempt 内找不到引用文件 ${base}（声明：${ref}）` };
  }
  // 绝对路径若落在本 attempt 目录内，按其确切相对位置核对，
  // 指向嵌套/排除目录即借文件；不存在不以同 basename 顶替。
  if (isAbsolute(norm)) {
    const relToDir = relative(dir, resolve(norm));
    if (relToDir === '') {
      return { error: 'REFERENCE_NOT_REGULAR', detail: `引用 ${ref} 是 attempt 目录本身，不是普通文件` };
    }
    if (!relToDir.startsWith(`..${sep}`) && relToDir !== '..' && !isAbsolute(relToDir)) {
      const rel = relToDir.split(sep).join('/');
      if (underAnyPrefix(rel, inventory.nestedPrefixes)) {
        return {
          error: 'REFERENCE_ESCAPE',
          detail: `引用 ${ref} 指向嵌套独立 attempt（${rel}），父 attempt 不得借子 attempt 文件`,
        };
      }
      if (underAnyPrefix(rel, inventory.excludedPrefixes)) {
        return {
          error: 'REFERENCE_ESCAPE',
          detail: `引用 ${ref} 指向排除目录（${rel}），不属于本 attempt 原件`,
        };
      }
      const entry = inventory.files.get(rel);
      if (entry) return resolveInventoryEntry(inventory, entry, ref);
      return { error: 'REFERENCE_MISSING', detail: `声明路径在本 attempt 内但原件不存在：${ref}` };
    }
  }
  // 旧设备绝对路径归档映射：候选只来自本 inventory。路径段中
  // 含本 attempt 嵌套前缀的旧名同样视为指向子 attempt，拒绝。
  for (const prefix of inventory.nestedPrefixes) {
    const prefixSegs = prefix.split('/');
    for (let i = 0; i + prefixSegs.length <= segments.length; i += 1) {
      if (prefixSegs.every((s, j) => segments[i + j] === s)) {
        return {
          error: 'REFERENCE_ESCAPE',
          detail: `引用 ${ref} 指向嵌套独立 attempt（${prefix}），父 attempt 不得借子 attempt 文件`,
        };
      }
    }
  }
  const byBase = [...inventory.files.values()].filter((e) => basename(e.rel) === base);
  if (byBase.length === 0) {
    return { error: 'REFERENCE_MISSING', detail: `attempt 内找不到引用文件 ${base}（声明：${ref}）` };
  }
  const suffixMatches = byBase.filter((e) => {
    const relSegs = e.rel.split('/');
    if (relSegs.length > segments.length) return false;
    return relSegs.every((s, i) => segments[segments.length - relSegs.length + i] === s);
  });
  let candidates = byBase;
  if (suffixMatches.length > 0) {
    const longest = Math.max(...suffixMatches.map((e) => e.rel.split('/').length));
    candidates = suffixMatches.filter((e) => e.rel.split('/').length === longest);
  }
  if (candidates.length > 1) {
    return {
      error: 'REFERENCE_AMBIGUOUS',
      detail: `引用 ${ref} 在 attempt 内同 basename 多义：${candidates.map((e) => e.rel).join(', ')}`,
    };
  }
  return resolveInventoryEntry(inventory, candidates[0], ref);
}

/** 引用路径中的 group/scenario 段与身份冲突即跨组/跨场景混用。 */
function referenceIdentityProblems(ref, identity) {
  const problems = [];
  const segments = ref.replace(/\\/g, '/').split('/').filter(Boolean);
  if (identity.scenarioId) {
    const idx = segments.lastIndexOf(identity.scenarioId);
    if (idx >= 0 && idx + 1 < segments.length) {
      const next = segments[idx + 1];
      if (/^[A-Z]$/.test(next) && identity.group && next !== identity.group) {
        problems.push(`引用路径含 ${next} 组段，与身份 group=${identity.group} 不一致：${ref}`);
      }
    }
  }
  return problems;
}

/**
 * 真实宿主事件 envelope：{ seenAt, event: { type, seq, time, data } }，
 * seq 在 event.seq，session 绑定在 event.data.sessionId（如
 * delivery-accepted 事件）或 event.sessionId；兼容裸 envelope
 * { seq, sessionId }。普通嵌套业务 payload 内的 seq/sessionId
 * 不是真实事件序号/身份，一律不计。
 */
function envelopeOf(obj) {
  if (!isPlainObject(obj)) return { seq: null, sessionId: null, seqInvalid: false };
  if (isPlainObject(obj.event)) {
    const ev = obj.event;
    const sessionId = nonEmptyString(ev.sessionId) ? ev.sessionId
      : (isPlainObject(ev.data) && nonEmptyString(ev.data.sessionId) ? ev.data.sessionId : null);
    return {
      seq: Number.isInteger(ev.seq) && ev.seq >= 0 ? ev.seq : null,
      sessionId,
      seqInvalid: 'seq' in ev && !(Number.isInteger(ev.seq) && ev.seq >= 0),
    };
  }
  if ('seq' in obj || 'sessionId' in obj) {
    return {
      seq: Number.isInteger(obj.seq) && obj.seq >= 0 ? obj.seq : null,
      sessionId: nonEmptyString(obj.sessionId) ? obj.sessionId : null,
      seqInvalid: 'seq' in obj && !(Number.isInteger(obj.seq) && obj.seq >= 0),
    };
  }
  return { seq: null, sessionId: null, seqInvalid: false };
}

export function checkAttemptDir(inputDir) {
  const dir = canonicalPath(inputDir);
  const errors = [];
  const warnings = [];
  const issues = []; // 完整性缺项（PARTIAL/NOT_RUN/UNKNOWN 依据）
  const err = (code, detail, extra = {}) => errors.push({
    code, dir, detail, category: extra.category ?? 'consistency',
    ...(extra.caseId ? { caseId: extra.caseId } : {}),
    ...(extra.file ? { file: extra.file } : {}),
  });
  const warn = (code, detail, extra = {}) => warnings.push({ code, dir, detail, ...extra });
  const issue = (code, detail, extra = {}) => issues.push({ code, detail, ...extra });

  try {
    readdirSync(dir);
  } catch {
    err('DIR_UNREADABLE', '目录不可读');
    return finish(dir, {}, errors, warnings, issues, 0, null, null);
  }
  const inventory = collectAttemptFiles(dir);
  // 顶层条目含普通文件/符号链接/同名目录，统一经 inventory 核对
  const entries = [...inventory.files.keys()]
    .filter((rel) => !rel.includes('/')).sort();

  // ---- 1) 身份文件：恰一 rounds 清单、身份来源一致、必需非空 ----
  const identity = {};
  const identitySources = {};
  const manifestNames = entries.filter((n) => ROUNDS_MANIFEST.test(n));
  let roundsData = null;
  // 清单名先由唯一适用的文件名确定，不依赖 JSON 解析成功：
  // 坏清单（截断/null/数组/非对象）只报结构化诊断，不崩溃、
  // 不推断 rounds，其他目录仍继续检查。
  const manifestName = manifestNames.length === 1 ? manifestNames[0] : null;
  let manifestInvalid = false;
  const planCandidates = [];
  let setupFailure = null;
  for (const name of entries) {
    if (!IDENTITY_FILES.some((re) => re.test(name))) continue;
    const resolvedIdentity = resolveInventoryFile(inventory, name);
    if (resolvedIdentity.error) {
      err(`IDENTITY_FILE_${resolvedIdentity.error.replace('REFERENCE_', '')}`,
        `${name} 不是本 attempt 普通原件：${resolvedIdentity.detail}`,
        { file: name, category: 'completeness' });
      if (name === manifestName) manifestInvalid = true;
      continue;
    }
    const { ok, data } = readJsonFile(resolvedIdentity.path);
    if (!ok || !isPlainObject(data)) {
      if (name === manifestName) {
        manifestInvalid = true;
        err('ROUNDS_MANIFEST_INVALID_JSON',
          `${name} 不是合法 JSON 对象（rounds 清单损坏，不推断已记录轮次）`,
          { file: name, category: 'completeness' });
      } else {
        err('IDENTITY_FILE_INVALID_JSON', `${name} 不是合法 JSON 对象`, { file: name });
      }
      continue;
    }
    const { id, invalid } = identityOf(data);
    for (const k of invalid) {
      err('IDENTITY_FIELD_INVALID', `${name} 身份字段 ${k} 为空或类型非法`, { file: name });
    }
    for (const [k, v] of Object.entries(id)) {
      if (identity[k] === undefined) {
        identity[k] = v;
        identitySources[k] = name;
      } else if (identity[k] !== v) {
        err('ATTEMPT_MIX',
          `${k} 混用：${identitySources[k]}=${identity[k]} 与 ${name}=${v}（不同 attempt 不得同目录汇总）`,
          { file: name });
      }
    }
    if (name === manifestName) {
      roundsData = data;
    }
    if (name === 'scenario-setup.json' && (data.ok === false || data.failure)) {
      setupFailure = String(data.failure ?? 'scenario-setup ok=false');
    }
    for (const field of ['caseIds', 'plannedCaseIds', 'planCaseIds']) {
      if (data[field] !== undefined) planCandidates.push({ source: `${name}.${field}`, value: data[field] });
    }
    if (data.plannedRounds !== undefined) {
      planCandidates.push({ source: `${name}.plannedRounds`, value: data.plannedRounds });
    }
  }
  const missingIdentity = REQUIRED_IDENTITY.filter((k) => identity[k] === undefined);
  if (missingIdentity.length > 0) {
    // 已有 rounds 清单却缺身份是硬错误；仅 setup 失败、尚未建
    // session 的未执行 attempt 单列 NOT_RUN/身份未建立，不冒充完整。
    if (manifestNames.length > 0) {
      err('IDENTITY_INCOMPLETE',
        `身份不完整，缺必需字段 ${missingIdentity.join('/')}（runId/group/scenarioId/sessionId 必需非空）`);
    } else {
      issue('IDENTITY_INCOMPLETE',
        `身份未建立，缺 ${missingIdentity.join('/')}（未执行 attempt 不得进入完整汇总）`);
    }
  }
  if (manifestNames.length === 0) {
    issue('ROUNDS_MANIFEST_MISSING', '无 rounds 清单（恰需一个 *-rounds.json）：未执行或记录缺失，已记录轮次不可证');
    issue('NOT_RUN', '无已记录轮次：未执行/空记录，不是完整通过');
  } else if (manifestNames.length > 1) {
    manifestInvalid = true;
    err('MULTIPLE_ROUNDS_MANIFESTS',
      `rounds 清单不唯一：${manifestNames.join(', ')}（恰需一个适用清单）`);
  } else {
    const prefix = manifestName.match(ROUNDS_MANIFEST)[1];
    if (prefix && identity.group && prefix !== identity.group) {
      err('ATTEMPT_MIX',
        `rounds 清单 ${manifestName} 前缀 ${prefix} 与身份 group=${identity.group} 不一致`,
        { file: manifestName });
    }
  }

  // ---- 计划（scenario-setup.caseIds 或明确计划；无计划 UNKNOWN）----
  let planCaseIds = null;
  let planCount = null;
  for (const cand of planCandidates) {
    if (Array.isArray(cand.value)) {
      const valid = cand.value.every(nonEmptyString)
        && new Set(cand.value).size === cand.value.length;
      if (!valid) {
        err('PLAN_INVALID', `${cand.source} 不是无重复的非空 caseId 数组`);
        continue;
      }
      if (planCaseIds && JSON.stringify(planCaseIds) !== JSON.stringify(cand.value)) {
        err('PLAN_MISMATCH', `计划不一致：${cand.source} 与先前计划不同`);
      } else {
        planCaseIds = cand.value;
      }
    } else if (Number.isInteger(cand.value) && cand.value >= 0) {
      if (planCount !== null && planCount !== cand.value) {
        err('PLAN_MISMATCH', `计划轮数不一致：${cand.source}=${cand.value} 与 ${planCount}`);
      } else {
        planCount = cand.value;
      }
    } else {
      err('PLAN_INVALID', `${cand.source} 计划格式非法`);
    }
  }
  if (planCaseIds) {
    if (planCount !== null && planCount !== planCaseIds.length) {
      err('PLAN_MISMATCH', `计划 caseIds 共 ${planCaseIds.length} 项与 plannedRounds=${planCount} 不一致`);
    }
    planCount = planCaseIds.length;
  }

  // ---- 2) rounds 清单序列合法性 ----
  let rounds = [];
  if (roundsData) {
    if (!Array.isArray(roundsData.rounds)) {
      manifestInvalid = true;
      err('ROUNDS_INVALID', `${manifestName}.rounds 不是数组`, { file: manifestName, category: 'completeness' });
    } else {
      rounds = roundsData.rounds;
    }
  }
  const byCase = new Map();
  const seenIndex = new Set();
  let prevIndex = null;
  rounds.forEach((r, pos) => {
    if (!isPlainObject(r)) {
      err('ROUND_ENTRY_INVALID', `rounds[${pos}] 不是对象`, { file: manifestName });
      return;
    }
    if (!nonEmptyString(r.caseId) || r.caseId.includes('/') || r.caseId.includes('\\')) {
      err('ROUND_CASE_INVALID', `rounds[${pos}] caseId 缺失/为空/非法`, { file: manifestName });
    } else if (byCase.has(r.caseId)) {
      err('ROUND_DUPLICATE', `rounds 中 caseId ${r.caseId} 重复`, { caseId: r.caseId });
    } else {
      byCase.set(r.caseId, r);
    }
    if (!Number.isInteger(r.index) || r.index < 0) {
      err('ROUND_INDEX_INVALID',
        `rounds[${r.caseId ?? pos}] index=${JSON.stringify(r.index)} 非法（须为非负整数）`,
        { caseId: r.caseId });
    } else {
      if (seenIndex.has(r.index)) {
        err('ROUND_DUPLICATE', `rounds 中 index ${r.index} 重复`, { caseId: r.caseId });
      }
      seenIndex.add(r.index);
      if (prevIndex !== null && r.index <= prevIndex) {
        err('ROUND_INDEX_ORDER',
          `rounds index 未严格递增：${prevIndex} -> ${r.index}（caseId=${r.caseId}）`,
          { caseId: r.caseId });
      }
      prevIndex = r.index;
    }
  });
  if (seenIndex.size > 0) {
    const sorted = [...seenIndex].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i += 1) {
      if (sorted[i] !== sorted[i - 1] + 1) {
        err('ROUND_GAP', `rounds index 跳号：${sorted[i - 1]} -> ${sorted[i]}（缺轮不得判完整）`);
      }
    }
  }

  // 计划 vs 已记录
  const recordedCaseIds = rounds.filter((r) => isPlainObject(r) && nonEmptyString(r.caseId))
    .map((r) => r.caseId);
  let missingCaseIds = [];
  if (planCaseIds && !manifestInvalid) {
    missingCaseIds = planCaseIds.filter((c) => !byCase.has(c));
    for (const c of recordedCaseIds) {
      if (!planCaseIds.includes(c)) {
        err('ROUND_NOT_IN_PLAN', `已记录轮次 ${c} 不在计划 caseIds 中（额外轮次）`, { caseId: c });
      }
    }
    // index 与计划位置的偏移须恒定（兼容 0/1 起点，不凭空补轮）
    let offset = null;
    for (const r of rounds) {
      if (!isPlainObject(r) || !Number.isInteger(r.index)) continue;
      const planPos = planCaseIds.indexOf(r.caseId);
      if (planPos < 0) continue;
      if (offset === null) offset = r.index - planPos;
      else if (r.index - planPos !== offset) {
        err('ROUND_INDEX_PLAN_MISMATCH',
          `${r.caseId} index=${r.index} 与计划位置 ${planPos} 的偏移不一致`, { caseId: r.caseId });
      }
    }
    if (missingCaseIds.length > 0) {
      issue('PLAN_INCOMPLETE',
        `计划 ${planCaseIds.length} 轮，已记录 ${recordedCaseIds.length} 轮，缺 ${missingCaseIds.join(',')}`);
    }
  } else if (planCount !== null && !manifestInvalid) {
    if (recordedCaseIds.length > planCount) {
      err('ROUND_NOT_IN_PLAN', `已记录 ${recordedCaseIds.length} 轮超过计划 ${planCount} 轮`);
    } else if (recordedCaseIds.length < planCount) {
      issue('PLAN_INCOMPLETE', `计划 ${planCount} 轮，已记录 ${recordedCaseIds.length} 轮`);
    }
  } else if (roundsData) {
    issue('PLAN_UNKNOWN', '无 scenario-setup.caseIds 或明确计划，计划完整性 UNKNOWN（不硬编码轮数）');
  }
  if (roundsData && rounds.length === 0) {
    issue('NOT_RUN', 'rounds 清单为 0 轮：未执行/空记录，不是完整通过');
  }

  // ---- 3) round 文件双向核对 ----
  const roundFileCandidates = entries.filter((name) => !SNAPSHOT_FILE.test(name)
    && !IDENTITY_FILES.some((re) => re.test(name)) && ROUND_FILE.test(name));
  const candidateByCase = new Map();
  for (const name of roundFileCandidates) {
    const m = name.match(ROUND_FILE);
    if (!candidateByCase.has(m[2])) candidateByCase.set(m[2], []);
    candidateByCase.get(m[2]).push(name);
  }
  const referencedSnapshots = new Set();
  // setup 失败只在无已记录轮次时是首次失败；已有轨迹时以轮次内
  // 显式失败为准（setup 文件可能是后续尝试的归档记录）。
  let firstFailure = null;
  const noteFailure = (caseId, detail) => {
    if (!firstFailure) firstFailure = { caseId, detail };
  };

  for (const r of rounds) {
    if (!isPlainObject(r) || !nonEmptyString(r.caseId)) continue;
    const expectedName = identity.group ? `${identity.group}-${r.caseId}.json` : null;
    const candidates = candidateByCase.get(r.caseId) ?? [];
    let roundFileName = null;
    if (expectedName && entries.includes(expectedName)) {
      roundFileName = expectedName;
      for (const extra of candidates.filter((n) => n !== expectedName)) {
        err('ROUND_FILE_DUPLICATE',
          `${r.caseId} 存在额外 round 文件 ${extra}（恰需 ${expectedName} 一个）`,
          { caseId: r.caseId, file: extra });
      }
    } else if (candidates.length === 1 && !expectedName) {
      [roundFileName] = candidates;
    } else if (candidates.length > 0) {
      err('ROUND_FILE_MISSING',
        `${r.caseId} 缺 round 文件 ${expectedName}（目录中只有 ${candidates.join(', ')}，疑似跨组/混入）`,
        { caseId: r.caseId, file: expectedName, category: 'completeness' });
    } else {
      err('ROUND_FILE_MISSING',
        `${r.caseId} 缺 round 文件 ${expectedName ?? `*-${r.caseId}.json`}（清单已记录但原件缺失）`,
        { caseId: r.caseId, file: expectedName, category: 'completeness' });
    }
    let roundData = null;
    if (roundFileName) {
      const resolvedRound = resolveInventoryFile(inventory, roundFileName);
      if (resolvedRound.error) {
        err(`ROUND_FILE_${resolvedRound.error.replace('REFERENCE_', '')}`,
          `${roundFileName} 不是本 attempt 普通原件（caseId=${r.caseId}）：${resolvedRound.detail}`,
          { caseId: r.caseId, file: roundFileName, category: 'completeness' });
      } else {
        const { ok, data } = readJsonFile(resolvedRound.path);
        if (!ok || !isPlainObject(data)) {
          err('ROUND_FILE_INVALID_JSON', `${roundFileName} 不是合法 JSON 对象（caseId=${r.caseId}）`,
            { caseId: r.caseId, file: roundFileName, category: 'completeness' });
        } else {
          roundData = data;
        }
      }
    }
    if (roundData) {
      if (roundData.caseId !== r.caseId) {
        err('ROUND_FILE_CASE_MISMATCH',
          `${roundFileName} 内容 caseId=${JSON.stringify(roundData.caseId)} 与清单 ${r.caseId} 不一致`,
          { caseId: r.caseId, file: roundFileName });
      }
      const { id: rid, invalid } = identityOf(roundData);
      for (const k of invalid) {
        err('IDENTITY_FIELD_INVALID', `${roundFileName} 身份字段 ${k} 为空或类型非法`,
          { caseId: r.caseId, file: roundFileName });
      }
      for (const [k, v] of Object.entries(rid)) {
        if (identity[k] !== undefined && identity[k] !== v) {
          err('ATTEMPT_MIX', `${roundFileName} 的 ${k}=${v} 与目录身份 ${identity[k]} 不一致`,
            { caseId: r.caseId, file: roundFileName });
        }
      }
      for (const field of KEY_ROUND_FIELDS) {
        if (r[field] === undefined || r[field] === null) continue;
        if (roundData[field] === undefined || roundData[field] === null) {
          err('ROUND_FILE_FIELD_MISSING',
            `${roundFileName} 缺清单已声明字段 ${field}（caseId=${r.caseId}，不得靠省略逃过核对）`,
            { caseId: r.caseId, file: roundFileName, category: 'completeness' });
        } else if (field === 'immediateSnapshot' || field === 'settledSnapshot') {
          const a = r[field];
          const b = roundData[field];
          if (!isPlainObject(a) || !isPlainObject(b)) {
            err('ATTEMPT_MIX',
              `${roundFileName} ${field} 类型与清单不一致（清单 ${typeof a} / round ${typeof b}，来自不同 attempt）`,
              { caseId: r.caseId, file: roundFileName });
          } else {
            for (const sub of ['status', 'file', 'hash']) {
              if (a[sub] !== undefined && b[sub] === undefined) {
                err('ROUND_FILE_FIELD_MISSING',
                  `${roundFileName} 缺清单已声明字段 ${field}.${sub}（caseId=${r.caseId}，不得靠省略逃过核对）`,
                  { caseId: r.caseId, file: roundFileName, category: 'completeness' });
              } else if (a[sub] === undefined && b[sub] !== undefined) {
                err('ATTEMPT_MIX',
                  `${roundFileName} ${field}.${sub}=${b[sub]} 为清单未声明值（声明不对称，来自不同 attempt）`,
                  { caseId: r.caseId, file: roundFileName });
              } else if (a[sub] !== undefined && a[sub] !== b[sub]) {
                err('ATTEMPT_MIX',
                  `${roundFileName} ${field}.${sub}=${b[sub]} 与清单 ${a[sub]} 不一致（来自不同 attempt）`,
                  { caseId: r.caseId, file: roundFileName });
              }
            }
          }
        } else if (roundData[field] !== r[field]) {
          err('ATTEMPT_MIX',
            `${roundFileName} ${field}=${roundData[field]} 与 rounds[${r.caseId}].${field}=${r[field]} 不一致（来自不同 attempt）`,
            { caseId: r.caseId, file: roundFileName });
        }
      }
    }
    if (r.followupError || r.idleError || r.error) {
      noteFailure(r.caseId, `${r.caseId} 记录了错误：${String(r.followupError ?? r.idleError ?? r.error).slice(0, 200)}`);
    }

    // ---- 4) snapshot 引用反查 ----
    // 声明 file 的快照（observed 与显式失败 alike）共用同一
    // group/case/类型核对与 inventory resolver，不悄悄略过。
    const verifyDeclaredSnapshot = (key, snap, kindSuffix) => {
      for (const problem of referenceIdentityProblems(snap.file, identity)) {
        err('ROUND_REFERENCE_MIX', `${r.caseId} ${key} ${problem}`, { caseId: r.caseId });
      }
      const base = basename(snap.file.replace(/\\/g, '/'));
      const sm = base.match(SNAPSHOT_FILE);
      if (sm) {
        if (identity.group && sm[1] !== identity.group) {
          err('ROUND_REFERENCE_MIX',
            `${r.caseId} ${key} 引用 ${base} 属 ${sm[1]} 组，与身份 group=${identity.group} 不一致（跨组引用）`,
            { caseId: r.caseId, file: base });
        }
        if (sm[2] !== r.caseId) {
          err('ROUND_REFERENCE_MIX',
            `${r.caseId} ${key} 引用 ${base} 属 ${sm[2]} 轮（跨轮引用）`,
            { caseId: r.caseId, file: base });
        }
        if (sm[3] !== kindSuffix) {
          err('ROUND_REFERENCE_MIX',
            `${r.caseId} ${key} 引用 ${base} 类型为 ${sm[3]}，与 ${kindSuffix} 不符`,
            { caseId: r.caseId, file: base });
        }
      } else if (ROUND_FILE.test(base) || EVENT_FILE.test(base)
        || IDENTITY_FILES.some((re) => re.test(base))) {
        err('ROUND_REFERENCE_MIX',
          `${r.caseId} ${key} 引用 ${base} 不是快照文件（引用类型错误）`,
          { caseId: r.caseId, file: base });
      } else {
        warn('SNAPSHOT_NAME_UNEXPECTED',
          `${r.caseId} ${key} 引用文件名 ${base} 不合 group-caseId-${kindSuffix}.json 格式`,
          { caseId: r.caseId, file: base });
      }
      referencedSnapshots.add(base);
      const resolved = resolveReference(inventory, snap.file);
      if (resolved.error) {
        const code = resolved.error === 'REFERENCE_MISSING'
          ? 'SNAPSHOT_FILE_MISSING' : `SNAPSHOT_${resolved.error.replace('REFERENCE_', '')}`;
        err(code, `${r.caseId} ${key} ${resolved.detail}`,
          { caseId: r.caseId, file: base, category: 'completeness' });
        return;
      }
      verifySnapshotFile(resolved.path, snap, r, key, err);
    };
    for (const key of ['immediateSnapshot', 'settledSnapshot']) {
      const snap = r[key];
      const kindSuffix = key === 'immediateSnapshot' ? 'immediate' : 'after';
      if (snap === undefined || snap === null) {
        issue('SNAPSHOT_REFERENCE_MISSING',
          `${r.caseId} ${key} 无引用声明，证据不可验证`, { caseId: r.caseId });
        continue;
      }
      if (!isPlainObject(snap)) {
        err('SNAPSHOT_REFERENCE_INVALID', `${r.caseId} ${key} 不是对象`, { caseId: r.caseId });
        continue;
      }
      const status = snap.status;
      const hasFile = nonEmptyString(snap.file);
      const hasHash = nonEmptyString(snap.hash);
      if (status === 'missing' || status === 'error') {
        issue('SNAPSHOT_EXPLICIT_FAILURE',
          `${r.caseId} ${key} 显式 ${status}：真实失败证据，不得当 observed/PASS`,
          { caseId: r.caseId });
        noteFailure(r.caseId, `${r.caseId} ${key} status=${status}`);
        if (!hasFile && !hasHash) continue;
        // 失败记录若仍声明已采集原件，按声明范围验证：file/hash
        // 须成对声明且原件须在本 inventory 内可验，不得悄悄略过。
        if (!hasFile || !hasHash) {
          err('SNAPSHOT_REFERENCE_INCOMPLETE',
            `${r.caseId} ${key} 显式 ${status} 但只声明 file/hash 之一（file=${JSON.stringify(snap.file)} hash=${JSON.stringify(snap.hash)}），已声明证据不可验证`,
            { caseId: r.caseId, category: 'completeness' });
        }
        if (hasFile) verifyDeclaredSnapshot(key, snap, kindSuffix);
        continue;
      }
      if (status !== undefined && status !== 'observed') {
        err('SNAPSHOT_STATUS_UNKNOWN',
          `${r.caseId} ${key} status=${JSON.stringify(status)} 未知，不得当 observed`,
          { caseId: r.caseId });
        issue('SNAPSHOT_UNVERIFIED', `${r.caseId} ${key} 状态未知不可验证`, { caseId: r.caseId });
        continue;
      }
      // observed 或已声明 file/hash：原件必须在本 attempt 内可验
      if (!hasFile || !hasHash) {
        err('SNAPSHOT_REFERENCE_INCOMPLETE',
          `${r.caseId} ${key} ${status === 'observed' ? 'observed 但' : ''}缺 file/hash 声明（file=${JSON.stringify(snap.file)} hash=${JSON.stringify(snap.hash)}），不可验证`,
          { caseId: r.caseId, category: 'completeness' });
        continue;
      }
      verifyDeclaredSnapshot(key, snap, kindSuffix);
    }
  }

  // 额外 round / snapshot 文件（清单外混入；含清单为空时）。
  // 清单损坏时 rounds 未知，不推断“不在清单中”。
  for (const name of manifestInvalid ? [] : roundFileCandidates) {
    const m = name.match(ROUND_FILE);
    if (byCase.has(m[2]) && (!identity.group || name === `${identity.group}-${m[2]}.json`)) continue;
    if (byCase.has(m[2])) continue; // 跨组重复已在上面报 ROUND_FILE_DUPLICATE/MISSING
    const resolvedExtra = resolveInventoryFile(inventory, name);
    if (resolvedExtra.error) {
      err(`ROUND_FILE_${resolvedExtra.error.replace('REFERENCE_', '')}`,
        `${name} 不是本 attempt 普通原件：${resolvedExtra.detail}`,
        { file: name, category: 'completeness' });
    } else {
      const { ok, data } = readJsonFile(resolvedExtra.path);
      if (!ok || !isPlainObject(data)) {
        err('ROUND_FILE_INVALID_JSON', `${name} 不是合法 JSON 对象`, { file: name, category: 'completeness' });
      } else if (data.caseId !== undefined && data.caseId !== m[2]) {
        err('ROUND_FILE_CASE_MISMATCH', `${name} 文件名 case=${m[2]} 与内容 caseId=${data.caseId} 不一致`,
          { file: name });
      }
    }
    err('ROUND_NOT_IN_ROUNDS', `${name} caseId=${m[2]} 不在 rounds 清单中（疑似其他 attempt 混入）`,
      { caseId: m[2], file: name });
  }
  for (const name of entries) {
    const sm = name.match(SNAPSHOT_FILE);
    if (!sm) continue;
    const entry = inventory.files.get(name);
    if (entry && entry.kind !== 'file' && !referencedSnapshots.has(name)) {
      const resolvedEntry = resolveInventoryFile(inventory, name);
      err(`SNAPSHOT_${(resolvedEntry.error ?? 'REFERENCE_NOT_REGULAR').replace('REFERENCE_', '')}`,
        `${name} 不是本 attempt 普通原件：${resolvedEntry.detail}`,
        { caseId: sm[2], file: name, category: 'completeness' });
    }
    if (!byCase.has(sm[2]) && !manifestInvalid) {
      err('SNAPSHOT_NOT_IN_ROUNDS',
        `${name} caseId=${sm[2]} 不在 rounds 清单中（疑似其他 attempt 混入）`,
        { caseId: sm[2], file: name });
    } else if (!referencedSnapshots.has(name) && entry?.kind === 'file') {
      warn('SNAPSHOT_UNREFERENCED',
        `${name} 未被 rounds 清单引用（不计作 observed 证据）`, { caseId: sm[2], file: name });
    }
  }

  // ---- 5) eventFile 反查：归属、envelope seq/session 绑定、覆盖 ----
  const eventCache = new Map(); // resolved path -> {sids, seqs, records}
  const parseEventFile = (path, label, caseId) => {
    if (eventCache.has(path)) return eventCache.get(path);
    const result = { sids: new Set(), seqs: new Set(), records: 0 };
    let text;
    try {
      text = readFileSync(path, 'utf8');
    } catch (e) {
      err('EVENT_FILE_UNREADABLE', `${label} 不可读：${e.message}`,
        { caseId, file: basename(path), category: 'completeness' });
      eventCache.set(path, result);
      return result;
    }
    const duplicateSeqs = new Set();
    let invalidSeqCount = 0;
    text.split(/\r?\n/).forEach((line, i) => {
      if (line.trim() === '') return; // 原宿主格式容忍空行
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        err('EVENT_FILE_INVALID_LINE', `${label} 第 ${i + 1} 行不是合法 JSON`,
          { caseId, file: basename(path), category: 'completeness' });
        return;
      }
      result.records += 1;
      const envelope = envelopeOf(obj);
      if (envelope.seqInvalid) invalidSeqCount += 1;
      if (envelope.seq !== null) {
        if (result.seqs.has(envelope.seq)) duplicateSeqs.add(envelope.seq);
        result.seqs.add(envelope.seq);
      }
      if (envelope.sessionId) result.sids.add(envelope.sessionId);
    });
    for (const sid of result.sids) {
      if (identity.sessionId && sid !== identity.sessionId) {
        err('ATTEMPT_MIX',
          `${label} envelope sessionId=${sid}，与目录身份 ${identity.sessionId} 不一致`,
          { caseId, file: basename(path) });
      }
    }
    if (duplicateSeqs.size > 0) {
      issue('EVENT_SEQ_DUPLICATE',
        `${label} envelope seq 重复：${[...duplicateSeqs].sort((a, b) => a - b).slice(0, 20).join(',')}（重复载入/混 attempt 不可证，覆盖不完整）`,
        { caseId, file: basename(path) });
    }
    if (invalidSeqCount > 0) {
      issue('EVENT_SEQ_INVALID',
        `${label} 有 ${invalidSeqCount} 条 envelope seq 类型非法，序号覆盖 UNKNOWN`,
        { caseId, file: basename(path) });
    }
    eventCache.set(path, result);
    return result;
  };

  const referencedEventPaths = new Set();
  const referencedEventNames = new Set();
  for (const r of rounds) {
    if (!isPlainObject(r) || !nonEmptyString(r.caseId)) continue;
    // 覆盖边界独立核对：缺任一 -> UNKNOWN；类型错/反向 -> 不完整。
    // 不因事件文件里有任意 seq 就推断覆盖完整。
    const hasStart = r.eventSeqStart !== undefined && r.eventSeqStart !== null;
    const hasEnd = r.eventSeqEnd !== undefined && r.eventSeqEnd !== null;
    let window = null;
    if (!hasStart || !hasEnd) {
      issue('EVENT_COVERAGE_UNKNOWN',
        `${r.caseId} 缺 ${!hasStart && !hasEnd ? 'eventSeqStart/eventSeqEnd' : (!hasStart ? 'eventSeqStart' : 'eventSeqEnd')} 声明，事件覆盖 UNKNOWN（不得判完整）`,
        { caseId: r.caseId });
    } else if (!Number.isInteger(r.eventSeqStart) || !Number.isInteger(r.eventSeqEnd)
      || r.eventSeqStart < 0 || r.eventSeqEnd < 0) {
      err('EVENT_COVERAGE_INVALID',
        `${r.caseId} eventSeqStart/eventSeqEnd 类型非法（${JSON.stringify(r.eventSeqStart)}..${JSON.stringify(r.eventSeqEnd)}，须为非负整数）`,
        { caseId: r.caseId, category: 'completeness' });
    } else if (r.eventSeqStart > r.eventSeqEnd) {
      err('EVENT_COVERAGE_INVALID',
        `${r.caseId} eventSeqStart=${r.eventSeqStart} 大于 eventSeqEnd=${r.eventSeqEnd}（反向窗口）`,
        { caseId: r.caseId, category: 'completeness' });
    } else {
      window = { start: r.eventSeqStart, end: r.eventSeqEnd };
    }
    if (r.userEventSeq !== undefined && r.userEventSeq !== null) {
      if (!Number.isInteger(r.userEventSeq) || r.userEventSeq < 0) {
        err('EVENT_COVERAGE_INVALID',
          `${r.caseId} userEventSeq 类型非法（${JSON.stringify(r.userEventSeq)}，须为非负整数）`,
          { caseId: r.caseId, category: 'completeness' });
      } else if (window && (r.userEventSeq < window.start || r.userEventSeq > window.end)) {
        err('EVENT_COVERAGE_INVALID',
          `${r.caseId} userEventSeq=${r.userEventSeq} 超出声明窗口 ${window.start}..${window.end}`,
          { caseId: r.caseId, category: 'completeness' });
      }
    }
    if (r.eventFile === undefined || r.eventFile === null) {
      issue('EVENT_REFERENCE_MISSING', `${r.caseId} 无 eventFile 声明，事件证据不可验证`,
        { caseId: r.caseId });
      continue;
    }
    if (!nonEmptyString(r.eventFile)) {
      err('EVENT_REFERENCE_INVALID', `${r.caseId} eventFile 为空或类型非法`, { caseId: r.caseId });
      continue;
    }
    for (const problem of referenceIdentityProblems(r.eventFile, identity)) {
      err('ROUND_REFERENCE_MIX', `${r.caseId} eventFile ${problem}`, { caseId: r.caseId });
    }
    const base = basename(r.eventFile.replace(/\\/g, '/'));
    referencedEventNames.add(base);
    const em = base.match(EVENT_FILE);
    if (em && identity.group && em[1] !== identity.group) {
      err('ROUND_REFERENCE_MIX',
        `${r.caseId} eventFile 引用 ${base} 属 ${em[1]} 组，与身份 group=${identity.group} 不一致（跨组引用）`,
        { caseId: r.caseId, file: base });
    } else if (!em && (ROUND_FILE.test(base) || SNAPSHOT_FILE.test(base)
      || IDENTITY_FILES.some((re) => re.test(base)))) {
      err('ROUND_REFERENCE_MIX',
        `${r.caseId} eventFile 引用 ${base} 不是 session-events 文件（引用类型错误）`,
        { caseId: r.caseId, file: base });
    }
    const resolved = resolveReference(inventory, r.eventFile);
    if (resolved.error) {
      const code = resolved.error === 'REFERENCE_MISSING'
        ? 'EVENT_FILE_MISSING' : `EVENT_${resolved.error.replace('REFERENCE_', '')}`;
      err(code, `${r.caseId} eventFile ${resolved.detail}`,
        { caseId: r.caseId, file: base, category: 'completeness' });
      continue;
    }
    referencedEventPaths.add(resolved.path);
    const parsed = parseEventFile(resolved.path, base, r.caseId);
    if (parsed.records === 0) {
      issue('EVENT_LOG_EMPTY',
        `${r.caseId} eventFile ${base} 无记录，事件覆盖 UNKNOWN（缺日志不证明零事件）`,
        { caseId: r.caseId, file: base });
    } else if (parsed.sids.size === 0) {
      issue('EVENT_SESSION_UNKNOWN',
        `${r.caseId} eventFile ${base} 无 envelope sessionId 记录，session 绑定 UNKNOWN`,
        { caseId: r.caseId, file: base });
    }
    if (window && parsed.records > 0) {
      if (parsed.seqs.size === 0) {
        issue('EVENT_COVERAGE_UNKNOWN',
          `${r.caseId} eventFile ${base} 无 envelope seq 记录（payload 内嵌 seq 不算），序号覆盖 UNKNOWN`,
          { caseId: r.caseId, file: base });
      } else {
        let present = 0;
        for (const seq of parsed.seqs) {
          if (seq >= window.start && seq <= window.end) present += 1;
        }
        const missingCount = (window.end - window.start + 1) - present;
        if (missingCount > 0) {
          err('EVENT_COVERAGE_MISSING',
            `${r.caseId} eventFile ${base} 声明 seq 范围 ${window.start}..${window.end} 缺 ${missingCount} 个 envelope 序号`,
            { caseId: r.caseId, file: base, category: 'completeness' });
        }
        if (Number.isInteger(r.userEventSeq) && r.userEventSeq >= window.start
          && r.userEventSeq <= window.end && !parsed.seqs.has(r.userEventSeq)) {
          err('EVENT_COVERAGE_MISSING',
            `${r.caseId} userEventSeq=${r.userEventSeq} 不在 eventFile ${base} envelope seq 中`,
            { caseId: r.caseId, file: base, category: 'completeness' });
        }
      }
    }
  }
  // 目录内未被引用的 session-events 同样核归属/session 绑定/跨组
  for (const name of entries.filter((n) => EVENT_FILE.test(n))) {
    const em = name.match(EVENT_FILE);
    if (identity.group && em[1] !== identity.group) {
      err('ATTEMPT_MIX', `${name} 属 ${em[1]} 组，与身份 group=${identity.group} 不一致`,
        { file: name });
    }
    const resolved = resolveInventoryFile(inventory, name);
    if (resolved.error) {
      if (!referencedEventNames.has(name)) {
        err(`EVENT_${resolved.error.replace('REFERENCE_', '')}`,
          `${name} 不是本 attempt 普通原件：${resolved.detail}`,
          { file: name, category: 'completeness' });
      }
      continue;
    }
    if (!referencedEventPaths.has(resolved.path)) parseEventFile(resolved.path, name, undefined);
  }

  if (!firstFailure && setupFailure && rounds.length === 0) {
    firstFailure = { caseId: null, detail: `scenario-setup 失败：${setupFailure}` };
  } else if (setupFailure && rounds.length > 0) {
    warn('SETUP_FAILURE_WITH_ROUNDS',
      `scenario-setup 记录失败（${setupFailure}）但已有 ${rounds.length} 轮记录，首次失败以轮次轨迹为准`);
  }
  return finish(dir, identity, errors, warnings, issues, rounds.length,
    planCount, firstFailure, missingCaseIds, manifestInvalid);
}

function verifySnapshotFile(path, snap, round, key, err) {
  const base = basename(path);
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (e) {
    err('SNAPSHOT_FILE_UNREADABLE', `${round.caseId} ${key} ${base} 不可读：${e.message}`,
      { caseId: round.caseId, file: base, category: 'completeness' });
    return;
  }
  try {
    JSON.parse(bytes.toString('utf8'));
  } catch {
    err('SNAPSHOT_FILE_INVALID_JSON', `${round.caseId} ${key} ${base} 不是合法 JSON`,
      { caseId: round.caseId, file: base, category: 'completeness' });
  }
  if (nonEmptyString(snap.hash)) {
    if (!/^[0-9a-fA-F]{64}$/.test(snap.hash.trim())) {
      err('SNAPSHOT_HASH_INVALID', `${round.caseId} ${key} 声明 hash 格式非法：${snap.hash}`,
        { caseId: round.caseId, file: base });
    } else {
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== snap.hash.trim().toLowerCase()) {
        err('SNAPSHOT_HASH_MISMATCH',
          `${round.caseId} ${key} ${base} sha256 与记录不一致（疑似其他 attempt 覆盖）`,
          { caseId: round.caseId, file: base });
      }
    }
  }
}

function finish(dir, identity, errors, warnings, issues, recordedRounds,
  plannedRounds, firstFailure, missingCaseIds = [], manifestInvalid = false) {
  let status;
  if (recordedRounds === 0 && errors.length === 0) status = 'NOT_RUN';
  // 坏/多 rounds 清单是已声明记录损坏（INCOMPLETE），不是未执行
  else if (errors.length > 0) {
    status = recordedRounds === 0 && !manifestInvalid ? 'NOT_RUN' : 'INCOMPLETE';
  }
  else if (issues.some((i) => i.code === 'NOT_RUN')) status = 'NOT_RUN';
  else if (issues.length > 0 && issues.every((i) => i.code === 'PLAN_UNKNOWN')) status = 'UNKNOWN';
  else if (issues.length > 0) status = 'PARTIAL';
  else status = 'COMPLETE';
  return {
    dir,
    identity,
    identityKey: identityKey(identity),
    errors,
    warnings,
    rounds: recordedRounds,
    recordedRounds,
    plannedRounds: plannedRounds ?? null,
    missingCaseIds,
    consistency: errors.length === 0 ? 'OK' : 'FAIL',
    completeness: {
      status,
      plannedRounds: plannedRounds ?? null,
      recordedRounds,
      missingCaseIds,
      issues,
    },
    evidenceCompleteness: status,
    businessResult: 'NOT_DERIVED',
    firstFailure: firstFailure ?? null,
  };
}

/** 两 attempt 是否同一逻辑 attempt（路径别名或身份相同）。 */
function duplicateReason(a, b) {
  if (canonicalPath(a.dir) === canonicalPath(b.dir)) {
    return `同一目录重复传入/路径别名/父子 root 重叠：${a.dir}`;
  }
  const ia = a.identity;
  const ib = b.identity;
  const same = (keys) => keys.every((k) => ia[k] !== undefined && ia[k] === ib[k]);
  if (same(['runId', 'group', 'scenarioId', 'sessionId'])) {
    return `不同目录拷贝同一身份 tuple=${identityKey(ia)} 与 ${identityKey(ib)}（${a.dir} / ${b.dir}）`;
  }
  if (same(['runId', 'group', 'scenarioId', 'attemptId'])) {
    return `同一 attemptId 身份重复：tuple=${identityKey(ia)} 与 ${identityKey(ib)}（${a.dir} / ${b.dir}）`;
  }
  return null;
}

export function checkRoots(roots) {
  const attempts = [];
  for (const root of roots) {
    let isDir = false;
    try {
      isDir = statSync(root).isDirectory();
    } catch { /* 不存在 */ }
    if (!isDir) {
      attempts.push(finish(canonicalPath(root), {}, [{
        code: 'ROOT_NOT_FOUND', dir: canonicalPath(root),
        detail: '证据目录不存在或不是目录', category: 'consistency',
      }], [], [], 0, null, null));
      continue;
    }
    let dirs;
    try {
      dirs = findAttemptDirs(root);
    } catch (e) {
      attempts.push(finish(canonicalPath(root), {}, [{
        code: 'ATTEMPT_CHECK_ERROR', dir: canonicalPath(root),
        detail: `attempt 发现失败：${e.message}`, category: 'consistency',
      }], [], [], 0, null, null));
      continue;
    }
    if (dirs.length === 0) {
      attempts.push(finish(canonicalPath(root), {}, [{
        code: 'NO_ATTEMPT_FOUND', dir: canonicalPath(root),
        detail: '未找到含 harness/rounds 的 attempt 目录', category: 'consistency',
      }], [], [], 0, null, null));
      continue;
    }
    for (const dir of dirs) {
      try {
        attempts.push(checkAttemptDir(dir));
      } catch (e) {
        // 单个坏 attempt 结构化诊断，不中断其他目录检查
        attempts.push(finish(canonicalPath(dir), {}, [{
          code: 'ATTEMPT_CHECK_ERROR', dir: canonicalPath(dir),
          detail: `attempt 检查异常：${e.message}`, category: 'completeness',
        }], [], [], 0, null, null, [], true));
      }
    }
  }
  // 跨 root 重复（重复参数/别名/重叠/拷贝同身份）：明确拒绝不双计
  for (let j = 0; j < attempts.length; j += 1) {
    for (let i = 0; i < j; i += 1) {
      const reason = duplicateReason(attempts[i], attempts[j]);
      if (reason) {
        attempts[j].errors.push({
          code: 'DUPLICATE_ATTEMPT', dir: attempts[j].dir,
          detail: `${reason}；严格汇总拒绝重复计数，不合并副本`,
          category: 'consistency',
        });
        attempts[j].consistency = 'FAIL';
        if (attempts[j].completeness.status === 'COMPLETE') {
          attempts[j].completeness.status = 'INCOMPLETE';
          attempts[j].evidenceCompleteness = 'INCOMPLETE';
        }
        break;
      }
    }
  }
  return attempts;
}

/**
 * 严格汇总：重复/不一致/不完整/未知计划/同组多 attempt 一律拒绝
 * 输出成功总数；单列每 attempt 已记录轮数、完整性、首次失败。
 */
export function summarize(attempts) {
  const problems = [];
  const seenProblem = new Set();
  const addProblem = (p) => {
    if (!seenProblem.has(p)) {
      seenProblem.add(p);
      problems.push(p);
    }
  };
  for (const a of attempts) {
    for (const e of a.errors) addProblem(`${a.dir}: [${e.code}] ${e.detail}`);
    const status = a.completeness?.status ?? a.evidenceCompleteness ?? 'UNKNOWN';
    if (status !== 'COMPLETE') {
      const detail = (a.completeness?.issues ?? []).map((i) => i.detail).join('；');
      addProblem(`${a.dir}: [EVIDENCE_${status}] 证据完整性 ${status}`
        + `（已记录 ${a.recordedRounds ?? a.rounds} 轮`
        + `${a.plannedRounds != null ? ` / 计划 ${a.plannedRounds} 轮` : ' / 计划 UNKNOWN'}）`
        + `${detail ? `：${detail}` : ''}，不进入完整验收统计`);
    }
    const missing = REQUIRED_IDENTITY.filter((k) => !a.identity?.[k]);
    if (missing.length > 0 && !a.errors.some((e) => e.code === 'IDENTITY_INCOMPLETE')) {
      addProblem(`${a.dir}: [IDENTITY_INCOMPLETE] 身份不完整（缺 ${missing.join('/')}），拒绝汇总`);
    }
  }
  for (let j = 0; j < attempts.length; j += 1) {
    for (let i = 0; i < j; i += 1) {
      const reason = duplicateReason(attempts[i], attempts[j]);
      if (reason && !attempts[j].errors.some((e) => e.code === 'DUPLICATE_ATTEMPT')) {
        addProblem(`[DUPLICATE_ATTEMPT] ${reason}；拒绝重复计数，不合并副本`);
      }
    }
  }
  const bySlot = new Map();
  for (const a of attempts) {
    const { runId, group, scenarioId, sessionId, attemptId } = a.identity ?? {};
    if (!runId || !group || !scenarioId || !sessionId) continue;
    const key = JSON.stringify([runId, group, scenarioId]);
    const prev = bySlot.get(key);
    if (prev && (prev.sessionId !== sessionId
      || (prev.attemptId && attemptId && prev.attemptId !== attemptId))) {
      addProblem(`[ATTEMPT_SELECTION_REQUIRED] ${runId}/${group}/${scenarioId} 存在多个 attempt`
        + `（session ${prev.sessionId} 与 ${sessionId}），汇总拒绝混 attempt/自动合并；请明确选择单个 attempt 后重试`);
    } else if (!prev) {
      bySlot.set(key, a.identity);
    }
  }
  const attemptSummaries = attempts.map((a) => ({
    dir: a.dir,
    identity: a.identity,
    identityKey: a.identityKey ?? identityKey(a.identity ?? {}),
    recordedRounds: a.recordedRounds ?? a.rounds,
    plannedRounds: a.plannedRounds ?? null,
    consistency: a.consistency ?? (a.errors.length === 0 ? 'OK' : 'FAIL'),
    completeness: a.completeness?.status ?? a.evidenceCompleteness ?? 'UNKNOWN',
    missingCaseIds: a.missingCaseIds ?? [],
    firstFailure: a.firstFailure ?? null,
    businessResult: 'NOT_DERIVED',
  }));
  if (problems.length > 0) {
    return { ok: false, refused: true, problems, attempts: attemptSummaries };
  }
  return {
    ok: true,
    attempts: attemptSummaries.map((a) => ({ ...a, rounds: a.recordedRounds })),
    totalRounds: attemptSummaries.reduce((n, a) => n + a.recordedRounds, 0),
    businessResult: 'NOT_DERIVED',
  };
}

function describeAttempt(a) {
  const id = a.identity;
  const lines = [
    `${a.errors.length === 0 ? 'OK  ' : 'FAIL'} ${a.dir}`
    + ` run=${id.runId ?? '?'} group=${id.group ?? '?'} scenario=${id.scenarioId ?? '?'}`
    + ` session=${id.sessionId ?? '?'}${id.attemptId ? ` attempt=${id.attemptId}` : ''}`
    + ` recorded=${a.recordedRounds}${a.plannedRounds != null ? `/${a.plannedRounds}` : '/UNKNOWN'}`,
    `  一致性 consistency=${a.consistency}（错误 ${a.errors.length} 项）`
    + ` 证据完整性 completeness=${a.completeness.status}`
    + `${a.missingCaseIds.length ? ` 缺轮=${a.missingCaseIds.join(',')}` : ''}`
    + ` 业务结果 businessResult=NOT_DERIVED（脚本不推导）`,
  ];
  if (a.firstFailure) {
    lines.push(`  首次失败 firstFailure=${a.firstFailure.caseId ?? '-'}：${a.firstFailure.detail}`);
  }
  for (const i of a.completeness.issues) lines.push(`  [${i.code}] ${i.detail}`);
  for (const e of a.errors) lines.push(`  [${e.code}] ${e.detail}`);
  for (const w of a.warnings) lines.push(`  [warn ${w.code}] ${w.detail}`);
  return lines;
}

function main(argv) {
  const summarizeMode = argv.includes('--summarize');
  const jsonMode = argv.includes('--json');
  const roots = argv.filter((a) => !a.startsWith('--'));
  if (roots.length === 0) {
    console.error('用法: node check-attempt-consistency.mjs [--summarize] [--json] <证据目录...>');
    return 2;
  }
  const attempts = checkRoots(roots);
  if (summarizeMode) {
    const result = summarize(attempts);
    if (!result.ok) {
      if (jsonMode) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.error('汇总拒绝（重复/不一致/不完整，不输出成功总数）：');
        for (const p of result.problems) console.error(`  - ${p}`);
        console.error('已记录轨迹（单列，不计入完整验收）：');
        for (const a of result.attempts) {
          console.error(`  ${a.identity.runId ?? '?'} ${a.identity.group ?? '?'} ${a.identity.scenarioId ?? '?'}`
            + ` session=${a.identity.sessionId ?? '?'} recorded=${a.recordedRounds}`
            + `/${a.plannedRounds ?? 'UNKNOWN'} consistency=${a.consistency}`
            + ` completeness=${a.completeness}`
            + `${a.firstFailure ? ` firstFailure=${a.firstFailure.caseId ?? '-'}` : ''}`
            + ` businessResult=NOT_DERIVED dir=${a.dir}`);
        }
      }
      return 1;
    }
    if (jsonMode) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`汇总 OK：${result.attempts.length} 个 attempt，共 ${result.totalRounds} 轮`
        + '（一致性 OK、证据完整；业务结果 NOT_DERIVED，记录齐全不代表业务通过）');
      for (const a of result.attempts) {
        console.log(`  ${a.identity.runId} ${a.identity.group} ${a.identity.scenarioId}`
          + ` session=${a.identity.sessionId} rounds=${a.recordedRounds}`
          + ` completeness=${a.completeness} dir=${a.dir}`);
      }
    }
    return 0;
  }
  const errorCount = attempts.reduce((n, a) => n + a.errors.length, 0);
  if (jsonMode) {
    console.log(JSON.stringify({
      ok: errorCount === 0,
      consistencyOk: errorCount === 0,
      attempts,
      businessResult: 'NOT_DERIVED',
    }, null, 2));
  } else {
    for (const a of attempts) for (const line of describeAttempt(a)) console.log(line);
    const completeness = attempts.map((a) => a.completeness.status).join('/');
    console.log(errorCount === 0
      ? `attempt 一致性 OK（${attempts.length} 个 attempt）；证据完整性 ${completeness}；业务结果 NOT_DERIVED`
      : `attempt 一致性 FAIL（${errorCount} 项，${attempts.length} 个 attempt）；证据完整性 ${completeness}；业务结果 NOT_DERIVED`);
  }
  return errorCount === 0 ? 0 : 1;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exit(main(process.argv.slice(2)));
