// Neutral HTTP wire contract for zhixu-store `/store/*` and `/admin/store/*`
// endpoints: the single owner of Store-enriched projection schemas/DTOs,
// disclosure request headers, admin write response DTOs, and compliance proof
// packs. Pure on-chain field types are imported unidirectionally from
// @uvp-eth/chain-read-contract.

import { Type, type Static, type TSchema } from "@sinclair/typebox";
import type {
  ChainOnChainPlan,
  ChainOrderDockLink,
  ChainProvenance,
  ChainReadMeta,
  ChainSupplierOnChainStatus,
} from "@uvp-eth/chain-read-contract";
import type { Address, Hex } from "viem";
import {
  ATTESTATION_STATUSES,
  DISCLOSURE_SCOPES,
  MAX_EIP1271_SIGNATURE_BYTES,
  SUPPLIER_PROFILE_ENTITY_TYPES,
  SUPPLIER_PROFILE_VISIBILITIES,
  type AttestationStatus,
  type DisclosureScope,
  type SupplierKybAttestationRecordTypedDataInput,
  type SupplierProfileEntityType,
  type SupplierProfileRecordTypedDataInput,
  type SupplierProfileVisibility,
  type VisibilityPolicyRecordTypedDataInput,
  type ZhixuAttestationRecordTypedDataInput,
  type ZhixuRecordTypedDataInput,
} from "./registry.js";

export type DeepReadonly<T> = T extends readonly (infer U)[]
  ? readonly DeepReadonly<U>[]
  : T extends Record<string, unknown>
    ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
    : T;

export const UVP_DISCLOSURE_REQUEST_HEADER = "x-uvp-disclosure-request" as const;
export const ZHIXU_ADMIN_TOKEN_HEADER = "x-zhixu-admin-token" as const;
export const COMPLIANCE_PROOF_PACK_SCHEMA_VERSION = "uvp.complianceProofPack.v1" as const;

const SUPPLIER_ON_CHAIN_STATUSES: readonly ChainSupplierOnChainStatus[] = [
  "active",
  "unknown",
];
const COMPLIANCE_PROOF_ORDER_RELATIONS = ["root", "linked"] as const;

const literalUnion = <T extends string>(values: readonly T[]) =>
  Type.Unsafe<T>(Type.Union(values.map((v) => Type.Literal(v))));

const ref = <T>(schema: TSchema) => Type.Unsafe<T>(schema);

const Bytes32Schema = Type.Unsafe<Hex>(Type.String({ pattern: "^0x[0-9a-fA-F]{64}$" }));
const NonZeroBytes32Schema = Type.Unsafe<Hex>(
  Type.String({ pattern: "^0x(?!0{64}$)[0-9a-fA-F]{64}$" }),
);
const AddressSchema = Type.Unsafe<Address>(Type.String({ pattern: "^0x[0-9a-fA-F]{40}$" }));
const NonZeroAddressSchema = Type.Unsafe<Address>(
  Type.String({ pattern: "^0x(?!0{40}$)[0-9a-fA-F]{40}$" }),
);
const EvenHexBytesSchema = Type.Unsafe<Hex>(
  Type.String({ pattern: "^0x(?:[0-9a-fA-F]{2})*$" }),
);
const HexSignatureSchema = Type.Unsafe<Hex>(
  Type.String({
    pattern: "^0x(?:[0-9a-fA-F]{2})+$",
    maxLength: 2 + MAX_EIP1271_SIGNATURE_BYTES * 2,
  }),
);
const NonBlankStringSchema = Type.String({ pattern: "\\S" });
const DecimalStringSchema = Type.String({ pattern: "^[0-9]+$" });
const PositiveSafeIntSchema = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER });

const ChainProvenanceSchema = Type.Unsafe<ChainProvenance>(Type.Unknown());
const ChainOrderDockLinkSchema = Type.Unsafe<ChainOrderDockLink>(Type.Unknown());
const ChainReadMetaSchema = Type.Unsafe<ChainReadMeta>(Type.Unknown());

const SupplierProfileEntityTypeSchema = literalUnion<SupplierProfileEntityType>(
  SUPPLIER_PROFILE_ENTITY_TYPES,
);
const SupplierProfileVisibilitySchema = literalUnion<SupplierProfileVisibility>(
  SUPPLIER_PROFILE_VISIBILITIES,
);
const AttestationStatusSchema = literalUnion<AttestationStatus>(ATTESTATION_STATUSES);
const DisclosureScopeSchema = literalUnion<DisclosureScope>(DISCLOSURE_SCOPES);
const SupplierOnChainStatusSchema = literalUnion<ChainSupplierOnChainStatus>(
  SUPPLIER_ON_CHAIN_STATUSES,
);
const ComplianceProofOrderRelationSchema = literalUnion<
  (typeof COMPLIANCE_PROOF_ORDER_RELATIONS)[number]
>(COMPLIANCE_PROOF_ORDER_RELATIONS);

const StoreSupplierProfileSchema = Type.Object(
  {
    version: PositiveSafeIntSchema,
    entityType: SupplierProfileEntityTypeSchema,
    visibility: SupplierProfileVisibilitySchema,
    displayName: NonBlankStringSchema,
    regions: Type.Array(Type.String()),
    categories: Type.Array(Type.String()),
    capabilities: Type.Array(Type.String()),
    ownerSid: Type.Optional(NonZeroBytes32Schema),
    codeAuditUri: Type.Optional(Type.String()),
    metadataUri: Type.Optional(Type.String()),
    registeredBy: AddressSchema,
    signature: HexSignatureSchema,
    createdAt: NonBlankStringSchema,
  },
  { additionalProperties: false },
);
export interface StoreSupplierProfile
  extends DeepReadonly<Static<typeof StoreSupplierProfileSchema>> {}

const StoreSupplierKybAttestationSchema = Type.Object(
  {
    attestationUid: Bytes32Schema,
    version: PositiveSafeIntSchema,
    registrarSid: Type.Optional(Bytes32Schema),
    registrarAccount: AddressSchema,
    onChainRevokedAt: Type.Optional(DecimalStringSchema),
    registrarName: NonBlankStringSchema,
    level: NonBlankStringSchema,
    status: AttestationStatusSchema,
    attestedAt: NonBlankStringSchema,
    expiresAt: Type.Optional(Type.String()),
    proofHash: Bytes32Schema,
    proofUri: Type.Optional(Type.String()),
    signature: HexSignatureSchema,
    createdAt: NonBlankStringSchema,
  },
  { additionalProperties: false },
);
export interface StoreSupplierKybAttestation
  extends DeepReadonly<Static<typeof StoreSupplierKybAttestationSchema>> {}

export const StoreDisclosureRequestTokenSchema = Type.Object(
  {
    chainId: PositiveSafeIntSchema,
    viewer: NonZeroAddressSchema,
    targetSid: Type.Optional(Bytes32Schema),
    planId: Type.Optional(Bytes32Schema),
    orderId: Type.Optional(Bytes32Schema),
    scope: DisclosureScopeSchema,
    purpose: NonBlankStringSchema,
    nonce: NonZeroBytes32Schema,
    issuedAt: PositiveSafeIntSchema,
    expiresAt: PositiveSafeIntSchema,
    signature: HexSignatureSchema,
  },
  { additionalProperties: false },
);
export interface StoreDisclosureRequestToken
  extends DeepReadonly<Static<typeof StoreDisclosureRequestTokenSchema>> {}

export const StoreEntityDelegationSchema = Type.Object(
  {
    chainId: PositiveSafeIntSchema,
    entitySid: NonZeroBytes32Schema,
    entityAccount: NonZeroAddressSchema,
    delegateSid: NonZeroBytes32Schema,
    delegateAccount: NonZeroAddressSchema,
    planId: Type.Optional(Bytes32Schema),
    orderId: Type.Optional(Bytes32Schema),
    audience: Type.Optional(AddressSchema),
    issuedAt: PositiveSafeIntSchema,
    expiresAt: PositiveSafeIntSchema,
    nonce: NonZeroBytes32Schema,
    delegationUid: Type.Optional(NonZeroBytes32Schema),
    signature: HexSignatureSchema,
  },
  { additionalProperties: false },
);
export interface StoreEntityDelegation
  extends DeepReadonly<Static<typeof StoreEntityDelegationSchema>> {}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/u, "");
}

export function encodeDisclosureRequestHeader(token: StoreDisclosureRequestToken): string {
  const json = JSON.stringify({
    chainId: token.chainId,
    viewer: token.viewer,
    ...(token.targetSid !== undefined ? { targetSid: token.targetSid } : {}),
    ...(token.planId !== undefined ? { planId: token.planId } : {}),
    ...(token.orderId !== undefined ? { orderId: token.orderId } : {}),
    scope: token.scope,
    purpose: token.purpose,
    nonce: token.nonce,
    issuedAt: token.issuedAt,
    expiresAt: token.expiresAt,
    signature: token.signature,
  });
  return encodeBase64Url(new TextEncoder().encode(json));
}

const StoreDisclosureReceiptSchema = Type.Object(
  {
    receiptId: NonZeroBytes32Schema,
    chainId: PositiveSafeIntSchema,
    viewerAccount: NonZeroAddressSchema,
    viewerSid: NonZeroBytes32Schema,
    targetSid: Bytes32Schema,
    planId: Bytes32Schema,
    orderId: Bytes32Schema,
    scope: DisclosureScopeSchema,
    purpose: NonBlankStringSchema,
    disclosedSids: Type.Array(NonZeroBytes32Schema),
    disclosedHash: NonZeroBytes32Schema,
    salt: NonZeroBytes32Schema,
    nonce: NonZeroBytes32Schema,
    issuedAt: PositiveSafeIntSchema,
    expiresAt: PositiveSafeIntSchema,
    viewerSignature: HexSignatureSchema,
    policyVersion: Type.Optional(PositiveSafeIntSchema),
    asOfBlock: Type.Optional(DecimalStringSchema),
    commitmentTxHash: Type.Optional(NonZeroBytes32Schema),
    anchorRoot: Type.Optional(NonZeroBytes32Schema),
    anchorer: Type.Optional(NonZeroAddressSchema),
    anchorTxHash: Type.Optional(NonZeroBytes32Schema),
    merkleProof: Type.Optional(Type.Array(Bytes32Schema)),
    createdAt: NonBlankStringSchema,
  },
  { additionalProperties: false },
);
export interface StoreDisclosureReceipt
  extends DeepReadonly<Static<typeof StoreDisclosureReceiptSchema>> {}

export const StoreDisclosureReceiptsResponseSchema = Type.Object(
  {
    receipts: Type.Array(ref<StoreDisclosureReceipt>(StoreDisclosureReceiptSchema)),
    meta: Type.Optional(ChainReadMetaSchema),
  },
  { additionalProperties: false },
);
export type StoreDisclosureReceiptsResponse = DeepReadonly<
  Static<typeof StoreDisclosureReceiptsResponseSchema>
>;

const StoreSupplierProjectionSchema = Type.Object(
  {
    chainId: PositiveSafeIntSchema,
    registryAddress: Type.Optional(AddressSchema),
    sid: NonZeroBytes32Schema,
    account: Type.Optional(AddressSchema),
    onChainStatus: SupplierOnChainStatusSchema,
    registeredAt: Type.Optional(ChainProvenanceSchema),
    profile: Type.Optional(ref<StoreSupplierProfile>(StoreSupplierProfileSchema)),
    kybAttestations: Type.Array(
      ref<StoreSupplierKybAttestation>(StoreSupplierKybAttestationSchema),
    ),
  },
  { additionalProperties: false },
);
export interface StoreSupplierProjection
  extends DeepReadonly<Static<typeof StoreSupplierProjectionSchema>> {}

export const StoreSupplierResponseSchema = Type.Object(
  {
    supplier: ref<StoreSupplierProjection>(StoreSupplierProjectionSchema),
    disclosureReceipt: Type.Optional(ref<StoreDisclosureReceipt>(StoreDisclosureReceiptSchema)),
    meta: Type.Optional(ChainReadMetaSchema),
  },
  { additionalProperties: false },
);
export type StoreSupplierResponse = DeepReadonly<Static<typeof StoreSupplierResponseSchema>>;

export const StoreSuppliersResponseSchema = Type.Object(
  {
    suppliers: Type.Array(ref<StoreSupplierProjection>(StoreSupplierProjectionSchema)),
    disclosureReceipt: Type.Optional(ref<StoreDisclosureReceipt>(StoreDisclosureReceiptSchema)),
    meta: Type.Optional(ChainReadMetaSchema),
  },
  { additionalProperties: false },
);
export type StoreSuppliersResponse = DeepReadonly<Static<typeof StoreSuppliersResponseSchema>>;

const StoreZhixuDescriptorSchema = Type.Object(
  {
    version: PositiveSafeIntSchema,
    displayName: NonBlankStringSchema,
    regions: Type.Array(Type.String()),
    categories: Type.Array(Type.String()),
    capabilities: Type.Array(Type.String()),
    descriptorUri: Type.Optional(NonBlankStringSchema),
    descriptorHash: Type.Optional(Bytes32Schema),
    registeredBy: AddressSchema,
    signature: HexSignatureSchema,
    createdAt: NonBlankStringSchema,
  },
  { additionalProperties: false },
);
export interface StoreZhixuDescriptor
  extends DeepReadonly<Static<typeof StoreZhixuDescriptorSchema>> {}

const StoreZhixuAttestationSchema = Type.Object(
  {
    attestationUid: Bytes32Schema,
    version: PositiveSafeIntSchema,
    descriptorHash: Type.Optional(Bytes32Schema),
    descriptorMatchesCurrent: Type.Optional(Type.Boolean()),
    attesterSid: Type.Optional(Bytes32Schema),
    attesterAccount: AddressSchema,
    onChainRevokedAt: Type.Optional(DecimalStringSchema),
    attesterName: NonBlankStringSchema,
    level: NonBlankStringSchema,
    status: AttestationStatusSchema,
    attestedAt: NonBlankStringSchema,
    expiresAt: Type.Optional(Type.String()),
    proofHash: Bytes32Schema,
    proofUri: Type.Optional(Type.String()),
    signature: HexSignatureSchema,
    createdAt: NonBlankStringSchema,
  },
  { additionalProperties: false },
);
export interface StoreZhixuAttestation
  extends DeepReadonly<Static<typeof StoreZhixuAttestationSchema>> {}

const StoreComplianceProofPlanSchema = Type.Object(
  {
    planId: Bytes32Schema,
    planHash: Bytes32Schema,
    publisher: Type.Optional(AddressSchema),
    descriptor: Type.Optional(ref<StoreZhixuDescriptor>(StoreZhixuDescriptorSchema)),
    attestations: Type.Array(ref<StoreZhixuAttestation>(StoreZhixuAttestationSchema)),
  },
  { additionalProperties: false },
);
export interface StoreComplianceProofPlan
  extends DeepReadonly<Static<typeof StoreComplianceProofPlanSchema>> {}

const StoreComplianceProofMilestoneSchema = Type.Object(
  {
    sourceId: Bytes32Schema,
    signalId: Bytes32Schema,
    stageId: Type.Optional(Bytes32Schema),
    submitter: AddressSchema,
    payloadHash: Bytes32Schema,
    provenance: ChainProvenanceSchema,
  },
  { additionalProperties: false },
);
export interface StoreComplianceProofMilestone
  extends DeepReadonly<Static<typeof StoreComplianceProofMilestoneSchema>> {}

const StoreComplianceProofOrderSchema = Type.Object(
  {
    planId: Bytes32Schema,
    planHash: Type.Optional(Bytes32Schema),
    orderId: Bytes32Schema,
    relationToRoot: ComplianceProofOrderRelationSchema,
    registeredAt: Type.Optional(ChainProvenanceSchema),
    milestones: Type.Array(ref<StoreComplianceProofMilestone>(StoreComplianceProofMilestoneSchema)),
  },
  { additionalProperties: false },
);
export interface StoreComplianceProofOrder
  extends DeepReadonly<Static<typeof StoreComplianceProofOrderSchema>> {}

const StoreComplianceProofParticipantRoleSchema = Type.Object(
  {
    planId: Bytes32Schema,
    orderId: Bytes32Schema,
    stageId: Bytes32Schema,
  },
  { additionalProperties: false },
);
export interface StoreComplianceProofParticipantRole
  extends DeepReadonly<Static<typeof StoreComplianceProofParticipantRoleSchema>> {}

const StoreComplianceProofParticipantSchema = Type.Object(
  {
    sid: NonZeroBytes32Schema,
    account: Type.Optional(AddressSchema),
    onChainStatus: SupplierOnChainStatusSchema,
    roles: Type.Array(
      ref<StoreComplianceProofParticipantRole>(StoreComplianceProofParticipantRoleSchema),
    ),
    profile: Type.Optional(ref<StoreSupplierProfile>(StoreSupplierProfileSchema)),
    kybAttestations: Type.Array(
      ref<StoreSupplierKybAttestation>(StoreSupplierKybAttestationSchema),
    ),
  },
  { additionalProperties: false },
);
export interface StoreComplianceProofParticipant
  extends DeepReadonly<Static<typeof StoreComplianceProofParticipantSchema>> {}

const StoreComplianceProofDocumentFingerprintSchema = Type.Object(
  {
    planId: Bytes32Schema,
    orderId: Bytes32Schema,
    stageId: Bytes32Schema,
    fileKey: Type.String(),
    payload: EvenHexBytesSchema,
    updatedAt: ChainProvenanceSchema,
  },
  { additionalProperties: false },
);
export interface StoreComplianceProofDocumentFingerprint
  extends DeepReadonly<Static<typeof StoreComplianceProofDocumentFingerprintSchema>> {}

export const StoreComplianceProofPackSchema = Type.Object(
  {
    schemaVersion: Type.Literal(COMPLIANCE_PROOF_PACK_SCHEMA_VERSION),
    generatedAt: NonBlankStringSchema,
    chainId: PositiveSafeIntSchema,
    asOfBlock: Type.Optional(DecimalStringSchema),
    blockHash: Type.Optional(Bytes32Schema),
    packHash: Bytes32Schema,
    rootOrder: Type.Object(
      {
        planId: Bytes32Schema,
        orderId: Bytes32Schema,
      },
      { additionalProperties: false },
    ),
    plans: Type.Array(ref<StoreComplianceProofPlan>(StoreComplianceProofPlanSchema)),
    orders: Type.Array(ref<StoreComplianceProofOrder>(StoreComplianceProofOrderSchema)),
    dockLinks: Type.Array(ChainOrderDockLinkSchema),
    participants: Type.Array(
      ref<StoreComplianceProofParticipant>(StoreComplianceProofParticipantSchema),
    ),
    documentFingerprints: Type.Array(
      ref<StoreComplianceProofDocumentFingerprint>(StoreComplianceProofDocumentFingerprintSchema),
    ),
    disclosureReceipts: Type.Array(ref<StoreDisclosureReceipt>(StoreDisclosureReceiptSchema)),
  },
  { additionalProperties: false },
);
export interface StoreComplianceProofPack
  extends DeepReadonly<Static<typeof StoreComplianceProofPackSchema>> {}

export const StorePlanCatalogEntryExtensionsSchema = Type.Object({
  chainId: PositiveSafeIntSchema,
  descriptor: Type.Optional(ref<StoreZhixuDescriptor>(StoreZhixuDescriptorSchema)),
  attestations: Type.Array(ref<StoreZhixuAttestation>(StoreZhixuAttestationSchema)),
});

export interface StorePlanCatalogEntry extends ChainOnChainPlan {
  readonly descriptor?: StoreZhixuDescriptor;
  readonly attestations: readonly StoreZhixuAttestation[];
}

const StorePlanCatalogEntryPlaceholderSchema = Type.Unsafe<StorePlanCatalogEntry>(Type.Unknown());

export const StorePlansResponseSchema = Type.Object(
  {
    plans: Type.Array(StorePlanCatalogEntryPlaceholderSchema),
    meta: Type.Optional(ChainReadMetaSchema),
  },
  { additionalProperties: false },
);
export type StorePlansResponse = DeepReadonly<Static<typeof StorePlansResponseSchema>>;

export const StorePlanResponseSchema = Type.Object(
  {
    plan: StorePlanCatalogEntryPlaceholderSchema,
    meta: Type.Optional(ChainReadMetaSchema),
  },
  { additionalProperties: false },
);
export type StorePlanResponse = DeepReadonly<Static<typeof StorePlanResponseSchema>>;

export interface SignedZhixuRecordWireInput extends ZhixuRecordTypedDataInput {
  readonly signature: string;
}

export interface SignedZhixuAttestationRecordWireInput
  extends ZhixuAttestationRecordTypedDataInput {
  readonly signature: string;
}

export interface SignedVisibilityPolicyRecordWireInput
  extends VisibilityPolicyRecordTypedDataInput {
  readonly signature: string;
}

export interface SignedSupplierProfileRecordWireInput
  extends SupplierProfileRecordTypedDataInput {
  readonly signature: string;
}

export interface SignedSupplierKybAttestationRecordWireInput
  extends SupplierKybAttestationRecordTypedDataInput {
  readonly signature: string;
}

const StoreVisibilityPolicyRuleSchema = Type.Object(
  {
    viewerStageId: Bytes32Schema,
    targetStageIds: Type.Array(Bytes32Schema, { minItems: 1 }),
    includePrevious: Type.Optional(Type.Boolean()),
    includeHistory: Type.Optional(Type.Boolean()),
    requireOnChainCommitment: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);

const StoreAdminZhixuRecordSchema = Type.Object(
  {
    chainId: PositiveSafeIntSchema,
    planId: Bytes32Schema,
    planHash: Bytes32Schema,
    version: PositiveSafeIntSchema,
    displayName: NonBlankStringSchema,
    regions: Type.Array(Type.String()),
    categories: Type.Array(Type.String()),
    capabilities: Type.Array(Type.String()),
    descriptorUri: Type.Optional(NonBlankStringSchema),
    descriptorHash: Bytes32Schema,
    registeredBy: AddressSchema,
    signature: HexSignatureSchema,
    createdAt: NonBlankStringSchema,
  },
  { additionalProperties: false },
);
export interface StoreAdminZhixuRecord
  extends DeepReadonly<Static<typeof StoreAdminZhixuRecordSchema>> {}

export const StoreAdminZhixuRecordResponseSchema = Type.Object(
  {
    record: ref<StoreAdminZhixuRecord>(StoreAdminZhixuRecordSchema),
  },
  { additionalProperties: false },
);
export type StoreAdminZhixuRecordResponse = DeepReadonly<
  Static<typeof StoreAdminZhixuRecordResponseSchema>
>;

const StoreAdminZhixuAttestationRecordSchema = Type.Object(
  {
    chainId: PositiveSafeIntSchema,
    planId: Bytes32Schema,
    planHash: Bytes32Schema,
    descriptorHash: Bytes32Schema,
    version: PositiveSafeIntSchema,
    attesterSid: Bytes32Schema,
    attesterName: NonBlankStringSchema,
    level: NonBlankStringSchema,
    status: AttestationStatusSchema,
    attestedAt: NonBlankStringSchema,
    expiresAt: Type.Optional(Type.String()),
    proofHash: Bytes32Schema,
    proofUri: Type.Optional(Type.String()),
    attesterAccount: AddressSchema,
    signature: HexSignatureSchema,
    createdAt: NonBlankStringSchema,
  },
  { additionalProperties: false },
);
export interface StoreAdminZhixuAttestationRecord
  extends DeepReadonly<Static<typeof StoreAdminZhixuAttestationRecordSchema>> {}

export const StoreAdminZhixuAttestationRecordResponseSchema = Type.Object(
  {
    record: ref<StoreAdminZhixuAttestationRecord>(StoreAdminZhixuAttestationRecordSchema),
  },
  { additionalProperties: false },
);
export type StoreAdminZhixuAttestationRecordResponse = DeepReadonly<
  Static<typeof StoreAdminZhixuAttestationRecordResponseSchema>
>;

const StoreAdminVisibilityPolicyRecordSchema = Type.Object(
  {
    chainId: PositiveSafeIntSchema,
    planId: Bytes32Schema,
    planHash: Bytes32Schema,
    version: PositiveSafeIntSchema,
    rules: Type.Array(StoreVisibilityPolicyRuleSchema),
    rulesJson: NonBlankStringSchema,
    registeredBy: AddressSchema,
    signature: HexSignatureSchema,
    createdAt: NonBlankStringSchema,
  },
  { additionalProperties: false },
);
export interface StoreAdminVisibilityPolicyRecord
  extends DeepReadonly<Static<typeof StoreAdminVisibilityPolicyRecordSchema>> {}

export const StoreAdminVisibilityPolicyRecordResponseSchema = Type.Object(
  {
    record: ref<StoreAdminVisibilityPolicyRecord>(StoreAdminVisibilityPolicyRecordSchema),
  },
  { additionalProperties: false },
);
export type StoreAdminVisibilityPolicyRecordResponse = DeepReadonly<
  Static<typeof StoreAdminVisibilityPolicyRecordResponseSchema>
>;

export const StoreVisibilityPolicyResponseSchema = Type.Object(
  {
    policy: ref<StoreAdminVisibilityPolicyRecord>(StoreAdminVisibilityPolicyRecordSchema),
    meta: Type.Optional(ChainReadMetaSchema),
  },
  { additionalProperties: false },
);
export type StoreVisibilityPolicyResponse = DeepReadonly<
  Static<typeof StoreVisibilityPolicyResponseSchema>
>;

const StoreAdminSupplierProfileRecordSchema = Type.Object(
  {
    chainId: PositiveSafeIntSchema,
    sid: Bytes32Schema,
    version: PositiveSafeIntSchema,
    entityType: SupplierProfileEntityTypeSchema,
    displayName: NonBlankStringSchema,
    regions: Type.Array(Type.String()),
    categories: Type.Array(Type.String()),
    capabilities: Type.Array(Type.String()),
    ownerSid: Bytes32Schema,
    codeAuditUri: Type.Optional(Type.String()),
    metadataUri: Type.Optional(Type.String()),
    visibility: SupplierProfileVisibilitySchema,
    registeredBy: AddressSchema,
    signature: HexSignatureSchema,
    createdAt: NonBlankStringSchema,
  },
  { additionalProperties: false },
);
export interface StoreAdminSupplierProfileRecord
  extends DeepReadonly<Static<typeof StoreAdminSupplierProfileRecordSchema>> {}

export const StoreAdminSupplierProfileRecordResponseSchema = Type.Object(
  {
    record: ref<StoreAdminSupplierProfileRecord>(StoreAdminSupplierProfileRecordSchema),
  },
  { additionalProperties: false },
);
export type StoreAdminSupplierProfileRecordResponse = DeepReadonly<
  Static<typeof StoreAdminSupplierProfileRecordResponseSchema>
>;

const StoreAdminSupplierKybAttestationRecordSchema = Type.Object(
  {
    chainId: PositiveSafeIntSchema,
    sid: Bytes32Schema,
    version: PositiveSafeIntSchema,
    registrarSid: Bytes32Schema,
    registrarName: NonBlankStringSchema,
    level: NonBlankStringSchema,
    status: AttestationStatusSchema,
    attestedAt: NonBlankStringSchema,
    expiresAt: Type.Optional(Type.String()),
    proofHash: Bytes32Schema,
    proofUri: Type.Optional(Type.String()),
    registrarAccount: AddressSchema,
    signature: HexSignatureSchema,
    createdAt: NonBlankStringSchema,
  },
  { additionalProperties: false },
);
export interface StoreAdminSupplierKybAttestationRecord
  extends DeepReadonly<Static<typeof StoreAdminSupplierKybAttestationRecordSchema>> {}

export const StoreAdminSupplierKybAttestationRecordResponseSchema = Type.Object(
  {
    record: ref<StoreAdminSupplierKybAttestationRecord>(
      StoreAdminSupplierKybAttestationRecordSchema,
    ),
  },
  { additionalProperties: false },
);
export type StoreAdminSupplierKybAttestationRecordResponse = DeepReadonly<
  Static<typeof StoreAdminSupplierKybAttestationRecordResponseSchema>
>;
