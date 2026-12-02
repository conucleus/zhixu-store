// Compliance entry for @zhixu-store/client: UI-free supplier onboarding,
// signed disclosure requests, two-layer compliance bundle assembly/verification,
// and on-chain UVPComplianceAnchor ABI single-sourced in @uvp-eth/protocol-bindings.

export * from "./onboarding.js";
export * from "./disclosure.js";
export * from "./bundle.js";
export { DISCLOSURE_SCOPES, type DisclosureScope } from "@zhixu-store/contract";
export {
  COMPLIANCE_ANCHOR_ABI,
  COMPLIANCE_ANCHOR_CONTRACT_NAME,
} from "@uvp-eth/protocol-bindings";
