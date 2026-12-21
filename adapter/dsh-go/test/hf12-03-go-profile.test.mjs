/**
 * HF12-03（HF13-02/03 更新 fixture）：统一测试部署生成器/校验器负例与正例。
 * HF13：spec 改 testRoot 受管根；host evidence 去掉假字段——A-full
 * resolverMode=null、D-off 无 status/exposure、B 带真实 native 证据形状。
 *
 * 声明：本文件只验证配置生成与校验逻辑。host evidence 夹具是按合同构造
 * 的「Go 回传格式」样本，证明校验器能消费并判定；它不是真实宿主证据，
 * 真实 catalog/正文读取留给 Go 零模型接入阶段。无宿主证据时校验器必须
 * 输出 UNKNOWN，不得读安装文件冒充已加载。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './harness.mjs';
import {
  canonicalSkillHash, checkGoProfile, generateGoProfiles, sha256Hex,
  HOST_EVIDENCE_SCHEMA, UMCM_SKILL_NAME,
} from '../scripts/go-profile-lib.mjs';

const GENERATOR = fileURLToPath(new URL('../scripts/go-profile-template.mjs', import.meta.url));
const CHECKER = fileURLToPath(new URL('../scripts/skill-binding-check.mjs', import.meta.url));
const OFFICIAL = fileURLToPath(new URL('../skill/umcm-memory-management', import.meta.url));
const ADAPTER_PKG = fileURLToPath(new URL('..', import.meta.url));

function writeSkill(dir, name, body = `# ${name}\n`) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\nversion: 1.0.0\n---\n\n${body}`, 'utf8');
}

function makeFixture(prefix = 'hf12-03-') {
  const root = tempDir(prefix);
  const hostRoot = join(root, 'host-preset', 'skills');
  writeSkill(join(hostRoot, 'host-builtin-skill'), 'host-builtin-skill');
  const commonSrc = join(root, 'common-src', 'common-skill');
  writeSkill(commonSrc, 'common-skill');
  const testRoot = join(root, 'test-root');
  const spec = {
    runId: 'hf12-test-01',
    testRoot,
    hostSkillRoots: [hostRoot],
    adapterPackageDir: ADAPTER_PKG,
    commonSkills: [{ name: 'common-skill', sourceDir: commonSrc }],
    groups: {
      A: {
        coreUrl: 'http://127.0.0.1:18766',
        sourceId: 'dsh-go-hf12-a',
        exposureStrategy: 'full',
      },
      B: {
        coreUrl: 'http://127.0.0.1:18767',
        sourceId: 'dsh-go-hf12-b',
        nativeRegistryHostAnchor: 'host-anchor-fixture',
        exposureStrategy: 'lazy',
      },
      D: {},
    },
  };
  // 派生根（与生成器布局一致，供断言引用）
  for (const g of ['A', 'B', 'D']) {
    spec.groups[g].profileRoot = join(testRoot, 'groups', g, 'profile');
    spec.groups[g].skillRoot = join(testRoot, 'groups', g, 'skills');
  }
  return { root, hostRoot, commonSrc, spec };
}

function bindingOf(spec, group) {
  return JSON.parse(readFileSync(join(spec.groups[group].profileRoot, 'umcm-go-profile.json'), 'utf8'));
}
function patchOf(spec, group) {
  return join(spec.groups[group].profileRoot, 'cordis.patch.yml');
}
function hostEvidence(binding, overrides = {}) {
  const group = binding.group;
  const umcmDir = join(binding.skillRoot, UMCM_SKILL_NAME);
  const ev = {
    schema: HOST_EVIDENCE_SCHEMA,
    runId: binding.runId,
    group,
    agentId: 'diagnostic-agent-fixture',
    catalog: {
      available_skills: group === 'D'
        ? ['common-skill', 'host-builtin-skill']
        : [UMCM_SKILL_NAME, 'common-skill', 'host-builtin-skill'],
    },
    tools: { umcmToolNames: [...binding.expectedUmcmTools], schemaHash: 'fixture' },
  };
  if (group === 'D') {
    // HF13-02：D 无 Adapter/Core——无 exposure/status/workerState（N/A）。
    ev.skillReadFailure = { attempted: true, ok: false, error: 'skill not found' };
  } else {
    ev.exposure = {
      requested: binding.adapter.exposureStrategy,
      effective: binding.adapter.exposureStrategy,
      fallbackReason: null,
      // A-full 不解析 native：resolverMode=null 正常；B 须真实 native 证据。
      resolverMode: group === 'A' ? null : 'host_anchor',
      ...(group === 'B' ? { capabilityCheck: 'ok', moduleIdentity: 'fixture-native-identity', packageVersion: '1.0.0' } : {}),
    };
    if (group === 'B') ev.tools.capturedBeforeLoader = true;
    ev.status = {
      coreVersion: binding.productVersion,
      adapterVersion: binding.productVersion,
      schema: '008', // 真实 Core schemaVersion 形状（008 ≡ schema008）
      sourceId: binding.adapter.sourceId,
      workerState: 'paused_no_model',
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
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) treeSnapshot(p, base, out);
    else out[p.slice(base.length + 1)] = sha256Hex(readFileSync(p));
  }
  return out;
}

test('HF12-03 正确模板：三组生成，磁盘面无 FAIL，无宿主证据时 UNKNOWN（不冒充已加载）', () => {
  const { spec, hostRoot } = makeFixture();
  const summary = generateGoProfiles(spec);
  assert.equal(summary.groups.A.bindingPath.endsWith('umcm-go-profile.json'), true);
  for (const g of ['A', 'B', 'D']) {
    const binding = bindingOf(spec, g);
    const pre = checkGoProfile(binding);
    assert.equal(pre.failures.length, 0, `${g} 不应 FAIL: ${JSON.stringify(pre.failures)}`);
    assert.equal(pre.verdict, 'UNKNOWN', `${g} 无真实宿主证据必须 UNKNOWN`);
    assert.ok(pre.unknowns.some((c) => c.id === 'host-catalog'));
    assert.equal(pre.skillBodyHash.hostCanonicalSha256, null);
    // preflight 最小字段齐全
    assert.ok(pre.effectiveRoots.length >= 2);
    assert.ok(pre.effectiveRoots.some((r) => r.role === 'host' && r.declared === hostRoot),
      '合法宿主自带目录应放行并标 role=host');
    assert.equal(pre.refs.length, 7);
    assert.ok('resolverMode' in pre && 'workerState' in pre);
    assert.equal(pre.exposure.requested, g === 'D' ? null : g === 'A' ? 'full' : 'lazy');
  }
  // A/B 各自 root 同一官方九文件；D 无 UMCM、无 Adapter
  for (const g of ['A', 'B']) {
    const files = Object.keys(treeSnapshot(join(spec.groups[g].skillRoot, UMCM_SKILL_NAME)));
    assert.equal(files.length, 9, `${g} 应恰好九文件`);
  }
  assert.equal(existsSync(join(spec.groups.D.skillRoot, UMCM_SKILL_NAME)), false);
  assert.equal(readFileSync(patchOf(spec, 'D'), 'utf8').includes('umcm-dsh-go-adapter'), false);
  assert.equal(bindingOf(spec, 'A').expectedUmcmTools.length, 15);
  assert.equal(bindingOf(spec, 'B').expectedUmcmTools.length, 4);
  assert.equal(bindingOf(spec, 'D').expectedUmcmTools.length, 0);
});

test('HF12-03 宿主证据合同：格式正确的 Go 回传证据使三组 PASS', () => {
  const { spec } = makeFixture();
  generateGoProfiles(spec);
  for (const g of ['A', 'B', 'D']) {
    const binding = bindingOf(spec, g);
    const pre = checkGoProfile(binding, hostEvidence(binding));
    assert.equal(pre.verdict, 'PASS', `${g}: ${JSON.stringify(pre.checks.filter((c) => c.status !== 'PASS'))}`);
    assert.equal(pre.actualSchema.umcmToolNames.length, binding.expectedUmcmTools.length);
    if (g !== 'D') assert.equal(pre.skillBodyHash.hostCanonicalSha256, pre.skillBodyHash.officialCanonicalSha256);
  }
});

test('HF12-03 负例：customSkillDirs 指旧 HF10 目录（HF11 真实错误）被识别阻断', () => {
  const { root, spec } = makeFixture();
  generateGoProfiles(spec);
  const oldSkills = join(root, 'profiles', 'm44-hf10-b', 'skills');
  mkdirSync(oldSkills, { recursive: true });
  cpSync(OFFICIAL, join(oldSkills, UMCM_SKILL_NAME), { recursive: true });
  const patch = readFileSync(patchOf(spec, 'A'), 'utf8')
    .replaceAll(JSON.stringify(spec.groups.A.skillRoot), JSON.stringify(oldSkills));
  writeFileSync(patchOf(spec, 'A'), patch, 'utf8');
  const pre = checkGoProfile(bindingOf(spec, 'A'));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.id === 'active-roots' && c.detail.includes('m44-hf10-b')));
  assert.ok(pre.failures.some((c) => c.id === 'skill-discovery'));
});

test('HF12-03 负例：同内容但来自其他组（A 指 B skillRoot）仍 FAIL', () => {
  const { spec } = makeFixture();
  generateGoProfiles(spec);
  const patch = readFileSync(patchOf(spec, 'A'), 'utf8')
    .replaceAll(JSON.stringify(spec.groups.A.skillRoot), JSON.stringify(spec.groups.B.skillRoot));
  writeFileSync(patchOf(spec, 'A'), patch, 'utf8');
  const pre = checkGoProfile(bindingOf(spec, 'A'));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.detail.includes('跨组')));
});

test('HF12-03 负例：D catalog 留 UMCM / D 有 native 无 Adapter 均 FAIL', () => {
  const { spec } = makeFixture();
  generateGoProfiles(spec);
  const bindingD = bindingOf(spec, 'D');
  const ev = hostEvidence(bindingD, {
    catalog: { available_skills: [UMCM_SKILL_NAME, 'common-skill'] },
  });
  let pre = checkGoProfile(bindingD, ev);
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.id === 'host-catalog'));
  // 磁盘面：D skillRoot 残留 UMCM（patch 无 Adapter 也不能放行）
  cpSync(OFFICIAL, join(spec.groups.D.skillRoot, UMCM_SKILL_NAME), { recursive: true });
  pre = checkGoProfile(bindingD);
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.id === 'skill-discovery' || c.id === 'skill-material'));
  // D 读取竟然成功也 FAIL
  rmSync(join(spec.groups.D.skillRoot, UMCM_SKILL_NAME), { recursive: true, force: true });
  pre = checkGoProfile(bindingD, hostEvidence(bindingD, {
    skillReadFailure: { attempted: true, ok: true },
  }));
  assert.equal(pre.verdict, 'FAIL');
});

test('HF12-03 负例：旧目录残留（预期外 Skill / 九文件外多文件）FAIL', () => {
  const { spec } = makeFixture();
  generateGoProfiles(spec);
  writeSkill(join(spec.groups.A.skillRoot, 'stale-old-skill'), 'stale-old-skill');
  let pre = checkGoProfile(bindingOf(spec, 'A'));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.detail.includes('stale-old-skill')));
  rmSync(join(spec.groups.A.skillRoot, 'stale-old-skill'), { recursive: true, force: true });
  writeFileSync(join(spec.groups.A.skillRoot, UMCM_SKILL_NAME, 'references', 'old-extra.md'), 'old', 'utf8');
  pre = checkGoProfile(bindingOf(spec, 'A'));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.id === 'skill-material'));
});

test('HF12-03 负例：B fallback full（effective=full）FAIL 并提示不开模型测试', () => {
  const { spec } = makeFixture();
  generateGoProfiles(spec);
  const bindingB = bindingOf(spec, 'B');
  const ev = hostEvidence(bindingB, {
    exposure: { requested: 'lazy', effective: 'full', fallbackReason: 'native registry unavailable', resolverMode: 'fallback' },
    tools: { umcmToolNames: [...bindingB.expectedUmcmTools] },
  });
  const pre = checkGoProfile(bindingB, ev);
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.id === 'host-exposure' && c.detail.includes('只停 B')));
  assert.equal(pre.exposure.effective, 'full');
});

test('HF12-03 负例：工具数量对但名字错 FAIL（不以数量判 PASS）', () => {
  const { spec } = makeFixture();
  generateGoProfiles(spec);
  const bindingA = bindingOf(spec, 'A');
  const names = [...bindingA.expectedUmcmTools];
  names[names.indexOf('memory_observation')] = 'memory_observe';
  const pre = checkGoProfile(bindingA, hostEvidence(bindingA, { tools: { umcmToolNames: names } }));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.id === 'host-tools'
    && c.detail.includes('memory_observation') && c.detail.includes('memory_observe')));
});

test('HF12-03 负例：宿主自带根含 UMCM（重复入口/D 污染）FAIL，合法内置 Skill 放行', () => {
  const { spec, hostRoot } = makeFixture();
  generateGoProfiles(spec);
  assert.equal(checkGoProfile(bindingOf(spec, 'A')).failures.length, 0, '合法宿主内置目录应放行');
  cpSync(OFFICIAL, join(hostRoot, UMCM_SKILL_NAME), { recursive: true });
  for (const g of ['A', 'D']) {
    const pre = checkGoProfile(bindingOf(spec, g));
    assert.equal(pre.verdict, 'FAIL', g);
    assert.ok(pre.failures.some((c) => c.detail.includes('宿主自带根含 UMCM')));
  }
});

test('HF12-03 负例：无效 root / 重复入口 FAIL', () => {
  const { root, spec } = makeFixture();
  generateGoProfiles(spec);
  const patchPath = patchOf(spec, 'B');
  const original = readFileSync(patchPath, 'utf8');
  const bogus = join(root, 'does-not-exist', 'skills');
  const indent = original.split('\n').find((l) => l.includes(JSON.stringify(spec.groups.B.skillRoot)))
    .match(/^\s*/)[0];
  writeFileSync(patchPath, original.replace(
    JSON.stringify(spec.groups.B.skillRoot),
    `${JSON.stringify(spec.groups.B.skillRoot)}\n${indent}- ${JSON.stringify(bogus)}`,
  ), 'utf8');
  let pre = checkGoProfile(bindingOf(spec, 'B'));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.detail.includes('无效 root')));
  writeFileSync(patchPath, original.replace(
    JSON.stringify(spec.groups.B.skillRoot),
    `${JSON.stringify(spec.groups.B.skillRoot)}\n${indent}- ${JSON.stringify(spec.groups.B.skillRoot)}`,
  ), 'utf8');
  pre = checkGoProfile(bindingOf(spec, 'B'));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.detail.includes('重复入口')));
});

test('HF12-03 负例：错误 symlink（skillRoot 指向别组）FAIL', () => {
  const { spec } = makeFixture();
  generateGoProfiles(spec);
  rmSync(spec.groups.A.skillRoot, { recursive: true, force: true });
  symlinkSync(spec.groups.B.skillRoot, spec.groups.A.skillRoot, 'dir');
  const pre = checkGoProfile(bindingOf(spec, 'A'));
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.detail.includes('symlink')));
});

test('HF12-03 重跑幂等 + 路径带空格（生成/校验/CLI）', () => {
  const { root, spec } = makeFixture('hf12 03 space ');
  assert.ok(root.includes(' '), '夹具根路径应带空格');
  generateGoProfiles(spec);
  const before = treeSnapshot(spec.testRoot);
  generateGoProfiles(spec);
  assert.deepEqual(treeSnapshot(spec.testRoot), before, '同 run 重跑必须逐字节幂等');
  const bindingPath = join(spec.groups.B.profileRoot, 'umcm-go-profile.json');
  const r = spawnSync(process.execPath, [CHECKER, '--binding', bindingPath], { encoding: 'utf8' });
  assert.equal(r.status, 2, `无宿主证据 CLI 应退出 2(UNKNOWN): ${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /verdict=UNKNOWN/);
  const evPath = join(root, 'host evidence b.json');
  writeFileSync(evPath, JSON.stringify(hostEvidence(bindingOf(spec, 'B'))), 'utf8');
  const r2 = spawnSync(process.execPath,
    [CHECKER, '--binding', bindingPath, '--host-evidence', evPath, '--out', join(root, 'preflight b.json')],
    { encoding: 'utf8' });
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stdout, /verdict=PASS/);
});

test('HF12-03 生成器 CLI + spec 拒绝项（B 非 lazy / D 带 Adapter / 错绑定 / 跨组嵌套 / 缺锚点）', () => {
  const { root, spec } = makeFixture();
  const specPath = join(root, 'spec.json');
  writeFileSync(specPath, JSON.stringify(spec), 'utf8');
  const r = spawnSync(process.execPath, [GENERATOR, '--spec', specPath], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /hf12-test-01/);

  const bad = (mutate, pattern) => {
    const s = JSON.parse(JSON.stringify(spec));
    mutate(s);
    assert.throws(() => generateGoProfiles(s), pattern);
  };
  bad((s) => { s.groups.B.exposureStrategy = 'full'; }, /exposureStrategy 必须是 lazy/);
  bad((s) => { s.groups.D.coreUrl = 'http://127.0.0.1:18768'; }, /D 组不得配置 coreUrl/);
  bad((s) => { s.groups.A.sourceBindings = { adapterSourceId: 'someone-else' }; }, /错绑定拒绝生成/);
  bad((s) => { s.groups.B.skillRoot = join(s.groups.A.skillRoot, 'nested'); }, /根外\/跨组|必须位于本组受管目录/);
  bad((s) => { delete s.groups.B.nativeRegistryHostAnchor; }, /B 组必须配置 nativeRegistryHostAnchor/);
  bad((s) => { s.commonSkills = [{ name: UMCM_SKILL_NAME, sourceDir: OFFICIAL }]; }, /不得含 UMCM/);
  bad((s) => { s.groups.B.sourceId = s.groups.A.sourceId; }, /sourceId 必须各自独立/);
  bad((s) => { s.hostSkillRoots = [join(root, 'no-such-host-root')]; }, /宿主自带 Skill 根不存在/);
  bad((s) => { s.groups.B.adapterConfig = { exposureStrategy: 'full' }; }, /不得覆盖受管/);
  bad((s) => { s.groups.A.adapterConfig = { token: 'plaintext' }; }, /不得覆盖受管.*token/);
  bad((s) => { s.groups.D.profileRoot = s.groups.D.skillRoot; }, /受管根目录重叠/);
});

test('HF12-03 生成器拒绝宿主自带根含 UMCM（D 无法干净关闭时不硬生成）', () => {
  const { spec, hostRoot } = makeFixture();
  cpSync(OFFICIAL, join(hostRoot, UMCM_SKILL_NAME), { recursive: true });
  assert.throws(() => generateGoProfiles(spec), /宿主自带根含 UMCM/);
});

test('HF12-03 宿主证据负例：身份不符 / 正文 hash 不符 / Base directory 旧目录 / refs 跨组', () => {
  const { root, spec } = makeFixture();
  generateGoProfiles(spec);
  const bindingA = bindingOf(spec, 'A');
  let pre = checkGoProfile(bindingA, { ...hostEvidence(bindingA), group: 'B' });
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.id === 'host-evidence'));

  const evOldBody = hostEvidence(bindingA);
  evOldBody.skillRead = { ...evOldBody.skillRead, body: `${evOldBody.skillRead.body}\n旧版残留行\n` };
  pre = checkGoProfile(bindingA, evOldBody);
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.detail.includes('canonical hash')));

  const oldDir = join(root, 'profiles', 'm44-hf10-b', 'skills', UMCM_SKILL_NAME);
  mkdirSync(oldDir, { recursive: true });
  const evOldBase = hostEvidence(bindingA);
  evOldBase.skillRead = { ...evOldBase.skillRead, baseDirectory: oldDir };
  pre = checkGoProfile(bindingA, evOldBase);
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.detail.includes('Base directory')));

  const evCrossRefs = hostEvidence(bindingA);
  evCrossRefs.skillRead = {
    ...evCrossRefs.skillRead,
    references: evCrossRefs.skillRead.references.map((r) => ({
      ...r, realpath: join(spec.groups.B.skillRoot, UMCM_SKILL_NAME, r.path),
    })),
  };
  pre = checkGoProfile(bindingA, evCrossRefs);
  assert.equal(pre.verdict, 'FAIL');
  assert.ok(pre.failures.some((c) => c.id === 'host-refs'));
});

test('HF12-03 canonical hash：CRLF/frontmatter 差异归一，Base directory 首行抽出核对', () => {
  const body = readFileSync(join(OFFICIAL, 'SKILL.md'), 'utf8');
  const crlf = body.replace(/\n/g, '\r\n');
  assert.equal(canonicalSkillHash(crlf), canonicalSkillHash(body));
  const { spec } = makeFixture();
  generateGoProfiles(spec);
  const bindingA = bindingOf(spec, 'A');
  const ev = hostEvidence(bindingA);
  ev.skillRead = {
    body: `Base directory: ${join(spec.groups.A.skillRoot, UMCM_SKILL_NAME)}\n${body}`,
    references: ev.skillRead.references,
  };
  const pre = checkGoProfile(bindingA, ev);
  assert.equal(pre.verdict, 'PASS', JSON.stringify(pre.checks.filter((c) => c.status !== 'PASS')));
});
