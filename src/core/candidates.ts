/**
 * S5-M1.1：统一候选检索、路径准入与有界排序。
 *
 * 保留 S5-M1 的多路径召回、RRF/轮转融合与身份去重；本轮补齐：
 * - 查询词按现有 FTS 索引的文档频率近似 IDF 选择（不新增词表/迁移）；
 * - 路径相关性准入（路径命中不等于相关）；
 * - 日历时区时间窗与事实发生时间（occurred_ms）语义；
 * - 来源质量、作用域、查询相关性、独立证据质量等有界排序信号。
 */
import type { DbAdapter } from './db';
import type { MemoryRow } from './memory';
import {
  buildRecallExpression,
  exactTerms,
  normalizeText,
  recallFragments,
  type RecallFragment,
} from './tokenize';
import { expandConceptTerms, resolveAlias, semanticSimilarity, understandQuery } from './semantic';
import {
  assessFacetRelevance, facetAdmissionThreshold, isMultiClauseQuery, querySlots,
  resolveRetrievalConfig,
  type EmbeddingCandidateHit, type FacetAssessment, type ResolvedRetrievalConfig,
  type RetrievalConfig,
} from './retrieval';
import {
  assessEmbeddingAdmission, canonicalMemoryText, contentFingerprint,
  type EmbeddingAdmissionAssessment,
} from './embedding';
import {
  expansionTermsForText, getEntity, listAliases, normalizeAliasName,
  resolveEntitiesForText, type EntityScope, type TextMention,
} from './entity';

export const CANDIDATE_PATHS = ['lexical', 'subject', 'temporal', 'scope', 'evidence', 'recent', 'exact', 'semantic', 'embedding', 'entity'] as const;
export type CandidatePath = (typeof CANDIDATE_PATHS)[number];

export const PATH_WEIGHT: Record<CandidatePath, number> = {
  lexical: 1,
  subject: 2,
  temporal: 1,
  scope: 1,
  evidence: 1.5,
  recent: 1,
  exact: 3,
  semantic: 1.6,
  embedding: 1.6,
  entity: 2,
};

export type CandidateHit = { path: CandidatePath; rank: number; raw: number | null };

export type CandidateFactors = {
  base: number;
  recency: number;
  temporal: number;
  evidence: number;
  multiplier: number;
  /** S5-M1.1：来源、作用域、查询相关性、证据质量与精确匹配。 */
  authority: number;
  scope: number;
  relevance: number;
  evidenceQuality: number;
  exact: number;
  /** 当前查询的词法路径名次信号；仅衡量内容相关性，不等同于证据数量。 */
  lexical: number;
  /** S5-M3：本地语义信号（概念+n-gram）或可选 Embedding 相似度，有界。 */
  semantic: number;
  qualityMultiplier: number;
};

export type CandidateAdmission = {
  admitted: boolean;
  relevance: number;
  threshold: number;
  reasons: string[];
  rejected: string[];
};

export type CandidateExplain = {
  paths: CandidatePath[];
  hits: CandidateHit[];
  factors: CandidateFactors;
  skipped: CandidatePath[];
  admission: CandidateAdmission;
  /** S5-M3.1 S01–S03：属性/关系/主体/时态/极性分面评估。 */
  facet: FacetAssessment;
  /** S5-M3.2：版本级 Embedding 命中与无词汇重合准入评估（仅 embedding 路径命中时）。 */
  embedding?: { hit: EmbeddingCandidateHit; assessment: EmbeddingAdmissionAssessment };
  /** S5-M3.2 D1：实体注册表命中（已消歧实体/歧义/项目提及/同主体扩展）。 */
  entity?: {
    entityIds: string[];
    ambiguous: boolean;
    terms: string[];
    source: 'registry' | 'project' | 'related-subject';
  };
};

export type Candidate = { row: MemoryRow; fused: number; score: number; explain: CandidateExplain };

export type TemporalWindow = {
  fromMs: number;
  toMs: number;
  reason: string;
  semantics: 'calendar' | 'duration' | 'explicit_range';
  timeZone: string;
  timeZoneSource: 'caller' | 'environment' | 'process' | 'utc_fallback';
};

export type CandidateQuery = {
  text: string;
  nowMs: number;
  intent: 'auto_recall' | 'extract_baseline' | 'explicit_query';
  projectId?: string;
  conversationKey?: string;
  eventIds?: number[];
  temporal?: TemporalWindow | null;
  /** 调用方时区；缺省依次采用 UMCM_TIMEZONE、进程时区、UTC。 */
  timeZone?: string;
  maxCandidates: number;
  perPathLimit?: number;
  rrfK?: number;
  fusion?: 'rrf' | 'interleave';
  /** S5-M3.1 R02：九机制独立开关配置（贯穿 candidates/retrieve/context）。 */
  retrieval?: RetrievalConfig;
  /** Q03 路径消融：缺省启用全部路径；显式列表只启用所列路径。 */
  enabledPaths?: CandidatePath[];
  /** R02/Q02 排序方案对照；缺省为 m11，不改变既有调用行为。 */
  rankingVariant?: 'm11' | 'm11_no_lexical' | 'm11_lexical_primary' | 'rrf' | 'rrf_evidence' | 'rrf_scope' | 'rrf_temporal' | 'rrf_relevance' | 'legacy' | 'm3' | 'm3_no_semantic' | 'm3_semantic_rerank';
  accept?: (row: MemoryRow) => boolean;
  /** PERF-A2: batch-prime per-candidate state for a path's actual rows
   * before accept filtering (bounded by the path row set, not DB size). */
  primeCandidates?: (rows: readonly MemoryRow[]) => void;
};

export type QueryTerm = { token: string; kind: RecallFragment['kind']; documentFrequency: number; idf: number; selected: boolean; corpusSize?: number };
export type CandidateResult = {
  candidates: Candidate[];
  diagnostics: {
    pathsRun: CandidatePath[];
    pathsSkipped: CandidatePath[];
    perPathCount: Record<string, number>;
    perPathCapped: Record<string, number>;
    temporal: TemporalWindow | null;
    rrfK: number;
    fusion: 'rrf' | 'interleave' | 'max';
    enabledPaths: CandidatePath[];
    rankingVariant: NonNullable<CandidateQuery['rankingVariant']>;
    fragments: string[];
    queryTerms: QueryTerm[];
    admissionThreshold: number;
    candidatesBeforeAdmission: number;
    candidatesRejectedByAdmission: number;
    semanticConcepts: string[];
    semanticExpandedTerms: string[];
    /** S5-M3.1 R02：有效开关、等价标记、每路径候选/准入/耗时与准入统计。 */
    retrieval: {
      config: ResolvedRetrievalConfig;
      fusionEffective: 'rrf' | 'interleave' | 'max';
      perPath: Record<string, { count: number; capped: number; admittedHits: number; admittedOnlyVia: number; timingMs: number }>;
      admission: { before: number; admitted: number; rejected: number; facetRejected: number };
      /** S5-M3.2：Embedding 路径命中接收/复验丢弃/降级诊断。 */
      embedding: {
        status: ResolvedRetrievalConfig['embeddingStatus'];
        hitsReceived: number;
        hitsAccepted: number;
        unversioned: number;
        dropped: Record<string, number>;
        degradation: string | null;
      };
      timingMs: { total: number };
      /** S5-M3.2 D1：实体注册表诊断（与静态 entityAliases 区分）。 */
      entity: {
        registryEnabled: boolean;
        staticAliasesEnabled: boolean;
        status: 'ready' | 'off' | 'unavailable';
        mentions: { aliasText: string; entityIds: string[]; canonicalNames: string[]; ambiguous: boolean; uncertain: boolean; chosenEntityId: string | null }[];
        expansionTerms: string[];
        ambiguous: boolean;
        projectMention: string | null;
        relatedSubjects: string[];
        hits: number;
        admittedHits: number;
      };
    };
  };
};

/* ------------------------------ 时间意图 ------------------------------ */

const DAY = 86_400_000;

const VALID_TIME_ZONE = new Map<string, boolean>();
function validTimeZone(zone: string): boolean {
  const cached = VALID_TIME_ZONE.get(zone);
  if (cached !== undefined) return cached;
  let valid: boolean;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(0);
    valid = true;
  } catch {
    valid = false;
  }
  if (VALID_TIME_ZONE.size >= 64) VALID_TIME_ZONE.clear();
  VALID_TIME_ZONE.set(zone, valid);
  return valid;
}

export function resolveTimeZone(caller?: string): { timeZone: string; source: TemporalWindow['timeZoneSource'] } {
  if (caller !== undefined && caller.length > 0 && validTimeZone(caller)) return { timeZone: caller, source: 'caller' };
  const env = process.env.UMCM_TIMEZONE;
  if (env !== undefined && env.length > 0 && validTimeZone(env)) return { timeZone: env, source: 'environment' };
  const processZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (typeof processZone === 'string' && processZone.length > 0 && validTimeZone(processZone)) return { timeZone: processZone, source: 'process' };
  return { timeZone: 'UTC', source: 'utc_fallback' };
}

function zonedParts(ms: number, timeZone: string): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
  return { year: get('year'), month: get('month'), day: get('day') };
}

function zonedStart(year: number, month: number, day: number, timeZone: string): number {
  const target = Date.UTC(year, month - 1, day);
  let guess = target;
  // 必须比较当地「日期+时分秒」；只比较日期会在 UTC 午夜恰好落入同一当地日期时卡住，
  // 从而把 UTC 日期边界错误地当成用户当地日历边界。
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  for (let i = 0; i < 4; i += 1) {
    const parts = formatter.formatToParts(new Date(guess));
    const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
    const represented = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
    const delta = target - represented;
    if (delta === 0) break;
    guess += delta;
  }
  return guess;
}

function addDays(year: number, month: number, day: number, days: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function validDate(year: number, month: number, day: number): boolean {
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() + 1 === month && d.getUTCDate() === day;
}

function calendarWindow(
  from: { year: number; month: number; day: number },
  toExclusive: { year: number; month: number; day: number },
  timeZone: string,
  timeZoneSource: TemporalWindow['timeZoneSource'],
  reason: string,
  semantics: TemporalWindow['semantics'],
): TemporalWindow | null {
  if (!validDate(from.year, from.month, from.day) || !validDate(toExclusive.year, toExclusive.month, toExclusive.day)) return null;
  const fromMs = zonedStart(from.year, from.month, from.day, timeZone);
  const toMs = zonedStart(toExclusive.year, toExclusive.month, toExclusive.day, timeZone);
  if (toMs <= fromMs) return null;
  return { fromMs, toMs, reason, semantics, timeZone, timeZoneSource };
}

/** 完整日期（ISO）：保持既有行为；尾部不得再跟数字，避免把 2026-11-123 截断成 2026-11-12。 */
const ISO_DATE = /(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/;
/** S5-M2 T07：完整日期「形状」探测（含 1–3 位月/日），用于阻止非法完整日期降级为低精度窗口。 */
const CN_FULL_DATE_SHAPE = /(\d{4})\s*年\s*(\d{1,3})\s*月\s*(\d{1,3})\s*[日号]/;
const ISO_FULL_DATE_SHAPE = /(\d{4})-(\d{1,3})-(\d{1,3})/;
/** 完整中文日期：必须带「日/号」，避免把「2026年11月」这类年月表达误判为完整日期。 */
const CN_DATE = /(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})\s*[日号]/;
/** 宽松完整中文日期：仅用于日期范围两端（沿用原范围解析语义）。 */
const CN_DATE_LOOSE = /(\d{4})年\s*(\d{1,2})月\s*(\d{1,2})/;
/** 仅年月。 */
const CN_YEAR_MONTH = /(\d{4})年\s*(\d{1,2})月/;
/** 仅月日（无年份），必须带「日/号」。 */
const CN_MONTH_DAY = /(\d{1,2})月\s*(\d{1,2})\s*[日号]/;

function parseFullDate(t: string, loose = false): { year: number; month: number; day: number } | null {
  const iso = ISO_DATE.exec(t);
  if (iso !== null) return { year: Number(iso[1]), month: Number(iso[2]), day: Number(iso[3]) };
  const cn = (loose ? CN_DATE_LOOSE : CN_DATE).exec(t);
  if (cn !== null) return { year: Number(cn[1]), month: Number(cn[2]), day: Number(cn[3]) };
  return null;
}

function parseMonthDay(t: string): { month: number; day: number } | null {
  const md = CN_MONTH_DAY.exec(t);
  if (md === null) return null;
  return { month: Number(md[1]), day: Number(md[2]) };
}

/** 日历表达使用当地日历边界；「最近 N 天」使用 [now-N*24h, now) 持续时间。 */
export function detectTemporalIntent(text: string, nowMs: number, callerTimeZone?: string): TemporalWindow | null {
  const t = normalizeText(text);
  const { timeZone, source } = resolveTimeZone(callerTimeZone);
  // m3c：当前当地日期仅月日/相对表达需要，惰性计算避免每次召回都建 Intl 格式化器。
  let nowCache: { year: number; month: number; day: number } | null = null;
  const now = (): { year: number; month: number; day: number } => (nowCache ??= zonedParts(nowMs, timeZone));
  const next = (date: { year: number; month: number; day: number }, days: number): { year: number; month: number; day: number } => addDays(date.year, date.month, date.day, days);
  const make = (from: { year: number; month: number; day: number }, to: { year: number; month: number; day: number }, reason: string, semantics: TemporalWindow['semantics'] = 'calendar'): TemporalWindow | null => {
    const w = calendarWindow(from, to, timeZone, source, reason, semantics);
    return w;
  };

  // F01：精度优先级 —— 完整日期范围 > 完整日期 > 年月 > 月日 > 相对表达。
  // 任何已出现的完整日期表达若无效，一律返回 null，不得静默降级为年月或其他有效窗口。
  const range = /(\d{4}[-年]\d{1,2}[-月]\d{1,2}[日号]?)\s*(?:至|到|~|—|-)\s*(\d{4}[-年]\d{1,2}[-月]\d{1,2}[日号]?)/.exec(t);
  if (range !== null) {
    const from = parseFullDate(range[1] as string, true);
    const to = parseFullDate(range[2] as string, true);
    if (from === null || to === null) return null;
    if (!validDate(from.year, from.month, from.day) || !validDate(to.year, to.month, to.day)) return null;
    return make(from, next(to, 1), `date-range:${range[0]}`, 'explicit_range');
  }
  // 起点为完整日期、终点仅写「月日」的跨月/跨年范围：同月或后续月份沿用起点年份，
  // 终点月份早于起点月份时按跨年处理（12月31日至1月2日 = 起点年份+1）。
  const rangeShort = /(\d{4}[-年]\d{1,2}[-月]\d{1,2}[日号]?)\s*(?:至|到|~|—)\s*(\d{1,2}月\s*\d{1,2}\s*[日号])/.exec(t);
  if (rangeShort !== null) {
    const from = parseFullDate(rangeShort[1] as string, true);
    const md = parseMonthDay(rangeShort[2] as string);
    if (from === null || md === null) return null;
    if (!validDate(from.year, from.month, from.day)) return null;
    // 终点月份早于起点月份：唯一确定解释是跨年；同月但日期更早属于非法范围，不得猜测。
    const toYear = md.month < from.month ? from.year + 1 : from.year;
    const to = { year: toYear, month: md.month, day: md.day };
    if (!validDate(to.year, to.month, to.day)) return null;
    if (md.month === from.month && md.day < from.day) return null;
    return make(from, next(to, 1), `date-range:${rangeShort[0]}`, 'explicit_range');
  }
  // S5-M2 T07：起点为完整日期、终点仅写「日」的省略式范围（2026年11月12日至15日）。
  // 终点沿用起点年月；终点早于起点属于歧义/非法范围，一律返回 null，不得静默猜测。
  const rangeDayOnly = /(\d{4}[-年]\d{1,2}[-月]\d{1,2}[日号]?)\s*(?:至|到|~|—)\s*(\d{1,3}\s*[日号])(?!\s*月)/.exec(t);
  if (rangeDayOnly !== null) {
    const from = parseFullDate(rangeDayOnly[1] as string, true);
    if (from === null) return null;
    if (!validDate(from.year, from.month, from.day)) return null;
    const endDay = Number(/(\d{1,3})/.exec(rangeDayOnly[2] as string)?.[1] ?? NaN);
    if (!Number.isInteger(endDay)) return null;
    const to = { year: from.year, month: from.month, day: endDay };
    if (!validDate(to.year, to.month, to.day)) return null;
    if (endDay < from.day) return null;
    return make(from, next(to, 1), `date-range:${rangeDayOnly[0]}`, 'explicit_range');
  }
  const full = parseFullDate(t, false);
  if (full !== null) {
    if (!validDate(full.year, full.month, full.day)) return null;
    return make(full, next(full, 1), `date:${full.year}-${full.month}-${full.day}`, 'explicit_range');
  }
  // S5-M2 T07：文本中已出现「完整日期形状」但严格解析失败（例如 2026年11月123日、
  // 2026-11-123、2026年2月30日）时，一律返回 null。禁止降级为年月/月日等低精度窗口。
  if (CN_FULL_DATE_SHAPE.test(t) || ISO_FULL_DATE_SHAPE.test(t)) return null;
  const ym = CN_YEAR_MONTH.exec(t);
  if (ym !== null) {
    const year = Number(ym[1]);
    const month = Number(ym[2]);
    if (month < 1 || month > 12) return null;
    const end = month === 12 ? { year: year + 1, month: 1, day: 1 } : { year, month: month + 1, day: 1 };
    return make({ year, month, day: 1 }, end, `month:${ym[0]}`);
  }
  const md = parseMonthDay(t);
  if (md !== null) {
    const single = { year: now().year, month: md.month, day: md.day };
    if (!validDate(single.year, single.month, single.day)) return null;
    return make(single, next(single, 1), `date:${single.year}-${single.month}-${single.day}`, 'explicit_range');
  }
  if (t.includes('今天') || t.includes('今日')) return make(now(), next(now(), 1), 'today');
  if (t.includes('昨天') || t.includes('昨日')) { const d = next(now(), -1); return make(d, now(), 'yesterday'); }
  if (t.includes('前天')) { const d = next(now(), -2); return make(d, next(now(), -1), 'day-before-yesterday'); }
  if (t.includes('本周') || t.includes('这周')) {
    const weekday = new Date(Date.UTC(now().year, now().month - 1, now().day)).getUTCDay();
    const monday = next(now(), -((weekday + 6) % 7));
    return make(monday, next(monday, 7), 'this-week');
  }
  if (t.includes('上周') || t.includes('上星期')) {
    const weekday = new Date(Date.UTC(now().year, now().month - 1, now().day)).getUTCDay();
    const monday = next(now(), -((weekday + 6) % 7) - 7);
    return make(monday, next(monday, 7), 'last-week');
  }
  if (t.includes('本月') || t.includes('这个月')) return make({ year: now().year, month: now().month, day: 1 }, now().month === 12 ? { year: now().year + 1, month: 1, day: 1 } : { year: now().year, month: now().month + 1, day: 1 }, 'this-month');
  if (t.includes('上月') || t.includes('上个月')) {
    const start = now().month === 1 ? { year: now().year - 1, month: 12, day: 1 } : { year: now().year, month: now().month - 1, day: 1 };
    return make(start, { year: now().year, month: now().month, day: 1 }, 'last-month');
  }
  if (t.includes('本年') || t.includes('今年')) return make({ year: now().year, month: 1, day: 1 }, { year: now().year + 1, month: 1, day: 1 }, 'this-year');
  if (t.includes('去年')) return make({ year: now().year - 1, month: 1, day: 1 }, { year: now().year, month: 1, day: 1 }, 'last-year');
  const recent = /最近\s*(\d{1,3})\s*天/.exec(t);
  if (recent !== null) {
    const n = Math.min(3650, Math.max(1, Number(recent[1])));
    return { fromMs: nowMs - n * DAY, toMs: nowMs, reason: `recent-days:${n}`, semantics: 'duration', timeZone, timeZoneSource: source };
  }
  return null;
}

const TEMPORAL_TEXT = /(\d{4}[-年]\d{1,2}[-月]\d{1,2}[日号]?|\d{4}年\s*\d{1,2}月|\d{1,2}月\s*\d{1,2}[日号]?|今天|今日|昨天|昨日|前天|本周|这周|上周|上星期|本月|这个月|上月|上个月|本年|今年|去年|最近\s*\d{1,3}\s*天|至|到)/g;

/* ------------------------------ 路径实现 ------------------------------ */

type PathRow = MemoryRow & { raw?: number; embeddingHit?: EmbeddingCandidateHit };
type PathResult = { path: CandidatePath; rows: PathRow[]; capped: number };
const SCOPE_CLAUSE = "(m.scope='global' OR (m.scope='project' AND m.scope_id=?) OR (m.scope='conversation' AND m.scope_id=?))";
const BASE_CLAUSE = ["m.status='active'", 'm.auto_recall=1', '(m.valid_from_ms IS NULL OR m.valid_from_ms<=?)', '(m.valid_to_ms IS NULL OR m.valid_to_ms>?)'].join(' AND ');
function scopeParams(q: CandidateQuery): (string | number)[] { return [q.nowMs, q.nowMs, q.projectId ?? '', q.conversationKey ?? '']; }
function baseParams(q: CandidateQuery): (string | number)[] { return [q.nowMs, q.nowMs]; }

function selectQueryTerms(db: DbAdapter, text: string, max = 12): QueryTerm[] {
  const raw = recallFragments(text, 24);
  const total = db.get<{ n: number }>("SELECT COUNT(*) n FROM memories WHERE status='active'")?.n ?? 0;
  const terms = raw.map((fragment) => {
    const expression = `"${fragment.token.replace(/"/g, '""')}"`;
    const df = db.get<{ n: number }>('SELECT COUNT(*) n FROM memory_fts WHERE memory_fts MATCH ?', expression)?.n ?? 0;
    const idf = Math.log((total + 1) / (df + 1)) + 1;
    return { token: fragment.token, kind: fragment.kind, documentFrequency: df, idf, corpusSize: total };
  });
  const prior = (kind: RecallFragment['kind']): number => (kind === 'tech' ? 8 : kind === 'word' ? 2 : kind === 'gram' ? 1.5 : 0.35);
  // 索引内存在的词优先：它们才可能产生召回；完全不存在的词 IDF 再高也不能单独把
  // 已有高辨识度词挤出 FTS 项。长查询中大量背景描述常常不存在于记忆库，不能让它们
  // 占据全部 12 个查询位。剩余槽位再按 IDF/词类补齐，以保留无答案与精确查询能力。
  const rank = (a: (typeof terms)[number], b: (typeof terms)[number]): number =>
    b.idf * prior(b.kind) - a.idf * prior(a.kind) || a.token.localeCompare(b.token);
  const present = terms.filter((term) => term.documentFrequency > 0).sort(rank);
  const absent = terms.filter((term) => term.documentFrequency === 0).sort(rank);
  const ordered = [...present, ...absent];
  const selected = new Set(ordered.slice(0, max).map((term) => term.token));
  return terms.map((term) => ({ ...term, selected: selected.has(term.token) }));
}

function lexicalPath(db: DbAdapter, q: CandidateQuery, fragments: RecallFragment[], limit: number): PathResult | null {
  const expression = buildRecallExpression(fragments);
  if (expression.length === 0) return null;
  const rows = db.all<MemoryRow & { raw: number }>(
    `SELECT m.*, bm25(memory_fts) AS raw FROM memory_fts JOIN memories m ON m.id=memory_fts.memory_id
      WHERE memory_fts MATCH ? AND ${BASE_CLAUSE} AND ${SCOPE_CLAUSE} ORDER BY raw ASC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC LIMIT ?`,
    expression, ...scopeParams(q), limit,
  );
  return { path: 'lexical', rows, capped: 0 };
}

function subjectPath(db: DbAdapter, q: CandidateQuery, terms: string[], limit: number, entityAliases = true): PathResult | null {
  if (terms.length === 0) return null;
  const scoreParts: string[] = [];
  const matchParts: string[] = [];
  const scoreParams: string[] = [];
  const matchParams: string[] = [];
  for (const term of terms) {
    const like = `%${term.replace(/[\\%_]/g, '\\$&')}%`;
    // 数字片段不能与内部 subject_key 的任意数字段建立主题关联（例如 noise-10）。
    // 数字主题只接受显式 keywords 别名；完整技术标识符仍由 exact 路径保护。
    if (/^\d+(?:\.\d+)?$/.test(term)) {
      // R02 entityAliases 关：keywords 别名不参与，数字片段无主题关联。
      if (!entityAliases) continue;
      scoreParts.push("(CASE WHEN m.keywords_json LIKE ? ESCAPE '\\' THEN 2 ELSE 0 END)");
      matchParts.push("(m.keywords_json LIKE ? ESCAPE '\\')");
      scoreParams.push(like);
      matchParams.push(like);
      continue;
    }
    if (entityAliases) {
      scoreParts.push("(CASE WHEN m.subject_key LIKE ? ESCAPE '\\' THEN 3 ELSE 0 END + CASE WHEN m.keywords_json LIKE ? ESCAPE '\\' THEN 2 ELSE 0 END)");
      matchParts.push("(m.subject_key LIKE ? ESCAPE '\\' OR m.keywords_json LIKE ? ESCAPE '\\')");
      scoreParams.push(like, like);
      matchParams.push(like, like);
    } else {
      scoreParts.push("(CASE WHEN m.subject_key LIKE ? ESCAPE '\\' THEN 3 ELSE 0 END)");
      matchParts.push("(m.subject_key LIKE ? ESCAPE '\\')");
      scoreParams.push(like);
      matchParams.push(like);
    }
  }
  if (matchParts.length === 0) return null;
  const rows = db.all<MemoryRow>(
    `SELECT m.*, (${scoreParts.join(' + ')}) AS subject_score FROM memories m
      WHERE ${BASE_CLAUSE} AND ${SCOPE_CLAUSE} AND (${matchParts.join(' OR ')})
      ORDER BY subject_score DESC, m.updated_ms DESC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC LIMIT ?`,
    ...scoreParams, ...scopeParams(q), ...matchParams, limit,
  );
  return { path: 'subject', rows, capped: 0 };
}

function temporalPath(db: DbAdapter, q: CandidateQuery, window: TemporalWindow, limit: number): PathResult {
  // 事实发生时间只接受来源事件的 occurred_ms；updated_ms 不再冒充事实时间。
  // S5-M2.1 T02：事实时间优先取版本级事实区间；事实区间未知时才回退到证据发生时间，
  // 且回退只在已知边界缺失时发生，不得把证据发生时间冒充事实时间。
  const rows = db.all<MemoryRow>(
    `SELECT m.* FROM memories m WHERE ${BASE_CLAUSE} AND ${SCOPE_CLAUSE} AND (
       EXISTS (
         SELECT 1 FROM memory_version_states vs
          WHERE vs.memory_id=m.id AND vs.revision=m.revision
            AND (vs.fact_from_ms IS NOT NULL OR vs.fact_to_ms IS NOT NULL)
            AND (vs.fact_from_ms IS NULL OR vs.fact_from_ms<?)
            AND (vs.fact_to_ms IS NULL OR vs.fact_to_ms>=?)
       )
       OR (
         NOT EXISTS (
           SELECT 1 FROM memory_version_states vs2
            WHERE vs2.memory_id=m.id AND vs2.revision=m.revision
              AND (vs2.fact_from_ms IS NOT NULL OR vs2.fact_to_ms IS NOT NULL)
         )
         AND EXISTS (
           SELECT 1 FROM memory_sources s JOIN events e ON e.id=s.event_id
            WHERE s.memory_id=m.id AND s.revision=m.revision AND e.occurred_ms>=? AND e.occurred_ms<?
         )
       )
     ) ORDER BY (SELECT MAX(e2.occurred_ms) FROM memory_sources s2 JOIN events e2 ON e2.id=s2.event_id
        WHERE s2.memory_id=m.id AND s2.revision=m.revision) DESC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC LIMIT ?`,
    ...scopeParams(q), window.toMs, window.fromMs, window.fromMs, window.toMs, limit,
  );
  return { path: 'temporal', rows, capped: 0 };
}

function scopePath(db: DbAdapter, q: CandidateQuery, limit: number): PathResult | null {
  if (q.projectId === undefined && q.conversationKey === undefined) return null;
  const rows = db.all<MemoryRow>(
    `SELECT m.* FROM memories m WHERE ${BASE_CLAUSE}
      AND ((m.scope='project' AND m.scope_id=?) OR (m.scope='conversation' AND m.scope_id=?))
      ORDER BY m.updated_ms DESC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC LIMIT ?`,
    ...baseParams(q), q.projectId ?? '', q.conversationKey ?? '', limit,
  );
  return { path: 'scope', rows, capped: 0 };
}

function evidencePath(db: DbAdapter, q: CandidateQuery, limit: number): PathResult | null {
  const ids = [...new Set(q.eventIds ?? [])].slice(0, 32);
  if (ids.length === 0) return null;
  const marks = ids.map(() => '?').join(',');
  const rows = db.all<MemoryRow>(
    `SELECT m.* FROM memories m WHERE ${BASE_CLAUSE} AND m.id IN (
       SELECT DISTINCT s.memory_id FROM memory_sources s WHERE s.event_id IN (${marks}) AND s.revision=m.revision
       UNION SELECT DISTINCT e.memory_id FROM memory_evidence_members e WHERE e.event_id IN (${marks}) AND e.revision=m.revision
     ) ORDER BY m.updated_ms DESC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC LIMIT ?`,
    ...baseParams(q), ...ids, ...ids, limit,
  );
  return { path: 'evidence', rows, capped: 0 };
}

function recentPath(db: DbAdapter, q: CandidateQuery, limit: number): PathResult {
  return { path: 'recent', rows: db.all<MemoryRow>(
    `SELECT m.* FROM memories m WHERE ${BASE_CLAUSE} AND ${SCOPE_CLAUSE} ORDER BY m.updated_ms DESC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC LIMIT ?`,
    ...scopeParams(q), limit,
  ), capped: 0 };
}

function exactPath(db: DbAdapter, q: CandidateQuery, terms: string[], limit: number, entityAliases = true): PathResult | null {
  if (terms.length === 0) return null;
  const match = terms.map(() => entityAliases
    ? '(instr(lower(m.text),lower(?))>0 OR instr(lower(m.subject_key),lower(?))>0 OR instr(lower(m.keywords_json),lower(?))>0)'
    : '(instr(lower(m.text),lower(?))>0 OR instr(lower(m.subject_key),lower(?))>0)').join(' OR ');
  const params = terms.flatMap((term) => (entityAliases ? [term, term, term] : [term, term]));
  // 等价优化：按作用域拆三分支（与 SCOPE_CLAUSE 逐项等价；global 的
  // scope_id='*' 由表 CHECK 保证），每分支走 memory_scope 索引按
  // updated_ms 序扫描、命中满 limit 即早停（原 OR 计划全表扫描+临时
  // B 树排序）。分支各取 limit 后按原全序归并截断，结果逐行一致；
  // 稀疏命中时分支仍全扫该作用域，代价与原实现同量级。
  const branches: { clause: string; params: (string | number)[] }[] = [
    { clause: "m.scope='global' AND m.scope_id='*'", params: [] },
    { clause: "m.scope='project' AND m.scope_id=?", params: [q.projectId ?? ''] },
    { clause: "m.scope='conversation' AND m.scope_id=?", params: [q.conversationKey ?? ''] },
  ];
  const rows: MemoryRow[] = [];
  for (const branch of branches) {
    rows.push(...db.all<MemoryRow>(
      `SELECT m.* FROM memories m WHERE ${BASE_CLAUSE} AND ${branch.clause} AND (${match}) ORDER BY m.updated_ms DESC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC LIMIT ?`,
      ...baseParams(q), ...branch.params, ...params, limit,
    ));
  }
  const cmpText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  rows.sort((a, b) => b.updated_ms - a.updated_ms
    || cmpText(a.subject_key, b.subject_key) || cmpText(a.scope, b.scope)
    || cmpText(a.scope_id, b.scope_id) || cmpText(a.id, b.id));
  return { path: 'exact', rows: rows.slice(0, limit), capped: 0 };
}

/* ------------------------------ 实体注册表接入（S5-M3.2 D1） ------------------------------
 * 查询理解用 resolveEntitiesForText（作用域感知：global + 当前 project /
 * conversation 分别解析后合并提及）；扩展词只来自 active 别名/规范名
 * （expansionTermsForText 已排除 pending/推测/撤销）。歧义提及保留全部候选
 * 实体、不强选；实体命中只增强发现，准入仍走时间/作用域/证据/分面治理
 * （BASE+SCOPE 子句与 facet/admission 不因实体命中而绕过）。
 */
export type EntityQueryContext = {
  status: 'ready' | 'off' | 'unavailable';
  mentions: TextMention[];
  expansionTerms: string[];
  /** entityId -> 该实体全部 active 名称（规范名+别名）与提及别名。 */
  entityTerms: Map<string, { canonicalName: string; terms: string[]; mentionAliases: string[]; ambiguousMention: boolean }>;
  ambiguous: boolean;
  projectMention: string | null;
};

function entityScopes(q: CandidateQuery): EntityScope[] {
  const scopes: EntityScope[] = [];
  if (q.projectId !== undefined && q.projectId.length > 0) scopes.push({ scope: 'project', scopeId: q.projectId });
  if (q.conversationKey !== undefined && q.conversationKey.length > 0) {
    // 非规范会话键（旧调用方）不进实体作用域解析，避免抛错阻断检索；
    // global 实体仍可见，会话级实体在规范键下才参与。
    let canonical = false;
    try {
      const parsed: unknown = JSON.parse(q.conversationKey);
      canonical = Array.isArray(parsed) && parsed.length === 2
        && parsed.every((x) => typeof x === 'string' && x.length > 0);
    } catch { canonical = false; }
    if (canonical) scopes.push({ scope: 'conversation', scopeId: q.conversationKey });
    else if (scopes.length === 0) scopes.push({ scope: 'global', scopeId: '*' });
  }
  if (scopes.length === 0) scopes.push({ scope: 'global', scopeId: '*' });
  return scopes;
}

const compactName = (s: string): string => normalizeAliasName(s).replace(/[\s\-_·.]+/g, '');

export function resolveEntityQueryContext(
  db: DbAdapter, q: CandidateQuery, enabled: boolean,
): EntityQueryContext {
  const empty: EntityQueryContext = {
    status: enabled ? 'ready' : 'off', mentions: [], expansionTerms: [],
    entityTerms: new Map(), ambiguous: false, projectMention: null,
  };
  if (!enabled) return empty;
  try {
    const mentions: TextMention[] = [];
    const seenMention = new Set<string>();
    const terms = new Set<string>();
    for (const scope of entityScopes(q)) {
      const resolution = resolveEntitiesForText(db, q.text, scope, { atMs: q.nowMs, limit: 2000 });
      for (const mention of resolution.mentions) {
        const key = `${mention.start}:${mention.end}:${mention.candidates.map((c) => c.entityId).sort().join(',')}`;
        if (seenMention.has(key)) continue;
        seenMention.add(key);
        mentions.push(mention);
      }
      // 等价优化：expansionTermsForText 内部会再次 resolveEntitiesForText；
      // 本作用域无提及时其扩展词必为空（实体集为空），跳过第二次解析。
      if (resolution.mentions.length > 0) {
        for (const term of expansionTermsForText(db, q.text, scope, { atMs: q.nowMs, limit: 64 }).terms) {
          terms.add(term);
        }
      }
    }
    const entityTerms: EntityQueryContext['entityTerms'] = new Map();
    for (const mention of mentions) {
      for (const candidate of mention.candidates) {
        let entry = entityTerms.get(candidate.entityId);
        if (entry === undefined) {
          const entity = getEntity(db, candidate.entityId);
          const names = new Set<string>();
          // R17：实体区间不覆盖查询时点时规范名不进实体词（提及层已过滤，纵深防御）。
          const entityCovers = entity !== undefined
            && (entity.validFromMs === null || entity.validFromMs <= q.nowMs)
            && (entity.validToMs === null || entity.validToMs > q.nowMs);
          if (entity !== undefined && entityCovers) names.add(entity.canonicalName);
          names.add(candidate.canonicalName);
          for (const alias of entityCovers ? listAliases(db, { entityId: candidate.entityId, status: 'active', limit: 100 }) : []) {
            if (alias.validFromMs !== null && alias.validFromMs > q.nowMs) continue;
            if (alias.validToMs !== null && alias.validToMs <= q.nowMs) continue;
            // 别名作用域须对当前查询可见（global 或当前 project/conversation）。
            const visible = alias.scope === 'global'
              || (alias.scope === 'project' && alias.scopeId === q.projectId)
              || (alias.scope === 'conversation' && alias.scopeId === q.conversationKey);
            if (visible) names.add(alias.aliasText);
          }
          entry = {
            canonicalName: candidate.canonicalName, terms: [...names],
            mentionAliases: [], ambiguousMention: false,
          };
          entityTerms.set(candidate.entityId, entry);
        }
        if (!entry.mentionAliases.includes(mention.aliasText)) entry.mentionAliases.push(mention.aliasText);
        if (mention.ambiguous) entry.ambiguousMention = true;
        for (const term of entry.terms) terms.add(term);
      }
    }
    // 项目提及：查询显式提到当前项目名/别名（分隔符不敏感、名称分段）时，
    // 该项目作用域事实获得实体发现信号；不提及则不因作用域关联放行。
    let projectMention: string | null = null;
    if (q.projectId !== undefined && q.projectId.length > 0) {
      const project = db.get<{ name: string; aliases_json: string }>(
        "SELECT name, aliases_json FROM projects WHERE id=? AND status='active'", q.projectId,
      );
      if (project !== undefined) {
        let aliases: string[] = [];
        try { aliases = JSON.parse(project.aliases_json) as string[]; } catch { aliases = []; }
        const queryCompact = compactName(q.text);
        for (const name of [project.name, ...aliases]) {
          const segments = normalizeAliasName(name).split(/[\s\-_·.]+/).filter((s) => compactName(s).length >= 3);
          const hit = compactName(name).length >= 3 && queryCompact.includes(compactName(name))
            || segments.some((s) => queryCompact.includes(compactName(s)));
          if (hit) { projectMention = name; break; }
        }
      }
    }
    return {
      status: 'ready', mentions, expansionTerms: [...terms].slice(0, 64),
      entityTerms, ambiguous: mentions.some((m) => m.ambiguous), projectMention,
    };
  } catch (err) {
    // 旧库无 007 表等情形：实体路径降级为不可用，不阻断普通检索。
    const message = err instanceof Error ? err.message : String(err);
    if (/no such table|no such column/i.test(message)) return { ...empty, status: 'unavailable' };
    throw err;
  }
}

/** 文档实体命中判定：区分已消歧（命中规范名/区分性别名）与歧义（仅共享别名）。 */
// 等价优化：无实体提及时不做逐候选 normalize/compact；有实体时词的
// norm/compact 与提及别名 norm 按 ctx 对象身份缓存（ctx 每查询新建，
// WeakMap 随之回收，无跨查询失效问题），判定逐项不变。
type PreparedEntityTerms = {
  entityId: string;
  ambiguousMention: boolean;
  mentionNorms: Set<string>;
  terms: { term: string; norm: string; compact: string }[];
}[];
const PREPARED_ENTITY_TERMS = new WeakMap<EntityQueryContext, PreparedEntityTerms>();
export function entityHitForRow(
  ctx: EntityQueryContext, row: MemoryRow,
): { entityIds: string[]; ambiguous: boolean; terms: string[] } {
  if (ctx.entityTerms.size === 0) return { entityIds: [], ambiguous: false, terms: [] };
  let prepared = PREPARED_ENTITY_TERMS.get(ctx);
  if (prepared === undefined) {
    prepared = [...ctx.entityTerms.entries()].map(([entityId, entry]) => ({
      entityId,
      ambiguousMention: entry.ambiguousMention,
      mentionNorms: new Set(entry.mentionAliases.map((alias) => normalizeAliasName(alias))),
      terms: entry.terms.map((term) => ({
        term, norm: normalizeAliasName(term), compact: compactName(term),
      })),
    }));
    PREPARED_ENTITY_TERMS.set(ctx, prepared);
  }
  const haystack = normalizeText(`${row.subject_key}\n${row.keywords_json}\n${row.text}`);
  const hayCompact = compactName(haystack);
  const entityIds: string[] = [];
  const hitTerms: string[] = [];
  let ambiguous = false;
  for (const entry of prepared) {
    const matched = entry.terms.filter(({ norm, compact }) =>
      norm.length >= 2 && (haystack.includes(norm)
        || (compact.length >= 3 && hayCompact.includes(compact))));
    if (matched.length === 0) continue;
    hitTerms.push(...matched.map(({ term }) => term));
    const distinguishing = matched.some(({ norm }) => !entry.mentionNorms.has(norm));
    if (entry.ambiguousMention && !distinguishing) ambiguous = true;
    else entityIds.push(entry.entityId);
  }
  return { entityIds, ambiguous, terms: [...new Set(hitTerms)] };
}

function entityPath(
  db: DbAdapter, q: CandidateQuery, ctx: EntityQueryContext, limit: number,
): PathResult | null {
  const terms = ctx.expansionTerms.filter((t) => normalizeAliasName(t).length >= 2).slice(0, 32);
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (terms.length > 0) {
    clauses.push(`(${terms.map(() => '(instr(lower(m.text),lower(?))>0 OR instr(lower(m.subject_key),lower(?))>0 OR instr(lower(m.keywords_json),lower(?))>0)').join(' OR ')})`);
    params.push(...terms.flatMap((term) => [term, term, term]));
  }
  if (ctx.projectMention !== null && q.projectId !== undefined) {
    clauses.push("(m.scope='project' AND m.scope_id=?)");
    params.push(q.projectId);
  }
  if (clauses.length === 0) return null;
  const rows = db.all<MemoryRow>(
    `SELECT m.* FROM memories m WHERE ${BASE_CLAUSE} AND ${SCOPE_CLAUSE} AND (${clauses.join(' OR ')})
      ORDER BY m.updated_ms DESC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC LIMIT ?`,
    ...scopeParams(q), ...params, limit,
  );
  return rows.length === 0 ? null : { path: 'entity', rows, capped: 0 };
}

/** 同主体相关事实扩展的主体抽取：文档领起主体（非用户本人泛称）。 */
export function leadSubjectOf(text: string): string | null {
  const t = text.trim();
  const ascii = /^([A-Za-z][A-Za-z0-9_-]{1,30})(?=[\s，。；;、:：])/.exec(t);
  if (ascii !== null) return ascii[1] as string;
  const m = /^([\u3400-\u9fff]{2,4}?)(?=是|在|每|向|的|只|已|会|把|靠|为|得名|负责|住|工作|平时|白天|凌晨|不|和|与)/.exec(t);
  if (m === null) return null;
  const subject = m[1] as string;
  if (/^(用户|我|项目|仓库|这个|那个|这台|那台|这把|那把|这只|那只|族谱|朋友|同事|家人)$/.test(subject)) return null;
  return subject;
}

/**
 * S5-M3 S03：可选语义候选路径。先以概念扩展词经 FTS/主题键有界预筛选，
 * 再以本地概念+n-gram 相似度重排；只发现候选，仍受 BASE/SCOPE 与准入治理。
 * 无 Embedding 时亦可运行；语义分过低不准入，避免无答案误注入。
 */
function semanticPath(
  db: DbAdapter, q: CandidateQuery, limit: number, expanded: string[],
  understanding: ReturnType<typeof understandQuery>,
  opts: { conceptVocabulary: boolean; ngramPath: boolean; admission: boolean } = { conceptVocabulary: true, ngramPath: true, admission: true },
  // 等价优化：未惩罚语义分按 id 传出，后处理对未入语义池候选复用同一
  // semanticSimilarity 结果（同 query/opts/文档串），不再重算。
  scoreSink?: Map<string, number>,
): PathResult | null {
  if (!opts.conceptVocabulary && !opts.ngramPath) return null;
  const fragments: RecallFragment[] = [
    ...recallFragments(q.text, 12),
    ...expanded.map((token) => ({ token, kind: 'word' as const })),
  ];
  const expression = buildRecallExpression(fragments);
  if (expression.length === 0) return null;
  const rows = db.all<MemoryRow & { raw: number }>(
    `SELECT m.*, bm25(memory_fts) AS raw FROM memory_fts JOIN memories m ON m.id=memory_fts.memory_id
      WHERE memory_fts MATCH ? AND ${BASE_CLAUSE} AND ${SCOPE_CLAUSE} ORDER BY raw ASC LIMIT ?`,
    expression, ...scopeParams(q), Math.max(limit * 2, 80),
  );
  // 排除词只规范化一次；行文本规范化每行至多一次（原每排除词重算两遍）。
  const normalizedExclusions = understanding.exclusionTerms
    .filter((excl) => excl.length >= 2).map((excl) => normalizeText(excl));
  const scored = rows
    .map((row) => {
      const sim = semanticSimilarity(q.text, `${row.subject_key}\n${row.keywords_json}\n${row.text}`, opts);
      scoreSink?.set(row.id, sim.score);
      let score = sim.score;
      // 否定/排除：被排除词出现在记忆中时降权（不直接删除，交准入与排序）。
      if (normalizedExclusions.length > 0) {
        const normalizedRow = normalizeText(row.text);
        for (const excl of normalizedExclusions) {
          if (normalizedRow.includes(excl)) score *= 0.4;
        }
      }
      return { row: { ...row, raw: score }, score };
    })
    // 候选池宽、ContextPlan 严：准入开启时语义池阈值放宽，精准化由分面准入承担。
    .filter((x) => x.score >= (opts.admission ? 0.2 : 0.28))
    .sort((a, b) => b.score - a.score || a.row.id.localeCompare(b.row.id))
    .slice(0, limit)
    .map((x) => x.row);
  return scored.length === 0 ? null : { path: 'semantic', rows: scored, capped: 0 };
}

/**
 * S5-M3.2 Embedding 路径：协调层异步预计算的版本级候选（embeddingCandidates）
 * 或同步注入检索（embeddingSearch）进入统一候选引擎。命中先经权威库复验：
 * 资格（status/auto_recall）/双时间窗/作用域由 BASE+SCOPE 判定，revision 与
 * 内容指纹须与当前版本精确一致（历史命中丢弃、绝不映射当前版），模型/索引
 * 身份须与期望一致，source_required 事实须有当前版本证据，注入的抑制检查
 * 判定删除/抑制。任一失败只丢弃该命中并计数；检索注入抛错整体降级回
 * M3.1 路径，绝不阻断普通查询。
 */
export type EmbeddingPathDiagnostics = {
  hitsReceived: number;
  hitsAccepted: number;
  unversioned: number;
  dropped: Record<string, number>;
  degradation: string | null;
  acceptedScores: number[];
};

function embeddingPath(
  db: DbAdapter, q: CandidateQuery, limit: number,
): { result: PathResult | null; diagnostics: EmbeddingPathDiagnostics } {
  const diagnostics: EmbeddingPathDiagnostics = {
    hitsReceived: 0, hitsAccepted: 0, unversioned: 0,
    dropped: {}, degradation: q.retrieval?.embeddingDegradation ?? null, acceptedScores: [],
  };
  const drop = (reason: string): void => {
    diagnostics.dropped[reason] = (diagnostics.dropped[reason] ?? 0) + 1;
  };
  let rawHits: EmbeddingCandidateHit[] = [];
  if (Array.isArray(q.retrieval?.embeddingCandidates)) {
    rawHits = q.retrieval.embeddingCandidates;
  } else if (typeof q.retrieval?.embeddingSearch === 'function') {
    try {
      rawHits = q.retrieval.embeddingSearch(q.text, limit) ?? [];
    } catch (err) {
      diagnostics.degradation = `embedding_search_error:${err instanceof Error ? err.message : String(err)}`;
      return { result: null, diagnostics };
    }
  } else {
    return { result: null, diagnostics };
  }
  diagnostics.hitsReceived = rawHits.length;
  // 形状校验 + 同 memory 去重（保留最高分；同分保留带版本身份者）。
  const byId = new Map<string, EmbeddingCandidateHit>();
  for (const hit of rawHits) {
    if (hit === null || typeof hit !== 'object'
      || typeof hit.memoryId !== 'string' || hit.memoryId.length === 0
      || typeof hit.score !== 'number' || !Number.isFinite(hit.score)) {
      drop('malformed_hit');
      continue;
    }
    const prev = byId.get(hit.memoryId);
    if (prev === undefined || hit.score > prev.score
      || (hit.score === prev.score && prev.revision === undefined && hit.revision !== undefined)) {
      byId.set(hit.memoryId, hit);
    }
  }
  const hits = [...byId.values()].sort((a, b) => b.score - a.score || a.memoryId.localeCompare(b.memoryId));
  if (hits.length === 0) return { result: null, diagnostics };
  const ids = hits.map((h) => h.memoryId);
  const marks = ids.map(() => '?').join(',');
  const rows = db.all<MemoryRow & { has_evidence: number }>(
    `SELECT m.*,
       (EXISTS (SELECT 1 FROM memory_sources s WHERE s.memory_id=m.id AND s.revision=m.revision)
        OR EXISTS (SELECT 1 FROM memory_evidence_members e WHERE e.memory_id=m.id AND e.revision=m.revision)) AS has_evidence
     FROM memories m WHERE ${BASE_CLAUSE} AND ${SCOPE_CLAUSE} AND m.id IN (${marks})`,
    ...scopeParams(q), ...ids,
  );
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const expected = q.retrieval?.embeddingIdentity ?? null;
  const accepted: PathRow[] = [];
  for (const hit of hits) {
    const row = rowById.get(hit.memoryId);
    if (row === undefined) { drop('not_eligible_scope_or_time'); continue; }
    if (hit.revision === undefined) diagnostics.unversioned += 1;
    else if (hit.revision !== row.revision) { drop('stale_revision'); continue; }
    if (expected !== null) {
      const fields = ['providerId', 'modelId', 'modelVersion', 'indexVersion', 'normalizationVersion', 'dimension'] as const;
      let identityOk = true;
      for (const field of fields) {
        const want = expected[field];
        if (want === undefined) continue;
        if (hit[field] === undefined) { drop('identity_unverified'); identityOk = false; break; }
        if (hit[field] !== want) { drop('identity_mismatch'); identityOk = false; break; }
      }
      if (!identityOk) continue;
    }
    if (hit.contentFingerprint !== undefined && hit.contentFingerprint !== null) {
      const current = contentFingerprint(canonicalMemoryText(row),
        hit.normalizationVersion ?? undefined);
      if (current !== hit.contentFingerprint) { drop('fingerprint_mismatch'); continue; }
    }
    if (row.source_required === 1 && Number(row.has_evidence) !== 1) {
      drop('evidence_missing');
      continue;
    }
    const suppressionCheck = q.retrieval?.embeddingSuppressionCheck;
    if (typeof suppressionCheck === 'function') {
      let suppressed: boolean;
      try {
        suppressed = suppressionCheck(row);
      } catch {
        drop('suppression_check_error');
        continue;
      }
      if (suppressed) { drop('suppressed'); continue; }
    }
    accepted.push({ ...row, raw: hit.score, embeddingHit: hit });
    if (accepted.length >= limit) break;
  }
  diagnostics.hitsAccepted = accepted.length;
  diagnostics.acceptedScores = accepted.map((row) => row.raw as number);
  return {
    result: accepted.length === 0 ? null : { path: 'embedding', rows: accepted, capped: 0 },
    diagnostics,
  };
}

/* ------------------------------ 融合 ------------------------------ */

type Acc = { fused: number; hits: CandidateHit[]; row: MemoryRow; embeddingHit?: EmbeddingCandidateHit };
/**
 * 路径证据族：lexical/subject/exact/semantic/embedding 都源于同一内容匹配，
 * 重复命中是相关证据而非独立证据。RRF 内同族后续命中按 0.35 衰减叠加，
 * 避免弱主题事实靠多条相关路径重复加分压过意图匹配（S5-M3.1 S02）。
 * temporal/scope/recent 为关联族，evidence 为独立证据族。
 */
const PATH_FAMILY: Record<CandidatePath, string> = {
  lexical: 'content', subject: 'content', exact: 'content', semantic: 'content', embedding: 'content', entity: 'content',
  temporal: 'association', scope: 'association', recent: 'association', evidence: 'evidence',
};
const CORRELATED_PATH_DECAY = 0.35;

export function reciprocalRankFusion(lists: PathResult[], k: number): Map<string, Acc> {
  const acc = new Map<string, Acc>();
  const familiesSeen = new Map<string, Set<string>>();
  for (const list of lists) list.rows.forEach((row, index) => {
    const hit: CandidateHit = { path: list.path, rank: index + 1, raw: typeof row.raw === 'number' ? row.raw : null };
    const family = PATH_FAMILY[list.path];
    const seen = familiesSeen.get(row.id) ?? new Set<string>();
    const decay = seen.has(family) ? CORRELATED_PATH_DECAY : 1;
    seen.add(family);
    familiesSeen.set(row.id, seen);
    const contribution = decay * PATH_WEIGHT[list.path] / (k + index + 1);
    const prev = acc.get(row.id);
    if (prev === undefined) acc.set(row.id, { fused: contribution, hits: [hit], row, ...(row.embeddingHit !== undefined ? { embeddingHit: row.embeddingHit } : {}) });
    else { prev.fused += contribution; prev.hits.push(hit); if (row.embeddingHit !== undefined) prev.embeddingHit = row.embeddingHit; }
  });
  return acc;
}

/** R02 rrfFusion=off：只取最强单路径分，重复路径命中不叠加（消融对照）。 */
export function maxPathFusion(lists: PathResult[], k: number): Map<string, Acc> {
  const acc = new Map<string, Acc>();
  for (const list of lists) list.rows.forEach((row, index) => {
    const hit: CandidateHit = { path: list.path, rank: index + 1, raw: typeof row.raw === 'number' ? row.raw : null };
    const contribution = PATH_WEIGHT[list.path] / (k + index + 1);
    const prev = acc.get(row.id);
    if (prev === undefined) acc.set(row.id, { fused: contribution, hits: [hit], row, ...(row.embeddingHit !== undefined ? { embeddingHit: row.embeddingHit } : {}) });
    else { prev.fused = Math.max(prev.fused, contribution); prev.hits.push(hit); if (row.embeddingHit !== undefined) prev.embeddingHit = row.embeddingHit; }
  });
  return acc;
}

export function interleaveFusion(lists: PathResult[], k: number): Map<string, Acc> {
  const acc = new Map<string, Acc>();
  const queues = lists.map((l) => ({ path: l.path, rows: l.rows.map((row, index) => ({ row, rank: index + 1 })) }));
  const seen = new Set<string>();
  let position = 0;
  let remaining = queues.reduce((n, q) => n + q.rows.length, 0);
  while (remaining > 0) for (const queue of queues) {
    const next = queue.rows.shift();
    if (next === undefined) continue;
    remaining -= 1;
    const hit: CandidateHit = { path: queue.path, rank: next.rank, raw: typeof next.row.raw === 'number' ? next.row.raw : null };
    const prev = acc.get(next.row.id);
    if (prev !== undefined) { prev.hits.push(hit); if (next.row.embeddingHit !== undefined) prev.embeddingHit = next.row.embeddingHit; continue; }
    if (seen.has(next.row.id)) continue;
    seen.add(next.row.id);
    position += 1;
    acc.set(next.row.id, { fused: PATH_WEIGHT[queue.path] / (k + position), hits: [hit], row: next.row, ...(next.row.embeddingHit !== undefined ? { embeddingHit: next.row.embeddingHit } : {}) });
  }
  return acc;
}

/* ------------------------------ 有界排序 ------------------------------ */

export const RANK_ALPHA = { recency: 0.2, temporal: 0.2, evidence: 0.1, authority: 0.2, scope: 0.12, relevance: 0.2, evidenceQuality: 0.08, exact: 0.1, lexical: 0.3, semantic: 0.35 } as const;
const RECENCY_HALF_LIFE_DAYS = 30;
const EVIDENCE_SATURATION_K = 3;
export const ADMISSION_THRESHOLD = 0.5;

function bounded(signal: number, alpha: number): number {
  return 1 + alpha * (Math.min(1, Math.max(0, signal)) - 0.5);
}

export function scoreCandidate(
  row: MemoryRow,
  base: number,
  evidenceCount: number,
  nowMs: number,
  temporal: TemporalWindow | null,
  quality: Partial<Pick<CandidateFactors, 'authority' | 'scope' | 'relevance' | 'evidenceQuality' | 'exact' | 'lexical' | 'semantic'>> = {},
  factTimeMs: number | null = null,
): CandidateFactors {
  const days = row.updated_ms > 0 ? Math.max(0, (nowMs - row.updated_ms) / DAY) : Number.NaN;
  const recency = Number.isFinite(days) ? 0.5 ** (days / RECENCY_HALF_LIFE_DAYS) : 0.5;
  let temporalSignal = 0.5;
  if (temporal !== null) {
    const at = factTimeMs;
    temporalSignal = at !== null && at >= temporal.fromMs && at < temporal.toMs ? 1 : 0.5;
  }
  const n = Math.max(0, evidenceCount);
  const evidence = n === 0 ? 0.5 : Math.min(1, 0.5 + 0.5 * (n / (n + EVIDENCE_SATURATION_K)));
  const multiplier = bounded(recency, RANK_ALPHA.recency) * bounded(temporalSignal, RANK_ALPHA.temporal) * bounded(evidence, RANK_ALPHA.evidence);
  const authority = quality.authority ?? 0.5;
  const scope = quality.scope ?? 0.5;
  const relevance = quality.relevance ?? 0.5;
  const evidenceQuality = quality.evidenceQuality ?? 0.5;
  const exact = quality.exact ?? 0.5;
  const lexical = quality.lexical ?? 0.5;
  const semantic = quality.semantic ?? 0.5;
  const qualityMultiplier = bounded(authority, RANK_ALPHA.authority) * bounded(scope, RANK_ALPHA.scope) * bounded(relevance, RANK_ALPHA.relevance) * bounded(evidenceQuality, RANK_ALPHA.evidenceQuality) * bounded(exact, RANK_ALPHA.exact) * bounded(lexical, RANK_ALPHA.lexical) * bounded(semantic, RANK_ALPHA.semantic);
  return { base, recency, temporal: temporalSignal, evidence, multiplier, authority, scope, relevance, evidenceQuality, exact, lexical, semantic, qualityMultiplier };
}

const PATH_RELEVANCE: Record<CandidatePath, number> = { exact: 1, subject: 0.9, evidence: 0.8, lexical: 0.75, temporal: 0.6, recent: 0.4, scope: 0.2, semantic: 0.85, embedding: 0.85, entity: 0.85 };

/** 以 IDF 加权覆盖率表达「记忆内容与当前查询」的实际相关程度。 */
export type QueryMatchStats = {
  ratio: number; matched: number; selected: number;
  /** 选中词中在语料中存在（df>0）、因而可能命中的词数；df=0 的改写词不计入分母。 */
  matchableSelected: number;
  /** 命中词中最小文档频率（越小越判别）；无命中为 null。 */
  bestMatchedDf: number | null;
  /** 命中了判别性词：df 不超过语料规模的 2%（下限 3、上限 50）。 */
  discriminativeMatched: boolean;
};
export function queryMatchStats(row: MemoryRow, terms: QueryTerm[], normalizedSelected?: string[]): QueryMatchStats {
  const selectedTerms = terms.filter((term) => term.selected);
  const matchableSelected = selectedTerms.filter((t) => t.documentFrequency > 0).length;
  if (selectedTerms.length === 0) {
    return { ratio: 0.5, matched: 0, selected: 0, matchableSelected: 0, bestMatchedDf: null, discriminativeMatched: false };
  }
  const haystack = normalizeText(`${row.subject_key}\n${row.keywords_json}\n${row.text}`);
  let total = 0;
  let matchedWeight = 0;
  let maxIdf = 0;
  let bestMatchedIdf = 0;
  let matched = 0;
  let bestMatchedDf: number | null = null;
  let corpusSize = 0;
  for (let i = 0; i < selectedTerms.length; i += 1) {
    const term = selectedTerms[i] as QueryTerm;
    corpusSize = Math.max(corpusSize, term.corpusSize ?? 0);
    total += term.idf;
    maxIdf = Math.max(maxIdf, term.idf);
    if (haystack.includes(normalizedSelected?.[i] ?? normalizeText(term.token))) {
      matched += 1;
      matchedWeight += term.idf;
      bestMatchedIdf = Math.max(bestMatchedIdf, term.idf);
      // 跨虚词二元组（的师/土的）不算判别性命中。
      const qualityToken = (term.kind === 'tech' || term.kind === 'word'
        || !(/^[的了是么什哪吗]/.test(term.token) || /[的了是么吗]$/.test(term.token)))
        && !/^(一次|两次|第一|一个|时间|时候|多少|什么|怎么|为什么)$/.test(term.token);
      if (term.documentFrequency > 0 && qualityToken) {
        bestMatchedDf = bestMatchedDf === null ? term.documentFrequency
          : Math.min(bestMatchedDf, term.documentFrequency);
      }
    }
  }
  const discriminativeThreshold = Math.min(50, Math.max(3, Math.ceil(corpusSize * 0.02)));
  const discriminativeMatched = bestMatchedDf !== null && bestMatchedDf <= discriminativeThreshold;
  if (total <= 0 || maxIdf <= 0) {
    return { ratio: 0.5, matched, selected: selectedTerms.length, matchableSelected, bestMatchedDf, discriminativeMatched };
  }
  // 长自然语言查询常含多个未出现在答案中的描述词。全覆盖率会误杀只命中一个
  // 高辨识度词的正确记忆，因此以「最强命中词」为主、总体覆盖率只作有界辅助。
  const best = bestMatchedIdf / maxIdf;
  const coverage = matchedWeight / total;
  return {
    ratio: 0.7 * best + 0.3 * coverage, matched, selected: selectedTerms.length,
    matchableSelected, bestMatchedDf, discriminativeMatched,
  };
}
export function queryRelevanceRatio(row: MemoryRow, terms: QueryTerm[]): number {
  return queryMatchStats(row, terms).ratio;
}

function adjustedPathRelevance(path: CandidatePath, ratio: number): number {
  if (path === 'exact') return 1;
  if (path === 'subject') return PATH_RELEVANCE.subject * (0.7 + 0.3 * ratio);
  if (path === 'lexical') return PATH_RELEVANCE.lexical * (0.6 + 0.4 * ratio);
  if (path === 'evidence') return PATH_RELEVANCE.evidence * (0.75 + 0.25 * ratio);
  if (path === 'semantic') return PATH_RELEVANCE.semantic * (0.55 + 0.45 * ratio);
  if (path === 'entity') return PATH_RELEVANCE.entity * (0.75 + 0.25 * ratio);
  return PATH_RELEVANCE[path];
}

function admissionFor(
  paths: CandidatePath[],
  intent: CandidateQuery['intent'],
  hasContentIntent: boolean,
  stats: QueryMatchStats,
  hasHistoryReference: boolean,
  semanticScore = 0,
  facet: FacetAssessment | null = null,
  admissionStrength = 1,
  hasBetterCandidate = true,
  embedding: { score: number; assessment: EmbeddingAdmissionAssessment } | null = null,
  entityContext: {
    resolved: boolean; ambiguous: boolean; projectMention: boolean; relatedSubject: boolean;
    interrogative?: boolean; clauseCovered?: boolean;
  } = { resolved: false, ambiguous: false, projectMention: false, relatedSubject: false },
): CandidateAdmission {
  const reasons: string[] = [];
  const rejected: string[] = [];
  const direct = paths.filter((p) => p === 'exact' || p === 'subject' || p === 'lexical' || p === 'evidence' || p === 'semantic' || p === 'embedding' || p === 'entity');
  const temporal = paths.includes('temporal');
  // 未通过无词汇重合准入的 embedding 命中不贡献路径相关性（其他路径独立成立时不连带拒绝）。
  const relevancePaths = paths.filter((p) => p !== 'embedding' || embedding?.assessment.admitted === true);
  let relevance = Math.max(0, ...relevancePaths.map((p) => adjustedPathRelevance(p, stats.ratio)));
  if (direct.length > 0) reasons.push(...direct.map((p) => `direct:${p}`));
  // S5-M3 S07：语义路径准入须有足够相似度；真正相关但无词汇重合者可凭语义分
  // 通过，弱相似不得无条件注入（无答案保护）。
  // 准入强度同时缩放路径门槛，使质量曲线可测：强度 1 为生产默认（0.35）。
  const semanticThreshold = 0.35 * admissionStrength;
  if (paths.includes('embedding') && embedding !== null) {
    if (embedding.assessment.admitted) {
      relevance = Math.max(relevance, 0.55 + 0.4 * embedding.assessment.strength);
      reasons.push(`embedding:admitted(score=${embedding.score.toFixed(3)},strength=${embedding.assessment.strength.toFixed(3)})`);
      reasons.push(...embedding.assessment.reasons);
    } else if (direct.length === 1) {
      relevance = Math.min(relevance, 0.4);
      rejected.push(...embedding.assessment.rejected);
    } else {
      reasons.push('embedding:not-supporting(other paths decide)');
    }
  }
  if (paths.includes('semantic')) {
    if (semanticScore >= semanticThreshold) { relevance = Math.max(relevance, 0.55 + 0.4 * semanticScore); reasons.push(`semantic:score=${semanticScore.toFixed(3)}`); }
    else if (direct.every((p) => p === 'semantic' || p === 'embedding')
      && embedding?.assessment.admitted !== true
      && semanticScore >= 0.7 * semanticThreshold
      && facet !== null && facet.score >= 0.55 && stats.matched >= 1) {
      // 弱信号联合：语义弱信号 + 分面匹配 + 内容片段共现，三者独立成立时准入，
      // 避免陌生改写被单一语义阈值误杀；分面硬失配仍由下方分面准入拒绝。
      relevance = Math.max(relevance, 0.55);
      reasons.push('semantic:weak-signal-joint-admission');
    } else if (direct.every((p) => p === 'semantic' || p === 'embedding')
      && embedding?.assessment.admitted !== true) {
      relevance = Math.min(relevance, 0.4); rejected.push('semantic:insufficient-similarity');
    }
  }
  // 长查询双片段门槛（S5-M3.2 D1 修订）：只统计语料中存在、因而可能命中的
  // 选中词（matchableSelected）。同义改写查询的大量片段在语料中 df=0，
  // 它们不可能共现，计入分母会把「唯一可匹配片段已命中」的正确事实误杀。
  // 放宽条件（任一）：可匹配词不足 2 个；命中判别性词（df≤语料2%）且分面
  // 不硬失配；实体注册表已消歧命中；项目提及/同主体扩展。无答案近失由
  // 分面属性槽位治理（严格属性/属性短语缺失硬拒绝）兜底，不靠片段计数。
  // 注：M3.1 曾以 IDF 匹配比放宽导致 215 无答案注入上升；本次放宽同时
  // 强化属性槽位拒绝，且判别性以 df 绝对规模为界（高频主题词不算判别）。
  const discriminativeOk = (stats.matched >= 1 && stats.discriminativeMatched
    && facet !== null && !facet.hardMismatch && entityContext.interrogative === true)
    || entityContext.resolved || entityContext.projectMention || entityContext.relatedSubject;
  const singleFragmentOk = (stats.matchableSelected < 2 && entityContext.interrogative === true)
    || discriminativeOk
    // 多子句互补事实：覆盖任一子句且至少一判别/内容片段共现时，
    // 不按全查询片段数拒绝（另一子句片段本就不在本文档中）。
    || (entityContext.clauseCovered === true && stats.matched >= 1
      && facet !== null && !facet.hardMismatch);
  if (admissionStrength >= 0.75 && stats.selected >= 6 && stats.matched < 2 && !hasHistoryReference && !paths.includes('exact') && !paths.includes('evidence') && semanticScore < semanticThreshold && embedding?.assessment.admitted !== true
    && !singleFragmentOk
    && !(stats.matched >= 1 && facet !== null && facet.score >= 0.5 && semanticScore >= 0.55 * semanticThreshold)) {
    relevance = Math.min(relevance, 0.4);
    rejected.push('direct:insufficient-content-match');
  } else if (stats.matched === 1 && stats.discriminativeMatched && stats.selected >= 6) {
    reasons.push('direct:discriminative-single-fragment');
  }
  // 主题键/别名单独命中只证明实体关联，不证明与当前请求相关。存在多个可匹配
  // 内容词时至少要有两个实际片段共现；实体已消歧/判别性单片段例外。
  if (admissionStrength >= 0.75 && direct.length === 1 && direct[0] === 'subject'
    && stats.selected >= 2 && stats.matched < 2 && !discriminativeOk
    && !paths.includes('exact') && !paths.includes('evidence')) {
    relevance = Math.min(relevance, 0.4);
    rejected.push('subject:single-fragment-association');
  }
  // 实体路径准入：已消歧实体命中增强发现（相关性有界），但歧义命中（仅共享
  // 别名）单独不准入——同名误召回治理；须有其他内容信号共同成立。
  if (paths.includes('entity')) {
    if (entityContext.resolved) {
      relevance = Math.max(relevance, 0.62);
      reasons.push('entity:resolved-alias-match');
    } else if (entityContext.projectMention) {
      relevance = Math.max(relevance, 0.58);
      reasons.push('entity:project-mention');
    } else if (entityContext.relatedSubject) {
      relevance = Math.max(relevance, 0.55);
      reasons.push('entity:related-subject-expansion');
    } else if (entityContext.ambiguous && direct.every((p) => p === 'entity')) {
      relevance = Math.min(relevance, 0.4);
      rejected.push('entity:ambiguous-alias-only');
    }
  }
  if (temporal) {
    if (!hasContentIntent) {
      relevance = Math.max(relevance, PATH_RELEVANCE.temporal);
      reasons.push('temporal:pure-time-intent');
    } else if (direct.length === 0) {
      relevance = Math.min(relevance, 0.4);
      rejected.push('temporal:no-content-path');
    } else {
      // 时间只能确认事实时点，不能替代内容相关性；不得把时间命中抬到直接路径之上。
      relevance = Math.max(0, ...relevancePaths.filter((p) => (direct as CandidatePath[]).includes(p))
        .map((p) => adjustedPathRelevance(p, stats.ratio)));
      reasons.push('temporal:fact-time-and-content');
    }
  }
  if (paths.includes('scope') && direct.length === 0 && !(temporal && !hasContentIntent)) rejected.push('scope:association-only');
  if (paths.includes('recent') && direct.length === 0 && intent !== 'extract_baseline') rejected.push('recent:not-current-request');
  // S5-M3.1 S01–S03 分面准入：属性/关系/主体/时态/极性硬失配时，
  // 实体/主题匹配不得代替意图判断。exact/evidence 为强证据路径，只降权不拒绝；
  // extract_baseline 需要相关事实作提取对照，同样只降权。
  if (facet !== null && intent !== 'extract_baseline') {
    const strongPath = paths.includes('exact') || paths.includes('evidence');
    if (facet.score < facetAdmissionThreshold(admissionStrength) && facet.rejected.length > 0) {
      if (facet.hardKind === 'relative' && !hasBetterCandidate && relevance >= ADMISSION_THRESHOLD) {
        // 竞争型失配且无更好候选：降权保留唯一相关事实，不误杀召回。
        relevance = Math.max(ADMISSION_THRESHOLD, Math.min(relevance, 0.55));
        reasons.push(`facet:fallback-no-better-candidate:${facet.rejected.join(',')}`);
      } else if (strongPath && !(facet.hardKind === 'absolute'
        && facet.rejected.every((r) => /^(slot-|homonym-|identity-|ordinal-|qualifier-|stance:plan-vs-result|stance:terminated)/.test(r)))) {
        // exact/evidence 强路径只证明字面/同组关联，不证明槽位绑定与身份
        // 存在：槽位/身份/限定/立场绝对失配时强路径不得降权放行。
        relevance = Math.min(relevance, 0.55);
        reasons.push(`facet:demoted-strong-path:${facet.rejected.join(',')}`);
      } else {
        relevance = Math.min(relevance, 0.4);
        rejected.push(...facet.rejected.map((r) => `facet:${r}`));
      }
    } else if (facet.reasons.length > 0) {
      reasons.push(...facet.reasons.map((r) => `facet:${r}`));
    }
  }
  if (intent === 'extract_baseline') {
    relevance = Math.max(relevance, 0.5);
    reasons.push('baseline:eligible-for-extraction');
  }
  return { admitted: relevance >= ADMISSION_THRESHOLD, relevance, threshold: ADMISSION_THRESHOLD, reasons, rejected };
}

/* ------------------------------ 主入口 ------------------------------ */

const DEFAULT_PER_PATH: Record<CandidateQuery['intent'], number> = { auto_recall: 50, extract_baseline: 80, explicit_query: 50 };
// 用户明确回指既往对话时，长问句往往只有「住在/部署在」等一个内容片段与旧事实重合。
// 这类请求允许单个可靠词法片段准入；无历史回指的长查询仍执行双片段门槛。
const HISTORY_REFERENCE = /(之前|以前|此前|说过|提到|还记得|回忆)/;

export function retrieveCandidates(db: DbAdapter, q: CandidateQuery): CandidateResult {
  const startedMs = performance.now();
  const retrieval = resolveRetrievalConfig(q.retrieval, {
    ...(q.rankingVariant !== undefined ? { rankingVariant: q.rankingVariant } : {}),
    ...(q.enabledPaths !== undefined ? { enabledPaths: q.enabledPaths } : {}),
  });
  const sw = retrieval.switches;
  const perPathLimit = q.perPathLimit ?? DEFAULT_PER_PATH[q.intent];
  const rrfK = q.rrfK ?? 60;
  // R02 rrfFusion=off ⇒ max 单路径融合（显式 interleave 仍优先，供旧对照）。
  const fusion: 'rrf' | 'interleave' | 'max' = q.fusion ?? (sw.rrfFusion ? 'rrf' : 'max');
  const temporal = q.temporal !== undefined ? q.temporal : detectTemporalIntent(q.text, q.nowMs, q.timeZone);
  const contentText = q.text.replace(TEMPORAL_TEXT, ' ');
  // 时间词只负责确定时间窗，不得同时冒充内容命中。否则「去年体检报告」会因
  // 「去年」命中去年审计记忆而绕过内容相关性门槛。
  const termText = temporal === null ? q.text : contentText;
  const queryTerms = selectQueryTerms(db, termText);
  const fragments = queryTerms.filter((t) => t.selected).map((t) => ({ token: t.token, kind: t.kind }));
  const hasContentIntent = recallFragments(contentText, 24).length > 0;
  const temporalWords = normalizeText((q.text.match(TEMPORAL_TEXT) ?? []).join(' '));
  const exact = exactTerms(q.text).filter((term) => !temporalWords.includes(normalizeText(term)));
  const lists: PathResult[] = [];
  const skipped: CandidatePath[] = [];
  const enabled = new Set<CandidatePath>(q.enabledPaths ?? CANDIDATE_PATHS);
  // Embedding 路径只在开关开启且有真实 Provider 时运行；旧 enabledPaths 未列出时同样跳过。
  if (!sw.embeddingPath) enabled.delete('embedding');
  const pathTimingMs: Record<string, number> = {};
  const runPath = (path: CandidatePath, fn: () => PathResult | null): PathResult | null => {
    if (!enabled.has(path)) return null;
    const t0 = performance.now();
    const result = fn();
    pathTimingMs[path] = performance.now() - t0;
    return result;
  };
  const push = (result: PathResult | null, path: CandidatePath): void => {
    if (!enabled.has(path)) { skipped.push(path); return; }
    if (result === null) { skipped.push(path); return; }
    const accepted: (MemoryRow & { raw?: number })[] = [];
    let capped = 0;
    q.primeCandidates?.(result.rows);
    for (const row of result.rows) {
      if (q.accept !== undefined && !q.accept(row)) continue;
      if (accepted.length >= perPathLimit) { capped += 1; continue; }
      accepted.push(row);
    }
    lists.push({ path: result.path, rows: accepted, capped });
  };

  // D1 实体注册表：作用域感知解析；开关独立于静态 entityAliases。
  const entityCtx = resolveEntityQueryContext(db, q, sw.entityRegistry && enabled.has('entity'));
  const semanticExpanded = [
    ...(sw.queryExpansion && sw.conceptVocabulary ? expandConceptTerms(q.text, 16) : []),
    ...entityCtx.expansionTerms.slice(0, 16),
  ];
  const semanticUnderstanding = sw.conceptVocabulary
    ? understandQuery(q.text)
    : { concepts: [], negated: false, exclusionTerms: understandQuery(q.text).exclusionTerms, numbers: [], currentIntent: false, pastIntent: false, multiFact: false };
  // 结构化多子句（分别/和/、/and what…）不依赖概念词表：陌生领域多事实
  // 问句同样触发覆盖选择、同主体扩展与互补事实软化。
  const multiFactQuery = semanticUnderstanding.multiFact || isMultiClauseQuery(q.text);
  // R02 entityAliases：已知别名规范化为主题键检索词（如 DSH Go → dsh-go）。
  const subjectTerms = fragments.map((f) => f.token).slice(0, 8);
  if (sw.entityAliases) {
    const alias = resolveAlias(q.text);
    if (alias.canonical !== null && alias.certainty !== 'unknown' && !subjectTerms.includes(alias.canonical)) {
      subjectTerms.push(alias.canonical);
    }
  }
  push(runPath('lexical', () => lexicalPath(db, q, fragments, perPathLimit * 2)), 'lexical');
  push(runPath('subject', () => subjectPath(db, q, subjectTerms, perPathLimit * 2, sw.entityAliases)), 'subject');
  if (temporal !== null) push(runPath('temporal', () => temporalPath(db, q, temporal, perPathLimit * 2)), 'temporal'); else skipped.push('temporal');
  push(runPath('scope', () => scopePath(db, q, perPathLimit * 2)), 'scope');
  push(runPath('evidence', () => evidencePath(db, q, perPathLimit * 2)), 'evidence');
  if (q.intent === 'extract_baseline') push(runPath('recent', () => recentPath(db, q, perPathLimit * 2)), 'recent'); else skipped.push('recent');
  push(runPath('exact', () => exactPath(db, q, exact, perPathLimit * 2, sw.entityAliases)), 'exact');
  const semanticScores = new Map<string, number>();
  push(runPath('semantic', () => semanticPath(db, q, perPathLimit * 2, semanticExpanded, semanticUnderstanding, {
    conceptVocabulary: sw.conceptVocabulary, ngramPath: sw.ngramPath, admission: sw.relevanceAdmission,
  }, semanticScores)), 'semantic');
  let embeddingDiagnostics: EmbeddingPathDiagnostics = {
    hitsReceived: 0, hitsAccepted: 0, unversioned: 0, dropped: {},
    degradation: q.retrieval?.embeddingDegradation ?? null, acceptedScores: [],
  };
  push(runPath('embedding', () => {
    const outcome = embeddingPath(db, q, perPathLimit * 2);
    embeddingDiagnostics = outcome.diagnostics;
    return outcome.result;
  }), 'embedding');
  push(runPath('entity', () => entityPath(db, q, entityCtx, perPathLimit * 2)), 'entity');

  // D1 同主体相关事实扩展：间接/多事实/关系/名称查询中，已强命中的事实
  // 领起主体（如人名）指向同主体其他事实（关系/属性/名称来源），这类事实
  // 与查询字面可能零重合。只从直接路径强种子扩展、只补新行、仍走准入；
  // 普通单事实查询不扩展，避免无关同主体事实占满预算。
  const relatedSubjectById = new Map<string, string>();
  const relatedSubjects: string[] = [];
  const indirectQuery = multiFactQuery
    || entityCtx.mentions.length >= 2
    || /(关系|以前|曾经|为什么|叫什么|分别|还有|同时|以及|和我|共事|教过|负责人|哪些|哪几|什么关系)/.test(q.text);
  if (indirectQuery && enabled.has('entity') && q.intent !== 'extract_baseline') {
    const seedIds = new Set<string>();
    const subjects = new Set<string>();
    for (const list of lists) {
      if (!['lexical', 'exact', 'entity', 'subject'].includes(list.path)) continue;
      for (const row of list.rows.slice(0, 12)) {
        if (seedIds.has(row.id)) continue;
        // 种子须强命中（判别性片段/双片段/实体消歧），噪声命中不扩散。
        const seedStats = queryMatchStats(row, queryTerms);
        const seedEntity = entityHitForRow(entityCtx, row);
        if (!(seedStats.discriminativeMatched || seedStats.matched >= 2
          || seedEntity.entityIds.length > 0 || list.path === 'exact')) continue;
        seedIds.add(row.id);
        const subject = leadSubjectOf(row.text);
        if (subject !== null && !normalizeText(q.text).includes(normalizeText(subject))) subjects.add(subject);
      }
    }
    const subjectList = [...subjects].slice(0, 6);
    if (subjectList.length > 0) {
      const rows = db.all<MemoryRow>(
        `SELECT m.* FROM memories m WHERE ${BASE_CLAUSE} AND ${SCOPE_CLAUSE}
          AND (${subjectList.map(() => "instr(lower(m.text),lower(?))>0").join(' OR ')})
          ORDER BY m.updated_ms DESC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC LIMIT ?`,
        ...scopeParams(q), ...subjectList, perPathLimit,
      );
      const poolIds = new Set(lists.flatMap((list) => list.rows.map((row) => row.id)));
      q.primeCandidates?.(rows);
      const fresh = rows.filter((row) => !poolIds.has(row.id)
        && (q.accept === undefined || q.accept(row)));
      for (const row of fresh) {
        const subject = subjectList.find((s) => normalizeText(row.text).includes(normalizeText(s)));
        if (subject !== undefined) relatedSubjectById.set(row.id, subject);
      }
      if (fresh.length > 0) {
        relatedSubjects.push(...subjectList);
        lists.push({ path: 'entity', rows: fresh.slice(0, perPathLimit), capped: 0 });
      }
    }
  }

  const acc = fusion === 'interleave' ? interleaveFusion(lists, rrfK)
    : fusion === 'max' ? maxPathFusion(lists, rrfK) : reciprocalRankFusion(lists, rrfK);
  const ids = [...acc.keys()];
  const evidence = new Map<string, { count: number; quality: number; factTimeMs: number | null }>();
  if (ids.length > 0) {
    const marks = ids.map(() => '?').join(',');
    const rows = db.all<{ memory_id: string; n: number; quality: number; fact_ms: number | null }>(
      `SELECT memory_id, COUNT(*) n, AVG(role_quality) quality, MAX(occurred_ms) fact_ms FROM (
         SELECT x.memory_id, x.event_id, MAX(x.role_quality) role_quality, MAX(ev.occurred_ms) occurred_ms FROM (
           SELECT s.memory_id, s.event_id, CASE s.role WHEN 'direct' THEN 1 WHEN 'correction' THEN 0.9 ELSE 0.7 END role_quality
             FROM memory_sources s JOIN memories m ON m.id=s.memory_id AND m.revision=s.revision WHERE s.memory_id IN (${marks})
           UNION ALL
           SELECT e.memory_id, e.event_id, CASE e.role WHEN 'direct' THEN 1 WHEN 'correction' THEN 0.9 ELSE 0.7 END role_quality
             FROM memory_evidence_members e JOIN memories m ON m.id=e.memory_id AND m.revision=e.revision WHERE e.memory_id IN (${marks})
         ) x JOIN events ev ON ev.id=x.event_id GROUP BY x.memory_id,x.event_id
       ) GROUP BY memory_id`,
      ...ids, ...ids,
    );
    for (const row of rows) evidence.set(row.memory_id, { count: Number(row.n), quality: Number(row.quality), factTimeMs: row.fact_ms === null ? null : Number(row.fact_ms) });
  }

  const maxFused = Math.max(1e-9, ...[...acc.values()].map((v) => v.fused));
  const normalizedSelected = queryTerms.filter((t) => t.selected).map((t) => normalizeText(t.token));
  // 分面先行一遍：竞争型失配的准入取决于是否存在分面匹配的更好候选。
  const facetById = new Map<string, FacetAssessment>();
  const entityHitById = new Map<string, ReturnType<typeof entityHitForRow>>();
  for (const [id, value] of acc.entries()) {
    const entityHit = entityHitForRow(entityCtx, value.row);
    entityHitById.set(id, entityHit);
    facetById.set(id, assessFacetRelevance({
      queryText: q.text,
      docText: value.row.text,
      keywordsText: sw.entityAliases ? value.row.keywords_json : '',
      queryFragments: fragments.map((f) => f.token),
      conceptVocabulary: sw.conceptVocabulary,
      exclusionTerms: semanticUnderstanding.exclusionTerms,
      historyReference: HISTORY_REFERENCE.test(q.text),
      multiFact: multiFactQuery,
      entityIds: entityHit.entityIds,
      entityAmbiguous: entityHit.ambiguous,
    }));
  }
  // 冲突事实并列：同框架异值候选（用户住城南/城北）各加冲突值覆盖键，
  // 覆盖选择不得以近义为由只保留一侧；冲突本身不自动选一。
  {
    // 等价优化（M3.2 收口修复1）：原实现 O(N²) 双循环内对每对候选重算
    // frameOf(normalize+正则)，且 coverage 为空时命中也不 break，稳态池
    // ~127 时约 32k 次 frameOf/查询，为 recall P95 退化主因。此处判定逐项
    // 不变：frame 每候选只算一次；coverage 为空者永不加键，直接跳过外层
    // （仍可作 other）；prefix>=3 蕴含前 3 字相同，故 other 只需在同
    // 前缀桶内按原 entries 顺序查找，首个命中与原实现一致；长度差>3 时
    // middle 长度差>3、不可能同在 1..4，提前排除亦等价。
    const entries = [...acc.entries()];
    const frameOf = (text: string): string => normalizeText(text).replace(/[\s，。；;、,.!?！？]/g, '');
    const frames = entries.map(([, value]) => frameOf(value.row.text));
    const byHead = new Map<string, number[]>();
    frames.forEach((frame, index) => {
      if (frame.length < 3) return;
      const head = frame.slice(0, 3);
      const bucket = byHead.get(head);
      if (bucket === undefined) byHead.set(head, [index]);
      else bucket.push(index);
    });
    entries.forEach(([id], index) => {
      const facet = facetById.get(id) as FacetAssessment;
      // 只给与查询分面确有覆盖的冲突组加键，避免无关冲突组占满注入。
      if (facet.coverage.length === 0) return;
      const a = frames[index] as string;
      if (a.length < 3) return;
      for (const otherIndex of byHead.get(a.slice(0, 3)) ?? []) {
        if (otherIndex === index) continue;
        const b = frames[otherIndex] as string;
        if (Math.abs(a.length - b.length) > 3) continue;
        let prefix = 0;
        while (prefix < Math.min(a.length, b.length) && a[prefix] === b[prefix]) prefix += 1;
        let suffix = 0;
        while (suffix < Math.min(a.length, b.length) - prefix
          && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
        const middleA = a.slice(prefix, a.length - suffix);
        const middleB = b.slice(prefix, b.length - suffix);
        if (prefix >= 3 && middleA.length >= 1 && middleA.length <= 4
          && middleB.length >= 1 && middleB.length <= 4 && middleA !== middleB) {
          const key = `conflict-value:${a.slice(0, prefix)}:${middleA}`;
          if (!facet.coverage.includes(key)) facet.coverage.push(key);
          if (!facet.reasons.includes('conflict:parallel-values')) facet.reasons.push('conflict:parallel-values');
          break;
        }
      }
    });
  }
  // 多事实覆盖稀有度：覆盖查询分面中仅少数候选覆盖者，排序有界升权，
  // 避免近义/同实体事实占满前列而互补事实被挤出（S02/S03）。
  const coverageCounts = new Map<string, number>();
  for (const facet of facetById.values()) {
    for (const key of new Set(facet.coverage)) coverageCounts.set(key, (coverageCounts.get(key) ?? 0) + 1);
  }
  const multiCoverageQuery = multiFactQuery || entityCtx.mentions.length >= 2
    || semanticUnderstanding.concepts.length >= 3;
  // 更好候选须覆盖本候选的同一分面：覆盖互补分面的候选（如项目事实 vs 数据库事实）
  // 不构成替代，不能据此拒绝本候选。
  // 等价优化：合格「更好候选」与覆盖 Set 只预计算一次（原每候选全扫
  // facetById 并对 coverage 线性 includes）；判定条件逐项不变。
  const betterPool = [...facetById.values()]
    .filter((f) => !f.hardMismatch && f.score >= 0.55)
    .map((f) => ({ facet: f, coverage: new Set(f.coverage) }));
  const hasBetterCandidateFor = (facet: FacetAssessment): boolean => betterPool.some((entry) =>
    entry.facet !== facet && facet.coverage.every((c) => entry.coverage.has(c)));
  // queryMatchStats 每候选只算一次，下方单片段降权段复用 matched。
  const matchedById = new Map<string, number>();
  const candidates: Candidate[] = [...acc.entries()].map(([id, value]) => {
    const paths = [...new Set(value.hits.map((h) => h.path))];
    const stats = queryMatchStats(value.row, queryTerms, normalizedSelected);
    matchedById.set(id, stats.matched);
    const semanticHit = value.hits.filter((hit) => hit.path === 'semantic').sort((a, b) => a.rank - b.rank)[0];
    const localSemantic = semanticHit?.raw ?? semanticScores.get(id) ?? semanticSimilarity(
      q.text, `${value.row.subject_key}\n${value.row.keywords_json}\n${value.row.text}`,
      { conceptVocabulary: sw.conceptVocabulary, ngramPath: sw.ngramPath },
    ).score;
    const facet = facetById.get(id) as FacetAssessment;
    // S5-M3.2：embedding 准入独立评估（意图/属性/实体/时间/分布/分差/他路支持），
    // 未准入的余弦分不抬升语义排序因子。
    const evForEmbedding = evidence.get(id);
    const embeddingAssessment = value.embeddingHit !== undefined
      ? assessEmbeddingAdmission({
        score: value.embeddingHit.score,
        distribution: embeddingDiagnostics.acceptedScores,
        gapToNext: (() => {
          const lower = embeddingDiagnostics.acceptedScores
            .filter((x) => x < (value.embeddingHit as EmbeddingCandidateHit).score - 1e-12);
          return lower.length === 0 ? null
            : (value.embeddingHit as EmbeddingCandidateHit).score - Math.max(...lower);
        })(),
        lexicalOverlap: stats.matched,
        facetScore: facet.score,
        facetHardMismatch: facet.hardMismatch,
        entityHit: facet.coverage.some((c) => c.startsWith('entity:')),
        attributeHit: facet.coverage.some((c) => c.startsWith('attribute:')),
        relationHit: facet.coverage.some((c) => c.startsWith('relation:')),
        temporalMatch: temporal === null ? null
          : evForEmbedding?.factTimeMs !== null && evForEmbedding?.factTimeMs !== undefined
            ? evForEmbedding.factTimeMs >= temporal.fromMs && evForEmbedding.factTimeMs < temporal.toMs
            : null,
        otherPathSupport: paths.some((p) => p === 'lexical' || p === 'subject'
          || p === 'exact' || p === 'semantic' || p === 'evidence'),
        intent: q.intent,
        config: q.retrieval?.embeddingAdmission ?? null,
      })
      : null;
    const semanticScore = embeddingAssessment?.admitted === true && value.embeddingHit !== undefined
      ? Math.max(localSemantic, value.embeddingHit.score) : localSemantic;
    const entityHit = entityHitById.get(id) as ReturnType<typeof entityHitForRow>;
    const projectMentionHit = entityCtx.projectMention !== null
      && value.row.scope === 'project' && value.row.scope_id === q.projectId;
    const relatedSubjectHit = relatedSubjectById.has(id);
    let admission = admissionFor(paths, q.intent, hasContentIntent, stats, HISTORY_REFERENCE.test(q.text), localSemantic,
      sw.relevanceAdmission ? facet : null, retrieval.admissionStrength, hasBetterCandidateFor(facet),
      value.embeddingHit !== undefined && embeddingAssessment !== null
        ? { score: value.embeddingHit.score, assessment: embeddingAssessment } : null,
      {
        resolved: entityHit.entityIds.length > 0,
        ambiguous: entityHit.ambiguous,
        projectMention: projectMentionHit,
        relatedSubject: relatedSubjectHit,
        interrogative: /(什么|哪|怎么|为什么|多少|几点|吗|？|\?|how|what|where|when|which|why|who)/i.test(q.text)
          || q.intent === 'explicit_query',
        clauseCovered: facet.coverage.some((c) => c.startsWith('clause:')),
      });
    if (!sw.relevanceAdmission) {
      // R02 relevanceAdmission=off：准入整体关闭（消融对照），explain 保留原始相关性。
      admission = { ...admission, admitted: true, reasons: [...admission.reasons, 'admission:off'] };
    }
    const ev = evidence.get(id);
    const scopeSignal = value.row.scope === 'project' && q.projectId === value.row.scope_id ? 1 : value.row.scope === 'conversation' && q.conversationKey === value.row.scope_id ? 0.9 : 0.6;
    const authority = value.row.authority === 'user_confirmed' ? 1 : 0.35;
    const relevance = admission.relevance;
    const lexicalHit = value.hits.filter((hit) => hit.path === 'lexical').sort((a, b) => a.rank - b.rank)[0];
    const factors = scoreCandidate(value.row, value.fused / maxFused, ev?.count ?? 0, q.nowMs, temporal, {
      authority,
      scope: scopeSignal,
      relevance: admission.relevance,
      evidenceQuality: ev === undefined || ev.count === 0 ? 0.5 : ev.quality,
      exact: paths.includes('exact') ? 1 : 0.5,
      // 词法名次是有界内容信号：RRF 继续负责多路径覆盖，BM25 名次只纠正
      // 同一路径内部的强相关内容，避免弱主题/作用域命中靠路径数量反超。
      lexical: lexicalHit === undefined ? 0.5 : 1 / (1 + 0.25 * (lexicalHit.rank - 1)),
      semantic: semanticScore,
    }, ev?.factTimeMs ?? null);
    const normalized = value.fused / maxFused;
    const variant = q.rankingVariant ?? 'm11';
    let score = normalized * factors.multiplier * factors.qualityMultiplier;
    if (variant === 'm11_lexical_primary') {
      // 词法名次作为有界主基线（70%），RRF 保留 30% 以覆盖主题/时间/证据路径；
      // 准入仍由路径相关性决定，因此不会把无答案的词法偶然命中重新放行。
      const lexicalBase = lexicalHit === undefined ? 0 : 1 / (1 + 0.25 * (lexicalHit.rank - 1));
      const base = lexicalHit === undefined ? normalized : 0.7 * lexicalBase + 0.3 * normalized;
      score = base * factors.multiplier * (factors.qualityMultiplier / bounded(factors.lexical, RANK_ALPHA.lexical));
    } else if (variant === 'm11_no_lexical') score = normalized * factors.multiplier * (factors.qualityMultiplier / bounded(factors.lexical, RANK_ALPHA.lexical));
    else if (variant === 'rrf') score = normalized;
    else if (variant === 'rrf_evidence') score = normalized * bounded(factors.evidence, RANK_ALPHA.evidence) * bounded(factors.evidenceQuality, RANK_ALPHA.evidenceQuality);
    else if (variant === 'rrf_scope') score = normalized * bounded(factors.scope, RANK_ALPHA.scope);
    else if (variant === 'rrf_temporal') score = normalized * bounded(factors.temporal, RANK_ALPHA.temporal);
    else if (variant === 'rrf_relevance') score = normalized * bounded(factors.relevance, RANK_ALPHA.relevance);
    else if (variant === 'legacy') score = 0.6 * normalized + 0.2 * factors.scope + 0.15 * factors.evidence + 0.05 * factors.recency;
    else if (variant === 'm3_no_semantic') score = normalized * factors.multiplier * (factors.qualityMultiplier / bounded(factors.semantic, RANK_ALPHA.semantic));
    else if (variant === 'm3_semantic_rerank') score = (0.55 * normalized + 0.45 * factors.semantic) * factors.multiplier * factors.qualityMultiplier;
    else if (variant === 'm3') score = normalized * factors.multiplier * factors.qualityMultiplier;
    // R02 semanticRerank=off：语义分只发现候选、不影响名次（旧 m3_no_semantic 已处理，避免重复扣除）。
    if (!sw.semanticRerank && variant !== 'm3_no_semantic' && variant !== 'rrf' && variant !== 'legacy'
      && !variant.startsWith('rrf_')) {
      score /= bounded(factors.semantic, RANK_ALPHA.semantic);
      if (variant === 'm3_semantic_rerank') score = normalized * factors.multiplier * (factors.qualityMultiplier / bounded(factors.semantic, RANK_ALPHA.semantic));
    }
    // S01–S03 分面排序因子：实体匹配不压过意图——分面失配有界降权、匹配有界升权。
    // relevanceAdmission=off 时分面不参与（消融隔离）；extract_baseline 只轻降权保留对照事实。
    if (sw.relevanceAdmission) {
      const facetFactor = q.intent === 'extract_baseline'
        ? 0.85 + 0.3 * facet.score
        : 0.65 + 0.7 * facet.score;
      score *= facetFactor;
    }
    if (multiCoverageQuery && sw.multiFactCoverage && facet.coverage.length > 0) {
      const rare = facet.coverage.filter((key) => (coverageCounts.get(key) ?? 0) <= Math.max(2, acc.size * 0.25)).length;
      if (rare > 0) score *= 1 + 0.1 * Math.min(2, rare);
    }
    // 槽位覆盖排序：单子句槽位问句中覆盖槽位核者升权、未覆盖的同主题
    // 异属性事实降权，使答案排在同组干扰之前（无关裁剪+direct 召回）。
    if (sw.relevanceAdmission && !multiFactQuery && querySlots(q.text).length > 0) {
      score *= facet.coverage.some((c) => c.startsWith('slot:')) ? 1.08 : 0.82;
    }
    const entityExplain = entityHit.entityIds.length > 0 || entityHit.ambiguous
      || projectMentionHit || relatedSubjectHit
      ? {
        entityIds: entityHit.entityIds,
        ambiguous: entityHit.ambiguous,
        terms: entityHit.terms,
        source: (relatedSubjectHit ? 'related-subject'
          : projectMentionHit && entityHit.entityIds.length === 0 ? 'project' : 'registry') as
          'registry' | 'project' | 'related-subject',
      }
      : undefined;
    return {
      row: value.row, fused: value.fused, score,
      explain: {
        paths, hits: value.hits, factors, skipped, admission, facet,
        ...(value.embeddingHit !== undefined && embeddingAssessment !== null
          ? { embedding: { hit: value.embeddingHit, assessment: embeddingAssessment } } : {}),
        ...(entityExplain !== undefined ? { entity: entityExplain } : {}),
      },
    };
  });

  // 单片段判别命中只作发现：池中已有强多片段候选时有界降权，
  // 避免同主题弱相关事实靠判别片段与答案并列注入（无关比例治理）。
  {
    const maxMatched = Math.max(0, ...matchedById.values());
    if (maxMatched >= 3) {
      for (const c of candidates) {
        if ((matchedById.get(c.row.id) ?? 0) <= 1
          && c.explain.admission.reasons.includes('direct:discriminative-single-fragment')) {
          c.score *= 0.7;
        }
      }
    }
  }
  // 随机 memory id 不得影响同分候选的评测与实际计划顺序；先按稳定业务键，再以 id 兜底。
  const stableKey = (row: MemoryRow): string => `${row.scope}\u0000${row.scope_id}\u0000${row.subject_key}\u0000${row.id}`;
  candidates.sort((a, b) => (b.score !== a.score ? b.score - a.score : b.fused !== a.fused ? b.fused - a.fused : stableKey(a.row).localeCompare(stableKey(b.row))));
  const admitted = candidates.filter((c) => c.explain.admission.admitted);
  const perPathCount: Record<string, number> = {};
  const perPathCapped: Record<string, number> = {};
  const perPath: CandidateResult['diagnostics']['retrieval']['perPath'] = {};
  for (const list of lists) {
    perPathCount[list.path] = (perPathCount[list.path] ?? 0) + list.rows.length;
    perPathCapped[list.path] = (perPathCapped[list.path] ?? 0) + list.capped;
    perPath[list.path] = {
      count: perPathCount[list.path] as number,
      capped: perPathCapped[list.path] as number,
      admittedHits: admitted.filter((c) => c.explain.paths.includes(list.path)).length,
      admittedOnlyVia: admitted.filter((c) => c.explain.paths.length === 1 && c.explain.paths[0] === list.path).length,
      timingMs: pathTimingMs[list.path] ?? 0,
    };
  }
  const facetRejected = candidates.filter((c) => !c.explain.admission.admitted
    && c.explain.admission.rejected.some((r) => r.startsWith('facet:'))).length;
  return {
    candidates: admitted.slice(0, q.maxCandidates),
    diagnostics: { pathsRun: lists.map((l) => l.path), pathsSkipped: skipped, perPathCount, perPathCapped, temporal, rrfK, fusion, enabledPaths: [...enabled], rankingVariant: q.rankingVariant ?? 'm11', fragments: fragments.map((f) => f.token), queryTerms, admissionThreshold: ADMISSION_THRESHOLD,
      candidatesBeforeAdmission: candidates.length, candidatesRejectedByAdmission: candidates.length - admitted.length, semanticConcepts: semanticUnderstanding.concepts, semanticExpandedTerms: semanticExpanded,
      retrieval: {
        config: retrieval,
        fusionEffective: fusion,
        perPath,
        admission: {
          before: candidates.length, admitted: admitted.length,
          rejected: candidates.length - admitted.length, facetRejected,
        },
        embedding: {
          status: retrieval.embeddingStatus,
          hitsReceived: embeddingDiagnostics.hitsReceived,
          hitsAccepted: embeddingDiagnostics.hitsAccepted,
          unversioned: embeddingDiagnostics.unversioned,
          dropped: embeddingDiagnostics.dropped,
          degradation: embeddingDiagnostics.degradation,
        },
        timingMs: { total: performance.now() - startedMs },
        entity: {
          registryEnabled: sw.entityRegistry,
          staticAliasesEnabled: sw.entityAliases,
          status: entityCtx.status,
          mentions: entityCtx.mentions.map((m) => ({
            aliasText: m.aliasText,
            entityIds: m.candidates.map((c) => c.entityId),
            canonicalNames: m.candidates.map((c) => c.canonicalName),
            ambiguous: m.ambiguous,
            uncertain: m.uncertain,
            chosenEntityId: m.chosenEntityId,
          })),
          expansionTerms: entityCtx.expansionTerms,
          ambiguous: entityCtx.ambiguous,
          projectMention: entityCtx.projectMention,
          relatedSubjects,
          hits: candidates.filter((c) => c.explain.entity !== undefined).length,
          admittedHits: admitted.filter((c) => c.explain.entity !== undefined).length,
        },
      } },
  };
}
