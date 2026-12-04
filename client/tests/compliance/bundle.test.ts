// Unit and end-to-end invariants for compliance bundle assembly/verification:
// pluggable FilePayloadVerifier (raw-keccak256 + custom Vault JSON handle),
// strict fail-closed verification rejecting forged contentHashMatches JSON
// flags, client-side multi-store federated assembly
// (`assembleMultiStoreComplianceBundle`) with cross-border stores, outage
// tolerance, and full verifyComplianceBundle + decodeStoreComplianceProofPack
// verification, plus signed disclosure two-step commitment retry.

import { describe, expect, it, vi } from "vitest";
import { fromHex, keccak256, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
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
  computeCanonicalPayloadHash,
  computeDisclosureCommitment,
  computeDisclosureReceiptLeaf,
  computeKybAttestationUid,
  computeZhixuAttestationUid,
  decodeStoreComplianceProofPack,
  type StoreDisclosureReceipt,
  type StorePlanCatalogEntry,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
  type StoreZhixuAttestation,
  type StoreZhixuDescriptor,
} from "@zhixu-store/contract";
import {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  StoreReadError,
  type ComplianceAnchorReader,
  type StoreComplianceProofPack,
  type StoreDisclosureRequestToken,
  type StoreReadClient,
} from "../../src/store-read/index.js";
import {
  COMPLIANCE_BUNDLE_SCHEMA_VERSION,
  assembleComplianceBundle,
  assembleMultiStoreComplianceBundle,
  complianceDocumentContentKey,
  rawKeccak256FilePayloadVerifier,
  requestSignedDisclosure,
  signDisclosureRequest,
  verifyComplianceBundle,
  type ComplianceChainReadClient,
  type CompliancePackPresenter,
  type FilePayloadVerifier,
} from "../../src/compliance/index.js";

const CHAIN_ID = 31337;
const STATE_MACHINE = "0x0000000000000000000000000000000000000404" as Address;
const IDENTITY_REGISTRY = "0x0000000000000000000000000000000000000405" as Address;
const ANCHOR_ADDRESS = "0x0000000000000000000000000000000000000999" as Address;
const KZ_ANCHORER = "0x0000000000000000000000000000000000000a88" as Address;
const b32 = (hex: string): Hex => `0x${hex.padStart(64, "0")}`;

const ATTESTED_AT_ISO = "2026-11-01T00:00:00.000Z";
const ATTESTED_AT_SEC = Math.floor(Date.parse(ATTESTED_AT_ISO) / 1000);
const ORDER_TS_SEC = ATTESTED_AT_SEC + 3600;
const EXPIRES_AT_ISO = "2027-11-01T00:00:00.000Z";

function provenanceAt(blockNumber: number, blockTimestamp = ORDER_TS_SEC): ChainProvenance {
  return {
    chainId: CHAIN_ID,
    contractAddress: STATE_MACHINE,
    blockNumber: String(blockNumber),
    blockTimestamp: String(blockTimestamp),
    transactionHash: b32(blockNumber.toString(16)),
    logIndex: 0,
  };
}

function proofAt(blockNumber: number, eventName: string, blockTimestamp = ORDER_TS_SEC) {
  return {
    ...provenanceAt(blockNumber, blockTimestamp),
    eventId: `${eventName}-${blockNumber}`,
    eventName,
    args: {},
  };
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function buildProofPackFixture(payload: Hex, fileKey = "report.pdf"): {
  readonly pack: StoreComplianceProofPack;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly orderId: Hex;
  readonly stageId: Hex;
  readonly sid: Hex;
  readonly docKey: string;
} {
  const planId = b32("10");
  const planHash = b32("11");
  const orderId = b32("20");
  const stageId = b32("30");
  const sid = b32("40");
  const sourceId = b32("50");
  const signalId = b32("60");
  const submitter = "0x0000000000000000000000000000000000000303" as Address;
  const prov = provenanceAt(100);

  const packBody = {
    schemaVersion: COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
    generatedAt: "2026-11-26T12:00:00.000Z",
    chainId: CHAIN_ID,
    asOfBlock: "100",
    rootOrder: { planId, orderId },
    plans: [
      {
        planId,
        planHash,
        attestations: [],
      },
    ],
    orders: [
      {
        planId,
        planHash,
        orderId,
        relationToRoot: "root" as const,
        registeredAt: prov,
        milestones: [
          {
            sourceId,
            signalId,
            stageId,
            submitter,
            payloadHash: b32("80"),
            provenance: prov,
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
        fileKey,
        payload,
        updatedAt: prov,
      },
    ],
  };

  const packHash = computeCanonicalPayloadHash(packBody);
  const pack: StoreComplianceProofPack = {
    ...packBody,
    packHash,
    disclosureReceipts: [],
  };
  return {
    pack,
    planId,
    planHash,
    orderId,
    stageId,
    sid,
    docKey: complianceDocumentContentKey({ planId, orderId, stageId, fileKey }),
  };
}

describe("pluggable FilePayloadVerifier and strict fail-closed verifyComplianceBundle", () => {
  it("verifies raw-keccak256 document bytes on match and rejects tampered bytes with exact error code", async () => {
    const authentic = new TextEncoder().encode("authentic-artifact-bytes");
    const tampered = new TextEncoder().encode("tampered-artifact-bytes");
    const contentHash = keccak256(authentic).toLowerCase() as Hex;
    const { pack, docKey } = buildProofPackFixture(contentHash);
    const fixedNow = new Date("2026-11-26T13:00:00.000Z");

    const bundle = await assembleComplianceBundle(pack, {
      fileContents: new Map([[docKey, authentic]]),
      now: () => fixedNow,
    });
    expect(bundle.schemaVersion).toBe(COMPLIANCE_BUNDLE_SCHEMA_VERSION);
    expect(bundle.assembledAt).toBe("2026-11-26T13:00:00.000Z");
    expect(bundle.presenterId).toBe("raw");
    expect(bundle.payloadVerificationScheme).toBe(rawKeccak256FilePayloadVerifier.schemeId);
    expect(bundle.rawProofPack).toBe(pack);
    expect(bundle.verification.valid).toBe(true);

    const matched = await verifyComplianceBundle(bundle, {
      fileContents: new Map([[docKey, authentic]]),
      requireFileContents: true,
    });
    expect(matched.valid).toBe(true);
    expect(matched.errors).toEqual([]);
    expect(matched.proofPackResult.valid).toBe(true);
    expect(matched.proofPackResult.chainFactsVerified).toBe(false);
    expect(matched.matchedDocumentCount).toBe(1);
    expect(matched.unverifiedDocumentCount).toBe(0);
    expect(matched.mismatchedDocumentCount).toBe(0);
    expect(matched.documentVerifications).toHaveLength(1);
    expect(matched.documentVerifications[0]?.status).toBe("matched");
    expect(matched.payloadVerificationScheme).toBe("raw-keccak256");

    const mismatched = await verifyComplianceBundle(bundle, {
      fileContents: { [docKey.toUpperCase().replace(":REPORT.PDF", ":report.pdf")]: tampered },
    });
    expect(mismatched.valid).toBe(false);
    expect(mismatched.matchedDocumentCount).toBe(0);
    expect(mismatched.mismatchedDocumentCount).toBe(1);
    expect(mismatched.documentVerifications[0]?.status).toBe("mismatch");
    expect(mismatched.errors).toContain(`document_content_mismatch:${docKey}`);
  });

  it("supports custom Vault encrypted-handle FilePayloadVerifier for non-keccak on-chain payloads", async () => {
    const plaintext = new TextEncoder().encode("confidential-customs-manifest-v1");
    const tampered = new TextEncoder().encode("confidential-customs-manifest-v2");
    const handleJson = JSON.stringify({
      pt: await sha256Hex(plaintext),
      sz: plaintext.byteLength,
    });
    const vaultOnChainPayload = toHex(new TextEncoder().encode(handleJson));
    const { pack, docKey } = buildProofPackFixture(vaultOnChainPayload, "manifest.vault");

    const vaultHandleVerifier: FilePayloadVerifier = {
      schemeId: "vault-handle-sha256-v1",
      async verify(input) {
        const decodedBytes = fromHex(input.onChainPayload, "bytes");
        const parsed = JSON.parse(new TextDecoder().decode(decodedBytes)) as {
          readonly pt?: unknown;
          readonly sz?: unknown;
        };
        if (typeof parsed.pt !== "string" || typeof parsed.sz !== "number") {
          return false;
        }
        return (
          input.contentBytes.byteLength === parsed.sz &&
          (await sha256Hex(input.contentBytes)) === parsed.pt
        );
      },
    };

    const presenter: CompliancePackPresenter = {
      presenterId: "vault.v1",
      resolveFileResource: async () => ({
        title: "Encrypted Manifest",
        mimeType: "application/octet-stream",
        contentBytes: plaintext,
      }),
    };

    const bundle = await assembleComplianceBundle(pack, {
      presenter,
      filePayloadVerifier: vaultHandleVerifier,
    });
    expect(bundle.verification.valid).toBe(true);
    expect(bundle.payloadVerificationScheme).toBe("vault-handle-sha256-v1");
    expect(bundle.presentation?.fileResources[0]?.payloadVerificationScheme).toBe(
      "vault-handle-sha256-v1",
    );
    expect(bundle.presentation?.fileResources[0]?.contentHashMatches).toBe(true);

    const verifiedOk = await verifyComplianceBundle(bundle, {
      fileContents: new Map([[docKey, plaintext]]),
      filePayloadVerifier: vaultHandleVerifier,
      requireFileContents: true,
    });
    expect(verifiedOk.valid).toBe(true);
    expect(verifiedOk.matchedDocumentCount).toBe(1);
    expect(verifiedOk.documentVerifications[0]?.status).toBe("matched");
    expect(verifiedOk.payloadVerificationScheme).toBe("vault-handle-sha256-v1");

    const verifiedTampered = await verifyComplianceBundle(bundle, {
      fileContents: new Map([[docKey, tampered]]),
      filePayloadVerifier: vaultHandleVerifier,
    });
    expect(verifiedTampered.valid).toBe(false);
    expect(verifiedTampered.mismatchedDocumentCount).toBe(1);
    expect(verifiedTampered.documentVerifications[0]?.status).toBe("mismatch");
    expect(verifiedTampered.errors).toContain(`document_content_mismatch:${docKey}`);

    const wrongScheme = await verifyComplianceBundle(bundle, {
      fileContents: new Map([[docKey, plaintext]]),
    });
    expect(wrongScheme.valid).toBe(false);
    expect(wrongScheme.documentVerifications[0]?.status).toBe("mismatch");
    expect(wrongScheme.errors).toContain(`document_content_mismatch:${docKey}`);
  });

  it("never trusts forged contentHashMatches=true in bundle JSON without real fileContents and enforces structural fileResource bindings", async () => {
    const authentic = new TextEncoder().encode("authentic-artifact-bytes");
    const tampered = new TextEncoder().encode("forged-replacement-bytes");
    const contentHash = keccak256(authentic).toLowerCase() as Hex;
    const { pack, planId, orderId, stageId, docKey } = buildProofPackFixture(contentHash);

    const baseBundle = await assembleComplianceBundle(pack, {
      presenter: {
        presenterId: "generic.v1",
        resolveFileResource: async () => ({
          title: "Signed Report",
          mimeType: "application/pdf",
          contentBytes: authentic,
        }),
      },
    });
    expect(baseBundle.presentation?.fileResources[0]?.contentHashMatches).toBe(true);

    const serializedRoundTrip = JSON.parse(JSON.stringify(baseBundle)) as typeof baseBundle;

    const withoutContent = await verifyComplianceBundle(serializedRoundTrip);
    expect(withoutContent.valid).toBe(true);
    expect(withoutContent.matchedDocumentCount).toBe(0);
    expect(withoutContent.unverifiedDocumentCount).toBe(1);
    expect(withoutContent.mismatchedDocumentCount).toBe(0);
    expect(withoutContent.documentVerifications[0]?.status).toBe("unverified_no_content");

    const strictMissing = await verifyComplianceBundle(serializedRoundTrip, {
      requireFileContents: true,
    });
    expect(strictMissing.valid).toBe(false);
    expect(strictMissing.unverifiedDocumentCount).toBe(1);
    expect(strictMissing.documentVerifications[0]?.status).toBe("unverified_no_content");
    expect(strictMissing.errors).toContain(`document_content_missing:${docKey}`);

    const forgedFlagWithTamperedBytes = await verifyComplianceBundle(serializedRoundTrip, {
      fileContents: new Map([[docKey, tampered]]),
    });
    expect(forgedFlagWithTamperedBytes.valid).toBe(false);
    expect(forgedFlagWithTamperedBytes.mismatchedDocumentCount).toBe(1);
    expect(forgedFlagWithTamperedBytes.documentVerifications[0]?.status).toBe("mismatch");
    expect(forgedFlagWithTamperedBytes.errors).toContain(`document_content_mismatch:${docKey}`);

    const injectedResource = await verifyComplianceBundle({
      ...serializedRoundTrip,
      presentation: {
        ...serializedRoundTrip.presentation!,
        fileResources: [
          {
            planId,
            orderId,
            stageId,
            fileKey: "injected.pdf",
            expectedPayloadHash: contentHash,
            title: "Injected",
          },
        ],
      },
    });
    expect(injectedResource.valid).toBe(false);
    expect(injectedResource.errors).toContain("bundle_file_resource_not_in_proof_pack:injected.pdf");

    const badExpectedHash = await verifyComplianceBundle({
      ...serializedRoundTrip,
      presentation: {
        ...serializedRoundTrip.presentation!,
        fileResources: [
          {
            ...serializedRoundTrip.presentation!.fileResources[0]!,
            expectedPayloadHash: b32("dead"),
          },
        ],
      },
    });
    expect(badExpectedHash.valid).toBe(false);
    expect(badExpectedHash.errors).toContain(
      "bundle_file_resource_expected_hash_mismatch:report.pdf",
    );

    const duplicateResource = await verifyComplianceBundle({
      ...serializedRoundTrip,
      presentation: {
        ...serializedRoundTrip.presentation!,
        fileResources: [
          serializedRoundTrip.presentation!.fileResources[0]!,
          {
            ...serializedRoundTrip.presentation!.fileResources[0]!,
            planId: planId.toUpperCase() as Hex,
          },
        ],
      },
    });
    expect(duplicateResource.valid).toBe(false);
    expect(duplicateResource.errors).toContain("bundle_file_resource_duplicate:report.pdf");

    const truthyNonBooleanVerifier: FilePayloadVerifier = {
      schemeId: "buggy-truthy",
      verify: () => "ok" as unknown as boolean,
    };
    const truthyRejected = await verifyComplianceBundle(serializedRoundTrip, {
      fileContents: new Map([[docKey, authentic]]),
      filePayloadVerifier: truthyNonBooleanVerifier,
    });
    expect(truthyRejected.valid).toBe(false);
    expect(truthyRejected.mismatchedDocumentCount).toBe(1);
    expect(truthyRejected.documentVerifications[0]?.status).toBe("mismatch");
    expect(truthyRejected.errors).toContain(`document_content_mismatch:${docKey}`);

    const duplicateFingerprintPackBody = {
      ...pack,
      documentFingerprints: [
        pack.documentFingerprints[0]!,
        {
          ...pack.documentFingerprints[0]!,
          planId: planId.toUpperCase() as Hex,
        },
      ],
    };
    const { packHash: _oldHash, disclosureReceipts: _oldReceipts, ...dupBody } =
      duplicateFingerprintPackBody;
    const dupFpPack: StoreComplianceProofPack = {
      ...dupBody,
      packHash: computeCanonicalPayloadHash(dupBody),
      disclosureReceipts: [],
    };
    const dupFpBundle = await assembleComplianceBundle(dupFpPack);
    const dupFpVerified = await verifyComplianceBundle(dupFpBundle);
    expect(dupFpVerified.valid).toBe(false);
    expect(dupFpVerified.errors).toContain(`bundle_document_fingerprint_duplicate:${docKey}`);
  });
});

describe("client-side federated multi-store assembly (assembleMultiStoreComplianceBundle)", () => {
  it("assembles a cross-border Dock pack across CN-Store, KZ-Store, and an offline store, passing decode + full verifyComplianceBundle", async () => {
    const publisherCn = privateKeyToAccount(generatePrivateKey());
    const publisherKz = privateKeyToAccount(generatePrivateKey());
    const cnCa = privateKeyToAccount(generatePrivateKey());
    const kzCa = privateKeyToAccount(generatePrivateKey());
    const garbageCa = privateKeyToAccount(generatePrivateKey());
    const dealerAcct = privateKeyToAccount(generatePrivateKey());
    const brokerAcct = privateKeyToAccount(generatePrivateKey());
    const viewerAcct = privateKeyToAccount(generatePrivateKey());

    const planCn = b32("1001");
    const planHashCn = b32("100a");
    const orderCn = b32("01");
    const stageDealer = b32("1101");

    const planKz = b32("2002");
    const planHashKz = b32("200b");
    const orderKz = b32("02");
    const stageCustoms = b32("2202");

    const sidDealer = b32("aa01");
    const sidBroker = b32("bb02");
    const sidViewer = b32("cc03");

    const contractBytes = new TextEncoder().encode("cn-vehicle-export-contract");
    const customsBytes = new TextEncoder().encode("kz-customs-clearance-declaration");
    const contractPayload = keccak256(contractBytes).toLowerCase() as Hex;
    const customsPayload = keccak256(customsBytes).toLowerCase() as Hex;

    const dockLink: ChainOrderDockLink = {
      linkId: b32("d001"),
      dkid: b32("d002"),
      fromPlanId: planCn,
      fromOrderId: orderCn,
      toPlanId: planKz,
      toOrderId: orderKz,
      toStageId: stageCustoms,
      toConsent: publisherKz.address.toLowerCase() as Address,
      boundAt: String(ORDER_TS_SEC),
      linkedAt: provenanceAt(205),
      proof: proofAt(205, "LinkBound"),
    };

    const cnOrderProjection: ChainOrderProjection = {
      orderId: orderCn,
      chainId: CHAIN_ID,
      contractAddress: STATE_MACHINE,
      planId: planCn,
      planHash: planHashCn,
      status: "registered",
      signals: {
        s1: {
          orderId: orderCn,
          sourceId: b32("51"),
          signalId: b32("61"),
          payloadHash: b32("71"),
          idempotencyKey: b32("81"),
          submitter: dealerAcct.address.toLowerCase() as Address,
          factStageId: stageDealer,
          submittedAt: provenanceAt(201),
          proof: proofAt(201, "SignalSubmitted"),
        },
      },
      stageMaterializations: {},
      stageSupplierAssignments: {
        [stageDealer]: {
          orderId: orderCn,
          targetStageId: stageDealer,
          supplierId: sidDealer,
          patchNonce: "0",
          supplierAccount: dealerAcct.address.toLowerCase() as Address,
          updatedAt: provenanceAt(200),
          proof: proofAt(200, "StageSupplierAssigned"),
        },
      },
      stageFiles: {
        [stageDealer]: {
          planId: planCn,
          orderId: orderCn,
          targetStageId: stageDealer,
          files: {
            "sales-contract.pdf": {
              key: "sales-contract.pdf",
              payload: contractPayload,
              updatedAt: provenanceAt(202),
              proof: proofAt(202, "StageFileWritten"),
            },
          },
          updatedAt: provenanceAt(202),
          proof: proofAt(202, "StageFileWritten"),
        },
      },
      hooks: {},
      dockLinks: { incoming: [], outgoing: [dockLink] },
      timeline: [],
      proof: [],
      registeredAt: provenanceAt(200),
      updatedAt: provenanceAt(205),
    };

    const kzOrderProjection: ChainOrderProjection = {
      orderId: orderKz,
      chainId: CHAIN_ID,
      contractAddress: STATE_MACHINE,
      planId: planKz,
      planHash: planHashKz,
      status: "registered",
      signals: {
        s2: {
          orderId: orderKz,
          sourceId: b32("52"),
          signalId: b32("62"),
          payloadHash: b32("72"),
          idempotencyKey: b32("82"),
          submitter: brokerAcct.address.toLowerCase() as Address,
          factStageId: stageCustoms,
          submittedAt: provenanceAt(210),
          proof: proofAt(210, "SignalSubmitted"),
        },
      },
      stageMaterializations: {},
      stageSupplierAssignments: {
        [stageCustoms]: {
          orderId: orderKz,
          targetStageId: stageCustoms,
          supplierId: sidBroker,
          patchNonce: "0",
          supplierAccount: brokerAcct.address.toLowerCase() as Address,
          updatedAt: provenanceAt(206),
          proof: proofAt(206, "StageSupplierAssigned"),
        },
      },
      stageFiles: {
        [stageCustoms]: {
          planId: planKz,
          orderId: orderKz,
          targetStageId: stageCustoms,
          files: {
            "customs-decl.pdf": {
              key: "customs-decl.pdf",
              payload: customsPayload,
              updatedAt: provenanceAt(211),
              proof: proofAt(211, "StageFileWritten"),
            },
          },
          updatedAt: provenanceAt(211),
          proof: proofAt(211, "StageFileWritten"),
        },
      },
      hooks: {},
      dockLinks: { incoming: [dockLink], outgoing: [] },
      timeline: [],
      proof: [],
      registeredAt: provenanceAt(206),
      updatedAt: provenanceAt(211),
    };

    const onChainPlanCn: ChainOnChainPlan = {
      chainId: CHAIN_ID,
      planId: planCn,
      stateMachineAddress: STATE_MACHINE,
      planHash: planHashCn,
      hookCount: "1",
      publisher: publisherCn.address.toLowerCase() as Address,
      selectorBindings: [],
      signalCapabilities: [],
      supplierBindings: [],
      registeredAt: provenanceAt(190),
      updatedAt: provenanceAt(190),
      proof: proofAt(190, "PlanFinalized"),
    };
    const onChainPlanKz: ChainOnChainPlan = {
      chainId: CHAIN_ID,
      planId: planKz,
      stateMachineAddress: STATE_MACHINE,
      planHash: planHashKz,
      hookCount: "1",
      publisher: publisherKz.address.toLowerCase() as Address,
      selectorBindings: [],
      signalCapabilities: [],
      supplierBindings: [],
      registeredAt: provenanceAt(191),
      updatedAt: provenanceAt(191),
      proof: proofAt(191, "PlanFinalized"),
    };

    const onChainSuppliers: readonly ChainOnChainSupplier[] = [
      {
        chainId: CHAIN_ID,
        registryAddress: IDENTITY_REGISTRY,
        sid: sidDealer,
        account: dealerAcct.address.toLowerCase() as Address,
        onChainStatus: "active",
        registeredAt: provenanceAt(180),
        updatedAt: provenanceAt(180),
      },
      {
        chainId: CHAIN_ID,
        registryAddress: IDENTITY_REGISTRY,
        sid: sidBroker,
        account: brokerAcct.address.toLowerCase() as Address,
        onChainStatus: "active",
        registeredAt: provenanceAt(181),
        updatedAt: provenanceAt(181),
      },
    ];

    const chainReadClient: ComplianceChainReadClient = {
      async getOrderByPlan(pId, oId) {
        if (pId.toLowerCase() === planCn && oId.toLowerCase() === orderCn) {
          return {
            order: cnOrderProjection,
            meta: { syncStatus: "current", scannedThroughBlock: "212" },
          };
        }
        if (pId.toLowerCase() === planKz && oId.toLowerCase() === orderKz) {
          return {
            order: kzOrderProjection,
            meta: { syncStatus: "current", scannedThroughBlock: "212" },
          };
        }
        throw Object.assign(new Error("not found"), { code: "not_found", status: 404 });
      },
      async listPlans(query) {
        const ids = new Set((query?.planIds ?? []).map((id) => id.toLowerCase()));
        return [onChainPlanCn, onChainPlanKz].filter((p) => ids.has(p.planId.toLowerCase()));
      },
      async listSuppliers(query) {
        const sids = new Set((query?.sids ?? []).map((s) => s.toLowerCase()));
        return onChainSuppliers.filter((s) => sids.has(s.sid.toLowerCase()));
      },
    };

    const descriptorHashCn = b32("d101");
    const descriptorCn: StoreZhixuDescriptor = {
      version: 1,
      displayName: "CN Auto Export Zhixu",
      regions: ["CN"],
      categories: ["trade"],
      capabilities: ["export"],
      descriptorUri: "ipfs://cn-auto-export-v1",
      descriptorHash: descriptorHashCn,
      registeredBy: publisherCn.address.toLowerCase() as Address,
      signature: await publisherCn.signTypedData(
        buildZhixuRecordTypedData({
          chainId: CHAIN_ID,
          planId: planCn,
          planHash: planHashCn,
          version: 1,
          displayName: "CN Auto Export Zhixu",
          regions: ["CN"],
          categories: ["trade"],
          capabilities: ["export"],
          descriptorUri: "ipfs://cn-auto-export-v1",
          descriptorHash: descriptorHashCn,
          registeredBy: publisherCn.address,
        }),
      ),
      createdAt: ATTESTED_AT_ISO,
    };

    const descriptorHashKz = b32("d202");
    const descriptorKz: StoreZhixuDescriptor = {
      version: 1,
      displayName: "KZ Customs Clearance Zhixu",
      regions: ["KZ"],
      categories: ["customs"],
      capabilities: ["clear"],
      descriptorUri: "ipfs://kz-customs-v1",
      descriptorHash: descriptorHashKz,
      registeredBy: publisherKz.address.toLowerCase() as Address,
      signature: await publisherKz.signTypedData(
        buildZhixuRecordTypedData({
          chainId: CHAIN_ID,
          planId: planKz,
          planHash: planHashKz,
          version: 1,
          displayName: "KZ Customs Clearance Zhixu",
          regions: ["KZ"],
          categories: ["customs"],
          capabilities: ["clear"],
          descriptorUri: "ipfs://kz-customs-v1",
          descriptorHash: descriptorHashKz,
          registeredBy: publisherKz.address,
        }),
      ),
      createdAt: ATTESTED_AT_ISO,
    };

    const buildKyz = async (
      planId: Hex,
      planHash: Hex,
      descriptorHash: Hex,
      signer: ReturnType<typeof privateKeyToAccount>,
      attestedAt = ATTESTED_AT_ISO,
      expiresAt = EXPIRES_AT_ISO,
    ): Promise<StoreZhixuAttestation> => {
      const proofHash = b32("5a");
      const signature = await signer.signTypedData(
        buildZhixuAttestationRecordTypedData({
          chainId: CHAIN_ID,
          planId,
          planHash,
          descriptorHash,
          version: 1,
          attesterName: "National CA",
          level: "kyz-1",
          status: "attested",
          attestedAt,
          expiresAt,
          proofHash,
          attesterAccount: signer.address,
        }),
      );
      return {
        attestationUid: computeZhixuAttestationUid({
          chainId: CHAIN_ID,
          planId,
          planHash,
          descriptorHash,
          attesterAccount: signer.address,
          version: 1,
          proofHash,
        }),
        version: 1,
        descriptorHash,
        attesterAccount: signer.address.toLowerCase() as Address,
        attesterName: "National CA",
        level: "kyz-1",
        status: "attested",
        attestedAt,
        expiresAt,
        proofHash,
        signature,
        createdAt: attestedAt,
      };
    };

    const kyzCn = await buildKyz(planCn, planHashCn, descriptorHashCn, cnCa);
    const garbageExpiredKyz = await buildKyz(
      planCn,
      planHashCn,
      descriptorHashCn,
      garbageCa,
      "2020-01-01T00:00:00.000Z",
      "2020-01-02T00:00:00.000Z",
    );
    const kyzKz = await buildKyz(planKz, planHashKz, descriptorHashKz, kzCa);

    const buildSupplierProfile = async (
      sid: Hex,
      signer: ReturnType<typeof privateKeyToAccount>,
      displayName: string,
      visibility: "public" | "private",
    ): Promise<StoreSupplierProfile> => ({
      version: 1,
      entityType: "organization",
      visibility,
      displayName,
      regions: [visibility === "public" ? "CN" : "KZ"],
      categories: ["trade"],
      capabilities: ["execute"],
      registeredBy: signer.address.toLowerCase() as Address,
      signature: await signer.signTypedData(
        buildSupplierProfileRecordTypedData({
          chainId: CHAIN_ID,
          sid,
          version: 1,
          entityType: "organization",
          displayName,
          regions: [visibility === "public" ? "CN" : "KZ"],
          categories: ["trade"],
          capabilities: ["execute"],
          visibility,
          registeredBy: signer.address,
        }),
      ),
      createdAt: ATTESTED_AT_ISO,
    });

    const buildSupplierKyb = async (
      sid: Hex,
      signer: ReturnType<typeof privateKeyToAccount>,
    ): Promise<StoreSupplierKybAttestation> => {
      const proofHash = b32("6b");
      const signature = await signer.signTypedData(
        buildSupplierKybAttestationRecordTypedData({
          chainId: CHAIN_ID,
          sid,
          version: 1,
          registrarName: "Regional CA",
          level: "kyb-tier-1",
          status: "attested",
          attestedAt: ATTESTED_AT_ISO,
          expiresAt: EXPIRES_AT_ISO,
          proofHash,
          registrarAccount: signer.address,
        }),
      );
      return {
        attestationUid: computeKybAttestationUid({
          chainId: CHAIN_ID,
          sid,
          registrarAccount: signer.address,
          version: 1,
          proofHash,
        }),
        version: 1,
        registrarAccount: signer.address.toLowerCase() as Address,
        registrarName: "Regional CA",
        level: "kyb-tier-1",
        status: "attested",
        attestedAt: ATTESTED_AT_ISO,
        expiresAt: EXPIRES_AT_ISO,
        proofHash,
        signature,
        createdAt: ATTESTED_AT_ISO,
      };
    };

    const dealerProfile = await buildSupplierProfile(sidDealer, dealerAcct, "CN Auto Dealer", "public");
    const dealerKyb = await buildSupplierKyb(sidDealer, cnCa);
    const brokerProfile = await buildSupplierProfile(sidBroker, brokerAcct, "KZ Customs Broker", "private");
    const brokerKyb = await buildSupplierKyb(sidBroker, kzCa);

    const buildAnchoredReceipt = (token: StoreDisclosureRequestToken): StoreDisclosureReceipt => {
      const salt = b32("91");
      const disclosedHash = computeCanonicalPayloadHash({ sid: sidBroker, orderId: orderKz });
      const leaf = computeDisclosureReceiptLeaf({
        chainId: CHAIN_ID,
        viewerSid: sidViewer,
        targetSid: ZERO_BYTES32,
        planId: planKz,
        orderId: orderKz,
        scope: "profile",
        disclosedHash,
        nonce: token.nonce,
        salt,
      });
      const tree = buildDisclosureMerkleTree([leaf, b32("92")]);
      return {
        receiptId: leaf,
        chainId: CHAIN_ID,
        viewerAccount: token.viewer.toLowerCase() as Address,
        viewerSid: sidViewer,
        targetSid: ZERO_BYTES32,
        planId: planKz,
        orderId: orderKz,
        scope: "profile",
        purpose: token.purpose,
        disclosedSids: [sidBroker],
        disclosedHash,
        salt,
        nonce: token.nonce,
        issuedAt: token.issuedAt,
        expiresAt: token.expiresAt,
        viewerSignature: token.signature,
        anchorRoot: tree.root,
        anchorer: KZ_ANCHORER,
        anchorTxHash: b32("93"),
        merkleProof: tree.proofs[0]!,
        createdAt: ATTESTED_AT_ISO,
      };
    };

    const unused = async (): Promise<never> => {
      throw new Error("unexpected_store_call");
    };

    const cnStore: StoreReadClient = {
      listSuppliers: unused,
      getSupplier: unused,
      getSupplierWithReceipt: unused,
      listDisclosureReceipts: unused,
      getPlan: unused,
      getVisibilityPolicy: unused,
      mirrorVisibilityPolicy: unused,
      async listPlans() {
        const entry: StorePlanCatalogEntry = {
          ...onChainPlanCn,
          descriptor: descriptorCn,
          attestations: [kyzCn, garbageExpiredKyz],
        };
        return [entry];
      },
      async listSuppliersWithReceipt(query) {
        if (query?.planId?.toLowerCase() === planCn) {
          return {
            suppliers: [
              {
                chainId: CHAIN_ID,
                sid: sidDealer,
                account: dealerAcct.address.toLowerCase() as Address,
                onChainStatus: "active",
                profile: dealerProfile,
                kybAttestations: [dealerKyb],
              },
            ],
          };
        }
        return { suppliers: [] };
      },
    };

    let issuedKzReceipt: StoreDisclosureReceipt | undefined;
    const kzStore: StoreReadClient = {
      listSuppliers: unused,
      getSupplier: unused,
      getSupplierWithReceipt: unused,
      listDisclosureReceipts: unused,
      getPlan: unused,
      getVisibilityPolicy: unused,
      mirrorVisibilityPolicy: unused,
      async listPlans() {
        const entry: StorePlanCatalogEntry = {
          ...onChainPlanKz,
          descriptor: descriptorKz,
          attestations: [kyzKz],
        };
        return [entry];
      },
      async listSuppliersWithReceipt(query) {
        if (query?.planId?.toLowerCase() === planKz) {
          if (typeof query.disclosureRequest !== "object" || query.disclosureRequest === null) {
            throw new StoreReadError("http", "disclosure required", {
              status: 403,
              serverErrorCode: "disclosure_request_required",
              retryable: false,
            });
          }
          issuedKzReceipt = buildAnchoredReceipt(query.disclosureRequest);
          return {
            suppliers: [
              {
                chainId: CHAIN_ID,
                sid: sidBroker,
                account: brokerAcct.address.toLowerCase() as Address,
                onChainStatus: "active",
                profile: brokerProfile,
                kybAttestations: [brokerKyb],
              },
            ],
            disclosureReceipt: issuedKzReceipt,
          };
        }
        return { suppliers: [] };
      },
    };

    const downStore: StoreReadClient = {
      listSuppliers: unused,
      getSupplier: unused,
      getSupplierWithReceipt: unused,
      listDisclosureReceipts: unused,
      getPlan: unused,
      getVisibilityPolicy: unused,
      mirrorVisibilityPolicy: unused,
      async listPlans() {
        throw new StoreReadError("timeout", "down store timed out on listPlans", {
          retryable: true,
        });
      },
      async listSuppliersWithReceipt() {
        throw new StoreReadError("timeout", "down store timed out on listSuppliers", {
          retryable: true,
        });
      },
    };

    const fileContents = new Map<string, Uint8Array>([
      [
        complianceDocumentContentKey({
          planId: planCn,
          orderId: orderCn,
          stageId: stageDealer,
          fileKey: "sales-contract.pdf",
        }),
        contractBytes,
      ],
      [
        complianceDocumentContentKey({
          planId: planKz,
          orderId: orderKz,
          stageId: stageCustoms,
          fileKey: "customs-decl.pdf",
        }),
        customsBytes,
      ],
    ]);

    const { bundle, storeErrors, truncated, truncationReasons } =
      await assembleMultiStoreComplianceBundle({
        chainReadClient,
        rootPlanId: planCn,
        rootOrderId: 1n,
        stores: [cnStore, kzStore, downStore],
        disclosureRequest: async ({ storeIndex, planId, orderId }) => {
          if (storeIndex !== 1 || planId.toLowerCase() !== planKz) {
            return undefined;
          }
          const signed = await signDisclosureRequest({
            signTypedData: (typedData) => viewerAcct.signTypedData(typedData),
            chainId: CHAIN_ID,
            viewer: viewerAcct.address,
            planId,
            orderId,
            scope: "profile",
            purpose: "cross_border_compliance_audit",
            nonce: b32("95"),
            nowSec: ORDER_TS_SEC,
          });
          return signed.token;
        },
        fileContents,
      });

    expect(truncated).toBe(false);
    expect(truncationReasons).toEqual([]);
    expect(storeErrors).toHaveLength(3);
    expect(storeErrors.every((err) => err.storeIndex === 2 && err.code === "timeout")).toBe(true);
    expect(storeErrors.map((err) => err.operation)).toEqual([
      "listPlans",
      "listSuppliers",
      "listSuppliers",
    ]);

    const decoded = decodeStoreComplianceProofPack(bundle.rawProofPack);
    expect(decoded.orders.map((o) => o.relationToRoot)).toEqual(["root", "linked"]);
    expect(decoded.dockLinks).toHaveLength(1);
    expect(decoded.plans).toHaveLength(2);
    expect(decoded.participants).toHaveLength(2);
    expect(decoded.documentFingerprints).toHaveLength(2);
    expect(decoded.disclosureReceipts).toHaveLength(1);
    expect(issuedKzReceipt).toBeDefined();

    const anchoredAt = ORDER_TS_SEC + 120;
    const anchorReader: ComplianceAnchorReader = {
      readContract: async ({ functionName }) => {
        if (functionName === "disclosureRootAnchoredAt") {
          return BigInt(anchoredAt);
        }
        return 0n;
      },
    };

    const verified = await verifyComplianceBundle(bundle, {
      trustedCaAddresses: [cnCa.address, kzCa.address],
      expectedAnchorers: [KZ_ANCHORER],
      anchorAddress: ANCHOR_ADDRESS,
      publicClient: anchorReader,
      fileContents,
      requireFileContents: true,
    });

    expect(verified.valid).toBe(true);
    expect(verified.errors).toEqual([]);
    expect(verified.proofPackResult.valid).toBe(true);
    expect(verified.proofPackResult.trustedCaChecked).toBe(true);
    expect(verified.proofPackResult.trustedPlanIds).toEqual([planCn, planKz]);
    expect(verified.proofPackResult.trustedParticipantSids).toEqual([sidDealer, sidBroker]);
    expect(verified.proofPackResult.untrustedParticipantSids).toEqual([]);
    expect(verified.proofPackResult.untrustedPlanIds).toEqual([]);
    expect(verified.proofPackResult.disclosureReceiptAnchoredAtById).toEqual({
      [issuedKzReceipt!.receiptId]: anchoredAt,
    });
    expect(
      verified.proofPackResult.disclosureReceiptVerificationsById[
        issuedKzReceipt!.receiptId.toLowerCase()
      ],
    ).toEqual({
      valid: true,
      errors: [],
      anchoredAt,
    });
    expect(verified.matchedDocumentCount).toBe(2);
    expect(verified.unverifiedDocumentCount).toBe(0);
    expect(verified.mismatchedDocumentCount).toBe(0);

    const depthZero = await assembleMultiStoreComplianceBundle({
      chainReadClient,
      rootPlanId: planCn,
      rootOrderId: "1",
      stores: [],
      maxDepth: 0,
    });
    expect(depthZero.bundle.rawProofPack.orders).toHaveLength(1);
    expect(depthZero.bundle.rawProofPack.dockLinks).toEqual([]);
    expect(depthZero.truncated).toBe(true);
    expect(depthZero.truncationReasons).toEqual(["max_depth_reached:0"]);

    const maxOrdersOne = await assembleMultiStoreComplianceBundle({
      chainReadClient,
      rootPlanId: planCn,
      rootOrderId: orderCn,
      stores: [],
      maxOrders: 1,
    });
    expect(maxOrdersOne.bundle.rawProofPack.orders).toHaveLength(1);
    expect(maxOrdersOne.truncated).toBe(true);
    expect(maxOrdersOne.truncationReasons).toEqual(["max_orders_reached:1"]);

    await expect(
      assembleMultiStoreComplianceBundle({
        chainReadClient,
        rootPlanId: planCn,
        rootOrderId: 1n,
        stores: [],
        maxDepth: 17,
      }),
    ).rejects.toThrow("invalid_max_depth");

    await expect(
      assembleMultiStoreComplianceBundle({
        chainReadClient,
        rootPlanId: planCn,
        rootOrderId: 1n,
        stores: [],
        maxOrders: 129,
      }),
    ).rejects.toThrow("invalid_max_orders");
  });

  it("discards forged store records and fake onChainRevokedAt before merge, blocks unverified EIP-1271 descriptor/profile fallbacks, and supports publicClient EIP-1271 descriptors", async () => {
    const publisher = privateKeyToAccount(generatePrivateKey());
    const ca = privateKeyToAccount(generatePrivateKey());
    const supplier = privateKeyToAccount(generatePrivateKey());
    const viewer = privateKeyToAccount(generatePrivateKey());

    const planId = b32("3001");
    const planHash = b32("300a");
    const orderId = b32("03");
    const stageId = b32("3101");
    const sid = b32("3201");

    const orderProj: ChainOrderProjection = {
      orderId,
      chainId: CHAIN_ID,
      contractAddress: STATE_MACHINE,
      planId,
      planHash,
      status: "registered",
      signals: {
        s1: {
          orderId,
          sourceId: b32("51"),
          signalId: b32("61"),
          payloadHash: b32("71"),
          idempotencyKey: b32("81"),
          submitter: supplier.address.toLowerCase() as Address,
          factStageId: stageId,
          submittedAt: provenanceAt(301),
          proof: proofAt(301, "SignalSubmitted"),
        },
      },
      stageMaterializations: {},
      stageSupplierAssignments: {
        [stageId]: {
          orderId,
          targetStageId: stageId,
          supplierId: sid,
          patchNonce: "0",
          supplierAccount: supplier.address.toLowerCase() as Address,
          updatedAt: provenanceAt(300),
          proof: proofAt(300, "StageSupplierAssigned"),
        },
      },
      stageFiles: {},
      hooks: {},
      timeline: [],
      proof: [],
      registeredAt: provenanceAt(300),
      updatedAt: provenanceAt(301),
    };

    const onChainPlan: ChainOnChainPlan = {
      chainId: CHAIN_ID,
      planId,
      stateMachineAddress: STATE_MACHINE,
      planHash,
      hookCount: "1",
      publisher: publisher.address.toLowerCase() as Address,
      selectorBindings: [],
      signalCapabilities: [],
      supplierBindings: [],
      registeredAt: provenanceAt(290),
      updatedAt: provenanceAt(290),
      proof: proofAt(290, "PlanFinalized"),
    };

    const onChainSupplier: ChainOnChainSupplier = {
      chainId: CHAIN_ID,
      registryAddress: IDENTITY_REGISTRY,
      sid,
      account: supplier.address.toLowerCase() as Address,
      onChainStatus: "active",
      registeredAt: provenanceAt(280),
      updatedAt: provenanceAt(280),
    };

    const chainReadClient: ComplianceChainReadClient = {
      async getOrderByPlan() {
        return { order: orderProj, meta: { syncStatus: "current", scannedThroughBlock: "302" } };
      },
      async listPlans() {
        return [onChainPlan];
      },
      async listSuppliers() {
        return [onChainSupplier];
      },
    };

    const descriptorHash = b32("3301");
    const honestDescriptor: StoreZhixuDescriptor = {
      version: 1,
      displayName: "Honest Plan v1",
      regions: ["CN"],
      categories: ["trade"],
      capabilities: ["ship"],
      descriptorUri: "ipfs://honest-v1",
      descriptorHash,
      registeredBy: publisher.address.toLowerCase() as Address,
      signature: await publisher.signTypedData(
        buildZhixuRecordTypedData({
          chainId: CHAIN_ID,
          planId,
          planHash,
          version: 1,
          displayName: "Honest Plan v1",
          regions: ["CN"],
          categories: ["trade"],
          capabilities: ["ship"],
          descriptorUri: "ipfs://honest-v1",
          descriptorHash,
          registeredBy: publisher.address,
        }),
      ),
      createdAt: ATTESTED_AT_ISO,
    };
    const unverifiedContractDescriptor: StoreZhixuDescriptor = {
      ...honestDescriptor,
      version: 99,
      displayName: "Unverified Contract Sig v99",
      signature: ("0x" + "ab".repeat(96)) as Hex,
    };

    const honestProfile: StoreSupplierProfile = {
      version: 1,
      entityType: "organization",
      visibility: "public",
      displayName: "Honest Supplier v1",
      regions: ["CN"],
      categories: ["trade"],
      capabilities: ["ship"],
      registeredBy: supplier.address.toLowerCase() as Address,
      signature: await supplier.signTypedData(
        buildSupplierProfileRecordTypedData({
          chainId: CHAIN_ID,
          sid,
          version: 1,
          entityType: "organization",
          displayName: "Honest Supplier v1",
          regions: ["CN"],
          categories: ["trade"],
          capabilities: ["ship"],
          visibility: "public",
          registeredBy: supplier.address,
        }),
      ),
      createdAt: ATTESTED_AT_ISO,
    };
    const unverifiedContractProfile: StoreSupplierProfile = {
      ...honestProfile,
      version: 99,
      displayName: "Unverified Contract Profile v99",
      signature: ("0x" + "cd".repeat(96)) as Hex,
    };

    const kyzProofHash = b32("3401");
    const honestKyz: StoreZhixuAttestation = {
      attestationUid: computeZhixuAttestationUid({
        chainId: CHAIN_ID,
        planId,
        planHash,
        descriptorHash,
        attesterAccount: ca.address,
        version: 1,
        proofHash: kyzProofHash,
      }),
      version: 1,
      descriptorHash,
      attesterAccount: ca.address.toLowerCase() as Address,
      attesterName: "Trusted CA",
      level: "tier-1",
      status: "attested",
      attestedAt: ATTESTED_AT_ISO,
      expiresAt: EXPIRES_AT_ISO,
      proofHash: kyzProofHash,
      signature: await ca.signTypedData(
        buildZhixuAttestationRecordTypedData({
          chainId: CHAIN_ID,
          planId,
          planHash,
          descriptorHash,
          version: 1,
          attesterName: "Trusted CA",
          level: "tier-1",
          status: "attested",
          attestedAt: ATTESTED_AT_ISO,
          expiresAt: EXPIRES_AT_ISO,
          proofHash: kyzProofHash,
          attesterAccount: ca.address,
        }),
      ),
      createdAt: ATTESTED_AT_ISO,
    };
    const forgedKyz: StoreZhixuAttestation = {
      ...honestKyz,
      version: 2,
      attestationUid: b32("bad1"),
      signature: `0x${"11".repeat(65)}` as Hex,
    };

    const kybProofHash = b32("3501");
    const honestKyb: StoreSupplierKybAttestation = {
      attestationUid: computeKybAttestationUid({
        chainId: CHAIN_ID,
        sid,
        registrarAccount: ca.address,
        version: 1,
        proofHash: kybProofHash,
      }),
      version: 1,
      registrarAccount: ca.address.toLowerCase() as Address,
      registrarName: "Trusted CA",
      level: "tier-1",
      status: "attested",
      attestedAt: ATTESTED_AT_ISO,
      expiresAt: EXPIRES_AT_ISO,
      proofHash: kybProofHash,
      signature: await ca.signTypedData(
        buildSupplierKybAttestationRecordTypedData({
          chainId: CHAIN_ID,
          sid,
          version: 1,
          registrarName: "Trusted CA",
          level: "tier-1",
          status: "attested",
          attestedAt: ATTESTED_AT_ISO,
          expiresAt: EXPIRES_AT_ISO,
          proofHash: kybProofHash,
          registrarAccount: ca.address,
        }),
      ),
      createdAt: ATTESTED_AT_ISO,
    };
    const fakeRevokedKyb: StoreSupplierKybAttestation = {
      ...honestKyb,
      status: "revoked",
      onChainRevokedAt: String(ORDER_TS_SEC - 10),
    };
    const forgedKyb: StoreSupplierKybAttestation = {
      ...honestKyb,
      version: 2,
      attestationUid: b32("bad2"),
      signature: `0x${"22".repeat(65)}` as Hex,
    };
    const forgedReceipt: StoreDisclosureReceipt = {
      receiptId: b32("bad3"),
      chainId: CHAIN_ID,
      viewerAccount: viewer.address.toLowerCase() as Address,
      viewerSid: b32("3601"),
      targetSid: sid,
      planId,
      orderId,
      scope: "profile",
      purpose: "forged_audit",
      disclosedSids: [sid],
      disclosedHash: b32("3602"),
      salt: b32("3603"),
      nonce: b32("3604"),
      issuedAt: ORDER_TS_SEC,
      expiresAt: ORDER_TS_SEC + 60,
      viewerSignature: `0x${"33".repeat(65)}` as Hex,
      createdAt: ATTESTED_AT_ISO,
    };

    const unused = async (): Promise<never> => {
      throw new Error("unexpected_store_call");
    };
    const honestStore: StoreReadClient = {
      listSuppliers: unused,
      getSupplier: unused,
      getSupplierWithReceipt: unused,
      listDisclosureReceipts: unused,
      getPlan: unused,
      getVisibilityPolicy: unused,
      mirrorVisibilityPolicy: unused,
      async listPlans() {
        return [{ ...onChainPlan, descriptor: honestDescriptor, attestations: [honestKyz] }];
      },
      async listSuppliersWithReceipt() {
        return {
          suppliers: [
            {
              chainId: CHAIN_ID,
              sid,
              account: supplier.address.toLowerCase() as Address,
              onChainStatus: "active",
              profile: honestProfile,
              kybAttestations: [honestKyb],
            },
          ],
        };
      },
    };
    const evilStore: StoreReadClient = {
      listSuppliers: unused,
      getSupplier: unused,
      getSupplierWithReceipt: unused,
      listDisclosureReceipts: unused,
      getPlan: unused,
      getVisibilityPolicy: unused,
      mirrorVisibilityPolicy: unused,
      async listPlans() {
        return [
          {
            ...onChainPlan,
            descriptor: unverifiedContractDescriptor,
            attestations: [forgedKyz],
          },
        ];
      },
      async listSuppliersWithReceipt() {
        return {
          suppliers: [
            {
              chainId: CHAIN_ID,
              sid,
              account: supplier.address.toLowerCase() as Address,
              onChainStatus: "active",
              profile: unverifiedContractProfile,
              kybAttestations: [forgedKyb, fakeRevokedKyb],
            },
          ],
          disclosureReceipt: forgedReceipt,
        };
      },
    };

    for (const orderedStores of [
      [honestStore, evilStore],
      [evilStore, honestStore],
    ]) {
      const assembled = await assembleMultiStoreComplianceBundle({
        chainReadClient,
        rootPlanId: planId,
        rootOrderId: orderId,
        stores: orderedStores,
      });

      expect(assembled.bundle.rawProofPack.plans[0]?.descriptor?.displayName).toBe(
        "Honest Plan v1",
      );
      expect(assembled.bundle.rawProofPack.participants[0]?.profile?.displayName).toBe(
        "Honest Supplier v1",
      );
      expect(assembled.bundle.rawProofPack.plans[0]?.attestations).toHaveLength(1);
      expect(assembled.bundle.rawProofPack.participants[0]?.kybAttestations).toHaveLength(1);
      expect(assembled.bundle.rawProofPack.participants[0]?.kybAttestations[0]?.status).toBe(
        "attested",
      );
      expect(
        assembled.bundle.rawProofPack.participants[0]?.kybAttestations[0]?.onChainRevokedAt,
      ).toBeUndefined();
      expect(assembled.bundle.rawProofPack.disclosureReceipts).toEqual([]);
      expect(assembled.storeErrors.length).toBeGreaterThanOrEqual(4);

      const lightVerified = await verifyComplianceBundle(assembled.bundle, {
        trustedCaAddresses: [ca.address],
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: { readContract: async () => 0n },
      });
      expect(lightVerified.valid).toBe(true);
    }

    const eip1271Assembled = await assembleMultiStoreComplianceBundle({
      chainReadClient,
      rootPlanId: planId,
      rootOrderId: orderId,
      stores: [
        {
          ...honestStore,
          async listPlans() {
            return [
              {
                ...onChainPlan,
                descriptor: unverifiedContractDescriptor,
                attestations: [honestKyz],
              },
            ];
          },
        },
      ],
      verifyOptions: {
        anchorAddress: ANCHOR_ADDRESS,
        publicClient: {
          getCode: async () => "0x6001" as Hex,
          readContract: async ({ functionName }) =>
            functionName === "isValidSignature" ? "0x1626ba7e" : 0n,
        },
      },
    });
    expect(eip1271Assembled.bundle.rawProofPack.plans[0]?.descriptor?.displayName).toBe(
      "Unverified Contract Sig v99",
    );
  });

  it("merges static default stage suppliers from onChainPlan.supplierBindings, chunks >100 queries, enforces per-chunk disclosureRequest callbacks, and reports BFS 404/mismatch", async () => {
    const publisher = privateKeyToAccount(generatePrivateKey());
    const triggerAcct = privateKeyToAccount(generatePrivateKey());
    const patchedExecAcct = privateKeyToAccount(generatePrivateKey());
    const viewer = privateKeyToAccount(generatePrivateKey());

    const planId = b32("4001");
    const planHash = b32("400a");
    const orderId = b32("04");
    const triggerStageId = b32("4101");
    const execStageId = b32("4102");
    const sidTrigger = b32("4201");
    const sidDefaultExec = b32("4202");
    const sidPatchedExec = b32("4203");
    const sidCandidate = b32("4204");

    const missingNeighborPlanId = b32("4999");
    const missingNeighborOrderId = b32("99");
    const danglingLink: ChainOrderDockLink = {
      linkId: b32("4d01"),
      dkid: b32("4d02"),
      fromPlanId: planId,
      fromOrderId: orderId,
      toPlanId: missingNeighborPlanId,
      toOrderId: missingNeighborOrderId,
      toStageId: b32("4d03"),
      toConsent: publisher.address.toLowerCase() as Address,
      boundAt: String(ORDER_TS_SEC),
      linkedAt: provenanceAt(405),
      proof: proofAt(405, "LinkBound"),
    };

    const rootOrder: ChainOrderProjection = {
      orderId,
      chainId: CHAIN_ID,
      contractAddress: STATE_MACHINE,
      planId,
      planHash,
      status: "registered",
      signals: {
        birth: {
          orderId,
          sourceId: triggerStageId,
          signalId: b32("61"),
          payloadHash: b32("71"),
          idempotencyKey: b32("81"),
          submitter: triggerAcct.address.toLowerCase() as Address,
          factStageId: triggerStageId,
          submittedAt: provenanceAt(400),
          proof: proofAt(400, "SignalSubmitted"),
        },
      },
      stageMaterializations: {},
      stageSupplierAssignments: {
        [execStageId]: {
          orderId,
          targetStageId: execStageId,
          supplierId: sidPatchedExec,
          patchNonce: "1",
          supplierAccount: patchedExecAcct.address.toLowerCase() as Address,
          updatedAt: provenanceAt(401),
          proof: proofAt(401, "StageSupplierAssigned"),
        },
      },
      stageFiles: {},
      hooks: {},
      dockLinks: { incoming: [], outgoing: [danglingLink] },
      timeline: [],
      proof: [],
      registeredAt: provenanceAt(400),
      updatedAt: provenanceAt(405),
    };

    const onChainPlan: ChainOnChainPlan = {
      chainId: CHAIN_ID,
      planId,
      stateMachineAddress: STATE_MACHINE,
      planHash,
      hookCount: "2",
      publisher: publisher.address.toLowerCase() as Address,
      selectorBindings: [],
      signalCapabilities: [],
      supplierBindings: [
        { stageId: triggerStageId, supplierId: sidTrigger, kind: "default" },
        { stageId: execStageId, supplierId: sidDefaultExec, kind: "default" },
        { stageId: execStageId, supplierId: sidCandidate, kind: "candidate" },
      ],
      registeredAt: provenanceAt(390),
      updatedAt: provenanceAt(390),
      proof: proofAt(390, "PlanFinalized"),
    };

    const fetchedChainSupplierSids: string[] = [];
    const fetchedStoreSupplierSids: string[] = [];
    const baseChainClient: ComplianceChainReadClient = {
      async getOrderByPlan(pId, oId) {
        if (pId.toLowerCase() === planId && oId.toLowerCase() === orderId) {
          return { order: rootOrder, meta: { syncStatus: "current", scannedThroughBlock: "406" } };
        }
        throw Object.assign(new Error("not found"), { code: "not_found", status: 404 });
      },
      async listPlans() {
        return [onChainPlan];
      },
      async listSuppliers(query) {
        fetchedChainSupplierSids.push(...(query?.sids ?? []));
        return [
          {
            chainId: CHAIN_ID,
            registryAddress: IDENTITY_REGISTRY,
            sid: sidTrigger,
            account: triggerAcct.address.toLowerCase() as Address,
            onChainStatus: "active",
            registeredAt: provenanceAt(380),
            updatedAt: provenanceAt(380),
          },
          {
            chainId: CHAIN_ID,
            registryAddress: IDENTITY_REGISTRY,
            sid: sidPatchedExec,
            account: patchedExecAcct.address.toLowerCase() as Address,
            onChainStatus: "active",
            registeredAt: provenanceAt(381),
            updatedAt: provenanceAt(381),
          },
        ];
      },
    };

    const unused = async (): Promise<never> => {
      throw new Error("unexpected_store_call");
    };
    const trackingStore: StoreReadClient = {
      listSuppliers: unused,
      getSupplier: unused,
      getSupplierWithReceipt: unused,
      listDisclosureReceipts: unused,
      getPlan: unused,
      getVisibilityPolicy: unused,
      mirrorVisibilityPolicy: unused,
      async listPlans() {
        return [{ ...onChainPlan, attestations: [] }];
      },
      async listSuppliersWithReceipt(query) {
        fetchedStoreSupplierSids.push(...(query?.sids ?? []));
        return { suppliers: [] };
      },
    };

    const mergedDefaults = await assembleMultiStoreComplianceBundle({
      chainReadClient: baseChainClient,
      rootPlanId: planId,
      rootOrderId: orderId,
      stores: [trackingStore],
    });

    expect(mergedDefaults.truncated).toBe(true);
    expect(mergedDefaults.truncationReasons).toContain(
      `linked_order_not_found:${missingNeighborPlanId}:${missingNeighborOrderId}`,
    );
    const participantSids = mergedDefaults.bundle.rawProofPack.participants.map((p) => p.sid);
    expect(participantSids).toEqual([sidTrigger, sidPatchedExec]);
    expect(participantSids).not.toContain(sidDefaultExec);
    expect(participantSids).not.toContain(sidCandidate);
    expect(fetchedChainSupplierSids).toEqual([sidTrigger, sidPatchedExec]);
    expect(fetchedStoreSupplierSids).toEqual([sidTrigger, sidPatchedExec]);
    expect(mergedDefaults.bundle.verification.valid).toBe(true);

    const wrongChainNeighborClient: ComplianceChainReadClient = {
      ...baseChainClient,
      async getOrderByPlan(pId, oId) {
        if (pId.toLowerCase() === planId && oId.toLowerCase() === orderId) {
          return { order: rootOrder };
        }
        return {
          order: {
            ...rootOrder,
            chainId: CHAIN_ID + 1,
            planId: missingNeighborPlanId,
            orderId: missingNeighborOrderId,
          },
        };
      },
    };
    await expect(
      assembleMultiStoreComplianceBundle({
        chainReadClient: wrongChainNeighborClient,
        rootPlanId: planId,
        rootOrderId: orderId,
        stores: [],
      }),
    ).rejects.toThrow(
      `chain_neighbor_chain_id_mismatch:${missingNeighborPlanId}:${missingNeighborOrderId}`,
    );

    const wrongTargetNeighborClient: ComplianceChainReadClient = {
      ...baseChainClient,
      async getOrderByPlan(pId, oId) {
        if (pId.toLowerCase() === planId && oId.toLowerCase() === orderId) {
          return { order: rootOrder };
        }
        return {
          order: {
            ...rootOrder,
            planId: missingNeighborPlanId,
            orderId: b32("ffff"),
          },
        };
      },
    };
    await expect(
      assembleMultiStoreComplianceBundle({
        chainReadClient: wrongTargetNeighborClient,
        rootPlanId: planId,
        rootOrderId: orderId,
        stores: [],
      }),
    ).rejects.toThrow(
      `chain_neighbor_order_mismatch:${missingNeighborPlanId}:${missingNeighborOrderId}`,
    );

    const manyBindings = Array.from({ length: 105 }, (_, i) => ({
      stageId: b32(`50${(i + 1).toString(16).padStart(4, "0")}`),
      supplierId: b32(`60${(i + 1).toString(16).padStart(4, "0")}`),
      kind: "default" as const,
    }));
    const manyPlan: ChainOnChainPlan = {
      ...onChainPlan,
      supplierBindings: manyBindings,
    };
    const manyRootOrder: ChainOrderProjection = {
      ...rootOrder,
      signals: {},
      stageSupplierAssignments: {},
      dockLinks: { incoming: [], outgoing: [] },
    };
    const chainSupplierBatchSizes: number[] = [];
    const storePlanAttesterBatchSizes: number[] = [];
    const storeSupplierSidBatchSizes: number[] = [];
    const storeSupplierRegistrarBatchSizes: number[] = [];
    const seenDisclosureNonces: Hex[] = [];

    const chunkChainClient: ComplianceChainReadClient = {
      async getOrderByPlan() {
        return { order: manyRootOrder };
      },
      async listPlans() {
        return [manyPlan];
      },
      async listSuppliers(query) {
        chainSupplierBatchSizes.push(query?.sids?.length ?? 0);
        return (query?.sids ?? []).map((s, idx) => ({
          chainId: CHAIN_ID,
          registryAddress: IDENTITY_REGISTRY,
          sid: s as Hex,
          account: `0x${(idx + 1).toString(16).padStart(40, "0")}` as Address,
          onChainStatus: "active" as const,
          registeredAt: provenanceAt(380),
          updatedAt: provenanceAt(380),
        }));
      },
    };
    const chunkStore: StoreReadClient = {
      listSuppliers: unused,
      getSupplier: unused,
      getSupplierWithReceipt: unused,
      listDisclosureReceipts: unused,
      getPlan: unused,
      getVisibilityPolicy: unused,
      mirrorVisibilityPolicy: unused,
      async listPlans(query) {
        storePlanAttesterBatchSizes.push(query?.attesters?.length ?? 0);
        return [{ ...manyPlan, attestations: [] }];
      },
      async listSuppliersWithReceipt(query) {
        storeSupplierSidBatchSizes.push(query?.sids?.length ?? 0);
        storeSupplierRegistrarBatchSizes.push(query?.registrars?.length ?? 0);
        if (typeof query?.disclosureRequest === "object" && query.disclosureRequest !== null) {
          seenDisclosureNonces.push(query.disclosureRequest.nonce);
        }
        return { suppliers: [] };
      },
    };

    const manyFilters = Array.from(
      { length: 105 },
      (_, i) => `0x${(i + 1000).toString(16).padStart(40, "0")}` as Address,
    );
    let nonceCounter = 1;
    const chunkedRes = await assembleMultiStoreComplianceBundle({
      chainReadClient: chunkChainClient,
      rootPlanId: planId,
      rootOrderId: orderId,
      stores: [chunkStore],
      attesters: manyFilters,
      registrars: manyFilters,
      disclosureRequest: async ({ planId: pId, orderId: oId }) => {
        const nonce = b32((nonceCounter++).toString(16));
        const signed = await signDisclosureRequest({
          signTypedData: (typedData) => viewer.signTypedData(typedData),
          chainId: CHAIN_ID,
          viewer: viewer.address,
          planId: pId,
          orderId: oId,
          scope: "profile",
          purpose: "chunked_audit",
          nonce,
          nowSec: ORDER_TS_SEC,
        });
        return signed.token;
      },
    });
    expect(chunkedRes.bundle.rawProofPack.participants).toHaveLength(105);
    expect(chainSupplierBatchSizes).toEqual([100, 5]);
    expect(storePlanAttesterBatchSizes).toEqual([100, 5]);
    expect(storeSupplierSidBatchSizes).toEqual([100, 100, 5, 5]);
    expect(storeSupplierRegistrarBatchSizes).toEqual([100, 5, 100, 5]);
    expect(new Set(seenDisclosureNonces).size).toBe(4);

    const staticToken = await signDisclosureRequest({
      signTypedData: (typedData) => viewer.signTypedData(typedData),
      chainId: CHAIN_ID,
      viewer: viewer.address,
      planId,
      orderId,
      scope: "profile",
      purpose: "static_audit",
      nonce: b32("999"),
      nowSec: ORDER_TS_SEC,
    });
    await expect(
      assembleMultiStoreComplianceBundle({
        chainReadClient: chunkChainClient,
        rootPlanId: planId,
        rootOrderId: orderId,
        stores: [chunkStore],
        disclosureRequest: staticToken.token,
      }),
    ).rejects.toThrow("static_disclosure_request_cannot_be_reused_across_chunks");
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
      scope: "profile",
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
            "store read failed with HTTP 403 (onchain_disclosure_commitment_required): GET /store/suppliers",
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
      scope: "profile",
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
