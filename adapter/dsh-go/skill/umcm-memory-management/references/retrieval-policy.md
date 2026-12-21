# 检索（Retrieval）

判断门槛见 `../SKILL.md` 三步决策表；本文只展开入口与调用，不另设门槛。

## 选入口

- 综合续接/开放语义问题：`context_lookup`，userText 用真实当前请求并携已知 projectId/taskId，不拼整个历史。
- 单事实核对、写入前查重、查同槽旧事实：`memory_search` 窄查；变化类带 `topicHints` 抽象主题/属性线索，不只查新值词。无命中不等于证明不存在。
- 单条正文/来源/版本详情：`memory_detail`（协作开启已注册时），续读携 viewId，视图失效（stale/restart）丢弃旧 viewId 从头重读；未注册用搜索/续接回执，不调不存在的工具。detail 摘要不是原始证据，取证走 `memory_evidence(targetMemoryId,targetRevision)` 默认 linked_only 精确视图（见证据参考）。
- 逐字原话：已授权 `history_search` 后 `history_read`，四字段（sourceId/conversationId/eventKey/eventId）同属同一条结果原样传入；NOT_FOUND 核对后仍不存在如实说明，不换 ID 轮询。
- 任务/项目：列表/状态类直接 `task_list`（lazy 隐藏一次 loader 后下一步调用），返回标题/状态/revision/进度充分即答，不逐项 `task_get`、不先空查 context_lookup；缺详情/冲突/分页/更新前核验才 `task_get`，`task_update` 带最新 revision。`project_list`；绑定走 `project_bind` 明确授权。

## 充分性与结果使用

按 SKILL ①判充分：综合问题首次不足用已知主体+抽象属性+新增线索（含反例/替代类别）互补检索，不只围绕首命中值过滤同答案、不多关键词穷举；无增量说明范围与不确定性停。`hasMore=false` 只结束本查询页、不证明语义全集；`coverage=partial` 不必每次补查，按缺的方面决定。

区分当前确认/历史/候选/未核验/近期原始事件（未形成长期记忆≠提取故障，纯前台由当前 Agent 按需判断）；修订后用当前版，问过去才用合法历史。无结果如实说未查到并降级，不编造、不把工具不可用说成从未发生。召回不是新真人证据，不据此直接写入；已知事实自然使用，追问来源再查证；不确定旧认知不陈述为确定。`memorySkillEnabled` 关闭只恢复基线工具描述，不关闭查询工具。

## 相关治理提示

检索带治理提示时依 SKILL ②评估：`consider_consolidation` 满足条件按 path 执行（prepare 一次加载缺项），pending 按维护参考；提示非事实结论，无提示/无关不巡检。
