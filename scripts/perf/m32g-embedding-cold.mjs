#!/usr/bin/env node
/**
 * S5-M3.2 G04：向量资源复核补充——新进程冷启动加载 + 持久化恢复计时。
 * 规模/内存/检索数字引用 evidence/m32c-scale.json（阶段C），此处不重复大跑；
 * 只补同进程测量覆盖不到的「新进程 require + loadPersisted + 首查」与
 * 「索引文件损坏后恢复（loadPersisted 失败分类 + 队列导入）」计时。
 * 确定性向量只测工程资源，语义质量 NOT_RUN_MODEL。
 * 用法：node scripts/perf/m32g-embedding-cold.mjs [--sizes 10000,50000] [--dim 384] [--out report.json]
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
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
const ms = (x) => Number(x.toFixed(2));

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

// 子进程：冷启动加载既有索引文件并首查；--corrupt 时先截断文件测恢复路径。
if (args.includes('--child')) {
  const processStart = performance.now();
  const path = arg('path', '');
  const dim = Number(arg('dim', '384'));
  const requireStart = performance.now();
  const { EmbeddingService, LocalHashEmbeddingProvider, loadEmbeddingIndex } =
    require(join(ROOT, 'dist/src/core/embedding.js'));
  const requireMs = performance.now() - requireStart;
  const loadStart = performance.now();
  let loaded = null;
  let loadError = null;
  try {
    loaded = loadEmbeddingIndex(path, { dimension: dim });
  } catch (err) {
    loadError = String(err?.message ?? err).slice(0, 200);
  }
  const loadMs = performance.now() - loadStart;
  let firstSearchMs = null;
  let hits = null;
  let recoverMs = null;
  let recovered = null;
  if (loaded !== null && loaded.index !== null) {
    const searchStart = performance.now();
    hits = loaded.index.search(deterministicVector(900001, dim), 50, 0).length;
    firstSearchMs = performance.now() - searchStart;
  } else {
    // 恢复路径：新服务 loadPersisted（应分类失败不崩）+ 队列快照导入待重建。
    const recoverStart = performance.now();
    const service = new EmbeddingService({
      provider: new LocalHashEmbeddingProvider({ dimension: dim }),
      sleep: async () => {},
    });
    try {
      recovered = service.loadPersisted(path);
    } catch (err) {
      recovered = { error: String(err?.message ?? err).slice(0, 200) };
    }
    const imported = service.importQueue(JSON.stringify({
      version: 1,
      items: [{ memoryId: 'm-recover', revision: 1, text: '恢复待索引事实', contentFingerprint: 'fp-recover' }],
    }));
    recoverMs = performance.now() - recoverStart;
    recovered = { loadPersisted: recovered, queueImported: imported };
  }
  console.log(JSON.stringify({
    processToResultMs: ms(performance.now() - processStart),
    requireMs: ms(requireMs), loadMs: ms(loadMs), loadError,
    loadStatus: loaded?.status ?? null, loadNote: loaded?.note ?? null, entries: loaded?.entries ?? null,
    firstSearchMs: firstSearchMs === null ? null : ms(firstSearchMs), hits,
    recoverMs: recoverMs === null ? null : ms(recoverMs), recovered,
    rssBytes: process.memoryUsage().rss,
  }));
  process.exit(0);
}

const SIZES = arg('sizes', '10000,50000').split(',').map(Number);
const DIM = Number(arg('dim', '384'));
const OUT = arg('out', null);
const { InMemoryVectorIndex } = require(join(ROOT, 'dist/src/core/semantic.js'));
const { saveEmbeddingIndex } = require(join(ROOT, 'dist/src/core/embedding.js'));
const identity = {
  providerId: 'scale-test', modelId: 'deterministic', modelVersion: '1',
  dimension: DIM, normalizationVersion: 'normalize-v1', remote: false, userConfigured: false,
};
const results = [];
for (const size of SIZES) {
  const dir = mkdtempSync(join(tmpdir(), 'umcm-m32g-emb-'));
  try {
    const index = new InMemoryVectorIndex(identity);
    index.reserve(size);
    for (let i = 0; i < size; i += 1) index.upsert(`m-${i}`, 1, deterministicVector(i + 1, DIM), `fp-${i}`);
    const path = join(dir, 'index.emb');
    const saveStart = performance.now();
    saveEmbeddingIndex(index, path);
    const saveMs = performance.now() - saveStart;
    const fileBytes = statSync(path).size;
    const runChild = (extra = []) => {
      const child = spawnSync(process.execPath,
        [fileURLToPath(import.meta.url), '--child', '--path', path, '--dim', String(DIM), ...extra],
        { encoding: 'utf8', env: process.env });
      if (child.status !== 0) throw new Error(`child failed: ${child.stderr}`);
      return JSON.parse(child.stdout.trim().split('\n').at(-1));
    };
    const cold1 = runChild();
    const cold2 = runChild();
    // 损坏恢复：截断尾部 1KiB 后新进程加载
    const buf = readFileSync(path);
    writeFileSync(path, buf.subarray(0, Math.max(0, buf.length - 1024)));
    const corrupt = runChild();
    const row = {
      size, dim: DIM, fileBytes, saveMs: ms(saveMs),
      coldProcess1: cold1, coldProcess2: cold2, corruptRecovery: corrupt,
      reference: 'evidence/m32c-scale.json 同规模行（build/search/save/load/recover 同进程数字）',
      modelQuality: 'NOT_RUN_MODEL',
    };
    results.push(row);
    console.log(JSON.stringify(row));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const report = { generatedAt: new Date().toISOString(), node: process.version, results };
if (OUT) writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
