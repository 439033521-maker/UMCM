#!/usr/bin/env node
/**
 * S5-M3 A05 语义规模工程实验：固定测试向量（FixedVectorProvider）测索引体积/耗时/查询延迟。
 * 真实语义质量 NOT_RUN_MODEL：固定向量只证明工程性能与契约，不证明语义理解。
 * 用法：node scripts/perf/s5m3-semantic-scale.mjs [--sizes 10000,50000,100000] [--out report.json]
 */
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const { FixedVectorProvider, InMemoryVectorIndex } = require(join(ROOT, 'dist/src/core/semantic.js'));

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};
const SIZES = arg('sizes', '10000,50000,100000').split(',').map(Number);
const OUT = arg('out', null);
const identity = {
  providerId: 'fixed-test', modelId: 'fixed-test', modelVersion: '1',
  dimension: 384, normalizationVersion: 'normalize-v1', remote: false, userConfigured: false,
};
const TOPICS = ['手机', '电脑', '咖啡', '城市', '数据库', '旅行', '音乐', '电影', '运动', '预算'];

function pct(sorted, p) {
  if (sorted.length === 0) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
}

async function runSize(size) {
  const provider = new FixedVectorProvider(identity);
  const index = new InMemoryVectorIndex(identity);
  const texts = Array.from({ length: size }, (_, i) => `用户${TOPICS[i % TOPICS.length]}记录编号${i} 偏好与安排`);
  const rssBefore = process.memoryUsage().rss;
  const buildStart = performance.now();
  const batch = 1000;
  for (let i = 0; i < size; i += batch) {
    const vectors = await provider.embed(texts.slice(i, i + batch), { timeoutMs: 60000, kind: 'memory' });
    vectors.forEach((v, j) => index.upsert(`m-${i + j}`, 1, v));
  }
  const buildMs = performance.now() - buildStart;
  const rssAfterBuild = process.memoryUsage().rss;
  const queries = TOPICS.map((t) => `我的${t}是什么`);
  const latencies = [];
  for (let round = 0; round < 5; round += 1) {
    for (const q of queries) {
      const [qv] = await provider.embed([q], { timeoutMs: 60000, kind: 'query' });
      const start = performance.now();
      index.search(qv, 10);
      latencies.push(performance.now() - start);
    }
  }
  latencies.sort((a, b) => a - b);
  // 增量更新与删除
  const incStart = performance.now();
  const [inc] = await provider.embed(['用户手机记录更新'], { timeoutMs: 60000, kind: 'memory' });
  index.upsert('m-0', 2, inc);
  index.remove('m-1');
  const incrementalMs = performance.now() - incStart;
  // 重建（派生索引可删可重建）
  const rebuildStart = performance.now();
  const rebuilt = new InMemoryVectorIndex(identity);
  rebuilt.rebuild(index.entries());
  const rebuildMs = performance.now() - rebuildStart;
  return {
    size,
    dimension: identity.dimension,
    buildMs: Number(buildMs.toFixed(1)),
    estimatedBytes: index.estimatedBytes(),
    estimatedMiB: Number((index.estimatedBytes() / 1048576).toFixed(2)),
    rssDeltaMiB: Number(((rssAfterBuild - rssBefore) / 1048576).toFixed(2)),
    queryP50Ms: Number(pct(latencies, 50).toFixed(3)),
    queryP95Ms: Number(pct(latencies, 95).toFixed(3)),
    queryP99Ms: Number(pct(latencies, 99).toFixed(3)),
    incrementalMs: Number(incrementalMs.toFixed(3)),
    rebuildMs: Number(rebuildMs.toFixed(1)),
    modelQuality: 'NOT_RUN_MODEL',
  };
}

const results = [];
for (const size of SIZES) {
  // eslint-disable-next-line no-await-in-loop
  results.push(await runSize(size));
  console.log(JSON.stringify(results[results.length - 1]));
}
const report = { generatedAt: new Date().toISOString(), node: process.version, identity, results };
if (OUT) writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
