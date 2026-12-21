#!/usr/bin/env node
/**
 * P01 性能基准（§11.2 / §13.3 P01）。
 *
 * 规模：100,000 条事件 + 10,000 条记忆，含中文、日文、技术词与干扰数据。
 * 测试：批量导入与召回并行、普通历史检索、recall 热路径、导入期间事件循环响应
 *       （以 /health 往返延迟作为服务端事件循环阻塞的观测代理）、
 *       空闲 CPU / RSS / 数据库与附件体积。
 * 报告：P50 / P95 / 最大延迟（不用平均值掩盖慢尾）与测试环境。
 *
 * 冻结目标：Core recall P95 ≤ 250ms；宿主总等待目标 800ms；普通历史查询 P95 ≤ 500ms。
 * 本脚本只测 Core 本地处理，不含模型 API；宿主总等待需要手机实机另行测量。
 *
 * 用法：
 *   node scripts/perf/p01-bench.mjs [--events 100000] [--memories 10000]
 *        [--data-root <dir>] [--keep] [--out <report.json>]
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const EVENTS = Number(arg('events', '100000'));
const MEMORIES = Number(arg('memories', '10000'));
const KEEP = args.includes('--keep');
const OUT = arg('out', null);
// S5 收口：资源占用专项。--rounds 压力轮数；--post-minutes 压力后回落采样分钟（空格分隔）；
// --resource-interval 采样间隔毫秒。不传 --post-minutes 时不等待，只记录各阶段峰值。
const ROUNDS = Number(arg('rounds', '1'));
const POST_MINUTES = arg('post-minutes', '')
  .split(/[\s,]+/)
  .filter((x) => x.length > 0)
  .map(Number);
const RESOURCE_INTERVAL_MS = Number(arg('resource-interval', '1000'));
const DATA_ROOT = resolve(arg('data-root', join(tmpdir(), `umcm-p01-${Date.now()}`)));

const ZH = ['副屏', '金融市场', '露营基地', '生态农场', '月度报表', '性能专项', '浏览器兼容性', '施工单', '技术审计', '上下文治理'];
const JA = ['メモ', 'スクリーン', '金融市场レポート', ' campsite 予約', '日本語のメモ', 'パフォーマンス'];
const TECH = ['C++', 'node:sqlite', 'FTS5', 'ContextPlan', 'OPERATION_CONFLICT', 'flock', 'WAL', 'Termux:Boot'];
const NOISE = ['lorem ipsum dolor sit amet', '无关闲聊', 'noise-1234', 'aaaaaaaaaa', '干扰数据片段'];

function readProcState(pid) {
  const out = { state: null, threads: null, note: null };
  if (!Number.isFinite(pid) || pid <= 0) {
    out.note = 'unavailable(未取得 Core pid)';
    return out;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    out.state = rest[0];
    out.threads = Number(rest[17]);
  } catch (err) {
    out.note = `unavailable(/proc/${pid}/stat 不可读：${err instanceof Error ? err.code ?? err.message : String(err)})`;
  }
  return out;
}

function readRssKb(pid) {
  return readProcMem(pid).rssKb;
}

/**
 * S5-RC R06：外部进程资源采样只读 /proc，不依赖 Core 是否及时响应 HTTP。
 * 取不到时返回 null 并带原因，绝不以 0 代替。
 */
function readProcMem(pid) {
  const out = { rssKb: null, hwmKb: null, pssKb: null, note: null };
  if (!Number.isFinite(pid) || pid <= 0) {
    out.note = 'unavailable(未取得 Core pid)';
    return out;
  }
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const rss = /VmRSS:\s+(\d+) kB/.exec(status);
    const hwm = /VmHWM:\s+(\d+) kB/.exec(status);
    out.rssKb = rss ? Number(rss[1]) : null;
    out.hwmKb = hwm ? Number(hwm[1]) : null;
    if (out.rssKb === null) out.note = 'unavailable(/proc/status 无 VmRSS)';
  } catch (err) {
    out.note = `unavailable(/proc/${pid}/status 不可读：${err instanceof Error ? err.code ?? err.message : String(err)})`;
    return out;
  }
  try {
    const roll = readFileSync(`/proc/${pid}/smaps_rollup`, 'utf8');
    const pss = /^Pss:\s+(\d+) kB/m.exec(roll);
    out.pssKb = pss ? Number(pss[1]) : null;
    if (out.pssKb === null) out.note = `${out.note ?? ''} unavailable(smaps_rollup 无 Pss)`.trim();
  } catch {
    out.pssKb = null;
    out.pssNote = 'unavailable(无 smaps_rollup 读取权限)';
  }
  return out;
}

/** 带超时的内部诊断读取；Core 阻塞时不得拖住外部采样。 */
async function fetchJsonWithTimeout(url, headers, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * S5-RC R06：导出必须校验完整性 trailer，缺失或条数不符即视为失败（不得把不完整产物当有效导出）。
 * 同时在导出期间探测 /health，记录导出期间健康检查最大延迟。
 */
async function exportWithCheck(base, token, body) {
  const url = new URL(`${base}/v1/admin/export`);
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  let stop = false;
  let maxMs = 0;
  let probes = 0;
  const loop = (async () => {
    while (!stop) {
      try {
        const t = performance.now();
        const r = await fetch(`${base}/health`);
        await r.text();
        const ms = performance.now() - t;
        if (ms > maxMs) maxMs = ms;
        probes += 1;
      } catch {
        /* 单次探测失败不终止导出，但计入未探测 */
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  })();
  const t0 = performance.now();
  let result;
  try {
    result = await new Promise((resolve, reject) => {
      const req = httpRequest(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            'content-length': String(payload.byteLength),
          },
        },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            text += c;
          });
          res.on('end', () => resolve({ status: res.statusCode ?? 0, text, trailers: res.trailers }));
          res.on('error', reject);
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  } finally {
    stop = true;
    await loop;
  }
  const durationMs = Number((performance.now() - t0).toFixed(1));
  if (result.status !== 200) throw new Error(`导出失败 HTTP ${result.status}：${result.text.slice(0, 400)}`);
  const complete = result.trailers['x-umcm-export-complete'];
  const count = Number(result.trailers['x-umcm-export-count'] ?? Number.NaN);
  const lines = result.text.split('\n').filter((l) => l.trim().length > 0);
  if (complete !== '1') {
    throw new Error('导出不完整：缺少 x-umcm-export-complete 完成标记，不得把不完整产物视为有效导出');
  }
  if (!Number.isFinite(count) || count !== lines.length) {
    throw new Error(`导出条数不一致：trailer=${count} 实际=${lines.length}`);
  }
  return {
    text: result.text,
    durationMs,
    events: lines.length,
    healthMaxMsDuringExport: Number(maxMs.toFixed(3)),
    healthProbesDuringExport: probes,
  };
}

function pick(list, i) {
  return list[i % list.length];
}

function eventText(i) {
  const parts = [pick(ZH, i), pick(JA, i * 3), pick(TECH, i * 7), pick(NOISE, i * 11), `序号${i}`];
  return `${parts.join(' ')} ${i % 17 === 0 ? '长文本片段'.repeat(20) : ''}`.trim();
}

function freePort() {
  return new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => res(port));
    });
  });
}

function stats(values) {
  if (values.length === 0) return { count: 0, p50Ms: null, p95Ms: null, maxMs: null, minMs: null };
  const sorted = [...values].sort((a, b) => a - b);
  const pickAt = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  return { count: sorted.length, p50Ms: pickAt(0.5), p95Ms: pickAt(0.95), maxMs: sorted[sorted.length - 1], minMs: sorted[0] };
}

/** 环境描述按实际运行平台生成，不写死「云端 Linux 容器」。 */
function environmentNote() {
  const platform = `${process.platform}/${process.arch}`;
  const onAndroid = process.platform === 'android' || existsSync('/data/data/com.termux');
  if (onAndroid) {
    return `本结果在 Android/Termux（${platform}）上实测；属于手机实机结果。`;
  }
  return (
    `本结果在 ${platform} 上实测，不是手机实机结果；` +
    'Android 兼容性与性能须在 Termux 上另行运行本脚本复测裁决。'
  );
}

async function main() {
  mkdirSync(DATA_ROOT, { recursive: true });
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  // N01/A02：运行入口必须由嵌套 flock 包装（旧锁 + 稳定锁）启动，直接执行 main.js 会被拒绝（退出码 5）。
  const core = spawn(
    'flock',
    [
      '-n',
      '-E',
      '5',
      join(DATA_ROOT, 'umcm.lock'),
      'flock',
      '-n',
      '-E',
      '5',
      `${DATA_ROOT}.umcm.lock`,
      process.execPath,
      join(ROOT, 'dist/src/runtime/main.js'),
      '--data-root',
      DATA_ROOT,
      '--port',
      String(port),
    ],
    // detached：flock 包装后必须按进程组清理，否则只杀 flock 会留下孤儿 node 进程。
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  let coreLog = '';
  core.stdout.on('data', (d) => (coreLog += d.toString()));
  core.stderr.on('data', (d) => (coreLog += d.toString()));

  const waitHealth = async () => {
    for (let i = 0; i < 200; i += 1) {
      try {
        const r = await fetch(`${base}/health`);
        if (r.ok) return true;
      } catch {
        /* 尚未就绪 */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Core 未就绪：\n${coreLog}`);
  };
  await waitHealth();

  let corePid = 0;
  const secrets = JSON.parse(readFileSync(join(DATA_ROOT, 'secrets.json'), 'utf8'));
  const adapterHeaders = { authorization: `Bearer ${secrets.adapterToken}`, 'content-type': 'application/json' };
  const ownerHeaders = { authorization: `Bearer ${secrets.ownerToken}`, 'content-type': 'application/json' };

  // 冷启动采样必须发生在任何数据导入之前。
  // S5-RC R06：pid 只解析一次并固定，外部 RSS 采样不再依赖 Core 的 HTTP 响应。
  const coldStartSample = await (async () => {
    const st = await fetchJsonWithTimeout(`${base}/v1/status`, adapterHeaders, 5000);
    corePid = st.data.pid;
    const mem = readProcMem(corePid);
    return { rssKb: mem.rssKb, hwmKb: mem.hwmKb, pssKb: mem.pssKb, procNote: mem.note, resources: st.data.resources ?? null };
  })();

  const SOURCE = 'perf-src';
  await fetch(`${base}/v1/sources/register`, {
    method: 'POST',
    headers: adapterHeaders,
    body: JSON.stringify({ sourceId: SOURCE, host: 'perf', profile: 'p01', version: '1' }),
  });

  const CONVERSATIONS = 200;
  const BATCH = 64;
  const latencies = { recall: [], recallSteady: [], history: [], healthDuringImport: [], importBatch: [] };
  let importedEvents = 0;
  let importedMemories = 0;
  let stopProbes = false;
  let phase = 'import-events';
  const worst = { health: { ms: 0, phase: null }, recall: { ms: 0, phase: null }, history: { ms: 0, phase: null } };
  const historySamples = []; // M3.1 长尾调查：逐样本记录 history 查询/阶段/耗时（仅观测，不改请求）

  // ---- 资源采样：只读观测 /proc 与 /v1/status.resources，不改变任何运行时行为 ----
  const samples = [];
  let sampling = false;
  const sampleResources = async (tag) => {
    // 1) 外部进程采样：只读 /proc，与 Core 是否响应 HTTP 完全无关
    const mem = readProcMem(corePid);
    const row = {
      atMs: Date.now(),
      tag,
      phase,
      pid: corePid,
      rssKb: mem.rssKb,
      hwmKb: mem.hwmKb,
      pssKb: mem.pssKb,
      procNote: mem.note,
      // 2) 内部 HTTP 诊断采样：尽力而为，失败如实记录原因，不阻塞外部采样
      heapUsedBytes: null,
      heapTotalBytes: null,
      externalBytes: null,
      arrayBuffersBytes: null,
      sqlite: null,
      internalError: null,
    };
    try {
      const st = await fetchJsonWithTimeout(`${base}/v1/status`, adapterHeaders, 3000);
      if (st?.data?.pid !== undefined && corePid === 0) corePid = st.data.pid;
      const res = st?.data?.resources ?? null;
      row.heapUsedBytes = res?.heapUsedBytes ?? null;
      row.heapTotalBytes = res?.heapTotalBytes ?? null;
      row.externalBytes = res?.externalBytes ?? null;
      row.arrayBuffersBytes = res?.arrayBuffersBytes ?? null;
      row.sqlite = res?.sqlite ?? null;
      if (res === null) row.internalError = 'unavailable(/v1/status 未返回 resources)';
    } catch (err) {
      row.internalError = `unavailable(${err instanceof Error ? err.message : String(err)})`;
    }
    samples.push(row);
    return row;
  };
  const sampler = setInterval(() => {
    if (sampling) return; // 上一轮内部采样未返回时跳过，避免采样堆积
    sampling = true;
    sampleResources('interval')
      .catch(() => {})
      .finally(() => {
        sampling = false;
      });
  }, RESOURCE_INTERVAL_MS);
  sampler.unref();
  const peakOf = (rows) => rows.reduce((acc, r) => (r.rssKb !== null && r.rssKb > acc ? r.rssKb : acc), 0);

  const timed = async (bucket, fn, detail) => {
    const t0 = performance.now();
    const res = await fn();
    const ms = Number((performance.now() - t0).toFixed(3));
    latencies[bucket].push(ms);
    if (bucket === 'recallSteady') latencies.recall.push(ms);
    if ((bucket === 'recall' || bucket === 'recallSteady') && ms > worst.recall.ms) {
      // 记录最慢样本的序号与输入，便于实机复测定位是哪一次请求慢
      worst.recall = { ms, phase, bucket, index: latencies[bucket].length - 1, detail: detail ?? null };
    }
    if (bucket === 'history') {
      historySamples.push({ ms, phase, index: latencies.history.length - 1, detail: detail ?? null });
      if (ms > worst.history.ms) worst.history = { ms, phase, bucket, index: latencies.history.length - 1, detail: detail ?? null };
    }
    return res;
  };

  // 导入期间的事件循环响应观测：/health 往返（服务端阻塞会直接体现在这里）。
  const probeLoop = (async () => {
    while (!stopProbes) {
      try {
        const t0 = performance.now();
        await fetch(`${base}/health`);
        const ms = Number((performance.now() - t0).toFixed(3));
        latencies.healthDuringImport.push(ms);
        if (ms > worst.health.ms) worst.health = { ms, phase };
      } catch {
        /* 忽略单次失败 */
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  })();

  // 并行召回探针：导入期间持续发起 recall（热路径）。
  const recallProbe = (async () => {
    let i = 0;
    while (!stopProbes) {
      const conv = `conv-${i % CONVERSATIONS}`;
      try {
        await timed('recall', () =>
          fetch(`${base}/v1/recall`, {
            method: 'POST',
            headers: adapterHeaders,
            body: JSON.stringify({
              sourceId: SOURCE,
              conversationId: conv,
              turnKey: `t-${i}`,
              requestKey: `rk-${i}`,
              mode: 'tool',
              userText: `${pick(ZH, i)} ${pick(TECH, i)} 继续`,
              maxExtraTokens: 2000,
            }),
          }),
        );
      } catch {
        /* 忽略单次失败 */
      }
      i += 1;
      await new Promise((r) => setTimeout(r, 200));
    }
  })();

  const importStarted = performance.now();
  // 1) 批量导入事件
  let seq = 0;
  while (importedEvents < EVENTS) {
    const conv = `conv-${seq % CONVERSATIONS}`;
    const events = [];
    for (let i = 0; i < BATCH && importedEvents + events.length < EVENTS; i += 1) {
      const idx = importedEvents + events.length;
      const text = eventText(idx);
      const raw = Buffer.from(JSON.stringify({ text, idx }), 'utf8');
      events.push({
        v: 1,
        sourceId: SOURCE,
        conversationId: conv,
        eventKey: `e-${idx}`,
        kind: idx % 5 === 0 ? 'assistant_message' : 'user_message',
        actor: idx % 5 === 0 ? 'assistant' : 'human',
        phase: 'visible',
        nativeType: 'perf',
        rawEncoding: 'canonical_json',
        rawBase64: raw.toString('base64'),
        rawSha256: createHash('sha256').update(raw).digest('hex'),
        text,
        occurredAtMs: 1_700_000_000_000 + idx * 1000,
      });
    }
    const body = { v: 1, sourceId: SOURCE, conversationId: conv, batchId: randomUUID(), mode: 'backfill', events };
    const res = await timed('importBatch', () =>
      fetch(`${base}/v1/events`, { method: 'POST', headers: adapterHeaders, body: JSON.stringify(body) }),
    );
    if (!res.ok) throw new Error(`导入失败 HTTP ${res.status}：${await res.text()}`);
    importedEvents += events.length;
    seq += 1;
  }
  const importEventsMs = Number((performance.now() - importStarted).toFixed(1));

  // 2) 写入记忆（走产品写入路径 POST /v1/memory/update）
  const memStarted = performance.now();
  phase = 'export-for-evidence';
  // 来源证据必须是事件的精确子串（§4.2 quote 校验），因此直接取事件原文。
  const evidencePool = [];
  const exports = [];
  {
    const ex = await exportWithCheck(base, secrets.ownerToken, { sourceId: SOURCE });
    exports.push({ phase: 'evidence-pool', ...ex, text: undefined });
    const text = ex.text;
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue;
      const row = JSON.parse(line);
      if (typeof row.text !== 'string' || row.text.length === 0) continue;
      if (row.actor !== 'human') continue; // 记忆来源证据必须是人类发言
      evidencePool.push({ eventId: row.eventRef.eventId, text: row.text });
      if (evidencePool.length >= MEMORIES) break;
    }
  }
  if (evidencePool.length === 0) throw new Error('未能取到事件原文，无法构造记忆来源');
  phase = 'import-memories';
  while (importedMemories < MEMORIES) {
    const idx = importedMemories;
    const res = await fetch(`${base}/v1/memory/update`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        operationId: `perf-mem-${idx}`,
        sourceId: SOURCE,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: `perf_subject_${idx}`,
        kind: 'fact',
        text: `${pick(ZH, idx)} ${pick(TECH, idx)} 记忆条目 ${idx}`,
        evidenceRefs: [
          {
            eventId: evidencePool[idx % evidencePool.length].eventId,
            quote: evidencePool[idx % evidencePool.length].text.slice(0, 60),
            role: 'direct',
          },
        ],
        userAuthorized: true,
      }),
    });
    if (!res.ok) throw new Error(`记忆写入失败 HTTP ${res.status}：${await res.text()}`);
    importedMemories += 1;
  }
  const importMemoriesMs = Number((performance.now() - memStarted).toFixed(1));

  phase = 'steady';
  stopProbes = true;
  await Promise.all([probeLoop, recallProbe]);

  // 3) 稳态 recall 热路径与普通历史检索
  for (let i = 0; i < 200; i += 1) {
    const userText = `${pick(ZH, i)} ${pick(JA, i)} ${pick(TECH, i)}`;
    await timed(
      'recallSteady',
      () =>
        fetch(`${base}/v1/recall`, {
          method: 'POST',
          headers: adapterHeaders,
          body: JSON.stringify({
            sourceId: SOURCE,
            conversationId: `conv-${i % CONVERSATIONS}`,
            turnKey: `steady-t-${i}`,
            requestKey: `steady-rk-${i}`,
            mode: 'tool',
            userText,
            maxExtraTokens: 2000,
          }),
        }),
      { turnKey: `steady-t-${i}`, userText },
    );
  }
  for (let i = 0; i < 200; i += 1) {
    await timed('history', () =>
      fetch(`${base}/v1/history/search`, {
        method: 'POST',
        headers: adapterHeaders,
        body: JSON.stringify({ query: `${pick(ZH, i)} ${pick(TECH, i)}`, limit: 20 }),
      }),
      { index: i, query: `${pick(ZH, i)} ${pick(TECH, i)}`, limit: 20, requestType: 'POST /v1/history/search' },
    );
  }

  // ---- 资源专项：冷启动、压力轮次、压力后回落 ----
  const coldStart = { rssKb: coldStartSample.rssKb, resources: coldStartSample.resources };
  const rounds = [];
  for (let r = 1; r <= ROUNDS; r += 1) {
    phase = `stress-round-${r}`;
    const roundStartedMs = Date.now();
    const inHash = createHash('sha256');
    const outHash = createHash('sha256');
    let requests = 0;
    let responses = 0;
    let nonOk = 0;
    // 每轮分别保存 recall/history 端到端延迟，避免只用全局 P95 掩盖压力轮次尾部。
    const roundRecallLatencies = [];
    const roundHistoryLatencies = [];
    for (let i = 0; i < 100; i += 1) {
      const body = JSON.stringify({
        sourceId: SOURCE,
        conversationId: `c${i % CONVERSATIONS}`,
        turnKey: `rt-${r}-${i}`,
        requestKey: `rrk-${r}-${i}`,
        mode: 'tool',
        userText: `${pick(ZH, i)} ${pick(TECH, i)} 继续`,
        maxExtraTokens: 2000,
      });
      inHash.update(body);
      requests += 1;
      const recallStarted = performance.now();
      const res = await fetch(`${base}/v1/recall`, { method: 'POST', headers: adapterHeaders, body });
      const text = await res.text();
      roundRecallLatencies.push(performance.now() - recallStarted);
      outHash.update(text);
      responses += 1;
      if (!res.ok) nonOk += 1;
    }
    for (let i = 0; i < 100; i += 1) {
      const body = JSON.stringify({ query: `${pick(ZH, i)} ${pick(TECH, i)}`, limit: 20 });
      inHash.update(body);
      requests += 1;
      const historyStarted = performance.now();
      const res = await fetch(`${base}/v1/history/search`, { method: 'POST', headers: adapterHeaders, body });
      const text = await res.text();
      const historyMs = Number((performance.now() - historyStarted).toFixed(3));
      roundHistoryLatencies.push(historyMs);
      historySamples.push({ ms: historyMs, phase, index: i, detail: { round: r, query: `${pick(ZH, i)} ${pick(TECH, i)}`, limit: 20, requestType: 'POST /v1/history/search' } });
      if (historyMs > worst.history.ms) worst.history = { ms: historyMs, phase, bucket: 'history-round', index: i, detail: { round: r, query: `${pick(ZH, i)} ${pick(TECH, i)}`, limit: 20, requestType: 'POST /v1/history/search' } };
      outHash.update(text);
      responses += 1;
      if (!res.ok) nonOk += 1;
    }
    const ex = await exportWithCheck(base, secrets.ownerToken, { sourceId: SOURCE });
    exports.push({ phase: `stress-round-${r}`, ...ex, text: undefined });
    const after = await sampleResources(`stress-round-${r}-end`);
    const procState = readProcState(corePid);
    rounds.push({
      round: r,
      durationMs: Number((Date.now() - roundStartedMs).toFixed(1)),
      requests,
      responses,
      nonOkResponses: nonOk,
      inputSha256: inHash.digest('hex'),
      outputSha256: outHash.digest('hex'),
      recallLatency: stats(roundRecallLatencies),
      historyLatency: stats(roundHistoryLatencies),
      exportDurationMs: ex.durationMs,
      exportEvents: ex.events,
      importedEvents,
      eventLoss: importedEvents - (ex.events ?? 0),
      healthMaxMsDuringExport: ex.healthMaxMsDuringExport,
      processState: procState,
      rssKb: after.rssKb,
      heapUsedBytes: after.heapUsedBytes,
      heapTotalBytes: after.heapTotalBytes,
      externalBytes: after.externalBytes,
      arrayBuffersBytes: after.arrayBuffersBytes,
      sqlite: after.sqlite,
    });
  }
  phase = 'post-stress';
  const postStress = [];
  const stressEndMs = Date.now();
  for (const m of POST_MINUTES) {
    const target = stressEndMs + m * 60_000;
    while (Date.now() < target) await new Promise((r) => setTimeout(r, 5_000));
    const row = await sampleResources(`post-stress-${m}min`);
    postStress.push({ minutes: m, atMs: row.atMs, processState: readProcState(corePid), rssKb: row.rssKb, heapUsedBytes: row.heapUsedBytes, heapTotalBytes: row.heapTotalBytes, externalBytes: row.externalBytes, arrayBuffersBytes: row.arrayBuffersBytes });
  }

  // 4) 空闲 CPU / RSS / 体积
  const status = await fetchJsonWithTimeout(`${base}/v1/status`, adapterHeaders, 5000);
  const pid = status.data.pid ?? corePid;
  corePid = pid;
  const readProc = () => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8').split(' ');
      const utime = Number(stat[13]);
      const stime = Number(stat[14]);
      const statusTxt = readFileSync(`/proc/${pid}/status`, 'utf8');
      const rss = /VmRSS:\s+(\d+) kB/.exec(statusTxt);
      return { ticks: utime + stime, rssKb: rss ? Number(rss[1]) : null };
    } catch {
      return { ticks: null, rssKb: null };
    }
  };
  const before = readProc();
  const idleMs = 10_000;
  await new Promise((r) => setTimeout(r, idleMs));
  const after = readProc();
  const hz = 100;
  const idleCpuPct =
    before.ticks !== null && after.ticks !== null
      ? Number((((after.ticks - before.ticks) / hz / (idleMs / 1000)) * 100).toFixed(2))
      : null;

  const dbFile = join(DATA_ROOT, 'state', 'umcm.sqlite');
  const report = {
    spec: 'UMCM V2.0 R2.1 S5-M2.1 — 最终标准性能基准（100k 事件 / 10k 记忆 / 200 会话 / 三轮压力）',
    generatedAtIso: new Date().toISOString(),
    environment: {
      node: process.version,
      sqlite: process.versions.sqlite ?? 'unknown',
      platform: `${process.platform}/${process.arch}`,
      cpus: (await import('node:os')).cpus().length,
      cpuModel: (await import('node:os')).cpus()[0]?.model ?? 'unknown',
      totalMemBytes: (await import('node:os')).totalmem(),
      note: environmentNote(),
    },
    scale: { events: importedEvents, memories: importedMemories, conversations: CONVERSATIONS, batchSize: BATCH },
    import: { eventsMs: importEventsMs, memoriesMs: importMemoriesMs, batchLatency: stats(latencies.importBatch) },
    recallHotPath: stats(latencies.recall),
    recallSteady: stats(latencies.recallSteady),
    historySearch: stats(latencies.history),
    worstSamples: {
      note: '最慢样本及其发生阶段，用于区分产品路径与基准自身步骤造成的尾部',
      health: worst.health,
      recall: worst.recall,
      history: worst.history,
      historyTop10: [...historySamples].sort((a, b) => b.ms - a.ms).slice(0, 10),
    },
    eventLoopDuringImport: {
      method: '/health 往返延迟（服务端事件循环阻塞的观测代理）',
      ...stats(latencies.healthDuringImport),
    },
    exports: {
      note: '每次导出都校验 x-umcm-export-complete 与 x-umcm-export-count；缺失或条数不符即判定失败',
      count: exports.length,
      rows: exports,
      maxHealthMsDuringExport: exports.reduce((acc, x) => Math.max(acc, x.healthMaxMsDuringExport ?? 0), 0),
    },
    idle: { sampleMs: idleMs, cpuPercent: idleCpuPct, rssKb: after.rssKb },
    resources: {
      note: '外部采样只读 /proc/<pid>/status 与 smaps_rollup，不依赖 Core 响应 HTTP；内部 JS heap / external / arrayBuffers 与 SQLite 配置值来自 /v1/status.resources，取不到时记 internalError 而非 0',
      coldStartRssKb: coldStart.rssKb,
      coldStartDetail: coldStart.resources,
      phasePeakRssKb: Object.fromEntries(
        [...new Set(samples.map((x) => x.phase))].map((p) => [p, peakOf(samples.filter((x) => x.phase === p))]),
      ),
      rounds,
      postStress,
      sampleCount: samples.length,
      samples: samples.slice(-400),
    },
    storage: {
      dbBytes: existsSync(dbFile) ? statSync(dbFile).size : null,
      walBytes: existsSync(`${dbFile}-wal`) ? statSync(`${dbFile}-wal`).size : 0,
      blobBytes: status.data.storage.blobBytes,
      blobCount: status.data.storage.blobCount,
    },
    targets: {
      recallP95Ms: 250,
      hostTotalWaitMs: 800,
      historyP95Ms: 500,
      recallP95Met: stats(latencies.recall).p95Ms !== null && stats(latencies.recall).p95Ms <= 250,
      historyP95Met: stats(latencies.history).p95Ms !== null && stats(latencies.history).p95Ms <= 500,
      hostTotalWaitNote: '宿主总等待目标 800ms 需手机实机测量，本脚本不覆盖。',
    },
  };

  try {
    if (core.pid !== undefined) process.kill(-core.pid, 'SIGTERM');
  } catch {
    /* 进程组已退出 */
  }
  await new Promise((r) => setTimeout(r, 500));

  const text = JSON.stringify(report, null, 2);
  if (OUT !== null) writeFileSync(OUT, `${text}\n`);
  process.stdout.write(`${text}\n`);
  if (!KEEP) rmSync(DATA_ROOT, { recursive: true, force: true });
  else process.stderr.write(`数据根保留：${DATA_ROOT}\n`);
}

main().catch((err) => {
  process.stderr.write(`P01 失败：${err instanceof Error ? err.stack : String(err)}\n`);
  process.exit(1);
});
