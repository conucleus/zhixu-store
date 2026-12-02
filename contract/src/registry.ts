// UVPZhixuRegistry/1 EIP-712 domain、ZhixuRecord/ZhixuAttestationRecord/SupplierProfileRecord/
// SupplierKybAttestationRecord/VisibilityPolicyRecord/DisclosureRequest 字段表、type hash、
// 规范化构造、背书 UID 与盲化留痕 Merkle 单源，以及阶段视图委托读 ABI；registry 存储/HTTP/Postgres 不进入本包。

import { canonicalJson } from "@uvp-eth/protocol-bindings";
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

export const ZHIXU_REGISTRY_DOMAIN_NAME = "UVPZhixuRegistry";
export const ZHIXU_REGISTRY_DOMAIN_VERSION = "1";

export const ZHIXU_RECORD_PRIMARY_TYPE = "ZhixuRecord";
export const ZHIXU_ATTESTATION_RECORD_PRIMARY_TYPE = "ZhixuAttestationRecord";
export const SUPPLIER_PROFILE_RECORD_PRIMARY_TYPE = "SupplierProfileRecord";
export const SUPPLIER_KYB_ATTESTATION_RECORD_PRIMARY_TYPE = "SupplierKybAttestationRecord";
export const VISIBILITY_POLICY_RECORD_PRIMARY_TYPE = "VisibilityPolicyRecord";
export const DISCLOSURE_REQUEST_PRIMARY_TYPE = "DisclosureRequest";

export const DISCLOSURE_SCOPES = ["profile", "proof_pack", "disclosure_receipts"] as const;
export type DisclosureScope = (typeof DISCLOSURE_SCOPES)[number];

export const SUPPLIER_PROFILE_ENTITY_TYPES = ["organization", "individual", "contract"] as const;
export type SupplierProfileEntityType = (typeof SUPPLIER_PROFILE_ENTITY_TYPES)[number];

export const SUPPLIER_PROFILE_VISIBILITIES = ["public", "private"] as const;
export type SupplierProfileVisibility = (typeof SUPPLIER_PROFILE_VISIBILITIES)[number];

export const ATTESTATION_STATUSES = ["attested", "revoked"] as const;
export type AttestationStatus = (typeof ATTESTATION_STATUSES)[number];
export const SUPPLIER_KYB_ATTESTATION_STATUSES = ATTESTATION_STATUSES;
export type SupplierKybAttestationStatus = AttestationStatus;
export type ZhixuAttestationStatus = AttestationStatus;

export const VISIBILITY_DOCK_DIRECTIONS = ["incoming", "outgoing"] as const;
export type VisibilityDockDirection = (typeof VISIBILITY_DOCK_DIRECTIONS)[number];

export const STAGE_VIEW_DELEGATE_ABI = parseAbi([
  "function isAuthorizedStageViewer(bytes32 planId, bytes32 orderId, bytes32 stageId, bytes32 viewerSid) view returns (bool)",
]);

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
  readonly viaDockId?: Hex;
  readonly dockDirection?: VisibilityDockDirection;
  readonly requireOnChainCommitment?: boolean;
}

export interface VisibilityPolicyRuleInput {
  readonly viewerStageId: string;
  readonly targetStageIds: readonly string[];
  readonly includePrevious?: boolean;
  readonly includeHistory?: boolean;
  readonly viaDockId?: string;
  readonly dockDirection?: VisibilityDockDirection | string;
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

function encodeType(primaryType: string, fields: readonly ZhixuRegistryTypedDataField[]): string {
  return `${primaryType}(${fields.map((field) => `${field.type} ${field.name}`).join(",")})`;
}

export const ZHIXU_RECORD_TYPE_HASH: Hex = keccak256(
  toHex(encodeType(ZHIXU_RECORD_PRIMARY_TYPE, ZHIXU_RECORD_TYPED_DATA_FIELDS)),
);

export const ZHIXU_ATTESTATION_RECORD_TYPE_HASH: Hex = keccak256(
  toHex(
    encodeType(
      ZHIXU_ATTESTATION_RECORD_PRIMARY_TYPE,
      ZHIXU_ATTESTATION_RECORD_TYPED_DATA_FIELDS,
    ),
  ),
);

export const SUPPLIER_PROFILE_RECORD_TYPE_HASH: Hex = keccak256(
  toHex(
    encodeType(
      SUPPLIER_PROFILE_RECORD_PRIMARY_TYPE,
      SUPPLIER_PROFILE_RECORD_TYPED_DATA_FIELDS,
    ),
  ),
);

export const SUPPLIER_KYB_ATTESTATION_RECORD_TYPE_HASH: Hex = keccak256(
  toHex(
    encodeType(
      SUPPLIER_KYB_ATTESTATION_RECORD_PRIMARY_TYPE,
      SUPPLIER_KYB_ATTESTATION_RECORD_TYPED_DATA_FIELDS,
    ),
  ),
);

export const VISIBILITY_POLICY_RECORD_TYPE_HASH: Hex = keccak256(
  toHex(
    encodeType(
      VISIBILITY_POLICY_RECORD_PRIMARY_TYPE,
      VISIBILITY_POLICY_RECORD_TYPED_DATA_FIELDS,
    ),
  ),
);

export const DISCLOSURE_REQUEST_TYPE_HASH: Hex = keccak256(
  toHex(encodeType(DISCLOSURE_REQUEST_PRIMARY_TYPE, DISCLOSURE_REQUEST_TYPED_DATA_FIELDS)),
);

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
  readonly status: SupplierKybAttestationStatus | string;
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
  readonly status: SupplierKybAttestationStatus;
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
  readonly status: SupplierKybAttestationStatus;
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
  const entityType = requireSupplierProfileEntityType(input.entityType);
  const ownerSid =
    entityType === "contract"
      ? requireNonZeroBytes32(input.ownerSid, "ownerSid")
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

export function normalizeVisibilityPolicyRules(
  rules: readonly VisibilityPolicyRuleInput[],
): readonly VisibilityPolicyRule[] {
  if (!Array.isArray(rules)) {
    throw new TypeError("rules must be an array");
  }
  const normalized: VisibilityPolicyRule[] = [];
  for (let i = 0; i < rules.length; i += 1) {
    const rule = rules[i];
    if (rule === null || typeof rule !== "object") {
      throw new TypeError(`rules[${i}] must be an object`);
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

    const hasViaDockId = rule.viaDockId !== undefined;
    const hasDockDirection = rule.dockDirection !== undefined;
    if (hasViaDockId !== hasDockDirection) {
      throw new TypeError(
        `rules[${i}].viaDockId and rules[${i}].dockDirection must be provided together or omitted together`,
      );
    }
    const viaDockId = hasViaDockId
      ? normalizeZhixuRegistryBytes32(rule.viaDockId as string, `rules[${i}].viaDockId`)
      : undefined;
    const dockDirection = hasDockDirection
      ? requireVisibilityDockDirection(rule.dockDirection as string, `rules[${i}].dockDirection`)
      : undefined;

    normalized.push({
      viewerStageId,
      targetStageIds,
      ...(includePrevious !== undefined ? { includePrevious } : {}),
      ...(includeHistory !== undefined ? { includeHistory } : {}),
      ...(viaDockId !== undefined && dockDirection !== undefined
        ? { viaDockId, dockDirection }
        : {}),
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
  if (value !== "profile" && value !== "proof_pack" && value !== "disclosure_receipts") {
    throw new TypeError("scope must be one of: profile, proof_pack, disclosure_receipts");
  }
  return value;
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
  const nonce = normalizeZhixuRegistryBytes32(input.nonce, "nonce");
  if (nonce === ZERO_BYTES32) {
    throw new TypeError("nonce must be non-zero");
  }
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
export const ZHIXU_ATTESTATION_UID_DOMAIN: Hex = keccak256(
  toHex("uvp.zhixu.attestation.uid.v1"),
);
const DISCLOSURE_COMMITMENT_DOMAIN = keccak256(toHex("uvp.disclosure.commitment.v1"));
const DISCLOSURE_RECEIPT_LEAF_DOMAIN = keccak256(toHex("uvp.disclosure.receipt.leaf.v1"));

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
  const nonce = normalizeZhixuRegistryBytes32(input.nonce, "nonce");
  if (nonce === ZERO_BYTES32) {
    throw new TypeError("nonce must be non-zero");
  }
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
  const viewerSid = normalizeZhixuRegistryBytes32(input.viewerSid, "viewerSid");
  if (viewerSid === ZERO_BYTES32) {
    throw new TypeError("viewerSid must be non-zero");
  }
  const targetSid = optionalBytes32(input.targetSid, "targetSid");
  const planId = optionalBytes32(input.planId, "planId");
  const orderId = optionalBytes32(input.orderId, "orderId");
  const scope = normalizeDisclosureScope(input.scope);
  const disclosedHash = normalizeZhixuRegistryBytes32(input.disclosedHash, "disclosedHash");
  if (disclosedHash === ZERO_BYTES32) {
    throw new TypeError("disclosedHash must be non-zero");
  }
  const nonce = normalizeZhixuRegistryBytes32(input.nonce, "nonce");
  if (nonce === ZERO_BYTES32) {
    throw new TypeError("nonce must be non-zero");
  }
  const salt = normalizeZhixuRegistryBytes32(input.salt, "salt");
  if (salt === ZERO_BYTES32) {
    throw new TypeError("salt must be non-zero");
  }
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

export function computeCanonicalPayloadHash(payload: unknown): Hex {
  return keccak256(toHex(canonicalJson(payload))).toLowerCase() as Hex;
}

export function normalizeSupplierProfileVisibility(value: string): SupplierProfileVisibility {
  if (value !== "public" && value !== "private") {
    throw new TypeError("visibility must be one of: public, private");
  }
  return value;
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
  if (typeof value !== "string" || !BYTES32_RE.test(value)) {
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

function requireNonZeroBytes32(value: string | undefined, field: string): Hex {
  const normalized = normalizeZhixuRegistryBytes32(value as string, field);
  if (normalized === ZERO_BYTES32) {
    throw new TypeError(`${field} must be non-zero when entityType is contract`);
  }
  return normalized;
}

function requireSupplierProfileEntityType(value: string): SupplierProfileEntityType {
  if (
    value !== "organization" &&
    value !== "individual" &&
    value !== "contract"
  ) {
    throw new TypeError("entityType must be one of: organization, individual, contract");
  }
  return value;
}

function requireAttestationStatus(value: string): AttestationStatus {
  if (value !== "attested" && value !== "revoked") {
    throw new TypeError("status must be one of: attested, revoked");
  }
  return value;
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

function requireVisibilityDockDirection(value: string, field: string): VisibilityDockDirection {
  if (value !== "incoming" && value !== "outgoing") {
    throw new TypeError(`${field} must be one of: incoming, outgoing`);
  }
  return value;
}
