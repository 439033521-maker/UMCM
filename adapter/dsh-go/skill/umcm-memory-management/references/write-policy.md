# 写入（Write）

记什么由 `../SKILL.md` 统一判断（复用价值/时间状态/证据），本文只管写入流程与普通事实 claim 字段，不重复价值门槛。

## 流程

1. 最短合法链：查重（`memory_search`，变化类带 `topicHints`）→取证（协作路径 `memory_evidence`）→提交→依回执反馈，适当批量；不强制先调 status/详查/遍历 references。已有命中/身份/版本复用，不重复 search 同一命中、不重复读已取得的 Skill/reference；时间声明在提交前与查重/取证一并确定，不事后补猜。subjectKey 写抽象主题/属性而非不透明编号；一致已有不重复创建、不刷版本，证据已足不重复获取。敏感资料最小化；任务临时状态用任务/项目系统，不塞个人画像。
2. 协作关闭：明确请求按 `memory_update` create/revise/forget/release（原授权/精确版本/scope/回执），不调未注册工具、不套协作字段。正文构造：create 用当轮授权可直接证明的最终事实，不自由摘要/改时间格式/附加未授权声明；revise 用更正后完整事实（保留未改部分、同 target/scope/revision），非「不是旧值而是新值」语句。回执给确切授权值时同目标按值纠正一次；无授权/多义/版本变更保留拒绝，不换工具/subjectKey 绕过、不自动改写。
3. 协作开启：值得长期保存的稳定事实/新信息/变化/合理 temporary/historical 的新建与更新入口是 `memory_manage`+`memory_evidence`，不需用户说「请记住」，也不把请记住列为必要前提；未暴露时用 `umcm_tools` 一次同批加载两工具，目标已存在才按需加载 `memory_detail`。`memory_manage` create/correct/supersede/attach_evidence/consolidate/retire，稳定 batchId/opId、精确版本与 scope；依回执 applied/合法重放/deferred/冲突反馈，续页只读不重执行。真新增独立支持用 attach_evidence，同原始证据复述不凑数。证据不足可不写或 review，不每句都写。`memory_update` 只走明确用户记忆控制（记住/更正/遗忘/释放），自主记录不要选它；其拒绝即终止该控制，不换工具绕过。
4. 复杂变更（纠正/变化/限定/多事实混合）向接口提供语义线索：主体、槽位、值、限定、时间状态、证据、关系意向（补证/并存/变化/纠正/待确认）；线索是声明非授权/真值，Core 校验裁决，声明欠缺/歧义不强制合并。历史/临时/计划按自然意义表达，不误标当前长期。
5. 回执处理：依 `../SKILL.md` 回执表接续/停止，不改走 create 建并列记录；延迟补录走同一正式路径，不伪造当轮已记。回执续页：`receiptOffset`/`receiptLimit` 只读续读同一 batchId 回执（取回执 `nextOffset`），提供时不执行、不重提。回执出现 `deflate_base64url_json_array`/`deflate_base64url_utf8` 编码或 `request_order_index` 映射时，按回执 guidance/`opIdMapping` 理解身份对应，不要求 CLI 解码、不能解码时不猜 ID。

## 普通事实 claim（唯一权威）

复杂变更在 `memory_manage` 操作带可选 `operations[i].claim`，显式 `memory_update` create/revise 带可选 `claim`（同一合同；forget/release 不带）：`aspectKey`（槽位）/`objectKey`（值）/`stance` 必填；`entityKey`/`qualifierKey`（null=显式无限定，省略=未知）/`temporal`（current/historical/temporary/planned/uncertain）/`relation`（same_fact/coexist/change/correction）/`relatedMemoryId`+`relatedRevision` 可选。例 `{aspectKey:"work_style",objectKey:"collaborative",qualifierKey:null,stance:"affirm",temporal:"current",relation:"change",relatedMemoryId:"<旧ID>",relatedRevision:1}`。同槽不同值即使措辞无关也带 claim 并引用旧事实；claim 声明当前版本新值/限定/时间/立场，不沿用旧版本声明，无法确定可不带。勿与 Observation 来源 claim 混用（见归纳参考），放错字段按回执位置修正。

**时间语义**：真人明确已结束的历史事实用 `temporal=historical`（依法形成 historical expired，不支撑当前结论）；当前真实临时状态用 `temporal=temporary` 以 active current 表示，不覆盖长期属性；未来计划 `planned`、不确定 `uncertain`，不当既成事实。已明确时间时不只在 text 写「过去/暂时」而省略结构化 claim；答复与持久化语义一致。claim 仍可选：无明确时间不必填、不凭「小时候/最近」等词面由 Core 猜 temporal，legacy 未声明记录不迁移、不当当前明确偏好。

## 纯前台与旧自动提取

主运行为当前前台 Agent 语义判断+Core 确定性核验；不另起后台提取器、不每轮巡检。旧自动提取可选、默认关闭，未启用/`paused_no_model` 为预期状态、不阻塞前台、不强制迁移，积压如实计数。若所有者已启用，与前台共用身份/证据/去重，不重复记录。`embedding=false` 合法，非前置要求。`memorySkillEnabled` 只切换生成指导，不改变权限。
