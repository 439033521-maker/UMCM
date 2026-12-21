import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { openCore, removeRoot, tempRoot, envelope, batch, type Core } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { applyMemoryUpdate } from '../../src/core/memory';
import { parseMemorySearchRequest, parseMemoryUpdateRequest } from '../../src/contracts/memory';
import { memorySearch } from '../../src/core/retrieve';
import { createBackup, restoreBackup } from '../../src/runtime/backup';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig, writeConfigFile } from '../../src/runtime/config';

const SRC = 'r3-src';
const CONV = 'c1';
const QUERY = '简体中文';
const CLI_ENTRY = join(__dirname, '..', '..', 'src', 'runtime', 'cli-main.js');
const MAIN_ENTRY = join(__dirname, '..', '..', 'src', 'runtime', 'main.js');

function seed(core: Core, text: string): number {
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const r = ingestBatch(
    core.db,
    core.store,
    parseBatch(batch(SRC, CONV, [envelope(SRC, CONV, { eventKey: 'k1', text, actor: 'human' as const })])),
  );
  return r.committed[0].eventId as number;
}

function createMemory(core: Core, eventId: number, subjectKey: string, text: string): string {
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
      evidenceRefs: [{ eventId, quote: text, role: 'direct' }],
      userAuthorized: true,
    }),
    { owner: true },
  );
  return created.memoryId as string;
}

function forgetMemory(core: Core, memoryId: string): void {
  const row = core.db.get<{ revision: number }>('SELECT revision FROM memories WHERE id=?', memoryId);
  applyMemoryUpdate(
    core.db,
    core.store,
    parseMemoryUpdateRequest({
      operationId: 'op-forget-r3',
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
}

function initDataRoot(root: string): void {
  const cfg = resolveConfig({ dataRoot: root, port: 8799 });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  writeConfigFile(paths, cfg);
  loadOrCreateSecrets(paths);
  const core = openCore(root);
  core.close();
}

/** 取一个当前空闲的本地端口（沙箱里部分端口被平台进程占用）。 */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => (port > 0 ? resolve(port) : reject(new Error('无法取得空闲端口'))));
    });
  });
}

async function health(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

/** 复现第三轮验收步骤：创建记忆 → 含密钥备份 → 遗忘 → 无法核对控制时恢复为待审核目录。 */
function makeReviewDir(tag: string): { root: string; backupDir: string; reviewDir: string } {
  const root = tempRoot(`umcm-r3-${tag}-`);
  const backupDir = join(root, '..', `r3-bk-${tag}-${Date.now()}`);
  const reviewDir = join(root, '..', `r3-review-${tag}-${Date.now()}`);
  const missingLive = join(root, '..', `r3-missing-${tag}-${Date.now()}`);

  initDataRoot(root);
  const core = openCore(root);
  const eventId = seed(core, `用户要求始终用${QUERY}回答`);
  const memoryId = createMemory(core, eventId, 'pref_lang', `用户要求始终用${QUERY}回答`);
  core.close();
  createBackup({ dataRoot: root, outDir: backupDir, includeSecrets: true });

  const live = openCore(root);
  forgetMemory(live, memoryId);
  live.close();

  const report = restoreBackup({
    backupDir,
    intoDir: reviewDir,
    liveDataRoot: missingLive,
    acceptUnverifiedControls: true,
  });
  assert.equal(report.switched, false);
  assert.equal(report.reviewRequired, true);
  assert.equal(report.controls.status, 'no_live_controls');
  return { root, backupDir, reviewDir };
}

function cleanup(paths: { root: string; backupDir: string; reviewDir: string }): void {
  removeRoot(paths.root);
  rmSync(paths.backupDir, { recursive: true, force: true });
  rmSync(paths.reviewDir, { recursive: true, force: true });
}

test('R3 待审核恢复副本（reviewRequired=true）：普通 umcm start 必须拒绝启动', async () => {
  const ctx = makeReviewDir('start');
  const port = await freePort();
  try {
    // 待审核副本里旧内容确实可被检索到——这正是不能把它当作运行数据根的原因。
    const reviewCore = openCore(ctx.reviewDir);
    const hits = memorySearch(reviewCore.db, parseMemorySearchRequest({ query: QUERY }), { management: false, store: reviewCore.store }).items.length;
    reviewCore.close();
    assert.equal(hits, 1, '待审核副本中已遗忘内容仍存在（未经控制合并）');

    const r = spawnSync(process.execPath, [CLI_ENTRY, 'start', '--data-root', ctx.reviewDir, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 9, r.stdout + r.stderr);
    assert.match(r.stderr, /待审核/);
    assert.equal(await health(port), false, '不得有 Core 在该数据根上启动');

    const report = JSON.parse(readFileSync(join(ctx.reviewDir, 'restore-report.json'), 'utf8')) as {
      reviewRequired?: boolean;
    };
    assert.equal(report.reviewRequired, true, '审核标记不得被解除');
  } finally {
    cleanup(ctx);
  }
});

test('R3 实际运行入口（main.js）同样拒绝启动待审核数据根', async () => {
  const ctx = makeReviewDir('main');
  const port = await freePort();
  try {
    const r = spawnSync(process.execPath, [MAIN_ENTRY, '--data-root', ctx.reviewDir, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 9, r.stdout + r.stderr);
    assert.match(r.stderr, /待审核/);
    assert.equal(await health(port), false);
  } finally {
    cleanup(ctx);
  }
});

test('R3 umcm init 不得静默解除审核状态', async () => {
  const ctx = makeReviewDir('init');
  const port = await freePort();
  try {
    const before = readFileSync(join(ctx.reviewDir, 'restore-report.json'), 'utf8');
    const r = spawnSync(process.execPath, [CLI_ENTRY, 'init', '--data-root', ctx.reviewDir, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 9, r.stdout + r.stderr);
    assert.match(r.stderr, /待审核/);
    assert.equal(readFileSync(join(ctx.reviewDir, 'restore-report.json'), 'utf8'), before, '审核报告不得被改写');

    // init 之后 start 仍然必须被拒绝
    const after = spawnSync(process.execPath, [CLI_ENTRY, 'start', '--data-root', ctx.reviewDir, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(after.status, 9, after.stdout + after.stderr);
  } finally {
    cleanup(ctx);
  }
});

test('R3 正常经过控制合并的恢复副本仍可启动，且已遗忘内容不进入普通召回', async () => {
  const root = tempRoot('umcm-r3-merged-');
  const backupDir = join(root, '..', `r3-bk-merged-${Date.now()}`);
  const intoDir = join(root, '..', `r3-into-merged-${Date.now()}`);
  const port = await freePort();
  try {
    initDataRoot(root);
    const core = openCore(root);
    const eventId = seed(core, `用户要求始终用${QUERY}回答`);
    const memoryId = createMemory(core, eventId, 'pref_lang', `用户要求始终用${QUERY}回答`);
    core.close();
    createBackup({ dataRoot: root, outDir: backupDir });

    const live = openCore(root);
    forgetMemory(live, memoryId);
    live.close();

    const report = restoreBackup({ backupDir, intoDir, liveDataRoot: root });
    assert.equal(report.controls.status, 'merged');
    assert.equal(report.reviewRequired, false);

    const r = spawnSync(process.execPath, [CLI_ENTRY, 'start', '--data-root', intoDir, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(await health(port), true, '合并后的恢复副本应可正常启动');

    const restored = openCore(intoDir);
    const hits = memorySearch(restored.db, parseMemorySearchRequest({ query: QUERY }), { management: false, store: restored.store }).items.length;
    restored.close();
    assert.equal(hits, 0, '已遗忘内容不得重新进入自动召回');

    const stop = spawnSync(process.execPath, [CLI_ENTRY, 'stop', '--data-root', intoDir, '--port', String(port)], {
      encoding: 'utf8',
    });
    assert.equal(stop.status, 0, stop.stdout + stop.stderr);
    assert.equal(existsSync(join(intoDir, 'restore-report.json')), true);
  } finally {
    removeRoot(root);
    rmSync(backupDir, { recursive: true, force: true });
    rmSync(intoDir, { recursive: true, force: true });
  }
});
