# @zhixu-store/client

浏览器安全的 `zhixu-store` 私有管理写客户端（零 Node API）。

开源联邦 Store 读/策略镜像写客户端、托管 Portal 弹窗/跳转（`openStorePortalFlow`）、离线与 Light-RPC 验真器、联邦多商店 KYB 信任读取、签名披露/委派、客户端多商店合规拼包与 Store EIP-712 typed-data 入口均单源归 `@uvp-eth/store-client` / `@uvp-eth/store-spec`；Layer 1 链上注册读取单源归 `@uvp-eth/uvp-client/core`。本包不保留已迁出开源能力的兼容 re-export。

## 入口

- `@zhixu-store/client` / `@zhixu-store/client/store-admin`：`createStoreAdminClient`、`StoreAdminClient`、`StoreAdminError`，经 HTTP 调用 `/admin/store/*` 写入已签名的秩序/背书/策略/供应商档案与 KYB 记录。

## 单源边界

- 公开 Store 规范、错误类（`StoreReadContractError`）与 `SignedVisibilityPolicyRecordWireInput` 单向引用 `@uvp-eth/store-spec`。
- 私有 `/admin/store/*` wire DTO 与解码器单向引用 `@zhixu-store/contract`。

## 验证

```bash
pnpm --filter @zhixu-store/client run typecheck
pnpm --filter @zhixu-store/client run build
pnpm --filter @zhixu-store/client run test:unit
```
