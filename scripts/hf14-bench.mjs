#!/usr/bin/env node
/**
 * HF14-07 容量实测（工程容器，非手机/非 Go 实机）：
 * - 1k / 4242 事件：单一长会话 vs 大量独立会话（总事件相同）；
 * - 记录 state 字节、写次数/累计字节、stringify 与 fs 时延、
 *   event-loop lag p95/max、RSS、ACK 水位与覆盖；
 * - HF13 对照方法：无 git 基线，用同代码分解——HF13 写路径与 HF14 相同
 *   （coalesce+全量 stringify+原子 rename），HF14 仅多限频 checkpoint；
 *   HF13 数 = HF14 总量减 checkpoint 分量（derived，非旧二进制实测）；
 * - B4/B3 常驻 schema 静态字节（当前代码序列化，非 provider Token）。
 * 用法：node scripts/hf14-bench.mjs [--json]
 */
import { mkdtempSync, readFileSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..');
const { AdapterState } = await import(join(APP, 'adapter/dsh-go/lib/state.js'));
const { buildTools } = await import(join(APP, 'adapter/dsh-go/lib/tools.js'));
const { resolveConfig } = await import(join(APP, 'adapter/dsh-go/lib/config.js'));
const { planExposure, buildLoaderDefinition } = await import(join(APP, 'adapter/dsh-go/lib/exposure.js'));
const silent = { info() {}, warn() {}, error() {} };
const pct = (arr, q) => {
  if (arr.length === 0) return null;
  const sorted = [...arr].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};
const round = (n) => (n === null ? null : Math.round(n * 100) / 100);

async function scenario({ events, sessions, checkpointMinIntervalMs }) {
  const dir = mkdtempSync(join(tmpdir(), 'hf14-bench-'));
  const state = new AdapterState({
    dir, logger: silent, saveCoalesceMs: 5, checkpointMinIntervalMs,
  });
  const perSession = Math.ceil(events / sessions);
  // event-loop lag 采样（5ms interval 漂移）。
  const lags = [];
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    lags.push(Math.max(0, now - last - 5));
    last = now;
  }, 5);
  timer.unref?.();
  const rssBefore = process.memoryUsage().rss;
  const t0 = performance.now();
  let applied = 0;
  for (let s = 0; s < sessions && applied < events; s += 1) {
    const conv = `conv-${s}`;
    state.observeSeq(conv, Math.min(perSession, events - applied) - 1, Date.now());
    state.setBackfill(conv, { done: true });
    const batch = [];
    for (let seq = 0; seq < perSession && applied < events; seq += 1, applied += 1) {
      batch.push({
        seq, status: 'ingested', eventId: applied + 1,
        eventKey: `s${seq}`, human: seq % 2 === 0,
      });
      if (seq % 2 === 0) {
        state.recordFingerprint(
          AdapterState.humanFingerprint({ messageId: `${conv}-${seq}`, occurredAtMs: seq, text: `msg ${conv} ${seq}` }),
          conv, seq,
        );
      }
      if (batch.length >= 50) { state.applyReceipt(conv, batch.splice(0), {}); await new Promise((r) => setImmediate(r)); }
    }
    if (batch.length > 0) state.applyReceipt(conv, batch, {});
    // 模拟会话切换落盘点（关闭/再打开的 flush）。
    if (sessions > 1 && s % 20 === 19) await state.flush();
  }
  const flushed = await state.flush();
  const wallMs = performance.now() - t0;
  clearInterval(timer);
  const rssAfter = process.memoryUsage().rss;
  // stringify / fs 单次时延（当前 state 规模，5 次取中位）。
  const stringifyMs = [];
  const fsMs = [];
  for (let i = 0; i < 5; i += 1) {
    let t = performance.now();
    const payload = `${JSON.stringify(state.data)}\n`;
    stringifyMs.push(performance.now() - t);
    t = performance.now();
    const tmp = join(dir, 'bench.tmp');
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, join(dir, 'bench.out'));
    fsMs.push(performance.now() - t);
  }
  let acked = 0;
  let complete = 0;
  for (const [, rec] of state.conversations()) {
    acked += rec.ackedUpTo + 1;
    if (rec.coverage === 'complete_range') complete += 1;
  }
  const stateBytes = statSync(join(dir, 'state.json')).size;
  let checkpointBytes = 0;
  try { checkpointBytes = statSync(join(dir, 'state.checkpoint.json')).size; } catch { /* 无 */ }
  return {
    events, sessions, checkpointMinIntervalMs,
    wallMs: round(wallMs),
    stateBytes, checkpointFileBytes: checkpointBytes,
    writes: state.stats.writes, writeBytes: state.stats.writeBytes,
    checkpointWrites: state.stats.checkpointWrites,
    checkpointWriteBytes: state.stats.checkpointBytes,
    // HF13 derived：同写路径减 checkpoint 分量（非旧二进制实测）。
    hf13DerivedWrites: state.stats.writes,
    hf13DerivedWriteBytes: state.stats.writeBytes,
    stringifyMsMedian: round(pct(stringifyMs, 0.5)),
    fsWriteRenameMsMedian: round(pct(fsMs, 0.5)),
    eventLoopLagP95Ms: round(pct(lags, 0.95)),
    eventLoopLagMaxMs: round(lags.length ? Math.max(...lags) : null),
    rssDeltaBytes: rssAfter - rssBefore,
    flushed: flushed.flushed,
    ackedEvents: acked,
    completeRangeSessions: complete,
    fingerprints: Object.keys(state.data.humanFingerprints).length,
  };
}

function schemaBytes() {
  const measure = (profile) => {
    const config = resolveConfig({
      collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: true,
      exposureStrategy: 'lazy', lazyResidentProfile: profile,
    });
    const tools = buildTools({
      config,
      client: { call: async () => null, health: async () => null, status: () => ({}) },
      collector: { status: () => ({}), flush: async () => {}, sessions: new Map(), turnHuman: () => null },
      state: { sourceId: 'bench', coreIdentity: {}, summary: () => ({}) },
      logger: silent, evidence: null, runtime: {},
    });
    const plan = planExposure({ tools, config });
    const byName = new Map(tools.map((t) => [t.name, t]));
    const loader = buildLoaderDefinition({ plan, config, getRegistry: () => null, isDisposed: () => false });
    const defs = [...plan.residentNames.map((n) => byName.get(n)), loader]
      .map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
    return {
      profile, tools: defs.map((d) => d.name),
      jsonBytes: defs.reduce((sum, d) => sum + Buffer.byteLength(JSON.stringify(d), 'utf8'), 0),
      perTool: Object.fromEntries(defs.map((d) => [d.name, Buffer.byteLength(JSON.stringify(d), 'utf8')])),
    };
  };
  const b4 = measure('default');
  const b3 = measure('read_only');
  return { b4, b3, savedBytes: b4.jsonBytes - b3.jsonBytes,
    savedPct: round(((b4.jsonBytes - b3.jsonBytes) / b4.jsonBytes) * 100) };
}

const results = [];
for (const events of [1000, 4242]) {
  results.push(await scenario({ events, sessions: 1, checkpointMinIntervalMs: 60_000 }));
  results.push(await scenario({ events, sessions: Math.ceil(events / 20), checkpointMinIntervalMs: 60_000 }));
}
// checkpoint 每写都写的最坏放大对照（4242 长会话）。
results.push(await scenario({ events: 4242, sessions: 1, checkpointMinIntervalMs: 0 }));
const out = {
  note: '工程容器测量，非手机/Go 实机；HF13 为同代码分解 derived，非旧二进制实测',
  node: process.version, platform: process.platform, arch: process.arch,
  scenarios: results,
  schema: schemaBytes(),
};
if (process.argv.includes('--json')) {
  console.log(JSON.stringify(out, null, 2));
} else {
  console.log(out.note);
  for (const r of results) {
    console.log(
      `events=${r.events} sessions=${r.sessions} ckptInterval=${r.checkpointMinIntervalMs}ms `
      + `state=${r.stateBytes}B writes=${r.writes}/${r.writeBytes}B `
      + `ckpt=${r.checkpointWrites}/${r.checkpointWriteBytes}B `
      + `stringify=${r.stringifyMsMedian}ms fs=${r.fsWriteRenameMsMedian}ms `
      + `lagP95=${r.eventLoopLagP95Ms}ms lagMax=${r.eventLoopLagMaxMs}ms `
      + `rssΔ=${r.rssDeltaBytes}B acked=${r.ackedEvents} complete=${r.completeRangeSessions}/${r.sessions}`,
    );
  }
  console.log(`B4 schema=${out.schema.b4.jsonBytes}B ${JSON.stringify(out.schema.b4.perTool)}`);
  console.log(`B3 schema=${out.schema.b3.jsonBytes}B ${JSON.stringify(out.schema.b3.perTool)}`);
  console.log(`B3 vs B4 saved=${out.schema.savedBytes}B (${out.schema.savedPct}%)`);
}
