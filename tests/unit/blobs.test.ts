import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openCore, tempRoot, removeRoot, envelope, batch, sha256Hex } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 'src-b';
const CONV = 'conv-b';

function setup(): { core: ReturnType<typeof openCore>; root: string; eventId: number } {
  const root = tempRoot();
  const core = openCore(root);
  core.store.registerSource({ sourceId: SRC, host: 'go', profile: 'p' });
  const b = parseBatch(
    batch(SRC, CONV, [
      envelope(SRC, CONV, {
        eventKey: 'e1',
        text: '带附件的事件',
        attachments: [{ nativeId: 'shot/01.png', mime: 'image/png' }],
      }),
    ]),
  );
  ingestBatch(core.db, core.store, b);
  const eventId = core.store.event(SRC, CONV, 'e1')!.id;
  return { core, root, eventId };
}

test('引用先登记为 missing，取得字节后 present 且可读回', async () => {
  const { core, root, eventId } = setup();
  try {
    const ref = core.blobs.attachment(eventId, 'shot/01.png')!;
    assert.equal(ref.status, 'missing');
    const bytes = Buffer.from('PNG-BYTES-内容', 'utf8');
    const r = await core.blobs.put(eventId, 'shot/01.png', Readable.from([bytes]), { mime: 'image/png' });
    assert.equal(r.hash, sha256Hex(bytes));
    assert.equal(r.size, bytes.length);
    const after = core.blobs.attachment(eventId, 'shot/01.png')!;
    assert.equal(after.status, 'present');
    assert.equal(after.blob_hash, sha256Hex(bytes));
    const read = core.blobs.read(eventId, 'shot/01.png');
    assert.equal(read.size, bytes.length);
    assert.equal(readFileSync(read.path).toString('utf8'), 'PNG-BYTES-内容');
    assert.equal(core.blobs.verify(eventId, 'shot/01.png').ok, true);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('相同 hash 重传幂等：不新增文件', async () => {
  const { core, root, eventId } = setup();
  try {
    const bytes = Buffer.from('SAME', 'utf8');
    await core.blobs.put(eventId, 'shot/01.png', Readable.from([bytes]));
    const scan1 = core.blobs.scan();
    await core.blobs.put(eventId, 'shot/01.png', Readable.from([bytes]));
    const scan2 = core.blobs.scan();
    assert.equal(scan2.orphanFiles.length, 0);
    assert.equal(scan2.tmpFiles.length, 0);
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM blobs')!.n, 1);
    assert.deepEqual(scan1.referencedMissing, scan2.referencedMissing);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('声明 hash 不符：拒绝并保持 missing，不留临时文件', async () => {
  const { core, root, eventId } = setup();
  try {
    const bytes = Buffer.from('ACTUAL', 'utf8');
    await assert.rejects(
      () => core.blobs.put(eventId, 'shot/01.png', Readable.from([bytes]), { declaredSha256: 'a'.repeat(64) }),
      (err: unknown) => err instanceof UmcmError && err.code === 'INVALID_HASH',
    );
    assert.equal(core.blobs.attachment(eventId, 'shot/01.png')!.status, 'missing');
    assert.equal(core.blobs.scan().tmpFiles.length, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('未登记引用返回 NOT_FOUND；缺字节读取返回 ATTACHMENT_MISSING', async () => {
  const { core, root, eventId } = setup();
  try {
    await assert.rejects(
      () => core.blobs.put(eventId, 'nope', Readable.from([Buffer.from('x')])),
      (err: unknown) => err instanceof UmcmError && err.code === 'NOT_FOUND',
    );
    assert.throws(
      () => core.blobs.read(eventId, 'shot/01.png'),
      (err: unknown) => err instanceof UmcmError && err.code === 'ATTACHMENT_MISSING',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('超单附件上限返回 PAYLOAD_TOO_LARGE', async () => {
  const { core, root, eventId } = setup();
  try {
    await assert.rejects(
      () =>
        core.blobs.put(eventId, 'shot/01.png', Readable.from([Buffer.alloc(1024)]), {
          contentLength: 64 * 1024 * 1024 + 1,
        }),
      (err: unknown) => err instanceof UmcmError && err.code === 'PAYLOAD_TOO_LARGE',
    );
    assert.equal(core.blobs.attachment(eventId, 'shot/01.png')!.status, 'missing');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('文件被篡改：读取复核标记 corrupt', async () => {
  const { core, root, eventId } = setup();
  try {
    const bytes = Buffer.from('ORIGINAL', 'utf8');
    const r = await core.blobs.put(eventId, 'shot/01.png', Readable.from([bytes]));
    const path = join(root, 'archive', 'blobs', 'sha256', r.hash.slice(0, 2), r.hash);
    writeFileSync(path, 'TAMPERED');
    const v = core.blobs.verify(eventId, 'shot/01.png');
    assert.equal(v.ok, false);
    assert.equal(core.blobs.attachment(eventId, 'shot/01.png')!.status, 'corrupt');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('文件丢失：读取回退为 missing 并报 ATTACHMENT_MISSING', async () => {
  const { core, root, eventId } = setup();
  try {
    const bytes = Buffer.from('GONE', 'utf8');
    const r = await core.blobs.put(eventId, 'shot/01.png', Readable.from([bytes]));
    const path = join(root, 'archive', 'blobs', 'sha256', r.hash.slice(0, 2), r.hash);
    require('node:fs').unlinkSync(path);
    assert.throws(
      () => core.blobs.read(eventId, 'shot/01.png'),
      (err: unknown) => err instanceof UmcmError && err.code === 'ATTACHMENT_MISSING',
    );
    assert.equal(core.blobs.attachment(eventId, 'shot/01.png')!.status, 'missing');
  } finally {
    core.close();
    removeRoot(root);
  }
});
