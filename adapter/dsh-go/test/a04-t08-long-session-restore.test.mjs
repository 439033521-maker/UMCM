/**
 * A04 T08：4560 条长会话 + 有界队列 + 恢复联合验证。
 * 真实 Core 进程、真实 SQLite、实际 HTTP、适配器公共入口；宿主为模拟对象。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

import * as plugin from '../lib/index.js';
import { S0_BASELINE } from '../lib/config.js';
import { startCore, tempDir, waitFor, FakeHost, FakeSession, resetSeq, userMessage } from './harness.mjs';

// 间歇失败诊断：任何未被测试框架捕获的异常都落到诊断文件，避免「只有一行 ✖」的无信息失败。
const DIAG = process.env.UMCM_T08_DIAG ?? null;
function diag(tag, err) {
  if (DIAG === null) return;
  try {
    appendFileSync(DIAG, `[${new Date().toISOString()}] ${tag}: ${err?.stack ?? String(err)}\n`);
  } catch { /* 诊断失败不影响测试 */ }
}
if (DIAG !== null) {
  process.on('unhandledRejection', (err) => diag('unhandledRejection', err));
  process.on('uncaughtException', (err) => diag('uncaughtException', err));
  process.on('exit', (code) => { try { appendFileSync(DIAG, `[exit] code=${code}\n`); } catch { /* ignore */ } });
}

const PROJECT_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CLI_ENTRY = join(PROJECT_ROOT, 'dist', 'src', 'runtime', 'cli-main.js');
const TOTAL = 4560;
const CAPACITY = 2000;

function runCli(root, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args, '--data-root', root], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout?.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr?.on('data', (d) => { err += d.toString('utf8'); });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

function count(core) {
  const d = new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
  try {
    return d.prepare('SELECT COUNT(*) AS n FROM events WHERE conversation_id=?').get('conv-t08').n;
  } finally {
    d.close();
  }
}

/** 全库事件数：与备份 manifest 的 counts.events 直接对齐（权威快照边界）。 */
function countAll(core) {
  const d = new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
  try {
    return d.prepare('SELECT COUNT(*) AS n FROM events').get().n;
  } finally {
    d.close();
  }
}

async function waitDown(core, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let alive = false;
    try {
      alive = (await fetch(`${core.base}/health`)).ok;
    } catch { alive = false; }
    if (!alive) return;
    if (Date.now() > deadline) throw new Error('Core 未在限定时间内停止');
    await new Promise((r) => setTimeout(r, 150));
  }
}

test('T08 长会话（4560 条）与恢复联合验证', { timeout: 300_000 }, async (t) => {
  const core = await startCore();
  const host = new FakeHost();
  const stateDir = tempDir('umcm-a04-t08-state-');
  const dispose = plugin.apply(host, {
    coreUrl: core.base,
    token: core.secrets.adapterToken,
    stateDir,
    batchIntervalMs: 100,
    uploadTimeoutMs: 5000,
    toolTimeoutMs: 5000,
    backoffMinMs: 500,
    backoffMaxMs: 1500,
    logLevel: 'silent',
    hostVersions: { ...S0_BASELINE },
  });
  // 采样器在失败路径上也必须清理：原实现泄漏 200ms setInterval，
  // 一旦测试中途失败，事件循环永不退出（表现为 node --test 挂起、且不输出失败明细）。
  let sampler = null;
  t.after(async () => {
    if (sampler !== null) clearInterval(sampler);
    dispose();
    await core.stop();
  });

  resetSeq(0);
  const session = new FakeSession({ id: 'conv-t08' });
  host.emit('session/created', session);
  for (let i = 0; i < TOTAL; i += 1) {
    const ev = userMessage(`事件 ${i}`);
    session.append(ev);
    host.emit('session/event', session, ev);
  }

  const statusOf = async () => (await host.executeTool('umcm_status', { detail: 'diagnostics' }, {})).data.collector;

  // H04：轮询期间 Core 可能处于停止/重启窗口，传输层失败只表示「状态尚不可观测」，
  // 必须继续按状态推进；真正的超时与最终断言仍然硬失败（不再用 .catch 吞掉失败）。
  const statusOrNull = async () => {
    try {
      return await statusOf();
    } catch {
      return null;
    }
  };
  const sessionOf = (collector) => collector?.sessions.find((x) => x.conversationId === 'conv-t08');

  // 队列峰值不得超过有界容量
  let peak = 0;
  sampler = setInterval(async () => {
    const s = sessionOf(await statusOrNull());
    if (s !== undefined) peak = Math.max(peak, s.queued ?? 0);
  }, 200);

  // 等待水位推进到有界容量附近（仍在排队/延后时执行备份与恢复）
  await waitFor(async () => {
    const s = sessionOf(await statusOrNull());
    return s !== undefined && s.coverage.ackedUpTo >= 1500 ? true : null;
  }, 120_000, '水位推进');

  // H04：以适配器持久化 ACK 水位与备份 manifest 作为权威快照边界，
  // 不再依赖任何固定等待；Core 停止后备份，因此备份是一致快照。
  const ackedBeforeStop = await waitFor(async () => {
    const s = sessionOf(await statusOrNull());
    return s !== undefined && typeof s.coverage.ackedUpTo === 'number' ? s.coverage.ackedUpTo : null;
  }, 30_000, '读取备份时刻的 ACK 水位');
  // 备份时刻的全库/本会话事件数必须在 Core 停止之后读取：
  // 原实现在 Core 仍在运行时读取，Core 可能在「读取 → 停止」窗口内再提交一个上传批次
  // （实测多 64 条），导致备份 manifest（停止后的权威快照）与读取值不一致而偶发失败。
  // 断言本身不变（manifest 仍必须严格等于备份时刻的全库事件数），只是把参照值
  // 改到真正的「备份时刻」读取。
  await core.stop();
  await waitDown(core);
  const beforeBackup = count(core);
  const beforeBackupAll = countAll(core);
  const backupDir = join(tempDir('umcm-a04-t08-bk-'), 'backup');
  const bk = await runCli(core.root, ['backup', '--out', backupDir]);
  assert.equal(bk.code, 0, `备份失败：${bk.err}`);
  const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.counts.events, beforeBackupAll, '备份 manifest 的事件数必须等于备份时刻的全库事件数');
  // 已 ACK 即已提交：备份时刻的库内条数不得少于适配器持久化水位
  assert.ok(beforeBackup >= ackedBeforeStop + 1, `备份时刻已 ACK 的事件必须已入库（db=${beforeBackup} ackedUpTo=${ackedBeforeStop}）`);
  await core.restart();

  // 恢复：该备份只包含恢复前已确认的部分事件
  await core.stop();
  await waitDown(core);
  const rs = await runCli(core.root, ['restore', '--from', backupDir, '--confirm', '--switch']);
  assert.equal(rs.code, 0, `恢复失败：${rs.err}`);
  // m3c：恢复快照计数必须在 Core 重启前读取。原实现重启后才读，适配器会立即
  // 续传一个批次（实测多 64 条），使快照断言与续传竞态；断言本身不变，
  // 只是把参照值改到真正的「恢复完成、尚未续传」时刻（与 H04 备份侧同型修复）。
  const afterRestore = count(core);
  const afterRestoreAll = countAll(core);
  await core.restart();
  // H04：恢复必须精确复现备份快照，且备份时刻已 ACK 的事件一条都不能丢。
  assert.equal(afterRestoreAll, manifest.counts.events, '恢复后全库事件数必须等于备份 manifest');
  assert.equal(afterRestore, beforeBackup, '恢复后本会话事件数必须等于备份时刻（一致快照）');
  assert.ok(afterRestore >= ackedBeforeStop + 1, '备份时刻已 ACK 的事件恢复后必须存在');

  // 所有可恢复事件最终必须全部到达，且不产生重复逻辑记录
  await waitFor(async () => {
    const s = sessionOf(await statusOrNull());
    return s !== undefined && s.coverage.reconciling === false && s.coverage.syncStateValid === true && s.coverage.ackedUpTo >= TOTAL - 1 ? true : null;
  }, 240_000, '恢复后全部事件重新确认');
  clearInterval(sampler);

  const s = sessionOf(await statusOf());
  assert.ok(s !== undefined, '必须能读到本会话的采集状态');
  const total = count(core);
  const distinct = (() => {
    const d = new DatabaseSync(join(core.root, 'state', 'umcm.sqlite'), { readOnly: true });
    try {
      return d.prepare('SELECT COUNT(DISTINCT event_key) AS n FROM events WHERE conversation_id=?').get('conv-t08').n;
    } finally { d.close(); }
  })();
  console.log('T08 观测：', JSON.stringify({ ackedBeforeStop, beforeBackup, afterRestore, manifestEvents: manifest.counts.events, total, distinct, peak, ackedUpTo: s.coverage.ackedUpTo, coverage: s.coverage.coverage }));
  assert.equal(total, TOTAL, `恢复后必须补齐全部 ${TOTAL} 条事件（实际 ${total}）`);
  assert.equal(distinct, TOTAL, '不得产生重复逻辑记录');
  assert.ok(peak <= CAPACITY, `队列峰值必须不超过有界容量（实际 ${peak}）`);
  assert.equal(s.coverage.coverage, 'complete_range');
});
