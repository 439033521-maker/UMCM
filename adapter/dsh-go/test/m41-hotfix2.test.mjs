import test from 'node:test';
import assert from 'node:assert/strict';
import { renderStructuredResult } from '../lib/tools.js';

function parse(part) {
  return JSON.parse(part.text.slice(part.text.indexOf('\n') + 1));
}

test('Hotfix2 R05 deferred 长批次紧凑信封：全部处置可还原、无无效续页、预算内', () => {
  const actions = ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'];
  for (const n of [1, 10, 20]) {
    for (const pos of [0, Math.floor(n / 2), n - 1]) {
      const results = Array.from({ length: n }, (_, i) => ({
        opId: `op-${i}-"\\\n`.padEnd(128, 'x'),
        action: actions[i % actions.length],
        outcome: 'deferred',
        reason: i === pos ? 'evidence_not_ingested' : 'batch_deferred_not_committed',
      }));
      const data = {
        result: {
          protocolVersion: 1, batchId: 'b-deferred', committed: false, replayed: false,
          results, totalResults: n, returnedResults: n, offset: 0, hasMore: false, nextOffset: null,
        },
      };
      const [part] = renderStructuredResult({}, { status: 'ok', message: '', data }, 4000);
      assert.ok(part.text.length <= 4000, `n=${n} pos=${pos} 模型可见 ${part.text.length} 不超预算`);
      assert.ok(!part.text.includes('receiptContinuation'), '未提交不得生成不可兑现续页');
      const r = parse(part).result;
      assert.equal(r.committed, false);
      assert.equal(r.hasMore, false);
      assert.equal(r.nextOffset, null);
      assert.equal(r.totalResults, n);
      assert.equal(r.returnedResults, n);
      // 分组无损还原逐项处置
      // 预算内可完整逐项返回；超预算走紧凑分组。两种形态都须无损还原。
      const flat = Array.isArray(r.groups)
        ? r.groups.flatMap((g) => g.opIds.map((opId) => ({
          opId, action: g.action, outcome: g.outcome, reason: g.reason,
        })))
        : r.results;
      assert.equal(flat.length, n, '每项处置可确定');
      for (const original of results) {
        const found = flat.find((x) => x.opId === original.opId);
        assert.ok(found, `opId 完整保留 ${original.opId.slice(0, 12)}`);
        assert.equal(found.action, original.action);
        assert.equal(found.outcome, 'deferred');
        assert.equal(found.reason, original.reason);
      }
      const pending = flat.filter((x) => x.reason === 'evidence_not_ingested');
      assert.equal(pending.length, 1, '待摄入项不省略');
      assert.equal(pending[0].opId, results[pos].opId);
    }
  }
});

test('Hotfix2 R05 多个待摄入项全部保留，已提交回执仍可续页', () => {
  const results = Array.from({ length: 20 }, (_, i) => ({
    opId: `op-${i}`.padEnd(128, 'y'),
    action: 'create', outcome: 'deferred',
    reason: i % 3 === 0 ? 'evidence_not_ingested' : 'batch_deferred_not_committed',
  }));
  const [part] = renderStructuredResult({}, {
    status: 'ok', message: '',
    data: { result: { batchId: 'b', committed: false, replayed: false, results, totalResults: 20, returnedResults: 20, offset: 0, hasMore: false, nextOffset: null } },
  }, 4000);
  assert.ok(part.text.length <= 4000);
  const r = parse(part).result;
  const pending = (Array.isArray(r.groups)
    ? r.groups.filter((g) => g.reason === 'evidence_not_ingested').flatMap((g) => g.opIds)
    : r.results.filter((x) => x.reason === 'evidence_not_ingested').map((x) => x.opId));
  assert.equal(pending.length, 7, '全部待摄入项保留');
  // 已提交路径不受影响
  const committed = Array.from({ length: 20 }, (_, i) => ({
    opId: `op-${i}`.padEnd(100, 'z'), action: 'create', outcome: 'applied',
    memoryId: `mem-${i}`.padEnd(40, 'm'), revision: 1, state: 'active',
  }));
  const [cpart] = renderStructuredResult({}, {
    status: 'ok', message: '',
    data: { result: { batchId: 'bc', committed: true, replayed: false, results: committed, totalResults: 20, returnedResults: 20, offset: 0, hasMore: false, nextOffset: null } },
  }, 4000);
  assert.ok(cpart.text.length <= 4000);
  const cr = parse(cpart).result;
  if (cr.hasMore) {
    assert.equal(cr.receiptContinuation.receiptOffset, cr.nextOffset, '已提交保留持久回执续页');
  }
});

function detailData({ text, textOffset = 0, sources, sourceOffset = 0, states, versionOffset = 0 }) {
  const textPage = text.slice(textOffset, textOffset + 500);
  const nextText = textOffset + textPage.length;
  const sourcePage = sources.slice(sourceOffset, sourceOffset + 50);
  const nextSource = sourceOffset + sourcePage.length;
  const statePage = states.slice(versionOffset, versionOffset + 50);
  const nextVersion = versionOffset + statePage.length;
  return {
    result: {
      memoryId: 'm-detail', scope: 'global', scopeId: '*', kind: 'fact', subjectKey: 'subj',
      text: textPage, keywords: ['kw'], status: 'active', evidence: 'explicit', revision: 50,
      textTotalChars: text.length, textOffset,
      textHasMore: nextText < text.length, nextTextOffset: nextText < text.length ? nextText : null,
      truncated: nextText < text.length,
      sources: sourcePage, sourcesTotal: sources.length, sourcesReturned: sourcePage.length,
      sourceOffset, sourcesHasMore: nextSource < sources.length,
      nextSourceOffset: nextSource < sources.length ? nextSource : null,
      versionStates: statePage, versionStatesTotal: states.length,
      versionStatesReturned: statePage.length, versionOffset,
      versionHasMore: nextVersion < states.length,
      nextVersionOffset: nextVersion < states.length ? nextVersion : null,
      independentEvidence: sources.length,
    },
  };
}

test('Hotfix2 R06 详情三域竞争：预算内、游标与实际展示一致、累积续读无遗漏', () => {
  const text = Array.from({ length: 1000 }, (_, i) => String(i % 10)).join('');
  const sources = Array.from({ length: 141 }, (_, i) => ({ eventId: i + 1, revision: 50, role: 'direct' }));
  const states = Array.from({ length: 50 }, (_, i) => ({
    revision: i + 1, factStatus: 'asserted', factFromMs: i, factToMs: null, changeKind: 'fact_change',
  }));
  // 三域同时竞争单次呈现
  const [part] = renderStructuredResult({}, {
    status: 'ok', message: '', data: detailData({ text, sources, states }),
  }, 4000);
  assert.ok(part.text.length <= 4000, `完整信封 ${part.text.length} 不超预算`);
  const r = parse(part).result;
  assert.equal(r.nextTextOffset, r.textOffset + r.text.length, '正文游标等于实际展示原文范围');
  assert.equal(text.slice(r.textOffset, r.nextTextOffset), r.text, '展示为原文前缀非摘要冒充');
  assert.equal(r.nextSourceOffset, r.sourceOffset + r.sources.length);
  assert.equal(r.sourcesReturned, r.sources.length);
  assert.equal(r.sourcesTotal, 141);
  assert.equal(r.nextVersionOffset, r.versionOffset + r.versionStates.length);
  assert.equal(r.versionStatesTotal, 50);

  // 各域独立累积续读（模拟 Core 分页 + Adapter 呈现）
  let gotText = '';
  let tOff = 0;
  while (tOff !== null) {
    const [p] = renderStructuredResult({}, {
      status: 'ok', message: '',
      data: detailData({ text, textOffset: tOff, sources: [], states: [] }),
    }, 4000);
    assert.ok(p.text.length <= 4000);
    const rr = parse(p).result;
    gotText += rr.text;
    tOff = rr.nextTextOffset;
  }
  assert.equal(gotText, text, '正文累积逐字一致');

  const gotSources = [];
  let sOff = 0;
  while (sOff !== null) {
    const [p] = renderStructuredResult({}, {
      status: 'ok', message: '',
      data: detailData({ text: '短', sources, sourceOffset: sOff, states: [] }),
    }, 4000);
    assert.ok(p.text.length <= 4000);
    const rr = parse(p).result;
    gotSources.push(...rr.sources.map((s) => s.eventId));
    sOff = rr.nextSourceOffset;
  }
  assert.deepEqual(gotSources, sources.map((s) => s.eventId), '来源累积无遗漏重复');

  const gotStates = [];
  let vOff = 0;
  while (vOff !== null) {
    const [p] = renderStructuredResult({}, {
      status: 'ok', message: '',
      data: detailData({ text: '短', sources: [], states, versionOffset: vOff }),
    }, 4000);
    assert.ok(p.text.length <= 4000);
    const rr = parse(p).result;
    gotStates.push(...rr.versionStates.map((s) => s.revision));
    vOff = rr.nextVersionOffset;
  }
  assert.deepEqual(gotStates, states.map((s) => s.revision), '版本累积无遗漏重复');
});

test('Hotfix2 R06 短文本/末尾/空结果/多字节转义边界', () => {
  for (const text of ['', '短', '多字节😀"\\\n'.repeat(30)]) {
    const [part] = renderStructuredResult({}, {
      status: 'ok', message: '',
      data: detailData({ text, sources: [], states: [] }),
    }, 4000);
    assert.ok(part.text.length <= 4000);
    const r = parse(part).result;
    assert.equal(r.text, text.slice(0, 500));
    if (text.length <= 500) {
      assert.equal(r.textHasMore, false);
      assert.equal(r.nextTextOffset, null);
    }
    assert.equal(r.sourcesHasMore, false);
    assert.equal(r.nextSourceOffset, null);
    assert.equal(r.versionHasMore, false);
    assert.equal(r.nextVersionOffset, null);
  }
});
