/**
 * HF12-01/02 回归：宿主原生 registry 锚点解析 + 暴露事务/生命周期。
 *
 * 证据分级：临时目录中的 @deepseek-ai/dsh-tools 是 MOCK 宿主包（真实
 * Node 模块解析/link:/ESM/CJS 语义为真，DSH Go 宿主实机为 NOT_RUN）；
 * MockHost/MockRegistry 是模拟宿主生命周期，不是手机实机。业务
 * definitions 使用真实 buildTools 产出。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, symlinkSync, renameSync, readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveConfig } from '../lib/config.js';
import { buildTools } from '../lib/tools.js';
import { setupExposure, resolveNativeRegistry } from '../lib/exposure.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const RESIDENT = ['context_lookup', 'memory_search', 'memory_update', 'umcm_tools'];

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
      sourceId: 'hf12-test-src', registered: true, coreIdentity: {},
      summary: () => ({ sourceId: 'hf12-test-src' }),
    },
    collector: { status: () => ({ sessions: [] }), currentTurnKey: () => 'turn-1', turnHuman: () => null, sessions: new Map() },
    logger, evidence: null,
    runtime: { capabilities: {}, versions: {}, facts: {}, observations: null },
  });
  return { config, tools };
}

/** MOCK native registry 类工厂（非宿主实机），行为可按用例注入。 */
function makeRegistryClass(opts = {}, contributionLog = null) {
  class MockRegistry {
    static instances = [];
    constructor() {
      this.defs = new Map();
      this.perAgent = new WeakMap();
      this.registerCalls = 0;
      this.capturedDefs = [];
      MockRegistry.instances.push(this);
    }
    register(def) {
      this.registerCalls += 1;
      this.capturedDefs.push(def);
      if (this.registerCalls === opts.registerMutateThenThrowAt) {
        this.defs.set(def.name, def);
        contributionLog?.push({ type: 'def', registry: this, def });
        throw Object.assign(new Error('mock register mutate-then-throw'), { code: 'MOCK_REGISTER' });
      }
      if (this.registerCalls === opts.registerThrowAt) {
        throw Object.assign(new Error('mock register failure'), { code: 'MOCK_REGISTER' });
      }
      if (this.defs.has(def.name)) throw Object.assign(new Error('duplicate'), { code: 'DUP' });
      this.defs.set(def.name, def);
      contributionLog?.push({ type: 'def', registry: this, def });
      if (opts.registerDisposer === false) return undefined;
      if (opts.registerDisposer === 'ineffective') return () => {};
      return () => {
        if (opts.disposerThrowFor === def.name) {
          this.defs.delete(def.name);
          throw new Error('mock disposer failure');
        }
        this.defs.delete(def.name);
      };
    }
    getAll(agent) {
      if (!agent) return [...this.defs.values()];
      return [...(this.perAgent.get(agent) ?? [])]
        .map((n) => this.defs.get(n)).filter(Boolean);
    }
    set(agent, names) {
      for (const n of names) {
        if (!this.defs.has(n)) throw Object.assign(new Error(`unknown ${n}`), { code: 'UNKNOWN' });
      }
      this.perAgent.set(agent, new Set(names));
    }
  }
  return MockRegistry;
}

/** MOCK 宿主（非实机）：root 注册表 + include + agents + 事件 + 可选 effect。 */
class MockHost {
  constructor(opts = {}) {
    this.opts = opts;
    this.root = new Map();
    this.included = new Set();
    this.listeners = new Map();
    this.agentsList = [];
    this.contributionLog = opts.contributionLog ?? null;
    this.tools = {
      register: (def) => {
        if (this.root.has(def.name)) throw Object.assign(new Error('duplicate'), { code: 'DUP' });
        this.root.set(def.name, def);
        this.contributionLog?.push({ type: 'root-def', host: this, def });
        if (opts.rootRegisterDisposer === false) return undefined;
        return () => { this.root.delete(def.name); };
      },
      include: (registry) => {
        if (opts.includeMode === 'mutateThenThrow') {
          this.included.add(registry);
          this.contributionLog?.push({ type: 'include', host: this, registry });
          throw Object.assign(new Error('mock include mutate-then-throw'), { code: 'MOCK_INCLUDE' });
        }
        if (opts.includeMode === 'throw') {
          throw Object.assign(new Error('mock include failure'), { code: 'MOCK_INCLUDE' });
        }
        this.included.add(registry);
        this.contributionLog?.push({ type: 'include', host: this, registry });
        if (opts.includeDisposer === false) return undefined;
        return () => { this.included.delete(registry); };
      },
      getAll: (agent) => {
        if (opts.getAllMode === 'throw') throw new Error('mock getAll failure');
        if (opts.getAllMode === 'unscopedThrow' && !agent) throw new Error('mock unscoped getAll unsupported');
        const out = [...this.root.values()];
        for (const registry of this.included) out.push(...registry.getAll(agent));
        return out;
      },
    };
    this.services = { tools: this.tools };
    if (opts.agentsService !== false) {
      this.services.agents = {
        list: () => {
          if (opts.agentsListThrows) throw new Error('mock agents list failure');
          return [...this.agentsList];
        },
      };
    }
    if (opts.effect === 'auto') {
      // 模拟宿主 scope 自动 cleanup：effect 期间的贡献在 effect disposer
      // 调用时由宿主移除（register/include 本身不返回句柄的合法形态）。
      this.effect = (callback) => {
        const log = this.contributionLog ?? [];
        const start = log.length;
        const cleanup = callback();
        const contributed = log.slice(start);
        return () => {
          if (typeof cleanup === 'function') cleanup();
          for (const entry of [...contributed].reverse()) {
            if (entry.type === 'def') entry.registry.defs.delete(entry.def.name);
            if (entry.type === 'root-def') entry.host.root.delete(entry.def.name);
            if (entry.type === 'include') entry.host.included.delete(entry.registry);
            if (entry.type === 'listener') entry.host.removeListener(entry.event, entry.handler);
          }
        };
      };
    }
  }
  removeListener(event, handler) {
    this.listeners.set(event, (this.listeners.get(event) ?? []).filter((h) => h !== handler));
  }
  on(event, handler) {
    const list = this.listeners.get(event) ?? [];
    list.push(handler);
    this.listeners.set(event, list);
    this.contributionLog?.push({ type: 'listener', host: this, event, handler });
    if (this.opts.listenerOff === false) return undefined;
    if (this.opts.listenerOff === 'throw') {
      return () => { throw new Error('mock listener off failure'); };
    }
    return () => this.removeListener(event, handler);
  }
  get(name) { return this.services[name]; }
  emitCreated(agent) {
    for (const h of [...(this.listeners.get('agent/created') ?? [])]) h({ agent });
  }
  listenerCount() { return (this.listeners.get('agent/created') ?? []).length; }
  visibleNames(agent) { return this.tools.getAll(agent).map((d) => d.name); }
  addOtherPlugin(name = 'other_plugin_tool') {
    const def = { name, execute: async () => ({}) };
    this.tools.register(def);
    return def;
  }
}

function lazySetup(host, rawConfig = { exposureStrategy: 'lazy', collaborativeEnabled: true, observationEnabled: true }, registryOpts = {}, extra = {}) {
  const { config, tools } = makeTools(rawConfig);
  const RegistryClass = makeRegistryClass(registryOpts, host.contributionLog);
  const handle = setupExposure({
    ctx: host, tools, config, logger,
    loadNativeRegistry: () => RegistryClass,
    ...extra,
  });
  return { config, tools, handle, RegistryClass, registry: RegistryClass.instances.at(-1) };
}

/* ------------------------- HF12-01 配置与解析 ------------------------- */

test('HF12-01 config: 锚点缺省 null/绝对路径/file URL 合法, 相对与远程拒绝, 无环境变量覆盖', () => {
  assert.equal(resolveConfig({}, {}).nativeRegistryHostAnchor, null);
  assert.equal(resolveConfig({ nativeRegistryHostAnchor: undefined }, {}).nativeRegistryHostAnchor, null);
  assert.equal(resolveConfig({ nativeRegistryHostAnchor: null }, {}).nativeRegistryHostAnchor, null);
  assert.equal(
    resolveConfig({ nativeRegistryHostAnchor: '/host/tree/package.json' }, {}).nativeRegistryHostAnchor,
    '/host/tree/package.json');
  assert.equal(
    resolveConfig({ nativeRegistryHostAnchor: 'file:///host/tree/package.json' }, {}).nativeRegistryHostAnchor,
    '/host/tree/package.json');
  for (const bad of ['relative/path.json', '~/x/package.json', '', 42, true, {},
    'https://example.com/package.json', 'file://host/share/package.json\0']) {
    assert.throws(() => resolveConfig({ nativeRegistryHostAnchor: bad }, {}),
      /nativeRegistryHostAnchor/, JSON.stringify(bad));
  }
  // 启动安全配置不经环境改写：环境变量既不能设置也不能覆盖锚点。
  assert.equal(resolveConfig({}, { UMCM_NATIVE_REGISTRY_HOST_ANCHOR: '/evil/package.json' })
    .nativeRegistryHostAnchor, null);
  assert.equal(resolveConfig({ nativeRegistryHostAnchor: '/host/package.json' },
    { UMCM_NATIVE_REGISTRY_HOST_ANCHOR: '/evil/package.json' }).nativeRegistryHostAnchor,
  '/host/package.json');
});

const REGISTRY_ESM = `
export class AgentToolRegistry {
  constructor() { this.defs = new Map(); this.perAgent = new WeakMap(); }
  register(def) { this.defs.set(def.name, def); return () => this.defs.delete(def.name); }
  getAll(agent) {
    if (!agent) return [...this.defs.values()];
    return [...(this.perAgent.get(agent) ?? [])].map((n) => this.defs.get(n)).filter(Boolean);
  }
  set(agent, names) { this.perAgent.set(agent, new Set(names)); }
}
`;
const REGISTRY_CJS = `
class AgentToolRegistry {
  constructor() { this.defs = new Map(); this.perAgent = new WeakMap(); }
  register(def) { this.defs.set(def.name, def); return () => this.defs.delete(def.name); }
  getAll(agent) {
    if (!agent) return [...this.defs.values()];
    return [...(this.perAgent.get(agent) ?? [])].map((n) => this.defs.get(n)).filter(Boolean);
  }
  set(agent, names) { this.perAgent.set(agent, new Set(names)); }
}
module.exports = { AgentToolRegistry };
`;

/** 构造隔离双根：宿主树（MOCK 包）+ link: 外部插件目录。 */
function makeHostTree({
  type = 'module', version = '1.2.3-mock', manifestName = '@deepseek-ai/dsh-tools',
  exportsMap = null, pipelineContent = null, withTools = true, withPluginCopy = false,
} = {}) {
  const base = mkdtempSync(join(tmpdir(), 'hf12-host-tree-'));
  const hostRoot = join(base, 'host');
  const presetPkg = join(hostRoot, 'node_modules', '@deepseek-ai', 'dsh-agent-preset');
  mkdirSync(presetPkg, { recursive: true });
  writeFileSync(join(presetPkg, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-agent-preset', version: '0.0.0-mock', type: 'module',
    exports: { '.': './index.js', './package.json': './package.json' },
  }));
  writeFileSync(join(presetPkg, 'index.js'), 'export {};\n');
  const toolsPkg = join(hostRoot, 'node_modules', '@deepseek-ai', 'dsh-tools');
  if (withTools) {
    mkdirSync(toolsPkg, { recursive: true });
    writeFileSync(join(toolsPkg, 'package.json'), JSON.stringify({
      name: manifestName, version, type,
      exports: exportsMap ?? {
        '.': './index.js', './pipeline': './pipeline.js', './package.json': './package.json',
      },
    }));
    const body = pipelineContent ?? (type === 'module' ? REGISTRY_ESM : REGISTRY_CJS);
    writeFileSync(join(toolsPkg, 'pipeline.js'), body);
    writeFileSync(join(toolsPkg, 'index.js'),
      type === 'module'
        ? "export { AgentToolRegistry } from './pipeline.js';\n"
        : "module.exports = require('./pipeline.js');\n");
  }
  const pluginDir = join(base, 'external', 'product', 'adapter', 'dsh-go');
  mkdirSync(join(pluginDir, 'lib'), { recursive: true });
  writeFileSync(join(pluginDir, 'package.json'),
    JSON.stringify({ name: 'umcm-dsh-go-adapter', type: 'module', dependencies: {} }));
  writeFileSync(join(pluginDir, 'lib', 'exposure.js'), 'export {};\n');
  if (withPluginCopy) {
    const copyPkg = join(pluginDir, 'node_modules', '@deepseek-ai', 'dsh-tools');
    mkdirSync(copyPkg, { recursive: true });
    writeFileSync(join(copyPkg, 'package.json'), JSON.stringify({
      name: '@deepseek-ai/dsh-tools', version: '9.9.9-plugin-copy', type: 'module',
      exports: { '.': './index.js', './pipeline': './pipeline.js', './package.json': './package.json' },
    }));
    writeFileSync(join(copyPkg, 'pipeline.js'), REGISTRY_ESM);
    writeFileSync(join(copyPkg, 'index.js'), "export { AgentToolRegistry } from './pipeline.js';\n");
  }
  const profileModules = join(base, 'profile', 'node_modules');
  mkdirSync(profileModules, { recursive: true });
  symlinkSync(pluginDir, join(profileModules, 'umcm-dsh-go'), 'dir');
  return {
    base, hostRoot, toolsPkg, presetPkg, pluginDir,
    anchor: join(presetPkg, 'package.json'),
    pluginBaseUrl: pathToFileURL(join(pluginDir, 'lib', 'exposure.js')).href,
  };
}

test('HF12-01 link: 外部插件裸解析失败, 宿主锚点解析同一 ESM namespace/class 身份 (MOCK 宿主包)', async () => {
  const tree = makeHostTree();
  // 裸解析（HF11 基准）从外部插件位置失败
  assert.throws(
    () => resolveNativeRegistry({ anchor: null, baseUrl: tree.pluginBaseUrl }),
    (err) => err.code === 'native_registry_unresolvable');
  // 锚点解析成功且与宿主侧直接 import 同一 class 身份
  const diagnostics = {};
  const resolved = await resolveNativeRegistry({ anchor: tree.anchor, diagnostics });
  const hostSide = await import(pathToFileURL(join(tree.toolsPkg, 'pipeline.js')).href);
  assert.equal(resolved.RegistryClass, hostSide.AgentToolRegistry, '同一原生模块实例');
  assert.equal(diagnostics.resolverMode, 'host_anchor');
  assert.equal(diagnostics.packageVersion, '1.2.3-mock');
  assert.match(diagnostics.moduleIdentity, /^@deepseek-ai\/dsh-tools@1\.2\.3-mock#[0-9a-f]{12}$/);
  assert.equal(JSON.stringify(diagnostics).includes(tree.base), false, '诊断不泄露路径');
  // 改变 cwd 不影响锚点解析
  const prevCwd = process.cwd();
  process.chdir(tree.pluginDir);
  try {
    const again = await resolveNativeRegistry({ anchor: tree.anchor });
    assert.equal(again.RegistryClass, hostSide.AgentToolRegistry);
  } finally {
    process.chdir(prevCwd);
  }
  // 移动宿主根后以新锚点解析成功, 旧锚点明确不可用
  const movedRoot = join(tree.base, 'host-moved');
  renameSync(tree.hostRoot, movedRoot);
  const movedAnchor = join(movedRoot, 'node_modules', '@deepseek-ai', 'dsh-agent-preset', 'package.json');
  const moved = await resolveNativeRegistry({ anchor: movedAnchor });
  assert.equal(typeof moved.RegistryClass, 'function');
  assert.equal(moved.diagnostics.packageVersion, '1.2.3-mock');
  assert.throws(() => resolveNativeRegistry({ anchor: tree.anchor }),
    (err) => err.code === 'native_registry_anchor_unavailable');
});

test('HF12-01 CJS 入口同步解析同一实例; pipeline 子路径未导出退裸包; package.json 未导出仍核验 root', async () => {
  const cjsTree = makeHostTree({ type: 'commonjs' });
  const resolved = resolveNativeRegistry({ anchor: cjsTree.anchor });
  assert.equal(typeof resolved.RegistryClass, 'function', 'CJS 同步返回');
  const hostRequire = createRequire(pathToFileURL(cjsTree.anchor).href);
  assert.equal(resolved.RegistryClass,
    hostRequire(join(cjsTree.toolsPkg, 'pipeline.js')).AgentToolRegistry);

  const noPipeline = makeHostTree({
    exportsMap: { '.': './index.js', './package.json': './package.json' },
  });
  const bare = await resolveNativeRegistry({ anchor: noPipeline.anchor });
  const hostSide = await import(pathToFileURL(join(noPipeline.toolsPkg, 'pipeline.js')).href);
  assert.equal(bare.RegistryClass, hostSide.AgentToolRegistry, '裸包入口与 pipeline 同一实现');

  const noManifestExport = makeHostTree({
    exportsMap: { '.': './index.js', './pipeline': './pipeline.js' },
  });
  const ok = await resolveNativeRegistry({ anchor: noManifestExport.anchor });
  assert.equal(ok.diagnostics.packageVersion, '1.2.3-mock');
});

test('HF12-01 缺包/不兼容/串包/越界/重复副本: 准确原因且不加载错误副本 (MOCK)', async () => {
  const missing = makeHostTree({ withTools: false });
  assert.throws(() => resolveNativeRegistry({ anchor: missing.anchor }),
    (err) => err.code === 'native_registry_anchor_unresolvable');

  const incompatible = makeHostTree({ pipelineContent: 'export const other = 1;\n' });
  await assert.rejects(async () => resolveNativeRegistry({ anchor: incompatible.anchor }),
    (err) => err.code === 'native_registry_export_missing');

  const wrongName = makeHostTree({ manifestName: 'some-other-package' });
  assert.throws(() => resolveNativeRegistry({ anchor: wrongName.anchor }),
    (err) => err.code === 'native_registry_identity_mismatch');

  // 入口 symlink 越界到 package root 之外
  const escapeTree = makeHostTree();
  const outside = join(escapeTree.base, 'outside-pipeline.js');
  writeFileSync(outside, REGISTRY_ESM);
  const { rmSync } = await import('node:fs');
  rmSync(join(escapeTree.toolsPkg, 'pipeline.js'));
  symlinkSync(outside, join(escapeTree.toolsPkg, 'pipeline.js'));
  assert.throws(() => resolveNativeRegistry({ anchor: escapeTree.anchor }),
    (err) => err.code === 'native_registry_identity_mismatch');

  // 重复副本: 插件树内有第二份, 锚点解析必须选宿主份而非插件份
  const dup = makeHostTree({ withPluginCopy: true });
  const anchored = await resolveNativeRegistry({ anchor: dup.anchor });
  assert.equal(anchored.diagnostics.packageVersion, '1.2.3-mock');
  const pluginCopy = await import(pathToFileURL(
    join(dup.pluginDir, 'node_modules', '@deepseek-ai', 'dsh-tools', 'pipeline.js')).href);
  assert.notEqual(anchored.RegistryClass, pluginCopy.AgentToolRegistry);
  const bareFromPlugin = await resolveNativeRegistry({ anchor: null, baseUrl: dup.pluginBaseUrl });
  assert.equal(bareFromPlugin.diagnostics.packageVersion, '9.9.9-plugin-copy',
    '裸解析选插件副本, 故锚点失败不静默退回裸解析');
  assert.notEqual(bareFromPlugin.diagnostics.moduleIdentity, anchored.diagnostics.moduleIdentity);
});

test('HF12-01 import/require 条件导出不同文件: 取宿主 ESM 入口不混两份; 锚点形态变体', async () => {
  const tree = makeHostTree({
    type: 'commonjs',
    exportsMap: {
      '.': { import: './pipeline.mjs', require: './pipeline.cjs' },
      './pipeline': { import: './pipeline.mjs', require: './pipeline.cjs' },
      './package.json': './package.json',
    },
  });
  writeFileSync(join(tree.toolsPkg, 'pipeline.mjs'), REGISTRY_ESM);
  writeFileSync(join(tree.toolsPkg, 'pipeline.cjs'), REGISTRY_CJS);
  const resolved = await resolveNativeRegistry({ anchor: tree.anchor });
  const hostEsm = await import(pathToFileURL(join(tree.toolsPkg, 'pipeline.mjs')).href);
  assert.equal(resolved.RegistryClass, hostEsm.AgentToolRegistry,
    '与宿主 ESM import 同一实例, 不混用 require 入口的第二份实现');

  // 锚点直指 dsh-tools/package.json 与 file URL 锚点同样解析
  const plain = makeHostTree();
  const byToolsManifest = await resolveNativeRegistry({
    anchor: join(plain.toolsPkg, 'package.json'),
  });
  assert.equal(byToolsManifest.diagnostics.packageVersion, '1.2.3-mock');
  const byFileUrl = await resolveNativeRegistry({
    anchor: pathToFileURL(plain.anchor).href,
  });
  assert.equal(byFileUrl.RegistryClass, byToolsManifest.RegistryClass);
  const byDirectory = await resolveNativeRegistry({ anchor: plain.presetPkg });
  assert.equal(byDirectory.RegistryClass, byToolsManifest.RegistryClass);
});

test('HF12-01 setupExposure 锚点集成: lazy 真正生效/诊断有限; 锚点失效 full fallback; full 不受锚点影响', async () => {
  const tree = makeHostTree();
  const host = new MockHost();
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const { config, tools } = makeTools({
    exposureStrategy: 'lazy', nativeRegistryHostAnchor: tree.anchor,
  });
  const handle = setupExposure({ ctx: host, tools, config, logger });
  const snap = await handle.ready;
  assert.equal(snap.effective, 'lazy');
  assert.equal(snap.resolverMode, 'host_anchor');
  assert.equal(snap.packageVersion, '1.2.3-mock');
  assert.equal(snap.capabilityCheck, 'ok');
  assert.deepEqual(host.visibleNames(agent).sort(), [...RESIDENT].sort());
  assert.equal(JSON.stringify(snap).includes(tree.base), false, 'status 诊断不泄露路径');
  handle.dispose();
  assert.equal(host.included.size, 0);

  // 锚点指向不存在路径: lazy 安全 full fallback 并报告准确原因
  const host2 = new MockHost();
  const m2 = makeTools({
    exposureStrategy: 'lazy',
    nativeRegistryHostAnchor: join(tree.base, 'no-such', 'package.json'),
  });
  const h2 = setupExposure({ ctx: host2, tools: m2.tools, config: m2.config, logger });
  assert.equal(h2.effective, 'full');
  assert.equal(h2.fallbackReason, 'native_registry_anchor_unavailable');
  assert.equal(h2.snapshot().resolverMode, 'host_anchor');
  assert.equal(host2.root.size, 11);
  h2.dispose();

  // full + 不可用锚点: 不解析 native, 正常启动
  const host3 = new MockHost();
  const m3 = makeTools({ nativeRegistryHostAnchor: join(tree.base, 'no-such', 'package.json') });
  const h3 = setupExposure({ ctx: host3, tools: m3.tools, config: m3.config, logger });
  assert.equal(h3.effective, 'full');
  assert.equal(h3.fallbackReason, null);
  assert.equal(h3.snapshot().resolverMode, null);
  assert.equal(h3.snapshot().capabilityCheck, 'not_run');
  h3.dispose();
});

test('HF12-01 real-host-check 与正式入口同一 resolver (MOCK 宿主包, 非实机)', () => {
  const tree = makeHostTree({ type: 'commonjs' });
  const script = fileURLToPath(new URL('../scripts/real-host-check.mjs', import.meta.url));
  const ok = spawnSync(process.execPath,
    [script, '--check-native-registry', '--native-anchor', tree.anchor],
    { encoding: 'utf8' });
  assert.match(ok.stdout, /\[PASS\] NATIVE_REGISTRY/);
  assert.match(ok.stdout, /"resolverMode":"host_anchor"/);
  assert.equal(ok.stdout.includes(tree.base), false, '探针输出不泄露锚点路径');
  assert.equal(ok.status, 2, '其余证据缺失仍 incomplete, 探针通过不冒充实机验收');

  const bad = spawnSync(process.execPath,
    [script, '--check-native-registry', '--native-anchor', join(tree.base, 'nope', 'package.json')],
    { encoding: 'utf8' });
  assert.match(bad.stdout, /\[FAIL\] NATIVE_REGISTRY/);
  assert.match(bad.stdout, /native_registry_anchor_unavailable/);
  assert.equal(bad.status, 1);
});

/* ------------------------- HF12-02 暴露事务 ------------------------- */

test('HF12-02 register/include 均无 disposer 且保留贡献: 不报 lazy/不双重 full, 惰性残留如实报告', async () => {
  const host = new MockHost();
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const { handle, registry } = lazySetup(host, undefined, { registerDisposer: false });
  // include 无句柄在 register 阶段先被发现并中止, 不进入 include
  assert.equal(handle.effective, 'full');
  assert.equal(handle.fallbackReason, 'definition_cleanup_unprovable');
  const snap = handle.snapshot(agent);
  assert.equal(snap.cleanupStatus, 'residual');
  assert.equal(snap.cleanupDetail, 'definition_not_included');
  assert.equal(host.included.size, 0, '未 include, 无可见残留');
  assert.equal(host.root.size, 15, 'full 只注册一套');
  const visible = host.visibleNames(agent);
  assert.equal(new Set(visible).size, visible.length, '无双重注册');
  // 孤儿 registry 中的残留定义被代次守卫阻断
  const orphan = registry.capturedDefs[0];
  await assert.rejects(orphan.execute({}, { agent }),
    (err) => err.code === 'exposure_disposed');
  const disposed = handle.dispose();
  assert.equal(host.root.size, 0);
  assert.equal(disposed.cleanupStatus, 'residual', '惰性残留不因 full 清理而消失');
  assert.equal(disposed.effective, 'full');
});

test('HF12-02 include 单缺句柄: 定义可撤销核验干净后 full fallback, cleanupStatus=residual', () => {
  const host = new MockHost({ includeDisposer: false });
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const { handle, registry } = lazySetup(host);
  assert.equal(handle.effective, 'full');
  assert.equal(handle.fallbackReason, 'include_cleanup_unprovable');
  assert.equal(handle.snapshot().cleanupStatus, 'residual');
  assert.equal(handle.snapshot().cleanupDetail, 'include_inert');
  assert.equal(registry.defs.size, 0, '定义全部撤销, included 的是空 registry');
  assert.equal(host.root.size, 15);
  handle.dispose();
  assert.equal(host.root.size, 0);
});

test('HF12-02 可见残留无法清理: failed/cleanup_unverified, 不双重 full, stale 入口阻断', async () => {
  const host = new MockHost({ includeDisposer: false });
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const { handle, registry } = lazySetup(host, undefined, { registerDisposer: 'ineffective' });
  assert.equal(handle.effective, 'failed');
  assert.equal(handle.fallbackReason, 'include_cleanup_unprovable');
  const snap = handle.snapshot(agent);
  assert.equal(snap.errorCode, 'cleanup_unverified');
  assert.equal(snap.cleanupStatus, 'residual');
  assert.equal(snap.phase, 'failed');
  assert.equal(host.root.size, 0, '不重复注册 full');
  assert.ok(host.visibleNames(agent).length >= 0);
  const stale = registry.capturedDefs.find((d) => d.name === 'context_lookup');
  await assert.rejects(stale.execute({}, { agent }),
    (err) => err.code === 'exposure_disposed', '残留入口 stale 执行被阻断');
  const again = handle.dispose();
  assert.equal(again.effective, 'failed');
  assert.equal(handle.dispose().cleanupStatus, 'residual', 'dispose 幂等');
});

test('HF12-02 宿主自动 cleanup 合法形态 (ctx.effect): 无句柄仍可 lazy 成功且卸载干净', () => {
  const contributionLog = [];
  const host = new MockHost({ effect: 'auto', includeDisposer: false, listenerOff: false, contributionLog });
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const { handle, registry } = lazySetup(host, undefined, { registerDisposer: false });
  assert.equal(handle.effective, 'lazy');
  assert.deepEqual(host.visibleNames(agent).sort(), [...RESIDENT].sort());
  const disposed = handle.dispose();
  assert.equal(disposed.cleanupStatus, 'complete');
  assert.equal(host.included.size, 0);
  assert.equal(registry.defs.size, 0);
  assert.equal(host.listenerCount(), 0);
  assert.deepEqual(host.visibleNames(agent), []);
});

test('HF12-02 listener 缺 off: 不报 lazy, full fallback 且惰性 listener 如实报告', () => {
  const host = new MockHost({ listenerOff: false });
  const { handle } = lazySetup(host);
  assert.equal(handle.effective, 'full');
  assert.equal(handle.fallbackReason, 'listener_cleanup_unprovable');
  assert.equal(handle.snapshot().cleanupStatus, 'residual');
  assert.equal(handle.snapshot().cleanupDetail, 'listener_inert');
  assert.equal(host.root.size, 15);
  // 惰性 listener: created 不触发 lazy 初始化
  const late = { id: 'late' };
  host.emitCreated(late);
  assert.equal(host.visibleNames(late).includes('umcm_tools'), false);
  handle.dispose();
  assert.equal(host.root.size, 0);
  assert.equal(host.listenerCount(), 1, 'listener 本体残留但已惰性, 如实不冒充已卸载');
});

test('HF12-02 register/include 先变更后抛错: 统一清理核验后 fallback, 无双重', async () => {
  const host = new MockHost();
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const a = lazySetup(host, undefined, { registerMutateThenThrowAt: 3 });
  assert.equal(a.handle.effective, 'full');
  assert.equal(a.handle.snapshot().cleanupStatus, 'residual');
  assert.equal(host.included.size, 0);
  assert.equal(host.root.size, 15);
  await assert.rejects(a.registry.capturedDefs[2].execute({}, { agent }),
    (err) => err.code === 'exposure_disposed');
  a.handle.dispose();
  assert.equal(host.root.size, 0);

  const host2 = new MockHost({ includeMode: 'mutateThenThrow' });
  host2.agentsList = [agent];
  const b = lazySetup(host2);
  assert.equal(b.handle.effective, 'full');
  // include 先变更后抛错: 可见工具核验干净可 fallback, 贡献本身不可查记 UNKNOWN
  assert.equal(b.handle.snapshot().cleanupStatus, 'unknown');
  assert.equal(b.handle.snapshot().cleanupDetail, 'include_threw_unverified');
  assert.equal(b.registry.defs.size, 0);
  assert.equal(host2.root.size, 15);
  b.handle.dispose();
});

test('HF12-02 getAll 抛错核验 UNKNOWN 不 fallback; 无参视图不可用时 live Agent 视图核验', () => {
  const host = new MockHost({ getAllMode: 'throw', agentsListThrows: true });
  const { handle } = lazySetup(host);
  assert.equal(handle.effective, 'failed');
  assert.equal(handle.snapshot().errorCode, 'cleanup_unverified');
  assert.equal(handle.snapshot().cleanupStatus, 'unknown');
  assert.equal(host.root.size, 0, '核验 UNKNOWN 不双重注册 full');
  handle.dispose();

  const host2 = new MockHost({ getAllMode: 'unscopedThrow', includeMode: 'throw' });
  const agent = { id: 'a' };
  host2.agentsList = [agent];
  const b = lazySetup(host2);
  assert.equal(b.handle.effective, 'full', 'live Agent 视图核验工具干净允许 fallback');
  // include 抛错贡献本身不可查: cleanupStatus 如实 UNKNOWN, 不冒充 complete
  assert.equal(b.handle.snapshot().cleanupStatus, 'unknown');
  assert.equal(b.handle.snapshot().cleanupDetail, 'include_threw_unverified');
  b.handle.dispose();
});

test('HF12-02 disposer 部分失败仍完成剩余清理; 名称冲突保留其他插件同名', () => {
  const host = new MockHost();
  host.addOtherPlugin();
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const { handle, registry } = lazySetup(host, undefined, { disposerThrowFor: 'memory_search' });
  assert.equal(handle.effective, 'lazy');
  const disposed = handle.dispose();
  assert.equal(registry.defs.size, 0, '其余定义全部清理');
  assert.equal(host.included.size, 0);
  assert.equal(disposed.cleanupStatus, 'complete');
  assert.equal(disposed.cleanupDetail, 'disposer_failed_but_verified_clean');
  assert.deepEqual([...host.root.keys()], ['other_plugin_tool']);

  const host2 = new MockHost();
  const otherDef = host2.addOtherPlugin('memory_search');
  const b = lazySetup(host2);
  assert.equal(b.handle.effective, 'failed');
  assert.equal(b.handle.fallbackReason, 'tool_name_conflict');
  assert.equal(host2.root.get('memory_search'), otherDef, '其他插件同名定义原样保留');
  assert.equal(host2.included.size, 0);
  b.handle.dispose();
  assert.equal(host2.root.get('memory_search'), otherDef);
});

test('HF12-02 agents 服务不可用: 可选依赖探测失败安全 fallback, listener 已清理', () => {
  const host = new MockHost({ agentsService: false });
  const { handle } = lazySetup(host);
  assert.equal(handle.effective, 'full');
  assert.equal(handle.fallbackReason, 'agents_service_unavailable');
  assert.equal(handle.snapshot().cleanupStatus, 'complete');
  assert.equal(host.listenerCount(), 0);
  handle.dispose();
});

test('HF12-02 loader set 先变更后失败: 恢复原集合核验, 重试成功; 读回不符同口径', async () => {
  const host = new MockHost();
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const { handle, registry } = lazySetup(host);
  const loader = registry.defs.get('umcm_tools');
  const origSet = registry.set.bind(registry);

  let armed = true;
  registry.set = (ag, names) => {
    if (armed) {
      armed = false;
      registry.perAgent.set(ag, new Set([...RESIDENT, 'memory_manage']));
      throw Object.assign(new Error('mock set mutate-then-throw'), { code: 'MOCK_SET' });
    }
    return origSet(ag, names);
  };
  await assert.rejects(loader.execute({ load: ['memory_manage', 'memory_evidence'] }, { agent }),
    (err) => err.code === 'exposure_load_failed' && /已恢复原集合/.test(err.message));
  assert.deepEqual(host.visibleNames(agent).sort(), [...RESIDENT].sort(), '原集合已恢复');
  const retry = await loader.execute({ load: ['memory_manage', 'memory_evidence'] }, { agent });
  assert.deepEqual(retry.newlyLoaded, ['memory_manage', 'memory_evidence']);

  // 读回不符: set 静默丢弃请求名
  const agent2 = { id: 'b' };
  host.emitCreated(agent2);
  registry.set = (ag, names) => origSet(ag,
    ag === agent2 ? names.filter((n) => n !== 'task_list') : names);
  await assert.rejects(loader.execute({ load: ['task_list'] }, { agent: agent2 }),
    (err) => err.code === 'exposure_load_failed');
  assert.deepEqual(host.visibleNames(agent2).sort(), [...RESIDENT].sort());
  registry.set = origSet;
  const ok = await loader.execute({ load: ['task_list'] }, { agent: agent2 });
  assert.deepEqual(ok.newlyLoaded, ['task_list']);
  handle.dispose();
});

test('HF12-02 loader 恢复失败: 该 Agent 不确定并阻断扩展, X/Y 隔离, created 恢复后解除', async () => {
  const host = new MockHost();
  const x = { id: 'x' };
  const y = { id: 'y' };
  host.agentsList = [x, y];
  const { handle, registry } = lazySetup(host);
  const loader = registry.defs.get('umcm_tools');
  const origSet = registry.set.bind(registry);
  registry.set = (ag, names) => {
    if (ag === x) {
      registry.perAgent.set(ag, new Set(['context_lookup']));
      throw Object.assign(new Error('mock set garbage'), { code: 'MOCK_SET' });
    }
    return origSet(ag, names);
  };
  await assert.rejects(loader.execute({ load: ['memory_manage'] }, { agent: x }),
    (err) => err.code === 'exposure_load_failed' && /不确定/.test(err.message));
  await assert.rejects(loader.execute({ load: ['task_list'] }, { agent: x }),
    (err) => err.code === 'exposure_agent_uncertain', '不确定 Agent loader 扩展被阻断');
  const yResult = await loader.execute({ load: ['task_list'] }, { agent: y });
  assert.deepEqual(yResult.newlyLoaded, ['task_list'], '其他 Agent 不受影响');
  assert.equal(handle.effective, 'lazy', '不全局 fallback');
  // 宿主恢复后 created 重发触发可靠恢复
  registry.set = origSet;
  host.emitCreated(x);
  assert.deepEqual(host.visibleNames(x).sort(), [...RESIDENT].sort(), '恢复初始集合');
  const after = await loader.execute({ load: ['memory_manage'] }, { agent: x });
  assert.deepEqual(after.newlyLoaded, ['memory_manage']);
  handle.dispose();
});

test('HF12-02 并发/重复 loader 事务串行不丢更新', async () => {
  const host = new MockHost();
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const { handle, registry } = lazySetup(host);
  const loader = registry.defs.get('umcm_tools');
  const results = await Promise.all([
    loader.execute({ load: ['history_search'] }, { agent }),
    loader.execute({ load: ['history_search', 'task_list'] }, { agent }),
    loader.execute({ load: ['history_search'] }, { agent }),
  ]);
  assert.deepEqual(results[0].newlyLoaded, ['history_search']);
  assert.deepEqual(results[1].newlyLoaded, ['task_list']);
  assert.deepEqual(results[2].alreadyLoaded, ['history_search']);
  for (const n of ['history_search', 'task_list']) {
    assert.ok(host.visibleNames(agent).includes(n));
  }
  handle.dispose();
});

test('HF12-02 运行中新 Agent 初始化失败: 单独记录可重试, 不全局放权', () => {
  const host = new MockHost();
  const { handle, registry } = lazySetup(host);
  const origSet = registry.set.bind(registry);
  const agent = { id: 'new' };
  let armed = true;
  registry.set = (ag, names) => {
    if (armed && ag === agent) {
      armed = false;
      registry.perAgent.set(ag, new Set(['context_lookup']));
      throw Object.assign(new Error('mock init set'), { code: 'MOCK_SET' });
    }
    return origSet(ag, names);
  };
  host.emitCreated(agent);
  assert.deepEqual(host.visibleNames(agent), [], '恢复原集合(空), 未半初始化');
  assert.equal(handle.effective, 'lazy');
  registry.set = origSet;
  host.emitCreated(agent);
  assert.deepEqual(host.visibleNames(agent).sort(), [...RESIDENT].sort(), '重试初始化成功');
  handle.dispose();
});

test('HF12-02 pending 单 listener/重复 created/迟到 resolve 与 reject/reload', async () => {
  const host = new MockHost();
  const existing = { id: 'existing' };
  host.agentsList = [existing];
  const { config, tools } = makeTools({ exposureStrategy: 'lazy' });
  const RegistryClass = makeRegistryClass();
  let resolveNative;
  const handle = setupExposure({
    ctx: host, tools, config, logger,
    loadNativeRegistry: () => new Promise((r) => { resolveNative = r; }),
  });
  assert.equal(handle.effective, 'pending');
  assert.equal(host.listenerCount(), 1, 'pending 期间单个 listener');
  const during = { id: 'during' };
  host.emitCreated(during);
  host.emitCreated(during);
  resolveNative(RegistryClass);
  const snap = await handle.ready;
  assert.equal(snap.effective, 'lazy');
  assert.equal(host.listenerCount(), 1, 'ready 后同一 listener 不双份');
  assert.deepEqual(host.visibleNames(during).sort(), [...RESIDENT].sort());
  handle.dispose();
  assert.equal(host.listenerCount(), 0);

  // dispose 后迟到 resolve: 不注册
  const host2 = new MockHost();
  const m2 = makeTools({ exposureStrategy: 'lazy' });
  let resolve2;
  const h2 = setupExposure({
    ctx: host2, tools: m2.tools, config: m2.config, logger,
    loadNativeRegistry: () => new Promise((r) => { resolve2 = r; }),
  });
  h2.dispose();
  resolve2(RegistryClass);
  await new Promise((r) => setImmediate(r));
  assert.equal(host2.included.size, 0);
  assert.equal(host2.root.size, 0);
  assert.equal(h2.effective, 'failed');

  // dispose 后迟到 reject: 不改状态、不 fallback 注册
  const host3 = new MockHost();
  const m3 = makeTools({ exposureStrategy: 'lazy' });
  let reject3;
  const h3 = setupExposure({
    ctx: host3, tools: m3.tools, config: m3.config, logger,
    loadNativeRegistry: () => new Promise((_, rej) => { reject3 = rej; }),
  });
  h3.dispose();
  reject3(Object.assign(new Error('late'), { code: 'ERR_MODULE_NOT_FOUND' }));
  await new Promise((r) => setImmediate(r));
  assert.equal(host3.root.size, 0);
  assert.equal(h3.snapshot().errorCode, 'disposed_before_ready');

  // reload 多次: 每代独立 generation, 旧代入口拒绝
  const host4 = new MockHost();
  const agent4 = { id: 'a' };
  host4.agentsList = [agent4];
  let prevLoader = null;
  let prevGeneration = 0;
  for (let i = 0; i < 3; i += 1) {
    const round = lazySetup(host4);
    assert.equal(round.handle.effective, 'lazy');
    assert.ok(round.handle.generation > prevGeneration);
    prevGeneration = round.handle.generation;
    if (prevLoader) {
      await assert.rejects(prevLoader.execute({ load: ['task_list'] }, { agent: agent4 }),
        (err) => err.code === 'exposure_disposed', '旧代 loader 拒绝');
    }
    prevLoader = round.registry.defs.get('umcm_tools');
    round.handle.dispose();
    assert.equal(host4.included.size, 0);
    assert.equal(host4.listenerCount(), 0);
  }
});

test('HF12-02 旧代业务执行拒绝, 新代 status 诊断含 cleanup/resolver 有限字段', async () => {
  const host = new MockHost();
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const first = lazySetup(host);
  const oldStatus = first.registry.defs.get('umcm_status');
  first.handle.dispose();
  await assert.rejects(oldStatus.execute({}, { agent }),
    (err) => err.code === 'exposure_disposed');
  const second = lazySetup(host);
  const loader = second.registry.defs.get('umcm_tools');
  await loader.execute({ load: ['umcm_status'] }, { agent });
  const out = await second.registry.defs.get('umcm_status').execute({}, { agent });
  assert.equal(out.data.exposure.effective, 'lazy');
  assert.equal(out.data.exposure.phase, 'committed');
  assert.equal(out.data.exposure.cleanupStatus, 'not_started');
  assert.equal(out.data.exposure.resolverMode, 'injected');
  assert.equal(out.data.exposure.capabilityCheck, 'ok');
  assert.equal(typeof out.data.exposure.generation, 'number');
  second.handle.dispose();
});

test('HF12-02 full 旧宿主缺 disposer: 按既有方式提交, dispose 残留如实 failed', async () => {
  const host = new MockHost({ rootRegisterDisposer: false });
  const { config, tools } = makeTools({});
  const handle = setupExposure({ ctx: host, tools, config, logger });
  assert.equal(handle.effective, 'full');
  assert.equal(handle.snapshot().cleanupStatus, 'unknown');
  const def = host.root.get('context_lookup');
  const disposed = handle.dispose();
  assert.equal(disposed.cleanupStatus, 'residual');
  assert.equal(disposed.effective, 'failed');
  assert.equal(disposed.errorCode, 'cleanup_unverified');
  await assert.rejects(def.execute({}, { agent: { id: 'a' } }),
    (err) => err.code === 'exposure_disposed', '残留入口 stale 执行被阻断');
});

test('HF12-02 create/close/reload 压力: listener/include/root 不积累 (MOCK)', () => {
  const host = new MockHost();
  host.addOtherPlugin();
  for (let i = 0; i < 30; i += 1) {
    const agent = { id: `agent-${i}` };
    host.agentsList = [agent];
    const { handle } = lazySetup(host);
    assert.equal(handle.effective, 'lazy', `cycle ${i}`);
    host.emitCreated({ id: `extra-${i}` });
    const disposed = handle.dispose();
    assert.equal(disposed.cleanupStatus, 'complete', `cycle ${i}`);
    assert.equal(host.listenerCount(), 0, `cycle ${i} listener 不积累`);
    assert.equal(host.included.size, 0, `cycle ${i} include 不积累`);
    assert.deepEqual([...host.root.keys()], ['other_plugin_tool']);
  }
});

test('HF12-01/02 锚点 + prefix + 协作关闭集成 (MOCK 宿主包 CJS 同步 lazy)', () => {
  const tree = makeHostTree({ type: 'commonjs' });
  const host = new MockHost();
  const agent = { id: 'a' };
  host.agentsList = [agent];
  const { config, tools } = makeTools({
    exposureStrategy: 'lazy',
    nativeRegistryHostAnchor: tree.anchor,
    toolNamePrefix: 'x_',
  });
  const handle = setupExposure({ ctx: host, tools, config, logger });
  assert.equal(handle.effective, 'lazy');
  assert.deepEqual(host.visibleNames(agent).sort(),
    ['x_context_lookup', 'x_memory_search', 'x_memory_update', 'x_umcm_tools'].sort());
  assert.equal(handle.snapshot().resolverMode, 'host_anchor');
  handle.dispose();
  assert.equal(host.included.size, 0);
  // 静态: 无硬编码宿主路径/环境变量锚点覆盖/NODE_PATH/monkey patch
  const src = readFileSync(new URL('../lib/exposure.js', import.meta.url), 'utf8');
  assert.equal(src.includes('/opt/'), false);
  assert.equal(/NODE_PATH|npm install/.test(src.replace(/不改 NODE_PATH|不运行期 `npm install`/g, '')), false);
});
