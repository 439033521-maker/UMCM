# 架构文档

> 状态：首版 RC `v0.1.0-rc.1`（Pre-release）。本文描述 HF29 基线（内部版本
> `2.3.0-s5-m4.4-realbehavior-rework3-hotfix29`，schema008）的真实实现边界，
> 不承诺未实现能力。

## 总览

```text
┌─────────────┐  工具调用    ┌──────────────────┐  HTTP 127.0.0.1   ┌──────────────┐
│ 宿主 Agent   │◀────────────▶│ Adapter（宿主插件）│◀─────────────────▶│ Core         │
│ （前台模型）  │  Skill 指导   │ 事件采集/工具注册   │  bearer token     │ 确定性治理    │
└─────────────┘              └──────────────────┘                    └──────┬───────┘
      宿主会话事件 ────────────────▶ 摄入批次 / ACK                            │
                                                                        SQLite schema008
                                                                        + 附件 CAS（文件）
```

三层职责严格分离：

- **前台 Agent** 做语义判断：是否需要旧记忆、什么值得长期保存、是更正还是变化、
  是否满足归纳条件。它不直接写数据库，只能经 Adapter 工具调用 Core。
- **Adapter** 做宿主接入：采集会话事件并可靠摄入、注册工具、构造可信调用者上下文、
  执行宿主侧授权策略（如 writePolicy）。它不建第二库、不授予权限。
- **Core** 做确定性治理：证据核验、身份/版本/关系/资格判定、权限与作用域、
  时间边界、事务落盘与回执。语义相似只发现候选，不决定事实有效性。

官方 Skill（`skill/umcm-memory-management/SKILL.md` + 7 份 references）是给前台
Agent 的决策指导，不是运行时代码路径；工具注册成功不等于原生 Skill 正文已加载，
加载状态须如实区分（见 adapter-guide）。

## 为什么由前台 Agent 维护记忆

- 正在交互的 Agent 拥有当轮语境，能判断"这条信息对未来是否有复用价值"，
  且其判断与用户任务在同一轮完成，不需要第二模型重复读一遍对话。
- **默认无独立后台模型**：不另起后台提取器、不常驻 Agent、不隐藏模型调用、
  不要求每轮强制巡检或调用工具；召回充分即停、低价值不写。
- 旧可选后台提取是既有能力、默认关闭，非主路径；未启用 /
  `workerState=paused_no_model` 是纯前台运行的预期状态
  （status 以 `extraction.interpretation=expected_foreground_only` 说明），
  不阻塞前台写入/归纳/维护，积压如实计数、不伪造静稳。
- 可选 Embedding 同理默认关闭（`embedding.enabled=false`），是可重建的派生索引，
  不是事实权威，也不构成前台维护的前置条件。

## 数据模型：四层与治理对象

| 层 | 内容 | 关键性质 |
|---|---|---|
| 原始对话 | 摄入事件（kind/actor/phase、原文 raw + text、附件引用）、会话游标与覆盖 | 原文不可变；更正不改原文；可精确检索与回读（text/raw/context） |
| 事实记忆 | fact/preference/decision/constraint/experience，带 scope、版本链、有效区间、证据引用 | 更正/变化产生新版本（旧版记 erroneous/superseded）；历史事实不作当前事实 |
| 历史/临时 | 有界有效区间的临时例外、已过期/被取代版本、as-of 时点查询 | 区间与未知严格区分；临时例外不误合并为长期事实 |
| pending（待确认） | 矛盾、歧义、缺来源等未决候选与冲突 | 不并列 active、不静默覆盖受保护事实；解决须精确匹配目标与区间 |
| 归纳（Observation） | 多独立来源派生的高层认知，带来源 claim、依赖链接与维护队列 | 证据约束的派生认知，非第二知识库；来源变化同步降级资格 |

治理要点：

- **证据**：记忆写入须引用真实已摄入事件（eventId + quote + role：
  direct/support/correction）；待摄入不伪造证据。归纳来源的 claim 与普通事实
  claim 是两套合同，不混用。
- **明确控制**：用户明确的记住/更正/遗忘等控制走受保护路径，授权由真人原文产生，
  关键词片段、跨目标借字段、借授权新建都不构成权限；拒绝即终止，不换工具绕过。
- **自主维护**：稳定事实、变化与纠正可在无"记住"触发词时由前台自主记录
  （协作/Observation 开关开启且协议允许时）；`user_confirmed` 等受保护事实
  不被自主写入静默覆盖。
- **遗忘/撤销**：走既有控制与所有者权限；retire 仅停用，永久删除不在模型权限内，
  单事件物理删除是所有者离线操作（CLI `erase-event`，独占锁）。

## 事务、权限、作用域与时间边界

- **事务**：写入在 Core 单事务内核验并落盘，含候选集合在预筛—判定—事务三处一致、
  来源变化同事务降级归纳资格、幂等回执与请求指纹；失败不留半成品，
  结构校验在写事务/幂等消费之前。
- **凭据分离**：`adapterToken`（Adapter 日常摄入/查询）与 `ownerToken`
  （所有者管理：controls、grants、doctor、export、stop、实体/Embedding 管理等）
  分离存于数据根 `secrets.json`（0600）；可选 `hostToken` 仅在运维显式配置时
  启用可信宿主签发入口，缺省不可用。Core 只绑定 `127.0.0.1`。
- **可信调用者**：模型自报 sourceId/conversationId 不构成授权。可信 caller 来自
  adapterToken + 服务端 `sourceBindings.adapterSourceId` 绑定 + 会话/项目真实记录；
  无绑定或上下文缺失时非 global 治理 fail closed，global 合法旧接口与普通显式读保持。
- **作用域**：记忆 scope 为 `global`（scopeId 必须 `*`）/ `project` / `conversation`；
  跨作用域读写受 scope-access 与 grants 约束，越权读写被拒绝。
- **时间**：事实带有效区间（validFrom/validTo，未知与明确不同严格区分）；
  历史/临时/计划状态不冒充当前；召回计划有身份与修订校验（PLAN_STALE/PLAN_EXPIRED）；
  数据库恢复代次（restoreEpoch）变化后旧映射作废、须重新对账（EPOCH_MISMATCH 可重试）。
- **注册代际**：来源注册支持条件登记（registration token CAS + attemptId 精确重放），
  Core 重启/恢复后 Adapter 重新登记；迟到旧登记不能覆盖新登记（见 adapter-guide）。

## 工具暴露：A-full 正式，B-lazy 实验

同一套工具 definitions 两种暴露方式，Adapter 启动时固定：

- **A-full（`exposureStrategy: full`，唯一正式）**：全部实际启用工具直接注册。
  基础工具：`context_lookup`、`memory_search`、`history_search`、`history_read`、
  `memory_update`、`task_list`、`task_get`、`task_update`、`project_list`、
  `project_bind`、`umcm_status`；协作开启时另有 `memory_manage`/`memory_evidence`/
  `memory_detail`，Observation 本地开启时另有 `memory_observation`
  （执行前经 Core capabilities 协商）。
- **B-lazy（`exposureStrategy: lazy`，实验、默认禁用）**：常驻入口 + `umcm_tools`
  loader 按 Agent 按需加载。已知自然维护缺口（如 G5A 自然写入不稳定），
  不承诺与 A-full 等价；首版不继续优化 B，仅隔离其对默认 A 的污染风险。

独立开关互不合并：`collaborativeEnabled`、`observationEnabled`、
`memorySkillEnabled`（仅切换工具短指导文案）、`writePolicy`（deny/human_turn）、
`historyOriginalPolicy`、Embedding——任一开关不提升其他权限。

## 存储与生命周期

- SQLite schema008，migrations 001–008 冻结；新版本数据库拒绝旧程序写入；
  无逆向迁移，回滚靠升级前备份（见 install.md）。
- Core 以 flock 持锁单实例运行；`stop` 只停已核实本实例；停机进入 STOPPING 后
  除幂等 stop 外拒绝新工作（503 CORE_NOT_READY），排空依据真实业务任务。
- 日志不记录正文与密钥；原始历史、附件与记忆证据按版本体系保存，
  不修改宿主持久化历史。
- 跨 OS 进程/不同 JS 运行域共用同一状态目录不承诺；旧版升级须先退出旧引擎，
  Core 与 Adapter 两端同升。
