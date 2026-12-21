#!/usr/bin/env bash
# UMCM 首版 RC 打包流程（HF30 包装收口，与公开树布局统一）。
#
# 产物（ZIP 根即包根，无外层目录；每包根含全覆盖 SHA256SUMS.txt，不自引用）：
#   UMCM-rc-delivery.zip  app/（完整公开树 + dist）+ SHA256SUMS.txt
#   UMCM-rc-termux.zip    install.sh/upgrade.sh/uninstall.sh + lib/umcm-common.sh
#                         + app/（同 delivery）+ SHA256SUMS.txt
#   UMCM-rc-plugin.zip    adapter/dsh-go 内容 + LICENSE/NOTICE + SHA256SUMS.txt
#   UMCM-rc-skill.zip     umcm-memory-management/ + LICENSE + SHA256SUMS.txt
# 输出目录另含外部清单 SHA256SUMS.txt（四个 ZIP 的 SHA-256）。
#
# 打包即校验：必需文件、文档引用、版本标识、可执行位、内部 SHA-256 清单，
# 任何一项不满足即失败退出；不允许先打包再手工修补 ZIP。
#
# 用法：bash scripts/package.sh [--out <输出目录>] [--skip-build] [--no-zip]
#   --skip-build 仅在 dist/ 已由当前源码构建时使用；无 dist 时必需文件检查会失败。
set -euo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_ROOT="$(cd "$SELF_DIR/.." && pwd)"
OUT="$PROJECT_ROOT/dist-packages"
SKIP_BUILD=0
NO_ZIP=0

while [ $# -gt 0 ]; do
  case "$1" in
    --out) OUT="$2"; shift 2 ;;
    --skip-build) SKIP_BUILD=1; shift ;;
    --no-zip) NO_ZIP=1; shift ;;
    -h|--help) sed -n '2,10p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) echo "未知参数：$1" >&2; exit 2 ;;
  esac
done

FAILURES=0
say() { printf '%s\n' "$*"; }
fail() { printf 'FAIL %s\n' "$*" >&2; FAILURES=$((FAILURES + 1)); }
pass() { printf 'PASS %s\n' "$*"; }

# ---- 1) 构建 ----
if [ "$SKIP_BUILD" -eq 0 ]; then
  say "-- 构建（tsc）"
  (cd "$PROJECT_ROOT" && npx tsc -p tsconfig.json)
fi

# ---- 2) 版本标识一致性（产品版本 / 数据库 schema / 宿主协议版本必须可区分） ----
say "-- 版本标识"
mkdir -p "$OUT" && OUT="$(cd "$OUT" && pwd)"
APP_VERSION="$(node -e 'process.stdout.write(String(require(process.argv[1]).version))' "$PROJECT_ROOT/package.json")"
ADAPTER_VERSION="$(node -e 'process.stdout.write(String(require(process.argv[1]).version))' "$PROJECT_ROOT/adapter/dsh-go/package.json")"
SCHEMA_VERSION="$(node -e 'process.stdout.write(String(require(process.argv[1]).SCHEMA_VERSION))' "$PROJECT_ROOT/dist/src/core/migrate.js" 2>/dev/null || echo "unknown")"
say "   产品版本=$APP_VERSION 适配器版本=$ADAPTER_VERSION 数据库 schema=$SCHEMA_VERSION"
[ "$APP_VERSION" = "$ADAPTER_VERSION" ] || fail "适配器版本 $ADAPTER_VERSION 与产品版本 $APP_VERSION 不一致"
[ "$SCHEMA_VERSION" = "008" ] || fail "dist 内 SCHEMA_VERSION 应为 008（实际 $SCHEMA_VERSION；无 dist 时先构建，不得 --skip-build）"
# 公开 README 的真实标识：标题为 UMCM、正文标明内部版本与 schema008（不查旧 S5 标题）。
head -n 1 "$PROJECT_ROOT/README.md" | grep -q '^# UMCM' || fail "README 标题未标明 UMCM"
grep -qF "$APP_VERSION" "$PROJECT_ROOT/README.md" || fail "README 未标明产品版本 $APP_VERSION"
grep -q "schema008" "$PROJECT_ROOT/README.md" || fail "README 未标明 schema008"
grep -q "$APP_VERSION" "$PROJECT_ROOT/adapter/dsh-go/package.json" || fail "适配器 package.json 未包含统一版本号"

# ---- 3) 必需文件 ----
say "-- 必需文件"
REQUIRED_APP=(
  package.json package-lock.json README.md tsconfig.json
  LICENSE NOTICE THIRD_PARTY_NOTICES.md CHANGELOG.md CONTRIBUTING.md
  docs/install.md docs/architecture.md docs/api.md docs/adapter-guide.md
  docs/embedding.md docs/source-bindings.md
  dist/src/runtime/cli-main.js dist/src/core/migrate.js
  migrations/001.sql migrations/002.sql migrations/003.sql migrations/004.sql migrations/005.sql migrations/006.sql migrations/007.sql migrations/008.sql
  adapter/dsh-go/package.json adapter/dsh-go/README.md adapter/dsh-go/cordis.plugin.example.yml
  skill/umcm-memory-management/SKILL.md skill/umcm-memory-management/manifest.json
  skill/umcm-memory-management/references/retrieval-policy.md skill/umcm-memory-management/references/write-policy.md
  skill/umcm-memory-management/references/correction-policy.md skill/umcm-memory-management/references/consolidation-policy.md
  skill/umcm-memory-management/references/evidence-policy.md skill/umcm-memory-management/references/examples.md
  skill/umcm-memory-management/references/maintenance-policy.md
  adapter/dsh-go/skill/umcm-memory-management/SKILL.md adapter/dsh-go/skill/umcm-memory-management/manifest.json
  scripts/install.sh scripts/upgrade.sh scripts/uninstall.sh
  scripts/lib/umcm-common.sh scripts/termux-boot/umcm-boot.sh
  scripts/field/p01-resource.sh scripts/field/p02-background.sh scripts/field/p03-lifecycle.sh scripts/field/p04-uninstall.sh
  fixtures/UMCM_V2_R2.1_schema_check.py fixtures/UMCM_V2_R2.1_001.sql fixtures/UMCM_M32_007_entity_check.py
  tests/lifecycle/h06-lifecycle.sh
)
for f in "${REQUIRED_APP[@]}"; do
  [ -e "$PROJECT_ROOT/$f" ] || fail "缺少必需文件 $f"
done

# ---- 3b) 迁移冻结（001–006 逐字节不变；007 仅实体身份增量） ----
say "-- 迁移冻结"
declare -A FROZEN_MIGRATIONS=(
  [migrations/001.sql]=5980e7ab41cef11517e361c578c9d28bb2d5d73878fc6858a2f8f8aafd195869
  [migrations/002.sql]=54350b6707b07e78d40a803ff11dd51aae4f1fc35a755e988ea29e772034644c
  [migrations/003.sql]=cd942dd5d067b9233ceda9d6deda9d4089e7cd242644ccdd20caa0b0d075611b
  [migrations/004.sql]=3149a743bea96de9e540f18afeb921c18c06d1b078db7e4b5b3bdc90ea067719
  [migrations/005.sql]=ac0989c9a47b0ebc694fdef2c317ddb5711e47ac222477f9336fa0e5d1bd9237
  [migrations/006.sql]=1e72cb9616e76ff82c0613fc0311bef4556d6681b8099f32ade53baba3d02437
)
for f in "${!FROZEN_MIGRATIONS[@]}"; do
  got="$(sha256sum "$PROJECT_ROOT/$f" | awk '{print $1}')"
  [ "$got" = "${FROZEN_MIGRATIONS[$f]}" ] || fail "$f 与冻结哈希不一致（$got）"
done
MIGRATION_COUNT="$(find "$PROJECT_ROOT/migrations" -maxdepth 1 -name '*.sql' | wc -l | tr -d ' ')"
[ "$MIGRATION_COUNT" = "8" ] || fail "migrations/ 必须恰好包含 001–008 八个 SQL（实际 $MIGRATION_COUNT）"
# 006 只允许两列 + 三个索引：不得新建表、不得删除对象、不得关闭外键或改写数据。
if grep -Eqi 'CREATE TABLE|DROP |PRAGMA +foreign_keys *= *OFF|DELETE FROM|UPDATE ' "$PROJECT_ROOT/migrations/006.sql"; then
  fail "migrations/006.sql 超出最小范围（只允许 ADD COLUMN 与 CREATE INDEX IF NOT EXISTS）"
fi
for col in returned_ms tool_call_ref; do
  grep -q "ADD COLUMN $col" "$PROJECT_ROOT/migrations/006.sql" || fail "migrations/006.sql 缺少 $col"
done
for idx in idx_mvs_memory_revision idx_memories_asof idx_recall_plans_tool_call; do
  grep -q "CREATE INDEX IF NOT EXISTS $idx" "$PROJECT_ROOT/migrations/006.sql" || fail "migrations/006.sql 缺少索引 $idx"
done
# 007 只允许实体身份增量：新建 IF NOT EXISTS 表/索引；不得改既有表、删对象或改写数据。
if grep -Eqi 'DROP |ALTER TABLE|PRAGMA +foreign_keys *= *OFF|DELETE FROM|UPDATE |INSERT INTO' "$PROJECT_ROOT/migrations/007.sql"; then
  fail "migrations/007.sql 超出实体身份范围（只允许 CREATE TABLE/INDEX IF NOT EXISTS）"
fi
for tbl in entities entity_aliases entity_conflicts entity_lifecycle_events entity_backfill_runs; do
  grep -q "CREATE TABLE IF NOT EXISTS $tbl" "$PROJECT_ROOT/migrations/007.sql" || fail "migrations/007.sql 缺少表 $tbl"
done

# ---- 4) 文档引用检查（脚本与插件文档里引用的文档必须真实存在） ----
say "-- 文档引用"
while IFS= read -r ref; do
  [ -n "$ref" ] || continue
  found=0
  for base in "$PROJECT_ROOT" "$PROJECT_ROOT/scripts" "$PROJECT_ROOT/adapter/dsh-go"; do
    [ -e "$base/$ref" ] && found=1 && break
  done
  [ "$found" -eq 1 ] || fail "引用的文档不存在：$ref"
done < <(grep -rhoE '《[^》]+\.md》' "$PROJECT_ROOT/scripts" "$PROJECT_ROOT/adapter/dsh-go" 2>/dev/null | sed 's/《//;s/》//' | sort -u)

# ---- 4b) SQL fixture 命令与文件必须一致（不得通过删除命令解决缺文件） ----
say "-- SQL fixture 一致性"
FIXTURE_CMD="$(node -e 'process.stdout.write(String(require(process.argv[1]).scripts["fixture:sql"]??""))' "$PROJECT_ROOT/package.json")"
[ -n "$FIXTURE_CMD" ] || fail "package.json 缺少 fixture:sql 命令"
FIXTURE_PATH="$(printf '%s' "$FIXTURE_CMD" | awk '{print $NF}')"
[ -f "$PROJECT_ROOT/$FIXTURE_PATH" ] || fail "fixture:sql 引用的文件不存在：$FIXTURE_PATH"
if command -v python3 >/dev/null 2>&1; then
  (cd "$PROJECT_ROOT" && python3 "$FIXTURE_PATH" >/tmp/umcm-fixture-check.txt 2>&1) \
    && pass "SQL fixture 可直接执行（$(tail -1 /tmp/umcm-fixture-check.txt)）" \
    || fail "SQL fixture 执行失败：$(tail -3 /tmp/umcm-fixture-check.txt | tr '\n' ' ')"
else
  say "   未安装 python3：跳过 fixture 执行（交付包内文件已核对存在）"
fi

# ---- 5) 可执行位 ----
say "-- 可执行位"
EXEC_FILES=(scripts/install.sh scripts/upgrade.sh scripts/uninstall.sh scripts/lib/umcm-common.sh scripts/termux-boot/umcm-boot.sh
  scripts/field/p01-resource.sh scripts/field/p02-background.sh scripts/field/p03-lifecycle.sh scripts/field/p04-uninstall.sh
  tests/lifecycle/h06-lifecycle.sh)
for f in "${EXEC_FILES[@]}"; do
  chmod 0755 "$PROJECT_ROOT/$f"
  [ -x "$PROJECT_ROOT/$f" ] || fail "$f 不可执行"
done

if [ "$FAILURES" -gt 0 ]; then
  echo "包一致性检查未通过（$FAILURES 项）：不生成任何 ZIP。" >&2
  exit 3
fi
pass "包一致性检查通过"

# ---- 6) 组装 RC 四包（ZIP 根即包根，无外层目录） ----
say "-- 组装"
# --out 清理防护：拒绝危险目标，避免误删 HOME/仓库/祖先/他人非空目录。
OUT_REAL="$(realpath -m "$OUT")"
HOME_REAL="$(realpath -m "${HOME:-/nonexistent-home}")"
case "$OUT_REAL" in
  /|"$HOME_REAL"|"$PROJECT_ROOT")
    echo "拒绝 --out $OUT_REAL：不得为根目录、HOME 或仓库根" >&2; exit 2 ;;
esac
case "$PROJECT_ROOT/" in
  "$OUT_REAL"/*) echo "拒绝 --out $OUT_REAL：仓库位于其内（祖先目录）" >&2; exit 2 ;;
esac
case "$HOME_REAL/" in
  "$OUT_REAL"/*) echo "拒绝 --out $OUT_REAL：HOME 位于其内（祖先目录）" >&2; exit 2 ;;
esac
if [ -e "$OUT" ] && [ ! -f "$OUT/.umcm-package-out" ] && [ -n "$(ls -A "$OUT" 2>/dev/null)" ]; then
  echo "拒绝 --out $OUT：非空且非本工具拥有的目录（无 .umcm-package-out 标记）" >&2; exit 2
fi
rm -rf "$OUT"
mkdir -p "$OUT"
: > "$OUT/.umcm-package-out"
STAGE="$OUT/stage"
mkdir -p "$STAGE"

copy_app() {
  local dst="$1"
  mkdir -p "$dst"
  for item in package.json package-lock.json README.md tsconfig.json \
      LICENSE NOTICE THIRD_PARTY_NOTICES.md CHANGELOG.md CONTRIBUTING.md \
      dist migrations adapter scripts src tests fixtures docs skill .github .gitignore; do
    [ -e "$PROJECT_ROOT/$item" ] || { fail "copy_app 缺少 $item"; continue; }
    cp -r --preserve=mode,timestamps "$PROJECT_ROOT/$item" "$dst/"
  done
  # 运行时零依赖：不得把 node_modules / .git 带进发行包（任意层级）
  find "$dst" -type d \( -name node_modules -o -name .git \) -prune -exec rm -rf {} +
  # 包内脚本可执行位统一 0755（不依赖源树 mode）
  for f in "${EXEC_FILES[@]}"; do
    [ -e "$dst/$f" ] && chmod 0755 "$dst/$f"
  done
}

# 6.1 交付包：app/ 为完整公开树（含 LICENSE/NOTICE/THIRD_PARTY_NOTICES/
#     CHANGELOG/CONTRIBUTING/README/docs 与 dist）
DELIVERY="$STAGE/UMCM-rc-delivery"
mkdir -p "$DELIVERY"
copy_app "$DELIVERY/app"

# 6.2 Termux 包：安装/升级/卸载脚本与 lib/umcm-common.sh 在包根（0755），
#     app/ 为兄弟目录——install.sh 按 $SELF_DIR/app/... 与 $SELF_DIR/lib/... 自检。
TERMUX="$STAGE/UMCM-rc-termux"
mkdir -p "$TERMUX/lib"
copy_app "$TERMUX/app"
cp --preserve=mode,timestamps "$PROJECT_ROOT/scripts/install.sh" "$PROJECT_ROOT/scripts/upgrade.sh" "$PROJECT_ROOT/scripts/uninstall.sh" "$TERMUX/"
cp --preserve=mode,timestamps "$PROJECT_ROOT/scripts/lib/umcm-common.sh" "$TERMUX/lib/"
chmod 0755 "$TERMUX/install.sh" "$TERMUX/upgrade.sh" "$TERMUX/uninstall.sh" "$TERMUX/lib/umcm-common.sh"
for f in install.sh upgrade.sh uninstall.sh lib/umcm-common.sh app/package.json app/dist/src/runtime/cli-main.js app/migrations/001.sql app/adapter/dsh-go/package.json; do
  [ -e "$TERMUX/$f" ] || fail "Termux 包缺少 $f"
done

# 6.3 Go 插件包：adapter/dsh-go 内容在包根，另附 LICENSE/NOTICE
PLUGIN="$STAGE/UMCM-rc-plugin"
mkdir -p "$PLUGIN"
cp -r --preserve=mode,timestamps "$PROJECT_ROOT/adapter/dsh-go/." "$PLUGIN/"
cp --preserve=mode,timestamps "$PROJECT_ROOT/LICENSE" "$PROJECT_ROOT/NOTICE" "$PLUGIN/"
find "$PLUGIN" -type d \( -name node_modules -o -name .git \) -prune -exec rm -rf {} +

# 6.4 Skill 包：umcm-memory-management/ + LICENSE
SKILLPKG="$STAGE/UMCM-rc-skill"
mkdir -p "$SKILLPKG"
cp -r --preserve=mode,timestamps "$PROJECT_ROOT/skill/umcm-memory-management" "$SKILLPKG/"
cp --preserve=mode,timestamps "$PROJECT_ROOT/LICENSE" "$SKILLPKG/"

# ---- 7) 内部 SHA-256 清单（每包根 SHA256SUMS.txt 全覆盖，不自引用） ----
say "-- 内部 SHA-256 清单"
: > "$OUT/internal-manifest-counts.txt"
for pkg in "$DELIVERY" "$TERMUX" "$PLUGIN" "$SKILLPKG"; do
  name="$(basename "$pkg")"
  (cd "$pkg" && find . -type f ! -path './SHA256SUMS.txt' -print0 | LC_ALL=C sort -z | xargs -0 sha256sum > SHA256SUMS.txt)
  n=$(wc -l < "$pkg/SHA256SUMS.txt" | tr -d ' ')
  total=$(cd "$pkg" && find . -type f ! -path './SHA256SUMS.txt' | wc -l | tr -d ' ')
  say "   $name: 清单 $n 条 / 文件 $total 个"
  printf '%s %s %s\n' "$name" "$n" "$total" >> "$OUT/internal-manifest-counts.txt"
  [ "$n" = "$total" ] || fail "$name 内部清单未全覆盖（清单 $n / 文件 $total）"
  grep -q 'SHA256SUMS\.txt$' "$pkg/SHA256SUMS.txt" && fail "$name 内部清单自引用"
  (cd "$pkg" && sha256sum -c SHA256SUMS.txt >/dev/null) || fail "$name 内部清单校验失败"
done

# ---- 8) 打包并核对 ZIP 内可执行位 ----
if [ "$NO_ZIP" -eq 0 ]; then
  say "-- 打包"
  : > "$OUT/SHA256SUMS.txt"
  for pkg in "$DELIVERY" "$TERMUX" "$PLUGIN" "$SKILLPKG"; do
    name="$(basename "$pkg")"
    (cd "$pkg" && zip -q -r -X "$OUT/$name.zip" .)
    # ZIP 内必须含根 SHA256SUMS.txt，且脚本权限位为 0755
    unzip -Z1 "$OUT/$name.zip" | grep -qx 'SHA256SUMS.txt' || fail "$name.zip 缺少根 SHA256SUMS.txt"
    case "$name" in
      UMCM-rc-termux) zip_exec=(install.sh upgrade.sh uninstall.sh lib/umcm-common.sh app/scripts/install.sh app/scripts/upgrade.sh app/scripts/uninstall.sh app/scripts/lib/umcm-common.sh) ;;
      UMCM-rc-delivery) zip_exec=(app/scripts/install.sh app/scripts/upgrade.sh app/scripts/uninstall.sh app/scripts/lib/umcm-common.sh app/scripts/termux-boot/umcm-boot.sh) ;;
      *) zip_exec=() ;;
    esac
    for f in ${zip_exec[@]+"${zip_exec[@]}"}; do
      mode="$(unzip -Z "$OUT/$name.zip" "$f" 2>/dev/null | awk '{print $1}' | head -1)"
      case "$mode" in
        -rwxr-xr-x*) : ;;
        *) fail "$name.zip 内 $f 权限位为 ${mode:-缺失}（应为 0755）" ;;
      esac
    done
    (cd "$OUT" && sha256sum "$name.zip" >> SHA256SUMS.txt)
  done
  cat "$OUT/SHA256SUMS.txt"
fi

if [ "$FAILURES" -gt 0 ]; then
  echo "打包后校验未通过（$FAILURES 项）。" >&2
  exit 4
fi
say "== 打包完成：$OUT =="
