/**
 * 测试用「模拟宿主」与「真实 Core 进程」工具。
 *
 * 重要声明：
 *   - 本文件中的 FakeHost / FakeSession 只实现 S0 实测报告中记录的那部分公开接口形态，
 *     用于驱动适配器逻辑；它不是 DSH Go，也不是 Cordis 实机环境。
 *   - 任何「真实宿主」结论都必须由 scripts/real-host-check.mjs 在真实 DSH Go 上产生。
 *   - Core 侧则是真实进程（dist/src/runtime/main.js），不是 mock。
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const PROJECT_ROOT = join(HERE, '..', '..', '..');
const CORE_ENTRY = join(PROJECT_ROOT, 'dist', 'src', 'runtime', 'main.js');

/**
 * N01/A02：Core 运行入口必须由嵌套 flock 包装（旧锁 + 稳定锁）启动；
 * 直接执行 main.js 会因未持有数据根独占锁被拒绝（退出码 5）。
 * detached：清理时按进程组结束，否则只杀 flock 会留下孤儿 node 进程。
 */
function spawnCoreLocked(root, port, onStderr) {
  const child = spawn(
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
      CORE_ENTRY,
      '--data-root',
      root,
      '--port',
      String(port),
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], detached: true },
  );
  child.stderr?.on('data', (d) => onStderr(d));
  child.stdout?.on('data', () => {});
  return child;
}

export function tempDir(prefix = 'umcm-s3a-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function freePort() {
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

/**
 * 按状态轮询（不使用固定等待）。
 * 单次探测可能因 Core 处于停止/重启窗口而长时间不返回：若此时事件循环已无其他句柄，
 * Node 会直接退出并把测试报成「只有一行 ✖、无诊断」的无信息失败。
 * 因此每次探测都与一个保活定时器竞争；探测未在窗口内返回或抛出传输层错误，
 * 都只表示「状态尚不可观测」，继续轮询；整体超时仍然硬失败。
 */
const PROBE_PENDING = Symbol('probe-pending');

export async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const probe = Promise.resolve().then(fn);
    probe.catch(() => {}); // 被放弃的探测不得产生未处理拒绝
    let timer;
    const pending = new Promise((resolve) => {
      timer = setTimeout(() => resolve(PROBE_PENDING), 5000);
    });
    const v = await Promise.race([probe, pending]);
    clearTimeout(timer);
    if (v !== PROBE_PENDING && v !== null && v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`);
    await new Promise((r) => setTimeout(r, 120));
  }
}

/** 启动真实 Core 进程；返回 { base, root, secrets, stop(), call() }。 */
export async function startCore(opts = {}) {
  // 端口探测与 Core 绑定之间存在窗口（freePort 关闭监听后端口可能被其他进程占用）；
  // 启动失败时按同一流程重试，避免把环境竞争误判为被测缺陷。重试次数有界，仍会抛出真实失败。
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await startCoreOnce(opts);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

async function startCoreOnce({ modelScript = null, extract = { pollMs: 200, idleMs: 0, batchMinEvents: 1 }, coreConfig = {} } = {}) {
  const root = tempDir('umcm-core-');
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const config = {
    host: '127.0.0.1',
    port,
    logLevel: 'warn',
    model: modelScript === null
      ? { enabled: false }
      : { enabled: true, provider: 'scripted-mock', mockScriptFile: modelScript, maxOutputTokens: 500, timeoutMs: 5000 },
    extract,
    // M4.3 Rework1 F03：允许测试以正式 Core 配置开启 collaborative/observation
    // 等所有者策略（写入临时 Core 的 config.json，不改产品默认值）。
    ...coreConfig,
  };
  writeFileSync(join(root, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
  let stderr = '';
  let child = spawnCoreLocked(root, port, (d) => { stderr += d.toString('utf8'); });

  await waitFor(async () => {
    try {
      const res = await fetch(`${base}/health`);
      return res.ok ? true : null;
    } catch {
      return null;
    }
  }, 20_000, 'core 启动');

  const secrets = JSON.parse(readFileSync(join(root, 'secrets.json'), 'utf8'));

  const call = async (token, method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text.length > 0 ? JSON.parse(text) : null };
  };

  const killGroup = (sig) => {
    try {
      if (child.pid !== undefined) process.kill(-child.pid, sig);
    } catch {
      /* 进程组已退出 */
    }
  };
  const stop = async () => {
    if (child.exitCode !== null) return;
    killGroup('SIGTERM');
    await new Promise((r) => setTimeout(r, 250));
    if (child.exitCode === null) killGroup('SIGKILL');
    await new Promise((r) => setTimeout(r, 150));
  };

  const restart = async () => {
    await stop();
    child = spawnCoreLocked(root, port, (d) => { stderr += d.toString('utf8'); });
    await waitFor(async () => {
      try {
        const res = await fetch(`${base}/health`);
        return res.ok ? true : null;
      } catch {
        return null;
      }
    }, 20_000, 'core 重启');
  };

  return { base, root, port, secrets, call, stop, restart, get stderr() { return stderr; } };
}

/* --------------------------- 模拟宿主（不是 DSH Go） --------------------------- */

export class FakeSession {
  /**
   * @param {object} opts
   * @param {string} opts.id
   * @param {object[]} [opts.seed] 构造种子事件（不发布到 session/event）
   * @param {object} [opts.header]
   * @param {boolean} [opts.withSnapshotEvents] 是否提供已弃用的 snapshotEvents()
   * @param {boolean} [opts.withFirstLiveSeq]
   */
  constructor({ id, seed = [], header = {}, withSnapshotEvents = true, withFirstLiveSeq = true }) {
    this.id = id;
    this._events = [...seed];
    this.header = { version: 1, id, createdAt: Date.now(), ...header };
    if (withSnapshotEvents) {
      this.snapshotEvents = () => this._events.map((e) => ({ ...e }));
    }
    if (withFirstLiveSeq) this.firstLiveSeq = seed.length;
  }

  get events() {
    return this._events;
  }

  append(event) {
    this._events.push(event);
    return event;
  }
}

export class FakeHost {
  constructor() {
    this.listeners = new Map();
    this.registered = [];
    this.disposers = [];
    const register = (definition) => {
      this.registered.push(definition);
      const dispose = () => {
        this.registered = this.registered.filter((t) => t !== definition);
      };
      this.disposers.push(dispose);
      return dispose;
    };
    // cordis 的服务既通过 ctx.tools 访问，也可通过 ctx.get('tools') 访问。
    this.tools = { register };
    this.services = { tools: this.tools };
  }

  on(event, handler) {
    const list = this.listeners.get(event) ?? [];
    list.push(handler);
    this.listeners.set(event, list);
    const dispose = () => {
      const cur = this.listeners.get(event) ?? [];
      this.listeners.set(event, cur.filter((h) => h !== handler));
    };
    this.disposers.push(dispose);
    return dispose;
  }

  get(name) {
    return this.services[name];
  }

  emit(event, ...args) {
    for (const handler of [...(this.listeners.get(event) ?? [])]) handler(...args);
  }

  tool(name) {
    return this.registered.find((t) => t.name === name);
  }

  /** 模拟一次工具执行：exec 带 agent.session 身份与可取消信号。 */
  async executeTool(name, args = {}, { session = null, signal = new AbortController().signal } = {}) {
    const def = this.tool(name);
    if (def === undefined) throw new Error(`未注册工具 ${name}`);
    const exec = {
      signal,
      timeoutMs: def.timeoutMs,
      callId: `call-${Math.random().toString(36).slice(2, 8)}`,
      agent: session === null ? undefined : { id: session.id, session },
    };
    return def.execute(args, exec);
  }
}

/* --------------------------- 事件构造辅助 --------------------------- */

let seqCounter = 0;

export function resetSeq(n = 0) {
  seqCounter = n;
}

export function ev(type, data = {}, { time = Date.now() } = {}) {
  const e = { seq: seqCounter, time, type, data };
  seqCounter += 1;
  return e;
}

export function userMessage(text, { id = `m${seqCounter}`, sourceKind = 'user' } = {}) {
  return ev('user/message', {
    id,
    role: 'user',
    source: { kind: sourceKind },
    content: [{ type: 'text', text }],
  });
}

export function assistantMessage(text, { id = `a${seqCounter}` } = {}) {
  return ev('assistant/message', {
    message: { id, role: 'assistant', content: [{ type: 'text', text }] },
  });
}

export function toolCall(name, args, callId = `c${seqCounter}`) {
  return ev('tool/call', { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) });
}

export function toolResult(text, callId = `c${seqCounter - 1}`) {
  return ev('tool/result', {
    message: {
      role: 'tool',
      source: { kind: 'tool', callId },
      content: [{ type: 'tool-result', content: [{ type: 'text', text }] }],
    },
  });
}

export function turnStart(turn) {
  return ev('turn/start', { turn });
}

export function turnEnd(turn, reason = { kind: 'completed' }) {
  return ev('turn/end', { turn, reason });
}

export function inboxSpliced(messages) {
  return ev('agent/inbox/spliced', {
    target: 'next-turn',
    inserted: messages,
    removedCount: 0,
  });
}

export function syntheticUserMessage(text, sourceKind = 'agent-instructions') {
  return userMessage(text, { sourceKind });
}
