#!/usr/bin/env node
/**
 * 最小卸载辅助脚本（只清理本插件）。
 *
 * 针对 `dsh plugin remove` 之后仍可能残留的两类东西：
 *   1. profile / patch（cordis.yml、cordis.patch.yml 等）里本插件的条目（含其 config 段）；
 *   2. 指向本插件目录的符号链接。
 *
 * 条目识别（兼容真实宿主的两种写法）：
 *   - `- name: umcm-dsh-go`
 *   - `- id: umcm-dsh-go`
 *   条目边界 = 从该 `- ` 行起，到「下一个同级 `- ` 条目」之前为止，且只删到本条目最后一个非空非注释行。
 *
 * 严格边界：
 *   - 只删除 name/id 为 umcm-dsh-go / umcm_dsh_go 的条目；
 *   - 只删除「确实是符号链接、且目标目录 package.json 的 name 是 umcm-dsh-go-adapter」的链接；
 *   - 不修改宿主引擎、不删除 Core 数据、不触碰其他插件与宿主配置；
 *   - 真实目录（不是符号链接）一律不删，只报告；
 *   - **无法可靠解析时拒绝自动修改**（退出码 1），只给出精确的人工清理说明；
 *   - 修改 profile 前先写一份备份。
 *
 * 用法：
 *   node scripts/uninstall.mjs --profile <cordis.yml> [--plugin-dir <dir>] [--dry-run]
 *   node scripts/uninstall.mjs --patch <cordis.patch.yml> [--dry-run]
 *
 * 退出码：0 完成（含「没有可清理内容」）；1 拒绝执行（需要人工处理）；2 参数错误。
 */

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, unlinkSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

// 实机首轮缺陷修复：真实宿主使用的包名是 `umcm-dsh-go-adapter`，同时保留旧名称兼容。
// 只做**精确**匹配：`umcm-dsh-go-adapter-extra`、`my-umcm-dsh-go` 等相似名称一律不视为本插件。
const PLUGIN_NAMES = new Set(['umcm-dsh-go', 'umcm_dsh_go', 'umcm-dsh-go-adapter', 'umcm_dsh_go_adapter']);
const PACKAGE_NAMES = new Set(['umcm-dsh-go-adapter', 'umcm_dsh_go_adapter', 'umcm-dsh-go', 'umcm_dsh_go']);
const ID_KEYS = new Set(['name', 'id']);

/** 本插件名称（精确）出现在一行中：前后必须是非名称字符，避免把相似名称当成本插件。 */
const NAME_PATTERN = String.raw`umcm[-_]dsh[-_]go(?:[-_]adapter)?`;
const EXACT_MENTION = new RegExp(`(^|[^A-Za-z0-9_-])${NAME_PATTERN}([^A-Za-z0-9_-]|$)`);
const LOOSE_MENTION = /umcm[-_]dsh[-_]go/;
/** 子条目首行 `- name: <本插件>` / `- id: <本插件>`（精确）。 */
const SUB_ID_LINE = new RegExp(`^\\s*-\\s+(?:name|id):\\s*['"]?${NAME_PATTERN}['"]?\\s*(#.*)?$`);

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

const profilePath = arg('profile');
const patchPath = arg('patch');
const pluginDir = arg('plugin-dir');
const dryRun = process.argv.includes('--dry-run');

if (profilePath === null && pluginDir === null && patchPath === null) {
  process.stderr.write(
    '用法：node scripts/uninstall.mjs [--profile <cordis.yml>] [--patch <cordis.patch.yml>] [--plugin-dir <dir>] [--dry-run]\n',
  );
  process.exit(2);
}

const report = {
  removedEntries: [],
  removedLinks: [],
  kept: [],
  refused: [],
  backup: null,
  dryRun,
  manual: [],
};

function stripQuotes(v) {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

/** 取标量值：去引号，并去掉未加引号值后面的行内注释。 */
function valueOf(raw) {
  const t = String(raw).trim();
  if (t.startsWith('"') || t.startsWith("'")) {
    const q = t[0];
    const end = t.indexOf(q, 1);
    return end > 0 ? t.slice(1, end) : stripQuotes(t);
  }
  const hash = t.search(/\s#/);
  return (hash >= 0 ? t.slice(0, hash) : t).trim();
}

/** 子条目首行（`- name: x` / `- id: x`）里的标识值。 */
function identityOf(line) {
  const m = /^\s*-\s+(?:name|id):\s*(.*)$/.exec(line);
  return m === null ? 'umcm-dsh-go' : valueOf(m[1]);
}

function refuse(reason, manual) {
  report.refused.push(reason);
  if (manual !== undefined) report.manual.push(manual);
}

/* ------------------------------ 1. profile 条目 ------------------------------ */
if (profilePath !== null) {
  if (!existsSync(profilePath)) {
    process.stderr.write(`未找到 profile：${profilePath}\n`);
    process.exit(1);
  }
  const original = readFileSync(profilePath, 'utf8');
  const lines = original.split('\n');

  const pluginsIdx = lines.findIndex((l) => /^plugins:\s*(#.*)?$/.test(l));
  if (pluginsIdx === -1) {
    report.kept.push('profile 中没有 plugins: 块，未改动');
  } else if (/^plugins:\s*\[/.test(lines[pluginsIdx])) {
    // 流式写法：plugins: [a, b] —— 无法安全地按行判定边界。
    refuse(
      'plugins 使用了流式数组写法（plugins: [...]），无法可靠判定条目边界',
      `请人工编辑 ${profilePath}：在第 ${pluginsIdx + 1} 行的数组中只删除 umcm-dsh-go 这一项，其余保持不变。`,
    );
  } else {
    const blockIndent = lines[pluginsIdx].match(/^\s*/)[0].length;
    let end = lines.length;
    for (let i = pluginsIdx + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
      const indent = line.match(/^\s*/)[0].length;
      if (indent <= blockIndent) {
        end = i;
        break;
      }
    }

    /** @type {{line:number, indent:number, key:string, value:string}[]} */
    const items = [];
    let parseError = null;
    for (let i = pluginsIdx + 1; i < end && parseError === null; i += 1) {
      const line = lines[i];
      if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
      const m = /^(\s*)-(\s+)(.*)$/.exec(line);
      if (m === null) {
        // 块内非条目行：必须比最近一个条目缩进更深（属于它的 config 段）。
        const indent = line.match(/^\s*/)[0].length;
        if (items.length === 0 || indent <= items[items.length - 1].indent) {
          parseError = { line: i + 1, reason: 'plugins 块内出现无法归属到任何条目的行' };
        }
        continue;
      }
      const indent = m[1].length;
      if (items.length > 0 && indent !== items[0].indent) {
        parseError = { line: i + 1, reason: 'plugins 条目缩进不一致' };
        break;
      }
      const rest = m[3].trim();
      if (rest.startsWith('{') || rest.startsWith('[')) {
        parseError = { line: i + 1, reason: '条目使用了行内流式映射（- { id: ... }）' };
        break;
      }
      const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(rest);
      if (kv === null) {
        parseError = { line: i + 1, reason: '条目首行不是 `key: value` 形式' };
        break;
      }
      items.push({ line: i, indent, key: kv[1], value: valueOf(kv[2]) });
    }

    if (parseError !== null) {
      refuse(
        `plugins 块解析失败（第 ${parseError.line} 行：${parseError.reason}）`,
        `未修改任何文件。请人工打开 ${profilePath}，只删除 name/id 为 umcm-dsh-go 的那一个条目`
          + `（从它的 "- name:" 或 "- id:" 行起，到下一个 "- " 条目之前为止），其他条目与宿主配置保持不变。`,
      );
    } else if (items.length === 0) {
      report.kept.push('plugins 块内没有条目，未改动');
    } else {
      const targets = items.filter((it) => ID_KEYS.has(it.key) && PLUGIN_NAMES.has(it.value));
      if (targets.length === 0) {
        // 条目首行不是 name/id，但块内其它行出现了本插件标识：无法安全判定边界 → 拒绝自动修改。
        const elsewhere = [];
        for (let i = pluginsIdx + 1; i < end; i += 1) {
          const m = /^\s*(name|id):\s*['"]?umcm[-_]dsh[-_]go(?:[-_]adapter)?['"]?\s*(#.*)?$/.exec(lines[i]);
          if (m !== null) elsewhere.push(i + 1);
        }
        if (elsewhere.length > 0) {
          refuse(
            `plugins 块内第 ${elsewhere.join('、')} 行出现了 umcm-dsh-go，但它不是条目首行，无法可靠判定条目边界`,
            `未修改任何文件。请人工打开 ${profilePath}，删除第 ${elsewhere[0]} 行所属的那一个条目`
              + '（从它的 "- " 行起到下一个同级 "- " 条目之前为止），其他条目与宿主配置保持不变。',
          );
        } else {
          report.kept.push('profile 中没有 umcm-dsh-go 条目（name/id 两种写法都已检查），未改动');
        }
      } else {
        const drop = new Set();
        for (const t of targets) {
          const idx = items.indexOf(t);
          const nextStart = idx + 1 < items.length ? items[idx + 1].line : end;
          // 只删到本条目最后一个非空、非注释行，避免误删下一个条目的注释或分隔空行。
          let last = t.line;
          for (let i = t.line; i < nextStart; i += 1) {
            const trimmed = lines[i].trim();
            if (trimmed === '' || trimmed.startsWith('#')) continue;
            last = i;
          }
          for (let i = t.line; i <= last; i += 1) drop.add(i);
          report.removedEntries.push({ key: t.key, name: t.value, fromLine: t.line + 1, toLine: last + 1 });
        }
        if (dryRun) {
          report.kept.push(`--dry-run：将删除 ${drop.size} 行（未写盘）`);
        } else {
          const backup = `${profilePath}.umcm-backup-${Date.now()}`;
          copyFileSync(profilePath, backup);
          report.backup = backup;
          const kept = lines.filter((_, i) => !drop.has(i));
          writeFileSync(profilePath, kept.join('\n'), 'utf8');
        }
      }
    }
  }
}


/* ------------------------------ 3. cordis.patch.yml（- insert: 补丁列表） ------------------------------ */
if (patchPath !== null) {
  if (!existsSync(patchPath)) {
    process.stderr.write(`未找到 patch 文件：${patchPath}\n`);
    process.exit(1);
  }
  const original = readFileSync(patchPath, 'utf8');
  const lines = original.split('\n');

  // 顶层条目：`- insert:`（真实宿主补丁列表写法）。其它顶层写法一律不自动处理。
  const entries = [];
  let structureError = null;
  let baseIndent = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const indent = line.match(/^\s*/)[0].length;
    const m = /^(\s*)- (.*)$/.exec(line);
    if (baseIndent === null) {
      if (m === null) {
        structureError = { line: i + 1, reason: '首个非空行不是 `- ` 条目行' };
        break;
      }
      baseIndent = indent;
    }
    if (indent > baseIndent) continue; // 属于上一个条目的块内容
    if (m === null) {
      structureError = { line: i + 1, reason: '顶层出现非 `- ` 条目行' };
      break;
    }
    if (indent !== baseIndent) {
      structureError = { line: i + 1, reason: '顶层条目缩进不一致' };
      break;
    }
    entries.push({ line: i, indent, rest: m[2].trim() });
  }

  if (structureError !== null) {
    if (EXACT_MENTION.test(original)) {
      refuse(
        `patch 文件结构无法可靠解析（第 ${structureError.line} 行：${structureError.reason}）`,
        `未修改任何文件。请人工打开 ${patchPath}，只删除包含 umcm-dsh-go 的那一个 "- insert:" 条目`
          + '（从它的 "- insert:" 行起，到下一个顶层 "- " 条目之前为止），其他补丁与宿主配置保持不变。',
      );
    } else if (LOOSE_MENTION.test(original)) {
      report.kept.push('patch 文件结构无法解析，其中只出现相似名称（非本插件），未改动');
    } else {
      report.kept.push('patch 文件结构无法解析，但其中没有 umcm-dsh-go，未改动');
    }
  } else if (entries.length === 0) {
    report.kept.push('patch 文件没有条目，未改动');
  } else {
    // 本文件的修改计划：出现任何「无法可靠判定」的结构时，整份文件不做任何修改。
    const plan = { drop: new Set(), removed: [], kept: [], refused: [], manual: [] };
    const refuseLocal = (reason, manual) => {
      plan.refused.push(reason);
      if (manual !== undefined) plan.manual.push(manual);
    };
    const similarOnly = (entry) => {
      plan.kept.push(`第 ${entry.line + 1} 行的条目只出现相似名称（非本插件），未改动`);
    };

    for (let idx = 0; idx < entries.length; idx += 1) {
      const entry = entries[idx];
      const nextStart = idx + 1 < entries.length ? entries[idx + 1].line : lines.length;
      const blockText = lines.slice(entry.line, nextStart).join('\n');
      const exact = EXACT_MENTION.test(blockText);
      const loose = LOOSE_MENTION.test(blockText);
      if (!exact && !loose) continue;

      if (!/^insert\s*:/.test(entry.rest)) {
        if (!exact) {
          similarOnly(entry);
          continue;
        }
        refuseLocal(
          `第 ${entry.line + 1} 行的条目不是 "- insert:"，但其中出现了本插件标识`,
          `未修改任何文件。请人工打开 ${patchPath}，只删除第 ${entry.line + 1} 行起、到下一个顶层 "- " 条目之前的那一个条目。`,
        );
        continue;
      }
      // 行内流式写法：无法可靠判定边界。
      if (/^insert\s*:\s*[\[{]/.test(entry.rest)) {
        refuseLocal(
          `第 ${entry.line + 1} 行的 "- insert:" 使用了行内流式写法，无法可靠判定条目边界`,
          `未修改任何文件。请人工打开 ${patchPath}，在第 ${entry.line + 1} 行的流式结构中只删除 umcm-dsh-go 这一项。`,
        );
        continue;
      }
      // 标量写法：`- insert: umcm-dsh-go`
      if (/^insert\s*:\s*\S/.test(entry.rest)) {
        const scalar = /^insert\s*:\s*(.+)$/.exec(entry.rest);
        const name = scalar === null ? '' : valueOf(scalar[1]);
        if (PLUGIN_NAMES.has(name)) {
          let last = entry.line;
          for (let i = entry.line; i < nextStart; i += 1) {
            const t = lines[i].trim();
            if (t === '' || t.startsWith('#')) continue;
            last = i;
          }
          for (let i = entry.line; i <= last; i += 1) plan.drop.add(i);
          plan.removed.push({ key: 'insert', name, scope: 'entry', fromLine: entry.line + 1, toLine: last + 1 });
        } else if (exact) {
          refuseLocal(
            `第 ${entry.line + 1} 行的 "- insert:" 标量值不是本插件，但块内出现了本插件标识`,
            `未修改任何文件。请人工核对 ${patchPath} 第 ${entry.line + 1} 行起的条目。`,
          );
        } else {
          similarOnly(entry);
        }
        continue;
      }

      // 块写法：先收集块内全部 `- ` 子条目起点。
      const subStarts = [];
      for (let i = entry.line + 1; i < nextStart; i += 1) {
        const line = lines[i];
        if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
        const m = /^(\s*)-\s+(.*)$/.exec(line);
        if (m !== null) subStarts.push({ line: i, indent: m[1].length, rest: m[2].trim() });
      }
      if (subStarts.length === 0) {
        if (!exact) {
          similarOnly(entry);
          continue;
        }
        refuseLocal(
          `第 ${entry.line + 1} 行的 "- insert:" 条目内出现了本插件标识，但没有任何 "- " 子条目，无法可靠判定边界`,
          `未修改任何文件。请人工打开 ${patchPath}，只删除第 ${entry.line + 1} 行起、到下一个顶层 "- " 条目之前的那一个条目。`,
        );
        continue;
      }
      const subIndent = Math.min(...subStarts.map((s) => s.indent));
      if (subIndent <= entry.indent) {
        refuseLocal(
          `第 ${entry.line + 1} 行的 "- insert:" 条目内子条目缩进异常（${subIndent} ≤ ${entry.indent}），无法可靠判定边界`,
          `未修改任何文件。请人工打开 ${patchPath}，只删除第 ${entry.line + 1} 行起、到下一个顶层 "- " 条目之前的那一个条目。`,
        );
        continue;
      }
      const subs = subStarts.filter((s) => s.indent === subIndent);
      const targets = subs.filter((s) => SUB_ID_LINE.test(lines[s.line]));
      if (targets.length === 0) {
        if (!exact) {
          similarOnly(entry);
          continue;
        }
        refuseLocal(
          `第 ${entry.line + 1} 行的 "- insert:" 条目内出现了本插件标识，但它不是子条目首行（- name: / - id:），无法可靠判定边界`,
          `未修改任何文件。请人工打开 ${patchPath}，只删除第 ${entry.line + 1} 行起、到下一个顶层 "- " 条目之前的那一个条目。`,
        );
        continue;
      }
      const ranges = subs.map((s, i) => ({
        start: s.line,
        end: i + 1 < subs.length ? subs[i + 1].line - 1 : nextStart - 1,
      }));
      // 本插件标识若出现在所有子条目范围之外（块头或其它行），结构无法可靠判定。
      let outsideLine = -1;
      for (let i = entry.line; i < nextStart; i += 1) {
        if (ranges.some((r) => i >= r.start && i <= r.end)) continue;
        if (EXACT_MENTION.test(lines[i])) {
          outsideLine = i;
          break;
        }
      }
      if (outsideLine >= 0) {
        refuseLocal(
          `第 ${entry.line + 1} 行的 "- insert:" 条目在子条目范围之外（第 ${outsideLine + 1} 行）仍出现本插件标识，无法可靠判定边界`,
          `未修改任何文件。请人工打开 ${patchPath}，核对第 ${outsideLine + 1} 行所属结构后手工清理。`,
        );
        continue;
      }

      const others = subs.filter((s) => !SUB_ID_LINE.test(lines[s.line]));
      if (others.length === 0) {
        // 准备删除整个 insert 块：必须确认块内确实没有其他插件。
        //   - 更深层若还有 `- name:` / `- id:` 子条目（可能是另一份插件列表）→ 拒绝；
        //   - 块头（第一个子条目之前）必须是纯 `key: value` 结构行且非流式集合 → 否则拒绝。
        const deepIds = subStarts.filter(
          (s) => s.indent > subIndent && /^(name|id)\s*:/.test(s.rest) && !SUB_ID_LINE.test(lines[s.line]),
        );
        let headerBad = -1;
        const firstSub = subs[0].line;
        for (let i = entry.line + 1; i < firstSub; i += 1) {
          const t = lines[i].trim();
          if (t === '' || t.startsWith('#')) continue;
          if (!/^[A-Za-z_][\w.-]*\s*:\s*[^[{]*$/.test(t)) {
            headerBad = i;
            break;
          }
        }
        if (deepIds.length > 0 || headerBad >= 0) {
          const where = deepIds.length > 0 ? deepIds[0].line + 1 : headerBad + 1;
          refuseLocal(
            `第 ${entry.line + 1} 行的 "- insert:" 条目无法确认块内没有其他插件（第 ${where} 行结构无法可靠判定），拒绝删除整个块`,
            `未修改任何文件。请人工打开 ${patchPath}，只删除第 ${entry.line + 1} 行起的这一个条目中属于 umcm-dsh-go 的子条目。`,
          );
          continue;
        }
        let last = entry.line;
        for (let i = entry.line; i < nextStart; i += 1) {
          const t = lines[i].trim();
          if (t === '' || t.startsWith('#')) continue;
          last = i;
        }
        for (let i = entry.line; i <= last; i += 1) plan.drop.add(i);
        plan.removed.push({
          key: 'insert',
          name: targets.map((t) => identityOf(lines[t.line])).join('、'),
          scope: 'entry',
          fromLine: entry.line + 1,
          toLine: last + 1,
        });
      } else {
        // 混合块：只删除本插件的子条目，保留该 insert 块与其他插件。
        for (const t of targets) {
          const si = subs.indexOf(t);
          const r = ranges[si];
          let last = r.start;
          for (let i = r.start; i <= r.end; i += 1) {
            const tt = lines[i].trim();
            if (tt === '' || tt.startsWith('#')) continue;
            last = i;
          }
          for (let i = r.start; i <= last; i += 1) plan.drop.add(i);
          plan.removed.push({
            key: 'insert',
            name: identityOf(lines[t.line]),
            scope: 'sub-entry',
            fromLine: r.start + 1,
            toLine: last + 1,
          });
        }
        plan.kept.push(
          `第 ${entry.line + 1} 行的 insert 块内还有 ${others.length} 个其他插件条目，只删除本插件子条目（保留该 insert 块）`,
        );
      }
    }

    if (plan.refused.length > 0) {
      // 存在无法可靠判定的结构：整份文件不做任何修改（不写盘、不产生备份）。
      for (const r of plan.refused) report.refused.push(r);
      for (const m of plan.manual) report.manual.push(m);
      report.kept.push(`因存在无法可靠判定的结构，${patchPath} 未做任何修改`);
    } else if (plan.drop.size > 0) {
      for (const e of plan.removed) report.removedEntries.push(e);
      for (const k of plan.kept) report.kept.push(k);
      if (dryRun) {
        report.kept.push(`--dry-run：将从 ${patchPath} 删除 ${plan.drop.size} 行（未写盘）`);
      } else {
        const backup = `${patchPath}.umcm-backup-${Date.now()}`;
        copyFileSync(patchPath, backup);
        report.backup = report.backup ?? backup;
        const kept = lines.filter((_, i) => !plan.drop.has(i));
        writeFileSync(patchPath, kept.join('\n'), 'utf8');
      }
    } else {
      for (const k of plan.kept) report.kept.push(k);
      report.kept.push('patch 文件中没有可确认属于 umcm-dsh-go 的条目，未改动');
    }
  }
}

/* ------------------------------ 2. 插件链接 ------------------------------ */
if (pluginDir !== null) {
  const target = resolve(pluginDir);
  const st = lstatSync(target, { throwIfNoEntry: false });
  if (st === undefined) {
    report.kept.push(`未找到插件链接：${pluginDir}`);
  } else if (!st.isSymbolicLink()) {
    report.kept.push(`${pluginDir} 不是符号链接，为避免误删真实目录，未处理（请人工确认后删除）`);
  } else {
    const linkTarget = readlinkSync(target);
    let pkgName = null;
    try {
      const real = realpathSync(target);
      const pkg = JSON.parse(readFileSync(join(real, 'package.json'), 'utf8'));
      pkgName = typeof pkg.name === 'string' ? pkg.name : null;
    } catch {
      pkgName = null;
    }
    if (pkgName === null || !PACKAGE_NAMES.has(pkgName)) {
      report.kept.push(`${pluginDir} 指向 ${linkTarget}，其 package.json name=${pkgName ?? '未知'}，不是本插件，未处理`);
    } else if (dryRun) {
      report.kept.push(`--dry-run：将删除符号链接 ${pluginDir}（指向 ${linkTarget}）`);
    } else {
      unlinkSync(target);
      report.removedLinks.push({ link: pluginDir, target: linkTarget });
    }
  }
}

process.stdout.write('UMCM DSH Go 适配器卸载辅助（只清理本插件）\n');
process.stdout.write(`  profile 条目删除：${report.removedEntries.length}\n`);
for (const e of report.removedEntries) {
  const scope = e.scope === 'sub-entry' ? '子条目' : e.scope === 'entry' ? '整个条目' : '条目';
  process.stdout.write(`    - ${e.key}: ${e.name}（${scope}，第 ${e.fromLine}–${e.toLine} 行）\n`);
}
process.stdout.write(`  插件链接删除：${report.removedLinks.length}\n`);
for (const l of report.removedLinks) {
  process.stdout.write(`    - ${l.link} → ${l.target}\n`);
}
if (report.backup !== null) process.stdout.write(`  profile 备份：${report.backup}\n`);
for (const k of report.kept) process.stdout.write(`  保留：${k}\n`);
for (const r of report.refused) process.stdout.write(`  拒绝自动修改：${r}\n`);
for (const m of report.manual) process.stdout.write(`  人工清理说明：${m}\n`);
process.stdout.write('  提示：优先使用宿主自带的插件管理方式停用/卸载；本脚本只清理上述残留。\n');
process.stdout.write('  未触碰：宿主引擎、其他插件、Core 数据（state/umcm.sqlite、secrets.json）。\n');
process.stdout.write('  提示：适配器自有状态目录（stateDir）保存 sourceId 与 ACK 进度，默认保留；确认不再使用时可人工删除。\n');
process.exit(report.refused.length > 0 ? 1 : 0);
