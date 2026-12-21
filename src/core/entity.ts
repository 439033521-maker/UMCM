import { createHash, randomUUID} from 'node:crypto';
import type { DbAdapter} from './db';
import { UmcmError, invalid} from '../contracts/errors';
import { canonicalConversationScopeId} from './identity';

/**
* S5-M3.2 阶段B：通用实体身份与别名注册（migration 007）。
*
* 边界（用户授权范围）：实体身份 / 别名 / 来源有效性 / 冲突待确认 / 必要索引 /
* 迁移回填恢复。本模块不改 memories/events 正文，不自动合并事实，不判定事实等价：
* 实体相同不代表事实相同（assessEntityPair.factEquality 恒为
* 'not_determined_by_entity'）。生产接入候选引擎由协调者整合，签名见各函数注释。
*
* 来源五类资格：
* - user_declared 用户明确声明：可直接启用；
* - confirmed_candidate 已确认候选：只能由待确认经确认产生，不得直接登记为权威；
* - reliable_fact 可靠事实确定提取：须带可核验来源才启用，证据不足降级待确认；
* - speculative_candidate 推测候选（含模型推测别名）：默认待确认，不作权威合并、
* 不进当前检索扩展；模型别名非独立事实；
* - builtin_aux 内置辅助：仅候选发现，永不权威。
* 血缘治理继承：来源事件为自身召回/派生/宿主摘要等非独立来源时强制降级待确认。
*/

export const ENTITY_TYPES = [
'person', 'project', 'organization', 'place', 'product', 'technology', 'concept', 'other', 'unknown',
] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const ENTITY_SOURCE_KINDS = [
'user_declared', 'confirmed_candidate', 'reliable_fact', 'speculative_candidate', 'builtin_aux',
] as const;
export type EntitySourceKind = (typeof ENTITY_SOURCE_KINDS)[number];

export type EntityStatus = 'active' | 'pending' | 'rejected' | 'revoked';
export type EntityCertainty = 'confirmed' | 'probable' | 'candidate' | 'unknown';
export type EntityScopeKind = 'global' | 'project' | 'conversation';
export type EntityScope = { scope: EntityScopeKind; scopeId: string};

export type EntityView = {
entityId: string;
entityKey: string;
canonicalName: string;
canonicalNorm: string;
entityType: EntityType;
scope: EntityScopeKind;
scopeId: string;
status: EntityStatus;
sourceKind: EntitySourceKind;
sourceRef: string | null;
sourceEventId: number | null;
sourceMemoryId: string | null;
certainty: EntityCertainty;
createdVia: string;
validFromMs: number | null;
validToMs: number | null;
createdMs: number;
updatedMs: number;
decidedMs: number | null;
decidedBy: string | null;
revokedMs: number | null;
revokeReason: string | null;
mergedIntoId: string | null;
independentEvidence: boolean;
detail: Record<string, unknown>;
};

export type AliasView = {
aliasId: string;
entityId: string;
aliasText: string;
aliasNorm: string;
scope: EntityScopeKind;
scopeId: string;
status: EntityStatus;
certainty: EntityCertainty;
sourceKind: EntitySourceKind;
sourceRef: string | null;
sourceEventId: number | null;
sourceMemoryId: string | null;
validFromMs: number | null;
validToMs: number | null;
createdMs: number;
updatedMs: number;
decidedMs: number | null;
decidedBy: string | null;
revokedMs: number | null;
revokeReason: string | null;
supersedesAliasId: string | null;
independentEvidence: boolean;
detail: Record<string, unknown>;
};

export type EntityCandidate = {
entityId: string;
entityKey: string;
canonicalName: string;
entityType: EntityType;
aliasId: string;
aliasText: string;
aliasNorm: string;
status: EntityStatus;
certainty: EntityCertainty;
sourceKind: EntitySourceKind;
scope: EntityScopeKind;
scopeId: string;
score: number;
reason: string;
};

export type AliasResolution = {
name: string;
aliasNorm: string;
candidates: EntityCandidate[];
/** 多个不同实体同时命中：必须由调用方/用户消歧，不得静默选一。 */
ambiguous: boolean;
/** 歧义或最高候选非 confirmed active 时为 true。 */
uncertain: boolean;
/** 仅当唯一实体且 confirmed active 时给出，否则 null。 */
chosenEntityId: string | null;
};

export type TextMention = {
aliasText: string;
aliasNorm: string;
/** span 为规范化文本（NFKC+小写+空白折叠）中的偏移。 */
start: number;
end: number;
candidates: EntityCandidate[];
ambiguous: boolean;
uncertain: boolean;
chosenEntityId: string | null;
};

export type TextEntityResolution = {
normalizedText: string;
mentions: TextMention[];
ambiguous: boolean;
uncertain: boolean;
};

export type ResolveOpts = {
/** 历史查询时刻：只返回有效区间覆盖该时刻的别名（缺省为当前）。 */
atMs?: number;
/** 待确认别名以 candidate 身份出现（默认 false，当前检索不含待确认）。 */
includePending?: boolean;
/** 仅 owner 诊断：跨作用域查看（默认 false，无作用域时只看 global）。 */
allScopes?: boolean;
limit?: number;
};

export type ActorOpts = { actor?: string; nowMs?: number; reason?: string};

const NAME_MAX = 128;
const SECRET_PATTERNS = [/\bsk-[A-Za-z0-9]{16,}\b/, /(password|passwd|api[_-]?key|secret)\s*[:=]/i];

function nowOf(opts?: ActorOpts): number {
return opts?.nowMs?? Date.now();
}
function actorOf(opts?: ActorOpts): string {
return opts?.actor?? 'core';
}

/** 别名规范化：NFKC + 小写 + 空白折叠 + 去首尾标点空白；不做语义推断。 */
export function normalizeAliasName(text: string): string {
return text
.normalize('NFKC')
.toLowerCase()
.replace(/\s+/g, ' ')
.trim()
.replace(/^[\s"'“”‘’《》〈〉()[\]{}]+|[\s"'“”‘’《》〈〉()[\]{}]+$/g, '')
.trim();
}

function assertName(text: unknown, where: string): string {
if (typeof text!== 'string') throw invalid(`${where} 必须是字符串`);
const t = text.trim();
if (t.length === 0 || t.length > NAME_MAX) throw invalid(`${where} 长度必须在 1..${NAME_MAX} 之间`);
if (/[\u0000-\u001f\u007f]/.test(t)) throw invalid(`${where} 含控制字符`);
for (const re of SECRET_PATTERNS) {
if (re.test(t)) throw invalid(`${where} 含凭据类内容，拒绝写入`);
}
if (normalizeAliasName(t).length === 0) throw invalid(`${where} 规范化后为空`);
return t;
}

export function assertEntityScope(scope: unknown, scopeId: unknown): EntityScope {
if (scope!== 'global' && scope!== 'project' && scope!== 'conversation') {
throw invalid('scope 必须是 global/project/conversation');
}
if (typeof scopeId!== 'string' || scopeId.length === 0 || scopeId.length > 512) {
throw invalid('scopeId 必填且长度不超过 512');
}
if (scope === 'global') {
if (scopeId!== '*') throw invalid("global 作用域 scopeId 必须是 '*'");
return { scope, scopeId};
}
if (scopeId === '*') throw invalid('非 global 作用域 scopeId 不得为 *');
if (scope === 'conversation') {
const canonical = canonicalConversationScopeId(scopeId);
if (canonical === null) throw invalid('conversation scopeId 必须是规范会话身份编码');
return { scope, scopeId: canonical};
}
return { scope, scopeId};
}

function scopeOf(input: { scope?: unknown; scopeId?: unknown}): EntityScope {
return assertEntityScope(input.scope?? 'global', input.scopeId?? '*');
}

function boundedLimit(limit: number | undefined, fallback: number, max: number): number {
if (limit === undefined) return fallback;
if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) {
throw invalid(`limit 必须在 1..${max} 之间`);
}
return limit;
}

function parseDetail(json: string): Record<string, unknown> {
try {
const v = JSON.parse(json) as unknown;
return v!== null && typeof v === 'object' &&!Array.isArray(v)? (v as Record<string, unknown>): {};
} catch {
return {};
}
}


/* ---- S5-M3-Base-RC R04/R07/R08：独立支持、实体修订号、区间关闭 ---- */

/** R07：实体有效关系修订号（meta 键，无需 schema 变更）。计划缓存据此失效。 */
export function entityRevision(db: DbAdapter): number {
  const row = db.get<{ value: string }>("SELECT value FROM meta WHERE key='entity_revision'");
  const n = Number(row?.value ?? '1');
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
}
function bumpEntityRevision(db: DbAdapter): number {
  const next = entityRevision(db) + 1;
  db.run("INSERT INTO meta(key,value) VALUES('entity_revision',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", String(next));
  return next;
}

export type EntitySupport = {
  kind: string;
  eventId: number | null;
  memoryId: string | null;
  ref: string | null;
  atMs: number;
};

/** 用户 detail 不得伪造内部键。 */
function sanitizeDetail(detail: Record<string, unknown> | undefined): Record<string, unknown> {
  const out = { ...(detail ?? {}) };
  delete out.supports;
  delete out.intervalClosed;
  delete out.intervalClosedFromStatus;
  return out;
}

function parseSourceRef(ref: string | null | undefined): { eventId: number | null; memoryId: string | null } {
  if (typeof ref !== 'string') return { eventId: null, memoryId: null };
  const ev = /^event:(\d+)$/.exec(ref);
  if (ev) return { eventId: Number(ev[1]), memoryId: null };
  const mem = /^memory:([^:]+)$/.exec(ref);
  if (mem) return { eventId: null, memoryId: mem[1] as string };
  const bf = /^backfill:memory:([^:]+)(?::.*)?$/.exec(ref);
  if (bf) return { eventId: null, memoryId: bf[1] as string };
  return { eventId: null, memoryId: null };
}

/** R04：sourceRef 确定格式回填 FK 列（目标存在才回填，不猜测）。 */
function normalizeSourceRefs(
  db: DbAdapter,
  input: { sourceRef?: string | null; sourceEventId?: number | null; sourceMemoryId?: string | null },
): { sourceEventId: number | null; sourceMemoryId: string | null } {
  let eventId = input.sourceEventId ?? null;
  let memoryId = input.sourceMemoryId ?? null;
  const parsed = parseSourceRef(input.sourceRef);
  if (eventId === null && parsed.eventId !== null
    && db.get('SELECT id FROM events WHERE id=?', parsed.eventId) !== undefined) eventId = parsed.eventId;
  if (memoryId === null && parsed.memoryId !== null
    && db.get('SELECT id FROM memories WHERE id=?', parsed.memoryId) !== undefined) memoryId = parsed.memoryId;
  return { sourceEventId: eventId, sourceMemoryId: memoryId };
}

function supportOf(
  kind: string,
  refs: { sourceRef?: string | null; sourceEventId?: number | null; sourceMemoryId?: string | null },
  now: number,
): EntitySupport {
  const parsed = parseSourceRef(refs.sourceRef);
  return {
    kind,
    eventId: refs.sourceEventId ?? parsed.eventId,
    memoryId: refs.sourceMemoryId ?? parsed.memoryId,
    ref: refs.sourceRef ?? null,
    atMs: now,
  };
}

function supportsOf(detail: Record<string, unknown>): EntitySupport[] {
  const raw = detail.supports;
  if (!Array.isArray(raw)) return [];
  const out: EntitySupport[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (typeof o.kind !== 'string') continue;
    out.push({
      kind: o.kind,
      eventId: typeof o.eventId === 'number' ? o.eventId : null,
      memoryId: typeof o.memoryId === 'string' ? o.memoryId : null,
      ref: typeof o.ref === 'string' ? o.ref : null,
      atMs: typeof o.atMs === 'number' ? o.atMs : 0,
    });
  }
  return out;
}

/** 行的全部支持：detail.supports 优先；旧行无 supports 时由主列合成一条。 */
function rowSupports(row: { source_kind: string; source_ref: string | null; source_event_id: number | null; source_memory_id: string | null; detail_json: string; created_ms: number }): EntitySupport[] {
  const fromDetail = supportsOf(parseDetail(row.detail_json));
  if (fromDetail.length > 0) return fromDetail;
  return [supportOf(row.source_kind, {
    sourceRef: row.source_ref, sourceEventId: row.source_event_id, sourceMemoryId: row.source_memory_id,
  }, row.created_ms)];
}

function sameSupport(a: EntitySupport, b: EntitySupport): boolean {
  return a.kind === b.kind && a.eventId === b.eventId && a.memoryId === b.memoryId && a.ref === b.ref;
}

function supportMatchesSelector(
  s: EntitySupport,
  selector: { eventId?: number; memoryId?: string; sourceRef?: string },
): boolean {
  if (selector.eventId !== undefined) {
    return s.eventId === selector.eventId || s.ref === `event:${selector.eventId}`;
  }
  if (selector.memoryId !== undefined) {
    return s.memoryId === selector.memoryId || s.ref === `memory:${selector.memoryId}`
      || (s.ref !== null && s.ref.startsWith(`backfill:memory:${selector.memoryId}:`));
  }
  return selector.sourceRef !== undefined && s.ref === selector.sourceRef;
}

/** 支持是否仍为合法独立支持（来源仍活；推测/内置不算）。 */
function supportStillLegit(db: DbAdapter, s: EntitySupport): boolean {
  if (s.kind === 'speculative_candidate' || s.kind === 'builtin_aux') return false;
  if (s.eventId !== null) {
    const ev = db.get<{ is_current: number; extract_error: string | null }>(
      'SELECT is_current, extract_error FROM events WHERE id=?', s.eventId);
    if (ev === undefined) return false;
    if (ev.extract_error !== null && ev.extract_error.startsWith('forget_control:')) return false;
    // 事件被 supersede 后旧版来源不再支撑当前关系（与证据组口径一致）。
    if (ev.is_current !== 1 && s.kind === 'reliable_fact') return false;
  }
  if (s.memoryId !== null) {
    if (db.get('SELECT id FROM memories WHERE id=?', s.memoryId) === undefined) return false;
  }
  return true;
}

function withSupports(detail: Record<string, unknown>, supports: EntitySupport[]): Record<string, unknown> {
  return { ...sanitizeDetail(detail), supports };
}

/** R08：把一行别名转成区间关闭历史行（revoked + renamed_interval_closed），释放唯一索引。 */
function closeAliasInterval(db: DbAdapter, alias: AliasRow, closeMs: number, now: number): void {
  const detail = {
    ...parseDetail(alias.detail_json),
    intervalClosed: true,
    intervalClosedFromStatus: alias.status,
  };
  db.run(
    `UPDATE entity_aliases SET status='revoked', revoked_ms=?, revoke_reason='renamed_interval_closed',
       valid_to_ms=?, updated_ms=?, detail_json=? WHERE id=?`,
    now, closeMs, now, JSON.stringify(detail), alias.id,
  );
}

type EntityRow = Record<string, unknown> & {
id: string; entity_key: string; canonical_name: string; canonical_norm: string;
entity_type: string; scope: string; scope_id: string; status: string;
source_kind: string; source_ref: string | null; source_event_id: number | null;
source_memory_id: string | null; certainty: string; created_via: string;
valid_from_ms: number | null; valid_to_ms: number | null; created_ms: number;
updated_ms: number; decided_ms: number | null; decided_by: string | null;
revoked_ms: number | null; revoke_reason: string | null; merged_into_id: string | null;
detail_json: string;
};

type AliasRow = Record<string, unknown> & {
id: string; entity_id: string; alias_text: string; alias_norm: string;
scope: string; scope_id: string; status: string; certainty: string;
source_kind: string; source_ref: string | null; source_event_id: number | null;
source_memory_id: string | null; valid_from_ms: number | null; valid_to_ms: number | null;
created_ms: number; updated_ms: number; decided_ms: number | null; decided_by: string | null;
revoked_ms: number | null; revoke_reason: string | null; supersedes_alias_id: string | null;
detail_json: string;
};

function independentOf(detail: Record<string, unknown>, sourceKind: string): boolean {
if (detail.modelDerived === true) return false;
if (sourceKind === 'speculative_candidate' || sourceKind === 'builtin_aux') return false;
return true;
}

function toEntity(r: EntityRow): EntityView {
const detail = parseDetail(r.detail_json);
return {
entityId: r.id, entityKey: r.entity_key, canonicalName: r.canonical_name,
canonicalNorm: r.canonical_norm, entityType: r.entity_type as EntityType,
scope: r.scope as EntityScopeKind, scopeId: r.scope_id, status: r.status as EntityStatus,
sourceKind: r.source_kind as EntitySourceKind, sourceRef: r.source_ref,
sourceEventId: r.source_event_id, sourceMemoryId: r.source_memory_id,
certainty: r.certainty as EntityCertainty, createdVia: r.created_via,
validFromMs: r.valid_from_ms, validToMs: r.valid_to_ms,
createdMs: r.created_ms, updatedMs: r.updated_ms,
decidedMs: r.decided_ms, decidedBy: r.decided_by,
revokedMs: r.revoked_ms, revokeReason: r.revoke_reason,
mergedIntoId: r.merged_into_id,
independentEvidence: independentOf(detail, r.source_kind), detail,
};
}

function toAlias(r: AliasRow): AliasView {
const detail = parseDetail(r.detail_json);
return {
aliasId: r.id, entityId: r.entity_id, aliasText: r.alias_text, aliasNorm: r.alias_norm,
scope: r.scope as EntityScopeKind, scopeId: r.scope_id, status: r.status as EntityStatus,
certainty: r.certainty as EntityCertainty, sourceKind: r.source_kind as EntitySourceKind,
sourceRef: r.source_ref, sourceEventId: r.source_event_id, sourceMemoryId: r.source_memory_id,
validFromMs: r.valid_from_ms, validToMs: r.valid_to_ms,
createdMs: r.created_ms, updatedMs: r.updated_ms,
decidedMs: r.decided_ms, decidedBy: r.decided_by,
revokedMs: r.revoked_ms, revokeReason: r.revoke_reason,
supersedesAliasId: r.supersedes_alias_id,
independentEvidence: independentOf(detail, r.source_kind), detail,
};
}

function lifecycle(
db: DbAdapter, entityId: string, aliasId: string | null, kind: string,
actor: string, atMs: number, detail: Record<string, unknown> = {},
): void {
db.run(
'INSERT INTO entity_lifecycle_events(id,entity_id,alias_id,event_kind,actor,at_ms,detail_json) VALUES(?,?,?,?,?,?,?)',
`elev_${randomUUID()}`, entityId, aliasId, kind, actor, atMs, JSON.stringify(detail),
);
}

type Qualification = { status: 'active' | 'pending'; certainty: EntityCertainty; reason: string};

/**
* 来源资格判定（唯一入口）：决定新建实体/别名是直接启用还是进入待确认。
* 证据引用必须真实存在；非独立来源（自身召回/派生/宿主摘要）强制降级。
*/
function qualify(
db: DbAdapter,
input: {
sourceKind: EntitySourceKind;
sourceEventId?: number | null;
sourceMemoryId?: string | null;
detail?: Record<string, unknown>;
},
): Qualification {
const detail = input.detail?? {};
let eventClass: { origin_kind: string; extract_eligible: number; independent_of_recall: number} | undefined;
if (input.sourceEventId!== undefined && input.sourceEventId!== null) {
const ev = db.get<{ id: number}>('SELECT id FROM events WHERE id=?', input.sourceEventId);
if (ev === undefined) throw new UmcmError('NOT_FOUND', `来源事件不存在: ${input.sourceEventId}`);
eventClass = db.get('SELECT origin_kind,extract_eligible,independent_of_recall FROM event_source_class WHERE event_id=?', input.sourceEventId);
}
let memory: { evidence: string; authority: string; status: string} | undefined;
if (input.sourceMemoryId!== undefined && input.sourceMemoryId!== null) {
memory = db.get('SELECT evidence,authority,status FROM memories WHERE id=?', input.sourceMemoryId);
if (memory === undefined) throw new UmcmError('NOT_FOUND', `来源记忆不存在: ${input.sourceMemoryId}`);
}
const contaminated = eventClass!== undefined && (
eventClass.independent_of_recall === 0 ||
['umcm_recall_block', 'umcm_tool_return', 'host_summary', 'derived'].includes(eventClass.origin_kind)
);
if (contaminated) {
return { status: 'pending', certainty: 'candidate', reason: 'source_not_independent_of_recall'};
}
if (detail.modelDerived === true && input.sourceKind!== 'user_declared') {
return { status: 'pending', certainty: 'candidate', reason: 'model_derived_not_independent_evidence'};
}
switch (input.sourceKind) {
case 'user_declared':
return { status: 'active', certainty: 'confirmed', reason: 'user_declared'};
case 'confirmed_candidate':
throw invalid('confirmed_candidate 只能由待确认经确认产生，不得直接登记为权威');
case 'reliable_fact': {
const memoryReliable = memory!== undefined &&
(memory.evidence === 'explicit' || memory.authority === 'user_confirmed');
const eventReliable = eventClass!== undefined &&
eventClass.origin_kind === 'user_message' && eventClass.extract_eligible === 1;
if (memoryReliable || eventReliable) {
return { status: 'active', certainty: 'confirmed', reason: 'reliable_fact_deterministic'};
}
if (memory!== undefined && memory.evidence === 'supported') {
return { status: 'pending', certainty: 'probable', reason: 'reliable_fact_supported_only'};
}
return { status: 'pending', certainty: 'candidate', reason: 'reliable_fact_evidence_insufficient'};
}
case 'speculative_candidate':
return { status: 'pending', certainty: 'candidate', reason: 'speculative_default_pending'};
case 'builtin_aux':
return { status: 'pending', certainty: 'candidate', reason: 'builtin_aux_candidate_only'};
default:
throw invalid(`未知 sourceKind: ${String(input.sourceKind)}`);
}
}

function assertSourceKind(v: unknown): EntitySourceKind {
if (!(ENTITY_SOURCE_KINDS as readonly string[]).includes(String(v))) {
throw invalid(`sourceKind 必须是 ${ENTITY_SOURCE_KINDS.join('/')}`);
}
return v as EntitySourceKind;
}

function scopesOverlap(a: EntityScope, b: EntityScope): boolean {
if (a.scope === 'global' || b.scope === 'global') return true;
return a.scope === b.scope && a.scopeId === b.scopeId;
}

/** 激活别名后检测同名多实体冲突并表达（不自动合并、不自动选一）。 */
function detectAliasConflict(db: DbAdapter, alias: AliasRow, actor: string, now: number): string | null {
if (alias.status!== 'active') return null;
const rows = db.all<{ entity_id: string; alias_id: string; scope: string; scope_id: string}>(
`SELECT a.entity_id, a.id AS alias_id, a.scope, a.scope_id
FROM entity_aliases a JOIN entities e ON e.id=a.entity_id
WHERE a.alias_norm=? AND a.status='active' AND e.status='active'
AND (a.valid_from_ms IS NULL OR a.valid_from_ms<=?) AND (a.valid_to_ms IS NULL OR a.valid_to_ms>?)
AND (e.valid_from_ms IS NULL OR e.valid_from_ms<=?) AND (e.valid_to_ms IS NULL OR e.valid_to_ms>?)`,
alias.alias_norm, now, now, now, now,
);
const mine: EntityScope = { scope: alias.scope as EntityScopeKind, scopeId: alias.scope_id};
const overlapping = rows.filter((r) =>
scopesOverlap(mine, { scope: r.scope as EntityScopeKind, scopeId: r.scope_id}));
const entityIds = [...new Set(overlapping.map((r) => r.entity_id))].sort();
if (entityIds.length < 2) return null;
const aliasIds = overlapping.map((r) => r.alias_id).sort();
const key = createHash('sha256')
.update(JSON.stringify(['same_alias_multiple_entities', alias.alias_norm, alias.scope, alias.scope_id, entityIds]))
.digest('hex');
const existing = db.get<{ id: string; status: string}>(
'SELECT id,status FROM entity_conflicts WHERE conflict_key=?', key);
if (existing!== undefined) {
db.run(
`UPDATE entity_conflicts SET last_seen_ms=?, entity_ids_json=?, alias_ids_json=?,
status=CASE WHEN status='resolved' THEN 'open' ELSE status END,
resolved_ms=CASE WHEN status='resolved' THEN NULL ELSE resolved_ms END
WHERE id=?`,
now, JSON.stringify(entityIds), JSON.stringify(aliasIds), existing.id,
);
return existing.id;
}
const id = `econf_${randomUUID()}`;
db.run(
`INSERT INTO entity_conflicts(id,conflict_key,kind,alias_norm,scope,scope_id,entity_ids_json,alias_ids_json,
status,first_seen_ms,last_seen_ms) VALUES(?,?,?,?,?,?,?,?, 'open',?,?)`,
id, key, 'same_alias_multiple_entities', alias.alias_norm, alias.scope, alias.scope_id,
JSON.stringify(entityIds), JSON.stringify(aliasIds), now, now,
);
for (const entityId of entityIds) {
lifecycle(db, entityId, null, 'conflict_opened', actor, now,
{ conflictId: id, aliasNorm: alias.alias_norm, entityIds});
}
return id;
}

function insertAliasRow(
db: DbAdapter,
input: {
entityId: string; aliasText: string; scope: EntityScope;
status: 'active' | 'pending'; certainty: EntityCertainty;
sourceKind: EntitySourceKind; sourceRef?: string | null;
sourceEventId?: number | null; sourceMemoryId?: string | null;
validFromMs?: number | null; validToMs?: number | null;
supersedesAliasId?: string | null; detail?: Record<string, unknown>;
actor: string; now: number; lifecycleKind?: string;
},
): AliasRow {
const id = `alias_${randomUUID()}`;
const refs = normalizeSourceRefs(db, input);
const detail = withSupports(input.detail ?? {}, [
  supportOf(input.sourceKind, { sourceRef: input.sourceRef, ...refs }, input.now),
]);
db.run(
`INSERT INTO entity_aliases(id,entity_id,alias_text,alias_norm,scope,scope_id,status,certainty,source_kind,
source_ref,source_event_id,source_memory_id,valid_from_ms,valid_to_ms,created_ms,updated_ms,
supersedes_alias_id,detail_json)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
id, input.entityId, input.aliasText, normalizeAliasName(input.aliasText),
input.scope.scope, input.scope.scopeId, input.status, input.certainty, input.sourceKind,
input.sourceRef?? null, refs.sourceEventId, refs.sourceMemoryId,
input.validFromMs?? null, input.validToMs?? null, input.now, input.now,
input.supersedesAliasId?? null, JSON.stringify(detail),
);
const row = db.get<AliasRow>('SELECT * FROM entity_aliases WHERE id=?', id) as AliasRow;
lifecycle(db, input.entityId, id, input.lifecycleKind?? 'alias_added', input.actor, input.now, {
aliasText: input.aliasText, status: input.status, sourceKind: input.sourceKind,
});
detectAliasConflict(db, row, input.actor, input.now);
return row;
}

export type CreateEntityInput = {
canonicalName: string;
entityKey?: string;
entityType?: EntityType;
scope?: EntityScopeKind;
scopeId?: string;
sourceKind: EntitySourceKind;
sourceRef?: string | null;
sourceEventId?: number | null;
sourceMemoryId?: string | null;
validFromMs?: number | null;
validToMs?: number | null;
createdVia?: string;
detail?: Record<string, unknown>;
/** 同作用域已有同 entityKey 的 active 实体时默认冲突；同名不同实体须显式允许。 */
allowDuplicateKey?: boolean;
};

/** 新建实体（同时登记规范名别名）。状态由来源资格决定，推测/内置默认待确认。 */
export function createEntity(db: DbAdapter, input: CreateEntityInput, opts: ActorOpts = {}): EntityView {
const name = assertName(input.canonicalName, 'canonicalName');
const scope = scopeOf(input);
const sourceKind = assertSourceKind(input.sourceKind);
const entityType = input.entityType?? 'unknown';
if (!(ENTITY_TYPES as readonly string[]).includes(entityType)) throw invalid('entityType 非法');
const now = nowOf(opts);
const actor = actorOf(opts);
const entityKey = input.entityKey!== undefined
? assertName(input.entityKey, 'entityKey')
: normalizeAliasName(name).replace(/\s+/g, '_');
return db.transaction(() => {
const q = qualify(db, {
sourceKind, sourceEventId: input.sourceEventId, sourceMemoryId: input.sourceMemoryId,
detail: input.detail,
});
if (input.allowDuplicateKey!== true) {
const dup = db.get<{ id: string}>(
`SELECT id FROM entities WHERE scope=? AND scope_id=? AND entity_key=? AND status='active'`,
scope.scope, scope.scopeId, entityKey,
);
if (dup!== undefined) {
throw new UmcmError('OPERATION_CONFLICT',
`同作用域已有 active 实体 entityKey=${entityKey}（${dup.id}）；同名不同实体请显式 allowDuplicateKey`);
}
}
const id = `ent_${randomUUID()}`;
const createdVia = input.createdVia??
(sourceKind === 'builtin_aux'? 'builtin': sourceKind === 'reliable_fact'? 'extraction': 'user');
const refs = normalizeSourceRefs(db, input);
db.run(
`INSERT INTO entities(id,entity_key,canonical_name,canonical_norm,entity_type,scope,scope_id,status,
source_kind,source_ref,source_event_id,source_memory_id,certainty,created_via,
valid_from_ms,valid_to_ms,created_ms,updated_ms,detail_json)
VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
id, entityKey, name, normalizeAliasName(name), entityType, scope.scope, scope.scopeId,
q.status, sourceKind, input.sourceRef?? null, refs.sourceEventId,
refs.sourceMemoryId, q.certainty, createdVia,
input.validFromMs?? null, input.validToMs?? null, now, now,
JSON.stringify({
  ...withSupports(input.detail ?? {}, [supportOf(sourceKind, { sourceRef: input.sourceRef, ...refs }, now)]),
  qualification: q.reason,
}),
);
lifecycle(db, id, null, createdVia === 'backfill'? 'backfilled': 'created', actor, now, {
canonicalName: name, status: q.status, sourceKind, qualification: q.reason,
});
insertAliasRow(db, {
entityId: id, aliasText: name, scope, status: q.status, certainty: q.certainty,
sourceKind, sourceRef: input.sourceRef, sourceEventId: refs.sourceEventId,
sourceMemoryId: refs.sourceMemoryId, validFromMs: input.validFromMs,
validToMs: input.validToMs, detail: input.detail, actor, now,
});
if (q.status === 'active') bumpEntityRevision(db);
return getEntity(db, id) as EntityView;
});
}

export function getEntity(db: DbAdapter, entityId: string): EntityView | undefined {
const row = db.get<EntityRow>('SELECT * FROM entities WHERE id=?', entityId);
return row === undefined? undefined: toEntity(row);
}

export function listEntities(
db: DbAdapter,
filter: { scope?: string; scopeId?: string; status?: string; query?: string; limit?: number; offset?: number} = {},
): EntityView[] {
const limit = boundedLimit(filter.limit, 100, 1000);
const offset = filter.offset?? 0;
if (!Number.isSafeInteger(offset) || offset < 0) throw invalid('offset 非法');
const where: string[] = [];
const params: (string | number)[] = [];
if (filter.scope!== undefined) { where.push('scope=?'); params.push(filter.scope);}
if (filter.scopeId!== undefined) { where.push('scope_id=?'); params.push(filter.scopeId);}
if (filter.status!== undefined) { where.push('status=?'); params.push(filter.status);}
if (filter.query!== undefined && filter.query.length > 0) {
where.push('(canonical_norm LIKE? OR entity_key LIKE?)');
const like = `%${normalizeAliasName(filter.query)}%`;
params.push(like, like);
}
const sql = `SELECT * FROM entities ${where.length? `WHERE ${where.join(' AND ')}`: ''}
ORDER BY created_ms ASC, id ASC LIMIT? OFFSET?`;
return db.all<EntityRow>(sql,...params, limit, offset).map(toEntity);
}

export type RegisterAliasInput = {
entityId: string;
aliasText: string;
scope?: EntityScopeKind;
scopeId?: string;
sourceKind: EntitySourceKind;
sourceRef?: string | null;
sourceEventId?: number | null;
sourceMemoryId?: string | null;
validFromMs?: number | null;
validToMs?: number | null;
detail?: Record<string, unknown>;
};

/** 登记明确别名。重复登记同一目标同一规范名：追加独立支持（R04）；
 * 已过期行转区间关闭并新登记（R08），不覆写历史区间。 */
export function registerAlias(db: DbAdapter, input: RegisterAliasInput, opts: ActorOpts = {}): AliasView {
const aliasText = assertName(input.aliasText, 'aliasText');
const sourceKind = assertSourceKind(input.sourceKind);
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const entity = db.get<EntityRow>('SELECT * FROM entities WHERE id=?', input.entityId);
if (entity === undefined) throw new UmcmError('NOT_FOUND', `实体不存在: ${input.entityId}`);
if (entity.status === 'rejected' || entity.status === 'revoked') {
throw new UmcmError('OPERATION_CONFLICT', `实体已 ${entity.status}，不得登记别名`);
}
const scope = input.scope === undefined && input.scopeId === undefined
? { scope: entity.scope as EntityScopeKind, scopeId: entity.scope_id}
: scopeOf(input);
const norm = normalizeAliasName(aliasText);
const existing = db.get<AliasRow>(
`SELECT * FROM entity_aliases WHERE entity_id=? AND alias_norm=? AND scope=? AND scope_id=?
AND status IN ('active','pending')`,
input.entityId, norm, scope.scope, scope.scopeId,
);
const refs = normalizeSourceRefs(db, input);
const newSupport = supportOf(sourceKind, { sourceRef: input.sourceRef, ...refs }, now);
let expiredClosed=false;
if (existing !== undefined && existing.valid_to_ms !== null && existing.valid_to_ms <= now) {
// R08：过期行保留为区间关闭历史，新登记另插一行。
expiredClosed=true;
closeAliasInterval(db, existing, existing.valid_to_ms, now);
} else if (existing !== undefined) {
const supports = rowSupports(existing);
if (supports.some((x) => sameSupport(x, newSupport))) return toAlias(existing);
const q = qualify(db, {
sourceKind, sourceEventId: refs.sourceEventId, sourceMemoryId: refs.sourceMemoryId,
detail: input.detail,
});
const detail = withSupports(parseDetail(existing.detail_json), [...supports, newSupport]);
const upgrade = existing.status === 'pending' && q.status === 'active' && entity.status === 'active';
db.run(
`UPDATE entity_aliases SET detail_json=?, updated_ms=?,
status=?, certainty=? WHERE id=?`,
JSON.stringify(detail), now,
upgrade ? 'active' : existing.status,
upgrade ? 'confirmed' : existing.certainty,
existing.id,
);
lifecycle(db, existing.entity_id, existing.id, 'alias_added', actor, now, {
aliasText, supportAppended: sourceKind, upgraded: upgrade,
});
const row = mustAlias(db, existing.id);
if (upgrade) { detectAliasConflict(db, row, actor, now); bumpEntityRevision(db); }
return toAlias(row);
}
const q = qualify(db, {
sourceKind, sourceEventId: refs.sourceEventId, sourceMemoryId: refs.sourceMemoryId,
detail: input.detail,
});
const status = entity.status === 'pending'? 'pending': q.status;
const row = insertAliasRow(db, {
entityId: input.entityId, aliasText, scope, status,
certainty: status === 'pending' && q.status === 'active'? 'probable': q.certainty,
sourceKind, sourceRef: input.sourceRef, sourceEventId: refs.sourceEventId,
sourceMemoryId: refs.sourceMemoryId, validFromMs: input.validFromMs ?? (expiredClosed ? now : null),
validToMs: input.validToMs, detail: {...(input.detail?? {}), qualification: q.reason},
actor, now,
});
if (status === 'active') bumpEntityRevision(db);
return toAlias(row);
});
}

export function listAliases(
db: DbAdapter,
filter: { entityId?: string; aliasNorm?: string; status?: string; scope?: string; scopeId?: string; limit?: number} = {},
): AliasView[] {
const limit = boundedLimit(filter.limit, 100, 1000);
const where: string[] = [];
const params: (string | number)[] = [];
if (filter.entityId!== undefined) { where.push('entity_id=?'); params.push(filter.entityId);}
if (filter.aliasNorm!== undefined) { where.push('alias_norm=?'); params.push(normalizeAliasName(filter.aliasNorm));}
if (filter.status!== undefined) { where.push('status=?'); params.push(filter.status);}
if (filter.scope!== undefined) { where.push('scope=?'); params.push(filter.scope);}
if (filter.scopeId!== undefined) { where.push('scope_id=?'); params.push(filter.scopeId);}
const sql = `SELECT * FROM entity_aliases ${where.length? `WHERE ${where.join(' AND ')}`: ''}
ORDER BY created_ms ASC, id ASC LIMIT?`;
return db.all<AliasRow>(sql,...params, limit).map(toAlias);
}

/** 待确认列表：pending 别名 + pending 实体（有界）。 */
export function listPendingAliases(
db: DbAdapter,
filter: { scope?: string; scopeId?: string; limit?: number} = {},
): { aliases: AliasView[]; entities: EntityView[]} {
const limit = boundedLimit(filter.limit, 100, 1000);
const aliases = listAliases(db, { status: 'pending', scope: filter.scope, scopeId: filter.scopeId, limit});
const entities = listEntities(db, { status: 'pending', scope: filter.scope, scopeId: filter.scopeId, limit});
return { aliases, entities};
}

function mustAlias(db: DbAdapter, aliasId: string): AliasRow {
const row = db.get<AliasRow>('SELECT * FROM entity_aliases WHERE id=?', aliasId);
if (row === undefined) throw new UmcmError('NOT_FOUND', `别名不存在: ${aliasId}`);
return row;
}
function mustEntity(db: DbAdapter, entityId: string): EntityRow {
const row = db.get<EntityRow>('SELECT * FROM entities WHERE id=?', entityId);
if (row === undefined) throw new UmcmError('NOT_FOUND', `实体不存在: ${entityId}`);
return row;
}

/** 确认待确认别名：升级为 confirmed_candidate（原来源留痕），实体待确认时一并确认。 */
export function confirmAlias(db: DbAdapter, aliasId: string, opts: ActorOpts = {}): AliasView {
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const alias = mustAlias(db, aliasId);
if (alias.status!== 'pending') {
throw new UmcmError('OPERATION_CONFLICT', `别名状态 ${alias.status} 不可确认`);
}
const entity = mustEntity(db, alias.entity_id);
if (entity.status === 'rejected' || entity.status === 'revoked') {
throw new UmcmError('OPERATION_CONFLICT', `实体已 ${entity.status}，不得确认别名`);
}
const detail = {
...withSupports(parseDetail(alias.detail_json), [
...rowSupports(alias),
supportOf('confirmed_candidate', {}, now),
]),
confirmedFromSourceKind: alias.source_kind,
};
db.run(
`UPDATE entity_aliases SET status='active', certainty='confirmed', source_kind='confirmed_candidate',
decided_ms=?, decided_by=?, updated_ms=?, detail_json=? WHERE id=?`,
now, actor, now, JSON.stringify(detail), aliasId,
);
if (entity.status === 'pending') {
const eDetail = {
...withSupports(parseDetail(entity.detail_json), [
...rowSupports(entity),
supportOf('confirmed_candidate', {}, now),
]),
confirmedFromSourceKind: entity.source_kind,
};
db.run(
`UPDATE entities SET status='active', certainty='confirmed', source_kind='confirmed_candidate',
decided_ms=?, decided_by=?, updated_ms=?, detail_json=? WHERE id=?`,
now, actor, now, JSON.stringify(eDetail), entity.id,
);
lifecycle(db, entity.id, null, 'confirmed', actor, now, { viaAliasId: aliasId});
}
lifecycle(db, entity.id, aliasId, 'alias_confirmed', actor, now, { reason: opts.reason?? null});
const row = mustAlias(db, aliasId);
detectAliasConflict(db, row, actor, now);
bumpEntityRevision(db);
return toAlias(row);
});
}

export function rejectAlias(db: DbAdapter, aliasId: string, opts: ActorOpts = {}): AliasView {
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const alias = mustAlias(db, aliasId);
if (alias.status!== 'pending') {
throw new UmcmError('OPERATION_CONFLICT', `别名状态 ${alias.status} 不可拒绝（active 请撤销）`);
}
db.run(
`UPDATE entity_aliases SET status='rejected', decided_ms=?, decided_by=?, updated_ms=? WHERE id=?`,
now, actor, now, aliasId,
);
lifecycle(db, alias.entity_id, aliasId, 'alias_rejected', actor, now, { reason: opts.reason?? null});
return toAlias(mustAlias(db, aliasId));
});
}

/** 撤销别名：失效不影响当前检索之外的任何数据，历史仍可查；不删记忆不改事件。 */
export function revokeAlias(db: DbAdapter, aliasId: string, opts: ActorOpts = {}): AliasView {
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const alias = mustAlias(db, aliasId);
if (alias.status === 'revoked' || alias.status === 'rejected') {
throw new UmcmError('OPERATION_CONFLICT', `别名状态 ${alias.status} 不可撤销`);
}
db.run(
`UPDATE entity_aliases SET status='revoked', revoked_ms=?, revoke_reason=?, updated_ms=? WHERE id=?`,
now, opts.reason?? 'revoked', now, aliasId,
);
lifecycle(db, alias.entity_id, aliasId, 'alias_revoked', actor, now, { reason: opts.reason?? null});
if (alias.status === 'active') bumpEntityRevision(db);
return toAlias(mustAlias(db, aliasId));
});
}

/** 纠正别名：旧别名撤销，新别名以 supersedes 链指向旧行；可同时纠正目标实体。 */
export function correctAlias(
db: DbAdapter, aliasId: string,
input: { aliasText?: string; entityId?: string; sourceKind?: EntitySourceKind; sourceRef?: string | null},
opts: ActorOpts = {},
): AliasView {
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const old = mustAlias(db, aliasId);
if (old.status === 'revoked' || old.status === 'rejected') {
throw new UmcmError('OPERATION_CONFLICT', `别名状态 ${old.status} 不可纠正`);
}
const targetEntityId = input.entityId?? old.entity_id;
const entity = mustEntity(db, targetEntityId);
if (entity.status === 'rejected' || entity.status === 'revoked') {
throw new UmcmError('OPERATION_CONFLICT', `目标实体已 ${entity.status}`);
}
const aliasText = assertName(input.aliasText?? old.alias_text, 'aliasText');
const sourceKind = assertSourceKind(input.sourceKind?? 'user_declared');
const q = qualify(db, { sourceKind});
db.run(
`UPDATE entity_aliases SET status='revoked', revoked_ms=?, revoke_reason='corrected', updated_ms=? WHERE id=?`,
now, now, aliasId,
);
lifecycle(db, old.entity_id, aliasId, 'corrected', actor, now,
{ toEntityId: targetEntityId, aliasText, reason: opts.reason?? null});
const status = entity.status === 'pending'? 'pending': q.status;
const row = insertAliasRow(db, {
entityId: targetEntityId, aliasText,
scope: { scope: old.scope as EntityScopeKind, scopeId: old.scope_id},
status, certainty: q.certainty, sourceKind,
sourceRef: input.sourceRef?? old.source_ref,
validFromMs: old.valid_from_ms, validToMs: old.valid_to_ms,
supersedesAliasId: aliasId, actor, now,
});
bumpEntityRevision(db);
return toAlias(row);
});
}

export function confirmEntity(db: DbAdapter, entityId: string, opts: ActorOpts = {}): EntityView {
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const entity = mustEntity(db, entityId);
if (entity.status!== 'pending') {
throw new UmcmError('OPERATION_CONFLICT', `实体状态 ${entity.status} 不可确认`);
}
const detail = {
...withSupports(parseDetail(entity.detail_json), [
...rowSupports(entity),
supportOf('confirmed_candidate', {}, now),
]),
confirmedFromSourceKind: entity.source_kind,
};
db.run(
`UPDATE entities SET status='active', certainty='confirmed', source_kind='confirmed_candidate',
decided_ms=?, decided_by=?, updated_ms=?, detail_json=? WHERE id=?`,
now, actor, now, JSON.stringify(detail), entityId,
);
lifecycle(db, entityId, null, 'confirmed', actor, now, { reason: opts.reason?? null});
// 规范名别名随实体确认启用；其余待确认别名仍逐条确认。
const canonical = db.get<AliasRow>(
`SELECT * FROM entity_aliases WHERE entity_id=? AND alias_norm=? AND status='pending' ORDER BY created_ms ASC LIMIT 1`,
entityId, entity.canonical_norm,
);
if (canonical!== undefined) confirmAlias(db, canonical.id, opts);
else bumpEntityRevision(db);
return getEntity(db, entityId) as EntityView;
});
}

export function rejectEntity(db: DbAdapter, entityId: string, opts: ActorOpts = {}): EntityView {
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const entity = mustEntity(db, entityId);
if (entity.status!== 'pending') {
throw new UmcmError('OPERATION_CONFLICT', `实体状态 ${entity.status} 不可拒绝（active 请撤销）`);
}
db.run(
`UPDATE entities SET status='rejected', decided_ms=?, decided_by=?, updated_ms=? WHERE id=?`,
now, actor, now, entityId,
);
db.run(
`UPDATE entity_aliases SET status='rejected', decided_ms=?, decided_by=?, updated_ms=?
WHERE entity_id=? AND status='pending'`,
now, actor, now, entityId,
);
lifecycle(db, entityId, null, 'rejected', actor, now, { reason: opts.reason?? null});
return getEntity(db, entityId) as EntityView;
});
}

/** 撤销实体及其未终结别名；不删记忆、不改原始事件，历史仍可查。 */
export function revokeEntity(db: DbAdapter, entityId: string, opts: ActorOpts = {}): EntityView {
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const entity = mustEntity(db, entityId);
if (entity.status === 'revoked' || entity.status === 'rejected') {
throw new UmcmError('OPERATION_CONFLICT', `实体状态 ${entity.status} 不可撤销`);
}
db.run(
`UPDATE entity_aliases SET status='revoked', revoked_ms=?, revoke_reason=?, updated_ms=?
WHERE entity_id=? AND status IN ('active','pending')`,
now, opts.reason?? 'entity_revoked', now, entityId,
);
db.run(
`UPDATE entities SET status='revoked', revoked_ms=?, revoke_reason=?, updated_ms=? WHERE id=?`,
now, opts.reason?? 'revoked', now, entityId,
);
lifecycle(db, entityId, null, 'revoked', actor, now, { reason: opts.reason?? null});
if (entity.status === 'active') bumpEntityRevision(db);
try {
  const { propagateObservationChange } = require('./observation') as typeof import('./observation');
  const { Store } = require('./store') as typeof import('./store');
  propagateObservationChange(db, new Store(db), {
    entityIds: [entityId], reason: 'entity_changed', nowMs: now, hardInvalidate: true,
  });
} catch { /* 旧库跳过 */ }
return getEntity(db, entityId) as EntityView;
});
}

/**
* 名称变化：旧规范名降为带有效区间 [.., now) 的别名（历史消歧仍可命中，
* 当前检索不再命中），新规范名登记为 active 别名。实体 id 不变。
*/
export function renameEntity(
db: DbAdapter, entityId: string, input: { canonicalName: string; sourceKind?: EntitySourceKind},
opts: ActorOpts = {},
): EntityView {
const newName = assertName(input.canonicalName, 'canonicalName');
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const entity = mustEntity(db, entityId);
if (entity.status!== 'active' && entity.status!== 'pending') {
throw new UmcmError('OPERATION_CONFLICT', `实体状态 ${entity.status} 不可改名`);
}
const newNorm = normalizeAliasName(newName);
// R08：同名改名无操作，不得覆写有效区间。
if (newNorm === entity.canonical_norm) return getEntity(db, entityId) as EntityView;
const sourceKind = assertSourceKind(input.sourceKind?? 'user_declared');
const q = qualify(db, { sourceKind});
// R15 预判定（任何变异之前）：active 实体不得以低资格来源改名——那会制造
// pending 规范名、两名均不可检索。证据不足明确冲突且不留中间状态；
// pending 实体改名保持 pending，confirmEntity 时激活规范名。
if (entity.status === 'active' && q.status !== 'active') {
throw new UmcmError('OPERATION_CONFLICT',
`改名来源资格不足（${q.reason}），不得把 active 实体改名为待确认名称`);
}
const scope: EntityScope = { scope: entity.scope as EntityScopeKind, scopeId: entity.scope_id};
// R08：旧规范名（仅实体作用域行，不误关其他作用域同名行）转区间关闭历史行。
const oldRows = db.all<AliasRow>(
`SELECT * FROM entity_aliases WHERE entity_id=? AND alias_norm=? AND scope=? AND scope_id=?
AND status IN ('active','pending')`,
entityId, entity.canonical_norm, scope.scope, scope.scopeId,
);
for (const row of oldRows) {
// 时钟回拨/未来生效旧名：关闭时点不晚于生效时点会违反区间约束，
// 明确冲突而非写坏区间（事务回滚，两名状态不变）。
if (row.valid_from_ms !== null && row.valid_from_ms >= now
&& (row.valid_to_ms === null || row.valid_to_ms > now)) {
throw new UmcmError('OPERATION_CONFLICT', '改名时点早于旧规范名生效时点，拒绝改名');
}
if (row.valid_to_ms !== null && row.valid_to_ms <= now) closeAliasInterval(db, row, row.valid_to_ms, now);
else closeAliasInterval(db, row, now, now);
}
db.run(
'UPDATE entities SET canonical_name=?, canonical_norm=?, updated_ms=? WHERE id=?',
newName, newNorm, now, entityId,
);
const existingNew = db.get<AliasRow>(
`SELECT * FROM entity_aliases WHERE entity_id=? AND alias_norm=? AND scope=? AND scope_id=?
AND status IN ('active','pending')`,
entityId, newNorm, scope.scope, scope.scopeId,
);
let targetRow: AliasRow;
if (existingNew !== undefined && existingNew.valid_to_ms !== null && existingNew.valid_to_ms <= now) {
// 目标名旧区间保留为历史行，新区间另插（A→B→A 不丢首次区间）。
closeAliasInterval(db, existingNew, existingNew.valid_to_ms, now);
}
if (existingNew === undefined || (existingNew.valid_to_ms !== null && existingNew.valid_to_ms <= now)) {
// 不存在 / 仅 revoked·rejected / 已过期：新登记规范名行。
targetRow = insertAliasRow(db, {
entityId, aliasText: newName, scope,
status: entity.status === 'pending'? 'pending': q.status,
certainty: q.certainty, sourceKind, validFromMs: now, actor, now,
});
} else {
// R15：目标名已有 active/pending 行必须完整推进状态，不得只追加 support。
// 区间规范化：valid_from 未来值拉到改名时点（改名断言「现在叫这个名」），
// 既有历史起点保留；valid_to 清除，避免规范名在到期时静默再次不可检索。
const supports = rowSupports(existingNew);
const support = supportOf(sourceKind, {}, now);
const nextSupports = supports.some((x) => sameSupport(x, support)) ? supports : [...supports, support];
const validFrom = existingNew.valid_from_ms !== null && existingNew.valid_from_ms <= now
? existingNew.valid_from_ms : now;
if (existingNew.status === 'pending' && entity.status === 'active') {
// 镜像 confirmAlias：pending 目标经正式改名确认升级，冲突随之表达。
const detail = {
...withSupports(parseDetail(existingNew.detail_json), [
...nextSupports, supportOf('confirmed_candidate', {}, now),
]),
confirmedFromSourceKind: existingNew.source_kind,
};
db.run(
`UPDATE entity_aliases SET status='active', certainty='confirmed', source_kind='confirmed_candidate',
decided_ms=?, decided_by=?, valid_from_ms=?, valid_to_ms=NULL, detail_json=?, updated_ms=? WHERE id=?`,
now, actor, validFrom, JSON.stringify(detail), now, existingNew.id,
);
lifecycle(db, entityId, existingNew.id, 'alias_confirmed', actor, now,
{ viaRename: true, from: entity.canonical_name, to: newName });
} else {
db.run(
'UPDATE entity_aliases SET detail_json=?, valid_from_ms=?, valid_to_ms=NULL, updated_ms=? WHERE id=?',
JSON.stringify(withSupports(parseDetail(existingNew.detail_json), nextSupports)),
validFrom, now, existingNew.id,
);
}
targetRow = mustAlias(db, existingNew.id);
if (targetRow.status === 'active') detectAliasConflict(db, targetRow, actor, now);
}
lifecycle(db, entityId, null, 'renamed', actor, now,
{ from: entity.canonical_name, to: newName, reason: opts.reason?? null});
// R15 后置断言（事务内）：active 实体必须有覆盖 now 的 active 规范名别名，
// pending 实体必须有 pending 规范名别名；不满足抛错整事务回滚。
const canonicalRow = db.get<AliasRow>(
`SELECT * FROM entity_aliases WHERE entity_id=? AND alias_norm=? AND scope=? AND scope_id=?
AND status=? AND (valid_from_ms IS NULL OR valid_from_ms<=?)
AND (valid_to_ms IS NULL OR valid_to_ms>?)`,
entityId, newNorm, scope.scope, scope.scopeId,
entity.status === 'active' ? 'active' : 'pending', now, now,
);
if (canonicalRow === undefined) {
throw new UmcmError('OPERATION_CONFLICT', '改名后规范名别名未处于可用状态，已回滚');
}
if (entity.status === 'active') bumpEntityRevision(db);
return getEntity(db, entityId) as EntityView;
});
}


/* ------------------------------ 消歧 ------------------------------ */

type CandidateRow = {
alias_id: string; alias_text: string; alias_norm: string; alias_status: string;
certainty: string; source_kind: string; scope: string; scope_id: string;
valid_from_ms: number | null; valid_to_ms: number | null;
entity_id: string; entity_key: string; canonical_name: string; entity_type: string;
entity_status: string; entity_scope: string; entity_scope_id: string;
};

function visibleSql(scope: EntityScope | undefined, allScopes: boolean, alias: string): { sql: string; params: string[]} {
if (allScopes) return { sql: '1=1', params: []};
if (scope === undefined) {
return { sql: `${alias}.scope='global'`, params: []};
}
return {
sql: `(${alias}.scope='global' OR (${alias}.scope=? AND ${alias}.scope_id=?))`,
params: [scope.scope, scope.scopeId],
};
}

function candidateScore(r: CandidateRow, scope: EntityScope | undefined): number {
let score = r.certainty === 'confirmed'? 100: r.certainty === 'probable'? 60: r.certainty === 'candidate'? 30: 10;
if (r.alias_status === 'pending') score -= 40;
if (scope!== undefined && r.scope === scope.scope && r.scope_id === scope.scopeId) score += 30;
else if (r.scope === 'global') score += 10;
if (r.source_kind === 'user_declared' || r.source_kind === 'confirmed_candidate') score += 10;
return score;
}

function toCandidate(r: CandidateRow, scope: EntityScope | undefined, reason: string): EntityCandidate {
return {
entityId: r.entity_id, entityKey: r.entity_key, canonicalName: r.canonical_name,
entityType: r.entity_type as EntityType, aliasId: r.alias_id, aliasText: r.alias_text,
aliasNorm: r.alias_norm, status: r.alias_status as EntityStatus,
certainty: r.certainty as EntityCertainty, sourceKind: r.source_kind as EntitySourceKind,
scope: r.scope as EntityScopeKind, scopeId: r.scope_id,
score: candidateScore(r, scope), reason,
};
}

function loadCandidates(
db: DbAdapter, scope: EntityScope | undefined, opts: ResolveOpts, aliasNorm?: string,
): CandidateRow[] {
return loadCandidatesByNorms(db, scope, opts, aliasNorm === undefined ? undefined : [aliasNorm]);
}

/**
* S5-M3.2 F02 索引化候选加载：按 alias_norm 精确集合查
* idx_entity_alias_norm，不再全载可见别名后截断（旧默认5000/上限20000
* 在10万别名时使文本消歧 mentions=0、扩展为空、诊断漏检）。
* norms=undefined 仅保留给内部全量有界场景的兼容签名，生产路径不再使用；
* 传入空集合直接返回空，不发查询。
*/
function loadCandidatesByNorms(
db: DbAdapter, scope: EntityScope | undefined, opts: ResolveOpts, norms?: string[],
): CandidateRow[] {
if (norms !== undefined && norms.length === 0) return [];
const atMs = opts.atMs?? Date.now();
const aliasVis = visibleSql(scope, opts.allScopes === true, 'a');
const entityVis = visibleSql(scope, opts.allScopes === true, 'e');
const statuses = opts.includePending === true? "('active','pending')": "('active')";
const baseWhere = [
// R08：区间关闭历史行在区间覆盖 atMs 时参与历史消歧；当前时刻靠区间过滤排除。
`(a.status IN ${statuses} OR (a.status='revoked' AND a.revoke_reason='renamed_interval_closed'
AND COALESCE(json_extract(a.detail_json,'$.intervalClosedFromStatus'),'active') IN ${statuses}))`,
`e.status IN ${statuses}`,
aliasVis.sql, entityVis.sql,
'(a.valid_from_ms IS NULL OR a.valid_from_ms<=?)',
'(a.valid_to_ms IS NULL OR a.valid_to_ms>?)',
// R17：别名有效期 = 别名区间 ∩ 所属实体区间，普通别名不得延长实体生命周期；
// 历史 atMs 在实体区间内仍命中（与区间关闭历史行取交集）。
'(e.valid_from_ms IS NULL OR e.valid_from_ms<=?)',
'(e.valid_to_ms IS NULL OR e.valid_to_ms>?)',
];
const baseParams: (string | number)[] = [...aliasVis.params,...entityVis.params, atMs, atMs, atMs, atMs];
const select = `SELECT a.id AS alias_id, a.alias_text, a.alias_norm,
CASE WHEN a.status='revoked' AND a.revoke_reason='renamed_interval_closed'
THEN COALESCE(json_extract(a.detail_json,'$.intervalClosedFromStatus'),'active')
ELSE a.status END AS alias_status, a.certainty,
a.source_kind, a.scope, a.scope_id, a.valid_from_ms, a.valid_to_ms,
e.id AS entity_id, e.entity_key, e.canonical_name, e.entity_type,
e.status AS entity_status, e.scope AS entity_scope, e.scope_id AS entity_scope_id
FROM entity_aliases a JOIN entities e ON e.id=a.entity_id`;
const order = 'ORDER BY length(a.alias_norm) DESC, a.alias_norm ASC, e.id ASC';
if (norms === undefined) {
const limit = boundedLimit(opts.limit, 5000, 20000);
return db.all<CandidateRow>(`${select} WHERE ${baseWhere.join(' AND ')} ${order} LIMIT?`, ...baseParams, limit);
}
const out: CandidateRow[] = [];
const seen = new Set<string>();
for (let i = 0; i < norms.length; i += 400) {
const chunk = norms.slice(i, i + 400);
const rows = db.all<CandidateRow>(
`${select} WHERE ${baseWhere.join(' AND ')} AND a.alias_norm IN (${chunk.map(() => '?').join(',')}) ${order}`,
...baseParams, ...chunk,
);
for (const r of rows) {
if (!seen.has(r.alias_id)) { seen.add(r.alias_id); out.push(r); }
}
}
out.sort((a, b) => b.alias_norm.length - a.alias_norm.length
|| a.alias_norm.localeCompare(b.alias_norm) || a.entity_id.localeCompare(b.entity_id));
const limit = boundedLimit(opts.limit, 5000, 20000);
return out.slice(0, limit);
}

/**
* 文本候选词生成（索引化消歧的查询侧）：规范化文本的全部子串（长度上限
* 40 且受总预算约束，超长文本自动收窄窗口并在报告中登记限制），外加
* 去空格变体与 ASCII 词内插空格变体（覆盖 "dshgo" <-> "dsh go"）。
* 候选词只用于 alias_norm 索引精确查询，命中后仍走原有 span/词边界/
* 最长优先逻辑，语义不变；未登记名不产生候选行（不臆测）。
*/
function candidateNormsForText(normalizedText: string): string[] {
const n = normalizedText.length;
if (n === 0) return [];
const budget = 60_000;
const maxLen = Math.max(1, Math.min(40, Math.floor(budget / n)));
const norms = new Set<string>();
const edgeTrim = /^[\s"'“”‘’《》〈〉()[\]{}]|[\s"'“”‘’《》〈〉()[\]{}]$/;
for (let start = 0; start < n; start += 1) {
const first = normalizedText[start] as string;
if (first === ' ') continue;
const endMax = Math.min(n, start + maxLen);
for (let end = start + 1; end <= endMax; end += 1) {
const sub = normalizedText.slice(start, end);
if (edgeTrim.test(sub)) continue;
norms.add(sub);
if (sub.includes(' ')) norms.add(sub.replace(/ /g, ''));
}
}
// ASCII 连续词插空格变体：别名含空格而文本连写时仍可索引命中。
for (const token of normalizedText.split(/[^a-z0-9]+/)) {
if (token.length < 2 || token.length > 32) continue;
for (let i = 1; i < token.length; i += 1) {
norms.add(`${token.slice(0, i)} ${token.slice(i)}`);
for (let j = i + 1; j < token.length; j += 1) {
norms.add(`${token.slice(0, i)} ${token.slice(i, j)} ${token.slice(j)}`);
}
}
}
return [...norms];
}

function summarize(candidates: EntityCandidate[]): { ambiguous: boolean; uncertain: boolean; chosenEntityId: string | null} {
const entityIds = [...new Set(candidates.map((c) => c.entityId))];
const ambiguous = entityIds.length > 1;
const top = candidates[0];
const uncertain = ambiguous || top === undefined ||
top.status!== 'active' || top.certainty!== 'confirmed';
const chosenEntityId =!ambiguous && top!== undefined &&
top.status === 'active' && top.certainty === 'confirmed'? top.entityId: null;
return { ambiguous, uncertain, chosenEntityId};
}

/**
* 单名消歧：同名多候选全部返回，歧义时 chosenEntityId=null。
* 无作用域只看 global（防跨作用域泄漏）；allScopes 仅 owner 诊断。
*/
export function resolveAliasName(
db: DbAdapter, name: string, scope?: EntityScope, opts: ResolveOpts = {},
): AliasResolution {
const aliasNorm = normalizeAliasName(assertName(name, 'name'));
const checkedScope = scope === undefined? undefined: assertEntityScope(scope.scope, scope.scopeId);
const rows = loadCandidates(db, checkedScope, opts, aliasNorm);
const candidates = rows
.map((r) => toCandidate(r, checkedScope, 'alias_norm_exact'))
.sort((a, b) => b.score - a.score || a.entityId.localeCompare(b.entityId));
// 同一实体多行（不同作用域别名）只保留最高分一行。
const deduped: EntityCandidate[] = [];
for (const c of candidates) {
if (!deduped.some((d) => d.entityId === c.entityId)) deduped.push(c);
}
return { name, aliasNorm, candidates: deduped,...summarize(deduped)};
}

const ASCII_ALNUM = /[a-z0-9]/;

/**
* 文本提及消歧（协调者整合入口）：
* resolveEntitiesForText(db, text, scope?, opts?) -> TextEntityResolution
* - 仅 active 实体/别名参与当前消歧（includePending 时待确认以 candidate 出现）；
* - ASCII 别名要求词边界（golang 中的 go 不命中），CJK 子串命中；
* - "DSH Go" 同时匹配 "dsh go" 与 "dshgo" 两种写法；
* - 最长优先抑制重叠短别名，但同 span 多实体全部保留并标 ambiguous；
* - 未见名不产生提及（不臆测新实体）。
*/
export function resolveEntitiesForText(
db: DbAdapter, text: string, scope?: EntityScope, opts: ResolveOpts = {},
): TextEntityResolution {
if (typeof text!== 'string' || text.length > 200_000) throw invalid('text 非法或过长');
const checkedScope = scope === undefined? undefined: assertEntityScope(scope.scope, scope.scopeId);
const normalizedText = text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
const rows = loadCandidatesByNorms(db, checkedScope, opts, candidateNormsForText(normalizedText));
type Match = { start: number; end: number; row: CandidateRow};
const matches: Match[] = [];
for (const row of rows) {
const variants = new Set([row.alias_norm, row.alias_norm.replace(/ /g, '')]);
for (const variant of variants) {
if (variant.length === 0) continue;
let from = 0;
for (;;) {
const at = normalizedText.indexOf(variant, from);
if (at < 0) break;
const end = at + variant.length;
const before = at > 0? normalizedText[at - 1]: undefined;
const after = end < normalizedText.length? normalizedText[end]: undefined;
const firstAscii = ASCII_ALNUM.test(variant[0] as string);
const lastAscii = ASCII_ALNUM.test(variant[variant.length - 1] as string);
const boundaryOk = (!firstAscii || before === undefined ||!ASCII_ALNUM.test(before)) &&
(!lastAscii || after === undefined ||!ASCII_ALNUM.test(after));
if (boundaryOk) matches.push({ start: at, end, row});
from = at + 1;
}
}
}
// 最长优先接受；与已接受 span 重叠的短匹配抑制，同 span 全部保留（歧义）。
matches.sort((a, b) => (b.end - b.start) - (a.end - a.start) || a.start - b.start ||
a.row.entity_id.localeCompare(b.row.entity_id));
const accepted: Match[] = [];
for (const m of matches) {
const overlaps = accepted.some((a) =>
m.start < a.end && a.start < m.end &&!(m.start === a.start && m.end === a.end));
if (overlaps) continue;
if (accepted.some((a) => a.start === m.start && a.end === m.end && a.row.entity_id === m.row.entity_id)) continue;
accepted.push(m);
}
const bySpan = new Map<string, Match[]>();
for (const m of accepted) {
const key = `${m.start}:${m.end}`;
bySpan.set(key, [...(bySpan.get(key)?? []), m]);
}
const mentions: TextMention[] = [...bySpan.values()]
.sort((a, b) => (a[0] as Match).start - (b[0] as Match).start)
.map((group) => {
const first = group[0] as Match;
const candidates = group
.map((m) => toCandidate(m.row, checkedScope, 'text_mention'))
.sort((a, b) => b.score - a.score || a.entityId.localeCompare(b.entityId));
return {
aliasText: normalizedText.slice(first.start, first.end),
aliasNorm: first.row.alias_norm,
start: first.start, end: first.end,
candidates,...summarize(candidates),
};
});
return {
normalizedText, mentions,
ambiguous: mentions.some((m) => m.ambiguous),
uncertain: mentions.some((m) => m.uncertain),
};
}

/**
* 检索扩展候选词（协调者整合入口）：
* entityCandidateTerms(db, scope?, opts?) -> string[]
* 仅 active 实体/别名且有效区间覆盖当前；待确认/推测/撤销一律不进扩展。
*/
export function entityCandidateTerms(
db: DbAdapter, scope?: EntityScope, opts: ResolveOpts = {},
): string[] {
const checkedScope = scope === undefined? undefined: assertEntityScope(scope.scope, scope.scopeId);
const limit = boundedLimit(opts.limit, 200, 1000);
const atMs = opts.atMs?? Date.now();
const aliasVis = visibleSql(checkedScope, opts.allScopes === true, 'a');
const entityVis = visibleSql(checkedScope, opts.allScopes === true, 'e');
// S5-M3.2 F02：有界 SQL 直接取词，不全载别名表；别名与规范名各取
// limit 行合并去重后排序截断（10万别名时不再被20000上限截断漏词，
// 返回集合为按 alias_norm 序的有界样本，语义为候选词提示而非全集）。
const aliasRows = db.all<{ norm: string; text: string }>(
`SELECT a.alias_norm AS norm, MIN(a.alias_text) AS text
FROM entity_aliases a JOIN entities e ON e.id=a.entity_id
WHERE a.status='active' AND e.status='active' AND ${aliasVis.sql} AND ${entityVis.sql}
AND (a.valid_from_ms IS NULL OR a.valid_from_ms<=?) AND (a.valid_to_ms IS NULL OR a.valid_to_ms>?)
AND (e.valid_from_ms IS NULL OR e.valid_from_ms<=?) AND (e.valid_to_ms IS NULL OR e.valid_to_ms>?)
GROUP BY a.alias_norm ORDER BY a.alias_norm ASC LIMIT?`,
...aliasVis.params, ...entityVis.params, atMs, atMs, atMs, atMs, limit,
);
const canonRows = db.all<{ norm: string; text: string }>(
`SELECT e.canonical_norm AS norm, MIN(e.canonical_name) AS text
FROM entities e JOIN entity_aliases a ON a.entity_id=e.id
WHERE a.status='active' AND e.status='active' AND ${aliasVis.sql} AND ${entityVis.sql}
AND a.alias_norm=e.canonical_norm
AND (a.valid_from_ms IS NULL OR a.valid_from_ms<=?) AND (a.valid_to_ms IS NULL OR a.valid_to_ms>?)
AND (e.valid_from_ms IS NULL OR e.valid_from_ms<=?) AND (e.valid_to_ms IS NULL OR e.valid_to_ms>?)
GROUP BY e.canonical_norm ORDER BY e.canonical_norm ASC LIMIT?`,
...aliasVis.params, ...entityVis.params, atMs, atMs, atMs, atMs, limit,
);
const byNorm = new Map<string, string>();
for (const r of [...aliasRows, ...canonRows]) {
if (!byNorm.has(r.norm)) byNorm.set(r.norm, r.text);
}
return [...byNorm.values()].sort((a, b) => a.localeCompare(b)).slice(0, limit);
}

/** 文本提及的扩展词：命中实体的其他 active 别名+规范名；歧义时含全部候选并标 ambiguous。 */
export function expansionTermsForText(
db: DbAdapter, text: string, scope?: EntityScope, opts: ResolveOpts = {},
): { terms: string[]; ambiguous: boolean; uncertain: boolean; mentions: TextMention[]} {
const resolution = resolveEntitiesForText(db, text, scope, opts);
const limit = boundedLimit(opts.limit, 64, 1000);
const terms = new Map<string, string>();
const entityIds = [...new Set(resolution.mentions.flatMap((m) => m.candidates.map((c) => c.entityId)))];
for (const entityId of entityIds) {
const entity = getEntity(db, entityId);
const atMs = opts.atMs?? Date.now();
// R17：实体区间不覆盖 atMs 时其别名一律不进扩展（纵深防御，与消歧层一致）。
if (entity !== undefined
&& ((entity.validFromMs !== null && entity.validFromMs > atMs)
|| (entity.validToMs !== null && entity.validToMs <= atMs))) continue;
const covering = listAliases(db, { entityId, status: 'active', limit: 200})
.filter((alias) => (alias.validFromMs === null || alias.validFromMs <= atMs)
&& (alias.validToMs === null || alias.validToMs > atMs));
// 规范名只在当前有效时进扩展；历史时点不得泄入现名。
if (entity!== undefined && covering.some((a) => a.aliasNorm === entity.canonicalNorm)) {
terms.set(entity.canonicalNorm, entity.canonicalName);
}
for (const alias of covering) {
if (!terms.has(alias.aliasNorm)) terms.set(alias.aliasNorm, alias.aliasText);
}
}
return {
terms: [...terms.values()].sort((a, b) => a.localeCompare(b)).slice(0, limit),
ambiguous: resolution.ambiguous, uncertain: resolution.uncertain, mentions: resolution.mentions,
};
}

/** 实体相同不代表事实相同：本层只判身份关系，事实等价恒 not_determined。 */
export function assessEntityPair(
db: DbAdapter, idA: string, idB: string,
): { sameEntity: boolean; relation: 'same' | 'different' | 'unknown'; factEquality: 'not_determined_by_entity'} {
const a = getEntity(db, idA);
const b = getEntity(db, idB);
if (a === undefined || b === undefined) {
return { sameEntity: false, relation: 'unknown', factEquality: 'not_determined_by_entity'};
}
const rootOf = (e: EntityView): string => {
let cur = e;
for (let i = 0; i < 16 && cur.mergedIntoId!== null; i += 1) {
const next = getEntity(db, cur.mergedIntoId);
if (next === undefined) break;
cur = next;
}
return cur.entityId;
};
const same = rootOf(a) === rootOf(b);
return { sameEntity: same, relation: same? 'same': 'different', factEquality: 'not_determined_by_entity'};
}

/* ------------------------------ 历史 / 来源 / 冲突 ------------------------------ */

export function entityHistory(
db: DbAdapter, entityId: string, limit?: number,
): { entity: EntityView; aliases: AliasView[]; events: Record<string, unknown>[]} {
const entity = getEntity(db, entityId);
if (entity === undefined) throw new UmcmError('NOT_FOUND', `实体不存在: ${entityId}`);
const bounded = boundedLimit(limit, 200, 1000);
const events = db.all<Record<string, unknown>>(
'SELECT * FROM entity_lifecycle_events WHERE entity_id=? ORDER BY at_ms ASC, id ASC LIMIT?',
entityId, bounded,
).map((r) => ({
id: r.id, entityId: r.entity_id, aliasId: r.alias_id, eventKind: r.event_kind,
actor: r.actor, atMs: r.at_ms, detail: parseDetail(String(r.detail_json)),
}));
return { entity, aliases: listAliases(db, { entityId, limit: 1000}), events};
}

/** 查来源：实体与全部别名的来源引用、事件来源分类与独立性。 */
export function entitySources(db: DbAdapter, entityId: string): Record<string, unknown> {
const entity = getEntity(db, entityId);
if (entity === undefined) throw new UmcmError('NOT_FOUND', `实体不存在: ${entityId}`);
const describe = (sourceKind: string, sourceRef: string | null, eventId: number | null, memoryId: string | null, independent: boolean) => {
const cls = eventId === null? undefined: db.get<{ origin_kind: string; independent_of_recall: number; extract_eligible: number}>(
'SELECT origin_kind,independent_of_recall,extract_eligible FROM event_source_class WHERE event_id=?', eventId);
const eventExists = eventId === null? null:
db.get('SELECT id FROM events WHERE id=?', eventId)!== undefined;
return {
sourceKind, sourceRef, sourceEventId: eventId, sourceMemoryId: memoryId,
independentEvidence: independent,
eventOriginKind: cls?.origin_kind?? null,
eventIndependentOfRecall: cls === undefined? null: cls.independent_of_recall === 1,
sourceMissing: eventId!== null && eventExists === false,
};
};
return {
entityId,
entity: describe(entity.sourceKind, entity.sourceRef, entity.sourceEventId, entity.sourceMemoryId, entity.independentEvidence),
aliases: listAliases(db, { entityId, limit: 1000}).map((a) => ({
aliasId: a.aliasId, aliasText: a.aliasText, status: a.status,
...describe(a.sourceKind, a.sourceRef, a.sourceEventId, a.sourceMemoryId, a.independentEvidence),
})),
};
}

export type EntityConflictView = {
conflictId: string; kind: string; aliasNorm: string;
scope: string; scopeId: string; entityIds: string[]; aliasIds: string[];
status: string; firstSeenMs: number; lastSeenMs: number;
resolvedMs: number | null; resolvedBy: string | null; resolution: string | null; note: string | null;
};

function toConflict(r: Record<string, unknown>): EntityConflictView {
const arr = (v: unknown): string[] => {
try {
const parsed = JSON.parse(String(v)) as unknown;
return Array.isArray(parsed)? parsed.filter((x): x is string => typeof x === 'string'): [];
} catch { return [];}
};
return {
conflictId: String(r.id), kind: String(r.kind), aliasNorm: String(r.alias_norm),
scope: String(r.scope), scopeId: String(r.scope_id),
entityIds: arr(r.entity_ids_json), aliasIds: arr(r.alias_ids_json),
status: String(r.status), firstSeenMs: Number(r.first_seen_ms), lastSeenMs: Number(r.last_seen_ms),
resolvedMs: r.resolved_ms === null? null: Number(r.resolved_ms),
resolvedBy: r.resolved_by === null? null: String(r.resolved_by),
resolution: r.resolution === null? null: String(r.resolution),
note: r.note === null? null: String(r.note),
};
}

export function listEntityConflicts(
db: DbAdapter,
filter: { status?: string; scope?: string; scopeId?: string; limit?: number} = {},
): EntityConflictView[] {
const limit = boundedLimit(filter.limit, 100, 1000);
const where: string[] = [];
const params: (string | number)[] = [];
if (filter.status!== undefined) { where.push('status=?'); params.push(filter.status);}
if (filter.scope!== undefined) { where.push('scope=?'); params.push(filter.scope);}
if (filter.scopeId!== undefined) { where.push('scope_id=?'); params.push(filter.scopeId);}
return db.all<Record<string, unknown>>(
`SELECT * FROM entity_conflicts ${where.length? `WHERE ${where.join(' AND ')}`: ''}
ORDER BY last_seen_ms DESC, id ASC LIMIT?`,
...params, limit,
).map(toConflict);
}

export function resolveEntityConflict(
db: DbAdapter, conflictId: string,
input: { resolution: string; dismiss?: boolean; note?: string},
opts: ActorOpts = {},
): EntityConflictView {
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const row = db.get<Record<string, unknown>>('SELECT * FROM entity_conflicts WHERE id=?', conflictId);
if (row === undefined) throw new UmcmError('NOT_FOUND', `冲突不存在: ${conflictId}`);
if (row.status!== 'open') throw new UmcmError('OPERATION_CONFLICT', `冲突状态 ${String(row.status)} 不可处理`);
if (typeof input.resolution!== 'string' || input.resolution.length === 0 || input.resolution.length > 256) {
throw invalid('resolution 必填且不超过 256 字符');
}
db.run(
`UPDATE entity_conflicts SET status=?, resolved_ms=?, resolved_by=?, resolution=?, note=? WHERE id=?`,
input.dismiss === true? 'dismissed': 'resolved', now, actor, input.resolution,
input.note?? null, conflictId,
);
const view = toConflict(db.get<Record<string, unknown>>('SELECT * FROM entity_conflicts WHERE id=?', conflictId) as Record<string, unknown>);
for (const entityId of view.entityIds) {
if (getEntity(db, entityId)!== undefined) {
lifecycle(db, entityId, null, 'conflict_resolved', actor, now,
{ conflictId, resolution: input.resolution});
}
}
return view;
});
}

/**
* 冲突诊断：全量扫描 active 别名同名多实体（重表达冲突）、待确认积压、
* 来源缺失、已过期仍 active、active 实体无 active 别名。有界，不自动修复。
*/
export function diagnoseEntityConflicts(
db: DbAdapter, scope?: EntityScope, opts: ActorOpts & { limit?: number} = {},
): Record<string, unknown> {
const now = nowOf(opts);
const actor = actorOf(opts);
const limit = boundedLimit(opts.limit, 100, 1000);
const checkedScope = scope === undefined? undefined: assertEntityScope(scope.scope, scope.scopeId);
// S5-M3.2 F02：同名多实体由 SQL 按 alias_norm 分组判定（走
// idx_entity_alias_norm），不再全载20000行截断漏检；冲突表达逐组
// 分页处理全部歧义组，返回列表仍按 limit 有界并报告总数/截断标记。
const aliasVis = visibleSql(checkedScope, checkedScope === undefined, 'a');
const entityVis = visibleSql(checkedScope, checkedScope === undefined, 'e');
const ambiguousGroups = db.all<{ alias_norm: string; entity_ids: string }>(
`SELECT a.alias_norm AS alias_norm, GROUP_CONCAT(DISTINCT a.entity_id) AS entity_ids
FROM entity_aliases a JOIN entities e ON e.id=a.entity_id
WHERE a.status='active' AND e.status='active' AND ${aliasVis.sql} AND ${entityVis.sql}
AND (a.valid_from_ms IS NULL OR a.valid_from_ms<=?) AND (a.valid_to_ms IS NULL OR a.valid_to_ms>?)
AND (e.valid_from_ms IS NULL OR e.valid_from_ms<=?) AND (e.valid_to_ms IS NULL OR e.valid_to_ms>?)
GROUP BY a.alias_norm HAVING COUNT(DISTINCT a.entity_id) > 1
ORDER BY a.alias_norm ASC`,
...aliasVis.params, ...entityVis.params, now, now, now, now,
);
let expressed = 0;
db.transaction(() => {
for (const group of ambiguousGroups) {
const aliasRow = db.get<AliasRow>(
"SELECT * FROM entity_aliases WHERE alias_norm=? AND status='active' ORDER BY id ASC LIMIT 1",
group.alias_norm,
);
if (aliasRow !== undefined && detectAliasConflict(db, aliasRow, actor, now)!== null) expressed += 1;
}
});
const count = (sql: string,...params: (string | number)[]): number =>
Number(db.get<{ n: number}>(sql,...params)?.n?? 0);
return {
scope: checkedScope?? null,
ambiguousAliasNorms: ambiguousGroups.slice(0, limit).map((g) => ({
aliasNorm: g.alias_norm,
entityIds: [...new Set(g.entity_ids.split(','))].sort(),
})),
ambiguousAliasNormCount: ambiguousGroups.length,
ambiguousAliasNormsTruncated: ambiguousGroups.length > limit,
conflictsExpressed: expressed,
openConflicts: listEntityConflicts(db, { status: 'open', limit}),
pendingAliases: count("SELECT COUNT(*) n FROM entity_aliases WHERE status='pending'"),
pendingEntities: count("SELECT COUNT(*) n FROM entities WHERE status='pending'"),
expiredActiveAliases: count(
"SELECT COUNT(*) n FROM entity_aliases WHERE status='active' AND valid_to_ms IS NOT NULL AND valid_to_ms<=?", now),
activeEntitiesWithoutActiveAlias: count(
`SELECT COUNT(*) n FROM entities e WHERE e.status='active'
AND (e.valid_from_ms IS NULL OR e.valid_from_ms<=?) AND (e.valid_to_ms IS NULL OR e.valid_to_ms>?)
AND NOT EXISTS
(SELECT 1 FROM entity_aliases a WHERE a.entity_id=e.id AND a.status='active'
AND (a.valid_from_ms IS NULL OR a.valid_from_ms<=?) AND (a.valid_to_ms IS NULL OR a.valid_to_ms>?))`,
now, now, now, now),
expiredActiveEntities: count(
"SELECT COUNT(*) n FROM entities WHERE status='active' AND valid_to_ms IS NOT NULL AND valid_to_ms<=?", now),
aliasesWithMissingSourceEvent: count(
`SELECT COUNT(*) n FROM entity_aliases a WHERE a.source_ref LIKE 'event:%'
AND a.source_event_id IS NULL`),
};
}

/**
* 来源撤销：受影响别名撤销；实体无其他 active 别名时一并撤销；
* 写 source_revoked 冲突与 lifecycle。不删记忆、不改原始事件。
*/
export function revokeEntitySource(
db: DbAdapter,
input: { eventId?: number; memoryId?: string; sourceRef?: string},
opts: ActorOpts = {},
): { revokedAliasIds: string[]; revokedEntityIds: string[]; conflictIds: string[]} {
const selectors = [input.eventId!== undefined, input.memoryId!== undefined, input.sourceRef!== undefined]
.filter(Boolean).length;
if (selectors!== 1) throw invalid('eventId/memoryId/sourceRef 必须且只能给一个');
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const param = (input.eventId?? input.memoryId?? input.sourceRef) as string | number;
// 候选行：主列、sourceRef 确定格式、detail.supports 三处联结都查（R04），JS 精确过滤。
const refForms = input.eventId !== undefined ? [`event:${input.eventId}`]
: input.memoryId !== undefined ? [`memory:${input.memoryId}`] : [input.sourceRef as string];
const aliasCandidates = db.all<AliasRow>(
`SELECT * FROM entity_aliases WHERE status IN ('active','pending') AND (
source_event_id=? OR source_memory_id=? OR source_ref IN (${refForms.map(() => '?').join(',')})
OR detail_json LIKE ?)`,
input.eventId ?? -1, input.memoryId ?? '', ...refForms,
input.eventId !== undefined ? `%"eventId":${input.eventId}%`
: input.memoryId !== undefined ? `%"memoryId":"${input.memoryId}"%` : `%"ref":"${input.sourceRef}"%`,
);
const revokedAliasIds: string[] = [];
const conflictIds: string[] = [];
const affectedEntities = new Set<string>();
const aliasRevokedFor = new Set<string>();
let changed = false;
for (const alias of aliasCandidates) {
const supports = rowSupports(alias);
if (!supports.some((x) => supportMatchesSelector(x, input))) continue;
const remaining = supports.filter((x) => !supportMatchesSelector(x, input));
const legit = remaining.filter((x) => supportStillLegit(db, x));
affectedEntities.add(alias.entity_id);
if (legit.length > 0) {
// 有其他合法独立来源：只移除失效支持，别名保留。
db.run('UPDATE entity_aliases SET detail_json=?, updated_ms=? WHERE id=?',
JSON.stringify(withSupports(parseDetail(alias.detail_json), remaining)), now, alias.id);
lifecycle(db, alias.entity_id, alias.id, 'source_revoked', actor, now,
{ selector: String(param), retainedByIndependentSupport: true, reason: opts.reason?? null});
changed = true;
continue;
}
db.run(
`UPDATE entity_aliases SET status='revoked', revoked_ms=?, revoke_reason='source_revoked', updated_ms=?,
detail_json=? WHERE id=?`,
now, now, JSON.stringify(withSupports(parseDetail(alias.detail_json), remaining)), alias.id,
);
lifecycle(db, alias.entity_id, alias.id, 'source_revoked', actor, now,
{ selector: String(param), reason: opts.reason?? null});
revokedAliasIds.push(alias.id);
aliasRevokedFor.add(alias.entity_id);
changed = true;
const key = createHash('sha256')
.update(JSON.stringify(['source_revoked', alias.alias_norm, alias.scope, alias.scope_id, alias.entity_id, String(param)]))
.digest('hex');
const existing = db.get<{ id: string}>('SELECT id FROM entity_conflicts WHERE conflict_key=?', key);
if (existing === undefined) {
const id = `econf_${randomUUID()}`;
db.run(
`INSERT INTO entity_conflicts(id,conflict_key,kind,alias_norm,scope,scope_id,entity_ids_json,alias_ids_json,
status,first_seen_ms,last_seen_ms,note) VALUES(?,?, 'source_revoked',?,?,?,?,?, 'open',?,?,?)`,
id, key, alias.alias_norm, alias.scope, alias.scope_id,
JSON.stringify([alias.entity_id]), JSON.stringify([alias.id]), now, now,
'来源撤销，别名已失效；记忆与原始事件未改动',
);
conflictIds.push(id);
} else {
db.run('UPDATE entity_conflicts SET last_seen_ms=? WHERE id=?', now, existing.id);
conflictIds.push(existing.id);
}
}
const entityCandidates = db.all<EntityRow>(
`SELECT * FROM entities WHERE status IN ('active','pending') AND (
source_event_id=? OR source_memory_id=? OR source_ref IN (${refForms.map(() => '?').join(',')})
OR detail_json LIKE ?)`,
input.eventId ?? -1, input.memoryId ?? '', ...refForms,
input.eventId !== undefined ? `%"eventId":${input.eventId}%`
: input.memoryId !== undefined ? `%"memoryId":"${input.memoryId}"%` : `%"ref":"${input.sourceRef}"%`,
);
const entitySupportLost = new Set<string>();
for (const e of entityCandidates) {
const supports = rowSupports(e);
if (!supports.some((x) => supportMatchesSelector(x, input))) continue;
affectedEntities.add(e.id);
const remaining = supports.filter((x) => !supportMatchesSelector(x, input));
const legit = remaining.filter((x) => supportStillLegit(db, x));
db.run('UPDATE entities SET detail_json=?, updated_ms=? WHERE id=?',
JSON.stringify(withSupports(parseDetail(e.detail_json), remaining)), now, e.id);
changed = true;
if (legit.length === 0) entitySupportLost.add(e.id);
}
const revokedEntityIds: string[] = [];
for (const entityId of affectedEntities) {
const entity = mustEntity(db, entityId);
if (entity.status!== 'active' && entity.status!== 'pending') continue;
// remaining 只数当前有效别名（区间覆盖 now）；pending 实体以 pending 别名为剩余。
const remaining = db.get<{ n: number}>(
`SELECT COUNT(*) n FROM entity_aliases WHERE entity_id=? AND (
(status='active' AND (valid_from_ms IS NULL OR valid_from_ms<=?) AND (valid_to_ms IS NULL OR valid_to_ms>?))
OR (?='pending' AND status='pending'))`,
entityId, now, now, entity.status)?.n?? 0;
if (remaining === 0 && (entitySupportLost.has(entityId) || aliasRevokedFor.has(entityId))) {
db.run(
`UPDATE entities SET status='revoked', revoked_ms=?, revoke_reason='source_revoked', updated_ms=? WHERE id=?`,
now, now, entityId,
);
lifecycle(db, entityId, null, 'source_revoked', actor, now, { selector: String(param)});
revokedEntityIds.push(entityId);
changed = true;
}
}
if (changed) bumpEntityRevision(db);
return { revokedAliasIds, revokedEntityIds, conflictIds};
});
}

/* ------------------------------ 归并辅助 ------------------------------ */

/** 归并建议（只建议，永不自动合并）：同 active 别名或同规范名的实体对。 */
export function suggestEntityMerges(
db: DbAdapter, scope?: EntityScope, limit?: number,
): { entityIds: [string, string]; sharedAliasNorms: string[]; reason: string}[] {
const bounded = boundedLimit(limit, 50, 500);
const checkedScope = scope === undefined? undefined: assertEntityScope(scope.scope, scope.scopeId);
// S5-M3.2 F02：同 diagnose，SQL 分组判定共享别名，不全载截断。
const aliasVis = visibleSql(checkedScope, checkedScope === undefined, 'a');
const entityVis = visibleSql(checkedScope, checkedScope === undefined, 'e');
const atMs = Date.now();
const groups = db.all<{ alias_norm: string; entity_ids: string }>(
`SELECT a.alias_norm AS alias_norm, GROUP_CONCAT(DISTINCT a.entity_id) AS entity_ids
FROM entity_aliases a JOIN entities e ON e.id=a.entity_id
WHERE a.status='active' AND e.status='active' AND ${aliasVis.sql} AND ${entityVis.sql}
AND (a.valid_from_ms IS NULL OR a.valid_from_ms<=?) AND (a.valid_to_ms IS NULL OR a.valid_to_ms>?)
AND (e.valid_from_ms IS NULL OR e.valid_from_ms<=?) AND (e.valid_to_ms IS NULL OR e.valid_to_ms>?)
GROUP BY a.alias_norm HAVING COUNT(DISTINCT a.entity_id) > 1
ORDER BY a.alias_norm ASC`,
...aliasVis.params, ...entityVis.params, atMs, atMs, atMs, atMs,
);
const pairs = new Map<string, { entityIds: [string, string]; sharedAliasNorms: string[]; reason: string}>();
for (const group of groups) {
// 单别名实体数异常大时有界配对（防 n^2 爆炸），前50个实体参与建议。
const sorted = [...new Set(group.entity_ids.split(','))].sort().slice(0, 50);
for (let i = 0; i < sorted.length; i += 1) {
for (let j = i + 1; j < sorted.length; j += 1) {
const key = `${sorted[i]}:${sorted[j]}`;
const entry = pairs.get(key)?? {
entityIds: [sorted[i] as string, sorted[j] as string] as [string, string],
sharedAliasNorms: [], reason: 'shared_active_alias',
};
entry.sharedAliasNorms.push(group.alias_norm);
pairs.set(key, entry);
}
}
}
return [...pairs.values()].slice(0, bounded);
}

/** 显式归并：owner confirm=true 才执行；别名改指保留实体，退役实体撤销留痕。 */
export function applyEntityMerge(
db: DbAdapter, input: { keepId: string; retireId: string; confirm: boolean}, opts: ActorOpts = {},
): { keep: EntityView; retired: EntityView; movedAliasIds: string[]; factEquality: 'not_determined_by_entity'} {
if (input.confirm!== true) throw invalid('实体归并必须显式 confirm=true');
if (input.keepId === input.retireId) throw invalid('keepId 与 retireId 不得相同');
const now = nowOf(opts);
const actor = actorOf(opts);
return db.transaction(() => {
const keep = mustEntity(db, input.keepId);
const retire = mustEntity(db, input.retireId);
if (keep.status!== 'active') throw new UmcmError('OPERATION_CONFLICT', '保留实体必须为 active');
if (retire.status === 'revoked' || retire.status === 'rejected') {
throw new UmcmError('OPERATION_CONFLICT', `退役实体已 ${retire.status}`);
}
const movedAliasIds: string[] = [];
const aliases = db.all<AliasRow>(
"SELECT * FROM entity_aliases WHERE entity_id=? AND status IN ('active','pending')", input.retireId);
for (const alias of aliases) {
const dup = db.get<{ id: string}>(
`SELECT id FROM entity_aliases WHERE entity_id=? AND alias_norm=? AND scope=? AND scope_id=?
AND status IN ('active','pending')`,
input.keepId, alias.alias_norm, alias.scope, alias.scope_id,
);
if (dup!== undefined) {
db.run(
`UPDATE entity_aliases SET status='revoked', revoked_ms=?, revoke_reason='merged_duplicate', updated_ms=? WHERE id=?`,
now, now, alias.id,
);
} else {
db.run('UPDATE entity_aliases SET entity_id=?, updated_ms=? WHERE id=?', input.keepId, now, alias.id);
movedAliasIds.push(alias.id);
}
}
db.run(
`UPDATE entities SET status='revoked', revoked_ms=?, revoke_reason='merged', merged_into_id=?, updated_ms=? WHERE id=?`,
now, input.keepId, now, input.retireId,
);
lifecycle(db, input.retireId, null, 'merged', actor, now, { into: input.keepId, movedAliasIds});
lifecycle(db, input.keepId, null, 'merged', actor, now, { from: input.retireId, movedAliasIds});
bumpEntityRevision(db);
// M4.2 F02：实体合并同事务使受影响归纳待核验，不覆盖丢弃。
try {
  const { propagateEntityMerge } = require('./observation') as typeof import('./observation');
  const { Store } = require('./store') as typeof import('./store');
  propagateEntityMerge(db, new Store(db), input.retireId, input.keepId, now);
} catch { /* schema008 前旧库无归纳表时跳过 */ }
return {
keep: getEntity(db, input.keepId) as EntityView,
retired: getEntity(db, input.retireId) as EntityView,
movedAliasIds, factEquality: 'not_determined_by_entity',
};
});
}

/* ------------------------------ 回填 ------------------------------ */

export type BackfillInput = {
batchSize?: number;
/** 本次调用最多扫描的记忆数（有界）；缺省等于 batchSize（一批）。 */
maxMemories?: number;
maxBatches?: number;
runId?: string;
cursor?: string;
includeProjects?: boolean;
};

export type BackfillResult = {
runId: string;
status: 'running' | 'done';
scanned: number;
createdEntities: number;
createdAliases: number;
skipped: number;
cursor: string | null;
done: boolean;
};

function backfillCandidateNames(subjectKey: string, keywordsJson: string): { name: string; via: string}[] {
const out: { name: string; via: string}[] = [];
const push = (name: string, via: string): void => {
const t = name.trim();
if (t.length < 2 || t.length > 64) return;
if (/^\d+$/.test(t)) return;
if (SECRET_PATTERNS.some((re) => re.test(t))) return;
if (normalizeAliasName(t).length < 2) return;
if (!out.some((o) => normalizeAliasName(o.name) === normalizeAliasName(t))) out.push({ name: t, via});
};
push(subjectKey, 'subject_key');
const segments = subjectKey.split(/[._\-]/).filter((s) => s.length > 0);
const last = segments[segments.length - 1];
if (last!== undefined && last!== subjectKey) push(last, 'subject_key_segment');
try {
const keywords = JSON.parse(keywordsJson) as unknown;
if (Array.isArray(keywords)) {
for (const k of keywords.slice(0, 16)) {
if (typeof k === 'string') push(k, 'keywords');
}
}
} catch { /* keywords 非法 JSON 时跳过，不猜测 */}
return out;
}

/**
* 回填候选（分批/可中断/幂等/有界/有来源）：
* 从 subjectKey/keywords/projects 结构化数据生成 pending 实体+别名，默认不激活；
* 已有 active 别名覆盖或曾被拒绝/撤销的候选跳过；不增独立证据、不改正文、不自动合并。
* 中断后以 runId 续跑；run 已 done 时重复调用为无操作。
*/
export function backfillEntityCandidates(
db: DbAdapter, input: BackfillInput = {}, opts: ActorOpts = {},
): BackfillResult {
const batchSize = boundedLimit(input.batchSize, 200, 1000);
const maxMemories = boundedLimit(input.maxMemories, batchSize, 10000);
const maxBatches = boundedLimit(input.maxBatches, Math.ceil(maxMemories / batchSize), 1000);
const now = nowOf(opts);
const actor = actorOf(opts);

let runId = input.runId;
let cursor: string | null = input.cursor?? null;
let totals = { scanned: 0, createdEntities: 0, createdAliases: 0, skipped: 0};
if (runId!== undefined) {
const run = db.get<Record<string, unknown>>('SELECT * FROM entity_backfill_runs WHERE id=?', runId);
if (run === undefined) throw new UmcmError('NOT_FOUND', `回填运行不存在: ${runId}`);
if (run.status === 'done') {
return {
runId, status: 'done', scanned: Number(run.scanned),
createdEntities: Number(run.created_entities), createdAliases: Number(run.created_aliases),
skipped: Number(run.skipped),
cursor: run.cursor_memory_id === null? null: String(run.cursor_memory_id), done: true,
};
}
cursor = run.cursor_memory_id === null? cursor: String(run.cursor_memory_id);
totals = {
scanned: Number(run.scanned), createdEntities: Number(run.created_entities),
createdAliases: Number(run.created_aliases), skipped: Number(run.skipped),
};
db.run("UPDATE entity_backfill_runs SET status='running', updated_ms=? WHERE id=?", now, runId);
} else {
runId = `eback_${randomUUID()}`;
db.run(
`INSERT INTO entity_backfill_runs(id,cursor_memory_id,batch_size,started_ms,updated_ms)
VALUES(?,?,?,?,?)`,
runId, cursor, batchSize, now, now,
);
}

const ensureCandidate = (
name: string, scope: EntityScope, entityType: EntityType,
sourceRef: string, sourceMemoryId: string | null, via: string,
): 'created' | 'skipped' => {
const norm = normalizeAliasName(name);
// 已有 active 别名在重叠作用域覆盖：不生成待确认噪声。
const activeCover = db.all<{ scope: string; scope_id: string}>(
`SELECT a.scope,a.scope_id FROM entity_aliases a JOIN entities e ON e.id=a.entity_id
WHERE a.alias_norm=? AND a.status='active' AND e.status='active'
AND (a.valid_from_ms IS NULL OR a.valid_from_ms<=?) AND (a.valid_to_ms IS NULL OR a.valid_to_ms>?)
AND (e.valid_from_ms IS NULL OR e.valid_from_ms<=?) AND (e.valid_to_ms IS NULL OR e.valid_to_ms>?)`,
norm, now, now, now, now,
).some((r) => scopesOverlap(scope, { scope: r.scope as EntityScopeKind, scopeId: r.scope_id}));
if (activeCover) return 'skipped';
const entityKey = `backfill:${scope.scope}:${scope.scopeId}:${norm}`;
const existing = db.get<EntityRow>(
'SELECT * FROM entities WHERE entity_key=? AND scope=? AND scope_id=? ORDER BY created_ms ASC LIMIT 1',
entityKey, scope.scope, scope.scopeId,
);
if (existing!== undefined) {
// 曾被拒绝/撤销：尊重裁决，不重建；pending/active：幂等跳过。
return 'skipped';
}
const entity = createEntity(db, {
canonicalName: name, entityKey, entityType,
scope: scope.scope, scopeId: scope.scopeId,
sourceKind: 'speculative_candidate', sourceRef, sourceMemoryId,
createdVia: 'backfill', allowDuplicateKey: true,
detail: { backfillVia: via, independentEvidence: false},
}, { actor, nowMs: now});
void entity;
return 'created';
};

let scannedThisCall = 0;
let done = false;
for (let batch = 0; batch < maxBatches; batch += 1) {
if (scannedThisCall >= maxMemories) break;
const take = Math.min(batchSize, maxMemories - scannedThisCall);
const memories = db.all<{
id: string; scope: string; scope_id: string; subject_key: string; keywords_json: string;
}>(
`SELECT id,scope,scope_id,subject_key,keywords_json FROM memories
WHERE (? IS NULL OR id>?) ORDER BY id ASC LIMIT?`,
cursor, cursor, take,
);
if (memories.length === 0) { done = true; break;}
db.transaction(() => {
for (const m of memories) {
totals.scanned += 1;
scannedThisCall += 1;
cursor = m.id;
let scope: EntityScope;
try {
scope = assertEntityScope(m.scope, m.scope_id);
} catch {
totals.skipped += 1;
continue;
}
for (const cand of backfillCandidateNames(m.subject_key, m.keywords_json)) {
const result = ensureCandidate(
cand.name, scope, 'unknown',
`backfill:memory:${m.id}:${cand.via}`, m.id, cand.via,
);
if (result === 'created') {
totals.createdEntities += 1;
totals.createdAliases += 1;
} else {
totals.skipped += 1;
}
}
}
db.run(
`UPDATE entity_backfill_runs SET cursor_memory_id=?, scanned=?, created_entities=?,
created_aliases=?, skipped=?, updated_ms=? WHERE id=?`,
cursor, totals.scanned, totals.createdEntities, totals.createdAliases, totals.skipped, now, runId,
);
});
if (memories.length < take) { done = true; break;}
}
// 记忆扫完后处理 projects 结构化名称/别名（幂等，可重入）。
if (done && input.includeProjects!== false) {
db.transaction(() => {
const projects = db.all<{ id: string; name: string; aliases_json: string}>(
'SELECT id,name,aliases_json FROM projects ORDER BY id ASC LIMIT 1000');
for (const p of projects) {
const scope: EntityScope = { scope: 'project', scopeId: p.id};
const names = [p.name];
try {
const aliases = JSON.parse(p.aliases_json) as unknown;
if (Array.isArray(aliases)) {
for (const a of aliases.slice(0, 16)) if (typeof a === 'string') names.push(a);
}
} catch { /* 跳过非法 aliases_json */}
for (const name of names) {
if (name.trim().length < 2 || name.trim().length > 64) { totals.skipped += 1; continue;}
const result = ensureCandidate(
name, scope, 'project', `backfill:project:${p.id}`, null, 'project_registry');
if (result === 'created') {
totals.createdEntities += 1;
totals.createdAliases += 1;
} else {
totals.skipped += 1;
}
}
}
});
}
db.run(
`UPDATE entity_backfill_runs SET cursor_memory_id=?, scanned=?, created_entities=?,
created_aliases=?, skipped=?, status=?, updated_ms=? WHERE id=?`,
cursor, totals.scanned, totals.createdEntities, totals.createdAliases, totals.skipped,
done? 'done': 'running', now, runId,
);
return {
runId, status: done? 'done': 'running',
scanned: totals.scanned, createdEntities: totals.createdEntities,
createdAliases: totals.createdAliases, skipped: totals.skipped,
cursor, done,
};
}

export function entityBackfillStatus(db: DbAdapter, runId?: string): Record<string, unknown> {
const row = runId!== undefined
? db.get<Record<string, unknown>>('SELECT * FROM entity_backfill_runs WHERE id=?', runId)
: db.get<Record<string, unknown>>('SELECT * FROM entity_backfill_runs ORDER BY updated_ms DESC LIMIT 1');
if (row === undefined) return { run: null};
return {
run: {
runId: row.id, cursor: row.cursor_memory_id, scanned: row.scanned,
createdEntities: row.created_entities, createdAliases: row.created_aliases,
skipped: row.skipped, status: row.status, batchSize: row.batch_size,
startedMs: row.started_ms, updatedMs: row.updated_ms,
},
};
}
