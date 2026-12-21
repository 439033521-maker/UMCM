/**
 * 自动生成，请勿手改。单一策略来源：
 * skill/umcm-memory-management/SKILL.md 的 UMCM_SHORT_GUIDANCE 标记区段。
 * 重新生成：node scripts/build-skill-guidance.mjs
 * 构建校验：node scripts/build-skill-guidance.mjs --check（不一致时显式失败）
 * 运行时只 import 本常量，不逐请求/逐轮读文件。
 */

export const MEMORY_SKILL_GUIDANCE_SOURCE =
  'skill/umcm-memory-management/SKILL.md#UMCM_SHORT_GUIDANCE';

export const MEMORY_SKILL_GUIDANCE_SOURCE_SHA256 = "2bcf7784b0bb35573cfaa1e2c4843d53200e20b0e62db6c59b45365b8e3abcdb";

/** memorySkillEnabled=true 时 context_lookup / memory_search 的增强描述。 */
export const MEMORY_SKILL_SHORT_GUIDANCE = Object.freeze({
  contextLookup: "三步：①证据充分→②是否维护→③最短合法动作。独立判断：依赖过去事实且上下文不足时用；普通闲聊/通用任务/上下文充分时不查。单事实一条有效证据充分即停；综合问题单例不足，用主体+抽象属性+反例线索有增量补查。hasMore=false 只结束本页、partial 不必每次补查。有 prepare 先一次加载缺项再走 path；满足归纳条件必走 path 不跳过；召回不等于写入。协作开新事实走 memory_manage+memory_evidence，不需请记住；memory_update 仅明确控制。",
  memorySearch: "三步：①证据充分→②是否维护→③最短合法动作。关键词窄查（默认 active）带 topicHints；单事实一条充分即停，不重复微小词形变体。综合问题单例只证明该例，不足用主体+抽象属性+新增线索补查，不只围绕首命中值过滤同答案；无增量说明范围结束。hasMore=false 不证明全集。有 prepare 先一次加载缺项再走 path；满足归纳条件走 path。协作开新事实走 memory_manage+memory_evidence，不需请记住；memory_update 仅明确控制。",
});

export const CAPABILITY_ROUTING_SOURCE_SHA256 = "83dbfb0de799b5c15feeb27e39c12b61ed83b1c696ab1884c2e6c2e670e92c8f";

/**
 * HF14-03 能力路由表（唯一来源投射）：常驻描述按实际 enabled 选句、
 * loader 目录标签、SKILL 主路由与 references 同源。tools 为该 route
 * 文本点名的模型工具名（生成期提取，顺序为已知工具表序）。
 */
export const CAPABILITY_ROUTING = Object.freeze([
  {
    "id": "direct",
    "text": "普通聊天/一般知识/上下文已够→直接答，不必读 Skill、status、查库或写库。",
    "tools": []
  },
  {
    "id": "recall",
    "text": "需要过去事实/偏好/项目任务且上下文不足→context_lookup 或 memory_search；单事实充分即停，综合问题单例不足有增量补查。",
    "tools": [
      "context_lookup",
      "memory_search"
    ]
  },
  {
    "id": "collaborative_write",
    "text": "稳定事实/变化/合理 temporary/historical，协作开启→memory_manage+memory_evidence，不需用户说「请记住」；目标已存在才按需 memory_detail。",
    "tools": [
      "memory_manage",
      "memory_evidence",
      "memory_detail"
    ]
  },
  {
    "id": "explicit_control",
    "text": "明确用户记忆控制（记住/更正/遗忘/释放）→memory_update 受保护路径；create 用可证明最终事实、revise 用更正后完整事实；拒绝即终止该控制，不换工具绕过。",
    "tools": [
      "memory_update"
    ]
  },
  {
    "id": "consolidate",
    "text": "consider_consolidation/多独立来源/相关 pending 满足同方面、多独立支持、复用价值、无等价归纳、证据权限→按 path memory_observation+memory_evidence 执行，不因已能回答跳过；不满足正常结束。",
    "tools": [
      "memory_evidence",
      "memory_observation"
    ]
  }
].map((r) => Object.freeze({ ...r, tools: Object.freeze(r.tools) })));

/** loader 目录短标签（逻辑名键；目录本身由实际定义派生）。 */
export const LOADER_CATALOG_LABELS = Object.freeze({
  "memory.update": "明确用户记忆控制（记住/更正/遗忘/释放，需当轮授权）",
  "memory.manage": "新增/更新合法事实，也负责纠正、合并、补证据",
  "memory.evidence": "读取真人原文证据（target 默认 linked_only 精确原文）",
  "memory.detail": "查看记忆详情与版本（目标已存在时按需）",
  "memory.observation": "多证据归纳与维护队列",
  "history.search": "定位历史会话事件",
  "history.read": "逐字读取历史事件",
  "task.list": "任务列表/未完成清单（返回充分即答，不逐项详情）",
  "task.get": "任务详情（列表缺项/冲突/更新前核验时）",
  "task.update": "更新任务",
  "project.list": "查看项目列表",
  "project.bind": "绑定项目（需用户明确授权）",
  "umcm.status": "查看连接与状态诊断"
});
