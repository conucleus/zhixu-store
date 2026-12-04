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
  readonly signedStatus?: "attested" | "revoked";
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
  readonly signedStatus?: "attested" | "revoked";
}

export interface ComplianceProofPackVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly computedPackHash: Hex;
  readonly onChainRevokedUids: readonly Hex[];
  readonly chainFactsVerified: boolean;
  readonly trustedCaChecked: boolean;
  readonly trustedPlanIds: readonly Hex[];
  readonly trustedParticipantSids: readonly Hex[];
  readonly untrustedParticipantSids: readonly Hex[];
  readonly untrustedPlanIds: readonly Hex[];
  readonly disclosureReceiptAnchoredAtById: Readonly<Record<string, number>>;
  readonly disclosureReceiptVerificationsById: Readonly<
    Record<string, DisclosureReceiptVerificationResult>
  >;
}

export type SignatureVerdict = "valid" | "invalid" | "eip1271_rpc_required";

export interface TypedDataSignatureVerifyOptions {
  readonly publicClient?: ComplianceAnchorReader;
  readonly eip1271Verifier?: VerifyComplianceOptions["eip1271Verifier"];
}

export interface AttestationCryptoVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly expectedUid?: Hex;
  readonly uidValid: boolean;
  readonly signatureValid: boolean;
  readonly signedStatus?: "attested" | "revoked";
}

export interface DisclosureReceiptCryptoVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly expectedLeaf?: Hex;
}

export interface SignedRevocationCandidate {
  readonly caAddress: Address;
  readonly version: number;
  readonly attestedAt: string;
  readonly signatureValid: boolean;
  readonly uidValid: boolean;
  readonly signedStatus: "attested" | "revoked" | undefined;
}

const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/u;
const EVEN_HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/u;
const DECIMAL_RE = /^[0-9]+$/u;
const ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2})))?$/u;

interface ParsedTimestamp {
  readonly seconds: number;
  readonly ms: number;
}

type AddressWhitelistParse =
  | { readonly kind: "omitted" }
  | { readonly kind: "invalid" }
  | { readonly kind: "present"; readonly set: ReadonlySet<string> };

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
  readonly signatureValid: boolean;
  readonly uidValid: boolean;
  readonly signedStatus: "attested" | "revoked" | undefined;
  readonly effectiveAsOf: ParsedTimestamp | undefined;
}

interface ChainFactsVerificationOutput {
  readonly errors: readonly string[];
  readonly latestSubmittedAtByOrderKey: ReadonlyMap<string, number>;
  readonly latestSubmittedAtByPlanId: ReadonlyMap<string, number>;
  readonly latestSubmittedAtBySubmitter: ReadonlyMap<string, number>;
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
  const hasClient = Boolean(options?.publicClient);
  const hasAnchor = options?.anchorAddress !== undefined;
  if (hasClient !== hasAnchor) {
    return true;
  }
  if (hasAnchor && !isNonZeroAddress(options.anchorAddress)) {
    return true;
  }
  return false;
}

function hasValidAnchorOptions(options?: VerifyComplianceOptions): boolean {
  return Boolean(options?.publicClient) && isNonZeroAddress(options?.anchorAddress);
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
  const match = ISO_TIMESTAMP_RE.exec(trimmed);
  if (match === null) {
    return undefined;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return undefined;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return undefined;
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = match[6] !== undefined ? Number(match[6]) : 0;
    if (hour > 23 || minute > 59 || second > 59) {
      return undefined;
    }
  }
  if (match[7] !== undefined) {
    const tzHour = Number(match[8]);
    const tzMin = Number(match[9]);
    if (tzHour > 23 || tzMin > 59) {
      return undefined;
    }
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
    if (!isNonZeroAddress(addr)) {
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

export async function verifyTypedDataSignature(
  params: {
    readonly address: Address;
    readonly domain: Parameters<typeof verifyTypedData>[0]["domain"];
    readonly types: Parameters<typeof verifyTypedData>[0]["types"];
    readonly primaryType: string;
    readonly message: Record<string, unknown>;
    readonly signature: Hex;
  },
  options?: TypedDataSignatureVerifyOptions,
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

export async function verifySupplierKybAttestationCrypto(
  input: VerifySupplierKybAttestationInput,
  options?: TypedDataSignatureVerifyOptions,
): Promise<AttestationCryptoVerificationResult> {
  const errors: string[] = [];
  const { chainId, sid, attestation } = input;

  let expectedUid: Hex | undefined;
  let uidValid = false;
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
    } else {
      uidValid = true;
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
  let signatureValid = false;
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
        signatureValid = true;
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

  return {
    valid: errors.length === 0,
    errors,
    ...(expectedUid !== undefined ? { expectedUid } : {}),
    uidValid,
    signatureValid,
    ...(signedStatus !== undefined ? { signedStatus } : {}),
  };
}

async function verifySupplierKybAttestationDetailed(
  input: VerifySupplierKybAttestationInput,
  options?: VerifyComplianceOptions,
  internalOptions?: { readonly requireAsOfForExpiring?: boolean },
): Promise<DetailedAttestationResult<SupplierKybAttestationVerificationResult>> {
  const errors: string[] = [];
  const { attestation } = input;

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

  const crypto = await verifySupplierKybAttestationCrypto(input, options);
  errors.push(...crypto.errors);

  const hasExpiresAt =
    attestation.expiresAt !== undefined && attestation.expiresAt.trim().length > 0;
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
  } else if (
    options?.asOf === undefined &&
    hasExpiresAt &&
    crypto.signedStatus !== "revoked" &&
    (trustedCaWhitelist.kind === "present" || internalOptions?.requireAsOfForExpiring === true)
  ) {
    errors.push("as_of_required_for_expiring_attestation");
  }

  let onChainRevokedAt: number | undefined;
  if (
    crypto.expectedUid !== undefined &&
    hasValidAnchorOptions(options) &&
    options?.publicClient &&
    options.anchorAddress
  ) {
    const rawRevoked = await options.publicClient.readContract({
      address: options.anchorAddress,
      abi: COMPLIANCE_ANCHOR_ABI,
      functionName: "attestationRevokedAt",
      args: [attestation.registrarAccount, crypto.expectedUid],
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
      ...(crypto.expectedUid !== undefined ? { expectedUid: crypto.expectedUid } : {}),
      ...(onChainRevokedAt !== undefined ? { onChainRevokedAt } : {}),
      ...(trusted !== undefined ? { trusted } : {}),
      ...(crypto.signedStatus !== undefined ? { signedStatus: crypto.signedStatus } : {}),
    },
    signatureValid: crypto.signatureValid,
    uidValid: crypto.uidValid,
    signedStatus: crypto.signedStatus,
    effectiveAsOf,
  };
}

export async function verifySupplierKybAttestation(
  input: VerifySupplierKybAttestationInput,
  options?: VerifyComplianceOptions,
): Promise<SupplierKybAttestationVerificationResult> {
  return (await verifySupplierKybAttestationDetailed(input, options)).result;
}

export async function verifyZhixuAttestationCrypto(
  input: Omit<VerifyZhixuAttestationInput, "currentDescriptorHash">,
  options?: TypedDataSignatureVerifyOptions,
): Promise<AttestationCryptoVerificationResult> {
  const errors: string[] = [];
  const { chainId, planId, planHash, attestation } = input;

  let expectedUid: Hex | undefined;
  let uidValid = false;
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
    } else {
      uidValid = true;
    }
  } catch {
    errors.push("zhixu_attestation_uid_invalid");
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
  let signatureValid = false;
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
        signatureValid = true;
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

  return {
    valid: errors.length === 0,
    errors,
    ...(expectedUid !== undefined ? { expectedUid } : {}),
    uidValid,
    signatureValid,
    ...(signedStatus !== undefined ? { signedStatus } : {}),
  };
}

async function verifyZhixuAttestationDetailed(
  input: VerifyZhixuAttestationInput,
  options?: VerifyComplianceOptions,
  internalOptions?: { readonly requireAsOfForExpiring?: boolean },
): Promise<DetailedAttestationResult<ZhixuAttestationVerificationResult>> {
  const errors: string[] = [];
  const { attestation, currentDescriptorHash } = input;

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

  const crypto = await verifyZhixuAttestationCrypto(input, options);
  errors.push(...crypto.errors);

  if (
    currentDescriptorHash !== undefined &&
    attestation.descriptorHash !== undefined &&
    attestation.descriptorHash.toLowerCase() !== currentDescriptorHash.toLowerCase()
  ) {
    errors.push("zhixu_attestation_descriptor_hash_mismatch");
  }

  const hasExpiresAt =
    attestation.expiresAt !== undefined && attestation.expiresAt.trim().length > 0;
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
  } else if (
    options?.asOf === undefined &&
    hasExpiresAt &&
    crypto.signedStatus !== "revoked" &&
    (trustedCaWhitelist.kind === "present" || internalOptions?.requireAsOfForExpiring === true)
  ) {
    errors.push("as_of_required_for_expiring_attestation");
  }

  let onChainRevokedAt: number | undefined;
  if (
    crypto.expectedUid !== undefined &&
    hasValidAnchorOptions(options) &&
    options?.publicClient &&
    options.anchorAddress
  ) {
    const rawRevoked = await options.publicClient.readContract({
      address: options.anchorAddress,
      abi: COMPLIANCE_ANCHOR_ABI,
      functionName: "attestationRevokedAt",
      args: [attestation.attesterAccount, crypto.expectedUid],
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
      ...(crypto.expectedUid !== undefined ? { expectedUid: crypto.expectedUid } : {}),
      ...(onChainRevokedAt !== undefined ? { onChainRevokedAt } : {}),
      ...(trusted !== undefined ? { trusted } : {}),
      ...(crypto.signedStatus !== undefined ? { signedStatus: crypto.signedStatus } : {}),
    },
    signatureValid: crypto.signatureValid,
    uidValid: crypto.uidValid,
    signedStatus: crypto.signedStatus,
    effectiveAsOf,
  };
}

export async function verifyZhixuAttestation(
  input: VerifyZhixuAttestationInput,
  options?: VerifyComplianceOptions,
): Promise<ZhixuAttestationVerificationResult> {
  return (await verifyZhixuAttestationDetailed(input, options)).result;
}

export async function verifyDisclosureReceiptCrypto(
  receipt: StoreDisclosureReceipt,
  options?: TypedDataSignatureVerifyOptions,
): Promise<DisclosureReceiptCryptoVerificationResult> {
  const errors: string[] = [];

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

    if (receipt.anchorer !== undefined && !isNonZeroAddress(receipt.anchorer)) {
      errors.push("disclosure_receipt_anchorer_invalid");
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    ...(expectedLeaf !== undefined ? { expectedLeaf } : {}),
  };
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

  const crypto = await verifyDisclosureReceiptCrypto(receipt, options);
  errors.push(...crypto.errors);

  let anchoredAt: number | undefined;
  const lightRpcEnabled = hasValidAnchorOptions(options);

  if (receipt.anchorRoot === undefined) {
    if (lightRpcEnabled && options?.allowUnanchored !== true) {
      errors.push("disclosure_receipt_unanchored");
    }
  } else {
    const anchorRootValid = isNonZeroBytes32(receipt.anchorRoot);
    const anchorerValid = receipt.anchorer !== undefined && isNonZeroAddress(receipt.anchorer);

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

function isNonFatalUntrustedCaError(error: string): boolean {
  return (
    isLifecycleError(error) ||
    error === "as_of_required_for_expiring_attestation" ||
    error === "kyb_attested_at_invalid" ||
    error === "kyb_expires_at_invalid" ||
    error === "kyb_eip1271_rpc_required" ||
    error === "zhixu_attestation_descriptor_hash_mismatch" ||
    error === "zhixu_attestation_attested_at_invalid" ||
    error === "zhixu_attestation_expires_at_invalid" ||
    error === "zhixu_attestation_eip1271_rpc_required"
  );
}

export function computeLatestSignedRevocationVersionByCa(
  candidates: readonly SignedRevocationCandidate[],
  asOf?: number | string,
): ReadonlyMap<string, number> {
  const parsedAsOf = asOf !== undefined ? parseTimestamp(asOf) : undefined;
  const latestByCa = new Map<string, number>();

  for (const candidate of candidates) {
    if (!candidate.signatureValid || !candidate.uidValid || candidate.signedStatus !== "revoked") {
      continue;
    }
    if (asOf !== undefined) {
      if (parsedAsOf === undefined) {
        continue;
      }
      const attestedAt = parseTimestamp(candidate.attestedAt);
      if (attestedAt === undefined || attestedAt.ms > parsedAsOf.ms) {
        continue;
      }
    }
    const caKey = candidate.caAddress.toLowerCase();
    const prev = latestByCa.get(caKey);
    if (prev === undefined || candidate.version > prev) {
      latestByCa.set(caKey, candidate.version);
    }
  }

  return latestByCa;
}

export function isSupersededBySignedRevocation(
  caAddress: Address,
  version: number,
  latestRevocationVersionByCa: ReadonlyMap<string, number>,
): boolean {
  const latestRevokedVersion = latestRevocationVersionByCa.get(caAddress.toLowerCase());
  return latestRevokedVersion !== undefined && version < latestRevokedVersion;
}

export function isAttestationActiveAtAsOf(params: {
  readonly valid: boolean;
  readonly signedStatus: "attested" | "revoked" | undefined;
  readonly wireStatus: "attested" | "revoked";
  readonly wireOnChainRevokedAt?: string;
  readonly rpcOnChainRevokedAt?: number;
  readonly asOf?: number | string;
}): boolean {
  if (!params.valid || params.signedStatus !== "attested") {
    return false;
  }
  const effectiveAsOf = params.asOf !== undefined ? parseTimestamp(params.asOf) : undefined;
  const wireRevokedAt =
    params.wireOnChainRevokedAt !== undefined &&
    DECIMAL_RE.test(params.wireOnChainRevokedAt) &&
    BigInt(params.wireOnChainRevokedAt) > 0n
      ? Number(BigInt(params.wireOnChainRevokedAt))
      : undefined;
  const revokedAtSec = params.rpcOnChainRevokedAt ?? wireRevokedAt;
  if (revokedAtSec !== undefined) {
    if (effectiveAsOf === undefined) {
      return false;
    }
    return revokedAtSec > effectiveAsOf.seconds;
  }
  return params.wireStatus === "attested";
}

function maxTimestamp(current: number | undefined, candidate: number | undefined): number | undefined {
  if (candidate === undefined) {
    return current;
  }
  if (current === undefined || candidate > current) {
    return candidate;
  }
  return current;
}

function derivePlanOrderAsOf(
  pack: StoreComplianceProofPack,
  planId: Hex,
  chainFacts?: ChainFactsVerificationOutput,
): number | undefined {
  const target = planId.toLowerCase();
  let latest: number | undefined;
  for (const order of pack.orders) {
    if (order.planId.toLowerCase() !== target) {
      continue;
    }
    if (order.registeredAt?.blockTimestamp !== undefined) {
      latest = maxTimestamp(latest, parseTimestamp(order.registeredAt.blockTimestamp)?.seconds);
    }
    for (const milestone of order.milestones) {
      if (milestone.provenance.blockTimestamp !== undefined) {
        latest = maxTimestamp(latest, parseTimestamp(milestone.provenance.blockTimestamp)?.seconds);
      }
    }
  }
  latest = maxTimestamp(latest, chainFacts?.latestSubmittedAtByPlanId.get(target));
  return latest;
}

function deriveParticipantOrderAsOf(
  pack: StoreComplianceProofPack,
  participant: StoreComplianceProofParticipant,
  chainFacts?: ChainFactsVerificationOutput,
): number | undefined {
  const roleOrderKeys = new Set(
    participant.roles.map((r) => `${r.planId.toLowerCase()}:${r.orderId.toLowerCase()}`),
  );
  let latestRegistered: number | undefined;
  let latestMilestone: number | undefined;
  let latestOnChainSubmittedAt: number | undefined;
  const participantAccountLower = participant.account?.toLowerCase();

  for (const order of pack.orders) {
    const key = `${order.planId.toLowerCase()}:${order.orderId.toLowerCase()}`;
    const inRole = roleOrderKeys.has(key);
    if (inRole) {
      if (order.registeredAt?.blockTimestamp !== undefined) {
        latestRegistered = maxTimestamp(
          latestRegistered,
          parseTimestamp(order.registeredAt.blockTimestamp)?.seconds,
        );
      }
      latestOnChainSubmittedAt = maxTimestamp(
        latestOnChainSubmittedAt,
        chainFacts?.latestSubmittedAtByOrderKey.get(key),
      );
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
        latestMilestone = maxTimestamp(
          latestMilestone,
          parseTimestamp(milestone.provenance.blockTimestamp)?.seconds,
        );
      }
    }
  }

  if (participantAccountLower !== undefined) {
    latestOnChainSubmittedAt = maxTimestamp(
      latestOnChainSubmittedAt,
      chainFacts?.latestSubmittedAtBySubmitter.get(participantAccountLower),
    );
  }

  return maxTimestamp(maxTimestamp(latestRegistered, latestMilestone), latestOnChainSubmittedAt);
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
  | {
      readonly exists: boolean;
      readonly payloadHash: Hex;
      readonly submittedAt: bigint;
      readonly submitter: Address;
    }
  | undefined {
  let exists: unknown;
  let payloadHash: unknown;
  let rawSubmittedAt: unknown;
  let submitter: unknown;
  if (Array.isArray(raw) && raw.length >= 5) {
    exists = raw[0];
    payloadHash = raw[1];
    rawSubmittedAt = raw[3];
    submitter = raw[4];
  } else if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    exists = record["exists"];
    payloadHash = record["payloadHash"];
    rawSubmittedAt = record["submittedAt"];
    submitter = record["submitter"];
  } else {
    return undefined;
  }
  const submittedAt = parseNonNegativeBigInt(rawSubmittedAt);
  if (
    typeof exists !== "boolean" ||
    !isBytes32(payloadHash) ||
    submittedAt === undefined ||
    typeof submitter !== "string" ||
    !isAddress(submitter, { strict: false })
  ) {
    return undefined;
  }
  return { exists, payloadHash, submittedAt, submitter: submitter as Address };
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
      readonly toConsent: Address;
      readonly boundAt: bigint;
      readonly exists: boolean;
    }
  | undefined {
  let dkid: unknown;
  let fromPlanId: unknown;
  let fromOrderId: unknown;
  let toPlanId: unknown;
  let toOrderId: unknown;
  let toStageId: unknown;
  let toConsent: unknown;
  let rawBoundAt: unknown;
  let exists: unknown;
  if (Array.isArray(raw) && raw.length >= 9) {
    dkid = raw[0];
    fromPlanId = raw[1];
    fromOrderId = raw[2];
    toPlanId = raw[3];
    toOrderId = raw[4];
    toStageId = raw[5];
    toConsent = raw[6];
    rawBoundAt = raw[7];
    exists = raw[8];
  } else if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    dkid = record["dkid"];
    fromPlanId = record["fromPlanId"];
    fromOrderId = record["fromOrderId"];
    toPlanId = record["toPlanId"];
    toOrderId = record["toOrderId"];
    toStageId = record["toStageId"];
    toConsent = record["toConsent"];
    rawBoundAt = record["boundAt"];
    exists = record["exists"];
  } else {
    return undefined;
  }
  const boundAt = parseNonNegativeBigInt(rawBoundAt);
  if (
    !isBytes32(dkid) ||
    !isBytes32(fromPlanId) ||
    !isBytes32(fromOrderId) ||
    !isBytes32(toPlanId) ||
    !isBytes32(toOrderId) ||
    !isBytes32(toStageId) ||
    typeof toConsent !== "string" ||
    !isAddress(toConsent, { strict: false }) ||
    boundAt === undefined ||
    typeof exists !== "boolean"
  ) {
    return undefined;
  }
  return {
    dkid,
    fromPlanId,
    fromOrderId,
    toPlanId,
    toOrderId,
    toStageId,
    toConsent: toConsent as Address,
    boundAt,
    exists,
  };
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

function updateMaxMap(map: Map<string, number>, key: string, value: number): void {
  const existing = map.get(key);
  if (existing === undefined || value > existing) {
    map.set(key, value);
  }
}

async function verifyChainFacts(
  pack: StoreComplianceProofPack,
  config: VerifyChainFactsOptions,
): Promise<ChainFactsVerificationOutput> {
  const chainErrors: string[] = [];
  const latestSubmittedAtByOrderKey = new Map<string, number>();
  const latestSubmittedAtByPlanId = new Map<string, number>();
  const latestSubmittedAtBySubmitter = new Map<string, number>();

  const output = (): ChainFactsVerificationOutput => ({
    errors: chainErrors,
    latestSubmittedAtByOrderKey,
    latestSubmittedAtByPlanId,
    latestSubmittedAtBySubmitter,
  });

  if (!isNonZeroAddress(config.stateMachineAddress)) {
    chainErrors.push("chain_verification_invalid_state_machine_address");
    return output();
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
  const onChainAccountBySid = new Map<string, Address | null>();

  if (identityRegistryAddress !== undefined) {
    for (const participant of pack.participants) {
      const sidKey = participant.sid.toLowerCase();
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
          onChainAccountBySid.set(sidKey, null);
          chainErrors.push(`chain_participant_account_read_failed:${participant.sid}`);
          return;
        }
        const onChainAccount = entry.result.toLowerCase() as Address;
        onChainAccountBySid.set(sidKey, onChainAccount);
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
  registerPlanId(pack.rootOrder.planId);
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

    calls.push({
      address: config.stateMachineAddress,
      abi: STATE_MACHINE_ABI,
      functionName: "planFinalized",
      args: [planId],
    });
    validators.push((entry) => {
      if (entry.status !== "success" || typeof entry.result !== "boolean") {
        chainErrors.push(`chain_plan_finalized_read_failed:${planId}`);
      } else if (entry.result !== true) {
        chainErrors.push(`chain_plan_not_finalized:${planId}`);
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

  const verifiedMilestoneSubmittersByStage = new Map<string, Set<string>>();

  for (const order of pack.orders) {
    const orderPlanLower = order.planId.toLowerCase();
    const orderKey = `${orderPlanLower}:${order.orderId.toLowerCase()}`;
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
        let signalMatched = true;
        const onChainSubmitterLower = parsed.submitter.toLowerCase();
        if (onChainSubmitterLower !== milestone.submitter.toLowerCase()) {
          signalMatched = false;
          chainErrors.push(
            `chain_signal_submitter_mismatch:${order.orderId}:${milestone.sourceId}:${milestone.signalId}`,
          );
        }
        if (parsed.payloadHash.toLowerCase() !== milestone.payloadHash.toLowerCase()) {
          signalMatched = false;
          chainErrors.push(
            `chain_signal_payload_hash_mismatch:${order.orderId}:${milestone.sourceId}:${milestone.signalId}`,
          );
        }
        if (
          milestone.provenance.blockTimestamp !== undefined &&
          milestone.provenance.blockTimestamp !== parsed.submittedAt.toString()
        ) {
          signalMatched = false;
          const stageRef = milestone.stageId ?? milestone.sourceId;
          chainErrors.push(
            `chain_signal_timestamp_mismatch:${order.planId}:${order.orderId}:${stageRef}`,
          );
        }
        if (parsed.submittedAt > 0n && parsed.submittedAt <= BigInt(Number.MAX_SAFE_INTEGER)) {
          const submittedAtSec = Number(parsed.submittedAt);
          updateMaxMap(latestSubmittedAtByOrderKey, orderKey, submittedAtSec);
          updateMaxMap(latestSubmittedAtByPlanId, orderPlanLower, submittedAtSec);
          updateMaxMap(latestSubmittedAtBySubmitter, onChainSubmitterLower, submittedAtSec);
        }
        if (signalMatched && milestone.stageId !== undefined) {
          const stageKey = `${orderKey}:${milestone.stageId.toLowerCase()}`;
          let submitters = verifiedMilestoneSubmittersByStage.get(stageKey);
          if (submitters === undefined) {
            submitters = new Set<string>();
            verifiedMilestoneSubmittersByStage.set(stageKey, submitters);
          }
          submitters.add(onChainSubmitterLower);
        }
      });
    }
  }

  const effectiveSupplierByRoleKey = new Map<string, Hex | null>();
  const seenRoleCheckKeys = new Set<string>();
  for (const participant of pack.participants) {
    for (const role of participant.roles) {
      const roleKey = `${role.planId.toLowerCase()}:${role.orderId.toLowerCase()}:${role.stageId.toLowerCase()}`;
      if (seenRoleCheckKeys.has(roleKey)) {
        continue;
      }
      seenRoleCheckKeys.add(roleKey);
      calls.push({
        address: config.stateMachineAddress,
        abi: STATE_MACHINE_ABI,
        functionName: "effectiveStageSupplier",
        args: [role.planId, role.orderId, role.stageId],
      });
      validators.push((entry) => {
        if (entry.status !== "success" || !isBytes32(entry.result)) {
          effectiveSupplierByRoleKey.set(roleKey, null);
        } else {
          effectiveSupplierByRoleKey.set(roleKey, entry.result.toLowerCase() as Hex);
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
          parsed.toStageId.toLowerCase() !== link.toStageId.toLowerCase() ||
          parsed.toConsent.toLowerCase() !== link.toConsent.toLowerCase() ||
          (link.boundAt !== undefined && parsed.boundAt.toString() !== link.boundAt)
        ) {
          chainErrors.push(`chain_dock_link_mismatch:${link.linkId}`);
        }
      });
    }
  }

  const batch = await executeChainBatch(config.publicClient, calls, config.multicallAddress);
  if (batch.batchError !== undefined || batch.results === undefined) {
    chainErrors.push(batch.batchError ?? "chain_verification_multicall_failed");
    return output();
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

  for (const participant of pack.participants) {
    const sidLower = participant.sid.toLowerCase();
    const onChainAccount = onChainAccountBySid.get(sidLower);
    const verifiedParticipantAccount =
      onChainAccount !== undefined &&
      onChainAccount !== null &&
      onChainAccount !== ZERO_ADDRESS &&
      participant.account !== undefined &&
      onChainAccount === participant.account.toLowerCase()
        ? onChainAccount
        : undefined;

    for (const role of participant.roles) {
      const roleKey = `${role.planId.toLowerCase()}:${role.orderId.toLowerCase()}:${role.stageId.toLowerCase()}`;
      const effectiveSid = effectiveSupplierByRoleKey.get(roleKey);
      if (effectiveSid === undefined || effectiveSid === null) {
        chainErrors.push(
          `chain_participant_role_read_failed:${participant.sid}:${role.planId}:${role.orderId}:${role.stageId}`,
        );
        continue;
      }
      if (effectiveSid !== ZERO_BYTES32 && effectiveSid === sidLower) {
        continue;
      }
      const stageSubmitters = verifiedMilestoneSubmittersByStage.get(roleKey);
      if (
        verifiedParticipantAccount !== undefined &&
        stageSubmitters !== undefined &&
        stageSubmitters.has(verifiedParticipantAccount)
      ) {
        continue;
      }
      chainErrors.push(
        `chain_participant_role_mismatch:${participant.sid}:${role.planId}:${role.orderId}:${role.stageId}`,
      );
    }
  }

  return output();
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
    const participantSids = new Set(pack.participants.map((p) => p.sid.toLowerCase()));
    const targetLower = receipt.targetSid.toLowerCase();
    if (targetLower !== ZERO_BYTES32 && participantSids.has(targetLower)) {
      return true;
    }
    return receipt.disclosedSids.some((sid) => participantSids.has(sid.toLowerCase()));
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
  const trustedPlanIds: Hex[] = [];
  const trustedPlanIdSet = new Set<string>();
  const trustedParticipantSids: Hex[] = [];
  const trustedParticipantSidSet = new Set<string>();
  const untrustedParticipantSids: Hex[] = [];
  const untrustedPlanIds: Hex[] = [];
  const disclosureReceiptAnchoredAtById: Record<string, number> = {};
  const disclosureReceiptVerificationsById: Record<string, DisclosureReceiptVerificationResult> = {};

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
  const trustedCaChecked =
    trustedCaWhitelist.kind === "present" && trustedCaWhitelist.set.size > 0;
  const expectedAnchorers = parseAddressWhitelist(options?.expectedAnchorers);
  if (expectedAnchorers.kind === "invalid") {
    pushUnique(errors, "invalid_anchor_verification_options");
  }

  const { packHash, disclosureReceipts, ...packBody } = pack;
  const computedPackHash = computeCanonicalPayloadHash(packBody);
  if (computedPackHash !== packHash.toLowerCase()) {
    errors.push("proof_pack_hash_mismatch");
  }

  const rootPlanLower = pack.rootOrder.planId.toLowerCase();
  const rootOrderLower = pack.rootOrder.orderId.toLowerCase();
  const orderKeySet = new Set<string>();
  let rootOrderCount = 0;
  let matchingRootOrderFound = false;
  const milestoneSubmitters = new Set<string>();

  for (const order of pack.orders) {
    orderKeySet.add(`${order.planId.toLowerCase()}:${order.orderId.toLowerCase()}`);
    if (order.relationToRoot === "root") {
      rootOrderCount += 1;
      if (
        order.planId.toLowerCase() === rootPlanLower &&
        order.orderId.toLowerCase() === rootOrderLower
      ) {
        matchingRootOrderFound = true;
      }
    }
    for (const milestone of order.milestones) {
      if (isNonZeroAddress(milestone.submitter)) {
        milestoneSubmitters.add(milestone.submitter.toLowerCase());
      }
    }
  }

  if (pack.orders.length === 0 || rootOrderCount === 0 || !matchingRootOrderFound) {
    errors.push("pack_missing_root_order");
  }
  if (rootOrderCount > 1) {
    errors.push("pack_duplicate_root_order");
  }
  if (pack.participants.length === 0) {
    errors.push("pack_missing_participants");
  }

  const participantAccountSet = new Set<string>();
  for (const participant of pack.participants) {
    if (participant.account !== undefined && isNonZeroAddress(participant.account)) {
      participantAccountSet.add(participant.account.toLowerCase());
    }
    if (
      participant.roles.length === 0 &&
      (participant.account === undefined ||
        !milestoneSubmitters.has(participant.account.toLowerCase()))
    ) {
      errors.push(`pack_orphan_participant:${participant.sid}`);
    }
    for (const role of participant.roles) {
      const roleOrderKey = `${role.planId.toLowerCase()}:${role.orderId.toLowerCase()}`;
      if (!orderKeySet.has(roleOrderKey)) {
        errors.push(`pack_orphan_participant_role:${participant.sid}:${role.planId}:${role.orderId}`);
      }
    }
  }

  for (const fp of pack.documentFingerprints) {
    const fpOrderKey = `${fp.planId.toLowerCase()}:${fp.orderId.toLowerCase()}`;
    if (!orderKeySet.has(fpOrderKey)) {
      errors.push(`pack_orphan_document_fingerprint:${fp.planId}:${fp.orderId}`);
    }
  }

  const allowedDockSubmitterLower =
    options?.chainVerification?.dockControllerAddress !== undefined &&
    isNonZeroAddress(options.chainVerification.dockControllerAddress)
      ? options.chainVerification.dockControllerAddress.toLowerCase()
      : undefined;

  for (const order of pack.orders) {
    for (const milestone of order.milestones) {
      if (!isNonZeroAddress(milestone.submitter)) {
        continue;
      }
      const submitterLower = milestone.submitter.toLowerCase();
      if (
        !participantAccountSet.has(submitterLower) &&
        submitterLower !== allowedDockSubmitterLower
      ) {
        const stageRef = milestone.stageId ?? milestone.sourceId;
        errors.push(
          `milestone_submitter_not_in_participants:${order.planId}:${order.orderId}:${stageRef}`,
        );
      }
    }
  }

  let chainFacts: ChainFactsVerificationOutput | undefined;
  let chainFactsVerified = false;
  if (options?.chainVerification !== undefined) {
    chainFacts = await verifyChainFacts(pack, options.chainVerification);
    errors.push(...chainFacts.errors);
    chainFactsVerified = chainFacts.errors.length === 0;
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

    const planEffectiveAsOf =
      options?.asOf ?? derivePlanOrderAsOf(pack, plan.planId, chainFacts);
    const planAttestationOptions: VerifyComplianceOptions = {
      ...options,
      ...(planEffectiveAsOf !== undefined ? { asOf: planEffectiveAsOf } : {}),
    };

    const evaluatedKyzs: Array<{
      readonly attestation: StoreZhixuAttestation;
      readonly detailed: DetailedAttestationResult<ZhixuAttestationVerificationResult>;
    }> = [];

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
        { requireAsOfForExpiring: true },
      );
      if (detailed.result.onChainRevokedAt !== undefined && detailed.result.expectedUid !== undefined) {
        recordRevokedUid(detailed.result.expectedUid);
      }
      evaluatedKyzs.push({ attestation, detailed });
    }

    const latestKyzRevocationByCa = computeLatestSignedRevocationVersionByCa(
      evaluatedKyzs.map(({ attestation, detailed }) => ({
        caAddress: attestation.attesterAccount,
        version: attestation.version,
        attestedAt: attestation.attestedAt,
        signatureValid: detailed.signatureValid,
        uidValid: detailed.uidValid,
        signedStatus: detailed.signedStatus,
      })),
      planEffectiveAsOf,
    );

    let hasTrustedValidKyz = false;
    for (const { attestation, detailed } of evaluatedKyzs) {
      const { result } = detailed;
      if (
        trustedCaWhitelist.kind === "present" &&
        result.trusted === true &&
        !isSupersededBySignedRevocation(
          attestation.attesterAccount,
          attestation.version,
          latestKyzRevocationByCa,
        ) &&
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
          ...(detailed.effectiveAsOf !== undefined ? { asOf: detailed.effectiveAsOf.seconds } : {}),
        })
      ) {
        hasTrustedValidKyz = true;
      }
    }

    for (const { attestation, detailed } of evaluatedKyzs) {
      const { result } = detailed;
      for (const err of result.errors) {
        if (isGlobalOptionError(err)) {
          pushUnique(errors, err);
          continue;
        }
        if (trustedCaWhitelist.kind === "present") {
          if (result.trusted === false) {
            if (isNonFatalUntrustedCaError(err)) {
              continue;
            }
          } else if (result.trusted === true) {
            if (isLifecycleError(err)) {
              if (err === "zhixu_attestation_revoked_onchain") {
                errors.push(
                  formatKyzPackError(err, plan.planId, attestation.version, result.expectedUid),
                );
              }
              continue;
            }
            if (err === "zhixu_attestation_descriptor_hash_mismatch" && hasTrustedValidKyz) {
              continue;
            }
            if (err === "as_of_required_for_expiring_attestation") {
              pushUnique(errors, err);
              continue;
            }
          }
        } else if (err === "as_of_required_for_expiring_attestation") {
          pushUnique(errors, err);
          continue;
        }
        errors.push(formatKyzPackError(err, plan.planId, attestation.version, result.expectedUid));
      }
    }

    if (trustedCaWhitelist.kind === "present") {
      if (hasTrustedValidKyz) {
        if (trustedCaChecked) {
          const planIdLower = plan.planId.toLowerCase() as Hex;
          if (!trustedPlanIdSet.has(planIdLower)) {
            trustedPlanIdSet.add(planIdLower);
            trustedPlanIds.push(planIdLower);
          }
        }
      } else {
        untrustedPlanIds.push(plan.planId);
        errors.push(`plan_no_trusted_kyz:${plan.planId}`);
      }
    }
  }

  const checkedMissingPlanIds = new Set<string>();
  const ensurePlanPresent = (planId: Hex): void => {
    const key = planId.toLowerCase();
    if (planByIdLower.has(key) || checkedMissingPlanIds.has(key)) {
      return;
    }
    checkedMissingPlanIds.add(key);
    errors.push(`pack_missing_plan:${planId}`);
    if (trustedCaWhitelist.kind === "present") {
      if (!untrustedPlanIds.some((id) => id.toLowerCase() === key)) {
        untrustedPlanIds.push(planId);
        errors.push(`plan_no_trusted_kyz:${planId}`);
      }
    }
  };
  ensurePlanPresent(pack.rootOrder.planId);
  for (const order of pack.orders) {
    ensurePlanPresent(order.planId);
    const plan = planByIdLower.get(order.planId.toLowerCase());
    if (
      plan !== undefined &&
      order.planHash !== undefined &&
      order.planHash.toLowerCase() !== plan.planHash.toLowerCase()
    ) {
      errors.push(`order_plan_hash_mismatch:${order.planId}:${order.orderId}`);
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

    const participantEffectiveAsOf =
      options?.asOf ?? deriveParticipantOrderAsOf(pack, participant, chainFacts);
    const participantKybOptions: VerifyComplianceOptions = {
      ...options,
      ...(participantEffectiveAsOf !== undefined ? { asOf: participantEffectiveAsOf } : {}),
    };

    const evaluatedKybs: Array<{
      readonly kyb: StoreSupplierKybAttestation;
      readonly detailed: DetailedAttestationResult<SupplierKybAttestationVerificationResult>;
    }> = [];

    for (const kyb of participant.kybAttestations) {
      const detailed = await verifySupplierKybAttestationDetailed(
        {
          chainId: pack.chainId,
          sid: participant.sid,
          attestation: kyb,
        },
        participantKybOptions,
        { requireAsOfForExpiring: true },
      );
      if (detailed.result.onChainRevokedAt !== undefined && detailed.result.expectedUid !== undefined) {
        recordRevokedUid(detailed.result.expectedUid);
      }
      evaluatedKybs.push({ kyb, detailed });
    }

    const latestKybRevocationByCa = computeLatestSignedRevocationVersionByCa(
      evaluatedKybs.map(({ kyb, detailed }) => ({
        caAddress: kyb.registrarAccount,
        version: kyb.version,
        attestedAt: kyb.attestedAt,
        signatureValid: detailed.signatureValid,
        uidValid: detailed.uidValid,
        signedStatus: detailed.signedStatus,
      })),
      participantEffectiveAsOf,
    );

    let hasTrustedValidKyb = false;
    for (const { kyb, detailed } of evaluatedKybs) {
      const { result } = detailed;
      if (
        trustedCaWhitelist.kind === "present" &&
        result.trusted === true &&
        !isSupersededBySignedRevocation(
          kyb.registrarAccount,
          kyb.version,
          latestKybRevocationByCa,
        ) &&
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
          ...(detailed.effectiveAsOf !== undefined ? { asOf: detailed.effectiveAsOf.seconds } : {}),
        })
      ) {
        hasTrustedValidKyb = true;
      }
    }

    for (const { kyb, detailed } of evaluatedKybs) {
      const { result } = detailed;
      for (const err of result.errors) {
        if (isGlobalOptionError(err)) {
          pushUnique(errors, err);
          continue;
        }
        if (trustedCaWhitelist.kind === "present") {
          if (result.trusted === false) {
            if (isNonFatalUntrustedCaError(err)) {
              continue;
            }
          } else if (result.trusted === true) {
            if (isLifecycleError(err)) {
              if (err === "kyb_revoked_onchain") {
                errors.push(
                  formatKybPackError(err, participant.sid, kyb.version, result.expectedUid),
                );
              }
              continue;
            }
            if (err === "as_of_required_for_expiring_attestation") {
              pushUnique(errors, err);
              continue;
            }
          }
        } else if (err === "as_of_required_for_expiring_attestation") {
          pushUnique(errors, err);
          continue;
        }
        errors.push(formatKybPackError(err, participant.sid, kyb.version, result.expectedUid));
      }
    }

    if (trustedCaWhitelist.kind === "present") {
      if (hasTrustedValidKyb) {
        if (trustedCaChecked) {
          const sidLower = participant.sid.toLowerCase() as Hex;
          if (!trustedParticipantSidSet.has(sidLower)) {
            trustedParticipantSidSet.add(sidLower);
            trustedParticipantSids.push(sidLower);
          }
        }
      } else {
        untrustedParticipantSids.push(participant.sid);
        errors.push(`participant_no_trusted_kyb:${participant.sid}`);
      }
    }
  }

  for (const receipt of disclosureReceipts) {
    const contextErrors: string[] = [];
    if (receipt.chainId !== pack.chainId) {
      contextErrors.push("disclosure_receipt_chain_id_mismatch");
    }
    if (receipt.scope !== "profile") {
      contextErrors.push("disclosure_receipt_scope_mismatch");
    }
    if (!receiptMatchesPackOrderContext(pack, receipt)) {
      contextErrors.push("disclosure_receipt_order_context_mismatch");
    }
    const receiptCheck = await verifyDisclosureReceiptInclusion(receipt, options);
    for (const err of contextErrors) {
      errors.push(err);
    }
    if (!receiptCheck.valid) {
      for (const err of receiptCheck.errors) {
        if (err === "invalid_anchor_verification_options") {
          pushUnique(errors, err);
        } else {
          errors.push(err);
        }
      }
    }

    const receiptIdKey = receipt.receiptId.toLowerCase();
    const combinedErrors = [...contextErrors, ...receiptCheck.errors];
    const existingResult = disclosureReceiptVerificationsById[receiptIdKey];
    if (existingResult === undefined) {
      disclosureReceiptVerificationsById[receiptIdKey] = {
        valid: combinedErrors.length === 0,
        errors: combinedErrors,
        ...(receiptCheck.anchoredAt !== undefined ? { anchoredAt: receiptCheck.anchoredAt } : {}),
      };
    } else {
      const mergedErrors = [...existingResult.errors];
      for (const err of combinedErrors) {
        pushUnique(mergedErrors, err);
      }
      const anchoredAt = receiptCheck.anchoredAt ?? existingResult.anchoredAt;
      disclosureReceiptVerificationsById[receiptIdKey] = {
        valid: existingResult.valid && combinedErrors.length === 0,
        errors: mergedErrors,
        ...(anchoredAt !== undefined ? { anchoredAt } : {}),
      };
    }
    if (receiptCheck.anchoredAt !== undefined) {
      disclosureReceiptAnchoredAtById[receiptIdKey] = receiptCheck.anchoredAt;
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    computedPackHash,
    onChainRevokedUids,
    chainFactsVerified,
    trustedCaChecked,
    trustedPlanIds,
    trustedParticipantSids,
    untrustedParticipantSids,
    untrustedPlanIds,
    disclosureReceiptAnchoredAtById,
    disclosureReceiptVerificationsById,
  };
}

export function verifyZhixuDescriptorDocument(
  raw: Uint8Array | string,
  expectedDescriptorHash: Hex,
): ZhixuDescriptorParseResult {
  return parseZhixuDescriptorDocument(raw, expectedDescriptorHash);
}
