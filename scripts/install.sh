#!/usr/bin/env bash
# UMCM V2.0 R2.1 S5 — Termux 原生一次性安装脚本（§11.1）。
#
# 不需要 Root、Shizuku、PRoot、公网服务或内网穿透；只监听 127.0.0.1。
# 幂等：重复安装不重新生成身份、不覆盖 config.json、不清空数据库。
# P1-02：任何副作用之前先验证程序目录与数据目录不发生危险重叠。
#
# 用法：
#   bash install.sh [--prefix <程序目录>] [--data-root <数据根>] [--port <n>]
#                   [--mode resident|manual] [--wake-lock on|off]
#                   [--release-wake-lock-on-stop on|off] [--no-start] [--dry-run]
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PREFIX="${UMCM_PREFIX:-$HOME/.umcm}"
DATA_ROOT="${UMCM_DATA_ROOT:-$HOME/.umcm-data}"
PORT="${UMCM_PORT:-8766}"
MODE=""
WAKE_LOCK=""
RELEASE_ON_STOP=""
NO_START=0
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --data-root) DATA_ROOT="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --mode) MODE="$2"; shift 2 ;;
    --wake-lock) WAKE_LOCK="$2"; shift 2 ;;
    --release-wake-lock-on-stop) RELEASE_ON_STOP="$2"; shift 2 ;;
    --no-start) NO_START=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help)
      sed -n '2,14p' "${BASH_SOURCE[0]}"
      exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
run() { if [ "$DRY_RUN" -eq 1 ]; then say "[dry-run] $*"; else "$@"; fi }

# H06：统一锁与安装元数据契约（与 upgrade.sh / uninstall.sh 共用）
# shellcheck source=lib/umcm-common.sh
for _umcm_lib in "$SELF_DIR/lib/umcm-common.sh" "$SELF_DIR/scripts/lib/umcm-common.sh"; do
  if [ -f "$_umcm_lib" ]; then . "$_umcm_lib"; break; fi
done
if ! command -v umcm_lock_acquire >/dev/null 2>&1; then
  echo "缺少统一锁与安装元数据库 lib/umcm-common.sh：拒绝执行（不得退回旧逻辑）。" >&2
  exit 9
fi
trap umcm_lock_release EXIT

# P1-02：规范化实际路径（跟随符号链接）并拒绝危险重叠；产生任何副作用之前执行。
layout_check() {
  node -e '
const p = require("path");
const fs = require("fs");
function realPathOf(target) {
  const abs = p.resolve(target);
  const tail = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length === 0 ? real : p.join(real, ...tail.slice().reverse());
    } catch (e) {
      const parent = p.dirname(cur);
      if (parent === cur) return abs;
      tail.push(p.basename(cur));
      cur = parent;
    }
  }
}
function inside(parent, child) {
  // 只有真正的父级路径段 ".." 或以 "../" 开头的路径才表示向外；
  // "..data" 这类合法目录名不得被误判为外部路径。
  const rel = p.relative(parent, child);
  if (rel === "" || p.isAbsolute(rel)) return false;
  if (rel === ".." || rel.startsWith(".." + p.sep) || rel.startsWith("../")) return false;
  return true;
}
const prefix = realPathOf(process.argv[1]);
const data = realPathOf(process.argv[2]);
if (prefix === data) {
  process.stderr.write(`程序目录与数据目录不能相同：${prefix}\n`);
  process.exit(3);
}
if (inside(prefix, data)) {
  process.stderr.write(`数据目录不能位于程序目录内（卸载/升级会删除数据）：${data} ⊂ ${prefix}\n`);
  process.exit(3);
}
if (inside(data, prefix)) {
  process.stderr.write(`程序目录不能位于数据目录内（删除数据会连带删除程序）：${prefix} ⊂ ${data}\n`);
  process.exit(3);
}
process.stdout.write(`${prefix}\n${data}\n`);
' "$1" "$2"
}

say "== UMCM S5 Termux 安装 =="
say "程序目录：$PREFIX"
say "数据根：  $DATA_ROOT"
say "端口：    127.0.0.1:$PORT（只监听本机）"

# 0) 目录布局安全检查（先于任何写入）
say "-- 目录布局检查"
LAYOUT="$(layout_check "$PREFIX" "$DATA_ROOT")"
PREFIX_REAL="$(printf '%s\n' "$LAYOUT" | sed -n 1p)"
DATA_REAL="$(printf '%s\n' "$LAYOUT" | sed -n 2p)"

# 1) 发行包布局自检
for f in app/package.json app/dist/src/runtime/cli-main.js app/migrations/001.sql app/adapter/dsh-go/package.json; do
  if [ ! -e "$SELF_DIR/$f" ]; then
    echo "发行包不完整，缺少 $f" >&2
    exit 3
  fi
done

# 1.5) 实机首轮缺陷修复：安装冲突检查（先于 preflight 与任何写入）
#   - 同版本 + 同配置 + 正在运行 → 幂等返回（不写程序目录、不改安装标记、不重启）
#   - 运行中但版本或配置不一致 → 退出码 7（不覆盖程序与 installId）
#   - 端口被非 Core 进程占用 → 退出码 4（不结束陌生进程）
#   - 端口上是另一个 Core 实例 → 退出码 4
#   - 端口空闲但数据根锁被持有（实例跑在别的端口）→ 退出码 5
say "-- 安装冲突检查"
MARKER="$PREFIX/.umcm-install.json"
NEW_VERSION="$(node -e 'process.stdout.write(String((require(process.argv[1]) || {}).version ?? ""))' "$SELF_DIR/app/package.json")"

GUARD_RC=0
GUARD_OUT="$(node -e '
const fs = require("fs");
const path = require("path");
const http = require("http");
const net = require("net");
const [prefixReal, dataReal, portStr, newVersion, markerPath] = process.argv.slice(1);
const port = Number(portStr);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}
function probe(pathname, headers) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method: "GET", headers: headers ?? {}, timeout: 1500 },
      (res) => {
        let body = "";
        res.on("data", (c) => { if (body.length < 8192) body += c; });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("timeout", () => { req.destroy(); resolve({ status: 0, body: "" }); });
    req.on("error", () => resolve({ status: 0, body: "" }));
    req.end();
  });
}
function portFreeOnce() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => resolve(true)));
  });
}
// 并发安装到同一端口时，两个安装进程会同时探测该端口，探测套接字会让对方误判
// 「端口被非 Core 进程占用」而以退出码 4 拒绝（而不是被生命周期锁以退出码 5 拒绝）。
// 这里对瞬时探测冲突做有限次重试：真正被占用时仍会如实拒绝。
async function portFree() {
  for (let i = 0; i < 4; i++) {
    if (await portFreeOnce()) return true;
    await new Promise((r) => setTimeout(r, 120 * (i + 1)));
  }
  return false;
}

(async () => {
  if (await portFree()) { process.stdout.write("free\n"); return; }

  const health = await probe("/health", {});
  let isCore = false;
  if (health.status === 200) {
    try {
      const j = JSON.parse(health.body);
      // /health 返回 { status:"ok", apiVersion, instanceId, ready }（apiVersion 为数字）
      isCore = j !== null && typeof j === "object" && j.status === "ok" && typeof j.instanceId === "string";
    } catch { isCore = false; }
  }
  if (!isCore) {
    process.stderr.write(`端口 127.0.0.1:${port} 已被非 Core 进程占用。\n`);
    process.stderr.write("未做任何处理，也不会结束该进程；请先自行停止它，或改用 --port 指定其他端口。\n");
    process.exit(4);
  }

  // 端口上是 Core：用本数据根凭据 + db_id 确认是否属于本安装（与 umcm start 的判定一致）
  const secrets = readJson(path.join(dataReal, "secrets.json"));
  const adapter = secrets !== null && typeof secrets.adapterToken === "string" ? secrets.adapterToken : null;
  let ours = false;
  if (adapter !== null) {
    const st = await probe("/v1/status", { Authorization: `Bearer ${adapter}` });
    if (st.status === 200) {
      try {
        const j = JSON.parse(st.body);
        let dbId = null;
        try { dbId = fs.readFileSync(path.join(dataReal, "state", "db_id"), "utf8").trim(); } catch { dbId = null; }
        ours =
          j !== null && typeof j === "object" && j.ok === true &&
          j.data !== null && typeof j.data === "object" &&
          typeof j.data.dbId === "string" && dbId !== null && j.data.dbId === dbId;
      } catch { ours = false; }
    }
  }
  if (!ours) {
    process.stderr.write(`端口 127.0.0.1:${port} 上运行着另一个 Core 实例（无法用本数据根凭据认证）。\n`);
    process.stderr.write("请先停止它或改用 --port；未修改程序目录与安装标记。\n");
    process.exit(4);
  }

  // 属于本安装：比对配置与版本
  const marker = readJson(markerPath);
  const installed = readJson(path.join(prefixReal, "package.json"));
  const installedVersion = installed !== null && typeof installed.version === "string" ? installed.version : null;
  const sameConfig =
    marker !== null &&
    marker.product === "UMCM" &&
    marker.prefix === prefixReal &&
    marker.dataRoot === dataReal &&
    Number(marker.port) === port;
  if (!sameConfig) {
    process.stderr.write("实例正在运行，但安装标记缺失或与本次配置（程序目录/数据根/端口）不一致。\n");
    process.stderr.write("为避免覆盖运行中实例的程序目录与 installId，已拒绝；请先 umcm stop 再安装。\n");
    process.exit(7);
  }
  if (installedVersion !== newVersion) {
    process.stderr.write(`实例正在运行：已安装版本 ${installedVersion ?? "未知"} 与本次版本 ${newVersion} 不一致。\n`);
    process.stderr.write("为避免覆盖运行中实例的程序目录与 installId，已拒绝；请先 umcm stop 再升级。\n");
    process.exit(7);
  }
  process.stdout.write("idempotent\n");
})();
' "$PREFIX_REAL" "$DATA_REAL" "$PORT" "$NEW_VERSION" "$MARKER")" || GUARD_RC=$?
if [ "$GUARD_RC" -ne 0 ]; then
  say "安装已拒绝（未写入程序目录、未改动安装标记）"
  exit "$GUARD_RC"
fi

if [ "$GUARD_OUT" = "idempotent" ]; then
  say "已存在同版本、同配置的运行中实例（端口 $PORT）：$PREFIX_REAL"
  if [ -n "$MODE" ] || [ -n "$WAKE_LOCK" ] || [ -n "$RELEASE_ON_STOP" ]; then
    ARGS=(mode --data-root "$DATA_ROOT")
    [ -n "$MODE" ] && ARGS+=(--set "$MODE")
    [ -n "$WAKE_LOCK" ] && ARGS+=(--wake-lock "$WAKE_LOCK")
    [ -n "$RELEASE_ON_STOP" ] && ARGS+=(--release-wake-lock-on-stop "$RELEASE_ON_STOP")
    run node "$PREFIX/dist/src/runtime/cli-main.js" "${ARGS[@]}"
  fi
  say "== 安装完成（幂等：未改动程序目录与安装标记，实例继续运行）=="
  exit 0
fi

# G09：统一互斥——不依赖锁文件是否存在，也不做「探测后立即释放」的检查。
# 任意一把相关锁（旧锁或稳定锁）被占用都必须拒绝；锁在本次安装的整个修改区间内持有。
if [ "$DRY_RUN" -eq 0 ]; then
  if ! umcm_lock_acquire "$DATA_REAL"; then
    echo "数据根正被运行中的实例或另一个安装进程占用（锁被持有）：$DATA_REAL" >&2
    echo "请先执行 umcm stop 再安装；未修改程序目录与安装标记。" >&2
    exit 5
  fi
fi

# 1.6) A01：程序目录所有权检查（先于 preflight 与任何写入）
#   非空且没有本产品安装标记确认的目录一律拒绝安装：绝不给已有任意目录补写归属标记，
#   否则默认卸载会递归删除不属于 UMCM 的文件。
say "-- 程序目录所有权检查"
if [ -d "$PREFIX_REAL" ] && [ -n "$(ls -A "$PREFIX_REAL" 2>/dev/null || true)" ]; then
  OWNED_OK=0
  if [ -f "$MARKER" ]; then
    if node -e '
const fs = require("fs");
const [file, prefix] = process.argv.slice(1);
try {
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  process.exit(
    m !== null && typeof m === "object" && m.product === "UMCM" &&
    typeof m.installId === "string" && m.installId.length > 0 &&
    typeof m.prefix === "string" && m.prefix === prefix
      ? 0
      : 1,
  );
} catch { process.exit(1); }
' "$MARKER" "$PREFIX_REAL"; then
      OWNED_OK=1
    fi
  fi
  if [ "$OWNED_OK" -ne 1 ]; then
    echo "程序目录 $PREFIX_REAL 非空且不是本产品确认的安装目录，拒绝安装（未写入任何文件）。" >&2
    echo "请改用空目录，或本产品既有安装目录；如确需使用该目录，请人工清空后重试。" >&2
    exit 8
  fi
fi

# 2) 安装前自检（Node / node:sqlite / FTS5 / flock / 权限 / 空间 / 端口）
say "-- 安装前自检"
run node "$SELF_DIR/app/dist/src/runtime/cli-main.js" preflight --data-root "$DATA_ROOT" --port "$PORT"

# 3) 程序目录（不触碰数据根）
say "-- 安装程序目录"
run mkdir -p "$PREFIX"
run cp -r --preserve=mode,timestamps "$SELF_DIR/app/." "$PREFIX/"

# 4) 安装标记（卸载/升级据此确认「这是本安装」）
#    已有标记且配置一致时保持原样（保留 installId 与安装时间），不重新生成身份。
MARKER_KEEP=0
if [ -f "$MARKER" ]; then
  if node -e '
const fs = require("fs");
const [file, prefix, dataRoot, port] = process.argv.slice(1);
try {
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  process.exit(
    m !== null && typeof m === "object" && m.product === "UMCM" &&
    typeof m.installId === "string" && m.installId.length > 0 &&
    m.prefix === prefix && m.dataRoot === dataRoot && Number(m.port) === Number(port)
      ? 0
      : 1,
  );
} catch { process.exit(1); }
' "$MARKER" "$PREFIX_REAL" "$DATA_REAL" "$PORT"; then
    MARKER_KEEP=1
  fi
fi
INSTALL_ID=""
INSTALLED_AT_MS=""
MANAGED_JSON="[]"
if [ "$MARKER_KEEP" -eq 1 ]; then
  say "-- 保留现有安装标记 $MARKER（installId 与初始安装时间不变）"
  if PREV_MARKER="$(umcm_marker_read "$MARKER" "$PREFIX_REAL" "$DATA_REAL")"; then
    INSTALL_ID="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).installId))' "$PREV_MARKER")"
    INSTALLED_AT_MS="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).installedAtMs))' "$PREV_MARKER")"
    MANAGED_JSON="$(node -e 'const m=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify(Array.isArray(m.managedFiles)?m.managedFiles:[]))' "$PREV_MARKER")"
  fi
elif [ "$DRY_RUN" -eq 1 ]; then
  say "[dry-run] 写入安装标记 $MARKER"
else
  INSTALL_ID="$(node -e 'process.stdout.write(require("crypto").randomUUID())')"
  INSTALLED_AT_MS="$(node -e 'process.stdout.write(String(Date.now()))')"
  umcm_marker_write "$MARKER" "$PREFIX_REAL" "$DATA_REAL" "$PORT" "$INSTALL_ID" "$INSTALLED_AT_MS" "$NEW_VERSION" "$MANAGED_JSON"
fi

# G10：受管开机启动脚本——仅在 Termux:Boot 目录已存在时安装，并用 installId + 哈希登记归属。
BOOT_SCRIPT="$(umcm_boot_path)"
if [ "$DRY_RUN" -eq 0 ] && [ -n "$INSTALL_ID" ] && [ -d "$(dirname "$BOOT_SCRIPT")" ]; then
  if [ -f "$BOOT_SCRIPT" ] && ! grep -q "$UMCM_BOOT_MARKER" "$BOOT_SCRIPT"; then
    say "保留 $BOOT_SCRIPT（不是本产品受管脚本，归属不明确）"
  else
    umcm_boot_render "$PREFIX_REAL" "$DATA_REAL" "$PORT" "$INSTALL_ID" > "$BOOT_SCRIPT"
    chmod 0755 "$BOOT_SCRIPT"
    BOOT_SHA="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$BOOT_SCRIPT")"
    MANAGED_JSON="$(node -e 'process.stdout.write(JSON.stringify([{path: process.argv[1], sha256: process.argv[2], kind: "termux-boot"}]))' "$BOOT_SCRIPT" "$BOOT_SHA")"
    umcm_marker_write "$MARKER" "$PREFIX_REAL" "$DATA_REAL" "$PORT" "$INSTALL_ID" "$INSTALLED_AT_MS" "$NEW_VERSION" "$MANAGED_JSON"
    say "-- 已安装受管开机启动脚本 $BOOT_SCRIPT（归属 installId=$INSTALL_ID）"
  fi
fi

# 5) CLI 包装脚本：默认使用本次安装的数据根与端口，不依赖当前工作目录。
say "-- 生成 CLI 包装"
run mkdir -p "$PREFIX/bin"
write_wrapper() {
  cat > "$1" <<EOF
#!/usr/bin/env bash
# UMCM CLI 包装（由 install.sh / upgrade.sh 生成；卸载时由 uninstall.sh 清理）
# 默认使用安装时配置的数据根与端口，不依赖当前工作目录。
UMCM_CLI="$PREFIX_REAL/dist/src/runtime/cli-main.js"
UMCM_DEFAULT_DATA_ROOT="$DATA_REAL"
UMCM_DEFAULT_PORT="$PORT"
args=("\$@")
has_flag() {
  local f="\$1"; shift
  for a in "\$@"; do
    [ "\$a" = "\$f" ] && return 0
  done
  return 1
}
if ! has_flag --data-root "\${args[@]}"; then args+=(--data-root "\$UMCM_DEFAULT_DATA_ROOT"); fi
if ! has_flag --port "\${args[@]}"; then args+=(--port "\$UMCM_DEFAULT_PORT"); fi
exec node "\$UMCM_CLI" "\${args[@]}"
EOF
  chmod 0755 "$1"
}
if [ "$DRY_RUN" -eq 1 ]; then
  say "[dry-run] 写入 $PREFIX/bin/umcm（默认数据根 $DATA_REAL，端口 $PORT）"
else
  write_wrapper "$PREFIX/bin/umcm"
fi

# G09：文件写入（程序目录、安装标记、受管启动脚本、CLI 包装）已全部完成，
# 这里释放数据根锁——Core 的 init / start / mode 自身会获取同一对锁，
# 持有锁调用 Core 会让初始化被自身互斥拒绝。
umcm_lock_release

# 6) 数据根初始化（幂等：已存在的 config.json / secrets.json / 数据库不会被覆盖）
say "-- 初始化数据根（幂等）"
run node "$PREFIX/dist/src/runtime/cli-main.js" init --data-root "$DATA_ROOT" --port "$PORT"

# 7) 运行模式与唤醒锁（可选）
if [ -n "$MODE" ] || [ -n "$WAKE_LOCK" ] || [ -n "$RELEASE_ON_STOP" ]; then
  ARGS=(mode --data-root "$DATA_ROOT")
  [ -n "$MODE" ] && ARGS+=(--set "$MODE")
  [ -n "$WAKE_LOCK" ] && ARGS+=(--wake-lock "$WAKE_LOCK")
  [ -n "$RELEASE_ON_STOP" ] && ARGS+=(--release-wake-lock-on-stop "$RELEASE_ON_STOP")
  run node "$PREFIX/dist/src/runtime/cli-main.js" "${ARGS[@]}"
fi

# 8) 首次启动
if [ "$NO_START" -eq 0 ]; then
  say "-- 首次启动"
  run node "$PREFIX/dist/src/runtime/cli-main.js" start --data-root "$DATA_ROOT" --port "$PORT"
else
  say "-- 跳过首次启动（--no-start）"
fi

say "== 安装完成 =="
say "CLI：$PREFIX/bin/umcm（默认数据根 $DATA_REAL、端口 $PORT，可加入 PATH：export PATH=\"$PREFIX/bin:\$PATH\"）"
say "所有者 token 与适配器 token 分离存放于 $DATA_ROOT/secrets.json（0600）；所有者 token 不得交给宿主插件。"
say "模型 API Key 需用户显式配置；未配置时 workerState=paused_no_model，档案、手动记忆与本地检索仍可用。"
say "DSH Go 插件请用 app/adapter/dsh-go 目录按宿主插件方式安装（见同目录 README.md 的「安装与配置」一节）。"
