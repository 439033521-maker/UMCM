#!/usr/bin/env bash
# UMCM V2.0 R2.1 S5 — 安装 / 升级 / 卸载共用的锁与安装元数据契约（H06）。
#
# 由 install.sh / upgrade.sh / uninstall.sh 共同 source，保证三者使用同一套互斥与归属规则。

# ---- 统一互斥（G09） -------------------------------------------------------
# 与 Core 运行时使用同一对锁、同一加锁顺序（旧锁 → 稳定锁）：
#   旧锁   <数据根>/umcm.lock
#   稳定锁 <数据根>.umcm.lock
# 任意一把被占用都必须拒绝修改；锁在整个关键修改区间内持有，而不是探测后立即释放。
UMCM_LOCK_FDS=()

umcm_lock_paths() {
  local data="$1"
  printf '%s\n%s\n' "$data/umcm.lock" "$data.umcm.lock"
}

# 成功返回 0；锁被占用返回 5（与 Core 的锁冲突退出码一致）。
umcm_lock_acquire() {
  local data="$1"
  local legacy="$data/umcm.lock"
  local stable="$data.umcm.lock"
  mkdir -p "$data" 2>/dev/null || true
  local fd_legacy fd_stable
  # shellcheck disable=SC2093
  exec {fd_legacy}>>"$legacy" || return 5
  # shellcheck disable=SC2093
  exec {fd_stable}>>"$stable" || { exec {fd_legacy}>&-; return 5; }
  if ! flock -n "$fd_legacy"; then
    exec {fd_legacy}>&-; exec {fd_stable}>&-
    return 5
  fi
  if ! flock -n "$fd_stable"; then
    exec {fd_legacy}>&-; exec {fd_stable}>&-
    return 5
  fi
  # 锁文件被删除/替换时，按路径重新打开会得到新的 inode，互斥随之失效；
  # 这里确认 fd 与路径仍指向同一 inode，否则重新获取。
  local i matched=0
  for i in 1 2 3; do
    if node -e '
const fs = require("fs");
const [path, fd] = [process.argv[1], Number(process.argv[2])];
try {
  const byPath = fs.statSync(path);
  const byFd = fs.fstatSync(fd);
  process.exit(byPath.ino === byFd.ino && byPath.dev === byFd.dev ? 0 : 1);
} catch { process.exit(1); }
' "$legacy" "$fd_legacy" && node -e '
const fs = require("fs");
const [path, fd] = [process.argv[1], Number(process.argv[2])];
try {
  const byPath = fs.statSync(path);
  const byFd = fs.fstatSync(fd);
  process.exit(byPath.ino === byFd.ino && byPath.dev === byFd.dev ? 0 : 1);
} catch { process.exit(1); }
' "$stable" "$fd_stable"; then
      matched=1
      break
    fi
    exec {fd_legacy}>&- 2>/dev/null || true
    exec {fd_stable}>&- 2>/dev/null || true
    exec {fd_legacy}>>"$legacy" || return 5
    exec {fd_stable}>>"$stable" || { exec {fd_legacy}>&-; return 5; }
    flock -n "$fd_legacy" || { exec {fd_legacy}>&-; exec {fd_stable}>&-; return 5; }
    flock -n "$fd_stable" || { exec {fd_legacy}>&-; exec {fd_stable}>&-; return 5; }
  done
  # S5 收口：三次 inode 核对均失败时不得继续（否则等于互斥失效却返回成功）。
  # 必须先释放两把文件描述符，再返回与 Core 一致的锁冲突退出码 5。
  if [ "$matched" -ne 1 ]; then
    exec {fd_legacy}>&- 2>/dev/null || true
    exec {fd_stable}>&- 2>/dev/null || true
    UMCM_LOCK_FDS=()
    return 5
  fi
  UMCM_LOCK_FDS=("$fd_legacy" "$fd_stable")
  return 0
}

umcm_lock_release() {
  local fd
  for fd in "${UMCM_LOCK_FDS[@]:-}"; do
    [ -n "$fd" ] && exec {fd}>&- 2>/dev/null || true
  done
  UMCM_LOCK_FDS=()
}

# ---- 安装元数据（G07） -----------------------------------------------------
# 读取并校验安装标记；成功时把 JSON 打印到 stdout，失败返回非 0。
umcm_marker_read() {
  node -e '
const fs = require("fs");
const [file, prefix, dataRoot] = process.argv.slice(1);
let m;
try { m = JSON.parse(fs.readFileSync(file, "utf8")); } catch { process.exit(2); }
if (m === null || typeof m !== "object") process.exit(2);
if (m.product !== "UMCM") process.exit(3);
if (typeof m.installId !== "string" || m.installId.length === 0) process.exit(3);
if (typeof m.installedAtMs !== "number" || !Number.isSafeInteger(m.installedAtMs)) process.exit(3);
if (prefix !== undefined && prefix !== "" && m.prefix !== prefix) process.exit(4);
if (dataRoot !== undefined && dataRoot !== "" && m.dataRoot !== dataRoot) process.exit(4);
process.stdout.write(JSON.stringify(m));
' "$1" "${2:-}" "${3:-}"
}

# 写入安装标记；installId / installedAtMs 必须由调用方显式给出（继承或首次生成），
# 绝不在这里隐式重新生成身份。
umcm_marker_write() {
  local file="$1" prefix="$2" dataRoot="$3" port="$4" installId="$5" installedAtMs="$6" version="$7" managed="$8"
  node -e '
const fs = require("fs");
const [file, prefix, dataRoot, port, installId, installedAtMs, version, managed] = process.argv.slice(1);
const m = {
  product: "UMCM",
  installId,
  prefix,
  dataRoot,
  port: Number(port),
  installedAtMs: Number(installedAtMs),
  version: version || null,
  upgradedAtMs: Date.now(),
};
if (managed && managed.length > 0) {
  try { m.managedFiles = JSON.parse(managed); } catch { m.managedFiles = []; }
}
fs.writeFileSync(file, JSON.stringify(m, null, 2) + "\n", { mode: 0o600 });
' "$file" "$prefix" "$dataRoot" "$port" "$installId" "$installedAtMs" "$version" "$managed"
}

# ---- 受管开机启动脚本（G10） -----------------------------------------------
UMCM_BOOT_MARKER="UMCM-MANAGED-BOOT"

umcm_boot_path() {
  printf '%s\n' "${UMCM_BOOT_DIR:-$HOME/.termux/boot}/umcm-boot.sh"
}

# 生成受管启动脚本内容（绝对路径 + installId 归属标记）。
umcm_boot_render() {
  local prefix="$1" dataRoot="$2" port="$3" installId="$4"
  cat <<EOF
#!/usr/bin/env bash
# $UMCM_BOOT_MARKER installId=$installId
# 由 UMCM install.sh 生成并登记在安装标记的 managedFiles 中；卸载时按归属与哈希清理。
# 用户修改后哈希不再匹配，卸载将保留并明确报告。
set -euo pipefail
PREFIX="$prefix"
DATA_ROOT="$dataRoot"
PORT="$port"
sleep 5
exec node "\$PREFIX/dist/src/runtime/cli-main.js" start --data-root "\$DATA_ROOT" --port "\$PORT"
EOF
}

# ---------------------------------------------------------------------------
# S5-RC R01 / R02：数据库真实状态、程序可支持 schema 集合与服务状态探测。
#
# 约定：
#   - 回滚决策只依据数据库真实状态（meta.schema_version），不依据 state/schema_version 文件；
#   - 外部状态文件只作为「一致性核对」对象参与报告，不单独决定任何动作；
#   - 任何「无法确认」都必须显式表示为 UNKNOWN / UNREADABLE，禁止用零值或空值冒充正常。
# ---------------------------------------------------------------------------

# umcm_db_probe <数据根> —— 只读打开 <数据根>/state/umcm.sqlite，输出单行 JSON。
#   state: ABSENT | OK | UNREADABLE
#   schemaVersion: 数据库 meta.schema_version 的真实值（state!=OK 时为 null）
#   quickCheck: "ok" 或错误摘要（state!=OK 时为 null）
# 不写库、不加写锁；数据库被占用时只读连接仍可读取（WAL）。
umcm_db_probe() {
  node -e '
const fs = require("fs");
const path = require("path");
const out = { state: "UNREADABLE", schemaVersion: null, quickCheck: null, detail: null };
try {
  const file = path.join(process.argv[1], "state", "umcm.sqlite");
  if (!fs.existsSync(file)) {
    out.state = "ABSENT";
    process.stdout.write(JSON.stringify(out));
    process.exit(0);
  }
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=3000");
    const hasMeta = db.prepare("SELECT name FROM sqlite_master WHERE type=? AND name=?").get("table", "meta");
    if (hasMeta === undefined) {
      out.state = "OK";
      out.schemaVersion = null;
      out.detail = "NO_META_TABLE";
    } else {
      const row = db.prepare("SELECT value FROM meta WHERE key=?").get("schema_version");
      out.state = "OK";
      out.schemaVersion = row === undefined ? null : String(row.value);
    }
    try {
      const qc = db.prepare("PRAGMA quick_check").all();
      out.quickCheck = qc.length === 1 && String(qc[0].quick_check) === "ok" ? "ok" : "failed";
    } catch (e) {
      out.quickCheck = "failed";
    }
    db.close();
  } catch (e) {
    try { db.close(); } catch {}
    out.state = "UNREADABLE";
    out.detail = String((e && e.message) || e).slice(0, 300);
  }
} catch (e) {
  out.state = "UNREADABLE";
  out.detail = String((e && e.message) || e).slice(0, 300);
}
process.stdout.write(JSON.stringify(out));
' "$1"
}

# umcm_program_schema <程序目录> —— 读取该程序自身声明的 schema 支持集合（dist/src/core/migrate.js）。
#   输出单行 JSON：{ ok: true, current, supported: [...] } 或 { ok: false, detail }
# 程序目录不可用（损坏 / 未构建）时 ok=false：任何依赖它的兼容性判断都必须是 UNKNOWN。
umcm_program_schema() {
  node -e '
const path = require("path");
const out = { ok: false, current: null, supported: [], detail: null };
try {
  const m = require(path.join(process.argv[1], "dist", "src", "core", "migrate.js"));
  const cur = String(m.SCHEMA_VERSION ?? "");
  const prev = Array.isArray(m.PREVIOUS_SCHEMA_VERSIONS) ? m.PREVIOUS_SCHEMA_VERSIONS.map(String) : [];
  if (cur.length === 0) throw new Error("SCHEMA_VERSION 缺失");
  out.ok = true;
  out.current = cur;
  out.supported = [cur, ...prev];
} catch (e) {
  out.detail = String((e && e.message) || e).slice(0, 300);
}
process.stdout.write(JSON.stringify(out));
' "$1"
}

# umcm_service_probe <cli-main.js> <数据根> <端口> —— 通过 Core 自身 CLI status --json
# 观察服务是否真实运行。输出单行 JSON：{ running, exitCode, instanceId, pid, schemaVersion, dbId, detail }
# running 只在 status 成功且返回可解析的运行摘要时为 true；退出码 0 本身不作为唯一依据。
umcm_service_probe() {
  node -e '
const { spawnSync } = require("child_process");
const [cli, data, port] = process.argv.slice(1);
const r = spawnSync(process.execPath, [cli, "status", "--json", "--data-root", data, "--port", String(port)], { encoding: "utf8" });
let json = null;
try { json = JSON.parse(r.stdout); } catch { json = null; }
const running = r.status === 0 && json !== null && typeof json === "object" && typeof json.instanceId === "string" && json.instanceId.length > 0;
process.stdout.write(JSON.stringify({
  running,
  exitCode: r.status === null ? -1 : r.status,
  instanceId: json && typeof json.instanceId === "string" ? json.instanceId : null,
  pid: json && typeof json.pid === "number" ? json.pid : null,
  schemaVersion: json && typeof json.schemaVersion === "string" ? json.schemaVersion : null,
  dbId: json && typeof json.dbId === "string" ? json.dbId : null,
  detail: running ? null : String(r.stderr || r.stdout || "").trim().slice(0, 300),
}));
' "$1" "$2" "$3"
}

# umcm_json_field <字段名> —— 从 stdin 的单行 JSON 中取出字符串字段（缺失/非字符串输出空串）。
umcm_json_field() {
  node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  try {
    const j = JSON.parse(s);
    const v = j[process.argv[1]];
    process.stdout.write(v === null || v === undefined ? "" : String(v));
  } catch {
    process.stdout.write("");
  }
});
' "$1"
}

# umcm_schema_supported <schema 版本> <支持集合 JSON> —— 该版本是否在程序支持集合内。
# 返回 0=支持；1=不支持；2=无法确认（集合不可用或版本为空）。
umcm_schema_supported() {
  local ver="$1" json="$2" ok supported
  ok="$(printf '%s' "$json" | umcm_json_field ok)"
  supported="$(printf '%s' "$json" | node -e '
let s = "";
process.stdin.on("data", (d) => { s += d; });
process.stdin.on("end", () => {
  try {
    const j = JSON.parse(s);
    process.stdout.write(Array.isArray(j.supported) ? j.supported.map(String).join(" ") : "");
  } catch { process.stdout.write(""); }
});
')"
  if [ "$ok" != "true" ] || [ -z "$supported" ]; then return 2; fi
  if [ -z "$ver" ]; then return 2; fi
  case " $supported " in
    *" $ver "*) return 0 ;;
    *) return 1 ;;
  esac
}
