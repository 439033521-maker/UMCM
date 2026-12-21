import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, request as httpRequest, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openCore, tempRoot, removeRoot, envelope, batch } from '../helpers';
import { ingestBatch } from '../../src/core/ingest';
import { parseBatch } from '../../src/contracts/events';
import { createHttpServer } from '../../src/transport/http';
import { Logger } from '../../src/runtime/logger';
import { ensureDirs, loadOrCreateSecrets, pathsOf, resolveConfig } from '../../src/runtime/config';

const CLI = join(__dirname, '..', '..', 'src', 'runtime', 'cli-main.js');
const SRC = 's5m11-export';
const CONV = 'c1';

function cli(root: string, port: number, args: string[]): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args, '--data-root', root, '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c: string) => { stdout += c; });
    child.stderr.on('data', (c: string) => { stderr += c; });
    child.on('close', (code) => resolve({ status: code ?? -1, stdout, stderr }));
  });
}
function sha(path: string): string { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function temps(dir: string): string[] { return readdirSync(dir).filter((n) => n.includes('.umcm-') && n.endsWith('.tmp')); }
async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as AddressInfo).port;
}
async function close(server: Server): Promise<void> { await new Promise<void>((resolve) => server.close(() => resolve())); }
async function freePort(): Promise<number> { const s = createServer(); const p = await listen(s); await close(s); return p; }

async function coreServer(root: string, port: number) {
  const core = openCore(root);
  core.store.registerSource({ sourceId: SRC, host: 'test-host', profile: 'test', version: '1', capabilities: {} });
  const events = Array.from({ length: 150 }, (_, i) => envelope(SRC, CONV, { eventKey: `e${i}`, text: `导出事件 ${i}`, occurredAtMs: 1_000 + i }));
  for (let i = 0; i < events.length; i += 50) ingestBatch(core.db, core.store, parseBatch(batch(SRC, CONV, events.slice(i, i + 50))));
  const cfg = resolveConfig({ dataRoot: root, port });
  const paths = pathsOf(cfg);
  ensureDirs(paths);
  const secrets = loadOrCreateSecrets(paths);
  const server = createHttpServer({
    db: core.db, store: core.store, blobs: core.blobs, logger: new Logger(paths.logsDir),
    runtime: { instanceId: randomUUID(), pid: process.pid, startedAtMs: Date.now(), nodeVersion: process.version, sqliteVersion: core.db.sqliteVersion, platform: process.platform, arch: process.arch, dataRoot: root, port },
    secrets, pragmas: core.pragmas, sqlSha256: core.sqlSha256, onStop: () => { server.close(); },
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', () => resolve()));
  return { server, core, secrets };
}

test('E01/E02 真实 Core HTTP 流式导出：背压、完成 trailer、SHA-256 复核与原子发布', async () => {
  const root = tempRoot('umcm-s5m11-export-'); const port = await freePort(); const dir = join(root, 'out'); const target = join(dir, 'events.jsonl');
  const s = await coreServer(root, port);
  try {
    const { mkdirSync } = await import('node:fs'); mkdirSync(dir, { recursive: true });
    const stale = join(dir, '.events.jsonl.umcm-stale.tmp'); writeFileSync(stale, 'stale'); const old = new Date(Date.now() - 48 * 3600_000); utimesSync(stale, old, old);
    const r = await cli(root, port, ['export', '--out', target, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout) as { events: number; bytes: number; sha256: string };
    assert.equal(result.events, 150);
    assert.equal(readFileSync(target, 'utf8').trim().split('\n').length, 150);
    assert.equal(result.bytes, readFileSync(target).byteLength);
    assert.equal(result.sha256, sha(target));
    assert.deepEqual(temps(dir), []);
    assert.equal(existsSync(stale), false);
  } finally { await close(s.server); s.core.close(); removeRoot(root); }
});

test('E02 真实 HTTP 失败：不发布目标、不遗留本次临时文件', async () => {
  const root = tempRoot('umcm-s5m11-httpfail-'); const port = await freePort(); const target = join(root, 'failed.jsonl');
  const s = await coreServer(root, port);
  await close(s.server); s.core.close();
  try {
    const r = await cli(root, port, ['export', '--out', target]);
    assert.equal(r.status, 1);
    assert.equal(existsSync(target), false);
    assert.deepEqual(temps(root), []);
  } finally { removeRoot(root); }
});

test('E01 非 200 响应只保留有界错误正文；E02 不完整 trailer 丢弃产物', async () => {
  const root = tempRoot('umcm-s5m11-interrupt-');
  try {
    const paths = pathsOf(resolveConfig({ dataRoot: root })); ensureDirs(paths); loadOrCreateSecrets(paths);
    const large = createServer((_req, res) => { res.writeHead(413, { 'content-type': 'text/plain' }); res.end('x'.repeat(300_000)); });
    const largePort = await listen(large);
    const largeTarget = join(root, 'large-error.jsonl');
    const largeResult = await cli(root, largePort, ['export', '--out', largeTarget]);
    await close(large);
    assert.equal(largeResult.status, 1);
    assert.ok(largeResult.stderr.length <= 64 * 1024 + 2);
    assert.equal(existsSync(largeTarget), false); assert.deepEqual(temps(root), []);

    const partial = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson', trailer: 'x-umcm-export-complete, x-umcm-export-count' });
      res.write('{"eventKey":"one"}\n'); res.write('{"eventKey":"two"}\n'); res.socket!.destroy();
    });
    const partialPort = await listen(partial);
    const partialTarget = join(root, 'partial.jsonl');
    const partialResult = await cli(root, partialPort, ['export', '--out', partialTarget]);
    await close(partial);
    assert.equal(partialResult.status, 1);
    assert.match(partialResult.stderr, /导出未完成|socket hang up/);
    assert.equal(existsSync(partialTarget), false); assert.deepEqual(temps(root), []);
  } finally { removeRoot(root); }
});

test('E02 SIGINT / SIGTERM 中断流式导出：目标不发布且活动临时文件被清理', async () => {
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const root = tempRoot(`umcm-s5m11-${signal.toLowerCase()}-`);
    const sockets = new Set<Socket>();
    let requestSeen: (() => void) | undefined;
    const seen = new Promise<void>((resolve) => { requestSeen = resolve; });
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson', trailer: 'x-umcm-export-complete, x-umcm-export-count' });
      res.write('{"eventKey":"interrupted"}\n');
      requestSeen?.();
    });
    server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
    try {
      const paths = pathsOf(resolveConfig({ dataRoot: root })); ensureDirs(paths); loadOrCreateSecrets(paths);
      const port = await listen(server); const target = join(root, `${signal}.jsonl`);
      const child = spawn(process.execPath, [CLI, 'export', '--out', target, '--data-root', root, '--port', String(port)], { stdio: ['ignore', 'pipe', 'pipe'] });
      const closed = new Promise<number>((resolve) => child.on('close', (code) => resolve(code ?? -1)));
      child.stdout.resume(); child.stderr.resume();
      await seen;
      child.kill(signal);
      const status = await closed;
      assert.equal(status, signal === 'SIGINT' ? 130 : 143);
      assert.equal(existsSync(target), false);
      assert.deepEqual(temps(root), []);
    } finally {
      for (const socket of sockets) socket.destroy();
      await close(server); removeRoot(root);
    }
  }
});

test('E01 大块响应在服务端真实触发 drain；客户端逐块落盘且行数/trailer 一致', async () => {
  const root = tempRoot('umcm-s5m11-backpressure-');
  let drains = 0;
  const server = createServer(async (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson', trailer: 'x-umcm-export-complete, x-umcm-export-count' });
    const line = `${JSON.stringify({ eventKey: 'big', text: 'z'.repeat(512 * 1024) })}\n`;
    for (let i = 0; i < 32; i += 1) if (!res.write(line)) { drains += 1; await new Promise<void>((resolve) => res.once('drain', resolve)); }
    res.addTrailers({ 'x-umcm-export-complete': '1', 'x-umcm-export-count': '32' }); res.end();
  });
  try {
    const paths = pathsOf(resolveConfig({ dataRoot: root })); ensureDirs(paths); loadOrCreateSecrets(paths);
    const port = await listen(server); const target = join(root, 'big.jsonl');
    const r = await cli(root, port, ['export', '--out', target, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout) as { events: number; bytes: number; sha256: string };
    assert.equal(result.events, 32); assert.equal(result.bytes, readFileSync(target).byteLength); assert.equal(result.sha256, sha(target));
    assert.ok(drains > 0, '服务端应观察到真实背压 drain');
    assert.deepEqual(temps(root), []);
  } finally { await close(server); removeRoot(root); }
});
