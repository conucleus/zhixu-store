# @zhixu-store/registry

非用户面数据登记层：承载 append-only 的
`ZhixuRecord`、`ZhixuAttestationRecord`、`SupplierProfileRecord`、
`SupplierKybAttestationRecord`、`VisibilityPolicyRecord` 与
`DisclosureReceiptRecord`。保持无 UI、无 HTTP server、只追加、写时验签、不存证件原件、不做主观评分，不做第二身份登记，也不登记 Dock 拓扑或 Dock 背书。

## 边界

- 写时验签：签名覆盖全部登记字段（EIP-712 domain `UVPZhixuRegistry/1` + `chainId`，单源在 `@zhixu-store/contract`）：
  - `ZhixuRecord` 由 `registeredBy` 签名（唯一键 `(chainId, planId, planHash, registeredBy, version)`）；
  - `ZhixuAttestationRecord` 由 `attesterAccount` 签名，锚定 `descriptorHash`（唯一键 `(chainId, planId, planHash, attesterAccount, version)`）；
  - `SupplierProfileRecord` 由 `registeredBy` 签名（唯一键 `(chainId, sid, registeredBy, version)`，`visibility` 默认 `"private"`）；
  - `SupplierKybAttestationRecord` 由 `registrarAccount` 签名（唯一键 `(chainId, sid, registrarAccount, version)`）；
  - `VisibilityPolicyRecord` 由 `registeredBy` 签名（唯一键 `(chainId, planId, planHash, registeredBy, version)`）；
  - `DisclosureReceiptRecord` 由 `viewerAccount` 签名（唯一键 `(chainId, viewerAccount, nonce)`）。
- `recordDisclosureReceipt(input, { verifiedRequest })` 默认强制验签；仅当调用方传入由 `verifyDisclosureRequestSignature()` 产出的、且全部签名字段完全匹配的不可伪造 `VerifiedDisclosureRequest` 凭证时跳过重复验签。
- 只追加：重复键抛 `RegistryEntryConflictError`；无 update/delete 路径。
- 单基线迁移：`migrations/0001_schema.sql`。

## 验证

```bash
pnpm --filter @zhixu-store/registry run typecheck
pnpm --filter @zhixu-store/registry run build
pnpm --filter @zhixu-store/registry run test:unit
pnpm --filter @zhixu-store/registry run test
```

`test` 需要 Postgres；未设 `ZHIXU_REGISTRY_POSTGRES_TEST_URL` 时经 `../scripts/with-postgres.sh` 自动拉起临时 Docker `postgres:16-alpine` 容器并在结束后清理。
