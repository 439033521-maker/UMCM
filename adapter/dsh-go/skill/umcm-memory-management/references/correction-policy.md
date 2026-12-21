# 纠错与变化（Correction）

先查旧事实及限定/时间（`memory_search`+`topicHints`），再按注册工具分支；关系判断原则见 `../SKILL.md`。

- **correct ≠ supersede**：从来不对用 correct（保留纠正关系）；曾经正确、现真实变化用 supersede（旧值作合法历史）。协作关闭按 `memory_update` revise 的语义/授权/版本/回执，不冒充协作操作、不静默覆盖。分不清看用户措辞，仍不确定先确认，不默认覆盖；尊重当前明确陈述，不与过时记忆争执。
- **补证/并存**：同事实新证据用 attach_evidence（协作路径）；限定不同可并存（`relation=coexist`+`qualifierKey`，引用 related 目标），有具体证据才确认并存。短期例外不覆盖长期值；不确定询问或暂缓。
- **声明**：纠正/变化带 `claim.relation=correction|change` 并引用 `relatedMemoryId/relatedRevision`（字段定义见写入参考）；声明当前版本新值，不沿用旧声明。历史/临时/计划陈述不误判为当前长期。
- **待确认接续（唯一权威）**：回执 review/pending_confirmation/`nextStep=correct_or_supersede_target` 带 related 时，以相同候选 key/正文/证据补 claim 接续同一候选（same_fact/coexist/change/correction），或对 related supersede/correct，或请用户裁决；不换 subjectKey 绕过、不建平行记录。受保护不绕开：当轮合法更正授权走 `memory_update` revise 同身份完成，不继续协作 correct/supersede；无授权/证据请用户裁决。回答可用当前对话事实，不把未确认持久化说成已完成；明确拒绝后不反复提交同一冲突。
- **版本与控制**：修改用刚查到的 targetId/expectedRevision 与 scope；版本竞争先重读正文与来源，不强写、不无界重试。retire 只是停用；遗忘/撤销/删除走 `memory_update` forget/release 与所有者权限，未授权如实说明、不宣称永久删除、不复活受控内容。限定缺失=未知、`null`=明确无限定；未决不计确认，方面覆盖按 Core 裁决。
