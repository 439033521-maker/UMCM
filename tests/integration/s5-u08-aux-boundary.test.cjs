'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const H = require(path.join(__dirname, '..', '..', 'dist', 'tests', 'helpers.js'));
const { ingestBatch } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'ingest.js'));
const { parseBatch } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'contracts', 'events.js'));
const { searchHistory, parseSearchInput } = require(path.join(__dirname, '..', '..', 'dist', 'src', 'core', 'search.js'));

test('U08 辅助扫描：tail/audit/substring 命中时不得声明 native_seq 顺序已知', () => {
  const root = H.tempRoot('umcm-u08-aux-');
  const core = H.openCore(root);
  try {
    core.store.registerSource({ sourceId: 'aux', host: 'h', profile: 'p', version: '1', capabilities: {} });
    const r = ingestBatch(core.db, core.store, parseBatch(H.batch('aux', 'c', [
      H.envelope('aux', 'c', { eventKey: 'e', text: '辅助扫描原文', nativeSeq: 7, occurredAtMs: 1000 }),
    ])));
    const eventId = r.committed[0].eventId;
    core.db.run('DELETE FROM event_fts WHERE rowid=?', eventId);
    core.db.run('UPDATE events SET index_partial=1 WHERE id=?', eventId);
    const run = (extra) => searchHistory(core.db, core.store, parseSearchInput({
      query: '辅助扫描原文', filters: { sourceId: 'aux', conversationId: 'c' }, limit: 10, ...extra,
    }));
    const tail = run({ scanUnindexedTail: true });
    assert.deepEqual(tail.unindexedTail.items.map((x) => x.matchedVia), ['unindexed_tail']);
    assert.equal(tail.orderKnown, false);
    core.db.run('UPDATE events SET index_partial=0 WHERE id=?', eventId);
    const audit = run({ audit: true });
    assert.deepEqual(audit.auditScan.items.map((x) => x.matchedVia), ['audit_scan']);
    assert.equal(audit.orderKnown, false);
    const substring = run({ substringScan: true });
    assert.deepEqual(substring.items.map((x) => x.matchedVia), ['substring_scan']);
    assert.equal(substring.orderKnown, false);
  } finally { core.close(); H.removeRoot(root); }
});
