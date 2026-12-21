import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import {
  parseMemoryUpdateRequest, parseSemanticTimeBinding, parseTargetAuthorization,
} from '../../src/contracts/memory';
import {
  parseSemanticTimeStatement, resolveSemanticTimeIdentity,
} from '../../src/core/identity-resolve';

/**
 * HF26 S2 Core 语义绑定：semantic_time_unique 类型化条件严格
 * 解析、候选并集（同谓词/旧值 ∪ 本人同槽额外陈述 ∪ 同
 * subjectKey）唯一性、治理写事务同集复查。室友/临时/否定
 * 记录不计入本人并集；不可见 scope 不泄露/不扩大绑定。
 */
const SRC = 'hf26-s2-core-src';
const CONV = 'conv-1';
const SEMANTIC = {
  subject: 'self' as const, predicate: '起床', oldMinutes: 390, subjectKey: 'wake_time',
};

function seed(core: Core, subject: string, text: string,
  scope = 'global', scopeId = '*'): string {
  const r = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `hf26-seed-${randomUUID()}`, sourceId: SRC, action: 'create',
    scope, scopeId, subjectKey: subject, kind: 'fact', text, keywords: [],
    userAuthorized: true,
  }), { owner: true });
  return r.memoryId as string;
}

let evidenceSeq = 0;
function humanEvidence(core: Core, text: string) {
  evidenceSeq += 1;
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, [
    envelope(SRC, CONV, {
      eventKey: `hf26-ev-${evidenceSeq}`, text, occurredAtMs: 5000 + evidenceSeq,
    }),
  ])));
  return {
    evidenceRefs: [{ eventId: r.committed[0]!.eventId, quote: text, role: 'correction' as const }],
    restoreEpoch: core.store.restoreEpoch(),
  };
}

function reviseWithBinding(core: Core, targetId: string, text: string) {
  const row = getMemory(core.db, targetId);
  assert.ok(row);
  const ta = parseTargetAuthorization({
    version: 2, action: 'revise', targetId: row.id,
    expectedRevision: row.revision, scope: row.scope, scopeId: row.scope_id,
    observedAuthority: row.authority, subjectKey: row.subject_key,
    bindingCondition: {
      mode: 'semantic_time_unique', slot: '我起床时间', scopeHint: null,
      semantic: SEMANTIC,
    },
    restoreEpoch: core.store.restoreEpoch(),
    authorizationKind: 'explicit_human_turn',
    humanEventRef: { sourceId: SRC, conversationId: CONV },
  });
  return applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `hf26-revise-${randomUUID()}`, sourceId: SRC, action: 'revise',
    scope: row.scope, scopeId: row.scope_id, targetId: row.id,
    expectedRevision: row.revision, text, userAuthorized: true,
    ...humanEvidence(core, '更正：我其实是早上七点起床，不是六点半。'),
  }), {
    owner: false,
    governance: {
      principal: 'adapter',
      caller: { sourceId: SRC, conversationId: CONV, trusted: true },
    },
    targetAuthorization: ta,
  });
}

test('HF26 S2 合同：semantic 条件严格解析，未知/错配一律拒绝', () => {
  assert.deepEqual(parseSemanticTimeBinding(SEMANTIC), SEMANTIC);
  assert.throws(() => parseSemanticTimeBinding({ ...SEMANTIC, predicate: '室友起床' }));
  assert.throws(() => parseSemanticTimeBinding({ ...SEMANTIC, oldMinutes: 1440 }));
  assert.throws(() => parseSemanticTimeBinding({ ...SEMANTIC, extra: 1 }));
  const base = {
    version: 2, action: 'revise', targetId: 't1', expectedRevision: 1,
    scope: 'global', scopeId: '*', observedAuthority: 'user_confirmed',
    subjectKey: 'wake_time', restoreEpoch: 'epoch-1',
    authorizationKind: 'explicit_human_turn',
  };
  const ok = parseTargetAuthorization({
    ...base,
    bindingCondition: {
      mode: 'semantic_time_unique', slot: '我起床时间', scopeHint: null, semantic: SEMANTIC,
    },
  });
  assert.equal(ok?.bindingCondition?.mode, 'semantic_time_unique');
  // slot 与 predicate 不一致、exact mode 携 semantic、v1 携条件均拒绝。
  assert.throws(() => parseTargetAuthorization({
    ...base,
    bindingCondition: {
      mode: 'semantic_time_unique', slot: '我睡觉时间', scopeHint: null, semantic: SEMANTIC,
    },
  }));
  assert.throws(() => parseTargetAuthorization({
    ...base,
    bindingCondition: {
      mode: 'exact_text_unique', slot: '用户习惯早上六点半起床。',
      scopeHint: null, semantic: SEMANTIC,
    },
  }));
  assert.throws(() => parseTargetAuthorization({
    ...base, version: 1,
    bindingCondition: {
      mode: 'semantic_time_unique', slot: '我起床时间', scopeHint: null, semantic: SEMANTIC,
    },
  }));
  // 存储正文解析与 Adapter 同口径。
  assert.equal(parseSemanticTimeStatement('用户习惯早上六点半起床。')?.minutes, 390);
  assert.equal(parseSemanticTimeStatement('用户的起床时间是早上六点半')?.predicate, '起床');
  assert.equal(parseSemanticTimeStatement('用户的室友习惯早上六点半起床。'), null);
  assert.equal(parseSemanticTimeStatement('用户习惯早上六点半起床，七点出门。'), null);
});

test('HF26 S2 候选并集：唯一/同语义/同 key 异文/额外陈述/室友不计入', () => {
  const root = tempRoot('umcm-hf26-s2-core-');
  const core = openCore(root);
  try {
    core.store.registerSource({
      sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {},
    });
    const wake = seed(core, 'wake_time', '用户习惯早上六点半起床。');
    // 室友/临时/否定记录不阻断本人唯一。
    seed(core, 'roommate_wake', '用户的室友习惯早上六点半起床。');
    seed(core, 'temp_wake', '用户今天早上六点半起床。');
    let r = resolveSemanticTimeIdentity(core.db, core.store, { semantic: SEMANTIC });
    assert.equal(r.status, 'unique');
    assert.equal(r.matchKind, 'semantic_time');
    assert.equal(r.target?.id, wake);
    // 本人同槽额外事实陈述计入并集 -> ambiguous。
    seed(core, 'wake_extra', '用户习惯早上六点半起床，七点出门。');
    r = resolveSemanticTimeIdentity(core.db, core.store, { semantic: SEMANTIC });
    assert.equal(r.status, 'ambiguous');
    assert.equal(r.candidateCount, 2);
  } finally {
    core.close();
    removeRoot(root);
  }

  const root2 = tempRoot('umcm-hf26-s2-core2-');
  const core2 = openCore(root2);
  try {
    core2.store.registerSource({
      sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {},
    });
    ingestBatch(core2.db, core2.store, parseBatch(batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'hf26-conv', text: '会话开始。', occurredAtMs: 1000 }),
    ])));
    const wake = seed(core2, 'wake_time', '用户习惯早上六点半起床。');
    // 同 key 不同正文（conversation）计入并集；scopeHint=global 收窄后唯一。
    seed(core2, 'wake_time', '用户习惯早上八点起床。',
      'conversation', JSON.stringify([SRC, CONV]));
    let r = resolveSemanticTimeIdentity(core2.db, core2.store, { semantic: SEMANTIC });
    assert.equal(r.status, 'ambiguous');
    r = resolveSemanticTimeIdentity(core2.db, core2.store, {
      semantic: SEMANTIC, scopeHint: 'global',
    });
    assert.equal(r.status, 'unique');
    assert.equal(r.target?.id, wake);
    // 不可见会话 caller：conversation 候选不泄露，global 唯一。
    r = resolveSemanticTimeIdentity(core2.db, core2.store, {
      semantic: SEMANTIC,
      governance: {
        principal: 'adapter',
        caller: { sourceId: SRC, conversationId: 'conv-other', trusted: true },
      },
    });
    assert.equal(r.status, 'unique');
    assert.equal(r.target?.id, wake);
  } finally {
    core2.close();
    removeRoot(root2);
  }
});

test('HF26 S2 事务复查：唯一时写入，竞态插入竞争候选零写拒绝', () => {
  const root = tempRoot('umcm-hf26-s2-tx-');
  const core = openCore(root);
  try {
    core.store.registerSource({
      sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {},
    });
    const wake = seed(core, 'wake_time', '用户习惯早上六点半起床。');
    const receipt = reviseWithBinding(core, wake, '用户习惯早上七点起床。');
    assert.equal(receipt.revision, 2);
    assert.equal(getMemory(core.db, wake)?.text, '用户习惯早上七点起床。');

    // 第二轮：读后插入同语义竞争候选，事务复查 ambiguous 零写。
    const sleep = seed(core, 'sleep_time', '用户通常晚上十点半睡觉');
    void sleep;
    const wake2 = seed(core, 'wake2_time', '用户每天早上五点半起床');
    const semantic2 = { ...SEMANTIC, oldMinutes: 330, subjectKey: 'wake2_time' };
    const before = resolveSemanticTimeIdentity(core.db, core.store, { semantic: semantic2 });
    assert.equal(before.status, 'unique');
    seed(core, 'wake2_dup', '用户习惯早上五点半起床。');
    const row = getMemory(core.db, wake2);
    assert.ok(row);
    const ta = parseTargetAuthorization({
      version: 2, action: 'revise', targetId: row.id,
      expectedRevision: row.revision, scope: row.scope, scopeId: row.scope_id,
      observedAuthority: row.authority, subjectKey: row.subject_key,
      bindingCondition: {
        mode: 'semantic_time_unique', slot: '我起床时间', scopeHint: null,
        semantic: semantic2,
      },
      restoreEpoch: core.store.restoreEpoch(),
      authorizationKind: 'explicit_human_turn',
      humanEventRef: { sourceId: SRC, conversationId: CONV },
    });
    const muts = (core.db.get<{ n: number }>('SELECT COUNT(*) n FROM mutations') as any).n;
    assert.throws(() => applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
      operationId: `hf26-race-${randomUUID()}`, sourceId: SRC, action: 'revise',
      scope: row.scope, scopeId: row.scope_id, targetId: row.id,
      expectedRevision: row.revision, text: '用户每天早上六点起床',
      userAuthorized: true,
      ...humanEvidence(core, '更正：我其实是早上六点起床，不是五点半。'),
    }), {
      owner: false,
      governance: {
        principal: 'adapter',
        caller: { sourceId: SRC, conversationId: CONV, trusted: true },
      },
      targetAuthorization: ta,
    }), /target_ambiguous/);
    assert.equal(getMemory(core.db, wake2)?.revision, 1);
    assert.equal(
      (core.db.get<{ n: number }>('SELECT COUNT(*) n FROM mutations') as any).n, muts);
  } finally {
    core.close();
    removeRoot(root);
  }
});
