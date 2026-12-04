// Offline and light-RPC verification invariants for StoreComplianceProofPack,
// StoreDisclosureReceipt, StoreSupplierProfile, StoreSupplierKybAttestation,
// StoreZhixuAttestation, and ZhixuDescriptorDocument: canonical packHash,
// EIP-712/EIP-1271 signatures, CA trust whitelists with anti-poisoning,
// historical `asOf` validity/revocation windows, O(1) per-receipt anchorer
// checks, and Multicall3 on-chain fact verification against grafted packs.

import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { onchainSignalId, onchainStageId } from "@uvp-eth/protocol-bindings";
import {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
  computeZhixuDescriptorHash,
  verifyComplianceProofPack,
  verifyDisclosureReceiptInclusion,
  verifySupplierKybAttestation,
  verifySupplierProfile,
  verifyZhixuAttestation,
  verifyZhixuDescriptorDocument,
  type ChainFactsReader,
  type ChainOrderDockLink,
  type ChainProvenance,
  type ComplianceAnchorReader,
  type StoreComplianceProofPack,
  type StoreDisclosureReceipt,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
  type StoreZhixuAttestation,
  type StoreZhixuDescriptor,
} from "../../src/store-read/index.js";
import {
  ZERO_ADDRESS,
  ZERO_BYTES32,
  buildDisclosureMerkleTree,
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  buildZhixuRecordTypedData,
  computeCanonicalPayloadHash,
  computeDisclosureReceiptLeaf,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
} from "../../src/typed-data/index.js";

const CHAIN_ID = 31337;
const b32 = (hex: string): Hex => `0x${hex.padStart(64, "0")}`;
const ANCHOR_ADDRESS = "0x0000000000000000000000000000000000000999" as Address;
const ANCHORER_A = "0x0000000000000000000000000000000000000a88" as Address;
const ANCHORER_B = "0x0000000000000000000000000000000000000b77" as Address;
const STATE_MACHINE_ADDRESS = "0x0000000000000000000000000000000000000111" as Address;
const IDENTITY_REGISTRY_ADDRESS = "0x0000000000000000000000000000000000000222" as Address;
const DOCK_CONTROLLER_ADDRESS = "0x0000000000000000000000000000000000000333" as Address;

const ATTESTED_AT_ISO = "2026-11-26T00:00:00.000Z";
const ATTESTED_AT_SEC = Math.floor(Date.parse(ATTESTED_AT_ISO) / 1000);
const ORDER_TIMESTAMP_SEC = ATTESTED_AT_SEC + 3600;
const EXPIRES_AT_ISO = "2027-11-26T00:00:00.000Z";
const EXPIRES_AT_SEC = Math.floor(Date.parse(EXPIRES_AT_ISO) / 1000);

function provenanceAt(blockNumber: number, blockTimestamp?: number): ChainProvenance {
  return {
    chainId: CHAIN_ID,
    contractAddress: STATE_MACHINE_ADDRESS,
    blockNumber: String(blockNumber),
    ...(blockTimestamp !== undefined ? { blockTimestamp: String(blockTimestamp) } : {}),
    transactionHash: b32(blockNumber.toString(16)),
    logIndex: 0,
  };
}

async function signKybAttestation(params: {
  readonly sid: Hex;
  readonly signer: ReturnType<typeof privateKeyToAccount>;
  readonly version?: number;
  readonly signedStatus?: "attested" | "revoked";
  readonly wireStatus?: "attested" | "revoked";
  readonly attestedAt?: string;
  readonly expiresAt?: string;
  readonly onChainRevokedAt?: string;
  readonly proofHash?: Hex;
  readonly signatureOverride?: Hex;
}): Promise<StoreSupplierKybAttestation> {
  const version = params.version ?? 1;
  const signedStatus = params.signedStatus ?? "attested";
  const wireStatus = params.wireStatus ?? signedStatus;
  const attestedAt = params.attestedAt ?? ATTESTED_AT_ISO;
  const proofHash = params.proofHash ?? b32("44");

  const typed = buildSupplierKybAttestationRecordTypedData({
    chainId: CHAIN_ID,
    sid: params.sid,
    version,
    registrarName: "Gov Registrar",
    level: "tier-2",
    status: signedStatus,
    attestedAt,
    ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
    proofHash,
    registrarAccount: params.signer.address,
  });
  const signature = params.signatureOverride ?? (await params.signer.signTypedData(typed));
  const attestationUid = computeKybAttestationUid({
    chainId: CHAIN_ID,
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
    registrarName: "Gov Registrar",
    level: "tier-2",
    status: wireStatus,
    attestedAt,
    ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
    proofHash,
    signature,
    createdAt: attestedAt,
  };
}

async function signZhixuAttestation(params: {
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly signer: ReturnType<typeof privateKeyToAccount>;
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
  const version = params.version ?? 1;
  const signedStatus = params.signedStatus ?? "attested";
  const wireStatus = params.wireStatus ?? signedStatus;
  const attestedAt = params.attestedAt ?? ATTESTED_AT_ISO;
  const proofHash = params.proofHash ?? b32("54");
  const descriptorHash = "descriptorHash" in params ? params.descriptorHash : b32("55");

  const typed = buildZhixuAttestationRecordTypedData({
    chainId: CHAIN_ID,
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
    chainId: CHAIN_ID,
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

async function signDisclosureReceipt(params: {
  readonly viewerAcct: ReturnType<typeof privateKeyToAccount>;
  readonly viewerSid: Hex;
  readonly targetSid: Hex;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly scope?: "profile" | "disclosure_receipts";
  readonly nonce: Hex;
  readonly salt: Hex;
  readonly disclosedHash: Hex;
  readonly disclosedSids: readonly Hex[];
  readonly anchorer?: Address;
}): Promise<StoreDisclosureReceipt> {
  const scope = params.scope ?? "profile";
  const reqTyped = buildDisclosureRequestTypedData({
    chainId: CHAIN_ID,
    viewer: params.viewerAcct.address,
    targetSid: params.targetSid,
    planId: params.planId,
    orderId: params.orderId,
    scope,
    purpose: "compliance_audit",
    nonce: params.nonce,
    issuedAt: ORDER_TIMESTAMP_SEC,
    expiresAt: ORDER_TIMESTAMP_SEC + 300,
  });
  const viewerSignature = await params.viewerAcct.signTypedData(reqTyped);
  const leaf = computeDisclosureReceiptLeaf({
    chainId: CHAIN_ID,
    viewerSid: params.viewerSid,
    targetSid: params.targetSid,
    planId: params.planId,
    orderId: params.orderId,
    scope,
    disclosedHash: params.disclosedHash,
    nonce: params.nonce,
    salt: params.salt,
  });
  const tree = buildDisclosureMerkleTree([leaf, b32("88")]);

  return {
    receiptId: leaf,
    chainId: CHAIN_ID,
    viewerAccount: params.viewerAcct.address.toLowerCase() as Address,
    viewerSid: params.viewerSid,
    targetSid: params.targetSid,
    planId: params.planId,
    orderId: params.orderId,
    scope,
    purpose: "compliance_audit",
    disclosedSids: [...params.disclosedSids],
    disclosedHash: params.disclosedHash,
    salt: params.salt,
    nonce: params.nonce,
    issuedAt: ORDER_TIMESTAMP_SEC,
    expiresAt: ORDER_TIMESTAMP_SEC + 300,
    viewerSignature,
    anchorRoot: tree.root,
    ...(params.anchorer !== undefined ? { anchorer: params.anchorer } : {}),
    anchorTxHash: b32("99"),
    merkleProof: tree.proofs[0]!,
    createdAt: ATTESTED_AT_ISO,
  };
}

async function buildSignedFixture(overrides?: {
  readonly kybSignedStatus?: "attested" | "revoked";
  readonly kybPackStatus?: "attested" | "revoked";
  readonly kybOnChainRevokedAt?: string;
  readonly kybExpiresAt?: string;
  readonly kyzExpiresAt?: string;
  readonly extraKybs?: readonly StoreSupplierKybAttestation[];
  readonly extraKyzs?: readonly StoreZhixuAttestation[];
  readonly profileRegisteredByAcct?: ReturnType<typeof privateKeyToAccount>;
  readonly descriptorSignerAcct?: ReturnType<typeof privateKeyToAccount>;
  readonly participantAccount?: Address | undefined;
  readonly omitParticipantAccount?: boolean;
  readonly orderTimestampSec?: number;
  readonly includeDockLink?: boolean;
  readonly extraReceipts?: readonly StoreDisclosureReceipt[];
}) {
  const supplierAcct = privateKeyToAccount(generatePrivateKey());
  const publisherAcct = privateKeyToAccount(generatePrivateKey());
  const registrarAcct = privateKeyToAccount(generatePrivateKey());
  const attesterAcct = privateKeyToAccount(generatePrivateKey());
  const viewerAcct = privateKeyToAccount(generatePrivateKey());
  const profileSigner = overrides?.profileRegisteredByAcct ?? supplierAcct;
  const descriptorSigner = overrides?.descriptorSignerAcct ?? publisherAcct;

  const sid = b32("11");
  const viewerSid = b32("22");
  const planId = b32("31");
  const planHash = b32("3a");
  const orderId = b32("32");
  const stageId = b32("77");
  const sourceId = b32("78");
  const signalId = b32("79");
  const signalPayloadHash = b32("7a");
  const fileKey = "invoice";
  const filePayload = b32("7b");
  const descriptorHash = b32("55");
  const orderTimestampSec = overrides?.orderTimestampSec ?? ORDER_TIMESTAMP_SEC;

  const profileTyped = buildSupplierProfileRecordTypedData({
    chainId: CHAIN_ID,
    sid,
    version: 1,
    entityType: "organization",
    displayName: "Verified Logistics",
    regions: ["CN"],
    categories: ["freight"],
    capabilities: ["deliver"],
    visibility: "private",
    registeredBy: profileSigner.address,
  });
  const profileSignature = await profileSigner.signTypedData(profileTyped);
  const profile: StoreSupplierProfile = {
    version: 1,
    entityType: "organization",
    visibility: "private",
    displayName: "Verified Logistics",
    regions: ["CN"],
    categories: ["freight"],
    capabilities: ["deliver"],
    registeredBy: profileSigner.address.toLowerCase() as Address,
    signature: profileSignature,
    createdAt: ATTESTED_AT_ISO,
  };

  const kybEntry = await signKybAttestation({
    sid,
    signer: registrarAcct,
    ...(overrides?.kybSignedStatus !== undefined ? { signedStatus: overrides.kybSignedStatus } : {}),
    ...(overrides?.kybPackStatus !== undefined ? { wireStatus: overrides.kybPackStatus } : {}),
    ...(overrides?.kybOnChainRevokedAt !== undefined
      ? { onChainRevokedAt: overrides.kybOnChainRevokedAt }
      : {}),
    expiresAt: overrides?.kybExpiresAt ?? EXPIRES_AT_ISO,
  });

  const descriptorTyped = buildZhixuRecordTypedData({
    chainId: CHAIN_ID,
    planId,
    planHash,
    version: 1,
    displayName: "Standard Trade Plan",
    regions: ["CN"],
    categories: ["trade"],
    capabilities: ["deliver"],
    descriptorUri: "ipfs://plan-descriptor-v1",
    descriptorHash,
    registeredBy: descriptorSigner.address,
  });
  const descriptorSignature = await descriptorSigner.signTypedData(descriptorTyped);
  const descriptor: StoreZhixuDescriptor = {
    version: 1,
    displayName: "Standard Trade Plan",
    regions: ["CN"],
    categories: ["trade"],
    capabilities: ["deliver"],
    descriptorUri: "ipfs://plan-descriptor-v1",
    descriptorHash,
    registeredBy: descriptorSigner.address.toLowerCase() as Address,
    signature: descriptorSignature,
    createdAt: ATTESTED_AT_ISO,
  };

  const kyzEntry = await signZhixuAttestation({
    planId,
    planHash,
    signer: attesterAcct,
    descriptorHash,
    expiresAt: overrides?.kyzExpiresAt ?? EXPIRES_AT_ISO,
  });

  const participantAccount = overrides?.omitParticipantAccount
    ? undefined
    : (overrides?.participantAccount ?? (supplierAcct.address.toLowerCase() as Address));

  const dockLink: ChainOrderDockLink = {
    linkId: b32("d1"),
    dkid: b32("d2"),
    fromPlanId: planId,
    fromOrderId: orderId,
    toPlanId: b32("d3"),
    toOrderId: b32("d4"),
    toStageId: b32("d5"),
    toConsent: publisherAcct.address.toLowerCase() as Address,
    boundAt: String(orderTimestampSec),
    linkedAt: provenanceAt(41, orderTimestampSec),
    proof: {
      ...provenanceAt(41, orderTimestampSec),
      eventId: "dock-1",
      eventName: "LinkBound",
      args: {},
    },
  };

  const packBody = {
    schemaVersion: COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
    generatedAt: "2026-11-26T12:00:00.000Z",
    chainId: CHAIN_ID,
    asOfBlock: "42",
    rootOrder: { planId, orderId },
    plans: [
      {
        planId,
        planHash,
        publisher: publisherAcct.address.toLowerCase() as Address,
        descriptor,
        attestations: [kyzEntry, ...(overrides?.extraKyzs ?? [])],
      },
    ],
    orders: [
      {
        planId,
        planHash,
        orderId,
        relationToRoot: "root" as const,
        registeredAt: provenanceAt(40, orderTimestampSec),
        milestones: [
          {
            sourceId,
            signalId,
            stageId,
            submitter: supplierAcct.address.toLowerCase() as Address,
            payloadHash: signalPayloadHash,
            provenance: provenanceAt(41, orderTimestampSec),
          },
        ],
      },
    ],
    dockLinks: overrides?.includeDockLink ? [dockLink] : [],
    participants: [
      {
        sid,
        ...(participantAccount !== undefined ? { account: participantAccount } : {}),
        onChainStatus: "active" as const,
        roles: [{ planId, orderId, stageId }],
        profile,
        kybAttestations: [kybEntry, ...(overrides?.extraKybs ?? [])],
      },
    ],
    documentFingerprints: [
      {
        planId,
        orderId,
        stageId,
        fileKey,
        payload: filePayload,
        updatedAt: provenanceAt(42, orderTimestampSec),
      },
    ],
  };
  const packHash = computeCanonicalPayloadHash(packBody);

  const receiptA = await signDisclosureReceipt({
    viewerAcct,
    viewerSid,
    targetSid: sid,
    planId,
    orderId,
    nonce: b32("55"),
    salt: b32("66"),
    disclosedHash: computeCanonicalPayloadHash({ supplier: sid, store: "A" }),
    disclosedSids: [sid],
    anchorer: ANCHORER_A,
  });

  const disclosureReceipts = [receiptA, ...(overrides?.extraReceipts ?? [])];
  const pack: StoreComplianceProofPack = {
    ...packBody,
    packHash,
    disclosureReceipts,
  };

  return {
    sid,
    viewerSid,
    planId,
    planHash,
    orderId,
    stageId,
    sourceId,
    signalId,
    signalPayloadHash,
    fileKey,
    filePayload,
    descriptorHash,
    dockLink,
    profile,
    kybEntry,
    kyzEntry,
    attestationUid: kybEntry.attestationUid,
    kyzUid: kyzEntry.attestationUid,
    packBody,
    packHash,
    receipt: receiptA,
    pack,
    supplierAcct,
    publisherAcct,
    registrarAcct,
    attesterAcct,
    viewerAcct,
  };
}

function createMatchingChainFactsReader(
  fixture: Awaited<ReturnType<typeof buildSignedFixture>>,
  options?: {
    readonly useMulticall?: boolean;
    readonly overrides?: Partial<{
      readonly identityRegistry: Address;
      readonly accountOf: Address | ((sid: Hex) => Address);
      readonly planHash: Hex;
      readonly planFinalized: boolean;
      readonly planPublisher: Address;
      readonly orderExists: boolean;
      readonly effectiveStageSupplier:
        | Hex
        | ((planId: Hex, orderId: Hex, stageId: Hex) => Hex);
      readonly signal: readonly [boolean, Hex, Hex, bigint, Address];
      readonly stageFile: readonly [boolean, Hex];
      readonly dockLink: {
        readonly dkid: Hex;
        readonly fromPlanId: Hex;
        readonly fromOrderId: Hex;
        readonly toPlanId: Hex;
        readonly toOrderId: Hex;
        readonly toStageId: Hex;
        readonly toConsent: Address;
        readonly boundAt: bigint;
        readonly exists: boolean;
      };
    }>;
  },
): {
  readonly reader: ChainFactsReader;
  readonly multicallBatches: number[];
  readonly readContractFunctions: string[];
} {
  const multicallBatches: number[] = [];
  const readContractFunctions: string[] = [];

  const evalCall = (call: {
    readonly functionName: string;
    readonly args?: readonly unknown[];
  }): unknown => {
    switch (call.functionName) {
      case "identityRegistry":
        return options?.overrides?.identityRegistry ?? IDENTITY_REGISTRY_ADDRESS;
      case "accountOf": {
        const override = options?.overrides?.accountOf;
        if (typeof override === "function") {
          return override(call.args?.[0] as Hex);
        }
        return override ?? (fixture.supplierAcct.address.toLowerCase() as Address);
      }
      case "planHash":
        return options?.overrides?.planHash ?? fixture.planHash;
      case "planFinalized":
        return options?.overrides?.planFinalized ?? true;
      case "planPublisher":
        return (
          options?.overrides?.planPublisher ??
          (fixture.publisherAcct.address.toLowerCase() as Address)
        );
      case "orderExists":
        return options?.overrides?.orderExists ?? true;
      case "effectiveStageSupplier": {
        const override = options?.overrides?.effectiveStageSupplier;
        if (typeof override === "function") {
          return override(
            call.args?.[0] as Hex,
            call.args?.[1] as Hex,
            call.args?.[2] as Hex,
          );
        }
        return override ?? fixture.sid;
      }
      case "getSignal":
        return (
          options?.overrides?.signal ?? [
            true,
            fixture.signalPayloadHash,
            b32("aa"),
            BigInt(ORDER_TIMESTAMP_SEC),
            fixture.supplierAcct.address.toLowerCase() as Address,
          ]
        );
      case "getStageFile":
        return options?.overrides?.stageFile ?? [true, fixture.filePayload];
      case "getLink":
        return (
          options?.overrides?.dockLink ?? {
            dkid: fixture.dockLink.dkid,
            fromPlanId: fixture.dockLink.fromPlanId,
            fromOrderId: fixture.dockLink.fromOrderId,
            toPlanId: fixture.dockLink.toPlanId,
            toOrderId: fixture.dockLink.toOrderId,
            toStageId: fixture.dockLink.toStageId,
            toConsent: fixture.dockLink.toConsent,
            boundAt: BigInt(ORDER_TIMESTAMP_SEC),
            exists: true,
          }
        );
      default:
        throw new Error(`unexpected functionName: ${call.functionName}`);
    }
  };

  const readContract: ChainFactsReader["readContract"] = async (call) => {
    readContractFunctions.push(call.functionName);
    return evalCall(call);
  };

  const reader: ChainFactsReader =
    options?.useMulticall === false
      ? { readContract }
      : {
          readContract,
          multicall: async ({ contracts }) => {
            multicallBatches.push(contracts.length);
            return contracts.map((call) => ({
              status: "success" as const,
              result: evalCall(call),
            }));
          },
        };

  return { reader, multicallBatches, readContractFunctions };
}

describe("standalone supplier profile & KYB attestation verifiers", () => {
  it("verifies supplier profile account binding, EIP-712 signature, and EIP-1271 fallback", async () => {
    const fixture = await buildSignedFixture();

    const ok = await verifySupplierProfile({
      chainId: CHAIN_ID,
      sid: fixture.sid,
      account: fixture.supplierAcct.address,
      profile: fixture.profile,
    });
    expect(ok.valid).toBe(true);
    expect(ok.errors).toEqual([]);

    const wrongAccount = await verifySupplierProfile({
      chainId: CHAIN_ID,
      sid: fixture.sid,
      account: fixture.publisherAcct.address,
      profile: fixture.profile,
    });
    expect(wrongAccount.valid).toBe(false);
    expect(wrongAccount.errors).toContain("profile_account_mismatch");

    const missingAccount = await verifySupplierProfile({
      chainId: CHAIN_ID,
      sid: fixture.sid,
      profile: fixture.profile,
    });
    expect(missingAccount.valid).toBe(false);
    expect(missingAccount.errors).toContain("profile_account_mismatch");

    const tampered = await verifySupplierProfile({
      chainId: CHAIN_ID,
      sid: fixture.sid,
      account: fixture.supplierAcct.address,
      profile: { ...fixture.profile, displayName: "Tampered Name" },
    });
    expect(tampered.valid).toBe(false);
    expect(tampered.errors).toContain("profile_signature_invalid");

    const contractSig = ("0x" + "ab".repeat(96)) as Hex;
    const offlineContract = await verifySupplierProfile({
      chainId: CHAIN_ID,
      sid: fixture.sid,
      account: fixture.supplierAcct.address,
      profile: { ...fixture.profile, signature: contractSig },
    });
    expect(offlineContract.valid).toBe(false);
    expect(offlineContract.errors).toContain("profile_eip1271_rpc_required");

    const eip1271Ok = await verifySupplierProfile(
      {
        chainId: CHAIN_ID,
        sid: fixture.sid,
        account: fixture.supplierAcct.address,
        profile: { ...fixture.profile, signature: contractSig },
      },
      {
        publicClient: {
          getCode: async () => "0x6001" as Hex,
          readContract: async () => "0x1626ba7e",
        },
      },
    );
    expect(eip1271Ok.valid).toBe(true);
  });

  it("verifies supplier KYB attestation with CA whitelist, asOf validity window, and historical on-chain revocation", async () => {
    const fixture = await buildSignedFixture();

    const noWhitelist = await verifySupplierKybAttestation({
      chainId: CHAIN_ID,
      sid: fixture.sid,
      attestation: fixture.kybEntry,
    });
    expect(noWhitelist.valid).toBe(true);
    expect(noWhitelist.expectedUid).toBe(fixture.attestationUid);
    expect(noWhitelist.trusted).toBeUndefined();

    const trustedMissingAsOf = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { trustedCaAddresses: [fixture.registrarAcct.address] },
    );
    expect(trustedMissingAsOf.valid).toBe(false);
    expect(trustedMissingAsOf.errors).toContain("as_of_required_for_expiring_attestation");

    const trustedOk = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { trustedCaAddresses: [fixture.registrarAcct.address], asOf: ORDER_TIMESTAMP_SEC },
    );
    expect(trustedOk.valid).toBe(true);
    expect(trustedOk.trusted).toBe(true);

    const untrustedStillCryptographicallyValid = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { trustedCaAddresses: [fixture.attesterAcct.address], asOf: ORDER_TIMESTAMP_SEC },
    );
    expect(untrustedStillCryptographicallyValid.valid).toBe(true);
    expect(untrustedStillCryptographicallyValid.errors).toEqual([]);
    expect(untrustedStillCryptographicallyValid.trusted).toBe(false);

    const beforeEffective = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { asOf: ATTESTED_AT_SEC - 1 },
    );
    expect(beforeEffective.valid).toBe(false);
    expect(beforeEffective.errors).toContain("kyb_not_yet_effective");

    const atExactExpiry = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { asOf: EXPIRES_AT_ISO },
    );
    expect(atExactExpiry.valid).toBe(false);
    expect(atExactExpiry.errors).toContain("kyb_expired");

    const justBeforeExpiry = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { asOf: EXPIRES_AT_SEC - 1 },
    );
    expect(justBeforeExpiry.valid).toBe(true);

    const revokedAtSec = ORDER_TIMESTAMP_SEC + 10_000;
    const revokeReader: ComplianceAnchorReader = {
      readContract: async () => BigInt(revokedAtSec),
    };

    const validBeforeRevocation = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      {
        asOf: ORDER_TIMESTAMP_SEC,
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: revokeReader,
      },
    );
    expect(validBeforeRevocation.valid).toBe(true);
    expect(validBeforeRevocation.errors).toEqual([]);
    expect(validBeforeRevocation.onChainRevokedAt).toBe(revokedAtSec);

    const revokedAtBoundary = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      {
        asOf: revokedAtSec,
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: revokeReader,
      },
    );
    expect(revokedAtBoundary.valid).toBe(false);
    expect(revokedAtBoundary.errors).toContain("kyb_revoked_onchain");
    expect(revokedAtBoundary.onChainRevokedAt).toBe(revokedAtSec);

    const revokedWithoutAsOf = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      {
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: revokeReader,
      },
    );
    expect(revokedWithoutAsOf.valid).toBe(false);
    expect(revokedWithoutAsOf.errors).toContain("kyb_revoked_onchain");
    expect(revokedWithoutAsOf.onChainRevokedAt).toBe(revokedAtSec);

    const onChainOnlyRevoked = await signKybAttestation({
      sid: fixture.sid,
      signer: fixture.registrarAcct,
      signedStatus: "attested",
      wireStatus: "revoked",
      onChainRevokedAt: String(revokedAtSec),
    });
    const forgedNotOnChain = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: onChainOnlyRevoked },
      {
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: { readContract: async () => 0n },
      },
    );
    expect(forgedNotOnChain.valid).toBe(false);
    expect(forgedNotOnChain.errors).toContain("kyb_onchain_revocation_not_found");

    const timestampMismatch = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: onChainOnlyRevoked },
      {
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: { readContract: async () => BigInt(revokedAtSec + 99) },
      },
    );
    expect(timestampMismatch.valid).toBe(false);
    expect(timestampMismatch.errors).toContain("kyb_onchain_revocation_timestamp_mismatch");

    const inconsistentWire = await signKybAttestation({
      sid: fixture.sid,
      signer: fixture.registrarAcct,
      signedStatus: "attested",
      wireStatus: "attested",
      onChainRevokedAt: String(revokedAtSec),
    });
    const inconsistentRes = await verifySupplierKybAttestation({
      chainId: CHAIN_ID,
      sid: fixture.sid,
      attestation: inconsistentWire,
    });
    expect(inconsistentRes.valid).toBe(false);
    expect(inconsistentRes.errors).toContain("kyb_revocation_status_inconsistent");

    const invalidOptions = await verifySupplierKybAttestation(
      { chainId: CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      {
        asOf: "not-a-timestamp",
        trustedCaAddresses: ["0xnotanaddress" as Address],
        anchorAddress: ANCHOR_ADDRESS,
      },
    );
    expect(invalidOptions.valid).toBe(false);
    expect(invalidOptions.errors).toContain("invalid_anchor_verification_options");
    expect(invalidOptions.errors).toContain("invalid_as_of_option");
    expect(invalidOptions.errors).toContain("invalid_trusted_ca_addresses");
  });
});

describe("disclosure receipt O(1) anchorer & expectedAnchorers verifier", () => {
  it("uses receipt.anchorer for a single O(1) disclosureRootAnchoredAt call and fails closed on missing or untrusted anchorer", async () => {
    const fixture = await buildSignedFixture();
    const capturedCalls: Array<{ functionName: string; args: readonly unknown[] }> = [];
    const reader: ComplianceAnchorReader = {
      readContract: async ({ functionName, args }) => {
        capturedCalls.push({ functionName, args });
        return 1_760_000_100n;
      },
    };

    const ok = await verifyDisclosureReceiptInclusion(fixture.receipt, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_B, (`0x${ANCHORER_A.slice(2).toUpperCase()}`) as Address],
      publicClient: reader,
    });
    expect(ok.valid).toBe(true);
    expect(ok.anchoredAt).toBe(1_760_000_100);
    expect(capturedCalls).toEqual([
      {
        functionName: "disclosureRootAnchoredAt",
        args: [ANCHORER_A, fixture.receipt.anchorRoot],
      },
    ]);

    capturedCalls.length = 0;
    const { anchorer: _droppedAnchorer, ...withoutAnchorer } = fixture.receipt;
    const missingWithWhitelist = await verifyDisclosureReceiptInclusion(withoutAnchorer, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_A],
      publicClient: reader,
    });
    expect(missingWithWhitelist.valid).toBe(false);
    expect(missingWithWhitelist.errors).toContain("disclosure_receipt_missing_anchorer");
    expect(capturedCalls).toHaveLength(0);

    const missingWithoutWhitelist = await verifyDisclosureReceiptInclusion(withoutAnchorer, {
      anchorAddress: ANCHOR_ADDRESS,
      publicClient: reader,
    });
    expect(missingWithoutWhitelist.valid).toBe(false);
    expect(missingWithoutWhitelist.errors).toContain("disclosure_receipt_missing_anchorer");
    expect(capturedCalls).toHaveLength(0);

    const untrustedAnchorer = await verifyDisclosureReceiptInclusion(fixture.receipt, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_B],
      publicClient: reader,
    });
    expect(untrustedAnchorer.valid).toBe(false);
    expect(untrustedAnchorer.errors).toContain("disclosure_receipt_untrusted_anchorer");
    expect(capturedCalls).toHaveLength(0);

    const {
      anchorRoot: _r,
      anchorTxHash: _t,
      merkleProof: _m,
      anchorer: _a,
      ...unanchored
    } = fixture.receipt;
    const unanchoredRejected = await verifyDisclosureReceiptInclusion(unanchored, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_A],
      publicClient: reader,
    });
    expect(unanchoredRejected.valid).toBe(false);
    expect(unanchoredRejected.errors).toContain("disclosure_receipt_unanchored");

    const unanchoredAllowed = await verifyDisclosureReceiptInclusion(unanchored, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_A],
      publicClient: reader,
      allowUnanchored: true,
    });
    expect(unanchoredAllowed.valid).toBe(true);

    const unexpectedAnchorer = await verifyDisclosureReceiptInclusion(
      { ...unanchored, anchorer: ANCHORER_A },
      { allowUnanchored: true },
    );
    expect(unexpectedAnchorer.valid).toBe(false);
    expect(unexpectedAnchorer.errors).toContain("disclosure_receipt_unexpected_anchorer");

    const badAnchorRoot = await verifyDisclosureReceiptInclusion(
      { ...fixture.receipt, anchorRoot: ZERO_BYTES32 },
      {
        anchorAddress: ANCHOR_ADDRESS,
        expectedAnchorers: [ANCHORER_A],
        publicClient: reader,
      },
    );
    expect(badAnchorRoot.valid).toBe(false);
    expect(badAnchorRoot.errors).toContain("disclosure_receipt_anchor_root_invalid");
    expect(capturedCalls).toHaveLength(0);
  });
});

describe("compliance proof pack: multi-store receipts, KYZ, anti-poisoning CA PKI, and historical asOf", () => {
  it("verifies multi-store proof pack offline (chainFactsVerified=false) and with multi-anchorer Light-RPC", async () => {
    const base = await buildSignedFixture();
    const receiptB = await signDisclosureReceipt({
      viewerAcct: base.viewerAcct,
      viewerSid: base.viewerSid,
      targetSid: base.sid,
      planId: base.planId,
      orderId: base.orderId,
      nonce: b32("56"),
      salt: b32("67"),
      disclosedHash: computeCanonicalPayloadHash({ supplier: base.sid, store: "B" }),
      disclosedSids: [base.sid],
      anchorer: ANCHORER_B,
    });
    const multiStorePack: StoreComplianceProofPack = {
      ...base.pack,
      disclosureReceipts: [base.receipt, receiptB],
    };

    const offline = await verifyComplianceProofPack(multiStorePack);
    expect(offline.valid).toBe(true);
    expect(offline.errors).toEqual([]);
    expect(offline.chainFactsVerified).toBe(false);
    expect(offline.untrustedParticipantSids).toEqual([]);
    expect(offline.untrustedPlanIds).toEqual([]);
    expect(offline.disclosureReceiptAnchoredAtById).toEqual({});

    const anchorCalls: Array<{ anchorer: unknown; root: unknown }> = [];
    const light = await verifyComplianceProofPack(multiStorePack, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_A, ANCHORER_B],
      trustedCaAddresses: [base.registrarAcct.address, base.attesterAcct.address],
      publicClient: {
        readContract: async ({ functionName, args }) => {
          if (functionName === "disclosureRootAnchoredAt") {
            anchorCalls.push({ anchorer: args[0], root: args[1] });
            return args[0] === ANCHORER_A ? 1_760_000_100n : 1_760_000_200n;
          }
          return 0n;
        },
      },
    });
    expect(light.valid).toBe(true);
    expect(light.chainFactsVerified).toBe(false);
    expect(anchorCalls).toHaveLength(2);
    expect(light.disclosureReceiptAnchoredAtById).toEqual({
      [base.receipt.receiptId]: 1_760_000_100,
      [receiptB.receiptId]: 1_760_000_200,
    });

    const tamperedPackHash = await verifyComplianceProofPack({
      ...multiStorePack,
      packHash: b32("dead"),
    });
    expect(tamperedPackHash.valid).toBe(false);
    expect(tamperedPackHash.errors).toContain("proof_pack_hash_mismatch");

    const wrongChainReceipt = await verifyComplianceProofPack({
      ...multiStorePack,
      disclosureReceipts: [{ ...base.receipt, chainId: CHAIN_ID + 1 }],
    });
    expect(wrongChainReceipt.valid).toBe(false);
    expect(wrongChainReceipt.errors).toContain("disclosure_receipt_chain_id_mismatch");

    const wrongScopeReceipt = await verifyComplianceProofPack({
      ...multiStorePack,
      disclosureReceipts: [{ ...base.receipt, scope: "disclosure_receipts" }],
    });
    expect(wrongScopeReceipt.valid).toBe(false);
    expect(wrongScopeReceipt.errors).toContain("disclosure_receipt_scope_mismatch");

    const wrongOrderReceipt = await verifyComplianceProofPack({
      ...multiStorePack,
      disclosureReceipts: [{ ...base.receipt, orderId: b32("9999") }],
    });
    expect(wrongOrderReceipt.valid).toBe(false);
    expect(wrongOrderReceipt.errors).toContain("disclosure_receipt_order_context_mismatch");

    const missingPlanBody = { ...base.packBody, plans: [] };
    const missingPlanPack: StoreComplianceProofPack = {
      ...missingPlanBody,
      packHash: computeCanonicalPayloadHash(missingPlanBody),
      disclosureReceipts: [],
    };
    const omittedPlanCheck = await verifyComplianceProofPack(missingPlanPack, {
      trustedCaAddresses: [base.registrarAcct.address, base.attesterAcct.address],
    });
    expect(omittedPlanCheck.valid).toBe(false);
    expect(omittedPlanCheck.untrustedPlanIds).toEqual([base.planId]);
    expect(omittedPlanCheck.errors).toContain(`plan_no_trusted_kyz:${base.planId}`);
  });

  it("resists garbage CA poisoning while rejecting forged signatures or subjects without trusted KYB/KYZ", async () => {
    const garbageCa = privateKeyToAccount(generatePrivateKey());
    const sid = b32("11");
    const planId = b32("31");
    const planHash = b32("3a");

    const garbageExpiredKyb = await signKybAttestation({
      sid,
      signer: garbageCa,
      attestedAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2020-01-02T00:00:00.000Z",
    });
    const garbageValidKyz = await signZhixuAttestation({
      planId,
      planHash,
      signer: garbageCa,
      descriptorHash: b32("55"),
    });

    const poisonedFixture = await buildSignedFixture({
      extraKybs: [garbageExpiredKyb],
      extraKyzs: [garbageValidKyz],
    });

    const trustedResult = await verifyComplianceProofPack(poisonedFixture.pack, {
      trustedCaAddresses: [
        poisonedFixture.registrarAcct.address,
        poisonedFixture.attesterAcct.address,
      ],
    });
    expect(trustedResult.valid).toBe(true);
    expect(trustedResult.errors).toEqual([]);
    expect(trustedResult.untrustedParticipantSids).toEqual([]);
    expect(trustedResult.untrustedPlanIds).toEqual([]);

    const forgedGarbageKyb = {
      ...garbageExpiredKyb,
      level: "tampered-level",
    };
    const forgedFixture = await buildSignedFixture({
      extraKybs: [forgedGarbageKyb],
    });
    const forgedResult = await verifyComplianceProofPack(forgedFixture.pack, {
      trustedCaAddresses: [
        forgedFixture.registrarAcct.address,
        forgedFixture.attesterAcct.address,
      ],
    });
    expect(forgedResult.valid).toBe(false);
    expect(forgedResult.errors).toContain(`kyb_signature_invalid:${sid}:1`);

    const unrelatedCa = privateKeyToAccount(generatePrivateKey());
    const missingTrusted = await verifyComplianceProofPack(poisonedFixture.pack, {
      trustedCaAddresses: [unrelatedCa.address],
    });
    expect(missingTrusted.valid).toBe(false);
    expect(missingTrusted.untrustedParticipantSids).toEqual([sid]);
    expect(missingTrusted.untrustedPlanIds).toEqual([planId]);
    expect(missingTrusted.errors).toContain(`participant_no_trusted_kyb:${sid}`);
    expect(missingTrusted.errors).toContain(`plan_no_trusted_kyz:${planId}`);
  });

  it("evaluates historical asOf from order blockTimestamp and explicit asOf override for revocations and expiry", async () => {
    const fixture = await buildSignedFixture();
    const postTradeRevokedAt = ORDER_TIMESTAMP_SEC + 86_400;

    const anchorReader: ComplianceAnchorReader = {
      readContract: async ({ functionName }) => {
        if (functionName === "disclosureRootAnchoredAt") {
          return BigInt(ORDER_TIMESTAMP_SEC + 60);
        }
        return BigInt(postTradeRevokedAt);
      },
    };

    const historicalOk = await verifyComplianceProofPack(fixture.pack, {
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_A],
      trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
      publicClient: anchorReader,
    });
    expect(historicalOk.valid).toBe(true);
    expect(historicalOk.onChainRevokedUids).toContain(fixture.attestationUid);
    expect(historicalOk.onChainRevokedUids).toContain(fixture.kyzUid);

    const postRevocationAudit = await verifyComplianceProofPack(fixture.pack, {
      asOf: postTradeRevokedAt,
      anchorAddress: ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_A],
      trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
      publicClient: anchorReader,
    });
    expect(postRevocationAudit.valid).toBe(false);
    expect(postRevocationAudit.errors).toContain(`kyb_revoked_onchain:${fixture.attestationUid}`);
    expect(postRevocationAudit.errors).toContain(`participant_no_trusted_kyb:${fixture.sid}`);
    expect(postRevocationAudit.errors).toContain(`plan_no_trusted_kyz:${fixture.planId}`);

    const wrongDescriptorSigner = privateKeyToAccount(generatePrivateKey());
    const badDescriptorFixture = await buildSignedFixture({
      descriptorSignerAcct: wrongDescriptorSigner,
    });
    const badDescriptorRes = await verifyComplianceProofPack(badDescriptorFixture.pack);
    expect(badDescriptorRes.valid).toBe(false);
    expect(badDescriptorRes.errors).toContain(
      `plan_descriptor_publisher_mismatch:${badDescriptorFixture.planId}`,
    );
  });
});

describe("compliance proof pack: Light-RPC Multicall3 chain fact verification", () => {
  it("verifies all chain facts via Multicall3 (auto-resolving identityRegistry) and via concurrent readContract fallback", async () => {
    const fixture = await buildSignedFixture({ includeDockLink: true });

    const { reader: multicallReader, multicallBatches, readContractFunctions } =
      createMatchingChainFactsReader(fixture, { useMulticall: true });
    const okMulticall = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: multicallReader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(okMulticall.valid).toBe(true);
    expect(okMulticall.errors).toEqual([]);
    expect(okMulticall.chainFactsVerified).toBe(true);
    expect(readContractFunctions).toEqual(["identityRegistry"]);
    expect(multicallBatches).toHaveLength(1);

    const { reader: fallbackReader, readContractFunctions: fallbackFns } =
      createMatchingChainFactsReader(fixture, { useMulticall: false });
    const okFallback = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: fallbackReader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(okFallback.valid).toBe(true);
    expect(okFallback.chainFactsVerified).toBe(true);
    expect(fallbackFns).toContain("accountOf");
    expect(fallbackFns).toContain("orderExists");
    expect(fallbackFns).toContain("getSignal");
    expect(fallbackFns).toContain("getStageFile");
    expect(fallbackFns).toContain("getLink");
  });

  it("blocks grafted fake orders, fake signals, fake stage files, fake SID bindings, fake plans, and missing dockControllerAddress", async () => {
    const fixture = await buildSignedFixture({ includeDockLink: true });

    const fakeOrder = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: { orderExists: false },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(fakeOrder.valid).toBe(false);
    expect(fakeOrder.chainFactsVerified).toBe(false);
    expect(fakeOrder.errors).toContain(
      `chain_order_not_found:${fixture.planId}:${fixture.orderId}`,
    );

    const fakeSidBinding = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: { accountOf: ZERO_ADDRESS },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(fakeSidBinding.valid).toBe(false);
    expect(fakeSidBinding.chainFactsVerified).toBe(false);
    expect(fakeSidBinding.errors).toContain(`chain_participant_account_mismatch:${fixture.sid}`);

    const fakeSignalPayload = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: {
            signal: [
              true,
              b32("dead"),
              b32("aa"),
              BigInt(ORDER_TIMESTAMP_SEC),
              fixture.supplierAcct.address.toLowerCase() as Address,
            ],
          },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(fakeSignalPayload.valid).toBe(false);
    expect(fakeSignalPayload.chainFactsVerified).toBe(false);
    expect(fakeSignalPayload.errors).toContain(
      `chain_signal_payload_hash_mismatch:${fixture.orderId}:${fixture.sourceId}:${fixture.signalId}`,
    );

    const fakeStageFile = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: { stageFile: [true, b32("beef")] },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(fakeStageFile.valid).toBe(false);
    expect(fakeStageFile.chainFactsVerified).toBe(false);
    expect(fakeStageFile.errors).toContain(
      `chain_stage_file_payload_mismatch:${fixture.orderId}:${fixture.stageId}:${fixture.fileKey}`,
    );

    const fakePlan = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: { planHash: b32("cafe"), planPublisher: ANCHORER_B },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(fakePlan.valid).toBe(false);
    expect(fakePlan.chainFactsVerified).toBe(false);
    expect(fakePlan.errors).toContain(`chain_plan_hash_mismatch:${fixture.planId}`);
    expect(fakePlan.errors).toContain(`chain_plan_publisher_mismatch:${fixture.planId}`);
    expect(fakePlan.errors).toContain(
      `chain_order_plan_hash_mismatch:${fixture.planId}:${fixture.orderId}`,
    );

    const fakeDockLink = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: {
            dockLink: {
              dkid: b32("ffff"),
              fromPlanId: fixture.dockLink.fromPlanId,
              fromOrderId: fixture.dockLink.fromOrderId,
              toPlanId: fixture.dockLink.toPlanId,
              toOrderId: fixture.dockLink.toOrderId,
              toStageId: fixture.dockLink.toStageId,
              toConsent: fixture.dockLink.toConsent,
              boundAt: BigInt(ORDER_TIMESTAMP_SEC),
              exists: true,
            },
          },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(fakeDockLink.valid).toBe(false);
    expect(fakeDockLink.chainFactsVerified).toBe(false);
    expect(fakeDockLink.errors).toContain(`chain_dock_link_mismatch:${fixture.dockLink.linkId}`);

    const missingDockController = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
      },
    });
    expect(missingDockController.valid).toBe(false);
    expect(missingDockController.chainFactsVerified).toBe(false);
    expect(missingDockController.errors).toContain("chain_verification_missing_dock_controller");
  });
});

describe("zhixu descriptor & attestation offline/light-RPC verifiers", () => {
  it("verifies descriptor document bytes against expectedDescriptorHash via contract single source", () => {
    const stageId = onchainStageId("exec.main");
    const signalId = onchainSignalId("exec.main.done");
    const raw = JSON.stringify({
      schemaVersion: ZHIXU_DESCRIPTOR_SCHEMA_VERSION,
      displayName: { default: "Standard Dispatch" },
      stages: {
        [stageId]: {
          stageIdentifier: "exec.main",
          label: { default: "Execution" },
        },
      },
      signals: {
        [signalId]: {
          stageIdentifier: "exec.main",
          signalName: "done",
          label: { default: "Done" },
        },
      },
    });
    const expectedHash = computeZhixuDescriptorHash(raw);

    const ok = verifyZhixuDescriptorDocument(raw, expectedHash);
    expect(ok.valid).toBe(true);
    expect(ok.computedHash).toBe(expectedHash);
    expect(ok.document?.displayName.default).toBe("Standard Dispatch");

    const mismatch = verifyZhixuDescriptorDocument(raw, b32("dead"));
    expect(mismatch.valid).toBe(false);
    expect(mismatch.errors).toContain("descriptor_hash_mismatch");
  });

  it("verifies zhixu attestation UID, descriptorHash binding, CA trust, asOf validity, and historical revocation", async () => {
    const attesterAcct = privateKeyToAccount(generatePrivateKey());
    const otherAcct = privateKeyToAccount(generatePrivateKey());
    const planId = b32("31");
    const planHash = b32("32");
    const descriptorHash = b32("55");

    const att = await signZhixuAttestation({
      planId,
      planHash,
      signer: attesterAcct,
      descriptorHash,
      expiresAt: EXPIRES_AT_ISO,
    });

    const okTrusted = await verifyZhixuAttestation(
      {
        chainId: CHAIN_ID,
        planId,
        planHash,
        attestation: att,
        currentDescriptorHash: `0x${descriptorHash.slice(2).toUpperCase()}` as Hex,
      },
      { trustedCaAddresses: [attesterAcct.address], asOf: ORDER_TIMESTAMP_SEC },
    );
    expect(okTrusted.valid).toBe(true);
    expect(okTrusted.expectedUid).toBe(att.attestationUid);
    expect(okTrusted.trusted).toBe(true);

    const untrustedStillValid = await verifyZhixuAttestation(
      { chainId: CHAIN_ID, planId, planHash, attestation: att },
      { trustedCaAddresses: [otherAcct.address], asOf: ORDER_TIMESTAMP_SEC },
    );
    expect(untrustedStillValid.valid).toBe(true);
    expect(untrustedStillValid.trusted).toBe(false);

    const trustedMissingAsOf = await verifyZhixuAttestation(
      { chainId: CHAIN_ID, planId, planHash, attestation: att },
      { trustedCaAddresses: [attesterAcct.address] },
    );
    expect(trustedMissingAsOf.valid).toBe(false);
    expect(trustedMissingAsOf.errors).toContain("as_of_required_for_expiring_attestation");

    const expired = await verifyZhixuAttestation(
      { chainId: CHAIN_ID, planId, planHash, attestation: att },
      { asOf: EXPIRES_AT_SEC },
    );
    expect(expired.valid).toBe(false);
    expect(expired.errors).toContain("zhixu_attestation_expired");

    const notYetEffective = await verifyZhixuAttestation(
      { chainId: CHAIN_ID, planId, planHash, attestation: att },
      { asOf: ATTESTED_AT_SEC - 10 },
    );
    expect(notYetEffective.valid).toBe(false);
    expect(notYetEffective.errors).toContain("zhixu_attestation_not_yet_effective");

    const revokedAtSec = ORDER_TIMESTAMP_SEC + 5_000;
    const beforeRevoke = await verifyZhixuAttestation(
      { chainId: CHAIN_ID, planId, planHash, attestation: att },
      {
        asOf: ORDER_TIMESTAMP_SEC,
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: { readContract: async () => BigInt(revokedAtSec) },
      },
    );
    expect(beforeRevoke.valid).toBe(true);
    expect(beforeRevoke.onChainRevokedAt).toBe(revokedAtSec);

    const afterRevoke = await verifyZhixuAttestation(
      { chainId: CHAIN_ID, planId, planHash, attestation: att },
      {
        asOf: revokedAtSec,
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: { readContract: async () => BigInt(revokedAtSec) },
      },
    );
    expect(afterRevoke.valid).toBe(false);
    expect(afterRevoke.errors).toContain("zhixu_attestation_revoked_onchain");
    expect(afterRevoke.onChainRevokedAt).toBe(revokedAtSec);

    const descriptorMismatch = await verifyZhixuAttestation({
      chainId: CHAIN_ID,
      planId,
      planHash,
      attestation: att,
      currentDescriptorHash: b32("9999"),
    });
    expect(descriptorMismatch.valid).toBe(false);
    expect(descriptorMismatch.errors).toContain("zhixu_attestation_descriptor_hash_mismatch");

    const contractSig = ("0x" + "cd".repeat(96)) as Hex;
    const contractAtt = await signZhixuAttestation({
      planId,
      planHash,
      signer: attesterAcct,
      signatureOverride: contractSig,
    });
    const offlineContract = await verifyZhixuAttestation({
      chainId: CHAIN_ID,
      planId,
      planHash,
      attestation: contractAtt,
    });
    expect(offlineContract.valid).toBe(false);
    expect(offlineContract.errors).toContain("zhixu_attestation_eip1271_rpc_required");

    const rpcContractOk = await verifyZhixuAttestation(
      { chainId: CHAIN_ID, planId, planHash, attestation: contractAtt },
      {
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: {
          getCode: async () => "0x60016001" as Hex,
          readContract: async ({ functionName }) =>
            functionName === "isValidSignature" ? "0x1626ba7e" : 0n,
        },
      },
    );
    expect(rpcContractOk.valid).toBe(true);
  });
});

describe("compliance proof pack: structural closure, authoritative chain bindings, anti-rollback, revocation superseding, and positive trust output", () => {
  it("rejects empty participants, empty/duplicate orders, orphan fingerprints/roles, unfinalized plans, and grafted GoodCorp while allowing StagePatch historical submitters", async () => {
    const fixture = await buildSignedFixture();
    const rebuildPack = (
      bodyOverrides: Partial<Omit<StoreComplianceProofPack, "packHash" | "disclosureReceipts">>,
    ): StoreComplianceProofPack => {
      const body: Omit<StoreComplianceProofPack, "packHash" | "disclosureReceipts"> = {
        ...fixture.packBody,
        ...bodyOverrides,
      };
      return {
        ...body,
        packHash: computeCanonicalPayloadHash(body),
        disclosureReceipts: [],
      };
    };

    const emptyParticipants = await verifyComplianceProofPack(
      rebuildPack({ participants: [] }),
      { trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address] },
    );
    expect(emptyParticipants.valid).toBe(false);
    expect(emptyParticipants.errors).toContain("pack_missing_participants");
    expect(emptyParticipants.errors).toContain(
      `milestone_submitter_not_in_participants:${fixture.planId}:${fixture.orderId}:${fixture.stageId}`,
    );

    const emptyOrders = await verifyComplianceProofPack(rebuildPack({ orders: [] }));
    expect(emptyOrders.valid).toBe(false);
    expect(emptyOrders.errors).toContain("pack_missing_root_order");
    expect(emptyOrders.errors).toContain(
      `pack_orphan_document_fingerprint:${fixture.planId}:${fixture.orderId}`,
    );
    expect(emptyOrders.errors).toContain(
      `pack_orphan_participant_role:${fixture.sid}:${fixture.planId}:${fixture.orderId}`,
    );

    const dupRootOrders = await verifyComplianceProofPack(
      rebuildPack({
        orders: [fixture.packBody.orders[0]!, fixture.packBody.orders[0]!],
      }),
    );
    expect(dupRootOrders.valid).toBe(false);
    expect(dupRootOrders.errors).toContain("pack_duplicate_root_order");

    const orphanFp = await verifyComplianceProofPack(
      rebuildPack({
        documentFingerprints: [
          ...fixture.packBody.documentFingerprints,
          {
            ...fixture.packBody.documentFingerprints[0]!,
            orderId: b32("9999"),
            fileKey: "ghost.pdf",
          },
        ],
      }),
    );
    expect(orphanFp.valid).toBe(false);
    expect(orphanFp.errors).toContain(
      `pack_orphan_document_fingerprint:${fixture.planId}:${b32("9999")}`,
    );

    const missingPlanOffline = await verifyComplianceProofPack(rebuildPack({ plans: [] }));
    expect(missingPlanOffline.valid).toBe(false);
    expect(missingPlanOffline.errors).toContain(`pack_missing_plan:${fixture.planId}`);

    const unfinalizedPlan = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: { planFinalized: false },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
      },
    });
    expect(unfinalizedPlan.valid).toBe(false);
    expect(unfinalizedPlan.chainFactsVerified).toBe(false);
    expect(unfinalizedPlan.errors).toContain(`chain_plan_not_finalized:${fixture.planId}`);

    const goodCorpAcct = privateKeyToAccount(generatePrivateKey());
    const goodCorpSid = b32("600d");
    const goodCorpKyb = await signKybAttestation({
      sid: goodCorpSid,
      signer: fixture.registrarAcct,
      expiresAt: EXPIRES_AT_ISO,
    });
    const graftedPack = rebuildPack({
      participants: [
        ...fixture.packBody.participants,
        {
          sid: goodCorpSid,
          account: goodCorpAcct.address.toLowerCase() as Address,
          onChainStatus: "active",
          roles: [{ planId: fixture.planId, orderId: fixture.orderId, stageId: fixture.stageId }],
          kybAttestations: [goodCorpKyb],
        },
      ],
    });
    const graftedResult = await verifyComplianceProofPack(graftedPack, {
      trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: {
            accountOf: (sid) =>
              sid.toLowerCase() === goodCorpSid
                ? (goodCorpAcct.address.toLowerCase() as Address)
                : (fixture.supplierAcct.address.toLowerCase() as Address),
            effectiveStageSupplier: fixture.sid,
          },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
      },
    });
    expect(graftedResult.valid).toBe(false);
    expect(graftedResult.errors).toContain(
      `chain_participant_role_mismatch:${goodCorpSid}:${fixture.planId}:${fixture.orderId}:${fixture.stageId}`,
    );

    const orphanGoodCorpPack = rebuildPack({
      participants: [
        ...fixture.packBody.participants,
        {
          sid: goodCorpSid,
          account: goodCorpAcct.address.toLowerCase() as Address,
          onChainStatus: "active",
          roles: [],
          kybAttestations: [goodCorpKyb],
        },
      ],
    });
    const orphanGoodCorpRes = await verifyComplianceProofPack(orphanGoodCorpPack);
    expect(orphanGoodCorpRes.valid).toBe(false);
    expect(orphanGoodCorpRes.errors).toContain(`pack_orphan_participant:${goodCorpSid}`);

    const replacementAcct = privateKeyToAccount(generatePrivateKey());
    const replacementSid = b32("7777");
    const replacementKyb = await signKybAttestation({
      sid: replacementSid,
      signer: fixture.registrarAcct,
      expiresAt: EXPIRES_AT_ISO,
    });
    const stagePatchedPack = rebuildPack({
      participants: [
        ...fixture.packBody.participants,
        {
          sid: replacementSid,
          account: replacementAcct.address.toLowerCase() as Address,
          onChainStatus: "active",
          roles: [{ planId: fixture.planId, orderId: fixture.orderId, stageId: fixture.stageId }],
          kybAttestations: [replacementKyb],
        },
      ],
    });
    const stagePatchedResult = await verifyComplianceProofPack(stagePatchedPack, {
      trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: {
            accountOf: (sid) =>
              sid.toLowerCase() === replacementSid
                ? (replacementAcct.address.toLowerCase() as Address)
                : (fixture.supplierAcct.address.toLowerCase() as Address),
            effectiveStageSupplier: replacementSid,
          },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
      },
    });
    expect(stagePatchedResult.valid).toBe(true);
    expect(stagePatchedResult.chainFactsVerified).toBe(true);

    const dockMilestonePack = rebuildPack({
      orders: [
        {
          ...fixture.packBody.orders[0]!,
          milestones: [
            {
              ...fixture.packBody.orders[0]!.milestones[0]!,
              submitter: DOCK_CONTROLLER_ADDRESS,
            },
          ],
        },
      ],
    });
    const dockMilestoneAllowed = await verifyComplianceProofPack(dockMilestonePack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: {
            signal: [
              true,
              fixture.signalPayloadHash,
              b32("aa"),
              BigInt(ORDER_TIMESTAMP_SEC),
              DOCK_CONTROLLER_ADDRESS,
            ],
          },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(dockMilestoneAllowed.valid).toBe(true);
  });

  it("blocks registeredAt rollback, signal submittedAt tampering, and timestamp stripping bypasses", async () => {
    const fixture = await buildSignedFixture();
    const rebuildPack = (
      orders: StoreComplianceProofPack["orders"],
    ): StoreComplianceProofPack => {
      const body = { ...fixture.packBody, orders };
      return {
        ...body,
        packHash: computeCanonicalPayloadHash(body),
        disclosureReceipts: [],
      };
    };

    const rolledBackRegisteredWithLateMilestone = rebuildPack([
      {
        ...fixture.packBody.orders[0]!,
        registeredAt: provenanceAt(40, ORDER_TIMESTAMP_SEC),
        milestones: [
          {
            ...fixture.packBody.orders[0]!.milestones[0]!,
            provenance: provenanceAt(41, EXPIRES_AT_SEC + 60),
          },
        ],
      },
    ]);
    const offlineRollback = await verifyComplianceProofPack(
      rolledBackRegisteredWithLateMilestone,
      { trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address] },
    );
    expect(offlineRollback.valid).toBe(false);
    expect(offlineRollback.errors).toContain(`participant_no_trusted_kyb:${fixture.sid}`);
    expect(offlineRollback.errors).toContain(`plan_no_trusted_kyz:${fixture.planId}`);

    const tamperedSignalTs = await verifyComplianceProofPack(fixture.pack, {
      trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: {
            signal: [
              true,
              fixture.signalPayloadHash,
              b32("aa"),
              BigInt(EXPIRES_AT_SEC + 120),
              fixture.supplierAcct.address.toLowerCase() as Address,
            ],
          },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
      },
    });
    expect(tamperedSignalTs.valid).toBe(false);
    expect(tamperedSignalTs.errors).toContain(
      `chain_signal_timestamp_mismatch:${fixture.planId}:${fixture.orderId}:${fixture.stageId}`,
    );
    expect(tamperedSignalTs.errors).toContain(`participant_no_trusted_kyb:${fixture.sid}`);
    expect(tamperedSignalTs.errors).toContain(`plan_no_trusted_kyz:${fixture.planId}`);

    const omittedMilestoneTsPack = rebuildPack([
      {
        ...fixture.packBody.orders[0]!,
        registeredAt: provenanceAt(40, ORDER_TIMESTAMP_SEC),
        milestones: [
          {
            ...fixture.packBody.orders[0]!.milestones[0]!,
            provenance: provenanceAt(41),
          },
        ],
      },
    ]);
    const onChainSubmittedAtOverridesRollback = await verifyComplianceProofPack(
      omittedMilestoneTsPack,
      {
        trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
        chainVerification: {
          publicClient: createMatchingChainFactsReader(fixture, {
            overrides: {
              signal: [
                true,
                fixture.signalPayloadHash,
                b32("aa"),
                BigInt(EXPIRES_AT_SEC + 120),
                fixture.supplierAcct.address.toLowerCase() as Address,
              ],
            },
          }).reader,
          stateMachineAddress: STATE_MACHINE_ADDRESS,
          identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        },
      },
    );
    expect(onChainSubmittedAtOverridesRollback.valid).toBe(false);
    expect(onChainSubmittedAtOverridesRollback.errors).toContain(
      `participant_no_trusted_kyb:${fixture.sid}`,
    );
    expect(onChainSubmittedAtOverridesRollback.errors).toContain(
      `plan_no_trusted_kyz:${fixture.planId}`,
    );

    const strippedTimestampsPack = rebuildPack([
      {
        ...fixture.packBody.orders[0]!,
        registeredAt: provenanceAt(40),
        milestones: [
          {
            ...fixture.packBody.orders[0]!.milestones[0]!,
            provenance: provenanceAt(41),
          },
        ],
      },
    ]);
    const strippedTrusted = await verifyComplianceProofPack(strippedTimestampsPack, {
      trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
    });
    expect(strippedTrusted.valid).toBe(false);
    expect(strippedTrusted.errors).toContain("as_of_required_for_expiring_attestation");
    expect(strippedTrusted.errors).toContain(`participant_no_trusted_kyb:${fixture.sid}`);
    expect(strippedTrusted.errors).toContain(`plan_no_trusted_kyz:${fixture.planId}`);

    const strippedNoWhitelist = await verifyComplianceProofPack(strippedTimestampsPack);
    expect(strippedNoWhitelist.valid).toBe(false);
    expect(strippedNoWhitelist.errors).toContain("as_of_required_for_expiring_attestation");
  });

  it("supersedes same-CA v1 attestations on signed v2 revocation (KYB & KYZ) even when v2 expiresAt passed or onChainRevokedAt is also present", async () => {
    const base = await buildSignedFixture();
    const expiredRevocationIso = new Date((ORDER_TIMESTAMP_SEC - 60) * 1000).toISOString();
    const revocationEffectiveIso = new Date((ORDER_TIMESTAMP_SEC - 120) * 1000).toISOString();

    const kybV2RevokedExpired = await signKybAttestation({
      sid: base.sid,
      signer: base.registrarAcct,
      version: 2,
      signedStatus: "revoked",
      wireStatus: "revoked",
      attestedAt: revocationEffectiveIso,
      expiresAt: expiredRevocationIso,
      onChainRevokedAt: String(ORDER_TIMESTAMP_SEC - 100),
      proofHash: b32("45"),
    });
    const kyzV2RevokedExpired = await signZhixuAttestation({
      planId: base.planId,
      planHash: base.planHash,
      signer: base.attesterAcct,
      descriptorHash: base.descriptorHash,
      version: 2,
      signedStatus: "revoked",
      wireStatus: "revoked",
      attestedAt: revocationEffectiveIso,
      expiresAt: expiredRevocationIso,
      proofHash: b32("56"),
    });

    const supersededBody = {
      ...base.packBody,
      plans: [
        {
          ...base.packBody.plans[0]!,
          attestations: [base.kyzEntry, kyzV2RevokedExpired],
        },
      ],
      participants: [
        {
          ...base.packBody.participants[0]!,
          kybAttestations: [base.kybEntry, kybV2RevokedExpired],
        },
      ],
    };
    const supersededPack: StoreComplianceProofPack = {
      ...supersededBody,
      packHash: computeCanonicalPayloadHash(supersededBody),
      disclosureReceipts: [],
    };

    const res = await verifyComplianceProofPack(supersededPack, {
      trustedCaAddresses: [base.registrarAcct.address, base.attesterAcct.address],
    });
    expect(res.valid).toBe(false);
    expect(res.trustedCaChecked).toBe(true);
    expect(res.trustedParticipantSids).toEqual([]);
    expect(res.trustedPlanIds).toEqual([]);
    expect(res.untrustedParticipantSids).toEqual([base.sid]);
    expect(res.untrustedPlanIds).toEqual([base.planId]);
    expect(res.errors).toContain(`participant_no_trusted_kyb:${base.sid}`);
    expect(res.errors).toContain(`plan_no_trusted_kyz:${base.planId}`);

    const historicalBeforeRevocation = await verifyComplianceProofPack(supersededPack, {
      trustedCaAddresses: [base.registrarAcct.address, base.attesterAcct.address],
      asOf: ORDER_TIMESTAMP_SEC - 180,
    });
    expect(historicalBeforeRevocation.valid).toBe(true);
    expect(historicalBeforeRevocation.trustedParticipantSids).toEqual([base.sid]);
    expect(historicalBeforeRevocation.trustedPlanIds).toEqual([base.planId]);
  });

  it("isolates untrusted CA bad dates, old descriptorHash, and EIP-1271 sigs plus trusted CA historical descriptorHash KYZ without poisoning valid packs", async () => {
    const untrustedCa = privateKeyToAccount(generatePrivateKey());
    const contractSig = ("0x" + "ef".repeat(96)) as Hex;
    const base = await buildSignedFixture();

    const untrustedBadDateKyb = await signKybAttestation({
      sid: base.sid,
      signer: untrustedCa,
      version: 1,
      attestedAt: "2026-02-30T00:00:00Z",
      expiresAt: "not-a-date",
      proofHash: b32("a1"),
    });
    const untrustedContractKyb = await signKybAttestation({
      sid: base.sid,
      signer: untrustedCa,
      version: 2,
      signatureOverride: contractSig,
      proofHash: b32("a2"),
    });
    const untrustedBadKyz = await signZhixuAttestation({
      planId: base.planId,
      planHash: base.planHash,
      signer: untrustedCa,
      descriptorHash: b32("9999"),
      version: 1,
      attestedAt: "2026-02-30T00:00:00Z",
      expiresAt: "not-a-date",
      proofHash: b32("a3"),
    });
    const untrustedContractKyz = await signZhixuAttestation({
      planId: base.planId,
      planHash: base.planHash,
      signer: untrustedCa,
      descriptorHash: base.descriptorHash,
      version: 2,
      signatureOverride: contractSig,
      proofHash: b32("a4"),
    });
    const trustedHistoricalDescriptorKyz = await signZhixuAttestation({
      planId: base.planId,
      planHash: base.planHash,
      signer: base.attesterAcct,
      descriptorHash: b32("54"),
      version: 2,
      expiresAt: EXPIRES_AT_ISO,
      proofHash: b32("a5"),
    });

    const body = {
      ...base.packBody,
      plans: [
        {
          ...base.packBody.plans[0]!,
          attestations: [
            base.kyzEntry,
            untrustedBadKyz,
            untrustedContractKyz,
            trustedHistoricalDescriptorKyz,
          ],
        },
      ],
      participants: [
        {
          ...base.packBody.participants[0]!,
          kybAttestations: [base.kybEntry, untrustedBadDateKyb, untrustedContractKyb],
        },
      ],
    };
    const pack: StoreComplianceProofPack = {
      ...body,
      packHash: computeCanonicalPayloadHash(body),
      disclosureReceipts: [],
    };

    const verified = await verifyComplianceProofPack(pack, {
      trustedCaAddresses: [base.registrarAcct.address, base.attesterAcct.address],
    });
    expect(verified.valid).toBe(true);
    expect(verified.errors).toEqual([]);
    expect(verified.trustedCaChecked).toBe(true);
    expect(verified.trustedPlanIds).toEqual([base.planId]);
    expect(verified.trustedParticipantSids).toEqual([base.sid]);
    expect(verified.untrustedPlanIds).toEqual([]);
    expect(verified.untrustedParticipantSids).toEqual([]);
  });

  it("verifies DockLink toConsent/boundAt, rejects calendar rollover, zero anchorAddress, unrelated wildcard receipts, and exposes positive trust + per-receipt verification maps", async () => {
    const fixture = await buildSignedFixture({ includeDockLink: true });

    const badToConsent = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: {
            dockLink: {
              dkid: fixture.dockLink.dkid,
              fromPlanId: fixture.dockLink.fromPlanId,
              fromOrderId: fixture.dockLink.fromOrderId,
              toPlanId: fixture.dockLink.toPlanId,
              toOrderId: fixture.dockLink.toOrderId,
              toStageId: fixture.dockLink.toStageId,
              toConsent: ANCHORER_B,
              boundAt: BigInt(ORDER_TIMESTAMP_SEC),
              exists: true,
            },
          },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(badToConsent.valid).toBe(false);
    expect(badToConsent.errors).toContain(`chain_dock_link_mismatch:${fixture.dockLink.linkId}`);

    const badBoundAt = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: createMatchingChainFactsReader(fixture, {
          overrides: {
            dockLink: {
              dkid: fixture.dockLink.dkid,
              fromPlanId: fixture.dockLink.fromPlanId,
              fromOrderId: fixture.dockLink.fromOrderId,
              toPlanId: fixture.dockLink.toPlanId,
              toOrderId: fixture.dockLink.toOrderId,
              toStageId: fixture.dockLink.toStageId,
              toConsent: fixture.dockLink.toConsent,
              boundAt: BigInt(ORDER_TIMESTAMP_SEC + 999),
              exists: true,
            },
          },
        }).reader,
        stateMachineAddress: STATE_MACHINE_ADDRESS,
        identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
        dockControllerAddress: DOCK_CONTROLLER_ADDRESS,
      },
    });
    expect(badBoundAt.valid).toBe(false);
    expect(badBoundAt.errors).toContain(`chain_dock_link_mismatch:${fixture.dockLink.linkId}`);

    const rolloverDate = await verifyComplianceProofPack(fixture.pack, {
      asOf: "2026-02-30T00:00:00Z",
    });
    expect(rolloverDate.valid).toBe(false);
    expect(rolloverDate.errors).toContain("invalid_as_of_option");

    let zeroAnchorReadCalled = false;
    const zeroAnchor = await verifyComplianceProofPack(fixture.pack, {
      anchorAddress: ZERO_ADDRESS,
      publicClient: {
        readContract: async () => {
          zeroAnchorReadCalled = true;
          return 0n;
        },
      },
    });
    expect(zeroAnchor.valid).toBe(false);
    expect(zeroAnchor.errors).toContain("invalid_anchor_verification_options");
    expect(zeroAnchorReadCalled).toBe(false);

    const unrelatedWildcardReceipt = await signDisclosureReceipt({
      viewerAcct: fixture.viewerAcct,
      viewerSid: fixture.viewerSid,
      targetSid: b32("dead"),
      planId: ZERO_BYTES32,
      orderId: ZERO_BYTES32,
      nonce: b32("71"),
      salt: b32("72"),
      disclosedHash: computeCanonicalPayloadHash({ unrelated: true }),
      disclosedSids: [b32("dead")],
      anchorer: ANCHORER_A,
    });
    const relatedWildcardReceipt = await signDisclosureReceipt({
      viewerAcct: fixture.viewerAcct,
      viewerSid: fixture.viewerSid,
      targetSid: ZERO_BYTES32,
      planId: ZERO_BYTES32,
      orderId: ZERO_BYTES32,
      nonce: b32("73"),
      salt: b32("74"),
      disclosedHash: computeCanonicalPayloadHash({ participant: fixture.sid }),
      disclosedSids: [fixture.sid],
      anchorer: ANCHORER_A,
    });

    const mixedReceiptsPack: StoreComplianceProofPack = {
      ...fixture.pack,
      disclosureReceipts: [relatedWildcardReceipt, unrelatedWildcardReceipt],
    };
    const mixedRes = await verifyComplianceProofPack(mixedReceiptsPack, {
      trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
      expectedAnchorers: [ANCHORER_A],
      anchorAddress: ANCHOR_ADDRESS,
      publicClient: {
        readContract: async ({ functionName }) =>
          functionName === "disclosureRootAnchoredAt" ? 1_760_000_555n : 0n,
      },
    });
    expect(mixedRes.valid).toBe(false);
    expect(mixedRes.trustedCaChecked).toBe(true);
    expect(mixedRes.trustedPlanIds).toEqual([fixture.planId]);
    expect(mixedRes.trustedParticipantSids).toEqual([fixture.sid]);
    expect(
      mixedRes.disclosureReceiptVerificationsById[relatedWildcardReceipt.receiptId.toLowerCase()],
    ).toEqual({
      valid: true,
      errors: [],
      anchoredAt: 1_760_000_555,
    });
    expect(
      mixedRes.disclosureReceiptVerificationsById[unrelatedWildcardReceipt.receiptId.toLowerCase()]
        ?.valid,
    ).toBe(false);
    expect(
      mixedRes.disclosureReceiptVerificationsById[unrelatedWildcardReceipt.receiptId.toLowerCase()]
        ?.errors,
    ).toContain("disclosure_receipt_order_context_mismatch");

    const noTrustCheck = await verifyComplianceProofPack(fixture.pack);
    expect(noTrustCheck.valid).toBe(true);
    expect(noTrustCheck.trustedCaChecked).toBe(false);
    expect(noTrustCheck.trustedPlanIds).toEqual([]);
    expect(noTrustCheck.trustedParticipantSids).toEqual([]);
    expect(
      noTrustCheck.disclosureReceiptVerificationsById[fixture.receipt.receiptId.toLowerCase()],
    ).toEqual({
      valid: true,
      errors: [],
    });

    const emptyWhitelist = await verifyComplianceProofPack(fixture.pack, {
      trustedCaAddresses: [],
    });
    expect(emptyWhitelist.valid).toBe(false);
    expect(emptyWhitelist.trustedCaChecked).toBe(false);
    expect(emptyWhitelist.trustedPlanIds).toEqual([]);
    expect(emptyWhitelist.trustedParticipantSids).toEqual([]);

    const invalidWhitelist = await verifyComplianceProofPack(fixture.pack, {
      trustedCaAddresses: [ZERO_ADDRESS],
    });
    expect(invalidWhitelist.valid).toBe(false);
    expect(invalidWhitelist.trustedCaChecked).toBe(false);
    expect(invalidWhitelist.trustedPlanIds).toEqual([]);
    expect(invalidWhitelist.trustedParticipantSids).toEqual([]);
    expect(invalidWhitelist.errors).toContain("invalid_trusted_ca_addresses");
  });
});
