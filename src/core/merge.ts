/**
 * S5-M3 D01–D07：事实身份、语义关系与归并治理。
 *
 * 核心纪律：语义相似 ≠ 事实等价。相似度只发现候选；归并必须经过明确的
 * 事实关系判断与易误归并硬检查，并复用既有权威写入流程（commitCandidates），
 * 本模块不直接修改当前事实正文、不绕过事务/版本/证据治理。
 * 错误归并宁缺毋滥：不确定时保留独立事实或待确认关系。
 */
import { normalizeText, tokenize } from './tokenize';
import { CONCEPT_GROUPS } from './semantic';
import { conceptsOf, factSimilarity, parseChineseNumber, resolveAlias } from './semantic';
import type { DbAdapter } from './db';
import { assessEntityPair, resolveEntitiesForText, type EntityScope } from './entity';

export type FactRelation =
  | 'identical'
  | 'synonymous'
  | 'supplement'
  | 'independent_attribute'
  | 'fact_change'
  | 'correction'
  | 'historical_backfill'
  | 'conflict'
  | 'derived'
  | 'topic_similar'
  | 'unknown';

export type MergeDecision =
  | 'append_evidence'
  | 'supplement_existing'
  | 'new_version'
  | 'independent'
  | 'keep_historical'
  | 'pending_confirmation'
  | 'conflict_process';

export type FactInput = {
  text: string;
  subjectKey?: string;
  scope?: string;
  scopeId?: string;
  validFromMs?: number | null;
  validToMs?: number | null;
  /** 用户明确纠正标记（来源角色 correction 等）。 */
  correction?: boolean;
  /** 已知派生/转述来源线索。 */
  derivedFromKnown?: boolean;
  /** 来源角色字段（direct/correction/derived 等），与 correction/derivedFromKnown 等价。 */
  sourceRole?: string;
  /** 时间状态字段（current/historical 等），与事实区间互为补充。 */
  temporalStatus?: string;
  /** 极性字段（positive/negative）；文本极性优先，字段仅作结构化补充。 */
  polarity?: string;
  /** 确认状态字段（confirmed/tentative 等）。 */
  status?: string;
  /** 结构化属性键（调用方已知时）：同主体不同属性判独立属性。 */
  attributeKey?: string;
  /** 结构化值键（调用方已知时）：同属性异值判冲突。 */
  valueKey?: string;
  /** S5-M3.2 D1：事实涉及的注册表实体 id（调用方已消歧时提供）。 */
  entityIds?: string[];
  /**
   * 实体关系辅助信号（assessEntityPair 结果）：same 只增强相关性、
   * 不证明事实等价；different 阻断自动归并；ambiguous 不强选、待确认。
   */
  entityRelation?: 'same' | 'different' | 'unknown' | 'ambiguous';
};

export type FactPairAssessment = {
  relation: FactRelation;
  decision: MergeDecision;
  similarity: number;
  conceptScore: number;
  level: 1 | 2 | 3 | 4 | 5;
  blockers: string[];
  reasons: string[];
  /** 是否允许自动归并（仅完全相同/高确定同义且无阻断项）。 */
  autoMergeAllowed: boolean;
  /** 实体辅助信号回显：实体相同不代表事实相同。 */
  entity?: {
    relation: 'same' | 'different' | 'unknown' | 'ambiguous';
    sameEntity: boolean;
    factEquality: 'not_determined_by_entity';
  };
};

const NEGATION = /(不是|并非|没有|不再|未曾|从未|不喜欢|讨厌|拒绝|not |never|no longer)/;
const PLAN = /(计划|打算|准备|可能|也许|或许|想买|打算买|plan|planning|might|maybe)/;
const COMPLETED = /(已经|已|买了|完成了|更换了|换了|bought|completed|already)/;
const LIKE = /(喜欢|偏好|偏爱|like|prefer)/;
const SUPPORT = /(支持|赞成|support)/;
const ADOPT = /(采用|选定|决定用|adopt|decided)/;
const PAST = /(以前|之前|过去|曾经|原来|上次|previously|used to)/;
const CURRENT = /(现在|当前|目前|现居|主力|currently|now)/;
const GOAL = /(目标|希望|想要|goal|want)/;
const RESULT = /(完成|结果|已实现|达成|result|done)/;
const GUESS = /(猜测|可能|也许|不确定|大概|guess|maybe)/;
const CONFIRMED = /(确认|确定|已证实|confirmed)/;
const OTHER_PERSON = /(他说|她说|朋友说|同事说|家人说|转述|听说)/;

function numbersOf(text: string): number[] {
  return (normalizeText(text).match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
}

function normalizeForCompare(text: string): string {
  return normalizeText(text).replace(/[\s，。；;、,.!?！？「」『』""'']/g, '');
}

/** D04 易误归并硬检查：任一命中即阻断自动归并。 */
export function mergeBlockers(a: FactInput, b: FactInput): string[] {
  const blockers: string[] = [];
  const ta = a.text;
  const tb = b.text;
  if (NEGATION.test(ta) !== NEGATION.test(tb)) blockers.push('negation-mismatch');
  const na = numbersOf(ta);
  const nb = numbersOf(tb);
  if (na.length > 0 && nb.length > 0 && na.join(',') !== nb.join(',')) blockers.push('number-mismatch');
  if ((PLAN.test(ta) && COMPLETED.test(tb)) || (PLAN.test(tb) && COMPLETED.test(ta))) blockers.push('plan-vs-completed');
  if ((LIKE.test(ta) && /(买|购)/.test(tb) && !LIKE.test(tb)) || (LIKE.test(tb) && /(买|购)/.test(ta) && !LIKE.test(ta))) blockers.push('like-vs-bought');
  if ((PAST.test(ta) && CURRENT.test(tb)) || (PAST.test(tb) && CURRENT.test(ta))) blockers.push('past-vs-current');
  if ((SUPPORT.test(ta) && ADOPT.test(tb) && !SUPPORT.test(tb)) || (SUPPORT.test(tb) && ADOPT.test(ta) && !SUPPORT.test(ta))) blockers.push('support-vs-adopt');
  if (OTHER_PERSON.test(ta) !== OTHER_PERSON.test(tb)) blockers.push('attribution-mismatch');
  if ((GOAL.test(ta) && RESULT.test(tb)) || (GOAL.test(tb) && RESULT.test(ta))) blockers.push('goal-vs-result');
  if ((GUESS.test(ta) && CONFIRMED.test(tb)) || (GUESS.test(tb) && CONFIRMED.test(ta))) blockers.push('guess-vs-confirmed');
  if (a.scope !== undefined && b.scope !== undefined && (a.scope !== b.scope || (a.scopeId ?? '*') !== (b.scopeId ?? '*'))) blockers.push('scope-mismatch');
  const aliasA = resolveAlias(ta);
  const aliasB = resolveAlias(tb);
  if (aliasA.canonical !== null && aliasB.canonical !== null && aliasA.canonical !== aliasB.canonical) blockers.push('entity-mismatch');
  // 事实区间不重叠：过去事实与当前事实不得合并为同一现行事实。
  if (a.validFromMs != null && a.validToMs != null && b.validFromMs != null && a.validToMs <= b.validFromMs) blockers.push('disjoint-fact-interval');
  if (b.validFromMs != null && b.validToMs != null && a.validFromMs != null && b.validToMs <= a.validFromMs) blockers.push('disjoint-fact-interval');
  // 值级差异：两侧各有非同义、非停用内容 token（如上海/北京）时不得判同义。
  const synonymTokens = new Set(CONCEPT_GROUPS.flatMap((g) => g.terms.flatMap((t) => tokenize(t))));
  const stop = new Set(['我', '的', '了', '是', '在', '用户', '这', '那', '个', '为', '与', '和']);
  const tokensA = new Set(tokenize(ta));
  const tokensB = new Set(tokenize(tb));
  const diffA = [...tokensA].filter((t) => !tokensB.has(t) && !synonymTokens.has(t) && !stop.has(t));
  const diffB = [...tokensB].filter((t) => !tokensA.has(t) && !synonymTokens.has(t) && !stop.has(t));
  if (diffA.length > 0 && diffB.length > 0) blockers.push('value-token-mismatch');
  return [...new Set(blockers)];
}

/* ------------------------------ 通用事实结构解析 ------------------------------
 * 不依赖领域词表：把事实拆成主体/属性槽/值/时间/状态/极性/来源角色等通用
 * 语言结构信号——内容字多重集包含度（改写重排仍高）、共同前后缀（同属性槽
 * 换值）、数值集合（阿拉伯+中文数）、否定/模态/归属标记类别、事实区间
 * 先后、来源角色字段。相似度只发现候选，关系由结构差异决定。
 */
const FUNCTION_CHARS = new Set([...'的了是在为与和及或把被给对从到于也都还就，。；;、,.!?！？「」『』""\'\'：:（）()·—/ ']);
const NEGATION_MARK = /(不|没|未|无|非|从未|尚未|不得|受不了|沾不得|忌|讨厌|拒绝|never|not |no longer)/;
const UNCERTAIN_MARK = /(未定|尚无定论|不确定|未知|可能|也许|或许|猜测|大概|uncertain|maybe|might)/;
const CONFIRMED_MARK = /(确认|确定|已证实|证实|confirmed)/;
const INTENTION_MARK = /(计划|打算|准备|想|希望|想要|plan|planning|intend|want)/;
const COMPLETED_MARK = /(已经|已|学会|买了|完成了|加入了|购入|completed|bought|already)/;
const LIKE_MARK = /(喜欢|偏好|偏爱|爱吃|爱喝|like|prefer)/;
const OWN_MARK = /(拥有|有[一二两三四五六七八九十\d]+[把台个只辆件套]|买了|购入|own|has|have)/;
const SUPPORT_MARK = /(支持|赞成|support)/;
const ADOPT_MARK = /(决定采用|决定用|采用|选定|adopt|decided)/;
const PAST_MARK = /(以前|之前|过去|曾经|原来|上次|previously|used to)/;
const CURRENT_MARK = /(现在|当前|目前|现居|主力|currently|now)/;
const CHANGE_MARK = /(改成|换成|改用|改为|换为|改唱|改吃|改喝|改住|换了|不再|现在也|现在只|changed to|switched)/;
const DEONTIC_MUST = /(必须|不得|只能|只准|must)/;
const DEONTIC_MAY = /(可以|允许|能过夜|may|can )/;
const INFERENCE_MARK = /(推断|推测|据此|由此可见|据记忆|inferred|inference)/;
const CORRECTION_MARK = /^(更正|纠正|修正)[:：]/;

type FactFrame = {
  content: string[];
  numbers: number[];
  negated: boolean;
  uncertain: boolean;
  confirmed: boolean;
  intention: boolean;
  completed: boolean;
  like: boolean;
  own: boolean;
  support: boolean;
  adopt: boolean;
  past: boolean;
  current: boolean;
  change: boolean;
  speaker: string | null;
  owner: string | null;
};

const CN_NUM_CHARS = '零一二两三四五六七八九十百千万亿';
function parseCnNumberRun(run: string): number | null {
  // 年份式逐位读法（二零二四）与小数（二点八）单独处理，其余走通用中文数解析。
  if (/^[零一二三四五六七八九]{4}$/.test(run)) {
    const digit: Record<string, number> = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    return [...run].reduce((acc, ch) => acc * 10 + (digit[ch] ?? 0), 0);
  }
  if (run.includes('点')) {
    const [intPart, fracPart] = run.split('点');
    const intVal = intPart ? parseChineseNumber(intPart) : 0;
    if (intVal === null || !fracPart) return null;
    const digit: Record<string, number> = { 零: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
    let frac = 0;
    let scale = 0.1;
    for (const ch of fracPart) {
      if (!(ch in digit)) return null;
      frac += (digit[ch] as number) * scale;
      scale /= 10;
    }
    return intVal + frac;
  }
  return parseChineseNumber(run);
}

/** 数值集合：阿拉伯数字 + 中文数（含年份/小数）；「唯一」等非数值用法不计。 */
function numericValues(text: string): number[] {
  const t = normalizeText(text);
  const out: number[] = [];
  for (const m of t.matchAll(/\d+(?:\.\d+)?/g)) out.push(Number(m[0]));
  const cnRe = new RegExp(`[${CN_NUM_CHARS}]+(?:点[${CN_NUM_CHARS}]+)?`, 'g');
  for (const m of t.matchAll(cnRe)) {
    const run = m[0];
    const after = t[(m.index ?? 0) + run.length] ?? '';
    const before = t[(m.index ?? 0) - 1] ?? '';
    if (run === '一' && (after === '唯' || before === '唯')) continue;
    if (run.length === 1 && '一二两三四五六七八九十'.includes(run) && after === '' && before === '') continue;
    const value = parseCnNumberRun(run);
    if (value !== null) out.push(value);
  }
  return out.sort((x, y) => x - y);
}

function frameOf(fact: FactInput): FactFrame {
  const t = normalizeText(fact.text);
  const speakerMatch = /^([^，。；;、:：]{1,4}?)(说|表示|称)/.exec(fact.text.trim());
  const ownerMatch = /^([^，。；;、:：]{1,6}?)的/.exec(fact.text.trim());
  return {
    // 内容单位：ASCII 词为单位、CJK 逐字；虚词/标点不计。
    content: [...t.matchAll(/[a-z0-9]+|./gu)].map((m) => m[0]).filter((u) => !FUNCTION_CHARS.has(u)),
    numbers: numericValues(fact.text),
    negated: NEGATION_MARK.test(t),
    uncertain: UNCERTAIN_MARK.test(t),
    confirmed: CONFIRMED_MARK.test(t),
    intention: INTENTION_MARK.test(t),
    completed: COMPLETED_MARK.test(t),
    like: LIKE_MARK.test(t),
    own: OWN_MARK.test(t),
    support: SUPPORT_MARK.test(t),
    adopt: ADOPT_MARK.test(t),
    past: PAST_MARK.test(t),
    current: CURRENT_MARK.test(t),
    change: CHANGE_MARK.test(t),
    speaker: speakerMatch ? (speakerMatch[1] as string) : null,
    owner: ownerMatch ? (ownerMatch[1] as string) : null,
  };
}

function multisetIntersection(a: string[], b: string[]): number {
  const counts = new Map<string, number>();
  for (const ch of a) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let inter = 0;
  for (const ch of b) {
    const n = counts.get(ch) ?? 0;
    if (n > 0) {
      inter += 1;
      counts.set(ch, n - 1);
    }
  }
  return inter;
}

function isSubsequence(a: string[], b: string[]): boolean {
  let i = 0;
  for (const unit of b) {
    if (unit === a[i]) i += 1;
    if (i >= a.length) return true;
  }
  return i >= a.length;
}

function commonPrefixLen(a: string[], b: string[]): number {
  let i = 0;
  while (i < Math.min(a.length, b.length) && a[i] === b[i]) i += 1;
  return i;
}

function commonSuffixLen(a: string[], b: string[], maxSuffix: number): number {
  let i = 0;
  while (i < maxSuffix && a[a.length - 1 - i] === b[b.length - 1 - i]) i += 1;
  return i;
}

function numbersEqual(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function numbersSubset(a: number[], b: number[]): boolean {
  const rest = [...b];
  for (const v of a) {
    const idx = rest.indexOf(v);
    if (idx < 0) return false;
    rest.splice(idx, 1);
  }
  return true;
}

/**
 * D03 五级重复检测 + D01 关系判定（结构化）：
 * 来源角色（纠正/派生）→ 精确身份 → 事实区间先后（历史补录/真实变化）→
 * 候选扩展（补充）→ 作用域/归属/模态类别差异（主题相似）→ 数值/极性/同槽
 * 换值（冲突）→ 高包含改写（同义）→ 同主体不同属性（独立属性）→ 未知。
 * 自动归并仍仅限完全相同且无硬阻断项；同义/补充一律待确认。
 */
export function assessFactPair(existing: FactInput, candidate: FactInput): FactPairAssessment {
  const blockers = mergeBlockers(existing, candidate);
  const sim = factSimilarity(existing.text, candidate.text);
  const fa = frameOf(existing);
  const fb = frameOf(candidate);
  const sameSubjectKey = existing.subjectKey !== undefined && candidate.subjectKey !== undefined
    && normalizeText(existing.subjectKey) === normalizeText(candidate.subjectKey);
  const identicalText = normalizeForCompare(existing.text) === normalizeForCompare(candidate.text);
  const inter = multisetIntersection(fa.content, fb.content);
  const minLen = Math.max(1, Math.min(fa.content.length, fb.content.length));
  const containment = inter / minLen;
  const jaccard = inter / Math.max(1, fa.content.length + fb.content.length - inter);
  const prefix = commonPrefixLen(fa.content, fb.content);
  const suffix = commonSuffixLen(fa.content, fb.content, minLen - prefix);
  const middleA = fa.content.length - prefix - suffix;
  const middleB = fb.content.length - prefix - suffix;
  // 实体辅助信号：same 只增强相关性（related），different/ambiguous 进阻断项。
  // 实体相同≠事实相同：same 不改变数值/极性/模态/属性等既有判定与 mergeBlockers。
  const entityRelation = candidate.entityRelation ?? existing.entityRelation;
  if (entityRelation === 'different' && !blockers.includes('entity-different')) blockers.push('entity-different');
  if (entityRelation === 'ambiguous' && !blockers.includes('entity-ambiguous')) blockers.push('entity-ambiguous');
  const related = sameSubjectKey || prefix >= 2 || containment >= 0.35 || entityRelation === 'same';
  const scopeMismatch = blockers.includes('scope-mismatch');
  const numbersDiffer = fa.numbers.length > 0 && fb.numbers.length > 0 && !numbersEqual(fa.numbers, fb.numbers);
  const entityEcho = entityRelation !== undefined
    ? {
      relation: entityRelation,
      sameEntity: entityRelation === 'same',
      factEquality: 'not_determined_by_entity' as const,
    }
    : undefined;
  const mk = (
    relation: FactRelation,
    decision: MergeDecision,
    level: 1 | 2 | 3 | 4 | 5,
    reasons: string[],
    autoMergeAllowed = false,
  ): FactPairAssessment => ({
    relation, decision, similarity: sim.score, conceptScore: sim.conceptScore, level, blockers,
    reasons: entityRelation === 'same' ? [...reasons, 'entity:same-auxiliary'] : reasons,
    autoMergeAllowed: autoMergeAllowed && entityRelation !== 'different' && entityRelation !== 'ambiguous',
    ...(entityEcho !== undefined ? { entity: entityEcho } : {}),
  });

  // 来源角色优先：明确纠正与已知派生不由文本相似度推翻。
  if (candidate.correction === true || candidate.sourceRole === 'correction' || CORRECTION_MARK.test(candidate.text.trim())) {
    return mk('correction', 'new_version', 5, ['explicit-correction']);
  }
  if (candidate.derivedFromKnown === true || candidate.sourceRole === 'derived' || candidate.sourceRole === 'inferred'
    || (INFERENCE_MARK.test(candidate.text) && !INFERENCE_MARK.test(existing.text))) {
    return mk('derived', 'pending_confirmation', 4, ['known-derived-source']);
  }
  // 同名不同实体：正文相同也不得自动归并（同名误归并治理）。
  if (entityRelation === 'different') {
    return mk(containment >= 0.3 ? 'topic_similar' : 'unknown', 'independent', 5,
      ['entity:different-homonym-guard']);
  }
  if (identicalText && entityRelation === 'ambiguous') {
    return mk('synonymous', 'pending_confirmation', 2, ['identical-text-entity-ambiguous']);
  }
  if (identicalText && blockers.length === 0) {
    return {
      relation: 'identical', decision: 'append_evidence', similarity: 1,
      conceptScore: sim.conceptScore, level: 1, blockers,
      reasons: entityRelation === 'same'
        ? ['normalized-identical', 'entity:same-auxiliary'] : ['normalized-identical'],
      autoMergeAllowed: true,
      ...(entityEcho !== undefined ? { entity: entityEcho } : {}),
    };
  }

  // 结构化属性/值字段（调用方提供时）：同主体不同属性=独立属性，同属性异值=冲突。
  if (existing.attributeKey !== undefined && candidate.attributeKey !== undefined && related && !scopeMismatch) {
    if (existing.attributeKey !== candidate.attributeKey) {
      return mk('independent_attribute', 'independent', 3, ['structured-attribute-differs']);
    }
    if (existing.valueKey !== undefined && candidate.valueKey !== undefined && existing.valueKey !== candidate.valueKey
      && existing.validToMs == null && candidate.validFromMs == null) {
      return mk('conflict', 'conflict_process', 3, ['structured-value-differs']);
    }
  }

  // 事实区间先后：候选严格更早=历史补录；既有区间已结束、候选后继=真实变化。
  const candidateEarlier = candidate.validToMs != null && existing.validFromMs != null && candidate.validToMs <= existing.validFromMs;
  const candidateLater = existing.validToMs != null && candidate.validFromMs != null && candidate.validFromMs >= existing.validToMs;
  const temporalEarlier = candidate.temporalStatus === 'historical' && existing.temporalStatus === 'current';
  const temporalLater = existing.temporalStatus === 'historical' && candidate.temporalStatus === 'current';
  if (related && !identicalText && (candidateEarlier || (temporalEarlier && candidate.validFromMs != null && existing.validFromMs != null && candidate.validFromMs < existing.validFromMs))) {
    return mk('historical_backfill', 'keep_historical', 5, ['candidate-interval-earlier']);
  }
  if (related && !identicalText && (candidateLater || (temporalLater && candidate.validFromMs != null && existing.validFromMs != null && candidate.validFromMs > existing.validFromMs))) {
    return mk('fact_change', 'new_version', 5, ['candidate-interval-successor']);
  }
  if (identicalText) {
    // 正文相同但有硬阻断（作用域/区间等）：不自动合并，按作用域差异独立保留。
    return mk(scopeMismatch ? 'topic_similar' : 'synonymous', scopeMismatch ? 'independent' : 'pending_confirmation', 2, ['identical-text-with-blocker']);
  }

  // 候选扩展既有事实（补充）：既有内容基本被候选包含且候选显著更长，
  // 或候选以既有正文为前缀续写；数值被替换（非新增）时不算补充。
  const existingContained = fa.content.length === 0 ? 0 : inter / fa.content.length;
  const lengthRatio = fb.content.length / Math.max(1, fa.content.length);
  const prefixExtension = normalizeForCompare(candidate.text).startsWith(normalizeForCompare(existing.text))
    && fb.content.length - fa.content.length >= 2;
  if (!scopeMismatch && related && numbersSubset(fa.numbers, fb.numbers)
    && ((existingContained >= 0.92 && lengthRatio >= 1.45 && isSubsequence(fa.content, fb.content)) || prefixExtension)) {
    return mk('supplement', 'supplement_existing', 3, ['candidate-extends-existing']);
  }

  // 作用域不同：两事实可同时成立，不合并也不构成冲突。
  if (scopeMismatch) {
    return containment >= 0.3
      ? mk('topic_similar', 'independent', 5, ['scope-differs'])
      : mk('unknown', 'independent', 5, ['scope-differs-unrelated']);
  }

  // 归属主体不同（谁说的）：转述与本人陈述是不同事实。
  if (fa.speaker !== null && fb.speaker !== null && fa.speaker !== fb.speaker && containment >= 0.45) {
    return mk('topic_similar', 'independent', 5, ['attribution-differs']);
  }

  // 模态/状态类别差异：计划≠完成、猜测≠确认、喜欢≠拥有、支持≠采用、
  // 目标≠结果——同主题不同状态，独立保留而非冲突或同义。
  const modalityMismatch =
    ((fa.intention && fb.completed && !fa.completed) || (fb.intention && fa.completed && !fb.completed))
    || ((fa.uncertain && fb.confirmed) || (fb.uncertain && fa.confirmed))
    || ((fa.like && fb.own && !fa.own) || (fb.like && fa.own && !fb.own))
    || ((fa.support && fb.adopt && !fb.support) || (fb.support && fa.adopt && !fa.support))
    || blockers.includes('goal-vs-result') || blockers.includes('like-vs-bought');
  if (modalityMismatch && containment >= 0.45) {
    return mk('topic_similar', 'independent', 5, ['modality-or-status-differs']);
  }

  // 显式变化构造（改成/换成/改用/不再…）：同主体新状态为真实变化。
  if (fb.change && related && containment >= 0.35 && !fa.change) {
    return mk('fact_change', 'new_version', 3, ['explicit-change-construction']);
  }
  // 过去/现在同谓词同值：时间限定不同，主题相似而非变化或冲突。
  if (((fa.past && fb.current) || (fb.past && fa.current)) && containment >= 0.6) {
    return mk('topic_similar', 'independent', 5, ['past-vs-current-same-predicate']);
  }

  // 冲突：同框架下数值替换、极性翻转、强制/许可对立、同属性槽换值。
  if (numbersDiffer && containment >= 0.65) {
    return mk('conflict', 'conflict_process', 5, ['numeric-value-differs']);
  }
  if (fa.negated !== fb.negated && containment >= 0.55) {
    return mk('conflict', 'conflict_process', 5, ['polarity-differs']);
  }
  // 极性字段兜底：文本均无否定标记而结构化极性相反时才采用字段（文本优先，
  // 避免「未定/尚无定论」这类文本同极性被字段标注差异推翻）。
  if (!fa.negated && !fb.negated && existing.polarity !== undefined && candidate.polarity !== undefined
    && existing.polarity !== candidate.polarity && containment >= 0.65) {
    return mk('conflict', 'conflict_process', 5, ['polarity-field-differs']);
  }
  // 确认状态不同（暂定 vs 已确认）：同主题不同确定性，待确认而非同义合并。
  if (existing.status !== undefined && candidate.status !== undefined && existing.status !== candidate.status
    && containment >= 0.65) {
    return mk('topic_similar', 'pending_confirmation', 5, ['confirmation-status-differs']);
  }
  if (((DEONTIC_MUST.test(existing.text) && DEONTIC_MAY.test(candidate.text))
    || (DEONTIC_MUST.test(candidate.text) && DEONTIC_MAY.test(existing.text))) && containment >= 0.5) {
    return mk('conflict', 'conflict_process', 5, ['deontic-differs']);
  }
  // 限制性标记一侧有、一侧无（只接受本地 vs 接受远程）：范围对立为冲突。
  const restrictiveA = /(只|仅|唯一|只能)/.test(existing.text);
  const restrictiveB = /(只|仅|唯一|只能)/.test(candidate.text);
  if (restrictiveA !== restrictiveB && containment >= 0.6 && middleA + middleB >= 2) {
    return mk('conflict', 'conflict_process', 5, ['restrictive-scope-differs']);
  }
  // 同属性槽换值：共同框架后仅值段不同。值段在句末（无共同后缀），或框架
  // 足够长且共同后缀至多一字；谓词换说法而值相同（住在/现居+上海）不在此列。
  if (prefix >= 2 && prefix >= 0.4 * minLen && middleA >= 1 && middleA <= 3 && middleB >= 1 && middleB <= 3
    && jaccard >= 0.3 && containment >= 0.45 && (suffix === 0 || (prefix >= 3 && suffix <= 1))) {
    return mk('conflict', 'conflict_process', 3, ['same-slot-value-differs']);
  }
  // 主体段扩张而谓词相同（用户…/用户母亲…）：主体不同，不是同义。
  if (prefix >= 1 && middleA === 0 && middleB >= 2 && suffix >= 3) {
    return mk('topic_similar', 'independent', 4, ['subject-phrase-differs']);
  }
  // 属性概念不匹配（型号 vs 壳颜色）：同实体不同属性，先于概念同义判定。
  const ownerDiffersEarly = fa.owner !== null && fb.owner !== null && fa.owner !== fb.owner;
  if (sim.attributeMismatch && containment < 0.75 && !ownerDiffersEarly) {
    return mk('independent_attribute', 'independent', 4, ['attribute-concept-differs']);
  }

  // 同义改写：内容高度包含（重排/换说法）且数值、极性、模态一致；待确认。
  const sharedConcepts = [...conceptsOf(existing.text)].filter((c) => conceptsOf(candidate.text).has(c));
  if (containment >= 0.72 && jaccard >= 0.42 && !numbersDiffer && fa.negated === fb.negated) {
    return mk('synonymous', 'pending_confirmation', 4, ['high-content-containment-rewrite', ...sharedConcepts]);
  }
  if (containment >= 0.6 && sim.conceptScore >= 0.5 && sharedConcepts.length > 0 && !numbersDiffer && fa.negated === fb.negated) {
    return mk('synonymous', 'pending_confirmation', 4, ['shared-concept-same-value', ...sharedConcepts]);
  }

  // 同主体不同属性：共享主体但谓词/值基本不重叠，独立成事实。
  const ownerDiffers = ownerDiffersEarly;
  if ((prefix >= 2 || (sameSubjectKey && inter >= 2) || entityRelation === 'same')
    && containment < 0.72 && !ownerDiffers) {
    return mk('independent_attribute', 'independent', 4, ['shared-subject-different-attribute']);
  }
  if (containment < 0.35 && prefix < 2) {
    return mk('unknown', 'independent', 4, ['insufficient-relation-evidence']);
  }
  return mk('topic_similar', 'independent', 4, ['shared-topic-no-equivalence']);
}

/**
 * S5-M3.2 D1：以实体注册表辅助信号评估事实对。
 * 实体 id 优先取调用方提供的 entityIds；缺省时以 resolveEntitiesForText
 * 从正文消歧（仅 chosenEntityId 计为已消歧，歧义提及标 ambiguous 不强选，
 * pending/推测别名不参与）。两侧均有已消歧实体时以 assessEntityPair 判定
 * same/different；任一侧歧义标 ambiguous。实体信号只辅助发现与关系判断，
 * mergeBlockers 与事实等价判定不变。
 */
export function assessFactPairWithEntities(
  db: DbAdapter, existing: FactInput, candidate: FactInput,
): FactPairAssessment {
  const scopeOf = (fact: FactInput): EntityScope | undefined => {
    if (fact.scope === 'project' && fact.scopeId !== undefined) return { scope: 'project', scopeId: fact.scopeId };
    if (fact.scope === 'conversation' && fact.scopeId !== undefined) return { scope: 'conversation', scopeId: fact.scopeId };
    return { scope: 'global', scopeId: '*' };
  };
  const resolveSide = (fact: FactInput): { ids: string[]; ambiguous: boolean } => {
    if (fact.entityIds !== undefined && fact.entityIds.length > 0) {
      return { ids: fact.entityIds, ambiguous: false };
    }
    try {
      const resolution = resolveEntitiesForText(db, fact.text, scopeOf(fact));
      const ids = resolution.mentions
        .map((m) => m.chosenEntityId)
        .filter((id): id is string => id !== null);
      return { ids: [...new Set(ids)], ambiguous: resolution.ambiguous };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/no such table|no such column|规范会话身份/i.test(message)) return { ids: [], ambiguous: false };
      throw err;
    }
  };
  const a = resolveSide(existing);
  const b = resolveSide(candidate);
  let entityRelation: FactInput['entityRelation'] = candidate.entityRelation ?? existing.entityRelation;
  if (entityRelation === undefined) {
    if (a.ambiguous || b.ambiguous) entityRelation = 'ambiguous';
    else if (a.ids.length > 0 && b.ids.length > 0) {
      let sawDifferent = false;
      entityRelation = 'unknown';
      for (const idA of a.ids) {
        for (const idB of b.ids) {
          const pair = assessEntityPair(db, idA, idB);
          if (pair.sameEntity) entityRelation = 'same';
          else if (pair.relation === 'different') sawDifferent = true;
        }
      }
      if (entityRelation !== 'same' && sawDifferent) entityRelation = 'different';
    }
  }
  return assessFactPair(
    { ...existing, entityIds: a.ids },
    { ...candidate, entityIds: b.ids, ...(entityRelation !== undefined ? { entityRelation } : {}) },
  );
}

/* ------------------------------ D06 既有重复治理（诊断/预览） ------------------------------ */
export type DuplicateDiagnostic = {
  aId: string;
  bId: string;
  assessment: FactPairAssessment;
  /** 影响预览：自动归并是否被允许、需确认项。默认不自动全库合并。 */
  preview: { autoMerge: boolean; requiresConfirmation: boolean; note: string };
};

export function diagnoseDuplicates(
  memories: {
    id: string; text: string; subjectKey?: string; scope?: string; scopeId?: string;
    entityIds?: string[];
  }[],
  opts: { minSimilarity?: number; maxPairs?: number; db?: DbAdapter } = {},
): DuplicateDiagnostic[] {
  const min = opts.minSimilarity ?? 0.45;
  const maxPairs = opts.maxPairs ?? 200;
  const out: DuplicateDiagnostic[] = [];
  for (let i = 0; i < memories.length && out.length < maxPairs; i += 1) {
    for (let j = i + 1; j < memories.length && out.length < maxPairs; j += 1) {
      const a = memories[i] as (typeof memories)[number];
      const b = memories[j] as (typeof memories)[number];
      // 实体辅助发现：提供 db 时以 assessEntityPair 信号参与关系判断；
      // 同实体对降低发现阈值（别名表述相似度低也进诊断），不同实体不自动归并。
      const assessment = opts.db !== undefined
        ? assessFactPairWithEntities(opts.db, a, b)
        : assessFactPair(a, b);
      const effectiveMin = assessment.entity?.relation === 'same' ? Math.min(min, 0.2) : min;
      if (assessment.similarity < effectiveMin && assessment.relation !== 'identical') continue;
      out.push({
        aId: a.id,
        bId: b.id,
        assessment,
        preview: {
          autoMerge: assessment.autoMergeAllowed,
          requiresConfirmation: !assessment.autoMergeAllowed,
          note: assessment.autoMergeAllowed
            ? '完全相同且无阻断项，可经权威写入流程追加证据'
            : '默认不自动合并；需事实等价性与来源关系确认后治理',
        },
      });
    }
  }
  return out.sort((x, y) => y.assessment.similarity - x.assessment.similarity);
}

/* ------------------------------ D07 语义回流辅助识别 ------------------------------ */
export type BackflowAssessment = {
  likelyDerived: boolean;
  similarity: number;
  protectedUserSignal: boolean;
  reasons: string[];
};

/**
 * 语义相似只提供来源关系线索，不能单独认定同源；用户确认/补充/纠正受保护，
 * 不得误判为自身回流，也不得降低用户消息提取资格。
 */
export function assessSemanticBackflow(
  candidateText: string,
  recalledTexts: string[],
  opts: { userConfirmed?: boolean; userCorrection?: boolean; hasNewFact?: boolean } = {},
): BackflowAssessment {
  const protectedUserSignal = opts.userConfirmed === true || opts.userCorrection === true || opts.hasNewFact === true;
  let best = 0;
  for (const recalled of recalledTexts) best = Math.max(best, factSimilarity(candidateText, recalled).score);
  const reasons: string[] = [];
  if (best >= 0.6) reasons.push('high-semantic-similarity-to-recalled');
  if (protectedUserSignal) reasons.push('protected-user-signal');
  return {
    likelyDerived: best >= 0.6 && !protectedUserSignal,
    similarity: best,
    protectedUserSignal,
    reasons,
  };
}
