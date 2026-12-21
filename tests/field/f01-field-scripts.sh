#!/usr/bin/env bash
# S5-RC：P01–P04 实机取证工具验收（linux/x64）。
#
# 覆盖施工单「本轮新增测试」中的：
#   - 资源采集脚本的真实实例定位；
#   - 压力命令失败状态记录；
#   - 后台采样不改变唤醒锁状态；
#   - P03 实际升级流程；
#   - P04 实际卸载与数据保留。
#
# 所有安装/升级/卸载一律在独立测试目录与测试数据上执行，不触碰生产数据。
# Android/Termux 相关项（电池、屏幕、PSS、唤醒锁真实行为）在本环境只能验证脚本逻辑，
# 不得据此宣布耗电或后台保活达标。
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BASE="${F01_BASE:-$(mktemp -d /tmp/umcm-f01-XXXXXX)}"
mkdir -p "$BASE"
PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "PASS $*"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL $*"; }
have_line() { grep -qF -- "$2" "$1" 2>/dev/null; }

echo "F01 工作目录：$BASE"

free_port() {
  node -e '
const s=require("node:net").createServer();
s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>process.stdout.write(String(p)));});'
}

build_pkg() {
  local out="$1" version="$2"
  rm -rf "$out"; mkdir -p "$out/app" "$out/lib"
  for f in package.json package-lock.json README.md tsconfig.json; do
    [ -e "$REPO/$f" ] && cp -a "$REPO/$f" "$out/app/"
  done
  cp -a "$REPO/dist" "$REPO/migrations" "$REPO/adapter" "$REPO/fixtures" "$REPO/scripts" "$REPO/src" "$REPO/tests" "$out/app/"
  node -e '
const fs=require("fs");const p=process.argv[1];const v=process.argv[2];
const j=JSON.parse(fs.readFileSync(p,"utf8"));j.version=v;fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n");
' "$out/app/package.json" "$version"
  cp -a "$REPO/scripts/install.sh" "$REPO/scripts/upgrade.sh" "$REPO/scripts/uninstall.sh" "$out/"
  cp -a "$REPO/scripts/lib/umcm-common.sh" "$out/lib/"
  chmod 0755 "$out/install.sh" "$out/upgrade.sh" "$out/uninstall.sh" "$out/lib/umcm-common.sh"
}

PKG1="$BASE/pkg-v1"
PKG2="$BASE/pkg-v2"
build_pkg "$PKG1" "2.0.0-s5f1"
build_pkg "$PKG2" "2.0.0-s5f2"

# ---------------------------------------------------------------- A 实例：P01 / P02
A_PREFIX="$BASE/a/.umcm"
A_DATA="$BASE/a/.umcm-data"
A_PORT="$(free_port)"
if bash "$PKG1/install.sh" --prefix "$A_PREFIX" --data-root "$A_DATA" --port "$A_PORT" >"$BASE/a-install.log" 2>&1; then
  ok "F01-00 安装测试实例（独立目录）"
else
  bad "F01-00 安装测试实例失败（见 $BASE/a-install.log）"
  echo "PASS=$PASS FAIL=$FAIL"
  exit 1
fi

status_pid() { # <prefix> <data> <port>
  node "$1/dist/src/runtime/cli-main.js" status --json --data-root "$2" --port "$3" 2>/dev/null | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).pid??""))}catch{process.stdout.write("")}});'
}

REAL_PID="$(status_pid "$A_PREFIX" "$A_DATA" "$A_PORT")"
if [ -n "$REAL_PID" ] && [ -r "/proc/$REAL_PID/status" ]; then
  ok "F01-00b 测试实例运行中 pid=$REAL_PID"
else
  bad "F01-00b 测试实例未运行（pid='$REAL_PID'）"
fi
REAL_CMD="$(tr '\0' ' ' <"/proc/$REAL_PID/cmdline" 2>/dev/null || echo '')"
case "$REAL_CMD" in
  *runtime/main.js*) ok "F01-00c 常驻 Core 入口为 runtime/main.js" ;;
  *) bad "F01-00c 常驻 Core 入口不是 runtime/main.js：$REAL_CMD" ;;
esac

# ---- F01-01 真实实例定位（观察模式，不执行任何启停）----
E1="$BASE/p01-observe.txt"
bash "$REPO/scripts/field/p01-resource.sh" --out "$E1" --prefix "$A_PREFIX" --data-root "$A_DATA" \
  --port "$A_PORT" --post-minutes "" --sample-interval 1 >/dev/null 2>&1
if have_line "$E1" "[外部进程采样] pid=$REAL_PID"; then
  ok "F01-01 外部采样定位到真实常驻 Core pid=$REAL_PID"
else
  bad "F01-01 外部采样未定位到真实 pid（证据 $E1）"
fi
if have_line "$E1" "[内部HTTP诊断] pid=$REAL_PID"; then
  ok "F01-01b 内部 HTTP 诊断采样与外部采样分离且 pid 一致"
else
  bad "F01-01b 内部 HTTP 诊断采样缺失或 pid 不一致"
fi
if grep -qE '\[内部HTTP诊断\] rssBytes=[0-9]+' "$E1"; then
  ok "F01-01c 内部诊断取到 resources.rssBytes 数值"
else
  bad "F01-01c 内部诊断未取到 resources.rssBytes"
fi
if grep -qE '\[外部进程采样\].*VmRSS=[0-9]+ kB.*VmHWM=[0-9]+ kB' "$E1"; then
  ok "F01-01d 外部采样含 VmRSS 与 VmHWM 数值"
else
  bad "F01-01d 外部采样缺少 VmRSS/VmHWM 数值"
fi
if grep -qE 'PSS=([0-9]+ kB|unavailable)' "$E1"; then
  ok "F01-01e PSS 取值合法（数值或明确 unavailable，未用 0 代替）"
else
  bad "F01-01e PSS 记录缺失或格式非法"
fi

# ---- F01-02 压力命令失败状态记录 ----
E2="$BASE/p01-stress-fail.txt"
bash "$REPO/scripts/field/p01-resource.sh" --out "$E2" --prefix "$A_PREFIX" --data-root "$A_DATA" \
  --port "$A_PORT" --post-minutes "" --sample-interval 1 --stress-cmd "sh -c 'exit 7'" >/dev/null 2>&1
if have_line "$E2" "压力结束：退出码=7"; then
  ok "F01-02 压力命令失败退出码被完整记录（7）"
else
  bad "F01-02 压力命令失败退出码未记录"
fi
if grep -qE '压力结束：.*时长=[0-9]+s' "$E2"; then
  ok "F01-02b 压力命令执行时长被记录"
else
  bad "F01-02b 压力命令执行时长未记录"
fi

# ---- F01-03 压力命令异常终止（信号）----
cat >"$BASE/selfkill.sh" <<'EOF'
#!/bin/sh
kill -9 $$
EOF
chmod 0755 "$BASE/selfkill.sh"
E3="$BASE/p01-stress-signal.txt"
bash "$REPO/scripts/field/p01-resource.sh" --out "$E3" --prefix "$A_PREFIX" --data-root "$A_DATA" \
  --port "$A_PORT" --post-minutes "" --sample-interval 1 --stress-cmd "$BASE/selfkill.sh" >/dev/null 2>&1
if have_line "$E3" "异常终止=信号9"; then
  ok "F01-03 压力命令被信号终止时记录为异常终止"
else
  bad "F01-03 压力命令信号终止未被记录为异常终止"
fi

# ---- F01-04 压力超时主动终止 ----
E4="$BASE/p01-stress-timeout.txt"
bash "$REPO/scripts/field/p01-resource.sh" --out "$E4" --prefix "$A_PREFIX" --data-root "$A_DATA" \
  --port "$A_PORT" --post-minutes "" --sample-interval 1 --stress-cmd "sleep 30" --stress-timeout 2 >/dev/null 2>&1
if have_line "$E4" "异常终止=timeout"; then
  ok "F01-04 压力超时被记录为异常终止（timeout）"
else
  bad "F01-04 压力超时未被记录"
fi

# ---- F01-05 服务未运行时明确标记 unavailable，不得写 0 ----
node "$A_PREFIX/dist/src/runtime/cli-main.js" stop --data-root "$A_DATA" --port "$A_PORT" >/dev/null 2>&1
E5="$BASE/p01-stopped.txt"
bash "$REPO/scripts/field/p01-resource.sh" --out "$E5" --prefix "$A_PREFIX" --data-root "$A_DATA" \
  --port "$A_PORT" --post-minutes "" --sample-interval 1 >/dev/null 2>&1
if grep -q 'unavailable' "$E5" && ! grep -qE 'VmRSS=0 |heapUsedBytes=0 ' "$E5"; then
  ok "F01-05 服务未运行时明确标记 unavailable，未以零值代替"
else
  bad "F01-05 服务未运行时的记录不合法（可能写了 0）"
fi
node "$A_PREFIX/dist/src/runtime/cli-main.js" start --data-root "$A_DATA" --port "$A_PORT" >/dev/null 2>&1
sleep 2

# ---- F01-06 冷启动取证（身份校验通过才启停）----
E6="$BASE/p01-coldstart.txt"
bash "$REPO/scripts/field/p01-resource.sh" --out "$E6" --prefix "$A_PREFIX" --data-root "$A_DATA" \
  --port "$A_PORT" --post-minutes "" --sample-interval 1 --cold-start --allow-restart >/dev/null 2>&1
if grep -qE '启动耗时（含 stop→start→首次健康检查）=[0-9]+ms' "$E6"; then
  ok "F01-06 冷启动耗时与首次健康检查时间被记录"
else
  bad "F01-06 冷启动取证缺失启动耗时"
fi
if grep -q '冷启动后初始水位' "$E6"; then
  ok "F01-06b 冷启动资源水位被采样"
else
  bad "F01-06b 冷启动资源水位未采样"
fi

# ---- F01-07 身份不匹配时拒绝启停（不得误操作用户实例）----
BEFORE_PID="$(status_pid "$A_PREFIX" "$A_DATA" "$A_PORT")"
E7="$BASE/p01-identity.txt"
bash "$REPO/scripts/field/p01-resource.sh" --out "$E7" --prefix "$A_PREFIX" --data-root "$BASE/a/not-this-data" \
  --port "$A_PORT" --post-minutes "" --sample-interval 1 --cold-start --allow-restart >/dev/null 2>&1
AFTER_PID="$(status_pid "$A_PREFIX" "$A_DATA" "$A_PORT")"
if grep -qE '拒绝停止/启动|身份校验' "$E7" && [ "$BEFORE_PID" = "$AFTER_PID" ] && [ -n "$AFTER_PID" ]; then
  ok "F01-07 身份不匹配时拒绝启停，原实例未受影响（pid=$AFTER_PID）"
else
  bad "F01-07 身份不匹配保护未生效（before=$BEFORE_PID after=$AFTER_PID）"
fi

# ---------------------------------------------------------------- P02：观察不改变运行状态
SHIM="$BASE/shim"
mkdir -p "$SHIM"
MARKER="$BASE/wakelock-marker.txt"
cat >"$SHIM/termux-wake-lock" <<'EOF'
#!/bin/sh
echo "wake-lock $(date -Is)" >> "$F01_MARKER"
EOF
cat >"$SHIM/termux-wake-unlock" <<'EOF'
#!/bin/sh
echo "wake-unlock $(date -Is)" >> "$F01_MARKER"
EOF
chmod 0755 "$SHIM/termux-wake-lock" "$SHIM/termux-wake-unlock"

E8="$BASE/p02-observe.txt"
F01_MARKER="$MARKER" PATH="$SHIM:$PATH" bash "$REPO/scripts/field/p02-background.sh" --out "$E8" \
  --prefix "$A_PREFIX" --data-root "$A_DATA" --port "$A_PORT" --samples 2 --interval 30 >/dev/null 2>&1
if [ ! -f "$MARKER" ]; then
  ok "F01-08 观察采样期间未调用任何唤醒锁命令"
else
  bad "F01-08 观察采样期间调用了唤醒锁命令：$(cat "$MARKER")"
fi
if have_line "$E8" "不调用 termux-wake-lock / termux-wake-unlock"; then
  ok "F01-08b 证据中明确声明采样不改变运行状态"
else
  bad "F01-08b 证据缺少不改变运行状态的声明"
fi
if grep -q 'battery=unavailable' "$E8" && grep -q 'screen=unavailable' "$E8"; then
  ok "F01-08c 电池/屏幕等不可得项被明确标记 unavailable（未写零值）"
else
  bad "F01-08c 电池/屏幕不可得项未明确标记"
fi
if grep -q 'health=200' "$E8" && grep -q 'process=alive pid=' "$E8"; then
  ok "F01-08d 记录了进程存活与服务响应"
else
  bad "F01-08d 进程存活/服务响应记录缺失"
fi
if [ "$(grep -c -- '--- 采样 #' "$E8")" -eq 2 ]; then
  ok "F01-08e 采样次数受控（2 次）"
else
  bad "F01-08e 采样次数不符合 --samples"
fi

E9="$BASE/p02-resident.txt"
F01_MARKER="$MARKER" PATH="$SHIM:$PATH" bash "$REPO/scripts/field/p02-background.sh" --out "$E9" --set-mode resident >/dev/null 2>&1
RC9=$?
if [ "$RC9" -eq 0 ] && [ -f "$MARKER" ] && [ "$(grep -c 'wake-lock' "$MARKER")" -eq 1 ]; then
  ok "F01-09 resident 模式设置只调用一次唤醒锁且不采样"
else
  bad "F01-09 resident 模式设置行为异常（rc=$RC9 marker=$(cat "$MARKER" 2>/dev/null | tr '\n' ';')）"
fi
if grep -q '唤醒锁保持持有' "$E9"; then
  ok "F01-09b resident 退出后的锁状态被明确记录"
else
  bad "F01-09b resident 退出后状态未记录"
fi

E10="$BASE/p02-manual.txt"
F01_MARKER="$MARKER" PATH="$SHIM:$PATH" bash "$REPO/scripts/field/p02-background.sh" --out "$E10" --set-mode manual >/dev/null 2>&1
RC10=$?
if [ "$RC10" -eq 0 ] && [ "$(grep -c 'wake-' "$MARKER")" -eq 1 ]; then
  ok "F01-10 manual 模式不申请也不释放唤醒锁"
else
  bad "F01-10 manual 模式触碰了唤醒锁（rc=$RC10）"
fi
if grep -q '未触碰唤醒锁' "$E10"; then
  ok "F01-10b manual 退出后状态被明确记录"
else
  bad "F01-10b manual 退出后状态未记录"
fi

# ---------------------------------------------------------------- P03：实际升级流程
W3="$BASE/p03-work"
P3_PORT="$(free_port)"
E11="$BASE/p03.txt"
bash "$REPO/scripts/field/p03-lifecycle.sh" --out "$E11" --package "$PKG1" --upgrade-package "$PKG2" \
  --work-dir "$W3" --port "$P3_PORT" >/dev/null 2>&1
if have_line "$E11" "STEP upgrade"; then
  ok "F01-11 P03 实际执行了升级步骤"
else
  bad "F01-11 P03 未执行升级步骤"
fi
if have_line "$E11" "EXIT upgrade code=0"; then
  ok "F01-11b 升级退出码为 0"
else
  bad "F01-11b 升级未成功（见 $E11）"
fi
if grep -q 'SNAPSHOT 升级前' "$E11" && grep -q 'SNAPSHOT 升级后' "$E11"; then
  ok "F01-11c 升级前后均采集了版本/身份/数据/服务快照"
else
  bad "F01-11c 升级前后快照缺失"
fi
if grep -q '2.0.0-s5f1' "$E11" && grep -q '2.0.0-s5f2' "$E11"; then
  ok "F01-11d 升级前后程序版本均被记录"
else
  bad "F01-11d 升级前后程序版本记录缺失"
fi
if grep -q '"readable":true' "$E11"; then
  ok "F01-11e 数据可读性只读探针通过"
else
  bad "F01-11e 数据可读性探针未通过"
fi
if grep -q '人工验收项' "$E11"; then
  ok "F01-11f 人工验收项被明确列出"
else
  bad "F01-11f 未列出人工验收项"
fi

# ---- F01-12 生产路径拒绝 ----
OUT12="$BASE/p03-prod-refuse.txt"
bash "$REPO/scripts/field/p03-lifecycle.sh" --out "$OUT12" --prefix "$HOME/.umcm" --data-root "$HOME/.umcm-data" >"$BASE/p03-prod.log" 2>&1
RC12=$?
if [ "$RC12" -eq 2 ] && grep -q '拒绝执行' "$BASE/p03-prod.log"; then
  ok "F01-12 P03 拒绝作用于生产路径"
else
  bad "F01-12 P03 未拒绝生产路径（rc=$RC12）"
fi

# ---------------------------------------------------------------- P04：预演与实际卸载
W4="$BASE/p04-work"
P4_PREFIX="$W4/.umcm"
P4_DATA="$W4/.umcm-data"
P4_PLUGINS="$W4/plugins"
P4_PORT="$(free_port)"
mkdir -p "$W4" "$P4_PLUGINS"
bash "$PKG1/install.sh" --prefix "$P4_PREFIX" --data-root "$P4_DATA" --port "$P4_PORT" >"$BASE/p04-install.log" 2>&1
mkdir -p "$P4_PLUGINS/other-plugin"
printf '{"name":"other-plugin"}\n' >"$P4_PLUGINS/other-plugin/package.json"
ln -sfn "$P4_PREFIX/adapter/dsh-go" "$P4_PLUGINS/umcm-dsh-go"
P4_PROFILE="$W4/cordis.yml"
cat >"$P4_PROFILE" <<'EOF'
plugins:
  - name: other-plugin
    config:
      keep: true
  - name: umcm-dsh-go
    config:
      baseUrl: http://127.0.0.1:8766
EOF

# ---- F01-13 预演不删除任何文件 ----
E13="$BASE/p04-dryrun.txt"
bash "$REPO/scripts/field/p04-uninstall.sh" --out "$E13" --prefix "$P4_PREFIX" --data-root "$P4_DATA" \
  --plugin-dir "$P4_PLUGINS" --profile "$P4_PROFILE" --port "$P4_PORT" >/dev/null 2>&1
if [ -f "$P4_PREFIX/scripts/uninstall.sh" ] && [ -f "$P4_DATA/state/umcm.sqlite" ] && [ -L "$P4_PLUGINS/umcm-dsh-go" ]; then
  ok "F01-13 卸载预演未删除程序目录、数据与插件链接"
else
  bad "F01-13 卸载预演产生了破坏性副作用"
fi
if have_line "$E13" "$P4_PREFIX/scripts/uninstall.sh"; then
  ok "F01-13b 卸载入口定位为 <prefix>/scripts/uninstall.sh"
else
  bad "F01-13b 卸载入口定位错误"
fi
if have_line "$E13" "预演"; then
  ok "F01-13c 证据明确标注为预演模式"
else
  bad "F01-13c 证据未标注预演模式"
fi

# ---- F01-14 实际卸载与数据保留 ----
E14="$BASE/p04-apply.txt"
bash "$REPO/scripts/field/p04-uninstall.sh" --out "$E14" --prefix "$P4_PREFIX" --data-root "$P4_DATA" \
  --plugin-dir "$P4_PLUGINS" --profile "$P4_PROFILE" --port "$P4_PORT" --apply >/dev/null 2>&1
if [ -f "$P4_DATA/state/umcm.sqlite" ]; then
  ok "F01-14 默认卸载保留 UMCM 数据"
else
  bad "F01-14 默认卸载丢失了 UMCM 数据"
fi
if [ ! -d "$P4_PREFIX" ] || [ ! -f "$P4_PREFIX/dist/src/runtime/main.js" ]; then
  ok "F01-14b Core 程序目录已被卸载"
else
  bad "F01-14b Core 程序目录仍存在"
fi
if [ -d "$P4_PLUGINS/other-plugin" ] && [ ! -L "$P4_PLUGINS/umcm-dsh-go" ]; then
  ok "F01-14c 卸载范围未影响其他插件，本插件链接已清理"
else
  bad "F01-14c 卸载范围异常（其他插件被删或本插件链接残留）"
fi
if grep -q 'other-plugin' "$E14" && grep -q '真实宿主验收确认' "$E14"; then
  ok "F01-14d 证据记录了其他插件与真实宿主人工核对项"
else
  bad "F01-14d 证据缺少范围边界或人工核对项"
fi

# ---------------------------------------------------------------- 收尾
node "$A_PREFIX/dist/src/runtime/cli-main.js" stop --data-root "$A_DATA" --port "$A_PORT" >/dev/null 2>&1
for pid in $(pgrep -f "$BASE" 2>/dev/null); do kill -TERM "$pid" 2>/dev/null; done
echo "PASS=$PASS FAIL=$FAIL"
[ "$FAIL" -eq 0 ] || exit 1
