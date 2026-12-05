# @zhixu-store/ui

浏览器安全的无样式中性 React UI 原语包，承载正交两层服务商入驻门禁、钱包签名披露授权弹窗、合规证明包展示器与披露回执表。面向真实业务用户设计默认文案（主视图无协议/合约术语与原始十六进制标识，诊断标识、哈希、地址、MIME 类型与错误码折叠在 `Technical details` `<details>` 区域）。

## 边界

- 零行业词汇：中性结构由本包承载，行业展示语义通过 `@uvp-eth/store-client/compliance` 产出的 `ComplianceBundle.presentation` 注入，并在展示层以 `data-uvp-unverified-labels="true"` 明确区分未签名展示标签与已验真协议标识。
- 零样式框架锁定：仅输出语义 `data-uvp-*` 属性与可选 `className`。
- 契约单源：Store wire DTO 与 `DisclosureScope` 单源归 `@uvp-eth/store-spec`；Layer 1 链上注册状态（`SupplierOnboardingState`）单源归 `@uvp-eth/uvp-client/core`；联邦 KYB 信任状态、合规 bundle 与验真结果类型单源归 `@uvp-eth/store-client`；托管入驻 URL/弹窗辅助函数（`buildOnboardingUrl`、`openOnboardingFlow`）来自 `@zhixu-store/client`。

## 组件

- `SupplierStatusGate`：正交两层入驻门禁 —— Layer 1 严格执行纯 2 态链上注册（`SupplierOnboardingState`: `"unregistered" | "registered"`，未注册账号优先阻断且绝不继承陈旧 `kybTrustState`）；可选 Layer 2 接收联邦多商店 `kybTrustState`（`"trusted" | "untrusted" | "unknown"`），先核验其 `chainId` / `sid` / `account` 与当前已注册身份一致（不一致则忽略），按 `requireTrustedKyb`（默认 `false`）决定是否拦截（当 `requireTrustedKyb={true}` 且 `kybTrustState` 缺失或不匹配时按 `"unknown"` fail-closed 阻断），存在 `storeErrors` 时提示部分数据源暂不可用并将明细折叠进技术详情。
- `DisclosureConsentModal`：钱包签名留痕确认弹窗与查阅目的采集，仅支持 `"profile"` 与 `"disclosure_receipts"` 两种 `DisclosureScope`。
- `CompliancePackViewer`：原始 `StoreComplianceProofPack` 与 `ComplianceBundle` 双模式合规证明包展示器。仅采信调用方显式传入且 `computedPackHash === packHash` 匹配的 `verification` prop（绝不静默采信 `bundle.verification` 自声明 JSON 快照，切包陈旧校验一律按未验真处理）；整包未通过验真时禁止展示 `trusted`、`Registered` 与 `Active`；逐条凭据消费 `attestationVerdictsByUid` 精确区分 `active` / `revoked` / `superseded` / `expired` / `not_yet_effective` / `untrusted_ca` / `invalid` / `unverified`；为未签名的 `bundle.presentation` 文案标注 `data-uvp-unverified-labels="true"`；呈现单证三态 fail-closed 核验（`matched` / `mismatch` / `unverified_no_content`）及多商店聚合披露回执区（复用 `DisclosureReceiptsTable`）。
- `DisclosureReceiptsTable`：披露留痕回执表，展示查阅方/披露对象摘要、范围、目的、按 `receiptId` 大小写无关映射的公共记录与验真状态（仅当回执验真 `valid` 且无错误时才允许渲染 `data-uvp-anchored="true"`；支持 `anchoredAtByReceiptId` 与 `anchorer`，仅采信正安全整数时间戳）、折叠技术详情与导出动作。

## 验证

```bash
pnpm --filter @zhixu-store/ui run typecheck
pnpm --filter @zhixu-store/ui run build
pnpm --filter @zhixu-store/ui run test
```
