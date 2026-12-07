# @zhixu-store/registry

非用户面数据登记层：承载 append-only 的
`ZhixuRecord`、`ZhixuAttestationRecord`、`SupplierProfileRecord`、
`SupplierKybAttestationRecord`、`VisibilityPolicyRecord` 与
`DisclosureReceiptRecord`。保持无 UI、无 HTTP server、只追加、写时验签、不存证件原件、不做主观评分，不做第二身份登记，也不登记 Dock 拓扑或 Dock 背书。

## 边界

- 写时验签：签名覆盖全部登记字段（EIP-712 domain `UVPZhixuRegistry/1` + `chainId`，单源在 `@uvp-eth/store-spec`）：
  - `ZhixuRecord` 由 `registeredBy` 签名（唯一键 `(chainId, planId, planHash, registeredBy, version)`）；
  - `ZhixuAttestationRecord` 由 `attesterAccount` 签名，锚定 `descriptorHash`（唯一键 `(chainId, planId, planHash, attesterAccount, version)`）；
  - `SupplierProfileRecord` 由 `registeredBy` 签名（唯一键 `(chainId, sid, registeredBy, version)`，`visibility` 默认 `"private"`）；
  - `SupplierKybAttestationRecord` 由 `registrarAccount` 签名（唯一键 `(chainId, sid, registrarAccount, version)`）；
  - `VisibilityPolicyRecord` 由 `registeredBy` 签名（唯一键 `(chainId, planId, planHash, registeredBy, version)`）；
  - `DisclosureReceiptRecord` 由 `viewerAccount` 签名（唯一键 `(chainId, viewerAccount, nonce)`）。
- `recordDisclosureReceipt(input, { verifiedRequest })` 默认强制验签（`scope` 仅限 `"profile" | "disclosure_receipts"`）；仅当调用方传入由 `verifyDisclosureRequestSignature()` 产出的、且全部签名字段完全匹配的不可伪造 `VerifiedDisclosureRequest` 凭证时跳过重复验签。`markReceiptsAnchored(input)` 拒绝零值或重复 `receiptId`，持久化写入 `anchor_root`、非零 `anchorer`、可选 `anchor_tx_hash` 与 `merkle_proof_json`（数据库层带列联动与非零 `anchorer` CHECK 约束）。
- `registerVisibilityPolicy(input, options?)` 复用单源同步校验 `validateVisibilityPolicyRecordInput(input)`，所有写入均通过事务级 `pg_advisory_xact_lock` 串行化；支持可选防刷护栏（`requireMonotonicVersion` 强制 `version > currentMaxVersion`，`maxVersionsPerKey` 限制同一 `(chainId, planId, planHash, registeredBy)` 版本总数，常量默认值 `REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS = 64`），启用护栏时在 EIP-1271 验签前执行轻量只读版本预检，并在事务锁内权威复检，超限或版本非严格递增时抛 `RegistryEntryConflictError`。
- `listStoreSupplierSids({ chainId, afterSid?, limit? })` 与分页接口 `listStoreSupplierSidsPage({ chainId, afterSid?, limit? })` 合并去重并按字典序返回本库 `zhixu_registry_supplier_profiles` 与 `zhixu_registry_supplier_kyb_attestations` 中的 SID 列表（支持基于 `afterSid` 的 keyset 游标分页，`listStoreSupplierSidsPage` 附带 `hasMore` 与 `nextCursor`）。
- 只追加：重复键抛 `RegistryEntryConflictError`；无 update/delete 路径；输入 DTO、EIP-712 规范化与 ISO-8601 UTC 校验单源复用 `@uvp-eth/store-spec`，持久化输出记录携带规范小写 `Hex` / `Address` 字段。
- 单基线迁移：`migrations/0001_schema.sql`。

## 验证

```bash
pnpm --filter @zhixu-store/registry run typecheck
pnpm --filter @zhixu-store/registry run build
pnpm --filter @zhixu-store/registry run test:unit
pnpm --filter @zhixu-store/registry run test
```

`test` 需要 Postgres；未设 `ZHIXU_REGISTRY_POSTGRES_TEST_URL` 时经 `../scripts/with-postgres.sh` 自动拉起临时 Docker `postgres:16-alpine` 容器并在结束后清理。
