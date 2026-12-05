// UVPZhixuRegistry/1 EIP-712 domain、6 类签名记录字段表/规范化与 typed-data 构造、
// 背书 UID、盲化留痕 Merkle、ISO-8601 时间戳解析与 EIP-1271 读 ABI 单源；
// canonical JSON 哈希单向复用 @uvp-eth/protocol-bindings，存储/HTTP/Postgres 不进入本包。

import {
  concat,
  encodeAbiParameters,
  isAddress,
  keccak256,
  parseAbi,
  toHex,
  type Address,
  type Hex,
} from "viem";

export { hashCanonicalJson } from "@uvp-eth/protocol-bindings";

export const ZHIXU_REGISTRY_DOMAIN_NAME = "UVPZhixuRegistry";
export const ZHIXU_REGISTRY_DOMAIN_VERSION = "1";

export const ZHIXU_RECORD_PRIMARY_TYPE = "ZhixuRecord";
export const ZHIXU_ATTESTATION_RECORD_PRIMARY_TYPE = "ZhixuAttestationRecord";
export const SUPPLIER_PROFILE_RECORD_PRIMARY_TYPE = "SupplierProfileRecord";
export const SUPPLIER_KYB_ATTESTATION_RECORD_PRIMARY_TYPE = "SupplierKybAttestationRecord";
export const VISIBILITY_POLICY_RECORD_PRIMARY_TYPE = "VisibilityPolicyRecord";
export const DISCLOSURE_REQUEST_PRIMARY_TYPE = "DisclosureRequest";
export const ENTITY_DELEGATION_PRIMARY_TYPE = "EntityDelegation";

export const DISCLOSURE_SCOPES = ["profile", "disclosure_receipts"] as const;
export type DisclosureScope = (typeof DISCLOSURE_SCOPES)[number];

export const MAX_DISCLOSURE_TTL_SECONDS = 3_600;

export const SUPPLIER_PROFILE_ENTITY_TYPES = ["organization", "individual", "contract"] as const;
export type SupplierProfileEntityType = (typeof SUPPLIER_PROFILE_ENTITY_TYPES)[number];

export const SUPPLIER_PROFILE_VISIBILITIES = ["public", "private"] as const;
export type SupplierProfileVisibility = (typeof SUPPLIER_PROFILE_VISIBILITIES)[number];

export const ATTESTATION_STATUSES = ["attested", "revoked"] as const;
export type AttestationStatus = (typeof ATTESTATION_STATUSES)[number];

export const EIP1271_MAGIC_VALUE = "0x1626ba7e" as const;

export const EIP1271_ABI = parseAbi([
  "function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)",
]);

export const MAX_EIP1271_SIGNATURE_BYTES = 4096;

export function isValidHexSignature(value: unknown): value is Hex {
  return (
    typeof value === "string" &&
    /^0x(?:[0-9a-fA-F]{2})+$/.test(value) &&
    value.length <= 2 + MAX_EIP1271_SIGNATURE_BYTES * 2
  );
}

export interface VisibilityPolicyRule {
  readonly viewerStageId: Hex;
  readonly targetStageIds: readonly Hex[];
  readonly includePrevious?: boolean;
  readonly includeHistory?: boolean;
  readonly requireOnChainCommitment?: boolean;
}

export interface VisibilityPolicyRuleInput {
  readonly viewerStageId: string;
  readonly targetStageIds: readonly string[];
  readonly includePrevious?: boolean;
  readonly includeHistory?: boolean;
  readonly requireOnChainCommitment?: boolean;
}

export interface ZhixuRegistryTypedDataField {
  readonly name: string;
  readonly type: string;
}

export const ZHIXU_RECORD_TYPED_DATA_FIELDS: readonly ZhixuRegistryTypedDataField[] = [
  { name: "chainId", type: "uint256" },
  { name: "planId", type: "bytes32" },
  { name: "planHash", type: "bytes32" },
  { name: "version", type: "uint256" },
  { name: "displayName", type: "string" },
  { name: "regions", type: "string[]" },
  { name: "categories", type: "string[]" },
  { name: "capabilities", type: "string[]" },
  { name: "descriptorUri", type: "string" },
  { name: "descriptorHash", type: "bytes32" },
  { name: "registeredBy", type: "address" },
];

export const ZHIXU_ATTESTATION_RECORD_TYPED_DATA_FIELDS: readonly ZhixuRegistryTypedDataField[] = [
  { name: "chainId", type: "uint256" },
  { name: "planId", type: "bytes32" },
  { name: "planHash", type: "bytes32" },
  { name: "descriptorHash", type: "bytes32" },
  { name: "version", type: "uint256" },
  { name: "attesterSid", type: "bytes32" },
  { name: "attesterName", type: "string" },
  { name: "level", type: "string" },
  { name: "status", type: "string" },
  { name: "attestedAt", type: "string" },
  { name: "expiresAt", type: "string" },
  { name: "proofHash", type: "bytes32" },
  { name: "proofUri", type: "string" },
  { name: "attesterAccount", type: "address" },
];

export const SUPPLIER_PROFILE_RECORD_TYPED_DATA_FIELDS: readonly ZhixuRegistryTypedDataField[] = [
  { name: "chainId", type: "uint256" },
  { name: "sid", type: "bytes32" },
  { name: "version", type: "uint256" },
  { name: "entityType", type: "string" },
  { name: "displayName", type: "string" },
  { name: "regions", type: "string[]" },
  { name: "categories", type: "string[]" },
  { name: "capabilities", type: "string[]" },
  { name: "ownerSid", type: "bytes32" },
  { name: "codeAuditUri", type: "string" },
  { name: "metadataUri", type: "string" },
  { name: "visibility", type: "string" },
  { name: "registeredBy", type: "address" },
];

export const SUPPLIER_KYB_ATTESTATION_RECORD_TYPED_DATA_FIELDS: readonly ZhixuRegistryTypedDataField[] = [
  { name: "chainId", type: "uint256" },
  { name: "sid", type: "bytes32" },
  { name: "version", type: "uint256" },
  { name: "registrarSid", type: "bytes32" },
  { name: "registrarName", type: "string" },
  { name: "level", type: "string" },
  { name: "status", type: "string" },
  { name: "attestedAt", type: "string" },
  { name: "expiresAt", type: "string" },
  { name: "proofHash", type: "bytes32" },
  { name: "proofUri", type: "string" },
  { name: "registrarAccount", type: "address" },
];

export const VISIBILITY_POLICY_RECORD_TYPED_DATA_FIELDS: readonly ZhixuRegistryTypedDataField[] = [
  { name: "chainId", type: "uint256" },
  { name: "planId", type: "bytes32" },
  { name: "planHash", type: "bytes32" },
  { name: "version", type: "uint256" },
  { name: "rulesJson", type: "string" },
  { name: "registeredBy", type: "address" },
];

export const DISCLOSURE_REQUEST_TYPED_DATA_FIELDS: readonly ZhixuRegistryTypedDataField[] = [
  { name: "chainId", type: "uint256" },
  { name: "viewer", type: "address" },
  { name: "targetSid", type: "bytes32" },
  { name: "planId", type: "bytes32" },
  { name: "orderId", type: "bytes32" },
  { name: "scope", type: "string" },
  { name: "purpose", type: "string" },
  { name: "nonce", type: "bytes32" },
  { name: "issuedAt", type: "uint256" },
  { name: "expiresAt", type: "uint256" },
];

export const ENTITY_DELEGATION_TYPED_DATA_FIELDS: readonly ZhixuRegistryTypedDataField[] = [
  { name: "chainId", type: "uint256" },
  { name: "entitySid", type: "bytes32" },
  { name: "entityAccount", type: "address" },
  { name: "delegateSid", type: "bytes32" },
  { name: "delegateAccount", type: "address" },
  { name: "planId", type: "bytes32" },
  { name: "orderId", type: "bytes32" },
  { name: "audience", type: "address" },
  { name: "issuedAt", type: "uint256" },
  { name: "expiresAt", type: "uint256" },
  { name: "nonce", type: "bytes32" },
];

export interface ZhixuRegistryDomain {
  readonly name: typeof ZHIXU_REGISTRY_DOMAIN_NAME;
  readonly version: typeof ZHIXU_REGISTRY_DOMAIN_VERSION;
  readonly chainId: number;
}

export interface ZhixuRecordTypedDataInput {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
  readonly version: number;
  readonly displayName: string;
  readonly regions?: readonly string[];
  readonly categories?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly descriptorUri?: string;
  readonly descriptorHash?: string;
  readonly registeredBy: string;
}

export interface NormalizedZhixuRecordTypedDataInput {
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
}

export interface ZhixuRecordMessage extends Record<string, unknown> {
  readonly chainId: bigint;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly version: bigint;
  readonly displayName: string;
  readonly regions: readonly string[];
  readonly categories: readonly string[];
  readonly capabilities: readonly string[];
  readonly descriptorUri: string;
  readonly descriptorHash: Hex;
  readonly registeredBy: Address;
}

export interface ZhixuRecordTypedData {
  readonly domain: ZhixuRegistryDomain;
  readonly types: {
    readonly ZhixuRecord: readonly ZhixuRegistryTypedDataField[];
  };
  readonly primaryType: typeof ZHIXU_RECORD_PRIMARY_TYPE;
  readonly message: ZhixuRecordMessage;
}

export interface ZhixuAttestationRecordTypedDataInput {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
  readonly descriptorHash?: string;
  readonly version: number;
  readonly attesterSid?: string;
  readonly attesterName: string;
  readonly level: string;
  readonly status: AttestationStatus | string;
  readonly attestedAt: string;
  readonly expiresAt?: string;
  readonly proofHash: string;
  readonly proofUri?: string;
  readonly attesterAccount: string;
}

export interface NormalizedZhixuAttestationRecordTypedDataInput {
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
}

export interface ZhixuAttestationRecordMessage extends Record<string, unknown> {
  readonly chainId: bigint;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly descriptorHash: Hex;
  readonly version: bigint;
  readonly attesterSid: Hex;
  readonly attesterName: string;
  readonly level: string;
  readonly status: AttestationStatus;
  readonly attestedAt: string;
  readonly expiresAt: string;
  readonly proofHash: Hex;
  readonly proofUri: string;
  readonly attesterAccount: Address;
}

export interface ZhixuAttestationRecordTypedData {
  readonly domain: ZhixuRegistryDomain;
  readonly types: {
    readonly ZhixuAttestationRecord: readonly ZhixuRegistryTypedDataField[];
  };
  readonly primaryType: typeof ZHIXU_ATTESTATION_RECORD_PRIMARY_TYPE;
  readonly message: ZhixuAttestationRecordMessage;
}

export interface SupplierProfileRecordTypedDataInput {
  readonly chainId: number;
  readonly sid: string;
  readonly version: number;
  readonly entityType: SupplierProfileEntityType | string;
  readonly displayName: string;
  readonly regions?: readonly string[];
  readonly categories?: readonly string[];
  readonly capabilities?: readonly string[];
  readonly ownerSid?: string;
  readonly codeAuditUri?: string;
  readonly metadataUri?: string;
  readonly visibility?: SupplierProfileVisibility | string;
  readonly registeredBy: string;
}

export interface NormalizedSupplierProfileRecordTypedDataInput {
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
}

export interface SupplierProfileRecordMessage extends Record<string, unknown> {
  readonly chainId: bigint;
  readonly sid: Hex;
  readonly version: bigint;
  readonly entityType: SupplierProfileEntityType;
  readonly displayName: string;
  readonly regions: readonly string[];
  readonly categories: readonly string[];
  readonly capabilities: readonly string[];
  readonly ownerSid: Hex;
  readonly codeAuditUri: string;
  readonly metadataUri: string;
  readonly visibility: SupplierProfileVisibility;
  readonly registeredBy: Address;
}

export interface SupplierProfileRecordTypedData {
  readonly domain: ZhixuRegistryDomain;
  readonly types: {
    readonly SupplierProfileRecord: readonly ZhixuRegistryTypedDataField[];
  };
  readonly primaryType: typeof SUPPLIER_PROFILE_RECORD_PRIMARY_TYPE;
  readonly message: SupplierProfileRecordMessage;
}

export interface SupplierKybAttestationRecordTypedDataInput {
  readonly chainId: number;
  readonly sid: string;
  readonly version: number;
  readonly registrarSid?: string;
  readonly registrarName: string;
  readonly level: string;
  readonly status: AttestationStatus | string;
  readonly attestedAt: string;
  readonly expiresAt?: string;
  readonly proofHash: string;
  readonly proofUri?: string;
  readonly registrarAccount: string;
}

export interface NormalizedSupplierKybAttestationRecordTypedDataInput {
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
}

export interface SupplierKybAttestationRecordMessage extends Record<string, unknown> {
  readonly chainId: bigint;
  readonly sid: Hex;
  readonly version: bigint;
  readonly registrarSid: Hex;
  readonly registrarName: string;
  readonly level: string;
  readonly status: AttestationStatus;
  readonly attestedAt: string;
  readonly expiresAt: string;
  readonly proofHash: Hex;
  readonly proofUri: string;
  readonly registrarAccount: Address;
}

export interface SupplierKybAttestationRecordTypedData {
  readonly domain: ZhixuRegistryDomain;
  readonly types: {
    readonly SupplierKybAttestationRecord: readonly ZhixuRegistryTypedDataField[];
  };
  readonly primaryType: typeof SUPPLIER_KYB_ATTESTATION_RECORD_PRIMARY_TYPE;
  readonly message: SupplierKybAttestationRecordMessage;
}

export interface VisibilityPolicyRecordTypedDataInput {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
  readonly version: number;
  readonly rules: readonly VisibilityPolicyRuleInput[];
  readonly registeredBy: string;
}

export interface NormalizedVisibilityPolicyRecordTypedDataInput {
  readonly chainId: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly version: number;
  readonly rules: readonly VisibilityPolicyRule[];
  readonly rulesJson: string;
  readonly registeredBy: Address;
}

export interface VisibilityPolicyRecordMessage extends Record<string, unknown> {
  readonly chainId: bigint;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly version: bigint;
  readonly rulesJson: string;
  readonly registeredBy: Address;
}

export interface VisibilityPolicyRecordTypedData {
  readonly domain: ZhixuRegistryDomain;
  readonly types: {
    readonly VisibilityPolicyRecord: readonly ZhixuRegistryTypedDataField[];
  };
  readonly primaryType: typeof VISIBILITY_POLICY_RECORD_PRIMARY_TYPE;
  readonly message: VisibilityPolicyRecordMessage;
}

export interface DisclosureRequestTypedDataInput {
  readonly chainId: number;
  readonly viewer: string;
  readonly targetSid?: string;
  readonly planId?: string;
  readonly orderId?: string;
  readonly scope: DisclosureScope | string;
  readonly purpose: string;
  readonly nonce: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface NormalizedDisclosureRequestTypedDataInput {
  readonly chainId: number;
  readonly viewer: Address;
  readonly targetSid: Hex;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly scope: DisclosureScope;
  readonly purpose: string;
  readonly nonce: Hex;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface DisclosureRequestMessage extends Record<string, unknown> {
  readonly chainId: bigint;
  readonly viewer: Address;
  readonly targetSid: Hex;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly scope: DisclosureScope;
  readonly purpose: string;
  readonly nonce: Hex;
  readonly issuedAt: bigint;
  readonly expiresAt: bigint;
}

export interface DisclosureRequestTypedData {
  readonly domain: ZhixuRegistryDomain;
  readonly types: {
    readonly DisclosureRequest: readonly ZhixuRegistryTypedDataField[];
  };
  readonly primaryType: typeof DISCLOSURE_REQUEST_PRIMARY_TYPE;
  readonly message: DisclosureRequestMessage;
}

export interface EntityDelegationTypedDataInput {
  readonly chainId: number;
  readonly entitySid: string;
  readonly entityAccount: string;
  readonly delegateSid: string;
  readonly delegateAccount: string;
  readonly planId?: string;
  readonly orderId?: string;
  readonly audience?: string;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly nonce: string;
}

export interface NormalizedEntityDelegationTypedDataInput {
  readonly chainId: number;
  readonly entitySid: Hex;
  readonly entityAccount: Address;
  readonly delegateSid: Hex;
  readonly delegateAccount: Address;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly audience: Address;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly nonce: Hex;
}

export interface EntityDelegationMessage extends Record<string, unknown> {
  readonly chainId: bigint;
  readonly entitySid: Hex;
  readonly entityAccount: Address;
  readonly delegateSid: Hex;
  readonly delegateAccount: Address;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly audience: Address;
  readonly issuedAt: bigint;
  readonly expiresAt: bigint;
  readonly nonce: Hex;
}

export interface EntityDelegationTypedData {
  readonly domain: ZhixuRegistryDomain;
  readonly types: {
    readonly EntityDelegation: readonly ZhixuRegistryTypedDataField[];
  };
  readonly primaryType: typeof ENTITY_DELEGATION_PRIMARY_TYPE;
  readonly message: EntityDelegationMessage;
}

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/;
export const ZERO_BYTES32 = `0x${"0".repeat(64)}` as Hex;
export const ZERO_ADDRESS = `0x${"0".repeat(40)}` as Address;

export function buildZhixuRegistryDomain(chainId: number): ZhixuRegistryDomain {
  return {
    name: ZHIXU_REGISTRY_DOMAIN_NAME,
    version: ZHIXU_REGISTRY_DOMAIN_VERSION,
    chainId: normalizeZhixuRegistryChainId(chainId),
  };
}

export function buildZhixuRecordTypedData(input: ZhixuRecordTypedDataInput): ZhixuRecordTypedData {
  const fields = normalizeZhixuRecordTypedDataInput(input);
  return {
    domain: buildZhixuRegistryDomain(fields.chainId),
    types: { ZhixuRecord: ZHIXU_RECORD_TYPED_DATA_FIELDS },
    primaryType: ZHIXU_RECORD_PRIMARY_TYPE,
    message: {
      chainId: BigInt(fields.chainId),
      planId: fields.planId,
      planHash: fields.planHash,
      version: BigInt(fields.version),
      displayName: fields.displayName,
      regions: fields.regions,
      categories: fields.categories,
      capabilities: fields.capabilities,
      descriptorUri: fields.descriptorUri ?? "",
      descriptorHash: fields.descriptorHash,
      registeredBy: fields.registeredBy,
    },
  };
}

export function buildZhixuAttestationRecordTypedData(
  input: ZhixuAttestationRecordTypedDataInput,
): ZhixuAttestationRecordTypedData {
  const fields = normalizeZhixuAttestationRecordTypedDataInput(input);
  return {
    domain: buildZhixuRegistryDomain(fields.chainId),
    types: { ZhixuAttestationRecord: ZHIXU_ATTESTATION_RECORD_TYPED_DATA_FIELDS },
    primaryType: ZHIXU_ATTESTATION_RECORD_PRIMARY_TYPE,
    message: {
      chainId: BigInt(fields.chainId),
      planId: fields.planId,
      planHash: fields.planHash,
      descriptorHash: fields.descriptorHash,
      version: BigInt(fields.version),
      attesterSid: fields.attesterSid,
      attesterName: fields.attesterName,
      level: fields.level,
      status: fields.status,
      attestedAt: fields.attestedAt,
      expiresAt: fields.expiresAt ?? "",
      proofHash: fields.proofHash,
      proofUri: fields.proofUri ?? "",
      attesterAccount: fields.attesterAccount,
    },
  };
}

export function buildSupplierProfileRecordTypedData(
  input: SupplierProfileRecordTypedDataInput,
): SupplierProfileRecordTypedData {
  const fields = normalizeSupplierProfileRecordTypedDataInput(input);
  return {
    domain: buildZhixuRegistryDomain(fields.chainId),
    types: { SupplierProfileRecord: SUPPLIER_PROFILE_RECORD_TYPED_DATA_FIELDS },
    primaryType: SUPPLIER_PROFILE_RECORD_PRIMARY_TYPE,
    message: {
      chainId: BigInt(fields.chainId),
      sid: fields.sid,
      version: BigInt(fields.version),
      entityType: fields.entityType,
      displayName: fields.displayName,
      regions: fields.regions,
      categories: fields.categories,
      capabilities: fields.capabilities,
      ownerSid: fields.ownerSid,
      codeAuditUri: fields.codeAuditUri ?? "",
      metadataUri: fields.metadataUri ?? "",
      visibility: fields.visibility,
      registeredBy: fields.registeredBy,
    },
  };
}

export function buildSupplierKybAttestationRecordTypedData(
  input: SupplierKybAttestationRecordTypedDataInput,
): SupplierKybAttestationRecordTypedData {
  const fields = normalizeSupplierKybAttestationRecordTypedDataInput(input);
  return {
    domain: buildZhixuRegistryDomain(fields.chainId),
    types: { SupplierKybAttestationRecord: SUPPLIER_KYB_ATTESTATION_RECORD_TYPED_DATA_FIELDS },
    primaryType: SUPPLIER_KYB_ATTESTATION_RECORD_PRIMARY_TYPE,
    message: {
      chainId: BigInt(fields.chainId),
      sid: fields.sid,
      version: BigInt(fields.version),
      registrarSid: fields.registrarSid,
      registrarName: fields.registrarName,
      level: fields.level,
      status: fields.status,
      attestedAt: fields.attestedAt,
      expiresAt: fields.expiresAt ?? "",
      proofHash: fields.proofHash,
      proofUri: fields.proofUri ?? "",
      registrarAccount: fields.registrarAccount,
    },
  };
}

export function buildVisibilityPolicyRecordTypedData(
  input: VisibilityPolicyRecordTypedDataInput,
): VisibilityPolicyRecordTypedData {
  const fields = normalizeVisibilityPolicyRecordTypedDataInput(input);
  return {
    domain: buildZhixuRegistryDomain(fields.chainId),
    types: { VisibilityPolicyRecord: VISIBILITY_POLICY_RECORD_TYPED_DATA_FIELDS },
    primaryType: VISIBILITY_POLICY_RECORD_PRIMARY_TYPE,
    message: {
      chainId: BigInt(fields.chainId),
      planId: fields.planId,
      planHash: fields.planHash,
      version: BigInt(fields.version),
      rulesJson: fields.rulesJson,
      registeredBy: fields.registeredBy,
    },
  };
}

export function buildDisclosureRequestTypedData(
  input: DisclosureRequestTypedDataInput,
): DisclosureRequestTypedData {
  const fields = normalizeDisclosureRequestTypedDataInput(input);
  return {
    domain: buildZhixuRegistryDomain(fields.chainId),
    types: { DisclosureRequest: DISCLOSURE_REQUEST_TYPED_DATA_FIELDS },
    primaryType: DISCLOSURE_REQUEST_PRIMARY_TYPE,
    message: {
      chainId: BigInt(fields.chainId),
      viewer: fields.viewer,
      targetSid: fields.targetSid,
      planId: fields.planId,
      orderId: fields.orderId,
      scope: fields.scope,
      purpose: fields.purpose,
      nonce: fields.nonce,
      issuedAt: BigInt(fields.issuedAt),
      expiresAt: BigInt(fields.expiresAt),
    },
  };
}

export function buildEntityDelegationTypedData(
  input: EntityDelegationTypedDataInput,
): EntityDelegationTypedData {
  const fields = normalizeEntityDelegationTypedDataInput(input);
  return {
    domain: buildZhixuRegistryDomain(fields.chainId),
    types: { EntityDelegation: ENTITY_DELEGATION_TYPED_DATA_FIELDS },
    primaryType: ENTITY_DELEGATION_PRIMARY_TYPE,
    message: {
      chainId: BigInt(fields.chainId),
      entitySid: fields.entitySid,
      entityAccount: fields.entityAccount,
      delegateSid: fields.delegateSid,
      delegateAccount: fields.delegateAccount,
      planId: fields.planId,
      orderId: fields.orderId,
      audience: fields.audience,
      issuedAt: BigInt(fields.issuedAt),
      expiresAt: BigInt(fields.expiresAt),
      nonce: fields.nonce,
    },
  };
}

export function normalizeZhixuRecordTypedDataInput(
  input: ZhixuRecordTypedDataInput,
): NormalizedZhixuRecordTypedDataInput {
  const key = normalizeZhixuRecordTypedDataKey(input);
  const descriptorUri = optionalText(input.descriptorUri, "descriptorUri");
  const descriptorHash = optionalBytes32(input.descriptorHash, "descriptorHash");
  if (descriptorUri !== undefined && descriptorHash === ZERO_BYTES32) {
    throw new TypeError("descriptorHash must be non-zero when descriptorUri is present");
  }
  return {
    ...key,
    version: requirePositiveSafeInteger(input.version, "version"),
    displayName: requireText(input.displayName, "displayName"),
    regions: normalizeStringList(input.regions, "regions"),
    categories: normalizeStringList(input.categories, "categories"),
    capabilities: normalizeStringList(input.capabilities, "capabilities"),
    ...(descriptorUri !== undefined ? { descriptorUri } : {}),
    descriptorHash,
    registeredBy: normalizeZhixuRegistryAddress(input.registeredBy, "registeredBy"),
  };
}

export function normalizeZhixuAttestationRecordTypedDataInput(
  input: ZhixuAttestationRecordTypedDataInput,
): NormalizedZhixuAttestationRecordTypedDataInput {
  const key = normalizeZhixuRecordTypedDataKey(input);
  const expiresAt = optionalText(input.expiresAt, "expiresAt");
  const proofUri = optionalText(input.proofUri, "proofUri");
  return {
    ...key,
    descriptorHash: optionalBytes32(input.descriptorHash, "descriptorHash"),
    version: requirePositiveSafeInteger(input.version, "version"),
    attesterSid: optionalBytes32(input.attesterSid, "attesterSid"),
    attesterName: requireText(input.attesterName, "attesterName"),
    level: requireText(input.level, "level"),
    status: requireAttestationStatus(input.status),
    attestedAt: requireText(input.attestedAt, "attestedAt"),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    proofHash: normalizeZhixuRegistryBytes32(input.proofHash, "proofHash"),
    ...(proofUri !== undefined ? { proofUri } : {}),
    attesterAccount: normalizeZhixuRegistryAddress(input.attesterAccount, "attesterAccount"),
  };
}

export function normalizeSupplierProfileRecordTypedDataInput(
  input: SupplierProfileRecordTypedDataInput,
): NormalizedSupplierProfileRecordTypedDataInput {
  const entityType = requireAllowedValue(
    input.entityType,
    SUPPLIER_PROFILE_ENTITY_TYPES,
    "entityType",
  );
  const ownerSid =
    entityType === "contract"
      ? requireNonZeroBytes32(input.ownerSid, "ownerSid", " when entityType is contract")
      : optionalBytes32(input.ownerSid, "ownerSid");
  const codeAuditUri = optionalText(input.codeAuditUri, "codeAuditUri");
  const metadataUri = optionalText(input.metadataUri, "metadataUri");
  const visibility =
    input.visibility === undefined
      ? "private"
      : normalizeSupplierProfileVisibility(input.visibility);
  return {
    chainId: normalizeZhixuRegistryChainId(input.chainId),
    sid: normalizeZhixuRegistryBytes32(input.sid, "sid"),
    version: requirePositiveSafeInteger(input.version, "version"),
    entityType,
    displayName: requireText(input.displayName, "displayName"),
    regions: normalizeStringList(input.regions, "regions"),
    categories: normalizeStringList(input.categories, "categories"),
    capabilities: normalizeStringList(input.capabilities, "capabilities"),
    ownerSid,
    ...(codeAuditUri !== undefined ? { codeAuditUri } : {}),
    ...(metadataUri !== undefined ? { metadataUri } : {}),
    visibility,
    registeredBy: normalizeZhixuRegistryAddress(input.registeredBy, "registeredBy"),
  };
}

export function normalizeSupplierKybAttestationRecordTypedDataInput(
  input: SupplierKybAttestationRecordTypedDataInput,
): NormalizedSupplierKybAttestationRecordTypedDataInput {
  const expiresAt = optionalText(input.expiresAt, "expiresAt");
  const proofUri = optionalText(input.proofUri, "proofUri");
  return {
    chainId: normalizeZhixuRegistryChainId(input.chainId),
    sid: normalizeZhixuRegistryBytes32(input.sid, "sid"),
    version: requirePositiveSafeInteger(input.version, "version"),
    registrarSid: optionalBytes32(input.registrarSid, "registrarSid"),
    registrarName: requireText(input.registrarName, "registrarName"),
    level: requireText(input.level, "level"),
    status: requireAttestationStatus(input.status),
    attestedAt: requireText(input.attestedAt, "attestedAt"),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    proofHash: normalizeZhixuRegistryBytes32(input.proofHash, "proofHash"),
    ...(proofUri !== undefined ? { proofUri } : {}),
    registrarAccount: normalizeZhixuRegistryAddress(input.registrarAccount, "registrarAccount"),
  };
}

const VISIBILITY_POLICY_RULE_ALLOWED_KEYS = new Set<string>([
  "viewerStageId",
  "targetStageIds",
  "includePrevious",
  "includeHistory",
  "requireOnChainCommitment",
]);

export function normalizeVisibilityPolicyRules(
  rules: readonly VisibilityPolicyRuleInput[],
): readonly VisibilityPolicyRule[] {
  if (!Array.isArray(rules)) {
    throw new TypeError("rules must be an array");
  }
  const normalized: VisibilityPolicyRule[] = [];
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (rule === null || typeof rule !== "object" || Array.isArray(rule)) {
      throw new TypeError(`rules[${i}] must be an object`);
    }
    for (const key of Object.keys(rule)) {
      if (
        !VISIBILITY_POLICY_RULE_ALLOWED_KEYS.has(key) &&
        (rule as unknown as Record<string, unknown>)[key] !== undefined
      ) {
        throw new TypeError(`rules[${i}].${key} is not a supported visibility policy rule field`);
      }
    }
    const viewerStageId = normalizeZhixuRegistryBytes32(
      rule.viewerStageId,
      `rules[${i}].viewerStageId`,
    );
    if (!Array.isArray(rule.targetStageIds) || rule.targetStageIds.length === 0) {
      throw new TypeError(`rules[${i}].targetStageIds must be a non-empty array of 32-byte hex values`);
    }
    const dedupedTargets = new Set<Hex>();
    for (let j = 0; j < rule.targetStageIds.length; j += 1) {
      dedupedTargets.add(
        normalizeZhixuRegistryBytes32(
          rule.targetStageIds[j],
          `rules[${i}].targetStageIds[${j}]`,
        ),
      );
    }
    const targetStageIds = Array.from(dedupedTargets);

    const includePrevious = optionalBoolean(rule.includePrevious, `rules[${i}].includePrevious`);
    const includeHistory = optionalBoolean(rule.includeHistory, `rules[${i}].includeHistory`);
    const requireOnChainCommitment = optionalBoolean(
      rule.requireOnChainCommitment,
      `rules[${i}].requireOnChainCommitment`,
    );

    normalized.push({
      viewerStageId,
      targetStageIds,
      ...(includePrevious !== undefined ? { includePrevious } : {}),
      ...(includeHistory !== undefined ? { includeHistory } : {}),
      ...(requireOnChainCommitment !== undefined ? { requireOnChainCommitment } : {}),
    });
  }
  return normalized;
}

export function normalizeVisibilityPolicyRecordTypedDataInput(
  input: VisibilityPolicyRecordTypedDataInput,
): NormalizedVisibilityPolicyRecordTypedDataInput {
  const key = normalizeZhixuRecordTypedDataKey(input);
  const rules = normalizeVisibilityPolicyRules(input.rules);
  return {
    ...key,
    version: requirePositiveSafeInteger(input.version, "version"),
    rules,
    rulesJson: JSON.stringify(rules),
    registeredBy: normalizeZhixuRegistryAddress(input.registeredBy, "registeredBy"),
  };
}

export function normalizeDisclosureScope(value: string): DisclosureScope {
  return requireAllowedValue(value, DISCLOSURE_SCOPES, "scope");
}

export function normalizeDisclosureRequestTypedDataInput(
  input: DisclosureRequestTypedDataInput,
): NormalizedDisclosureRequestTypedDataInput {
  const chainId = normalizeZhixuRegistryChainId(input.chainId);
  const viewer = normalizeZhixuRegistryAddress(input.viewer, "viewer");
  const targetSid = optionalBytes32(input.targetSid, "targetSid");
  const planId = optionalBytes32(input.planId, "planId");
  const orderId = optionalBytes32(input.orderId, "orderId");
  const scope = normalizeDisclosureScope(input.scope);
  const purpose = requireText(input.purpose, "purpose");
  const nonce = requireNonZeroBytes32(input.nonce, "nonce");
  const issuedAt = requirePositiveSafeInteger(input.issuedAt, "issuedAt");
  const expiresAt = requirePositiveSafeInteger(input.expiresAt, "expiresAt");
  if (expiresAt <= issuedAt) {
    throw new TypeError("expiresAt must be greater than issuedAt");
  }
  return {
    chainId,
    viewer,
    targetSid,
    planId,
    orderId,
    scope,
    purpose,
    nonce,
    issuedAt,
    expiresAt,
  };
}

const KYB_ATTESTATION_UID_DOMAIN = keccak256(toHex("uvp.kyb.attestation.uid.v1"));
const ZHIXU_ATTESTATION_UID_DOMAIN = keccak256(toHex("uvp.zhixu.attestation.uid.v1"));
const DISCLOSURE_COMMITMENT_DOMAIN = keccak256(toHex("uvp.disclosure.commitment.v1"));
const DISCLOSURE_RECEIPT_LEAF_DOMAIN = keccak256(toHex("uvp.disclosure.receipt.leaf.v1"));
const ENTITY_DELEGATION_UID_DOMAIN = keccak256(toHex("uvp.entity.delegation.uid.v1"));

export function normalizeEntityDelegationTypedDataInput(
  input: EntityDelegationTypedDataInput,
): NormalizedEntityDelegationTypedDataInput {
  const chainId = normalizeZhixuRegistryChainId(input.chainId);
  const entitySid = requireNonZeroBytes32(input.entitySid, "entitySid");
  const entityAccount = normalizeZhixuRegistryAddress(input.entityAccount, "entityAccount");
  if (entityAccount === ZERO_ADDRESS) {
    throw new TypeError("entityAccount must be non-zero");
  }
  const delegateSid = requireNonZeroBytes32(input.delegateSid, "delegateSid");
  if (delegateSid === entitySid) {
    throw new TypeError("delegateSid must differ from entitySid");
  }
  const delegateAccount = normalizeZhixuRegistryAddress(input.delegateAccount, "delegateAccount");
  if (delegateAccount === ZERO_ADDRESS) {
    throw new TypeError("delegateAccount must be non-zero");
  }
  const planId = optionalBytes32(input.planId, "planId");
  const orderId = optionalBytes32(input.orderId, "orderId");
  const audience =
    input.audience === undefined
      ? ZERO_ADDRESS
      : normalizeZhixuRegistryAddress(input.audience, "audience");
  const issuedAt = requirePositiveSafeInteger(input.issuedAt, "issuedAt");
  const expiresAt = requirePositiveSafeInteger(input.expiresAt, "expiresAt");
  if (expiresAt <= issuedAt) {
    throw new TypeError("expiresAt must be greater than issuedAt");
  }
  const nonce = requireNonZeroBytes32(input.nonce, "nonce");
  return {
    chainId,
    entitySid,
    entityAccount,
    delegateSid,
    delegateAccount,
    planId,
    orderId,
    audience,
    issuedAt,
    expiresAt,
    nonce,
  };
}

export function computeEntityDelegationUid(input: EntityDelegationTypedDataInput): Hex {
  const fields = normalizeEntityDelegationTypedDataInput(input);
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "address" },
        { type: "bytes32" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "address" },
        { type: "uint256" },
        { type: "uint256" },
        { type: "bytes32" },
      ],
      [
        ENTITY_DELEGATION_UID_DOMAIN,
        BigInt(fields.chainId),
        fields.entitySid,
        fields.entityAccount,
        fields.delegateSid,
        fields.delegateAccount,
        fields.planId,
        fields.orderId,
        fields.audience,
        BigInt(fields.issuedAt),
        BigInt(fields.expiresAt),
        fields.nonce,
      ],
    ),
  ).toLowerCase() as Hex;
}

export function computeZhixuAttestationUid(input: {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
  readonly descriptorHash?: string;
  readonly attesterAccount: string;
  readonly version: number;
  readonly proofHash: string;
}): Hex {
  const chainId = normalizeZhixuRegistryChainId(input.chainId);
  const planId = normalizeZhixuRegistryBytes32(input.planId, "planId");
  const planHash = normalizeZhixuRegistryBytes32(input.planHash, "planHash");
  const descriptorHash = optionalBytes32(input.descriptorHash, "descriptorHash");
  const attesterAccount = normalizeZhixuRegistryAddress(
    input.attesterAccount,
    "attesterAccount",
  );
  const version = requirePositiveSafeInteger(input.version, "version");
  const proofHash = normalizeZhixuRegistryBytes32(input.proofHash, "proofHash");
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "address" },
        { type: "uint256" },
        { type: "bytes32" },
      ],
      [
        ZHIXU_ATTESTATION_UID_DOMAIN,
        BigInt(chainId),
        planId,
        planHash,
        descriptorHash,
        attesterAccount,
        BigInt(version),
        proofHash,
      ],
    ),
  ).toLowerCase() as Hex;
}

export function computeKybAttestationUid(input: {
  readonly chainId: number;
  readonly sid: string;
  readonly registrarAccount: string;
  readonly version: number;
  readonly proofHash: string;
}): Hex {
  const chainId = normalizeZhixuRegistryChainId(input.chainId);
  const sid = normalizeZhixuRegistryBytes32(input.sid, "sid");
  const registrarAccount = normalizeZhixuRegistryAddress(
    input.registrarAccount,
    "registrarAccount",
  );
  const version = requirePositiveSafeInteger(input.version, "version");
  const proofHash = normalizeZhixuRegistryBytes32(input.proofHash, "proofHash");
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "address" },
        { type: "uint256" },
        { type: "bytes32" },
      ],
      [KYB_ATTESTATION_UID_DOMAIN, BigInt(chainId), sid, registrarAccount, BigInt(version), proofHash],
    ),
  ).toLowerCase() as Hex;
}

export function computeDisclosureCommitment(input: {
  readonly chainId: number;
  readonly viewer: string;
  readonly targetSid?: string;
  readonly planId?: string;
  readonly orderId?: string;
  readonly scope: DisclosureScope | string;
  readonly purpose: string;
  readonly nonce: string;
}): Hex {
  const chainId = normalizeZhixuRegistryChainId(input.chainId);
  const viewer = normalizeZhixuRegistryAddress(input.viewer, "viewer");
  if (viewer === ZERO_ADDRESS) {
    throw new TypeError("viewer must be non-zero");
  }
  const targetSid = optionalBytes32(input.targetSid, "targetSid");
  const planId = optionalBytes32(input.planId, "planId");
  const orderId = optionalBytes32(input.orderId, "orderId");
  const scope = normalizeDisclosureScope(input.scope);
  const purpose = requireText(input.purpose, "purpose");
  const nonce = requireNonZeroBytes32(input.nonce, "nonce");
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "address" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "string" },
        { type: "string" },
        { type: "bytes32" },
      ],
      [
        DISCLOSURE_COMMITMENT_DOMAIN,
        BigInt(chainId),
        viewer,
        targetSid,
        planId,
        orderId,
        scope,
        purpose,
        nonce,
      ],
    ),
  ).toLowerCase() as Hex;
}

export function computeDisclosureReceiptLeaf(input: {
  readonly chainId: number;
  readonly viewerSid: string;
  readonly targetSid?: string;
  readonly planId?: string;
  readonly orderId?: string;
  readonly scope: DisclosureScope | string;
  readonly disclosedHash: string;
  readonly nonce: string;
  readonly salt: string;
}): Hex {
  const chainId = normalizeZhixuRegistryChainId(input.chainId);
  const viewerSid = requireNonZeroBytes32(input.viewerSid, "viewerSid");
  const targetSid = optionalBytes32(input.targetSid, "targetSid");
  const planId = optionalBytes32(input.planId, "planId");
  const orderId = optionalBytes32(input.orderId, "orderId");
  const scope = normalizeDisclosureScope(input.scope);
  const disclosedHash = requireNonZeroBytes32(input.disclosedHash, "disclosedHash");
  const nonce = requireNonZeroBytes32(input.nonce, "nonce");
  const salt = requireNonZeroBytes32(input.salt, "salt");
  return keccak256(
    encodeAbiParameters(
      [
        { type: "bytes32" },
        { type: "uint256" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "string" },
        { type: "bytes32" },
        { type: "bytes32" },
        { type: "bytes32" },
      ],
      [
        DISCLOSURE_RECEIPT_LEAF_DOMAIN,
        BigInt(chainId),
        viewerSid,
        targetSid,
        planId,
        orderId,
        scope,
        disclosedHash,
        nonce,
        salt,
      ],
    ),
  ).toLowerCase() as Hex;
}

function hashLeaf(leaf: Hex): Hex {
  return keccak256(concat(["0x00", leaf])).toLowerCase() as Hex;
}

function hashNode(left: Hex, right: Hex): Hex {
  const [first, second] = left.toLowerCase() <= right.toLowerCase() ? [left, right] : [right, left];
  return keccak256(concat(["0x01", first, second])).toLowerCase() as Hex;
}

export interface DisclosureMerkleTree {
  readonly root: Hex;
  readonly proofs: readonly (readonly Hex[])[];
}

export function buildDisclosureMerkleTree(leaves: readonly string[]): DisclosureMerkleTree {
  if (leaves.length === 0) {
    throw new TypeError("leaves must be non-empty");
  }
  const hashedLeaves = leaves.map((leaf, index) =>
    hashLeaf(normalizeZhixuRegistryBytes32(leaf, `leaves[${index}]`)),
  );
  const layers: Hex[][] = [hashedLeaves];
  while (layers[layers.length - 1]!.length > 1) {
    const current = layers[layers.length - 1]!;
    const next: Hex[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const left = current[i]!;
      if (i + 1 < current.length) {
        next.push(hashNode(left, current[i + 1]!));
      } else {
        next.push(left);
      }
    }
    layers.push(next);
  }
  const proofs: Hex[][] = hashedLeaves.map((_, leafIndex) => {
    const proof: Hex[] = [];
    let index = leafIndex;
    for (let level = 0; level < layers.length - 1; level += 1) {
      const layer = layers[level]!;
      const pairIndex = index % 2 === 0 ? index + 1 : index - 1;
      if (pairIndex < layer.length) {
        proof.push(layer[pairIndex]!);
      }
      index = Math.floor(index / 2);
    }
    return proof;
  });
  return {
    root: layers[layers.length - 1]![0]!,
    proofs,
  };
}

export function verifyDisclosureMerkleProof(
  leaf: string,
  proof: readonly string[],
  root: string,
): boolean {
  let computed = hashLeaf(normalizeZhixuRegistryBytes32(leaf, "leaf"));
  const expectedRoot = normalizeZhixuRegistryBytes32(root, "root");
  for (let i = 0; i < proof.length; i += 1) {
    const sibling = normalizeZhixuRegistryBytes32(proof[i]!, `proof[${i}]`);
    computed = hashNode(computed, sibling);
  }
  return computed === expectedRoot;
}

export interface ParsedIsoTimestamp {
  readonly isoUtc: string;
  readonly epochMs: number;
  readonly epochSeconds: number;
}

const ISO_8601_STRICT_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const ISO_8601_FLEXIBLE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):?(\d{2})))?$/;

export function parseIsoTimestamp(
  value: string,
  options?: { readonly requireUtc?: boolean; readonly allowDateOnly?: boolean },
): ParsedIsoTimestamp | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const allowDateOnly = options?.allowDateOnly === true;
  const requireUtc = options?.requireUtc === true;
  const match = (allowDateOnly ? ISO_8601_FLEXIBLE_RE : ISO_8601_STRICT_RE).exec(trimmed);
  if (match === null) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined;
  const hour = hasTime ? Number(match[4]) : 0;
  const minute = hasTime ? Number(match[5]) : 0;
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  const timezone = match[8];
  if (requireUtc && timezone !== "Z") {
    return undefined;
  }
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return undefined;
  }
  if (allowDateOnly && match[9] !== undefined) {
    const tzHour = Number(match[10]);
    const tzMin = Number(match[11]);
    if (tzHour > 23 || tzMin > 59) {
      return undefined;
    }
  }
  const calendarDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (year < 100) {
    calendarDate.setUTCFullYear(year);
  }
  if (
    Number.isNaN(calendarDate.getTime()) ||
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    return undefined;
  }
  const epochMs = Date.parse(trimmed);
  if (!Number.isFinite(epochMs)) {
    return undefined;
  }
  const isoUtc = timezone === "Z" ? trimmed : new Date(epochMs).toISOString();
  return { isoUtc, epochMs, epochSeconds: Math.floor(epochMs / 1000) };
}

export function parseIsoUtcTimestampSeconds(value: string): number | undefined {
  const parsed = parseIsoTimestamp(value, { requireUtc: true });
  return parsed !== undefined && parsed.epochMs >= 0 ? parsed.epochSeconds : undefined;
}

export function normalizeIsoUtcTimestamp(value: string, fieldName: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${fieldName} must be an ISO-8601 UTC timestamp string`);
  }
  const parsed = parseIsoTimestamp(value, { requireUtc: true });
  if (parsed === undefined) {
    throw new TypeError(
      `${fieldName} must be a valid ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss[.sss]Z)`,
    );
  }
  return parsed.isoUtc;
}

export function isBytes32Hex(value: unknown): value is Hex {
  return typeof value === "string" && BYTES32_RE.test(value);
}

export function normalizeSupplierProfileVisibility(value: string): SupplierProfileVisibility {
  return requireAllowedValue(value, SUPPLIER_PROFILE_VISIBILITIES, "visibility");
}

export function normalizeZhixuRecordTypedDataKey(key: {
  readonly chainId: number;
  readonly planId: string;
  readonly planHash: string;
}): { readonly chainId: number; readonly planId: Hex; readonly planHash: Hex } {
  return {
    chainId: normalizeZhixuRegistryChainId(key.chainId),
    planId: normalizeZhixuRegistryBytes32(key.planId, "planId"),
    planHash: normalizeZhixuRegistryBytes32(key.planHash, "planHash"),
  };
}

export function normalizeZhixuRegistryChainId(value: number): number {
  return requirePositiveSafeInteger(value, "chainId");
}

export function normalizeZhixuRegistryBytes32(value: string, field: string): Hex {
  if (!isBytes32Hex(value)) {
    throw new TypeError(`${field} must be a 32-byte hex value`);
  }
  return value.toLowerCase() as Hex;
}

export function normalizeZhixuRegistryAddress(value: string, field: string): Address {
  if (typeof value !== "string" || !isAddress(value, { strict: false })) {
    throw new TypeError(`${field} must be an EVM address`);
  }
  return value.toLowerCase() as Address;
}

function requirePositiveSafeInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${field} must be a positive safe integer`);
  }
  return value;
}

function optionalBytes32(value: string | undefined, field: string): Hex {
  if (value === undefined) {
    return ZERO_BYTES32;
  }
  return normalizeZhixuRegistryBytes32(value, field);
}

function requireNonZeroBytes32(value: string | undefined, field: string, suffix = ""): Hex {
  const normalized = normalizeZhixuRegistryBytes32(value as string, field);
  if (normalized === ZERO_BYTES32) {
    throw new TypeError(`${field} must be non-zero${suffix}`);
  }
  return normalized;
}

function requireAllowedValue<T extends string>(
  value: string,
  allowed: readonly T[],
  field: string,
): T {
  if (!(allowed as readonly string[]).includes(value)) {
    throw new TypeError(`${field} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

function requireAttestationStatus(value: string): AttestationStatus {
  return requireAllowedValue(value, ATTESTATION_STATUSES, "status");
}

function requireText(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function normalizeStringList(value: readonly string[] | undefined, field: string): readonly string[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new TypeError(`${field} must be an array of strings`);
  }
  const normalized: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== "string") {
      throw new TypeError(`${field}[${i}] must be a string`);
    }
    const trimmed = item.trim();
    if (trimmed.length > 0) {
      normalized.push(trimmed);
    }
  }
  return normalized;
}

function optionalText(value: string | undefined, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a string when present`);
  }
  const text = value.trim();
  return text.length > 0 ? text : undefined;
}

function optionalBoolean(value: boolean | undefined, field: string): boolean | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new TypeError(`${field} must be a boolean when present`);
  }
  return value;
}
