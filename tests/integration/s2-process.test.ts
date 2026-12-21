import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { removeRoot, tempRoot, envelope, batch } from '../helpers';

/**
 * 进程级验收：真实启动 Core 服务进程（dist/src/runtime/main.js），
 * 由运行时调度器（单定时器 + 事件唤醒）自动完成提取，全程不调用 /v1/admin/extract/run。
 * 使用确定性模拟模型（scripted-mock），不代表真实模型提取质量。
 */

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor<T>(fn: () => Promise<T | null>, timeoutMs: number, label: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null) return v;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

test('P1-1 进程级：事件写入后由运行时调度自动提取（无需手动触发 runNext）', async () => {
  const root = tempRoot('umcm-proc-');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const scriptFile = join(root, 'mock-script.json');
  writeFileSync(
    scriptFile,
    JSON.stringify([
      'rule:{"subjectKey":"city","text":"用户住在杭州"}',
      'rule:{"subjectKey":"job","text":"用户是工程师"}',
    ]),
    'utf8',
  );
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'config.json'),
    JSON.stringify(
      {
        host: '127.0.0.1',
        port,
        logLevel: 'info',
        model: { enabled: true, provider: 'scripted-mock', mockScriptFile: scriptFile, maxOutputTokens: 500, timeoutMs: 5000 },
        extract: { pollMs: 300, idleMs: 0, batchMinEvents: 1 },
      },
      null,
      2,
    ),
    'utf8',
  );

  const entry = join(__dirname, '..', '..', 'src', 'runtime', 'main.js');
  // N01/A02：实际运行入口必须由嵌套 flock 包装（旧锁 + 稳定锁）启动；
  // 直接执行 main.js 会因未持锁被拒绝（退出码 5）。这里保留「真实启动 Core 服务进程」的语义。
  const child: ChildProcess = spawn(
    'flock',
    [
      '-n',
      '-E',
      '5',
      join(root, 'umcm.lock'),
      'flock',
      '-n',
      '-E',
      '5',
      `${root}.umcm.lock`,
      process.execPath,
      entry,
      '--data-root',
      root,
      '--port',
      String(port),
    ],
    // detached：flock 包装后必须按**进程组**清理，否则只杀 flock 会留下孤儿 node 进程一直持有管道。
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => {
    stderr += d.toString('utf8');
  });

  const call = async (token: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: any }> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text.length > 0 ? JSON.parse(text) : null };
  };

  try {
    await waitFor(
      async () => {
        try {
          const res = await fetch(`${base}/health`);
          return res.ok ? true : null;
        } catch {
          return null;
        }
      },
      15_000,
      'core 启动',
    );
    const secrets = JSON.parse(readFileSync(join(root, 'secrets.json'), 'utf8')) as {
      adapterToken: string;
      ownerToken: string;
    };
    const SRC = 'proc-src';
    const CONV = 'proc-conv';
    const reg = await call(secrets.adapterToken, 'POST', '/v1/sources/register', {
      sourceId: SRC,
      host: 'proc-host',
      profile: 'test',
      version: '1',
      capabilities: {},
    });
    assert.equal(reg.status, 200);

    const ingest = await call(secrets.adapterToken, 'POST', '/v1/events', batch(SRC, CONV, [
      envelope(SRC, CONV, { eventKey: 'k1', text: '我住在杭州', actor: 'human' }),
    ]));
    assert.equal(ingest.status, 200);
    assert.equal(ingest.json.data.committed.length, 1);

    // 不调用任何管理触发接口，等待运行时调度自动完成
    const runs = await waitFor(
      async () => {
        const r = await call(secrets.ownerToken, 'GET', '/v1/admin/extract/runs');
        if (r.status !== 200) return null;
        const done = (r.json.data.items as { state: string; trigger: string }[]).find((x) => x.state === 'done');
        return done ?? null;
      },
      20_000,
      '自动提取完成',
    );
    assert.equal(runs.state, 'done');

    const search = await call(secrets.adapterToken, 'POST', '/v1/memory/search', { query: '杭州', limit: 10 });
    assert.equal(search.status, 200);
    assert.equal(search.json.data.items.length, 1, '自动提取应产生可检索记忆');
    assert.equal(search.json.data.items[0].text, '用户住在杭州');

    // 人工触发与自动调度共用互斥入口：空闲时可用
    const manual = await call(secrets.ownerToken, 'POST', '/v1/admin/extract/run', { force: true });
    assert.ok(manual.status === 200 || manual.status === 429);
  } finally {
    const killGroup = (sig: NodeJS.Signals): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, sig);
      } catch {
        /* 进程组已退出 */
      }
    };
    killGroup('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (child.exitCode === null) killGroup('SIGKILL');
    removeRoot(root);
    void stderr;
  }
});
