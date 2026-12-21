/**
 * HF26 S1/S3/S4 定向用例（零模型；mock 宿主明确非 Go 实机）。
 * S1: session 读取瞬态失败结构化 unavailable，不假装空会话。
 * S3: relatedMaintenance prepare 按真实 Agent 可见集一次加载缺项。
 * S4: render 同源去重（guidance/note/sourceMemoryIds/relatedCount）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readSessionEvents, detectSessionApi, sessionIdOf } from '../lib/session-source.js';
import {
  prepareForRelatedMaintenance, attachRelatedMaintenancePrepare,
  renderResult, projectStructuredData, buildTools,
} from '../lib/tools.js';
import { resolveConfig } from '../lib/config.js';

const enoent = () => Object.assign(new Error("ENOENT: no such file or directory, open 'session.v4.jsonl.zstd'"), { code: 'ENOENT' });

test('HF26 S1: ENOENT 双入口失败=unavailable+errorCode，真实空会话=ok', () => {
  const bad = readSessionEvents({
    snapshotEvents() { throw enoent(); },
    get events() { throw enoent(); },
  });
  assert.deepEqual(bad, {
    events: [], via: 'none', status: 'unavailable', errorCode: 'ENOENT', retryable: true,
  });
  const empty = readSessionEvents({ events: [] });
  assert.equal(empty.status, 'ok');
  assert.equal(empty.via, 'events');
  assert.deepEqual(empty.events, []);
  const degraded = readSessionEvents({
    snapshotEvents() { throw enoent(); },
    events: [{ seq: 1 }],
  });
  assert.equal(degraded.status, 'ok');
  assert.equal(degraded.degradedFrom, 'ENOENT');
  assert.equal(readSessionEvents(null).status, 'unavailable');
  assert.equal(readSessionEvents({ snapshotEvents: () => 'nope', events: 42 }).errorCode, 'snapshot_invalid');
});

test('HF26 S1: detect/sessionId getter 抛错不传播', () => {
  const session = {
    get events() { throw enoent(); },
    get header() { throw enoent(); },
    get id() { throw enoent(); },
  };
  assert.deepEqual(detectSessionApi(session), {
    snapshotEvents: false, events: false, firstLiveSeq: false,
    headerSeedLength: false, headerParentSession: false, headerOrigin: false,
  });
  assert.equal(sessionIdOf(session), null);
});

const hintRm = () => ({
  total: 0, returned: 0, hasMore: false, coverage: 'related_only', items: [],
  consolidationHint: {
    kind: 'consider_consolidation', scope: 'global', scopeId: '*',
    sourceMemoryIds: ['m1', 'm2', 'm3'],
    sources: [{ memoryId: 'm1', revision: 1 }, { memoryId: 'm2', revision: 1 }, { memoryId: 'm3', revision: 2 }],
    independentSources: 3, nextStep: 'assess_consolidation_value',
    guidance: 'hint guidance',
    path: {
      candidates: { tool: 'memory_observation', action: 'candidates', scope: 'global', scopeId: '*', focusMemoryId: 'm1' },
      evidence: { tool: 'memory_evidence', targetEvidenceMode: 'linked_current', evidenceScope: 'linked_only', targets: [{ memoryId: 'm1', revision: 1 }] },
      submit: { tool: 'memory_observation', action: 'submit', scope: 'global', scopeId: '*' },
    },
  },
});
const lazyCap = (visible) => ({
  effective: 'lazy', available: true, loaderName: 'umcm_tools',
  visibleNames: visible,
  hiddenNames: ['memory_observation', 'memory_evidence', 'memory_manage', 'memory_detail'],
  residentNames: ['context_lookup', 'memory_search', 'memory_update'],
  allNames: ['context_lookup', 'memory_search', 'memory_update', 'memory_observation', 'memory_evidence'],
});

test('HF26 S3: lazy 缺两项一次 load；已载一项只补缺项；全载/full/未知无建议', () => {
  const rm = hintRm();
  assert.deepEqual(
    prepareForRelatedMaintenance(rm, lazyCap(['context_lookup', 'memory_search', 'umcm_tools'])),
    {
      tool: 'umcm_tools',
      args: { load: ['memory_observation', 'memory_evidence'] },
      when: '满足归纳条件（同方面、多独立证据、稳定复用价值）时先一次加载缺项，下一步按 path 执行；不满足则正常结束，不自动归纳。',
    });
  assert.deepEqual(
    prepareForRelatedMaintenance(rm, lazyCap(['memory_observation', 'umcm_tools'])).args.load,
    ['memory_evidence']);
  assert.equal(prepareForRelatedMaintenance(rm,
    lazyCap(['memory_observation', 'memory_evidence', 'umcm_tools'])), null);
  assert.equal(prepareForRelatedMaintenance(rm,
    { ...lazyCap([]), effective: 'full', loaderName: null }), null);
  assert.equal(prepareForRelatedMaintenance(rm, null), null);
  assert.equal(prepareForRelatedMaintenance(rm,
    { ...lazyCap([]), available: false, visibleNames: null }), null);
  assert.equal(prepareForRelatedMaintenance({ items: [], total: 0 }, lazyCap([])), null);
  // 未启用工具不在 hidden 目录：不建议加载不存在的工具
  const capNoObs = { ...lazyCap(['umcm_tools']), hiddenNames: ['memory_evidence'] };
  assert.deepEqual(prepareForRelatedMaintenance(rm, capNoObs).args.load, ['memory_evidence']);
});

test('HF26 S3: pending item path 同一算法；prefix 实际名', () => {
  const rm = {
    total: 1, returned: 1, hasMore: false, coverage: 'related_only',
    items: [{
      identityId: 'id1', scope: 'global', scopeId: '*', nextStep: 'reverify',
      path: {
        detail: { tool: 'memory_observation', action: 'detail', identityId: 'id1' },
        evidence: { tool: 'memory_evidence', targets: [{ memoryId: 'm1', revision: 1 }] },
        submit: { tool: 'memory_observation', action: 'submit', reverify: true, identityId: 'id1' },
      },
    }],
  };
  const cap = {
    effective: 'lazy', available: true, loaderName: 'x_umcm_tools',
    visibleNames: ['x_context_lookup', 'x_umcm_tools'],
    hiddenNames: ['x_memory_observation', 'x_memory_evidence'],
  };
  const prep = prepareForRelatedMaintenance(rm, cap, 'x_');
  assert.equal(prep.tool, 'x_umcm_tools');
  assert.deepEqual(prep.args.load, ['x_memory_observation', 'x_memory_evidence']);
  assert.ok(prep.when.includes('加载不等于授权'));
});

test('HF26 S3: attach 覆盖 Core 自带 prepare；无缺项删除；render 投影保留', () => {
  const data = { result: { items: [], relatedMaintenance: { ...hintRm(), prepare: { tool: 'evil', args: { load: ['x'] } } } } };
  const attached = attachRelatedMaintenancePrepare(data, lazyCap(['umcm_tools']));
  assert.equal(attached.result.relatedMaintenance.prepare.tool, 'umcm_tools');
  const rendered = renderResult({}, { ok: true, status: 'ok', message: '', data: attached }, 100000)[0].text;
  const parsed = JSON.parse(rendered.slice(rendered.indexOf('\n') + 1));
  assert.deepEqual(parsed.result.relatedMaintenance.prepare.args.load,
    ['memory_observation', 'memory_evidence']);
  const none = attachRelatedMaintenancePrepare(data,
    lazyCap(['memory_observation', 'memory_evidence', 'umcm_tools']));
  assert.equal(none.result.relatedMaintenance.prepare, undefined);
});

test('HF26 S4: guidance/note 同文只留首项，纯重复计数省略，identity 保留', () => {
  const item = (i) => ({
    identityId: `id${i}`, scope: 'global', scopeId: '*', topicKey: 't', facetKey: 'f',
    currentMemoryId: `c${i}`, currentRevision: 1, expectedGeneration: 2,
    restoreEpoch: 'epoch-1', nextStep: 'reverify', relatedMemoryIds: ['m1'], relatedCount: 1,
    guidance: 'same guidance',
    path: {
      detail: { tool: 'memory_observation', action: 'detail', identityId: `id${i}` },
      evidence: { tool: 'memory_evidence', note: 'same note', targets: [{ memoryId: 'm1', revision: 1 }] },
      submit: { tool: 'memory_observation', action: 'submit', identityId: `id${i}`, expectedGeneration: 2, restoreEpoch: 'epoch-1' },
    },
  });
  const out = projectStructuredData({
    result: {
      items: [], coverage: 'complete',
      relatedMaintenance: {
        total: 2, returned: 2, hasMore: false, coverage: 'related_only',
        items: [item(1), item(2)], consolidationHint: hintRm().consolidationHint,
      },
    },
  });
  const rm = out.result.relatedMaintenance;
  assert.equal(rm.items[0].guidance, 'same guidance');
  assert.equal(rm.items[1].guidance, undefined);
  assert.equal(rm.items[0].path.evidence.note, 'same note');
  assert.equal(rm.items[1].path.evidence.note, undefined);
  assert.equal(rm.items[0].relatedCount, undefined);
  assert.deepEqual(rm.items[0].relatedMemoryIds, ['m1']);
  assert.equal(rm.items[1].identityId, 'id2');
  assert.equal(rm.items[1].path.submit.expectedGeneration, 2);
  assert.equal(rm.consolidationHint.sourceMemoryIds, undefined, 'sources 已承载');
  assert.equal(rm.consolidationHint.sources.length, 3);
  assert.equal(rm.consolidationHint.independentSources, 3);
});

test('HF26 S3 execute: memory_search 回执按 exec.agent 可见集注入 prepare', async () => {
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const config = resolveConfig(
    { exposureStrategy: 'lazy', collaborativeEnabled: true, observationEnabled: true }, {});
  const agent = { id: 'agent-x', session: { id: 'conv-x' } };
  const tools = buildTools({
    config,
    client: {
      call: async (method, path) => {
        if (path === '/v1/memory/capabilities') return {};
        return { items: [], coverage: 'complete', relatedMaintenance: hintRm() };
      },
      health: async () => ({}), status: () => ({}),
    },
    state: {
      sourceId: 'src-x', identityReady: true, coreIdentity: {},
      conversations: () => [['conv-x', {}]], syncStateValid: () => true,
      summary: () => ({}),
    },
    collector: {
      status: () => ({}), turnHuman: () => null, sessions: new Map(),
      currentTurnKey: () => 'turn-1',
    },
    logger, evidence: null,
    runtime: {
      capabilities: {}, versions: {}, facts: {},
      agentTools: (a) => (a === agent ? lazyCap(['context_lookup', 'memory_search', 'umcm_tools']) : null),
    },
  });
  const search = tools.find((t) => t.name === 'memory_search');
  const out = await search.execute({ query: '媒材' }, { agent, callId: 'c1' });
  assert.deepEqual(out.data.result.relatedMaintenance.prepare.args.load,
    ['memory_observation', 'memory_evidence']);
  const rendered = search.output.render({ query: '媒材' }, out)[0].text;
  assert.ok(rendered.includes('"prepare"'), 'render 投影含 prepare');
  // 其他 Agent 无可见集信息：保守无建议，不借用他人可见集
  const out2 = await search.execute({ query: '媒材' }, { agent: { id: 'other', session: { id: 'conv-x' } }, callId: 'c2' });
  assert.equal(out2.data.result.relatedMaintenance.prepare, undefined);
});

test('HF26 S3 exposure: agentToolCapability 实查可见集，未知保守', async () => {
  const { setupExposure } = await import('../lib/exposure.js');
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  class Registry {
    constructor() { this.defs = new Map(); this.perAgent = new WeakMap(); }
    register(def) { this.defs.set(def.name, def); return () => this.defs.delete(def.name); }
    getAll(agent) {
      if (!agent) return [...this.defs.values()];
      return [...(this.perAgent.get(agent) ?? [])].map((n) => this.defs.get(n)).filter(Boolean);
    }
    set(agent, names) { this.perAgent.set(agent, new Set(names)); }
  }
  const mkHost = () => {
    const root = new Map(); const included = new Set(); const listeners = new Map();
    const host = {
      agentsList: [],
      tools: {
        register: (def) => { root.set(def.name, def); return () => root.delete(def.name); },
        include: (reg) => { included.add(reg); return () => included.delete(reg); },
        getAll: (agent) => [...root.values(), ...[...included].flatMap((r) => r.getAll(agent))],
      },
      get: (name) => (name === 'agents' ? { list: () => [...host.agentsList] } : host.tools),
      on: (ev, h) => {
        listeners.set(ev, [...(listeners.get(ev) ?? []), h]);
        return () => listeners.set(ev, listeners.get(ev).filter((x) => x !== h));
      },
    };
    return host;
  };
  const mkTools = (raw) => {
    const config = resolveConfig(raw, {});
    return {
      config,
      tools: buildTools({
        config,
        client: { call: async () => ({}), health: async () => ({}), status: () => ({}) },
        state: { sourceId: 's', coreIdentity: {}, summary: () => ({}) },
        collector: { status: () => ({}), turnHuman: () => null, sessions: new Map() },
        logger, evidence: null, runtime: { capabilities: {}, versions: {}, facts: {} },
      }),
    };
  };
  // lazy: 初始仅常驻+loader 可见
  const host = mkHost();
  const agent = { id: 'a1' }; host.agentsList = [agent];
  const lazy = mkTools({ exposureStrategy: 'lazy', collaborativeEnabled: true, observationEnabled: true });
  const handle = setupExposure({
    ctx: host, tools: lazy.tools, config: lazy.config, logger,
    loadNativeRegistry: () => Registry,
  });
  assert.equal(handle.effective, 'lazy');
  const cap = handle.agentToolCapability(agent);
  assert.equal(cap.available, true);
  assert.equal(cap.loaderName, 'umcm_tools');
  assert.deepEqual([...cap.visibleNames].sort(),
    ['context_lookup', 'memory_search', 'memory_update', 'umcm_tools']);
  assert.ok(cap.hiddenNames.includes('memory_observation'));
  // 未知 agent 对象（未 created）：getAll 返回空集 -> loader 不可见，不建议
  const capUnknown = handle.agentToolCapability({ id: 'never-created' });
  assert.equal(capUnknown.loaderName, null);
  assert.equal(prepareForRelatedMaintenance(hintRm(), capUnknown), null);
  assert.equal(handle.agentToolCapability(null).available, false);
  handle.dispose();
  assert.equal(handle.agentToolCapability(agent).available, false, 'dispose 后未知保守');
  // full: 全部可见、无 loader、无 prepare
  const host2 = mkHost();
  const full = mkTools({ collaborativeEnabled: true, observationEnabled: true });
  const handle2 = setupExposure({ ctx: host2, tools: full.tools, config: full.config, logger });
  const capFull = handle2.agentToolCapability(agent);
  assert.equal(capFull.effective, 'full');
  assert.equal(capFull.loaderName, null);
  assert.ok(capFull.visibleNames.includes('memory_observation'));
  assert.equal(prepareForRelatedMaintenance(hintRm(), capFull), null);
  handle2.dispose();
});
