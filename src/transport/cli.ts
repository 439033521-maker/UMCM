import { spawn, spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { once } from 'node:events';
import { Writable } from 'node:stream';
import { closeSync, createReadStream, createWriteStream, fsyncSync, openSync, readdirSync, statSync } from 'node:fs';
import { rmSync } from 'node:fs';
import { chmodSync, existsSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DbAdapter } from '../core/db';
import { Store } from '../core/store';
import { BlobStore } from '../core/blobs';
import { migrate } from '../core/migrate';
import { runDoctor } from '../core/diagnostics';
import { eraseEvent } from '../core/erase';
import { flockArgv, holdsExclusiveLock, holdsExclusiveLocks, lockFilesOf, probeLocksFree, stableLockArgv } from '../runtime/lock';
import {
  ensureDirs,
  loadOrCreateSecrets,
  loadRuntimeSettings,
  pathsOf,
  resolveConfig,
  writeConfigFile,
  type Paths,
} from '../runtime/config';
import { readLogTail } from '../runtime/logger';
import {
  createBackup,
  describeBackup,
  readReviewState,
  recoverInterruptedSwitch,
  restoreBackup,
  reviewRefusalMessage,
  verifyBackup,
} from '../runtime/backup';
import { runPreflight } from '../runtime/preflight';
import { PRODUCT_VERSION, SPEC_VERSION, STAGE, versionInfo } from '../runtime/version';

const CLI_ENTRY = join(__dirname, '..', 'runtime', 'cli-main.js');

const USAGE = `umcm — UMCM V2.0 R2.1 S5 Core CLI

用法：umcm <命令> [选项]

运行
  init                     初始化数据根（目录、凭据、数据库）
  preflight                安装前自检（Node/node:sqlite/FTS5/flock/权限/空间/端口）
  start                    启动 Core（flock 持锁，幂等）
  stop                     停止已核实的本实例
  status                   运行状态摘要
  ops                      运维摘要（最近 ACK、覆盖缺口、提取、RAM 工具/反馈、错误码）
  logs                     读取运行日志尾部（不含正文与凭据）
  doctor                   自检（在线走所有者接口，离线走独占锁）
  mode                     查看/设置 resident|manual 运行模式与唤醒锁选项

数据
  register-source          注册适配器来源
  checkpoint               查询会话游标与覆盖
  search                   历史精确检索
  read                     原文回读（text/raw/context）
  export                   导出事件 JSONL（所有者）
  coverage                 显式设置会话覆盖（所有者）
  erase-event              物理删除单个事件（所有者，离线独占锁）

备份 / 迁移
  adapter-token           只导出适配器 token 到文件（0600；--out <file>；绝不导出所有者 token）
  backup                   离线完整备份（需 Core 已停止；--out <dir> [--include-secrets] [--force] [--stop]）
  restore                  校验并恢复到独立新目录（--from <dir> [--into <dir>] --confirm [--switch]）
  import                   从 export 的 JSONL 导回事件（--file <jsonl>）

记忆 / 项目 / 任务（S2）
  memory                   记忆命令组：memory search|update|controls
  memory-search            记忆检索（默认 active + auto_recall）
  memory-update            显式 create/revise/forget/release（--body <json 文件>）
  memory-controls          遗忘控制列表（所有者，不含被删正文）
  control-scope-expansions 歧义控制的保守作用域扩展列表（所有者）
  control-resolve-scope    所有者确认歧义控制的确切作用域（--control/--scope/--scope-id）
  project-list             项目列表与绑定会话
  project-update           项目 create/update/bind/archive（所有者）
  task-list                任务列表（--project/--state）
  task-get                 单个任务（--id）
  task-update              任务 create/update（--body <json 文件>）
  recall                   生成召回计划（--body <json 文件>，只读）

实体身份（M3.2，所有者）
  entity-list              实体列表（--scope/--scope-id/--status/--query）
  entity-create            新建实体（--body <json 文件>）
  entity-alias-add         登记别名（--body <json 文件>）
  entity-pending           待确认别名/实体列表
  entity-alias-confirm     确认待确认别名（--id <aliasId>）
  entity-alias-reject      拒绝待确认别名（--id <aliasId>）
  entity-alias-revoke      撤销别名（--id <aliasId>）
  entity-confirm           确认待确认实体（--id <entityId>）
  entity-reject            拒绝待确认实体（--id <entityId>）
  entity-revoke            撤销实体（--id <entityId>）
  entity-rename            实体改名（--id <entityId> --name <新规范名>）
  entity-resolve           消歧（--name <名> 或 --text <文本>，--scope/--scope-id）
  entity-terms             检索扩展候选词（--scope/--scope-id）
  entity-conflicts         实体冲突列表（--status）
  entity-diagnose          冲突诊断（--scope/--scope-id）
  entity-backfill          回填候选（--body <json 文件> 或 --batch-size/--max-memories/--run-id）
  entity-history           实体历史（--id <entityId>）
  entity-sources           实体来源（--id <entityId>）

提取（S2）
  extract-runs             提取运行记录（所有者）
  extract-retry            人工重试事件提取（所有者，--event-ids 1,2）
  extract-worker           提取 worker 状态（所有者）
  usage                    用量记录列表（所有者）
  usage-summary            按逻辑请求汇总用量（所有者；物理与聚合不相加）

通用选项
  --data-root <dir>        数据根（默认 $UMCM_DATA_ROOT 或 ./.umcm-data）
  --port <n>               端口（默认 8766）
  --json                   输出原始 JSON
`;

type Opts = { dataRoot?: string; port?: number; json: boolean; flags: Record<string, string | boolean> };

function parseOpts(argv: string[]): Opts {
  const opts: Opts = { json: false, flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') {
      opts.json = true;
      continue;
    }
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        opts.flags[a.slice(2)] = true;
      } else {
        opts.flags[a.slice(2)] = next;
        i += 1;
      }
      continue;
    }
    opts.flags[a] = true;
  }
  if (typeof opts.flags['data-root'] === 'string') opts.dataRoot = opts.flags['data-root'];
  if (typeof opts.flags.port === 'string') opts.port = Number(opts.flags.port);
  return opts;
}

function flagStr(opts: Opts, name: string): string | undefined {
  const v = opts.flags[name];
  return typeof v === 'string' ? v : undefined;
}

function flagBool(opts: Opts, name: string): boolean {
  return opts.flags[name] === true || opts.flags[name] === 'true';
}

function out(opts: Opts, data: unknown, human: string): void {
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else {
    process.stdout.write(`${human}\n`);
  }
}


type StreamExportResult = {
  status: number;
  lines: number;
  complete: boolean;
  expected: number | null;
  errorText: string;
};

/**
 * R06：流式请求导出接口并校验完成 trailer。
 * 服务端只有在全部批次写完且连接正常关闭时才发送 `x-umcm-export-complete: 1`；
 * 缺少该 trailer 或行数与 trailer 不一致，一律判定为不完整导出。
 */
const ACTIVE_EXPORT_TEMPS = new Set<string>();
let exportSignalHandlersInstalled = false;

function installExportSignalCleanup(): void {
  if (exportSignalHandlersInstalled) return;
  exportSignalHandlersInstalled = true;
  const cleanup = (code: number): void => {
    for (const temp of ACTIVE_EXPORT_TEMPS) {
      try { rmSync(temp, { force: true }); } catch { /* 清理失败不掩盖原退出原因 */ }
    }
    ACTIVE_EXPORT_TEMPS.clear();
    process.exit(code);
  };
  process.once('SIGINT', () => cleanup(130));
  process.once('SIGTERM', () => cleanup(143));
}

function cleanupStaleExportTemps(outPath: string): void {
  // E02：只清理同目录、同目标名且超过 24 小时的遗留临时文件；
  // 不触碰其他目标或仍可能在运行的短时导出。
  const dir = dirname(resolve(outPath));
  const prefix = `.${resolve(outPath).slice(dir.length + 1)}.umcm-`;
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const candidate = join(dir, name);
    try {
      if (statSync(candidate).mtimeMs < cutoff) rmSync(candidate, { force: true });
    } catch { /* 并发清理或文件已消失 */ }
  }
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function openAtomicExport(outPath: string): Promise<{
  sink: Writable;
  commit: () => Promise<{ sha256: string; bytes: number }>;
  abort: () => void;
}> {
  installExportSignalCleanup();
  cleanupStaleExportTemps(outPath);
  const absolute = resolve(outPath);
  const temp = join(dirname(absolute), `.${absolute.slice(dirname(absolute).length + 1)}.umcm-${randomUUID()}.tmp`);
  const fd = openSync(temp, 'wx');
  let fdOpen = true;
  const file = createWriteStream(temp, { fd, autoClose: false });
  const hash = createHash('sha256');
  let bytes = 0;
  let fileError: Error | null = null;
  file.on('error', (err) => { fileError = err; });
  ACTIVE_EXPORT_TEMPS.add(temp);
  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      if (fileError !== null) { callback(fileError); return; }
      hash.update(chunk);
      bytes += chunk.byteLength;
      if (file.write(chunk)) { callback(); return; }
      const onDrain = (): void => { file.off('error', onError); callback(); };
      const onError = (err: Error): void => { file.off('drain', onDrain); callback(err); };
      file.once('drain', onDrain);
      file.once('error', onError);
    },
    final(callback) {
      file.end((err?: Error | null) => callback(err ?? fileError ?? undefined));
    },
  });
  const abort = (): void => {
    try { sink.destroy(); } catch { /* 已销毁 */ }
    try { file.destroy(); } catch { /* 已销毁 */ }
    if (fdOpen) {
      try { closeSync(fd); } catch { /* 已关闭 */ }
      fdOpen = false;
    }
    try { rmSync(temp, { force: true }); } catch { /* 清理失败由调用方继续报告 */ }
    ACTIVE_EXPORT_TEMPS.delete(temp);
  };
  const commit = async (): Promise<{ sha256: string; bytes: number }> => {
    try {
      await new Promise<void>((resolveDone, rejectDone) => {
        sink.once('error', rejectDone);
        sink.end(() => { sink.off('error', rejectDone); resolveDone(); });
      });
      if (fileError !== null) throw fileError;
      fsyncSync(fd);
      closeSync(fd);
      fdOpen = false;
      const writtenHash = hash.digest('hex');
      // 独立重读校验，不信任写入期间维护的哈希状态。
      const rereadHash = await sha256File(temp);
      if (rereadHash !== writtenHash) throw new Error('导出临时文件 SHA-256 复核失败');
      renameSync(temp, absolute);
      ACTIVE_EXPORT_TEMPS.delete(temp);
      try {
        const dirFd = openSync(dirname(absolute), 'r');
        try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      } catch { /* 目录 fsync 在部分文件系统不可用；文件本身已 fsync */ }
      return { sha256: rereadHash, bytes };
    } catch (err) {
      abort();
      throw err;
    }
  };
  return { sink, commit, abort };
}

async function streamExport(
  base: string,
  token: string,
  body: unknown,
  sink: NodeJS.WritableStream | null,
): Promise<StreamExportResult> {
  const url = new URL(`${base}/v1/admin/export`);
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  const ERROR_BODY_LIMIT = 64 * 1024;
  return await new Promise<StreamExportResult>((resolveDone, rejectDone) => {
    let settled = false;
    const finish = (result: StreamExportResult): void => {
      if (settled) return;
      settled = true;
      resolveDone(result);
    };
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      rejectDone(err instanceof Error ? err : new Error(String(err)));
    };
    const req = httpRequest(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          'content-length': String(payload.byteLength),
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        void (async () => {
          res.setEncoding('utf8');
          if (status !== 200) {
            // E01：失败响应也只保留有界诊断正文，禁止无上限累积。
            let errorText = '';
            for await (const chunk of res) {
              const text = chunk as string;
              if (errorText.length < ERROR_BODY_LIMIT) errorText += text.slice(0, ERROR_BODY_LIMIT - errorText.length);
            }
            finish({ status, lines: 0, complete: false, expected: null, errorText });
            return;
          }
          let lines = 0;
          let tail = '';
          const target = sink ?? process.stdout;
          for await (const chunk of res) {
            const text = chunk as string;
            // E01：成功响应绝不拼成完整字符串；逐块写入并等待下游背压。
            if (!target.write(text)) await once(target, 'drain');
            const buf = tail + text;
            let count = 0;
            let start = 0;
            for (;;) {
              const nl = buf.indexOf('\n', start);
              if (nl === -1) break;
              if (nl > start) count += 1;
              start = nl + 1;
            }
            tail = buf.slice(start);
            lines += count;
          }
          if (tail.length > 0) lines += 1;
          const trailers = res.trailers;
          const completeFlag = trailers['x-umcm-export-complete'];
          const countRaw = trailers['x-umcm-export-count'];
          const expected = typeof countRaw === 'string' && countRaw.length > 0 ? Number(countRaw) : null;
          const complete = completeFlag === '1' && expected !== null && Number.isFinite(expected) && expected === lines;
          finish({ status, lines, complete, expected, errorText: '' });
        })().catch(fail);
      },
    );
    req.on('error', fail);
    req.end(payload);
  });
}

async function httpJson(
  base: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text.length > 0 ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}

async function serverHealth(base: string): Promise<{ instanceId: string; apiVersion: number } | null> {
  try {
    const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const body = (await res.json()) as { instanceId: string; apiVersion: number };
    return body;
  } catch {
    return null;
  }
}

function openOffline(opts: Opts): {
  db: DbAdapter;
  store: Store;
  blobs: BlobStore;
  pragmas: Record<string, string | number>;
  sqlSha256: string;
} {
  const cfg = resolveConfig({ dataRoot: opts.dataRoot, port: opts.port });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const db = new DbAdapter(paths.dbFile);
  const pragmas = db.applyPragmas();
  const migration = migrate(db, join(__dirname, '..', '..', '..', 'migrations'));
  const store = new Store(db);
  const blobs = new BlobStore(db, store, paths.blobsDir);
  blobs.ensureDirs();
  return { db, store, blobs, pragmas, sqlSha256: migration.sqlSha256 };
}


/** S2 命令的 JSON 请求体：--body <文件>、--json-body '<json>' 或空对象。 */
function bodyFrom(opts: Opts): Record<string, unknown> {
  const file = flagStr(opts, 'body');
  if (file !== undefined) return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
  const inline = flagStr(opts, 'json-body');
  if (inline !== undefined) return JSON.parse(inline) as Record<string, unknown>;
  return {};
}

/**
 * 内部离线命令的独占锁守卫：必须**同时**持有旧锁与稳定锁（均由本进程以 WRITE 方式持有），
 * 否则拒绝执行（退出码 5），不写任何数据。
 */
function offlineLockGuard(paths: Paths): number | null {
  if (!holdsExclusiveLocks(lockFilesOf(paths))) {
    process.stderr.write(
      '内部命令必须在本进程同时持有的两把独占文件锁下运行' +
        `（旧锁 ${paths.legacyLockFile} 与稳定锁 ${paths.lockFile}，` +
        '由 umcm backup / restore / doctor / erase-event / init / mode 通过嵌套 flock 启动）；拒绝执行。\n',
    );
    return 5;
  }
  return null;
}

/** 恢复切换崩溃恢复：必须在持锁状态下执行；无法自动恢复时拒绝并要求人工介入（退出码 10）。 */
function switchRecoveryGuard(paths: Paths): number | null {
  try {
    const rec = recoverInterruptedSwitch(paths.root);
    if (rec.action !== 'none') {
      process.stderr.write(`检测到中断的恢复切换并已自动处理：${rec.detail}\n`);
    }
    return null;
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    return 10;
  }
}

/**
 * N01/N02：写入型公共入口的**两阶段加锁**。
 *
 *   第一阶段只在稳定锁（`<数据根>.umcm.lock`，位于数据根之外，始终可建立）下运行 `offline-prepare`：
 *     - 先做恢复切换崩溃恢复协调——此时数据根可能不存在，**绝不提前创建**；
 *     - 协调完成后才按需创建数据根目录（`--ensure-dirs`），或要求数据根必须已存在（`--require-root`）。
 *   第二阶段在（旧锁 + 稳定锁）下运行真正的内部命令；内部命令用 fdinfo 证明本进程确实持锁。
 *
 * 旧锁 `<数据根>/umcm.lock` 位于数据根内，必须等数据根存在后才能建立——这正是 N02 反例中
 * 「公共 CLI 先建空目录、恢复程序误判切换完成」的根因，因此第一阶段必须在任何建目录动作之前。
 */
function runWithPrepare(
  paths: Paths,
  internal: string,
  argv: string[],
  opts: { ensureDirs?: boolean; requireRoot?: boolean } = {},
): number {
  const lockFiles = lockFilesOf(paths);
  const prepareArgs = [process.execPath, CLI_ENTRY, 'offline-prepare', ...argv.slice(1)];
  if (opts.ensureDirs === true) prepareArgs.push('--ensure-dirs');
  if (opts.requireRoot === true) prepareArgs.push('--require-root');
  const prep = spawnSync('flock', stableLockArgv(paths.lockFile, prepareArgs), { encoding: 'utf8' });
  process.stdout.write(prep.stdout ?? '');
  process.stderr.write(prep.stderr ?? '');
  if (prep.status !== 0) return prep.status ?? 1;
  const r = spawnSync('flock', flockArgv(lockFiles, [process.execPath, CLI_ENTRY, internal, ...argv.slice(1)]), {
    encoding: 'utf8',
  });
  process.stdout.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  return r.status ?? 1;
}

export async function runCli(argv: string[]): Promise<number> {
  const command = argv[0];
  if (command === undefined || command === 'help' || command === '--help') {
    process.stdout.write(USAGE);
    return 0;
  }
  const opts = parseOpts(argv.slice(1));
  const cfg = resolveConfig({ dataRoot: opts.dataRoot, port: opts.port });
  const paths = pathsOf(cfg);
  const lockFiles = lockFilesOf(paths);
  const base = `http://127.0.0.1:${cfg.port}`;

  const requireSecrets = (): { adapterToken: string; ownerToken: string } => {
    if (!existsSync(paths.secretsFile)) {
      throw new Error('数据根尚未初始化，请先执行 umcm init');
    }
    return loadOrCreateSecrets(paths);
  };

  switch (command) {
    case 'version': {
      const v = versionInfo();
      out(opts, v, `umcm ${v.spec} ${v.stage} (${v.version}) node=${v.node}`);
      return 0;
    }

    case 'preflight': {
      const report = await runPreflight({ dataRoot: paths.root, port: cfg.port });
      const lines = report.checks.map((c) => `${c.ok ? 'PASS' : c.blocking ? 'FAIL' : 'WARN'} ${c.name} — ${c.detail}`);
      out(opts, report, `${lines.join('\n')}\n总体：${report.ok ? 'OK' : '有阻断项'}`);
      return report.ok ? 0 : 2;
    }

    case 'mode': {
      const set = flagStr(opts, 'set');
      const wakeArg = flagStr(opts, 'wake-lock');
      const releaseArg = flagStr(opts, 'release-wake-lock-on-stop');
      const current = loadRuntimeSettings(paths);
      if (set === undefined && wakeArg === undefined && releaseArg === undefined) {
        out(
          opts,
          current.settings,
          `runMode=${current.settings.runMode} wakeLock=${current.settings.wakeLock} ` +
            `releaseWakeLockOnStop=${current.settings.releaseWakeLockOnStop} ` +
            `logRotate=${current.settings.logRotate.maxBytes}B/${current.settings.logRotate.maxAgeMs}ms`,
        );
        return 0;
      }
      if (set !== undefined && set !== 'resident' && set !== 'manual') {
        throw new Error('--set 只能是 resident 或 manual');
      }
      // 第二轮审计：mode 写 config.json 属于可离线写入入口，必须在独占锁下执行；
      // N02：恢复协调先于任何目录创建，且数据根必须已存在。
      return runWithPrepare(paths, 'offline-mode', argv, { requireRoot: true });
    }

    case 'offline-mode': {
      const set = flagStr(opts, 'set');
      const wakeArg = flagStr(opts, 'wake-lock');
      const releaseArg = flagStr(opts, 'release-wake-lock-on-stop');
      if (set === undefined && wakeArg === undefined && releaseArg === undefined) {
        const current = loadRuntimeSettings(paths);
        out(opts, current.settings, `runMode=${current.settings.runMode} wakeLock=${current.settings.wakeLock}`);
        return 0;
      }
      const guard = offlineLockGuard(paths);
      if (guard !== null) return guard;
      const recovery = switchRecoveryGuard(paths);
      if (recovery !== null) return recovery;
      if (set !== undefined && set !== 'resident' && set !== 'manual') {
        throw new Error('--set 只能是 resident 或 manual');
      }
      let raw: Record<string, unknown> = {};
      if (existsSync(paths.configFile)) {
        raw = JSON.parse(readFileSync(paths.configFile, 'utf8')) as Record<string, unknown>;
      }
      // P1-04：只给 --wake-lock / --release-wake-lock-on-stop 时也必须真正保存。
      if (set !== undefined) raw.runMode = set;
      if (wakeArg !== undefined) {
        if (wakeArg !== 'on' && wakeArg !== 'off') throw new Error('--wake-lock 只能是 on 或 off');
        raw.wakeLock = wakeArg === 'on';
      }
      if (releaseArg !== undefined) {
        if (releaseArg !== 'on' && releaseArg !== 'off') {
          throw new Error('--release-wake-lock-on-stop 只能是 on 或 off');
        }
        raw.releaseWakeLockOnStop = releaseArg === 'on';
      }
      if (set === 'manual') raw.wakeLock = false;
      writeFileSync(paths.configFile, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
      const after = loadRuntimeSettings(paths);
      out(opts, after.settings, `已更新：runMode=${after.settings.runMode} wakeLock=${after.settings.wakeLock}`);
      for (const w of after.warnings) process.stderr.write(`警告：${w}\n`);
      return 0;
    }

    case 'logs': {
      const lines = Number(flagStr(opts, 'lines') ?? '200');
      const tail = readLogTail(paths.logsDir, Number.isSafeInteger(lines) && lines > 0 ? lines : 200);
      if (opts.json) {
        out(opts, tail, '');
        return 0;
      }
      process.stdout.write(`${tail.lines.join('\n')}\n`);
      if (tail.rotated.length > 0) process.stderr.write(`已轮转文件：${tail.rotated.join(', ')}\n`);
      if (tail.truncated) process.stderr.write('（仅显示尾部若干行）\n');
      return 0;
    }

    case 'ops': {
      const secrets = requireSecrets();
      if ((await serverHealth(base)) === null) {
        process.stderr.write('Core 未运行；ops 需要运行中的实例（离线自检请用 umcm doctor）。\n');
        return 5;
      }
      const r = await httpJson(base, secrets.ownerToken, 'GET', '/v1/admin/ops');
      if (r.status !== 200) {
        process.stderr.write(`ops 失败：${JSON.stringify(r.json)}\n`);
        return 1;
      }
      const d = r.json.data;
      out(
        opts,
        d,
        [
          `instance=${d.instance.instanceId} pid=${d.instance.pid} version=${d.instance.version} uptimeMs=${d.instance.uptimeMs}`,
          `mode=${d.run.mode} wakeLockRequested=${d.run.wakeLockRequested} wakeLockHeld=${String(d.run.wakeLockHeld)}`,
          `dataRoot=${d.storage.dataRoot} db=${d.storage.dbBytes}B wal=${d.storage.walBytes}B archive=${d.storage.archiveBytes}B`,
          `ack.lastEventMs=${String(d.ack.lastEventMs)} conversations=${d.ack.conversations} coverage=${JSON.stringify(d.ack.coverage)} gaps=${d.ack.coverageGaps.total}`,
          `extract worker=${d.extract.workerState} queue=${JSON.stringify(d.extract.queue)} lastSuccessMs=${String(d.extract.lastSuccessMs)}`,
          `usage rows=${d.usage.rows} unknownCostRows=${d.usage.unknownCostRows} partial=${d.usage.partialCostRows}`,
          `unresolvedConflicts=${d.unresolvedConflicts} lastErrorCode=${String(d.errors.lastErrorCode)}`,
          `ram.requests=${d.ram.requests.total} errors=${d.ram.requests.errors} p95=${String(d.ram.requests.latency.p95Ms)}ms（${d.ram.note}）`,
        ].join('\n'),
      );
      return 0;
    }

    case 'adapter-token': {
      // G08：宿主插件只允许拿到适配器 token；所有者 token 与完整 secrets.json 绝不导出，
      // 也不在标准输出、日志或报告中回显 token 本身（只给指纹）。
      const target = flagStr(opts, 'out');
      if (target === undefined || target.length === 0) {
        process.stderr.write('需要 --out <文件路径>\n');
        return 2;
      }
      const secrets = requireSecrets();
      const abs = resolve(target);
      const dir = dirname(abs);
      if (!existsSync(dir)) {
        process.stderr.write(`目录不存在：${dir}\n`);
        return 2;
      }
      // 必须用 lstat：existsSync 会跟随符号链接，指向不存在目标的链接会被误判为「路径空闲」。
      let existing: ReturnType<typeof lstatSync> | null = null;
      try {
        existing = lstatSync(abs);
      } catch {
        existing = null;
      }
      if (existing !== null && !existing.isFile()) {
        process.stderr.write('目标不是普通文件（拒绝写入符号链接、目录或设备）\n');
        return 2;
      }
      const tmp = `${abs}.tmp-${process.pid}`;
      writeFileSync(tmp, `${secrets.adapterToken}\n`, { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, abs);
      chmodSync(abs, 0o600);
      const fingerprint = createHash('sha256').update(secrets.adapterToken).digest('hex').slice(0, 12);
      out(
        opts,
        { path: abs, mode: '0600', tokenFingerprint: fingerprint, ownerTokenExported: false },
        `已导出适配器 token 到 ${abs}（0600，指纹 ${fingerprint}）；所有者 token 未导出。`,
      );
      return 0;
    }

    case 'init': {
      // 第三轮独立验收：init 不得静默解除待审核状态（既不启动也不改动 restore-report.json）。
      const review = readReviewState(paths.root);
      if (review.reviewRequired) {
        process.stderr.write(`${reviewRefusalMessage(review)}\n`);
        return 9;
      }
      // N02：公共 init **不得**在恢复协调之前创建数据根——否则中断的切换会被误判为「已完成」。
      // 两阶段加锁：先在稳定锁下做恢复协调并按需建目录，再在两把锁下初始化。
      return runWithPrepare(paths, 'offline-init', argv, { ensureDirs: true });
    }

    case 'offline-init': {
      // 第三轮独立验收：直接调用内部入口同样不得解除待审核状态。
      const review = readReviewState(paths.root);
      if (review.reviewRequired) {
        process.stderr.write(`${reviewRefusalMessage(review)}\n`);
        return 9;
      }
      const guard = offlineLockGuard(paths);
      if (guard !== null) return guard;
      const recovery = switchRecoveryGuard(paths);
      if (recovery !== null) return recovery;
      ensureDirs(paths);
      writeConfigFile(paths, cfg);
      const secrets = loadOrCreateSecrets(paths);
      const { db, store } = openOffline(opts);
      const dbId = store.dbId();
      writeFileSync(join(paths.root, 'state', 'db_id'), dbId, { mode: 0o600 });
      writeFileSync(paths.schemaVersionFile, store.meta('schema_version') ?? 'unknown', { mode: 0o600 });
      writeFileSync(paths.productVersionFile, PRODUCT_VERSION, { mode: 0o600 });
      db.close();
      out(
        opts,
        { dataRoot: paths.root, dbId, adapterTokenSet: true, ownerTokenSet: true },
        `已初始化数据根 ${paths.root}\n凭据文件：${paths.secretsFile}（0600，适配器与所有者 token 分离）`,
      );
      void secrets;
      return 0;
    }

    case 'start': {
      // 第三轮独立验收：待审核恢复副本（reviewRequired=true）不得作为运行数据根启动。
      const review = readReviewState(paths.root);
      if (review.reviewRequired) {
        process.stderr.write(`${reviewRefusalMessage(review)}\n`);
        return 9;
      }
      // 端口上已有实例时先判定是否本实例（只读，不建目录、不取锁）。
      const health = await serverHealth(base);
      if (health !== null) {
        const local = existsSync(paths.secretsFile)
          ? (JSON.parse(readFileSync(paths.secretsFile, 'utf8')) as { adapterToken: string; ownerToken: string })
          : null;
        if (local !== null) {
          const st = await httpJson(base, local.adapterToken, 'GET', '/v1/status');
          // A18：只有「本 token 鉴权成功 + HTTP 成功 + 同一数据根 + 同一实例身份」全部成立才可判定为已在运行；
          // status 非成功或身份不符一律按「端口被其他实例占用」拒绝，不谎报 started。
          const sameDb =
            st.status === 200 &&
            st.json?.ok === true &&
            st.json.data?.dbId === readDbId(paths.root) &&
            st.json.data?.instanceId === health.instanceId;
          if (sameDb) {
            out(opts, { alreadyRunning: true, instanceId: health.instanceId }, `已在运行：instanceId=${health.instanceId}`);
            return 0;
          }
        }
        process.stderr.write('端口已被其他 Core 实例或进程占用，拒绝启动（不杀陌生进程）。\n');
        return 4;
      }
      // N02：恢复协调必须先于创建数据根；第一阶段在稳定锁下完成协调并按需建目录。
      const prepArgs = [process.execPath, CLI_ENTRY, 'offline-prepare', ...argv.slice(1), '--ensure-dirs'];
      const prep = spawnSync('flock', stableLockArgv(paths.lockFile, prepArgs), { encoding: 'utf8' });
      process.stdout.write(prep.stdout ?? '');
      process.stderr.write(prep.stderr ?? '');
      if (prep.status !== 0) return prep.status ?? 5;
      const secrets = requireSecrets();
      const entry = join(__dirname, '..', 'runtime', 'main.js');
      const child = spawn(
        'flock',
        flockArgv(lockFiles, [process.execPath, entry, '--data-root', paths.root, '--port', String(cfg.port)]),
        { detached: true, stdio: 'ignore' },
      );
      child.unref();
      for (let i = 0; i < 100; i += 1) {
        await new Promise((r) => setTimeout(r, 100));
        const h = await serverHealth(base);
        if (h !== null) {
          const st = await httpJson(base, secrets.adapterToken, 'GET', '/v1/status');
          if (st.json?.ok === true && st.json.data.dbId !== readDbId(paths.root)) {
            process.stderr.write('端口上运行的实例数据根不匹配，拒绝继续。\n');
            return 4;
          }
          out(
            opts,
            { started: true, instanceId: h.instanceId, pid: st.json?.data?.pid, port: cfg.port },
            `已启动 instanceId=${h.instanceId} port=${cfg.port}`,
          );
          return 0;
        }
      }
      process.stderr.write('启动超时，未确认实例就绪。\n');
      return 6;
    }

    case 'stop': {
      const secrets = requireSecrets();
      const health = await serverHealth(base);
      if (health === null) {
        out(opts, { stopped: false, reason: 'not_running' }, '未检测到运行中的 Core');
        return 0;
      }
      const r = await httpJson(base, secrets.ownerToken, 'POST', '/v1/admin/stop', {
        instanceId: health.instanceId,
      });
      if (r.status !== 200) {
        process.stderr.write(`停止失败：${JSON.stringify(r.json)}\n`);
        return 1;
      }
      for (let i = 0; i < 50; i += 1) {
        await new Promise((res) => setTimeout(res, 100));
        if ((await serverHealth(base)) === null) {
          out(opts, { stopped: true, instanceId: health.instanceId }, `已停止 instanceId=${health.instanceId}`);
          return 0;
        }
      }
      process.stderr.write('停止请求已接受，但实例仍在响应。\n');
      return 7;
    }

    case 'status': {
      const secrets = requireSecrets();
      const r = await httpJson(base, secrets.adapterToken, 'GET', '/v1/status');
      if (r.status !== 200) {
        process.stderr.write(`无法获取状态：${JSON.stringify(r.json)}\n`);
        return 1;
      }
      const d = r.json.data;
      out(
        opts,
        d,
        [
          `instanceId=${d.instanceId} pid=${d.pid} ready=${d.ready}`,
          `node=${d.nodeVersion} sqlite=${d.sqliteVersion} platform=${d.platform}/${d.arch}`,
          `schema=${d.schemaVersion} memoryRevision=${d.memoryRevision} workerState=${d.workerState}`,
          `未决冲突=${d.unresolvedConflicts} 提取队列=${JSON.stringify(d.extractQueue)}`,
          `存储 db=${d.storage.dbBytes}B wal=${d.storage.walBytes}B blobs=${d.storage.blobCount}/${d.storage.blobBytes}B`,
        ].join('\n'),
      );
      return 0;
    }

    case 'doctor': {
      const secrets = requireSecrets();
      if ((await serverHealth(base)) !== null) {
        const r = await httpJson(base, secrets.ownerToken, 'POST', '/v1/admin/doctor', {});
        if (r.status !== 200) {
          process.stderr.write(`doctor 失败：${JSON.stringify(r.json)}\n`);
          return 1;
        }
        printDoctor(opts, r.json.data);
        return r.json.data.ok ? 0 : 2;
      }
      return runWithPrepare(paths, 'offline-doctor', argv, { requireRoot: true });
    }

    case 'offline-prepare': {
      // N02 第一阶段：只允许在**稳定锁**（数据根之外）的独占持有下运行。
      if (!holdsExclusiveLock(paths.lockFile)) {
        process.stderr.write(
          `第一阶段必须在稳定锁 ${paths.lockFile} 的独占持有下运行（由公共入口通过 flock 启动）；拒绝执行。\n`,
        );
        return 5;
      }
      // 恢复协调必须发生在创建数据根、写入配置、生成凭据、初始化数据库之前。
      const recovery = switchRecoveryGuard(paths);
      if (recovery !== null) return recovery;
      if (flagBool(opts, 'require-root') && !existsSync(paths.root)) {
        process.stderr.write(`数据根 ${paths.root} 不存在（也没有待恢复的切换日志）；请先执行 umcm init。\n`);
        return 1;
      }
      if (flagBool(opts, 'ensure-dirs')) ensureDirs(paths);
      return 0;
    }

    case 'offline-recover': {
      const guard = offlineLockGuard(paths);
      if (guard !== null) return guard;
      const recovery = switchRecoveryGuard(paths);
      if (recovery !== null) return recovery;
      out(opts, { ok: true }, '没有中断的恢复切换，或已处理完毕');
      return 0;
    }

    case 'offline-doctor': {
      const guard = offlineLockGuard(paths);
      if (guard !== null) return guard;
      const recovery = switchRecoveryGuard(paths);
      if (recovery !== null) return recovery;
      const { db, store, blobs, pragmas, sqlSha256 } = openOffline(opts);
      // 已由 offlineLockGuard 证明本进程自身持有独占 flock。
      const lockHeld = true;
      const report = runDoctor(db, store, blobs, pragmas, sqlSha256, lockHeld);
      db.close();
      printDoctor(opts, report);
      return report.ok ? 0 : 2;
    }

    case 'register-source': {
      const secrets = requireSecrets();
      const sourceId = flagStr(opts, 'source-id');
      const host = flagStr(opts, 'host');
      const profile = flagStr(opts, 'profile');
      if (sourceId === undefined || host === undefined || profile === undefined) {
        throw new Error('需要 --source-id --host --profile');
      }
      const r = await httpJson(base, secrets.adapterToken, 'POST', '/v1/sources/register', {
        sourceId,
        host,
        profile,
        version: flagStr(opts, 'version'),
      });
      out(opts, r.json, JSON.stringify(r.json));
      return r.status === 200 ? 0 : 1;
    }

    case 'checkpoint': {
      const secrets = requireSecrets();
      const sourceId = flagStr(opts, 'source-id');
      const conversationId = flagStr(opts, 'conversation-id');
      if (sourceId === undefined || conversationId === undefined) {
        throw new Error('需要 --source-id --conversation-id');
      }
      const r = await httpJson(
        base,
        secrets.adapterToken,
        'GET',
        `/v1/events/checkpoint?sourceId=${encodeURIComponent(sourceId)}&conversationId=${encodeURIComponent(conversationId)}`,
      );
      out(opts, r.json, JSON.stringify(r.json));
      return r.status === 200 ? 0 : 1;
    }

    case 'search': {
      const secrets = requireSecrets();
      const query = flagStr(opts, 'query');
      if (query === undefined) throw new Error('需要 --query');
      const filters: Record<string, unknown> = {};
      for (const [flag, key] of [
        ['source-id', 'sourceId'],
        ['conversation-id', 'conversationId'],
        ['project-id', 'projectId'],
        ['actor', 'actor'],
        ['kind', 'kind'],
      ] as const) {
        const v = flagStr(opts, flag);
        if (v !== undefined) filters[key] = v;
      }
      const body: Record<string, unknown> = { query };
      if (Object.keys(filters).length > 0) body.filters = filters;
      const limit = flagStr(opts, 'limit');
      if (limit !== undefined) body.limit = Number(limit);
      const cursor = flagStr(opts, 'cursor');
      if (cursor !== undefined) body.cursor = cursor;
      if (flagBool(opts, 'include-tools')) body.includeTools = true;
      if (flagBool(opts, 'audit')) body.audit = true;
      const token = flagBool(opts, 'audit') ? secrets.ownerToken : secrets.adapterToken;
      const r = await httpJson(base, token, 'POST', '/v1/history/search', body);
      if (r.status !== 200) {
        process.stderr.write(`${JSON.stringify(r.json)}\n`);
        return 1;
      }
      const d = r.json.data;
      const lines = d.items.map(
        (i: any) =>
          `[${i.eventRef.eventId}] ${i.actor}/${i.kind} ${i.occurredAtMs ?? '-'} :: ${String(i.excerpt).replace(/\n/g, ' ')}`,
      );
      out(opts, d, `${lines.join('\n')}\n共 ${d.items.length} 条，coverage=${d.coverage} partialIndex=${d.partialIndex}${d.nextCursor ? ` nextCursor=${d.nextCursor}` : ''}`);
      return 0;
    }

    case 'read': {
      const secrets = requireSecrets();
      const eventId = flagStr(opts, 'event-id');
      const sourceId = flagStr(opts, 'source-id');
      const conversationId = flagStr(opts, 'conversation-id');
      const eventKey = flagStr(opts, 'event-key');
      if (eventId === undefined || sourceId === undefined || conversationId === undefined || eventKey === undefined) {
        throw new Error('需要 --event-id --source-id --conversation-id --event-key');
      }
      const body: Record<string, unknown> = {
        eventRef: { sourceId, conversationId, eventKey, eventId: Number(eventId) },
        mode: flagStr(opts, 'mode') ?? 'text',
      };
      const offset = flagStr(opts, 'offset');
      if (offset !== undefined) body.offset = Number(offset);
      const maxBytes = flagStr(opts, 'max-bytes');
      if (maxBytes !== undefined) body.maxBytes = Number(maxBytes);
      if (flagBool(opts, 'audit')) body.audit = true;
      const token = flagBool(opts, 'audit') ? secrets.ownerToken : secrets.adapterToken;
      const r = await httpJson(base, token, 'POST', '/v1/history/read', body);
      out(opts, r.json, r.status === 200 ? JSON.stringify(r.json.data, null, 2) : JSON.stringify(r.json));
      return r.status === 200 ? 0 : 1;
    }

    case 'export': {
      const secrets = requireSecrets();
      const body: Record<string, unknown> = {};
      const sourceId = flagStr(opts, 'source-id');
      if (sourceId !== undefined) body.sourceId = sourceId;
      const conversationId = flagStr(opts, 'conversation-id');
      if (conversationId !== undefined) body.conversationId = conversationId;
      if (flagBool(opts, 'include-raw')) body.includeRaw = true;
      const outPath = flagStr(opts, 'out');
      // E01/E02：流式接收 + 完成 trailer 校验；文件导出使用同目录唯一临时文件，
      // 写入哈希、fsync、独立重读复核后再原子发布。任何失败只清理自己的临时文件。
      const atomic = outPath === undefined ? null : await openAtomicExport(outPath);
      let result: StreamExportResult;
      try {
        result = await streamExport(base, secrets.ownerToken, body, atomic?.sink ?? null);
      } catch (err) {
        atomic?.abort();
        throw err;
      }
      if (result.status !== 200) {
        atomic?.abort();
        process.stderr.write(`${result.errorText}\n`);
        return 1;
      }
      if (!result.complete) {
        atomic?.abort();
        process.stderr.write(
          `导出未完成（已接收 ${result.lines} 行，期望 ${result.expected ?? '未知'} 行）：服务端未给出完成标记，产物已丢弃。\n`,
        );
        return 1;
      }
      if (atomic !== null) {
        const published = await atomic.commit();
        out(opts, { out: outPath, events: result.lines, bytes: published.bytes, sha256: published.sha256 }, `已导出 ${result.lines} 条事件到 ${outPath}（SHA-256 ${published.sha256}）`);
      }
      return 0;
    }

    case 'coverage': {
      const secrets = requireSecrets();
      const sourceId = flagStr(opts, 'source-id');
      const conversationId = flagStr(opts, 'conversation-id');
      const value = flagStr(opts, 'value');
      if (sourceId === undefined || conversationId === undefined || value === undefined) {
        throw new Error('需要 --source-id --conversation-id --value');
      }
      const r = await httpJson(base, secrets.ownerToken, 'POST', '/v1/admin/coverage', {
        sourceId,
        conversationId,
        coverage: value,
      });
      out(opts, r.json, JSON.stringify(r.json));
      return r.status === 200 ? 0 : 1;
    }

    case 'erase-event': {
      const eventId = flagStr(opts, 'event-id');
      if (eventId === undefined) throw new Error('需要 --event-id');
      if ((await serverHealth(base)) !== null) {
        process.stderr.write('Core 正在运行；物理删除属于离线管理操作，请先 umcm stop。\n');
        return 5;
      }
      return runWithPrepare(paths, 'offline-erase-event', argv, { requireRoot: true });
    }

    case 'offline-erase-event': {
      const guard = offlineLockGuard(paths);
      if (guard !== null) return guard;
      const recovery = switchRecoveryGuard(paths);
      if (recovery !== null) return recovery;
      const eventId = Number(flagStr(opts, 'event-id'));
      const { db, store } = openOffline(opts);
      const result = eraseEvent(db, store, eventId);
      db.close();
      out(opts, result, `已删除事件 ${result.eventId}（${result.eventKey}），memoryRevision=${result.memoryRevision}`);
      return 0;
    }

    /* ------------------------------ S2：记忆 / 项目 / 任务 / 提取 ------------------------------ */

    case 'memory-search':
    case 'memory-update':
    case 'memory-controls':
    case 'control-scope-expansions':
    case 'control-resolve-scope':
    case 'project-list':
    case 'project-update':
    case 'task-list':
    case 'task-get':
    case 'task-update':
    case 'recall':
    case 'extract-runs':
    case 'extract-retry':
    case 'extract-worker':
    case 'usage':
    case 'usage-summary':
    case 'entity-list':
    case 'entity-create':
    case 'entity-alias-add':
    case 'entity-pending':
    case 'entity-alias-confirm':
    case 'entity-alias-reject':
    case 'entity-alias-revoke':
    case 'entity-confirm':
    case 'entity-reject':
    case 'entity-revoke':
    case 'entity-rename':
    case 'entity-resolve':
    case 'entity-terms':
    case 'entity-conflicts':
    case 'entity-diagnose':
    case 'entity-backfill':
    case 'entity-history':
    case 'entity-sources': {
      const secrets = requireSecrets();
      const ownerOnly =
        command.startsWith('entity-') ||
        command === 'memory-controls' ||
        command === 'control-scope-expansions' ||
        command === 'control-resolve-scope' ||
        command === 'project-update' ||
        command === 'extract-runs' ||
        command === 'extract-retry' ||
        command === 'extract-worker' ||
        command === 'usage' ||
        command === 'usage-summary';
      const token = ownerOnly ? secrets.ownerToken : secrets.adapterToken;
      const body = bodyFrom(opts);
      let method = 'POST';
      let path = '/v1/nope';
      if (command === 'memory-search') {
        path = '/v1/memory/search';
        body.query = body.query ?? flagStr(opts, 'query');
        if (flagStr(opts, 'project') !== undefined) body.projectId = flagStr(opts, 'project');
      } else if (command === 'memory-update') {
        path = '/v1/memory/update';
      } else if (command === 'memory-controls') {
        method = 'GET';
        const q = new URLSearchParams();
        if (flagStr(opts, 'scope') !== undefined) q.set('scope', flagStr(opts, 'scope') as string);
        if (flagStr(opts, 'scope-id') !== undefined) q.set('scopeId', flagStr(opts, 'scope-id') as string);
        path = `/v1/memory/controls${q.toString().length > 0 ? `?${q.toString()}` : ''}`;
      } else if (command === 'control-scope-expansions') {
        method = 'GET';
        const q = new URLSearchParams();
        if (flagStr(opts, 'control') !== undefined) q.set('controlId', flagStr(opts, 'control') as string);
        path = `/v1/admin/controls/scope-expansions${q.toString().length > 0 ? `?${q.toString()}` : ''}`;
      } else if (command === 'control-resolve-scope') {
        path = '/v1/admin/controls/resolve-scope';
        body.controlId = body.controlId ?? flagStr(opts, 'control');
        body.scope = body.scope ?? flagStr(opts, 'scope');
        body.scopeId = body.scopeId ?? flagStr(opts, 'scope-id');
      } else if (command === 'project-list') {
        method = 'GET';
        const q = new URLSearchParams();
        if (flagStr(opts, 'status') !== undefined) q.set('status', flagStr(opts, 'status') as string);
        path = `/v1/projects${q.toString().length > 0 ? `?${q.toString()}` : ''}`;
      } else if (command === 'project-update') {
        path = '/v1/projects';
      } else if (command === 'task-list') {
        method = 'GET';
        const q = new URLSearchParams();
        if (flagStr(opts, 'project') !== undefined) q.set('projectId', flagStr(opts, 'project') as string);
        if (flagStr(opts, 'state') !== undefined) q.set('state', flagStr(opts, 'state') as string);
        path = `/v1/tasks${q.toString().length > 0 ? `?${q.toString()}` : ''}`;
      } else if (command === 'task-get') {
        method = 'GET';
        path = `/v1/tasks/${encodeURIComponent(flagStr(opts, 'id') ?? '')}`;
      } else if (command === 'task-update') {
        path = '/v1/tasks';
      } else if (command === 'recall') {
        path = '/v1/recall';
      } else if (command === 'extract-runs') {
        method = 'GET';
        path = '/v1/admin/extract/runs';
      } else if (command === 'extract-retry') {
        path = '/v1/admin/extract/retry';
        if (body.eventIds === undefined && flagStr(opts, 'event-ids') !== undefined) {
          body.eventIds = (flagStr(opts, 'event-ids') as string)
            .split(',')
            .map((v) => Number(v.trim()))
            .filter((v) => Number.isSafeInteger(v) && v > 0);
        }
      } else if (command === 'extract-worker') {
        method = 'GET';
        path = '/v1/admin/extract/worker';
      } else if (command === 'usage-summary') {
        method = 'GET';
        const q = new URLSearchParams();
        if (flagStr(opts, 'category') !== undefined) q.set('category', flagStr(opts, 'category') as string);
        if (flagStr(opts, 'source') !== undefined) q.set('sourceId', flagStr(opts, 'source') as string);
        if (flagStr(opts, 'request-key') !== undefined) q.set('requestKey', flagStr(opts, 'request-key') as string);
        path = `/v1/usage/summary${q.toString().length > 0 ? `?${q.toString()}` : ''}`;
      } else if (command.startsWith('entity-')) {
        // M3.2 实体入口：owner token 调 /v1/admin/m32/entities*（与 HTTP 同一授权审计）。
        const base = '/v1/admin/m32/entities';
        const scopeQuery = (): string => {
          const q = new URLSearchParams();
          if (flagStr(opts, 'scope') !== undefined) q.set('scope', flagStr(opts, 'scope') as string);
          if (flagStr(opts, 'scope-id') !== undefined) q.set('scopeId', flagStr(opts, 'scope-id') as string);
          if (flagStr(opts, 'status') !== undefined) q.set('status', flagStr(opts, 'status') as string);
          if (flagStr(opts, 'query') !== undefined) q.set('query', flagStr(opts, 'query') as string);
          if (flagStr(opts, 'limit') !== undefined) q.set('limit', flagStr(opts, 'limit') as string);
          const s = q.toString();
          return s.length > 0 ? `?${s}` : '';
        };
        if (command === 'entity-list') {
          method = 'GET';
          path = `${base}${scopeQuery()}`;
        } else if (command === 'entity-create') {
          path = base;
        } else if (command === 'entity-alias-add') {
          path = `${base}/aliases`;
        } else if (command === 'entity-pending') {
          method = 'GET';
          path = `${base}/pending${scopeQuery()}`;
        } else if (command === 'entity-alias-confirm' || command === 'entity-alias-reject' || command === 'entity-alias-revoke') {
          const action = command.replace('entity-alias-', '');
          path = `${base}/aliases/${action}`;
          body.aliasId = body.aliasId ?? flagStr(opts, 'id');
          if (flagStr(opts, 'reason') !== undefined) body.reason = flagStr(opts, 'reason');
        } else if (command === 'entity-confirm' || command === 'entity-reject' || command === 'entity-revoke') {
          const action = command.replace('entity-', '');
          path = `${base}/${action}`;
          body.entityId = body.entityId ?? flagStr(opts, 'id');
          if (flagStr(opts, 'reason') !== undefined) body.reason = flagStr(opts, 'reason');
        } else if (command === 'entity-rename') {
          path = `${base}/rename`;
          body.entityId = body.entityId ?? flagStr(opts, 'id');
          body.canonicalName = body.canonicalName ?? flagStr(opts, 'name');
        } else if (command === 'entity-resolve') {
          method = 'GET';
          const q = new URLSearchParams();
          if (flagStr(opts, 'name') !== undefined) q.set('name', flagStr(opts, 'name') as string);
          if (flagStr(opts, 'text') !== undefined) q.set('text', flagStr(opts, 'text') as string);
          if (flagStr(opts, 'scope') !== undefined) q.set('scope', flagStr(opts, 'scope') as string);
          if (flagStr(opts, 'scope-id') !== undefined) q.set('scopeId', flagStr(opts, 'scope-id') as string);
          if (flagBool(opts, 'include-pending')) q.set('includePending', 'true');
          path = `${base}/resolve?${q.toString()}`;
        } else if (command === 'entity-terms') {
          method = 'GET';
          path = `${base}/terms${scopeQuery()}`;
        } else if (command === 'entity-conflicts') {
          method = 'GET';
          path = `${base}/conflicts${scopeQuery()}`;
        } else if (command === 'entity-diagnose') {
          method = 'GET';
          path = `${base}/diagnose${scopeQuery()}`;
        } else if (command === 'entity-backfill') {
          path = `${base}/backfill`;
          if (body.batchSize === undefined && flagStr(opts, 'batch-size') !== undefined) {
            body.batchSize = Number(flagStr(opts, 'batch-size'));
          }
          if (body.maxMemories === undefined && flagStr(opts, 'max-memories') !== undefined) {
            body.maxMemories = Number(flagStr(opts, 'max-memories'));
          }
          if (body.runId === undefined && flagStr(opts, 'run-id') !== undefined) {
            body.runId = flagStr(opts, 'run-id');
          }
        } else if (command === 'entity-history' || command === 'entity-sources') {
          method = 'GET';
          const action = command.replace('entity-', '');
          path = `${base}/${action}?entityId=${encodeURIComponent(flagStr(opts, 'id') ?? '')}`;
        }
      } else {
        method = 'GET';
        path = '/v1/usage';
      }
      const r = await httpJson(base, token, method, path, method === 'GET' ? undefined : body);
      if (r.status !== 200) {
        process.stderr.write(`${command} 失败（HTTP ${r.status}）：${JSON.stringify(r.json)}\n`);
        return 1;
      }
      out(opts, r.json.data, `${command}: ${JSON.stringify(r.json.data)}`);
      return 0;
    }

    case 'memory': {
      const sub = argv[1];
      const map: Record<string, string> = {
        search: 'memory-search',
        update: 'memory-update',
        controls: 'memory-controls',
      };
      const mapped = sub === undefined ? undefined : map[sub];
      if (mapped === undefined) {
        process.stderr.write('用法：umcm memory <search|update|controls> [选项]\n');
        return 64;
      }
      return runCli([mapped, ...argv.slice(2)]);
    }

    case 'import': {
      const secrets = requireSecrets();
      const file = flagStr(opts, 'file');
      if (file === undefined) throw new Error('需要 --file <export.jsonl>');
      const content = readFileSync(file, 'utf8');
      const rows = content
        .split('\n')
        .filter((l) => l.trim().length > 0)
        .map((l) => JSON.parse(l) as Record<string, any>);
      if (rows.length === 0) {
        process.stderr.write('导入文件为空。\n');
        return 1;
      }
      const groups = new Map<string, Record<string, any>[]>();
      for (const row of rows) {
        const ref = row.eventRef ?? {};
        const sourceId = String(ref.sourceId ?? '');
        const conversationId = String(ref.conversationId ?? '');
        if (sourceId === '' || conversationId === '') {
          process.stderr.write('导入行缺少 eventRef.sourceId/conversationId。\n');
          return 1;
        }
        if (typeof row.rawBase64 !== 'string') {
          process.stderr.write('导入行缺少 rawBase64（导出时需要 --include-raw）。\n');
          return 1;
        }
        const key = `${sourceId}\u0000${conversationId}`;
        const list = groups.get(key) ?? [];
        list.push(row);
        groups.set(key, list);
      }
      let imported = 0;
      let duplicates = 0;
      let conflicts = 0;
      for (const [key, list] of groups) {
        const [sourceId, conversationId] = key.split('\u0000');
        for (let i = 0; i < list.length; i += 64) {
          const chunk = list.slice(i, i + 64);
          const body = {
            v: 1,
            sourceId,
            conversationId,
            batchId: `import-${Date.now()}-${i}`,
            mode: 'historical_import',
            events: chunk.map((row) => ({
              v: 1,
              sourceId,
              conversationId,
              eventKey: String(row.eventRef.eventKey),
              kind: row.kind,
              actor: row.actor,
              phase: row.phase,
              nativeType: row.nativeType ?? 'import',
              rawEncoding: row.rawEncoding,
              rawBase64: row.rawBase64,
              rawSha256: row.rawSha256,
              text: row.text ?? null,
              occurredAtMs: row.occurredAtMs ?? null,
            })),
          };
          const r = await httpJson(base, secrets.adapterToken, 'POST', '/v1/events', body);
          if (r.status !== 200) {
            process.stderr.write(`导入失败（HTTP ${r.status}）：${JSON.stringify(r.json)}\n`);
            return 1;
          }
          for (const c of r.json.data.committed as { status: string }[]) {
            if (c.status === 'new') imported += 1;
            else if (c.status === 'duplicate') duplicates += 1;
            else if (c.status === 'conflict') conflicts += 1;
          }
        }
      }
      out(opts, { file, rows: rows.length, imported, duplicates, conflicts }, `导入完成：新增 ${imported}，重复 ${duplicates}，冲突 ${conflicts}`);
      return 0;
    }

    case 'backup': {
      const secrets = requireSecrets();
      if ((await serverHealth(base)) !== null) {
        if (!flagBool(opts, 'stop')) {
          process.stderr.write('Core 正在运行；离线完整备份需要独占锁。请先 umcm stop，或加 --stop 由本命令停止已核实实例。\n');
          return 5;
        }
        const h = await serverHealth(base);
        const r = await httpJson(base, secrets.ownerToken, 'POST', '/v1/admin/stop', { instanceId: h?.instanceId });
        if (r.status !== 200) {
          process.stderr.write(`停止失败：${JSON.stringify(r.json)}\n`);
          return 1;
        }
        for (let i = 0; i < 60; i += 1) {
          await new Promise((res) => setTimeout(res, 100));
          if ((await serverHealth(base)) === null) break;
        }
        if ((await serverHealth(base)) !== null) {
          process.stderr.write('停止请求已接受但实例仍在响应，未备份。\n');
          return 7;
        }
      }
      return runWithPrepare(paths, 'offline-backup', argv, { requireRoot: true });
    }

    case 'offline-backup': {
      const guard = offlineLockGuard(paths);
      if (guard !== null) return guard;
      const recovery = switchRecoveryGuard(paths);
      if (recovery !== null) return recovery;
      const outDir = flagStr(opts, 'out') ?? join(paths.backupsDir, `backup-${Date.now()}`);
      const report = createBackup({
        dataRoot: paths.root,
        outDir,
        includeSecrets: flagBool(opts, 'include-secrets'),
        force: flagBool(opts, 'force'),
      });
      out(
        opts,
        report,
        `已备份到 ${report.outDir}\n  db_id=${report.manifest.dbId} schema=${report.manifest.schemaVersion} ` +
          `events=${report.manifest.counts.events} memories=${report.manifest.counts.memories} ` +
          `附件=${report.blobsCopied}${report.blobsMissing.length > 0 ? ` 缺失=${report.blobsMissing.length}` : ''}\n` +
          `  密钥导出：${report.secretsIncluded ? '是' : '否（默认不含密钥）'}`,
      );
      if (report.blobsMissing.length > 0) {
        process.stderr.write(`警告：有 ${report.blobsMissing.length} 个仍被引用的附件在数据根中缺失，已如实记录在 manifest 之外。\n`);
      }
      return 0;
    }

    case 'restore': {
      const from = flagStr(opts, 'from');
      if (from === undefined) throw new Error('需要 --from <备份目录>');
      const info = describeBackup(from);
      if (info === null) {
        process.stderr.write(`未找到可解析的备份 manifest：${from}\n`);
        return 1;
      }
      process.stderr.write(
        `即将恢复的备份：创建于 ${info.createdAtIso}，db_id=${info.dbId}，` +
          `事件 ${info.counts.events}、会话 ${info.counts.conversations}、记忆 ${info.counts.memories}、` +
          `附件 ${info.counts.attachments}；密钥${info.secretsIncluded ? '包含' : '不包含'}。\n` +
          '旧备份可能包含当前已遗忘或删除的内容；恢复会合并当前控制记录，但不会跨备份做取证级删除。\n',
      );
      if (!flagBool(opts, 'confirm')) {
        process.stderr.write('未确认：加 --confirm 才会执行恢复（不会自动把旧备份当作回退数据）。\n');
        return 5;
      }
      if ((await serverHealth(base)) !== null) {
        process.stderr.write('Core 正在运行；恢复是离线操作，请先 umcm stop。\n');
        return 5;
      }
      return runWithPrepare(paths, 'offline-restore', argv, { requireRoot: true });
    }

    case 'offline-restore': {
      const guard = offlineLockGuard(paths);
      if (guard !== null) return guard;
      const recovery = switchRecoveryGuard(paths);
      if (recovery !== null) return recovery;
      const from = flagStr(opts, 'from');
      if (from === undefined) throw new Error('需要 --from <备份目录>');
      const into = flagStr(opts, 'into') ?? `${paths.root}.restore-${Date.now()}`;
      const report = restoreBackup({
        backupDir: from,
        intoDir: into,
        liveDataRoot: paths.root,
        acceptUnverifiedControls: flagBool(opts, 'accept-unverified-controls'),
        switchDataRoot: flagBool(opts, 'switch'),
        allowForeignInstance: flagBool(opts, 'allow-foreign-instance'),
        // 未显式给出时保持 undefined：同一实例默认合并当前控制，其他实例默认不合并。
        mergeLiveControls: opts.flags['merge-live-controls'] === undefined ? undefined : flagBool(opts, 'merge-live-controls'),
      });
      out(
        opts,
        report,
        `恢复完成：${report.intoDir}\n  校验：integrity=${report.verification.integrity} schema=${report.verification.schemaVersion} ` +
          `events=${report.verification.events} memories=${report.verification.memories}\n` +
          `  控制合并：status=${report.controls.status} 当前控制=${report.controls.liveControls} ` +
          `导入=${report.controls.importedControls} 更新=${report.controls.updatedControls} ` +
          `撤下事件=${report.controls.markedEvents} 撤下记忆=${report.controls.revokedMemories}\n` +
          `  已切换数据根：${report.switched ? `是（原数据根保留为 ${report.replacedDataRoot}）` : '否（仅写入独立新目录）'}`,
      );
      for (const w of report.warnings) process.stderr.write(`注意：${w}\n`);
      return 0;
    }

    case 'verify-backup': {
      const from = flagStr(opts, 'from');
      if (from === undefined) throw new Error('需要 --from <备份目录>');
      const report = verifyBackup(from);
      out(
        opts,
        report,
        report.ok
          ? `备份校验通过：${from}`
          : `备份校验失败：${report.problems.join('；')}`,
      );
      return report.ok ? 0 : 1;
    }

    default:
      process.stderr.write(`未知命令 ${command}\n${USAGE}`);
      return 64;
  }
}

function readDbId(root: string): string {
  const p = join(root, 'state', 'db_id');
  return existsSync(p) ? readFileSync(p, 'utf8').trim() : 'unknown';
}

function printDoctor(opts: Opts, report: any): void {
  const lines = report.checks.map((c: any) => `${c.ok ? 'PASS' : 'FAIL'} ${c.name} — ${c.detail}`);
  out(opts, report, `${lines.join('\n')}\n总体：${report.ok ? 'OK' : '有问题'} schema=${report.schemaVersion} sql=${report.sqlSha256}`);
}

export const CLI_ID = randomUUID;
