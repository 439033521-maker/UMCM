# 证据（Evidence）

证据是可核查的真实人类来源；合成上下文、工具输出、召回、助手总结、源不明内容、Skill 文本本身都不是真人证据，不能当新证据写入。

- **取得（统一取证）**：为既有记忆取证统一走 `memory_evidence(targetMemoryId,targetRevision)`，默认 linked_only 精确视图只取该精确版本绑定原始证据（回执 echo evidenceScope 与覆盖范围），quote 取原文逐字片段；归纳 detail 依赖取证用该项 `currentRevision/currentStatus/eligibility`（旧 binding revision 只作审计，不拿来试探现行证据）；已有合法证据复用，不重复 history_search/history_read/umcm_status 确认同一来源。需同时收集当前人类事实/补独立来源/核查同会话上下文时显式 `evidenceScope=mixed` 或不带 target 取 local/current；新事实不强制 linked-only，也不因精确视图无当前消息误判不能写。精确视图 unavailable 时不自动退 legacy 原文，按回执另选合法路径。协作关闭该工具未注册，`memory_update` 由适配器按既有事件关联处理；仅 Observation 开/旧 Core 时按实际工具核对，缺条件暂缓。
- **什么能作证据**：当前消息只支持该真人实际表达的内容；`memory_detail` 摘要、当前问题本身、助手输出/总结、召回文本都不能作旧事实证据。不猜 eventRef/eventId，不把摘要改写成引文。取不到合法证据时正常结束记忆子任务或待确认，如实说明暂未提交，不为补证探查插件源码/日志/数据/凭据（开发/诊断任务另论）。
- **evidenceRefs 字段（唯一权威）**：每项 `eventId`/`quote`/`role` 均必填。`quote` 为原文逐字片段，不填摘要；空为 `empty_quote`、不一致为 `quote_mismatch`，按回执重读 linked 原文复制片段后重提；NOT_FOUND/stale 同样重读现行版本再修正，无新信息不循环。`role` 取 `direct`/`support`/`correction` 显式必填不推定，与 `sources[].role` 两套枚举不混用；非法按回执 `evidenceRefs[i].role` 修正。
- **独立性**：新建/纠正/更新/归纳附与主张对应的真实来源；真新增独立支持用 attach_evidence，同原始证据重复文本不增独立性。当前轮无法可信关联时不据此写入，不捏造 eventId/quote。
- **待摄入与拒绝**：deferred 不是成功也不是造假理由：说明暂未提交、正常答复，合理时机同 batchId/opId 原样重提（旧路径按自身协议）；明确拒绝/不可表达正常结束记忆子任务。不搜文件系统/源码/日志/数据库/凭据绕过协议（开发/诊断任务除外）。
- **读取边界**：遵守授权/scope/最小必要，不主动暴露内部 ID 与无关原文。NOT_FOUND 核对 ID 来自刚返回回执原样传入（history_read 四字段同属一条结果），不拼造/换 ID 轮询；仍不存在如实说明。
