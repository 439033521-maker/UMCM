import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { buildTools, renderStructuredResult } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

function parse(part) {
  return JSON.parse(part.text.slice(part.text.indexOf('\n') + 1));
}
function assertBudget(part, label) {
  assert.ok(part.text.length <= 4000, `${label}: 模型可见长度 ${part.text.length} ≤4000（含 head 与换行）`);
  return parse(part); // JSON 可解析
}
/** opId max128 全引号/反斜杠且互不相同（极端合法转义）。 */
const escOpId = (i) => Array.from({ length: 128 }, (_, k) => (k < 5 ? (((i >> k) & 1) ? '\\' : '"') : '"')).join('');
const escBatchId = Array.from({ length: 256 }, (_, k) => (k % 2 ? '\\' : '"')).join('');
/** 不可压缩 Unicode opId（确定性伪随机 CJK，128 字）。 */
function cjkOpId(seed) {
  let s = seed * 2654435761 % 4294967296;
  return Array.from({ length: 128 }, () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return String.fromCharCode(0x4e00 + (s % 0x5200));
  }).join('');
}
const ACTIONS = ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'];

/** 经全量 opId / args 序号映射 / deflate 解码 / 请求顺序还原逐项处置。 */
function restoreDeferred(r, operations) {
  if (Array.isArray(r.results)) return r.results;
  assert.ok(Array.isArray(r.groups), 'deferred 必须有 groups');
  if (r.groups.every((g) => Array.isArray(g.opIds))) {
    return r.groups.flatMap((g) => g.opIds.map((opId) => ({ opId, action: g.action, outcome: g.outcome, reason: g.reason })));
  }
  assert.ok(r.groups.every((g) => Array.isArray(g.opIndexes)), '序号映射分组必须有 opIndexes');
  let opIdAt;
  if (r.opIdEncoding === 'deflate_base64url_json_array') {
    const decoded = JSON.parse(inflateSync(Buffer.from(r.opIdsEncoded, 'base64url')).toString('utf8'));
    opIdAt = (idx) => decoded[idx];
  } else {
    assert.equal(r.opIdEncoding, 'request_order_index');
    assert.match(r.opIdMapping, /operations/);
    opIdAt = (idx) => operations[idx].opId;
  }
  return r.groups.flatMap((g) => g.opIndexes.map((idx) => ({
    opId: opIdAt(idx), action: g.action, outcome: g.outcome, reason: g.reason,
  })));
}

function deferredCase(n, makeOpId, batchId, reasonOf) {
  const results = Array.from({ length: n }, (_, i) => ({
    opId: makeOpId(i), action: ACTIONS[i % ACTIONS.length], outcome: 'deferred', reason: reasonOf(i),
  }));
  const operations = results.map((r) => ({ opId: r.opId, action: r.action }));
  const data = {
    result: {
      protocolVersion: 1, batchId, committed: false, replayed: false,
      results, totalResults: n, returnedResults: n, offset: 0, hasMore: false, nextOffset: null,
    },
  };
  return { results, operations, data };
}

function assertDeferred(part, { results, operations }, label) {
  const r = assertBudget(part, label).result;
  assert.ok(!part.text.includes('receiptContinuation'), `${label}: 未提交无 receiptContinuation`);
  assert.equal(r.committed, false);
  assert.equal(r.hasMore, false);
  assert.equal(r.nextOffset, null);
  assert.equal(r.totalResults, results.length);
  assert.equal(r.returnedResults, results.length);
  const flat = restoreDeferred(r, operations);
  assert.equal(flat.length, results.length, `${label}: 每项处置可还原`);
  const byOpId = new Map(flat.map((x) => [x.opId, x]));
  assert.equal(byOpId.size, results.length, `${label}: opId 无重复丢失`);
  for (const original of results) {
    const found = byOpId.get(original.opId);
    assert.ok(found, `${label}: opId 可还原`);
    assert.equal(found.action, original.action);
    assert.equal(found.outcome, 'deferred');
    assert.equal(found.reason, original.reason);
  }
  const pending = flat.filter((x) => x.reason === 'evidence_not_ingested').map((x) => x.opId).sort();
  const expectedPending = results.filter((x) => x.reason === 'evidence_not_ingested').map((x) => x.opId).sort();
  assert.deepEqual(pending, expectedPending, `${label}: 待摄入项明确可识别`);
  assert.equal(r.pendingEvidenceCount ?? expectedPending.length, expectedPending.length);
  return r;
}

test('Hotfix3 R09 deferred 极端转义 1/10/20：最终预算、序号映射还原、无续页', () => {
  for (const n of [1, 10, 20]) {
    const c = deferredCase(n, escOpId, escBatchId,
      (i) => (i % 3 === 0 ? 'evidence_not_ingested' : 'batch_deferred_not_committed'));
    // args 可用（真实工具路径）：超预算走 request_order_index
    const [withArgs] = renderStructuredResult(
      { batchId: escBatchId, operations: c.operations }, { status: 'ok', message: '', data: c.data }, 4000);
    const r = assertDeferred(withArgs, c, `esc n=${n} args`);
    if (n === 20) {
      assert.equal(r.opIdEncoding, 'request_order_index', '极端转义超预算改序号映射');
      assert.equal(r.batchId, escBatchId, 'batchId 完整保留供同批重提');
    }
    // args 不可用：deflate 编码或序号形式，仍有界可逆
    const [noArgs] = renderStructuredResult({}, { status: 'ok', message: '', data: c.data }, 4000);
    assertDeferred(noArgs, c, `esc n=${n} noargs`);
    // args batchId 不匹配：不得误用映射，仍可还原
    const [mismatch] = renderStructuredResult(
      { batchId: 'other', operations: c.operations }, { status: 'ok', message: '', data: c.data }, 4000);
    assertDeferred(mismatch, c, `esc n=${n} mismatch`);
  }
});

test('Hotfix3 R09 deferred Unicode/不可压缩与不同 action/reason 组合', () => {
  const variants = [
    ['cjk不可压缩', (i) => cjkOpId(i + 1), '批'.repeat(256)],
    ['emoji+转义', (i) => `${'😀"\\'.repeat(31)}${i}`, '😀'.repeat(128)],
    ['换行制表转义', (i) => `${'\n\t\r'.repeat(42)}${String(i).padStart(2, '0')}`, '\n'.repeat(256)],
  ];
  for (const [label, makeOpId, batchId] of variants) {
    for (const n of [1, 10, 20]) {
      // 全部待摄入 / 全部批次暂缓 / 交替三种 reason 组合
      for (const reasonOf of [
        () => 'evidence_not_ingested',
        () => 'batch_deferred_not_committed',
        (i) => (i % 2 ? 'evidence_not_ingested' : 'batch_deferred_not_committed'),
      ]) {
        const c = deferredCase(n, makeOpId, batchId, reasonOf);
        const [withArgs] = renderStructuredResult(
          { batchId, operations: c.operations }, { status: 'ok', message: '', data: c.data }, 4000);
        assertDeferred(withArgs, c, `${label} n=${n} args`);
        const [noArgs] = renderStructuredResult({}, { status: 'ok', message: '', data: c.data }, 4000);
        assertDeferred(noArgs, c, `${label} n=${n} noargs`);
      }
    }
  }
});

test('Hotfix3 R09 deferred 正常规模优先全量 opId 分组', () => {
  const c = deferredCase(20, (i) => `op-${i}`, 'batch-normal',
    (i) => (i === 7 ? 'evidence_not_ingested' : 'batch_deferred_not_committed'));
  const [part] = renderStructuredResult(
    { batchId: 'batch-normal', operations: c.operations }, { status: 'ok', message: '', data: c.data }, 4000);
  const r = assertDeferred(part, c, 'normal');
  const flat = restoreDeferred(r, c.operations);
  assert.ok(flat.every((x) => typeof x.opId === 'string' && x.opId.startsWith('op-')), '全量 opId 明文');
  assert.equal(r.opIdEncoding, undefined, '预算内不启用序号映射');
});

test('Hotfix3 R09 已提交极端 opId 分页续页真实累计无遗漏', () => {
  const committed = Array.from({ length: 20 }, (_, i) => ({
    opId: escOpId(i), action: ACTIONS[i % ACTIONS.length], outcome: 'applied',
    memoryId: '"'.repeat(255) + String(i % 10), revision: i + 1, state: 'active',
    reason: '"'.repeat(256),
  }));
  const seen = [];
  let offset = 0;
  let pages = 0;
  while (offset !== null) {
    pages += 1;
    assert.ok(pages <= 25, '续页必须推进');
    const page = committed.slice(offset);
    const data = {
      result: {
        protocolVersion: 1, batchId: escBatchId, committed: true, replayed: offset > 0,
        results: page, totalResults: 20, returnedResults: page.length, offset,
        hasMore: false, nextOffset: null,
      },
    };
    const [part] = renderStructuredResult(
      { batchId: escBatchId, receiptOffset: offset }, { status: 'ok', message: '', data }, 4000);
    const r = assertBudget(part, `committed offset=${offset}`).result;
    assert.ok(r.results.length >= 1, '每页至少一项');
    assert.equal(r.returnedResults, r.results.length);
    assert.equal(r.offset, offset);
    for (const item of r.results) {
      const original = committed[offset + seen.length % 20] ?? committed.find((x) => x.opId === item.opId);
      assert.equal(item.opId, committed[seen.length].opId, 'opId 身份完整且顺序推进');
      assert.equal(item.memoryId, committed[seen.length].memoryId, 'memoryId 不摘要');
      assert.equal(item.outcome, 'applied');
      assert.equal(item.state, 'active');
      assert.ok(original);
      seen.push(item.opId);
    }
    if (r.hasMore) {
      assert.equal(r.nextOffset, offset + r.returnedResults);
      assert.ok(r.receiptContinuation, '已提交保留持久回执续页');
      assert.equal(r.receiptContinuation.receiptOffset, r.nextOffset);
      assert.ok(
        r.receiptContinuation.batchId === escBatchId || r.receiptContinuation.batchIdSameAsResult === true,
        '续页 batchId 可确定');
      assert.equal(r.batchId, escBatchId);
    } else {
      assert.equal(r.nextOffset, null);
    }
    offset = r.nextOffset;
  }
  assert.equal(seen.length, 20);
  assert.equal(new Set(seen).size, 20);
});

test('Hotfix3 R09 证据极端身份预算：currentEvidence 重复收缩、分页累计', () => {
  const evItem = (i) => ({
    eventId: i + 1, sourceId: '"'.repeat(512), conversationId: '\\'.repeat(512),
    eventKey: '"'.repeat(511) + String(i % 10), actor: 'human', occurredMs: i,
    text: '"'.repeat(500), truncated: false, independent: true, current: i === 0,
  });
  const items = Array.from({ length: 20 }, (_, i) => evItem(i));
  const seen = [];
  let offset = 0;
  let guard = 0;
  while (offset !== null) {
    guard += 1;
    assert.ok(guard <= 25);
    const page = items.slice(offset, offset + 20);
    const data = {
      result: {
        items: page, total: 20, offset, returned: page.length,
        hasMore: offset + page.length < 20,
        nextOffset: offset + page.length < 20 ? offset + page.length : null,
        currentEvidence: offset === 0 ? items[0] : null,
        currentStatus: 'confirmed', restoreEpoch: '"'.repeat(128),
      },
    };
    const [part] = renderStructuredResult({}, { status: 'ok', message: '', data }, 4000);
    const r = assertBudget(part, `evidence offset=${offset}`).result;
    assert.ok(r.items.length >= 1, '分页到至少 1 项');
    assert.equal(r.returned, r.items.length);
    for (const item of r.items) {
      const original = items[item.eventId - 1];
      assert.equal(item.sourceId, original.sourceId, 'sourceId 身份不丢');
      assert.equal(item.conversationId, original.conversationId);
      assert.equal(item.eventKey, original.eventKey);
      seen.push(item.eventId);
    }
    if (offset === 0) {
      assert.ok(r.currentEvidence, 'currentEvidence 不丢');
      assert.equal(r.currentEvidence.eventId, 1);
      assert.ok(r.currentEvidence.sameAsItems === true || r.currentEvidence.sourceId === items[0].sourceId,
        '重复 currentEvidence 收缩为引用或保留身份');
      assert.equal(r.currentStatus, 'confirmed');
    }
    assert.equal(r.hasMore, r.nextOffset !== null);
    if (r.hasMore) assert.equal(r.nextOffset, offset + r.items.length);
    offset = r.nextOffset;
  }
  assert.deepEqual([...seen].sort((a, b) => a - b), items.map((i) => i.eventId));

  // currentEvidence 不在当前页（不重复）时身份保留、正文可省略
  const data = {
    result: {
      items: items.slice(5, 10), total: 20, offset: 5, returned: 5,
      hasMore: true, nextOffset: 10, currentEvidence: items[0],
      currentStatus: 'confirmed', restoreEpoch: '"'.repeat(128),
    },
  };
  const [part] = renderStructuredResult({}, { status: 'ok', message: '', data }, 4000);
  const r = assertBudget(part, 'evidence current non-duplicate').result;
  assert.equal(r.currentEvidence.eventId, 1);
  // 非重复 current 身份不丢：与页首项相同字段可去重引用，极端转义字段可
  // deflate+base64url 可逆编码（带 Encoding 标记），解码/引用须还原原文。
  const identityOf = (obj, key) => (obj[`${key}Encoding`] === 'deflate_base64url_utf8'
    ? inflateSync(Buffer.from(obj[key], 'base64url')).toString('utf8')
    : obj[`${key}SameAsItems`] === true ? r.items[0][key] : obj[key]);
  assert.equal(identityOf(r.currentEvidence, 'sourceId'), items[0].sourceId, '非重复 current 身份保留');
  assert.equal(identityOf(r.currentEvidence, 'conversationId'), items[0].conversationId);
  assert.equal(identityOf(r.currentEvidence, 'eventKey'), items[0].eventKey);
  assert.equal(r.items[0].sourceId, items[5].sourceId, '当前页身份保持明文');
});

test('Hotfix3 R09 详情极端身份预算：viewId/viewStatus/restart 透传不丢', () => {
  const viewId = '"'.repeat(256);
  const data = {
    result: {
      memoryId: '"'.repeat(256), scope: 'project', scopeId: '"'.repeat(512), kind: 'fact',
      subjectKey: '\\'.repeat(256), text: '"'.repeat(500),
      keywords: Array.from({ length: 32 }, () => '"'.repeat(64)),
      status: 'active', evidence: 'explicit', revision: 50,
      viewId, viewStatus: 'active', restart: false,
      textTotalChars: 5000, textOffset: 0, textHasMore: true, nextTextOffset: 500, truncated: true,
      sources: Array.from({ length: 50 }, (_, i) => ({ eventId: i + 1, revision: 50, role: 'direct' })),
      sourcesTotal: 141, sourcesReturned: 50, sourceOffset: 0, sourcesHasMore: true, nextSourceOffset: 50,
      versionStates: Array.from({ length: 50 }, (_, i) => ({
        revision: i + 1, factStatus: 'asserted', factFromMs: i, factToMs: null, changeKind: 'fact_change',
      })),
      versionStatesTotal: 50, versionStatesReturned: 50, versionOffset: 0,
      versionHasMore: false, nextVersionOffset: null, independentEvidence: 3,
    },
  };
  const [part] = renderStructuredResult({ memoryId: data.result.memoryId, viewId },
    { status: 'ok', message: '', data }, 4000);
  const r = assertBudget(part, 'detail extreme').result;
  assert.equal(r.viewId, viewId, '收缩时 viewId 不丢');
  assert.equal(r.viewStatus, 'active');
  assert.equal(r.restart, false);
  assert.equal(r.memoryId, data.result.memoryId);
  assert.equal(r.scopeId, data.result.scopeId);
  assert.equal(r.subjectKey, data.result.subjectKey);
  assert.equal(r.status, 'active');
  assert.equal(r.revision, 50);
  // 游标与实际展示一致
  if (r.textHasMore) assert.equal(r.nextTextOffset, r.textOffset + r.text.length);
  else assert.equal(r.nextTextOffset, null);
  assert.equal(r.sourcesReturned, r.sources.length);
  assert.equal(r.versionStatesReturned, r.versionStates.length);
  if (r.sourcesHasMore) assert.equal(r.nextSourceOffset, r.sourceOffset + r.sources.length);
  if (r.versionHasMore) assert.equal(r.nextVersionOffset, r.versionOffset + r.versionStates.length);

  // restart 形态同样透传
  const restartData = { result: { ...data.result, viewStatus: 'stale', restart: true } };
  const [rpart] = renderStructuredResult({}, { status: 'ok', message: '', data: restartData }, 4000);
  const rr = assertBudget(rpart, 'detail restart').result;
  assert.equal(rr.viewId, viewId);
  assert.equal(rr.viewStatus, 'stale');
  assert.equal(rr.restart, true);
});

test('Hotfix3 R09 其他结构化分支与超长 head 最终预算统一检查', () => {
  const data = {
    result: {
      note: 'x'.repeat(3000),
      nested: Array.from({ length: 30 }, (_, i) => ({ id: i, text: '"'.repeat(400), tags: Array.from({ length: 20 }, () => 'y'.repeat(100)) })),
    },
  };
  const [part] = renderStructuredResult({}, { status: 'ok', message: '', data }, 4000);
  const parsed = assertBudget(part, 'other branch');
  assert.equal(parsed.truncated ?? parsed.result?.truncated, true);

  const [headPart] = renderStructuredResult({},
    { status: 'core_error', message: '错'.repeat(5000), data: { code: 'X', detail: 'y'.repeat(3000) } }, 4000);
  assert.ok(headPart.text.length <= 4000, `超长 head 最终长度 ${headPart.text.length} ≤4000`);
});

test('Hotfix3 R09 memory_detail viewId 参数转发与描述语义', async () => {
  const calls = [];
  const deps = {
    config: resolveConfig({ collaborativeEnabled: true }),
    client: {
      call: async (method, path, opts) => {
        calls.push({ method, path, body: opts.body });
        return { memoryId: 'm1', viewId: 'view-2', viewStatus: 'active', restart: false, versionStates: [] };
      },
      health: async () => null, status: () => ({}),
    },
    collector: { status: () => ({}), flush: async () => {}, currentTurnKey: () => 't1' },
    state: { sourceId: 'src', registered: true, coreIdentity: { restoreEpoch: 'e1' }, summary: () => ({}) },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  };
  const tools = buildTools(deps);
  const detail = tools.find((t) => t.name === 'memory_detail');
  assert.ok(detail.parameters.properties.viewId, 'memory_detail 参数含 viewId');
  assert.match(detail.description, /viewId/);
  assert.match(detail.description, /restart/);
  assert.match(detail.description, /从头重读/);
  const exec = { callId: 'r09', agent: { session: { id: 'c1' } } };
  await detail.execute({ memoryId: 'm1', viewId: 'view-1', textOffset: 500, sourceOffset: 50, versionOffset: 10 }, exec);
  assert.deepEqual(calls.at(-1), {
    method: 'POST', path: '/v1/memory/detail',
    body: { memoryId: 'm1', viewId: 'view-1', versionOffset: 10, textOffset: 500, sourceOffset: 50 },
  });
  await detail.execute({ memoryId: 'm1' }, exec);
  assert.equal('viewId' in calls.at(-1).body, false, '首次读取不带 viewId');

  const manage = tools.find((t) => t.name === 'memory_manage');
  // HF6 P1：稀有续页/映射细节移出常驻描述，改由动态回执 opIdMapping/
  // continuation/guidance 携带（见下方 deferred render 断言）；描述只留
  // 何时用+做什么+核心约束。evidence_not_ingested 仍在回执 groups/guidance。
  assert.doesNotMatch(manage.description, /request_order_index|deflate_base64url/);
  assert.match(manage.description, /deferred/);
  assert.ok(manage.description.length <= 260, `memory_manage 描述瘦身 ${manage.description.length}`);

  // 真实 render 路径（args 透传）极端 deferred 预算内
  const c = deferredCase(20, escOpId, escBatchId,
    (i) => (i % 3 === 0 ? 'evidence_not_ingested' : 'batch_deferred_not_committed'));
  const [part] = manage.output.render(
    { batchId: escBatchId, operations: c.operations },
    { ok: true, status: 'ok', message: '', data: c.data });
  assertDeferred(part, c, 'manage tool render');
  assert.match(part.text, /opIdMapping/, '极端映射说明由动态回执携带');
  assert.match(part.text, /evidence_not_ingested/, '待摄入原因在回执分组中保留');
});
