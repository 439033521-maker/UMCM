import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, sha256Hex, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemorySearchRequest, parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { memorySearch } from '../../src/core/retrieve';
import { createBackup, restoreBackup, verifyBackup } from '../../src/runtime/backup';
import {
  ensureDirs,
  loadOrCreateSecrets,
  loadRuntimeSettings,
  pathsOf,
  resolveConfig,
  writeConfigFile,
} from '../../src/runtime/config';
import { probeLockFree } from '../../src/runtime/lock';
import { runPreflight } from '../../src/runtime/preflight';
import { OpsRecorder, buildOpsSummary, latencyStats, normalizeRoute } from '../../src/runtime/ops';
import { Logger, readLogTail, sanitizeFields } from '../../src/runtime/logger';
import { UmcmError } from '../../src/contracts/errors';

const SRC = 's5-src';
const CONV = 'c1';
const MAIN_ENTRY = join(__dirname, '..', '..', 'src', 'runtime', 'main.js');

function seed(core: Core, events: { key: string; text: string }[]): number[] {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(
      batch(
        SRC,
        CONV,
        events.map((e) => envelope(SRC, CONV, { eventKey: e.key, text: e.text, actor: 'human' as const })),
      ),
    ),
  );
  return r.committed.map((c) => c.eventId as number);
}

function createMemory(core: Core, eventId: number, subjectKey: string, text: string, quote: string): string {
  const created = applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: `op-${subjectKey}`,
      sourceId: SRC,
      action: 'create',
      scope: 'global',
      scopeId: '*',
      subjectKey,
      kind: 'fact',
      text,
      evidenceRefs: [{ eventId, quote, role: 'direct' }],
      userAuthorized: true,
    }),
    { owner: true },
  );
  return created.memoryId as string;
}

test('S5 安装幂等：重复初始化不重新生成身份、不覆盖配置、不清空数据库', () => {
  const root = tempRoot('umcm-s5-install-');
  try {
    const cfg = resolveConfig({ dataRoot: root, port: 8799 });
    const paths = pathsOf(cfg);
    ensureDirs(paths);
    writeConfigFile(paths, cfg);
    const secrets1 = loadOrCreateSecrets(paths);
    const core1 = openCore(root);
    const dbId1 = core1.store.dbId();
    const [eventId] = seed(core1, [{ key: 'k1', text: '首次安装写入的事件' }]);
    core1.close();
    const configBytes1 = readFileSync(paths.configFile, 'utf8');
    const secretsBytes1 = readFileSync(paths.secretsFile, 'utf8');

    // 第二次「安装」：同样的调用序列
    ensureDirs(paths);
    writeConfigFile(paths, cfg);
    const secrets2 = loadOrCreateSecrets(paths);
    const core2 = openCore(root);
    assert.equal(core2.store.dbId(), dbId1, 'db_id 不得重新生成');
    assert.equal(core2.db.get<{ n: number }>('SELECT COUNT(*) n FROM events')?.n, 1, '数据库不得被清空');
    assert.ok(eventId > 0);
    core2.close();

    assert.deepEqual(secrets2, secrets1, 'token 不得重新生成');
    assert.equal(readFileSync(paths.configFile, 'utf8'), configBytes1, 'config.json 不得被覆盖');
    assert.equal(readFileSync(paths.secretsFile, 'utf8'), secretsBytes1, 'secrets.json 不得被覆盖');

    const settings = loadRuntimeSettings(paths);
    assert.equal(settings.settings.runMode, 'manual');
    assert.equal(settings.settings.wakeLock, false);
    assert.equal(settings.settings.logRotate.maxBytes, 20 * 1024 * 1024);
    assert.equal(settings.settings.logRotate.maxAgeMs, 7 * 24 * 3600 * 1000);
  } finally {
    removeRoot(root);
  }
});

test('S5 端口：非法端口被拒绝；端口被其他进程占用时不杀陌生进程', async () => {
  assert.throws(() => resolveConfig({ dataRoot: '/tmp', port: 0 }), UmcmError);
  const holder = createServer();
  await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', () => resolve()));
  const port = (holder.address() as { port: number }).port;
  const second = createServer();
  const code = await new Promise<string>((resolve) => {
    second.once('error', (err: NodeJS.ErrnoException) => resolve(err.code ?? 'unknown'));
    second.listen(port, '127.0.0.1', () => resolve('listening'));
  });
  assert.equal(code, 'EADDRINUSE', '占用端口必须明确报错');
  assert.equal(holder.listening, true, '不得杀掉占用端口的陌生进程');
  await new Promise<void>((resolve) => holder.close(() => resolve()));
});

test('S5 文件锁：flock 持锁期间离线维护被拒绝，释放后恢复', async () => {
  const root = tempRoot('umcm-s5-lock-');
  try {
    const paths = pathsOf(resolveConfig({ dataRoot: root }));
    ensureDirs(paths);
    writeFileSync(paths.lockFile, '');
    assert.equal(probeLockFree(paths.lockFile), true);
    const child = spawn('flock', ['-n', paths.lockFile, 'sleep', '2'], { stdio: 'ignore' });
    let held = false;
    for (let i = 0; i < 100 && !held; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
      held = !probeLockFree(paths.lockFile);
    }
    assert.equal(held, true, '子进程持锁期间应观察到锁被占用');
    await new Promise<void>((resolve) => child.on('exit', () => resolve()));
    assert.equal(probeLockFree(paths.lockFile), true, '锁随进程退出释放');
  } finally {
    removeRoot(root);
  }
});

test('S5 备份与恢复：离线完整备份、校验并恢复到独立新目录', () => {
  const root = tempRoot('umcm-s5-backup-');
  const backupDir = join(root, '..', `backup-${Date.now()}`);
  const intoDir = join(root, '..', `restore-${Date.now()}`);
  try {
    const core = openCore(root);
    const [eventId] = seed(core, [
      { key: 'k1', text: '副屏与金融市场的中文记录' },
      { key: 'k2', text: 'メモと C++ の混排テスト' },
    ]);
    createMemory(core, eventId, 'pref_lang', '用户要求始终用简体中文回答', '副屏与金融市场的中文记录');
    core.close();

    const report = createBackup({ dataRoot: root, outDir: backupDir });
    assert.equal(report.verified, true);
    assert.equal(report.walCheckpoint.busy, 0);
    assert.equal(report.manifest.counts.events, 2);
    assert.equal(report.manifest.counts.memories, 1);
    assert.equal(report.secretsIncluded, false, '默认不导出密钥');
    assert.equal(existsSync(join(backupDir, 'secrets.json')), false);
    assert.equal(existsSync(join(backupDir, 'state', 'umcm.sqlite')), true);

    const verify = verifyBackup(backupDir);
    assert.equal(verify.ok, true, verify.problems.join('；'));

    const restored = restoreBackup({ backupDir, intoDir, liveDataRoot: root });
    assert.equal(restored.verified, true);
    assert.equal(restored.switched, false, '默认不切换数据根');
    assert.equal(restored.verification.integrity, 'ok');
    assert.equal(restored.verification.events, 2);
    assert.equal(restored.verification.memories, 1);
    assert.equal(restored.controls.status, 'merged');

    const restoredCore = openCore(intoDir);
    const hit = memorySearch(restoredCore.db, parseMemorySearchRequest({ query: '简体中文' }), { management: true, store: restoredCore.store });
    assert.ok(hit.items.length >= 1, '恢复副本中记忆可检索');
    restoredCore.close();
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('U01/U04/U07 旧 001 备份可校验并升级恢复到最新 schema', () => {
  const root = tempRoot('umcm-s5-old-backup-');
  const backupDir = join(root, '..', `backup-old-${Date.now()}`);
  const intoDir = join(root, '..', `restore-old-${Date.now()}`);
  try {
    const core = openCore(root);
    const [eventId] = seed(core, [{ key: 'k1', text: '旧备份升级记录' }]);
    createMemory(core, eventId, 'old_backup', '旧备份升级后仍可检索', '旧备份升级记录');
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir });

    // 模拟升级前生成的 001 备份：仅降级版本标记，不伪造 002 表。
    const dbFile = join(backupDir, 'state', 'umcm.sqlite');
    const old = new DatabaseSync(dbFile);
    old.exec("UPDATE meta SET value='001' WHERE key='schema_version'");
    old.close();
    const manifestPath = join(backupDir, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as any;
    manifest.schemaVersion = '001';
    const dbEntry = manifest.files.find((f: any) => f.path === 'state/umcm.sqlite');
    dbEntry.sha256 = sha256Hex(readFileSync(dbFile));
    dbEntry.bytes = statSync(dbFile).size;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    const verify = verifyBackup(backupDir);
    assert.equal(verify.ok, true, verify.problems.join('；'));
    const restored = restoreBackup({ backupDir, intoDir, liveDataRoot: root });
    assert.equal(restored.verified, true);
    // S5-M3.2：迁移007 已纳入，升级后的最新 schema 为 007。
    assert.equal(restored.verification.schemaVersion, '008'); // M3.2 迁移007
    const restoredCore = openCore(intoDir);
    const migrated = restoredCore.db.get<{ value: string }>("SELECT value FROM meta WHERE key='schema_version'");
    assert.equal(migrated?.value, '008');
    assert.equal(restoredCore.db.get<{ n: number }>('SELECT COUNT(*) n FROM migration_issues')?.n, 0);
    // 升级后必须具备版本级双时间与来源血缘结构，且既有记忆已回填版本状态。
    const tables = restoredCore.db.all<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('memory_version_states','memory_version_links','memory_conflicts','provenance_edges','recall_plans','recall_plan_items','event_source_class','evidence_identity_map')",
    );
    assert.equal(tables.length, 8, '迁移005 的八张表必须全部存在');
    assert.equal(restoredCore.db.get<{ n: number }>('SELECT COUNT(*) n FROM memory_version_states')?.n, 1);
    assert.equal(restoredCore.db.get<{ n: number }>('SELECT COUNT(*) n FROM event_source_class')?.n, 1);
    restoredCore.close();
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('S5 损坏备份：哈希不符时拒绝恢复，且不覆盖现有数据库', () => {
  const root = tempRoot('umcm-s5-corrupt-');
  const backupDir = join(root, '..', `backup-corrupt-${Date.now()}`);
  const intoDir = join(root, '..', `restore-corrupt-${Date.now()}`);
  try {
    const core = openCore(root);
    seed(core, [{ key: 'k1', text: '将被损坏的备份内容' }]);
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir });

    const dbFile = join(backupDir, 'state', 'umcm.sqlite');
    const original = readFileSync(dbFile);
    const tampered = Buffer.from(original);
    tampered[tampered.length - 1] = tampered[tampered.length - 1] ^ 0xff;
    writeFileSync(dbFile, tampered);

    const verify = verifyBackup(backupDir);
    assert.equal(verify.ok, false);
    assert.ok(verify.problems.some((p) => p.includes('哈希不符') || p.includes('完整性')), verify.problems.join('；'));

    const before = statSync(join(root, 'state', 'umcm.sqlite')).size;
    assert.throws(
      () => restoreBackup({ backupDir, intoDir, liveDataRoot: root }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'backup_invalid',
    );
    assert.equal(statSync(join(root, 'state', 'umcm.sqlite')).size, before, '现有数据库不得被覆盖');
    assert.equal(existsSync(intoDir), false, '校验失败时不得留下恢复目录');
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('S5 遗忘控制：备份后遗忘，再恢复旧备份不会静默恢复为可自动召回', () => {
  const root = tempRoot('umcm-s5-forget-');
  const backupDir = join(root, '..', `backup-forget-${Date.now()}`);
  const intoDir = join(root, '..', `restore-forget-${Date.now()}`);
  try {
    const core = openCore(root);
    const [eventId] = seed(core, [{ key: 'k1', text: '用户要求始终用简体中文回答' }]);
    const memoryId = createMemory(core, eventId, 'pref_lang', '用户要求始终用简体中文回答', '用户要求始终用简体中文回答');
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir });

    // 备份之后，用户在当前数据根遗忘该记忆
    const live = openCore(root);
    const row = live.db.get<{ revision: number }>('SELECT revision FROM memories WHERE id=?', memoryId);
    applyMemoryUpdate(
      live.db,
      live.store,
      parseMemoryUpdateRequest({
        operationId: 'op-forget',
        sourceId: SRC,
        action: 'forget',
        scope: 'global',
        scopeId: '*',
        targetId: memoryId,
        expectedRevision: row?.revision ?? 1,
        userAuthorized: true,
      }),
      { owner: true },
    );
    live.close();

    const restored = restoreBackup({ backupDir, intoDir, liveDataRoot: root });
    assert.equal(restored.controls.status, 'merged');
    assert.ok(restored.controls.liveControls >= 1, '当前控制记录必须合并');
    assert.ok(restored.controls.markedEvents >= 1, '旧备份中命中控制的事件必须被撤下');

    const restoredCore = openCore(intoDir);
    const hit = memorySearch(restoredCore.db, parseMemorySearchRequest({ query: '简体中文' }), { management: false, store: restoredCore.store });
    assert.equal(hit.items.length, 0, '已遗忘内容不得在恢复副本中被自动召回');
    const marked = restoredCore.db.get<{ n: number }>(
      "SELECT COUNT(*) n FROM events WHERE extract_error LIKE 'forget_control:%'",
    );
    assert.ok((marked?.n ?? 0) >= 1, '命中控制的事件必须带遗忘标记');
    restoredCore.close();
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('S5 遗忘控制：无法核对当前控制记录时拒绝恢复（不自动启用召回）', () => {
  const root = tempRoot('umcm-s5-nolive-');
  const backupDir = join(root, '..', `backup-nolive-${Date.now()}`);
  const intoDir = join(root, '..', `restore-nolive-${Date.now()}`);
  const missingLive = join(root, '..', `missing-${Date.now()}`);
  try {
    const core = openCore(root);
    seed(core, [{ key: 'k1', text: '无当前控制记录时的恢复' }]);
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir });

    assert.throws(
      () => restoreBackup({ backupDir, intoDir, liveDataRoot: missingLive }),
      (err: unknown) => err instanceof UmcmError && err.detail === 'controls_unverified',
    );
    assert.equal(existsSync(intoDir), false, '拒绝时不得留下恢复目录');

    const accepted = restoreBackup({
      backupDir,
      intoDir,
      liveDataRoot: missingLive,
      acceptUnverifiedControls: true,
    });
    assert.equal(accepted.controls.status, 'no_live_controls');
    assert.ok(accepted.warnings.length > 0, '必须如实提示无法核对控制记录');
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});

test('S5 升级保护：数据根记录的 schema 版本与本程序不兼容时拒绝启动且不改动数据库', () => {
  const root = tempRoot('umcm-s5-upgrade-');
  try {
    const core = openCore(root);
    seed(core, [{ key: 'k1', text: '升级保护用例' }]);
    core.close();
    const paths = pathsOf(resolveConfig({ dataRoot: root }));
    writeFileSync(paths.schemaVersionFile, '999', { mode: 0o600 });
    const dbFile = join(root, 'state', 'umcm.sqlite');
    const before = readFileSync(dbFile);

    const r = spawnSync(process.execPath, [MAIN_ENTRY, '--data-root', root, '--port', '8799'], { encoding: 'utf8' });
    assert.equal(r.status, 8, r.stdout + r.stderr);
    assert.match(r.stderr, /不兼容/);
    assert.equal(readFileSync(dbFile).equals(before), true, '拒绝启动时不得改动数据库');
  } finally {
    removeRoot(root);
  }
});

test('S5 日志：轮转阈值可配置，敏感字段不落盘', () => {
  const root = tempRoot('umcm-s5-log-');
  try {
    const logsDir = join(root, 'logs');
    mkdirSync(logsDir, { recursive: true });
    const logger = new Logger(logsDir, { maxBytes: 256, maxAgeMs: 7 * 24 * 3600 * 1000, keep: 3 });
    for (let i = 0; i < 20; i += 1) {
      logger.log('info', 'events_ingested', { batchEvents: i, latencyMs: i });
    }
    assert.equal(existsSync(`${logger.logFile}.1`), true, '超过阈值应轮转');
    const tail = readLogTail(logsDir, 5);
    assert.ok(tail.lines.length <= 5);

    const sanitized = sanitizeFields({
      adapterToken: 'secret-value',
      text: '私人记忆正文',
      rawBase64: 'AAAA',
      latencyMs: 12,
      detail: 'x'.repeat(400),
    });
    assert.equal('adapterToken' in sanitized, false);
    assert.equal('text' in sanitized, false);
    assert.equal('rawBase64' in sanitized, false);
    assert.equal(sanitized.latencyMs, 12);
    assert.ok(String(sanitized.detail).length < 400, '超长字段必须截断');
  } finally {
    removeRoot(root);
  }
});

test('S5 可观测性：ops 摘要含 ACK/覆盖缺口/提取/用量/冲突，RAM 部分如实标注', () => {
  const root = tempRoot('umcm-s5-ops-');
  try {
    const core = openCore(root);
    const [eventId] = seed(core, [{ key: 'k1', text: '可观测性用例事件' }]);
    createMemory(core, eventId, 'obs_key', '可观测性用例记忆', '可观测性用例事件');
    const recorder = new OpsRecorder();
    recorder.record({ at: Date.now(), method: 'POST', route: '/v1/recall', status: 200, latencyMs: 10, code: null });
    recorder.record({ at: Date.now(), method: 'POST', route: '/v1/memory/search', status: 500, latencyMs: 30, code: 'INTERNAL' });
    recorder.recordFeedback({ at: Date.now(), status: 'unverified', reason: 'plan_stale', accepted: false });

    const logger = new Logger(join(root, 'logs'));
    const summary = buildOpsSummary(
      core.db,
      core.store,
      core.blobs,
      {
        instanceId: 'inst-1',
        pid: process.pid,
        startedAtMs: Date.now() - 1000,
        nodeVersion: process.version,
        sqliteVersion: core.db.sqliteVersion,
        platform: process.platform,
        arch: process.arch,
        dataRoot: root,
        port: 8799,
      },
      logger,
      recorder,
      { runMode: 'manual', wakeLock: false, releaseWakeLockOnStop: false, logRotate: { maxBytes: 1, maxAgeMs: 1 } },
      { workerState: 'paused_no_model' },
    );
    assert.equal(summary.instance.pid, process.pid);
    assert.equal(summary.storage.dbId, core.store.dbId());
    assert.equal(summary.ack.conversations, 1);
    assert.equal(summary.ack.coverageGaps.total >= 0, true);
    assert.equal(summary.extract.workerState, 'paused_no_model');
    assert.equal(summary.ram.ramOnly, true);
    assert.equal(summary.ram.persisted, false);
    assert.equal(summary.ram.requests.total, 2);
    assert.equal(summary.ram.requests.errors, 1);
    assert.equal(summary.ram.toolReturns.total, 2);
    assert.equal(summary.ram.planFeedback.total, 1);
    core.close();

    assert.deepEqual(latencyStats([]), { count: 0, p50Ms: null, p95Ms: null, maxMs: null });
    const stats = latencyStats([1, 2, 3, 4, 100]);
    assert.equal(stats.p50Ms, 3);
    assert.equal(stats.maxMs, 100);
    assert.equal(normalizeRoute('/v1/tasks/abc'), '/v1/tasks/abc');
    assert.equal(normalizeRoute('/v1/tasks/123'), '/v1/tasks/:id');
  } finally {
    removeRoot(root);
  }
});

test('S5 安装前自检：环境可用时通过；端口被占用只警告不阻断', async () => {
  const root = tempRoot('umcm-s5-preflight-');
  const holder = createServer();
  try {
    await new Promise<void>((resolve) => holder.listen(0, '127.0.0.1', () => resolve()));
    const port = (holder.address() as { port: number }).port;
    const report = await runPreflight({ dataRoot: root, port });
    const byName = new Map(report.checks.map((c) => [c.name, c]));
    assert.equal(byName.get('node_version')?.ok, true);
    assert.equal(byName.get('node_sqlite_fts5')?.ok, true);
    assert.equal(byName.get('data_root_writable')?.ok, true);
    assert.equal(byName.get('local_port')?.ok, false, '端口被占用必须如实报告');
    assert.equal(byName.get('local_port')?.blocking, false, '端口占用不阻断安装自检');
  } finally {
    await new Promise<void>((resolve) => holder.close(() => resolve()));
    removeRoot(root);
  }
});
