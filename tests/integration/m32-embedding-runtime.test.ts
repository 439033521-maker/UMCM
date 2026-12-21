// S5-M3.2 整合 D2：Embedding 运行时接线 + 待确认诊断 HTTP 专项。
// mock Provider 仅验工程链路（配置/四入口调度/增量/降级/管理入口），
// 不证明语义质量（NOT_RUN_MODEL）；不调用外部服务、不消耗额度。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  openCore, removeRoot, tempRoot, envelope, batch, call, type Core,
} from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import {
  applyMemoryUpdate, commitCandidates, getMemory,
} from '../../src/core/memory';
import { parseMemoryUpdateRequest, type MemoryCandidate } from '../../src/contracts/memory';
import { parseContextRequest } from '../../src/contracts/context';
import { memorySearch } from '../../src/core/retrieve';
import { PlanCache, planWithCache } from '../../src/core/context';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG } from '../../src/core/extract';
import { ScriptedModelClient } from '../../src/runtime/model';
import { EmbeddingError, EMBEDDING_NORMALIZATION_VERSION } from '../../src/core/embedding';
import type { EmbeddingProvider } from '../../src/core/semantic';
import {
  EmbeddingRuntime, loadEmbeddingRuntimeConfig,
} from '../../src/runtime/embedding-runtime';
import { createOnlineDbBackup } from '../../src/runtime/online-backup';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';

const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);
const SRC = 'm32e-src';
const CONV = 'conv-m32e';

/** 确定性 mock：同义概念映射到同一基向量（仅工程链路）。 */
class MockProvider implements EmbeddingProvider {
  readonly identity = {
    providerId: 'mock-provider',
    modelId: 'mock-emb-1',
    modelVersion: '1',
    dimension: 16,
    normalizationVersion: EMBEDDING_NORMALIZATION_VERSION,
    remote: false,
    userConfigured: true,
  };
  readonly maxBatch = 64;
  calls: { texts: string[]; kind: string }[] = [];
  fail: 'none' | 'network' | 'slow' = 'none';

  async embed(
    texts: string[],
    opts: { timeoutMs: number; kind: 'query' | 'memory'; signal?: AbortSignal },
  ): Promise<number[][]> {
    this.calls.push({ texts: [...texts], kind: opts.kind });
    if (this.fail === 'network') throw new EmbeddingError('network', 'mock provider down');
    if (this.fail === 'slow') {
      // 与真实 Provider 契约一致：timeoutMs 到期自行超时拒绝。
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 500);
        const deadline = setTimeout(() => {
          clearTimeout(timer);
          reject(new EmbeddingError('timeout', `mock timeout after ${opts.timeoutMs}ms`));
        }, opts.timeoutMs);
        opts.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          clearTimeout(deadline);
          reject(new EmbeddingError('cancelled', 'aborted'));
        }, { once: true });
      });
    }
    const concepts: [RegExp, number][] = [
      [/手机壳/, 2],
      [/主力|终端|款式|型号/, 0],
      [/杭州|现居|城市/, 1],
      [/橘猫|团团/, 3],
      [/蓝色/, 4],
      [/上海/, 5],
    ];
    return texts.map((text) => {
      const v = new Array<number>(16).fill(0);
      let matched = false;
      for (const [re, dim] of concepts) {
        if (re.test(text)) {
          v[dim] = (v[dim] as number) + 1;
          matched = true;
        }
      }
      if (!matched) {
        // 无概念文本散列到 8..15 维，与概念向量近正交。
        let h = 2166136261 >>> 0;
        for (const ch of text) {
          h ^= ch.charCodeAt(0);
          h = Math.imul(h, 16777619) >>> 0;
        }
        v[8 + (h % 8)] = 1;
      }
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / norm);
    });
  }
}

async function withCoreAsync(fn: (c: Core) => Promise<void>): Promise<void> {
  const c = openCore(tempRoot('umcm-m32e-'));
  c.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  try {
    await fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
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

function makeRuntime(
  c: Core,
  provider: MockProvider,
  extra: { queryTimeoutMs?: number; configFile?: string } = {},
): EmbeddingRuntime {
  const config = loadEmbeddingRuntimeConfig({
    dataRoot: c.root,
    env: {},
    override: {
      admission: { floor: 0.1, noOverlapFloor: 0.1, minGap: 0, minZScore: 0 },
      persistIntervalMs: 0,
      ...(extra.queryTimeoutMs !== undefined ? { queryTimeoutMs: extra.queryTimeoutMs } : {}),
      input: { enabled: true, indexPath: join(c.root, 'state', 'embedding-index.bin') },
    },
  });
  return new EmbeddingRuntime(c.db, c.store, {
    config,
    provider,
    ...(extra.configFile !== undefined ? { configFile: extra.configFile } : {}),
  });
}

function seedFacts(c: Core): Record<string, string> {
  return {
    phone: addFact(c, 'phone-main', '用户主力手机为 iQOO 15', ['主力机']),
    phoneCase: addFact(c, 'phone-case', '用户手机壳颜色为蓝色'),
    city: addFact(c, 'city', '用户现居杭州'),
    catA: addFact(c, 'pet-cat', '用户养了一只橘猫，名字叫团团'),
    catB: addFact(c, 'cat-name', '用户养的橘猫名字是团团'),
  };
}

/* ---------------- 配置：默认关闭 / 密钥纪律 / 配置错误不阻基础 ---------------- */

test('M32E-01 默认关闭零调用零常驻；明文密钥拒绝；env 覆盖', async () => {
  await withCoreAsync(async (c) => {
    const configFile = join(c.root, 'config.json');
    writeFileSync(configFile, JSON.stringify({
      embedding: {
        enabled: false,
        baseUrl: 'https://api.example.com/v1',
        model: 'emb-1',
        apiKey: 'plaintext-secret-must-not-stick',
        apiKeyRef: 'literal-secret',
      },
    }));
    const cfg = loadEmbeddingRuntimeConfig({ dataRoot: c.root, configFile, env: {} });
    assert.equal(cfg.input.enabled, false);
    assert.equal(cfg.input.apiKeyRef, undefined, '字面量 apiKeyRef 必须拒绝');
    assert.ok(cfg.issues.some((i) => i.includes('apiKey 明文禁止')));
    assert.ok(cfg.issues.some((i) => i.includes('只接受 env:VAR_NAME')));
    assert.ok(!JSON.stringify(cfg).includes('plaintext-secret-must-not-stick'));
    assert.ok(!JSON.stringify(cfg).includes('literal-secret'));

    let fetchCalls = 0;
    const rt = new EmbeddingRuntime(c.db, c.store, {
      config: cfg,
      fetchImpl: async () => {
        fetchCalls += 1;
        throw new Error('must not be called');
      },
    });
    assert.equal(rt.enabled, false);
    assert.deepEqual(rt.start(), { started: false, loadStatus: null });
    for (const entrance of ['auto_recall', 'explicit_query', 'extract_baseline', 'duplicate_discovery'] as const) {
      const { retrieval, diagnostics } = await rt.prepareEntrance(entrance, '随身终端的款式');
      assert.equal(retrieval, undefined, `${entrance} 关闭时不得注入`);
      assert.equal(diagnostics.status, 'off');
      assert.equal(diagnostics.externalMs, 0);
    }
    const probe = await rt.probe();
    assert.equal(probe.ok, false);
    assert.equal(probe.status, 'off');
    assert.equal(fetchCalls, 0, '默认关闭零网络调用');
    assert.equal((rt.status() as { configStatus: string }).configStatus, 'off');

    // 环境变量覆盖：启用 + 密钥只经 env 引用。
    const envCfg = loadEmbeddingRuntimeConfig({
      dataRoot: c.root,
      configFile,
      env: {
        UMCM_EMBEDDING_ENABLED: '1',
        UMCM_EMBEDDING_BASE_URL: 'https://emb.example.com/v1',
        UMCM_EMBEDDING_MODEL: 'emb-env',
        UMCM_EMBEDDING_API_KEY: 'env-secret-value',
      },
    });
    assert.equal(envCfg.input.enabled, true);
    assert.equal(envCfg.input.model, 'emb-env');
    assert.equal(envCfg.input.apiKeyRef, 'env:UMCM_EMBEDDING_API_KEY');
    assert.ok(!JSON.stringify(envCfg).includes('env-secret-value'), '密钥本体不得进入配置结构');
  });
});

test('M32E-02 配置错误不阻基础能力（未配置/非法 → 降级注入，基础检索照常）', async () => {
  await withCoreAsync(async (c) => {
    const city = addFact(c, 'city', '用户现居杭州');
    const cfg = loadEmbeddingRuntimeConfig({
      dataRoot: c.root,
      env: {},
      override: { input: { enabled: true, baseUrl: 'ftp://bad', model: '' } },
    });
    const rt = new EmbeddingRuntime(c.db, c.store, { config: cfg });
    assert.equal(rt.enabled, false);
    assert.equal(rt.desired, true);
    const status = rt.status() as { configStatus: string; issues: string[] };
    assert.ok(['not_configured', 'invalid'].includes(status.configStatus));
    assert.ok(status.issues.length > 0);
    assert.deepEqual(rt.start(), { started: false, loadStatus: null });

    const { retrieval, diagnostics } = await rt.prepareEntrance('explicit_query', '杭州');
    assert.equal(diagnostics.status, 'not_configured');
    assert.equal(retrieval?.embeddingDegradation, 'not_configured');
    assert.deepEqual(retrieval?.embeddingCandidates, []);

    const { result, augmented } = await rt.explicitSearch(
      { query: '杭州', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false },
      { management: false },
    );
    assert.equal(augmented, false);
    assert.ok(result.items.some((i) => i.memoryId === city), '基础 FTS 检索不受配置错误影响');
  });
});

/* ---------------- 四入口 mock 端到端 ---------------- */

test('M32E-03 四入口端到端：自动召回/明确查询/提取前/重复发现均走 prepare 注入', async () => {
  await withCoreAsync(async (c) => {
    const ids = seedFacts(c);
    const provider = new MockProvider();
    const rt = makeRuntime(c, provider);
    const started = rt.start();
    assert.equal(started.started, true);
    assert.equal(await rt.whenIdle(), true);
    assert.equal((rt.status() as { indexEntries: number }).indexEntries, 5);
    assert.ok(provider.calls.some((x) => x.kind === 'memory'), '启动对账应增量索引存量记忆');

    // 明确查询：无词汇重合的同义查询，基础 FTS 找不到，Embedding 补充。
    const baseOnly = memorySearch(c.db, {
      query: '随身终端的款式', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false,
    }, { management: false, store: c.store });
    assert.ok(!baseOnly.items.some((i) => i.memoryId === ids.phone), '基础路径不应命中（无词汇重合）');
    const explicit = await rt.explicitSearch(
      { query: '随身终端的款式', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false },
      { management: false },
    );
    assert.equal(explicit.augmented, true);
    assert.ok(explicit.result.items.some((i) => i.memoryId === ids.phone));
    assert.equal(explicit.diagnostics.status, 'ready');
    assert.ok(explicit.diagnostics.coreMs !== null, 'Core 耗时单独记录');

    // 自动召回：prepare 注入 → planWithCache 计划含目标记忆块。
    const req = parseContextRequest({
      sourceId: SRC, conversationId: CONV, turnKey: 't1', requestKey: 'r1',
      mode: 'tool', userText: '随身终端的款式是什么',
    });
    const recall = await rt.runEntrance('auto_recall', req.userText, (retrieval) =>
      planWithCache(c.db, c.store, new PlanCache(), req, NOW, {
        ...(retrieval !== undefined ? { retrieval } : {}),
      }));
    assert.equal(recall.diagnostics.status, 'ready');
    assert.ok(recall.diagnostics.hits > 0);
    assert.ok(
      recall.result.blocks.some((b) => b.refs.includes(`memory:${ids.phone}@1`)),
      `召回计划应含主力手机记忆，实际 blocks=${JSON.stringify(recall.result.blocks.map((b) => b.refs))}`,
    );

    // 提取前相关检索：scheduler 钩子注入 + buildRequest 诊断命中。
    const evReceipt = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'ev-extract', text: '我的随身终端款式好像要换了', actor: 'human', occurredAtMs: NOW }),
    ])));
    const eventId = evReceipt.committed[0]!.eventId as number;
    const model = new ScriptedModelClient([JSON.stringify({ version: 1, memories: [], tasks: [] })]);
    const scheduler = new ExtractionScheduler(c.db, c.store, model, {
      ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0,
    });
    scheduler.setEmbeddingRetrievalProvider(async (queryText) => {
      const { retrieval } = await rt.prepareEntrance('extract_baseline', queryText);
      return retrieval;
    });
    const prep = await rt.prepareEntrance('extract_baseline', '我的随身终端款式好像要换了');
    const built = scheduler.buildRequest(SRC, CONV, [eventId], {
      ...(prep.retrieval !== undefined ? { retrieval: prep.retrieval } : {}),
    });
    assert.ok(
      built.retrieval.diagnostics.retrieval.embedding.hitsAccepted >= 1,
      '提取前候选引擎应接受 Embedding 命中',
    );
    assert.ok(built.retrieval.candidateMemoryIds.includes(ids.phone as string));
    const callsBefore = provider.calls.length;
    const outcome = await scheduler.runNext({ force: true });
    assert.equal(outcome?.state, 'done');
    assert.ok(provider.calls.length > callsBefore, 'runNext 应经钩子做提取前预计算');
    assert.ok(model.calls[0]?.existingMemories.some((m) => m.id === ids.phone));

    // 重复候选发现：基础扫描阈值拉满时，Embedding 仍发现橘猫对（不自动归并）。
    const dup = await rt.scanDuplicatesWithEmbedding({
      scope: 'global', scopeId: '*', minSimilarity: 0.99,
    });
    assert.ok(dup.embeddingDiscovered >= 1, `应发现重复候选，实际 ${dup.embeddingDiscovered}`);
    const pair = dup.items.find((i) =>
      [i.aId, i.bId].sort().join() === [ids.catA, ids.catB].sort().join());
    assert.ok(pair !== undefined, '橘猫对应被发现');
    assert.equal(pair.preview.autoMerge, false);
    assert.equal(pair.preview.requiresConfirmation, true);
    assert.ok(pair.reasons.includes('embedding_discovered'));

    const stats = rt.stats() as { entrances: Record<string, { calls: number }> };
    for (const entrance of ['auto_recall', 'explicit_query', 'extract_baseline', 'duplicate_discovery']) {
      assert.ok((stats.entrances[entrance]?.calls ?? 0) >= 1, `${entrance} 诊断应有记录`);
    }
    rt.stop();
  });
});

/* ---------------- 增量 / 删除不复活 / 重启恢复 / 损坏重建 ---------------- */

test('M32E-04 摄入后增量索引、修订更新、删除/抑制不复活', async () => {
  await withCoreAsync(async (c) => {
    const provider = new MockProvider();
    const rt = makeRuntime(c, provider);
    rt.start();
    assert.equal(await rt.whenIdle(), true);
    assert.equal((rt.status() as { indexEntries: number }).indexEntries, 0);

    // 摄入/写入后增量：notify → 异步有界处理 → 可检索。
    const phone = addFact(c, 'phone-main', '用户主力手机为 iQOO 15', ['主力机']);
    const city = addFact(c, 'city', '用户现居杭州');
    rt.notifyMemoryIds([phone, city]);
    assert.equal(await rt.whenIdle(), true);
    assert.equal((rt.status() as { indexEntries: number }).indexEntries, 2);
    let prep = await rt.prepareEntrance('explicit_query', '随身终端的款式');
    assert.ok(prep.retrieval?.embeddingCandidates?.some((h) => h.memoryId === phone));

    // 修订：文本变化后旧向量失效、新版本入队（revision 变化）。
    // HF8-01：实质修订须携当轮真人新证据（旧版证据不继承），先摄入新事件。
    const revReceipt = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'ev-revise-phone', text: '我的主力手机换成 iQOO 16 了', actor: 'human', occurredAtMs: NOW }),
    ])));
    const revised = applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
      operationId: 'op-revise-phone', sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*',
      targetId: phone, expectedRevision: 1, text: '用户主力手机为 iQOO 16', userAuthorized: true,
      evidenceRefs: [{ eventId: revReceipt.committed[0]!.eventId, quote: '我的主力手机换成 iQOO 16 了', role: 'direct' }],
      restoreEpoch: c.store.restoreEpoch(),
    }), { owner: true, nowMs: NOW });
    assert.equal(revised.revision, 2);
    rt.notifyMemoryIds([phone]);
    assert.equal(await rt.whenIdle(), true);
    prep = await rt.prepareEntrance('explicit_query', '随身终端的款式');
    const phoneHit = prep.retrieval?.embeddingCandidates?.find((h) => h.memoryId === phone);
    assert.equal(phoneHit?.revision, 2, '命中必须是当前 revision，旧版不映射');

    // 遗忘（抑制）：notify 后移除，查询与明确检索均不复活。
    applyMemoryUpdate(c.db, c.store, parseMemoryUpdateRequest({
      operationId: 'op-forget-phone', sourceId: SRC, action: 'forget', scope: 'global', scopeId: '*',
      targetId: phone, expectedRevision: 2, userAuthorized: true,
    }), { owner: true, nowMs: NOW });
    rt.notifyMemoryIds([phone]);
    assert.equal(await rt.whenIdle(), true);
    prep = await rt.prepareEntrance('explicit_query', '随身终端的款式');
    assert.ok(!prep.retrieval?.embeddingCandidates?.some((h) => h.memoryId === phone),
      '已遗忘事实不得借索引复活');
    const explicit = await rt.explicitSearch(
      { query: '随身终端的款式', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false },
      { management: false },
    );
    assert.ok(!explicit.result.items.some((i) => i.memoryId === phone));

    // 删除行（权威不存在）：notifyRemoved + 对账均清出。
    c.db.run('DELETE FROM memory_sources WHERE memory_id=?', city);
    c.db.run('DELETE FROM memories WHERE id=?', city);
    rt.notifyMemoryIds([city]);
    prep = await rt.prepareEntrance('explicit_query', '现居城市');
    assert.ok(!prep.retrieval?.embeddingCandidates?.some((h) => h.memoryId === city));
    rt.stop();
  });
});

test('M32E-05 重启恢复（持久化加载零重算）与索引损坏不阻启动并重建', async () => {
  await withCoreAsync(async (c) => {
    const ids = seedFacts(c);
    const provider1 = new MockProvider();
    const rt1 = makeRuntime(c, provider1);
    rt1.start();
    assert.equal(await rt1.whenIdle(), true);
    rt1.stop();
    const indexPath = join(c.root, 'state', 'embedding-index.bin');
    assert.ok(existsSync(indexPath), '关闭时应 persist 派生索引');

    // 重启：加载持久化索引，对账未变化零文档重算。
    const provider2 = new MockProvider();
    const rt2 = makeRuntime(c, provider2);
    const started2 = rt2.start();
    assert.equal(started2.loadStatus, 'loaded');
    assert.equal(await rt2.whenIdle(), true);
    assert.equal(
      provider2.calls.filter((x) => x.kind === 'memory').length, 0,
      '重启恢复不得重算未变化记忆',
    );
    const prep2 = await rt2.prepareEntrance('explicit_query', '随身终端的款式');
    assert.ok(prep2.retrieval?.embeddingCandidates?.some((h) => h.memoryId === ids.phone));
    rt2.stop();

    // 损坏：启动不抛错，标记 corrupt 后对账重建恢复可用。
    writeFileSync(indexPath, Buffer.from('garbage-not-an-index'));
    const provider3 = new MockProvider();
    const rt3 = makeRuntime(c, provider3);
    const started3 = rt3.start();
    assert.equal(started3.started, true);
    assert.equal(started3.loadStatus, 'corrupt');
    assert.equal(await rt3.whenIdle(), true);
    assert.equal((rt3.status() as { indexEntries: number }).indexEntries, 5);
    const prep3 = await rt3.prepareEntrance('explicit_query', '随身终端的款式');
    assert.ok(prep3.retrieval?.embeddingCandidates?.some((h) => h.memoryId === ids.phone));
    rt3.stop();
  });
});

/* ---------------- Provider 故障降级 ---------------- */

test('M32E-06 Provider 故障/超时降级基础路径，不阻查询与召回', async () => {
  await withCoreAsync(async (c) => {
    const ids = seedFacts(c);
    const provider = new MockProvider();
    const rt = makeRuntime(c, provider, { queryTimeoutMs: 60 });
    rt.start();
    assert.equal(await rt.whenIdle(), true);

    provider.fail = 'network';
    const explicit = await rt.explicitSearch(
      { query: '杭州', limit: 10, includeNonAutoRecall: false, explicitUserHistoryRequest: false },
      { management: false },
    );
    assert.equal(explicit.diagnostics.status, 'degraded');
    assert.equal(explicit.diagnostics.degradationCategory, 'network');
    assert.ok(explicit.result.items.some((i) => i.memoryId === ids.city), '故障时基础检索照常');

    const recall = await rt.runEntrance('auto_recall', '我现居哪个城市', (retrieval) => {
      const req = parseContextRequest({
        sourceId: SRC, conversationId: CONV, turnKey: 't9', requestKey: 'r9',
        mode: 'tool', userText: '我现居哪个城市',
      });
      return planWithCache(c.db, c.store, new PlanCache(), req, NOW, {
        ...(retrieval !== undefined ? { retrieval } : {}),
      });
    });
    assert.equal(recall.diagnostics.status, 'degraded');
    assert.ok(recall.result.planId.length > 0, '故障时召回计划照常生成');

    // 超时：慢 Provider 超过 queryTimeoutMs 预算降级（不拖住入口）。
    provider.fail = 'slow';
    const t0 = Date.now();
    const prep = await rt.prepareEntrance('explicit_query', '杭州这座城市怎么样');
    assert.equal(prep.diagnostics.status, 'degraded');
    assert.ok(Date.now() - t0 < 450, '入口不得被慢 Provider 拖住');
    provider.fail = 'none';
    rt.stop();
  });
});

/* ---------------- HTTP 管理入口 + 待确认诊断 ---------------- */

type TestHttp = {
  base: string;
  secrets: { adapterToken: string; ownerToken: string };
  stop: () => Promise<void>;
};

async function startHttp(
  c: Core,
  deps: {
    embeddingRuntime?: EmbeddingRuntime;
    createRepairBackup?: () => ReturnType<typeof createOnlineDbBackup>;
  },
): Promise<TestHttp> {
  const paths = pathsOf(resolveConfig({ dataRoot: c.root, port: 8799 }));
  ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const server = createHttpServer({
    db: c.db,
    store: c.store,
    blobs: c.blobs,
    logger: new Logger(paths.logsDir),
    runtime: {
      instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: c.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: c.root, port: 0,
    },
    secrets,
    pragmas: c.pragmas,
    sqlSha256: c.sqlSha256,
    onStop: () => server.close(),
    ...deps,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    base: `http://127.0.0.1:${port}`,
    secrets,
    stop: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('M32E-07 HTTP Embedding 管理入口：鉴权/status/stats/probe/enable-disable/rebuild/sync', async () => {
  await withCoreAsync(async (c) => {
    seedFacts(c);
    const configFile = join(c.root, 'config.json');
    writeFileSync(configFile, JSON.stringify({ port: 8766 }));
    const provider = new MockProvider();
    const rt = makeRuntime(c, provider, { configFile });
    rt.start();
    assert.equal(await rt.whenIdle(), true);
    const http = await startHttp(c, { embeddingRuntime: rt });
    try {
      const owner = http.secrets.ownerToken;
      const adapter = http.secrets.adapterToken;

      const unauth = await call(http.base, adapter, 'GET', '/v1/admin/m32/embedding/status');
      assert.equal(unauth.status, 401, 'adapter 凭据不得访问管理入口');

      const status = await call(http.base, owner, 'GET', '/v1/admin/m32/embedding/status');
      assert.equal(status.status, 200);
      assert.equal(status.json.data.enabled, true);
      assert.equal(status.json.data.indexEntries, 5);
      assert.equal(status.json.data.modelQuality, 'NOT_RUN_MODEL');

      // 明确查询经 HTTP 增广。
      const search = await call(http.base, adapter, 'POST', '/v1/memory/search', {
        query: '随身终端的款式', limit: 10,
      });
      assert.equal(search.status, 200);
      assert.ok(search.json.data.items.some((i: { text: string }) => i.text.includes('iQOO')));

      const stats = await call(http.base, owner, 'GET', '/v1/admin/m32/embedding/stats');
      assert.equal(stats.status, 200);
      assert.ok(stats.json.data.providerCalls > 0);
      assert.ok(stats.json.data.entrances.explicit_query.calls >= 1);

      // probe 显式触发才调用。
      const callsBeforeProbe = provider.calls.length;
      const probe = await call(http.base, owner, 'POST', '/v1/admin/m32/embedding/probe', {});
      assert.equal(probe.status, 200);
      assert.equal(probe.json.data.ok, true);
      assert.equal(provider.calls.length, callsBeforeProbe + 1);

      const sync = await call(http.base, owner, 'POST', '/v1/admin/m32/embedding/sync', {});
      assert.equal(sync.status, 200);
      assert.equal(sync.json.data.total, 5);

      const rebuild = await call(http.base, owner, 'POST', '/v1/admin/m32/embedding/rebuild', {});
      assert.equal(rebuild.status, 200);
      assert.equal(await rt.whenIdle(), true);
      assert.equal((rt.status() as { indexEntries: number }).indexEntries, 5);

      // disable 后 probe 零调用；enable 带明文 apiKey 被拒绝且不落盘。
      const disable = await call(http.base, owner, 'POST', '/v1/admin/m32/embedding/disable', {});
      assert.equal(disable.status, 200);
      assert.equal(disable.json.data.status.enabled, false);
      const callsAfterDisable = provider.calls.length;
      const probeOff = await call(http.base, owner, 'POST', '/v1/admin/m32/embedding/probe', {});
      assert.equal(probeOff.json.data.status, 'off');
      assert.equal(provider.calls.length, callsAfterDisable, '禁用后零调用');

      const enable = await call(http.base, owner, 'POST', '/v1/admin/m32/embedding/enable', {
        config: { apiKey: 'plaintext-must-not-persist', queryTimeoutMs: 2500 },
      });
      assert.equal(enable.status, 200);
      assert.equal(enable.json.data.persisted, true);
      assert.ok(enable.json.data.status.issues.some((i: string) => i.includes('apiKey 明文禁止')));
      const written = readFileSync(configFile, 'utf8');
      assert.ok(!written.includes('plaintext-must-not-persist'), '明文密钥不得落盘');
      const parsed = JSON.parse(written) as { embedding: { enabled: boolean; queryTimeoutMs: number } };
      assert.equal(parsed.embedding.enabled, true);
      assert.equal(parsed.embedding.queryTimeoutMs, 2500);
      assert.equal(await rt.whenIdle(), true);
    } finally {
      await http.stop();
      rt.stop();
    }
  });
});

test('M32E-08 HTTP 待确认诊断：diagnose/preview 只读、decision 查询、repair confirm+强制备份', async () => {
  await withCoreAsync(async (c) => {
    // 上海同义待确认（固定关联 rev1）。
    const ids = ingestBatch(c.db, c.store, parseBatch(batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'p1', text: '我住在上海', actor: 'human', occurredAtMs: NOW - 86400000 }),
      envelope(SRC, CONV, { eventKey: 'p2', text: '我现居上海', actor: 'human', occurredAtMs: NOW }),
    ]))).committed.map((x) => x.eventId as number);
    const cand = (over: Partial<MemoryCandidate> & { subjectKey: string; text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate => ({
      action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      keywords: [], evidence: 'explicit', reason: 'm32e-test', ...over,
    } as MemoryCandidate);
    const a = commitCandidates(c.db, c.store, [cand({
      subjectKey: 'city', text: '用户住在上海',
      sources: [{ eventId: ids[0]!, quote: '我住在上海', role: 'direct' }],
    })], { allowedEventIds: new Set(ids), nowMs: NOW })[0]!;
    const b = commitCandidates(c.db, c.store, [cand({
      subjectKey: 'city', text: '用户现居上海',
      sources: [{ eventId: ids[1]!, quote: '我现居上海', role: 'direct' }],
    })], { allowedEventIds: new Set(ids), nowMs: NOW })[0]!;
    assert.equal(b.result, 'review');
    const pendingId = b.memoryId!;
    assert.ok(getMemory(c.db, a.memoryId!) !== undefined);

    const backupsDir = join(c.root, 'backups');
    const http = await startHttp(c, {
      createRepairBackup: () => createOnlineDbBackup(c.db, backupsDir, 'm32-pending-repair'),
    });
    try {
      const owner = http.secrets.ownerToken;
      const adapter = http.secrets.adapterToken;
      const scopeQ = 'scope=global&scopeId=*';

      assert.equal((await call(http.base, adapter, 'GET', `/v1/admin/m32/pending/diagnose?${scopeQ}`)).status, 401);
      assert.equal((await call(http.base, owner, 'GET', '/v1/admin/m32/pending/diagnose')).status, 400,
        '不指定作用域不得默认全库扫描');

      const diagnose = await call(http.base, owner, 'GET', `/v1/admin/m32/pending/diagnose?${scopeQ}`);
      assert.equal(diagnose.status, 200);
      assert.ok(diagnose.json.data.scannedPendings >= 1);

      const preview = await call(http.base, owner, 'GET', `/v1/admin/m32/pending/preview?${scopeQ}`);
      assert.equal(preview.status, 200);
      assert.ok(Array.isArray(preview.json.data.actions));
      assert.ok(Array.isArray(preview.json.data.needsReview));

      const decisionBefore = await call(http.base, owner, 'GET', `/v1/admin/m32/pending/decision?memoryId=${pendingId}`);
      assert.equal(decisionBefore.status, 200);
      assert.equal(decisionBefore.json.data.decision, null, '未确认时决定为空');
      assert.equal((await call(http.base, owner, 'GET', '/v1/admin/m32/pending/decision?memoryId=nope')).status, 404);

      // repair 门禁：无 confirm / backup=false 均拒绝且不产生备份。
      const noConfirm = await call(http.base, owner, 'POST', '/v1/admin/m32/pending/repair', {
        scope: 'global', scopeId: '*',
      });
      assert.equal(noConfirm.status, 400);
      const noBackup = await call(http.base, owner, 'POST', '/v1/admin/m32/pending/repair', {
        scope: 'global', scopeId: '*', confirm: true, backup: false,
      });
      assert.equal(noBackup.status, 400);
      assert.ok(!existsSync(backupsDir) || readdirSync(backupsDir).length === 0,
        '被拒绝的修复不得产生备份或写库');

      // 确认待确认后 decision 可查。
      const confirm = await call(http.base, owner, 'POST', '/v1/admin/m31/pending/confirm', {
        memoryId: pendingId, decision: 'append_evidence',
      });
      assert.equal(confirm.status, 200);
      const decisionAfter = await call(http.base, owner, 'GET', `/v1/admin/m32/pending/decision?memoryId=${pendingId}`);
      assert.equal(decisionAfter.json.data.decision, 'append_evidence');
      assert.equal(decisionAfter.json.data.targetRef.memoryId, a.memoryId);

      // repair 成功：强制备份文件真实存在，报告含 backupRef。
      const repair = await call(http.base, owner, 'POST', '/v1/admin/m32/pending/repair', {
        scope: 'global', scopeId: '*', confirm: true,
      });
      assert.equal(repair.status, 200, JSON.stringify(repair.json));
      assert.ok(typeof repair.json.data.backup.backupRef === 'string');
      assert.ok(repair.json.data.backup.bytes > 0);
      assert.ok(existsSync(join(backupsDir, repair.json.data.backup.backupRef)),
        '修复前备份文件必须真实落盘');
      assert.ok(Array.isArray(repair.json.data.actions));
    } finally {
      await http.stop();
    }

    // 备份入口未配置：修复拒绝（强制备份不可跳过）。
    const http2 = await startHttp(c, {});
    try {
      const repair = await call(http2.base, http2.secrets.ownerToken, 'POST', '/v1/admin/m32/pending/repair', {
        scope: 'global', scopeId: '*', confirm: true,
      });
      assert.equal(repair.status, 501);
      const status = await call(http2.base, http2.secrets.ownerToken, 'GET', '/v1/admin/m32/embedding/status');
      assert.equal(status.json.data.mounted, false);
      assert.equal(status.json.data.enabled, false);
    } finally {
      await http2.stop();
    }
  });
});
