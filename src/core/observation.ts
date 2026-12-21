import { createHash, randomUUID } from 'node:crypto';
import { UmcmError, invalid } from '../contracts/errors';
import { parseCallerContextInput, type CallerContextInput, type MemoryScope, type MemorySourceRef } from '../contracts/memory';
import type { ConsolidationHint, RelatedMaintenance, RelatedMaintenanceHit, RelatedMaintenanceItem } from '../contracts/context';
export type { ConsolidationHint, RelatedMaintenance, RelatedMaintenanceHit, RelatedMaintenanceItem } from '../contracts/context';
import { buildMemorySuppressionIndex, checkWriteControls, currentControlGeneration, memorySuppressionReason } from './controls';
import { buildRecallExpression, normalizeText, recallFragments, toGrams } from './tokenize';
import type { EmbeddingCandidateHit, EmbeddingExpectedIdentity } from './retrieval';
import { canonicalMemoryText, contentFingerprint } from './embedding';
import type { DbAdapter } from './db';
import { checkEvidenceList, loadEvidenceEvent } from './evidence';
import { appendEvidenceToVersion } from './evidence-append';
import { evidenceIdentitiesBatch, evidenceSummary } from './evidence-identity';
import { parseFactClaimNote } from './fact-relation';
import { normalizeSubjectKey, SUBJECT_KEY_MAX } from './identity';
import {
  assertGovernScope, canGovernScope, canReadScope, resolveCallerScopeAccess,
  resolveGovernanceAccess, type CallerScopeContext, type GovernanceAccess,
  type GovernanceContext,
} from './scope-access';
export type { CallerScopeContext } from './scope-access';
import { addProvenanceEdge, recordVersionLink } from './lineage';
import {
  assertMemoryScopeOwnership, assertNoSecrets, evolveMemoryToNextRevision, getMemory,
  reindexMemory, runOperation, requestHash, type MemoryRow,
} from './memory';
import { assessFactPairWithEntities } from './merge';
import { Store, newId } from './store';
import { memoryEligible } from './validity';
import { syncCurrentProjection, writeVersionState } from './version-state';

/**
 * M4.2 多证据认知治理：归纳身份/依赖/增量维护/生命周期/候选发现。
 * 原始事件、正式事实、证据组、版本历史与控制为唯一权威；Observation 为派生认知。
 * 读时资格复算为最终防线；写入口同事务传播为状态投影与队列信号。
 */

export type ObservationPolicy = { enabled: boolean; recallEnabled: boolean; maintenanceBatchSize: number };
export const DEFAULT_OBSERVATION_POLICY: ObservationPolicy = { enabled: false, recallEnabled: false, maintenanceBatchSize: 20 };
export function parseObservationPolicy(raw: unknown): ObservationPolicy {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_OBSERVATION_POLICY };
  const o = raw as Record<string, unknown>;
  const batch = typeof o.maintenanceBatchSize === 'number' && Number.isSafeInteger(o.maintenanceBatchSize)
    ? Math.min(100, Math.max(1, o.maintenanceBatchSize)) : DEFAULT_OBSERVATION_POLICY.maintenanceBatchSize;
  return { enabled: o.enabled === true, recallEnabled: o.recallEnabled === true, maintenanceBatchSize: batch };
}

export type IdentityState = 'active' | 'pending_verification' | 'insufficient_support' | 'invalidated' | 'retired';
export type IdentityRow = {
  id: string; identity_key: string; scope: string; scope_id: string; topic_key: string;
  facet_key: string; entity_id: string | null; granularity: string;
  current_memory_id: string | null; verified_revision: number | null;
  verified_fingerprint: string | null; state: IdentityState; state_reason: string | null;
  state_since_ms: number; last_verified_ms: number | null;
  change_generation: number; processed_generation: number; created_ms: number; updated_ms: number;
};

// R03/R04 + S03 cache lifecycle: WeakMap by connection object (not path).
// Token = meta (schema/epoch/memory_revision/control_generation) + identity
// aggregate sums only — never full identity JSON. Identity rows are loaded
// on demand per actual candidate (unique index on current_memory_id) into a
// bounded map; verdicts memoized bounded by generation + natural expiry.
// In-txn reads query directly so uncommitted state never enters shared cache;
// write paths clear explicitly, token change invalidates cross-process writes.
type ObsCacheEntry = {
  token: string; hasTables: boolean; fresh?: boolean; snapshotId?: number;
  identities: Map<string, IdentityRow | null>;
  verdicts: Map<string, { verdict: ObservationVerdict; expiresAt: number; computedAt: number }>;
  evidenceSummaries?: Map<string, ReturnType<typeof evidenceSummary>>;
  /** Identity count from the token aggregate; 0 lets priming/point checks
   * skip SQL entirely (no consolidations => no observation work). */
  identityCount?: number;
  deps?: Map<string, DepRow[]>;
  suppression?: ReturnType<typeof buildMemorySuppressionIndex>;
  memoryRows?: Map<string, MemoryRow | null>;
};
const OBS_CACHE_CAP = 2000;
const obsCache = new WeakMap<DbAdapter, ObsCacheEntry>();
// PERF-A: snapshot-local memo, bound to one readSnapshot id; never shared
// across snapshots or into write transactions (R03/R04 isolation preserved).
const obsSnapshotCache = new WeakMap<DbAdapter, ObsCacheEntry>();
const pendingWarm = new WeakSet<DbAdapter>();
export function clearObservationCache(db: DbAdapter,
  opts: { addIdentityMemoryIds?: string[]; full?: boolean } = {}): void {
  obsSnapshotCache.delete(db);
  const existing = obsCache.get(db);
  if (existing !== undefined && opts.full !== true) {
    // PERF-B incremental invalidation: volatile verdict / identity /
    // dependency / evidence / memory / suppression projections are dropped;
    // rows are re-read only for actual candidates (PERF-A2 priming/point).
    existing.verdicts.clear();
    existing.identities.clear();
    if ((opts.addIdentityMemoryIds?.length ?? 0) > 0) delete existing.identityCount;
    delete existing.deps; delete existing.evidenceSummaries;
    delete existing.memoryRows; delete existing.suppression;
  } else {
    obsCache.delete(db);
  }
  // PERF-B: coalesce repeated clears in one outer transaction / sync burst
  // into a single post-commit warm; 1500 clears must not reload 1500 times.
  if (pendingWarm.has(db)) return;
  pendingWarm.add(db);
  db.onAfterCommit(() => {
    // Warm once on the write path (read rounds stay constant); further
    // clears in the same tick coalesce via pendingWarm until microtask.
    try { warmObservationCache(db); } catch { /* db closed */ }
    queueMicrotask(() => { pendingWarm.delete(db); });
  });
}
/** Warm = token probe only (PERF-A2: no whole-identity preload; candidate
 * rows are primed per actual candidate set, never per database size). */
export function warmObservationCache(db: DbAdapter): void {
  if (db.inTransaction) return;
  obsEntry(db);
}
/** Active memo entry: snapshot-local inside readSnapshot, shared outside
 * transactions, null inside write transactions (direct queries, R03/R04). */
function activeObsEntry(db: DbAdapter): ObsCacheEntry | null {
  if (db.inReadSnapshot) {
    let e = obsSnapshotCache.get(db);
    if (e === undefined || e.snapshotId !== db.readSnapshotId) {
      const has = db.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='consolidation_identities'") !== undefined;
      e = { token: `snapshot:${db.readSnapshotId}`, hasTables: has,
        snapshotId: db.readSnapshotId, identities: new Map(), verdicts: new Map() };
      obsSnapshotCache.set(db, e);
    }
    return e;
  }
  if (db.inTransaction) return null;
  return obsEntry(db);
}
/** Read rounds do not re-query the token (single-process Termux model):
 * every same-process write path clears the cache explicitly, restore/reopen
 * uses a new connection entry. Kept as a stable hook for callers. */
export function revalidateObservationCache(_db: DbAdapter): void { /* no-op */ }
function obsToken(db: DbAdapter): { token: string; hasTables: boolean } {
  const r = db.get<{ has: number; meta: string; agg: string }>(
    `SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table'
       AND name='consolidation_identities') AS has,
     COALESCE((SELECT group_concat(key || '=' || value, ',') FROM
       (SELECT key,value FROM meta WHERE key IN
        ('schema_version','restore_epoch','control_generation')
        ORDER BY key)), '') AS meta,
     CASE WHEN EXISTS(SELECT 1 FROM sqlite_master WHERE type='table'
       AND name='consolidation_identities')
       THEN COALESCE((SELECT COUNT(*) || ':' || COALESCE(SUM(change_generation),0) || ':' ||
         COALESCE(SUM(processed_generation),0) || ':' || COALESCE(SUM(updated_ms),0) || ':' ||
         COALESCE(SUM(COALESCE(verified_revision,0)),0) || ':' ||
         COALESCE(SUM(CASE state WHEN 'active' THEN 1 WHEN 'pending_verification' THEN 2
           WHEN 'insufficient_support' THEN 3 WHEN 'invalidated' THEN 4 ELSE 5 END),0)
         FROM consolidation_identities), '0')
       ELSE '0' END AS agg`)!;
  return { token: `${r.has}|${r.meta}|${r.agg}`, hasTables: r.has === 1 };
}
function obsEntry(db: DbAdapter): ObsCacheEntry {
  let c = obsCache.get(db);
  if (c !== undefined && c.fresh) return c;
  // Same-tick write burst: clear coalesced the warm; reuse last known token
  // instead of a token aggregate on the first read round. Any later round
  // (fresh reset) revalidates against DB.
  const snap = obsToken(db);
  if (c === undefined || c.token !== snap.token) {
    c = { token: snap.token, hasTables: snap.hasTables,
      identities: new Map(), verdicts: new Map(),
      identityCount: Number(snap.token.split('|')[2]?.split(':')[0] ?? NaN) };
    obsCache.set(db, c);
  }
  c.fresh = true;
  const entry = c;
  queueMicrotask(() => { entry.fresh = false; });
  return c;
}
export function hasObservationTables(db: DbAdapter): boolean {
  const entry = activeObsEntry(db);
  if (entry !== null) return entry.hasTables;
  return db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='consolidation_identities'") !== undefined;
}
function boundedSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= OBS_CACHE_CAP && !map.has(key)) {
    const first = map.keys().next().value as K;
    map.delete(first);
  }
  map.set(key, value);
}

function cachedEvidenceSummary(db: DbAdapter, memoryId: string, revision: number) {
  const entry = activeObsEntry(db);
  if (entry === null) return evidenceSummary(db, memoryId, revision);
  entry.evidenceSummaries ??= new Map();
  const key = `${memoryId}#${revision}`;
  const hit = entry.evidenceSummaries.get(key);
  if (hit !== undefined) return hit;
  const summary = evidenceSummary(db, memoryId, revision);
  boundedSet(entry.evidenceSummaries, key, summary);
  return summary;
}
function cachedSuppressed(db: DbAdapter, store: Store, row: MemoryRow): boolean {
  const entry = activeObsEntry(db);
  if (entry === null) return memorySuppressionReason(db, store, row) !== null;
  entry.suppression ??= buildMemorySuppressionIndex(db, store);
  return entry.suppression.suppressed(row);
}
function cachedMemory(db: DbAdapter, id: string): MemoryRow | undefined {
  const entry = activeObsEntry(db);
  if (entry === null) return getMemory(db, id);
  entry.memoryRows ??= new Map();
  const hit = entry.memoryRows.get(id);
  if (hit !== undefined) return hit ?? undefined;
  const row = getMemory(db, id) ?? null;
  boundedSet(entry.memoryRows, id, row);
  return row ?? undefined;
}
export function normalizeFacetKey(raw: string): string {
  const key = normalizeSubjectKey(raw);
  if (key.length > 128) throw invalid('facetKey 超过 128 字符上限');
  return key;
}

export function identityKeyOf(input: {
  scope: string; scopeId: string; topicKey: string; facetKey: string;
  entityId: string | null; granularity: string;
}): string {
  const encoded = JSON.stringify([
    'm42-identity-v1', input.scope, input.scopeId, input.topicKey,
    input.facetKey, input.entityId ?? '', input.granularity,
  ]);
  return createHash('sha256').update(encoded).digest('hex');
}

export function identityByMemory(db: DbAdapter, memoryId: string): IdentityRow | undefined {
  if (!hasObservationTables(db)) return undefined;
  const entry = activeObsEntry(db);
  if (entry === null) {
    return db.get<IdentityRow>(
      'SELECT * FROM consolidation_identities WHERE current_memory_id=?', memoryId);
  }
  const hit = entry.identities.get(memoryId);
  if (hit !== undefined) return hit ?? undefined;
  if (entry.identityCount === 0) return undefined;
  const row = db.get<IdentityRow>(
    'SELECT * FROM consolidation_identities WHERE current_memory_id=?', memoryId) ?? null;
  boundedSet(entry.identities, memoryId, row);
  return row ?? undefined;
}

/** R01/R02: storage subject is internal stable mapping from identity_key;
 * identity table is sole logical authority. Ordinary uniqueness untouched. */
export function storageSubjectKey(identityKey: string): string {
  return `obs:${identityKey}`;
}
export function logicalTopicOf(db: DbAdapter, row: MemoryRow): string {
  const identity = identityByMemory(db, row.id);
  return identity !== undefined ? identity.topic_key : row.subject_key;
}
export function identityById(db: DbAdapter, id: string): IdentityRow | undefined {
  if (!hasObservationTables(db)) return undefined;
  return db.get<IdentityRow>('SELECT * FROM consolidation_identities WHERE id=?', id);
}

type DepRow = {
  to_memory_id: string; to_revision: number; dep_role: string | null;
  dep_required: number | null; dep_state: string | null; note?: string | null;
};
export function dependenciesOf(db: DbAdapter, memoryId: string, revision: number): DepRow[] {
  if (!hasObservationTables(db)) return [];
  const entry = activeObsEntry(db);
  if (entry !== null) {
    entry.deps ??= new Map();
    const key = `${memoryId}#${revision}`;
    const hit = entry.deps.get(key);
    if (hit !== undefined) return hit;
    const rows = db.all<DepRow>(
      `SELECT to_memory_id,to_revision,dep_role,dep_required,dep_state,note FROM memory_version_links
       WHERE from_memory_id=? AND from_revision=? AND link_kind='derived_from'
       ORDER BY to_memory_id,to_revision`, memoryId, revision);
    boundedSet(entry.deps, key, rows);
    return rows;
  }
  return db.all<DepRow>(
    `SELECT to_memory_id,to_revision,dep_role,dep_required,dep_state,note FROM memory_version_links
     WHERE from_memory_id=? AND from_revision=? AND link_kind='derived_from'
     ORDER BY to_memory_id,to_revision`,
    memoryId, revision,
  );
}

/**
 * PERF-A2: batch-prime identity / current-revision dependency / source rows
 * for the ACTUAL candidate set only (<=500 ids per SQL chunk, no truncation
 * of the candidate pool). Snapshot-local memo stays bound to its snapshot;
 * write transactions no-op (direct queries, R03/R04). Negative identity
 * results are memoized so existence checks stay O(1) per candidate.
 */
export function primeObservationCandidates(
  db: DbAdapter,
  rows: readonly { id: string; revision: number }[],
): void {
  const entry = activeObsEntry(db);
  if (entry === null || !entry.hasTables || rows.length === 0) return;
  if (entry.identityCount === 0) return;
  const wanted = new Map<string, number>();
  for (const r of rows) if (!entry.identities.has(r.id)) wanted.set(r.id, r.revision);
  if (wanted.size === 0) return;
  entry.deps ??= new Map(); entry.memoryRows ??= new Map();
  const ids = [...wanted.keys()];
  const found = new Map<string, IdentityRow>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    for (const row of db.all<IdentityRow>(
      `SELECT * FROM consolidation_identities
       WHERE current_memory_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(chunk))) {
      found.set(row.current_memory_id as string, row);
    }
  }
  for (const id of ids) boundedSet(entry.identities, id, found.get(id) ?? null);
  const pairs = ids.filter((id) => found.has(id))
    .map((id) => [id, wanted.get(id) as number] as [string, number])
    .filter(([id, rev]) => !entry.deps?.has(`${id}#${rev}`));
  if (pairs.length === 0) return;
  const depRows: (DepRow & { from_memory_id: string; from_revision: number })[] = [];
  for (let i = 0; i < pairs.length; i += 500) {
    const chunk = pairs.slice(i, i + 500);
    depRows.push(...db.all<DepRow & { from_memory_id: string; from_revision: number }>(
      `SELECT l.from_memory_id,l.from_revision,l.to_memory_id,l.to_revision,
              l.dep_role,l.dep_required,l.dep_state,l.note
       FROM memory_version_links l
       WHERE l.link_kind='derived_from'
         AND (l.from_memory_id,l.from_revision) IN
           (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]')
            FROM json_each(?))
       ORDER BY l.from_memory_id,l.from_revision,l.to_memory_id,l.to_revision`,
      JSON.stringify(chunk)));
  }
  const grouped = new Map<string, DepRow[]>();
  for (const [id, rev] of pairs) grouped.set(`${id}#${rev}`, []);
  for (const d of depRows) {
    grouped.get(`${d.from_memory_id}#${d.from_revision}`)?.push({
      to_memory_id: d.to_memory_id, to_revision: d.to_revision,
      dep_role: d.dep_role, dep_required: d.dep_required,
      dep_state: d.dep_state, note: d.note });
  }
  for (const [k, v] of grouped) boundedSet(entry.deps, k, v);
  const srcIds = [...new Set(depRows.map((d) => d.to_memory_id))]
    .filter((id) => !entry.memoryRows?.has(id));
  for (let i = 0; i < srcIds.length; i += 500) {
    const chunk = srcIds.slice(i, i + 500);
    const got = new Set<string>();
    for (const m of db.all<MemoryRow>(
      'SELECT * FROM memories WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(chunk))) {
      boundedSet(entry.memoryRows, m.id, m); got.add(m.id);
    }
    for (const id of chunk) if (!got.has(id)) boundedSet(entry.memoryRows, id, null);
  }
}

export type EffectiveSupportProjection = {
  /** 当前真实 support 依赖能证明的独立原始证据数（context/contradict/历史不计）。 */
  independentSupport: number;
  humanDirectSupport: number;
  supportSources: number;
  contextSources: number;
  contradictSources: number;
  historicalDependencies: number; invalidatedDependencies?: number;
  historicalEvidence: number;
  requiredMissing: string[];
  countedIdentityKeys: string[];
  ok: boolean;
  /** R27 persistent necessary-aspect contract (current revision declaration). */
  requiredAspects: string[];
  requiredHistoricalAspects: string[];
  aspectCoverage: Record<string, number>;
  missingAspects: string[];
  declarationState: 'declared' | 'legacy_undeclared' | 'conflict' | 'malformed';
  /** R31: support deps whose relation to the target claim is unproven
   * (unknown qualifier/object/stance) — excluded from counted support. */
  unresolvedRelations: string[];
  /** R31: support deps proven to be the same claim with opposite stance. */
  conflictingRelations: string[];
};

type SupportDepLike = { to_memory_id: string; to_revision: number;
  dep_role: string | null; dep_required: number | null; dep_state: string | null;
  note?: string | null; historical?: boolean };

/**
 * R27/R29 structured semantic declaration, persisted in the existing approved
 * memory_version_links.note field as a canonical versioned encoding (strict
 * parse, never substring-controlled). Schema008 unchanged; no new table.
 * Legacy notes ('observation_dependency' / ':historical') parse as
 * legacy_undeclared: no required aspects are inferred for old entries.
 */
export type ClaimDeclaration = {
  objectKey: string;
  /** null = explicitly unqualified; absent = qualifier unknown. */
  qualifierKey?: string | null;
  aspectKey?: string;
  stance: 'affirm' | 'negate' | 'uncertain';
};
export type DepDeclaration = {
  v: 2; h: 0 | 1; req: string[]; reqHist: string[]; asp: string[];
  claim?: ClaimDeclaration;
};
const DEP_NOTE_PREFIX = 'observation_dependency:v2:';
const DECL_KEY_MAX = 128; const DECL_LIST_MAX = 32;
function validDeclKey(x: unknown): x is string {
  return typeof x === 'string' && x.length >= 1 && x.length <= DECL_KEY_MAX;
}
function validDeclList(x: unknown): x is string[] {
  return Array.isArray(x) && x.length <= DECL_LIST_MAX && x.every(validDeclKey);
}
export function normalizeClaimDeclaration(raw: unknown): ClaimDeclaration | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('claim 声明必须是对象');
  }
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!['objectKey', 'qualifierKey', 'aspectKey', 'stance'].includes(k)) {
      throw invalid(`claim 未知字段 ${k}`);
    }
  }
  if (!validDeclKey(o.objectKey)) throw invalid('claim.objectKey 必须是 1..128 字符');
  if (o.qualifierKey !== undefined && o.qualifierKey !== null && !validDeclKey(o.qualifierKey)) {
    throw invalid('claim.qualifierKey 必须是 null 或 1..128 字符');
  }
  if (o.aspectKey !== undefined && !validDeclKey(o.aspectKey)) {
    throw invalid('claim.aspectKey 必须是 1..128 字符');
  }
  if (o.stance !== 'affirm' && o.stance !== 'negate' && o.stance !== 'uncertain') {
    throw invalid('claim.stance 必须是 affirm|negate|uncertain');
  }
  return {
    objectKey: normalizeSubjectKey(o.objectKey as string),
    ...(o.qualifierKey !== undefined
      ? { qualifierKey: o.qualifierKey === null ? null : normalizeSubjectKey(o.qualifierKey as string) }
      : {}),
    ...(o.aspectKey !== undefined ? { aspectKey: normalizeSubjectKey(o.aspectKey as string) } : {}),
    stance: o.stance as ClaimDeclaration['stance'],
  };
}
export function encodeDepDeclaration(d: DepDeclaration): string {
  const sorted = (xs: string[]) => [...new Set(xs)].sort();
  return DEP_NOTE_PREFIX + JSON.stringify({
    v: 2, h: d.h, req: sorted(d.req), reqHist: sorted(d.reqHist), asp: sorted(d.asp),
    ...(d.claim !== undefined ? { claim: d.claim } : {}),
  });
}
export type ParsedDepDeclaration =
  | { state: 'declared'; decl: DepDeclaration }
  | { state: 'legacy_undeclared'; historical: boolean }
  | { state: 'malformed' };
export function parseDepDeclaration(note: string | null | undefined): ParsedDepDeclaration {
  if (note === 'observation_dependency:historical') {
    return { state: 'legacy_undeclared', historical: true };
  }
  if (note === null || note === undefined || note === 'observation_dependency') {
    return { state: 'legacy_undeclared', historical: false };
  }
  if (!note.startsWith(DEP_NOTE_PREFIX)) return { state: 'legacy_undeclared', historical: false };
  try {
    const o = JSON.parse(note.slice(DEP_NOTE_PREFIX.length)) as Record<string, unknown>;
    if (o.v !== 2 || (o.h !== 0 && o.h !== 1)
      || !validDeclList(o.req) || !validDeclList(o.reqHist) || !validDeclList(o.asp)) {
      return { state: 'malformed' };
    }
    let claim: ClaimDeclaration | undefined;
    if (o.claim !== undefined) {
      try { claim = normalizeClaimDeclaration(o.claim); } catch { return { state: 'malformed' }; }
    }
    return { state: 'declared', decl: {
      v: 2, h: o.h as 0 | 1, req: o.req as string[], reqHist: o.reqHist as string[],
      asp: o.asp as string[], ...(claim !== undefined ? { claim } : {}),
    } };
  } catch { return { state: 'malformed' }; }
}
function declarationHistorical(note: string | null | undefined): boolean {
  const p = parseDepDeclaration(note);
  return p.state === 'declared' ? p.decl.h === 1
    : p.state === 'legacy_undeclared' ? p.historical : false;
}

/** S14: derived/retold origins never count as independent original support. */
const NON_INDEPENDENT_ORIGINS = new Set(['assistant_reply','host_synthetic','host_summary',
  'umcm_recall_block','umcm_tool_return','derived']);
export function nonIndependentEventIds(db: DbAdapter, eventIds: number[]): Set<number> {
  const out = new Set<number>();
  if (eventIds.length === 0) return out;
  try {
    for (const r of db.all<{ event_id: number; origin_kind: string }>(
      `SELECT event_id,origin_kind FROM event_source_class
       WHERE event_id IN (SELECT value FROM json_each(?))`, JSON.stringify(eventIds))) {
      if (NON_INDEPENDENT_ORIGINS.has(r.origin_kind)) out.add(r.event_id);
    }
  } catch { /* pre-005 schema: no classification table */ }
  return out;
}
const isHistoricalDep = (d: SupportDepLike): boolean =>
  d.historical === true || declarationHistorical(d.note);
/** R24 unified time contract: historical exemption only for an interval that
 * has actually begun and ended; a future valid_from is not history, and a
 * historical declaration never waives scope/control/revision checks. */
export function historicalIntervalEnded(src: MemoryRow, nowMs: number): boolean {
  return (src.valid_from_ms === null || src.valid_from_ms <= nowMs)
    && src.valid_to_ms !== null && src.valid_to_ms <= nowMs;
}
function depTimeUsable(dep: SupportDepLike, src: MemoryRow, nowMs: number): boolean {
  if (memoryEligible(src, 'model_query', nowMs)) return true;
  return isHistoricalDep(dep) && historicalIntervalEnded(src, nowMs);
}

/**
 * R16/R17 唯一当前支持投影：只从当前有效 support 依赖的精确源版本有效证据组/成员，
 * 与目标当前引用事件交集，按 evidence-identity 跨源去重计数。
 * context/contradict 合法保留但不凑正面支持；stale/历史边与残留事件不计当前。
 * 提交、资格、维护、详情、诊断共用同一投影，不另建证据权威。
 */
/** R27: persistent necessary-aspect declaration from current-revision deps.
 * All declared deps must agree on the required set; disagreement or a
 * malformed encoding is conservative not-ok (pending), never inferred. */
function aspectDeclarationOf(deps: SupportDepLike[]): {
  declarationState: EffectiveSupportProjection['declarationState'];
  requiredAspects: string[]; requiredHistoricalAspects: string[];
} {
  let declarationState: EffectiveSupportProjection['declarationState'] = 'legacy_undeclared';
  const reqSets = new Set<string>(); const reqHistSets = new Set<string>();
  let requiredAspects: string[] = []; let requiredHistoricalAspects: string[] = [];
  let anyDeclared = false; let anyLegacy = false;
  for (const dep of deps) {
    const p = parseDepDeclaration(dep.note);
    if (p.state === 'malformed') declarationState = 'malformed';
    else if (p.state === 'declared') {
      anyDeclared = true;
      reqSets.add(JSON.stringify([...p.decl.req].sort()));
      reqHistSets.add(JSON.stringify([...p.decl.reqHist].sort()));
      requiredAspects = [...p.decl.req].sort();
      requiredHistoricalAspects = [...p.decl.reqHist].sort();
    } else anyLegacy = true;
  }
  if (declarationState !== 'malformed') {
    // R30: a current revision is confirmable only when EVERY current dep
    // carries a complete v2 declaration. All-legacy is unproven (the old
    // request may have declared required aspects that were never persisted);
    // mixed declared+legacy is an inconsistent declaration set. Neither is
    // inferred from text, source count, facet, required flags, or hashes.
    declarationState = anyDeclared && !anyLegacy && deps.length > 0 ? 'declared'
      : anyDeclared && anyLegacy ? 'conflict' : 'legacy_undeclared';
  }
  if (declarationState !== 'malformed' && (reqSets.size > 1 || reqHistSets.size > 1)) {
    declarationState = 'conflict';
    requiredAspects = [...new Set([...reqSets].flatMap((s) => JSON.parse(s) as string[]))].sort();
    requiredHistoricalAspects = [...new Set([...reqHistSets].flatMap((s) => JSON.parse(s) as string[]))].sort();
  }
  return { declarationState, requiredAspects, requiredHistoricalAspects };
}
/** R31 relation gate, shared by submit/read/maintenance/fingerprint.
 * A support dep counts toward confirmation only when its relation to the
 * target claim is proven: uncertain stance, a missing claim while sibling
 * deps declare claims, and same-object opposite-stance pairs whose
 * qualifier/aspect relation is unknown are UNRESOLVED (excluded, not forced
 * into conflict or support). Explicitly different qualifier/aspect, disjoint
 * time windows, or historical-vs-current trajectory pairs may coexist.
 * Same object + same explicit qualifier + same/absent aspect + opposite
 * stance in overlapping time is a proven conflict. No text heuristics. */
function relationExclusions(
  db: DbAdapter, deps: SupportDepLike[],
): { excluded: Set<number>; unresolved: string[]; conflicting: string[] } {
  const excluded = new Set<number>();
  const unresolved = new Set<string>(); const conflicting = new Set<string>();
  const claims = deps.map((d) => {
    const p = parseDepDeclaration(d.note);
    return p.state === 'declared' ? p.decl.claim : undefined;
  });
  const supportIdx = deps.map((d, i) => (d.dep_role === 'support' ? i : -1)).filter((i) => i >= 0);
  const anyClaim = supportIdx.some((i) => claims[i] !== undefined);
  for (const i of supportIdx) {
    const c = claims[i];
    if (c !== undefined && c.stance === 'uncertain') {
      excluded.add(i); unresolved.add((deps[i] as SupportDepLike).to_memory_id);
    } else if (c === undefined && anyClaim) {
      excluded.add(i); unresolved.add((deps[i] as SupportDepLike).to_memory_id);
    }
  }
  for (let a = 0; a < supportIdx.length; a += 1) {
    for (let b = a + 1; b < supportIdx.length; b += 1) {
      const i = supportIdx[a] as number; const j = supportIdx[b] as number;
      const ci = claims[i]; const cj = claims[j];
      if (ci === undefined || cj === undefined) continue;
      if (ci.stance === 'uncertain' || cj.stance === 'uncertain') continue;
      if (ci.stance === cj.stance || ci.objectKey !== cj.objectKey) continue;
      const di = deps[i] as SupportDepLike; const dj = deps[j] as SupportDepLike;
      if (ci.aspectKey !== undefined && cj.aspectKey !== undefined
        && ci.aspectKey !== cj.aspectKey) continue;
      if (ci.qualifierKey !== undefined && cj.qualifierKey !== undefined
        && ci.qualifierKey !== cj.qualifierKey) continue;
      if (isHistoricalDep(di) !== isHistoricalDep(dj)) continue;
      const si = cachedMemory(db, di.to_memory_id);
      const sj = cachedMemory(db, dj.to_memory_id);
      if (si !== undefined && sj !== undefined) {
        const overlap = (si.valid_from_ms ?? -Infinity) < (sj.valid_to_ms ?? Infinity)
          && (sj.valid_from_ms ?? -Infinity) < (si.valid_to_ms ?? Infinity);
        if (!overlap) continue;
      }
      const provenConflict = ci.qualifierKey !== undefined && cj.qualifierKey !== undefined
        && ci.qualifierKey === cj.qualifierKey
        && (ci.aspectKey === cj.aspectKey);
      excluded.add(i); excluded.add(j);
      if (provenConflict) { conflicting.add(di.to_memory_id); conflicting.add(dj.to_memory_id); }
      else { unresolved.add(di.to_memory_id); unresolved.add(dj.to_memory_id); }
    }
  }
  return { excluded, unresolved: [...unresolved].sort(), conflicting: [...conflicting].sort() };
}
function countEffectiveSupport(
  db: DbAdapter, store: Store, deps: SupportDepLike[],
  targetEventIds: Set<number>, nowMs: number,
): EffectiveSupportProjection {
  const current = deps.filter((d) => d.dep_state === 'ok');
  const counted = new Map<string, string>();
  const countedEvents = new Set<number>();
  const currentRefEvents = new Set<number>();
  const requiredMissing: string[] = [];
  let supportSources = 0; let contextSources = 0; let contradictSources = 0;
  const { declarationState, requiredAspects, requiredHistoricalAspects } =
    aspectDeclarationOf(current);
  const aspectCoverage: Record<string, number> = {};
  for (const a of [...requiredAspects, ...requiredHistoricalAspects]) aspectCoverage[a] = 0;
  const rel = relationExclusions(db, current);
  for (const [depIndex, dep] of current.entries()) {
    if (dep.dep_role === 'context') contextSources += 1;
    else if (dep.dep_role === 'contradict') contradictSources += 1;
    else if (dep.dep_role !== 'support') continue;
    const src = cachedMemory(db, dep.to_memory_id);
    const srcEvents = new Set(db.all<{ event_id: number }>(
      'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?',
      dep.to_memory_id, dep.to_revision).map((r) => r.event_id));
    for (const e of srcEvents) if (targetEventIds.has(e)) currentRefEvents.add(e);
    if (dep.dep_role !== 'support') continue;
    supportSources += 1;
    const usable = src !== undefined && src.status === 'active'
      && src.revision === dep.to_revision
      && depTimeUsable(dep, src, nowMs)
      && !cachedSuppressed(db, store, src);
    if (!usable || rel.excluded.has(depIndex)) {
      if (dep.dep_required === 1) requiredMissing.push(dep.to_memory_id);
      continue;
    }
    const summary = cachedEvidenceSummary(db, dep.to_memory_id, dep.to_revision);
    const derivedIds = nonIndependentEventIds(db, summary.identities.map((i) => i.eventId));
    let contributed = 0;
    for (const ident of summary.identities) {
      if (!ident.valid || ident.duplicateOf !== null || ident.recallDerived
        || ident.legacyUnknown === true || derivedIds.has(ident.eventId)) continue;
      if (!targetEventIds.has(ident.eventId)) continue;
      const key = ident.occurredMs !== null
        ? `raw:${ident.rawSha256}\u0000${ident.occurredMs}` : ident.identityKey;
      const prev = counted.get(key);
      const rank = (r: string) => (r === 'direct' ? 3 : r === 'correction' ? 2 : 1);
      if (prev === undefined || rank(ident.role) > rank(prev)) counted.set(key, ident.role);
      countedEvents.add(ident.eventId);
      contributed += 1;
    }
    if (dep.dep_required === 1 && contributed === 0) requiredMissing.push(dep.to_memory_id);
    // R27 aspect coverage: only a usable support dep with real independent
    // contribution covers its declared aspects. A current required aspect
    // needs a non-historical source; a historical required aspect needs a
    // historical source whose interval has actually ended (R24).
    if (contributed > 0) {
      const p = parseDepDeclaration(dep.note);
      if (p.state === 'declared') {
        const hist = isHistoricalDep(dep);
        for (const a of p.decl.asp) {
          if (requiredAspects.includes(a) && !hist) aspectCoverage[a] = (aspectCoverage[a] ?? 0) + 1;
          if (requiredHistoricalAspects.includes(a) && hist
            && src !== undefined && historicalIntervalEnded(src, nowMs)) {
            aspectCoverage[a] = (aspectCoverage[a] ?? 0) + 1;
          }
        }
      }
    }
  }
  const missingAspects = [...requiredAspects, ...requiredHistoricalAspects]
    .filter((a) => (aspectCoverage[a] ?? 0) === 0);
  const humanDirectSupport = [...counted.values()]
    .filter((r) => r === 'direct' || r === 'correction').length;
  return {
    independentSupport: counted.size,
    humanDirectSupport,
    supportSources, contextSources, contradictSources,
    historicalDependencies: deps.length - current.length,
    historicalEvidence: Math.max(0, targetEventIds.size - currentRefEvents.size),
    requiredMissing,
    countedIdentityKeys: [...counted.keys()].sort(),
    ok: counted.size >= 2 && humanDirectSupport >= 1 && requiredMissing.length === 0
      && missingAspects.length === 0
      && declarationState === 'declared',
    requiredAspects, requiredHistoricalAspects, aspectCoverage, missingAspects,
    declarationState,
    unresolvedRelations: rel.unresolved, conflictingRelations: rel.conflicting,
  };
}

export function effectiveSupportProjection(
  db: DbAdapter, store: Store, memoryId: string, revision: number, nowMs = Date.now(),
): EffectiveSupportProjection {
  const targetEventIds = new Set(db.all<{ event_id: number }>(
    'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?',
    memoryId, revision).map((r) => r.event_id));
  return countEffectiveSupport(db, store, dependenciesOf(db, memoryId, revision),
    targetEventIds, nowMs);
}

/** 提交前按声明来源/引用预演同一投影（无部分写入地拒绝不达标）。 */
function declaredSupportProjection(
  db: DbAdapter, store: Store,
  sources: { memoryId: string; revision: number; role: string; required?: boolean;
    historical?: boolean; note?: string }[],
  evidenceRefs: { eventId: number }[], nowMs: number,
): EffectiveSupportProjection {
  return countEffectiveSupport(db, store,
    sources.map((x) => ({ to_memory_id: x.memoryId, to_revision: x.revision,
      dep_role: x.role, dep_required: x.required === false ? 0 : 1, dep_state: 'ok',
      historical: x.historical === true, note: x.note ?? null })),
    new Set(evidenceRefs.map((r) => r.eventId)), nowMs);
}

/** 依赖+证据指纹 v3：绑定当前有效支持投影、业务字段与源状态；历史边状态可解释。 */
export function verificationFingerprint(db: DbAdapter, memoryId: string, revision: number): string {
  const depRows = dependenciesOf(db, memoryId, revision);
  const deps = depRows
    .map((d) => [d.to_memory_id, d.to_revision, d.dep_role ?? '', d.dep_required ?? -1, d.dep_state ?? '',
      // R27/R29: declaration binding participates only when present, so
      // legacy no-declaration fingerprints stay byte-identical.
      ...(d.note !== null && d.note !== undefined && d.note.startsWith(DEP_NOTE_PREFIX)
        ? [d.note] : [])]);
  const target = getMemory(db, memoryId);
  const identity = identityByMemory(db, memoryId);
  const members = db.all<{ event_id: number; role: string }>(
    'SELECT event_id,role FROM memory_sources WHERE memory_id=? AND revision=? ORDER BY event_id',
    memoryId, revision,
  ).map((m) => [m.event_id, m.role]);
  // 指纹在事务内/提交时计算：用目标行自身时间窗中点避免自然到期误判指纹变化；
  // 当前资格另行按 nowMs 复算到期。取 now 但钳制到 valid_to 之前。
  const nowMs = Date.now();
  const probeMs = target?.valid_to_ms != null && nowMs >= target.valid_to_ms
    ? target.valid_to_ms - 1 : nowMs;
  // store 仅用于控制抑制判断；指纹路径无 store 时以最小替身走同一投影逻辑中的
  // 源状态/证据部分，控制代次单独入指纹。调用方有 store 时优先用带 store 版本。
  const proj = fingerprintProjection(db, memoryId, revision, probeMs);
  const controlGen = db.get<{ value: string }>(
    "SELECT value FROM meta WHERE key='control_generation'")?.value ?? '';
  return `fp4:${createHash('sha256').update(JSON.stringify({
    v: 3, deps, members, controlGen,
    counted: proj.countedIdentityKeys, human: proj.humanDirectSupport,
    requiredMissing: proj.requiredMissing,
    ...(proj.requiredAspects.length + proj.requiredHistoricalAspects.length > 0
      ? { missingAspects: proj.missingAspects } : {}),
    kind: target?.kind ?? null, keywords: target?.keywords_json ?? null,
    validFromMs: target?.valid_from_ms ?? null, validToMs: target?.valid_to_ms ?? null,
    entityId: identity?.entity_id ?? null, topic: identity?.topic_key ?? null,
    facet: identity?.facet_key ?? null,
  })).digest('hex')}`;
}

/** R21 fingerprint format contract: current = `fp4:<sha256>`; bare 64-hex is
 * legacy (v2/v3 indistinguishable by shape) and must be re-verified against
 * the shared projection before one-time normalization — never guessed. */
export const FINGERPRINT_PREFIX = 'fp4:';
export function isCurrentFingerprint(fp: string | null): boolean {
  return fp !== null && fp.startsWith(FINGERPRINT_PREFIX) && /^[0-9a-f]{64}$/.test(fp.slice(4));
}
export function fingerprintMatches(stored: string | null, computed: string): boolean {
  if (stored === null) return false;
  if (stored === computed) return true;
  // Bare legacy digest equal to the v3 payload digest inside fp4 is the same
  // verifiable content; anything else requires projection re-verification.
  return !stored.startsWith(FINGERPRINT_PREFIX)
    && computed.startsWith(FINGERPRINT_PREFIX) && stored === computed.slice(4);
}

// 指纹专用投影：不依赖 Store（控制以 control_generation 入指纹，抑制资格由
// verdict 按当前 store 复算）。源可用性口径与 countEffectiveSupport 一致，
// 仅省略 suppression（其变化推进 control_generation 使指纹改变）。
function fingerprintProjection(
  db: DbAdapter, memoryId: string, revision: number, nowMs: number,
): EffectiveSupportProjection {
  const targetEventIds = new Set(db.all<{ event_id: number }>(
    'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?',
    memoryId, revision).map((r) => r.event_id));
  const deps = dependenciesOf(db, memoryId, revision).filter((d) => d.dep_state === 'ok');
  const counted = new Map<string, string>();
  const requiredMissing: string[] = [];
  const { declarationState, requiredAspects, requiredHistoricalAspects } =
    aspectDeclarationOf(deps);
  const aspectCoverage: Record<string, number> = {};
  for (const a of [...requiredAspects, ...requiredHistoricalAspects]) aspectCoverage[a] = 0;
  const rel = relationExclusions(db, deps);
  for (const [depIndex, dep] of deps.entries()) {
    if (dep.dep_role !== 'support') continue;
    const src = cachedMemory(db, dep.to_memory_id);
    const usable = src !== undefined && src.status === 'active'
      && src.revision === dep.to_revision
      && depTimeUsable(dep, src, nowMs) && !rel.excluded.has(depIndex);
    if (!usable) {
      if (dep.dep_required === 1) requiredMissing.push(dep.to_memory_id);
      continue;
    }
    let contributed = 0;
    const summaryIds = cachedEvidenceSummary(db, dep.to_memory_id, dep.to_revision).identities;
    const derivedIds = nonIndependentEventIds(db, summaryIds.map((i) => i.eventId));
    for (const ident of summaryIds) {
      if (!ident.valid || ident.duplicateOf !== null || ident.recallDerived
        || ident.legacyUnknown === true || derivedIds.has(ident.eventId)
        || !targetEventIds.has(ident.eventId)) continue;
      const key = ident.occurredMs !== null
        ? `raw:${ident.rawSha256}\u0000${ident.occurredMs}` : ident.identityKey;
      counted.set(key, ident.role);
      contributed += 1;
    }
    if (dep.dep_required === 1 && contributed === 0) requiredMissing.push(dep.to_memory_id);
    if (contributed > 0) {
      const p = parseDepDeclaration(dep.note);
      if (p.state === 'declared') {
        const hist = isHistoricalDep(dep);
        for (const a of p.decl.asp) {
          if (requiredAspects.includes(a) && !hist) aspectCoverage[a] = (aspectCoverage[a] ?? 0) + 1;
          if (requiredHistoricalAspects.includes(a) && hist
            && historicalIntervalEnded(src, nowMs)) {
            aspectCoverage[a] = (aspectCoverage[a] ?? 0) + 1;
          }
        }
      }
    }
  }
  const missingAspects = [...requiredAspects, ...requiredHistoricalAspects]
    .filter((a) => (aspectCoverage[a] ?? 0) === 0);
  const human = [...counted.values()].filter((r) => r === 'direct' || r === 'correction').length;
  return { independentSupport: counted.size, humanDirectSupport: human,
    supportSources: deps.filter((d) => d.dep_role === 'support').length,
    contextSources: 0, contradictSources: 0, historicalDependencies: 0,
    historicalEvidence: 0, requiredMissing,
    countedIdentityKeys: [...counted.keys()].sort(),
    ok: counted.size >= 2 && human >= 1 && requiredMissing.length === 0
      && missingAspects.length === 0
      && declarationState === 'declared',
    requiredAspects, requiredHistoricalAspects, aspectCoverage, missingAspects,
    declarationState,
    unresolvedRelations: rel.unresolved, conflictingRelations: rel.conflicting };
}

export type ObservationVerdict = { eligible: boolean; reason: string; identity?: IdentityRow };

/**
 * 当前派生资格共享判断（F04）。未登记普通记忆返回 eligible=true（旧判断另行组合）。
 * 历史/audit 由调用方按 mode 决定，不在此放行当前确认。
 */
export function observationCurrentVerdict(
  db: DbAdapter, store: Store, row: MemoryRow, nowMs: number,
): ObservationVerdict {
  const identity = identityByMemory(db, row.id);
  const entry = activeObsEntry(db);
  if (identity !== undefined && entry !== null) {
    entry.verdicts ??= new Map();
    const key = `${row.id}#${row.revision}#${identity.change_generation}`;
    const hit = entry.verdicts.get(key);
    if (hit !== undefined && hit.computedAt <= nowMs && nowMs < hit.expiresAt) return hit.verdict;
    const verdict = observationVerdictInner(db, store, row, nowMs, identity);
    // Memo valid until earliest natural expiry of target/sources; any write
    // changes token/generation and clears via cache invalidation.
    let expiresAt = row.valid_to_ms ?? Number.POSITIVE_INFINITY;
    if (row.valid_from_ms != null && row.valid_from_ms > nowMs) {
      expiresAt = Math.min(expiresAt, row.valid_from_ms);
    }
    for (const d of dependenciesOf(db, row.id, row.revision)) {
      const src = cachedMemory(db, d.to_memory_id);
      if (src?.valid_to_ms != null) expiresAt = Math.min(expiresAt, src.valid_to_ms);
      if (src?.valid_from_ms != null && src.valid_from_ms > nowMs) {
        expiresAt = Math.min(expiresAt, src.valid_from_ms);
      }
    }
    boundedSet(entry.verdicts, key, { verdict, expiresAt, computedAt: nowMs });
    return verdict;
  }
  return observationVerdictInner(db, store, row, nowMs, identity);
}
function observationVerdictInner(
  db: DbAdapter, store: Store, row: MemoryRow, nowMs: number,
  identity: IdentityRow | undefined,
): ObservationVerdict {
  if (identity === undefined) return { eligible: true, reason: 'not_observation' };
  if (identity.state !== 'active') return { eligible: false, reason: `observation_${identity.state}`, identity };
  if (identity.verified_revision !== row.revision) return { eligible: false, reason: 'observation_version_unverified', identity };
  if (row.status !== 'active' || !memoryEligible(row, 'model_query', nowMs)) {
    return { eligible: false, reason: 'observation_memory_ineligible', identity };
  }
  if (cachedSuppressed(db, store, row)) {
    return { eligible: false, reason: 'observation_suppressed', identity };
  }
  // Fast path: identity state is the transactional projection (every write
  // path propagates in-transaction); when processed generation covers the
  // change generation, only natural time/revision drift needs rechecking.
  // Otherwise fall through to the shared support projection.
  if (identity.processed_generation >= identity.change_generation) {
    let fastOk = true;
    const depsNow = dependenciesOf(db, row.id, row.revision);
    // R27: declared necessary aspects / malformed declarations always go
    // through the shared projection; the fast path must not bypass them.
    const decl = aspectDeclarationOf(depsNow.filter((d) => d.dep_state === 'ok'));
    if (decl.requiredAspects.length + decl.requiredHistoricalAspects.length > 0
      || decl.declarationState !== 'declared'
      || depsNow.some((d) => d.note?.includes('"claim"'))) {
      fastOk = false;
    }
    for (const dep of depsNow) {
      if (dep.dep_state === 'invalidated') { fastOk = false; break; }
      if (dep.dep_state !== 'ok' || dep.dep_role !== 'support') continue;
      const src = cachedMemory(db, dep.to_memory_id);
      if (src === undefined || src.revision !== dep.to_revision
        || src.status !== 'active'
        || !depTimeUsable(dep, src, nowMs)) {
        fastOk = false; break;
      }
    }
    if (fastOk) return { eligible: true, reason: 'observation_active', identity };
  }
  const proj = effectiveSupportProjection(db, store, row.id, row.revision, nowMs);
  if ((proj.invalidatedDependencies ?? 0) > 0) {
    return { eligible: false, reason: 'observation_dependency_invalidated', identity };
  }
  if (!proj.ok) {
    const reason = proj.declarationState === 'legacy_undeclared'
      ? 'observation_declaration_unproven'
      : proj.declarationState !== 'declared' ? 'observation_declaration_invalid'
      : proj.conflictingRelations.length > 0 ? 'observation_relation_conflict'
      : proj.unresolvedRelations.length > 0 ? 'observation_relation_unresolved'
      : 'observation_evidence_insufficient';
    return { eligible: false, reason, identity };
  }
  return { eligible: true, reason: 'observation_active', identity };
}

export function observationCurrentEligible(db: DbAdapter, store: Store, row: MemoryRow, nowMs: number): boolean {
  return observationCurrentVerdict(db, store, row, nowMs).eligible;
}

/** 批量预载实际候选身份（F04 共享投影）；不传 ids 时仅供诊断/维护全量。 */
export function loadIdentityIndex(db: DbAdapter, memoryIds?: string[]): Map<string, IdentityRow> {
  const out = new Map<string, IdentityRow>();
  if (!hasObservationTables(db)) return out;
  if (memoryIds !== undefined) {
    if (memoryIds.length === 0) return out;
    for (const row of db.all<IdentityRow>(
      `SELECT * FROM consolidation_identities
       WHERE current_memory_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify(memoryIds),
    )) out.set(row.current_memory_id as string, row);
    return out;
  }
  for (const row of db.all<IdentityRow>(
    'SELECT * FROM consolidation_identities WHERE current_memory_id IS NOT NULL',
  )) out.set(row.current_memory_id as string, row);
  return out;
}

/* ------------------------------ 维护队列（F05/D06） ------------------------------ */

export function enqueueMaintenance(
  db: DbAdapter, store: Store,
  input: {
    kind: 'verify_consolidation' | 'rescan_scope' | 'resolve_candidate';
    dedupeKey: string; scope?: string; scopeId?: string; identityId?: string;
    targetMemoryId?: string; targetRevision?: number;
    sourceMemoryId?: string; sourceRevision?: number;
    targetGeneration?: number; priority?: number; nowMs: number;
    awaitingForeground?: boolean;
  },
): string {
  const existing = db.get<{ id: string; state: string; target_generation: number | null }>(
    `SELECT id,state,target_generation FROM maintenance_queue
     WHERE dedupe_key=? AND state IN ('pending','running','retry','awaiting_foreground')`,
    input.dedupeKey,
  );
  if (existing !== undefined) {
    // 运行中合并不得吞掉新变更：推进目标代次，完成时复验/重排。
    if (input.targetGeneration !== undefined
      && (existing.target_generation === null || input.targetGeneration > existing.target_generation)) {
      db.run('UPDATE maintenance_queue SET target_generation=?,updated_ms=? WHERE id=?',
        input.targetGeneration, input.nowMs, existing.id);
    }
    return existing.id;
  }
  const id = randomUUID();
  db.run(
    `INSERT INTO maintenance_queue(id,kind,dedupe_key,scope,scope_id,identity_id,
       target_memory_id,target_revision,source_memory_id,source_revision,target_generation,
       restore_epoch,state,priority,attempts,max_attempts,available_ms,created_ms,updated_ms)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,3,?,?,?)`,
    id, input.kind, input.dedupeKey, input.scope ?? null, input.scopeId ?? null,
    input.identityId ?? null, input.targetMemoryId ?? null, input.targetRevision ?? null,
    input.sourceMemoryId ?? null, input.sourceRevision ?? null, input.targetGeneration ?? null,
    store.restoreEpoch(), input.awaitingForeground ? 'awaiting_foreground' : 'pending',
    input.priority ?? 0, input.nowMs, input.nowMs, input.nowMs,
  );
  return id;
}

/** R32: persist a claimable retry for a technically failed maintenance item.
 * Reuses the existing queue/dedupe/generation/claim machinery — no in-memory
 * retry table. Returns false when registration itself fails; the caller must
 * then NOT advance its sweep cursor past the failed item. */
function registerMaintenanceRetry(
  db: DbAdapter, store: Store, identity: IdentityRow, nowMs: number,
): boolean {
  try {
    const id = enqueueMaintenance(db, store, {
      kind: 'verify_consolidation', dedupeKey: `verify:${identity.id}`,
      scope: identity.scope, scopeId: identity.scope_id, identityId: identity.id,
      targetGeneration: identity.change_generation, nowMs, awaitingForeground: false,
    });
    // An existing awaiting_foreground row is not claimable by the due loop;
    // a technical failure needs a claimable retry. Completion re-derives the
    // true outcome (awaiting/done) from current state.
    db.run(`UPDATE maintenance_queue SET state='pending',available_ms=?,updated_ms=?
      WHERE id=? AND state='awaiting_foreground'`, nowMs, nowMs, id);
    return true;
  } catch { return false; }
}

function setIdentityState(
  db: DbAdapter, identity: IdentityRow, state: IdentityState, reason: string, nowMs: number,
  opts: { bumpGeneration?: boolean } = {},
): void {
  db.run(
    `UPDATE consolidation_identities
     SET state=?,state_reason=?,state_since_ms=?,updated_ms=?,
         change_generation=change_generation+?
     WHERE id=?`,
    state, reason, nowMs, nowMs, opts.bumpGeneration ? 1 : 0, identity.id,
  );
}

/**
 * 原事务传播（F03）：受影响 identity 同步降级 + 推进代次 + 入队。
 * 调用方必须已在删除/级联前捕获集合，或在本函数内按当前依赖反查（删除前调用）。
 * 返回实际变更的归纳 memoryId 集合（供通知/索引）。
 */
export function propagateObservationChange(
  db: DbAdapter, store: Store,
  input: {
    memoryIds?: string[]; eventIds?: number[]; entityIds?: string[];
    identityIds?: string[]; reason: string; nowMs: number;
    /** true=来源已不可用（撤销/擦除/控制），直接按剩余支持裁决；false=待核验。 */
    hardInvalidate?: boolean;
  },
): Set<string> {
  clearObservationCache(db);
  const changed = new Set<string>();
  if (!hasObservationTables(db)) return changed;
  const ids = new Set<string>(input.identityIds ?? []);
  for (const memoryId of input.memoryIds ?? []) {
    // 作为源被依赖的归纳 + 自身即归纳
    for (const r of db.all<{ id: string }>(
      `SELECT DISTINCT ci.id FROM consolidation_identities ci
       JOIN memories cm ON cm.id=ci.current_memory_id
       JOIN memory_version_links l ON l.from_memory_id=ci.current_memory_id
         AND l.from_revision=cm.revision AND l.link_kind='derived_from'
       WHERE l.to_memory_id=? AND (l.dep_state IS NULL OR l.dep_state='ok')`, memoryId,
    )) ids.add(r.id);
    const self = identityByMemory(db, memoryId);
    if (self !== undefined) ids.add(self.id);
    // 同作用域主题相关归纳（无边新矛盾的有界复核）：同 subject_key
    const src = getMemory(db, memoryId);
    if (src !== undefined) {
      for (const r of db.all<{ id: string }>(
        `SELECT id FROM consolidation_identities
         WHERE scope=? AND scope_id=? AND topic_key=? AND state='active' LIMIT 50`,
        src.scope, src.scope_id, logicalTopicOf(db, src),
      )) ids.add(r.id);
    }
  }
  for (const eventId of input.eventIds ?? []) {
    for (const r of db.all<{ id: string }>(
      `SELECT DISTINCT ci.id FROM consolidation_identities ci
       JOIN memory_sources ms ON ms.memory_id=ci.current_memory_id AND ms.event_id=?
       WHERE EXISTS (SELECT 1 FROM memory_version_links l
         JOIN memories cm ON cm.id=ci.current_memory_id AND cm.revision=l.from_revision
         JOIN memory_sources sms ON sms.memory_id=l.to_memory_id
           AND sms.revision=l.to_revision AND sms.event_id=?
         WHERE l.from_memory_id=ci.current_memory_id AND l.link_kind='derived_from'
           AND (l.dep_state IS NULL OR l.dep_state='ok'))
         OR NOT EXISTS (SELECT 1 FROM memory_version_links l2
           WHERE l2.from_memory_id=ci.current_memory_id AND l2.link_kind='derived_from')`,
      eventId, eventId,
    )) ids.add(r.id);
    // 源记忆证据含该事件的归纳
    for (const r of db.all<{ id: string }>(
      `SELECT DISTINCT ci.id FROM consolidation_identities ci
       JOIN memories cm ON cm.id=ci.current_memory_id
       JOIN memory_version_links l ON l.from_memory_id=ci.current_memory_id
         AND l.from_revision=cm.revision AND l.link_kind='derived_from'
         AND (l.dep_state IS NULL OR l.dep_state='ok')
       JOIN memory_sources ms ON ms.memory_id=l.to_memory_id AND ms.revision=l.to_revision AND ms.event_id=?`,
      eventId,
    )) ids.add(r.id);
  }
  for (const entityId of input.entityIds ?? []) {
    for (const r of db.all<{ id: string }>(
      'SELECT id FROM consolidation_identities WHERE entity_id=?', entityId,
    )) ids.add(r.id);
  }
  for (const id of ids) {
    const identity = identityById(db, id);
    if (identity === undefined || identity.state === 'retired') continue;
    // Target itself retired/expired/erased: identity retires in same transaction.
    if (identity.current_memory_id !== null
      && input.reason !== 'source_revoked' && input.reason !== 'source_erased'
      && (input.memoryIds ?? []).includes(identity.current_memory_id)) {
      const target = getMemory(db, identity.current_memory_id);
      if (target === undefined || target.status !== 'active') {
        setIdentityState(db, identity, 'retired', input.reason, input.nowMs, { bumpGeneration: true });
        db.run(`UPDATE maintenance_queue SET state='cancelled',finished_ms=?,updated_ms=?
          WHERE identity_id=? AND state IN ('pending','retry','awaiting_foreground')`,
          input.nowMs, input.nowMs, id);
        changed.add(identity.current_memory_id);
        continue;
      }
    }
    const wasActive = identity.state === 'active';
    let next: IdentityState = 'pending_verification';
    if (input.hardInvalidate && identity.current_memory_id !== null && identity.verified_revision !== null) {
      const proj = effectiveSupportProjection(db, store,
        identity.current_memory_id, identity.verified_revision, input.nowMs);
      if (!proj.ok) next = 'insufficient_support';
    }
    setIdentityState(db, identity, next, input.reason, input.nowMs, { bumpGeneration: true });
    const fresh = identityById(db, id) as IdentityRow;
    enqueueMaintenance(db, store, {
      kind: 'verify_consolidation', dedupeKey: `verify:${id}`,
      scope: identity.scope, scopeId: identity.scope_id, identityId: id,
      targetGeneration: fresh.change_generation, nowMs: input.nowMs,
      awaitingForeground: next === 'pending_verification',
    });
    if (wasActive && identity.current_memory_id !== null) changed.add(identity.current_memory_id);
  }
  if (changed.size > 0) store.bumpMemoryRevision();
  clearObservationCache(db);
  return changed;
}

/** 实体移除前原子解绑：退休身份并清除 entity_id，再由调用方删除实体（F02）。 */
export function detachIdentitiesForEntityRemoval(
  db: DbAdapter, store: Store, entityId: string, nowMs: number,
): Set<string> {
  const changed = new Set<string>();
  if (!hasObservationTables(db)) return changed;
  for (const identity of db.all<IdentityRow>(
    'SELECT * FROM consolidation_identities WHERE entity_id=?', entityId,
  )) {
    if (identity.state !== 'retired' && identity.current_memory_id !== null) changed.add(identity.current_memory_id);
    db.run(
      `UPDATE consolidation_identities SET state='retired',state_reason='entity_removed',
         state_since_ms=?,entity_id=NULL,change_generation=change_generation+1,updated_ms=? WHERE id=?`,
      nowMs, nowMs, identity.id,
    );
    db.run(
      `UPDATE maintenance_queue SET state='cancelled',finished_ms=?,claimed_by=NULL,claim_token=NULL,
         lease_until_ms=NULL,updated_ms=? WHERE identity_id=? AND state IN ('pending','retry','awaiting_foreground')`,
      nowMs, nowMs, identity.id,
    );
  }
  if (changed.size > 0) store.bumpMemoryRevision();
  clearObservationCache(db);
  return changed;
}

/** 实体合并：受影响身份待核验，不覆盖丢弃（F02）。 */
export function propagateEntityMerge(
  db: DbAdapter, store: Store, fromEntityId: string, toEntityId: string, nowMs: number,
): Set<string> {
  const changed = propagateObservationChange(db, store, {
    entityIds: [fromEntityId, toEntityId], reason: 'entity_merged', nowMs,
  });
  return changed;
}

/* ------------------------------ D01 候选发现 ------------------------------ */

/** HF14-01 治理可见 scope 的 SQL 谓词（COUNT/LIMIT 前过滤，参数全绑定）。 */
function governableScopeClause(
  gov: GovernanceAccess, scopeExpr: string, scopeIdExpr: string,
): { clause: string; params: string[] } {
  if (gov.owner) return { clause: '1=1', params: [] };
  const parts: string[] = [];
  const params: string[] = [];
  const allowed = gov.access.allowedScopes;
  const ok = (scope: string) => allowed === null || allowed.has(scope);
  if (ok('global')) { parts.push(`(${scopeExpr}='global' AND ${scopeIdExpr}='*')`); }
  if (ok('project') && gov.access.projectId !== null) {
    parts.push(`(${scopeExpr}='project' AND ${scopeIdExpr}=?)`);
    params.push(gov.access.projectId);
  }
  if (ok('conversation') && gov.access.conversationScopeId !== null) {
    parts.push(`(${scopeExpr}='conversation' AND ${scopeIdExpr}=?)`);
    params.push(gov.access.conversationScopeId);
  }
  return { clause: parts.length > 0 ? `(${parts.join(' OR ')})` : '1=0', params };
}

export type CandidateInput = {
  scope: MemoryScope; scopeId: string; focusMemoryId?: string; topicKey?: string;
  facetKey?: string; entityId?: string;
  limit?: number; offset?: number; nowMs?: number; viewId?: string;
  /** S01: 协调层异步预计算的 Embedding 命中（同步注入，Core 权威复验）。 */
  /** Foreground-declared explicit facet/entity association for ordinary facts
   * (S02/S04): unbound ordinary facts are potential governance candidates,
   * never confirmed facet/entity support. */
  associations?: { memoryId: string; facetKey?: string; entityId?: string }[];
  /** HF14-01 HTTP 恒传入；未绑定/异项目 scope 返回空集合与零计数。 */
  governance?: GovernanceContext;
  embeddingCandidates?: EmbeddingCandidateHit[] | null;
  embeddingDegradation?: string | null;
  embeddingIdentity?: EmbeddingExpectedIdentity | null;
};
export function observationCandidates(db: DbAdapter, store: Store, input: CandidateInput): Record<string, unknown> {
  const nowMs = input.nowMs ?? Date.now();
  const limit = Math.min(50, Math.max(1, input.limit ?? 20));
  const offset = Math.max(0, input.offset ?? 0);
  // HF14-01 候选治理门禁在任何候选查询/计数之前：未绑定/异项目
  // scope 空集合零计数，不枚举 identity/正文/stageRows，不占配额。
  const govAccess = resolveGovernanceAccess(db, input.governance);
  const deniedCandidates = (): Record<string, unknown> => ({
    protocolVersion: 2, viewStatus: 'current',
    viewId: createHash('sha256').update(JSON.stringify([
      store.restoreEpoch(), 'governance_denied', input.scope, input.scopeId,
    ])).digest('hex').slice(0, 32),
    stageRows: {
      exact_subject: 0, identity_topic: 0, fts: 0, embedding: 0,
      recent: 0, existing_observations: 0,
    },
    embedding: { hits: 0, degradation: null, status: 'not_provided' },
    scannedRows: 0, scanBound: 500,
    totalCandidates: 0, totalPotentialCandidates: 0,
    offset, returned: 0, hasMore: false, nextOffset: null,
    candidates: [], potentialCandidates: [], existingObservations: [],
  });
  if (!canGovernScope(govAccess, input.scope, input.scopeId)) return deniedCandidates();
  const focus = input.focusMemoryId !== undefined ? getMemory(db, input.focusMemoryId) : undefined;
  if (focus !== undefined && !canGovernScope(govAccess, focus.scope, focus.scope_id)) {
    return deniedCandidates();
  }
  if (input.focusMemoryId !== undefined && focus === undefined) throw new UmcmError('NOT_FOUND', '焦点记忆不存在');
  const topic = input.topicKey !== undefined ? normalizeSubjectKey(input.topicKey)
    : focus !== undefined ? logicalTopicOf(db, focus) : undefined;
  // R12/S01/S02 multi-path bounded discovery. Returned-row budget per stage
  // (exact<=5 identity<=20 fts<=100 embedding<=50 recent<=20 existing<=50,
  // total <=500 incl. focus/existing); no LIKE scan, no Math.min disguise.
  // FTS posting scan is bounded by DF-selected grams (recallFragments) and
  // disclosed via stageRows; vector index scan disclosed via embedding diag.
  const byId = new Map<string, MemoryRow>();
  const stageRows: Record<string, number> = {};
  const addRows = (stage: string, rows: MemoryRow[]) => {
    stageRows[stage] = rows.length;
    for (const r of rows) if (!byId.has(r.id)) byId.set(r.id, r);
  };
  if (topic !== undefined) {
    addRows('exact_subject', db.all<MemoryRow>(
      `SELECT * FROM memories WHERE scope=? AND scope_id=? AND status='active' AND subject_key=?
       ORDER BY updated_ms DESC LIMIT 5`, input.scope, input.scopeId, topic));
    if (hasObservationTables(db)) {
      addRows('identity_topic', db.all<MemoryRow>(
        `SELECT m.* FROM consolidation_identities ci JOIN memories m ON m.id=ci.current_memory_id
         WHERE ci.scope=? AND ci.scope_id=? AND ci.topic_key=? AND m.status='active' LIMIT 20`,
        input.scope, input.scopeId, topic));
    }
  }
  const queryText = [topic ?? '', focus?.text ?? '', focus?.subject_key ?? '',
    ...(focus !== undefined ? JSON.parse(focus.keywords_json || '[]') as string[] : [])].join(' ');
  const expr = buildRecallExpression(recallFragments(queryText, 12));
  if (expr.length > 0) {
    try {
      addRows('fts', db.all<MemoryRow>(
        `SELECT m.* FROM memory_fts JOIN memories m ON m.id=memory_fts.memory_id
         WHERE memory_fts MATCH ? AND m.scope=? AND m.scope_id=? AND m.status='active'
         ORDER BY bm25(memory_fts) ASC LIMIT 100`, expr, input.scope, input.scopeId));
    } catch { stageRows.fts = 0; }
  } else stageRows.fts = 0;
  // S01 embedding stage: batch IN + authoritative revalidation (scope/status/
  // revision/fingerprint/identity); suppression unified in scoring loop.
  const embeddingScores = new Map<string, number>();
  const hits = (input.embeddingCandidates ?? []).slice(0, 50);
  if (hits.length > 0) {
    const rows = db.all<MemoryRow>(
      `SELECT * FROM memories WHERE id IN (SELECT value FROM json_each(?))
       AND scope=? AND scope_id=? AND status='active'`,
      JSON.stringify(hits.map((h) => h.memoryId)), input.scope, input.scopeId);
    const byHitId = new Map(rows.map((r) => [r.id, r]));
    const accepted: MemoryRow[] = [];
    for (const hit of hits) {
      const row = byHitId.get(hit.memoryId);
      if (row === undefined || !Number.isFinite(hit.score)) continue;
      if (hit.revision !== undefined && hit.revision !== row.revision) continue;
      if (hit.contentFingerprint != null
        && hit.contentFingerprint !== contentFingerprint(canonicalMemoryText(row))) continue;
      const exp = input.embeddingIdentity;
      if (exp != null && ((exp.providerId !== undefined && hit.providerId !== undefined && hit.providerId !== exp.providerId)
        || (exp.modelId !== undefined && hit.modelId !== undefined && hit.modelId !== exp.modelId)
        || (exp.dimension !== undefined && hit.dimension !== undefined && hit.dimension !== exp.dimension))) continue;
      embeddingScores.set(row.id, hit.score);
      accepted.push(row);
    }
    addRows('embedding', accepted);
  } else stageRows.embedding = 0;
  addRows('recent', db.all<MemoryRow>(
    `SELECT * FROM memories WHERE scope=? AND scope_id=? AND status='active'
     ORDER BY updated_ms DESC LIMIT 20`, input.scope, input.scopeId));
  const rows = [...byId.values()];
  primeObservationCandidates(db, rows);
  const suppression = buildMemorySuppressionIndex(db, store);
  const focusGrams = new Set(focus !== undefined ? toGrams(focus.text) : []);
  const scored: { row: MemoryRow; score: number; relation: string; blockers: string[]; rowTopic: string; association: string }[] = [];
  for (const row of rows) {
    if (focus !== undefined && row.id === focus.id) continue;
    if (suppression.suppressed(row)) continue;
    const rowIdentity = identityByMemory(db, row.id);
    if (rowIdentity !== undefined && input.facetKey !== undefined
      && rowIdentity.facet_key !== normalizeFacetKey(input.facetKey)) continue;
    if (rowIdentity !== undefined && input.entityId !== undefined
      && rowIdentity.entity_id !== input.entityId) continue;
    // S02/S04 association contract: explicit facet/entity scope requires an
    // explicit association (identity mapping or foreground declaration);
    // otherwise the row is only a potential (unbound) governance candidate.
    const declared = (input.associations ?? []).find((a) => a.memoryId === row.id);
    let association = 'unscoped';
    if (input.facetKey !== undefined || input.entityId !== undefined) {
      const facetOk = input.facetKey === undefined
        || rowIdentity?.facet_key === normalizeFacetKey(input.facetKey)
        || (declared?.facetKey !== undefined
          && normalizeFacetKey(declared.facetKey) === normalizeFacetKey(input.facetKey));
      const entityOk = input.entityId === undefined
        || rowIdentity?.entity_id === input.entityId
        || declared?.entityId === input.entityId;
      association = facetOk && entityOk ? 'explicit' : 'unbound_potential';
    }
    const rowTopic = rowIdentity !== undefined ? rowIdentity.topic_key : row.subject_key;
    let score = 0;
    if (topic !== undefined && rowTopic === topic) score += 4;
    const embScore = embeddingScores.get(row.id);
    if (embScore !== undefined) score += 2 * Math.max(0, embScore);
    if (focus !== undefined) {
      const b = new Set(toGrams(row.text));
      let overlap = 0;
      for (const t of b) if (focusGrams.has(t)) overlap += 1;
      score += Math.min(3, overlap);
      const embAdmit = embScore !== undefined && embScore >= 0.3;
      if (rowTopic !== topic && overlap === 0 && !embAdmit) continue;
    } else if ((topic === undefined || rowTopic !== topic)
      && !(embScore !== undefined && embScore >= 0.3)) continue;
    scored.push({ row, score, relation: 'related', blockers: [] as string[], rowTopic, association });
  }
  scored.sort((x, y) => y.score - x.score || y.row.updated_ms - x.row.updated_ms || x.row.id.localeCompare(y.row.id));
  const confirmed = scored.filter((c) => c.association !== 'unbound_potential');
  const potential = scored.filter((c) => c.association === 'unbound_potential');
  const page = confirmed.slice(offset, offset + limit);
  // Relation triage only for displayed page rows (bounded), not all candidates.
  if (focus !== undefined) {
    for (const c of page) {
      const assessment = assessFactPairWithEntities(db,
        { text: focus.text, subjectKey: topic ?? focus.subject_key, scope: focus.scope, scopeId: focus.scope_id, validFromMs: focus.valid_from_ms, validToMs: focus.valid_to_ms },
        { text: c.row.text, subjectKey: c.rowTopic, scope: c.row.scope, scopeId: c.row.scope_id, validFromMs: c.row.valid_from_ms, validToMs: c.row.valid_to_ms });
      c.relation = assessment.relation;
      c.blockers = assessment.blockers;
    }
  }
  const identities = !hasObservationTables(db) ? []
    : topic !== undefined
      ? db.all<IdentityRow>(
        `SELECT * FROM consolidation_identities WHERE scope=? AND scope_id=? AND state<>'retired'
         AND topic_key=? ${input.facetKey !== undefined ? 'AND facet_key=?' : ''}
         ${input.entityId !== undefined ? 'AND entity_id=?' : ''}
         ORDER BY updated_ms DESC LIMIT 50`,
        input.scope, input.scopeId, topic,
        ...(input.facetKey !== undefined ? [normalizeFacetKey(input.facetKey)] : []),
        ...(input.entityId !== undefined ? [input.entityId] : []))
      : [...new Map(scored.map((c) => identityByMemory(db, c.row.id))
          .filter((i): i is IdentityRow => i !== undefined && i.state !== 'retired')
          .map((i) => [i.id, i])).values()].slice(0, 50);
  stageRows.existing_observations = identities.length;
  const scanned = Object.values(stageRows).reduce((a, b) => a + b, 0)
    + (focus !== undefined ? 1 : 0);
  const normalizedAssociations = [...(input.associations ?? [])]
    .map((a) => [a.memoryId,
      a.facetKey !== undefined ? normalizeFacetKey(a.facetKey) : '',
      a.entityId ?? ''])
    .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
  const viewId = createHash('sha256').update(JSON.stringify([
    store.restoreEpoch(), govAccess.owner, govAccess.access.projectId,
    govAccess.access.conversationScopeId,
    input.scope, input.scopeId, topic ?? '',
    input.facetKey !== undefined ? normalizeFacetKey(input.facetKey) : '',
    input.entityId ?? '', normalizedAssociations,
    focus?.id ?? '', focus?.revision ?? 0,
    scored.map((c) => [c.row.id, c.row.revision, c.association,
      identityByMemory(db, c.row.id)?.state ?? '',
      identityByMemory(db, c.row.id)?.change_generation ?? 0]),
    identities.map((i) => [i.id, i.state, i.change_generation]),
    [...embeddingScores.entries()].sort(), input.embeddingDegradation ?? null,
  ])).digest('hex').slice(0, 32);
  if (input.viewId !== undefined && input.viewId !== viewId) {
    return { protocolVersion: 2, viewStatus: 'stale', viewId, candidates: [], potentialCandidates: [],
      existingObservations: [], scannedRows: scanned, scanBound: 500, stageRows,
      totalCandidates: confirmed.length, offset, returned: 0, hasMore: false, nextOffset: null };
  }
  return {
    protocolVersion: 2, viewStatus: 'current', viewId, stageRows,
    embedding: { hits: embeddingScores.size,
      degradation: input.embeddingDegradation ?? null,
      status: input.embeddingCandidates == null ? 'not_provided'
        : embeddingScores.size > 0 ? 'ready' : 'degraded_or_empty' },
    scannedRows: scanned, scanBound: 500,
    totalCandidates: confirmed.length, totalPotentialCandidates: potential.length,
    offset, returned: page.length,
    hasMore: offset + page.length < confirmed.length,
    nextOffset: offset + page.length < confirmed.length ? offset + page.length : null,
    candidates: page.map(({ row, score, relation, blockers, association }) => {
      const summary = evidenceSummary(db, row.id, row.revision);
      const identity = identityByMemory(db, row.id);
      return {
        association,
        candidateId: createHash('sha256').update(JSON.stringify([
          focus?.id ?? '', focus?.revision ?? 0, row.id, row.revision, relation,
        ])).digest('hex').slice(0, 32),
        memoryId: row.id, revision: row.revision, subjectKey: row.subject_key,
        kind: row.kind, score, relation, blockers,
        independentEvidence: identity !== undefined
          ? effectiveSupportProjection(db, store, row.id, row.revision, nowMs).independentSupport
          : summary.independent,
        hasHumanDirect: summary.directCount + summary.correctionCount > 0,
        isObservation: identity !== undefined,
        observationState: identity?.state ?? null,
        eligible: observationCurrentEligible(db, store, row, nowMs),
        governanceOnly: identity !== undefined && !observationCurrentEligible(db, store, row, nowMs),
        textPreview: identity !== undefined && !observationCurrentEligible(db, store, row, nowMs)
          ? null : row.text.slice(0, 200),
      };
    }),
    potentialCandidates: potential.slice(0, limit).map((c) => ({
      memoryId: c.row.id, revision: c.row.revision, subjectKey: c.row.subject_key,
      association: c.association, governanceOnly: true,
      note: 'unbound ordinary fact: explicit facet/entity association required before use as support',
    })),
    existingObservations: identities.map((i) => ({
      identityId: i.id, topicKey: i.topic_key, facetKey: i.facet_key,
      granularity: i.granularity, state: i.state, currentMemoryId: i.current_memory_id,
      verifiedRevision: i.verified_revision, changeGeneration: i.change_generation,
    })),
  };
}

/* ------------------------------ D02 归纳提交 ------------------------------ */

/** R08: foreground resolution settles awaiting/pending up to generation. */
export function settleQueueForIdentity(db: DbAdapter, identityId: string, generation: number, nowMs: number): void {
  db.run(
    `UPDATE maintenance_queue SET state='done',finished_ms=?,claimed_by=NULL,claim_token=NULL,
       lease_until_ms=NULL,updated_ms=?
     WHERE identity_id=? AND state IN ('awaiting_foreground','pending','retry')
       AND (target_generation IS NULL OR target_generation<=?)`,
    nowMs, nowMs, identityId, generation);
}

export type ObservationSubmitInput = {
  scope: MemoryScope; scopeId: string; topicKey: string; facetKey: string;
  entityId?: string | null; granularity: 'overview' | 'aspect' | 'detail';
  kind?: string; text: string; keywords?: string[];
  sources: { memoryId: string; revision: number; role: 'support' | 'contradict' | 'context';
    required?: boolean; aspects?: string[]; historical?: boolean;
    /** R29 foreground structured claim declaration (object/qualifier/stance). */
    claim?: ClaimDeclaration }[];
  /** S21 necessary aspects: each must be covered by a support source declaring it. */
  requiredAspects?: string[];
  /** S33 foreground-confirmed synonym facet: reuse that identity, never duplicate. */
  confirmedSynonymFacetKey?: string;
  /** S11 trajectory: historical sources bind exact past intervals, current
   * conclusion stays separate; expired sources only via historical declaration. */
  historyMode?: 'current' | 'trajectory';
  evidenceRefs: MemorySourceRef[];
  validFromMs?: number | null; validToMs?: number | null;
  reason: string; expectedGeneration?: number; restoreEpoch?: string;
  /** R10 persistent request identity (mutations ledger). HTTP requires both. */
  operationId?: string; sourceId?: string;
  /** 显式重新核验退休/待核验身份（owner/前台治理动作）。 */
  reverify?: boolean;
  /**
   * HF7-01 旧兼容字段（HF5 真实成功 submit 形状，Adapter 扁平 schema 本就
   * 允许且透传）：只作只读一致性核对，与 scope/scopeId/topicKey/facetKey
   * （或 confirmedSynonymFacetKey）/entityId/granularity 解析出的稳定
   * identity 不一致时明确拒绝；不重定位、不跨 identity 更新、不取代稳定
   * identity 解析与 expectedGeneration/来源/证据控制。省略/null=未提供。
   * 不进入 ledger canonical hash（HF5 HTTP 提取时丢弃该字段，历史请求
   * 精确重放语义不变）。
   */
  identityId?: string | null;
  /** HF14-01 内部治理 caller；不入 canonical hash，读回/重放重新授权。 */
  callerContext?: CallerContextInput;
};

/**
 * HF6 P0 Observation submit 参数契约（Core 唯一运行时校验，HTTP 入口与
 * 公共 submitObservation 共用；Adapter tool-contract.js 镜像同一合同）。
 *
 * 必填矩阵：scope/scopeId/topicKey/facetKey/text/sources/evidenceRefs；
 * granularity HTTP 缺省 aspect（公共入口须显式给出合法值），kind/keywords/
 * entityId/validFromMs/validToMs/requiredAspects/confirmedSynonymFacetKey/
 * historyMode/expectedGeneration/reverify/restoreEpoch 可选（保持既有缺省
 * 语义：validFrom/validTo 省略=保持、null=清除）。
 * sources[i]：memoryId/revision/role(support|contradict|context) 必填，
 * required 缺省 true、aspects/historical/claim 可选，claim 只有
 * objectKey/stance 必填 + qualifierKey/aspectKey 可选。
 * evidenceRefs[i]：eventId/quote/role(direct|support|correction) 全部显式
 * 必填。Observation 已发行契约从未声明 role 可省略或缺省 direct（与
 * memory_manage 的 parseEvidenceRefs 缺省 direct 是两套合同，不得混用）：
 * 缺失/null/非法一律结构化 INVALID_INPUT 精确到 evidenceRefs[i].role，
 * 不推定 direct、不升级证据、不落到写入绑定崩成 500。
 * 结构校验在写事务与幂等账本消费之前执行；合法旧请求字段值原样保留
 * （不规范化改写），canonical hash/历史回执/身份不变。
 *
 * HF7-01：identityId 为已知旧兼容字段（见 ObservationSubmitInput.identityId），
 * 恢复 HF5 真实成功 submit 形状；它不是放开任意未知字段——其他 action
 * 专属字段（focusMemoryId/associations/limit/offset/viewId/mode）与任意
 * 未知字段仍 INVALID_INPUT 并指明归属。identityId 一致性核对在新请求
 * execute 内、任何写入之前执行（账本精确重放不经 execute，历史回执
 * 不受核对阻断）；identityId 不进入 canonical/legacy hash。
 */
export const OBSERVATION_SOURCE_ROLES = ['support', 'contradict', 'context'] as const;
export const OBSERVATION_EVIDENCE_ROLES = ['direct', 'support', 'correction'] as const;
const OBS_SUBMIT_FIELDS = [
  'scope', 'scopeId', 'topicKey', 'facetKey', 'entityId', 'granularity', 'kind',
  'text', 'keywords', 'sources', 'requiredAspects', 'confirmedSynonymFacetKey',
  'historyMode', 'evidenceRefs', 'validFromMs', 'validToMs', 'reason',
  'expectedGeneration', 'restoreEpoch', 'operationId', 'sourceId', 'reverify',
  'identityId', 'callerContext',
] as const;
/** 其他 Observation action 专属字段：submit 携入明确拒绝并指明归属，不静默吞掉。 */
const OBS_SUBMIT_INAPPLICABLE: Record<string, string> = {
  focusMemoryId: 'candidates', associations: 'candidates',
  limit: 'candidates/detail/maintenance 分页', offset: 'candidates/detail/maintenance 分页',
  viewId: 'candidates/detail/maintenance 分页', mode: 'maintenance',
};
const OBS_SOURCE_FIELDS = ['memoryId', 'revision', 'role', 'required', 'aspects', 'historical', 'claim'] as const;
const OBS_EVIDENCE_FIELDS = ['eventId', 'quote', 'role'] as const;

function obsPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}
function obsReqString(v: unknown, field: string, max: number, hint = ''): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > max) {
    throw invalid(`${field} 必填 1..${max} 字符字符串${hint}`);
  }
  return v;
}
function obsOptString(v: unknown, field: string, max: number): string | undefined {
  if (v === undefined) return undefined;
  return obsReqString(v, field, max);
}
function obsKey(v: unknown, field: string, max: number): string {
  const s = obsReqString(v, field, max);
  try {
    normalizeSubjectKey(s);
  } catch {
    throw invalid(`${field} 规范化后为空或超过 ${SUBJECT_KEY_MAX} 字符上限，请换用含字母/数字/汉字的键`);
  }
  return s;
}
function obsEnum<T extends string>(v: unknown, field: string, allowed: readonly T[], hint = ''): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw invalid(`${field} 必填 ${allowed.join('|')}${hint}`);
  }
  return v as T;
}

/** 结构校验（不改写任何合法值）；非法抛 INVALID_INPUT，消息精确到字段路径。 */
export function assertObservationSubmitInput(raw: unknown): asserts raw is ObservationSubmitInput {
  if (!obsPlainObject(raw)) throw invalid('submit 参数必须是对象');
  for (const k of Object.keys(raw)) {
    if (!(OBS_SUBMIT_FIELDS as readonly string[]).includes(k)) {
      const belongs = OBS_SUBMIT_INAPPLICABLE[k];
      throw invalid(belongs !== undefined
        ? `submit 不接受字段 ${k}（属于 ${belongs}），请删除后重提`
        : `submit 含未知字段 ${k}，请删除后重提（只接受 ${OBS_SUBMIT_FIELDS.join('/')}）`);
    }
  }
  const scope = obsEnum(raw.scope, 'scope', ['global', 'project', 'conversation'] as const);
  const scopeId = obsReqString(raw.scopeId, 'scopeId', 512);
  if (scope === 'global' && scopeId !== '*') throw invalid('scopeId 在 global 作用域必须是 *');
  if (scope !== 'global' && scopeId === '*') throw invalid('scopeId 在非 global 作用域不能是 *，请填对应 project/conversation ID');
  obsKey(raw.topicKey, 'topicKey', 256);
  obsKey(raw.facetKey, 'facetKey', 128);
  if (raw.entityId !== undefined && raw.entityId !== null) obsReqString(raw.entityId, 'entityId', 512);
  obsEnum(raw.granularity, 'granularity', ['overview', 'aspect', 'detail'] as const);
  if (raw.kind !== undefined) {
    obsEnum(raw.kind, 'kind', ['fact', 'preference', 'decision', 'constraint', 'experience'] as const);
  }
  const text = obsReqString(raw.text, 'text', 8000);
  if (text.trim().length === 0) throw invalid('text 必填非空归纳正文');
  if (raw.keywords !== undefined) {
    if (!Array.isArray(raw.keywords) || raw.keywords.length > 100) {
      throw invalid('keywords 必须是 ≤100 项字符串数组');
    }
    raw.keywords.forEach((k, i) => obsReqString(k, `keywords[${i}]`, 256));
  }
  if (!Array.isArray(raw.sources)) {
    throw invalid('sources 必填来源事实数组（每项 {memoryId,revision,role}，至少两条 support 由业务裁决）');
  }
  if (raw.sources.length > 100) throw invalid('sources 超过 100 项上限');
  raw.sources.forEach((s, i) => {
    const at = `sources[${i}]`;
    if (!obsPlainObject(s)) throw invalid(`${at} 必须是对象 {memoryId,revision,role,...}`);
    for (const k of Object.keys(s)) {
      if (!(OBS_SOURCE_FIELDS as readonly string[]).includes(k)) {
        throw invalid(`${at}.${k} 未知字段：来源只接受 ${OBS_SOURCE_FIELDS.join('/')}；`
          + '声明写在 sources[i].claim（仅 objectKey/qualifierKey/aspectKey/stance），'
          + '普通事实 claim 的 entityKey/temporal/relation/related* 不得带入归纳');
      }
    }
    obsReqString(s.memoryId, `${at}.memoryId`, 512, '（candidates/detail/检索回执原样）');
    if (!Number.isSafeInteger(s.revision) || (s.revision as number) < 1) {
      throw invalid(`${at}.revision 必填正整数（来源精确版本，刚查到的 revision）`);
    }
    obsEnum(s.role, `${at}.role`, OBSERVATION_SOURCE_ROLES,
      '（来源角色；与 evidenceRefs[i].role 的 direct|support|correction 是两套枚举，不要混用）');
    for (const k of ['required', 'historical'] as const) {
      if (s[k] !== undefined && s[k] !== null && typeof s[k] !== 'boolean') {
        throw invalid(`${at}.${k} 必须是布尔值`);
      }
    }
    if (s.aspects !== undefined && s.aspects !== null) {
      if (!Array.isArray(s.aspects) || s.aspects.length > DECL_LIST_MAX) {
        throw invalid(`${at}.aspects 必须是 ≤${DECL_LIST_MAX} 项方面键数组`);
      }
      s.aspects.forEach((a, j) => obsKey(a, `${at}.aspects[${j}]`, DECL_KEY_MAX));
    }
    if (s.claim !== undefined) {
      try {
        normalizeClaimDeclaration(s.claim);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'claim 声明非法';
        throw invalid(`${at}.${msg.startsWith('claim') ? msg : `claim ${msg}`}`);
      }
    }
  });
  if (raw.requiredAspects !== undefined) {
    if (!Array.isArray(raw.requiredAspects) || raw.requiredAspects.length > DECL_LIST_MAX) {
      throw invalid(`requiredAspects 必须是 ≤${DECL_LIST_MAX} 项方面键数组`);
    }
    raw.requiredAspects.forEach((a, i) => obsKey(a, `requiredAspects[${i}]`, DECL_KEY_MAX));
  }
  if (raw.confirmedSynonymFacetKey !== undefined) {
    obsKey(raw.confirmedSynonymFacetKey, 'confirmedSynonymFacetKey', 128);
  }
  if (raw.historyMode !== undefined) {
    obsEnum(raw.historyMode, 'historyMode', ['current', 'trajectory'] as const);
  }
  if (!Array.isArray(raw.evidenceRefs)) {
    throw invalid('evidenceRefs 必填真人证据引用数组（每项 {eventId,quote,role}）');
  }
  if (raw.evidenceRefs.length > 100) throw invalid('evidenceRefs 超过 100 项上限');
  raw.evidenceRefs.forEach((r, i) => {
    const at = `evidenceRefs[${i}]`;
    if (!obsPlainObject(r)) throw invalid(`${at} 必须是对象 {eventId,quote,role}`);
    for (const k of Object.keys(r)) {
      if (!(OBS_EVIDENCE_FIELDS as readonly string[]).includes(k)) {
        throw invalid(`${at}.${k} 未知字段：证据引用只接受 eventId/quote/role`);
      }
    }
    if (!Number.isSafeInteger(r.eventId) || (r.eventId as number) < 1) {
      throw invalid(`${at}.eventId 必填正整数（memory_evidence/detail 来源回执原样，不得补造）`);
    }
    if (typeof r.quote !== 'string' || r.quote.trim().length === 0 || r.quote.length > 2000) {
      throw invalid(`${at}.quote 必填非空逐字引文（empty_quote:${r.eventId as number}）：`
        + '取 memory_evidence 返回 text 中的原文片段原样填入，不要填空字符串或摘要');
    }
    obsEnum(r.role, `${at}.role`, OBSERVATION_EVIDENCE_ROLES,
      '（证据角色显式必填：direct=真人原话直接陈述/support=支持性证据/correction=纠正性证据；'
      + '缺失不推定 direct，请按该证据真实角色补齐这一字段后重提，不要原样重试）');
  });
  for (const k of ['validFromMs', 'validToMs'] as const) {
    if (raw[k] !== undefined && raw[k] !== null && !Number.isSafeInteger(raw[k])) {
      throw invalid(`${k} 必须是安全整数或 null（省略=保持，null=清除）`);
    }
  }
  if (typeof raw.validFromMs === 'number' && typeof raw.validToMs === 'number'
    && raw.validFromMs >= raw.validToMs) {
    throw invalid('validFromMs 必须早于 validToMs');
  }
  obsReqString(raw.reason, 'reason', 256);
  if (raw.expectedGeneration !== undefined
    && (!Number.isSafeInteger(raw.expectedGeneration) || (raw.expectedGeneration as number) < 0)) {
    throw invalid('expectedGeneration 必须是非负整数（乐观并发代次）');
  }
  obsOptString(raw.restoreEpoch, 'restoreEpoch', 512);
  obsOptString(raw.operationId, 'operationId', 256);
  obsOptString(raw.sourceId, 'sourceId', 512);
  if (raw.reverify !== undefined && typeof raw.reverify !== 'boolean') {
    throw invalid('reverify 必须是布尔值');
  }
  // HF7-01 兼容字段形状：省略/null=未提供；其余须非空字符串（一致性
  // 核对在 submitObservation 新请求路径执行，结构层不查库）。
  if (raw.identityId !== undefined && raw.identityId !== null) {
    obsReqString(raw.identityId, 'identityId', 512,
      '（detail/foreground 回执原样；submit 只作一致性核对，不取代 scope/topicKey/facetKey/granularity）');
  }
  // HF14-01 callerContext 结构校验（可信性由 HTTP sourceBindings 核验，
  // 自报不构成授权；非法形状结构化拒绝不静默吞）。
  parseCallerContextInput(raw.callerContext);
}

/**
 * HTTP submit 请求体解析：保持旧线格式缺省（granularity 缺省 aspect、
 * reason 缺省 foreground_submit、可选字符串 null=未提供、validFrom/validTo
 * null=清除），其余合法值原样透传不规范化；嵌套结构由
 * assertObservationSubmitInput 统一裁决，禁止类型断言当校验。
 */
export function parseObservationSubmitRequest(
  body: unknown, opts: { fallbackSourceId?: string } = {},
): ObservationSubmitInput {
  if (!obsPlainObject(body)) throw invalid('请求体必须是对象');
  const optStr = (v: unknown): unknown => (v === null ? undefined : v);
  const input: Record<string, unknown> = {
    scope: optStr(body.scope), scopeId: optStr(body.scopeId),
    topicKey: optStr(body.topicKey), facetKey: optStr(body.facetKey),
    entityId: body.entityId === undefined ? null : body.entityId,
    granularity: optStr(body.granularity) ?? 'aspect',
    kind: optStr(body.kind), text: optStr(body.text),
    keywords: optStr(body.keywords), sources: body.sources,
    requiredAspects: optStr(body.requiredAspects),
    confirmedSynonymFacetKey: optStr(body.confirmedSynonymFacetKey),
    historyMode: optStr(body.historyMode), evidenceRefs: body.evidenceRefs,
    validFromMs: body.validFromMs, validToMs: body.validToMs,
    reason: optStr(body.reason) ?? 'foreground_submit',
    expectedGeneration: optStr(body.expectedGeneration),
    restoreEpoch: optStr(body.restoreEpoch),
    operationId: optStr(body.operationId),
    sourceId: optStr(body.sourceId) ?? opts.fallbackSourceId,
    reverify: body.reverify,
    // HF7-01：旧兼容字段原样保留供只读一致性核对（null=未提供，与其他
    // 可选字符串同口径）；不进入 canonical hash，历史重放匹配不变。
    identityId: optStr(body.identityId),
    callerContext: body.callerContext === null ? undefined : body.callerContext,
  };
  for (const k of Object.keys(body)) {
    if (!(OBS_SUBMIT_FIELDS as readonly string[]).includes(k)) input[k] = body[k];
  }
  for (const k of Object.keys(input)) {
    if (input[k] === undefined && k !== 'entityId') delete input[k];
  }
  assertObservationSubmitInput(input);
  if (input.operationId === undefined) throw invalid('submit 需要 operationId 持久请求身份');
  if (input.sourceId === undefined) throw invalid('submit 需要 sourceId');
  return input;
}

export function submitObservation(
  db: DbAdapter, store: Store, input: ObservationSubmitInput, nowMs = Date.now(),
  opts: { governance?: GovernanceContext } = {},
): Record<string, unknown> {
  // HF6 P0：结构校验先于写事务/幂等账本消费，非法嵌套零副作用拒绝。
  assertObservationSubmitInput(input);
  // HF14-01 治理门禁先于账本重放与任何写入：未绑定/异项目/缺 caller
  // 非 global submit 整单 UNAUTHORIZED，零副作用、不泄漏历史回执。
  const governance: GovernanceContext | undefined = opts.governance
    ?? (input.callerContext !== undefined
      ? { principal: 'adapter', caller: { ...input.callerContext, trusted: false } }
      : undefined);
  const govAccess = resolveGovernanceAccess(db, governance);
  assertGovernScope(govAccess, input.scope, input.scopeId, '归纳治理写入');
  if (!hasObservationTables(db)) throw new UmcmError('STORE_UNAVAILABLE', 'schema008 未就绪', 'schema008_missing');
  if (input.restoreEpoch !== undefined && input.restoreEpoch !== store.restoreEpoch()) {
    throw new UmcmError('OPERATION_CONFLICT', 'restoreEpoch 与当前代次不一致', 'epoch_mismatch');
  }
  const topicKey = normalizeSubjectKey(input.topicKey);
  const facetKey = normalizeFacetKey(input.facetKey);
  assertNoSecrets(input.text, '归纳正文');
  if (input.sources.length < 2) throw invalid('归纳至少需要两条来源事实');
  const supportSources = input.sources.filter((s) => s.role === 'support');
  if (supportSources.length < 2) throw invalid('归纳至少需要两条 support 来源');
  const seenSources = new Map<string, string>();
  for (const s of input.sources) {
    const k = `${s.memoryId}#${s.revision}`;
    const sig = `${s.role}:${s.required === false ? 0 : 1}`;
    const prev = seenSources.get(k);
    if (prev !== undefined && prev !== sig) throw invalid('同一来源重复声明 role/required 矛盾');
    if (prev !== undefined) throw invalid('同一来源版本重复声明不增加支持');
    seenSources.set(k, sig);
  }
  const KINDS = ['fact', 'preference', 'decision', 'constraint', 'experience'];
  if (input.kind !== undefined && !KINDS.includes(input.kind)) throw invalid('kind 不合法');
  for (const [name, v] of [['validFromMs', input.validFromMs], ['validToMs', input.validToMs]] as const) {
    if (v !== undefined && v !== null && (!Number.isSafeInteger(v))) throw invalid(`${name} 非法`);
  }
  if (input.validFromMs != null && input.validToMs != null && input.validFromMs >= input.validToMs) {
    throw invalid('validFromMs 必须早于 validToMs');
  }
  const normalizeKeywords = (raw: string[] | undefined): string[] =>
    [...new Set((raw ?? []).map((k) => k.trim()).filter((k) => k.length > 0
      && k !== topicKey && k !== facetKey))];
  // R27/R29 structured declaration (persisted per dependency, see
  // encodeDepDeclaration). Aspect keys normalized like facet keys; a
  // required aspect covered only by historical support is a historical
  // claim, otherwise a current claim — persisted distinctly.
  const normAspect = (a: string): string => {
    if (!validDeclKey(a)) throw invalid('aspect 键必须是 1..128 字符');
    return normalizeSubjectKey(a);
  };
  if ((input.requiredAspects?.length ?? 0) > DECL_LIST_MAX) {
    throw invalid(`requiredAspects 超过 ${DECL_LIST_MAX} 上限`);
  }
  const requiredAspectKeys = [...new Set((input.requiredAspects ?? []).map(normAspect))];
  const sourceDecls = input.sources.map((s) => {
    if ((s.aspects?.length ?? 0) > DECL_LIST_MAX) throw invalid(`aspects 超过 ${DECL_LIST_MAX} 上限`);
    return {
      aspects: [...new Set((s.aspects ?? []).map(normAspect))],
      claim: normalizeClaimDeclaration(s.claim),
    };
  });
  const reqHistorical = requiredAspectKeys.filter((a) => {
    const covering = input.sources.filter((s, i) => s.role === 'support'
      && (sourceDecls[i] as { aspects: string[] }).aspects.includes(a));
    return covering.length > 0 && covering.every((s) => s.historical === true);
  });
  const reqCurrent = requiredAspectKeys.filter((a) => !reqHistorical.includes(a));
  const declNoteOf = (i: number): string => encodeDepDeclaration({
    v: 2, h: input.sources[i]?.historical === true ? 1 : 0,
    req: reqCurrent, reqHist: reqHistorical,
    asp: (sourceDecls[i] as { aspects: string[] }).aspects,
    ...((sourceDecls[i] as { claim?: ClaimDeclaration }).claim !== undefined
      ? { claim: (sourceDecls[i] as { claim?: ClaimDeclaration }).claim } : {}),
  });
  // R20: 当前状态校验只对新请求执行；账本精确重放在此之前由 runOperation 裁决，
  // 历史回执不因来源事后变化被阻断。
  const validateCurrent = (): Record<string, unknown> | null => {
  if (input.entityId != null) {
    const ent = db.get<{ id: string }>('SELECT id FROM entities WHERE id=?', input.entityId);
    if (ent === undefined) throw new UmcmError('NOT_FOUND', 'entityId 不存在');
  }
  // 来源裁决：精确版本、作用域、资格、非归纳源（限 1 层展开原始）
  const sourceRows: MemoryRow[] = [];
  for (const s of input.sources) {
    const row = getMemory(db, s.memoryId);
    if (row === undefined) throw new UmcmError('NOT_FOUND', `来源记忆不存在 ${s.memoryId}`);
    if (row.scope !== input.scope || row.scope_id !== input.scopeId) throw invalid('来源作用域与归纳不一致');
    if (row.revision !== s.revision) throw new UmcmError('OPERATION_CONFLICT', '来源 revision 已变化，请重新取得候选');
    if (row.status !== 'active') throw invalid('来源记忆非 active');
    const historicalOk = input.historyMode === 'trajectory' && s.historical === true
      && historicalIntervalEnded(row, nowMs);
    if (s.historical === true && row.valid_from_ms !== null && row.valid_from_ms > nowMs) {
      throw invalid('historical 来源尚未生效（valid_from 在未来），不属于已发生的历史');
    }
    if (!historicalOk && !memoryEligible(row, 'model_query', nowMs)) {
      throw invalid('来源当前时间/资格不满足（历史源须 historyMode=trajectory、逐源声明 historical 且区间已结束）');
    }
    if (s.historical === true && input.historyMode !== 'trajectory') {
      throw invalid('historical 来源声明须配合 historyMode=trajectory');
    }
    if (memorySuppressionReason(db, store, row) !== null) throw invalid('来源受控制约束');
    if (identityByMemory(db, row.id) !== undefined) {
      throw invalid('归纳不能直接以归纳为源，请展开原始事实（限 1 层）');
    }
    sourceRows.push(row);
  }
  // 证据裁决
  assertMemoryScopeOwnership(db, input.scope, input.scopeId, input.evidenceRefs.map((r) => r.eventId));
  for (const ref of input.evidenceRefs) {
    if (loadEvidenceEvent(db, ref.eventId) === undefined) {
      return { outcome: 'deferred', reason: 'evidence_not_ingested', committed: false };
    }
  }
  const check = checkEvidenceList(db, store,
    input.evidenceRefs.map((r) => ({ eventId: r.eventId, role: r.role, quote: r.quote ?? '' })),
    { purpose: 'memory' });
  if (!check.ok) throw invalid(`evidenceRefs 校验失败：${check.reason}`);
  // R05: referenced events must trace to declared sources' exact-version
  // evidence sets; each support source needs >=1 referenced event from its set.
  const sourceEventSets = new Map<string, Set<number>>();
  for (const s of input.sources) {
    const evs = db.all<{ event_id: number }>(
      'SELECT event_id FROM memory_sources WHERE memory_id=? AND revision=?',
      s.memoryId, s.revision).map((r) => r.event_id);
    sourceEventSets.set(`${s.memoryId}#${s.revision}`, new Set(evs));
  }
  const allSourceEvents = new Set<number>();
  for (const set of sourceEventSets.values()) for (const e of set) allSourceEvents.add(e);
  for (const ref of input.evidenceRefs) {
    if (!allSourceEvents.has(ref.eventId)) {
      throw invalid('evidenceRef 不属于声明来源精确版本的证据集合');
    }
  }
  for (const s of supportSources) {
    const set = sourceEventSets.get(`${s.memoryId}#${s.revision}`)!;
    if (!input.evidenceRefs.some((r) => set.has(r.eventId))) {
      throw invalid('support 来源缺少对应引用证据');
    }
  }
  const controlCheck = checkWriteControls(db, store,
    { scope: input.scope, scopeId: input.scopeId, subjectKey: topicKey }, input.evidenceRefs, 'auto');
  if (!controlCheck.allowed) throw new UmcmError('OPERATION_CONFLICT', `受遗忘控制约束：${controlCheck.reason ?? 'control_blocked'}`);
  // R16/R27: 声明投影预检——context/contradict/共享原始不凑独立支持，
  // 必要方面覆盖与持久投影同一口径，无部分写入拒绝。
  const declared = declaredSupportProjection(db, store,
    input.sources.map((x, i) => ({ ...x, note: declNoteOf(i) })),
    input.evidenceRefs, nowMs);
  // R29: Core never adjudicates semantic conflict from Chinese polarity
  // words, antonyms, or text containment. A determinable conflict exists
  // only when the foreground structured claim declarations prove the same
  // claim (same objectKey, same explicitly-declared qualifier, same aspect
  // when declared) with opposite stance in overlapping time. Unknown /
  // uncertain / differently-qualified claims are not forced either way;
  // text heuristics remain candidate hints only (assessFactPair).
  for (let i = 0; i < input.sources.length; i += 1) {
    for (let j = i + 1; j < input.sources.length; j += 1) {
      const si = input.sources[i] as typeof input.sources[number];
      const sj = input.sources[j] as typeof input.sources[number];
      if (si.role !== 'support' || sj.role !== 'support') continue;
      const ci = sourceDecls[i]?.claim; const cj = sourceDecls[j]?.claim;
      if (ci === undefined || cj === undefined) continue;
      if (ci.stance === 'uncertain' || cj.stance === 'uncertain') continue;
      if (ci.stance === cj.stance) continue;
      if (ci.objectKey !== cj.objectKey) continue;
      // Qualifier must be explicitly declared on both sides and equal;
      // absent (unknown) never proves the same qualified claim.
      if (ci.qualifierKey === undefined || cj.qualifierKey === undefined) continue;
      if (ci.qualifierKey !== cj.qualifierKey) continue;
      if (ci.aspectKey !== undefined && cj.aspectKey !== undefined
        && ci.aspectKey !== cj.aspectKey) continue;
      const a = sourceRows[i] as MemoryRow; const b = sourceRows[j] as MemoryRow;
      const overlapTime = (a.valid_from_ms ?? -Infinity) < (b.valid_to_ms ?? Infinity)
        && (b.valid_from_ms ?? -Infinity) < (a.valid_to_ms ?? Infinity);
      if (overlapTime) {
        throw invalid('support 来源结构化声明证明同主张同期对立（同对象/同限定/相反立场），须前台澄清后以 contradict 或纠错提交');
      }
    }
  }
  // S21/R27 necessary aspects coverage via the shared persistent projection
  if (declared.missingAspects.length > 0) {
    throw invalid(`必要方面未覆盖：${declared.missingAspects.join(',')}（须由 support 来源逐项声明 aspects 并真实支持）`);
  }
  if (!declared.ok && declared.unresolvedRelations.length > 0) {
    throw invalid(`归纳关系未决：来源 ${declared.unresolvedRelations.join(',')} 与目标主张的限定/对象/立场关系未证明，`
      + '不能计作确认支持；须前台澄清 qualifierKey/aspectKey/stance 或改标 context/contradict 后重提');
  }
  if (!declared.ok) {
    throw invalid(`归纳有效支持不达标：独立支持=${declared.independentSupport}`
      + ` 真人直接=${declared.humanDirectSupport} 必需源缺失=${declared.requiredMissing.length}`
      + ` 必要方面缺失=${declared.missingAspects.join(',')}`
      + '（至少两组真实独立支持且含真人 direct/correction，context/contradict 不计）');
  }
  return null;
  };

  const synonymFacet = input.confirmedSynonymFacetKey !== undefined
    ? normalizeFacetKey(input.confirmedSynonymFacetKey) : undefined;
  const key = identityKeyOf({
    scope: input.scope, scopeId: input.scopeId, topicKey,
    facetKey: synonymFacet ?? facetKey,
    entityId: input.entityId ?? null, granularity: input.granularity,
  });
  // HF7-01 identityId 只读一致性核对（新请求路径，任何写入/账本消费
  // 之前）：稳定目标只由 scope/scopeId/topicKey/facetKey（或已确认同义
  // facet）/entityId/granularity 解析；identityId 与解析结果不一致
  // （含该 ID 不存在、属其他 scope/topic/facet/granularity、或稳定目标
  // 尚不存在）明确拒绝，绝不按 identityId 重定位或跨 identity 更新。
  // 账本精确重放不经 execute（runOperation 先裁决），HF5 时期 identityId
  // 被 HTTP 丢弃而落账的旧请求重放不受此核对阻断。
  const assertIdentityIdCompat = (resolved: IdentityRow | undefined): void => {
    if (input.identityId == null) return;
    if (resolved !== undefined && resolved.id === input.identityId) return;
    throw invalid('identityId 与 scope/scopeId/topicKey/facetKey/granularity 解析的稳定归纳身份不一致'
      + '（identityId 在 submit 只作只读核对，不取代稳定身份解析、不会重定位到该 identity）；'
      + '请核对 detail/foreground 回执原样 identityId 与本次 scope/topicKey/facetKey/granularity，'
      + '或删除 identityId 后按稳定字段重提');
  };
  const execute = (): Record<string, unknown> => {
    assertIdentityIdCompat(
      db.get<IdentityRow>('SELECT * FROM consolidation_identities WHERE identity_key=?', key));
    const deferred = validateCurrent();
    if (deferred !== null) return deferred;
    return db.transaction(() => {
    // HF14-01 写事务内复核 caller 与目标 identity scope（绑定在
    // 预检后变化也不产生副作用）。
    assertGovernScope(resolveGovernanceAccess(db, governance),
      input.scope, input.scopeId, '归纳治理写入');
    let identity = db.get<IdentityRow>('SELECT * FROM consolidation_identities WHERE identity_key=?', key);
    if (identity !== undefined) {
      assertGovernScope(govAccess, identity.scope, identity.scope_id, '归纳治理写入');
    }
    // 写事务内以确切行再核对一次（值绑定到确切版本/行，非仅存在性）。
    assertIdentityIdCompat(identity);
    if (identity === undefined && synonymFacet === undefined) {
      // S33 unknown synonym: identical text+sources under another facet is
      // ambiguous — defer for foreground confirmation instead of a second active.
      const dup = db.all<IdentityRow>(
        `SELECT ci.* FROM consolidation_identities ci JOIN memories m ON m.id=ci.current_memory_id
         WHERE ci.scope=? AND ci.scope_id=? AND ci.topic_key=? AND ci.granularity=?
           AND COALESCE(ci.entity_id,'')=? AND ci.state<>'retired' AND m.text=? LIMIT 5`,
        input.scope, input.scopeId, topicKey, input.granularity, input.entityId ?? '', input.text);
      const sameSources = dup.find((d) => {
        const deps = dependenciesOf(db, d.current_memory_id as string, d.verified_revision ?? 1)
          .filter((x) => x.dep_state === 'ok').map((x) => x.to_memory_id).sort();
        const mine = input.sources.map((x) => x.memoryId).sort();
        return JSON.stringify(deps) === JSON.stringify(mine);
      });
      if (sameSources !== undefined) {
        return { outcome: 'review', reason: 'ambiguous_synonym_facet_requires_confirmation',
          committed: false, identityId: sameSources.id, state: sameSources.state,
          existingFacetKey: sameSources.facet_key };
      }
    }
    if (identity !== undefined && input.expectedGeneration !== undefined
      && identity.change_generation !== input.expectedGeneration) {
      throw new UmcmError('OPERATION_CONFLICT', 'expectedGeneration 与当前变更代次不一致');
    }
    if (identity !== undefined && identity.state === 'retired' && input.reverify !== true) {
      return {
        outcome: 'review', reason: 'identity_retired_requires_reverify', committed: false,
        identityId: identity.id, state: identity.state,
      };
    }
    // R18/R19 业务字段解析：undefined=保持现值，显式 null=清空，值=设定。
    // kind/keywords/validFrom/validTo 与正文同为业务字段，变化走正式 revision 演化。
    const currentRow = identity?.current_memory_id != null
      ? getMemory(db, identity.current_memory_id) : undefined;
    const curKeywords = currentRow !== undefined
      ? normalizeKeywords(JSON.parse(currentRow.keywords_json || '[]') as string[]) : [];
    const resolvedKind = input.kind ?? currentRow?.kind ?? 'fact';
    const resolvedKeywords = input.keywords === undefined ? curKeywords : normalizeKeywords(input.keywords);
    const resolvedFrom = input.validFromMs === undefined
      ? (currentRow?.valid_from_ms ?? null) : input.validFromMs;
    const resolvedTo = input.validToMs === undefined
      ? (currentRow?.valid_to_ms ?? null) : input.validToMs;
    if (resolvedFrom !== null && resolvedTo !== null && resolvedFrom >= resolvedTo) {
      throw invalid('有效时间范围非法：validFromMs 必须早于 validToMs');
    }
    const storedKeywords = JSON.stringify([topicKey, facetKey, ...resolvedKeywords]);
    const evolve = (current: MemoryRow): number => {
      const evolved = evolveMemoryToNextRevision(db, {
        existing: current, text: input.text,
        keywordsJson: storedKeywords, kind: resolvedKind,
        evidence: 'supported', sources: input.evidenceRefs, reason: input.reason, nowMs,
        factFromMs: resolvedFrom,
        factFromCertainty: resolvedFrom === null ? 'unknown' : 'coarse',
        factToMs: resolvedTo,
        factToCertainty: resolvedTo === null ? 'unknown' : 'coarse',
        timeSource: 'observation_submit', timePrecision: 'ms',
        changeKind: 'revise', stateNote: 'observation_update',
        closeStatus: 'superseded', closeNote: 'observation_superseded',
        linkKind: 'revises', linkNote: input.reason,
        provenanceNote: 'observation_update', createdBy: 'observation', authority: 'inferred',
      });
      db.run("UPDATE memories SET status='active',auto_recall=1 WHERE id=?", current.id);
      return evolved.nextRevision;
    };
    let memoryId: string;
    let revision: number;
    if (identity?.current_memory_id != null) {
      const current = getMemory(db, identity.current_memory_id);
      if (current === undefined) throw new UmcmError('NOT_FOUND', '归纳当前记忆不存在');
      if (current.text === input.text && identity.state === 'active'
        && identity.verified_revision === current.revision) {
        // 幂等重复提交：证据追加（真实变化才推进）
        const appended = appendEvidenceToVersion(db, {
          memoryId: current.id, revision: current.revision, sources: input.evidenceRefs, nowMs,
        });
        // R06: compare declared dependencies; legitimate change takes effect
        // below (stale-mark removed, upsert new), exact same is idempotent.
        const curDepRows = dependenciesOf(db, current.id, current.revision)
          .filter((d) => d.dep_state !== 'stale');
        const curDeps = curDepRows
          .map((d) => `${d.to_memory_id}#${d.to_revision}:${d.dep_role}:${d.dep_required}`).sort();
        const newDeps = input.sources
          .map((x) => `${x.memoryId}#${x.revision}:${x.role}:${x.required === false ? 0 : 1}`).sort();
        const depsChanged = JSON.stringify(curDeps) !== JSON.stringify(newDeps);
        // R27/R29: declaration change (aspects/qualifier/claim/required set)
        // is a real semantic change, never a same-text noop. Legacy notes
        // upgrading to the v2 declaration evolve a formal revision once.
        const curDecl = curDepRows
          .map((d) => `${d.to_memory_id}#${d.to_revision}:${d.note ?? ''}`).sort();
        const newDecl = input.sources
          .map((x, i) => `${x.memoryId}#${x.revision}:${declNoteOf(i)}`).sort();
        const declarationChanged = !depsChanged
          && JSON.stringify(curDecl) !== JSON.stringify(newDecl);
        const businessChanged = resolvedKind !== current.kind
          || JSON.stringify([...resolvedKeywords].sort()) !== JSON.stringify([...curKeywords].sort())
          || resolvedFrom !== current.valid_from_ms
          || resolvedTo !== current.valid_to_ms
          || declarationChanged;
        if (!appended.changed && !depsChanged && !businessChanged) {
          settleQueueForIdentity(db, identity.id, identity.change_generation, nowMs);
          return {
            outcome: 'noop', reason: 'already_submitted', committed: true, replayed: true,
            identityId: identity.id, memoryId: current.id, revision: current.revision, state: 'active',
            changeGeneration: identity.change_generation,
          };
        }
        if (businessChanged) {
          // 同正文业务字段变化：正式治理 revision（真实时态/关键词变化，非伪文字版）
          memoryId = current.id; revision = evolve(current);
        } else if (depsChanged) {
          const keep = new Set(input.sources.map((x) => `${x.memoryId}#${x.revision}`));
          for (const d of dependenciesOf(db, current.id, current.revision)) {
            if (!keep.has(`${d.to_memory_id}#${d.to_revision}`)) {
              db.run(`UPDATE memory_version_links SET dep_state='stale'
                WHERE from_memory_id=? AND from_revision=? AND to_memory_id=? AND to_revision=?
                AND link_kind='derived_from'`, current.id, current.revision, d.to_memory_id, d.to_revision);
            }
          }
          memoryId = current.id; revision = current.revision;
        } else {
          memoryId = current.id; revision = current.revision;
        }
      } else {
        memoryId = current.id; revision = evolve(current);
      }
    } else {
      memoryId = newId(); revision = 1;
      db.run(
        `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
           pinned,auto_recall,authority,source_required,valid_from_ms,valid_to_ms,created_ms,updated_ms,basis_event_id,control_generation)
         VALUES(?,?,?,?,?,?,?,'active','supported',1,0,1,'inferred',1,?,?,?,?,?,?)`,
        memoryId, input.scope, input.scopeId, resolvedKind, storageSubjectKey(key), input.text,
        storedKeywords, resolvedFrom, resolvedTo,
        nowMs, nowMs, input.evidenceRefs[0]?.eventId ?? null, currentControlGeneration(db, store),
      );
      db.run('INSERT INTO memory_revisions(memory_id,revision,text,reason,created_ms) VALUES(?,?,?,?,?)',
        memoryId, 1, input.text, input.reason, nowMs);
      appendEvidenceToVersion(db, { memoryId, revision: 1, sources: input.evidenceRefs, nowMs, touchMemory: false });
      writeVersionState(db, {
        memoryId, revision: 1,
        factFromMs: resolvedFrom, factFromCertainty: resolvedFrom === null ? 'unknown' : 'coarse',
        factToMs: resolvedTo, factToCertainty: resolvedTo === null ? 'unknown' : 'coarse',
        timeSource: 'observation_submit', timePrecision: 'ms', factStatus: 'asserted',
        recordedMs: nowMs, recognizedUntilMs: null, changeKind: 'initial',
        evidenceEventId: input.evidenceRefs[0]?.eventId ?? null, note: 'observation_submit', nowMs,
      });
      syncCurrentProjection(db, memoryId, 1);
      reindexMemory(db, memoryId);
    }
    // 依赖边（精确版本）+ R27/R29 结构化声明持久绑定
    for (const [srcIndex, s] of input.sources.entries()) {
      recordVersionLink(db, {
        from: { memoryId, revision }, to: { memoryId: s.memoryId, revision: s.revision },
        linkKind: 'derived_from', certainty: 'confirmed',
        evidenceEventId: input.evidenceRefs[0]?.eventId ?? null,
        createdBy: 'observation', nowMs, note: declNoteOf(srcIndex),
        depRole: s.role, depRequired: s.required !== false, depState: 'ok',
      });
      db.run(
        `UPDATE memory_version_links SET dep_role=?,dep_required=?,dep_state='ok',note=?
         WHERE from_memory_id=? AND from_revision=? AND to_memory_id=? AND to_revision=? AND link_kind='derived_from'`,
        s.role, s.required === false ? 0 : 1, declNoteOf(srcIndex),
        memoryId, revision, s.memoryId, s.revision,
      );
      addProvenanceEdge(db, {
        fromKind: 'memory_version', fromId: `${memoryId}#${revision}`,
        toKind: 'memory_version', toId: `${s.memoryId}#${s.revision}`,
        relation: 'wasDerivedFrom', certainty: 'confirmed', nowMs, note: 'observation_dependency',
      });
    }
    for (const ref of input.evidenceRefs) {
      addProvenanceEdge(db, {
        fromKind: 'memory_version', fromId: `${memoryId}#${revision}`,
        toKind: 'event', toId: String(ref.eventId),
        relation: 'wasDerivedFrom', certainty: 'confirmed', nowMs, note: 'observation_evidence',
      });
    }
    const proj = effectiveSupportProjection(db, store, memoryId, revision, nowMs);
    if (!proj.ok) {
      throw invalid(`归纳有效支持不达标：独立支持=${proj.independentSupport} 真人直接=${proj.humanDirectSupport}`);
    }
    const fingerprint = verificationFingerprint(db, memoryId, revision);
    if (identity === undefined) {
      const id = randomUUID();
      db.run(
        `INSERT INTO consolidation_identities(id,identity_key,scope,scope_id,topic_key,facet_key,entity_id,
           granularity,current_memory_id,verified_revision,verified_fingerprint,state,state_reason,
           state_since_ms,last_verified_ms,change_generation,processed_generation,created_ms,updated_ms)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,'active','submitted',?,?,1,1,?,?)`,
        id, key, input.scope, input.scopeId, topicKey, facetKey, input.entityId ?? null,
        input.granularity, memoryId, revision, fingerprint, nowMs, nowMs, nowMs, nowMs,
      );
      identity = identityById(db, id) as IdentityRow;
    } else {
      db.run(
        `UPDATE consolidation_identities SET current_memory_id=?,verified_revision=?,verified_fingerprint=?,
           state='active',state_reason=?,state_since_ms=?,last_verified_ms=?,
           change_generation=change_generation+1,processed_generation=change_generation+1,updated_ms=?
         WHERE id=?`,
        memoryId, revision, fingerprint,
        identity.state === 'retired' ? 'reverified' : 'submitted', nowMs, nowMs, nowMs, identity.id,
      );
      identity = identityById(db, identity.id) as IdentityRow;
    }
    db.run('UPDATE consolidation_identities SET verified_fingerprint=? WHERE id=?',
      verificationFingerprint(db, memoryId, revision), identity.id);
    identity = identityById(db, identity.id) as IdentityRow;
    settleQueueForIdentity(db, identity.id, identity.change_generation, nowMs);
    const finalRow = getMemory(db, memoryId) as MemoryRow;
    const postVerdict = observationCurrentVerdict(db, store, finalRow, nowMs);
    if (!postVerdict.eligible) {
      throw new UmcmError('OPERATION_CONFLICT', `归纳提交后当前资格不成立:${postVerdict.reason}`, 'observation_postcondition_failed');
    }
    store.bumpMemoryRevision();
    return {
      outcome: 'applied', committed: true, identityId: identity.id, identityKey: key,
      memoryId, revision, state: 'active', independentEvidence: proj.independentSupport,
      support: { independentSupport: proj.independentSupport,
        humanDirectSupport: proj.humanDirectSupport, supportSources: proj.supportSources,
        contextSources: proj.contextSources, contradictSources: proj.contradictSources,
        historicalDependencies: proj.historicalDependencies,
        historicalEvidence: proj.historicalEvidence,
        requiredAspects: proj.requiredAspects, missingAspects: proj.missingAspects,
        aspectCoverage: proj.aspectCoverage, declarationState: proj.declarationState,
        unresolvedRelations: proj.unresolvedRelations,
        conflictingRelations: proj.conflictingRelations },
      changeGeneration: identity.change_generation,
    };
  });
  };
  if (input.operationId === undefined) {
    const out = execute();
    clearObservationCache(db, { addIdentityMemoryIds: typeof out.memoryId === 'string' ? [out.memoryId] : [] });
    // HF8-02 无账本身份的首次执行同样不是重放（真实 noop 仍 noop）。
    return out.committed === true ? { ...out, replayed: false } : out;
  }
  // R10/R20: persistent request identity via mutations ledger. Ledger match
  // is decided BEFORE any current-state validation (inside execute), so an
  // exact retry returns the historical receipt + current governed projection
  // even if sources later changed; same key + different canonical content
  // conflicts; new requests run full current validation in execute().
  const field = (v: number | null | undefined) =>
    v === undefined ? { set: false } : { set: true, value: v };
  const hasSemanticDecl = (input.requiredAspects?.length ?? 0) > 0
    || synonymFacet !== undefined || input.historyMode === 'trajectory'
    || input.sources.some((x) => (x.aspects?.length ?? 0) > 0 || x.historical === true
      || x.claim !== undefined);
  const hasClaimDecl = input.sources.some((x) => x.claim !== undefined);
  const canonical = {
    // No new declarations: byte-identical to Rework2 v2 so exact retries of
    // Rework2 operations replay (R20). New declarations use v3.
    // HF7-01: identityId deliberately excluded (HF5 HTTP dropped it before
    // hashing; including it would break exact replay of historical requests
    // and change persisted operation identity). Adapter operationId still
    // hashes the body including identityId, so via Adapter with/without
    // identityId are distinct operationIds converging via existing noop /
    // expectedGeneration-conflict semantics, while via
    // HTTP the same operationId replays regardless of identityId presence.
    v: hasSemanticDecl ? 3 : 2, scope: input.scope, scopeId: input.scopeId, topicKey, facetKey,
    entityId: input.entityId ?? null, granularity: input.granularity,
    kind: input.kind ?? null, text: input.text,
    keywords: input.keywords === undefined ? null
      : [...normalizeKeywords(input.keywords)].sort(),
    sources: [...input.sources]
      .map((x) => ({ memoryId: x.memoryId, revision: x.revision, role: x.role,
        required: x.required !== false }))
      .sort((a, b) => `${a.memoryId}#${a.revision}`.localeCompare(`${b.memoryId}#${b.revision}`)),
    evidenceRefs: [...input.evidenceRefs]
      .map((r) => ({ eventId: r.eventId, role: r.role, quote: r.quote ?? '' }))
      .sort((a, b) => a.eventId - b.eventId),
    validFromMs: field(input.validFromMs), validToMs: field(input.validToMs),
    expectedGeneration: input.expectedGeneration ?? null,
    reverify: input.reverify === true,
    ...(hasSemanticDecl ? {
      requiredAspects: [...(input.requiredAspects ?? [])].sort(),
      confirmedSynonymFacetKey: synonymFacet ?? null,
      historyMode: input.historyMode ?? 'current',
      sourceAspects: [...input.sources].map((x, i) => ({
        memoryId: x.memoryId, aspects: [...(x.aspects ?? [])].sort(),
        historical: x.historical === true,
        // Claim participates only when declared, preserving Rework3/4 v3
        // canonical hashes for claim-free exact retries (R20).
        ...(hasClaimDecl ? { claim: sourceDecls[i]?.claim ?? null } : {}) }))
        .sort((a, b) => a.memoryId.localeCompare(b.memoryId)),
    } : {}),
  };
  // Rework1 canonical format compatibility: a stored hash matching the legacy
  // encoding of the same request is verifiably the same operation; anything
  // else conflicts. Legacy hash is never rewritten.
  const legacyCanonical = {
    scope: input.scope, scopeId: input.scopeId, topicKey, facetKey,
    entityId: input.entityId ?? null, granularity: input.granularity, kind: input.kind,
    text: input.text, keywords: input.keywords ?? [],
    sources: [...input.sources].sort((a, b) => a.memoryId.localeCompare(b.memoryId)),
    evidenceRefs: input.evidenceRefs, validFromMs: input.validFromMs ?? null,
    validToMs: input.validToMs ?? null, expectedGeneration: input.expectedGeneration ?? null,
  };
  const sourceId = input.sourceId ?? 'observation';
  const existing = db.get<{ request_sha256: string }>(
    'SELECT request_sha256 FROM mutations WHERE source_id=? AND operation_id=?',
    sourceId, input.operationId);
  const hash = existing !== undefined
    && existing.request_sha256 === requestHash(legacyCanonical)
    && existing.request_sha256 !== requestHash(canonical)
    ? existing.request_sha256 : requestHash(canonical);
  const notCommitted = (out: Record<string, unknown>) => {
    const marker = new Error('observation_not_committed') as Error & { out?: unknown };
    marker.out = out;
    throw marker;
  };
  try {
    return db.transaction(() => {
      // HF8-02 runOperation 的 replay 投影在首次写入也会被调用（共享投影），
      // 不能据此把首次成功标成 replayed。捕获首次执行实际 outcome，
      // 以 runOperation 的真实 replayed 事实组装回执：首次保留实际
      // outcome（applied/noop）+ HF7 实时资格投影（eligible/
      // historicalState/support 等），历史重放仍用历史身份+当前资格。
      // 不改 runOperation 契约、不改旧持久 receipt/hash。
      let firstOut: Record<string, unknown> | null = null;
      const r = runOperation(db, sourceId, input.operationId as string,
        'memory.observation_submit', hash,
        () => {
          const out = execute();
          if (out.committed !== true) notCommitted(out);
          firstOut = out;
          return { ...out, action: 'observation_submit', objectId: String(out.memoryId ?? out.identityId ?? ''),
            revision: typeof out.revision === 'number' ? out.revision : undefined,
            state: typeof out.state === 'string' ? out.state : undefined } as never;
        }, nowMs,
        (stored) => {
          const identity = db.get<IdentityRow>('SELECT * FROM consolidation_identities WHERE identity_key=?', key);
          const row = identity?.current_memory_id != null ? getMemory(db, identity.current_memory_id) : undefined;
          const eligible = row !== undefined
            ? observationCurrentEligible(db, store, row, nowMs) : false;
          const proj = row !== undefined
            ? effectiveSupportProjection(db, store, row.id, row.revision, nowMs) : null;
          return { outcome: 'replayed', committed: true, replayed: true,
            identityId: identity?.id ?? null, memoryId: stored.objectId,
            revision: row?.revision ?? stored.revision ?? null,
            historicalState: stored.state ?? null,
            state: identity?.state ?? stored.state ?? null,
            eligible,
            independentEvidence: proj?.independentSupport ?? 0,
            support: proj === null ? null : {
              independentSupport: proj.independentSupport,
              humanDirectSupport: proj.humanDirectSupport,
              supportSources: proj.supportSources, contextSources: proj.contextSources,
              contradictSources: proj.contradictSources,
              historicalDependencies: proj.historicalDependencies,
              historicalEvidence: proj.historicalEvidence,
        requiredAspects: proj.requiredAspects, missingAspects: proj.missingAspects,
        aspectCoverage: proj.aspectCoverage, declarationState: proj.declarationState,
        unresolvedRelations: proj.unresolvedRelations,
        conflictingRelations: proj.conflictingRelations },
            changeGeneration: identity?.change_generation ?? null } as never;
        });
      clearObservationCache(db, { addIdentityMemoryIds: typeof r.receipt.memoryId === 'string' ? [r.receipt.memoryId as string] : [] });
      const first = firstOut as Record<string, unknown> | null;
      if (r.replayed || first === null) return r.receipt as Record<string, unknown>;
      const projected = r.receipt as Record<string, unknown>;
      return {
        ...projected,
        ...first,
        // 首次资格以同事务实时投影为准（execute 的 applied 回执不含
        // eligible/historicalState，不得因合并丢失或编造）。
        ...(projected.eligible !== undefined ? { eligible: projected.eligible } : {}),
        ...(projected.historicalState !== undefined
          ? { historicalState: projected.historicalState } : {}),
        ...(first.support === undefined && projected.support !== undefined
          ? { support: projected.support } : {}),
        replayed: false,
      };
    });
  } catch (err) {
    const out = (err as { out?: Record<string, unknown> }).out;
    if (out !== undefined) { clearObservationCache(db); return out; }
    throw err;
  }
}

/* ------------------------------ D03/D06 维护运行 ------------------------------ */

export type MaintenanceItem = {
  id: string; identity_id: string | null; kind: string;
  target_generation: number | null; attempts: number;
};

/**
 * S49 completion boundary: claim credential/lease/epoch/generation are
 * re-verified inside the business transaction BEFORE any identity write.
 * A stale claim has zero business effect; a fresh claim may complete.
 * Exported as the internal shared primitive (no new public Host endpoint).
 */
export function completeClaimedMaintenance(
  db: DbAdapter, store: Store, item: MaintenanceItem, token: string,
  nowMs: number, opts: { failIdentityIds?: Set<string> } = {},
): string {
  if (item.identity_id !== null && opts.failIdentityIds?.has(item.identity_id)) {
    throw new Error('injected_maintenance_failure');
  }
  let outcome = 'done';
  db.transaction(() => {
    const q = db.get<{ state: string; claim_token: string | null; lease_until_ms: number | null;
      restore_epoch: string | null; target_generation: number | null }>(
      'SELECT state,claim_token,lease_until_ms,restore_epoch,target_generation FROM maintenance_queue WHERE id=?',
      item.id);
    if (q === undefined || q.state !== 'running' || q.claim_token !== token
      || q.lease_until_ms === null || q.lease_until_ms < nowMs
      || (q.restore_epoch !== null && q.restore_epoch !== store.restoreEpoch())) {
      outcome = 'stale_claim_no_effect';
      return;
    }
    if (item.kind === 'verify_consolidation' && item.identity_id !== null) {
      const identity = identityById(db, item.identity_id);
      if (identity === undefined || identity.state === 'retired') { outcome = 'done'; }
      else if (q.target_generation !== null
        && identity.change_generation > q.target_generation) { outcome = 'requeued'; }
      else if (identity.current_memory_id === null || identity.verified_revision === null) {
        outcome = 'awaiting_foreground';
      } else {
        const row = getMemory(db, identity.current_memory_id);
        if (row === undefined) {
          setIdentityState(db, identity, 'invalidated', 'source_erased', nowMs, { bumpGeneration: true });
          outcome = 'done';
        } else {
          const verdict = observationCurrentVerdict(db, store, { ...row }, nowMs);
          const fingerprintNow = verificationFingerprint(db, row.id, row.revision);
          const proj = effectiveSupportProjection(db, store, row.id, row.revision, nowMs);
          if (identity.state !== 'active' && proj.ok
            && identity.verified_revision === row.revision
            && fingerprintMatches(identity.verified_fingerprint, fingerprintNow)
            && memorySuppressionReason(db, store, row) === null
            && memoryEligible(row, 'model_query', nowMs)) {
            db.run(
              `UPDATE consolidation_identities SET state='active',state_reason='maintenance_verified',
                 state_since_ms=?,last_verified_ms=?,processed_generation=change_generation,
                 verified_fingerprint=?,updated_ms=? WHERE id=?`,
              nowMs, nowMs, fingerprintNow, nowMs, identity.id);
            store.bumpMemoryRevision();
          } else if (identity.state === 'active' && !verdict.eligible) {
            const expired = (row.valid_to_ms !== null && row.valid_to_ms <= nowMs)
              || dependenciesOf(db, row.id, row.revision).some((d) => {
                if (d.dep_state !== 'ok' || d.dep_role !== 'support' || isHistoricalDep(d)) return false;
                const src = cachedMemory(db, d.to_memory_id);
                return src?.valid_to_ms != null && src.valid_to_ms <= nowMs;
              });
            const next: IdentityState = verdict.reason.includes('insufficient')
              ? 'insufficient_support' : 'pending_verification';
            setIdentityState(db, identity, next,
              proj.declarationState !== 'declared' ? 'legacy_registered'
                : expired ? 'expired' : next === 'insufficient_support' ? 'support_insufficient' : 'source_changed',
              nowMs, { bumpGeneration: true });
            outcome = next === 'pending_verification' ? 'awaiting_foreground' : 'done';
          } else if (identity.state === 'pending_verification') {
            outcome = 'awaiting_foreground';
          }
        }
      }
    }
    const freshIdentity = item.identity_id !== null ? identityById(db, item.identity_id) : undefined;
    const queueRow = db.get<{ target_generation: number | null }>(
      'SELECT target_generation FROM maintenance_queue WHERE id=?', item.id);
    if (freshIdentity !== undefined && queueRow?.target_generation != null
      && freshIdentity.change_generation > queueRow.target_generation && outcome === 'done') {
      outcome = 'requeued';
    }
    if (outcome === 'done') {
      db.run(
        `UPDATE maintenance_queue SET state='done',finished_ms=?,claimed_by=NULL,claim_token=NULL,
           lease_until_ms=NULL,updated_ms=? WHERE id=? AND claim_token=?`,
        nowMs, nowMs, item.id, token);
      if (freshIdentity !== undefined) {
        db.run('UPDATE consolidation_identities SET processed_generation=change_generation WHERE id=?',
          freshIdentity.id);
      }
    } else if (outcome === 'awaiting_foreground') {
      db.run(
        `UPDATE maintenance_queue SET state='awaiting_foreground',claimed_by=NULL,claim_token=NULL,
           lease_until_ms=NULL,updated_ms=? WHERE id=? AND claim_token=?`,
        nowMs, item.id, token);
    } else if (outcome === 'requeued') {
      db.run(
        `UPDATE maintenance_queue SET state='pending',claimed_by=NULL,claim_token=NULL,lease_until_ms=NULL,
           target_generation=?,available_ms=?,updated_ms=? WHERE id=? AND claim_token=?`,
        freshIdentity?.change_generation ?? queueRow?.target_generation ?? null, nowMs, nowMs, item.id, token);
    }
  });
  return outcome;
}

export function runMaintenance(
  db: DbAdapter, store: Store, policy: ObservationPolicy, nowMs = Date.now(),
  opts: { workerId?: string; failIdentityIds?: Set<string> } = {},
): Record<string, unknown> {
  if (!hasObservationTables(db)) return { processed: 0, reason: 'schema008_missing' };
  const worker = opts.workerId ?? `worker-${process.pid}`;
  db.run(
    `UPDATE maintenance_queue SET state='retry',claimed_by=NULL,claim_token=NULL,lease_until_ms=NULL,updated_ms=?
     WHERE state='running' AND lease_until_ms IS NOT NULL AND lease_until_ms<?`,
    nowMs, nowMs);
  db.run(
    `UPDATE maintenance_queue SET state='pending',claimed_by=NULL,claim_token=NULL,lease_until_ms=NULL,
       restore_epoch=?,updated_ms=?
     WHERE state IN ('running','retry') AND restore_epoch IS NOT NULL AND restore_epoch<>?`,
    store.restoreEpoch(), nowMs, store.restoreEpoch());
  // R32: exhausted (dead) verify work is visible unresolved work, not done.
  // After a cooldown it becomes claimable again so a cleared technical fault
  // can still converge; persistent failure cycles at maintenance cadence
  // with the queue attempt budget, never silently disappearing.
  db.run(
    `UPDATE maintenance_queue SET state='retry',attempts=0,available_ms=?,finished_ms=NULL,
       claimed_by=NULL,claim_token=NULL,lease_until_ms=NULL,restore_epoch=?,updated_ms=?
     WHERE state='dead' AND kind='verify_consolidation'
       AND finished_ms IS NOT NULL AND finished_ms<?`,
    nowMs, store.restoreEpoch(), nowMs, nowMs - 60_000);

  // R21/R22 legacy fingerprint normalization + natural expiry, bounded by a
  // persistent watermark run (verify_all/fingerprint_fp4) so normalized or
  // foreground-pending records are never rescanned every round, and a
  // many-current-identities DB exits after one indexed probe.
  let legacyScanned = 0; let legacyWritten = 0; let legacyPending = 0;
  let expiryProcessed = 0; let itemFailed = 0;
  let expiryExamined = 0; let expiryNoChange = 0; let expiryRemaining = 0;
  let legacyDeclExamined = 0; let legacyDeclNoChange = 0;
  let legacyDeclTransitioned = 0; let legacyDeclRemaining = 0;
  const epoch = store.restoreEpoch();
  let run = db.get<{ id: string; cursor_memory_id: string | null; status: string; restore_epoch: string | null }>(
    `SELECT id,cursor_memory_id,status,restore_epoch FROM maintenance_runs
     WHERE kind='verify_all' AND scope='global' AND scope_id='*' AND filter_key='fingerprint_fp4'
     ORDER BY updated_ms DESC, rowid DESC LIMIT 1`);
  if (run !== undefined && run.restore_epoch !== null && run.restore_epoch !== epoch
    && run.status !== 'done' && run.status !== 'interrupted') {
    db.run("UPDATE maintenance_runs SET status='interrupted',updated_ms=? WHERE id=?", nowMs, run.id);
    run = undefined;
  }
  const legacyDone = run?.status === 'done' && run.restore_epoch === epoch;
  if (!legacyDone) {
    if (run === undefined || run.status === 'done' || run.status === 'interrupted' || run.status === 'failed') {
      const id = randomUUID();
      db.run(
        `INSERT INTO maintenance_runs(id,kind,scope,scope_id,filter_key,cursor_memory_id,watermark_ms,restore_epoch,
           status,batch_size,started_ms,updated_ms) VALUES(?,'verify_all','global','*','fingerprint_fp4',NULL,?,?,'running',?,?,?)`,
        id, nowMs, epoch, policy.maintenanceBatchSize, nowMs, nowMs);
      run = { id, cursor_memory_id: null, status: 'running', restore_epoch: epoch };
    }
    const legacy = db.all<IdentityRow>(
      `SELECT * FROM consolidation_identities
       WHERE state='active' AND current_memory_id IS NOT NULL AND verified_revision IS NOT NULL
         AND (verified_fingerprint IS NULL OR verified_fingerprint NOT LIKE 'fp4:%')
         AND (? IS NULL OR id>?) ORDER BY id ASC LIMIT ?`,
      run.cursor_memory_id, run.cursor_memory_id, policy.maintenanceBatchSize);
    let legacyStopped = false;
    for (const identity of legacy) {
      legacyScanned += 1;
      try {
        db.transaction(() => {
          const fresh = identityById(db, identity.id);
          if (fresh === undefined || fresh.state !== 'active'
            || fresh.current_memory_id === null || fresh.verified_revision === null) return;
          if (isCurrentFingerprint(fresh.verified_fingerprint)) return;
          const row = getMemory(db, fresh.current_memory_id);
          if (row === undefined || row.revision !== fresh.verified_revision) {
            setIdentityState(db, fresh, 'pending_verification', 'source_changed', nowMs, { bumpGeneration: true });
            enqueueMaintenance(db, store, { kind: 'verify_consolidation',
              dedupeKey: `verify:${fresh.id}`, identityId: fresh.id,
              targetGeneration: fresh.change_generation + 1, nowMs, awaitingForeground: true });
            legacyPending += 1; return;
          }
          const proj = effectiveSupportProjection(db, store, row.id, row.revision, nowMs);
          const expired = (row.valid_to_ms !== null && row.valid_to_ms <= nowMs)
            || dependenciesOf(db, row.id, row.revision).some((d) => {
              if (d.dep_state !== 'ok' || d.dep_role !== 'support' || isHistoricalDep(d)) return false;
              const src = cachedMemory(db, d.to_memory_id);
              return src?.valid_to_ms != null && src.valid_to_ms <= nowMs;
            });
          if (proj.ok && !expired && memoryEligible(row, 'model_query', nowMs)
            && memorySuppressionReason(db, store, row) === null) {
            db.run('UPDATE consolidation_identities SET verified_fingerprint=?,updated_ms=? WHERE id=?',
              verificationFingerprint(db, row.id, row.revision), nowMs, fresh.id);
            legacyWritten += 1;
          } else {
            const reason = proj.declarationState !== 'declared' ? 'legacy_registered'
              : expired ? 'expired'
              : memorySuppressionReason(db, store, row) !== null ? 'control_applied'
              : !proj.ok ? 'support_insufficient' : 'source_changed';
            const next: IdentityState = reason === 'support_insufficient'
              ? 'insufficient_support' : 'pending_verification';
            setIdentityState(db, fresh, next, reason, nowMs, { bumpGeneration: true });
            enqueueMaintenance(db, store, { kind: 'verify_consolidation',
              dedupeKey: `verify:${fresh.id}`, identityId: fresh.id,
              targetGeneration: fresh.change_generation + 1, nowMs,
              awaitingForeground: next === 'pending_verification' });
            legacyPending += 1;
            if (expired) expiryProcessed += 1;
          }
        });
      } catch {
        itemFailed += 1;
        // R32: cursor may pass a failed item only after its retry is
        // durably registered; otherwise stop this batch before it.
        if (!registerMaintenanceRetry(db, store, identity, nowMs)) { legacyStopped = true; break; }
      }
      db.run('UPDATE maintenance_runs SET cursor_memory_id=?,scanned=scanned+1,updated_ms=? WHERE id=?',
        identity.id, nowMs, run.id);
    }
    if (!legacyStopped && legacy.length < policy.maintenanceBatchSize) {
      db.run("UPDATE maintenance_runs SET status='done',processed=processed+?,updated_ms=? WHERE id=?",
        legacyWritten, nowMs, run.id);
    }
    if (legacyScanned > 0) clearObservationCache(db);
  }

  // R30 legacy declaration convergence: bounded persistent sweep over active
  // identities (verify_all/legacy_declaration). Read eligibility already
  // excludes unproven declarations immediately; this sweep converges the
  // persisted state to pending_verification in bounded batches without
  // full-library extraction or repeated writes. A drained sweep exits after
  // one probe; new/changed active identities re-open it.
  {
    let declRun = db.get<{ id: string; cursor_memory_id: string | null; status: string;
      restore_epoch: string | null; updated_ms: number }>(
      `SELECT id,cursor_memory_id,status,restore_epoch,updated_ms FROM maintenance_runs
       WHERE kind='verify_all' AND scope='global' AND scope_id='*'
         AND filter_key='legacy_declaration'
       ORDER BY updated_ms DESC, rowid DESC LIMIT 1`);
    if (declRun !== undefined && declRun.restore_epoch !== null
      && declRun.restore_epoch !== epoch && declRun.status !== 'done' && declRun.status !== 'interrupted') {
      db.run("UPDATE maintenance_runs SET status='interrupted',updated_ms=? WHERE id=?",
        nowMs, declRun.id);
      declRun = undefined;
    }
    let declActive = declRun !== undefined && declRun.status === 'running'
      && declRun.restore_epoch === epoch;
    if (!declActive) {
      const probe = db.get<{ n: number }>(
        `SELECT COUNT(*) n FROM (SELECT ci.id FROM consolidation_identities ci
         WHERE ci.state='active' AND ci.current_memory_id IS NOT NULL
           AND (? IS NULL OR ci.updated_ms>?) LIMIT 1)`,
        declRun?.updated_ms ?? null, declRun?.updated_ms ?? 0);
      if ((probe?.n ?? 0) > 0) {
        const id = randomUUID();
        db.run(
          `INSERT INTO maintenance_runs(id,kind,scope,scope_id,filter_key,cursor_memory_id,
             watermark_ms,restore_epoch,status,batch_size,started_ms,updated_ms)
           VALUES(?,'verify_all','global','*','legacy_declaration',NULL,?,?,'running',?,?,?)`,
          id, nowMs, epoch, policy.maintenanceBatchSize, nowMs, nowMs);
        declRun = { id, cursor_memory_id: null, status: 'running',
          restore_epoch: epoch, updated_ms: nowMs };
        declActive = true;
      }
    }
    if (declActive && declRun !== undefined) {
      const batch = db.all<IdentityRow>(
        `SELECT * FROM consolidation_identities
         WHERE state='active' AND current_memory_id IS NOT NULL
           AND (? IS NULL OR id>?) ORDER BY id ASC LIMIT ?`,
        declRun.cursor_memory_id, declRun.cursor_memory_id,
        policy.maintenanceBatchSize + 1);
      const page = batch.slice(0, policy.maintenanceBatchSize);
      legacyDeclRemaining = Math.max(0, batch.length - page.length);
      let stoppedOnFailure = false;
      for (const identity of page) {
        legacyDeclExamined += 1;
        const transBefore = legacyDeclTransitioned;
        const noChangeBefore = legacyDeclNoChange;
        try {
          db.transaction(() => {
            const fresh = identityById(db, identity.id);
            if (fresh === undefined || fresh.state !== 'active'
              || fresh.current_memory_id === null || fresh.verified_revision === null) {
              legacyDeclNoChange += 1; return;
            }
            const deps = dependenciesOf(db, fresh.current_memory_id, fresh.verified_revision)
              .filter((d) => d.dep_state === 'ok');
            if (aspectDeclarationOf(deps).declarationState === 'declared') {
              legacyDeclNoChange += 1; return;
            }
            setIdentityState(db, fresh, 'pending_verification', 'legacy_registered',
              nowMs, { bumpGeneration: true });
            enqueueMaintenance(db, store, { kind: 'verify_consolidation',
              dedupeKey: `verify:${fresh.id}`, identityId: fresh.id,
              targetGeneration: fresh.change_generation + 1, nowMs,
              awaitingForeground: true });
            legacyDeclTransitioned += 1;
          });
        } catch {
          itemFailed += 1;
          if (!registerMaintenanceRetry(db, store, identity, nowMs)) {
            stoppedOnFailure = true; break;
          }
        }
        db.run(`UPDATE maintenance_runs SET cursor_memory_id=?,scanned=scanned+1,
          processed=processed+?,skipped=skipped+?,updated_ms=? WHERE id=?`,
          identity.id, legacyDeclTransitioned - transBefore,
          legacyDeclNoChange - noChangeBefore, nowMs, declRun.id);
      }
      if (!stoppedOnFailure && batch.length <= policy.maintenanceBatchSize) {
        db.run("UPDATE maintenance_runs SET status='done',updated_ms=? WHERE id=?",
          nowMs, declRun.id);
      }
      if (page.length > 0) clearObservationCache(db);
    }
  }

  // Natural expiry sweep for current-format identities (bounded, exits
  // active set once transitioned; read path already excludes by time).
  const expiring = db.all<IdentityRow>(
    `SELECT ci.* FROM consolidation_identities ci
     JOIN memories m ON m.id=ci.current_memory_id
     WHERE ci.state='active' AND m.valid_to_ms IS NOT NULL AND m.valid_to_ms<=?
     ORDER BY ci.updated_ms ASC LIMIT ?`, nowMs, policy.maintenanceBatchSize);
  for (const identity of expiring) {
    try {
      db.transaction(() => {
        const fresh = identityById(db, identity.id);
        if (fresh === undefined || fresh.state !== 'active') return;
        setIdentityState(db, fresh, 'pending_verification', 'expired', nowMs, { bumpGeneration: true });
        enqueueMaintenance(db, store, { kind: 'verify_consolidation',
          dedupeKey: `verify:${fresh.id}`, identityId: fresh.id,
          targetGeneration: fresh.change_generation + 1, nowMs, awaitingForeground: true });
        expiryProcessed += 1;
      });
    } catch {
      itemFailed += 1;
      registerMaintenanceRetry(db, store, identity, nowMs);
    }
  }
  if (expiring.length > 0) clearObservationCache(db);

  // R23/R28: only current-revision dependencies can expire the current
  // consolidation; historical-version links are legitimate history.
  // Bounded forward progress: a persistent sweep (maintenance_runs
  // verify_all/source_expiry_sweep) with a stable identity-id cursor and an
  // expiry watermark. Examined no-change identities advance the cursor
  // without any business write, so front no-change items can never starve
  // a later truly-invalid identity. A new sweep starts only when a newer
  // expiry event (src.valid_to_ms > watermark) or a changed identity
  // (updated_ms > sweep finish) appears — cursor-before changes converge
  // in the next sweep, and idle rounds exit after one indexed probe.
  {
    const sweepWhere = `ci.state='active' AND src.valid_to_ms IS NOT NULL AND src.valid_to_ms<=?`;
    const sweepJoin = `FROM consolidation_identities ci
     JOIN memories cm ON cm.id=ci.current_memory_id
     JOIN memory_version_links l ON l.from_memory_id=ci.current_memory_id
       AND l.from_revision=cm.revision
       AND l.link_kind='derived_from' AND l.dep_state='ok' AND l.dep_role='support'
       AND (l.note IS NULL OR (l.note<>'observation_dependency:historical'
         AND l.note NOT LIKE 'observation_dependency:v2:{"v":2,"h":1%'))
     JOIN memories src ON src.id=l.to_memory_id AND src.revision=l.to_revision`;
    let sweep = db.get<{ id: string; cursor_memory_id: string | null; watermark_ms: number;
      status: string; restore_epoch: string | null; updated_ms: number }>(
      `SELECT id,cursor_memory_id,watermark_ms,status,restore_epoch,updated_ms
       FROM maintenance_runs
       WHERE kind='verify_all' AND scope='global' AND scope_id='*'
         AND filter_key='source_expiry_sweep'
       ORDER BY updated_ms DESC, rowid DESC LIMIT 1`);
    if (sweep !== undefined && sweep.restore_epoch !== null
      && sweep.restore_epoch !== epoch && sweep.status !== 'done' && sweep.status !== 'interrupted') {
      db.run("UPDATE maintenance_runs SET status='interrupted',updated_ms=? WHERE id=?",
        nowMs, sweep.id);
      sweep = undefined;
    }
    let sweepActive = sweep !== undefined && sweep.status === 'running'
      && sweep.restore_epoch === epoch;
    if (!sweepActive) {
      const probe = db.get<{ n: number }>(
        `SELECT COUNT(*) n FROM (SELECT DISTINCT ci.id ${sweepJoin}
         WHERE ${sweepWhere}
           AND (? IS NULL OR src.valid_to_ms>? OR ci.updated_ms>?)
         LIMIT 1)`, nowMs,
        sweep?.watermark_ms ?? null, sweep?.watermark_ms ?? 0, sweep?.updated_ms ?? 0);
      if ((probe?.n ?? 0) > 0) {
        const id = randomUUID();
        db.run(
          `INSERT INTO maintenance_runs(id,kind,scope,scope_id,filter_key,cursor_memory_id,
             watermark_ms,restore_epoch,status,batch_size,started_ms,updated_ms)
           VALUES(?,'verify_all','global','*','source_expiry_sweep',NULL,?,?,'running',?,?,?)`,
          id, nowMs, epoch, policy.maintenanceBatchSize, nowMs, nowMs);
        sweep = { id, cursor_memory_id: null, watermark_ms: nowMs,
          status: 'running', restore_epoch: epoch, updated_ms: nowMs };
        sweepActive = true;
      }
    }
    if (sweepActive && sweep !== undefined) {
      const batch = db.all<IdentityRow>(
        `SELECT DISTINCT ci.* ${sweepJoin}
         WHERE ${sweepWhere} AND (? IS NULL OR ci.id>?)
         ORDER BY ci.id ASC LIMIT ?`,
        sweep.watermark_ms, sweep.cursor_memory_id, sweep.cursor_memory_id,
        policy.maintenanceBatchSize + 1);
      const page = batch.slice(0, policy.maintenanceBatchSize);
      expiryRemaining = Math.max(0, batch.length - page.length);
      for (const identity of page) {
        expiryExamined += 1;
        const processedBefore = expiryProcessed; const noChangeBefore = expiryNoChange;
        try {
          db.transaction(() => {
            const fresh = identityById(db, identity.id);
            if (fresh === undefined || fresh.state !== 'active'
              || fresh.current_memory_id === null) { expiryNoChange += 1; return; }
            const row = getMemory(db, fresh.current_memory_id);
            if (row === undefined) { expiryNoChange += 1; return; }
            // Transaction re-verification with the shared projection:
            // optional expiry with sufficient remaining support/aspects
            // does not revoke and writes no business state (progress only).
            const proj = effectiveSupportProjection(db, store, row.id, row.revision, nowMs);
            if (proj.ok) { expiryNoChange += 1; return; }
            setIdentityState(db, fresh, 'pending_verification', 'expired', nowMs,
              { bumpGeneration: true });
            enqueueMaintenance(db, store, { kind: 'verify_consolidation',
              dedupeKey: `verify:${fresh.id}`, identityId: fresh.id,
              targetGeneration: fresh.change_generation + 1, nowMs, awaitingForeground: true });
            expiryProcessed += 1;
          });
        } catch {
          itemFailed += 1;
          // R32: never let the cursor pass a failed item whose retry could
          // not be durably registered; stop the batch before it instead.
          if (!registerMaintenanceRetry(db, store, identity, nowMs)) {
            expiryRemaining = Math.max(expiryRemaining, 1);
            break;
          }
        }
        db.run(`UPDATE maintenance_runs SET cursor_memory_id=?,scanned=scanned+1,
          processed=processed+?,skipped=skipped+?,updated_ms=? WHERE id=?`,
          identity.id, expiryProcessed - processedBefore,
          expiryNoChange - noChangeBefore, nowMs, sweep.id);
      }
      if (batch.length <= policy.maintenanceBatchSize
        && page.every((identity) => {
          const cur = db.get<{ cursor_memory_id: string | null }>(
            'SELECT cursor_memory_id FROM maintenance_runs WHERE id=?', sweep.id);
          return cur?.cursor_memory_id != null
            && (cur.cursor_memory_id as string) >= identity.id;
        })) {
        db.run("UPDATE maintenance_runs SET status='done',updated_ms=? WHERE id=?",
          nowMs, sweep.id);
      }
      if (page.length > 0) clearObservationCache(db);
    }
  }

  const due = db.all<MaintenanceItem>(
    `SELECT id,identity_id,kind,target_generation,attempts FROM maintenance_queue
     WHERE state IN ('pending','retry') AND available_ms<=?
     ORDER BY priority DESC,created_ms ASC LIMIT ?`,
    nowMs, policy.maintenanceBatchSize);
  let processed = 0; let requeued = 0; let awaiting = 0; let failed = 0;
  for (const item of due) {
    const token = randomUUID();
    const claimed = db.run(
      `UPDATE maintenance_queue SET state='running',claimed_by=?,claim_token=?,lease_until_ms=?,updated_ms=?
       WHERE id=? AND state IN ('pending','retry')`,
      worker, token, nowMs + 60_000, nowMs, item.id);
    if (claimed.changes === 0) continue;
    try {
      const outcome = completeClaimedMaintenance(db, store, item, token, nowMs, opts);
      processed += 1;
      if (outcome === 'requeued') requeued += 1;
      if (outcome === 'awaiting_foreground') awaiting += 1;
    } catch {
      failed += 1;
      const attempts = item.attempts + 1;
      const dead = attempts >= 3;
      db.run(
        `UPDATE maintenance_queue SET state=?,attempts=?,available_ms=?,claimed_by=NULL,claim_token=NULL,
           lease_until_ms=NULL,last_error=?,finished_ms=?,updated_ms=? WHERE id=? AND claim_token=?`,
        dead ? 'dead' : 'retry', attempts, nowMs + Math.min(60_000, 1000 * 2 ** attempts),
        'maintenance_failure', dead ? nowMs : null, nowMs, item.id, token);
    }
  }
  for (const st of ['done', 'dead', 'cancelled']) {
    const n = db.get<{ n: number }>('SELECT COUNT(*) n FROM maintenance_queue WHERE state=?', st)?.n ?? 0;
    if (n > 1000) {
      db.run(
        `DELETE FROM maintenance_queue WHERE id IN
         (SELECT id FROM maintenance_queue WHERE state=? ORDER BY finished_ms ASC LIMIT ?)`,
        st, n - 1000);
    }
  }
  const runCount = db.get<{ n: number }>(
    "SELECT COUNT(*) n FROM maintenance_runs WHERE status IN ('done','interrupted')")?.n ?? 0;
  if (runCount > 100) {
    db.run(`DELETE FROM maintenance_runs WHERE id IN
      (SELECT id FROM maintenance_runs WHERE status IN ('done','interrupted')
       ORDER BY updated_ms ASC LIMIT ?)`, runCount - 100);
  }
  if (processed + legacyScanned + expiryProcessed + failed + itemFailed > 0) {
    clearObservationCache(db);
  }
  return { processed, requeued, awaitingForeground: awaiting, failed,
    legacyScanned, legacyWritten, legacyPending, expiryProcessed,
    expiryExamined, expiryNoChange, expiryTransitioned: expiryProcessed,
    expiryRemainingAtLeast: expiryRemaining,
    legacyDeclarationExamined: legacyDeclExamined,
    legacyDeclarationNoChange: legacyDeclNoChange,
    legacyDeclarationTransitioned: legacyDeclTransitioned,
    legacyDeclarationRemainingAtLeast: legacyDeclRemaining,
    itemFailed, batchSize: policy.maintenanceBatchSize };
}

/** 历史扫描：有界分页 + 游标水位，重启同范围续扫（F05）。 */
export function runRescan(
  db: DbAdapter, store: Store,
  input: {
    scope: MemoryScope; scopeId: string; batchSize?: number; nowMs?: number;
    governance?: GovernanceContext;
  },
): Record<string, unknown> {
  // HF14-01 rescan 是显式 scope 治理写（入队）：同统一门禁。
  assertGovernScope(resolveGovernanceAccess(db, input.governance),
    input.scope, input.scopeId, '归纳 rescan');
  const nowMs = input.nowMs ?? Date.now();
  const batchSize = Math.min(500, Math.max(1, input.batchSize ?? 100));
  let run = db.get<{ id: string; cursor_memory_id: string | null; watermark_ms: number; restore_epoch: string | null }>(
    `SELECT id,cursor_memory_id,watermark_ms,restore_epoch FROM maintenance_runs
     WHERE kind='rescan_scope' AND scope=? AND scope_id=? AND filter_key='' AND status IN ('running','paused')`,
    input.scope, input.scopeId,
  );
  if (run !== undefined && run.restore_epoch !== null && run.restore_epoch !== store.restoreEpoch()) {
    db.run("UPDATE maintenance_runs SET status='interrupted',updated_ms=? WHERE id=?", nowMs, run.id);
    run = undefined;
  }
  if (run === undefined) {
    const id = randomUUID();
    db.run(
      `INSERT INTO maintenance_runs(id,kind,scope,scope_id,filter_key,cursor_memory_id,watermark_ms,restore_epoch,
         status,batch_size,started_ms,updated_ms) VALUES(?,'rescan_scope',?,?,'',NULL,?,?,'running',?,?,?)`,
      id, input.scope, input.scopeId, nowMs, store.restoreEpoch(), batchSize, nowMs, nowMs,
    );
    run = { id, cursor_memory_id: null, watermark_ms: nowMs, restore_epoch: store.restoreEpoch() };
  }
  const rows = db.all<MemoryRow>(
    `SELECT * FROM memories WHERE scope=? AND scope_id=? AND status='active'
     AND (? IS NULL OR id>?) ORDER BY id ASC LIMIT ?`,
    input.scope, input.scopeId, run.cursor_memory_id, run.cursor_memory_id, batchSize,
  );
  let enqueued = 0;
  for (const row of rows) {
    const identity = identityByMemory(db, row.id);
    if (identity !== undefined && identity.state !== 'active') {
      enqueueMaintenance(db, store, {
        kind: 'verify_consolidation', dedupeKey: `verify:${identity.id}`,
        scope: input.scope, scopeId: input.scopeId, identityId: identity.id,
        targetGeneration: identity.change_generation, nowMs,
      });
      enqueued += 1;
    }
  }
  // R13: rows inserted/updated before cursor during scan converge via
  // watermark supplementary pass (bounded).
  const supp = db.all<MemoryRow>(
    `SELECT * FROM memories WHERE scope=? AND scope_id=? AND status='active'
     AND updated_ms>? ORDER BY updated_ms ASC LIMIT ?`,
    input.scope, input.scopeId, run.watermark_ms, batchSize);
  for (const row of supp) {
    const identity = identityByMemory(db, row.id);
    if (identity !== undefined && identity.state !== 'active') {
      enqueueMaintenance(db, store, {
        kind: 'verify_consolidation', dedupeKey: `verify:${identity.id}`,
        scope: input.scope, scopeId: input.scopeId, identityId: identity.id,
        targetGeneration: identity.change_generation, nowMs });
      enqueued += 1;
    }
  }
  const done = rows.length < batchSize;
  db.run(
    `UPDATE maintenance_runs SET cursor_memory_id=?,scanned=scanned+?,enqueued=enqueued+?,
       processed=processed+?,status=?,updated_ms=? WHERE id=?`,
    rows.length > 0 ? (rows[rows.length - 1] as MemoryRow).id : run.cursor_memory_id,
    rows.length, enqueued, rows.length, done ? 'done' : 'paused', nowMs, run.id,
  );
  const fresh = db.get<Record<string, unknown>>('SELECT * FROM maintenance_runs WHERE id=?', run.id);
  return { run: fresh, scannedThisBatch: rows.length, enqueued, done };
}

export function observationMaintenanceStatus(
  db: DbAdapter, governance?: GovernanceContext,
): Record<string, unknown> {
  if (!hasObservationTables(db)) return { available: false };
  // HF14-01 计数/runs 同治理过滤：未绑定只见 global，不经计数枚举异项目。
  const gov = resolveGovernanceAccess(db, governance);
  const qClause = governableScopeClause(gov, 'COALESCE(q.scope, ci.scope)', 'COALESCE(q.scope_id, ci.scope_id)');
  const queue = db.all<{ state: string; n: number }>(
    `SELECT q.state state,COUNT(*) n FROM maintenance_queue q
     LEFT JOIN consolidation_identities ci ON ci.id=q.identity_id
     WHERE ${qClause.clause} GROUP BY q.state`, ...qClause.params);
  const iClause = governableScopeClause(gov, 'scope', 'scope_id');
  const identities = db.all<{ state: string; n: number }>(
    `SELECT state,COUNT(*) n FROM consolidation_identities
     WHERE ${iClause.clause} GROUP BY state`, ...iClause.params);
  const rClause = governableScopeClause(gov, 'scope', 'scope_id');
  const runs = db.all<Record<string, unknown>>(
    `SELECT * FROM maintenance_runs WHERE ${rClause.clause}
     ORDER BY updated_ms DESC LIMIT 10`, ...rClause.params);
  return {
    available: true,
    queue: Object.fromEntries(queue.map((r) => [r.state, r.n])),
    identities: Object.fromEntries(identities.map((r) => [r.state, r.n])),
    runs, modelCalls: 0,
  };
}

/** 前台队列 nextStep 唯一投影（foreground 列表与 HF9-03 相关提示共用）。 */
export function foregroundNextStep(identityId: string | null, identityState: string | null): string {
  if (identityId === null) return 'run_maintenance';
  if (identityState === 'insufficient_support') return 'gather_independent_evidence_or_retire';
  if (identityState === 'invalidated' || identityState === 'retired') return 'terminal';
  return 'reverify_with_current_sources';
}

/**
 * RB05 前台维护消费接口：maintenance status 只有计数，前台模型无法知道
 * 哪些事项在等它核验。本接口有界列出 awaiting_foreground 队列项的身份/
 * 作用域/主题/状态原因与确定下一步，不返回记忆正文、不触发全库 rescan、
 * 不新建队列；处理仍走既有 candidates/detail/submit(reverify) 路径，
 * settleQueueForIdentity 在提交后结清队列项。
 */
export function observationMaintenanceForegroundItems(
  db: DbAdapter,
  opts: {
    limit?: number; offset?: number; scope?: string; scopeId?: string; viewId?: string;
    /** HF15-01 HTTP 传入当前恢复代次，绑定 viewId 指纹。 */
    restoreEpoch?: string;
    /** HF14-01 HTTP 恒传入；可见集合在 COUNT/LIMIT/指纹前过滤。 */
    governance?: GovernanceContext;
  } = {},
): Record<string, unknown> {
  if (!hasObservationTables(db)) {
    return { available: false, items: [], total: 0, viewStatus: 'unavailable', viewId: null };
  }
  if (opts.viewId !== undefined && (typeof opts.viewId !== 'string'
    || opts.viewId.length === 0 || opts.viewId.length > 512)) {
    throw invalid('viewId 非法');
  }
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  const offset = Math.max(opts.offset ?? 0, 0);
  // HF14-05：快照在 Core 同一 readSnapshot 内计算：全序可见集合（过滤后
  // 全部行、含资格/顺序相关字段）指纹覆盖所有页，COUNT/LIMIT 同快照；
  // 后页等量变化（首页不变、total 不变）也使旧 viewId stale。旧 Adapter
  // 首页哈希口径废止；offset>0 无 viewId 明确 unbound_legacy。
  return db.readSnapshot(() => {
    const clauses = ["q.state='awaiting_foreground'"];
    const params: (string | number)[] = [];
    if (opts.scope !== undefined) { clauses.push('COALESCE(q.scope, ci.scope)=?'); params.push(opts.scope); }
    if (opts.scopeId !== undefined) { clauses.push('COALESCE(q.scope_id, ci.scope_id)=?'); params.push(opts.scopeId); }
    // HF14-01 治理过滤在同一读快照、COUNT/LIMIT/视图指纹之前：
    // total/hasMore/queueId/identity/依赖/状态均不带越权数据，
    // 未授权项不占分页配额。owner/内部直调不过滤。
    const govAccess = resolveGovernanceAccess(db, opts.governance);
    const govClause = governableScopeClause(
      govAccess,
      'COALESCE(q.scope, ci.scope)', 'COALESCE(q.scope_id, ci.scope_id)');
    clauses.push(govClause.clause);
    params.push(...govClause.params);
    const where = clauses.join(' AND ');
    type FgRow = {
      queue_id: string; kind: string; priority: number; scope: string | null; scope_id: string | null;
      identity_id: string | null; topic_key: string | null; facet_key: string | null;
      identity_state: string | null; state_reason: string | null;
      current_memory_id: string | null; current_revision: number | null;
      target_generation: number | null; change_generation: number | null;
      attempts: number; updated_ms: number;
    };
    const all = db.all<FgRow>(
      `SELECT q.id queue_id, q.kind, q.priority, COALESCE(q.scope, ci.scope) scope,
         COALESCE(q.scope_id, ci.scope_id) scope_id, q.identity_id,
         ci.topic_key, ci.facet_key, ci.state identity_state, ci.state_reason,
         ci.current_memory_id, m.revision current_revision,
         q.target_generation, ci.change_generation, q.attempts, q.updated_ms
       FROM maintenance_queue q
       LEFT JOIN consolidation_identities ci ON ci.id=q.identity_id
       LEFT JOIN memories m ON m.id=ci.current_memory_id
       WHERE ${where}
       ORDER BY q.priority DESC, q.updated_ms ASC, q.id ASC`,
      ...params,
    );
    const total = all.length;
    // HF15-01 viewId 绑定恢复代次+可信 caller 授权 scope+查询模式/
    // 条件：同列表恢复后/跨 caller/权限变化旧 view stale；同世代同
    // 查询同授权稳定。viewId 不是授权 token，每页仍重核过滤。
    const fingerprint = createHash('sha256').update(JSON.stringify([
      'foreground', opts.restoreEpoch ?? null,
      govAccess.owner, govAccess.access.hasTrustedPair,
      govAccess.access.projectId, govAccess.access.conversationScopeId,
      govAccess.access.allowedScopes === null
        ? null : [...govAccess.access.allowedScopes].sort(),
      opts.scope ?? null, opts.scopeId ?? null, total,
      all.map((r) => [r.queue_id, r.kind, r.priority, r.scope, r.scope_id, r.identity_id,
        r.topic_key, r.facet_key, r.identity_state, r.state_reason, r.current_memory_id,
        r.current_revision, r.target_generation, r.change_generation, r.attempts, r.updated_ms]),
    ])).digest('hex').slice(0, 16);
    const viewId = `fg1.${total}.${fingerprint}`;
    if (opts.viewId !== undefined && opts.viewId !== viewId) {
      return {
        available: true, items: [], total, offset: 0, returned: 0,
        hasMore: total > 0, nextOffset: total > 0 ? 0 : null, modelCalls: 0,
        viewStatus: 'stale', viewId, staleViewId: opts.viewId, restart: true,
        consistency: 'foreground_view_changed_restart_from_beginning',
      };
    }
    const viewStatus = opts.viewId !== undefined || offset === 0 ? 'current' : 'unbound_legacy';
    const rows = all.slice(offset, offset + limit);
    const items = rows.map((r) => ({
      queueId: r.queue_id, kind: r.kind, state: 'awaiting_foreground',
      scope: r.scope, scopeId: r.scope_id, identityId: r.identity_id,
      topicKey: r.topic_key, facetKey: r.facet_key,
      identityState: r.identity_state, stateReason: r.state_reason,
      currentMemoryId: r.current_memory_id, currentRevision: r.current_revision,
      targetGeneration: r.target_generation, attempts: r.attempts, updatedMs: r.updated_ms,
      nextStep: foregroundNextStep(r.identity_id, r.identity_state),
    }));
    return {
      available: true, items, total, offset, returned: items.length,
      hasMore: offset + items.length < total,
      nextOffset: offset + items.length < total ? offset + items.length : null,
      modelCalls: 0,
      viewStatus, viewId,
      ...(viewStatus === 'unbound_legacy'
        ? { consistency: 'unbound_legacy_offset_no_view_guarantee' } : {}),
    };
  });
}

/**
 * HF9-03 相关治理事项随正常检索自然发现（施工单 §5）。
 *
 * 合同决定（确定性、只读、有界）：
 * - 输入是本次实际合格命中（memoryId+revision）；helper 批量复核命中行仍为
 *   当前 revision、active、auto_recall、时间资格内、未受抑制、非待核验派生
 *   正文，任一不符该命中不作关联信号。无命中/开关关闭直接返回 undefined，
 *   调用方不新增字段（既有输出不变）。
 * - 主路径：命中 memoryId（含源已修订的新 revision）→ 当前归纳版本
 *   derived_from 依赖反查（idx_mvl_dep_to）→ identity + awaiting_foreground
 *   队列（idx_maintenance_identity）。依赖只证明需要核验，不把失效旧依赖
 *   当现有支持；只提示 awaiting_foreground 且 identity 非 terminal
 *   （retired/invalidated 不持续提示）、active 且当前合格者不提示。
 * - 补充路径：同 scope+scopeId（必须与某命中完全一致，异项目/异会话不混入）
 *   内，topic_key 精确等于命中 subject/keywords/topicHints 规范化键，或
 *   query/topicHints 的具体片段（泛词/取向词/纯数字除外）与 topic/facet
 *   可验证互含。候选按 scope 有界（精确 ≤20、片段扫描 ≤50、scope ≤4），
 *   截断以 supplementaryTruncated 明示，不全库列队列、不写死题词。
 * - scope/控制/授权（HF10-02）：identity scope 须与关联命中 scope 完全
 *   一致，且命中与 identity 均须经统一 scope helper 对当前实际调用者
 *   授权（global 普通资格 / conversation 完整 pair / project active
 *   绑定；无可信上下文非 global fail closed），授权在候选与 LIMIT 前
 *   收紧，未授权不占配额不经计数/hasMore/hint 泄露，无合法候选返回
 *   undefined（旧形状）；当前派生行或 topic 受遗忘/阻断控制抑制则不提示
 *   （release 后自然恢复）。metadata 不含 stale 正文、不入事实列表。
 * - 默认最多 3 项，identity+generation 去重，total/hasMore 如实，
 *   coverage='related_only' 不称全量。detail/submit generation 为最终权威：
 *   item 同时给 queue targetGeneration 与 identity changeGeneration
 *   （expectedGeneration），提示只是快照。
 * - 归纳指引：无待处理相关事项时，≥3 条同 scope、不同 subject、共享具体
 *   主题信号（topicHint/query 片段或 subject token）、证据身份互不重叠
 *   （同事件/同原文重复导入/召回派生不计）、文本非近义复述、结构化 claim
 *   未证明对立的真实独立事实，才给简短 consider_consolidation 指引；
 *   不自动发布、不等同独立来源结论，价值/范围由前台判断。
 * - 纯读：固定次数批量 SQL（命中/依赖/队列/补充/证据各一批），不写
 *   记忆/队列/证据身份映射，不自动 submit。
 */
export type RelatedMaintenanceOptions = {
  /** observation 与协作能力均开启时调用方才传 true；缺省/关闭不输出。 */
  enabled?: boolean;
  allowedScopes?: readonly string[];
  /**
   * HF10-02 当前实际调用者（服务端核验后构造，见 scope-access）：
   * 生成任何 identity/candidate/hint 前按 caller 与命中 scope/scopeId
   * 授权；缺失/不可信时非 global fail closed，普通 global 不受影响。
   */
  caller?: CallerScopeContext;
  limit?: number;
  nowMs?: number;
  queryText?: string;
  topicHints?: readonly string[];
  /** 调用方已构建的抑制判定（与检索同一索引）；缺省按需构建一次。 */
  suppressed?: (row: { scope: string; scope_id: string; subject_key: string; text: string; control_generation?: number }) => boolean;
};

const RELATED_GENERIC_FRAGMENTS = new Set([
  '用户', '之前', '以前', '此前', '过去', '归纳', '记忆', '相关', '喜欢', '偏好',
  '希望', '倾向', '讨厌', '不喜', '通常', '一般', '总是', '经常', '什么', '怎么',
  'user', 'preference', 'like', 'likes', 'dislike', 'usually', 'always', 'often',
  'memory', 'memories', 'related', 'previous', 'before',
]);
function specificFragments(texts: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const text of texts) {
    for (const f of recallFragments(text, 16)) {
      const token = normalizeText(f.token);
      if (token.length < 2 || RELATED_GENERIC_FRAGMENTS.has(token)) continue;
      if (/^[\d\s.,:%-]+$/.test(token)) continue;
      if (seen.has(token)) continue;
      seen.add(token);
      out.push(token);
      if (out.length >= 24) return out;
    }
  }
  return out;
}
function topicRelation(
  identity: { topic_key: string; facet_key: string },
  fragments: readonly string[],
  exactTopics: ReadonlySet<string>,
): boolean {
  if (exactTopics.has(identity.topic_key) || exactTopics.has(identity.facet_key)) return true;
  const topic = normalizeText(identity.topic_key);
  const facet = normalizeText(identity.facet_key);
  const topicTokens = topic.split(/[_\-./\s]+/).filter((t) => t.length >= 2);
  for (const fragment of fragments) {
    if (topic.includes(fragment) || facet.includes(fragment)) return true;
    if (topicTokens.some((t) => fragment.includes(t) && !RELATED_GENERIC_FRAGMENTS.has(t))) return true;
  }
  return false;
}
function textSimilarity(a: string, b: string): number {
  const grams = (s: string): Set<string> => {
    const norm = normalizeText(s).replace(/\s+/g, '');
    const out = new Set<string>();
    for (let i = 0; i + 1 < norm.length; i += 1) out.add(norm.slice(i, i + 2));
    if (out.size === 0 && norm.length > 0) out.add(norm);
    return out;
  };
  const ga = grams(a); const gb = grams(b);
  if (ga.size === 0 || gb.size === 0) return 0;
  let shared = 0;
  for (const g of ga) if (gb.has(g)) shared += 1;
  return shared / Math.min(ga.size, gb.size);
}

type RelatedQueueRow = {
  id: string; kind: string; identity_id: string;
  target_generation: number | null; priority: number; updated_ms: number;
};
type RelatedIdentity = IdentityRow & { current_revision: number | null };

export function relatedMaintenanceForHits(
  db: DbAdapter,
  store: Store,
  hits: readonly RelatedMaintenanceHit[],
  opts: RelatedMaintenanceOptions = {},
): RelatedMaintenance | undefined {
  if (opts.enabled !== true || hits.length === 0) return undefined;
  if (!hasObservationTables(db)) return undefined;
  const nowMs = opts.nowMs ?? Date.now();
  const limit = Math.min(10, Math.max(1, opts.limit ?? 3));
  // 命中去重并有界（检索页 ≤100、上下文块更少；治理关联只看实际命中集）。
  // HF10-02：refs 上限只防滥用输入，授权后 eligible 上限 100 在下方
  // 计数，未授权命中不挤占合法命中配额。
  const hitRefs: RelatedMaintenanceHit[] = [];
  const seenHit = new Set<string>();
  for (const h of hits) {
    if (typeof h.memoryId !== 'string' || h.memoryId.length === 0) continue;
    if (!Number.isSafeInteger(h.revision) || h.revision < 1) continue;
    if (seenHit.has(h.memoryId)) continue;
    seenHit.add(h.memoryId);
    hitRefs.push(h);
    if (hitRefs.length >= 1000) break;
  }
  if (hitRefs.length === 0) return undefined;
  const hitRows = db.all<MemoryRow>(
    'SELECT * FROM memories WHERE id IN (SELECT value FROM json_each(?))',
    JSON.stringify(hitRefs.map((h) => h.memoryId)),
  );
  const rowById = new Map(hitRows.map((r) => [r.id, r]));
  let suppression: ReturnType<typeof buildMemorySuppressionIndex> | null = null;
  const isSuppressed = (row: { scope: string; scope_id: string; subject_key: string; text: string; control_generation?: number }): boolean => {
    if (opts.suppressed !== undefined) return opts.suppressed(row);
    suppression ??= buildMemorySuppressionIndex(db, store);
    return suppression.suppressed(row);
  };
  // HF10-02：caller/project 上下文每快照只解析一次；授权在 dependency/
  // topic/hint 候选查询与 LIMIT 前收紧——未授权命中不进入候选集，不占
  // 配额，也不经 hasMore/计数/topic/generation/nextStep/hint/reason 泄露。
  const scopeAccess = resolveCallerScopeAccess(db, opts.caller, opts.allowedScopes);
  const eligibleHits: MemoryRow[] = [];
  for (const ref of hitRefs) {
    const row = rowById.get(ref.memoryId);
    if (row === undefined || row.revision !== ref.revision) continue;
    if (!canReadScope(scopeAccess, row.scope, row.scope_id)) continue;
    if (row.status !== 'active' || row.auto_recall !== 1) continue;
    if (!memoryEligible(row, 'model_query', nowMs)) continue;
    if (!observationCurrentEligible(db, store, row, nowMs)) continue;
    if (isSuppressed(row)) continue;
    eligibleHits.push(row);
    if (eligibleHits.length >= 100) break;
  }
  if (eligibleHits.length === 0) return undefined;
  const hitById = new Map(eligibleHits.map((r) => [r.id, r]));
  const fragments = specificFragments([opts.queryText ?? '', ...(opts.topicHints ?? [])]);
  const hintFragments = specificFragments(opts.topicHints ?? []);

  // 主路径：依赖反查（当前归纳版本 -> 命中来源，源 revision 已变仍按 ID 发现）。
  type DepHit = RelatedIdentity & { to_memory_id: string };
  const depRows = db.all<DepHit>(
    // HF10-02：identity 与命中同 scope+scopeId 在 SQL/LIMIT 前收紧，
    // 异 scope identity 不占候选配额、不经截断/hasMore 泄露。
    `SELECT ci.*, cm.revision AS current_revision, l.to_memory_id
       FROM memory_version_links l
       JOIN consolidation_identities ci ON ci.current_memory_id=l.from_memory_id
       JOIN memories cm ON cm.id=ci.current_memory_id AND cm.revision=l.from_revision
       JOIN memories hm ON hm.id=l.to_memory_id
         AND ci.scope=hm.scope AND ci.scope_id=hm.scope_id
      WHERE l.link_kind='derived_from'
        AND l.to_memory_id IN (SELECT value FROM json_each(?))
        AND ci.state<>'retired'
      LIMIT 201`,
    JSON.stringify(eligibleHits.map((r) => r.id)),
  );
  let depTruncated = depRows.length > 200;
  if (depTruncated) depRows.length = 200;
  const byIdentity = new Map<string, {
    identity: RelatedIdentity; relation: 'dependency' | 'topic'; related: MemoryRow[];
  }>();
  const governedSourceCount = new Map<string, number>();
  for (const dep of depRows) {
    const hit = hitById.get(dep.to_memory_id);
    if (hit === undefined) continue;
    // scope 核验：identity 必须与关联命中同 scope+scopeId，异项目不混入。
    if (dep.scope !== hit.scope || dep.scope_id !== hit.scope_id) continue;
    if (!canReadScope(scopeAccess, dep.scope, dep.scope_id)) continue;
    let entry = byIdentity.get(dep.id);
    if (entry === undefined) {
      entry = { identity: dep, relation: 'dependency', related: [] };
      byIdentity.set(dep.id, entry);
    }
    if (!entry.related.some((r) => r.id === hit.id)) entry.related.push(hit);
  }
  for (const entry of byIdentity.values()) {
    governedSourceCount.set(entry.identity.id, entry.related.length);
  }

  // 补充路径：同 scope 主题关联（精确 topic + 有界片段扫描）。
  let supplementaryTruncated = depTruncated;
  const scopePairs: { scope: string; scopeId: string; hits: MemoryRow[] }[] = [];
  const scopeSeen = new Map<string, { scope: string; scopeId: string; hits: MemoryRow[] }>();
  for (const hit of eligibleHits) {
    const key = `${hit.scope}\u0000${hit.scope_id}`;
    let pair = scopeSeen.get(key);
    if (pair === undefined) {
      pair = { scope: hit.scope, scopeId: hit.scope_id, hits: [] };
      scopeSeen.set(key, pair);
      scopePairs.push(pair);
    }
    pair.hits.push(hit);
  }
  if (scopePairs.length > 4) supplementaryTruncated = true;
  const exactTopicsOf = (pairHits: MemoryRow[]): Set<string> => {
    const topics = new Set<string>();
    const add = (raw: string): void => {
      try {
        const key = normalizeSubjectKey(raw);
        if (key.length >= 2 && key.length <= 256) topics.add(key);
      } catch { /* 非法线索不作信号 */ }
    };
    for (const hit of pairHits) {
      add(hit.subject_key);
      try {
        for (const kw of JSON.parse(hit.keywords_json || '[]') as string[]) add(kw);
      } catch { /* keywords 损坏不作信号 */ }
    }
    for (const hint of opts.topicHints ?? []) add(hint);
    return topics;
  };
  for (const pair of scopePairs.slice(0, 4)) {
    const exactTopics = exactTopicsOf(pair.hits);
    const candidates = new Map<string, RelatedIdentity>();
    if (exactTopics.size > 0) {
      const rows = db.all<RelatedIdentity>(
        `SELECT ci.*, cm.revision AS current_revision
           FROM consolidation_identities ci
           LEFT JOIN memories cm ON cm.id=ci.current_memory_id
          WHERE ci.scope=? AND ci.scope_id=?
            AND ci.state IN ('pending_verification','insufficient_support','active')
            AND ci.topic_key IN (SELECT value FROM json_each(?))
          LIMIT 21`,
        pair.scope, pair.scopeId, JSON.stringify([...exactTopics].slice(0, 64)),
      );
      if (rows.length > 20) supplementaryTruncated = true;
      for (const row of rows.slice(0, 20)) candidates.set(row.id, row);
    }
    if (fragments.length > 0) {
      const rows = db.all<RelatedIdentity>(
        `SELECT ci.*, cm.revision AS current_revision
           FROM consolidation_identities ci
           LEFT JOIN memories cm ON cm.id=ci.current_memory_id
          WHERE ci.scope=? AND ci.scope_id=?
            AND ci.state IN ('pending_verification','insufficient_support')
          LIMIT 51`,
        pair.scope, pair.scopeId,
      );
      if (rows.length > 50) supplementaryTruncated = true;
      for (const row of rows.slice(0, 50)) {
        if (!candidates.has(row.id)) candidates.set(row.id, row);
      }
    }
    for (const identity of candidates.values()) {
      if (!canReadScope(scopeAccess, identity.scope, identity.scope_id)) continue;
      if (byIdentity.has(identity.id)) continue;
      if (identity.current_memory_id !== null && hitById.has(identity.current_memory_id)) continue;
      if (!topicRelation(identity, fragments, exactTopics)) continue;
      byIdentity.set(identity.id, { identity, relation: 'topic', related: [...pair.hits] });
    }
  }
  if (byIdentity.size === 0 && eligibleHits.length < 3) return undefined;

  // 队列批量读：只提示真实 awaiting_foreground。
  const queueByIdentity = new Map<string, RelatedQueueRow>();
  if (byIdentity.size > 0) {
    const queueRows = db.all<RelatedQueueRow>(
      `SELECT id,kind,identity_id,target_generation,priority,updated_ms
         FROM maintenance_queue
        WHERE state='awaiting_foreground'
          AND identity_id IN (SELECT value FROM json_each(?))
        ORDER BY priority DESC, updated_ms ASC, id ASC`,
      JSON.stringify([...byIdentity.keys()]),
    );
    for (const q of queueRows) {
      if (!queueByIdentity.has(q.identity_id)) queueByIdentity.set(q.identity_id, q);
    }
  }
  const restoreEpoch = store.restoreEpoch();
  // 当前派生行批量读（不逐 identity N+1）。
  const currentIds = [...new Set([...byIdentity.values()]
    .map((e) => e.identity.current_memory_id)
    .filter((id): id is string => id !== null && !rowById.has(id)))];
  if (currentIds.length > 0) {
    for (const row of db.all<MemoryRow>(
      'SELECT * FROM memories WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(currentIds))) rowById.set(row.id, row);
  }
  const itemsAll: RelatedMaintenanceItem[] = [];
  const deduped = new Set<string>();
  const ordered = [...byIdentity.values()].sort((a, b) => {
    const qa = queueByIdentity.get(a.identity.id);
    const qb = queueByIdentity.get(b.identity.id);
    return (a.relation === b.relation ? 0 : a.relation === 'dependency' ? -1 : 1)
      || (qb?.priority ?? 0) - (qa?.priority ?? 0)
      || (qa?.updated_ms ?? 0) - (qb?.updated_ms ?? 0)
      || a.identity.id.localeCompare(b.identity.id);
  });
  for (const entry of ordered) {
    const identity = entry.identity;
    // 最终输出复核（与候选前授权同一 helper）：identity scope 必须仍在
    // caller 可读集合内，current/控制/队列代次复核见下。
    if (!canReadScope(scopeAccess, identity.scope, identity.scope_id)) continue;
    const queue = queueByIdentity.get(identity.id);
    if (queue === undefined) continue;
    if (identity.state === 'retired' || identity.state === 'invalidated') continue;
    const dedupeKey = `${identity.id}\u0000${identity.change_generation}`;
    if (deduped.has(dedupeKey)) continue;
    // 控制核验：topic 或当前派生行受抑制（forget/block 未 release）不提示。
    // topic 控制按当前代次判定：blocked 期间不提示，release 后恢复；
    // 身份/来源行本身仍按各自真实 control_generation 判定（forget 不复活）。
    if (isSuppressed({
      scope: identity.scope, scope_id: identity.scope_id,
      subject_key: identity.topic_key, text: '',
      control_generation: currentControlGeneration(db, store),
    })) continue;
    let currentRow: MemoryRow | undefined;
    if (identity.current_memory_id !== null) {
      currentRow = rowById.get(identity.current_memory_id);
      if (currentRow !== undefined) {
        if (isSuppressed(currentRow)) continue;
        // active 且当前合格：队列事项已结清/陈旧，不持续提示。
        if (identity.state === 'active'
          && observationCurrentEligible(db, store, currentRow, nowMs)) continue;
      }
    }
    deduped.add(dedupeKey);
    const related = entry.related.slice(0, 8);
    itemsAll.push({
      identityId: identity.id,
      scope: identity.scope, scopeId: identity.scope_id,
      topicKey: identity.topic_key, facetKey: identity.facet_key,
      granularity: identity.granularity,
      state: identity.state, identityState: identity.state,
      stateReason: identity.state_reason,
      queueId: queue.id, kind: queue.kind, queueState: 'awaiting_foreground',
      currentMemoryId: identity.current_memory_id,
      currentRevision: currentRow?.revision ?? identity.current_revision,
      verifiedRevision: identity.verified_revision,
      targetGeneration: queue.target_generation,
      changeGeneration: identity.change_generation,
      expectedGeneration: identity.change_generation,
      restoreEpoch,
      nextStep: foregroundNextStep(identity.id, identity.state),
      relation: entry.relation,
      relatedMemoryIds: related.map((r) => r.id),
      relatedCount: entry.related.length,
      path: {
        detail: { tool: 'memory_observation', action: 'detail', identityId: identity.id },
        evidence: {
          tool: 'memory_evidence', targetEvidenceMode: 'linked_current', evidenceScope: 'linked_only',
          targets: related.slice(0, 3).map((r) => ({ memoryId: r.id, revision: r.revision })),
          note: '先 detail 核对当前依赖与 generation，再对每个当前来源版本以 targetMemoryId/targetRevision 默认 linked_only 精确取绑定原文逐字 quote（已有合法证据复用，不重复 history）',
        },
        submit: {
          tool: 'memory_observation', action: 'submit', reverify: true,
          identityId: identity.id, scope: identity.scope, scopeId: identity.scope_id,
          topicKey: identity.topic_key, facetKey: identity.facet_key,
          granularity: identity.granularity,
          expectedGeneration: identity.change_generation, restoreEpoch,
        },
      },
      guidance: '相关治理提示（非事实结论、不含旧正文）：依 nextStep 先 detail 核对 generation，取得合法当前来源证据后 submit reverify；未提交不声称已更新，内部 ID 不写入用户答复。',
    });
  }

  // 归纳指引：已有相关待处理事项优先，不叠加新归纳噪声。
  let consolidationHint: ConsolidationHint | undefined;
  if (itemsAll.length === 0 && eligibleHits.length >= 3) {
    consolidationHint = consolidationHintForHits(
      db, eligibleHits, fragments, hintFragments, governedSourceCount, byIdentity,
    );
  }
  if (itemsAll.length === 0 && consolidationHint === undefined) return undefined;
  const items = itemsAll.slice(0, limit);
  return {
    items,
    total: itemsAll.length,
    returned: items.length,
    hasMore: itemsAll.length > items.length || supplementaryTruncated,
    coverage: 'related_only',
    ...(supplementaryTruncated ? { supplementaryTruncated: true } : {}),
    ...(consolidationHint !== undefined ? { consolidationHint } : {}),
  };
}

function consolidationHintForHits(
  db: DbAdapter,
  eligibleHits: MemoryRow[],
  fragments: readonly string[],
  hintFragments: readonly string[],
  governedSourceCount: Map<string, number>,
  byIdentity: Map<string, { identity: RelatedIdentity; relation: string; related: MemoryRow[] }>,
): ConsolidationHint | undefined {
  // 已有归纳覆盖 ≥2 条命中来源时不重复建议新建。
  for (const count of governedSourceCount.values()) if (count >= 2) return undefined;
  const byScope = new Map<string, MemoryRow[]>();
  for (const hit of eligibleHits) {
    if (hit.subject_key.startsWith('obs:')) continue;
    const key = `${hit.scope}\u0000${hit.scope_id}`;
    const list = byScope.get(key) ?? [];
    list.push(hit);
    byScope.set(key, list);
  }
  type Signal = { type: ConsolidationHint['signal']['type']; value: string; rows: MemoryRow[] };
  let best: Signal | undefined;
  const consider = (signal: Signal): void => {
    if (signal.rows.length < 3) return;
    if (best === undefined || signal.rows.length > best.rows.length) best = signal;
  };
  for (const rows of byScope.values()) {
    if (rows.length < 3) continue;
    const haystack = (row: MemoryRow): string => {
      let keywords: string[] = [];
      try { keywords = JSON.parse(row.keywords_json || '[]') as string[]; } catch { keywords = []; }
      return normalizeText([row.subject_key, ...keywords, row.text].join(' '));
    };
    const stacks = rows.map(haystack);
    for (const fragment of hintFragments) {
      consider({ type: 'topic_hint', value: fragment,
        rows: rows.filter((_, i) => (stacks[i] as string).includes(fragment)) });
    }
    for (const fragment of fragments) {
      if (hintFragments.includes(fragment)) continue;
      consider({ type: 'query_fragment', value: fragment,
        rows: rows.filter((_, i) => (stacks[i] as string).includes(fragment)) });
    }
    const tokenRows = new Map<string, MemoryRow[]>();
    for (const row of rows) {
      for (const token of new Set(normalizeText(row.subject_key).split(/[_\-./\s]+/))) {
        if (token.length < 3 || RELATED_GENERIC_FRAGMENTS.has(token)) continue;
        if (['fact', 'preference', 'decision', 'constraint', 'experience'].includes(token)) continue;
        const list = tokenRows.get(token) ?? [];
        list.push(row);
        tokenRows.set(token, list);
      }
    }
    for (const [token, tokenHitRows] of tokenRows) {
      consider({ type: 'subject_token', value: token, rows: tokenHitRows });
    }
  }
  if (best === undefined) return undefined;
  const signal: Signal = best;
  const candidates = signal.rows.slice(0, 12);
  // 独立证据批量只读核验：同事件/重复导入/召回派生不算独立。
  const identities = evidenceIdentitiesBatch(db,
    candidates.map((r) => ({ memoryId: r.id, revision: r.revision })));
  const claimRows = db.all<{ memory_id: string; revision: number; note: string | null }>(
    `SELECT memory_id,revision,note FROM memory_version_states
      WHERE (memory_id,revision) IN
        (SELECT json_extract(value,'$[0]'),CAST(json_extract(value,'$[1]') AS INTEGER)
           FROM json_each(?))`,
    JSON.stringify(candidates.map((r) => [r.id, r.revision])),
  );
  const claimById = new Map(claimRows.map((r) => [r.memory_id, parseFactClaimNote(r.note)]));
  const selected: MemoryRow[] = [];
  const usedIdentityKeys = new Set<string>();
  const usedContentKeys = new Set<string>();
  const usedSubjects = new Set<string>();
  for (const row of candidates) {
    if (selected.length >= 5) break;
    if (usedSubjects.has(row.subject_key)) continue;
    const evs = (identities.get(`${row.id}@${row.revision}`) ?? []).filter((e) =>
      e.valid && e.duplicateOf === null && !e.recallDerived && e.legacyUnknown !== true
      && (e.role === 'direct' || e.role === 'correction'));
    if (evs.length === 0) continue;
    const identityKeys = evs.map((e) => e.identityKey);
    const contentKeys = evs.filter((e) => e.occurredMs !== null)
      .map((e) => `${e.rawSha256}\u0000${e.occurredMs}`);
    if (identityKeys.some((k) => usedIdentityKeys.has(k))) continue;
    if (contentKeys.some((k) => usedContentKeys.has(k))) continue;
    // 同源复述/近义重复不升格为独立支持。
    if (selected.some((s) => textSimilarity(s.text, row.text) >= 0.8)) continue;
    // 结构化 claim 证明同主张对立（反例）时不把该条计入支持组。
    const claim = claimById.get(row.id);
    let conflict = false;
    if (claim?.state === 'declared' && claim.claim !== undefined) {
      for (const s of selected) {
        const other = claimById.get(s.id);
        if (other?.state !== 'declared' || other.claim === undefined) continue;
        const a = claim.claim; const b = other.claim;
        if (a.aspectKey === b.aspectKey && a.objectKey === b.objectKey
          && a.qualifierKey !== undefined && a.qualifierKey === b.qualifierKey
          && a.stance !== 'uncertain' && b.stance !== 'uncertain' && a.stance !== b.stance) {
          conflict = true;
          break;
        }
      }
    }
    if (conflict) continue;
    selected.push(row);
    usedSubjects.add(row.subject_key);
    for (const k of identityKeys) usedIdentityKeys.add(k);
    for (const k of contentKeys) usedContentKeys.add(k);
  }
  if (selected.length < 3) return undefined;
  void byIdentity;
  const first = selected[0] as MemoryRow;
  const sources = selected.map((r) => ({ memoryId: r.id, revision: r.revision }));
  return {
    kind: 'consider_consolidation',
    scope: first.scope, scopeId: first.scope_id,
    signal: { type: signal.type, value: signal.value },
    sourceMemoryIds: selected.map((r) => r.id),
    sources,
    independentSources: selected.length,
    nextStep: 'assess_consolidation_value',
    path: {
      candidates: { tool: 'memory_observation', action: 'candidates',
        scope: first.scope, scopeId: first.scope_id, focusMemoryId: first.id },
      evidence: { tool: 'memory_evidence', targetEvidenceMode: 'linked_current', evidenceScope: 'linked_only', targets: sources.slice(0, 3) },
      submit: { tool: 'memory_observation', action: 'submit', scope: first.scope, scopeId: first.scope_id },
    },
    guidance: '本次命中含多条真实独立相关事实：若同方面、稳定复用价值且证据/权限足够，按 path 自主维护（candidates 查已有 identity→取合法来源证据→submit）；条件不满足则正常结束，不机械强制、不自动发布，样本不扩大为全局。',
  };
}

/**
 * HF14-04 依赖当前投影（只读批量）：旧 binding（to_memory_id+to_revision）
 * 是原归纳成立的不可变审计事实；currentRevision/currentStatus/eligibility
 * 是同一受权读快照下当前可用于新归纳的版本与可用性，两者并存、互不替代。
 * 全部依赖 id 一次分片批量读取（无逐依赖 N+1）；scope 与 identity 不一致
 * 时不跨 scope 补信息（current 字段 null、eligibility=false）。
 * eligibility 与 countEffectiveSupport 的 usable 口径一致（active +
 * depTimeUsable + 未被控制抑制），仅不要求 current revision 等于旧
 * binding revision——新归纳正是要绑定 currentRevision 重新取证。
 */
function dependencyCurrentProjection(
  db: DbAdapter, store: Store,
  identity: IdentityRow, deps: DepRow[], nowMs: number,
): Map<string, { currentRevision: number | null; currentStatus: string | null;
  eligibility: boolean; eligibilityReason: string }> {
  const out = new Map<string, { currentRevision: number | null;
    currentStatus: string | null; eligibility: boolean; eligibilityReason: string }>();
  const ids = [...new Set(deps.map((d) => d.to_memory_id))];
  const rows = new Map<string, MemoryRow>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    for (const row of db.all<MemoryRow>(
      'SELECT * FROM memories WHERE id IN (SELECT value FROM json_each(?))',
      JSON.stringify(chunk))) {
      rows.set(row.id, row);
    }
  }
  for (const dep of deps) {
    const row = rows.get(dep.to_memory_id);
    let proj: { currentRevision: number | null; currentStatus: string | null;
      eligibility: boolean; eligibilityReason: string };
    if (row === undefined) {
      proj = { currentRevision: null, currentStatus: null,
        eligibility: false, eligibilityReason: 'missing' };
    } else if (row.scope !== identity.scope || row.scope_id !== identity.scope_id) {
      proj = { currentRevision: null, currentStatus: null,
        eligibility: false, eligibilityReason: 'scope_mismatch' };
    } else if (row.status !== 'active') {
      proj = { currentRevision: row.revision, currentStatus: row.status,
        eligibility: false, eligibilityReason: 'not_active' };
    } else if (!depTimeUsable(dep, row, nowMs)) {
      proj = { currentRevision: row.revision, currentStatus: row.status,
        eligibility: false, eligibilityReason: 'time_ineligible' };
    } else if (cachedSuppressed(db, store, row)) {
      proj = { currentRevision: row.revision, currentStatus: row.status,
        eligibility: false, eligibilityReason: 'suppressed' };
    } else {
      proj = { currentRevision: row.revision, currentStatus: row.status,
        eligibility: true, eligibilityReason: 'eligible' };
    }
    out.set(`${dep.to_memory_id}#${dep.to_revision}`, proj);
  }
  return out;
}

export function observationDetail(
  db: DbAdapter, store: Store, identityId: string, nowMs = Date.now(),
  opts: { offset?: number; limit?: number; viewId?: string; governance?: GovernanceContext } = {},
): Record<string, unknown> {
  const identity = identityById(db, identityId);
  if (identity === undefined) throw new UmcmError('NOT_FOUND', '归纳身份不存在');
  // HF14-01 治理详情门禁：未绑定/异项目 unavailable，不枚举
  // scope/topic/state/依赖/正文（identityId 为调用方自带，不回显其他字段）。
  if (!canGovernScope(resolveGovernanceAccess(db, opts.governance),
    identity.scope, identity.scope_id)) {
    return {
      viewStatus: 'unavailable', identityId, text: null,
      dependencies: [], dependenciesTotal: 0,
      offset: Math.max(0, opts.offset ?? 0), hasMore: false, nextOffset: null,
    };
  }
  const memory = identity.current_memory_id !== null ? getMemory(db, identity.current_memory_id) : undefined;
  const deps = memory !== undefined ? dependenciesOf(db, memory.id, memory.revision) : [];
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.min(50, Math.max(1, opts.limit ?? 20));
  const verdict = memory !== undefined
    ? observationCurrentVerdict(db, store, memory, nowMs)
    : { eligible: false, reason: 'observation_no_current_memory' };
  const currentByDep = dependencyCurrentProjection(db, store, identity, deps, nowMs);
  const detailGovAccess = resolveGovernanceAccess(db, opts.governance);
  const viewId = createHash('sha256').update(JSON.stringify([
    store.restoreEpoch(), detailGovAccess.owner,
    detailGovAccess.access.projectId, detailGovAccess.access.conversationScopeId,
    identity.id, identity.state, identity.change_generation,
    identity.verified_revision, identity.verified_fingerprint,
    memory?.id ?? '', memory?.revision ?? 0, verdict.eligible, verdict.reason,
    deps.map((d) => {
      const cur = currentByDep.get(`${d.to_memory_id}#${d.to_revision}`);
      return [d.to_memory_id, d.to_revision, d.dep_role, d.dep_required, d.dep_state,
        d.note ?? '', cur?.currentRevision ?? null, cur?.currentStatus ?? null,
        cur?.eligibility ?? false];
    }),
  ])).digest('hex').slice(0, 32);
  if (opts.viewId !== undefined && opts.viewId !== viewId) {
    return { identityId: identity.id, viewStatus: 'stale', viewId, state: identity.state,
      eligible: verdict.eligible, dependencies: [], dependenciesTotal: deps.length,
      offset, hasMore: false, nextOffset: null, text: null };
  }
  // HF14-04：support/independentEvidence 共用同一次投影，不重复计算。
  const supportProjection = memory !== undefined
    ? effectiveSupportProjection(db, store, memory.id, memory.revision, nowMs) : null;
  return {
    viewStatus: 'current', viewId,
    identityId: identity.id, topicKey: identity.topic_key, facetKey: identity.facet_key,
    granularity: identity.granularity, entityId: identity.entity_id,
    scope: identity.scope, scopeId: identity.scope_id,
    state: identity.state, stateReason: identity.state_reason,
    currentMemoryId: identity.current_memory_id, verifiedRevision: identity.verified_revision,
    currentRevision: memory?.revision ?? null,
    eligible: verdict.eligible, eligibilityReason: verdict.reason,
    // HF14-04 identity/null 合同明示：更新同一归纳完整复用 identity/
    // target/generation；entityId=null 本身有意义、原样保留，禁止擅自
    // 补 entityId 改变 identity。真正新 topic/范围走合法新建路径。
    identityContract: {
      identityId: identity.id, targetMemoryId: identity.current_memory_id,
      generation: identity.change_generation, entityId: identity.entity_id,
      reuse: 'identity_target_generation_and_entity_null_verbatim',
    },
    support: supportProjection === null ? null : {
      independentSupport: supportProjection.independentSupport,
      humanDirectSupport: supportProjection.humanDirectSupport,
      supportSources: supportProjection.supportSources,
      contextSources: supportProjection.contextSources,
      contradictSources: supportProjection.contradictSources,
      historicalDependencies: supportProjection.historicalDependencies,
      historicalEvidence: supportProjection.historicalEvidence,
      requiredMissing: supportProjection.requiredMissing,
      requiredAspects: supportProjection.requiredAspects,
      requiredHistoricalAspects: supportProjection.requiredHistoricalAspects,
      missingAspects: supportProjection.missingAspects,
      aspectCoverage: supportProjection.aspectCoverage,
      declarationState: supportProjection.declarationState,
      unresolvedRelations: supportProjection.unresolvedRelations,
      conflictingRelations: supportProjection.conflictingRelations },
    independentEvidence: supportProjection?.independentSupport ?? 0,
    changeGeneration: identity.change_generation, processedGeneration: identity.processed_generation,
    restoreEpoch: store.restoreEpoch(),
    text: memory !== undefined && verdict.eligible ? memory.text : null,
    dependenciesTotal: deps.length, offset,
    dependencies: deps.slice(offset, offset + limit).map((d) => {
      const p = parseDepDeclaration(d.note);
      const cur = currentByDep.get(`${d.to_memory_id}#${d.to_revision}`);
      return {
        // 旧 binding：原归纳成立的不可变审计事实（memoryId+revision）。
        memoryId: d.to_memory_id, revision: d.to_revision, role: d.dep_role,
        required: d.dep_required === 1, state: d.dep_state,
        historical: isHistoricalDep(d),
        aspects: p.state === 'declared' ? p.decl.asp : [],
        ...(p.state === 'declared' && p.decl.claim !== undefined
          ? { claim: p.decl.claim } : {}),
        // HF14-04 当前投影：新归纳取证/提交绑定 currentRevision，
        // 不拿旧 revision 试探；eligibility 为当前可用性判定。
        currentRevision: cur?.currentRevision ?? null,
        currentStatus: cur?.currentStatus ?? null,
        eligibility: cur?.eligibility ?? false,
        eligibilityReason: cur?.eligibilityReason ?? 'missing',
      };
    }),
    hasMore: offset + limit < deps.length,
    nextOffset: offset + limit < deps.length ? offset + limit : null,
  };
}

/** M4.1 consolidate 存量登记：仅 supported/inferred 且事件血缘可追溯（F06）。 */
export function registerLegacyConsolidations(
  db: DbAdapter, store: Store, nowMs = Date.now(),
  governance?: GovernanceContext,
): Record<string, unknown> {
  // HF14-01 全 scope 登记是 owner/内部维护动作，adapter 不得触发。
  if (governance !== undefined && governance.principal !== 'owner') {
    throw new UmcmError('UNAUTHORIZED', 'legacy_register 需要所有者执行', 'scoped_governance_denied');
  }
  if (!hasObservationTables(db)) return { registered: 0, reason: 'schema008_missing' };
  const rows = db.all<MemoryRow>(
    `SELECT * FROM memories WHERE status='active' AND evidence='supported' AND authority='inferred'
     AND id NOT IN (SELECT current_memory_id FROM consolidation_identities WHERE current_memory_id IS NOT NULL)
     LIMIT 500`,
  );
  let registered = 0; let skipped = 0;
  for (const row of rows) {
    const prov = db.all<{ to_id: string }>(
      `SELECT to_id FROM provenance_edges WHERE from_kind='memory_version' AND from_id=?
       AND relation='wasDerivedFrom' AND to_kind='event'`,
      `${row.id}#${row.revision}`,
    );
    const summary = evidenceSummary(db, row.id, row.revision);
    if (prov.length < 2 || summary.independent < 2) { skipped += 1; continue; }
    const facetKey = 'legacy';
    const key = identityKeyOf({
      scope: row.scope, scopeId: row.scope_id, topicKey: row.subject_key,
      facetKey, entityId: null, granularity: 'aspect',
    });
    const existing = db.get<IdentityRow>('SELECT * FROM consolidation_identities WHERE identity_key=?', key);
    if (existing !== undefined) { skipped += 1; continue; }
    // 无精确源版本依赖：登记为待核验，不宣称当前核验资格
    db.run(
      `INSERT INTO consolidation_identities(id,identity_key,scope,scope_id,topic_key,facet_key,entity_id,
         granularity,current_memory_id,verified_revision,verified_fingerprint,state,state_reason,
         state_since_ms,last_verified_ms,change_generation,processed_generation,created_ms,updated_ms)
       VALUES(?,?,?,?,?,? ,NULL,'aspect',?,NULL,NULL,'pending_verification','legacy_registered',?,NULL,1,0,?,?)`,
      randomUUID(), key, row.scope, row.scope_id, row.subject_key, facetKey, row.id, nowMs, nowMs, nowMs,
    );
    registered += 1;
  }
  if (registered > 0) clearObservationCache(db, { full: true });
  return { registered, skipped, scanned: rows.length };
}

export function observationDiagnostics(
  db: DbAdapter, governance?: GovernanceContext,
): Record<string, unknown> {
  if (!hasObservationTables(db)) return { available: false };
  const gov = resolveGovernanceAccess(db, governance);
  const mClause = governableScopeClause(gov, 'm.scope', 'm.scope_id');
  const orphanDeps = db.get<{ n: number }>(
    `SELECT COUNT(*) n FROM memory_version_links l
     JOIN memories m ON m.id=l.from_memory_id
     WHERE l.link_kind='derived_from' AND (l.dep_role IS NULL OR l.dep_state IS NULL)
       AND ${mClause.clause}`,
    ...mClause.params,
  )?.n ?? 0;
  const iClause = governableScopeClause(gov, 'scope', 'scope_id');
  const stale = db.get<{ n: number }>(
    `SELECT COUNT(*) n FROM consolidation_identities
     WHERE state='active' AND processed_generation<change_generation AND ${iClause.clause}`,
    ...iClause.params,
  )?.n ?? 0;
  return {
    available: true, legacyDependencyRows: orphanDeps, staleActive: stale,
    ...observationMaintenanceStatus(db, governance),
  };
}
