/**
 * 适配器配置解析与默认值。
 *
 * 配置来源（后者覆盖前者）：
 *   1. 内置默认值
 *   2. 插件配置（cordis.yml 中该插件的 `config:` 段，apply(ctx, config) 的第二参数）
 *   3. 环境变量（便于 Termux / headless 复现，不要求改 profile）
 *
 * 约束：
 *   - 访问凭据只允许来自插件配置或环境变量/凭据文件，绝不写入状态文件、证据文件或工具返回值。
 *   - 所有网络目标必须是 127.0.0.1 / localhost（§10：只监听本机，不使用公网）。
 */

import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** S0 实测通过的适配基线（handoff/S0_DSH_Go_R2.1_实测报告.md §1）。 */
export const S0_BASELINE = Object.freeze({
  dshGo: '1.7.0',
  dsh: '0.2.2-rc.1',
  cordis: '4.1.0',
});

export const DEFAULTS = Object.freeze({
  coreUrl: 'http://127.0.0.1:8766',
  /** 适配器访问凭据（Core secrets.json 的 adapterToken）。 */
  token: null,
  /** 可选：从文件读取凭据（优先级低于 token 字段）。 */
  tokenFile: null,
  /** 逻辑来源 ID；为空时生成并持久化到状态文件，之后不再变化。 */
  sourceId: null,
  host: 'dsh-go',
  profile: 'default',
  /** 宿主版本声明；用于能力握手。留空则按 unverified 处理。 */
  hostVersions: { dshGo: null, dsh: null, cordis: null },
  /** 适配器自有状态目录（sourceId、ACK checkpoint、覆盖范围）。不放 Core 数据。 */
  stateDir: null,
  /** 事件批合并窗口（§9.2：事件批异步 1–2 秒合并）。 */
  batchIntervalMs: 1000,
  /** 单批事件上限（Core LIMITS.maxEventsPerBatch = 64）。 */
  maxBatchEvents: 64,
  /** 单次事件上传超时（§9.2：单次事件上传超时 2s）。 */
  uploadTimeoutMs: 2000,
  /** 模型工具查询超时（有界失败，不阻塞原生聊天）。 */
  toolTimeoutMs: 2500,
  /** HF8-01 当轮真人证据 ACK 有界等待上限（ms）；不等全会话排空。 */
  currentEvidenceWaitMs: 1500,
  /** 连续失败退避区间（§9.2：连续失败短时退避 5–30s）。 */
  backoffMinMs: 5000,
  backoffMaxMs: 30000,
  /** 写操作授权策略：deny（默认，关闭）| human_turn（需当轮真人明确授权短语）。 */
  writePolicy: 'deny',
  /** M4.1 协作式管理工具暴露开关（默认关；Core 所有者策略仍为权威裁决）。 */
  collaborativeEnabled: false,
  observationEnabled: false,
  /**
   * M4.3 Rework1 F01：正式 Memory Skill 工具短指导开关（独立布尔，默认 false）。
   * false/旧 profile 省略 ⇒ context_lookup/memory_search 使用 M4.2 Rework7 基线描述；
   * true ⇒ 使用 Skill 短指导描述。仅切换工具说明文案，不启用/关闭协作、Observation、
   * 写策略、历史策略或 Embedding，不授予任何权限，也不控制宿主原生 Skill 目录的加载。
   */
  memorySkillEnabled: false,
  /** human_turn 策略下认可的授权短语（默认空 ⇒ 等价 deny）。 */
  writeAuthorizationPhrases: [],
  /** project.bind 专用授权短语（默认空 ⇒ 绑定一律拒绝，交所有者 CLI）。与写短语互不通用。 */
  projectBindAuthorizationPhrases: [],
  /** 工具回执渲染预算（字符）；超出部分截断并标注，保证模型能读到实际数据又不突破预算。 */
  toolRenderMaxChars: 4000,
  /** 用户显式查原件（explicitUserHistoryRequest）策略：deny | human_turn。 */
  historyOriginalPolicy: 'deny',
  /**
   * H03：Core 签发的显式历史查阅授权凭证 ID（由所有者管理入口或可信宿主入口签发）。
   * 缺省 null（或空串）⇒ 适配器不请求显式原件；适配器自身不构成授权，
   * 即使当轮真人说了授权短语也不会提权。只声明一次，不得重复。
   */
  explicitGrantId: null,
  /** 工具名前缀；默认空即使用冻结规格 §9.4 的原名。 */
  toolNamePrefix: '',
  /**
   * HF11-01 工具暴露策略：full（全部定义直接注册）| lazy（常驻三入口 +
   * umcm_tools loader，其余实际启用定义按 Agent 按需加载）。
   * 旧配置未声明维持 full，避免升级改变现有暴露；无 hybrid 常设模式，
   * 非法值明确配置错误。lazy 在宿主不支持 native registry 时启动阶段
   * 安全 full fallback 并报告 requested/effective/reason（见 exposure.js）。
   * 模式启动时固定，改动须卸载/重载插件或重启。
   */
  exposureStrategy: 'full',
  /**
   * HF14-03 lazy 常驻子选项：default（旧 lazy4：context_lookup/
   * memory_search/memory_update + umcm_tools）| read_only（B3：
   * context_lookup/memory_search + umcm_tools，memory_update 仍为可
   * 加载的明确控制工具，业务 schema/权限/守卫/回执完全相同）。
   * 旧配置省略维持 default，full 默认与旧 lazy4 安装不受影响；
   * 仅 exposureStrategy=lazy 时有意义，full 显式 read_only 为配置
   * 错误（不静默忽略）。无环境变量覆盖，不按用户文本动态切换。
   */
  lazyResidentProfile: 'default',
  /**
   * HF12-01 可信宿主解析锚点（可选，默认 null）：指向真实宿主依赖树内经核验的
   * 本地包入口或 package.json（本地绝对路径或 file URL），供 lazy 解析宿主
   * 原生 @deepseek-ai/dsh-tools 时作为 createRequire 基准。插件经 profile
   * link: 装入外部目录时，裸包名解析跟随插件实际位置而非宿主依赖树，
   * 锚点使解析回到宿主正在使用的同一原生模块。仅管理员启动配置可设，
   * 模型/工具参数不可控制，且不设环境变量覆盖（启动安全配置不经环境改写）。
   * 旧配置省略 = null，保留标准裸解析；full 模式不因锚点缺失或路径不可用
   * 而不能启动（仅 lazy 解析时才校验存在性，失败走 full fallback 并报告
   * 准确原因）。锚点本身不是待执行脚本，解析目标固定为宿主原生包公开导出。
   */
  nativeRegistryHostAnchor: null,
  /**
   * HF13-01 受信宿主 binding（可选，默认 null）：宿主侧以其真实 ESM
   * 解析上下文对固定公开导出 @deepseek-ai/dsh-tools/pipeline 做
   * import.meta.resolve 后传入的本地 file URL（或安装 helper 从已验证
   * 宿主包 root 给出的入口 file URL）。resolver 加载前核对 package
   * name/version/root 与入口归属；与 nativeRegistryHostAnchor 同时
   * 给出时两处 package root 必须一致（同名第二份拒绝）。只接受本地
   * file URL（不接受远程/query/hash/任意 JS 路径），仅管理员启动
   * 配置可设、无环境变量覆盖；旧配置省略 = null，走锚点/裸解析；
   * full 不因其缺失或入口不可用而不能启动（仅 lazy 解析时核验）。
   */
  nativeRegistryEntryUrl: null,
  /**
   * HF13-01 可选期望宿主包版本（默认 null = 不限定）：给出时 resolver
   * 核对 @deepseek-ai/dsh-tools manifest version 必须与之完全一致，
   * 不一致拒绝加载并 full fallback，防止升级后静默串用旧/新副本。
   * 仅管理员启动配置，无环境变量覆盖；full 不受影响。
   */
  nativeRegistryExpectedVersion: null,
  /** 是否采集 assistant/chunk（token 级原始流，默认关闭：体积巨大且非会话事件）。 */
  collectAssistantChunks: false,
  /** 是否采集 request/header（含完整系统提示词，默认关闭）。 */
  collectRequestHeader: false,
  /** 证据目录（实机验收用）；为空则不写证据文件。 */
  evidenceDir: null,
  /** 日志级别：debug | info | warn | error | silent */
  logLevel: 'info',
  /** 状态文件中保留的真人事件指纹上限（跨会话继承去重）。 */
  maxHumanFingerprints: 5000,
  /**
   * HF8-03 有界同步：普通队列字节预算（raw+base64+text 近似）。
   * 默认全局 48MiB / 每会话 24MiB；单条超预算事件单独导入、不拒绝，
   * 不设历史总量上限。补采分片与单批字节同属有界调度参数。
   */
  collectorQueueGlobalBytes: 48 * 1024 * 1024,
  collectorQueuePerSessionBytes: 24 * 1024 * 1024,
  collectorQueueMaxPerSession: 2000,
  collectorQueueMaxGlobal: 10000,
  collectorIntakeSliceEvents: 256,
  collectorIntakeSliceBytes: 1024 * 1024,
  collectorIntakeSliceMs: 8,
  collectorBatchBytes: 2 * 1024 * 1024,
  /**
   * S4 C01：需要观察的宿主公开压缩相关事件类型名（默认空）。
   * 空表示不声明任何压缩事件语义；观察只记录，不改写历史、不映射 supersede、不声称投影。
   */
  compactEventTypes: [],
  /**
   * S4 C02：需要采集真实用量的宿主公开事件类型名（默认空 = 不采集）。
   * 只有同时配置 usagePaths 的可核实字段路径才会摄入；缺路径一律不写账本。
   */
  usageEventTypes: [],
  /** 用量字段路径（点分路径，指向事件对象内的字段）；未配置项表示该字段不采集/未知。 */
  usagePaths: {
    requestKey: null,
    attemptKey: null,
    revision: null,
    uncachedIn: null,
    cachedIn: null,
    cacheWrite: null,
    outTokens: null,
    final: null,
  },
  /** provider 字段语义是否已核实（未核实则 Core 不计算总输入与缓存命中）。 */
  usageFieldSemantics: 'unverified',
  /** 用量分类（不得为 extraction：S2 提取账本专用）。 */
  usageCategory: 'host_chat',
});

const USAGE_PATH_KEYS = Object.freeze([
  'requestKey', 'attemptKey', 'revision', 'uncachedIn', 'cachedIn', 'cacheWrite', 'outTokens', 'final',
]);

const ENV_KEYS = {
  UMCM_CORE_URL: 'coreUrl',
  UMCM_ADAPTER_TOKEN: 'token',
  UMCM_ADAPTER_TOKEN_FILE: 'tokenFile',
  UMCM_SOURCE_ID: 'sourceId',
  UMCM_HOST: 'host',
  UMCM_PROFILE: 'profile',
  UMCM_DSH_GO_VERSION: 'hostVersions.dshGo',
  UMCM_DSH_VERSION: 'hostVersions.dsh',
  UMCM_CORDIS_VERSION: 'hostVersions.cordis',
  UMCM_ADAPTER_STATE_DIR: 'stateDir',
  UMCM_EVIDENCE_DIR: 'evidenceDir',
  UMCM_WRITE_POLICY: 'writePolicy',
  UMCM_LOG_LEVEL: 'logLevel',
};

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * G08：唯一、明确的本地路径解析规则（tokenFile / stateDir / evidenceDir / usagePaths 共用）。
 *
 * - 绝对路径：原样使用。
 * - "~/" 或 "~"：展开为 HOME；HOME 无法确定时抛错，绝不退化为当前目录或相对路径。
 * - 相对路径：固定以「本适配器包根目录」为基准解析（不随进程启动目录变化），
 *   解析结果连同基准一起记录在 cfg.resolvedPaths 中，便于核验。
 * - 解析失败一律抛 ConfigError，不得静默转换为「缺少凭据」。
 */
const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function resolveUserPath(value, env = process.env, label = 'path') {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ConfigError(`配置 ${label} 必须是非空路径字符串`);
  }
  if (value === '~' || value.startsWith('~/')) {
    const home = typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : null;
    const resolvedHome = home ?? (() => {
      try {
        const h = homedir();
        return typeof h === 'string' && h.length > 0 ? h : null;
      } catch {
        return null;
      }
    })();
    if (resolvedHome === null) {
      throw new ConfigError(`无法展开 ${label}="${value}"：HOME 未设置且无法确定用户主目录`);
    }
    return value === '~' ? resolvedHome : path.join(resolvedHome, value.slice(2));
  }
  if (path.isAbsolute(value)) return value;
  return path.resolve(PLUGIN_ROOT, value);
}

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function setPath(target, path, value) {
  const parts = path.split('.');
  let cur = target;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const k = parts[i];
    if (typeof cur[k] !== 'object' || cur[k] === null) cur[k] = {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
}

function asInt(v, name, min, max) {
  const n = typeof v === 'string' ? Number(v) : v;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new ConfigError(`配置 ${name} 必须是 ${min}..${max} 的整数`);
  }
  return n;
}

function asStringArray(v, name, maxLen = 32, itemMax = 200) {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v)) throw new ConfigError(`配置 ${name} 必须是字符串数组`);
  if (v.length > maxLen) throw new ConfigError(`配置 ${name} 超过 ${maxLen} 项`);
  return v.map((s) => {
    if (typeof s !== 'string' || s.length === 0 || s.length > itemMax) {
      throw new ConfigError(`配置 ${name} 的元素必须是非空字符串（≤${itemMax} 字符）`);
    }
    return s;
  });
}

/**
 * 解析并校验配置。返回的对象是冻结的普通对象；token 字段保留在内存中，
 * 但任何对外输出（status/工具返回值/日志/证据）都不得包含它。
 */
export function resolveConfig(raw, env = process.env) {
  // 嵌套默认值必须逐份复制：否则一次校验失败会把输入写进共享的 DEFAULTS（跨调用污染）。
  const cfg = {
    ...DEFAULTS,
    hostVersions: { ...DEFAULTS.hostVersions },
    usagePaths: { ...DEFAULTS.usagePaths },
  };
  const input = raw && typeof raw === 'object' ? raw : {};
  for (const [k, v] of Object.entries(input)) {
    if (!(k in DEFAULTS)) throw new ConfigError(`未知配置项 ${k}`);
    if (k === 'usagePaths') {
      if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
        for (const [pk, pv] of Object.entries(v)) {
          if (!USAGE_PATH_KEYS.includes(pk)) throw new ConfigError(`未知 usagePaths.${pk}`);
          cfg.usagePaths[pk] = pv === null || pv === undefined ? null : String(pv);
        }
      } else if (v !== null && v !== undefined) {
        throw new ConfigError('usagePaths 必须是对象');
      }
      continue;
    }
    if (k === 'hostVersions') {
      if (v !== null && typeof v === 'object') {
        for (const [hk, hv] of Object.entries(v)) {
          if (!['dshGo', 'dsh', 'cordis'].includes(hk)) throw new ConfigError(`未知 hostVersions.${hk}`);
          cfg.hostVersions[hk] = hv === null || hv === undefined ? null : String(hv);
        }
      }
      continue;
    }
    if (v !== undefined) cfg[k] = v;
  }
  for (const [envKey, path] of Object.entries(ENV_KEYS)) {
    const v = env[envKey];
    if (v === undefined || v === '') continue;
    setPath(cfg, path, v);
  }

  // 归一化与校验
  let url;
  try {
    url = new URL(String(cfg.coreUrl));
  } catch {
    throw new ConfigError('coreUrl 不是合法 URL');
  }
  if (url.protocol !== 'http:') throw new ConfigError('coreUrl 只支持 http（§10：仅本机，不使用 HTTPS/公网）');
  if (!LOCAL_HOSTS.has(url.hostname)) throw new ConfigError('coreUrl 只允许 127.0.0.1 / localhost（§10）');
  cfg.coreUrl = `${url.protocol}//${url.host}`;

  if (cfg.token !== null && cfg.token !== undefined) {
    if (typeof cfg.token !== 'string' || cfg.token.length === 0) throw new ConfigError('token 必须是非空字符串');
  }
  if (cfg.tokenFile !== null && cfg.tokenFile !== undefined && typeof cfg.tokenFile !== 'string') {
    throw new ConfigError('tokenFile 必须是文件路径字符串');
  }
  if (cfg.sourceId !== null && cfg.sourceId !== undefined) {
    if (typeof cfg.sourceId !== 'string' || !/^[\x20-\x7e]{1,128}$/.test(cfg.sourceId)) {
      throw new ConfigError('sourceId 必须是 1..128 个可打印 ASCII 字符');
    }
  }
  for (const k of ['host', 'profile']) {
    if (typeof cfg[k] !== 'string' || cfg[k].length === 0 || cfg[k].length > 128) {
      throw new ConfigError(`配置 ${k} 必须是 1..128 字符的字符串`);
    }
  }
  cfg.batchIntervalMs = asInt(cfg.batchIntervalMs, 'batchIntervalMs', 100, 5000);
  cfg.maxBatchEvents = asInt(cfg.maxBatchEvents, 'maxBatchEvents', 1, 64);
  cfg.uploadTimeoutMs = asInt(cfg.uploadTimeoutMs, 'uploadTimeoutMs', 200, 10000);
  cfg.toolTimeoutMs = asInt(cfg.toolTimeoutMs, 'toolTimeoutMs', 200, 15000);
  cfg.currentEvidenceWaitMs = asInt(cfg.currentEvidenceWaitMs, 'currentEvidenceWaitMs', 0, 10000);
  cfg.backoffMinMs = asInt(cfg.backoffMinMs, 'backoffMinMs', 500, 60000);
  cfg.backoffMaxMs = asInt(cfg.backoffMaxMs, 'backoffMaxMs', cfg.backoffMinMs, 120000);
  cfg.maxHumanFingerprints = asInt(cfg.maxHumanFingerprints, 'maxHumanFingerprints', 100, 100000);
  cfg.collectorQueueGlobalBytes = asInt(cfg.collectorQueueGlobalBytes, 'collectorQueueGlobalBytes', 1024 * 1024, 256 * 1024 * 1024);
  cfg.collectorQueuePerSessionBytes = asInt(cfg.collectorQueuePerSessionBytes, 'collectorQueuePerSessionBytes', 256 * 1024, 256 * 1024 * 1024);
  cfg.collectorQueueMaxPerSession = asInt(cfg.collectorQueueMaxPerSession, 'collectorQueueMaxPerSession', 16, 100000);
  cfg.collectorQueueMaxGlobal = asInt(cfg.collectorQueueMaxGlobal, 'collectorQueueMaxGlobal', 16, 1000000);
  cfg.collectorIntakeSliceEvents = asInt(cfg.collectorIntakeSliceEvents, 'collectorIntakeSliceEvents', 1, 100000);
  cfg.collectorIntakeSliceBytes = asInt(cfg.collectorIntakeSliceBytes, 'collectorIntakeSliceBytes', 16384, 256 * 1024 * 1024);
  cfg.collectorIntakeSliceMs = asInt(cfg.collectorIntakeSliceMs, 'collectorIntakeSliceMs', 1, 1000);
  cfg.collectorBatchBytes = asInt(cfg.collectorBatchBytes, 'collectorBatchBytes', 16384, 256 * 1024 * 1024);
  if (typeof cfg.collaborativeEnabled !== 'boolean') throw new ConfigError('collaborativeEnabled 必须是布尔值');
  if (cfg.observationEnabled === undefined) cfg.observationEnabled = false;
  if (typeof cfg.observationEnabled !== 'boolean') throw new ConfigError('observationEnabled 必须是布尔值');
  // F01：省略/undefined 已由 DEFAULTS 归一为 false；显式 null、字符串 "true"、数字等一律报错，不作真值转换。
  if (typeof cfg.memorySkillEnabled !== 'boolean') throw new ConfigError('memorySkillEnabled 必须是布尔值');
  if (!['deny', 'human_turn'].includes(cfg.writePolicy)) {
    throw new ConfigError("writePolicy 只能是 'deny' 或 'human_turn'");
  }
  // S5 收口：explicitGrantId 只读取一次、只校验一次；null / 空串等价于「无凭证」。
  if (cfg.explicitGrantId !== null && cfg.explicitGrantId !== undefined) {
    if (typeof cfg.explicitGrantId !== 'string') {
      throw new ConfigError('explicitGrantId 必须是字符串或 null');
    }
    if (cfg.explicitGrantId.length > 256) {
      throw new ConfigError('explicitGrantId 长度不得超过 256');
    }
    if (cfg.explicitGrantId.length === 0) cfg.explicitGrantId = null;
  }
  if (!['deny', 'human_turn'].includes(cfg.historyOriginalPolicy)) {
    throw new ConfigError("historyOriginalPolicy 只能是 'deny' 或 'human_turn'");
  }
  cfg.writeAuthorizationPhrases = asStringArray(cfg.writeAuthorizationPhrases, 'writeAuthorizationPhrases');
  cfg.projectBindAuthorizationPhrases = asStringArray(
    cfg.projectBindAuthorizationPhrases,
    'projectBindAuthorizationPhrases',
  );
  cfg.toolRenderMaxChars = asInt(cfg.toolRenderMaxChars, 'toolRenderMaxChars', 200, 20000);
  cfg.compactEventTypes = asStringArray(cfg.compactEventTypes, 'compactEventTypes', 16, 120);
  cfg.usageEventTypes = asStringArray(cfg.usageEventTypes, 'usageEventTypes', 16, 120);
  for (const pk of USAGE_PATH_KEYS) {
    const pv = cfg.usagePaths[pk];
    if (pv === null || pv === undefined) {
      cfg.usagePaths[pk] = null;
      continue;
    }
    if (typeof pv !== 'string' || pv.length === 0 || pv.length > 200) {
      throw new ConfigError(`usagePaths.${pk} 必须是非空字符串或 null`);
    }
  }
  if (!['verified', 'unverified'].includes(cfg.usageFieldSemantics)) {
    throw new ConfigError("usageFieldSemantics 只能是 'verified' 或 'unverified'");
  }
  if (typeof cfg.usageCategory !== 'string' || cfg.usageCategory.length === 0 || cfg.usageCategory.length > 64) {
    throw new ConfigError('usageCategory 必须是 1..64 字符');
  }
  if (cfg.usageCategory === 'extraction') {
    throw new ConfigError('usageCategory 不得为 extraction（S2 提取账本专用，适配器不得写入）');
  }
  if (cfg.writePolicy === 'human_turn' && cfg.writeAuthorizationPhrases.length === 0) {
    // 显式说明：没有短语即无法证明授权，等价于关闭。
    cfg.writePolicy = 'deny';
  }
  if (cfg.historyOriginalPolicy === 'human_turn' && cfg.writeAuthorizationPhrases.length === 0) {
    cfg.historyOriginalPolicy = 'deny';
  }
  if (!['full', 'lazy'].includes(cfg.exposureStrategy)) {
    throw new ConfigError("exposureStrategy 只能是 'full' 或 'lazy'（旧配置省略维持 full；无 hybrid 模式）");
  }
  if (cfg.lazyResidentProfile === undefined) cfg.lazyResidentProfile = 'default';
  if (!['default', 'read_only'].includes(cfg.lazyResidentProfile)) {
    throw new ConfigError("lazyResidentProfile 只能是 'default' 或 'read_only'（旧配置省略维持 default 旧 lazy4）");
  }
  if (cfg.lazyResidentProfile === 'read_only' && cfg.exposureStrategy !== 'lazy') {
    throw new ConfigError("lazyResidentProfile='read_only' 仅适用于 exposureStrategy='lazy'（full 全部直接注册，无常驻子集）");
  }
  // HF12-01：锚点只做形态校验（本地绝对路径 / file URL），不查存在性——
  // full 不因锚点路径不可用而不能启动；存在性与包身份由 lazy resolver 在
  // apply/reload 时核验，失败走 full fallback。相对路径与 ~/ 不接受：
  // 解析基准不得随 cwd 或 HOME 漂移。无环境变量覆盖（见 ENV_KEYS 未登记）。
  if (cfg.nativeRegistryHostAnchor === undefined) cfg.nativeRegistryHostAnchor = null;
  if (cfg.nativeRegistryHostAnchor !== null) {
    const anchor = cfg.nativeRegistryHostAnchor;
    if (typeof anchor !== 'string' || anchor.length === 0 || anchor.length > 4096
      || anchor.includes('\0')) {
      throw new ConfigError('nativeRegistryHostAnchor 必须是本地绝对路径、file URL 或 null');
    }
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(anchor) && !anchor.startsWith('file:')) {
      throw new ConfigError('nativeRegistryHostAnchor 只接受本地绝对路径或 file URL（不接受远程/其他协议）');
    }
    if (anchor.startsWith('file:')) {
      let anchorPath;
      try {
        anchorPath = fileURLToPath(anchor);
      } catch {
        throw new ConfigError('nativeRegistryHostAnchor 不是合法 file URL');
      }
      if (!path.isAbsolute(anchorPath)) {
        throw new ConfigError('nativeRegistryHostAnchor 必须是本地绝对路径或 file URL');
      }
      cfg.nativeRegistryHostAnchor = anchorPath;
    } else if (!path.isAbsolute(anchor)) {
      throw new ConfigError('nativeRegistryHostAnchor 必须是本地绝对路径或 file URL（不接受相对路径或 ~/）');
    }
  }
  // HF13-01：entryUrl/expectedVersion 只做形态校验，不查存在性——
  // full 不因入口不可用而不能启动；包身份由 lazy resolver 核验。
  if (cfg.nativeRegistryEntryUrl === undefined) cfg.nativeRegistryEntryUrl = null;
  if (cfg.nativeRegistryEntryUrl !== null) {
    const entryUrl = cfg.nativeRegistryEntryUrl;
    if (typeof entryUrl !== 'string' || entryUrl.length === 0 || entryUrl.length > 4096
      || entryUrl.includes('\0')) {
      throw new ConfigError('nativeRegistryEntryUrl 必须是本地 file URL 或 null');
    }
    let parsed;
    try {
      parsed = new URL(entryUrl);
    } catch {
      throw new ConfigError('nativeRegistryEntryUrl 必须是本地 file URL（宿主侧 import.meta.resolve 结果）或 null');
    }
    if (parsed.protocol !== 'file:' || parsed.username || parsed.password
      || (parsed.hostname !== '' && parsed.hostname !== 'localhost')
      || parsed.search || parsed.hash) {
      throw new ConfigError('nativeRegistryEntryUrl 只接受本地 file URL（不接受远程/凭据/query/hash）');
    }
    let entryPath;
    try {
      entryPath = fileURLToPath(parsed);
    } catch {
      throw new ConfigError('nativeRegistryEntryUrl 不是合法 file URL');
    }
    if (!path.isAbsolute(entryPath)) {
      throw new ConfigError('nativeRegistryEntryUrl 必须是本地 file URL');
    }
    cfg.nativeRegistryEntryUrl = parsed.href;
  }
  if (cfg.nativeRegistryExpectedVersion === undefined) cfg.nativeRegistryExpectedVersion = null;
  if (cfg.nativeRegistryExpectedVersion !== null
    && (typeof cfg.nativeRegistryExpectedVersion !== 'string'
      || cfg.nativeRegistryExpectedVersion.length === 0
      || cfg.nativeRegistryExpectedVersion.length > 64
      || /[\u0000-\u001f\u007f]/.test(cfg.nativeRegistryExpectedVersion))) {
    throw new ConfigError('nativeRegistryExpectedVersion 必须是 1..64 字符版本字符串或 null');
  }
  if (typeof cfg.toolNamePrefix !== 'string' || !/^[a-zA-Z0-9_-]{0,32}$/.test(cfg.toolNamePrefix)) {
    throw new ConfigError('toolNamePrefix 只能包含 a-zA-Z0-9_-（≤32）；模型可见注册名不允许句点');
  }
  if (!['debug', 'info', 'warn', 'error', 'silent'].includes(cfg.logLevel)) {
    throw new ConfigError('logLevel 只能是 debug/info/warn/error/silent');
  }
  for (const k of ['stateDir', 'evidenceDir', 'tokenFile']) {
    if (cfg[k] !== null && cfg[k] !== undefined && typeof cfg[k] !== 'string') {
      throw new ConfigError(`配置 ${k} 必须是路径字符串或 null`);
    }
  }
  // G08：所有用户可配置路径在归一化阶段一次性解析并记录，调用方不再各自展开。
  const resolvedPaths = { base: PLUGIN_ROOT };
  for (const k of ['stateDir', 'evidenceDir', 'tokenFile']) {
    if (cfg[k] !== null && cfg[k] !== undefined) {
      resolvedPaths[k] = resolveUserPath(cfg[k], env, k);
      cfg[k] = resolvedPaths[k];
    }
  }
  // usagePaths 是「用量字段选择器」（JSON 字段路径），不是本地文件路径，不做文件系统解析。
  cfg.resolvedPaths = Object.freeze(resolvedPaths);
  for (const k of ['collectAssistantChunks', 'collectRequestHeader']) {
    if (typeof cfg[k] !== 'boolean') throw new ConfigError(`配置 ${k} 必须是布尔值`);
  }
  return Object.freeze(cfg);
}

/** 读取凭据：配置 token 优先，其次 tokenFile。读不到返回 null（由调用方决定如何降级）。 */
export function readToken(cfg) {
  if (typeof cfg.token === 'string' && cfg.token.length > 0) return cfg.token;
  if (typeof cfg.tokenFile === 'string' && cfg.tokenFile.length > 0) {
    // G08：凭据文件缺失、不可读或内容无效必须明确报错，不得静默降级为「没有凭据」。
    let raw;
    try {
      raw = readFileSync(cfg.tokenFile, 'utf8');
    } catch (err) {
      throw new ConfigError(`无法读取 tokenFile：${cfg.tokenFile}（${err?.code ?? 'read_failed'}）`);
    }
    const v = raw.trim();
    if (v.length === 0) throw new ConfigError(`tokenFile 内容为空：${cfg.tokenFile}`);
    if (!/^[\x21-\x7e]{16,512}$/.test(v)) {
      throw new ConfigError(`tokenFile 内容不是合法凭据（应为 16..512 个可打印 ASCII 字符）：${cfg.tokenFile}`);
    }
    try {
      const st = statSync(cfg.tokenFile);
      // 仅提示：跨应用文件隔离下权限位可能不可控，不能据此判定安全。
      if (typeof st.mode === 'number' && (st.mode & 0o077) !== 0) {
        process.emitWarning(`[umcm] tokenFile 权限过宽（建议 0600）：${cfg.tokenFile}`);
      }
    } catch {
      /* 权限提示失败不影响读取结果 */
    }
    return v;
  }
  return null;
}

/**
 * 探测宿主运行时事实（只读、失败即降级）。
 * 这些事实只用于状态展示与能力判定，不构成对真实宿主行为的实测结论。
 */
export function detectHostFacts(ctx) {
  const facts = {
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cordisPackage: null,
    dshSessionPackage: null,
    api: {
      ctxOn: typeof ctx?.on === 'function',
      toolsRegister: typeof ctx?.tools?.register === 'function',
      sessionsService: typeof ctx?.get === 'function' ? hasService(ctx, 'sessions') : false,
    },
  };
  try {
    const req = createRequire(import.meta.url);
    facts.cordisPackage = readVersion(req, '@deepseek-ai/cordis/package.json');
    facts.dshSessionPackage = readVersion(req, '@deepseek-ai/dsh-session/package.json');
  } catch {
    /* 宿主包不可解析时保持 null */
  }
  return facts;
}

function hasService(ctx, name) {
  try {
    return ctx.get(name) !== undefined && ctx.get(name) !== null;
  } catch {
    return false;
  }
}

function readVersion(req, spec) {
  try {
    const p = req.resolve(spec);
    const v = JSON.parse(readFileSync(p, 'utf8')).version;
    return typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}

/** Core 的 version 字段是字符串：把结构化版本压成稳定可比较的文本。 */
export function formatVersion(versions) {
  const v = versions ?? {};
  return `dsh-go=${v.dshGo ?? 'unknown'};dsh=${v.dsh ?? 'unknown'};cordis=${v.cordis ?? 'unknown'}`;
}

/**
 * 能力握手（§9.1）。能力按实际 host/runtime version 记录：
 * 版本与 S0 实测基线一致才给 verified；版本未知或变化一律降回 unverified。
 * dynamicInject 在当前 Go 上有 S0 的负面实测证据，固定为 unsupported。
 */
export function computeCapabilities(cfg, facts, sessionApi) {
  const declared = cfg.hostVersions ?? {};
  const cordis = declared.cordis ?? facts?.cordisPackage ?? null;
  const versions = {
    dshGo: declared.dshGo ?? null,
    dsh: declared.dsh ?? null,
    cordis,
  };
  const baselineMatch =
    versions.dshGo === S0_BASELINE.dshGo &&
    versions.dsh === S0_BASELINE.dsh &&
    versions.cordis === S0_BASELINE.cordis;
  const hasLive = facts?.api?.ctxOn === true;
  // sessionApi 为 null 表示「尚未见到任何会话」，此时不据此判定能力缺失；
  // 首次 session/created 后由 index.js 重新评估并在变化时重新登记。
  const hasBackfill = sessionApi == null
    ? true
    : sessionApi.snapshotEvents === true || sessionApi.events === true;
  const verified = baselineMatch && hasLive && hasBackfill;
  const caps = {
    liveEvents: !hasLive ? 'unsupported' : verified ? 'verified' : 'unverified',
    backfill: !hasBackfill ? 'unsupported' : verified ? 'verified' : 'unverified',
    humanSource: verified ? 'verified' : 'unverified',
    // S0：Go 请求副本注入不可用（buildRequest 冻结、next(modified) 无效）。
    dynamicInject: baselineMatch ? 'unsupported' : 'unverified',
    // 仅入口观测有证据，最终出站未验证。
    observeRequest: 'unverified',
    // S4 C01：只观察公开事件；未取得真实宿主证据前保持 unverified。
    compactionEvents: 'unverified',
    // 本适配器不采集附件、不写用量账本、不使用宿主消息投影。
    attachments: 'unsupported',
    // S4 C02：未配置可核实字段路径时不采集（unsupported）；配置后仅表示开始观察，仍为 unverified。
    usage:
      Array.isArray(cfg?.usageEventTypes) &&
      cfg.usageEventTypes.length > 0 &&
      typeof cfg?.usagePaths?.requestKey === 'string' &&
      cfg.usagePaths.requestKey.length > 0
        ? 'unverified'
        : 'unsupported',
    projection: 'unsupported',
  };
  return { capabilities: caps, versions, baselineMatch };
}
