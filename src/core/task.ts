import { DbAdapter } from './db';
import { Store, newId } from './store';
import { verifyExact } from './tokenize';
import { runOperation, requestHash, type OperationReceipt } from './memory';
import { REVOKED_MARK } from './revoke';
import { checkEvidenceList } from './evidence';
import type { StoredReceipt } from './receipt';
import { canonicalConversationScopeId } from './identity';
import { UmcmError, invalid } from '../contracts/errors';
import type {
  ProjectListQuery,
  ProjectWriteRequest,
  TaskCandidate,
  TaskEvidenceRef,
  TaskFieldKey,
  TaskListQuery,
  TaskPatch,
  TaskProgress,
  TaskPending,
  TaskProjectBindingCondition,
  TaskWriteRequest,
} from '../contracts/task';
import { parseTaskProjectBindingCondition } from '../contracts/task';
import { assertEvidenceEpoch } from './epoch';

export type TaskRow = {
  id: string;
  project_id: string | null;
  last_source_id: string | null;
  last_conversation_id: string | null;
  title: string;
  goal: string;
  authority: string;
  last_confirmed_event_id: number | null;
  state: string;
  progress_json: string;
  pending_json: string;
  revision: number;
  updated_ms: number;
};

export type ProjectRow = { id: string; name: string; aliases_json: string; status: string; updated_ms: number };

export type TaskView = {
  taskId: string;
  projectId: string | null;
  lastSourceId: string | null;
  lastConversationId: string | null;
  title: string;
  goal: string;
  authority: string;
  lastConfirmedEventId: number | null;
  state: string;
  revision: number;
  progress: TaskProgress;
  pending: TaskPending;
  sourceEventIds: number[];
  fieldSources: { fieldKey: string; eventId: number; segment?: string }[];
  updatedAtMs: number;
};

const EMPTY_PROGRESS: TaskProgress = { confirmed: [], uncertain: [], remaining: [] };
const EMPTY_PENDING: TaskPending = { needsObservation: true };

export function taskView(db: DbAdapter, row: TaskRow): TaskView {
  const sources = db.all<{ event_id: number; field_key: string; segment: string }>(
    'SELECT event_id, field_key, segment FROM task_sources WHERE task_id=? ORDER BY field_key, segment, event_id',
    row.id,
  );
  return {
    taskId: row.id,
    projectId: row.project_id,
    lastSourceId: row.last_source_id,
    lastConversationId: row.last_conversation_id,
    title: row.title,
    goal: row.goal,
    authority: row.authority,
    lastConfirmedEventId: row.last_confirmed_event_id,
    state: row.state,
    revision: row.revision,
    progress: JSON.parse(row.progress_json) as TaskProgress,
    pending: JSON.parse(row.pending_json) as TaskPending,
    sourceEventIds: [...new Set(sources.map((s) => s.event_id))],
    fieldSources: sources.map((s) => ({ fieldKey: s.field_key, eventId: s.event_id, segment: s.segment })),
    updatedAtMs: row.updated_ms,
  };
}

export function getTask(db: DbAdapter, id: string): TaskRow | undefined {
  return db.get<TaskRow>('SELECT * FROM tasks WHERE id=?', id);
}

export function listTasks(db: DbAdapter, q: TaskListQuery): { items: TaskView[]; nextCursor?: string } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.projectId !== undefined) {
    where.push('project_id=?');
    params.push(q.projectId);
  }
  if (q.state !== undefined) {
    where.push('state=?');
    params.push(q.state);
  }
  if (q.cursor !== undefined) {
    where.push('id>?');
    params.push(q.cursor);
  }
  const rows = db.all<TaskRow>(
    `SELECT * FROM tasks ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id ASC LIMIT ?`,
    ...params,
    q.limit + 1,
  );
  const page = rows.slice(0, q.limit);
  return {
    items: page.map((r) => taskView(db, r)),
    ...(rows.length > q.limit ? { nextCursor: page[page.length - 1]?.id } : {}),
  };
}

export function listProjects(db: DbAdapter, q: ProjectListQuery): { items: { projectId: string; name: string; aliases: string[]; status: string; updatedAtMs: number; boundConversations: { sourceId: string; conversationId: string }[] }[]; nextCursor?: string } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (q.status !== undefined) {
    where.push('status=?');
    params.push(q.status);
  }
  if (q.cursor !== undefined) {
    where.push('id>?');
    params.push(q.cursor);
  }
  const rows = db.all<ProjectRow>(
    `SELECT * FROM projects ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id ASC LIMIT ?`,
    ...params,
    q.limit + 1,
  );
  const page = rows.slice(0, q.limit);
  return {
    items: page.map((p) => ({
      projectId: p.id,
      name: p.name,
      aliases: JSON.parse(p.aliases_json) as string[],
      status: p.status,
      updatedAtMs: p.updated_ms,
      boundConversations: db
        .all<{ source_id: string; native_id: string }>(
          'SELECT source_id, native_id FROM conversations WHERE project_id=? ORDER BY source_id, native_id',
          p.id,
        )
        .map((c) => ({ sourceId: c.source_id, conversationId: c.native_id })),
    })),
    ...(rows.length > q.limit ? { nextCursor: page[page.length - 1]?.id } : {}),
  };
}

/* -------------------- HF21-03 名称绑定事务断言 -------------------- */

/**
 * 与 Adapter authz.js exactSlotEquals 完全同一规范化：首尾空白修剪、
 * 空白折叠、ASCII/Unicode 小写折叠；真人槽允许本人所有格前缀
 * （我的/用户的/我/用户）。不删标点、不做模糊/片段匹配。Adapter
 * listSlotProofs 与此处必须同口径，任一侧改动须同步另一侧并以
 * 同一矩阵回归（大小写、标点、所有格、ID 像名称）。
 */
const normBindingExact = (v: string): string => v.trim().replace(/\s+/g, ' ').toLowerCase();
function bindingSlotEquals(slot: string, descriptor: string): boolean {
  const d = normBindingExact(descriptor);
  if (d.length === 0) return false;
  if (normBindingExact(slot) === d) return true;
  const stripped = slot.replace(/^(?:我的|用户的|我|用户)/, '');
  return stripped !== slot && normBindingExact(stripped) === d;
}

/** 候选枚举有界：与 Adapter fetchCompleteList 上限（100 页×100）同界，超限 unavailable 不当唯一。 */
const BINDING_SCAN_LIMIT = 10_000;

function bindingMismatch(what: string): UmcmError {
  return new UmcmError(
    'UNAUTHORIZED',
    `target_binding_mismatch：名称绑定证明与请求不一致（${what}），未执行受保护写入（committed=false，零写入）。`,
    'target_binding_mismatch',
  );
}
function bindingConflict(what: string): UmcmError {
  return new UmcmError(
    'OPERATION_CONFLICT',
    `target_binding_conflict：${what}，名称唯一性前提在写事务内已不成立，未执行受保护写入（committed=false，零写入）；请重读列表后由用户重新明确授权完整名称或精确 ID。`,
    'target_binding_conflict',
  );
}
function bindingUnavailable(what: string): UmcmError {
  return new UmcmError(
    'OPERATION_CONFLICT',
    `target_binding_unavailable：${what}，无法在写事务内完整核验名称候选集合，未执行受保护写入（committed=false，零写入）。`,
    'target_binding_unavailable',
  );
}
function bindingUpgradeRequired(): UmcmError {
  return new UmcmError(
    'CAPABILITY_UNSUPPORTED',
    'upgrade_required：旧 Adapter 受保护任务/项目写入缺少名称绑定证明（bindingCondition），'
    + '新 Core 无法判断目标 ID 是真人精确提供还是旧名称派生，不按 userAuthorized=true 放行'
    + '（committed=false，零写入）；请升级 Adapter 与 Core 至一致版本后重试，或由所有者 CLI 执行。',
    'upgrade_required',
  );
}

/** proof 结构与请求/caller/epoch 的一致性（候选集合复核之前）。 */
function assertBindingContext(
  store: Store,
  bc: TaskProjectBindingCondition,
  req: { sourceId: string },
): void {
  if (bc.callerSourceId !== req.sourceId) throw bindingMismatch('callerSourceId 与请求 sourceId 不一致');
  if (bc.restoreEpoch !== undefined && bc.restoreEpoch !== store.restoreEpoch()) {
    throw new UmcmError(
      'EPOCH_MISMATCH',
      'target_binding_mismatch：bindingCondition.restoreEpoch 与当前恢复代次不一致，未执行受保护写入（committed=false，零写入）。',
      'target_binding_mismatch',
    );
  }
}

/**
 * 任务 title 候选集合（全可见任务含 done/cancelled，与 Adapter
 * fetchCompleteList('/v1/tasks') 无过滤同集）：标题精确相等 ∪
 * ID 逐字等于 slot（ID 像名称时另一任务同名/同 ID 槽均构成
 * 歧义），同 ID 去重。必须唯一且等于 targetId。
 */
function assertTaskTitleBinding(db: DbAdapter, bc: TaskProjectBindingCondition): void {
  const rows = db.all<{ id: string; title: string }>(
    'SELECT id,title FROM tasks ORDER BY id ASC LIMIT ?',
    BINDING_SCAN_LIMIT + 1,
  );
  if (rows.length > BINDING_SCAN_LIMIT) throw bindingUnavailable('任务可见列表超过有界枚举上限');
  const candidates = new Set<string>();
  for (const row of rows) {
    if (row.id === bc.slot || bindingSlotEquals(bc.slot, row.title)) candidates.add(row.id);
  }
  if (candidates.size !== 1 || !candidates.has(bc.targetId)) {
    throw bindingConflict(candidates.size === 0
      ? '原标题候选已消失或改名'
      : candidates.size > 1
        ? '同标题任务已不止一个'
        : '唯一标题候选已不是原目标');
  }
}

/**
 * 项目 name/alias 候选集合（全可见项目含 archived，与 Adapter
 * fetchCompleteList('/v1/projects') 无过滤同集）：name 或任一
 * alias 精确相等 ∪ ID 逐字等于 slot，同 ID 去重（name 与 alias
 * 同时命中、重复 alias 只计一个候选）。aliases_json 损坏一律
 * unavailable，不跳过该行当唯一。
 */
function assertProjectNameBinding(db: DbAdapter, bc: TaskProjectBindingCondition): void {
  const rows = db.all<{ id: string; name: string; aliases_json: string }>(
    'SELECT id,name,aliases_json FROM projects ORDER BY id ASC LIMIT ?',
    BINDING_SCAN_LIMIT + 1,
  );
  if (rows.length > BINDING_SCAN_LIMIT) throw bindingUnavailable('项目可见列表超过有界枚举上限');
  const candidates = new Set<string>();
  for (const row of rows) {
    let aliases: unknown;
    try {
      aliases = JSON.parse(row.aliases_json);
    } catch {
      throw bindingUnavailable('项目 aliases 数据损坏');
    }
    if (!Array.isArray(aliases) || aliases.some((a) => typeof a !== 'string')) {
      throw bindingUnavailable('项目 aliases 数据损坏');
    }
    if (row.id === bc.slot
      || bindingSlotEquals(bc.slot, row.name)
      || (aliases as string[]).some((a) => bindingSlotEquals(bc.slot, a))) {
      candidates.add(row.id);
    }
  }
  if (candidates.size !== 1 || !candidates.has(bc.targetId)) {
    throw bindingConflict(candidates.size === 0
      ? '原项目名称/别名候选已消失或改名'
      : candidates.size > 1
        ? '同名称/别名项目已不止一个'
        : '唯一名称/别名候选已不是原目标');
  }
}

/* ------------------------------ 项目写入 ------------------------------ */

export type ProjectWriteContext = { owner: boolean; nowMs?: number };

export function applyProjectWrite(
  db: DbAdapter,
  store: Store,
  req: ProjectWriteRequest,
  ctx: ProjectWriteContext,
): { receipt: OperationReceipt; replayed: boolean } {
  const now = ctx.nowMs ?? Date.now();
  if (!ctx.owner) {
    // 适配器（adapter token）只允许一种写操作：把「自身来源的当前会话」绑定到已存在的 active 项目，
    // 且必须声明已取得真实用户授权。创建/更新/归档一律仍需所有者 CLI。
    if (req.action !== 'bind') {
      throw new UmcmError('UNAUTHORIZED', '项目创建/更新/归档需要所有者 CLI 授权');
    }
    if (req.userAuthorized !== true) {
      throw new UmcmError('UNAUTHORIZED', '会话绑定需要真实用户授权或所有者 CLI');
    }
    if (req.name !== undefined || req.aliases !== undefined) {
      throw new UmcmError('UNAUTHORIZED', '绑定操作不接受项目名称或别名');
    }
    const conv = req.conversation as { sourceId: string; conversationId: string } | undefined;
    if (conv === undefined || conv.sourceId !== req.sourceId) {
      throw new UmcmError('UNAUTHORIZED', '适配器只能绑定自身来源的会话');
    }
  }
  // HF21-03：bindingCondition 再经严格解析（不信任类型断言）；
  // proof 纳入新请求 hash，旧无 proof 请求 hash 逐字不变（已提交
  // 回执兼容）。同 operationId 改 proof 按原冲突裁决。
  const bindingCondition = req.bindingCondition === undefined
    ? undefined
    : parseTaskProjectBindingCondition(req.bindingCondition, 'project');
  if (bindingCondition !== undefined && req.action !== 'bind') {
    throw invalid('bindingCondition 仅适用于项目 bind');
  }
  const hash = requestHash({
    a: req.action,
    n: req.name,
    p: req.projectId,
    al: req.aliases,
    c: req.conversation,
    ua: req.userAuthorized ?? null,
    ...(bindingCondition !== undefined ? { bc: bindingCondition } : {}),
  });
  return db.transaction(() =>
    runOperation(
      db,
      req.sourceId,
      req.operationId,
      `project.${req.action}`,
      hash,
      (): OperationReceipt => {
        if (req.action === 'create') {
          const id = newId();
          db.run(
            'INSERT INTO projects(id,name,aliases_json,status,updated_ms) VALUES(?,?,?,?,?)',
            id,
            req.name as string,
            JSON.stringify(req.aliases ?? []),
            'active',
            now,
          );
          store.bumpMemoryRevision();
          return { action: 'create', projectId: id, status: 'active' };
        }
        const project = db.get<ProjectRow>('SELECT * FROM projects WHERE id=?', req.projectId as string);
        if (project === undefined) throw new UmcmError('NOT_FOUND', '项目不存在');
        if (req.action === 'update') {
          db.run(
            'UPDATE projects SET name=?, aliases_json=?, updated_ms=? WHERE id=?',
            req.name ?? project.name,
            req.aliases === undefined ? project.aliases_json : JSON.stringify(req.aliases),
            now,
            project.id,
          );
          store.bumpMemoryRevision();
          return { action: 'update', projectId: project.id, status: project.status };
        }
        if (req.action === 'archive') {
          db.run("UPDATE projects SET status='archived', updated_ms=? WHERE id=?", now, project.id);
          store.bumpMemoryRevision();
          return { action: 'archive', projectId: project.id, status: 'archived' };
        }
        // bind：以目标复合键定位，不使用调用者 sourceId 代替（§10.1）
        if (project.status !== 'active') throw new UmcmError('OPERATION_CONFLICT', '只能绑定 active 项目');
        const conv = req.conversation as { sourceId: string; conversationId: string };
        const exists = db.get<{ project_id: string | null }>(
          'SELECT project_id FROM conversations WHERE source_id=? AND native_id=?',
          conv.sourceId,
          conv.conversationId,
        );
        if (exists === undefined) throw new UmcmError('NOT_FOUND', '目标会话不存在');
        // HF21-03 原子绑定：原事务 + runOperation 新操作闭包内、
        // 任何业务 mutation 前复核名称候选全集。已提交同
        // operationId+同请求在 runOperation 先行重放，不经此门
        // （随后名称变化不把先前成功伪装成失败）。owner 无
        // proof 保留；owner 携 proof 同样复核。非 owner 缺
        // proof（旧 Adapter）fail closed，不信 userAuthorized。
        if (bindingCondition === undefined) {
          if (!ctx.owner) throw bindingUpgradeRequired();
        } else {
          assertBindingContext(store, bindingCondition, req);
          if (bindingCondition.targetId !== project.id) throw bindingMismatch('targetId 与绑定 projectId 不一致');
          if (bindingCondition.conversation === undefined
            || bindingCondition.conversation.sourceId !== conv.sourceId
            || bindingCondition.conversation.conversationId !== conv.conversationId) {
            throw bindingMismatch('conversation 与绑定会话不一致');
          }
          if (bindingCondition.expectedStatus !== project.status) {
            throw bindingConflict('项目状态已变化');
          }
          if (bindingCondition.mode === 'project_name_or_alias') {
            assertProjectNameBinding(db, bindingCondition);
          }
          // exact_id：slot 已由 parser 保证逐字等于 targetId，
          // 真人精确 ID 独立快路径，不依赖名称唯一性。
        }
        db.run(
          'UPDATE conversations SET project_id=? WHERE source_id=? AND native_id=?',
          project.id,
          conv.sourceId,
          conv.conversationId,
        );
        store.bumpMemoryRevision();
        return { action: 'bind', projectId: project.id, status: project.status };
      },
      now,
      (stored: StoredReceipt): OperationReceipt => {
        const current = stored.objectKind === 'project'
          ? db.get<{ status: string }>('SELECT status FROM projects WHERE id=?', stored.objectId)
          : undefined;
        if (current === undefined) return { action: stored.action, projectId: stored.objectId, status: 'deleted' };
        return { action: stored.action, projectId: stored.objectId, status: current.status };
      },
    ),
  );
}

/* ------------------------------ 任务写入 ------------------------------ */

export type TaskWriteContext = { owner: boolean; nowMs?: number };

/**
 * F01：任务证据资格统一委托 evidence.ts（与记忆路径同一权威判定）。
 * D01：受遗忘控制抑制的旧证据、E05：host_synthetic，均不得通过显式任务写入绕过。
 */
function validateTaskEvidence(
  db: DbAdapter,
  store: Store,
  refs: TaskEvidenceRef[],
  allowed: Set<number> | undefined,
  sentText?: Map<number, string>,
): { ok: boolean; reason?: string } {
  if (refs.length === 0) return { ok: true };
  const check = checkEvidenceList(
    db,
    store,
    refs.map((r) => ({ eventId: r.eventId, role: 'support' as const, ...(r.quote !== undefined ? { quote: r.quote } : {}) })),
    {
      purpose: 'task',
      ...(allowed !== undefined ? { allowed } : {}),
      ...(sentText !== undefined ? { sentText } : {}),
      // 任务字段级来源允许缺省逐字引用（仅要求事件本身合格）
      allowMissingQuote: true,
    },
  );
  return check.ok ? { ok: true } : { ok: false, reason: check.reason };
}

function changedGroups(patch: TaskPatch): TaskFieldKey[] {
  const groups: TaskFieldKey[] = [];
  if (patch.title !== undefined) groups.push('title');
  if (patch.goal !== undefined) groups.push('goal');
  if (patch.state !== undefined) groups.push('state');
  if (patch.progress !== undefined) groups.push('progress');
  if (patch.pending !== undefined) groups.push('pending');
  return groups;
}

function mergeProgress(current: TaskProgress, patch: (Partial<TaskProgress> & { clear?: string[] }) | undefined): TaskProgress {
  if (patch === undefined) return current;
  const merged: TaskProgress = {
    confirmed: patch.confirmed ?? current.confirmed,
    uncertain: patch.uncertain ?? current.uncertain,
    remaining: patch.remaining ?? current.remaining,
    ...(patch.observedAtMs !== undefined ? { observedAtMs: patch.observedAtMs } : current.observedAtMs !== undefined ? { observedAtMs: current.observedAtMs } : {}),
    ...(patch.needsReview !== undefined ? { needsReview: patch.needsReview } : current.needsReview !== undefined ? { needsReview: current.needsReview } : {}),
  };
  // S5-M1 M11：显式清空可选段（与「未提供 = 保持」区分）。
  for (const seg of patch.clear ?? []) delete (merged as Record<string, unknown>)[seg];
  return merged;
}

function mergePending(current: TaskPending, patch: (Partial<TaskPending> & { clear?: string[] }) | undefined): TaskPending {
  if (patch === undefined) return current;
  const next: TaskPending = { needsObservation: patch.needsObservation ?? current.needsObservation };
  const nextStep = patch.nextStep ?? current.nextStep;
  if (nextStep !== undefined) next.nextStep = nextStep;
  const blocking = patch.blocking ?? current.blocking;
  if (blocking !== undefined) next.blocking = blocking;
  const unconfirmed = patch.unconfirmedAction ?? current.unconfirmedAction;
  if (unconfirmed !== undefined) next.unconfirmedAction = unconfirmed;
  // S5-M1 M11：显式清空可选段。
  for (const seg of patch.clear ?? []) delete (next as Record<string, unknown>)[seg];
  return next;
}

function appendUncertain(current: TaskProgress, patch: Partial<TaskProgress> | undefined): TaskProgress {
  const add = patch?.uncertain ?? [];
  const merged = [...current.uncertain];
  for (const item of add) if (!merged.includes(item)) merged.push(item);
  return { ...current, uncertain: merged };
}

/** 字段 → 合法分段（与 contracts/task.ts 的 parseTaskSegment 保持一致）。 */
const FIELD_SEGMENTS: Record<TaskFieldKey, readonly string[]> = {
  title: ['whole'],
  goal: ['whole'],
  state: ['whole'],
  progress: ['whole', 'confirmed', 'uncertain', 'remaining', 'observedAtMs', 'needsReview'],
  pending: ['whole', 'nextStep', 'blocking', 'needsObservation', 'unconfirmedAction'],
};

/** 结构化字段的「内容分段」：全部出现即视为整字段替换。 */
const CONTENT_SEGMENTS: Record<string, readonly string[]> = {
  progress: ['confirmed', 'uncertain', 'remaining'],
  pending: ['needsObservation', 'nextStep', 'blocking', 'unconfirmedAction'],
};

export type SegmentRef = { fieldKey: TaskFieldKey; segment: string };

/**
 * F02：patch 实际改动的「字段段」集合。
 * - 标量字段（title/goal/state）：整体替换 → ('field','whole')；
 * - 结构化字段：只包含本次显式给出的分段；未出现的分段保持不变；
 *   显式给出空数组/空值即「显式删除该分段」；
 * - 给出全部内容分段即视为整字段替换（此时连同历史遗留的 'whole' 关系一并替换）。
 */
export function changedSegments(patch: TaskPatch): SegmentRef[] {
  const out: SegmentRef[] = [];
  if (patch.title !== undefined) out.push({ fieldKey: 'title', segment: 'whole' });
  if (patch.goal !== undefined) out.push({ fieldKey: 'goal', segment: 'whole' });
  if (patch.state !== undefined) out.push({ fieldKey: 'state', segment: 'whole' });
  if (patch.progress !== undefined) {
    // S5-M1 M11：clear 展开为被清空的分段本身；clear 自身不是分段。
    const keys = [...Object.keys(patch.progress).filter((k) => k !== 'clear'), ...(patch.progress.clear ?? [])];
    for (const k of keys) out.push({ fieldKey: 'progress', segment: k });
    if (CONTENT_SEGMENTS.progress!.every((c) => keys.includes(c))) {
      out.push({ fieldKey: 'progress', segment: 'whole' });
    }
  }
  if (patch.pending !== undefined) {
    const keys = [...Object.keys(patch.pending).filter((k) => k !== 'clear'), ...(patch.pending.clear ?? [])];
    for (const k of keys) out.push({ fieldKey: 'pending', segment: k });
    if (CONTENT_SEGMENTS.pending!.every((c) => keys.includes(c))) {
      out.push({ fieldKey: 'pending', segment: 'whole' });
    }
  }
  return out;
}

/**
 * F02：任务正文与证据关系使用同一更新粒度。
 * - replaceSegments：这些分段的关系被本次证据替换（未修改分段的关系必须保留）；
 * - appendSegments：这些分段只追加（未授权/自动路径的合并语义）；
 * - refs：本次证据；引用目标必须属于合法字段段。
 */
function applyFieldSources(
  db: DbAdapter,
  taskId: string,
  opts: { replaceSegments: SegmentRef[]; appendSegments: SegmentRef[] },
  refs: TaskEvidenceRef[],
): { replaced: SegmentRef[]; appended: SegmentRef[] } {
  const replacing = new Set(opts.replaceSegments.map((r) => `${r.fieldKey}\u0000${r.segment}`));
  const appending = new Set(opts.appendSegments.map((r) => `${r.fieldKey}\u0000${r.segment}`));
  for (const r of opts.replaceSegments) {
    db.run('DELETE FROM task_sources WHERE task_id=? AND field_key=? AND segment=?', taskId, r.fieldKey, r.segment);
  }
  let appended = 0;
  for (const ref of refs) {
    const segment = ref.segment ?? 'whole';
    if (!FIELD_SEGMENTS[ref.fieldKey].includes(segment)) continue;
    const key = `${ref.fieldKey}\u0000${segment}`;
    if (!replacing.has(key) && !appending.has(key)) continue;
    db.run(
      'INSERT INTO task_sources(task_id,event_id,field_key,segment) VALUES(?,?,?,?) ON CONFLICT DO NOTHING',
      taskId,
      ref.eventId,
      ref.fieldKey,
      segment,
    );
    appended += 1;
  }
  void appended;
  return { replaced: opts.replaceSegments, appended: opts.appendSegments };
}

/**
 * A12：字段组证据覆盖校验——本次 patch 实际改动的每个字段组都必须有本轮来源支持，
 * 未覆盖的字段不得仅凭旧来源伪称有依据。
 */
function missingFieldGroups(patch: TaskPatch, refs: TaskEvidenceRef[]): TaskFieldKey[] {
  const groups = changedGroups(patch);
  const covered = new Set(refs.map((r) => r.fieldKey));
  return groups.filter((g) => !covered.has(g));
}

const REPLACING_FIELD_GROUPS: TaskFieldKey[] = ['title', 'goal', 'state'];

/**
 * F02：正文与证据关系使用同一更新粒度（自动候选与显式写入共用）。
 * - 本次 patch 改动的分段：关系被本轮证据替换；
 * - 未改动的分段：原有关系必须保留（D02）；
 * - 引用了未改动分段的关系：视为「仅修改来源关系」，同样替换并推进 revision；
 * - 改动的结构化分段若最终没有任何来源：标记 needsReview/needsObservation（保守，不伪称有依据）。
 */
function maintainFieldSources(
  db: DbAdapter,
  taskId: string,
  patch: TaskPatch,
  refs: TaskEvidenceRef[],
): void {
  const changed = changedSegments(patch);
  // R08：同一请求同时 update + clear 同一可选段时，clear 最终生效。
  // 显式 clear 是用户/调用方的删除意图，不得再被「无来源 → 保守复核」反向加回。
  const explicitClears = new Set<string>([
    ...(patch.progress?.clear ?? []).map((segment) => `progress:${segment}`),
    ...(patch.pending?.clear ?? []).map((segment) => `pending:${segment}`),
  ]);
  const targets = new Map<string, SegmentRef>();
  for (const c of changed) targets.set(`${c.fieldKey}\u0000${c.segment}`, c);
  for (const ref of refs) {
    const segment = ref.segment ?? 'whole';
    if (!FIELD_SEGMENTS[ref.fieldKey].includes(segment)) continue;
    targets.set(`${ref.fieldKey}\u0000${segment}`, { fieldKey: ref.fieldKey, segment });
  }
  applyFieldSources(db, taskId, { replaceSegments: [...targets.values()], appendSegments: [] }, refs);

  // 保守复核：改动过的结构化分段没有任何来源时不得继续展示为有依据的已确认进度。
  const unsupported = new Set<string>();
  for (const t of targets.values()) {
    if (t.fieldKey !== 'progress' && t.fieldKey !== 'pending') continue;
    const left = db.get<{ n: number }>(
      'SELECT COUNT(*) n FROM task_sources WHERE task_id=? AND field_key=? AND segment=?',
      taskId,
      t.fieldKey,
      t.segment,
    );
    const key = `${t.fieldKey}:${t.segment}`;
    if ((left?.n ?? 0) === 0 && !explicitClears.has(key)) unsupported.add(key);
  }
  if (unsupported.size === 0) return;
  const row = db.get<{ progress_json: string; pending_json: string }>(
    'SELECT progress_json, pending_json FROM tasks WHERE id=?',
    taskId,
  );
  if (row === undefined) return;
  if ([...unsupported].some((u) => u.startsWith('progress:'))) {
    const progress = JSON.parse(row.progress_json) as Record<string, unknown>;
    progress.needsReview = true;
    db.run('UPDATE tasks SET progress_json=? WHERE id=?', JSON.stringify(progress), taskId);
  }
  if ([...unsupported].some((u) => u.startsWith('pending:'))) {
    const pending = JSON.parse(row.pending_json) as Record<string, unknown>;
    pending.needsObservation = true;
    db.run('UPDATE tasks SET pending_json=? WHERE id=?', JSON.stringify(pending), taskId);
  }
}

/**
 * §8.1 任务写入：create/update，事务 CAS；并发更新返回 TASK_CONFLICT。
 * authority 只由 Core 依据真实授权设定；未授权更新不得覆盖已确认内容，也不得重开 done/cancelled。
 */
export function applyTaskWrite(
  db: DbAdapter,
  store: Store,
  req: TaskWriteRequest,
  ctx: TaskWriteContext,
): { receipt: OperationReceipt; replayed: boolean } {
  const now = ctx.nowMs ?? Date.now();
  const authorized = ctx.owner || req.userAuthorized === true;
  // HF21-03：同项目侧——严格再解析、proof 入新 hash、旧无 proof
  // hash 不变。create 不接受 bindingCondition（无既有目标绑定）。
  const bindingCondition = req.bindingCondition === undefined
    ? undefined
    : parseTaskProjectBindingCondition(req.bindingCondition, 'task');
  if (bindingCondition !== undefined && req.action !== 'update') {
    throw invalid('bindingCondition 仅适用于任务 update');
  }
  const hash = requestHash({
    a: req.action,
    t: req.taskId,
    p: req.projectId,
    r: req.expectedRevision,
    patch: req.patch,
    ev: req.evidenceRefs,
    lc: req.lastConversation,
    ua: authorized,
    ...(bindingCondition !== undefined ? { bc: bindingCondition } : {}),
  });

  return db.transaction(() =>
    runOperation(
      db,
      req.sourceId,
      req.operationId,
      `task.${req.action}`,
      hash,
      (): OperationReceipt => {
        // A04：带事件证据的写入必须核对恢复代次
        assertEvidenceEpoch(store, req.restoreEpoch, req.evidenceRefs, { trusted: ctx.owner === true });
        const evCheck = validateTaskEvidence(db, store, req.evidenceRefs, undefined);
        if (!evCheck.ok) throw invalid(`evidenceRefs 校验失败：${evCheck.reason}`);

        if (req.action === 'create') {
          if (req.projectId !== undefined) {
            const project = db.get<{ id: string; status: string }>('SELECT id,status FROM projects WHERE id=?', req.projectId);
            if (project === undefined) throw new UmcmError('NOT_FOUND', '项目不存在');
            if (project.status !== 'active') throw new UmcmError('OPERATION_CONFLICT', '不能向已归档项目新建任务');
          }
          const id = newId();
          const progress = mergeProgress(EMPTY_PROGRESS, req.patch.progress);
          const pending = mergePending(EMPTY_PENDING, req.patch.pending);
          db.run(
            `INSERT INTO tasks(id,project_id,last_source_id,last_conversation_id,title,goal,authority,last_confirmed_event_id,
               state,progress_json,pending_json,revision,updated_ms)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?)`,
            id,
            req.projectId ?? null,
            req.lastConversation?.sourceId ?? null,
            req.lastConversation?.conversationId ?? null,
            req.patch.title as string,
            req.patch.goal as string,
            authorized ? 'user_confirmed' : 'inferred',
            authorized ? (req.evidenceRefs[0]?.eventId ?? null) : null,
            req.patch.state ?? 'active',
            JSON.stringify(progress),
            JSON.stringify(pending),
            now,
          );
          maintainFieldSources(db, id, req.patch, req.evidenceRefs);
          store.bumpMemoryRevision();
          return { action: 'create', taskId: id, revision: 1 };
        }

        const task = getTask(db, req.taskId as string);
        if (task === undefined) throw new UmcmError('NOT_FOUND', '任务不存在');
        if (task.revision !== req.expectedRevision) {
          throw new UmcmError('TASK_CONFLICT', 'expectedRevision 与当前 revision 不一致，请重新读取');
        }
        const confirmed = task.authority === 'user_confirmed';
        let patch = req.patch;
        if (!authorized && confirmed) {
          // 用户确认后自动/未授权更新只能追加 uncertain，不得覆盖已确认目标/状态/进度/待办
          const allowed: TaskPatch = {};
          if (patch.progress !== undefined && patch.progress.uncertain !== undefined) {
            allowed.progress = { uncertain: patch.progress.uncertain };
          }
          if (Object.keys(allowed).length === 0) {
            throw new UmcmError('TASK_CONFLICT', '任务已由用户确认，未授权更新只能追加 uncertain 进度');
          }
          patch = allowed;
        }
        if (
          !authorized &&
          patch.state !== undefined &&
          (task.state === 'done' || task.state === 'cancelled')
        ) {
          throw new UmcmError('TASK_CONFLICT', '未授权更新不得重开 done/cancelled 任务');
        }

        const progress = confirmed && !authorized
          ? appendUncertain(JSON.parse(task.progress_json) as TaskProgress, patch.progress)
          : mergeProgress(JSON.parse(task.progress_json) as TaskProgress, patch.progress);
        const pending = mergePending(JSON.parse(task.pending_json) as TaskPending, patch.pending);
        // HF21-03 原子绑定（原事务 + runOperation 新操作闭包内、
        // UPDATE 前；已提交重放不经此门）。受保护判定以真实
        // 前态/实际变化为准：非 owner 且（userAuthorized 升权，
        // 或实际 title/goal/state 控制变化）须携 bindingCondition
        // 并在事务内复核候选全集+expectedRevision+前态；body
        // 携未变化控制字段的普通 progress/pending 自治不误伤，
        // 真正完成/关键状态也不能改称普通进度绕过。owner 无
        // proof 保留，携 proof 同样复核；proof 本身不替代
        // userAuthorized 授权声明。
        const actualControlChange = (patch.title !== undefined && patch.title !== task.title)
          || (patch.goal !== undefined && patch.goal !== task.goal)
          || (patch.state !== undefined && patch.state !== task.state);
        const protectedWrite = !ctx.owner
          && (req.userAuthorized === true || actualControlChange);
        if (bindingCondition === undefined) {
          if (protectedWrite) throw bindingUpgradeRequired();
        } else {
          assertBindingContext(store, bindingCondition, req);
          if (bindingCondition.targetId !== task.id) throw bindingMismatch('targetId 与更新 taskId 不一致');
          if (bindingCondition.expectedRevision !== req.expectedRevision
            || bindingCondition.expectedRevision !== task.revision) {
            throw bindingConflict('expectedRevision 与当前 revision 不一致');
          }
          if (bindingCondition.expectedStatus !== task.state) {
            throw bindingConflict('任务状态前态已变化');
          }
          if (bindingCondition.conversation !== undefined
            && bindingCondition.conversation.sourceId !== req.sourceId) {
            throw bindingMismatch('conversation.sourceId 与请求 sourceId 不一致');
          }
          if (bindingCondition.conversation !== undefined
            && req.lastConversation !== undefined
            && (bindingCondition.conversation.sourceId !== req.lastConversation.sourceId
              || bindingCondition.conversation.conversationId !== req.lastConversation.conversationId)) {
            throw bindingMismatch('conversation 与 lastConversation 不一致');
          }
          if (protectedWrite && req.userAuthorized !== true && !ctx.owner) {
            throw bindingMismatch('受保护控制变化缺少 userAuthorized 授权声明');
          }
          if (bindingCondition.mode === 'title') {
            assertTaskTitleBinding(db, bindingCondition);
          }
          // exact_id 独立快路径同项目侧。
        }
        const nextRevision = task.revision + 1;
        db.run(
          `UPDATE tasks SET title=?, goal=?, state=?, progress_json=?, pending_json=?, revision=?, updated_ms=?,
             authority=?, last_confirmed_event_id=?, last_source_id=?, last_conversation_id=?
           WHERE id=? AND revision=?`,
          patch.title ?? task.title,
          patch.goal ?? task.goal,
          patch.state ?? task.state,
          JSON.stringify(progress),
          JSON.stringify(pending),
          nextRevision,
          now,
          authorized ? 'user_confirmed' : task.authority,
          authorized ? (req.evidenceRefs[0]?.eventId ?? task.last_confirmed_event_id) : task.last_confirmed_event_id,
          req.lastConversation?.sourceId ?? task.last_source_id,
          req.lastConversation?.conversationId ?? task.last_conversation_id,
          task.id,
          task.revision,
        );
        maintainFieldSources(db, task.id, patch, req.evidenceRefs);
        store.bumpMemoryRevision();
        // F03：落盘回执只保留最小定位字段；业务响应由统一投影函数按当前状态生成。
        return { action: 'update', taskId: task.id, revision: nextRevision };
      },
      now,
      (stored: StoredReceipt): OperationReceipt => {
        // F03/D05：重放只读取最小持久回执，并按当前数据库状态重新投影；
        // 合法存在且仍可访问的任务不得被错误报告为 deleted。
        const current = getTask(db, stored.objectId);
        if (current === undefined) return { action: stored.action, task: null, state: 'deleted' };
        return { action: stored.action, task: taskView(db, current) };
      },
    ),
  );
}

/* ------------------------------ D3 任务候选 ------------------------------ */

export type TaskCandidateOutcome = {
  action: string;
  result: 'created' | 'updated' | 'rejected';
  taskId?: string;
  revision?: number;
  reason?: string;
};

/**
 * §8.1 D3 任务候选提交（在 D3 完成事务内调用）。
 * D3 不得声明 authority；已确认任务只能追加 uncertain；不自动重开 done/cancelled。
 */
export function applyTaskCandidates(
  db: DbAdapter,
  store: Store,
  candidates: TaskCandidate[],
  ctx: { allowedEventIds: Set<number>; sentText?: Map<number, string>; nowMs?: number },
): TaskCandidateOutcome[] {
  const now = ctx.nowMs ?? Date.now();
  const outcomes: TaskCandidateOutcome[] = [];
  let changed = false;

  for (const cand of candidates) {
    const base: TaskCandidateOutcome = { action: cand.action, result: 'rejected' };
    try {
      const groups = changedGroups(cand.patch);
      if (groups.length === 0) throw new Error('empty_patch');
      if (cand.sources.length === 0) throw new Error('no_sources');
      for (const s of cand.sources) {
        if (!groups.includes(s.fieldKey)) throw new Error(`field_key_not_in_patch:${s.fieldKey}`);
      }
      const evCheck = validateTaskEvidence(
        db,
        store,
        cand.sources.map((s) => ({ eventId: s.eventId, quote: s.quote, fieldKey: s.fieldKey, segment: s.segment })),
        ctx.allowedEventIds,
        ctx.sentText,
      );
      if (!evCheck.ok) throw new Error(evCheck.reason ?? 'source_invalid');

      if (cand.action === 'create') {
        if (cand.patch.title === undefined || cand.patch.goal === undefined) throw new Error('create_needs_title_goal');
        const missingCreate = missingFieldGroups(cand.patch, cand.sources);
        if (missingCreate.length > 0) throw new Error(`missing_field_evidence:${missingCreate.join(',')}`);
        if (cand.projectId !== undefined) {
          const project = db.get<{ id: string; status: string }>('SELECT id,status FROM projects WHERE id=?', cand.projectId);
          if (project === undefined || project.status !== 'active') throw new Error('project_not_bound');
          for (const source of cand.sources) {
            const bound = db.get<{ project_id: string | null }>(
              `SELECT c.project_id FROM events e JOIN conversations c
                 ON c.source_id=e.source_id AND c.native_id=e.conversation_id WHERE e.id=?`,
              source.eventId,
            );
            if (bound?.project_id !== cand.projectId) throw new Error('project_not_bound');
          }
        }
        const id = newId();
        db.run(
          `INSERT INTO tasks(id,project_id,title,goal,authority,state,progress_json,pending_json,revision,updated_ms)
           VALUES(?,?,?,?,'inferred',?,?,?,1,?)`,
          id,
          cand.projectId ?? null,
          cand.patch.title,
          cand.patch.goal,
          cand.patch.state ?? 'active',
          JSON.stringify(mergeProgress(EMPTY_PROGRESS, cand.patch.progress)),
          JSON.stringify(mergePending(EMPTY_PENDING, cand.patch.pending)),
          now,
        );
        maintainFieldSources(db, id, cand.patch, cand.sources);
        changed = true;
        outcomes.push({ ...base, result: 'created', taskId: id, revision: 1 });
        continue;
      }

      if (cand.targetId === undefined) throw new Error('target_required');
      const task = getTask(db, cand.targetId);
      if (task === undefined) throw new Error('target_missing');
      if (task.revision !== cand.expectedRevision) throw new Error('revision_conflict');
      if (task.state === 'done' || task.state === 'cancelled') throw new Error('no_auto_reopen');
      if (task.project_id !== null) {
        for (const source of cand.sources) {
          const bound = db.get<{ project_id: string | null }>(
            `SELECT c.project_id FROM events e JOIN conversations c
               ON c.source_id=e.source_id AND c.native_id=e.conversation_id WHERE e.id=?`,
            source.eventId,
          );
          if (bound?.project_id !== task.project_id) throw new Error('project_not_bound');
        }
      }
      const confirmed = task.authority === 'user_confirmed';
      let patch = cand.patch;
      if (confirmed) {
        if (patch.progress === undefined || patch.progress.uncertain === undefined) {
          throw new Error('confirmed_task_only_uncertain');
        }
        patch = { progress: { uncertain: patch.progress.uncertain } };
      }
      if (cand.sources.some((s) => !changedGroups(patch).includes(s.fieldKey))) {
        throw new Error(`field_key_not_in_effective_patch`);
      }
      const missingUpdate = missingFieldGroups(patch, cand.sources);
      if (missingUpdate.length > 0) throw new Error(`missing_field_evidence:${missingUpdate.join(',')}`);
      const progress = confirmed
        ? appendUncertain(JSON.parse(task.progress_json) as TaskProgress, patch.progress)
        : mergeProgress(JSON.parse(task.progress_json) as TaskProgress, patch.progress);
      const pending = mergePending(JSON.parse(task.pending_json) as TaskPending, patch.pending);
      const nextRevision = task.revision + 1;
      db.run(
        `UPDATE tasks SET title=?, goal=?, state=?, progress_json=?, pending_json=?, revision=?, updated_ms=?
         WHERE id=? AND revision=?`,
        patch.title ?? task.title,
        patch.goal ?? task.goal,
        patch.state ?? task.state,
        JSON.stringify(progress),
        JSON.stringify(pending),
        nextRevision,
        now,
        task.id,
        task.revision,
      );
      maintainFieldSources(db, task.id, patch, cand.sources);
      changed = true;
      outcomes.push({ ...base, result: 'updated', taskId: task.id, revision: nextRevision });
    } catch (err) {
      const reason = err instanceof UmcmError ? err.message : err instanceof Error ? err.message : 'invalid';
      outcomes.push({ ...base, result: 'rejected', reason });
    }
  }

  if (changed) store.bumpMemoryRevision();
  return outcomes;
}
