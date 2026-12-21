# UMCM S5-M3.1 独立泛化评测集

本目录为 M3.1 新增的**独立**泛化评测数据，与 M3 的 215 查询 / 归并 / 提取集
（`scripts/eval/s5m3-eval.mjs` 内嵌构造）完全分离：新实体、新事实、新句式，
不复用旧集的手机/电脑/城市/公司等主题事实，**不为评测题向生产词表
（`src/core/semantic.ts` 概念组等）添加任何词**。旧集保持不变，本目录只含
数据与统计脚本，不改生产 `src`。

## 文件

| 文件 | 内容 | 规模 |
|---|---|---|
| `retrieval-new.json` | 陌生领域检索：事实组 + 查询 + 正确答案事实 id / 无答案标记 | 96 事实组、289 事实、304 查询（无答案 24） |
| `merge-new.json` | 独立事实关系场景：两事实 + 期望关系 + 期望写入行为 + 硬阻断 | 180 组 |
| `extract-new.json` | 多轮提取场景：对话 + 应提取 / 不应提取 + 合法证据轮次 | 110 组（期望提取 157 条、不应提取 112 条） |
| `stats.mjs` | 规模统计 + 结构/防泄漏校验（无依赖） | `node scripts/eval/m31/stats.mjs [--json]` |

## 划分方法

- **最小划分单位是事实组/场景，不是单条查询。** 检索集以 `factGroup` 整组
  分配 `dev`/`holdout`；同一事实的全部近义改写、同一 `entityGroup`、同一
  `patternGroup`（事实组内的改写族）绝不跨 split。同名不同实体（如两个
  「林澈」、两个「青禾」、两个「白塔」）整对同 split，避免同名泄漏。
- **整域留出**：`tidal_wetland_monitoring`（潮间带生态监测，12 事实组 /
  40 查询）只出现在 holdout，dev 中无该领域任何事实、查询或关键词；
  merge/extract 的 dev 案例同样不含该领域关键词（`stats.mjs` 强制校验）。
- **跨集实体一致**：merge/extract 案例若提及检索集 holdout 实体，整例归
  holdout；只提及 dev 实体则归 dev。避免在归并/提取 dev 上调参时提前
  暴露检索 holdout 实体。
- 划分比例：检索 dev 162 / holdout 142；merge dev 98 / holdout 82；
  extract dev 74 / holdout 36（实体一致性约束所致）。
- **holdout 纪律**：holdout 只用于最终报告，不得用于调参、选阈值、改词表
  或改提示；如需迭代只能看 dev。报告须按 split 与 domain 分层给出，
  不得只报总体。

## 防泄漏与构造纪律

- 禁止机械替换地名/设备/日期充数：每个事实组为独立编写的场景（陌生软件
  项目、用户自定义昵称、少见术语、隐含关系、同名实体、多属性、复杂否定、
  不确定、长文本局部事实、强干扰、无答案近失等），查询句式逐条编写，
  含无静态概念映射的同义改写（如「封存」「合回去」「盯鱼缸」）与跨语言
  查询 23 条；这些词未加入生产词表，正是泛化测试点。
- 无答案查询均为**近失**构造：语料中有同实体相关事实，但所问属性不存在
  （如问保修期、出厂编号），测的是克制注入而非话题无关。
- 归并集仅 `identical` 允许自动归并，其余关系
  `expectedAutoMergeAllowed=false`；错误自动合并须单独计数（对齐 M3 口径）。
  硬阻断覆盖：数值 19、时间 37、状态 19、主体 32、作用域 6、否定 9、
  计划 vs 完成 9、喜好 vs 拥有 7、本人 vs 他人 8。
- 提取集每例含 `shouldNotExtract`（派生、他人观点、助手建议未采纳、
  计划当完成、不确定当确诊等）；`evidence.turns/quote` 为合法证据轮次与
  原文，助手建议/他人观点未经用户确认不得作用户事实证据。无真实模型时
  提取质量仍标 `NOT_RUN_MODEL`，本集只定义期望，不冒充模型结果。

## 字段与口径

### retrieval-new.json
- `factGroups[]`：`factGroup/entityGroup/domain/split/factIds/scope/evidence[]`
  （证据含 `actor/quote/observedAt`）。
- `facts[]`：`id/factGroup/entityGroup/domain/split/subject/attribute/value/
  text/evidenceRefs/scope{type,id}/time{validFrom,validTo,observedAt,
  temporalStatus}/status/polarity`。
- `cases[]`：`id/query/answerFactIds/noAnswer/factGroup/entityGroup/
  patternGroup/pattern/domain/split/challengeTags/candidateFactIds/
  distractorFactIds`。
- **语料口径**：主口径按 split 取该 split 全部 facts 为语料（跨组事实即
  强干扰）；`candidateFactIds` 只是目标事实组切片，供隔离调试，不得作
  主口径以免低估干扰。指标对齐 M3：recallAny@1/3/5、recallAll@5、
  precision@5、MRR、planCoverage、irrelevantPlanRatio、无答案注入率。

### merge-new.json
- `cases[]`：`id/split/domain/category/patternGroup/factA/factB`
  （含 `text/subjectKey/scope/scopeId/validFrom/validTo/temporalStatus/
  status/polarity/sourceRole`）`/expectedRelation/expectedWriteBehavior/
  expectedAutoMergeAllowed/hardBlockers/rationale`。
- 关系词表与生产 `FactRelation` 对齐：identical 12、synonymous 18、
  supplement 16、independent_attribute 16、fact_change 16、correction 12、
  historical_backfill 12、conflict 25、derived 10、topic_similar 31、
  unknown 12。

### extract-new.json
- `cases[]`：`id/split/domain/challengeTags/patternGroup/dialogue[]`
  （`turn/role/text`）`/expectedExtractions[]`（`text/subject/attribute/
  value/status/temporalStatus/scope/targetMemory{action,kind,subjectKey}/
  evidence{turns,quote,roles}/writeBehavior`）`/shouldNotExtract[]`
  （`text/reason/writeBehavior=no_write`）。

## 规模统计（stats.mjs 实测）

- retrieval：304 查询，dev 162 / holdout 142，无答案 24。
  domain：tidal_wetland_monitoring 40（全 holdout）、unfamiliar_software 38、
  custom_names 32、multi_attribute 29、rare_terms 28、
  implicit_relations 28、homonym_entities 25、no_answer_near_miss 24、
  negation_uncertainty 23、long_text_local 19、strong_interference 18。
  各 domain 的 split 明细见 `stats.mjs` 输出 `byDomainSplit`。
  挑战标签：implicit_relation 69、complex_negation 51、multi_attribute 46、
  synonym_no_static_map 40、strong_distractor 40、unfamiliar_project 38、
  rare_term 37、custom_name 34、uncertainty 28、homonym 26、no_answer 24、
  cross_lingual 23、long_text_local 19、strong_interference 18、temporal 18。
- merge：180 组，dev 98 / holdout 82，自动归并允许 12（仅 identical）。
- extract：110 组，dev 74 / holdout 36；domain：coreference/negation/
  uncertain_plan/correction_backfill/mixed_derived 各 12，
  other_opinion/assistant_suggestion/execution_result/fact_change/
  similar_entity 各 10。

## 校验

```bash
node scripts/eval/m31/stats.mjs          # 人类可读统计
node scripts/eval/m31/stats.mjs --json   # JSON 统计
```

校验内容：JSON 可解析、规模下限（检索 ≥240 / 归并 ≥150 / 提取 ≥100）、
id 唯一、答案事实存在且同 split/同 factGroup、证据引用存在、分组字段
不跨 split、holdout 专属领域不进 dev（含跨集关键词）、归并关系/行为词表
与自动归并纪律、硬阻断类型全覆盖、提取证据轮次与 quote 原文一致。
任一失败退出码为 1。

## 提取防回流契约评测（L01–L03/E01–E03）

- `extract-backflow-eval.mjs`：只读 extract dev 74 组（holdout 排除）的确定性
  契约评测（oracle 放行 / adversarial 处置分布 / 回流复述标不确定 / 确认放行），
  报告见 `extract-backflow-report.json`；模型质量仍标 `NOT_RUN_MODEL`。
- `extract-model-eval.mjs`：真实模型评测入口，默认 `NOT_RUN_MODEL` 不出站；
  `--contract-check` 为本地契约验证；真实运行须 `--run-real` + 环境配置，
  final5/M3/M3.1 同模型、同参数（temperature=0、max_tokens=1000）、同预算对比。
