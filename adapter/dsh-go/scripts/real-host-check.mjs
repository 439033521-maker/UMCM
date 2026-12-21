#!/usr/bin/env node
/**
 * 真实 DSH Go 宿主验收核对器（不属于插件运行时）。
 *
 * 用法（在装有 DSH Go 与 Core 的机器上，适配器已按 安装说明.md 启用并配置 evidenceDir）：
 *   node scripts/real-host-check.mjs \
 *     --evidence <evidenceDir> \
 *     --state <adapterStateDir> \
 *     --core-data <coreDataRoot> \
 *     [--out report.json]
 *
 * HF12-01/HF13-01 原生 registry 解析探针（与正式入口同一 resolver，
 * 不写死宿主路径）：
 *   node scripts/real-host-check.mjs --check-native-registry \
 *     [--native-anchor <宿主依赖树内包入口或 package.json 的本地绝对路径>] \
 *     [--native-entry-url <宿主侧 import.meta.resolve 结果的本地 file URL>] \
 *     [--native-expected-version <期望宿主包版本>]
 *   省略锚点/entryUrl 时按正式入口的无锚点标准裸解析探测；给出时先经
 *   config 同口径校验形态，再以 Node 原生 ESM 解析（import 条件优先、
 *   require 兼容回退）或受信 entryUrl 解析宿主同一原生模块并核对
 *   package 身份与 register/getAll/set 能力。探针只证明本机解析与能力，
 *   不证明真实 Agent 可见集合与宿主实例一致性（hostInstanceConsistency
 *   如实 unverified，仍须实机 exposure 证据，见 EXPOSURE 项）。
 *
 * 判定原则：
 *   - 只做「核对」：读取适配器在真实宿主上写出的证据文件、适配器状态文件与 Core 数据库。
 *   - 缺少证据一律记 NOT_RUN，绝不当作通过。
 *   - A06/T01–T03 按「工具实际返回的记忆/任务 ID + 来源会话 + Core 侧状态变化」判定，
 *     不使用 resultChars 之类的体积指标；仅凭 active 记忆数量不能通过。
 *   - T01–T04 需要对应的工具调用证据；没有证据即 NOT_RUN。
 *   - 存在 NOT_RUN 时总判定为 incomplete（退出码 2），不得据此宣布验收通过。
 *
 * 注意：本脚本无法证明宿主是 DSH Go；宿主身份以适配器证据中的 hostFacts / 版本登记为准，
 * 并在报告中原样列出，供人工判断。
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveNativeRegistry } from '../lib/exposure.js';
import { resolveConfig } from '../lib/config.js';

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}

const evidenceDir = arg('evidence');
const stateDir = arg('state');
const coreData = arg('core-data');
const outFile = arg('out');
const checkNativeRegistry = process.argv.includes('--check-native-registry');
const nativeAnchorArg = arg('native-anchor');
const nativeEntryUrlArg = arg('native-entry-url');
const nativeExpectedVersionArg = arg('native-expected-version');

const results = [];
function check(id, title, status, detail) {
  results.push({ id, title, status, detail });
}

function readEvidence() {
  if (evidenceDir === null) return null;
  const file = join(evidenceDir, 'umcm-adapter-evidence.jsonl');
  if (!existsSync(file)) return null;
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter((x) => x !== null);
}

function openDb() {
  if (coreData === null) return null;
  const file = join(coreData, 'state', 'umcm.sqlite');
  if (!existsSync(file)) return null;
  return new DatabaseSync(file, { readOnly: true });
}

const evidence = readEvidence();
const state = stateDir !== null && existsSync(join(stateDir, 'state.json'))
  ? JSON.parse(readFileSync(join(stateDir, 'state.json'), 'utf8'))
  : null;
const db = openDb();

if (evidence === null) {
  check('EVIDENCE', '适配器证据文件', 'not_run', '未找到 evidenceDir/umcm-adapter-evidence.jsonl；请先在真实宿主上启用适配器并产生会话。');
}
if (state === null) {
  check('STATE', '适配器状态文件', 'not_run', '未找到 stateDir/state.json。');
}
if (db === null) {
  check('CORE_DB', 'Core 数据库', 'not_run', '未找到 coreDataRoot/state/umcm.sqlite。');
}

const start = evidence?.find((e) => e.type === 'plugin_start') ?? null;
check(
  'HOST',
  '宿主身份与能力登记（人工判读）',
  start === null ? 'not_run' : 'info',
  start === null
    ? '无 plugin_start 证据。'
    : JSON.stringify({ host: start.host, profile: start.profile, versions: start.versions, capabilities: start.capabilities, node: start.node }),
);

if (evidence !== null && db !== null) {
  const accepted = evidence.filter((e) => e.type === 'accepted');
  const kinds = new Set(accepted.map((e) => e.kind));
  const nativeTypes = new Set(accepted.map((e) => e.nativeType).filter((t) => typeof t === 'string'));
  const need = ['user_message', 'assistant_message', 'tool_call', 'tool_result', 'turn_end'];
  const missing = need.filter((k) => !kinds.has(k));
  check(
    'A01',
    '真实用户/助手/工具/轮次结束事件完整采集',
    missing.length === 0 ? 'pass' : 'fail',
    missing.length === 0
      ? `证据中已出现 kind：${[...kinds].join(', ')}；宿主事件类型：${[...nativeTypes].join(', ')}`
      : `缺少 kind：${missing.join(', ')}（注意：若本次会话未发生工具调用，tool_* 缺失属正常）`,
  );

  const humans = db
    .prepare("SELECT conversation_id, event_key, actor, phase FROM events WHERE actor='human' AND phase='visible'")
    .all();
  const synthetic = db
    .prepare("SELECT COUNT(*) AS n FROM events WHERE actor='host_synthetic' AND native_type='user/message'")
    .get();
  const staging = db.prepare("SELECT COUNT(*) AS n FROM events WHERE phase='staging'").get();
  const indexedSynthetic = db
    .prepare(
      "SELECT COUNT(*) AS n FROM event_fts f JOIN events e ON e.id=f.rowid WHERE e.actor='host_synthetic' OR e.phase='staging'",
    )
    .get();
  check(
    'E05',
    '真实 user 与宿主合成、暂存严格区分',
    indexedSynthetic.n === 0 ? 'pass' : 'fail',
    `visible 真人事件 ${humans.length} 条；合成 user/message ${synthetic.n} 条；暂存 ${staging.n} 条；进入发言索引的合成/暂存事件 ${indexedSynthetic.n} 条（必须为 0）`,
  );

  const failed = evidence.filter((e) => e.type === 'batch_failed');
  const committed = evidence.filter((e) => e.type === 'batch_committed');
  const offlineThenRecovered = failed.length > 0 && committed.some((c) => c.atMs > (failed.at(-1)?.atMs ?? 0));
  check(
    'A04',
    'Core 停止期间不阻塞聊天、恢复后补采',
    failed.length === 0 ? 'not_run' : offlineThenRecovered ? 'pass' : 'fail',
    failed.length === 0
      ? '本次证据中没有 Core 离线记录；A04 需按测试报告的实机步骤先停止 Core 再产生会话。'
      : `离线失败 ${failed.length} 次，恢复后提交 ${committed.length} 批。`,
  );

  /* ------------------------------ 工具调用证据 ------------------------------ */
  // 工具名：证据里同时记录内部逻辑名（点号）与模型可见注册名（下划线），两者都接受。
  const normName = (t) => String(t ?? '').replace(/_/g, '.');
  const toolCalls = evidence.filter((e) => e.type === 'tool_call');
  const callsOf = (names) => toolCalls.filter((e) => names.includes(normName(e.tool)) || names.includes(normName(e.registeredName)));
  const okCallsOf = (names) => callsOf(names).filter((e) => e.ok === true);
  /** 实际返回的标识（不得用 resultChars 之类的体积指标判定召回成功）。 */
  const idsOf = (e) => (Array.isArray(e.resultIds) ? e.resultIds.filter((x) => typeof x === 'string' && x.length > 0) : []);

  // A06：必须有「跨会话」的真实工具查询，并且按实际返回的记忆 ID 与来源会话判定。
  // 判定依据：调用返回的记忆 ID 在 Core 中真实存在（active），且该记忆的来源会话 ≠ 调用会话。
  // 证据不足（没有 resultIds / 记忆不存在 / 同会话）一律 NOT_RUN。
  const memories = db.prepare("SELECT COUNT(*) AS n FROM memories WHERE status='active'").get();
  const memSourceConv = new Map(
    db
      .prepare(
        'SELECT ms.memory_id AS mid, e.conversation_id AS conv FROM memory_sources ms JOIN events e ON e.id=ms.event_id',
      )
      .all()
      .map((r) => [r.mid, r.conv]),
  );
  const recallCalls = callsOf(['context.lookup', 'memory.search']);
  const crossRecall = [];
  for (const call of recallCalls) {
    if (call.ok !== true || typeof call.conversationId !== 'string') continue;
    for (const id of idsOf(call)) {
      const row = db.prepare("SELECT id, status FROM memories WHERE id=?").get(id);
      if (row === undefined || row.status !== 'active') continue;
      const srcConv = memSourceConv.get(id) ?? null;
      if (srcConv === null) continue;
      if (srcConv !== call.conversationId) {
        crossRecall.push({ call, memoryId: id, srcConv });
        break;
      }
    }
  }
  if (memories.n === 0) {
    check('A06', '旧会话事实可被跨会话工具查询取回', 'not_run', 'Core 中没有 active 记忆；请先在会话中产生可提取/可写入的事实。');
  } else if (recallCalls.length === 0) {
    check('A06', '旧会话事实可被跨会话工具查询取回', 'not_run', `active 记忆 ${memories.n} 条，但证据中没有任何 context_lookup / memory_search 工具调用；仅凭记忆数量不能判定通过。`);
  } else if (crossRecall.length === 0) {
    check(
      'A06',
      '旧会话事实可被跨会话工具查询取回',
      'not_run',
      `有 ${recallCalls.length} 次查询调用，但没有「返回的记忆 ID 在 Core 中存在、来源会话 ≠ 调用会话」的证据（返回 ID 缺失、记忆不存在或同会话均记 NOT_RUN）。`,
    );
  } else {
    check(
      'A06',
      '旧会话事实可被跨会话工具查询取回',
      'pass',
      `跨会话取回 ${crossRecall.length} 次：例如记忆 ${crossRecall[0].memoryId}（来源会话 ${crossRecall[0].srcConv}，调用会话 ${crossRecall[0].call.conversationId}）。`,
    );
  }

  /* ------------------------------ T01–T04（Go 续接） ------------------------------ */
  const tasks = db.prepare('SELECT id, last_conversation_id AS conv FROM tasks').all();
  const taskConvs = new Set(tasks.map((t) => t.conv).filter((c) => typeof c === 'string'));

  // T01 跨会话任务续接：task.list 实际返回的任务 ID 存在于 Core，且调用会话不是任务来源会话。
  const taskRow = new Map(
    db
      .prepare('SELECT id, last_conversation_id AS conv, revision, state, progress_json, updated_ms FROM tasks')
      .all()
      .map((r) => {
        let counts = { confirmed: null, uncertain: null, remaining: null };
        try {
          const p = JSON.parse(r.progress_json);
          counts = {
            confirmed: Array.isArray(p.confirmed) ? p.confirmed.length : null,
            uncertain: Array.isArray(p.uncertain) ? p.uncertain.length : null,
            remaining: Array.isArray(p.remaining) ? p.remaining.length : null,
          };
        } catch {
          /* 保留 null */
        }
        return [r.id, { ...r, progressCounts: counts }];
      }),
  );
  const listCalls = callsOf(['task.list']);
  const crossList = [];
  for (const call of listCalls) {
    if (call.ok !== true || typeof call.conversationId !== 'string') continue;
    for (const id of idsOf(call)) {
      const row = taskRow.get(id);
      if (row === undefined) continue;
      if (typeof row.conv === 'string' && row.conv !== call.conversationId) {
        crossList.push({ call, taskId: id, conv: row.conv });
        break;
      }
    }
  }
  if (taskRow.size === 0) {
    check('T01', '跨会话任务续接（task_list）', 'not_run', 'Core 中没有任务；请先创建任务再在新会话中续接。');
  } else if (listCalls.length === 0) {
    check('T01', '跨会话任务续接（task_list）', 'not_run', `有 ${taskRow.size} 个任务，但证据中没有 task_list 调用。`);
  } else if (crossList.length === 0) {
    check('T01', '跨会话任务续接（task_list）', 'not_run', `有 ${listCalls.length} 次 task_list 调用，但没有「返回的任务 ID 存在且来源会话 ≠ 调用会话」的证据。`);
  } else {
    check('T01', '跨会话任务续接（task_list）', 'pass', `跨会话 task_list ${crossList.length} 次：例如任务 ${crossList[0].taskId}（来源会话 ${crossList[0].conv}，调用会话 ${crossList[0].call.conversationId}）。`);
  }

  // T02 任务详情读取：task.get 实际返回的任务 ID 存在于 Core。
  const getCalls = okCallsOf(['task.get']).filter((e) => idsOf(e).some((id) => taskRow.has(id)));
  check(
    'T02',
    '任务详情读取（task_get）',
    getCalls.length > 0 ? 'pass' : 'not_run',
    getCalls.length > 0
      ? `task_get 返回的任务 ID 在 Core 中存在 ${getCalls.length} 次（例如 ${idsOf(getCalls[0]).find((id) => taskRow.has(id))}）。`
      : '证据中没有「task_get 成功且返回的任务 ID 在 Core 中存在」的记录（证据不足记 NOT_RUN）。',
  );

  // T03 任务进度更新：核对目标任务 ID、更新前后 revision 与 Core 侧实际状态。
  // 不使用 updated_ms 与证据时间比较（证据时间是在工具执行完成后记录的，时间比较不可靠）。
  const updateCalls = callsOf(['task.update']);
  const updateOk = [];
  const updateNotes = [];
  for (const call of updateCalls) {
    if (call.ok !== true) continue;
    const ids = idsOf(call).filter((id) => taskRow.has(id));
    if (ids.length === 0) {
      updateNotes.push('返回的任务 ID 不在 Core 中');
      continue;
    }
    const row = taskRow.get(ids[0]);
    const prev = typeof call.prevRevision === 'number' ? call.prevRevision : null;
    const next = typeof call.newRevision === 'number' ? call.newRevision : null;
    if (prev === null || next === null) {
      updateNotes.push('证据缺少 prevRevision / newRevision');
      continue;
    }
    if (next <= prev) {
      updateNotes.push(`revision 未前进（${prev} → ${next}）`);
      continue;
    }
    if (row.revision < next) {
      updateNotes.push(`Core 中任务 revision=${row.revision} 低于证据 newRevision=${next}`);
      continue;
    }
    if (typeof call.afterState !== 'string' || row.state !== call.afterState) {
      updateNotes.push(`Core 中任务状态 ${row.state} 与证据 afterState ${call.afterState ?? '缺失'} 不一致`);
      continue;
    }
    const c = row.progressCounts;
    if (
      call.afterProgressConfirmed !== c.confirmed ||
      call.afterProgressUncertain !== c.uncertain ||
      call.afterProgressRemaining !== c.remaining
    ) {
      updateNotes.push('Core 中任务进度条目数与证据更新后快照不一致');
      continue;
    }
    if (!Array.isArray(call.patchedFields) || call.patchedFields.length === 0) {
      updateNotes.push('证据缺少 patchedFields');
      continue;
    }
    updateOk.push({ call, taskId: ids[0], prev, next, row });
  }
  check(
    'T03',
    '任务进度更新（task_update）',
    updateOk.length > 0 ? 'pass' : 'not_run',
    updateOk.length > 0
      ? `task_update 成功且与 Core 一致 ${updateOk.length} 次：例如任务 ${updateOk[0].taskId} revision ${updateOk[0].prev} → ${updateOk[0].next}，状态 ${updateOk[0].row.state}，进度条目 confirmed=${updateOk[0].row.progressCounts.confirmed}/uncertain=${updateOk[0].row.progressCounts.uncertain}/remaining=${updateOk[0].row.progressCounts.remaining}。`
      : updateCalls.length === 0
        ? '证据中没有 task_update 调用（证据不足记 NOT_RUN）。'
        : `有 ${updateCalls.length} 次 task_update 调用，但缺少「目标任务 ID + 更新前后 revision + Core 实际状态一致」的证据：${[...new Set(updateNotes)].join('；')}。`,
  );

  // T04 写授权边界：必须能看到「未授权写操作被拒绝」的证据。
  const writeNames = ['memory.update', 'task.update', 'project.bind'];
  const deniedWrites = callsOf(writeNames).filter(
    (e) => e.ok === false && ['authorization_required', 'degraded_session_identity', 'owner_authorization_required'].includes(e.status),
  );
  check(
    'T04',
    '写授权边界（未授权写操作被拒绝）',
    deniedWrites.length > 0 ? 'pass' : 'not_run',
    deniedWrites.length > 0
      ? `被拒绝的写操作 ${deniedWrites.length} 次（工具：${[...new Set(deniedWrites.map((e) => normName(e.tool)))].join(', ')}；状态：${[...new Set(deniedWrites.map((e) => e.status))].join(', ')}）。`
      : '证据中没有「未授权写操作被拒绝」的记录；请按实机步骤在无授权短语的轮次调用一次写工具（缺少证据记 NOT_RUN）。',
  );
}

if (state !== null) {
  const convs = Object.entries(state.conversations ?? {});
  const partial = convs.filter(([, c]) => c.coverage !== 'complete_range');
  check(
    'COVERAGE',
    '采集覆盖范围如实报告',
    'info',
    `会话 ${convs.length} 个；非 complete_range ${partial.length} 个（${partial.map(([id, c]) => `${id}:${c.coverage}`).join(', ') || '无'}）`,
  );
}

/* ---------------- HF12-01 原生 registry 解析探针（同一 resolver） ---------------- */
if (checkNativeRegistry) {
  const diagnostics = {};
  try {
    // 锚点/entryUrl/期望版本形态与正式配置同口径校验；不回显路径。
    const probeConfig = resolveConfig({
      ...(nativeAnchorArg === null ? {} : { nativeRegistryHostAnchor: nativeAnchorArg }),
      ...(nativeEntryUrlArg === null ? {} : { nativeRegistryEntryUrl: nativeEntryUrlArg }),
      ...(nativeExpectedVersionArg === null
        ? {} : { nativeRegistryExpectedVersion: nativeExpectedVersionArg }),
    }, {});
    const resolved = await resolveNativeRegistry({
      anchor: probeConfig.nativeRegistryHostAnchor,
      entryUrl: probeConfig.nativeRegistryEntryUrl,
      expectedVersion: probeConfig.nativeRegistryExpectedVersion,
      diagnostics,
    });
    const registry = new resolved.RegistryClass();
    const missing = ['register', 'getAll', 'set']
      .filter((m) => typeof registry?.[m] !== 'function');
    diagnostics.capabilityCheck = missing.length === 0 ? 'ok' : 'failed';
    check(
      'NATIVE_REGISTRY',
      '宿主原生 registry 解析与能力（正式入口同一 resolver；不证明 Agent 可见集合）',
      missing.length === 0 ? 'pass' : 'fail',
      JSON.stringify({
        resolverMode: diagnostics.resolverMode ?? null,
        resolutionDetail: diagnostics.resolutionDetail ?? null,
        packageVersion: diagnostics.packageVersion ?? null,
        moduleIdentity: diagnostics.moduleIdentity ?? null,
        capabilityCheck: diagnostics.capabilityCheck,
        hostInstanceConsistency: diagnostics.hostInstanceConsistency ?? 'unverified',
        ...(missing.length > 0 ? { missingMethods: missing } : {}),
      }),
    );
  } catch (err) {
    diagnostics.capabilityCheck = 'failed';
    check(
      'NATIVE_REGISTRY',
      '宿主原生 registry 解析与能力（正式入口同一 resolver；不证明 Agent 可见集合）',
      'fail',
      JSON.stringify({
        resolverMode: diagnostics.resolverMode
          ?? (nativeEntryUrlArg !== null ? 'host_entry_url'
            : nativeAnchorArg === null ? 'plugin_bare' : 'host_anchor'),
        resolutionDetail: diagnostics.resolutionDetail ?? null,
        packageVersion: diagnostics.packageVersion ?? null,
        moduleIdentity: diagnostics.moduleIdentity ?? null,
        capabilityCheck: 'failed',
        hostInstanceConsistency: diagnostics.hostInstanceConsistency ?? 'unverified',
        fallbackReason: err?.code ?? 'native_registry_unresolvable',
      }),
    );
  }
}

/* ---------------- HF12 暴露证据（有限字段，原样列出供判读） ---------------- */
const exposureSetup = evidence?.filter((e) => e.type === 'exposure_setup').at(-1) ?? null;
if (exposureSetup !== null) {
  check(
    'EXPOSURE',
    '最近一次 exposure_setup 证据（requested/effective/resolver/cleanup）',
    'info',
    JSON.stringify({
      requested: exposureSetup.requested ?? null,
      effective: exposureSetup.effective ?? null,
      fallbackReason: exposureSetup.fallbackReason ?? null,
      resolverMode: exposureSetup.resolverMode ?? null,
      resolutionDetail: exposureSetup.resolutionDetail ?? null,
      packageVersion: exposureSetup.packageVersion ?? null,
      moduleIdentity: exposureSetup.moduleIdentity ?? null,
      capabilityCheck: exposureSetup.capabilityCheck ?? null,
      hostInstanceConsistency: exposureSetup.hostInstanceConsistency ?? 'unverified',
      plannedDefinitionCount: exposureSetup.plannedDefinitionCount ?? null,
      registeredCount: exposureSetup.registeredCount ?? null,
      agentVisibleCount: exposureSetup.agentVisibleCount ?? null,
      cleanupStatus: exposureSetup.cleanupStatus ?? null,
    }),
  );
}

const notRun = results.filter((r) => r.status === 'not_run').map((r) => r.id);
const hasFail = results.some((r) => r.status === 'fail');
const verdict = hasFail ? 'has_failures' : notRun.length > 0 ? 'incomplete' : 'no_failures';

const summary = {
  generatedAtMs: Date.now(),
  results,
  verdict,
  notRun,
  note: 'verdict=incomplete 表示存在 NOT_RUN 项，不得据此宣布验收通过。',
};

for (const r of results) {
  process.stdout.write(`[${r.status.toUpperCase()}] ${r.id} ${r.title}\n    ${r.detail}\n`);
}
process.stdout.write(`\n总判定：${verdict}${notRun.length > 0 ? `（NOT_RUN：${notRun.join(', ')}）` : ''}\n`);
if (outFile !== null) writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
process.exit(verdict === 'no_failures' ? 0 : verdict === 'incomplete' ? 2 : 1);
