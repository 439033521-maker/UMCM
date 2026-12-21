import test from 'node:test';
import assert from 'node:assert/strict';
import { openCore, tempRoot, removeRoot, envelope, batch } from '../helpers';
import { ingestBatch, decompressPayload } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { UmcmError } from '../../src/contracts/errors';
import { createHash } from 'node:crypto';

const SRC = 'src-a';
const CONV = 'conv-1';

function setup(): { core: ReturnType<typeof openCore>; root: string } {
  const root = tempRoot();
  const core = openCore(root);
  core.store.registerSource({ sourceId: SRC, host: 'go', profile: 'p1' });
  return { core, root };
}

test('新事件写入热行、冷原文与索引，原文可读回且哈希一致', () => {
  const { core, root } = setup();
  try {
    const rawText = '原文 字节 内容';
    const b = parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'e1', raw: rawText, text: rawText })]));
    const r = ingestBatch(core.db, core.store, b, { nowMs: 1000 });
    assert.equal(r.committed[0].status, 'new');
    const row = core.store.event(SRC, CONV, 'e1');
    assert.ok(row);
    const payload = core.db.get<{ codec: string; raw: Uint8Array }>('SELECT codec,raw FROM event_payloads WHERE event_id=?', row!.id);
    assert.ok(payload);
    const raw = decompressPayload(payload!.codec, payload!.raw);
    assert.equal(createHash('sha256').update(raw).digest('hex'), row!.raw_sha256);
    assert.equal(raw.toString('utf8'), rawText);
    const fts = core.db.all('SELECT spaced FROM event_fts WHERE rowid=?', row!.id);
    assert.equal(fts.length, 1);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('同键同哈希为 duplicate，同键异内容为 conflict 且原件不变', () => {
  const { core, root } = setup();
  try {
    const first = parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'e1', text: '原件内容' })]));
    ingestBatch(core.db, core.store, first);
    const again = parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'e1', text: '原件内容' })]));
    const r2 = ingestBatch(core.db, core.store, again);
    assert.equal(r2.committed[0].status, 'duplicate');

    const variant = parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'e1', text: '异体内容' })]));
    const r3 = ingestBatch(core.db, core.store, variant);
    assert.equal(r3.committed[0].status, 'conflict');
    assert.ok(r3.committed[0].conflictId);
    assert.equal(r3.archiveCoverage, 'partial');

    const row = core.store.event(SRC, CONV, 'e1');
    assert.equal(row!.text, '原件内容');
    // 异体重传幂等
    const r4 = ingestBatch(core.db, core.store, variant);
    assert.equal(r4.committed[0].status, 'conflict');
    assert.equal(r4.committed[0].conflictId, r3.committed[0].conflictId);
    const conflicts = core.db.all('SELECT * FROM event_conflicts');
    assert.equal(conflicts.length, 1);
    // 冲突异体不进普通检索
    const ftsRows = core.db.all<{ spaced: string }>('SELECT spaced FROM event_fts');
    assert.equal(ftsRows.length, 1);
    assert.ok(!ftsRows[0].spaced.includes('异'));
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('十条批次第3条冲突：其余正常提交且游标可推进', () => {
  const { core, root } = setup();
  try {
    const events = Array.from({ length: 10 }, (_, i) =>
      envelope(SRC, CONV, { eventKey: `k${i}`, text: `内容${i}`, nativeSeq: i }),
    );
    ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, events)));
    const again = events.map((e, i) =>
      i === 2 ? envelope(SRC, CONV, { eventKey: 'k2', text: '不同内容', nativeSeq: 2 }) : e,
    );
    const r = ingestBatch(
      core.db,
      core.store,
      parseBatch(batch(SRC, CONV, again, { checkpoint: 'cur-10', checkpointBase: null })),
    );
    assert.equal(r.committed.filter((c) => c.status === 'conflict').length, 1);
    assert.equal(r.committed.filter((c) => c.status === 'duplicate').length, 9);
    assert.equal(r.checkpointStatus, 'advanced');
    assert.equal(r.archiveCoverage, 'partial');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('哈希不符整批拒绝，不写入任何行', () => {
  const { core, root } = setup();
  try {
    const good = envelope(SRC, CONV, { eventKey: 'ok', text: 'good' });
    const bad = envelope(SRC, CONV, { eventKey: 'bad', text: 'bad' });
    bad.rawSha256 = 'f'.repeat(64);
    assert.throws(
      () => ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [good, bad]))),
      (e: unknown) => e instanceof UmcmError && e.code === 'INVALID_HASH',
    );
    assert.equal(core.db.get<{ n: number }>('SELECT COUNT(*) n FROM events')!.n, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('批内重复 event_key 整批拒绝', () => {
  const { core, root } = setup();
  try {
    const e = envelope(SRC, CONV, { eventKey: 'dup', text: 'x' });
    assert.throws(
      () => ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [e, e]))),
      (err: unknown) => err instanceof UmcmError && err.code === 'INVALID_INPUT',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('未注册来源返回 NOT_FOUND', () => {
  const { core, root } = setup();
  try {
    const b = parseBatch(batch('unknown-src', CONV, [envelope('unknown-src', CONV, { eventKey: 'x', text: 'x' })]));
    assert.throws(
      () => ingestBatch(core.db, core.store, b),
      (err: unknown) => err instanceof UmcmError && err.code === 'NOT_FOUND',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('checkpoint CAS：相同推进、目标相同幂等、base 过期冲突且不回退', () => {
  const { core, root } = setup();
  try {
    const mk = (key: string, cp?: Record<string, unknown>) =>
      parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: key, text: key })], cp));

    const r1 = ingestBatch(core.db, core.store, mk('a', { checkpoint: 'c1', checkpointBase: null }));
    assert.equal(r1.checkpointStatus, 'advanced');
    const r2 = ingestBatch(core.db, core.store, mk('b', { checkpoint: 'c1', checkpointBase: 'c1' }));
    assert.equal(r2.checkpointStatus, 'unchanged');
    const r3 = ingestBatch(core.db, core.store, mk('c', { checkpoint: 'c2', checkpointBase: 'c1' }));
    assert.equal(r3.checkpointStatus, 'advanced');
    // 旧 base 重传：事件仍提交，游标不倒退
    const r4 = ingestBatch(core.db, core.store, mk('d', { checkpoint: 'c1', checkpointBase: 'c1' }));
    assert.equal(r4.checkpointStatus, 'conflict');
    assert.equal(r4.committed[0].status, 'new');
    assert.equal(core.store.conversation(SRC, CONV)!.checkpoint, 'c2');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('乱序修订：修订先到、旧事件后到，旧事件不恢复为当前版本', () => {
  const { core, root } = setup();
  try {
    const rev = parseBatch(
      batch(SRC, CONV, [
        envelope(SRC, CONV, { eventKey: 'e1#r2', supersedesEventKey: 'e1', text: '修订后内容', occurredAtMs: 200 }),
      ]),
    );
    ingestBatch(core.db, core.store, rev);
    const old = parseBatch(
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'e1', text: '旧内容', occurredAtMs: 100 })]),
    );
    ingestBatch(core.db, core.store, old);
    const oldRow = core.store.event(SRC, CONV, 'e1');
    assert.equal(oldRow!.is_current, 0);
    assert.equal(oldRow!.auto_eligible, 0);
    const ftsIds = core.db.all<{ rowid: number }>('SELECT rowid FROM event_fts');
    assert.equal(ftsIds.length, 1);
    assert.equal(ftsIds[0].rowid, core.store.event(SRC, CONV, 'e1#r2')!.id);
    assert.ok(core.store.memoryRevision() > 1);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('顺序修订：旧事件撤下索引与资格，memory_revision 增加', () => {
  const { core, root } = setup();
  try {
    ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'e1', text: '旧内容' })])));
    const before = core.store.memoryRevision();
    ingestBatch(
      core.db,
      core.store,
      parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'e1#r2', supersedesEventKey: 'e1', text: '新内容' })])),
    );
    const oldRow = core.store.event(SRC, CONV, 'e1');
    assert.equal(oldRow!.is_current, 0);
    assert.equal(oldRow!.auto_eligible, 0);
    assert.equal(core.db.all('SELECT rowid FROM event_fts').length, 1);
    assert.equal(core.store.memoryRevision(), before + 1);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('真人/合成/暂存分类：只有真人可见事件进入 pending 与自动资格', () => {
  const { core, root } = setup();
  try {
    const events = [
      envelope(SRC, CONV, { eventKey: 'human', text: '真人消息', actor: 'human', phase: 'visible' }),
      envelope(SRC, CONV, { eventKey: 'synth', text: '合成上下文', actor: 'host_synthetic', phase: 'visible' }),
      envelope(SRC, CONV, { eventKey: 'staging', text: '暂存事件', actor: 'human', phase: 'staging' }),
      envelope(SRC, CONV, { eventKey: 'assistant', text: '助手消息', actor: 'assistant', phase: 'visible' }),
    ];
    ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, events)));
    const get = (k: string) => core.store.event(SRC, CONV, k)!;
    assert.equal(get('human').extract_status, 'pending');
    assert.equal(get('human').auto_eligible, 1);
    assert.equal(get('synth').extract_status, 'none');
    assert.equal(get('synth').auto_eligible, 0);
    assert.equal(get('staging').extract_status, 'none');
    assert.equal(get('staging').auto_eligible, 0);
    assert.equal(get('assistant').extract_status, 'none');
    assert.equal(get('assistant').auto_eligible, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('historical_import 默认不进入提取待办', () => {
  const { core, root } = setup();
  try {
    const b = parseBatch(
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'h1', text: '历史导入' })], { mode: 'historical_import' }),
    );
    ingestBatch(core.db, core.store, b);
    assert.equal(core.store.event(SRC, CONV, 'h1')!.extract_status, 'none');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('已删除键抑制：重传返回 suppressed 且不产生事件行', () => {
  const { core, root } = setup();
  try {
    core.db.run(
      'INSERT INTO erased_event_keys(source_id,conversation_id,event_key,erased_ms) VALUES(?,?,?,?)',
      SRC,
      CONV,
      'gone',
      Date.now(),
    );
    const r = ingestBatch(
      core.db,
      core.store,
      parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'gone', text: '已删除' })])),
    );
    assert.equal(r.committed[0].status, 'suppressed');
    assert.equal(r.committed[0].eventId, null);
    assert.equal(core.store.event(SRC, CONV, 'gone'), undefined);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('超长正文：原文不截断，索引标记 partial', () => {
  const { core, root } = setup();
  try {
    const big = 'あ'.repeat(40000); // > 64 KiB UTF-8
    const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'big', text: big })])));
    assert.equal(r.committed[0].status, 'new');
    const row = core.store.event(SRC, CONV, 'big')!;
    assert.equal(row.index_partial, 1);
    assert.equal(row.text, big);
    assert.equal(row.raw_len, Buffer.byteLength(big, 'utf8'));
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('批次与单条上限返回 PAYLOAD_TOO_LARGE', () => {
  const { core, root } = setup();
  try {
    const huge = 'x'.repeat(4 * 1024 * 1024 + 1);
    assert.throws(
      () => ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'h', text: huge })]))),
      (err: unknown) => err instanceof UmcmError && err.code === 'PAYLOAD_TOO_LARGE',
    );
    const many = Array.from({ length: 65 }, (_, i) => envelope(SRC, CONV, { eventKey: `m${i}`, text: 'x' }));
    assert.throws(
      () => ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, many))),
      (err: unknown) => err instanceof UmcmError && err.code === 'PAYLOAD_TOO_LARGE',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('大原文使用 gzip 且读回字节一致', () => {
  const { core, root } = setup();
  try {
    const text = '重复内容 '.repeat(2000);
    ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'gz', text })])));
    const row = core.store.event(SRC, CONV, 'gz')!;
    const payload = core.db.get<{ codec: string; raw: Uint8Array }>('SELECT codec,raw FROM event_payloads WHERE event_id=?', row.id)!;
    assert.equal(payload.codec, 'gzip');
    assert.ok(payload.raw.length < row.raw_len);
    const back = decompressPayload(payload.codec, payload.raw).toString('utf8');
    assert.equal(back, text);
  } finally {
    core.close();
    removeRoot(root);
  }
});
