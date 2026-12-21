#!/usr/bin/env bash
# S5-M1.1-Final F05：升级 / 程序回滚 / 服务恢复 生命周期协调专项实测。
#
# 覆盖 H06 未覆盖的路径：新程序**真实启动成功**（真实 Core 在运行、持有端口与生命周期锁），
# 但升级后的健康检查失败 → 脚本必须先停止这个仍在运行的新程序，再回滚程序目录并恢复
# 升级前的运行状态；否则回滚会删除仍在运行的程序目录，且恢复启动会因端口/锁冲突失败。
#
# 真实脚本 + 真实 Core + 真实文件系统断言。
# 用法：bash tests/lifecycle/s5m11-final-upgrade-recovery.sh [工作目录]
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BASE="${1:-/tmp/umcm-s5m11-final-lifecycle}"
PASS=0; FAIL=0
ok() { printf 'PASS %s\n' "$1"; PASS=$((PASS+1)); }
bad() { printf 'FAIL %s :: %s\n' "$1" "${2:-}"; FAIL=$((FAIL+1)); }
chk() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected=$3 actual=$2"; fi }

rm -rf "$BASE"; mkdir -p "$BASE"
build_pkg() {
  local out="$1" version="$2"
  rm -rf "$out"; mkdir -p "$out/app" "$out/lib"
  for f in package.json package-lock.json README.md tsconfig.json; do
    [ -e "$REPO/$f" ] && cp -a "$REPO/$f" "$out/app/"
  done
  cp -a "$REPO/dist" "$REPO/migrations" "$REPO/adapter" "$out/app/"
  node -e '
const fs=require("fs");const p=process.argv[1];const v=process.argv[2];
const j=JSON.parse(fs.readFileSync(p,"utf8"));j.version=v;fs.writeFileSync(p,JSON.stringify(j,null,2)+"\n");
' "$out/app/package.json" "$version"
  cp -a "$REPO/scripts/install.sh" "$REPO/scripts/upgrade.sh" "$REPO/scripts/uninstall.sh" "$out/"
  cp -a "$REPO/scripts/lib/umcm-common.sh" "$out/lib/"
  chmod 0755 "$out/install.sh" "$out/upgrade.sh" "$out/uninstall.sh" "$out/lib/umcm-common.sh"
}

build_pkg "$BASE/pkg-v1" "2.0.0-s5"
build_pkg "$BASE/pkg-v2" "2.0.0-s6"

# 新程序：start/stop/backup 全部走真实 CLI（真实 Core 会真正启动并持有端口与锁），
# 只有 status 失败 → 升级后的真实健康检查必然失败，但新 Core 仍在运行。
build_pkg "$BASE/pkg-livefail" "2.0.0-s6-livefail"
mv "$BASE/pkg-livefail/app/dist/src/runtime/cli-main.js" "$BASE/pkg-livefail/app/dist/src/runtime/cli-main.real.js"
cat > "$BASE/pkg-livefail/app/dist/src/runtime/cli-main.js" <<'EOF'
#!/usr/bin/env node
// 注入：只有 status 失败；其余命令在**同一进程内**转交真实 CLI（保持与真实入口完全一致的
// 进程/文件描述符语义），因此 start 会真正拉起一个真实运行、持有端口与锁的新 Core。
const args = process.argv.slice(2);
if (args[0] === 'status') {
  process.stderr.write('注入：status 失败（真实 Core 仍在运行）\n');
  process.exit(1);
}
process.argv = [process.argv[0], require('node:path').join(__dirname, 'cli-main.real.js'), ...args];
require('./cli-main.real.js');
EOF
chmod 0755 "$BASE/pkg-livefail/app/dist/src/runtime/cli-main.js"

# 与 upgrade.sh 使用同一个只读探针（scripts/lib/umcm-common.sh 的 umcm_service_probe）。
. "$REPO/scripts/lib/umcm-common.sh"
probe_svc() {
  local j; j="$(umcm_service_probe "$1" "$2" "$3")"
  printf '%s %s %s' "$(printf '%s' "$j" | umcm_json_field running)" "$(printf '%s' "$j" | umcm_json_field pid)" "$(printf '%s' "$j" | umcm_json_field schemaVersion)"
}
pkg_version() { node -e 'process.stdout.write(String(require(process.argv[1]).version))' "$1"; }
mid() { node -e 'try{const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m[process.argv[2]]??""))}catch(e){process.stdout.write("ERR")}' "$1" "$2"; }

# ---- F05-1：新 Core 真实运行 + 健康检查失败 → 必须停止新程序、回滚并恢复升级前运行状态 ----
E="$BASE/f05-1"; mkdir -p "$E/home"
P="$E/.umcm"; D="$E/.umcm-data"; PORT=18901
HOME="$E/home" bash "$BASE/pkg-v1/install.sh" --prefix "$P" --data-root "$D" --port "$PORT" >"$BASE/f05-1-install.log" 2>&1
INSTALL_ID="$(mid "$P/.umcm-install.json" installId)"
PRE="$(probe_svc "$P/dist/src/runtime/cli-main.js" "$D" "$PORT")"
[ "$PRE" != "" ] && [ "$(printf '%s' "$PRE" | cut -d' ' -f1)" = "true" ] && ok "F05-1 前置：安装后旧 Core 实际运行中" || bad "F05-1 前置：安装后旧 Core 实际运行中" "$PRE"

timeout 240 bash "$BASE/pkg-livefail/upgrade.sh" --from "$BASE/pkg-livefail" --prefix "$P" --data-root "$D" --port "$PORT" >"$BASE/f05-1.log" 2>&1; rc=$?
chk "F05-1 健康检查失败后退出码=10（已回滚且服务恢复）" "$rc" "10"
grep -q "失败阶段：健康检查" "$BASE/f05-1.log" && ok "F05-1 准确报告失败阶段为健康检查" || bad "F05-1 准确报告失败阶段为健康检查" ""
grep -q "回滚前停止当前程序" "$BASE/f05-1.log" && ok "F05-1 回滚前停止了仍在运行的新程序" || bad "F05-1 回滚前停止了仍在运行的新程序" ""
grep -q "恢复结果：回滚成功，服务运行状态已恢复" "$BASE/f05-1.log" && ok "F05-1 明确报告回滚成功且服务已恢复" || bad "F05-1 明确报告回滚成功且服务已恢复" "$(grep '恢复结果' "$BASE/f05-1.log")"
grep -q "健康检查通过（失败恢复）" "$BASE/f05-1.log" && ok "F05-1 恢复后执行了真实健康检查" || bad "F05-1 恢复后执行了真实健康检查" ""
chk "F05-1 回滚后程序版本恢复为升级前" "$(pkg_version "$P/package.json")" "2.0.0-s5"
chk "F05-1 回滚后安装身份不变" "$(mid "$P/.umcm-install.json" installId)" "$INSTALL_ID"
POST="$(probe_svc "$P/dist/src/runtime/cli-main.js" "$D" "$PORT")"
[ "$(printf '%s' "$POST" | cut -d' ' -f1)" = "true" ] && ok "F05-1 恢复后旧 Core 实际运行（$POST）" || bad "F05-1 恢复后旧 Core 实际运行" "$POST"
# 端口上不得残留新程序进程：旧 Core 必须独占该端口
LEFT="$(pgrep -f "cli-main.real.js" | wc -l | tr -d ' ')"
chk "F05-1 无残留的新程序进程" "$LEFT" "0"

# ---- F05-2：失败后重新升级必须成功（升级幂等、身份保持） ----
timeout 240 bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$P" --data-root "$D" --port "$PORT" >"$BASE/f05-2.log" 2>&1; rc=$?
chk "F05-2 重新升级退出码" "$rc" "0"
chk "F05-2 重新升级后程序版本" "$(pkg_version "$P/package.json")" "2.0.0-s6"
chk "F05-2 重新升级后安装身份不变" "$(mid "$P/.umcm-install.json" installId)" "$INSTALL_ID"
POST2="$(probe_svc "$P/dist/src/runtime/cli-main.js" "$D" "$PORT")"
[ "$(printf '%s' "$POST2" | cut -d' ' -f1)" = "true" ] && ok "F05-2 重新升级后服务运行中" || bad "F05-2 重新升级后服务运行中" "$POST2"
node "$P/dist/src/runtime/cli-main.js" stop --data-root "$D" --port "$PORT" >/dev/null 2>&1 || true

printf '\n== PASS=%s FAIL=%s ==\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
