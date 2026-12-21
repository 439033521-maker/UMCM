/**
 * S5-M3：可选语义候选信号（schema006，不依赖 migration 007）。
 *
 * 设计边界（施工单 S03–S07 / D02）：
 * - 语义只负责「发现候选」，不决定事实是否真实、有效或允许使用；准入、作用域、
 *   双时间、证据、删除/抑制与可见性仍由既有统一候选引擎与治理层决定。
 * - 无外部模型时使用本地确定性信号：通用概念同义组（中英混合）+ 字符 n-gram
 *   相似度。它是可测的词义扩展信号，不冒充 Embedding 语义理解；真实语义质量
 *   需真实 Embedding 模型验证（无模型时标 NOT_RUN_MODEL）。
 * - Embedding 为可选 Provider 契约：默认关闭、远程须用户主动配置，绝不默认
 *   外发原始历史/附件/长期记忆。派生索引可重建、非事实权威，版本不一致时降级
 *   回 FTS 多路径，不阻塞基础召回。
 */
import { normalizeText } from './tokenize';

export const SEMANTIC_INDEX_VERSION = 'm3-local-concept-ngram-v1';
export const SEMANTIC_NORMALIZATION_VERSION = 'normalize-v1';

/* ------------------------------ 概念同义组 ------------------------------ */
/** 通用概念组：属性/实体类别层面的同义与中英对照，非评测题硬编码映射。 */
export type ConceptGroup = { id: string; terms: string[]; attribute?: boolean };
export const CONCEPT_GROUPS: ConceptGroup[] = [
  { id: 'phone', terms: ['手机', '主力机', '移动电话', '智能手机', 'phone', 'mobile', 'smartphone', 'handset'] },
  { id: 'computer', terms: ['电脑', '计算机', '笔记本', '台式机', 'computer', 'laptop', 'notebook', 'pc'] },
  { id: 'device', terms: ['设备', '终端', 'device', 'gadget'] },
  { id: 'model', terms: ['型号', '机型', '版本', 'model', 'version'], attribute: true },
  { id: 'color', terms: ['颜色', '配色', 'color', 'colour'], attribute: true },
  { id: 'case', terms: ['手机壳', '保护壳', '保护套', 'case', 'cover'], attribute: true },
  { id: 'price', terms: ['价格', '多少钱', '价钱', '售价', 'price', 'cost'], attribute: true },
  { id: 'home-city', terms: ['住在', '居住', '现居', '定居', '住', 'live', 'living', 'reside', 'based'] },
  { id: 'city', terms: ['城市', 'city'] },
  { id: 'work', terms: ['工作', '上班', '任职', '就职', 'work', 'job', 'employed'] },
  { id: 'company', terms: ['公司', '企业', '单位', 'company', 'employer', 'firm'] },
  { id: 'role', terms: ['职位', '岗位', '担任', '角色', 'role', 'title', 'position'], attribute: true },
  { id: 'like', terms: ['喜欢', '偏好', '偏爱', '爱喝', '爱吃', 'like', 'prefer', 'favorite', 'favourite'] },
  // RB3-01 属性槽谓词：倾向/偏好类稳定取向表达（通用语言结构，非领域值词典）。
  // 只标识「这是取向/偏好槽位」的谓词，不含任何具体取值或反义对，
  // 取值是否冲突仍由发现+治理层结合领域/主体/限定/时间判断。
  { id: 'preference-stance', terms: ['倾向于', '倾向', '偏好', '偏爱', '更喜欢', '喜欢', '希望', 'prefer', 'preference', 'tends to', 'tend to', 'tendency', 'inclined'], attribute: true },
  { id: 'dislike', terms: ['不喜欢', '讨厌', '反感', 'dislike', 'hate'] },
  { id: 'buy', terms: ['购买', '买了', '购入', '入手', 'buy', 'bought', 'purchase', 'purchased'] },
  { id: 'plan', terms: ['计划', '打算', '准备', '拟', 'plan', 'planning', 'intend', 'going to'] },
  { id: 'travel', terms: ['旅行', '旅游', '出行', '出差', 'travel', 'trip', 'journey'] },
  { id: 'pet', terms: ['宠物', '养了', 'pet'] },
  { id: 'cat', terms: ['猫', 'cat'] },
  { id: 'dog', terms: ['狗', '犬', 'dog'] },
  { id: 'coffee', terms: ['咖啡', 'coffee'] },
  { id: 'tea', terms: ['茶', 'tea'] },
  { id: 'food', terms: ['吃', '食物', '饮食', 'food', 'eat'] },
  { id: 'allergy', terms: ['过敏', 'allergy', 'allergic'], attribute: true },
  { id: 'health', terms: ['健康', '体检', '医院', '医生', 'health', 'medical', 'doctor'] },
  { id: 'exercise', terms: ['运动', '锻炼', '健身', '跑步', 'exercise', 'workout', 'running'] },
  { id: 'sleep', terms: ['睡觉', '睡眠', '作息', 'sleep'] },
  { id: 'language', terms: ['语言', '开发语言', '编程语言', 'language'] },
  { id: 'runtime', terms: ['运行环境', '运行时', 'runtime', '环境'] },
  { id: 'database', terms: ['数据库', 'database', 'db', 'sqlite'] },
  { id: 'project', terms: ['项目', '工程', 'project'] },
  { id: 'plugin', terms: ['插件', '扩展', 'plugin', 'extension'] },
  { id: 'memory-system', terms: ['记忆系统', '长期记忆', '记忆插件', 'memory system'] },
  { id: 'error', terms: ['问题', '错误', '故障', '报错', 'error', 'bug', 'issue', 'problem'] },
  { id: 'decision', terms: ['决定', '决策', '选定', '采用', 'decision', 'decided', 'adopt'] },
  { id: 'meeting', terms: ['会议', '例会', '开会', 'meeting'] },
  { id: 'budget', terms: ['预算', 'budget'], attribute: true },
  { id: 'deadline', terms: ['截止', '期限', 'deadline', 'due'], attribute: true },
  { id: 'name', terms: ['名字', '名称', '叫', 'name', 'called'], attribute: true },
  { id: 'age', terms: ['年龄', '岁', 'age', 'years old'], attribute: true },
  { id: 'family', terms: ['家人', '家庭', '父母', 'family', 'parents'] },
  { id: 'friend', terms: ['朋友', '好友', 'friend'] },
  { id: 'school', terms: ['学校', '大学', '学院', 'school', 'university', 'college'] },
  { id: 'car', terms: ['汽车', '车', 'car', 'vehicle'] },
  { id: 'house', terms: ['房子', '住所', '公寓', 'house', 'apartment', 'home'] },
  { id: 'current', terms: ['现在', '当前', '目前', '现行', 'currently', 'current', 'now'] },
  { id: 'past', terms: ['以前', '之前', '过去', '曾经', '原来', 'previously', 'before', 'used to'] },
  { id: 'future', terms: ['以后', '将来', '未来', '下次', 'later', 'future', 'next time'] },
  { id: 'address', terms: ['地址', '住址', 'address'], attribute: true },
  { id: 'account', terms: ['账号', '账户', 'account'], attribute: true },
  { id: 'password-hint', terms: ['密码提示', 'password hint'], attribute: true },
  { id: 'hobby', terms: ['爱好', '兴趣', 'hobby', 'interest'] },
  { id: 'music', terms: ['音乐', '歌曲', 'music', 'song'] },
  { id: 'book', terms: ['书', '书籍', '阅读', 'book', 'reading'] },
  { id: 'movie', terms: ['电影', '影片', 'movie', 'film'] },
  { id: 'game', terms: ['游戏', 'game'] },
  { id: 'weather', terms: ['天气', 'weather'] },
  { id: 'season', terms: ['季节', 'season'] },
  { id: 'identifier', terms: ['号码', '编号', '账号', '卡号', 'imei', '序列号', '单号', '车牌'], attribute: true },
  { id: 'secret', terms: ['密码', '口令', 'password'], attribute: true },
  { id: 'weight', terms: ['体重', '重量', 'weight'], attribute: true },
  { id: 'salary', terms: ['工资', '薪水', 'salary'], attribute: true },
  { id: 'balance', terms: ['余额', '存款', 'balance'], attribute: true },
  { id: 'support', terms: ['支持', '赞成', 'support'] },
  { id: 'adopt', terms: ['采用', '选定', 'adopt'] },
];

const CONCEPT_BY_ID = new Map(CONCEPT_GROUPS.map((g) => [g.id, g]));

// m3c 性能：概念词规范化与英文词边界正则在模块加载时预编译一次。
// 原实现每次 conceptsOf 都对全部概念词重复 normalizeText + new RegExp，
// 在 10k 记忆候选评分中成为 JS 热区；预编译后判定语义逐项不变。
type CompiledTerm = { normalized: string; pattern: RegExp | null };
const COMPILED_CONCEPTS: { id: string; terms: CompiledTerm[] }[] = CONCEPT_GROUPS.map((group) => ({
  id: group.id,
  terms: group.terms.map((term) => {
    const t = normalizeText(term);
    return {
      normalized: t,
      pattern: /^[a-z0-9][a-z0-9 ]*$/.test(t)
        ? new RegExp(`(^|[^a-z0-9])${t.replace(/ /g, '\\s+')}([^a-z0-9]|$)`)
        : null,
    };
  }),
}));

function termPresent(normalized: string, term: CompiledTerm): boolean {
  if (term.pattern !== null) return term.pattern.test(normalized);
  return normalized.includes(term.normalized);
}

/*
 * 等价优化（M3.2 收口修复1）：conceptsOf 原对 306 个概念词逐个
 * includes/正则扫描，语义路径每查询对 200 行文档冷算时为 JS 热区。
 * 改 Aho-Corasick 一次扫描找全部子串命中，判定逐项不变：
 * - 无 pattern 词：子串命中 ⇔ includes 命中；
 * - pattern 且无空格词：正则命中蕴含子串命中，AC 命中后再以原正则
 *   复核词边界（每词每文本至多复核一次）；
 * - pattern 且含空格词（正则以 \s+ 连接，子串不必然出现）：不入 AC，
 *   始终直接以原正则判定（现词表 6 个）。
 */
type ConceptHit = { groupId: string; term: CompiledTerm };
const AC_NEXT: Map<string, number>[] = [new Map()];
const AC_FAIL: number[] = [0];
const AC_OUT: ConceptHit[][] = [[]];
const SPACE_PATTERN_TERMS: ConceptHit[] = [];
for (const group of COMPILED_CONCEPTS) {
  for (const term of group.terms) {
    if (term.pattern !== null && term.normalized.includes(' ')) {
      SPACE_PATTERN_TERMS.push({ groupId: group.id, term });
      continue;
    }
    let node = 0;
    for (let i = 0; i < term.normalized.length; i += 1) {
      const ch = term.normalized[i] as string;
      let next = AC_NEXT[node]?.get(ch);
      if (next === undefined) {
        next = AC_NEXT.length;
        AC_NEXT[node]?.set(ch, next);
        AC_NEXT.push(new Map());
        AC_FAIL.push(0);
        AC_OUT.push([]);
      }
      node = next;
    }
    AC_OUT[node]?.push({ groupId: group.id, term });
  }
}
{
  const queue: number[] = [];
  for (const child of AC_NEXT[0]?.values() ?? []) queue.push(child);
  for (let head = 0; head < queue.length; head += 1) {
    const node = queue[head] as number;
    // 输出合并：fail 链上的命中在建树时并入，扫描时无需逐级回溯。
    const failOut = AC_OUT[AC_FAIL[node] as number] ?? [];
    if (failOut.length > 0) AC_OUT[node]?.push(...failOut);
    for (const [ch, child] of AC_NEXT[node] ?? []) {
      let fail = AC_FAIL[node] as number;
      while (fail !== 0 && !(AC_NEXT[fail]?.has(ch) ?? false)) fail = AC_FAIL[fail] as number;
      AC_FAIL[child] = AC_NEXT[fail]?.get(ch) ?? 0;
      queue.push(child);
    }
  }
}

const CONCEPT_CACHE = new Map<string, Set<string>>();
export function conceptsOf(text: string): Set<string> {
  const cached = CONCEPT_CACHE.get(text);
  if (cached) return new Set(cached);
  const normalized = normalizeText(text);
  const out = new Set<string>();
  const patternChecked = new Set<CompiledTerm>();
  let node = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const ch = normalized[i] as string;
    while (node !== 0 && !(AC_NEXT[node]?.has(ch) ?? false)) node = AC_FAIL[node] as number;
    node = AC_NEXT[node]?.get(ch) ?? 0;
    for (const hit of AC_OUT[node] ?? []) {
      if (out.has(hit.groupId)) continue;
      if (hit.term.pattern === null) { out.add(hit.groupId); continue; }
      if (patternChecked.has(hit.term)) continue;
      patternChecked.add(hit.term);
      if (hit.term.pattern.test(normalized)) out.add(hit.groupId);
    }
  }
  for (const hit of SPACE_PATTERN_TERMS) {
    if (!out.has(hit.groupId) && hit.term.pattern?.test(normalized)) out.add(hit.groupId);
  }
  // S5-M3.1：否定偏好不计正偏好——「不喜欢」含「喜欢」子串，
  // 除非文本另有独立的正偏好表达，否则移除 like，避免极性翻转。
  if (out.has('dislike') && out.has('like')) {
    const stripped = normalized.replace(/不喜欢/g, '');
    const likeGroup = COMPILED_CONCEPTS.find((g) => g.id === 'like');
    if (likeGroup === undefined || !likeGroup.terms.some((term) => termPresent(stripped, term))) out.delete('like');
  }
  // 集合顺序恢复为 CONCEPT_GROUPS 原序（扩展词序等下游依赖插入序）。
  const ordered = new Set<string>();
  for (const group of COMPILED_CONCEPTS) if (out.has(group.id)) ordered.add(group.id);
  // FIFO 淘汰最旧 1/5（原 clear-all 在稳态工作集>5000 时全量失效抖动）；纯函数缓存，判定不变。
  if (CONCEPT_CACHE.size >= 5000) { let n = 1000; for (const k of CONCEPT_CACHE.keys()) { CONCEPT_CACHE.delete(k); if (--n <= 0) break; } }
  CONCEPT_CACHE.set(text, new Set(ordered));
  return ordered;
}

/** S02/S06：确定性查询扩展——概念组同义词（辅助检索键，非新事实）。 */
export function expandConceptTerms(text: string, maxTerms = 16): string[] {
  const concepts = conceptsOf(text);
  const out: string[] = [];
  const seen = new Set<string>();
  // RB3-01：属性槽概念优先展开。旧实现按概念表序截断，领域概念（项目/采用等）
  // 先占满上限时，偏好/属性谓词的同义表达（如 偏好→倾向）被截掉，
  // 写前发现与普通检索因此漏掉低词面相关的同槽旧事实。
  const ordered = [...concepts].sort((a, b) =>
    Number(CONCEPT_BY_ID.get(b)?.attribute === true) - Number(CONCEPT_BY_ID.get(a)?.attribute === true));
  for (const id of ordered) {
    for (const term of CONCEPT_BY_ID.get(id)?.terms ?? []) {
      const key = normalizeText(term);
      if (seen.has(key) || key.length < 2) continue;
      seen.add(key);
      out.push(term);
      if (out.length >= maxTerms) return out;
    }
  }
  return out;
}

/** 概念组是否为属性槽信号（型号/偏好取向等），供发现与裁决共用。 */
export function isAttributeConcept(id: string): boolean {
  return CONCEPT_BY_ID.get(id)?.attribute === true;
}

/**
 * RB3-01 普通检索用的受限扩展：只展开属性槽/取向谓词概念，
 * 领域概念不扩散，避免普通查找被同领域无关事实淹没；
 * 写前发现走 expandConceptTerms 全概念扩展（候选再经治理裁决过滤）。
 */
export function expandAttributeConceptTerms(text: string, maxTerms = 24): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of conceptsOf(text)) {
    if (!isAttributeConcept(id) && id !== 'like' && id !== 'dislike') continue;
    for (const term of CONCEPT_BY_ID.get(id)?.terms ?? []) {
      const key = normalizeText(term);
      if (seen.has(key) || key.length < 2) continue;
      seen.add(key);
      out.push(term);
      if (out.length >= maxTerms) return out;
    }
  }
  return out;
}

/* ------------------------------ 查询理解 ------------------------------ */
export type QueryUnderstanding = {
  concepts: string[];
  negated: boolean;
  exclusionTerms: string[];
  numbers: number[];
  currentIntent: boolean;
  pastIntent: boolean;
  multiFact: boolean;
};

const CN_DIGIT: Record<string, number> = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
export function parseChineseNumber(text: string): number | null {
  const t = text.trim();
  if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);
  const m = /^([零一二两三四五六七八九十百千万亿点]+)$/.exec(t);
  if (m === null) return null;
  let result = 0;
  let section = 0;
  let digit = 0;
  let seen = false;
  for (const ch of t) {
    if (ch in CN_DIGIT) { digit = CN_DIGIT[ch] as number; seen = true; continue; }
    const unit = ch === '十' ? 10 : ch === '百' ? 100 : ch === '千' ? 1000 : ch === '万' ? 10000 : ch === '亿' ? 100000000 : 0;
    if (unit === 0) return null;
    if (unit >= 10000) { section = (section + digit) * unit; result += section; section = 0; digit = 0; }
    else { section += (digit === 0 && unit === 10 ? 1 : digit) * unit; digit = 0; }
    seen = true;
  }
  return seen ? result + section + digit : null;
}

export function understandQuery(text: string): QueryUnderstanding {
  const normalized = normalizeText(text);
  const concepts = [...conceptsOf(text)];
  const negated = /(不是|并非|不要|排除|除了|not |no longer|never)/.test(normalized);
  const exclusionTerms: string[] = [];
  // 「不要使用表情符号」是偏好陈述本身，不是排除式查询：不要/不是仅在疑问/请求
  // 语境下构成排除；除了/排除始终构成排除（S5-M3.1 极性准入）。
  const interrogative = /(什么|哪|怎么|多少|吗|请|帮我|告诉|查询|\?|？)/.test(normalized);
  const excl = /(除了|排除|不要|不是)\s*([^\s，。；;、]{1,12})/g;
  let m: RegExpExecArray | null;
  while ((m = excl.exec(normalized)) !== null) {
    if ((m[1] === '不要' || m[1] === '不是') && !interrogative) continue;
    exclusionTerms.push(m[2] as string);
  }
  const numbers: number[] = [];
  for (const raw of normalized.match(/\d+(?:\.\d+)?/g) ?? []) numbers.push(Number(raw));
  for (const raw of normalized.match(/[零一二两三四五六七八九十百千万亿]{2,}/g) ?? []) {
    const n = parseChineseNumber(raw);
    if (n !== null) numbers.push(n);
  }
  return {
    concepts,
    negated,
    exclusionTerms,
    numbers,
    currentIntent: concepts.includes('current'),
    pastIntent: concepts.includes('past'),
    multiFact: /(又|同时|以及|并且|还有|和.*(什么|哪|怎么)|and what|also)/.test(normalized) && concepts.length >= 2,
  };
}

/* ------------------------------ 本地语义相似度 ------------------------------ */
const GRAM_CACHE = new Map<string, Map<string, number>>();
function charGrams(text: string): Map<string, number> {
  const cached = GRAM_CACHE.get(text);
  if (cached) return cached;
  const normalized = normalizeText(text).replace(/[\s\p{P}\p{S}]+/gu, '');
  const grams = new Map<string, number>();
  for (let n = 2; n <= 3; n += 1) {
    for (let i = 0; i + n <= normalized.length; i += 1) {
      const g = normalized.slice(i, i + n);
      grams.set(g, (grams.get(g) ?? 0) + 1);
    }
  }
  if (GRAM_CACHE.size >= 5000) { let n = 1000; for (const k of GRAM_CACHE.keys()) { GRAM_CACHE.delete(k); if (--n <= 0) break; } }
  GRAM_CACHE.set(text, grams);
  return grams;
}

const GRAM_NORM = new WeakMap<Map<string, number>, number>();
function gramNorm(grams: Map<string, number>): number {
  let norm = GRAM_NORM.get(grams);
  if (norm === undefined) {
    let sum = 0;
    for (const v of grams.values()) sum += v * v;
    norm = Math.sqrt(sum);
    GRAM_NORM.set(grams, norm);
  }
  return norm;
}

export function ngramCosine(a: string, b: string): number {
  const ga = charGrams(a);
  const gb = charGrams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let dot = 0;
  // 遍历较小一侧求点积，结果与原实现一致。
  const [small, big] = ga.size <= gb.size ? [ga, gb] : [gb, ga];
  for (const [g, v] of small) dot += v * (big.get(g) ?? 0);
  return dot / (gramNorm(ga) * gramNorm(gb));
}

const SPECIFIC_ATTRIBUTES = new Set(['identifier', 'secret', 'weight', 'salary', 'balance']);

export type SemanticSimilarity = {
  score: number;
  conceptScore: number;
  ngramScore: number;
  matchedConcepts: string[];
  missingConcepts: string[];
  attributeMismatch: boolean;
};

/**
 * 查询—文档语义信号：概念覆盖为主、n-gram 为辅；属性概念缺失时降权，
 * 避免「手机型号」被「手机壳颜色」这类同实体不同属性事实冒充。
 */
export type SemanticSimilarityOptions = {
  /** R02：概念词表分量开关（关 = 只用 n-gram）。 */
  conceptVocabulary?: boolean;
  /** R02：n-gram 分量开关（关 = 只用概念覆盖）。 */
  ngramPath?: boolean;
};

export function semanticSimilarity(query: string, document: string, opts: SemanticSimilarityOptions = {}): SemanticSimilarity {
  const useConcepts = opts.conceptVocabulary !== false;
  const useNgram = opts.ngramPath !== false;
  const qConcepts = useConcepts ? conceptsOf(query) : new Set<string>();
  const dConcepts = useConcepts ? conceptsOf(document) : new Set<string>();
  const matched = [...qConcepts].filter((c) => dConcepts.has(c));
  const missing = [...qConcepts].filter((c) => !dConcepts.has(c));
  const attributeMissing = missing.filter((c) => CONCEPT_BY_ID.get(c)?.attribute === true);
  // 通用属性（型号/名称）缺失不等于答非所问：事实正文常直接给出值而不写属性名。
  // 特定属性（号码/密码/体重等）缺失、或文档带的是另一属性时，才判属性不匹配。
  const specificAttributes = SPECIFIC_ATTRIBUTES;
  const docAttributes = [...dConcepts].filter((c) => CONCEPT_BY_ID.get(c)?.attribute === true);
  const attributeMismatch = matched.length > 0 && attributeMissing.some(
    (c) => specificAttributes.has(c) || docAttributes.some((d) => d !== c),
  );
  const weight = (id: string): number => (CONCEPT_BY_ID.get(id)?.attribute === true || id === 'current' || id === 'past' || id === 'future' ? 0.3 : 1);
  const totalWeight = [...qConcepts].reduce((sum, c) => sum + weight(c), 0);
  const matchedWeight = matched.reduce((sum, c) => sum + weight(c), 0);
  const rawConceptScore = totalWeight === 0 ? 0 : matchedWeight / totalWeight;
  // 多事实查询中单个事实只覆盖子集，不应被其他事实的概念稀释到准入线以下。
  const conceptScore = qConcepts.size >= 2 && matchedWeight > 0
    ? Math.min(1, Math.max(rawConceptScore, matchedWeight / Math.sqrt(totalWeight)))
    : rawConceptScore;
  // 仅弱概念（属性/时间）命中且查询还有未命中的强概念时，不构成相关性证据；
  // 但查询本身只问该属性（如「我的职位是什么」）时，属性命中即所问分面，
  // 不得再被弱概念上限误杀（S5-M3.1 属性级准入）。
  const onlyWeakConcepts = matched.length > 0 && matched.every((c) => weight(c) < 1)
    && missing.some((c) => weight(c) >= 1);
  const ngramScore = useNgram ? ngramCosine(query, document) : 0;
  let score = useConcepts && useNgram
    ? 0.65 * conceptScore + 0.35 * ngramScore
    : useConcepts ? conceptScore : ngramScore;
  if (attributeMismatch) score *= 0.55;
  if (onlyWeakConcepts) score = Math.min(score, 0.3);
  if (useConcepts && useNgram && qConcepts.size === 0) score = ngramScore;
  return { score, conceptScore, ngramScore, matchedConcepts: matched, missingConcepts: missing, attributeMismatch };
}

/** 事实对语义相似（归并候选发现用；不直接决定合并）。 */
export function factSimilarity(a: string, b: string): SemanticSimilarity {
  const ab = semanticSimilarity(a, b);
  const ba = semanticSimilarity(b, a);
  return {
    score: Math.max(ab.score, ba.score),
    conceptScore: Math.max(ab.conceptScore, ba.conceptScore),
    ngramScore: ab.ngramScore,
    matchedConcepts: [...new Set([...ab.matchedConcepts, ...ba.matchedConcepts])],
    missingConcepts: ab.missingConcepts,
    attributeMismatch: ab.attributeMismatch || ba.attributeMismatch,
  };
}

/* ------------------------------ 实体别名（D02） ------------------------------ */
export type AliasResolution = {
  canonical: string | null;
  certainty: 'confirmed' | 'candidate' | 'unknown';
  scopeHint: string | null;
  reason: string;
};

/**
 * 别名只在语境足够时确认身份；来源/语境未知时仅作候选发现。
 * 典型反例：普通 Go 语言与 DSH Go 不得因名称相同自动归并。
 */
export function resolveAlias(text: string, context = ''): AliasResolution {
  const t = normalizeText(`${text} ${context}`);
  const mentionsDsh = /(dsh\s*go|dshgo)/.test(t);
  const goLangContext = /(golang|go\s*语言|编程语言|goroutine|go\s*模块|go\.mod)/.test(t);
  const dshContext = /(插件|宿主|适配器|dsh|记忆|plugin|host|adapter)/.test(t);
  if (mentionsDsh) return { canonical: 'dsh-go', certainty: 'confirmed', scopeHint: 'project:dsh-go', reason: 'explicit-dsh-go' };
  if (/(^|[^a-z])go([^a-z]|$)/.test(t)) {
    if (goLangContext && !dshContext) return { canonical: 'go-language', certainty: 'confirmed', scopeHint: null, reason: 'go-language-context' };
    if (dshContext && !goLangContext) return { canonical: 'dsh-go', certainty: 'candidate', scopeHint: 'project:dsh-go', reason: 'go-with-dsh-context' };
    return { canonical: null, certainty: 'unknown', scopeHint: null, reason: 'go-ambiguous' };
  }
  if (/(umcm|记忆插件|长期记忆系统)/.test(t)) return { canonical: 'umcm', certainty: 'candidate', scopeHint: 'project:umcm', reason: 'umcm-alias' };
  return { canonical: null, certainty: 'unknown', scopeHint: null, reason: 'no-known-alias' };
}

/* ------------------------------ Embedding Provider 契约（S04） ------------------------------ */
export type EmbeddingProviderIdentity = {
  providerId: string;
  modelId: string;
  modelVersion: string;
  dimension: number;
  normalizationVersion: string;
  /** 远程 Provider 必须由用户主动配置；默认关闭。 */
  remote: boolean;
  userConfigured: boolean;
};

export type EmbeddingEmbedOptions = {
  timeoutMs: number;
  kind: 'query' | 'memory';
  /** 调用方取消信号；Provider 必须尽快中止在途请求并以 cancelled 类错误拒绝。 */
  signal?: AbortSignal;
};

export interface EmbeddingProvider {
  readonly identity: EmbeddingProviderIdentity;
  readonly maxBatch: number;
  embed(texts: string[], opts: EmbeddingEmbedOptions): Promise<number[][]>;
}

export type SemanticIndexState = {
  indexVersion: string;
  providerId: string;
  modelId: string;
  modelVersion: string;
  dimension: number;
  normalizationVersion: string;
  entries: number;
  status: 'ready' | 'building' | 'stale' | 'unavailable';
  note: string;
};

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += (a[i] as number) * (b[i] as number);
    na += (a[i] as number) ** 2;
    nb += (b[i] as number) ** 2;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * 可重建的派生向量索引（内存，S05；S5-M3.1 V02 改连续缓冲）：非事实权威；
 * 模型/版本不一致时标记 stale 并拒绝查询（调用方降级回 FTS 多路径），
 * 不得恢复已删除/抑制事实的资格——候选仍须经统一引擎的作用域/有效性/抑制过滤。
 *
 * 存储布局（V02）：全部向量存入单块 Float32Array 连续缓冲（slot × dimension），
 * 范数/版本/插入序为并行连续数组，memoryId ↔ slot 由 Map + 数组双向映射，
 * 删除槽位进空闲表复用。相比 Map<string, number[]>，每条目不再有独立数组对象
 * 与双精度元素开销；理论体积 = capacity×(dimension×4 + 24) + 身份映射。
 * Float32 存储使余弦分与双精度原值有 ~1e-7 量级舍入，近同分次序可能与
 * 双精度计算互换——这是派生候选信号的既有定位，不参与事实裁决。
 * 接口保持 Provider 契约不变，search 返回 {memoryId, revision, score}
 * 可直接接入统一候选引擎（准入仍由引擎治理层决定，本索引不接入生产召回决策）。
 */
/**
 * 版本级向量候选：memoryId+revision+内容指纹随命中全程传递，历史版本命中
 * 不得映射为当前版本（复验在 candidates 的 embedding 路径完成）。
 */
export type VectorCandidate = {
  memoryId: string;
  revision: number;
  score: number;
  contentFingerprint?: string | null;
};

export class InMemoryVectorIndex {
  private data: Float32Array;
  private norms: Float64Array;
  private revisions: Float64Array;
  private sequences: Float64Array;
  private ids: (string | null)[];
  private fingerprints: (string | null)[];
  private slotById = new Map<string, number>();
  private freeSlots: number[] = [];
  private highWater = 0;
  private nextSequence = 0;
  private count = 0;

  constructor(readonly identity: EmbeddingProviderIdentity) {
    this.data = new Float32Array(0);
    this.norms = new Float64Array(0);
    this.revisions = new Float64Array(0);
    this.sequences = new Float64Array(0);
    this.ids = [];
    this.fingerprints = [];
  }

  get capacity(): number { return this.ids.length; }
  get size(): number { return this.count; }

  /** 预留容量（批量构建前调用可避免几何扩容的容量余量与拷贝）。 */
  reserve(capacity: number): void {
    if (capacity <= this.capacity) return;
    this.grow(capacity);
  }

  private grow(capacity: number): void {
    const dim = this.identity.dimension;
    const data = new Float32Array(capacity * dim);
    data.set(this.data);
    const norms = new Float64Array(capacity);
    norms.set(this.norms);
    const revisions = new Float64Array(capacity);
    revisions.set(this.revisions);
    const sequences = new Float64Array(capacity);
    sequences.set(this.sequences);
    this.data = data;
    this.norms = norms;
    this.revisions = revisions;
    this.sequences = sequences;
    this.ids.length = capacity;
    this.fingerprints.length = capacity;
    for (let i = this.highWater; i < capacity; i += 1) {
      if (this.ids[i] === undefined) this.ids[i] = null;
      if (this.fingerprints[i] === undefined) this.fingerprints[i] = null;
    }
  }

  /** 收缩容量至当前条目数（重排槽位）；构建完成后调用可回收扩容余量。 */
  compact(): void {
    if (this.capacity === this.count) return;
    const dim = this.identity.dimension;
    const data = new Float32Array(this.count * dim);
    const norms = new Float64Array(this.count);
    const revisions = new Float64Array(this.count);
    const sequences = new Float64Array(this.count);
    const ids: (string | null)[] = new Array<string | null>(this.count).fill(null);
    const fingerprints: (string | null)[] = new Array<string | null>(this.count).fill(null);
    let slot = 0;
    for (let i = 0; i < this.highWater; i += 1) {
      const id = this.ids[i];
      if (id === null || id === undefined) continue;
      data.set(this.data.subarray(i * dim, (i + 1) * dim), slot * dim);
      norms[slot] = this.norms[i] as number;
      revisions[slot] = this.revisions[i] as number;
      sequences[slot] = this.sequences[i] as number;
      ids[slot] = id;
      fingerprints[slot] = this.fingerprints[i] ?? null;
      this.slotById.set(id, slot);
      slot += 1;
    }
    this.data = data;
    this.norms = norms;
    this.revisions = revisions;
    this.sequences = sequences;
    this.ids = ids;
    this.fingerprints = fingerprints;
    this.highWater = this.count;
    this.freeSlots = [];
  }

  state(): SemanticIndexState {
    return {
      indexVersion: SEMANTIC_INDEX_VERSION,
      providerId: this.identity.providerId,
      modelId: this.identity.modelId,
      modelVersion: this.identity.modelVersion,
      dimension: this.identity.dimension,
      normalizationVersion: this.identity.normalizationVersion,
      entries: this.count,
      status: 'ready',
      note: 'derived-index-not-authoritative',
    };
  }

  compatibleWith(identity: EmbeddingProviderIdentity): boolean {
    return identity.providerId === this.identity.providerId
      && identity.modelId === this.identity.modelId
      && identity.modelVersion === this.identity.modelVersion
      && identity.dimension === this.identity.dimension
      && identity.normalizationVersion === this.identity.normalizationVersion;
  }

  has(memoryId: string): boolean { return this.slotById.has(memoryId); }

  upsert(memoryId: string, revision: number, vector: readonly number[] | Float32Array, contentFingerprint?: string | null): void {
    const dim = this.identity.dimension;
    if (vector.length !== dim) throw new Error('semantic_dimension_mismatch');
    let slot = this.slotById.get(memoryId);
    if (slot === undefined) {
      const free = this.freeSlots.pop();
      if (free !== undefined) {
        slot = free;
      } else {
        if (this.highWater >= this.capacity) {
          this.grow(Math.max(16, Math.ceil(this.capacity * 1.5), this.highWater + 1));
        }
        slot = this.highWater;
        this.highWater += 1;
      }
      this.slotById.set(memoryId, slot);
      this.ids[slot] = memoryId;
      this.sequences[slot] = this.nextSequence;
      this.nextSequence += 1;
      this.count += 1;
    }
    const base = slot * dim;
    let normSq = 0;
    for (let i = 0; i < dim; i += 1) {
      const value = vector[i] as number;
      this.data[base + i] = value;
      const stored = this.data[base + i] as number;
      normSq += stored * stored;
    }
    this.norms[slot] = Math.sqrt(normSq);
    this.revisions[slot] = revision;
    this.fingerprints[slot] = contentFingerprint ?? null;
  }

  /** 已索引条目的版本身份（增量同步 diff 用）；不存在返回 undefined。 */
  entryMeta(memoryId: string): { revision: number; contentFingerprint: string | null } | undefined {
    const slot = this.slotById.get(memoryId);
    if (slot === undefined) return undefined;
    return { revision: this.revisions[slot] as number, contentFingerprint: this.fingerprints[slot] ?? null };
  }

  /** 全部条目身份（不含向量），供增量同步/删除对账。 */
  entryMetas(): { memoryId: string; revision: number; contentFingerprint: string | null }[] {
    const out: { memoryId: string; revision: number; contentFingerprint: string | null }[] = [];
    for (let slot = 0; slot < this.highWater; slot += 1) {
      const id = this.ids[slot];
      if (id === null || id === undefined) continue;
      out.push({ memoryId: id, revision: this.revisions[slot] as number, contentFingerprint: this.fingerprints[slot] ?? null });
    }
    return out;
  }

  /** 批量写入（统一候选引擎/重建路径用）：先预留容量再逐条写入。 */
  upsertMany(entries: Iterable<{ memoryId: string; revision: number; vector: readonly number[] | Float32Array; contentFingerprint?: string | null }>): number {
    const list = Array.isArray(entries) ? entries : [...entries];
    this.reserve(this.count + list.length);
    for (const e of list) this.upsert(e.memoryId, e.revision, e.vector, e.contentFingerprint);
    return this.count;
  }

  remove(memoryId: string): void {
    const slot = this.slotById.get(memoryId);
    if (slot === undefined) return;
    const dim = this.identity.dimension;
    // 派生索引删除即清零向量槽位，不保留已删除事实的向量残留。
    this.data.fill(0, slot * dim, (slot + 1) * dim);
    this.norms[slot] = 0;
    this.ids[slot] = null;
    this.fingerprints[slot] = null;
    this.slotById.delete(memoryId);
    this.freeSlots.push(slot);
    this.count -= 1;
  }

  entries(): { memoryId: string; revision: number; vector: number[]; contentFingerprint: string | null }[] {
    const dim = this.identity.dimension;
    const out: { memoryId: string; revision: number; vector: number[]; contentFingerprint: string | null; sequence: number }[] = [];
    for (let slot = 0; slot < this.highWater; slot += 1) {
      const id = this.ids[slot];
      if (id === null || id === undefined) continue;
      out.push({
        memoryId: id,
        revision: this.revisions[slot] as number,
        vector: Array.from(this.data.subarray(slot * dim, (slot + 1) * dim)),
        contentFingerprint: this.fingerprints[slot] ?? null,
        sequence: this.sequences[slot] as number,
      });
    }
    // 与旧 Map 实现一致：按首次插入序返回（更新不改变次序，删除后重插排到末尾）。
    out.sort((a, b) => a.sequence - b.sequence);
    return out.map(({ memoryId, revision, vector, contentFingerprint }) => ({ memoryId, revision, vector, contentFingerprint }));
  }

  clear(): void {
    this.data = new Float32Array(0);
    this.norms = new Float64Array(0);
    this.revisions = new Float64Array(0);
    this.sequences = new Float64Array(0);
    this.ids = [];
    this.fingerprints = [];
    this.slotById.clear();
    this.freeSlots = [];
    this.highWater = 0;
    this.nextSequence = 0;
    this.count = 0;
  }

  /** 增量/全量重建：重复执行幂等；中断后可从权威数据重新构建。 */
  rebuild(entries: Iterable<{ memoryId: string; revision: number; vector: readonly number[] | Float32Array; contentFingerprint?: string | null }>): number {
    this.clear();
    return this.upsertMany(entries);
  }

  search(
    queryVector: readonly number[] | Float32Array,
    limit: number,
    minScore = 0.2,
  ): VectorCandidate[] {
    const dim = this.identity.dimension;
    if (queryVector.length !== dim || limit <= 0 || this.count === 0) return [];
    let queryNormSq = 0;
    for (let i = 0; i < dim; i += 1) {
      const value = queryVector[i] as number;
      queryNormSq += value * value;
    }
    const queryNorm = Math.sqrt(queryNormSq);
    // 有界最小堆保留 top-limit：堆顶为当前最差者（分低者差，同分 id 大者差），
    // 与旧实现全量排序后截断的次序（score 降序、memoryId 升序）完全一致。
    const heap: VectorCandidate[] = [];
    const worse = (a: VectorCandidate, b: VectorCandidate): boolean =>
      a.score !== b.score ? a.score < b.score : a.memoryId > b.memoryId;
    const heapPush = (item: VectorCandidate): void => {
      heap.push(item);
      let i = heap.length - 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (!worse(heap[i] as VectorCandidate, heap[parent] as VectorCandidate)) break;
        [heap[i], heap[parent]] = [heap[parent] as VectorCandidate, heap[i] as VectorCandidate];
        i = parent;
      }
    };
    const heapReplaceTop = (item: VectorCandidate): void => {
      heap[0] = item;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        const right = left + 1;
        let worst = i;
        if (left < heap.length && worse(heap[left] as VectorCandidate, heap[worst] as VectorCandidate)) worst = left;
        if (right < heap.length && worse(heap[right] as VectorCandidate, heap[worst] as VectorCandidate)) worst = right;
        if (worst === i) break;
        [heap[i], heap[worst]] = [heap[worst] as VectorCandidate, heap[i] as VectorCandidate];
        i = worst;
      }
    };
    for (let slot = 0; slot < this.highWater; slot += 1) {
      const id = this.ids[slot];
      if (id === null || id === undefined) continue;
      const norm = this.norms[slot] as number;
      let score = 0;
      if (queryNorm > 0 && norm > 0) {
        const base = slot * dim;
        let dot = 0;
        for (let i = 0; i < dim; i += 1) {
          dot += (queryVector[i] as number) * (this.data[base + i] as number);
        }
        score = dot / (queryNorm * norm);
      }
      if (!(score >= minScore)) continue;
      const candidate: VectorCandidate = {
        memoryId: id,
        revision: this.revisions[slot] as number,
        score,
        contentFingerprint: this.fingerprints[slot] ?? null,
      };
      if (heap.length < limit) heapPush(candidate);
      else if (worse(heap[0] as VectorCandidate, candidate)) heapReplaceTop(candidate);
    }
    heap.sort((a, b) => b.score - a.score || a.memoryId.localeCompare(b.memoryId));
    return heap;
  }

  /** 存储统计：连续缓冲实际字节 + 身份映射估算，供规模实验报告。 */
  stats(): {
    size: number; capacity: number; dimension: number;
    bufferBytes: number; theoreticalBytes: number; estimatedBytes: number;
  } {
    const dim = this.identity.dimension;
    const bufferBytes = this.data.byteLength + this.norms.byteLength
      + this.revisions.byteLength + this.sequences.byteLength;
    const theoreticalBytes = this.count * (dim * 4 + 24);
    let idBytes = 0;
    for (const id of this.slotById.keys()) idBytes += id.length * 2 + 72;
    for (const fp of this.fingerprints) if (fp !== null && fp !== undefined) idBytes += fp.length * 2 + 24;
    return {
      size: this.count,
      capacity: this.capacity,
      dimension: dim,
      bufferBytes,
      theoreticalBytes,
      estimatedBytes: bufferBytes + idBytes + this.freeSlots.length * 8,
    };
  }

  /**
   * 派生索引持久化用：按插入序导出条目身份 + 单块连续 Float32 向量缓冲
   * （条目 i 的向量位于 [i*dim,(i+1)*dim)）。返回副本，调用方修改不影响索引。
   */
  exportBuffers(): {
    entries: { memoryId: string; revision: number; contentFingerprint: string | null }[];
    vectors: Float32Array;
  } {
    const dim = this.identity.dimension;
    const slots: number[] = [];
    for (let slot = 0; slot < this.highWater; slot += 1) {
      const id = this.ids[slot];
      if (id !== null && id !== undefined) slots.push(slot);
    }
    slots.sort((a, b) => (this.sequences[a] as number) - (this.sequences[b] as number));
    const vectors = new Float32Array(slots.length * dim);
    const entries = slots.map((slot, i) => {
      vectors.set(this.data.subarray(slot * dim, (slot + 1) * dim), i * dim);
      return {
        memoryId: this.ids[slot] as string,
        revision: this.revisions[slot] as number,
        contentFingerprint: this.fingerprints[slot] ?? null,
      };
    });
    return { entries, vectors };
  }

  /** 索引体积估算（连续缓冲 + 身份映射），供规模实验报告。 */
  estimatedBytes(): number {
    return this.stats().estimatedBytes;
  }
}

/** 固定测试向量 Provider：仅验契约与工程性能，不证明真实语义质量。 */
export class FixedVectorProvider implements EmbeddingProvider {
  readonly maxBatch = 64;
  constructor(readonly identity: EmbeddingProviderIdentity) {}
  async embed(texts: string[], _opts?: { timeoutMs: number; kind: 'query' | 'memory' }): Promise<number[][]> {
    return texts.map((text) => {
      const v = new Array<number>(this.identity.dimension).fill(0);
      const concepts = [...conceptsOf(text)];
      for (const c of concepts) {
        let h = 0;
        for (const ch of c) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        v[h % this.identity.dimension] = (v[h % this.identity.dimension] as number) + 1;
      }
      const grams = charGrams(text);
      for (const [g, n] of grams) {
        let h = 0;
        for (const ch of g) h = (h * 33 + ch.charCodeAt(0)) >>> 0;
        v[h % this.identity.dimension] = (v[h % this.identity.dimension] as number) + n * 0.1;
      }
      const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
      return v.map((x) => x / norm);
    });
  }
}
