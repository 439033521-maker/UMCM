import type { DbAdapter } from './db';
import { evidenceIndependenceBatch } from './source-class';

/**
 * S5-M2 T11/T12：证据身份与独立证据计数。
 * S5-M3-Base-RC R02/X05：有效资格与历史留档分开统计。
 *
 * 规则（保守，宁可少判独立也不误判独立）：
 * 1. 事件身份 = (source_id, conversation_id, event_key)。同一条事件被多次引用只算一条。
 * 2. 跨来源重复导入：仅当两条事件的 raw_sha256 相同、且发生时间 occurred_ms 均已知且相同，
 *    才判定为同一份原始证据的重复导入（只计一次）。发生时间未知时不合并，保留不确定性。
 * 3. support 证据不得单独支撑 active 事实；本模块只做统计与暴露，不改变冻结排序。
 * 4. 有效证据（计入 independent/total/角色计数/权重/evidenceOccurredMaxMs）必须同时满足：
 *    - 属于至少一个未失效证据组（联合组任一成员事件失效则整组失效，与
 *      memory.hasValidEvidenceGroup 同一口径），或为无组 legacy 来源；
 *    - 事件 is_current=1 且未带遗忘撤销标记（forget_control:，与 revoke.REVOKED_MARK
 *      同值；此处用字面量避免 evidence-identity→revoke→memory→evidence-identity 循环依赖）。
 *    失效成员保留在 identities 留档中并标注 valid=false 与 invalidReason，
 *    计入 archivalTotal / revokedEventIds / invalidGroupEventIds，不计入有效统计。
 * 5. knowledge-as-of（recordedCutoffMs）：只计组 created_ms<=cutoff 且
 *    (invalid_ms IS NULL OR invalid_ms>cutoff) 的成员；legacy 来源以事件
 *    received_ms<=cutoff 近似。撤销标记无时间戳，knowledge 模式下以组
 *    invalid_ms 为准（无组来源的撤销时刻不可还原，登记为能力边界）。
 *    knowledge 模式不写 evidence_identity_map（不得用历史口径覆盖当前映射）。
 *
 * 证据发生时间（occurred_ms）不等于事实生效时间（valid_from_ms），两者在本模块中始终分开。
 */
export type EvidenceIdentity = {
  eventId: number;
  role: string;
  identityKey: string;
  sourceId: string;
  conversationId: string;
  eventKey: string;
  rawSha256: string;
  occurredMs: number | null;
  receivedMs: number;
  duplicateOf: number | null;
  /** S5-M2.1 E03：与召回内容的独立性；certainty='unknown' 表示未经验证，不得当作已验证独立。 */
  recallDerived: boolean;
  independenceCertainty: 'verified' | 'unknown';
  /** R02：当前（或 knowledge 时点）有效资格；false 为历史留档，不计入有效统计。 */
  valid: boolean;
  invalidReason: string | null;
  /** Hotfix2 R26：遗留重建且来源/加入时间不可证明——保留留档与历史可见，
   * 但不认定 direct、不计独立证据。 */
  legacyUnknown?: boolean;
};

export type EvidenceSummary = {
  /** 有效证据总数（R02 口径变更：旧口径为留档总数，现为有效数；留档见 archivalTotal）。 */
  total: number;
  validTotal: number;
  archivalTotal: number;
  independent: number;
  duplicateEventIds: number[];
  directCount: number;
  correctionCount: number;
  supportCount: number;
  hasHumanDirect: boolean;
  /** S5-M2.1 E02：已知派生自召回内容的证据事件（不计入独立证据）。 */
  recallDerivedEventIds: number[];
  /** 独立性未经核实的独立证据数量（默认情况下的保守口径：可计数，但必须可审计）。 */
  unverifiedIndependence: number;
  /** 有效证据事件的最大发生时间；仅表示证据何时发生，不代表事实何时生效。 */
  evidenceOccurredMaxMs: number | null;
  /** 留档中已失效的事件（撤销标记/非当前/所在组失效/knowledge 时点后追加）。 */
  revokedEventIds: number[];
  invalidGroupEventIds: number[];
  identities: EvidenceIdentity[];
};

export type EvidenceSummaryOptions = {
  /** knowledge-as-of 记录时间截止；缺省为当前口径。 */
  recordedCutoffMs?: number;
};

const REVOKED_MARK = 'forget_control:';

type Row = {
  memory_id: string;
  revision: number;
  event_id: number;
  role: string;
  group_key: string | null;
  group_created_ms: number | null;
  group_invalid_ms: number | null;
  source_id: string;
  conversation_id: string;
  event_key: string;
  raw_sha256: string;
  occurred_ms: number | null;
  received_ms: number;
  is_current: number;
  extract_error: string | null;
  forget_control_exists: number;
};

type Independence = { independent: boolean; certainty: 'verified' | 'unknown' };

const ROLE_RANK: Record<string, number> = { direct: 3, correction: 2, support: 1 };

function eventEligible(r: Row, cutoff: number | undefined): { ok: boolean; reason: string | null } {
  if (cutoff !== undefined) {
    // knowledge 模式：组员以组 created_ms 为证据入账时点（组级判定）；
    // 无组 legacy 来源以事件 received_ms 近似，cutoff 后收到不得泄入旧时点。
    if (r.group_key === null && r.received_ms > cutoff) return { ok: false, reason: 'recorded_after_cutoff' };
    // is_current/普通撤销是当前状态，组 invalid_ms 承担撤销时点语义；
    // 但遗忘标记属不可再使用覆盖，跨知识时点生效，任何 cutoff 都不计数。
    if (r.forget_control_exists === 1) {
      return { ok: false, reason: 'event_forgotten' };
    }
    return { ok: true, reason: null };
  }
  if (r.extract_error !== null && r.extract_error.startsWith(REVOKED_MARK)) {
    return { ok: false, reason: 'event_revoked' };
  }
  if (r.is_current !== 1) return { ok: false, reason: 'event_not_current' };
  return { ok: true, reason: null };
}

/**
 * 按 (memoryId, revision) 的全部来源行计算每事件有效资格。
 * 组有效 = 组未失效（knowledge 模式含 created/invalid 时点）且全部成员事件合格；
 * 事件有效 = 存在一个有效组包含它，或它有无组 legacy 来源且事件合格。
 */
function validityByEvent(rows: Row[], cutoff: number | undefined): Map<number, { valid: boolean; reason: string | null }> {
  const groupRows = new Map<string, Row[]>();
  for (const r of rows) {
    if (r.group_key === null) continue;
    const list = groupRows.get(r.group_key);
    if (list === undefined) groupRows.set(r.group_key, [r]);
    else list.push(r);
  }
  const groupValid = new Map<string, { valid: boolean; reason: string | null }>();
  for (const [key, members] of groupRows) {
    const head = members[0] as Row;
    let valid = true;
    let reason: string | null = null;
    if (cutoff !== undefined) {
      if ((head.group_created_ms ?? 0) > cutoff) { valid = false; reason = 'group_recorded_after_cutoff'; }
      else if (head.group_invalid_ms !== null && head.group_invalid_ms <= cutoff) { valid = false; reason = 'group_invalid_at_cutoff'; }
    } else if (head.group_invalid_ms !== null) {
      valid = false; reason = 'group_invalid';
    }
    if (valid) {
      for (const m of members) {
        const e = eventEligible(m, cutoff);
        if (!e.ok) { valid = false; reason = e.reason; break; }
      }
    }
    groupValid.set(key, { valid, reason });
  }
  const out = new Map<number, { valid: boolean; reason: string | null }>();
  for (const r of rows) {
    const cur = out.get(r.event_id);
    if (cur?.valid) continue;
    if (r.group_key !== null) {
      const g = groupValid.get(r.group_key) as { valid: boolean; reason: string | null };
      if (g.valid) out.set(r.event_id, { valid: true, reason: null });
      else if (cur === undefined) out.set(r.event_id, { valid: false, reason: g.reason });
    } else {
      const e = eventEligible(r, cutoff);
      if (e.ok) out.set(r.event_id, { valid: true, reason: null });
      else if (cur === undefined) out.set(r.event_id, { valid: false, reason: e.reason });
    }
  }
  return out;
}

function buildIdentities(
  inputRows: Row[],
  independence: Map<number, Independence>,
  cutoff: number | undefined,
): EvidenceIdentity[] {
  // memory_sources 中与组员同事件的行是同一证据的来源映射，不是独立 legacy 来源：
  // 组失效时不得经来源映射行复活计数（R02 联合组）。
  const groupedEvents = new Set(inputRows.filter((r) => r.group_key !== null).map((r) => r.event_id));
  const rows = inputRows.filter((r) => r.group_key !== null || !groupedEvents.has(r.event_id));
  const validity = validityByEvent(rows, cutoff);
  // 每事件选角色：有效出现优先，其次 direct>correction>support。
  const bestRow = new Map<number, Row>();
  for (const r of rows) {
    const cur = bestRow.get(r.event_id);
    if (cur === undefined) { bestRow.set(r.event_id, r); continue; }
    const rValid = r.group_key !== null
      ? validity.get(r.event_id)?.valid === true
      : eventEligible(r, cutoff).ok;
    const curValid = cur.group_key !== null
      ? validity.get(cur.event_id)?.valid === true
      : eventEligible(cur, cutoff).ok;
    if (rValid !== curValid) { if (rValid) bestRow.set(r.event_id, r); continue; }
    if ((ROLE_RANK[r.role] ?? 0) > (ROLE_RANK[cur.role] ?? 0)) bestRow.set(r.event_id, r);
  }
  const ordered = [...bestRow.values()].sort((a, b) => a.event_id - b.event_id);
  const byContent = new Map<string, EvidenceIdentity>();
  const out: EvidenceIdentity[] = [];
  for (const r of ordered) {
    const v = validity.get(r.event_id) ?? { valid: false, reason: 'unknown' };
    const legacyUnknown = r.group_key !== null
      && r.group_key.startsWith('orphan-')
      && !r.group_key.startsWith('orphan-legacy-known-');
    const item: EvidenceIdentity = {
      eventId: r.event_id,
      role: legacyUnknown ? 'support' : r.role,
      ...(legacyUnknown ? { legacyUnknown: true } : {}),
      identityKey: `ev:${r.source_id}\u0000${r.conversation_id}\u0000${r.event_key}`,
      sourceId: r.source_id,
      conversationId: r.conversation_id,
      eventKey: r.event_key,
      rawSha256: r.raw_sha256,
      occurredMs: r.occurred_ms,
      receivedMs: r.received_ms,
      duplicateOf: null,
      recallDerived: false,
      independenceCertainty: 'unknown',
      valid: v.valid,
      invalidReason: v.valid ? null : v.reason,
    };
    const ind = independence.get(r.event_id);
    if (ind !== undefined) {
      item.recallDerived = !ind.independent;
      item.independenceCertainty = ind.certainty;
    }
    // 跨来源重复导入只在有效证据间判定：首份已失效时，幸存份应计为独立。
    if (item.valid && r.occurred_ms !== null) {
      const contentKey = `raw:${r.raw_sha256}\u0000${r.occurred_ms}`;
      const first = byContent.get(contentKey);
      if (first !== undefined) item.duplicateOf = first.eventId;
      else byContent.set(contentKey, item);
    }
    out.push(item);
  }
  return out;
}

function summarize(identities: EvidenceIdentity[]): EvidenceSummary {
  const valid = identities.filter((i) => i.valid);
  const independent = valid.filter((i) => i.duplicateOf === null && !i.recallDerived && i.legacyUnknown !== true);
  let occurredMax: number | null = null;
  for (const i of valid) {
    if (i.occurredMs === null) continue;
    occurredMax = occurredMax === null ? i.occurredMs : Math.max(occurredMax, i.occurredMs);
  }
  const directCount = valid.filter((i) => i.role === 'direct').length;
  const correctionCount = valid.filter((i) => i.role === 'correction').length;
  const invalid = identities.filter((i) => !i.valid);
  return {
    total: valid.length,
    validTotal: valid.length,
    archivalTotal: identities.length,
    independent: independent.length,
    recallDerivedEventIds: valid.filter((i) => i.recallDerived).map((i) => i.eventId),
    unverifiedIndependence: independent.filter((i) => i.independenceCertainty === 'unknown').length,
    duplicateEventIds: valid.filter((i) => i.duplicateOf !== null).map((i) => i.eventId),
    directCount,
    correctionCount,
    supportCount: valid.filter((i) => i.role === 'support').length,
    hasHumanDirect: directCount + correctionCount > 0,
    evidenceOccurredMaxMs: occurredMax,
    revokedEventIds: invalid
      .filter((i) => i.invalidReason === 'event_revoked' || i.invalidReason === 'event_not_current')
      .map((i) => i.eventId),
    invalidGroupEventIds: invalid
      .filter((i) => i.invalidReason !== null && i.invalidReason.startsWith('group_'))
      .map((i) => i.eventId),
    identities,
  };
}

const ROW_SELECT = `
  SELECT x.memory_id, x.revision, x.event_id, x.role, x.group_key,
         g.created_ms AS group_created_ms, g.invalid_ms AS group_invalid_ms,
         e.source_id, e.conversation_id, e.event_key, e.raw_sha256,
         e.occurred_ms, e.received_ms, e.is_current, e.extract_error,
         EXISTS (SELECT 1 FROM memory_controls mc
                  WHERE e.extract_error = 'forget_control:' || mc.id
                    AND mc.state='blocked') AS forget_control_exists
    FROM (
      SELECT memory_id, revision, event_id, role, NULL AS group_key FROM memory_sources
       WHERE (memory_id,revision) IN (
         SELECT json_extract(value,'$[0]'), CAST(json_extract(value,'$[1]') AS INTEGER) FROM json_each(?))
      UNION ALL
      SELECT memory_id, revision, event_id, role, group_key FROM memory_evidence_members
       WHERE (memory_id,revision) IN (
         SELECT json_extract(value,'$[0]'), CAST(json_extract(value,'$[1]') AS INTEGER) FROM json_each(?))
    ) x
    JOIN events e ON e.id=x.event_id
    LEFT JOIN memory_evidence_groups g
      ON x.group_key IS NOT NULL AND g.memory_id=x.memory_id AND g.revision=x.revision AND g.group_key=x.group_key
   ORDER BY x.memory_id ASC, x.revision ASC, x.event_id ASC`;

function independenceBatch(db: DbAdapter, eventIds: Set<number>): Map<number, Independence> {
  return evidenceIndependenceBatch(db, eventIds);
}

export function evidenceIdentities(
  db: DbAdapter,
  memoryId: string,
  revision: number,
  opts: EvidenceSummaryOptions = {},
): EvidenceIdentity[] {
  const refsJson = JSON.stringify([[memoryId, revision]]);
  const rows = db.all<Row>(ROW_SELECT, refsJson, refsJson);
  // HF8-04 同类合并：独立性按批加载（与 evidenceSummaries 同一 primitive），
  // 缺分类事件不在 Map 中，buildIdentities 按旧缺分类口径默认未派生/unknown。
  const independence = evidenceIndependenceBatch(db, rows.map((r) => r.event_id));
  return buildIdentities(rows, independence, opts.recordedCutoffMs);
}

/**
 * HF9-03：批量只读证据身份（与 evidenceIdentities 同判定、固定次数查询，
 * 绝不 persistIdentities——检索治理提示是纯读路径，零写副作用）。
 */
export function evidenceIdentitiesBatch(
  db: DbAdapter,
  refs: { memoryId: string; revision: number }[],
): Map<string, EvidenceIdentity[]> {
  const out = new Map<string, EvidenceIdentity[]>();
  const uniq: { memoryId: string; revision: number }[] = [];
  const seen = new Set<string>();
  for (const r of refs) {
    const key = `${r.memoryId}@${r.revision}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(r);
    out.set(key, []);
  }
  if (uniq.length === 0) return out;
  const refsJson = JSON.stringify(uniq.map((r) => [r.memoryId, r.revision]));
  const rows = db.all<Row>(ROW_SELECT, refsJson, refsJson);
  const byRef = new Map<string, Row[]>();
  const eventIds = new Set<number>();
  for (const r of rows) {
    const key = `${r.memory_id}@${r.revision}`;
    const list = byRef.get(key);
    if (list === undefined) byRef.set(key, [r]);
    else list.push(r);
    eventIds.add(r.event_id);
  }
  const independence = independenceBatch(db, eventIds);
  for (const r of uniq) {
    const key = `${r.memoryId}@${r.revision}`;
    out.set(key, buildIdentities(byRef.get(key) ?? [], independence, undefined));
  }
  return out;
}

/**
 * S5-M2.1 G01：批量证据聚合。同一批 (memoryId, revision) 只执行固定次数查询；
 * 单条接口保持完全相同的判定结果。
 */
export function evidenceSummaries(
  db: DbAdapter,
  refs: { memoryId: string; revision: number }[],
  opts: EvidenceSummaryOptions = {},
): Map<string, EvidenceSummary> {
  const out = new Map<string, EvidenceSummary>();
  if (refs.length === 0) return out;
  const uniq: { memoryId: string; revision: number }[] = [];
  const seen = new Set<string>();
  for (const r of refs) {
    const key = `${r.memoryId}@${r.revision}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(r);
  }
  const refsJson = JSON.stringify(uniq.map((r) => [r.memoryId, r.revision]));
  const rows = db.all<Row>(ROW_SELECT, refsJson, refsJson);
  const byRef = new Map<string, Row[]>();
  const eventIds = new Set<number>();
  for (const r of rows) {
    const key = `${r.memory_id}@${r.revision}`;
    const list = byRef.get(key);
    if (list === undefined) byRef.set(key, [r]);
    else list.push(r);
    eventIds.add(r.event_id);
  }
  const independence = independenceBatch(db, eventIds);
  const allIdentities: EvidenceIdentity[] = [];
  for (const r of uniq) {
    const key = `${r.memoryId}@${r.revision}`;
    const identities = buildIdentities(byRef.get(key) ?? [], independence, opts.recordedCutoffMs);
    allIdentities.push(...identities);
    out.set(key, summarize(identities));
  }
  if (opts.recordedCutoffMs === undefined) persistIdentities(db, allIdentities);
  return out;
}

export function evidenceSummary(
  db: DbAdapter,
  memoryId: string,
  revision: number,
  opts: EvidenceSummaryOptions = {},
): EvidenceSummary {
  const identities = evidenceIdentities(db, memoryId, revision, opts);
  if (opts.recordedCutoffMs === undefined) persistIdentities(db, identities);
  return summarize(identities);
}

/**
 * S5-M2 T12：证据质量权重（治理用，不参与自动召回排序）。
 * 输入为有效口径（total=有效总数）：撤销后 independent/角色计数下降，权重随之下降。
 */
export function governanceWeight(s: Pick<EvidenceSummary, 'independent' | 'directCount' | 'correctionCount' | 'total'>): number {
  if (s.total === 0) return 0;
  const independence = Math.min(1, s.independent / 3);
  const humanShare = (s.directCount + s.correctionCount) / s.total;
  const correction = s.correctionCount > 0 ? 1 : 0;
  return Number((0.5 * independence + 0.35 * humanShare + 0.15 * correction).toFixed(4));
}

/**
 * S5-M2.1 E01：把身份判定写入权威映射表，使「同一份证据」可被外部审计与重启后复核。
 * 只读连接或写入失败时静默跳过：读取路径不得因为审计写入而失败。
 * R02：independent 标志只对有效、非重复、非召回派生证据为 1。
 */
function persistIdentities(db: DbAdapter, identities: EvidenceIdentity[]): void {
  if (identities.length === 0) return;
  try {
    const now = Date.now();
    const byEvent = new Map<number, EvidenceIdentity>();
    for (const i of identities) byEvent.set(i.eventId, i);
    const payload = JSON.stringify(
      [...byEvent.values()].map((i) => ({
        eventId: i.eventId,
        identityKey: i.identityKey,
        contentKey: i.occurredMs === null ? null : `raw:${i.rawSha256}\u0000${i.occurredMs}`,
        canonicalEventId: i.duplicateOf ?? i.eventId,
        duplicateOf: i.duplicateOf,
        independent: i.valid && i.duplicateOf === null && !i.recallDerived ? 1 : 0,
        basis: !i.valid
          ? `invalid:${i.invalidReason ?? 'unknown'}`
          : i.recallDerived ? 'recall_derived' : i.duplicateOf === null ? 'event_identity' : 'content_duplicate',
      })),
    );
    db.run(
      `INSERT INTO evidence_identity_map(event_id,identity_key,content_key,canonical_event_id,duplicate_of,
           independent,basis,updated_ms)
       SELECT json_extract(j.value,'$.eventId'), json_extract(j.value,'$.identityKey'), json_extract(j.value,'$.contentKey'),
              json_extract(j.value,'$.canonicalEventId'), json_extract(j.value,'$.duplicateOf'),
              json_extract(j.value,'$.independent'), json_extract(j.value,'$.basis'), ?
         FROM json_each(?) AS j
        WHERE true
       ON CONFLICT(event_id) DO UPDATE SET
         identity_key=excluded.identity_key,
         content_key=excluded.content_key,
         canonical_event_id=excluded.canonical_event_id,
         duplicate_of=excluded.duplicate_of,
         independent=excluded.independent,
         basis=excluded.basis,
         updated_ms=excluded.updated_ms`,
      now,
      payload,
    );
  } catch {
    // 只读连接、迁移未完成或并发写入冲突：审计写入不是读取前置条件。
  }
}
