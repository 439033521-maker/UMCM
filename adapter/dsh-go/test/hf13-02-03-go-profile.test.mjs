/**
 * HF13-02 预检适用性 + HF13-03 生成器路径安全/真实配置形态回归。
 *
 * 声明：host evidence 夹具是按合同构造的「Go 回传格式」样本（合法原始
 * 形状：A resolverMode=null、D 无 status），证明校验器判定正确；不是
 * 真实宿主证据。YAML/JSON 读回不证明 DSH 配置合成，宿主合成 NOT_RUN。
 * symlink 破坏负例只用临时 fixture，不接触正式目录。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './harness.mjs';
import {
  checkGoProfile, compareActualSchema, generateGoProfiles,
  normalizeSchemaVersion, parsePatchYaml, sha256Hex,
  HOST_EVIDENCE_SCHEMA, UMCM_SKILL_NAME,
} from '../scripts/go-profile-lib.mjs';

const CHECKER = fileURLToPath(new URL('../scripts/skill-binding-check.mjs', import.meta.url));
const OFFICIAL = fileURLToPath(new URL('../skill/umcm-memory-management', import.meta.url));
const ADAPTER_PKG = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');

function writeSkill(dir, name, body = `# ${name}\n`) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\nversion: 1.0.0\n---\n\n${body}`, 'utf8');
}

function makeFixture(prefix = 'hf13-') {
  const root = tempDir(prefix);
  const hostRoot = join(root, 'host-preset', 'skills');
  writeSkill(join(hostRoot, 'host-builtin-skill'), 'host-builtin-skill');
  const commonSrc = join(root, 'common-src', 'common-skill');
  writeSkill(commonSrc, 'common-skill');
  const testRoot = join(root, 'test-root');
  const spec = {
    runId: 'hf13-test-01',
    testRoot,
    hostSkillRoots: [hostRoot],
    adapterPackageDir: ADAPTER_PKG,
    commonSkills: [{ name: 'common-skill', sourceDir: commonSrc }],
    standard: {
      inherited: {
        model: 'deepseek-v4.1-flash-high-fixture',
        writePolicy: 'human_turn',
        writeAuthorizationPhrases: ['fixture-phrase'],
        collaborativeEnabled: true,
        observationEnabled: true,
      },
    },
    groups: {
      A: { coreUrl: 'http://127.0.0.1:18766', sourceId: 'dsh-go-hf13-a', exposureStrategy: 'full' },
      B: {
        coreUrl: 'http://127.0.0.1:18767', sourceId: 'dsh-go-hf13-b',
        nativeRegistryHostAnchor: 'host-anchor-fixture', exposureStrategy: 'lazy',
      },
      D: {},
    },
  };
  const roots = {};
  for (const g of ['A', 'B', 'D']) {
    roots[g] = {
      groupRoot: join(testRoot, 'groups', g),
      profileRoot: join(testRoot, 'groups', g, 'profile'),
      skillRoot: join(testRoot, 'groups', g, 'skills'),
      sessionRoot: join(testRoot, 'groups', g, 'session'),
      storageRoot: join(testRoot, 'groups', g, 'storage'),
      stateDir: join(testRoot, 'groups', g, 'adapter-state'),
    };
  }
  return { root, hostRoot, commonSrc, testRoot, spec, roots };
}
function bindingOf(fx, g) {
  return JSON.parse(readFileSync(join(fx.roots[g].profileRoot, 'umcm-go-profile.json'), 'utf8'));
}
function hostEvidence(binding, overrides = {}) {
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
      fallbackReason: null,
      resolverMode: group === 'A' ? null : 'host_anchor',
      ...(group === 'B' ? { capabilityCheck: 'ok', moduleIdentity: 'fixture-identity', packageVersion: '1.0.0' } : {}),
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
  return { ...ev, ...overrides };
}
function treeSnapshot(dir, base = dir, out = {}) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) out[p.slice(base.length + 1)] = `link:${e.name}`;
    else if (e.isDirectory()) treeSnapshot(p, base, out);
    else out[p.slice(base.length + 1)] = sha256Hex(readFileSync(p));
  }
  return out;
}

/* ---------------- HF13-02 适用性矩阵 ---------------- */

test('HF13-02 合法 A-full（resolverMode=null）/ D-off（无 status）原始形状 PASS，N/A 不计失败', () => {
  const fx = makeFixture();
  generateGoProfiles(fx.spec);
  const preA = checkGoProfile(bindingOf(fx, 'A'), hostEvidence(bindingOf(fx, 'A')));
  assert.equal(preA.verdict, 'PASS', JSON.stringify(preA.checks.filter((c) => c.status === 'FAIL' || c.status === 'UNKNOWN')));
  assert.ok(preA.checks.some((c) => c.id === 'host-resolver' && c.status === 'N/A'));
  const preD = checkGoProfile(bindingOf(fx, 'D'), hostEvidence(bindingOf(fx, 'D')));
  assert.equal(preD.verdict, 'PASS', JSON.stringify(preD.checks.filter((c) => c.status === 'FAIL' || c.status === 'UNKNOWN')));
  for (const id of ['host-exposure', 'host-resolver', 'host-status', 'host-refs']) {
    assert.ok(preD.checks.some((c) => c.id === id && c.status === 'N/A'), `D ${id} 应 N/A`);
  }
  const preB = checkGoProfile(bindingOf(fx, 'B'), hostEvidence(bindingOf(fx, 'B')));
  assert.equal(preB.verdict, 'PASS', JSON.stringify(preB.checks.filter((c) => c.status === 'FAIL' || c.status === 'UNKNOWN')));
});

test('HF13-02 必要项缺失 UNKNOWN：A 缺 status / B 缺 resolver / B 缺实例证据 / B 未声明 loader 前固化', () => {
  const fx = makeFixture();
  generateGoProfiles(fx.spec);
  const bA = bindingOf(fx, 'A');
  const evA = hostEvidence(bA); delete evA.status;
  assert.equal(checkGoProfile(bA, evA).verdict, 'UNKNOWN');
  const bB = bindingOf(fx, 'B');
  const evB1 = hostEvidence(bB); evB1.exposure = { ...evB1.exposure, resolverMode: null };
  let pre = checkGoProfile(bB, evB1);
  assert.equal(pre.verdict, 'UNKNOWN');
  assert.ok(pre.unknowns.some((c) => c.id === 'host-resolver'));
  assert.equal(pre.blockingScope, 'B-only', 'B 缺 resolver 只停 B');
  const evB2 = hostEvidence(bB);
  evB2.exposure = { ...evB2.exposure, moduleIdentity: null, packageVersion: null };
  pre = checkGoProfile(bB, evB2);
  assert.equal(pre.verdict, 'UNKNOWN', '实例证据缺失明确未知');
  const evB3 = hostEvidence(bB); delete evB3.tools.capturedBeforeLoader;
  assert.equal(checkGoProfile(bB, evB3).verdict, 'UNKNOWN');
  const evB4 = hostEvidence(bB); evB4.tools.capturedBeforeLoader = false;
  assert.equal(checkGoProfile(bB, evB4).verdict, 'FAIL', 'loader 后名单不能测 initial');
});

test('HF13-02 错误 FAIL：版本/权限目录/组身份错、B fallback full、B injected resolver、D 有 UMCM/status/Adapter', () => {
  const fx = makeFixture();
  generateGoProfiles(fx.spec);
  const bA = bindingOf(fx, 'A');
  const evVer = hostEvidence(bA);
  evVer.status = { ...evVer.status, adapterVersion: '0.0.0-old' };
  assert.equal(checkGoProfile(bA, evVer).verdict, 'FAIL');
  const evSchema = hostEvidence(bA);
  evSchema.status = { ...evSchema.status, schema: '007' };
  assert.equal(checkGoProfile(bA, evSchema).verdict, 'FAIL', '其他 schema 不放过');
  const evSchema2 = hostEvidence(bA);
  evSchema2.status = { ...evSchema2.status, schema: 'schema008' };
  assert.equal(checkGoProfile(bA, evSchema2).verdict, 'PASS');
  assert.equal(normalizeSchemaVersion('008'), 'schema008');
  assert.equal(normalizeSchemaVersion('007'), '007');
  // A 冒出 native resolverMode = N/A 项冲突
  const evA2 = hostEvidence(bA);
  evA2.exposure = { ...evA2.exposure, resolverMode: 'native_registry' };
  assert.equal(checkGoProfile(bA, evA2).verdict, 'FAIL');
  const bB = bindingOf(fx, 'B');
  const evFb = hostEvidence(bB);
  evFb.exposure = { requested: 'lazy', effective: 'full', fallbackReason: 'x', resolverMode: 'fallback' };
  let pre = checkGoProfile(bB, evFb);
  assert.equal(pre.verdict, 'FAIL');
  assert.equal(pre.blockingScope, 'B-only');
  const evInj = hostEvidence(bB);
  evInj.exposure = { ...evInj.exposure, resolverMode: 'injected' };
  assert.equal(checkGoProfile(bB, evInj).verdict, 'FAIL', 'injected/mock 不算真实 native PASS');
  const bD = bindingOf(fx, 'D');
  assert.equal(checkGoProfile(bD, hostEvidence(bD, {
    catalog: { available_skills: [UMCM_SKILL_NAME, 'common-skill'] },
  })).verdict, 'FAIL', 'D catalog 有 UMCM');
  assert.equal(checkGoProfile(bD, hostEvidence(bD, {
    status: { workerState: 'paused_no_model' },
  })).verdict, 'FAIL', 'D 假 status（旧 fixture 形状）判冲突');
  assert.equal(checkGoProfile(bD, hostEvidence(bD, {
    exposure: { requested: 'full', effective: 'full', resolverMode: null },
  })).verdict, 'FAIL', 'D 有 exposure 判冲突');
  assert.equal(checkGoProfile(bD, hostEvidence(bD, {
    tools: { umcmToolNames: ['memory_search'] },
  })).verdict, 'FAIL', 'D 有 UMCM tool 判冲突');
  assert.equal(checkGoProfile(bD, hostEvidence(bD, { adapterRegistered: true })).verdict, 'FAIL');
});

test('HF13-02 status 真实形状归一：umcm_status summary / Core /v1/status sources', () => {
  const fx = makeFixture();
  generateGoProfiles(fx.spec);
  const bA = bindingOf(fx, 'A');
  const evSummary = hostEvidence(bA, {
    status: {
      sourceId: bA.adapter.sourceId,
      coreVersion: bA.productVersion, adapterVersion: bA.productVersion,
      protocol: { schemaVersion: '008' },
      capabilities: { extraction: { workerState: 'paused_no_model' } },
    },
  });
  assert.equal(checkGoProfile(bA, evSummary).verdict, 'PASS');
  const evCore = hostEvidence(bA, {
    status: {
      schemaVersion: '008', workerState: 'paused_no_model',
      coreVersion: bA.productVersion, adapterVersion: bA.productVersion,
      sources: [{ sourceId: bA.adapter.sourceId, host: 'dsh-go', profile: 'x' }],
    },
  });
  assert.equal(checkGoProfile(bA, evCore).verdict, 'PASS');
  const evWrongSource = hostEvidence(bA, {
    status: {
      schemaVersion: '008', workerState: 'paused_no_model',
      coreVersion: bA.productVersion, adapterVersion: bA.productVersion,
      sources: [{ sourceId: 'someone-else', host: 'dsh-go', profile: 'x' }],
    },
  });
  assert.equal(checkGoProfile(bA, evWrongSource).verdict, 'FAIL', 'source 绑定错 FAIL');
});

test('HF13-02 actual schema 公共面：三组一致 PASS / 差异 FAIL / capture 不足 UNKNOWN 单列', () => {
  const fx = makeFixture();
  generateGoProfiles(fx.spec);
  const defs = [{ name: 'read', sha256: 'a'.repeat(64) }, { name: 'write', sha256: 'b'.repeat(64) }];
  const evs = ['A', 'B', 'D'].map((g) => {
    const ev = hostEvidence(bindingOf(fx, g));
    ev.tools = { ...ev.tools, commonToolDefinitions: defs };
    return ev;
  });
  assert.equal(compareActualSchema(evs).verdict, 'PASS');
  const diff = JSON.parse(JSON.stringify(evs));
  diff[2].tools.commonToolDefinitions = [{ name: 'read', sha256: 'c'.repeat(64) }, defs[1]];
  const rDiff = compareActualSchema(diff);
  assert.equal(rDiff.verdict, 'FAIL');
  assert.ok(rDiff.failures[0].detail.includes('read'));
  const missing = JSON.parse(JSON.stringify(evs));
  delete missing[1].tools.commonToolDefinitions;
  assert.equal(compareActualSchema(missing).verdict, 'UNKNOWN', 'capture 不足单列不逼手工填');
  // 单组 capture 不足不阻塞单组 PASS，但单列
  const preA = checkGoProfile(bindingOf(fx, 'A'), hostEvidence(bindingOf(fx, 'A')));
  assert.equal(preA.verdict, 'PASS');
  assert.ok(preA.captureGaps.includes('common-surface'));
  // CLI compare
  const paths = evs.map((ev, i) => {
    const p = join(fx.root, `ev-${i}.json`);
    writeFileSync(p, JSON.stringify(ev), 'utf8');
    return p;
  });
  const r = spawnSync(process.execPath, [CHECKER, '--compare-actual-schema', ...paths], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

/* ---------------- HF13-03 路径安全 ---------------- */

function unrelatedWithMarker(fx) {
  const unrelated = join(fx.root, 'unrelated-test-fixture');
  const marker = join(unrelated, 'skills', UMCM_SKILL_NAME, 'marker');
  mkdirSync(join(unrelated, 'skills', UMCM_SKILL_NAME), { recursive: true });
  writeFileSync(marker, 'preserve me', 'utf8');
  return { unrelated, marker };
}
function assertPreserved(unrelated, marker) {
  assert.equal(readFileSync(marker, 'utf8'), 'preserve me', '外部 marker 逐字节保留');
  assert.equal(existsSync(join(unrelated, 'cordis.patch.yml')), false, '外部目录不得新增 patch');
}

test('HF13-03 复现负例：D 组目录 symlink 指向无关目录，写/删前拒绝且外部文件保留', () => {
  const fx = makeFixture();
  const { unrelated, marker } = unrelatedWithMarker(fx);
  mkdirSync(join(fx.testRoot, 'groups'), { recursive: true });
  symlinkSync(unrelated, fx.roots.D.groupRoot, 'dir');
  assert.throws(() => generateGoProfiles(fx.spec), /symlink|未受管|marker/);
  assertPreserved(unrelated, marker);
  assert.equal(existsSync(fx.roots.A.groupRoot), false, '三组统一 preflight：后一组失败前两组不生成');
  assert.equal(existsSync(fx.roots.B.groupRoot), false);
});

test('HF13-03 symlink 变体：skillRoot/父目录/patch 文件/skill 入口 symlink 均拒绝', () => {
  // skillRoot symlink（生成后植入，再重跑）
  let fx = makeFixture();
  generateGoProfiles(fx.spec);
  const { unrelated, marker } = unrelatedWithMarker(fx);
  rmSync(fx.roots.D.skillRoot, { recursive: true, force: true });
  symlinkSync(join(unrelated, 'skills'), fx.roots.D.skillRoot, 'dir');
  assert.throws(() => generateGoProfiles(fx.spec), /symlink/);
  assertPreserved(unrelated, marker);
  // patch 文件 symlink
  fx = makeFixture();
  generateGoProfiles(fx.spec);
  const outside = join(fx.root, 'outside-patch.yml');
  writeFileSync(outside, 'keep me', 'utf8');
  rmSync(join(fx.roots.A.profileRoot, 'cordis.patch.yml'));
  symlinkSync(outside, join(fx.roots.A.profileRoot, 'cordis.patch.yml'));
  assert.throws(() => generateGoProfiles(fx.spec), /symlink/);
  assert.equal(readFileSync(outside, 'utf8'), 'keep me');
  // skill 入口 symlink
  fx = makeFixture();
  generateGoProfiles(fx.spec);
  rmSync(join(fx.roots.B.skillRoot, UMCM_SKILL_NAME), { recursive: true, force: true });
  symlinkSync(OFFICIAL, join(fx.roots.B.skillRoot, UMCM_SKILL_NAME), 'dir');
  assert.throws(() => generateGoProfiles(fx.spec), /symlink/);
  // testRoot 本身 symlink
  fx = makeFixture();
  const realRoot = join(fx.root, 'real-root');
  mkdirSync(realRoot, { recursive: true });
  symlinkSync(realRoot, fx.testRoot, 'dir');
  assert.throws(() => generateGoProfiles(fx.spec), /testRoot 本身是 symlink/);
});

test('HF13-03 未受管/他 run/既有目录：不覆盖不删除；同 run 重跑与新版本更新受管产物', () => {
  let fx = makeFixture();
  mkdirSync(fx.testRoot, { recursive: true });
  writeFileSync(join(fx.testRoot, 'formal-data.txt'), 'do not touch', 'utf8');
  assert.throws(() => generateGoProfiles(fx.spec), /未受管|无本轮受管 marker/);
  assert.equal(readFileSync(join(fx.testRoot, 'formal-data.txt'), 'utf8'), 'do not touch');
  // 他 run
  fx = makeFixture();
  generateGoProfiles(fx.spec);
  const before = treeSnapshot(fx.testRoot);
  const otherRun = JSON.parse(JSON.stringify(fx.spec));
  otherRun.runId = 'hf13-other-run';
  assert.throws(() => generateGoProfiles(otherRun), /其他 run/);
  assert.deepEqual(treeSnapshot(fx.testRoot), before, '他 run 不覆盖原件');
  // 同 run 重跑幂等 + session/storage/state 运行数据保留
  writeFileSync(join(fx.roots.A.sessionRoot, 'session.jsonl'), 'host data', 'utf8');
  writeFileSync(join(fx.roots.A.stateDir, 'state.json'), 'adapter data', 'utf8');
  generateGoProfiles(fx.spec);
  assert.equal(readFileSync(join(fx.roots.A.sessionRoot, 'session.jsonl'), 'utf8'), 'host data');
  assert.equal(readFileSync(join(fx.roots.A.stateDir, 'state.json'), 'utf8'), 'adapter data');
  // marker 版本旧（模拟新版本同 run 升级）：允许更新受管产物
  const markerPath = join(fx.roots.A.groupRoot, '.umcm-go-managed.json');
  const m = JSON.parse(readFileSync(markerPath, 'utf8'));
  m.productVersion = '0.0.0-old';
  writeFileSync(markerPath, JSON.stringify(m), 'utf8');
  generateGoProfiles(fx.spec);
  assert.notEqual(JSON.parse(readFileSync(markerPath, 'utf8')).productVersion, '0.0.0-old');
  // D 已有非受管 UMCM：只报错不删
  fx = makeFixture();
  generateGoProfiles(fx.spec);
  cpSync(OFFICIAL, join(fx.roots.D.skillRoot, UMCM_SKILL_NAME), { recursive: true });
  assert.throws(() => generateGoProfiles(fx.spec), /未受管/);
  assert.equal(existsSync(join(fx.roots.D.skillRoot, UMCM_SKILL_NAME, 'SKILL.md')), true, '非受管 UMCM 不删除');
});

test('HF13-03 别名/越界/源输出重叠：override 跨组、根外、源在 testRoot 内均写前拒绝', () => {
  const fx = makeFixture();
  const bad = (mutate, pattern) => {
    const s = JSON.parse(JSON.stringify(fx.spec));
    mutate(s);
    assert.throws(() => generateGoProfiles(s), pattern);
  };
  bad((s) => { s.groups.B.skillRoot = fx.roots.A.skillRoot; }, /必须位于本组受管目录/);
  bad((s) => { s.groups.A.profileRoot = join(fx.root, 'outside'); }, /必须位于本组受管目录/);
  bad((s) => { s.groups.A.skillRoot = fx.roots.A.profileRoot; }, /受管根目录重叠/);
  bad((s) => { s.testRoot = fx.commonSrc; }, /重叠/);
  bad((s) => { s.adapterPackageDir = fx.testRoot; }, /package.json|重叠/);
  bad((s) => { delete s.testRoot; }, /testRoot/);
  bad((s) => { s.groups.A.tokenFile = join(fx.root, 'token'); }, /必须位于本组受管目录/);
  assert.equal(existsSync(fx.testRoot), false, '全部拒绝发生在任何写入之前');
});

test('HF13-03 路径空格/中文 + 只读源未改 + staging 不残留', () => {
  const fx = makeFixture('hf13 中文 空格-');
  const srcBefore = treeSnapshot(fx.commonSrc);
  const hostBefore = treeSnapshot(fx.hostRoot);
  generateGoProfiles(fx.spec);
  generateGoProfiles(fx.spec);
  assert.deepEqual(treeSnapshot(fx.commonSrc), srcBefore, '公共 Skill 源只读未改');
  assert.deepEqual(treeSnapshot(fx.hostRoot), hostBefore, '宿主内置根只读未改');
  assert.equal(readdirSync(fx.testRoot).some((e) => e.startsWith('.staging-')), false, 'staging 已清理');
  for (const g of ['A', 'B', 'D']) {
    assert.equal(checkGoProfile(bindingOf(fx, g), hostEvidence(bindingOf(fx, g))).verdict, 'PASS', g);
  }
});

/* ---------------- HF13-03 真实配置形态 ---------------- */

test('HF13-03 配置形态：standard 片段、Adapter link、三独立根、includeDefaultRoots=false、D 无 Adapter', () => {
  const fx = makeFixture();
  const summary = generateGoProfiles(fx.spec);
  assert.equal(summary.hostSynthesis, 'NOT_RUN');
  for (const g of ['A', 'B', 'D']) {
    const patch = parsePatchYaml(readFileSync(join(fx.roots[g].profileRoot, 'cordis.patch.yml'), 'utf8'));
    const insert = patch[0].insert;
    assert.ok(Array.isArray(insert), '顶层 insert 必须是数组（HF11 形态）');
    const byId = Object.fromEntries(insert.map((e) => [e.id, e]));
    assert.equal(byId['session-persistence-jsonl'].config.root, fx.roots[g].sessionRoot);
    assert.equal(byId['storage-json'].config.root, fx.roots[g].storageRoot);
    const sf = byId['preset-standard'].config.plugins;
    assert.equal(sf.length, 1, 'preset 内恰好一个 skill-filesystem');
    assert.equal(sf[0].id, 'skill-filesystem');
    assert.equal(sf[0].name, '@deepseek-ai/dsh-skill-filesystem');
    assert.equal(sf[0].config.includeDefaultRoots, false);
    assert.deepEqual(sf[0].config.customSkillDirs, [fx.roots[g].skillRoot, fx.hostRoot]);
    const pkg = JSON.parse(readFileSync(join(fx.roots[g].profileRoot, 'package.json'), 'utf8'));
    const merge = JSON.parse(readFileSync(join(fx.roots[g].profileRoot, 'umcm-go-merge-instructions.json'), 'utf8'));
    assert.equal(merge.hostSynthesis, 'NOT_RUN');
    assert.match(merge.warning, /不能当全量/);
    if (g === 'D') {
      assert.equal(byId['umcm-dsh-go-adapter'], undefined, 'D 无 Adapter 条目');
      assert.deepEqual(pkg.dependencies, {});
    } else {
      assert.equal(byId['umcm-dsh-go-adapter'].name, 'umcm-dsh-go-adapter');
      assert.equal(pkg.dependencies['umcm-dsh-go-adapter'], `link:${ADAPTER_PKG}`);
      const cfg = byId['umcm-dsh-go-adapter'].config;
      assert.equal(cfg.collaborativeEnabled, true);
      assert.equal(cfg.observationEnabled, true);
      assert.equal(cfg.writePolicy, 'human_turn');
      assert.equal('writeAuthorizationPhrases' in cfg, false, '授权短语不导出');
      assert.equal(JSON.stringify(cfg).includes('fixture-phrase'), false);
    }
  }
  // A 无 anchor 键；B 有 anchor
  const patchA = readFileSync(join(fx.roots.A.profileRoot, 'cordis.patch.yml'), 'utf8');
  assert.equal(patchA.includes('nativeRegistryHostAnchor'), false, 'A-full 不写无关锚点');
  assert.ok(readFileSync(join(fx.roots.B.profileRoot, 'cordis.patch.yml'), 'utf8')
    .includes('nativeRegistryHostAnchor'));
  // 三组 session/storage/skill 根互不相同
  const allRoots = ['A', 'B', 'D'].flatMap((g) => [fx.roots[g].sessionRoot, fx.roots[g].storageRoot, fx.roots[g].skillRoot]);
  assert.equal(new Set(allRoots).size, allRoots.length);
});

test('HF13-03 配置负例检测：旧 roots / 默认根开启 / duplicate Skill / D 含 Adapter / 工具集不一致', () => {
  const fx = makeFixture();
  generateGoProfiles(fx.spec);
  const patchPath = (g) => join(fx.roots[g].profileRoot, 'cordis.patch.yml');
  const origA = readFileSync(patchPath('A'), 'utf8');
  // 旧 roots
  const oldRoot = join(fx.root, 'profiles', 'm44-hf11-a', 'skills');
  mkdirSync(oldRoot, { recursive: true });
  writeFileSync(patchPath('A'), origA.replaceAll(JSON.stringify(fx.roots.A.skillRoot), JSON.stringify(oldRoot)), 'utf8');
  assert.equal(checkGoProfile(bindingOf(fx, 'A')).verdict, 'FAIL');
  // 默认根开启
  writeFileSync(patchPath('A'), origA.replace('includeDefaultRoots: false', 'includeDefaultRoots: true'), 'utf8');
  let pre = checkGoProfile(bindingOf(fx, 'A'));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.detail.includes('includeDefaultRoots')));
  writeFileSync(patchPath('A'), origA, 'utf8');
  // duplicate Skill：宿主根植入同名公共 Skill
  writeSkill(join(fx.hostRoot, 'common-skill'), 'common-skill');
  pre = checkGoProfile(bindingOf(fx, 'A'));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.detail.includes('duplicate')));
  rmSync(join(fx.hostRoot, 'common-skill'), { recursive: true, force: true });
  // D 含 Adapter 条目
  const origD = readFileSync(patchPath('D'), 'utf8');
  writeFileSync(patchPath('D'), `${origD}  - id: "umcm-dsh-go-adapter"\n    name: "umcm-dsh-go-adapter"\n`, 'utf8');
  assert.equal(checkGoProfile(bindingOf(fx, 'D')).verdict, 'FAIL');
  writeFileSync(patchPath('D'), origD, 'utf8');
  // 工具集不一致（证据面）
  const bB = bindingOf(fx, 'B');
  const ev = hostEvidence(bB);
  ev.tools.umcmToolNames = [...bB.expectedUmcmTools, 'memory_manage'];
  assert.equal(checkGoProfile(bB, ev).verdict, 'FAIL');
  // !!js 标签拒绝自制 parser 猜测
  writeFileSync(patchPath('A'), `${origA}  - id: "x"\n    config:\n      baseUrl: !!js "expr"\n`, 'utf8');
  pre = checkGoProfile(bindingOf(fx, 'A'));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.id === 'patch'), JSON.stringify(pre.failures));
});

test('HF13-03 提交中途失败回滚：B profile 只读时 A 原件不被覆盖、staging 清理', () => {
  const fx = makeFixture();
  generateGoProfiles(fx.spec);
  const before = treeSnapshot(fx.testRoot);
  // 让 B profile 目录不可写：提交到 B 时 rename 失败，A 已提交部分须回滚。
  chmodSync(fx.roots.B.profileRoot, 0o500);
  try {
    assert.throws(() => generateGoProfiles(fx.spec));
  } finally {
    chmodSync(fx.roots.B.profileRoot, 0o700);
  }
  assert.deepEqual(treeSnapshot(fx.testRoot), before, '失败回滚后三组原件逐字节不变');
  assert.equal(readdirSync(fx.testRoot).some((e) => e.startsWith('.staging-')), false);
});

test('HF13-02/03 兼容边角：空 testRoot、B 仅 entryUrl、D exposure none 形状、无证据 D UNKNOWN 项', () => {
  const fx = makeFixture();
  mkdirSync(fx.testRoot, { recursive: true }); // 已存在空目录合法
  const spec = JSON.parse(JSON.stringify(fx.spec));
  delete spec.groups.B.nativeRegistryHostAnchor;
  spec.groups.B.nativeRegistryEntryUrl = 'file:///host/@deepseek-ai/dsh-tools/lib/pipeline.js';
  generateGoProfiles(spec);
  assert.ok(readFileSync(join(fx.roots.B.profileRoot, 'cordis.patch.yml'), 'utf8')
    .includes('nativeRegistryEntryUrl'));
  const bD = bindingOf(fx, 'D');
  const evD = hostEvidence(bD, {
    exposure: { requested: null, effective: 'none', fallbackReason: null, resolverMode: null },
  });
  assert.equal(checkGoProfile(bD, evD).verdict, 'PASS', 'D exposure none/null 形状容忍');
  const preNone = checkGoProfile(bD);
  assert.equal(preNone.verdict, 'UNKNOWN');
  assert.deepEqual(preNone.unknowns.map((c) => c.id).sort(),
    ['host-catalog', 'host-skill-body', 'host-tools'],
    'D 无证据时只有适用项 UNKNOWN，status/exposure/resolver/refs 为 N/A');
});
