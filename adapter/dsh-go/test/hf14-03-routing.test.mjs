/**
 * HF14-03 统一能力路由 + lazyResidentProfile=read_only (B3)。
 * 声明：MockAgentToolRegistry/MockHost 按已验证公开语义构造，非宿主实机；
 * 业务 definitions 为真实 buildTools 产出，注册走真实 setupExposure。
 * 自然语言自主选工具（F03 等）仍须真实 Go 实机，本文件不冒充。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from '../lib/config.js';
import { buildTools } from '../lib/tools.js';
import { setupExposure, planExposure, buildLoaderDefinition } from '../lib/exposure.js';
import { CAPABILITY_ROUTING, LOADER_CATALOG_LABELS } from '../lib/skill-guidance.js';
import { buildOrCheck, parseCapabilityRouting } from '../scripts/build-skill-guidance.mjs';
import {
  checkGoProfile, experimentLabel, expectedUmcmTools, generateGoProfiles,
  HOST_EVIDENCE_SCHEMA, UMCM_SKILL_NAME,
} from '../scripts/go-profile-lib.mjs';
import { tempDir } from './harness.mjs';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const ON = { collaborativeEnabled: true, observationEnabled: true, memorySkillEnabled: true };

function makeTools(rawConfig = {}) {
  const config = resolveConfig(rawConfig, {});
  const tools = buildTools({
    config,
    client: {
      call: async () => ({}),
      health: async () => ({ ready: true, apiVersion: 1 }),
      status: () => ({ state: 'connected', ready: true, apiVersion: 1 }),
    },
    state: {
      sourceId: 'hf14-test-src', registered: true, coreIdentity: {},
      summary: () => ({ sourceId: 'hf14-test-src' }),
    },
    collector: {
      status: () => ({ sessions: [] }), currentTurnKey: () => 'turn-1',
      turnHuman: () => null, sessions: new Map(),
    },
    logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: null },
  });
  return { config, tools };
}

class MockRegistry {
  static instances = [];
  constructor() {
    this.defs = new Map(); this.perAgent = new WeakMap();
    MockRegistry.instances.push(this);
  }
  register(def) {
    if (this.defs.has(def.name)) throw new Error('duplicate');
    this.defs.set(def.name, def);
    return () => { this.defs.delete(def.name); };
  }
  getAll(agent) {
    if (!agent) return [...this.defs.values()];
    return [...(this.perAgent.get(agent) ?? new Set())]
      .map((n) => this.defs.get(n)).filter(Boolean);
  }
  set(agent, names) {
    for (const n of names) if (!this.defs.has(n)) throw new Error(`unknown ${n}`);
    this.perAgent.set(agent, new Set(names));
  }
}
class MockHost {
  constructor() {
    this.root = new Map(); this.included = new Set();
    this.listeners = new Map(); this.agentsList = [];
    this.tools = {
      register: (def) => {
        if (this.root.has(def.name)) throw new Error('duplicate');
        this.root.set(def.name, def);
        return () => { this.root.delete(def.name); };
      },
      include: (registry) => {
        this.included.add(registry);
        return () => { this.included.delete(registry); };
      },
      getAll: (agent) => {
        const out = [...this.root.values()];
        for (const r of this.included) out.push(...r.getAll(agent));
        return out;
      },
    };
    this.services = { tools: this.tools, agents: { list: () => [...this.agentsList] } };
  }
  on(event, handler) {
    const list = this.listeners.get(event) ?? [];
    list.push(handler); this.listeners.set(event, list);
    return () => {
      this.listeners.set(event, (this.listeners.get(event) ?? []).filter((h) => h !== handler));
    };
  }
  get(name) { return this.services[name]; }
  visible(agent) { return this.tools.getAll(agent).map((d) => d.name); }
  def(agent, name) { return this.tools.getAll(agent).find((d) => d.name === name); }
}
async function setup(rawConfig) {
  const host = new MockHost();
  const agent = { id: 'agent-1' };
  host.agentsList = [agent];
  const { config, tools } = makeTools(rawConfig);
  const handle = setupExposure({
    ctx: host, tools, config, logger,
    loadNativeRegistry: () => MockRegistry,
  });
  await handle.ready;
  return { host, agent, config, tools, handle };
}

test('HF14-03 config: 默认 default/full 不变, read_only 仅 lazy, 非法明确报错', () => {
  assert.equal(resolveConfig({}, {}).lazyResidentProfile, 'default');
  assert.equal(resolveConfig({}, {}).exposureStrategy, 'full');
  assert.equal(resolveConfig({ exposureStrategy: 'lazy' }, {}).lazyResidentProfile, 'default');
  assert.equal(resolveConfig(
    { exposureStrategy: 'lazy', lazyResidentProfile: 'read_only' }, {}).lazyResidentProfile,
  'read_only');
  assert.throws(() => resolveConfig({ lazyResidentProfile: 'read_only' }, {}), /仅适用于/);
  assert.throws(() => resolveConfig(
    { exposureStrategy: 'lazy', lazyResidentProfile: 'nope' }, {}), /lazyResidentProfile/);
  assert.throws(() => planExposure({
    tools: [{ name: 'context_lookup' }],
    config: { exposureStrategy: 'lazy', lazyResidentProfile: 'x' },
  }), /lazyResidentProfile/);
});

test('HF14-03 plan 同源: A15/B4/B3/D0 与 go-profile expected 一致', () => {
  const { tools } = makeTools({ ...ON, exposureStrategy: 'full' });
  assert.equal(tools.length, 15);
  const planA = planExposure({ tools, config: { exposureStrategy: 'full' } });
  assert.deepEqual([...planA.allNames].sort(), [...expectedUmcmTools('A')].sort());
  const planB4 = planExposure({ tools, config: { exposureStrategy: 'lazy' } });
  assert.deepEqual([...planB4.residentNames, planB4.loaderName],
    ['context_lookup', 'memory_search', 'memory_update', 'umcm_tools']);
  assert.deepEqual(expectedUmcmTools('B'), [...planB4.residentNames, planB4.loaderName]);
  const planB3 = planExposure({
    tools, config: { exposureStrategy: 'lazy', lazyResidentProfile: 'read_only' },
  });
  assert.deepEqual([...planB3.residentNames, planB3.loaderName],
    ['context_lookup', 'memory_search', 'umcm_tools']);
  assert.deepEqual(expectedUmcmTools('B', 'read_only'),
    [...planB3.residentNames, planB3.loaderName]);
  assert.ok(planB3.hiddenNames.includes('memory_update'), 'B3 memory_update 可加载');
  assert.deepEqual(expectedUmcmTools('D'), []);
  assert.equal(experimentLabel('A'), 'A-full');
  assert.equal(experimentLabel('B'), 'B4-lazy');
  assert.equal(experimentLabel('B', 'read_only'), 'B3-read_only');
  assert.equal(experimentLabel('D'), 'D-off');
  // loader 标签来自路由表唯一来源
  assert.equal(planB4.catalog.find((c) => c.name === 'memory_manage').label,
    '新增/更新合法事实，也负责纠正、合并、补证据');
  assert.equal(planB3.catalog.find((c) => c.name === 'memory_update').label,
    LOADER_CATALOG_LABELS['memory.update']);
});

test('HF14-03 路由表投射: 常驻描述/loader/SKILL 同源, 协作关不指向不可用入口', () => {
  const routes = Object.fromEntries(CAPABILITY_ROUTING.map((r) => [r.id, r]));
  assert.deepEqual(routes.collaborative_write.tools,
    ['memory_manage', 'memory_evidence', 'memory_detail']);
  assert.match(routes.collaborative_write.text, /不需用户说「请记住」/);
  assert.match(routes.explicit_control.text, /memory_update/);
  assert.match(routes.direct.text, /直接答/);

  const { tools } = makeTools({ ...ON, exposureStrategy: 'lazy' });
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  for (const n of ['context_lookup', 'memory_search']) {
    assert.match(byName[n].description, /memory_manage\+memory_evidence/, n);
    assert.match(byName[n].description, /不需请记住/, n);
    assert.match(byName[n].description, /memory_update 仅明确/, n);
  }
  assert.match(byName.memory_update.description, /仅用户当轮明确记忆控制/);
  assert.match(byName.memory_update.description, /自主记录新事实走 memory_manage\+memory_evidence/);
  assert.match(byName.memory_manage.description, /新增\/更新合法事实/);
  assert.match(byName.memory_manage.description, /不需请记住/);

  const plan = planExposure({ tools, config: { exposureStrategy: 'lazy' } });
  const loader = buildLoaderDefinition({
    plan, config: {}, getRegistry: () => null, isDisposed: () => false,
  });
  assert.match(loader.description, /memory_manage（新增\/更新合法事实/);
  assert.match(loader.description, /新事实一次加载 memory_manage\+memory_evidence/);
  assert.match(loader.description, /归纳一次加载 memory_observation\+memory_evidence/);

  // 协作关: update 描述与 loader 均不指向 manage
  const off = makeTools({ exposureStrategy: 'lazy', memorySkillEnabled: true });
  const offBy = Object.fromEntries(off.tools.map((t) => [t.name, t]));
  assert.doesNotMatch(offBy.memory_update.description, /memory_manage/);
  assert.match(offBy.memory_update.description, /协作未开启/);
  const offPlan = planExposure({ tools: off.tools, config: { exposureStrategy: 'lazy' } });
  const offLoader = buildLoaderDefinition({
    plan: offPlan, config: {}, getRegistry: () => null, isDisposed: () => false,
  });
  assert.doesNotMatch(offLoader.description, /memory_manage/);
});

test('HF14-03 guidance --check 同口径 + 路由解析完整', () => {
  const skillPath = fileURLToPath(new URL('../skill/umcm-memory-management/SKILL.md', import.meta.url));
  const outPath = fileURLToPath(new URL('../lib/skill-guidance.js', import.meta.url));
  const { changed } = buildOrCheck({ skillPath, outPath, check: true });
  assert.equal(changed, false);
  const routing = parseCapabilityRouting(readFileSync(skillPath, 'utf8'));
  assert.equal(routing.routes.length, 5);
  assert.equal(Object.keys(routing.labels).length, 13);
});

test('HF14-03 真注册层 A15 full agent-visible + status capability 短字段', async () => {
  const { host, agent, handle } = await setup({ ...ON, exposureStrategy: 'full' });
  assert.equal(host.visible(agent).length, 15);
  const snap = handle.snapshot(agent);
  assert.equal(snap.effective, 'full');
  assert.equal(snap.capability.writeEntry, 'memory_manage+memory_evidence');
  assert.equal(snap.capability.collaborative, true);
  assert.equal(snap.capability.observation, true);
  assert.equal(snap.capability.loader, null);
  const status = await host.def(agent, 'umcm_status').execute({ detail: 'summary' }, { agent });
  assert.equal(status.data.capability.mode, 'full');
  assert.equal(status.data.exposure.lazyResidentProfile, 'default');
  handle.dispose();
});

test('HF14-03 真注册层 B4 旧可用: 初始4, loader 一次加载 manage+evidence', async () => {
  const { host, agent, handle } = await setup({ ...ON, exposureStrategy: 'lazy' });
  assert.deepEqual(host.visible(agent).sort(),
    ['context_lookup', 'memory_search', 'memory_update', 'umcm_tools']);
  const loader = host.def(agent, 'umcm_tools');
  const res = await loader.execute({ load: ['memory_manage', 'memory_evidence'] }, { agent });
  assert.deepEqual(res.newlyLoaded.sort(), ['memory_evidence', 'memory_manage']);
  assert.ok(host.visible(agent).includes('memory_manage'));
  assert.equal(handle.snapshot(agent).capability.lazyResidentProfile, 'default');
  handle.dispose();
});

test('HF14-03 真注册层 B3: 初始3, loader 加载 memory_update 同 schema/权限拒绝', async () => {
  const b4 = makeTools({ ...ON, exposureStrategy: 'lazy' });
  const b4Update = b4.tools.find((t) => t.name === 'memory_update');
  const { host, agent, handle } = await setup({
    ...ON, exposureStrategy: 'lazy', lazyResidentProfile: 'read_only',
  });
  assert.deepEqual(host.visible(agent).sort(),
    ['context_lookup', 'memory_search', 'umcm_tools']);
  assert.equal(handle.snapshot(agent).agentVisibleCount, 3);
  const loader = host.def(agent, 'umcm_tools');
  assert.match(loader.description, /明确控制加载 memory_update/);
  assert.match(loader.description, /memory_update（明确用户记忆控制/);
  const res = await loader.execute({ load: ['memory_update'] }, { agent });
  assert.deepEqual(res.newlyLoaded, ['memory_update']);
  const update = host.def(agent, 'memory_update');
  assert.deepEqual(update.parameters, b4Update.parameters, 'B3 memory_update schema 与 B4 相同');
  assert.equal(update.description, b4Update.description);
  // 同权限路径: 无当轮真人授权 -> authorization_required 拒绝（不放宽）
  const denied = await update.execute(
    { action: 'create', scope: 'global', scopeId: '*', subjectKey: 'x', kind: 'fact', text: 'y' },
    { agent });
  assert.equal(denied.ok, false);
  assert.match(JSON.stringify(denied), /authorization_required/);
  const statusLoader = await loader.execute({ load: ['umcm_status'] }, { agent });
  assert.deepEqual(statusLoader.newlyLoaded, ['umcm_status']);
  const status = await host.def(agent, 'umcm_status').execute({ detail: 'summary' }, { agent });
  assert.equal(status.data.capability.lazyResidentProfile, 'read_only');
  assert.equal(status.data.capability.loader, 'umcm_tools');
  handle.dispose();
});

/* ---- go-profile 生成器/preflight B3/B4 ---- */
const ADAPTER_PKG = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const OFFICIAL = fileURLToPath(new URL('../skill/umcm-memory-management', import.meta.url));
function makeSpec(bExtra = {}) {
  const root = tempDir('hf14-');
  const hostRoot = join(root, 'host-preset', 'skills');
  mkdirSync(join(hostRoot, 'host-builtin-skill'), { recursive: true });
  writeFileSync(join(hostRoot, 'host-builtin-skill', 'SKILL.md'),
    '---\nname: host-builtin-skill\nversion: 1.0.0\n---\n', 'utf8');
  const commonSrc = join(root, 'common-src', 'common-skill');
  mkdirSync(commonSrc, { recursive: true });
  writeFileSync(join(commonSrc, 'SKILL.md'),
    '---\nname: common-skill\nversion: 1.0.0\n---\n', 'utf8');
  const testRoot = join(root, 'test-root');
  return {
    testRoot,
    spec: {
      runId: 'hf14-test-01', testRoot, hostSkillRoots: [hostRoot],
      adapterPackageDir: ADAPTER_PKG,
      commonSkills: [{ name: 'common-skill', sourceDir: commonSrc }],
      standard: {
        inherited: {
          model: 'fixture-model', writePolicy: 'human_turn',
          writeAuthorizationPhrases: ['fixture-phrase'],
          collaborativeEnabled: true, observationEnabled: true,
        },
      },
      groups: {
        A: { coreUrl: 'http://127.0.0.1:18766', sourceId: 'dsh-go-hf14-a', exposureStrategy: 'full' },
        B: {
          coreUrl: 'http://127.0.0.1:18767', sourceId: 'dsh-go-hf14-b',
          nativeRegistryHostAnchor: 'host-anchor-fixture', exposureStrategy: 'lazy', ...bExtra,
        },
        D: {},
      },
    },
  };
}
function bindingOf(testRoot, g) {
  return JSON.parse(readFileSync(
    join(testRoot, 'groups', g, 'profile', 'umcm-go-profile.json'), 'utf8'));
}
function hostEvidence(binding) {
  const group = binding.group;
  const umcmDir = join(binding.skillRoot, UMCM_SKILL_NAME);
  const ev = {
    schema: HOST_EVIDENCE_SCHEMA, runId: binding.runId, group,
    agentId: 'diagnostic-agent-fixture',
    catalog: {
      available_skills: group === 'D'
        ? ['common-skill', 'host-builtin-skill']
        : [UMCM_SKILL_NAME, 'common-skill', 'host-builtin-skill'],
    },
    tools: { umcmToolNames: [...binding.expectedUmcmTools] },
  };
  if (group === 'D') {
    ev.skillReadFailure = { attempted: true, ok: false, error: 'skill not found' };
  } else {
    ev.exposure = {
      requested: binding.adapter.exposureStrategy,
      effective: binding.adapter.exposureStrategy,
      lazyResidentProfile: binding.adapter.lazyResidentProfile,
      fallbackReason: null,
      resolverMode: group === 'A' ? null : 'host_anchor',
      ...(group === 'B' ? { capabilityCheck: 'ok', moduleIdentity: 'fixture', packageVersion: '1.0.0' } : {}),
    };
    if (group === 'B') ev.tools.capturedBeforeLoader = true;
    ev.status = {
      coreVersion: binding.productVersion, adapterVersion: binding.productVersion,
      schema: '008', sourceId: binding.adapter.sourceId, workerState: 'paused_no_model',
    };
    ev.skillRead = {
      baseDirectory: umcmDir,
      body: readFileSync(join(OFFICIAL, 'SKILL.md'), 'utf8'),
      references: binding.officialSkill.references.map((rel) => ({
        path: rel, realpath: join(umcmDir, rel), readable: true,
        sha256: binding.officialSkill.fileHashes[rel],
      })),
    };
  }
  return ev;
}

test('HF14-03 go-profile B4 默认生成/preflight: A15/B4/D0, A无resolver/D无status不假UNKNOWN', () => {
  const { spec, testRoot } = makeSpec();
  generateGoProfiles(spec);
  const [a, b, d] = ['A', 'B', 'D'].map((g) => bindingOf(testRoot, g));
  assert.equal(a.expectedUmcmTools.length, 15);
  assert.equal(a.experimentLabel, 'A-full');
  assert.deepEqual(b.expectedUmcmTools,
    ['context_lookup', 'memory_search', 'memory_update', 'umcm_tools']);
  assert.equal(b.experimentLabel, 'B4-lazy');
  assert.equal(b.adapter.lazyResidentProfile, 'default');
  assert.ok(!readFileSync(b.patchPath, 'utf8').includes('lazyResidentProfile'),
    'B4 patch 不写新键（旧形态不变）');
  assert.deepEqual(d.expectedUmcmTools, []);
  assert.equal(d.experimentLabel, 'D-off');
  for (const binding of [a, b, d]) {
    const pre = checkGoProfile(binding, hostEvidence(binding));
    assert.equal(pre.verdict, 'PASS',
      `${binding.group}: ${JSON.stringify(pre.checks.filter((c) => c.status !== 'PASS' && c.status !== 'N/A' && c.status !== 'INFO'))}`);
  }
  const preA = checkGoProfile(a, hostEvidence(a));
  assert.ok(preA.checks.some((c) => c.id === 'host-resolver' && c.status === 'N/A'));
  const preD = checkGoProfile(d, hostEvidence(d));
  assert.ok(preD.checks.some((c) => c.id === 'host-status' && c.status === 'N/A'));
});

test('HF14-03 go-profile B3 生成/preflight: expected3, patch 写 read_only, 目录含 memory_update', () => {
  const { spec, testRoot } = makeSpec({ lazyResidentProfile: 'read_only' });
  generateGoProfiles(spec);
  const b = bindingOf(testRoot, 'B');
  assert.deepEqual(b.expectedUmcmTools, ['context_lookup', 'memory_search', 'umcm_tools']);
  assert.equal(b.experimentLabel, 'B3-read_only');
  assert.equal(b.adapter.lazyResidentProfile, 'read_only');
  assert.ok(b.loaderCatalogTools.includes('memory_update'));
  assert.match(readFileSync(b.patchPath, 'utf8'), /lazyResidentProfile: "read_only"/);
  const pre = checkGoProfile(b, hostEvidence(b));
  assert.equal(pre.verdict, 'PASS',
    JSON.stringify(pre.checks.filter((c) => c.status !== 'PASS' && c.status !== 'N/A' && c.status !== 'INFO')));
  assert.equal(pre.exposure.experimentLabel, 'B3-read_only');
  // B4 证据冒充 B3（initial 4 + 无 profile 字段）不得 PASS
  const ev = hostEvidence(b);
  ev.tools.umcmToolNames = ['context_lookup', 'memory_search', 'memory_update', 'umcm_tools'];
  delete ev.exposure.lazyResidentProfile;
  const preBad = checkGoProfile(b, ev);
  assert.notEqual(preBad.verdict, 'PASS');
  // A/D 误配 read_only 拒绝生成
  const badA = makeSpec();
  badA.spec.groups.A.lazyResidentProfile = 'read_only';
  assert.throws(() => generateGoProfiles(badA.spec), /A-full/);
  const badD = makeSpec();
  badD.spec.groups.D.lazyResidentProfile = 'read_only';
  assert.throws(() => generateGoProfiles(badD.spec), /D 组不得配置 lazyResidentProfile/);
});
