# @zhixu-store/service

非用户面的 Store 只读、可见性策略镜像、隐私披露留痕与批量锚定薄服务（见 [../STORE-CHARTER.md](../STORE-CHARTER.md)）。

## 定位与边界

- **承载职责**：供应商档案 / KYB 富集与单单可见性裁剪、秩序自述 / KYZ 目录读取、发布方签名的 `VisibilityPolicyRecord` 公开读取与自助镜像写入、私密披露审计回执读写，以及未锚定披露回执的批量 Merkle 锚定（持久化 `anchorer`）。
- **独占资源**：`ZHIXU_REGISTRY_DATABASE_URL` 对应的 `@zhixu-store/registry` 数据库读写访问权。
- **单向依赖**：链上事实全部通过 `@uvp-eth/uvp-client/chain-read` 窄查询接口（`/chain/suppliers`、`/chain/plans`、`/chain/orders`、`/chain/compliance-anchor/*`、`/chain/sync-state`）经 HTTP 读取（单列表参数按 ≤ 100 分片、有界并发度 4；`/chain/compliance-anchor/revocations` 双列表查询按 ≤ 50 对分片以兼容默认 8 KB Nginx 反代请求行上限，并循环消费 `nextCursor` 游标分页）；可选 `UVP_RPC_URL` 仅用于只读合约视图调用（EIP-1271 验签与可选 `stageViewDelegate`）；公开 Store 协议/发现/挑战/wire DTO 单源在 `@uvp-eth/store-spec`，私有管理鉴权头（`ZHIXU_ADMIN_TOKEN_HEADER`）与管理写 DTO 单源在 `@zhixu-store/contract`。未过滤的批量 KYB/KYZ 查询触及 `LIMIT 1000` 时自动按实体二分递归重查，单个实体自身超限时 fail-closed 返回 `503 registry_attestation_limit_exceeded`。

## HTTP 路由

- `GET /healthz`
- `GET /.well-known/uvp-store`（返回 `@uvp-eth/store-spec` `StoreDiscoveryDocument`：`chainIds`、可选 `complianceAnchorAddress`、可选 `portalUrl` 与 `capabilities`）
- `GET /store/suppliers`（未传 `?sids=` 时目录读取锚定本店本地已登记 Profile/KYB 的 SID 列表，按字典序支持 `?limit=` / `?cursor=` keyset 分页并返回 `nextCursor` / `hasMore`，传入 `?region=`/`?category=`/`?capability=` 时将过滤下推至 SQL 分页查询以避免空页，本店空目录时返回空列表；支持 `?sids=`、`?registrars=`、`?region=`、`?category=`、`?capability=`、`?planId=&orderId=`、`?minBlock=`；所有 GET CSV 列表参数上限为 100 项；触发链上披露承诺门禁时返回 403 及结构化 `challenge`）
- `GET /store/suppliers/:sid`（支持 `?registrars=`（上限 100 项）、`?planId=&orderId=`、`?minBlock=`；`public` Profile 免签名返回，私密主体或缺 Profile 时 fail-closed 并落库披露回执；触发链上披露承诺门禁时返回 403 及结构化 `challenge`）
- `GET /store/suppliers/:sid/disclosure-receipts`（需主体本人签名 `DisclosureRequest`）
- `GET /store/plans`（支持 `?planIds=`、`?publishers=`、`?attesters=`、`?attestedOnly=`、`?asOf=`、`?region=`、`?category=`、`?capability=`、`?limit=`、`?cursor=`、`?minBlock=`，按 `planId` keyset 分页并返回 `hasMore` / `nextCursor`；所有 GET CSV 列表参数上限为 100 项；未传 `?attesters=` 时返回库内全部合法签名 KYZ）
- `GET /store/plans/:planId`（支持 `?attesters=`（上限 100 项）、`?asOf=`、`?minBlock=`）
- `GET /store/plans/:planId/visibility-policy`（公开读取链上计划当前发布方的最新 `VisibilityPolicyRecord`，仅匹配 `plan.publisher` 签名记录）
- `POST /store/visibility-policies`（免 admin token 自助跨店镜像写入，强制 `Content-Type: application/json`；前置校验顺序：① `@zhixu-store/registry` 单源同步字段/规则/签名格式校验（未通过直接 400，不触发链读）→ ② 链读确认已 finalize 计划及 `chainId`/`planHash`/`publisher` 匹配 → ③ 版本严格单调递增与单键 64 版本上限只读预检（不通过直接 409，不触发 EIP-1271）→ ④ EIP-712/EIP-1271 验签与事务锁内原子复检落库）
- `POST /admin/store/zhixu-records`
- `POST /admin/store/zhixu-attestations`
- `POST /admin/store/visibility-policies`
- `POST /admin/store/supplier-profiles`
- `POST /admin/store/supplier-kyb-attestations`

## 环境变量

完整示例见 [.env.example](./.env.example)：

- `ZHIXU_REGISTRY_DATABASE_URL`（必填）：Postgres DSN（`postgres://` 或 `postgresql://`）。
- `CHAIN_SERVICES_READ_URL`（必填）：`uvp-chain-services` 绝对 `http(s)` 读地址；非 `local` 环境下非 loopback 地址强制 `https`。
- `ZHIXU_STORE_RUNTIME_ENV`（默认 `local`，当 `ZHIXU_STORE_HOST` 非 loopback 时必填）：`local | remote`。
- `ZHIXU_STORE_HOST`（默认 `127.0.0.1`）、`ZHIXU_STORE_PORT`（默认 `8789`）。
- `ZHIXU_STORE_PORTAL_URL`（可选）：托管 Store Portal 绝对 `http(s)` 地址；配置后会随 `GET /.well-known/uvp-store` 的 `portalUrl` 暴露。
- `ZHIXU_STORE_ADMIN_TOKEN_HASHES`（可选，非 `local` 或非 loopback 监听地址启用管理写入时必填）：逗号分隔的 64 位十六进制 SHA-256 哈希；用于校验 `Authorization: Bearer <token>` 或 `x-zhixu-admin-token`，未配置时管理写接口 fail-closed 返回 `403`；所有 `POST` 路由均强制要求 `Content-Type: application/json`。
- `ZHIXU_STORE_CORS_ALLOWED_ORIGINS`（可选）：逗号分隔的允许 Origin 列表。
- `ZHIXU_STORE_TRUSTED_PROXY_IPS`（可选）：逗号分隔的可信反向代理 IP 列表（仅匹配来源才采信 `X-Forwarded-For`）。
- `ZHIXU_STORE_MIGRATIONS_AUTO_RUN`（默认 `false`）：启动时是否自动执行 `@zhixu-store/registry` 迁移。
- `UVP_CHAIN_ID`（可选）：链 ID（未设置时按需经 `/chain/sync-state` 解析；在 `anchor-keeper` 中显式设置时会与 RPC `eth_chainId` 对拍）。
- `UVP_RPC_URL`（可选，`anchor-keeper` CLI 必填）：配置后自动启用只读 EIP-1271 验签与链上 `stageViewDelegate` 委托检查。
- `UVP_COMPLIANCE_ANCHOR_ADDRESS`（可选，地址不可为零地址；配置后会随 `GET /.well-known/uvp-store` 与 403 `challenge.anchorAddress` 暴露；`anchor-keeper` CLI 必填）、`ZHIXU_ANCHORER_PRIVATE_KEY`（`anchor-keeper` CLI 必填）：批量锚定披露回执 Merkle root 到 `UVPComplianceAnchor` 并将 `anchorer` 落库。

## 运行与验证

```bash
pnpm --filter @zhixu-store/service run typecheck
pnpm --filter @zhixu-store/service run build
pnpm --filter @zhixu-store/service run test:unit
pnpm --filter @zhixu-store/service run test:integration
pnpm --filter @zhixu-store/service run anchor-keeper -- --once
```

`test:integration` 需要 Postgres；未设 `ZHIXU_REGISTRY_POSTGRES_TEST_URL` 时经 `../scripts/with-postgres.sh` 自动拉起临时 Docker `postgres:16-alpine` 容器并在结束后清理。
