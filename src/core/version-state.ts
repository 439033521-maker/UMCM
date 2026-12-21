import type { DbAdapter } from './db';

/**
 * S5-M2.1 D02/D03：版本级双时间与时间不确定性。
 *
 * 权威性：
 * - 版本级事实区间与记录时间以 memory_version_states 为唯一权威来源；
 * - memories.valid_from_ms / valid_to_ms 只是「当前认识」的投影，由写入事务同步生成；
 * - 重启与恢复后按 verifyProjection 重新校验，投影与权威数据不一致即为缺陷。
 *
 * 两个时间维度严格分离：
 * - 事实时间：fact_from_ms / fact_to_ms，事实实际在何时成立；
 * - 记录时间：recorded_ms / recognized_until_ms，UMCM 何时获知、确认或纠正该版本。
 * 任何实现都不得用其中一个填充另一个。
 */

export const TIME_CERTAINTIES = ['exact', 'coarse', 'open_evidence', 'unknown', 'inferred'] as const;
export type TimeCertainty = (typeof TIME_CERTAINTIES)[number];

export const FACT_STATUSES = [
  'asserted', 'historical', 'superseded', 'retracted', 'erroneous', 'pending_confirmation',
] as const;
export type FactStatus = (typeof FACT_STATUSES)[number];

export const CHANGE_KINDS = [
  'initial', 'revise', 'fact_change', 'user_correction', 'expire', 'historical_insert',
  'conflict_resolution', 'restore', 'backfill',
] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export type VersionState = {
  memoryId: string;
  revision: number;
  factFromMs: number | null;
  factFromCertainty: TimeCertainty;
  factToMs: number | null;
  factToCertainty: TimeCertainty;
  timeSource: string;
  timePrecision: string | null;
  factStatus: FactStatus;
  recordedMs: number;
  recognizedUntilMs: number | null;
  changeKind: ChangeKind;
  evidenceEventId: number | null;
  note: string | null;
  createdMs: number;
  updatedMs: number;
};

type Row = {
  memory_id: string; revision: number;
  fact_from_ms: number | null; fact_from_certainty: string;
  fact_to_ms: number | null; fact_to_certainty: string;
  time_source: string; time_precision: string | null;
  fact_status: string; recorded_ms: number; recognized_until_ms: number | null;
  change_kind: string; evidence_event_id: number | null; note: string | null;
  created_ms: number; updated_ms: number;
};

/**
 * RB2-01：fact_claim 声明段（fact-relation 规范编码）随版本生命周期持久。
 * 同版本状态覆写（expire/retire/关闭认可等）未带新声明时保留旧声明段，
 * 不得因 note 覆写丢失语义身份；新 note 自带声明段时以新为准。
 */
function preserveFactClaimSegment(existingNote: string | null, nextNote: string | null): string | null {
  const marker = 'fact_claim:v1:';
  if (existingNote === null || !existingNote.includes(marker)) return nextNote;
  if (nextNote !== null && nextNote.includes(marker)) return nextNote;
  // 只取声明段本身（JSON 平衡括号）：段后待确认决定等元数据不随声明搬运/重复。
  const at = existingNote.indexOf(marker);
  const jsonStart = at + marker.length;
  let end = existingNote.length;
  if (existingNote[jsonStart] === '{') {
    let depth = 0; let inString = false; let escaped = false;
    for (let i = jsonStart; i < existingNote.length; i++) {
      const ch = existingNote[i] as string;
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
  }
  const segment = existingNote.slice(at, end);
  return nextNote === null || nextNote === '' ? segment : `${nextNote};${segment}`;
}

function toState(r: Row): VersionState {
  return {
    memoryId: r.memory_id,
    revision: r.revision,
    factFromMs: r.fact_from_ms,
    factFromCertainty: r.fact_from_certainty as TimeCertainty,
    factToMs: r.fact_to_ms,
    factToCertainty: r.fact_to_certainty as TimeCertainty,
    timeSource: r.time_source,
    timePrecision: r.time_precision,
    factStatus: r.fact_status as FactStatus,
    recordedMs: r.recorded_ms,
    recognizedUntilMs: r.recognized_until_ms,
    changeKind: r.change_kind as ChangeKind,
    evidenceEventId: r.evidence_event_id,
    note: r.note,
    createdMs: r.created_ms,
    updatedMs: r.updated_ms,
  };
}

const SELECT = `SELECT memory_id, revision, fact_from_ms, fact_from_certainty, fact_to_ms, fact_to_certainty,
  time_source, time_precision, fact_status, recorded_ms, recognized_until_ms, change_kind,
  evidence_event_id, note, created_ms, updated_ms FROM memory_version_states`;

export function versionStatesOf(db: DbAdapter, memoryId: string): VersionState[] {
  return db.all<Row>(`${SELECT} WHERE memory_id=? ORDER BY revision ASC`, memoryId).map(toState);
}

export function versionState(db: DbAdapter, memoryId: string, revision: number): VersionState | undefined {
  const row = db.get<Row>(`${SELECT} WHERE memory_id=? AND revision=?`, memoryId, revision);
  return row === undefined ? undefined : toState(row);
}

export type VersionStateInput = {
  memoryId: string;
  revision: number;
  factFromMs?: number | null;
  factFromCertainty?: TimeCertainty;
  factToMs?: number | null;
  factToCertainty?: TimeCertainty;
  timeSource: string;
  timePrecision?: string | null;
  factStatus: FactStatus;
  recordedMs: number;
  recognizedUntilMs?: number | null;
  changeKind: ChangeKind;
  evidenceEventId?: number | null;
  note?: string | null;
  nowMs: number;
};

function assertBoundary(value: number | null, certainty: TimeCertainty, side: 'from' | 'to', memoryId: string, revision: number): void {
  if (value === null && certainty !== 'unknown' && certainty !== 'open_evidence' && certainty !== 'inferred') {
    throw new Error(`version_state_invalid:${memoryId}:${revision}:${side}_null_requires_unknown_or_open`);
  }
  if (value !== null && certainty === 'unknown') {
    throw new Error(`version_state_invalid:${memoryId}:${revision}:${side}_value_with_unknown_certainty`);
  }
}

/**
 * 写入（或幂等更新）一个版本的时间状态。
 * recorded_ms 一旦写入不可改变：记录时间描述「系统何时首次记录该版本」，事后改写即为伪造历史。
 * 已存在且 recorded_ms 不一致时抛错，由调用方按缺陷处理，不静默覆盖。
 */
export function writeVersionState(db: DbAdapter, input: VersionStateInput): VersionState {
  const from = input.factFromMs ?? null;
  const to = input.factToMs ?? null;
  const fromCertainty = input.factFromCertainty ?? (from === null ? 'unknown' : 'coarse');
  const toCertainty = input.factToCertainty ?? (to === null ? 'unknown' : 'coarse');
  assertBoundary(from, fromCertainty, 'from', input.memoryId, input.revision);
  assertBoundary(to, toCertainty, 'to', input.memoryId, input.revision);
  if (from !== null && to !== null && to <= from) {
    throw new Error(`version_state_invalid:${input.memoryId}:${input.revision}:interval_not_half_open`);
  }
  const recognizedUntil = input.recognizedUntilMs ?? null;
  if (recognizedUntil !== null && recognizedUntil < input.recordedMs) {
    throw new Error(`version_state_invalid:${input.memoryId}:${input.revision}:recognized_before_recorded`);
  }

  const existing = versionState(db, input.memoryId, input.revision);
  if (existing !== undefined) {
    if (existing.recordedMs !== input.recordedMs) {
      throw new Error(`version_state_immutable_recorded:${input.memoryId}:${input.revision}`);
    }
    db.run(
      `UPDATE memory_version_states
          SET fact_from_ms=?, fact_from_certainty=?, fact_to_ms=?, fact_to_certainty=?, time_source=?,
              time_precision=?, fact_status=?, recognized_until_ms=?, change_kind=?, evidence_event_id=?,
              note=?, updated_ms=?
        WHERE memory_id=? AND revision=?`,
      from, fromCertainty, to, toCertainty, input.timeSource,
      input.timePrecision ?? null, input.factStatus, recognizedUntil, input.changeKind,
      input.evidenceEventId ?? null,
      preserveFactClaimSegment(existing.note, input.note ?? null), input.nowMs,
      input.memoryId, input.revision,
    );
  } else {
    db.run(
      `INSERT INTO memory_version_states(memory_id,revision,fact_from_ms,fact_from_certainty,fact_to_ms,fact_to_certainty,
         time_source,time_precision,fact_status,recorded_ms,recognized_until_ms,change_kind,evidence_event_id,note,
         created_ms,updated_ms)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      input.memoryId, input.revision, from, fromCertainty, to, toCertainty,
      input.timeSource, input.timePrecision ?? null, input.factStatus, input.recordedMs, recognizedUntil,
      input.changeKind, input.evidenceEventId ?? null, input.note ?? null,
      input.nowMs, input.nowMs,
    );
  }
  const out = versionState(db, input.memoryId, input.revision);
  if (out === undefined) throw new Error(`version_state_write_failed:${input.memoryId}:${input.revision}`);
  return out;
}

/**
 * 停止认可某个版本为「当前认识」。
 * 只改变记录时间维度与事实状态，不触碰事实区间。
 */
export function closeRecognition(
  db: DbAdapter,
  memoryId: string,
  revision: number,
  untilMs: number,
  factStatus: FactStatus,
  nowMs: number,
  note?: string,
): void {
  const current = versionState(db, memoryId, revision);
  if (current === undefined) throw new Error(`version_state_missing:${memoryId}:${revision}`);
  if (untilMs < current.recordedMs) throw new Error(`version_state_invalid:${memoryId}:${revision}:recognized_before_recorded`);
  db.run(
    `UPDATE memory_version_states SET recognized_until_ms=?, fact_status=?, note=?, updated_ms=?
      WHERE memory_id=? AND revision=?`,
    untilMs, factStatus,
    note === undefined ? current.note : preserveFactClaimSegment(current.note, note),
    nowMs, memoryId, revision,
  );
}

/* ------------------------------ 事实时间判定 ------------------------------ */

export type FactMatch = 'definite' | 'possible' | 'unknown' | 'excluded';

export type FactMatchResult = {
  match: FactMatch;
  /** 判定依据，供调用方与报告说明，不得隐藏。 */
  reason: string;
};

function boundaryKind(value: number | null, certainty: TimeCertainty): 'known' | 'open' | 'inferred' | 'unknown' {
  if (value !== null) return certainty === 'inferred' ? 'inferred' : 'known';
  if (certainty === 'open_evidence') return 'open';
  if (certainty === 'inferred') return 'inferred';
  return 'unknown';
}

/**
 * D03：某个事实版本在事实时点 atMs 是否成立。
 *
 * 明确规则：
 * - fact_status 为 retracted / erroneous：该版本不是成立过的事实，直接 excluded
 *   （它仍然可以出现在「系统当时相信什么」的记录时间查询里）；
 * - 已知边界越界：excluded；
 * - 两侧均为未知：unknown——不得把时间未知默认解释为「在任意历史时点都成立」；
 * - 任一侧未知或推断：possible（可能成立，但不能断言）；
 * - 其余：definite。
 */
export function factMatchAt(state: VersionState, atMs: number): FactMatchResult {
  if (state.factStatus === 'retracted' || state.factStatus === 'erroneous') {
    return { match: 'excluded', reason: `fact_status_${state.factStatus}` };
  }
  const fromKind = boundaryKind(state.factFromMs, state.factFromCertainty);
  const toKind = boundaryKind(state.factToMs, state.factToCertainty);

  if (state.factFromMs !== null && atMs < state.factFromMs) {
    return { match: 'excluded', reason: 'before_fact_from' };
  }
  if (state.factToMs !== null && atMs >= state.factToMs) {
    return { match: 'excluded', reason: 'at_or_after_fact_to' };
  }
  if (fromKind === 'unknown' && toKind === 'unknown') {
    return { match: 'unknown', reason: 'both_boundaries_unknown' };
  }
  if (fromKind === 'unknown' || toKind === 'unknown') {
    return { match: 'possible', reason: fromKind === 'unknown' ? 'fact_from_unknown' : 'fact_to_unknown' };
  }
  if (fromKind === 'inferred' || toKind === 'inferred') {
    return { match: 'possible', reason: 'inferred_boundary' };
  }
  return { match: 'definite', reason: 'within_known_interval' };
}

/* ------------------------------ 记录时间判定 ------------------------------ */

export type RecognitionState = 'recognized' | 'not_yet_recorded' | 'no_longer_recognized';

/**
 * 记录时间维度：在 recordedAsOfMs 这个时点，系统是否把该版本当作当前认识。
 * 与事实时间完全独立：系统可以在 T2 才记录一个 T1 就成立的事实。
 */
export function recognitionAt(state: VersionState, recordedAsOfMs: number): RecognitionState {
  if (state.recordedMs > recordedAsOfMs) return 'not_yet_recorded';
  if (state.recognizedUntilMs !== null && state.recognizedUntilMs <= recordedAsOfMs) return 'no_longer_recognized';
  return 'recognized';
}

/* ------------------------------ 当前投影与一致性 ------------------------------ */

export type ProjectionMismatch = {
  memoryId: string;
  revision: number;
  field: 'valid_from_ms' | 'valid_to_ms';
  projected: number | null;
  authoritative: number | null;
};

/**
 * 由权威版本状态生成 memories 当前行的事实区间投影。
 * 只在写入事务内调用；调用方负责同步 updated_ms 与索引。
 */
export function syncCurrentProjection(db: DbAdapter, memoryId: string, revision: number): void {
  const state = versionState(db, memoryId, revision);
  if (state === undefined) return;
  db.run(
    'UPDATE memories SET valid_from_ms=?, valid_to_ms=? WHERE id=? AND revision=?',
    state.factFromMs, state.factToMs, memoryId, revision,
  );
}

/**
 * 重启与恢复后的投影一致性校验。
 * memories 当前行的事实区间必须等于当前版本的权威状态；不一致即返回明细，由调用方按缺陷处理。
 */
export function verifyProjection(db: DbAdapter, memoryId?: string): ProjectionMismatch[] {
  const rows = db.all<{
    id: string; revision: number; valid_from_ms: number | null; valid_to_ms: number | null;
    fact_from_ms: number | null; fact_to_ms: number | null;
  }>(
    `SELECT m.id, m.revision, m.valid_from_ms, m.valid_to_ms, s.fact_from_ms, s.fact_to_ms
       FROM memories m LEFT JOIN memory_version_states s ON s.memory_id=m.id AND s.revision=m.revision
      WHERE (? IS NULL OR m.id=?)
      ORDER BY m.id ASC`,
    memoryId ?? null, memoryId ?? null,
  );
  const out: ProjectionMismatch[] = [];
  for (const r of rows) {
    if (r.fact_from_ms === null && r.fact_to_ms === null && r.valid_from_ms === null && r.valid_to_ms === null) continue;
    if ((r.fact_from_ms ?? null) !== (r.valid_from_ms ?? null)) {
      out.push({ memoryId: r.id, revision: r.revision, field: 'valid_from_ms', projected: r.valid_from_ms, authoritative: r.fact_from_ms });
    }
    if ((r.fact_to_ms ?? null) !== (r.valid_to_ms ?? null)) {
      out.push({ memoryId: r.id, revision: r.revision, field: 'valid_to_ms', projected: r.valid_to_ms, authoritative: r.fact_to_ms });
    }
  }
  return out;
}
