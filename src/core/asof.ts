import type { DbAdapter } from './db';
import { evidenceSummaries } from './evidence-identity';
import { factMatchAt, recognitionAt, type ChangeKind, type FactMatch, type FactStatus, type RecognitionState, type TimeCertainty } from './version-state';
import { listConflicts, type Conflict } from './lineage';
import { Store } from './store';
import { buildMemorySuppressionIndex } from './controls';

/**
 * S5-M2.1 T02/T03：版本级双时间历史查询（as-of）。
 * S5-M3-Base-RC R01/R11/X05 修订：
 * - R01 版本选择：记录时间内全部候选版本中选真正适用版（事实区间覆盖 asOf、
 *   状态/认可语义保留），不再先取最大 revision 再筛区间丢弃旧版。
 *   排序：asserted/historical/pending_confirmation 优先于 superseded，
 *   同级取 revision 大者；erroneous/retracted 在 knowledge 时点仍被认可时
 *   按 asserted 参与（当时系统相信它），已不认可时排除。
 * - R11 有界物化：按稳定排序 keyset 分块扫描记忆（块大小与 offset+limit 相关、
 *   上限 500），每块批量取版本状态与候选正文，窗口填满即停；不再全量物化。
 *   最坏情况（匹配稀少）仍需扫描全部候选记忆，但内存有界，扫描量经诊断暴露。
 * - X05 knowledge-as-of：证据聚合带 recordedCutoff，组 created/invalid 时点
 *   决定证据是否计入旧时点；无 cutoff 的纯事实时点查询包含后来追加证据。
 *   能力边界：memories.status 与 fact_status 无状态历史，返回值为当前值
 *   （recognition 字段给出记录时间维度判定），不伪造当时状态。
 *
 * 权威数据是 memory_version_states：
 * - 事实时间：按该版本自己的事实区间与确定性判定（factMatchAt）；
 * - 记录时间：按 recorded_ms / recognized_until_ms 判定系统当时掌握的是哪个版本。
 * 两者不得互相填充。
 *
 * 兼容性：从未有版本状态的行回退旧当前行区间语义，标注 timeSource='legacy_row'；
 * 有版本状态但全部记录于 cutoff 之后的记忆在 knowledge 时点尚不存在，不回退 legacy。
 */
export type AsOfMemory = {
  memoryId: string;
  scope: string;
  scopeId: string;
  subjectKey: string;
  kind: string;
  currentStatus: string;
  revisionAtAsOf: number;
  currentRevision: number;
  textAtAsOf: string;
  validFromMs: number | null;
  validToMs: number | null;
  validityKnown: boolean;
  createdAtMs: number;
  /** 有效证据事件最大发生时间；仅表示证据何时发生，不等于事实生效时间。 */
  evidenceOccurredMaxMs: number | null;
  independentEvidence: number;
  duplicateEvidence: number;
  /** 留档证据总数（含已失效）；与 independentEvidence 的有效口径分开。 */
  archivalEvidence: number;
  factMatch: FactMatch;
  factMatchReason: string;
  recognition: RecognitionState;
  factStatus: FactStatus | 'legacy';
  factFromCertainty: TimeCertainty | null;
  factToCertainty: TimeCertainty | null;
  timeSource: 'version_state' | 'legacy_row';
  changeKind: string | null;
  recordedMs: number | null;
  recognizedUntilMs: number | null;
};

export type AsOfDiagnostics = {
  chunks: number;
  scannedMemories: number;
  materializedVersionRows: number;
  materializedTextRows: number;
  queries: number;
};

export type AsOfQuery = {
  asOfMs: number;
  recordedAsOfMs?: number;
  projectId?: string;
  conversationKey?: string;
  limit?: number;
  offset?: number;
  excludeUnknownValidity?: boolean;
  minMatch?: 'definite' | 'possible' | 'any';
  includeConflicts?: boolean;
  /** R11 诊断回调（内部/评测用，不进 HTTP 合同）。 */
  onDiagnostics?: (d: AsOfDiagnostics) => void;
};

export type AsOfResult = {
  items: AsOfMemory[];
  conflicts: Conflict[];
};

type MemoryRow = {
  id: string; scope: string; scope_id: string; subject_key: string; kind: string; status: string;
  cur_revision: number; valid_from_ms: number | null; valid_to_ms: number | null; created_ms: number;
  text: string; control_generation: number | null; has_tainted: number;
};

type StateRow = {
  memory_id: string; revision: number;
  fact_from_ms: number | null; fact_from_certainty: string;
  fact_to_ms: number | null; fact_to_certainty: string;
  time_source: string; fact_status: string; recorded_ms: number;
  recognized_until_ms: number | null; change_kind: string; note: string | null;
};

const MATCH_RANK: Record<FactMatch, number> = { definite: 3, possible: 2, unknown: 1, excluded: 0 };

function passes(min: 'definite' | 'possible' | 'any', match: FactMatch): boolean {
  if (match === 'excluded') return false;
  if (min === 'any') return true;
  if (min === 'possible') return MATCH_RANK[match] >= MATCH_RANK.possible;
  return match === 'definite';
}

/** 版本状态优先级：当前认识（asserted 等）优先于已被真实变化取代的 superseded。 */
function statusRank(status: string): number {
  if (status === 'asserted' || status === 'historical') return 3;
  if (status === 'pending_confirmation') return 2;
  if (status === 'superseded') return 1;
  return 0;
}

export function queryMemoriesAsOf(db: DbAdapter, q: AsOfQuery): AsOfMemory[] {
  return queryAsOf(db, q).items;
}

export function queryAsOf(db: DbAdapter, q: AsOfQuery): AsOfResult {
  const limit = Math.min(Math.max(q.limit ?? 100, 1), 500);
  const offset = Math.max(0, Math.floor(q.offset ?? 0));
  const recordedCutoff = q.recordedAsOfMs ?? Number.MAX_SAFE_INTEGER;
  const minMatch = q.minMatch ?? 'any';
  const chunkSize = Math.max(64, Math.min(500, offset + limit));
  const diag: AsOfDiagnostics = {
    chunks: 0, scannedMemories: 0, materializedVersionRows: 0, materializedTextRows: 0, queries: 0,
  };

  // R16 抑制纵深：遗忘/抑制控制命中的记忆不得经历史查询返回（全部候选，
  // 不只 review）。无 blocked/released 控制时零成本跳过。
  diag.queries += 1;
  const suppression = buildMemorySuppressionIndex(db, new Store(db));
  const explicitKnowledge = q.recordedAsOfMs !== undefined;
  type Candidate = { item: AsOfMemory; memoryId: string; revision: number };
  const window: Candidate[] = [];
  let skipped = 0;
  let cursor: [number, string, string, string, string] | null = null;

  for (;;) {
    if (window.length >= limit) break;
    diag.chunks += 1;
    diag.queries += 1;
    const memories = db.all<MemoryRow>(
      `SELECT m.id, m.scope, m.scope_id, m.subject_key, m.kind, m.status,
              m.revision AS cur_revision, m.valid_from_ms, m.valid_to_ms, m.created_ms,
              m.text, m.control_generation,
              EXISTS (SELECT 1 FROM memory_evidence_groups g
                       WHERE NOT EXISTS (SELECT 1 FROM memory_evidence_members mb
                                          WHERE mb.memory_id=g.memory_id AND mb.revision=g.revision
                                            AND mb.group_key=g.group_key)
                          OR EXISTS (SELECT 1 FROM memory_evidence_members mb2
                                       JOIN events ev ON ev.id=mb2.event_id
                                       JOIN memory_controls mc
                                         ON ev.extract_error = 'forget_control:' || mc.id
                                      WHERE mb2.memory_id=g.memory_id AND mb2.revision=g.revision
                                        AND mb2.group_key=g.group_key AND mc.state='blocked')
                     ) AS has_tainted
         FROM memories m
        WHERE (m.scope='global' OR (m.scope='project' AND m.scope_id=?) OR (m.scope='conversation' AND m.scope_id=?))
          AND (m.status IN ('active','superseded','expired')
            -- Hotfix2 R23：review 记忆只在显式知识时点进入候选；SQL 仅作
            -- 粗筛（不以当前 revision 为必要条件），逐版本资格由下方 JS
            -- 统一判定（曾被认可 + 该版证据在知识时点有效 + 抑制纵深），
            -- SQL 与 JS 语义一致且 SQL 不排除合法历史版本。
            OR (m.status='review' AND ? = 1))
          AND m.created_ms<=?
          AND (
            EXISTS (SELECT 1 FROM memory_version_states s
                     WHERE s.memory_id=m.id AND s.recorded_ms<=?
                       AND (s.fact_from_ms IS NULL OR s.fact_from_ms<=?)
                       AND (s.fact_to_ms IS NULL OR s.fact_to_ms>?))
            OR (
              NOT EXISTS (SELECT 1 FROM memory_version_states s2 WHERE s2.memory_id=m.id)
              AND (m.valid_from_ms IS NULL OR m.valid_from_ms<=?)
              AND (m.valid_to_ms IS NULL OR m.valid_to_ms>?)
            )
          )
          AND (? IS NULL OR (m.created_ms, m.subject_key, m.scope, m.scope_id, m.id) > (?,?,?,?,?))
        ORDER BY m.created_ms ASC, m.subject_key ASC, m.scope ASC, m.scope_id ASC, m.id ASC
        LIMIT ?`,
      q.projectId ?? '',
      q.conversationKey ?? '',
      explicitKnowledge ? 1 : 0,
      recordedCutoff,
      recordedCutoff,
      q.asOfMs,
      q.asOfMs,
      q.asOfMs,
      q.asOfMs,
      cursor === null ? null : 1,
      cursor?.[0] ?? 0, cursor?.[1] ?? '', cursor?.[2] ?? '', cursor?.[3] ?? '', cursor?.[4] ?? '',
      chunkSize,
    );
    if (memories.length === 0) break;
    diag.scannedMemories += memories.length;
    const last = memories[memories.length - 1] as MemoryRow;
    cursor = [last.created_ms, last.subject_key, last.scope, last.scope_id, last.id];

    const idsJson = JSON.stringify(memories.map((m) => m.id));
    diag.queries += 1;
    const states = db.all<StateRow>(
      `SELECT memory_id, revision, fact_from_ms, fact_from_certainty, fact_to_ms, fact_to_certainty,
              time_source, fact_status, recorded_ms, recognized_until_ms, change_kind, note
         FROM memory_version_states
        WHERE memory_id IN (SELECT value FROM json_each(?)) AND recorded_ms<=?
          AND (fact_from_ms IS NULL OR fact_from_ms<=?)
          AND (fact_to_ms IS NULL OR fact_to_ms>?)
        ORDER BY memory_id ASC, revision ASC`,
      idsJson,
      recordedCutoff,
      q.asOfMs,
      q.asOfMs,
    );
    diag.materializedVersionRows += states.length;
    const statesByMemory = new Map<string, StateRow[]>();
    for (const s of states) {
      const list = statesByMemory.get(s.memory_id);
      if (list === undefined) statesByMemory.set(s.memory_id, [s]);
      else list.push(s);
    }
    // 哪些记忆从未有版本状态（legacy 回退资格）：一次批量查询。
    const legacyIds = memories.filter((m) => !statesByMemory.has(m.id)).map((m) => m.id);
    const hasAnyState = new Set<string>();
    if (legacyIds.length > 0) {
      diag.queries += 1;
      const rows = db.all<{ memory_id: string }>(
        `SELECT DISTINCT memory_id FROM memory_version_states
          WHERE memory_id IN (SELECT value FROM json_each(?))`,
        JSON.stringify(legacyIds),
      );
      for (const r of rows) hasAnyState.add(r.memory_id);
    }

    // Hotfix2 R23：review 记忆逐版本证据资格（知识时点口径）批量判定。
    // 有效 = 组在 cutoff 前创建、cutoff 时未失效、含 direct/correction
    // 成员（或遗留重建组，独立计数另由 evidence-identity 保守处理）、
    // 且成员不被真实遗忘控制覆盖。与 evidenceSummaries 的 cutoff 口径一致。
    const eligibleReviewEvidence = new Set<string>();
    const reviewIds = memories.filter((m) => m.status === 'review').map((m) => m.id);
    if (reviewIds.length > 0 && explicitKnowledge) {
      diag.queries += 1;
      const rows = db.all<{ memory_id: string; revision: number }>(
        `SELECT DISTINCT g.memory_id, g.revision
           FROM memory_evidence_groups g
           JOIN memories m ON m.id=g.memory_id
          WHERE g.memory_id IN (SELECT value FROM json_each(?))
            AND g.created_ms<=? AND (g.invalid_ms IS NULL OR g.invalid_ms>?)
            AND EXISTS (SELECT 1 FROM memory_evidence_members mb
                         WHERE mb.memory_id=g.memory_id AND mb.revision=g.revision
                           AND mb.group_key=g.group_key
                           AND (mb.role IN ('direct','correction') OR g.group_key LIKE 'orphan-%'))
            AND NOT EXISTS (SELECT 1 FROM memory_evidence_members mb2
                             JOIN events ev ON ev.id=mb2.event_id
                             JOIN memory_controls mc
                               ON ev.extract_error = 'forget_control:' || mc.id
                              WHERE mb2.memory_id=g.memory_id AND mb2.revision=g.revision
                                AND mb2.group_key=g.group_key
                                AND (mc.state='blocked'
                                     OR (mc.state='released'
                                         AND COALESCE(m.control_generation,0)
                                             <= COALESCE(mc.released_generation, mc.created_generation))))`,
        JSON.stringify(reviewIds), recordedCutoff, recordedCutoff,
      );
      for (const r of rows) eligibleReviewEvidence.add(`${r.memory_id}@${r.revision}`);
    }

    // Hotfix2 R23 不可再使用覆盖（版本级、跨知识时点）：某版全部证据组
    // 均被遗忘标记污染或物理删除成空组、且无干净组时，该版任何知识时点
    // 都不返回（普通撤销不属污染，撤销前知识时点仍可还原）。无证据组
    // 的所有者显式事实/legacy 行不受此规则影响。
    const taintedOnlyVersions = new Set<string>();
    if (memories.length > 0 && memories[0]?.has_tainted === 1) {
      diag.queries += 1;
      // 先筛污染组（空组/遗忘标记，罕见），再确认该版无干净组，
      // 避免对全部证据组聚合（性能邻域）。
      const rows = db.all<{ memory_id: string; revision: number }>(
        `SELECT DISTINCT g.memory_id, g.revision
           FROM memory_evidence_groups g
           JOIN memories m ON m.id=g.memory_id
          WHERE g.memory_id IN (SELECT value FROM json_each(?))
            AND (NOT EXISTS (SELECT 1 FROM memory_evidence_members mb
                              WHERE mb.memory_id=g.memory_id AND mb.revision=g.revision
                                AND mb.group_key=g.group_key)
                 OR EXISTS (SELECT 1 FROM memory_evidence_members mb2
                              JOIN events ev ON ev.id=mb2.event_id
                              JOIN memory_controls mc
                                ON ev.extract_error = 'forget_control:' || mc.id
                             WHERE mb2.memory_id=g.memory_id AND mb2.revision=g.revision
                               AND mb2.group_key=g.group_key
                               AND (mc.state='blocked'
                                    OR (mc.state='released'
                                        AND COALESCE(m.control_generation,0)
                                            <= COALESCE(mc.released_generation, mc.created_generation)))))
            AND NOT EXISTS (SELECT 1 FROM memory_evidence_groups g2
                             WHERE g2.memory_id=g.memory_id AND g2.revision=g.revision
                               AND EXISTS (SELECT 1 FROM memory_evidence_members mb3
                                            WHERE mb3.memory_id=g2.memory_id AND mb3.revision=g2.revision
                                              AND mb3.group_key=g2.group_key)
                               AND NOT EXISTS (SELECT 1 FROM memory_evidence_members mb4
                                                 JOIN events ev2 ON ev2.id=mb4.event_id
                                                 JOIN memory_controls mc2
                                                   ON ev2.extract_error = 'forget_control:' || mc2.id
                                                WHERE mb4.memory_id=g2.memory_id AND mb4.revision=g2.revision
                                                  AND mb4.group_key=g2.group_key
                                                  AND (mc2.state='blocked'
                                                       OR (mc2.state='released'
                                                           AND COALESCE(m.control_generation,0)
                                                               <= COALESCE(mc2.released_generation, mc2.created_generation)))))`,
        JSON.stringify(memories.map((m) => m.id)),
      );
      for (const r of rows) taintedOnlyVersions.add(`${r.memory_id}@${r.revision}`);
    }

    // 先选版（不取正文），再批量取本块候选正文（有界于块大小）。
    type Selected = {
      mem: MemoryRow;
      state: StateRow | null;
      judged: { match: FactMatch; reason: string };
      recognition: RecognitionState;
    };
    const selected: Selected[] = [];
    for (const mem of memories) {
      if (suppression.suppressed({
        scope: mem.scope, scope_id: mem.scope_id, subject_key: mem.subject_key,
        text: mem.text, control_generation: mem.control_generation,
      })) continue;
      const versions = statesByMemory.get(mem.id) ?? [];
      if (versions.length === 0) {
        if (hasAnyState.has(mem.id)) continue; // knowledge 时点尚未记录
        const validityKnown = mem.valid_from_ms !== null || mem.valid_to_ms !== null;
        if (q.excludeUnknownValidity === true && !validityKnown) continue;
        selected.push({
          mem,
          state: null,
          judged: { match: validityKnown ? 'definite' : 'unknown', reason: 'legacy_row_interval' },
          recognition: 'recognized',
        });
        continue;
      }
      let best: Selected | null = null;
      for (const s of versions) {
        const version = {
          memoryId: mem.id,
          revision: s.revision,
          factFromMs: s.fact_from_ms,
          factFromCertainty: s.fact_from_certainty as TimeCertainty,
          factToMs: s.fact_to_ms,
          factToCertainty: s.fact_to_certainty as TimeCertainty,
          timeSource: s.time_source,
          timePrecision: null,
          factStatus: s.fact_status as FactStatus,
          recordedMs: s.recorded_ms,
          recognizedUntilMs: s.recognized_until_ms,
          changeKind: s.change_kind as ChangeKind,
          evidenceEventId: null,
          note: s.note,
          createdMs: s.recorded_ms,
          updatedMs: s.recorded_ms,
        };
        const recognition = recognitionAt(version, recordedCutoff);
        // Hotfix2 契约 A（历史事实资格）：review 记忆逐版本判定，不以当前
        // revision 为必要条件。合法历史版本 = 曾被认可（asserted/historical/
        // superseded，或证据撤销时编码的 from 状态）+ 该版证据在知识时点
        // 有效 + 抑制纵深已在上方过滤。pending_confirmation（撤销后）只在
        // 知识时点仍被认可（撤销前）时放行；tentative 从未认可不放行；
        // erroneous/retracted 只在当时被认可时按当时认识参与。
        if (mem.status === 'review') {
          if (!explicitKnowledge) continue;
          const onceRecognized = s.fact_status === 'asserted' || s.fact_status === 'historical'
            || s.fact_status === 'superseded'
            || /evidence_revoked:\d+:from:(asserted|historical|superseded)/.test(s.note ?? '');
          if (!onceRecognized) continue;
          if (s.fact_status === 'pending_confirmation' && recognition !== 'recognized') continue;
          if ((s.fact_status === 'erroneous' || s.fact_status === 'retracted')
            && recognition !== 'recognized') continue;
          if (!eligibleReviewEvidence.has(`${mem.id}@${s.revision}`)) continue;
        }
        if (taintedOnlyVersions.has(`${mem.id}@${s.revision}`)) continue;
        const effective =
          (version.factStatus === 'erroneous' || version.factStatus === 'retracted') && recognition === 'recognized'
            ? { ...version, factStatus: 'asserted' as FactStatus }
            : version;
        const judged = factMatchAt(effective, q.asOfMs);
        if (!passes(minMatch, judged.match)) continue;
        if (q.excludeUnknownValidity === true && judged.match === 'unknown') continue;
        const cand: Selected = { mem, state: s, judged, recognition };
        if (best === null) { best = cand; continue; }
        const bestState = best.state as StateRow;
        const rankDiff = statusRank(effective.factStatus) - statusRank(
          (bestState.fact_status === 'erroneous' || bestState.fact_status === 'retracted')
            && best.recognition === 'recognized' ? 'asserted' : bestState.fact_status,
        );
        if (rankDiff > 0 || (rankDiff === 0 && s.revision > bestState.revision)) best = cand;
      }
      if (best !== null) selected.push(best);
    }

    // 批量取正文：版本候选取选定 revision；legacy 取 cutoff 前最大 revision。
    const textByPair = new Map<string, string>();
    const legacyRevision = new Map<string, number>();
    // 只取可能进入窗口的候选正文（offset 跳过段不取正文；+64 缓冲容忍正文缺失）。
    const textWindowStart = Math.max(0, offset - skipped);
    const textWindow = selected.slice(textWindowStart, textWindowStart + limit + 64);
    const versionPairs = textWindow
      .filter((x) => x.state !== null)
      .map((x) => [x.mem.id, (x.state as StateRow).revision]);
    if (versionPairs.length > 0) {
      diag.queries += 1;
      const rows = db.all<{ memory_id: string; revision: number; text: string }>(
        `SELECT memory_id, revision, text FROM memory_revisions
          WHERE (memory_id,revision) IN (
            SELECT json_extract(value,'$[0]'), CAST(json_extract(value,'$[1]') AS INTEGER) FROM json_each(?))`,
        JSON.stringify(versionPairs),
      );
      diag.materializedTextRows += rows.length;
      for (const r of rows) textByPair.set(`${r.memory_id}@${r.revision}`, r.text);
    }
    const legacySelected = textWindow.filter((x) => x.state === null);
    if (legacySelected.length > 0) {
      diag.queries += 1;
      const rows = db.all<{ memory_id: string; revision: number; text: string }>(
        `SELECT memory_id, revision, text FROM memory_revisions
          WHERE memory_id IN (SELECT value FROM json_each(?)) AND created_ms<=?
          ORDER BY memory_id ASC, revision DESC`,
        JSON.stringify(legacySelected.map((x) => x.mem.id)),
        recordedCutoff,
      );
      diag.materializedTextRows += rows.length;
      for (const r of rows) {
        if (legacyRevision.has(r.memory_id)) continue;
        legacyRevision.set(r.memory_id, r.revision);
        textByPair.set(`${r.memory_id}@${r.revision}`, r.text);
      }
    }

    for (let selIdx = 0; selIdx < selected.length; selIdx += 1) {
      const sel = selected[selIdx] as Selected;
      if (window.length >= limit) break;
      const mem = sel.mem;
      if (selIdx < textWindowStart) {
        // offset 跳过段：不取正文直接计数（正文缺失的异常行在此段不影响窗口内容）。
        skipped += 1;
        continue;
      }
      if (sel.state === null) {
        const revision = legacyRevision.get(mem.id);
        if (revision === undefined) continue;
        const text = textByPair.get(`${mem.id}@${revision}`);
        if (text === undefined) continue;
        if (skipped < offset) { skipped += 1; continue; }
        window.push({
          memoryId: mem.id,
          revision,
          item: {
            memoryId: mem.id, scope: mem.scope, scopeId: mem.scope_id, subjectKey: mem.subject_key,
            kind: mem.kind, currentStatus: mem.status, revisionAtAsOf: revision,
            currentRevision: mem.cur_revision, textAtAsOf: text,
            validFromMs: mem.valid_from_ms, validToMs: mem.valid_to_ms,
            validityKnown: mem.valid_from_ms !== null || mem.valid_to_ms !== null,
            createdAtMs: mem.created_ms, evidenceOccurredMaxMs: null,
            independentEvidence: 0, duplicateEvidence: 0, archivalEvidence: 0,
            factMatch: sel.judged.match, factMatchReason: sel.judged.reason,
            recognition: 'recognized', factStatus: 'legacy',
            factFromCertainty: null, factToCertainty: null, timeSource: 'legacy_row',
            changeKind: null, recordedMs: null, recognizedUntilMs: null,
          },
        });
        continue;
      }
      const s = sel.state;
      const text = textByPair.get(`${mem.id}@${s.revision}`);
      if (text === undefined) continue;
      if (skipped < offset) { skipped += 1; continue; }
      window.push({
        memoryId: mem.id,
        revision: s.revision,
        item: {
          memoryId: mem.id, scope: mem.scope, scopeId: mem.scope_id, subjectKey: mem.subject_key,
          kind: mem.kind, currentStatus: mem.status, revisionAtAsOf: s.revision,
          currentRevision: mem.cur_revision, textAtAsOf: text,
          validFromMs: s.fact_from_ms, validToMs: s.fact_to_ms,
          validityKnown: s.fact_from_ms !== null || s.fact_to_ms !== null,
          createdAtMs: mem.created_ms, evidenceOccurredMaxMs: null,
          independentEvidence: 0, duplicateEvidence: 0, archivalEvidence: 0,
          factMatch: sel.judged.match, factMatchReason: sel.judged.reason,
          recognition: sel.recognition, factStatus: s.fact_status as FactStatus,
          factFromCertainty: s.fact_from_certainty as TimeCertainty,
          factToCertainty: s.fact_to_certainty as TimeCertainty,
          timeSource: 'version_state', changeKind: s.change_kind,
          recordedMs: s.recorded_ms, recognizedUntilMs: s.recognized_until_ms,
        },
      });
    }
    if (memories.length < chunkSize) break;
  }

  const summaries = evidenceSummaries(
    db,
    window.map((w) => ({ memoryId: w.memoryId, revision: w.revision })),
    q.recordedAsOfMs === undefined ? {} : { recordedCutoffMs: q.recordedAsOfMs },
  );
  diag.queries += window.length > 0 ? 2 : 0;
  const out: AsOfMemory[] = [];
  for (const w of window) {
    const summary = summaries.get(`${w.memoryId}@${w.revision}`);
    if (summary !== undefined) {
      w.item.evidenceOccurredMaxMs = summary.evidenceOccurredMaxMs;
      w.item.independentEvidence = summary.independent;
      w.item.duplicateEvidence = summary.duplicateEventIds.length;
      w.item.archivalEvidence = summary.archivalTotal;
    }
    out.push(w.item);
  }

  let conflicts: Conflict[] = [];
  if (q.includeConflicts === true) {
    const ids = new Set(out.map((m) => m.memoryId));
    conflicts = listConflicts(db, { status: 'open', limit: 200 }).filter(
      (c) => ids.has(c.left.memoryId) || ids.has(c.right.memoryId),
    );
  }
  q.onDiagnostics?.(diag);
  return { items: out, conflicts };
}
