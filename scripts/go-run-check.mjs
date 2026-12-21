#!/usr/bin/env node
/**
 * HF29 S0 测试器收口：Go 实机 run 的集中 spec 派生、阶段接入证据校验
 * 与请求/工具分离汇总（零模型、只读，不改原件、不改正式环境）。
 *
 * 背景：HF28 N 组实际使用旧 HF13 profile/schema 却计入本版指标，报告
 * 部分把工具次数误作模型请求次数。仓库内无 N runner 本体（只有
 * go-profile 生成器与 attempt 一致性检查器），本脚本是可独立运行的
 * 校验/汇总入口，Go runner 在每阶段开始时产出 stage evidence 后调用；
 * 无真实 Go 环境时只做逻辑验证，实机测算留 Go，不伪造。
 *
 * 集中 spec（F/N/L 同一 spec 派生，阶段不得自带不同版本/profile）：
 * {
 *   "runId": "...", "version": "2.3.0-...-hotfix29",
 *   "runRoot": "/abs/run", "packageRoot": "/abs/pkg", "skillRoot": "/abs/skill",
 *   "model": {"provider": "...", "model": "...", "reasoning": "high"},
 *   "groups": {
 *     "A": {"profile": "...", "exposure": "full", "sourceId": "..."},
 *     "B": {"profile": "...", "exposure": "lazy", "sourceId": "..."},
 *     "D": {"profile": "...", "exposure": null}
 *   }
 * }
 * stage evidence（每阶段独立 Agent 实际可见面，request/header 原样 tools）：
 * { "stages": { "F": {"groups": {"A": {"profile","version","packageRoot",
 *   "skillVersion","skillSha256","effectiveExposure","fallback",
 *   "model":{"provider","model","reasoning"},
 *   "tools":[{"name","description","parameters"}]}, "B": {...}, "D": {...}}},
 *   "N": {...}, "L": {...} } }
 *
 * 判定：错版本/旧描述（schema 与同版同组 F/L 初始 schema 不一致，含
 * description/parameters）/B fallback full/D 含 UMCM/缺接入证据 →
 * 阶段 BLOCKED，不计本版指标。请求数取 usageSums.requests（或 provider
 * usage 事件数），工具数取 toolCalls，两者分离同源汇总；标题辅助消耗
 * 不可得记 UNKNOWN。旧 N 原件标 old_profile/tool_schema_mismatch 排除。
 *
 * 用法：
 *   node go-run-check.mjs --spec <spec.json> --stage-evidence <stages.json> [--json]
 *   node go-run-check.mjs --evidence-root <evidence根> --expected-version <版本> [--json]
 * 退出码：0 通过；1 阻塞/错配；2 用法错误。
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const GROUPS = Object.freeze(['A', 'B', 'D']);
export const STAGES = Object.freeze(['F', 'N', 'L']);
const UMCM_TOOL_RE = /^(context_lookup|memory_|history_|task_|project_|umcm_)/;

function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
function nonEmpty(v) { return typeof v === 'string' && v.length > 0; }

/** 集中 spec 校验与阶段派生：F/N/L 全部继承同一 spec，不许阶段覆盖。 */
export function deriveRunSpec(spec) {
  const problems = [];
  if (!isObj(spec)) return { ok: false, problems: ['spec 必须是 JSON 对象'] };
  for (const k of ['runId', 'version', 'runRoot', 'packageRoot', 'skillRoot']) {
    if (!nonEmpty(spec[k])) problems.push(`spec.${k} 必填非空字符串（集中 spec，禁止阶段写死旧值）`);
  }
  if (!isObj(spec.model) || !nonEmpty(spec.model.provider) || !nonEmpty(spec.model.model)) {
    problems.push('spec.model.provider/model 必填（公共宿主模型同源）');
  }
  const groups = {};
  for (const g of GROUPS) {
    const raw = spec.groups?.[g];
    if (!isObj(raw) || !nonEmpty(raw.profile)) {
      problems.push(`spec.groups.${g}.profile 必填（实际 profile 由集中 spec 派生）`);
      continue;
    }
    const expectedExposure = g === 'A' ? 'full' : g === 'B' ? 'lazy' : null;
    if ((raw.exposure ?? null) !== expectedExposure) {
      problems.push(`spec.groups.${g}.exposure 必须是 ${expectedExposure}，实际 ${raw.exposure ?? null}`);
    }
    if (g !== 'D' && !nonEmpty(raw.sourceId)) problems.push(`spec.groups.${g}.sourceId 必填（Core/sourceId 集中派生）`);
    if (g === 'D' && (raw.sourceId || raw.coreUrl)) problems.push('D 组不得配置 sourceId/coreUrl（完全无 UMCM）');
    groups[g] = {
      group: g, profile: raw.profile, exposure: expectedExposure,
      sourceId: g === 'D' ? null : raw.sourceId ?? null,
      profileRoot: nonEmpty(spec.runRoot) ? join(spec.runRoot, 'groups', g, 'profile') : null,
      skillRoot: g === 'D' ? null : (nonEmpty(spec.runRoot) ? join(spec.runRoot, 'groups', g, 'skills') : null),
    };
  }
  if (groups.A && groups.B && groups.A.profile === groups.B.profile) {
    problems.push('A/B profile 必须各自独立，不得复制一组配置');
  }
  const stages = {};
  for (const stage of STAGES) {
    stages[stage] = {
      stage, runId: spec.runId ?? null, version: spec.version ?? null,
      packageRoot: spec.packageRoot ?? null, skillRoot: spec.skillRoot ?? null,
      model: isObj(spec.model) ? { ...spec.model } : null, groups,
    };
  }
  return { ok: problems.length === 0, problems, spec, stages };
}

/** tools schema 标准化：按名排序、深层键排序，description/parameters 全参与。 */
export function normalizeToolsSchema(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return null;
  const canon = (v) => {
    if (Array.isArray(v)) return v.map(canon);
    if (isObj(v)) {
      const out = {};
      for (const k of Object.keys(v).sort()) out[k] = canon(v[k]);
      return out;
    }
    return v;
  };
  const normalized = tools.map((t) => {
    if (!isObj(t) || !nonEmpty(t.name)) return null;
    return canon({ name: t.name, description: t.description ?? null, parameters: t.parameters ?? null });
  });
  if (normalized.some((t) => t === null)) return null;
  normalized.sort((a, b) => a.name.localeCompare(b.name));
  const text = JSON.stringify(normalized);
  return {
    tools: normalized, names: normalized.map((t) => t.name),
    sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
  };
}

/**
 * 阶段接入证据校验。返回每阶段每组 verdict：OK / BLOCKED（不计指标）。
 * 同组跨阶段初始 schema 必须一致（N 与 F/L 同版同组比较）。
 */
export function checkStageEvidence(spec, stageEvidence) {
  const derived = deriveRunSpec(spec);
  const problems = [...derived.problems];
  const stages = {};
  const schemaByGroupStage = {};
  for (const stage of STAGES) {
    const rawStage = stageEvidence?.stages?.[stage];
    stages[stage] = { groups: {}, blocked: false };
    if (!isObj(rawStage?.groups)) {
      stages[stage].blocked = true;
      problems.push(`${stage} 阶段缺接入证据（stage evidence），阻塞不计指标`);
      continue;
    }
    // 阶段自带版本/profile 覆盖与集中 spec 不一致即错配（旧 runner 写死）。
    if (rawStage.version !== undefined && rawStage.version !== spec.version) {
      stages[stage].blocked = true;
      problems.push(`${stage} 阶段版本 ${rawStage.version} != spec ${spec.version}（old_profile/tool_schema_mismatch）`);
    }
    for (const g of GROUPS) {
      const want = derived.stages[stage].groups[g];
      const ev = rawStage.groups[g];
      const cell = { group: g, verdict: 'OK', reasons: [] };
      stages[stage].groups[g] = cell;
      const block = (reason) => { cell.verdict = 'BLOCKED'; cell.reasons.push(reason); };
      if (!isObj(ev)) { block('缺该组接入证据'); continue; }
      if (ev.profile !== want?.profile) block(`profile ${ev.profile ?? '(缺)'} != spec ${want?.profile}（old_profile）`);
      if (g !== 'D') {
        if (ev.version !== spec.version) block(`version ${ev.version ?? '(缺)'} != spec ${spec.version}（错版本）`);
        if (ev.packageRoot !== undefined && ev.packageRoot !== spec.packageRoot) block('packageRoot 与 spec 不一致');
        if (!nonEmpty(ev.skillVersion) || !nonEmpty(ev.skillSha256)) block('缺 Skill 版本/哈希接入证据');
        else if (ev.skillVersion !== spec.version) block(`Skill 版本 ${ev.skillVersion} != spec ${spec.version}`);
        if (ev.effectiveExposure !== want.exposure) {
          block(`effectiveExposure ${ev.effectiveExposure ?? '(缺)'} != ${want.exposure}`
            + (g === 'B' ? '（B fallback full 或未生效，阻塞）' : ''));
        }
        if (ev.fallback) block(`存在 fallback=${ev.fallback}，阻塞不计指标`);
      }
      const model = ev.model;
      if (!isObj(model) || model.provider !== spec.model?.provider || model.model !== spec.model?.model
        || (spec.model?.reasoning !== undefined && model.reasoning !== spec.model.reasoning)) {
        block('model/provider/reasoning 与 spec 不一致或缺失');
      }
      const schema = normalizeToolsSchema(ev.tools);
      if (schema === null) { block('缺真实可见 tools schema（无法取得接入证据）'); continue; }
      cell.toolCount = schema.names.length;
      cell.schemaSha256 = schema.sha256;
      schemaByGroupStage[`${g}:${stage}`] = schema.sha256;
      if (g === 'D' && schema.names.some((n) => UMCM_TOOL_RE.test(n))) {
        block('D 组含 UMCM 工具（D 必须完全无 Adapter/Skill/短指导）');
      }
      if (g === 'D' && (ev.skillVersion || ev.skillSha256)) block('D 组含 UMCM Skill 证据');
      if (g === 'B' && schema.names.includes('memory_observation')
        && ev.effectiveExposure === 'lazy') {
        // lazy 初始面不应含隐藏工具；出现即疑似 fallback full/旧 schema。
        block('B lazy 初始 schema 含隐藏工具 memory_observation（疑似 fallback full/旧描述）');
      }
    }
    if (Object.values(stages[stage].groups).some((c) => c.verdict === 'BLOCKED')) {
      stages[stage].blocked = true;
    }
  }
  // 同组跨阶段 schema 一致性（旧描述只改 description 也检出）。
  for (const g of GROUPS) {
    const hashes = STAGES.map((s) => schemaByGroupStage[`${g}:${s}`]).filter(Boolean);
    if (new Set(hashes).size > 1) {
      for (const s of STAGES) {
        const cell = stages[s].groups[g];
        if (cell && cell.schemaSha256 && hashes.some((h) => h !== cell.schemaSha256)) {
          // 以 F/L 为同版基准：与基准不一致的阶段阻塞；F/L 互不一致则都阻塞。
          const base = schemaByGroupStage[`${g}:F`] ?? schemaByGroupStage[`${g}:L`];
          if (cell.schemaSha256 !== base || (s !== 'N'
            && schemaByGroupStage[`${g}:F`] !== schemaByGroupStage[`${g}:L`])) {
            cell.verdict = 'BLOCKED';
            cell.reasons.push('tools schema 与同版同组 F/L 初始 schema 不一致（tool_schema_mismatch，含 description/parameters）');
            stages[s].blocked = true;
          }
        }
      }
      problems.push(`${g} 组跨阶段 tools schema 不一致（tool_schema_mismatch）`);
    }
  }
  const blockedStages = STAGES.filter((s) => stages[s].blocked);
  return {
    ok: problems.length === 0 && blockedStages.length === 0,
    problems, stages, blockedStages,
    countableStages: STAGES.filter((s) => !stages[s].blocked),
  };
}

/**
 * 请求/工具分离同源汇总：requests 只来自 usageSums.requests 或 provider
 * usage 事件数，toolCalls 独立计数，永不互相冒充。失败轮成本不跳过。
 */
export function summarizeUsageRounds(rounds) {
  const sum = {
    rounds: 0, requests: 0, toolCalls: 0,
    inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0,
    titleUsage: 'UNKNOWN', requestsSource: 'usageSums.requests',
  };
  for (const r of rounds ?? []) {
    if (!isObj(r)) continue;
    sum.rounds += 1;
    const usageSums = isObj(r.usageSums) ? r.usageSums : {};
    const requests = Number.isInteger(usageSums.requests) ? usageSums.requests
      : (Array.isArray(r.usage) ? r.usage.length : 0);
    if (!Number.isInteger(usageSums.requests) && Array.isArray(r.usage)) {
      sum.requestsSource = 'provider usage events';
    }
    sum.requests += requests;
    sum.toolCalls += Array.isArray(r.toolCalls) ? r.toolCalls.length
      : (Array.isArray(r.tools) ? r.tools.length : 0);
    for (const k of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'totalTokens']) {
      if (typeof usageSums[k] === 'number') sum[k] += usageSums[k];
    }
    if (r.titleUsageKnown === true && typeof r.titleTokens === 'number') {
      sum.titleUsage = (sum.titleUsage === 'UNKNOWN' ? 0 : sum.titleUsage) + r.titleTokens;
    }
  }
  return sum;
}

/** 旧 N 原件归属：profile/kind 与本版 spec 不符即标旧并排除本版指标。 */
export function classifyNSessions(nSessions, spec) {
  const groups = {};
  let mismatch = false;
  for (const g of GROUPS) {
    const raw = nSessions?.groups?.[g];
    if (!isObj(raw)) { groups[g] = { verdict: 'MISSING' }; mismatch = true; continue; }
    const wantProfile = spec?.groups?.[g]?.profile;
    const profileOk = wantProfile === undefined || raw.profile === wantProfile;
    const turns = Array.isArray(raw.turns) ? raw.turns : [];
    const usage = summarizeUsageRounds(turns.map((t) => ({
      usageSums: t.usageSums, usage: t.usage, tools: t.tools,
      requests: t.requests,
    })).map((t, i) => ({
      ...t,
      usageSums: isObj(t.usageSums)
        ? { ...t.usageSums, requests: t.usageSums.requests ?? turns[i].requests }
        : { requests: turns[i].requests },
    })));
    groups[g] = {
      profile: raw.profile ?? null, verdict: profileOk ? 'OK' : 'old_profile/tool_schema_mismatch',
      countable: profileOk, usage,
    };
    if (!profileOk) mismatch = true;
  }
  return {
    kind: nSessions?.kind ?? null, mismatch,
    verdict: mismatch ? 'old_profile/tool_schema_mismatch' : 'OK', groups,
  };
}

const SKIP_DIRS = new Set(['runtime', 'pre-runtime', 'seed', 't09-prep', 't09-prep-runtime', 'node_modules']);
function findRoundsFiles(root, out = [], depth = 0) {
  if (depth > 8 || !existsSync(root)) return out;
  for (const name of readdirSync(root)) {
    const p = join(root, name);
    let st;
    try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) { if (!SKIP_DIRS.has(name)) findRoundsFiles(p, out, depth + 1); }
    else if (/-rounds\.json$/.test(name)) out.push(p);
  }
  return out;
}

/** 只读扫描实机证据根：F/L rounds 分离汇总 + N 旧原件归属。 */
export function summarizeEvidenceRoot(root, expectedVersion) {
  const attempts = [];
  for (const file of findRoundsFiles(join(root, 'tests'))) {
    let data;
    try { data = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    if (!Array.isArray(data.rounds)) continue;
    attempts.push({
      file, runId: data.runId ?? null, group: data.group ?? null,
      scenarioId: data.scenarioId ?? null, usage: summarizeUsageRounds(data.rounds),
    });
  }
  attempts.sort((a, b) => `${a.group}${a.scenarioId}`.localeCompare(`${b.group}${b.scenarioId}`));
  let n = null;
  const nPath = join(root, 'n', 'N-sessions.json');
  if (existsSync(nPath)) {
    const raw = JSON.parse(readFileSync(nPath, 'utf8'));
    // 无 spec 时以 expectedVersion 推导期望 profile 后缀判定旧 profile：
    // profile 不含本版 hotfix 标识即旧（仅归属标记，不改原件）。
    const tag = /hotfix(\d+)/.exec(expectedVersion ?? '')?.[1];
    const spec = tag ? {
      groups: Object.fromEntries(GROUPS.map((g) => [g, {
        profile: raw.groups?.[g]?.profile?.includes(`hf${tag}`) ? raw.groups[g].profile : `expected-hf${tag}-${g.toLowerCase()}`,
      }])),
    } : undefined;
    n = classifyNSessions(raw, spec);
  }
  const totals = {};
  for (const a of attempts) {
    totals[a.group] ??= { requests: 0, toolCalls: 0, totalTokens: 0, rounds: 0 };
    totals[a.group].requests += a.usage.requests;
    totals[a.group].toolCalls += a.usage.toolCalls;
    totals[a.group].totalTokens += a.usage.totalTokens;
    totals[a.group].rounds += a.usage.rounds;
  }
  return { attempts, totals, n, businessResult: 'NOT_DERIVED' };
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
  };
  const json = argv.includes('--json');
  const specPath = arg('spec');
  const stagePath = arg('stage-evidence');
  const evidenceRoot = arg('evidence-root');
  if (specPath && stagePath) {
    const spec = JSON.parse(readFileSync(specPath, 'utf8'));
    const stageEvidence = JSON.parse(readFileSync(stagePath, 'utf8'));
    const result = checkStageEvidence(spec, stageEvidence);
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const s of STAGES) {
        console.log(`${s}: ${result.stages[s].blocked ? 'BLOCKED（不计本版指标）' : 'OK'}`);
        for (const g of GROUPS) {
          const c = result.stages[s].groups[g];
          if (c) console.log(`  ${g} ${c.verdict}${c.reasons.length ? ` ${c.reasons.join('；')}` : ''}`);
        }
      }
      for (const p of result.problems) console.error(`- ${p}`);
    }
    return result.ok ? 0 : 1;
  }
  if (evidenceRoot) {
    const result = summarizeEvidenceRoot(evidenceRoot, arg('expected-version') ?? '');
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      for (const a of result.attempts) {
        console.log(`${a.group} ${a.scenarioId} rounds=${a.usage.rounds} requests=${a.usage.requests}`
          + ` toolCalls=${a.usage.toolCalls} tokens=${a.usage.totalTokens} title=${a.usage.titleUsage}`);
      }
      if (result.n) console.log(`N verdict=${result.n.verdict}（旧原件保留，不计本版指标）`);
    }
    return result.n?.mismatch ? 1 : 0;
  }
  console.error('用法: node go-run-check.mjs --spec <spec.json> --stage-evidence <stages.json> [--json]'
    + ' | --evidence-root <root> --expected-version <version> [--json]');
  return 2;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) process.exit(main(process.argv.slice(2)));
