// S5-M3.2 阶段C：可选 Embedding 生产闭环专项。
// 本地确定性哈希 Provider + 本地 HTTP mock 仅验工程链路与请求契约，
// 不证明语义质量（NOT_RUN_MODEL）；不调用外部服务、不消耗额度、不上传记忆。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { retrieveCandidates } from '../../src/core/candidates';
import { conversationScopeId } from '../../src/core/identity';
import {
  EmbeddingError, EmbeddingService, LocalHashEmbeddingProvider,
  OpenAiCompatibleEmbeddingProvider, assessEmbeddingAdmission,
  calibrateEmbeddingThresholds, canonicalMemoryText, contentFingerprint,
  loadEmbeddingIndex, makeEmbeddingSuppressionCheck, resolveEmbeddingConfig,
  saveEmbeddingIndex,
} from '../../src/core/embedding';
import { InMemoryVectorIndex, type EmbeddingProvider } from '../../src/core/semantic';

const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const SRC = 'm32c-src';
const CONV = 'conv-m32c';

function tempDir(): string { return mkdtempSync(join(tmpdir(), 'umcm-m32c-')); }

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-m32c-'));
  c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try { fn(c); } finally { c.close(); removeRoot(c.root); }
}

async function withCoreAsync(fn: (c: Core) => Promise<void>): Promise<void> {
  const c = openCore(tempRoot('umcm-m32c-'));
  c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try { await fn(c); } finally { c.close(); removeRoot(c.root); }
}

function addFact(c: Core, key: string, text: string, keywords: string[] = []): string {
  const receipt = ingestBatch(c.db, c.store, parseBatch(batch(SRC, `conv-${key}`, [
    envelope(SRC, `conv-${key}`, { eventKey: `ev-${key}`, text, actor: 'human', occurredAtMs: NOW - 86400000 }),
  ])));
  const eventId = receipt.committed[0]!.eventId;
  return applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
    operationId: `op-${key}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey: key, kind: 'fact', text, keywords, userAuthorized: true,
    evidenceRefs: [{ eventId, quote: text, role: 'direct' }],
  }), { owner: true, nowMs: NOW - 86400000 }).memoryId!;
}

const hashService = (dimension = 64): EmbeddingService =>
  new EmbeddingService({ provider: new LocalHashEmbeddingProvider({ dimension }), sleep: async () => {} });

/* ---------------- V01 配置与默认关闭 ---------------- */

test('M3.2-C V01 默认关闭零调用零常驻；未配置/非法配置分类', async () => {
  let fetchCalls = 0;
  const off = new EmbeddingService({
    fetchImpl: async () => { fetchCalls += 1; throw new Error('must not be called'); },
  });
  assert.equal(off.enabled, false);
  assert.equal(off.status().configStatus, 'off');
  const prep = await off.prepareQueryCandidates('我住在哪里', 10);
  assert.equal(prep.status, 'off');
  assert.deepEqual(prep.hits, []);
  await assert.rejects(off.embedTexts(['x'], 'query'),
    (e: unknown) => e instanceof EmbeddingError && e.category === 'disabled');
  assert.equal(fetchCalls, 0, '默认关闭不得有任何网络调用');

  const notConfigured = new EmbeddingService({ config: { enabled: true } });
  assert.equal(notConfigured.status().configStatus, 'not_configured');
  assert.equal((await notConfigured.prepareQueryCandidates('q', 5)).status, 'not_configured');

  const invalid = resolveEmbeddingConfig({ enabled: true, baseUrl: 'ftp://x', model: 'm', dimension: 4 });
  assert.equal(invalid.status, 'invalid');
  assert.ok(invalid.issues.length >= 2);

  // 显式 enabled=false 即使注入 Provider 也零调用。
  let embedCalls = 0;
  const spy: EmbeddingProvider = {
    identity: new LocalHashEmbeddingProvider().identity, maxBatch: 8,
    embed: async () => { embedCalls += 1; return []; },
  };
  const disabledWithProvider = new EmbeddingService({ config: { enabled: false }, provider: spy });
  assert.equal(disabledWithProvider.enabled, false);
  await disabledWithProvider.prepareQueryCandidates('q', 5);
  assert.equal(embedCalls, 0);
});

test('M3.2-C V01 apiKey 引用不落诊断；env 引用调用时解析', async () => {
  const seen: Record<string, string>[] = [];
  const cfg = resolveEmbeddingConfig({
    enabled: true, baseUrl: 'http://127.0.0.1:9/v1', model: 'emb-1',
    apiKeyRef: 'env:UMCM_TEST_EMB_KEY', dimension: 8,
  });
  const provider = new OpenAiCompatibleEmbeddingProvider(cfg, {
    env: { UMCM_TEST_EMB_KEY: 'test-secret-value' },
    fetchImpl: async (_url, init) => {
      seen.push(init.headers);
      return { status: 200, text: async () => JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0, 0, 0, 0, 0, 0] }] }) };
    },
  });
  await provider.embed(['hello'], { timeoutMs: 1000, kind: 'query' });
  assert.equal(seen[0]?.authorization, 'Bearer test-secret-value');
  const service = new EmbeddingService({ config: { enabled: true, baseUrl: 'http://127.0.0.1:9/v1', model: 'emb-1', apiKeyRef: 'env:UMCM_TEST_EMB_KEY' } });
  assert.ok(!JSON.stringify(service.status()).includes('test-secret-value'));
  assert.ok(!JSON.stringify(service.stats()).includes('test-secret-value'));
});

/* ---------------- V01/V07 HTTP mock 请求契约与错误分类 ---------------- */

type MockHandler = (body: { model: string; input: string[]; dimensions?: number }) =>
  { status: number; payload: string; delayMs?: number };

async function withMockServer(
  handler: MockHandler,
  fn: (baseUrl: string, requests: { url: string; auth: string | undefined; body: unknown }[]) => Promise<void>,
): Promise<void> {
  const requests: { url: string; auth: string | undefined; body: unknown }[] = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = JSON.parse(raw) as { model: string; input: string[]; dimensions?: number };
      requests.push({ url: req.url ?? '', auth: req.headers.authorization, body });
      const out = handler(body);
      const send = (): void => {
        res.writeHead(out.status, { 'content-type': 'application/json' });
        res.end(out.payload);
      };
      if (out.delayMs !== undefined) setTimeout(send, out.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const mockVector = (text: string, dim = 8): number[] => {
  const v = new Array<number>(dim).fill(0);
  v[text.length % dim] = 1;
  return v;
};

test('M3.2-C V01 本地 HTTP mock 验真实请求契约（端点/模型/维度/index 重排/probe）', async () => {
  await withMockServer((body) => ({
    status: 200,
    payload: JSON.stringify({
      model: body.model,
      // 故意逆序返回，Provider 必须按 index 重排。
      data: body.input.map((text, index) => ({ index, embedding: mockVector(text) })).reverse(),
      usage: { prompt_tokens: 3 },
    }),
  }), async (baseUrl, requests) => {
    const cfg = resolveEmbeddingConfig({
      enabled: true, baseUrl, model: 'mock-emb', dimension: 8,
      apiKeyRef: 'env:K', queryPrefix: 'query: ', maxBatch: 16,
    });
    const provider = new OpenAiCompatibleEmbeddingProvider(cfg, { env: { K: 'k1' } });
    const vectors = await provider.embed(['aa', 'bbbb'], { timeoutMs: 2000, kind: 'query' });
    assert.equal(requests[0]?.url, '/v1/embeddings');
    assert.equal(requests[0]?.auth, 'Bearer k1');
    const body = requests[0]?.body as { model: string; input: string[]; dimensions?: number };
    assert.equal(body.model, 'mock-emb');
    assert.deepEqual(body.input, ['query: aa', 'query: bbbb']);
    assert.equal(body.dimensions, 8);
    assert.deepEqual(vectors[0], mockVector('query: aa'));
    assert.deepEqual(vectors[1], mockVector('query: bbbb'));
    const probe = await provider.probe(2000);
    assert.equal(probe.ok, true);
    assert.equal(probe.dimension, 8);
  });
  // 默认关闭 probe 零调用。
  const offProvider = new OpenAiCompatibleEmbeddingProvider(resolveEmbeddingConfig(undefined));
  const probe = await offProvider.probe();
  assert.equal(probe.ok, false);
  assert.equal(probe.category, 'disabled');
});

test('M3.2-C V07 HTTP 错误分类矩阵（auth/限流/5xx/不支持/坏格式/部分/维度/NaN/零向量/超时/断网/取消）', async () => {
  const cases: { name: string; handler: MockHandler; category: string; retryable?: boolean }[] = [
    { name: 'auth', handler: () => ({ status: 401, payload: '{}' }), category: 'auth', retryable: false },
    { name: 'rate', handler: () => ({ status: 429, payload: '{}' }), category: 'rate_limited', retryable: true },
    { name: '5xx', handler: () => ({ status: 503, payload: '{}' }), category: 'http', retryable: true },
    { name: 'unsupported', handler: () => ({ status: 404, payload: '{}' }), category: 'unsupported', retryable: false },
    { name: 'badjson', handler: () => ({ status: 200, payload: 'not-json' }), category: 'bad_response' },
    { name: 'nodata', handler: () => ({ status: 200, payload: '{"result":[]}' }), category: 'bad_response' },
    { name: 'partial', handler: () => ({ status: 200, payload: JSON.stringify({ data: [{ index: 0, embedding: mockVector('a') }] }) }), category: 'partial' },
    { name: 'dim', handler: (b) => ({ status: 200, payload: JSON.stringify({ data: b.input.map((_, index) => ({ index, embedding: [1, 0, 0] })) }) }), category: 'dimension_mismatch' },
    { name: 'inf', handler: (b) => ({ status: 200, payload: `{"data":[${b.input.map((_, index) => `{"index":${index},"embedding":[1e999,0,0,0,0,0,0,0]}`).join(',')}]}` }), category: 'invalid_vector' },
    { name: 'zero', handler: (b) => ({ status: 200, payload: JSON.stringify({ data: b.input.map((_, index) => ({ index, embedding: new Array(8).fill(0) })) }) }), category: 'invalid_vector' },
  ];
  for (const c of cases) {
    await withMockServer(c.handler, async (baseUrl) => {
      const provider = new OpenAiCompatibleEmbeddingProvider(resolveEmbeddingConfig({
        enabled: true, baseUrl, model: 'mock-emb', dimension: 8,
      }));
      await assert.rejects(provider.embed(['aa', 'bb'], { timeoutMs: 2000, kind: 'memory' }),
        (e: unknown) => e instanceof EmbeddingError && e.category === c.category
          && (c.retryable === undefined || e.retryable === c.retryable), c.name);
    });
  }
  // 超时
  await withMockServer(() => ({ status: 200, payload: '{"data":[]}', delayMs: 400 }), async (baseUrl) => {
    const provider = new OpenAiCompatibleEmbeddingProvider(resolveEmbeddingConfig({
      enabled: true, baseUrl, model: 'mock-emb', dimension: 8,
    }));
    await assert.rejects(provider.embed(['aa'], { timeoutMs: 50, kind: 'query' }),
      (e: unknown) => e instanceof EmbeddingError && e.category === 'timeout' && e.retryable);
  });
  // 断网（无监听端口）
  const dead = new OpenAiCompatibleEmbeddingProvider(resolveEmbeddingConfig({
    enabled: true, baseUrl: 'http://127.0.0.1:1/v1', model: 'mock-emb', dimension: 8,
  }));
  await assert.rejects(dead.embed(['aa'], { timeoutMs: 2000, kind: 'query' }),
    (e: unknown) => e instanceof EmbeddingError && e.category === 'network');
  // 调用方取消
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(dead.embed(['aa'], { timeoutMs: 2000, kind: 'query', signal: controller.signal }),
    (e: unknown) => e instanceof EmbeddingError && e.category === 'cancelled');
});

/* ---------------- V02/V03/V05 服务闭环 ---------------- */

test('M3.2-C V02/V03 索引→预计算版本级命中；缓存与可观察性', async () => {
  const service = hashService();
  const items = [
    { memoryId: 'm-phone', revision: 3, text: 'phone\n主力机\n用户主力手机为 iQOO 15' },
    { memoryId: 'm-city', revision: 1, text: 'city\n用户现居杭州' },
    { memoryId: 'm-cat', revision: 2, text: 'pet\n用户养了一只猫' },
  ];
  const enq = service.enqueue(items);
  assert.equal(enq.enqueued, 3);
  assert.equal(service.enqueue(items).deduped, 3, '同版本同指纹去重');
  const report = await service.processQueue();
  assert.equal(report.processed, 3);
  assert.equal(report.remaining, 0);
  const prep = await service.prepareQueryCandidates('用户主力手机是什么型号', 3);
  assert.equal(prep.status, 'ready');
  assert.ok(prep.hits.length > 0);
  const top = prep.hits[0]!;
  for (const hit of prep.hits) {
    assert.equal(typeof hit.revision, 'number');
    assert.equal(hit.providerId, 'local-hash-test');
    assert.equal(hit.modelId, 'local-hash-ngram');
    assert.equal(hit.indexVersion, 'm32-embedding-index-v1');
    assert.equal(hit.normalizationVersion, 'normalize-v1');
    assert.equal(hit.dimension, 64);
    assert.equal(typeof hit.contentFingerprint, 'string');
  }
  const phoneHit = prep.hits.find((h) => h.memoryId === 'm-phone');
  assert.equal(phoneHit?.revision, 3);
  assert.equal(phoneHit?.contentFingerprint, contentFingerprint(items[0]!.text));
  void top;
  const callsBefore = service.stats().providerCalls;
  await service.prepareQueryCandidates('用户主力手机是什么型号', 3);
  assert.equal(service.stats().providerCalls, callsBefore, '重复查询命中文本向量缓存零调用');
  assert.ok(service.stats().cacheHits >= 1);
  assert.ok(service.stats().queryCalls >= 1);
  assert.ok(service.stats().latencyMs.calls >= 1);
});

test('M3.2-C V05 陈旧/删除丢弃、增量对账零重算、积压观察', async () => {
  const service = hashService();
  service.enqueue([
    { memoryId: 'a', revision: 1, text: '用户现居杭州' },
    { memoryId: 'b', revision: 1, text: '用户养了一只猫' },
    { memoryId: 'c', revision: 1, text: '用户喜欢咖啡' },
  ]);
  assert.equal(service.stats().queueDepth, 3, '积压可观察');
  const report = await service.processQueue({
    currentStateOf: (id) => (id === 'a' ? { revision: 2 } : id === 'b' ? null : { revision: 1 }),
  });
  assert.equal(report.skippedStale, 1);
  assert.equal(report.skippedDeleted, 1);
  assert.equal(report.processed, 1);
  assert.equal(service.derivedIndex()?.has('a'), false, '陈旧结果不入索引');
  assert.equal(service.derivedIndex()?.has('b'), false);

  // 对账：c 未变化零调用；a 新版本入队；已删除 d 的旧条目清出。
  service.enqueue([{ memoryId: 'd', revision: 1, text: '将被删除的事实' }]);
  await service.processQueue();
  const callsBefore = service.stats().providerCalls;
  const sync = service.syncAuthoritative([
    { memoryId: 'c', revision: 1, text: '用户喜欢咖啡' },
    { memoryId: 'a', revision: 2, text: '用户现居上海' },
  ]);
  assert.equal(sync.unchanged, 1);
  assert.equal(sync.enqueued, 1);
  assert.equal(sync.removed, 1, '删除事实条目清出索引');
  assert.equal(service.derivedIndex()?.has('d'), false);
  await service.processQueue();
  assert.equal(service.stats().textsEmbedded, 3, '增量只嵌入变化条目（c,d,a-v2）');
  assert.ok(service.stats().providerCalls > callsBefore);
  assert.equal(service.status().coverage.total, 2);
});

test('M3.2-C V05 重试/批失败隔离部分可用/取消', async () => {
  const base = new LocalHashEmbeddingProvider({ dimension: 32 });
  let attempts = 0;
  const flaky: EmbeddingProvider = {
    identity: base.identity, maxBatch: 8,
    embed: async (texts, opts) => {
      attempts += 1;
      if (attempts <= 2) throw new EmbeddingError('rate_limited', 'slow down');
      return base.embed(texts, opts);
    },
  };
  const retryService = new EmbeddingService({ provider: flaky, config: { maxRetries: 3 }, sleep: async () => {} });
  retryService.enqueue([{ memoryId: 'x', revision: 1, text: '用户现居杭州' }]);
  const retryReport = await retryService.processQueue();
  assert.equal(retryReport.processed, 1);
  assert.equal(retryReport.retries, 2);

  const poison: EmbeddingProvider = {
    identity: base.identity, maxBatch: 8,
    embed: async (texts, opts) => {
      if (texts.some((t) => t.includes('POISON'))) throw new EmbeddingError('bad_response', 'poison text');
      return base.embed(texts, opts);
    },
  };
  const poisonService = new EmbeddingService({ provider: poison, sleep: async () => {} });
  poisonService.enqueue([
    { memoryId: 'ok1', revision: 1, text: '用户现居杭州' },
    { memoryId: 'bad', revision: 1, text: 'POISON 内容' },
    { memoryId: 'ok2', revision: 1, text: '用户喜欢咖啡' },
  ]);
  const poisonReport = await poisonService.processQueue();
  assert.equal(poisonReport.processed, 2, '批失败隔离后其余条目部分可用');
  assert.equal(poisonReport.failed.length, 1);
  assert.equal(poisonReport.failed[0]?.memoryId, 'bad');
  const prep = await poisonService.prepareQueryCandidates('用户现居哪里', 5);
  assert.equal(prep.status, 'ready', '部分可用时查询不阻断');

  const cancelService = hashService(32);
  cancelService.enqueue([{ memoryId: 'y', revision: 1, text: '用户现居杭州' }]);
  const controller = new AbortController();
  controller.abort();
  const cancelReport = await cancelService.processQueue({ signal: controller.signal });
  assert.equal(cancelReport.cancelled, true);
  assert.equal(cancelReport.remaining, 1, '取消后任务保留可恢复');
});

test('M3.2-C V04 持久化往返/损坏/不兼容/缺失/磁盘失败降级', async () => {
  const dir = tempDir();
  try {
    const path = join(dir, 'index.emb');
    const service = hashService(48);
    service.enqueue([
      { memoryId: 'a', revision: 2, text: '用户现居杭州' },
      { memoryId: 'b', revision: 1, text: '用户喜欢咖啡' },
    ]);
    await service.processQueue();
    const saved = service.persist(path);
    assert.equal(saved.ok, true);
    assert.ok(saved.bytes > 0);

    const restored = hashService(48);
    const loaded = restored.loadPersisted(path);
    assert.equal(loaded.status, 'loaded');
    assert.equal(loaded.entries, 2);
    const prep = await restored.prepareQueryCandidates('用户现居哪里', 5);
    assert.equal(prep.status, 'ready');
    assert.ok(prep.hits.some((h) => h.memoryId === 'a' && h.revision === 2));

    // 损坏：翻转向量区一字节 → 校验和失败 → corrupt，可重建不抛入召回。
    const buf = readFileSync(path);
    buf[buf.length - 40] = (buf[buf.length - 40] as number) ^ 0xff;
    writeFileSync(path, buf);
    assert.equal(loadEmbeddingIndex(path).status, 'corrupt');
    const corruptService = hashService(48);
    assert.equal(corruptService.loadPersisted(path).status, 'corrupt');
    assert.equal((await corruptService.prepareQueryCandidates('q', 5)).status, 'degraded');

    // 不兼容：维度/模型不一致不混用。
    const service2 = hashService(48);
    service2.enqueue([{ memoryId: 'a', revision: 1, text: '用户现居杭州' }]);
    await service2.processQueue();
    service2.persist(path);
    assert.equal(loadEmbeddingIndex(path, { dimension: 768 }).status, 'incompatible');
    assert.equal(loadEmbeddingIndex(path, { modelId: 'other-model' }).status, 'incompatible');
    assert.equal(loadEmbeddingIndex(join(dir, 'missing.emb')).status, 'missing');

    // 磁盘失败：路径父级是文件 → persist 降级，内存检索继续。
    const blocker = join(dir, 'blocker');
    writeFileSync(blocker, 'x');
    const diskResult = service2.persist(join(blocker, 'index.emb'));
    assert.equal(diskResult.ok, false);
    assert.ok(diskResult.degradation !== null);
    assert.equal((await service2.prepareQueryCandidates('用户现居哪里', 5)).status, 'ready');

    // 直接 save/load 函数往返保持指纹与版本。
    const index = new InMemoryVectorIndex(new LocalHashEmbeddingProvider({ dimension: 16 }).identity);
    const [v] = await new LocalHashEmbeddingProvider({ dimension: 16 }).embed(['用户现居杭州'], { timeoutMs: 100, kind: 'memory' });
    index.upsert('z', 7, v!, 'fp-z');
    saveEmbeddingIndex(index, path);
    const back = loadEmbeddingIndex(path);
    assert.equal(back.index?.entryMeta('z')?.revision, 7);
    assert.equal(back.index?.entryMeta('z')?.contentFingerprint, 'fp-z');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('M3.2-C V05 模型切换不混用/重建部分可用/队列中断恢复', async () => {
  const service = hashService(32);
  service.enqueue([
    { memoryId: 'a', revision: 1, text: '用户现居杭州' },
    { memoryId: 'b', revision: 1, text: '用户喜欢咖啡' },
  ]);
  await service.processQueue();
  assert.equal(service.status().indexEntries, 2);

  const switched = service.switchProvider(new LocalHashEmbeddingProvider({ dimension: 64, modelVersion: '2' }));
  assert.equal(switched.previousEntries, 2);
  assert.equal(service.status().indexEntries, 0, '旧索引不再检索');
  assert.equal((await service.prepareQueryCandidates('用户现居哪里', 5)).status, 'degraded');
  service.syncAuthoritative([
    { memoryId: 'a', revision: 1, text: '用户现居杭州' },
    { memoryId: 'b', revision: 1, text: '用户喜欢咖啡' },
  ]);
  await service.processQueue({ maxItems: 1 });
  const partial = await service.prepareQueryCandidates('用户现居哪里', 5);
  assert.equal(partial.status, 'ready', '重建中已完成部分可用');
  assert.equal(partial.coverage.indexed, 1);
  assert.ok(partial.hits.every((h) => h.dimension === 64 && h.modelVersion === '2'), '不混旧模型命中');

  // 队列快照恢复（中断后新进程）。
  const snapshot = service.exportQueue();
  const revived = new EmbeddingService({
    provider: new LocalHashEmbeddingProvider({ dimension: 64, modelVersion: '2' }), sleep: async () => {},
  });
  const imported = revived.importQueue(snapshot);
  assert.equal(imported.imported, 1);
  await revived.processQueue();
  assert.equal(revived.status().indexEntries, 1);
});

test('M3.2-C V07 prepare 降级矩阵（超时/索引空/未配置不阻断）', async () => {
  const slow: EmbeddingProvider = {
    identity: new LocalHashEmbeddingProvider({ dimension: 32 }).identity, maxBatch: 8,
    embed: async (texts, opts) => {
      if (opts.kind === 'query') throw new EmbeddingError('timeout', 'query embed timeout');
      return new LocalHashEmbeddingProvider({ dimension: 32 }).embed(texts, opts);
    },
  };
  const service = new EmbeddingService({ provider: slow, sleep: async () => {} });
  assert.equal((await service.prepareQueryCandidates('q', 5)).degradation?.category, 'index_empty');
  service.enqueue([{ memoryId: 'a', revision: 1, text: '用户现居杭州' }]);
  await service.processQueue();
  const degraded = await service.prepareQueryCandidates('用户现居哪里', 5);
  assert.equal(degraded.status, 'degraded');
  assert.equal(degraded.degradation?.category, 'timeout');
  assert.deepEqual(degraded.hits, []);
  assert.ok((service.stats().failuresByCategory.timeout ?? 0) >= 1);
});

/* ---------------- V06 无词汇重合准入 ---------------- */

test('M3.2-C V06 准入：不只余弦（分面硬失配/平坦分布/无重合门槛/意图差异）', () => {
  const base = {
    distribution: [0.9, 0.4, 0.3, 0.2], gapToNext: 0.5, lexicalOverlap: 0,
    facetScore: 0.8, facetHardMismatch: false, entityHit: true,
    attributeHit: false, relationHit: false, temporalMatch: null,
    otherPathSupport: false, intent: 'explicit_query' as const,
  };
  assert.equal(assessEmbeddingAdmission({ ...base, score: 0.9 }).admitted, true, '高分+分面支持无重合准入');
  assert.equal(assessEmbeddingAdmission({ ...base, score: 0.99, facetHardMismatch: true }).admitted, false,
    '分面硬失配一票否决，余弦再高不准入');
  assert.equal(assessEmbeddingAdmission({ ...base, score: 0.35 }).admitted, false, '无重合低于高门槛拒绝');
  assert.equal(assessEmbeddingAdmission({
    ...base, score: 0.62, distribution: [0.62, 0.61, 0.6, 0.6, 0.59], gapToNext: 0.01,
    facetScore: 0.5, entityHit: false,
  }).admitted, false, '平坦分布无分面支持=无答案风险拒绝');
  assert.equal(assessEmbeddingAdmission({
    ...base, score: 0.5, facetScore: 0.5, entityHit: false, intent: 'auto_recall',
    distribution: [0.5, 0.2, 0.1], gapToNext: 0.3,
  }).admitted, false, '自动召回无重合无分面更严');
  assert.equal(assessEmbeddingAdmission({
    ...base, score: 0.28, intent: 'extract_baseline',
  }).admitted, true, '提取基线放宽但仍需过下限比例');
  assert.equal(assessEmbeddingAdmission({ ...base, score: 0.2 }).admitted, false, '硬下限');
  assert.equal(assessEmbeddingAdmission({ ...base, score: 0.9, temporalMatch: false }).admitted, false, '时间失配拒绝');
  const calibration = calibrateEmbeddingThresholds([0.8, 0.75, 0.7, 0.65], [0.3, 0.25, 0.2, 0.1]);
  assert.ok(calibration.suggestedFloor > 0.3 && calibration.suggestedFloor < 0.7);
});

/* ---------------- V02/V03 candidates 集成与权威复验 ---------------- */

test('M3.2-C V02/V03 candidates 版本级传递与权威复验丢弃矩阵', async () => {
  await withCoreAsync(async (c) => {
        const phoneId = addFact(c, 'phone', '用户主力手机为 iQOO 15', ['主力机']);
        const caseId = addFact(c, 'case', '用户手机壳颜色为蓝色');
        const cityId = addFact(c, 'city', '用户现居杭州');
        const service = hashService(128);
        const rows = [phoneId, caseId, cityId].map((id) => getMemory(c.db, id)!);
        service.syncAuthoritative(rows.map((row) => ({
          memoryId: row.id, revision: row.revision, text: canonicalMemoryText(row),
        })));
        await service.processQueue();
        const prep = await service.prepareQueryCandidates('我主力机的型号是什么', 10);
        assert.equal(prep.status, 'ready');
        const run = (hits: typeof prep.hits, extra: Record<string, unknown> = {}) => retrieveCandidates(c.db, {
          text: '我主力机的型号是什么', nowMs: NOW, intent: 'explicit_query',
          conversationKey: conversationScopeId(SRC, CONV), maxCandidates: 10,
          enabledPaths: ['embedding'],
          retrieval: {
            embeddingPath: true, embeddingCandidates: hits,
            embeddingIdentity: prep.identity,
            embeddingSuppressionCheck: makeEmbeddingSuppressionCheck(c.db, c.store),
            ...extra,
          },
        });
        const phoneHit = prep.hits.find((h) => h.memoryId === phoneId)!;
        assert.ok(phoneHit !== undefined);
        // 高分版本级命中准入并携带 explain。
        const good = run([{ ...phoneHit, score: 0.92 }]);
        const admittedPhone = good.candidates.find((x) => x.row.id === phoneId);
        assert.ok(admittedPhone !== undefined, '版本级高分命中应准入');
        assert.equal(admittedPhone?.explain.embedding?.hit.revision, phoneHit.revision);
        assert.equal(good.diagnostics.retrieval.embedding.hitsAccepted, 1);

        // 历史版本命中丢弃，绝不映射当前版。
        const stale = run([{ ...phoneHit, score: 0.99, revision: (phoneHit.revision ?? 1) + 5 }]);
        assert.equal(stale.candidates.length, 0);
        assert.equal(stale.diagnostics.retrieval.embedding.dropped.stale_revision, 1);
        // 指纹不一致丢弃。
        const fp = run([{ ...phoneHit, score: 0.99, contentFingerprint: 'deadbeefdeadbeefdeadbeefdeadbeef' }]);
        assert.equal(fp.diagnostics.retrieval.embedding.dropped.fingerprint_mismatch, 1);
        // 身份不一致丢弃（不混模型）。
        const identity = run([{ ...phoneHit, score: 0.99, modelId: 'other-model' }]);
        assert.equal(identity.diagnostics.retrieval.embedding.dropped.identity_mismatch, 1);
        // 不存在/已删除记忆命中丢弃。
        const ghost = run([{ ...phoneHit, memoryId: 'ghost-id', score: 0.99 }]);
        assert.equal(ghost.diagnostics.retrieval.embedding.dropped.not_eligible_scope_or_time, 1);
        // 抑制检查丢弃。
        const suppressed = run([{ ...phoneHit, score: 0.99 }],
          { embeddingSuppressionCheck: () => true });
        assert.equal(suppressed.diagnostics.retrieval.embedding.dropped.suppressed, 1);
        // 分面硬失配（手机壳颜色冒充主力机型号）高分不准入。
        const caseHit = prep.hits.find((h) => h.memoryId === caseId)
          ?? { ...phoneHit, memoryId: caseId, revision: getMemory(c.db, caseId)!.revision, contentFingerprint: contentFingerprint(canonicalMemoryText(getMemory(c.db, caseId)!)) };
        const mismatched = run([{ ...caseHit, score: 0.99 }]);
        assert.ok(!mismatched.candidates.some((x) => x.row.id === caseId),
          '属性失配事实不得凭余弦准入');
        // embeddingSearch 抛错整体降级，其他路径不受影响。
        const degraded = retrieveCandidates(c.db, {
          text: '我主力机的型号是什么', nowMs: NOW, intent: 'explicit_query',
          conversationKey: conversationScopeId(SRC, CONV), maxCandidates: 10,
          retrieval: {
            embeddingPath: true,
            embeddingSearch: () => { throw new Error('provider down'); },
          },
        });
        assert.ok(degraded.diagnostics.retrieval.embedding.degradation?.includes('embedding_search_error'));
        assert.ok(degraded.candidates.length > 0, '降级后 M3.1 路径照常召回');
  });
});

test('M3.2-C V08 有界缓存淘汰与输入规模统计', async () => {
  const service = new EmbeddingService({
    provider: new LocalHashEmbeddingProvider({ dimension: 32 }),
    config: { cacheCapacity: 4, maxTextChars: 64 }, sleep: async () => {},
  });
  for (let i = 0; i < 10; i += 1) {
    await service.embedTexts([`查询文本编号${i}号`], 'query');
  }
  assert.ok(service.stats().cacheSize <= 4, '缓存有界');
  await service.embedTexts(['长'.repeat(200)], 'memory');
  assert.ok(service.stats().truncatedTexts >= 1);
  assert.ok(service.stats().charsEmbedded > 0);
  assert.ok(service.stats().textsEmbedded >= 11);
});
