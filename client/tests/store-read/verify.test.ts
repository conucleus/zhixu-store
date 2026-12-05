// Offline and light-RPC verification invariants for StoreComplianceProofPack,
// StoreDisclosureReceipt, StoreSupplierProfile, StoreSupplierKybAttestation,
// and StoreZhixuAttestation: canonical packHash, EIP-712/EIP-1271 signatures,
// CA trust whitelists with anti-poisoning verdicts (attestationVerdictsByUid),
// historical asOf & Light-RPC stageSignalState/getSignal timestamp authority,
// Dock graph connectivity + uniqueness closure, Light-RPC chainId binding,
// O(1) per-receipt anchorer & viewerSid checks, and Multicall3 fact checks.

import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  verifyComplianceProofPack,
  verifyDisclosureReceiptInclusion,
  verifyEntityDelegation,
  verifySupplierKybAttestation,
  verifySupplierProfile,
  verifyZhixuAttestation,
  type ChainFactsReader,
  type ChainOrderDockLink,
  type ComplianceAnchorReader,
  type StoreComplianceProofPack,
  type StoreDisclosureReceipt,
  type StoreSupplierKybAttestation,
  type StoreZhixuAttestation,
  type VerifyComplianceOptions,
} from "../../src/store-read/index.js";
import { signEntityDelegation } from "../../src/compliance/index.js";
import { ZERO_ADDRESS, ZERO_BYTES32, hashCanonicalJson } from "../../src/typed-data/index.js";
import {
  ATTESTED_AT_SEC,
  EXPIRES_AT_ISO,
  EXPIRES_AT_SEC,
  ORDER_TIMESTAMP_SEC,
  TEST_ANCHOR_ADDRESS,
  TEST_CHAIN_ID,
  TEST_DOCK_CONTROLLER,
  TEST_IDENTITY_REGISTRY,
  TEST_STATE_MACHINE,
  b32,
  proofAt,
  provenanceAt,
  signDescriptorFixture,
  signDisclosureReceiptFixture,
  signKybFixture,
  signKyzFixture,
  signProfileFixture,
} from "../helpers/fixtures.js";

const ANCHORER_A = "0x0000000000000000000000000000000000000a88" as Address;
const ANCHORER_B = "0x0000000000000000000000000000000000000b77" as Address;

type PackBody = Omit<StoreComplianceProofPack, "packHash" | "disclosureReceipts">;

function rebuildPack(
  baseBody: PackBody,
  overrides: Partial<PackBody> = {},
  disclosureReceipts: readonly StoreDisclosureReceipt[] = [],
): StoreComplianceProofPack {
  const body: PackBody = { ...baseBody, ...overrides };
  return {
    ...body,
    packHash: hashCanonicalJson(body).toLowerCase() as Hex,
    disclosureReceipts,
  };
}

async function buildSignedFixture(overrides?: {
  readonly extraKybs?: readonly StoreSupplierKybAttestation[];
  readonly extraKyzs?: readonly StoreZhixuAttestation[];
  readonly descriptorSignerAcct?: ReturnType<typeof privateKeyToAccount>;
  readonly descriptorHash?: Hex | undefined;
  readonly includeDockLink?: boolean;
}) {
  const supplierAcct = privateKeyToAccount(generatePrivateKey());
  const publisherAcct = privateKeyToAccount(generatePrivateKey());
  const registrarAcct = privateKeyToAccount(generatePrivateKey());
  const attesterAcct = privateKeyToAccount(generatePrivateKey());
  const viewerAcct = privateKeyToAccount(generatePrivateKey());
  const descriptorSigner = overrides?.descriptorSignerAcct ?? publisherAcct;

  const sid = b32("11");
  const viewerSid = b32("22");
  const planId = b32("31");
  const planHash = b32("3a");
  const orderId = b32("32");
  const linkedOrderId = b32("33");
  const stageId = b32("77");
  const sourceId = b32("78");
  const signalId = b32("79");
  const signalPayloadHash = b32("7a");
  const fileKey = "invoice";
  const filePayload = b32("7b");
  const descriptorHash = "descriptorHash" in (overrides ?? {}) ? overrides!.descriptorHash : b32("55");

  const profile = await signProfileFixture({ sid, signer: supplierAcct });
  const kybEntry = await signKybFixture({ sid, signer: registrarAcct, expiresAt: EXPIRES_AT_ISO });
  const descriptor = await signDescriptorFixture({
    planId,
    planHash,
    signer: descriptorSigner,
    descriptorHash,
  });
  const kyzEntry = await signKyzFixture({
    planId,
    planHash,
    signer: attesterAcct,
    descriptorHash: b32("55"),
    expiresAt: EXPIRES_AT_ISO,
  });

  const dockLink: ChainOrderDockLink = {
    linkId: b32("d1"),
    dkid: b32("d2"),
    fromPlanId: planId,
    fromOrderId: orderId,
    toPlanId: planId,
    toOrderId: linkedOrderId,
    toStageId: stageId,
    toConsent: publisherAcct.address.toLowerCase() as Address,
    boundAt: String(ORDER_TIMESTAMP_SEC),
    linkedAt: provenanceAt(41, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
    proof: proofAt(41, "LinkBound", { blockTimestamp: ORDER_TIMESTAMP_SEC }),
  };

  const orders: PackBody["orders"] = [
    {
      planId,
      planHash,
      orderId,
      relationToRoot: "root",
      registeredAt: provenanceAt(40, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
      milestones: [
        {
          sourceId,
          signalId,
          stageId,
          submitter: supplierAcct.address.toLowerCase() as Address,
          payloadHash: signalPayloadHash,
          provenance: provenanceAt(41, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
        },
      ],
    },
    ...(overrides?.includeDockLink
      ? [
          {
            planId,
            planHash,
            orderId: linkedOrderId,
            relationToRoot: "linked" as const,
            registeredAt: provenanceAt(42, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
            milestones: [],
          },
        ]
      : []),
  ];

  const packBody: PackBody = {
    schemaVersion: COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
    generatedAt: "2026-11-26T12:00:00.000Z",
    chainId: TEST_CHAIN_ID,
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
    orders,
    dockLinks: overrides?.includeDockLink ? [dockLink] : [],
    participants: [
      {
        sid,
        account: supplierAcct.address.toLowerCase() as Address,
        onChainStatus: "active",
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
        updatedAt: provenanceAt(42, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
      },
    ],
  };

  const receipt = await signDisclosureReceiptFixture({
    viewerAcct,
    viewerSid,
    targetSid: sid,
    planId,
    orderId,
    nonce: b32("55"),
    salt: b32("66"),
    disclosedSids: [sid],
    anchorer: ANCHORER_A,
  });

  const pack = rebuildPack(packBody, {}, [receipt]);
  return {
    sid,
    viewerSid,
    planId,
    planHash,
    orderId,
    linkedOrderId,
    stageId,
    sourceId,
    signalId,
    signalPayloadHash,
    fileKey,
    filePayload,
    descriptorHash: b32("55"),
    dockLink,
    profile,
    kybEntry,
    kyzEntry,
    attestationUid: kybEntry.attestationUid,
    kyzUid: kyzEntry.attestationUid,
    packBody,
    receipt,
    pack,
    supplierAcct,
    publisherAcct,
    registrarAcct,
    attesterAcct,
    viewerAcct,
  };
}

type Fixture = Awaited<ReturnType<typeof buildSignedFixture>>;

interface ChainOverrides {
  readonly chainId?: number | null;
  readonly identityRegistry?: Address;
  readonly accountOf?: Address | ((sid: Hex) => Address);
  readonly planHash?: Hex;
  readonly planFinalized?: boolean;
  readonly planPublisher?: Address;
  readonly orderExists?: boolean;
  readonly effectiveStageSupplier?: Hex | ((planId: Hex, orderId: Hex, stageId: Hex) => Hex);
  readonly stageSignalState?:
    | readonly [bigint, Address, bigint, boolean]
    | ((planId: Hex, orderId: Hex, stageId: Hex) => readonly [bigint, Address, bigint, boolean]);
  readonly signal?: readonly [boolean, Hex, Hex, bigint, Address];
  readonly stageFile?: readonly [boolean, Hex];
  readonly dockLink?: Partial<{
    readonly dkid: Hex;
    readonly fromPlanId: Hex;
    readonly fromOrderId: Hex;
    readonly toPlanId: Hex;
    readonly toOrderId: Hex;
    readonly toStageId: Hex;
    readonly toConsent: Address;
    readonly boundAt: bigint;
    readonly exists: boolean;
  }>;
}

function createMatchingChainFactsReader(
  fixture: Fixture,
  options?: { readonly useMulticall?: boolean; readonly overrides?: ChainOverrides },
) {
  const multicallBatches: number[] = [];
  const readContractFunctions: string[] = [];
  const ov = options?.overrides;

  const evalCall = (call: { readonly functionName: string; readonly args?: readonly unknown[] }): unknown => {
    switch (call.functionName) {
      case "identityRegistry":
        return ov?.identityRegistry ?? TEST_IDENTITY_REGISTRY;
      case "accountOf": {
        const argSid = (call.args?.[0] as Hex).toLowerCase();
        if (typeof ov?.accountOf === "function") {
          return ov.accountOf(call.args?.[0] as Hex);
        }
        if (ov?.accountOf !== undefined) {
          return ov.accountOf;
        }
        return argSid === fixture.viewerSid.toLowerCase()
          ? (fixture.viewerAcct.address.toLowerCase() as Address)
          : (fixture.supplierAcct.address.toLowerCase() as Address);
      }
      case "planHash":
        return ov?.planHash ?? fixture.planHash;
      case "planFinalized":
        return ov?.planFinalized ?? true;
      case "planPublisher":
        return ov?.planPublisher ?? (fixture.publisherAcct.address.toLowerCase() as Address);
      case "orderExists":
        return ov?.orderExists ?? true;
      case "effectiveStageSupplier":
        return typeof ov?.effectiveStageSupplier === "function"
          ? ov.effectiveStageSupplier(call.args?.[0] as Hex, call.args?.[1] as Hex, call.args?.[2] as Hex)
          : (ov?.effectiveStageSupplier ?? fixture.sid);
      case "stageSignalState":
        return typeof ov?.stageSignalState === "function"
          ? ov.stageSignalState(call.args?.[0] as Hex, call.args?.[1] as Hex, call.args?.[2] as Hex)
          : (ov?.stageSignalState ?? [
              1n,
              fixture.supplierAcct.address.toLowerCase() as Address,
              BigInt(ORDER_TIMESTAMP_SEC),
              false,
            ]);
      case "getSignal":
        return (
          ov?.signal ?? [
            true,
            fixture.signalPayloadHash,
            b32("aa"),
            BigInt(ORDER_TIMESTAMP_SEC),
            fixture.supplierAcct.address.toLowerCase() as Address,
          ]
        );
      case "getStageFile":
        return ov?.stageFile ?? [true, fixture.filePayload];
      case "getLink":
        return {
          dkid: fixture.dockLink.dkid,
          fromPlanId: fixture.dockLink.fromPlanId,
          fromOrderId: fixture.dockLink.fromOrderId,
          toPlanId: fixture.dockLink.toPlanId,
          toOrderId: fixture.dockLink.toOrderId,
          toStageId: fixture.dockLink.toStageId,
          toConsent: fixture.dockLink.toConsent,
          boundAt: BigInt(ORDER_TIMESTAMP_SEC),
          exists: true,
          ...ov?.dockLink,
        };
      default:
        throw new Error(`unexpected functionName: ${call.functionName}`);
    }
  };

  const readContract: ChainFactsReader["readContract"] = async (call) => {
    readContractFunctions.push(call.functionName);
    return evalCall(call);
  };
  const getChainId =
    ov?.chainId === null ? undefined : async () => ov?.chainId ?? TEST_CHAIN_ID;

  const reader: ChainFactsReader =
    options?.useMulticall === false
      ? { ...(getChainId !== undefined ? { getChainId } : {}), readContract }
      : {
          ...(getChainId !== undefined ? { getChainId } : {}),
          readContract,
          multicall: async ({ contracts }) => {
            multicallBatches.push(contracts.length);
            return contracts.map((call) => ({ status: "success" as const, result: evalCall(call) }));
          },
        };

  return { reader, multicallBatches, readContractFunctions };
}

function verifyWithChain(
  fixture: Fixture,
  pack: StoreComplianceProofPack,
  overrides?: ChainOverrides,
  extraOptions?: Omit<VerifyComplianceOptions, "chainVerification"> & {
    readonly omitDockController?: boolean;
  },
) {
  const { omitDockController, ...rest } = extraOptions ?? {};
  const { reader } = createMatchingChainFactsReader(fixture, {
    ...(overrides !== undefined ? { overrides } : {}),
  });
  return verifyComplianceProofPack(pack, {
    ...rest,
    chainVerification: {
      publicClient: reader,
      stateMachineAddress: TEST_STATE_MACHINE,
      identityRegistryAddress: TEST_IDENTITY_REGISTRY,
      ...(!omitDockController && pack.dockLinks.length > 0
        ? { dockControllerAddress: TEST_DOCK_CONTROLLER }
        : {}),
    },
  });
}

describe("standalone profile, KYB, KYZ, and disclosure receipt verifiers", () => {
  it("verifies supplier profile account binding, EIP-712 signature, and EIP-1271 fallback", async () => {
    const fixture = await buildSignedFixture();

    expect(
      (
        await verifySupplierProfile({
          chainId: TEST_CHAIN_ID,
          sid: fixture.sid,
          account: fixture.supplierAcct.address,
          profile: fixture.profile,
        })
      ).valid,
    ).toBe(true);

    expect(
      (
        await verifySupplierProfile({
          chainId: TEST_CHAIN_ID,
          sid: fixture.sid,
          account: fixture.publisherAcct.address,
          profile: fixture.profile,
        })
      ).errors,
    ).toContain("profile_account_mismatch");

    expect(
      (
        await verifySupplierProfile({
          chainId: TEST_CHAIN_ID,
          sid: fixture.sid,
          account: fixture.supplierAcct.address,
          profile: { ...fixture.profile, displayName: "Tampered" },
        })
      ).errors,
    ).toContain("profile_signature_invalid");

    const contractSig = ("0x" + "ab".repeat(96)) as Hex;
    expect(
      (
        await verifySupplierProfile({
          chainId: TEST_CHAIN_ID,
          sid: fixture.sid,
          account: fixture.supplierAcct.address,
          profile: { ...fixture.profile, signature: contractSig },
        })
      ).errors,
    ).toContain("profile_eip1271_rpc_required");

    expect(
      (
        await verifySupplierProfile(
          {
            chainId: TEST_CHAIN_ID,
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
        )
      ).valid,
    ).toBe(true);
  });

  it("verifies KYB CA whitelist, asOf window, historical on-chain revocation, Light-RPC chainId, and KYZ descriptorHash binding", async () => {
    const fixture = await buildSignedFixture();

    expect(
      (
        await verifySupplierKybAttestation(
          { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
          { trustedCaAddresses: [fixture.registrarAcct.address] },
        )
      ).errors,
    ).toContain("as_of_required_for_expiring_attestation");

    const trustedOk = await verifySupplierKybAttestation(
      { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { trustedCaAddresses: [fixture.registrarAcct.address], asOf: ORDER_TIMESTAMP_SEC },
    );
    expect(trustedOk).toMatchObject({ valid: true, trusted: true, expectedUid: fixture.attestationUid });

    const untrustedCryptoOk = await verifySupplierKybAttestation(
      { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { trustedCaAddresses: [fixture.attesterAcct.address], asOf: ORDER_TIMESTAMP_SEC },
    );
    expect(untrustedCryptoOk).toMatchObject({ valid: true, trusted: false });

    expect(
      (
        await verifySupplierKybAttestation(
          { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
          { asOf: ATTESTED_AT_SEC - 1 },
        )
      ).errors,
    ).toContain("kyb_not_yet_effective");

    expect(
      (
        await verifySupplierKybAttestation(
          { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
          { asOf: EXPIRES_AT_ISO },
        )
      ).errors,
    ).toContain("kyb_expired");

    const revokedAtSec = ORDER_TIMESTAMP_SEC + 10_000;
    const revokeReader: ComplianceAnchorReader = {
      getChainId: async () => TEST_CHAIN_ID,
      readContract: async () => BigInt(revokedAtSec),
    };
    const validBeforeRevocation = await verifySupplierKybAttestation(
      { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { asOf: ORDER_TIMESTAMP_SEC, anchorAddress: TEST_ANCHOR_ADDRESS, publicClient: revokeReader },
    );
    expect(validBeforeRevocation).toMatchObject({ valid: true, onChainRevokedAt: revokedAtSec });

    const revokedAtBoundary = await verifySupplierKybAttestation(
      { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { asOf: revokedAtSec, anchorAddress: TEST_ANCHOR_ADDRESS, publicClient: revokeReader },
    );
    expect(revokedAtBoundary.errors).toContain("kyb_revoked_onchain");

    const missingChainId = await verifySupplierKybAttestation(
      { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      {
        asOf: ORDER_TIMESTAMP_SEC,
        anchorAddress: TEST_ANCHOR_ADDRESS,
        publicClient: { readContract: async () => 0n },
      },
    );
    expect(missingChainId.errors).toContain("chain_id_unverified");

    const onChainOnlyRevoked = await signKybFixture({
      sid: fixture.sid,
      signer: fixture.registrarAcct,
      signedStatus: "attested",
      wireStatus: "revoked",
      onChainRevokedAt: String(revokedAtSec),
    });
    expect(
      (
        await verifySupplierKybAttestation(
          { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: onChainOnlyRevoked },
          {
            anchorAddress: TEST_ANCHOR_ADDRESS,
            publicClient: { getChainId: async () => TEST_CHAIN_ID, readContract: async () => 0n },
          },
        )
      ).errors,
    ).toContain("kyb_onchain_revocation_not_found");

    expect(
      (
        await verifySupplierKybAttestation(
          { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: onChainOnlyRevoked },
          {
            anchorAddress: TEST_ANCHOR_ADDRESS,
            publicClient: {
              getChainId: async () => TEST_CHAIN_ID,
              readContract: async () => BigInt(revokedAtSec + 99),
            },
          },
        )
      ).errors,
    ).toContain("kyb_onchain_revocation_timestamp_mismatch");

    const invalidOptions = await verifySupplierKybAttestation(
      { chainId: TEST_CHAIN_ID, sid: fixture.sid, attestation: fixture.kybEntry },
      { asOf: "not-a-timestamp", trustedCaAddresses: ["0xbad" as Address], anchorAddress: TEST_ANCHOR_ADDRESS },
    );
    expect(invalidOptions.errors).toEqual(
      expect.arrayContaining([
        "invalid_anchor_verification_options",
        "invalid_as_of_option",
        "invalid_trusted_ca_addresses",
      ]),
    );

    expect(
      (
        await verifyZhixuAttestation(
          {
            chainId: TEST_CHAIN_ID,
            planId: fixture.planId,
            planHash: fixture.planHash,
            attestation: fixture.kyzEntry,
            currentDescriptorHash: `0x${fixture.descriptorHash.slice(2).toUpperCase()}` as Hex,
          },
          { trustedCaAddresses: [fixture.attesterAcct.address], asOf: ORDER_TIMESTAMP_SEC },
        )
      ).valid,
    ).toBe(true);

    expect(
      (
        await verifyZhixuAttestation({
          chainId: TEST_CHAIN_ID,
          planId: fixture.planId,
          planHash: fixture.planHash,
          attestation: fixture.kyzEntry,
          currentDescriptorHash: ZERO_BYTES32,
        })
      ).errors,
    ).toContain("zhixu_attestation_descriptor_hash_mismatch");

    const contractKyz = await signKyzFixture({
      planId: fixture.planId,
      planHash: fixture.planHash,
      signer: fixture.attesterAcct,
      signatureOverride: ("0x" + "cd".repeat(96)) as Hex,
    });
    expect(
      (
        await verifyZhixuAttestation({
          chainId: TEST_CHAIN_ID,
          planId: fixture.planId,
          planHash: fixture.planHash,
          attestation: contractKyz,
        })
      ).errors,
    ).toContain("zhixu_attestation_eip1271_rpc_required");
    expect(
      (
        await verifyZhixuAttestation(
          { chainId: TEST_CHAIN_ID, planId: fixture.planId, planHash: fixture.planHash, attestation: contractKyz },
          {
            anchorAddress: TEST_ANCHOR_ADDRESS,
            publicClient: {
              getChainId: async () => TEST_CHAIN_ID,
              getCode: async () => "0x60016001" as Hex,
              readContract: async ({ functionName }) =>
                functionName === "isValidSignature" ? "0x1626ba7e" : 0n,
            },
          },
        )
      ).valid,
    ).toBe(true);
  });

  it("verifies disclosure receipt O(1) anchorer & expectedAnchorers and fails closed on missing/untrusted/unanchored", async () => {
    const fixture = await buildSignedFixture();
    const capturedCalls: Array<{ functionName: string; args: readonly unknown[] }> = [];
    const reader: ComplianceAnchorReader = {
      getChainId: async () => TEST_CHAIN_ID,
      readContract: async ({ functionName, args }) => {
        capturedCalls.push({ functionName, args });
        return 1_760_000_100n;
      },
    };

    const ok = await verifyDisclosureReceiptInclusion(fixture.receipt, {
      anchorAddress: TEST_ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_B, `0x${ANCHORER_A.slice(2).toUpperCase()}` as Address],
      publicClient: reader,
    });
    expect(ok).toEqual({ valid: true, errors: [], anchoredAt: 1_760_000_100 });
    expect(capturedCalls).toEqual([
      { functionName: "disclosureRootAnchoredAt", args: [ANCHORER_A, fixture.receipt.anchorRoot] },
    ]);

    capturedCalls.length = 0;
    const { anchorer: _a, ...withoutAnchorer } = fixture.receipt;
    expect(
      (
        await verifyDisclosureReceiptInclusion(withoutAnchorer, {
          anchorAddress: TEST_ANCHOR_ADDRESS,
          expectedAnchorers: [ANCHORER_A],
          publicClient: reader,
        })
      ).errors,
    ).toContain("disclosure_receipt_missing_anchorer");
    expect(
      (
        await verifyDisclosureReceiptInclusion(fixture.receipt, {
          anchorAddress: TEST_ANCHOR_ADDRESS,
          expectedAnchorers: [ANCHORER_B],
          publicClient: reader,
        })
      ).errors,
    ).toContain("disclosure_receipt_untrusted_anchorer");
    expect(capturedCalls).toHaveLength(0);

    const { anchorRoot: _r, anchorTxHash: _t, merkleProof: _m, ...unanchored } = withoutAnchorer;
    expect(
      (
        await verifyDisclosureReceiptInclusion(unanchored, {
          anchorAddress: TEST_ANCHOR_ADDRESS,
          expectedAnchorers: [ANCHORER_A],
          publicClient: reader,
        })
      ).errors,
    ).toContain("disclosure_receipt_unanchored");
    expect(
      (
        await verifyDisclosureReceiptInclusion(unanchored, {
          anchorAddress: TEST_ANCHOR_ADDRESS,
          expectedAnchorers: [ANCHORER_A],
          publicClient: reader,
          allowUnanchored: true,
        })
      ).valid,
    ).toBe(true);
    expect(
      (
        await verifyDisclosureReceiptInclusion(
          { ...fixture.receipt, anchorRoot: ZERO_BYTES32 },
          { anchorAddress: TEST_ANCHOR_ADDRESS, expectedAnchorers: [ANCHORER_A], publicClient: reader },
        )
      ).errors,
    ).toContain("disclosure_receipt_anchor_root_invalid");
  });
});

describe("compliance proof pack: verdicts (H-4), anti-poisoning (H-3), descriptorHash (M-1), and schema/proto safety (L-1)", () => {
  it("computes exact attestationVerdictsByUid, supersedes same-version revocations (H-3), skips RPC for untrusted CAs, and enforces descriptorHash when omitted (M-1)", async () => {
    const untrustedCa = privateKeyToAccount(generatePrivateKey());
    const base = await buildSignedFixture();

    const untrustedBadWithFakeOnChainRev = await signKybFixture({
      sid: base.sid,
      signer: untrustedCa,
      signedStatus: "attested",
      wireStatus: "revoked",
      onChainRevokedAt: String(ORDER_TIMESTAMP_SEC - 10),
      attestedAt: "2026-02-30T00:00:00Z",
      expiresAt: "not-a-date",
      proofHash: b32("a1"),
    });
    const expiredTrustedKyb = await signKybFixture({
      sid: base.sid,
      signer: base.registrarAcct,
      version: 2,
      attestedAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2020-01-02T00:00:00.000Z",
      proofHash: b32("a2"),
    });
    const futureTrustedKyb = await signKybFixture({
      sid: base.sid,
      signer: base.registrarAcct,
      version: 3,
      attestedAt: "2029-01-01T00:00:00.000Z",
      expiresAt: "2030-01-01T00:00:00.000Z",
      proofHash: b32("a3"),
    });
    const historicalDescKyz = await signKyzFixture({
      planId: base.planId,
      planHash: base.planHash,
      signer: base.attesterAcct,
      descriptorHash: b32("54"),
      version: 2,
      expiresAt: EXPIRES_AT_ISO,
      proofHash: b32("a4"),
    });

    const pack = rebuildPack(base.packBody, {
      plans: [
        {
          ...base.packBody.plans[0]!,
          attestations: [base.kyzEntry, historicalDescKyz],
        },
      ],
      participants: [
        {
          ...base.packBody.participants[0]!,
          kybAttestations: [base.kybEntry, untrustedBadWithFakeOnChainRev, expiredTrustedKyb, futureTrustedKyb],
        },
      ],
    });

    const queriedCas: string[] = [];
    const verified = await verifyComplianceProofPack(pack, {
      trustedCaAddresses: [base.registrarAcct.address, base.attesterAcct.address],
      anchorAddress: TEST_ANCHOR_ADDRESS,
      publicClient: {
        getChainId: async () => TEST_CHAIN_ID,
        readContract: async ({ args }) => {
          queriedCas.push((args[0] as string).toLowerCase());
          return 0n;
        },
      },
    });
    expect(verified.valid).toBe(true);
    expect(queriedCas).not.toContain(untrustedCa.address.toLowerCase());
    expect(verified.attestationVerdictsByUid).toMatchObject({
      [base.kybEntry.attestationUid.toLowerCase()]: "active",
      [base.kyzEntry.attestationUid.toLowerCase()]: "active",
      [untrustedBadWithFakeOnChainRev.attestationUid.toLowerCase()]: "untrusted_ca",
      [expiredTrustedKyb.attestationUid.toLowerCase()]: "expired",
      [futureTrustedKyb.attestationUid.toLowerCase()]: "not_yet_effective",
      [historicalDescKyz.attestationUid.toLowerCase()]: "invalid",
    });

    const sameVersionRevokedKyb = await signKybFixture({
      sid: base.sid,
      signer: base.registrarAcct,
      version: 1,
      signedStatus: "revoked",
      proofHash: b32("b1"),
    });
    const sameVersionRevokedKyz = await signKyzFixture({
      planId: base.planId,
      planHash: base.planHash,
      signer: base.attesterAcct,
      descriptorHash: base.descriptorHash,
      version: 1,
      signedStatus: "revoked",
      proofHash: b32("b2"),
    });
    const sameVerPack = rebuildPack(base.packBody, {
      plans: [{ ...base.packBody.plans[0]!, attestations: [base.kyzEntry, sameVersionRevokedKyz] }],
      participants: [{ ...base.packBody.participants[0]!, kybAttestations: [base.kybEntry, sameVersionRevokedKyb] }],
    });
    const sameVerRes = await verifyComplianceProofPack(sameVerPack, {
      trustedCaAddresses: [base.registrarAcct.address, base.attesterAcct.address],
    });
    expect(sameVerRes.valid).toBe(false);
    expect(sameVerRes.attestationVerdictsByUid[base.kybEntry.attestationUid.toLowerCase()]).toBe("superseded");
    expect(sameVerRes.attestationVerdictsByUid[sameVersionRevokedKyb.attestationUid.toLowerCase()]).toBe("revoked");
    expect(sameVerRes.attestationVerdictsByUid[base.kyzEntry.attestationUid.toLowerCase()]).toBe("superseded");
    expect(sameVerRes.attestationVerdictsByUid[sameVersionRevokedKyz.attestationUid.toLowerCase()]).toBe("revoked");

    const omittedDescHashFixture = await buildSignedFixture({ descriptorHash: undefined });
    const omittedDescRes = await verifyComplianceProofPack(omittedDescHashFixture.pack, {
      trustedCaAddresses: [
        omittedDescHashFixture.registrarAcct.address,
        omittedDescHashFixture.attesterAcct.address,
      ],
    });
    expect(omittedDescRes.valid).toBe(false);
    expect(omittedDescRes.errors).toContain(
      `zhixu_attestation_descriptor_hash_mismatch:${omittedDescHashFixture.planId}:1`,
    );

    const badSchemaPack = {
      ...base.pack,
      schemaVersion: "uvp.complianceProofPack.v999" as typeof COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
    };
    expect((await verifyComplianceProofPack(badSchemaPack)).errors).toContain(
      "proof_pack_schema_version_invalid",
    );

    const protoKeyPack: StoreComplianceProofPack = {
      ...base.pack,
      disclosureReceipts: [{ ...base.receipt, receiptId: "toString" as Hex }],
    };
    const protoRes = await verifyComplianceProofPack(protoKeyPack);
    expect(protoRes.valid).toBe(false);
    expect(protoRes.disclosureReceiptVerificationsById["tostring"]?.valid).toBe(false);
  });

  it("evaluates historical asOf from blockTimestamp vs explicit asOf override for post-trade revocation and calendar rollover", async () => {
    const fixture = await buildSignedFixture();
    const postTradeRevokedAt = ORDER_TIMESTAMP_SEC + 86_400;
    const anchorReader: ComplianceAnchorReader = {
      getChainId: async () => TEST_CHAIN_ID,
      readContract: async ({ functionName }) =>
        functionName === "disclosureRootAnchoredAt"
          ? BigInt(ORDER_TIMESTAMP_SEC + 60)
          : BigInt(postTradeRevokedAt),
    };

    const historicalOk = await verifyComplianceProofPack(fixture.pack, {
      anchorAddress: TEST_ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_A],
      trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
      publicClient: anchorReader,
    });
    expect(historicalOk.valid).toBe(true);
    expect(historicalOk.onChainRevokedUids).toEqual(
      expect.arrayContaining([fixture.attestationUid, fixture.kyzUid]),
    );
    expect(historicalOk.attestationVerdictsByUid[fixture.attestationUid.toLowerCase()]).toBe("active");

    const postRevocation = await verifyComplianceProofPack(fixture.pack, {
      asOf: postTradeRevokedAt,
      anchorAddress: TEST_ANCHOR_ADDRESS,
      expectedAnchorers: [ANCHORER_A],
      trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
      publicClient: anchorReader,
    });
    expect(postRevocation.valid).toBe(false);
    expect(postRevocation.errors).toContain(`kyb_revoked_onchain:${fixture.attestationUid}`);
    expect(postRevocation.attestationVerdictsByUid[fixture.attestationUid.toLowerCase()]).toBe("revoked");

    expect(
      (await verifyComplianceProofPack(fixture.pack, { asOf: "2026-02-30T00:00:00Z" })).errors,
    ).toContain("invalid_as_of_option");

    const badDescFixture = await buildSignedFixture({
      descriptorSignerAcct: privateKeyToAccount(generatePrivateKey()),
    });
    expect((await verifyComplianceProofPack(badDescFixture.pack)).errors).toContain(
      `plan_descriptor_publisher_mismatch:${badDescFixture.planId}`,
    );
  });
});

describe("compliance proof pack: structural closure & Dock graph connectivity (C-3, C-1)", () => {
  it("rejects duplicate orders/plans/participants/milestones, orphan plans/dockLinks, and disconnected linked orders", async () => {
    const fixture = await buildSignedFixture();

    const dupOrderRes = await verifyComplianceProofPack(
      rebuildPack(fixture.packBody, {
        orders: [
          fixture.packBody.orders[0]!,
          { ...fixture.packBody.orders[0]!, relationToRoot: "linked" },
        ],
      }),
    );
    expect(dupOrderRes.errors).toContain(`pack_duplicate_order:${fixture.planId}:${fixture.orderId}`);

    const dupMilestoneRes = await verifyComplianceProofPack(
      rebuildPack(fixture.packBody, {
        orders: [
          {
            ...fixture.packBody.orders[0]!,
            milestones: [
              fixture.packBody.orders[0]!.milestones[0]!,
              fixture.packBody.orders[0]!.milestones[0]!,
            ],
          },
        ],
      }),
    );
    expect(dupMilestoneRes.errors).toContain(
      `pack_duplicate_milestone:${fixture.planId}:${fixture.orderId}:${fixture.sourceId}:${fixture.signalId}`,
    );

    const dupPlanRes = await verifyComplianceProofPack(
      rebuildPack(fixture.packBody, {
        plans: [fixture.packBody.plans[0]!, fixture.packBody.plans[0]!],
      }),
    );
    expect(dupPlanRes.errors).toContain(`pack_duplicate_plan:${fixture.planId}`);

    const orphanPlanId = b32("9191");
    const orphanPlanRes = await verifyComplianceProofPack(
      rebuildPack(fixture.packBody, {
        plans: [
          fixture.packBody.plans[0]!,
          { planId: orphanPlanId, planHash: b32("919a"), attestations: [] },
        ],
      }),
    );
    expect(orphanPlanRes.errors).toContain(`pack_orphan_plan:${orphanPlanId}`);

    const dupParticipantRes = await verifyComplianceProofPack(
      rebuildPack(fixture.packBody, {
        participants: [fixture.packBody.participants[0]!, fixture.packBody.participants[0]!],
      }),
    );
    expect(dupParticipantRes.errors).toContain(`pack_duplicate_participant:${fixture.sid}`);

    const orphanDockLinkRes = await verifyComplianceProofPack(
      rebuildPack(fixture.packBody, { dockLinks: [fixture.dockLink] }),
    );
    expect(orphanDockLinkRes.errors).toContain(`pack_orphan_dock_link:${fixture.dockLink.linkId}`);

    const disconnectedOrderId = b32("8888");
    const disconnectedRes = await verifyComplianceProofPack(
      rebuildPack(fixture.packBody, {
        orders: [
          fixture.packBody.orders[0]!,
          {
            planId: fixture.planId,
            planHash: fixture.planHash,
            orderId: disconnectedOrderId,
            relationToRoot: "linked",
            registeredAt: provenanceAt(45, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
            milestones: [],
          },
        ],
        dockLinks: [],
      }),
    );
    expect(disconnectedRes.errors).toContain(
      `pack_disconnected_linked_order:${fixture.planId}:${disconnectedOrderId}`,
    );

    const emptyParticipants = await verifyComplianceProofPack(
      rebuildPack(fixture.packBody, { participants: [] }),
    );
    expect(emptyParticipants.errors).toEqual(
      expect.arrayContaining([
        "pack_missing_participants",
        `milestone_submitter_not_in_participants:${fixture.planId}:${fixture.orderId}:${fixture.stageId}`,
      ]),
    );

    const missingPlan = await verifyComplianceProofPack(
      rebuildPack(fixture.packBody, { plans: [] }),
      { trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address] },
    );
    expect(missingPlan.errors).toEqual(
      expect.arrayContaining([`pack_missing_plan:${fixture.planId}`, `plan_no_trusted_kyz:${fixture.planId}`]),
    );
  });
});

describe("compliance proof pack: Light-RPC Multicall3 & security attack regressions (C-1, C-2, H-1, H-2)", () => {
  it("verifies all chain facts via Multicall3 and readContract fallback, and enforces Light-RPC chainId (H-1)", async () => {
    const fixture = await buildSignedFixture({ includeDockLink: true });

    const { reader: multicallReader, multicallBatches, readContractFunctions } =
      createMatchingChainFactsReader(fixture, { useMulticall: true });
    const okMulticall = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: multicallReader,
        stateMachineAddress: TEST_STATE_MACHINE,
        dockControllerAddress: TEST_DOCK_CONTROLLER,
      },
    });
    expect(okMulticall.valid).toBe(true);
    expect(okMulticall.chainFactsVerified).toBe(true);
    expect(readContractFunctions).toEqual(["identityRegistry"]);
    expect(multicallBatches).toHaveLength(1);

    const { reader: fallbackReader, readContractFunctions: fallbackFns } =
      createMatchingChainFactsReader(fixture, { useMulticall: false });
    const okFallback = await verifyComplianceProofPack(fixture.pack, {
      chainVerification: {
        publicClient: fallbackReader,
        stateMachineAddress: TEST_STATE_MACHINE,
        identityRegistryAddress: TEST_IDENTITY_REGISTRY,
        dockControllerAddress: TEST_DOCK_CONTROLLER,
      },
    });
    expect(okFallback.valid).toBe(true);
    expect(fallbackFns).toEqual(
      expect.arrayContaining(["accountOf", "orderExists", "getSignal", "stageSignalState", "getStageFile", "getLink"]),
    );

    const unverifiedChainId = await verifyWithChain(fixture, fixture.pack, { chainId: null });
    expect(unverifiedChainId.valid).toBe(false);
    expect(unverifiedChainId.chainFactsVerified).toBe(false);
    expect(unverifiedChainId.errors).toContain("chain_id_unverified");

    const explicitExpectedOk = await verifyWithChain(
      fixture,
      fixture.pack,
      { chainId: null },
      { expectedChainId: TEST_CHAIN_ID },
    );
    expect(explicitExpectedOk.valid).toBe(true);

    const wrongRpcChainId = await verifyWithChain(
      fixture,
      fixture.pack,
      { chainId: 1 },
      { expectedChainId: TEST_CHAIN_ID },
    );
    expect(wrongRpcChainId.valid).toBe(false);
    expect(wrongRpcChainId.chainFactsVerified).toBe(false);
    expect(wrongRpcChainId.errors).toContain("chain_id_mismatch");
  });

  it("blocks forged milestone.stageId role bypass using on-chain stageSignalState (C-1) while allowing verified StagePatch historical submitter", async () => {
    const fixture = await buildSignedFixture();
    const attackerAcct = privateKeyToAccount(generatePrivateKey());
    const attackerSid = b32("600d");
    const attackerKyb = await signKybFixture({
      sid: attackerSid,
      signer: fixture.registrarAcct,
      expiresAt: EXPIRES_AT_ISO,
    });

    const forgedStagePack = rebuildPack(fixture.packBody, {
      orders: [
        {
          ...fixture.packBody.orders[0]!,
          milestones: [
            fixture.packBody.orders[0]!.milestones[0]!,
            {
              sourceId: b32("91"),
              signalId: b32("92"),
              stageId: fixture.stageId,
              submitter: attackerAcct.address.toLowerCase() as Address,
              payloadHash: b32("93"),
              provenance: provenanceAt(42, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
            },
          ],
        },
      ],
      participants: [
        ...fixture.packBody.participants,
        {
          sid: attackerSid,
          account: attackerAcct.address.toLowerCase() as Address,
          onChainStatus: "active",
          roles: [{ planId: fixture.planId, orderId: fixture.orderId, stageId: fixture.stageId }],
          kybAttestations: [attackerKyb],
        },
      ],
    });

    const blockedForgedStageId = await verifyWithChain(
      fixture,
      forgedStagePack,
      {
        accountOf: (sid) =>
          sid.toLowerCase() === attackerSid
            ? (attackerAcct.address.toLowerCase() as Address)
            : (fixture.supplierAcct.address.toLowerCase() as Address),
        effectiveStageSupplier: fixture.sid,
        stageSignalState: [
          1n,
          fixture.supplierAcct.address.toLowerCase() as Address,
          BigInt(ORDER_TIMESTAMP_SEC),
          false,
        ],
      },
      { trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address] },
    );
    expect(blockedForgedStageId.valid).toBe(false);
    expect(blockedForgedStageId.errors).toContain(
      `chain_participant_role_mismatch:${attackerSid}:${fixture.planId}:${fixture.orderId}:${fixture.stageId}`,
    );

    const replacementAcct = privateKeyToAccount(generatePrivateKey());
    const replacementSid = b32("7777");
    const replacementKyb = await signKybFixture({
      sid: replacementSid,
      signer: fixture.registrarAcct,
      expiresAt: EXPIRES_AT_ISO,
    });
    const patchedPack = rebuildPack(fixture.packBody, {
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

    const ambiguousRejected = await verifyWithChain(
      fixture,
      patchedPack,
      {
        accountOf: (sid) =>
          sid.toLowerCase() === replacementSid
            ? (replacementAcct.address.toLowerCase() as Address)
            : (fixture.supplierAcct.address.toLowerCase() as Address),
        effectiveStageSupplier: replacementSid,
        stageSignalState: [
          2n,
          fixture.supplierAcct.address.toLowerCase() as Address,
          BigInt(ORDER_TIMESTAMP_SEC),
          true,
        ],
      },
      { trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address] },
    );
    expect(ambiguousRejected.valid).toBe(false);
    expect(ambiguousRejected.errors).toContain(
      `chain_participant_role_mismatch:${fixture.sid}:${fixture.planId}:${fixture.orderId}:${fixture.stageId}`,
    );

    const verifiedHistoricalSubmitter = await verifyWithChain(
      fixture,
      patchedPack,
      {
        accountOf: (sid) =>
          sid.toLowerCase() === replacementSid
            ? (replacementAcct.address.toLowerCase() as Address)
            : (fixture.supplierAcct.address.toLowerCase() as Address),
        effectiveStageSupplier: replacementSid,
        stageSignalState: [
          1n,
          fixture.supplierAcct.address.toLowerCase() as Address,
          BigInt(ORDER_TIMESTAMP_SEC),
          false,
        ],
      },
      { trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address] },
    );
    expect(verifiedHistoricalSubmitter.valid).toBe(true);
    expect(verifiedHistoricalSubmitter.chainFactsVerified).toBe(true);
  });

  it("ignores unverified registeredAt/omitted milestones in Light-RPC asOf derivation and relies strictly on getSignal/stageSignalState (C-2)", async () => {
    const fixture = await buildSignedFixture();

    const emptyMilestonesEarlyRegistered = rebuildPack(fixture.packBody, {
      orders: [
        {
          ...fixture.packBody.orders[0]!,
          registeredAt: provenanceAt(40, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
          milestones: [],
        },
      ],
    });

    const lateStageSignalState = await verifyWithChain(
      fixture,
      emptyMilestonesEarlyRegistered,
      {
        stageSignalState: [
          1n,
          fixture.supplierAcct.address.toLowerCase() as Address,
          BigInt(EXPIRES_AT_SEC + 60),
          false,
        ],
      },
      { trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address] },
    );
    expect(lateStageSignalState.valid).toBe(false);
    expect(lateStageSignalState.errors).toContain(`participant_no_trusted_kyb:${fixture.sid}`);
    expect(lateStageSignalState.errors).toContain(`plan_no_trusted_kyz:${fixture.planId}`);
    expect(lateStageSignalState.attestationVerdictsByUid[fixture.attestationUid.toLowerCase()]).toBe("expired");

    const zeroOnChainSignals = await verifyWithChain(
      fixture,
      emptyMilestonesEarlyRegistered,
      { stageSignalState: [0n, ZERO_ADDRESS, 0n, false] },
      { trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address] },
    );
    expect(zeroOnChainSignals.valid).toBe(false);
    expect(zeroOnChainSignals.errors).toContain("as_of_required_for_expiring_attestation");

    const tamperedSignalTs = await verifyWithChain(
      fixture,
      fixture.pack,
      {
        signal: [
          true,
          fixture.signalPayloadHash,
          b32("aa"),
          BigInt(EXPIRES_AT_SEC + 120),
          fixture.supplierAcct.address.toLowerCase() as Address,
        ],
      },
      { trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address] },
    );
    expect(tamperedSignalTs.errors).toContain(
      `chain_signal_timestamp_mismatch:${fixture.planId}:${fixture.orderId}:${fixture.stageId}`,
    );
  });

  it("verifies receipt viewerSid on-chain binding and rejects unsigned disclosedSids wildcard matching (H-2)", async () => {
    const fixture = await buildSignedFixture();

    const forgedViewerSid = await verifyWithChain(fixture, fixture.pack, {
      accountOf: (sid) =>
        sid.toLowerCase() === fixture.viewerSid.toLowerCase()
          ? ANCHORER_B
          : (fixture.supplierAcct.address.toLowerCase() as Address),
    });
    expect(forgedViewerSid.valid).toBe(false);
    expect(forgedViewerSid.chainFactsVerified).toBe(false);
    expect(forgedViewerSid.errors).toContain(
      `chain_disclosure_receipt_viewer_mismatch:${fixture.receipt.receiptId}`,
    );
    expect(
      forgedViewerSid.disclosureReceiptVerificationsById[fixture.receipt.receiptId.toLowerCase()]
        ?.valid,
    ).toBe(false);

    const unsignedDisclosedSidsWildcard = await signDisclosureReceiptFixture({
      viewerAcct: fixture.viewerAcct,
      viewerSid: fixture.viewerSid,
      targetSid: ZERO_BYTES32,
      planId: ZERO_BYTES32,
      orderId: ZERO_BYTES32,
      nonce: b32("73"),
      salt: b32("74"),
      disclosedSids: [fixture.sid],
      anchorer: ANCHORER_A,
    });
    const signedTargetSidWildcard = await signDisclosureReceiptFixture({
      viewerAcct: fixture.viewerAcct,
      viewerSid: fixture.viewerSid,
      targetSid: fixture.sid,
      planId: ZERO_BYTES32,
      orderId: ZERO_BYTES32,
      nonce: b32("75"),
      salt: b32("76"),
      disclosedSids: [fixture.sid],
      anchorer: ANCHORER_A,
    });

    const mixedRes = await verifyComplianceProofPack(
      { ...fixture.pack, disclosureReceipts: [signedTargetSidWildcard, unsignedDisclosedSidsWildcard] },
      {
        trustedCaAddresses: [fixture.registrarAcct.address, fixture.attesterAcct.address],
        expectedAnchorers: [ANCHORER_A],
        anchorAddress: TEST_ANCHOR_ADDRESS,
        publicClient: {
          getChainId: async () => TEST_CHAIN_ID,
          readContract: async ({ functionName }) =>
            functionName === "disclosureRootAnchoredAt" ? 1_760_000_555n : 0n,
        },
      },
    );
    expect(mixedRes.valid).toBe(false);
    expect(
      mixedRes.disclosureReceiptVerificationsById[signedTargetSidWildcard.receiptId.toLowerCase()],
    ).toEqual({ valid: true, errors: [], anchoredAt: 1_760_000_555 });
    expect(
      mixedRes.disclosureReceiptVerificationsById[
        unsignedDisclosedSidsWildcard.receiptId.toLowerCase()
      ]?.errors,
    ).toContain("disclosure_receipt_order_context_mismatch");
  });

  it("blocks grafted fake orders, signals, stage files, SID bindings, unfinalized/fake plans, and tampered DockLinks", async () => {
    const fixture = await buildSignedFixture({ includeDockLink: true });

    const cases: ReadonlyArray<{
      readonly overrides: ChainOverrides;
      readonly expectedErrors: readonly string[];
      readonly omitDockController?: boolean;
    }> = [
      { overrides: { orderExists: false }, expectedErrors: [`chain_order_not_found:${fixture.planId}:${fixture.orderId}`] },
      { overrides: { accountOf: ZERO_ADDRESS }, expectedErrors: [`chain_participant_account_mismatch:${fixture.sid}`] },
      {
        overrides: {
          signal: [true, b32("dead"), b32("aa"), BigInt(ORDER_TIMESTAMP_SEC), fixture.supplierAcct.address.toLowerCase() as Address],
        },
        expectedErrors: [`chain_signal_payload_hash_mismatch:${fixture.orderId}:${fixture.sourceId}:${fixture.signalId}`],
      },
      {
        overrides: { stageFile: [true, b32("beef")] },
        expectedErrors: [`chain_stage_file_payload_mismatch:${fixture.orderId}:${fixture.stageId}:${fixture.fileKey}`],
      },
      {
        overrides: { planHash: b32("cafe"), planPublisher: ANCHORER_B, planFinalized: false },
        expectedErrors: [
          `chain_plan_hash_mismatch:${fixture.planId}`,
          `chain_plan_publisher_mismatch:${fixture.planId}`,
          `chain_plan_not_finalized:${fixture.planId}`,
          `chain_order_plan_hash_mismatch:${fixture.planId}:${fixture.orderId}`,
        ],
      },
      { overrides: { dockLink: { dkid: b32("ffff") } }, expectedErrors: [`chain_dock_link_mismatch:${fixture.dockLink.linkId}`] },
      { overrides: { dockLink: { toConsent: ANCHORER_B } }, expectedErrors: [`chain_dock_link_mismatch:${fixture.dockLink.linkId}`] },
      { overrides: { dockLink: { boundAt: BigInt(ORDER_TIMESTAMP_SEC + 999) } }, expectedErrors: [`chain_dock_link_mismatch:${fixture.dockLink.linkId}`] },
      { overrides: {}, omitDockController: true, expectedErrors: ["chain_verification_missing_dock_controller"] },
    ];

    for (const c of cases) {
      const res = await verifyWithChain(fixture, fixture.pack, c.overrides, {
        ...(c.omitDockController ? { omitDockController: true } : {}),
      });
      expect(res.valid).toBe(false);
      expect(res.chainFactsVerified).toBe(false);
      for (const expected of c.expectedErrors) {
        expect(res.errors).toContain(expected);
      }
    }

    const delegateSid = b32("d1");
    const delegateAcct = privateKeyToAccount(generatePrivateKey());
    const buyerAcct = privateKeyToAccount(generatePrivateKey());
    const { delegation, delegationUid } = await signEntityDelegation({
      signTypedData: (td) => fixture.supplierAcct.signTypedData(td),
      chainId: TEST_CHAIN_ID,
      entitySid: fixture.sid,
      entityAccount: fixture.supplierAcct.address,
      delegateSid,
      delegateAccount: delegateAcct.address,
      planId: fixture.planId,
      audience: buyerAcct.address,
      nowSec: ORDER_TIMESTAMP_SEC,
      ttlSeconds: 3600,
    });
    const entityKyb = fixture.pack.participants[0]!.kybAttestations;
    const idClient: ChainFactsReader = {
      getChainId: async () => TEST_CHAIN_ID,
      readContract: async ({ args }) =>
        args?.[0] === fixture.sid.toLowerCase()
          ? fixture.supplierAcct.address
          : delegateAcct.address,
    };
    const anchorClient = (revokedAt: bigint): ComplianceAnchorReader => ({
      getChainId: async () => TEST_CHAIN_ID,
      readContract: async ({ functionName, args }) =>
        functionName === "attestationRevokedAt" &&
        args[1] === delegationUid
          ? revokedAt
          : 0n,
    });

    const okDelegation = await verifyEntityDelegation(delegation, {
      asOf: ORDER_TIMESTAMP_SEC + 60,
      expectedChainId: TEST_CHAIN_ID,
      expectedPlanId: fixture.planId,
      expectedAudience: buyerAcct.address,
      identityRegistryAddress: TEST_IDENTITY_REGISTRY,
      identityRegistryClient: idClient,
      anchorAddress: TEST_ANCHOR_ADDRESS,
      publicClient: anchorClient(0n),
      trustedCaAddresses: [fixture.registrarAcct.address],
      entityKybAttestations: entityKyb,
    });
    expect(okDelegation.valid).toBe(true);
    expect(okDelegation.entityKybTrusted).toBe(true);
    expect(okDelegation.delegationUid).toBe(delegationUid);

    const revokedDelegation = await verifyEntityDelegation(delegation, {
      asOf: ORDER_TIMESTAMP_SEC + 60,
      expectedPlanId: fixture.planId,
      expectedAudience: ANCHORER_B,
      anchorAddress: TEST_ANCHOR_ADDRESS,
      publicClient: anchorClient(BigInt(ORDER_TIMESTAMP_SEC + 10)),
      trustedCaAddresses: [ANCHORER_B],
      entityKybAttestations: entityKyb,
    });
    expect(revokedDelegation.valid).toBe(false);
    expect(revokedDelegation.errors).toEqual(
      expect.arrayContaining([
        "delegation_audience_mismatch",
        "delegation_revoked_on_chain",
        "delegation_entity_kyb_untrusted",
      ]),
    );
  });
});
