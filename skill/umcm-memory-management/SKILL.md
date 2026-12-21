---
name: umcm-memory-management
description: UMCM 长期记忆：召回偏好/决定/项目状态，自主记录稳定事实、多来源归纳；闲聊不查不写。
version: 2.3.0-s5-m4.4-realbehavior-rework3-hotfix29
---

# UMCM 记忆管理

常驻短指导（`memorySkillEnabled` 只控制生成指导，不卸载原生 Skill，安装≠已读，不是系统提示注入，不保证每轮自动加载）：

<!-- UMCM_SHORT_GUIDANCE_BEGIN -->
- context_lookup: 三步：①证据充分→②是否维护→③最短合法动作。独立判断：依赖过去事实且上下文不足时用；普通闲聊/通用任务/上下文充分时不查。单事实一条有效证据充分即停；综合问题单例不足，用主体+抽象属性+反例线索有增量补查。hasMore=false 只结束本页、partial 不必每次补查。有 prepare 先一次加载缺项再走 path；满足归纳条件必走 path 不跳过；召回不等于写入。协作开新事实走 memory_manage+memory_evidence，不需请记住；memory_update 仅明确控制。
- memory_search: 三步：①证据充分→②是否维护→③最短合法动作。关键词窄查（默认 active）带 topicHints；单事实一条充分即停，不重复微小词形变体。综合问题单例只证明该例，不足用主体+抽象属性+新增线索补查，不只围绕首命中值过滤同答案；无增量说明范围结束。hasMore=false 不证明全集。有 prepare 先一次加载缺项再走 path；满足归纳条件走 path。协作开新事实走 memory_manage+memory_evidence，不需请记住；memory_update 仅明确控制。
<!-- UMCM_SHORT_GUIDANCE_END -->

## 统一决策表（三步，唯一判断来源）

优先级：明确控制/权限 ＞ 当前任务 ＞ 自主维护 ＞ 经济。先判断是否需要记忆，不强制先调 `umcm_status`（确需 detail=summary 一次）。

**① 证据是否充分**：无持久依赖/上下文已足→直接答，不调用 UMCM/loader/Skill/status。综合查询 `context_lookup`、单事实窄查 `memory_search`；单项一条有效证据就停，不为凑三条归纳。综合/总体问题按主体、方面、时间、范围判覆盖：单例只证明该例，不证明整体「最常用」；首次不足用主体、抽象属性、新增线索互补检索，兼顾反例/替代类别，不只围绕首命中值过滤同答案；无增量明示范围结束。`hasMore=false` 只结束本页、不证明全集；`coverage=partial` 并非每次补查。

**② 是否维护**：评估 pending/hint 与新事实。有复用价值的稳定事实/同槽变化，或 `consider_consolidation` 时查同方面、多独立支持、长期复用、无等价归纳、证据/权限——满足必须按 path 执行，不因已能回答、未说记住、工具隐藏跳过；不满足正常结束，不强制落库。暂时/历史/单事件不推习惯、单次行为不升长期习惯，异范围/已有等同/权限不足不升格；Observation 允许才执行。相关 pending 按依赖/generation 核验，不巡检、旧归纳不当现行事实，回执确认才完成。无新增静默。

**③ 最短合法动作**：见路由表；已有数据/证据复用不重复读。独立只读取证可并行，提交等证据；loader 与新工具不同步调用。

## 统一语义分类

当前/历史/临时/计划/未知分开：过期不支撑当前，已结束 `claim.temporal=historical`，当前临时用 `temporary` 不覆盖长期，计划不当既成事实。claim 可选，legacy 不猜仍成立。限定缺失=未知、`null`=无限定。「当前轮懂了」≠长期记录。

## 选择合法路径（能力路由表，唯一来源）

下表投射到常驻描述、loader 标签与 references；协作关闭不指向未注册入口。references 只展开调用，不另设门槛。

<!-- UMCM_CAPABILITY_ROUTING_BEGIN -->
- route direct: 普通聊天/一般知识/上下文已够→直接答，不必读 Skill、status、查库或写库。
- route recall: 需要过去事实/偏好/项目任务且上下文不足→context_lookup 或 memory_search；单事实充分即停，综合问题单例不足有增量补查。
- route collaborative_write: 稳定事实/变化/合理 temporary/historical，协作开启→memory_manage+memory_evidence，不需用户说「请记住」；目标已存在才按需 memory_detail。
- route explicit_control: 明确用户记忆控制（记住/更正/遗忘/释放）→memory_update 受保护路径；create 用可证明最终事实、revise 用更正后完整事实；拒绝即终止该控制，不换工具绕过。
- route consolidate: consider_consolidation/多独立来源/相关 pending 满足同方面、多独立支持、复用价值、无等价归纳、证据权限→按 path memory_observation+memory_evidence 执行，不因已能回答跳过；不满足正常结束。
- label memory_update: 明确用户记忆控制（记住/更正/遗忘/释放，需当轮授权）
- label memory_manage: 新增/更新合法事实，也负责纠正、合并、补证据
- label memory_evidence: 读取真人原文证据（target 默认 linked_only 精确原文）
- label memory_detail: 查看记忆详情与版本（目标已存在时按需）
- label memory_observation: 多证据归纳与维护队列
- label history_search: 定位历史会话事件
- label history_read: 逐字读取历史事件
- label task_list: 任务列表/未完成清单（返回充分即答，不逐项详情）
- label task_get: 任务详情（列表缺项/冲突/更新前核验时）
- label task_update: 更新任务
- label project_list: 查看项目列表
- label project_bind: 绑定项目（需用户明确授权）
- label umcm_status: 查看连接与状态诊断
<!-- UMCM_CAPABILITY_ROUTING_END -->

**发现能力**：prepare 一次加载实际缺项再走 path；否则 loader（`umcm_tools`）一次加载必要组（新事实 manage+evidence，归纳 observation+evidence），不逐个开、不全加载。加载不授权限；协作关走 `memory_update`。

**任务查询**：列表/状态类直接 `task_list`（lazy 隐藏一次 loader 后调用），无需先空查 context_lookup；列表给标题/状态/revision/进度且返回充分即停止回答，不逐项 `task_get`；缺详情/冲突/分页/更新前核验才 `task_get`。`task_update` 用最新 revision 与原授权，不提前加载 task_get。

**最短合法链**：查重→取证→提交→依回执，已有身份/版本/命中复用。已有目标走 `memory_evidence(targetMemoryId,targetRevision)` linked_only 逐字 quote；新事实走 local/mixed。不用摘要/助手输出作证据。归纳复用 detail/linked evidence，已足不重复 `memory_detail` 逐项读。旧 dependency.revision 只作审计、旧归纳 currentMemoryId 不作现行证据；用 eligible 的 currentRevision 取证。

**同槽、控制与正文**：查精确 identity/revision/scope 后选 attach/并存/supersede（曾对后变）/correct（从来不对）/待确认，不并列互斥 current。create(text) 用当轮授权可直接证明的最终事实，不自由摘要、改时间格式、附加未授权声明；revise(text) 用更正后完整事实（保留未改部分、同 target/scope/revision），非「不是旧值而是新值」语句本身。回执给确切授权值时同目标按值纠正一次，不让用户重述；无授权/多义/版本变更/权限不足保留拒绝或请用户选择，不换工具/subjectKey 绕过，不自动改写/重试。forget/release 原控制，retire 非删除；原七授权短语与 human event 绑定不变。

**归纳与治理**：满足②不等用户指示自主 candidates/detail→原文 evidence→submit，正文限已记录样本范围，样本不扩大、不夸大、不断言全局比例，不默认问是否整理。治理依 nextStep 以 currentRevision linked_only 取原文 reverify，回执确认才结清。更新前定原范围与当前覆盖，同范围综合支持/反例/变化重判：部分样本不冒充全部，也不因无法推断全局丢弃样本内已确定的结果；支持真不足才 review/退役/延后。identity/target/generation 完整复用；`entityId=null` 无实体、submit 省略（不传 null、不擅自补、不以 identityId 充 entityId），非空原样复用；新 topic 走新建。path 只含可提交字段，submit 须补 text/sources/evidenceRefs；targets 逐目标请求。

## 按回执继续或结束

成功/充分即停，依 `nextStep` 接续：reread、correct_or_supersede、use_existing、user_decision、retry_after_ingest 同 batchId/opId 重提、terminal/none 结束；deferred=未提交。NOT_FOUND/stale/quote_mismatch 按回执修正；缺证/权限正常结束记忆子任务，不循环探查插件源码/日志/测试资产。自然回复，不播报内部执行计划。`paused_no_model` 纯前台预期；多证据正例保留，不因降本关能力。

## 按需参考

`references/retrieval-policy.md` 检索；`references/write-policy.md` 写入；`references/correction-policy.md` 纠错；`references/consolidation-policy.md` 归纳；`references/evidence-policy.md` 证据；`references/maintenance-policy.md` 维护；`references/examples.md` 示例。按需读对应参考，不每轮全读。
