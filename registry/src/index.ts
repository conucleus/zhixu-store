// Library entrypoint: append-only ZhixuRecord, ZhixuAttestationRecord, SupplierProfileRecord,
// SupplierKybAttestationRecord, VisibilityPolicyRecord, and DisclosureReceiptRecord store;
// no HTTP/UI, no identity registry, and no Dock topology/attestation.

export * from "./types.js";
export * from "./errors.js";
export {
  REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS,
  REGISTRY_DEFAULT_QUERY_LIMIT,
  REGISTRY_MAX_QUERY_LIMIT,
  validateVisibilityPolicyRecordInput,
  type ValidatedVisibilityPolicyRecordInput
} from "./canonical.js";
export {
  createViemEip1271Verifier,
  isContractRevertError,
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
