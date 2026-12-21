# UMCM — 跨 Agent 统一记忆基础设施

> **状态：首版 RC（Pre-release）`v0.1.0-rc.1`**
> 内部版本 `2.3.0-s5-m4.4-realbehavior-rework3-hotfix29`，数据库 schema008（migrations 001–008）。
> 公开版本 `v0.1.0-rc.1`（Pre-release，非正式稳定版）；仓库 https://github.com/439033521-maker/UMCM

UMCM 为多个 Agent / 宿主提供一份本地、可审计的统一记忆：原始对话事件被持久摄入，
前台 Agent（正在与用户交互的那个）在任务中自主判断什么值得长期保存、更正或归纳，
Core 负责确定性的证据核验、权限、作用域、时间边界与事务落盘。

核心价值不在"再存一份摘要"，而在两层数据共同成立：

- **原始对话层**：事件原文不可变保存，可按来源/会话精确检索与回读，记忆结论能追溯到原文证据；
- **记忆层**：事实、偏好、决定、约束、经验以带版本、作用域、有效区间和证据引用的形式维护，
  更正产生新版本而非静默覆盖，归纳（Observation）是受证据治理的派生认知，不是第二知识库。

## 架构概览

```text
宿主 Agent ──工具调用──▶ Adapter（宿主插件）──HTTP 127.0.0.1──▶ Core ──▶ SQLite (schema008)
宿主会话事件 ──摄入/ACK──▶ Adapter ──────────────────────────▶ Core ──▶ 原始事件 / 附件 CAS
官方 Skill（SKILL.md + references）指导前台 Agent 何时召回、记录、更正与归纳
```

- Core 是本地 HTTP 服务，只绑定 `127.0.0.1`（默认端口 8766），存储为 Node 内置 `node:sqlite`。
- **默认无后台模型**：不另起后台提取 Agent，不要求每轮调用工具；旧可选后台提取与可选
  Embedding 均默认关闭，未启用是纯前台运行的预期状态，不是故障。
- 详见 [docs/architecture.md](docs/architecture.md)。

## 支持 / 实验 / 未支持矩阵

| 范围 | 状态 | 说明 |
|---|---|---|
| Core / SQLite schema008 / 本地 HTTP API | **正式支持** | 按 [docs/api.md](docs/api.md) 已实现接口；内部/实验端点已标注 |
| 原始会话摄入、跨 Agent 检索、统一记忆、证据/归纳治理 | **正式支持** | 既有 API 与限制内；权限与证据规则见架构/API 文档 |
| 官方 Skill + **A-full** 工具暴露（`exposureStrategy: full`，全部工具直接注册） | **正式支持（唯一正式模式）** | 已验证宿主为 DSH Go（Android 手机端实测，见下） |
| **B-lazy** 工具暴露（`exposureStrategy: lazy`，常驻入口 + loader 按需加载） | **实验，默认禁用** | 已知自然维护缺口（如 G5A 自然写入不稳定）；不承诺与 A-full 行为等价，不作为首版默认 |
| Android Termux / proot Ubuntu + DSH Go | **已实测** | 手机优先；具体宿主/模型版本以适配器基线声明为准（见 adapter-guide） |
| 普通计算机 Node 环境运行 Core | **支持** | Node ≥ 24；未逐一实测所有 OS/架构组合，未测平台不宣称通过 |
| 可选 Embedding（向量）接口 | **实验，未启用** | 默认 `embedding.enabled=false`，零调用；不声明已完成 |
| 旧可选后台提取 | **既有可选能力，默认关闭** | 非主路径；`paused_no_model` 为纯前台预期状态 |
| 尚未适配的宿主 | **未支持（可自接）** | 可按 [docs/adapter-guide.md](docs/adapter-guide.md) 的公开协议自行接入；不宣称已兼容 |
| 公网/多机部署、Docker/APK、营销站点 | **未支持** | Core 只监听本机；首版不新增此类实现 |

工具暴露模式在 Adapter 启动时固定，改动须卸载/重载插件或重启宿主。**新部署请显式写
`exposureStrategy: full`**；省略时代码默认也是 `full`。仓库内示例配置（`adapter/dsh-go/cordis.plugin.example.yml`）已显式写
`exposureStrategy: full`；`lazy` 仅为实验 opt-in，不要在正式部署中启用。

## 快速开始（Core）

前置：Node.js ≥ 24（`package.json` engines `>=24.0.0`；Core 运行时零 npm 依赖，
`dependencies` 为空，构建期 devDependencies 为 typescript 与 @types/node）、系统 `flock`。

在源码根目录（含 `package.json` 的目录）执行：

```bash
npm ci
npm run build

export UMCM_DATA_ROOT="$HOME/.umcm-data"   # 隔离数据目录，不要与程序目录重叠
export UMCM_PORT=8766                       # 可选，默认 8766
node dist/src/runtime/cli-main.js preflight
node dist/src/runtime/cli-main.js init
node dist/src/runtime/cli-main.js start
curl -s http://127.0.0.1:8766/health
node dist/src/runtime/cli-main.js status
node dist/src/runtime/cli-main.js stop
```

`GET /health` 免鉴权，返回形如
`{"status":"ok","apiVersion":1,"instanceId":"…","ready":true,"sourceRegistrationCasV1":true}`。
完整命令见 `node dist/src/runtime/cli-main.js --help`；安装、备份、升级与卸载见
[docs/install.md](docs/install.md)。`npm run build` 即 `tsc -p tsconfig.json`；
若发行包已附带 `dist/` 可直接运行，改源码后必须重新构建。

## 最小示例（注册来源 → 摄入事件 → 检索）

以下在 Core 已启动时执行。适配器 token 在数据根 `secrets.json`（0600）中，
也可先用 `node dist/src/runtime/cli-main.js adapter-token --out <file>` 只导出适配器 token（0600）。

```bash
TOKEN=$(node -e "console.log(require(process.env.UMCM_DATA_ROOT + '/secrets.json').adapterToken)")

# 1) 注册来源（sourceId/host/profile 注册后不可变更 host/profile）
curl -s -X POST http://127.0.0.1:8766/v1/sources/register \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"sourceId":"demo-1","host":"demo","profile":"default"}'

# 2) 摄入一条原始事件（rawSha256 须为 rawBase64 解码字节的 SHA-256）
node -e '
const c = require("crypto");
const raw = JSON.stringify({ role: "user", content: "demo hello" });
const ev = { v: 1, sourceId: "demo-1", conversationId: "c1", eventKey: "e1",
  kind: "user_message", actor: "human", phase: "visible", text: "demo hello",
  rawEncoding: "canonical_json", rawBase64: Buffer.from(raw).toString("base64"),
  rawSha256: c.createHash("sha256").update(raw).digest("hex"), nativeType: "demo.user" };
console.log(JSON.stringify({ v: 1, sourceId: "demo-1", conversationId: "c1",
  batchId: "b1", mode: "live", events: [ev] }));' > /tmp/umcm-batch.json

curl -s -X POST http://127.0.0.1:8766/v1/events \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  --data @/tmp/umcm-batch.json
# 返回 ACK：committed[].status 为 new/duplicate/suppressed/conflict

# 3) 记忆检索（新库无记忆时 items 为空数组，属正常）
curl -s -X POST http://127.0.0.1:8766/v1/memory/search \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"query":"demo"}'
```

真实 Agent 使用路径不是手写 curl，而是宿主 Adapter + 官方 Skill（A-full）：
见 [docs/adapter-guide.md](docs/adapter-guide.md)。

## 已知限制

- B-lazy 为实验模式、默认禁用，有已知自然维护缺口（自然写入不稳定），不与 A-full 等价。
- 自然自主选工具/写入/归纳、Skill 加载率等行为依赖宿主与模型，未在所有宿主/模型上验证；
  不把单一宿主（如 DSH Go 手机端）的成功外推为所有平台与模型通过。
- Embedding 与旧后台提取默认关闭；启用与否不改变前台主路径的合法性。
- Core 只监听 `127.0.0.1`，凭据为本地 bearer token；不要把端口转发到公网。
- 升级含 schema 迁移时无逆向迁移保证；回滚依赖升级前备份（见 install 文档）。
- 本版为 RC（Pre-release），支持范围以本文与 docs 为准，未验证平台/宿主不宣称开箱即用。

## 文档

- [docs/install.md](docs/install.md) — 安装与运维（Termux/proot、普通计算机、备份/升级/卸载）
- [docs/architecture.md](docs/architecture.md) — 架构与治理边界
- [docs/api.md](docs/api.md) — HTTP API（真实路由提取）
- [docs/adapter-guide.md](docs/adapter-guide.md) — Adapter 开发指南
- [CONTRIBUTING.md](CONTRIBUTING.md) — 开发与贡献
- [CHANGELOG.md](CHANGELOG.md) — 变更与已知限制

## 许可证

AGPL-3.0-only。著作权人 439033521-maker，见 LICENSE 与 NOTICE。
第三方宿主（如 DSH/Go）源码与资产不属于 UMCM，不在本仓库授权范围内。
