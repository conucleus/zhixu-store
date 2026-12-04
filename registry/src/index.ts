// Library entrypoint: append-only ZhixuRecord, ZhixuAttestationRecord, SupplierProfileRecord, SupplierKybAttestationRecord, VisibilityPolicyRecord, and DisclosureReceiptRecord store; no HTTP/UI, no identity registry, and no Dock topology/attestation.

export * from "./types.js";
export * from "./errors.js";
export * from "./canonical.js";
export {
  EIP1271_ABI,
  EIP1271_MAGIC_VALUE,
  assertDisclosureRequestSignature,
  assertSupplierKybAttestationRecordSignature,
  assertSupplierProfileRecordSignature,
  assertVisibilityPolicyRecordSignature,
  assertZhixuAttestationSignature,
  assertZhixuRecordSignature,
  createViemEip1271Verifier,
  verifyDisclosureRequestSignature,
  type Eip1271SignatureVerifier,
  type SignatureVerifyOptions,
  type VerifiedDisclosureRequest
} from "./verify.js";
export * from "./postgres/migrate.js";
export { PostgresZhixuRegistryStore } from "./postgres/store.js";
export type {
  PostgresZhixuRegistryStoreOptions,
  RecordDisclosureReceiptOptions,
  RegisterVisibilityPolicyOptions
} from "./postgres/store.js";
