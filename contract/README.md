# @zhixu-store/contract

浏览器安全的 `zhixu-store` 私有 `/admin/store/*` 管理写契约包（无 Node/Postgres/HTTP 运行时依赖）。

开源联邦 Store 规范（`UVPZhixuRegistry/1` EIP-712、`uvp.zhixuDescriptor.v1`、`/.well-known/uvp-store`、403 `StoreDisclosureChallenge`、公开 `/store/*` wire DTO 与解码器、以及 `StoreReadContractError`）单源归 `@uvp-eth/store-spec`，本包不保留兼容 re-export。

## 模块与职责

- `src/store-wire.ts`：`ZHIXU_ADMIN_TOKEN_HEADER`、4 个私有管理写输入类型（`SignedZhixuRecordWireInput`、`SignedZhixuAttestationRecordWireInput`、`SignedSupplierProfileRecordWireInput`、`SignedSupplierKybAttestationRecordWireInput`），以及 5 套 `StoreAdmin*` schema/DTO（`StoreAdminZhixuRecord*`、`StoreAdminZhixuAttestationRecord*`、`StoreAdminVisibilityPolicyRecord*`、`StoreAdminSupplierProfileRecord*`、`StoreAdminSupplierKybAttestationRecord*`）；基础枚举、`StoreVisibilityPolicyRuleSchema` 与 typed-data 输入类型单向引用 `@uvp-eth/store-spec`。
- `src/decode.ts`：5 个私有 `/admin/store/*` 响应运行时解码器（`decodeStoreAdmin*RecordResponse`），校验失败抛 `@uvp-eth/store-spec` 的 `StoreReadContractError`。

## 验证

```bash
pnpm --filter @zhixu-store/contract run typecheck
pnpm --filter @zhixu-store/contract run build
pnpm --filter @zhixu-store/contract run test
```
