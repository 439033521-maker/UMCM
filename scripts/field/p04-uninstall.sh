#!/usr/bin/env bash
# P04 实机卸载/停用取证脚本（S5-RC R05 修复版）
#
# 覆盖：插件停用、插件卸载、Core 停止、Core 卸载、UMCM 数据保留、卸载范围边界。
# 只采集证据；不删除宿主会话、不删除其他插件。
#
# 【预演与实际验证严格区分】
#   默认（预演）：只执行 --dry-run，不做任何破坏性操作，不写盘不删文件。
#   --apply：实际执行插件卸载、Core 停止与 Core 卸载，并做卸载后核对。
#
# 【独立测试环境】
#   默认在 --work-dir（缺省为新建的 /tmp/umcm-p04-XXXXXX）下使用独立的程序目录、
#   数据根与插件目录；不会作用于 $HOME/.umcm / $HOME/.umcm-data 等现有生产数据。
#   若显式传入的路径指向默认生产路径，必须同时给出 --allow-production。
#
# 【脚本定位】
#   安装后卸载入口位于 <prefix>/scripts/uninstall.sh（安装时 app/. 整体复制到 prefix）；
#   适配器卸载入口位于 <prefix>/adapter/dsh-go/scripts/uninstall.mjs。
#
# 用法：
#   bash p04-uninstall.sh --out <证据文件> [--apply] [--profile <cordis.yml>] [--plugin-dir <dir>]
#                         [--prefix <dir>] [--data-root <dir>] [--port <n>]
#                         [--work-dir <dir>] [--allow-production]
set -uo pipefail

OUT="./p04-evidence.txt"
APPLY=0
PROFILE=""
PLUGIN_DIR=""
PREFIX=""
DATA_ROOT=""
PORT="${UMCM_PORT:-8766}"
WORK_DIR=""
ALLOW_PRODUCTION=0

while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --profile) PROFILE="$2"; shift 2 ;;
    --plugin-dir) PLUGIN_DIR="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --data-root) DATA_ROOT="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --work-dir) WORK_DIR="$2"; shift 2 ;;
    --allow-production) ALLOW_PRODUCTION=1; shift ;;
    -h|--help) sed -n '2,24p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

if [ -z "$WORK_DIR" ] && [ -z "$PREFIX" ] && [ -z "$DATA_ROOT" ]; then
  WORK_DIR="$(mktemp -d /tmp/umcm-p04-XXXXXX)"
fi
if [ -n "$WORK_DIR" ]; then
  mkdir -p "$WORK_DIR"
  PREFIX="${PREFIX:-$WORK_DIR/.umcm}"
  DATA_ROOT="${DATA_ROOT:-$WORK_DIR/.umcm-data}"
  PLUGIN_DIR="${PLUGIN_DIR:-$WORK_DIR/plugins}"
fi
PROD_PREFIX="${UMCM_PREFIX:-$HOME/.umcm}"
PROD_DATA="${UMCM_DATA_ROOT:-$HOME/.umcm-data}"
if { [ "$PREFIX" = "$PROD_PREFIX" ] || [ "$DATA_ROOT" = "$PROD_DATA" ]; } && [ "$ALLOW_PRODUCTION" -ne 1 ]; then
  echo "拒绝执行：目标指向现有生产路径（$PREFIX / $DATA_ROOT）。请使用 --work-dir 或 --allow-production。" >&2
  exit 2
fi

: > "$OUT"
log() { printf '%s %s\n' "$(date -Is)" "$*" | tee -a "$OUT" >/dev/null; }

log "P04 开始 mode=$( [ "$APPLY" -eq 1 ] && echo '实际卸载验证' || echo '卸载预演（不做任何破坏性操作）' )"
log "环境：$(uname -a)"
log "prefix=$PREFIX dataRoot=$DATA_ROOT port=$PORT pluginDir=${PLUGIN_DIR:-未提供} profile=${PROFILE:-未提供}"
log "workDir=${WORK_DIR:-未使用}"

# ---- 脚本定位（R05：修正安装后脚本路径）----
UNINSTALL_SH=""
for cand in "$PREFIX/scripts/uninstall.sh" "$PREFIX/uninstall.sh"; do
  if [ -f "$cand" ]; then UNINSTALL_SH="$cand"; break; fi
done
ADAPTER_UNINSTALL="$PREFIX/adapter/dsh-go/scripts/uninstall.mjs"
log "定位：uninstall.sh=${UNINSTALL_SH:-未找到（$PREFIX/scripts/uninstall.sh）}"
log "定位：adapter uninstall=${ADAPTER_UNINSTALL}"
if [ -n "$UNINSTALL_SH" ]; then
  log "定位核对：$PREFIX/../scripts/uninstall.sh 属于安装前发行包路径，安装后不存在（$( [ -f "$PREFIX/../scripts/uninstall.sh" ] && echo '存在，异常' || echo '已确认不存在' )）"
fi

CLI=(node "$PREFIX/dist/src/runtime/cli-main.js")

# ---- 卸载范围基线快照 ----
snapshot_scope() { # <标签>
  local tag="$1"
  log "SCOPE $tag"
  if [ -n "$PLUGIN_DIR" ] && [ -d "$PLUGIN_DIR" ]; then
    log "  pluginDirEntries=$(ls -1 "$PLUGIN_DIR" 2>/dev/null | tr '\n' ' ')"
    log "  pluginDirNonUmcm=$(ls -1 "$PLUGIN_DIR" 2>/dev/null | grep -v 'umcm' | tr '\n' ' ')"
  else
    log "  pluginDir=unavailable（未提供或不存在）"
  fi
  if [ -n "$PROFILE" ] && [ -f "$PROFILE" ]; then
    log "  profileSha256=$(sha256sum "$PROFILE" 2>/dev/null | awk '{print $1}')"
    log "  profileOtherPlugins=$(grep -E '^\s*-\s*(name|id):' "$PROFILE" 2>/dev/null | grep -vi 'umcm' | tr '\n' ' ')"
  else
    log "  profile=unavailable（未提供或不存在）"
  fi
  log "  dataRoot=$( [ -d "$DATA_ROOT" ] && echo exists || echo missing )"
  log "  dbFile=$( [ -f "$DATA_ROOT/state/umcm.sqlite" ] && echo exists || echo missing )"
}

snapshot_scope "卸载前"

# ---- 1) 插件停用与卸载 ----
log "1) 插件停用/卸载"
if [ -n "$PROFILE" ] || [ -n "$PLUGIN_DIR" ]; then
  ARGS=()
  [ -n "$PROFILE" ] && ARGS+=(--profile "$PROFILE")
  # uninstall.mjs 的 --plugin-dir 必须是「指向本插件的符号链接」本身。
  # 若调用方给的是插件目录（宿主常见布局），这里解析出其中指向本插件的链接后再传入；
  # 解析不到时仍按原样传入，由 uninstall.mjs 自行判定并明确报告。
  PLUGIN_LINK="$PLUGIN_DIR"
  if [ -n "$PLUGIN_DIR" ] && [ -d "$PLUGIN_DIR" ] && [ ! -L "$PLUGIN_DIR" ]; then
    for entry in "$PLUGIN_DIR"/*; do
      [ -L "$entry" ] || continue
      target="$(readlink -f "$entry" 2>/dev/null || true)"
      [ -n "$target" ] || continue
      case "$target" in
        "$PREFIX"/adapter/dsh-go*) PLUGIN_LINK="$entry"; break ;;
      esac
    done
    if [ "$PLUGIN_LINK" != "$PLUGIN_DIR" ]; then
      log "  解析到本插件链接：$PLUGIN_LINK → $(readlink -f "$PLUGIN_LINK" 2>/dev/null || echo unknown)"
    else
      log "  未在 $PLUGIN_DIR 下找到指向本插件的符号链接：按目录原样传入，由 uninstall.mjs 判定"
    fi
  fi
  [ -n "$PLUGIN_DIR" ] && ARGS+=(--plugin-dir "$PLUGIN_LINK")
  node "$ADAPTER_UNINSTALL" "${ARGS[@]}" --dry-run >>"$OUT" 2>&1
  log "uninstall.mjs --dry-run exit=$?"
  if [ "$APPLY" -eq 1 ]; then
    log "插件停用：$(command -v dsh >/dev/null 2>&1 && echo '检测到 dsh，可人工执行 dsh plugin disable umcm-dsh-go' || echo '未检测到宿主 CLI（dsh），插件停用由真实宿主验收确认')"
    node "$ADAPTER_UNINSTALL" "${ARGS[@]}" >>"$OUT" 2>&1
    log "uninstall.mjs（实际）exit=$?"
  else
    log "预演模式：不执行实际插件卸载"
  fi
else
  log "未提供 --profile/--plugin-dir：跳过插件卸载（请按宿主文档停用插件后记录）"
fi

# ---- 2) Core 停止 ----
log "2) Core 停止（不强行停止宿主应用）"
"${CLI[@]}" stop --data-root "$DATA_ROOT" --port "$PORT" >>"$OUT" 2>&1
log "stop exit=$?"
if [ "$APPLY" -eq 1 ]; then
  log "stop 后服务状态=$(node "$PREFIX/dist/src/runtime/cli-main.js" status --json --data-root "$DATA_ROOT" --port "$PORT" 2>&1 | tr '\n' ' ')"
else
  log "预演模式：stop 仅为取证调用；若需完全预演请勿在生产实例上运行本脚本"
fi

# ---- 3) 宿主独立运行（人工）----
log "3) 宿主独立运行：请在宿主中发起一次普通对话，确认不依赖 UMCM（真实宿主验收确认，人工记录）"

# ---- 4) Core 卸载 ----
log "4) Core 卸载（默认保留数据）"
if [ -n "$UNINSTALL_SH" ]; then
  if [ "$APPLY" -eq 1 ]; then
    bash "$UNINSTALL_SH" --prefix "$PREFIX" --data-root "$DATA_ROOT" --dry-run >>"$OUT" 2>&1
    log "uninstall.sh --dry-run exit=$?"
    bash "$UNINSTALL_SH" --prefix "$PREFIX" --data-root "$DATA_ROOT" >>"$OUT" 2>&1
    log "uninstall.sh（实际，默认保留数据）exit=$?"
  else
    bash "$UNINSTALL_SH" --prefix "$PREFIX" --data-root "$DATA_ROOT" --dry-run >>"$OUT" 2>&1
    log "uninstall.sh --dry-run exit=$?（预演模式，不执行实际卸载）"
  fi
else
  log "未找到卸载入口：跳过 Core 卸载（不得据此判定卸载通过）"
fi

# ---- 5) 卸载后核对 ----
snapshot_scope "卸载后"
log "5) UMCM 原有数据保留核对"
if [ -f "$DATA_ROOT/state/umcm.sqlite" ]; then
  log "数据库仍存在：$(ls -l "$DATA_ROOT/state/umcm.sqlite" | awk '{print $5" bytes"}')"
  log "只读探针=$(node -e '
const { DatabaseSync } = require("node:sqlite");
try {
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  const v = db.prepare("SELECT value FROM meta WHERE key=?").get("schema_version");
  const n = db.prepare("SELECT COUNT(*) AS c FROM events").get();
  console.log(JSON.stringify({ readable: true, schema: v?.value ?? null, events: n.c }));
  db.close();
} catch (err) { console.log(JSON.stringify({ readable: false, reason: String(err && err.message ? err.message : err) })); }' "$DATA_ROOT/state/umcm.sqlite" 2>/dev/null || echo '{"readable":false,"reason":"unavailable(node:sqlite 不可用)"}')"
else
  log "数据库不存在：未使用 --purge-data 时属于异常，请记录"
fi

log "6) 卸载范围边界核对（其他插件与宿主会话）"
log "  说明：宿主会话数据由宿主自身管理，本脚本不触碰；其他插件条目应与卸载前一致（见上方 SCOPE 快照对比）"
log "  人工核对项：真实宿主中会话列表与其他插件是否完好（真实宿主验收确认）"
log "P04 结束"
