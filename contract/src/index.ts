// Public surface of @zhixu-store/contract: private `/admin/store/*` wire
// contract (header, signed admin wire inputs, admin response DTOs, and runtime
// decoders). Public federated Store specifications live in @uvp-eth/store-spec.

export {
  ZHIXU_ADMIN_TOKEN_HEADER,
  type SignedSupplierKybAttestationRecordWireInput,
  type SignedSupplierProfileRecordWireInput,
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
} from "./store-wire.js";
export {
  decodeStoreAdminSupplierKybAttestationRecordResponse,
  decodeStoreAdminSupplierProfileRecordResponse,
  decodeStoreAdminVisibilityPolicyRecordResponse,
  decodeStoreAdminZhixuAttestationRecordResponse,
  decodeStoreAdminZhixuRecordResponse,
} from "./decode.js";
