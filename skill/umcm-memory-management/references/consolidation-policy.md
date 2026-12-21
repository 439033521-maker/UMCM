# 归纳（Consolidation / Observation）

正式多证据认知（稳定高层认识）用 `memory_observation`（本地开启且 Core 协商支持时）；M4.1 `consolidate` 不是替代。关闭/不支持/旧 Core 不归纳、不冒充。触发原则见 `../SKILL.md`，本文管流程与来源 claim 字段。

## 触发与完成条件

触发/停止见 `../SKILL.md` ②，不在此另设门槛。已有同义 identity 先 detail 复用/更新/复验，无才创建；治理按维护参考，不另建并列认知。

## 范围与版本接续（通用规则）

更新前确定原归纳适用范围和当前证据覆盖范围；综合独立有效支持、反例与变化，在同一范围重新判断，输出证据支持的最具体、可复用结论，明确范围与不确定性。部分样本不能冒充全部事实；也不能因无法推断全局而丢弃样本内已确定的结果。仅真正支持不足时按 review/退役/延后合同处理，不为消灭 pending 自动审批或跳过实际归纳。

detail/dependencies 每项并存两类事实：旧 binding（`memoryId`+`revision`，原归纳为何成立的不可变审计事实）与当前投影（`currentRevision`/`currentStatus`/`eligibility`，当前可用于新归纳的版本与可用性）。新提交的 sources/evidence 取证用 currentRevision，不先拿旧 revision 取证再等 stale_revision；关联提示已给现行 revision 时复用，不重复查 detail 只为同一字段。不得把新 revision 自称旧证据，也不得跨 scope 补信息。已有 identity/target/generation 完整复用；detail `entityId=null` 表示无实体，submit 省略 entityId（不传 null、不擅自补、不以 identityId 充 entityId），非空原样复用；新 topic 走新建，不复写老对象。

## 流程

依回执 prepare 一次加载缺项（实际缺项）再走 path；path 只含可实际提交字段，submit 须补合法 text/sources/evidenceRefs；evidence.targets 为逐目标清单，逐个 `memory_evidence(targetMemoryId,targetRevision,evidenceScope)` 请求，不是单个调用参数。detail/linked evidence 已足不重复 memory_detail 逐项读；独立只读取证可并行，submit 等证据。

1. `candidates` 按 scope/主题/facet/实体有界发现；已有 identity 先 detail，确认同义/关联才重用稳定身份，不凭同词硬合并。仅 Observation 开、协作关时不假设 `memory_evidence`/`memory_detail` 存在，缺真实来源/详情条件暂缓。
2. 核实每源 memoryId+精确 revision（detail 依赖用 currentRevision，旧 binding revision 只作审计）与原始证据（目标已知且相互独立的取证可同一模型步骤并行，submit 等证据齐）：既有来源取证走 `memory_evidence(targetMemoryId,targetRevision)` 默认 linked_only 精确绑定原始证据并逐字 quote（需更多独立来源时合法 mixed/local/history，不臆称精确视图已充分核验），不用 detail 摘要/当前问题/助手输出作来源证据，不猜 eventRef；同一原始消息复述、召回派生、助手转述、源不明不是独立来源。归纳是派生认识，不冒充用户原话。每源标 support/context/contradict；requiredAspects 与来源 aspects 逐项覆盖，总数不替代方面覆盖。同明确限定/时间主张相反不能互相支持；限定明确时可并存，不同时间轨迹合法。限定缺失=未知、`null`=明确无限定，未知不猜、不凑确认。
3. submit 后以 Core 回执与资格为准；待摄入/未决/证据不足保持待核验或未提交，不假造声明、不虚假 active。NOT_FOUND/stale/quote_mismatch 按回执重读修正，ID 来自刚返回回执原样传入，不换 ID 轮询；取不到合法证据正常结束或待确认。来源变化由 Core 同步资格与队列。

## action 字段表（单一合同）

字段只属标注 action，跨 action 携入被拒绝（回执给 field/实际 action/允许动作/nextStep，删除该字段保留合法字段重提，不改 action 绕过）：

- `candidates` 必填 scope/scopeId；可选 focusMemoryId/topicKey/facetKey/entityId/associations/limit/offset/viewId。`associations`、`focusMemoryId` 为 candidates 专有。
- `detail` 必填 identityId；可选 limit/offset/viewId。
- `submit` 必填 scope/scopeId/topicKey/facetKey/text/sources/evidenceRefs；可选 entityId/granularity/kind/keywords/requiredAspects/confirmedSynonymFacetKey/historyMode/validFromMs/validToMs/expectedGeneration/reverify/identityId（只读一致性核对）。
- `maintenance` 可选 mode（status/run/rescan/diagnostics/foreground）/scope/scopeId/limit/offset/viewId；foreground 只接受 scope/scopeId/limit/offset/viewId，rescan 需 scope/scopeId。

## 来源 claim 与 evidenceRefs（唯一权威）

`sources[i].claim` 只有 `objectKey`/`stance` 必填 + `qualifierKey`/`aspectKey` 可选，例 `{objectKey:"morning_exercise",qualifierKey:null,aspectKey:"routine",stance:"affirm"}`。普通事实 claim 的 entityKey/temporal/relation/related* 不得放入，顶层不放 claim；回执指出 `sources[i].claim.<字段>` 时按位置删除/修正后重提，不原样重试。两套 claim 结构不混用（普通事实见写入参考）。

`evidenceRefs[]` 字段合同见证据参考；每个 support 来源至少一条属于其精确版本证据集合的引用。
