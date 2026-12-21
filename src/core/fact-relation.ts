import type { FactClaim } from '../contracts/memory';
import { parseFactClaim } from '../contracts/memory';
import type { DbAdapter } from './db';
import { expansionTermsForText } from './entity';
import { assessFactPairWithEntities, type FactPairAssessment } from './merge';
import { conceptsOf, expandConceptTerms, isAttributeConcept } from './semantic';
import { buildRecallExpression, recallFragments } from './tokenize';
import { factValidAt } from './validity';
import { versionState } from './version-state';

/**
 * RB2-01 共用事实关系决策服务：前台协作、普通事实候选（含后台提取）、
 * 明确控制共用同一裁决，不再各写一套词面启发式。
 *
 * 纪律：
 * - FTS/概念扩展/文本相似度只作候选召回与置信线索，不作唯一同槽/变化裁决；
 * - 语义身份由可选 claim 声明（主体/槽位/值/限定/时间状态/关系意向）
 *   + 实体注册表 + 区间 + 目标版本绑定共同决定，kind/subjectKey 字符串
 *   不是语义身份；
 * - 声明是线索不是授权/真值：与实体注册表、目标版本或既有声明冲突时
 *   不强制合并/覆盖，落待确认或回退旧路径；
 * - 未知限定 ≠ 显式无限定；不可判定保持待确认，不计为支持或冲突；
 * - 候选发现有界分页，截断/实体含糊时 sufficient=false 表达判断不充分，
 *   不把未找到当作已证明无重复/无冲突；
 * - 语义分类 ≠ 修订许可：change/correction 接续仍由调用方按确认保护、
 *   操作许可、证据资格与版本条件执行。
 *
 * 持久化：沿 M4.2 R27/R29 先例，声明以规范编码 `fact_claim:v1:{json}`
 * 存于既有 memory_version_states.note 末段，schema008 不变、无新迁移。
 * relation/relatedMemoryId/relatedRevision 是单次提交意向，不持久化。
 */

export type { FactClaim };

export type FactRelationKind =
  | 'same_fact'        // 同实体同槽同值/补充：去重+证据接续
  | 'coexist'          // 不同属性/限定/区间并存
  | 'change'           // 真实变化：supersede 保留旧时段
  | 'correction'       // 原事实从来错误：correct + erroneous
  | 'conflict_pending' // 冲突无合法修订条件/判断不充分：待确认不并列
  | 'historical_or_temporary' // 历史/临时/计划/不确定：不作当前长期事实
  | 'unknown';         // 无可靠关系证据：独立（旧路径）

export type FactRelationNextStep =
  | 'none' | 'use_existing' | 'correct_or_supersede_target' | 'user_decision'
  | 'terminal' | 'reread' | 'retry_after_ingest';

export type FactRowLike = {
  id: string;
  scope: string;
  scope_id: string;
  kind: string;
  subject_key: string;
  text: string;
  status: string;
  authority: string;
  revision: number;
  valid_from_ms: number | null;
  valid_to_ms: number | null;
};

export type FactCandidateInput = {
  text: string;
  kind?: string;
  subjectKey: string;
  scope: string;
  scopeId: string;
  keywords?: string[];
  validFromMs?: number | null;
  validToMs?: number | null;
  claim?: FactClaim;
  /** 证据含真人 correction 角色。 */
  correctionEvidence?: boolean;
  /** 候选证据等级 tentative（后台不确定推断）。 */
  tentative?: boolean;
};

export type FactRelationDecision = {
  kind: FactRelationKind;
  /** 稳定机器原因码（沿用既有 code 集合，新增仅 fact_claim_* 待确认原因）。 */
  code: string;
  nextStep: FactRelationNextStep;
  retryable: boolean;
  /** 判断是否充分：截断/含糊/目标过期时 false，不得宣称已证明无冲突。 */
  sufficient: boolean;
  /** 裁决依据：claim 声明 / related 目标引用 / 词面回退。 */
  provenance: 'claim' | 'target' | 'lexical';
  reasons: string[];
  blockers: string[];
  assessment: FactPairAssessment;
  relatedMemoryId: string;
  relatedRevision: number;
};

/* ------------------------------ claim 持久化编码 ------------------------------ */

const CLAIM_NOTE_MARKER = 'fact_claim:v1:';

export type ParsedFactClaim =
  | { state: 'declared'; claim: FactClaim }
  | { state: 'legacy_undeclared' }
  | { state: 'malformed' };

/** 持久化形态：只保留事实身份字段，单次意向不落库。 */
export function persistentFactClaim(claim: FactClaim): FactClaim {
  return {
    ...(claim.entityKey !== undefined ? { entityKey: claim.entityKey } : {}),
    aspectKey: claim.aspectKey,
    objectKey: claim.objectKey,
    ...(claim.qualifierKey !== undefined ? { qualifierKey: claim.qualifierKey } : {}),
    stance: claim.stance,
    ...(claim.temporal !== undefined ? { temporal: claim.temporal } : {}),
  };
}

export function encodeFactClaim(claim: FactClaim): string {
  const p = persistentFactClaim(claim);
  // 键序固定：槽位通道 LIKE 按 "aspectKey":"..." 定位；键值经规范化无 ';'。
  return CLAIM_NOTE_MARKER + JSON.stringify({
    ...(p.entityKey !== undefined ? { entityKey: p.entityKey } : {}),
    aspectKey: p.aspectKey,
    objectKey: p.objectKey,
    ...(p.qualifierKey !== undefined ? { qualifierKey: p.qualifierKey } : {}),
    stance: p.stance,
    ...(p.temporal !== undefined ? { temporal: p.temporal } : {}),
  });
}

/** 定位 note 中声明段的精确跨度（JSON 对象平衡括号，字符串内括号不计）。 */
export function factClaimSegmentSpan(note: string | null | undefined): { start: number; end: number; json: string } | null {
  if (note === null || note === undefined) return null;
  const at = note.indexOf(CLAIM_NOTE_MARKER);
  if (at < 0) return null;
  const jsonStart = at + CLAIM_NOTE_MARKER.length;
  if (note[jsonStart] !== '{') return { start: at, end: note.length, json: note.slice(jsonStart) };
  let depth = 0; let inString = false; let escaped = false;
  for (let i = jsonStart; i < note.length; i++) {
    const ch = note[i] as string;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return { start: at, end: i + 1, json: note.slice(jsonStart, i + 1) };
    }
  }
  return { start: at, end: note.length, json: note.slice(jsonStart) };
}

/** 把声明编码拼到 note 末段（已有声明段时替换）；无声明时原样返回。 */
export function noteWithFactClaim(note: string | null | undefined, claim: FactClaim | undefined): string | null {
  if (claim === undefined) return note ?? null;
  const base = stripFactClaim(note);
  const encoded = encodeFactClaim(claim);
  return base === null || base === '' ? encoded : `${base};${encoded}`;
}

/**
 * 去掉 note 中的声明段，只删该段：其余状态原因/待确认决定/历史元数据段
 * （含声明段之后的段）原样保留，分隔符归一。
 */
export function stripFactClaim(note: string | null | undefined): string | null {
  if (note === null || note === undefined) return null;
  const span = factClaimSegmentSpan(note);
  if (span === null) return note;
  const rest = `${note.slice(0, span.start)};${note.slice(span.end)}`
    .split(';').map((x) => x.trim()).filter((x) => x.length > 0).join(';');
  return rest === '' ? null : rest;
}

/** 严格解析 note 中声明段；无标记=旧数据未声明，畸形=malformed（保守处理）。 */
export function parseFactClaimNote(note: string | null | undefined): ParsedFactClaim {
  const span = factClaimSegmentSpan(note);
  if (span === null) return { state: 'legacy_undeclared' };
  try {
    const claim = parseFactClaim(JSON.parse(span.json), 'fact_claim');
    if (claim === undefined) return { state: 'malformed' };
    return { state: 'declared', claim: persistentFactClaim(claim) };
  } catch {
    return { state: 'malformed' };
  }
}

/** 读取某记忆当前 revision 的声明（版本绑定，不跨版本推断）。 */
export function factClaimOf(db: DbAdapter, memoryId: string, revision: number): ParsedFactClaim {
  try {
    return parseFactClaimNote(versionState(db, memoryId, revision)?.note ?? null);
  } catch {
    return { state: 'legacy_undeclared' };
  }
}

/* -------------------- HF01 版本声明接续决策（单一规则） -------------------- */

export type VersionClaimDecision =
  | { state: 'declared'; claim: FactClaim; source: 'provided' | 'carried_unchanged' }
  | {
      state: 'undeclared';
      reason: 'semantic_change_without_claim' | 'previous_undeclared' | 'previous_malformed';
      changedFields: string[];
    };

export type VersionClaimInput = {
  /** 上一版本：正文/kind/事实区间 + 其声明解析结果。 */
  previous: {
    text: string;
    kind?: string;
    validFromMs?: number | null;
    validToMs?: number | null;
    claim: ParsedFactClaim;
  };
  /** 本版本：正文/kind/事实区间 + 本次提交的声明材料（可选，旧客户端可省略）。 */
  next: {
    text: string;
    kind?: string;
    validFromMs?: number | null;
    validToMs?: number | null;
    claim?: FactClaim;
  };
};

/**
 * HF01 共用版本声明决策：前台协作、后台候选、明确控制、公共版本写入
 * （evolveMemoryToNextRevision）全部经此一处决定新版本可用声明。
 *
 * 规则（核心不变量：声明只描述其所在版本）：
 * - 本次带合法声明：按既有合同持久化（只存身份字段），不从旧声明拼凑
 *   值/限定/时间/立场；
 * - 无新声明且正文/kind/事实区间逐项未变（仅追加证据、置顶/召回开关、
 *   关键词等明确不改变事实语义的元数据更新）：保留原声明；
 * - 正文、属性(kind)、实体/限定/立场（只能经新声明表达）、事实时间或
 *   版本语义任一变化且无新声明：不整体继承，当前版本未声明/待核验；
 *   操作本身照常合法执行，不因缺可选 claim 拒绝旧客户端；
 * - 不凭 subjectKey 不变判定语义不变（本函数根本不看 subjectKey）；
 * - 上一版本未声明/畸形：不猜测、不修复性继承。
 */
export function decideVersionClaim(input: VersionClaimInput): VersionClaimDecision {
  if (input.next.claim !== undefined) {
    return { state: 'declared', claim: persistentFactClaim(input.next.claim), source: 'provided' };
  }
  const prev = input.previous.claim;
  if (prev.state === 'malformed') {
    return { state: 'undeclared', reason: 'previous_malformed', changedFields: [] };
  }
  if (prev.state !== 'declared') {
    return { state: 'undeclared', reason: 'previous_undeclared', changedFields: [] };
  }
  const changedFields: string[] = [];
  if (input.next.text !== input.previous.text) changedFields.push('text');
  if (input.next.kind !== undefined && input.previous.kind !== undefined
    && input.next.kind !== input.previous.kind) changedFields.push('kind');
  if ((input.next.validFromMs ?? null) !== (input.previous.validFromMs ?? null)) changedFields.push('validFromMs');
  if ((input.next.validToMs ?? null) !== (input.previous.validToMs ?? null)) changedFields.push('validToMs');
  if (changedFields.length > 0) {
    return { state: 'undeclared', reason: 'semantic_change_without_claim', changedFields };
  }
  return { state: 'declared', claim: prev.claim, source: 'carried_unchanged' };
}

/** 按决策生成新版本 note：保留 base 的状态原因/历史元数据段，只增删声明段。 */
export function noteForVersionClaim(
  baseNote: string | null | undefined, decision: VersionClaimDecision,
): string | null {
  const base = stripFactClaim(baseNote);
  return decision.state === 'declared' ? noteWithFactClaim(base, decision.claim) : base;
}

/* -------------------- HF01 旧不一致声明有界审计（只读） -------------------- */

export type FactClaimAuditItem = {
  memoryId: string;
  revision: number;
  previousRevision: number | null;
  reason: 'suspect_carried_claim' | 'malformed_claim';
  aspectKey: string | null;
  objectKey: string | null;
  changedFields: string[];
};

/**
 * 有界、可审查地检测旧数据中可能不一致的声明（只读，不自动重写、不批量
 * 清空、不调用模型）：相邻版本正文/kind/事实区间已变而声明与上一版本
 * 逐字段相同者列为 suspect（也可能是调用者合法重申同一值，需人工核验，
 * 不据此自动改数据）；声明段畸形者列为 malformed。limit 有界（默认 100，
 * 上限 500），truncated 显式表达未扫完，offset 可分页续查。
 */
export function auditFactClaimConsistency(
  db: DbAdapter, opts: { limit?: number; offset?: number } = {},
): { items: FactClaimAuditItem[]; scanned: number; truncated: boolean; nextOffset: number | null } {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);
  let rows: {
    memory_id: string; revision: number; text: string; kind: string;
    fact_from_ms: number | null; fact_to_ms: number | null; note: string | null;
  }[];
  try {
    rows = db.all(
      `SELECT s.memory_id, s.revision, r.text, m.kind, s.fact_from_ms, s.fact_to_ms, s.note
         FROM memory_version_states s
         JOIN memory_revisions r ON r.memory_id=s.memory_id AND r.revision=s.revision
         JOIN memories m ON m.id=s.memory_id
        WHERE s.note LIKE ?
        ORDER BY s.memory_id ASC, s.revision ASC LIMIT ? OFFSET ?`,
      `%${CLAIM_NOTE_MARKER}%`, limit + 1, offset,
    );
  } catch {
    return { items: [], scanned: 0, truncated: false, nextOffset: null };
  }
  const truncated = rows.length > limit;
  const page = rows.slice(0, limit);
  const items: FactClaimAuditItem[] = [];
  for (const row of page) {
    const parsed = parseFactClaimNote(row.note);
    if (parsed.state === 'malformed') {
      items.push({
        memoryId: row.memory_id, revision: row.revision, previousRevision: null,
        reason: 'malformed_claim', aspectKey: null, objectKey: null, changedFields: [],
      });
      continue;
    }
    if (parsed.state !== 'declared' || row.revision <= 1) continue;
    const prevRev = db.get<{ text: string }>(
      'SELECT text FROM memory_revisions WHERE memory_id=? AND revision=?',
      row.memory_id, row.revision - 1);
    const prevState = versionState(db, row.memory_id, row.revision - 1);
    if (prevRev === undefined || prevState === undefined) continue;
    const prevClaim = parseFactClaimNote(prevState.note);
    if (prevClaim.state !== 'declared') continue;
    if (encodeFactClaim(prevClaim.claim) !== encodeFactClaim(parsed.claim)) continue;
    const changedFields: string[] = [];
    if (prevRev.text !== row.text) changedFields.push('text');
    if ((prevState.factFromMs ?? null) !== (row.fact_from_ms ?? null)) changedFields.push('validFromMs');
    if ((prevState.factToMs ?? null) !== (row.fact_to_ms ?? null)) changedFields.push('validToMs');
    if (changedFields.length === 0) continue;
    items.push({
      memoryId: row.memory_id, revision: row.revision, previousRevision: row.revision - 1,
      reason: 'suspect_carried_claim', aspectKey: parsed.claim.aspectKey,
      objectKey: parsed.claim.objectKey, changedFields,
    });
  }
  return {
    items, scanned: page.length, truncated,
    nextOffset: truncated ? offset + page.length : null,
  };
}

/* ------------------------------ 候选发现（有界） ------------------------------ */

export type FactDiscovery = {
  rows: FactRowLike[];
  /** 任一通道被页限截断：未找到 ≠ 已证明无相关事实。 */
  truncated: boolean;
  channels: string[];
};

const DISCOVERY_PAGE = 50;

function likeEscape(s: string): string {
  return s.replace(/[%_\\]/g, '\\$&');
}

/**
 * 候选的抽象语义线索文本：正文之外，subjectKey/keywords/claim 键是前台
 * Agent 提供的主题/属性槽语义（如「工作方式/协作偏好」、
 * aspectKey=work_style_preference），发现层必须用它查找同槽旧事实，
 * 不能只按新值词检索——旧事实常只含旧值词、与新正文零词面交集。
 * 线索只发现候选，不证明关系/真值，裁决仍在 decideFactRelation。
 */
export function candidateHintTexts(candidate: FactCandidateInput): string[] {
  const claim = candidate.claim;
  return [
    candidate.text,
    candidate.subjectKey,
    ...(candidate.keywords ?? []),
    ...(claim !== undefined
      ? [claim.aspectKey, claim.entityKey ?? '', claim.objectKey,
        typeof claim.qualifierKey === 'string' ? claim.qualifierKey : '']
      : []),
  ].filter((t) => t.length > 0);
}

/**
 * 有界候选发现：claim 槽位 / related 直达 / FTS（正文+主题线索+概念扩展
 * +实体别名）/ 证据事件 FTS / subjectKey 分段，各 LIMIT 页+1 探测截断。
 * 不以随意前 N 项代表全库判断：截断经 truncated 显式表达，由裁决层
 * 决定是否判断不充分。同键行由调用方同键路径处理（related 目标除外）。
 * 与普通检索（retrieve.memorySearch）共用 semantic/tokenize 基础设施，
 * embedding 关闭时同样有效；可选 embedding 路径不依赖本函数。
 */
export function discoverFactCandidates(
  db: DbAdapter,
  candidate: FactCandidateInput,
  opts: { pageSize?: number; include?: (row: FactRowLike) => boolean } = {},
): FactDiscovery {
  const page = opts.pageSize ?? DISCOVERY_PAGE;
  const byId = new Map<string, FactRowLike>();
  const channels: string[] = [];
  let truncated = false;
  const add = (rows: FactRowLike[], channel: string): void => {
    channels.push(channel);
    if (rows.length > page) truncated = true;
    for (const row of rows.slice(0, page)) {
      if (row.subject_key === candidate.subjectKey
        && candidate.claim?.relatedMemoryId !== row.id) continue;
      if (opts.include !== undefined && !opts.include(row)) continue;
      byId.set(row.id, row);
    }
  };

  if (candidate.claim?.relatedMemoryId !== undefined) {
    const row = db.get<FactRowLike>('SELECT * FROM memories WHERE id=?', candidate.claim.relatedMemoryId);
    if (row !== undefined) add([row], 'related');
  }
  if (candidate.claim !== undefined) {
    // 槽位通道：同作用域、当前版本声明 aspectKey 相同。entityKey 相同者
    // 在裁决层优先；此处只按槽位召回，避免别名 entityKey 漏检。
    const pattern = `%${CLAIM_NOTE_MARKER}%"aspectKey":"${likeEscape(candidate.claim.aspectKey)}"%`;
    try {
      add(db.all<FactRowLike>(
        `SELECT m.* FROM memories m
          JOIN memory_version_states s ON s.memory_id=m.id AND s.revision=m.revision
          WHERE m.scope=? AND m.scope_id=? AND m.status IN ('active','review')
            AND s.note LIKE ? ESCAPE '\\'
          ORDER BY m.updated_ms DESC, m.id ASC LIMIT ?`,
        candidate.scope, candidate.scopeId, pattern, page + 1,
      ), 'claim_slot');
    } catch { /* 旧库无版本状态表：降级其余通道 */ }
  }
  const hintTexts = candidateHintTexts(candidate);
  const fragmentByToken = new Map<string, { token: string; kind: 'word' | 'gram' | 'char' | 'tech' }>();
  const addFragments = (list: { token: string; kind: 'word' | 'gram' | 'char' | 'tech' }[]): void => {
    for (const f of list) if (!fragmentByToken.has(f.token)) fragmentByToken.set(f.token, f);
  };
  addFragments(recallFragments(candidate.text, 12));
  // 主题/属性线索片段：subjectKey 分段与 keywords/claim 键按词切分，
  // 使「工作方式」能命中旧正文的「工作」、work_style 能命中英文旧事实。
  for (const hint of hintTexts.slice(1)) {
    for (const seg of hint.split(/[_\-./\s]+/).filter((s) => s.length >= 2).slice(0, 6)) {
      addFragments(recallFragments(seg, 6));
    }
  }
  // 概念扩展覆盖全部线索文本且上限足够：属性槽概念优先（semantic 内排序），
  // 偏好→倾向、work→工作等同义/跨语言表达在此进入 FTS 表达式。
  for (const term of expandConceptTerms(hintTexts.join(' '), 40)) {
    addFragments(recallFragments(term, 2));
  }
  try {
    const expansion = expansionTermsForText(db, hintTexts.join(' '),
      candidate.scope === 'project' || candidate.scope === 'conversation'
        ? { scope: candidate.scope, scopeId: candidate.scopeId }
        : { scope: 'global', scopeId: '*' }, { limit: 16 });
    for (const term of expansion.terms) {
      addFragments(recallFragments(term, 2));
    }
  } catch { /* 实体表不可用时降级纯文本召回 */ }
  const fragments = [...fragmentByToken.values()];
  const expression = buildRecallExpression(fragments);
  if (expression.length > 0) {
    add(db.all<FactRowLike>(
      `SELECT m.* FROM memory_fts JOIN memories m ON m.id=memory_fts.memory_id
        WHERE memory_fts MATCH ? AND m.status IN ('active','review') AND m.scope=? AND m.scope_id=?
        ORDER BY rank LIMIT ?`,
      expression, candidate.scope, candidate.scopeId, page + 1,
    ), 'fts');
  }
  // 证据通道：旧数据无声明时，其当前版本证据事件常含新值/领域词
  // （如 seed 证据含合作/协作而结论正文只有旧值）。经 event_fts 有界
  // 定位证据，再映射回当前版本事实；证据只发现候选，不证明关系。
  const evidencePhrases = fragments
    .filter((f) => f.token.length >= 2)
    .slice(0, 24)
    .map((f) => (/^[\u3400-\u9fff]+$/.test(f.token)
      ? `"${[...f.token].join(' ')}"`
      : `"${f.token.replace(/"/g, '""')}"`));
  if (evidencePhrases.length > 0) {
    try {
      add(db.all<FactRowLike>(
        `SELECT m.* FROM event_fts
          JOIN events e ON e.id=event_fts.rowid AND e.is_current=1
          JOIN memory_sources ms ON ms.event_id=e.id
          JOIN memories m ON m.id=ms.memory_id AND m.revision=ms.revision
          WHERE event_fts MATCH ? AND m.status IN ('active','review')
            AND m.scope=? AND m.scope_id=?
          GROUP BY m.id ORDER BY MAX(e.occurred_ms) DESC, m.id ASC LIMIT ?`,
        evidencePhrases.join(' OR '), candidate.scope, candidate.scopeId, page + 1,
      ), 'evidence_fts');
    } catch { /* 旧库无证据索引：降级其余通道 */ }
  }
  const segments = candidate.subjectKey.split(/[_\-.]/).filter((s) => s.length >= 3);
  for (const seg of segments.slice(0, 4)) {
    add(db.all<FactRowLike>(
      `SELECT * FROM memories WHERE scope=? AND scope_id=? AND status IN ('active','review')
        AND subject_key LIKE ? ESCAPE '\\' ORDER BY updated_ms DESC, id ASC LIMIT ?`,
      candidate.scope, candidate.scopeId, `%${likeEscape(seg)}%`, page + 1,
    ), 'subject_segment');
  }
  return { rows: [...byId.values()], truncated, channels };
}

/* ------------------------------ 单对裁决 ------------------------------ */

const CURRENT_MARK = /(现在|当前|目前|现居|currently|now)/i;
const TEMPORARY_MARK = /(临时|这周|本周|出差时|旅行时|temporarily|this week)/i;
const LONG_TERM_MARK = /(长期|定居|永久|permanent)/i;
const UNCERTAIN_MARK = /(可能|也许|或许|不确定|未定|计划|打算|maybe|might|planning)/i;

function normalizeTextLoose(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s，。；;、,.!?！？「」『』""'']/g, '');
}

export function assessCandidateAgainst(
  db: DbAdapter, existing: FactRowLike, candidate: FactCandidateInput,
  existingClaim?: FactClaim,
): FactPairAssessment {
  const claim = candidate.claim;
  return assessFactPairWithEntities(db,
    {
      text: existing.text, subjectKey: existing.subject_key,
      scope: existing.scope, scopeId: existing.scope_id,
      validFromMs: existing.valid_from_ms, validToMs: existing.valid_to_ms,
      ...(existingClaim !== undefined ? {
        attributeKey: existingClaim.aspectKey, valueKey: existingClaim.objectKey,
        temporalStatus: existingClaim.temporal,
        polarity: existingClaim.stance === 'negate' ? 'negative' : existingClaim.stance === 'affirm' ? 'positive' : undefined,
      } : {}),
    },
    {
      text: candidate.text, subjectKey: candidate.subjectKey,
      scope: candidate.scope, scopeId: candidate.scopeId,
      validFromMs: candidate.validFromMs ?? null, validToMs: candidate.validToMs ?? null,
      correction: candidate.correctionEvidence === true,
      sourceRole: candidate.correctionEvidence === true ? 'correction' : 'direct',
      status: candidate.tentative === true ? 'tentative' : 'confirmed',
      ...(claim !== undefined ? {
        attributeKey: claim.aspectKey, valueKey: claim.objectKey,
        temporalStatus: claim.temporal,
        polarity: claim.stance === 'negate' ? 'negative' : claim.stance === 'affirm' ? 'positive' : undefined,
      } : {}),
    });
}


/* ---------------- HF2-01 统一裁决信号（强弱分层） ----------------
 * 一套优先级：范围/实体/目标版本/时间/资格（decideFactRelation 前段）
 * → 已证独立解释（不同实体/异限定/多实体/临时）→ 强同槽证据
 * （assessment conflict、同义换值、槽位信号、双侧声明同槽）→
 * 可信不同属性（维度语义确实不同）→ 弱线索（键后缀、编号、标识符、
 * 叠加标记、单侧 coexist 意向）只作候选辅助，不覆盖强证据。
 * 维度词表是通用属性语义（同维度别名=同槽、异维度=不同属性），
 * 不是针对具体题目的例外名单：居住城市/地点同属 place、
 * 生活费金额/标准同属 amount、阅读形式/时间分属 form/time。
 */
const ATTRIBUTE_DIMENSIONS: [string, string[]][] = [
  ['time', ['时段', '时刻', '钟点', '时间', '时点', 'time', 'timing']],
  ['form', ['形式', '方式', '媒介', '渠道', '载体', '模式', 'form', 'medium', 'channel', 'mode']],
  ['place', ['地点', '城市', '位置', '地址', '场所', '区域', 'place', 'city', 'location', 'address']],
  ['amount', ['金额', '数额', '额度', '费用', '标准', '价格', '价钱', '成本', '预算', 'amount', 'standard', 'price', 'cost', 'budget']],
  ['model', ['型号', '机型', '版本', 'model', 'version']],
  ['color', ['颜色', '配色', 'color', 'colour']],
  ['capacity', ['容量', '存储', '内存', 'capacity', 'storage', 'memory']],
  ['language', ['语言', '语种', 'language']],
  ['frequency', ['频率', '次数', 'frequency']],
  ['style', ['风格', 'style']],
  ['tool', ['工具', '软件', '应用', '平台', 'tool', 'software', 'platform']],
  ['quantity', ['数量', '个数', '人数', 'quantity', 'count']],
  ['brand', ['品牌', '厂商', 'brand']],
  ['size', ['尺寸', '规格', '大小', 'size']],
  ['duration', ['时长', 'duration']],
  ['taste', ['口味', '味道', 'taste', 'flavor']],
  ['measure', ['数值', '重量', '量值', 'value', 'weight']],
  ['counterpart', ['伙伴', '对象', '协作方', 'partner', 'counterpart']],
];

function dimensionOfSegment(segment: string): string | null {
  const seg = segment.toLowerCase();
  let best: { dim: string; len: number } | null = null;
  for (const [dim, terms] of ATTRIBUTE_DIMENSIONS) {
    for (const term of terms) {
      if (seg.includes(term) && (best === null || term.length > best.len)) {
        best = { dim, len: term.length };
      }
    }
  }
  return best?.dim ?? null;
}

export type KeyDimensionRelation =
  | { relation: 'same_dimension'; dimension: string }
  | { relation: 'different_dimension'; dimensions: [string, string] }
  | null;

/** 主题键/aspectKey 抽象：共享领域上下文下，差异段的维度语义关系。 */
export function keyDimensionRelation(keyA: string, keyB: string): KeyDimensionRelation {
  const a = keyA.toLowerCase(); const b = keyB.toLowerCase();
  if (a === b) return null;
  let prefix = 0;
  while (prefix < Math.min(a.length, b.length) && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < Math.min(a.length, b.length) - prefix
    && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  if (prefix < 2 && suffix < 2) return null;
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  if (midA.length === 0 || midB.length === 0) return null;
  const dimA = dimensionOfSegment(midA);
  const dimB = dimensionOfSegment(midB);
  if (dimA === null || dimB === null) return null;
  return dimA === dimB
    ? { relation: 'same_dimension', dimension: dimA }
    : { relation: 'different_dimension', dimensions: [dimA, dimB] };
}

/** 正文中的限定短语（在X时/X时/对于X）：限定同/异的文本证据。 */
export function qualifierPhrases(text: string): string[] {
  const out: string[] = [];
  const push = (raw: string): void => {
    const phrase = raw.replace(/^(用户|本人|我|现在|当前|目前|在)+/, '').trim();
    if (phrase.length >= 2 && phrase.length <= 10 && !out.includes(phrase)) out.push(phrase);
  };
  for (const m of text.matchAll(/(?:在)?([\u3400-\u9fff]{2,8}?)(?:时|的时候)(?=[，。；;、]|偏好|倾向|喜欢|希望|独自|单独|合作|协作|更|也|则|但)/g)) {
    push(m[1] as string);
  }
  for (const m of text.matchAll(/(?:对于|针对)([\u3400-\u9fff]{2,10}?)(?=[，。；;、]|偏好|倾向|喜欢|希望)/g)) {
    push(m[1] as string);
  }
  for (const m of text.matchAll(/在([\u3400-\u9fff]{2,12}?)(?:中|下|里)(?=[，。；;、]|偏好|倾向|喜欢|希望|更)/g)) {
    push(m[1] as string);
  }
  return out;
}

export type QualifierRelation = 'same' | 'different' | 'unknown';

/**
 * Hotfix3 限定关系：字面不同不证明异限定。短语相同/包含=同限定；
 * 异限定只在双方短语词面与概念均不交叠（不同活动，如工作/开会），
 * 或候选正文以对比构造同时给出两个互不交叠限定时成立。共享中心词
 * 的修饰变体（深度工作/专注工作）、同义概念（阅读/看书）与虚词
 * 变体一律 unknown，留待前台声明/待确认，不作强并存依据。
 */
function qualifierPhrasesDisjoint(x: string, y: string): boolean {
  if (x === y || x.includes(y) || y.includes(x)) return false;
  const chars = new Set([...x]);
  if ([...y].some((c) => chars.has(c))) return false;
  const cx = conceptsOf(x); const cy = conceptsOf(y);
  if ([...cx].some((c) => cy.has(c))) return false;
  return true;
}
export function qualifierRelation(existingText: string, candidateText: string): QualifierRelation {
  const a = qualifierPhrases(existingText);
  const b = qualifierPhrases(candidateText);
  const overlap = a.some((x) => b.some((y) => x === y || x.includes(y) || y.includes(x)));
  if (b.length >= 2 && /(但|而|则|but|while)/i.test(candidateText)
    && b.some((x, i) => b.some((y, j) => j > i && qualifierPhrasesDisjoint(x, y)))) {
    return 'different';
  }
  if (overlap) return 'same';
  if (a.length > 0 && b.length > 0
    && a.every((x) => b.every((y) => qualifierPhrasesDisjoint(x, y)))) {
    return 'different';
  }
  return 'unknown';
}

/**
 * Hotfix3 多实体证据：多实体字样必须支配新值本身（另一部是Y/备用机
 * 是Y/序数条目不同），且候选不得同时断言同一主要槽位的新值——
 * 「主要使用Y，备用为其他」中备用字样与目标无关，不证明并存；
 * 主要槽位仍为旧值、另述备用实体时才成立。单纯出现备用/同时等
 * 字样只是弱线索（见 weakHints），不作强并存依据。
 */
function multiplicityEvidence(existingText: string, candidateText: string): boolean {
  const ordinal = (t: string): string | null =>
    /(第[一二三四五六七八九十\d]+[部台个只辆件套])/.exec(t)?.[1] ?? null;
  const oa = ordinal(existingText); const ob = ordinal(candidateText);
  if (oa !== null && ob !== null && oa !== ob) return true;
  const governs = /(另一[部台个只辆件套]|还有一[部台个只辆件套]|第二[部台个只辆件套]|备用[^，。；]{0,8}?)(是|为)/.test(candidateText)
    || /\b(another|additional|spare|backup)\b[^.]{0,40}\b(is|was)\b/i.test(candidateText);
  if (!governs) return false;
  // 去掉多实体从句后若仍断言主要/主力槽位，须其值与旧事实一致；
  // 主要槽位已换新值时，多实体字样不能解释该冲突。
  const rest = candidateText
    .replace(/[^，。；]*(另一[部台个只辆件套]|还有一[部台个只辆件套]|第二[部台个只辆件套]|备用)[^，。；]*/g, '');
  if (!/(主要|主力|primary|main)/i.test(rest)) return true;
  const ids = (t: string) => new Set(
    (normalizeTextLoose(t).match(/[a-z]+[0-9]+[a-z0-9]*|[0-9]+[a-z]+[a-z0-9]*/g) ?? []));
  const existingIds = ids(existingText);
  return [...ids(rest)].some((t) => existingIds.has(t));
}

/** 标识符作实体 ID：双方正文均为「实体+标识符+的…」且标识符不同。 */
function entityIdentifierEvidence(existingText: string, candidateText: string): boolean {
  const idOf = (t: string): string | null =>
    /([a-z]+[0-9]+[a-z0-9]*)\s*的/i.exec(t.normalize('NFKC').toLowerCase())?.[1] ?? null;
  const a = idOf(existingText); const b = idOf(candidateText);
  return a !== null && b !== null && a !== b;
}

/**
 * Hotfix3 编号作实体索引：只有显式索引标记「实体名+编号+号」且编号
 * 不同才证明不同条目（货架1号/货架2号）。裸数字（生活费1800人民币、
 * 体重70公斤）是属性值不是实体编号，数字+单位/数值结构不得触发
 * 强并存；无索引标记的不同编号实体由前台 entityKey/related 声明
 * 经核验并存，Core 不猜。
 */
function indexedEntityEvidence(
  existingText: string, candidateText: string,
  existingKey?: string, candidateKey?: string,
): boolean {
  const indexed = (t: string): Map<string, string> => {
    const out = new Map<string, string>();
    for (const m of t.matchAll(/([\u3400-\u9fff]{1,8}?)(\d+)号/g)) out.set(m[1] as string, m[2] as string);
    return out;
  };
  const a = indexed(existingText); const b = indexed(candidateText);
  for (const [noun, num] of a) {
    const other = b.get(noun);
    if (other !== undefined && other !== num) return true;
  }
  // 终端编号标签条目：正文仅终端编号不同（无单位/属性跟随）且主题键
  // 亦仅编号不同，前台已以键声明不同条目；带单位的数值（1800人民币）
  // 与键语义不同的同槽换值不适用。
  const label = (t: string) => /^(.{2,}?)(\d+)[。．.]?$/.exec(t.trim());
  const la = label(existingText); const lb = label(candidateText);
  if (la !== null && lb !== null && la[1] === lb[1] && la[2] !== lb[2]
    && existingKey !== undefined && candidateKey !== undefined
    && existingKey !== candidateKey
    && existingKey.replace(/\d+/g, '#') === candidateKey.replace(/\d+/g, '#')) {
    return true;
  }
  return false;
}

const ADDITIVE_PREFERENCE = /(也|还|另外|同时)(喜欢|偏好|偏爱|爱喝|爱吃)/;

/**
 * 单对事实关系裁决。sameSubjectKey=true 时按同键语义收紧（同键异文默认
 * 待确认，声明证明并存/同事实/变化/纠正时除外）。
 */
export function decideFactRelation(
  db: DbAdapter,
  existing: FactRowLike,
  candidate: FactCandidateInput,
  ctx: { nowMs: number; sameSubjectKey?: boolean; synonymousFloor?: number; synonymousAlwaysPending?: boolean },
): FactRelationDecision {
  const now = ctx.nowMs;
  const claim = candidate.claim;
  const parsedExisting = factClaimOf(db, existing.id, existing.revision);
  const eClaim = parsedExisting.state === 'declared' ? parsedExisting.claim : undefined;
  const assessment = assessCandidateAgainst(db, existing, candidate, eClaim);
  // HF2-01 强弱汇集：claim 属性键会使 merge 提前判 independent_attribute，
  // 掩盖正文同槽冲突；另算无声明文本评估作强证据核查，不盲判声明。
  const textAssessment = (claim !== undefined || eClaim !== undefined)
    ? assessFactPairWithEntities(db,
      { text: existing.text, subjectKey: existing.subject_key, scope: existing.scope, scopeId: existing.scope_id, validFromMs: existing.valid_from_ms, validToMs: existing.valid_to_ms },
      { text: candidate.text, subjectKey: candidate.subjectKey, scope: candidate.scope, scopeId: candidate.scopeId, validFromMs: candidate.validFromMs ?? null, validToMs: candidate.validToMs ?? null })
    : assessment;
  const strongTextRelation = (textAssessment.relation === 'conflict' && textAssessment.similarity >= 0.5)
    || (textAssessment.relation === 'synonymous' && textAssessment.similarity >= 0.6
      && textAssessment.blockers.includes('value-token-mismatch'));
  const qualRel = qualifierRelation(existing.text, candidate.text);
  const provenIndependentExplanation = qualRel === 'different'
    || multiplicityEvidence(existing.text, candidate.text)
    || entityIdentifierEvidence(existing.text, candidate.text)
    || indexedEntityEvidence(existing.text, candidate.text, existing.subject_key, candidate.subjectKey);
  const blockers = [...assessment.blockers];
  if (parsedExisting.state === 'malformed') blockers.push('fact-claim-malformed');
  const mk = (
    kind: FactRelationKind, code: string, nextStep: FactRelationNextStep,
    provenance: FactRelationDecision['provenance'], reasons: string[],
    sufficient = true,
  ): FactRelationDecision => ({
    kind, code, nextStep, retryable: false, sufficient, provenance,
    reasons, blockers, assessment,
    relatedMemoryId: existing.id, relatedRevision: existing.revision,
  });

  const relatedTarget = claim?.relatedMemoryId === existing.id;
  const slotMatched = claim !== undefined && eClaim !== undefined
    && claim.aspectKey === eClaim.aspectKey;
  const intent = relatedTarget || slotMatched ? claim?.relation : undefined;
  const existingCurrent = existing.status === 'active' && factValidAt(existing, now);
  const candEnded = candidate.validToMs != null && candidate.validToMs <= now;
  const candFuture = candidate.validFromMs != null && candidate.validFromMs > now;
  const candBounded = candidate.validFromMs != null && candidate.validToMs != null
    && candidate.validToMs > now;

  // 目标版本绑定：引用过期 revision 不按旧版本裁决，要求重读。
  if (relatedTarget && claim?.relatedRevision !== undefined
    && claim.relatedRevision !== existing.revision) {
    return mk('conflict_pending', 'fact_claim_target_stale', 'reread', 'target',
      ['related-revision-mismatch'], false);
  }
  if (relatedTarget && (existing.scope !== candidate.scope || existing.scope_id !== candidate.scopeId)) {
    return mk('conflict_pending', 'fact_claim_target_scope_mismatch', 'reread', 'target',
      ['related-scope-mismatch'], false);
  }

  // 时间状态优先：历史/临时/计划/不确定不作当前长期事实，也不覆盖现行事实。
  if (claim?.temporal === 'historical' || candEnded) {
    return mk('historical_or_temporary', 'historical_fact_recorded', 'none',
      claim !== undefined ? 'claim' : 'lexical', ['candidate-historical']);
  }
  if (claim?.temporal === 'planned' || claim?.temporal === 'uncertain'
    || claim?.stance === 'uncertain') {
    const related = relatedTarget || slotMatched || assessment.similarity >= 0.45
      || ctx.sameSubjectKey === true;
    return related
      ? mk('conflict_pending', 'fact_claim_uncertain_pending', 'user_decision', 'claim',
        ['candidate-planned-or-uncertain'])
      : mk('historical_or_temporary', 'planned_fact_not_current', 'user_decision', 'claim',
        ['candidate-planned-or-uncertain-unrelated']);
  }
  if (claim?.temporal === 'temporary' || candBounded
    || (TEMPORARY_MARK.test(candidate.text) && !LONG_TERM_MARK.test(candidate.text)
      && claim === undefined)) {
    return mk('coexist', 'temporary_fact_coexists', 'none',
      claim !== undefined ? 'claim' : 'lexical', ['candidate-temporary']);
  }
  if (candFuture) {
    return mk('historical_or_temporary', 'future_fact_not_current', 'none', 'lexical',
      ['candidate-not-yet-effective']);
  }
  if (!existingCurrent && !relatedTarget) {
    // 既有事实非当前（历史/未生效/review）：不阻断新当前事实。
    return mk('unknown', 'existing_not_current', 'none', 'lexical', ['existing-not-current']);
  }

  // 实体身份：注册表结论强于 entityKey 线索；冲突时不强制合并。
  const entityDifferent = blockers.includes('entity-different');
  const entityAmbiguous = blockers.includes('entity-ambiguous');
  const claimEntitySame = claim?.entityKey !== undefined && eClaim?.entityKey !== undefined
    && claim.entityKey === eClaim.entityKey;
  const claimEntityDifferent = claim?.entityKey !== undefined && eClaim?.entityKey !== undefined
    && claim.entityKey !== eClaim.entityKey;
  if (entityDifferent) {
    if (claimEntitySame || relatedTarget) {
      return mk('conflict_pending', 'fact_claim_entity_mismatch', 'reread', 'claim',
        ['registry-entity-different-vs-claim'], false);
    }
    return mk('coexist', 'different_entity', 'none', 'lexical', ['entity-different']);
  }
  if (claimEntityDifferent && assessment.entity?.relation !== 'same') {
    return mk('coexist', 'different_subject', 'none', 'claim', ['claim-entity-differs']);
  }
  if (claimEntityDifferent && assessment.entity?.relation === 'same') {
    return mk('conflict_pending', 'fact_claim_entity_mismatch', 'reread', 'claim',
      ['claim-entity-differs-vs-registry-same'], false);
  }

  // 双侧声明：同槽比较是确定性裁决；但声明是线索不是真值——aspect
  // 误拆同槽（同维度别名/正文强冲突）时弱声明不覆盖强关系证据。
  if (claim !== undefined && eClaim !== undefined) {
    if (claim.aspectKey !== eClaim.aspectKey) {
      const aspectDim = keyDimensionRelation(eClaim.aspectKey, claim.aspectKey);
      const keyDim = keyDimensionRelation(existing.subject_key, candidate.subjectKey);
      const sameDimensionAlias = aspectDim?.relation === 'same_dimension'
        || keyDim?.relation === 'same_dimension';
      const credibleDimensionDiff = aspectDim?.relation === 'different_dimension'
        || keyDim?.relation === 'different_dimension';
      // 可信异维度可解释同义包含（阅读形式/时间），但不覆盖正文强冲突。
      const strongOverride = sameDimensionAlias
        || (textAssessment.relation === 'conflict' && textAssessment.similarity >= 0.5)
        || (strongTextRelation && !credibleDimensionDiff);
      if (strongOverride && !provenIndependentExplanation) {
        return mk('conflict_pending', 'fact_claim_aspect_unproven',
          'correct_or_supersede_target', 'claim',
          ['claim-aspect-differs-overridden-by-strong-relation',
            ...(sameDimensionAlias ? ['same-dimension-alias'] : []),
            `text-assessment:${textAssessment.relation}`], false);
      }
      return mk('coexist', 'independent_attribute', 'none', 'claim', ['claim-aspect-differs']);
    }
    const qualifierKnown = claim.qualifierKey !== undefined && eClaim.qualifierKey !== undefined;
    if (qualifierKnown && claim.qualifierKey !== eClaim.qualifierKey) {
      if (qualRel === 'same' && strongTextRelation) {
        return mk('conflict_pending', 'fact_claim_qualifier_unproven', 'user_decision', 'claim',
          ['claim-qualifier-differs-but-text-same-qualifier'], false);
      }
      return mk('coexist', 'qualified_coexist', 'none', 'claim', ['claim-qualifier-differs']);
    }
    const sameValue = claim.objectKey === eClaim.objectKey && claim.stance === eClaim.stance;
    if (sameValue) {
      return mk('same_fact', 'already_active_same_fact', 'use_existing', 'claim',
        ['claim-same-slot-same-value']);
    }
    if (!qualifierKnown && intent !== 'change' && intent !== 'correction'
      && candidate.correctionEvidence !== true) {
      // 限定一侧未知：限定非空/coexist 意向本身不证明限定不同；
      // 只有正文限定证据确证异限定（或多实体）才并存。
      if (intent === 'coexist' && provenIndependentExplanation) {
        return mk('coexist', 'qualified_coexist', 'none', 'claim',
          ['qualifier-difference-proven-by-text']);
      }
      return mk('conflict_pending', 'fact_claim_qualifier_unknown', 'user_decision', 'claim',
        ['claim-qualifier-unknown'], false);
    }
    // 同槽异值/反极性：意向、纠正证据或区间后继证明变化/纠正，否则待确认。
    if (intent === 'correction' || candidate.correctionEvidence === true) {
      return mk('correction', 'redirected_to_correct', 'none', 'claim',
        ['claim-same-slot-correction']);
    }
    if (intent === 'change') {
      return mk('change', 'redirected_to_supersede', 'none', 'claim',
        ['claim-same-slot-change']);
    }
    if (candidate.validFromMs != null && existing.valid_from_ms !== null
      && candidate.validFromMs > existing.valid_from_ms) {
      return mk('change', 'redirected_to_supersede', 'none', 'claim',
        ['claim-same-slot-interval-successor']);
    }
    return mk('conflict_pending', 'conflicting_active_fact', 'correct_or_supersede_target',
      'claim', ['claim-same-slot-different-value']);
  }

  // 单侧声明 + 目标引用：Agent 已定位既有事实，意向经目标/版本校验后生效。
  if (claim !== undefined && relatedTarget) {
    if (entityAmbiguous) {
      return mk('conflict_pending', 'fact_claim_entity_ambiguous', 'reread', 'target',
        ['entity-ambiguous'], false);
    }
    if (intent === 'correction' || candidate.correctionEvidence === true) {
      return mk('correction', 'redirected_to_correct', 'none', 'target', ['target-correction']);
    }
    if (intent === 'change') {
      return mk('change', 'redirected_to_supersede', 'none', 'target', ['target-change']);
    }
    if (intent === 'same_fact') {
      return mk('same_fact', 'already_active_same_fact', 'use_existing', 'target',
        ['target-same-fact']);
    }
    if (intent === 'coexist') {
      // Hotfix3 前台语义闭环：Agent 已定位精确旧事实/revision 并给出
      // 具体 qualifierKey 依据声明异限定并存，Core 核验目标/版本/
      // scope 后执行；但正文同限定是硬约束，声明不能覆盖。无具体
      // 限定依据、仅 coexist 标签者仍待核对（临时/有界区间已在前段
      // 按时间状态并存）。
      if (qualRel === 'same' && strongTextRelation) {
        return mk('conflict_pending', 'fact_claim_coexist_unproven', 'user_decision', 'target',
          ['coexist-declared-but-text-same-qualifier'], false);
      }
      if (provenIndependentExplanation) {
        return mk('coexist', 'qualified_coexist', 'none', 'target',
          ['target-qualifier-difference-proven']);
      }
      if (typeof claim.qualifierKey === 'string' && claim.qualifierKey.length > 0) {
        return mk('coexist', 'qualified_coexist', 'none', 'target',
          ['target-coexist-declared-with-qualifier']);
      }
      return mk('conflict_pending', 'fact_claim_coexist_unproven', 'user_decision', 'target',
        ['coexist-intent-without-proven-qualifier-difference'], false);
    }
    return mk('conflict_pending', 'fact_claim_relation_unspecified',
      'correct_or_supersede_target', 'target', ['related-without-relation-intent'], false);
  }

  // 无声明（或单侧声明无目标）：词面回退，统一原 gateKindOf/pendingWorthy 口径。
  return lexicalDecision(db, existing, candidate, assessment, blockers, ctx.sameSubjectKey === true, mk, ctx.synonymousFloor ?? 0.6, ctx.synonymousAlwaysPending === true);
}

type MkFn = (
  kind: FactRelationKind, code: string, nextStep: FactRelationNextStep,
  provenance: FactRelationDecision['provenance'], reasons: string[],
  sufficient?: boolean,
) => FactRelationDecision;

function lexicalDecision(
  db: DbAdapter,
  existing: FactRowLike,
  candidate: FactCandidateInput,
  assessment: FactPairAssessment,
  blockers: string[],
  sameSubjectKey: boolean,
  mk: MkFn,
  synonymousFloor: number,
  synonymousAlwaysPending: boolean,
): FactRelationDecision {
  const text = candidate.text;
  const sim = assessment.similarity;
  const identical = normalizeTextLoose(existing.text) === normalizeTextLoose(text);
  if (identical && !blockers.includes('entity-ambiguous')
    && !blockers.includes('disjoint-fact-interval')) {
    return sameSubjectKey
      ? mk('same_fact', 'already_active_same_fact', 'use_existing', 'lexical', ['identical-text'])
      : mk('same_fact', 'same_fact_different_subject', 'use_existing', 'lexical', ['identical-text']);
  }
  if (sameSubjectKey) {
    // 同键异文：纠正/变化由调用方按证据时序与权限接续，其余待确认不并列。
    if (assessment.relation === 'correction') {
      return mk('correction', 'redirected_to_correct', 'none', 'lexical', ['same-key-correction']);
    }
    if (assessment.relation === 'fact_change') {
      return mk('change', 'redirected_to_supersede', 'none', 'lexical', ['same-key-fact-change']);
    }
    if (assessment.relation === 'conflict') {
      return mk('conflict_pending', 'conflicting_active_fact', 'correct_or_supersede_target',
        'lexical', ['same-key-conflict']);
    }
    return mk('conflict_pending', 'same_subject_conflict', 'correct_or_supersede_target',
      'lexical', [`same-key-${assessment.relation}`]);
  }

  /* HF2-01 统一信号汇集：先算全部强弱信号，再按一套优先级裁决，
   * 不再让编号/标识符/维度后缀/叠加标记等弱线索提前早返覆盖强证据。 */
  const keyDim = keyDimensionRelation(existing.subject_key, candidate.subjectKey);
  const dimensionSame = keyDim?.relation === 'same_dimension';
  const dimensionDiff = keyDim?.relation === 'different_dimension';
  const qualRel = qualifierRelation(existing.text, text);
  const multiplicity = multiplicityEvidence(existing.text, text)
    || indexedEntityEvidence(existing.text, text, existing.subject_key, candidate.subjectKey);
  const entityId = entityIdentifierEvidence(existing.text, text);
  const additive = ADDITIVE_PREFERENCE.test(text) && !/(不再|不喜欢|改|换)/.test(text);
  const numberedKey = existing.subject_key.replace(/\d+/g, '#')
    === candidate.subjectKey.replace(/\d+/g, '#')
    && existing.subject_key !== candidate.subjectKey;
  const idTokens = (t: string) => new Set(
    (normalizeTextLoose(t).match(/[a-z]+[0-9]+[a-z0-9]*|[0-9]+[a-z]+[a-z0-9]*/g) ?? []));
  const idsA = idTokens(existing.text); const idsB = idTokens(text);
  const identifierDiffers = [...idsA].some((t) => !idsB.has(t))
    || [...idsB].some((t) => !idsA.has(t));
  const slot = semanticSlotSignal(db, existing, candidate, assessment);
  const strongConflict = assessment.relation === 'conflict' && sim >= 0.5;
  const synonymousHighSame = assessment.relation === 'synonymous' && sim >= 0.85
    && !blockers.includes('value-token-mismatch');
  const synonymousRelated = assessment.relation === 'synonymous' && !synonymousHighSame
    && (synonymousAlwaysPending
      || (sim >= synonymousFloor
        && (blockers.includes('value-token-mismatch') || CURRENT_MARK.test(text))));
  const weakHints = [
    ...(numberedKey ? ['weak-hint:numbered-subject-key'] : []),
    ...(identifierDiffers ? ['weak-hint:identifier-token-differs'] : []),
    ...(additive ? ['weak-hint:additive-preference'] : []),
    ...(keyDim !== null ? [`weak-hint:key-dimension:${keyDim.relation}`] : []),
    ...(!multiplicity && /(备用|另一[部台个只辆件套]|同时使用)/.test(text)
      ? ['weak-hint:multiplicity-word-not-governing'] : []),
    ...(qualRel === 'unknown'
      && qualifierPhrases(existing.text).length > 0 && qualifierPhrases(text).length > 0
      ? ['weak-hint:qualifier-phrases-differ-unproven'] : []),
  ];

  if (UNCERTAIN_MARK.test(text) && sim >= 0.45
    && ['conflict', 'synonymous', 'fact_change', 'correction', 'topic_similar']
      .includes(assessment.relation)) {
    return mk('conflict_pending', 'pending_confirmation', 'user_decision', 'lexical',
      ['uncertain-related', ...weakHints]);
  }
  if (assessment.relation === 'correction' && sim >= 0.5) {
    return mk('correction', 'redirected_to_correct', 'none', 'lexical', ['lexical-correction']);
  }
  if (assessment.relation === 'fact_change' && sim >= 0.5) {
    return mk('change', 'redirected_to_supersede', 'none', 'lexical', ['lexical-fact-change']);
  }

  // 已证独立解释（可解释强冲突为何并存）：多实体/实体ID/异限定/异主体。
  if (multiplicity || entityId) {
    return mk('coexist', 'independent_attribute', 'none', 'lexical',
      [multiplicity ? 'multi-entity-evidence' : 'entity-identifier-differs', ...weakHints]);
  }
  if (qualRel === 'different' && (strongConflict || synonymousRelated || slot !== null)) {
    return mk('coexist', 'qualified_coexist', 'none', 'lexical',
      ['qualifier-difference-proven-by-text', ...weakHints]);
  }
  if (slot?.kind === 'different_subject') {
    return mk('coexist', 'different_subject', 'none', 'lexical', slot.reasons);
  }

  // 强同槽冲突：弱线索不覆盖。唯一例外是多值偏好叠加——且须无槽位
  // 不确定、无同维度别名键（互斥单值即使出现也/还也不绕过）。
  if (strongConflict) {
    if (assessment.reasons.includes('numeric-value-differs')
      && Math.min(normalizeTextLoose(existing.text).length, normalizeTextLoose(text).length) < 6
      && !dimensionSame) {
      return mk('unknown', 'numbered_entry', 'none', 'lexical', ['short-numeric-entry']);
    }
    if (additive && slot === null && !dimensionSame && candidate.claim === undefined) {
      return mk('coexist', 'multi_value_preference', 'none', 'lexical',
        ['additive-preference-coexists', 'multi-value-no-slot-conflict']);
    }
    return mk('conflict_pending', 'conflicting_active_fact', 'correct_or_supersede_target',
      'lexical', ['lexical-conflict', ...weakHints]);
  }

  // 同事实高确定同义去重（异键不并列）。
  if (synonymousHighSame) {
    return mk('same_fact', 'same_fact_different_subject', 'use_existing', 'lexical',
      ['synonymous-high']);
  }

  // 可信不同属性：维度语义确实不同（阅读形式/阅读时间）可覆盖
  // 同义包含/共享领域等弱同槽信号；同维度别名（居住城市/地点、
  // 生活费金额/标准）则加强同槽待确认，字面后缀不同不判独立。
  if (dimensionDiff && candidate.claim === undefined) {
    return mk('coexist', 'independent_attribute', 'none', 'lexical',
      [`attribute-dimension-differs:${(keyDim as { dimensions: [string, string] }).dimensions.join('-vs-')}`,
        ...assessment.reasons]);
  }
  if (dimensionSame && (synonymousRelated || slot?.kind === 'uncertain'
    || assessment.relation === 'independent_attribute' || assessment.relation === 'topic_similar')
    && sim >= 0.35) {
    return mk('conflict_pending', 'conflicting_active_fact', 'correct_or_supersede_target',
      'lexical', ['same-dimension-alias-slot', ...weakHints]);
  }

  // 同义相关换值/当前限定：待确认不并列（synonymous 空档修复保留）。
  if (synonymousRelated) {
    return mk('conflict_pending',
      blockers.includes('value-token-mismatch') ? 'conflicting_active_fact' : 'pending_confirmation',
      'correct_or_supersede_target', 'lexical',
      ['synonymous-related-not-parallel', ...weakHints]);
  }
  if (assessment.relation === 'supplement' && sim >= 0.85) {
    return mk('conflict_pending', 'pending_confirmation', 'correct_or_supersede_target',
      'lexical', ['supplement-related']);
  }
  if (assessment.relation === 'derived' && sim >= 0.5) {
    return mk('conflict_pending', 'pending_confirmation', 'user_decision', 'lexical',
      ['derived-related']);
  }

  // 已确定的独立属性不被弱共享领域信号推翻（HF01 三反例）；单侧 claim
  // 槽位声明是更强同槽线索，仍走槽位核查。
  if (assessment.relation === 'independent_attribute' && candidate.claim === undefined) {
    // Hotfix3：双方均有限定短语而限定关系未决（同义/修饰变体）时，
    // 独立属性文本评估不能单独放行——可能是同一条件换措辞。
    if (qualRel === 'unknown'
      && qualifierPhrases(existing.text).length > 0 && qualifierPhrases(text).length > 0) {
      return mk('conflict_pending', 'pending_confirmation', 'correct_or_supersede_target',
        'lexical', ['qualifier-relation-unresolved', ...assessment.reasons, ...weakHints], false);
    }
    return mk('coexist', 'independent_attribute', 'none', 'lexical',
      ['independent-attribute-not-overridden-by-domain', ...assessment.reasons, ...weakHints]);
  }

  // 同槽不确定（低词面相关但属性槽强信号齐备）：待确认不并列。
  if (slot !== null) {
    if (slot.kind === 'qualified_coexist') {
      return mk('coexist', 'qualified_coexist', 'none', 'lexical', slot.reasons);
    }
    return mk('conflict_pending', 'pending_confirmation',
      'correct_or_supersede_target',
      candidate.claim !== undefined ? 'claim' : 'lexical',
      [...slot.reasons, ...weakHints], false);
  }

  // 弱线索在此才生效：叠加多值偏好、编号条目、标识符条目——
  // 均已确认无强同槽证据，独立落库并保留可追踪理由。
  if (additive && candidate.claim === undefined) {
    return mk('coexist', 'multi_value_preference', 'none', 'lexical',
      ['additive-preference-coexists']);
  }
  if (numberedKey) {
    return mk('unknown', 'numbered_entry', 'none', 'lexical', ['numbered-subject-key']);
  }
  if (identifierDiffers) {
    return mk('unknown', 'identifier_entry', 'none', 'lexical', ['identifier-token-differs']);
  }
  return mk('unknown', 'independent', 'none', 'lexical', [`lexical-${assessment.relation}`]);
}

/* ---------------- RB3-01 属性槽信号（发现与治理共用语义） ----------------
 * 纪律：不用领域取值词典/反义对判冲突。信号只由通用结构组成——
 * 取向谓词（preference-stance 概念）、共享领域概念（正文/subjectKey/
 * keywords/claim 键）、主体与限定表达、时间/变化标记。信号齐备只证明
 * 「可能同槽、关系不可证」，结论是待确认而非已证明冲突或自动接续；
 * 主体明确不同或限定明确不同则并存；领域不共享（如咖啡偏好 vs 工作
 * 方式）则独立，不因同为偏好而大量待确认。
 */
const TENDENCY_MARK = /(倾向于|倾向|偏好|偏爱|更喜欢|prefer|preference|tends?\s+to|tendency|inclined)/i;
const CHANGE_SIGNAL = /(最近|近来|以后|今后|将来|现在|当前|目前|更|多|改|换|不再|recently|now|currently|more|changed|switched)/i;
const TEMPORAL_CONCEPTS = new Set(['current', 'past', 'future']);
const STANCE_CONCEPTS = new Set(['like', 'dislike', 'preference-stance']);

function leadingSubject(text: string): string | null {
  const m = /^([\u3400-\u9fff]{2,4}|[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)(倾向于|倾向|偏好|偏爱|更喜欢|喜欢|希望|最近|近来|现在|当前|目前|过去|以前|曾经|原来|tends?\s+to|prefers?|likes?)/i
    .exec(text.trim());
  if (m === null) return null;
  const subject = (m[1] as string).trim();
  if (/^(用户|本人|我)/.test(subject) || /^(user|the user)$/i.test(subject)) return null;
  return subject;
}

function semanticSlotSignal(
  db: DbAdapter, existing: FactRowLike, candidate: FactCandidateInput,
  assessment: FactPairAssessment,
): { kind: 'uncertain' | 'different_subject' | 'qualified_coexist'; reasons: string[] } | null {
  const hintText = candidateHintTexts(candidate).join(' ');
  const candConcepts = conceptsOf(hintText);
  const existConcepts = conceptsOf(`${existing.text} ${existing.subject_key}`);
  const candStance = candConcepts.has('preference-stance') || candidate.kind === 'preference'
    || candidate.claim !== undefined;
  const existStance = existConcepts.has('preference-stance');
  if (!candStance || !existStance) return null;
  // 共享领域概念：排除属性槽/取向/时间概念后仍有交集，才算同领域槽位。
  let sharedDomain = [...candConcepts].filter((c) => existConcepts.has(c)
    && !isAttributeConcept(c) && !STANCE_CONCEPTS.has(c) && !TEMPORAL_CONCEPTS.has(c));
  if (sharedDomain.length === 0) {
    // 旧数据无声明且 subjectKey 不透明时，当前版本证据是语义足迹的一部分
    // （如结论只写旧值、证据含项目/合作语境）。有界读取至多 8 条证据事件
    // 的概念；证据只补领域信号，不证明关系。独立偏好证据无共享领域则仍独立。
    try {
      const evidence = db.all<{ text: string }>(
        `SELECT e.text FROM memory_sources ms JOIN events e ON e.id=ms.event_id
          WHERE ms.memory_id=? AND ms.revision=? AND e.is_current=1 AND e.text IS NOT NULL
          ORDER BY ms.event_id ASC LIMIT 8`,
        existing.id, existing.revision);
      const evidenceConcepts = conceptsOf(evidence.map((e) => e.text).join(' '));
      sharedDomain = [...candConcepts].filter((c) => evidenceConcepts.has(c)
        && !isAttributeConcept(c) && !STANCE_CONCEPTS.has(c) && !TEMPORAL_CONCEPTS.has(c));
    } catch { /* 旧库无证据表：保持无共享领域 */ }
  }
  if (sharedDomain.length === 0) return null;
  // HF01 强证据门槛：共享领域+取向谓词只是候选相关性，不证明同槽。
  // 进入同槽不确定分支须有具体属性槽同一的正面依据之一：
  // 候选带变化/当前信号（表明既有取向正在变化）、带 claim 槽位声明，
  // 或关系评估本身未判独立属性（topic_similar/unknown 等未决）。
  // 已判 independent_attribute 且无 claim 者已在调用方直接并存；
  // 纯「喜欢 A / 喜欢 B」多值偏好不触发。
  const strong = CHANGE_SIGNAL.test(candidate.text)
    || candidate.claim !== undefined
    || assessment.relation !== 'independent_attribute';
  if (!strong) return null;
  if (!TENDENCY_MARK.test(existing.text) && !TENDENCY_MARK.test(hintText)
    && candidate.claim === undefined) return null;
  const reasons = [
    'semantic-slot-uncertain',
    `shared-domain:${sharedDomain.join(',')}`,
    ...(candidate.claim !== undefined ? [`claim-aspect:${candidate.claim.aspectKey}`] : []),
  ];
  // 主体明确不同（两侧具名主体且互不包含）：并存，不误合并。
  const existSubject = leadingSubject(existing.text);
  const candSubject = leadingSubject(candidate.text);
  if (existSubject !== null && candSubject !== null
    && !existSubject.includes(candSubject) && !candSubject.includes(existSubject)) {
    return { kind: 'different_subject', reasons: [...reasons, 'leading-subject-differs'] };
  }
  // HF2-01 限定存在 ≠ 限定不同：claim 限定非空/coexist 意向本身不证明
  // 与旧限定不同，限定对比构造（在X时…但…）本身也不证明——X 可能正是
  // 旧限定。并存须正文限定证据确证异限定（双方短语互不重叠，或候选
  // 对比构造同时给出两个不同限定）；同限定/未知限定均落不确定待确认。
  const qualRel = qualifierRelation(existing.text, candidate.text);
  if (qualRel === 'different') {
    return { kind: 'qualified_coexist', reasons: [...reasons, 'qualifier-difference-proven-by-text'] };
  }
  if (qualRel === 'same') {
    return { kind: 'uncertain', reasons: [...reasons, 'same-qualifier-in-text'] };
  }
  return { kind: 'uncertain', reasons };
}

/* ------------------------------ 多候选汇总 ------------------------------ */

const KIND_PRIORITY: Record<FactRelationKind, number> = {
  conflict_pending: 6, correction: 5, change: 5, same_fact: 4,
  historical_or_temporary: 3, coexist: 2, unknown: 1,
};

export type FactRelationSummary = {
  /** 最强决定性裁决；null=无相关既有事实（结合 sufficient/truncated 解读）。 */
  decision: FactRelationDecision | null;
  /** 多个同强目标竞争（change/correction/same_fact 不得猜选）。 */
  ambiguousTarget: boolean;
  /** claim 引用的 related 目标不存在或非 active：声明不可核验，判断不充分。 */
  targetUnverifiable: 'missing' | 'not_active' | null;
  sufficient: boolean;
  truncated: boolean;
  /** 截断且可能遗漏决定性冲突：调用方须落待确认，不得宣称无冲突。 */
  insufficientDiscovery: boolean;
  decisions: FactRelationDecision[];
};

/**
 * 对发现候选逐一裁决并汇总：冲突待确认优先于接续（不得绕过冲突直接覆盖），
 * 接续/去重类多目标竞争时 ambiguousTarget=true 由调用方落待确认。
 * HF2-01 截断显式不确定（无/单/双 claim 同逻辑）：截断时 sufficient=false；
 * 截断下 change/correction/same_fact 可能遗漏决定性冲突，降级待确认；
 * 无决定性裁决但截断且存在相关候选/声明时 insufficientDiscovery=true。
 */
export function decideAgainstCandidates(
  db: DbAdapter,
  discovery: FactDiscovery,
  candidate: FactCandidateInput,
  ctx: { nowMs: number; synonymousFloor?: number; synonymousAlwaysPending?: boolean },
): FactRelationSummary {
  const decisions = discovery.rows
    .filter((row) => row.status === 'active')
    .map((row) => decideFactRelation(db, row, candidate, ctx));
  const decisive = decisions
    .filter((d) => d.kind !== 'unknown' && d.kind !== 'coexist')
    .sort((a, b) => (KIND_PRIORITY[b.kind] - KIND_PRIORITY[a.kind])
      || (b.assessment.similarity - a.assessment.similarity));
  let top = decisive[0] ?? null;
  const ambiguousTarget = top !== null
    && (top.kind === 'change' || top.kind === 'correction' || top.kind === 'same_fact')
    && decisive.some((d) => d !== top
      && (d.kind === 'change' || d.kind === 'correction' || d.kind === 'same_fact')
      && d.relatedMemoryId !== top.relatedMemoryId
      && d.assessment.similarity >= top.assessment.similarity - 0.05);
  if (discovery.truncated && top !== null
    && (top.kind === 'change' || top.kind === 'correction' || top.kind === 'same_fact')) {
    top = {
      ...top, kind: 'conflict_pending', code: 'fact_relation_insufficient_discovery',
      nextStep: 'reread', sufficient: false,
      reasons: [...top.reasons, 'discovery-truncated-decisive-conflict-may-be-missed'],
    };
  }
  const relatedId = candidate.claim?.relatedMemoryId;
  const relatedRow = relatedId === undefined
    ? undefined : discovery.rows.find((r) => r.id === relatedId);
  const targetUnverifiable = relatedId === undefined ? null
    : relatedRow === undefined ? 'missing'
      : relatedRow.status !== 'active' ? 'not_active' : null;
  // 无 claim 时截断只经 sufficient=false 显式表达不确定，不把同领域
  // 编号条目等合法创建批量打入待确认；带 claim 断言槽位关系时，
  // 截断意味着同槽成员未核完，必须待确认（无/单/双 claim 裁决逻辑
  // 本身一致，差异仅在声明带来的核查义务）。
  const insufficientDiscovery = discovery.truncated && top === null
    && candidate.claim !== undefined;
  const sufficient = targetUnverifiable === null
    && !discovery.truncated
    && decisions.every((d) => d.sufficient || d !== top);
  return {
    decision: top, ambiguousTarget, targetUnverifiable,
    sufficient, truncated: discovery.truncated, insufficientDiscovery, decisions,
  };
}
