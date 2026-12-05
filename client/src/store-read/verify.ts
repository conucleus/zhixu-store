// Offline and light-RPC verifiers for StoreComplianceProofPack,
// StoreDisclosureReceipt, StoreSupplierProfile, StoreSupplierKybAttestation,
// and StoreZhixuAttestation: checks canonical hashes, EIP-712/EIP-1271
// signatures, blinded Merkle proofs, CA trust whitelists with anti-poisoning
// per-subject trust verdicts, explicit `asOf` validity windows and historical
// revocations, optional UVPComplianceAnchor state, and optional Multicall3
// on-chain fact verification. Store specs and wire DTOs are single-sourced in
// @zhixu-store/contract; contract ABIs are single-sourced in
// @uvp-eth/protocol-bindings.

import {
  COMPLIANCE_ANCHOR_ABI,
  DOCK_CONTROLLER_ABI,
  IDENTITY_REGISTRY_ABI,
  STATE_MACHINE_ABI,
} from "@uvp-eth/protocol-bindings";
import {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  EIP1271_ABI,
  EIP1271_MAGIC_VALUE,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  buildDisclosureRequestTypedData,
  buildEntityDelegationTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  buildZhixuRecordTypedData,
  computeDisclosureReceiptLeaf,
  computeEntityDelegationUid,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
  hashCanonicalJson,
  isBytes32Hex,
  isValidHexSignature,
  parseIsoTimestamp,
  verifyDisclosureMerkleProof,
  type StoreComplianceProofPack,
  type StoreComplianceProofParticipant,
  type StoreDisclosureReceipt,
  type StoreEntityDelegation,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
  type StoreZhixuAttestation,
  type StoreZhixuDescriptor,
} from "@zhixu-store/contract";
import { hashTypedData, isAddress, verifyTypedData, type Address, type Hex } from "viem";

const EIP1271_TIMEOUT_MS = 3_000;
const EVEN_HEX_BYTES_RE = /^0x(?:[0-9a-fA-F]{2})*$/u;
export const DECIMAL_RE = /^[0-9]+$/u;

export interface ComplianceAnchorReader {
  getChainId?(): Promise<number | bigint>;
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
  getChainId?(): Promise<number | bigint>;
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
  readonly expectedChainId?: number;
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

export interface VerifyZhixuAttestationInput {
  readonly chainId: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly attestation: StoreZhixuAttestation;
  readonly currentDescriptorHash?: Hex;
}

export interface AttestationVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly expectedUid?: Hex;
  readonly onChainRevokedAt?: number;
  readonly trusted?: boolean;
  readonly signedStatus?: "attested" | "revoked";
}

export type SupplierKybAttestationVerificationResult = AttestationVerificationResult;
export type ZhixuAttestationVerificationResult = AttestationVerificationResult;

export type ComplianceAttestationVerdict =
  | "active"
  | "revoked"
  | "superseded"
  | "expired"
  | "not_yet_effective"
  | "untrusted_ca"
  | "invalid";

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
  readonly attestationVerdictsByUid: Readonly<Record<string, ComplianceAttestationVerdict>>;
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

export interface ResolvedAnchorConfig {
  readonly publicClient: ComplianceAnchorReader;
  readonly anchorAddress: Address;
}

type AttestationPrefix = "kyb" | "zhixu_attestation";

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

interface DetailedAttestationResult {
  readonly result: AttestationVerificationResult;
  readonly signatureValid: boolean;
  readonly uidValid: boolean;
  readonly signedStatus: "attested" | "revoked" | undefined;
  readonly effectiveAsOf: ParsedTimestamp | undefined;
}

interface ParsedStageSignalState {
  readonly count: bigint;
  readonly lastSubmitter: Address;
  readonly lastAt: bigint;
  readonly ambiguous: boolean;
}

interface ChainFactsVerificationOutput {
  readonly errors: readonly string[];
  readonly latestOnChainAtByOrderKey: ReadonlyMap<string, number>;
  readonly latestOnChainAtByPlanId: ReadonlyMap<string, number>;
  readonly latestOnChainAtBySubmitter: ReadonlyMap<string, number>;
  readonly receiptChainErrorsByReceiptId: ReadonlyMap<string, readonly string[]>;
}

const VERDICT_SEVERITY: Readonly<Record<ComplianceAttestationVerdict, number>> = {
  active: 0,
  untrusted_ca: 1,
  not_yet_effective: 2,
  expired: 3,
  superseded: 4,
  revoked: 5,
  invalid: 6,
};

function isNonZeroBytes32(value: unknown): value is Hex {
  return isBytes32Hex(value) && value.toLowerCase() !== ZERO_BYTES32;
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
  return hasAnchor && !isNonZeroAddress(options.anchorAddress);
}

export function resolveAnchorConfig(
  options?: Pick<VerifyComplianceOptions, "publicClient" | "anchorAddress">,
): ResolvedAnchorConfig | undefined {
  if (options?.publicClient && isNonZeroAddress(options.anchorAddress)) {
    return { publicClient: options.publicClient, anchorAddress: options.anchorAddress };
  }
  return undefined;
}

export function parseNonNegativeBigInt(raw: unknown): bigint | undefined {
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

export function parsePositiveDecimalBigInt(raw: string | undefined): bigint | undefined {
  if (raw === undefined || !DECIMAL_RE.test(raw)) {
    return undefined;
  }
  const value = BigInt(raw);
  return value > 0n ? value : undefined;
}

export function pushUnique(target: string[], item: string): void {
  if (!target.includes(item)) {
    target.push(item);
  }
}

export async function readOnChainRevokedAt(
  config: ResolvedAnchorConfig,
  caAddress: Address,
  uid: Hex,
): Promise<bigint | undefined> {
  const raw = await config.publicClient.readContract({
    address: config.anchorAddress,
    abi: COMPLIANCE_ANCHOR_ABI,
    functionName: "attestationRevokedAt",
    args: [caAddress, uid],
  });
  return parseNonNegativeBigInt(raw);
}

function parseTimestamp(raw: number | string): ParsedTimestamp | undefined {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? { seconds: raw, ms: raw * 1000 } : undefined;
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
  const parsed = parseIsoTimestamp(trimmed, { allowDateOnly: true });
  return parsed !== undefined && parsed.epochMs >= 0
    ? { seconds: parsed.epochSeconds, ms: parsed.epochMs }
    : undefined;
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

async function verifyLightRpcChainId(
  targetChainId: number,
  options: VerifyComplianceOptions | undefined,
  errors: string[],
): Promise<boolean> {
  let failed = false;
  const fail = (code: "chain_id_mismatch" | "chain_id_unverified"): void => {
    failed = true;
    pushUnique(errors, code);
  };

  if (options?.expectedChainId !== undefined) {
    if (
      !Number.isSafeInteger(options.expectedChainId) ||
      options.expectedChainId <= 0 ||
      options.expectedChainId !== targetChainId
    ) {
      fail("chain_id_mismatch");
    }
  }

  const activeClients: Array<{ readonly getChainId?: () => Promise<number | bigint> }> = [];
  if (options?.chainVerification !== undefined) {
    activeClients.push(options.chainVerification.publicClient);
  }
  const anchorConfig = resolveAnchorConfig(options);
  if (
    anchorConfig !== undefined &&
    anchorConfig.publicClient !== (options?.chainVerification?.publicClient as unknown)
  ) {
    activeClients.push(anchorConfig.publicClient);
  }

  for (const client of activeClients) {
    if (typeof client.getChainId === "function") {
      try {
        const parsed = parseNonNegativeBigInt(await client.getChainId());
        if (parsed === undefined || parsed === 0n || parsed !== BigInt(targetChainId)) {
          fail("chain_id_mismatch");
        }
      } catch {
        fail("chain_id_unverified");
      }
    } else if (options?.expectedChainId === undefined) {
      fail("chain_id_unverified");
    }
  }

  return !failed;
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

export async function verifyPlanDescriptor(
  input: {
    readonly chainId: number;
    readonly planId: Hex;
    readonly planHash: Hex;
    readonly publisher?: Address;
    readonly descriptor: StoreZhixuDescriptor;
  },
  options?: TypedDataSignatureVerifyOptions,
  requirePublisher = true,
): Promise<{ readonly valid: boolean; readonly error?: string }> {
  const { chainId, planId, planHash, publisher, descriptor } = input;
  if (
    (requirePublisher && !publisher) ||
    (publisher !== undefined && descriptor.registeredBy.toLowerCase() !== publisher.toLowerCase())
  ) {
    return { valid: false, error: "plan_descriptor_publisher_mismatch" };
  }
  try {
    const typed = buildZhixuRecordTypedData({
      chainId,
      planId,
      planHash,
      version: descriptor.version,
      displayName: descriptor.displayName,
      regions: descriptor.regions,
      categories: descriptor.categories,
      capabilities: descriptor.capabilities,
      ...(descriptor.descriptorUri !== undefined ? { descriptorUri: descriptor.descriptorUri } : {}),
      ...(descriptor.descriptorHash !== undefined
        ? { descriptorHash: descriptor.descriptorHash }
        : {}),
      registeredBy: descriptor.registeredBy,
    });
    const verdict = await verifyTypedDataSignature(
      {
        address: typed.message.registeredBy,
        domain: typed.domain,
        types: typed.types,
        primaryType: typed.primaryType,
        message: typed.message,
        signature: descriptor.signature,
      },
      options,
    );
    if (verdict === "valid") {
      return { valid: true };
    }
    return {
      valid: false,
      error:
        verdict === "eip1271_rpc_required"
          ? "plan_descriptor_eip1271_rpc_required"
          : "plan_descriptor_signature_invalid",
    };
  } catch {
    return { valid: false, error: "plan_descriptor_signature_error" };
  }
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

  return { valid: errors.length === 0, errors };
}

function checkValidityWindow(
  params: {
    readonly attestedAt: string;
    readonly expiresAt?: string;
    readonly asOf: ParsedTimestamp;
    readonly prefix: AttestationPrefix;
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

interface AttestationCryptoAdapter {
  readonly prefix: AttestationPrefix;
  readonly attestationUid: string;
  readonly status: "attested" | "revoked";
  readonly onChainRevokedAt?: string;
  readonly signature: Hex;
  readonly computeExpectedUid: () => Hex;
  readonly buildTypedData: (status: "attested" | "revoked") => {
    readonly signerAddress: Address;
    readonly domain: Parameters<typeof verifyTypedData>[0]["domain"];
    readonly types: Parameters<typeof verifyTypedData>[0]["types"];
    readonly primaryType: string;
    readonly message: Record<string, unknown>;
  };
}

async function verifyAttestationCrypto(
  adapter: AttestationCryptoAdapter,
  options?: TypedDataSignatureVerifyOptions,
): Promise<AttestationCryptoVerificationResult> {
  const errors: string[] = [];
  const { prefix } = adapter;

  let expectedUid: Hex | undefined;
  let uidValid = false;
  try {
    expectedUid = adapter.computeExpectedUid();
    if (
      typeof adapter.attestationUid !== "string" ||
      expectedUid !== adapter.attestationUid.toLowerCase()
    ) {
      errors.push(`${prefix}_uid_mismatch`);
    } else {
      uidValid = true;
    }
  } catch {
    errors.push(`${prefix}_uid_invalid`);
  }

  const hasValidOnChainRevokedAt = parsePositiveDecimalBigInt(adapter.onChainRevokedAt) !== undefined;
  if (adapter.onChainRevokedAt !== undefined) {
    if (!hasValidOnChainRevokedAt) {
      errors.push(`${prefix}_onchain_revocation_timestamp_invalid`);
    } else if (adapter.status !== "revoked") {
      errors.push(`${prefix}_revocation_status_inconsistent`);
    }
  }

  let signedStatus: "attested" | "revoked" | undefined;
  let signatureValid = false;
  try {
    const candidateStatuses: readonly ("attested" | "revoked")[] = hasValidOnChainRevokedAt
      ? ["attested", "revoked"]
      : [adapter.status];
    let sigVerdict: SignatureVerdict = "invalid";
    for (const candidateStatus of candidateStatuses) {
      const built = adapter.buildTypedData(candidateStatus);
      const verdict = await verifyTypedDataSignature(
        {
          address: built.signerAddress,
          domain: built.domain,
          types: built.types,
          primaryType: built.primaryType,
          message: built.message,
          signature: adapter.signature,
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
      errors.push(`${prefix}_eip1271_rpc_required`);
    } else if (sigVerdict !== "valid") {
      errors.push(`${prefix}_signature_invalid`);
    }
  } catch {
    errors.push(`${prefix}_signature_error`);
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

function kybCryptoAdapter(input: VerifySupplierKybAttestationInput): AttestationCryptoAdapter {
  const { chainId, sid, attestation } = input;
  return {
    prefix: "kyb",
    attestationUid: attestation.attestationUid,
    status: attestation.status,
    ...(attestation.onChainRevokedAt !== undefined
      ? { onChainRevokedAt: attestation.onChainRevokedAt }
      : {}),
    signature: attestation.signature,
    computeExpectedUid: () =>
      computeKybAttestationUid({
        chainId,
        sid,
        registrarAccount: attestation.registrarAccount,
        version: attestation.version,
        proofHash: attestation.proofHash,
      }),
    buildTypedData: (status) => {
      const typed = buildSupplierKybAttestationRecordTypedData({
        chainId,
        sid,
        version: attestation.version,
        ...(attestation.registrarSid ? { registrarSid: attestation.registrarSid } : {}),
        registrarName: attestation.registrarName,
        level: attestation.level,
        status,
        attestedAt: attestation.attestedAt,
        ...(attestation.expiresAt ? { expiresAt: attestation.expiresAt } : {}),
        proofHash: attestation.proofHash,
        ...(attestation.proofUri ? { proofUri: attestation.proofUri } : {}),
        registrarAccount: attestation.registrarAccount,
      });
      return {
        signerAddress: typed.message.registrarAccount,
        domain: typed.domain,
        types: typed.types,
        primaryType: typed.primaryType,
        message: typed.message,
      };
    },
  };
}

function kyzCryptoAdapter(
  input: Omit<VerifyZhixuAttestationInput, "currentDescriptorHash">,
): AttestationCryptoAdapter {
  const { chainId, planId, planHash, attestation } = input;
  return {
    prefix: "zhixu_attestation",
    attestationUid: attestation.attestationUid,
    status: attestation.status,
    ...(attestation.onChainRevokedAt !== undefined
      ? { onChainRevokedAt: attestation.onChainRevokedAt }
      : {}),
    signature: attestation.signature,
    computeExpectedUid: () =>
      computeZhixuAttestationUid({
        chainId,
        planId,
        planHash,
        ...(attestation.descriptorHash !== undefined
          ? { descriptorHash: attestation.descriptorHash }
          : {}),
        attesterAccount: attestation.attesterAccount,
        version: attestation.version,
        proofHash: attestation.proofHash,
      }),
    buildTypedData: (status) => {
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
        status,
        attestedAt: attestation.attestedAt,
        ...(attestation.expiresAt !== undefined ? { expiresAt: attestation.expiresAt } : {}),
        proofHash: attestation.proofHash,
        ...(attestation.proofUri !== undefined ? { proofUri: attestation.proofUri } : {}),
        attesterAccount: attestation.attesterAccount,
      });
      return {
        signerAddress: typed.message.attesterAccount,
        domain: typed.domain,
        types: typed.types,
        primaryType: typed.primaryType,
        message: typed.message,
      };
    },
  };
}

export function verifySupplierKybAttestationCrypto(
  input: VerifySupplierKybAttestationInput,
  options?: TypedDataSignatureVerifyOptions,
): Promise<AttestationCryptoVerificationResult> {
  return verifyAttestationCrypto(kybCryptoAdapter(input), options);
}

export function verifyZhixuAttestationCrypto(
  input: Omit<VerifyZhixuAttestationInput, "currentDescriptorHash">,
  options?: TypedDataSignatureVerifyOptions,
): Promise<AttestationCryptoVerificationResult> {
  return verifyAttestationCrypto(kyzCryptoAdapter(input), options);
}

async function verifyAttestationDetailed(
  params: {
    readonly chainId: number;
    readonly prefix: AttestationPrefix;
    readonly caAccount: Address;
    readonly status: "attested" | "revoked";
    readonly attestedAt: string;
    readonly expiresAt?: string;
    readonly onChainRevokedAt?: string;
    readonly adapter: AttestationCryptoAdapter;
    readonly extraCheck?: (errors: string[]) => void;
  },
  options?: VerifyComplianceOptions,
  internalOptions?: {
    readonly requireAsOfForExpiring?: boolean;
    readonly skipChainIdCheck?: boolean;
    readonly precomputedCrypto?: AttestationCryptoVerificationResult;
  },
): Promise<DetailedAttestationResult> {
  const errors: string[] = [];
  const { prefix } = params;

  if (hasPartialAnchorOptions(options)) {
    errors.push("invalid_anchor_verification_options");
  }
  if (internalOptions?.skipChainIdCheck !== true) {
    await verifyLightRpcChainId(params.chainId, options, errors);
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
      ? trustedCaWhitelist.set.has(params.caAccount.toLowerCase())
      : undefined;

  const crypto =
    internalOptions?.precomputedCrypto ?? (await verifyAttestationCrypto(params.adapter, options));
  errors.push(...crypto.errors);
  params.extraCheck?.(errors);

  const hasExpiresAt = params.expiresAt !== undefined && params.expiresAt.trim().length > 0;
  if (effectiveAsOf !== undefined) {
    checkValidityWindow(
      {
        attestedAt: params.attestedAt,
        ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
        asOf: effectiveAsOf,
        prefix,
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
  const anchorConfig = resolveAnchorConfig(options);
  const skipRevocationRpcForUntrustedCa =
    trustedCaWhitelist.kind === "present" && trusted === false;
  if (
    crypto.expectedUid !== undefined &&
    anchorConfig !== undefined &&
    !skipRevocationRpcForUntrustedCa
  ) {
    const parsedRevokedAt = await readOnChainRevokedAt(
      anchorConfig,
      params.caAccount,
      crypto.expectedUid,
    );
    if (parsedRevokedAt === undefined) {
      errors.push(`${prefix}_onchain_revocation_read_invalid`);
    } else if (parsedRevokedAt === 0n) {
      if (params.onChainRevokedAt !== undefined) {
        errors.push(`${prefix}_onchain_revocation_not_found`);
      }
    } else {
      onChainRevokedAt = Number(parsedRevokedAt);
      if (
        params.onChainRevokedAt !== undefined &&
        (!DECIMAL_RE.test(params.onChainRevokedAt) ||
          BigInt(params.onChainRevokedAt) !== parsedRevokedAt)
      ) {
        errors.push(`${prefix}_onchain_revocation_timestamp_mismatch`);
      }
      const revokedAtEffectiveTime =
        effectiveAsOf === undefined || parsedRevokedAt <= BigInt(effectiveAsOf.seconds);
      if (revokedAtEffectiveTime && params.status !== "revoked") {
        errors.push(`${prefix}_revoked_onchain`);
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

export function verifySupplierKybAttestationWithCrypto(
  input: VerifySupplierKybAttestationInput,
  options?: VerifyComplianceOptions,
  precomputedCrypto?: AttestationCryptoVerificationResult,
): Promise<SupplierKybAttestationVerificationResult> {
  const { attestation } = input;
  return verifyAttestationDetailed(
    {
      chainId: input.chainId,
      prefix: "kyb",
      caAccount: attestation.registrarAccount,
      status: attestation.status,
      attestedAt: attestation.attestedAt,
      ...(attestation.expiresAt !== undefined ? { expiresAt: attestation.expiresAt } : {}),
      ...(attestation.onChainRevokedAt !== undefined
        ? { onChainRevokedAt: attestation.onChainRevokedAt }
        : {}),
      adapter: kybCryptoAdapter(input),
    },
    options,
    precomputedCrypto !== undefined ? { precomputedCrypto } : undefined,
  ).then((d) => d.result);
}

export function verifySupplierKybAttestation(
  input: VerifySupplierKybAttestationInput,
  options?: VerifyComplianceOptions,
): Promise<SupplierKybAttestationVerificationResult> {
  return verifySupplierKybAttestationWithCrypto(input, options);
}

export function verifyZhixuAttestation(
  input: VerifyZhixuAttestationInput,
  options?: VerifyComplianceOptions,
): Promise<ZhixuAttestationVerificationResult> {
  const { attestation, currentDescriptorHash } = input;
  return verifyAttestationDetailed(
    {
      chainId: input.chainId,
      prefix: "zhixu_attestation",
      caAccount: attestation.attesterAccount,
      status: attestation.status,
      attestedAt: attestation.attestedAt,
      ...(attestation.expiresAt !== undefined ? { expiresAt: attestation.expiresAt } : {}),
      ...(attestation.onChainRevokedAt !== undefined
        ? { onChainRevokedAt: attestation.onChainRevokedAt }
        : {}),
      adapter: kyzCryptoAdapter(input),
      extraCheck: (errors) => {
        if (
          currentDescriptorHash !== undefined &&
          (attestation.descriptorHash ?? ZERO_BYTES32).toLowerCase() !==
            currentDescriptorHash.toLowerCase()
        ) {
          errors.push("zhixu_attestation_descriptor_hash_mismatch");
        }
      },
    },
    options,
  ).then((d) => d.result);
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
    if (!isNonZeroBytes32(receipt.anchorRoot)) {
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

async function verifyDisclosureReceiptInclusionInternal(
  receipt: StoreDisclosureReceipt,
  options?: VerifyComplianceOptions,
  skipChainIdCheck = false,
): Promise<DisclosureReceiptVerificationResult> {
  const errors: string[] = [];

  if (hasPartialAnchorOptions(options)) {
    errors.push("invalid_anchor_verification_options");
  }
  const expectedAnchorers = parseAddressWhitelist(options?.expectedAnchorers);
  if (expectedAnchorers.kind === "invalid") {
    pushUnique(errors, "invalid_anchor_verification_options");
  }
  if (!skipChainIdCheck) {
    await verifyLightRpcChainId(receipt.chainId, options, errors);
  }

  const crypto = await verifyDisclosureReceiptCrypto(receipt, options);
  errors.push(...crypto.errors);

  let anchoredAt: number | undefined;
  const anchorConfig = resolveAnchorConfig(options);

  if (receipt.anchorRoot === undefined) {
    if (anchorConfig !== undefined && options?.allowUnanchored !== true) {
      errors.push("disclosure_receipt_unanchored");
    }
  } else if (anchorConfig !== undefined || expectedAnchorers.kind === "present") {
    if (receipt.anchorer === undefined) {
      errors.push("disclosure_receipt_missing_anchorer");
    } else if (!crypto.errors.includes("disclosure_receipt_anchorer_invalid")) {
      const anchorerTrusted =
        expectedAnchorers.kind !== "present" ||
        expectedAnchorers.set.has(receipt.anchorer.toLowerCase());
      if (!anchorerTrusted) {
        errors.push("disclosure_receipt_untrusted_anchorer");
      } else if (
        anchorConfig !== undefined &&
        !crypto.errors.includes("disclosure_receipt_anchor_root_invalid") &&
        expectedAnchorers.kind !== "invalid"
      ) {
        const rawAnchoredAt = await anchorConfig.publicClient.readContract({
          address: anchorConfig.anchorAddress,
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

  return {
    valid: errors.length === 0,
    errors,
    ...(anchoredAt !== undefined ? { anchoredAt } : {}),
  };
}

export function verifyDisclosureReceiptInclusion(
  receipt: StoreDisclosureReceipt,
  options?: VerifyComplianceOptions,
): Promise<DisclosureReceiptVerificationResult> {
  return verifyDisclosureReceiptInclusionInternal(receipt, options, false);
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

function isGlobalOptionError(error: string): boolean {
  return (
    error === "invalid_anchor_verification_options" ||
    error === "invalid_as_of_option" ||
    error === "invalid_trusted_ca_addresses" ||
    error === "chain_id_unverified" ||
    error === "chain_id_mismatch"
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
  return latestRevokedVersion !== undefined && version <= latestRevokedVersion;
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
  const wireRevokedBig = parsePositiveDecimalBigInt(params.wireOnChainRevokedAt);
  const wireRevokedAt = wireRevokedBig !== undefined ? Number(wireRevokedBig) : undefined;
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
  return current === undefined || candidate > current ? candidate : current;
}

function derivePlanOrderAsOf(
  pack: StoreComplianceProofPack,
  planId: Hex,
  chainFacts?: ChainFactsVerificationOutput,
): number | undefined {
  const target = planId.toLowerCase();
  if (chainFacts !== undefined) {
    return chainFacts.latestOnChainAtByPlanId.get(target);
  }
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
  return latest;
}

function deriveParticipantOrderAsOf(
  pack: StoreComplianceProofPack,
  participant: StoreComplianceProofParticipant,
  chainFacts?: ChainFactsVerificationOutput,
): number | undefined {
  const participantAccountLower = participant.account?.toLowerCase();
  if (chainFacts !== undefined) {
    let latestOnChain: number | undefined;
    for (const role of participant.roles) {
      const key = `${role.planId.toLowerCase()}:${role.orderId.toLowerCase()}`;
      latestOnChain = maxTimestamp(latestOnChain, chainFacts.latestOnChainAtByOrderKey.get(key));
    }
    if (participantAccountLower !== undefined) {
      latestOnChain = maxTimestamp(
        latestOnChain,
        chainFacts.latestOnChainAtBySubmitter.get(participantAccountLower),
      );
    }
    return latestOnChain;
  }

  const roleOrderKeys = new Set(
    participant.roles.map((r) => `${r.planId.toLowerCase()}:${r.orderId.toLowerCase()}`),
  );
  let latest: number | undefined;
  for (const order of pack.orders) {
    const key = `${order.planId.toLowerCase()}:${order.orderId.toLowerCase()}`;
    const inRole = roleOrderKeys.has(key);
    if (inRole && order.registeredAt?.blockTimestamp !== undefined) {
      latest = maxTimestamp(latest, parseTimestamp(order.registeredAt.blockTimestamp)?.seconds);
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
        latest = maxTimestamp(latest, parseTimestamp(milestone.provenance.blockTimestamp)?.seconds);
      }
    }
  }
  return latest;
}

function formatAttestationPackError(
  prefix: AttestationPrefix,
  error: string,
  subjectId: Hex,
  version: number,
  expectedUid?: Hex,
): string {
  if (
    error === `${prefix}_revoked_onchain` ||
    error === `${prefix}_onchain_revocation_timestamp_invalid` ||
    error === `${prefix}_revocation_status_inconsistent` ||
    error === `${prefix}_onchain_revocation_read_invalid` ||
    error === `${prefix}_onchain_revocation_not_found` ||
    error === `${prefix}_onchain_revocation_timestamp_mismatch`
  ) {
    return `${error}:${expectedUid ?? `${subjectId}:${version}`}`;
  }
  return `${error}:${subjectId}:${version}`;
}

function classifyAttestationVerdict(params: {
  readonly prefix: AttestationPrefix;
  readonly caAccount: Address;
  readonly version: number;
  readonly wireStatus: "attested" | "revoked";
  readonly wireOnChainRevokedAt?: string;
  readonly detailed: DetailedAttestationResult;
  readonly latestRevocationByCa: ReadonlyMap<string, number>;
  readonly trustedCaWhitelist: AddressWhitelistParse;
}): ComplianceAttestationVerdict {
  const { prefix, detailed, trustedCaWhitelist } = params;
  const { result, signatureValid, uidValid, signedStatus, effectiveAsOf } = detailed;

  if (!signatureValid || !uidValid) {
    return "invalid";
  }
  if (trustedCaWhitelist.kind === "present" && result.trusted === false) {
    return "untrusted_ca";
  }
  if (signedStatus === "revoked" || result.errors.includes(`${prefix}_revoked_onchain`)) {
    return "revoked";
  }
  const wireRevokedBig = parsePositiveDecimalBigInt(params.wireOnChainRevokedAt);
  const revokedAtSec =
    result.onChainRevokedAt ?? (wireRevokedBig !== undefined ? Number(wireRevokedBig) : undefined);
  if (revokedAtSec !== undefined) {
    if (effectiveAsOf === undefined || revokedAtSec <= effectiveAsOf.seconds) {
      return "revoked";
    }
  } else if (params.wireStatus === "revoked") {
    return "revoked";
  }
  if (isSupersededBySignedRevocation(params.caAccount, params.version, params.latestRevocationByCa)) {
    return "superseded";
  }
  if (result.errors.includes(`${prefix}_expired`)) {
    return "expired";
  }
  if (result.errors.includes(`${prefix}_not_yet_effective`)) {
    return "not_yet_effective";
  }
  if (!result.valid) {
    return "invalid";
  }
  return "active";
}

function recordAttestationVerdict(
  map: Map<string, ComplianceAttestationVerdict>,
  uid: string,
  verdict: ComplianceAttestationVerdict,
): void {
  const key = uid.toLowerCase();
  const prev = map.get(key);
  if (prev === undefined || VERDICT_SEVERITY[verdict] > VERDICT_SEVERITY[prev]) {
    map.set(key, verdict);
  }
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
    [exists, payloadHash, , rawSubmittedAt, submitter] = raw;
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
    !isBytes32Hex(payloadHash) ||
    submittedAt === undefined ||
    typeof submitter !== "string" ||
    !isAddress(submitter, { strict: false })
  ) {
    return undefined;
  }
  return { exists, payloadHash, submittedAt, submitter: submitter as Address };
}

function parseStageSignalStateResult(raw: unknown): ParsedStageSignalState | undefined {
  let rawCount: unknown;
  let lastSubmitter: unknown;
  let rawLastAt: unknown;
  let ambiguous: unknown;
  if (Array.isArray(raw) && raw.length >= 4) {
    [rawCount, lastSubmitter, rawLastAt, ambiguous] = raw;
  } else if (raw !== null && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    rawCount = record["count"];
    lastSubmitter = record["lastSubmitter"];
    rawLastAt = record["lastAt"];
    ambiguous = record["ambiguous"];
  } else {
    return undefined;
  }
  const count = parseNonNegativeBigInt(rawCount);
  const lastAt = parseNonNegativeBigInt(rawLastAt);
  if (
    count === undefined ||
    typeof lastSubmitter !== "string" ||
    !isAddress(lastSubmitter, { strict: false }) ||
    lastAt === undefined ||
    typeof ambiguous !== "boolean"
  ) {
    return undefined;
  }
  return { count, lastSubmitter: lastSubmitter as Address, lastAt, ambiguous };
}

function parseStageFileResult(
  raw: unknown,
): { readonly exists: boolean; readonly payload: Hex } | undefined {
  let exists: unknown;
  let payload: unknown;
  if (Array.isArray(raw) && raw.length >= 2) {
    [exists, payload] = raw;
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
    [dkid, fromPlanId, fromOrderId, toPlanId, toOrderId, toStageId, toConsent, rawBoundAt, exists] =
      raw;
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
    !isBytes32Hex(dkid) ||
    !isBytes32Hex(fromPlanId) ||
    !isBytes32Hex(fromOrderId) ||
    !isBytes32Hex(toPlanId) ||
    !isBytes32Hex(toOrderId) ||
    !isBytes32Hex(toStageId) ||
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
  const latestOnChainAtByOrderKey = new Map<string, number>();
  const latestOnChainAtByPlanId = new Map<string, number>();
  const latestOnChainAtBySubmitter = new Map<string, number>();
  const receiptChainErrorsByReceiptId = new Map<string, string[]>();

  const recordReceiptChainError = (receiptId: Hex, error: string): void => {
    chainErrors.push(error);
    const key = receiptId.toLowerCase();
    const list = receiptChainErrorsByReceiptId.get(key);
    if (list === undefined) {
      receiptChainErrorsByReceiptId.set(key, [error]);
    } else {
      pushUnique(list, error);
    }
  };

  const output = (): ChainFactsVerificationOutput => ({
    errors: chainErrors,
    latestOnChainAtByOrderKey,
    latestOnChainAtByPlanId,
    latestOnChainAtBySubmitter,
    receiptChainErrorsByReceiptId,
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
  if (pack.participants.length > 0 || pack.disclosureReceipts.length > 0) {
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
    const queuedSids = new Set<string>();
    const enqueueAccountOf = (sid: Hex): void => {
      const sidKey = sid.toLowerCase();
      if (queuedSids.has(sidKey)) {
        return;
      }
      queuedSids.add(sidKey);
      calls.push({
        address: identityRegistryAddress!,
        abi: IDENTITY_REGISTRY_ABI,
        functionName: "accountOf",
        args: [sid],
      });
      validators.push((entry) => {
        if (
          entry.status !== "success" ||
          typeof entry.result !== "string" ||
          !isAddress(entry.result, { strict: false })
        ) {
          onChainAccountBySid.set(sidKey, null);
        } else {
          onChainAccountBySid.set(sidKey, entry.result.toLowerCase() as Address);
        }
      });
    };
    for (const participant of pack.participants) {
      enqueueAccountOf(participant.sid);
    }
    for (const receipt of pack.disclosureReceipts) {
      enqueueAccountOf(receipt.viewerSid);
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
      if (entry.status !== "success" || !isBytes32Hex(entry.result)) {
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
        const parsed = entry.status === "success" ? parseSignalResult(entry.result) : undefined;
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
        const onChainSubmitterLower = parsed.submitter.toLowerCase();
        if (onChainSubmitterLower !== milestone.submitter.toLowerCase()) {
          chainErrors.push(
            `chain_signal_submitter_mismatch:${order.orderId}:${milestone.sourceId}:${milestone.signalId}`,
          );
        }
        if (parsed.payloadHash.toLowerCase() !== milestone.payloadHash.toLowerCase()) {
          chainErrors.push(
            `chain_signal_payload_hash_mismatch:${order.orderId}:${milestone.sourceId}:${milestone.signalId}`,
          );
        }
        if (
          milestone.provenance.blockTimestamp !== undefined &&
          milestone.provenance.blockTimestamp !== parsed.submittedAt.toString()
        ) {
          const stageRef = milestone.stageId ?? milestone.sourceId;
          chainErrors.push(
            `chain_signal_timestamp_mismatch:${order.planId}:${order.orderId}:${stageRef}`,
          );
        }
        if (parsed.submittedAt > 0n && parsed.submittedAt <= BigInt(Number.MAX_SAFE_INTEGER)) {
          const submittedAtSec = Number(parsed.submittedAt);
          updateMaxMap(latestOnChainAtByOrderKey, orderKey, submittedAtSec);
          updateMaxMap(latestOnChainAtByPlanId, orderPlanLower, submittedAtSec);
          updateMaxMap(latestOnChainAtBySubmitter, onChainSubmitterLower, submittedAtSec);
        }
      });
    }
  }

  const effectiveSupplierByRoleKey = new Map<string, Hex | null>();
  const stageSignalStateByRoleKey = new Map<string, ParsedStageSignalState | null>();
  const seenRoleCheckKeys = new Set<string>();
  for (const participant of pack.participants) {
    for (const role of participant.roles) {
      const rolePlanLower = role.planId.toLowerCase();
      const roleOrderKey = `${rolePlanLower}:${role.orderId.toLowerCase()}`;
      const roleKey = `${roleOrderKey}:${role.stageId.toLowerCase()}`;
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
        if (entry.status !== "success" || !isBytes32Hex(entry.result)) {
          effectiveSupplierByRoleKey.set(roleKey, null);
        } else {
          effectiveSupplierByRoleKey.set(roleKey, entry.result.toLowerCase() as Hex);
        }
      });

      calls.push({
        address: config.stateMachineAddress,
        abi: STATE_MACHINE_ABI,
        functionName: "stageSignalState",
        args: [role.planId, role.orderId, role.stageId],
      });
      validators.push((entry) => {
        const parsed =
          entry.status === "success" ? parseStageSignalStateResult(entry.result) : undefined;
        if (parsed === undefined) {
          stageSignalStateByRoleKey.set(roleKey, null);
          return;
        }
        stageSignalStateByRoleKey.set(roleKey, parsed);
        if (
          parsed.count > 0n &&
          parsed.lastAt > 0n &&
          parsed.lastAt <= BigInt(Number.MAX_SAFE_INTEGER)
        ) {
          const lastAtSec = Number(parsed.lastAt);
          updateMaxMap(latestOnChainAtByOrderKey, roleOrderKey, lastAtSec);
          updateMaxMap(latestOnChainAtByPlanId, rolePlanLower, lastAtSec);
          if (!parsed.ambiguous && isNonZeroAddress(parsed.lastSubmitter)) {
            updateMaxMap(
              latestOnChainAtBySubmitter,
              parsed.lastSubmitter.toLowerCase(),
              lastAtSec,
            );
          }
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
      const parsed = entry.status === "success" ? parseStageFileResult(entry.result) : undefined;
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
        const parsed = entry.status === "success" ? parseDockLinkResult(entry.result) : undefined;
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

  if (identityRegistryAddress !== undefined) {
    for (const participant of pack.participants) {
      const onChainAccount = onChainAccountBySid.get(participant.sid.toLowerCase());
      if (onChainAccount === undefined || onChainAccount === null) {
        chainErrors.push(`chain_participant_account_read_failed:${participant.sid}`);
      } else if (participant.account === undefined) {
        chainErrors.push(
          onChainAccount === ZERO_ADDRESS
            ? `chain_participant_not_registered:${participant.sid}`
            : `chain_participant_account_mismatch:${participant.sid}`,
        );
      } else if (
        onChainAccount === ZERO_ADDRESS ||
        onChainAccount !== participant.account.toLowerCase()
      ) {
        chainErrors.push(`chain_participant_account_mismatch:${participant.sid}`);
      }
    }

    for (const receipt of pack.disclosureReceipts) {
      const onChainViewer = onChainAccountBySid.get(receipt.viewerSid.toLowerCase());
      if (onChainViewer === undefined || onChainViewer === null) {
        recordReceiptChainError(
          receipt.receiptId,
          `chain_disclosure_receipt_viewer_read_failed:${receipt.receiptId}`,
        );
      } else if (
        onChainViewer === ZERO_ADDRESS ||
        onChainViewer !== receipt.viewerAccount.toLowerCase()
      ) {
        recordReceiptChainError(
          receipt.receiptId,
          `chain_disclosure_receipt_viewer_mismatch:${receipt.receiptId}`,
        );
      }
    }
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
      const stageState = stageSignalStateByRoleKey.get(roleKey);
      if (
        effectiveSid === undefined ||
        effectiveSid === null ||
        stageState === undefined ||
        stageState === null
      ) {
        chainErrors.push(
          `chain_participant_role_read_failed:${participant.sid}:${role.planId}:${role.orderId}:${role.stageId}`,
        );
        continue;
      }
      if (effectiveSid !== ZERO_BYTES32 && effectiveSid === sidLower) {
        continue;
      }
      if (
        verifiedParticipantAccount !== undefined &&
        stageState.count > 0n &&
        !stageState.ambiguous &&
        stageState.lastSubmitter.toLowerCase() === verifiedParticipantAccount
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
    return targetLower !== ZERO_BYTES32 && participantSids.has(targetLower);
  }
  if (!hasPlan && hasOrder) {
    return false;
  }
  if (hasPlan && !hasOrder) {
    return (
      pack.rootOrder.planId.toLowerCase() === receiptPlanLower ||
      pack.orders.some((o) => o.planId.toLowerCase() === receiptPlanLower) ||
      pack.plans.some((p) => p.planId.toLowerCase() === receiptPlanLower)
    );
  }
  return (
    (pack.rootOrder.planId.toLowerCase() === receiptPlanLower &&
      pack.rootOrder.orderId.toLowerCase() === receiptOrderLower) ||
    pack.orders.some(
      (o) =>
        o.planId.toLowerCase() === receiptPlanLower &&
        o.orderId.toLowerCase() === receiptOrderLower,
    )
  );
}

interface SubjectAttestationEvalItem {
  readonly attestationUid: Hex;
  readonly caAccount: Address;
  readonly version: number;
  readonly attestedAt: string;
  readonly wireStatus: "attested" | "revoked";
  readonly wireOnChainRevokedAt?: string;
  readonly detailed: DetailedAttestationResult;
}

function evaluateSubjectAttestations(params: {
  readonly prefix: AttestationPrefix;
  readonly subjectId: Hex;
  readonly noTrustedErrorPrefix: "plan_no_trusted_kyz" | "participant_no_trusted_kyb";
  readonly items: readonly SubjectAttestationEvalItem[];
  readonly effectiveAsOf: number | string | undefined;
  readonly trustedCaWhitelist: AddressWhitelistParse;
  readonly ignoreErrorWhenHasTrusted?: string;
  readonly errors: string[];
  readonly trustedIds: Hex[];
  readonly trustedIdSet: Set<string>;
  readonly untrustedIds: Hex[];
  readonly verdictMap: Map<string, ComplianceAttestationVerdict>;
}): void {
  const {
    prefix,
    subjectId,
    noTrustedErrorPrefix,
    items,
    effectiveAsOf,
    trustedCaWhitelist,
    ignoreErrorWhenHasTrusted,
    errors,
    trustedIds,
    trustedIdSet,
    untrustedIds,
    verdictMap,
  } = params;

  const latestRevocationByCa = computeLatestSignedRevocationVersionByCa(
    items.map((item) => ({
      caAddress: item.caAccount,
      version: item.version,
      attestedAt: item.attestedAt,
      signatureValid: item.detailed.signatureValid,
      uidValid: item.detailed.uidValid,
      signedStatus: item.detailed.signedStatus,
    })),
    effectiveAsOf,
  );

  let hasTrustedValid = false;
  for (const item of items) {
    const verdict = classifyAttestationVerdict({
      prefix,
      caAccount: item.caAccount,
      version: item.version,
      wireStatus: item.wireStatus,
      ...(item.wireOnChainRevokedAt !== undefined
        ? { wireOnChainRevokedAt: item.wireOnChainRevokedAt }
        : {}),
      detailed: item.detailed,
      latestRevocationByCa,
      trustedCaWhitelist,
    });
    recordAttestationVerdict(verdictMap, item.attestationUid, verdict);

    if (
      trustedCaWhitelist.kind === "present" &&
      item.detailed.result.trusted === true &&
      verdict === "active"
    ) {
      hasTrustedValid = true;
    }
  }

  for (const item of items) {
    const { result } = item.detailed;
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
            if (err === `${prefix}_revoked_onchain`) {
              errors.push(
                formatAttestationPackError(prefix, err, subjectId, item.version, result.expectedUid),
              );
            }
            continue;
          }
          if (ignoreErrorWhenHasTrusted !== undefined && err === ignoreErrorWhenHasTrusted && hasTrustedValid) {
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
      errors.push(
        formatAttestationPackError(prefix, err, subjectId, item.version, result.expectedUid),
      );
    }
  }

  if (trustedCaWhitelist.kind === "present") {
    if (hasTrustedValid) {
      const idLower = subjectId.toLowerCase() as Hex;
      if (!trustedIdSet.has(idLower)) {
        trustedIdSet.add(idLower);
        trustedIds.push(idLower);
      }
    } else {
      untrustedIds.push(subjectId);
      errors.push(`${noTrustedErrorPrefix}:${subjectId}`);
    }
  }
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
  const verdictMap = new Map<string, ComplianceAttestationVerdict>();
  const receiptAnchoredAtMap = new Map<string, number>();
  const receiptVerificationsMap = new Map<string, DisclosureReceiptVerificationResult>();

  const recordRevokedUid = (uid: Hex): void => {
    const key = uid.toLowerCase();
    if (!onChainRevokedUidSet.has(key)) {
      onChainRevokedUidSet.add(key);
      onChainRevokedUids.push(uid);
    }
  };

  if (pack.schemaVersion !== COMPLIANCE_PROOF_PACK_SCHEMA_VERSION) {
    errors.push("proof_pack_schema_version_invalid");
  }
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
  const chainIdOk = await verifyLightRpcChainId(pack.chainId, options, errors);

  const { packHash, disclosureReceipts, ...packBody } = pack;
  const computedPackHash = hashCanonicalJson(packBody).toLowerCase() as Hex;
  if (computedPackHash !== packHash.toLowerCase()) {
    errors.push("proof_pack_hash_mismatch");
  }

  const rootPlanLower = pack.rootOrder.planId.toLowerCase();
  const rootOrderLower = pack.rootOrder.orderId.toLowerCase();
  const rootOrderKey = `${rootPlanLower}:${rootOrderLower}`;
  const orderKeySet = new Set<string>();
  const referencedPlanIds = new Set<string>([rootPlanLower]);
  let rootOrderCount = 0;
  let matchingRootOrderFound = false;
  const milestoneSubmitters = new Set<string>();

  for (const order of pack.orders) {
    const orderPlanLower = order.planId.toLowerCase();
    const orderKey = `${orderPlanLower}:${order.orderId.toLowerCase()}`;
    referencedPlanIds.add(orderPlanLower);
    if (orderKeySet.has(orderKey)) {
      errors.push(`pack_duplicate_order:${order.planId}:${order.orderId}`);
    } else {
      orderKeySet.add(orderKey);
    }
    if (order.relationToRoot === "root") {
      rootOrderCount += 1;
      if (orderKey === rootOrderKey) {
        matchingRootOrderFound = true;
      }
    }
    const seenMilestones = new Set<string>();
    for (const milestone of order.milestones) {
      const msKey = `${milestone.sourceId.toLowerCase()}:${milestone.signalId.toLowerCase()}`;
      if (seenMilestones.has(msKey)) {
        errors.push(
          `pack_duplicate_milestone:${order.planId}:${order.orderId}:${milestone.sourceId}:${milestone.signalId}`,
        );
      } else {
        seenMilestones.add(msKey);
      }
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

  const dockAdjacency = new Map<string, Set<string>>();
  const addDockEdge = (from: string, to: string): void => {
    let neighbors = dockAdjacency.get(from);
    if (neighbors === undefined) {
      neighbors = new Set<string>();
      dockAdjacency.set(from, neighbors);
    }
    neighbors.add(to);
  };
  for (const link of pack.dockLinks) {
    const fromKey = `${link.fromPlanId.toLowerCase()}:${link.fromOrderId.toLowerCase()}`;
    const toKey = `${link.toPlanId.toLowerCase()}:${link.toOrderId.toLowerCase()}`;
    if (!orderKeySet.has(fromKey) || !orderKeySet.has(toKey)) {
      errors.push(`pack_orphan_dock_link:${link.linkId}`);
      continue;
    }
    addDockEdge(fromKey, toKey);
    addDockEdge(toKey, fromKey);
  }

  const reachableOrders = new Set<string>();
  if (matchingRootOrderFound) {
    reachableOrders.add(rootOrderKey);
    const bfsQueue: string[] = [rootOrderKey];
    for (let idx = 0; idx < bfsQueue.length; idx += 1) {
      const neighbors = dockAdjacency.get(bfsQueue[idx]!);
      if (neighbors === undefined) {
        continue;
      }
      for (const next of neighbors) {
        if (!reachableOrders.has(next)) {
          reachableOrders.add(next);
          bfsQueue.push(next);
        }
      }
    }
  }
  for (const order of pack.orders) {
    if (order.relationToRoot === "linked") {
      const orderKey = `${order.planId.toLowerCase()}:${order.orderId.toLowerCase()}`;
      if (!reachableOrders.has(orderKey)) {
        errors.push(`pack_disconnected_linked_order:${order.planId}:${order.orderId}`);
      }
    }
  }

  if (pack.participants.length === 0) {
    errors.push("pack_missing_participants");
  }

  const participantAccountSet = new Set<string>();
  const seenParticipantSids = new Set<string>();
  for (const participant of pack.participants) {
    const sidKey = participant.sid.toLowerCase();
    if (seenParticipantSids.has(sidKey)) {
      errors.push(`pack_duplicate_participant:${participant.sid}`);
    } else {
      seenParticipantSids.add(sidKey);
    }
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
    chainFactsVerified = chainIdOk && chainFacts.errors.length === 0;
  }

  const planByIdLower = new Map<string, StoreComplianceProofPack["plans"][number]>();
  for (const plan of pack.plans) {
    const planKey = plan.planId.toLowerCase();
    if (planByIdLower.has(planKey)) {
      errors.push(`pack_duplicate_plan:${plan.planId}`);
    } else {
      planByIdLower.set(planKey, plan);
    }
    if (!referencedPlanIds.has(planKey)) {
      errors.push(`pack_orphan_plan:${plan.planId}`);
    }

    if (plan.descriptor !== undefined) {
      const descCheck = await verifyPlanDescriptor(
        {
          chainId: pack.chainId,
          planId: plan.planId,
          planHash: plan.planHash,
          ...(plan.publisher !== undefined ? { publisher: plan.publisher } : {}),
          descriptor: plan.descriptor,
        },
        options,
        true,
      );
      if (!descCheck.valid && descCheck.error !== undefined) {
        errors.push(`${descCheck.error}:${plan.planId}`);
      }
    }

    const planEffectiveAsOf =
      options?.asOf ?? derivePlanOrderAsOf(pack, plan.planId, chainFacts);
    const planAttestationOptions: VerifyComplianceOptions = {
      ...options,
      ...(planEffectiveAsOf !== undefined ? { asOf: planEffectiveAsOf } : {}),
    };
    const currentDescriptorHash =
      plan.descriptor !== undefined ? (plan.descriptor.descriptorHash ?? ZERO_BYTES32) : undefined;

    const kyzItems: SubjectAttestationEvalItem[] = [];
    for (const attestation of plan.attestations) {
      const detailed = await verifyAttestationDetailed(
        {
          chainId: pack.chainId,
          prefix: "zhixu_attestation",
          caAccount: attestation.attesterAccount,
          status: attestation.status,
          attestedAt: attestation.attestedAt,
          ...(attestation.expiresAt !== undefined ? { expiresAt: attestation.expiresAt } : {}),
          ...(attestation.onChainRevokedAt !== undefined
            ? { onChainRevokedAt: attestation.onChainRevokedAt }
            : {}),
          adapter: kyzCryptoAdapter({
            chainId: pack.chainId,
            planId: plan.planId,
            planHash: plan.planHash,
            attestation,
          }),
          extraCheck: (attErrors) => {
            if (
              currentDescriptorHash !== undefined &&
              (attestation.descriptorHash ?? ZERO_BYTES32).toLowerCase() !==
                currentDescriptorHash.toLowerCase()
            ) {
              attErrors.push("zhixu_attestation_descriptor_hash_mismatch");
            }
          },
        },
        planAttestationOptions,
        { requireAsOfForExpiring: true, skipChainIdCheck: true },
      );
      if (detailed.result.onChainRevokedAt !== undefined && detailed.result.expectedUid !== undefined) {
        recordRevokedUid(detailed.result.expectedUid);
      }
      kyzItems.push({
        attestationUid: attestation.attestationUid,
        caAccount: attestation.attesterAccount,
        version: attestation.version,
        attestedAt: attestation.attestedAt,
        wireStatus: attestation.status,
        ...(attestation.onChainRevokedAt !== undefined
          ? { wireOnChainRevokedAt: attestation.onChainRevokedAt }
          : {}),
        detailed,
      });
    }

    evaluateSubjectAttestations({
      prefix: "zhixu_attestation",
      subjectId: plan.planId,
      noTrustedErrorPrefix: "plan_no_trusted_kyz",
      items: kyzItems,
      effectiveAsOf: planEffectiveAsOf,
      trustedCaWhitelist,
      ignoreErrorWhenHasTrusted: "zhixu_attestation_descriptor_hash_mismatch",
      errors,
      trustedIds: trustedPlanIds,
      trustedIdSet: trustedPlanIdSet,
      untrustedIds: untrustedPlanIds,
      verdictMap,
    });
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

    const kybItems: SubjectAttestationEvalItem[] = [];
    for (const kyb of participant.kybAttestations) {
      const detailed = await verifyAttestationDetailed(
        {
          chainId: pack.chainId,
          prefix: "kyb",
          caAccount: kyb.registrarAccount,
          status: kyb.status,
          attestedAt: kyb.attestedAt,
          ...(kyb.expiresAt !== undefined ? { expiresAt: kyb.expiresAt } : {}),
          ...(kyb.onChainRevokedAt !== undefined
            ? { onChainRevokedAt: kyb.onChainRevokedAt }
            : {}),
          adapter: kybCryptoAdapter({
            chainId: pack.chainId,
            sid: participant.sid,
            attestation: kyb,
          }),
        },
        participantKybOptions,
        { requireAsOfForExpiring: true, skipChainIdCheck: true },
      );
      if (detailed.result.onChainRevokedAt !== undefined && detailed.result.expectedUid !== undefined) {
        recordRevokedUid(detailed.result.expectedUid);
      }
      kybItems.push({
        attestationUid: kyb.attestationUid,
        caAccount: kyb.registrarAccount,
        version: kyb.version,
        attestedAt: kyb.attestedAt,
        wireStatus: kyb.status,
        ...(kyb.onChainRevokedAt !== undefined
          ? { wireOnChainRevokedAt: kyb.onChainRevokedAt }
          : {}),
        detailed,
      });
    }

    evaluateSubjectAttestations({
      prefix: "kyb",
      subjectId: participant.sid,
      noTrustedErrorPrefix: "participant_no_trusted_kyb",
      items: kybItems,
      effectiveAsOf: participantEffectiveAsOf,
      trustedCaWhitelist,
      errors,
      trustedIds: trustedParticipantSids,
      trustedIdSet: trustedParticipantSidSet,
      untrustedIds: untrustedParticipantSids,
      verdictMap,
    });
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
    const receiptCheck = await verifyDisclosureReceiptInclusionInternal(receipt, options, true);
    for (const err of contextErrors) {
      errors.push(err);
    }
    if (!receiptCheck.valid) {
      for (const err of receiptCheck.errors) {
        if (isGlobalOptionError(err)) {
          pushUnique(errors, err);
        } else {
          errors.push(err);
        }
      }
    }

    const receiptIdKey = receipt.receiptId.toLowerCase();
    const chainReceiptErrors = chainFacts?.receiptChainErrorsByReceiptId.get(receiptIdKey) ?? [];
    const combinedErrors = [...contextErrors, ...receiptCheck.errors, ...chainReceiptErrors];
    const existingResult = receiptVerificationsMap.get(receiptIdKey);
    if (existingResult === undefined) {
      receiptVerificationsMap.set(receiptIdKey, {
        valid: combinedErrors.length === 0,
        errors: combinedErrors,
        ...(receiptCheck.anchoredAt !== undefined ? { anchoredAt: receiptCheck.anchoredAt } : {}),
      });
    } else {
      const mergedErrors = [...existingResult.errors];
      for (const err of combinedErrors) {
        pushUnique(mergedErrors, err);
      }
      const anchoredAt = receiptCheck.anchoredAt ?? existingResult.anchoredAt;
      receiptVerificationsMap.set(receiptIdKey, {
        valid: existingResult.valid && combinedErrors.length === 0,
        errors: mergedErrors,
        ...(anchoredAt !== undefined ? { anchoredAt } : {}),
      });
    }
    if (receiptCheck.anchoredAt !== undefined) {
      receiptAnchoredAtMap.set(receiptIdKey, receiptCheck.anchoredAt);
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
    attestationVerdictsByUid: Object.fromEntries(verdictMap),
    disclosureReceiptAnchoredAtById: Object.fromEntries(receiptAnchoredAtMap),
    disclosureReceiptVerificationsById: Object.fromEntries(receiptVerificationsMap),
  };
}

export interface VerifyEntityDelegationOptions extends VerifyComplianceOptions {
  readonly expectedEntitySid?: Hex;
  readonly expectedDelegateSid?: Hex;
  readonly expectedDelegateAccount?: Address;
  readonly expectedPlanId?: Hex;
  readonly expectedOrderId?: Hex;
  readonly expectedAudience?: Address;
  readonly identityRegistryAddress?: Address;
  readonly identityRegistryClient?: ChainFactsReader;
  readonly entityKybAttestations?: readonly StoreSupplierKybAttestation[];
  readonly requireTrustedEntityKyb?: boolean;
}

export interface EntityDelegationVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly delegationUid?: Hex;
  readonly onChainRevokedAt?: number;
  readonly entityKybTrusted?: boolean;
  readonly entityKybResults?: readonly SupplierKybAttestationVerificationResult[];
}

export async function verifyEntityDelegation(
  delegation: StoreEntityDelegation,
  options?: VerifyEntityDelegationOptions,
): Promise<EntityDelegationVerificationResult> {
  const errors: string[] = [];

  if (hasPartialAnchorOptions(options)) {
    pushUnique(errors, "anchor_config_incomplete");
  }
  const hasIdClient = options?.identityRegistryClient !== undefined;
  const hasIdAddr = options?.identityRegistryAddress !== undefined;
  if (hasIdClient !== hasIdAddr || (hasIdAddr && !isNonZeroAddress(options.identityRegistryAddress))) {
    pushUnique(errors, "identity_registry_config_incomplete");
  }

  let typedData: ReturnType<typeof buildEntityDelegationTypedData>;
  let delegationUid: Hex;
  try {
    typedData = buildEntityDelegationTypedData(delegation);
    delegationUid = computeEntityDelegationUid(delegation);
  } catch {
    errors.push("delegation_invalid_fields");
    return { valid: false, errors };
  }

  if (
    delegation.delegationUid !== undefined &&
    delegation.delegationUid.toLowerCase() !== delegationUid
  ) {
    errors.push("delegation_uid_mismatch");
  }

  await verifyLightRpcChainId(typedData.domain.chainId, options, errors);

  if (
    options?.expectedEntitySid !== undefined &&
    typedData.message.entitySid !== options.expectedEntitySid.toLowerCase()
  ) {
    errors.push("delegation_entity_sid_mismatch");
  }
  if (
    options?.expectedDelegateSid !== undefined &&
    typedData.message.delegateSid !== options.expectedDelegateSid.toLowerCase()
  ) {
    errors.push("delegation_delegate_sid_mismatch");
  }
  if (
    options?.expectedDelegateAccount !== undefined &&
    typedData.message.delegateAccount !== options.expectedDelegateAccount.toLowerCase()
  ) {
    errors.push("delegation_delegate_account_mismatch");
  }
  if (
    typedData.message.planId !== ZERO_BYTES32 &&
    (options?.expectedPlanId === undefined ||
      typedData.message.planId !== options.expectedPlanId.toLowerCase())
  ) {
    errors.push("delegation_plan_scope_mismatch");
  }
  if (
    typedData.message.orderId !== ZERO_BYTES32 &&
    (options?.expectedOrderId === undefined ||
      typedData.message.orderId !== options.expectedOrderId.toLowerCase())
  ) {
    errors.push("delegation_order_scope_mismatch");
  }
  if (
    typedData.message.audience !== ZERO_ADDRESS &&
    (options?.expectedAudience === undefined ||
      typedData.message.audience !== options.expectedAudience.toLowerCase())
  ) {
    errors.push("delegation_audience_mismatch");
  }

  const parsedAsOf =
    options?.asOf !== undefined
      ? parseTimestamp(options.asOf)
      : { seconds: Math.floor(Date.now() / 1000), ms: Date.now() };
  if (parsedAsOf === undefined) {
    pushUnique(errors, "invalid_as_of");
  } else {
    if (parsedAsOf.seconds < delegation.issuedAt) {
      errors.push("delegation_not_yet_valid");
    }
    if (parsedAsOf.seconds > delegation.expiresAt) {
      errors.push("delegation_expired");
    }
  }

  const sigVerdict = await verifyTypedDataSignature(
    {
      address: typedData.message.entityAccount,
      domain: typedData.domain,
      types: typedData.types,
      primaryType: typedData.primaryType,
      message: typedData.message,
      signature: delegation.signature,
    },
    options,
  );
  if (sigVerdict === "eip1271_rpc_required") {
    errors.push("delegation_eip1271_rpc_required");
  } else if (sigVerdict !== "valid") {
    errors.push("delegation_signature_invalid");
  }

  const idClient =
    options?.identityRegistryClient ?? options?.chainVerification?.publicClient;
  const idAddress =
    options?.identityRegistryAddress ?? options?.chainVerification?.identityRegistryAddress;
  if (idClient !== undefined && isNonZeroAddress(idAddress)) {
    try {
      const [onChainEntityAccount, onChainDelegateAccount] = await Promise.all([
        idClient.readContract({
          address: idAddress,
          abi: IDENTITY_REGISTRY_ABI,
          functionName: "accountOf",
          args: [typedData.message.entitySid],
        }),
        idClient.readContract({
          address: idAddress,
          abi: IDENTITY_REGISTRY_ABI,
          functionName: "accountOf",
          args: [typedData.message.delegateSid],
        }),
      ]);
      if (
        typeof onChainEntityAccount !== "string" ||
        !isNonZeroAddress(onChainEntityAccount) ||
        onChainEntityAccount.toLowerCase() !== typedData.message.entityAccount
      ) {
        errors.push("delegation_entity_account_mismatch");
      }
      if (
        typeof onChainDelegateAccount !== "string" ||
        !isNonZeroAddress(onChainDelegateAccount) ||
        onChainDelegateAccount.toLowerCase() !== typedData.message.delegateAccount
      ) {
        errors.push("delegation_delegate_account_mismatch");
      }
    } catch {
      errors.push("delegation_identity_registry_rpc_failed");
    }
  }

  let onChainRevokedAt: number | undefined;
  const anchorConfig = resolveAnchorConfig(options);
  if (anchorConfig !== undefined) {
    try {
      const revoked = await readOnChainRevokedAt(
        anchorConfig,
        typedData.message.entityAccount,
        delegationUid,
      );
      if (revoked === undefined) {
        errors.push("delegation_revocation_rpc_failed");
      } else if (revoked > 0n) {
        const revokedSec =
          revoked <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(revoked) : Number.MAX_SAFE_INTEGER;
        onChainRevokedAt = revokedSec;
        if (parsedAsOf === undefined || revokedSec <= parsedAsOf.seconds) {
          errors.push("delegation_revoked_on_chain");
        }
      }
    } catch {
      errors.push("delegation_revocation_rpc_failed");
    }
  }

  let entityKybTrusted: boolean | undefined;
  let entityKybResults: SupplierKybAttestationVerificationResult[] | undefined;
  if (options?.entityKybAttestations !== undefined) {
    entityKybResults = await Promise.all(
      options.entityKybAttestations.map((attestation) =>
        verifySupplierKybAttestation(
          {
            chainId: typedData.domain.chainId,
            sid: typedData.message.entitySid,
            attestation,
          },
          options,
        ),
      ),
    );
    entityKybTrusted = entityKybResults.some(
      (result) =>
        result.valid &&
        result.signedStatus === "attested" &&
        (options.trustedCaAddresses === undefined || result.trusted === true),
    );
    if (options.requireTrustedEntityKyb !== false && !entityKybTrusted) {
      errors.push("delegation_entity_kyb_untrusted");
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    delegationUid,
    ...(onChainRevokedAt !== undefined ? { onChainRevokedAt } : {}),
    ...(entityKybTrusted !== undefined ? { entityKybTrusted } : {}),
    ...(entityKybResults !== undefined ? { entityKybResults } : {}),
  };
}
