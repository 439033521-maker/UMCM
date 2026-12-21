# 安装与运维指南

> 状态：首版 RC `v0.1.0-rc.1`（Pre-release）。所有命令对照 HF29 基线源码核实
> （`package.json` scripts、`src/transport/cli.ts` USAGE 与参数解析、`scripts/*.sh` 头部用法）。
> 公开树为源码根布局（`package.json` 在根）；Termux 发行包为打包产物，
> 包根含 `install.sh`/`upgrade.sh`/`uninstall.sh` 与 `lib/`，与 `app/` 为兄弟目录。

## 前置条件

| 项 | 要求 | 来源 |
|---|---|---|
| Node.js | Core ≥ 24.0.0；Adapter 包 engines ≥ 22.0.0（实际随宿主运行） | `package.json` / `adapter/dsh-go/package.json` |
| SQLite | Node 内置 `node:sqlite`，无需单独安装 | 源码依赖 |
| 系统工具 | `flock`（Core 持锁）；`curl` 仅用于手工检查 | `preflight` 自检项 |
| 运行时 npm 依赖 | 零（Core `dependencies: {}`；构建期 typescript/@types/node 由 lockfile 锁定） | `package.json` |
| 网络 | 只监听 `127.0.0.1`，默认端口 8766；不需要公网、内网穿透或关闭宿主安全设置 | `src/runtime/config.ts` |

先跑自检（Node / node:sqlite / FTS5 / flock / 权限 / 空间 / 端口）：

```bash
node dist/src/runtime/cli-main.js preflight
```

## 数据目录布局

数据根由 `--data-root <dir>` 或环境变量 `UMCM_DATA_ROOT` 指定，
缺省为当前目录下 `./.umcm-data`；端口由 `--port <n>` 或 `UMCM_PORT` 指定，缺省 8766。
**始终显式指定隔离数据目录**，且程序目录与数据目录不得相同或互相包含
（安装脚本会在任何副作用前拒绝危险重叠）。

```text
<dataRoot>/config.json          # 运行配置（0600；embedding/collaborative/observation 默认关）
<dataRoot>/secrets.json         # adapterToken / ownerToken 分离（0600）；可选 hostToken
<dataRoot>/state/umcm.sqlite    # SQLite 数据库（schema008）
<dataRoot>/state/run.json       # 运行状态
<dataRoot>/archive/blobs/       # 附件 CAS
<dataRoot>/logs/                # 运行日志（不含正文与凭据；默认 7 天或 20 MiB 轮转）
<dataRoot>/exports/  backups/   # 导出 / 备份默认位置
<dataRoot>.umcm.lock            # 数据根外的稳定锁文件（兄弟路径）
```

`config.json` 首次 `init` 生成且不覆盖已有文件；其中
`embedding: {enabled:false}`、`collaborative: {enabled:false}`、
`observation: {enabled:false, recallEnabled:false}` 为默认关闭，
`sourceBindings: {}` 为可选部署绑定（见 adapter-guide）。

## 普通计算机（源码构建运行）

在源码根目录（含 `package.json`）：

```bash
npm ci
npm run build
export UMCM_DATA_ROOT="$HOME/.umcm-data"
export UMCM_PORT=8766
node dist/src/runtime/cli-main.js init
node dist/src/runtime/cli-main.js start
curl -s http://127.0.0.1:8766/health
node dist/src/runtime/cli-main.js status
node dist/src/runtime/cli-main.js doctor
node dist/src/runtime/cli-main.js logs --lines 200
node dist/src/runtime/cli-main.js stop
```

- `start` 以 flock 持锁、幂等；`stop` 只停止已核实的本实例，不杀陌生进程。
- `status` / `ops` 给运行与运维摘要；`doctor` 在线走所有者接口、离线走独占锁自检。
- 通用选项：`--data-root <dir>`、`--port <n>`、`--json`（原始 JSON 输出）。
- `mode` 查看/设置 `resident|manual` 运行模式与唤醒锁选项：
  `node dist/src/runtime/cli-main.js mode --set manual`
  （`--set resident|manual`、`--wake-lock on|off`、`--release-wake-lock-on-stop on|off`；
  无参查看当前设置）。
- 包内 `bin.umcm` 指向 `dist/src/runtime/cli-main.js`；是否全局安装由部署方式决定，
  文档命令统一用 `node dist/src/runtime/cli-main.js …` 以免假设 PATH。

## Android Termux / proot Ubuntu（手机优先，已实测路径）

已实测组合为 Android 手机上 Termux/proot Ubuntu 环境运行 Core + DSH Go 宿主 Adapter。
发行包形态的安装脚本（基线 `scripts/install.sh`，Termux 包中位于包根、与 `app/` 为兄弟目录）：

```bash
bash install.sh --help
bash install.sh [--prefix <程序目录>] [--data-root <数据根>] [--port <n>] \
                [--mode resident|manual] [--wake-lock on|off] \
                [--release-wake-lock-on-stop on|off] [--no-start] [--dry-run]
```

- 默认程序目录 `$HOME/.umcm`（`UMCM_PREFIX` 可改）、数据根 `$HOME/.umcm-data`、端口 8766。
- 幂等：重复安装不重新生成身份、不覆盖 `config.json`、不清空数据库。
- 不需要 Root、Shizuku、PRoot（脚本本身）或公网服务；只监听 127.0.0.1。
- Termux 发行包（由 `scripts/package.sh` 生成）包根布局：`install.sh`、
  `upgrade.sh`、`uninstall.sh`、`lib/`，与 `app/` 兄弟；源码树中脚本源位于
  `scripts/`，直接在源码根运行 `scripts/install.sh` 不适用（其包布局自检要求
  `app/package.json`），源码形态请用上节构建运行方式。

### 自启（实际实现与限制）

- `scripts/termux-boot/umcm-boot.sh` 是 Termux:Boot 可选启动脚本：仅当用户自行安装
  Termux:Boot 并按其要求首次打开、启用系统自启动后才会被调用；它调用同一个幂等的
  `umcm start`，不新增守护进程、不做保活循环。
- 未安装 Termux:Boot 时，手机重启后需打开 Termux 手动执行一次 start；
  **不能宣称已实现系统开机自动运行**，也不承诺对抗系统杀进程的保活。

## Adapter / Skill 安装（A-full）

Adapter 参考实现为 `adapter/dsh-go/`（DSH Go Cordis 插件），Skill 为
`skill/umcm-memory-management/`（SKILL.md + manifest.json + 7 份 references）。
配置键与 A-full 要求见 [adapter-guide.md](adapter-guide.md)；要点：

- 显式 `exposureStrategy: full`（唯一正式模式）；不要启用实验 `lazy`。
- 凭据用 `tokenFile` 或环境变量，不要把 token 写进受版本管理的 profile；
  适配器 token 可用 `adapter-token --out <file>` 单独导出（0600，绝不导出所有者 token）。
- 改配置后须卸载/重载插件或正常重启宿主才生效。

## 备份 / 还原

离线完整备份（需 Core 已停止；`--stop` 由命令停止已核实实例）：

```bash
node dist/src/runtime/cli-main.js backup --out <backup-dir> --stop
node dist/src/runtime/cli-main.js verify-backup --from <backup-dir>
```

- `--include-secrets` 才把凭据纳入备份（默认不含）；`--force` 覆盖已有目标。
  含凭据的备份按密钥文件同等保护。
- 还原先校验、写到独立新目录，显式确认后才执行；`--switch` 才切换数据根
  （原数据根保留）：

```bash
node dist/src/runtime/cli-main.js stop
node dist/src/runtime/cli-main.js restore --from <backup-dir> --into <new-dir> --confirm
# 确认无误后再切换（或上一步直接加 --switch）：
node dist/src/runtime/cli-main.js restore --from <backup-dir> --into <new-dir-2> --confirm --switch
node dist/src/runtime/cli-main.js start
curl -s http://127.0.0.1:8766/health
```

- 还原会改变数据库代次（restoreEpoch/dbId 语义见 api.md）；Adapter 须重新登记并对账，
  不得沿用旧 eventKey→eventId 映射。
- 另有事件级导出/导入：`export --out <file.jsonl>`（所有者，流式校验完成 trailer）、
  `import --file <jsonl>`。这不是完整备份的替代品。

## 升级 / 回滚

发行包形态升级脚本（基线 `scripts/upgrade.sh`）：

```bash
bash upgrade.sh --from <新发行包目录> [--prefix <程序目录>] [--data-root <数据根>] [--port <n>] [--no-start]
```

- 升级前提供本地备份；schema migration 由 Core 启动时按 `migrations/` 顺序应用（001–008）。
- 新版本数据库拒绝旧程序写入；失败保留当前数据与错误报告，并按数据库真实状态决定
  是否回滚及恢复升级前运行状态（升级前已停止的绝不擅自启动）。
- Go 插件独立于 Core 更新，该脚本不动插件；Core 与 Adapter 应同版升级，
  只更新一端不宣称完全兼容。
- **无逆向迁移保证**：跨 schema 回滚 = 升级前备份 + 旧程序的时间点回滚，
  不保留升级后新增写入。升级前必须备份并 `verify-backup`。
- 旧版升级须先退出旧引擎；两端均旧版时不宣称已修复。
- 升级脚本同为 Termux 发行包包根 `upgrade.sh`（见上节布局）。

源码形态升级等价步骤：停 Core → 备份并校验 → 换新源码 `npm ci && npm run build`
→ 同一数据根 `start` → health/status/doctor 核对 → 异常则停 Core、用备份
`restore --confirm --switch` 回到升级前状态并换回旧程序。

## 卸载

发行包形态（Termux 包根 `uninstall.sh`，源码源在 `scripts/uninstall.sh`）：

```bash
bash uninstall.sh [--prefix <程序目录>] [--data-root <数据根>] [--port <n>] [--dry-run]
# 删除数据是独立操作，必须显式确认 db_id：
bash uninstall.sh --purge-data --confirm <db_id>
```

- 默认保留数据库、附件与备份；只清理可确认属于本安装的程序目录、CLI 与启动入口。
- 不删除宿主会话、不删除其他插件、不触碰宿主引擎；停止失败或无法确认安全停止时
  不继续破坏性清理；`--dry-run` 不写盘、不删文件。
- 源码形态卸载：先 `stop`，再删除程序目录；数据根是否删除由用户显式决定，
  删除前建议先备份。Adapter 卸载走宿主插件生命周期；Skill 原生目录的移除须经
  宿主受支持方式，单改配置不保证正文消失（见 adapter-guide）。

## 故障排查入口

```bash
node dist/src/runtime/cli-main.js status --json
node dist/src/runtime/cli-main.js ops
node dist/src/runtime/cli-main.js doctor
node dist/src/runtime/cli-main.js logs --lines 200
curl -s http://127.0.0.1:8766/health
```

日志不含正文与凭据；报告问题时仍须按 CONTRIBUTING 的敏感日志规则脱敏。
