import { appendFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_LOG_ROTATE } from './version';

export type LogFields = Record<string, string | number | boolean | null>;

export type LogRotateOptions = { maxBytes?: number; maxAgeMs?: number; keep?: number };

const REDACT_KEY_RE = /(token|secret|api[_-]?key|authorization|password|credential)/i;
/** 正文类字段名：即使调用方误传也不落盘（长度、哈希等派生字段不受影响）。 */
const REDACT_EXACT_KEYS = new Set([
  'raw',
  'rawbase64',
  'text',
  'body',
  'content',
  'prompt',
  'memorytext',
  'excerpt',
  'payload',
  'query',
]);
const MAX_FIELD_CHARS = 256;
/**
 * A18：detail/reason/message/error 等自由文本字段不得承载任意错误正文（可能夹带用户原文或模型输出）。
 * 只允许短的 ASCII 诊断记号；其余一律替换为 redacted，由 code 字段承载语义。
 */
const FREE_TEXT_KEYS = new Set([
  'detail', 'reason', 'message', 'error', 'err', 'errormessage', 'lasterror', 'lastwriteerror', 'note',
]);
const SAFE_DIAGNOSTIC_RE = /^[A-Za-z0-9_.:/@+\- ]{0,120}$/;

/**
 * §11.2：日志只保存错误码、匿名 ID、时延、批数量、队列状态与版本；
 * 不打印提示词/记忆正文/API Key。这里再加一道防线：命中敏感键名的字段直接丢弃，
 * 超长字符串截断（防止误把正文塞进 detail）。
 */
export function sanitizeFields(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [k, v] of Object.entries(fields)) {
    if (REDACT_KEY_RE.test(k) || REDACT_EXACT_KEYS.has(k.toLowerCase())) continue;
    if (FREE_TEXT_KEYS.has(k.toLowerCase()) && typeof v === 'string' && !SAFE_DIAGNOSTIC_RE.test(v)) {
      out[k] = 'redacted';
      continue;
    }
    if (typeof v === 'string' && v.length > MAX_FIELD_CHARS) {
      out[k] = `${v.slice(0, MAX_FIELD_CHARS)}…(truncated)`;
      continue;
    }
    out[k] = v;
  }
  return out;
}

export class Logger {
  private readonly file: string;
  private readonly maxBytes: number;
  private readonly maxAgeMs: number;
  private readonly keep: number;
  lastErrorCode: string | null = null;
  private createdAtMs: number | null = null;
  /** 轮转失败等非致命问题，供 doctor/ops 如实报告。 */
  lastWriteError: string | null = null;

  constructor(logsDir: string, opts: LogRotateOptions = {}) {
    this.file = join(logsDir, 'umcm.log');
    this.maxBytes = opts.maxBytes ?? DEFAULT_LOG_ROTATE.maxBytes;
    this.maxAgeMs = opts.maxAgeMs ?? DEFAULT_LOG_ROTATE.maxAgeMs;
    this.keep = opts.keep ?? 5;
  }

  get logFile(): string {
    return this.file;
  }

  get rotate(): { maxBytes: number; maxAgeMs: number; keep: number } {
    return { maxBytes: this.maxBytes, maxAgeMs: this.maxAgeMs, keep: this.keep };
  }

  /** A18：轮转按「本文件创建时间」判定；持续追加会刷新 mtime，用 mtime 会让按天轮转永不触发。 */
  private createdMarker(): string {
    return `${this.file}.created`;
  }

  private currentCreatedAtMs(st: { birthtimeMs: number; mtimeMs: number }): number {
    if (this.createdAtMs !== null) return this.createdAtMs;
    try {
      const raw = Number(readFileSync(this.createdMarker(), 'utf8').trim());
      if (Number.isFinite(raw) && raw > 0) {
        this.createdAtMs = raw;
        return raw;
      }
    } catch {
      /* 标记缺失：按 birthtime 兜底，再退回 mtime（仅影响首次） */
    }
    const base = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
    this.createdAtMs = base;
    return base;
  }

  private markCreated(nowMs: number): void {
    this.createdAtMs = nowMs;
    try {
      writeFileSync(this.createdMarker(), String(nowMs), { mode: 0o600 });
    } catch (err) {
      this.lastWriteError = err instanceof Error ? err.message : String(err);
    }
  }

  private rotateIfNeeded(): void {
    try {
      if (!existsSync(this.file)) {
        this.markCreated(Date.now());
        return;
      }
      const st = statSync(this.file);
      if (st.size <= this.maxBytes && Date.now() - this.currentCreatedAtMs(st) <= this.maxAgeMs) return;
      for (let i = this.keep - 1; i >= 1; i -= 1) {
        const from = `${this.file}.${i}`;
        const to = `${this.file}.${i + 1}`;
        if (existsSync(from)) {
          if (i + 1 > this.keep) unlinkSync(from);
          else renameSync(from, to);
        }
      }
      renameSync(this.file, `${this.file}.1`);
      this.markCreated(Date.now());
    } catch (err) {
      this.lastWriteError = err instanceof Error ? err.message : String(err);
    }
  }

  log(level: 'info' | 'warn' | 'error', code: string, fields: LogFields = {}): void {
    if (level === 'error') this.lastErrorCode = code;
    const line = JSON.stringify({ ts: new Date().toISOString(), level, code, ...sanitizeFields(fields) });
    try {
      this.rotateIfNeeded();
      appendFileSync(this.file, `${line}\n`, { mode: 0o600 });
      this.lastWriteError = null;
    } catch (err) {
      /* 日志失败不阻断主流程，但如实记录 */
      this.lastWriteError = err instanceof Error ? err.message : String(err);
    }
  }
}

export type LogTail = { file: string; lines: string[]; rotated: string[]; truncated: boolean };

/** `umcm logs` 用：只读尾部若干行，不解析正文，不写盘。 */
export function readLogTail(logsDir: string, maxLines: number): LogTail {
  const file = join(logsDir, 'umcm.log');
  const rotated: string[] = [];
  for (let i = 1; i <= 5; i += 1) {
    if (existsSync(`${file}.${i}`)) rotated.push(`${file}.${i}`);
  }
  if (!existsSync(file)) return { file, lines: [], rotated, truncated: false };
  const all = readFileSync(file, 'utf8').split('\n').filter((l) => l.length > 0);
  const truncated = all.length > maxLines;
  return { file, lines: truncated ? all.slice(all.length - maxLines) : all, rotated, truncated };
}
