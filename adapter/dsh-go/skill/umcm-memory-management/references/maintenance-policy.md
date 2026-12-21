# 维护（Maintenance）

本地维护/队列/重试/来源失效由 Core 确定性处理；Skill 只指导需当前 Agent 参与的语义待核验：读详情与真来源，补齐限定/方面/版本后合法收敛。不全库扫描、不改无关知识、不绕过待核验。限定缺失=未知、`null`=明确无限定，未决不计确认。

## 时机

时机按 `../SKILL.md` ②，本文只展开调用。普通对话不巡检；提示非事实结论，未提交 reverify 不声称结清；无关队列不处理。

## 前台待核验（回执状态唯一权威）

Observation 开且 Core 支持时，在相关话题/来源变化/已有归纳待核验任务中用 `memory_observation` action=maintenance、mode=foreground 有界读取（scope/scopeId 成对过滤，limit/offset 分页）；返回 queueId/identityId/scope/topicKey/facetKey/identityState/stateReason/currentMemoryId+currentRevision/targetGeneration/nextStep。续页携上次 viewId；viewStatus=stale/restart=true 丢弃旧 viewId/offset 从头重读，不用过期列表重复处理。按 nextStep：`reverify_with_current_sources` 先 detail 核对来源/generation（detail 依赖/资格/currentRevision 与 linked 原文已足不重复 memory_detail；旧 dependency.revision 只作审计、旧归纳 currentMemoryId 不作现行证据），再逐目标 `memory_evidence(targetMemoryId,targetRevision)` linked_only 取原文 quote（独立取证可并行；不用摘要/当前问题作证据），然后 submit(reverify=true) 核对 targetGeneration/精确 revision，Core 结清、以回执确认；`NOT_FOUND`/stale/`quote_mismatch` 按回执重读后修正，无新信息不循环，取不到合法证据正常结束或待确认，不探查插件源码/日志/数据/凭据补证（开发/诊断任务另论）；`gather_independent_evidence_or_retire` 缺独立证据不凑支持；`terminal` 不再处理。查询本身不结清队列；证据不足/事项失效/并发变化依回执终止或重读。旧 Core 不支持 foreground 时回执明确 observation_unavailable（不伪造空队列），不猜测、不循环探查。reverify 的来源 claim/evidenceRefs 字段见归纳参考。

## 开关边界

协作关闭维护走 `memory_update` 控制流程，不调未注册工具；Observation 关闭/Core 不支持不做对应归纳维护、不以旧 consolidate 冒充；条件缺失暂缓。`memorySkillEnabled` 只切换生成指导，不改变维护可用性与权限，不声称卸载原生 Skill。未开启不要求启用；模型不可用不影响采集与本地检索；不新增付费语义处理。回执按真实状态反馈，待摄入/超时/未授权不当成功，失败保留可重试工作。
