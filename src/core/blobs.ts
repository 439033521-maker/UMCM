import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { mkdirSync, renameSync, existsSync, statSync, unlinkSync, openSync, fsyncSync, closeSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { DbAdapter } from './db';
import { Store } from './store';
import { LIMITS } from '../contracts/events';
import { UmcmError } from '../contracts/errors';

export type AttachmentRow = {
  event_id: number;
  native_id: string;
  declared_sha256: string | null;
  blob_hash: string | null;
  mime: string | null;
  byte_len: number | null;
  status: 'missing' | 'present' | 'corrupt' | 'pruned';
};

export class BlobStore {
  constructor(
    private readonly db: DbAdapter,
    private readonly store: Store,
    readonly root: string,
  ) {}

  private casPath(hash: string): string {
    return join(this.root, 'sha256', hash.slice(0, 2), hash);
  }

  private tmpDir(): string {
    const d = join(this.root, 'tmp');
    mkdirSync(d, { recursive: true });
    return d;
  }

  ensureDirs(): void {
    mkdirSync(join(this.root, 'sha256'), { recursive: true });
    this.tmpDir();
  }

  attachment(eventId: number, nativeId: string): AttachmentRow | undefined {
    return this.db.get<AttachmentRow>(
      'SELECT * FROM event_attachments WHERE event_id=? AND native_id=?',
      eventId,
      nativeId,
    );
  }

  totalBlobBytes(): number {
    return this.db.get<{ n: number }>('SELECT COALESCE(SUM(byte_len),0) n FROM blobs')?.n ?? 0;
  }

  /**
   * §2.4：流式写入同文件系统临时文件 → 计算 SHA-256 → 与声明比较 → fsync → rename 到 CAS →
   * 目录同步 → 再在 SQLite 事务关联 blobs 与引用。写完文件但事务失败只产生可清理孤立文件。
   */
  async put(
    eventId: number,
    nativeId: string,
    body: Readable,
    opts: { declaredSha256?: string; mime?: string; contentLength?: number } = {},
  ): Promise<{ hash: string; status: 'present'; size: number }> {
    const ref = this.attachment(eventId, nativeId);
    if (ref === undefined) throw new UmcmError('NOT_FOUND', '附件引用不存在');
    if (opts.contentLength !== undefined && opts.contentLength > LIMITS.maxAttachmentBytes) {
      throw new UmcmError('PAYLOAD_TOO_LARGE', `单附件超过 ${LIMITS.maxAttachmentBytes} 字节上限`);
    }
    // A13：已归档事件声明的 SHA-256 是权威，不允许被上传头覆盖（否则可用不同字节冒充原附件）
    if (
      opts.declaredSha256 !== undefined &&
      ref.declared_sha256 !== null &&
      opts.declaredSha256 !== ref.declared_sha256
    ) {
      throw new UmcmError('INVALID_HASH', '上传声明的 SHA-256 与事件已声明的哈希不一致');
    }
    const declared = opts.declaredSha256 ?? ref.declared_sha256 ?? undefined;
    if (declared !== undefined && !/^[0-9a-f]{64}$/.test(declared)) {
      throw new UmcmError('INVALID_HASH', '声明的 SHA-256 非法');
    }

    const tmpPath = join(this.tmpDir(), `${eventId}-${Date.now()}-${Math.random().toString(16).slice(2)}.part`);
    const hash = createHash('sha256');
    let size = 0;
    const out = createWriteStream(tmpPath, { flags: 'wx' });
    try {
      for await (const chunk of body) {
        const buf = chunk as Buffer;
        size += buf.length;
        if (size > LIMITS.maxAttachmentBytes) {
          throw new UmcmError('PAYLOAD_TOO_LARGE', `单附件超过 ${LIMITS.maxAttachmentBytes} 字节上限`);
        }
        hash.update(buf);
        if (!out.write(buf)) {
          await new Promise<void>((resolve) => out.once('drain', () => resolve()));
        }
      }
      await new Promise<void>((resolve, reject) => {
        out.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      out.destroy();
      safeUnlink(tmpPath);
      throw err;
    }

    const digest = hash.digest('hex');
    if (declared !== undefined && declared !== digest) {
      safeUnlink(tmpPath);
      throw new UmcmError('INVALID_HASH', '附件字节与声明 SHA-256 不符');
    }
    // U05：首次归档后的 blob_hash 即权威身份；不同字节不得覆盖同一引用。
    // 相同摘要允许幂等重传或修复缺失/损坏文件。
    if (ref.blob_hash !== null && ref.blob_hash !== digest) {
      safeUnlink(tmpPath);
      throw new UmcmError('OPERATION_CONFLICT', '附件引用已绑定不同内容，禁止覆盖', 'attachment_immutable');
    }
    // A13：内容寻址下同一 blob 只计一次配额——重复上传已在库中的内容不得重复累计
    const alreadyStored =
      this.db.get<{ sha256: string }>('SELECT sha256 FROM blobs WHERE sha256=?', digest) !== undefined;
    if (!alreadyStored && this.totalBlobBytes() + size > LIMITS.maxTotalAttachmentBytes) {
      safeUnlink(tmpPath);
      throw new UmcmError('ATTACHMENT_QUOTA', '附件总配额不足，引用保留为 missing');
    }

    const target = this.casPath(digest);
    mkdirSync(join(this.root, 'sha256', digest.slice(0, 2)), { recursive: true });
    if (existsSync(target)) {
      // 相同 hash 重传幂等：不新增文件
      safeUnlink(tmpPath);
    } else {
      const fd = openSync(tmpPath, 'r');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmpPath, target);
      syncDir(join(this.root, 'sha256', digest.slice(0, 2)));
    }

    try {
      this.db.transaction(() => {
        const current = this.attachment(eventId, nativeId);
        if (current === undefined) throw new UmcmError('NOT_FOUND', '附件引用不存在');
        if (current.blob_hash !== null && current.blob_hash !== digest) {
          throw new UmcmError('OPERATION_CONFLICT', '附件引用已绑定不同内容，禁止覆盖', 'attachment_immutable');
        }
        this.db.run(
          'INSERT INTO blobs(sha256,byte_len,mime,created_ms) VALUES(?,?,?,?) ON CONFLICT(sha256) DO NOTHING',
          digest,
          size,
          opts.mime ?? ref.mime ?? null,
          Date.now(),
        );
        this.db.run(
          `UPDATE event_attachments SET blob_hash=?, status='present', byte_len=?, mime=COALESCE(?,mime)
           WHERE event_id=? AND native_id=?`,
          digest,
          size,
          opts.mime ?? null,
          eventId,
          nativeId,
        );
      });
    } catch (err) {
      // 事务失败：文件可能成为孤立 blob，可由 doctor 报告并清理
      throw err;
    }

    return { hash: digest, status: 'present', size };
  }

  /** 读取已归档附件；每次读取检查文件存在并复核哈希。 */
  read(eventId: number, nativeId: string): { row: AttachmentRow; path: string; size: number } {
    const ref = this.attachment(eventId, nativeId);
    if (ref === undefined) throw new UmcmError('NOT_FOUND', '附件引用不存在');
    if (ref.status === 'missing' || ref.blob_hash === null) {
      throw new UmcmError('ATTACHMENT_MISSING', '附件字节尚未取得');
    }
    const path = this.casPath(ref.blob_hash);
    if (!existsSync(path)) {
      this.db.run("UPDATE event_attachments SET status='missing', blob_hash=NULL WHERE event_id=? AND native_id=?", eventId, nativeId);
      throw new UmcmError('ATTACHMENT_MISSING', '附件文件不存在，引用已回退为 missing');
    }
    // A13：读取（含 HTTP GET 流式返回）前必须复核实际字节——损坏或被替换的文件
    // 绝不能作为完整原始附件返回；声明与实际不一致同样拒绝。
    const inspected = this.inspect(ref, path);
    if (!inspected.ok) {
      this.db.run("UPDATE event_attachments SET status='corrupt' WHERE event_id=? AND native_id=?", eventId, nativeId);
      throw new UmcmError(
        'ARCHIVE_CORRUPT',
        inspected.reason === 'declared_mismatch'
          ? '附件声明哈希与归档内容不一致，已标记损坏'
          : '附件内容与归档哈希不符，已标记损坏',
        inspected.reason,
      );
    }
    return { row: ref, path, size: inspected.size };
  }

  /** 复核归档文件的大小与哈希，并核对事件声明；不匹配返回具体原因。 */
  private inspect(
    ref: AttachmentRow,
    path: string,
  ): { ok: true; size: number; hash: string } | { ok: false; size: number; hash: string | null; reason: string } {
    const size = statSync(path).size;
    if (ref.declared_sha256 !== null && ref.blob_hash !== null && ref.declared_sha256 !== ref.blob_hash) {
      return { ok: false, size, hash: null, reason: 'declared_mismatch' };
    }
    if (ref.byte_len !== null && ref.byte_len !== size) {
      return { ok: false, size, hash: null, reason: 'size_mismatch' };
    }
    const hash = createHash('sha256');
    hash.update(readFileSync(path));
    const digest = hash.digest('hex');
    if (ref.blob_hash !== null && digest !== ref.blob_hash) {
      return { ok: false, size, hash: digest, reason: 'hash_mismatch' };
    }
    return { ok: true, size, hash: digest };
  }

  /** 复核已归档文件大小与哈希；不匹配则标记 corrupt。 */
  verify(eventId: number, nativeId: string): { ok: boolean; hash: string | null } {
    const ref = this.attachment(eventId, nativeId);
    if (ref === undefined) throw new UmcmError('NOT_FOUND', '附件引用不存在');
    if (ref.status === 'missing' || ref.blob_hash === null) {
      throw new UmcmError('ATTACHMENT_MISSING', '附件字节尚未取得');
    }
    const path = this.casPath(ref.blob_hash);
    if (!existsSync(path)) {
      this.db.run("UPDATE event_attachments SET status='missing', blob_hash=NULL WHERE event_id=? AND native_id=?", eventId, nativeId);
      throw new UmcmError('ATTACHMENT_MISSING', '附件文件不存在，引用已回退为 missing');
    }
    const inspected = this.inspect(ref, path);
    if (!inspected.ok) {
      this.db.run("UPDATE event_attachments SET status='corrupt' WHERE event_id=? AND native_id=?", eventId, nativeId);
      return { ok: false, hash: inspected.hash };
    }
    return { ok: true, hash: inspected.hash };
  }

  openReadStream(path: string): Readable {
    return createReadStream(path);
  }

  /** doctor 用：未引用 blob 文件与临时残留。 */
  scan(): { referencedMissing: string[]; orphanFiles: string[]; tmpFiles: string[] } {
    const referenced = new Set(
      this.db.all<{ sha256: string }>('SELECT sha256 FROM blobs').map((r) => r.sha256),
    );
    const onDisk = new Set<string>();
    const base = join(this.root, 'sha256');
    if (existsSync(base)) {
      for (const dir of readdirSync(base)) {
        const d = join(base, dir);
        try {
          for (const f of readdirSync(d)) onDisk.add(f);
        } catch {
          /* 忽略非目录项 */
        }
      }
    }
    const referencedMissing: string[] = [];
    for (const h of referenced) if (!onDisk.has(h)) referencedMissing.push(h);
    const orphanFiles: string[] = [];
    for (const h of onDisk) if (!referenced.has(h)) orphanFiles.push(h);
    const tmpDir = join(this.root, 'tmp');
    const tmpFiles = existsSync(tmpDir) ? readdirSync(tmpDir) : [];
    return { referencedMissing, orphanFiles, tmpFiles };
  }
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* 忽略 */
  }
}

function syncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* 部分平台不支持目录 fsync；不阻断 */
  }
}
