/**
 * HF13-01 回归：原生模块解析兼容（import-only/条件导出/受信 binding）。
 *
 * 证据分级：临时目录中的 @deepseek-ai/dsh-tools 是虚构 Node 包（真实
 * Node 模块解析/ESM/CJS/link 语义为真，DSH Go 宿主实机为 NOT_RUN）。
 * 同类断言与宿主侧 probe.mjs 经裸 specifier 正常 import 的类做 ===
 * 比较，不用 mock 注入掩盖 resolver。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, writeFileSync, symlinkSync, renameSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveConfig } from '../lib/config.js';
import { buildTools } from '../lib/tools.js';
import { setupExposure, resolveNativeRegistry } from '../lib/exposure.js';

const logger = { info() {}, warn() {}, error() {}, debug() {} };
const REGISTRY_ESM = (tag) => `
export class AgentToolRegistry {
  static tag = ${JSON.stringify(tag)};
  constructor() { this.defs = new Map(); this.perAgent = new WeakMap(); }
  register(def) { this.defs.set(def.name, def); return () => this.defs.delete(def.name); }
  getAll(agent) {
    if (!agent) return [...this.defs.values()];
    return [...(this.perAgent.get(agent) ?? [])].map((n) => this.defs.get(n)).filter(Boolean);
  }
  set(agent, names) { this.perAgent.set(agent, new Set(names)); }
}
`;
const REGISTRY_CJS = (tag) => `
class AgentToolRegistry {
  constructor() { this.defs = new Map(); this.perAgent = new WeakMap(); }
  register(def) { this.defs.set(def.name, def); return () => this.defs.delete(def.name); }
  getAll(agent) {
    if (!agent) return [...this.defs.values()];
    return [...(this.perAgent.get(agent) ?? [])].map((n) => this.defs.get(n)).filter(Boolean);
  }
  set(agent, names) { this.perAgent.set(agent, new Set(names)); }
}
AgentToolRegistry.tag = ${JSON.stringify(tag)};
module.exports = { AgentToolRegistry };
`;

/**
 * 虚构宿主树：host/package.json + host/node_modules/@deepseek-ai/dsh-tools。
 * files: 包内相对路径 -> 内容；manifest 覆盖默认清单字段。
 */
function makeTree({ manifest = {}, files = {}, hostName = 'host', baseSuffix = '' } = {}) {
  const base = mkdtempSync(join(tmpdir(), `hf13-01${baseSuffix}-`));
  const host = join(base, hostName);
  const pkg = join(host, 'node_modules', '@deepseek-ai', 'dsh-tools');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(host, 'package.json'),
    JSON.stringify({ name: 'host', version: '1.0.0', type: 'module' }));
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh-tools', version: '1.0.0', type: 'module',
    exports: { './pipeline': { import: './pipeline.mjs' } },
    ...manifest,
  }));
  const allFiles = { 'pipeline.mjs': REGISTRY_ESM('pipeline'), ...files };
  for (const [rel, content] of Object.entries(allFiles)) {
    const target = join(pkg, rel);
    mkdirSync(join(target, '..'), { recursive: true });
    writeFileSync(target, content);
  }
  // 宿主侧正常 import 入口（裸 specifier，宿主解析上下文）。
  writeFileSync(join(host, 'probe.mjs'),
    "export { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';\n");
  return { base, host, pkg, anchor: join(host, 'package.json') };
}

const hostImport = (tree) => import(pathToFileURL(join(tree.host, 'probe.mjs')).href);

test('HF13-01 import-only 外链: anchor resolver 得到与 host/probe.mjs 同一类 (===)', async () => {
  const tree = makeTree();
  const hostSide = await hostImport(tree);
  assert.equal(typeof hostSide.AgentToolRegistry, 'function', '宿主正常 import 成功');
  const diagnostics = {};
  const resolved = await resolveNativeRegistry({ anchor: tree.anchor, diagnostics });
  assert.equal(resolved.RegistryClass, hostSide.AgentToolRegistry, '同一类身份，不是 mock/第二份');
  assert.equal(diagnostics.resolverMode, 'host_anchor');
  assert.equal(diagnostics.resolutionDetail, 'esm_native_anchor_resolve');
  assert.equal(diagnostics.packageVersion, '1.0.0');
  assert.equal(diagnostics.hostInstanceConsistency, 'unverified');
  assert.equal(JSON.stringify(diagnostics).includes(tree.base), false, '诊断不泄露路径');
});

test('HF13-01 import-only 裸解析 (插件在宿主树内) 与 entryUrl 受信 binding 同一类', async () => {
  const tree = makeTree();
  const hostSide = await hostImport(tree);
  const bare = await resolveNativeRegistry({
    anchor: null,
    baseUrl: pathToFileURL(join(tree.host, 'lib', 'exposure.js')).href,
  });
  assert.equal(bare.RegistryClass, hostSide.AgentToolRegistry);
  assert.equal(bare.diagnostics.resolverMode, 'plugin_bare');

  const entryUrl = pathToFileURL(join(tree.pkg, 'pipeline.mjs')).href;
  const bound = await resolveNativeRegistry({ entryUrl });
  assert.equal(bound.RegistryClass, hostSide.AgentToolRegistry);
  assert.equal(bound.diagnostics.resolverMode, 'host_entry_url');
  assert.equal(bound.diagnostics.resolutionDetail, 'trusted_entry_url');
  // entryUrl + anchor 一致时通过；期望版本一致通过。
  const both = await resolveNativeRegistry({
    anchor: tree.anchor, entryUrl, expectedVersion: '1.0.0',
  });
  assert.equal(both.RegistryClass, hostSide.AgentToolRegistry);
});

test('HF13-01 config: entryUrl/expectedVersion 形态校验, 无环境变量覆盖', () => {
  assert.equal(resolveConfig({}, {}).nativeRegistryEntryUrl, null);
  assert.equal(resolveConfig({}, {}).nativeRegistryExpectedVersion, null);
  assert.equal(
    resolveConfig({ nativeRegistryEntryUrl: 'file:///host%20dir/pipeline.mjs' }, {})
      .nativeRegistryEntryUrl,
    'file:///host%20dir/pipeline.mjs');
  for (const bad of ['https://example.com/pipeline.mjs', '/abs/pipeline.mjs',
    'relative/pipeline.mjs', 'file:///x.mjs?q=1', 'file:///x.mjs#frag',
    'file://host/share/x.mjs', '', 42, true, {}]) {
    assert.throws(() => resolveConfig({ nativeRegistryEntryUrl: bad }, {}),
      /nativeRegistryEntryUrl/, JSON.stringify(bad));
  }
  for (const bad of ['', 42, 'x'.repeat(65)]) {
    assert.throws(() => resolveConfig({ nativeRegistryExpectedVersion: bad }, {}),
      /nativeRegistryExpectedVersion/, JSON.stringify(bad));
  }
  assert.equal(resolveConfig({}, { UMCM_NATIVE_REGISTRY_ENTRY_URL: 'file:///evil.mjs' })
    .nativeRegistryEntryUrl, null);
});

test('HF13-01 CJS require-only 同步同一实例; 普通 ESM; import/require 不同导出取 ESM', async () => {
  const cjs = makeTree({
    manifest: {
      type: 'commonjs',
      exports: { './pipeline': { require: './pipeline.cjs' } },
    },
    files: { 'pipeline.cjs': REGISTRY_CJS('cjs') },
  });
  const resolved = resolveNativeRegistry({ anchor: cjs.anchor });
  assert.equal(typeof resolved.RegistryClass, 'function', 'CJS 同步返回');
  assert.equal(resolved.diagnostics.resolutionDetail, 'require_resolve');
  const hostRequire = createRequire(pathToFileURL(cjs.anchor).href);
  assert.equal(resolved.RegistryClass,
    hostRequire(join(cjs.pkg, 'pipeline.cjs')).AgentToolRegistry);

  const esm = makeTree({
    manifest: { exports: { '.': './index.js', './pipeline': './pipeline.js' } },
    files: {
      'pipeline.js': REGISTRY_ESM('plain-esm'),
      'index.js': "export { AgentToolRegistry } from './pipeline.js';\n",
    },
  });
  const plain = await resolveNativeRegistry({ anchor: esm.anchor });
  assert.equal(plain.RegistryClass, (await hostImport(esm)).AgentToolRegistry);

  const dual = makeTree({
    manifest: {
      type: 'commonjs',
      exports: { './pipeline': { import: './pipeline.mjs', require: './pipeline.cjs' } },
    },
    files: { 'pipeline.cjs': REGISTRY_CJS('require-side') },
  });
  const dualResolved = await resolveNativeRegistry({ anchor: dual.anchor });
  assert.equal(dualResolved.RegistryClass, (await hostImport(dual)).AgentToolRegistry,
    '与宿主 ESM import 同一实例，不混 require 入口');
  assert.equal(dualResolved.RegistryClass.tag, 'pipeline');
});

test('HF13-01 node/default 条件顺序与嵌套/数组由 Node 原生裁决', async () => {
  const nested = makeTree({
    manifest: {
      exports: {
        './pipeline': {
          node: { import: './node-import.mjs', default: './node-default.mjs' },
          default: './default.mjs',
        },
      },
    },
    files: {
      'node-import.mjs': REGISTRY_ESM('node-import'),
      'node-default.mjs': REGISTRY_ESM('node-default'),
      'default.mjs': REGISTRY_ESM('default'),
    },
  });
  const nestedResolved = await resolveNativeRegistry({ anchor: nested.anchor });
  assert.equal(nestedResolved.RegistryClass, (await hostImport(nested)).AgentToolRegistry);
  assert.equal(nestedResolved.RegistryClass.tag, 'node-import');

  const defaultOnly = makeTree({
    manifest: { exports: { './pipeline': { default: './pipeline.mjs' } } },
  });
  const defaultResolved = await resolveNativeRegistry({ anchor: defaultOnly.anchor });
  assert.equal(defaultResolved.RegistryClass.tag, 'pipeline');

  const arrayForm = makeTree({
    manifest: {
      exports: { './pipeline': [{ import: './pipeline.mjs' }, './fallback.mjs'] },
    },
    files: { 'fallback.mjs': REGISTRY_ESM('fallback') },
  });
  const arrayResolved = await resolveNativeRegistry({ anchor: arrayForm.anchor });
  assert.equal(arrayResolved.RegistryClass, (await hostImport(arrayForm)).AgentToolRegistry);
});

test('HF13-01 legacy 无 exports (main + pipeline.js): ESM 子路径不可用时取裸包 main', async () => {
  const legacy = makeTree({
    manifest: { main: './index.js', exports: undefined },
    files: {
      'index.js': REGISTRY_ESM('main'),
      'pipeline.js': REGISTRY_ESM('legacy-pipeline'),
    },
  });
  // JSON.stringify 丢弃 undefined exports，得到无 exports 清单。
  const resolved = await resolveNativeRegistry({ anchor: legacy.anchor });
  // 宿主 ESM import pipeline 子路径本身失败（无扩展名），裸包 main
  // 才是宿主 ESM 可达实例；不回退 require 选另一文件。
  assert.equal(resolved.RegistryClass.tag, 'main');
  assert.equal(resolved.diagnostics.resolutionDetail, 'esm_native_anchor_resolve');
});

test('HF13-01 不支持/无导出形态明确失败, 不选错类', () => {
  const typesOnly = makeTree({
    manifest: { exports: { './pipeline': { types: './pipeline.d.ts' } } },
  });
  assert.throws(() => resolveNativeRegistry({ anchor: typesOnly.anchor }),
    (err) => err.code === 'native_registry_anchor_unresolvable'
      && /ERR_PACKAGE_PATH_NOT_EXPORTED/.test(err.message));

  const noExports = makeTree({ manifest: { exports: {} } });
  assert.throws(() => resolveNativeRegistry({ anchor: noExports.anchor }),
    (err) => err.code === 'native_registry_anchor_unresolvable');

  const invalidTarget = makeTree({
    manifest: { exports: { './pipeline': { import: '../outside.mjs' } } },
  });
  writeFileSync(join(invalidTarget.host, 'node_modules', '@deepseek-ai', 'outside.mjs'),
    REGISTRY_ESM('outside'));
  assert.throws(() => resolveNativeRegistry({ anchor: invalidTarget.anchor }),
    (err) => err.code === 'native_registry_anchor_unresolvable',
    '包外 target 由 Node 拒绝，不加载包外文件');
});

test('HF13-01 身份拒绝: 错误版本/任意 JS/远程/越界 symlink/同名第二份', async () => {
  const tree = makeTree();
  assert.throws(
    () => resolveNativeRegistry({ anchor: tree.anchor, expectedVersion: '9.9.9' }),
    (err) => err.code === 'native_registry_identity_mismatch');
  assert.throws(
    () => resolveNativeRegistry({ entryUrl: 'https://example.com/pipeline.mjs' }),
    (err) => err.code === 'native_registry_identity_mismatch');
  // 任意 JS 路径（不在固定包内）拒绝。
  const arbitrary = join(tree.base, 'arbitrary.mjs');
  writeFileSync(arbitrary, REGISTRY_ESM('arbitrary'));
  assert.throws(
    () => resolveNativeRegistry({ entryUrl: pathToFileURL(arbitrary).href }),
    (err) => err.code === 'native_registry_identity_mismatch');
  // entryUrl 入口 symlink 越界拒绝。
  const escapeTree = makeTree();
  const outside = join(escapeTree.base, 'outside.mjs');
  writeFileSync(outside, REGISTRY_ESM('outside'));
  rmSync(join(escapeTree.pkg, 'pipeline.mjs'));
  symlinkSync(outside, join(escapeTree.pkg, 'pipeline.mjs'));
  assert.throws(
    () => resolveNativeRegistry({
      entryUrl: pathToFileURL(join(escapeTree.pkg, 'pipeline.mjs')).href,
    }),
    (err) => err.code === 'native_registry_identity_mismatch');
  assert.throws(() => resolveNativeRegistry({ anchor: escapeTree.anchor }),
    (err) => err.code === 'native_registry_identity_mismatch');
  // 同名第二份：entryUrl 指向另一份 + anchor 指向宿主份 => 拒绝混用。
  const other = makeTree({ manifest: { version: '2.0.0' } });
  assert.throws(
    () => resolveNativeRegistry({
      anchor: tree.anchor,
      entryUrl: pathToFileURL(join(other.pkg, 'pipeline.mjs')).href,
    }),
    (err) => err.code === 'native_registry_identity_mismatch');
  // 第二份单独经其自身 anchor 解析则选该份（锚点决定宿主树）。
  const otherResolved = await resolveNativeRegistry({ anchor: other.anchor });
  assert.equal(otherResolved.diagnostics.packageVersion, '2.0.0');
});

test('HF13-01 host 移动/cwd 不同/路径带空格: import-only 仍同一类', async () => {
  const tree = makeTree({ hostName: 'host dir with spaces' });
  const prevCwd = process.cwd();
  process.chdir(tree.base);
  try {
    const resolved = await resolveNativeRegistry({ anchor: tree.anchor });
    assert.equal(resolved.RegistryClass, (await hostImport(tree)).AgentToolRegistry);
  } finally {
    process.chdir(prevCwd);
  }
  const movedHost = join(tree.base, 'moved host');
  renameSync(tree.host, movedHost);
  const moved = await resolveNativeRegistry({ anchor: join(movedHost, 'package.json') });
  assert.equal(moved.diagnostics.packageVersion, '1.0.0');
  assert.throws(() => resolveNativeRegistry({ anchor: tree.anchor }),
    (err) => err.code === 'native_registry_anchor_unavailable');
});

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
      sourceId: 'hf13-test-src', registered: true, coreIdentity: {},
      summary: () => ({ sourceId: 'hf13-test-src' }),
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

class MockHost {
  constructor() {
    this.root = new Map();
    this.included = new Set();
    this.listeners = new Map();
    this.agentsList = [];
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
        const defs = [...this.root.values()];
        for (const registry of this.included) defs.push(...registry.getAll(agent));
        return defs;
      },
    };
    this.agents = { list: () => this.agentsList };
  }

  on(event, handler) {
    this.listeners.set(event, handler);
    return () => { this.listeners.delete(event); };
  }

  visibleNames(agent) {
    return this.tools.getAll(agent).map((d) => d.name);
  }
}

test('HF13-01 setupExposure: import-only lazy 真正生效, 计数口径 planned/registered/agentVisible', async () => {
  const tree = makeTree();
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
  assert.equal(snap.resolutionDetail, 'esm_native_anchor_resolve');
  assert.equal(snap.hostInstanceConsistency, 'unverified');
  assert.equal(snap.plannedDefinitionCount, tools.length + 1, '计划含 loader');
  assert.equal(snap.registeredCount, tools.length + 1, '实际注册含 loader');
  const agentSnap = handle.snapshot(agent);
  assert.equal(agentSnap.agentVisibleCount, 4, '常驻三入口 + loader');
  assert.equal(agentSnap.visibleCount, 4);
  handle.dispose();
  assert.equal(host.included.size, 0);
});

test('HF13-01 旧 full 不解析 native: 无 native/agents/坏锚点/entryUrl 均正常 full', () => {
  const host = new MockHost();
  host.agents = undefined;
  const { config, tools } = makeTools({
    exposureStrategy: 'full',
    nativeRegistryHostAnchor: '/no-such-host/package.json',
    nativeRegistryEntryUrl: 'file:///no-such-host/pipeline.mjs',
    nativeRegistryExpectedVersion: '9.9.9',
  });
  const handle = setupExposure({ ctx: host, tools, config, logger });
  const snap = handle.snapshot();
  assert.equal(snap.effective, 'full');
  assert.equal(snap.resolverMode, null, 'full 不查 native');
  assert.equal(snap.capabilityCheck, 'not_run');
  assert.equal(snap.plannedDefinitionCount, tools.length);
  assert.equal(snap.registeredCount, tools.length);
  handle.dispose();
});

test('HF13-01 旧 lazy 缺能力 fallback 无残留, 原因可解释', async () => {
  const tree = makeTree({ manifest: { exports: { './pipeline': { types: './x.d.ts' } } } });
  const host = new MockHost();
  host.agentsList = [{ id: 'a' }];
  const { config, tools } = makeTools({
    exposureStrategy: 'lazy', nativeRegistryHostAnchor: tree.anchor,
  });
  const handle = setupExposure({ ctx: host, tools, config, logger });
  const snap = await handle.ready;
  assert.equal(snap.effective, 'full');
  assert.equal(snap.fallbackReason, 'native_registry_anchor_unresolvable');
  assert.equal(snap.resolutionDetail, 'esm_and_require_failed');
  assert.equal(snap.registeredCount, tools.length, 'fallback 实际注册业务定义数');
  assert.equal(host.included.size, 0, '无 include 残留');
  assert.equal(host.listeners.size, 0, '无 listener 残留');
  assert.equal(host.root.size, tools.length);
  handle.dispose();
});

test('HF13-01 real-host-check 同一 resolver: import-only anchor/entryUrl 探针', () => {
  const tree = makeTree();
  const script = fileURLToPath(new URL('../scripts/real-host-check.mjs', import.meta.url));
  const byAnchor = spawnSync(process.execPath,
    [script, '--check-native-registry', '--native-anchor', tree.anchor],
    { encoding: 'utf8' });
  assert.match(byAnchor.stdout, /NATIVE_REGISTRY/);
  assert.match(byAnchor.stdout, /"resolverMode":"host_anchor"/);
  assert.match(byAnchor.stdout, /"resolutionDetail":"esm_native_anchor_resolve"/);
  assert.match(byAnchor.stdout, /"capabilityCheck":"ok"/);
  assert.equal(byAnchor.stdout.includes(tree.base), false, '探针不回显本地路径');

  const entryUrl = pathToFileURL(join(tree.pkg, 'pipeline.mjs')).href;
  const byEntry = spawnSync(process.execPath,
    [script, '--check-native-registry', '--native-entry-url', entryUrl,
      '--native-expected-version', '1.0.0'],
    { encoding: 'utf8' });
  assert.match(byEntry.stdout, /"resolverMode":"host_entry_url"/);
  assert.match(byEntry.stdout, /"capabilityCheck":"ok"/);

  const wrongVersion = spawnSync(process.execPath,
    [script, '--check-native-registry', '--native-anchor', tree.anchor,
      '--native-expected-version', '9.9.9'],
    { encoding: 'utf8' });
  assert.match(wrongVersion.stdout, /native_registry_identity_mismatch/);
});
