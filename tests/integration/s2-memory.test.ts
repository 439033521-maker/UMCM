import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate, commitCandidates, getMemory, listControls, memoryView } from '../../src/core/memory';
import { memorySearch } from '../../src/core/retrieve';
import { parseMemoryUpdateRequest, type MemoryCandidate } from '../../src/contracts/memory';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 's2-mem';
const CONV = 'c1';

function seed(core: Core, events: { key: string; text: string; actor?: string; occurredAtMs?: number }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        SRC,
        CONV,
        events.map((e) =>
          envelope(SRC, CONV, {
            eventKey: e.key,
            text: e.text,
            actor: (e.actor ?? 'human') as 'human',
            occurredAtMs: e.occurredAtMs,
          }),
        ),
      ),
    ),
  );
  return r.committed.map((c) => c.eventId as number);
}

function cand(over: Partial<MemoryCandidate> & { subjectKey: string; text: string; sources: MemoryCandidate['sources'] }): MemoryCandidate {
  return {
    action: 'create',
    kind: 'fact',
    scope: 'global',
    scopeId: '*',
    keywords: [],
    evidence: 'explicit',
    reason: 'test',
    ...over,
  };
}

test('M01 显式 create/revise：版本、来源与检索', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我以后都用简体中文回答' }]);
    const created = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op1',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'reply_language',
        kind: 'preference',
        text: '用户要求始终用简体中文回答',
        evidenceRefs: [{ eventId: e1, quote: '我以后都用简体中文回答', role: 'direct' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    assert.equal(created.replayed, false);
    assert.equal(created.revision, 1);
    const row = getMemory(core.db, created.memoryId as string);
    assert.ok(row);
    assert.equal(row?.authority, 'user_confirmed');
    assert.equal(row?.source_required, 1);

    // HF8-01 有意收紧：source_required=1 的实质正文修改无新证据明确
    // 缺证未提交，不得沿用上一 revision 来源冒充新主张支持（旧断言已证实错误）。
    assert.throws(
      () => applyMemoryUpdate(
        core.db,
        core.store,
        parseMemoryUpdateRequest({
          operationId: 'op2',
          sourceId: SRC,
          action: 'revise',
          scope: 'global',
          scopeId: '*',
          targetId: created.memoryId,
          expectedRevision: 1,
          text: '用户要求始终用简体中文回答，代码注释保留英文',
          userAuthorized: true,
        }),
        { owner: true },
      ),
      (err: unknown) => err instanceof UmcmError
        && err.detail === 'evidence_required_for_substantive_revision',
    );
    assert.equal(getMemory(core.db, created.memoryId as string)?.revision, 1);
    const revised = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op2',
        sourceId: SRC,
        action: 'revise',
        scope: 'global',
        scopeId: '*',
        targetId: created.memoryId,
        expectedRevision: 1,
        text: '用户要求始终用简体中文回答，代码注释保留英文',
        evidenceRefs: [{ eventId: e1, quote: '我以后都用简体中文回答', role: 'direct' }],
        restoreEpoch: core.store.restoreEpoch(),
        userAuthorized: true,
      }),
      { owner: true },
    );
    assert.equal(revised.revision, 2);
    const view = memoryView(core.db, getMemory(core.db, created.memoryId as string)!);
    assert.equal(view.revision, 2);
    assert.equal(view.sources.length, 1);
    assert.equal(view.sources[0]?.eventId, e1);

    const found = memorySearch(core.db, { query: '简体中文', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false }, { management: false, store: core.store });
    assert.equal(found.items.length, 1);
    assert.equal(found.items[0]?.memoryId, created.memoryId);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M01b 幂等：同 operationId 同内容重放，异内容 409', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: 'x' }]);
    const req = {
      operationId: 'op-idem',
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'k',
      kind: 'fact',
      text: '事实 A',
      userAuthorized: true,
    };
    const a = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest(req), { owner: true });
    const b = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest(req), { owner: true });
    assert.equal(b.replayed, true);
    assert.equal(b.memoryId, a.memoryId);
    assert.throws(
      () => applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({ ...req, text: '事实 B' }), { owner: true }),
      (err: unknown) => err instanceof UmcmError && err.code === 'OPERATION_CONFLICT',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('U07 幂等重放按当前 revision/存在性投影，不得复活旧回执状态', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: 'x' }]);
    const createReq = parseMemoryUpdateRequest({
      operationId: 'op-replay-create',
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey: 'replay',
      kind: 'fact',
      text: '事实 A',
      userAuthorized: true,
    });
    const created = applyMemoryUpdate(core.db, core.store, createReq, { owner: true });
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op-replay-revise',
        sourceId: SRC,
        action: 'revise',
        scope: 'global',
        scopeId: '*',
        targetId: created.memoryId,
        expectedRevision: 1,
        text: '事实 B',
        userAuthorized: true,
      }),
      { owner: true },
    );
    const replayed = applyMemoryUpdate(core.db, core.store, createReq, { owner: true });
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.revision, 2, '重放必须返回当前 revision');
    assert.equal(replayed.state, 'active');

    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op-replay-forget',
        sourceId: SRC,
        action: 'forget',
        scope: 'global',
        scopeId: '*',
        targetId: created.memoryId,
        expectedRevision: 2,
        userAuthorized: true,
      }),
      { owner: true },
    );
    const afterForget = applyMemoryUpdate(core.db, core.store, createReq, { owner: true });
    assert.equal(afterForget.replayed, true);
    assert.equal(afterForget.state, 'deleted', '删除后重放不得声称 active');
    assert.equal(afterForget.revision, null);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M02 敏感内容拒绝与未授权写入拒绝', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    seed(core, [{ key: 'k1', text: 'x' }]);
    assert.throws(
      () =>
        applyMemoryUpdate(
          core.db,
          core.store,
          parseMemoryUpdateRequest({
            operationId: 'op-secret',
            sourceId: SRC,
            action: 'create',
            scope: 'global',
            scopeId: '*',
            subjectKey: 'cred',
            kind: 'fact',
            text: '我的密码是 hunter2hunter2',
            userAuthorized: true,
          }),
          { owner: true },
        ),
      (err: unknown) => err instanceof UmcmError && err.code === 'INVALID_INPUT',
    );
    assert.throws(
      () =>
        applyMemoryUpdate(
          core.db,
          core.store,
          parseMemoryUpdateRequest({
            operationId: 'op-noauth',
            sourceId: SRC,
            action: 'create',
            scope: 'global',
            scopeId: '*',
            subjectKey: 'k',
            kind: 'fact',
            text: '事实',
            userAuthorized: false,
          }),
          { owner: false },
        ),
      (err: unknown) => err instanceof UmcmError && err.code === 'UNAUTHORIZED',
    );
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M03 自动候选：逐字证据、来源范围与 tentative 转 review', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我下个月开始负责支付网关项目' },
      { key: 'k2', text: '支付网关的负责人是我' },
    ]);
    const allowed = new Set([e1!, e2!]);
    const outcomes = commitCandidates(
      core.db,
      core.store,
      [
        cand({ subjectKey: 'project_owner', text: '用户负责支付网关项目', sources: [{ eventId: e1!, quote: '负责支付网关项目', role: 'direct' }] }),
        cand({ subjectKey: 'bad_quote', text: '编造', sources: [{ eventId: e1!, quote: '不存在的原文', role: 'direct' }] }),
        cand({ subjectKey: 'out_of_scope', text: '越界', sources: [{ eventId: 9999, quote: 'x', role: 'direct' }] }),
        cand({ subjectKey: 'guess', text: '也许喜欢咖啡', evidence: 'tentative', sources: [{ eventId: e2!, quote: '支付网关的负责人是我', role: 'support' }] }),
      ],
      { allowedEventIds: allowed },
    );
    assert.equal(outcomes[0]?.result, 'created');
    assert.equal(outcomes[1]?.result, 'rejected');
    assert.match(outcomes[1]?.reason ?? '', /quote_mismatch/);
    assert.equal(outcomes[2]?.result, 'rejected');
    assert.match(outcomes[2]?.reason ?? '', /source_out_of_scope/);
    assert.equal(outcomes[3]?.result, 'review');
    // review 条目不进入默认召回
    const found = memorySearch(core.db, { query: '咖啡', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false }, { management: false, store: core.store });
    assert.equal(found.items.length, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M04 冲突：同 key 异正文自动 create 落 review，不覆盖 active', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2] = seed(core, [
      { key: 'k1', text: '我住在杭州' },
      { key: 'k2', text: '我现在住在上海' },
    ]);
    const first = commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'city', text: '用户住在杭州', sources: [{ eventId: e1!, quote: '我住在杭州', role: 'direct' }] })],
      { allowedEventIds: new Set([e1!, e2!]) },
    );
    assert.equal(first[0]?.result, 'created');
    const second = commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'city', text: '用户住在上海', sources: [{ eventId: e2!, quote: '我现在住在上海', role: 'direct' }] })],
      { allowedEventIds: new Set([e1!, e2!]) },
    );
    assert.equal(second[0]?.result, 'review');
    assert.equal(second[0]?.reason, 'conflicting_active_key');
    const active = core.db.all<{ text: string }>("SELECT text FROM memories WHERE subject_key='city' AND status='active'");
    assert.equal(active.length, 1);
    assert.equal(active[0]?.text, '用户住在杭州');
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M05 forget：删除正文与 FTS、保留控制记录，普通检索不再返回', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1] = seed(core, [{ key: 'k1', text: '我的生日是 3 月 4 日' }]);
    const created = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op1',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'birthday',
        kind: 'fact',
        text: '用户生日是 3 月 4 日',
        evidenceRefs: [{ eventId: e1, quote: '我的生日是 3 月 4 日', role: 'direct' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const forgotten = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op2',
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
    assert.equal(forgotten.state, 'forgotten');
    assert.ok(forgotten.controlId);
    assert.equal(getMemory(core.db, created.memoryId as string), undefined);
    const controls = listControls(core.db, { limit: 10 });
    assert.equal(controls.items.length, 1);
    // 控制记录只含选择器，不含被删正文
    assert.equal(JSON.stringify(controls.items[0]).includes('3 月 4 日'), false);
    const found = memorySearch(core.db, { query: '生日', limit: 20, includeNonAutoRecall: false, explicitUserHistoryRequest: false }, { management: true, store: core.store });
    assert.equal(found.items.length, 0);
    // 源事件被撤销：普通历史检索不可见
    const ev = core.db.get<{ extract_error: string | null; auto_eligible: number }>('SELECT extract_error, auto_eligible FROM events WHERE id=?', e1);
    assert.match(ev?.extract_error ?? '', /^forget_control:/);
    assert.equal(ev?.auto_eligible, 0);
  } finally {
    core.close();
    removeRoot(root);
  }
});

test('M06/M07 防复活：blocked 阻断新证据；release 仅放行新事件 + 真人来源', () => {
  const root = tempRoot();
  const core = openCore(root);
  try {
    const [e1, e2, e3] = seed(core, [
      { key: 'k1', text: '我的生日是 3 月 4 日', occurredAtMs: 1_000 },
      { key: 'k2', text: '我的生日是 5 月 6 日', occurredAtMs: 2_000 },
      { key: 'k3', text: '我的生日是 5 月 6 日', occurredAtMs: 3_000 },
    ]);
    const created = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op1',
        sourceId: SRC,
        action: 'create',
        scope: 'global',
        scopeId: '*',
        subjectKey: 'birthday',
        kind: 'fact',
        text: '用户生日是 3 月 4 日',
        evidenceRefs: [{ eventId: e1, quote: '我的生日是 3 月 4 日', role: 'direct' }],
        userAuthorized: true,
      }),
      { owner: true },
    );
    const forgotten = applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op2',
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
    const allowed = new Set([e1!, e2!, e3!]);
    // 旧事件与 blocked 控制：即使有真人直接来源也不复活
    const blocked = commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'birthday', text: '用户生日是 5 月 6 日', sources: [{ eventId: e2!, quote: '我的生日是 5 月 6 日', role: 'direct' }] })],
      { allowedEventIds: allowed },
    );
    assert.equal(blocked[0]?.result, 'rejected');
    assert.match(blocked[0]?.reason ?? '', /control_blocked/);

    // release 后：新事件 + 真人来源可提交；旧事件仍被 cutoff 拦截
    applyMemoryUpdate(
      core.db,
      core.store,
      parseMemoryUpdateRequest({
        operationId: 'op3',
        sourceId: SRC,
        action: 'release',
        scope: 'global',
        scopeId: '*',
        controlId: forgotten.controlId,
        userAuthorized: true,
      }),
      { owner: true },
    );
    const old = commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'birthday', text: '用户生日是 5 月 6 日', sources: [{ eventId: e2!, quote: '我的生日是 5 月 6 日', role: 'direct' }] })],
      { allowedEventIds: allowed },
    );
    assert.equal(old[0]?.result, 'rejected');
    assert.match(old[0]?.reason ?? '', /control_cutoff/);
    // 遗忘之后才发生的新事件（id 与发生时间都晚于 cutoff）才允许重新提交
    const [e4] = seed(core, [{ key: 'k4', text: '我的生日是 5 月 6 日', occurredAtMs: Date.now() + 5_000 }]);
    const fresh = commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'birthday', text: '用户生日是 5 月 6 日', sources: [{ eventId: e4!, quote: '我的生日是 5 月 6 日', role: 'direct' }] })],
      { allowedEventIds: new Set([e4!]) },
    );
    assert.equal(fresh[0]?.result, 'created');
    // 无真人来源的 support 候选仍被拒绝
    const supportOnly = commitCandidates(
      core.db,
      core.store,
      [cand({ subjectKey: 'birthday_alt', text: 'x', evidence: 'supported', sources: [{ eventId: e3!, quote: '我的生日是 5 月 6 日', role: 'support' }] })],
      { allowedEventIds: allowed },
    );
    assert.equal(supportOnly[0]?.result, 'rejected');
  } finally {
    core.close();
    removeRoot(root);
  }
});
