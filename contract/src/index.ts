// Public surface of @zhixu-store/contract: UVPZhixuRegistry/1 EIP-712 &
// blinded Merkle primitives, uvp.zhixuDescriptor.v1 parser/validator, Store
// wire DTOs, runtime decoders, and StoreReadContractError.

export * from "./registry.js";
export * from "./zhixu-descriptor.js";
export { StoreReadContractError } from "./errors.js";
export {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  UVP_DISCLOSURE_REQUEST_HEADER,
  ZHIXU_ADMIN_TOKEN_HEADER,
  encodeDisclosureRequestHeader,
  type SignedSupplierKybAttestationRecordWireInput,
  type SignedSupplierProfileRecordWireInput,
  type SignedVisibilityPolicyRecordWireInput,
  type SignedZhixuAttestationRecordWireInput,
  type SignedZhixuRecordWireInput,
  type StoreAdminSupplierKybAttestationRecord,
  type StoreAdminSupplierKybAttestationRecordResponse,
  type StoreAdminSupplierProfileRecord,
  type StoreAdminSupplierProfileRecordResponse,
  type StoreAdminVisibilityPolicyRecord,
  type StoreAdminVisibilityPolicyRecordResponse,
  type StoreAdminZhixuAttestationRecord,
  type StoreAdminZhixuAttestationRecordResponse,
  type StoreAdminZhixuRecord,
  type StoreAdminZhixuRecordResponse,
  type StoreComplianceProofDocumentFingerprint,
  type StoreComplianceProofMilestone,
  type StoreComplianceProofOrder,
  type StoreComplianceProofPack,
  type StoreComplianceProofParticipant,
  type StoreComplianceProofParticipantRole,
  type StoreComplianceProofPlan,
  type StoreDisclosureReceipt,
  type StoreDisclosureReceiptsResponse,
  type StoreDisclosureRequestToken,
  type StoreDisclosureScope,
  type StorePlanCatalogEntry,
  type StorePlanResponse,
  type StorePlansResponse,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
  type StoreSupplierProfileVisibility,
  type StoreSupplierProjection,
  type StoreSupplierResponse,
  type StoreSuppliersResponse,
  type StoreVisibilityPolicyResponse,
  type StoreVisibilityPolicyWriteResponse,
  type StoreZhixuAttestation,
  type StoreZhixuDescriptor,
} from "./store-wire.js";
export * from "./decode.js";
