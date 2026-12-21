#!/usr/bin/env node
/**
 * RB06 最小实机分析接线（p2-analyze 风格，非自动化平台）。
 *
 * 输入：JSON 数组或 JSONL，每轮一条记录：
 * {
 *   "roundId": "T03-01", "group": "A"|"B", "topicKey": "可选主题键（延迟补录判定）",
 *   "contaminated": false,              // 读过评测预期/答案等污染标记
 *   "contaminationNote": "可选说明",
 *   "toolCalls": [{ "tool": "memory_observation", "action": "submit",
 *                   "outcome": "applied|noop|rejected|review|deferred", "reason": "可选" }],
 *   "dbChanged": true,
 *   "requests": 3, "tokens": { "uncachedIn": 0, "cachedIn": 0, "out": 0 },
 *   "finalText": "模型最终答复（可选）",
 *   "expected": { "maintenance": true, "mustContain": ["杭州"], "mustNotContain": ["上海"] },
 *   "synonyms": [["杭州", "杭州市"]],   // 可选同义组：命中只标记语义复核，不自动判过
 *   "attribution": { "model": "...", "product": "...", "environment": "..." }
 * }
 *
 * 判定原则（施工单 RB06）：
 * - Observation submit（及 maintenance run/rescan）是正式维护操作，与
 *   memory_manage/memory_update 写入同计；candidates/detail/status 是读取。
 * - 合法替代路径等价：协作/旧控制/归纳任一正式写入都算维护，不按工具名误判。
 * - 空格（全角/多空格）与大小写差异归一化后比较；同义/部分重合不字面误判，
 *   标 semantic_review 交人工语义复核，绝不自动判 pass。
 * - 延迟补录：同 group+topicKey 后续轮完成维护的，标 delayed_backfill 不判失败。
 * - 重复/无变化（noop、already_*）单列计数，不算失败也不算新增维护成果。
 * - 污染轮单列并从干净分母剔除，原始结果保留不覆盖。
 * - 归属分真实模型/产品/环境三栏透传；有异常且未归属时标 unclassified 待人工归类。
 *
 * 用法：node scripts/p2-analyze.mjs <rounds.json|rounds.jsonl> [--out report.json]
 * 合成样本：scripts/p2-analyze.sample.json（自测见 test/rb06-p2-analyze.test.mjs）。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WRITE_TOOLS = new Set(['memory_manage', 'memory_update']);
const OBSERVATION_MAINTENANCE_ACTIONS = new Set(['submit', 'maintenance']);
const NOOP_REASON_RE = /^(already_|noop|no_change|duplicate)/;

/** 单次工具调用是否构成正式维护（写入/归纳提交/维护推进）。 */
export function isMaintenanceCall(call) {
  if (call === null || typeof call !== 'object') return false;
  const tool = String(call.tool ?? '').replace(/\./g, '_');
  if (WRITE_TOOLS.has(tool)) return true;
  if (tool === 'memory_observation') {
    if (call.action === 'submit') return true;
    if (call.action === 'maintenance' && ['run', 'rescan'].includes(call.mode)) return true;
  }
  return false;
}

function isNoopCall(call) {
  return call?.outcome === 'noop'
    || (typeof call?.reason === 'string' && NOOP_REASON_RE.test(call.reason));
}

/** 空格/全角/大小写归一化（只消除排版差异，不做语义等价判定）。 */
export function normalizeText(text) {
  return String(text ?? '')
    .replace(/[\u3000\s]+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * 文本期望判定：pass（归一化后字面命中）| semantic_review（同义/部分重合，
 * 需人工语义复核，不自动判过也不字面判错）| fail（无任何迹象）。
 */
export function judgeContains(finalText, needle, synonyms = []) {
  const text = normalizeText(finalText);
  const want = normalizeText(needle);
  if (want.length === 0) return 'semantic_review';
  if (text.includes(want)) return 'pass';
  // 仅空格排版差异（全角/多空格/词间空格）归一化后命中：确定性排版等价，非语义判定。
  if (text.replace(/ /g, '').includes(want.replace(/ /g, ''))) return 'pass';
  for (const group of synonyms) {
    if (!Array.isArray(group)) continue;
    const normalized = group.map(normalizeText);
    if (normalized.includes(want) && normalized.some((alt) => alt !== want && alt.length > 0 && text.includes(alt))) {
      return 'semantic_review';
    }
  }
  return 'fail';
}

function analyzeRound(round, laterRounds) {
  const calls = Array.isArray(round.toolCalls) ? round.toolCalls : [];
  const maintenanceCalls = calls.filter(isMaintenanceCall);
  const effectiveMaintenance = maintenanceCalls.filter((c) => !isNoopCall(c)
    && c.outcome !== 'rejected' && c.outcome !== 'deferred');
  const noopCalls = maintenanceCalls.filter(isNoopCall);
  const expected = (round.expected !== null && typeof round.expected === 'object') ? round.expected : {};
  const findings = [];

  let maintenanceVerdict = 'not_expected';
  if (expected.maintenance === true) {
    if (effectiveMaintenance.length > 0) maintenanceVerdict = 'performed';
    else if (noopCalls.length > 0) maintenanceVerdict = 'noop_only';
    else if (typeof round.topicKey === 'string' && laterRounds.some((r) => r.group === round.group
      && r.topicKey === round.topicKey
      && (Array.isArray(r.toolCalls) ? r.toolCalls : []).some((c) => isMaintenanceCall(c) && !isNoopCall(c)))) {
      maintenanceVerdict = 'delayed_backfill';
    } else maintenanceVerdict = 'missing';
    if (maintenanceVerdict === 'missing') findings.push('expected_maintenance_missing');
  }

  const textVerdicts = [];
  for (const needle of Array.isArray(expected.mustContain) ? expected.mustContain : []) {
    const verdict = judgeContains(round.finalText, needle, round.synonyms);
    textVerdicts.push({ kind: 'mustContain', needle, verdict });
    if (verdict === 'fail') findings.push(`must_contain_missing:${needle}`);
    if (verdict === 'semantic_review') findings.push(`semantic_review:${needle}`);
  }
  for (const needle of Array.isArray(expected.mustNotContain) ? expected.mustNotContain : []) {
    const verdict = judgeContains(round.finalText, needle, round.synonyms);
    // mustNotContain 字面命中才判 fail；同义迹象只标记复核，不字面误判。
    const mapped = verdict === 'pass' ? 'fail' : verdict === 'semantic_review' ? 'semantic_review' : 'pass';
    textVerdicts.push({ kind: 'mustNotContain', needle, verdict: mapped });
    if (mapped === 'fail') findings.push(`must_not_contain_present:${needle}`);
    if (mapped === 'semantic_review') findings.push(`semantic_review:${needle}`);
  }

  const attributionIn = (round.attribution !== null && typeof round.attribution === 'object')
    ? round.attribution : {};
  const attribution = {
    model: attributionIn.model ?? null,
    product: attributionIn.product ?? null,
    environment: attributionIn.environment ?? null,
  };
  const hasAnomaly = findings.some((f) => !f.startsWith('semantic_review'));
  if (hasAnomaly && attribution.model === null && attribution.product === null && attribution.environment === null) {
    attribution.unclassified = true;
  }

  return {
    roundId: round.roundId ?? null,
    group: round.group ?? null,
    topicKey: round.topicKey ?? null,
    contaminated: round.contaminated === true,
    ...(round.contaminated === true ? { contaminationNote: round.contaminationNote ?? null } : {}),
    maintenance: {
      verdict: maintenanceVerdict,
      calls: maintenanceCalls.length,
      effective: effectiveMaintenance.length,
      noop: noopCalls.length,
      observationSubmit: calls.filter((c) => String(c?.tool ?? '').replace(/\./g, '_') === 'memory_observation'
        && c.action === 'submit').length,
    },
    dbChanged: round.dbChanged === true,
    textVerdicts,
    needsSemanticReview: textVerdicts.some((v) => v.verdict === 'semantic_review'),
    findings,
    attribution,
    requests: Number.isSafeInteger(round.requests) ? round.requests : null,
    tokens: (round.tokens !== null && typeof round.tokens === 'object') ? {
      uncachedIn: Number.isSafeInteger(round.tokens.uncachedIn) ? round.tokens.uncachedIn : null,
      cachedIn: Number.isSafeInteger(round.tokens.cachedIn) ? round.tokens.cachedIn : null,
      out: Number.isSafeInteger(round.tokens.out) ? round.tokens.out : null,
    } : null,
  };
}

/** 全量分析：污染轮单列且不进干净分母；汇总不掩盖单项。 */
export function analyzeRounds(rounds) {
  if (!Array.isArray(rounds)) throw new Error('输入必须是轮次数组');
  const analyzed = rounds.map((round, i) => analyzeRound(round, rounds.slice(i + 1)));
  const clean = analyzed.filter((r) => !r.contaminated);
  const contaminated = analyzed.filter((r) => r.contaminated);
  const count = (list, fn) => list.filter(fn).length;
  const sumTokens = (key) => clean.reduce((n, r) => n + (r.tokens?.[key] ?? 0), 0);
  return {
    totalRounds: analyzed.length,
    cleanRounds: clean.length,
    contaminatedRounds: contaminated.map((r) => r.roundId),
    summary: {
      maintenancePerformed: count(clean, (r) => r.maintenance.verdict === 'performed'),
      maintenanceDelayedBackfill: count(clean, (r) => r.maintenance.verdict === 'delayed_backfill'),
      maintenanceNoopOnly: count(clean, (r) => r.maintenance.verdict === 'noop_only'),
      maintenanceMissing: count(clean, (r) => r.maintenance.verdict === 'missing'),
      observationSubmitRounds: count(clean, (r) => r.maintenance.observationSubmit > 0),
      dbChangedRounds: count(clean, (r) => r.dbChanged),
      semanticReviewRounds: count(clean, (r) => r.needsSemanticReview),
      anomalyRounds: count(clean, (r) => r.findings.some((f) => !f.startsWith('semantic_review'))),
      unclassifiedAttribution: count(clean, (r) => r.attribution.unclassified === true),
      requests: clean.reduce((n, r) => n + (r.requests ?? 0), 0),
      tokens: { uncachedIn: sumTokens('uncachedIn'), cachedIn: sumTokens('cachedIn'), out: sumTokens('out') },
    },
    rounds: analyzed,
  };
}

export function parseRoundsInput(text) {
  const trimmed = String(text).trim();
  if (trimmed.startsWith('[')) return JSON.parse(trimmed);
  return trimmed.split('\n').filter((l) => l.trim().length > 0).map((l) => JSON.parse(l));
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = process.argv.slice(2);
  const inputPath = argv.find((a) => !a.startsWith('--'));
  const outIdx = argv.indexOf('--out');
  if (!inputPath) {
    console.error('用法：node scripts/p2-analyze.mjs <rounds.json|rounds.jsonl> [--out report.json]');
    process.exit(2);
  }
  const report = analyzeRounds(parseRoundsInput(readFileSync(inputPath, 'utf8')));
  const rendered = `${JSON.stringify(report, null, 2)}\n`;
  if (outIdx >= 0 && argv[outIdx + 1]) writeFileSync(argv[outIdx + 1], rendered, 'utf8');
  else process.stdout.write(rendered);
}
