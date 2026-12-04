// Shared signed record builders, chain projection factories, and StoreReadClient
// stub helpers for @zhixu-store/client unit tests.

import type {
  ChainOnChainPlan,
  ChainOnChainSupplier,
  ChainOrderDockLink,
  ChainOrderProjection,
  ChainProvenance,
} from "@uvp-eth/chain-read-contract";
import {
  ZERO_BYTES32,
  buildDisclosureMerkleTree,
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  buildZhixuRecordTypedData,
  computeDisclosureReceiptLeaf,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
  hashCanonicalJson,
  type StoreDisclosureReceipt,
  type StoreDisclosureRequestToken,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
  type StoreZhixuAttestation,
  type StoreZhixuDescriptor,
} from "@zhixu-store/contract";
import type { Address, Hex } from "viem";
import type { PrivateKeyAccount } from "viem/accounts";
import type { StoreReadClient } from "../../src/store-read/index.js";

export const TEST_CHAIN_ID = 31337;
export const TEST_STATE_MACHINE = "0x0000000000000000000000000000000000000111" as Address;
export const TEST_IDENTITY_REGISTRY = "0x0000000000000000000000000000000000000222" as Address;
export const TEST_DOCK_CONTROLLER = "0x0000000000000000000000000000000000000333" as Address;
export const TEST_ANCHOR_ADDRESS = "0x0000000000000000000000000000000000000999" as Address;

export const ATTESTED_AT_ISO = "2026-11-26T00:00:00.000Z";
export const ATTESTED_AT_SEC = Math.floor(Date.parse(ATTESTED_AT_ISO) / 1000);
export const ORDER_TIMESTAMP_SEC = ATTESTED_AT_SEC + 3600;
export const EXPIRES_AT_ISO = "2027-11-26T00:00:00.000Z";
export const EXPIRES_AT_SEC = Math.floor(Date.parse(EXPIRES_AT_ISO) / 1000);

export const addr = (digit: string): Address => `0x${digit.repeat(40)}` as Address;
export const b32 = (hex: string): Hex => `0x${hex.padStart(64, "0")}` as Hex;

export function provenanceAt(
  blockNumber: number,
  options?: {
    readonly chainId?: number;
    readonly contractAddress?: Address;
    readonly blockTimestamp?: number;
  },
): ChainProvenance {
  return {
    chainId: options?.chainId ?? TEST_CHAIN_ID,
    contractAddress: options?.contractAddress ?? TEST_STATE_MACHINE,
    blockNumber: String(blockNumber),
    ...(options?.blockTimestamp !== undefined
      ? { blockTimestamp: String(options.blockTimestamp) }
      : {}),
    transactionHash: b32(blockNumber.toString(16)),
    logIndex: 0,
  };
}

export function proofAt(
  blockNumber: number,
  eventName = "HookReady",
  options?: {
    readonly chainId?: number;
    readonly contractAddress?: Address;
    readonly blockTimestamp?: number;
    readonly args?: Readonly<Record<string, string | number | boolean | null>>;
  },
) {
  return {
    ...provenanceAt(blockNumber, options),
    eventId: `${eventName}-${blockNumber}`,
    eventName,
    args: options?.args ?? {},
  };
}

export async function signProfileFixture(params: {
  readonly chainId?: number;
  readonly sid: Hex;
  readonly signer: PrivateKeyAccount;
  readonly version?: number;
  readonly displayName?: string;
  readonly visibility?: "public" | "private";
  readonly regions?: readonly string[];
}): Promise<StoreSupplierProfile> {
  const chainId = params.chainId ?? TEST_CHAIN_ID;
  const version = params.version ?? 1;
  const displayName = params.displayName ?? "Verified Logistics";
  const visibility = params.visibility ?? "private";
  const regions = params.regions ?? ["CN"];
  const typed = buildSupplierProfileRecordTypedData({
    chainId,
    sid: params.sid,
    version,
    entityType: "organization",
    displayName,
    regions,
    categories: ["freight"],
    capabilities: ["deliver"],
    visibility,
    registeredBy: params.signer.address,
  });
  return {
    version,
    entityType: "organization",
    visibility,
    displayName,
    regions: [...regions],
    categories: ["freight"],
    capabilities: ["deliver"],
    registeredBy: params.signer.address.toLowerCase() as Address,
    signature: await params.signer.signTypedData(typed),
    createdAt: ATTESTED_AT_ISO,
  };
}

export async function signDescriptorFixture(params: {
  readonly chainId?: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly signer: PrivateKeyAccount;
  readonly version?: number;
  readonly displayName?: string;
  readonly regions?: readonly string[];
  readonly descriptorUri?: string | undefined;
  readonly descriptorHash?: Hex | undefined;
}): Promise<StoreZhixuDescriptor> {
  const chainId = params.chainId ?? TEST_CHAIN_ID;
  const version = params.version ?? 1;
  const displayName = params.displayName ?? "Standard Trade Plan";
  const regions = params.regions ?? ["CN"];
  const descriptorHash = "descriptorHash" in params ? params.descriptorHash : b32("55");
  const descriptorUri =
    "descriptorUri" in params
      ? params.descriptorUri
      : descriptorHash !== undefined
        ? "ipfs://plan-descriptor-v1"
        : undefined;
  const typed = buildZhixuRecordTypedData({
    chainId,
    planId: params.planId,
    planHash: params.planHash,
    version,
    displayName,
    regions,
    categories: ["trade"],
    capabilities: ["deliver"],
    ...(descriptorUri !== undefined ? { descriptorUri } : {}),
    ...(descriptorHash !== undefined ? { descriptorHash } : {}),
    registeredBy: params.signer.address,
  });
  return {
    version,
    displayName,
    regions: [...regions],
    categories: ["trade"],
    capabilities: ["deliver"],
    ...(descriptorUri !== undefined ? { descriptorUri } : {}),
    ...(descriptorHash !== undefined ? { descriptorHash } : {}),
    registeredBy: params.signer.address.toLowerCase() as Address,
    signature: await params.signer.signTypedData(typed),
    createdAt: ATTESTED_AT_ISO,
  };
}

export async function signKybFixture(params: {
  readonly chainId?: number;
  readonly sid: Hex;
  readonly signer: PrivateKeyAccount;
  readonly version?: number;
  readonly signedStatus?: "attested" | "revoked";
  readonly wireStatus?: "attested" | "revoked";
  readonly attestedAt?: string;
  readonly expiresAt?: string;
  readonly onChainRevokedAt?: string;
  readonly proofHash?: Hex;
  readonly signatureOverride?: Hex;
}): Promise<StoreSupplierKybAttestation> {
  const chainId = params.chainId ?? TEST_CHAIN_ID;
  const version = params.version ?? 1;
  const signedStatus = params.signedStatus ?? "attested";
  const wireStatus = params.wireStatus ?? signedStatus;
  const attestedAt = params.attestedAt ?? ATTESTED_AT_ISO;
  const proofHash = params.proofHash ?? b32("44");

  const typed = buildSupplierKybAttestationRecordTypedData({
    chainId,
    sid: params.sid,
    version,
    registrarName: "Accredited CA",
    level: "tier-1",
    status: signedStatus,
    attestedAt,
    ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
    proofHash,
    registrarAccount: params.signer.address,
  });
  const signature = params.signatureOverride ?? (await params.signer.signTypedData(typed));
  const attestationUid = computeKybAttestationUid({
    chainId,
    sid: params.sid,
    registrarAccount: params.signer.address,
    version,
    proofHash,
  });

  return {
    attestationUid,
    version,
    registrarAccount: params.signer.address.toLowerCase() as Address,
    ...(params.onChainRevokedAt !== undefined ? { onChainRevokedAt: params.onChainRevokedAt } : {}),
    registrarName: "Accredited CA",
    level: "tier-1",
    status: wireStatus,
    attestedAt,
    ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
    proofHash,
    signature,
    createdAt: attestedAt,
  };
}

export async function signKyzFixture(params: {
  readonly chainId?: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly signer: PrivateKeyAccount;
  readonly descriptorHash?: Hex | undefined;
  readonly version?: number;
  readonly signedStatus?: "attested" | "revoked";
  readonly wireStatus?: "attested" | "revoked";
  readonly attestedAt?: string;
  readonly expiresAt?: string;
  readonly onChainRevokedAt?: string;
  readonly proofHash?: Hex;
  readonly signatureOverride?: Hex;
}): Promise<StoreZhixuAttestation> {
  const chainId = params.chainId ?? TEST_CHAIN_ID;
  const version = params.version ?? 1;
  const signedStatus = params.signedStatus ?? "attested";
  const wireStatus = params.wireStatus ?? signedStatus;
  const attestedAt = params.attestedAt ?? ATTESTED_AT_ISO;
  const proofHash = params.proofHash ?? b32("54");
  const descriptorHash = "descriptorHash" in params ? params.descriptorHash : b32("55");

  const typed = buildZhixuAttestationRecordTypedData({
    chainId,
    planId: params.planId,
    planHash: params.planHash,
    ...(descriptorHash !== undefined ? { descriptorHash } : {}),
    version,
    attesterName: "Audit Registrar",
    level: "kyz-tier-1",
    status: signedStatus,
    attestedAt,
    ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
    proofHash,
    attesterAccount: params.signer.address,
  });
  const signature = params.signatureOverride ?? (await params.signer.signTypedData(typed));
  const attestationUid = computeZhixuAttestationUid({
    chainId,
    planId: params.planId,
    planHash: params.planHash,
    ...(descriptorHash !== undefined ? { descriptorHash } : {}),
    attesterAccount: params.signer.address,
    version,
    proofHash,
  });

  return {
    attestationUid,
    version,
    ...(descriptorHash !== undefined ? { descriptorHash } : {}),
    attesterAccount: params.signer.address.toLowerCase() as Address,
    ...(params.onChainRevokedAt !== undefined ? { onChainRevokedAt: params.onChainRevokedAt } : {}),
    attesterName: "Audit Registrar",
    level: "kyz-tier-1",
    status: wireStatus,
    attestedAt,
    ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
    proofHash,
    signature,
    createdAt: attestedAt,
  };
}

export async function signDisclosureReceiptFixture(params: {
  readonly chainId?: number;
  readonly viewerAcct: PrivateKeyAccount;
  readonly viewerSid: Hex;
  readonly targetSid: Hex;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly scope?: "profile" | "disclosure_receipts";
  readonly purpose?: string;
  readonly nonce: Hex;
  readonly salt: Hex;
  readonly disclosedHash?: Hex;
  readonly disclosedSids: readonly Hex[];
  readonly anchorer?: Address;
  readonly unanchored?: boolean;
}): Promise<StoreDisclosureReceipt> {
  const chainId = params.chainId ?? TEST_CHAIN_ID;
  const scope = params.scope ?? "profile";
  const purpose = params.purpose ?? "compliance_audit";
  const disclosedHash =
    params.disclosedHash ??
    (hashCanonicalJson({ sids: params.disclosedSids, nonce: params.nonce }).toLowerCase() as Hex);
  const reqTyped = buildDisclosureRequestTypedData({
    chainId,
    viewer: params.viewerAcct.address,
    targetSid: params.targetSid,
    planId: params.planId,
    orderId: params.orderId,
    scope,
    purpose,
    nonce: params.nonce,
    issuedAt: ORDER_TIMESTAMP_SEC,
    expiresAt: ORDER_TIMESTAMP_SEC + 300,
  });
  const viewerSignature = await params.viewerAcct.signTypedData(reqTyped);
  const leaf = computeDisclosureReceiptLeaf({
    chainId,
    viewerSid: params.viewerSid,
    targetSid: params.targetSid,
    planId: params.planId,
    orderId: params.orderId,
    scope,
    disclosedHash,
    nonce: params.nonce,
    salt: params.salt,
  });
  const tree = buildDisclosureMerkleTree([leaf, b32("88")]);

  return {
    receiptId: leaf,
    chainId,
    viewerAccount: params.viewerAcct.address.toLowerCase() as Address,
    viewerSid: params.viewerSid,
    targetSid: params.targetSid,
    planId: params.planId,
    orderId: params.orderId,
    scope,
    purpose,
    disclosedSids: [...params.disclosedSids],
    disclosedHash,
    salt: params.salt,
    nonce: params.nonce,
    issuedAt: ORDER_TIMESTAMP_SEC,
    expiresAt: ORDER_TIMESTAMP_SEC + 300,
    viewerSignature,
    ...(!params.unanchored
      ? {
          anchorRoot: tree.root,
          ...(params.anchorer !== undefined ? { anchorer: params.anchorer } : {}),
          anchorTxHash: b32("99"),
          merkleProof: tree.proofs[0]!,
        }
      : {}),
    createdAt: ATTESTED_AT_ISO,
  };
}

export function buildAnchoredReceiptFromToken(params: {
  readonly chainId?: number;
  readonly token: StoreDisclosureRequestToken;
  readonly viewerSid: Hex;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly disclosedSids: readonly Hex[];
  readonly anchorer?: Address;
  readonly unanchored?: boolean;
  readonly salt?: Hex;
}): StoreDisclosureReceipt {
  const chainId = params.chainId ?? TEST_CHAIN_ID;
  const salt = params.salt ?? b32("91");
  const targetSid = params.token.targetSid ?? ZERO_BYTES32;
  const disclosedHash = hashCanonicalJson({
    sids: params.disclosedSids,
    orderId: params.orderId,
  }).toLowerCase() as Hex;
  const leaf = computeDisclosureReceiptLeaf({
    chainId,
    viewerSid: params.viewerSid,
    targetSid,
    planId: params.planId,
    orderId: params.orderId,
    scope: params.token.scope,
    disclosedHash,
    nonce: params.token.nonce,
    salt,
  });
  const tree = buildDisclosureMerkleTree([leaf, b32("92")]);
  return {
    receiptId: leaf,
    chainId,
    viewerAccount: params.token.viewer.toLowerCase() as Address,
    viewerSid: params.viewerSid,
    targetSid,
    planId: params.planId,
    orderId: params.orderId,
    scope: params.token.scope,
    purpose: params.token.purpose,
    disclosedSids: [...params.disclosedSids],
    disclosedHash,
    salt,
    nonce: params.token.nonce,
    issuedAt: params.token.issuedAt,
    expiresAt: params.token.expiresAt,
    viewerSignature: params.token.signature,
    ...(!params.unanchored
      ? {
          anchorRoot: tree.root,
          ...(params.anchorer !== undefined ? { anchorer: params.anchorer } : {}),
          anchorTxHash: b32("93"),
          merkleProof: tree.proofs[0]!,
        }
      : {}),
    createdAt: ATTESTED_AT_ISO,
  };
}

export function makeStoreClient(overrides: Partial<StoreReadClient> = {}): StoreReadClient {
  const unused = async (): Promise<never> => {
    throw new Error("unexpected_store_call");
  };
  return {
    listSuppliers: unused,
    listSuppliersWithReceipt: unused,
    getSupplier: unused,
    getSupplierWithReceipt: unused,
    listDisclosureReceipts: unused,
    listPlans: unused,
    getPlan: unused,
    getVisibilityPolicy: unused,
    mirrorVisibilityPolicy: unused,
    ...overrides,
  };
}

export function makeOnChainPlan(params: {
  readonly chainId?: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly publisher: Address;
  readonly supplierBindings?: ChainOnChainPlan["supplierBindings"];
  readonly blockNumber?: number;
}): ChainOnChainPlan {
  const blockNumber = params.blockNumber ?? 190;
  const prov = provenanceAt(blockNumber, {
    ...(params.chainId !== undefined ? { chainId: params.chainId } : {}),
    blockTimestamp: ORDER_TIMESTAMP_SEC,
  });
  return {
    chainId: params.chainId ?? TEST_CHAIN_ID,
    planId: params.planId,
    stateMachineAddress: TEST_STATE_MACHINE,
    planHash: params.planHash,
    hookCount: "1",
    publisher: params.publisher.toLowerCase() as Address,
    selectorBindings: [],
    signalCapabilities: [],
    supplierBindings: params.supplierBindings ?? [],
    registeredAt: prov,
    updatedAt: prov,
    proof: proofAt(blockNumber, "PlanFinalized", {
      ...(params.chainId !== undefined ? { chainId: params.chainId } : {}),
      blockTimestamp: ORDER_TIMESTAMP_SEC,
    }),
  };
}

export function makeOnChainSupplier(params: {
  readonly chainId?: number;
  readonly sid: Hex;
  readonly account: Address;
  readonly blockNumber?: number;
}): ChainOnChainSupplier {
  return {
    chainId: params.chainId ?? TEST_CHAIN_ID,
    registryAddress: TEST_IDENTITY_REGISTRY,
    sid: params.sid,
    account: params.account.toLowerCase() as Address,
    registeredAt: provenanceAt(params.blockNumber ?? 180, {
      ...(params.chainId !== undefined ? { chainId: params.chainId } : {}),
      contractAddress: TEST_IDENTITY_REGISTRY,
      blockTimestamp: ORDER_TIMESTAMP_SEC,
    }),
  };
}

export function makeOrderProjection(params: {
  readonly chainId?: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly orderId: Hex;
  readonly stageId?: Hex;
  readonly sid?: Hex;
  readonly submitter?: Address;
  readonly file?: { readonly key: string; readonly payload: Hex };
  readonly dockLinks?: {
    readonly incoming?: readonly ChainOrderDockLink[];
    readonly outgoing?: readonly ChainOrderDockLink[];
  };
  readonly blockNumber?: number;
  readonly omitAssignment?: boolean;
  readonly omitSignal?: boolean;
}): ChainOrderProjection {
  const block = params.blockNumber ?? 200;
  const tsOpts = {
    ...(params.chainId !== undefined ? { chainId: params.chainId } : {}),
    blockTimestamp: ORDER_TIMESTAMP_SEC,
  };
  const stageId = params.stageId;
  const submitter = params.submitter?.toLowerCase() as Address | undefined;

  return {
    orderId: params.orderId,
    chainId: params.chainId ?? TEST_CHAIN_ID,
    contractAddress: TEST_STATE_MACHINE,
    planId: params.planId,
    planHash: params.planHash,
    status: "registered",
    signals:
      !params.omitSignal && stageId !== undefined && submitter !== undefined
        ? {
            s1: {
              orderId: params.orderId,
              sourceId: b32("51"),
              signalId: b32("61"),
              payloadHash: b32("71"),
              idempotencyKey: b32("81"),
              submitter,
              factStageId: stageId,
              submittedAt: provenanceAt(block + 1, tsOpts),
              proof: proofAt(block + 1, "SignalSubmitted", tsOpts),
            },
          }
        : {},
    stageMaterializations: {},
    stageSupplierAssignments:
      !params.omitAssignment && stageId !== undefined && params.sid !== undefined
        ? {
            [stageId]: {
              orderId: params.orderId,
              targetStageId: stageId,
              supplierId: params.sid,
              patchNonce: "0",
              ...(submitter !== undefined ? { supplierAccount: submitter } : {}),
              updatedAt: provenanceAt(block, tsOpts),
              proof: proofAt(block, "StageSupplierAssigned", tsOpts),
            },
          }
        : {},
    stageFiles:
      params.file !== undefined && stageId !== undefined
        ? {
            [stageId]: {
              planId: params.planId,
              orderId: params.orderId,
              targetStageId: stageId,
              files: {
                [params.file.key]: {
                  key: params.file.key,
                  payload: params.file.payload,
                  updatedAt: provenanceAt(block + 2, tsOpts),
                  proof: proofAt(block + 2, "StageFileWritten", tsOpts),
                },
              },
              updatedAt: provenanceAt(block + 2, tsOpts),
              proof: proofAt(block + 2, "StageFileWritten", tsOpts),
            },
          }
        : {},
    hooks: {},
    ...(params.dockLinks !== undefined
      ? {
          dockLinks: {
            incoming: params.dockLinks.incoming ?? [],
            outgoing: params.dockLinks.outgoing ?? [],
          },
        }
      : {}),
    timeline: [],
    proof: [],
    registeredAt: provenanceAt(block, tsOpts),
    updatedAt: provenanceAt(block + 5, tsOpts),
  };
}
