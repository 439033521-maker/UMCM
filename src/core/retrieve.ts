import { createHash, randomUUID } from 'node:crypto';
import { DbAdapter } from './db';
import { Store } from './store';
import { memorySuppressionReason, isSuppressedPrepared, prepareControls, buildMemorySuppressionIndex, currentControlGeneration } from './controls';
import { verifyGrant, grantScopeOf, grantTargetConflict, memoryWithinGrantScope, type GrantScope } from './grants';
import { buildRecallExpression, findVerified, recallFragments, normalizeText, tokenize, type RecallFragment } from './tokenize';
import { memoryView, type MemoryRow, type MemoryView } from './memory';
import { REVOKED_MARK } from './revoke';
import { conversationScopeId } from './identity';
import { memoryEligible } from './validity';
import { observationCurrentEligible, identityByMemory, dependenciesOf, revalidateObservationCache, primeObservationCandidates, relatedMaintenanceForHits, type RelatedMaintenanceOptions } from './observation';
import type { CallerScopeContext } from './scope-access';
import type { RelatedMaintenance } from '../contracts/context';
import { retrieveCandidates, type CandidateExplain, type CandidateResult } from './candidates';
import { CONCEPT_GROUPS, conceptsOf, expandAttributeConceptTerms, expandConceptTerms, semanticSimilarity } from './semantic';
import { isMultiClauseQuery, querySlots, resolveRetrievalConfig, type RetrievalConfig } from './retrieval';
import { isSuppressed } from './controls';
import { invalid, UmcmError } from '../contracts/errors';
import type { MemorySearchRequest } from '../contracts/memory';

/* ------------------------------ /v1/memory/search ------------------------------ */

/**
 * HF02：score 为重排相关性分（越大越相关），不再是裸 bm25（越小越好）。
 * 客户端只应透传 nextCursor、不应按 score 方向自行排序（Adapter 实查
 * 仅透传 cursor/result，不按 score 重排）。
 * HF2-02：rank 模式首次查询确定候选全集并以同一评分算全局全序
 * （分降序、memoryId 升序），轻量视图（id/revision/score）有界缓存，
 * 后续页只切同一视图，不随页号/limit/候选池大小重定义排名——旧实现
 * 分通道限额取池、池随 offset 扩大，新入池高分被 score/id keyset
 * 游标过滤而静默遗漏（721 条只遍历 509、3001 条只遍历 2051）。
 * 旧版 cursor（v2 及更早）与新视图不兼容，明确报错要求重新查询。
 */
export type MemorySearchItem = MemoryView & { score: number };

export type MemorySearchResult = {
  items: MemorySearchItem[]; nextCursor?: string;
  /** HF9-03 相关治理元数据（可选追加字段；无相关事项/开关关闭时缺省，旧输出不变）。 */
  relatedMaintenance?: RelatedMaintenance;
};

type SearchCursor = {
  v: 3;
  mode: 'rank' | 'direct';
  /** rank 模式：上一页末项重排分；direct 模式恒 0（按 id 续扫）。 */
  score: number;
  id: string;
  /** 已返回条数：rank 模式为视图内切分位置，direct 模式仅计数。 */
  offset: number;
  /** 查询指纹：换 query/topicHints/范围/调用身份复用 cursor 必须拒绝。 */
  fp: string;
  /** 数据代次：代次变化（写入/修订/遗忘/撤销/恢复）后必须重新查询。 */
  gen: string;
  /** rank 模式的短期视图 id；direct 模式为空串。 */
  view: string;
};

function encodeCursor(cursor: SearchCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeCursor(cursor: string): SearchCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw invalid('cursor 无法解析，请重新查询');
  }
  if (typeof parsed !== 'object' || parsed === null) throw invalid('cursor 无法解析，请重新查询');
  const o = parsed as Record<string, unknown>;
  if (o.v !== 3) {
    throw invalid('cursor 版本已过期（检索排序规则已更新），请重新查询');
  }
  if ((o.mode !== 'rank' && o.mode !== 'direct')
    || typeof o.score !== 'number' || !Number.isFinite(o.score)
    || typeof o.id !== 'string' || o.id.length === 0
    || typeof o.offset !== 'number' || !Number.isInteger(o.offset) || o.offset < 0
    || typeof o.fp !== 'string' || o.fp.length === 0
    || typeof o.gen !== 'string' || o.gen.length === 0
    || typeof o.view !== 'string'
    || (o.mode === 'rank' && o.view.length === 0)) {
    throw invalid('cursor 结构非法，请重新查询');
  }
  return {
    v: 3, mode: o.mode, score: o.score, id: o.id, offset: o.offset,
    fp: o.fp, gen: o.gen, view: o.view,
  };
}

function searchFingerprint(
  req: MemorySearchRequest,
  management: boolean,
  callerSourceId: string | null,
  explicitAuthorized: boolean,
  grantScope: GrantScope | null,
): string {
  return createHash('sha256').update(JSON.stringify([
    req.query, req.topicHints ?? [], req.projectId ?? null, req.conversation ?? null,
    req.status ?? null, req.includeNonAutoRecall, req.explicitUserHistoryRequest,
    req.explicitGrantId ?? null, management, callerSourceId,
    explicitAuthorized, grantScope,
  ])).digest('hex').slice(0, 16);
}

/**
 * HF2-02 数据代次：恢复代次 + 记忆修订代次（记忆/控制/任务/项目变更
 * 均 bump，见 Store.bumpMemoryRevision 调用方）+ 控制代次 + SQLite
 * data_version（其他连接写入）。任一变化都使旧视图/cursor 失效并明确
 * 要求重新查询，绝不跨数据版本拼接分页。绕过 Core 写路径的直接改库
 * 由每页 slice 的 revision/资格复核兜底（见 serveSearchViewPage）。
 */
function searchDataGeneration(db: DbAdapter, store: Store): string {
  const dv = db.get<{ data_version: number }>('PRAGMA data_version')?.data_version ?? 0;
  return createHash('sha256').update(JSON.stringify([
    store.restoreEpoch(), store.memoryRevision(), currentControlGeneration(db, store), dv,
  ])).digest('hex').slice(0, 16);
}

/* HF2-02 短期稳定查询视图：只存 id/revision/score 与查询身份/代次，
 * 不存正文/证据明文；按 DbAdapter 隔离（服务重启即失效、明确重查），
 * 有界数量/容量/TTL，LRU 淘汰与过期回收，被淘汰 cursor 明确重查。 */
type SearchViewEntry = { id: string; revision: number; score: number };
type SearchView = {
  id: string;
  fp: string;
  gen: string;
  entries: SearchViewEntry[];
  createdMs: number;
  lastAccessMs: number;
  /** min(TTL, 候选最近 valid_from/valid_to 边界)：跨界后视图失效重查/重建。 */
  expiresMs: number;
  candidatesScanned: number;
};
const SEARCH_VIEW_TTL_MS = 5 * 60_000;
const SEARCH_VIEW_MAX_VIEWS = 8;
const SEARCH_VIEW_MAX_ENTRIES = 200_000;
const SEARCH_VIEW_MAX_TOTAL_ENTRIES = 400_000;
const SEARCH_SCAN_MAX_CANDIDATES = 1_000_000;
const searchViewCaches = new WeakMap<DbAdapter, Map<string, SearchView>>();

/** HF2-02 可观测性：最近一次 rank 查询的扫描/视图/缓存命中诊断。 */
export type MemorySearchDiagnostics = {
  mode: 'rank' | 'direct';
  candidatesScanned: number;
  eligibleEntries: number;
  viewCacheHit: boolean;
  viewsCached: number;
  cachedEntries: number;
  viewsEvicted: number;
  viewsExpired: number;
};
export const memorySearchDiagnostics: { last: MemorySearchDiagnostics | null } = { last: null };
let searchViewsEvictedTotal = 0;
let searchViewsExpiredTotal = 0;

function searchViewCache(db: DbAdapter): Map<string, SearchView> {
  let cache = searchViewCaches.get(db);
  if (cache === undefined) {
    cache = new Map();
    searchViewCaches.set(db, cache);
  }
  return cache;
}

function pruneSearchViews(cache: Map<string, SearchView>, now: number): void {
  for (const [id, view] of cache) {
    if (now >= view.expiresMs) {
      cache.delete(id);
      searchViewsExpiredTotal += 1;
    }
  }
}

function storeSearchView(db: DbAdapter, view: SearchView, now: number): void {
  const cache = searchViewCache(db);
  pruneSearchViews(cache, now);
  // 同一查询身份+代次只保留最新视图，旧视图 cursor 随之明确失效。
  for (const [id, old] of cache) {
    if (old.fp === view.fp && old.gen === view.gen) cache.delete(id);
  }
  cache.set(view.id, view);
  const totalEntries = (): number =>
    [...cache.values()].reduce((sum, v) => sum + v.entries.length, 0);
  while (cache.size > SEARCH_VIEW_MAX_VIEWS
    || totalEntries() > SEARCH_VIEW_MAX_TOTAL_ENTRIES) {
    const oldest = [...cache.values()]
      .filter((v) => v.id !== view.id)
      .sort((a, b) => a.lastAccessMs - b.lastAccessMs)[0];
    if (oldest === undefined) break;
    cache.delete(oldest.id);
    searchViewsEvictedTotal += 1;
  }
}

function recordSearchDiagnostics(
  db: DbAdapter,
  mode: 'rank' | 'direct',
  candidatesScanned: number,
  eligibleEntries: number,
  viewCacheHit: boolean,
): void {
  const cache = searchViewCaches.get(db);
  memorySearchDiagnostics.last = {
    mode,
    candidatesScanned,
    eligibleEntries,
    viewCacheHit,
    viewsCached: cache?.size ?? 0,
    cachedEntries: cache === undefined
      ? 0
      : [...cache.values()].reduce((sum, v) => sum + v.entries.length, 0),
    viewsEvicted: searchViewsEvictedTotal,
    viewsExpired: searchViewsExpiredTotal,
  };
}

/**
 * H01/G12：检索侧统一抑制判断。
 * 所有入口（普通检索、自动召回、提取基线、恢复后复查）必须使用 controls.memorySuppressionReason，
 * 不再保留任何 blocked-only 的旧判断。
 */
export function recallSuppressed(db: DbAdapter, store: Store, row: MemoryRow): boolean {
  return memorySuppressionReason(db, store, {
    scope: row.scope,
    scope_id: row.scope_id,
    subject_key: row.subject_key,
    text: row.text,
    control_generation: (row as MemoryRow & { control_generation?: number }).control_generation,
  }) !== null;
}

/**
 * RC-G02-09：召回/检索路径的批量抑制判定器。
 *
 * 一次构建索引后逐候选纯内存判定，候选数不再放大控制查询次数
 * （40 个候选由 40 次控制查询降为常数次），判定语义与 recallSuppressed 完全一致。
 */
export function recallSuppressionChecker(db: DbAdapter, store: Store): (row: MemoryRow) => boolean {
  const index = buildMemorySuppressionIndex(db, store);
  return (row: MemoryRow): boolean =>
    index.suppressed({
      scope: row.scope,
      scope_id: row.scope_id,
      subject_key: row.subject_key,
      text: row.text,
      control_generation: (row as MemoryRow & { control_generation?: number }).control_generation,
    });
}

/* ---------------- HF02 普通检索相关性排序 ----------------
 * 旧实现把 query + topicHints + 属性概念扩展片段全部 OR 成一个 FTS
 * 表达式、主要按 bm25 排序：泛取向词（偏好/喜欢/希望…）在同一条干扰
 * 事实里叠加命中时，bm25 多词求和把仅靠扩展同义词（倾向）命中的低
 * 词面相关旧事实挤出 top10（361 条夹具 rank=61）。
 * 新排序对候选全集按片段来源打分（HF2-02：全集一次定序，见上）：
 * - 来源分级：原 query 直接片段 > topicHints 线索 > 属性/概念扩展片段；
 * - 低信息量取向谓词（preference-stance/like/dislike 概念词及其双字
 *   片段）只作候选入口：同概念多表达饱和计分（取 max、不叠加），
 *   直接命中与扩展同义词命中等值，不再靠泛词数量取胜；
 * - 具体主题/属性片段递减叠加（1, 1/2, 1/4…），subject/keywords
 *   命中与证据等级小额加分，bm25 只作饱和化次序信号；
 * - 多通道候选：direct / hint-only / expansion-only 三路各自扫描
 *   全集（FTS NOT 保证后两路不被直接命中洪流占满），hint-only 与
 *   expansion-only 通道按 RRF 式衰减给多样性信用，使低词面相关
 *   候选不被大量泛词命中挤掉；强直接命中（多具体片段/精确短语）
 *   的分面分仍高于多样性信用，直接精准查询不下降。
 * 排序只决定次序：作用域/有效性/抑制/撤销/授权资格过滤不变。
 */
type FragmentSource = 'direct' | 'hint' | 'expansion' | 'hintExpansion';
type SourcedFragment = RecallFragment & { source: FragmentSource; generic: boolean; norm: string };

const STANCE_TERMS: string[] = CONCEPT_GROUPS
  .filter((g) => g.id === 'preference-stance' || g.id === 'like' || g.id === 'dislike')
  .flatMap((g) => g.terms.map((t) => normalizeText(t)));

/** 片段是否为低信息量取向谓词（取向概念词本身或其双字子片段/包含它的片段）。 */
function isGenericFragment(token: string): boolean {
  const norm = normalizeText(token);
  return STANCE_TERMS.some((term) => term === norm
    || (norm.length >= 2 && term.includes(norm))
    || (term.length >= 2 && norm.includes(term)));
}

function sourcedFragments(req: MemorySearchRequest): SourcedFragment[] {
  const byToken = new Map<string, SourcedFragment>();
  const add = (list: RecallFragment[], source: FragmentSource): void => {
    for (const f of list) {
      if (byToken.has(f.token)) continue;
      byToken.set(f.token, { ...f, source, generic: isGenericFragment(f.token), norm: normalizeText(f.token) });
    }
  };
  add(recallFragments(req.query), 'direct');
  for (const hint of req.topicHints ?? []) add(recallFragments(hint, 8), 'hint');
  for (const term of expandAttributeConceptTerms(req.query, 24)) add(recallFragments(term, 2), 'expansion');
  const hintText = (req.topicHints ?? []).join(' ');
  if (hintText.length > 0) {
    for (const term of expandConceptTerms(hintText, 24)) add(recallFragments(term, 2), 'hintExpansion');
  }
  return [...byToken.values()];
}

type RowMatch = { fragment: SourcedFragment; inSubject: boolean };

/**
 * 与 verifyExact 等价的快速子串核对：技术词对齐只在片段或正文含技术词
 * 模式字符时才可能改变结果，其余情形精确子串即等价（候选池逐行热路径）。
 */
function verifiedIncludes(haystackNorm: string, fragmentNorm: string): boolean {
  if (/[+#.]/.test(fragmentNorm) || /[+#]/.test(haystackNorm)
    || haystackNorm.includes('node.js') || haystackNorm.includes('.net')) {
    return findVerified(haystackNorm, fragmentNorm) >= 0;
  }
  return haystackNorm.includes(fragmentNorm);
}

function matchFragments(row: MemoryRow, fragments: SourcedFragment[]): RowMatch[] {
  const keywords = JSON.parse(row.keywords_json) as string[];
  const subjectNorms = [row.subject_key, ...keywords].map((h) => normalizeText(h));
  const textNorm = normalizeText(row.text);
  const out: RowMatch[] = [];
  for (const fragment of fragments) {
    const inSubject = subjectNorms.some((h) => verifiedIncludes(h, fragment.norm));
    if (inSubject || verifiedIncludes(textNorm, fragment.norm)) out.push({ fragment, inSubject });
  }
  return out;
}

function fragmentHit(row: MemoryRow, fragments: SourcedFragment[]): boolean {
  return matchFragments(row, fragments).length > 0;
}

const GENERIC_BASE: Record<FragmentSource, number> = {
  direct: 0.6, hint: 0.5, expansion: 0.55, hintExpansion: 0.5,
};
const SPECIFIC_BASE: Record<FragmentSource, number> = {
  direct: 1.4, hint: 0.9, expansion: 0.7, hintExpansion: 0.85,
};

function lengthFactor(f: RecallFragment): number {
  if (f.kind === 'tech') return 1.3;
  if (f.kind === 'word') return Math.min(1.4, 0.8 + 0.1 * f.token.length);
  if (f.kind === 'char') return 0.7;
  return 1;
}

/**
 * 重排分基础部分（越大越相关）：来源饱和打分 + 主题/证据线索，
 * 纯函数于（行, 查询片段），分批扫描时逐行计算、不保留正文。
 * 通道多样性信用与 bm25 饱和项在通道全集名次确定后叠加
 * （rankScoreTotal），三部分相加与旧 rankScore 数值一致。
 */
function rankScoreBase(
  row: MemoryRow,
  matches: RowMatch[],
  phraseNorm: string,
): number {
  let score = 0;
  // 具体片段：按来源分组递减叠加，单来源饱和，避免同主题多片段无限放大。
  for (const source of ['direct', 'hint', 'hintExpansion', 'expansion'] as const) {
    const weights = matches
      .filter((m) => m.fragment.source === source && !m.fragment.generic)
      .map((m) => SPECIFIC_BASE[source] * lengthFactor(m.fragment))
      .sort((a, b) => b - a);
    weights.forEach((w, i) => { score += w * (0.5 ** i); });
  }
  // 取向谓词：同概念饱和取 max，直接/扩展表达等值，泛词数量不叠加。
  let generic = 0;
  for (const m of matches) {
    if (m.fragment.generic) generic = Math.max(generic, GENERIC_BASE[m.fragment.source]);
  }
  score += generic;
  // 主题关联：具体片段命中 subject/keywords 优先于仅正文泛词命中。
  if (matches.some((m) => m.inSubject && !m.fragment.generic)) score += 0.25;
  else if (matches.some((m) => m.inSubject)) score += 0.1;
  // 精确短语：整查询子串命中是强直接证据。
  if (phraseNorm.length >= 4 && verifiedIncludes(normalizeText(row.text), phraseNorm)) score += 0.8;
  // 证据关联小额加分，不改变资格。
  score += row.evidence === 'explicit' ? 0.05 : row.evidence === 'supported' ? 0.03 : 0;
  return score;
}

/**
 * 全局重排分 = 基础分 + 通道多样性信用 + bm25 饱和项。
 * channelRank 为该行在所属通道候选全集内按 (bm25 升序, id 升序) 的
 * 名次（1 起），在首次查询确定全集时一次算定；direct 通道无信用。
 * 多样性信用（RRF 式衰减）使低词面相关候选进入前列，名次越后衰减
 * 越快，不成批挤占直接命中；bm25 只作饱和化次序信号，多泛词叠加的
 * 裸分优势被压缩为小额分量，不作单一相关性权威。
 */
function rankScoreTotal(
  base: number,
  channel: 'direct' | 'hint' | 'expansion',
  channelRank: number,
  bm25: number,
): number {
  let score = base;
  if (channel === 'hint') score += 3 / (2 + channelRank);
  else if (channel === 'expansion') score += 5 / (2 + channelRank);
  score += 0.3 / (1 + Math.exp(bm25 / 2));
  return score;
}

/**
 * §10.1 memory/search：默认 active + auto_recall=1 并排除已忘/被控制阻止条目；
 * 管理权限或明确用户查阅可查非自动召回条目，review/expired 仅管理查询。
 */
export function memorySearch(
  db: DbAdapter,
  req: MemorySearchRequest,
  opts: {
    management: boolean;
    nowMs?: number;
    /** G12：统一控制判断必须提供 store；缺失即视为编程错误，不允许退回旧逻辑。 */
    store: Store;
    /** G14：主动查阅授权凭证与调用者身份（均来自服务端绑定/请求引用，不构成身份声明）。 */
    explicitGrantId?: string;
    callerSourceId?: string | null;
    /**
     * HF10-02 治理提示的当前调用者上下文（服务端核验后构造；与普通
     * 搜索筛选 projectId/conversation 隔离，不改变旧检索范围/游标指纹）。
     * 缺失时仅以 callerSourceId 作无会话来源，非 global fail closed。
     */
    callerContext?: CallerScopeContext;
    /** HF9-03：调用方按 observation+协作开关显式启用；缺省不输出治理元数据。 */
    relatedMaintenance?: RelatedMaintenanceOptions;
  },
): MemorySearchResult {
  revalidateObservationCache(db);
  const now = opts.nowMs ?? Date.now();
  // RC-G02-09：整次检索只构建一次抑制索引，分批扫描时逐候选纯内存判定。
  const suppressed = recallSuppressionChecker(db, opts.store);
  // RB3-01 与写前发现共用语义基础设施：普通检索不再纯词面。
  // HF02：片段保留来源（direct/hint/expansion/hintExpansion）与泛词
  // 标记，供多通道候选全集与饱和打分使用；扩展只发现候选，作用域/
  // 有效性/抑制/授权治理不变，limit 有界、默认返回不扩大。
  const fragments = sourcedFragments(req);
  if (fragments.length === 0) throw invalid('query 不含可检索内容');

  const filters: string[] = [];
  const filterParams: (string | number)[] = [];
  if (req.status !== undefined) {
    if (!opts.management && req.status !== 'active') {
      throw invalid('review/expired 等非 active 状态仅管理查询可用');
    }
    filters.push('m.status=?');
    filterParams.push(req.status);
  } else {
    filters.push("m.status='active'");
  }
  // G14：客户端布尔值只表达查阅意图，不构成权限。
  // 主动查阅（非自动召回 / 有效期外）只有所有者管理查询，或经 Core 核验的授权凭证才能开启。
  let explicitAuthorized = false;
  let grantScope: GrantScope | null = null;
  // S5 收口：非 owner 调用方只要带了 explicitGrantId，就必须核验并应用凭证的目标范围；
  // 一次凭证校验成功不等于整个查询范围均已获准。
  if (!opts.management && req.explicitGrantId !== undefined) {
    const check = verifyGrant(db, opts.store, {
      grantId: req.explicitGrantId,
      callerPrincipal: 'adapter',
      callerSourceId: opts.callerSourceId ?? null,
      operation: 'memory_explicit',
      nowMs: now,
    });
    if (check.ok) {
      const scope = grantScopeOf(check.grant);
      // 查询参数与凭证约束冲突：明确拒绝，不得静默收敛或静默放大。
      const conflict = grantTargetConflict(scope, {
        ...(req.conversation !== undefined
          ? { sourceId: req.conversation.sourceId, conversationId: req.conversation.conversationId }
          : {}),
      });
      if (conflict !== null) throw new UmcmError('UNAUTHORIZED', conflict);
      if (scope.conversationId !== null && req.projectId !== undefined) {
        throw new UmcmError('UNAUTHORIZED', '凭证限定会话时不得按项目范围查询');
      }
      grantScope = scope;
      explicitAuthorized = req.explicitUserHistoryRequest === true;
    }
  }
  const allowNonAuto = opts.management || explicitAuthorized;
  if (req.includeNonAutoRecall && !allowNonAuto) {
    throw invalid('includeNonAutoRecall 需要明确用户查阅或管理权限');
  }
  // A15：显式指定非 active 状态的管理查询属于审核动作，auto_recall 过滤不再适用（条目自带的
  // autoRecall 字段仍会如实返回，调用方可见）。
  const needDirectScan = (req.status !== undefined && req.status !== 'active') || (allowNonAuto && req.includeNonAutoRecall === true);
  if (!(allowNonAuto && req.includeNonAutoRecall) && !(opts.management && needDirectScan)) {
    filters.push('m.auto_recall=1');
  }
  if (req.projectId !== undefined) {
    filters.push("(m.scope='project' AND m.scope_id=?)");
    filterParams.push(req.projectId);
  }
  if (req.conversation !== undefined) {
    filters.push("(m.scope='conversation' AND m.scope_id=?)");
    filterParams.push(conversationScopeId(req.conversation.sourceId, req.conversation.conversationId));
  }
  // A15/A17：非 active 状态查询走受控直接扫描（memory_fts 只索引 active 条目，
  // 用 FTS JOIN 会让 review/expired 永远查不到）；显式查阅这些状态时也不再被有效期上界挡住。
  if (!needDirectScan) {
    filters.push('(m.valid_to_ms IS NULL OR m.valid_to_ms>?)');
    filterParams.push(now);
  }

  const start = req.cursor === undefined ? null : decodeCursor(req.cursor);
  const fp = searchFingerprint(
    req, opts.management, opts.callerSourceId ?? null, explicitAuthorized, grantScope,
  );
  const gen = searchDataGeneration(db, opts.store);
  if (start !== null && (start.fp !== fp || start.mode !== (needDirectScan ? 'direct' : 'rank'))) {
    throw invalid('cursor 与当前查询不匹配，请重新查询');
  }
  if (start !== null && start.gen !== gen) {
    throw invalid('cursor 对应的数据已变化（写入/修订/遗忘/撤销或恢复），请重新查询');
  }
  const eligibilityMode = opts.management ? 'owner_audit' : explicitAuthorized ? 'explicit_original' : 'model_query';
  const eligible = (row: MemoryRow): boolean =>
    (grantScope === null || memoryWithinGrantScope(db, row, grantScope))
    && memoryEligible(row, eligibilityMode, now)
    && (opts.management || observationCurrentEligible(db, opts.store, row, now))
    && !suppressed(row);
  // HF9-03：治理元数据只从本页实际合格命中生成；管理审计/显式原件路径
  // 不冒充普通相关检索（management 时不输出），分页每页按本页命中重算。
  // HF10-02：owner_audit 与 grant 原件授权不复用为普通治理授权——
  // management/grant 约束查询不附加治理 meta，普通结果不变；caller
  // 上下文只决定治理提示授权，不进入搜索筛选与 cursor 指纹。
  const withRelated = (result: MemorySearchResult): MemorySearchResult => {
    if (opts.management || grantScope !== null || explicitAuthorized
      || opts.relatedMaintenance?.enabled !== true) return result;
    const related = relatedMaintenanceForHits(db, opts.store,
      result.items.map((i) => ({ memoryId: i.memoryId, revision: i.revision })), {
        ...opts.relatedMaintenance,
        caller: opts.relatedMaintenance.caller ?? opts.callerContext
          ?? { sourceId: opts.callerSourceId ?? null, trusted: opts.callerSourceId != null },
        nowMs: now,
        queryText: req.query,
        topicHints: req.topicHints ?? [],
        suppressed: (row) => suppressed(row as MemoryRow),
      });
    return related === undefined ? result : { ...result, relatedMaintenance: related };
  };

  if (needDirectScan) {
    // A15/A17 受控直接扫描保持 id 全序与片段过滤不变；cursor 升版 v3
    // 并绑定查询指纹与数据代次，代次变化明确重查、不跨版本拼接。
    const BATCH_SIZE = 200;
    const gated: MemoryRow[] = [];
    let cursorId = start?.id ?? null;
    for (;;) {
      const batch = db.all<MemoryRow>(
        `SELECT m.* FROM memories m
          WHERE ${filters.join(' AND ')}${cursorId === null ? '' : ' AND m.id>?'}
          ORDER BY m.id ASC LIMIT ?`,
        ...filterParams,
        ...(cursorId === null ? [] : [cursorId]),
        BATCH_SIZE,
      );
      if (batch.length === 0) break;
      cursorId = batch[batch.length - 1]!.id;
      primeObservationCandidates(db, batch);
      for (const row of batch) {
        if (!eligible(row) || !fragmentHit(row, fragments)) continue;
        gated.push(row);
        if (gated.length > req.limit) break;
      }
      if (gated.length > req.limit || batch.length < BATCH_SIZE) break;
    }
    const page = gated.slice(0, req.limit);
    recordSearchDiagnostics(db, 'direct', gated.length, gated.length, false);
    return withRelated({
      items: page.map((r) => ({ ...memoryView(db, r), score: 0 })),
      ...(gated.length > req.limit
        ? {
          nextCursor: encodeCursor({
            v: 3, mode: 'direct', score: 0, id: page[page.length - 1]!.id,
            offset: (start?.offset ?? 0) + page.length, fp, gen, view: '',
          }),
        }
        : {}),
    });
  }

  // HF2-02 稳定全序视图：direct / hint-only / expansion-only 三通道
  // （FTS NOT 保证低词面通道不被直接命中洪流占满）各自按 id keyset
  // 分批扫描候选全集，逐行做资格过滤与轻量基础评分，只保留
  // id/revision/base/bm25；通道名次在全集内按 (bm25,id) 一次算定，
  // 全局顺序（总分降序、memoryId 升序）固定进短期视图。后续页只切
  // 同一视图并复核当前页资格，不随页号/limit 重算全库、不重定义
  // 排名。资源上限显式报错（可重试/缩小范围），绝不静默少返回。
  const directExpr = buildRecallExpression(fragments.filter((f) => f.source === 'direct'));
  const hintExpr = buildRecallExpression(fragments.filter((f) => f.source === 'hint'));
  const expansionExpr = buildRecallExpression(
    fragments.filter((f) => f.source === 'expansion' || f.source === 'hintExpansion'),
  );
  const channels: { name: 'direct' | 'hint' | 'expansion'; expression: string }[] = [
    { name: 'direct', expression: directExpr },
  ];
  if (hintExpr.length > 0) {
    channels.push({ name: 'hint', expression: `(${hintExpr}) NOT (${directExpr})` });
  }
  if (expansionExpr.length > 0) {
    const excluded = hintExpr.length > 0 ? `((${directExpr}) OR (${hintExpr}))` : `(${directExpr})`;
    channels.push({ name: 'expansion', expression: `(${expansionExpr}) NOT ${excluded}` });
  }
  const phraseNorm = normalizeText(req.query.trim());

  const buildView = (): SearchView => {
    type Transient = {
      id: string; revision: number; base: number; bm25: number;
      channel: 'direct' | 'hint' | 'expansion';
    };
    const entries: SearchViewEntry[] = [];
    let candidatesScanned = 0;
    let expiresMs = now + SEARCH_VIEW_TTL_MS;
    for (const channel of channels) {
      const transient: Transient[] = [];
      const channelOrder: { id: string; bm25: number }[] = [];
      let lastId: string | null = null;
      for (;;) {
        const batch: (MemoryRow & { bm25: number })[] = db.all<MemoryRow & { bm25: number }>(
          `SELECT m.*, bm25(memory_fts) AS bm25
             FROM memory_fts JOIN memories m ON m.id=memory_fts.memory_id
            WHERE memory_fts MATCH ? AND ${filters.join(' AND ')}
              ${lastId === null ? '' : 'AND m.id>?'}
            ORDER BY m.id ASC LIMIT ?`,
          channel.expression,
          ...filterParams,
          ...(lastId === null ? [] : [lastId]),
          1024,
        );
        if (batch.length === 0) break;
        lastId = batch[batch.length - 1]!.id;
        candidatesScanned += batch.length;
        if (candidatesScanned > SEARCH_SCAN_MAX_CANDIDATES) {
          throw new UmcmError(
            'BUDGET_EXHAUSTED',
            '检索候选规模超过单次完整评估上限，结果不完整；请缩小查询范围（项目/会话/更具体关键词）后重新查询',
            'search_scan_too_large',
          );
        }
        primeObservationCandidates(db, batch);
        for (const row of batch) {
          // 时间资格边界：任一候选 valid_from/valid_to 跨界都会改变
          // 合法集，视图不得跨界复用（保守取最近边界）。
          if (row.valid_from_ms !== null && row.valid_from_ms > now) {
            expiresMs = Math.min(expiresMs, row.valid_from_ms);
          }
          if (row.valid_to_ms !== null && row.valid_to_ms > now) {
            expiresMs = Math.min(expiresMs, row.valid_to_ms);
          }
          channelOrder.push({ id: row.id, bm25: row.bm25 });
          if (!eligible(row)) continue;
          const matches = matchFragments(row, fragments);
          if (matches.length === 0) continue;
          transient.push({
            id: row.id, revision: row.revision,
            base: rankScoreBase(row, matches, phraseNorm),
            bm25: row.bm25, channel: channel.name,
          });
        }
        if (batch.length < 1024) break;
      }
      // 通道名次按全集 (bm25 升序, id 升序) 算定（含不合格候选，
      // 与 HF02 池内名次口径一致，只是全集不再被池宽截断）。
      channelOrder.sort((a, b) => a.bm25 - b.bm25 || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const rankById = new Map(channelOrder.map((c, i) => [c.id, i + 1]));
      for (const t of transient) {
        entries.push({
          id: t.id, revision: t.revision,
          score: rankScoreTotal(t.base, t.channel, rankById.get(t.id) ?? 1, t.bm25),
        });
      }
      if (entries.length > SEARCH_VIEW_MAX_ENTRIES) {
        throw new UmcmError(
          'BUDGET_EXHAUSTED',
          '检索合格结果集超过单次完整分页上限，结果不完整；请缩小查询范围（项目/会话/更具体关键词）后重新查询',
          'search_view_too_large',
        );
      }
    }
    // 唯一全局全序：总分降序、同分 memoryId 升序。
    entries.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return {
      id: randomUUID(), fp, gen, entries,
      createdMs: now, lastAccessMs: now, expiresMs, candidatesScanned,
    };
  };

  // 当前页 slice 复核：行必须仍存在、revision 与视图一致且当前资格
  // （作用域/控制/撤销/遗忘/历史授权/当前版本/Observation/有效期）
  // 仍成立；任一不符即视为视图失效，绝不靠快照返回已失效事实。
  const servePage = (view: SearchView, offset: number): MemorySearchResult | null => {
    const slice = view.entries.slice(offset, offset + req.limit);
    const rowsById = new Map<string, MemoryRow>();
    if (slice.length > 0) {
      const rows = db.all<MemoryRow>(
        'SELECT m.* FROM memories m WHERE m.id IN (SELECT value FROM json_each(?))',
        JSON.stringify(slice.map((e) => e.id)),
      );
      primeObservationCandidates(db, rows);
      for (const row of rows) rowsById.set(row.id, row);
    }
    const items: MemorySearchItem[] = [];
    for (const entry of slice) {
      const row = rowsById.get(entry.id);
      // 基础过滤复核（管理 owner_audit 资格恒真也不能放行已改状态/
      // 作用域/自动召回标记的行；rank 模式恒含 auto_recall=1 过滤）。
      const stillMatches = row !== undefined
        && row.status === (req.status ?? 'active')
        && row.auto_recall === 1
        && (req.projectId === undefined
          || (row.scope === 'project' && row.scope_id === req.projectId))
        && (req.conversation === undefined
          || (row.scope === 'conversation'
            && row.scope_id === conversationScopeId(
              req.conversation.sourceId, req.conversation.conversationId)))
        && (row.valid_to_ms === null || row.valid_to_ms > now);
      if (row === undefined || !stillMatches
        || row.revision !== entry.revision || !eligible(row)) return null;
      items.push({ ...memoryView(db, row), score: entry.score });
    }
    const nextOffset = offset + slice.length;
    const hasMore = nextOffset < view.entries.length;
    return {
      items,
      ...(hasMore && slice.length > 0
        ? {
          nextCursor: encodeCursor({
            v: 3, mode: 'rank',
            score: slice[slice.length - 1]!.score, id: slice[slice.length - 1]!.id,
            offset: nextOffset, fp, gen, view: view.id,
          }),
        }
        : {}),
    };
  };

  if (start !== null) {
    const cache = searchViewCache(db);
    pruneSearchViews(cache, now);
    const view = cache.get(start.view);
    if (view === undefined || view.fp !== fp || view.gen !== gen) {
      throw invalid('cursor 对应的查询视图已过期或失效，请重新查询');
    }
    const anchor = view.entries[start.offset - 1];
    if (start.offset < 1 || start.offset > view.entries.length
      || anchor === undefined || anchor.id !== start.id || anchor.score !== start.score) {
      throw invalid('cursor 与查询视图不匹配，请重新查询');
    }
    view.lastAccessMs = now;
    const page = servePage(view, start.offset);
    if (page === null) {
      cache.delete(view.id);
      throw invalid('cursor 对应的数据已变化（修订/遗忘/撤销/资格失效），请重新查询');
    }
    recordSearchDiagnostics(db, 'rank', view.candidatesScanned, view.entries.length, true);
    return withRelated(page);
  }

  // 首次查询：同查询身份+同代次的未过期视图可复用（同一全序）；
  // 复核不通过（如有效期刚跨界）则丢弃并重建，不向首查报错。
  const cache = searchViewCache(db);
  pruneSearchViews(cache, now);
  const reusable = [...cache.values()].find((v) => v.fp === fp && v.gen === gen);
  if (reusable !== undefined) {
    reusable.lastAccessMs = now;
    const page = servePage(reusable, 0);
    if (page !== null) {
      recordSearchDiagnostics(db, 'rank', reusable.candidatesScanned, reusable.entries.length, true);
      return withRelated(page);
    }
    cache.delete(reusable.id);
  }
  const view = buildView();
  // 仅多页结果需要保留视图；单页完整结果不占缓存。
  if (view.entries.length > req.limit) storeSearchView(db, view, now);
  const page = servePage(view, 0);
  if (page === null) {
    // 同步构建与复核之间无并发写入点，理论不可达；保守明确重查。
    throw invalid('检索数据已变化，请重新查询');
  }
  recordSearchDiagnostics(db, 'rank', view.candidatesScanned, view.entries.length, false);
  return withRelated(page);
}

/* ------------------------------ 自动召回选择 ------------------------------ */

export type RecallCandidate = {
  row: MemoryRow;
  score: number;
  forced?: 'pinned';
  /** S5-M1 M04：命中路径与有界排序因子（诊断用，不参与主排序键之外的判断）。 */
  explain?: CandidateExplain;
  /** S5-M1 M05 对照口径：上一轮线性加权分，仅用于前后对照与评测，不参与排序。 */
  legacyScore?: number;
};

export type SelectOptions = {
  /** H01/G12：统一控制生命周期判断必须提供 store。 */
  store: Store;
  userText: string;
  projectId?: string;
  conversationKey: string;
  visibleMemoryIds: string[];
  nowMs?: number;
  maxCandidates?: number;
  /** R04：调用方时区；缺省按环境/进程/UTC 规则回退。 */
  timeZone?: string;
  /** Q03 路径消融，仅供 Core 内部评测；HTTP 合同不暴露。 */
  enabledPaths?: import('./candidates').CandidatePath[];
  /** R02/Q02 排序方案对照，仅供 Core 内部评测。 */
  rankingVariant?: import('./candidates').CandidateQuery['rankingVariant'];
  /** S5-M3.1 R02：九机制独立开关配置（贯穿 candidates/context）。 */
  retrieval?: RetrievalConfig;
  /** R09: automatic enhanced recall switch; false excludes consolidations. */
  observationRecallEnabled?: boolean;
};

const EVIDENCE_WEIGHT: Record<string, number> = { explicit: 1, supported: 0.7, tentative: 0.3 };
const SCOPE_WEIGHT: Record<string, number> = { project: 1, conversation: 0.9, global: 0.6 };

/**
 * §6.2 选择步骤 1–4：过滤 → 置顶 → 绝对词法门槛 → 打分排序 → 去重。
 * rankScore 只在已通过门槛的候选内计算；不比较不同 FTS 语料的裸分。
 */
export function selectMemories(db: DbAdapter, opts: SelectOptions): RecallCandidate[] {
  revalidateObservationCache(db);
  const now = opts.nowMs ?? Date.now();
  // RC-G02-09：整次选择只构建一次抑制索引，置顶与候选准入共用同一判定器。
  const suppressed = recallSuppressionChecker(db, opts.store);
  const fragments = recallFragments(opts.userText);
  const expression = buildRecallExpression(fragments);
  const visible = new Set(opts.visibleMemoryIds);
  const normalizedUser = normalizeText(opts.userText).trim();

  // A17：生效起始时间必须同时生效，尚未生效的记忆不得当作现行事实参与自动召回
  const baseWhere = [
    "m.status='active'",
    'm.auto_recall=1',
    '(m.valid_from_ms IS NULL OR m.valid_from_ms<=?)',
    '(m.valid_to_ms IS NULL OR m.valid_to_ms>?)',
    "(m.scope='global' OR (m.scope='project' AND m.scope_id=?) OR (m.scope='conversation' AND m.scope_id=?))",
  ];
  const baseParams: (string | number)[] = [now, now, opts.projectId ?? '', opts.conversationKey];

  const candidates: RecallCandidate[] = [];
  const seen = new Set<string>();

  // 全局置顶长期应答偏好最多 2 条（§6.2 步骤 2）
  const pinned = db.all<MemoryRow>(
    `SELECT * FROM memories m WHERE ${baseWhere.join(' AND ')} AND m.pinned=1 AND m.scope='global' AND m.kind='preference'
     ORDER BY m.updated_ms DESC, m.id ASC LIMIT 2`,
    ...baseParams,
  );
  const recallOn = opts.observationRecallEnabled !== false;
  const obsAccept = (row: MemoryRow): boolean => observationCurrentEligible(db, opts.store, row, now)
    && (recallOn || identityByMemory(db, row.id) === undefined);
  primeObservationCandidates(db, pinned);
  for (const row of pinned) {
    if (visible.has(row.id) || suppressed(row) || !obsAccept(row)) continue;
    seen.add(row.id);
    candidates.push({ row, score: 1, forced: 'pinned' });
  }

  // S5-M1 M02–M05：统一候选引擎（多路径召回 → RRF 融合 → 有界多因素排序）。
  // 保留既有约束：可见性、抑制判断、绝对词法门槛与「与当轮用户原文相同不重复注入」。
  // 修复点：不再只依赖 BM25 前 100 条；被词法路径提前截断的记忆可由主题/作用域路径补回。
  let diagnostics: CandidateResult['diagnostics'] | null = null;
  if (expression.length > 0) {
    const result = retrieveCandidates(db, {
      text: opts.userText,
      nowMs: now,
      intent: 'auto_recall',
      ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
      conversationKey: opts.conversationKey,
      ...(opts.timeZone !== undefined ? { timeZone: opts.timeZone } : {}),
      maxCandidates: Math.max(32, (opts.maxCandidates ?? 8) * 4),
      perPathLimit: 100,
      ...(opts.enabledPaths !== undefined ? { enabledPaths: opts.enabledPaths } : {}),
      ...(opts.rankingVariant !== undefined ? { rankingVariant: opts.rankingVariant } : {}),
      ...(opts.retrieval !== undefined ? { retrieval: opts.retrieval } : {}),
      accept: (row) => !visible.has(row.id) && !suppressed(row) && obsAccept(row),
      primeCandidates: (rows) => primeObservationCandidates(db, rows),
    });
    diagnostics = result.diagnostics;
    let rank = 0;
    for (const c of result.candidates) {
      if (seen.has(c.row.id)) continue;
      // R01：准入由路径相关性 + 共同资格 + 最终质量门槛完成；
      // 不再以 fragmentHit() 淘汰主题/事实时间/证据路径的有效候选。
      // 与当轮用户已说过的规范化原文相同的记忆不重复注入
      if (normalizeText(c.row.text).trim() === normalizedUser) continue;
      const rankScore = 1 / (1 + rank / 10);
      rank += 1;
      const scopeW = SCOPE_WEIGHT[c.row.scope] ?? 0.6;
      const evidenceW = EVIDENCE_WEIGHT[c.row.evidence] ?? 0.3;
      const days = c.row.updated_ms > 0 ? Math.max(0, (now - c.row.updated_ms) / 86_400_000) : Number.NaN;
      const recency = Number.isFinite(days) ? 1 / (1 + days / 30) : 0.3;
      const legacyScore = 0.6 * rankScore + 0.2 * scopeW + 0.15 * evidenceW + 0.05 * recency;
      seen.add(c.row.id);
      candidates.push({ row: c.row, score: c.score, explain: c.explain, legacyScore });
    }
  }

  const deduped: RecallCandidate[] = [];
  const keys = new Set<string>();
  for (const c of candidates.sort((a, b) => b.score - a.score
    || `${a.row.scope}\u0000${a.row.scope_id}\u0000${a.row.subject_key}`.localeCompare(`${b.row.scope}\u0000${b.row.scope_id}\u0000${b.row.subject_key}`)
    || a.row.id.localeCompare(b.row.id))) {
    const key = `${c.row.scope}:${c.row.scope_id}:${c.row.subject_key}`;
    if (keys.has(key)) continue;
    keys.add(key);
    deduped.push(c);
  }
  selectMemoriesDiagnostics.last = diagnostics;
  // R09/D05 lineage dedupe: valid consolidation + its sources do not duplicate
  // slots for high-level intent; history/specific intent keeps real sources.
  const historyIntent = /(之前|以前|此前|说过|提到|还记得|回忆|过去|曾经|具体|原文|证据)/.test(opts.userText);
  if (recallOn && !historyIntent) {
    const sourceIds = new Set<string>();
    for (const c of deduped) {
      if (identityByMemory(db, c.row.id) !== undefined) {
        for (const d of dependenciesOf(db, c.row.id, c.row.revision)) {
          if (d.dep_state !== 'stale') sourceIds.add(d.to_memory_id);
        }
      }
    }
    if (sourceIds.size > 0) {
      const kept = deduped.filter((c) => !sourceIds.has(c.row.id)
        || identityByMemory(db, c.row.id) !== undefined);
      deduped.length = 0; deduped.push(...kept);
    }
  }
  const limit = opts.maxCandidates ?? 8;
  const retrieval = resolveRetrievalConfig(opts.retrieval, {
    ...(opts.rankingVariant !== undefined ? { rankingVariant: opts.rankingVariant } : {}),
    ...(opts.enabledPaths !== undefined ? { enabledPaths: opts.enabledPaths } : {}),
  });
  // R02 multiFactCoverage=off：纯分数 top-N（消融对照），不做增益/覆盖选择。
  if (!retrieval.switches.multiFactCoverage) return deduped.slice(0, limit);

  // S5-M3.1 S01–S04 ContextPlan 严选：候选池宽、注入严。
  // - 不再 blanket 保留 top3：弱相关候选不因名次靠前或预算充足而注入；
  // - 信息增益 = 覆盖未覆盖查询分面（实体/属性/关系）+ 分面相关性；
  // - 相同事实/近义/同版本去重（subject_key 已去重，此处再去近义文本），
  //   但历史/过去查询保留旧版本价值，不因与现行事实近义而删除；
  // - 多属性/多事实覆盖：覆盖新分面者即使分数较低也保留，不固定召回 1 条。
  const historyQuery = /(之前|以前|此前|说过|提到|还记得|回忆|过去|曾经)/.test(opts.userText);
  const queryConcepts = conceptsOf(opts.userText);
  const queryFragmentTokens = recallFragments(opts.userText, 12).map((f) => f.token).filter((t) => t.length >= 2);
  const coverageOf = (c: RecallCandidate): string[] => {
    const facetCoverage = c.explain?.facet.coverage
      ?? [...conceptsOf(c.row.text)].filter((x) => queryConcepts.has(x)).map((x) => `concept:${x}`);
    // 陌生领域无概念覆盖时，查询片段共现是信息增益的通用信号。
    const docNorm = normalizeText(c.row.text);
    const fragmentCoverage = queryFragmentTokens
      .filter((t) => docNorm.includes(normalizeText(t)))
      .slice(0, 4)
      .map((t) => `frag:${t}`);
    return [...facetCoverage, ...fragmentCoverage];
  };
  const facetScoreOf = (c: RecallCandidate): number => c.explain?.facet.score ?? 0.5;
  const topScore = deduped[0]?.score ?? 0;
  const selected: RecallCandidate[] = [];
  const covered = new Set<string>();
  const pool = [...deduped];
  while (selected.length < limit && pool.length > 0) {
    let bestIndex = -1;
    let bestAdjusted = -Infinity;
    for (let i = 0; i < pool.length; i += 1) {
      const c = pool[i] as RecallCandidate;
      const maxSim = selected.length === 0 ? 0
        : Math.max(...selected.map((x) => semanticSimilarity(c.row.text, x.row.text).score));
      const newFacets = coverageOf(c).filter((x) => !covered.has(x)).length;
      // 近义重复且无新分面：信息增益≈0。历史查询例外（旧版本本身是答案）。
      if (selected.length > 0 && c.forced === undefined && maxSim >= 0.88 && newFacets === 0 && !historyQuery) continue;
      const coverageBonus = 0.12 * Math.min(3, newFacets);
      const adjusted = c.score * (1 - 0.35 * maxSim) + coverageBonus;
      if (adjusted > bestAdjusted) { bestAdjusted = adjusted; bestIndex = i; }
    }
    if (bestIndex < 0) break;
    const [chosen] = pool.splice(bestIndex, 1);
    if (chosen === undefined) break;
    // S61: an eligible consolidation still needs query relevance; the first
    // slot is not a free pass for unrelated enhanced recall.
    const qEntities = chosen.explain?.facet.queryFacets.entities ?? [];
    const dEntities = chosen.explain?.facet.docFacets.entities ?? [];
    const entityMismatch = qEntities.length > 0 && dEntities.length > 0
      && !qEntities.some((x) => dEntities.includes(x));
    if (chosen.forced === undefined && identityByMemory(db, chosen.row.id) !== undefined
      && coverageOf(chosen).filter((x) => !/^(concept|frag):(用户|我|user)$/.test(x)).length === 0
      && (facetScoreOf(chosen) < 0.45 || entityMismatch)) continue;
    if (selected.length > 0 && chosen.forced === undefined && topScore > 0) {
      const newCoverage = coverageOf(chosen).filter((x) => !covered.has(x));
      const newFacets = newCoverage.length;
      // 单子句槽位问句只需一条答案事实：后续注入须覆盖槽位/属性/关系
      // 分面（同主题片段共现不算新覆盖）或分数接近首条；多子句问句
      // 保留片段覆盖增益（互补事实靠子句片段区分）。
      const singleSlotQuery = !isMultiClauseQuery(opts.userText) && querySlots(opts.userText).length > 0;
      const strongEnough = chosen.score >= 0.55 * topScore;
      // 新覆盖须是分面级（槽位/属性/关系/子句/限定词/实体），同主题片段
      // 共现（frag）只在分数较高时算增益，避免同组异属性靠片段注入。
      const facetNew = newCoverage.some((x) => /^(slot|attribute|relation|clause|qualified|entity|registry-entity):/.test(x));
      const coversNew = facetScoreOf(chosen) >= 0.45 && chosen.score >= 0.3 * topScore
        && (facetNew || (!singleSlotQuery && newFacets > 0 && chosen.score >= 0.45 * topScore));
      const historyValue = historyQuery && facetScoreOf(chosen) >= 0.4;
      // 无答案/弱相关克制：既不强、也不覆盖新分面、也非历史价值者不注入。
      if (!strongEnough && !coversNew && !historyValue) continue;
    }
    selected.push(chosen);
    for (const facet of coverageOf(chosen)) covered.add(facet);
  }
  return selected;
}

/** S5-M1 M04：最近一次自动召回的候选路径诊断（可观测性用途，不改变返回结构）。 */
export const selectMemoriesDiagnostics: { last: CandidateResult['diagnostics'] | null } = { last: null };

/* ------------------------------ 近期证据 ------------------------------ */

export type RecentEvidence = {
  eventId: number;
  sourceId: string;
  conversationId: string;
  eventKey: string;
  actor: string;
  occurredAtMs: number | null;
  text: string;
};

export type RecentEvidenceResult = { items: RecentEvidence[]; extractionPending: boolean };

/**
 * S5-M3.1 G01–G04：最近一次 selectRecentEvidence 的访问诊断（可观测性用途）。
 * sqlQueries/rowsRead 只计本函数自身发出的查询（不含 prepareControls 的控制加载）；
 * exact 恒为 true 表示选择集合与旧全扫描 Top-K 等价（见函数内证明注释），
 * ftsFallback=true 时改走有界分页全资格扫描，仍精确、仅更慢。
 */
export type RecentEvidenceDiagnostics = {
  focusTokens: number;
  chunks: number;
  /** S5-M3.2 G01：长焦点实际策略。postings=FTS 倒排分组计数（EXACT），chunk=分块 instr 有界分页。 */
  strategy: 'none' | 'chunk' | 'postings' | 'mixed';
  /** postings 策略下各词全局 df 之和（倒排表总长估计）；未探测为 null。 */
  dfSum: number | null;
  /** postings 策略返回的候选行数（id/ord/score 三元组，不含正文）。 */
  postingsRead: number;
  groups: number;
  sqlQueries: number;
  rowsRead: number;
  candidateRowsRead: number;
  fallbackRowsRead: number;
  partialRowsRead: number;
  suppressedSkipped: number;
  boundTerminations: number;
  exhaustedGroups: number;
  ftsFallback: boolean;
  dfProbed: boolean;
  exact: true;
};
export const selectRecentEvidenceDiagnostics: { last: RecentEvidenceDiagnostics | null } = { last: null };

/**
 * §6.2 步骤 5：跨会话/跨宿主续接且抽取未完成时，补充最近已归档的真实消息。
 * 默认排除当前 source/conversation；不编造摘要，只给短摘录。
 */
export function selectRecentEvidence(
  db: DbAdapter,
  store: Store,
  opts: {
    /** 当前会话身份：当前会话自身的近期未整理证据始终可作为候选。 */
    sourceId: string;
    conversationId: string;
    /**
     * A16：跨会话/跨宿主的唯一关联依据是「明确项目关联」。
     * 未绑定项目时不得因为同一 source、更新时间较新或存在 pending 就扩大作用域。
     */
    projectId?: string;
    maxItems: number;
    maxChars: number;
    /** A16：跨会话项的确定性词法相关性排序依据（不做语义判断）。 */
    focusText?: string;
  },
): RecentEvidenceResult {
  // S5-M2 T17：保持 §6.2 步骤 5 的选择语义与输出次序完全不变，只改变数据访问方式：
  // 1) 会话组改为从 conversations 枚举，不再对 events 做全量 GROUP BY；
  // 2) 组内读取由 OFFSET 分页改为可信顺序上的 keyset 分页，消除重复扫描；
  // 3) 无相关性焦点时分数恒为 0，组内排序退化为可信顺序前 K 条，可提前结束；
  // 4) 待提取判定由 COUNT(*) 改为 EXISTS，不再为布尔值扫描全部积压。
  const BATCH_SIZE = 256;
  const RECENCY_BATCH_SIZE = 64; // 历史标记：无控制时近期性走 agg.max_at，有控制时分页批大小见下方 S5-M3.1 说明
  void RECENCY_BATCH_SIZE;
  const filters = [
    'e.is_current=1',
    "e.phase!='staging'",
    "e.actor IN ('human','assistant')",
    '(e.extract_error IS NULL OR e.extract_error NOT LIKE ?)',
    'e.text IS NOT NULL',
    "e.text!=''",
    // 块上标注「未整理成长期记忆」，因此只允许确实尚未整理（待提取/提取中）的事件进入
    "e.extract_status IN ('pending','running')",
  ];
  const filterParams: (string | number)[] = [`${REVOKED_MARK}%`];
  const useProject = opts.projectId !== undefined;

  type EvidenceRow = {
    id: number;
    source_id: string;
    conversation_id: string;
    event_key: string;
    actor: string;
    occurred_ms: number | null;
    received_ms: number;
    native_seq: number | null;
    extract_error: string | null;
    text: string;
  };
  type ScoredRow = {
    row: EvidenceRow; own: number; score: number; recency: number; rank: number;
    /** 可信次序键（native_seq 或 occurred/received）；组内定序与跨组 tie 证明用。 */
    ordKey: number;
    groupKey: string;
  };
  const prepared = prepareControls(db, store);
  const focus = new Set(tokenize(opts.focusText ?? ''));
  // S5-M3.1 G01：焦点词不截断。按特异性排序（数字/技术词/较长词优先，单字 CJK 最低）
  // 后分块，稀有词块先读使已选下界尽早升高；分块只影响读取顺序，不改变计分语义。
  const focusTokensOrdered = [...focus].sort((a, b) => {
    const spec = (t: string): number => (/\d/.test(t) ? 4 : 0) + (t.startsWith('tech') ? 4 : 0) + Math.min([...t].length, 8);
    return spec(b) - spec(a) || (a < b ? -1 : a > b ? 1 : 0);
  });
  const diag: RecentEvidenceDiagnostics = {
    focusTokens: focus.size,
    chunks: 0,
    strategy: 'none',
    dfSum: null,
    postingsRead: 0,
    groups: 0,
    sqlQueries: 0,
    rowsRead: 0,
    candidateRowsRead: 0,
    fallbackRowsRead: 0,
    partialRowsRead: 0,
    suppressedSkipped: 0,
    boundTerminations: 0,
    exhaustedGroups: 0,
    ftsFallback: false,
    dfProbed: false,
    exact: true,
  };
  const qAll = <T>(sql: string, ...params: (string | number)[]): T[] => {
    diag.sqlQueries += 1;
    const rows = db.all<T>(sql, ...params);
    diag.rowsRead += rows.length;
    return rows;
  };
  const qGet = <T>(sql: string, ...params: (string | number)[]): T | undefined => {
    diag.sqlQueries += 1;
    const row = db.get<T>(sql, ...params);
    if (row !== undefined) diag.rowsRead += 1;
    return row;
  };
  // 块大小权衡：块越大 SQL instr 计分越贵，但未读上界越紧（单块阈值 vs 多块阈值和），
  // 多块且第 K 名分数低时可能被迫耗尽整块才能终止。故长焦点（>24 词）≤128 词用单块、
  // 更长按 64 词分块；短焦点（≤24 词）先以一条 SQL 探测各词全局 df（稀有度依据），
  // 按 df 升序并在 df 陡增处分块：稀有词块先读后，上界证明常可整块跳过常见词块
  // （其命中集即全积压、instr 计分最贵）。df 只决定读取顺序/分块，不改变计分与等价性；
  // 探测失败时退回特异性单块，FTS 异常仍由下方精确全扫描兜底。
  // S5-M3.2 G01：长焦点（25–512 词）同样探测 df，Σdf 决定倒排计数策略是否
  // 有界（见组内 postings 分支）；分块方式不变，df 不改变计分与等价性。
  const focusChunks: string[][] = [];
  if (focusTokensOrdered.length >= 2 && focusTokensOrdered.length <= 512 && opts.maxItems > 0) {
    try {
      const columns = focusTokensOrdered
        .map((_, i) => `(SELECT COUNT(*) FROM event_fts WHERE event_fts MATCH ?) AS d${i}`)
        .join(', ');
      const dfRow = qGet<Record<string, number>>(
        `SELECT ${columns}`,
        ...focusTokensOrdered.map((t) => `"${t.replace(/"/g, '""')}"`),
      );
      if (dfRow !== undefined) {
        diag.dfProbed = true;
        diag.dfSum = focusTokensOrdered.reduce((sum, _, i) => sum + (dfRow[`d${i}`] ?? 0), 0);
        const withDf = focusTokensOrdered
          .map((token, i) => ({ token, df: dfRow[`d${i}`] ?? 0 }))
          .sort((a, b) => a.df - b.df || (a.token < b.token ? -1 : 1));
        // 长焦点不按 df 分块（多块上界松弛、稠密时被迫耗尽各块重扫）；
        // 保持下方单块/64 分块作为 postings 不适用时的回退，df 仅供策略选择。
        if (focusTokensOrdered.length <= 24) {
          let current: string[] = [];
          let firstDf = 0;
          for (const { token, df } of withDf) {
            const split = current.length > 0
              && ((firstDf === 0 && df > 0) || df > Math.max(firstDf * 2, firstDf + 4096));
            if (split) {
              focusChunks.push(current);
              current = [];
            }
            if (current.length === 0) firstDf = df;
            current.push(token);
          }
          if (current.length > 0) focusChunks.push(current);
        }
      }
    } catch {
      focusChunks.length = 0;
    }
  }
  if (focusChunks.length === 0 && focusTokensOrdered.length > 0) {
    const focusChunkSize = focusTokensOrdered.length <= 128
      ? focusTokensOrdered.length
      : 64;
    for (let i = 0; i < focusTokensOrdered.length; i += focusChunkSize) {
      focusChunks.push(focusTokensOrdered.slice(i, i + focusChunkSize));
    }
  }
  diag.chunks = focusChunks.length;
  const scoreOf = (text: string): number => {
    if (focus.size === 0) return 0;
    let n = 0;
    for (const token of new Set(tokenize(text))) if (focus.has(token)) n += 1;
    return n;
  };
  const compare = (a: ScoredRow, b: ScoredRow): number =>
    a.own !== b.own ? b.own - a.own
      : a.score !== b.score ? b.score - a.score
        : a.recency !== b.recency ? b.recency - a.recency
          : a.rank !== b.rank ? b.rank - a.rank
            : a.row.id !== b.row.id ? a.row.id - b.row.id : 0;

  // 会话组：当前会话自身 ∪（项目已知时）明确绑定同一项目的会话。
  // 同一 source 不构成关联；其他项目、无项目会话一律不进入。
  const groupKeys: { sourceId: string; conversationId: string }[] = [];
  const seenGroups = new Set<string>();
  const pushGroup = (sourceId: string, conversationId: string): void => {
    const key = `${sourceId}\u0000${conversationId}`;
    if (seenGroups.has(key)) return;
    seenGroups.add(key);
    groupKeys.push({ sourceId, conversationId });
  };
  pushGroup(opts.sourceId, opts.conversationId);
  if (useProject) {
    const projectConversations = qAll<{ source_id: string; native_id: string }>(
      'SELECT source_id, native_id FROM conversations WHERE project_id=? ORDER BY source_id ASC, native_id ASC',
      opts.projectId as string,
    );
    for (const c of projectConversations) pushGroup(c.source_id, c.native_id);
  }

  const nativeKnownByGroup = new Map<string, boolean>();
  // 各组 top-K 先全部保留，跨组 tie 的精确 rank 恢复后再做全局截断（见下方 G04）。
  const allFinalists: ScoredRow[] = [];
  // S5-M3.2 G01/G02：多会话组共享一次倒排分组计数（见组内 postings 分支）。
  // 冷缓存专项实测 50 会话 × 1000 条逐组重复分组长焦点达 1.8s+，共享后
  // 分组只做一次、按组分桶排序，终止证明与逐组路径完全相同。
  type SharedPosting = {
    id: number; source_id: string; conversation_id: string;
    native_seq: number | null; occurred_ms: number | null; received_ms: number;
    focus_score: number;
  };
  let sharedPostings: Map<string, SharedPosting[]> | null = null;
  let sharedPostingsFailed = false;

  /**
   * S5-M3.1 G04：旧全扫描的 rank = 组内未被抑制合格事件在可信升序中的位置。
   * 组内定序用 ordKey/id 已与之等价；只有跨组 own/score/recency 全等时才需要
   * 数值 rank 本身，此时惰性计算：无文本控制时抑制已由 SQL 撤销过滤完全决定，
   * 一次 COUNT 即得；有文本控制时有界分页逐行判定后计数。两者均精确。
   */
  const exactLegacyRanks = (candidates: ScoredRow[]): void => {
    const byGroup = new Map<string, ScoredRow[]>();
    for (const c of candidates) {
      byGroup.set(c.groupKey, [...(byGroup.get(c.groupKey) ?? []), c]);
    }
    for (const groupCandidates of byGroup.values()) {
      const first = groupCandidates[0]!;
      const nativeKnown = nativeKnownByGroup.get(first.groupKey) === true;
      const orderExpr = nativeKnown ? 'e.native_seq' : 'COALESCE(e.occurred_ms,e.received_ms)';
      if (prepared.list.length === 0) {
        // 一组一次扫描：每个候选一个 SUM(CASE) 计数列。
        const columns = groupCandidates
          .map((_, i) => `COALESCE(SUM(CASE WHEN (${orderExpr} < ? OR (${orderExpr} = ? AND e.id < ?)) THEN 1 ELSE 0 END),0) AS r${i}`)
          .join(', ');
        const counted = qGet<Record<string, number>>(
          `SELECT ${columns} FROM events e
            WHERE ${filters.join(' AND ')} AND e.source_id=? AND e.conversation_id=?`,
          ...groupCandidates.flatMap((c) => [c.ordKey, c.ordKey, c.row.id]),
          ...filterParams, first.row.source_id, first.row.conversation_id,
        );
        groupCandidates.forEach((c, i) => { c.rank = counted?.[`r${i}`] ?? 0; });
        continue;
      }
      // 有文本控制：升序分页一遍，路过候选位置时记录其前方未抑制计数。
      const sorted = [...groupCandidates].sort((a, b) => a.ordKey - b.ordKey || a.row.id - b.row.id);
      let pointer = 0;
      let count = 0;
      let lastKey: number | null = null;
      let lastId = -1;
      while (pointer < sorted.length) {
        const keyset = lastKey === null ? '' : `AND (${orderExpr} > ? OR (${orderExpr} = ? AND e.id > ?))`;
        const batch: (EvidenceRow & { ord_key: number })[] = qAll<EvidenceRow & { ord_key: number }>(
          `SELECT e.id, e.source_id, e.conversation_id, e.event_key, e.actor, e.occurred_ms, e.received_ms,
                  e.native_seq, e.extract_error, e.text, ${orderExpr} AS ord_key
             FROM events e
            WHERE ${filters.join(' AND ')} AND e.source_id=? AND e.conversation_id=? ${keyset}
            ORDER BY ${orderExpr} ASC, e.id ASC LIMIT ?`,
          ...filterParams, first.row.source_id, first.row.conversation_id,
          ...(lastKey === null ? [] : [lastKey, lastKey, lastId]),
          1024,
        );
        if (batch.length === 0) break;
        for (const row of batch) {
          while (pointer < sorted.length) {
            const cand = sorted[pointer]!;
            if (cand.ordKey < row.ord_key || (cand.ordKey === row.ord_key && cand.row.id <= row.id)) {
              cand.rank = count;
              pointer += 1;
            } else break;
          }
          if (pointer >= sorted.length) break;
          if (!isSuppressedPrepared(prepared, row)) count += 1;
        }
        const last: EvidenceRow & { ord_key: number } = batch[batch.length - 1]!;
        lastKey = last.ord_key;
        lastId = last.id;
        if (batch.length < 1024) break;
      }
      while (pointer < sorted.length) {
        sorted[pointer]!.rank = count;
        pointer += 1;
      }
    }
  };

  for (const group of groupKeys) {
    const groupKey = `${group.sourceId}\u0000${group.conversationId}`;
    // S5-M3.1：agg 本就扫描组内合格行，捎带 max_at 与 index_partial 计数，
    // 免去单独的近期性排序扫描，并为有焦点路径的部分索引注入提供依据。
    const agg = qGet<{ n: number; nonnull: number; distinct_n: number; max_at: number; partial_n: number }>(
      `SELECT COUNT(*) n, COUNT(e.native_seq) nonnull, COUNT(DISTINCT e.native_seq) distinct_n,
              COALESCE(MAX(COALESCE(e.occurred_ms,e.received_ms)),0) max_at,
              COALESCE(SUM(e.index_partial),0) partial_n
         FROM events e
        WHERE ${filters.join(' AND ')} AND e.source_id=? AND e.conversation_id=?`,
      ...filterParams, group.sourceId, group.conversationId,
    );
    if (agg === undefined || agg.n === 0) continue;
    diag.groups += 1;
    const nativeKnown = agg.nonnull === agg.n && agg.distinct_n === agg.n;
    nativeKnownByGroup.set(groupKey, nativeKnown);

    // 组内近期性 = 未被抑制事件的最大可信时间（与既有语义一致：被抑制事件不参与）。
    // 无文本控制时抑制只剩撤销标记且已被 SQL filters 前置过滤，agg.max_at 即精确值；
    // 有文本控制时按可信时间降序 keyset 读取，遇到第一条未被抑制的事件即为组内最大值。
    let recency = 0;
    let recencyKey: number | null = null;
    let recencyId = Number.MAX_SAFE_INTEGER;
    // S5-M3.1：此分页仅在有文本控制时运行，且每批查询都要对组内做
    // COALESCE 时间排序扫描（无可用索引），批次数比单批行数更决定成本：
    // 起始批取 512 并几何增长，避免顶部大量抑制行时逐批重扫全组。
    let recencyBatch = 512;
    if (opts.maxItems <= 0) {
      recency = 0;
    } else if (prepared.list.length === 0) {
      recency = agg.max_at;
    } else for (;;) {
      const keyset = recencyKey === null
        ? ''
        : 'AND (COALESCE(e.occurred_ms,e.received_ms) < ? OR (COALESCE(e.occurred_ms,e.received_ms) = ? AND e.id < ?))';
      const batch: { id: number; at: number; extract_error: string | null; occurred_ms: number | null; text: string }[] =
        qAll<{ id: number; at: number; extract_error: string | null; occurred_ms: number | null; text: string }>(
        `SELECT e.id, COALESCE(e.occurred_ms,e.received_ms) at, e.extract_error, e.occurred_ms, e.text
           FROM events e
          WHERE ${filters.join(' AND ')} AND e.source_id=? AND e.conversation_id=? ${keyset}
          ORDER BY COALESCE(e.occurred_ms,e.received_ms) DESC, e.id DESC LIMIT ?`,
        ...filterParams, group.sourceId, group.conversationId,
        ...(recencyKey === null ? [] : [recencyKey, recencyKey, recencyId]),
        recencyBatch,
      );
      if (batch.length === 0) break;
      let found = false;
      for (const row of batch) {
        if (isSuppressedPrepared(prepared, row)) continue;
        recency = row.at;
        found = true;
        break;
      }
      if (found || batch.length < recencyBatch) break;
      const last: { id: number; at: number } = batch[batch.length - 1]!;
      recencyKey = last.at;
      recencyId = last.id;
      recencyBatch = Math.min(4096, recencyBatch * 4);
    }

    if (opts.maxItems <= 0) continue;
    const orderExpr = nativeKnown ? 'e.native_seq' : 'COALESCE(e.occurred_ms,e.received_ms)';
    // 既有比较器在分数与近期性相同时偏好 rank 更大者，即「可信顺序上更靠后（更新）」的事件。
    // 因此无相关性焦点时分数恒为 0，组内 top-K 等价于可信顺序的**最后** K 条未抑制事件，
    // 可以直接按降序 keyset 读取并在凑满 K 条后停止，无需扫描整组。
    // S5-M3.1 G01–G04：有焦点近期证据的精确有界选择（EXACT，非近似）。
    // 旧 M3 实现三处缺陷：1) focusTokens.slice(0,64) 顺序截断，末尾重要词丢失；
    // 2) `event_fts f ... WHERE f MATCH ?` 在 SQLite 中恒抛错（MATCH 左操作数
    //    必须是表名而非别名）且被 catch 吞掉，FTS 路径实际从未生效，
    //    只剩 fallback 的 bound 行参与评分；
    // 3) LIMIT bound 在 JS 抑制过滤之前，bound 外的合格候选被静默丢弃。
    // 新方案：焦点词按特异性排序后分块（≤128 词单块，更长按 64 词分块），逐块 FTS OR +
    // SQL instr 部分分降序有界分页（资格/作用域/撤销已在 SQL filters 前置）；
    // 已读候选在 JS 以全文精确评分并做文本控制抑制判定，池内只保留 top-K；
    // 未读候选总分上界 = Σ 各块当前阈值（块耗尽记 0）。上界 < 已选第 K 名精确分，
    // 或上界相等且同分次序可由某块已读末行证明更差时终止——此时已选集合与
    // 旧全扫描 Top-K 逐项一致（已读落选者前方恒有 K 个精确分候选，未读者同理）。
    // 抑制行占满批次时几何增长补充分页，不设固定 bound；零分行仅在正分不足 K
    // 且各块耗尽后按可信降序分页凑满。index_partial 行的 FTS 分数可能低估
    // （spaced 只索引前 64KiB），单独以全文精确评分注入候选池。
    // FTS 查询异常时不静默降级：改走有界分页全资格扫描（仍 EXACT，仅更慢）。
    if (focus.size > 0 && opts.maxItems > 0) {
      const K = opts.maxItems;
      const own = group.sourceId === opts.sourceId && group.conversationId === opts.conversationId ? 1 : 0;
      const orderKey = nativeKnown ? 'e.native_seq' : 'COALESCE(e.occurred_ms,e.received_ms)';
      const keyOf = (row: EvidenceRow): number =>
        nativeKnown ? (row.native_seq as number) : (row.occurred_ms ?? row.received_ms);
      const pool = new Map<number, ScoredRow>();
      const seen = new Set<number>();
      const addToPool = (row: EvidenceRow, score: number): void => {
        pool.set(row.id, {
          row, own, score, recency,
          rank: keyOf(row) + row.id / 1e12, ordKey: keyOf(row), groupKey,
        });
        if (pool.size > K) {
          const sorted = [...pool.values()].sort(compare);
          for (const extra of sorted.slice(K)) pool.delete(extra.row.id);
        }
      };
      const insertCandidate = (row: EvidenceRow): void => {
        if (seen.has(row.id)) return;
        if (isSuppressedPrepared(prepared, row)) {
          seen.add(row.id);
          diag.suppressedSkipped += 1;
          return;
        }
        const score = scoreOf(row.text);
        // 零分行不标记 seen：零分回退分页仍可按可信顺序取到它。
        if (score <= 0) return;
        seen.add(row.id);
        addToPool(row, score);
      };
      const pageDesc = (
        extraWhere: string,
        extraParams: (string | number)[],
        batchSize: number,
        lastKey: number | null,
        lastId: number,
      ): EvidenceRow[] => {
        const keyset = lastKey === null
          ? ''
          : `AND (${orderKey} < ? OR (${orderKey} = ? AND e.id < ?))`;
        return qAll<EvidenceRow>(
          `SELECT e.id, e.source_id, e.conversation_id, e.event_key, e.actor, e.occurred_ms, e.received_ms,
                  e.native_seq, e.extract_error, e.text
             FROM events e
            WHERE ${filters.join(' AND ')} AND e.source_id=? AND e.conversation_id=? ${extraWhere} ${keyset}
            ORDER BY ${orderKey} DESC, e.id DESC LIMIT ?`,
          ...filterParams, group.sourceId, group.conversationId, ...extraParams,
          ...(lastKey === null ? [] : [lastKey, lastKey, lastId]),
          batchSize,
        );
      };

      // index_partial 注入：全文精确评分，FTS 部分分不再低估其排名。
      if (agg.partial_n > 0) {
        let pKey: number | null = null;
        let pId = Number.MAX_SAFE_INTEGER;
        for (;;) {
          const batch = pageDesc('AND e.index_partial=1', [], BATCH_SIZE, pKey, pId);
          diag.partialRowsRead += batch.length;
          diag.candidateRowsRead += batch.length;
          for (const row of batch) insertCandidate(row);
          if (batch.length < BATCH_SIZE) break;
          const last = batch[batch.length - 1]!;
          pKey = keyOf(last);
          pId = last.id;
        }
      }

      // S5-M3.2 G01 长焦点倒排计数（EXACT，非近似）：
      // 旧单块路径对每个 FTS 命中行执行 |focus| 次 instr(spaced) 计分再排序，
      // 83 词 × 10 万命中即 830 万次子串扫描（实测 P95 约 2.4–3.3s）。
      // tokenize 的词元只有 [a-z0-9]+ 与单个 CJK 字，spaced 是其空格连接，
      // unicode61 恰把每个 spaced 词元索引为一个 FTS 词元，故对非 partial 行
      // MATCH "t" 命中 ⇔ t ∈ tokenize(text)，逐词倒排表并集计数
      // COUNT(*) GROUP BY rowid 与全文精确分 scoreOf 逐项相等。
      // 一条 SQL 完成分组计数（C 层处理 Σdf 条倒排记录）+ 资格/作用域过滤 +
      // (score, ordKey, id) 全序，只回传有界批次的 (id, ord, score) 三元组，
      // 正文仅为实际处理行按批取回并以 scoreOf 复核、做抑制判定。
      // 终止证明：候选按全序逐行处理，下一未处理行分数 < 池内第 K 名精确分，
      // 或同分且 (ord,id) 不优于第 K 名时，其后一切未读行同理落败；
      // partial 行已在上方以全文分穷尽注入，未读集合中不存在 partial 低估行；
      // 未入 FTS 的行 tokenize 为空、分数恒 0，由零分回退凑满。故 Top-K 与
      // 旧全扫描逐项一致（遗漏 0）。抑制行占满批次时几何放大 LIMIT 重查
      // （已处理行跳过不重复入池），不设固定 bound。
      // 适用条件：焦点 >24 词、df 已探测且 Σdf 有界（绝对上限防分组排序
      // 内存膨胀；相对组规模上限防小组合并全库倒排）。不满足时回退分块路径。
      // 多组（≥4）时共享一次分组：短焦点亦可走共享 postings（逐组 chunk
      // 每组都要重扫 FTS 并集）；单组短焦点保持原 chunk 路径不退化。
      const useSharedPostings = groupKeys.length >= 4 && groupKeys.length <= 500
        && focusTokensOrdered.length >= 2 && diag.dfSum !== null
        && diag.dfSum <= 4_000_000;
      const usePostings = useSharedPostings
        || (focusTokensOrdered.length > 24 && diag.dfSum !== null
          && diag.dfSum <= 12_000_000
          && diag.dfSum <= Math.max(2_000_000, 128 * agg.n));
      const strategyHere = usePostings ? 'postings' : 'chunk';
      diag.strategy = diag.strategy === 'none' || diag.strategy === strategyHere
        ? strategyHere : 'mixed';
      let postingsDone = false;
      let ftsFailed = false;
      if (usePostings) {
        const unionAll = focusTokensOrdered
          .map(() => 'SELECT rowid AS rid FROM event_fts WHERE event_fts MATCH ?')
          .join(' UNION ALL ');
        const matchParams = focusTokensOrdered.map((t) => `"${t.replace(/"/g, '""')}"`);
        const processed = new Set<number>();
        // 按全序逐行处理候选三元组；返回 true 表示上界证明已成立。
        // 正文按 64 行小批取回，避免证明在前几行成立时仍读数百行正文。
        const processCandidates = (
          rows: { id: number; ord_key: number; focus_score: number }[],
        ): boolean => {
          for (let i = 0; i < rows.length; i += 64) {
            const slice = rows.slice(i, i + 64).filter((r) => !processed.has(r.id));
            if (slice.length === 0) continue;
            const placeholders = slice.map(() => '?').join(',');
            const textRows = qAll<EvidenceRow>(
              `SELECT e.id, e.source_id, e.conversation_id, e.event_key, e.actor, e.occurred_ms, e.received_ms,
                      e.native_seq, e.extract_error, e.text
                 FROM events e WHERE e.id IN (${placeholders})`,
              ...slice.map((r) => r.id),
            );
            diag.candidateRowsRead += textRows.length;
            const byId = new Map(textRows.map((r) => [r.id, r]));
            for (const cand of slice) {
              if (pool.size >= K) {
                const kth = [...pool.values()].sort(compare)[K - 1]!;
                if (cand.focus_score < kth.score
                  || (cand.focus_score === kth.score
                    && (cand.ord_key < kth.ordKey
                      || (cand.ord_key === kth.ordKey && cand.id <= kth.row.id)))) {
                  return true;
                }
              }
              processed.add(cand.id);
              const row = byId.get(cand.id);
              if (row !== undefined) insertCandidate(row);
            }
          }
          return false;
        };
        try {
          if (useSharedPostings) {
            if (sharedPostings === null && !sharedPostingsFailed) {
              const values = groupKeys.map(() => '(?,?)').join(',');
              const sharedRows = qAll<SharedPosting>(
                `SELECT e.id AS id, e.source_id AS source_id, e.conversation_id AS conversation_id,
                        e.native_seq AS native_seq, e.occurred_ms AS occurred_ms,
                        e.received_ms AS received_ms, p.c AS focus_score
                   FROM (SELECT rid, COUNT(*) AS c FROM (${unionAll}) GROUP BY rid) p
                   JOIN events e ON e.id=p.rid
                  WHERE ${filters.join(' AND ')}
                    AND (e.source_id, e.conversation_id) IN (VALUES ${values})`,
                ...matchParams, ...filterParams,
                ...groupKeys.flatMap((g) => [g.sourceId, g.conversationId]),
              );
              sharedPostings = new Map();
              for (const row of sharedRows) {
                const key = `${row.source_id}\u0000${row.conversation_id}`;
                const bucket = sharedPostings.get(key) ?? [];
                bucket.push(row);
                sharedPostings.set(key, bucket);
              }
            }
            if (sharedPostingsFailed) throw new Error('shared postings failed earlier');
            const bucket = (sharedPostings?.get(groupKey) ?? []).map((r) => ({
              id: r.id,
              ord_key: nativeKnown ? (r.native_seq as number) : (r.occurred_ms ?? r.received_ms),
              focus_score: r.focus_score,
            })).sort((a, b) => b.focus_score - a.focus_score
              || b.ord_key - a.ord_key || b.id - a.id);
            diag.postingsRead += bucket.length;
            // 共享桶为该组全部正分候选（穷尽），证明不成立即已耗尽。
            if (processCandidates(bucket)) diag.boundTerminations += 1;
            else diag.exhaustedGroups += 1;
            postingsDone = true;
          } else {
            let limit = Math.min(
              Math.max(agg.n, K),
              prepared.list.length > 0 ? Math.max(8192, K * 64) : Math.max(512, K * 64),
            );
            for (;;) {
              // 单组占语料主体时以分组结果驱动主键查找，避免 SQLite 先扫全组
              // 再为分组结果建自动索引（实测 100k 稀疏 187→138ms）；小组则保留
              // 优化器自由选择（events_conv 扫描探分组结果更便宜）。
              const joinKind = agg.n * 4 >= (diag.dfSum ?? 0) ? 'CROSS JOIN' : 'JOIN';
              const rows = qAll<{ id: number; ord_key: number; focus_score: number }>(
                `SELECT e.id AS id, ${orderKey} AS ord_key, p.c AS focus_score
                   FROM (SELECT rid, COUNT(*) AS c FROM (${unionAll}) GROUP BY rid) p
                   ${joinKind} events e ON e.id=p.rid
                  WHERE ${filters.join(' AND ')} AND e.source_id=? AND e.conversation_id=?
                  ORDER BY focus_score DESC, ord_key DESC, e.id DESC LIMIT ?`,
                ...matchParams, ...filterParams, group.sourceId, group.conversationId, limit,
              );
              diag.postingsRead += rows.length;
              if (processCandidates(rows)) {
                diag.boundTerminations += 1;
                postingsDone = true;
                break;
              }
              if (rows.length < limit || limit >= agg.n) {
                diag.exhaustedGroups += 1;
                postingsDone = true;
                break;
              }
              limit = Math.min(Math.max(agg.n, K), limit * 4);
            }
          }
        } catch {
          if (useSharedPostings) sharedPostingsFailed = true;
          ftsFailed = true;
          diag.ftsFallback = true;
        }
      }

      type FocusChunk = {
        tokens: string[];
        matchExpr: string;
        scoreExpr: string;
        exhausted: boolean;
        threshold: number;
        lastKey: number | null;
        lastId: number;
        offset: number;
        batchSize: number;
      };
      // 每批 FTS 查询都要在 SQL 内对命中集计分排序，批次数决定重扫成本：
      // 无文本控制时通常首批即终止，起始批取小值少读行；有抑制可能时
      // 起始批放大，减少为跳过抑制行而重扫命中集的次数。
      const initialBatch = prepared.list.length > 0
        ? Math.min(1024, Math.max(512, K * 16))
        : Math.min(256, Math.max(32, K * 4));
      const chunks: FocusChunk[] = focusChunks.map((tokens) => ({
        tokens,
        matchExpr: tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR '),
        // S5-M3.2 G01：词元两侧空格在 JS 预填充，SQL 内每词少两次字符串拼接。
        scoreExpr: tokens
          .map(() => "(CASE WHEN instr(' ' || event_fts.spaced || ' ', ?) > 0 THEN 1 ELSE 0 END)")
          .join(' + '),
        exhausted: false,
        threshold: tokens.length,
        lastKey: null,
        lastId: Number.MAX_SAFE_INTEGER,
        offset: 0,
        batchSize: initialBatch,
      }));
      const terminated = (): boolean => {
        if (pool.size < K) return false;
        const kth = [...pool.values()].sort(compare)[K - 1]!;
        let upperBound = 0;
        for (const c of chunks) upperBound += c.exhausted ? 0 : c.threshold;
        if (upperBound < kth.score) return true;
        if (upperBound > kth.score) return false;
        // 上界 == 第 K 名分数：未读候选要达到上界，必须在每个未耗尽块都取得
        // 阈值分，因而其可信次序必差于该块已读末行；任一块末行不优于第 K 名，
        // 即可证明一切未读候选同分落败。
        return chunks.some((c) => !c.exhausted && c.threshold > 0 && c.lastKey !== null
          && (c.lastKey < kth.ordKey || (c.lastKey === kth.ordKey && c.lastId <= kth.row.id)));
      };
      let cursor = 0;
      while (!postingsDone && !ftsFailed && !terminated() && chunks.some((c) => !c.exhausted)) {
        let chunk = chunks[cursor % chunks.length]!;
        while (chunk.exhausted) {
          cursor += 1;
          chunk = chunks[cursor % chunks.length]!;
        }
        cursor += 1;
        let batch: (EvidenceRow & { focus_score: number })[];
        try {
          // S5-M3.2 G01：内层只以 (id, score, ord) 三元组计分排序，正文不进
          // 排序器；外层仅为批次行按主键取回全文。排序键与旧查询逐项相同。
          const filters2 = filters.map((f) => f.replace(/\be\./g, 'e2.'));
          const orderKey2 = orderKey.replace(/\be\./g, 'e2.');
          batch = qAll<EvidenceRow & { focus_score: number }>(
            `SELECT e.id, e.source_id, e.conversation_id, e.event_key, e.actor, e.occurred_ms, e.received_ms,
                    e.native_seq, e.extract_error, e.text, s.focus_score AS focus_score
               FROM (
                 SELECT e2.id AS eid, (${chunk.scoreExpr}) AS focus_score, ${orderKey2} AS ord_key
                   FROM event_fts JOIN events e2 ON e2.id=event_fts.rowid
                  WHERE event_fts MATCH ? AND ${filters2.join(' AND ')} AND e2.source_id=? AND e2.conversation_id=?
                  ORDER BY focus_score DESC, ord_key DESC, eid DESC LIMIT ? OFFSET ?
               ) s JOIN events e ON e.id=s.eid
              ORDER BY s.focus_score DESC, s.ord_key DESC, s.eid DESC`,
            ...chunk.tokens.map((t) => ` ${t} `), chunk.matchExpr, ...filterParams,
            group.sourceId, group.conversationId, chunk.batchSize, chunk.offset,
          );
        } catch {
          ftsFailed = true;
          diag.ftsFallback = true;
          break;
        }
        diag.candidateRowsRead += batch.length;
        chunk.offset += batch.length;
        if (batch.length < chunk.batchSize) chunk.exhausted = true;
        if (batch.length > 0) {
          const last = batch[batch.length - 1]!;
          chunk.threshold = last.focus_score;
          chunk.lastKey = keyOf(last);
          chunk.lastId = last.id;
        }
        for (const row of batch) insertCandidate(row);
        chunk.batchSize = Math.min(4096, chunk.batchSize * 4);
      }
      if (!ftsFailed && !postingsDone) {
        if (terminated()) diag.boundTerminations += 1;
        else diag.exhaustedGroups += 1;
      }

      const fillers: ScoredRow[] = [];
      if (ftsFailed) {
        // FTS 异常：有界分页全资格扫描（可信降序），正分入池、零分按序凑满。
        let sKey: number | null = null;
        let sId = Number.MAX_SAFE_INTEGER;
        for (;;) {
          const batch = pageDesc('', [], 512, sKey, sId);
          diag.fallbackRowsRead += batch.length;
          if (batch.length === 0) break;
          for (const row of batch) {
            if (seen.has(row.id)) continue;
            if (isSuppressedPrepared(prepared, row)) {
              seen.add(row.id);
              diag.suppressedSkipped += 1;
              continue;
            }
            const score = scoreOf(row.text);
            seen.add(row.id);
            if (score > 0) addToPool(row, score);
            else if (fillers.length < K) {
              fillers.push({
                row, own, score, recency,
                rank: keyOf(row) + row.id / 1e12, ordKey: keyOf(row), groupKey,
              });
            }
          }
          if (batch.length < 512) break;
          const last = batch[batch.length - 1]!;
          sKey = keyOf(last);
          sId = last.id;
        }
      } else if (pool.size < K) {
        // 正分不足 K 且各块已耗尽：零分行按可信降序分页凑满，抑制行逐批跳过。
        const need = K - pool.size;
        let fKey: number | null = null;
        let fId = Number.MAX_SAFE_INTEGER;
        let fBatch = Math.min(512, Math.max(32, need * 4));
        while (fillers.length < need) {
          const batch = pageDesc('', [], fBatch, fKey, fId);
          diag.fallbackRowsRead += batch.length;
          if (batch.length === 0) break;
          for (const row of batch) {
            if (fillers.length >= need) break;
            if (seen.has(row.id)) continue;
            if (isSuppressedPrepared(prepared, row)) {
              seen.add(row.id);
              diag.suppressedSkipped += 1;
              continue;
            }
            const score = scoreOf(row.text);
            seen.add(row.id);
            fillers.push({
              row, own, score, recency,
              rank: keyOf(row) + row.id / 1e12, ordKey: keyOf(row), groupKey,
            });
          }
          const last = batch[batch.length - 1]!;
          fKey = keyOf(last);
          fId = last.id;
          if (batch.length < fBatch) break;
          fBatch = Math.min(1024, fBatch * 2); // 回退查询走可信序索引，批增长取 ×2 限制读行 overshoot
        }
      }
      const groupTop = [...pool.values(), ...fillers].sort(compare).slice(0, K);
      allFinalists.push(...groupTop);
      continue;
    }
    const needFullScan = false; // 有焦点已走上方 FTS 有界路径；此处仅无焦点降序快路径
    const direction = needFullScan ? 'ASC' : 'DESC';
    const cmp = needFullScan ? '>' : '<';
    const orderBy = `${orderExpr} ${direction}, e.id ${direction}`;
    // 降序快路径只需凑满 K 条，批大小按 K 收敛，减少为无关会话读取的行数。
    const batchSize = needFullScan ? BATCH_SIZE : Math.min(BATCH_SIZE, Math.max(32, opts.maxItems * 4));
    const groupTop: ScoredRow[] = [];
    let lastKey: number | null = null;
    let lastId = needFullScan ? -1 : Number.MAX_SAFE_INTEGER;
    let rank = 0;
    for (;;) {
      const keyset = lastKey === null ? '' : `AND (${orderExpr} ${cmp} ? OR (${orderExpr} = ? AND e.id ${cmp} ?))`;
      const batch: EvidenceRow[] = qAll<EvidenceRow>(
        `SELECT e.id, e.source_id, e.conversation_id, e.event_key, e.actor, e.occurred_ms, e.received_ms,
                e.native_seq, e.extract_error, e.text
           FROM events e
          WHERE ${filters.join(' AND ')} AND e.source_id=? AND e.conversation_id=? ${keyset}
          ORDER BY ${orderBy} LIMIT ?`,
        ...filterParams,
        group.sourceId,
        group.conversationId,
        ...(lastKey === null ? [] : [lastKey, lastKey, lastId]),
        batchSize,
      );
      if (batch.length === 0) break;
      for (const row of batch) {
        if (isSuppressedPrepared(prepared, row)) {
          diag.suppressedSkipped += 1;
          continue;
        }
        groupTop.push({
          row,
          own: row.source_id === opts.sourceId && row.conversation_id === opts.conversationId ? 1 : 0,
          score: scoreOf(row.text),
          recency,
          // 升序全扫描：rank 为可信顺序位置（越大越新）；降序快路径：先到者更优，取递减 rank。
          rank: needFullScan ? rank : Number.MAX_SAFE_INTEGER - rank,
          ordKey: nativeKnown ? (row.native_seq as number) : (row.occurred_ms ?? row.received_ms),
          groupKey,
        });
        rank += 1;
        groupTop.sort(compare);
        if (groupTop.length > opts.maxItems) groupTop.length = opts.maxItems;
      }
      const last: EvidenceRow = batch[batch.length - 1]!;
      lastKey = nativeKnown ? (last.native_seq as number) : (last.occurred_ms ?? last.received_ms);
      lastId = last.id;
      if (batch.length < batchSize) break;
      // 无相关性焦点时分数恒为 0，降序读取下后续行不可能进入 top-K。
      if (!needFullScan && groupTop.length >= opts.maxItems) break;
    }
    allFinalists.push(...groupTop);
  }

  // S5-M3.1 G04：跨组 own/score/recency 全等时，旧全扫描以组内位置 rank 定序，
  // 而组内 top-K 只需可信次序即可精确。仅当 tie 实际跨组出现时，才为涉事候选
  // 惰性恢复精确 rank，再做全局排序截断，避免常规路径付出全组计数成本。
  const tieGroups = new Map<string, Set<string>>();
  for (const c of allFinalists) {
    const key = `${c.own}|${c.score}|${c.recency}`;
    const groups = tieGroups.get(key) ?? new Set<string>();
    groups.add(c.groupKey);
    tieGroups.set(key, groups);
  }
  exactLegacyRanks(allFinalists.filter(
    (c) => (tieGroups.get(`${c.own}|${c.score}|${c.recency}`)?.size ?? 0) > 1,
  ));
  const globalTop = allFinalists.sort(compare).slice(0, Math.max(0, opts.maxItems));
  const selected = globalTop.map((item) => item.row);
  // 输出时同会话按共享可信顺序排列；会话组仍保持“当前会话优先、相关性、近期性”的确定性次序。
  const selectedGroups = new Map<string, EvidenceRow[]>();
  for (const row of selected) selectedGroups.set(`${row.source_id}\u0000${row.conversation_id}`, [...(selectedGroups.get(`${row.source_id}\u0000${row.conversation_id}`) ?? []), row]);
  const rows = [...selectedGroups.entries()]
    .map(([key, groupRows]) => {
      const nativeKnown = nativeKnownByGroup.get(key) === true;
      const ordered = [...groupRows].sort((a, b) => {
        if (nativeKnown) return (a.native_seq as number) - (b.native_seq as number) || a.id - b.id;
        const at = a.occurred_ms ?? a.received_ms;
        const bt = b.occurred_ms ?? b.received_ms;
        return at !== bt ? at - bt : a.id - b.id;
      });
      const first = groupRows[0]!;
      return { key, rows: ordered, own: first.source_id === opts.sourceId && first.conversation_id === opts.conversationId ? 1 : 0, score: Math.max(...groupRows.map((r) => scoreOf(r.text))), recency: Math.max(...groupRows.map((r) => r.occurred_ms ?? r.received_ms)) };
    })
    .sort((a, b) => a.own !== b.own ? b.own - a.own : a.score !== b.score ? b.score - a.score : a.recency !== b.recency ? b.recency - a.recency : a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
    .flatMap((group) => group.rows);

  // A16：待提取判定必须使用同一作用域；只需存在性，无需计数。
  const scopeClause = useProject
    ? '((e.source_id=? AND e.conversation_id=?) OR c.project_id=?)'
    : '(e.source_id=? AND e.conversation_id=?)';
  const scopeParams: (string | number)[] = useProject
    ? [opts.sourceId, opts.conversationId, opts.projectId as string]
    : [opts.sourceId, opts.conversationId];
  const pending = qGet<{ x: number }>(
    useProject
      ? `SELECT 1 x FROM events e
         JOIN conversations c ON c.source_id=e.source_id AND c.native_id=e.conversation_id
         WHERE e.extract_status IN ('pending','running') AND ${scopeClause} LIMIT 1`
      : `SELECT 1 x FROM events e
         WHERE e.extract_status IN ('pending','running') AND ${scopeClause} LIMIT 1`,
    ...scopeParams,
  );
  selectRecentEvidenceDiagnostics.last = diag;
  return {
    items: rows.map((r) => ({
      eventId: r.id,
      sourceId: r.source_id,
      conversationId: r.conversation_id,
      eventKey: r.event_key,
      actor: r.actor,
      occurredAtMs: r.occurred_ms,
      text: r.text.slice(0, opts.maxChars),
    })),
    extractionPending: pending !== undefined,
  };
}

/**
 * m3c：与 selectRecentEvidence 相同作用域的待提取存在性判定（own ∪ 项目会话）。
 * 非续接查询不需要近期证据条目本身，只需要该布尔值决定 coverage，
 * 避免为不会注入的证据做 FTS 预筛与逐行评分。
 */
export function recentEvidencePending(
  db: DbAdapter,
  opts: { sourceId: string; conversationId: string; projectId?: string },
): boolean {
  const useProject = opts.projectId !== undefined;
  const row = db.get<{ x: number }>(
    useProject
      ? `SELECT 1 x FROM events e
         JOIN conversations c ON c.source_id=e.source_id AND c.native_id=e.conversation_id
         WHERE e.extract_status IN ('pending','running')
           AND ((e.source_id=? AND e.conversation_id=?) OR c.project_id=?) LIMIT 1`
      : `SELECT 1 x FROM events e
         WHERE e.extract_status IN ('pending','running')
           AND (e.source_id=? AND e.conversation_id=?) LIMIT 1`,
    ...(useProject ? [opts.sourceId, opts.conversationId, opts.projectId as string] : [opts.sourceId, opts.conversationId]),
  );
  return row !== undefined;
}

/** 是否存在未完成提取（用于 coverage 与近期证据触发）。 */
export function hasPendingExtraction(db: DbAdapter, sourceId?: string, conversationId?: string): boolean {
  if (sourceId !== undefined && conversationId !== undefined) {
    const row = db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM events WHERE extract_status IN ('pending','running') AND source_id=? AND conversation_id=?",
      sourceId,
      conversationId,
    );
    return (row?.n ?? 0) > 0;
  }
  const row = db.get<{ n: number }>("SELECT COUNT(*) n FROM events WHERE extract_status IN ('pending','running')");
  return (row?.n ?? 0) > 0;
}

export { Store };
