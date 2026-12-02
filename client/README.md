# @zhixu-store/client

浏览器安全的 Zhixu Store 客户端包（零 Node API）：承载 `/store/*` 只读 HTTP 客户端、离线/轻 RPC 验真器、服务商入驻与签名披露辅助函数，以及 Store EIP-712 / descriptor 透传入口。

## 入口

- `@zhixu-store/client`：汇总导出 `/store-read`、`/store-admin`、`/compliance`、`/typed-data`。
- `@zhixu-store/client/store-read`：`createStoreReadClient`、`createMissingStoreReadClient`、`StoreReadError`、离线与轻 RPC 验真器（`verifyComplianceProofPack`、`verifyDisclosureReceiptInclusion`、`verifyZhixuDescriptorDocument`、`verifyZhixuAttestation`）及 Store wire 类型与常量。
- `@zhixu-store/client/store-admin`：`createStoreAdminClient`、`StoreAdminClient`、`StoreAdminError`，经 HTTP 调用 `/admin/store/*` 写入已签名的秩序/背书/策略/供应商档案与 KYB 记录。
- `@zhixu-store/client/compliance`：`assembleComplianceBundle`、`verifyComplianceBundle`、`signDisclosureRequest`、`requestSignedDisclosure`、`getSupplierOnboardingState`、`buildOnboardingUrl`、`openOnboardingFlow`、`DisclosureScope`、`COMPLIANCE_ANCHOR_ABI`。
- `@zhixu-store/client/typed-data`：透传导出 `@zhixu-store/contract` 的全部 `UVPZhixuRegistry/1` EIP-712 builders、Merkle/UID/规范化哈希与 `uvp.zhixuDescriptor.v1` 解析校验函数。

## 单源边界

- Store wire DTO、运行时解码器、`StoreReadContractError`、`UVPZhixuRegistry/1` EIP-712 与 `ZhixuDescriptor` 校验单源归 `@zhixu-store/contract`。
- 纯链上字段类型与合约 ABI（`COMPLIANCE_ANCHOR_ABI`、`IDENTITY_REGISTRY_ABI`）单向引用 `@uvp-eth/chain-read-contract` 与 `@uvp-eth/protocol-bindings`。

## 验证

```bash
pnpm --filter @zhixu-store/client run typecheck
pnpm --filter @zhixu-store/client run build
pnpm --filter @zhixu-store/client run test:unit
```
