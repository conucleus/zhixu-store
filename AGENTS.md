# AGENTS.md

面向在 `zhixu-store` 独立仓工作的 AI agent 与新成员。先读这一页，再动代码。

## 仓库定位

`zhixu-store` 是独立的 Store 契约、数据登记层与只读/披露服务仓，单向引用姊妹仓 `../uvp-eth` 的纯链上包（基线见 [uvp-eth.commit](./uvp-eth.commit)），绝不反向依赖或修改 `../uvp-eth`。

当前包含五个包：

- `contract/`：`@zhixu-store/contract` —— Store 契约唯一单源：`UVPZhixuRegistry/1` EIP-712 领域/类型/规范化/盲化披露 Merkle、`uvp.zhixuDescriptor.v1` 哈希与解析校验，以及 `/store/*` `Store*` wire DTO 与解码器（浏览器安全，无 Node/DB 依赖）。
- `registry/`：`@zhixu-store/registry` —— `ZhixuRecord`、`ZhixuAttestationRecord`、`SupplierProfileRecord`、`SupplierKybAttestationRecord`、`VisibilityPolicyRecord` 与 `DisclosureReceiptRecord` 的库形态数据层（无 HTTP server）。写时验签、append-only Postgres store、单基线 `migrations/0001_schema.sql`。
- `service/`：`@zhixu-store/service` —— 只读/披露/锚定薄服务，独占 registry 数据库，链上事实仅经 `@uvp-eth/uvp-client/chain-read` HTTP 读取（不扫链、不直连链服务数据库、不依赖 `@uvp-eth/chain-services`）。
- `client/`：`@zhixu-store/client` —— 浏览器安全 Store 客户端（零 Node API）：`/store/*` HTTP 读客户端、离线/轻 RPC 合规验真器、服务商入驻与签名披露辅助函数，以及 Store EIP-712 / descriptor 透传入口。
- `ui/`：`@zhixu-store/ui` —— 浏览器安全的无样式中性 React UI 原语（`SupplierStatusGate`、`DisclosureConsentModal`、`CompliancePackViewer`、`DisclosureReceiptsTable`）。

边界与不做事项见 [STORE-CHARTER.md](./STORE-CHARTER.md)；包内说明见
[contract/README.md](./contract/README.md)、[registry/README.md](./registry/README.md)、[service/README.md](./service/README.md)、[client/README.md](./client/README.md) 与 [ui/README.md](./ui/README.md)。

## 硬规则

1. **契约单源归 `contract/`。** `UVPZhixuRegistry/1` EIP-712 定义、`ZhixuDescriptor` 校验规则与 `/store/*` `Store*` wire DTO/解码器只在 `@zhixu-store/contract` 定义；纯链上原语与 `/chain/*` DTO 单向从 `../uvp-eth` 的 `@uvp-eth/protocol-bindings` / `@uvp-eth/chain-read-contract` 导入。
2. **不存证件原件、不做主观评分。** `ZhixuRecord` 与 `SupplierProfileRecord` 登记 permissionless（登记 ≠ 背书）；`ZhixuAttestationRecord` 与 `SupplierKybAttestationRecord` 只承载背书方签名的追加式 KYZ/KYB 背书摘要（含 `proofHash`/`proofUri`），不存原件、不做主观评分。
3. **不登记 Dock 拓扑或 Dock 背书。** 链上 `UVPDockController` 是唯一拓扑真相，Dock 规则校验由应用方自主把关；本仓只管服务商 KYB 与秩序 KYZ，不引入 Dock 概念。
4. **写必须验签。** 任何写路径先验 EIP-712 / EIP-1271 签名；签名不符显式失败；只追加、唯一键、重复报错，不提供 update/delete。
5. **不当事实来源。** 不解释合约、不裁决真伪、不参与订单授权、不做第二身份登记；只存 opaque refs，不存正文/密钥/凭据。
6. **无兼容层。** 删除即删除：不保留死字段、死接口或兼容 re-export。
7. **公共接口变更要同步。** schema、EIP-712 类型、wire DTO、错误码变化需同时更新 README、迁移与测试。
8. **测试从简。** 行为聚焦；不写回声/基建机械测试；PG 测试用独立 schema 并清理。

## 验证命令

```bash
pnpm install
pnpm check
pnpm build
pnpm test:unit
pnpm test    # 含 Postgres 测试，可用 ZHIXU_REGISTRY_POSTGRES_TEST_URL 覆盖
```
