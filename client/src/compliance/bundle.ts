// Two-layer compliance bundle assembler, strict fail-closed verifier with
// pluggable FilePayloadVerifier, and client-side federated multi-store proof
// pack & bundle assembler (`assembleMultiStoreComplianceBundle`). Store wire
// DTOs and decoders are single-sourced in @zhixu-store/contract; proof pack
// and supplier profile verification are single-sourced in store-read/verify.

import type {
  ChainOnChainPlan,
  ChainOnChainSupplier,
  ChainOrderDockLink,
  ChainOrderProjection,
  ChainOrderResponse,
  ChainProvenance,
  ChainSupplierOnChainStatus,
} from "@uvp-eth/chain-read-contract";
import { COMPLIANCE_ANCHOR_ABI, normalizeBytes32 } from "@uvp-eth/protocol-bindings";
import {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  buildZhixuRecordTypedData,
  computeCanonicalPayloadHash,
  decodeStoreComplianceProofPack,
  type StoreComplianceProofDocumentFingerprint,
  type StoreComplianceProofMilestone,
  type StoreComplianceProofOrder,
  type StoreComplianceProofPack,
  type StoreComplianceProofParticipant,
  type StoreComplianceProofParticipantRole,
  type StoreComplianceProofPlan,
  type StoreDisclosureReceipt,
  type StoreDisclosureRequestToken,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
  type StoreZhixuAttestation,
  type StoreZhixuDescriptor,
} from "@zhixu-store/contract";
import {
  keccak256,
  toHex,
  type Address,
  type Hex,
} from "viem";
import {
  verifyComplianceProofPack,
  verifyDisclosureReceiptCrypto,
  verifySupplierKybAttestationCrypto,
  verifySupplierProfile,
  verifyTypedDataSignature,
  verifyZhixuAttestationCrypto,
  type ComplianceProofPackVerificationResult,
  type VerifyComplianceOptions,
} from "../store-read/verify.js";
import {
  resolveFederatedStores,
  toFederatedStoreError,
  type FederatedStoreError,
  type FederatedStoresInput,
} from "./federated-stores.js";

export const COMPLIANCE_BUNDLE_SCHEMA_VERSION = "uvp.complianceBundle.v1" as const;

export const DOCUMENT_CONTENT_VERIFICATION_STATUSES = [
  "matched",
  "mismatch",
  "unverified_no_content",
] as const;

export type DocumentContentVerificationStatus =
  (typeof DOCUMENT_CONTENT_VERIFICATION_STATUSES)[number];

const DEFAULT_MAX_DEPTH = 8;
const MAX_ALLOWED_DEPTH = 16;
const DEFAULT_MAX_ORDERS = 64;
const MAX_ALLOWED_ORDERS = 128;
const MAX_QUERY_BATCH_SIZE = 100;
const MAX_UINT256 = (1n << 256n) - 1n;
const BYTES32_RE = /^0x[0-9a-fA-F]{64}$/u;
const SHORT_HEX_RE = /^0x[0-9a-fA-F]{1,63}$/u;
const DECIMAL_RE = /^[0-9]+$/u;

export interface FilePayloadVerifyInput {
  readonly onChainPayload: Hex;
  readonly contentBytes: Uint8Array;
  readonly planId: Hex;
  readonly orderId: string;
  readonly stageId: string;
  readonly fileKey: string;
}

export interface FilePayloadVerifier {
  readonly schemeId: string;
  verify(input: FilePayloadVerifyInput): boolean | Promise<boolean>;
}

export const rawKeccak256FilePayloadVerifier: FilePayloadVerifier = {
  schemeId: "raw-keccak256",
  verify(input: FilePayloadVerifyInput): boolean {
    return keccak256(input.contentBytes).toLowerCase() === input.onChainPayload.toLowerCase();
  },
};

export type ComplianceFileContents =
  | ReadonlyMap<string, Uint8Array>
  | Readonly<Record<string, Uint8Array>>;

export interface DocumentContentVerificationResult {
  readonly key: string;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly stageId: Hex;
  readonly fileKey: string;
  readonly onChainPayload: Hex;
  readonly schemeId: string;
  readonly status: DocumentContentVerificationStatus;
  readonly error?: string;
}

export interface CompliancePackRolePresentation {
  readonly label: string;
}

export interface CompliancePackMilestonePresentation {
  readonly title: string;
  readonly summary?: string;
}

export interface CompliancePackResolvedFileResource {
  readonly title: string;
  readonly mimeType?: string;
  readonly summary?: Readonly<Record<string, unknown>>;
  readonly contentBytes?: Uint8Array;
}

export interface CompliancePackPresenter {
  readonly presenterId: string;
  describeRole?(
    role: StoreComplianceProofParticipantRole,
  ): CompliancePackRolePresentation | undefined;
  describeMilestone?(
    milestone: StoreComplianceProofMilestone,
  ): CompliancePackMilestonePresentation | undefined;
  resolveFileResource?(
    fingerprint: StoreComplianceProofDocumentFingerprint,
  ): Promise<CompliancePackResolvedFileResource | undefined>;
}

export interface ComplianceBundleRolePresentation {
  readonly sid: Hex;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly stageId: Hex;
  readonly label: string;
}

export interface ComplianceBundleMilestonePresentation {
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly sourceId: Hex;
  readonly signalId: Hex;
  readonly stageId?: Hex;
  readonly title: string;
  readonly summary?: string;
}

export interface ComplianceBundleFileResourcePresentation {
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly stageId: Hex;
  readonly fileKey: string;
  readonly expectedPayloadHash: Hex;
  readonly title: string;
  readonly mimeType?: string;
  readonly summary?: Readonly<Record<string, unknown>>;
  readonly payloadVerificationScheme?: string;
  readonly computedContentHash?: Hex;
  readonly contentHashMatches?: boolean;
}

export interface ComplianceBundlePresentation {
  readonly roles: readonly ComplianceBundleRolePresentation[];
  readonly milestones: readonly ComplianceBundleMilestonePresentation[];
  readonly fileResources: readonly ComplianceBundleFileResourcePresentation[];
}

export interface ComplianceBundle {
  readonly schemaVersion: typeof COMPLIANCE_BUNDLE_SCHEMA_VERSION;
  readonly assembledAt: string;
  readonly presenterId: string;
  readonly payloadVerificationScheme?: string;
  readonly rawProofPack: StoreComplianceProofPack;
  readonly verification: ComplianceProofPackVerificationResult;
  readonly presentation?: ComplianceBundlePresentation;
}

export interface AssembleComplianceBundleOptions {
  readonly presenter?: CompliancePackPresenter;
  readonly verifyOptions?: VerifyComplianceOptions;
  readonly fileContents?: ComplianceFileContents;
  readonly filePayloadVerifier?: FilePayloadVerifier;
  readonly now?: () => Date;
}

export interface VerifyComplianceBundleOptions extends VerifyComplianceOptions {
  readonly fileContents?: ComplianceFileContents;
  readonly filePayloadVerifier?: FilePayloadVerifier;
  readonly requireFileContents?: boolean;
}

export interface ComplianceBundleVerificationResult {
  readonly valid: boolean;
  readonly errors: readonly string[];
  readonly proofPackResult: ComplianceProofPackVerificationResult;
  readonly documentVerifications: readonly DocumentContentVerificationResult[];
  readonly matchedDocumentCount: number;
  readonly unverifiedDocumentCount: number;
  readonly mismatchedDocumentCount: number;
  readonly payloadVerificationScheme: string;
}

export interface ComplianceChainReadClient {
  getOrderByPlan(
    planId: string,
    orderId: string,
    options?: { readonly minBlock?: string | number | bigint },
  ): Promise<ChainOrderResponse>;
  listPlans(query?: {
    readonly planIds?: readonly string[];
    readonly minBlock?: string | number | bigint;
  }): Promise<readonly ChainOnChainPlan[]>;
  listSuppliers(query?: {
    readonly sids?: readonly string[];
    readonly minBlock?: string | number | bigint;
  }): Promise<readonly ChainOnChainSupplier[]>;
}

export interface MultiStoreDisclosureRequestContext {
  readonly storeIndex: number;
  readonly storeId: string;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly sids: readonly Hex[];
}

export type MultiStoreDisclosureRequestResolver =
  | StoreDisclosureRequestToken
  | string
  | ((
      context: MultiStoreDisclosureRequestContext,
    ) =>
      | StoreDisclosureRequestToken
      | string
      | undefined
      | Promise<StoreDisclosureRequestToken | string | undefined>);

export interface AssembleMultiStoreComplianceBundleParams extends FederatedStoresInput {
  readonly chainReadClient: ComplianceChainReadClient;
  readonly rootPlanId: Hex;
  readonly rootOrderId: bigint | string;
  readonly maxDepth?: number;
  readonly maxOrders?: number;
  readonly minBlock?: bigint | number | string;
  readonly registrars?: readonly string[];
  readonly attesters?: readonly string[];
  readonly disclosureRequest?: MultiStoreDisclosureRequestResolver;
  readonly presenter?: CompliancePackPresenter;
  readonly verifyOptions?: VerifyComplianceOptions;
  readonly fileContents?: ComplianceFileContents;
  readonly filePayloadVerifier?: FilePayloadVerifier;
  readonly now?: () => Date;
}

export interface MultiStoreComplianceBundleResult {
  readonly bundle: ComplianceBundle;
  readonly storeErrors: readonly FederatedStoreError[];
  readonly truncated: boolean;
  readonly truncationReasons: readonly string[];
}

export function complianceDocumentContentKey(entry: {
  readonly planId: Hex;
  readonly orderId: string;
  readonly stageId: string;
  readonly fileKey: string;
}): string {
  return `${entry.planId.toLowerCase()}:${entry.orderId.toLowerCase()}:${entry.stageId.toLowerCase()}:${entry.fileKey}`;
}

function normalizeContentMapKey(rawKey: string): string {
  const parts = rawKey.split(":");
  if (parts.length < 4) {
    return rawKey;
  }
  const [planId, orderId, stageId, ...rest] = parts;
  return `${planId!.toLowerCase()}:${orderId!.toLowerCase()}:${stageId!.toLowerCase()}:${rest.join(":")}`;
}

function normalizeFileContents(
  fileContents: ComplianceFileContents | undefined,
): ReadonlyMap<string, Uint8Array> {
  const normalized = new Map<string, Uint8Array>();
  if (fileContents === undefined) {
    return normalized;
  }
  if (fileContents instanceof Map) {
    for (const [key, bytes] of fileContents.entries()) {
      normalized.set(normalizeContentMapKey(key), bytes);
    }
    return normalized;
  }
  for (const [key, bytes] of Object.entries(fileContents)) {
    normalized.set(normalizeContentMapKey(key), bytes);
  }
  return normalized;
}

async function runFilePayloadVerifier(
  verifier: FilePayloadVerifier,
  fingerprint: StoreComplianceProofDocumentFingerprint,
  contentBytes: Uint8Array,
  key: string,
): Promise<{ readonly matched: boolean; readonly error?: string }> {
  try {
    const matched = await verifier.verify({
      onChainPayload: fingerprint.payload.toLowerCase() as Hex,
      contentBytes,
      planId: fingerprint.planId,
      orderId: fingerprint.orderId,
      stageId: fingerprint.stageId,
      fileKey: fingerprint.fileKey,
    });
    if (matched === true) {
      return { matched: true };
    }
    return { matched: false, error: `document_content_mismatch:${key}` };
  } catch {
    return { matched: false, error: `document_content_verify_error:${key}` };
  }
}

export async function assembleComplianceBundle(
  rawProofPack: StoreComplianceProofPack,
  options?: AssembleComplianceBundleOptions,
): Promise<ComplianceBundle> {
  const proofPackVerification = await verifyComplianceProofPack(
    rawProofPack,
    options?.verifyOptions,
  );
  const assembledAt = (options?.now ?? (() => new Date()))().toISOString();
  const presenter = options?.presenter;
  const verifier = options?.filePayloadVerifier ?? rawKeccak256FilePayloadVerifier;
  const contentMap = normalizeFileContents(options?.fileContents);

  if (presenter === undefined) {
    const fileErrors: string[] = [];
    let verifiedAnyContent = false;

    for (const fingerprint of rawProofPack.documentFingerprints) {
      const key = complianceDocumentContentKey(fingerprint);
      const contentBytes = contentMap.get(key);
      if (contentBytes !== undefined) {
        verifiedAnyContent = true;
        const check = await runFilePayloadVerifier(verifier, fingerprint, contentBytes, key);
        if (!check.matched && check.error !== undefined) {
          fileErrors.push(check.error);
        }
      }
    }

    const verification: ComplianceProofPackVerificationResult =
      fileErrors.length === 0
        ? proofPackVerification
        : {
            ...proofPackVerification,
            valid: false,
            errors: [...proofPackVerification.errors, ...fileErrors],
          };

    return {
      schemaVersion: COMPLIANCE_BUNDLE_SCHEMA_VERSION,
      assembledAt,
      presenterId: "raw",
      ...(verifiedAnyContent ? { payloadVerificationScheme: verifier.schemeId } : {}),
      rawProofPack,
      verification,
    };
  }

  const roles: ComplianceBundleRolePresentation[] = [];
  if (presenter.describeRole !== undefined) {
    for (const participant of rawProofPack.participants) {
      for (const role of participant.roles) {
        const described = presenter.describeRole(role);
        if (described !== undefined) {
          roles.push({
            sid: participant.sid,
            planId: role.planId,
            orderId: role.orderId,
            stageId: role.stageId,
            label: described.label,
          });
        }
      }
    }
  }

  const milestones: ComplianceBundleMilestonePresentation[] = [];
  if (presenter.describeMilestone !== undefined) {
    for (const order of rawProofPack.orders) {
      for (const milestone of order.milestones) {
        const described = presenter.describeMilestone(milestone);
        if (described !== undefined) {
          milestones.push({
            planId: order.planId,
            orderId: order.orderId,
            sourceId: milestone.sourceId,
            signalId: milestone.signalId,
            ...(milestone.stageId !== undefined ? { stageId: milestone.stageId } : {}),
            title: described.title,
            ...(described.summary !== undefined ? { summary: described.summary } : {}),
          });
        }
      }
    }
  }

  const fileResources: ComplianceBundleFileResourcePresentation[] = [];
  const fileResourceErrors: string[] = [];
  let verifiedAnyContent = false;

  for (const fingerprint of rawProofPack.documentFingerprints) {
    const key = complianceDocumentContentKey(fingerprint);
    const resolved =
      presenter.resolveFileResource !== undefined
        ? await presenter.resolveFileResource(fingerprint)
        : undefined;
    const contentBytes = resolved?.contentBytes ?? contentMap.get(key);

    let computedContentHash: Hex | undefined;
    let contentHashMatches: boolean | undefined;
    let payloadVerificationScheme: string | undefined;

    if (contentBytes !== undefined) {
      verifiedAnyContent = true;
      payloadVerificationScheme = verifier.schemeId;
      const check = await runFilePayloadVerifier(verifier, fingerprint, contentBytes, key);
      contentHashMatches = check.matched;
      if (verifier.schemeId === rawKeccak256FilePayloadVerifier.schemeId) {
        computedContentHash = keccak256(contentBytes).toLowerCase() as Hex;
      }
      if (!check.matched && check.error !== undefined) {
        fileResourceErrors.push(check.error);
      }
    }

    if (resolved !== undefined) {
      fileResources.push({
        planId: fingerprint.planId,
        orderId: fingerprint.orderId,
        stageId: fingerprint.stageId,
        fileKey: fingerprint.fileKey,
        expectedPayloadHash: fingerprint.payload.toLowerCase() as Hex,
        title: resolved.title,
        ...(resolved.mimeType !== undefined ? { mimeType: resolved.mimeType } : {}),
        ...(resolved.summary !== undefined ? { summary: resolved.summary } : {}),
        ...(payloadVerificationScheme !== undefined ? { payloadVerificationScheme } : {}),
        ...(computedContentHash !== undefined ? { computedContentHash } : {}),
        ...(contentHashMatches !== undefined ? { contentHashMatches } : {}),
      });
    }
  }

  const verification: ComplianceProofPackVerificationResult =
    fileResourceErrors.length === 0
      ? proofPackVerification
      : {
          ...proofPackVerification,
          valid: false,
          errors: [...proofPackVerification.errors, ...fileResourceErrors],
        };

  return {
    schemaVersion: COMPLIANCE_BUNDLE_SCHEMA_VERSION,
    assembledAt,
    presenterId: presenter.presenterId,
    ...(verifiedAnyContent ? { payloadVerificationScheme: verifier.schemeId } : {}),
    rawProofPack,
    verification,
    presentation: {
      roles,
      milestones,
      fileResources,
    },
  };
}

export async function verifyComplianceBundle(
  bundle: ComplianceBundle,
  options?: VerifyComplianceBundleOptions,
): Promise<ComplianceBundleVerificationResult> {
  const errors: string[] = [];
  const verifier = options?.filePayloadVerifier ?? rawKeccak256FilePayloadVerifier;
  const contentMap = normalizeFileContents(options?.fileContents);
  const requireFileContents = options?.requireFileContents === true;

  if (bundle.schemaVersion !== COMPLIANCE_BUNDLE_SCHEMA_VERSION) {
    errors.push("bundle_schema_version_invalid");
  }

  const proofPackResult = await verifyComplianceProofPack(bundle.rawProofPack, options);
  errors.push(...proofPackResult.errors);

  const fingerprintPayloads = new Map<string, string>();
  for (const fingerprint of bundle.rawProofPack.documentFingerprints) {
    const key = complianceDocumentContentKey(fingerprint);
    if (fingerprintPayloads.has(key)) {
      errors.push(`bundle_document_fingerprint_duplicate:${key}`);
      continue;
    }
    fingerprintPayloads.set(key, fingerprint.payload.toLowerCase());
  }

  if (bundle.presentation?.fileResources !== undefined) {
    const seenKeys = new Set<string>();
    for (const resource of bundle.presentation.fileResources) {
      const resourceKey = complianceDocumentContentKey(resource);
      if (seenKeys.has(resourceKey)) {
        errors.push(`bundle_file_resource_duplicate:${resource.fileKey}`);
      } else {
        seenKeys.add(resourceKey);
      }

      const expectedPayload = fingerprintPayloads.get(resourceKey);
      if (expectedPayload === undefined) {
        errors.push(`bundle_file_resource_not_in_proof_pack:${resource.fileKey}`);
      } else if (resource.expectedPayloadHash.toLowerCase() !== expectedPayload) {
        errors.push(`bundle_file_resource_expected_hash_mismatch:${resource.fileKey}`);
      }
    }
  }

  const documentVerifications: DocumentContentVerificationResult[] = [];
  let matchedDocumentCount = 0;
  let unverifiedDocumentCount = 0;
  let mismatchedDocumentCount = 0;

  for (const fingerprint of bundle.rawProofPack.documentFingerprints) {
    const key = complianceDocumentContentKey(fingerprint);
    const onChainPayload = fingerprint.payload.toLowerCase() as Hex;
    const contentBytes = contentMap.get(key);

    if (contentBytes === undefined) {
      unverifiedDocumentCount += 1;
      if (requireFileContents) {
        const error = `document_content_missing:${key}`;
        errors.push(error);
        documentVerifications.push({
          key,
          planId: fingerprint.planId,
          orderId: fingerprint.orderId,
          stageId: fingerprint.stageId,
          fileKey: fingerprint.fileKey,
          onChainPayload,
          schemeId: verifier.schemeId,
          status: "unverified_no_content",
          error,
        });
      } else {
        documentVerifications.push({
          key,
          planId: fingerprint.planId,
          orderId: fingerprint.orderId,
          stageId: fingerprint.stageId,
          fileKey: fingerprint.fileKey,
          onChainPayload,
          schemeId: verifier.schemeId,
          status: "unverified_no_content",
        });
      }
      continue;
    }

    const check = await runFilePayloadVerifier(verifier, fingerprint, contentBytes, key);
    if (check.matched) {
      matchedDocumentCount += 1;
      documentVerifications.push({
        key,
        planId: fingerprint.planId,
        orderId: fingerprint.orderId,
        stageId: fingerprint.stageId,
        fileKey: fingerprint.fileKey,
        onChainPayload,
        schemeId: verifier.schemeId,
        status: "matched",
      });
    } else {
      mismatchedDocumentCount += 1;
      const error = check.error ?? `document_content_mismatch:${key}`;
      errors.push(error);
      documentVerifications.push({
        key,
        planId: fingerprint.planId,
        orderId: fingerprint.orderId,
        stageId: fingerprint.stageId,
        fileKey: fingerprint.fileKey,
        onChainPayload,
        schemeId: verifier.schemeId,
        status: "mismatch",
        error,
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    proofPackResult,
    documentVerifications,
    matchedDocumentCount,
    unverifiedDocumentCount,
    mismatchedDocumentCount,
    payloadVerificationScheme: verifier.schemeId,
  };
}

function normalizeRootOrderId(raw: bigint | string): Hex {
  if (typeof raw === "bigint") {
    if (raw <= 0n || raw > MAX_UINT256) {
      throw new TypeError("invalid_root_order_id");
    }
    return toHex(raw, { size: 32 }).toLowerCase() as Hex;
  }
  const trimmed = raw.trim();
  if (BYTES32_RE.test(trimmed)) {
    const normalized = trimmed.toLowerCase() as Hex;
    if (normalized === ZERO_BYTES32) {
      throw new TypeError("invalid_root_order_id");
    }
    return normalized;
  }
  if (DECIMAL_RE.test(trimmed) || SHORT_HEX_RE.test(trimmed)) {
    const parsed = BigInt(trimmed);
    if (parsed <= 0n || parsed > MAX_UINT256) {
      throw new TypeError("invalid_root_order_id");
    }
    return toHex(parsed, { size: 32 }).toLowerCase() as Hex;
  }
  throw new TypeError("invalid_root_order_id");
}

function validateBoundedInt(
  value: number | undefined,
  defaultValue: number,
  min: number,
  max: number,
  errorCode: string,
): number {
  const resolved = value ?? defaultValue;
  if (!Number.isSafeInteger(resolved) || resolved < min || resolved > max) {
    throw new RangeError(errorCode);
  }
  return resolved;
}

function orderLookupKey(planId: Hex, orderId: Hex): string {
  return `${planId.toLowerCase()}:${orderId.toLowerCase()}`;
}

function compareWireProvenance(left: ChainProvenance, right: ChainProvenance): number {
  const leftBlock = BigInt(left.blockNumber);
  const rightBlock = BigInt(right.blockNumber);
  if (leftBlock !== rightBlock) {
    return leftBlock < rightBlock ? -1 : 1;
  }
  const leftTxIndex = left.transactionIndex ?? 0;
  const rightTxIndex = right.transactionIndex ?? 0;
  if (leftTxIndex !== rightTxIndex) {
    return leftTxIndex - rightTxIndex;
  }
  if (left.logIndex !== right.logIndex) {
    return left.logIndex - right.logIndex;
  }
  return left.transactionHash.toLowerCase().localeCompare(right.transactionHash.toLowerCase());
}

function isChainNotFoundError(error: unknown): boolean {
  if (error === null || typeof error !== "object") {
    return false;
  }
  const record = error as { readonly code?: unknown; readonly status?: unknown };
  return record.code === "not_found" || record.status === 404;
}

function compareDescriptorsDescending(
  left: StoreZhixuDescriptor,
  right: StoreZhixuDescriptor,
): number {
  if (left.version !== right.version) {
    return right.version - left.version;
  }
  if (left.createdAt !== right.createdAt) {
    return right.createdAt.localeCompare(left.createdAt);
  }
  return left.signature.toLowerCase().localeCompare(right.signature.toLowerCase());
}

function compareProfilesDescending(
  left: StoreSupplierProfile,
  right: StoreSupplierProfile,
): number {
  if (left.version !== right.version) {
    return right.version - left.version;
  }
  if (left.createdAt !== right.createdAt) {
    return right.createdAt.localeCompare(left.createdAt);
  }
  return left.signature.toLowerCase().localeCompare(right.signature.toLowerCase());
}

async function selectBestPlanDescriptor(params: {
  readonly chainId: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly publisher?: Address;
  readonly candidates: readonly StoreZhixuDescriptor[];
  readonly verifyOptions?: VerifyComplianceOptions;
}): Promise<StoreZhixuDescriptor | undefined> {
  if (params.candidates.length === 0) {
    return undefined;
  }

  const deduped = new Map<string, StoreZhixuDescriptor>();
  for (const candidate of params.candidates) {
    const key = `${candidate.version}:${candidate.registeredBy.toLowerCase()}:${candidate.createdAt}:${candidate.signature.toLowerCase()}`;
    if (!deduped.has(key)) {
      deduped.set(key, candidate);
    }
  }
  const sorted = [...deduped.values()].sort(compareDescriptorsDescending);

  for (const candidate of sorted) {
    if (
      params.publisher !== undefined &&
      candidate.registeredBy.toLowerCase() !== params.publisher.toLowerCase()
    ) {
      continue;
    }
    try {
      const typed = buildZhixuRecordTypedData({
        chainId: params.chainId,
        planId: params.planId,
        planHash: params.planHash,
        version: candidate.version,
        displayName: candidate.displayName,
        regions: candidate.regions,
        categories: candidate.categories,
        capabilities: candidate.capabilities,
        ...(candidate.descriptorUri !== undefined ? { descriptorUri: candidate.descriptorUri } : {}),
        ...(candidate.descriptorHash !== undefined
          ? { descriptorHash: candidate.descriptorHash }
          : {}),
        registeredBy: candidate.registeredBy,
      });

      const verdict = await verifyTypedDataSignature(
        {
          address: typed.message.registeredBy,
          domain: typed.domain,
          types: typed.types,
          primaryType: typed.primaryType,
          message: typed.message,
          signature: candidate.signature,
        },
        params.verifyOptions,
      );
      if (verdict === "valid") {
        return candidate;
      }
    } catch {
      continue;
    }
  }

  return undefined;
}

async function selectBestSupplierProfile(params: {
  readonly chainId: number;
  readonly sid: Hex;
  readonly account?: Address;
  readonly candidates: readonly StoreSupplierProfile[];
  readonly verifyOptions?: VerifyComplianceOptions;
}): Promise<StoreSupplierProfile | undefined> {
  if (params.candidates.length === 0) {
    return undefined;
  }

  const deduped = new Map<string, StoreSupplierProfile>();
  for (const candidate of params.candidates) {
    const key = `${candidate.version}:${candidate.registeredBy.toLowerCase()}:${candidate.createdAt}:${candidate.signature.toLowerCase()}`;
    if (!deduped.has(key)) {
      deduped.set(key, candidate);
    }
  }
  const sorted = [...deduped.values()].sort(compareProfilesDescending);

  for (const candidate of sorted) {
    const check = await verifySupplierProfile(
      {
        chainId: params.chainId,
        sid: params.sid,
        ...(params.account !== undefined ? { account: params.account } : {}),
        profile: candidate,
      },
      params.verifyOptions,
    );
    if (check.valid) {
      return candidate;
    }
  }

  return undefined;
}

function chunkArray<T>(items: readonly T[], chunkSize: number): readonly (readonly T[])[] {
  if (items.length === 0) {
    return [];
  }
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += chunkSize) {
    chunks.push(items.slice(i, i + chunkSize));
  }
  return chunks;
}

function chunkOptionalFilter(
  items: readonly string[] | undefined,
  chunkSize: number,
): readonly (readonly string[] | undefined)[] {
  if (items === undefined) {
    return [undefined];
  }
  if (items.length === 0) {
    return [[]];
  }
  return chunkArray(items, chunkSize);
}

function pushUnique(target: string[], item: string): void {
  if (!target.includes(item)) {
    target.push(item);
  }
}

interface VerifiedAttestationEntry<
  T extends { readonly status: "attested" | "revoked"; readonly onChainRevokedAt?: string },
> {
  readonly attestation: T;
  readonly signedStatus: "attested" | "revoked";
  readonly chainVerifiedRevocation: boolean;
}

function parseNonNegativeBigIntValue(raw: unknown): bigint | undefined {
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

async function verifyClaimedOnChainRevocation(params: {
  readonly caAddress: Address;
  readonly uid: Hex;
  readonly claimedRevokedAt: string;
  readonly verifyOptions?: VerifyComplianceOptions;
}): Promise<"verified" | "forged" | "unchecked"> {
  const client = params.verifyOptions?.publicClient;
  const anchorAddress = params.verifyOptions?.anchorAddress;
  if (
    client === undefined ||
    anchorAddress === undefined ||
    anchorAddress.toLowerCase() === ZERO_ADDRESS
  ) {
    return "unchecked";
  }
  if (!DECIMAL_RE.test(params.claimedRevokedAt)) {
    return "forged";
  }
  try {
    const rawRevoked = await client.readContract({
      address: anchorAddress,
      abi: COMPLIANCE_ANCHOR_ABI,
      functionName: "attestationRevokedAt",
      args: [params.caAddress, params.uid],
    });
    const parsed = parseNonNegativeBigIntValue(rawRevoked);
    if (parsed === undefined || parsed === 0n || parsed !== BigInt(params.claimedRevokedAt)) {
      return "forged";
    }
    return "verified";
  } catch {
    return "unchecked";
  }
}

function mergeVerifiedAttestation<
  T extends {
    readonly attestationUid: Hex;
    readonly status: "attested" | "revoked";
    readonly onChainRevokedAt?: string;
  },
>(params: {
  readonly map: Map<string, VerifiedAttestationEntry<T>>;
  readonly incoming: VerifiedAttestationEntry<T>;
}): { readonly conflictMessage?: string } {
  const uidKey = params.incoming.attestation.attestationUid.toLowerCase();
  const existing = params.map.get(uidKey);
  if (existing === undefined) {
    params.map.set(uidKey, params.incoming);
    return {};
  }

  if (existing.signedStatus === "attested" && params.incoming.signedStatus === "revoked") {
    params.map.set(uidKey, params.incoming);
    return {};
  }
  if (existing.signedStatus === "revoked" && params.incoming.signedStatus === "attested") {
    return {};
  }

  if (existing.attestation.onChainRevokedAt === params.incoming.attestation.onChainRevokedAt) {
    if (!existing.chainVerifiedRevocation && params.incoming.chainVerifiedRevocation) {
      params.map.set(uidKey, params.incoming);
    }
    return {};
  }

  if (params.incoming.chainVerifiedRevocation && !existing.chainVerifiedRevocation) {
    params.map.set(uidKey, params.incoming);
    return {};
  }
  if (existing.chainVerifiedRevocation && !params.incoming.chainVerifiedRevocation) {
    return {};
  }

  if (
    existing.attestation.onChainRevokedAt !== undefined &&
    params.incoming.attestation.onChainRevokedAt === undefined
  ) {
    params.map.set(uidKey, params.incoming);
  }
  return {
    conflictMessage: `conflicting unverified onChainRevokedAt for attestation ${uidKey}; verify with Light-RPC anchor`,
  };
}

export async function assembleMultiStoreComplianceBundle(
  params: AssembleMultiStoreComplianceBundleParams,
): Promise<MultiStoreComplianceBundleResult> {
  const rootPlanId = normalizeBytes32(params.rootPlanId, "rootPlanId");
  if (rootPlanId === ZERO_BYTES32) {
    throw new TypeError("invalid_root_plan_id");
  }
  const rootOrderId = normalizeRootOrderId(params.rootOrderId);
  const maxDepth = validateBoundedInt(
    params.maxDepth,
    DEFAULT_MAX_DEPTH,
    0,
    MAX_ALLOWED_DEPTH,
    "invalid_max_depth",
  );
  const maxOrders = validateBoundedInt(
    params.maxOrders,
    DEFAULT_MAX_ORDERS,
    1,
    MAX_ALLOWED_ORDERS,
    "invalid_max_orders",
  );
  const freshness =
    params.minBlock !== undefined ? { minBlock: params.minBlock } : undefined;
  const resolvedStores = resolveFederatedStores(params);

  const rootOrderResp = await params.chainReadClient.getOrderByPlan(
    rootPlanId,
    rootOrderId,
    freshness,
  );
  const root = rootOrderResp.order;
  if (root.planId.toLowerCase() !== rootPlanId || root.orderId.toLowerCase() !== rootOrderId) {
    throw new Error(`chain_order_target_mismatch:${rootPlanId}:${rootOrderId}`);
  }
  const chainId = root.chainId;

  const visited = new Map<string, ChainOrderProjection>();
  const discoveryOrder: ChainOrderProjection[] = [root];
  visited.set(orderLookupKey(root.planId, root.orderId), root);
  const truncationReasons: string[] = [];

  const queue: Array<{
    readonly order: ChainOrderProjection;
    readonly direction: "root" | "upstream" | "downstream";
    readonly depth: number;
  }> = [{ order: root, direction: "root", depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;

    const candidates: Array<{
      readonly planId: Hex;
      readonly orderId: Hex;
      readonly direction: "upstream" | "downstream";
      readonly link: ChainOrderDockLink;
    }> = [];

    if (current.direction === "root" || current.direction === "upstream") {
      const incoming = [...(current.order.dockLinks?.incoming ?? [])].sort((left, right) => {
        const cmp = compareWireProvenance(left.linkedAt, right.linkedAt);
        return cmp !== 0
          ? cmp
          : left.linkId.toLowerCase().localeCompare(right.linkId.toLowerCase());
      });
      for (const link of incoming) {
        candidates.push({
          planId: link.fromPlanId,
          orderId: link.fromOrderId,
          direction: "upstream",
          link,
        });
      }
    }

    if (current.direction === "root" || current.direction === "downstream") {
      const outgoing = [...(current.order.dockLinks?.outgoing ?? [])].sort((left, right) => {
        const cmp = compareWireProvenance(left.linkedAt, right.linkedAt);
        return cmp !== 0
          ? cmp
          : left.linkId.toLowerCase().localeCompare(right.linkId.toLowerCase());
      });
      for (const link of outgoing) {
        candidates.push({
          planId: link.toPlanId,
          orderId: link.toOrderId,
          direction: "downstream",
          link,
        });
      }
    }

    const unvisitedCandidates = candidates.filter(
      (candidate) => !visited.has(orderLookupKey(candidate.planId, candidate.orderId)),
    );
    if (unvisitedCandidates.length === 0) {
      continue;
    }

    if (current.depth >= maxDepth) {
      pushUnique(truncationReasons, `max_depth_reached:${maxDepth}`);
      continue;
    }

    for (const candidate of unvisitedCandidates) {
      const key = orderLookupKey(candidate.planId, candidate.orderId);
      if (visited.has(key)) {
        continue;
      }
      if (visited.size >= maxOrders) {
        pushUnique(truncationReasons, `max_orders_reached:${maxOrders}`);
        break;
      }
      let neighborResp: ChainOrderResponse;
      try {
        neighborResp = await params.chainReadClient.getOrderByPlan(
          candidate.planId,
          candidate.orderId,
          freshness,
        );
      } catch (error) {
        if (isChainNotFoundError(error)) {
          pushUnique(
            truncationReasons,
            `linked_order_not_found:${candidate.planId.toLowerCase()}:${candidate.orderId.toLowerCase()}`,
          );
          continue;
        }
        throw error;
      }
      const neighbor = neighborResp.order;
      if (neighbor.chainId !== chainId) {
        throw new Error(
          `chain_neighbor_chain_id_mismatch:${candidate.planId.toLowerCase()}:${candidate.orderId.toLowerCase()}`,
        );
      }
      if (
        neighbor.planId.toLowerCase() !== candidate.planId.toLowerCase() ||
        neighbor.orderId.toLowerCase() !== candidate.orderId.toLowerCase()
      ) {
        throw new Error(
          `chain_neighbor_order_mismatch:${candidate.planId.toLowerCase()}:${candidate.orderId.toLowerCase()}`,
        );
      }
      const neighborKey = orderLookupKey(neighbor.planId, neighbor.orderId);
      if (visited.has(neighborKey)) {
        continue;
      }
      visited.set(neighborKey, neighbor);
      discoveryOrder.push(neighbor);
      queue.push({
        order: neighbor,
        direction: candidate.direction,
        depth: current.depth + 1,
      });
    }
  }

  const dockLinksById = new Map<string, ChainOrderDockLink>();
  for (const order of discoveryOrder) {
    const orderLinks = [
      ...(order.dockLinks?.incoming ?? []),
      ...(order.dockLinks?.outgoing ?? []),
    ];
    for (const link of orderLinks) {
      const fromKey = orderLookupKey(link.fromPlanId, link.fromOrderId);
      const toKey = orderLookupKey(link.toPlanId, link.toOrderId);
      if (!visited.has(fromKey) || !visited.has(toKey)) {
        continue;
      }
      const linkKey = link.linkId.toLowerCase();
      if (!dockLinksById.has(linkKey)) {
        dockLinksById.set(linkKey, link);
      }
    }
  }
  const dockLinks: readonly ChainOrderDockLink[] = [...dockLinksById.values()].sort(
    (left, right) => {
      const cmp = compareWireProvenance(left.linkedAt, right.linkedAt);
      return cmp !== 0
        ? cmp
        : left.linkId.toLowerCase().localeCompare(right.linkId.toLowerCase());
    },
  );

  const uniquePlanIdsByLower = new Map<string, Hex>();
  const orderPlanHashByPlanIdLower = new Map<string, Hex>();
  const documentFingerprints: StoreComplianceProofDocumentFingerprint[] = [];

  for (const order of discoveryOrder) {
    const planKey = order.planId.toLowerCase();
    if (!uniquePlanIdsByLower.has(planKey)) {
      uniquePlanIdsByLower.set(planKey, order.planId);
    }
    if (order.planHash !== undefined && !orderPlanHashByPlanIdLower.has(planKey)) {
      orderPlanHashByPlanIdLower.set(planKey, order.planHash);
    }

    for (const stageFileMap of Object.values(order.stageFiles)) {
      for (const fileEntry of Object.values(stageFileMap.files)) {
        documentFingerprints.push({
          planId: stageFileMap.planId,
          orderId: stageFileMap.orderId,
          stageId: stageFileMap.targetStageId,
          fileKey: fileEntry.key,
          payload: fileEntry.payload,
          updatedAt: fileEntry.updatedAt,
        });
      }
    }
  }

  documentFingerprints.sort((left, right) =>
    complianceDocumentContentKey(left).localeCompare(complianceDocumentContentKey(right)),
  );

  const sortedPlanIds = [...uniquePlanIdsByLower.values()].sort((left, right) =>
    left.toLowerCase().localeCompare(right.toLowerCase()),
  );

  const onChainPlanBatches = await Promise.all(
    chunkArray(sortedPlanIds, MAX_QUERY_BATCH_SIZE).map((planIdChunk) =>
      params.chainReadClient.listPlans({
        planIds: planIdChunk,
        ...(freshness ?? {}),
      }),
    ),
  );
  const onChainPlanById = new Map<string, ChainOnChainPlan>();
  for (const batch of onChainPlanBatches) {
    for (const plan of batch) {
      onChainPlanById.set(plan.planId.toLowerCase(), plan);
    }
  }

  const rolesBySid = new Map<
    string,
    {
      readonly sid: Hex;
      assignmentAccount?: Address;
      readonly roles: StoreComplianceProofParticipantRole[];
      readonly roleKeys: Set<string>;
    }
  >();
  const orderSidsByOrderKey = new Map<string, Set<Hex>>();

  const registerRoleForOrder = (
    order: ChainOrderProjection,
    orderSidSet: Set<Hex>,
    rawSid: Hex,
    stageId: Hex,
    supplierAccount?: Address,
  ): void => {
    const sidNormalized = rawSid.toLowerCase() as Hex;
    if (sidNormalized === ZERO_BYTES32) {
      return;
    }
    orderSidSet.add(sidNormalized);

    let entry = rolesBySid.get(sidNormalized);
    if (entry === undefined) {
      entry = {
        sid: sidNormalized,
        ...(supplierAccount !== undefined
          ? { assignmentAccount: supplierAccount.toLowerCase() as Address }
          : {}),
        roles: [],
        roleKeys: new Set<string>(),
      };
      rolesBySid.set(sidNormalized, entry);
    } else if (entry.assignmentAccount === undefined && supplierAccount !== undefined) {
      entry.assignmentAccount = supplierAccount.toLowerCase() as Address;
    }

    const roleKey = `${order.planId.toLowerCase()}:${order.orderId.toLowerCase()}:${stageId.toLowerCase()}`;
    if (!entry.roleKeys.has(roleKey)) {
      entry.roleKeys.add(roleKey);
      entry.roles.push({
        planId: order.planId,
        orderId: order.orderId,
        stageId,
      });
    }
  };

  for (const order of discoveryOrder) {
    const planKey = order.planId.toLowerCase();
    const oKey = orderLookupKey(order.planId, order.orderId);
    let orderSidSet = orderSidsByOrderKey.get(oKey);
    if (orderSidSet === undefined) {
      orderSidSet = new Set<Hex>();
      orderSidsByOrderKey.set(oKey, orderSidSet);
    }

    const dynamicallyAssignedStages = new Set<string>();
    for (const assignment of Object.values(order.stageSupplierAssignments)) {
      const sidNormalized = assignment.supplierId.toLowerCase() as Hex;
      if (sidNormalized === ZERO_BYTES32) {
        continue;
      }
      dynamicallyAssignedStages.add(assignment.targetStageId.toLowerCase());
      registerRoleForOrder(
        order,
        orderSidSet,
        assignment.supplierId,
        assignment.targetStageId,
        assignment.supplierAccount,
      );
    }

    const onChainPlan = onChainPlanById.get(planKey);
    if (
      onChainPlan !== undefined &&
      onChainPlan.capabilityEnrichment !== "failed" &&
      (order.planHash === undefined ||
        onChainPlan.planHash.toLowerCase() === order.planHash.toLowerCase())
    ) {
      for (const binding of onChainPlan.supplierBindings) {
        if (binding.kind !== "default") {
          continue;
        }
        const stageLower = binding.stageId.toLowerCase();
        if (stageLower === ZERO_BYTES32 || dynamicallyAssignedStages.has(stageLower)) {
          continue;
        }
        registerRoleForOrder(order, orderSidSet, binding.supplierId, binding.stageId);
      }
    }
  }

  const sortedParticipantSids = [...rolesBySid.keys()].sort() as Hex[];

  const onChainSupplierBatches = await Promise.all(
    chunkArray(sortedParticipantSids, MAX_QUERY_BATCH_SIZE).map((sidChunk) =>
      params.chainReadClient.listSuppliers({
        sids: sidChunk,
        ...(freshness ?? {}),
      }),
    ),
  );
  const onChainSupplierBySid = new Map<string, ChainOnChainSupplier>();
  for (const batch of onChainSupplierBatches) {
    for (const supplier of batch) {
      onChainSupplierBySid.set(supplier.sid.toLowerCase(), supplier);
    }
  }

  const storeErrors: FederatedStoreError[] = [];

  const descriptorCandidatesByPlanId = new Map<string, StoreZhixuDescriptor[]>();
  const kyzByPlanId = new Map<string, Map<string, VerifiedAttestationEntry<StoreZhixuAttestation>>>();
  const storeFallbackPlanInfo = new Map<
    string,
    { readonly planHash: Hex; readonly publisher?: Address }
  >();

  const profileCandidatesBySid = new Map<string, StoreSupplierProfile[]>();
  const kybBySid = new Map<
    string,
    Map<string, VerifiedAttestationEntry<StoreSupplierKybAttestation>>
  >();
  const receiptsById = new Map<string, StoreDisclosureReceipt>();

  const planIdChunks = chunkArray(sortedPlanIds, MAX_QUERY_BATCH_SIZE);
  const attesterChunks = chunkOptionalFilter(params.attesters, MAX_QUERY_BATCH_SIZE);
  const planStoreTasks: Array<{
    readonly store: (typeof resolvedStores)[number];
    readonly planIds: readonly Hex[];
    readonly attesters: readonly string[] | undefined;
  }> = [];
  for (const store of resolvedStores) {
    for (const planIdChunk of planIdChunks) {
      for (const attesterChunk of attesterChunks) {
        planStoreTasks.push({ store, planIds: planIdChunk, attesters: attesterChunk });
      }
    }
  }

  const registrarChunks = chunkOptionalFilter(params.registrars, MAX_QUERY_BATCH_SIZE);
  const orderStoreTasks: Array<{
    readonly order: ChainOrderProjection;
    readonly sids: readonly Hex[];
    readonly registrars: readonly string[] | undefined;
    readonly store: (typeof resolvedStores)[number];
  }> = [];
  for (const order of discoveryOrder) {
    const orderSids = [
      ...(orderSidsByOrderKey.get(orderLookupKey(order.planId, order.orderId)) ?? []),
    ].sort();
    if (orderSids.length === 0) {
      continue;
    }
    const sidChunks = chunkArray(orderSids, MAX_QUERY_BATCH_SIZE);
    if (
      resolvedStores.length > 0 &&
      params.disclosureRequest !== undefined &&
      typeof params.disclosureRequest !== "function" &&
      (sidChunks.length > 1 || registrarChunks.length > 1)
    ) {
      throw new TypeError("static_disclosure_request_cannot_be_reused_across_chunks");
    }
    for (const store of resolvedStores) {
      for (const sidChunk of sidChunks) {
        for (const registrarChunk of registrarChunks) {
          orderStoreTasks.push({
            order,
            sids: sidChunk,
            registrars: registrarChunk,
            store,
          });
        }
      }
    }
  }

  const planFetchPromise = Promise.all(
    planStoreTasks.map(async ({ store, planIds, attesters }) => {
      try {
        const entries = await store.client.listPlans({
          planIds,
          ...(attesters !== undefined ? { attesters } : {}),
          ...(freshness ?? {}),
        });
        return { ok: true as const, store, entries };
      } catch (error) {
        return { ok: false as const, store, error };
      }
    }),
  );

  const supplierFetchPromise = Promise.all(
    orderStoreTasks.map(async ({ order, sids, registrars, store }) => {
      const resolvedDisclosure =
        typeof params.disclosureRequest === "function"
          ? await params.disclosureRequest({
              storeIndex: store.storeIndex,
              storeId: store.storeId,
              planId: order.planId,
              orderId: order.orderId,
              sids,
            })
          : params.disclosureRequest;
      try {
        const response = await store.client.listSuppliersWithReceipt({
          sids,
          planId: order.planId,
          orderId: order.orderId,
          ...(registrars !== undefined ? { registrars } : {}),
          ...(resolvedDisclosure !== undefined ? { disclosureRequest: resolvedDisclosure } : {}),
          ...(freshness ?? {}),
        });
        return { ok: true as const, order, store, response };
      } catch (error) {
        return { ok: false as const, order, store, error };
      }
    }),
  );

  const [planFetchResults, supplierFetchResults] = await Promise.all([
    planFetchPromise,
    supplierFetchPromise,
  ]);

  for (const result of planFetchResults) {
    if (!result.ok) {
      storeErrors.push(
        toFederatedStoreError({
          store: result.store,
          operation: "listPlans",
          error: result.error,
        }),
      );
      continue;
    }

    for (const entry of result.entries) {
      if (entry.chainId !== chainId) {
        continue;
      }
      const planKey = entry.planId.toLowerCase();
      if (!uniquePlanIdsByLower.has(planKey)) {
        continue;
      }
      const expectedPlanHash =
        onChainPlanById.get(planKey)?.planHash ?? orderPlanHashByPlanIdLower.get(planKey);
      if (
        expectedPlanHash !== undefined &&
        entry.planHash.toLowerCase() !== expectedPlanHash.toLowerCase()
      ) {
        continue;
      }
      if (!storeFallbackPlanInfo.has(planKey)) {
        storeFallbackPlanInfo.set(planKey, {
          planHash: entry.planHash,
          ...(entry.publisher !== undefined ? { publisher: entry.publisher } : {}),
        });
      }
      if (entry.descriptor !== undefined) {
        const list = descriptorCandidatesByPlanId.get(planKey) ?? [];
        list.push(entry.descriptor);
        descriptorCandidatesByPlanId.set(planKey, list);
      }
      let kyzMap = kyzByPlanId.get(planKey);
      if (kyzMap === undefined) {
        kyzMap = new Map<string, VerifiedAttestationEntry<StoreZhixuAttestation>>();
        kyzByPlanId.set(planKey, kyzMap);
      }
      for (const attestation of entry.attestations) {
        const crypto = await verifyZhixuAttestationCrypto(
          {
            chainId,
            planId: entry.planId,
            planHash: entry.planHash,
            attestation,
          },
          params.verifyOptions,
        );
        if (!crypto.valid || crypto.signedStatus === undefined || crypto.expectedUid === undefined) {
          storeErrors.push({
            storeIndex: result.store.storeIndex,
            storeId: result.store.storeId,
            operation: "listPlans",
            planId: entry.planId,
            code: "invalid_response",
            message: `discarded invalid KYZ attestation ${attestation.attestationUid}: ${crypto.errors.join(",")}`,
          });
          continue;
        }
        let chainVerifiedRevocation = false;
        if (attestation.onChainRevokedAt !== undefined) {
          const revCheck = await verifyClaimedOnChainRevocation({
            caAddress: attestation.attesterAccount,
            uid: crypto.expectedUid,
            claimedRevokedAt: attestation.onChainRevokedAt,
            ...(params.verifyOptions !== undefined ? { verifyOptions: params.verifyOptions } : {}),
          });
          if (revCheck === "forged") {
            storeErrors.push({
              storeIndex: result.store.storeIndex,
              storeId: result.store.storeId,
              operation: "listPlans",
              planId: entry.planId,
              code: "invalid_response",
              message: `discarded KYZ attestation ${attestation.attestationUid} with unverified onChainRevokedAt`,
            });
            continue;
          }
          chainVerifiedRevocation = revCheck === "verified";
        }
        const merged = mergeVerifiedAttestation({
          map: kyzMap,
          incoming: {
            attestation,
            signedStatus: crypto.signedStatus,
            chainVerifiedRevocation,
          },
        });
        if (merged.conflictMessage !== undefined) {
          storeErrors.push({
            storeIndex: result.store.storeIndex,
            storeId: result.store.storeId,
            operation: "listPlans",
            planId: entry.planId,
            code: "invalid_response",
            message: merged.conflictMessage,
          });
        }
      }
    }
  }

  for (const result of supplierFetchResults) {
    if (!result.ok) {
      storeErrors.push(
        toFederatedStoreError({
          store: result.store,
          operation: "listSuppliers",
          planId: result.order.planId,
          orderId: result.order.orderId,
          error: result.error,
        }),
      );
      continue;
    }

    const { response } = result;
    for (const supplier of response.suppliers) {
      if (supplier.chainId !== chainId) {
        continue;
      }
      const sidKey = supplier.sid.toLowerCase();
      if (!rolesBySid.has(sidKey)) {
        continue;
      }
      if (supplier.profile !== undefined) {
        const list = profileCandidatesBySid.get(sidKey) ?? [];
        list.push(supplier.profile);
        profileCandidatesBySid.set(sidKey, list);
      }
      let kybMap = kybBySid.get(sidKey);
      if (kybMap === undefined) {
        kybMap = new Map<string, VerifiedAttestationEntry<StoreSupplierKybAttestation>>();
        kybBySid.set(sidKey, kybMap);
      }
      for (const kyb of supplier.kybAttestations) {
        const crypto = await verifySupplierKybAttestationCrypto(
          {
            chainId,
            sid: supplier.sid,
            attestation: kyb,
          },
          params.verifyOptions,
        );
        if (!crypto.valid || crypto.signedStatus === undefined || crypto.expectedUid === undefined) {
          storeErrors.push({
            storeIndex: result.store.storeIndex,
            storeId: result.store.storeId,
            operation: "listSuppliers",
            planId: result.order.planId,
            orderId: result.order.orderId,
            sid: supplier.sid,
            code: "invalid_response",
            message: `discarded invalid KYB attestation ${kyb.attestationUid}: ${crypto.errors.join(",")}`,
          });
          continue;
        }
        let chainVerifiedRevocation = false;
        if (kyb.onChainRevokedAt !== undefined) {
          const revCheck = await verifyClaimedOnChainRevocation({
            caAddress: kyb.registrarAccount,
            uid: crypto.expectedUid,
            claimedRevokedAt: kyb.onChainRevokedAt,
            ...(params.verifyOptions !== undefined ? { verifyOptions: params.verifyOptions } : {}),
          });
          if (revCheck === "forged") {
            storeErrors.push({
              storeIndex: result.store.storeIndex,
              storeId: result.store.storeId,
              operation: "listSuppliers",
              planId: result.order.planId,
              orderId: result.order.orderId,
              sid: supplier.sid,
              code: "invalid_response",
              message: `discarded KYB attestation ${kyb.attestationUid} with unverified onChainRevokedAt`,
            });
            continue;
          }
          chainVerifiedRevocation = revCheck === "verified";
        }
        const merged = mergeVerifiedAttestation({
          map: kybMap,
          incoming: {
            attestation: kyb,
            signedStatus: crypto.signedStatus,
            chainVerifiedRevocation,
          },
        });
        if (merged.conflictMessage !== undefined) {
          storeErrors.push({
            storeIndex: result.store.storeIndex,
            storeId: result.store.storeId,
            operation: "listSuppliers",
            planId: result.order.planId,
            orderId: result.order.orderId,
            sid: supplier.sid,
            code: "invalid_response",
            message: merged.conflictMessage,
          });
        }
      }
    }

    const receipt = response.disclosureReceipt;
    if (receipt !== undefined) {
      const receiptCrypto = await verifyDisclosureReceiptCrypto(receipt, params.verifyOptions);
      if (receipt.chainId !== chainId || receipt.scope !== "profile" || !receiptCrypto.valid) {
        const reason =
          receipt.chainId !== chainId
            ? "disclosure_receipt_chain_id_mismatch"
            : receipt.scope !== "profile"
              ? "disclosure_receipt_scope_mismatch"
              : receiptCrypto.errors.join(",");
        storeErrors.push({
          storeIndex: result.store.storeIndex,
          storeId: result.store.storeId,
          operation: "listSuppliers",
          planId: result.order.planId,
          orderId: result.order.orderId,
          code: "invalid_response",
          message: `discarded invalid disclosure receipt ${receipt.receiptId}: ${reason}`,
        });
      } else {
        const receiptKey = receipt.receiptId.toLowerCase();
        const existing = receiptsById.get(receiptKey);
        if (
          existing === undefined ||
          (existing.anchorRoot === undefined && receipt.anchorRoot !== undefined)
        ) {
          receiptsById.set(receiptKey, receipt);
        }
      }
    }
  }

  const plans: StoreComplianceProofPlan[] = [];
  for (const planId of sortedPlanIds) {
    const planKey = planId.toLowerCase();
    const onChainPlan = onChainPlanById.get(planKey);
    const fallbackInfo = storeFallbackPlanInfo.get(planKey);
    const planHash =
      onChainPlan?.planHash ??
      orderPlanHashByPlanIdLower.get(planKey) ??
      fallbackInfo?.planHash;
    if (planHash === undefined) {
      continue;
    }
    const publisher = onChainPlan?.publisher ?? fallbackInfo?.publisher;
    const descriptor = await selectBestPlanDescriptor({
      chainId,
      planId,
      planHash,
      ...(publisher !== undefined ? { publisher } : {}),
      candidates: descriptorCandidatesByPlanId.get(planKey) ?? [],
      ...(params.verifyOptions !== undefined ? { verifyOptions: params.verifyOptions } : {}),
    });
    const attestations = [...(kyzByPlanId.get(planKey)?.values() ?? [])]
      .map((entry) => entry.attestation)
      .sort((left, right) => {
        const uidCmp = left.attestationUid
          .toLowerCase()
          .localeCompare(right.attestationUid.toLowerCase());
        if (uidCmp !== 0) {
          return uidCmp;
        }
        if (left.version !== right.version) {
          return left.version - right.version;
        }
        return left.attesterAccount.toLowerCase().localeCompare(right.attesterAccount.toLowerCase());
      });
    plans.push({
      planId,
      planHash,
      ...(publisher !== undefined ? { publisher } : {}),
      ...(descriptor !== undefined ? { descriptor } : {}),
      attestations,
    });
  }

  const orders: readonly StoreComplianceProofOrder[] = discoveryOrder.map((order, index) => {
    const planKey = order.planId.toLowerCase();
    const resolvedPlanHash =
      order.planHash ?? onChainPlanById.get(planKey)?.planHash ?? storeFallbackPlanInfo.get(planKey)?.planHash;
    const milestones: readonly StoreComplianceProofMilestone[] = Object.values(order.signals)
      .sort((left, right) => {
        const cmp = compareWireProvenance(left.submittedAt, right.submittedAt);
        if (cmp !== 0) {
          return cmp;
        }
        const sourceCmp = left.sourceId.toLowerCase().localeCompare(right.sourceId.toLowerCase());
        return sourceCmp !== 0
          ? sourceCmp
          : left.signalId.toLowerCase().localeCompare(right.signalId.toLowerCase());
      })
      .map((signal) => ({
        sourceId: signal.sourceId,
        signalId: signal.signalId,
        ...(signal.factStageId !== undefined ? { stageId: signal.factStageId } : {}),
        submitter: signal.submitter,
        payloadHash: signal.payloadHash,
        provenance: signal.submittedAt,
      }));
    return {
      planId: order.planId,
      ...(resolvedPlanHash !== undefined ? { planHash: resolvedPlanHash } : {}),
      orderId: order.orderId,
      relationToRoot: index === 0 ? "root" : "linked",
      ...(order.registeredAt !== undefined ? { registeredAt: order.registeredAt } : {}),
      milestones,
    };
  });

  const participants: StoreComplianceProofParticipant[] = [];
  for (const sid of sortedParticipantSids) {
    const roleEntry = rolesBySid.get(sid)!;
    const onChain = onChainSupplierBySid.get(sid);
    const account = onChain?.account ?? roleEntry.assignmentAccount;
    const onChainStatus: ChainSupplierOnChainStatus = onChain?.onChainStatus ?? "unknown";
    const sortedRoles = [...roleEntry.roles].sort((left, right) => {
      const planCmp = left.planId.toLowerCase().localeCompare(right.planId.toLowerCase());
      if (planCmp !== 0) {
        return planCmp;
      }
      const orderCmp = left.orderId.toLowerCase().localeCompare(right.orderId.toLowerCase());
      return orderCmp !== 0
        ? orderCmp
        : left.stageId.toLowerCase().localeCompare(right.stageId.toLowerCase());
    });
    const profile = await selectBestSupplierProfile({
      chainId,
      sid,
      ...(account !== undefined ? { account } : {}),
      candidates: profileCandidatesBySid.get(sid) ?? [],
      ...(params.verifyOptions !== undefined ? { verifyOptions: params.verifyOptions } : {}),
    });
    const kybAttestations = [...(kybBySid.get(sid)?.values() ?? [])]
      .map((entry) => entry.attestation)
      .sort((left, right) => {
        const uidCmp = left.attestationUid
          .toLowerCase()
          .localeCompare(right.attestationUid.toLowerCase());
        if (uidCmp !== 0) {
          return uidCmp;
        }
        if (left.version !== right.version) {
          return left.version - right.version;
        }
        return left.registrarAccount
          .toLowerCase()
          .localeCompare(right.registrarAccount.toLowerCase());
      });
    participants.push({
      sid,
      ...(account !== undefined ? { account } : {}),
      onChainStatus,
      roles: sortedRoles,
      ...(profile !== undefined ? { profile } : {}),
      kybAttestations,
    });
  }

  const disclosureReceipts = [...receiptsById.values()].sort((left, right) =>
    left.receiptId.toLowerCase().localeCompare(right.receiptId.toLowerCase()),
  );

  let maxOrderBlock: bigint | undefined;
  for (const order of discoveryOrder) {
    const block = BigInt(order.updatedAt.blockNumber);
    if (maxOrderBlock === undefined || block > maxOrderBlock) {
      maxOrderBlock = block;
    }
  }
  const asOfBlock =
    rootOrderResp.meta?.scannedThroughBlock ??
    (maxOrderBlock !== undefined ? maxOrderBlock.toString() : root.registeredAt?.blockNumber);
  const generatedAt = (params.now ?? (() => new Date()))().toISOString();

  const packBody = {
    schemaVersion: COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
    generatedAt,
    chainId,
    ...(asOfBlock !== undefined ? { asOfBlock } : {}),
    rootOrder: {
      planId: root.planId,
      orderId: root.orderId,
    },
    plans,
    orders,
    dockLinks,
    participants,
    documentFingerprints,
  };
  const packHash = computeCanonicalPayloadHash(packBody);
  const rawProofPack = decodeStoreComplianceProofPack({
    ...packBody,
    packHash,
    disclosureReceipts,
  });

  const bundle = await assembleComplianceBundle(rawProofPack, {
    ...(params.presenter !== undefined ? { presenter: params.presenter } : {}),
    ...(params.verifyOptions !== undefined ? { verifyOptions: params.verifyOptions } : {}),
    ...(params.fileContents !== undefined ? { fileContents: params.fileContents } : {}),
    ...(params.filePayloadVerifier !== undefined
      ? { filePayloadVerifier: params.filePayloadVerifier }
      : {}),
    ...(params.now !== undefined ? { now: params.now } : {}),
  });

  return {
    bundle,
    storeErrors,
    truncated: truncationReasons.length > 0,
    truncationReasons,
  };
}
