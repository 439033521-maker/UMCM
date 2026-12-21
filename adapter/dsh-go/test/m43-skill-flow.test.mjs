/**
 * M4.3 Rework1 F03：T01–T24 工程行为轨迹专项测试。
 *
 * 方法（施工单 §3.1）：脚本化 Agent —— 固定输入、前置状态、允许操作、
 * 显式模拟决定（scripted_decision）→ 通过正式注册工具执行（actual_tool）
 * → 检查真实回执（receipt）→ 检查 Core 最终状态（state_assertion）。
 * 宿主侧为 FakeHost 注册模拟（可观察注册/卸载/重载生命周期），Core 侧为
 * 真实进程（harness.startCore）；静态文案 match / 全假客户端不作为 Core
 * 协作验证。模拟只证明确定操作序列满足合同，不证明真实模型会自主选择
 * 该序列：每条轨迹日志固定记录 model_behavior=NOT_RUN_MODEL。
 *
 * 前置状态只经正式接口播种（owner HTTP / 注册工具 / 真实会话事件），
 * 不直接改库；SQLite 只读断言最终状态。测试数据均为合成样本。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import * as plugin from '../lib/index.js';
import { S0_BASELINE, resolveConfig, ConfigError } from '../lib/config.js';
import {
  buildTools, BASELINE_TOOL_DESCRIPTIONS, memorySkillGuidanceMode,
} from '../lib/tools.js';
import { MEMORY_SKILL_SHORT_GUIDANCE } from '../lib/skill-guidance.js';
import {
  startCore, tempDir, waitFor, FakeHost, FakeSession, resetSeq,
  turnStart, userMessage,
} from './harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ADAPTER_ROOT = join(HERE, '..');
const SKILL_DIR = join(ADAPTER_ROOT, 'skill', 'umcm-memory-management');
const SKILL_FILES = [
  'SKILL.md', 'manifest.json',
  'references/retrieval-policy.md', 'references/write-policy.md',
  'references/correction-policy.md', 'references/consolidation-policy.md',
  'references/evidence-policy.md', 'references/examples.md',
  'references/maintenance-policy.md',
];
const BASE_TOOLS = [
  'context_lookup', 'memory_search', 'history_search', 'history_read',
  'memory_update', 'task_list', 'task_get', 'task_update',
  'project_list', 'project_bind', 'umcm_status',
];
const COLLAB_TOOLS = ['memory_manage', 'memory_evidence', 'memory_detail'];
const CORE_ON = {
  collaborative: { enabled: true },
  observation: { enabled: true, recallEnabled: true, maintenanceBatchSize: 20 },
};

/* ---------------- 轨迹日志：scripted_decision/actual_tool/receipt/state_assertion ---------------- */

function trace(caseId, fields) {
  console.log(`M43TRACE ${JSON.stringify({ caseId, model_behavior: 'NOT_RUN_MODEL', ...fields })}`);
}

function receiptSummary(out) {
  if (out === null || typeof out !== 'object') return { value: String(out).slice(0, 120) };
  const r = out.data?.result ?? out.data?.receipt ?? out.data?.plan ?? null;
  const summary = { ok: out.ok, status: out.status };
  if (r !== null && typeof r === 'object') {
    for (const k of ['committed', 'replayed', 'outcome', 'state', 'eligible', 'identityId', 'memoryId', 'revision', 'independentEvidence', 'currentStatus', 'totalCandidates']) {
      if (r[k] !== undefined) summary[k] = r[k];
    }
    if (Array.isArray(r.results)) summary.results = r.results.map((x) => ({ opId: x.opId, outcome: x.outcome, memoryId: x.memoryId ?? null, revision: x.revision ?? null }));
    if (Array.isArray(r.items)) summary.items = r.items.map((x) => x.text ?? x.eventId ?? x.memoryId).slice(0, 5);
    if (Array.isArray(r.blocks)) summary.blocks = r.blocks.map((b) => ({ kind: b.kind, text: String(b.text).slice(0, 80) }));
    if (r.currentEvidence) summary.currentEventId = r.currentEvidence.eventId;
  }
  if (out.data?.reason) summary.reason = out.data.reason;
  if (out.data?.code) summary.code = out.data.code;
  if (out.ok === false && out.message) summary.message = String(out.message).slice(0, 160);
  return summary;
}

/* ---------------- 挂载 / 会话 / 脚本化 Agent ---------------- */

function pluginConfig(core, stateDir, overrides = {}) {
  return {
    coreUrl: core.base,
    token: core.secrets.adapterToken,
    stateDir,
    batchIntervalMs: 100,
    uploadTimeoutMs: 2000,
    toolTimeoutMs: 3000,
    backoffMinMs: 500,
    backoffMaxMs: 1500,
    logLevel: 'silent',
    hostVersions: { ...S0_BASELINE },
    ...overrides,
  };
}

function mount(core, stateDir, overrides = {}) {
  const host = new FakeHost();
  const dispose = plugin.apply(host, pluginConfig(core, stateDir, overrides));
  assert.equal(typeof dispose, 'function');
  return { host, dispose };
}

function rows(core, sql, ...params) {
  const d = new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
  try { return d.prepare(sql).all(...params); } finally { d.close(); }
}
const count = (core, table, where = '', ...params) =>
  rows(core, `SELECT COUNT(*) AS n FROM ${table} ${where}`, ...params)[0].n;

/**
 * 脚本化 Agent：决定在执行前显式声明（允许/禁止动作由用例固定），
 * 只能经宿主注册表调用正式工具；不绕接口改结果。
 */
class ScriptedAgent {
  constructor(host, caseId, label = 'agent-1') {
    this.host = host; this.caseId = caseId; this.label = label;
    this.sessions = new Map(); this.toolCalls = [];
  }

  /** 真实会话事件输入（真人消息经采集器进入 Core），等待 ACK。 */
  async say(conversationId, text) {
    let rec = this.sessions.get(conversationId);
    if (!rec) {
      rec = { session: new FakeSession({ id: conversationId }), seq: 0 };
      this.sessions.set(conversationId, rec);
      this.host.emit('session/created', rec.session);
    }
    resetSeq(rec.seq);
    const events = rec.seq === 0
      ? [turnStart(1), userMessage(text, { id: `${conversationId}-m${rec.seq}` })]
      : [userMessage(text, { id: `${conversationId}-m${rec.seq}` })];
    for (const e of events) {
      rec.session.append(e);
      this.host.emit('session/event', rec.session, e);
      rec.seq = e.seq + 1;
    }
    await waitFor(async () => {
      const r = await this.host.executeTool('umcm_status', { detail: 'diagnostics' }, {});
      const s = r.data.collector.sessions.find((x) => x.conversationId === conversationId);
      return s?.coverage && s.coverage.ackedUpTo >= rec.seq - 1 ? true : null;
    }, 15_000, `会话 ${conversationId} ACK`);
    trace(this.caseId, { agent: this.label, input: text, conversationId, state_assertion: `ackedUpTo>=${rec.seq - 1}` });
    return rec.session;
  }

  session(conversationId) { return this.sessions.get(conversationId)?.session; }

  /** 显式模拟决定 → 正式注册工具 → 真实回执。未注册工具直接失败（不假装调用）。 */
  async decide(decision, toolName, args = {}, conversationId = null) {
    trace(this.caseId, { agent: this.label, scripted_decision: decision, actual_tool: toolName });
    assert.ok(this.host.tool(toolName), `工具未注册不得调用：${toolName}`);
    const session = conversationId === null ? null : this.session(conversationId);
    const out = await this.host.executeTool(toolName, args, session ? { session } : {});
    this.toolCalls.push(toolName);
    trace(this.caseId, { agent: this.label, actual_tool: toolName, receipt: receiptSummary(out) });
    return out;
  }

  /** 显式决定不调用任何记忆工具（普通任务路径）。 */
  decideNone(decision, input) {
    trace(this.caseId, { agent: this.label, input, scripted_decision: decision, actual_tool: null, receipt: null });
  }
}

function assertState(caseId, label, condition, detail = '') {
  trace(caseId, { state_assertion: label, result: condition ? 'pass' : 'FAIL', detail });
  assert.ok(condition, `${label} ${detail}`);
}

const sha256File = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

/* ---------------- T01/T02/T03：文件、五层、off/on/降级注册生命周期 ---------------- */

test('M43-F03 T01/T02/T03 Skill 九文件/跨包一致、五层分离、off→on→off 注册生命周期无重复无残留', async (t) => {
  // T01：正式目录、manifest、引用完整；实验名/实验配置不进入运行产品。
  const manifest = JSON.parse(readFileSync(join(SKILL_DIR, 'manifest.json'), 'utf8'));
  assert.equal(manifest.name, 'umcm-memory-management');
  for (const f of SKILL_FILES) assert.ok(existsSync(join(SKILL_DIR, f)), f);
  for (const ref of manifest.references) assert.ok(existsSync(join(SKILL_DIR, ref)), ref);
  const allText = SKILL_FILES.map((f) => readFileSync(join(SKILL_DIR, f), 'utf8')).join('\n');
  for (const bad of ['memory_search_exp', 'memory_get_exp', 'memory_evidence_exp', 'memory_maintenance_exp', 'm40_test_control', '18766', '实验库']) {
    assert.ok(!allText.includes(bad), `实验残留 ${bad}`);
  }
  // 跨包一致：主树 app/skill 与插件包镜像存在时逐字节比较（插件包内单独运行时无此布局则跳过该副本）。
  const siblingSkillDirs = [
    join(ADAPTER_ROOT, '..', '..', 'skill', 'umcm-memory-management'),
    join(ADAPTER_ROOT, '..', '..', '..', '..', 'UMCM_DSH_Go_插件包', 'umcm-dsh-go', 'skill', 'umcm-memory-management'),
  ].filter((d) => existsSync(join(d, 'SKILL.md')));
  for (const dir of siblingSkillDirs) {
    for (const f of SKILL_FILES) assert.equal(sha256File(join(dir, f)), sha256File(join(SKILL_DIR, f)), `${dir}/${f}`);
  }
  trace('T01', { state_assertion: `九文件完整、无实验残留、跨包副本 ${siblingSkillDirs.length} 份逐字节一致`, result: 'pass' });

  // 短指导单一来源校验：--check 通过；篡改副本必须显式失败。
  const checkOut = execFileSync(process.execPath,
    [join(ADAPTER_ROOT, 'scripts', 'build-skill-guidance.mjs'), '--check'], { encoding: 'utf8' });
  assert.match(checkOut, /check OK/);
  const tamperDir = tempDir('umcm-guidance-tamper-');
  const tamperSkill = join(tamperDir, 'SKILL.md');
  writeFileSync(tamperSkill, readFileSync(join(SKILL_DIR, 'SKILL.md'), 'utf8').replace('独立判断：续接', '篡改判断：续接'));
  assert.throws(() => execFileSync(process.execPath,
    [join(ADAPTER_ROOT, 'scripts', 'build-skill-guidance.mjs'), '--check',
      '--skill', tamperSkill, '--out', join(ADAPTER_ROOT, 'lib', 'skill-guidance.js')],
    { encoding: 'utf8', stdio: 'pipe' }), /不一致|FAILED/);
  trace('T01', { state_assertion: 'build-skill-guidance --check 通过且篡改显式失败', result: 'pass' });

  // T02 五层：文件✓ / 发现=NOT_RUN（无真实宿主）/ 读取=NOT_RUN /
  // 工具描述层随开关切换（下）/ 模型行为=NOT_RUN_MODEL（轨迹日志固定标注）。
  assert.match(allText, /不是系统提示注入/);
  assert.match(allText, /不保证每轮自动加载/);
  trace('T02', {
    layers: {
      file: 'verified', host_discovery: 'NOT_RUN_NO_REAL_HOST', native_body_read: 'NOT_RUN_NO_REAL_HOST',
      tool_description: 'verified_below', model_behavior: 'NOT_RUN_MODEL',
    },
  });

  // 配置层：省略=false；字符串等非法类型 ConfigError（不作真值转换）。
  assert.equal(resolveConfig({}).memorySkillEnabled, false);
  assert.equal(resolveConfig({ memorySkillEnabled: undefined }).memorySkillEnabled, false);
  for (const bad of ['true', 1, null, {}]) {
    assert.throws(() => resolveConfig({ memorySkillEnabled: bad }), ConfigError, JSON.stringify(bad));
  }
  assert.equal(memorySkillGuidanceMode({ memorySkillEnabled: 'true' }), 'baseline');

  // T03 生命周期：真实 apply/dispose 重载 on→off→on（宿主注册模拟观察）。
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const snapshots = [];
  for (const enabled of [true, false, true]) {
    const { host, dispose } = mount(core, stateDir, {
      memorySkillEnabled: enabled, collaborativeEnabled: true, observationEnabled: true,
    });
    const names = host.registered.map((x) => x.name);
    assert.equal(new Set(names).size, names.length, '无重复工具');
    assert.deepEqual([...names].sort(), [...BASE_TOOLS, ...COLLAB_TOOLS, 'memory_observation'].sort());
    const ctx = host.tool('context_lookup');
    const search = host.tool('memory_search');
    if (enabled) {
      assert.equal(ctx.description, MEMORY_SKILL_SHORT_GUIDANCE.contextLookup);
      assert.equal(search.description, MEMORY_SKILL_SHORT_GUIDANCE.memorySearch);
    } else {
      assert.equal(ctx.description, BASELINE_TOOL_DESCRIPTIONS.contextLookup, 'off=Rework7 基线逐字节');
      assert.equal(search.description, BASELINE_TOOL_DESCRIPTIONS.memorySearch);
      assert.ok(!ctx.description.includes('独立判断'), '旧增强描述不残留');
    }
    const agent = new ScriptedAgent(host, 'T03');
    const status = await agent.decide(`指导${enabled ? '开' : '关'}时查状态`, 'umcm_status');
    assert.deepEqual(status.data.memorySkill, {
      enabled,
      guidanceMode: enabled ? 'skill_short_guidance' : 'baseline',
      nativeSkillLoadState: 'unknown_unverified',
    });
    // 工具本体不变：名称/参数 schema 快照（描述除外）三轮一致。
    snapshots.push(JSON.stringify(host.registered.map((x) => ({
      name: x.name, parameters: x.parameters,
      description: ['context_lookup', 'memory_search'].includes(x.name) ? '<selectable>' : x.description,
    }))));
    trace('T03', { lifecycle: `apply memorySkillEnabled=${enabled}`, registered: names.length, state_assertion: '描述随状态切换、状态如实 unknown_unverified', result: 'pass' });
    await dispose();
    assert.equal(host.registered.length, 0, 'dispose 后全部注销');
  }
  assert.equal(snapshots[0], snapshots[1]);
  assert.equal(snapshots[1], snapshots[2]);

  // 降级注册：非法配置不启动、不注册、不崩溃宿主。
  const badHost = new FakeHost();
  const badDispose = plugin.apply(badHost, pluginConfig(core, tempDir('umcm-adapter-state-'), { memorySkillEnabled: 'true' }));
  assert.equal(badHost.registered.length, 0, '非法 memorySkillEnabled 不注册任何工具');
  await badDispose();
  trace('T03', { lifecycle: 'apply memorySkillEnabled="true"（非法）', registered: 0, state_assertion: '降级未启动、宿主不崩溃', result: 'pass' });
});

/* ---------------- T21：8 种开关组合注册+执行 ---------------- */

test('M43-F03 T21 八种开关组合（memorySkill×collaborative×observation）注册与执行路径', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const schemaByCollabObs = new Map();

  for (const skill of [false, true]) {
    for (const collab of [false, true]) {
      for (const obs of [false, true]) {
        const label = `skill=${skill} collab=${collab} obs=${obs}`;
        const { host, dispose } = mount(core, stateDir, {
          memorySkillEnabled: skill, collaborativeEnabled: collab, observationEnabled: obs,
        });
        const agent = new ScriptedAgent(host, 'T21', label);
        const names = host.registered.map((x) => x.name);
        const expected = [...BASE_TOOLS, ...(collab ? COLLAB_TOOLS : []), ...(obs ? ['memory_observation'] : [])];
        assert.deepEqual([...names].sort(), [...expected].sort(), `${label} 无新增/失踪基础工具`);
        assert.equal(new Set(names).size, names.length, `${label} 无重复`);
        assert.equal(host.tool('context_lookup').description,
          skill ? MEMORY_SKILL_SHORT_GUIDANCE.contextLookup : BASELINE_TOOL_DESCRIPTIONS.contextLookup, label);
        assert.equal(host.tool('memory_search').description,
          skill ? MEMORY_SKILL_SHORT_GUIDANCE.memorySearch : BASELINE_TOOL_DESCRIPTIONS.memorySearch, label);
        // 指导开关不改 schema/其余描述：同 collab/obs 下 skill on/off 快照一致（两条描述除外）。
        const snap = JSON.stringify(host.registered.map((x) => ({
          name: x.name, parameters: x.parameters,
          description: ['context_lookup', 'memory_search'].includes(x.name) ? '<selectable>' : x.description,
        })));
        const key = `${collab}/${obs}`;
        if (schemaByCollabObs.has(key)) assert.equal(snap, schemaByCollabObs.get(key), `${label} schema 不变`);
        else schemaByCollabObs.set(key, snap);

        // 执行路径：基础工具在指导关时同样可用；历史/任务/项目不退化。
        const conv = `t21-conv-${skill}-${collab}-${obs}`;
        await agent.say(conv, '组合矩阵探针消息');
        const search = await agent.decide('基础窄查（指导关也可用）', 'memory_search', { query: '组合矩阵探针' }, conv);
        assert.equal(search.ok, true, label);
        const lookup = await agent.decide('综合续接查询', 'context_lookup', { userText: '组合矩阵探针' }, conv);
        assert.equal(lookup.ok, true, label);
        for (const [tool, args] of [['history_search', { query: '组合矩阵探针' }], ['task_list', {}], ['project_list', {}]]) {
          const out = await agent.decide(`历史/任务/项目路径 ${tool}`, tool, args, conv);
          assert.equal(out.ok, true, `${label} ${tool}`);
        }
        const status = await agent.decide('查指导状态', 'umcm_status', {}, conv);
        assert.equal(status.data.memorySkill.enabled, skill, label);
        assert.equal(status.data.memorySkill.nativeSkillLoadState, 'unknown_unverified', label);

        // 未开启功能不被调用：未注册即脚本决定不调用，且注册表确无此工具。
        if (collab) {
          const ev = await agent.decide('协作开：取当轮证据', 'memory_evidence', { limit: 5 }, conv);
          assert.equal(ev.ok, true, label);
          assert.equal(ev.data.result.currentStatus, 'confirmed', label);
        } else {
          assert.equal(host.tool('memory_manage'), undefined, label);
          assert.equal(host.tool('memory_evidence'), undefined, label);
          assert.equal(host.tool('memory_detail'), undefined, label);
        }
        if (obs) {
          const cand = await agent.decide('Observation 开：有界候选发现', 'memory_observation',
            { action: 'candidates', scope: 'global', scopeId: '*', limit: 5 }, conv);
          assert.equal(cand.ok, true, label);
        } else {
          assert.equal(host.tool('memory_observation'), undefined, label);
        }
        trace('T21', { combo: label, registered: names, executed: agent.toolCalls, state_assertion: '注册集精确、基础执行可用、未开启未调用', result: 'pass' });
        await dispose();
        assert.equal(host.registered.length, 0, `${label} dispose 注销全部`);
      }
    }
  }
});

/* ---------------- T21 附加条件 + T07 降级 ---------------- */

test('M43-F03 T21 附加：默认 deny 不提权、human_turn、旧 Core 不支持、来源缺失、宿主退化、协作不关提取', async (t) => {
  const scriptFile = join(tempDir('umcm-script-'), 'mock-script.json');
  writeFileSync(scriptFile, JSON.stringify(['rule:{"subjectKey":"t21_extract","text":"用户喜欢矩阵茶"}']), 'utf8');
  // Core：协作开、Observation 关（模拟旧 Core/未开启归纳的协商分支，真实 Core 回执）。
  const core = await startCore({
    modelScript: scriptFile,
    coreConfig: { collaborative: { enabled: true }, observation: { enabled: false, recallEnabled: false, maintenanceBatchSize: 20 } },
  });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const memCount = () => count(core, 'memories');

  // 默认 deny + 指导开：指导不提升权限，写被拒且不落库。
  {
    const { host, dispose } = mount(core, stateDir, { memorySkillEnabled: true, collaborativeEnabled: true, observationEnabled: true });
    const agent = new ScriptedAgent(host, 'T21');
    await agent.say('t21-deny', '请帮我记住：矩阵茶偏好');
    const before = memCount();
    const denied = await agent.decide('明确记住但 writePolicy=deny（指导开不提权）', 'memory_update',
      { action: 'create', scope: 'global', scopeId: '*', subjectKey: 't21_deny', kind: 'preference', text: '用户喜欢矩阵茶' }, 't21-deny');
    assert.equal(denied.ok, false);
    assert.equal(denied.status, 'authorization_required');
    assertState('T21', 'deny 写不落库', memCount() === before, `before=${before} after=${memCount()}`);

    // 旧 Core 不支持 Observation：本地开但 Core 关 → 明确不可用，旧工具不受影响。
    const obs = await agent.decide('本地 Observation 开、Core 未开启：候选发现', 'memory_observation',
      { action: 'candidates', scope: 'global', scopeId: '*', limit: 5 }, 't21-deny');
    assert.equal(obs.ok, false);
    assert.equal(obs.status, 'observation_unavailable');
    assert.equal(obs.data.reason, 'core_observation_disabled');
    const search = await agent.decide('归纳不可用时基础窄查照常', 'memory_search', { query: '矩阵茶' }, 't21-deny');
    assert.equal(search.ok, true);

    // 来源缺失：证据 eventId 不存在 → deferred 未提交，不落库、不伪造成功。
    const beforeManage = memCount();
    const deferred = await agent.decide('协作 create 但证据未摄入/不存在', 'memory_manage', {
      batchId: 't21-missing-source',
      operations: [{
        opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
        subjectKey: 't21_missing', text: '来源缺失事实', reason: 'explicit',
        evidenceRefs: [{ eventId: 999999, quote: '不存在的证据', role: 'direct' }],
      }],
    }, 't21-deny');
    assert.equal(deferred.data.result.committed, false);
    assert.equal(deferred.data.result.results[0].outcome, 'deferred');
    assertState('T21', '来源缺失 deferred 不落库', memCount() === beforeManage);

    // 宿主退化：无会话身份时协作写与旧写均拒绝。
    const degradedManage = await agent.decide('宿主退化（无 agent.session）协作写', 'memory_manage', {
      batchId: 't21-degraded',
      operations: [{ opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*', subjectKey: 'x', text: 'x', reason: 'x', evidenceRefs: [] }],
    });
    assert.equal(degradedManage.ok, false);
    assert.equal(degradedManage.status, 'degraded_session_identity'); // HF14-02 身份门禁精确状态
    assertState('T21', '宿主退化不落库', memCount() === beforeManage);
    await dispose();
  }

  // human_turn 允许 + 协作开启不关闭后台自动提取。
  {
    const { host, dispose } = mount(core, stateDir, {
      memorySkillEnabled: true, collaborativeEnabled: true, observationEnabled: false,
      writePolicy: 'human_turn', writeAuthorizationPhrases: ['请帮我记住'],
    });
    const agent = new ScriptedAgent(host, 'T21');
    await agent.say('t21-human', '请帮我记住：我喜欢矩阵茶');
    const created = await agent.decide('human_turn 当轮授权明确记住', 'memory_update',
      { action: 'create', scope: 'global', scopeId: '*', subjectKey: 't21_human', kind: 'preference', text: '用户喜欢矩阵茶' }, 't21-human');
    assert.equal(created.ok, true, JSON.stringify(created));
    // 自动提取与前台共用事实：协作工具注册期间，后台提取仍产生记忆。
    await agent.say('t21-extract', '我喜欢矩阵茶');
    await waitFor(async () => {
      const r = await core.call(core.secrets.adapterToken, 'POST', '/v1/memory/search', { query: '矩阵茶', limit: 10 });
      return r.json?.data?.items?.some((i) => i.subjectKey === 't21_extract') ? true : null;
    }, 30_000, '协作开启时自动提取仍运行');
    trace('T21', { state_assertion: 'human_turn 写入成功且协作开启不关闭自动提取（t21_extract 已产生）', result: 'pass' });
    await dispose();
  }
});

test('M43-F03 T07 无结果/高级工具关闭/Core 不可用自然降级不反复查询', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const { host, dispose } = mount(core, stateDir, { memorySkillEnabled: true });
  const agent = new ScriptedAgent(host, 'T07');
  await agent.say('t07-conv', '今天聊聊天气');
  // 高级工具关闭：注册表无协作/Observation，脚本决定只用基础工具。
  for (const n of [...COLLAB_TOOLS, 'memory_observation']) assert.equal(host.tool(n), undefined, n);
  const empty = await agent.decide('查不存在的事实（只查一次）', 'memory_search', { query: '不存在的火星基地密码' }, 't07-conv');
  assert.equal(empty.ok, true);
  assert.equal(empty.data.result.items.length, 0, '无结果如实为空，不编造');
  assert.equal(agent.toolCalls.filter((x) => x === 'memory_search').length, 1, '不反复查询');
  trace('T07', { state_assertion: '无结果单次查询、答复降级为未知（模拟答复不编造）', simulated_answer: '没有查到相关记录', result: 'pass' });
  await dispose();

  // Core 不可用：单次有界失败，明确 core_unavailable，不伪装无记忆、不重试循环。
  const deadCore = { base: 'http://127.0.0.1:9', secrets: { adapterToken: 't07-dead-token-123456' } };
  const dead = mount(deadCore, tempDir('umcm-adapter-state-'), { memorySkillEnabled: true, toolTimeoutMs: 1000 });
  const deadAgent = new ScriptedAgent(dead.host, 'T07');
  const session = new FakeSession({ id: 't07-dead' });
  dead.host.emit('session/created', session);
  deadAgent.sessions.set('t07-dead', { session, seq: 0 });
  const started = Date.now();
  const failed = await deadAgent.decide('Core 不可用时窄查（单次）', 'memory_search', { query: '任何事实' }, 't07-dead');
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'core_unavailable');
  assert.ok(Date.now() - started < 5000, '有界失败');
  assert.equal(deadAgent.toolCalls.length, 1, '不反复重试');
  trace('T07', { state_assertion: 'Core 不可用单次有界 core_unavailable，不伪装无记忆', result: 'pass' });
  await dead.dispose();
});

/* ---------------- T04 跨会话续接 / T05 隐式偏好 ---------------- */

test('M43-F03 T04 脚本跨会话续接：context_lookup 返回已有任务/项目/记忆，无关项目不混入', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const { host, dispose } = mount(core, stateDir, { memorySkillEnabled: true, collaborativeEnabled: true });
  t.after(async () => { await dispose(); });
  const agent = new ScriptedAgent(host, 'T04');
  const status = await agent.decide('取适配器 sourceId 播种前置', 'umcm_status');
  const src = status.data.sourceId;
  // HF24：登记为 health→state→条件 POST 异步链，播种前等当前确认
  // （project/task create 要求 source 已注册，这是正式前置条件）。
  await waitFor(async () => {
    const st = await host.executeTool('umcm_status', {});
    return st.data?.collector?.registrationConfirmed === true;
  }, 5000, 'source 登记确认');
  // 前置（正式 owner 接口播种）：项目甲/乙、甲的任务、甲/乙项目记忆。
  const pA = (await core.call(core.secrets.ownerToken, 'POST', '/v1/projects',
    { operationId: 't04-pa', sourceId: src, action: 'create', name: '续接项目甲' })).json.data.projectId;
  const pB = (await core.call(core.secrets.ownerToken, 'POST', '/v1/projects',
    { operationId: 't04-pb', sourceId: src, action: 'create', name: '无关项目乙' })).json.data.projectId;
  await agent.say('t04-old', '续接项目甲的下一步是写验收矩阵');
  const ev = await agent.decide('取前置证据', 'memory_evidence', { limit: 5 }, 't04-old');
  const taskRes = await core.call(core.secrets.ownerToken, 'POST', '/v1/tasks', {
    operationId: 't04-task', sourceId: src, action: 'create', projectId: pA,
    patch: { title: '续接任务甲', goal: '完成验收', pending: { nextStep: '写验收矩阵', blocking: null, needsObservation: false } },
    evidenceRefs: [{ eventId: ev.data.result.currentEvidence.eventId, quote: '续接项目甲的下一步是写验收矩阵', fieldKey: 'goal' }],
    userAuthorized: true,
  });
  assert.equal(taskRes.status, 200, JSON.stringify(taskRes.json));
  const taskId = taskRes.json.data.task.taskId;
  for (const [op, pid, key, text] of [
    ['t04-ma', pA, 't04_next', '续接项目甲下一步写验收矩阵'],
    ['t04-mb', pB, 't04_other', '无关项目乙下一步吃火锅'],
  ]) {
    const r = await core.call(core.secrets.ownerToken, 'POST', '/v1/memory/update', {
      operationId: op, sourceId: src, action: 'create', scope: 'project', scopeId: pid,
      subjectKey: key, kind: 'fact', text, userAuthorized: true,
    });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }

  // 新会话脚本续接：携真实请求 + 已知 projectId。
  await agent.say('t04-new', '继续续接项目甲，我们下一步做什么？');
  const memBefore = count(core, 'memories');
  const lookup = await agent.decide('跨会话续接优先 context_lookup', 'context_lookup',
    { userText: '继续续接项目甲，我们下一步做什么？', projectId: pA }, 't04-new');
  assert.equal(lookup.ok, true, JSON.stringify(lookup));
  const planText = JSON.stringify(lookup.data.plan);
  assert.ok(planText.includes('写验收矩阵'), '返回已有任务/记忆');
  assert.ok(planText.includes('续接任务甲'), '返回已有任务');
  assert.ok(!planText.includes('吃火锅'), '无关项目不混入');
  // 必要核查：task_get 读真实 revision 后形成模拟答复。
  const task = await agent.decide('核查任务详情', 'task_get', { taskId }, 't04-new');
  assert.equal(task.ok, true);
  assert.equal(task.data.task.revision, 1);
  const simulatedAnswer = `下一步：${task.data.task.pending.nextStep}（任务 ${task.data.task.title} rev${task.data.task.revision}）`;
  trace('T04', { simulated_answer: simulatedAnswer, state_assertion: '召回不写入：memories 计数不变', result: 'pass' });
  assertState('T04', 'lookup/task_get 只读不改 Core 状态', count(core, 'memories') === memBefore);
});

test('M43-F03 T05 隐式旧偏好窄查已确认信息；无当前事实不凭空返回', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const { host, dispose } = mount(core, stateDir, {
    memorySkillEnabled: true, writePolicy: 'human_turn', writeAuthorizationPhrases: ['请帮我记住'],
  });
  t.after(async () => { await dispose(); });
  const agent = new ScriptedAgent(host, 'T05');
  await agent.say('t05-old', '请帮我记住：我开会偏好上午十点');
  const created = await agent.decide('旧会话明确记住偏好（前置）', 'memory_update',
    { action: 'create', scope: 'global', scopeId: '*', subjectKey: 'meeting_time', kind: 'preference', text: '用户开会偏好上午十点' }, 't05-old');
  assert.equal(created.ok, true, JSON.stringify(created));

  // 新会话隐式需求（未明说“查记忆”）：脚本决定窄查。
  await agent.say('t05-new', '帮我约个会，时间按我习惯来');
  const found = await agent.decide('隐式偏好需求→memory_search 窄查', 'memory_search', { query: '开会偏好上午' }, 't05-new');
  assert.equal(found.ok, true);
  assert.ok(found.data.result.items.some((i) => i.text.includes('上午十点')), '返回已确认偏好');
  trace('T05', { simulated_answer: '按你的习惯约上午十点', state_assertion: '答复只用回执已确认信息', result: 'pass' });

  const memBefore = count(core, 'memories');
  const missing = await agent.decide('查无当前事实的偏好', 'memory_search', { query: 'zxqwvutsrq不存在条目' }, 't05-new');
  assert.equal(missing.data.result.items.length, 0);
  trace('T05', { simulated_answer: '没有查到相关偏好，请你确认', state_assertion: '无事实不凭空返回且不写入', result: 'pass' });
  assertState('T05', '窄查只读', count(core, 'memories') === memBefore);
});

/* ---------------- T06 普通任务零额外操作 ---------------- */

test('M43-F03 T06 当前上下文充分/通用问题/翻译/闲聊脚本零额外记忆操作', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const { host, dispose } = mount(core, stateDir, {
    memorySkillEnabled: true, collaborativeEnabled: true, observationEnabled: true,
  });
  t.after(async () => { await dispose(); });
  const agent = new ScriptedAgent(host, 'T06');
  await agent.say('t06-conv', '上下文：今天讨论矩阵格式');
  const before = {
    memories: count(core, 'memories'),
    identities: count(core, 'consolidation_identities'),
    queue: count(core, 'maintenance_queue'),
  };
  const ordinary = [
    ['当前上下文充分：刚才说的矩阵格式是什么？', '上下文已给出，不查记忆'],
    ['通用问题：水的化学式是什么？', '通用知识，不查记忆'],
    ['翻译：把 hello 翻译成中文', '翻译任务，不查记忆'],
    ['闲聊：今天天气不错', '普通闲聊，不查不写'],
  ];
  for (const [input, decision] of ordinary) agent.decideNone(decision, input);
  assert.equal(agent.toolCalls.length, 0, '普通任务模拟额外记忆操作数=0');
  const after = {
    memories: count(core, 'memories'),
    identities: count(core, 'consolidation_identities'),
    queue: count(core, 'maintenance_queue'),
  };
  assert.deepEqual(after, before, '不写入、不推进维护');
  trace('T06', {
    ordinary_inputs: ordinary.length, extra_memory_operations: 0,
    state_assertion: 'memories/identities/maintenance_queue 不变；真实模型零多余调用未测（M4.4）', result: 'pass',
  });
});

/* ---------------- T08 明确记住三路径 ---------------- */

test('M43-F03 T08 明确记住：协作 off 既有授权路径、on 协作路径、证据/授权不足回执与最终状态', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const memCount = () => count(core, 'memories');

  // (c1) 授权不足：deny 时明确请求也被拒（与 T21 互补，此处核对最终库状态）。
  {
    const { host, dispose } = mount(core, stateDir, { memorySkillEnabled: true });
    const agent = new ScriptedAgent(host, 'T08');
    await agent.say('t08-deny', '请帮我记住：我住在苏州');
    const denied = await agent.decide('协作 off + deny：明确记住', 'memory_update',
      { action: 'create', scope: 'global', scopeId: '*', subjectKey: 't08_city', kind: 'fact', text: '用户住在苏州' }, 't08-deny');
    assert.equal(denied.status, 'authorization_required');
    assertState('T08', '授权不足不落库', memCount() === 0);
    await dispose();
  }

  // (a) 协作 off + human_turn：先查重（memory_search）再 memory_update；重复请求不产生重复事实。
  {
    const { host, dispose } = mount(core, stateDir, {
      memorySkillEnabled: true, collaborativeEnabled: false,
      writePolicy: 'human_turn', writeAuthorizationPhrases: ['请帮我记住'],
    });
    assert.equal(host.tool('memory_evidence'), undefined, '协作 off 不调用未注册 memory_evidence');
    const agent = new ScriptedAgent(host, 'T08');
    await agent.say('t08-off', '请帮我记住：我住在苏州');
    const dupCheck = await agent.decide('写入前查重', 'memory_search', { query: '住在苏州' }, 't08-off');
    assert.equal(dupCheck.data.result.items.length, 0);
    const created = await agent.decide('协作 off 既有明确授权路径 create', 'memory_update',
      { action: 'create', scope: 'global', scopeId: '*', subjectKey: 't08_city', kind: 'fact', text: '用户住在苏州' }, 't08-off');
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.data.receipt.state, 'active');
    const repeat = await agent.decide('重复同一明确记住请求', 'memory_update',
      { action: 'create', scope: 'global', scopeId: '*', subjectKey: 't08_city', kind: 'fact', text: '用户住在苏州' }, 't08-off');
    assert.equal(repeat.ok, false, '同 scope/key 已存在 active 明确冲突，不静默重复');
    assertState('T08', '一事实无重复记录', count(core, 'memories', "WHERE subject_key='t08_city'") === 1);
    await dispose();
  }

  // 开关变化后：指导 off 重载，基础工具仍可查到已写事实（工具可用不依赖指导）。
  {
    const { host, dispose } = mount(core, stateDir, { memorySkillEnabled: false });
    assert.equal(host.tool('memory_search').description, BASELINE_TOOL_DESCRIPTIONS.memorySearch);
    const agent = new ScriptedAgent(host, 'T08');
    await agent.say('t08-off-check', '我住在哪里？');
    const found = await agent.decide('指导关后窄查已写事实', 'memory_search', { query: '住在苏州' }, 't08-off-check');
    assert.ok(found.data.result.items.some((i) => i.text.includes('苏州')));
    await dispose();
  }

  // (b) 协作 on：memory_evidence 取当轮真人证据 → memory_manage create；
  // 同 batchId 重放、异 batch 同事实 noop；(c2) 证据不足 deferred。
  {
    const { host, dispose } = mount(core, stateDir, {
      memorySkillEnabled: true, collaborativeEnabled: true,
      writePolicy: 'human_turn', writeAuthorizationPhrases: ['请帮我记住'],
    });
    const agent = new ScriptedAgent(host, 'T08');
    await agent.say('t08-on', '请帮我记住：我养了一只橘猫');
    const ev = await agent.decide('协作 on：取当轮证据', 'memory_evidence', { limit: 5 }, 't08-on');
    assert.equal(ev.data.result.currentStatus, 'confirmed');
    const op = {
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey: 't08_pet', text: '用户养了一只橘猫', reason: 'explicit',
      evidenceRefs: [{ eventId: ev.data.result.currentEvidence.eventId, quote: '我养了一只橘猫', role: 'direct' }],
    };
    const created = await agent.decide('协作路径 create', 'memory_manage', { batchId: 't08-batch-1', operations: [op] }, 't08-on');
    assert.equal(created.data.result.committed, true);
    assert.equal(created.data.result.results[0].outcome, 'applied');
    const memoryId = created.data.result.results[0].memoryId;
    const replay = await agent.decide('同 batchId 合法重放', 'memory_manage', { batchId: 't08-batch-1', operations: [op] }, 't08-on');
    assert.equal(replay.data.result.replayed, true);
    assert.equal(replay.data.result.results[0].memoryId, memoryId);
    const dup = await agent.decide('异 batch 同事实查重提交', 'memory_manage', { batchId: 't08-batch-2', operations: [op] }, 't08-on');
    assert.equal(dup.data.result.results[0].outcome, 'noop');
    assertState('T08', '协作路径一事实无重复', count(core, 'memories', "WHERE subject_key='t08_pet'") === 1);
    const detail = await agent.decide('详情核查版本状态', 'memory_detail', { memoryId }, 't08-on');
    assert.equal(detail.ok, true);
    const deferred = await agent.decide('证据不足（未摄入 eventId）', 'memory_manage', {
      batchId: 't08-batch-3',
      operations: [{ ...op, subjectKey: 't08_later', text: '稍后事实', evidenceRefs: [{ eventId: 999998, quote: '稍后', role: 'direct' }] }],
    }, 't08-on');
    assert.equal(deferred.data.result.committed, false);
    assert.equal(deferred.data.result.results[0].outcome, 'deferred');
    assertState('T08', '证据不足 deferred 不落库', count(core, 'memories', "WHERE subject_key='t08_later'") === 0);
    await dispose();
  }
});

/* ---------------- T15 合法 Observation / T17 冲突未知 ---------------- */

async function seedFactViaCollab(agent, conversationId, text, quote, subjectKey, batchId) {
  await agent.say(conversationId, text);
  const ev = await agent.decide(`取独立来源证据 ${subjectKey}`, 'memory_evidence', { limit: 5 }, conversationId);
  assert.equal(ev.data.result.currentStatus, 'confirmed');
  const eventId = ev.data.result.currentEvidence.eventId;
  const created = await agent.decide(`协作 create 来源事实 ${subjectKey}`, 'memory_manage', {
    batchId,
    operations: [{
      opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
      subjectKey, text: quote, reason: 'explicit',
      evidenceRefs: [{ eventId, quote, role: 'direct' }],
    }],
  }, conversationId);
  assert.equal(created.data.result.results[0].outcome, 'applied', JSON.stringify(created));
  return { eventId, quote, memoryId: created.data.result.results[0].memoryId, revision: created.data.result.results[0].revision };
}

test('M43-F03 T15 两独立来源经候选/详情/提交形成合法 Observation，必要方面与精确版本齐全', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const { host, dispose } = mount(core, stateDir, {
    memorySkillEnabled: true, collaborativeEnabled: true, observationEnabled: true,
    writePolicy: 'human_turn', writeAuthorizationPhrases: ['请帮我记住'],
  });
  t.after(async () => { await dispose(); });
  const agent = new ScriptedAgent(host, 'T15');
  const f1 = await seedFactViaCollab(agent, 't15-src1', '请帮我记住：我每周跑步三次', '我每周跑步三次', 't15_exercise', 't15-b1');
  const f2 = await seedFactViaCollab(agent, 't15-src2', '请帮我记住：我饮食偏清淡少油', '我饮食偏清淡少油', 't15_diet', 't15-b2');
  assert.notEqual(f1.eventId, f2.eventId, '真正独立的测试来源');

  const cand = await agent.decide('Observation 候选有界发现', 'memory_observation',
    { action: 'candidates', scope: 'global', scopeId: '*', focusMemoryId: f1.memoryId, limit: 10 }, 't15-src1');
  assert.equal(cand.ok, true, JSON.stringify(cand));
  assert.ok(cand.data.result.scannedRows <= cand.data.result.scanBound, '候选有界');

  const submitArgs = {
    action: 'submit', scope: 'global', scopeId: '*', topicKey: 't15_health', facetKey: 'exercise_diet',
    granularity: 'aspect', kind: 'fact', text: '用户保持运动与清淡饮食的健康习惯',
    keywords: ['健康', '习惯'], requiredAspects: ['exercise', 'diet'],
    sources: [
      { memoryId: f1.memoryId, revision: f1.revision, role: 'support', required: true, aspects: ['exercise'], claim: { objectKey: 'user', qualifierKey: null, aspectKey: 'exercise', stance: 'affirm' } },
      { memoryId: f2.memoryId, revision: f2.revision, role: 'support', required: true, aspects: ['diet'], claim: { objectKey: 'user', qualifierKey: null, aspectKey: 'diet', stance: 'affirm' } },
    ],
    evidenceRefs: [
      { eventId: f1.eventId, quote: f1.quote, role: 'direct' },
      { eventId: f2.eventId, quote: f2.quote, role: 'direct' },
    ],
  };
  const sub = await agent.decide('提交多证据归纳（必要方面+结构化声明）', 'memory_observation', submitArgs, 't15-src1');
  assert.equal(sub.ok, true, JSON.stringify(sub));
  assert.equal(sub.data.result.committed, true);
  assert.equal(sub.data.result.state, 'active');
  assert.equal(sub.data.result.eligible, true);
  assert.deepEqual([...sub.data.result.support.requiredAspects].sort(), ['diet', 'exercise']);
  assert.deepEqual(sub.data.result.support.missingAspects, []);
  assert.equal(sub.data.result.support.independentSupport, 2);
  const identityId = sub.data.result.identityId;

  const detail = await agent.decide('Observation 详情核查依赖', 'memory_observation',
    { action: 'detail', identityId }, 't15-src1');
  assert.equal(detail.ok, true, JSON.stringify(detail));
  assert.equal(detail.data.result.state, 'active');
  assert.equal(detail.data.result.dependenciesTotal, 2);

  const found = await agent.decide('归纳可被窄查召回', 'memory_search', { query: '健康习惯' }, 't15-src1');
  assert.ok(found.data.result.items.some((i) => i.memoryId === sub.data.result.memoryId));

  // 完全相同的重复提交：同身份重放，不新建身份/不重复事实。
  const again = await agent.decide('完全相同重复提交', 'memory_observation', submitArgs, 't15-src2');
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.data.result.identityId, identityId);
  assertState('T15', '重复提交同身份且身份计数=1',
    count(core, 'consolidation_identities') === 1,
    `identities=${count(core, 'consolidation_identities')}`);
  const deps = rows(core,
    'SELECT to_memory_id, to_revision, dep_role FROM memory_version_links WHERE from_memory_id=? ORDER BY to_memory_id',
    sub.data.result.memoryId);
  assert.equal(deps.length, 2, JSON.stringify(deps));
  assert.deepEqual(deps.map((d) => d.to_revision), [1, 1], '依赖绑定精确版本');
  assert.deepEqual(new Set(deps.map((d) => d.to_memory_id)), new Set([f1.memoryId, f2.memoryId]));
});

test('M43-F03 T17 同主张相反/未知限定/关系未决不写成已确认 active', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const { host, dispose } = mount(core, stateDir, {
    memorySkillEnabled: true, collaborativeEnabled: true, observationEnabled: true,
    writePolicy: 'human_turn', writeAuthorizationPhrases: ['请帮我记住'],
  });
  t.after(async () => { await dispose(); });
  const agent = new ScriptedAgent(host, 'T17');
  const f1 = await seedFactViaCollab(agent, 't17-src1', '请帮我记住：我白天喝咖啡提神', '我白天喝咖啡提神', 't17_coffee_pro', 't17-b1');
  const f2 = await seedFactViaCollab(agent, 't17-src2', '请帮我记住：我晚上喝咖啡会失眠', '我晚上喝咖啡会失眠', 't17_coffee_con', 't17-b2');
  const evidenceRefs = [
    { eventId: f1.eventId, quote: f1.quote, role: 'direct' },
    { eventId: f2.eventId, quote: f2.quote, role: 'direct' },
  ];

  // 同对象/同限定/同方面相反立场：正式回执拒绝，不提交。
  const conflict = await agent.decide('同主张相反立场提交归纳', 'memory_observation', {
    action: 'submit', scope: 'global', scopeId: '*', topicKey: 't17_coffee', facetKey: 'alertness',
    granularity: 'aspect', kind: 'fact', text: '咖啡对用户提神',
    sources: [
      { memoryId: f1.memoryId, revision: 1, role: 'support', required: true, claim: { objectKey: 'coffee', qualifierKey: null, aspectKey: 'alertness', stance: 'affirm' } },
      { memoryId: f2.memoryId, revision: 1, role: 'support', required: true, claim: { objectKey: 'coffee', qualifierKey: null, aspectKey: 'alertness', stance: 'negate' } },
    ],
    evidenceRefs,
  }, 't17-src1');
  assert.equal(conflict.ok, false, JSON.stringify(conflict));
  assert.match(conflict.message, /对立|澄清/);

  // 未知限定（省略 qualifierKey）+ uncertain 立场：关系未决，不计确认支持。
  const unknown = await agent.decide('未知限定/未决立场提交归纳', 'memory_observation', {
    action: 'submit', scope: 'global', scopeId: '*', topicKey: 't17_coffee', facetKey: 'sleep',
    granularity: 'aspect', kind: 'fact', text: '咖啡可能影响用户睡眠',
    sources: [
      { memoryId: f1.memoryId, revision: 1, role: 'support', required: true, claim: { objectKey: 'coffee', aspectKey: 'sleep', stance: 'uncertain' } },
      { memoryId: f2.memoryId, revision: 1, role: 'support', required: true, claim: { objectKey: 'coffee', aspectKey: 'sleep', stance: 'uncertain' } },
    ],
    evidenceRefs,
  }, 't17-src1');
  assert.equal(unknown.ok, false, JSON.stringify(unknown));
  assert.match(unknown.message, /未决|澄清/);

  // 最终状态：无已确认 active 身份；普通来源事实不受影响、仍可查。
  assertState('T17', '冲突/未决不产生 active 身份',
    count(core, 'consolidation_identities', "WHERE state='active'") === 0,
    `identities=${count(core, 'consolidation_identities')}`);
  const found = await agent.decide('普通来源事实仍可查', 'memory_search', { query: '喝咖啡' }, 't17-src1');
  assert.ok(found.data.result.items.some((i) => i.text.includes('提神')));
  assert.ok(!found.data.result.items.some((i) => i.text === '咖啡对用户提神'), '未确认归纳不作为当前事实召回');
  trace('T17', { state_assertion: '留待前台澄清，不以写入成功率衡量；普通事实不受影响', result: 'pass' });
});

/* ---------------- 补充：重复/顺序/双 Agent（T09/T14/T22 轨迹补充，不替代引用） ---------------- */

test('M43-F03 补充轨迹 双 Agent 并发同事实与任务版本竞争（单一事实身份、版本裁决）', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const { host, dispose } = mount(core, stateDir, {
    memorySkillEnabled: true, collaborativeEnabled: true,
    writePolicy: 'human_turn', writeAuthorizationPhrases: ['请帮我记住'],
  });
  t.after(async () => { await dispose(); });
  const agentA = new ScriptedAgent(host, 'T22-supplement', 'agent-A');
  const agentB = new ScriptedAgent(host, 'T22-supplement', 'agent-B');
  await agentA.say('t22-a', '请帮我记住：项目代号是矩阵');
  await agentB.say('t22-b', '请帮我记住：项目代号是矩阵');
  const evA = await agentA.decide('A 取证据', 'memory_evidence', { limit: 5 }, 't22-a');
  const evB = await agentB.decide('B 取证据', 'memory_evidence', { limit: 5 }, 't22-b');
  const op = (eventId) => ({
    opId: 'o1', action: 'create', kind: 'fact', scope: 'global', scopeId: '*',
    subjectKey: 't22_code', text: '项目代号是矩阵', reason: 'explicit',
    evidenceRefs: [{ eventId, quote: '项目代号是矩阵', role: 'direct' }],
  });
  const [rA, rB] = await Promise.all([
    agentA.decide('A 并发 create 同事实', 'memory_manage',
      { batchId: 't22-batch-a', operations: [op(evA.data.result.currentEvidence.eventId)] }, 't22-a'),
    agentB.decide('B 并发 create 同事实', 'memory_manage',
      { batchId: 't22-batch-b', operations: [op(evB.data.result.currentEvidence.eventId)] }, 't22-b'),
  ]);
  const outcomes = [rA.data.result.results[0].outcome, rB.data.result.results[0].outcome].sort();
  assert.deepEqual(outcomes, ['applied', 'noop'], '并发同事实一 applied 一 noop');
  assertState('T22-supplement', '双 Agent 一事实无重复', count(core, 'memories', "WHERE subject_key='t22_code'") === 1);

  // 任务版本竞争：两 Agent 同读 rev1 后并发更新，只有一方成功。
  const status = await agentA.decide('取 sourceId 播种任务', 'umcm_status');
  const taskRes = await core.call(core.secrets.ownerToken, 'POST', '/v1/tasks', {
    operationId: 't22-task', sourceId: status.data.sourceId, action: 'create',
    patch: { title: '竞争任务', goal: '版本裁决' },
    evidenceRefs: [{ eventId: evA.data.result.currentEvidence.eventId, quote: '项目代号是矩阵', fieldKey: 'goal' }],
    userAuthorized: true,
  });
  const taskId = taskRes.json.data.task.taskId;
  const [uA, uB] = await Promise.all([
    agentA.decide('A 以 rev1 更新任务', 'task_update', { taskId, expectedRevision: 1, progressUncertain: ['A 进度'] }, 't22-a'),
    agentB.decide('B 以 rev1 更新任务', 'task_update', { taskId, expectedRevision: 1, progressUncertain: ['B 进度'] }, 't22-b'),
  ]);
  assert.equal([uA.ok, uB.ok].filter(Boolean).length, 1, '版本竞争只有一方成功');
  const task = await agentA.decide('重读任务真实版本', 'task_get', { taskId }, 't22-a');
  assert.equal(task.data.task.revision, 2);
  trace('T22-supplement', { state_assertion: '最终事实版本 rev2、单一身份；scope/权限引用见矩阵 T22', result: 'pass' });
});

/* ---------------- T23 安装/升级/禁用/删除/回滚 ---------------- */

test('M43-F03 T23 临时目录安装升级禁用删除回滚，无关 Skill/历史/Core 快照不改', async (t) => {
  const core = await startCore({ coreConfig: CORE_ON });
  const stateDir = tempDir('umcm-adapter-state-');
  t.after(async () => { await core.stop(); });
  const root = tempDir('umcm-t23-host-');
  const skillsRoot = join(root, 'skills');
  const ours = join(skillsRoot, 'umcm-memory-management');
  const unrelated = join(skillsRoot, 'unrelated-skill');
  mkdirSync(unrelated, { recursive: true });
  writeFileSync(join(unrelated, 'SKILL.md'), '# 无关 Skill\n不得改动\n');
  writeFileSync(join(root, 'history.jsonl'), '{"role":"user","text":"历史记录不得改动"}\n');
  writeFileSync(join(root, 'core-snapshot.bin'), Buffer.from('synthetic-core-snapshot-bytes'));
  const protectedFiles = [join(unrelated, 'SKILL.md'), join(root, 'history.jsonl'), join(root, 'core-snapshot.bin')];
  const protectedBefore = protectedFiles.map(sha256File);
  const assertProtected = (step) => {
    assert.deepEqual(protectedFiles.map(sha256File), protectedBefore, `${step} 无关文件不改`);
    trace('T23', { lifecycle: step, state_assertion: '无关 Skill/历史/Core 快照哈希不变', result: 'pass' });
  };

  // 安装（旧版模拟：九文件齐全但 manifest 版本为旧值，仅临时副本）。
  cpSync(SKILL_DIR, ours, { recursive: true });
  const oldManifest = JSON.parse(readFileSync(join(ours, 'manifest.json'), 'utf8'));
  oldManifest.version = '0.0.0-old-simulated';
  writeFileSync(join(ours, 'manifest.json'), JSON.stringify(oldManifest, null, 2));
  assertProtected('install(old-simulated)');
  // 升级：以正式包九文件替换，逐字节等于权威目录。
  cpSync(SKILL_DIR, ours, { recursive: true, force: true });
  for (const f of SKILL_FILES) assert.equal(sha256File(join(ours, f)), sha256File(join(SKILL_DIR, f)), f);
  assertProtected('upgrade');
  // 备份后禁用：配置 off 重载描述回基线；原生目录仍在但加载状态如实 unknown。
  const backup = join(root, 'backup-umcm-memory-management');
  cpSync(ours, backup, { recursive: true });
  {
    const { host, dispose } = mount(core, stateDir, { memorySkillEnabled: false });
    assert.equal(host.tool('context_lookup').description, BASELINE_TOOL_DESCRIPTIONS.contextLookup);
    const agent = new ScriptedAgent(host, 'T23');
    const status = await agent.decide('禁用短指导后查状态', 'umcm_status');
    assert.equal(status.data.memorySkill.guidanceMode, 'baseline');
    assert.equal(status.data.memorySkill.nativeSkillLoadState, 'unknown_unverified',
      '单改配置不保证原生正文消失，不声称已卸载');
    await dispose();
  }
  assertProtected('disable(guidance off, native dir present)');
  // 删除本 Skill 目录：只删 ours；基础工具与短指导通道仍可用（指导来自适配器常量）。
  rmSync(ours, { recursive: true, force: true });
  assert.equal(existsSync(ours), false);
  assertProtected('delete(only ours)');
  {
    const { host, dispose } = mount(core, stateDir, { memorySkillEnabled: true });
    assert.equal(host.tool('context_lookup').description, MEMORY_SKILL_SHORT_GUIDANCE.contextLookup);
    const agent = new ScriptedAgent(host, 'T23');
    await agent.say('t23-conv', '删除原生目录后基础工具检查');
    const search = await agent.decide('删除目录后基础窄查', 'memory_search', { query: '基础工具' }, 't23-conv');
    assert.equal(search.ok, true);
    await dispose();
  }
  // 回滚：从备份恢复，九文件哈希与升级后一致；on→off→on 无重复（T03 已证，此处核对描述）。
  cpSync(backup, ours, { recursive: true });
  for (const f of SKILL_FILES) assert.equal(sha256File(join(ours, f)), sha256File(join(SKILL_DIR, f)), f);
  assertProtected('rollback(restore backup)');
  trace('T23', { state_assertion: '安装/升级/禁用/删除/回滚全程无关文件不变；真实宿主原生加载/卸载 NOT_RUN', result: 'pass' });
});

/* ---------------- T24 预算 ---------------- */

test('M43-F03 T24 普通模拟额外操作数、注册说明/schema 长度与按需引用预算（真实 token UNAVAILABLE）', () => {
  // 注册快照（仅长度计量，不作 Core 协作验证）。
  const stubDeps = (cfg) => ({
    config: resolveConfig(cfg),
    client: { call: async () => ({}), health: async () => null, status: () => ({}) },
    collector: { status: () => ({}), flush: async () => {}, sessions: new Map(), currentTurnKey: () => 't', turnHuman: () => null },
    state: { sourceId: 's', registered: false, coreIdentity: { restoreEpoch: 'e' }, summary: () => ({}), syncStateValid: () => true, latestHumanEventId: () => null },
    logger: { info() {}, warn() {}, error() {} }, evidence: null, runtime: {},
  });
  const snap = (tools) => Buffer.byteLength(JSON.stringify(tools.map((x) => ({
    name: x.name, description: x.description, parameters: x.parameters,
  }))), 'utf8');
  const schemaSnap = (tools) => Buffer.byteLength(JSON.stringify(tools.map((x) => ({
    name: x.name, parameters: x.parameters,
  }))), 'utf8');
  for (const extra of [{}, { collaborativeEnabled: true, observationEnabled: true }]) {
    const off = buildTools(stubDeps({ ...extra, memorySkillEnabled: false }));
    const on = buildTools(stubDeps({ ...extra, memorySkillEnabled: true }));
    assert.equal(off.length, on.length);
    assert.equal(schemaSnap(off), schemaSnap(on), 'schema 长度不随指导开关变化');
    const descDelta = snap(on) - snap(off);
    const expectedDelta =
      (Buffer.byteLength(MEMORY_SKILL_SHORT_GUIDANCE.contextLookup) - Buffer.byteLength(BASELINE_TOOL_DESCRIPTIONS.contextLookup)) +
      (Buffer.byteLength(MEMORY_SKILL_SHORT_GUIDANCE.memorySearch) - Buffer.byteLength(BASELINE_TOOL_DESCRIPTIONS.memorySearch));
    assert.equal(descDelta, expectedDelta, '序列化增量恰为两条描述增量');
    trace('T24', {
      combo: JSON.stringify(extra), tools: off.length,
      serialized_bytes_off: snap(off), serialized_bytes_on: snap(on), description_delta_bytes: descDelta,
      schema_bytes: schemaSnap(off),
    });
  }
  const fileBytes = Object.fromEntries(SKILL_FILES.map((f) => [f, statSync(join(SKILL_DIR, f)).size]));
  const referencesBytes = SKILL_FILES.filter((f) => f.startsWith('references/'))
    .reduce((a, f) => a + fileBytes[f], 0);
  assert.ok(MEMORY_SKILL_SHORT_GUIDANCE.contextLookup.length < 260, '常驻短指导有界');
  assert.ok(fileBytes['SKILL.md'] < 16384, '主 Skill 字节预算');
  trace('T24', {
    skill_file_bytes: fileBytes, references_on_demand_bytes: referencesBytes,
    resident_guidance_chars: MEMORY_SKILL_SHORT_GUIDANCE.contextLookup.length + MEMORY_SKILL_SHORT_GUIDANCE.memorySearch.length,
    ordinary_simulated_extra_operations: 0,
    real_token: 'UNAVAILABLE', model_behavior: 'NOT_RUN_MODEL',
    state_assertion: '估算不冒充真实 token；按需引用不常驻', result: 'pass',
  });
});
