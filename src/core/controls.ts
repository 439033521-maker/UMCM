import { createHmac, randomBytes } from 'node:crypto';
import { DbAdapter } from './db';
import { Store } from './store';
import { REVOKED_MARK } from './revoke';
import { normalizeSubjectKey, canonicalConversationScopeId } from './identity';
import { UmcmError } from '../contracts/errors';

/**
 * §4.3 统一遗忘控制过滤（不改冻结 SQL）。
 *
 * 控制记录不能保存被遗忘的正文，因此这里用「规范化原文的带密钥摘要」作为不可逆选择器，
 * 存放在既有 memory_controls.aliases_json 中（前缀 tx:），与 subject_key 别名共存。
 * 摘要密钥保存在既有 meta 表（control_text_key），随机生成，不随交付物外泄。
 */
export const TEXT_SELECTOR_PREFIX = 'tx:';
const KEY_META = 'control_text_key';

export type TextControl = {
  id: string;
  state: 'blocked' | 'released';
  cutoffEventId: number;
  cutoffOccurredMs: number;
  selectors: Set<string>;
};

export function normalizeEventText(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function selectorKey(db: DbAdapter, store: Store): string {
  let key = store.meta(KEY_META);
  if (key === undefined || key.length < 32) {
    key = randomBytes(32).toString('hex');
    store.setMeta(KEY_META, key);
  }
  void db;
  return key;
}

/** 原文 → 不可逆选择器（HMAC-SHA256 截断 32 hex）。相同规范化原文得到相同选择器。 */
export function textSelector(db: DbAdapter, store: Store, text: string): string {
  const digest = createHmac('sha256', selectorKey(db, store)).update(normalizeEventText(text), 'utf8').digest('hex');
  return `${TEXT_SELECTOR_PREFIX}${digest.slice(0, 32)}`;
}

export function isTextSelector(alias: string): boolean {
  return alias.startsWith(TEXT_SELECTOR_PREFIX);
}

export function loadTextControls(db: DbAdapter): TextControl[] {
  const rows = db.all<{
    id: string;
    state: string;
    cutoff_event_id: number;
    cutoff_occurred_ms: number;
    aliases_json: string;
  }>("SELECT id, state, cutoff_event_id, cutoff_occurred_ms, aliases_json FROM memory_controls WHERE state IN ('blocked','released')");
  const out: TextControl[] = [];
  for (const r of rows) {
    let aliases: string[] = [];
    try {
      aliases = JSON.parse(r.aliases_json) as string[];
    } catch {
      aliases = [];
    }
    const selectors = new Set(aliases.filter(isTextSelector));
    if (selectors.size === 0) continue;
    out.push({
      id: r.id,
      state: r.state === 'released' ? 'released' : 'blocked',
      cutoffEventId: r.cutoff_event_id,
      cutoffOccurredMs: r.cutoff_occurred_ms,
      selectors,
    });
  }
  return out;
}

/** 把一组原文的选择器登记到指定控制记录（幂等）。 */
export function registerTextSelectors(db: DbAdapter, store: Store, controlId: string, texts: string[]): number {
  const row = db.get<{ aliases_json: string }>('SELECT aliases_json FROM memory_controls WHERE id=?', controlId);
  if (row === undefined) return 0;
  let aliases: string[] = [];
  try {
    aliases = JSON.parse(row.aliases_json) as string[];
  } catch {
    aliases = [];
  }
  const set = new Set(aliases);
  let added = 0;
  for (const t of texts) {
    if (t.trim().length === 0) continue;
    const sel = textSelector(db, store, t);
    if (!set.has(sel)) {
      set.add(sel);
      added += 1;
    }
  }
  if (added > 0) {
    db.run('UPDATE memory_controls SET aliases_json=? WHERE id=?', JSON.stringify([...set]), controlId);
  }
  return added;
}

export type SuppressibleEvent = {
  id: number;
  text: string | null;
  occurred_ms?: number | null;
  received_ms?: number | null;
  extract_error?: string | null;
};

export type SuppressionReason = {
  controlId: string;
  reason: 'revoked_mark' | 'control_blocked_text' | 'control_cutoff_text' | 'control_cutoff_time_unknown';
};

/**
 * 事件是否被遗忘控制抑制（普通历史查询、近期证据、自动召回与提取支持证据统一使用）。
 * - 已带 forget_control: 撤销标记的事件：抑制。
 * - blocked 控制的原文选择器命中：抑制（任何时间、任何会话、任何宿主、任何版本）。
 * - released 控制：仅抑制 cutoff 之前的事件；cutoff 之后的新事件不再抑制。
 */
export function suppressionReason(
  db: DbAdapter,
  store: Store,
  event: SuppressibleEvent,
  controls?: TextControl[],
): SuppressionReason | null {
  if (event.extract_error !== undefined && event.extract_error !== null && event.extract_error.startsWith(REVOKED_MARK)) {
    return { controlId: event.extract_error.slice(REVOKED_MARK.length), reason: 'revoked_mark' };
  }
  if (event.text === null || event.text.trim().length === 0) return null;
  const list = controls ?? loadTextControls(db);
  if (list.length === 0) return null;
  const sel = textSelector(db, store, event.text);
  for (const c of list) {
    if (!c.selectors.has(sel)) continue;
    if (c.state === 'blocked') return { controlId: c.id, reason: 'control_blocked_text' };
    // §4.3：released 控制只放行 cutoff 之后的**可信发生时间**；发生时间未知时不得用接收时间通过截断线
    if (event.id <= c.cutoffEventId) return { controlId: c.id, reason: 'control_cutoff_text' };
    if (event.occurred_ms === null || event.occurred_ms === undefined) {
      return { controlId: c.id, reason: 'control_cutoff_time_unknown' };
    }
    if (event.occurred_ms <= c.cutoffOccurredMs) return { controlId: c.id, reason: 'control_cutoff_text' };
  }
  return null;
}

export function isSuppressed(db: DbAdapter, store: Store, event: SuppressibleEvent, controls?: TextControl[]): boolean {
  return suppressionReason(db, store, event, controls) !== null;
}

/* ------------------------------------------------------------------ *
 * 实机首轮缺陷修复：批量扫描时控制记录与选择器密钥都是常量，
 * 预先加载一次，避免每行重复查询数据库（语义与 suppressionReason 完全一致）。
 * ------------------------------------------------------------------ */

export type PreparedControls = {
  list: TextControl[];
  /** 惰性计算：只有在确实存在控制记录时才读取/生成选择器密钥（保持原有写入时机）。 */
  selector: (text: string) => string;
};

export function prepareControls(db: DbAdapter, store: Store): PreparedControls {
  const list = loadTextControls(db);
  let key: string | null = null;
  return {
    list,
    selector: (text: string): string => {
      if (key === null) key = selectorKey(db, store);
      const digest = createHmac('sha256', key).update(normalizeEventText(text), 'utf8').digest('hex');
      return `${TEXT_SELECTOR_PREFIX}${digest.slice(0, 32)}`;
    },
  };
}

export function suppressionReasonPrepared(prepared: PreparedControls, event: SuppressibleEvent): SuppressionReason | null {
  if (event.extract_error !== undefined && event.extract_error !== null && event.extract_error.startsWith(REVOKED_MARK)) {
    return { controlId: event.extract_error.slice(REVOKED_MARK.length), reason: 'revoked_mark' };
  }
  if (event.text === null || event.text.trim().length === 0) return null;
  if (prepared.list.length === 0) return null;
  const sel = prepared.selector(event.text);
  for (const c of prepared.list) {
    if (!c.selectors.has(sel)) continue;
    if (c.state === 'blocked') return { controlId: c.id, reason: 'control_blocked_text' };
    // §4.3：released 控制只放行 cutoff 之后的**可信发生时间**；发生时间未知时不得用接收时间通过截断线
    if (event.id <= c.cutoffEventId) return { controlId: c.id, reason: 'control_cutoff_text' };
    if (event.occurred_ms === null || event.occurred_ms === undefined) {
      return { controlId: c.id, reason: 'control_cutoff_time_unknown' };
    }
    if (event.occurred_ms <= c.cutoffOccurredMs) return { controlId: c.id, reason: 'control_cutoff_text' };
  }
  return null;
}

export function isSuppressedPrepared(prepared: PreparedControls, event: SuppressibleEvent): boolean {
  return suppressionReasonPrepared(prepared, event) !== null;
}

/** 批量判断（一次加载控制记录），返回被抑制的事件 ID 集合。 */
export function suppressedIds(db: DbAdapter, store: Store, events: SuppressibleEvent[]): Set<number> {
  const controls = loadTextControls(db);
  const out = new Set<number>();
  if (controls.length === 0) {
    for (const e of events) {
      if (e.extract_error != null && e.extract_error.startsWith(REVOKED_MARK)) out.add(e.id);
    }
    return out;
  }
  for (const e of events) {
    if (isSuppressed(db, store, e, controls)) out.add(e.id);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * F05：控制生命周期（release / 恢复 / 重新建立）
 *
 * 权威契约：
 * - blocked 状态下自动提取：拒绝；
 * - release 前旧证据重传：拒绝；
 * - release 前旧记忆恢复（备份恢复）：不得复活；
 * - release 后新真人证据：按原规范允许；
 * - release 后所有者新手工写入：按原规范允许；
 * - release 后引用受控旧来源：不得绕过控制；
 * - 普通恢复旧备份：不得视为新创建。
 *
 * 记录身份用「控制代次」证明，而不是时间戳：代次是单调持久计数，
 * 恢复旧备份时随行一起回退，因此任何无法证明「在 release 之后建立」的记录都被保守抑制。
 * ------------------------------------------------------------------ */

export const CONTROL_GENERATION_META = 'control_generation';

export function currentControlGeneration(db: DbAdapter, store: Store): number {
  const raw = store.meta(CONTROL_GENERATION_META);
  const n = raw === undefined ? 0 : Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

/** 推进控制代次（每次建立遗忘控制时调用）；返回新代次。 */
export function bumpControlGeneration(db: DbAdapter, store: Store): number {
  const next = currentControlGeneration(db, store) + 1;
  store.setMeta(CONTROL_GENERATION_META, String(next));
  return next;
}

export type ControlLifecycleRow = {
  id: string;
  scope: string;
  scope_id: string;
  subject_key: string;
  aliases_json: string;
  state: string;
  cutoff_event_id: number;
  cutoff_occurred_ms: number;
  created_generation: number;
  released_generation: number | null;
};

/** 统一控制命中判定所需的最小控制视图（作用域 → 目标 → 生命周期版本）。 */
type PreparedControl = {
  id: string;
  scope: string;
  scopeId: string;
  subjectKey: string;
  subjectAliases: string[];
  selectorAliases: Set<string>;
  state: string;
  createdGeneration: number;
  releasedGeneration: number | null;
  expansions: { scope: string; scopeId: string }[];
};

function toPreparedControl(row: ControlLifecycleRow, expansions: { scope: string; scopeId: string }[]): PreparedControl {
  const aliases = parseAliases(row.aliases_json);
  return {
    id: row.id,
    scope: row.scope,
    scopeId: row.scope_id,
    subjectKey: row.subject_key,
    subjectAliases: aliases.filter((a) => !isTextSelector(a)),
    selectorAliases: new Set(aliases.filter(isTextSelector)),
    state: row.state,
    createdGeneration: row.created_generation,
    releasedGeneration: row.released_generation,
    expansions,
  };
}

function controlAppliesToScope(c: PreparedControl, scope: string, scopeId: string): boolean {
  if (c.scope === 'global') return true;
  if (c.scope === scope && c.scopeId === scopeId) return true;
  return c.expansions.some((e) => e.scope === scope && (e.scopeId === scopeId || e.scopeId === '*'));
}

/**
 * 权威判定：先作用域，再目标匹配，最后生命周期版本。
 * 代次永远不能单独构成抑制理由。
 */
function decideSuppression(
  controls: readonly PreparedControl[],
  row: { scope: string; scope_id: string; subject_key: string },
  selector: string,
  generation: number,
): SuppressionReason | null {
  for (const c of controls) {
    if (!controlAppliesToScope(c, row.scope, row.scope_id)) continue;
    const targeted =
      c.subjectKey === row.subject_key ||
      c.subjectAliases.some((a) => {
        try {
          return normalizeSubjectKey(a) === row.subject_key;
        } catch {
          return false;
        }
      }) ||
      c.selectorAliases.has(selector);
    if (!targeted) continue;
    if (c.state === 'blocked') return { controlId: c.id, reason: 'control_blocked_text' };
    const released = c.releasedGeneration ?? c.createdGeneration;
    if (generation <= released) return { controlId: c.id, reason: 'control_cutoff_text' };
  }
  return null;
}

function loadExpansions(db: DbAdapter): Map<string, { scope: string; scopeId: string }[]> {
  const map = new Map<string, { scope: string; scopeId: string }[]>();
  for (const r of db.all<{ control_id: string; scope: string; scope_id: string }>(
    'SELECT control_id,scope,scope_id FROM control_scope_expansions',
  )) {
    const list = map.get(r.control_id) ?? [];
    list.push({ scope: r.scope, scopeId: r.scope_id });
    map.set(r.control_id, list);
  }
  return map;
}

export type MemorySuppressionRow = {
  scope: string;
  scope_id: string;
  subject_key: string;
  text: string;
  control_generation?: number | null;
};

export type MemorySuppressionIndex = {
  reason(row: MemorySuppressionRow): SuppressionReason | null;
  suppressed(row: MemorySuppressionRow): boolean;
};

/**
 * 批量抑制索引（检索 / 自动召回 / 提取基线共用）：
 * 一次性载入全部控制、作用域扩展，并在首次判定时读取一次选择器密钥，
 * 之后逐行纯内存判定，不再产生逐行查询。
 *
 * 与 memorySuppressionReason 的差异只有「控制集合的取法」：
 * memorySuppressionReason 用 SQL 预筛「可能适用」的控制，本索引载入全部控制后
 * 由 decideSuppression 做同一套「作用域 → 目标 → 生命周期版本」判定，结果完全等价。
 * 选择器密钥同样只在确实存在控制记录且需要判定时才读取/生成（写入时机不变）。
 */
export function buildMemorySuppressionIndex(db: DbAdapter, store: Store): MemorySuppressionIndex {
  // R16/H03：先查控制（无控制时 1 次查询），有控制才加载作用域扩展。
  const controlRows = db.all<ControlLifecycleRow>(
    `SELECT c.id, c.scope, c.scope_id, c.subject_key, c.aliases_json, c.state, c.cutoff_event_id,
            c.cutoff_occurred_ms, c.created_generation, c.released_generation
     FROM memory_controls c WHERE c.state IN ('blocked','released')`,
  );
  const expansions = controlRows.length > 0 ? loadExpansions(db) : new Map();
  const controls = controlRows.map((r) => toPreparedControl(r, expansions.get(r.id) ?? []));
  let key: string | null = null;
  const selectorOf = (text: string): string => {
    if (key === null) key = selectorKey(db, store);
    const digest = createHmac('sha256', key).update(normalizeEventText(text), 'utf8').digest('hex');
    return `${TEXT_SELECTOR_PREFIX}${digest.slice(0, 32)}`;
  };
  const reason = (row: MemorySuppressionRow): SuppressionReason | null => {
    if (controls.length === 0) return null;
    const generation = typeof row.control_generation === 'number' ? row.control_generation : 0;
    return decideSuppression(controls, row, selectorOf(row.text), generation);
  };
  return { reason, suppressed: (row) => reason(row) !== null };
}

/**
 * 批量抑制索引：一次性载入全部控制与作用域扩展，逐行用同一套权威判定。
 * 供提取基线等需要一次判断大量记忆的入口使用，避免逐行查询造成性能回退。
 */
export function buildSuppressionIndex(db: DbAdapter, store: Store): MemorySuppressionIndex {
  return buildMemorySuppressionIndex(db, store);
}

/**
 * 记忆行是否被控制生命周期抑制（读取、自动召回、显式查阅、恢复后复查、提取基线统一使用）。
 * SQL 只做「可能适用」的预筛选（全局 + 同作用域 + 作用域扩展），最终资格由 decideSuppression 决定。
 */
export function memorySuppressionReason(
  db: DbAdapter,
  store: Store,
  row: { scope: string; scope_id: string; subject_key: string; text: string; control_generation?: number | null },
): SuppressionReason | null {
  const rows = db.all<ControlLifecycleRow>(
    `SELECT c.id, c.scope, c.scope_id, c.subject_key, c.aliases_json, c.state, c.cutoff_event_id,
            c.cutoff_occurred_ms, c.created_generation, c.released_generation
     FROM memory_controls c
     WHERE c.state IN ('blocked','released')
       AND (c.scope='global' OR (c.scope=? AND c.scope_id=?)
            OR EXISTS (SELECT 1 FROM control_scope_expansions e
                       WHERE e.control_id=c.id AND e.scope=?
                         AND (e.scope_id=? OR e.scope_id='*')))`,
    row.scope,
    row.scope_id,
    row.scope,
    row.scope_id,
  );
  if (rows.length === 0) return null;
  const expansions = loadExpansions(db);
  const controls = rows.map((r) => toPreparedControl(r, expansions.get(r.id) ?? []));
  const generation = typeof row.control_generation === 'number' ? row.control_generation : 0;
  return decideSuppression(controls, row, textSelector(db, store, row.text), generation);
}

function parseAliases(json: string): string[] {
  try {
    const v = JSON.parse(json) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function isSubjectMatch(c: { subject_key: string; aliases_json: string }, subjectKey: string): boolean {
  if (c.subject_key === subjectKey) return true;
  return parseAliases(c.aliases_json).some((a) => {
    if (isTextSelector(a)) return false;
    try {
      return normalizeSubjectKey(a) === subjectKey;
    } catch {
      return false;
    }
  });
}

export type WriteControlMode = 'auto' | 'explicit';

/**
 * F01/F05：写入前的控制检查（自动候选与显式写入共用同一实现，仅生命周期模式不同）。
 * - auto：released 控制要求来源全部晚于截断线，且至少一条真人 direct/correction；
 * - explicit：所有者/真实用户授权的写入本身就是真人来源；released 控制不再要求 evidenceRefs，
 *   但来源证据仍必须晚于截断线，blocked 控制一律拒绝。
 */
export function checkWriteControls(
  db: DbAdapter,
  store: Store,
  cand: { scope: string; scopeId: string; subjectKey: string },
  sources: readonly { eventId: number; role: string }[],
  mode: WriteControlMode,
): { allowed: boolean; reason?: string } {
  for (const s of sources) {
    const ev = db.get<{ id: number; text: string | null; occurred_ms: number | null; received_ms: number | null; extract_error: string | null }>(
      'SELECT id, text, occurred_ms, received_ms, extract_error FROM events WHERE id=?',
      s.eventId,
    );
    if (ev === undefined) continue;
    const sup = suppressionReason(db, store, ev);
    if (sup !== null) return { allowed: false, reason: `${sup.reason}:${sup.controlId}` };
  }
  const controls = matchControlsForScope(db, cand.scope, cand.scopeId, cand.subjectKey);
  if (controls.length === 0) return { allowed: true };
  for (const c of controls) {
    if (c.state === 'blocked') return { allowed: false, reason: `control_blocked:${c.id}` };
    for (const s of sources) {
      if (s.eventId <= c.cutoff_event_id) return { allowed: false, reason: `control_cutoff_event:${c.id}` };
      const ev = db.get<{ occurred_ms: number | null }>('SELECT occurred_ms FROM events WHERE id=?', s.eventId);
      if (ev === undefined || ev.occurred_ms === null) {
        return { allowed: false, reason: `control_cutoff_time_unknown:${c.id}` };
      }
      if (ev.occurred_ms <= c.cutoff_occurred_ms) return { allowed: false, reason: `control_cutoff_time:${c.id}` };
    }
    if (mode === 'auto') {
      const hasHuman = sources.some((s) => s.role === 'direct' || s.role === 'correction');
      if (!hasHuman) return { allowed: false, reason: `control_needs_human_source:${c.id}` };
    }
  }
  return { allowed: true };
}

/** 与 memory.matchControls 相同的匹配，但包含控制作用域扩展（歧义迁移保护）。 */
export function matchControlsForScope(
  db: DbAdapter,
  scope: string,
  scopeId: string,
  subjectKey: string,
): ControlLifecycleRow[] {
  const rows = db.all<ControlLifecycleRow>(
    `SELECT c.id, c.scope, c.scope_id, c.subject_key, c.aliases_json, c.state, c.cutoff_event_id,
            c.cutoff_occurred_ms, c.created_generation, c.released_generation
     FROM memory_controls c
     WHERE c.state IN ('blocked','released')
       AND (c.scope='global' OR (c.scope=? AND c.scope_id=?)
            OR EXISTS (SELECT 1 FROM control_scope_expansions e
                       WHERE e.control_id=c.id AND e.scope=?
                         AND (e.scope_id=? OR e.scope_id='*')))`,
    scope,
    scopeId,
    scope,
    scopeId,
  );
  return rows.filter((c) => isSubjectMatch(c, subjectKey));
}

/**
 * F05：恢复后隔离被生命周期抑制的记忆行。
 * 不删除任何历史资料：仅把无法证明「晚于 release 建立」的记录置为 superseded，
 * 使其既不会复活，也不会继续占用 active 唯一键而阻止 release 之后的合法重建。
 */
export function quarantineSuppressedMemories(db: DbAdapter, store: Store, now: number): string[] {
  const rows = db.all<{ id: string; scope: string; scope_id: string; subject_key: string; text: string; control_generation: number | null }>(
    "SELECT id, scope, scope_id, subject_key, text, control_generation FROM memories WHERE status='active'",
  );
  const quarantined: string[] = [];
  for (const row of rows) {
    if (memorySuppressionReason(db, store, row) === null) continue;
    db.run("UPDATE memories SET status='superseded', updated_ms=? WHERE id=?", now, row.id);
    quarantined.push(row.id);
  }
  return quarantined;
}

/* ------------------------------ H01：控制生命周期审计与完整性 ------------------------------ */

export type ControlLifecycleEvent = {
  id: string;
  controlId: string;
  seq: number;
  kind: 'created' | 'released' | 'imported' | 'merged' | 'quarantined' | 'scope_resolved' | 'repaired' | 'isolated';
  generation: number;
  atMs: number;
  detail: Record<string, unknown>;
};

/** 追加一条控制生命周期事件（幂等：同一 id 重复写入不产生第二行）。 */
export function appendControlLifecycleEvent(
  db: DbAdapter,
  controlId: string,
  kind: ControlLifecycleEvent['kind'],
  generation: number,
  atMs: number,
  detail: Record<string, unknown> = {},
  id?: string,
): void {
  const seqRow = db.get<{ m: number }>('SELECT COALESCE(MAX(seq),0) m FROM control_lifecycle_events WHERE control_id=?', controlId);
  const seq = (seqRow?.m ?? 0) + 1;
  db.run(
    `INSERT INTO control_lifecycle_events(id,control_id,seq,event_kind,generation,at_ms,detail_json)
     VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
    id ?? `${controlId}:${kind}:${generation}:${seq}`,
    controlId,
    seq,
    kind,
    generation,
    atMs,
    JSON.stringify(detail),
  );
}

export function listControlLifecycleEvents(db: DbAdapter, controlId?: string): ControlLifecycleEvent[] {
  const rows = controlId === undefined
    ? db.all<{ id: string; control_id: string; seq: number; event_kind: string; generation: number; at_ms: number; detail_json: string }>(
        'SELECT id,control_id,seq,event_kind,generation,at_ms,detail_json FROM control_lifecycle_events ORDER BY control_id, seq',
      )
    : db.all<{ id: string; control_id: string; seq: number; event_kind: string; generation: number; at_ms: number; detail_json: string }>(
        'SELECT id,control_id,seq,event_kind,generation,at_ms,detail_json FROM control_lifecycle_events WHERE control_id=? ORDER BY seq',
        controlId,
      );
  return rows.map((r) => {
    let detail: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(r.detail_json);
      if (parsed !== null && typeof parsed === 'object') detail = parsed as Record<string, unknown>;
    } catch {
      detail = {};
    }
    return {
      id: r.id,
      controlId: r.control_id,
      seq: r.seq,
      kind: r.event_kind as ControlLifecycleEvent['kind'],
      generation: r.generation,
      atMs: r.at_ms,
      detail,
    };
  });
}

/** 记录控制与原始证据之间的关系（仅在事件真实存在时写入，避免外键失败）。 */
export function linkControlEvidence(
  db: DbAdapter,
  controlId: string,
  eventIds: readonly number[],
  linkKind: 'target_source' | 'text_selector',
  nowMs: number,
): number {
  let linked = 0;
  for (const eventId of eventIds) {
    const exists = db.get<{ id: number }>('SELECT id FROM events WHERE id=?', eventId);
    if (exists === undefined) continue;
    const control = db.get<{ id: string }>('SELECT id FROM memory_controls WHERE id=?', controlId);
    if (control === undefined) continue;
    db.run(
      `INSERT INTO control_evidence_links(control_id,event_id,link_kind,created_ms)
       VALUES(?,?,?,?) ON CONFLICT DO NOTHING`,
      controlId,
      eventId,
      linkKind,
      nowMs,
    );
    linked += 1;
  }
  return linked;
}

/** 控制数据的兼容性与完整性问题（恢复前检查；空数组表示可可靠合并）。 */
export function controlDataProblems(db: DbAdapter): string[] {
  const problems: string[] = [];
  const cols = db.all<{ name: string }>('PRAGMA table_info(memory_controls)').map((c) => c.name);
  for (const required of ['created_generation', 'released_generation', 'state', 'scope', 'scope_id', 'subject_key']) {
    if (!cols.includes(required)) problems.push(`memory_controls 缺少列 ${required}`);
  }
  if (problems.length > 0) return problems;
  const bad = db.all<{ id: string; state: string; created_generation: number; released_generation: number | null }>(
    'SELECT id,state,created_generation,released_generation FROM memory_controls',
  );
  for (const c of bad) {
    if (!Number.isSafeInteger(c.created_generation) || c.created_generation < 0) {
      problems.push(`控制 ${c.id} 的 created_generation 非法`);
    }
    if (c.state === 'released' && c.released_generation !== null) {
      if (!Number.isSafeInteger(c.released_generation) || c.released_generation < c.created_generation) {
        problems.push(`控制 ${c.id} 的 released_generation 早于 created_generation`);
      }
    }
    if (c.state !== 'blocked' && c.state !== 'released') {
      problems.push(`控制 ${c.id} 的状态非法：${c.state}`);
    }
  }
  const orphanExpansions = db.all<{ control_id: string }>(
    'SELECT DISTINCT e.control_id FROM control_scope_expansions e LEFT JOIN memory_controls c ON c.id=e.control_id WHERE c.id IS NULL',
  );
  for (const o of orphanExpansions) problems.push(`作用域扩展指向不存在的控制 ${o.control_id}`);
  return problems;
}

/** 当前已观测到的最大控制代次（用于恢复后重建分配状态，避免代次倒退或重复）。 */
export function maxObservedControlGeneration(db: DbAdapter): number {
  const createdMax = db.get<{ m: number }>('SELECT COALESCE(MAX(created_generation),0) m FROM memory_controls')?.m ?? 0;
  const releasedMax = db.get<{ m: number }>('SELECT COALESCE(MAX(released_generation),0) m FROM memory_controls')?.m ?? 0;
  const controlMax = Math.max(createdMax, releasedMax);
  const memoryMax = db.get<{ m: number }>('SELECT COALESCE(MAX(control_generation),0) m FROM memories')?.m ?? 0;
  const eventMax = db.get<{ m: number }>('SELECT COALESCE(MAX(generation),0) m FROM control_lifecycle_events')?.m ?? 0;
  return Math.max(controlMax, memoryMax, eventMax);
}

/* ------------------------------ F07：歧义控制的所有者确认 ------------------------------ */

export type ControlScopeExpansion = {
  controlId: string;
  scope: string;
  scopeId: string;
  reason: string;
  createdMs: number;
};

export function listControlScopeExpansions(db: DbAdapter, controlId?: string): ControlScopeExpansion[] {
  const rows = controlId === undefined
    ? db.all<{ control_id: string; scope: string; scope_id: string; reason: string; created_ms: number }>(
        'SELECT control_id, scope, scope_id, reason, created_ms FROM control_scope_expansions ORDER BY created_ms, control_id, scope, scope_id',
      )
    : db.all<{ control_id: string; scope: string; scope_id: string; reason: string; created_ms: number }>(
        'SELECT control_id, scope, scope_id, reason, created_ms FROM control_scope_expansions WHERE control_id=? ORDER BY created_ms, scope, scope_id',
        controlId,
      );
  return rows.map((r) => ({ controlId: r.control_id, scope: r.scope, scopeId: r.scope_id, reason: r.reason, createdMs: r.created_ms }));
}

export type ControlScopeResolution = {
  controlId: string;
  scope: 'global' | 'project' | 'conversation';
  scopeId: string;
  removedExpansions: number;
};

/**
 * F07：所有者合法确认歧义控制的确切作用域。
 *
 * 迁移时无法确定旧键含义的控制会被登记为「作用域扩展」并保守保护全部可能作用域；
 * 所有者确认后，控制本身改为精确作用域，扩展行全部删除并留下 migration_issues 记录。
 * 只解除被确认的作用域，其余作用域不再受该控制约束。
 */
export function resolveControlScopeAmbiguity(
  db: DbAdapter,
  store: Store,
  req: { controlId: string; scope: 'global' | 'project' | 'conversation'; scopeId: string },
  nowMs: number = Date.now(),
): ControlScopeResolution {
  const control = db.get<{ id: string }>('SELECT id FROM memory_controls WHERE id=?', req.controlId);
  if (control === undefined) throw new UmcmError('NOT_FOUND', '控制记录不存在');
  let scopeId = req.scopeId;
  if (req.scope === 'global') {
    if (scopeId !== '*') throw new UmcmError('INVALID_INPUT', 'global 作用域的 scopeId 必须是 *');
  } else if (req.scope === 'conversation') {
    const canonical = canonicalConversationScopeId(scopeId);
    if (canonical === null) throw new UmcmError('INVALID_INPUT', 'scopeId 必须是对话身份 ["sourceId","conversationId"]');
    scopeId = canonical;
  } else if (typeof scopeId !== 'string' || scopeId.length === 0 || scopeId === '*') {
    throw new UmcmError('INVALID_INPUT', 'project 作用域的 scopeId 非法');
  }
  const current = db.get<{ scope: string; scope_id: string }>('SELECT scope, scope_id FROM memory_controls WHERE id=?', req.controlId);
  const removed = listControlScopeExpansions(db, req.controlId).length;
  // G15：有效状态未变化的重复解除是幂等操作，不得无意义推进记忆版本或写入新的问题记录。
  const changed = current === undefined || current.scope !== req.scope || current.scope_id !== scopeId || removed > 0;
  if (!changed) {
    return { controlId: req.controlId, scope: req.scope, scopeId, removedExpansions: 0 };
  }
  db.transaction(() => {
    db.run('UPDATE memory_controls SET scope=?, scope_id=? WHERE id=?', req.scope, scopeId, req.controlId);
    db.run('DELETE FROM control_scope_expansions WHERE control_id=?', req.controlId);
    db.run(
      'INSERT INTO migration_issues(id,issue_kind,object_type,object_id,detail_json,created_ms) VALUES(?,?,?,?,?,?)',
      `control-scope-resolved:${req.controlId}:${nowMs}`,
      'control_scope_resolved',
      'memory_control',
      req.controlId,
      JSON.stringify({ scope: req.scope, scopeId, removedExpansions: removed }),
      nowMs,
    );
    // G15：控制范围变化会改变记忆访问资格与候选集合，版本推进必须与状态修改同一事务提交。
    store.bumpMemoryRevision();
  });
  return { controlId: req.controlId, scope: req.scope, scopeId, removedExpansions: removed };
}
