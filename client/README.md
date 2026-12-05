# @zhixu-store/client

浏览器安全的 Zhixu Store 客户端包（零 Node API）：承载 `/store/*` 只读与策略镜像写 HTTP 客户端、离线/轻 RPC 验真器、正交两层服务商入驻与联邦多商店 KYB 信任读取、签名披露辅助函数、可插拔单证校验器的合规打包/验真与客户端多商店一键拼包，以及 Store EIP-712 / descriptor 透传入口。

## 入口

- `@zhixu-store/client`：汇总导出 `/store-read`、`/store-admin`、`/compliance`、`/typed-data`。
- `@zhixu-store/client/store-read`：`createStoreReadClient`、`StoreReadError`、离线与轻 RPC 验真器（`verifyComplianceProofPack`、`verifyDisclosureReceiptInclusion`、`verifyEntityDelegation`、`verifySupplierProfile`、`verifySupplierKybAttestation`、`verifyZhixuAttestation`）及 Store wire 类型与常量。`verifyComplianceProofPack` 强制证明包结构与 Dock 图连通/唯一性闭包、Light-RPC 链 ID（`expectedChainId` / `getChainId()`）、`planFinalized`、`effectiveStageSupplier` + `stageSignalState`、`getSignal.submittedAt`、`DockLink.toConsent`/`boundAt` 与回执 `accountOf(viewerSid)` 核验，并输出正面信任、逐凭据权威判定（`attestationVerdictsByUid`）与逐回执验真字段（`trustedCaChecked`、`trustedPlanIds`、`trustedParticipantSids`、`disclosureReceiptVerificationsById`）。
- `@zhixu-store/client/store-admin`：`createStoreAdminClient`、`StoreAdminClient`、`StoreAdminError`，经 HTTP 调用 `/admin/store/*` 写入已签名的秩序/背书/策略/供应商档案与 KYB 记录。
- `@zhixu-store/client/compliance`：
  - 正交两层入驻与信任：`getSupplierOnboardingState`（仅读 `UVPIdentityRegistry.supplierOf(account)` 返回纯 2 态 `"unregistered" | "registered"`）、`getSupplierKybTrustState`（并发查询联邦多商店，按 `attestationUid` 去重与共享同 CA `version <=` 撤销覆盖语义返回 `"trusted" | "untrusted" | "unknown"` 及 `storeErrors`）、`buildOnboardingUrl`、`openOnboardingFlow`。
  - 签名披露与主体委派：`signDisclosureRequest`、`requestSignedDisclosure`、`signEntityDelegation`、`DisclosureScope`、`COMPLIANCE_ANCHOR_ABI`。
  - 合规拼包与 Fail-Closed 验真：`FilePayloadVerifier`、`rawKeccak256FilePayloadVerifier`、`complianceDocumentContentKey`、`assembleComplianceBundle`、`verifyComplianceBundle`（不轻信 JSON 预存布尔值，严格校验布尔返回与重复指纹键，对无实际字节的单证标记 `"unverified_no_content"`，按 `requireFileContents` 严格失败）、`assembleMultiStoreComplianceBundle`（零服务端依赖：经链读客户端单趟 BFS 采集订单/DockLink/指纹骨架并显式返回 `truncated`/`truncationReasons`，合并静态默认 `supplierBindings` 与动态分配，按 `<= 100` 分片并发聚合多商店资料并在合并前逐条密码学验签过滤与 fail-closed 保留最早撤销，计算 `packHash` 并输出标准 `ComplianceBundle`）。
- `@zhixu-store/client/typed-data`：透传导出 `@zhixu-store/contract` 的 `UVPZhixuRegistry/1` EIP-712 builders、Merkle/UID/规范化哈希与 `uvp.zhixuDescriptor.v1` 解析校验函数（零 Dock 语义）。

## 单源边界

- Store wire DTO、运行时解码器、`StoreReadContractError`、`MAX_DISCLOSURE_TTL_SECONDS`、`parseIsoTimestamp`、`hashCanonicalJson`、`isBytes32Hex`、`UVPZhixuRegistry/1` EIP-712 与 `ZhixuDescriptor` 校验单源归 `@zhixu-store/contract`。
- 纯链上字段类型、数值常量与合约 ABI（`MAX_UINT256`、`COMPLIANCE_ANCHOR_ABI`、`IDENTITY_REGISTRY_ABI`、`STATE_MACHINE_ABI`、`DOCK_CONTROLLER_ABI`）单向引用 `@uvp-eth/chain-read-contract` 与 `@uvp-eth/protocol-bindings`。

## 验证

```bash
pnpm --filter @zhixu-store/client run typecheck
pnpm --filter @zhixu-store/client run build
pnpm --filter @zhixu-store/client run test:unit
```
