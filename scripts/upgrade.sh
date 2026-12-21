#!/usr/bin/env bash
# UMCM V2.0 R2.1 S5 — 升级脚本（§11.3）。
#
# 升级前提供本地备份；按 schema migration 顺序执行（由 Core 启动时按 migrations/ 目录顺序应用）；
# 当前 schema 无需新增 migration 时不人为增加；新版本数据库拒绝旧程序写入；
# 失败保留当前数据与错误报告。Go 插件独立于 Core 更新，本脚本不动插件。
# P1-02：任何副作用之前先验证程序目录与数据目录不发生危险重叠；
# P1-04：升级后的 CLI 仍默认使用安装时配置的数据根与端口（不依赖当前工作目录）。
#
# S5-RC R01 / R02 收口：
#   1. 升级前只读记录：原服务是否运行、实例身份（installId / instanceId / pid）、数据根、端口、
#      程序版本、数据库真实 schema 版本（meta.schema_version）与外部状态文件。
#   2. 回滚决策只依据**数据库真实状态**与**旧程序自己声明的支持集合**；
#      state/schema_version 文件只参与一致性核对，不单独决定任何动作。
#   3. 失败后恢复升级前的服务运行状态：
#        - 升级前运行中 → 回滚后启动旧程序并做真实健康检查（进程 + 身份 + 数据库可读 + schema）；
#        - 升级前已停止 → 绝不擅自启动；
#        - 无法确认数据库兼容 → 不回滚、不启动，保留现状与备份并输出人工恢复指引。
#   4. 恢复启动前必须先释放生命周期锁（Core 启动自身要取同一对锁），避免死锁。
#   5. --no-start 只影响**正常成功路径**；失败恢复始终还原升级前的运行状态。
#
# 退出码：
#    0 升级成功
#    2 参数错误            3 布局/发行包问题      5 锁冲突      6 停止旧 Core 失败
#    8 安装身份不可用      9 缺少统一锁库        12 升级前检查拒绝（未做任何改动）
#   10 升级失败，已回滚且服务运行状态已恢复（或升级前本就未运行，未启动）
#   11 升级失败，已回滚但服务状态未恢复（需要人工恢复）
#   12 升级失败，未回滚：数据库不兼容或无法确认（需要人工恢复）
#   13 升级失败，回滚操作本身失败（需要人工恢复）
#
# 用法：
#   bash upgrade.sh --from <新发行包目录> [--prefix <程序目录>] [--data-root <数据根>]
#                   [--port <n>] [--no-start]
set -euo pipefail

FROM=""
PREFIX="${UMCM_PREFIX:-$HOME/.umcm}"
DATA_ROOT="${UMCM_DATA_ROOT:-}"
PORT="${UMCM_PORT:-}"
NO_START=0

while [ $# -gt 0 ]; do
  case "$1" in
    --from) FROM="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --data-root) DATA_ROOT="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --no-start) NO_START=1; shift ;;
    -h|--help) sed -n '2,40p' "${BASH_SOURCE[0]}" | sed -n '/^# /p' | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

if [ -z "$FROM" ] || [ ! -d "$FROM/app" ]; then
  echo "需要 --from <新发行包目录>（其中包含 app/）" >&2
  exit 2
fi

say() { printf '%s\n' "$*"; }

# H06：统一锁与安装元数据契约（与 install.sh / uninstall.sh 共用）
SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/umcm-common.sh
for _umcm_lib in "$SELF_DIR/lib/umcm-common.sh" "$SELF_DIR/scripts/lib/umcm-common.sh"; do
  if [ -f "$_umcm_lib" ]; then . "$_umcm_lib"; break; fi
done
if ! command -v umcm_lock_acquire >/dev/null 2>&1; then
  echo "缺少统一锁与安装元数据库 lib/umcm-common.sh：拒绝执行（不得退回旧逻辑）。" >&2
  exit 9
fi

# S5 收口：单一 EXIT 处理器同时负责释放锁、失败恢复与服务状态恢复；
# 不得在后续阶段用新的 trap 覆盖回滚处理器（否则失败时只剩提示、没有实际恢复）。
FAIL_STAGE="准备阶段"
SWAPPED=0
STOPPED=0
# TOUCHED：本次升级是否已经产生需要恢复的副作用（停止了服务或切换了程序目录）。
# 回滚会把 SWAPPED 归零，因此「是否需要恢复」必须用独立标志判定，不能用 SWAPPED/STOPPED 推断。
TOUCHED=0
PREV_DIR=""
STAGE=""
BACKUP_DIR=""
FINAL_RC=""
RESTORE_RESULT=""

# ---- 升级前状态（全部只读采集，失败前不得改动任何东西） ----
PREV_WAS_RUNNING=0
PREV_INSTANCE_ID=""
PREV_PID=""
PREV_MARKER_VERSION=""
PREV_PROGRAM_VERSION=""
PREV_DB_JSON=""
PREV_DB_STATE=""
PREV_DB_SCHEMA=""
PREV_STATE_FILE=""
OLD_SCHEMA_JSON=""
NEW_SCHEMA_JSON=""

db_field() { printf '%s' "$1" | umcm_json_field "$2"; }

schema_file_of() {
  if [ -f "$DATA_REAL/state/schema_version" ]; then
    cat "$DATA_REAL/state/schema_version" 2>/dev/null || printf ''
  else
    printf 'MISSING'
  fi
}

# 记录当前数据库真实状态（只读，不写库）。
capture_db_state() {
  PREV_DB_JSON="$(umcm_db_probe "$DATA_REAL")"
  PREV_DB_STATE="$(db_field "$PREV_DB_JSON" state)"
  PREV_DB_SCHEMA="$(db_field "$PREV_DB_JSON" schemaVersion)"
  PREV_STATE_FILE="$(schema_file_of)"
}

# 真实健康检查：不得仅凭目录存在或命令退出码为零判定服务恢复成功。
# 返回 0 = 全部核对通过；否则打印未通过项并返回 1。
verify_service() {
  local cli="$1" expect_version="$2" label="$3"
  local probe running pid instance dbjson dbstate dbschema db_id cmdline ver fail=0
  probe="$(umcm_service_probe "$cli" "$DATA_REAL" "$PORT")"
  running="$(db_field "$probe" running)"
  pid="$(db_field "$probe" pid)"
  instance="$(db_field "$probe" instanceId)"
  if [ "$running" != "true" ]; then
    say "健康检查未通过（$label）：Core 未响应或状态不可解析：$(db_field "$probe" detail)"
    return 1
  fi
  if [ -z "$pid" ] || [ ! -d "/proc/$pid" ]; then
    say "健康检查未通过（$label）：进程 $pid 不存在"
    return 1
  fi
  cmdline="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || printf '')"
  case "$cmdline" in
    *"$PREFIX_REAL/dist/src/runtime/main.js"*) : ;;
    *)
      say "健康检查未通过（$label）：进程 $pid 的命令行不是本程序目录的常驻 Core：$cmdline"
      fail=1 ;;
  esac
  db_id="$(cat "$DATA_REAL/state/db_id" 2>/dev/null || printf '')"
  if [ -z "$db_id" ] || [ "$(db_field "$probe" dbId)" != "$db_id" ]; then
    say "健康检查未通过（$label）：数据库身份与数据根不一致（期望 $db_id，实际 $(db_field "$probe" dbId)）"
    fail=1
  fi
  dbjson="$(umcm_db_probe "$DATA_REAL")"
  dbstate="$(db_field "$dbjson" state)"
  dbschema="$(db_field "$dbjson" schemaVersion)"
  if [ "$dbstate" != "OK" ]; then
    say "健康检查未通过（$label）：数据库不可读（state=$dbstate）"
    fail=1
  elif [ "$(db_field "$probe" schemaVersion)" != "$dbschema" ]; then
    say "健康检查未通过（$label）：运行实例 schema=$(db_field "$probe" schemaVersion) 与数据库真实 schema=$dbschema 不一致"
    fail=1
  fi
  ver="$(node -e 'try{process.stdout.write(String(require(process.argv[1]).version??""))}catch{process.stdout.write("")}' "$PREFIX_REAL/package.json")"
  if [ -n "$expect_version" ] && [ "$ver" != "$expect_version" ]; then
    say "健康检查未通过（$label）：程序版本 $ver 与预期 $expect_version 不一致"
    fail=1
  fi
  if [ "$fail" -ne 0 ]; then return 1; fi
  say "健康检查通过（$label）：instanceId=$instance pid=$pid 程序版本=$ver 数据库 schema=$dbschema"
  return 0
}

# 恢复升级前的服务运行状态。只能在锁已释放之后调用。
restore_service_state() {
  local old_cli="$PREFIX_REAL/dist/src/runtime/cli-main.js"
  if [ "$PREV_WAS_RUNNING" -ne 1 ]; then
    say "-- 升级前服务未运行：按原状态保持停止（不擅自启动）。"
    return 0
  fi
  if [ "$STOPPED" -ne 1 ]; then
    say "-- 升级前服务仍在运行（本次失败发生在停止之前）：不做任何启停。"
    return 0
  fi
  if [ ! -f "$old_cli" ]; then
    say "-- 需要人工恢复：程序目录 $PREFIX_REAL 中没有可用的 CLI，无法自动恢复运行状态。"
    return 1
  fi
  say "-- 恢复升级前的运行状态：启动升级前的程序（端口 $PORT）"
  # 死锁规避：Core 启动自身要取同一对生命周期锁；调用前锁必须已释放（on_exit 已先释放）。
  umcm_lock_release 2>/dev/null || true
  if ! node "$old_cli" start --data-root "$DATA_REAL" --port "$PORT"; then
    say "-- 自动恢复启动失败：服务未恢复。"
    return 1
  fi
  if ! verify_service "$old_cli" "$PREV_PROGRAM_VERSION" "失败恢复"; then
    return 1
  fi
  return 0
}

handle_failure() {
  local rc="$1"
  say "== 升级失败（退出码 $rc）=="
  say "失败阶段：$FAIL_STAGE"
  if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then
    rm -rf "$STAGE"
    say "已清理临时目录：$STAGE"
  fi

  local rolled_back=0 rollback_refused=0 rollback_failed=0 reason=""
  if [ "$SWAPPED" -eq 1 ] && [ -n "$PREV_DIR" ] && [ -d "$PREV_DIR" ]; then
    # ---- R02：回滚决策以数据库真实状态为准 ----
    local now_json now_state now_schema old_ok
    now_json="$(umcm_db_probe "$DATA_REAL")"
    now_state="$(db_field "$now_json" state)"
    now_schema="$(db_field "$now_json" schemaVersion)"
    old_ok="$(umcm_schema_supported "$now_schema" "$OLD_SCHEMA_JSON" && printf 'yes' || printf 'no')"
    if [ "$now_state" = "UNREADABLE" ]; then
      rollback_refused=1
      reason="数据库当前不可读（state=UNREADABLE）：无法确认旧程序与数据库的兼容性。"
    elif [ "$now_state" = "ABSENT" ]; then
      rollback_refused=1
      reason="数据库文件不存在（state=ABSENT）：无法确认数据状态，按人工恢复处理。"
    elif [ "$old_ok" = "no" ]; then
      rollback_refused=1
      if [ -n "$PREV_DB_SCHEMA" ] && [ "$now_schema" != "$PREV_DB_SCHEMA" ]; then
        reason="数据库 schema 已由 $PREV_DB_SCHEMA 变为 $now_schema（不可逆迁移已完成）。"
      else
        reason="数据库 schema=$now_schema 不在旧程序支持集合内，旧程序无法安全接管该数据库。"
      fi
    else
      # S5-M1.1-Final F05：失败可能发生在「新程序已真实启动」之后（例如健康检查失败）。
      # 此时新 Core 仍在运行并持有端口与数据根锁，而下面会删除它的程序目录并启动旧程序。
      # 回滚前必须先尽力停止当前程序，避免残留进程与已恢复的旧程序争用同一数据根。
      # 仅在确定要回滚时执行；回滚被拒绝（数据库不兼容）时保持现状，不做任何启停。
      say "-- 回滚前停止当前程序（尽力而为）：$PREFIX_REAL"
      node "$PREFIX_REAL/dist/src/runtime/cli-main.js" stop --data-root "$DATA_REAL" --port "$PORT" >/dev/null 2>&1 || true
      say "-- 回滚程序目录与安装元数据"
      if rm -rf "$PREFIX_REAL" && mv "$PREV_DIR" "$PREFIX_REAL"; then
        SWAPPED=0
        rolled_back=1
        say "已回滚：程序目录与安装身份恢复到升级前状态（installId=$PREV_INSTALL_ID）。"
        say "数据根未被修改；升级前备份：$BACKUP_DIR"
      else
        rollback_failed=1
        say "-- 回滚失败：无法把 $PREV_DIR 恢复为 $PREFIX_REAL。"
      fi
    fi
  elif [ "$SWAPPED" -eq 1 ]; then
    rollback_refused=1
    reason="已进入替换阶段但没有可回滚的旧程序目录：$PREFIX_REAL 为当前唯一程序目录。"
  fi

  if [ "$rollback_refused" -eq 1 ]; then
    say "$reason"
    say "为避免启动与当前数据库不兼容的旧程序，本次不自动回滚程序目录，也不启动任何程序。"
    say "当前状态：程序目录保持在 $PREFIX_REAL；旧程序目录保留在 ${PREV_DIR:-（无）}；数据根未被回滚。"
    say "恢复方式：确认新程序可用后继续使用；如需回退，请先用升级前备份 ${BACKUP_DIR:-（未创建）} 恢复数据根，再人工回退程序目录。"
    say "恢复结果：未回滚，需要人工恢复"
    RESTORE_RESULT="未回滚，需要人工恢复"
    FINAL_RC=12
    return 0
  fi

  if [ "$rollback_failed" -eq 1 ]; then
    say "当前状态：$PREFIX_REAL 可能不完整；旧程序目录仍在 $PREV_DIR；升级前备份：${BACKUP_DIR:-（未创建）}"
    say "恢复方式：人工核对后把 $PREV_DIR 恢复为 $PREFIX_REAL，再执行 umcm start。"
    say "恢复结果：回滚失败，需要人工恢复"
    RESTORE_RESULT="回滚失败，需要人工恢复"
    FINAL_RC=13
    return 0
  fi

  if [ "$rolled_back" -eq 0 ]; then
    say "未进入程序目录替换阶段：程序目录与数据根均未改动。"
    if [ -n "$BACKUP_DIR" ]; then say "升级前备份：$BACKUP_DIR"; fi
  fi

  # 失败发生在任何副作用之前（未停止服务、未替换程序目录）：
  # 没有需要恢复的状态，保留原始退出码（例如锁冲突 5、升级前检查拒绝 12），不覆盖为恢复码。
  if [ "$TOUCHED" -eq 0 ]; then
    say "恢复结果：未产生需要恢复的改动（程序目录、数据根与服务运行状态均未受影响）"
    RESTORE_RESULT="未产生需要恢复的改动"
    FINAL_RC=""
    return 0
  fi

  # ---- R01：恢复升级前的服务运行状态 ----
  if restore_service_state; then
    if [ "$PREV_WAS_RUNNING" -eq 1 ] && [ "$STOPPED" -eq 1 ]; then
      say "恢复结果：回滚成功，服务运行状态已恢复（升级前为运行中）"
      RESTORE_RESULT="回滚成功，服务运行状态已恢复"
    elif [ "$PREV_WAS_RUNNING" -eq 1 ]; then
      say "恢复结果：无需回滚，服务未受影响（失败发生在停止旧 Core 之前）"
      RESTORE_RESULT="无需回滚，服务未受影响"
    else
      say "恢复结果：回滚成功，升级前服务未运行，保持停止"
      RESTORE_RESULT="回滚成功，升级前服务未运行，保持停止"
    fi
    FINAL_RC=10
  else
    say "恢复结果：程序目录已恢复到升级前状态，但服务运行状态未恢复，需要人工恢复"
    say "人工恢复步骤：核对 $PREFIX_REAL 后执行 node $PREFIX_REAL/dist/src/runtime/cli-main.js start --data-root $DATA_REAL --port $PORT，再执行 status 复核。"
    RESTORE_RESULT="已回滚但服务未恢复，需要人工恢复"
    FINAL_RC=11
  fi
  say "可重新执行本升级脚本（升级是幂等的；重新执行前请先确认数据根未被其他进程占用）。"
}

on_exit() {
  local rc=$?
  set +e
  # 先释放生命周期锁，再做任何恢复动作（恢复启动的 Core 自身要取同一对锁）。
  umcm_lock_release 2>/dev/null || true
  if [ "$rc" -ne 0 ]; then
    handle_failure "$rc"
    if [ -n "$FINAL_RC" ]; then exit "$FINAL_RC"; fi
  fi
  exit "$rc"
}
trap on_exit EXIT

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

# 0) 读取现有安装标记：未显式给出 --data-root / --port 时沿用安装时配置。
# G07：升级必须继承原安装身份与初始安装时间；原安装元数据缺失、损坏或版本不兼容时
# 明确报错退出，绝不静默重新生成 installId / installedAtMs。
MARKER="$PREFIX/.umcm-install.json"
if [ ! -f "$MARKER" ]; then
  echo "未找到原安装标记 $MARKER：无法确认安装身份，拒绝执行升级。" >&2
  echo "如确为全新安装，请改用 install.sh。" >&2
  exit 8
fi
if ! PREV_MARKER="$(umcm_marker_read "$MARKER")"; then
  echo "原安装标记 $MARKER 缺失必要字段或已损坏（需 product=UMCM、installId、installedAtMs）：拒绝执行升级。" >&2
  exit 8
fi
PREV_INSTALL_ID="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).installId))' "$PREV_MARKER")"
PREV_INSTALLED_AT="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).installedAtMs))' "$PREV_MARKER")"
PREV_MANAGED="$(node -e 'const m=JSON.parse(process.argv[1]);process.stdout.write(JSON.stringify(Array.isArray(m.managedFiles)?m.managedFiles:[]))' "$PREV_MARKER")"
PREV_MARKER_VERSION="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).version??""))' "$PREV_MARKER")"
MARKER_DATA="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).dataRoot??""))' "$PREV_MARKER")"
MARKER_PORT="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).port??""))' "$PREV_MARKER")"
[ -z "$DATA_ROOT" ] && DATA_ROOT="$MARKER_DATA"
[ -z "$PORT" ] && PORT="$MARKER_PORT"
[ -z "$DATA_ROOT" ] && DATA_ROOT="$HOME/.umcm-data"
[ -z "$PORT" ] && PORT=8766

say "== UMCM S5 升级 =="
say "程序目录：$PREFIX"
say "数据根：  $DATA_ROOT"
say "端口：    127.0.0.1:$PORT"

# 0b) 布局安全检查（先于任何写入）
LAYOUT="$(layout_check "$PREFIX" "$DATA_ROOT")" || {
  echo "程序目录与数据目录重叠，升级会危及数据：已拒绝执行。" >&2
  exit 3
}
PREFIX_REAL="$(printf '%s\n' "$LAYOUT" | sed -n 1p)"
DATA_REAL="$(printf '%s\n' "$LAYOUT" | sed -n 2p)"

CLI="$PREFIX_REAL/dist/src/runtime/cli-main.js"
NEW_CLI="$FROM/app/dist/src/runtime/cli-main.js"

# 0c) R01/R02：升级前状态记录（只读）。此时还没有任何副作用。
FAIL_STAGE="升级前状态记录"
say "-- 升级前状态记录"
PREV_PROGRAM_VERSION="$(node -e 'try{process.stdout.write(String(require(process.argv[1]).version??""))}catch{process.stdout.write("")}' "$PREFIX_REAL/package.json")"
if [ -f "$CLI" ]; then
  PROBE_JSON="$(umcm_service_probe "$CLI" "$DATA_REAL" "$PORT")"
  if [ "$(db_field "$PROBE_JSON" running)" = "true" ]; then
    PREV_WAS_RUNNING=1
    PREV_INSTANCE_ID="$(db_field "$PROBE_JSON" instanceId)"
    PREV_PID="$(db_field "$PROBE_JSON" pid)"
  fi
else
  PROBE_JSON='{"running":false,"detail":"程序目录中没有可用 CLI"}'
fi
capture_db_state
OLD_SCHEMA_JSON="$(umcm_program_schema "$PREFIX_REAL")"
NEW_SCHEMA_JSON="$(umcm_program_schema "$FROM/app")"
say "安装身份：installId=$PREV_INSTALL_ID installedAtMs=$PREV_INSTALLED_AT"
say "程序版本：目录=$PREV_PROGRAM_VERSION 安装标记=$PREV_MARKER_VERSION"
say "服务状态：$( [ "$PREV_WAS_RUNNING" -eq 1 ] && printf '运行中 instanceId=%s pid=%s' "$PREV_INSTANCE_ID" "$PREV_PID" || printf '未运行' )"
say "数据库：  state=$PREV_DB_STATE schema=$PREV_DB_SCHEMA quickCheck=$(db_field "$PREV_DB_JSON" quickCheck)"
say "状态文件：$PREV_STATE_FILE（仅用于一致性核对，不作为回滚依据）"
say "旧程序支持 schema：$(db_field "$OLD_SCHEMA_JSON" current) / 支持集合 $(printf '%s' "$OLD_SCHEMA_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).supported.join(","))}catch{process.stdout.write("")}})')"
say "新程序支持 schema：$(db_field "$NEW_SCHEMA_JSON" current) / 支持集合 $(printf '%s' "$NEW_SCHEMA_JSON" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).supported.join(","))}catch{process.stdout.write("")}})')"

# 一致性核对（数据库真实状态优先）
if [ "$PREV_DB_STATE" = "OK" ] && [ -n "$PREV_DB_SCHEMA" ]; then
  if [ "$PREV_STATE_FILE" != "$PREV_DB_SCHEMA" ]; then
    say "一致性核对：状态文件（$PREV_STATE_FILE）与数据库真实 schema（$PREV_DB_SCHEMA）不一致，以数据库为准。"
  else
    say "一致性核对：状态文件与数据库真实 schema 一致（$PREV_DB_SCHEMA）。"
  fi
elif [ "$PREV_DB_STATE" = "ABSENT" ]; then
  say "一致性核对：数据根尚无数据库文件（全新数据根），无迁移可应用。"
fi

# 升级前拒绝条件：数据库不可读时无法确认兼容性，不做任何改动。
if [ "$PREV_DB_STATE" = "UNREADABLE" ]; then
  echo "数据库不可读（$(db_field "$PREV_DB_JSON" detail)）：无法确认升级安全性，拒绝执行升级。" >&2
  echo "未停止服务、未改动程序目录与数据根。请先人工检查 $DATA_REAL/state/umcm.sqlite。" >&2
  exit 12
fi
# 数据库真实 schema 不被新程序支持时拒绝升级（保留既有兼容性约束）。
if [ "$PREV_DB_STATE" = "OK" ] && [ -n "$PREV_DB_SCHEMA" ]; then
  if ! umcm_schema_supported "$PREV_DB_SCHEMA" "$NEW_SCHEMA_JSON"; then
    echo "数据库真实 schema=$PREV_DB_SCHEMA 不在新程序支持集合内：拒绝执行升级。" >&2
    echo "未停止服务、未改动程序目录与数据根。请人工确认版本路径后再升级。" >&2
    exit 12
  fi
fi

# 1) 升级前本地备份（Core 必须已停止）
FAIL_STAGE="停止旧 Core"
say "-- 升级前备份"
if [ "$PREV_WAS_RUNNING" -eq 1 ]; then
  if ! node "$CLI" stop --data-root "$DATA_REAL" --port "$PORT"; then
    echo "停止失败或无法确认安全停止：未做任何改动。" >&2
    exit 6
  fi
  STOPPED=1
  TOUCHED=1
  # 停止后复核数据库真实状态（此时没有写者，作为权威快照）。
  capture_db_state
  say "停止后复核：数据库 state=$PREV_DB_STATE schema=$PREV_DB_SCHEMA"
fi
FAIL_STAGE="创建升级前备份"
BACKUP_DIR="$DATA_REAL/backups/pre-upgrade-$(date +%Y%m%d-%H%M%S)"
node "$CLI" backup --data-root "$DATA_REAL" --port "$PORT" --out "$BACKUP_DIR"
say "备份：$BACKUP_DIR"

# G09：统一互斥——升级的整个修改区间持有与 Core 相同的两把锁（固定顺序）。
if ! umcm_lock_acquire "$DATA_REAL"; then
  echo "数据根正被运行中的实例或另一个安装进程占用（锁被持有）：$DATA_REAL" >&2
  echo "请先执行 umcm stop 再升级；未做任何改动。" >&2
  exit 5
fi

# 2) 替换程序目录（保留数据根；旧程序目录保留为 .prev-$$）
# G07：旧安装元数据在替换前已经读入内存（PREV_INSTALL_ID / PREV_INSTALLED_AT），
# 绝不从「尚未包含旧元数据的新目录」读取旧安装身份。
FAIL_STAGE="替换程序目录"
say "-- 替换程序目录"
STAGE="$PREFIX_REAL.upgrade-$$"
PREV_DIR="$PREFIX_REAL.prev-$$"
mkdir -p "$STAGE"
cp -r --preserve=mode,timestamps "$FROM/app/." "$STAGE/"
# 新目录先写入继承身份的安装标记，再切换（避免出现「无身份」的中间状态）
NEW_VERSION="$(node -e 'process.stdout.write(String((require(process.argv[1])||{}).version??""))' "$FROM/app/package.json")"
umcm_marker_write "$STAGE/.umcm-install.json" "$PREFIX_REAL" "$DATA_REAL" "$PORT" "$PREV_INSTALL_ID" "$PREV_INSTALLED_AT" "$NEW_VERSION" "$PREV_MANAGED"
if [ -d "$PREFIX_REAL" ]; then
  mv "$PREFIX_REAL" "$PREV_DIR"
  # 旧程序目录一旦移走即进入「已替换」状态：此后任何失败都必须实际回滚。
  SWAPPED=1
  TOUCHED=1
fi
mv "$STAGE" "$PREFIX_REAL"
SWAPPED=1
TOUCHED=1
FAIL_STAGE="写入配置及安装元数据"
mkdir -p "$PREFIX_REAL/bin"
# 2b) 安装标记与 CLI 包装（身份继承自升级前读取的元数据；可变字段独立更新）
umcm_marker_write "$PREFIX_REAL/.umcm-install.json" "$PREFIX_REAL" "$DATA_REAL" "$PORT" "$PREV_INSTALL_ID" "$PREV_INSTALLED_AT" "$NEW_VERSION" "$PREV_MANAGED"
say "-- 安装身份保持不变：installId=$PREV_INSTALL_ID installedAtMs=$PREV_INSTALLED_AT"

cat > "$PREFIX_REAL/bin/umcm" <<EOF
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
chmod 0755 "$PREFIX_REAL/bin/umcm"

# G09：程序目录、安装标记与 CLI 包装的写入已完成；启动 Core 需要由 Core 自己持有同一对锁。
umcm_lock_release

# 3) 启动并按 migration 顺序升级；失败保留当前数据与错误报告
FAIL_STAGE="启动新 Core 并应用 migration"
say "-- 启动并应用 migration"
if [ "$NO_START" -eq 0 ]; then
  if ! node "$PREFIX_REAL/dist/src/runtime/cli-main.js" start --data-root "$DATA_REAL" --port "$PORT"; then
    echo "升级后启动失败；错误见上方输出。" >&2
    exit 5
  fi
  # 4) 健康检查：启动命令返回 0 不等于服务可用，必须实际核对运行状态。
  FAIL_STAGE="健康检查"
  say "-- 健康检查"
  if ! verify_service "$PREFIX_REAL/dist/src/runtime/cli-main.js" "$NEW_VERSION" "升级后"; then
    echo "升级后健康检查失败；错误见上方输出。" >&2
    exit 5
  fi
  if [ "$PREV_WAS_RUNNING" -eq 0 ]; then
    say "说明：升级前服务未运行，本次按正常升级流程启动新程序（未使用 --no-start）。"
  fi
else
  say "-- 已指定 --no-start：不启动新程序。"
  if [ "$PREV_WAS_RUNNING" -eq 1 ]; then
    say "说明：升级前服务为运行中，现已按 --no-start 停止；这是 --no-start 的预期结果。"
  fi
fi

FAIL_STAGE="完成"
say "== 升级完成 =="
say "旧程序目录保留在：$PREFIX_REAL.prev-$$（确认无误后可人工删除）"
say "Go 插件需独立更新：把 $FROM/app/adapter/dsh-go 按宿主插件方式替换即可。"
