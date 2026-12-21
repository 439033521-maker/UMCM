/**
 * F03：唯一、版本兼容的幂等持久回执契约（U07 的权威实现）。
 *
 * 分离三件事：
 * 1. 本次 API 调用返回给调用者的业务响应（由调用方按当前数据库状态重新投影，不落盘）；
 * 2. 数据库中长期保存的幂等记录（只保留去重与结果定位所需的最小字段）；
 * 3. 重放时重新生成的当前业务响应（与 1 使用同一投影函数）。
 *
 * 持久化记录禁止包含任务目标、进度、待办、记忆正文、历史片段与证据详情。
 * 写入、重复识别、重放、001/002 旧回执迁移、旧备份导入与恢复后的重放全部使用本模块，
 * 不允许迁移层生成一种格式而业务模块按另一种格式读取。
 */

export const RECEIPT_FORMAT_VERSION = 2;

export type ReceiptObjectKind = 'memory' | 'task' | 'project' | 'control';

export type StoredReceipt = {
  v: number;
  /** 业务动作（create/revise/forget/release/update/archive/bind）。 */
  action: string;
  objectKind: ReceiptObjectKind;
  objectId: string;
  /** 提交时的对象版本（仅用于定位与诊断；重放一律重新读取当前值）。 */
  revision?: number;
  /** 提交时的必要状态（仅用于定位与诊断；重放一律重新读取当前值）。 */
  state?: string;
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined;
}

/**
 * 把任意来源的回执（新建业务回执、001 原始回执、002 压缩回执、备份导入回执）
 * 收敛为最小持久回执。无法定位对象身份的记录返回 null，由调用方决定拒绝或跳过。
 */
export function normalizeStoredReceipt(operationAction: string, value: unknown): StoredReceipt | null {
  const src = isRecord(value) ? value : {};
  const action = str(src.action) ?? operationAction.split('.')[1] ?? operationAction;
  const kind = operationAction.split('.')[0];
  const revision = num(src.revision);
  const state = str(src.state) ?? str(src.status);

  if (kind === 'task') {
    // 001：完整任务视图嵌套在 task；002 压缩：顶层 taskId；v2：objectId。
    const nested = isRecord(src.task) ? src.task : null;
    const id = str(src.objectId) ?? str(src.taskId) ?? str(nested?.taskId) ?? str(nested?.id);
    if (id === undefined) return null;
    return {
      v: RECEIPT_FORMAT_VERSION,
      action,
      objectKind: 'task',
      objectId: id,
      ...(revision !== undefined ? { revision } : {}),
      ...(state !== undefined ? { state } : {}),
    };
  }
  if (kind === 'memory') {
    // forget/release 的定位对象是控制记录；create/revise 的定位对象是记忆。
    if (action === 'forget' || action === 'release') {
      const controlId = str(src.controlId) ?? str(src.objectId);
      if (controlId === undefined) return null;
      return { v: RECEIPT_FORMAT_VERSION, action, objectKind: 'control', objectId: controlId, ...(state !== undefined ? { state } : {}) };
    }
    const id = str(src.objectId) ?? str(src.memoryId);
    if (id === undefined) return null;
    return {
      v: RECEIPT_FORMAT_VERSION,
      action,
      objectKind: 'memory',
      objectId: id,
      ...(revision !== undefined ? { revision } : {}),
      ...(state !== undefined ? { state } : {}),
    };
  }
  if (kind === 'project') {
    const id = str(src.objectId) ?? str(src.projectId);
    if (id === undefined) return null;
    return { v: RECEIPT_FORMAT_VERSION, action, objectKind: 'project', objectId: id, ...(state !== undefined ? { state } : {}) };
  }
  return null;
}

export function encodeStoredReceipt(receipt: StoredReceipt): string {
  return JSON.stringify(receipt);
}

/** 解析持久回执；任何历史格式都经由同一入口收敛，不允许业务模块自行回退字段。 */
export function decodeStoredReceipt(operationAction: string, json: string): StoredReceipt | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json) as unknown;
  } catch {
    return null;
  }
  return normalizeStoredReceipt(operationAction, parsed);
}

/** M4.1 批量回执 v3：最小定位（每操作 ID/版本/状态/结果），不存正文与证据。旧 v2 不变。 */
export const BATCH_RECEIPT_FORMAT_VERSION = 3;
export type BatchReceiptItem = {
  opId: string;
  action: string;
  outcome: string;
  objectId?: string;
  revision?: number;
  state?: string;
  /** RB01 统一失败语义（加性字段；旧回执缺失时按 outcome 保守推导，旧代码读新回执忽略）。 */
  code?: string;
  nextStep?: string;
};
export type BatchStoredReceipt = { v: 3; action: 'manage'; items: BatchReceiptItem[] };

export function encodeBatchReceipt(items: BatchReceiptItem[]): string {
  return JSON.stringify({ v: BATCH_RECEIPT_FORMAT_VERSION, action: 'manage', items } satisfies BatchStoredReceipt);
}

export function decodeBatchReceipt(json: string): BatchStoredReceipt | null {
  let parsed: unknown;
  try { parsed = JSON.parse(json) as unknown; } catch { return null; }
  if (!isRecord(parsed) || parsed.v !== BATCH_RECEIPT_FORMAT_VERSION || !Array.isArray(parsed.items)) return null;
  const items: BatchReceiptItem[] = [];
  for (const raw of parsed.items) {
    if (!isRecord(raw)) return null;
    const opId = str(raw.opId); const action = str(raw.action); const outcome = str(raw.outcome);
    if (opId === undefined || action === undefined || outcome === undefined) return null;
    const item: BatchReceiptItem = { opId, action, outcome };
    const objectId = str(raw.objectId); if (objectId !== undefined) item.objectId = objectId;
    const revision = num(raw.revision); if (revision !== undefined) item.revision = revision;
    const state = str(raw.state); if (state !== undefined) item.state = state;
    const code = str(raw.code); if (code !== undefined) item.code = code;
    const nextStep = str(raw.nextStep); if (nextStep !== undefined) item.nextStep = nextStep;
    items.push(item);
  }
  return { v: 3, action: 'manage', items };
}
