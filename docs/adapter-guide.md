# Adapter 开发指南

> 状态：首版 RC `v0.1.0-rc.1`（Pre-release）。参考实现为仓库内 `adapter/dsh-go/`
> （DSH Go Cordis 插件，含 `lib/`、`test/` 与 `cordis.plugin.example.yml`）；
> 官方 Skill 为 `skill/umcm-memory-management/`。本文以实际契约为准，
> 不捆绑不存在的宿主集成；未适配宿主按本协议自接，不宣称已兼容。

## 角色与边界

Adapter 把宿主会话事件可靠摄入 Core，并向宿主 Agent 注册记忆工具。
它只使用宿主公开接口，不建第二库、不授予权限、不扩大工具权限、
不注册 system prompt provider、不做请求级自动注入。
凭据只来自插件配置 / tokenFile / 环境变量，绝不写入状态文件、证据文件或工具返回值；
所有网络目标必须是 127.0.0.1 / localhost。

已验证参考基线（`adapter/dsh-go/lib/config.js` 的 S0_BASELINE）：
DSH Go 1.7.0、DSH 0.2.2-rc.1、Cordis 4.1.0。其他宿主/版本未经验证，
`hostVersions` 留空按 unverified 处理，能力握手如实报告。

## 标识：source / session / Agent

| 标识 | 含义 | 规则 |
|---|---|---|
| `sourceId` | 逻辑来源（一个 Adapter 部署/profile） | 为空时生成并持久化到 Adapter 状态文件，之后不再变化；注册后 host/profile 不可变更 |
| `host` / `profile` | 宿主名 / 配置档（如 `dsh-go` / `default`） | 与 sourceId 一同注册，冲突返回 OPERATION_CONFLICT |
| `conversationId` | 宿主会话标识 | 事件与 callerContext 的会话绑定；来自宿主真实会话，不由模型自报 |
| `eventKey` | 来源内事件唯一键 | 与 sourceId+conversationId 共同构成去重身份 |
| Agent 身份 | 宿主给出的执行 Agent | loader/工具只认宿主身份，拒绝模型传入 agentId/sourceId 等参数 |

服务端可信绑定：在 Core 数据根 `config.json` 设置
`sourceBindings: { "adapterSourceId": "<实际 sourceId>" }` 后，
adapterToken + 绑定一致 + 真实 conversationId 的 callerContext 才可信，
跨来源目标取证与非 global 治理才 ready；留空为旧配置兼容（正常启动、旧路径），
空白/非法值不构成绑定且不阻启动。

## 注册与 generation（条件登记）

1. 启动/重连时先 `GET /health` 确认 ready 与 `sourceRegistrationCasV1`，
   再 `GET /v1/sources/registration-state?sourceId=…` 读当前
   coreInstanceId / restoreEpoch / dbId / registrationToken。
2. `POST /v1/sources/register` 携带 `registration`
   （expectedCoreInstanceId、expectedRestoreEpoch、expectedToken、attemptId 等）做
   CAS 条件登记：token 不符、实例/代次不符一律冲突拒绝、零更新；
   同 attemptId + 同指纹精确重放原回执，同 attempt 改 payload 冲突。
3. 来源一旦进入条件模式，旧格式无条件登记被拒绝（迟到覆盖防护）；
   Core 重启、备份恢复或数据根切换后必须重新登记并对账，
   不得沿用旧 registrationToken、eventKey→eventId 映射或游标。
4. 无 registration 字段的 legacy 登记仅兼容未进条件模式的来源；
   新 Adapter 应实现条件登记。

## 事件摄入、去重与 ACK

- 批次 `POST /v1/events`：`v:1`、sourceId、conversationId、batchId、
  mode（live/backfill/historical_import）、events[]（≤64/批；
  参考实现默认 1s 合并窗口、单批超时 2s、失败退避 5–30s，均为配置项）。
- 事件信封字段与上限见 api.md；`rawSha256` 必须与 raw 原文字节一致，
  大事件（>4 MiB）走 `PUT /v1/events/import`（≤64 MiB 流式校验）。
- ACK 回执 `committed[]` 逐条给出 new / duplicate / suppressed / conflict：
  **只有收到 ACK 才推进本地 checkpoint**；duplicate 是成功去重，不是错误；
  conflict 须保留并上报，不得静默丢弃或改 key 重发冒充新事件。
- 回执携带 dbId / restoreEpoch：与本地记录不一致说明数据库已恢复/切换，
  立即作废持久化映射并重新对账（checkpoint 查询 + 补采），
  不得用 PID、启动时间或临时连接推断回滚。
- 覆盖（coverage）如实报告 complete_range / partial / unknown；
  未补采完整的历史不得宣称完整。附件经 CAS 写入并以引用关联事件。

## 失败恢复

- Core 不可达/停机（503 CORE_NOT_READY、连接失败）：有界退避重试，
  队列有界（参考实现默认全局 48 MiB / 每会话 24 MiB 等预算，单条超预算单独导入）；
  不阻塞宿主原生聊天，工具查询有界超时并返回结构化失败。
- `EPOCH_MISMATCH`（409，retryable）：重新登记 + 对账后重试，不原样盲重试。
- 授权类拒绝（UNAUTHORIZED、明确控制被拒）：终止该操作，不换工具/换参数绕过。
- Adapter 状态目录（stateDir）只存 sourceId、ACK checkpoint、覆盖范围与去重指纹，
  不存 Core 数据与凭据；状态损坏/所有权不明时保守恢复，不猜测已摄入。

## 工具注册（A-full 正式）

- **正式模式 `exposureStrategy: full`**：全部实际启用工具经宿主注册接口直接注册。
  模型可见名（句点转下划线）：`context_lookup`、`memory_search`、`history_search`、
  `history_read`、`memory_update`、`task_list`、`task_get`、`task_update`、
  `project_list`、`project_bind`、`umcm_status`；协作开启另加 `memory_manage`、
  `memory_evidence`、`memory_detail`；Observation 本地开启另加 `memory_observation`
  （执行前经 `GET /v1/memory/capabilities` 协商，旧 Core 不支持时明确不可用）。
- **实验模式 `exposureStrategy: lazy`（B-lazy）默认禁用**：常驻入口 + `umcm_tools`
  loader 按 Agent 按需加载，有已知自然维护缺口，不承诺与 A-full 等价；
  新部署不要启用，历史示例中的 lazy 配置不要照抄。
- 模式启动时固定，改动须卸载/重载插件或重启宿主；非法值是明确配置错误，不静默回退
  （lazy 宿主能力不足时的 full fallback 与 cleanup 语义见参考实现 exposure.js，
  属实验路径内部行为）。
- 工具执行构造 callerContext（宿主 session/Agent），不入模型 tool schema；
  业务权限仍由 Core 裁决，加载工具不等于用户授权。

## 关键配置键（参考实现 `lib/config.js` DEFAULTS）

| 键 | 默认 | 说明 |
|---|---|---|
| `coreUrl` | `http://127.0.0.1:8766` | 仅本地地址 |
| `token` / `tokenFile` | null | adapterToken；优先 tokenFile/环境变量，勿入版本管理 |
| `sourceId` / `host` / `profile` | null / `dsh-go` / `default` | 来源标识 |
| `stateDir` | null | Adapter 自有状态目录 |
| `exposureStrategy` | `full` | **正式部署显式写 full**；lazy 为实验 |
| `writePolicy` | `deny` | deny / human_turn；human_turn 须同时给 `writeAuthorizationPhrases`，否则等价 deny |
| `collaborativeEnabled` / `observationEnabled` | false | 独立开关，默认关；Core 所有者策略仍为权威 |
| `memorySkillEnabled` | false | 仅切换工具短指导文案；新部署可显式 true |
| `historyOriginalPolicy` / `explicitGrantId` | `deny` / null | 原件查阅策略与 Core 签发凭证引用 |
| `batchIntervalMs` / `uploadTimeoutMs` / `toolTimeoutMs` | 1000 / 2000 / 2500 | 摄入合并、上传与工具超时 |
| `logLevel` | `info` | debug/info/warn/error/silent |

环境变量覆盖（部分）：`UMCM_CORE_URL`、`UMCM_ADAPTER_TOKEN`、
`UMCM_ADAPTER_TOKEN_FILE`、`UMCM_SOURCE_ID`、`UMCM_HOST`、`UMCM_PROFILE`、
`UMCM_ADAPTER_STATE_DIR`、`UMCM_WRITE_POLICY`、`UMCM_LOG_LEVEL` 等
（完整映射见 config.js 的 ENV_KEYS）。`exposureStrategy` 等启动安全配置
无环境变量覆盖，只能由管理员启动配置设定。

最小 A-full 配置示意（宿主 profile 片段，字段以宿主格式为准）：

```yaml
plugins:
  - name: umcm-dsh-go
    path: ./plugins/umcm-dsh-go
    config:
      coreUrl: http://127.0.0.1:8766
      tokenFile: ~/.umcm/adapter.token
      stateDir: ~/.umcm-adapter
      host: dsh-go
      profile: default
      exposureStrategy: full
      memorySkillEnabled: true
      writePolicy: deny
```

## Skill 加载

- 官方 Skill 九文件：`SKILL.md`、`manifest.json` 与 7 份 references
  （retrieval/write/correction/consolidation/evidence/examples/maintenance-policy）。
- 两条独立通道：宿主原生 Skill 目录加载（Adapter 不能直接关闭）与
  `memorySkillEnabled` 控制的工具短指导（仅切换 context_lookup/memory_search 描述）。
  工具注册成功不等于原生正文已加载；状态须区分
  off_native_confirmed_unloaded / on_native_confirmed_loaded / on_native_unverified，
  无法证实时记未验证，不宣称已加载。
- 安装：九文件按宿主受支持方式放入 Skill 目录，profile 设
  `memorySkillEnabled: true` 后重载/重启；停用短指导设 false 后重载，
  卸载原生 Skill 须经宿主受支持方式移除/禁用并重载，删目录不撤销工具短指导。

## 自接新宿主的最小清单

1. 实现来源注册（条件登记）+ 事件摄入/ACK/checkpoint + 恢复对账；
2. 注册 A-full 工具集，callerContext 由宿主真实会话构造；
3. writePolicy 默认 deny，明确控制授权由真人原文产生；
4. 能力协商走 `/v1/memory/capabilities`，不支持明确报错不伪造；
5. 用合成数据跑通摄入→召回→写入→更正→归纳→证据读回，并验证越权拒绝与原文不变；
6. 在文档中如实标注宿主/模型版本与未验证项，不外推已验证基线。
