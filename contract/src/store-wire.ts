// Private `/admin/store/*` HTTP write wire contract for zhixu-store: admin
// auth header, signed admin record wire inputs, and admin response schemas/DTOs.
// Public Store types, enums, and schemas are imported unidirectionally from
// @uvp-eth/store-spec.

import { Type, type Static, type TSchema } from "@sinclair/typebox";
import {
  AddressSchema,
  AttestationStatusSchema,
  Bytes32Schema,
  HexSignatureSchema,
  NonBlankStringSchema,
  PositiveSafeIntSchema,
  StoreVisibilityPolicyRecordSchema,
  SupplierProfileEntityTypeSchema,
  SupplierProfileVisibilitySchema,
  type DeepReadonly,
  type StoreVisibilityPolicyRecord,
  type SupplierKybAttestationRecordTypedDataInput,
  type SupplierProfileRecordTypedDataInput,
  type ZhixuAttestationRecordTypedDataInput,
  type ZhixuRecordTypedDataInput,
} from "@uvp-eth/store-spec";

export const ZHIXU_ADMIN_TOKEN_HEADER = "x-zhixu-admin-token" as const;

const ref = <T>(schema: TSchema) => Type.Unsafe<T>(schema);

export interface SignedZhixuRecordWireInput extends ZhixuRecordTypedDataInput {
  readonly signature: string;
}

export interface SignedZhixuAttestationRecordWireInput
  extends ZhixuAttestationRecordTypedDataInput {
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

export type StoreAdminVisibilityPolicyRecord = StoreVisibilityPolicyRecord;

export const StoreAdminVisibilityPolicyRecordResponseSchema = Type.Object(
  {
    record: ref<StoreAdminVisibilityPolicyRecord>(StoreVisibilityPolicyRecordSchema),
  },
  { additionalProperties: false },
);
export type StoreAdminVisibilityPolicyRecordResponse = DeepReadonly<
  Static<typeof StoreAdminVisibilityPolicyRecordResponseSchema>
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
