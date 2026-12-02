# @zhixu-store/ui

浏览器安全的无样式中性 React UI 原语包，承载服务商入驻门禁、钱包签名披露授权弹窗、合规证明包展示器与披露回执表。

## 边界

- 零行业词汇：协议与中性结构由本包承载，行业展示语义通过 `@zhixu-store/client/compliance` 产出的 `ComplianceBundle.presentation` 注入。
- 零样式框架锁定：仅输出语义 `data-uvp-*` 属性与可选 `className`。
- Store wire 类型单源归 `@zhixu-store/contract`；入驻 URL/弹窗、bundle 与验真结果类型单源归 `@zhixu-store/client`。

## 组件

- `SupplierStatusGate`：按允许的 `SupplierOnboardingStatus` 放行子节点或渲染 5 态提示与托管商店入驻入口。
- `DisclosureConsentModal`：钱包签名留痕确认弹窗与 `purpose` 选择/输入。
- `CompliancePackViewer`：原始 `StoreComplianceProofPack` 与 `ComplianceBundle` 双模式合规证明包展示器。
- `DisclosureReceiptsTable`：披露留痕回执表，展示查阅方/披露对象、链上锚定状态、验真徽章与导出动作。

## 验证

```bash
pnpm --filter @zhixu-store/ui run typecheck
pnpm --filter @zhixu-store/ui run build
pnpm --filter @zhixu-store/ui run test:unit
```
