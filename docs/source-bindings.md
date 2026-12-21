# sourceBindings 部署绑定与旧配置兼容（HF10-01）

`linked_current` 跨来源目标取证要求 Core 能核验调用 Adapter 的身份。
该身份只能来自服务端配置 `sourceBindings.adapterSourceId`，不能由模型、
工具参数或请求体自报，也不能用 profile 名、seed、会话 ID 代替。

## 配置

在 Core 数据根 `config.json` 中（与 `collaborative` 同级）：

```json
{
  "collaborative": { "enabled": true },
  "sourceBindings": { "adapterSourceId": "<实际 Adapter sourceId>" }
}
```

- `adapterSourceId` 可选。缺失（旧配置）时 Core 正常启动、旧功能照常：
  同源跨会话 legacy 取证不丢；`GET /v1/memory/capabilities` 对普通
  Adapter 返回 `linkedTargetEvidenceV1=false`、
  `linkedTargetEvidenceReadyV1=false`、
  `linkedTargetEvidenceReasonV1="binding_required"`，新 Adapter 据此走
  旧请求并在回执中明确目标绑定覆盖未知。
- 空白/非法值（空串、首尾空白、控制字符、超长、非字符串）不构成绑定：
  启动时剔除并在日志记非敏感诊断码
  （`source_bindings_config_issue` + code，不回显配置值），不阻启动、
  不循环失败；能力仍为 `binding_required`。未知键同样只诊断。
- 协作关闭时 reason 为 `disabled`；已正确绑定（或 owner 凭据）时
  bool/readiness 同为 true、reason 为 `ready`。ready 不是任意目标可
  访问声明，目标 scope/revision/控制仍逐请求核验。
- 不改现有 token，不把 ownerToken 发给插件；不要由首次无绑定请求
  认领身份。A/B 两套部署各用各自实际 sourceId 与各自 Core 配置，
  不要复制一组配置或错绑定；不迁移历史 source/事件/memory_sources。

## 生成与核验步骤（受信任的本地部署步骤）

1. 先备份原 `config.json`，读回原 sourceId 并保留种子来源原样。
2. 确定实际 Adapter sourceId：用正常注册/状态读回（Adapter status
   实际 source、Core `/v1/status`），不要猜测或手填占位值。
3. 把该值写入对应 Core 的 `sourceBindings.adapterSourceId`，重启/
   reload Core（及按现有契约 reload Adapter）。能力缓存有界 TTL
   （60s）后也会自动重协商，`binding_required` 不会被永久缓存。
4. 装配前检查（零模型）：正常 source 注册、health/ready、status 实际
   source、capabilities 为 ready、真实 HTTP/工具调用取得一条目标关联
   原文（不是只看 config）。任一步不符先查绑定值是否与实际 Adapter
   source 一致、协作是否开启，再看日志诊断码；不要放开 caller 校验
   或改用 owner 凭据绕过。
