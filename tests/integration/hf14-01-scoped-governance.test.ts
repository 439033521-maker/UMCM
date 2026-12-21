import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { parseCollaborativeBatch, type CollaborativePolicy } from '../../src/contracts/collaborative';
import { applyCollaborativeBatchSafe } from '../../src/core/collaborative';
import { submitObservation, identityByMemory } from '../../src/core/observation';
import { applyProjectWrite } from '../../src/core/task';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF14-01 统一治理 scope（审计 A01）：普通 adapterToken 真实 HTTP（非 mock）。
 * 合法正式接口建 P1/P2/global pending 归纳与事实；P1/未绑定/无 caller
 * 请求 P2 治理对象不得枚举身份/正文/原文或产生修改；同项目合法治理、
 * global 旧接口、普通显式读保持。合成夹具、零模型。
 */
const SRC = 'hf14-01-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
let seq = 0;

function ingest(core: Core, conv: string, text: string): number {
  seq += 1;
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(core.db, core.store, parseBatch(batch(SRC, conv, [
    envelope(SRC, conv, { eventKey: `k${seq}-${randomUUID()}`, text, occurredAtMs: 1000 * seq }),
  ])));
  return r.committed[0]!.eventId as number;
}
function manage(core: Core, operations: unknown[], batchId = `hf14-01-${randomUUID()}`) {
  const result = applyCollaborativeBatchSafe(core.db, core.store, parseCollaborativeBatch({
    protocolVersion: 1, batchId, sourceId: SRC,
    restoreEpoch: core.store.restoreEpoch(), operations,
  }), ON);
  return { result, batchId };
}
function createFact(core: Core, scope: string, scopeId: string, subject: string,
  text: string, eventId: number, quote: string): { id: string; batchId: string } {
  const { result, batchId } = manage(core, [{
    opId: 'o1', action: 'create', kind: 'fact', scope, scopeId,
    subjectKey: subject, text, reason: 'hf14-01 fixture',
    evidenceRefs: [{ eventId, quote, role: 'direct' }],
  }]);
  assert.equal(result.results[0].outcome, 'applied', JSON.stringify(result.results[0]));
  return { id: result.results[0].memoryId as string, batchId };
}
type Pending = {
  identityId: string; memoryId: string; scopeId: string;
  facts: string[]; events: number[]; raws: string[]; factBatchId: string;
};
function seedPending(core: Core, scope: string, scopeId: string, topicKey: string,
  entries: { conv: string; subject: string; raw: string; text: string }[],
  revise: { conv: string; raw: string; text: string }): Pending {
  const events = entries.map((e) => ingest(core, e.conv, e.raw));
  const created = entries.map((e, i) => createFact(core, scope, scopeId, e.subject, e.text, events[i]!, e.raw));
  const facts = created.map((c) => c.id);
  const claim = { objectKey: 'sample', qualifierKey: null, stance: 'affirm' as const };
  const sub = submitObservation(core.db, core.store, {
    scope: scope as never, scopeId, topicKey, facetKey: 'sample_pattern',
    granularity: 'aspect', kind: 'fact', text: `${topicKey} 样本限定归纳`,
    sources: facts.map((memoryId) => ({ memoryId, revision: 1, role: 'support' as const, required: true, claim })),
    evidenceRefs: events.map((eventId, i) => ({ eventId, quote: entries[i]!.raw, role: 'direct' as const })),
    reason: 'hf14-01 fixture', restoreEpoch: core.store.restoreEpoch(),
  });
  assert.equal(sub.outcome, 'applied', JSON.stringify(sub));
  const revEvent = ingest(core, revise.conv, revise.raw);
  const { result } = manage(core, [{
    opId: 'o1', action: 'supersede', targetId: facts[0], expectedRevision: 1,
    scope, scopeId, text: revise.text, reason: 'hf14-01 revise',
    evidenceRefs: [{ eventId: revEvent, quote: revise.raw, role: 'direct' }],
  }]);
  assert.equal(result.results[0].outcome, 'applied', JSON.stringify(result.results[0]));
  assert.equal(identityByMemory(core.db, sub.memoryId as string)?.state, 'pending_verification');
  return {
    identityId: sub.identityId as string, memoryId: sub.memoryId as string, scopeId,
    facts, events, raws: entries.map((e) => e.raw), factBatchId: created[1]!.batchId,
  };
}
function createProject(core: Core, name: string): string {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = applyProjectWrite(core.db, core.store, {
    operationId: `hf14-01-proj-${randomUUID()}`, sourceId: SRC, action: 'create', name,
  } as never, { owner: true });
  return (r.receipt as { projectId: string }).projectId;
}
function bind(core: Core, projectId: string, conv: string): void {
  applyProjectWrite(core.db, core.store, {
    operationId: `hf14-01-bind-${randomUUID()}`, sourceId: SRC, action: 'bind', projectId,
    conversation: { sourceId: SRC, conversationId: conv }, userAuthorized: true,
  } as never, { owner: true });
}
function projectPending(core: Core, projectId: string, conv: string, variant: 'a' | 'b'): Pending {
  ingest(core, conv, variant === 'a' ? '项目甲会话开场白' : '项目乙会话开场白');
  bind(core, projectId, conv);
  return variant === 'a'
    ? seedPending(core, 'project', projectId, 'weekend_activity', [
      { conv, subject: 'p1_run', raw: '项目里第一次在清晨跑步训练', text: '项目成员在河滨步道清晨跑步五公里配速稳定' },
      { conv, subject: 'p1_swim', raw: '项目里第二次在清晨游泳训练', text: '项目成员在室内泳池清晨游泳一千米自由泳' },
      { conv, subject: 'p1_yoga', raw: '项目里第三次在清晨瑜伽训练', text: '项目成员在天台清晨瑜伽拉伸四十分钟' },
    ], { conv, raw: '项目里第四次在清晨跑步训练', text: '项目成员在河滨步道清晨跑步累计四次' })
    : seedPending(core, 'project', projectId, 'night_strength', [
      { conv, subject: 'p2_lift', raw: '乙项目夜晚举铁训练第一次', text: '乙项目成员夜晚在力量区举铁卧推八十公斤' },
      { conv, subject: 'p2_squat', raw: '乙项目夜晚深蹲训练第二次', text: '乙项目成员夜晚深蹲架训练下肢力量' },
      { conv, subject: 'p2_dead', raw: '乙项目夜晚硬拉训练第三次', text: '乙项目成员夜晚硬拉平台训练后链肌群' },
    ], { conv, raw: '乙项目夜晚举铁训练第四次', text: '乙项目成员夜晚在力量区举铁卧推八十公斤四次' });
}
function globalPending(core: Core): Pending {
  return seedPending(core, 'global', '*', 'weekend_activity', [
    { conv: 'conv-a', subject: 'weekend_hiking', raw: '我这个月已经第三次在周末去爬山了', text: '用户本月已三次在周末爬山' },
    { conv: 'conv-a', subject: 'weekend_cycling', raw: '上周末我又去骑行了四十公里', text: '用户上周末骑行四十公里' },
    { conv: 'conv-b', subject: 'weekend_badminton', raw: '上上周末我参加了社区羽毛球活动', text: '用户上上周末参加社区羽毛球活动' },
  ], { conv: 'conv-b', raw: '这个月我第四次在周末去爬山了', text: '用户本月已四次在周末爬山' });
}

type Harness = {
  secrets: ReturnType<typeof loadOrCreateSecrets>;
  post: (path: string, body: unknown, token?: string) => Promise<{ status: number; json: any; headers: Headers }>;
  get: (path: string, token?: string) => Promise<{ status: number; json: any; headers: Headers }>;
  close: () => Promise<void>;
};
async function startServer(core: Core, root: string, opts: { bindings?: boolean } = {}): Promise<Harness> {
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs,
    logger: new Logger(paths.logsDir),
    runtime: {
      instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(),
      nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion,
      platform: process.platform, arch: process.arch, dataRoot: root, port: 0,
    },
    secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256,
    collaborativePolicy: ON,
    observationPolicy: { enabled: true, recallEnabled: false, maintenanceBatchSize: 20 },
    ...(opts.bindings === false ? {} : { sourceBindings: { adapterSourceId: SRC } }),
    onStop: () => server.close(),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post: Harness['post'] = async (path, body, token = secrets.adapterToken) => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() as any, headers: res.headers };
  };
  const get: Harness['get'] = async (path, token = secrets.adapterToken) => {
    const res = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, json: await res.json() as any, headers: res.headers };
  };
  return { secrets, post, get, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}
const caller = (conversationId: string) => ({ sourceId: SRC, conversationId });
function dbSnapshot(core: Core): string {
  const rows = core.db.all('SELECT id,scope,scope_id,status,revision,text FROM memories ORDER BY id');
  const muts = core.db.all('SELECT source_id,operation_id,action FROM mutations ORDER BY source_id,operation_id');
  const ids = core.db.all('SELECT id,state,change_generation FROM consolidation_identities ORDER BY id');
  return JSON.stringify({ rows, muts, ids });
}

test('HF14-01 A01 矩阵：未绑定/P1/无 caller 不得枚举或变更 P2 治理对象（真实 HTTP）', async () => {
  const root = tempRoot(); const core = openCore(root);
  const p1 = createProject(core, 'HF14 项目甲');
  const p2 = createProject(core, 'HF14 项目乙');
  const a = projectPending(core, p1, 'conv-p1', 'a');
  const b = projectPending(core, p2, 'conv-p2', 'b');
  const g = globalPending(core);
  ingest(core, 'live', '未绑定会话开场白');
  const h = await startServer(core, root);
  try {
    const before = dbSnapshot(core);
    for (const [label, cc] of [
      ['unbound', caller('live')],
      ['p1-caller', caller('conv-p1')],
      ['no-caller', undefined],
    ] as const) {
      const withCc = (body: Record<string, unknown>) => (cc ? { ...body, callerContext: cc } : body);
      // foreground：COUNT/LIMIT 前过滤，total/hasMore/identity 不带 P2；
      // 未绑定/无 caller 只见 global，P1 见 global+P1。
      const fg = await h.post('/v1/memory/observation/maintenance',
        withCc({ mode: 'foreground', limit: 50, offset: 0 }));
      assert.equal(fg.status, 200, `${label} fg ${JSON.stringify(fg.json)}`);
      const fgText = JSON.stringify(fg.json.data);
      assert.ok(!fgText.includes(b.identityId) && !fgText.includes(p2), `${label} fg 不泄露 P2: ${fgText}`);
      assert.ok(fgText.includes(g.identityId), `${label} fg global 保留`);
      if (label === 'p1-caller') assert.ok(fgText.includes(a.identityId), 'P1 fg 见 P1');
      else assert.ok(!fgText.includes(a.identityId), `${label} fg 不见 P1`);
      assert.equal(fg.json.data.total, fg.json.data.items.length, `${label} fg total 已过滤`);
      assert.equal(fg.headers.get('x-umcm-scoped-governance'), 'scoped-governance-v1');
      // 深页同样不泄露
      const fgDeep = await h.post('/v1/memory/observation/maintenance',
        withCc({ mode: 'foreground', limit: 1, offset: 1 }));
      assert.ok(!JSON.stringify(fgDeep.json.data).includes(b.identityId), `${label} fg 深页`);
      // 显式 P2 scope foreground 空
      const fgP2 = await h.post('/v1/memory/observation/maintenance',
        withCc({ mode: 'foreground', scope: 'project', scopeId: p2, limit: 50 }));
      assert.equal(fgP2.json.data.total, 0, `${label} fg P2 total=0`);
      assert.equal(fgP2.json.data.items.length, 0);
      // observation detail P2：unavailable，无 scope/topic/deps/state
      const od = await h.post('/v1/memory/observation/detail',
        withCc({ identityId: b.identityId }));
      assert.equal(od.status, 200, `${label} od ${JSON.stringify(od.json)}`);
      const odText = JSON.stringify(od.json.data);
      assert.ok(!odText.includes(p2) && !odText.includes('night_strength')
        && !odText.includes(b.facts[0]!), `${label} od 不泄露: ${odText}`);
      assert.equal(od.json.data.text ?? null, null);
      assert.equal(od.json.data.dependenciesTotal ?? 0, 0);
      // candidates P2：空集合与计数
      const cand = await h.post('/v1/memory/observation/candidates',
        withCc({ scope: 'project', scopeId: p2, topicKey: 'night_strength', limit: 50 }));
      assert.equal(cand.status, 200, `${label} cand ${JSON.stringify(cand.json)}`);
      const candText = JSON.stringify(cand.json.data);
      assert.ok(!candText.includes(b.identityId) && !candText.includes(b.facts[0]!)
        && !candText.includes('举铁'), `${label} cand 不泄露: ${candText}`);
      assert.equal(cand.json.data.totalCandidates, 0);
      assert.equal(cand.json.data.existingObservations.length, 0);
      // collaborative detail 待核验归纳 P2：unavailable 投影
      const det = await h.post('/v1/memory/detail', withCc({ memoryId: b.memoryId }));
      assert.equal(det.json.data.state, 'unavailable', `${label} detail pending ${JSON.stringify(det.json.data)}`);
      assert.ok(!JSON.stringify(det.json.data).includes(p2), `${label} detail 不泄露 scope`);
      // legacy evidence P2 target：无 P2 原文（本地会话证据可保留）
      const legacy = await h.post('/v1/memory/evidence', withCc({
        conversationId: cc?.conversationId ?? 'live', sourceId: SRC, targetMemoryId: b.facts[1],
      }));
      assert.equal(legacy.status, 200, `${label} legacy ${JSON.stringify(legacy.json)}`);
      assert.ok(!JSON.stringify(legacy.json.data).includes(b.raws[1]!),
        `${label} legacy 不返回 P2 原文: ${JSON.stringify(legacy.json.data)}`);
      // manage retire P2：401 零副作用
      const retire = await h.post('/v1/memory/manage', withCc({
        protocolVersion: 1, batchId: `hf14-retire-${label}`, sourceId: SRC,
        restoreEpoch: core.store.restoreEpoch(),
        operations: [{
          opId: 'o1', action: 'retire', targetId: b.facts[1], expectedRevision: 1,
          scope: 'project', scopeId: p2, reason: 'probe', evidenceRefs: [],
        }],
      }));
      assert.equal(retire.status, 401, `${label} retire ${JSON.stringify(retire.json)}`);
      // receipt P2 批次：401
      const receipt = await h.post('/v1/memory/manage/receipt', withCc({
        batchId: b.factBatchId, sourceId: SRC,
      }));
      assert.equal(receipt.status, 401, `${label} receipt ${JSON.stringify(receipt.json)}`);
      // observation submit P2：401
      const submit = await h.post('/v1/memory/observation/submit', withCc({
        scope: 'project', scopeId: p2, topicKey: 'night_strength', facetKey: 'probe_facet',
        granularity: 'aspect', kind: 'fact', text: '探针归纳不应落库',
        sources: [
          { memoryId: b.facts[1], revision: 1, role: 'support', required: true, claim: { objectKey: 'sample', qualifierKey: null, stance: 'affirm' } },
          { memoryId: b.facts[2], revision: 1, role: 'support', required: true, claim: { objectKey: 'sample', qualifierKey: null, stance: 'affirm' } },
        ],
        evidenceRefs: [
          { eventId: b.events[1], quote: b.raws[1], role: 'direct' },
          { eventId: b.events[2], quote: b.raws[2], role: 'direct' },
        ],
        reason: 'probe', operationId: `hf14-submit-${label}`, sourceId: SRC,
        restoreEpoch: core.store.restoreEpoch(),
      }));
      assert.equal(submit.status, 401, `${label} submit ${JSON.stringify(submit.json)}`);
      // memory.update forget P2（明确控制亦须治理绑定）：401
      const forget = await h.post('/v1/memory/update', withCc({
        operationId: `hf14-forget-${label}`, sourceId: SRC, action: 'forget',
        scope: 'project', scopeId: p2, targetId: b.facts[1], expectedRevision: 1,
        userAuthorized: true,
      }));
      assert.equal(forget.status, 401, `${label} forget ${JSON.stringify(forget.json)}`);
    }
    assert.equal(dbSnapshot(core), before, '全部非法治理请求零 DB 副作用（含 mutations）');

    // capability + 同响应证明
    const caps = await h.get('/v1/memory/capabilities');
    assert.equal(caps.json.data.scopedGovernanceV1, true, JSON.stringify(caps.json.data));
    assert.equal(caps.json.data.scopedGovernanceReasonV1, 'ready');
    assert.equal(caps.headers.get('x-umcm-scoped-governance'), 'scoped-governance-v1');


    // 假 source / epoch 不一致
    const forged = await h.post('/v1/memory/observation/maintenance', {
      mode: 'foreground', callerContext: { sourceId: 'other-src', conversationId: 'conv-p2' },
    });
    assert.equal(forged.status, 401, `forged source ${JSON.stringify(forged.json)}`);
    const badEpoch = await h.post('/v1/memory/manage', {
      protocolVersion: 1, batchId: 'hf14-bad-epoch', sourceId: SRC,
      callerContext: { sourceId: SRC, conversationId: 'conv-p1', epoch: 'stale-epoch' },
      operations: [{
        opId: 'o1', action: 'retire', targetId: a.facts[1], expectedRevision: 1,
        scope: 'project', scopeId: p1, reason: 'probe', evidenceRefs: [],
      }],
    });
    assert.equal(badEpoch.status, 409, `epoch ${JSON.stringify(badEpoch.json)}`);
    assert.equal(dbSnapshot(core), before, 'forged/epoch 零副作用');

    // 跨 scope 批次原子：P1 caller 合法 global create + 非法 P2 retire 整批拒绝
    const evGlobal = ingest(core, 'conv-p1', '全局批次原子探针原话');
    const beforeBatch = dbSnapshot(core);
    const cross = await h.post('/v1/memory/manage', {
      protocolVersion: 1, batchId: 'hf14-cross-batch', sourceId: SRC,
      restoreEpoch: core.store.restoreEpoch(), callerContext: caller('conv-p1'),
      operations: [
        {
          opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
          subjectKey: 'hf14_cross_probe', text: '跨批次探针事实', reason: 'probe',
          evidenceRefs: [{ eventId: evGlobal, quote: '全局批次原子探针原话', role: 'direct' }],
        },
        {
          opId: 'o2', action: 'retire', targetId: b.facts[1], expectedRevision: 1,
          scope: 'project', scopeId: p2, reason: 'probe', evidenceRefs: [],
        },
      ],
    });
    assert.equal(cross.status, 401, `cross ${JSON.stringify(cross.json)}`);
    assert.equal(dbSnapshot(core), beforeBatch, '跨 scope 批次无部分副作用/凭证');
  } finally { await h.close(); core.close(); removeRoot(root); }
});

test('HF14-01 合法同项目治理 + global 旧接口 + 普通显式读保持', async () => {
  const root = tempRoot(); const core = openCore(root);
  const p1 = createProject(core, 'HF14 合法甲');
  const p2 = createProject(core, 'HF14 合法乙');
  const a = projectPending(core, p1, 'conv-p1', 'a');
  const b = projectPending(core, p2, 'conv-p2', 'b');
  const g = globalPending(core);
  ingest(core, 'live', '未绑定会话开场白');
  const h = await startServer(core, root);
  try {
    // P1 合法：foreground/candidates/detail/obs detail
    const fg = await h.post('/v1/memory/observation/maintenance', {
      mode: 'foreground', scope: 'project', scopeId: p1, limit: 50, callerContext: caller('conv-p1'),
    });
    assert.equal(fg.json.data.total, 1, JSON.stringify(fg.json.data));
    assert.equal(fg.json.data.items[0].identityId, a.identityId);
    const cand = await h.post('/v1/memory/observation/candidates', {
      scope: 'project', scopeId: p1, topicKey: 'weekend_activity', limit: 50,
      callerContext: caller('conv-p1'),
    });
    assert.ok(cand.json.data.existingObservations.some((i: any) => i.identityId === a.identityId),
      JSON.stringify(cand.json.data));
    const od = await h.post('/v1/memory/observation/detail', {
      identityId: a.identityId, callerContext: caller('conv-p1'),
    });
    assert.equal(od.json.data.scopeId, p1);
    assert.equal(od.json.data.dependenciesTotal, 3);
    // P1 manage create 真实提交 + receipt 读回 + 重放
    const ev = ingest(core, 'conv-p1', '项目甲新增晨间补给记录原话');
    const createBody = {
      protocolVersion: 1, batchId: 'hf14-p1-create', sourceId: SRC,
      restoreEpoch: core.store.restoreEpoch(), callerContext: caller('conv-p1'),
      operations: [{
        opId: 'o1', action: 'create', kind: 'fact', scope: 'project', scopeId: p1,
        subjectKey: 'p1_supply', text: '项目甲晨间补给已记录', reason: 'legit',
        evidenceRefs: [{ eventId: ev, quote: '项目甲新增晨间补给记录原话', role: 'direct' }],
      }],
    };
    const created = await h.post('/v1/memory/manage', createBody);
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal(created.json.data.results[0].outcome, 'applied');
    assert.equal(created.headers.get('x-umcm-scoped-governance'), 'scoped-governance-v1');
    const receipt = await h.post('/v1/memory/manage/receipt', {
      batchId: 'hf14-p1-create', sourceId: SRC, callerContext: caller('conv-p1'),
    });
    assert.equal(receipt.status, 200, JSON.stringify(receipt.json));
    assert.equal(receipt.json.data.results[0].memoryId, created.json.data.results[0].memoryId);
    // 无 caller 重放同一批次（旧 Adapter）非 global fail closed，不泄漏回执
    const replayNoCaller = await h.post('/v1/memory/manage', {
      ...createBody, callerContext: undefined,
    });
    assert.equal(replayNoCaller.status, 401, JSON.stringify(replayNoCaller.json));
    // P1 observation submit 合法（新 facet，两条 support）
    const submit = await h.post('/v1/memory/observation/submit', {
      scope: 'project', scopeId: p1, topicKey: 'weekend_activity', facetKey: 'morning_pattern',
      granularity: 'aspect', kind: 'fact', text: '项目甲清晨训练呈稳定模式',
      sources: [
        { memoryId: a.facts[1], revision: 1, role: 'support', required: true, claim: { objectKey: 'sample', qualifierKey: null, stance: 'affirm' } },
        { memoryId: a.facts[2], revision: 1, role: 'support', required: true, claim: { objectKey: 'sample', qualifierKey: null, stance: 'affirm' } },
      ],
      evidenceRefs: [
        { eventId: a.events[1], quote: a.raws[1], role: 'direct' },
        { eventId: a.events[2], quote: a.raws[2], role: 'direct' },
      ],
      reason: 'legit', operationId: 'hf14-p1-submit', sourceId: SRC,
      restoreEpoch: core.store.restoreEpoch(), callerContext: caller('conv-p1'),
    });
    assert.equal(submit.status, 200, JSON.stringify(submit.json));
    assert.equal(submit.json.data.committed, true, JSON.stringify(submit.json.data));

    // global 旧 Adapter（无 callerContext）：foreground/candidates/manage/receipt/detail 保持
    const fgG = await h.post('/v1/memory/observation/maintenance', {
      mode: 'foreground', scope: 'global', scopeId: '*', limit: 50,
    });
    assert.ok(JSON.stringify(fgG.json.data).includes(g.identityId));
    const candG = await h.post('/v1/memory/observation/candidates', {
      scope: 'global', scopeId: '*', topicKey: 'weekend_activity', limit: 50,
    });
    assert.ok(candG.json.data.existingObservations.some((i: any) => i.identityId === g.identityId));
    const evG = ingest(core, 'live', '全局旧接口新增记录原话');
    const createG = await h.post('/v1/memory/manage', {
      protocolVersion: 1, batchId: 'hf14-global-old', sourceId: SRC,
      restoreEpoch: core.store.restoreEpoch(),
      operations: [{
        opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
        subjectKey: 'hf14_global_old', text: '全局旧接口记录', reason: 'legit',
        evidenceRefs: [{ eventId: evG, quote: '全局旧接口新增记录原话', role: 'direct' }],
      }],
    });
    assert.equal(createG.status, 200, JSON.stringify(createG.json));
    assert.equal(createG.json.data.results[0].outcome, 'applied');
    const receiptG = await h.post('/v1/memory/manage/receipt', {
      batchId: 'hf14-global-old', sourceId: SRC,
    });
    assert.equal(receiptG.status, 200, JSON.stringify(receiptG.json));

    // 普通显式读保持：未绑定 search 见 P2 普通事实、无治理 meta；
    // detail 普通 P2 事实正文保留、治理投影（sources/observationState）门禁。
    const search = await h.post('/v1/memory/search', {
      query: '夜晚 举铁 深蹲 硬拉 训练', limit: 10, callerContext: caller('live'),
    });
    assert.equal(search.status, 200, JSON.stringify(search.json));
    assert.ok(search.json.data.items.length >= 3, '普通显式检索不丢');
    assert.ok(!JSON.stringify(search.json.data.relatedMaintenance ?? null).includes(b.identityId));
    const det = await h.post('/v1/memory/detail', {
      memoryId: b.facts[1], callerContext: caller('live'),
    });
    assert.equal(det.status, 200, JSON.stringify(det.json));
    assert.ok(String(det.json.data.text).includes('深蹲'), '普通详情正文保留');
    assert.deepEqual(det.json.data.sources, [], '治理来源投影门禁');
    assert.equal(det.json.data.observationState ?? null, null);

    // owner 合同保持：owner 可读 P2 治理对象
    const ownerFg = await h.post('/v1/memory/observation/maintenance', {
      mode: 'foreground', scope: 'project', scopeId: p2, limit: 50,
    }, h.secrets.ownerToken);
    assert.equal(ownerFg.json.data.total, 1, JSON.stringify(ownerFg.json.data));
    const ownerCaps = await h.get('/v1/memory/capabilities', h.secrets.ownerToken);
    assert.equal(ownerCaps.json.data.scopedGovernanceV1, true);
  } finally { await h.close(); }

  // 缺 sourceBindings：capability binding_required，非 global fail closed，global 保持
  const h2 = await startServer(core, root, { bindings: false });
  try {
    const caps = await h2.get('/v1/memory/capabilities');
    assert.equal(caps.json.data.scopedGovernanceV1, false, JSON.stringify(caps.json.data));
    assert.equal(caps.json.data.scopedGovernanceReasonV1, 'binding_required');
    assert.equal(caps.headers.get('x-umcm-scoped-governance'), null);
    const fg = await h2.post('/v1/memory/observation/maintenance', {
      mode: 'foreground', limit: 50, callerContext: caller('conv-p1'),
    });
    const fgText = JSON.stringify(fg.json.data);
    assert.ok(!fgText.includes(a.identityId) && !fgText.includes(b.identityId), '无绑定不见项目治理');
    assert.ok(fgText.includes(g.identityId), '无绑定 global 保留');
    const retire = await h2.post('/v1/memory/manage', {
      protocolVersion: 1, batchId: 'hf14-nobind-retire', sourceId: SRC,
      callerContext: caller('conv-p1'),
      operations: [{
        opId: 'o1', action: 'retire', targetId: a.facts[1], expectedRevision: 1,
        scope: 'project', scopeId: p1, reason: 'probe', evidenceRefs: [],
      }],
    });
    assert.equal(retire.status, 401, JSON.stringify(retire.json));
  } finally { await h2.close(); core.close(); removeRoot(root); }
});
