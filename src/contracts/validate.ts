import { invalid } from './errors';

/** 严格布尔：只接受 true/false；"false"、1 等一律 400（§10.1，权限层与业务层共用同一解析结果）。 */
export function strictBool(v: unknown, name: string, fallback = false): boolean {
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'boolean') throw invalid(`${name} 必须是布尔值（true/false）`);
  return v;
}

export function assertObject(v: unknown, where: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw invalid(`${where} 必须是对象`);
  return v as Record<string, unknown>;
}

export function rejectUnknown(obj: Record<string, unknown>, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw invalid(`${where} 含未知字段 ${k}`);
  }
}

const ID_RE = /^[^\u0000-\u001f]{1,512}$/;

export function reqString(obj: Record<string, unknown>, field: string, max = 512): string {
  const v = obj[field];
  if (typeof v !== 'string' || v.length === 0) throw invalid(`字段 ${field} 必须是非空字符串`);
  if (v.length > max) throw invalid(`字段 ${field} 超过长度上限 ${max}`);
  return v;
}

export function reqId(obj: Record<string, unknown>, field: string, max = 512): string {
  const v = reqString(obj, field, max);
  if (!ID_RE.test(v)) throw invalid(`字段 ${field} 含非法字符`);
  return v;
}

export function optString(obj: Record<string, unknown>, field: string, max = 512): string | undefined {
  const v = obj[field];
  if (v === undefined || v === null) return undefined;
  return reqString(obj, field, max);
}

export function optInt(obj: Record<string, unknown>, field: string): number | undefined {
  const v = obj[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) throw invalid(`字段 ${field} 必须是安全整数`);
  return v;
}

/** 可空时间：显式 null 表示清空；undefined 表示未提供。 */
export function optNullableInt(obj: Record<string, unknown>, field: string): number | null | undefined {
  if (obj[field] === undefined) return undefined;
  if (obj[field] === null) return null;
  return optInt(obj, field);
}

export function reqEnum<T extends string>(obj: Record<string, unknown>, field: string, allowed: readonly T[]): T {
  const v = obj[field];
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) {
    throw invalid(`字段 ${field} 取值非法`);
  }
  return v as T;
}

export function optStringArray(obj: Record<string, unknown>, field: string, maxItems = 32, maxLen = 256): string[] | undefined {
  const v = obj[field];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) throw invalid(`字段 ${field} 必须是字符串数组`);
  if (v.length > maxItems) throw invalid(`字段 ${field} 超过 ${maxItems} 项上限`);
  return v.map((x) => {
    if (typeof x !== 'string' || x.length === 0 || x.length > maxLen) throw invalid(`字段 ${field} 含非法项`);
    return x;
  });
}

export function optCursor(v: unknown, name: string): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length === 0 || v.length > 1024) throw invalid(`${name} 非法`);
  return v;
}
