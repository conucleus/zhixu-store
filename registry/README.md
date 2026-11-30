# zhixu-registry

非用户面数据登记层（ARCHITECTURE.md §2.3/§4）：承载 append-only 的
`ZhixuRecord`（zhixu 自述）、`SupplierProfileRecord`（Supplier 档案，含 `visibility: public | private`）、
`SupplierKybAttestationRecord`（Registrar KYB 背书摘要）与 `VisibilityPolicyRecord`（秩序跨阶段可见性策略）。保持无 UI、无 HTTP server、
只追加、写时验签、不存证件原件、不做主观评分，也不做第二身份登记。

## 边界

- 写时验签：签名覆盖全部登记字段（EIP-712 domain `UVPZhixuRegistry/1` + `chainId`）：
  - `ZhixuRecord` 由 `registeredBy` 签名（唯一键 `(chainId, planId, planHash, registeredBy)`）；
  - `SupplierProfileRecord` 由 `registeredBy` 签名（唯一键 `(chainId, sid, registeredBy, version)`，`visibility` 默认 `"private"`）；
  - `SupplierKybAttestationRecord` 由 `registrarAccount` 签名（唯一键 `(chainId, sid, registrarAccount, version)`）；
  - `VisibilityPolicyRecord` 由 `registeredBy` 签名（唯一键 `(chainId, planId, planHash, registeredBy, version)`）。
- 只存自述、背书摘要与 opaque refs：`descriptorUri/hash`、`codeAuditUri`、`metadataUri`、
  `proofHash`/`proofUri` 原样登记，不解析、不验证真伪；不存身份声明与 KYC/KYB 证件原件。
- 只追加：重复键抛 `RegistryEntryConflictError`；无 update/delete 路径。
- 有界 payload：文本字段最多 2048 UTF-8 bytes；超界在写入前抛 `RegistryValidationError`
  （`registry_input_invalid`），schema 同时用 `octet_length` CHECK 兜底。
- 读取只返回登记内容、原始签名者与 `signature`；不做主观评分、排序或推荐。
- 库形态：无 UI、无 HTTP server；应用或 backend 直接 import。

## 包入口

- `@uvp-eth/zhixu-registry`：根入口（Node/backend）。类型、验签、
  `ZhixuRegistryStore` 接口、Postgres store 与 migrations。
- EIP-712 domain/types 单源在 `@uvp-eth/protocol-bindings`
  （`UVPZhixuRegistry/1`、`ZhixuRecord`/`SupplierProfileRecord`/`SupplierKybAttestationRecord`/
  `VisibilityPolicyRecord`/`ViewerAuth` 字段表与 type hash、typed-data 构造与字段规范化）；
  registry 不提供 `/eip712` 子路径，client/apps 直接从 protocol-bindings 构造待签名消息。

```ts
import {
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildZhixuRecordTypedData
} from "@uvp-eth/protocol-bindings";

const typedData = buildZhixuRecordTypedData(fields);
const signature = await account.signTypedData(typedData);
```

## 包内容

- `src/types.ts`：`ZhixuRecord`、`SupplierProfileRecord`、`SupplierKybAttestationRecord` 及写入/查询 DTO。
- `src/canonical.ts`：registry 输入/键规范化包装（字段规则单源在
  protocol-bindings）、文本长度上限与签名格式校验。
- `src/verify.ts`：写时验签（EOA ECDSA + 可选 EIP-1271 `createViemEip1271Verifier`，失败抛 `RegistrySignatureError`）。
- `src/store.ts`：`ZhixuRegistryStore` 接口。
- `src/postgres/store.ts`：Postgres 实现（注入 `pg.Pool`），INSERT 前验签。
- `src/postgres/migrate.ts` + `migrations/`：按连接当前 `search_path` 应用 schema。
- `tests/registry.test.ts`：注册/读取、非法签名、版本冲突、按条件检索与历史 `asOf` 过滤。

## 签名写入

写入通过 `ZhixuRegistryStore`，签名先于写入校验：

- `registerZhixuRecord({ ...fields, signature })`：按 `registeredBy` 验 EIP-712 签名后 INSERT。
- `registerSupplierProfile({ ...fields, signature })`：按 `registeredBy` 验 EIP-712 签名后 INSERT。
- `registerSupplierKybAttestation({ ...fields, signature })`：按 `registrarAccount` 验 EIP-712 签名后 INSERT。
- `registerVisibilityPolicy({ ...fields, signature })`：按 `registeredBy` 验 EIP-712 签名后 INSERT；`getLatestVisibilityPolicy` 返回最新版本。

签名不符或不可解析抛 `RegistrySignatureError`（`registry_signature_invalid`），不落库；
重复键抛 `RegistryEntryConflictError`。

## 用法

```ts
import { Pool } from "pg";
import {
  PostgresZhixuRegistryStore,
  runRegistryMigrations
} from "@uvp-eth/zhixu-registry";
import { buildZhixuRecordTypedData } from "@uvp-eth/protocol-bindings";

const pool = new Pool({ connectionString });
await runRegistryMigrations(pool);
const registry = new PostgresZhixuRegistryStore({ pool });

const fields = { chainId, planId, planHash, descriptorUri, registeredBy: wallet };
const signature = await account.signTypedData(buildZhixuRecordTypedData(fields));
const record = await registry.registerZhixuRecord({ ...fields, signature });
const readBack = await registry.getZhixuRecord({
  chainId,
  planId,
  planHash,
  registeredBy: wallet
});
console.log(record.registeredBy, readBack?.signature);
```

## 验证

```bash
pnpm --filter @uvp-eth/zhixu-registry run typecheck
pnpm --filter @uvp-eth/zhixu-registry run build
pnpm --filter @uvp-eth/zhixu-registry run test
```

测试需要 Postgres；`test` 默认用本机 tmpfs
`postgres://postgres:test@127.0.0.1:55432/postgres`，可用
`ZHIXU_REGISTRY_POSTGRES_TEST_URL` 覆盖。测试每次建独立 schema 并在结束时删除。
