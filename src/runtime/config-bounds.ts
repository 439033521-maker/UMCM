import type { ExtractConfig } from '../core/extract';

/**
 * A18：提取配置数值范围。config.json 的 extract 段此前只校验「是有限数值」，
 * 负数或天文数字会静默改变调度/预算行为；越界值一律不生效并如实告警。
 */
export const EXTRACT_CONFIG_BOUNDS: Record<keyof ExtractConfig, readonly [number, number]> = {
  maxEventsPerRun: [1, 64],
  maxInputTokens: [1000, 200000],
  maxOutputTokens: [1, 8192],
  batchMinEvents: [1, 64],
  batchMinTokens: [0, 200000],
  idleMs: [0, 3600000],
  supportPrefixChars: [0, 2000],
  maxAutoRetries: [0, 10],
  maxInvalidOutputRetries: [0, 10],
  maxResubmits: [0, 10],
  budgetWindowMs: [1000, 30 * 24 * 3600 * 1000],
  budgetMaxRequests: [0, 100000],
  budgetMaxInputTokens: [0, 100000000],
  budgetMaxOutputTokens: [0, 100000000],
  requestTimeoutMs: [1000, 600000],
};

export function isExtractConfigValueInRange(key: keyof ExtractConfig, value: number): boolean {
  if (!Number.isFinite(value)) return false;
  const [lo, hi] = EXTRACT_CONFIG_BOUNDS[key];
  return value >= lo && value <= hi;
}
