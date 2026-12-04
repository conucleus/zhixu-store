# zhixu-store

独立仓形态的 Zhixu Store 契约、数据登记层、只读/披露薄服务与联邦合规客户端/UI。本仓单向引用姊妹仓 `../uvp-eth` 中的纯链上基础包（`@uvp-eth/canonical-json`、`@uvp-eth/protocol-bindings`、`@uvp-eth/chain-read-contract`、`@uvp-eth/service-runtime`、`@uvp-eth/uvp-client/chain-read`），固定上游基线见 [uvp-eth.commit](./uvp-eth.commit)。

底层身份层由链上无许可、无 owner/registrar 的 `UVPIdentityRegistry` 独占（永久 1:1 `SID ↔ account`，注册即生效，无链上 `pending`/审批门禁）；本仓不做第二身份登记，只承载无许可自述、多商店联邦 CA 的 KYB/KYZ 背书摘要、零 Dock 语义的可见性策略与私密披露留痕。合规证明包采用多商店联邦与客户端拼包模式（服务端不提供 `compliance-proof-packs` 聚合接口），由客户端结合链读服务与多商店并发组装，并支持可插拔 `FilePayloadVerifier` 单证核验与 Light-RPC 链事实核验。

本仓承载六类只追加的签名登记记录（服务商 KYB + 秩序 KYZ，全链路零 Dock 语义）：

- `ZhixuRecord`：带整数版本号的秩序自述与描述符锚点（`chainId`/`planId`/`planHash`/`version`/`displayName`/`regions`/`categories`/`capabilities`/`descriptorUri`/`descriptorHash`）+ `registeredBy` 签名；
- `ZhixuAttestationRecord`：秩序 KYZ 背书摘要，锚定 `descriptorHash`（`attesterSid`/`attesterName`/`level`/`status`/`attestedAt`/`expiresAt`/`proofHash`/`proofUri`）+ `attesterAccount` 签名；
- `SupplierProfileRecord`：服务商自述档案（含 `visibility: public | private`）+ `registeredBy` 签名；
- `SupplierKybAttestationRecord`：联邦 CA 服务商 KYB 背书摘要 + `registrarAccount` 签名；
- `VisibilityPolicyRecord`：秩序跨阶段可见性策略（纯阶段规则，不含 `viaDockId`/`dockDirection` 等 Dock 字段）+ `registeredBy` 签名，支持公网发布方自助跨店镜像；
- `DisclosureReceiptRecord`：私密披露留痕回执（`scope` 仅限 `"profile" | "disclosure_receipts"`，含盲化 Merkle 锚定字段与持久化 `anchorer`）+ `viewerAccount` 签名。

## 包结构

- `contract/`：`@zhixu-store/contract` —— 浏览器安全的 Store 契约单源：`UVPZhixuRegistry/1` EIP-712 签名规范（零 Dock 语义 `VisibilityPolicyRule`、`DISCLOSURE_SCOPES = ["profile", "disclosure_receipts"]`）、盲化披露 Merkle、`uvp.zhixuDescriptor.v1` 解析校验，以及 `/store/*` HTTP wire DTO（含公开可见性策略读/写 DTO、`StoreDisclosureReceipt.anchorer`、客户端多商店 `StoreComplianceProofPack` / `StoreComplianceProofPlan` 单源结构）与解码器（详见 [contract/README.md](./contract/README.md)）；
- `registry/`：`@zhixu-store/registry` —— 纯库数据登记层，写时验签、append-only Postgres store、`registerVisibilityPolicy` 事务级版本单调递增与上限防刷护栏、`markReceiptsAnchored` 持久化 `anchorer`、`listStoreSupplierSids` 与单基线 schema 迁移（详见 [registry/README.md](./registry/README.md)）；
- `service/`：`@zhixu-store/service` —— 只读目录、公网发布方自镜像可见性策略（`POST /store/visibility-policies` 与 `GET /store/plans/:planId/visibility-policy`）、隐私披露留痕与批量 Merkle 锚定 keeper（持久化 `anchorer`，不提供服务端 `compliance-proof-packs`），独占 registry 数据库并经 HTTP 读链上事实（详见 [service/README.md](./service/README.md)）；
- `client/`：`@zhixu-store/client` —— 浏览器安全的 Store 客户端：`/store/*` 只读与策略镜像写客户端、离线与 Light-RPC 链事实核验器、正交两层服务商入驻（2 态链上注册 + 多商店联邦 KYB 信任）、签名披露、可插拔 `FilePayloadVerifier` fail-closed 验真与客户端多商店一键拼包（`assembleMultiStoreComplianceBundle`）（详见 [client/README.md](./client/README.md)）；
- `ui/`：`@zhixu-store/ui` —— 浏览器安全的无样式中性 React UI 原语组件（2 态注册 + 正交联邦 KYB 信任门禁、双 scope 披露弹窗、合规证明包展示器与披露回执表，详见 [ui/README.md](./ui/README.md)）。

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
