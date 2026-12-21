#!/usr/bin/env bash
# P02 实机后台初测取证脚本（S5-RC R04 修复版）
#
# 场景入口：后台 30 分钟 / 锁屏 2 小时 / 隔夜运行 / 重启恢复复核。
# 只采集证据，不判定通过；判定由人工结合《docs/install.md》与实机证据完成。
#
# 【观察与运行模式设置严格分离】
#   观察模式（本脚本默认）：只读采样。**绝不**调用 termux-wake-lock / termux-wake-unlock，
#     不申请也不释放唤醒锁，不启动、不停止任何进程，不改变被测系统的运行状态。
#   模式设置模式（--set-mode resident|manual）：只执行一次运行模式设置后立即退出，不采样。
#
# 【两种模式的实际行为】
#   resident：执行一次 `termux-wake-lock` 申请唤醒锁并**保持**；退出时不释放
#             （除非同时给出 --release-wake-lock-on-exit）。依赖 Termux:Boot 开机自启，
#             脚本会记录 ~/.termux/boot/umcm-boot.sh 是否存在，但不会创建或修改它。
#   manual  ：不申请、不释放任何唤醒锁，保持进入前的锁状态；要求人工保持 Termux 会话
#             （前台通知常驻），脚本只记录，不代为操作。
#
# 【测试前置条件（脚本只记录，不代做）】
#   1. 两组对照必须在同一台设备、同一电量区间、同一网络与同一负载下进行；
#   2. 记录测试期间是否充电、屏幕是否点亮、是否手动操作手机；
#   3. 关闭或记录厂商省电策略（电池优化、后台冻结、深度睡眠）；
#   4. resident 组与 manual 组各自单独跑满一个完整场景，不得交替采样。
#
# 用法：
#   bash p02-background.sh --out <证据文件> [--scenario background30|lock2h|overnight|reboot-recovery|reboot-verify]
#                          [--minutes <n>] [--samples <n>] [--interval <秒>] [--label <标签>]
#                          [--prefix <程序目录>] [--data-root <数据根>] [--port <n>]
#                          [--set-mode resident|manual] [--release-wake-lock-on-exit]
set -uo pipefail

OUT="${OUT:-./p02-evidence.txt}"
SCENARIO="background30"
MINUTES=""
INTERVAL=300
LABEL=""
SAMPLES=""
PREFIX="${UMCM_PREFIX:-$HOME/.umcm}"
DATA_ROOT="${UMCM_DATA_ROOT:-$HOME/.umcm-data}"
PORT="${UMCM_PORT:-8766}"
SET_MODE=""
RELEASE_ON_EXIT=0

while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --scenario) SCENARIO="$2"; shift 2 ;;
    --minutes) MINUTES="$2"; shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --label) LABEL="$2"; shift 2 ;;
    --samples) SAMPLES="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --data-root) DATA_ROOT="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --set-mode) SET_MODE="$2"; shift 2 ;;
    --release-wake-lock-on-exit) RELEASE_ON_EXIT=1; shift ;;
    -h|--help) sed -n '2,32p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

case "$SCENARIO" in
  background30) DEFAULT_MIN=30 ;;
  lock2h) DEFAULT_MIN=120 ;;
  overnight) DEFAULT_MIN=480 ;;
  reboot-recovery|reboot-verify) DEFAULT_MIN=0 ;;
  *) echo "未知场景：$SCENARIO" >&2; exit 2 ;;
esac
[ -n "$MINUTES" ] || MINUTES="$DEFAULT_MIN"
if [ "$INTERVAL" -lt 30 ]; then
  echo "--interval 最小为 30 秒（控制采样自身造成的额外耗电）" >&2
  exit 2
fi

CLI_ENTRY="$PREFIX/dist/src/runtime/cli-main.js"
log() { printf '%s %s\n' "$(date -Is)" "$*" | tee -a "$OUT" >/dev/null; }
have() { command -v "$1" >/dev/null 2>&1; }

# ---------------------------------------------------------------- 模式设置（不采样）
if [ -n "$SET_MODE" ]; then
  : > "$OUT"
  log "P02 运行模式设置 mode=$SET_MODE（只做模式设置，不采样）"
  log "环境：$(uname -a)"
  case "$SET_MODE" in
    resident)
      if have termux-wake-lock; then
        termux-wake-lock >>"$OUT" 2>&1
        log "已执行 termux-wake-lock，退出码=$?"
        log "退出后状态：唤醒锁保持持有（$( [ "$RELEASE_ON_EXIT" -eq 1 ] && echo '已指定 --release-wake-lock-on-exit，退出时释放' || echo '不释放，需人工 termux-wake-unlock' ))"
      else
        log "unavailable：termux-wake-lock 不可用（非 Termux 或未安装 termux-api），未改变任何锁状态"
        exit 3
      fi
      if [ -f "$HOME/.termux/boot/umcm-boot.sh" ]; then
        log "Termux:Boot 入口存在：$HOME/.termux/boot/umcm-boot.sh"
      else
        log "Termux:Boot 入口不存在：resident 模式的重启恢复依赖人工安装，本脚本不创建"
      fi
      if [ "$RELEASE_ON_EXIT" -eq 1 ]; then
        if have termux-wake-unlock; then
          termux-wake-unlock >>"$OUT" 2>&1
          log "已按 --release-wake-lock-on-exit 释放唤醒锁，退出码=$?"
        else
          log "unavailable：termux-wake-unlock 不可用，唤醒锁仍持有"
        fi
      fi
      ;;
    manual)
      log "manual 模式：不申请、不释放任何唤醒锁，保持进入前的锁状态"
      log "前置条件：需人工保持 Termux 会话（前台通知常驻）并关闭电池优化；本脚本不代做"
      log "退出后状态：与进入前一致（未触碰唤醒锁）"
      ;;
    *) echo "--set-mode 只接受 resident 或 manual" >&2; exit 2 ;;
  esac
  log "P02 运行模式设置结束"
  exit 0
fi

# ---------------------------------------------------------------- 观察模式
: > "$OUT"
log "P02 观察开始 scenario=$SCENARIO minutes=$MINUTES interval=${INTERVAL}s label=${LABEL:-无}"
log "环境：$(uname -a)"
log "prefix=$PREFIX dataRoot=$DATA_ROOT port=$PORT"
log "声明：观察期间不调用 termux-wake-lock / termux-wake-unlock，不启动或停止任何进程"
log "前置条件（需人工确认）：同一设备同一负载对照；记录充电与屏幕状态；记录厂商省电策略"
if [ ! -f "$CLI_ENTRY" ]; then
  log "错误：找不到 CLI 入口 $CLI_ENTRY（请用 --prefix 指定程序目录）"
  exit 3
fi

battery_json() {
  if have termux-battery-status; then
    termux-battery-status 2>/dev/null || echo ""
  else
    echo ""
  fi
}

screen_state() {
  if have dumpsys; then
    local s
    s="$(dumpsys power 2>/dev/null | grep -m1 -E 'Display Power|mWakefulness' || true)"
    if [ -n "$s" ]; then echo "$s" | tr -d '\n'; return 0; fi
    s="$(dumpsys display 2>/dev/null | grep -m1 -E 'mScreenState|mDisplayState' || true)"
    if [ -n "$s" ]; then echo "$s" | tr -d '\n'; return 0; fi
    echo "unavailable(dumpsys 无电源/显示状态输出)"
  else
    echo "unavailable(无 dumpsys，非 Android 环境)"
  fi
}

health_probe() {
  node -e '
const http=require("node:http");const t=Date.now();
const req=http.request({host:"127.0.0.1",port:Number(process.argv[1]),path:"/health",method:"GET"},res=>{
  res.resume();res.on("end",()=>{process.stdout.write(`${res.statusCode} ${Date.now()-t}ms`);});
});
req.on("error",e=>{process.stdout.write(`error ${e.code||e.message}`);});
req.setTimeout(5000,()=>{req.destroy();process.stdout.write("timeout 5000ms");});
req.end();' "$PORT" 2>/dev/null || echo "unavailable(node 不可用)"
}

core_pid() {
  local json pid
  json="$(node "$CLI_ENTRY" status --json --data-root "$DATA_ROOT" --port "$PORT" 2>/dev/null || true)"
  pid="$(printf '%s' "$json" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).pid??""))}catch{process.stdout.write("")}})' 2>/dev/null || true)"
  printf '%s' "$pid"
}

# 重启恢复：只记录重启前状态并给出人工步骤；不自动重启设备。
if [ "$SCENARIO" = "reboot-recovery" ]; then
  log "--- 重启前状态 ---"
  log "status=$(node "$CLI_ENTRY" status --json --data-root "$DATA_ROOT" --port "$PORT" 2>&1 | tr '\n' ' ')"
  log "install=$(cat "$PREFIX/.umcm-install.json" 2>/dev/null | tr '\n' ' ' || echo unavailable)"
  log "db_id=$(cat "$DATA_ROOT/state/db_id" 2>/dev/null || echo unavailable)"
  log "人工步骤：1) 手动重启设备；2) 重启后不要手动启动 Core；3) 执行本脚本 --scenario reboot-verify 复核"
  log "P02 重启恢复（重启前）结束"
  exit 0
fi

if [ "$SCENARIO" = "reboot-verify" ]; then
  log "--- 重启后复核 ---"
  log "status=$(node "$CLI_ENTRY" status --json --data-root "$DATA_ROOT" --port "$PORT" 2>&1 | tr '\n' ' ')"
  log "install=$(cat "$PREFIX/.umcm-install.json" 2>/dev/null | tr '\n' ' ' || echo unavailable)"
  log "db_id=$(cat "$DATA_ROOT/state/db_id" 2>/dev/null || echo unavailable)"
  log "health=$(health_probe)"
  log "人工核对：db_id 与 installId 是否与重启前一致；进程是否由 Termux:Boot 拉起"
  log "P02 重启后复核结束"
  exit 0
fi

END=$(( $(date +%s) + MINUTES * 60 ))
STATUS_FAILS=0
HEALTH_FAILS=0
COUNT=0
PID_GONE_AT=""
while :; do
  # --samples 给出时按次数结束（用于可复现对照与逻辑验证）；否则按 --minutes 时长结束。
  if [ -n "$SAMPLES" ]; then
    [ "$COUNT" -ge "$SAMPLES" ] && break
  else
    [ "$(date +%s)" -lt "$END" ] || break
  fi
  COUNT=$((COUNT+1))
  T0=$(date +%s)
  log "--- 采样 #$COUNT ---"
  B="$(battery_json)"
  if [ -n "$B" ]; then
    log "battery=$(printf '%s' "$B" | tr -d '\n')"
    log "charging=$(printf '%s' "$B" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const j=JSON.parse(s);process.stdout.write(`plugged=${j.plugged??"unavailable"} status=${j.status??"unavailable"} percentage=${j.percentage??"unavailable"}`)}catch{process.stdout.write("unavailable(解析失败)")}})' 2>/dev/null || echo unavailable)"
  else
    log "battery=unavailable(termux-battery-status 不可用或无输出，不得以零值代替)"
    log "charging=unavailable"
  fi
  log "screen=$(screen_state)"
  PID="$(core_pid)"
  if [ -n "$PID" ] && [ -r "/proc/$PID/status" ]; then
    log "process=alive pid=$PID rss=$(awk '/^VmRSS:/{print $2" "$3}' "/proc/$PID/status" 2>/dev/null || echo unavailable)"
  else
    STATUS_FAILS=$((STATUS_FAILS+1))
    log "process=unavailable（status 无 pid 或 /proc 不可读；服务未运行或已退出）"
    [ -z "$PID_GONE_AT" ] && PID_GONE_AT="$(date -Is)"
  fi
  H="$(health_probe)"
  case "$H" in
    200*) log "health=$H" ;;
    *) HEALTH_FAILS=$((HEALTH_FAILS+1)); log "health=$H（异常响应）" ;;
  esac
  log "采样耗时=$(( $(date +%s) - T0 ))s；累计 status 失败=$STATUS_FAILS health 失败=$HEALTH_FAILS"
  if [ -n "$SAMPLES" ] && [ "$COUNT" -ge "$SAMPLES" ]; then break; fi
  sleep "$INTERVAL"
done

log "P02 观察结束：采样 $COUNT 次，status 失败 $STATUS_FAILS 次，health 失败 $HEALTH_FAILS 次"
[ -n "$PID_GONE_AT" ] && log "进程首次不可用时间：$PID_GONE_AT"
log "人工核对项：进程是否存活、数据库是否可读、电量变化、是否被系统清理"
log "如系统清理了进程：请记录时间点，并随后执行 umcm start 验证数据持久与可恢复"
log "声明：观察期间本脚本未改变任何运行状态（未申请/释放唤醒锁、未启停进程）"
