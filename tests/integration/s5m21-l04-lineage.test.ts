// S5-M2.1 M2.1-L04：来源血缘（Evidence Lineage）。
// 断言：原始事件→记忆版本→召回记录→工具返回→派生内容的关系可追溯；同一原始证据不重复计为独立证据；
// 来源确定性可标记；非法循环与无界遍历被阻止；无法确定的血缘保持未知。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import {
  recordVersionLink,
  linksFrom,
  linksTo,
  addProvenanceEdge,
  provenanceFrom,
  provenanceTo,
  traceProvenance,
  derivedFromRecall,
  type ProvNodeKind,
} from '../../src/core/lineage';
import { evidenceSummary } from '../../src/core/evidence-identity';
import { eventClass } from '../../src/core/source-class';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';

const NOW = Date.UTC(2026, 11, 13, 4, 0, 0);
const SRC = 'l04-src';
const CONV = 'conv-l04';

function withCore(fn: (c: Core) => void): void {
  const c = openCore(tempRoot('umcm-l04-'));
  c.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  try {
    fn(c);
  } finally {
    c.close();
    removeRoot(c.root);
  }
}

function ingest(c: Core, items: { key: string; text: string; actor?: string; kind?: string; occurredAtMs?: number }[]): number[] {
  const r = ingestBatch(
    c.db,
    c.store,
    parseBatch(
      batch(SRC, CONV, [
        ...items.map((e) =>
          envelope(SRC, CONV, {
            eventKey: e.key,
            text: e.text,
            actor: (e.actor ?? 'human') as never,
            kind: (e.kind ?? 'user_message') as never,
            phase: 'visible',
            occurredAtMs: e.occurredAtMs,
          }),
        ),
      ]),
    ),
  );
  return r.committed.map((x) => x.eventId as number);
}

function createMemory(c: Core, opts: { operationId: string; subjectKey: string; text: string; eventId: number }): { memoryId: string; revision: number } {
  const receipt = applyMemoryUpdate(
    c.db,
    c.store,
    parseMemoryUpdateRequest({
      operationId: opts.operationId,
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: opts.subjectKey,
      kind: 'fact',
      text: opts.text,
      userAuthorized: true,
      evidenceRefs: [{ eventId: opts.eventId, quote: opts.text, role: 'direct' }],
    }),
    { owner: true, nowMs: NOW },
  );
  assert.ok(receipt.memoryId, '创建必须返回 memoryId');
  return { memoryId: receipt.memoryId, revision: receipt.revision ?? 1 };
}

test('L04-01 原始事件→记忆版本的来源关系可追溯', () => {
  withCore((c) => {
    const [e] = ingest(c, [{ key: 'k1', text: '我住在杭州' }]);
    const m = createMemory(c, { operationId: 'op-01', subjectKey: 'city', text: '我住在杭州', eventId: e! });
    const summary = evidenceSummary(c.db, m.memoryId, m.revision);
    assert.equal(summary.total, 1);
    assert.equal(summary.identities[0].eventId, e);
    assert.equal(summary.identities[0].role, 'direct');
    const rows = c.db.all<{ event_id: number; role: string }>(
      'SELECT event_id, role FROM memory_sources WHERE memory_id=? AND revision=?',
      m.memoryId, m.revision,
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event_id, e);
  });
});

test('L04-02 版本间关系（修订/派生）可双向追溯', () => {
  withCore((c) => {
    const [e] = ingest(c, [{ key: 'k2', text: '我住在杭州' }]);
    const m = createMemory(c, { operationId: 'op-02', subjectKey: 'city', text: '我住在杭州', eventId: e! });
    // 版本链接必须指向真实存在的记忆版本：先按生产路径修订出 revision 2。
    // HF8-01：实质修订须携当轮真人新证据（旧版证据不继承），先摄入确认事件。
    const [e2] = ingest(c, [{ key: 'k2b', text: '我住在杭州，已经确认了' }]);
    const revised = applyMemoryUpdate(
      c.db,
      c.store,
      parseMemoryUpdateRequest({
        operationId: 'op-02b',
        sourceId: SRC,
        action: 'revise',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'city',
        kind: 'fact',
        text: '我住在杭州（已确认）',
        userAuthorized: true,
        targetId: m.memoryId,
        expectedRevision: m.revision,
        evidenceRefs: [{ eventId: e2!, quote: '我住在杭州，已经确认了', role: 'direct' }],
        restoreEpoch: c.store.restoreEpoch(),
      }),
      { owner: true, nowMs: NOW + 1 },
    );
    const nextRevision = revised.revision ?? m.revision + 1;
    assert.equal(nextRevision, m.revision + 1, '修订必须产生下一个版本');
    // 显式登记同一条版本关系（幂等 upsert），验证双向可追溯。
    recordVersionLink(c.db, {
      from: { memoryId: m.memoryId, revision: m.revision },
      to: { memoryId: m.memoryId, revision: nextRevision },
      linkKind: 'revises',
      createdBy: 'test',
      nowMs: NOW + 2,
    });
    assert.equal(linksFrom(c.db, { memoryId: m.memoryId, revision: m.revision }).length, 1);
    assert.equal(linksTo(c.db, { memoryId: m.memoryId, revision: nextRevision }).length, 1);
  });
});

test('L04-03 召回计划→事件→工具返回→派生内容的边可登记与查询', () => {
  withCore((c) => {
    addProvenanceEdge(c.db, { fromKind: 'recall_plan', fromId: 'plan-1', toKind: 'event', toId: '101', relation: 'recalledInto', planId: 'plan-1', eventId: null, nowMs: NOW });
    addProvenanceEdge(c.db, { fromKind: 'event', fromId: '101', toKind: 'tool_return', toId: 'tr-1', relation: 'wasGeneratedBy', nowMs: NOW });
    addProvenanceEdge(c.db, { fromKind: 'tool_return', fromId: 'tr-1', toKind: 'derived_content', toId: 'dc-1', relation: 'wasDerivedFrom', certainty: 'unknown', nowMs: NOW });
    assert.equal(provenanceFrom(c.db, 'recall_plan', 'plan-1').length, 1);
    assert.equal(provenanceTo(c.db, 'tool_return', 'tr-1').length, 1);
    const trace = traceProvenance(c.db, 'recall_plan', 'plan-1');
    assert.equal(trace.nodes.length, 4);
    assert.equal(trace.edges.length, 3);
    assert.equal(trace.truncated, false);
    assert.equal(trace.cyclesDetected, 0);
  });
});

test('L04-04 自引用边被拒绝（非法循环入口）', () => {
  withCore((c) => {
    assert.throws(
      () => addProvenanceEdge(c.db, { fromKind: 'event', fromId: '1', toKind: 'event', toId: '1', relation: 'used', nowMs: NOW }),
      /provenance_self_reference/,
    );
  });
});

test('L04-05 循环血缘不会导致死循环，且被计数', () => {
  withCore((c) => {
    addProvenanceEdge(c.db, { fromKind: 'event', fromId: 'a', toKind: 'event', toId: 'b', relation: 'wasDerivedFrom', nowMs: NOW });
    addProvenanceEdge(c.db, { fromKind: 'event', fromId: 'b', toKind: 'event', toId: 'c', relation: 'wasDerivedFrom', nowMs: NOW });
    addProvenanceEdge(c.db, { fromKind: 'event', fromId: 'c', toKind: 'event', toId: 'a', relation: 'wasDerivedFrom', nowMs: NOW });
    const trace = traceProvenance(c.db, 'event', 'a', { maxDepth: 16 });
    assert.equal(trace.truncated, false);
    assert.ok(trace.cyclesDetected >= 1, '指回已访问节点的边必须被计数');
    assert.equal(trace.nodes.length, 3, '已访问节点不重复展开');
  });
});

test('L04-06 遍历受深度上限约束并如实标记 truncated', () => {
  withCore((c) => {
    for (let i = 0; i < 12; i += 1) {
      addProvenanceEdge(c.db, {
        fromKind: 'event',
        fromId: `n${i}`,
        toKind: 'event',
        toId: `n${i + 1}`,
        relation: 'wasDerivedFrom',
        nowMs: NOW + i,
      });
    }
    const trace = traceProvenance(c.db, 'event', 'n0', { maxDepth: 3 });
    assert.equal(trace.truncated, true);
    assert.equal(trace.truncatedReason, 'max_depth');
    assert.equal(trace.nodes.length, 4);
  });
});

test('L04-07 遍历受节点数量与边数量预算约束', () => {
  withCore((c) => {
    for (let i = 0; i < 30; i += 1) {
      addProvenanceEdge(c.db, { fromKind: 'event', fromId: 'root', toKind: 'event', toId: `leaf-${i}`, relation: 'used', nowMs: NOW + i });
    }
    const byNodes = traceProvenance(c.db, 'event', 'root', { maxNodes: 5 });
    assert.equal(byNodes.truncated, true);
    assert.equal(byNodes.truncatedReason, 'max_nodes');
    assert.ok(byNodes.nodes.length <= 5);
    const byEdges = traceProvenance(c.db, 'event', 'root', { maxEdges: 4 });
    assert.equal(byEdges.truncated, true);
    assert.equal(byEdges.truncatedReason, 'max_edges');
    assert.ok(byEdges.edges.length <= 4);
  });
});

test('L04-08 遍历按层批量查询，不随节点数线性增长', () => {
  withCore((c) => {
    for (let i = 0; i < 20; i += 1) {
      addProvenanceEdge(c.db, { fromKind: 'event', fromId: 'root', toKind: 'event', toId: `l1-${i}`, relation: 'used', nowMs: NOW + i });
      addProvenanceEdge(c.db, { fromKind: 'event', fromId: `l1-${i}`, toKind: 'event', toId: `l2-${i}`, relation: 'used', nowMs: NOW + i });
    }
    const trace = traceProvenance(c.db, 'event', 'root', { maxDepth: 2, maxNodes: 100, maxEdges: 100 });
    assert.equal(trace.nodes.length, 41);
    assert.ok(trace.queries <= 2, `每层只应一次查询，实际 ${trace.queries}`);
  });
});

test('L04-09 同一原始证据不得重复计为独立证据', () => {
  withCore((c) => {
    const text = '我的生日是 1990 年 5 月 1 日';
    const [a] = ingest(c, [{ key: 'dup-a', text, occurredAtMs: NOW }]);
    // 同一来源内容重复导入：内容哈希与发生时间相同 → 重复
    const [b] = ingest(c, [{ key: 'dup-b', text, occurredAtMs: NOW }]);
    const m = createMemory(c, { operationId: 'op-09', subjectKey: 'birthday', text, eventId: a! });
    c.db.run('INSERT INTO memory_sources(memory_id,revision,event_id,role) VALUES(?,?,?,?)', m.memoryId, m.revision, b, 'direct');
    const summary = evidenceSummary(c.db, m.memoryId, m.revision);
    assert.equal(summary.total, 2);
    assert.equal(summary.independent, 1, '同一原始证据只计一次独立证据');
    assert.equal(summary.duplicateEventIds.length, 1);
  });
});

test('L04-10 来源确定性可标记且不被遍历升级', () => {
  withCore((c) => {
    addProvenanceEdge(c.db, { fromKind: 'event', fromId: 'x', toKind: 'derived_content', toId: 'y', relation: 'wasDerivedFrom', certainty: 'unknown', nowMs: NOW });
    const edges = provenanceFrom(c.db, 'event', 'x');
    assert.equal(edges.length, 1);
    assert.equal(edges[0].certainty, 'unknown');
    const trace = traceProvenance(c.db, 'event', 'x');
    assert.equal(trace.edges[0].certainty, 'unknown', '遍历不得把未知升级为已确认');
  });
});

test('L04-11 没有登记边不等于已验证独立（保持未知）', () => {
  withCore((c) => {
    const [e] = ingest(c, [{ key: 'k11', text: '我养了一只猫' }]);
    const cls = eventClass(c.db, e!);
    assert.ok(cls !== undefined);
    assert.equal(derivedFromRecall(c.db, e!).derived, false);
    assert.equal(cls.certainty, 'unknown', '无派生证据不等于已验证独立');
    assert.equal(cls.independentOfRecall, true, '但不得被当作已知派生');
  });
});

test('L04-12 助手改写不自动推断血缘（无法确定保持未知）', () => {
  withCore((c) => {
    const [e] = ingest(c, [{ key: 'k12', text: '助手转述：用户说他住在杭州', actor: 'assistant', kind: 'assistant_message' }]);
    assert.equal(derivedFromRecall(c.db, e!).derived, false);
    const cls = eventClass(c.db, e!);
    assert.ok(cls !== undefined);
    assert.equal(cls.originKind, 'assistant_reply');
    assert.equal(cls.extractEligible, false);
    const edges = provenanceFrom(c.db, 'event', String(e));
    assert.equal(edges.length, 0, '不得凭语义推断补写血缘');
  });
});

test('L04-13 召回派生事件的血缘边指向具体计划', () => {
  withCore((c) => {
    const [e] = ingest(c, [{ key: 'k13', text: '宿主回放内容' }]);
    c.db.run(
      `INSERT INTO recall_plans(plan_id,source_id,conversation_id,turn_key,request_key,mode,block_sha256,
         memory_revision,budget,estimated_tokens,token_estimate,status,visibility_state,created_ms)
       VALUES('plan-13',?,?,'t1','rk-13','tool',?,1,100,10,'estimated','planned','unknown',?)`,
      SRC, CONV, createHash('sha256').update('b').digest('hex'), NOW,
    );
    addProvenanceEdge(c.db, { fromKind: 'recall_plan', fromId: 'plan-13', toKind: 'event', toId: String(e), relation: 'recalledInto', planId: 'plan-13', nowMs: NOW });
    const derived = derivedFromRecall(c.db, e!);
    assert.equal(derived.derived, true);
    assert.deepEqual(derived.planIds, ['plan-13']);
    const trace = traceProvenance(c.db, 'recall_plan', 'plan-13');
    assert.equal(trace.edges.length, 1);
    assert.equal(trace.edges[0].relation, 'recalledInto');
  });
});

test('L04-14 遍历方向可切换（to 方向同样有界）', () => {
  withCore((c) => {
    addProvenanceEdge(c.db, { fromKind: 'event', fromId: 'p', toKind: 'event', toId: 'q', relation: 'used', nowMs: NOW });
    const back = traceProvenance(c.db, 'event', 'q', { direction: 'to' });
    assert.equal(back.nodes.length, 2);
    assert.equal(back.edges[0].fromId, 'p');
    const kinds: ProvNodeKind[] = ['event'];
    assert.deepEqual(kinds, ['event']);
  });
});
