#!/usr/bin/env node
/**
 * S5-M3.1 E03：真实模型提取评测入口（final5 / M3 / M3.1 同模型同参数同预算对比）。
 *
 * 默认不调用任何外部服务：未同时提供 --run-real 与环境配置时输出 NOT_RUN_MODEL。
 * 真实运行（须用户授权并自行配置，密钥只从环境读取、永不打印/落盘）：
 *   UMCM_EVAL_MODEL_ENDPOINT=https://…/v1/chat/completions \
 *   UMCM_EVAL_MODEL=<model-id> UMCM_EVAL_MODEL_API_KEY=<key> \
 *   node scripts/eval/m31/extract-model-eval.mjs --run-real [--split dev] [--max-cases 74]
 *
 * 对比纪律：
 * - 三策略共用同一模型、temperature=0、max_tokens、输入组装与预算上限；
 *   差异只来自各工作树自身的系统提示词与输出解析器（dist 构建产物）；
 * - 只评 dev；holdout 须在最终报告阶段由负责人显式 --split holdout 运行，
 *   不得用 holdout 结果调参/改提示；
 * - 评分：期望事实命中（候选正文与期望正文规范化包含或 token F1≥0.75）、
 *   shouldNotExtract 命中（同口径）单独计数；解析失败计 invalidOutput。
 * 契约验证（无网络）：node scripts/eval/m31/extract-model-eval.mjs --contract-check
 *   用本地脚本化响应验证组装/解析/评分/预算记账，标 CONTRACT_TEST_NOT_MODEL_QUALITY。
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = resolve(here, '..', '..', '..');
const require = createRequire(import.meta.url);

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
const split = argValue('--split', 'dev');
const maxCases = Number(argValue('--max-cases', '74'));
const MAX_OUTPUT_TOKENS = 1000;
const MAX_TOTAL_INPUT_BYTES = 2_000_000;

const STRATEGIES = [
  { name: 'final5', root: process.env.UMCM_EVAL_FINAL5_ROOT ?? resolve(appRoot, '..', '..', '..', 'refs', 'final5', 'UMCM_S5_交付包', 'app') },
  { name: 'm3', root: process.env.UMCM_EVAL_M3_ROOT ?? resolve(appRoot, '..', '..', '..', 'refs', 'm3orig', 'UMCM_S5_交付包', 'app') },
  { name: 'm3.1', root: appRoot },
];

function loadStrategy(s) {
  const modelJs = join(s.root, 'dist', 'src', 'runtime', 'model.js');
  const extractJs = join(s.root, 'dist', 'src', 'contracts', 'extract.js');
  if (!existsSync(modelJs) || !existsSync(extractJs)) {
    return { ...s, available: false, reason: `dist 未构建：${s.root}（在该树执行 npm run build）` };
  }
  const model = require(modelJs);
  const extract = require(extractJs);
  return {
    ...s, available: true,
    systemPrompt: model.EXTRACTION_SYSTEM_PROMPT,
    parseExtractionOutput: extract.parseExtractionOutput,
    parseModelJson: extract.parseModelJson,
  };
}

function inputOf(c) {
  return {
    version: 1, nowMs: Date.UTC(2026, 11, 14), sourceId: 'eval', conversationId: c.id,
    events: c.dialogue.map((d) => ({
      eventId: d.turn + 1,
      actor: d.role === 'user' ? 'human' : 'assistant',
      text: d.text,
      role: d.role === 'user' ? 'candidate' : 'support',
    })),
    existingMemories: [],
    existingTasks: [],
  };
}

const normalize = (t) => t.normalize('NFKC').toLowerCase().replace(/[\s，。；;、,.!?！？「」『』""'']/g, '');
function tokens(t) {
  const n = normalize(t);
  const grams = new Set();
  for (let i = 0; i + 1 < n.length; i += 1) grams.add(n.slice(i, i + 2));
  return grams;
}
function similar(a, b) {
  const na = normalize(a); const nb = normalize(b);
  if (na.length === 0 || nb.length === 0) return false;
  if (na.includes(nb) || nb.includes(na)) return true;
  const ta = tokens(a); const tb = tokens(b);
  const hit = [...ta].filter((x) => tb.has(x)).length;
  const f1 = (2 * hit) / Math.max(1, ta.size + tb.size);
  return f1 >= 0.75;
}

function scoreCase(c, output) {
  const texts = output.memories.map((m) => m.text);
  const expectedHit = c.expectedExtractions.filter((e) => texts.some((t) => similar(t, e.text))).length;
  const shouldNotHit = c.shouldNotExtract.filter((e) => texts.some((t) => similar(t, e.text))).length;
  return { expectedHit, expectedTotal: c.expectedExtractions.length, shouldNotHit, shouldNotTotal: c.shouldNotExtract.length, produced: texts.length };
}

async function runStrategy(strategy, cases, complete) {
  const totals = { cases: 0, expectedHit: 0, expectedTotal: 0, shouldNotHit: 0, shouldNotTotal: 0, produced: 0, invalidOutput: 0, inputBytes: 0 };
  for (const c of cases) {
    const input = inputOf(c);
    const messages = [
      { role: 'system', content: strategy.systemPrompt },
      { role: 'user', content: JSON.stringify(input) },
    ];
    totals.inputBytes += Buffer.byteLength(JSON.stringify(messages), 'utf8');
    if (totals.inputBytes > MAX_TOTAL_INPUT_BYTES) throw new Error('预算上限：总输入字节超限，停止评测');
    totals.cases += 1;
    let output;
    try {
      const text = await complete(messages);
      output = strategy.parseExtractionOutput(strategy.parseModelJson(text), input);
    } catch {
      totals.invalidOutput += 1;
      totals.expectedTotal += c.expectedExtractions.length;
      totals.shouldNotTotal += c.shouldNotExtract.length;
      continue;
    }
    const s = scoreCase(c, output);
    totals.expectedHit += s.expectedHit; totals.expectedTotal += s.expectedTotal;
    totals.shouldNotHit += s.shouldNotHit; totals.shouldNotTotal += s.shouldNotTotal;
    totals.produced += s.produced;
  }
  return totals;
}

async function main() {
  const data = JSON.parse(readFileSync(join(here, 'extract-new.json'), 'utf8'));
  const cases = data.cases.filter((c) => c.split === split).slice(0, maxCases);
  const strategies = STRATEGIES.map(loadStrategy);

  if (args.includes('--contract-check')) {
    // 本地脚本化响应：每例回放 oracle 候选，验证组装/解析/评分/预算，不代表模型质量。
    const byId = new Map(cases.map((c) => [c.id, c]));
    const results = {};
    for (const s of strategies) {
      if (!s.available) { results[s.name] = { available: false, reason: s.reason }; continue; }
      results[s.name] = await runStrategy(s, cases, async (messages) => {
        const input = JSON.parse(messages[1].content);
        const c = byId.get(input.conversationId);
        const memories = c.expectedExtractions.map((e, i) => ({
          action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
          subjectKey: `eval.${i}`, text: e.text, keywords: [], evidence: 'explicit',
          reason: 'contract-check oracle',
          sources: e.evidence.turns
            .filter((t) => c.dialogue[t]?.role === 'user')
            .map((t) => ({ eventId: t + 1, quote: c.dialogue[t].text, role: 'direct' })),
        })).filter((m) => m.sources.length > 0);
        return JSON.stringify({ version: 1, memories, tasks: [] });
      });
    }
    console.log(JSON.stringify({
      status: 'CONTRACT_TEST_NOT_MODEL_QUALITY', modelQuality: 'NOT_RUN_MODEL',
      split, cases: cases.length, params: { temperature: 0, maxOutputTokens: MAX_OUTPUT_TOKENS },
      results,
    }, null, 2));
    return;
  }

  const endpoint = process.env.UMCM_EVAL_MODEL_ENDPOINT;
  const model = process.env.UMCM_EVAL_MODEL;
  const apiKey = process.env.UMCM_EVAL_MODEL_API_KEY;
  if (!args.includes('--run-real') || !endpoint || !model || !apiKey) {
    console.log(JSON.stringify({
      status: 'NOT_RUN_MODEL',
      reason: '未授权/未配置真实模型：需 --run-real 且 UMCM_EVAL_MODEL_ENDPOINT/UMCM_EVAL_MODEL/UMCM_EVAL_MODEL_API_KEY 齐备',
      split, cases: cases.length,
      strategies: strategies.map((s) => ({ name: s.name, available: s.available, ...(s.available ? {} : { reason: s.reason }) })),
      params: { temperature: 0, maxOutputTokens: MAX_OUTPUT_TOKENS, maxTotalInputBytes: MAX_TOTAL_INPUT_BYTES },
    }, null, 2));
    if (args.includes('--require-model')) process.exit(3);
    return;
  }

  const results = {};
  for (const s of strategies) {
    if (!s.available) { results[s.name] = { available: false, reason: s.reason }; continue; }
    results[s.name] = await runStrategy(s, cases, async (messages) => {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({ model, temperature: 0, max_tokens: MAX_OUTPUT_TOKENS, messages }),
      });
      if (!res.ok) throw new Error(`模型接口 HTTP ${res.status}`);
      const json = await res.json();
      return json.choices?.[0]?.message?.content ?? '';
    });
  }
  console.log(JSON.stringify({
    status: 'REAL_MODEL_EVAL', model, split, cases: cases.length,
    params: { temperature: 0, maxOutputTokens: MAX_OUTPUT_TOKENS }, results,
  }, null, 2));
}

await main();
