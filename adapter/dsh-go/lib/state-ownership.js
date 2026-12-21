/**
 * HF22 状态目录写入所有权（本地生命周期边界）。
 *
 * 不变量：同一宿主 JS 进程/共享运行域内，同一真实状态目录至多一个
 * 实例有权把状态发布到正式文件（active/checkpoint/recovery）。
 * - owner 资源标识 = 规范化后的状态根目录（realpath 解析符号链接
 *   别名），不是 sourceId/profile 名/模块 import 路径。
 * - registry 经 Symbol.for 挂在 globalThis：同进程模块重载、独立
 *   import 同一目录仍共享同一登记表；普通模块局部 Map 在插件替换
 *   时重新初始化会失去防护，不可接受。
 * - claim 即撤销旧 token（接管不依赖旧 dispose/stop 是否完成）；
 *   release 仅当 registry 当前 token 等于自身时清理，迟到 release
 *   不得抹去后继登记。
 * - HF23 失权一次性通知 onRevoked(cb)：token 切换同步完成，回调
 *   经 microtask 在 claim/revoke 返回后派发（不进入文件发布临界
 *   段、不阻塞新 owner 构造、不在 claim 内重入）；回调抛错/拒绝
 *   被隔离，不撤销新 owner、不影响接管。最终操作判断仍以
 *   isOwner()/operationGate() 的实时检查为准，通知只用于及时
 *   清理待执行 timer/唤醒等待者。
 * - 范围承诺：相同宿主进程、共享 JS 运行域、HF22 实现间接管。
 *   不声称处理独立 OS 进程/不同 JS 隔离域/外部程序直接写入；
 *   HF21 及更早旧代码不遵守本 fence，升级须先退出旧引擎进程。
 */

import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

const REGISTRY_KEY = Symbol.for('umcm.adapter.stateOwnership.v1');

function registry() {
  let reg = globalThis[REGISTRY_KEY];
  if (!(reg instanceof Map)) {
    reg = new Map();
    Object.defineProperty(globalThis, REGISTRY_KEY, {
      value: reg, writable: false, enumerable: false, configurable: false,
    });
  }
  return reg;
}

/**
 * 规范化状态目录：绝对化后对已存在部分做 realpath（符号链接别名
 * 归一），不存在的尾部片段逐级回退到最近已存在祖先再拼接。
 * 不创建目录、不扩大文件访问范围。
 */
export function canonicalStateDir(dir) {
  if (typeof dir !== 'string' || dir.length === 0) {
    throw Object.assign(new Error('state dir must be a non-empty string'), { code: 'state_dir_invalid' });
  }
  let abs = isAbsolute(dir) ? resolve(dir) : resolve(process.cwd(), dir);
  // HF23 P01：已存在路径（重启常态）一次 realpath 即归一别名，
  // 不再 existsSync+realpathSync 双探；不存在才逐级回退祖先。
  try {
    return realpathSync(abs);
  } catch { /* 不存在/不可达：走祖先回退 */ }
  const tail = [];
  while (!existsSync(abs)) {
    const parent = dirname(abs);
    if (parent === abs) break;
    tail.unshift(basename(abs));
    abs = parent;
  }
  let real;
  try {
    real = realpathSync(abs);
  } catch {
    real = abs;
  }
  return tail.length === 0 ? real : join(real, ...tail);
}

/**
 * 安全初始化目录后再次核查实际规范路径：mkdir 后 realpath 必须与
 * claim 前的规范路径一致（目录被替换/别名漂移时以实际路径为准
 * 重新规范化，调用方据此 claim，避免同一目录两份 owner）。
 */
export function ensureCanonicalStateDir(dir) {
  const before = canonicalStateDir(dir);
  mkdirSync(before, { recursive: true });
  try {
    return realpathSync(before);
  } catch {
    return canonicalStateDir(before);
  }
}

/**
 * HF23：登记条目终结（被接管/主动 revoke）后一次性派发失权通知。
 * 调用前 token 切换必须已同步完成；派发经 microtask，回调不在
 * claim/revoke 调用栈内执行，抛错/异步拒绝逐个隔离。
 */
function scheduleRevokedNotification(entry) {
  // 同进程旧版模块登记的条目可能没有通知字段，补齐后不抛错。
  if (!(entry.revokedCallbacks instanceof Set)) entry.revokedCallbacks = new Set();
  if (entry.terminalReason === undefined) entry.terminalReason = null;
  if (entry.revokedNotified || entry.revokedDispatchScheduled) return;
  entry.revokedDispatchScheduled = true;
  queueMicrotask(() => {
    entry.revokedDispatchScheduled = false;
    if (entry.revokedNotified) return;
    entry.revokedNotified = true;
    const callbacks = [...entry.revokedCallbacks];
    entry.revokedCallbacks.clear();
    const info = Object.freeze({ dir: entry.dir, reason: entry.terminalReason });
    for (const cb of callbacks) {
      try {
        const r = cb(info);
        if (r !== null && typeof r === 'object' && typeof r.catch === 'function') {
          r.catch(() => { /* 通知失败不影响接管 */ });
        }
      } catch { /* 通知失败不影响接管 */ }
    }
  });
}

/** 把条目标记为终结并安排一次性通知（token 切换由调用方先行同步完成）。 */
function terminateEntry(entry, reason) {
  if (entry.terminalReason === null) entry.terminalReason = reason;
  entry.status = 'revoked';
  scheduleRevokedNotification(entry);
}

/**
 * 取得目录写权：新 token 登记为 active，旧 token 立即失效
 * （旧实例此后 isOwner()=false，迟到 timer/callback/writer 在
 * 发布段被 fence 拒绝）。返回 handle；token 只服务本地写入隔离，
 * 不进入 Core schema/授权证据/持久化格式。
 */
export function claimStateOwnership(dir, { ensure = true, canonicalDir: preCanonicalDir = null } = {}) {
  // canonicalDir 仅供已 ensureCanonicalStateDir 的内部调用方跳过
  // 重复规范化（HF23 启动单次 inspect 流程）；调用方须保证它
  // 确为该目录的规范路径，否则同一目录可能出现两份登记键。
  const canonicalDir = preCanonicalDir !== null
    ? preCanonicalDir
    : (ensure ? ensureCanonicalStateDir(dir) : canonicalStateDir(dir));
  const reg = registry();
  const token = randomUUID();
  const entry = {
    dir: canonicalDir, token, status: 'active', claimedAtMs: Date.now(),
    revokedCallbacks: new Set(), revokedNotified: false,
    revokedDispatchScheduled: false, terminalReason: null,
  };
  const previous = reg.get(canonicalDir);
  // 同步切换 token：此行之后旧 handle 立即失权；旧条目通知随后
  // 经 microtask 派发，不阻塞本次 claim/新 owner 构造。
  reg.set(canonicalDir, entry);
  if (previous !== undefined && previous !== entry) {
    terminateEntry(previous, 'state_owner_revoked');
  }
  const handle = {
    dir: canonicalDir,
    token,
    /** 当前是否仍持有发布权（registry 当前条目即自身且未终结）。 */
    isOwner() {
      return reg.get(canonicalDir) === entry && entry.status !== 'revoked';
    },
    /** active / draining / revoked（被接管或已终结均为 revoked）。 */
    status() {
      if (reg.get(canonicalDir) !== entry) return 'revoked';
      return entry.status;
    },
    /** 标记 draining：仍是 owner，只允许有界完成已有持久化。 */
    markDraining() {
      if (reg.get(canonicalDir) === entry && entry.status === 'active') {
        entry.status = 'draining';
        return true;
      }
      return false;
    },
    /**
     * HF23 失权一次性通知：被接管（state_owner_revoked）或主动
     * 终结（revoke 的 reason，如 state_finalized）时经 microtask
     * 调用一次，参数 {dir, reason}；已终结后订阅同样异步补发
     * 一次。返回退订函数（派发前退订即不再调用）。
     */
    onRevoked(cb) {
      if (typeof cb !== 'function') {
        throw new TypeError('onRevoked callback must be a function');
      }
      if (entry.revokedNotified) {
        let active = true;
        queueMicrotask(() => {
          if (!active) return;
          try {
            const r = cb(Object.freeze({ dir: canonicalDir, reason: entry.terminalReason }));
            if (r !== null && typeof r === 'object' && typeof r.catch === 'function') r.catch(() => {});
          } catch { /* 通知失败不影响接管 */ }
        });
        return () => { active = false; };
      }
      entry.revokedCallbacks.add(cb);
      if (entry.terminalReason !== null) scheduleRevokedNotification(entry);
      return () => { entry.revokedCallbacks.delete(cb); };
    },
    /**
     * 最终终结写权（dispose）：仅当 registry 当前条目等于自身时
     * 标记 revoked 并清理登记；已被后继接管时不触碰后继登记，
     * 也不重复通知（接管时已通知）。幂等。终结后不可恢复。
     * @param {string} [reason] 通知原因（finalize 传 state_finalized）
     */
    revoke(reason = 'state_owner_revoked') {
      if (reg.get(canonicalDir) === entry) {
        reg.delete(canonicalDir);
        terminateEntry(entry, reason);
        return true;
      }
      return false;
    },
    /** 初始化失败清理自身登记（不复活已被撤销的旧 owner）。 */
    release() {
      return handle.revoke();
    },
  };
  handle.onOwnershipRevoked = handle.onRevoked;
  return handle;
}

/** 只读查询某目录当前登记状态（诊断/测试；不含 token 明文外泄面）。 */
export function ownershipStatus(dir) {
  const canonicalDir = canonicalStateDir(dir);
  const cur = registry().get(canonicalDir);
  if (cur === undefined) return { dir: canonicalDir, status: 'none', claimedAtMs: null };
  return { dir: canonicalDir, status: cur.status, claimedAtMs: cur.claimedAtMs };
}
