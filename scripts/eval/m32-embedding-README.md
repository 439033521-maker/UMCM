# UMCM 可选 Embedding 配置与评测说明（S5-M3.2 阶段C）

Embedding 默认关闭、零调用、零常驻。仅当用户主动启用并配置通用
Embedding API（OpenAI 兼容风格）后才工作；不假设聊天接口支持 embedding，
只调用配置的 `POST {baseUrl}/embeddings` 端点。远程 Provider 会收到被索引
记忆的规范文本与查询文本——启用即表示用户接受该数据流向，务必确认服务商
隐私条款。API Key 用 `env:VAR_NAME` 引用，调用时解析，不落盘、不入日志。

## 配置（EmbeddingConfigInput，见 src/core/embedding.ts）

| 字段 | 说明 | 缺省 |
|---|---|---|
| `enabled` | 用户主动启用开关 | `false` |
| `baseUrl` | API 根，如 `https://api.example.com/v1` | — |
| `model` / `modelVersion` | embedding 模型 id / 版本（版本变化触发索引重建） | — / =model |
| `apiKeyRef` | `env:VAR_NAME` 或字面量（不建议明文落盘） | 无（无鉴权端点） |
| `dimension` | 期望维度；0=首次响应锁定，后续不一致降级 | 0 |
| `timeoutMs` | 单请求超时 | 8000 |
| `maxBatch` / `maxBatchChars` | 单批条数/字符上限，超限自动拆批 | 64 / 120000 |
| `maxTextChars` | 单条截断上限（指纹仍按完整规范文本） | 8000 |
| `queryPrefix` / `documentPrefix` | 模型要求的 query/passage 前缀（如 e5） | 空 |
| `indexPath` | 派生索引文件路径（独立文件，非权威库） | 仅内存 |
| `cacheCapacity` | 有界文本向量缓存条数 | 512 |
| `maxRetries` | 可重试错误（超时/断网/429/部分）重试上限 | 2 |

## 协调层接线（自动召回/明确查询/提取前/重复发现同）

```ts
const service = new EmbeddingService({ config }); // 默认关闭时零调用
service.loadPersisted();                            // 损坏/不兼容自动标记重建
// 摄入/修订/删除后：
service.enqueue([{ memoryId, revision, text: canonicalMemoryText(row) }]);
service.removeMemory(deletedId);
void service.processQueue({ currentStateOf });     // 异步，不进写事务
// 查询前预计算（失败降级回 M3.1，永不抛错）：
const prep = await service.prepareQueryCandidates(queryText, 50);
retrieveCandidates(db, { /* … */, retrieval: {
  embeddingPath: true,
  embeddingCandidates: prep.hits,
  embeddingDegradation: prep.degradation?.category ?? null,
  embeddingIdentity: prep.identity,
  embeddingSuppressionCheck: makeEmbeddingSuppressionCheck(db, store),
}});
```

## 真实模型评测与阈值校准

```bash
# 无授权真实配置时（默认）：输出 NOT_RUN_MODEL，不调用外部服务
node scripts/eval/m32-embedding-model-eval.mjs
# 契约验证（本地哈希向量，仅验管线，标 CONTRACT_TEST_NOT_MODEL_QUALITY）
node scripts/eval/m32-embedding-model-eval.mjs --contract-check
# 真实运行（用户授权后）
UMCM_EMBEDDING_BASE_URL=https://api.example.com/v1 \
UMCM_EMBEDDING_MODEL=<embedding-model-id> \
UMCM_EMBEDDING_API_KEY=<key> \
node scripts/eval/m32-embedding-model-eval.mjs --run-real
```

报告含 recall@1/5、MRR、无答案最高分分布与阈值校准建议。缺省准入阈值
基于本地确定性哈希测试 Provider 分布，**不可迁移真实模型**；真实模型须
以评测分布（并在留出集确认）校准后经 `RetrievalConfig.embeddingAdmission`
注入。禁止随机/答案向量证明语义质量。
