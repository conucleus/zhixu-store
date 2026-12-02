# zhixu-store

独立仓形态的 Zhixu Store 契约、数据登记层与只读/披露薄服务。本仓单向引用姊妹仓 `../uvp-eth` 中的纯链上基础包（`@uvp-eth/canonical-json`、`@uvp-eth/protocol-bindings`、`@uvp-eth/chain-read-contract`、`@uvp-eth/service-runtime`、`@uvp-eth/uvp-client/chain-read`），固定上游基线见 [uvp-eth.commit](./uvp-eth.commit)。身份绑定归链上 `UVPIdentityRegistry`，本仓不登记身份声明。

本仓承载六类只追加的签名登记记录（服务商 KYB + 秩序 KYZ）：

- `ZhixuRecord`：带整数版本号的秩序自述与描述符锚点（`chainId`/`planId`/`planHash`/`version`/`displayName`/`regions`/`categories`/`capabilities`/`descriptorUri`/`descriptorHash`）+ `registeredBy` 签名；
- `ZhixuAttestationRecord`：秩序 KYZ 背书摘要，锚定 `descriptorHash`（`attesterSid`/`attesterName`/`level`/`status`/`attestedAt`/`expiresAt`/`proofHash`/`proofUri`）+ `attesterAccount` 签名；
- `SupplierProfileRecord`：服务商自述档案（含 `visibility: public | private`）+ `registeredBy` 签名；
- `SupplierKybAttestationRecord`：Registrar 服务商 KYB 背书摘要 + `registrarAccount` 签名；
- `VisibilityPolicyRecord`：秩序跨阶段可见性策略 + `registeredBy` 签名；
- `DisclosureReceiptRecord`：私密披露留痕回执（含盲化 Merkle 锚定字段）+ `viewerAccount` 签名。

## 包结构

- `contract/`：`@zhixu-store/contract` —— 浏览器安全的 Store 契约单源：`UVPZhixuRegistry/1` EIP-712 签名规范、盲化披露 Merkle、`uvp.zhixuDescriptor.v1` 解析校验，以及 `/store/*` HTTP wire DTO 与解码器（详见 [contract/README.md](./contract/README.md)）；
- `registry/`：`@zhixu-store/registry` —— 纯库数据登记层，写时验签、append-only Postgres store 与单基线 schema 迁移（详见 [registry/README.md](./registry/README.md)）；
- `service/`：`@zhixu-store/service` —— 只读 HTTP 路由、隐私披露留痕与批量 Merkle 锚定 keeper，独占 registry 数据库并经 HTTP 读链上事实（详见 [service/README.md](./service/README.md)）；
- `client/`：`@zhixu-store/client` —— 浏览器安全的 Store 客户端、离线/轻 RPC 验真器、服务商入驻与签名披露辅助函数（详见 [client/README.md](./client/README.md)）；
- `ui/`：`@zhixu-store/ui` —— 浏览器安全的无样式中性 React UI 原语组件（详见 [ui/README.md](./ui/README.md)）。

边界与不做事项见 [STORE-CHARTER.md](./STORE-CHARTER.md)。

## 开发与验证

先确保姊妹仓 `../uvp-eth` 已执行 `pnpm install`，再在本仓根目录运行：

```bash
pnpm install
pnpm check
pnpm build
pnpm test:unit
pnpm test    # 含 Postgres 集成测试；未设 ZHIXU_REGISTRY_POSTGRES_TEST_URL 时自动起临时 Docker Postgres
```

Postgres 测试地址可用 `ZHIXU_REGISTRY_POSTGRES_TEST_URL` 覆盖；每次测试创建独立 schema 并在结束时删除。
