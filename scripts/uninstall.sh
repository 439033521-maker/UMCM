#!/usr/bin/env bash
# UMCM V2.0 R2.1 S5 — 卸载脚本（§11.3）。
#
# 默认保留 UMCM 数据库、附件与备份；删除数据库是独立操作，必须显式确认。
# 不删除宿主会话、不删除其他插件、不触碰宿主引擎。
# P1-02：
#   - 任何副作用之前先验证程序目录与数据目录不发生危险重叠；
#   - --purge-data 的 db_id 确认检查在**任何删除之前**完成；
#   - 只清理可确认属于本安装的程序目录、CLI 与启动入口（安装标记 + 内容核对）；
#   - 停止失败或无法确认安全停止时，不继续破坏性清理；
#   - dry-run 不写盘、不删文件。
#
# 用法：
#   bash uninstall.sh [--prefix <程序目录>] [--data-root <数据根>] [--port <n>]
#                     [--purge-data --confirm <db_id>] [--dry-run]
set -euo pipefail

PREFIX="${UMCM_PREFIX:-$HOME/.umcm}"
DATA_ROOT="${UMCM_DATA_ROOT:-$HOME/.umcm-data}"
PORT_ARG=""
PURGE=0
CONFIRM=""
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --prefix) PREFIX="$2"; shift 2 ;;
    --data-root) DATA_ROOT="$2"; shift 2 ;;
    --port) PORT_ARG="$2"; shift 2 ;;
    --purge-data) PURGE=1; shift ;;
    --confirm) CONFIRM="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,18p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

say() { printf '%s\n' "$*"; }
run() { if [ "$DRY_RUN" -eq 1 ]; then say "[dry-run] $*"; else "$@"; fi }

# H06：统一锁与安装元数据契约（与 install.sh / upgrade.sh 共用）
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/umcm-common.sh
for _umcm_lib in "$SELF_DIR/lib/umcm-common.sh" "$SELF_DIR/scripts/lib/umcm-common.sh"; do
  if [ -f "$_umcm_lib" ]; then . "$_umcm_lib"; break; fi
done
if ! command -v umcm_lock_acquire >/dev/null 2>&1; then
  echo "缺少统一锁与安装元数据库 lib/umcm-common.sh：拒绝执行（不得退回旧逻辑）。" >&2
  exit 9
fi
trap umcm_lock_release EXIT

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
if (prefix === data || inside(prefix, data) || inside(data, prefix)) {
  process.stderr.write(`程序目录与数据目录存在危险重叠：prefix=${prefix} data=${data}\n`);
  process.exit(3);
}
process.stdout.write(`${prefix}\n${data}\n`);
' "$1" "$2"
}

say "== UMCM S5 卸载 =="

# 0) 布局安全检查（只读；危险重叠时拒绝任何删除）
LAYOUT="$(layout_check "$PREFIX" "$DATA_ROOT")" || {
  echo "程序目录与数据目录重叠，卸载会连带删除数据：已拒绝执行任何删除。" >&2
  echo "请人工把数据目录移出程序目录（或先单独备份）后再卸载。" >&2
  exit 3
}
PREFIX_REAL="$(printf '%s\n' "$LAYOUT" | sed -n 1p)"
DATA_REAL="$(printf '%s\n' "$LAYOUT" | sed -n 2p)"

MARKER="$PREFIX_REAL/.umcm-install.json"
OWNED=0
PORT="${PORT_ARG:-8766}"
if [ -f "$MARKER" ]; then
  MARKER_PORT="$(node -e 'try{const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m.port??""))}catch{process.stdout.write("")}' "$MARKER" || true)"
  # A01：必须 product / installId / prefix / dataRoot 全部匹配才算「这是本安装」；
  # 只比较 prefix 会让默认卸载递归删除不属于 UMCM 的文件。
  if node -e '
const fs = require("fs");
const [file, prefix, dataRoot] = process.argv.slice(1);
try {
  const m = JSON.parse(fs.readFileSync(file, "utf8"));
  process.exit(
    m !== null && typeof m === "object" &&
    m.product === "UMCM" &&
    typeof m.installId === "string" && m.installId.length > 0 &&
    typeof m.prefix === "string" && m.prefix === prefix &&
    typeof m.dataRoot === "string" && m.dataRoot === dataRoot
      ? 0
      : 1,
  );
} catch { process.exit(1); }
' "$MARKER" "$PREFIX_REAL" "$DATA_REAL"; then
    OWNED=1
  else
    say "安装标记 $MARKER 未能确认属于本安装（需 product=UMCM、installId、prefix、dataRoot 全部匹配）"
  fi
  if [ -n "$MARKER_PORT" ] && [ -z "$PORT_ARG" ]; then PORT="$MARKER_PORT"; fi
fi

# 1) --purge-data 确认检查（必须在任何删除之前完成）
if [ "$PURGE" -eq 1 ]; then
  DB_ID_FILE="$DATA_REAL/state/db_id"
  if [ ! -f "$DB_ID_FILE" ]; then
    echo "未找到 $DB_ID_FILE，无法核对 db_id，拒绝执行（未删除任何文件）。" >&2
    exit 4
  fi
  ACTUAL="$(cat "$DB_ID_FILE")"
  if [ "$CONFIRM" != "$ACTUAL" ]; then
    echo "删除数据库需要 --confirm <db_id>；当前 db_id=$ACTUAL（未删除任何文件）。" >&2
    exit 4
  fi
  say "已核对 db_id=$ACTUAL（数据删除将在最后一步执行）"
fi

# 2) 停止已核实的 Core；无法确认安全停止时不继续破坏性清理
CLI="$PREFIX_REAL/bin/umcm"
port_responds() {
  node -e '
const port = process.argv[1];
fetch(`http://127.0.0.1:${port}/health`)
  .then((r) => process.exit(r.ok ? 0 : 1))
  .catch(() => process.exit(1));
' "$1"
}

if [ -x "$CLI" ] && [ -f "$DATA_REAL/secrets.json" ]; then
  if [ "$DRY_RUN" -eq 1 ]; then
    say "[dry-run] $CLI stop --data-root $DATA_REAL --port $PORT（并确认端口不再响应）"
  else
    if ! "$CLI" stop --data-root "$DATA_REAL" --port "$PORT"; then
      echo "停止失败或无法确认安全停止：未做任何删除。" >&2
      exit 6
    fi
    if port_responds "$PORT"; then
      echo "端口 $PORT 仍有响应，无法确认安全停止：未做任何删除。" >&2
      exit 6
    fi
  fi
else
  if [ "$DRY_RUN" -eq 1 ]; then
    say "[dry-run] 确认端口 $PORT 无响应后才继续"
  elif port_responds "$PORT"; then
    echo "端口 $PORT 有响应但无法确认属于本安装：未做任何删除。" >&2
    exit 6
  fi
fi

# G09：统一互斥——删除区间必须持有与 Core 相同的两把锁（固定顺序），避免与运行实例或并发安装竞争。
if [ "$DRY_RUN" -eq 0 ]; then
  if ! umcm_lock_acquire "$DATA_REAL"; then
    echo "数据根正被运行中的实例或另一个安装进程占用（锁被持有）：$DATA_REAL" >&2
    echo "未做任何删除。" >&2
    exit 5
  fi
fi

# 3) 清理本程序安装的 CLI（仅当内容确实指向本程序目录）
if [ -f "$CLI" ]; then
  if grep -qF "$PREFIX_REAL" "$CLI"; then
    say "删除 $CLI"
    run rm -f "$CLI"
  else
    say "保留 $CLI（内容未指向本程序目录 $PREFIX_REAL，可能属于其他安装）"
  fi
fi

# 4) Termux:Boot 启动入口：按安装身份与受管哈希判定归属（G10）。
#    - 没有受管标记：不是本产品受管脚本（或归属不明确的旧脚本）→ 保留并报告；
#    - 受管标记的 installId 与本安装不一致：属于其他实例 → 保留；
#    - 受管标记匹配但内容已被用户修改（哈希不符）→ 保留并报告；
#    - 全部匹配 → 删除（重复卸载时文件已不存在，天然幂等）。
BOOT_SCRIPT="$(umcm_boot_path)"
if [ -f "$BOOT_SCRIPT" ]; then
  BOOT_INSTALL_ID="$(node -e '
const fs = require("fs");
try {
  const text = fs.readFileSync(process.argv[1], "utf8");
  const m = /^#\s*UMCM-MANAGED-BOOT\s+installId=(\S+)\s*$/m.exec(text);
  process.stdout.write(m === null ? "" : m[1]);
} catch { process.stdout.write(""); }
' "$BOOT_SCRIPT")"
  BOOT_SHA="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(process.argv[1])).digest("hex"))' "$BOOT_SCRIPT")"
  MARKER_INSTALL_ID=""
  MARKER_BOOT_SHA=""
  if [ "$OWNED" -eq 1 ]; then
    MARKER_INSTALL_ID="$(node -e 'const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m.installId??""))' "$MARKER")"
    MARKER_BOOT_SHA="$(node -e '
const fs = require("fs");
try {
  const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  const files = Array.isArray(m.managedFiles) ? m.managedFiles : [];
  const hit = files.find((f) => f && f.kind === "termux-boot");
  process.stdout.write(hit && typeof hit.sha256 === "string" ? hit.sha256 : "");
} catch { process.stdout.write(""); }
' "$MARKER")"
  fi
  if [ -z "$BOOT_INSTALL_ID" ]; then
    say "保留 $BOOT_SCRIPT（未找到受管归属标记：不是本产品受管脚本或归属不明确的旧脚本）"
  elif [ "$OWNED" -ne 1 ] || [ "$BOOT_INSTALL_ID" != "$MARKER_INSTALL_ID" ]; then
    say "保留 $BOOT_SCRIPT（受管 installId=$BOOT_INSTALL_ID 与本安装不一致，可能属于其他实例）"
  elif [ -n "$MARKER_BOOT_SHA" ] && [ "$MARKER_BOOT_SHA" != "$BOOT_SHA" ]; then
    say "保留 $BOOT_SCRIPT（内容已被修改，与安装时登记的哈希不一致；如需删除请人工处理）"
  else
    say "删除 $BOOT_SCRIPT"
    run rm -f "$BOOT_SCRIPT"
  fi
fi

# 5) 程序目录（仅当安装标记确认属于本安装）
if [ -d "$PREFIX_REAL" ]; then
  if [ "$OWNED" -eq 1 ]; then
    say "删除程序目录 $PREFIX_REAL"
    run rm -rf "$PREFIX_REAL"
  else
    say "保留程序目录 $PREFIX_REAL（未找到与本路径匹配的安装标记，无法确认属于本安装）"
    say "如确认可删除，请人工执行：rm -rf $PREFIX_REAL"
  fi
fi

# 6) 数据：默认保留
if [ "$PURGE" -eq 1 ]; then
  say "删除数据根 $DATA_REAL（已核对 db_id）"
  run rm -rf "$DATA_REAL"
else
  say "保留数据根 $DATA_REAL（数据库、附件、备份均未删除）"
  say "如需删除数据库，请显式执行：bash uninstall.sh --purge-data --confirm <db_id>"
fi

say "== 卸载完成 =="
say "未触碰：宿主会话、其他插件、宿主引擎与其配置。"
