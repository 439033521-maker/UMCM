---
title: UMCM 可选 Embedding 配置与运行说明（S5-M3.2）
summary: 默认关闭、用户主动启用的通用 Embedding API（OpenAI 兼容）接线：配置、密钥引用、四入口调度、管理 HTTP 入口、降级与限制；真实模型语义质量 NOT_RUN_MODEL。
---

# 可选 Embedding 配置与运行说明（S5-M3.2）

## 1. 定位

Embedding 是**可选增强**，不是基础能力的依赖：

- **默认关闭**：未显式启用时零调用、零常驻（无定时器）、零网络，
  自动召回 / 明确记忆查询 / 提取前相关检索 / 重复候选发现完全走既有路径。
  `embedding=false` 是合法的 M4 纯前台主运行条件，不是故障，
  不得新增 embedding 服务作为前台记忆/归纳/维护的前置要求。
- 用户主动启用并配置通用 Embedding API（OpenAI 兼容风格，
  `POST {baseUrl}/embeddings`）后，查询向量在事务外异步预计算，
  版本级候选注入统一候选引擎，经权威库复验（revision / 内容指纹 /
  模型身份 / 资格 / 抑制）与无词汇重合准入后才可能影响结果。
- 派生索引是独立文件（默认 `<dataRoot>/state/embedding-index.bin`），
  **非事实权威**：可重建、丢失不丢记忆；删除/抑制的事实不会借索引复活。
- 任何失败（超时 / 网络 / 鉴权 / 限流 / 维度不一致 / 索引损坏等）
  都降级回基础路径，不阻断查询、管理与摄入。
- **真实模型语义质量：`NOT_RUN_MODEL`**。本交付只验证工程链路
  （mock / 本地哈希 Provider）；准入阈值缺省值基于本地哈希分布，
  不可迁移到真实模型，须用 `scripts/eval/m32-embedding-model-eval.mjs`
  的分布报告重新校准后经 `embedding.admission` 注入。
- 不假设聊天接口支持 embedding：能力以显式 probe（见 §5）或首次
  真实调用结果为准。

## 2. 配置方式

### 2.1 配置文件（`<dataRoot>/config.json` 的 `embedding` 段）

新安装的 config.json 含 `"embedding": { "enabled": false }`。启用示例：

```json
{
  "embedding": {
    "enabled": true,
    "providerId": "openai-compatible",
    "baseUrl": "https://api.example.com/v1",
    "model": "text-embedding-example",
    "modelVersion": "text-embedding-example",
    "apiKeyRef": "env:UMCM_EMBEDDING_API_KEY",
    "dimension": 1024,
    "timeoutMs": 8000,
    "maxBatch": 64,
    "queryTimeoutMs": 3000,
    "candidateLimit": 50,
    "persistIntervalMs": 60000
  }
}
```

字段说明：

| 字段 | 说明 | 缺省 |
|---|---|---|
| `enabled` | 用户主动启用开关 | `false`（默认关闭） |
| `providerId` | Provider 标识（索引身份的一部分） | `openai-compatible` |
| `baseUrl` | API 根，请求 `POST {baseUrl}/embeddings` | —（启用必填） |
| `model` / `modelVersion` | 模型名 / 版本（索引身份） | — / 同 model |
| `apiKeyRef` | **只接受** `env:VAR_NAME` 引用 | 无（无鉴权端点可省略） |
| `dimension` | 期望维度；0/省略 = 首次返回锁定 | 0 |
| `timeoutMs` | 单次 Provider 请求超时 | 8000 |
| `maxBatch` / `maxBatchChars` / `maxTextChars` | 批量条数 / 批量字符 / 单条字符上限 | 64 / 120000 / 8000 |
| `queryPrefix` / `documentPrefix` | 部分模型需要的 query/document 前缀 | 空 |
| `indexPath` | 派生索引路径（相对路径以 dataRoot 为基准） | `state/embedding-index.bin` |
| `cacheCapacity` / `maxRetries` | 查询向量缓存条数 / 索引任务重试上限 | 512 / 2 |
| `queryTimeoutMs` | 单次入口查询的外部预算（超时降级） | 3000 |
| `candidateLimit` | 每入口预计算候选上限 | 50 |
| `processMaxItems` / `processMaxMs` | 每轮增量索引有界预算 | 256 / 30000 |
| `persistIntervalMs` | 周期落盘间隔；0 = 只在队列排空/关闭时落盘 | 60000 |
| `duplicateQueryLimit` | 重复发现每轮最多查询的记忆条数 | 50 |
| `admission` | 无词汇重合准入阈值 `{floor,noOverlapFloor,minGap,minZScore}` | 内置缺省（见 §1 警示） |

配置错误（非法字段、明文密钥等）只记录 issue 并让 Embedding
降级/关闭，**不阻断 Core 启动与基础能力**；issue 可在状态入口查看。

### 2.2 密钥纪律

- **apiKey 只经环境变量**：`apiKeyRef: "env:VAR_NAME"` 在调用时解析；
  配置文件中的明文 `apiKey` 或字面量 `apiKeyRef` 一律拒绝。
- 密钥不落盘、不入日志/诊断/状态响应；状态只显示 `apiKeyRef` 引用名。
- 启用 Embedding 意味着记忆规范文本（subject/keywords/正文）与查询文本
  会发送到你配置的服务地址。只配置你信任的端点；本地/自托管端点亦可。

### 2.3 环境变量（覆盖配置文件）

`UMCM_EMBEDDING_ENABLED`（1/0）、`UMCM_EMBEDDING_BASE_URL`、
`UMCM_EMBEDDING_MODEL`、`UMCM_EMBEDDING_MODEL_VERSION`、
`UMCM_EMBEDDING_PROVIDER_ID`、`UMCM_EMBEDDING_DIMENSION`、
`UMCM_EMBEDDING_TIMEOUT_MS`、`UMCM_EMBEDDING_MAX_BATCH`、
`UMCM_EMBEDDING_QUERY_TIMEOUT_MS`、`UMCM_EMBEDDING_INDEX_PATH`、
`UMCM_EMBEDDING_API_KEY`（密钥本体，仅进程环境）、
`UMCM_EMBEDDING_API_KEY_ENV`（存放密钥的环境变量名）。

## 3. 运行时行为

- 启动（启用时）：加载派生索引（损坏/不兼容不阻启动，标记重建）→
  与权威库对账（删除/抑制/版本变化清出，缺失/变化入队）→
  有界异步处理队列 → 周期落盘。
- 增量：记忆创建/修订/删除/抑制/待确认确认/重复治理/提取提交后，
  异步入队或移除；网络等待不在写事务内，不阻塞摄入与写入回执。
- 模型切换：旧索引不再检索（不混模型/维度），新索引对账重建，
  重建期间部分可用，覆盖率见状态入口。
- 四入口统一调度：自动召回、明确记忆查询、提取前相关检索、
  重复候选发现均走预计算注入；外部耗时与 Core 耗时分别记录
  （`stats.entrances`）。明确查询的 Embedding 补充项排在基础结果
  之前（两路分数不可比，不做伪排序），截断时丢弃分页游标。
- 重复发现：Embedding 只发现候选，相似不等于等价；
  `preview.autoMerge` 恒为 false，须经事实关系确认后治理。

## 4. 管理 HTTP 入口（owner 凭据）

| 方法与路径 | 说明 |
|---|---|
| `GET /v1/admin/m32/embedding/status` | 启用/配置/覆盖/降级状态（零调用） |
| `GET /v1/admin/m32/embedding/stats` | 调用/缓存/失败分类/四入口耗时统计（零调用） |
| `POST /v1/admin/m32/embedding/enable` | 启用；可带 `{"config": {...}}` 非敏感覆盖并写回 config.json |
| `POST /v1/admin/m32/embedding/disable` | 禁用（先落盘，停定时器，零调用） |
| `POST /v1/admin/m32/embedding/rebuild` | 清空检索面并对账重建派生索引 |
| `POST /v1/admin/m32/embedding/sync` | 与权威库对账（增量入队/移除） |
| `POST /v1/admin/m32/embedding/probe` | **显式触发**才调用 Provider（消耗一次额度）；关闭时零调用 |

## 5. 待确认版本一致性诊断入口（owner 凭据）

| 方法与路径 | 说明 |
|---|---|
| `GET /v1/admin/m32/pending/diagnose?scope=&scopeId=&limit=&memoryId=` | 只读诊断（必须指定作用域） |
| `GET /v1/admin/m32/pending/preview?...` | 只读修复预览（将执行的确定性动作 + 待审核项） |
| `GET /v1/admin/m32/pending/decision?memoryId=` | 查询待确认决定记录 |
| `POST /v1/admin/m32/pending/repair` | 确定性修复：必须 `confirm=true`，服务端**强制先做在线 DB 快照备份**（`backups/m32-pending-repair-*.sqlite`，不可跳过；备份失败中止修复） |

修复只执行可确定证明的动作，不可证项保留待审核；修复幂等可重复。

## 6. 限制

- 真实模型语义质量 `NOT_RUN_MODEL`；真实手机/宿主 `NOT_RUN/BLOCKED_HOST`。
- 对账为全量 active 记忆清单比对（增量入队，未变化零调用）；
  超大库的对账内存与时长未做分片优化。
- 明确查询增广只在 owner 管理查询或普通 active 查询时进行；
  带授权凭证 / 非自动召回的查询只走基础路径（不放大权限）。
- 召回计划缓存以 requestKey 为身份：同一 requestKey 的计划不因
  Embedding 候选变化而重算（memory_revision 变化仍使计划失效）。
