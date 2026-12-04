# @zhixu-store/client

浏览器安全的 Zhixu Store 客户端包（零 Node API）：承载 `/store/*` 只读 HTTP 客户端、离线/轻 RPC 验真器、正交两层服务商入驻与联邦多商店 KYB 信任读取、签名披露辅助函数、可插拔单证校验器的合规打包/验真与客户端多商店一键拼包，以及 Store EIP-712 / descriptor 透传入口。

## 入口

- `@zhixu-store/client`：汇总导出 `/store-read`、`/store-admin`、`/compliance`、`/typed-data`。
- `@zhixu-store/client/store-read`：`createStoreReadClient`、`createMissingStoreReadClient`、`StoreReadError`、离线与轻 RPC 验真器（`verifyComplianceProofPack`、`verifyDisclosureReceiptInclusion`、`verifySupplierProfile`、`verifySupplierKybAttestation`、`verifyZhixuDescriptorDocument`、`verifyZhixuAttestation`）及 Store wire 类型与常量。
- `@zhixu-store/client/store-admin`：`createStoreAdminClient`、`StoreAdminClient`、`StoreAdminError`，经 HTTP 调用 `/admin/store/*` 写入已签名的秩序/背书/策略/供应商档案与 KYB 记录。
- `@zhixu-store/client/compliance`：
  - 正交两层入驻与信任：`getSupplierOnboardingState`（仅读 `UVPIdentityRegistry.supplierOf(account)` 返回纯 2 态 `"unregistered" | "registered"`）、`getSupplierKybTrustState`（并发查询联邦多商店并按 CA 白名单与抗投毒语义返回 `"trusted" | "untrusted" | "unknown"` 及 `storeErrors`）、`buildOnboardingUrl`、`openOnboardingFlow`。
  - 签名披露：`signDisclosureRequest`、`requestSignedDisclosure`、`DisclosureScope`、`COMPLIANCE_ANCHOR_ABI`。
  - 合规拼包与 Fail-Closed 验真：`FilePayloadVerifier`、`rawKeccak256FilePayloadVerifier`、`complianceDocumentContentKey`、`assembleComplianceBundle`、`verifyComplianceBundle`（不轻信 JSON 预存布尔值，对无实际字节的单证标记 `"unverified_no_content"`，按 `requireFileContents` 严格失败）、`assembleMultiStoreComplianceBundle`（零服务端依赖：经链读客户端单趟 BFS 采集订单/DockLink/指纹骨架，并发聚合多商店 Plan KYZ、按单上下文查询参与方档案/KYB 与 `DisclosureReceipt`，计算 `packHash` 并输出标准 `ComplianceBundle`）。
- `@zhixu-store/client/typed-data`：透传导出 `@zhixu-store/contract` 的全部 `UVPZhixuRegistry/1` EIP-712 builders、Merkle/UID/规范化哈希与 `uvp.zhixuDescriptor.v1` 解析校验函数（零 Dock 语义）。

## 单源边界

- Store wire DTO、运行时解码器、`StoreReadContractError`、`UVPZhixuRegistry/1` EIP-712 与 `ZhixuDescriptor` 校验单源归 `@zhixu-store/contract`。
- 纯链上字段类型与合约 ABI（`COMPLIANCE_ANCHOR_ABI`、`IDENTITY_REGISTRY_ABI`）单向引用 `@uvp-eth/chain-read-contract` 与 `@uvp-eth/protocol-bindings`。

## 验证

```bash
pnpm --filter @zhixu-store/client run typecheck
pnpm --filter @zhixu-store/client run build
pnpm --filter @zhixu-store/client run test:unit
```
