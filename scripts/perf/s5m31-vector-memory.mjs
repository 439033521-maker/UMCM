#!/usr/bin/env node
/**
 * S5-M3.1 V02：向量索引连续缓冲内存/工程性能基准。
 *
 * 固定伪随机向量（种子固定）只测工程性能，不证明真实语义质量：NOT_RUN_MODEL。
 * 每档规模在独立子进程中运行（--expose-gc），RSS/arrayBuffers 增量互不污染；
 * 向量预生成后测基线，增量只含索引本身。维度默认 384（与 M3 规模实验一致）。
 *
 * 用法：node scripts/perf/s5m31-vector-memory.mjs
 *        [--sizes 10000,50000,100000] [--dim 384] [--out report.json]
 */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const DIM = Number(arg('dim', '384'));

function pct(sorted, p) {
  if (sorted.length === 0) return null;
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(3));
}

/** 确定性伪随机单位向量批量生成（单块缓冲，逐条以 subarray 视图写入索引）。 */
function generateVectors(size, dim) {
  const buffer = new Float32Array(size * dim);
  let state = 0x9e3779b9;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff - 0.5;
  };
  for (let i = 0; i < size; i += 1) {
    let normSq = 0;
    for (let j = 0; j < dim; j += 1) {
      const value = next();
      buffer[i * dim + j] = value;
      normSq += value * value;
    }
    const norm = Math.sqrt(normSq) || 1;
    for (let j = 0; j < dim; j += 1) buffer[i * dim + j] /= norm;
  }
  return buffer;
}

function runSize(size) {
  const { InMemoryVectorIndex } = require(join(ROOT, 'dist/src/core/semantic.js'));
  const identity = {
    providerId: 'fixed-test', modelId: 'fixed-test', modelVersion: '1',
    dimension: DIM, normalizationVersion: 'normalize-v1', remote: false, userConfigured: false,
  };
  const vectors = generateVectors(size, DIM);
  const queries = generateVectors(64, DIM);
  globalThis.gc?.();
  const before = process.memoryUsage();
  const index = new InMemoryVectorIndex(identity);
  index.reserve(size);
  const buildStart = performance.now();
  for (let i = 0; i < size; i += 1) {
    index.upsert(`m-${i}`, 1, vectors.subarray(i * DIM, (i + 1) * DIM));
  }
  const buildMs = performance.now() - buildStart;
  globalThis.gc?.();
  const afterBuild = process.memoryUsage();
  const stats = index.stats();

  // 查询延迟：64 条固定查询向量轮转，top-10，minScore=0 保证全量扫描计分。
  for (let w = 0; w < 5; w += 1) index.search(queries.subarray(0, DIM), 10, 0);
  const latencies = [];
  for (let round = 0; round < 64; round += 1) {
    const q = queries.subarray((round % 64) * DIM, ((round % 64) + 1) * DIM);
    const start = performance.now();
    index.search(q, 10, 0);
    latencies.push(performance.now() - start);
  }
  latencies.sort((a, b) => a - b);

  // 更新（已有 id 覆盖）与删除+重插各 1000 次。
  const updateStart = performance.now();
  for (let i = 0; i < 1000; i += 1) {
    index.upsert(`m-${i}`, 2, vectors.subarray(((i + 5000) % size) * DIM, (((i + 5000) % size) + 1) * DIM));
  }
  const updateMs = performance.now() - updateStart;
  const deleteStart = performance.now();
  for (let i = 0; i < 1000; i += 1) index.remove(`m-${1000 + i}`);
  const deleteMs = performance.now() - deleteStart;
  const reinsertStart = performance.now();
  for (let i = 0; i < 1000; i += 1) {
    index.upsert(`m-${1000 + i}`, 1, vectors.subarray((1000 + i) * DIM, (1001 + i) * DIM));
  }
  const reinsertMs = performance.now() - reinsertStart;

  // 无 reserve 的几何扩容容量余量对照（只报容量，不重复构建大索引测 RSS）。
  const grown = new InMemoryVectorIndex(identity);
  const probe = new Float32Array(DIM).fill(0.01);
  for (let i = 0; i < size; i += 1) grown.upsert(`g-${i}`, 1, probe);

  return {
    size,
    dimension: DIM,
    theoreticalMiB: Number((stats.theoreticalBytes / 1048576).toFixed(2)),
    bufferMiB: Number((stats.bufferBytes / 1048576).toFixed(2)),
    estimatedMiB: Number((stats.estimatedBytes / 1048576).toFixed(2)),
    rssDeltaMiB: Number(((afterBuild.rss - before.rss) / 1048576).toFixed(2)),
    arrayBuffersDeltaMiB: Number(((afterBuild.arrayBuffers - before.arrayBuffers) / 1048576).toFixed(2)),
    heapUsedDeltaMiB: Number(((afterBuild.heapUsed - before.heapUsed) / 1048576).toFixed(2)),
    capacityWithReserve: stats.capacity,
    capacityGeometricGrowth: grown.capacity,
    buildMs: Number(buildMs.toFixed(1)),
    queryP50Ms: pct(latencies, 50),
    queryP95Ms: pct(latencies, 95),
    queryP99Ms: pct(latencies, 99),
    update1000Ms: Number(updateMs.toFixed(2)),
    delete1000Ms: Number(deleteMs.toFixed(2)),
    reinsert1000Ms: Number(reinsertMs.toFixed(2)),
    modelQuality: 'NOT_RUN_MODEL',
  };
}

if (args.includes('--child')) {
  const size = Number(arg('size', '10000'));
  console.log(JSON.stringify(runSize(size)));
} else {
  const sizes = arg('sizes', '10000,50000,100000').split(',').map(Number);
  const results = [];
  for (const size of sizes) {
    const child = spawnSync(
      process.execPath,
      ['--expose-gc', fileURLToPath(import.meta.url), '--child', '--size', String(size), '--dim', String(DIM)],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
    );
    if (child.status !== 0) {
      console.error(child.stderr);
      process.exitCode = 1;
      break;
    }
    const row = JSON.parse(child.stdout.trim().split('\n').pop());
    results.push(row);
    console.log(JSON.stringify(row));
  }
  const out = arg('out', null);
  if (out) {
    writeFileSync(out, `${JSON.stringify({
      generatedAt: new Date().toISOString(),
      node: process.version,
      dimension: DIM,
      modelQuality: 'NOT_RUN_MODEL',
      results,
    }, null, 2)}\n`);
  }
}
