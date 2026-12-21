import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { join, resolve } from 'node:path';
import { UmcmError } from '../contracts/errors';
import { DEFAULT_LOG_ROTATE, type RunMode } from './version';

export type Config = {
  dataRoot: string;
  host: '127.0.0.1';
  port: number;
  logLevel: 'info' | 'warn' | 'error';
};

export type Paths = {
  root: string;
  configFile: string;
  secretsFile: string;
  dbFile: string;
  blobsDir: string;
  logsDir: string;
  exportsDir: string;
  backupsDir: string;
  /** 稳定锁路径（权威）：位于数据根**之外**的兄弟文件，不随数据根切换（rename）而改变。 */
  lockFile: string;
  /** 旧版本锁路径（`<数据根>/umcm.lock`）：新入口同时持有，用于与旧版本进程互锁。 */
  legacyLockFile: string;
  /** 恢复切换的崩溃恢复日志（同样位于数据根之外，切换期间不随目录改名）。 */
  switchJournalFile: string;
  runStateFile: string;
  productVersionFile: string;
  schemaVersionFile: string;
};

export type Secrets = { adapterToken: string; ownerToken: string; /** H03：可信宿主入口凭据；仅在运维显式配置时存在，缺省即宿主签发入口不可用。 */ hostToken?: string };

/**
 * S5（D8）运行设置：全部来自 config.json，缺省即冻结规格候选值。
 * - runMode：resident（可后台常驻）/ manual（用户手动启停），仍是同一个 Core 实现。
 * - wakeLock：仅 resident 且用户显式选择时才申请 termux-wake-lock。
 * - releaseWakeLockOnStop：停止时是否释放本进程申请的唤醒锁（默认否，避免解除其他任务需要的锁）。
 * - logRotate：7 天或 20 MiB（§11.2 候选阈值），可配置。
 */
export type RuntimeSettings = {
  runMode: RunMode;
  wakeLock: boolean;
  releaseWakeLockOnStop: boolean;
  logRotate: { maxBytes: number; maxAgeMs: number };
};

export const DEFAULT_PORT = 8766;

export const DEFAULT_RUNTIME_SETTINGS: RuntimeSettings = {
  runMode: 'manual',
  wakeLock: false,
  releaseWakeLockOnStop: false,
  logRotate: { maxBytes: DEFAULT_LOG_ROTATE.maxBytes, maxAgeMs: DEFAULT_LOG_ROTATE.maxAgeMs },
};

export function resolveConfig(opts: { dataRoot?: string; port?: number } = {}): Config {
  const root = resolve(opts.dataRoot ?? process.env.UMCM_DATA_ROOT ?? join(process.cwd(), '.umcm-data'));
  const port = opts.port ?? (process.env.UMCM_PORT ? Number(process.env.UMCM_PORT) : DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UmcmError('INVALID_INPUT', '端口非法');
  }
  return { dataRoot: root, host: '127.0.0.1', port, logLevel: 'info' };
}

export function pathsOf(cfg: Config): Paths {
  return {
    root: cfg.dataRoot,
    configFile: join(cfg.dataRoot, 'config.json'),
    secretsFile: join(cfg.dataRoot, 'secrets.json'),
    dbFile: join(cfg.dataRoot, 'state', 'umcm.sqlite'),
    blobsDir: join(cfg.dataRoot, 'archive', 'blobs'),
    logsDir: join(cfg.dataRoot, 'logs'),
    exportsDir: join(cfg.dataRoot, 'exports'),
    backupsDir: join(cfg.dataRoot, 'backups'),
    // 实机首轮缺陷修复：Android 上硬链接返回 EACCES，无法再用「把锁文件硬链接进新数据根」
    // 的方式保证恢复切换期间的锁连续性。改为把权威锁放在数据根**之外**的稳定兄弟路径：
    // 恢复切换只 rename 数据根目录本身，锁路径与锁 inode 全程不变，因此不需要硬链接，
    // 也不需要复制锁文件（复制会得到不同 inode、失去同一把锁）。
    lockFile: `${cfg.dataRoot}.umcm.lock`,
    legacyLockFile: join(cfg.dataRoot, 'umcm.lock'),
    switchJournalFile: `${cfg.dataRoot}.umcm-switch.json`,
    runStateFile: join(cfg.dataRoot, 'state', 'run.json'),
    productVersionFile: join(cfg.dataRoot, 'state', 'product_version'),
    schemaVersionFile: join(cfg.dataRoot, 'state', 'schema_version'),
  };
}

export function ensureDirs(p: Paths): void {
  mkdirSync(p.root, { recursive: true });
  mkdirSync(join(p.root, 'state'), { recursive: true });
  mkdirSync(p.blobsDir, { recursive: true });
  mkdirSync(p.logsDir, { recursive: true });
  mkdirSync(p.exportsDir, { recursive: true });
  mkdirSync(p.backupsDir, { recursive: true });
}

/** X06: 原子写（tmp+rename，同目录），中断不留半截目标文件。 */
export function atomicWriteFileSync(file:string, content:string, mode=0o600):void{
  mkdirSync(dirname(file),{recursive:true});
  const tmp=`${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp,content,{mode});
  try{chmodSync(tmp,mode);}catch{}
  renameSync(tmp,file);
  try{chmodSync(file,mode);}catch{}
}
function backupCorrupt(file:string):string{
  const bak=`${file}.corrupt-${Date.now()}`;
  try{copyFileSync(file,bak); chmodSync(bak,0o600);}catch{}
  return bak;
}
/** 32 字节随机本地凭据；适配器 token 与所有者管理 token 分离（§10）。 */
export function loadOrCreateSecrets(p: Paths): Secrets {
  if (existsSync(p.secretsFile)) {
    let raw: Partial<Secrets>|null=null;
    try{ raw=JSON.parse(readFileSync(p.secretsFile,'utf8')) as Partial<Secrets>; }catch{ raw=null; }
    if(raw!==null && typeof raw.adapterToken==='string' && raw.adapterToken.length>0 && typeof raw.ownerToken==='string' && raw.ownerToken.length>0){
      return {adapterToken:raw.adapterToken,ownerToken:raw.ownerToken,...(typeof raw.hostToken==='string'&&raw.hostToken.length>0?{hostToken:raw.hostToken}:{})};
    }
    // X06: 损坏/不完整不静默轮换全部凭据：备份原文件，保留仍有效的 token，只补缺失项并告警。
    const bak=backupCorrupt(p.secretsFile);
    process.stderr.write(`警告: secrets.json 损坏或不完整，已备份到 ${bak}，保留有效凭据并补齐缺失项。\n`);
    const secrets:Secrets={
      adapterToken: typeof raw?.adapterToken==='string'&&raw.adapterToken.length>0?raw.adapterToken:randomBytes(32).toString('hex'),
      ownerToken: typeof raw?.ownerToken==='string'&&raw.ownerToken.length>0?raw.ownerToken:randomBytes(32).toString('hex'),
      ...(typeof raw?.hostToken==='string'&&raw.hostToken.length>0?{hostToken:raw.hostToken}:{}),
    };
    atomicWriteFileSync(p.secretsFile,JSON.stringify(secrets,null,2),0o600);
    return secrets;
  }
  const secrets:Secrets={adapterToken:randomBytes(32).toString('hex'),ownerToken:randomBytes(32).toString('hex')};
  atomicWriteFileSync(p.secretsFile,JSON.stringify(secrets,null,2),0o600);
  return secrets;
}

/** config.json 不含明文模型 Key（§1 目录约定）。已存在则不覆盖（重复安装幂等）。 */
export function writeConfigFile(p: Paths, cfg: Config): void {
  if (existsSync(p.configFile)) {
    try{ JSON.parse(readFileSync(p.configFile,'utf8')); return; }
    catch{ const bak=backupCorrupt(p.configFile); process.stderr.write(`警告: config.json 损坏，已备份到 ${bak} 并以默认配置重建，请按备份恢复设置。\n`); }
  }
  atomicWriteFileSync(
    p.configFile,
    JSON.stringify(
      {
        host: cfg.host,
        port: cfg.port,
        logLevel: cfg.logLevel,
        createdAtMs: Date.now(),
        runMode: DEFAULT_RUNTIME_SETTINGS.runMode,
        wakeLock: DEFAULT_RUNTIME_SETTINGS.wakeLock,
        releaseWakeLockOnStop: DEFAULT_RUNTIME_SETTINGS.releaseWakeLockOnStop,
        logRotate: { ...DEFAULT_RUNTIME_SETTINGS.logRotate },
        // S5-M3.2：可选 Embedding 默认关闭（零调用）；启用方式见 docs/embedding.md。
        // apiKey 只允许 apiKeyRef: "env:VAR_NAME"，明文禁止写入本文件。
        embedding: { enabled: false },
        // M4.1 协作式记忆管理默认关闭；所有者显式开启并限定 scopes/operations 后生效。
        collaborative: { enabled: false },
        // HF10-01 可选部署绑定：填实际 Adapter sourceId 后跨来源目标
        // 取证才 ready；留空=旧配置兼容（正常启动、旧路径），见
        // docs/source-bindings.md。空白/非法值不构成绑定且不阻启动。
        sourceBindings: {},
        observation: { enabled: false, recallEnabled: false, maintenanceBatchSize: 20 },
      },
      null,
      2,
    ),
    0o600,
  );
}

export function readConfigFile(p: Paths): Partial<Config> {
  if (!existsSync(p.configFile)) return {};
  try {
    return JSON.parse(readFileSync(p.configFile, 'utf8')) as Partial<Config>;
  } catch {
    return {};
  }
}

function positiveInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null;
}

/**
 * 读取 S5 运行设置；任何非法字段都退回默认值并如实记录在 warnings 中（不静默猜测）。
 */
export function loadRuntimeSettings(p: Paths): { settings: RuntimeSettings; warnings: string[] } {
  const settings: RuntimeSettings = {
    runMode: DEFAULT_RUNTIME_SETTINGS.runMode,
    wakeLock: DEFAULT_RUNTIME_SETTINGS.wakeLock,
    releaseWakeLockOnStop: DEFAULT_RUNTIME_SETTINGS.releaseWakeLockOnStop,
    logRotate: { ...DEFAULT_RUNTIME_SETTINGS.logRotate },
  };
  const warnings: string[] = [];
  if (!existsSync(p.configFile)) return { settings, warnings };
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(p.configFile, 'utf8')) as Record<string, unknown>;
  } catch {
    warnings.push('config.json 无法解析，运行设置使用默认值');
    return { settings, warnings };
  }
  if (raw.runMode !== undefined) {
    if (raw.runMode === 'resident' || raw.runMode === 'manual') settings.runMode = raw.runMode;
    else warnings.push(`runMode 非法（${String(raw.runMode)}），使用 manual`);
  }
  if (raw.wakeLock !== undefined) {
    if (typeof raw.wakeLock === 'boolean') settings.wakeLock = raw.wakeLock;
    else warnings.push('wakeLock 必须是布尔值，使用 false');
  }
  if (raw.releaseWakeLockOnStop !== undefined) {
    if (typeof raw.releaseWakeLockOnStop === 'boolean') settings.releaseWakeLockOnStop = raw.releaseWakeLockOnStop;
    else warnings.push('releaseWakeLockOnStop 必须是布尔值，使用 false');
  }
  if (raw.logRotate !== undefined && typeof raw.logRotate === 'object' && raw.logRotate !== null) {
    const lr = raw.logRotate as Record<string, unknown>;
    const maxBytes = positiveInt(lr.maxBytes);
    const maxAgeMs = positiveInt(lr.maxAgeMs);
    if (lr.maxBytes !== undefined && maxBytes === null) warnings.push('logRotate.maxBytes 非法，使用默认 20 MiB');
    if (lr.maxAgeMs !== undefined && maxAgeMs === null) warnings.push('logRotate.maxAgeMs 非法，使用默认 7 天');
    if (maxBytes !== null) settings.logRotate.maxBytes = maxBytes;
    if (maxAgeMs !== null) settings.logRotate.maxAgeMs = maxAgeMs;
  }
  if (settings.runMode === 'manual' && settings.wakeLock) {
    warnings.push('manual 模式不申请唤醒锁，wakeLock=true 已被忽略');
    settings.wakeLock = false;
  }
  return { settings, warnings };
}
