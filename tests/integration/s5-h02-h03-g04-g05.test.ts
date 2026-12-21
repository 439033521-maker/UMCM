import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, startTestServer, call, registerTestSource } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { PlanCache, planWithCache, validatePlan } from '../../src/core/context';
import { parseContextRequest } from '../../src/contracts/context';

/**
 * H02 独立反例 G04（未来生效记忆未触发计划失效）
 * 与 H03 独立反例 G05（普通 Adapter 借无关真人消息读取已遗忘原文）。
 */

const SRC = 'h02-src';

test('G04：未来生效记忆到达 valid_from 后，旧计划必须失效并重建召回', () => {
  const root = tempRoot('umcm-g04-');
  const core = openCore(root);
  try {
    core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
    const T0 = 1_800_000_000_000;
    const r = ingestBatch(
      core.db,
      core.store,
      parseBatch(
        batch(SRC, 'c1', [envelope(SRC, 'c1', { eventKey: 'k1', text: '未来记忆来源事件', occurredAtMs: T0 })]),
      ),
    );
    const eventId = r.committed[0].eventId as number;
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'g04-create',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'g04-future',
        kind: 'fact',
        text: '未来生效的记忆内容 G04',
        validFromMs: T0 + 5000,
        evidenceRefs: [{ eventId, quote: '未来记忆来源事件', role: 'direct' }],
        userAuthorized: true,
      }),
      { owner: true },
    );

    let clock = T0;
    const cache = new PlanCache(10, 60_000, () => clock);
    const req = parseContextRequest({
      sourceId: SRC,
      conversationId: 'c1',
      turnKey: 't1',
      requestKey: 'r1',
      mode: 'tool',
      userText: '请告诉我未来生效的记忆内容 G04',
      visibleMemoryIds: [],
    });
    const plan = planWithCache(core.db, core.store, cache, req, clock);
    assert.equal(
      plan.blocks.some((b) => b.text.includes('G04')),
      false,
      '尚未生效的记忆不得进入计划',
    );

    // 时间推进到 valid_from 之后：旧计划必须失效
    clock = T0 + 6000;
    let expired = false;
    try {
      validatePlan(cache, { sourceId: SRC, conversationId: 'c1', requestKey: 'r1', mode: 'tool', planId: plan.planId, memoryRevision: plan.memoryRevision }, core.store.memoryRevision());
    } catch (err) {
      expired = (err as { code?: string }).code === 'PLAN_EXPIRED';
    }
    assert.equal(expired, true, '未来记忆生效后旧计划必须失效（PLAN_EXPIRED）');

    // 重新计划必须召回该记忆
    const replan = planWithCache(core.db, core.store, cache, { ...req, requestKey: 'r2' }, clock);
    assert.equal(
      replan.blocks.some((b) => b.text.includes('G04')),
      true,
      '重建计划必须召回已生效的记忆',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('G05：普通 Adapter 不得借无关真人消息读取已遗忘原文', async () => {
  const root = tempRoot('umcm-g05-');
  const s = await startTestServer(root);
  try {
    const adapter = s.secrets.adapterToken;
    const owner = s.secrets.ownerToken;
    await registerTestSource(s.base, adapter, SRC);
    const CONV = 'c-g05';

    const ing1 = await call(
      s.base,
      adapter,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'secret', text: '被遗忘的原文内容 G05', actor: 'human' as const })]),
    );
    const eventId = ing1.json.data.committed[0].eventId as number;

    const created = await call(s.base, owner, 'POST', '/v1/memory/update', {
      operationId: 'g05-create',
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'g05-subject',
      kind: 'fact',
      text: '被遗忘的原文内容 G05',
      evidenceRefs: [{ eventId, quote: '被遗忘的原文内容 G05', role: 'direct' }],
      userAuthorized: true,
    });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    const memoryId = created.json.data.memoryId as string;

    const forgotten = await call(s.base, owner, 'POST', '/v1/memory/update', {
      operationId: 'g05-forget',
      sourceId: SRC,
      action: 'forget',
      scope: 'global',
      scopeId: '*',
      targetId: memoryId,
      expectedRevision: 1,
      userAuthorized: true,
    });
    assert.equal(forgotten.status, 200, JSON.stringify(forgotten.json));

    // 之后出现一条与查阅无关的真人消息
    await call(
      s.base,
      adapter,
      'POST',
      '/v1/events',
      batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'unrelated', text: '今天天气不错', actor: 'human' as const })]),
    );

    const read = await call(s.base, adapter, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'secret', eventId },
      mode: 'text',
      explicitUserHistoryRequest: true,
      explicitAuthorization: { sourceId: SRC, conversationId: CONV, eventKey: 'unrelated' },
    });
    assert.notEqual(read.status, 200, '普通 Adapter 不得凭无关真人消息读取已遗忘原文');
    assert.ok(
      !JSON.stringify(read.json ?? {}).includes('被遗忘的原文内容 G05'),
      '响应不得泄露已遗忘原文',
    );

    // 伪造身份参数不得提权
    const forged = await call(s.base, adapter, 'POST', '/v1/history/read', {
      eventRef: { sourceId: SRC, conversationId: CONV, eventKey: 'secret', eventId },
      mode: 'text',
      explicitUserHistoryRequest: true,
      explicitAuthorization: { sourceId: 'other-source', conversationId: CONV, eventKey: 'unrelated' },
      actor: 'owner',
      explicit: true,
    });
    assert.notEqual(forged.status, 200, '伪造 sourceId/actor/explicit 不得提权');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});
