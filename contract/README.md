# @zhixu-store/contract

浏览器安全的 Zhixu Store 契约单源包（无 Node/Postgres/HTTP 运行时依赖）。

## 模块与职责

- `src/registry.ts`：`UVPZhixuRegistry/1` EIP-712 领域与 7 类签名类型（含离线委派 `EntityDelegation`）字段表/规范化与 typed-data 构造（零 Dock 语义的 `VisibilityPolicyRule`、`DISCLOSURE_SCOPES = ["profile", "disclosure_receipts"]`、`MAX_DISCLOSURE_TTL_SECONDS = 3_600`）、背书/委派 UID 与盲化披露 Merkle、ISO-8601 UTC 日历校验与解析单源（`parseIsoTimestamp`、`parseIsoUtcTimestampSeconds`、`normalizeIsoUtcTimestamp`）、`EIP1271_ABI` / `EIP1271_MAGIC_VALUE`，以及从 `@uvp-eth/protocol-bindings` 单向透传的 `hashCanonicalJson`。
- `src/zhixu-descriptor.ts`：`uvp.zhixuDescriptor.v1` 内容哈希与密码学解析校验（`stageId`/`signalId` 推导单向复用 `@uvp-eth/protocol-bindings`）。
- `src/store-wire.ts`：`/store/*` 与 `/admin/store/*` HTTP 接口全部 `Store*` wire DTO（含公开可见性策略读/写 DTO `StoreVisibilityPolicyResponse` / `StoreAdminVisibilityPolicyRecordResponse`、`StoreDisclosureReceipt.anchorer`，以及客户端多商店组装的 `StoreComplianceProofPack` / `StoreComplianceProofPlan` 单源结构）、`UVP_DISCLOSURE_REQUEST_HEADER`、`ZHIXU_ADMIN_TOKEN_HEADER`、`COMPLIANCE_PROOF_PACK_SCHEMA_VERSION` 与 `encodeDisclosureRequestHeader`；纯链上嵌套字段与状态词表（`ChainSupplierOnChainStatus = "active" | "unknown"`）单向引用 `@uvp-eth/chain-read-contract`。
- `src/decode.ts` 与 `src/errors.ts`：全部 `/store/*` 与 `/admin/store/*` 响应与披露令牌运行时解码器（含 `decodeStoreVisibilityPolicyResponse`、`decodeStoreComplianceProofPack`）及 `StoreReadContractError`。

## 验证

```bash
pnpm --filter @zhixu-store/contract run typecheck
pnpm --filter @zhixu-store/contract run build
pnpm --filter @zhixu-store/contract run test
```
