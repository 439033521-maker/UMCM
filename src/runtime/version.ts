/**
 * S5（D8）：产品版本与运行模式常量。
 * 版本号只用于运维展示、备份 manifest 与升级检查，不写进冻结 SQL。
 */
export const PRODUCT = 'UMCM';
export const SPEC_VERSION = '2.0-R2.1';
export const STAGE = 'S5';
export const PRODUCT_VERSION = '2.3.0-s5-m4.4-realbehavior-rework3-hotfix29';

export type RunMode = 'resident' | 'manual';

/** 冻结规格候选轮转阈值（§11.2）：7 天或 20 MiB，可配置。 */
export const DEFAULT_LOG_ROTATE = {
  maxBytes: 20 * 1024 * 1024,
  maxAgeMs: 7 * 24 * 3600 * 1000,
} as const;

export function versionInfo(): { product: string; spec: string; stage: string; version: string; node: string } {
  return { product: PRODUCT, spec: SPEC_VERSION, stage: STAGE, version: PRODUCT_VERSION, node: process.version };
}
