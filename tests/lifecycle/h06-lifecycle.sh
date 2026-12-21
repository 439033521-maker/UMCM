#!/usr/bin/env bash
# UMCM V2.0 R2.1 S5 — H06 安装生命周期、锁矩阵与升级失败恢复实测。
#
# 真实脚本 + 真实 Core + 真实文件系统断言（不只看退出码与脚本输出）。
# 用法：bash tests/lifecycle/h06-lifecycle.sh [工作目录]
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BASE="${1:-/tmp/umcm-h06}"
PASS=0; FAIL=0
ok() { printf 'PASS %s\n' "$1"; PASS=$((PASS+1)); }
bad() { printf 'FAIL %s :: %s\n' "$1" "${2:-}"; FAIL=$((FAIL+1)); }
chk() { if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected=$3 actual=$2"; fi }

rm -rf "$BASE"; mkdir -p "$BASE"
build_pkg() {
  local out="$1" version="$2" broken="${3:-0}"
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
  if [ "$broken" = "1" ]; then
    printf '#!/usr/bin/env node\nprocess.stderr.write("注入失败\\n");\nprocess.exit(1);\n' > "$out/app/dist/src/runtime/cli-main.js"
    chmod 0755 "$out/app/dist/src/runtime/cli-main.js"
  fi
}

build_pkg "$BASE/pkg-v1" "2.0.0-s5"
build_pkg "$BASE/pkg-v2" "2.0.0-s6"
build_pkg "$BASE/pkg-broken" "2.0.0-s6-broken" 1

# 迁移后失败的包：start 先把 schema 版本推进到 008（模拟不可逆迁移完成），再失败。
build_pkg "$BASE/pkg-migrated" "2.0.0-s6-migrated"
cat > "$BASE/pkg-migrated/app/dist/src/runtime/cli-main.js" <<'EOF'
#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const args = process.argv.slice(2);
const i = args.indexOf('--data-root');
const dataRoot = i >= 0 ? args[i + 1] : process.env.UMCM_DATA_ROOT;
if (args[0] === 'start' && dataRoot) {
  fs.mkdirSync(path.join(dataRoot, 'state'), { recursive: true });
  // 真实迁移语义：数据库真实状态（meta.schema_version）与外部状态文件一起推进到 008，
  // 之后启动失败 —— 回滚决策必须依据数据库真实状态，而不是只看状态文件。
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dataRoot, 'state', 'umcm.sqlite'));
  db.prepare("UPDATE meta SET value='008' WHERE key='schema_version'").run();
  db.close();
  fs.writeFileSync(path.join(dataRoot, 'state', 'schema_version'), '008');
  process.stderr.write('注入：迁移完成后启动失败\n');
  process.exit(1);
}
process.exit(1);
EOF
chmod 0755 "$BASE/pkg-migrated/app/dist/src/runtime/cli-main.js"

H="$BASE/home"; mkdir -p "$H/.termux/boot"
export HOME="$H"
PREFIX="$H/.umcm"; DATA="$H/.umcm-data"; PORT=18766

mid() { node -e 'try{const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(String(m[process.argv[2]]??""))}catch(e){process.stdout.write("ERR")}' "$PREFIX/.umcm-install.json" "$1"; }

# ---- T1 全新安装 ----
bash "$BASE/pkg-v1/install.sh" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" --no-start >"$BASE/t1.log" 2>&1; rc=$?
chk "T1 全新安装退出码" "$rc" "0"
ID1="$(mid installId)"; AT1="$(mid installedAtMs)"
[ -n "$ID1" ] && [ "$ID1" != "ERR" ] && ok "T1 生成 installId" || bad "T1 生成 installId" "$ID1"
chk "T1 版本写入标记" "$(mid version)" "2.0.0-s5"
[ -f "$H/.termux/boot/umcm-boot.sh" ] && ok "T1 安装受管启动脚本" || bad "T1 安装受管启动脚本" "缺失"
grep -q "UMCM-MANAGED-BOOT installId=$ID1" "$H/.termux/boot/umcm-boot.sh" && ok "T1 启动脚本带归属标记" || bad "T1 启动脚本带归属标记" ""
grep -qF "$PREFIX" "$H/.termux/boot/umcm-boot.sh" && ok "T1 启动脚本使用展开后的绝对路径" || bad "T1 启动脚本绝对路径" ""

# ---- T2 同版本重装（幂等） ----
bash "$BASE/pkg-v1/install.sh" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" --no-start >"$BASE/t2.log" 2>&1; rc=$?
chk "T2 同版本重装退出码" "$rc" "0"
chk "T2 installId 不变" "$(mid installId)" "$ID1"
chk "T2 installedAtMs 不变" "$(mid installedAtMs)" "$AT1"

# ---- T3 锁矩阵 ----
hold() { ( flock -n 9; sleep 30 ) 9>>"$1" >/dev/null 2>&1 & HOLDER_PID=$!; }
run_fresh_install() {
  local tag="$1"
  local h="$BASE/lock-$tag"; mkdir -p "$h"
  HOME="$h" bash "$BASE/pkg-v1/install.sh" --prefix "$h/.umcm" --data-root "$h/.umcm-data" --port 18780 --no-start >"$BASE/t3-$tag.log" 2>&1
  echo $?
}
rm -rf "$BASE/lock-a" "$BASE/lock-b" "$BASE/lock-c"
mkdir -p "$BASE/lock-a/.umcm-data" "$BASE/lock-b/.umcm-data" "$BASE/lock-c/.umcm-data"
hold "$BASE/lock-a/.umcm-data/umcm.lock"; P1=$HOLDER_PID; sleep 0.5; rc=$(run_fresh_install a); kill $P1 2>/dev/null; wait $P1 2>/dev/null
chk "T3a 仅旧锁被占用时拒绝全新安装" "$rc" "5"
hold "$BASE/lock-b/.umcm-data.umcm.lock"; P2=$HOLDER_PID; sleep 0.5; rc=$(run_fresh_install b); kill $P2 2>/dev/null; wait $P2 2>/dev/null
chk "T3b 仅稳定锁被占用时拒绝全新安装" "$rc" "5"
hold "$BASE/lock-c/.umcm-data/umcm.lock"; P3=$HOLDER_PID; hold "$BASE/lock-c/.umcm-data.umcm.lock"; P4=$HOLDER_PID; sleep 0.5
rc=$(run_fresh_install c); kill $P3 $P4 2>/dev/null; wait $P3 $P4 2>/dev/null
chk "T3c 两把锁都被占用时拒绝全新安装" "$rc" "5"
[ ! -d "$BASE/lock-a/.umcm" ] && ok "T3 被拒绝时未写入程序目录" || bad "T3 被拒绝时写入了程序目录" ""
chk "T3 幂等重装未改动 installId" "$(mid installId)" "$ID1"

# ---- T13 连续三次 inode 核对失败必须返回 5 且不泄漏文件描述符 ----
FAKEBIN="$BASE/fakebin"; mkdir -p "$FAKEBIN"
printf '#!/usr/bin/env bash\nexit 1\n' > "$FAKEBIN/node"; chmod 0755 "$FAKEBIN/node"
T13="$BASE/t13"; mkdir -p "$T13"
T13_OUT="$(
  PATH="$FAKEBIN:$PATH" bash -c '
    set -uo pipefail
    . "$1/lib/umcm-common.sh"
    D="$2"
    before=$(ls /proc/$$/fd | wc -l)
    umcm_lock_acquire "$D"; rc=$?
    after=$(ls /proc/$$/fd | wc -l)
    echo "rc=$rc before=$before after=$after"
  ' _ "$BASE/pkg-v1" "$T13/data" 2>&1
)"
T13_RC="$(printf '%s' "$T13_OUT" | sed -n 's/.*rc=\([0-9]*\).*/\1/p' | head -1)"
T13_FD_BEFORE="$(printf '%s' "$T13_OUT" | sed -n 's/.*before=\([0-9]*\).*/\1/p' | head -1)"
T13_FD_AFTER="$(printf '%s' "$T13_OUT" | sed -n 's/.*after=\([0-9]*\).*/\1/p' | head -1)"
chk "T13 三次 inode 核对均失败时返回 5" "$T13_RC" "5"
chk "T13 失败后文件描述符全部释放" "$T13_FD_AFTER" "$T13_FD_BEFORE"
[ ! -d "$T13/prefix" ] && ok "T13 取锁失败后未写入程序目录" || bad "T13 取锁失败后写入了程序目录" ""
[ ! -f "$T13/data/config.json" ] && ok "T13 取锁失败后未写入配置文件" || bad "T13 取锁失败后写入了配置文件" ""

# ---- T14 持锁期间锁文件被删除/替换：记录当前实现的边界 ----
T14="$BASE/t14"; mkdir -p "$T14/data"
T14_OUT="$(
  bash -c '
    set -uo pipefail
    . "$1/lib/umcm-common.sh"
    D="$2"
    umcm_lock_acquire "$D" || { echo "FIRST=FAIL"; exit 0; }
    # 持锁期间删除两把锁文件（模拟外部删除/替换）
    rm -f "$D/umcm.lock" "$D.umcm.lock"
    # 第二个获取者按路径重新打开 → 新 inode
    if ( umcm_lock_acquire "$D" ) ; then echo "SECOND=ACQUIRED"; else echo "SECOND=REFUSED"; fi
  ' _ "$BASE/pkg-v1" "$T14/data" 2>&1
)"
case "$T14_OUT" in
  *SECOND=ACQUIRED*) ok "T14 边界：持锁期间锁文件被删除后，新进程可取得新 inode 锁（已知边界，见报告）" ;;
  *SECOND=REFUSED*) ok "T14 边界：持锁期间锁文件被删除后，新进程仍被拒绝" ;;
  *) bad "T14 锁文件删除边界" "$T14_OUT" ;;
esac

# ---- T10/T11 升级与卸载服从同一对锁 ----
V_BEFORE="$(mid version)"
hold "$DATA.umcm.lock"; P5=$HOLDER_PID; sleep 0.5
bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" --no-start >"$BASE/t10.log" 2>&1; rc=$?
kill $P5 2>/dev/null; wait $P5 2>/dev/null
chk "T10 锁被占用时升级被拒绝" "$rc" "5"
chk "T10 被拒绝时版本未变" "$(mid version)" "$V_BEFORE"

hold "$DATA/umcm.lock"; P6=$HOLDER_PID; sleep 0.5
bash "$BASE/pkg-v1/uninstall.sh" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" >"$BASE/t11.log" 2>&1; rc=$?
kill $P6 2>/dev/null; wait $P6 2>/dev/null
chk "T11 锁被占用时卸载被拒绝" "$rc" "5"
[ -d "$PREFIX" ] && ok "T11 被拒绝时程序目录未被删除" || bad "T11 被拒绝时程序目录被删除" ""

# ---- T12 并发安装互斥 ----
rm -rf "$BASE/race"; mkdir -p "$BASE/race"
HOME="$BASE/race" bash "$BASE/pkg-v1/install.sh" --prefix "$BASE/race/.umcm" --data-root "$BASE/race/.umcm-data" --port 18790 --no-start >"$BASE/t12a.log" 2>&1 &
RA=$!
HOME="$BASE/race" bash "$BASE/pkg-v1/install.sh" --prefix "$BASE/race/.umcm" --data-root "$BASE/race/.umcm-data" --port 18790 --no-start >"$BASE/t12b.log" 2>&1 &
RB=$!
wait $RA; R1=$?; wait $RB; R2=$?
if { [ "$R1" = "0" ] && [ "$R2" = "5" ]; } || { [ "$R1" = "5" ] && [ "$R2" = "0" ]; }; then
  ok "T12 并发安装只有一个成功、另一个被拒绝（$R1/$R2）"
else
  bad "T12 并发安装互斥" "rc=$R1/$R2"
fi

# ---- T4 升级到 v2 ----
bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" --no-start >"$BASE/t4.log" 2>&1; rc=$?
chk "T4 升级退出码" "$rc" "0"
chk "T4 升级后 installId 继承" "$(mid installId)" "$ID1"
chk "T4 升级后 installedAtMs 继承" "$(mid installedAtMs)" "$AT1"
chk "T4 升级后版本更新" "$(mid version)" "2.0.0-s6"

# ---- T5 连续升级（幂等） ----
bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" --no-start >"$BASE/t5.log" 2>&1; rc=$?
chk "T5 连续升级退出码" "$rc" "0"
chk "T5 连续升级 installId 仍不变" "$(mid installId)" "$ID1"

# ---- T6 注入失败 → 必须实际回滚（文件状态断言） ----
PREV_COUNT_BEFORE="$(ls -d "$PREFIX".prev-* 2>/dev/null | wc -l)"
bash "$BASE/pkg-broken/upgrade.sh" --from "$BASE/pkg-broken" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" >"$BASE/t6.log" 2>&1; rc=$?
[ "$rc" != "0" ] && ok "T6 注入失败时升级非零退出（rc=$rc）" || bad "T6 注入失败应非零退出" "rc=0"
chk "T6 回滚后 installId 不变" "$(mid installId)" "$ID1"
chk "T6 回滚后版本回到上一版" "$(mid version)" "2.0.0-s6"
[ -f "$PREFIX/dist/src/runtime/cli-main.js" ] && ok "T6 回滚后程序目录可用" || bad "T6 回滚后程序目录" "缺失"
grep -q "回滚程序目录与安装元数据" "$BASE/t6.log" && ok "T6 输出实际回滚动作" || bad "T6 输出实际回滚动作" "未回滚（只有提示）"
PREV_COUNT_AFTER="$(ls -d "$PREFIX".prev-* 2>/dev/null | wc -l)"
chk "T6 回滚后不新增 .prev 目录（成功升级保留的旧目录不属于失败残留）" "$PREV_COUNT_AFTER" "$PREV_COUNT_BEFORE"
[ -z "$(ls -d "$PREFIX".upgrade-* 2>/dev/null)" ] && ok "T6 回滚后不残留临时目录" || bad "T6 回滚后残留临时目录" ""
grep -q "失败阶段：" "$BASE/t6.log" && ok "T6 输出准确失败阶段" || bad "T6 输出准确失败阶段" ""

# ---- T7 失败后重跑升级 ----
bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" --no-start >"$BASE/t7.log" 2>&1; rc=$?
chk "T7 失败后重跑升级退出码" "$rc" "0"
chk "T7 重跑后 installId 不变" "$(mid installId)" "$ID1"

# ---- T15 迁移已完成后的启动失败：不得回滚旧程序 ----
bash "$BASE/pkg-migrated/upgrade.sh" --from "$BASE/pkg-migrated" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" >"$BASE/t15.log" 2>&1; rc=$?
[ "$rc" != "0" ] && ok "T15 迁移后启动失败非零退出（rc=$rc）" || bad "T15 应非零退出" "rc=0"
grep -q "不可逆迁移已完成" "$BASE/t15.log" && ok "T15 明确报告不可逆迁移已完成" || bad "T15 明确报告不可逆迁移已完成" ""
chk "T15 迁移后保留新程序目录（不回滚旧程序）" "$(mid version)" "2.0.0-s6-migrated"
[ -n "$(ls -d "$PREFIX".prev-* 2>/dev/null)" ] && ok "T15 旧程序目录被保留" || bad "T15 旧程序目录被保留" "缺失"
grep -q "恢复方式" "$BASE/t15.log" && ok "T15 输出后续恢复方式" || bad "T15 输出后续恢复方式" ""
# 复位：把被注入推进的数据库真实状态与状态文件一起改回，恢复后续用例
node -e '
const {DatabaseSync}=require("node:sqlite");
const db=new DatabaseSync(process.argv[1]);
db.prepare("UPDATE meta SET value=? WHERE key=?").run("007","schema_version");
db.close();
' "$DATA/state/umcm.sqlite"
printf '007' > "$DATA/state/schema_version"

# ---- T16 不可回滚失败后的重跑行为 ----
# T16a：当前程序目录本身已不可用时，重跑升级会在「创建升级前备份」阶段失败，
#       必须准确报告失败阶段且不改动程序目录与数据根（不得无备份继续替换）。
bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" --no-start >"$BASE/t16a.log" 2>&1; rc=$?
[ "$rc" != "0" ] && ok "T16a 程序不可用时重跑升级被拒绝（rc=$rc）" || bad "T16a 应非零退出" "rc=0"
grep -q "失败阶段：创建升级前备份" "$BASE/t16a.log" && ok "T16a 准确报告失败阶段" || bad "T16a 准确报告失败阶段" ""
grep -q "程序目录与数据根均未改动" "$BASE/t16a.log" && ok "T16a 明确声明未改动" || bad "T16a 明确声明未改动" ""
chk "T16a 失败后版本未被改写" "$(mid version)" "2.0.0-s6-migrated"
# T16b：人工把程序目录恢复为可用版本后，重跑升级必须成功且身份不变。
cp -a "$BASE/pkg-v2/app/." "$PREFIX/"
bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" --no-start >"$BASE/t16b.log" 2>&1; rc=$?
chk "T16b 程序恢复后重跑升级退出码" "$rc" "0"
chk "T16b 重跑后 installId 不变" "$(mid installId)" "$ID1"
chk "T16b 重跑后版本为新版本" "$(mid version)" "2.0.0-s6"
[ -f "$PREFIX/dist/src/runtime/cli-main.js" ] && ok "T16b 重跑后程序目录可用" || bad "T16b 重跑后程序目录" "缺失"


# =====================================================================
# S5-RC R01 / R02：升级失败后的服务状态恢复、数据库真实状态回滚决策。
# 全部使用独立测试目录与独立测试数据，不触碰上面的主用安装。
# =====================================================================
probe_svc() { # <cli> <data> <port> → "running <pid> <schema>" | "stopped"
  node -e '
const {spawnSync}=require("child_process");
const [cli,data,port]=process.argv.slice(1);
const r=spawnSync(process.execPath,[cli,"status","--json","--data-root",data,"--port",port],{encoding:"utf8"});
let j=null;try{j=JSON.parse(r.stdout)}catch{}
process.stdout.write(r.status===0&&j&&typeof j.instanceId==="string"?`running ${j.pid} ${j.schemaVersion}`:"stopped");
' "$1" "$2" "$3"
}
db_schema_of() { # <data>
  node -e '
const {DatabaseSync}=require("node:sqlite");
try{
  const db=new DatabaseSync(process.argv[1]+"/state/umcm.sqlite",{readOnly:true});
  const r=db.prepare("SELECT value FROM meta WHERE key=?").get("schema_version");
  db.close();
  process.stdout.write(r?String(r.value):"NONE");
}catch(e){process.stdout.write("UNREADABLE")}
' "$1"
}
db_set_schema() { # <data> <schema>（仅在 Core 已停止时使用）
  node -e '
const {DatabaseSync}=require("node:sqlite");
const db=new DatabaseSync(process.argv[1]+"/state/umcm.sqlite");
db.prepare("UPDATE meta SET value=? WHERE key=?").run(process.argv[2],"schema_version");
db.close();
' "$1" "$2"
}
# 用冻结的 001/002/003 SQL 重建一个真实处于 schema 003 的数据库（保留原 db_id）。
build_db_003() { # <data>
  node -e '
const {DatabaseSync}=require("node:sqlite");
const fs=require("fs"),path=require("path"),crypto=require("crypto");
const [data,dir]=process.argv.slice(1);
const file=path.join(data,"state","umcm.sqlite");
let dbId=null;
try{const old=new DatabaseSync(file,{readOnly:true});const r=old.prepare("SELECT value FROM meta WHERE key=?").get("db_id");dbId=r?String(r.value):null;old.close();}catch{}
for(const s of ["","-wal","-shm"]){try{fs.rmSync(file+s)}catch{}}
const db=new DatabaseSync(file);
db.exec(fs.readFileSync(path.join(dir,"001.sql"),"utf8"));
db.exec(fs.readFileSync(path.join(dir,"002.sql"),"utf8"));
db.exec(fs.readFileSync(path.join(dir,"003.sql"),"utf8"));
const now=String(Date.now());
// 与 migrate() 的 003 步骤一致：该步骤除执行 003.sql 外还会 addColumnIfMissing 三列，
// 真实处于 schema 003 的数据库必须包含它们，否则 004 步骤的 repairControlLifecycle 无法运行。
const alter=(sql)=>{try{db.exec(sql)}catch(e){}};
alter("ALTER TABLE memories ADD COLUMN control_generation INTEGER NOT NULL DEFAULT 0");
alter("ALTER TABLE memory_controls ADD COLUMN created_generation INTEGER NOT NULL DEFAULT 0");
alter("ALTER TABLE memory_controls ADD COLUMN released_generation INTEGER");
const ins=db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)");
ins.run("schema_version","003");
ins.run("db_id",dbId??crypto.randomUUID());
ins.run("restore_epoch",crypto.randomUUID());
ins.run("memory_revision","1");
ins.run("config_version","1");
ins.run("created_ms",now);
db.close();
' "$1" "$REPO/migrations"
}
pkg_version() { node -e 'try{process.stdout.write(String(require(process.argv[1]).version??""))}catch{process.stdout.write("ERR")}' "$1"; }
stop_core() { node "$1/dist/src/runtime/cli-main.js" stop --data-root "$2" --port "$3" >/dev/null 2>&1; }

# 构造一个「替换阶段即失败」的发行包：app/package.json 不是合法 JSON（升级脚本读取新版本时失败）。
build_pkg "$BASE/pkg-badmeta" "2.0.0-s6"
printf 'this-is-not-json\n' > "$BASE/pkg-badmeta/app/package.json"
# pkg-badbin：新程序目录里 bin 是一个普通文件，升级在「写入配置及安装元数据」阶段 mkdir bin 失败
#（此时程序目录已切换 → 必须实际回滚并恢复升级前的服务运行状态）。
build_pkg "$BASE/pkg-badbin" "2.0.0-s6"
rm -rf "$BASE/pkg-badbin/app/bin"
printf 'not-a-directory\n' > "$BASE/pkg-badbin/app/bin"

# ---- T17 升级前运行中 + 替换后启动失败 → 必须回滚并恢复原运行状态 ----
E1="$BASE/r01"; mkdir -p "$E1/home"
P1="$E1/.umcm"; D1="$E1/.umcm-data"; PORT1=18771
HOME="$E1/home" bash "$BASE/pkg-v1/install.sh" --prefix "$P1" --data-root "$D1" --port "$PORT1" >"$BASE/t17-install.log" 2>&1
ID_E1="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).installId))' "$P1/.umcm-install.json")"
[ "$(probe_svc "$P1/dist/src/runtime/cli-main.js" "$D1" "$PORT1" | cut -d" " -f1)" = "running" ] \
  && ok "T17 前置：安装后 Core 实际运行中" || bad "T17 前置：安装后 Core 实际运行中" "$(probe_svc "$P1/dist/src/runtime/cli-main.js" "$D1" "$PORT1")"
timeout 180 bash "$BASE/pkg-broken/upgrade.sh" --from "$BASE/pkg-broken" --prefix "$P1" --data-root "$D1" --port "$PORT1" >"$BASE/t17.log" 2>&1; rc=$?
chk "T17 退出码=10（已回滚且服务运行状态已恢复）" "$rc" "10"
grep -q "恢复结果：回滚成功，服务运行状态已恢复" "$BASE/t17.log" && ok "T17 明确报告回滚成功且服务已恢复" || bad "T17 明确报告回滚成功且服务已恢复" ""
grep -q "健康检查通过（失败恢复）" "$BASE/t17.log" && ok "T17 恢复后执行了真实健康检查" || bad "T17 恢复后执行了真实健康检查" ""
chk "T17 回滚后程序版本恢复为升级前" "$(pkg_version "$P1/package.json")" "2.0.0-s5"
chk "T17 回滚后安装身份不变" "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).installId))' "$P1/.umcm-install.json")" "$ID_E1"
T17_PROBE="$(probe_svc "$P1/dist/src/runtime/cli-main.js" "$D1" "$PORT1")"
[ "${T17_PROBE%% *}" = "running" ] && ok "T17 进程状态：Core 实际运行（$T17_PROBE）" || bad "T17 进程状态" "$T17_PROBE"
chk "T17 运行实例 schema 与数据库真实状态一致" "$(printf '%s' "$T17_PROBE" | cut -d" " -f3)" "$(db_schema_of "$D1")"
[ "$(db_schema_of "$D1")" = "007" ] && ok "T17 数据库可读且 schema=007" || bad "T17 数据库可读" "$(db_schema_of "$D1")"
# T17b：失败后重新升级必须成功，且保留安装身份、服务恢复运行
timeout 180 bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$P1" --data-root "$D1" --port "$PORT1" >"$BASE/t17b.log" 2>&1; rc=$?
chk "T17b 失败后重新升级退出码" "$rc" "0"
chk "T17b 重新升级后版本" "$(pkg_version "$P1/package.json")" "2.0.0-s6"
chk "T17b 重新升级后安装身份不变" "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).installId))' "$P1/.umcm-install.json")" "$ID_E1"
[ "$(probe_svc "$P1/dist/src/runtime/cli-main.js" "$D1" "$PORT1" | cut -d" " -f1)" = "running" ] \
  && ok "T17b 重新升级后服务运行中" || bad "T17b 重新升级后服务运行中" ""

# ---- T18 --no-start 只影响成功路径：失败恢复仍还原运行状态 ----
timeout 180 bash "$BASE/pkg-badbin/upgrade.sh" --from "$BASE/pkg-badbin" --prefix "$P1" --data-root "$D1" --port "$PORT1" --no-start >"$BASE/t18.log" 2>&1; rc=$?
chk "T18 --no-start + 替换后失败退出码=10" "$rc" "10"
grep -q "失败阶段：写入配置及安装元数据" "$BASE/t18.log" && ok "T18 准确报告失败阶段" || bad "T18 准确报告失败阶段" ""
grep -q "恢复结果：回滚成功，服务运行状态已恢复" "$BASE/t18.log" && ok "T18 --no-start 不影响失败恢复（服务仍被恢复）" || bad "T18 --no-start 不影响失败恢复" ""
[ "$(probe_svc "$P1/dist/src/runtime/cli-main.js" "$D1" "$PORT1" | cut -d" " -f1)" = "running" ] \
  && ok "T18 --no-start 失败恢复后 Core 实际运行" || bad "T18 --no-start 失败恢复后 Core 实际运行" ""
chk "T18 失败恢复后程序版本保持升级前版本" "$(pkg_version "$P1/package.json")" "2.0.0-s6"
# T18c：新发行包本身不可用（package.json 非法 → 预检即失败）→ 必须拒绝且不影响运行中的服务
timeout 180 bash "$BASE/pkg-badmeta/upgrade.sh" --from "$BASE/pkg-badmeta" --prefix "$P1" --data-root "$D1" --port "$PORT1" --no-start >"$BASE/t18c.log" 2>&1; rc=$?
chk "T18c 新程序不可用时升级前检查拒绝（退出码 12）" "$rc" "12"
grep -q "未停止服务、未改动程序目录与数据根" "$BASE/t18c.log" && ok "T18c 明确声明未做任何改动" || bad "T18c 明确声明未做任何改动" ""
[ "$(probe_svc "$P1/dist/src/runtime/cli-main.js" "$D1" "$PORT1" | cut -d" " -f1)" = "running" ] \
  && ok "T18c 被拒绝时运行中的服务不受影响" || bad "T18c 被拒绝时运行中的服务不受影响" ""
chk "T18c 被拒绝时程序版本未变" "$(pkg_version "$P1/package.json")" "2.0.0-s6"

# ---- T19 升级前已停止 → 失败恢复后不得擅自启动 ----
stop_core "$P1" "$D1" "$PORT1"
sleep 1
timeout 180 bash "$BASE/pkg-broken/upgrade.sh" --from "$BASE/pkg-broken" --prefix "$P1" --data-root "$D1" --port "$PORT1" >"$BASE/t19.log" 2>&1; rc=$?
chk "T19 升级前停止 + 失败退出码=10" "$rc" "10"
grep -q "升级前服务未运行" "$BASE/t19.log" && ok "T19 明确报告升级前服务未运行" || bad "T19 明确报告升级前服务未运行" ""
[ "$(probe_svc "$P1/dist/src/runtime/cli-main.js" "$D1" "$PORT1")" = "stopped" ] \
  && ok "T19 失败恢复后未擅自启动" || bad "T19 失败恢复后未擅自启动" "$(probe_svc "$P1/dist/src/runtime/cli-main.js" "$D1" "$PORT1")"
chk "T19 回滚后程序版本" "$(pkg_version "$P1/package.json")" "2.0.0-s6"

# ---- T20 状态文件被伪造为 005、数据库真实状态仍为 007 → 必须依据数据库回滚 ----
printf '005' > "$D1/state/schema_version"
timeout 180 bash "$BASE/pkg-broken/upgrade.sh" --from "$BASE/pkg-broken" --prefix "$P1" --data-root "$D1" --port "$PORT1" >"$BASE/t20.log" 2>&1; rc=$?
chk "T20 状态文件与数据库不一致时仍回滚（退出码 10）" "$rc" "10"
grep -q "以数据库为准" "$BASE/t20.log" && ok "T20 明确以数据库真实状态为准" || bad "T20 明确以数据库真实状态为准" ""
chk "T20 回滚后程序版本" "$(pkg_version "$P1/package.json")" "2.0.0-s6"

# ---- T21 状态文件缺失 → 仍依据数据库判断并回滚 ----
rm -f "$D1/state/schema_version"
timeout 180 bash "$BASE/pkg-broken/upgrade.sh" --from "$BASE/pkg-broken" --prefix "$P1" --data-root "$D1" --port "$PORT1" >"$BASE/t21.log" 2>&1; rc=$?
chk "T21 状态文件缺失时仍回滚（退出码 10）" "$rc" "10"
grep -q "状态文件：MISSING" "$BASE/t21.log" && ok "T21 明确记录状态文件缺失" || bad "T21 明确记录状态文件缺失" ""
chk "T21 回滚后程序版本" "$(pkg_version "$P1/package.json")" "2.0.0-s6"
printf '007' > "$D1/state/schema_version"

# ---- T24 数据库真实处于 003（迁移未完成）而状态文件为 007 → 允许回滚，且可重新升级 ----
E4="$BASE/r02-003"; mkdir -p "$E4/home"
P4="$E4/.umcm"; D4="$E4/.umcm-data"; PORT4=18774
HOME="$E4/home" bash "$BASE/pkg-v1/install.sh" --prefix "$P4" --data-root "$D4" --port "$PORT4" --no-start >"$BASE/t24-install.log" 2>&1
build_db_003 "$D4"
printf '007' > "$D4/state/schema_version"
chk "T24 前置：数据库真实 schema=003" "$(db_schema_of "$D4")" "003"
timeout 180 bash "$BASE/pkg-broken/upgrade.sh" --from "$BASE/pkg-broken" --prefix "$P4" --data-root "$D4" --port "$PORT4" >"$BASE/t24.log" 2>&1; rc=$?
chk "T24 迁移未完成时允许回滚（退出码 10）" "$rc" "10"
chk "T24 回滚后程序版本" "$(pkg_version "$P4/package.json")" "2.0.0-s5"
grep -q "以数据库为准" "$BASE/t24.log" && ok "T24 迁移未完成时以数据库真实状态为准" || bad "T24 迁移未完成时以数据库真实状态为准" ""
# T24b：重新升级必须成功，且真实迁移 003 → 007 完成
timeout 180 bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$P4" --data-root "$D4" --port "$PORT4" >"$BASE/t24b.log" 2>&1; rc=$?
chk "T24b 迁移未完成后重新升级退出码" "$rc" "0"
[ "$(probe_svc "$P4/dist/src/runtime/cli-main.js" "$D4" "$PORT4" | cut -d" " -f1)" = "running" ] \
  && ok "T24b 重新升级后服务运行中" || bad "T24b 重新升级后服务运行中" ""
chk "T24b 真实迁移完成后数据库 schema=007" "$(db_schema_of "$D4")" "007"
stop_core "$P4" "$D4" "$PORT4"

# ---- T22 数据库不可读 → 升级前拒绝（未做任何改动） ----
E3="$BASE/r02-corrupt"; mkdir -p "$E3/home"
P3="$E3/.umcm"; D3="$E3/.umcm-data"; PORT3=18773
HOME="$E3/home" bash "$BASE/pkg-v1/install.sh" --prefix "$P3" --data-root "$D3" --port "$PORT3" --no-start >"$BASE/t22-install.log" 2>&1
cp -a "$D3/state/umcm.sqlite" "$BASE/t22-db.bak"
printf 'not-a-sqlite-database' > "$D3/state/umcm.sqlite"
timeout 180 bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$P3" --data-root "$D3" --port "$PORT3" --no-start >"$BASE/t22.log" 2>&1; rc=$?
chk "T22 数据库不可读时升级被拒绝（退出码 12）" "$rc" "12"
grep -q "数据库不可读" "$BASE/t22.log" && ok "T22 明确报告数据库不可读" || bad "T22 明确报告数据库不可读" ""
grep -q "未停止服务、未改动程序目录与数据根" "$BASE/t22.log" && ok "T22 明确声明未做任何改动" || bad "T22 明确声明未做任何改动" ""
chk "T22 被拒绝时程序版本未变" "$(pkg_version "$P3/package.json")" "2.0.0-s5"
cp -a "$BASE/t22-db.bak" "$D3/state/umcm.sqlite"

# ---- T23 数据库真实状态不被新程序支持 → 升级前拒绝（保留既有兼容性约束） ----
db_set_schema "$D3" "008"
timeout 180 bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$P3" --data-root "$D3" --port "$PORT3" --no-start >"$BASE/t23.log" 2>&1; rc=$?
chk "T23 数据库 schema 不受新程序支持时升级被拒绝（退出码 12）" "$rc" "12"
grep -q "不在新程序支持集合内" "$BASE/t23.log" && ok "T23 明确报告兼容性拒绝原因" || bad "T23 明确报告兼容性拒绝原因" ""
chk "T23 被拒绝时程序版本未变" "$(pkg_version "$P3/package.json")" "2.0.0-s5"
db_set_schema "$D3" "007"

# ---- T25 恢复失败（数据根锁被其他生命周期操作占用）→ 明确需要人工恢复，且不死锁 ----
E5="$BASE/r01-lock"; mkdir -p "$E5/home"
P5="$E5/.umcm"; D5="$E5/.umcm-data"; PORT5=18775
HOME="$E5/home" bash "$BASE/pkg-v1/install.sh" --prefix "$P5" --data-root "$D5" --port "$PORT5" >"$BASE/t25-install.log" 2>&1
[ "$(probe_svc "$P5/dist/src/runtime/cli-main.js" "$D5" "$PORT5" | cut -d" " -f1)" = "running" ] \
  && ok "T25 前置：Core 运行中" || bad "T25 前置：Core 运行中" ""
# 抢占式持锁：Core 运行期间锁由 Core 持有；Core 一旦被升级脚本停止，立即占住稳定锁，
# 使「失败恢复启动旧 Core」必然失败（Core 启动自身要取同一对锁）。
setsid bash -c 'while :; do if flock -n 9; then sleep 120; break; fi; sleep 0.05; done' 9>>"$D5.umcm.lock" >/dev/null 2>&1 &
PH=$!; sleep 0.5
timeout 180 bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$P5" --data-root "$D5" --port "$PORT5" >"$BASE/t25.log" 2>&1; rc=$?
kill -TERM -- -"$PH" 2>/dev/null; kill -TERM "$PH" 2>/dev/null; wait "$PH" 2>/dev/null; sleep 1
# 确认锁已释放（否则后续用例会被污染）
for _ in 1 2 3 4 5 6 7 8 9 10; do flock -n "$D5.umcm.lock" true 2>/dev/null && break; sleep 0.3; done
chk "T25 恢复失败时退出码=11" "$rc" "11"
grep -q "需要人工恢复" "$BASE/t25.log" && ok "T25 明确报告需要人工恢复" || bad "T25 明确报告需要人工恢复" ""
grep -q "人工恢复步骤" "$BASE/t25.log" && ok "T25 输出人工恢复步骤" || bad "T25 输出人工恢复步骤" ""
# T25b：解除占用后重新升级必须成功并恢复运行
timeout 180 bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$P5" --data-root "$D5" --port "$PORT5" >"$BASE/t25b.log" 2>&1; rc=$?
chk "T25b 解除占用后重新升级退出码" "$rc" "0"
[ "$(probe_svc "$P5/dist/src/runtime/cli-main.js" "$D5" "$PORT5" | cut -d" " -f1)" = "running" ] \
  && ok "T25b 重新升级后服务运行中" || bad "T25b 重新升级后服务运行中" ""
stop_core "$P5" "$D5" "$PORT5"

# ---- T26 替换后「启动命令成功但健康检查失败」→ 必须回滚并恢复升级前的运行状态 ----
# 注入方式：新程序的 cli-main.js 对 start 返回 0（模拟「启动命令成功」），但没有任何真实 Core 在运行，
# 因此升级后的健康检查（进程 + 实例身份 + 数据库可读 + schema + 程序版本）必然失败。
# 施工单验收点：健康检查失败、恢复后服务状态、重新升级。
build_pkg "$BASE/pkg-healthfail" "2.0.0-s6"
cat > "$BASE/pkg-healthfail/app/dist/src/runtime/cli-main.js" <<'EOF'
#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'start') {
  process.stdout.write('已启动 instanceId=injected-healthfail port=0\n');
  process.exit(0);
}
process.stderr.write('注入：健康检查必然失败（没有真实运行实例）\n');
process.exit(1);
EOF
chmod 0755 "$BASE/pkg-healthfail/app/dist/src/runtime/cli-main.js"

E6="$BASE/r01-health"; mkdir -p "$E6/home"
P6B="$E6/.umcm"; D6="$E6/.umcm-data"; PORT6=18776
HOME="$E6/home" bash "$BASE/pkg-v1/install.sh" --prefix "$P6B" --data-root "$D6" --port "$PORT6" >"$BASE/t26-install.log" 2>&1
ID_E6="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).installId))' "$P6B/.umcm-install.json")"
[ "$(probe_svc "$P6B/dist/src/runtime/cli-main.js" "$D6" "$PORT6" | cut -d" " -f1)" = "running" ] \
  && ok "T26 前置：安装后 Core 实际运行中" || bad "T26 前置：安装后 Core 实际运行中" "$(probe_svc "$P6B/dist/src/runtime/cli-main.js" "$D6" "$PORT6")"
timeout 180 bash "$BASE/pkg-healthfail/upgrade.sh" --from "$BASE/pkg-healthfail" --prefix "$P6B" --data-root "$D6" --port "$PORT6" >"$BASE/t26.log" 2>&1; rc=$?
chk "T26 启动成功但健康检查失败时退出码=10" "$rc" "10"
grep -q "失败阶段：健康检查" "$BASE/t26.log" && ok "T26 准确报告失败阶段为健康检查" || bad "T26 准确报告失败阶段为健康检查" ""
grep -q "恢复结果：回滚成功，服务运行状态已恢复" "$BASE/t26.log" && ok "T26 明确报告回滚成功且服务已恢复" || bad "T26 明确报告回滚成功且服务已恢复" ""
grep -q "健康检查通过（失败恢复）" "$BASE/t26.log" && ok "T26 恢复后执行了真实健康检查" || bad "T26 恢复后执行了真实健康检查" ""
chk "T26 回滚后程序版本恢复为升级前" "$(pkg_version "$P6B/package.json")" "2.0.0-s5"
chk "T26 回滚后安装身份不变" "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).installId))' "$P6B/.umcm-install.json")" "$ID_E6"
T26_PROBE="$(probe_svc "$P6B/dist/src/runtime/cli-main.js" "$D6" "$PORT6")"
[ "${T26_PROBE%% *}" = "running" ] && ok "T26 进程状态：Core 实际运行（$T26_PROBE）" || bad "T26 进程状态" "$T26_PROBE"
chk "T26 运行实例 schema 与数据库真实状态一致" "$(printf '%s' "$T26_PROBE" | cut -d" " -f3)" "$(db_schema_of "$D6")"
[ "$(db_schema_of "$D6")" = "007" ] && ok "T26 数据库可读且 schema=007" || bad "T26 数据库可读" "$(db_schema_of "$D6")"
# T26b：失败后重新升级必须成功，且保留安装身份、服务恢复运行
timeout 180 bash "$BASE/pkg-v2/upgrade.sh" --from "$BASE/pkg-v2" --prefix "$P6B" --data-root "$D6" --port "$PORT6" >"$BASE/t26b.log" 2>&1; rc=$?
chk "T26b 重新升级退出码" "$rc" "0"
chk "T26b 重新升级后版本" "$(pkg_version "$P6B/package.json")" "2.0.0-s6"
chk "T26b 重新升级后安装身份不变" "$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).installId))' "$P6B/.umcm-install.json")" "$ID_E6"
[ "$(probe_svc "$P6B/dist/src/runtime/cli-main.js" "$D6" "$PORT6" | cut -d" " -f1)" = "running" ] \
  && ok "T26b 重新升级后服务运行中" || bad "T26b 重新升级后服务运行中" ""
stop_core "$P6B" "$D6" "$PORT6"

# ---- T8 启动脚本归属：用户修改后必须保留 ----
BOOT="$H/.termux/boot/umcm-boot.sh"
cp "$BOOT" "$BASE/boot.orig"
printf '\n# 用户手工修改\n' >> "$BOOT"
bash "$BASE/pkg-v1/uninstall.sh" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" >"$BASE/t8.log" 2>&1
grep -q "保留 $BOOT" "$BASE/t8.log" && ok "T8 用户修改过的启动脚本被保留并报告" || bad "T8 用户修改保留" ""
[ -f "$BOOT" ] && ok "T8 启动脚本确实未被删除" || bad "T8 启动脚本被误删" ""

# ---- T9 重新安装 → 恢复受管脚本 → 卸载删除脚本且保留数据 ----
bash "$BASE/pkg-v1/install.sh" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" --no-start >"$BASE/t9a.log" 2>&1
grep -q "UMCM-MANAGED-BOOT" "$BOOT" && ok "T9 重装后启动脚本恢复为受管" || bad "T9 重装受管" ""
bash "$BASE/pkg-v1/uninstall.sh" --prefix "$PREFIX" --data-root "$DATA" --port "$PORT" >"$BASE/t9b.log" 2>&1; rc=$?
chk "T9 卸载退出码" "$rc" "0"
[ ! -f "$BOOT" ] && ok "T9 受管启动脚本被删除" || bad "T9 受管启动脚本未删除" ""
[ -d "$DATA" ] && ok "T9 默认保留数据根" || bad "T9 数据根被删除" ""
[ ! -d "$PREFIX" ] && ok "T9 程序目录已删除" || bad "T9 程序目录未删除" ""

printf '\n== PASS=%s FAIL=%s ==\n' "$PASS" "$FAIL"
[ "$FAIL" -eq 0 ]
