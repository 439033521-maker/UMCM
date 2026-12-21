/** HF29 S0：集中 spec 派生、schema 标准化比较、usage 分离、旧 N 归属。零模型。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deriveRunSpec, normalizeToolsSchema, checkStageEvidence,
  summarizeUsageRounds, classifyNSessions, summarizeEvidenceRoot,
} from '../scripts/go-run-check.mjs';

const spec = {
  runId: 'run-1', version: 'v29', runRoot: '/tmp/run-1',
  packageRoot: '/tmp/pkg', skillRoot: '/tmp/skill',
  model: { provider: 'p', model: 'm', reasoning: 'high' },
  groups: {
    A: { profile: 'prof-a', exposure: 'full', sourceId: 'src-a' },
    B: { profile: 'prof-b', exposure: 'lazy', sourceId: 'src-b' },
    D: { profile: 'prof-d', exposure: null },
  },
};
const toolsA = [
  { name: 'context_lookup', description: 'new desc', parameters: { type: 'object', properties: { userText: { type: 'string' } } } },
  { name: 'bash', description: 'host', parameters: { type: 'object' } },
];
const toolsB = [
  { name: 'context_lookup', description: 'new desc', parameters: { type: 'object', properties: { userText: { type: 'string' } } } },
  { name: 'umcm_tools', description: 'loader', parameters: { type: 'object' } },
];
const toolsD = [{ name: 'bash', description: 'host', parameters: { type: 'object' } }];
const groupEv = (g, tools, extra = {}) => ({
  profile: spec.groups[g].profile,
  ...(g === 'D' ? {} : {
    version: 'v29', packageRoot: '/tmp/pkg', skillVersion: 'v29', skillSha256: 'abc',
    effectiveExposure: spec.groups[g].exposure,
  }),
  model: { provider: 'p', model: 'm', reasoning: 'high' },
  tools, ...extra,
});
const stageEv = (mutate) => {
  const stages = {};
  for (const s of ['F', 'N', 'L']) {
    stages[s] = { groups: { A: groupEv('A', toolsA), B: groupEv('B', toolsB), D: groupEv('D', toolsD) } };
  }
  mutate?.(stages);
  return { stages };
};

test('HF29 S0 spec 派生：F/N/L 同源、D 无 UMCM、写死旧 profile 检出', () => {
  const d = deriveRunSpec(spec);
  assert.equal(d.ok, true, d.problems.join(';'));
  for (const s of ['F', 'N', 'L']) {
    assert.equal(d.stages[s].version, 'v29');
    assert.equal(d.stages[s].groups.B.exposure, 'lazy');
    assert.equal(d.stages[s].groups.D.sourceId, null);
    assert.equal(d.stages[s].groups.D.skillRoot, null);
  }
  const bad = deriveRunSpec({ ...spec, groups: { ...spec.groups, B: { profile: 'prof-b', exposure: 'full', sourceId: 'src-b' } } });
  assert.equal(bad.ok, false);
});

test('HF29 S0 schema 标准化：键序无关、description/parameters 差异检出', () => {
  const a = normalizeToolsSchema(toolsA);
  const reordered = normalizeToolsSchema([...toolsA].reverse().map((t) => ({
    parameters: t.parameters, description: t.description, name: t.name,
  })));
  assert.equal(a.sha256, reordered.sha256);
  const oldDesc = normalizeToolsSchema(toolsA.map((t) => t.name === 'context_lookup'
    ? { ...t, description: 'old hf13 desc' } : t));
  assert.notEqual(a.sha256, oldDesc.sha256, '只改 description 也必须检出');
  assert.equal(normalizeToolsSchema([]), null);
  assert.equal(normalizeToolsSchema(null), null);
});

test('HF29 S0 阶段校验：同版通过；旧 N schema/profile、fallback、D 含 UMCM、缺证据阻塞', () => {
  assert.equal(checkStageEvidence(spec, stageEv()).ok, true);
  // 旧 N：profile 写死旧值 + 旧描述 schema
  const oldN = checkStageEvidence(spec, stageEv((stages) => {
    stages.N.groups.A = groupEv('A', toolsA.map((t) => t.name === 'context_lookup'
      ? { ...t, description: 'old' } : t), { profile: 'm44-hf13-a' });
  }));
  assert.equal(oldN.ok, false);
  assert.deepEqual(oldN.blockedStages, ['N']);
  assert.deepEqual(oldN.countableStages, ['F', 'L']);
  assert.match(oldN.stages.N.groups.A.reasons.join(' '), /old_profile|tool_schema_mismatch/);
  // B fallback full
  const fb = checkStageEvidence(spec, stageEv((stages) => {
    stages.F.groups.B = groupEv('B', toolsB, { effectiveExposure: 'full', fallback: 'full' });
  }));
  assert.equal(fb.stages.F.blocked, true);
  // D 含 UMCM
  const dBad = checkStageEvidence(spec, stageEv((stages) => {
    stages.L.groups.D = groupEv('D', [...toolsD, { name: 'memory_search', description: 'x', parameters: {} }]);
  }));
  assert.equal(dBad.stages.L.blocked, true);
  // 缺阶段证据
  const missing = checkStageEvidence(spec, { stages: { F: stageEv().stages.F } });
  assert.deepEqual(missing.blockedStages.sort(), ['L', 'N']);
  // 错版本
  const wrongVer = checkStageEvidence(spec, stageEv((stages) => {
    stages.N.groups.B = groupEv('B', toolsB, { version: 'v13', skillVersion: 'v13' });
  }));
  assert.equal(wrongVer.stages.N.blocked, true);
});

test('HF29 S0 usage 分离：requests 取 usageSums、toolCalls 独立、标题 UNKNOWN、失败轮计入', () => {
  const sum = summarizeUsageRounds([
    { usageSums: { requests: 4, totalTokens: 100, inputTokens: 10, outputTokens: 5, cacheReadTokens: 80, cacheWriteTokens: 0 }, toolCalls: [{}, {}, {}, {}, {}, {}], titleUsageKnown: false },
    { usage: [{}, {}], toolCalls: [{}], usageSums: { totalTokens: 50 } },
  ]);
  assert.equal(sum.requests, 6);
  assert.equal(sum.toolCalls, 7);
  assert.equal(sum.totalTokens, 150);
  assert.equal(sum.titleUsage, 'UNKNOWN');
});

test('HF29 S0 旧 N 归属与证据根汇总（合成夹具）', () => {
  const n = classifyNSessions({
    kind: 'hf13-n',
    groups: {
      A: { profile: 'm44-hf13-a', turns: [{ requests: 1, tools: [], usageSums: { totalTokens: 10 } }] },
      B: { profile: 'prof-b', turns: [{ requests: 1, tools: [], usageSums: { totalTokens: 8 } }] },
      D: { profile: 'prof-d', turns: [] },
    },
  }, spec);
  assert.equal(n.verdict, 'old_profile/tool_schema_mismatch');
  assert.equal(n.groups.A.countable, false);
  assert.equal(n.groups.B.countable, true);
  const root = mkdtempSync(join(tmpdir(), 'hf29-ev-'));
  mkdirSync(join(root, 'tests', 'f02', 'F02', 'A'), { recursive: true });
  mkdirSync(join(root, 'n'), { recursive: true });
  writeFileSync(join(root, 'tests', 'f02', 'F02', 'A', 'A-rounds.json'), JSON.stringify({
    runId: 'r', group: 'A', scenarioId: 'F02',
    rounds: [{ usageSums: { requests: 4, totalTokens: 92928 }, toolCalls: [{}, {}, {}, {}, {}, {}], titleUsageKnown: false }],
  }));
  writeFileSync(join(root, 'n', 'N-sessions.json'), JSON.stringify({
    kind: 'hf13-n',
    groups: { A: { profile: 'm44-hf13-a', turns: [] }, B: { profile: 'm44-hf13-b', turns: [] }, D: { profile: 'm44-hf13-d', turns: [] } },
  }));
  const summary = summarizeEvidenceRoot(root, '2.3.0-s5-m4.4-realbehavior-rework3-hotfix28');
  assert.equal(summary.attempts[0].usage.requests, 4);
  assert.equal(summary.attempts[0].usage.toolCalls, 6);
  assert.equal(summary.n.verdict, 'old_profile/tool_schema_mismatch');
});
