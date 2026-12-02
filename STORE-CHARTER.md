# Store Charter（zhixu-store 定位与边界）

本文是 `zhixu-store` 的边界章程：这个组件做什么、不做什么、新需求如何归类。
任何新功能先对照本文归类；归类不进去的，要么修订本文（边界变更），要么拒绝。
身份绑定与执行授权由链上 `UVPIdentityRegistry` 与状态机拥有，本组件不做第二身份登记。

## 1. 定位

**`zhixu-store` 是独立的 Store 契约、数据登记层与只读/披露薄服务，不是事实来源，也不是身份登记表。**

| 概念 | 本组件 |
| --- | --- |
| 契约单源 | `@zhixu-store/contract`：`UVPZhixuRegistry/1` EIP-712、`uvp.zhixuDescriptor.v1`、`/store/*` `Store*` wire DTO 与解码器 |
| 登记对象 | `ZhixuRecord`、`ZhixuAttestationRecord`、`SupplierProfileRecord`、`SupplierKybAttestationRecord`、`VisibilityPolicyRecord`、`DisclosureReceiptRecord` |
| 事实来源 | 链上合约与事件（经 `uvp-chain-services` HTTP 只读）；本仓只存自述、签名、背书摘要、策略、披露回执与 content refs |
| 可信性 | 由签名与外部 attestation 摘要表达；不做裁定、不做主观评分 |

## 2. 红线

1. **不做裁定、不存证件原件、不做主观评分。** `ZhixuRecord` 与 `SupplierProfileRecord` 登记 permissionless（登记 ≠ 背书）；`ZhixuAttestationRecord` 与 `SupplierKybAttestationRecord` 只记录背书方签名的 KYZ/KYB 背书摘要（level/status/attestedAt/expiresAt/proofHash/proofUri），不托管证件原件或审计原件、不做主观信任评分或推荐。身份绑定属于链上 `UVPIdentityRegistry`，不在本组件重复实现。
2. **不登记 Dock 拓扑或 Dock 背书。** 链上 `UVPDockController` 是唯一拓扑真相，Dock 规则校验由应用方自主把关；本组件只承载服务商 KYB 与秩序 KYZ，不引入 Dock 拓扑记录或 Dock 背书类型。
3. **不成为事实来源。** 不解释合约、不裁决真伪、不参与订单授权；只登记签名自述、背书摘要、可见性策略与披露回执。
4. **不存业务原件。** 只存 descriptor/metadata/proof hash 与 URI；正文、证件原件、密钥、凭据在组件外。
5. **只追加。** 无 update/delete 路径；新版本按版本号追加，重复登记显式失败。
6. **单向依赖 `uvp-eth`。** 只消费 `../uvp-eth` 公开的纯链上原语与 `/chain/*` 契约，不扫链、不直连链服务数据库、不反向修改 `uvp-eth`。

## 3. 写/读不变量

写：

- EIP-712 domain `UVPZhixuRegistry/1` + `chainId`，签名覆盖全部登记字段；domain/字段表/typed-data 构造单源在 `@zhixu-store/contract`；
- `ZhixuRecord` 必须由 `registeredBy` 签名，唯一键 `(chainId, planId, planHash, registeredBy, version)`；
- `ZhixuAttestationRecord` 必须由 `attesterAccount` 签名，锚定 `descriptorHash`，唯一键 `(chainId, planId, planHash, attesterAccount, version)`；
- `SupplierProfileRecord` 必须由 `registeredBy` 签名，唯一键 `(chainId, sid, registeredBy, version)`，`visibility` 默认 `"private"`；
- `SupplierKybAttestationRecord` 必须由 `registrarAccount` 签名，唯一键 `(chainId, sid, registrarAccount, version)`；
- `VisibilityPolicyRecord` 必须由 `registeredBy` 签名，唯一键 `(chainId, planId, planHash, registeredBy, version)`；
- `DisclosureReceiptRecord` 必须由 `viewerAccount` 签名（EIP-712 `DisclosureRequest`），唯一键 `(chainId, viewerAccount, nonce)`；
- 重复登记均抛 `RegistryEntryConflictError`，先写入的记录不可变。

读：

- 只提供按 key/过滤条件（`planId`/`planIds`/`planHash`/`sid`/`sids`/`region`/`category`/`capability`/`visibility`/`registeredBy`/`registrarAccount`/`attesterAccount`/`asOf` 等）的确定性读取；返回原始签名者与 `signature`；
- 不返回主观 trust score；不提供推荐/排名入口。

## 4. 明确不做

主观评分/排名、Dock 拓扑登记与 Dock 背书、join/邀请 workflow、治理投票、身份登记、KYC/KYB/KYZ 原件托管、托管/交易/资金、订单授权。
