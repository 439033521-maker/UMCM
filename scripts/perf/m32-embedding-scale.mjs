#!/usr/bin/env node
/**
 * S5-M3.2 阶段C V10：Embedding 派生索引资源实验。
 * 确定性伪随机向量（种子固定）只测工程资源，不证明语义质量：NOT_RUN_MODEL。
 * 规模 1/5/10 万 × 维度 384/768，每档独立子进程（--expose-gc）测：
 * 理论内存/RSS 增量/文件体积/加载/增量/删除/重建/冷启动/中断恢复/
 * 纯检索 P95/融合（RRF+准入评估）耗时。模型耗时以 mock 延迟单独报告，
 * 不计入纯检索 P95。
 *
 * 用法：node scripts/perf/m32-embedding-scale.mjs [--sizes 10000,50000,100000]
 *       [--dims 384,768] [--out report.json]
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

function pct(sorted, p) {
  if (sorted.length === 0) return null;
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))].toFixed(3));
}
const ms = (x) => Number(x.toFixed(3));

function deterministicVector(seed, dim) {
  let state = (seed * 2654435761) >>> 0;
  const v = new Float32Array(dim);
  let normSq = 0;
  for (let i = 0; i < dim; i += 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const x = state / 0xffffffff - 0.5;
    v[i] = x;
    normSq += x * x;
  }
  const norm = Math.sqrt(normSq) || 1;
  for (let i = 0; i < dim; i += 1) v[i] /= norm;
  return v;
}

async function runChild(size, dim) {
  const {
    EmbeddingService, LocalHashEmbeddingProvider, assessEmbeddingAdmission,
    loadEmbeddingIndex, saveEmbeddingIndex,
  } = require(resolve(ROOT, 'dist/src/core/embedding.js'));
  const { InMemoryVectorIndex } = require(resolve(ROOT, 'dist/src/core/semantic.js'));
  const { reciprocalRankFusion } = require(resolve(ROOT, 'dist/src/core/candidates.js'));
  const identity = {
    providerId: 'scale-test', modelId: 'deterministic', modelVersion: '1',
    dimension: dim, normalizationVersion: 'normalize-v1', remote: false, userConfigured: false,
  };
  const dir = mkdtempSync(join(tmpdir(), 'umcm-m32c-scale-'));
  try {
    global.gc?.();
    const rssBefore = process.memoryUsage().rss;
    const index = new InMemoryVectorIndex(identity);
    index.reserve(size);
    const buildStart = performance.now();
    for (let i = 0; i < size; i += 1) {
      index.upsert(`m-${i}`, 1, deterministicVector(i + 1, dim), `fp-${i}`);
    }
    const buildMs = performance.now() - buildStart;
    global.gc?.();
    const rssAfterBuild = process.memoryUsage().rss;
    const stats = index.stats();

    // 纯检索 P95（不含模型耗时）
    const queries = Array.from({ length: 200 }, (_, i) => deterministicVector(900000 + i, dim));
    const searchTimes = [];
    let lastHits = [];
    for (const q of queries) {
      const t0 = performance.now();
      lastHits = index.search(q, 50, 0);
      searchTimes.push(performance.now() - t0);
    }
    searchTimes.sort((a, b) => a - b);

    // 融合耗时：RRF 多路径 + embedding 准入评估（50 候选）
    const fusionStart = performance.now();
    for (let iter = 0; iter < 200; iter += 1) {
      const lists = ['lexical', 'semantic', 'embedding'].map((path) => ({
        path,
        capped: 0,
        rows: lastHits.map((h) => ({ id: h.memoryId, raw: h.score })),
      }));
      reciprocalRankFusion(lists, 60);
      const distribution = lastHits.map((h) => h.score);
      for (const h of lastHits) {
        assessEmbeddingAdmission({
          score: h.score, distribution, gapToNext: 0.01, lexicalOverlap: 0,
          facetScore: 0.6, facetHardMismatch: false, entityHit: true,
          attributeHit: false, relationHit: false, temporalMatch: null,
          otherPathSupport: true, intent: 'explicit_query',
        });
      }
    }
    const fusionMsPerQuery = (performance.now() - fusionStart) / 200;

    // 持久化体积 + 冷启动加载
    const path = join(dir, 'index.emb');
    const saveStart = performance.now();
    const { bytes } = saveEmbeddingIndex(index, path);
    const saveMs = performance.now() - saveStart;
    const fileBytes = statSync(path).size;
    const loadStart = performance.now();
    const loaded = loadEmbeddingIndex(path, { dimension: dim });
    const loadMs = performance.now() - loadStart;
    const coldStart = performance.now();
    const coldHits = loaded.index.search(queries[0], 50, 0);
    const coldFirstSearchMs = performance.now() - coldStart;

    // 增量更新 100 条 + 删除 100 条（不全库重算）
    const incStart = performance.now();
    for (let i = 0; i < 100; i += 1) {
      loaded.index.upsert(`m-${i}`, 2, deterministicVector(500000 + i, dim), `fp2-${i}`);
    }
    const incremental100Ms = performance.now() - incStart;
    const delStart = performance.now();
    for (let i = 100; i < 200; i += 1) loaded.index.remove(`m-${i}`);
    const delete100Ms = performance.now() - delStart;

    // 中断恢复：已落盘索引 + 队列快照 → 新服务恢复后对账只补缺失
    const service = new EmbeddingService({
      provider: new LocalHashEmbeddingProvider({ dimension: dim }),
      sleep: async () => {},
    });
    const recoverStart = performance.now();
    const recovered = service.loadPersisted(path);
    const queueSnapshot = JSON.stringify({
      version: 1,
      items: [{ memoryId: 'm-new', revision: 1, text: '中断恢复待索引事实', contentFingerprint: 'fp-new' }],
    });
    const imported = service.importQueue(queueSnapshot);
    const recoverMs = performance.now() - recoverStart;

    // 重建（全量重建仅作对照；生产增量不走此路）
    const rebuildStart = performance.now();
    const rebuilt = new InMemoryVectorIndex(identity);
    rebuilt.reserve(size);
    for (let i = 0; i < size; i += 1) {
      rebuilt.upsert(`m-${i}`, 1, deterministicVector(i + 1, dim), `fp-${i}`);
    }
    const rebuildMs = performance.now() - rebuildStart;

    // 模型耗时 mock 延迟（单独报告，不计入纯检索）
    const mockService = new EmbeddingService({
      provider: {
        identity: { ...identity, providerId: 'mock-delay' },
        maxBatch: 64,
        embed: async (texts) => {
          await new Promise((r) => setTimeout(r, 20));
          return texts.map(() => Array.from(deterministicVector(1, dim)));
        },
      },
      sleep: async () => {},
    });
    const mockStart = performance.now();
    await mockService.embedTexts(['查询文本'], 'query');
    const mockModelLatencyMs = performance.now() - mockStart;

    console.log(JSON.stringify({
      size, dim,
      theoreticalBytes: stats.theoreticalBytes,
      bufferBytes: stats.bufferBytes,
      estimatedBytes: stats.estimatedBytes,
      rssDeltaBytes: rssAfterBuild - rssBefore,
      fileBytes, savedBytes: bytes,
      buildMs: ms(buildMs),
      searchP50Ms: pct(searchTimes, 50),
      searchP95Ms: pct(searchTimes, 95),
      fusionMsPerQuery: ms(fusionMsPerQuery),
      saveMs: ms(saveMs), loadMs: ms(loadMs),
      coldFirstSearchMs: ms(coldFirstSearchMs),
      coldHits: coldHits.length,
      incremental100Ms: ms(incremental100Ms),
      delete100Ms: ms(delete100Ms),
      recoverMs: ms(recoverMs),
      recoveredEntries: recovered.entries,
      queueImported: imported.imported,
      rebuildMs: ms(rebuildMs),
      mockModelLatencyMs: ms(mockModelLatencyMs),
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (args.includes('--child')) {
  await runChild(Number(arg('size', '10000')), Number(arg('dim', '384')));
} else {
  const sizes = arg('sizes', '10000,50000,100000').split(',').map(Number);
  const dims = arg('dims', '384,768').split(',').map(Number);
  const rows = [];
  for (const dim of dims) {
    for (const size of sizes) {
      const child = spawnSync(process.execPath,
        ['--expose-gc', fileURLToPath(import.meta.url), '--child', '--size', String(size), '--dim', String(dim)],
        { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
      if (child.status !== 0) {
        console.error(child.stderr);
        process.exit(child.status ?? 1);
      }
      rows.push(JSON.parse(child.stdout.trim().split('\n').at(-1)));
    }
  }
  const report = {
    status: 'ENGINEERING_RESOURCE_ONLY',
    modelQuality: 'NOT_RUN_MODEL',
    note: 'deterministic vectors; mock model latency reported separately, excluded from pure search P95',
    rows,
  };
  const out = arg('out', null);
  if (out) writeFileSync(out, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}
