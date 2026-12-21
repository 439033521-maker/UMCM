# UMCM DSH Go 适配器（独立 Cordis 插件，S4）

把 DSH Go 会话事件采集进 UMCM Core，并向模型提供按需查询工具。
只使用公开接口：`session/created`、`session/event`、`session/disposed`、
`session.snapshotEvents()`（已弃用，仅封装在本适配器内）与 `ctx.tools.register`。

## 安装

1. 把本目录复制到 DSH Go 的插件目录（或任意可被 profile 引用的路径）。
2. 在 profile 的 `plugins` 中启用 `umcm-dsh-go`，并在 `config` 中给出 Core 地址与适配器 token：

```yaml
plugins:
  - name: umcm-dsh-go
    path: ./plugins/umcm-dsh-go
    config:
      coreUrl: http://127.0.0.1:8766
      tokenFile: /data/data/com.termux/files/home/.umcm/secrets-adapter.token
      stateDir: /data/data/com.termux/files/home/.umcm-adapter
      hostVersions:
        dshGo: 1.7.0
        dsh: 0.2.2-rc.1
        cordis: 4.1.0
      # 新部署明确主动选择 Memory Skill 工具短指导；省略/false 为 Rework7 基线描述。
      memorySkillEnabled: true
      writePolicy: deny
```

3. 重启 DSH Go。`umcm_status` 无参返回旧版完整形状（兼容旧调用者）；
   确需判断可用路径时传 `detail='summary'` 读有界机器可读摘要：连接/ready、协议、
   协作/Observation/旧可选自动提取实际状态与 worker/注册/积压（新鲜协商，取不到记
   `unknown`）、有效写策略、来源与待摄入、`memorySkill` 指导模式与原生载入状态
   （无法证实记未验证）。一般任务不需先调 status。
   M4 主运行是纯前台架构：正在交互的前台 Agent 自己做语义判断/主动记忆/归纳/复验，
   Core 做确定性核验与维护；不另起后台模型提取器、不每轮强制额外推理/巡检。
   旧提取器是既有可选能力（默认关闭，不删除旧数据/接口/已有配置，不强制迁移或启用）；
   摘要 `capabilities.extraction.workerState=paused_no_model`（`interpretation=
   expected_foreground_only`、`blocksForegroundMaintenance=false`）是预期状态，
   不是故障、不阻塞前台维护；积压如实计数，不清空/吞掉/伪造静稳，原始事件摄入、
   前台写入/归纳、确定性维护队列与旧可选提取状态分别展示。`embedding=false` 合法，
   不新增 embedding 前置。

凭据只从插件配置 / `tokenFile` / 环境变量读取；状态文件、证据文件与工具返回值都不含凭据。

## 工具（§9.4 原名）

模型可见注册名（句点 → 下划线，匹配 `^[a-zA-Z0-9_-]+$`，不注册点号别名）：
`context_lookup`、`memory_search`、`history_search`、`history_read`、`memory_update`、
`task_list`、`task_get`、`task_update`、`project_list`、`project_bind`，另加 `umcm_status`。
冻结规格 §9.4 的逻辑名（`context.lookup` 等）仅作为内部逻辑标识保留（证据/日志/Core 契约）。
工具说明保持简短稳定，引导按需查询；本适配器不注册任何 PromptContext / system prompt provider，
不做请求级自动注入。协作开启时另注册 `memory_manage`/`memory_evidence`/`memory_detail`；
Observation 本地开启时另注册 `memory_observation`（执行前经 Core capabilities 协商；
maintenance 模式含 `foreground`：按需有界列出等待前台核验事项，viewId 稳定视图
续页、过期重读，旧 Core 不支持时明确 `observation_unavailable` 不伪造空队列）。

## 能力路由（HF14-03，唯一来源）

入口由实际 enabled/effective/profile 决定，不按用户文本关键词：普通聊天/
一般知识/上下文已够直接答；需要过去事实用 `context_lookup`/`memory_search`；
值得长期保存的稳定事实/新信息/变化在协作开启时走
`memory_manage`+`memory_evidence` 新建/更新，**不需用户说「请记住」**，
目标已存在才按需 `memory_detail`；明确用户记忆控制走 `memory_update`
受保护路径，拒绝即终止不换工具绕过；多独立来源/pending/明确整理走
`memory_observation`+`memory_evidence`。路由表唯一来源是 Skill
`UMCM_CAPABILITY_ROUTING` 区段，生成器投射到常驻描述、loader 标签与
references，`build-skill-guidance.mjs --check` 校验一致。loader 一次同批
加载已知必要组（如 manage+evidence），不逐个开、不隐式全加载。
`umcm_status` 结果含 `capability` 短字段（mode/lazyResidentProfile/
collaborative/observation/writeEntry/loader，由实际注册定义派生）。

## 工具暴露策略（exposureStrategy：full | lazy）

同一套业务 definitions（`buildTools` 唯一来源）两种暴露方式，启动时固定，
改动须卸载/重载插件或重启；无 hybrid 常设模式，非法值明确配置错误：

- **省略（旧 profile）/ `full`**：全部实际启用定义经 `ctx.tools.register`
  直接注册，与旧行为一致；不依赖宿主 native registry 模块，该模块不存在
  也能 import/启动。
- **`lazy`（B-lazy 实验模式，默认禁用、仅显式 opt-in；正式默认与唯一正式支持模式为 A-full，不承诺与 full 行为等价）**：定义与
  loader `umcm_tools`（非空 `toolNamePrefix` 时为 `<prefix>umcm_tools`）
  注册到宿主原生 `AgentToolRegistry` 并经 `ctx.tools.include` 一次纳入。
  每个 Agent 初始只见常驻 `context_lookup`、`memory_search`、
  `memory_update` 与 loader；其余实际启用定义（目录由实际定义派生，
  协作/Observation 关闭时不展示未启用工具）由 loader 以有限枚举实际名
  数组按需加载，只影响当前 Agent、下一模型步骤生效，同一步未声明调用
  仍由宿主拒绝。loader 只认宿主给出的 Agent 身份，拒绝额外
  `agentId`/`sourceId` 等参数，不发 Core 请求、不写数据、不产生授权；
  加载不等于用户授权，业务工具仍走原权限/guard/approval。
- **`lazyResidentProfile`（HF14-03 可选子选项）**：省略/`default` 维持旧
  lazy4（常驻三入口+loader，B4）；显式 `read_only` 时初始只保留
  `context_lookup`、`memory_search`+loader（B3），`memory_update` 进
  loader 目录仍可加载，业务 schema/权限/守卫/回执完全相同。仅 lazy
  适用，full 显式 `read_only` 为配置错误；旧 lazy4/full 默认不变。
  实验标签 A-full/B4-lazy/B3-read_only/D-off，Go profile 生成器与
  preflight 的 expected 集合由同一 exposure plan 派生。
- **宿主锚点（HF12-01，`nativeRegistryHostAnchor`，可选）**：插件经
  profile `link:` 装入外部目录时，裸解析 `@deepseek-ai/dsh-tools`
  跟随插件实际位置而不在宿主依赖树上，会不可解析并回退 `full`。
  此时在启动配置给出可信锚点——宿主依赖树内经核验的包入口或
  `package.json` 的本地绝对路径/file URL（示例见
  `cordis.plugin.example.yml` 的 `!!js ...createRequire(baseUrl)
  .resolve('@deepseek-ai/dsh-agent-preset/package.json')` 模板）——
  插件从锚点解析固定公开导出 `@deepseek-ai/dsh-tools/pipeline`
  （不可导出时退到裸包公开导出），核对 package name/version/root 与
  入口归属后按真实 ESM/CJS 语义加载宿主同一原生模块实例；不复制包、
  不硬编码宿主路径、不扫描磁盘、不联网。锚点只接受管理员启动配置，
  无环境变量覆盖；旧配置省略为 `null` 并保留标准裸解析（插件本身在
  宿主依赖树内时适用）；`full` 不因锚点缺失或路径不可用而不能启动。
  解析只发生在 apply/reload。安装/更新仍是普通 `link:`/复制插件目录
  加 profile 配置，不运行期 `npm install`、不下载第二份同名包。
- **原生解析兼容与受信 binding（HF13-01）**：resolver 以 Node 原生
  ESM 解析（`import` 条件、条件顺序、node/default/嵌套/数组/模式均
  由 Node 解释，不手写 exports 解释器）优先解析固定公开导出，
  require-only/CJS 导出走 `createRequire` 兼容回退；require 失败不
  否定 import-only 导出，ESM 失败不否定 CJS。锚点场景因
  `import.meta.resolve` 无公开 parent 参数，以固定脚本、锚点目录为
  cwd 启动同一 Node 二进制一次性子进程完成原生解析（无 shell、
  超时/输出有界、不写宿主目录）。可选
  `nativeRegistryEntryUrl` 为受信宿主 binding：宿主侧以真实 ESM
  上下文 `import.meta.resolve('@deepseek-ai/dsh-tools/pipeline')`
  的结果 file URL（或安装 helper 从已验证宿主包 root 给出的入口
  file URL），加载前核对 package name/version/root 与入口归属，
  与锚点同时给出时两处 root 必须一致；远程/query/hash/任意 JS
  路径/越界 symlink/同名第二份一律拒绝。可选
  `nativeRegistryExpectedVersion` 限定 manifest version。真实宿主
  实例一致性无法在本进程证明，诊断 `hostInstanceConsistency`
  如实标 `unverified`；`resolutionDetail` 指出实际解析路径
  （`esm_native_anchor_resolve`/`trusted_entry_url`/
  `require_resolve` 等）。Go 显式 opt-in lazy 时的最小配置步骤：① profile 中保留
  `exposureStrategy: lazy` 与示例的 `!!js ...createRequire(baseUrl)
  .resolve('@deepseek-ai/dsh-agent-preset/package.json')` 锚点
  表达式原样（不能写成普通字符串）；② 零模型探针
  `node scripts/real-host-check.mjs --check-native-registry
  --native-anchor <锚点解析结果路径>`（或 `--native-entry-url
  <file URL>`）核对 resolverMode/packageVersion/capability；
  ③ 启动后看 `umcm_status` exposure 的 effective/resolverMode/
  resolutionDetail。staging/preflight 未在真实 Go 宿主运行前标
  NOT_RUN；探针通过不证明 Agent 可见集合，仍须实机证据。
- **fallback 与清理事务（HF12-02）**：宿主无可靠 native 能力（公开
  导出不可解析、缺 include/getAll/agents/`agent/created`）、贡献缺
  注销句柄且未证明宿主自动清理（`ctx.effect` 作用域句柄为合法自动
  cleanup 形态）、或 lazy 初始化失败时，先逆序撤销本次全部贡献并
  核验 live Agents/宿主视图无本组工具，才自动 `full` fallback；
  贡献可见残留或核验 UNKNOWN（`getAll` 异常/不可查不是无残留）时
  明确 `effective=failed`、`errorCode=cleanup_unverified`，不双重
  注册、不以日志计数冒充成功，残留入口被代次守卫阻断 stale 执行，
  须隔离宿主正常停止/重启回收，不能声称已卸载。其他插件同名定义
  按注册前基线保留，不按名称删所有工具。loader 集合变更走
  读→校验并集→`set`→readback 事务；`set` 先变更后抛错或读回不符
  时恢复原集合并核验，恢复失败将该 Agent 标不确定并阻断其 loader
  扩展（不影响其他 Agent）直至可靠恢复/重载。运行中单次加载失败
  返回结构化错误，不全量注册、不扩权。
- **可观测**：`umcm_status`（无参/summary/diagnostics）结果含有界
  `exposure` 字段：`requested`、`effective`、`fallbackReason`、`loader`、
  常驻/隐藏/已注册计数、当前 Agent 的 `visibleCount`/
  `loadedHiddenCount`（以真实 `ctx.tools.getAll(agent)` 为准，无 Agent
  或不可查时为 `null`），以及 `phase`、`cleanupStatus`/
  `cleanupDetail`、`generation` 与 resolver 有限诊断
  `resolverMode`/`packageVersion`/`moduleIdentity`/`capabilityCheck`
  （不含本地路径或凭据；`moduleIdentity` 为包名@版本加入口短哈希，
  只区分副本），以及 `plannedDefinitionCount`（计划定义数，lazy 含
  loader）/`registeredCount`（实际已注册数，pending/failed 不冒充
  全量）/`agentVisibleCount`（当前 Agent 实际可见数，不可查为
  null）。启动日志 `tools_registered`/`tools_registered_settled`
  同口径（不再用 `count=tools.length` 冒充实际注册数），
  不每轮探测。零模型接入核验可用同一 resolver 的探针：
  `node scripts/real-host-check.mjs --check-native-registry
  [--native-anchor <本地绝对路径>] [--native-entry-url <file URL>]
  [--native-expected-version <版本>]`；探针通过只证明本机解析与能力，
  真实 Agent 可见集合仍须实机证据，未实测记 NOT_RUN。

## Memory Skill 短指导启停（memorySkillEnabled）

独立布尔配置 `memorySkillEnabled`，默认 `false`，与 `collaborativeEnabled`、
`observationEnabled`、`writePolicy`、历史策略、Embedding 互不合并：

- **省略（旧 profile）/ `false`**：`context_lookup`、`memory_search` 使用 M4.2 Rework7
  基线描述（逐字节一致），其余工具原说明；基础工具、参数 schema 与权限不变。
- **`true`（新部署示例明确主动选择）**：同两个工具使用正式 Skill 简短指导描述，
  保留原参数含义与能力边界；正文/参考按需使用。开启不提升权限、不启用其他功能。
- 非布尔值（含字符串 `"true"`）按配置校验报错，不作真值转换。
- 增强描述的单一权威来源是 `skill/umcm-memory-management/SKILL.md` 的
  `UMCM_SHORT_GUIDANCE` 标记区段；构建期由 `scripts/build-skill-guidance.mjs`
  生成 `lib/skill-guidance.js` 常量，`--check` 校验一致性，不一致显式失败、不得发布。
  运行时只 import 常量，不每请求/每轮读文件。
- 改配置后复用插件卸载/重载生命周期：先 dispose 注销全部工具，再重新 apply
  读取新配置注册一次；宿主不支持可靠热重载时正常停止/重新启动插件。
  不每轮注册、不轮询、不建重复工具实例。

宿主原生 Skill 目录是独立加载通道，适配器不能直接关闭，状态分三态记录：

| 状态 | 含义 |
|---|---|
| 短指导 off + 经确认原生未加载/已停用 | 完整对照基线 |
| 短指导 on + 原生未验证 | 仅短指导通道已配置，不能宣称完整 Skill 已加载（`umcm_status.memorySkill.nativeSkillLoadState=unknown_unverified`） |
| 短指导 on + 经证实原生加载 | 记载真实加载方式、版本、正文/引用可见证据，避免重复装载同一完整文本 |

安装/启用：把 `skill/umcm-memory-management/`（九个文件）按宿主受支持方式放入其
Skill 目录，并在 profile 中设 `memorySkillEnabled: true` 后重载/重启；工具注册成功
不等于原生正文已加载。停用短指导：设 `false`（或省略）后重载/重启。
停用/卸载原生 Skill：须由用户通过宿主受支持方式移除或禁用本 Skill，并按实际宿主
生命周期重新加载——曾安装原生目录时单改配置不保证正文消失，删除目录也不能撤销
已注册工具说明中的短指导。适配器不自动清理其他目录，不声称未验证的卸载成功。
回滚：恢复旧 profile（省略该字段）并重载，即回到 Rework7 描述与行为；Core 数据、
历史采集与旧可选自动提取的既有配置不受影响（纯前台主路径不依赖它启用）。

前台策略按实际可用能力分支（详见 Skill 主文）：协作关闭时明确记忆/修订/遗忘走
既有 `memory_update` 控制流程，不调用未注册的协作工具；协作开启走
`memory_manage`+`memory_evidence`/`memory_detail` 六操作；Observation 开启且 Core
支持才做多证据归纳，关闭/不支持不以旧 `consolidate` 冒充。

## 写操作授权

`writePolicy` 默认 `deny`：模型无法写入记忆或覆盖已确认任务。
设为 `human_turn` 时，只有「当轮真实人类消息（`source.kind === 'user'`）包含配置中的授权短语」
才会带 `userAuthorized=true`；模型参数不参与判定。

`project.bind` 复用现有 `POST /v1/projects`，Core 按 action 做权限校验：
适配器 token 只能执行 `bind`，且必须声明真实用户授权、只绑定自身来源的当前会话、目标项目已存在且为 active；
`create` / `update` / `archive` 与跨宿主会话绑定一律 401，取不到可信授权时仍由所有者 CLI 完成绑定。
适配器不持有 owner token。

卸载：见 `scripts/uninstall.mjs`（只清理本插件的 profile 条目与符号链接；不改宿主引擎、不删 Core 数据、不碰其他插件）。
原生 Skill 目录的移除/禁用须另按宿主受支持方式由用户操作（见上「启停」三态），卸载脚本不清理其他 Skill 目录。

授权按操作区分：绑定只认 `projectBindAuthorizationPhrases`（通用写短语不能授权绑定）；
只认当前轮仍存活的真人消息（`turn/end` 后立即失效）；
缺少当前会话身份（degraded）时不得绑定、不得写入、也不得用于显式原件读取，一律交所有者 CLI。

工具回执（`output.render`）包含实际 `data`，并受 `toolRenderMaxChars`（默认 4000 字符）预算约束。

## RB03 工具合同、状态摘要与错误回执

- `memory_manage` 参数 schema 集中维护于 `lib/tool-contract.js`，与 Core 合同
  （`contracts/collaborative.ts`/`memory.ts`）同口径：六 action 必填矩阵、合法值、
  证据角色（direct/support/correction）、版本与分页/批次上限都在 schema 中；
  Adapter 执行前按同一矩阵预校验，非法参数不调用 Core、不改 DB。旧合法请求
  （含可选字段显式 `null`）原样透传，不改幂等哈希；回执续页 `receiptOffset` 不变。
- `umcm_status`（RB2-03）：无参恢复 Rework1 前旧完整形状与语义
  （`connection/health/sourceId/registered/capabilities/versions/hostFacts/
  collector/memorySkill/observations/state` 全量，仅兼容扩展有界 `detailHint`）；
  显式 `detail='summary'` 为固定字段有界摘要，结构化渲染在宿主 4000 字符限制内
  完整可解析、永不截断成无效 JSON，不含凭据，含协作/Observation（含 foreground
  支持协商值，未声明记 `unknown`）/写策略/worker/注册/积压实际值，及
  `capabilities.extraction` 的纯前台解释字段（`mode=legacy_optional`、
  `paused_no_model`→`interpretation=expected_foreground_only`、
  `blocksForegroundMaintenance=false`；旧 `workerState`/`extractQueue` 原样保留）；
  `detail='diagnostics'` 为旧形状超集加协商诊断。未知参数/非法 detail 明确
  `invalid_input`。一般任务不需先调 status，确需判断能力时读 summary 一次，勿反复轮询。
- `memory_observation` maintenance `foreground`（RB2-02）：正式 schema enum 含
  `foreground`；参数正式校验（scope/scopeId 成对、global<=>`*`、只读字段白名单），
  能力协商声明不支持或旧 Core 不识该 mode 时准确返回
  `observation_unavailable/core_foreground_unsupported`，不伪造空队列，其余
  maintenance 模式不变。分页以适配器 viewId（total+首页身份/代次指纹）稳定视图：
  续页重读首页核对，队列变化返回 `viewStatus=stale/restart=true` 要求重读；
  单项处理走 detail/submit(reverify) 核对 targetGeneration，查询不结清队列。
- 错误回执统一结构化：顶层 `ok/status/message` 保持旧形状，
  `data.error={type,code,reason,context,nextStep,retryable,terminal}`，类型区分
  参数（invalid_input）/重读版本（version_conflict）/待摄入（evidence_pending）/
  不可用（unavailable）/权限（permission_denied）/终止（terminal）/取消；
  旧 `data.code/retryable/detail/reason` 保留。`memory_manage` 业务结果另附
  `data.guidance`（deferred 同批重提、review/rejected 终止探查）。

## RB06 最小实机分析脚本

`node scripts/p2-analyze.mjs <rounds.json|rounds.jsonl> [--out report.json]`
（合成样本 `scripts/p2-analyze.sample.json`）。Observation submit 计正式维护；
空格归一化、同义只标 `semantic_review` 不字面误判；延迟补录与 noop 单列；
污染轮单列并剔除干净分母；真实模型/产品/环境归属三栏透传，未归属异常标
`unclassified`。这是最小接线修正，不是自动化平台；不改变被测 Agent 的
standard 预设与正式工具，评测资料不进入被测范围。

## 测试

```
node scripts/build-skill-guidance.mjs --check   # Skill 短指导与生成常量一致性（构建校验）
npm run test:adapter      # 13 项单元 + 5 项集成（真实 Core 进程 + 模拟宿主）
node scripts/real-host-check.mjs --evidence <dir> --state <dir> --core-data <dir>
```

集成测试中的宿主是**模拟对象**，只实现 S0 实测报告记录的公开接口形态，
不代表真实 DSH Go 实测；真实宿主结论必须由 `scripts/real-host-check.mjs` 在实机产生。

## S4 新增：C01 压缩观察与 C02 真实用量（默认关闭）

- `compactEventTypes`（默认空）：需要观察的宿主公开压缩相关事件类型名。命中后只记录观察，
  **不改写历史、不映射 supersede、不声称历史被移除**；能力恒为 `unverified`。
- `usageEventTypes`（默认空）+ `usagePaths`（默认全 null）+ `usageFieldSemantics`（默认 `unverified`）
- 现状说明（2026-12-10）：S4 已在真实宿主观察到原生压缩事件并取得 28 条真实 usage 事件样本；因宿主缺少可证明的请求标识而未摄入，因此默认仍不采集，能力声明保持保守默认。
  + `usageCategory`（默认 `host_chat`，不得为 `extraction`）：只有同时给出可核实的
  `requestKey` / `attemptKey` / `revision` 路径才会摄入；缺物理尝试标识时只登记 `@aggregate`，
  绝不假造 `attempt=1`；未知 token 保持 null。
- `umcm_status detail='diagnostics'`（及无参旧形状）的 `observations` 字段给出观察计数、事件类型直方图与跳过原因（不含正文）；summary 不含该明细。
- 适配器不实现 `requestCompact`、经济型压缩或独立压缩器。
