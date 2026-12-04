// Offline and light-RPC verifiers for StoreComplianceProofPack,
// StoreDisclosureReceipt, StoreSupplierProfile, StoreSupplierKybAttestation,
// StoreZhixuAttestation, and ZhixuDescriptorDocument: checks canonical hashes,
// EIP-712/EIP-1271 signatures, blinded Merkle proofs, CA trust whitelists with
// anti-poisoning per-subject/per-plan trust evaluation, explicit `asOf`
// validity windows and historical revocations (omitting `asOf` avoids implicit
// wall-clock coupling), optional UVPComplianceAnchor state, and optional
// Multicall3 on-chain fact verification. Store specs and wire DTOs are
// single-sourced in @zhixu-store/contract; contract ABIs are single-sourced in
// @uvp-eth/protocol-bindings.

import {
  COMPLIANCE_ANCHOR_ABI,
  DOCK_CONTROLLER_ABI,
  IDENTITY_REGISTRY_ABI,
  STATE_MACHINE_ABI,
} from "@uvp-eth/protocol-bindings";
import {
  EIP1271_ABI,
  EIP1271_MAGIC_VALUE,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  buildZhixuRecordTypedData,
  computeCanonicalPayloadHash,
  computeDisclosureReceiptLeaf,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
  isValidHexSignature,
  parseZhixuDescriptorDocument,
  verifyDisclosureMerkleProof,
  type StoreComplianceProofPack,
  type StoreComplianceProofParticipant,
  type StoreDisclosureReceipt,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
  type StoreZhixuAttestation,
  type ZhixuDescriptorParseResult,
} from "@zhixu-store/contract";
import { hashTypedData, isAddress, verifyTypedData, type Address, type Hex } from "viem";

export {
  ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
  computeZhixuDescriptorHash,
  parseZhixuDescriptorDocument,
  type ZhixuDescriptorArtifactRef,
  type ZhixuDescriptorDocument,
  type ZhixuDescriptorLocalizedLabel,
  type ZhixuDescriptorParseResult,
  type ZhixuDescriptorSignalMeta,
  type ZhixuDescriptorStageMeta,
} from "@zhixu-store/contract";

const EIP1271_TIMEOUT_MS = 3_000;

export interface ComplianceAnchorReader {
  getCode?(args: { readonly address: Address }): Promise<Hex | undefined>;
  readContract(args: {
    readonly address: Address;
    readonly abi: typeof COMPLIANCE_ANCHOR_ABI | typeof EIP1271_ABI;
    readonly functionName:
      | "disclosureRootAnchoredAt"
      | "attestationRevokedAt"
      | "isValidSignature";
    readonly args: readonly unknown[];
  }): Promise<unknown>;
}

export interface ChainFactsReader {
  readContract(args: {
    readonly address: Address;
    readonly abi: readonly unknown[];
    readonly functionName: string;
    readonly args?: readonly unknown[];
  }): Promise<unknown>;
  multicall?(args: {
    readonly contracts: readonly {
      readonly address: Address;
      readonly abi: readonly unknown[];
      readonly functionName: string;
      readonly args?: readonly unknown[];
    }[];
    readonly allowFailure?: boolean;
    readonly multicallAddress?: Address;
  }): Promise<
    readonly {
      readonly status: "success" | "failure";
      readonly result?: unknown;
      readonly error?: unknown;
    }[]
  >;
}

export interface VerifyChainFactsOptions {
  readonly publicClient: ChainFactsReader;
  readonly stateMachineAddress: Address;
  readonly identityRegistryAddress?: Address;
  readonly dockControllerAddress?: Address;
  readonly multicallAddress?: Address;
}

export interface VerifyComplianceOptions {
  readonly publicClient?: ComplianceAnchorReader;
  readonly anchorAddress?: Address;
  readonly expectedAnchorers?: readonly Address[];
  readonly trustedCaAddresses?: readonly Address[];
  readonly asOf?: number | string;
  readonly allowUnanchored?: boolean;
  readonly eip1271Verifier?: (params: {
    readonly account: Address;
    readonly digest: Hex;
    readonly signature: Hex;
  }) => Promise<boolean>;
  readonly chainVerification?: VerifyChainFactsOptions;
}

export interface DisclosureReceiptVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly anchoredAt?: number;
}

export interface VerifySupplierProfileInput {
  readonly chainId: number;
  readonly sid: Hex;
  readonly account?: Address;
  readonly profile: StoreSupplierProfile;
}

export interface SupplierProfileVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
}

export interface VerifySupplierKybAttestationInput {
  readonly chainId: number;
  readonly sid: Hex;
  readonly attestation: StoreSupplierKybAttestation;
}

export interface SupplierKybAttestationVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly expectedUid?: Hex;
  readonly onChainRevokedAt?: number;
  readonly trusted?: boolean;
}

export interface VerifyZhixuAttestationInput {
  readonly chainId: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly attestation: StoreZhixuAttestation;
  readonly currentDescriptorHash?: Hex;
}

export interface ZhixuAttestationVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly expectedUid?: Hex;
  readonly onChainRevokedAt?: number;
  readonly trusted?: boolean;
}

export interface ComplianceProofPackVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly computedPackHash: Hex;
  readonly onChainRevokedUids: readonly Hex[];
  readonly chainFactsVerified: boolean;
  readonly untrustedParticipantSids: readonly Hex[];
  readonly untrustedPlanIds: readonly Hex[];
  readonly disclosureReceiptAnchoredAtById: Readonly<Record<string, number>>;
}

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/u;
const EVEN_HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/u;
const DECIMAL_RE = /^[0-9]+$/u;
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))?$/u;

interface ParsedTimestamp {
  readonly seconds: number;
  readonly ms: number;
}

type AddressWhitelistParse =
  | { readonly kind: "omitted" }
  | { readonly kind: "invalid" }
  | { readonly kind: "present"; readonly set: ReadonlySet<string> };

type SignatureVerdict = "valid" | "invalid" | "eip1271_rpc_required";

interface ChainBatchCall {
  readonly address: Address;
  readonly abi: readonly unknown[];
  readonly functionName: string;
  readonly args?: readonly unknown[];
}

interface ChainBatchCallResult {
  readonly status: "success" | "failure";
  readonly result?: unknown;
  readonly error?: unknown;
}

interface DetailedAttestationResult<TResult> {
  readonly result: TResult;
  readonly signedStatus: "attested" | "revoked" | undefined;
  readonly effectiveAsOf: ParsedTimestamp | undefined;
}

function isBytes32(value: unknown): value is Hex {
  return typeof value === "string" && BYTES32_RE.test(value);
}

function isNonZeroBytes32(value: unknown): value is Hex {
  return isBytes32(value) && value.toLowerCase() !== ZERO_BYTES32;
}

function isNonZeroAddress(value: unknown): value is Address {
  return (
    typeof value === "string" &&
    isAddress(value, { strict: false }) &&
    value.toLowerCase() !== ZERO_ADDRESS
  );
}

function isEvenHexBytes(value: unknown): value is Hex {
  return typeof value === "string" && EVEN_HEX_BYTES_RE.test(value);
}

function hasPartialAnchorOptions(options?: VerifyComplianceOptions): boolean {
  return Boolean(options?.publicClient) !== Boolean(options?.anchorAddress);
}

function parseNonNegativeBigInt(raw: unknown): bigint | undefined {
  if (typeof raw === "bigint") {
    return raw >= 0n ? raw : undefined;
  }
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : undefined;
  }
  if (typeof raw === "string" && DECIMAL_RE.test(raw)) {
    return BigInt(raw);
  }
  return undefined;
}

function parseTimestamp(raw: number | string): ParsedTimestamp | undefined {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw < 0) {
      return undefined;
    }
    return { seconds: raw, ms: raw * 1000 };
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (DECIMAL_RE.test(trimmed)) {
    const asBigInt = BigInt(trimmed);
    if (asBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
      return undefined;
    }
    const seconds = Number(asBigInt);
    return { seconds, ms: seconds * 1000 };
  }
  if (!ISO_TIMESTAMP_RE.test(trimmed)) {
    return undefined;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms < 0) {
    return undefined;
  }
  return { seconds: Math.floor(ms / 1000), ms };
}

function parseAddressWhitelist(addresses: readonly Address[] | undefined): AddressWhitelistParse {
  if (addresses === undefined) {
    return { kind: "omitted" };
  }
  const normalized = new Set<string>();
  for (const addr of addresses) {
    if (typeof addr !== "string" || !isAddress(addr, { strict: false })) {
      return { kind: "invalid" };
    }
    normalized.add(addr.toLowerCase());
  }
  return { kind: "present", set: normalized };
}

function pushUnique(target: string[], item: string): void {
  if (!target.includes(item)) {
    target.push(item);
  }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("eip1271_rpc_timeout")), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function verifyTypedDataSignature(
  params: {
    readonly address: Address;
    readonly domain: Parameters<typeof verifyTypedData>[0]["domain"];
    readonly types: Parameters<typeof verifyTypedData>[0]["types"];
    readonly primaryType: string;
    readonly message: Record<string, unknown>;
    readonly signature: Hex;
  },
  options?: VerifyComplianceOptions,
): Promise<SignatureVerdict> {
  if (!isValidHexSignature(params.signature)) {
    return "invalid";
  }

  if (params.signature.length === 132) {
    let eoaOk = false;
    try {
      eoaOk = await verifyTypedData({
        address: params.address,
        domain: params.domain as Parameters<typeof verifyTypedData>[0]["domain"],
        types: params.types as Parameters<typeof verifyTypedData>[0]["types"],
        primaryType: params.primaryType,
        message: params.message,
        signature: params.signature,
      });
    } catch {
      eoaOk = false;
    }
    if (eoaOk) {
      return "valid";
    }
  }

  const digest = hashTypedData({
    domain: params.domain as Parameters<typeof hashTypedData>[0]["domain"],
    types: params.types as Parameters<typeof hashTypedData>[0]["types"],
    primaryType: params.primaryType,
    message: params.message,
  });

  if (options?.eip1271Verifier) {
    const ok = await withTimeout(
      options.eip1271Verifier({
        account: params.address,
        digest,
        signature: params.signature,
      }),
      EIP1271_TIMEOUT_MS,
    );
    return ok ? "valid" : "invalid";
  }

  if (options?.publicClient && typeof options.publicClient.getCode === "function") {
    const code = await withTimeout(
      options.publicClient.getCode({ address: params.address }),
      EIP1271_TIMEOUT_MS,
    );
    if (code === undefined || code === "0x" || code.length <= 2) {
      return "invalid";
    }
    const result = await withTimeout(
      options.publicClient.readContract({
        address: params.address,
        abi: EIP1271_ABI,
        functionName: "isValidSignature",
        args: [digest, params.signature],
      }),
      EIP1271_TIMEOUT_MS,
    );
    return typeof result === "string" && result.toLowerCase() === EIP1271_MAGIC_VALUE
      ? "valid"
      : "invalid";
  }

  return params.signature.length !== 132 ? "eip1271_rpc_required" : "invalid";
}

export async function verifySupplierProfile(
  input: VerifySupplierProfileInput,
  options?: VerifyComplianceOptions,
): Promise<SupplierProfileVerificationResult> {
  const errors: string[] = [];
  const { chainId, sid, account, profile } = input;

  if (!account || profile.registeredBy.toLowerCase() !== account.toLowerCase()) {
    errors.push("profile_account_mismatch");
  } else {
    try {
      const typed = buildSupplierProfileRecordTypedData({
        chainId,
        sid,
        version: profile.version,
        entityType: profile.entityType,
        displayName: profile.displayName,
        regions: profile.regions,
        categories: profile.categories,
        capabilities: profile.capabilities,
        ...(profile.ownerSid ? { ownerSid: profile.ownerSid } : {}),
        ...(profile.codeAuditUri ? { codeAuditUri: profile.codeAuditUri } : {}),
        ...(profile.metadataUri ? { metadataUri: profile.metadataUri } : {}),
        visibility: profile.visibility,
        registeredBy: profile.registeredBy,
      });
      const verdict = await verifyTypedDataSignature(
        {
          address: typed.message.registeredBy,
          domain: typed.domain,
          types: typed.types,
          primaryType: typed.primaryType,
          message: typed.message,
          signature: profile.signature,
        },
        options,
      );
      if (verdict === "eip1271_rpc_required") {
        errors.push("profile_eip1271_rpc_required");
      } else if (verdict !== "valid") {
        errors.push("profile_signature_invalid");
      }
    } catch {
      errors.push("profile_signature_error");
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

function checkValidityWindow(
  params: {
    readonly attestedAt: string;
    readonly expiresAt?: string;
    readonly asOf: ParsedTimestamp;
    readonly prefix: "kyb" | "zhixu_attestation";
  },
  errors: string[],
): void {
  const attestedAt = parseTimestamp(params.attestedAt);
  if (attestedAt === undefined) {
    errors.push(`${params.prefix}_attested_at_invalid`);
  } else if (attestedAt.ms > params.asOf.ms) {
    errors.push(`${params.prefix}_not_yet_effective`);
  }

  if (params.expiresAt !== undefined && params.expiresAt.trim().length > 0) {
    const expiresAt = parseTimestamp(params.expiresAt);
    if (expiresAt === undefined) {
      errors.push(`${params.prefix}_expires_at_invalid`);
    } else if (params.asOf.ms >= expiresAt.ms) {
      errors.push(`${params.prefix}_expired`);
    }
  }
}

async function verifySupplierKybAttestationDetailed(
  input: VerifySupplierKybAttestationInput,
  options?: VerifyComplianceOptions,
): Promise<DetailedAttestationResult<SupplierKybAttestationVerificationResult>> {
  const errors: string[] = [];
  const { chainId, sid, attestation } = input;

  if (hasPartialAnchorOptions(options)) {
    errors.push("invalid_anchor_verification_options");
  }

  let effectiveAsOf: ParsedTimestamp | undefined;
  if (options?.asOf !== undefined) {
    effectiveAsOf = parseTimestamp(options.asOf);
    if (effectiveAsOf === undefined) {
      errors.push("invalid_as_of_option");
    }
  }

  const trustedCaWhitelist = parseAddressWhitelist(options?.trustedCaAddresses);
  if (trustedCaWhitelist.kind === "invalid") {
    errors.push("invalid_trusted_ca_addresses");
  }
  const trusted =
    trustedCaWhitelist.kind === "present"
      ? trustedCaWhitelist.set.has(attestation.registrarAccount.toLowerCase())
      : undefined;

  let expectedUid: Hex | undefined;
  try {
    expectedUid = computeKybAttestationUid({
      chainId,
      sid,
      registrarAccount: attestation.registrarAccount,
      version: attestation.version,
      proofHash: attestation.proofHash,
    });
    if (
      typeof attestation.attestationUid !== "string" ||
      expectedUid !== attestation.attestationUid.toLowerCase()
    ) {
      errors.push("kyb_uid_mismatch");
    }
  } catch {
    errors.push("kyb_uid_invalid");
  }

  const hasValidOnChainRevokedAt =
    attestation.onChainRevokedAt !== undefined &&
    DECIMAL_RE.test(attestation.onChainRevokedAt) &&
    BigInt(attestation.onChainRevokedAt) > 0n;
  if (attestation.onChainRevokedAt !== undefined) {
    if (!hasValidOnChainRevokedAt) {
      errors.push("kyb_onchain_revocation_timestamp_invalid");
    } else if (attestation.status !== "revoked") {
      errors.push("kyb_revocation_status_inconsistent");
    }
  }

  let signedStatus: "attested" | "revoked" | undefined;
  try {
    const candidateStatuses: readonly ("attested" | "revoked")[] = hasValidOnChainRevokedAt
      ? ["attested", "revoked"]
      : [attestation.status];
    let sigVerdict: SignatureVerdict = "invalid";
    for (const candidateStatus of candidateStatuses) {
      const typed = buildSupplierKybAttestationRecordTypedData({
        chainId,
        sid,
        version: attestation.version,
        ...(attestation.registrarSid ? { registrarSid: attestation.registrarSid } : {}),
        registrarName: attestation.registrarName,
        level: attestation.level,
        status: candidateStatus,
        attestedAt: attestation.attestedAt,
        ...(attestation.expiresAt ? { expiresAt: attestation.expiresAt } : {}),
        proofHash: attestation.proofHash,
        ...(attestation.proofUri ? { proofUri: attestation.proofUri } : {}),
        registrarAccount: attestation.registrarAccount,
      });
      const verdict = await verifyTypedDataSignature(
        {
          address: typed.message.registrarAccount,
          domain: typed.domain,
          types: typed.types,
          primaryType: typed.primaryType,
          message: typed.message,
          signature: attestation.signature,
        },
        options,
      );
      if (verdict === "valid") {
        sigVerdict = "valid";
        signedStatus = candidateStatus;
        break;
      }
      if (verdict === "eip1271_rpc_required") {
        sigVerdict = "eip1271_rpc_required";
      }
    }
    if (sigVerdict === "eip1271_rpc_required") {
      errors.push("kyb_eip1271_rpc_required");
    } else if (sigVerdict !== "valid") {
      errors.push("kyb_signature_invalid");
    }
  } catch {
    errors.push("kyb_signature_error");
  }

  if (effectiveAsOf !== undefined) {
    checkValidityWindow(
      {
        attestedAt: attestation.attestedAt,
        ...(attestation.expiresAt !== undefined ? { expiresAt: attestation.expiresAt } : {}),
        asOf: effectiveAsOf,
        prefix: "kyb",
      },
      errors,
    );
  }

  let onChainRevokedAt: number | undefined;
  if (expectedUid !== undefined && options?.publicClient && options.anchorAddress) {
    const rawRevoked = await options.publicClient.readContract({
      address: options.anchorAddress,
      abi: COMPLIANCE_ANCHOR_ABI,
      functionName: "attestationRevokedAt",
      args: [attestation.registrarAccount, expectedUid],
    });
    const parsedRevokedAt = parseNonNegativeBigInt(rawRevoked);
    if (parsedRevokedAt === undefined) {
      errors.push("kyb_onchain_revocation_read_invalid");
    } else if (parsedRevokedAt === 0n) {
      if (attestation.onChainRevokedAt !== undefined) {
        errors.push("kyb_onchain_revocation_not_found");
      }
    } else {
      onChainRevokedAt = Number(parsedRevokedAt);
      if (
        attestation.onChainRevokedAt !== undefined &&
        (!DECIMAL_RE.test(attestation.onChainRevokedAt) ||
          BigInt(attestation.onChainRevokedAt) !== parsedRevokedAt)
      ) {
        errors.push("kyb_onchain_revocation_timestamp_mismatch");
      }
      const revokedAtEffectiveTime =
        effectiveAsOf === undefined || parsedRevokedAt <= BigInt(effectiveAsOf.seconds);
      if (revokedAtEffectiveTime && attestation.status !== "revoked") {
        errors.push("kyb_revoked_onchain");
      }
    }
  }

  return {
    result: {
      valid: errors.length === 0,
      errors,
      ...(expectedUid !== undefined ? { expectedUid } : {}),
      ...(onChainRevokedAt !== undefined ? { onChainRevokedAt } : {}),
      ...(trusted !== undefined ? { trusted } : {}),
    },
    signedStatus,
    effectiveAsOf,
  };
}

export async function verifySupplierKybAttestation(
  input: VerifySupplierKybAttestationInput,
  options?: VerifyComplianceOptions,
): Promise<SupplierKybAttestationVerificationResult> {
  return (await verifySupplierKybAttestationDetailed(input, options)).result;
}

async function verifyZhixuAttestationDetailed(
  input: VerifyZhixuAttestationInput,
  options?: VerifyComplianceOptions,
): Promise<DetailedAttestationResult<ZhixuAttestationVerificationResult>> {
  const errors: string[] = [];
  const { chainId, planId, planHash, attestation, currentDescriptorHash } = input;

  if (hasPartialAnchorOptions(options)) {
    errors.push("invalid_anchor_verification_options");
  }

  let effectiveAsOf: ParsedTimestamp | undefined;
  if (options?.asOf !== undefined) {
    effectiveAsOf = parseTimestamp(options.asOf);
    if (effectiveAsOf === undefined) {
      errors.push("invalid_as_of_option");
    }
  }

  const trustedCaWhitelist = parseAddressWhitelist(options?.trustedCaAddresses);
  if (trustedCaWhitelist.kind === "invalid") {
    errors.push("invalid_trusted_ca_addresses");
  }
  const trusted =
    trustedCaWhitelist.kind === "present"
      ? trustedCaWhitelist.set.has(attestation.attesterAccount.toLowerCase())
      : undefined;

  let expectedUid: Hex | undefined;
  try {
    expectedUid = computeZhixuAttestationUid({
      chainId,
      planId,
      planHash,
      ...(attestation.descriptorHash !== undefined
        ? { descriptorHash: attestation.descriptorHash }
        : {}),
      attesterAccount: attestation.attesterAccount,
      version: attestation.version,
      proofHash: attestation.proofHash,
    });
    if (
      typeof attestation.attestationUid !== "string" ||
      expectedUid !== attestation.attestationUid.toLowerCase()
    ) {
      errors.push("zhixu_attestation_uid_mismatch");
    }
  } catch {
    errors.push("zhixu_attestation_uid_invalid");
  }

  if (
    currentDescriptorHash !== undefined &&
    attestation.descriptorHash !== undefined &&
    attestation.descriptorHash.toLowerCase() !== currentDescriptorHash.toLowerCase()
  ) {
    errors.push("zhixu_attestation_descriptor_hash_mismatch");
  }

  const hasValidOnChainRevokedAt =
    attestation.onChainRevokedAt !== undefined &&
    DECIMAL_RE.test(attestation.onChainRevokedAt) &&
    BigInt(attestation.onChainRevokedAt) > 0n;
  if (attestation.onChainRevokedAt !== undefined) {
    if (!hasValidOnChainRevokedAt) {
      errors.push("zhixu_attestation_onchain_revocation_timestamp_invalid");
    } else if (attestation.status !== "revoked") {
      errors.push("zhixu_attestation_revocation_status_inconsistent");
    }
  }

  let signedStatus: "attested" | "revoked" | undefined;
  try {
    const candidateStatuses: readonly ("attested" | "revoked")[] = hasValidOnChainRevokedAt
      ? ["attested", "revoked"]
      : [attestation.status];
    let sigVerdict: SignatureVerdict = "invalid";
    for (const candidateStatus of candidateStatuses) {
      const typed = buildZhixuAttestationRecordTypedData({
        chainId,
        planId,
        planHash,
        ...(attestation.descriptorHash !== undefined
          ? { descriptorHash: attestation.descriptorHash }
          : {}),
        version: attestation.version,
        ...(attestation.attesterSid !== undefined ? { attesterSid: attestation.attesterSid } : {}),
        attesterName: attestation.attesterName,
        level: attestation.level,
        status: candidateStatus,
        attestedAt: attestation.attestedAt,
        ...(attestation.expiresAt !== undefined ? { expiresAt: attestation.expiresAt } : {}),
        proofHash: attestation.proofHash,
        ...(attestation.proofUri !== undefined ? { proofUri: attestation.proofUri } : {}),
        attesterAccount: attestation.attesterAccount,
      });
      const verdict = await verifyTypedDataSignature(
        {
          address: typed.message.attesterAccount,
          domain: typed.domain,
          types: typed.types,
          primaryType: typed.primaryType,
          message: typed.message,
          signature: attestation.signature,
        },
        options,
      );
      if (verdict === "valid") {
        sigVerdict = "valid";
        signedStatus = candidateStatus;
        break;
      }
      if (verdict === "eip1271_rpc_required") {
        sigVerdict = "eip1271_rpc_required";
      }
    }
    if (sigVerdict === "eip1271_rpc_required") {
      errors.push("zhixu_attestation_eip1271_rpc_required");
    } else if (sigVerdict !== "valid") {
      errors.push("zhixu_attestation_signature_invalid");
    }
  } catch {
    errors.push("zhixu_attestation_signature_error");
  }

  if (effectiveAsOf !== undefined) {
    checkValidityWindow(
      {
        attestedAt: attestation.attestedAt,
        ...(attestation.expiresAt !== undefined ? { expiresAt: attestation.expiresAt } : {}),
        asOf: effectiveAsOf,
        prefix: "zhixu_attestation",
      },
      errors,
    );
  }

  let onChainRevokedAt: number | undefined;
  if (expectedUid !== undefined && options?.publicClient && options.anchorAddress) {
    const rawRevoked = await options.publicClient.readContract({
      address: options.anchorAddress,
      abi: COMPLIANCE_ANCHOR_ABI,
      functionName: "attestationRevokedAt",
      args: [attestation.attesterAccount, expectedUid],
    });
    const parsedRevokedAt = parseNonNegativeBigInt(rawRevoked);
    if (parsedRevokedAt === undefined) {
      errors.push("zhixu_attestation_onchain_revocation_read_invalid");
    } else if (parsedRevokedAt === 0n) {
      if (attestation.onChainRevokedAt !== undefined) {
        errors.push("zhixu_attestation_onchain_revocation_not_found");
      }
    } else {
      onChainRevokedAt = Number(parsedRevokedAt);
      if (
        attestation.onChainRevokedAt !== undefined &&
        (!DECIMAL_RE.test(attestation.onChainRevokedAt) ||
          BigInt(attestation.onChainRevokedAt) !== parsedRevokedAt)
      ) {
        errors.push("zhixu_attestation_onchain_revocation_timestamp_mismatch");
      }
      const revokedAtEffectiveTime =
        effectiveAsOf === undefined || parsedRevokedAt <= BigInt(effectiveAsOf.seconds);
      if (revokedAtEffectiveTime && attestation.status !== "revoked") {
        errors.push("zhixu_attestation_revoked_onchain");
      }
    }
  }

  return {
    result: {
      valid: errors.length === 0,
      errors,
      ...(expectedUid !== undefined ? { expectedUid } : {}),
      ...(onChainRevokedAt !== undefined ? { onChainRevokedAt } : {}),
      ...(trusted !== undefined ? { trusted } : {}),
    },
    signedStatus,
    effectiveAsOf,
  };
}

export async function verifyZhixuAttestation(
  input: VerifyZhixuAttestationInput,
  options?: VerifyComplianceOptions,
): Promise<ZhixuAttestationVerificationResult> {
  return (await verifyZhixuAttestationDetailed(input, options)).result;
}

export async function verifyDisclosureReceiptInclusion(
  receipt: StoreDisclosureReceipt,
  options?: VerifyComplianceOptions,
): Promise<DisclosureReceiptVerificationResult> {
  const errors: string[] = [];

  if (hasPartialAnchorOptions(options)) {
    errors.push("invalid_anchor_verification_options");
  }

  const expectedAnchorers = parseAddressWhitelist(options?.expectedAnchorers);
  if (expectedAnchorers.kind === "invalid") {
    pushUnique(errors, "invalid_anchor_verification_options");
  }

  try {
    const typed = buildDisclosureRequestTypedData({
      chainId: receipt.chainId,
      viewer: receipt.viewerAccount,
      targetSid: receipt.targetSid,
      planId: receipt.planId,
      orderId: receipt.orderId,
      scope: receipt.scope,
      purpose: receipt.purpose,
      nonce: receipt.nonce,
      issuedAt: receipt.issuedAt,
      expiresAt: receipt.expiresAt,
    });
    const sigVerdict = await verifyTypedDataSignature(
      {
        address: typed.message.viewer,
        domain: typed.domain,
        types: typed.types,
        primaryType: typed.primaryType,
        message: typed.message,
        signature: receipt.viewerSignature,
      },
      options,
    );
    if (sigVerdict === "eip1271_rpc_required") {
      errors.push("disclosure_receipt_eip1271_rpc_required");
    } else if (sigVerdict !== "valid") {
      errors.push("disclosure_receipt_signature_invalid");
    }
  } catch {
    errors.push("disclosure_receipt_signature_error");
  }

  let expectedLeaf: Hex | undefined;
  try {
    expectedLeaf = computeDisclosureReceiptLeaf({
      chainId: receipt.chainId,
      viewerSid: receipt.viewerSid,
      targetSid: receipt.targetSid,
      planId: receipt.planId,
      orderId: receipt.orderId,
      scope: receipt.scope,
      disclosedHash: receipt.disclosedHash,
      nonce: receipt.nonce,
      salt: receipt.salt,
    });
    if (expectedLeaf !== receipt.receiptId.toLowerCase()) {
      errors.push("disclosure_receipt_id_mismatch");
    }
  } catch {
    errors.push("disclosure_receipt_leaf_invalid");
  }

  let anchoredAt: number | undefined;
  const lightRpcEnabled = Boolean(options?.publicClient && options.anchorAddress);

  if (receipt.anchorRoot === undefined) {
    if (receipt.merkleProof !== undefined) {
      errors.push("disclosure_receipt_unexpected_merkle_proof");
    }
    if (receipt.anchorTxHash !== undefined) {
      errors.push("disclosure_receipt_unexpected_anchor_tx_hash");
    }
    if (receipt.anchorer !== undefined) {
      errors.push("disclosure_receipt_unexpected_anchorer");
    }
    if (lightRpcEnabled && options?.allowUnanchored !== true) {
      errors.push("disclosure_receipt_unanchored");
    }
  } else {
    const anchorRootValid = isNonZeroBytes32(receipt.anchorRoot);
    if (!anchorRootValid) {
      errors.push("disclosure_receipt_anchor_root_invalid");
    } else if (!receipt.merkleProof) {
      errors.push("disclosure_receipt_missing_merkle_proof");
    } else if (expectedLeaf !== undefined) {
      try {
        if (!verifyDisclosureMerkleProof(expectedLeaf, receipt.merkleProof, receipt.anchorRoot)) {
          errors.push("disclosure_receipt_merkle_proof_invalid");
        }
      } catch {
        errors.push("disclosure_receipt_merkle_proof_invalid");
      }
    }

    if (receipt.anchorTxHash !== undefined && !isNonZeroBytes32(receipt.anchorTxHash)) {
      errors.push("disclosure_receipt_anchor_tx_hash_invalid");
    }

    const anchorerValid = receipt.anchorer !== undefined && isNonZeroAddress(receipt.anchorer);
    if (receipt.anchorer !== undefined && !anchorerValid) {
      errors.push("disclosure_receipt_anchorer_invalid");
    }

    if (lightRpcEnabled || expectedAnchorers.kind === "present") {
      if (receipt.anchorer === undefined) {
        errors.push("disclosure_receipt_missing_anchorer");
      } else if (anchorerValid) {
        const anchorerTrusted =
          expectedAnchorers.kind !== "present" ||
          expectedAnchorers.set.has(receipt.anchorer.toLowerCase());
        if (!anchorerTrusted) {
          errors.push("disclosure_receipt_untrusted_anchorer");
        } else if (
          lightRpcEnabled &&
          options?.publicClient &&
          options.anchorAddress &&
          anchorRootValid &&
          expectedAnchorers.kind !== "invalid"
        ) {
          const rawAnchoredAt = await options.publicClient.readContract({
            address: options.anchorAddress,
            abi: COMPLIANCE_ANCHOR_ABI,
            functionName: "disclosureRootAnchoredAt",
            args: [receipt.anchorer, receipt.anchorRoot],
          });
          const parsedAnchoredAt = parseNonNegativeBigInt(rawAnchoredAt);
          if (parsedAnchoredAt === undefined) {
            errors.push("disclosure_receipt_anchor_read_invalid");
          } else if (parsedAnchoredAt === 0n) {
            errors.push("disclosure_receipt_root_not_anchored_onchain");
          } else {
            anchoredAt = Number(parsedAnchoredAt);
          }
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    ...(anchoredAt !== undefined ? { anchoredAt } : {}),
  };
}

function isLifecycleError(error: string): boolean {
  return (
    error === "kyb_expired" ||
    error === "kyb_not_yet_effective" ||
    error === "kyb_revoked_onchain" ||
    error === "zhixu_attestation_expired" ||
    error === "zhixu_attestation_not_yet_effective" ||
    error === "zhixu_attestation_revoked_onchain"
  );
}

function isAttestationActiveAtAsOf(params: {
  readonly valid: boolean;
  readonly signedStatus: "attested" | "revoked" | undefined;
  readonly wireStatus: "attested" | "revoked";
  readonly wireOnChainRevokedAt?: string;
  readonly rpcOnChainRevokedAt?: number;
  readonly effectiveAsOf?: ParsedTimestamp;
}): boolean {
  if (!params.valid || params.signedStatus !== "attested") {
    return false;
  }
  const wireRevokedAt =
    params.wireOnChainRevokedAt !== undefined &&
    DECIMAL_RE.test(params.wireOnChainRevokedAt) &&
    BigInt(params.wireOnChainRevokedAt) > 0n
      ? Number(BigInt(params.wireOnChainRevokedAt))
      : undefined;
  const revokedAtSec = params.rpcOnChainRevokedAt ?? wireRevokedAt;
  if (revokedAtSec !== undefined) {
    if (params.effectiveAsOf === undefined) {
      return false;
    }
    return revokedAtSec > params.effectiveAsOf.seconds;
  }
  return params.wireStatus === "attested";
}

function derivePlanOrderAsOf(pack: StoreComplianceProofPack, planId: Hex): number | undefined {
  const target = planId.toLowerCase();
  let latest: number | undefined;
  for (const order of pack.orders) {
    if (order.planId.toLowerCase() !== target) {
      continue;
    }
    const raw = order.registeredAt?.blockTimestamp;
    if (raw === undefined) {
      continue;
    }
    const parsed = parseTimestamp(raw);
    if (parsed !== undefined && (latest === undefined || parsed.seconds > latest)) {
      latest = parsed.seconds;
    }
  }
  return latest;
}

function deriveParticipantOrderAsOf(
  pack: StoreComplianceProofPack,
  participant: StoreComplianceProofParticipant,
): number | undefined {
  const roleOrderKeys = new Set(
    participant.roles.map((r) => `${r.planId.toLowerCase()}:${r.orderId.toLowerCase()}`),
  );
  let latestRegistered: number | undefined;
  let latestMilestone: number | undefined;
  const participantAccountLower = participant.account?.toLowerCase();

  for (const order of pack.orders) {
    const key = `${order.planId.toLowerCase()}:${order.orderId.toLowerCase()}`;
    const inRole = roleOrderKeys.has(key);
    if (inRole && order.registeredAt?.blockTimestamp !== undefined) {
      const parsed = parseTimestamp(order.registeredAt.blockTimestamp);
      if (parsed !== undefined && (latestRegistered === undefined || parsed.seconds > latestRegistered)) {
        latestRegistered = parsed.seconds;
      }
    }
    for (const milestone of order.milestones) {
      if (
        !inRole &&
        (participantAccountLower === undefined ||
          milestone.submitter.toLowerCase() !== participantAccountLower)
      ) {
        continue;
      }
      if (milestone.provenance.blockTimestamp !== undefined) {
        const parsed = parseTimestamp(milestone.provenance.blockTimestamp);
        if (
          parsed !== undefined &&
          (latestMilestone === undefined || parsed.seconds > latestMilestone)
        ) {
          latestMilestone = parsed.seconds;
        }
      }
    }
  }

  return latestRegistered ?? latestMilestone;
}

function formatKybPackError(
  error: string,
  sid: Hex,
  version: number,
  expectedUid?: Hex,
): string {
  if (
    error === "kyb_revoked_onchain" ||
    error === "kyb_onchain_revocation_timestamp_invalid" ||
    error === "kyb_revocation_status_inconsistent" ||
    error === "kyb_onchain_revocation_read_invalid" ||
    error === "kyb_onchain_revocation_not_found" ||
    error === "kyb_onchain_revocation_timestamp_mismatch"
  ) {
    return `${error}:${expectedUid ?? `${sid}:${version}`}`;
  }
  return `${error}:${sid}:${version}`;
}

function formatKyzPackError(
  error: string,
  planId: Hex,
  version: number,
  expectedUid?: Hex,
): string {
  if (
    error === "zhixu_attestation_revoked_onchain" ||
    error === "zhixu_attestation_onchain_revocation_timestamp_invalid" ||
    error === "zhixu_attestation_revocation_status_inconsistent" ||
    error === "zhixu_attestation_onchain_revocation_read_invalid" ||
    error === "zhixu_attestation_onchain_revocation_not_found" ||
    error === "zhixu_attestation_onchain_revocation_timestamp_mismatch"
  ) {
    return `${error}:${expectedUid ?? `${planId}:${version}`}`;
  }
  return `${error}:${planId}:${version}`;
}

function isGlobalOptionError(error: string): boolean {
  return (
    error === "invalid_anchor_verification_options" ||
    error === "invalid_as_of_option" ||
    error === "invalid_trusted_ca_addresses"
  );
}

function parseSignalResult(raw: unknown):
  | { readonly exists: boolean; readonly payloadHash: Hex; readonly submitter: Address }
  | undefined {
  let exists: unknown;
  let payloadHash: unknown;
  let submitter: unknown;
  if (Array.isArray(raw) && raw.length >= 5) {
    exists = raw[0];
    payloadHash = raw[1];
    submitter = raw[4];
  } else if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    exists = record["exists"];
    payloadHash = record["payloadHash"];
    submitter = record["submitter"];
  } else {
    return undefined;
  }
  if (
    typeof exists !== "boolean" ||
    !isBytes32(payloadHash) ||
    typeof submitter !== "string" ||
    !isAddress(submitter, { strict: false })
  ) {
    return undefined;
  }
  return { exists, payloadHash, submitter: submitter as Address };
}

function parseStageFileResult(
  raw: unknown,
): { readonly exists: boolean; readonly payload: Hex } | undefined {
  let exists: unknown;
  let payload: unknown;
  if (Array.isArray(raw) && raw.length >= 2) {
    exists = raw[0];
    payload = raw[1];
  } else if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    exists = record["exists"];
    payload = record["payload"];
  } else {
    return undefined;
  }
  if (typeof exists !== "boolean" || !isEvenHexBytes(payload)) {
    return undefined;
  }
  return { exists, payload };
}

function parseDockLinkResult(raw: unknown):
  | {
      readonly dkid: Hex;
      readonly fromPlanId: Hex;
      readonly fromOrderId: Hex;
      readonly toPlanId: Hex;
      readonly toOrderId: Hex;
      readonly toStageId: Hex;
      readonly exists: boolean;
    }
  | undefined {
  let dkid: unknown;
  let fromPlanId: unknown;
  let fromOrderId: unknown;
  let toPlanId: unknown;
  let toOrderId: unknown;
  let toStageId: unknown;
  let exists: unknown;
  if (Array.isArray(raw) && raw.length >= 9) {
    dkid = raw[0];
    fromPlanId = raw[1];
    fromOrderId = raw[2];
    toPlanId = raw[3];
    toOrderId = raw[4];
    toStageId = raw[5];
    exists = raw[8];
  } else if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    dkid = record["dkid"];
    fromPlanId = record["fromPlanId"];
    fromOrderId = record["fromOrderId"];
    toPlanId = record["toPlanId"];
    toOrderId = record["toOrderId"];
    toStageId = record["toStageId"];
    exists = record["exists"];
  } else {
    return undefined;
  }
  if (
    !isBytes32(dkid) ||
    !isBytes32(fromPlanId) ||
    !isBytes32(fromOrderId) ||
    !isBytes32(toPlanId) ||
    !isBytes32(toOrderId) ||
    !isBytes32(toStageId) ||
    typeof exists !== "boolean"
  ) {
    return undefined;
  }
  return { dkid, fromPlanId, fromOrderId, toPlanId, toOrderId, toStageId, exists };
}

async function executeChainBatch(
  reader: ChainFactsReader,
  calls: readonly ChainBatchCall[],
  multicallAddress?: Address,
): Promise<{ readonly results?: readonly ChainBatchCallResult[]; readonly batchError?: string }> {
  if (calls.length === 0) {
    return { results: [] };
  }
  if (typeof reader.multicall === "function") {
    try {
      const rawResults = await reader.multicall({
        contracts: calls,
        allowFailure: true,
        ...(multicallAddress !== undefined ? { multicallAddress } : {}),
      });
      if (rawResults.length !== calls.length) {
        return { batchError: "chain_verification_multicall_length_mismatch" };
      }
      return { results: rawResults };
    } catch {
      return { batchError: "chain_verification_multicall_failed" };
    }
  }
  const results = await Promise.all(
    calls.map(async (call): Promise<ChainBatchCallResult> => {
      try {
        const result = await reader.readContract(call);
        return { status: "success", result };
      } catch (error) {
        return { status: "failure", error };
      }
    }),
  );
  return { results };
}

async function verifyChainFacts(
  pack: StoreComplianceProofPack,
  config: VerifyChainFactsOptions,
): Promise<readonly string[]> {
  const chainErrors: string[] = [];

  if (!isNonZeroAddress(config.stateMachineAddress)) {
    chainErrors.push("chain_verification_invalid_state_machine_address");
    return chainErrors;
  }

  let dockControllerAddress: Address | undefined;
  if (pack.dockLinks.length > 0) {
    if (config.dockControllerAddress === undefined) {
      chainErrors.push("chain_verification_missing_dock_controller");
    } else if (!isNonZeroAddress(config.dockControllerAddress)) {
      chainErrors.push("chain_verification_invalid_dock_controller_address");
    } else {
      dockControllerAddress = config.dockControllerAddress;
    }
  }

  let identityRegistryAddress: Address | undefined;
  if (pack.participants.length > 0) {
    if (config.identityRegistryAddress !== undefined) {
      if (!isNonZeroAddress(config.identityRegistryAddress)) {
        chainErrors.push("chain_verification_invalid_identity_registry_address");
      } else {
        identityRegistryAddress = config.identityRegistryAddress;
      }
    } else {
      try {
        const resolved = await config.publicClient.readContract({
          address: config.stateMachineAddress,
          abi: STATE_MACHINE_ABI,
          functionName: "identityRegistry",
          args: [],
        });
        if (!isNonZeroAddress(resolved)) {
          chainErrors.push("chain_verification_identity_registry_read_failed");
        } else {
          identityRegistryAddress = resolved;
        }
      } catch {
        chainErrors.push("chain_verification_identity_registry_read_failed");
      }
    }
  }

  const calls: ChainBatchCall[] = [];
  const validators: Array<(entry: ChainBatchCallResult) => void> = [];

  if (identityRegistryAddress !== undefined) {
    for (const participant of pack.participants) {
      calls.push({
        address: identityRegistryAddress,
        abi: IDENTITY_REGISTRY_ABI,
        functionName: "accountOf",
        args: [participant.sid],
      });
      validators.push((entry) => {
        if (
          entry.status !== "success" ||
          typeof entry.result !== "string" ||
          !isAddress(entry.result, { strict: false })
        ) {
          chainErrors.push(`chain_participant_account_read_failed:${participant.sid}`);
          return;
        }
        const onChainAccount = entry.result.toLowerCase();
        if (participant.account === undefined) {
          if (onChainAccount === ZERO_ADDRESS) {
            chainErrors.push(`chain_participant_not_registered:${participant.sid}`);
          } else {
            chainErrors.push(`chain_participant_account_mismatch:${participant.sid}`);
          }
          return;
        }
        if (onChainAccount === ZERO_ADDRESS || onChainAccount !== participant.account.toLowerCase()) {
          chainErrors.push(`chain_participant_account_mismatch:${participant.sid}`);
        }
      });
    }
  }

  const planHashByPlanId = new Map<string, Hex | null>();
  const uniquePlanIds: Hex[] = [];
  const seenPlanIdSet = new Set<string>();
  const registerPlanId = (planId: Hex): void => {
    const key = planId.toLowerCase();
    if (!seenPlanIdSet.has(key)) {
      seenPlanIdSet.add(key);
      uniquePlanIds.push(planId);
    }
  };
  for (const plan of pack.plans) {
    registerPlanId(plan.planId);
  }
  for (const order of pack.orders) {
    registerPlanId(order.planId);
  }

  for (const planId of uniquePlanIds) {
    const key = planId.toLowerCase();
    calls.push({
      address: config.stateMachineAddress,
      abi: STATE_MACHINE_ABI,
      functionName: "planHash",
      args: [planId],
    });
    validators.push((entry) => {
      if (entry.status !== "success" || !isBytes32(entry.result)) {
        planHashByPlanId.set(key, null);
        chainErrors.push(`chain_plan_hash_read_failed:${planId}`);
      } else {
        planHashByPlanId.set(key, entry.result.toLowerCase() as Hex);
      }
    });
  }

  const planPublisherByPlanId = new Map<string, Address | null>();
  const seenPlanPublisherSet = new Set<string>();
  for (const plan of pack.plans) {
    const key = plan.planId.toLowerCase();
    if (seenPlanPublisherSet.has(key)) {
      continue;
    }
    seenPlanPublisherSet.add(key);
    calls.push({
      address: config.stateMachineAddress,
      abi: STATE_MACHINE_ABI,
      functionName: "planPublisher",
      args: [plan.planId],
    });
    validators.push((entry) => {
      if (
        entry.status !== "success" ||
        typeof entry.result !== "string" ||
        !isAddress(entry.result, { strict: false })
      ) {
        planPublisherByPlanId.set(key, null);
        chainErrors.push(`chain_plan_publisher_read_failed:${plan.planId}`);
      } else {
        planPublisherByPlanId.set(key, entry.result.toLowerCase() as Address);
      }
    });
  }

  const seenOrderKeys = new Set<string>();
  const orderChecks: Array<{ readonly planId: Hex; readonly orderId: Hex }> = [];
  const registerOrderCheck = (planId: Hex, orderId: Hex): void => {
    const key = `${planId.toLowerCase()}:${orderId.toLowerCase()}`;
    if (!seenOrderKeys.has(key)) {
      seenOrderKeys.add(key);
      orderChecks.push({ planId, orderId });
    }
  };
  registerOrderCheck(pack.rootOrder.planId, pack.rootOrder.orderId);
  for (const order of pack.orders) {
    registerOrderCheck(order.planId, order.orderId);
  }

  for (const { planId, orderId } of orderChecks) {
    calls.push({
      address: config.stateMachineAddress,
      abi: STATE_MACHINE_ABI,
      functionName: "orderExists",
      args: [planId, orderId],
    });
    validators.push((entry) => {
      if (entry.status !== "success" || typeof entry.result !== "boolean") {
        chainErrors.push(`chain_order_exists_read_failed:${planId}:${orderId}`);
      } else if (entry.result !== true) {
        chainErrors.push(`chain_order_not_found:${planId}:${orderId}`);
      }
    });
  }

  for (const order of pack.orders) {
    for (const milestone of order.milestones) {
      calls.push({
        address: config.stateMachineAddress,
        abi: STATE_MACHINE_ABI,
        functionName: "getSignal",
        args: [order.planId, order.orderId, milestone.sourceId, milestone.signalId],
      });
      validators.push((entry) => {
        if (entry.status !== "success") {
          chainErrors.push(
            `chain_signal_read_failed:${order.orderId}:${milestone.sourceId}:${milestone.signalId}`,
          );
          return;
        }
        const parsed = parseSignalResult(entry.result);
        if (parsed === undefined) {
          chainErrors.push(
            `chain_signal_read_failed:${order.orderId}:${milestone.sourceId}:${milestone.signalId}`,
          );
          return;
        }
        if (!parsed.exists) {
          chainErrors.push(
            `chain_signal_not_found:${order.orderId}:${milestone.sourceId}:${milestone.signalId}`,
          );
          return;
        }
        if (parsed.submitter.toLowerCase() !== milestone.submitter.toLowerCase()) {
          chainErrors.push(
            `chain_signal_submitter_mismatch:${order.orderId}:${milestone.sourceId}:${milestone.signalId}`,
          );
        }
        if (parsed.payloadHash.toLowerCase() !== milestone.payloadHash.toLowerCase()) {
          chainErrors.push(
            `chain_signal_payload_hash_mismatch:${order.orderId}:${milestone.sourceId}:${milestone.signalId}`,
          );
        }
      });
    }
  }

  for (const fp of pack.documentFingerprints) {
    calls.push({
      address: config.stateMachineAddress,
      abi: STATE_MACHINE_ABI,
      functionName: "getStageFile",
      args: [fp.planId, fp.orderId, fp.stageId, fp.fileKey],
    });
    validators.push((entry) => {
      if (entry.status !== "success") {
        chainErrors.push(`chain_stage_file_read_failed:${fp.orderId}:${fp.stageId}:${fp.fileKey}`);
        return;
      }
      const parsed = parseStageFileResult(entry.result);
      if (parsed === undefined) {
        chainErrors.push(`chain_stage_file_read_failed:${fp.orderId}:${fp.stageId}:${fp.fileKey}`);
        return;
      }
      if (!parsed.exists) {
        chainErrors.push(`chain_stage_file_not_found:${fp.orderId}:${fp.stageId}:${fp.fileKey}`);
        return;
      }
      if (parsed.payload.toLowerCase() !== fp.payload.toLowerCase()) {
        chainErrors.push(
          `chain_stage_file_payload_mismatch:${fp.orderId}:${fp.stageId}:${fp.fileKey}`,
        );
      }
    });
  }

  if (dockControllerAddress !== undefined) {
    for (const link of pack.dockLinks) {
      calls.push({
        address: dockControllerAddress,
        abi: DOCK_CONTROLLER_ABI,
        functionName: "getLink",
        args: [link.linkId],
      });
      validators.push((entry) => {
        if (entry.status !== "success") {
          chainErrors.push(`chain_dock_link_read_failed:${link.linkId}`);
          return;
        }
        const parsed = parseDockLinkResult(entry.result);
        if (parsed === undefined) {
          chainErrors.push(`chain_dock_link_read_failed:${link.linkId}`);
          return;
        }
        if (!parsed.exists) {
          chainErrors.push(`chain_dock_link_not_found:${link.linkId}`);
          return;
        }
        if (
          parsed.dkid.toLowerCase() !== link.dkid.toLowerCase() ||
          parsed.fromPlanId.toLowerCase() !== link.fromPlanId.toLowerCase() ||
          parsed.fromOrderId.toLowerCase() !== link.fromOrderId.toLowerCase() ||
          parsed.toPlanId.toLowerCase() !== link.toPlanId.toLowerCase() ||
          parsed.toOrderId.toLowerCase() !== link.toOrderId.toLowerCase() ||
          parsed.toStageId.toLowerCase() !== link.toStageId.toLowerCase()
        ) {
          chainErrors.push(`chain_dock_link_mismatch:${link.linkId}`);
        }
      });
    }
  }

  const batch = await executeChainBatch(config.publicClient, calls, config.multicallAddress);
  if (batch.batchError !== undefined || batch.results === undefined) {
    chainErrors.push(batch.batchError ?? "chain_verification_multicall_failed");
    return chainErrors;
  }

  for (let i = 0; i < validators.length; i += 1) {
    validators[i]!(batch.results[i]!);
  }

  for (const plan of pack.plans) {
    const key = plan.planId.toLowerCase();
    const onChainPlanHash = planHashByPlanId.get(key);
    if (
      onChainPlanHash !== undefined &&
      onChainPlanHash !== null &&
      (onChainPlanHash === ZERO_BYTES32 || onChainPlanHash !== plan.planHash.toLowerCase())
    ) {
      chainErrors.push(`chain_plan_hash_mismatch:${plan.planId}`);
    }
    const onChainPublisher = planPublisherByPlanId.get(key);
    if (
      onChainPublisher !== undefined &&
      onChainPublisher !== null &&
      (onChainPublisher === ZERO_ADDRESS ||
        (plan.publisher !== undefined && onChainPublisher !== plan.publisher.toLowerCase()))
    ) {
      chainErrors.push(`chain_plan_publisher_mismatch:${plan.planId}`);
    }
  }

  for (const order of pack.orders) {
    const onChainPlanHash = planHashByPlanId.get(order.planId.toLowerCase());
    if (onChainPlanHash === undefined || onChainPlanHash === null) {
      continue;
    }
    if (
      onChainPlanHash === ZERO_BYTES32 ||
      (order.planHash !== undefined && onChainPlanHash !== order.planHash.toLowerCase())
    ) {
      chainErrors.push(`chain_order_plan_hash_mismatch:${order.planId}:${order.orderId}`);
    }
  }

  return chainErrors;
}

function receiptMatchesPackOrderContext(
  pack: StoreComplianceProofPack,
  receipt: StoreDisclosureReceipt,
): boolean {
  const receiptPlanLower = receipt.planId.toLowerCase();
  const receiptOrderLower = receipt.orderId.toLowerCase();
  const hasPlan = receiptPlanLower !== ZERO_BYTES32;
  const hasOrder = receiptOrderLower !== ZERO_BYTES32;

  if (!hasPlan && !hasOrder) {
    return true;
  }
  if (!hasPlan && hasOrder) {
    return false;
  }
  if (hasPlan && !hasOrder) {
    if (pack.rootOrder.planId.toLowerCase() === receiptPlanLower) {
      return true;
    }
    if (pack.orders.some((o) => o.planId.toLowerCase() === receiptPlanLower)) {
      return true;
    }
    return pack.plans.some((p) => p.planId.toLowerCase() === receiptPlanLower);
  }
  if (
    pack.rootOrder.planId.toLowerCase() === receiptPlanLower &&
    pack.rootOrder.orderId.toLowerCase() === receiptOrderLower
  ) {
    return true;
  }
  return pack.orders.some(
    (o) =>
      o.planId.toLowerCase() === receiptPlanLower &&
      o.orderId.toLowerCase() === receiptOrderLower,
  );
}

export async function verifyComplianceProofPack(
  pack: StoreComplianceProofPack,
  options?: VerifyComplianceOptions,
): Promise<ComplianceProofPackVerificationResult> {
  const errors: string[] = [];
  const onChainRevokedUids: Hex[] = [];
  const onChainRevokedUidSet = new Set<string>();
  const untrustedParticipantSids: Hex[] = [];
  const untrustedPlanIds: Hex[] = [];
  const disclosureReceiptAnchoredAtById: Record<string, number> = {};

  const recordRevokedUid = (uid: Hex): void => {
    const key = uid.toLowerCase();
    if (!onChainRevokedUidSet.has(key)) {
      onChainRevokedUidSet.add(key);
      onChainRevokedUids.push(uid);
    }
  };

  if (hasPartialAnchorOptions(options)) {
    pushUnique(errors, "invalid_anchor_verification_options");
  }
  if (options?.asOf !== undefined && parseTimestamp(options.asOf) === undefined) {
    pushUnique(errors, "invalid_as_of_option");
  }
  const trustedCaWhitelist = parseAddressWhitelist(options?.trustedCaAddresses);
  if (trustedCaWhitelist.kind === "invalid") {
    pushUnique(errors, "invalid_trusted_ca_addresses");
  }
  const expectedAnchorers = parseAddressWhitelist(options?.expectedAnchorers);
  if (expectedAnchorers.kind === "invalid") {
    pushUnique(errors, "invalid_anchor_verification_options");
  }

  const { packHash, disclosureReceipts, ...packBody } = pack;
  const computedPackHash = computeCanonicalPayloadHash(packBody);
  if (computedPackHash !== packHash.toLowerCase()) {
    errors.push("proof_pack_hash_mismatch");
  }

  const planByIdLower = new Map<string, StoreComplianceProofPack["plans"][number]>();
  for (const plan of pack.plans) {
    planByIdLower.set(plan.planId.toLowerCase(), plan);
    if (plan.descriptor !== undefined) {
      if (
        !plan.publisher ||
        plan.descriptor.registeredBy.toLowerCase() !== plan.publisher.toLowerCase()
      ) {
        errors.push(`plan_descriptor_publisher_mismatch:${plan.planId}`);
      } else {
        try {
          const typed = buildZhixuRecordTypedData({
            chainId: pack.chainId,
            planId: plan.planId,
            planHash: plan.planHash,
            version: plan.descriptor.version,
            displayName: plan.descriptor.displayName,
            regions: plan.descriptor.regions,
            categories: plan.descriptor.categories,
            capabilities: plan.descriptor.capabilities,
            ...(plan.descriptor.descriptorUri !== undefined
              ? { descriptorUri: plan.descriptor.descriptorUri }
              : {}),
            ...(plan.descriptor.descriptorHash !== undefined
              ? { descriptorHash: plan.descriptor.descriptorHash }
              : {}),
            registeredBy: plan.descriptor.registeredBy,
          });
          const verdict = await verifyTypedDataSignature(
            {
              address: typed.message.registeredBy,
              domain: typed.domain,
              types: typed.types,
              primaryType: typed.primaryType,
              message: typed.message,
              signature: plan.descriptor.signature,
            },
            options,
          );
          if (verdict === "eip1271_rpc_required") {
            errors.push(`plan_descriptor_eip1271_rpc_required:${plan.planId}`);
          } else if (verdict !== "valid") {
            errors.push(`plan_descriptor_signature_invalid:${plan.planId}`);
          }
        } catch {
          errors.push(`plan_descriptor_signature_error:${plan.planId}`);
        }
      }
    }

    const planEffectiveAsOf = options?.asOf ?? derivePlanOrderAsOf(pack, plan.planId);
    const planAttestationOptions: VerifyComplianceOptions = {
      ...options,
      ...(planEffectiveAsOf !== undefined ? { asOf: planEffectiveAsOf } : {}),
    };

    let hasTrustedValidKyz = false;
    for (const attestation of plan.attestations) {
      const detailed = await verifyZhixuAttestationDetailed(
        {
          chainId: pack.chainId,
          planId: plan.planId,
          planHash: plan.planHash,
          attestation,
          ...(plan.descriptor?.descriptorHash !== undefined
            ? { currentDescriptorHash: plan.descriptor.descriptorHash }
            : {}),
        },
        planAttestationOptions,
      );
      const { result } = detailed;
      if (result.onChainRevokedAt !== undefined && result.expectedUid !== undefined) {
        recordRevokedUid(result.expectedUid);
      }

      for (const err of result.errors) {
        if (isGlobalOptionError(err)) {
          pushUnique(errors, err);
          continue;
        }
        if (trustedCaWhitelist.kind === "present") {
          if (isLifecycleError(err)) {
            if (result.trusted === true && err === "zhixu_attestation_revoked_onchain") {
              errors.push(
                formatKyzPackError(err, plan.planId, attestation.version, result.expectedUid),
              );
            }
            continue;
          }
        }
        errors.push(formatKyzPackError(err, plan.planId, attestation.version, result.expectedUid));
      }

      if (
        trustedCaWhitelist.kind === "present" &&
        result.trusted === true &&
        isAttestationActiveAtAsOf({
          valid: result.valid,
          signedStatus: detailed.signedStatus,
          wireStatus: attestation.status,
          ...(attestation.onChainRevokedAt !== undefined
            ? { wireOnChainRevokedAt: attestation.onChainRevokedAt }
            : {}),
          ...(result.onChainRevokedAt !== undefined
            ? { rpcOnChainRevokedAt: result.onChainRevokedAt }
            : {}),
          ...(detailed.effectiveAsOf !== undefined ? { effectiveAsOf: detailed.effectiveAsOf } : {}),
        })
      ) {
        hasTrustedValidKyz = true;
      }
    }

    if (trustedCaWhitelist.kind === "present" && !hasTrustedValidKyz) {
      untrustedPlanIds.push(plan.planId);
      errors.push(`plan_no_trusted_kyz:${plan.planId}`);
    }
  }

  for (const order of pack.orders) {
    const plan = planByIdLower.get(order.planId.toLowerCase());
    if (plan !== undefined) {
      if (
        order.planHash !== undefined &&
        order.planHash.toLowerCase() !== plan.planHash.toLowerCase()
      ) {
        errors.push(`order_plan_hash_mismatch:${order.planId}:${order.orderId}`);
      }
    } else if (trustedCaWhitelist.kind === "present") {
      if (!untrustedPlanIds.some((id) => id.toLowerCase() === order.planId.toLowerCase())) {
        untrustedPlanIds.push(order.planId);
        errors.push(`plan_no_trusted_kyz:${order.planId}`);
      }
    }
  }

  for (const participant of pack.participants) {
    if (participant.profile !== undefined) {
      const profileCheck = await verifySupplierProfile(
        {
          chainId: pack.chainId,
          sid: participant.sid,
          ...(participant.account !== undefined ? { account: participant.account } : {}),
          profile: participant.profile,
        },
        options,
      );
      for (const err of profileCheck.errors) {
        errors.push(`${err}:${participant.sid}`);
      }
    }

    const participantEffectiveAsOf = options?.asOf ?? deriveParticipantOrderAsOf(pack, participant);
    const participantKybOptions: VerifyComplianceOptions = {
      ...options,
      ...(participantEffectiveAsOf !== undefined ? { asOf: participantEffectiveAsOf } : {}),
    };

    let hasTrustedValidKyb = false;
    for (const kyb of participant.kybAttestations) {
      const detailed = await verifySupplierKybAttestationDetailed(
        {
          chainId: pack.chainId,
          sid: participant.sid,
          attestation: kyb,
        },
        participantKybOptions,
      );
      const { result } = detailed;
      if (result.onChainRevokedAt !== undefined && result.expectedUid !== undefined) {
        recordRevokedUid(result.expectedUid);
      }

      for (const err of result.errors) {
        if (isGlobalOptionError(err)) {
          pushUnique(errors, err);
          continue;
        }
        if (trustedCaWhitelist.kind === "present") {
          if (isLifecycleError(err)) {
            if (result.trusted === true && err === "kyb_revoked_onchain") {
              errors.push(
                formatKybPackError(err, participant.sid, kyb.version, result.expectedUid),
              );
            }
            continue;
          }
        }
        errors.push(formatKybPackError(err, participant.sid, kyb.version, result.expectedUid));
      }

      if (
        trustedCaWhitelist.kind === "present" &&
        result.trusted === true &&
        isAttestationActiveAtAsOf({
          valid: result.valid,
          signedStatus: detailed.signedStatus,
          wireStatus: kyb.status,
          ...(kyb.onChainRevokedAt !== undefined
            ? { wireOnChainRevokedAt: kyb.onChainRevokedAt }
            : {}),
          ...(result.onChainRevokedAt !== undefined
            ? { rpcOnChainRevokedAt: result.onChainRevokedAt }
            : {}),
          ...(detailed.effectiveAsOf !== undefined ? { effectiveAsOf: detailed.effectiveAsOf } : {}),
        })
      ) {
        hasTrustedValidKyb = true;
      }
    }

    if (trustedCaWhitelist.kind === "present" && !hasTrustedValidKyb) {
      untrustedParticipantSids.push(participant.sid);
      errors.push(`participant_no_trusted_kyb:${participant.sid}`);
    }
  }

  for (const receipt of disclosureReceipts) {
    if (receipt.chainId !== pack.chainId) {
      errors.push("disclosure_receipt_chain_id_mismatch");
    }
    if (receipt.scope !== "profile") {
      errors.push("disclosure_receipt_scope_mismatch");
    }
    if (!receiptMatchesPackOrderContext(pack, receipt)) {
      errors.push("disclosure_receipt_order_context_mismatch");
    }
    const receiptCheck = await verifyDisclosureReceiptInclusion(receipt, options);
    if (!receiptCheck.valid) {
      for (const err of receiptCheck.errors) {
        if (err === "invalid_anchor_verification_options") {
          pushUnique(errors, err);
        } else {
          errors.push(err);
        }
      }
    }
    if (receiptCheck.anchoredAt !== undefined) {
      disclosureReceiptAnchoredAtById[receipt.receiptId.toLowerCase()] = receiptCheck.anchoredAt;
    }
  }

  let chainFactsVerified = false;
  if (options?.chainVerification !== undefined) {
    const chainErrors = await verifyChainFacts(pack, options.chainVerification);
    errors.push(...chainErrors);
    chainFactsVerified = chainErrors.length === 0;
  }

  return {
    valid: errors.length === 0,
    errors,
    computedPackHash,
    onChainRevokedUids,
    chainFactsVerified,
    untrustedParticipantSids,
    untrustedPlanIds,
    disclosureReceiptAnchoredAtById,
  };
}

export function verifyZhixuDescriptorDocument(
  raw: Uint8Array | string,
  expectedDescriptorHash: Hex,
): ZhixuDescriptorParseResult {
  return parseZhixuDescriptorDocument(raw, expectedDescriptorHash);
}
