/**
 * S5-M3.1 R02/S01–S04：检索开关配置与属性/关系级相关性评估。
 *
 * 开关设计：九个机制各自独立可启停，配置对象贯穿 candidates → retrieve → context。
 * - queryExpansion：概念同义词扩展进入语义路径预筛选；
 * - conceptVocabulary：概念词表参与语义相似/查询理解/分面评估；
 * - entityAliases：静态别名（keywords 别名匹配 + 内置已知别名规范化，subject/exact 路径）；
 * - entityRegistry：migration 007 实体注册表（用户声明/已确认 active 别名扩展与
 *   实体路径，S5-M3.2 D1）。与 entityAliases 独立启停：关注册表不影响静态别名，
 *   关静态别名不影响注册表；推测/pending 别名永不进扩展（entity.ts 保证）；
 * - ngramPath：字符 n-gram 相似度分量；
 * - embeddingPath：可选 Embedding 候选路径（S5-M3.2 生产闭环，见 embedding.ts）。
 *   默认关闭；用户主动配置 Provider 后由协调层异步预计算查询向量与版本级候选，
 *   再以 embeddingCandidates（或同步 embeddingSearch）注入统一候选引擎。
 *   无注入时状态标 NOT_RUN_MODEL/DEFERRED，绝不伪造向量候选；预计算失败以
 *   embeddingDegradation 标记降级并回退 M3.1 路径，不阻断普通查询。
 * - rrfFusion：多路径 RRF 累加（关 = 只取最强单路径，相关路径重复命中不叠加）；
 * - semanticRerank：语义分参与排序（关 = 只发现候选、不影响名次）；
 * - relevanceAdmission：路径准入 + 分面（属性/关系/主体/时态/极性）准入；
 * - multiFactCoverage：多事实覆盖选择（selectMemories 贪心增益，ContextPlan 层）。
 *
 * 分面评估只使用既有概念词表的角色划分与通用语言结构（主体指称、领属链、
 * 子属性复合词、时态/计划/喜好立场、否定），不新增评测驱动词表：
 * 主题/实体匹配不代替属性与关系判断——问主力机不注入喜好/计划/保护壳/备用机，
 * 问现居城市不注入家人/好友住处，问属性（号码/体重/职位…）不以同实体事实冒充。
 */
import { CONCEPT_GROUPS, conceptsOf } from './semantic';
import { normalizeText } from './tokenize';

export type RetrievalSwitches = {
  queryExpansion: boolean;
  conceptVocabulary: boolean;
  entityAliases: boolean;
  entityRegistry: boolean;
  ngramPath: boolean;
  embeddingPath: boolean;
  rrfFusion: boolean;
  semanticRerank: boolean;
  relevanceAdmission: boolean;
  multiFactCoverage: boolean;
};

export const RETRIEVAL_SWITCH_NAMES = [
  'queryExpansion', 'conceptVocabulary', 'entityAliases', 'entityRegistry', 'ngramPath', 'embeddingPath',
  'rrfFusion', 'semanticRerank', 'relevanceAdmission', 'multiFactCoverage',
] as const satisfies readonly (keyof RetrievalSwitches)[];

/**
 * 版本级 Embedding 命中（S5-M3.2）：memoryId+revision+模型身份+索引版本+
 * 规范化版本+内容指纹+score 全程传递。candidates 的 embedding 路径以权威库
 * 复验 revision/指纹/资格/时间/作用域/证据：历史版本命中直接丢弃，
 * 绝不映射为当前版本。revision 等版本字段缺省仅为旧注入兼容（标 unversioned
 * 诊断），生产闭环（embedding.ts EmbeddingService）始终携带完整版本身份。
 */
export type EmbeddingCandidateHit = {
  memoryId: string;
  score: number;
  revision?: number;
  providerId?: string;
  modelId?: string;
  modelVersion?: string;
  indexVersion?: string;
  normalizationVersion?: string;
  dimension?: number;
  contentFingerprint?: string | null;
};

/** 期望的模型/索引身份：命中携带的身份与之不一致时丢弃（不混模型/维度）。 */
export type EmbeddingExpectedIdentity = {
  providerId?: string;
  modelId?: string;
  modelVersion?: string;
  indexVersion?: string;
  normalizationVersion?: string;
  dimension?: number;
};

/**
 * 无词汇重合准入阈值（S5-M3.2）。缺省值基于本地确定性哈希测试 Provider 的
 * 分数分布校准，仅验工程链路，**不可迁移到真实模型**；真实模型须以
 * scripts/eval/m32-embedding-model-eval.mjs 的分布报告重新校准后经配置注入。
 */
export type EmbeddingAdmissionConfig = {
  /** 余弦硬下限：低于此分无论其他支持如何都不以 embedding 单独准入。 */
  floor?: number;
  /** 无词汇重合且无分面支持时的高门槛。 */
  noOverlapFloor?: number;
  /** 与次名（不同 memory）的最小分差；分差不足且分布平坦时视为无答案风险。 */
  minGap?: number;
  /** 分数分布 z 分下限（相对本次命中分布）。 */
  minZScore?: number;
};

/** Embedding 候选来源：同步索引检索（查询向量由协调层异步预计算后闭包注入）。 */
export type EmbeddingSearch = (text: string, limit: number) => EmbeddingCandidateHit[];

export type RetrievalConfig = Partial<RetrievalSwitches> & {
  /**
   * 准入强度（质量曲线用）：0 = 等价关闭准入；1 = 生产默认；
   * >1 更严（软失配也拒绝），<1 更宽（只拒绝硬失配）。
   */
  admissionStrength?: number;
  /** 真实 Embedding 索引检索；缺省 = 无真实环境，embeddingPath 标 NOT_RUN_MODEL。 */
  embeddingSearch?: EmbeddingSearch | null;
  embeddingProviderId?: string;
  /**
   * 协调层异步预计算的版本级候选（EmbeddingService.prepareQueryCandidates）。
   * 与 embeddingSearch 二选一，candidates 优先；空数组 = 已预计算但无命中/已降级。
   */
  embeddingCandidates?: EmbeddingCandidateHit[] | null;
  /** 预计算降级原因码（如 timeout/network/not_configured）；存在时状态标 degraded。 */
  embeddingDegradation?: string | null;
  /** 期望模型/索引身份，命中身份不一致时丢弃。 */
  embeddingIdentity?: EmbeddingExpectedIdentity | null;
  /** 无词汇重合准入阈值（真实模型须重新校准，见 EmbeddingAdmissionConfig）。 */
  embeddingAdmission?: EmbeddingAdmissionConfig | null;
  /**
   * 删除/抑制复验注入（协调层以 controls.memorySuppressionReason 构造，
   * 见 embedding.ts makeEmbeddingSuppressionCheck）。返回 true = 已抑制，命中丢弃。
   * 未注入时抑制仍由 retrieve 层对全部路径统一过滤（与既有路径一致）。
   */
  embeddingSuppressionCheck?: ((row: {
    id: string; scope: string; scope_id: string; subject_key: string; text: string;
  }) => boolean) | null;
};

export type EmbeddingStatus = 'off' | 'NOT_RUN_MODEL/DEFERRED' | 'ready' | 'degraded';

export type ResolvedRetrievalConfig = {
  switches: RetrievalSwitches;
  admissionStrength: number;
  embeddingStatus: EmbeddingStatus;
  /** 有效配置的规范键：等价配置得到相同键（见 equivalentNotes）。 */
  equivalenceKey: string;
  equivalentNotes: string[];
};

export const DEFAULT_RETRIEVAL_SWITCHES: RetrievalSwitches = {
  queryExpansion: true,
  conceptVocabulary: true,
  entityAliases: true,
  entityRegistry: true,
  ngramPath: true,
  embeddingPath: false,
  rrfFusion: true,
  semanticRerank: true,
  relevanceAdmission: true,
  multiFactCoverage: true,
};

/**
 * 解析配置并标记等价关系。等价指「在本层产生相同候选/排序/准入结果」：
 * - embeddingPath 开但无真实 Provider ≡ 关（状态不同，结果相同）；
 * - conceptVocabulary 关 ⇒ queryExpansion 无词可扩，等价于同时关扩展；
 * - conceptVocabulary 与 ngramPath 同关 ⇒ 语义路径无信号，等价于语义路径缺席；
 * - admissionStrength<=0 ≡ relevanceAdmission 关；
 * - multiFactCoverage 只作用于 select/ContextPlan 层，候选层等价（键中保留以便全链路对照）。
 */
export function resolveRetrievalConfig(
  config: RetrievalConfig | undefined,
  legacy: { rankingVariant?: string; enabledPaths?: readonly string[] } = {},
): ResolvedRetrievalConfig {
  const switches: RetrievalSwitches = { ...DEFAULT_RETRIEVAL_SWITCHES };
  for (const name of RETRIEVAL_SWITCH_NAMES) {
    const v = config?.[name];
    if (typeof v === 'boolean') switches[name] = v;
  }
  // 旧消融口径映射（显式新配置优先）：m3_no_semantic = 语义分不参与排序。
  if (config?.semanticRerank === undefined && legacy.rankingVariant === 'm3_no_semantic') switches.semanticRerank = false;
  if (config?.embeddingPath === undefined && legacy.enabledPaths !== undefined && legacy.enabledPaths.includes('embedding')) {
    switches.embeddingPath = true;
  }
  const rawStrength = config?.admissionStrength;
  const admissionStrength = typeof rawStrength === 'number' && Number.isFinite(rawStrength)
    ? Math.min(2, Math.max(0, rawStrength))
    : 1;
  const notes: string[] = [];
  const effective: RetrievalSwitches = { ...switches };
  if (admissionStrength <= 0 && effective.relevanceAdmission) {
    effective.relevanceAdmission = false;
    notes.push('admissionStrength=0 ≡ relevanceAdmission=off');
  }
  if (!effective.conceptVocabulary && effective.queryExpansion) {
    effective.queryExpansion = false;
    notes.push('conceptVocabulary=off ⇒ queryExpansion 无效，等价于 queryExpansion=off');
  }
  if (!effective.conceptVocabulary && !effective.ngramPath) {
    notes.push('conceptVocabulary=off 且 ngramPath=off ⇒ 语义路径无信号，等价于语义路径缺席');
  }
  const hasProvider = typeof config?.embeddingSearch === 'function'
    || Array.isArray(config?.embeddingCandidates);
  const degraded = typeof config?.embeddingDegradation === 'string' && config.embeddingDegradation.length > 0;
  const embeddingStatus: EmbeddingStatus = !switches.embeddingPath
    ? 'off'
    : degraded ? 'degraded'
      : hasProvider ? 'ready' : 'NOT_RUN_MODEL/DEFERRED';
  if (switches.embeddingPath && !hasProvider && !degraded) {
    effective.embeddingPath = false;
    notes.push('embeddingPath=on 但无真实 Provider（NOT_RUN_MODEL/DEFERRED）≡ embeddingPath=off（结果等价，状态不同）');
  }
  if (switches.embeddingPath && degraded
    && !(Array.isArray(config?.embeddingCandidates) && config.embeddingCandidates.length > 0)
    && typeof config?.embeddingSearch !== 'function') {
    // 预计算失败且无候选：本查询回退 M3.1 路径，结果与关等价，状态标 degraded。
    effective.embeddingPath = false;
    notes.push(`embeddingPath 预计算降级（${config?.embeddingDegradation}）≡ embeddingPath=off（本查询结果等价，状态不同）`);
  }
  const equivalenceKey = RETRIEVAL_SWITCH_NAMES.map((n) => `${n}=${effective[n] ? 1 : 0}`).join(',')
    + `,admissionStrength=${effective.relevanceAdmission ? admissionStrength : 0}`;
  return { switches: effective, admissionStrength, embeddingStatus, equivalenceKey, equivalentNotes: notes };
}

/* ------------------------------ 概念角色 ------------------------------ */

export type ConceptRole = 'entity' | 'attribute' | 'relation' | 'temporal';
const RELATION_CONCEPTS = new Set([
  'home-city', 'work', 'like', 'dislike', 'buy', 'plan', 'support', 'adopt', 'decision', 'travel',
]);
const TEMPORAL_CONCEPTS = new Set(['current', 'past', 'future']);
const ATTRIBUTE_CONCEPTS = new Set(CONCEPT_GROUPS.filter((g) => g.attribute === true).map((g) => g.id));

export function conceptRole(id: string): ConceptRole {
  if (TEMPORAL_CONCEPTS.has(id)) return 'temporal';
  if (ATTRIBUTE_CONCEPTS.has(id)) return 'attribute';
  if (RELATION_CONCEPTS.has(id)) return 'relation';
  return 'entity';
}

/**
 * 严格属性：所问属性缺失时，同实体事实不能冒充答案（号码/密码/体重/职位/颜色…）。
 * model/name 为身份属性，实体事实本身即给出值，不列入严格集。
 * address 可由居住关系补偿，单独处理。
 */
const STRICT_ATTRIBUTES = new Set([
  'identifier', 'secret', 'weight', 'salary', 'balance', 'account', 'password-hint',
  'allergy', 'age', 'price', 'case', 'color', 'role', 'budget', 'deadline',
]);

export type Facets = {
  entities: string[];
  attributes: string[];
  relations: string[];
  temporal: string[];
};

export function facetsOf(text: string, conceptVocabulary = true): Facets {
  const out: Facets = { entities: [], attributes: [], relations: [], temporal: [] };
  if (!conceptVocabulary) return out;
  for (const id of conceptsOf(text)) {
    const role = conceptRole(id);
    if (role === 'entity') out.entities.push(id);
    else if (role === 'attribute') out.attributes.push(id);
    else if (role === 'relation') out.relations.push(id);
    else out.temporal.push(id);
  }
  return out;
}

/* ------------------------------ 立场/主体结构 ------------------------------ */

export type Stance = 'current' | 'past' | 'plan' | 'preference' | 'secondary' | 'primary' | 'negated';

const STANCE_PATTERNS: { stance: Stance; pattern: RegExp }[] = [
  { stance: 'plan', pattern: /(计划|打算|准备|拟|plan|planning|intend|going to)/ },
  { stance: 'preference', pattern: /(喜欢|偏好|偏爱|爱喝|爱吃|爱好|like|prefer|favorite|favourite)/ },
  { stance: 'past', pattern: /(以前|之前|过去|曾经|原来|曾|previously|before|used to)/ },
  { stance: 'current', pattern: /(现在|当前|目前|现行|现居|正在|currently|current|now)/ },
  { stance: 'primary', pattern: /(主力|主要|常用|primary|main)/ },
  { stance: 'secondary', pattern: /(备用|备选|闲置|spare|backup|secondary)/ },
  { stance: 'negated', pattern: /(不喜欢|讨厌|反感|不是|并非|没有|不再|dislike|hate|never|no longer)/ },
];

export function stancesOf(text: string): Set<Stance> {
  const t = normalizeText(text);
  const out = new Set<Stance>();
  for (const { stance, pattern } of STANCE_PATTERNS) if (pattern.test(t)) out.add(stance);
  // 「不喜欢」含「喜欢」子串：否定偏好不计为正偏好立场。
  if (out.has('negated') && /(不喜欢|讨厌|反感|dislike|hate)/.test(t)
    && !/(?<!不)喜欢|偏好|偏爱/.test(t.replace(/不喜欢/g, ''))) out.delete('preference');
  return out;
}

const SELF_QUERY = /(我|my\b|i\b|i'm|mine\b)/;
/** 文档主体为用户本人：以「用户/我」起头且非「用户的<他人>」领属链。 */
function docSubject(text: string): { self: boolean; possessiveOther: string | null; lead: string } {
  const t = normalizeText(text).trim();
  // 领属链他人主体只认人物谓词（住/工作/喜欢/养…）：「用户的四季帐外帐耐水压为…」
  // 是用户物品的属性事实，不是他人主体。
  const possessive = /^(?:用户|我)的([^\s，。；;、]{1,6}?)(?=住在|居住|现居|工作|喜欢|养了|养|担任|毕业|上班|任职)/.exec(t);
  if (possessive !== null && !/^(手机|电脑|汽车|车|房子|住所|宠物|猫|狗|项目|公司|工作|职位|爱好|名字|预算)/.test(possessive[1] as string)) {
    return { self: false, possessiveOther: possessive[1] as string, lead: possessive[1] as string };
  }
  const self = /^(用户|我)/.test(t);
  const leadMatch = /^([^\s，。；;、]{1,10})/.exec(t);
  return { self, possessiveOther: null, lead: leadMatch?.[1] ?? '' };
}

/** 子属性复合：实体词后紧跟属性名词短语再接系词（如「手机壳颜色为…」「电脑壁纸为…」）。 */
function subAttributePhrase(query: string, doc: string, queryEntities: string[]): string | null {
  const q = normalizeText(query);
  const d = normalizeText(doc);
  for (const group of CONCEPT_GROUPS) {
    if (!queryEntities.includes(group.id)) continue;
    for (const term of group.terms) {
      const nt = normalizeText(term);
      if (nt.length < 2 || !/[\u3400-\u9fff]/.test(nt)) continue;
      let idx = d.indexOf(nt);
      while (idx >= 0) {
        const rest = d.slice(idx + nt.length);
        const m = /^([\u3400-\u9fff]{1,3}?)(?:为|是|：|:)/.exec(rest);
        if (m !== null && (m[1] as string).length >= 1 && !q.includes(m[1] as string)
          && !/^(为|是)$/.test(m[1] as string)) {
          // 「手机为…」rest 直接以系词开头不会命中（需 1–4 字属性短语）；命中即子属性事实。
          return `${nt}${m[1] as string}`;
        }
        idx = d.indexOf(nt, idx + 1);
      }
    }
  }
  return null;
}

export type FacetAssessment = {
  /** 0..1，0.5 为信息不足中性。 */
  score: number;
  hardMismatch: boolean;
  /**
   * absolute：无答案保护型失配（严格属性缺失/极性/他人主体/计划冒充当前），无条件拒绝；
   * relative：竞争型失配（属性分叉/子属性/关系分叉），有更好候选时拒绝，
   * 无更好候选时降权保留，避免把唯一相关事实误杀（如问经费额度、预算事实是唯一候选）。
   */
  hardKind: 'absolute' | 'relative' | null;
  reasons: string[];
  rejected: string[];
  queryFacets: Facets;
  docFacets: Facets;
  /** 本候选覆盖的查询分面键（entity:x/attribute:x/relation:x），供多事实增益选择。 */
  coverage: string[];
};

export type FacetInput = {
  queryText: string;
  docText: string;
  keywordsText?: string;
  /** 查询内容片段（选中词），用于对象/内容共现判断。 */
  queryFragments?: string[];
  conceptVocabulary?: boolean;
  exclusionTerms?: string[];
  historyReference?: boolean;
  multiFact?: boolean;
  /**
   * S5-M3.2 D1 实体注册表信号（candidates 计算）：本文档命中的已消歧实体 id
   * 与歧义命中标记。实体命中只增强发现/覆盖，不绕过属性/时间/作用域准入；
   * 歧义命中（仅共享别名、无区分信息）不计为已消歧覆盖。
   */
  entityIds?: string[];
  entityAmbiguous?: boolean;
};

/**
 * 通用属性短语抽取（无词表）：「<实体>的<属性>」领属结构中属性段。
 * 问「望远镜的保修期/出厂编号」时属性段是所问槽位；文档只讲实体其他方面
 * 而属性段及其二元组均不出现 = 主题相关、属性不相关（无答案近失）。
 * 只取属性段前实体段确在文档中出现的情形，避免描述性领属（「半夜干活的
 * 调度器」）被误判——那种情形实体段本身不在文档中。
 */
export function queryAttributePhrases(
  query: string,
): { entityPart: string; attribute: string; valueSlot: boolean }[] {
  const q = normalizeText(query);
  const out: { entityPart: string; attribute: string; valueSlot: boolean }[] = [];
  const re = /([\u3400-\u9fffA-Za-z0-9]{2,10})的([\u3400-\u9fff]{2,6}?)(?=是|为|到|有|多少|什么|哪|吗|？|\?|，|,|。|$)/g;
  for (const m of q.matchAll(re)) {
    const attribute = m[2] as string;
    if (/^(时候|地方|东西|事情|问题|原因|名字|名称)$/.test(attribute)) continue;
    const rest = q.slice((m.index ?? 0) + m[0].length);
    // 只有数值/时间槽位（到什么时候/是多少/有多久）才硬判属性缺失；
    // 描述性领属（那把壶/开片的杯子）与机制类槽位（原理/依据）的答案
    // 常以改写出现，不因属性词字面缺失而拒绝。
    const valueSlot = /^(到什么时候|是多少|为多少|有多久|什么时候|多少|几)/.test(rest)
      || /^(是|为)(多少|几)/.test(rest);
    out.push({ entityPart: m[1] as string, attribute, valueSlot });
  }
  return out;
}


/* ------------------------------ 槽位头/值类型（S5-M3.2 收口2） ------------------------------ */

/**
 * 通用槽位治理（无领域词表）：疑问句所问槽位分两层——
 * 类型化槽位（数值/计数/时间/金额/编号/坐标/品牌/购买地点）的值在文档中有
 * 可识别的值形态（数字+单位、日期时刻、金额、编码…）；主题相关但值形态与
 * 槽位头均缺失的文档不构成答案（实体在、事实不在），绝对拒绝。
 * 通用属性槽位（X的Y是什么 / Y是什么）只要求槽位头与文档有二元组共现；
 * 缺失时为竞争型失配（相对拒绝）：有覆盖槽位头的更好候选时拒绝同实体
 * 其他属性事实（无关带入治理），无更好候选时降权保留，避免误杀改写答案
 * （报酬→不收钱、原理→靠偏移）。概念属性命中（词表内改写）豁免槽位头要求。
 * 描述性领属（装旧信的盒子/会晃的椅子）是实体识别而非属性槽位，不抽取。
 */
export type SlotKind = 'numeric' | 'count' | 'time' | 'money' | 'identifier' | 'brand' | 'buy-location' | 'location' | 'color' | 'generic';
export type QuerySlot = {
  head: string; kind: SlotKind; unit: string | null; possessiveEntity?: string;
  /** 量词后的被计数名词（多少个琴键→琴键）：值须与该名词绑定。 */
  measureNoun?: string;
  /** 疑问名词槽位（什么曲目/哪个柜子）：名词本身即槽位核。 */
  interrogativeNoun?: boolean;
  /** 枚举槽位（哪几种/哪几类/哪些+名词）：答案须枚举该类属成员。 */
  enumeration?: boolean;
};

const SLOT_STOP_HEAD = /^(时候|地方|东西|事情|问题|原因|名字|名称|型号|类型|风格|方式|方法|原理|依据|关系|区别|作用|用途|习惯|讲究|规矩|禁忌|特点|情况|营生|职业|工作|什么|哪|谁|怎么|为什么|多少|几|吗|的|了|是|在|有|为|到|和|与|或|我|你|他|她|它|这|那|个|台|把|辆|只|张|位|名|件|套|条|块|本|家|所|种|类|款|型|号)$/;
const ABSTRACT_HEAD = /(原理|依据|方法|原因|关系|区别|作用|用途|习惯|特点|情况|方式|类型|风格|营生|职业|来历|由来|过程|条件|要求|规则|标准|范围|内容|结果|状态|程度|水平|质量|效果|影响|意义|目的|目标|计划|安排|打算|想法|意见|看法|态度|心情|感受|体验|经历|故事|模式|形式|形态|结构|机制|方案|策略|流程|步骤|环节|阶段|时期|阶段|水平|程度)$/;

function cleanSlotHead(raw: string): string | null {
  let head = raw.replace(/[？?，。；;、,.!！\s]/g, '');
  // 取最后一个领属/介词之后的片段（合唱团下次演出的票价→票价、这辆车的车架号→车架号）。
  const parts = head.split(/的|了|是|在|把|被|和|与|给|向|从|到|为|有|会|能|要|想|说|问|查|看/);
  // 「动词+了多少」切分后尾段为空：取最后一个非空段（培育了→培育、推进了→推进），
  // 不得因完成体标记把槽位头整体丢弃。
  head = [...parts].reverse().find((x) => x.length >= 2) ?? (parts[parts.length - 1] as string);
  // 结果体/总量标记之后才是属性核（清理后一共推进→推进、演练一共用时→用时）。
  const afterParts = head.split(/后|一共|总共|实际|平均/);
  const afterTail = [...afterParts].reverse().find((x) => x.length >= 2);
  if (afterTail !== undefined && afterParts.length > 1) head = afterTail;
  head = head.replace(/(最[深长宽高重远厚]处|最[深长宽高重远厚])$/, '');
  const stripped = head.replace(/^(这|那|我|你|他|她|它|其|该|此|本|每群|每人|每年|每月|每天|每|各|一共|总共|今年|去年|明年|现在|目前|一|两|三|几|多少|什么|哪个|哪|谁的|谁)+/, '');
  if (stripped.length >= 2) head = stripped;
  head = head.replace(/(测出来|测得|测出|测|算出来|算|一共|总共|大概|大约|约|左右|上下)$/, '');
  if (head.length > 6) head = head.slice(-6);
  if (head.length < 2) return null;
  if (SLOT_STOP_HEAD.test(head)) return null;
  if (/(什么|哪|谁|怎么|为什么|多少|吗|呢|吧|啊|呀)/.test(head)) return null;
  return head;
}

function slotKindOf(head: string, fallback: SlotKind): SlotKind {
  // 金额核可在头中部（批发价每公斤）：含价/费/金额类核即金额槽位。
  if (/(价|钱|费|金额|预算|工资|薪|收入|存款|余额|成本|售价|票价|房租|租金)/.test(head)
    && !/(价值|评价|代价|物价指数)/.test(head)) return 'money';
  if (/(号|编号|编码|代码|账号|卡号|坐标|地址|密码|口令)$/.test(head)) return 'identifier';
  if (/(品牌|牌子|商标|厂家|厂商|制造商|供应商|出品方)$/.test(head)) return 'brand';
  if (/(颜色|色彩|色泽)$/.test(head)) return 'color';
  if (/(率|度|量|期|长|宽|高|重|速|温|压|距|龄|厚|深|比例|功率|容量|容积|面积|体积|浓度|含量|占比|百分比|角度|厚度|直径|半径|周长|深度|高度|宽度|长度|重量|速度|温度|湿度|气压|电压|电流|频率|时间|日期|年份|年纪|岁数|人数|次数|数量|总数|总额|上限|下限|阈值|齿数|层数|代数)$/.test(head)) return 'numeric';
  return fallback;
}

/** 槽位属性核：头中可与文档绑定的量纲/属性尾段（死亡率/承重上限/壁厚/产蜜…）。 */
export function slotCore(head: string): string {
  const cleaned = head.replace(/^(每群|每人|每年|每月|每天|平均|一共|总共|实际|今年|去年|明年|现在|目前)+/, '');
  const m = /(死亡率|出生率|合格率|上限|下限|阈值|容积|容量|壁厚|厚度|深度|水深|长度|宽度|高度|流量|产量|产值|批发价|零售价|采购厂家|厂家|厂商|重量|速度|温度|压力|风压|面积|体积|浓度|含量|比例|功率|频率|电压|电流|湿度|气压|年纪|年龄|人数|数量|总数|总额|价格|票价|工资|预算|保修期|有效期|用时|时长|距离|直径|半径|周长|焦距|口径|孔径|身高|体重|倍率|占比|百分比|率|量|价|费)$/.exec(cleaned);
  if (m !== null) return m[1] as string;
  return cleaned.length <= 4 ? cleaned : cleaned.slice(-4);
}

/** 抽取疑问槽位头（类型化优先，通用属性次之）；无明确槽位时返回空。 */
export function querySlots(query: string): QuerySlot[] {
  const q = normalizeText(query).replace(/\s+/g, '');
  const out: QuerySlot[] = [];
  const push = (head: string | null, kind: SlotKind, unit: string | null = null,
    possessiveEntity?: string, extra?: { measureNoun?: string; interrogativeNoun?: boolean; enumeration?: boolean }): void => {
    if (head === null) return;
    const existing = out.find((s) => s.head === head);
    if (existing !== undefined) {
      if (existing.possessiveEntity === undefined && possessiveEntity !== undefined) existing.possessiveEntity = possessiveEntity;
      if (existing.unit === null && unit !== null) existing.unit = unit;
      if (existing.measureNoun === undefined && extra?.measureNoun !== undefined
        && extra.measureNoun !== existing.unit && extra.measureNoun !== unit) existing.measureNoun = extra.measureNoun;
      if (existing.interrogativeNoun === undefined && extra?.interrogativeNoun === true) existing.interrogativeNoun = true;
      if (existing.enumeration === undefined && extra?.enumeration === true) existing.enumeration = true;
      // 类型化判定优先于通用：领属通用槽位与数值槽位同头时保留数值 kind。
      const typed = slotKindOf(head, kind);
      if (existing.kind === 'generic' && typed !== 'generic') existing.kind = typed;
      else if (existing.kind === 'numeric' && (typed === 'money' || typed === 'count' || typed === 'time')) existing.kind = typed;
      return;
    }
    out.push({
      head, kind: extra?.interrogativeNoun === true ? 'generic' : slotKindOf(head, kind), unit,
      ...(possessiveEntity !== undefined ? { possessiveEntity } : {}),
      ...(extra?.measureNoun !== undefined ? { measureNoun: extra.measureNoun } : {}),
      ...(extra?.interrogativeNoun === true ? { interrogativeNoun: true } : {}),
      ...(extra?.enumeration === true ? { enumeration: true } : {}),
    });
  };
  // 购买地点：哪家店买的/在哪买的——值形态是购买来源而非任意地点。
  if (/(哪家店|哪个店|在哪.{0,3}买|哪里买|哪儿买|什么店买)/.test(q)) push('购买地点', 'buy-location');
  // 计数/数值：多少/几 + 单位（多字单位优先）+ 被计数名词。
  // 「多少立方米/多少公斤黄铜/多少个琴键/用了几张羊皮/培育了多少只蜂王」
  // 均抽取单位与量词名词，值须与名词/属性核绑定（见 assessFacetRelevance）。
  const MEASURE_UNITS = '立方米|立方厘米|平方米|平方厘米|平方公里|开尔文|毫米|厘米|分米|千米|公里|公斤|千克|毫克|毫升|分钟|小时|摄氏度|华氏度|平方米|亩|升|吨|米|克|斤|瓦|度|页|根|只|张|个|台|把|件|套|条|块|本|家|所|位|名|人|头|匹|辆|艘|架|代|层|份|次|群|脾|箱|瓶|袋|盒|卷|幅|首|篇|章|节|课|场|局|盘|碗|杯|壶|锅|桶|筐|篮|车|船|机|门|窗|间|栋|座|桥|路|级|阶|株|棵|单|册|颗|口|项|道|户|盏|扇|尾|粒|片|段|组|批|股|元|块钱|角|分|年|月|天|周|秒|点|倍|成|%|％';
  for (const m of q.matchAll(new RegExp(`([\\u3400-\\u9fff]{2,16}?)(?:一共有|总共有|一共|总共|共|实际)?(?:了)?(?:多少|几)(${MEASURE_UNITS})([^\\s，。；;、和与吗呢？?]{1,4}?)?(?=[吗呢？?，。,.和与]|$)`, 'g'))) {
    const unit = m[2] as string;
    let measureNoun = (m[3] ?? '').replace(/(精确到个|左右|上下|吗|呢)$/, '');
    if (measureNoun.length < 1 || /^(钱|元|块)$/.test(measureNoun)) measureNoun = '';
    const countUnits = /^(只|张|个|台|把|件|套|条|块|本|家|所|位|名|人|头|匹|辆|艘|架|代|层|份|次|群|脾|箱|瓶|袋|盒|卷|幅|首|篇|章|节|课|场|局|盘|碗|杯|壶|锅|桶|筐|篮|车|船|机|门|窗|间|栋|座|桥|路|页|根|级|阶|株|棵|单|册|颗|口|项|道|户|盏|扇|尾|粒|片|段|组|批|股)$/;
    push(cleanSlotHead(m[1] as string),
      unit === '元' || unit === '块钱' ? 'money' : countUnits.test(unit) ? 'count' : 'numeric',
      unit, undefined, measureNoun.length >= 1 ? { measureNoun } : undefined);
  }
  // 无单位量词名词：产了多少蜜/用了多少黄铜——被计数名词即绑定核。
  for (const m of q.matchAll(/([\u3400-\u9fff]{2,14}?)(?:一共|总共|共|实际)?(?:了)?多少([\u3400-\u9fff]{1,3}?)(?=[吗呢？?，。,.]|$)/g)) {
    const noun = m[2] as string;
    if (/^(钱|时间|年|月|天|人|次|岁|米|克|斤|公斤|毫米|厘米|升|吨|页|根|只|张|个|分钟|小时|立方米|平方米)$/.test(noun)) continue;
    push(cleanSlotHead(m[1] as string), 'numeric', null, undefined, { measureNoun: noun });
  }
  // 数值：<头>是多少/为多少/多少钱（车架号是多少、票价是多少、坐标是多少）。
  for (const m of q.matchAll(/([\u3400-\u9fff]{2,14}?)(?:是|为)?(?:多少|几)(?:钱|元|块)?(?=[吗呢？?。,.]|$|瓦|度|米|克|斤|年|月|天|小时|分钟|秒|%|％|升|吨|页|根|只|张|个|公斤|毫米|厘米|立方)/g)) {
    push(cleanSlotHead(m[1] as string), 'numeric');
  }
  for (const m of q.matchAll(/([\u3400-\u9fff]{2,12}?)(?:是|为)?(多大|多长|多宽|多高|多重|多远|多厚|多深|多久|多快)/g)) {
    push(cleanSlotHead(m[1] as string), (m[2] as string) === '多久' ? 'time' : 'numeric');
  }
  if (/多少钱|什么价|价格多少/.test(q)) {
    const m = /([\u3400-\u9fff]{2,12}?)(?:多少钱|什么价)/.exec(q);
    if (m !== null) push(cleanSlotHead(m[1] as string), 'money');
  }
  // 时间：<头>什么时候/哪一年/哪天/几点/何时（保修期到什么时候、哪一年拍的）。
  for (const m of q.matchAll(/([\u3400-\u9fff]{2,14}?)(?:到|在|是)?(?:什么时候|哪一年|哪年|哪天|哪一日|几点|何时|什么时间|什么日期)/g)) {
    push(cleanSlotHead(m[1] as string), 'time');
  }
  // 是什么<尾名词>：轮组是什么品牌/钢琴是什么牌子——槽位是尾名词。
  for (const m of q.matchAll(/是什么([\u3400-\u9fff]{2,4}?)(?=[吗呢？?。,.]|$)/g)) {
    push(cleanSlotHead(m[1] as string), 'generic');
  }
  for (const m of q.matchAll(/是哪个([\u3400-\u9fff]{2,4}?)(?=[吗呢？?。,.]|$)/g)) {
    push(cleanSlotHead(m[1] as string), 'generic', null, undefined, { interrogativeNoun: true });
  }
  // 疑问名词：什么<名词>/哪个<名词>/哪一家<名词>（演奏什么曲目/锁在哪个柜子）。
  for (const m of q.matchAll(/(?:(?<!为)什么|哪个|哪一个|哪一家|哪家|哪种|哪类)([\u3400-\u9fff]{2,4}?)(?=[吗呢？?，。,.]|$)/g)) {
    const noun = m[1] as string;
    if (/^(时候|地方|东西|事情|问题|原因|时间|日期|品牌|牌子|颜色|类型|方式|方法|原理|关系|区别|作用|用途|习惯|特点|情况|职业|工作|名字|名称|型号|风格|内容|结果|状态|程度|水平|质量|效果|影响|意义|目的|目标|计划|安排|想法|意见|看法|态度|心情|感受|体验|经历|故事|模式|形式|形态|结构|机制|方案|策略|流程|步骤|环节|阶段|时期)/.test(noun)) continue;
    push(cleanSlotHead(noun), 'generic', null, undefined, { interrogativeNoun: true });
  }
  // 枚举疑问：哪几种/哪几类/哪些+类属名词——答案须枚举该类属成员，
  // 类属名词与枚举形态均缺失的同主题文档不构成答案。
  for (const m of q.matchAll(/(?:哪几(?:种|类|个|样|项|条|件|套|本|张|只|台|把|位|名|家|所)?|哪些|哪一些)([\u3400-\u9fff]{2,4}?)(?=[吗呢？?，。,.]|$)/g)) {
    const noun = m[1] as string;
    if (/^(时候|地方|东西|事情|问题|原因|时间|日期|品牌|牌子|颜色|类型|方式|方法|原理|关系|区别|作用|用途|习惯|特点|情况|职业|工作|名字|名称|型号|风格|内容|结果|状态|程度|水平|质量|效果|影响|意义|目的|目标|计划|安排)/.test(noun)) continue;
    push(cleanSlotHead(noun.replace(/(组成|包括|包含|构成|分为)$/, '')), 'generic', null, undefined, { interrogativeNoun: true, enumeration: true });
  }
  // 领属属性：<实体>的<属性>是/为/到/有/多少/什么/哪——实体段与属性段均须为
  // 名词性片段（描述性领属的实体段含动词/代词，属性段含疑问/系词，均排除）。
  for (const m of q.matchAll(/([\u3400-\u9fffA-Za-z0-9]{2,10})的([\u3400-\u9fff]{2,6}?)(?=是|为|到|有|多少|什么|哪|吗|？|\?|，|,|。|$)/g)) {
    const entityPart = m[1] as string;
    const attribute = m[2] as string;
    if (/(是|哪|什么|叫|吗|的|了|在|有|为|到|我|你|他|她|怎么|为什么|能|会|可以|归|说明)/.test(attribute)) continue;
    if (/(我|你|他|她|叫|会|能|不用|给|管|把|被|是|了|的|装|说|问|看|想|要|去|来|做|干|用|靠|凭|按|从|向|对|跟|和|与|或|也|都|还|就|才|只|又|再|很|最|更|太|真|好|多|少|大|小|新|旧|早|晚|归|哪|谁|什|怎|喝|吃|买|卖|放|存|住|开|关|上|下|里|外|前|后|左|右|中|内|旁|边|顶|底)/.test(entityPart.replace(/^(这|那)(台|把|辆|个|只|张|条|件|套|本|家|所|位|名)?/, ''))) continue;
    push(cleanSlotHead(attribute), 'generic', null, entityPart.replace(/^(这|那)(台|把|辆|个|只|张|条|件|套|本|家|所|位|名)?/, ''));
  }
  // <头>是什么/是哪个（报酬是什么、依据是什么）：槽位头在系词之前。
  for (const m of q.matchAll(/([\u3400-\u9fff]{2,12}?)(?:是什么|是哪个|是哪)(?=[吗呢？?。,.]|$)/g)) {
    push(cleanSlotHead(m[1] as string), 'generic');
  }
  if (/(星期几|周几|礼拜几)/.test(q)) push('星期', 'time');
  // 地点：<头>在哪里/在哪/哪一层/哪个角落。
  for (const m of q.matchAll(/([\u3400-\u9fff]{2,12}?)(?:在哪里|在哪儿|在哪|放在哪|藏在哪|住在哪|开在哪)/g)) {
    const locHead = cleanSlotHead(m[1] as string);
    if (locHead !== null && locHead.length <= 2 && /(我|你|他|她|它)/.test(locHead)) continue;
    push(locHead, 'location');
  }
  // 英文类型化槽位（值形态与中文共用，英文数词在值判定中补充）。
  const en = normalizeText(query).toLowerCase();
  if (/\bhow (much|many|long|old|far|heavy|tall|wide|deep)\b/.test(en)) push('english-numeric', 'numeric');
  if (/^\s*when\b/.test(en) || /\bwhen (is|was|will|did|does|do)\b/.test(en)) push('english-time', 'time');
  if (/\bwhat (brand|make)\b/.test(en)) push('english-brand', 'brand');
  if (/\bwhat colou?r\b/.test(en)) push('english-color', 'color');
  if (/\bwhere\b[^?]*\b(bought|buy|purchased)\b/.test(en)) push('english-buy', 'buy-location');
  return out.slice(0, 4);
}

const CN_NUMERAL = '(?:\\d+(?:\\.\\d+)?|[零一二三四五六七八九十百千万亿两]+)';
function slotValuePresent(slot: QuerySlot, dNorm: string): boolean {
  const hasDigit = /\d/.test(dNorm);
  switch (slot.kind) {
    case 'count': {
      if (slot.unit !== null) {
        return new RegExp(`${CN_NUMERAL}\\s*(?:个)?\\s*${slot.unit}`).test(dNorm)
          || (hasDigit && dNorm.includes(slot.unit));
      }
      return new RegExp(CN_NUMERAL).test(dNorm);
    }
    case 'numeric': {
      // 查询明示单位时，值须为「数词+该单位」（多少公斤≠十五脾、多少页≠四十八个）。
      if (slot.unit !== null) {
        const unitRe = new RegExp(`${CN_NUMERAL}\\s*(?:个)?\\s*${slot.unit}`);
        if (unitRe.test(dNorm)) return true;
        // 单位异写兼容：公斤↔千克、公里↔千米、升↔毫升不互认（量纲差千倍）。
        if (slot.unit === '成') {
          return new RegExp(`${CN_NUMERAL}\\s*成`).test(dNorm)
            || /百分之[零一二三四五六七八九十百点\d]+/.test(dNorm) || /\d+(?:\.\d+)?\s*[%％]/.test(dNorm);
        }
        const alt: Record<string, string> = { '公斤': '千克', '千克': '公斤', '公里': '千米', '千米': '公里' };
        const altUnit = alt[slot.unit];
        return altUnit !== undefined && new RegExp(`${CN_NUMERAL}\\s*${altUnit}`).test(dNorm);
      }
      // 单位兼容：槽位头带明确量纲时，文档数值须带同量纲单位，
      // 同实体其他属性的数值（锯片齿数）不冒充电机功率（瓦）。
      const unitFamily: [RegExp, RegExp][] = [
        [/(功率)$/, /(瓦|w\b|千瓦)/i],
        [/(倍率|放大倍数)$/, /(倍)/],
        [/(年纪|年龄|岁数)$/, /(岁|年纪|年龄)/],
        [/(温度|窑温|水温|气温)$/, /(度|℃)/],
        [/(比例|占比|百分比|浓度|含量|酸碱度|率)$/, /(%|％|百分之|比|成|ph)/i],
        [/(容量|容积)$/, /(升|毫升|克|千克|斤|立方)/],
        [/(上限|下限|阈值)$/, /(公斤|千克|克|斤|吨|米|毫米|厘米|%|％|百分之|人|个|次)/],
        [/(流量|产量|产值)$/, /(立方|升|吨|公斤|千克|克|斤|米|个|只|张)/],
        [/(面积)$/, /(平方|亩|公顷)/],
        [/(速度|速率)$/, /(公里|千米|米|秒|小时|km)/i],
        [/(重量|体重)$/, /(克|斤|千克|公斤|吨|磅)/],
        [/(长度|宽度|高度|深度|厚度|直径|半径|周长|焦距|口径|孔径|距离|身高)$/, /(毫米|厘米|英寸|英尺|米|公里|千米|尺|寸)/],
        [/(角度|角度比)$/, /(度|比)/],
        [/(频率)$/, /(赫兹|hz|次)/i],
        [/(电压)$/, /(伏|v\b)/i],
        [/(电流)$/, /(安|毫安|a\b)/i],
        [/(湿度)$/, /(%|％|度)/],
        [/(气压|压力)$/, /(帕|压|bar)/i],
      ];
      for (const [headRe, valueRe] of unitFamily) {
        if (headRe.test(slot.head)) return valueRe.test(dNorm) && (/\d/.test(dNorm) || /[零一二三四五六七八九十百千万亿两半]/.test(dNorm));
      }
      // 数值形态：数字，或中文数词（排除一号/一次/一起/一样等非数值一）。
      if (hasDigit) return true;
      if (/\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|hundred|thousand|million|half|twice)\b/i.test(dNorm)) return true;
      if (/(一半|全部|多数|少数|约|超过|至少|至多|不到|以上|以下|左右|上下)/.test(dNorm)
        && new RegExp(CN_NUMERAL).test(dNorm)) return true;
      return /[二三四五六七八九十百千万亿两]/.test(dNorm)
        || /一(?:十|百|千|万|亿|点|比|毫米|厘米|英寸|英尺|米|克|斤|天|年|月|周|小时|分钟|秒|元|块|度|瓦|份|层|代|半|格)/.test(dNorm)
        || /(半|同岁|一样|相同|相等|比例|占比|%|％)/.test(dNorm);
    }
    case 'money':
      // 金额值须有数额形态；「预算/价格」一词本身不是金额（实际花了多少钱
      // 不得以预算批准事实冒充）。免费类零金额表述仍是金额答案。
      return new RegExp(`${CN_NUMERAL}\\s*(?:元|块钱|块|万元|万|亿元|亿|千元|千|百元|百|角|分)`).test(dNorm)
        || /\d+(?:\.\d+)?\s*(?:元|块|万|亿)/.test(dNorm)
        || /(免费|不收钱|不要钱|没花钱|零元)/.test(dNorm)
        || (/(预算|价格|售价)/.test(slot.head) && /(预算|价格|售价|上限|不超过)/.test(dNorm)
          && new RegExp(CN_NUMERAL).test(dNorm));
    case 'time':
      return /\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(dNorm) || /\d{1,2}[:：]\d{2}/.test(dNorm)
        || /\d+\s*(?:年|月|日|点|时|分|秒)/.test(dNorm)
        || new RegExp(`${CN_NUMERAL}\\s*个?\\s*(?:年|月|日|点|天|周|小时|分钟|秒)`).test(dNorm)
        || /(星期|周[一二三四五六日天]|凌晨|上午|下午|晚上|清晨|傍晚|夜里|中午|去年|今年|明年|前年|上周|下周|本周|昨天|今天|明天|后天|春季|夏季|秋季|冬季|春天|夏天|秋天|冬天|月初|月底|年初|年底|周末|工作日|节假日|生日|纪念日|每天|每周|每月|每年|一次|两次)/.test(dNorm)
        || /[一二三四五六七八九零]{4}/.test(dNorm);
    case 'identifier':
      return /[a-z0-9]{3,}/i.test(dNorm)
        || /(号码|编号|编码|账号|卡号|序列号|单号|车牌|坐标|经纬|东经|北纬|密码|口令)/.test(dNorm);
    case 'brand':
      return /(牌子|品牌|商标|厂家|厂商|制造商|供应商|出品|生产|制造)/.test(dNorm) || /[a-z]{2,}/i.test(dNorm);
    case 'color':
      return /(红|橙|黄|绿|青|蓝|紫|黑|白|灰|粉|棕|金|银|色|red|orange|yellow|green|blue|purple|black|white|gray|grey|pink|brown|gold|silver)/i.test(dNorm);
    case 'buy-location':
      return /(买|购|店|商场|市场|网购|超市|专卖|旗舰)/.test(dNorm);
    case 'location':
      return /(在|位于|放在|存放|摄于|住在|经营|坐落|设在|置于|楼下|楼上|顶层|底层|角落|附近|旁边|对面|里面|外面|之中|之上|之下|架|层|柜|盒|箱|袋|包|区|室|馆|店|园|场|站|港|湾|山|河|湖|海|岛|城|镇|村|路|街|巷|桥|楼|房|屋|厅|台|座|位|社|里|中|内|上|下|旁|边)/.test(dNorm);
    default:
      return false;
  }
}

function slotHeadPresent(head: string, dNorm: string): boolean {
  if (dNorm.includes(head)) return true;
  for (let i = 0; i + 2 <= head.length; i += 1) {
    if (dNorm.includes(head.slice(i, i + 2))) return true;
  }
  return false;
}

function scriptKind(text: string): 'cjk' | 'latin' | 'mixed' {
  const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length;
  const latin = (text.match(/[a-z]/gi) ?? []).length;
  if (cjk >= 2 && latin <= cjk) return 'cjk';
  if (latin >= 4 && cjk === 0) return 'latin';
  return 'mixed';
}

/* ------------------------------ 多子句/限定词（M3.2 精准治理） ------------------------------ */

/**
 * 结构化多子句识别（不依赖概念词表）：陌生领域概念为 0 时，
 * 「X和Y分别是什么 / X怎样，Y又何… / A and what B」仍是多事实问句。
 * 子句是覆盖单位：互补事实只覆盖一个子句，不按全查询片段稀释拒绝。
 */
export function queryClauses(query: string): string[] {
  const q = normalizeText(query).trim();
  const cleaned = q.replace(/(分别是什么|分别有|分别|各自是什么|各自)[？?。]*$/, '');
  const parts = cleaned
    .split(/，|,|、|；|;|以及|同时|还有|并且|又(?=[^，。？?]{0,4}(?:什么|哪|怎么|多少|谁))|和(?=[^，。？?]{2,}(?:什么|哪|怎么|为什么|多少|何|谁|怎样|如何|$))|与(?=[^，。？?]{2,}(?:什么|哪|怎么|为什么|多少|何|谁|$))|\band\s+(?=(?:what|where|when|how|who|why)\b)/i)
    .map((x) => x.trim().replace(/[？?。]+$/, ''))
    .filter((x) => x.length >= 3 && !/^(精确到|准确到|左右|上下|大概|大约|约)/.test(x));
  if (parts.length >= 2) return parts.slice(0, 4);
  if (/(分别|各自|同时|以及|还有|并且)/.test(q)) return [cleaned];
  return parts;
}

export function isMultiClauseQuery(query: string): boolean {
  if (queryClauses(query).length >= 2) return true;
  const q = normalizeText(query);
  return /(分别|各自).{0,6}(什么|哪|怎么|多少)/.test(q)
    || /的(那|这)(台|把|个|只|辆|张|条|件|套|本|家|所|位|名)/.test(q)
    || /\band\s+(what|where|when|how|who|why)\b/i.test(q);
}

const CLAUSE_STOP_BIGRAM = /^(的是|是什|什么|哪一|哪个|哪家|哪些|哪几|怎么|怎样|如何|为什|为什么|多少|几多|有什|有何|何时|何处|谁的|是否|能否|可以|应该|需要|分别|各自|同时|以及|还有|并且|的了|了的|是在|在的|和的|与的|的和|的与)$/;
/** 子句内容二元组（剔除疑问/虚词二元组），用于子句覆盖判定。 */
export function clauseBigrams(clause: string): string[] {
  const t = normalizeText(clause).replace(/[\s，。；;、,.!?！？:：'"“”‘’《》()（）]/g, '');
  const out: string[] = [];
  for (let i = 0; i + 2 <= t.length; i += 1) {
    const bg = t.slice(i, i + 2);
    if (/[\u3400-\u9fff]{2}/.test(bg) && !CLAUSE_STOP_BIGRAM.test(bg)
      && !/^[的了是么什哪吗和与在有为到]$/.test(bg[0] as string)
      && !/[的了是么吗]$/.test(bg[1] as string)) out.push(bg);
  }
  // 拉丁词整体作为子句片段（跨语言子句靠实体/专名共现）。
  for (const w of normalizeText(clause).toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    if (!/^(what|where|when|how|who|why|which|the|and|are|was|were|will|does|did|for|with|each|after|before)$/.test(w)) out.push(w);
  }
  return [...new Set(out)];
}

/** 子句命中计数：hits=内容二元组命中数，total=子句二元组总数。 */
export function clauseHitCounts(query: string, docText: string): { idx: number; hits: number; total: number }[] {
  const clauses = queryClauses(query);
  if (clauses.length < 2) return [];
  const dNorm = normalizeText(docText);
  return clauses.map((clause, idx) => {
    const bgs = clauseBigrams(clause);
    return { idx, hits: bgs.filter((b) => dNorm.includes(b)).length, total: bgs.length };
  }).filter((x) => x.total > 0);
}

/** 文档覆盖的子句下标：子句内容二元组命中 ≥2 或命中率 ≥40%（短子句 ≥1）。 */
export function coveredClauses(query: string, docText: string): number[] {
  return clauseHitCounts(query, docText)
    .filter((x) => x.hits >= 2 || x.hits / x.total >= 0.4 || (x.total <= 4 && x.hits >= 1))
    .map((x) => x.idx);
}

/**
 * S5-M3.3 D：子句事实需求（判别二元组）。
 * 多子句查询的每个子句是一个事实需求；需求的判别信号只取「本子句有、
 * 其他子句没有」的内容二元组——子句间共享的实体名/主题二元组不构成
 * 区分证据（同名实体事实靠共享名二元组会同时「覆盖」两个子句，
 * 使互补事实被误判为重复）。单子句查询无子句需求，返回空数组，
 * 调用方保持单事实严格裁剪。
 */
export type ClauseNeed = { idx: number; clause: string; discriminative: string[] };

export function clauseNeeds(query: string): ClauseNeed[] {
  const clauses = queryClauses(query);
  if (clauses.length < 2) return [];
  // 否定纠正结构（不是 X，而是 Y…）只有一个事实需求：被否定子句是
  // 前提纠正而非待答事实，按多需求放宽裁剪会把纠正对象当互补事实
  // 注入。两子句纠正句返回空需求，保持单事实严格裁剪。
  if (clauses.length === 2 && /不是[^，。；;]{0,24}，?\s*而是/.test(normalizeText(query))) return [];
  const sets = clauses.map((clause) => new Set(
    clauseBigrams(clause).filter((b) => !/[哪什么]/.test(b)),
  ));
  return clauses.map((clause, idx) => ({
    idx,
    clause,
    discriminative: [...(sets[idx] as Set<string>)].filter(
      (b) => sets.every((other, j) => j === idx || !other.has(b)),
    ),
  }));
}

/** 文档对每个子句需求命中的判别二元组（与 clauseNeeds 同序）。 */
export function clauseNeedHits(needs: ClauseNeed[], docText: string): string[][] {
  const dNorm = normalizeText(docText);
  return needs.map((need) => need.discriminative.filter((b) => dNorm.includes(b)));
}

/**
 * 限定词+人名结构（角色限定词以师/长/员/主等角色尾字结尾）：
 * 同名实体靠限定词区分；查询限定词与文档限定词不一致时，
 * 文档是另一同名实体的事实，不得注入。文档只有裸名时不判（歧义保留）。
 */
export type QualifiedName = { qualifier: string; name: string };
export function qualifiedNames(text: string): QualifiedName[] {
  const t = normalizeText(text);
  const out: QualifiedName[] = [];
  const re = /((?:[^\s，。；;、和与的了是在有为到或]){1,5}?(?:师|长|员|主|匠|手|家|官|警|医|护|工|者|人|傅|徒|伯|叔|姨|哥|姐|爷|奶))([\u3400-\u9fff]{2,3})(?=的|负责|保管|修复|管理|只|在|是|，|,|和|与|分|各|开|下|调|巡|每|周|把|给|向|从|到|为|有|会|能|要|说|问|查|看|去|来|做|用|靠|凭|按|对|跟|也|都|还|就|才|又|再|很|最|更|太|真|好|多|少|大|小|新|旧|早|晚|归|哪|谁|什|怎|喝|吃|买|卖|放|存|住|关|上|下|里|外|前|后|左|右|中|内|旁|边|顶|底|$)/g;
  for (const m of t.matchAll(re)) {
    const qualifier = m[1] as string;
    const name = m[2] as string;
    // 限定词不得含疑问/虚词；人名不得以角色尾字/虚词起头。
    if (/(什么|哪|谁|怎么|为什么|的|了|是|在|有|为|到|和|与|或|我|你|他|她|它|这|那)/.test(qualifier)) continue;
    if (/^(的|了|是|在|有|为|到|和|与|或|师|长|员|主|匠|手|家|官|警|医|护|工|者|人)/.test(name)) continue;
    if (!out.some((x) => x.qualifier === qualifier && x.name === name)) out.push({ qualifier, name });
  }
  return out;
}

/**
 * 属性/关系级相关性：实体匹配只是入场券，属性、关系、主体、时态、极性
 * 任一明确失配都构成硬失配（候选池保留、ContextPlan 准入拒绝），
 * 信息不足时保持中性，不误杀无概念覆盖的正确事实。
 */
export function assessFacetRelevance(input: FacetInput): FacetAssessment {
  const conceptVocabulary = input.conceptVocabulary !== false;
  const q = facetsOf(input.queryText, conceptVocabulary);
  const docText = input.keywordsText ? `${input.docText}\n${input.keywordsText}` : input.docText;
  const d = facetsOf(docText, conceptVocabulary);
  const reasons: string[] = [];
  const rejected: string[] = [];
  let score = 0.5;
  let hard = false;
  let hardKind: FacetAssessment['hardKind'] = null;
  const hardReject = (code: string, kind: 'absolute' | 'relative' = 'absolute', penalty = 0.3): void => {
    hard = true;
    if (kind === 'absolute' || hardKind === null) hardKind = kind;
    rejected.push(code);
    score -= penalty;
  };
  const soft = (code: string, penalty: number): void => { rejected.push(code); score -= penalty; };

  const entityHit = q.entities.filter((e) => d.entities.includes(e));
  const attrHit = q.attributes.filter((a) => d.attributes.includes(a));
  const relHit = q.relations.filter((r) => d.relations.includes(r));
  const coverage = [
    ...entityHit.map((e) => `entity:${e}`),
    ...attrHit.map((a) => `attribute:${a}`),
    ...relHit.map((r) => `relation:${r}`),
    // 注册表实体覆盖：多实体查询中每实体一键，供覆盖选择区分（歧义不计）。
    ...(input.entityAmbiguous === true ? [] : (input.entityIds ?? []).map((id) => `registry-entity:${id}`)),
  ];
  if ((input.entityIds ?? []).length > 0 && input.entityAmbiguous !== true) {
    score += 0.08;
    reasons.push(`registry-entity:${(input.entityIds as string[]).join('+')}`);
  } else if (input.entityAmbiguous === true) {
    // 同名歧义：仅共享别名命中不证明是所问实体，保留候选但不升权。
    reasons.push('registry-entity:ambiguous');
  }
  if (q.entities.length > 0) score += 0.18 * (entityHit.length / q.entities.length);
  if (q.attributes.length > 0 && attrHit.length > 0) { score += 0.15; reasons.push(`attribute:${attrHit.join('+')}`); }
  if (q.relations.length > 0 && relHit.length > 0) { score += 0.15; reasons.push(`relation:${relHit.join('+')}`); }
  if (entityHit.length > 0) reasons.push(`entity:${entityHit.join('+')}`);

  const qStance = stancesOf(input.queryText);
  const dStance = stancesOf(input.docText);
  const qNorm = normalizeText(input.queryText);
  const dNorm = normalizeText(input.docText);
  // 跨虚词二元组（的师/土的/水的）是分词噪声，不证明内容共现。
  const fragments = (input.queryFragments ?? []).filter((f) => f.length >= 2
    && (/[a-z0-9]/i.test(f) || !(/^[的了是么什哪吗]/.test(f) || /[的了是么吗]$/.test(f))));
  const fragmentHit = fragments.filter((f) => dNorm.includes(normalizeText(f)));
  if (fragments.length > 0) score += 0.1 * Math.min(1, fragmentHit.length / Math.min(3, fragments.length));
  // 仅泛量词/时间词命中（一次/时间/时候）而具体对象片段无一共现：主题偶合，
  // 不是所问事实（第一次坐飞机≠每年做一次体检）。
  const GENERIC_FRAGMENTS = new Set(['一次', '两次', '第一', '一个', '时间', '时候', '多少', '什么', '怎么']);
  const specificFragments = fragments.filter((f) => !GENERIC_FRAGMENTS.has(f) && /[\u3400-\u9fff]/.test(f));
  if (fragmentHit.length > 0 && fragmentHit.every((f) => GENERIC_FRAGMENTS.has(f))
    && specificFragments.length >= 2
    && specificFragments.every((f) => !dNorm.includes(normalizeText(f)))) {
    hardReject('slot-missing:object-generic-only');
  }

  /* 排除/否定：被排除词出现在文档中，或极性相反。 */
  for (const excl of input.exclusionTerms ?? []) {
    if (excl.length >= 2 && dNorm.includes(normalizeText(excl))) hardReject(`excluded:${excl}`);
  }
  const qDislike = q.relations.includes('dislike') || /(不喜欢|讨厌|反感)/.test(qNorm);
  const dDislike = d.relations.includes('dislike') || /(不喜欢|讨厌|反感)/.test(dNorm);
  if (qDislike && !dDislike && dStance.has('preference')) hardReject('polarity:like-vs-dislike');
  if (!qDislike && dDislike && (qStance.has('preference') || q.relations.includes('like'))) {
    hardReject('polarity:dislike-vs-like');
  }

  /* 属性级：严格属性缺失 / 属性分叉 / 子属性复合。 */
  // 属性族：价格与预算同为金额上限/花费，互为可答属性（问多少钱、预算上限即答案）。
  const ATTRIBUTE_FAMILY: Record<string, string[]> = { price: ['budget'], budget: ['price'] };
  const familyHit = q.attributes.some((a) => (ATTRIBUTE_FAMILY[a] ?? []).some((f) => d.attributes.includes(f)));
  const strictMissing = q.attributes.filter((a) => STRICT_ATTRIBUTES.has(a) && !d.attributes.includes(a)
    // 职位值常以「任/担任+职务名」出现而不带「职位」词，结构上即属性值。
    && !(a === 'role' && /(任|担任|就任)/.test(docText))
    && !(ATTRIBUTE_FAMILY[a] ?? []).some((f) => d.attributes.includes(f))
    // 颜色/过敏/壳的值常不带属性词出现（蓝架/敏感），无实体概念共现时不硬判。
    && !(entityHit.length === 0 && relHit.length === 0 && ['color', 'allergy', 'case'].includes(a)));
  // 疑问词与属性兼容：问什么时候/多少钱/在哪里时，截止/预算/地址类事实正是答案形态，
  // 不因属性概念未在查询中出现而判分叉。
  const whCompatible = new Set<string>();
  if (/(什么时候|何时|哪天|几点|when)/.test(qNorm)) whCompatible.add('deadline');
  if (/(多少钱|多少|how much)/.test(qNorm)) { whCompatible.add('budget'); whCompatible.add('price'); }
  if (/(哪里|在哪|where)/.test(qNorm)) whCompatible.add('address');
  const divergentAttrs = d.attributes.filter((a) => !q.attributes.includes(a) && a !== 'model' && a !== 'name'
    && !whCompatible.has(a) && !(familyHit && (a === 'budget' || a === 'price')));
  if (strictMissing.length > 0 && (entityHit.length + relHit.length + attrHit.length > 0
    || fragmentHit.length > 0 || (input.entityIds ?? []).length > 0)) {
    // 同实体/同关系/同片段但所问严格属性不存在：无答案近失（实体在、事实不在），
    // 不得以主题匹配冒充。片段共现已证明实体相关，属性缺失即槽位无答案。
    hardReject(`attribute-missing:${strictMissing.join('+')}`);
  }
  // 严格属性值槽位且对象不在文档中：问「护照号码是多少」、文档只讲导师/目标
  // 时，判别性单片段放宽不得把主题无关事实注入（Q01 无答案回归）。
  // 对象片段（剔除属性词/泛词/领属词）无一共现且属性概念缺失即槽位无答案；
  // 跨语言对象不可能字面共现时不判，对象片段为空（问工资、答月入）不判。
  if (strictMissing.length > 0 && attrHit.length === 0
    && /(多少|是什么|what|how much)/.test(qNorm)) {
    const attrTerms = new Set<string>();
    for (const group of CONCEPT_GROUPS) {
      if (q.attributes.includes(group.id)) for (const t of group.terms) attrTerms.add(normalizeText(t));
    }
    const objectFragments = specificFragments.filter((f) => f !== '我的'
      && ![...attrTerms].some((t) => t.includes(normalizeText(f)) || normalizeText(f).includes(t)));
    const crossLingual = scriptKind(input.queryText) !== scriptKind(input.docText)
      && scriptKind(input.queryText) !== 'mixed' && scriptKind(input.docText) !== 'mixed';
    if (objectFragments.length > 0 && !crossLingual
      && objectFragments.every((f) => !dNorm.includes(normalizeText(f)))) {
      hardReject(`attribute-missing-object-absent:${strictMissing.join('+')}`);
    }
  }
  // 属性短语槽位：领属结构所问属性段在文档中无任何二元组共现，且实体段确在
  // 文档中——主题相关属性不相关。属性概念词表未覆盖的槽位（保修期等）由此治理，
  // 不新增词表。文档含属性段任一二元组时不判（近义/部分表述保留）。
  for (const phrase of queryAttributePhrases(input.queryText)) {
    const entityInDoc = dNorm.includes(phrase.entityPart)
      || (phrase.entityPart.length >= 3 && dNorm.includes(phrase.entityPart.slice(-2)))
      // 别名查询时实体段是别名、文档用规范名：注册表实体命中即实体在场。
      || (input.entityIds ?? []).length > 0;
    if (!entityInDoc) continue;
    if (dNorm.includes(phrase.attribute)) {
      coverage.push(`attrphrase:${phrase.attribute}`);
      continue;
    }
    if (!phrase.valueSlot) continue;
    const bigrams: string[] = [];
    for (let i = 0; i + 2 <= phrase.attribute.length; i += 1) bigrams.push(phrase.attribute.slice(i, i + 2));
    if (bigrams.length > 0 && bigrams.every((b) => !dNorm.includes(b))) {
      hardReject(`attribute-phrase-missing:${phrase.attribute}`);
    }
  }
  // 槽位头/值类型治理（收口2 + 精准治理绑定层）：
  // 类型化槽位须同时满足「值形态存在」与「实体-属性绑定」——同单位数值
  // 属于另一实体/属性（同单位异属性、同量词异名词）不构成答案。
  // 绑定证据（任一）：概念属性命中、属性核在文档中、量词名词在文档中、
  // 槽位头强共现（≥2 二元组或全头）、领属实体在文档中且单位值存在、
  // 量纲字+数词邻接（厚五毫米/深三米）、跨语言（字面绑定不可验）。
  // 多子句互补事实覆盖任一子句时，另一子句槽位只软降权不硬拒绝。
  const clauseCovered = coveredClauses(input.queryText, input.docText);
  // 强子句覆盖（命中 ≥3 或命中率 ≥50%）才计入选择增益；弱覆盖（1–2 个
  // 二元组偶合）只作互补准入软化，不证明该文档回答了该子句。
  const strongClauses = clauseHitCounts(input.queryText, input.docText)
    .filter((x) => clauseCovered.includes(x.idx) && (x.hits >= 3 || x.hits / x.total >= 0.5))
    .map((x) => x.idx);
  for (const idx of clauseCovered) coverage.push(strongClauses.includes(idx) ? `clause:${idx}` : `clause-weak:${idx}`);
  if (strongClauses.length > 0) { score += 0.08 * Math.min(2, strongClauses.length); reasons.push(`clause:${strongClauses.join('+')}`); }
  const multiClause = input.multiFact === true || isMultiClauseQuery(input.queryText);
  {
    const topicPresent = fragmentHit.length > 0 || entityHit.length > 0 || relHit.length > 0
      || (input.entityIds ?? []).length > 0;
    const descriptiveMulti = /的(那|这)(台|把|个|只|辆|张|条|件|套|本|家|所|位|名)/.test(qNorm)
      || /(、|，)[^，。？?]{0,8}(什么|哪|多少|怎么)/.test(qNorm);
    const crossLingualSlot = scriptKind(input.queryText) !== scriptKind(input.docText)
      && scriptKind(input.queryText) !== 'mixed' && scriptKind(input.docText) !== 'mixed';
    const complementary = multiClause && clauseCovered.length > 0;
    for (const slot of querySlots(input.queryText)) {
      const headPresent = slotHeadPresent(slot.head, dNorm);
      const core = slotCore(slot.head);
      const corePresent = core.length >= 2 && dNorm.includes(core);
      const measurePresent = slot.measureNoun !== undefined && slot.measureNoun.length >= 1
        && (dNorm.includes(slot.measureNoun)
          || (slot.measureNoun.length >= 3 && dNorm.includes(slot.measureNoun.slice(-2))));
      // 槽位头强共现：全头或 ≥2 个二元组（任一二元组命中过宽，如四字头命中一）。
      // 只计槽位头尾部（属性核区）二元组：主体前缀共现不证明属性绑定
      // （西支洞…推进问句中西支/支洞/落石共现≠推进量答案）。
      const headTail = slot.head.slice(-4);
      let headBigrams = 0;
      for (let i = 0; i + 2 <= headTail.length; i += 1) {
        const bg = headTail.slice(i, i + 2);
        // 二元组须与属性核重叠：主体片段二元组（水段/群蜂）不证明属性绑定。
        if (core.length >= 2 && bg !== core && bg[1] !== core[0] && bg[0] !== core[core.length - 1]) continue;
        if (dNorm.includes(bg)) headBigrams += 1;
      }
      // 长槽位头（≥5 字）绑定须判别性前缀共现：量纲尾词（温度/上限）单独
      // 出现在异属性文档中不构成绑定，头二元组覆盖率须过半。
      const headForCoverage = slot.head
        .replace(/^(多雨时节|雨季|旱季|夏季|冬季|春季|秋季|每年|今年|去年|明年|现在|目前|时节|季节|期间|时候|日常|平时)+/, '')
        .replace(/(各|分别|一共|总共)$/, '');
      const headAllBigrams: string[] = [];
      for (let i = 0; i + 2 <= headForCoverage.length; i += 1) headAllBigrams.push(headForCoverage.slice(i, i + 2));
      const headCoverage = headAllBigrams.length === 0 ? 1
        : headAllBigrams.filter((b) => dNorm.includes(b)).length / headAllBigrams.length;
      const longHeadWeak = headForCoverage.length >= 5 && headCoverage < 0.5 && !dNorm.includes(slot.head);
      const headStrong = (dNorm.includes(slot.head) || headBigrams >= 1) && !longHeadWeak;
      // 领属实体存在性：所问实体段不在文档中时，值形态/量词名词出现
      // 只证明同类数值存在，不证明是该实体的属性（实体在、事实不在的对偶：
      // 事实在、实体不在）。
      const entityAbsent = slot.possessiveEntity !== undefined && slot.possessiveEntity.length >= 2
        && !dNorm.includes(slot.possessiveEntity)
        && !(slot.possessiveEntity.length >= 4 && dNorm.includes(slot.possessiveEntity.slice(-3)))
        && (input.entityIds ?? []).length === 0 && !crossLingualSlot;
      if (headPresent || corePresent || measurePresent) coverage.push(`slot:${slot.head}`);
      if (slot.kind === 'generic') {
        if (attrHit.length > 0 || complementary) continue;
        if (entityAbsent && topicPresent && !multiClause) {
          // 领属实体缺失为竞争型失配：描述性领属（常听的歌曲类型/任职的
          // 企业）的实体段是谓词而非实体，答案以实例形态出现，不得绝对
          // 拒绝；人物/序数/他者限定缺失由身份存在性规则绝对拒绝。
          hardReject(`slot-entity-absent:${slot.head}`, 'relative'); continue;
        }
        if (slot.enumeration === true && topicPresent && !crossLingualSlot) {
          // 枚举槽位：类属名词（或其首字类属字）与枚举形态（顿号列举/
          // 大类/几种）均缺失时，同主题文档未枚举所问类属，绝对失配。
          const listForm = /、/.test(input.docText) || /(大类|几种|几类|各类|分别[是为])/.test(dNorm);
          // 谓词强绑定（由哪些建筑组成→由…组成，内容覆盖近全）时类属词
          // 缺失是下位词枚举形态，不判失配；覆盖不足才是同主题未枚举。
          const enumContentBgs = clauseBigrams(input.queryText)
            .filter((b) => !/[哪什么]/.test(b)
              && ![...slot.head].some((ch) => b.includes(ch)));
          const enumCoverage = enumContentBgs.length === 0 ? 1
            : enumContentBgs.filter((b) => dNorm.includes(b)).length / enumContentBgs.length;
          if (!corePresent && !dNorm.includes(slot.head.slice(0, 1)) && !listForm
            && enumCoverage < 0.8) {
            hardReject(`slot-enumeration-missing:${slot.head}`); continue;
          }
        }
        if (slot.interrogativeNoun === true) {
          // 疑问名词槽位（什么曲目/哪个柜子/什么燃料）：类属名词常不出现在
          // 答案中（烧干艾草≠燃料一词），谓词绑定（查询内容二元组高覆盖）
          // 即答案形态；覆盖低且名词核缺失才是同主题其他方面，绝对拒绝。
          // 名词核在场但其余内容零共现（独奏会曲目≠礼拜曲目）同样拒绝。
          const contentBgs = clauseBigrams(input.queryText)
            .filter((b) => !/[哪什么]/.test(b)
              && ![...slot.head].some((ch) => b.includes(ch)));
          const contentHits = contentBgs.filter((b) => dNorm.includes(b)).length;
          const predicateBound = contentBgs.length > 0 && contentHits / contentBgs.length >= 0.55;
          if (!corePresent && !measurePresent && topicPresent && !crossLingualSlot
            && !predicateBound && !/《[^》]{1,30}》/.test(input.docText)) {
            // 长具体查询（内容二元组 ≥8）名词核缺失=同主题其他方面，绝对拒绝；
            // 短查询（什么城市/什么材质）类属名词本就不在答案中，只相对拒绝。
            if (descriptiveMulti) soft(`slot-noun-missing:${slot.head}`, 0.1);
            else if (!multiClause && !ABSTRACT_HEAD.test(slot.head) && (contentBgs.length >= 10
              // 存在性综合判据：内容覆盖率低且无实体/属性/关系分面覆盖时，
              // 唯一候选兜底与无答案保护目标相反，升级为绝对失配。
              || (contentBgs.length >= 5 && contentHits / contentBgs.length < 0.3
                && entityHit.length === 0 && attrHit.length === 0 && relHit.length === 0))) {
              hardReject(`slot-noun-missing:${slot.head}`);
            } else hardReject(`slot-noun-missing:${slot.head}`, 'relative');
          } else if (corePresent && contentBgs.length >= 10 && contentHits === 0
            && !crossLingualSlot && !descriptiveMulti && !multiClause) {
            hardReject(`slot-noun-unbound:${slot.head}`);
          }
          continue;
        }
        if (!headPresent && topicPresent && !multiClause) {
          if (ABSTRACT_HEAD.test(slot.head) || descriptiveMulti) soft(`slot-head-abstract:${slot.head}`, 0.08);
          else if (slot.possessiveEntity !== undefined && slot.possessiveEntity.length >= 2
            && dNorm.includes(slot.possessiveEntity)) {
            hardReject(`slot-head-missing:${slot.head}`);
          } else hardReject(`slot-head-missing:${slot.head}`, 'relative');
        }
        continue;
      }
      const valuePresent = slotValuePresent(slot, dNorm);
      // 量纲字+数词邻接：属性核尾字为量纲字时「厚五/深三/长四十」即绑定。
      const measureCharBound = /[厚深长宽高重速温压距]$/.test(core)
        && new RegExp(`${core.slice(-1)}(?:约|达|为|是)?${CN_NUMERAL}`).test(dNorm);
      const entityBound = slot.possessiveEntity !== undefined && slot.possessiveEntity.length >= 2
        && (dNorm.includes(slot.possessiveEntity)
          || (slot.possessiveEntity.length >= 4 && dNorm.includes(slot.possessiveEntity.slice(-3))));
      // 总量问句（一共多少根）下单数事件（一根…断裂）不是总量答案：
      // 文档须有总量标记或非一的数值。
      const totalitySingular = /(一共|总共|共有|合计)/.test(qNorm) && slot.unit !== null
        && new RegExp(`一\\s*${slot.unit}`).test(dNorm)
        && !/(共有|一共|总共|全部|合计|共计)/.test(dNorm)
        && !new RegExp(`[二三四五六七八九十百千万亿两\\d]\\s*${slot.unit}`).test(dNorm);
      // 短查询（≤11 字）主体片段共现+值形态即绑定（保存多少天→保留30天）；
      // 长具体查询须属性核绑定（水深多少米≠全长四十米）。
      const shortSubjectBound = qNorm.replace(/[？?，。,.]/g, '').length <= 11
        && fragmentHit.some((f) => !GENERIC_FRAGMENTS.has(f));
      const intervalBound = /每隔(?:几|多少)/.test(qNorm)
        && new RegExp(`每隔${CN_NUMERAL}`).test(dNorm);
      // 量词名词是绑定核：多少个琴键的答案须含琴键，四十八个音栓不冒充。
      const measureMissing = slot.measureNoun !== undefined && !measurePresent
        && attrHit.length === 0 && !crossLingualSlot
        && qNorm.replace(/[？?，。,.]/g, '').length > 11;
      const bound = !totalitySingular && !measureMissing && !entityAbsent
        && (attrHit.length > 0 || (corePresent && !longHeadWeak) || (measurePresent && !longHeadWeak) || headStrong
        || intervalBound || shortSubjectBound
        || (slot.head.startsWith('english-') && fragmentHit.length >= 1)
        || (qStance.has('plan') && dStance.has('plan') && fragmentHit.length >= 1)
        || measureCharBound || entityBound || crossLingualSlot
        || (input.entityIds ?? []).length > 0);
      if (!valuePresent && attrHit.length === 0 && (topicPresent || slot.kind !== 'location')) {
        if (descriptiveMulti || complementary) {
          soft(`slot-value-missing:${slot.kind}:${slot.head}`, 0.1);
        } else if (slot.kind === 'location') {
          hardReject(`slot-value-missing:${slot.kind}:${slot.head}`, 'relative');
        } else {
          hardReject(`slot-value-missing:${slot.kind}:${slot.head}`);
        }
      } else if (valuePresent && !bound && !descriptiveMulti
        && (slot.kind === 'numeric' || slot.kind === 'count' || slot.kind === 'money'
          || slot.kind === 'identifier' || slot.kind === 'brand')) {
        // 值在、绑定不在：同单位/同量词的异属性数值冒充答案。
        if (complementary) soft(`slot-unbound:${slot.kind}:${slot.head}`, 0.1);
        else hardReject(`slot-unbound:${slot.kind}:${slot.head}`);
      } else if (!headPresent && attrHit.length === 0 && !descriptiveMulti
        && (slot.kind === 'identifier' || slot.kind === 'brand')) {
        hardReject(`slot-head-missing:${slot.head}`);
      }
    }
  }
  // 同名限定词一致性：查询以限定词+人名限定实体，文档为另一限定词+同名
  // 实体的事实时绝对拒绝；文档裸名（无限定词）只软降权（歧义保留召回）。
  {
    const qNames = qualifiedNames(input.queryText);
    const dNames = qualifiedNames(input.docText);
    if (qNames.length > 0) {
      for (const qn of qNames) {
        const sameName = dNames.filter((d) => d.name === qn.name);
        if (sameName.length === 0) continue;
        const queryQualifiers = qNames.filter((x) => x.name === qn.name).map((x) => x.qualifier);
        const matched = sameName.some((d) => queryQualifiers.some((qq) =>
          d.qualifier === qq || d.qualifier.includes(qq) || qq.includes(d.qualifier)));
        if (!matched) hardReject(`homonym-qualifier-mismatch:${qn.name}`);
        else { coverage.push(`qualified:${qn.qualifier}${qn.name}`); score += 0.06; reasons.push(`qualified:${qn.qualifier}${qn.name}`); }
      }
    }
    // 锚定限定词一致性（S5-M3.3 B02）：qualifiedNames 的抽取依赖人名后
    // 谓词形态，谓词不在 lookahead 集合内时限定词+人名漏抽（角色+人名
    // 直接接驾驶/指挥等动词），同名异实体事实由此绕过限定词检查；
    // 保管类角色名不以师/员等尾字结尾，文档侧同样漏抽。已知人名时
    // 直接锚定取句首/分句首的人名前角色限定词（不枚举后续谓词），
    // 任一侧限定词与另一侧全部限定词均不一致即同名异实体。裸名侧
    // 无限定词时不判（歧义保留召回）；多实体查询收集全部限定词，
    // 任一匹配即通过，不误杀互补事实。
    {
      const roleTail = '(?:师|长|员|主|匠|手|家|官|警|医|护|工|者|人|傅|徒|伯|叔|姨|哥|姐|爷|奶|管)';
      const anchoredPrefixes = (text: string, name: string): string[] => [
        ...text.matchAll(new RegExp(
          `(?:^|[，。；;、和与])\\s*([^\\s，。；;、和与的了是在有为到或对把被给让叫向从跟替帮请要将]{1,5}?${roleTail})${name}`, 'g',
        )),
      ].map((m) => m[1] as string);
      // 限定词匹配：相等/包含，或共享 ≥3 字角色后缀（退休操作员与
      // 休天线操作员同为操作员角色，抽取截断不同不构成异实体；
      // 采样记录员与潜航员仅共享尾字「员」，仍判不一致）。
      const qualifierMatch = (a: string, b: string): boolean => {
        if (a === b || a.includes(b) || b.includes(a)) return true;
        let suffix = 0;
        while (suffix < Math.min(a.length, b.length)
          && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
        return suffix >= 3;
      };
      const names = [...new Set([...qNames, ...dNames].map((x) => x.name))];
      for (const name of names) {
        if (rejected.includes(`homonym-qualifier-mismatch:${name}`)) continue;
        const qQuals = [
          ...qNames.filter((x) => x.name === name).map((x) => x.qualifier),
          ...anchoredPrefixes(qNorm, name),
        ];
        const dQuals = [
          ...dNames.filter((x) => x.name === name).map((x) => x.qualifier),
          ...anchoredPrefixes(dNorm, name),
        ];
        if (qQuals.length > 0 && dQuals.length > 0
          && !qQuals.some((qq) => dQuals.some((dq) => qualifierMatch(qq, dq)))) {
          hardReject(`homonym-qualifier-mismatch:${name}`);
        }
      }
    }
    // 人物身份存在性：查询以角色+人名限定所问人物、文档根本不提该人物时，
    // 同谓词结构的其他人物事实（异人同构）不构成答案。注册表已消歧/跨语言豁免。
    if ((input.entityIds ?? []).length === 0
      && scriptKind(input.queryText) === scriptKind(input.docText)
      && (fragmentHit.length > 0 || entityHit.length > 0)) {
      // 严格人物抽取：角色尾字须为人物角色形态（师/员/匠/傅/徒…，
      // 全长/生长的「长」、手套的「手」不是角色），人名不得含虚词/疑问词。
      const personRe = /([\u3400-\u9fff]{1,5}?(?:师傅|学徒|队长|调度|工程师|观测员|管理员|印工|师|员|匠|傅|徒|伯|叔|姨|哥|姐))([\u3400-\u9fff]{2,3})(?=的|保管|负责|签核|管理|今年|去年|是|在|，|,|和|与|把|给|$)/g;
      for (const m of qNorm.matchAll(personRe)) {
        const name = m[2] as string;
        if (/(多少|什么|怎么|为什么|分别|因此|姓名|计划|问题|情况|决定|是否|可以|需要|应该|已经|正在|的|了|是|在|有|为|到|和|与|或|哪|谁|什|怎|因|此|姓|名|分|别|计|划)/.test(name)) continue;
        if (ABSTRACT_HEAD.test(name)) continue;
        // 人名不得以角色尾字起头（唐师傅要的→傅要）或含虚词/动词标记。
        if (/^(师|员|匠|傅|徒|伯|叔|姨|哥|姐)/.test(name) || /(要|的|了|是|在|有|为|到|和|与|或)/.test(name)) continue;
        if (!dNorm.includes(name)) hardReject(`identity-name-absent:${name}`);
      }
      // 句首角色+人名领起（S5-M3.3 B02）：角色限定词（≥3 字）+三字
      // 人名在句首作主语、其后直接接谓词时，personRe 的谓词 lookahead
      // 漏抽，身份存在性不触发。句首锚定抽取不枚举谓词；人名与限定词
      // 均不在文档中、且人名首二字亦不在文档中（角色尾字只取师/长/员/
      // 匠/傅/徒/管，长/主/手/工/人等副词与名词尾字不作角色形态；防二字名+谓词首字
      // 误抽）时，文档不是所问人物的事实。仅单子句（多子句互补事实
      // 本就不提另一子句人物）。
      if (!multiClause) {
        const lead = /^([^\s，。；;、和与的了是在有为到或对把被给让叫向从跟替帮请要将]{2,5}?(?:师|员|匠|傅|徒|管))([\u3400-\u9fff]{3})/.exec(qNorm.trim());
        if (lead !== null) {
          const qualifier = lead[1] as string;
          const name = lead[2] as string;
          if (qualifier.length >= 3
            && !/(什么|哪|谁|怎么|为什么|多少|分别|的|了|是|在|有|为|到|和|与|或|我|你|他|她|它|这|那)/.test(qualifier)
            && !/(的|了|是|在|有|为|到|和|与|或|什么|哪|谁|怎么|多少|分别|情况|问题|计划|决定)/.test(name)
            && !ABSTRACT_HEAD.test(name)
            && !dNorm.includes(name) && !dNorm.includes(name.slice(0, 2))
            && !dNorm.includes(qualifier)) {
            hardReject(`identity-name-absent:${name}`);
          }
        }
      }
      // 人名领起+时间限定（周伯今年…/巴图去年…）：领起段不在文档中同理。
      const leadName = /^([\u3400-\u9fff]{2,3})(?=今年|去年|明年|现在|目前)/.exec(qNorm.trim());
      if (leadName !== null && !dNorm.includes(leadName[1] as string)
        && !/(工坊|作坊|营地|台站|车间|工厂|公司|学校|医院|今年|去年)/.test(leadName[1] as string)) {
        hardReject(`identity-name-absent:${leadName[1] as string}`);
      }
    }
    // 序数限定存在性：二号X的…问句下，裸名 X 文档未必是二号实体；
    // 序数缺失且槽位核亦缺失为绝对失配，槽位核在场为竞争型失配。
    {
      const ord = /([一二三四五六七八九十百\d]+号)([\u3400-\u9fff]{2,6})/.exec(qNorm);
      if (ord !== null && !dNorm.includes(ord[1] as string)
        && (input.entityIds ?? []).length === 0
        && scriptKind(input.queryText) === scriptKind(input.docText)) {
        const nounSeg = ord[2] as string;
        const nounInDoc = dNorm.includes(nounSeg.slice(0, 2))
          || (nounSeg.length >= 4 && dNorm.includes(nounSeg.slice(2, 4)));
        if (nounInDoc && fragmentHit.length > 0) {
          hardReject(`ordinal-qualifier-absent:${ord[1] as string}`);
        }
      }
    }
    // 他者/方位限定存在性：邻县/邻近/隔壁/另一/其他+名词所指为他方实体，
    // 限定词不在文档中而名词段共现时，文档是本方/裸名实体的事实。
    {
      const other = /(邻近|邻县|邻村|邻镇|邻市|隔壁|另一|其他|别的)([\u3400-\u9fff]{2,6})/.exec(qNorm);
      if (other !== null && !dNorm.includes(other[1] as string)
        && !/^(时候|地方|东西|事情|问题|原因|人|事)/.test(other[2] as string)
        && (input.entityIds ?? []).length === 0
        && scriptKind(input.queryText) === scriptKind(input.docText)) {
        const seg = other[2] as string;
        let segInDoc = false;
        for (let i = 0; i + 2 <= Math.min(seg.length, 6); i += 1) {
          if (dNorm.includes(seg.slice(i, i + 2))) { segInDoc = true; break; }
        }
        if (segInDoc && fragmentHit.length > 0) {
          hardReject(`qualifier-other-absent:${other[1] as string}`);
        }
      }
    }
    // 身份声明文档（仅是同名/并非同一人）只回答身份问题，不回答属性问题。
    if (/(仅是同名|同名[^，。]{0,8}并非同一人|并非同一人|不是同一个人|仅为同名)/.test(dNorm)
      && !/(同一人|同名|什么关系|是不是同|是否同)/.test(qNorm)) {
      hardReject('identity-disclaimer:not-attribute-answer');
    }
  }
  // 特定槽位问句：品牌/产地/数值比例等槽位在文档中无对应表述时，
  // 实体提及不构成答案（主题相关、槽位无答案）。
  if (/(哪个牌子|什么牌子|哪个品牌|什么品牌|牌子是|品牌是)/.test(qNorm)
    && !/(牌子|品牌|商标)/.test(dNorm) && fragmentHit.length > 0) {
    hardReject('slot-missing:brand');
  }
  if (/(产自|来自哪|产地|出产)/.test(qNorm)
    && !/(产自|来自|产地|出产|原产)/.test(dNorm) && fragmentHit.length > 0) {
    hardReject('slot-missing:origin');
  }
  if (/(比例|酸碱度|浓度|含量|占比|百分比).{0,4}(多少|几)/.test(qNorm)
    && !/(比例|酸碱|浓度|含量|占比|%|％)/.test(dNorm) && fragmentHit.length > 0) {
    hardReject('slot-missing:numeric-attribute');
  }
  // 未见近形名：查询以三字人名领起、文档只有近形异名（前二字同、第三字异）
  // 时不得近形归并注入（林晚清≠林晚晴）。
  const nameLead = /^([\u3400-\u9fff]{3})(?=住哪|住在|负责|为什么)/.exec(qNorm.trim());
  if (nameLead !== null && !dNorm.includes(nameLead[1] as string)) {
    const prefix2 = (nameLead[1] as string).slice(0, 2);
    const at = dNorm.indexOf(prefix2);
    if (at >= 0 && dNorm[at + 2] !== undefined && dNorm[at + 2] !== (nameLead[1] as string)[2]) {
      hardReject(`slot-missing:unseen-name:${nameLead[1] as string}`);
    }
  }
  if (/(叫什么名字|名字叫什么|叫什么名)/.test(qNorm)
    && !/(叫|称为|名叫|得名|名字|名称)/.test(dNorm) && fragmentHit.length === 0) {
    hardReject('slot-missing:name');
  }
  // 为什么问句：文档只是复述所问事件（多片段共现）且无因果/目的表述时，
  // 事件本身不构成原因答案（相对拒绝，有更好候选时才生效）。
  if (/(为什么|为何|why)/.test(qNorm)
    && !/(因为|由于|为了|原因是|得名|以便|所以|故|靠|通过|只在|只能|必须|不许|禁止)/.test(dNorm)) {
    if (fragmentHit.length >= 3) hardReject('slot-missing:reason-restatement', 'relative');
    else if (fragmentHit.filter((f) => !GENERIC_FRAGMENTS.has(f)).length <= 1
      && !(docSubject(input.docText).lead.length >= 2 && qNorm.includes(docSubject(input.docText).lead.slice(0, 2)))) {
      // 为什么问句只有单个主题片段共现且无因果/约束表述：间接原因答案
      // （沈岚上夜班/阿凯修琴）与事件不在文档中者形态相同，只软降权，
      // 不绝对拒绝，避免误杀间接原因召回。
      soft('slot-missing:reason-weak-evidence', 0.12);
    }
  }
  // 通用属性（名称/编号/账号/密码）只有答案类型、没有主体：属性命中但主体/对象
  // 无一共现时是无答案近失（问科考船名称，不注入开票公司名称）。
  const genericAttrOnly = q.attributes.length > 0
    && q.attributes.every((a) => ['name', 'identifier', 'account', 'secret'].includes(a));
  if (genericAttrOnly && attrHit.length > 0 && entityHit.length === 0 && relHit.length === 0) {
    const attrTerms = new Set<string>();
    for (const group of CONCEPT_GROUPS) {
      if (q.attributes.includes(group.id)) for (const t of group.terms) attrTerms.add(normalizeText(t));
    }
    const objectFragments = fragments.filter((f) => ![...attrTerms].some((t) => t.includes(normalizeText(f)) || normalizeText(f).includes(t)));
    const objectHit = objectFragments.filter((f) => dNorm.includes(normalizeText(f)));
    // 跨语言（查询拉丁文、文档中文或反之）对象片段不可能字面共现，字面缺失
    // 不证明主体不相关；此时只软降权，准入由语义/实体/作用域信号决定。
    const crossLingual = scriptKind(input.queryText) !== scriptKind(input.docText)
      && scriptKind(input.queryText) !== 'mixed' && scriptKind(input.docText) !== 'mixed';
    if (objectFragments.length > 0 && objectHit.length === 0 && !crossLingual
      && (input.entityIds ?? []).length === 0) hardReject('attribute-subject-missing');
    else if (objectFragments.length > 0 && objectHit.length === 0 && crossLingual) {
      soft('attribute-subject-cross-lingual', 0.06);
    }
  }
  if (q.attributes.includes('address') && !d.attributes.includes('address') && !relHit.includes('home-city')) {
    soft('attribute-missing:address', 0.12);
  }
  const identityQuery = q.entities.length > 0 && q.attributes.every((a) => a === 'model' || a === 'name');
  if (identityQuery && entityHit.length > 0 && divergentAttrs.length > 0 && attrHit.length === 0) {
    // 问实体本身，文档讲的是该实体的另一属性（保护壳/颜色/价格…）。
    hardReject(`attribute-divergent:${divergentAttrs.join('+')}`, 'relative');
  }
  const subAttr = conceptVocabulary ? subAttributePhrase(input.queryText, input.docText, q.entities) : null;
  if (subAttr !== null && attrHit.length === 0 && !qNorm.includes(subAttr)) {
    hardReject(`sub-attribute:${subAttr}`, 'relative');
  }

  /* 关系级：关系缺失且文档谓词分叉 / 仅关系命中无对象共现。 */
  const divergentRels = d.relations.filter((r) => !q.relations.includes(r));
  if (q.relations.length > 0 && relHit.length === 0 && entityHit.length > 0) {
    if (divergentRels.length > 0) hardReject(`relation-divergent:${divergentRels.join('+')}`, 'relative');
    else if (q.attributes.length === 0) soft('relation-missing', 0.14);
  }
  if (q.entities.length === 0 && q.attributes.length === 0 && q.relations.length === 1
    && ['like', 'dislike', 'support'].includes(q.relations[0] as string) && relHit.length > 0) {
    // 仅关系概念命中（如只命中「喜欢」）而查询的具体对象/内容片段无一共现：
    // 关系匹配不证明对象相关（问早上爱喝什么，不注入喜欢的游戏/音乐/电影）。
    const relationTerms = new Set<string>();
    for (const group of CONCEPT_GROUPS) {
      if (q.relations.includes(group.id)) for (const t of group.terms) relationTerms.add(normalizeText(t));
    }
    const objectFragments = fragments.filter((f) => ![...relationTerms].some((t) => t.includes(normalizeText(f)) || normalizeText(f).includes(t)));
    const objectHit = objectFragments.filter((f) => dNorm.includes(normalizeText(f)));
    // 已消歧注册表实体即查询对象（跨语言别名查询时对象片段不可能字面共现）。
    if (objectFragments.length > 0 && objectHit.length === 0
      && (input.entityIds ?? []).length === 0) hardReject('relation-only:no-object-match');
  }

  /* 主体级：本人查询 vs 他人主体事实。 */
  const selfQuery = SELF_QUERY.test(qNorm);
  const subject = docSubject(input.docText);
  if (subject.possessiveOther !== null) {
    const other = subject.possessiveOther;
    // 提及判定：原文提及、共享实体概念，或查询问的正是家人/好友类别（跨语言亦然）。
    const mentioned = qNorm.includes(other) || (other.length >= 2 && qNorm.includes(other.slice(-2)))
      || entityHit.length > 0
      || q.entities.some((e) => e === 'family' || e === 'friend');
    if (!mentioned && (selfQuery || q.relations.length > 0 || q.attributes.length > 0)) {
      hardReject(`subject-other:${other}`);
    } else if (mentioned) {
      score += 0.08; reasons.push(`subject:${other}`);
    }
  } else if (subject.self) {
    if (selfQuery) { score += 0.06; reasons.push('subject:self'); }
  } else if (selfQuery && entityHit.length > 0 && relHit.length === 0 && attrHit.length === 0
    && !/[a-z0-9]/.test(subject.lead)) {
    // 本人查询、文档主体非本人且仅实体沾边（咖啡店/邻居/厂商发布…）：主题提及不等于本人事实。
    // ASCII 命名系统主体（UMCM/Node/SQLite…）是系统事实的正常主体，只软降权。
    hardReject('subject-not-self:entity-only', 'relative');
  } else if (selfQuery && !subject.self && subject.lead.length >= 2
    && !qNorm.includes(subject.lead.slice(0, 2)) && fragmentHit.length === 0) {
    soft('subject-not-self', 0.08);
  }

  /* 时态/立场级：当前 vs 计划/喜好/过去/备用。历史查询保留旧版本价值。 */
  const historyQuery = input.historyReference === true || qStance.has('past');
  const explicitCurrent = qStance.has('current') || qStance.has('primary');
  const currentQuery = explicitCurrent
    || (identityQuery && !qStance.has('plan') && !qStance.has('preference') && !historyQuery);
  if (currentQuery && !historyQuery) {
    if (dStance.has('plan') && !qStance.has('plan')) hardReject('stance:plan-vs-current');
    else if (dStance.has('preference') && !qStance.has('preference') && relHit.length === 0
      && q.relations.length === 0) {
      // 显式当前/主力查询不注入喜好事实；隐式身份查询（兴趣/爱玩什么）喜好事实即答案，只降权。
      if (explicitCurrent) hardReject('stance:preference-vs-current');
      else soft('stance:preference-vs-identity', 0.08);
    } else if (dStance.has('secondary') && !qStance.has('secondary')) {
      if (explicitCurrent) hardReject('stance:secondary-vs-primary');
      else soft('stance:secondary-vs-identity', 0.1);
    } else if (dStance.has('past') && !dStance.has('current')) {
      // 历史无当前：显式当前查询下纯过去事实不得冒充当前（相对拒绝，
      // 无更好候选时由准入层降权保留，避免唯一相关历史事实被误杀）。
      if (explicitCurrent) hardReject('stance:past-vs-current');
      else soft('stance:past-vs-current', 0.16);
    }
  }
  // 计划无结果：问结果/完成/是否已发生，文档只有计划/未定/打算而无完成标记，
  // 计划不得冒充结果。问计划本身（qStance plan）不受影响。
  // 结果体问句：实际/一共+动词+了/…后+多少/花了/产了/推进了等完成量问法，
  // 计划/尚未实施/预算批准等前置状态不得冒充结果。问计划本身不受影响。
  const resultQuery = /(结果|完成了吗|买了吗|加入了吗|决定了吗|好了吗|成功了吗|实际|一共[^，。？?]{0,8}了|花了|产了|推进了|用了多少|清理后|结束后|完成后|扩.{0,4}后[^，。？?]{0,8}(多少|几)|done|finished|result)/.test(qNorm);
  const docUndecided = /(尚未决定|未定|还没决定|尚未|还没|未开始|未实施|未动工|打算|计划|准备|uncertain|not yet decided)/.test(dNorm);
  const docCompleted = /(已经|已完成|完成了|买了|加入了|决定了|completed|done|already)/.test(dNorm)
    && !/(尚未|还没|未开始|未实施|未动工)/.test(dNorm);
  if (resultQuery && docUndecided && !docCompleted
    && (!qStance.has('plan') || /(实际|最终)/.test(qNorm))
    && !/(计划(打算|内容|是|拟)|打算(把|将|在))/.test(qNorm)
    && (entityHit.length > 0 || fragmentHit.length > 0 || clauseCovered.length > 0
      || querySlots(input.queryText).length > 0)) {
    hardReject('stance:plan-vs-result');
  }
  // 终止状态 vs 显式当前：拆下/旧址/已改用途/停用等文档不回答「现在」问句
  // （槽位核在文档中时除外，如问现在保存在哪、文档讲拆下后保存处）。
  if (explicitCurrent && !historyQuery
    && /(拆下|拆除|旧址|已改为|改为了|停用|退役|废弃|关闭了|不再使用|照片挂|挂在[^，。]{0,6}墙)/.test(dNorm)) {
    const slots = querySlots(input.queryText);
    const coreInDoc = slots.some((slot) => {
      const core = slotCore(slot.head);
      return core.length >= 2 && dNorm.includes(core);
    });
    if (slots.length > 0 && !coreInDoc) hardReject('stance:terminated-vs-current');
  }
  if (qStance.has('plan') && !dStance.has('plan') && entityHit.length > 0 && relHit.length === 0) {
    soft('stance:current-vs-plan', 0.14);
  }
  if (historyQuery && (dStance.has('past') || dStance.has('current'))) {
    score += 0.05; reasons.push('stance:history-value');
  }
  if (qStance.has('primary') && dStance.has('primary')) { score += 0.06; reasons.push('stance:primary'); }

  /* 实体覆盖：非多事实查询中只命中次要实体、主体实体缺失。 */
  if (input.multiFact !== true && !isMultiClauseQuery(input.queryText) && q.entities.length >= 2 && entityHit.length > 0
    && entityHit.length < q.entities.length && attrHit.length === 0 && relHit.length === 0
    && !subject.self) {
    hardReject('entity-partial:subject-entity-missing', 'relative');
  }

  score = Math.min(1, Math.max(0, score));
  if (hard) score = Math.min(score, 0.3);
  return { score, hardMismatch: hard, hardKind, reasons, rejected, queryFacets: q, docFacets: d, coverage };
}

/**
 * 答案存在性综合分数（通用信号组合，无领域词表）：
 * 查询内容二元组覆盖率（多子句取最佳子句覆盖，互补事实只覆盖一子句
 * 不按全查询稀释）+ 强分面覆盖（槽位/属性/关系/子句/实体）+ 槽位绑定。
 * 用于 ContextPlan 后续块裁剪：首块存在性强、查询具体时，存在性弱的
 * 后续块是同主题异属性无关块；首块弱/短查询时不裁剪（改写容忍）。
 */
export function existenceScore(queryText: string, docText: string, facetCoverage: string[] = []): {
  score: number; queryBigrams: number; wholeCoverage: number; bestClauseCoverage: number;
} {
  const dNorm = normalizeText(docText);
  const bgs = clauseBigrams(queryText).filter((b) => !/[哪什么]/.test(b));
  const wholeCoverage = bgs.length === 0 ? 0
    : bgs.filter((b) => dNorm.includes(b)).length / bgs.length;
  const clauses = queryClauses(queryText);
  let bestClauseCoverage = wholeCoverage;
  if (clauses.length >= 2) {
    bestClauseCoverage = Math.max(...clauses.map((clause) => {
      const cb = clauseBigrams(clause).filter((b) => !/[哪什么]/.test(b));
      return cb.length === 0 ? 0 : cb.filter((b) => dNorm.includes(b)).length / cb.length;
    }));
  }
  const slots = querySlots(queryText);
  const slotBoundRatio = slots.length === 0 ? 0
    : slots.filter((slot) => {
      const core = slotCore(slot.head);
      return dNorm.includes(slot.head) || (core.length >= 2 && dNorm.includes(core))
        || (slot.measureNoun !== undefined && dNorm.includes(slot.measureNoun));
    }).length / slots.length;
  const strongCoverage = facetCoverage
    .filter((x) => /^(slot|attribute|relation|clause|qualified|entity|registry-entity|attrphrase):/.test(x)).length;
  const score = Math.max(wholeCoverage, bestClauseCoverage * 0.9)
    + 0.1 * Math.min(2, strongCoverage)
    + (slotBoundRatio >= 1 && slots.length > 0 ? 0.1 : 0);
  return { score, queryBigrams: bgs.length, wholeCoverage, bestClauseCoverage };
}

/** 准入强度 → 分面拒绝阈值：强度 1 时硬失配（≤0.3）拒绝、软失配保留但降权。 */
export function facetAdmissionThreshold(admissionStrength: number): number {
  return 0.1 + 0.28 * admissionStrength;
}
