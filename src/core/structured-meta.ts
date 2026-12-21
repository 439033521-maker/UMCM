/**
 * S5-M2.1 L03：宿主事件原文中的结构化召回元数据。
 *
 * 只做确定性提取：固定键名、长度与数量上限，不做任何语义推断。
 * 宿主不提供这些字段时返回 undefined，识别退回标记与指纹两条既有信号。
 */
export type RecallMeta = {
  planIds: string[];
  memoryVersions: { memoryId: string; revision: number }[];
  toolCallRef: string | null;
  hostMessageRef: string | null;
};

const MAX_ID_LEN = 512;
const MAX_LIST = 32;

function cleanId(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (t.length === 0 || t.length > MAX_ID_LEN) return null;
  return t;
}

function cleanIdList(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : [v];
  const out: string[] = [];
  for (const item of raw) {
    const id = cleanId(item);
    if (id !== null && !out.includes(id)) out.push(id);
    if (out.length >= MAX_LIST) break;
  }
  return out;
}

function cleanVersions(v: unknown): { memoryId: string; revision: number }[] {
  if (!Array.isArray(v)) return [];
  const out: { memoryId: string; revision: number }[] = [];
  for (const item of v) {
    let memoryId: string | null = null;
    let revision: number | null = null;
    if (typeof item === 'string') {
      const at = item.lastIndexOf('@');
      if (at > 0) {
        memoryId = cleanId(item.slice(0, at));
        const n = Number(item.slice(at + 1));
        if (Number.isInteger(n) && n > 0) revision = n;
      }
    } else if (item !== null && typeof item === 'object') {
      const o = item as Record<string, unknown>;
      memoryId = cleanId(o.memoryId ?? o.memory_id);
      const n = Number(o.revision);
      if (Number.isInteger(n) && n > 0) revision = n;
    }
    if (memoryId !== null && revision !== null) {
      if (!out.some((x) => x.memoryId === memoryId && x.revision === revision)) out.push({ memoryId, revision });
    }
    if (out.length >= MAX_LIST) break;
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * 从 canonical_json 原文中提取召回相关结构化元数据。
 * 非 canonical_json、非 JSON 对象、超出上限或解析失败一律返回 undefined（不得猜测）。
 */
export function extractRecallMeta(raw: Buffer | Uint8Array, rawEncoding: string): RecallMeta | undefined {
  if (rawEncoding !== 'canonical_json') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw as Uint8Array).toString('utf8'));
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  const umcm = isPlainObject(parsed.umcm) ? parsed.umcm : {};
  const planIds = [
    ...cleanIdList(umcm.planId),
    ...cleanIdList(umcm.planIds),
    ...cleanIdList(parsed.umcm_plan_id),
  ];
  const memoryVersions = [
    ...cleanVersions(umcm.memoryVersions),
    ...cleanVersions(umcm.memoryVersion),
    ...cleanVersions(parsed.umcm_memory_versions),
  ];
  const toolCallRef =
    cleanId(umcm.toolCallId) ?? cleanId(parsed.toolCallId) ?? cleanId(parsed.tool_call_id) ?? null;
  const hostMessageRef =
    cleanId(umcm.hostMessageId) ?? cleanId(parsed.hostMessageId) ?? cleanId(parsed.host_message_id) ?? null;
  if (
    planIds.length === 0 &&
    memoryVersions.length === 0 &&
    toolCallRef === null &&
    hostMessageRef === null
  ) {
    return undefined;
  }
  return {
    planIds: [...new Set(planIds)].slice(0, MAX_LIST),
    memoryVersions: memoryVersions.slice(0, MAX_LIST),
    toolCallRef,
    hostMessageRef,
  };
}
