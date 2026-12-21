#!/usr/bin/env bash
# P03 实机生命周期取证脚本（S5-RC R05 修复版）
#
# 覆盖：首次安装、重复安装、重复启动、停止与恢复、备份、恢复、**实际升级**。
# 每次关键步骤后记录：程序版本、安装身份（installId）、数据库身份（db_id）、
# 数据库可读性（只读探针：schema_version 与事件数）、服务运行状态与健康检查结果。
# 只采集证据与退出码，不伪造通过。
#
# 【独立测试环境】
#   默认在 --work-dir（缺省为新建的 /tmp/umcm-p03-XXXXXX）下创建独立的程序目录与数据根，
#   **不会**作用于 $HOME/.umcm / $HOME/.umcm-data 等现有生产数据。
#   若显式传入的 --prefix/--data-root 指向默认生产路径，必须同时给出 --allow-production。
#
# 用法：
#   bash p03-lifecycle.sh --out <证据文件> [--package <发行包目录>] [--upgrade-package <发行包目录>]
#                         [--work-dir <独立测试目录>] [--prefix <dir>] [--data-root <dir>] [--port <n>]
#                         [--allow-production]
set -uo pipefail

OUT="./p03-evidence.txt"
PACKAGE=""
UPGRADE_PACKAGE=""
WORK_DIR=""
PREFIX=""
DATA_ROOT=""
PORT="${UMCM_PORT:-8766}"
ALLOW_PRODUCTION=0

while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --package) PACKAGE="$2"; shift 2 ;;
    --upgrade-package) UPGRADE_PACKAGE="$2"; shift 2 ;;
    --work-dir) WORK_DIR="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --data-root) DATA_ROOT="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --allow-production) ALLOW_PRODUCTION=1; shift ;;
    -h|--help) sed -n '2,20p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

# ---- 独立测试环境（默认）----
if [ -z "$WORK_DIR" ] && [ -z "$PREFIX" ] && [ -z "$DATA_ROOT" ]; then
  WORK_DIR="$(mktemp -d /tmp/umcm-p03-XXXXXX)"
fi
if [ -n "$WORK_DIR" ]; then
  mkdir -p "$WORK_DIR"
  PREFIX="${PREFIX:-$WORK_DIR/.umcm}"
  DATA_ROOT="${DATA_ROOT:-$WORK_DIR/.umcm-data}"
fi
PROD_PREFIX="${UMCM_PREFIX:-$HOME/.umcm}"
PROD_DATA="${UMCM_DATA_ROOT:-$HOME/.umcm-data}"
if { [ "$PREFIX" = "$PROD_PREFIX" ] || [ "$DATA_ROOT" = "$PROD_DATA" ]; } && [ "$ALLOW_PRODUCTION" -ne 1 ]; then
  echo "拒绝执行：目标指向现有生产路径（$PREFIX / $DATA_ROOT）。请使用 --work-dir 或 --allow-production。" >&2
  exit 2
fi

: > "$OUT"
log() { printf '%s %s\n' "$(date -Is)" "$*" | tee -a "$OUT" >/dev/null; }
step() {
  local name="$1"; shift
  log "STEP $name"
  "$@" >>"$OUT" 2>&1
  local code=$?
  log "EXIT $name code=$code"
  return 0
}

log "P03 生命周期取证开始"
log "环境：$(uname -a)"
log "prefix=$PREFIX dataRoot=$DATA_ROOT port=$PORT workDir=${WORK_DIR:-未使用}"
log "package=${PACKAGE:-未提供} upgradePackage=${UPGRADE_PACKAGE:-未提供}"

db_probe() { # 只读探针：schema_version 与事件数；失败必须如实标记
  node -e '
const { DatabaseSync } = require("node:sqlite");
try {
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  const v = db.prepare("SELECT value FROM meta WHERE key=?").get("schema_version");
  const n = db.prepare("SELECT COUNT(*) AS c FROM events").get();
  const m = db.prepare("SELECT COUNT(*) AS c FROM memories").get();
  console.log(JSON.stringify({ readable: true, schema: v?.value ?? null, events: n.c, memories: m.c }));
  db.close();
} catch (err) {
  console.log(JSON.stringify({ readable: false, reason: String(err && err.message ? err.message : err) }));
}' "$DATA_ROOT/state/umcm.sqlite" 2>/dev/null || echo '{"readable":false,"reason":"unavailable(node 或 node:sqlite 不可用)"}'
}

snapshot() { # <标签>
  local tag="$1" cli="$PREFIX/dist/src/runtime/cli-main.js"
  log "SNAPSHOT $tag"
  log "  version=$(node "$cli" version 2>&1 | tr '\n' ' ' || echo unavailable)"
  log "  installId=$(node -e 'try{const j=require(process.argv[1]);process.stdout.write(String(j.installId??"unavailable"))}catch{process.stdout.write("unavailable")}' "$PREFIX/.umcm-install.json" 2>/dev/null || echo unavailable)"
  log "  installMeta=$(tr '\n' ' ' < "$PREFIX/.umcm-install.json" 2>/dev/null || echo unavailable)"
  log "  db_id_file=$(cat "$DATA_ROOT/state/db_id" 2>/dev/null || echo unavailable)"
  log "  db_probe=$(db_probe)"
  local st
  st="$(node "$cli" status --json --data-root "$DATA_ROOT" --port "$PORT" 2>&1 || true)"
  log "  status=$st"
  local pid
  pid="$(printf '%s' "$st" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).pid??""))}catch{process.stdout.write("")}})' 2>/dev/null || true)"
  if [ -n "$pid" ] && [ -r "/proc/$pid/status" ]; then
    log "  service=running pid=$pid"
  else
    log "  service=not-running（status 未给出可读 pid）"
  fi
  log "  health=$(node -e '
const http=require("node:http");const t=Date.now();
const req=http.request({host:"127.0.0.1",port:Number(process.argv[1]),path:"/health",method:"GET"},res=>{res.resume();res.on("end",()=>process.stdout.write(`${res.statusCode} ${Date.now()-t}ms`))});
req.on("error",e=>process.stdout.write(`unavailable(${e.code||e.message})`));req.setTimeout(5000,()=>{req.destroy();process.stdout.write("unavailable(timeout)")});req.end();' "$PORT" 2>/dev/null || echo unavailable)"
}

CLI=(node "$PREFIX/dist/src/runtime/cli-main.js")
snapshot "初始状态"

if [ -n "$PACKAGE" ]; then
  step "install-first" bash "$PACKAGE/install.sh" --prefix "$PREFIX" --data-root "$DATA_ROOT" --port "$PORT"
  snapshot "首次安装后"
  step "install-again" bash "$PACKAGE/install.sh" --prefix "$PREFIX" --data-root "$DATA_ROOT" --port "$PORT" --no-start
  snapshot "重复安装后"
else
  log "未提供 --package：跳过安装步骤（不得据此判定首次安装通过）"
fi

step "start" "${CLI[@]}" start --data-root "$DATA_ROOT" --port "$PORT"
step "start-again-idempotent" "${CLI[@]}" start --data-root "$DATA_ROOT" --port "$PORT"
snapshot "重复启动后"
step "doctor" "${CLI[@]}" doctor --data-root "$DATA_ROOT" --port "$PORT"
step "stop" "${CLI[@]}" stop --data-root "$DATA_ROOT" --port "$PORT"
snapshot "停止后"
step "start-after-stop" "${CLI[@]}" start --data-root "$DATA_ROOT" --port "$PORT"
snapshot "停止后恢复"

step "backup" "${CLI[@]}" backup --data-root "$DATA_ROOT" --port "$PORT" --stop --out "$DATA_ROOT/backups/p03-manual"
step "verify-backup" "${CLI[@]}" verify-backup --from "$DATA_ROOT/backups/p03-manual"
step "restore-dry" "${CLI[@]}" restore --data-root "$DATA_ROOT" --from "$DATA_ROOT/backups/p03-manual" --into "$DATA_ROOT.restore-p03"
step "restore-confirmed" "${CLI[@]}" restore --data-root "$DATA_ROOT" --from "$DATA_ROOT/backups/p03-manual" --into "$DATA_ROOT.restore-p03" --confirm
snapshot "恢复后"

# ---- 实际升级执行入口（R05）----
if [ -n "$UPGRADE_PACKAGE" ]; then
  log "UPGRADE 开始：$UPGRADE_PACKAGE"
  snapshot "升级前"
  step "upgrade" bash "$UPGRADE_PACKAGE/upgrade.sh" --from "$UPGRADE_PACKAGE" --prefix "$PREFIX" --data-root "$DATA_ROOT" --port "$PORT"
  snapshot "升级后"
  step "upgrade-again" bash "$UPGRADE_PACKAGE/upgrade.sh" --from "$UPGRADE_PACKAGE" --prefix "$PREFIX" --data-root "$DATA_ROOT" --port "$PORT"
  snapshot "再次升级后"
else
  log "未提供 --upgrade-package：升级步骤未执行（不得据此判定升级通过）"
fi

log "---- 人工验收项（脚本无法自动判定，需人工执行并记录）----"
log "人工项 1：损坏备份拒绝——把备份目录内某个文件改坏后执行 verify-backup / restore，记录退出码"
log "人工项 2：遗忘控制——备份后执行一次 memory update forget，再恢复该旧备份，核对恢复报告中的 controls 段"
log "人工项 3：开机启动——若安装 Termux:Boot，重启手机后核对 umcm-boot.sh 是否被调用；未安装则记录需手动启动"
log "人工项 4：真实宿主对接——在真实 DSH Go 宿主中验证安装/升级后的插件可用性（本脚本只验证 Core 侧）"
log "DONE P03 取证结束"
