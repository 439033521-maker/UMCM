# 贡献指南

> 仓库 https://github.com/439033521-maker/UMCM ，默认分支 main。

## 开发环境

- Node.js ≥ 24（Core engines `>=24.0.0`），系统 `flock`；
  SQL fixture 需要 `python3`。
- Core 运行时零 npm 依赖；构建期 devDependencies（typescript、@types/node）
  由 `package-lock.json` 锁定，不要手工改 lockfile 版本而不说明。

```bash
git clone https://github.com/439033521-maker/UMCM.git
cd UMCM
npm ci
npm run build           # tsc -p tsconfig.json，产物 dist/
```

## 测试

```bash
npm test                # Core unit + contract + integration（node --test dist/tests/…）
npm run test:unit
npm run test:contract
npm run test:integration
npm run test:adapter    # node --test adapter/dsh-go/test/*.test.mjs
npm run test:all        # Core + Adapter
npm run fixture:sql     # python3 fixtures/UMCM_V2_R2.1_schema_check.py
```

- 测试前必须先 `npm run build`；不得用旧 `dist` 的结果代替当前工作树验收。
- 不删测试、不降断言、不以 skip 掩盖失败；新增测试单列，失败首例保留。
- 测试只用合成数据与隔离数据目录/端口；禁止连接正式数据库、正式 profile
  或真实用户数据，禁止在测试中发起真实付费模型调用（真实模型验证只能由
  维护者明确启动，模拟结果不得冒充真实模型验证）。

## 打包

```bash
bash scripts/package.sh [--out <输出目录>] [--skip-build] [--no-zip]
```

打包即校验：必需文件、版本标识一致性、迁移冻结哈希、内部 SHA-256 清单，
任一不满足即失败退出，不手工修补产物 ZIP。打包入口为
`scripts/package.sh [--out <dir>] [--skip-build] [--no-zip]`，生成 RC 四包
`UMCM-rc-{delivery,termux,plugin,skill}.zip`（ZIP 根即包根，含内部
`SHA256SUMS.txt` 全覆盖）与外部清单；`scripts/verify/verify-package.mjs` 复验。
与产物命名以发布整理结果为准。

> 警示：`--out` 指向的目录会被打包器清理重建。必须使用专用输出目录
> （如 `bash scripts/package.sh --out ./dist-packages`）；打包器会拒绝
> HOME、仓库根及其祖先目录、以及非本工具拥有的非空目录。

## 代码约定

- 保持 Core / Adapter / Skill 的职责边界（见 docs/architecture.md）；
  不为目录整洁大规模移动稳定代码，不因偏好重构已稳定路径。
- migrations 001–008 冻结；schema 变更须先有最小方案与兼容影响说明，
  经维护者明确批准后实施，并说明回滚方式（无逆向迁移保证）。
- A-full 是唯一正式工具暴露模式；B-lazy 实验代码只做隔离修复，
  不扩大行为优化，不让实验路径污染默认 A。默认配置不得悄悄启用
  B-lazy、Embedding 或旧后台提取。
- 权限/证据/作用域/时间语义以 Core 为权威；新入口必须走同一治理判定，
  不得为单个例子写特例绕过。未知字段与非法输入明确拒绝，不静默降级。
- 版本号：内部版本、schema、Adapter/Skill/包版本保持可区分与可追溯；
  公开版本名由维护者确认，不擅自注册 tag 或改正式版本。

## 提交适配器

新宿主适配器按 docs/adapter-guide.md 的最小清单实现，并在提交中写明：
宿主与模型版本、已验证/未验证范围、合成数据闭环结果、越权拒绝验证。
不捆绑第三方宿主源码或专有资产；来源/授权不清的内容先隔离并标注待确认。

## 报告问题

报告应包含：版本（内部版本 + schema）、运行环境（OS/Node/宿主版本）、
复现步骤（合成数据）、期望与实际、相关错误码与回执。先复现、后修复；
无法取得的数据如实标 UNAVAILABLE，不估造。

## 安全问题与敏感日志

- 安全漏洞不要公开提交含利用细节的 issue；优先使用 GitHub 仓库的私下漏洞报告
  （Security → Report a vulnerability，如已启用）；未启用时只提交不含利用细节的
  占位 issue 请求私下联系方式。
- 日志与证据默认不含正文与凭据，但提交前仍须人工脱敏：删除真实对话/记忆、
  token、Cookie、Authorization 头、账号路径、设备编号、邮箱/手机号等标识；
  示例 token 必须不可实际可用，测试数据必须为合成 fixture。
- 若发现疑似仍有效的凭据泄漏，立即停止对外传输，报告类别与位置
  （不回显密钥本身），由维护者处理轮换。
- 备份文件若含 secrets（`backup --include-secrets`）按密钥同等保护，
  不得随 issue/PR 上传；真实数据库、outbox 与原始实机日志不进入公开仓库。

## 许可证

贡献即同意以项目许可证授权：AGPL-3.0-only（见仓库 LICENSE）。
