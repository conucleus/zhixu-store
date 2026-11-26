# Registry Charter（zhixu-registry 定位与边界）

本文是 `zhixu-registry` 的边界章程：这个组件做什么、不做什么、新需求如何归类。
任何新功能先对照本文归类；归类不进去的，要么修订本文（边界变更），要么拒绝。
原 `zhixu-store` 商店/运营台 UI（上架、目录、入驻、装修、对接、运维）已删除，数据登记层保留。
身份绑定与执行授权由链上 `UVPIdentityRegistry` 与状态机拥有，本组件不做第二身份登记。

## 1. 定位

**Registry 是非用户面的数据登记层，不是商店、不是市场，也不是身份登记表。**

对应关系（仅作定位参照）：

| 概念 | 本组件 |
| --- | --- |
| 用户面 | 无（应用/backend 是消费者） |
| 登记对象 | `ZhixuRecord`（zhixu 自述）、`SupplierProfileRecord`（Supplier 档案，含 `visibility: public \| private`）、`SupplierKybAttestationRecord`（Registrar KYB 背书摘要）、`VisibilityPolicyRecord`（秩序跨阶段可见性策略） |
| 事实来源 | 链上合约与事件；registry 只存自述、签名、背书摘要与 content refs |
| 可信性 | 由签名与外部 attestation 摘要表达；registry 不做裁定、不做主观评分 |

## 2. 红线

1. **不做用户面。** 无 UI、无 HTTP server、无 marketplace/推荐/排序/评论/SEO。
2. **不做裁定、不存证件原件、不做主观评分。** `ZhixuRecord` 与 `SupplierProfileRecord` 登记 permissionless（登记 ≠ 背书）；`SupplierKybAttestationRecord` 只记录 Registrar 签名的 KYB 背书摘要（level/status/attestedAt/expiresAt/proofHash/proofUri），不托管证件原件、不做主观信任评分或推荐。身份绑定属于链上 `UVPIdentityRegistry`，不在本组件重复实现。
3. **不成为事实来源。** 不解释合约、不裁决真伪、不参与订单授权；只登记签名自述与背书摘要。
4. **不存业务原件。** 只存 descriptor/metadata/proof hash 与 URI；正文、证件原件、密钥、凭据在组件外。
5. **只追加。** 无 update/delete 路径；新版本按版本号追加，重复登记显式失败。

## 3. 写/读不变量

写：

- EIP-712 domain `UVPZhixuRegistry/1` + `chainId`，签名覆盖全部登记字段；domain/
  字段表/typed-data 构造单源在 `@uvp-eth/protocol-bindings`，registry 不自持副本；
- `ZhixuRecord` 必须由 `registeredBy` 签名，唯一键 `(chainId, planId, planHash, registeredBy)`；
- `SupplierProfileRecord` 必须由 `registeredBy` 签名，唯一键 `(chainId, sid, version)`，`visibility` 默认 `"private"`；
- `SupplierKybAttestationRecord` 必须由 `registrarAccount` 签名，唯一键 `(chainId, sid, registrarAccount, version)`；
- `VisibilityPolicyRecord` 必须由 `registeredBy` 签名，唯一键 `(chainId, planId, planHash, registeredBy, version)`；
- 重复登记均抛 `RegistryEntryConflictError`，先写入的记录不可变。

读：

- 只提供按 key/过滤条件（`sid`/`sids`/`region`/`category`/`capability`/`visibility`/`registrarAccount`/`asOf`）的确定性读取；返回原始签名者与 `signature`；
- 不返回主观 trust score；不提供推荐/排名入口。

## 4. 明确不做

商店/市场/撮合/推荐/排名、主观评分、join/邀请 workflow、治理投票、身份登记、KYC/KYB 证件原件托管、
托管/交易/资金、订单授权、用户面展示。邀请是应用或 plan 创建者的签名消息，
不在 registry 内做 workflow。

## 5. 新需求归类

当前接受：登记数据结构、EIP-712 签名规范、存储/迁移、最小 read/verify 接口。
其余需求归应用、backend 或链基础设施，不在本组件实现。

## 6. Phase C 迁移状态

前端 `app/` 已删除，本仓只留 `registry/`。旧 listing/supplier 数据如需保留，由应用侧
映射为 `ZhixuRecord` 或直接丢弃重建；旧审批/身份登记/KYC 流程不迁移，
后续按新模型实现。
