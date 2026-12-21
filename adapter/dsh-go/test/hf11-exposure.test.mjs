/**
 * HF11-01 生产化动态工具暴露层测试。
 *
 * 重要声明：MockAgentToolRegistry / MockHost 是按施工单 §4.2 已验证公开语义
 * （registry.register/getAll/set、ctx.tools.include/getAll(agent)、
 * agents.list、agent/created）构造的 mock，明确不是 DSH Go 宿主实机；
 * 真实宿主 close/reopen、preset、同批次 ToolStep 未声明拒绝等为 NOT_RUN，
 * 待 Go 定向实机补证。业务 definitions 使用真实 buildTools 产出。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig } from '../lib/config.js';
import { buildTools } from '../lib/tools.js';
import { setupExposure, planExposure } from '../lib/exposure.js';
import { apply } from '../lib/index.js';
import { FakeHost } from './harness.mjs';

const logger = { info() {}, warn() {}, error() {}, debug() {} };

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
      sourceId: 'hf11-test-src', registered: true, coreIdentity: {},
      summary: () => ({ sourceId: 'hf11-test-src' }),
    },
    collector: { status: () => ({ sessions: [] }), currentTurnKey: () => 'turn-1', turnHuman: () => null, sessions: new Map() },
    logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: null },
  });
  return { config, tools };
}

/** mock native registry（非宿主实机）：per-Agent 集合 + 定义注册表。 */
class MockAgentToolRegistry {
  static instances = [];
  constructor() {
    this.defs = new Map();
    this.perAgent = new WeakMap();
    this.disposeOrder = [];
    this.failRegisterAt = -1;
    this.registerCalls = 0;
    this.failSetFor = null;
    MockAgentToolRegistry.instances.push(this);
  }
  register(def) {
    this.registerCalls += 1;
    if (this.registerCalls === this.failRegisterAt) {
      throw Object.assign(new Error('mock register failure'), { code: 'MOCK_REGISTER' });
    }
    if (this.defs.has(def.name)) throw Object.assign(new Error('duplicate'), { code: 'DUP' });
    this.defs.set(def.name, def);
    return () => { this.disposeOrder.push(def.name); this.defs.delete(def.name); };
  }
  getAll(agent) {
    if (!agent) return [...this.defs.values()];
    const names = this.perAgent.get(agent) ?? new Set();
    return [...names].map((n) => this.defs.get(n)).filter(Boolean);
  }
  set(agent, names) {
    if (this.failSetFor === agent) {
      throw Object.assign(new Error('mock set failure'), { code: 'MOCK_SET' });
    }
    for (const n of names) {
      if (!this.defs.has(n)) throw Object.assign(new Error(`unknown ${n}`), { code: 'UNKNOWN' });
    }
    this.perAgent.set(agent, new Set(names));
  }
}

/** mock 宿主（非实机）：root 注册表 + include 的 registry + agents 服务 + 事件。 */
class MockHost {
  constructor() {
    this.root = new Map();
    this.included = new Set();
    this.listeners = new Map();
    this.agentsList = [];
    this.failInclude = false;
    this.failRootRegister = null;
    this.rootDisposeOrder = [];
    this.tools = {
      register: (def) => {
        if (def.name === this.failRootRegister) {
          throw Object.assign(new Error('mock root register failure'), { code: 'MOCK_ROOT' });
        }
        if (this.root.has(def.name)) throw Object.assign(new Error('duplicate'), { code: 'DUP' });
        this.root.set(def.name, def);
        return () => { this.rootDisposeOrder.push(def.name); this.root.delete(def.name); };
      },
      include: (registry) => {
        if (this.failInclude) throw Object.assign(new Error('mock include failure'), { code: 'MOCK_INCLUDE' });
        this.included.add(registry);
        return () => { this.included.delete(registry); };
      },
      getAll: (agent) => {
        const out = [...this.root.values()];
        for (const registry of this.included) out.push(...registry.getAll(agent));
        return out;
      },
    };
    this.services = { tools: this.tools, agents: { list: () => [...this.agentsList] } };
  }
  on(event, handler) {
    const list = this.listeners.get(event) ?? [];
    list.push(handler);
    this.listeners.set(event, list);
    return () => {
      this.listeners.set(event, (this.listeners.get(event) ?? []).filter((h) => h !== handler));
    };
  }
  get(name) { return this.services[name]; }
  emitCreated(agent) {
    for (const h of [...(this.listeners.get('agent/created') ?? [])]) h({ agent });
  }
  visibleNames(agent) { return this.tools.getAll(agent).map((d) => d.name); }
  addOtherPlugin() {
    this.tools.register({ name: 'other_plugin_tool', execute: async () => ({}) });
  }
}

const lazySetup = (host, rawConfig = { exposureStrategy: 'lazy', collaborativeEnabled: true, observationEnabled: true }, extra = {}) => {
  const { config, tools } = makeTools(rawConfig);
  const handle = setupExposure({
    ctx: host, tools, config, logger,
    loadNativeRegistry: () => MockAgentToolRegistry,
    ...extra,
  });
  return { config, tools, handle, registry: MockAgentToolRegistry.instances.at(-1) };
};

const RESIDENT = ['context_lookup', 'memory_search', 'memory_update', 'umcm_tools'];

test('HF11-01 config: 旧配置未声明=full, lazy 合法, hybrid/非法明确配置错误', () => {
  assert.equal(resolveConfig({}, {}).exposureStrategy, 'full');
  assert.equal(resolveConfig({ exposureStrategy: undefined }, {}).exposureStrategy, 'full');
  assert.equal(resolveConfig({ exposureStrategy: 'lazy' }, {}).exposureStrategy, 'lazy');
  assert.equal(resolveConfig({ exposureStrategy: 'full' }, {}).exposureStrategy, 'full');
  for (const bad of ['hybrid', 'LAZY', '', null, 1, true, {}]) {
    assert.throws(() => resolveConfig({ exposureStrategy: bad }, {}), /exposureStrategy/, JSON.stringify(bad));
  }
});

test('HF11-01 full: 旧配置全部直接注册, 不解析 native, 无 loader', () => {
  const host = new MockHost(); host.addOtherPlugin();
  const { config, tools } = makeTools({ collaborativeEnabled: true, observationEnabled: true });
  let nativeCalls = 0;
  const handle = setupExposure({
    ctx: host, tools, config, logger,
    loadNativeRegistry: () => { nativeCalls += 1; throw new Error('must not resolve'); },
  });
  assert.equal(handle.effective, 'full');
  assert.equal(handle.fallbackReason, null);
  assert.equal(nativeCalls, 0, 'full 不依赖 native registry 模块');
  assert.equal(host.root.size, 16, '15 业务 + 他插件');
  assert.equal(host.root.has('umcm_tools'), false);
  const snap = handle.snapshot({ id: 'a' });
  assert.deepEqual(
    { requested: snap.requested, effective: snap.effective, loader: snap.loader, visible: snap.visibleCount },
    { requested: 'full', effective: 'full', loader: null, visible: 15 });
  handle.dispose();
  assert.deepEqual([...host.root.keys()], ['other_plugin_tool'], '卸载只注销本组, 他插件保留');
  handle.dispose(); // 幂等
});

test('HF11-01 lazy mock: 初始仅常驻+loader, 目录由实际定义派生(15 全开)', () => {
  const host = new MockHost(); host.addOtherPlugin();
  const agent = { id: 'agent-1' }; host.agentsList = [agent];
  const { handle, registry } = lazySetup(host);
  assert.equal(handle.effective, 'lazy');
  assert.deepEqual(host.visibleNames(agent).sort(), [...RESIDENT, 'other_plugin_tool'].sort());
  assert.equal(registry.defs.size, 16, '15 业务 + loader 同一 registry');
  assert.equal(host.included.size, 1, '一次 include');
  assert.equal(host.root.size, 1, '业务定义不进 root 注册表');
  const loader = registry.defs.get('umcm_tools');
  assert.equal(loader.parameters.additionalProperties, false);
  assert.deepEqual(loader.parameters.required, ['load']);
  assert.equal(loader.parameters.properties.load.minItems, 1);
  assert.equal(loader.parameters.properties.load.maxItems, 12);
  assert.deepEqual([...loader.parameters.properties.load.items.enum].sort(),
    ['history_read', 'history_search', 'memory_detail', 'memory_evidence', 'memory_manage',
      'memory_observation', 'project_bind', 'project_list', 'task_get', 'task_list',
      'task_update', 'umcm_status'].sort());
  for (const n of RESIDENT) assert.ok(loader.description.includes(n), `description 引用 ${n}`);
  const snap = handle.snapshot(agent);
  assert.equal(snap.visibleCount, 4);
  assert.equal(snap.loadedHiddenCount, 0);
  assert.equal(snap.loader, 'umcm_tools');
  handle.dispose();
});

test('HF11-01 lazy mock: 协作/Observation 关闭不展示未启用工具', () => {
  for (const [raw, hiddenCount, absent] of [
    [{ exposureStrategy: 'lazy' }, 8, ['memory_manage', 'memory_evidence', 'memory_detail', 'memory_observation']],
    [{ exposureStrategy: 'lazy', collaborativeEnabled: true }, 11, ['memory_observation']],
    [{ exposureStrategy: 'lazy', observationEnabled: true }, 9, ['memory_manage', 'memory_evidence', 'memory_detail']],
  ]) {
    const host = new MockHost();
    const agent = { id: 'a' }; host.agentsList = [agent];
    const { handle, registry } = lazySetup(host, raw);
    assert.equal(handle.effective, 'lazy');
    assert.deepEqual(host.visibleNames(agent).sort(), [...RESIDENT].sort());
    const enumNames = registry.defs.get('umcm_tools').parameters.properties.load.items.enum;
    assert.equal(enumNames.length, hiddenCount);
    for (const n of absent) {
      assert.equal(enumNames.includes(n), false, `${n} 不在目录`);
      assert.equal(registry.defs.has(n), false, `${n} 未注册`);
    }
    handle.dispose();
  }
});

test('HF11-01 lazy mock: loader 加载/幂等/回执, 两 Agent 隔离, 重复 created 不重置', async () => {
  const host = new MockHost();
  const a = { id: 'a' }; const b = { id: 'b' };
  host.agentsList = [a];
  const { handle, registry } = lazySetup(host);
  host.emitCreated(b); // 新 Agent 轻量集合
  assert.deepEqual(host.visibleNames(b).sort(), [...RESIDENT].sort());
  const loader = registry.defs.get('umcm_tools');
  const r1 = await loader.execute({ load: ['memory_manage', 'memory_evidence', 'memory_manage'] }, { agent: a });
  assert.deepEqual(r1.newlyLoaded, ['memory_manage', 'memory_evidence']);
  assert.deepEqual(r1.alreadyLoaded, []);
  assert.ok(r1.nextStep.includes('下一模型步骤'));
  assert.equal(JSON.stringify(r1).includes('"type"'), false, '回执不输出全 schema');
  assert.ok(host.visibleNames(a).includes('memory_manage'));
  assert.equal(host.visibleNames(b).includes('memory_manage'), false, 'Agent 隔离');
  const r2 = await loader.execute({ load: ['memory_manage'] }, { agent: a });
  assert.deepEqual(r2, {
    ok: true, newlyLoaded: [], alreadyLoaded: ['memory_manage'],
    nextStep: '所请求工具已加载，直接按其 schema 调用；不要重复加载。',
  });
  host.emitCreated(a); // 重复 created / preset 同对象
  assert.ok(host.visibleNames(a).includes('memory_manage'), '重复 created 不重置已加载');
  // fork/subagent/close-reopen 的新对象: 轻量初始集合, 旧对象保留
  const fork = { id: 'a-fork' }; host.emitCreated(fork);
  assert.deepEqual(host.visibleNames(fork).sort(), [...RESIDENT].sort());
  assert.ok(host.visibleNames(a).includes('memory_manage'), 'live 旧对象单调保留');
  const snap = handle.snapshot(a);
  assert.equal(snap.visibleCount, 6);
  assert.equal(snap.loadedHiddenCount, 2);
  handle.dispose();
});

test('HF11-01 lazy mock: 并发加载不同名不丢更新(读与 set 间无 await)', async () => {
  const host = new MockHost();
  const a = { id: 'a' }; host.agentsList = [a];
  const { handle, registry } = lazySetup(host);
  const loader = registry.defs.get('umcm_tools');
  const [r1, r2, r3] = await Promise.all([
    loader.execute({ load: ['history_search'] }, { agent: a }),
    loader.execute({ load: ['task_list', 'history_search'] }, { agent: a }),
    loader.execute({ load: ['umcm_status'] }, { agent: a }),
  ]);
  assert.deepEqual(r1.newlyLoaded, ['history_search']);
  assert.deepEqual(r2.newlyLoaded, ['task_list']);
  assert.deepEqual(r2.alreadyLoaded, ['history_search']);
  assert.deepEqual(r3.newlyLoaded, ['umcm_status']);
  for (const n of ['history_search', 'task_list', 'umcm_status']) {
    assert.ok(host.visibleNames(a).includes(n), n);
  }
  handle.dispose();
});

test('HF11-01 lazy mock: loader 非法输入全拒绝且不改变集合', async () => {
  const host = new MockHost();
  const a = { id: 'a' }; host.agentsList = [a];
  const { handle, registry } = lazySetup(host);
  const loader = registry.defs.get('umcm_tools');
  const before = host.visibleNames(a).sort();
  const cases = [
    [{ load: ['memory_manage'] }, {}, 'agent_required'],
    [{ load: ['memory_manage'] }, { agent: 'a' }, 'agent_required'],
    [{ load: ['memory_manage'] }, undefined, 'agent_required'],
    [{ load: [] }, { agent: a }, 'invalid_input'],
    [{}, { agent: a }, 'invalid_input'],
    [{ load: 'memory_manage' }, { agent: a }, 'invalid_input'],
    [{ load: [42] }, { agent: a }, 'invalid_input'],
    [{ load: ['memory_manage'], agentId: 'a' }, { agent: a }, 'invalid_input'],
    [{ load: ['memory_manage'], sourceId: 's' }, { agent: a }, 'invalid_input'],
    [{ load: ['memory_manage'], extra: 1 }, { agent: a }, 'invalid_input'],
    [{ load: ['not_a_tool'] }, { agent: a }, 'invalid_input'],
    [{ load: ['context_lookup'] }, { agent: a }, 'invalid_input'], // 已常驻
    [{ load: ['umcm_tools'] }, { agent: a }, 'invalid_input'], // loader 本身
    [{ load: ['memory.manage'] }, { agent: a }, 'invalid_input'], // 逻辑名不是实际名
    [{ load: ['memory_manage', 'bogus'] }, { agent: a }, 'invalid_input'], // 先全校验, 不部分加载
    [{ load: Array(13).fill('memory_manage') }, { agent: a }, 'invalid_input'], // 有界
    [null, { agent: a }, 'invalid_input'],
    [[], { agent: a }, 'invalid_input'],
  ];
  for (const [args, exec, code] of cases) {
    await assert.rejects(loader.execute(args, exec),
      (err) => err.code === code, `${JSON.stringify(args)} -> ${code}`);
    assert.deepEqual(host.visibleNames(a).sort(), before, '拒绝不改变集合');
  }
  handle.dispose();
  await assert.rejects(loader.execute({ load: ['memory_manage'] }, { agent: a }),
    (err) => err.code === 'exposure_disposed');
});

test('HF11-01 lazy mock: 运行中 set 失败返回错误, 不全量注册不扩权', async () => {
  const host = new MockHost();
  const a = { id: 'a' }; host.agentsList = [a];
  const { handle, registry } = lazySetup(host);
  registry.failSetFor = a;
  const loader = registry.defs.get('umcm_tools');
  await assert.rejects(loader.execute({ load: ['memory_manage'] }, { agent: a }),
    (err) => err.code === 'exposure_load_failed');
  assert.deepEqual(host.visibleNames(a).sort(), [...RESIDENT].sort(), '原状态不变');
  assert.equal(host.root.size, 0, '不偷偷全量注册到 root');
  assert.equal(handle.effective, 'lazy');
  handle.dispose();
});

test('HF11-01 fallback: 无 native 能力/解析失败 -> full 并报告 reason', () => {
  // 缺 include/getAll/agents 的旧宿主形态 (FakeHost 只有 register)
  const fake = new FakeHost();
  const { config, tools } = makeTools({ exposureStrategy: 'lazy', collaborativeEnabled: true, observationEnabled: true });
  const h1 = setupExposure({ ctx: fake, tools, config, logger });
  assert.equal(h1.effective, 'full');
  assert.equal(h1.fallbackReason, 'tools_include_unavailable');
  assert.equal(fake.registered.length, 15);
  assert.equal(fake.registered.some((t) => t.name === 'umcm_tools'), false);
  h1.dispose();
  assert.equal(fake.registered.length, 0);

  // native 模块不可解析 (注入抛错, 模拟本机无宿主包)
  const host = new MockHost();
  const { config: c2, tools: t2 } = makeTools({ exposureStrategy: 'lazy' });
  const h2 = setupExposure({
    ctx: host, tools: t2, config: c2, logger,
    loadNativeRegistry: () => { throw Object.assign(new Error('not found'), { code: 'ERR_MODULE_NOT_FOUND' }); },
  });
  assert.equal(h2.effective, 'full');
  assert.equal(h2.fallbackReason, 'native_registry_unresolvable');
  assert.equal(host.root.size, 11);
  h2.dispose();

  // 本机真实默认解析: 无 @deepseek-ai/dsh-tools 时应 full fallback (若环境装有则 lazy)
  const host3 = new MockHost();
  const { config: c3, tools: t3 } = makeTools({ exposureStrategy: 'lazy' });
  const h3 = setupExposure({ ctx: host3, tools: t3, config: c3, logger });
  assert.ok(['full', 'lazy'].includes(h3.effective));
  if (h3.effective === 'full') assert.ok(h3.fallbackReason, 'fallback 必须报告 reason');
  h3.dispose();
});

test('HF11-01 fallback: lazy 注册/include/初始集合失败逆序撤销后 full, 无残余无双重', () => {
  const scenarios = [
    ['register 中途失败', (host, registryClass) => {
      const orig = registryClass;
      return () => { const cls = class extends orig { constructor() { super(); this.failRegisterAt = 3; } }; return cls; };
    }],
    ['include 失败', (host) => { host.failInclude = true; return () => MockAgentToolRegistry; }],
    ['已有 Agent 初始 set 失败', (host, registryClass, agent) => () => {
      const cls = class extends registryClass { constructor() { super(); this.failSetFor = agent; } };
      return cls;
    }],
  ];
  for (const [label, arrange] of scenarios) {
    const host = new MockHost(); host.addOtherPlugin();
    const agent = { id: 'a' }; host.agentsList = [agent];
    const loadNativeRegistry = arrange(host, MockAgentToolRegistry, agent);
    const { config, tools } = makeTools({ exposureStrategy: 'lazy', collaborativeEnabled: true, observationEnabled: true });
    const handle = setupExposure({ ctx: host, tools, config, logger, loadNativeRegistry });
    assert.equal(handle.effective, 'full', label);
    assert.ok(handle.fallbackReason, `${label} 报告 reason`);
    assert.equal(host.included.size, 0, `${label}: include 无残余`);
    assert.equal(host.root.size, 16, `${label}: full 注册 15 + 他插件, 无双重`);
    assert.equal(host.root.has('umcm_tools'), false);
    const registry = MockAgentToolRegistry.instances.at(-1);
    assert.equal(registry.defs.size, 0, `${label}: registry 定义全部撤销`);
    if (label === 'register 中途失败') {
      assert.deepEqual(registry.disposeOrder, ['memory_search', 'context_lookup'], '逆序 disposer');
    }
    assert.equal((host.listeners.get('agent/created') ?? []).length, 0, `${label}: listener 已注销`);
    handle.dispose();
    assert.deepEqual([...host.root.keys()], ['other_plugin_tool']);
  }
});

test('HF11-01 failed: full 注册失败逆序撤销并明确 failed; 名称冲突不双重注册', () => {
  const host = new MockHost(); host.addOtherPlugin();
  host.failRootRegister = 'history_search';
  const { config, tools } = makeTools({});
  const handle = setupExposure({ ctx: host, tools, config, logger });
  assert.equal(handle.effective, 'failed');
  assert.equal(handle.snapshot().errorCode, 'tool_registration_failed');
  assert.deepEqual(host.rootDisposeOrder, ['memory_search', 'context_lookup'], '逆序撤销已注册部分');
  assert.deepEqual([...host.root.keys()], ['other_plugin_tool'], '无残余, 他插件保留');
  handle.dispose();

  // lazy 名称冲突: 他插件已占用 memory_search -> 撤销后 fallback full 也冲突 -> failed
  const host2 = new MockHost();
  host2.tools.register({ name: 'memory_search', execute: async () => ({}) });
  const { config: c2, tools: t2 } = makeTools({ exposureStrategy: 'lazy' });
  const h2 = setupExposure({
    ctx: host2, tools: t2, config: c2, logger,
    loadNativeRegistry: () => MockAgentToolRegistry,
  });
  assert.equal(h2.effective, 'failed');
  assert.equal(h2.fallbackReason, 'tool_name_conflict');
  assert.deepEqual([...host2.root.keys()], ['memory_search'], '只剩他插件原工具, 本组无残余');
  assert.equal(host2.included.size, 0);
  h2.dispose();
});

test('HF11-01 lazy mock: 卸载注销 listener/include/句柄, 他插件不受影响, 重载可再建', () => {
  const host = new MockHost(); host.addOtherPlugin();
  const a = { id: 'a' }; host.agentsList = [a];
  const { handle, registry } = lazySetup(host);
  handle.dispose();
  assert.equal(host.included.size, 0);
  assert.equal(registry.defs.size, 0);
  assert.equal((host.listeners.get('agent/created') ?? []).length, 0);
  assert.deepEqual(host.visibleNames(a), ['other_plugin_tool']);
  const late = { id: 'late' }; host.emitCreated(late);
  assert.deepEqual(host.visibleNames(late), ['other_plugin_tool'], '卸载后 created 不再初始化');
  // 重载: 新 setup 重新初始集合
  const again = lazySetup(host);
  assert.equal(again.handle.effective, 'lazy');
  assert.deepEqual(host.visibleNames(a).sort(), [...RESIDENT, 'other_plugin_tool'].sort());
  again.handle.dispose();
});

test('HF11-01 prefix: 空/非空前缀常驻/loader/枚举/description 一致, 无双前缀', async () => {
  for (const prefix of ['', 'x_']) {
    const host = new MockHost();
    const a = { id: 'a' }; host.agentsList = [a];
    const { handle, registry } = lazySetup(host, {
      exposureStrategy: 'lazy', collaborativeEnabled: true, observationEnabled: true,
      toolNamePrefix: prefix,
    });
    assert.equal(handle.effective, 'lazy');
    const resident = RESIDENT.map((n) => `${prefix}${n}`);
    assert.deepEqual(host.visibleNames(a).sort(), [...resident].sort());
    const loaderName = `${prefix}umcm_tools`;
    const loader = registry.defs.get(loaderName);
    assert.ok(loader, loaderName);
    const enumNames = loader.parameters.properties.load.items.enum;
    assert.ok(enumNames.every((n) => n.startsWith(prefix) && !n.startsWith(`${prefix}${prefix}`) || prefix === ''));
    assert.ok(enumNames.includes(`${prefix}memory_manage`));
    assert.ok(loader.description.includes(`${prefix}memory_manage`));
    assert.ok(loader.description.includes(`${prefix}context_lookup`));
    if (prefix) assert.equal(loader.description.includes('x_x_'), false, '无双前缀');
    const r = await loader.execute({ load: [`${prefix}memory_manage`] }, { agent: a });
    assert.deepEqual(r.newlyLoaded, [`${prefix}memory_manage`]);
    if (prefix) {
      await assert.rejects(loader.execute({ load: ['memory_manage'] }, { agent: a }),
        (err) => err.code === 'invalid_input', '非空前缀时无前缀名拒绝');
    }
    handle.dispose();
  }
  // plan 派生与 modelToolName 一次映射一致
  const { config, tools } = makeTools({ exposureStrategy: 'lazy', toolNamePrefix: 'pre_' });
  const plan = planExposure({ tools, config });
  assert.equal(plan.loaderName, 'pre_umcm_tools');
  assert.deepEqual([...plan.residentNames], ['pre_context_lookup', 'pre_memory_search', 'pre_memory_update']);
});

test('HF11-01 status: umcm_status 注入有界 exposure (full 与 lazy, 含计数)', async () => {
  // full
  const host = new MockHost();
  const { config, tools } = makeTools({});
  const handle = setupExposure({ ctx: host, tools, config, logger });
  const statusDef = host.root.get('umcm_status');
  const out = await statusDef.execute({}, { agent: { id: 'a' } });
  assert.equal(out.data.exposure.requested, 'full');
  assert.equal(out.data.exposure.effective, 'full');
  assert.equal(out.data.exposure.fallbackReason, null);
  assert.equal(out.data.exposure.visibleCount, 11);
  assert.ok(out.data.detailHint, '旧形状字段保留');
  handle.dispose();

  // lazy: status 本身隐藏, 加载后调用带当前 Agent 计数
  const host2 = new MockHost();
  const a = { id: 'a' }; host2.agentsList = [a];
  const lazy = lazySetup(host2);
  const loader = lazy.registry.defs.get('umcm_tools');
  await loader.execute({ load: ['umcm_status'] }, { agent: a });
  const lazyStatus = lazy.registry.defs.get('umcm_status');
  const out2 = await lazyStatus.execute({ detail: 'summary' }, { agent: a });
  assert.equal(out2.data.exposure.requested, 'lazy');
  assert.equal(out2.data.exposure.effective, 'lazy');
  assert.equal(out2.data.exposure.loader, 'umcm_tools');
  assert.equal(out2.data.exposure.visibleCount, 5);
  assert.equal(out2.data.exposure.loadedHiddenCount, 1);
  lazy.handle.dispose();
});

test('HF11-01 lazy async 解析: pending 期间 created 排队, ready 后初始; dispose 可取消', async () => {
  const host = new MockHost();
  const existing = { id: 'existing' }; host.agentsList = [existing];
  const { config, tools } = makeTools({ exposureStrategy: 'lazy' });
  let resolveNative;
  const handle = setupExposure({
    ctx: host, tools, config, logger,
    loadNativeRegistry: () => new Promise((r) => { resolveNative = r; }),
  });
  assert.equal(handle.effective, 'pending');
  const during = { id: 'during' };
  host.emitCreated(during);
  resolveNative(MockAgentToolRegistry);
  const snap = await handle.ready;
  assert.equal(snap.effective, 'lazy');
  assert.deepEqual(host.visibleNames(existing).sort(), [...RESIDENT].sort());
  assert.deepEqual(host.visibleNames(during).sort(), [...RESIDENT].sort(), 'pending 期间创建的 Agent 不遗漏');
  assert.equal((host.listeners.get('agent/created') ?? []).length, 1, 'listener 不双份');
  handle.dispose();
  assert.equal((host.listeners.get('agent/created') ?? []).length, 0);

  // dispose during pending: 解析完成后不注册
  const host2 = new MockHost();
  const m2 = makeTools({ exposureStrategy: 'lazy' });
  let resolve2;
  const h2 = setupExposure({
    ctx: host2, tools: m2.tools, config: m2.config, logger,
    loadNativeRegistry: () => new Promise((r) => { resolve2 = r; }),
  });
  h2.dispose();
  resolve2(MockAgentToolRegistry);
  await new Promise((r) => setImmediate(r));
  assert.equal(host2.included.size, 0);
  assert.equal(host2.root.size, 0);
  assert.equal(h2.effective, 'failed');
});

test('HF11-01 index 集成: 旧配置 apply=full 15 全注册; lazy 旧宿主 fallback; 非法配置不启动', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'umcm-hf11-'));
  const host = new FakeHost();
  const dispose = apply(host, {
    stateDir, collaborativeEnabled: true, observationEnabled: true,
    coreUrl: 'http://127.0.0.1:8766',
  });
  assert.equal(host.registered.length, 15, '旧配置未声明 exposureStrategy 维持 full');
  assert.equal(host.registered.some((t) => t.name === 'umcm_tools'), false);
  await dispose();
  assert.equal(host.registered.length, 0);

  const host2 = new FakeHost();
  const dispose2 = apply(host2, {
    stateDir: mkdtempSync(join(tmpdir(), 'umcm-hf11-')),
    exposureStrategy: 'lazy', collaborativeEnabled: true, observationEnabled: true,
  });
  assert.equal(host2.registered.length, 15, '旧宿主无 native 能力时 full fallback 全注册');
  const status = host2.tool('umcm_status');
  const out = await status.execute({}, { agent: { id: 'a', session: { id: 's' } } });
  assert.equal(out.data.exposure.requested, 'lazy');
  assert.equal(out.data.exposure.effective, 'full');
  assert.equal(out.data.exposure.fallbackReason, 'tools_include_unavailable');
  await dispose2();

  const host3 = new FakeHost();
  const dispose3 = apply(host3, {
    stateDir: mkdtempSync(join(tmpdir(), 'umcm-hf11-')), exposureStrategy: 'hybrid',
  });
  assert.equal(host3.registered.length, 0, 'invalid 配置明确错误, 适配器未启动');
  await dispose3();
});

test('HF11-01 静态: exposure.js 无硬编码宿主路径/顶层 native import/hybrid', () => {
  const src = readFileSync(new URL('../lib/exposure.js', import.meta.url), 'utf8');
  assert.equal(/from\s+['"]@deepseek-ai\/dsh-tools/.test(src), false, '顶层不 import native');
  assert.equal(src.includes('/opt/'), false);
  assert.equal(/process\.env\.HOME|homedir/.test(src), false);
  assert.equal(/hybrid/i.test(src.replace(/无 hybrid|no hybrid/gi, '')), false, '无 hybrid 模式');
  assert.ok(src.includes("'@deepseek-ai/dsh-tools/pipeline'"), '按需解析公开导出');
});

test('HF11-01 fallback 对抗: agents list 抛错/registry 探测失败/构造抛错均撤销后 full', () => {
  // agents.list 抛错
  const host = new MockHost();
  host.services.agents = { list: () => { throw new Error('mock list failure'); } };
  const m = makeTools({ exposureStrategy: 'lazy' });
  const h = setupExposure({ ctx: host, tools: m.tools, config: m.config, logger, loadNativeRegistry: () => MockAgentToolRegistry });
  assert.equal(h.effective, 'full');
  assert.equal(host.included.size, 0);
  assert.equal(MockAgentToolRegistry.instances.at(-1).defs.size, 0);
  assert.equal(host.root.size, 11);
  h.dispose();

  // registry 缺 set 方法
  const host2 = new MockHost();
  const m2 = makeTools({ exposureStrategy: 'lazy' });
  class BrokenRegistry { register() { return () => {}; } getAll() { return []; } }
  const h2 = setupExposure({ ctx: host2, tools: m2.tools, config: m2.config, logger, loadNativeRegistry: () => BrokenRegistry });
  assert.equal(h2.effective, 'full');
  assert.equal(h2.fallbackReason, 'native_registry_probe_failed');
  h2.dispose();

  // 构造抛错
  const host3 = new MockHost();
  const m3 = makeTools({ exposureStrategy: 'lazy' });
  class ThrowRegistry { constructor() { throw new Error('mock ctor'); } }
  const h3 = setupExposure({ ctx: host3, tools: m3.tools, config: m3.config, logger, loadNativeRegistry: () => ThrowRegistry });
  assert.equal(h3.effective, 'full');
  assert.equal(host3.root.size, 11);
  h3.dispose();
});

test('HF11-01 可观测对抗: getAll 抛错计数为 null 不崩; evidence 记录 exposure_setup', async () => {
  const host = new MockHost();
  const a = { id: 'a' }; host.agentsList = [a];
  const records = [];
  const { handle, registry } = lazySetup(host,
    { exposureStrategy: 'lazy', toolNamePrefix: 'x_' },
    { evidence: { record: (event, fields) => records.push([event, fields]) } });
  assert.equal(handle.effective, 'lazy');
  assert.ok(records.some(([e, f]) => e === 'exposure_setup' && f.effective === 'lazy'));
  // prefix status 包装名一致
  const loader = registry.defs.get('x_umcm_tools');
  await loader.execute({ load: ['x_umcm_status'] }, { agent: a });
  const out = await registry.defs.get('x_umcm_status').execute({}, { agent: a });
  assert.equal(out.data.exposure.loader, 'x_umcm_tools');
  assert.equal(out.data.exposure.visibleCount, 5);
  const origGetAll = host.tools.getAll;
  host.tools.getAll = () => { throw new Error('mock getAll'); };
  const snap = handle.snapshot(a);
  assert.equal(snap.visibleCount, null);
  assert.equal(snap.loadedHiddenCount, null);
  host.tools.getAll = origGetAll;
  handle.dispose();
});

// HF11-01 §4.4 集成补测：relatedMaintenance path / receiptContinuation
// 工具名随 prefix 一次映射，无双前缀，未知值原样。
test('hf11 prefix: path 与 receiptContinuation 工具名映射', async () => {
  const { projectStructuredData, prefixToolField } = await import('../lib/tools.js');
  const data = { result: { coverage: 'complete', items: [], relatedMaintenance: {
    total: 1, returned: 1, hasMore: false,
    items: [{ identityId: 'i1', scope: 'global', scopeId: '*', path: {
      detail: { tool: 'memory_observation', action: 'detail', identityId: 'i1' },
      evidence: { tool: 'memory_evidence', targets: [{ memoryId: 'm1', revision: 1 }] },
      submit: { tool: 'memory_observation', action: 'submit' },
    } }],
    consolidationHint: { kind: 'k', scope: 'global', scopeId: '*', path: {
      candidates: { tool: 'memory_observation', action: 'candidates' },
      evidence: { tool: 'memory_evidence', targets: [] },
      submit: { tool: 'memory_observation', action: 'submit' },
    } },
  } } };
  const out = projectStructuredData(data, '', 'x_');
  const item = out.result.relatedMaintenance.items[0];
  assert.equal(item.path.detail.tool, 'x_memory_observation');
  assert.equal(item.path.evidence.tool, 'x_memory_evidence');
  assert.equal(out.result.relatedMaintenance.consolidationHint.path.submit.tool, 'x_memory_observation');
  const plain = projectStructuredData(data, '', '');
  assert.equal(plain.result.relatedMaintenance.items[0].path.detail.tool, 'memory_observation');
  assert.equal(prefixToolField('x_memory_manage', 'x_'), 'x_memory_manage');
  assert.equal(prefixToolField('用户文本', 'x_'), '用户文本');
});
