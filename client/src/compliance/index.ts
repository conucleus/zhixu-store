// Compliance entry for @zhixu-store/client: federated store helpers, orthogonal
// two-layer supplier onboarding & KYB trust readers, signed disclosure requests,
// pluggable fail-closed compliance bundle assembly/verification, client-side
// multi-store compliance proof pack assembly, and on-chain UVPComplianceAnchor
// ABI single-sourced in @uvp-eth/protocol-bindings.

export type {
  FederatedStoreError,
  FederatedStoreOperation,
  FederatedStoresInput,
} from "./federated-stores.js";
export * from "./onboarding.js";
export * from "./disclosure.js";
export * from "./delegation.js";
export * from "./bundle.js";
export { DISCLOSURE_SCOPES, type DisclosureScope } from "@zhixu-store/contract";
export { COMPLIANCE_ANCHOR_ABI } from "@uvp-eth/protocol-bindings";
