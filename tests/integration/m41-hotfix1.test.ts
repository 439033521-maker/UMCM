import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, startTestServer, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import {
  applyCollaborativeBatchSafe, collaborativeDetail, collaborativeEvidenceView, collaborativeReceiptPage,
  type LegacyEvidenceViewResult,
} from '../../src/core/collaborative';
import { getMemory } from '../../src/core/memory';

const SRC = 'm41h1-src';
const CONV = 'c1';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};

function seed(core: Core, events: { key: string; text: string; actor?: string }[], conv = CONV): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, conv, events.map((e) =>
    envelope(SRC, conv, { eventKey: e.key, text: e.text, actor: (e.actor ?? 'human') as 'human' })))));
  return r.committed.map((c) => c.eventId as number);
}

function manage(core: Core, batchId: string, operations: unknown[], ctx: { onCommitted?: (ids: string[]) => void } = {}) {
  return applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC, restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON, ctx);
}

function createOp(opId: string, subject: string, text: string, eventId: number, quote: string) {
  return {
    opId, action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: subject,
    text, reason: 'explicit', evidenceRefs: [{ eventId, quote, role: 'direct' }],
  };
}
function deferredOp(opId: string, subject: string) {
  return {
    opId, action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: subject,
    text: '待摄入事实', reason: 'pending', evidenceRefs: [{ eventId: 99999, quote: '待摄入', role: 'direct' }],
  };
}
function counts(core: Core) {
  const n = (sql: string) => core.db.get<{ n: number }>(sql)?.n ?? -1;
  return {
    memories: n('SELECT COUNT(*) n FROM memories'),
    revisions: n('SELECT COUNT(*) n FROM memory_revisions'),
    sources: n('SELECT COUNT(*) n FROM memory_sources'),
    mutations: n("SELECT COUNT(*) n FROM mutations WHERE action='memory.manage'"),
    states: n('SELECT COUNT(*) n FROM memory_version_states'),
  };
}

test('Hotfix1 R01 deferred 在批首/批中/批尾：整批回滚且逐项结果与最终状态一致', () => {
  for (const pos of [0, 1, 2]) {
    const root = tempRoot(); const core = openCore(root);
    try {
      const [e1, e2] = seed(core, [
        { key: 'k1', text: '我叫林小岚' }, { key: 'k2', text: '我住在上海' },
      ]);
      // 先建一条已有记忆，供版本变更随批回滚核对
      const pre = manage(core, 'b-pre', [createOp('p1', 'city', '用户住在上海', e2, '我住在上海')]);
      const cityId = pre.results[0].memoryId as string;
      const before = counts(core);
      const ops: unknown[] = [
        createOp('o1', 'name', '用户叫林小岚', e1, '我叫林小岚'),
        {
          opId: 'o2', action: 'supersede', targetId: cityId, expectedRevision: 1, scope: 'global', scopeId: '*',
          text: '用户住在杭州', reason: 'moved', evidenceRefs: [{ eventId: e1, quote: '我叫林小岚', role: 'direct' }],
        },
        createOp('o3', 'job', '用户做插画', e1, '我叫林小岚'),
      ];
      ops.splice(pos, 0, deferredOp('od', 'later'));
      let notified = 0;
      const res = manage(core, 'b-def', ops, { onCommitted: () => { notified += 1; } });
      assert.equal(res.committed, false, `pos=${pos}`);
      assert.equal(notified, 0, '回滚不得发提交通知');
      assert.deepEqual(counts(core), before, '回滚后各表计数不变');
      assert.equal(getMemory(core.db, cityId)?.revision, 1, '版本变更已回滚');
      assert.equal(getMemory(core.db, cityId)?.text, '用户住在上海');
      for (const r of res.results) {
        assert.equal(r.outcome, 'deferred', `${r.opId} 不得展示 applied/noop/review`);
        assert.equal(r.memoryId, undefined, `${r.opId} 不得带回滚定位`);
        assert.equal(r.revision, undefined);
        assert.equal(r.state, undefined);
        if (r.opId === 'od') assert.equal(r.reason, 'evidence_not_ingested');
        else assert.equal(r.reason, 'batch_deferred_not_committed');
      }
      // 补齐证据同 batchId 重提成功，通知恰一次；重启语义下重放不重复
      const [e3] = seed(core, [{ key: 'k3', text: '待摄入事实的证据' }]);
      const retryOps = ops.map((o) => ((o as { opId: string }).opId === 'od'
        ? createOp('od', 'later', '待摄入事实', e3, '待摄入事实的证据') : o));
      const retry = manage(core, 'b-def', retryOps, { onCommitted: () => { notified += 1; } });
      assert.equal(retry.committed, true);
      assert.equal(notified, 1, '提交后才通知');
      assert.ok(retry.results.every((r) => r.outcome === 'applied'));
      const replay = manage(core, 'b-def', retryOps);
      assert.equal(replay.replayed, true);
      assert.equal(counts(core).memories, before.memories + 3, '重放不重复建记忆');
    } finally { core.close(); removeRoot(root); }
  }
});

test('Hotfix1 R02 回执续页：20 项累计无遗漏/重复，未提交批次无回执', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '批量证据原文' }]);
    const ops = Array.from({ length: 20 }, (_, i) =>
      createOp(`op-${i}-${'x'.repeat(40)}`, `subj-${i}`, `事实 ${i}`, e1, '批量证据原文'));
    const res = manage(core, 'b20', ops);
    assert.equal(res.totalResults, 20);
    assert.equal(res.hasMore, false);
    const seen: string[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const page = collaborativeReceiptPage(core.db, core.store,
        { batchId: 'b20', sourceId: SRC, offset, limit: 7 }, ON);
      assert.equal(page.totalResults, 20);
      assert.equal(page.offset, offset);
      for (const r of page.results) {
        seen.push(r.opId);
        assert.equal(r.outcome, 'applied');
        assert.ok(r.memoryId !== undefined && getMemory(core.db, r.memoryId) !== undefined, '定位真实存在');
        assert.equal(r.state, 'active');
      }
      offset = page.nextOffset;
    }
    assert.equal(seen.length, 20);
    assert.equal(new Set(seen).size, 20, '续页无重复');
    assert.deepEqual(seen, ops.map((o) => o.opId), '续页顺序完整');
    // deferred 未提交批次没有回执
    manage(core, 'b-uncommitted', [deferredOp('o1', 'later')]);
    assert.throws(
      () => collaborativeReceiptPage(core.db, core.store, { batchId: 'b-uncommitted', sourceId: SRC }, ON),
      /回执不存在/,
    );
    // 关闭时续页拒绝
    assert.throws(
      () => collaborativeReceiptPage(core.db, core.store, { batchId: 'b20', sourceId: SRC },
        { enabled: false, scopes: [], operations: [] }),
      /未由所有者开启/,
    );
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix1 R02 详情长正文与长版本历史可续读', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '长正文证据' }]);
    const longText = `事实${'长'.repeat(1200)}`;
    const created = manage(core, 'b-long', [createOp('o1', 'long', '长正文事实', e1, '长正文证据')]);
    const id = created.results[0].memoryId as string;
    // 正式正文上限 500；合成长正文模拟其他正式路径的历史长文本，验证续读不丢字。
    core.db.run('UPDATE memories SET text=? WHERE id=?', longText, id);
    let text = '';
    let textOffset: number | null = 0;
    while (textOffset !== null) {
      const d = collaborativeDetail(core.db, core.store, id, Date.now(), { textOffset });
      text += d.text as string;
      textOffset = d.nextTextOffset as number | null;
    }
    assert.equal(text, longText, '正文续读累计完整');
    // 制造多版本后分页核对
    for (let rev = 1; rev <= 3; rev += 1) {
      manage(core, `b-rev-${rev}`, [{
        opId: 'o1', action: 'supersede', targetId: id, expectedRevision: rev, scope: 'global', scopeId: '*',
        text: `版本 ${rev + 1}`, reason: 'change', evidenceRefs: [{ eventId: e1, quote: '长正文证据', role: 'direct' }],
      }]);
    }
    const revs: number[] = [];
    let vOffset: number | null = 0;
    while (vOffset !== null) {
      const d = collaborativeDetail(core.db, core.store, id, Date.now(), { versionOffset: vOffset, versionLimit: 2 });
      assert.equal(d.versionStatesTotal, 4);
      for (const s of d.versionStates as { revision: number }[]) revs.push(s.revision);
      vOffset = d.nextVersionOffset as number | null;
    }
    assert.deepEqual(revs, [1, 2, 3, 4]);
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix1 R02 证据列表分页连续且身份完整', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    seed(core, Array.from({ length: 15 }, (_, i) => ({ key: `k${i}`, text: `真人证据 ${i} ${'长'.repeat(80)}` })));
    const ids: number[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const view: LegacyEvidenceViewResult = collaborativeEvidenceView(core.db, core.store,
        { conversationId: CONV, sourceId: SRC, limit: 6, offset });
      assert.equal(view.total, 15);
      assert.equal(view.offset, offset);
      for (const item of view.items) {
        ids.push(item.eventId);
        assert.ok(item.eventKey.length > 0 && item.sourceId === SRC);
      }
      offset = view.nextOffset;
    }
    assert.equal(ids.length, 15);
    assert.equal(new Set(ids).size, 15);
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix1 R04 治理护栏：pending 不绕过、跨主题同文、user_confirmed、证据作用域', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '用户住在上海' }, { key: 'k2', text: '用户住在上海。' },
    ]);
    const created = manage(core, 'b1', [createOp('o1', 'city', '用户住在上海', e1, '用户住在上海')]);
    const id = created.results[0].memoryId as string;
    // 同主题标点差异同文 → noop 且追加证据（正式 identical 语义）
    const noop = manage(core, 'b2', [createOp('o1', 'city', '用户住在上海。', e2, '用户住在上海。')]);
    assert.equal(noop.results[0].outcome, 'noop');
    assert.ok((noop.results[0].independentEvidence ?? 0) >= 2, '新证据已追加入组');
    // 跨主题同文不建第二条 active
    const cross = manage(core, 'b3', [createOp('o1', 'residence', '用户住在上海', e1, '用户住在上海')]);
    assert.equal(cross.results[0].outcome, 'review');
    assert.equal(cross.results[0].memoryId, id);
    assert.equal(counts(core).memories, 1);
    // pending review 行不被 create 直接激活
    core.db.run(
      `INSERT INTO memories(id,scope,scope_id,kind,subject_key,text,keywords_json,status,evidence,revision,
         pinned,auto_recall,authority,source_required,created_ms,updated_ms)
       VALUES('pending-1','global','*','fact','pending_subject','待确认事实','[]','review','supported',1,0,0,'inferred',1,1,1)`,
    );
    const bypass = manage(core, 'b4', [createOp('o1', 'pending_subject', '待确认事实', e1, '用户住在上海')]);
    assert.equal(bypass.results[0].outcome, 'review');
    assert.equal(bypass.results[0].reason, 'pending_review_exists_not_activated');
    assert.equal(getMemory(core.db, 'pending-1')?.status, 'review');
    // user_confirmed 目标不被模型 correct/retire 覆盖
    core.db.run("UPDATE memories SET authority='user_confirmed' WHERE id=?", id);
    const correct = manage(core, 'b5', [{
      opId: 'o1', action: 'correct', targetId: id, expectedRevision: 1, scope: 'global', scopeId: '*',
      text: '用户住在杭州', reason: 'x', evidenceRefs: [{ eventId: e1, quote: '用户住在上海', role: 'correction' }],
    }]);
    assert.equal(correct.results[0].outcome, 'rejected');
    assert.equal(correct.results[0].reason, 'user_confirmed_protected');
    assert.equal(getMemory(core.db, id)?.text, '用户住在上海');
    const retire = manage(core, 'b6', [{
      opId: 'o1', action: 'retire', targetId: id, expectedRevision: 1, scope: 'global', scopeId: '*',
      reason: 'x', evidenceRefs: [],
    }]);
    assert.equal(retire.results[0].outcome, 'rejected');
    assert.equal(getMemory(core.db, id)?.status, 'active');
    // 证据作用域：A 会话证据不能在 B 会话作用域建记忆
    const [eb] = seed(core, [{ key: 'kb', text: 'B 会话消息' }], 'c2');
    assert.ok(eb > 0);
    const convScope = JSON.stringify([SRC, 'c2']);
    assert.throws(() => manage(core, 'b7', [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'conversation', scopeId: convScope,
      subjectKey: 'cross', text: '跨会话事实', reason: 'x',
      evidenceRefs: [{ eventId: e1, quote: '用户住在上海', role: 'direct' }],
    }]), /不属于目标会话/);
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix1 R04 consolidate 计数对齐：重申计独立、纯 support 拒绝、correct 继承区间、retire 历史可见', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: '我平时做插画' },
      { key: 'k2', text: '我平时做插画' },
      { key: 'k3', text: '我也接商稿' },
    ]);
    // 同正文不同事件（重申）计两条独立
    const ok = manage(core, 'b1', [{
      opId: 'o1', action: 'consolidate', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'work',
      text: '用户从事插画', reason: 'two statements',
      evidenceRefs: [
        { eventId: e1, quote: '我平时做插画', role: 'direct' },
        { eventId: e2, quote: '我平时做插画', role: 'support' },
      ],
    }]);
    assert.equal(ok.results[0].outcome, 'applied');
    assert.ok((ok.results[0].independentEvidence ?? 0) >= 2);
    // 纯 support 不生成 supported active
    const supportOnly = manage(core, 'b2', [{
      opId: 'o1', action: 'consolidate', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'work2',
      text: '用户接商稿', reason: 'support only',
      evidenceRefs: [
        { eventId: e3, quote: '我也接商稿', role: 'support' },
        { eventId: e1, quote: '我平时做插画', role: 'support' },
      ],
    }]);
    assert.equal(supportOnly.results[0].outcome, 'rejected');
    assert.equal(supportOnly.results[0].reason, 'consolidate_needs_human_direct_evidence');
    // correct 继承 factFrom/factTo
    const created = manage(core, 'b3', [{
      ...createOp('o1', 'city', '用户住在上海', e1, '我平时做插画'),
      validFromMs: 1000, validToMs: 9000,
    }]);
    const id = created.results[0].memoryId as string;
    const corrected = manage(core, 'b4', [{
      opId: 'o1', action: 'correct', targetId: id, expectedRevision: 1, scope: 'global', scopeId: '*',
      text: '用户住在杭州', reason: 'fix', evidenceRefs: [{ eventId: e3, quote: '我也接商稿', role: 'correction' }],
    }]);
    assert.equal(corrected.results[0].outcome, 'applied');
    const detail = collaborativeDetail(core.db, core.store, id);
    const states = detail.versionStates as { revision: number; factFromMs: number | null; factToMs: number | null }[];
    assert.equal(states[1].factFromMs, 1000);
    assert.equal(states[1].factToMs, 9000, 'correct 不丢弃已知失效时间');
    // retire 后历史状态为 historical 而非 retracted
    const retired = manage(core, 'b5', [{
      opId: 'o1', action: 'retire', targetId: id, expectedRevision: 2, scope: 'global', scopeId: '*',
      reason: 'stop', evidenceRefs: [],
    }]);
    assert.equal(retired.results[0].outcome, 'applied');
    const after = collaborativeDetail(core.db, core.store, id);
    const afterStates = after.versionStates as { revision: number; factStatus: string }[];
    assert.equal(afterStates[1].factStatus, 'historical');
    assert.equal(getMemory(core.db, id)?.status, 'expired');
  } finally { core.close(); removeRoot(root); }
});

test('Hotfix1 R03 当前证据只认宿主可信关联，历史不替代当前', () => {
  const root = tempRoot(); const core = openCore(root);
  try {
    const [h1, h2] = seed(core, [
      { key: 'h1', text: '历史真人消息' }, { key: 'h2', text: '当轮真人消息' },
    ]);
    const [other] = seed(core, [{ key: 'o1', text: '其他会话消息' }], 'c2');
    // 无关联：最新历史也不冒充当前
    const none = collaborativeEvidenceView(core.db, core.store, { conversationId: CONV, sourceId: SRC });
    assert.equal(none.currentEvidence, null);
    assert.equal(none.currentStatus, 'unavailable');
    assert.ok(none.items.every((i) => i.current === false));
    assert.ok(none.items.some((i) => i.eventId === h2), '历史证据仍按历史身份展示');
    assert.equal(none.items.some((i) => i.eventId === other), false, '指定会话时不枚举其他会话真人原文');
    assert.equal(none.restoreEpoch, core.store.restoreEpoch());
    // 可信关联当轮（非最新顺序推定：关联 h1 时 current=h1）
    const confirmed = collaborativeEvidenceView(core.db, core.store, {
      conversationId: CONV, sourceId: SRC, currentEventId: h1, restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(confirmed.currentStatus, 'confirmed');
    assert.equal(confirmed.currentEvidence?.eventId, h1);
    assert.equal(confirmed.items[0].eventId, h1, '当前证据优先');
    // 会话切换：其他会话事件不能声明为本会话当前
    const switched = collaborativeEvidenceView(core.db, core.store, {
      conversationId: CONV, sourceId: SRC, currentEventId: other, restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(switched.currentEvidence, null);
    assert.equal(switched.currentStatus, 'unavailable');
    // 未摄入/不存在的 currentEventId 不声明当前
    const missing = collaborativeEvidenceView(core.db, core.store, {
      conversationId: CONV, sourceId: SRC, currentEventId: 99999, restoreEpoch: core.store.restoreEpoch(),
    });
    assert.equal(missing.currentStatus, 'unavailable');
    // 代次不符拒绝（恢复后旧映射不得使用）
    assert.throws(() => collaborativeEvidenceView(core.db, core.store, {
      conversationId: CONV, sourceId: SRC, currentEventId: h2, restoreEpoch: 'stale-epoch',
    }), /代次|EPOCH/);
  } finally { core.close(); removeRoot(root); }
});


test('Hotfix1 R03 协作关闭时 capabilities 如实报告且证据/详情入口拒绝', async () => {
  const root = tempRoot();
  const srv = await startTestServer(root);
  try {
    const headers = {
      authorization: `Bearer ${srv.secrets.adapterToken}`,
      'content-type': 'application/json',
    };
    const caps = await fetch(`${srv.base}/v1/memory/capabilities`, { headers });
    assert.equal(caps.status, 200);
    const capsBody = await caps.json() as { data: { enabled: boolean } };
    assert.equal(capsBody.data.enabled, false, '默认关闭不得报告可用');
    for (const [path, body] of [
      ['/v1/memory/evidence', { conversationId: CONV, sourceId: SRC }],
      ['/v1/memory/detail', { memoryId: 'missing' }],
      ['/v1/memory/manage/receipt', { batchId: 'b', sourceId: SRC }],
    ] as const) {
      const res = await fetch(`${srv.base}${path}`, {
        method: 'POST', headers, body: JSON.stringify(body),
      });
      assert.equal(res.status, 401, `${path} 关闭时拒绝`);
      const parsed = await res.json() as { error: { code: string } };
      assert.equal(parsed.error.code, 'UNAUTHORIZED');
    }
  } finally {
    await srv.stop();
    removeRoot(root);
  }
});
