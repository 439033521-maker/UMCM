import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, startTestServer, call, registerTestSource } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../../src/core/extract';
import { ScriptedModelClient } from '../../src/runtime/model';
import { PlanCache, planWithCache, validatePlan } from '../../src/core/context';
import { parseContextRequest } from '../../src/contracts/context';
import { resolveControlScopeAmbiguity } from '../../src/core/controls';

/**
 * 补充施工单 G12–G15 独立反例。
 * 每个反例都在修复前证明缺陷存在，修复后必须通过。
 */

const SRC = 's6-src';

test('G12：released 控制对 release 之前建立的同主体记忆仍须抑制（HTTP memory.search）', async () => {
  const root = tempRoot('umcm-g12-');
  const s = await startTestServer(root);
  try {
    const adapter = s.secrets.adapterToken;
    const owner = s.secrets.ownerToken;
    await registerTestSource(s.base, adapter, SRC);
    const ing = await call(
      s.base,
      adapter,
      'POST',
      '/v1/events',
      batch(SRC, 'c1', [
        envelope(SRC, 'c1', { eventKey: 'k1', text: '我住在杭州 G12' }),
        envelope(SRC, 'c1', { eventKey: 'k2', text: '我之前住在上海 G12B' }),
      ]),
    );
    const [e1, e2] = (ing.json.data.committed as { eventId: number }[]).map((c) => c.eventId);
    const a = await call(s.base, owner, 'POST', '/v1/memory/update', {
      operationId: 'g12-create-a',
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'g12-city',
      kind: 'fact',
      text: '用户住在杭州 G12',
      evidenceRefs: [{ eventId: e1, quote: '我住在杭州 G12', role: 'direct' }],
      userAuthorized: true,
    });
    assert.equal(a.status, 200);
    // 另一条仍然 active 的记忆：不同主体键，但正文与被遗忘记忆相同（命中控制登记的原文选择器）
    const b = await call(s.base, owner, 'POST', '/v1/memory/update', {
      operationId: 'g12-create-b',
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'g12-city-dup',
      kind: 'fact',
      text: '用户住在杭州 G12',
      evidenceRefs: [{ eventId: e2, quote: '我之前住在上海 G12B', role: 'direct' }],
      userAuthorized: true,
    });
    assert.equal(b.status, 200);
    const forgotten = await call(s.base, owner, 'POST', '/v1/memory/update', {
      operationId: 'g12-forget',
      sourceId: SRC,
      action: 'forget',
      scope: 'global',
      scopeId: '*',
      targetId: a.json.data.memoryId as string,
      expectedRevision: 1,
      userAuthorized: true,
    });
    assert.equal(forgotten.status, 200);
    const controlId = forgotten.json.data.controlId as string;
    const released = await call(s.base, owner, 'POST', '/v1/memory/update', {
      operationId: 'g12-release',
      sourceId: SRC,
      action: 'release',
      scope: 'global',
      scopeId: '*',
      controlId,
      userAuthorized: true,
    });
    assert.equal(released.status, 200);

    const res = await call(s.base, adapter, 'POST', '/v1/memory/search', { query: '杭州 G12' });
    assert.equal(res.status, 200);
    assert.equal(
      res.json.data.items.length,
      0,
      'released 控制必须继续抑制 release 之前建立、命中其原文选择器的记忆（HTTP 入口不得退回 blocked-only 判断）',
    );
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

const EXTRACT_CFG: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, batchMinEvents: 1, idleMs: 0, maxAutoRetries: 1 };

function emptyModelOut(): string {
  return JSON.stringify({ version: 1, memories: [], tasks: [] });
}

test('G13：提取基线 existingMemories 不得包含被控制抑制的记忆（核对实际模型输入）', async () => {
  const root = tempRoot('umcm-g13-');
  const core = openCore(root);
  try {
    core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
    const r = ingestBatch(
      core.db,
      core.store,
      parseBatch(
        batch(SRC, 'c1', [
          envelope(SRC, 'c1', { eventKey: 'k1', text: '我住在杭州 G13' }),
          envelope(SRC, 'c1', { eventKey: 'k2', text: '我之前住在上海 G13B' }),
        ]),
      ),
    );
    const [e1, e2] = r.committed.map((c) => c.eventId as number);
    const a = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'g13-create-a',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'g13-city',
        kind: 'fact',
        text: '用户住在杭州 G13',
        evidenceRefs: [{ eventId: e1, quote: '我住在杭州 G13', role: 'direct' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'g13-create-b',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'g13-city-dup',
        kind: 'fact',
        text: '用户住在杭州 G13',
        evidenceRefs: [{ eventId: e2, quote: '我之前住在上海 G13B', role: 'direct' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const forgotten = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'g13-forget',
        sourceId: SRC,
        action: 'forget',
        scope: 'global',
        scopeId: '*',
        targetId: a.memoryId,
        expectedRevision: 1,
        userAuthorized: true,
      }),
      { owner: true },
    );
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'g13-release',
        sourceId: SRC,
        action: 'release',
        scope: 'global',
        scopeId: '*',
        controlId: forgotten.controlId,
        userAuthorized: true,
      }),
      { owner: true },
    );

    // 新事件触发提取；核对实际提交给模型的输入
    ingestBatch(
      core.db,
      core.store,
      parseBatch(batch(SRC, 'c1', [envelope(SRC, 'c1', { eventKey: 'k3', text: '今天天气不错 G13' })])),
    );
    const model = new ScriptedModelClient([emptyModelOut()]);
    const sched = new ExtractionScheduler(core.db, core.store, model, EXTRACT_CFG);
    const out = await sched.runNext();
    assert.equal(out?.state, 'done');
    assert.equal(model.calls.length, 1);
    const sent = JSON.stringify(model.calls[0]);
    assert.equal(
      sent.includes('用户住在杭州 G13'),
      false,
      '受控记忆不得进入提取模型上下文（released 控制对旧记忆的抑制必须覆盖提取基线）',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('G14：普通 Adapter 不得用 explicitUserHistoryRequest / includeNonAutoRecall 提权', async () => {
  const root = tempRoot('umcm-g14-');
  const s = await startTestServer(root);
  try {
    const adapter = s.secrets.adapterToken;
    const owner = s.secrets.ownerToken;
    await registerTestSource(s.base, adapter, SRC);
    const ing = await call(
      s.base,
      adapter,
      'POST',
      '/v1/events',
      batch(SRC, 'c1', [envelope(SRC, 'c1', { eventKey: 'k1', text: '我的秘密代号是 G14' })]),
    );
    const eventId = ing.json.data.committed[0].eventId as number;
    const created = await call(s.base, owner, 'POST', '/v1/memory/update', {
      operationId: 'g14-create',
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'g14-secret',
      kind: 'fact',
      text: '用户秘密代号 G14',
      autoRecall: false,
      evidenceRefs: [{ eventId, quote: '我的秘密代号是 G14', role: 'direct' }],
      userAuthorized: true,
    });
    assert.equal(created.status, 200);

    // 普通检索：非自动召回条目不得出现
    const plain = await call(s.base, adapter, 'POST', '/v1/memory/search', { query: '秘密代号 G14' });
    assert.equal(plain.status, 200);
    assert.equal(plain.json.data.items.length, 0, '普通检索不得返回非自动召回记忆');

    // 伪造布尔参数：不得提权
    for (const body of [
      { query: '秘密代号 G14', explicitUserHistoryRequest: true },
      { query: '秘密代号 G14', includeNonAutoRecall: true },
      { query: '秘密代号 G14', explicitUserHistoryRequest: true, includeNonAutoRecall: true },
    ]) {
      const res = await call(s.base, adapter, 'POST', '/v1/memory/search', body);
      const leaked = res.status === 200 && (res.json.data?.items ?? []).length > 0;
      assert.equal(leaked, false, `客户端布尔参数不得提权：${JSON.stringify(body)}`);
    }

    // 所有者管理查询仍可查阅
    const admin = await call(s.base, owner, 'POST', '/v1/memory/search', {
      query: '秘密代号 G14',
      includeNonAutoRecall: true,
    });
    assert.equal(admin.status, 200);
    assert.equal(admin.json.data.items.length, 1, '所有者管理查询必须仍能查阅非自动召回记忆');
  } finally {
    await s.stop();
    removeRoot(root);
  }
});

test('G15：解除歧义控制作用域必须推进记忆版本并使旧 ContextPlan 失效', () => {
  const root = tempRoot('umcm-g15-');
  const core = openCore(root);
  try {
    core.store.registerSource({ sourceId: SRC, host: 'h', profile: 'p', version: '1', capabilities: {} });
    const r = ingestBatch(
      core.db,
      core.store,
      parseBatch(batch(SRC, 'c1', [envelope(SRC, 'c1', { eventKey: 'k1', text: '我住在杭州 G15' })])),
    );
    const eventId = r.committed[0].eventId as number;
    const created = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'g15-create',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'g15-city',
        kind: 'fact',
        text: '用户住在杭州 G15',
        evidenceRefs: [{ eventId, quote: '我住在杭州 G15', role: 'direct' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const forgotten = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'g15-forget',
        sourceId: SRC,
        action: 'forget',
        scope: 'global',
        scopeId: '*',
        targetId: created.memoryId,
        expectedRevision: 1,
        userAuthorized: true,
      }),
      { owner: true },
    );
    const controlId = forgotten.controlId as string;
    // 模拟迁移产生的歧义作用域扩展（控制实际覆盖多个作用域）
    core.db.run(
      'INSERT INTO control_scope_expansions(control_id,scope,scope_id,reason,created_ms) VALUES(?,?,?,?,?)',
      controlId,
      'conversation',
      JSON.stringify([SRC, 'c1']),
      'ambiguous_control_scope',
      Date.now(),
    );

    const cache = new PlanCache(10, 60_000, () => 1_800_000_000_000);
    const req = parseContextRequest({
      sourceId: SRC,
      conversationId: 'c1',
      turnKey: 't1',
      requestKey: 'r1',
      mode: 'tool',
      userText: '我住在哪座城市 G15',
      visibleMemoryIds: [],
    });
    const plan = planWithCache(core.db, core.store, cache, req, 1_800_000_000_000);
    const revisionBefore = core.store.memoryRevision();

    resolveControlScopeAmbiguity(core.db, core.store, {
      controlId,
      scope: 'conversation',
      scopeId: JSON.stringify([SRC, 'c1']),
    });
    const revisionAfter = core.store.memoryRevision();
    assert.ok(revisionAfter > revisionBefore, '解除歧义作用域必须推进记忆版本');

    let expired = false;
    let stale = false;
    try {
      validatePlan(
        cache,
        {
          sourceId: SRC,
          conversationId: 'c1',
          requestKey: 'r1',
          mode: 'tool',
          planId: plan.planId,
          memoryRevision: plan.memoryRevision,
        },
        core.store.memoryRevision(),
      );
    } catch (err) {
      const code = (err as { code?: string }).code;
      expired = code === 'PLAN_EXPIRED';
      stale = code === 'PLAN_STALE';
    }
    assert.equal(expired || stale, true, '控制作用域变化后旧计划必须失效');

    // 幂等：重复解除不得再次推进版本
    const revisionIdempotent = core.store.memoryRevision();
    resolveControlScopeAmbiguity(core.db, core.store, {
      controlId,
      scope: 'conversation',
      scopeId: JSON.stringify([SRC, 'c1']),
    });
    assert.equal(core.store.memoryRevision(), revisionIdempotent, '幂等解除不得无意义推进版本');
  } finally {
    core.close();
    removeRoot(root);
  }
});
