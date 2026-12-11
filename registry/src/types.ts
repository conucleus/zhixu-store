// Zhixu registry DTOs: append-only ZhixuRecord, ZhixuAttestationRecord, SupplierProfileRecord,
// SupplierKybAttestationRecord, VisibilityPolicyRecord, and DisclosureReceiptRecord.
// Input DTO shapes are single-sourced in @uvp-eth/store-spec; persisted records carry
// canonical lowercase Hex/Address fields.

import type {
  AttestationStatus,
  DisclosureScope,
  SignedVisibilityPolicyRecordWireInput,
  SupplierKybAttestationRecordTypedDataInput,
  SupplierProfileEntityType,
  SupplierProfileRecordTypedDataInput,
  SupplierProfileVisibility,
  VisibilityPolicyRecordTypedDataInput,
  VisibilityPolicyRule,
  ZhixuAttestationRecordTypedDataInput,
  ZhixuRecordTypedDataInput
} from "@uvp-eth/store-spec";
import type { Address, Hex } from "viem";

export interface ZhixuRecordLookupKey {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
  readonly registeredBy?: string;
}

export type ZhixuRecordFields = ZhixuRecordTypedDataInput;
export type SignedZhixuRecordInput = ZhixuRecordFields & {
  readonly signature: string;
};

export interface ZhixuRecord {
  readonly chainId: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly version: number;
  readonly displayName: string;
  readonly regions: readonly string[];
  readonly categories: readonly string[];
  readonly capabilities: readonly string[];
  readonly descriptorUri?: string;
  readonly descriptorHash: Hex;
  readonly registeredBy: Address;
  readonly signature: Hex;
  readonly createdAt: string;
}

export interface ListLatestZhixuRecordsQuery {
  readonly chainId: number;
  readonly planIds?: readonly string[];
  readonly registeredBy?: string;
  readonly registeredByByPlanKey?: ReadonlyMap<string, string>;
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly limit?: number;
}

export type ZhixuAttestationRecordFields = Omit<ZhixuAttestationRecordTypedDataInput, "status"> & {
  readonly status: AttestationStatus;
};
export type SignedZhixuAttestationRecordInput = ZhixuAttestationRecordFields & {
  readonly signature: string;
};

export interface ZhixuAttestationRecord {
  readonly chainId: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly descriptorHash: Hex;
  readonly version: number;
  readonly attesterSid: Hex;
  readonly attesterName: string;
  readonly level: string;
  readonly status: AttestationStatus;
  readonly attestedAt: string;
  readonly expiresAt?: string;
  readonly proofHash: Hex;
  readonly proofUri?: string;
  readonly attesterAccount: Address;
  readonly signature: Hex;
  readonly createdAt: string;
}

export interface ListZhixuAttestationsQuery {
  readonly chainId: number;
  readonly planId?: string;
  readonly planIds?: readonly string[];
  readonly planHash?: string;
  readonly attesterAccounts?: readonly string[];
  readonly asOf?: string;
  readonly latestPerPair?: boolean;
  readonly limit?: number;
}

export interface SupplierProfileLookupKey {
  readonly chainId: number;
  readonly sid: string;
  readonly registeredBy?: string;
}

export type SupplierProfileRecordFields = Omit<
  SupplierProfileRecordTypedDataInput,
  "entityType" | "visibility"
> & {
  readonly entityType: SupplierProfileEntityType;
  readonly visibility?: SupplierProfileVisibility;
};
export type SignedSupplierProfileRecordInput = SupplierProfileRecordFields & {
  readonly signature: string;
};

export interface SupplierProfileRecord {
  readonly chainId: number;
  readonly sid: Hex;
  readonly version: number;
  readonly entityType: SupplierProfileEntityType;
  readonly displayName: string;
  readonly regions: readonly string[];
  readonly categories: readonly string[];
  readonly capabilities: readonly string[];
  readonly ownerSid: Hex;
  readonly codeAuditUri?: string;
  readonly metadataUri?: string;
  readonly visibility: SupplierProfileVisibility;
  readonly registeredBy: Address;
  readonly signature: Hex;
  readonly createdAt: string;
}

export interface ListLatestSupplierProfilesQuery {
  readonly chainId: number;
  readonly sids?: readonly string[];
  readonly registeredBy?: string;
  readonly registeredByBySid?: ReadonlyMap<string, string>;
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly visibility?: SupplierProfileVisibility;
  readonly limit?: number;
}

export interface ListStoreSupplierSidsQuery {
  readonly chainId: number;
  readonly afterSid?: string;
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly visibility?: SupplierProfileVisibility;
  readonly limit?: number;
}

export interface StoreSupplierSidsPage {
  readonly sids: readonly Hex[];
  readonly hasMore: boolean;
  readonly nextCursor?: Hex;
}

export type SupplierKybAttestationRecordFields = Omit<
  SupplierKybAttestationRecordTypedDataInput,
  "status"
> & {
  readonly status: AttestationStatus;
};
export type SignedSupplierKybAttestationRecordInput = SupplierKybAttestationRecordFields & {
  readonly signature: string;
};

export interface SupplierKybAttestationRecord {
  readonly chainId: number;
  readonly sid: Hex;
  readonly version: number;
  readonly registrarSid: Hex;
  readonly registrarName: string;
  readonly level: string;
  readonly status: AttestationStatus;
  readonly attestedAt: string;
  readonly expiresAt?: string;
  readonly proofHash: Hex;
  readonly proofUri?: string;
  readonly registrarAccount: Address;
  readonly signature: Hex;
  readonly createdAt: string;
}

export interface ListSupplierKybAttestationsQuery {
  readonly chainId: number;
  readonly sid?: string;
  readonly sids?: readonly string[];
  readonly registrarAccounts?: readonly string[];
  readonly latestPerPair?: boolean;
  readonly limit?: number;
}

export interface VisibilityPolicyLookupKey {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
  readonly registeredBy: string;
}

export type VisibilityPolicyRecordFields = VisibilityPolicyRecordTypedDataInput;
export type SignedVisibilityPolicyRecordInput = SignedVisibilityPolicyRecordWireInput;

export interface VisibilityPolicyRecord {
  readonly chainId: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly version: number;
  readonly rules: readonly VisibilityPolicyRule[];
  readonly rulesJson: string;
  readonly registeredBy: Address;
  readonly signature: Hex;
  readonly createdAt: string;
}

export interface DisclosureReceiptRecordInput {
  readonly chainId: number;
  readonly viewerAccount: string;
  readonly viewerSid: string;
  readonly targetSid?: string;
  readonly disclosedSids?: readonly string[];
  readonly planId?: string;
  readonly orderId?: string;
  readonly scope: DisclosureScope;
  readonly purpose: string;
  readonly disclosedHash: string;
  readonly salt: string;
  readonly nonce: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly viewerSignature: string;
  readonly policyVersion?: number;
  readonly asOfBlock?: string;
  readonly commitmentTxHash?: string;
}

export interface DisclosureReceiptRecord {
  readonly receiptId: Hex;
  readonly chainId: number;
  readonly viewerAccount: Address;
  readonly viewerSid: Hex;
  readonly targetSid: Hex;
  readonly disclosedSids: readonly Hex[];
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly scope: DisclosureScope;
  readonly purpose: string;
  readonly disclosedHash: Hex;
  readonly salt: Hex;
  readonly nonce: Hex;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly viewerSignature: Hex;
  readonly policyVersion?: number;
  readonly asOfBlock?: string;
  readonly commitmentTxHash?: Hex;
  readonly anchorRoot?: Hex;
  readonly anchorer?: Address;
  readonly anchorTxHash?: Hex;
  readonly merkleProof?: readonly Hex[];
  readonly createdAt: string;
}

export interface ListDisclosureReceiptsQuery {
  readonly chainId: number;
  readonly targetSid: string;
  readonly limit?: number;
}

export interface ListUnanchoredDisclosureReceiptsQuery {
  readonly chainId: number;
  readonly limit?: number;
}

export interface AnchoredDisclosureReceiptProof {
  readonly receiptId: string;
  readonly merkleProof: readonly string[];
}

export interface MarkDisclosureReceiptsAnchoredInput {
  readonly chainId: number;
  readonly anchorRoot: string;
  readonly anchorer: string;
  readonly anchorTxHash?: string;
  readonly entries: readonly AnchoredDisclosureReceiptProof[];
}

export interface PendingDisclosureAnchorBatch {
  readonly anchorRoot: Hex;
  readonly pendingTxHash?: Hex;
  readonly receipts: readonly DisclosureReceiptRecord[];
}

export interface MarkDisclosureReceiptsPendingAnchorInput {
  readonly chainId: number;
  readonly anchorRoot: string;
  readonly receiptIds: readonly string[];
}

export interface RecordPendingAnchorTxHashInput {
  readonly chainId: number;
  readonly anchorRoot: string;
  readonly txHash: string;
}
