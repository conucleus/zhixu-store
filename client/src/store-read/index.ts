// Store-read entry for @zhixu-store/client: typed HTTP client for `/store/*`
// endpoints plus offline/light-RPC verifiers for compliance proof packs,
// disclosure receipts, supplier profiles, and KYB/KYZ attestations. Store wire
// DTOs and decoders are single-sourced in @zhixu-store/contract.

export * from "./client.js";
export {
  verifyComplianceProofPack,
  verifyDisclosureReceiptInclusion,
  verifySupplierKybAttestation,
  verifySupplierProfile,
  verifyZhixuAttestation,
  type AttestationVerificationResult,
  type ChainFactsReader,
  type ComplianceAnchorReader,
  type ComplianceAttestationVerdict,
  type ComplianceProofPackVerificationResult,
  type DisclosureReceiptVerificationResult,
  type SupplierKybAttestationVerificationResult,
  type SupplierProfileVerificationResult,
  type VerifyChainFactsOptions,
  type VerifyComplianceOptions,
  type VerifySupplierKybAttestationInput,
  type VerifySupplierProfileInput,
  type VerifyZhixuAttestationInput,
  type ZhixuAttestationVerificationResult,
} from "./verify.js";
