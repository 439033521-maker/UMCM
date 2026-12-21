import { randomUUID } from 'node:crypto';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DbAdapter } from '../core/db';
import { Store } from '../core/store';
import { BlobStore } from '../core/blobs';
import { migrate } from '../core/migrate';
import { warmObservationCache } from '../core/observation';
import { createHttpServer } from '../transport/http';
import { parseCollaborativePolicy, parseSourceBindings } from '../contracts/collaborative';
import { parseObservationPolicy } from '../core/observation';
import { ExtractionScheduler, DEFAULT_EXTRACT_CONFIG, type ExtractConfig } from '../core/extract';
import { PlanCache, DEFAULT_RECALL_CONFIG, type RecallConfig } from '../core/context';
import { parseUsageRates, type UsageRates } from '../core/usage';
import { ExtractLoop } from './extract-loop';
import { EmbeddingRuntime, loadEmbeddingRuntimeConfig } from './embedding-runtime';
import { createOnlineDbBackup } from './online-backup';
import { isExtractConfigValueInRange } from './config-bounds';
import { assertModelConfig, buildModelClient, DEFAULT_MODEL_CONFIG, type ModelConfig } from './model';
import { Logger } from './logger';
import {
  ensureDirs,
  loadOrCreateSecrets,
  loadRuntimeSettings,
  pathsOf,
  resolveConfig,
  writeConfigFile,
  atomicWriteFileSync,
} from './config';
import { OpsRecorder } from './ops';
import { acquireWakeLock, clearRunState, readRunState, releaseWakeLock, writeRunState } from './wakelock';
import { PRODUCT_VERSION, STAGE } from './version';
import { readReviewState, recoverInterruptedSwitch, reviewRefusalMessage } from './backup';
import { holdsExclusiveLocks, lockFilesOf } from './lock';
import { PREVIOUS_SCHEMA_VERSIONS, SCHEMA_VERSION } from '../core/migrate';
import type { RuntimeInfo } from '../core/diagnostics';

function argValue(argv: string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

function main(): void {
  const argv = process.argv.slice(2);
  const cfg = resolveConfig({
    dataRoot: argValue(argv, '--data-root'),
    port: argValue(argv, '--port') === undefined ? undefined : Number(argValue(argv, '--port')),
  });
  const paths = pathsOf(cfg);
  // 第三轮独立验收：实际运行入口同样拒绝启动待审核恢复副本（在任何写入之前）。
  const review = readReviewState(paths.root);
  if (review.reviewRequired) {
    process.stderr.write(`${reviewRefusalMessage(review)}\n`);
    process.exit(9);
  }
  // 实机首轮缺陷修复：存在中断的恢复切换日志时，只有在持有两把锁时才自动恢复；
  // 否则拒绝启动（避免与正在进行的切换并发，也不做无锁的目录改名）。
  if (existsSync(paths.switchJournalFile)) {
    if (!holdsExclusiveLocks(lockFilesOf(paths))) {
      process.stderr.write(
        `检测到中断的恢复切换日志 ${paths.switchJournalFile}，但本进程未持有数据根锁；拒绝启动（请通过 umcm start 启动）。\n`,
      );
      process.exit(10);
    }
    try {
      const rec = recoverInterruptedSwitch(paths.root);
      process.stderr.write(`检测到中断的恢复切换并已自动处理：${rec.detail}\n`);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(10);
    }
  }
  // S5：新版本数据库拒绝旧程序写入（迁移层已按 schema_version 拒绝，这里提前给出明确错误）。
  // 只读检查放在持锁校验之前，保证「不兼容」这类只读拒绝仍能给出最具体的退出码。
  if (existsSync(paths.schemaVersionFile)) {
    const recorded = readFileSync(paths.schemaVersionFile, 'utf8').trim();
    const compatible = recorded === SCHEMA_VERSION || (PREVIOUS_SCHEMA_VERSIONS as readonly string[]).includes(recorded);
    // X06: 半截写入（空/非三位数字）不误拒启动；以 DB meta 为准，迁移后原子重写状态文件。
    const halfWritten = !/^\d{3}$/.test(recorded);
    if (!compatible && !halfWritten) {
      process.stderr.write(`数据根记录的 schema_version=${recorded} 与本程序 ${SCHEMA_VERSION} 不兼容，拒绝启动（未改动数据库）。\n`);
      process.exit(8);
    }
    // 001→002 由持锁启动后的 migrate() 原子执行；这里只放行明确列出的旧版本，
    // 仍拒绝未知/更新版本，避免旧程序或未知 schema 写入。
  }
  // N01/A02：所有写入型运行入口必须**真实持有**数据根的两把 OS 独占锁（旧锁 + 稳定锁），
  // 依据本进程自身继承的锁 fd（/proc/self/fdinfo 的 WRITE 记录）判定，
  // 不使用 PID、文件存在性、环境变量声明或「锁被占用」的探测推断；
  // 也不重新引入 Android 不支持的硬链接方案。未持锁时在任何写入（建目录、写配置、生成凭据、
  // 打开可写数据库、迁移）之前拒绝启动（退出码 5）。
  if (!holdsExclusiveLocks(lockFilesOf(paths))) {
    process.stderr.write(
      '本进程未持有数据根的独占文件锁（' +
        `旧锁 ${paths.legacyLockFile} 与稳定锁 ${paths.lockFile}），拒绝启动且未写入任何数据。\n` +
        '请通过 umcm start 启动 Core（它以嵌套 flock 持锁后拉起本入口），不要直接执行 main.js。\n',
    );
    process.exit(5);
  }
  ensureDirs(paths);
  writeConfigFile(paths, cfg);
  const secrets = loadOrCreateSecrets(paths);
  const { settings, warnings } = loadRuntimeSettings(paths);
  const logger = new Logger(paths.logsDir, settings.logRotate);
  for (const w of warnings) logger.log('warn', 'runtime_settings', { detail: w });

  const migrationsDir = join(__dirname, '..', '..', '..', 'migrations');
  const db = new DbAdapter(paths.dbFile);
  const pragmas = db.applyPragmas();
  const migration = migrate(db, migrationsDir);
  warmObservationCache(db);
  const store = new Store(db);
  store.ensureCoreSource();
  const blobs = new BlobStore(db, store, paths.blobsDir);
  blobs.ensureDirs();

  const dbId = store.dbId();
  // A04：升级前的旧库没有代次时补写一次；已存在则保持不变（普通重启不得改变代次）
  store.ensureRestoreEpoch();
  atomicWriteFileSync(join(paths.root, 'state', 'db_id'), dbId, 0o600);
  atomicWriteFileSync(paths.schemaVersionFile, migration.schemaVersion, 0o600);
  atomicWriteFileSync(paths.productVersionFile, PRODUCT_VERSION, 0o600);

  const runtime: RuntimeInfo = {
    instanceId: randomUUID(),
    pid: process.pid,
    startedAtMs: Date.now(),
    nodeVersion: process.version,
    sqliteVersion: db.sqliteVersion,
    platform: process.platform,
    arch: process.arch,
    dataRoot: cfg.dataRoot,
    port: cfg.port,
  };

  // §5.2 模型配置：config.json 只存非敏感字段；Key 只从 secrets.json 读取，绝不写日志或响应。
  let modelConfig: ModelConfig = { ...DEFAULT_MODEL_CONFIG };
  let modelApiKey: string | undefined;
  try {
    if (existsSync(paths.configFile)) {
      const raw = JSON.parse(readFileSync(paths.configFile, 'utf8')) as { model?: Partial<ModelConfig> };
      if (raw.model !== undefined && typeof raw.model === 'object') {
        modelConfig = { ...modelConfig, ...raw.model };
      }
    }
    if (existsSync(paths.secretsFile)) {
      const sec = JSON.parse(readFileSync(paths.secretsFile, 'utf8')) as { modelApiKey?: unknown };
      if (typeof sec.modelApiKey === 'string' && sec.modelApiKey.length > 0) modelApiKey = sec.modelApiKey;
    }
  } catch {
    modelConfig = { ...DEFAULT_MODEL_CONFIG };
  }
  // A18：模型数值配置必须走与契约一致的校验；非法配置不得静默生效，也不阻断 Core 启动。
  try {
    assertModelConfig(modelConfig);
  } catch (err) {
    logger.log('warn', 'model_config_invalid', { detail: err instanceof Error ? err.message : 'invalid' });
    modelConfig = { ...DEFAULT_MODEL_CONFIG };
  }
  // §5.1 提取配置：config.json 的 extract 段（只接受数值字段），未配置时用默认值
  let extractPollMs: number | undefined;
  const extractConfig: Partial<ExtractConfig> = {};
  try {
    if (existsSync(paths.configFile)) {
      const rawCfg = JSON.parse(readFileSync(paths.configFile, 'utf8')) as { extract?: Record<string, unknown> };
      const rawExtract = rawCfg.extract ?? {};
      if (typeof rawExtract.pollMs === 'number') extractPollMs = rawExtract.pollMs;
      for (const key of Object.keys(DEFAULT_EXTRACT_CONFIG) as (keyof ExtractConfig)[]) {
        const v = rawExtract[key];
        if (typeof v !== 'number' || !Number.isFinite(v)) continue;
        if (!isExtractConfigValueInRange(key, v)) {
          logger.log('warn', 'extract_config_out_of_range', { field: key });
          continue;
        }
        extractConfig[key] = v;
      }
    }
  } catch {
    /* 忽略：使用默认配置 */
  }
  // S4：召回预算/计划生命周期与价格表（config.json 的 recall 段与 usageRates 段）。
  const recallConfig: Partial<RecallConfig> = {};
  let usageRates: UsageRates = {};
  try {
    if (existsSync(paths.configFile)) {
      const raw = JSON.parse(readFileSync(paths.configFile, 'utf8')) as {
        recall?: Record<string, unknown>;
        usageRates?: unknown;
      };
      const rawRecall = raw.recall ?? {};
      for (const key of Object.keys(DEFAULT_RECALL_CONFIG) as (keyof RecallConfig)[]) {
        const v = rawRecall[key];
        if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) recallConfig[key] = v;
      }
      const parsedRates = parseUsageRates(raw.usageRates);
      usageRates = parsedRates.rates;
      for (const e of parsedRates.errors) logger.log('warn', 'usage_rates_invalid', { detail: e });
    }
  } catch {
    /* 忽略：使用默认配置 */
  }
  const model = buildModelClient(modelConfig, modelApiKey);
  // A18：模型配置里的 timeoutMs 必须真实生效——未在 extract 段显式覆盖时作为请求超时。
  const schedulerConfig: ExtractConfig = { ...DEFAULT_EXTRACT_CONFIG, ...extractConfig };
  if (extractConfig.requestTimeoutMs === undefined) schedulerConfig.requestTimeoutMs = modelConfig.timeoutMs;
  const scheduler = new ExtractionScheduler(db, store, model, schedulerConfig);
  const recovery = scheduler.recoverOnStart();
  logger.log('info', 'extract_recovered', {
    runs: recovery.runs,
    events: recovery.events,
    usageUnknown: recovery.usageUnknown,
    workerState: scheduler.workerState(),
    modelEnabled: model !== null,
  });
  const planCache = new PlanCache(
    recallConfig.planCacheEntries ?? DEFAULT_RECALL_CONFIG.planCacheEntries,
    recallConfig.planTtlMs ?? DEFAULT_RECALL_CONFIG.planTtlMs,
  );
  // S5-M3.2 D2：Embedding 运行时（默认关闭、零调用、零常驻、零网络；
  // 用户在 config.json 的 embedding 段或 UMCM_EMBEDDING_* 环境变量中
  // 主动启用后才构造 Provider/定时器）。配置错误不阻基础能力。
  const embeddingConfig = loadEmbeddingRuntimeConfig({
    dataRoot: cfg.dataRoot,
    configFile: paths.configFile,
  });
  for (const issue of embeddingConfig.issues) {
    logger.log('warn', 'embedding_config_issue', { detail: issue });
  }
  const embeddingRuntime = new EmbeddingRuntime(db, store, {
    config: embeddingConfig,
    configFile: paths.configFile,
    logger,
  });
  // 提取前相关检索入口：事务外预计算注入，失败降级基础路径。
  scheduler.setEmbeddingRetrievalProvider(async (queryText) => {
    const { retrieval } = await embeddingRuntime.prepareEntrance('extract_baseline', queryText);
    return retrieval;
  });
  // §5.1/§5.2 单定时器 + 事件唤醒；实际执行统一走 scheduler.runNext（进程内互斥）
  const loop = new ExtractLoop(scheduler, logger, {
    pollMs: typeof extractPollMs === 'number' && extractPollMs >= 200 ? extractPollMs : 5_000,
    // 摄入→提取提交后增量索引（异步有界，不阻塞提取与摄入）。
    onMemoriesChanged: (ids) => embeddingRuntime.notifyMemoryIds(ids),
  });

  const ops = new OpsRecorder();
  let wakeLockHeld = false;
  if (settings.runMode === 'resident' && settings.wakeLock) {
    const r = acquireWakeLock();
    wakeLockHeld = r.acquired;
    logger.log('info', 'wake_lock', { acquired: r.acquired, detail: r.detail });
  }

  // H03：服务端凭据绑定与可信宿主入口凭据（均来自本地配置/密钥文件，不接受客户端声明）。
  const rawConfig: Record<string, unknown> = (() => {
    try {
      return JSON.parse(readFileSync(paths.configFile, 'utf8')) as Record<string, unknown>;
    } catch {
      return {};
    }
  })();
  // HF10-01：sourceBindings.adapterSourceId 为可选部署绑定（实际 Adapter
  // sourceId，见 README「旧配置与 sourceBindings」）。缺失=旧配置兼容
  // （正常启动、旧功能照常、linked 能力 binding_required）；空白/非法/
  // 未知键只剔除并记非敏感诊断码，不回显值、不阻启动、不循环失败。
  const parsedBindings = parseSourceBindings(rawConfig.sourceBindings);
  const sourceBindings = parsedBindings.bindings;
  for (const code of parsedBindings.diagnostics) {
    logger.log('warn', 'source_bindings_config_issue', { code });
  }
  let shuttingDown=false;
  const shutdownOnce=async():Promise<void>=>{
    if(shuttingDown) return; shuttingDown=true;
    // R21：同步关闭准入（isStopping）→ 立即停止接受新连接并关闭空闲
    // keep-alive → 有界并行排空提取循环与已准入 HTTP 请求 → 停
    // Embedding/唤醒锁 → 关 DB。HTTP 关闭不等于异步工作完成，
    // 排空以 in-flight 计数为准且有界，超时如实记录后退出，
    // 未完成提取由下次 recoverOnStart 恢复。
    logger.log('info','stopping',{instanceId:runtime.instanceId});
    // 排空期间保留监听：准入闸对新工作回 503 CORE_NOT_READY、/health
    // 回 ready=false（CLI 不误判已停）；已准入请求正常完成。
    const drainDeadline=Date.now()+2000;
    const httpDrain=(async()=>{ while(server.umcmInFlight()>0 && Date.now()<drainDeadline){ await new Promise((r)=>setTimeout(r,10)); } return server.umcmInFlight(); })();
    const loopDrain=(async()=>{ try{ const r=await loop.stop(2000); logger.log('info','extract_loop_stopped',{drained:r.drained}); }catch{} })();
    const [,httpLeft]=await Promise.all([loopDrain,httpDrain]);
    if(httpLeft>0) logger.log('warn','shutdown_http_drain_timeout',{inFlight:httpLeft});
    await new Promise<void>((resolve)=>{ let done=false; const fin=()=>{if(!done){done=true;resolve();}}; try{server.close(()=>fin());}catch{fin();} try{server.closeIdleConnections();}catch{} setTimeout(fin,2000).unref(); });
    try{ embeddingRuntime.stop(); }catch{}
    try{ const released=releaseWakeLock(readRunState(paths), settings.releaseWakeLockOnStop); logger.log('info','wake_lock_release',{released:released.released,detail:released.detail}); clearRunState(paths);}catch{}
    try{db.close();}catch{}
    process.exit(0);
  };
  const server = createHttpServer({
    db,
    scheduler,
    planCache,
    recallConfig,
    usageRates,
    onIngest: () => loop.wake('ingest'),
    store,
    blobs,
    logger,
    runtime,
    secrets,
    ...(sourceBindings !== undefined ? { sourceBindings } : {}),
    ...(secrets.hostToken !== undefined ? { hostToken: secrets.hostToken } : {}),
    pragmas,
    sqlSha256: migration.sqlSha256,
    ops,
    settings,
    wakeLockHeld,
    embeddingRuntime,
    collaborativePolicy: parseCollaborativePolicy(rawConfig.collaborative),
    observationPolicy: parseObservationPolicy(rawConfig.observation),
    // 待确认版本修复的强制前置备份（在线 DB 快照到 backups/）。
    createRepairBackup: () => createOnlineDbBackup(db, paths.backupsDir, 'm32-pending-repair'),
    onStop: () => { void shutdownOnce(); },
    isStopping: () => shuttingDown,
    killBeforeCommit: () => process.env.UMCM_TEST_KILL_BEFORE_COMMIT === '1',
  });

  server.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE') {
      logger.log('error', 'port_in_use', { port: cfg.port });
      process.stderr.write(`端口 ${cfg.port} 已被占用，未启动。\n`);
      db.close();
      process.exit(3);
    }
    logger.log('error', 'server_error', { detail: err.code ?? 'unknown' });
    process.exit(4);
  });

  // 只监听 127.0.0.1（§10）
  server.listen(cfg.port, '127.0.0.1', () => {
    // Embedding 启动挂载：loadPersisted（损坏不阻启动）→ 对账 → 有界
    // 异步处理；默认关闭时零动作。
    const embStart = embeddingRuntime.start();
    if (embStart.started) {
      logger.log('info', 'embedding_started', { loadStatus: embStart.loadStatus });
    }
    loop.start();
    writeRunState(paths, {
      pid: runtime.pid,
      instanceId: runtime.instanceId,
      mode: settings.runMode,
      wakeLockRequested: settings.wakeLock,
      wakeLockAcquired: wakeLockHeld,
      startedAtMs: runtime.startedAtMs,
    });
    logger.log('info', 'started', {
      instanceId: runtime.instanceId,
      pid: runtime.pid,
      port: cfg.port,
      node: runtime.nodeVersion,
      sqlite: runtime.sqliteVersion,
      schema: migration.schemaVersion,
      migrationApplied: migration.applied,
      mode: settings.runMode,
      stage: STAGE,
      version: PRODUCT_VERSION,
    });
    process.stdout.write(
      `umcm core started instanceId=${runtime.instanceId} pid=${runtime.pid} port=${cfg.port} db=${dbId}\n`,
    );
  });

  const shutdown = (): void => { void shutdownOnce(); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main();
