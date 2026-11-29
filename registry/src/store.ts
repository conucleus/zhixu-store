// Storage contract for the zhixu registry: append-only ZhixuRecord, SupplierProfileRecord, SupplierKybAttestationRecord, VisibilityPolicyRecord, and DisclosureReceiptRecord.

import type {
  DisclosureReceiptRecord,
  DisclosureReceiptRecordInput,
  ListDisclosureReceiptsQuery,
  ListLatestSupplierKybAttestationsQuery,
  ListLatestSupplierProfilesQuery,
  ListSupplierKybAttestationsQuery,
  ListSupplierProfileHistoryQuery,
  ListUnanchoredDisclosureReceiptsQuery,
  MarkDisclosureReceiptsAnchoredInput,
  SignedSupplierKybAttestationRecordInput,
  SignedSupplierProfileRecordInput,
  SignedVisibilityPolicyRecordInput,
  SignedZhixuRecordInput,
  SupplierKybAttestationRecord,
  SupplierProfileLookupKey,
  SupplierProfileRecord,
  VisibilityPolicyLookupKey,
  VisibilityPolicyRecord,
  ZhixuRecord,
  ZhixuRecordKey
} from "./types.js";

export interface ZhixuRegistryStore {
  registerZhixuRecord(input: SignedZhixuRecordInput): Promise<ZhixuRecord>;
  getZhixuRecord(key: ZhixuRecordKey): Promise<ZhixuRecord | undefined>;
  registerSupplierProfile(input: SignedSupplierProfileRecordInput): Promise<SupplierProfileRecord>;
  getLatestSupplierProfile(key: SupplierProfileLookupKey): Promise<SupplierProfileRecord | undefined>;
  listLatestSupplierProfiles(query: ListLatestSupplierProfilesQuery): Promise<readonly SupplierProfileRecord[]>;
  listSupplierProfileHistory(query: ListSupplierProfileHistoryQuery): Promise<readonly SupplierProfileRecord[]>;
  registerSupplierKybAttestation(
    input: SignedSupplierKybAttestationRecordInput
  ): Promise<SupplierKybAttestationRecord>;
  listSupplierKybAttestations(
    query: ListSupplierKybAttestationsQuery
  ): Promise<readonly SupplierKybAttestationRecord[]>;
  listLatestSupplierKybAttestations(
    query: ListLatestSupplierKybAttestationsQuery
  ): Promise<readonly SupplierKybAttestationRecord[]>;
  registerVisibilityPolicy(input: SignedVisibilityPolicyRecordInput): Promise<VisibilityPolicyRecord>;
  getLatestVisibilityPolicy(key: VisibilityPolicyLookupKey): Promise<VisibilityPolicyRecord | undefined>;
  recordDisclosureReceipt(input: DisclosureReceiptRecordInput): Promise<DisclosureReceiptRecord>;
  listDisclosureReceiptsByTarget(
    query: ListDisclosureReceiptsQuery
  ): Promise<readonly DisclosureReceiptRecord[]>;
  listUnanchoredDisclosureReceipts(
    query: ListUnanchoredDisclosureReceiptsQuery
  ): Promise<readonly DisclosureReceiptRecord[]>;
  markReceiptsAnchored(input: MarkDisclosureReceiptsAnchoredInput): Promise<number>;
}
