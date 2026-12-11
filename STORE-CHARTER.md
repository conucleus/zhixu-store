# Store Charter（zhixu-store 定位与边界）

本文是 `zhixu-store` 的边界章程：这个组件做什么、不做什么、新需求如何归类。
任何新功能先对照本文归类；归类不进去的，要么修订本文（边界变更），要么拒绝。
身份绑定与执行授权由链上无许可、无 owner/registrar 的 `UVPIdentityRegistry` 与状态机独占（永久 1:1 `SID ↔ account`，注册即生效，无链上 `pending`/审批门禁），本组件不做第二身份登记。

## 1. 定位

**`zhixu-store` 是遵循开源 `@uvp-eth/store-spec` 规范的独立联邦 Store 实现仓，承载私有管理写契约与客户端、Postgres 数据登记层与只读/披露/策略镜像薄服务；不是事实来源，也不是身份登记表或中心化证明包服务端。**

| 概念 | 归属 |
| --- | --- |
| 开源规范与联邦客户端 | `../uvp-eth`：`@uvp-eth/store-spec`（`UVPZhixuRegistry/1` EIP-712、`ZhixuDescriptorDocument`、`/.well-known/uvp-store`、Store Portal URL 构造、403 `StoreDisclosureChallenge`、公开 `/store/*` wire DTO 与解码器）、`@uvp-eth/store-client`（联邦读/验真/KYB 信任/多商店拼包/托管 Portal 跳转）、`@uvp-eth/uvp-client/core`（Layer 1 链上注册读取） |
| 私有管理写契约与客户端 | `@zhixu-store/contract`（`ZHIXU_ADMIN_TOKEN_HEADER`、4 个私有 `Signed*WireInput`、5 套 `StoreAdmin*` DTO 与解码器）与 `@zhixu-store/client`（`/store-admin` 管理写客户端） |
| 登记对象 | `@zhixu-store/registry`：`ZhixuRecord`、`ZhixuAttestationRecord`、`SupplierProfileRecord`、`SupplierKybAttestationRecord`、`VisibilityPolicyRecord`、`DisclosureReceiptRecord` |
| 事实来源 | 链上合约与事件（经 `uvp-chain-services` HTTP 只读，客户端可选 Light-RPC 直读复核）；本仓只存自述、签名、联邦 CA 背书摘要、策略、披露回执与 content refs |
| 可信性与拼包 | 由签名、独立联邦 CA 的 KYB/KYZ 背书摘要与客户端可插拔 `FilePayloadVerifier` / Light-RPC 链事实核验表达；不做裁定、不做主观评分、不提供服务端 `compliance-proof-packs` 聚合 |

## 2. 红线

1. **无许可底层身份与联邦信任正交分离；不做裁定、不存证件原件、不做主观评分。** 链上 `UVPIdentityRegistry` 仅维护无许可的 2 态注册（`unregistered` / `registered`），无链上 registrar 授权或 `pending` 门禁。`ZhixuRecord` 与 `SupplierProfileRecord` 登记 permissionless（登记 ≠ 背书）；`ZhixuAttestationRecord` 与 `SupplierKybAttestationRecord` 只记录独立联邦 CA 签名的 KYZ/KYB 背书摘要（level/status/attestedAt/expiresAt/proofHash/proofUri），由客户端按 CA 白名单与抗投毒语义独立验真，不托管证件原件或审计原件、不做主观信任评分或推荐。
2. **全链路零 Dock 语义。** 链上 `UVPDockController` 是唯一拓扑真相，Dock 规则校验由应用方自主把关；本组件只承载服务商 KYB 与秩序 KYZ，不登记 Dock 拓扑或 Dock 背书，可见性策略规则（`VisibilityPolicyRule`）同样不包含 `viaDockId`/`dockDirection` 等跨 Dock 字段。
3. **多商店联邦与客户端拼包，不设中心化证明包服务端。** 服务端不提供 `compliance-proof-packs` 聚合路由；合规证明包由客户端（`@uvp-eth/store-client`）并发聚合链读骨架与多商店资料组装（`assembleMultiStoreComplianceBundle`），并通过可插拔 `FilePayloadVerifier` 与可选 Light-RPC 链事实核验 fail-closed 验真。
4. **不成为事实来源。** 不解释合约、不裁决真伪、不参与订单授权；只登记签名自述、背书摘要、可见性策略与披露回执。
5. **不存业务原件。** 只存 descriptor/metadata/proof hash 与 URI；正文、证件原件、密钥、凭据在组件外。
6. **只追加。** 无 update/delete 路径；新版本按版本号追加，重复登记显式失败。
7. **单向依赖 `uvp-eth`。** 只消费 `../uvp-eth` 开源包（`@uvp-eth/store-spec`、`@uvp-eth/store-client`、`@uvp-eth/uvp-client`、`@uvp-eth/protocol-bindings`、`@uvp-eth/chain-read-contract`、`@uvp-eth/service-runtime`），不扫链、不直连链服务数据库、不反向修改 `uvp-eth`。

## 3. 写/读不变量

写：

- EIP-712 domain `UVPZhixuRegistry/1` + `chainId`，签名覆盖全部登记字段；domain/字段表/typed-data 构造单源在 `@uvp-eth/store-spec`；
- `ZhixuRecord` 必须由 `registeredBy` 签名，唯一键 `(chainId, planId, planHash, registeredBy, version)`；
- `ZhixuAttestationRecord` 必须由 `attesterAccount` 签名，锚定 `descriptorHash`，唯一键 `(chainId, planId, planHash, attesterAccount, version)`；
- `SupplierProfileRecord` 必须由 `registeredBy` 签名，唯一键 `(chainId, sid, registeredBy, version)`，`visibility` 默认 `"private"`；
- `SupplierKybAttestationRecord` 必须由 `registrarAccount` 签名，唯一键 `(chainId, sid, registrarAccount, version)`；
- `VisibilityPolicyRecord` 必须由 `registeredBy` 签名，唯一键 `(chainId, planId, planHash, registeredBy, version)`，规则仅含阶段字段（无 Dock 字段）；除管理写接口外，开放公网发布方自镜像接口 `POST /store/visibility-policies`（免 admin token，校验链上已 finalize 计划及 `chainId`/`planHash`/`publisher` 匹配，并强制版本号严格单调递增与单键版本上限防刷）；
- `DisclosureReceiptRecord` 必须由 `viewerAccount` 签名（EIP-712 `DisclosureRequest`，`scope` 仅限 `"profile" | "disclosure_receipts"`），唯一键 `(chainId, viewerAccount, nonce)`；批量 Merkle 锚定时必须持久化非零 `anchorer`、`anchorRoot` 与 `merkleProof`；
- 重复登记或违反版本护栏均抛 `RegistryEntryConflictError`，先写入的记录不可变。

读：

- 提供 `GET /.well-known/uvp-store` 能力发现文档（`StoreDiscoveryDocument`），以及按 key/过滤条件（`planId`/`planIds`/`planHash`/`sid`/`sids`/`region`/`category`/`capability`/`visibility`/`registeredBy`/`registrarAccount`/`attesterAccount`/`asOf` 等）的确定性读取与公开策略读取（`GET /store/plans/:planId/visibility-policy`）；返回原始签名者与 `signature`；
- 触发链上披露承诺门禁时返回 HTTP 403，保留顶层 `error`/`message`/`commitment` 并附带结构化 `challenge` 对象（`StoreDisclosureChallenge`）；
- 不提供服务端 `compliance-proof-packs` 聚合接口；不返回主观 trust score；不提供推荐/排名入口。

## 4. 明确不做

主观评分/排名、链上身份审批与 registrar 门禁、服务端合规证明包聚合、Dock 拓扑登记/Dock 背书/跨 Dock 可见性规则、join/邀请 workflow、治理投票、身份登记、KYC/KYB/KYZ 原件托管、托管/交易/资金、订单授权。
