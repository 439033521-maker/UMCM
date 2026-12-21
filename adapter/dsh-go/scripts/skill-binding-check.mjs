#!/usr/bin/env node
/**
 * HF13-02 · Skill 绑定校验器 / 统一 preflight（适用性矩阵判定）。
 *
 * 用法：
 *   node scripts/skill-binding-check.mjs --binding <profileRoot>/umcm-go-profile.json \
 *     [--host-evidence <go-host-evidence.json>] [--out <preflight.json>] [--json]
 *   node scripts/skill-binding-check.mjs --compare-actual-schema \
 *     <evidence-a.json> <evidence-b.json> <evidence-d.json> [--json]
 *
 * 判定（施工单 §4.2 适用性矩阵）：
 *   - A-full：resolverMode 不适用（null 正常），不要求 native anchor。
 *   - B-lazy：必须有真实 native resolver/能力/实例证据；injected/mock/
 *     静态字符串不算 PASS，实例证据缺失 UNKNOWN；fallback full 只停 B。
 *   - D-off：无 Adapter/Core，exposure/status/workerState 不适用；
 *     出现 UMCM catalog/tool/Adapter/status 判冲突 FAIL。
 *   - N/A 不计失败；缺适用证据 UNKNOWN；错误 FAIL。schema 008≡schema008。
 *   - 磁盘 hash 只证明物料，不能算 native 已加载；无宿主证据 UNKNOWN。
 * 退出码：0=PASS，1=FAIL，2=UNKNOWN。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { checkGoProfile, compareActualSchema } from './go-profile-lib.mjs';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : null;
}

if (process.argv.includes('--compare-actual-schema')) {
  const i = process.argv.indexOf('--compare-actual-schema');
  const paths = process.argv.slice(i + 1).filter((a) => !a.startsWith('--'));
  if (paths.length !== 3) {
    console.error('用法：node scripts/skill-binding-check.mjs --compare-actual-schema <evidence-a.json> <evidence-b.json> <evidence-d.json>');
    process.exit(2);
  }
  let result;
  try {
    result = compareActualSchema(paths.map((p) => JSON.parse(readFileSync(p, 'utf8'))));
  } catch (e) {
    console.error(`输入不可读：${e.message}`);
    process.exit(1);
  }
  if (process.argv.includes('--json')) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`actual-schema compare verdict=${result.verdict}`);
    for (const c of result.checks) console.log(`  [${c.status}] ${c.id}: ${c.detail}`);
  }
  process.exit(result.verdict === 'PASS' ? 0 : result.verdict === 'FAIL' ? 1 : 2);
}

const bindingPath = arg('binding');
if (!bindingPath || process.argv.includes('--help')) {
  console.error('用法：node scripts/skill-binding-check.mjs --binding <umcm-go-profile.json> [--host-evidence <evidence.json>] [--out <preflight.json>] [--json]');
  process.exit(bindingPath ? 0 : 2);
}
let binding;
let hostEvidence = null;
try {
  binding = JSON.parse(readFileSync(bindingPath, 'utf8'));
  const evPath = arg('host-evidence');
  if (evPath) hostEvidence = JSON.parse(readFileSync(evPath, 'utf8'));
} catch (e) {
  console.error(`输入不可读：${e.message}`);
  process.exit(1);
}
const preflight = checkGoProfile(binding, hostEvidence);
const outPath = arg('out');
if (outPath) writeFileSync(outPath, `${JSON.stringify(preflight, null, 2)}\n`, 'utf8');
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(preflight, null, 2));
} else {
  console.log(`preflight run=${preflight.runId} group=${preflight.group} verdict=${preflight.verdict} blockingScope=${preflight.blockingScope} hostSynthesis=${preflight.hostSynthesis}`);
  for (const c of preflight.checks) console.log(`  [${c.status}] ${c.id}: ${c.detail}`);
  if (preflight.captureGaps.length) console.log(`  capture 不足单列：${preflight.captureGaps.join(', ')}`);
  if (preflight.verdict === 'FAIL') {
    console.log(`结论：FAIL。只停 ${preflight.group} 组对应场景，先修配置/绑定再做该组，不要开该组模型测试烧无效请求；其他组独立安全项目可继续。保留本 preflight 与首失败原件。`);
  } else if (preflight.verdict === 'UNKNOWN') {
    console.log('结论：UNKNOWN。磁盘/配置面已查，真实消费端适用证据未齐（见上 UNKNOWN 项；N/A 不计失败）；由 Go 诊断 Agent 回传宿主证据后重跑，不得以落盘 hash 冒充已加载。');
  } else {
    console.log('结论：PASS。磁盘/配置面与真实消费端适用证据均与本轮绑定一致（N/A 项明确不适用，capture 不足已单列，宿主合成状态见 hostSynthesis）。');
  }
}
process.exit(preflight.verdict === 'PASS' ? 0 : preflight.verdict === 'FAIL' ? 1 : 2);
