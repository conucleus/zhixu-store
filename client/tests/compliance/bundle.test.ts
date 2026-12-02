// Unit invariants for Layer 1 compliance bundle assembly/verification (raw mode,
// presenter translation, contentBytes keccak256 verification and tamper
// detection) and signed disclosure two-step commitment retry.

import { describe, expect, it, vi } from "vitest";
import { keccak256, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  StoreReadError,
  type StoreComplianceProofPack,
  type StoreDisclosureRequestToken,
} from "../../src/store-read/index.js";
import {
  COMPLIANCE_BUNDLE_SCHEMA_VERSION,
  assembleComplianceBundle,
  requestSignedDisclosure,
  verifyComplianceBundle,
  type CompliancePackPresenter,
} from "../../src/compliance/index.js";
import {
  computeCanonicalPayloadHash,
  computeDisclosureCommitment,
} from "../../src/typed-data/index.js";

const CHAIN_ID = 31337;
const b32 = (hex: string): Hex => `0x${hex.padStart(64, "0")}`;

function buildProofPackFixture(documentContent: Uint8Array): {
  readonly pack: StoreComplianceProofPack;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly stageId: Hex;
  readonly sid: Hex;
  readonly contentHash: Hex;
} {
  const planId = b32("10");
  const orderId = b32("20");
  const stageId = b32("30");
  const sid = b32("40");
  const sourceId = b32("50");
  const signalId = b32("60");
  const submitter = "0x0000000000000000000000000000000000000303" as Address;
  const contractAddress = "0x0000000000000000000000000000000000000404" as Address;
  const contentHash = keccak256(documentContent).toLowerCase() as Hex;

  const provenance = {
    chainId: CHAIN_ID,
    contractAddress,
    blockNumber: "100",
    transactionHash: b32("70"),
    logIndex: 0,
  };

  const packBody = {
    schemaVersion: COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
    generatedAt: "2026-11-26T12:00:00.000Z",
    chainId: CHAIN_ID,
    asOfBlock: "100",
    rootOrder: { planId, orderId },
    orders: [
      {
        planId,
        orderId,
        relationToRoot: "root" as const,
        milestones: [
          {
            sourceId,
            signalId,
            stageId,
            submitter,
            payloadHash: b32("80"),
            provenance,
          },
        ],
      },
    ],
    dockLinks: [],
    participants: [
      {
        sid,
        account: submitter,
        onChainStatus: "active" as const,
        roles: [{ planId, orderId, stageId }],
        kybAttestations: [],
      },
    ],
    documentFingerprints: [
      {
        planId,
        orderId,
        stageId,
        fileKey: "report.pdf",
        payload: contentHash,
        updatedAt: provenance,
      },
    ],
  };

  const packHash = computeCanonicalPayloadHash(packBody);
  return {
    pack: { ...packBody, packHash },
    planId,
    orderId,
    stageId,
    sid,
    contentHash,
  };
}

describe("compliance bundle assembly and verification", () => {
  it("assembles and verifies a raw bundle without presenter while preserving rawProofPack verbatim", async () => {
    const content = new TextEncoder().encode("authentic-artifact-bytes");
    const { pack } = buildProofPackFixture(content);
    const fixedNow = new Date("2026-11-26T13:00:00.000Z");

    const bundle = await assembleComplianceBundle(pack, { now: () => fixedNow });
    expect(bundle.schemaVersion).toBe(COMPLIANCE_BUNDLE_SCHEMA_VERSION);
    expect(bundle.assembledAt).toBe("2026-11-26T13:00:00.000Z");
    expect(bundle.presenterId).toBe("raw");
    expect(bundle.rawProofPack).toBe(pack);
    expect(bundle.presentation).toBeUndefined();
    expect(bundle.verification.valid).toBe(true);

    const verified = await verifyComplianceBundle(bundle);
    expect(verified.valid).toBe(true);
    expect(verified.errors).toEqual([]);
  });

  it("translates roles, milestones, and file resources with presenter and verifies contentBytes hash", async () => {
    const content = new TextEncoder().encode("authentic-artifact-bytes");
    const { pack, contentHash } = buildProofPackFixture(content);

    const presenter: CompliancePackPresenter = {
      presenterId: "generic.v1",
      describeRole: () => ({ label: "Stage Executor" }),
      describeMilestone: () => ({ title: "Checkpoint Recorded", summary: "Signal settled" }),
      resolveFileResource: async () => ({
        title: "Signed Report",
        mimeType: "application/pdf",
        summary: { pages: 3 },
        contentBytes: content,
      }),
    };

    const bundle = await assembleComplianceBundle(pack, { presenter });
    expect(bundle.presenterId).toBe("generic.v1");
    expect(bundle.rawProofPack).toBe(pack);
    expect(bundle.presentation?.roles).toHaveLength(1);
    expect(bundle.presentation?.roles[0]?.label).toBe("Stage Executor");
    expect(bundle.presentation?.milestones).toHaveLength(1);
    expect(bundle.presentation?.milestones[0]?.title).toBe("Checkpoint Recorded");
    expect(bundle.presentation?.fileResources).toHaveLength(1);
    expect(bundle.presentation?.fileResources[0]?.computedContentHash).toBe(contentHash);
    expect(bundle.presentation?.fileResources[0]?.contentHashMatches).toBe(true);

    const verified = await verifyComplianceBundle(bundle);
    expect(verified.valid).toBe(true);
    expect(verified.errors).toEqual([]);
  });

  it("flags tampered contentBytes with contentHashMatches=false and rejects in verifyComplianceBundle", async () => {
    const authentic = new TextEncoder().encode("authentic-artifact-bytes");
    const tampered = new TextEncoder().encode("tampered-artifact-bytes");
    const { pack } = buildProofPackFixture(authentic);

    const presenter: CompliancePackPresenter = {
      presenterId: "tampered.v1",
      resolveFileResource: async () => ({
        title: "Tampered Report",
        contentBytes: tampered,
      }),
    };

    const bundle = await assembleComplianceBundle(pack, { presenter });
    expect(bundle.verification.valid).toBe(false);
    expect(bundle.verification.errors).toContain("bundle_file_resource_hash_mismatch:report.pdf");
    expect(bundle.presentation?.fileResources[0]?.computedContentHash).toBe(
      keccak256(tampered).toLowerCase(),
    );
    expect(bundle.presentation?.fileResources[0]?.contentHashMatches).toBe(false);

    const verified = await verifyComplianceBundle(bundle);
    expect(verified.valid).toBe(false);
    expect(verified.errors).toContain("bundle_file_resource_hash_mismatch:report.pdf");

    const forgedBundle = {
      ...bundle,
      presentation: {
        ...bundle.presentation!,
        fileResources: [
          {
            ...bundle.presentation!.fileResources[0]!,
            contentHashMatches: true,
          },
        ],
      },
    };
    const forgedVerified = await verifyComplianceBundle(forgedBundle);
    expect(forgedVerified.valid).toBe(false);
    expect(forgedVerified.errors).toContain("bundle_file_resource_hash_mismatch:report.pdf");
  });

  it("validates every presentation.fileResources entry even when computedContentHash is omitted", async () => {
    const content = new TextEncoder().encode("authentic-artifact-bytes");
    const { pack, planId, orderId, stageId, contentHash } = buildProofPackFixture(content);

    const metadataOnlyBundle = await assembleComplianceBundle(pack, {
      presenter: {
        presenterId: "meta-only.v1",
        resolveFileResource: async () => ({
          title: "Metadata Only Report",
          mimeType: "application/pdf",
        }),
      },
    });
    const metaOnlyVerified = await verifyComplianceBundle(metadataOnlyBundle);
    expect(metaOnlyVerified.valid).toBe(true);
    expect(metaOnlyVerified.errors).toEqual([]);

    const unanchoredResourceBundle = {
      ...metadataOnlyBundle,
      presentation: {
        ...metadataOnlyBundle.presentation!,
        fileResources: [
          {
            planId,
            orderId,
            stageId,
            fileKey: "forged-extra.pdf",
            expectedPayloadHash: contentHash,
            title: "Injected File",
          },
        ],
      },
    };
    const unanchoredResult = await verifyComplianceBundle(unanchoredResourceBundle);
    expect(unanchoredResult.valid).toBe(false);
    expect(unanchoredResult.errors).toContain(
      "bundle_file_resource_not_in_proof_pack:forged-extra.pdf",
    );

    const mismatchedExpectedHashBundle = {
      ...metadataOnlyBundle,
      presentation: {
        ...metadataOnlyBundle.presentation!,
        fileResources: [
          {
            ...metadataOnlyBundle.presentation!.fileResources[0]!,
            expectedPayloadHash: b32("dead"),
          },
        ],
      },
    };
    const expectedHashResult = await verifyComplianceBundle(mismatchedExpectedHashBundle);
    expect(expectedHashResult.valid).toBe(false);
    expect(expectedHashResult.errors).toContain(
      "bundle_file_resource_expected_hash_mismatch:report.pdf",
    );

    const forgedMatchesWithoutComputed = {
      ...metadataOnlyBundle,
      presentation: {
        ...metadataOnlyBundle.presentation!,
        fileResources: [
          {
            ...metadataOnlyBundle.presentation!.fileResources[0]!,
            contentHashMatches: true,
          },
        ],
      },
    };
    const forgedMatchesResult = await verifyComplianceBundle(forgedMatchesWithoutComputed);
    expect(forgedMatchesResult.valid).toBe(false);
    expect(forgedMatchesResult.errors).toContain("bundle_file_resource_hash_mismatch:report.pdf");

    const inconsistentFalseFlag = {
      ...metadataOnlyBundle,
      presentation: {
        ...metadataOnlyBundle.presentation!,
        fileResources: [
          {
            ...metadataOnlyBundle.presentation!.fileResources[0]!,
            computedContentHash: contentHash,
            contentHashMatches: false,
          },
        ],
      },
    };
    const inconsistentFlagResult = await verifyComplianceBundle(inconsistentFalseFlag);
    expect(inconsistentFlagResult.valid).toBe(false);
    expect(inconsistentFlagResult.errors).toContain(
      "bundle_file_resource_hash_mismatch:report.pdf",
    );

    const duplicateResourceBundle = {
      ...metadataOnlyBundle,
      presentation: {
        ...metadataOnlyBundle.presentation!,
        fileResources: [
          metadataOnlyBundle.presentation!.fileResources[0]!,
          {
            ...metadataOnlyBundle.presentation!.fileResources[0]!,
            planId: planId.toUpperCase() as Hex,
            title: "Duplicate Overwrite Report",
          },
        ],
      },
    };
    const duplicateResult = await verifyComplianceBundle(duplicateResourceBundle);
    expect(duplicateResult.valid).toBe(false);
    expect(duplicateResult.errors).toContain("bundle_file_resource_duplicate:report.pdf");
  });
});

describe("signed disclosure two-step commitment retry", () => {
  it("triggers onCommitmentRequired on 403 onchain_disclosure_commitment_required and retries with the same token", async () => {
    const viewer = privateKeyToAccount(generatePrivateKey());
    const planId = b32("a1");
    const orderId = b32("a2");
    const seenTokens: StoreDisclosureRequestToken[] = [];
    const committedHashes: Hex[] = [];

    const result = await requestSignedDisclosure({
      signTypedData: (typedData) => viewer.signTypedData(typedData),
      chainId: CHAIN_ID,
      viewer: viewer.address,
      planId,
      orderId,
      scope: "proof_pack",
      purpose: "audit_review",
      nowSec: 1_760_000_000,
      onCommitmentRequired: async (commitment) => {
        committedHashes.push(commitment);
      },
      execute: async (token) => {
        seenTokens.push(token);
        if (seenTokens.length === 1) {
          throw new StoreReadError(
            "http",
            "store read failed with HTTP 403 (onchain_disclosure_commitment_required): GET /store/compliance-proof-packs/...",
            {
              status: 403,
              serverErrorCode: "onchain_disclosure_commitment_required",
              retryable: false,
            },
          );
        }
        return { ok: true };
      },
    });

    expect(result).toEqual({ ok: true });
    expect(seenTokens).toHaveLength(2);
    expect(seenTokens[1]).toBe(seenTokens[0]);
    expect(committedHashes).toHaveLength(1);

    const expectedCommitment = computeDisclosureCommitment({
      chainId: CHAIN_ID,
      viewer: viewer.address,
      planId,
      orderId,
      scope: "proof_pack",
      purpose: "audit_review",
      nonce: seenTokens[0]!.nonce,
    });
    expect(committedHashes[0]).toBe(expectedCommitment);
  });

  it("rethrows unrelated errors without invoking onCommitmentRequired", async () => {
    const viewer = privateKeyToAccount(generatePrivateKey());
    const onCommitmentRequired = vi.fn(async () => {});

    await expect(
      requestSignedDisclosure({
        signTypedData: (typedData) => viewer.signTypedData(typedData),
        chainId: CHAIN_ID,
        viewer: viewer.address,
        scope: "profile",
        purpose: "audit_review",
        nowSec: 1_760_000_000,
        onCommitmentRequired,
        execute: async () => {
          throw new StoreReadError("http", "store read failed with HTTP 403 (forbidden)", {
            status: 403,
            serverErrorCode: "forbidden",
            retryable: false,
          });
        },
      }),
    ).rejects.toThrow("store read failed with HTTP 403 (forbidden)");

    expect(onCommitmentRequired).not.toHaveBeenCalled();
  });
});
