# @zhixu-store/ui

浏览器安全的无样式中性 React UI 原语包，承载正交两层服务商入驻门禁、钱包签名披露授权弹窗、合规证明包展示器与披露回执表。面向真实业务用户设计默认文案（主视图无协议/合约术语，诊断标识、哈希、地址与错误码折叠在 `Technical details` `<details>` 区域）。

## 边界

- 零行业词汇：中性结构由本包承载，行业展示语义通过 `@zhixu-store/client/compliance` 产出的 `ComplianceBundle.presentation` 注入。
- 零样式框架锁定：仅输出语义 `data-uvp-*` 属性与可选 `className`。
- 契约单源：Store wire DTO 与 `DisclosureScope` 单源归 `@zhixu-store/contract`；正交两层入驻与联邦信任状态、URL/弹窗辅助函数、合规 bundle 与验真结果类型单源归 `@zhixu-store/client`。

## 组件

- `SupplierStatusGate`：正交两层入驻门禁 —— Layer 1 适配纯 2 态链上注册（`SupplierOnboardingState`: `"unregistered" | "registered"`，注册即放行、无 `pending`/`suspended`/`revoked` 门禁）；可选 Layer 2 接收联邦多商店 `kybTrustState`（`"trusted" | "untrusted" | "unknown"`），先核验其 `chainId` / `sid` / `account` 与当前身份一致（不一致则忽略），按 `requireTrustedKyb`（默认 `false`）决定是否拦截（当 `requireTrustedKyb={true}` 且 `kybTrustState` 缺失或不匹配时按 `"unknown"` fail-closed 阻断），存在 `storeErrors` 时提示部分数据源暂不可用并将明细折叠进技术详情。
- `DisclosureConsentModal`：钱包签名留痕确认弹窗与查阅目的采集，仅支持 `"profile"` 与 `"disclosure_receipts"` 两种 `DisclosureScope`。
- `CompliancePackViewer`：原始 `StoreComplianceProofPack` 与 `ComplianceBundle` 双模式合规证明包展示器。仅采信调用方显式传入的 `verification` prop，绝不静默采信 `bundle.verification` 自声明 JSON 快照（对外部导入 bundle 必须先调用 `verifyComplianceBundle` 再传入验真结果）；呈现链上事实核验状态（`chainFactsVerified`）、基于正面可信集合（`trustedCaChecked`、`trustedPlanIds`、`trustedParticipantSids`）的规则/模板认证区与参与方信任态、单证三态 fail-closed 核验（`matched` / `mismatch` / `unverified_no_content`，绝不将未提供文件的单证展示为已核验）及多商店聚合披露回执区（`disclosureReceipts[]` 复用 `DisclosureReceiptsTable` 并透传 `disclosureReceiptVerificationsById` 与 `disclosureReceiptAnchoredAtById`）。
- `DisclosureReceiptsTable`：披露留痕回执表，展示查阅方/披露对象摘要、范围、目的、按 `receiptId` 大小写无关映射的链上锚定状态（支持 `anchoredAtByReceiptId` 与 `anchorer`，仅采信正安全整数时间戳）、fail-closed 锚定与验真徽章、折叠技术详情与导出动作。

## 验证

```bash
pnpm --filter @zhixu-store/ui run typecheck
pnpm --filter @zhixu-store/ui run build
pnpm --filter @zhixu-store/ui run test
```
