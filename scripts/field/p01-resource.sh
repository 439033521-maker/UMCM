#!/usr/bin/env bash
# P01 实机资源取证脚本（S5-RC R03 修复版）
#
# 采集：冷启动资源水位与启动耗时、压力期间外部进程资源（RSS/VmHWM/PSS）、
#       内部 HTTP 诊断资源（JS heap/external/arrayBuffers + SQLite 诊断）、
#       压力命令退出码/时长/异常终止、压力结束后 1/5/15/30 分钟资源水位。
# 只采集证据，不判定通过；判定由人工结合《docs/install.md》与实机证据完成。
# 在 Android/Termux 上运行；linux/x64 上的数据只能作为非手机参考。
#
# 【本脚本会执行的启停操作】
#   默认（观察模式）：不启动、不停止任何实例，只读取 /proc 与 HTTP 诊断。
#   只有显式同时给出 --cold-start 与 --allow-restart 时，才会：
#     1) 先校验目标实例身份（status 的 dbId 必须与 <数据根>/state/db_id 一致，
#        且 /proc/<pid>/cmdline 必须指向本程序目录与本数据根）；
#     2) 停止该实例 → 启动 → 记录启动耗时与首次健康检查时间。
#   身份校验不通过时拒绝任何启停操作，避免误操作用户已有实例。
#
# 用法：
#   bash p01-resource.sh --out <证据文件> [--prefix <程序目录>] [--data-root <数据根>]
#                        [--port <n>] [--stress-cmd <命令>] [--post-minutes "1 5 15 30"]
#                        [--sample-interval <秒>] [--stress-timeout <秒>]
#                        [--cold-start] [--allow-restart]
set -uo pipefail

OUT="./p01-resource-evidence.txt"
PREFIX="${UMCM_PREFIX:-$HOME/.umcm}"
DATA_ROOT="${UMCM_DATA_ROOT:-$HOME/.umcm-data}"
PORT="${UMCM_PORT:-8766}"
STRESS_CMD=""
POST_MINUTES="1 5 15 30"
SAMPLE_INTERVAL=5
STRESS_TIMEOUT=0
COLD_START=0
ALLOW_RESTART=0

while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --data-root) DATA_ROOT="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --stress-cmd) STRESS_CMD="$2"; shift 2 ;;
    --post-minutes) POST_MINUTES="$2"; shift 2 ;;
    --sample-interval) SAMPLE_INTERVAL="$2"; shift 2 ;;
    --stress-timeout) STRESS_TIMEOUT="$2"; shift 2 ;;
    --cold-start) COLD_START=1; shift ;;
    --allow-restart) ALLOW_RESTART=1; shift ;;
    -h|--help) sed -n '2,28p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

CLI_ENTRY="$PREFIX/dist/src/runtime/cli-main.js"
MAIN_ENTRY="$PREFIX/dist/src/runtime/main.js"

: > "$OUT"
log() { printf '%s %s\n' "$(date -Is)" "$*" >> "$OUT"; }
say() { printf '%s\n' "$*" | tee -a "$OUT" >/dev/null; }

log "P01 资源取证开始（S5-RC R03）"
log "环境：$(uname -a)"
log "node：$(node --version 2>/dev/null || echo unavailable)"
log "prefix=$PREFIX dataRoot=$DATA_ROOT port=$PORT"
log "模式：$( [ "$COLD_START" -eq 1 ] && echo '冷启动取证（需 --allow-restart 才执行启停）' || echo '仅观察（不执行任何启停）' )"
log "采样间隔=${SAMPLE_INTERVAL}s 压力后分钟=[$POST_MINUTES] 压力超时=${STRESS_TIMEOUT}s"
if [ ! -f "$CLI_ENTRY" ]; then
  log "错误：找不到 CLI 入口 $CLI_ENTRY（请用 --prefix 指定程序目录）"
  exit 3
fi

# ---------------------------------------------------------------- 内部 HTTP 诊断采样
# 输出：status 退出码 + JSON（stdout）。与外部 /proc 采样完全分离。
status_json() {
  node "$CLI_ENTRY" status --json --data-root "$DATA_ROOT" --port "$PORT" 2>/dev/null
}

# 从 status JSON 中取字段；取不到输出空串（调用方据此标记 unavailable，绝不写 0）。
json_field() { # <json> <点分路径>
  printf '%s' "$1" | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  try{const j=JSON.parse(s);let v=j;for(const k of process.argv[1].split(".")){v=v==null?undefined:v[k];}
  process.stdout.write(v===undefined||v===null?"":String(v));}catch{process.stdout.write("");}
});' "$2"
}

HTTP_FAILS=0
sample_http() { # <tag>
  local tag="$1" json rc
  json="$(status_json)"; rc=$?
  if [ $rc -ne 0 ] || [ -z "$json" ]; then
    HTTP_FAILS=$((HTTP_FAILS+1))
    log "[$tag][内部HTTP诊断] unavailable（umcm status 退出码=$rc；服务未运行或不可达）"
    return 1
  fi
  log "[$tag][内部HTTP诊断] pid=$(json_field "$json" pid) instanceId=$(json_field "$json" instanceId) dbId=$(json_field "$json" dbId) schema=$(json_field "$json" schemaVersion)"
  log "[$tag][内部HTTP诊断] rssBytes=$(json_field "$json" resources.rssBytes) heapUsedBytes=$(json_field "$json" resources.heapUsedBytes) heapTotalBytes=$(json_field "$json" resources.heapTotalBytes) externalBytes=$(json_field "$json" resources.externalBytes) arrayBuffersBytes=$(json_field "$json" resources.arrayBuffersBytes)"
  log "[$tag][内部HTTP诊断] sqlite pageSize=$(json_field "$json" resources.sqlite.pageSize) cacheSizePages=$(json_field "$json" resources.sqlite.cacheSizePages) pageCount=$(json_field "$json" resources.sqlite.pageCount) cacheBytesConfigured=$(json_field "$json" resources.sqlite.cacheBytesConfigured)"
  printf '%s' "$json"
  return 0
}

# ---------------------------------------------------------------- 外部进程资源采样
# 只读 /proc，不依赖 Core 是否及时响应 HTTP。
CORE_PID=""
EXT_FAILS=0
locate_core_pid() {
  local pid="" json
  # 1) 优先用实例身份（HTTP status 的 pid），再校验进程真实身份
  json="$(status_json)" || json=""
  if [ -n "$json" ]; then
    pid="$(json_field "$json" pid)"
  fi
  if [ -n "$pid" ] && [ -r "/proc/$pid/cmdline" ]; then
    local cmd; cmd="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null)"
    case "$cmd" in
      *main.js*"$DATA_ROOT"*) CORE_PID="$pid"; return 0 ;;
    esac
    log "定位：status 给出的 pid=$pid 的 cmdline 与本数据根不匹配：$cmd"
  fi
  # 2) 回退：按真实常驻入口匹配（runtime/main.js，不是 cli-main.js）
  if command -v pgrep >/dev/null 2>&1; then
    for cand in $(pgrep -f "runtime/main.js" 2>/dev/null); do
      local cmd; cmd="$(tr '\0' ' ' < "/proc/$cand/cmdline" 2>/dev/null)"
      case "$cmd" in
        *"$DATA_ROOT"*) CORE_PID="$cand"; return 0 ;;
      esac
    done
  fi
  CORE_PID=""
  return 1
}

sample_proc() { # <tag>
  local tag="$1" pid rss hwm pss
  if [ -z "$CORE_PID" ]; then
    locate_core_pid || {
      EXT_FAILS=$((EXT_FAILS+1))
      log "[$tag][外部进程采样] unavailable（未定位到常驻 Core：服务未运行或进程信息不可读）"
      return 1
    }
  fi
  pid="$CORE_PID"
  if [ ! -r "/proc/$pid/status" ]; then
    EXT_FAILS=$((EXT_FAILS+1))
    log "[$tag][外部进程采样] unavailable（/proc/$pid/status 不可读：权限不足或进程已退出）"
    CORE_PID=""
    return 1
  fi
  rss="$(awk '/^VmRSS:/{print $2" "$3}' "/proc/$pid/status" 2>/dev/null)"
  hwm="$(awk '/^VmHWM:/{print $2" "$3}' "/proc/$pid/status" 2>/dev/null)"
  [ -n "$rss" ] || rss="unavailable(/proc/$pid/status 无 VmRSS)"
  [ -n "$hwm" ] || hwm="unavailable(/proc/$pid/status 无 VmHWM)"
  if [ -r "/proc/$pid/smaps_rollup" ]; then
    pss="$(awk '/^Pss:/{print $2" "$3}' "/proc/$pid/smaps_rollup" 2>/dev/null)"
    [ -n "$pss" ] || pss="unavailable(smaps_rollup 无 Pss 字段)"
  else
    pss="unavailable(无 smaps_rollup 读取权限)"
  fi
  log "[$tag][外部进程采样] pid=$pid VmRSS=$rss VmHWM=$hwm PSS=$pss"
  return 0
}

sample_all() { # <tag>
  sample_proc "$1"
  sample_http "$1" >/dev/null || true
}

# ---------------------------------------------------------------- 冷启动（需显式授权）
if [ "$COLD_START" -eq 1 ]; then
  log "--- 冷启动取证 ---"
  if [ "$ALLOW_RESTART" -ne 1 ]; then
    log "已指定 --cold-start 但未给出 --allow-restart：拒绝执行任何启停操作，冷启动取证跳过。"
  else
    json="$(status_json)" || json=""
    if [ -z "$json" ]; then
      log "冷启动：当前没有可校验身份的运行实例，拒绝停止/启动（避免误操作）。"
    else
      cur_db="$(json_field "$json" dbId)"
      file_db="$(cat "$DATA_ROOT/state/db_id" 2>/dev/null || echo '')"
      cur_pid="$(json_field "$json" pid)"
      cmdline="$(tr '\0' ' ' < "/proc/$cur_pid/cmdline" 2>/dev/null || echo '')"
      ok=1
      [ -n "$cur_db" ] && [ "$cur_db" = "$file_db" ] || { ok=0; log "身份校验失败：status dbId=$cur_db 与 state/db_id=$file_db 不一致"; }
      case "$cmdline" in *"$DATA_ROOT"*) ;; *) ok=0; log "身份校验失败：pid=$cur_pid cmdline 不含本数据根：$cmdline" ;; esac
      case "$cmdline" in *"$PREFIX"*) ;; *) ok=0; log "身份校验失败：pid=$cur_pid cmdline 不含本程序目录：$cmdline" ;; esac
      if [ "$ok" -ne 1 ]; then
        log "身份校验未通过：不执行任何启停操作。"
      else
        log "即将执行：停止 instanceId=$(json_field "$json" instanceId) → 启动（仅针对本数据根的实例）"
        T0=$(date +%s%3N)
        node "$CLI_ENTRY" stop --data-root "$DATA_ROOT" --port "$PORT" >>"$OUT" 2>&1 || log "停止返回非零（继续）"
        node "$CLI_ENTRY" start --data-root "$DATA_ROOT" --port "$PORT" >>"$OUT" 2>&1
        start_rc=$?
        log "start 退出码=$start_rc"
        # 首次健康检查时间（轮询 /health）
        FIRST_HEALTH_MS=""
        for _ in $(seq 1 600); do
          if node -e '
const http=require("node:http");
const req=http.request({host:"127.0.0.1",port:Number(process.argv[1]),path:"/health",method:"GET"},res=>{res.resume();process.exit(res.statusCode===200?0:1)});
req.on("error",()=>process.exit(1));req.end();' "$PORT" 2>/dev/null; then
            FIRST_HEALTH_MS=$(( $(date +%s%3N) - T0 ))
            break
          fi
          sleep 0.1
        done
        if [ -n "$FIRST_HEALTH_MS" ]; then
          log "启动耗时（含 stop→start→首次健康检查）=${FIRST_HEALTH_MS}ms；首次健康检查成功时间=$(date -Is)"
        else
          log "首次健康检查：unavailable（60 秒内未取得 200）"
        fi
        CORE_PID=""
        sample_all "冷启动后初始水位"
      fi
    fi
  fi
fi

# ---------------------------------------------------------------- 基线采样（始终至少一次）
# 即使没有 --stress-cmd、--post-minutes 为空，也必须至少采集一次：
# 观察模式要能定位真实常驻 Core 并给出 RSS/VmHWM/PSS 与内部诊断；
# 服务未运行时必须写 unavailable（原因），不得以零值代替，也不得什么都不写。
log "--- 基线采样 ---"
sample_all "基线"

# ---------------------------------------------------------------- 压力阶段
log "--- 压力阶段 ---"
STRESS_RC=""
STRESS_SECS=""
STRESS_SIGNALED=""
if [ -n "$STRESS_CMD" ]; then
  log "压力命令：$STRESS_CMD"
  S_T0=$(date +%s)
  ( eval "$STRESS_CMD" ) >/dev/null 2>&1 &
  STRESS_PID=$!
  while kill -0 "$STRESS_PID" 2>/dev/null; do
    sample_all "压力中"
    if [ "$STRESS_TIMEOUT" -gt 0 ] && [ $(( $(date +%s) - S_T0 )) -ge "$STRESS_TIMEOUT" ]; then
      log "压力命令超过 --stress-timeout=${STRESS_TIMEOUT}s：主动终止（记为异常终止）"
      kill -TERM "$STRESS_PID" 2>/dev/null
      STRESS_SIGNALED="timeout"
      break
    fi
    sleep "$SAMPLE_INTERVAL"
  done
  wait "$STRESS_PID"; STRESS_RC=$?
  STRESS_SECS=$(( $(date +%s) - S_T0 ))
  if [ -n "$STRESS_SIGNALED" ]; then
    log "压力结束：退出码=$STRESS_RC 时长=${STRESS_SECS}s 异常终止=$STRESS_SIGNALED"
  elif [ "$STRESS_RC" -gt 128 ]; then
    log "压力结束：退出码=$STRESS_RC 时长=${STRESS_SECS}s 异常终止=信号$((STRESS_RC-128))"
  else
    log "压力结束：退出码=$STRESS_RC 时长=${STRESS_SECS}s 异常终止=否"
  fi
  log "压力期间采样失败计数：外部=$EXT_FAILS 内部HTTP=$HTTP_FAILS"
else
  log "未提供 --stress-cmd：压力阶段跳过（不得据此判定通过）"
fi

# ---------------------------------------------------------------- 压力后回落
log "--- 压力后回落 ---"
START_TS=$(date +%s)
for m in $POST_MINUTES; do
  TARGET=$(( START_TS + m * 60 ))
  while [ "$(date +%s)" -lt "$TARGET" ]; do sleep 5; done
  sample_all "压力后 ${m} 分钟"
done

log "采样失败累计：外部=$EXT_FAILS 内部HTTP=$HTTP_FAILS"
log "P01 资源取证结束"
