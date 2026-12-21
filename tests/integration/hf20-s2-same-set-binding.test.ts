import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import type { CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyProjectWrite } from '../../src/core/task';
import { applyMemoryUpdate, getMemory } from '../../src/core/memory';
import { parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF20 S2：严格读与治理写事务复核使用完全相同的 strict any
 * 候选集合（exact subject ∪ exact full text）。HF19 跨类别竞态：
 * 读时 any 唯一、提交前注入另一类别候选、事务只复查命中类别
 * 仍写。修复后两 bindingCondition.mode 均按 any 并集复核，
 * scopeHint 不取消断言，同行双命中只计一次，截断/消失/抑制/
 * 快照变化按原合同，精确 ID 不被无关新增误拒。
 * 真实 HTTP + SQLite；owner 仅建夹具/注入并发（单独计数），
 * 受测写走 governance-write/v1 adapter 通道。
 */
const SRC = 'hf20-s2-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const SECRETS = { adapterToken: 'hf20-s2-adapter', ownerToken: 'hf20-s2-owner' };
let seq = 0;

function ingest(core: Core, conv: string, text: string): void {
  seq += 1;
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  ingestBatch(core.db, core.store, parseBatch(batch(SRC, conv, [
    envelope(SRC, conv, { eventKey: `k${seq}-${randomUUID()}`, text, occurredAtMs: 1000 * seq }),
  ])));
}

function seedFact(core: Core, scope: string, scopeId: string, subject: string,
  text: string, keywords: string[] = []): string {
  const r = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `hf20-s2-seed-${randomUUID()}`, sourceId: SRC, action: 'create',
    scope, scopeId, subjectKey: subject, kind: 'fact', text, keywords,
    userAuthorized: true,
  }), { owner: true });
  return r.memoryId as string;
}

async function start(root: string) {
  const core = openCore(root);
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const instanceId = randomUUID();
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs,
    logger: new Logger(paths.logsDir),
    runtime: {
      instanceId, pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0,
    },
    secrets: SECRETS, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    sourceBindings: { adapterSourceId: SRC },
    onStop: () => server.close(),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, token = SECRETS.adapterToken) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any, headers: res.headers };
  };
  return {
    core, instanceId, call,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      core.close();
    },
  };
}
type Harness = Awaited<ReturnType<typeof start>>;

function setupProject(h: Harness): string {
  h.core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  const proj = applyProjectWrite(h.core.db, h.core.store, {
    operationId: `hf20-s2-proj-${randomUUID()}`, sourceId: SRC,
    action: 'create', name: 'HF20S2项目',
  } as never, { owner: true });
  const projectId = (proj.receipt as any).projectId as string;
  ingest(h.core, 'conv-p1', '项目会话开场');
  ingest(h.core, 'conv-other', '未绑定会话开场');
  applyProjectWrite(h.core.db, h.core.store, {
    operationId: `hf20-s2-bind-${randomUUID()}`, sourceId: SRC,
    action: 'bind', projectId,
    conversation: { sourceId: SRC, conversationId: 'conv-p1' },
    userAuthorized: true,
  } as never, { owner: true });
  return projectId;
}

function strict(h: Harness, slot: string, opts: { scopeHint?: string | null; conv?: string } = {}) {
  return h.call('POST', '/v1/memory/identity-resolve/v1', {
    protocolVersion: 1, slot, mode: 'strict',
    ...(opts.scopeHint !== undefined ? { scopeHint: opts.scopeHint } : {}),
    callerContext: {
      sourceId: SRC, conversationId: opts.conv ?? 'conv-p1',
      epoch: h.core.store.restoreEpoch(),
    },
  });
}

function mutations(core: Core): number {
  return (core.db.get<{ n: number }>('SELECT COUNT(*) n FROM mutations') as any).n;
}

function targetAuthV2(h: Harness, targetId: string, action: 'revise' | 'forget',
  bindingCondition?: unknown, conv = 'conv-p1') {
  const row = getMemory(h.core.db, targetId);
  assert.ok(row, 'targetAuthorization 目标必须真实存在');
  return {
    version: 2, action, targetId: row.id, expectedRevision: row.revision,
    scope: row.scope, scopeId: row.scope_id, observedAuthority: row.authority,
    subjectKey: row.subject_key,
    ...(bindingCondition !== undefined ? { bindingCondition } : {}),
    restoreEpoch: h.core.store.restoreEpoch(),
    authorizationKind: 'explicit_human_turn',
    humanEventRef: { sourceId: SRC, conversationId: conv },
  };
}

function governanceWrite(h: Harness, request: unknown, targetAuthorization?: unknown,
  conv = 'conv-p1') {
  return h.call('POST', '/v1/memory/governance-write/v1', {
    protocolVersion: 1, operation: 'memory_update',
    expectedCoreInstanceId: h.instanceId,
    restoreEpoch: h.core.store.restoreEpoch(),
    callerContext: { sourceId: SRC, conversationId: conv, epoch: h.core.store.restoreEpoch() },
    request,
    ...(targetAuthorization !== undefined ? { targetAuthorization } : {}),
  });
}

function forgetReq(operationId: string, row: { id: string; scope: string; scope_id: string; revision: number }) {
  return {
    operationId, sourceId: SRC, action: 'forget', scope: row.scope,
    scopeId: row.scope_id, targetId: row.id, expectedRevision: row.revision,
    userAuthorized: true,
  };
}

test('HF20 S2 capability：bindingAssertionSameSetV2 与 V2/strict 真实声明', async () => {
  const root = tempRoot('umcm-hf20-s2-caps-');
  const h = await start(root);
  try {
    setupProject(h);
    const caps = await h.call('GET', '/v1/memory/capabilities');
    assert.equal(caps.json.data.identityResolveV1.strict, true);
    assert.equal(caps.json.data.governanceWriteV1.bindingAssertionV2, true);
    assert.equal(caps.json.data.governanceWriteV1.bindingAssertionSameSetV2, true);
  } finally {
    await h.close();
    removeRoot(root);
  }
});

test('HF20 S2 V20-04 跨类别竞态双向 + 同类 V4：事务 any 复核拒绝零写', async () => {
  const root = tempRoot('umcm-hf20-s2-cross-');
  const h = await start(root);
  try {
    setupProject(h);
    // 方向一（原 S2）：先 exact_text 唯一，后注入 exact_subject 候选。
    const a = seedFact(h.core, 'global', '*', '原作息', '用户每天九点读书');
    let read = await strict(h, '每天九点读书');
    assert.equal(read.json.data.status, 'unique');
    assert.equal(read.json.data.matchKind, 'exact_text');
    assert.equal(read.json.data.target.id, a);
    const aTa = targetAuthV2(h, a, 'forget',
      { mode: 'exact_text_unique', slot: '每天九点读书', scopeHint: null });
    const b = seedFact(h.core, 'global', '*', '每天九点读书', '用户平时喜欢听音乐');
    read = await strict(h, '每天九点读书');
    assert.equal(read.json.data.status, 'ambiguous');
    assert.equal(read.json.data.candidateCount, 2);
    let before = mutations(h.core);
    let r = await governanceWrite(h, forgetReq('hf20-s2-cross-text-first', getMemory(h.core.db, a) as any), aTa);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.error.message, /target_ambiguous/);
    assert.equal(mutations(h.core), before, '受测请求零 mutation（owner 注入已单独计入 before）');
    assert.equal(getMemory(h.core.db, a)?.revision, 1, '原目标未被遗忘');
    assert.ok(getMemory(h.core.db, b), '注入候选未受影响');

    // 方向二：先 exact_subject 唯一，后注入 exact_text 候选。
    const c = seedFact(h.core, 'global', '*', '读书时间', '用户每天九点读书');
    read = await strict(h, '读书时间');
    assert.equal(read.json.data.status, 'unique');
    assert.equal(read.json.data.matchKind, 'exact_subject');
    assert.equal(read.json.data.target.id, c);
    const cTa = targetAuthV2(h, c, 'forget',
      { mode: 'exact_subject_unique', slot: '读书时间', scopeHint: null });
    const d = seedFact(h.core, 'global', '*', '音乐习惯', '读书时间');
    read = await strict(h, '读书时间');
    assert.equal(read.json.data.status, 'ambiguous');
    assert.equal(read.json.data.candidateCount, 2);
    before = mutations(h.core);
    r = await governanceWrite(h, forgetReq('hf20-s2-cross-subject-first', getMemory(h.core.db, c) as any), cTa);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.error.message, /target_ambiguous/);
    assert.equal(mutations(h.core), before);
    assert.equal(getMemory(h.core.db, c)?.revision, 1);
    assert.ok(getMemory(h.core.db, d));

    // 同类 V4：exact_text 后注入同正文候选，仍拒绝。
    const e = seedFact(h.core, 'global', '*', '晨跑习惯', '用户每天清晨跑步');
    assert.equal((await strict(h, '每天清晨跑步')).json.data.target.id, e);
    const eTa = targetAuthV2(h, e, 'forget',
      { mode: 'exact_text_unique', slot: '每天清晨跑步', scopeHint: null });
    seedFact(h.core, 'global', '*', '晨跑习惯乙', '用户每天清晨跑步');
    before = mutations(h.core);
    r = await governanceWrite(h, forgetReq('hf20-s2-v4', getMemory(h.core.db, e) as any), eTa);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.error.message, /target_ambiguous/);
    assert.equal(mutations(h.core), before);
    assert.ok(getMemory(h.core.db, e));
  } finally {
    await h.close();
    removeRoot(root);
  }
});

test('HF20 S2 V20-05 scopeHint 仍断言/双命中计一次/无关 scope 不误阻/精确 ID', async () => {
  const root = tempRoot('umcm-hf20-s2-scope-');
  const h = await start(root);
  try {
    const projectId = setupProject(h);
    // scopeHint=global 内跨类别竞态：断言不因有范围而失效。
    const a = seedFact(h.core, 'global', '*', '常住城市', '用户住在上海');
    let read = await strict(h, '常住城市', { scopeHint: 'global' });
    assert.equal(read.json.data.status, 'unique');
    assert.equal(read.json.data.matchKind, 'exact_subject');
    const aTa = targetAuthV2(h, a, 'forget',
      { mode: 'exact_subject_unique', slot: '常住城市', scopeHint: 'global' });
    seedFact(h.core, 'global', '*', '城市记录', '常住城市');
    read = await strict(h, '常住城市', { scopeHint: 'global' });
    assert.equal(read.json.data.status, 'ambiguous');
    let before = mutations(h.core);
    let r = await governanceWrite(h, forgetReq('hf20-s2-hint-race', getMemory(h.core.db, a) as any), aTa);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.error.message, /target_ambiguous/);
    assert.equal(mutations(h.core), before);
    assert.ok(getMemory(h.core.db, a));

    // 同一记录同命中两类只计一次：subject=slot 且 text=用户+slot。
    const dual = seedFact(h.core, 'global', '*', '每天八点冥想', '用户每天八点冥想');
    read = await strict(h, '每天八点冥想');
    assert.equal(read.json.data.status, 'unique');
    assert.equal(read.json.data.candidateCount, 1, '双命中只计一个候选');
    assert.equal(read.json.data.target.id, dual);
    const dualTa = targetAuthV2(h, dual, 'forget',
      { mode: 'exact_subject_unique', slot: '每天八点冥想', scopeHint: null });
    r = await governanceWrite(h, forgetReq('hf20-s2-dual', getMemory(h.core.db, dual) as any), dualTa);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(getMemory(h.core.db, dual), undefined);

    // 双命中记录以 exact_text_unique mode 声明同样合法（mode 不收窄集合）。
    const dual2 = seedFact(h.core, 'global', '*', '每天七点瑜伽', '用户每天七点瑜伽');
    const dual2Ta = targetAuthV2(h, dual2, 'forget',
      { mode: 'exact_text_unique', slot: '每天七点瑜伽', scopeHint: null });
    r = await governanceWrite(h, forgetReq('hf20-s2-dual2', getMemory(h.core.db, dual2) as any), dual2Ta);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(getMemory(h.core.db, dual2), undefined);

    // 无关 scope 候选不误阻：project 内同 subject + exact_text 候选，
    // scopeHint=global 时集合在 global 内唯一，合法执行。
    const g = seedFact(h.core, 'global', '*', '办公地点', '用户在南京办公');
    seedFact(h.core, 'project', projectId, '办公地点', '项目办公地点在苏州');
    seedFact(h.core, 'project', projectId, '地点记录', '办公地点');
    read = await strict(h, '办公地点', { scopeHint: 'global' });
    assert.equal(read.json.data.status, 'unique');
    assert.equal(read.json.data.target.id, g);
    const gTa = targetAuthV2(h, g, 'revise',
      { mode: 'exact_subject_unique', slot: '办公地点', scopeHint: 'global' });
    r = await governanceWrite(h, {
      operationId: 'hf20-s2-unrelated-scope', sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: g, expectedRevision: 1,
      pinned: true, userAuthorized: true,
    }, gTa);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(getMemory(h.core.db, g)?.pinned, 1);

    // 精确 ID（v1、无 bindingCondition）：无关同正文/同 subject 新增不误拒。
    const pinTarget = seedFact(h.core, 'global', '*', '阅读习惯', '用户喜欢晚间阅读');
    seedFact(h.core, 'global', '*', '阅读习惯乙', '用户喜欢晚间阅读');
    seedFact(h.core, 'global', '*', '晚间阅读', '用户喜欢听广播');
    const pinRow = getMemory(h.core.db, pinTarget) as any;
    const v1Ta = {
      version: 1, action: 'revise', targetId: pinTarget, expectedRevision: 1,
      scope: 'global', scopeId: '*', observedAuthority: pinRow.authority,
      subjectKey: pinRow.subject_key, restoreEpoch: h.core.store.restoreEpoch(),
      authorizationKind: 'explicit_human_turn',
      humanEventRef: { sourceId: SRC, conversationId: 'conv-p1' },
    };
    r = await governanceWrite(h, {
      operationId: 'hf20-s2-id-pin', sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: pinTarget, expectedRevision: 1,
      pinned: true, userAuthorized: true,
    }, v1Ta);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(getMemory(h.core.db, pinTarget)?.pinned, 1);
    void before;
  } finally {
    await h.close();
    removeRoot(root);
  }
});

test('HF20 S2 V20-05 截断/候选消失/抑制/快照变更按原合同', async () => {
  const root = tempRoot('umcm-hf20-s2-edge-');
  const h = await start(root);
  try {
    setupProject(h);
    // 候选消失：集合恢复唯一后提交时同集成立，合法执行。
    const a = seedFact(h.core, 'global', '*', '午休习惯', '用户每天十二点午休');
    const rival = seedFact(h.core, 'global', '*', '每天十二点午休', '用户中午听广播');
    assert.equal((await strict(h, '每天十二点午休')).json.data.status, 'ambiguous');
    const aTa = targetAuthV2(h, a, 'forget',
      { mode: 'exact_text_unique', slot: '每天十二点午休', scopeHint: null });
    applyMemoryUpdate(h.core.db, h.core.store, parseMemoryUpdateRequest({
      operationId: `hf20-s2-owner-forget-${randomUUID()}`, sourceId: SRC,
      action: 'forget', scope: 'global', scopeId: '*', targetId: rival,
      expectedRevision: 1, userAuthorized: true,
    }), { owner: true });
    assert.equal((await strict(h, '每天十二点午休')).json.data.status, 'unique');
    let r = await governanceWrite(h, forgetReq('hf20-s2-rival-gone', getMemory(h.core.db, a) as any), aTa);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(getMemory(h.core.db, a), undefined);

    // 目标消失：读后 owner 删除，受测写拒绝零写。
    const gone = seedFact(h.core, 'global', '*', '茶饮习惯', '用户每天下午三点喝茶');
    const goneRow = getMemory(h.core.db, gone) as any;
    const goneTa = targetAuthV2(h, gone, 'forget',
      { mode: 'exact_text_unique', slot: '每天下午三点喝茶', scopeHint: null });
    applyMemoryUpdate(h.core.db, h.core.store, parseMemoryUpdateRequest({
      operationId: `hf20-s2-owner-forget2-${randomUUID()}`, sourceId: SRC,
      action: 'forget', scope: 'global', scopeId: '*', targetId: gone,
      expectedRevision: 1, userAuthorized: true,
    }), { owner: true });
    let before = mutations(h.core);
    r = await governanceWrite(h, forgetReq('hf20-s2-target-gone', goneRow), goneTa);
    assert.ok(r.status >= 400, JSON.stringify(r.json));
    assert.equal(mutations(h.core), before);

    // 抑制：竞态候选被 blocked 控制抑制时不计入集合，唯一成立可写；
    // 抑制解除（控制行删除模拟恢复残留清理）后同一集合 ambiguous 拒绝。
    const s = seedFact(h.core, 'global', '*', '游泳习惯', '用户每周六游泳');
    const suppressed = seedFact(h.core, 'global', '*', '每周六游泳', '用户周六听音乐');
    assert.equal((await strict(h, '每周六游泳')).json.data.status, 'ambiguous');
    h.core.db.run(
      `INSERT INTO memory_controls(id,scope,scope_id,subject_key,aliases_json,
         cutoff_event_id,cutoff_occurred_ms,created_ms,state)
       VALUES('hf20-s2-ctl','global','*','每周六游泳','[]',0,0,?,'blocked')`,
      Date.now());
    const sRead = await strict(h, '每周六游泳');
    assert.equal(sRead.json.data.status, 'unique', JSON.stringify(sRead.json));
    assert.equal(sRead.json.data.target.id, s);
    const sTa = targetAuthV2(h, s, 'revise',
      { mode: 'exact_text_unique', slot: '每周六游泳', scopeHint: null });
    r = await governanceWrite(h, {
      operationId: 'hf20-s2-suppressed-pin', sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: s, expectedRevision: 1,
      pinned: true, userAuthorized: true,
    }, sTa);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(getMemory(h.core.db, s)?.pinned, 1);
    assert.ok(getMemory(h.core.db, suppressed), '被抑制行本身未被受测写改动');
    h.core.db.run("DELETE FROM memory_controls WHERE id='hf20-s2-ctl'");
    assert.equal((await strict(h, '每周六游泳')).json.data.status, 'ambiguous');
    const sTa2 = targetAuthV2(h, s, 'forget',
      { mode: 'exact_text_unique', slot: '每周六游泳', scopeHint: null });
    before = mutations(h.core);
    r = await governanceWrite(h, forgetReq('hf20-s2-unsuppressed', getMemory(h.core.db, s) as any), sTa2);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.error.message, /target_ambiguous/);
    assert.equal(mutations(h.core), before);
    assert.ok(getMemory(h.core.db, s));

    // 快照变更：subjectKey/authority 与真实行不符一律拒绝零写。
    const snap = seedFact(h.core, 'global', '*', '快照目标', '用户每天十点睡觉');
    const snapRow = getMemory(h.core.db, snap) as any;
    for (const [label, mutate] of [
      ['subject', (ta: any) => { ta.subjectKey = '别的主题'; }],
      ['authority', (ta: any) => { ta.observedAuthority = 'inferred'; }],
      ['revision', (ta: any) => { ta.expectedRevision = 99; }],
    ] as const) {
      const ta = targetAuthV2(h, snap, 'forget',
        { mode: 'exact_subject_unique', slot: '快照目标', scopeHint: null });
      mutate(ta);
      before = mutations(h.core);
      r = await governanceWrite(h, forgetReq(`hf20-s2-snap-${label}`, snapRow), ta);
      assert.ok(r.status >= 400, `${label}: ${JSON.stringify(r.json)}`);
      assert.equal(mutations(h.core), before, label);
      assert.ok(getMemory(h.core.db, snap), label);
    }

    // 截断：原始命中达 RAW_LIMIT 时 unavailable，事务拒绝不以首条冒充唯一。
    const truncTarget = seedFact(h.core, 'global', '*', '散步目标', '用户每天十点散步');
    for (let i = 0; i < 52; i += 1) {
      seedFact(h.core, 'global', '*', `散步${i}`, '用户每天十点散步');
    }
    const truncRead = await strict(h, '每天十点散步');
    assert.equal(truncRead.json.data.status, 'unavailable');
    const truncTa = targetAuthV2(h, truncTarget, 'forget',
      { mode: 'exact_text_unique', slot: '每天十点散步', scopeHint: null });
    before = mutations(h.core);
    r = await governanceWrite(h,
      forgetReq('hf20-s2-truncated', getMemory(h.core.db, truncTarget) as any), truncTa);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.error.message, /target_verification_unavailable/);
    assert.equal(mutations(h.core), before);
    assert.ok(getMemory(h.core.db, truncTarget));
  } finally {
    await h.close();
    removeRoot(root);
  }
});
