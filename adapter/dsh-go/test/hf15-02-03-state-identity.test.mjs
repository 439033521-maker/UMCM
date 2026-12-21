/**
 * HF15-02 共用身份门禁与状态恢复（R3/R7）：
 * - future state + 同身份 checkpoint：active SHA 不变、unavailable、
 *   无自动回滚、flush 不落盘；
 * - 坏状态真实 AdapterState+Collector+buildTools+插件 apply/stop：
 *   需身份工具零 HTTP（含 capabilities）、零 state 覆盖、零新 ID；
 *   安全只读/诊断仍运行；正常新根首轮不误杀；
 * - checkpoint 异配/深层结构坏/身份不可读、state 缺失、残留原件、
 *   合法旧版、checkpoint 无变化不重写。
 * mock client 只证明 Adapter 零请求口径，真实 Core 落库另见集成。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdapterState } from '../lib/state.js';
import { Collector } from '../lib/collector.js';
import { buildTools } from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';
import * as plugin from '../lib/index.js';
import { FakeHost, FakeSession } from './harness.mjs';

const silent = { info() {}, warn() {}, error() {} };
const dir = () => mkdtempSync(join(tmpdir(), 'hf15-02-'));
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');
const opts = (d, over = {}) => ({
  dir: d, logger: silent, saveCoalesceMs: 1, checkpointMinIntervalMs: 0, ...over,
});

test('HF15-02 future state + 同身份 checkpoint 不回滚、SHA 不变', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'src-a' }));
  s.conversation('c1').ackedUpTo = 3;
  s.dirty = true;
  await s.flush();
  const checkpointSha = sha(join(d, 'state.checkpoint.json'));
  const raw = JSON.stringify({
    v: 999, sourceId: 'src-a', conversations: {}, futureField: 'keep-me',
  });
  writeFileSync(join(d, 'state.json'), raw);
  const before = sha(join(d, 'state.json'));
  const future = new AdapterState(opts(d, { sourceId: 'src-a' }));
  assert.equal(future.stateUnavailable, true);
  assert.equal(future.recoveredFromCheckpoint, false);
  assert.equal(future.sourceId, null);
  assert.equal(future.identityReady, false);
  assert.equal(future.loadError.reason, 'unknown_version');
  assert.equal(future.loadError.persistedVersion, 999);
  assert.equal(future.loadError.activeSha256, before);
  assert.equal(future.health().recoveryRequired, true);
  const flushed = await future.flush();
  assert.equal(flushed.flushed, false);
  future.dirty = true;
  assert.equal(future.save(), false);
  assert.equal(readFileSync(join(d, 'state.json'), 'utf8'), raw);
  assert.equal(sha(join(d, 'state.json')), before);
  assert.equal(sha(join(d, 'state.checkpoint.json')), checkpointSha);
});

test('HF15-02 结构损坏身份核验：可读异配拒绝、同配恢复、不可读须配置证明', async () => {
  // 可读 sourceId 与 checkpoint 不匹配：拒绝恢复、原件保留。
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'id-a' }));
  await s.flush();
  const bad = JSON.stringify({ v: 1, sourceId: 'id-other', conversations: { c1: { ackedUpTo: 'x' } } });
  writeFileSync(join(d, 'state.json'), bad);
  const s2 = new AdapterState(opts(d));
  assert.equal(s2.stateUnavailable, true);
  assert.equal(s2.sourceId, null);
  assert.equal(readFileSync(join(d, 'state.json'), 'utf8'), bad);
  // 同配深层结构坏：checkpoint 恢复 + needsReconcile。
  const d2 = dir();
  const t = new AdapterState(opts(d2, { sourceId: 'id-b' }));
  t.conversation('c1').ackedUpTo = 5;
  t.dirty = true;
  await t.flush();
  writeFileSync(join(d2, 'state.json'), JSON.stringify({
    v: 1, sourceId: 'id-b', conversations: { c1: { ackedUpTo: -9 } },
  }));
  const t2 = new AdapterState(opts(d2));
  assert.equal(t2.stateUnavailable, false);
  assert.equal(t2.sourceId, 'id-b');
  assert.equal(t2.data.conversations.c1.needsReconcile, true);
  assert.equal(t2.syncStateValid('c1'), false);
  // 身份不可读（missing sourceId）：无配置证明不冒认残留 checkpoint。
  const d3 = dir();
  const u = new AdapterState(opts(d3, { sourceId: 'id-c' }));
  await u.flush();
  writeFileSync(join(d3, 'state.json'), JSON.stringify({ v: 1, conversations: {} }));
  const u2 = new AdapterState(opts(d3));
  assert.equal(u2.stateUnavailable, true);
  assert.equal(u2.sourceId, null);
  const u3 = new AdapterState(opts(d3, { sourceId: 'id-c' }));
  assert.equal(u3.stateUnavailable, false);
  assert.equal(u3.sourceId, 'id-c');
});

test('HF15-02 深层结构校验与合法旧版兼容', () => {
  for (const conv of [
    { ackedExtra: [1.5] }, { inflight: 'x' }, { counters: { ingested: -1 } },
    { humanEventIds: { k: 'x' } }, { retryWait: { 1: { attempts: 'x' } } },
    { ackEpoch: 7 }, 'not-object',
  ]) {
    const d = dir();
    writeFileSync(join(d, 'state.json'), JSON.stringify({
      v: 1, sourceId: 'deep-id', conversations: { c1: conv },
    }));
    const s = new AdapterState(opts(d));
    assert.equal(s.stateUnavailable, true, JSON.stringify(conv));
    assert.equal(s.sourceId, null);
  }
  // 合法旧格式缺可选字段 + 未知可选字段保留，不批量报损坏。
  const d = dir();
  writeFileSync(join(d, 'state.json'), JSON.stringify({
    sourceId: 'legacy-id', conversations: { c1: { ackedUpTo: 2, futureOpt: 1 } },
    humanFingerprints: {}, unknownTop: { keep: true },
  }));
  const s = new AdapterState(opts(d));
  assert.equal(s.stateUnavailable, false);
  assert.equal(s.sourceId, 'legacy-id');
  assert.deepEqual(s.data.unknownTop, { keep: true });
  assert.equal(s.data.conversations.c1.futureOpt, 1);
});

test('HF15-02 state 缺失/残留/checkpoint 坏与 symlink', async () => {
  // checkpoint 深层结构坏（哈希自洽也拒绝）：state 缺失不生成新 ID。
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'id-x' }));
  await s.flush();
  const cp = JSON.parse(readFileSync(join(d, 'state.checkpoint.json'), 'utf8'));
  cp.state.conversations = { c1: { ackedUpTo: 'bad' } };
  cp.stateSha256 = createHash('sha256').update(JSON.stringify(cp.state)).digest('hex');
  writeFileSync(join(d, 'state.checkpoint.json'), JSON.stringify(cp));
  const { unlinkSync } = await import('node:fs');
  unlinkSync(join(d, 'state.json'));
  const s2 = new AdapterState(opts(d));
  assert.equal(s2.stateUnavailable, true);
  assert.equal(s2.sourceId, null);
  assert.equal(existsSync(join(d, 'state.json')), false);
  // 只有 corrupt 残留：不是新根，不初始化。
  const d2 = dir();
  writeFileSync(join(d2, 'state.json.corrupt-abcdef123456'), '{bad');
  const t = new AdapterState(opts(d2));
  assert.equal(t.stateUnavailable, true);
  assert.equal(t.sourceId, null);
  // checkpoint symlink 不跟随恢复。
  const d3 = dir();
  const u = new AdapterState(opts(d3, { sourceId: 'id-y' }));
  await u.flush();
  const cpRaw = readFileSync(join(d3, 'state.checkpoint.json'));
  unlinkSync(join(d3, 'state.checkpoint.json'));
  writeFileSync(join(d3, 'elsewhere.json'), cpRaw);
  symlinkSync(join(d3, 'elsewhere.json'), join(d3, 'state.checkpoint.json'));
  writeFileSync(join(d3, 'state.json'), '{corrupt');
  const u2 = new AdapterState(opts(d3));
  assert.equal(u2.stateUnavailable, true);
  assert.equal(readFileSync(join(d3, 'state.json'), 'utf8'), '{corrupt');
});

test('HF15-02 checkpoint 无变化不重写、变化才写', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'id-z' }));
  await s.flush();
  const writes1 = s.stats.checkpointWrites;
  const bytes1 = s.stats.checkpointBytes;
  await s.flush();
  await s.flush();
  assert.equal(s.stats.checkpointWrites, writes1, '重复 flush 无变化不重写 checkpoint');
  assert.equal(s.stats.checkpointBytes, bytes1);
  s.conversation('c1');
  await s.flush();
  assert.ok(s.stats.checkpointWrites > writes1, '变化后 checkpoint 更新');
});

function badStateCombo() {
  const d = dir();
  writeFileSync(join(d, 'state.json'), '{bad-json');
  const state = new AdapterState(opts(d));
  const calls = [];
  const client = {
    connection: {},
    health: async () => ({ ok: true }),
    status: () => ({ state: 'mock' }),
    registerSource: async (body) => { calls.push({ method: 'POST', path: '/register', body }); return {}; },
    call: async (method, path, o = {}) => {
      calls.push({ method, path, body: o.body });
      const data = { committed: true, results: [], items: [] };
      return o.withMeta === true
        ? { data, meta: { instanceId: 'i1', scopedGovernance: 'scoped-governance-v1' } }
        : data;
    },
  };
  const config = resolveConfig({
    coreUrl: 'http://127.0.0.1:9', writePolicy: 'human_turn',
    writeAuthorizationPhrases: ['请记住'], projectBindAuthorizationPhrases: ['绑定'],
    collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: false,
  }, {});
  const collector = new Collector({ config, client, state, logger: silent, evidence: null });
  const tools = buildTools({
    config, client, state, collector, logger: silent, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  return { d, state, collector, calls, tool: (n) => tools.find((t) => t.name === n) };
}

test('HF15-02 坏状态真实组合：需身份工具零 HTTP、诊断/安全只读仍运行', async () => {
  const h = badStateCombo();
  assert.equal(h.state.stateUnavailable, true);
  assert.equal(h.state.sourceId, null);
  const exec = { callId: 'x', agent: { session: { id: 'sess' } } };
  const manage = { batchId: 'b', operations: [{ opId: 'o', action: 'retire', targetId: 'm', expectedRevision: 1, scope: 'global', scopeId: '*', reason: 'r', evidenceRefs: [] }] };
  for (const [name, args] of [
    ['memory_manage', manage],
    ['memory_manage', { batchId: 'b', receiptOffset: 0 }],
    ['memory_update', { action: 'forget', scope: 'global', scopeId: '*', targetId: 'm', expectedRevision: 1 }],
    ['memory_observation', { action: 'maintenance', mode: 'run' }],
    ['memory_observation', { action: 'maintenance', mode: 'rescan', scope: 'global', scopeId: '*' }],
    ['memory_observation', { action: 'maintenance', mode: 'legacy_register' }],
    ['memory_observation', { action: 'submit', scope: 'global', scopeId: '*', topicKey: 't', facetKey: 'f', granularity: 'aspect', kind: 'fact', text: 'x', sources: [{ memoryId: 'm1', revision: 1, role: 'support' }, { memoryId: 'm2', revision: 1, role: 'support' }], evidenceRefs: [{ eventId: 1, quote: 'q', role: 'direct' }, { eventId: 2, quote: 'q', role: 'direct' }] }],
    ['memory_observation', { action: 'candidates', scope: 'global', scopeId: '*' }],
    ['memory_evidence', {}],
    ['memory_detail', { memoryId: 'm' }],
    ['context_lookup', { userText: 'hi' }],
    ['task_update', { taskId: 't', expectedRevision: 1, progressUncertain: ['x'] }],
    ['project_bind', { projectId: 'p' }],
  ]) {
    const out = await h.tool(name).execute(args, exec);
    assert.equal(out.ok, false, `${name} ${JSON.stringify(out)}`);
    assert.equal(out.data?.reason ?? out.status, 'state_identity_unavailable', name);
  }
  // collector 注册/同步/探测零请求
  assert.equal(await h.collector.ensureRegistered({}, {}), false);
  await h.collector.flush();
  assert.equal(await h.collector.recheckIdentity(), false);
  const ack = await h.collector.ensureTurnEvidenceAcked('sess', 's0', { timeoutMs: 10 });
  assert.equal(ack.reason, 'state_identity_unavailable');
  assert.deepEqual(h.calls, [], `零 HTTP: ${JSON.stringify(h.calls)}`);
  assert.equal(readFileSync(join(h.d, 'state.json'), 'utf8'), '{bad-json');
  // 安全只读/诊断仍运行（不携 caller 身份）
  const search = await h.tool('memory_search').execute({ query: 'x' }, exec);
  assert.equal(search.ok, true, JSON.stringify(search));
  assert.ok(h.calls.every((c) => c.body?.callerContext === undefined));
  h.calls.length = 0;
  const status = await h.tool('umcm_status').execute({}, exec);
  assert.equal(status.ok, true);
  assert.equal(status.data.state.stateUnavailable, true);
  assert.equal(status.data.sourceId, null);
});

test('HF15-02 正常新根首轮不误杀（无 conversations 记录）', async () => {
  const d = dir();
  const state = new AdapterState(opts(d, { sourceId: 'fresh-src' }));
  assert.equal(state.identityReady, true);
  assert.deepEqual(state.conversations(), []);
  // 首轮与 Core 核对身份/代次（真实 reconcileIdentity 入口）：新根无
  // conversations 记录时不误杀，后续治理写 envelope 绑定该 epoch。
  state.reconcileIdentity({ dbId: 'db1', restoreEpoch: 'e1' });
  const calls = [];
  // HF16 真实 capabilities 形状（来源已绑定，global/scoped readiness 分开）
  // + 同响应 proof 头 meta（含 governanceWrite）。
  const caps = {
    enabled: true, scopedGovernanceV1: true, scopedGovernanceReasonV1: 'ready',
    governanceWriteV1: {
      protocolVersion: 1, path: '/v1/memory/governance-write/v1',
      operations: ['memory_update', 'memory_manage', 'observation_submit',
        'observation_rescan', 'observation_maintenance_run'],
      globalReady: true, globalReason: 'ready', scopedReady: true, scopedReason: 'ready',
      readiness: {
        memory_update: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
        memory_manage: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
        observation_submit: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
        observation_rescan: { globalReady: true, scopedReady: true, globalReason: 'ready', scopedReason: 'ready' },
        observation_maintenance_run: { globalReady: false, scopedReady: true, globalReason: 'binding_required', scopedReason: 'ready' },
      },
    },
    observation: { enabled: true, operations: ['candidates', 'submit', 'maintenance', 'detail'],
      maintenanceModes: ['status', 'run', 'rescan', 'diagnostics', 'foreground'] },
  };
  const meta = { instanceId: 'i1', callerGate: 'related-maintenance-v1',
    linkedGate: 'linked-current-v1', scopedGovernance: 'scoped-governance-v1',
    governanceWrite: 'governance-write-v1' };
  const client = {
    connection: {},
    call: async (method, path, o = {}) => {
      calls.push({ method, path, body: o.body });
      const data = path === '/v1/memory/capabilities'
        ? structuredClone(caps) : { committed: true, results: [] };
      return o.withMeta === true ? { data, meta } : data;
    },
  };
  const config = resolveConfig({
    coreUrl: 'http://127.0.0.1:9', collaborativeEnabled: true,
    observationEnabled: true, memorySkillEnabled: false,
  }, {});
  const collector = new Collector({ config, client, state, logger: silent, evidence: null });
  const tools = buildTools({
    config, client, state, collector, logger: silent, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: {} },
  });
  const out = await tools.find((t) => t.name === 'memory_manage').execute(
    { batchId: 'b', operations: [{ opId: 'o', action: 'retire', targetId: 'm', expectedRevision: 1, scope: 'global', scopeId: '*', reason: 'r', evidenceRefs: [] }] },
    { callId: 'x', agent: { session: { id: 'brand-new' } } },
  );
  assert.equal(out.ok, true, JSON.stringify(out));
  // HF16-02：global retire 为 target-bearing 写，走版本化治理写入口
  // envelope（不再旧 /v1/memory/manage）；新根身份在 request 内原样。
  assert.ok(!calls.some((c) => c.path === '/v1/memory/manage'), '零 legacy manage 发送');
  const gw = calls.find((c) => c.path === '/v1/memory/governance-write/v1');
  assert.equal(gw.body.operation, 'memory_manage');
  assert.equal(gw.body.expectedCoreInstanceId, 'i1');
  assert.equal(gw.body.restoreEpoch, 'e1');
  assert.equal(gw.body.callerContext.conversationId, 'brand-new');
  assert.equal(gw.body.request.sourceId, 'fresh-src');
  await state.flush();
});

test('HF15-02 插件 apply/stop 坏状态：工具已注册但零身份写、状态可诊断', async () => {
  const d = dir();
  writeFileSync(join(d, 'state.json'), JSON.stringify({
    v: 999, sourceId: 'future-src', conversations: {}, futureField: 1,
  }));
  const before = sha(join(d, 'state.json'));
  const host = new FakeHost();
  const dispose = plugin.apply(host, {
    coreUrl: 'http://127.0.0.1:9', token: 'test-token-123456',
    stateDir: d, logLevel: 'silent', collaborativeEnabled: true,
    observationEnabled: true,
  });
  const session = new FakeSession({ id: 'sess-1' });
  host.emit('session/created', session);
  const out = await host.executeTool('memory_manage', {
    batchId: 'b',
    operations: [{ opId: 'o', action: 'retire', targetId: 'm', expectedRevision: 1, scope: 'global', scopeId: '*', reason: 'r', evidenceRefs: [] }],
  }, { session });
  assert.equal(out.ok, false);
  assert.equal(out.data.reason, 'state_identity_unavailable');
  const status = await host.executeTool('umcm_status', {}, { session });
  assert.equal(status.data.state.stateUnavailable, true);
  assert.equal(status.data.sourceId, null);
  await dispose();
  assert.equal(sha(join(d, 'state.json')), before);
});

test('HF15-02 preserved 副本冲突不覆盖、IO 写失败保留 dirty 与原件', async () => {
  const d = dir();
  const s = new AdapterState(opts(d, { sourceId: 'id-p' }));
  await s.flush();
  const corrupt = '{"v":1,"sourceId":"id-p","convers';
  writeFileSync(join(d, 'state.json'), corrupt);
  const sha12 = createHash('sha256').update(corrupt).digest('hex').slice(0, 12);
  writeFileSync(join(d, `state.json.corrupt-${sha12}`), 'different-bytes');
  const s2 = new AdapterState(opts(d));
  assert.equal(s2.stateUnavailable, true);
  assert.equal(readFileSync(join(d, 'state.json'), 'utf8'), corrupt);
  assert.equal(readFileSync(join(d, `state.json.corrupt-${sha12}`), 'utf8'), 'different-bytes');
  // IO 注入失败：flush 如实失败、dirty 保留、原件不变
  const d2 = dir();
  const failingIo = {
    mkdir: async () => {},
    writeFile: async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); },
    chmod: async () => {}, rename: async () => {}, unlink: async () => {},
  };
  const t = new AdapterState(opts(d2, { sourceId: 'id-io', io: failingIo }));
  const flushed = await t.flush();
  assert.equal(flushed.flushed, false);
  assert.equal(flushed.reason, 'write_failed');
  assert.equal(t.dirty, true);
  assert.equal(existsSync(join(d2, 'state.json')), false);
});
