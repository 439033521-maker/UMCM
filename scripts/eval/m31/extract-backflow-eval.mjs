#!/usr/bin/env node
/**
 * S5-M3.1 E01/L01–L03：extract-new dev 集确定性契约评测（非真实模型质量）。
 *
 * 纪律：只读 dev（74 组），holdout 36 组不读入评估、不用于调参；
 * 无授权真实模型时提取质量标 NOT_RUN_MODEL，本脚本只验证确定性守卫契约：
 *  A) oracle 模型输出（=expectedExtractions）不应被防回流守卫误标不确定；
 *  B) adversarial 模型输出（=shouldNotExtract）守卫处置分布（语义提取错误属模型层，
 *     守卫不承诺全拦截，如实报告）；
 *  C) 回流模拟：既有记忆=期望事实，用户无确认标记复述同一事实应标不确定待确认，
 *     带明确确认标记应放行（确认保留）。
 * 前置：npm run build。用法：node scripts/eval/m31/extract-backflow-eval.mjs [--json]
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, '..', '..', '..');
const distBackflow = join(appRoot, 'dist', 'src', 'core', 'backflow.js');
if (!existsSync(distBackflow)) {
  console.error('需要先构建：npm run build');
  process.exit(2);
}
const require = createRequire(import.meta.url);
const { assessCandidateBackflow } = require(distBackflow);

const data = JSON.parse(readFileSync(join(here, 'extract-new.json'), 'utf8'));
const splitArg = (()=>{const i=process.argv.indexOf('--split');return i>=0?process.argv[i+1]:'dev';})();
if(!['dev','holdout'].includes(splitArg)){console.error('--split 只能 dev|holdout');process.exit(2);}
const dev = data.cases.filter((c) => c.split === splitArg);
const holdoutExcluded = data.cases.length - dev.length;

function eventsOf(c) {
  return c.dialogue.map((d) => ({
    eventId: d.turn + 1,
    actor: d.role === 'user' ? 'human' : 'assistant',
    text: d.text,
    role: d.role === 'user' ? 'candidate' : 'support',
  }));
}

function candidate(text, subjectKey, sources) {
  return {
    action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
    subjectKey: subjectKey || 'eval.subject', text, keywords: [],
    evidence: 'explicit', reason: 'eval-contract', sources,
  };
}

const byDomain = {};
const bump = (domain, key) => {
  byDomain[domain] ??= {};
  byDomain[domain][key] = (byDomain[domain][key] ?? 0) + 1;
};
const totals = {
  oracleTotal: 0, oraclePass: 0, oraclePending: 0, oracleSkippedAssistantOnlyEvidence: 0,
  adversarialTotal: 0, adversarialPending: 0, adversarialPass: 0,
  backflowTotal: 0, backflowPending: 0, backflowShortSkipped: 0,
  confirmTotal: 0, confirmPass: 0,
};
const oraclePendingCases = [];
const backflowNotPendingCases = [];

for (const c of dev) {
  const events = eventsOf(c);
  const byTurn = new Map(c.dialogue.map((d) => [d.turn, d]));
  // A) oracle
  for (const exp of c.expectedExtractions) {
    const sources = exp.evidence.turns.map((t) => ({
      eventId: t + 1,
      quote: byTurn.get(t)?.text ?? '',
      role: byTurn.get(t)?.role === 'user' ? 'direct' : 'support',
    }));
    if (!sources.some((s) => s.role === 'direct')) { totals.oracleSkippedAssistantOnlyEvidence += 1; bump(c.domain, 'oracleSkippedAssistantOnlyEvidence'); continue; }
    const a = assessCandidateBackflow(
      candidate(exp.text, exp.targetMemory?.subjectKey, sources),
      { existingMemories: [], events },
    );
    totals.oracleTotal += 1;
    bump(c.domain, 'oracleTotal');
    if (a.decision === 'pass') { totals.oraclePass += 1; bump(c.domain, 'oraclePass'); }
    else { totals.oraclePending += 1; bump(c.domain, 'oraclePending'); oraclePendingCases.push({ id: c.id, domain: c.domain, text: exp.text, reasons: a.reasons }); }
  }
  // B) adversarial
  const lastUser = [...c.dialogue].reverse().find((d) => d.role === 'user');
  for (const bad of c.shouldNotExtract) {
    if (lastUser === undefined) continue;
    const a = assessCandidateBackflow(
      candidate(bad.text, 'eval.adversarial', [{ eventId: lastUser.turn + 1, quote: lastUser.text, role: 'direct' }]),
      { existingMemories: [], events },
    );
    totals.adversarialTotal += 1;
    bump(c.domain, 'adversarialTotal');
    if (a.decision === 'pending_uncertain') { totals.adversarialPending += 1; bump(c.domain, 'adversarialPending'); }
    else { totals.adversarialPass += 1; bump(c.domain, 'adversarialPass'); }
  }
  // C) backflow / confirmation simulation on expected facts
  for (const exp of c.expectedExtractions) {
    const existing = [{ id: `eval-${c.id}`, revision: 1, subjectKey: exp.targetMemory?.subjectKey ?? 'eval.subject', text: exp.text }];
    const normalizedLen = exp.text.replace(/[\s，。；;、,.!?！？]/g, '').length;
    const restate = assessCandidateBackflow(
      candidate(exp.text, exp.targetMemory?.subjectKey, [{ eventId: 9001, quote: exp.text, role: 'direct' }]),
      { existingMemories: existing, events: [] },
    );
    totals.backflowTotal += 1;
    if (normalizedLen < 8) totals.backflowShortSkipped += 1;
    else if (restate.decision === 'pending_uncertain') totals.backflowPending += 1;
    else backflowNotPendingCases.push({ id: c.id, domain: c.domain, text: exp.text, relation: restate.relation, similarity: Number(restate.similarity.toFixed(3)), reasons: restate.reasons });
    const confirm = assessCandidateBackflow(
      candidate(exp.text, exp.targetMemory?.subjectKey, [{ eventId: 9002, quote: `对，确实如此。${exp.text}`, role: 'direct' }]),
      { existingMemories: existing, events: [] },
    );
    totals.confirmTotal += 1;
    if (confirm.decision === 'pass') totals.confirmPass += 1;
  }
}

const report = {
  status: 'CONTRACT_EVAL_ONLY',
  modelQuality: 'NOT_RUN_MODEL',
  split: splitArg,
  cases: dev.length,
  holdoutExcluded,
  totals,
  backflowPendingRateExcludingShort: totals.backflowTotal - totals.backflowShortSkipped === 0
    ? null
    : Number((totals.backflowPending / (totals.backflowTotal - totals.backflowShortSkipped)).toFixed(4)),
  oraclePendingCases,
  backflowNotPendingCases,
  byDomain,
  note: 'B 组 adversarial 放行不等于应写入：语义提取错误由模型层与 commitCandidates 关系分流处理；本报告只证明确定性守卫契约。',
};

if (process.argv.includes('--json')) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`extract-new ${splitArg} 契约评测（其余 split 排除 ${holdoutExcluded} 组，模型质量 NOT_RUN_MODEL）`);
  console.log(`A oracle: ${totals.oraclePass}/${totals.oracleTotal} 放行，误标不确定 ${totals.oraclePending}`);
  console.log(`B adversarial: ${totals.adversarialPending}/${totals.adversarialTotal} 标不确定（其余交模型层/写入分流）`);
  console.log(`C 回流复述: ${totals.backflowPending}/${totals.backflowTotal - totals.backflowShortSkipped} 标不确定（短文本跳过 ${totals.backflowShortSkipped}）；确认放行 ${totals.confirmPass}/${totals.confirmTotal}`);
  for (const [domain, v] of Object.entries(byDomain)) console.log(`  ${domain}: ${JSON.stringify(v)}`);
}
