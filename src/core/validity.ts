import type { MemoryRow } from './memory';

export type MemoryUseMode = 'auto_recall' | 'model_query' | 'explicit_original' | 'owner_audit' | 'maintenance';

/**
 * S5-M2 T06：事实时间维度。
 * 事实有效区间采用半开语义 `[valid_from_ms, valid_to_ms)`：
 * - 边界为 NULL 表示该侧未知/开放（不得为了填满字段而猜测时间）；
 * - 判定时点落在区间内才算「当时成立」。
 * 该函数只回答事实时间问题，不涉及系统何时获知该事实（记录时间）。
 */
export function factValidAt(row: Pick<MemoryRow, 'valid_from_ms' | 'valid_to_ms'>, atMs: number): boolean {
  if (row.valid_from_ms !== null && row.valid_from_ms > atMs) return false;
  if (row.valid_to_ms !== null && row.valid_to_ms <= atMs) return false;
  return true;
}

/**
 * S5-M2 T06：记录时间维度。
 * 回答「在某个过去时点，系统当时是否已经获得这条记忆」：
 * 以记忆首次创建时间（created_ms）为界；晚于该时点才创建的记录属于「当时尚未获知」。
 * 记忆后续修订的历史文本由 memory_revisions.created_ms 承担（见 asof.ts）。
 */
export function recordedBy(row: Pick<MemoryRow, 'created_ms'>, atMs: number): boolean {
  return row.created_ms <= atMs;
}

/**
 * U03：记忆数据有效性及使用资格的权威判定。
 * `asOfMs` 仅用于历史时点查询：提供时，事实区间按该时点判定，且要求记录时间不晚于该时点。
 * 缺省行为与冻结基线完全一致。
 */
export function memoryEligible(row: MemoryRow, mode: MemoryUseMode, nowMs: number, asOfMs?: number): boolean {
  if (mode === 'owner_audit' || mode === 'maintenance') return true;
  if (row.status !== 'active') return false;
  if (asOfMs !== undefined && !recordedBy(row, asOfMs)) return false;
  if (mode === 'auto_recall' || mode === 'model_query') {
    if (row.auto_recall !== 1) return false;
    if (!factValidAt(row, asOfMs ?? nowMs)) return false;
  }
  // explicit_original 允许用户查询 active 但未进入自动召回/尚未生效的记录；状态与控制仍由入口另行检查。
  return true;
}
