# HTTP API 文档

> 状态：首版 RC `v0.1.0-rc.1`（Pre-release）。端点表由 HF29 基线 `src/transport/http.ts`
> 真实路由提取（API_VERSION=1）。**只承诺已实现接口**；标「内部/实验」的端点
> 随实现演进，不作稳定公开承诺。请求/响应字段以源码合同
> （`src/contracts/*.ts`）为准，本文给最小可执行示例与边界，不逐字段复制 schema。

## 通用约定

- Base URL：`http://127.0.0.1:8766`（默认端口；Core 只绑定 127.0.0.1）。
- 鉴权：`Authorization: Bearer <token>`。两类凭据分离：
  - **adapter**：`adapterToken`，日常摄入/检索/记忆接口；
  - **owner**：`ownerToken`，所有者管理接口（`/v1/admin/*`、controls、实体管理等）。
  - 可选宿主签发入口另用 `x-umcm-host-token` 头，仅运维显式配置 hostToken 时可用。
- 成功响应：`{ "ok": true, "data": … }`（`/health` 例外，直接返回状态对象）。
- 失败响应：`{ "ok": false, "error": { "code", "message", "retryable" } }`。
- 未知字段、非法枚举、缺必填一律 `400 INVALID_INPUT` 精确到字段，不静默降级；
  未知路由/方法 `404 NOT_FOUND`。停机中除幂等 stop 外返回
  `503 CORE_NOT_READY`（retryable）。
- 写接口不因示例绕开授权：Adapter 侧 `writePolicy`、Core 侧作用域/证据/明确控制
  授权仍为权威裁决；模型自报 sourceId/conversationId 不构成授权（见 architecture.md）。
- 部分响应带证明头（`x-umcm-instance-id` 等），只在实际完成对应校验的路径产生；
  旧客户端可忽略。

### 错误码（`src/contracts/errors.ts` 唯一决定 HTTP 状态与 retryable）

| code | HTTP | retryable | code | HTTP | retryable |
|---|---:|---|---|---:|---|
| INVALID_INPUT / INVALID_HASH | 400 | 否 | PAYLOAD_TOO_LARGE | 413 | 否 |
| UNAUTHORIZED | 401 | 否 | BUDGET_EXHAUSTED / QUEUE_BUSY | 429 | 是 |
| NOT_FOUND / ATTACHMENT_MISSING | 404 | 否 | STORE_UNAVAILABLE / CORE_NOT_READY | 503 | 是 |
| OPERATION_CONFLICT / CHECKPOINT_CONFLICT / TASK_CONFLICT / PLAN_STALE / PLAN_EXPIRED / USAGE_CONFLICT / LOCK_HELD | 409 | 否 | CAPABILITY_UNSUPPORTED | 501 | 否 |
| EPOCH_MISMATCH | 409 | 是（重新对账后） | ATTACHMENT_QUOTA / STORAGE_FULL | 507 | 否 |
| API_VERSION_UNSUPPORTED | 426 | 否 | ARCHIVE_CORRUPT / INTERNAL | 500 | 否 |

## 端点表

读写列：R=只读，W=写（含产生回执/账本的 POST 查询类已注明）。鉴权列为最低要求。

### 运行与来源

| 方法 / 路径 | 用途 | 读写 | 鉴权 |
|---|---|---|---|
| GET `/health` | 运行状态、apiVersion、instanceId、ready、sourceRegistrationCasV1 | R | 免鉴权 |
| GET `/v1/status` | 覆盖、队列（含旧可选提取状态与 explanation）、冲突、存储、实例身份 | R | adapter |
| POST `/v1/sources/register` | 注册来源（sourceId/host/profile；可选条件登记 registration） | W | adapter |
| GET `/v1/sources/registration-state?sourceId=…` | 登记状态只读查询（单参数；不分配记录） | R | adapter |

### 原始事件与历史

| 方法 / 路径 | 用途 | 读写 | 鉴权 |
|---|---|---|---|
| POST `/v1/events` | IngestBatch 摄入（≤64 事件/批），提交后 ACK 回执 | W | adapter |
| PUT `/v1/events/import` | 单条大事件显式导入（≤64 MiB，流式 SHA-256 校验） | W | adapter |
| GET `/v1/events/checkpoint?sourceId=…&conversationId=…` | 会话游标与覆盖 | R | adapter |
| PUT `/v1/attachments/{eventId}` | 附件 CAS 写入 | W | adapter |
| GET `/v1/attachments/{eventId}` | 附件读取 | R | adapter 或 owner |
| POST `/v1/history/search` | 历史精确检索、原文核对、分页与覆盖 | R | adapter |
| POST `/v1/history/read` | 原文回读 text/raw/context | R | adapter |

事件合同要点（`src/contracts/events.ts`）：信封 `v:1`，必填 sourceId、conversationId、
eventKey、kind（user_message/assistant_message/tool_call/tool_result/turn_end/
compaction/usage/host_other）、actor、phase、rawEncoding
（source_bytes/canonical_json）、rawBase64、rawSha256（解码字节 SHA-256）、nativeType；
批次必填 batchId、mode（live/backfill/historical_import），可选 checkpoint/checkpointBase。
ACK 回执含 `committed[]`（status: new/duplicate/suppressed/conflict）、dbId、
restoreEpoch、checkpointStatus、archiveCoverage——去重与恢复语义见 adapter-guide。

### 召回与记忆

| 方法 / 路径 | 用途 | 读写 | 鉴权 |
|---|---|---|---|
| POST `/v1/recall` | 生成召回计划 ContextPlan（只读快照） | R | adapter/owner |
| POST `/v1/context/validate` | 校验计划身份与记忆修订 | R | adapter/owner |
| POST `/v1/context/feedback` | 记录计划应用反馈（账本） | W | adapter/owner |
| POST `/v1/memory/search` | 记忆检索（query 必填；limit 1–100 默认 20） | R | adapter/owner |
| POST `/v1/memory/update` | 显式 create/revise/forget/release（明确控制路径） | W | adapter/owner（受授权治理） |
| GET `/v1/memory/capabilities` | 协作/Observation 等能力协商 | R | adapter/owner |
| POST `/v1/memory/manage` | 协作式自主维护（collaborative 开启时） | W | adapter/owner |
| POST `/v1/memory/manage/receipt` | 协作回执查询/重放 | R | adapter/owner |
| POST `/v1/memory/evidence` | 目标记忆证据原文取证 | R | adapter/owner |
| POST `/v1/memory/detail` | 记忆详情（版本/关系，viewId 分页） | R | adapter/owner |
| POST `/v1/memory/observation/{action}` | 归纳：candidates/detail/maintenance/submit 等 action | R/W | adapter/owner |
| GET `/v1/memory/controls` | 遗忘控制列表（不含被删正文） | R | owner |
| POST `/v1/memory/governance-write/v1` | 版本化治理写入口 | W | 内部（Adapter 专用合同） |
| POST `/v1/memory/identity-resolve/v1` | 窄只读身份解析（候选唯一性证明） | R | 内部（Adapter 专用合同） |

记忆 scope：`global`（scopeId=`*`）/ `project` / `conversation`。
`memory/search` 可选 topicHints（≤8）、projectId、conversation、status
（active/superseded/expired/review）、cursor、explicitGrantId 等；
未知字段拒绝。Observation `maintenance` 含 status/foreground/diagnostics/run/
rescan/legacy_register 模式；旧 Core 不支持时明确不可用，不伪造空队列。

### 项目、任务、用量

| 方法 / 路径 | 用途 | 读写 | 鉴权 |
|---|---|---|---|
| GET `/v1/projects` / POST `/v1/projects` | 项目列表 / 写入 | R / W | adapter/owner |
| GET `/v1/tasks` / POST `/v1/tasks` / GET `/v1/tasks/{id}` | 任务列表 / 写入 / 详情 | R / W / R | adapter/owner |
| POST `/v1/usage` | 用量记录写入 | W | adapter/owner |
| GET `/v1/usage` / GET `/v1/usage/summary` | 用量列表 / 按逻辑请求汇总 | R | owner |

### 所有者管理（内部运维面，不作稳定公开承诺）

| 方法 / 路径 | 用途 | 读写 |
|---|---|---|
| POST `/v1/admin/stop` | 幂等停机（CLI stop 使用） | W |
| POST `/v1/admin/doctor` | 自检 | R |
| GET `/v1/admin/ops` | 运维摘要 | R |
| POST `/v1/admin/coverage` | 显式设置会话覆盖 | W |
| POST `/v1/admin/export` | 事件 JSONL 流式导出（完成 trailer 校验） | R |
| POST/GET `/v1/admin/grants`、POST `/v1/admin/grants/revoke` | 显式查阅授权签发/列表/撤销 | W/R |
| POST `/v1/grants/host` | 可信宿主签发（需 hostToken，未配置不可用） | W |
| GET `/v1/admin/controls/scope-expansions`、POST `/v1/admin/controls/resolve-scope` | 歧义控制作用域扩展/确认 | R/W |
| GET `/v1/admin/extract/runs`、POST `/v1/admin/extract/retry`、POST `/v1/admin/extract/run` | 旧可选后台提取（默认关闭） | R/W |
| `/v1/admin/m21/*` | as-of/version-states/conflicts/provenance/recall-plans 等治理诊断与处置 | R/W，内部 |
| `/v1/admin/m32/entities/*` | 实体/别名注册、pending、confirm/reject/revoke、resolve、conflicts、backfill、merges 等 | R/W，内部 |
| `/v1/admin/m32/embedding/*` | 可选 Embedding status/stats/enable/disable/rebuild/sync/probe（默认关闭，实验） | R/W |
| `/v1/admin/m32/pending/*`、`/v1/admin/m31/*` | pending 诊断/修复、duplicates、evidence-consistency 等维护 | R/W，内部 |

普通用户与 Adapter 不应直接依赖内部端点；CLI 已封装常用所有者操作
（`node dist/src/runtime/cli-main.js --help`）。

## 最小 curl 示例

```bash
export UMCM_DATA_ROOT="$HOME/.umcm-data"
TOKEN=$(node -e "console.log(require(process.env.UMCM_DATA_ROOT + '/secrets.json').adapterToken)")

curl -s http://127.0.0.1:8766/health

curl -s -X POST http://127.0.0.1:8766/v1/sources/register \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"sourceId":"demo-1","host":"demo","profile":"default"}'

curl -s "http://127.0.0.1:8766/v1/events/checkpoint?sourceId=demo-1&conversationId=c1" \
  -H "Authorization: Bearer $TOKEN"

curl -s -X POST http://127.0.0.1:8766/v1/memory/search \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"query":"demo","limit":20}'

curl -s http://127.0.0.1:8766/v1/status -H "Authorization: Bearer $TOKEN"
```

事件摄入的完整最小示例（含 rawSha256 计算）见 README「最小示例」，
已在隔离数据目录实跑验证（health/register/events/checkpoint/memory-search）。

## 版本与兼容

- `apiVersion: 1`；信封与批次 `v: 1`。不支持的版本返回
  `426 API_VERSION_UNSUPPORTED`，不降级猜测。
- 条件登记能力以 `/health` 的 `sourceRegistrationCasV1` 与
  registration-state 为准；老 Core 无此字段时 Adapter 不得据网络错误猜测支持。
- 内部端点（如 governance-write/v1、identity-resolve/v1、m21/m31/m32）
  在旧 Core 上为 404；新 Adapter 对依赖它们的操作保守拒绝，不 fallback 到旧路径冒充。
