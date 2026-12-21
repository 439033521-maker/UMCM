/**
 * 实机验收证据写入器（可选）。
 *
 * 只写结构化观测事实（事件分类、提交回执、覆盖范围、连接失败、工具调用结果），
 * 绝不写入用户/助手原文、工具参数正文或凭据。文件权限 0600，JSON Lines 追加。
 * 证据文件用于「真实 DSH Go 宿主」的验收核对，不参与任何业务逻辑。
 */

import { appendFileSync, chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const FORBIDDEN = new Set([
  'text', 'userText', 'content', 'arguments', 'raw', 'rawBase64', 'token', 'authorization',
  'excerpt', 'query', 'body', 'password', 'secret',
]);

export class EvidenceWriter {
  /**
   * @param {object} opts
   * @param {string} opts.dir
   * @param {import('./log.js').AdapterLogger} opts.logger
   * @param {() => number} [opts.now]
   */
  constructor({ dir, logger, now = () => Date.now() }) {
    this.dir = dir;
    this.logger = logger;
    this.now = now;
    this.file = join(dir, 'umcm-adapter-evidence.jsonl');
    this.count = 0;
    this.failed = false;
    try {
      mkdirSync(dir, { recursive: true });
    } catch (err) {
      this.failed = true;
      logger.warn('evidence_dir_failed', { code: err?.code ?? 'unknown' });
    }
  }

  record(type, fields = {}) {
    if (this.failed) return;
    const safe = {};
    for (const [k, v] of Object.entries(fields)) {
      // 记录类型字段 type 由 record() 独占：调用方若传入同名宿主事件类型，改名保存，
      // 避免证据记录类型被覆盖（否则核对器无法按 type 区分记录种类）。
      if (k === 'type') {
        safe.nativeType = v;
        continue;
      }
      if (FORBIDDEN.has(k)) continue;
      if (typeof v === 'string' && v.length > 300) {
        safe[k] = `${v.slice(0, 300)}…`;
        continue;
      }
      safe[k] = v;
    }
    const line = JSON.stringify({ atMs: this.now(), type, ...safe });
    try {
      appendFileSync(this.file, `${line}\n`, { encoding: 'utf8', mode: 0o600 });
      if (this.count === 0) chmodSync(this.file, 0o600);
      this.count += 1;
    } catch (err) {
      if (!this.failed) {
        this.failed = true;
        this.logger.warn('evidence_write_failed', { code: err?.code ?? 'unknown' });
      }
    }
  }
}
