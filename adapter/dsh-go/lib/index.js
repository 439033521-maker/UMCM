/**
 * UMCM V2.0 R2.1 — S3a DSH Go 工具版适配器（独立 Cordis 插件）。
 *
 * 职责（§9）：
 *   - 通过公开 `session/event` + 会话事件快照自动采集会话事件，映射为 Core 事件信封；
 *   - sourceId 持久化、宿主版本登记与能力握手、Core 连接管理；
 *   - 向模型注册 §9.4 的 10 个按需查询工具 + 1 个连接状态工具（稳定简短说明，不做请求级自动注入）；
 *   - Core 离线时有界超时、异步提交、退避、恢复补采；卸载时清理定时器与监听。
 *
 * 明确不做：
 *   - 不修改 Go/DSH 引擎、不接管伙伴模式私有接口、不改写 llm/stream；
 *   - 不注册 PromptContext / system prompt provider（不模拟自动注入）；
 *   - 不向模型暴露管理 token、物理删除、清库、备份恢复入口。
 *
 * 插件形态：Cordis 对象插件 `{ name, inject, apply(ctx, config) }`（公开包 @deepseek-ai/cordis 4.x 支持）。
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveConfig, readToken, detectHostFacts, computeCapabilities, ConfigError } from './config.js';
import { detectSessionApi, sessionIdOf } from './session-source.js';
import { CompactionObserver } from './compact-observe.js';
import { UsageObserver } from './usage-observe.js';
import { AdapterLogger } from './log.js';
import { AdapterState, StateConflictError } from './state.js';
import { CoreClient, operationGateOf } from './core-client.js';
import { Collector } from './collector.js';
import { EvidenceWriter } from './evidence.js';
import { buildTools, memorySkillGuidanceMode } from './tools.js';
import { setupExposure } from './exposure.js';

export const name = 'umcm-dsh-go';

/** 必需服务：工具注册表。sessions 通过事件与 agent 句柄访问，不作为必需依赖。 */
export const inject = ['tools'];

function defaultStateDir() {
  const base = process.env.HOME ?? homedir() ?? process.cwd();
  return join(base, '.umcm-adapter');
}

/**
 * @param {any} ctx Cordis Context
 * @param {object} [rawConfig] 插件配置
 * @returns {() => void} 停用/卸载清理函数
 */
export function apply(ctx, rawConfig) {
  let config;
  try {
    config = resolveConfig(rawConfig ?? {});
  } catch (err) {
    const message = err instanceof ConfigError ? err.message : '配置解析失败';
    // 配置错误不能让宿主崩溃：记录后以「未启用」方式返回空清理函数。
    const warn = ctx.logger?.warn ?? ctx.logger?.error;
    if (typeof warn === 'function') {
      warn.call(ctx.logger, `[umcm] 配置无效，适配器未启动：${message}`);
    } else {
      process.stderr.write(`[umcm] 配置无效，适配器未启动：${message}\n`);
    }
    return () => {};
  }

  const logger = new AdapterLogger({
    level: config.logLevel,
    sink: (level, event, fields) => {
      const fn = ctx.logger?.[level] ?? ctx.logger?.info;
      if (typeof fn === 'function') fn.call(ctx.logger, `[umcm] ${event} ${JSON.stringify(fields)}`);
    },
  });

  const stateDir = config.stateDir ?? defaultStateDir();
  let state;
  try {
    state = new AdapterState({
      dir: stateDir,
      logger,
      maxFingerprints: config.maxHumanFingerprints,
      // 首次初始化时使用配置的 sourceId；已有持久化身份不会被静默替换（冲突即报错）。
      sourceId: config.sourceId,
    });
  } catch (err) {
    const message = err instanceof StateConflictError
      ? err.message
      : `适配器状态初始化失败：${err?.message ?? 'unknown'}`;
    const fn = ctx.logger?.error ?? ctx.logger?.warn;
    if (typeof fn === 'function') fn.call(ctx.logger, `[umcm] ${message}`);
    else process.stderr.write(`[umcm] ${message}\n`);
    return () => {};
  }
  const token = readToken(config);
  // HF23 R01：整个 Adapter 实例共用同一生命周期——同一 state 的
  // operationGate 实时判定传给 CoreClient（构造器绑定、options
  // 不可清除）、Collector、UsageObserver 与 buildTools runtime。
  // 防御性兼容旧 state 形状（operationGateOf 归一化）。
  const operationGuard = () => operationGateOf(state);
  const client = new CoreClient({
    coreUrl: config.coreUrl,
    token,
    logger,
    uploadTimeoutMs: config.uploadTimeoutMs,
    toolTimeoutMs: config.toolTimeoutMs,
    operationGuard,
  });
  const evidence = config.evidenceDir ? new EvidenceWriter({ dir: config.evidenceDir, logger }) : null;
  const collector = new Collector({ config, client, state, logger, evidence, operationGuard });
  // S4 C01/C02：只观察公开事件；默认不声明压缩语义、不采集用量。
  const compactionObserver = new CompactionObserver({ config, logger, evidence });
  const usageObserver = new UsageObserver({ config, sourceId: state.identityReady ? state.sourceId : null, client, logger, evidence, operationGuard });

  const facts = detectHostFacts(ctx);
  const sessionApi = { snapshotEvents: false, events: false, firstLiveSeq: false, headerSeedLength: false, headerParentSession: false, headerOrigin: false };
  let capabilityState = computeCapabilities(config, facts, null);
  const { capabilities, versions } = capabilityState;
  let exposureHandle = null;
  const runtime = {
    get exposure() {
      return exposureHandle?.snapshot() ?? {
        requested: config.exposureStrategy, effective: 'pending', fallbackReason: null,
      };
    },
    // HF26 S3：按真实 Agent 实查可见工具集（exposure handle 只读查询）；
    // handle 未就绪/pending/failed 时返回 null，调用方保守不生成加载建议。
    agentTools(agent) {
      try {
        return exposureHandle?.agentToolCapability?.(agent) ?? null;
      } catch {
        return null;
      }
    },
    get observations() {
      return { compaction: compactionObserver.snapshot(), usage: usageObserver.snapshot() };
    },
    get capabilities() {
      return capabilityState.capabilities;
    },
    // HF23 生命周期诊断（与各组件同一 gate）。
    get operationGate() {
      return operationGuard();
    },
    get versions() {
      return capabilityState.versions;
    },
    facts,
  };
  /** 首次见到会话后重新评估宿主能力；变化时重新登记（版本/接口缺失一律降级）。 */
  const refreshCapabilities = () => {
    // HF23：失权/finalize 后不重新登记、不改登记状态。
    if (!operationGuard().ok) return;
    const next = computeCapabilities(config, facts, sessionApi);
    if (JSON.stringify(next.capabilities) === JSON.stringify(capabilityState.capabilities)) return;
    capabilityState = next;
    collector.registered = false;
    logger.info('capabilities_changed', { capabilities: next.capabilities });
    void collector.ensureRegistered(next.capabilities, next.versions);
  };

  evidence?.record('plugin_start', {
    sourceId: state.sourceId,
    host: config.host,
    profile: config.profile,
    versions,
    capabilities: capabilityState.capabilities,
    node: facts.node,
    coreUrl: config.coreUrl,
    tokenConfigured: client.hasToken,
    writePolicy: config.writePolicy,
    historyOriginalPolicy: config.historyOriginalPolicy,
    toolNamePrefix: config.toolNamePrefix,
    exposureStrategy: config.exposureStrategy,
    // HF12-01/HF13-01：仅记录锚点/entryUrl 是否配置（布尔），不记录本地路径。
    nativeRegistryHostAnchorConfigured: config.nativeRegistryHostAnchor !== null,
    nativeRegistryEntryUrlConfigured: config.nativeRegistryEntryUrl !== null,
    nativeRegistryExpectedVersionConfigured: config.nativeRegistryExpectedVersion !== null,
    // F01：仅启动时简记指导模式与原生载入状态（未验证），不暴露记忆、不每轮输出。
    memorySkillEnabled: config.memorySkillEnabled === true,
    guidanceMode: memorySkillGuidanceMode(config),
    nativeSkillLoadState: 'unknown_unverified',
  });
  logger.info('plugin_start', {
    sourceId: state.sourceId,
    tokenConfigured: client.hasToken,
    baselineMatch: versions.dshGo !== null,
    memorySkillEnabled: config.memorySkillEnabled === true,
    guidanceMode: memorySkillGuidanceMode(config),
    nativeSkillLoadState: 'unknown_unverified',
  });

  const disposers = [];

  // 事件监听：全部通过公开事件接口，不触碰任何私有通道。
  if (typeof ctx.on === 'function') {
    disposers.push(
      ctx.on('session/created', (session) => {
        try {
          collector.onSessionCreated(session);
          const api = detectSessionApi(session);
          let changed = false;
          for (const k of Object.keys(sessionApi)) {
            if (api[k] === true && sessionApi[k] !== true) {
              sessionApi[k] = true;
              changed = true;
            }
          }
          if (changed) refreshCapabilities();
        } catch (err) {
          logger.error('session_created_failed', { code: err?.code ?? 'unknown' });
        }
      }),
    );
    disposers.push(
      ctx.on('session/event', (session, event) => {
        try {
          // C01/C02 观察先于采集：只读，不修改事件，也不写回宿主。
          compactionObserver.observe(sessionIdOf(session), event);
          usageObserver.observe(event);
        } catch (err) {
          logger.error('observe_failed', { code: err?.code ?? 'unknown' });
        }
        try {
          collector.onSessionEvent(session, event);
        } catch (err) {
          logger.error('session_event_failed', { code: err?.code ?? 'unknown' });
        }
      }),
    );
    disposers.push(
      ctx.on('session/disposed', (session) => {
        try {
          collector.onSessionDisposed(session);
        } catch (err) {
          logger.error('session_disposed_failed', { code: err?.code ?? 'unknown' });
        }
      }),
    );
  } else {
    logger.error('ctx_on_unavailable', {});
  }

  // 工具注册（§9.4 原名 + 可选前缀）。F01 启停生命周期：memorySkillEnabled
  // 只在 apply 时读取一次并决定描述；改配置须先走已有卸载（返回的 disposer /
  // ctx 'dispose'，注销全部工具）再重新 apply 读取新配置注册一次。宿主不支持
  // 可靠热重载时，须正常停止/重新启动插件。不每轮注册、不轮询、不建重复实例。
  const tools = buildTools({ config, client, state, collector, logger, evidence, runtime, operationGuard });
  // HF11-01/HF12-01/02/HF13-01：注册经暴露层统一裁决。full 直接注册
  // 全部定义，不解析 native 模块；lazy 经宿主 native registry（可选
  // 可信锚点 config.nativeRegistryHostAnchor / 受信 entryUrl
  // config.nativeRegistryEntryUrl 解析宿主同一原生模块，见 exposure.js
  // resolveNativeRegistry）按 Agent 初始常驻+loader、其余按需加载。
  // 贡献所有权/清理核验不通过时不报告 lazy 成功：核验无残余才 full
  // fallback，可见残留或核验 UNKNOWN 明确 failed 不双重注册。
  // inject 仍只声明 tools：agents 为可选服务，lazy 时探测，旧 full
  // 不因缺 agents 被拒。exposureHandle.snapshot() 为 requested/
  // effective/fallbackReason/cleanupStatus/resolver 诊断与可见/已加载
  // 计数的单一来源，umcm_status 的 exposure 字段与日志共用。
  try {
    exposureHandle = setupExposure({ ctx, tools, config, logger, evidence });
  } catch (err) {
    // 计划期确定性错误（如常驻定义缺失）：明确 failed，不让宿主崩溃、不假装注册成功。
    logger.error('exposure_failed', { code: err?.code ?? 'unknown', requested: config.exposureStrategy });
    const failedSnap = {
      requested: config.exposureStrategy, effective: 'failed',
      fallbackReason: null, errorCode: err?.code ?? 'exposure_plan_failed',
      loader: null, residentCount: 0, hiddenCount: 0,
      plannedDefinitionCount: tools.length + (config.exposureStrategy === 'lazy' ? 1 : 0),
      registeredCount: 0, visibleCount: null, agentVisibleCount: null,
      loadedHiddenCount: null,
      phase: 'failed', cleanupStatus: 'not_started', cleanupDetail: null,
      generation: null, resolverMode: null, resolutionDetail: null,
      packageVersion: null, moduleIdentity: null, capabilityCheck: 'failed',
      hostInstanceConsistency: 'unverified',
    };
    exposureHandle = {
      requested: config.exposureStrategy, effective: 'failed', fallbackReason: null,
      ready: Promise.resolve(failedSnap), snapshot: () => ({ ...failedSnap }), agentToolCapability: () => null, dispose: () => {},
    };
  }
  disposers.push(() => exposureHandle.dispose());
  const exposureAtStart = exposureHandle.snapshot();
  // HF13-01 计数口径：plannedDefinitionCount 为计划定义数（lazy 含
  // loader），registeredCount 为实际已注册数，agentVisibleCount 为
  // 当前 Agent 实际可见数（启动时无 Agent 上下文为 null）；pending/
  // failed 不声称已注册全量，cleanupStatus 原样报告（inert/unknown
  // 不宣称完全清除）。不再用 count=tools.length 冒充实际注册数。
  const registrationCounts = (snap) => ({
    plannedDefinitionCount: snap.plannedDefinitionCount ?? tools.length,
    registeredCount: snap.registeredCount ?? 0,
    effective: snap.effective,
    agentVisibleCount: snap.agentVisibleCount ?? snap.visibleCount ?? null,
    cleanupStatus: snap.cleanupStatus ?? null,
  });
  logger.info('tools_registered', {
    ...registrationCounts(exposureAtStart),
    exposure: exposureAtStart,
    guidanceMode: memorySkillGuidanceMode(config),
    nativeSkillLoadState: 'unknown_unverified',
  });
  if (exposureAtStart.effective === 'pending') {
    // 仅动态 import native 模块时出现；结算后补记一次有界日志，不每轮探测。
    void exposureHandle.ready.then((snap) => {
      logger.info('tools_registered_settled', {
        ...registrationCounts(snap), exposure: snap,
      });
    });
  }

  collector.start(capabilityState.capabilities, capabilityState.versions);

  // 连接管理：健康检查 + sourceId 登记（异步、不阻塞宿主）。
  void (async () => {
    try {
      await client.health({ timeoutMs: 1500 });
      evidence?.record('core_health', { state: client.connection.state, apiVersion: client.connection.apiVersion });
    } catch (err) {
      evidence?.record('core_health', { state: client.connection.state, code: err?.code ?? 'unknown' });
      logger.warn('core_health_failed', { code: err?.code ?? 'unknown' });
    }
    // HF23：health 为诊断白名单；登记经 collector+CoreClient
    // 双层 gate，等待期间被接管则零发送。
    const ok = await collector.ensureRegistered(capabilityState.capabilities, capabilityState.versions);
    if (!ok) logger.warn('source_not_registered', { code: operationGuard().ok ? (client.connection.lastErrorCode ?? 'unknown') : operationGuard().reason });
  })();

  // 短生命周期进程：优先复用宿主公开生命周期接口（ctx.on('dispose')），
  // 并在进程退出前同步落盘状态（不提交、不阻塞）；未 ACK 事件由恢复时的快照补采重新提交。
  const onProcessExit = () => {
    try {
      collector.abort('process_exit');
    } catch {
      /* 退出阶段忽略 */
    }
  };
  if (typeof process !== 'undefined' && typeof process.once === 'function') {
    process.once('exit', onProcessExit);
  }
  let disposed = false; let shutdownPromise=null;
  const shutdown = (reason) => {
    if (shutdownPromise) return shutdownPromise;
    disposed = true;
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        /* 清理失败不影响宿主 */
      }
    }
    if (typeof process !== 'undefined' && typeof process.off === 'function') {
      process.off('exit', onProcessExit);
    }
    // 先同步落盘（保证 ACK 进度不丢），再在有界时间内尽力提交剩余批次；不阻塞宿主卸载。
    try {
      collector.abort(reason);
    } catch {
      /* 忽略 */
    }
    // X02: 返回可等待的 drain Promise；宿主若 await disposer 则保证排空/超时如实，
    // 宿主不等待时仍靠落盘+补采+Core 幂等（BLOCKED_HOST 未验证）。
    // HF22 最终卸载：有界 drain 后 finally 终结 state 写权（幂等、
    // 匹配 token，迟到 finalize 不删后继 owner）；普通 Collector.stop
    // 不走此路，stop→start 仍可恢复。宿主未 await disposer 时新实例
    // claim 即撤销旧写权，不依赖本 Promise 完成。
    // HF23：仍持有 owner 时按原语义有界 drain（usage+collector）
    // 后 finalize；已被接管时 usage flush/collector stop 均由
    // gate 拒绝新发送、如实报告 pending，finalize 幂等且不触碰
    // 后继 owner。awaited/未 awaited disposer 均有效：新实例
    // claim 即撤销旧 gate，不依赖本 Promise 完成。最终终止后
    // 不启动新的 usage flush/重试（gate 已关闭）。
    shutdownPromise = (async()=>{ let r=null; try{ try{await usageObserver.flush();}catch{} try{r=await collector.stop();}catch{} } finally { try{state.finalizeOwnership(reason);}catch{} } evidence?.record('plugin_stop',{sourceId:state.sourceId,reason,drained:r?.drained??null,pending:r?.pending??null,operationGate:operationGuard()}); logger.info('plugin_stop',{reason,drained:r?.drained??null}); return r; })();
    return shutdownPromise;
  };
  if (typeof ctx.on === 'function') {
    try {
      const off = ctx.on('dispose', () => shutdown('host_dispose'));
      if (typeof off === 'function') disposers.push(off);
    } catch {
      /* 宿主不支持该生命周期事件时忽略，退回返回的 disposer */
    }
  }
  return () => shutdown('plugin_dispose');
}

export default { name, inject, apply };
