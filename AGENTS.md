# AGENTS.md

面向在 `zhixu-store` 独立仓工作的 AI agent 与新成员。先读这一页，再动代码。

## 仓库定位

`zhixu-store` 是独立的联邦 Store 实现仓，承载私有 `/admin/store/*` 管理写契约与客户端、Postgres 数据登记层、只读/披露/策略镜像薄服务与无样式中性 React UI 原语；单向引用姊妹仓 `../uvp-eth` 的开源包（`@uvp-eth/store-spec`、`@uvp-eth/store-client`、`@uvp-eth/uvp-client`、`@uvp-eth/protocol-bindings`、`@uvp-eth/chain-read-contract`、`@uvp-eth/service-runtime`，基线见 [uvp-eth.commit](./uvp-eth.commit)），绝不反向依赖或修改 `../uvp-eth`。

开源联邦 Store 规范与通用读/验真客户端均单源归 `../uvp-eth`：
- `@uvp-eth/store-spec`：`UVPZhixuRegistry/1` EIP-712 领域/类型/规范化/盲化披露 Merkle、`uvp.zhixuDescriptor.v1` 解析校验、`GET /.well-known/uvp-store` 能力发现文档（`StoreDiscoveryDocument`）、HTTP 403 结构化披露挑战（`StoreDisclosureChallenge`），以及全部公开 `/store/*` wire DTO 与解码器；
- `@uvp-eth/store-client`：浏览器安全联邦 Store 读/策略镜像写客户端（`createStoreReadClient`）、离线与 Light-RPC 验真器、联邦多商店 CA KYB 信任读取（`getSupplierKybTrustState`）、签名披露/委派与客户端多商店合规拼包（`assembleMultiStoreComplianceBundle`、`FilePayloadVerifier`）；
- `@uvp-eth/uvp-client/core`：底层无许可 2 态链上身份注册读取（`getSupplierOnboardingState` / `SupplierOnboardingState`）。

本仓包含五个包：

- `contract/`：`@zhixu-store/contract` —— 私有 `/admin/store/*` 管理写契约：`ZHIXU_ADMIN_TOKEN_HEADER`、4 个私有 `Signed*WireInput`、5 套 `StoreAdmin*` schema/DTO 与 `decodeStoreAdmin*RecordResponse`（基础类型与错误类单向引用 `@uvp-eth/store-spec`，无公开契约兼容 re-export）。
- `registry/`：`@zhixu-store/registry` —— `ZhixuRecord`、`ZhixuAttestationRecord`、`SupplierProfileRecord`、`SupplierKybAttestationRecord`、`VisibilityPolicyRecord`（含单调递增与版本上限护栏）与 `DisclosureReceiptRecord`（含锚定 `anchorer` 持久化）的库形态数据层（无 HTTP server），输入/EIP-712 规范化单向引用 `@uvp-eth/store-spec`。写时验签、append-only Postgres store、单基线 `migrations/0001_schema.sql`。
- `service/`：`@zhixu-store/service` —— 能力发现（`GET /.well-known/uvp-store`）、只读目录、公网发布方自镜像可见性策略（`POST /store/visibility-policies`、`GET /store/plans/:planId/visibility-policy`）、私密披露留痕（含结构化 403 `challenge` 响应）与批量 Merkle 锚定薄服务（无服务端 `compliance-proof-packs` 路由），独占 registry 数据库，链上事实仅经 `@uvp-eth/uvp-client/chain-read` HTTP 读取（不扫链、不直连链服务数据库、不依赖 `@uvp-eth/chain-services`）。
- `client/`：`@zhixu-store/client` —— 浏览器安全私有管理写客户端（`/store-admin`：`createStoreAdminClient`）与托管前端入驻路由跳转（`buildOnboardingUrl`、`openOnboardingFlow`、`OnboardingStoreTab`、`ONBOARDING_REFRESH_MESSAGE_TYPE`），无公开读/验真/typed-data 兼容 re-export。
- `ui/`：`@zhixu-store/ui` —— 浏览器安全的无样式中性 React UI 原语（2 态注册 + 正交联邦 KYB 信任 `SupplierStatusGate`、双 scope `DisclosureConsentModal`、支持链事实/KYZ/参与方/单证三态与回执的 `CompliancePackViewer`、支持 `anchorer` 与 `anchoredAtByReceiptId` 的 `DisclosureReceiptsTable`），单向引用 `@uvp-eth/uvp-client/core`、`@uvp-eth/store-client`、`@uvp-eth/store-spec` 与 `@zhixu-store/client`。

边界与不做事项见 [STORE-CHARTER.md](./STORE-CHARTER.md)；包内说明见
[contract/README.md](./contract/README.md)、[registry/README.md](./registry/README.md)、[service/README.md](./service/README.md)、[client/README.md](./client/README.md) 与 [ui/README.md](./ui/README.md)。

## 硬规则

1. **开源契约单源归 `@uvp-eth/store-spec`，私有管理写契约归 `contract/`。** 公开 `UVPZhixuRegistry/1` EIP-712、`ZhixuDescriptor`、`/.well-known/uvp-store`、403 `challenge` 与 `/store/*` wire DTO/解码器单向从 `@uvp-eth/store-spec` 导入；`@zhixu-store/contract` 仅保留私有 `/admin/store/*` 管理写契约；公开读/验真/拼包客户端单向从 `@uvp-eth/store-client` 导入；Layer 1 链上注册读取单向从 `@uvp-eth/uvp-client/core` 导入。
2. **无许可底层身份与联邦信任分离；不存证件原件、不做主观评分。** 链上身份仅 2 态（无 registrar/pending 门禁）；`ZhixuRecord` 与 `SupplierProfileRecord` 登记 permissionless（登记 ≠ 背书）；`ZhixuAttestationRecord` 与 `SupplierKybAttestationRecord` 只承载独立联邦 CA 签名的追加式 KYZ/KYB 背书摘要（含 `proofHash`/`proofUri`），不存原件、不做主观评分。
3. **全链路零 Dock 语义。** 链上 `UVPDockController` 是唯一拓扑真相，Dock 规则校验由应用方自主把关；本仓只管服务商 KYB 与秩序 KYZ，不登记 Dock 拓扑或 Dock 背书，可见性策略规则不含 `viaDockId`/`dockDirection`。
4. **多商店联邦与客户端拼包。** 服务端不提供 `compliance-proof-packs` 聚合接口；合规证明包由客户端（`@uvp-eth/store-client`）多商店组装，单证核验走可插拔 `FilePayloadVerifier`（无实际字节时标 `unverified_no_content`，绝不轻信预存布尔值），链上事实可由客户端 Light-RPC 独立复核。
5. **写必须验签。** 任何写路径（含公网发布方自镜像 `POST /store/visibility-policies`）先验 EIP-712 / EIP-1271 签名；签名不符显式失败；只追加、唯一键、重复或违反版本护栏报错，不提供 update/delete；披露回执仅限 `"profile" | "disclosure_receipts"` scope，锚定必须持久化非零 `anchorer`。
6. **不当事实来源。** 不解释合约、不裁决真伪、不参与订单授权、不做第二身份登记；只存 opaque refs，不存正文/密钥/凭据。
7. **无兼容层。** 删除即删除：不保留死字段、死接口或兼容 re-export。
8. **公共接口变更要同步。** schema、EIP-712 类型、wire DTO、错误码变化需同时更新 README、迁移与测试。
9. **测试从简。** 行为聚焦；不写回声/基建机械测试；PG 测试用独立 schema 并清理。

## 验证命令

```bash
pnpm install
pnpm check
pnpm build
pnpm test:unit
pnpm test    # 含 Postgres 测试，可用 ZHIXU_REGISTRY_POSTGRES_TEST_URL 覆盖
```
