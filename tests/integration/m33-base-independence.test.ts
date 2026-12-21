// S5-M3.3-Base B05：纯本地独立性专项。
// 证明默认配置下零 Embedding / 零 Reranker / 零外部请求、不下载模型、
// 不常驻向量索引、无需密钥、无强制运行时依赖；且 Embedding 未配置 /
// 主动关闭 / 网络不可用 / 派生向量索引损坏四情形下，基础检索与提取
// 流程正常降级（结果等价基础路径，不阻断、不抛错）。
// 手段：计数 fetchImpl + 全局 fetch 桩 + 不可达 base_url；只针对稳定
// 接口（配置解析 / EmbeddingRuntime 入口 / memorySearch / ContextPlan /
// ExtractionScheduler），不依赖候选引擎内部实现。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  openCore, removeRoot, tempRoot, envelope, batch, type Core,
} from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { parseContextRequest } from '../../src/contracts/context';
import { memorySearch } from '../../src/core/retrieve';
import { PlanCache, planWithCache } from '../../src/core/context';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG } from '../../src/core/extract';
import {
  ScriptedModelClient, DEFAULT_MODEL_CONFIG, buildModelClient,
} from '../../src/runtime/model';
import {
  EmbeddingRuntime, loadEmbeddingRuntimeConfig,
  type EmbeddingRuntimeConfig,
} from '../../src/runtime/embedding-runtime';
import {
  ensureDirs, pathsOf, resolveConfig, writeConfigFile,
} from '../../src/runtime/config';
import { resolveEmbeddingConfig } from '../../src/core/embedding';

const NOW = Date.UTC(2026, 11, 15, 4, 0, 0);
const SRC = 'm33b-src';
const CONV = 'conv-m33b';
const UNREACHABLE = 'http://127.0.0.1:9/v1';

function appRoot(): string {
  // dist/tests/integration -> app 根；临时构建时可用 UMCM_APP_ROOT 指定。
  return process.env.UMCM_APP_ROOT ?? join(__dirname, '..', '..', '..');
}

async function withCore(fn: (c: Core) => Promise<void>): Promise<void> {
  const c = openCore(tempRoot('umcm-m33b-'));
  c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try {
    await fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

function addFact(c: Core, key: string, text: string): string {
  const receipt = ingestBatch(c.db, c.store, parseBatch(batch(SRC, `conv-${key}`, [
    envelope(SRC, `conv-${key}`, { eventKey: `ev-${key}`, text, actor: 'human', occurredAtMs: NOW - 86400000 }),
  ])));
  const eventId = receipt.committed[0]!.eventId;
  return applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
    operationId: `op-${key}`, sourceId: SRC, action: 'create', scope: 'global', scopeId: '*',
    subjectKey: key, kind: 'fact', text, keywords: [], userAuthorized: true,
    evidenceRefs: [{ eventId, quote: text, role: 'direct' }],
  }), { owner: true, nowMs: NOW - 86400000 }).memoryId!;
}

function seedFacts(c: Core): { city: string; cat: string } {
  return {
    city: addFact(c, 'city', '用户现居杭州'),
    cat: addFact(c, 'pet-cat', '用户养了一只橘猫，名字叫团团'),
  };
}

/** 基础检索三入口断言：明确查询命中、自动召回计划含目标、与直查一致。 */
async function assertBaseRetrieval(c: Core, rt: EmbeddingRuntime, cityId: string): Promise<void> {
  const direct = memorySearch(c.db, {
    query: '杭州', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false,
  }, { management: false, store: c.store });
  assert.ok(direct.items.some((i) => i.memoryId === cityId), '基础 FTS 应命中杭州事实');

  const explicit = await rt.explicitSearch(
    { query: '杭州', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false },
    { management: false },
  );
  assert.ok(explicit.result.items.some((i) => i.memoryId === cityId), '明确查询入口应命中杭州事实');

  const req = parseContextRequest({
    sourceId: SRC, conversationId: CONV, turnKey: 't-m33b', requestKey: 'r-m33b',
    mode: 'tool', userText: '我现在住在哪个城市，杭州吗',
  });
  const recall = await rt.runEntrance('auto_recall', req.userText, (retrieval) =>
    planWithCache(c.db, c.store, new PlanCache(), req, NOW, {
      ...(retrieval !== undefined ? { retrieval } : {}),
    }));
  assert.ok(
    recall.result.blocks.some((b) => b.refs.includes(`memory:${cityId}@1`)),
    `自动召回计划应含杭州记忆，实际 refs=${JSON.stringify(recall.result.blocks.map((b) => b.refs))}`,
  );
}

/** 提取流程断言：本地脚本模型（零网络）跑完一轮，Embedding 注入降级不阻断。 */
async function assertExtraction(c: Core, rt: EmbeddingRuntime, tag: string): Promise<void> {
  ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, [
    envelope(SRC, CONV, {
      eventKey: `ev-extract-${tag}`, text: '我周末打算去西湖边散步', actor: 'human', occurredAtMs: NOW,
    }),
  ])));
  const model = new ScriptedModelClient([JSON.stringify({ version: 1, memories: [], tasks: [] })]);
  const scheduler = new ExtractionScheduler(c.db, c.store, model, {
    ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0,
  });
  scheduler.setEmbeddingRetrievalProvider(async (queryText) => {
    const { retrieval } = await rt.prepareEntrance('extract_baseline', queryText);
    return retrieval;
  });
  const outcome = await scheduler.runNext({ force: true });
  assert.equal(outcome?.state, 'done', `提取应完成（${tag}），实际 ${JSON.stringify(outcome)}`);
  assert.equal(model.calls.length, 1);
}

/** 全局 fetch 计数桩：任何外部请求（含模型下载/Reranker）都会被计数并失败。 */
function stubGlobalFetch(): { calls: string[]; restore: () => void } {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    calls.push(String(url));
    throw new Error(`m33b: external fetch forbidden in base mode: ${String(url)}`);
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

function timeoutHandles(): number {
  return process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
}

test('M33B-B05-01 无强制依赖：package.json dependencies={}，无 Reranker/向量库/模型下载依赖', () => {
  const pkg = JSON.parse(readFileSync(join(appRoot(), 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.deepEqual(pkg.dependencies ?? {}, {}, '运行时 dependencies 必须为空（纯 Node 内置）');
  const dev = Object.keys(pkg.devDependencies ?? {});
  assert.ok(
    dev.every((d) => d === 'typescript' || d === '@types/node'),
    `devDependencies 只应含构建工具，实际 ${dev.join(',')}`,
  );
  const all = [...Object.keys(pkg.dependencies ?? {}), ...dev].join(' ').toLowerCase();
  for (const banned of ['rerank', 'onnx', 'transformers', 'faiss', 'hnsw', 'chroma', 'qdrant', 'pinecone', 'openai', 'langchain']) {
    assert.ok(!all.includes(banned), `不得引入强制依赖 ${banned}`);
  }
});

test('M33B-B05-02 默认配置：生成 config 中 embedding 关闭、无模型段、无密钥；模型默认关闭', async () => {
  await withCore(async (c) => {
    const cfg = resolveConfig({ dataRoot: c.root, port: 8799 });
    const paths = pathsOf(cfg);
    ensureDirs(paths);
    writeConfigFile(paths, cfg);
    const raw = JSON.parse(readFileSync(paths.configFile, 'utf8')) as Record<string, unknown>;
    assert.deepEqual(raw.embedding, { enabled: false }, '默认 config 的 embedding 段必须为关闭');
    assert.equal(raw.model, undefined, '默认 config 不得预置模型段');
    assert.ok(!JSON.stringify(raw).toLowerCase().includes('apikey'), '默认 config 不得含任何密钥字段');

    const embCfg = loadEmbeddingRuntimeConfig({ dataRoot: c.root, configFile: paths.configFile, env: {} });
    assert.notEqual(embCfg.input.enabled, true, '无环境变量时 Embedding 不得启用');
    assert.equal(resolveEmbeddingConfig(embCfg.input).status, 'off');
    assert.equal(resolveEmbeddingConfig(undefined).status, 'off', '未配置即 off');
    assert.equal(resolveEmbeddingConfig({ enabled: false, baseUrl: UNREACHABLE, model: 'x' }).status, 'off');

    // 提取模型同样默认关闭；启用但无密钥/端点时不构造客户端（无需密钥即可运行基础能力）。
    assert.equal(DEFAULT_MODEL_CONFIG.enabled, false);
    assert.equal(buildModelClient({ ...DEFAULT_MODEL_CONFIG }, undefined), null);
    assert.equal(buildModelClient({ ...DEFAULT_MODEL_CONFIG, enabled: true }, undefined), null);
    // 无模型时提取调度器如实暂停，不发请求、不报错。
    const scheduler = new ExtractionScheduler(c.db, c.store, null, { ...DEFAULT_EXTRACT_CONFIG });
    assert.equal(scheduler.workerState(), 'paused_no_model');
  });
});

test('M33B-B05-03 默认/主动关闭：零外部调用、零常驻索引、基础检索与提取正常', async (t) => {
  await withCore(async (c) => {
    const { city } = seedFacts(c);
    // 预置一个损坏的派生索引文件：关闭时绝不加载（内容原样保留）。
    const indexPath = join(c.root, 'state', 'embedding-index.bin');
    mkdirSync(join(c.root, 'state'), { recursive: true });
    writeFileSync(indexPath, 'CORRUPT-NOT-AN-INDEX');

    for (const mode of ['default', 'explicit-off-with-unreachable-url'] as const) {
      const stub = stubGlobalFetch();
      let fetchImplCalls = 0;
      try {
        const config: EmbeddingRuntimeConfig = loadEmbeddingRuntimeConfig({
          dataRoot: c.root,
          env: {},
          ...(mode === 'explicit-off-with-unreachable-url'
            ? { override: { input: { enabled: false, baseUrl: UNREACHABLE, model: 'emb-x' } } }
            : {}),
        });
        const handlesBefore = timeoutHandles();
        const rssBefore = process.memoryUsage().rss;
        const rt = new EmbeddingRuntime(c.db, c.store, {
          config,
          env: {},
          fetchImpl: async () => {
            fetchImplCalls += 1;
            throw new Error('m33b: fetchImpl must not be called when off');
          },
        });
        assert.equal(rt.enabled, false, mode);
        assert.equal(rt.desired, false, mode);
        assert.deepEqual(rt.start(), { started: false, loadStatus: null }, `${mode}: 关闭时 start 零动作`);
        for (const entrance of ['auto_recall', 'explicit_query', 'extract_baseline', 'duplicate_discovery'] as const) {
          const { retrieval, diagnostics } = await rt.prepareEntrance(entrance, '杭州');
          assert.equal(retrieval, undefined, `${mode}/${entrance}: 关闭时不得注入检索配置`);
          assert.equal(diagnostics.status, 'off');
          assert.equal(diagnostics.externalMs, 0);
        }
        const dup = await rt.scanDuplicatesWithEmbedding({ scope: 'global', scopeId: '*' });
        assert.equal(dup.embeddingDiscovered, 0);
        const probe = await rt.probe();
        assert.equal(probe.ok, false);
        assert.equal(probe.status, 'off');

        await assertBaseRetrieval(c, rt, city);
        await assertExtraction(c, rt, mode);
        rt.stop();

        const status = rt.status() as { configStatus: string; indexEntries: number; lastLoad: unknown };
        assert.equal(status.configStatus, 'off');
        assert.equal(status.indexEntries, 0, '关闭时不常驻向量索引条目');
        assert.equal(status.lastLoad, null, '关闭时不加载派生索引文件');
        assert.equal((rt.stats() as { providerCalls: number }).providerCalls, 0);
        assert.equal(fetchImplCalls, 0, `${mode}: Provider fetch 零调用`);
        assert.deepEqual(stub.calls, [], `${mode}: 全局 fetch 零调用（无 Embedding/Reranker/下载）`);
        assert.equal(readFileSync(indexPath, 'utf8'), 'CORRUPT-NOT-AN-INDEX', '关闭时索引文件不被触碰');
        const handlesAfter = timeoutHandles();
        assert.ok(handlesAfter <= handlesBefore,
          `${mode}: 关闭时不得新增常驻定时器（before=${handlesBefore} after=${handlesAfter}）`);
        const rssDeltaMb = (process.memoryUsage().rss - rssBefore) / 1048576;
        t.diagnostic(`M33B ${mode} rssDeltaMb=${rssDeltaMb.toFixed(2)} timeoutHandles ${handlesBefore}->${handlesAfter}`);
        assert.ok(rssDeltaMb < 96, `${mode}: RSS 增量应有界（实际 ${rssDeltaMb.toFixed(1)}MB）`);
      } finally {
        stub.restore();
      }
    }
  });
});

test('M33B-B05-04 未配置（enabled 但缺 baseUrl/model）：降级注入，零调用，基础流程正常', async () => {
  await withCore(async (c) => {
    const { city } = seedFacts(c);
    const stub = stubGlobalFetch();
    let fetchImplCalls = 0;
    try {
      const config = loadEmbeddingRuntimeConfig({
        dataRoot: c.root, env: {}, override: { input: { enabled: true } },
      });
      const rt = new EmbeddingRuntime(c.db, c.store, {
        config, env: {},
        fetchImpl: async () => { fetchImplCalls += 1; throw new Error('must not be called'); },
      });
      assert.equal(rt.desired, true);
      assert.equal(rt.enabled, false);
      assert.deepEqual(rt.start(), { started: false, loadStatus: null });
      const { retrieval, diagnostics } = await rt.prepareEntrance('explicit_query', '杭州');
      assert.equal(diagnostics.status, 'not_configured');
      assert.equal(retrieval?.embeddingDegradation, 'not_configured');
      assert.deepEqual(retrieval?.embeddingCandidates, []);
      await assertBaseRetrieval(c, rt, city);
      await assertExtraction(c, rt, 'not-configured');
      rt.stop();
      assert.equal(fetchImplCalls, 0, '未配置时零 Provider 调用');
      assert.deepEqual(stub.calls, [], '未配置时零全局 fetch');
      assert.ok(!existsSync(join(c.root, 'state', 'embedding-index.bin')), '未配置时不生成索引文件');
    } finally {
      stub.restore();
    }
  });
});

test('M33B-B05-05 网络不可用（不可达 base_url）：有界失败降级，基础检索与提取正常', async (t) => {
  await withCore(async (c) => {
    const { city } = seedFacts(c);
    const stub = stubGlobalFetch();
    const fetchUrls: string[] = [];
    try {
      const config = loadEmbeddingRuntimeConfig({
        dataRoot: c.root,
        env: {},
        override: {
          persistIntervalMs: 0,
          queryTimeoutMs: 500,
          input: {
            enabled: true, baseUrl: UNREACHABLE, model: 'emb-unreachable',
            timeoutMs: 500, maxRetries: 0,
          },
        },
      });
      const rt = new EmbeddingRuntime(c.db, c.store, {
        config, env: {},
        fetchImpl: async (url) => {
          fetchUrls.push(url);
          const err = new Error('connect ECONNREFUSED 127.0.0.1:9') as Error & { code: string };
          err.code = 'ECONNREFUSED';
          throw err;
        },
      });
      assert.equal(rt.enabled, true, '配置就绪时运行时启用（失败发生在调用层）');
      const started = rt.start();
      assert.equal(started.started, true);
      assert.equal(await rt.whenIdle(10000), true, '索引队列失败应有界排空，不热循环');
      const { diagnostics } = await rt.prepareEntrance('explicit_query', '杭州');
      assert.equal(diagnostics.status, 'degraded');
      // 索引因网络失败为空时入口类为 index_empty/rebuilding（不发查询调用）；
      // 网络根因由 stats.failuresByCategory 与显式 probe 如实暴露（见下）。
      assert.ok(['network', 'index_empty', 'rebuilding'].includes(diagnostics.degradationCategory ?? ''),
        `降级类应可解释，实际 ${diagnostics.degradationCategory}`);
      assert.equal(diagnostics.hits, 0);
      const probe = await rt.probe();
      assert.equal(probe.ok, false);
      assert.equal(probe.category, 'network', '显式 probe 应暴露网络不可用根因');
      assert.ok(fetchUrls.length >= 1, '启用后确实尝试过配置端点（计数 mock 证明）');
      assert.ok(fetchUrls.every((u) => u === `${UNREACHABLE}/embeddings`),
        `只应调用配置的 /embeddings 端点，实际 ${JSON.stringify(fetchUrls)}`);
      t.diagnostic(`M33B network-unavailable fetchAttempts=${fetchUrls.length}`);
      await assertBaseRetrieval(c, rt, city);
      await assertExtraction(c, rt, 'network-down');
      rt.stop();
      assert.deepEqual(stub.calls, [], '不得绕过注入 fetchImpl 走全局 fetch');
      const stats = rt.stats() as { failuresByCategory: Record<string, number> };
      assert.ok((stats.failuresByCategory.network ?? 0) >= 1, '网络失败应如实计数');
    } finally {
      stub.restore();
    }
  });
});

test('M33B-B05-06 派生向量索引损坏：不阻启动、自动重建，基础检索与提取正常', async () => {
  await withCore(async (c) => {
    const { city } = seedFacts(c);
    const indexPath = join(c.root, 'state', 'embedding-index.bin');
    mkdirSync(join(c.root, 'state'), { recursive: true });
    writeFileSync(indexPath, Buffer.from('UMCMEMB1-garbage-truncated'));
    const stub = stubGlobalFetch();
    let fetchCalls = 0;
    try {
      const config = loadEmbeddingRuntimeConfig({
        dataRoot: c.root,
        env: {},
        override: {
          persistIntervalMs: 0,
          input: {
            enabled: true, baseUrl: 'http://127.0.0.1:9/v1', model: 'emb-mock',
            dimension: 16, timeoutMs: 1000, maxRetries: 0, indexPath,
          },
        },
      });
      const rt = new EmbeddingRuntime(c.db, c.store, {
        config, env: {},
        // 本地计数 mock：只验工程降级/重建链路，不证明语义质量。
        fetchImpl: async (_url, init) => {
          fetchCalls += 1;
          const body = JSON.parse(init.body) as { input: string[] };
          const data = body.input.map((text, index) => {
            const v = new Array<number>(16).fill(0);
            let h = 2166136261 >>> 0;
            for (const ch of text) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
            v[h % 16] = 1;
            return { index, embedding: v };
          });
          return { status: 200, text: async () => JSON.stringify({ data }) };
        },
      });
      const started = rt.start();
      assert.equal(started.started, true, '索引损坏不得阻断启动');
      assert.equal(started.loadStatus, 'corrupt', '损坏应如实报告 corrupt');
      assert.equal(await rt.whenIdle(10000), true);
      const status = rt.status() as { indexEntries: number; lastLoad: { status: string } | null };
      assert.equal(status.lastLoad?.status, 'corrupt');
      assert.ok(status.indexEntries >= 2, `损坏后应从权威库重建索引，实际 entries=${status.indexEntries}`);
      await assertBaseRetrieval(c, rt, city);
      await assertExtraction(c, rt, 'corrupt-index');
      rt.stop(); // persist 重建后的索引，覆盖损坏文件
      const head = readFileSync(indexPath).subarray(0, 8).toString('ascii');
      assert.equal(head, 'UMCMEMB1', '重建后落盘应为合法派生索引格式');
      assert.ok(fetchCalls >= 1);
      assert.deepEqual(stub.calls, [], '不得走全局 fetch');
    } finally {
      stub.restore();
    }
  });
});
