#!/usr/bin/env node
// S5-M2.1 Q04：同一评测集横向对比 M1.1-Final / M2 / M2.1。
// 统一使用 M2.1 的评测执行器与同一份 evalset（按 sha256 校验一致），
// 逐版本报告质量、重复、可见性与资源指标；能力缺失必须如实记为 capability_missing，不得当作通过。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

const runner = resolve(arg('runner', join(process.cwd(), 'scripts/eval/s5m2-eval.mjs')));
const setPath = resolve(arg('set', join(process.cwd(), 'scripts/eval/s5m2-evalset.json')));
const outPath = resolve(arg('out', join(process.cwd(), 'q04-compare.json')));
const apps = arg('apps', '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s.length > 0)
  .map((s) => {
    const idx = s.indexOf('=');
    return { name: s.slice(0, idx), appRoot: resolve(s.slice(idx + 1)) };
  });
if (apps.length === 0) throw new Error('必须提供 --apps name=path[,name=path...]');

const setSha256 = createHash('sha256').update(readFileSync(setPath)).digest('hex');

function peakRssKb(pid) {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const hwm = /VmHWM:\s+(\d+) kB/.exec(status);
    const rss = /VmRSS:\s+(\d+) kB/.exec(status);
    return Math.max(hwm ? Number(hwm[1]) : 0, rss ? Number(rss[1]) : 0);
  } catch {
    return 0;
  }
}

function runOne(app) {
  return new Promise((resolveRun) => {
    const dir = mkdtempSync(join(tmpdir(), 'umcm-q04-'));
    const outFile = join(dir, 'eval.json');
    const started = Date.now();
    const child = spawn(
      process.execPath,
      [runner, '--app', app.appRoot, '--set', setPath, '--name', `q04-${app.name}`, '--out', outFile],
      { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let peak = 0;
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    const timer = setInterval(() => {
      peak = Math.max(peak, peakRssKb(child.pid));
    }, 100);
    child.on('close', (code) => {
      clearInterval(timer);
      const wallMs = Date.now() - started;
      let parsed = null;
      let parseError = null;
      try {
        parsed = JSON.parse(readFileSync(outFile, 'utf8'));
      } catch (e) {
        parseError = String(e);
      }
      rmSync(dir, { recursive: true, force: true });
      resolveRun({ app, code, wallMs, peakRssKb: peak, parsed, parseError, stdout: stdout.slice(-2000), stderr: stderr.slice(-2000) });
    });
  });
}

function metricsOf(result) {
  if (result.parsed === null) return null;
  const { summary, currentRows, asOfRows, scenarioRows } = result.parsed;
  let injectedTotal = 0;
  let expectedValidTotal = 0;
  let overInjectionRows = 0;
  let overInjectionTotal = 0;
  let deficitRows = 0;
  let deficitTotal = 0;
  let invalidInjectedTotal = 0;
  let noAnswerInjectedRows = 0;
  for (const row of currentRows) {
    injectedTotal += row.injected;
    expectedValidTotal += row.expectValid.length;
    invalidInjectedTotal += row.invalidInjected;
    const over = row.injected - row.expectValid.length;
    if (over > 0) {
      overInjectionRows += 1;
      overInjectionTotal += over;
    }
    if (row.validRecall !== null && row.validRecall < 1) {
      deficitRows += 1;
      deficitTotal += 1 - row.validRecall;
    }
    if (row.noAnswer && row.injected > 0) noAnswerInjectedRows += 1;
  }
  const byKind = {};
  for (const [kind, v] of Object.entries(summary.scenarios.byKind)) {
    byKind[kind] = { total: v.total, pass: v.pass, fail: v.fail, capabilityMissing: v.capabilityMissing, error: v.error };
  }
  const visibilityKinds = ['as-of-read', 'historical-write', 'out-of-order-import'];
  const visibility = visibilityKinds.map((k) => ({ kind: k, ...(byKind[k] ?? { total: 0, pass: 0, fail: 0, capabilityMissing: 0, error: 0 }) }));
  return {
    quality: {
      validRecallRate: summary.current.validRecallRate,
      expiredOrFutureInjectionRate: summary.current.expiredOrFutureInjectionRate,
      noAnswerInjectionRate: summary.current.noAnswerInjectionRate,
      asOfCapability: summary.asOf.capability,
      asOfAccuracy: summary.asOf.accuracy,
      scenarios: {
        total: summary.scenarios.total,
        pass: summary.scenarios.pass,
        fail: summary.scenarios.fail,
        capabilityMissing: summary.scenarios.capabilityMissing,
        error: summary.scenarios.error,
      },
      capabilities: summary.capabilities,
    },
    duplication: {
      injectedTotal,
      expectedValidTotal,
      overInjectionRows,
      overInjectionTotal,
      deficitRows,
      deficitTotal,
      independentEvidenceScenarios: byKind['independent-evidence'] ?? null,
      conflictIdentityScenarios: byKind['conflict-identity'] ?? null,
    },
    visibility: {
      invalidInjectedTotal,
      noAnswerInjectedRows,
      asOfRows: asOfRows.length,
      asOfPass: asOfRows.filter((r) => r.status === 'pass').length,
      scenarioKinds: visibility,
    },
    resource: {
      rankingMsP50: summary.current.rankingMsP50,
      rankingMsP95: summary.current.rankingMsP95,
      evalWallMs: result.wallMs,
      evalPeakRssKb: result.peakRssKb,
    },
    byKind,
    rowCounts: { current: currentRows.length, asOf: asOfRows.length, scenarios: scenarioRows.length },
  };
}

const versions = [];
for (const app of apps) {
  const result = await runOne(app);
  let packageVersion = null;
  let minWriterVersion = null;
  try {
    packageVersion = JSON.parse(readFileSync(join(app.appRoot, 'package.json'), 'utf8')).version;
  } catch {
    packageVersion = null;
  }
  try {
    minWriterVersion = JSON.parse(readFileSync(join(app.appRoot, 'migrations', 'meta.json'), 'utf8')).minWriterVersion ?? null;
  } catch {
    minWriterVersion = null;
  }
  versions.push({
    name: app.name,
    appRoot: app.appRoot,
    packageVersion,
    minWriterVersion,
    exitCode: result.code,
    parseError: result.parseError,
    stderrTail: result.stderr,
    metrics: metricsOf(result),
  });
  console.error(`[q04] ${app.name} exit=${result.code} wall=${result.wallMs}ms peakRss=${result.peakRssKb}KB`);
}

const ok = versions.filter((v) => v.metrics !== null);
const comparison = {
  sameEvalSet: true,
  setSha256,
  bestValidRecall: ok.length === 0 ? null : Math.max(...ok.map((v) => v.metrics.quality.validRecallRate)),
  regressionFree: ok.every((v) => v.metrics.quality.expiredOrFutureInjectionRate === 0 && v.metrics.visibility.noAnswerInjectedRows === 0),
  capabilityGaps: versions
    .filter((v) => v.metrics !== null && (v.metrics.quality.capabilities.asOf !== true || v.metrics.quality.capabilities.evidenceIdentity !== true || v.metrics.quality.capabilities.conflictKey !== true))
    .map((v) => ({ name: v.name, capabilities: v.metrics.quality.capabilities })),
};

const report = {
  generatedAt: new Date().toISOString(),
  node: process.version,
  runner,
  evalSet: setPath,
  evalSetSha256: setSha256,
  note: '同一评测集、同一执行器；能力缺失一律记为 capability_missing，不计为通过。',
  versions,
  comparison,
};

writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ out: outPath, versions: versions.map((v) => ({ name: v.name, exit: v.exitCode, quality: v.metrics?.quality ?? null })) }, null, 2));
