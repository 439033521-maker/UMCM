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
import {
  parseMemoryUpdateRequest, parseTargetAuthorization,
} from '../../src/contracts/memory';
import { strictIdentityTextVariants } from '../../src/core/identity-resolve';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, pathsOf, resolveConfig } from '../../src/runtime/config';

/**
 * HF19 Core：identity-resolve 严格模式（exact subject / exact full
 * text，删后缀/indexOf/剥主体片段）+ targetAuthorization v2
 * binding assertion 事务内原子复核（V4 竞态）。
 * 真实 HTTP + SQLite；owner 仅建夹具/注入并发，受测写走
 * governance-write/v1 adapter 通道。
 */
const SRC = 'hf19-src';
const ON: CollaborativePolicy = {
  enabled: true, scopes: ['global', 'project', 'conversation'],
  operations: ['create', 'correct', 'supersede', 'attach_evidence', 'consolidate', 'retire'],
};
const SECRETS = { adapterToken: 'hf19-adapter', ownerToken: 'hf19-owner' };
let seq = 0;

function ingest(core: Core, conv: string, text: string): void {
  seq += 1;
  core.store.registerSource({ sourceId: SRC, host: 'test', profile: 'test', version: '1', capabilities: {} });
  ingestBatch(core.db, core.store, parseBatch(batch(SRC, conv, [
    envelope(SRC, conv, { eventKey: `k${seq}-${randomUUID()}`, text, occurredAtMs: 1000 * seq }),
  ])));
}

/** owner 显式建夹具（user_confirmed）；subjectKey 经正式规范化落库。 */
function seedFact(core: Core, scope: string, scopeId: string, subject: string,
  text: string, keywords: string[] = []): string {
  const r = applyMemoryUpdate(core.db, core.store, parseMemoryUpdateRequest({
    operationId: `hf19-seed-${randomUUID()}`, sourceId: SRC, action: 'create',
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
    operationId: `hf19-proj-${randomUUID()}`, sourceId: SRC,
    action: 'create', name: 'HF19项目',
  } as never, { owner: true });
  const projectId = (proj.receipt as any).projectId as string;
  ingest(h.core, 'conv-p1', '项目会话开场');
  ingest(h.core, 'conv-other', '未绑定会话开场');
  applyProjectWrite(h.core.db, h.core.store, {
    operationId: `hf19-bind-${randomUUID()}`, sourceId: SRC,
    action: 'bind', projectId,
    conversation: { sourceId: SRC, conversationId: 'conv-p1' },
    userAuthorized: true,
  } as never, { owner: true });
  return projectId;
}

function resolve(h: Harness, slot: string, opts: {
  mode?: string; scopeHint?: string | null; conv?: string;
} = {}) {
  return h.call('POST', '/v1/memory/identity-resolve/v1', {
    protocolVersion: 1, slot,
    ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    ...(opts.scopeHint !== undefined ? { scopeHint: opts.scopeHint } : {}),
    callerContext: {
      sourceId: SRC, conversationId: opts.conv ?? 'conv-p1',
      epoch: h.core.store.restoreEpoch(),
    },
  });
}
const strict = (h: Harness, slot: string, opts: { scopeHint?: string | null; conv?: string } = {}) =>
  resolve(h, slot, { ...opts, mode: 'strict' });

function mutations(core: Core): number {
  return (core.db.get<{ n: number }>('SELECT COUNT(*) n FROM mutations') as any).n;
}

/** 从真实目标行构造 v2 targetAuthorization（快照字段读回，不伪造）。 */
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

test('HF19 严格谓词变体：本人前缀等价/谓语槽，无剥主体片段', () => {
  assert.deepEqual(new Set(strictIdentityTextVariants('我每天四点起床')),
    new Set(['我每天四点起床', '用户每天四点起床']));
  assert.deepEqual(new Set(strictIdentityTextVariants('我的备用地址在武汉')),
    new Set(['我的备用地址在武汉', '用户的备用地址在武汉']));
  assert.deepEqual(new Set(strictIdentityTextVariants('每天六点起床')),
    new Set(['每天六点起床', '用户每天六点起床', '我每天六点起床']));
  // 谓语槽不生成室友等附加主体形式；自带主体不做谓语扩展。
  assert.ok(!strictIdentityTextVariants('每天五点起床').includes('用户的室友每天五点起床'));
  assert.ok(!strictIdentityTextVariants('室友每天五点起床').includes('用户的室友每天五点起床'));
  assert.deepEqual(strictIdentityTextVariants('  用户每天四点起床 \n'),
    ['用户每天四点起床', '我每天四点起床']);
});

test('HF19 identity-resolve strict：室友后缀不 unique、本人完整 unique、歧义/跨 scope/截断', async () => {
  const root = tempRoot('umcm-hf19-strict-');
  const h = await start(root);
  try {
    const projectId = setupProject(h);
    const roommate = seedFact(h.core, 'global', '*', '室友作息', '用户的室友每天五点起床');
    const self = seedFact(h.core, 'global', '*', '起床时间', '用户每天四点起床', ['晨会']);
    const six = seedFact(h.core, 'global', '*', '六点作息', '用户每天六点起床');
    seedFact(h.core, 'global', '*', '读书甲', '用户每天九点读书');
    seedFact(h.core, 'global', '*', '读书乙', '用户每天九点读书');
    const gMeet = seedFact(h.core, 'global', '*', '晨会时间', '晨会时间是上午九点');
    const pMeet = seedFact(h.core, 'project', projectId, '晨会时间', '晨会时间是上午十点');

    // V2：室友后缀/谓语片段在严格模式绝不 unique（not_found）。
    for (const slot of ['我每天五点起床', '每天五点起床', '用户每天五点起床']) {
      const r = await strict(h, slot);
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.equal(r.json.data.strict, true);
      assert.equal(r.json.data.status, 'not_found', slot);
      assert.equal(r.json.data.candidateCount, 0);
      assert.equal(r.json.data.matchKind, null);
      assert.equal(r.json.data.target, undefined);
    }
    // 弱模式仍可发现室友候选，但 strict:false 标识区分，不能当证明。
    const weak = await resolve(h, '我每天五点起床');
    assert.equal(weak.json.data.strict, false);
    assert.equal(weak.json.data.status, 'unique');
    assert.equal(weak.json.data.target.memoryId, roommate);
    assert.equal(weak.json.data.matchKind, null);

    // 本人完整记录：我↔用户等价、整条正文、首尾空白修剪。
    for (const slot of ['我每天四点起床', '用户每天四点起床', '  用户每天四点起床 \n']) {
      const r = await strict(h, slot);
      assert.equal(r.json.data.status, 'unique', slot);
      assert.equal(r.json.data.matchKind, 'exact_text');
      assert.equal(r.json.data.target.id, self);
      assert.equal(r.json.data.target.scope, 'global');
      assert.equal(r.json.data.target.scopeId, '*');
      assert.equal(r.json.data.target.revision, 1);
      assert.equal(r.json.data.target.authority, 'user_confirmed');
      assert.equal(r.json.data.target.subjectKey, '起床时间');
      assert.ok(!JSON.stringify(r.json).includes('用户每天四点起床'), '不回正文');
    }
    // 谓语槽仅完整记录=本人前缀+完全相同谓语时 unique。
    const pred = await strict(h, '每天六点起床');
    assert.equal(pred.json.data.status, 'unique');
    assert.equal(pred.json.data.target.id, six);
    assert.equal(pred.json.data.matchKind, 'exact_text');
    // 否定/标点差异逐字不相等。
    assert.equal((await strict(h, '用户每天不四点起床')).json.data.status, 'not_found');
    assert.equal((await strict(h, '用户每天四点起床。')).json.data.status, 'not_found');
    // 关键词只作发现，严格不认；subject 前缀不认。
    assert.equal((await strict(h, '晨会')).json.data.status, 'not_found');
    assert.equal((await strict(h, '起床')).json.data.status, 'not_found');

    // 同正文两条 -> ambiguous，不回 target。
    const amb = await strict(h, '用户每天九点读书');
    assert.equal(amb.json.data.status, 'ambiguous');
    assert.equal(amb.json.data.candidateCount, 2);
    assert.equal(amb.json.data.matchKind, null);
    assert.equal(amb.json.data.target, undefined);

    // 跨 scope 同 subject：无 hint ambiguous，hint 收窄 unique，
    // 未绑定会话看不到 project（不泄露不可见 scope）。
    const cross = await strict(h, '晨会时间');
    assert.equal(cross.json.data.status, 'ambiguous');
    assert.equal(cross.json.data.candidateCount, 2);
    const gp = await strict(h, '晨会时间', { scopeHint: 'project' });
    assert.equal(gp.json.data.status, 'unique');
    assert.equal(gp.json.data.matchKind, 'exact_subject');
    assert.equal(gp.json.data.target.id, pMeet);
    const gg = await strict(h, '晨会时间', { scopeHint: 'global' });
    assert.equal(gg.json.data.target.id, gMeet);
    const other = await strict(h, '晨会时间', { conv: 'conv-other' });
    assert.equal(other.json.data.status, 'unique');
    assert.equal(other.json.data.target.id, gMeet);
    const otherProj = await strict(h, '晨会时间', { scopeHint: 'project', conv: 'conv-other' });
    assert.equal(otherProj.json.data.status, 'unavailable');

    // ID 精确：弱模式发现（matchedBy=id）；严格只认 subject/text，
    // ID 凭据走 detail+快照路径，不冒充 exact_text/subject。
    const weakId = await resolve(h, self);
    assert.equal(weakId.json.data.status, 'unique');
    assert.equal(weakId.json.data.matchedBy, 'id');
    assert.equal(weakId.json.data.strict, false);
    assert.equal((await strict(h, self)).json.data.status, 'not_found');
    // exact subject 完整精确。
    const subj = await strict(h, '起床时间', { scopeHint: 'global' });
    assert.equal(subj.json.data.status, 'unique');
    assert.equal(subj.json.data.matchKind, 'exact_subject');
    assert.equal(subj.json.data.target.id, self);

    // SQL/JS 同口径：首尾 ASCII 空白修剪两侧一致；全角空格/NFKC 不合并。
    const seven = seedFact(h.core, 'global', '*', '七点作息', ' 用户每天七点起床 ');
    assert.equal((await strict(h, '用户每天七点起床')).json.data.target.id, seven);
    const eight = seedFact(h.core, 'global', '*', '八点作息', '　用户每天八点起床');
    assert.equal((await strict(h, '用户每天八点起床')).json.data.status, 'not_found');
    assert.equal((await strict(h, '　用户每天八点起床')).json.data.target.id, eight);
    seedFact(h.core, 'global', '*', 'ｗａｋｅ', '用户使用英文闹钟');
    assert.equal((await strict(h, 'ｗａｋｅ')).json.data.status, 'not_found');
    assert.equal((await strict(h, 'wake')).json.data.matchKind, 'exact_subject');

    // mode 严校验与能力宣告。
    assert.equal((await resolve(h, '起床时间', { mode: 'fuzzy' })).status, 400);
    assert.equal((await resolve(h, 'x'.repeat(513), { mode: 'strict' })).status, 400);
    const caps = await h.call('GET', '/v1/memory/capabilities');
    assert.equal(caps.json.data.identityResolveV1.strict, true);
    assert.deepEqual(caps.json.data.identityResolveV1.modes, ['discovery', 'strict']);
    assert.equal(caps.json.data.governanceWriteV1.bindingAssertionV2, true);

    // 截断 -> unavailable（原始命中达上限，无法证明候选完整）。
    for (let i = 0; i < 52; i += 1) {
      seedFact(h.core, 'global', '*', `散步${i}`, '用户每天十点散步');
    }
    const trunc = await strict(h, '用户每天十点散步');
    assert.equal(trunc.json.data.strict, true);
    assert.equal(trunc.json.data.status, 'unavailable');
    assert.ok(trunc.json.data.candidateCount <= 51);
    assert.equal(trunc.json.data.target, undefined);
  } finally {
    await h.close();
    removeRoot(root);
  }
});

test('HF19 targetAuthorization v2 parser：合法/未知字段/枚举/超长/v1 兼容', () => {
  const base = {
    action: 'forget', targetId: 'm1', expectedRevision: 1,
    scope: 'global', scopeId: '*', observedAuthority: 'user_confirmed',
    subjectKey: '起床时间', restoreEpoch: 'epoch1',
    authorizationKind: 'explicit_human_turn',
  };
  // v1 原解析兼容不变。
  assert.equal(parseTargetAuthorization({ version: 1, ...base })?.version, 1);
  // v2 无 bindingCondition / 带合法 bindingCondition。
  assert.equal(parseTargetAuthorization({ version: 2, ...base })?.bindingCondition, undefined);
  const v2 = parseTargetAuthorization({
    version: 2, ...base,
    bindingCondition: { mode: 'exact_text_unique', slot: '我每天四点起床', scopeHint: null },
  });
  assert.deepEqual(v2?.bindingCondition,
    { mode: 'exact_text_unique', slot: '我每天四点起床', scopeHint: null });
  const v2b = parseTargetAuthorization({
    version: 2, ...base,
    bindingCondition: { mode: 'exact_subject_unique', slot: '起床时间' },
  });
  assert.equal(v2b?.bindingCondition?.scopeHint, null, 'scopeHint 缺省收敛 null');
  // 未知字段/枚举/类型/超长/空槽一律拒绝。
  for (const bad of [
    { version: 3, ...base },
    { version: 1, ...base, bindingCondition: { mode: 'exact_text_unique', slot: 'x', scopeHint: null } },
    { version: 2, ...base, bindingCondition: { mode: 'exact_text_unique', slot: 'x', scopeHint: null, extra: 1 } },
    { version: 2, ...base, bindingCondition: { mode: 'fuzzy_unique', slot: 'x', scopeHint: null } },
    { version: 2, ...base, bindingCondition: { mode: 'exact_text_unique', slot: 'x'.repeat(513), scopeHint: null } },
    { version: 2, ...base, bindingCondition: { mode: 'exact_text_unique', slot: '   ', scopeHint: null } },
    { version: 2, ...base, bindingCondition: { mode: 'exact_text_unique', slot: 42, scopeHint: null } },
    { version: 2, ...base, bindingCondition: { mode: 'exact_text_unique', slot: 'x', scopeHint: 'team' } },
    { version: 2, ...base, bindingCondition: 'exact_text_unique' },
    { version: 2, ...base, unknownField: true },
  ]) {
    assert.throws(() => parseTargetAuthorization(bad), Error, JSON.stringify(bad));
  }
  // release 不得携带 bindingCondition。
  assert.throws(() => parseTargetAuthorization({
    version: 2, action: 'release', controlId: 'c1', scope: 'global', scopeId: '*',
    restoreEpoch: 'epoch1', authorizationKind: 'explicit_human_turn',
    bindingCondition: { mode: 'exact_text_unique', slot: 'x', scopeHint: null },
  }));
  // memory/update 请求内 v2 同样严格解析（不降级）。
  const req = parseMemoryUpdateRequest({
    operationId: 'op1', sourceId: SRC, action: 'forget', scope: 'global', scopeId: '*',
    targetId: 'm1', expectedRevision: 1, userAuthorized: true,
    targetAuthorization: {
      version: 2, ...base,
      bindingCondition: { mode: 'exact_subject_unique', slot: '起床时间', scopeHint: 'global' },
    },
  });
  assert.equal(req.targetAuthorization?.version, 2);
  assert.equal(req.targetAuthorization?.bindingCondition?.mode, 'exact_subject_unique');
});

test('HF19 V4 竞态：读时唯一、提交前同正文新增 -> 事务内拒绝零写；合法唯一可执行', async () => {
  const root = tempRoot('umcm-hf19-race-');
  const h = await start(root);
  try {
    setupProject(h);
    // V4 原件形状：读时唯一，提交前注入同正文新增。
    const orig = seedFact(h.core, 'global', '*', '原作息', '用户每天九点读书');
    const read = await strict(h, '我每天九点读书');
    assert.equal(read.json.data.status, 'unique');
    assert.equal(read.json.data.target.id, orig);
    const competing = seedFact(h.core, 'global', '*', '另一个作息', '用户每天九点读书');
    assert.equal((await strict(h, '我每天九点读书')).json.data.status, 'ambiguous');
    const row = getMemory(h.core.db, orig) as any;
    const ta = targetAuthV2(h, orig, 'forget',
      { mode: 'exact_text_unique', slot: '我每天九点读书', scopeHint: null });
    const before = mutations(h.core);
    const r = await governanceWrite(h, forgetReq('hf19-v4-forget', row), ta);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match(r.json.error.message, /target_ambiguous/);
    assert.equal(mutations(h.core), before, '受测请求零 mutation');
    assert.equal(getMemory(h.core.db, orig)?.revision, 1, '原目标未删除');
    assert.ok(getMemory(h.core.db, competing), '竞态新增未受影响');
    assert.equal(h.core.db.get(
      'SELECT 1 FROM mutations WHERE source_id=? AND operation_id=?',
      SRC, 'hf19-v4-forget'), undefined, '失败不占 operationId');

    // 合法对照：本人完整记录严格唯一 -> forget 成功。
    const self = seedFact(h.core, 'global', '*', '四点作息', '用户每天四点起床');
    assert.equal((await strict(h, '我每天四点起床')).json.data.target.id, self);
    const selfRow = getMemory(h.core.db, self) as any;
    const selfTa = targetAuthV2(h, self, 'forget',
      { mode: 'exact_text_unique', slot: '我每天四点起床', scopeHint: 'global' });
    const ok = await governanceWrite(h, forgetReq('hf19-self-forget', selfRow), selfTa);
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(ok.json.data.state, 'forgotten');
    assert.equal(ok.json.data.replayed, false);
    assert.equal(getMemory(h.core.db, self), undefined);
    // 已提交精确重放：候选集合已变化（目标已删）仍可对账，不新增 mutation。
    const beforeReplay = mutations(h.core);
    const replay = await governanceWrite(h, forgetReq('hf19-self-forget', selfRow), selfTa);
    assert.equal(replay.status, 200, JSON.stringify(replay.json));
    assert.equal(replay.json.data.replayed, true);
    assert.equal(mutations(h.core), beforeReplay);
    // 新 operation 不得伪装重放：同 TA 新 opId 目标已不存在 -> 拒绝零写。
    const fake = await governanceWrite(h, forgetReq('hf19-self-forget-2', selfRow), selfTa);
    assert.ok(fake.status >= 400, JSON.stringify(fake.json));
    assert.equal(mutations(h.core), beforeReplay);
  } finally {
    await h.close();
    removeRoot(root);
  }
});

test('HF19 binding assertion：revise 合法/集合变化重放对账/错绑目标/epoch/revision/删除', async () => {
  const root = tempRoot('umcm-hf19-binding-');
  const h = await start(root);
  try {
    setupProject(h);
    const target = seedFact(h.core, 'global', '*', '跑步习惯', '用户喜欢清晨跑步');
    const other = seedFact(h.core, 'global', '*', '游泳习惯', '用户喜欢清晨游泳');
    const row = getMemory(h.core.db, target) as any;
    const reviseReq = (operationId: string, pinned: boolean, rev = 1) => ({
      operationId, sourceId: SRC, action: 'revise', scope: 'global', scopeId: '*',
      targetId: target, expectedRevision: rev, pinned, userAuthorized: true,
    });
    // 错绑：binding slot 唯一指向另一条 -> target_binding_conflict 零写。
    const wrongTa = targetAuthV2(h, target, 'revise',
      { mode: 'exact_text_unique', slot: '用户喜欢清晨游泳', scopeHint: null });
    let before = mutations(h.core);
    const wrong = await governanceWrite(h, reviseReq('hf19-wrong-bind', true), wrongTa);
    assert.equal(wrong.status, 409, JSON.stringify(wrong.json));
    assert.match(wrong.json.error.message, /target_binding_conflict/);
    assert.equal(mutations(h.core), before);
    assert.equal(getMemory(h.core.db, target)?.revision, 1);
    assert.ok(getMemory(h.core.db, other));

    // 合法 revise + binding。
    const ta = targetAuthV2(h, target, 'revise',
      { mode: 'exact_text_unique', slot: '用户喜欢清晨跑步', scopeHint: null });
    const ok = await governanceWrite(h, reviseReq('hf19-pin', true), ta);
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(getMemory(h.core.db, target)?.revision, 2);
    assert.equal(getMemory(h.core.db, target)?.pinned, 1);
    // 集合变化后精确重放仍对账（注入同正文新增使集合 ambiguous）。
    seedFact(h.core, 'global', '*', '跑步习惯乙', '用户喜欢清晨跑步');
    assert.equal((await strict(h, '用户喜欢清晨跑步')).json.data.status, 'ambiguous');
    before = mutations(h.core);
    const replay = await governanceWrite(h, reviseReq('hf19-pin', true), ta);
    assert.equal(replay.status, 200, JSON.stringify(replay.json));
    assert.equal(replay.json.data.replayed, true);
    assert.equal(mutations(h.core), before);
    // 同 operationId 异内容伪装重放 -> 冲突零写。
    const ta2 = { ...targetAuthV2(h, target, 'revise',
      { mode: 'exact_text_unique', slot: '用户喜欢清晨跑步', scopeHint: 'global' }) };
    const fake = await governanceWrite(h, reviseReq('hf19-pin', false, 2), ta2);
    assert.equal(fake.status, 409, JSON.stringify(fake.json));
    assert.equal(mutations(h.core), before);
    assert.equal(getMemory(h.core.db, target)?.pinned, 1);
    // 新 operation 在集合 ambiguous 时（scopeHint null）拒绝；
    // scopeHint global 仍 ambiguous（两条都在 global）同样拒绝。
    const fresh = await governanceWrite(h, reviseReq('hf19-pin-2', false, 2), ta2);
    assert.equal(fresh.status, 409, JSON.stringify(fresh.json));
    assert.match(fresh.json.error.message, /target_ambiguous/);
    assert.equal(mutations(h.core), before);

    // epoch 变化：TA epoch 过期 -> 409 零写（envelope epoch 当前）。
    const epochTarget = seedFact(h.core, 'global', '*', 'epoch目标', '用户每天十一点睡觉');
    const epochRow = getMemory(h.core.db, epochTarget) as any;
    const epochTa = {
      ...targetAuthV2(h, epochTarget, 'forget',
        { mode: 'exact_text_unique', slot: '用户每天十一点睡觉', scopeHint: null }),
      restoreEpoch: 'stale-epoch',
    };
    before = mutations(h.core);
    const epochR = await governanceWrite(h, forgetReq('hf19-epoch', epochRow), epochTa);
    assert.equal(epochR.status, 409, JSON.stringify(epochR.json));
    assert.match(epochR.json.error.message, /target_epoch_mismatch/);
    assert.equal(mutations(h.core), before);
    assert.ok(getMemory(h.core.db, epochTarget));

    // revision 变化：读后 owner 修订，旧快照 forget 拒绝零写。
    const revTarget = seedFact(h.core, 'global', '*', '版本目标', '用户每天十二点午休');
    const revRow = getMemory(h.core.db, revTarget) as any;
    const revTa = targetAuthV2(h, revTarget, 'forget',
      { mode: 'exact_text_unique', slot: '用户每天十二点午休', scopeHint: null });
    applyMemoryUpdate(h.core.db, h.core.store, parseMemoryUpdateRequest({
      operationId: `hf19-owner-revise-${randomUUID()}`, sourceId: SRC, action: 'revise',
      scope: 'global', scopeId: '*', targetId: revTarget, expectedRevision: 1,
      pinned: true, userAuthorized: true,
    }), { owner: true });
    before = mutations(h.core);
    const revR = await governanceWrite(h, forgetReq('hf19-rev', revRow), revTa);
    assert.equal(revR.status, 409, JSON.stringify(revR.json));
    assert.equal(mutations(h.core), before);
    assert.equal(getMemory(h.core.db, revTarget)?.revision, 2);

    // 删除竞态：读后目标被 owner 删除，治理写拒绝零写。
    const delTarget = seedFact(h.core, 'global', '*', '删除目标', '用户每天下午三点喝茶');
    const delRow = getMemory(h.core.db, delTarget) as any;
    const delTa = targetAuthV2(h, delTarget, 'forget',
      { mode: 'exact_text_unique', slot: '用户每天下午三点喝茶', scopeHint: null });
    applyMemoryUpdate(h.core.db, h.core.store, parseMemoryUpdateRequest({
      operationId: `hf19-owner-forget-${randomUUID()}`, sourceId: SRC, action: 'forget',
      scope: 'global', scopeId: '*', targetId: delTarget, expectedRevision: 1,
      userAuthorized: true,
    }), { owner: true });
    before = mutations(h.core);
    const delR = await governanceWrite(h, forgetReq('hf19-del', delRow), delTa);
    assert.ok(delR.status >= 400, JSON.stringify(delR.json));
    assert.equal(mutations(h.core), before);
  } finally {
    await h.close();
    removeRoot(root);
  }
});

test('HF19 exact_subject_unique 竞态/scopeHint 收窄/精确 ID 无关新增不误拒/双通道不降级', async () => {
  const root = tempRoot('umcm-hf19-subject-');
  const h = await start(root);
  try {
    const projectId = setupProject(h);
    const meet = seedFact(h.core, 'global', '*', '会议时间', '会议时间是上午九点');
    assert.equal((await strict(h, '会议时间')).json.data.target.id, meet);
    // 提交前 project 同 subject 新增（可见 scope）-> null hint 集合 ambiguous。
    seedFact(h.core, 'project', projectId, '会议时间', '会议时间是上午十点');
    const meetRow = getMemory(h.core.db, meet) as any;
    const taNull = targetAuthV2(h, meet, 'forget',
      { mode: 'exact_subject_unique', slot: '会议时间', scopeHint: null });
    let before = mutations(h.core);
    const amb = await governanceWrite(h, forgetReq('hf19-meet-null', meetRow), taNull);
    assert.equal(amb.status, 409, JSON.stringify(amb.json));
    assert.match(amb.json.error.message, /target_ambiguous/);
    assert.equal(mutations(h.core), before);
    assert.ok(getMemory(h.core.db, meet));
    // scopeHint=global 明确单 scope -> 集合在该 scope 内唯一，合法执行。
    const taGlobal = targetAuthV2(h, meet, 'forget',
      { mode: 'exact_subject_unique', slot: '会议时间', scopeHint: 'global' });
    const ok = await governanceWrite(h, forgetReq('hf19-meet-global', meetRow), taGlobal);
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(getMemory(h.core.db, meet), undefined);

    // 精确 ID 路径（v1 TA、无 bindingCondition）：无关同正文新增不误拒。
    const pinTarget = seedFact(h.core, 'global', '*', '置顶目标', '用户喜欢晚间阅读');
    seedFact(h.core, 'global', '*', '阅读乙', '用户喜欢晚间阅读');
    const pinRow = getMemory(h.core.db, pinTarget) as any;
    const v1Ta = {
      version: 1, action: 'revise', targetId: pinTarget, expectedRevision: 1,
      scope: 'global', scopeId: '*', observedAuthority: pinRow.authority,
      subjectKey: pinRow.subject_key, restoreEpoch: h.core.store.restoreEpoch(),
      authorizationKind: 'explicit_human_turn',
      humanEventRef: { sourceId: SRC, conversationId: 'conv-p1' },
    };
    const pin = await governanceWrite(h, {
      operationId: 'hf19-id-pin', sourceId: SRC, action: 'revise', scope: 'global',
      scopeId: '*', targetId: pinTarget, expectedRevision: 1, pinned: true,
      userAuthorized: true,
    }, v1Ta);
    assert.equal(pin.status, 200, JSON.stringify(pin.json));
    assert.equal(getMemory(h.core.db, pinTarget)?.pinned, 1);

    // 双通道不一致不降级：request 内 v2 binding + envelope v1 -> 400 零写。
    const dualTarget = seedFact(h.core, 'global', '*', '双通道目标', '用户每天清晨冥想');
    const dualRow = getMemory(h.core.db, dualTarget) as any;
    const dualV2 = targetAuthV2(h, dualTarget, 'forget',
      { mode: 'exact_text_unique', slot: '用户每天清晨冥想', scopeHint: null });
    const dualV1 = { ...dualV2, version: 1 } as any;
    delete dualV1.bindingCondition;
    before = mutations(h.core);
    const dual = await governanceWrite(h,
      { ...forgetReq('hf19-dual', dualRow), targetAuthorization: dualV2 }, dualV1);
    assert.equal(dual.status, 400, JSON.stringify(dual.json));
    assert.equal(mutations(h.core), before);
    assert.ok(getMemory(h.core.db, dualTarget));
    // 双通道完全一致 v2 -> 合法执行。
    const dualOk = await governanceWrite(h,
      { ...forgetReq('hf19-dual-ok', dualRow), targetAuthorization: dualV2 }, dualV2);
    assert.equal(dualOk.status, 200, JSON.stringify(dualOk.json));
    assert.equal(getMemory(h.core.db, dualTarget), undefined);
  } finally {
    await h.close();
    removeRoot(root);
  }
});

test('HF19 scope 切换：绑定项目变化后 scoped binding 写拒绝零写', async () => {
  const root = tempRoot('umcm-hf19-scope-');
  const h = await start(root);
  try {
    const projectId = setupProject(h);
    const target = seedFact(h.core, 'project', projectId, '项目作息', '项目成员每天六点晨练');
    const read = await strict(h, '项目成员每天六点晨练', { scopeHint: 'project' });
    assert.equal(read.json.data.status, 'unique');
    assert.equal(read.json.data.target.id, target);
    const row = getMemory(h.core.db, target) as any;
    const ta = targetAuthV2(h, target, 'revise',
      { mode: 'exact_text_unique', slot: '项目成员每天六点晨练', scopeHint: 'project' });
    // 会话改绑另一项目（scope 切换注入）。
    const proj2 = applyProjectWrite(h.core.db, h.core.store, {
      operationId: `hf19-proj2-${randomUUID()}`, sourceId: SRC,
      action: 'create', name: 'HF19另一项目',
    } as never, { owner: true });
    applyProjectWrite(h.core.db, h.core.store, {
      operationId: `hf19-rebind-${randomUUID()}`, sourceId: SRC,
      action: 'bind', projectId: (proj2.receipt as any).projectId,
      conversation: { sourceId: SRC, conversationId: 'conv-p1' },
      userAuthorized: true,
    } as never, { owner: true });
    const before = mutations(h.core);
    const r = await governanceWrite(h, {
      operationId: 'hf19-scope-pin', sourceId: SRC, action: 'revise',
      scope: 'project', scopeId: projectId, targetId: target,
      expectedRevision: 1, pinned: true, userAuthorized: true,
    }, ta);
    assert.ok(r.status >= 400, JSON.stringify(r.json));
    assert.equal(mutations(h.core), before, 'scope 切换后零写');
    assert.equal(getMemory(h.core.db, target)?.revision, 1);
    assert.equal(getMemory(h.core.db, target)?.pinned, 0);
    void row;
  } finally {
    await h.close();
    removeRoot(root);
  }
});
