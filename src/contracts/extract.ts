import { invalid } from './errors';
import {
  assertObject,
  optInt,
  optString,
  optStringArray,
  rejectUnknown,
  reqEnum,
  reqString,
} from './validate';
import {
  MEMORY_ACTIONS,
  MEMORY_EVIDENCES,
  MEMORY_KINDS,
  MEMORY_SCOPES,
  MEMORY_SOURCE_ROLES,
  MEMORY_TEXT_MAX,
  parseFactClaim,
  type MemoryCandidate,
} from './memory';
import { parseTaskPatch, parseTaskSegment, TASK_FIELD_KEYS, type TaskCandidate } from './task';

/** §5.3 模型输入（字段固定）。 */
export type ExtractionInput = {
  version: 1;
  nowMs: number;
  sourceId: string;
  conversationId: string;
  projectId?: string;
  events: {
    eventId: number;
    actor: string;
    text: string;
    /** S5-M2 T05/T16：证据发生时间（原始消息时间）。未知时缺省，不得推断。 */
    occurredAtMs?: number;
    /** S5-M2 T05/T16：系统接收时间。与 occurredAtMs 严格分开：12 月导入 10 月记录时两者不同。 */
    receivedAtMs?: number;
    role: 'candidate' | 'support';
    /**
     * S5-M3.1 E02/L01：摄入来源分类随模型输入一并保留（证据来源限制不丢失）。
     * originKind/independentOfRecall 只来自确定性分类；support 与已知派生内容
     * 不得被当作用户直接陈述或独立证据。缺省表示常规真人/助手来源且无已知派生标记。
     */
    sourceClass?: {
      originKind: string;
      independentOfRecall: boolean;
    };
  }[];
  existingMemories: {
    id: string;
    revision: number;
    subjectKey: string;
    text: string;
    /** S5-M2 T16：现行事实的有效区间（半开 [validFromMs, validToMs)）；未知侧缺省。 */
    validFromMs?: number;
    validToMs?: number;
    /** 系统首次记录该记忆的时间（记录时间维度）。 */
    createdAtMs?: number;
    /** RB2-01 既有事实当前版本的语义声明（有则提供，供后台提取同槽判断）。 */
    claim?: import('./memory').FactClaim;
    /** HF02 当前版本声明状态：缺声明/畸形显式表达不确定，不得借用历史版本声明。 */
    claimState?: 'declared' | 'legacy_undeclared' | 'malformed';
  }[];
  existingTasks: { id: string; revision: number; state: string; authority: string; goal: string; progress: unknown; pending: unknown }[];
};

export type ExtractionOutput = { version: 1; memories: MemoryCandidate[]; tasks: TaskCandidate[] };

export const MAX_MEMORY_CANDIDATES = 10;
export const MAX_TASK_CANDIDATES = 3;

const MEMORY_CANDIDATE_FIELDS = [
  'action', 'kind', 'scope', 'scopeId', 'subjectKey', 'text', 'keywords', 'evidence',
  'sources', 'targetId', 'expectedRevision', 'validFromMs', 'validToMs', 'reason', 'claim',
] as const;
const SOURCE_FIELDS = ['eventId', 'quote', 'role'] as const;
const TASK_CANDIDATE_FIELDS = ['action', 'projectId', 'targetId', 'expectedRevision', 'patch', 'sources'] as const;
const TASK_SOURCE_FIELDS = ['eventId', 'quote', 'fieldKey', 'segment'] as const;

function parseSources(v: unknown, where: string): { eventId: number; quote: string; role: (typeof MEMORY_SOURCE_ROLES)[number] }[] {
  if (!Array.isArray(v) || v.length === 0) throw invalid(`${where} 必须是非空数组`);
  if (v.length > 8) throw invalid(`${where} 超过 8 项上限`);
  return v.map((item) => {
    const o = assertObject(item, where);
    rejectUnknown(o, SOURCE_FIELDS, where);
    const eventId = optInt(o, 'eventId');
    if (eventId === undefined || eventId < 1) throw invalid(`${where}.eventId 非法`);
    const quote = reqString(o, 'quote', 2000);
    const role = reqEnum(o, 'role', MEMORY_SOURCE_ROLES);
    return { eventId, quote, role };
  });
}

/**
 * §5.3 模型输出结构校验（程序验证结构、越界来源、伪造 ID、重复 action）。
 * 不评价自然语言事实真假；输出不是事实本身。
 */
export function parseExtractionOutput(raw: unknown, input: ExtractionInput): ExtractionOutput {
  const obj = assertObject(raw, '模型输出');
  rejectUnknown(obj, ['version', 'memories', 'tasks'], '模型输出');
  if (obj.version !== 1) throw invalid('模型输出 version 必须为 1');
  const memoriesRaw = obj.memories;
  const tasksRaw = obj.tasks;
  if (!Array.isArray(memoriesRaw)) throw invalid('memories 必须是数组');
  if (!Array.isArray(tasksRaw)) throw invalid('tasks 必须是数组');
  if (memoriesRaw.length > MAX_MEMORY_CANDIDATES) throw invalid(`memories 超过 ${MAX_MEMORY_CANDIDATES} 条上限`);
  if (tasksRaw.length > MAX_TASK_CANDIDATES) throw invalid(`tasks 超过 ${MAX_TASK_CANDIDATES} 条上限`);

  const eventIds = new Set(input.events.map((e) => e.eventId));
  const memoryIds = new Set(input.existingMemories.map((m) => m.id));
  const taskIds = new Set(input.existingTasks.map((t) => t.id));

  const seenMemoryKeys = new Set<string>();
  const memories: MemoryCandidate[] = memoriesRaw.map((item) => {
    const o = assertObject(item, 'memories 项');
    rejectUnknown(o, MEMORY_CANDIDATE_FIELDS, 'memories 项');
    const action = reqEnum(o, 'action', MEMORY_ACTIONS);
    const subjectKey = reqString(o, 'subjectKey', 256);
    const dedupe = `${action}:${subjectKey}`;
    if (seenMemoryKeys.has(dedupe)) throw invalid(`重复的 memories action/subjectKey：${dedupe}`);
    seenMemoryKeys.add(dedupe);
    const text = reqString(o, 'text', 2000);
    if (text.length > MEMORY_TEXT_MAX) throw invalid(`记忆正文超过 ${MEMORY_TEXT_MAX} 字符上限`);
    const sources = parseSources(o.sources, 'memories.sources');
    for (const s of sources) {
      if (!eventIds.has(s.eventId)) throw invalid(`来源 eventId ${s.eventId} 不在本次输入内`);
    }
    const cand: MemoryCandidate = {
      action,
      kind: reqEnum(o, 'kind', MEMORY_KINDS),
      scope: reqEnum(o, 'scope', MEMORY_SCOPES),
      scopeId: reqString(o, 'scopeId', 512),
      subjectKey,
      text,
      keywords: optStringArray(o, 'keywords', 32, 64) ?? [],
      evidence: reqEnum(o, 'evidence', MEMORY_EVIDENCES),
      sources,
      reason: reqString(o, 'reason', 256),
    };
    if (o.targetId !== undefined && o.targetId !== null) {
      const targetId = reqString(o, 'targetId', 256);
      // 模型不得生成持久 ID：targetId 必须是输入中已提供的现行记忆
      if (!memoryIds.has(targetId)) throw invalid(`targetId ${targetId} 不是本次输入中的现行记忆`);
      cand.targetId = targetId;
    }
    if (o.expectedRevision !== undefined && o.expectedRevision !== null) {
      const r = optInt(o, 'expectedRevision');
      if (r === undefined || r < 1) throw invalid('expectedRevision 非法');
      cand.expectedRevision = r;
    }
    if (o.validFromMs !== undefined && o.validFromMs !== null) {
      const v = optInt(o, 'validFromMs');
      if (v === undefined) throw invalid('validFromMs 非法');
      cand.validFromMs = v;
    }
    if (o.validToMs !== undefined && o.validToMs !== null) {
      const v = optInt(o, 'validToMs');
      if (v === undefined) throw invalid('validToMs 非法');
      cand.validToMs = v;
    }
    const claim = parseFactClaim(o.claim, 'memories.claim');
    if (claim !== undefined) {
      // RB2-01：声明引用的既有事实必须是本次输入提供的现行记忆，防伪造 ID。
      if (claim.relatedMemoryId !== undefined && !memoryIds.has(claim.relatedMemoryId)) {
        throw invalid(`claim.relatedMemoryId ${claim.relatedMemoryId} 不是本次输入中的现行记忆`);
      }
      cand.claim = claim;
    }
    if ((action === 'revise' || action === 'expire') && (cand.targetId === undefined || cand.expectedRevision === undefined)) {
      throw invalid(`${action} 必须提供 targetId 与 expectedRevision`);
    }
    return cand;
  });

  const seenTaskTargets = new Set<string>();
  const tasks: TaskCandidate[] = tasksRaw.map((item) => {
    const o = assertObject(item, 'tasks 项');
    rejectUnknown(o, TASK_CANDIDATE_FIELDS, 'tasks 项');
    const action = reqEnum(o, 'action', ['create', 'update'] as const);
    const sourcesRaw = o.sources;
    if (!Array.isArray(sourcesRaw) || sourcesRaw.length === 0) throw invalid('tasks.sources 必须是非空数组');
    if (sourcesRaw.length > 16) throw invalid('tasks.sources 超过 16 项上限');
    const sources = sourcesRaw.map((s) => {
      const so = assertObject(s, 'tasks.sources');
      rejectUnknown(so, TASK_SOURCE_FIELDS, 'tasks.sources');
      const eventId = optInt(so, 'eventId');
      if (eventId === undefined || eventId < 1) throw invalid('tasks.sources.eventId 非法');
      if (!eventIds.has(eventId)) throw invalid(`来源 eventId ${eventId} 不在本次输入内`);
      const fieldKey = reqEnum(so, 'fieldKey', TASK_FIELD_KEYS);
      return {
        eventId,
        quote: reqString(so, 'quote', 2000),
        fieldKey,
        segment: parseTaskSegment(fieldKey, so.segment),
      };
    });
    const cand: TaskCandidate = { action, patch: parseTaskPatch(o.patch), sources };
    if (o.projectId !== undefined && o.projectId !== null) cand.projectId = reqString(o, 'projectId', 256);
    if (o.targetId !== undefined && o.targetId !== null) {
      const targetId = reqString(o, 'targetId', 256);
      if (!taskIds.has(targetId)) throw invalid(`targetId ${targetId} 不是本次输入中的现行任务`);
      if (seenTaskTargets.has(targetId)) throw invalid(`重复的 tasks targetId：${targetId}`);
      seenTaskTargets.add(targetId);
      cand.targetId = targetId;
    }
    if (o.expectedRevision !== undefined && o.expectedRevision !== null) {
      const r = optInt(o, 'expectedRevision');
      if (r === undefined || r < 1) throw invalid('expectedRevision 非法');
      cand.expectedRevision = r;
    }
    if (action === 'update' && (cand.targetId === undefined || cand.expectedRevision === undefined)) {
      throw invalid('update 必须提供 targetId 与 expectedRevision');
    }
    return cand;
  });

  return { version: 1, memories, tasks };
}

/** 模型输出文本必须是 JSON，禁止 Markdown 包裹或工具调用（§5.3）。 */
export function parseModelJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw invalid('模型输出为空');
  if (trimmed.startsWith('```')) throw invalid('模型输出不得使用 Markdown 包裹');
  try {
    return JSON.parse(trimmed);
  } catch {
    throw invalid('模型输出不是合法 JSON');
  }
}
