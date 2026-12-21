#!/usr/bin/env node
/**
 * S5-M3.2 阶段C V09：真实 Embedding 模型语义质量评测入口。
 *
 * 默认不调用任何外部服务、不消耗额度：无 --run-real 时输出 NOT_RUN_MODEL。
 * 真实运行（须用户授权并主动配置，密钥只从环境读取、永不打印/落盘）：
 *   UMCM_EMBEDDING_BASE_URL=https://api.example.com/v1 \
 *   UMCM_EMBEDDING_MODEL=<embedding-model-id> \
 *   UMCM_EMBEDDING_API_KEY=<key> \
 *   node scripts/eval/m32-embedding-model-eval.mjs --run-real [--dimension 768]
 *
 * 契约验证（无网络，本地确定性哈希向量，仅验评测管线与分布统计）：
 *   node scripts/eval/m32-embedding-model-eval.mjs --contract-check
 *   输出标 CONTRACT_TEST_NOT_MODEL_QUALITY，禁止据此宣称语义质量；
 *   禁止随机/答案向量证质量。阈值建议须在留出集确认后经
 *   RetrievalConfig.embeddingAdmission 注入，本地哈希分布不可迁移真实模型。
 *
 * 配置说明见 scripts/eval/m32-embedding-README.md。
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const {
  EmbeddingService, LocalHashEmbeddingProvider, calibrateEmbeddingThresholds,
} = require(resolve(ROOT, 'dist/src/core/embedding.js'));

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};

/** 改写召回评测集：查询与目标事实低词汇重合；含无答案查询（目标 null）。 */
const DOCS = [
  { id: 'phone', text: 'phone\n主力机\n用户主力手机为 iQOO 15' },
  { id: 'city', text: 'city\n用户现居杭州' },
  { id: 'job', text: 'work\n用户在星云科技担任后端工程师' },
  { id: 'cat', text: 'pet\n用户养了一只叫团子的猫' },
  { id: 'coffee', text: 'coffee\n用户早上喜欢喝美式咖啡' },
  { id: 'allergy', text: 'health\n用户对花生过敏' },
  { id: 'car', text: 'car\n用户的汽车是白色比亚迪汉' },
  { id: 'budget', text: 'project\nUMCM 项目预算上限为五万元' },
  { id: 'deadline', text: 'project\n记忆系统交付截止日期为十二月二十日' },
  { id: 'language', text: 'dev\n用户主要使用 TypeScript 开发' },
];
const QUERIES = [
  { q: '我平时用的那台移动电话是什么型号', target: 'phone' },
  { q: '我现在住在哪个地方', target: 'city' },
  { q: '我的职业和任职单位是什么', target: 'job' },
  { q: '家里那只宠物叫什么名字', target: 'cat' },
  { q: '我晨间偏爱的饮品是什么', target: 'coffee' },
  { q: '我有什么食物不能吃', target: 'allergy' },
  { q: '我的座驾是什么颜色的', target: 'car' },
  { q: '这个工程最多能花多少钱', target: 'budget' },
  { q: '记忆插件最晚什么时候要交', target: 'deadline' },
  { q: '我写代码主要用哪门语言', target: 'language' },
  { q: '我的护照号码是多少', target: null },
  { q: '我上次体检的血压值是多少', target: null },
];

async function runEval(service, label) {
  service.syncAuthoritative(DOCS.map((d) => ({ memoryId: d.id, revision: 1, text: d.text })));
  const report = await service.processQueue();
  if (report.failed.length > 0) {
    return { status: 'EVAL_FAILED', label, failed: report.failed };
  }
  const positiveScores = [];
  const negativeScores = [];
  const noAnswerTopScores = [];
  let recallAt1 = 0;
  let recallAt5 = 0;
  let reciprocalRankSum = 0;
  let answerable = 0;
  const rows = [];
  for (const { q, target } of QUERIES) {
    const prep = await service.prepareQueryCandidates(q, DOCS.length, { minScore: -1 });
    if (prep.status !== 'ready') {
      return { status: 'EVAL_FAILED', label, degradation: prep.degradation };
    }
    const ranked = prep.hits.map((h) => h.memoryId);
    if (target === null) {
      noAnswerTopScores.push(prep.hits[0]?.score ?? 0);
      rows.push({ q, target, top: ranked[0] ?? null, topScore: prep.hits[0]?.score ?? null });
      continue;
    }
    answerable += 1;
    const rank = ranked.indexOf(target);
    if (rank === 0) recallAt1 += 1;
    if (rank >= 0 && rank < 5) recallAt5 += 1;
    if (rank >= 0) reciprocalRankSum += 1 / (rank + 1);
    for (const hit of prep.hits) {
      if (hit.memoryId === target) positiveScores.push(hit.score);
      else negativeScores.push(hit.score);
    }
    rows.push({ q, target, rank: rank + 1, targetScore: prep.hits.find((h) => h.memoryId === target)?.score ?? null });
  }
  return {
    status: label,
    identity: service.identity(),
    docs: DOCS.length,
    queries: QUERIES.length,
    answerable,
    recallAt1: answerable ? recallAt1 / answerable : null,
    recallAt5: answerable ? recallAt5 / answerable : null,
    mrr: answerable ? reciprocalRankSum / answerable : null,
    noAnswerTopScores,
    calibration: calibrateEmbeddingThresholds(positiveScores, negativeScores),
    stats: service.stats(),
    rows,
  };
}

async function main() {
  if (args.includes('--contract-check')) {
    const service = new EmbeddingService({
      provider: new LocalHashEmbeddingProvider({ dimension: 384 }),
      sleep: async () => {},
    });
    const result = await runEval(service, 'CONTRACT_TEST_NOT_MODEL_QUALITY');
    console.log(JSON.stringify({
      ...result,
      modelQuality: 'NOT_RUN_MODEL',
      note: 'local deterministic hash vectors verify pipeline/distribution only; thresholds not transferable to real models',
    }, null, 2));
    return;
  }
  if (!args.includes('--run-real')) {
    console.log(JSON.stringify({
      status: 'NOT_RUN_MODEL',
      modelQuality: 'NOT_RUN_MODEL',
      note: 'no authorized real embedding config; pass --run-real with UMCM_EMBEDDING_BASE_URL/MODEL/API_KEY to evaluate. Engineering loop verified via --contract-check and s5m32-embedding tests (local hash + HTTP mock).',
    }, null, 2));
    return;
  }
  const baseUrl = process.env.UMCM_EMBEDDING_BASE_URL;
  const model = process.env.UMCM_EMBEDDING_MODEL;
  if (!baseUrl || !model) {
    console.log(JSON.stringify({
      status: 'NOT_RUN_MODEL',
      note: 'UMCM_EMBEDDING_BASE_URL / UMCM_EMBEDDING_MODEL missing; refusing to guess endpoints or reuse chat API config',
    }, null, 2));
    return;
  }
  const service = new EmbeddingService({
    config: {
      enabled: true,
      baseUrl,
      model,
      ...(process.env.UMCM_EMBEDDING_MODEL_VERSION
        ? { modelVersion: process.env.UMCM_EMBEDDING_MODEL_VERSION } : {}),
      apiKeyRef: 'env:UMCM_EMBEDDING_API_KEY',
      dimension: Number(argValue('--dimension', '0')) || 0,
      ...(process.env.UMCM_EMBEDDING_QUERY_PREFIX
        ? { queryPrefix: process.env.UMCM_EMBEDDING_QUERY_PREFIX } : {}),
      ...(process.env.UMCM_EMBEDDING_DOCUMENT_PREFIX
        ? { documentPrefix: process.env.UMCM_EMBEDDING_DOCUMENT_PREFIX } : {}),
    },
  });
  const result = await runEval(service, 'REAL_MODEL_EVAL');
  console.log(JSON.stringify({ ...result, modelQuality: 'REAL_MODEL_RUN' }, null, 2));
}

await main();
