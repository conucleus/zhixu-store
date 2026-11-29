// Zhixu registry DTOs: append-only ZhixuRecord, SupplierProfileRecord, SupplierKybAttestationRecord, VisibilityPolicyRecord, and DisclosureReceiptRecord.

import type {
  DisclosureScope,
  SupplierKybAttestationStatus,
  SupplierProfileEntityType,
  SupplierProfileVisibility,
  VisibilityDockDirection,
  VisibilityPolicyRule,
  VisibilityPolicyRuleInput
} from "@uvp-eth/protocol-bindings";

export type {
  DisclosureScope,
  SupplierKybAttestationStatus,
  SupplierProfileEntityType,
  SupplierProfileVisibility,
  VisibilityDockDirection,
  VisibilityPolicyRule,
  VisibilityPolicyRuleInput
};

export interface ZhixuRecordKey {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
  readonly registeredBy: string;
}

export interface ZhixuRecordFields extends ZhixuRecordKey {
  readonly descriptorUri?: string;
  readonly descriptorHash?: string;
  readonly schemaHash?: string;
  readonly version?: string;
}

export interface SignedZhixuRecordInput extends ZhixuRecordFields {
  readonly signature: string;
}

export interface ZhixuRecord extends ZhixuRecordFields {
  readonly signature: string;
  readonly createdAt: string;
}

export interface SupplierProfileLookupKey {
  readonly chainId: number;
  readonly sid: string;
  readonly registeredBy?: string;
}

export interface ListSupplierProfileHistoryQuery extends SupplierProfileLookupKey {
  readonly limit?: number;
}

export interface SupplierProfileRecordKey {
  readonly chainId: number;
  readonly sid: string;
  readonly registeredBy: string;
  readonly version: number;
}

export interface SupplierProfileRecordFields extends SupplierProfileRecordKey {
  readonly entityType: SupplierProfileEntityType;
  readonly displayName: string;
  readonly regions?: readonly string[];
  readonly categories?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly ownerSid?: string;
  readonly codeAuditUri?: string;
  readonly metadataUri?: string;
  readonly visibility?: SupplierProfileVisibility;
}

export interface SignedSupplierProfileRecordInput extends SupplierProfileRecordFields {
  readonly signature: string;
}

export interface SupplierProfileRecord {
  readonly chainId: number;
  readonly sid: string;
  readonly version: number;
  readonly entityType: SupplierProfileEntityType;
  readonly displayName: string;
  readonly regions: readonly string[];
  readonly categories: readonly string[];
  readonly capabilities: readonly string[];
  readonly ownerSid: string;
  readonly codeAuditUri?: string;
  readonly metadataUri?: string;
  readonly visibility: SupplierProfileVisibility;
  readonly registeredBy: string;
  readonly signature: string;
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

export interface SupplierKybAttestationRecordKey {
  readonly chainId: number;
  readonly sid: string;
  readonly registrarAccount: string;
  readonly version: number;
}

export interface SupplierKybAttestationRecordFields extends SupplierKybAttestationRecordKey {
  readonly registrarSid?: string;
  readonly registrarName: string;
  readonly level: string;
  readonly status: SupplierKybAttestationStatus;
  readonly attestedAt: string;
  readonly expiresAt?: string;
  readonly proofHash: string;
  readonly proofUri?: string;
}

export interface SignedSupplierKybAttestationRecordInput extends SupplierKybAttestationRecordFields {
  readonly signature: string;
}

export interface SupplierKybAttestationRecord {
  readonly chainId: number;
  readonly sid: string;
  readonly version: number;
  readonly registrarSid: string;
  readonly registrarName: string;
  readonly level: string;
  readonly status: SupplierKybAttestationStatus;
  readonly attestedAt: string;
  readonly expiresAt?: string;
  readonly proofHash: string;
  readonly proofUri?: string;
  readonly registrarAccount: string;
  readonly signature: string;
  readonly createdAt: string;
}

export interface ListSupplierKybAttestationsQuery {
  readonly chainId: number;
  readonly sid?: string;
  readonly sids?: readonly string[];
  readonly registrarAccount?: string;
  readonly registrarAccounts?: readonly string[];
  readonly asOf?: string;
  readonly latestPerPair?: boolean;
  readonly limit?: number;
}

export type ListLatestSupplierKybAttestationsQuery = Omit<
  ListSupplierKybAttestationsQuery,
  "latestPerPair"
>;

export interface VisibilityPolicyLookupKey {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
  readonly registeredBy: string;
}

export interface VisibilityPolicyRecordKey extends VisibilityPolicyLookupKey {
  readonly version: number;
}

export interface VisibilityPolicyRecordFields extends VisibilityPolicyRecordKey {
  readonly rules: readonly VisibilityPolicyRuleInput[];
}

export interface SignedVisibilityPolicyRecordInput extends VisibilityPolicyRecordFields {
  readonly signature: string;
}

export interface VisibilityPolicyRecord {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
  readonly version: number;
  readonly rules: readonly VisibilityPolicyRule[];
  readonly rulesJson: string;
  readonly registeredBy: string;
  readonly signature: string;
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
  readonly receiptId: string;
  readonly chainId: number;
  readonly viewerAccount: string;
  readonly viewerSid: string;
  readonly targetSid: string;
  readonly disclosedSids: readonly string[];
  readonly planId: string;
  readonly orderId: string;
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
  readonly anchorRoot?: string;
  readonly anchorTxHash?: string;
  readonly merkleProof?: readonly string[];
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
  readonly anchorTxHash: string;
  readonly entries: readonly AnchoredDisclosureReceiptProof[];
}
