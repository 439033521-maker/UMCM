import type { DbAdapter } from './db';
import { detectSelfRecall } from './recall-ledger';
import { addProvenanceEdge } from './lineage';
import type { RecallMeta } from './structured-meta';

/**
 * S5-M2.1 E01/L01/L02：事件来源分类、提取资格与召回独立性。
 *
 * 权威表：event_source_class。迁移005 之后的每一次摄入都写入分类；
 * 提取、证据计数与冲突治理只读这张表，不再各自判断。
 */

export const ORIGIN_KINDS = [
  'user_message', 'assistant_reply', 'tool_call', 'tool_return', 'host_synthetic',
  'umcm_recall_block', 'umcm_tool_return', 'host_summary', 'derived', 'unknown',
] as const;
export type OriginKind = (typeof ORIGIN_KINDS)[number];

export type EventSourceClass = {
  eventId: number;
  originKind: OriginKind;
  extractEligible: boolean;
  independentOfRecall: boolean;
  certainty: 'verified' | 'unknown';
  classifier: string;
  basis: Record<string, unknown>;
  classifiedMs: number;
};

type Row = {
  event_id: number; origin_kind: string; extract_eligible: number; independent_of_recall: number;
  certainty: string; classifier: string; basis_json: string; classified_ms: number;
};

function toClass(r: Row): EventSourceClass {
  let basis: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(r.basis_json) as unknown;
    if (parsed !== null && typeof parsed === 'object') basis = parsed as Record<string, unknown>;
  } catch {
    basis = {};
  }
  return {
    eventId: r.event_id,
    originKind: r.origin_kind as OriginKind,
    extractEligible: r.extract_eligible === 1,
    independentOfRecall: r.independent_of_recall === 1,
    certainty: r.certainty as EventSourceClass['certainty'],
    classifier: r.classifier,
    basis,
    classifiedMs: r.classified_ms,
  };
}

export function eventClass(db: DbAdapter, eventId: number): EventSourceClass | undefined {
  const row = db.get<Row>('SELECT * FROM event_source_class WHERE event_id=?', eventId);
  return row === undefined ? undefined : toClass(row);
}

/** 提取资格的唯一权威判定（提取调度与补采都走这里）。 */
export function isExtractEligible(db: DbAdapter, eventId: number): boolean {
  const row = db.get<{ extract_eligible: number }>(
    'SELECT extract_eligible FROM event_source_class WHERE event_id=?',
    eventId,
  );
  // 没有分类记录时不得默认合格：宁可拒绝，由调用方补分类。
  return row !== undefined && row.extract_eligible === 1;
}

function baseOrigin(actor: string, phase: string, kind: string): OriginKind {
  if (actor === 'human' && phase === 'visible') return 'user_message';
  if (actor === 'assistant') return 'assistant_reply';
  if (actor === 'tool') return kind === 'tool_call' ? 'tool_call' : 'tool_return';
  if (actor === 'host_synthetic') return 'host_synthetic';
  return 'unknown';
}

/**
 * 摄入时分类一条事件并写入权威表。
 * - 真人可见消息且未被自身召回污染 → 合格；
 * - 命中自身召回指纹或标记 → umcm_recall_block，不合格，且登记 recall_plan → event 的血缘边；
 * - 工具回执、助手回复、宿主合成内容一律不合格（证据资格仍由 evidence.ts 独立判定）。
 */
export function classifyIngestEvent(
  db: DbAdapter,
  input: {
    eventId: number;
    sourceId: string;
    conversationId: string;
    actor: string;
    phase: string;
    kind: string;
    text: string | null;
    autoEligible: number;
    nowMs: number;
    /** L03：宿主原文中的结构化召回元数据（确定性提取，缺省表示宿主未提供）。 */
    meta?: RecallMeta;
  },
): EventSourceClass {
  const origin = baseOrigin(input.actor, input.phase, input.kind);
  const basis: Record<string, unknown> = {
    actor: input.actor,
    phase: input.phase,
    kind: input.kind,
    autoEligible: input.autoEligible,
  };
  let originKind: OriginKind = origin;
  let extractEligible = origin === 'user_message' && input.autoEligible === 1;
  let independent = 1;
  let certainty: EventSourceClass['certainty'] = 'unknown';

  const hasText = input.text !== null && input.text.length > 0;
  if (hasText || input.meta !== undefined) {
    let match: ReturnType<typeof detectSelfRecall> = { matched: false, basis: [], planIds: [] };
    try {
      match = detectSelfRecall(db, input.text ?? '', {
        sourceId: input.sourceId,
        conversationId: input.conversationId,
        meta: input.meta,
      });
    } catch (err) {
      // 账本表尚不存在（库仍为 schema004 且尚未升级）时只做标记识别，不得让摄入失败。
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('no such table')) throw err;
      basis.selfRecallUnavailable = 'recall_ledger_table_missing';
    }
    if (match.matched) {
      originKind = 'umcm_recall_block';
      extractEligible = false;
      independent = 0;
      certainty = 'verified';
      basis.selfRecall = match.basis;
      basis.planIds = match.planIds;
      for (const planId of match.planIds) {
        addProvenanceEdge(db, {
          fromKind: 'recall_plan',
          fromId: planId,
          toKind: 'event',
          toId: String(input.eventId),
          relation: 'recalledInto',
          certainty: 'confirmed',
          planId,
          eventId: input.eventId,
          nowMs: input.nowMs,
          note: '宿主事件包含 UMCM 自身召回内容',
        });
      }
    } else {
      basis.selfRecall = [];
    }
    if (input.meta !== undefined) {
      // 结构化元数据本身进入分类依据，便于审计「宿主是否声明了召回来源」。
      basis.recallMeta = {
        planIds: input.meta.planIds,
        memoryVersions: input.meta.memoryVersions,
        toolCallRef: input.meta.toolCallRef,
        hostMessageRef: input.meta.hostMessageRef,
      };
    }
  }

  db.run(
    `INSERT INTO event_source_class(event_id,origin_kind,extract_eligible,independent_of_recall,certainty,
       classifier,basis_json,classified_ms)
     VALUES(?,?,?,?,?,?,?,?)
     ON CONFLICT(event_id) DO UPDATE SET
       origin_kind=excluded.origin_kind, extract_eligible=excluded.extract_eligible,
       independent_of_recall=excluded.independent_of_recall, certainty=excluded.certainty,
       classifier=excluded.classifier, basis_json=excluded.basis_json, classified_ms=excluded.classified_ms`,
    input.eventId, originKind, extractEligible ? 1 : 0, independent, certainty,
    'ingest_classifier_v1', JSON.stringify(basis), input.nowMs,
  );
  const out = eventClass(db, input.eventId);
  if (out === undefined) throw new Error('event_source_class_write_failed');
  return out;
}

/**
 * E03：证据独立性判定。
 * 只有「已验证与召回无关」或「没有已知重叠」的来源才计入独立证据；
 * 明确派生自召回内容的事件不得作为独立证据。
 *
 * HF8-04：已加载分类行的纯判定为唯一权威。单条接口按 ID 加载后委托；
 * 批量视图 LEFT JOIN event_source_class 后以同一函数判定（缺失行 = 旧缺分类，
 * 按原规则 independent=true / certainty=unknown，不猜已验证）。
 */
export type EvidenceIndependence = { independent: boolean; certainty: 'verified' | 'unknown' };

export function evidenceIndependenceFromRow(
  row: { independent_of_recall: number; certainty: string } | undefined | null,
): EvidenceIndependence {
  if (row === undefined || row === null) return { independent: true, certainty: 'unknown' };
  return { independent: row.independent_of_recall === 1, certainty: row.certainty as 'verified' | 'unknown' };
}

export function evidenceIndependence(db: DbAdapter, eventId: number): EvidenceIndependence {
  const row = db.get<{ independent_of_recall: number; certainty: string }>(
    'SELECT independent_of_recall, certainty FROM event_source_class WHERE event_id=?',
    eventId,
  );
  return evidenceIndependenceFromRow(row);
}

/**
 * HF8-04：按批批量加载独立性（一条 SQL，json_each 参数集合避免长 IN）。
 * 返回 Map 只含存在分类行的事件；缺失事件由调用方以
 * evidenceIndependenceFromRow(undefined) 按旧缺分类规则判定。
 */
export function evidenceIndependenceBatch(
  db: DbAdapter,
  eventIds: Iterable<number>,
): Map<number, EvidenceIndependence> {
  const ids = [...new Set(eventIds)];
  const out = new Map<number, EvidenceIndependence>();
  if (ids.length === 0) return out;
  const rows = db.all<{ event_id: number; independent_of_recall: number; certainty: string }>(
    `SELECT event_id, independent_of_recall, certainty FROM event_source_class
      WHERE event_id IN (SELECT value FROM json_each(?))`,
    JSON.stringify(ids),
  );
  for (const r of rows) out.set(r.event_id, evidenceIndependenceFromRow(r));
  return out;
}

/**
 * S5-M2.1 L03/L05：写入侧的确定性证据资格复核。
 *
 * 规则：direct/correction 来源中必须至少有一条不是「已知派生自召回内容」的事件。
 * - 已知派生（independent_of_recall=0）的内容保留归档与审计能力，也可以在已有真人直接证据时作为补充；
 * - 但不得仅凭召回派生内容创建或修订 active 事实——这不依赖任何提示词，是写入前的确定性校验；
 * - 没有分类记录时按「未证明派生」处理（保守方向是允许写入，但独立性仍标记为 unknown）。
 */
export function hasIndependentDirectEvidence(
  db: DbAdapter,
  sources: { eventId: number; role: string }[],
): { ok: true } | { ok: false; reason: string } {
  const directs = sources.filter((s) => s.role === 'direct' || s.role === 'correction');
  // 没有 direct/correction 来源时本复核不适用：这里只回答「直接证据是否全部派生自召回内容」。
  // 「必须存在真人直接来源」由证据等级校验（explicit/supported 必须有真人 direct）与 F01 复核状态承担：
  // support-only 候选按既有语义落 review（不得生成 active 事实），不是写入拒绝。
  if (directs.length === 0) return { ok: true };
  let derivedOnly = 0;
  try {
    // HF8-04：同一判定按批加载（重复 eventId 仍逐条计数，与 HF7 一致；
    // 保留 independent_of_recall===0 的原始口径，不以 !==1 代替）。
    const rows = db.all<{ event_id: number; independent_of_recall: number }>(
      `SELECT event_id, independent_of_recall FROM event_source_class
        WHERE event_id IN (SELECT value FROM json_each(?))`,
      JSON.stringify([...new Set(directs.map((s) => s.eventId))]),
    );
    const byId = new Map(rows.map((r) => [r.event_id, r.independent_of_recall]));
    for (const s of directs) {
      if (byId.get(s.eventId) === 0) derivedOnly += 1;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // 库仍为 schema004（无分类表）时不得让写入失败：按未证明派生处理。
    if (!msg.includes('no such table')) throw err;
    return { ok: true };
  }
  if (derivedOnly === directs.length) return { ok: false, reason: 'recall_derived_direct_only' };
  return { ok: true };
}
