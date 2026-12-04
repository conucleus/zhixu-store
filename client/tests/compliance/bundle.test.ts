// Unit and end-to-end invariants for compliance bundle assembly/verification:
// pluggable FilePayloadVerifier (raw-keccak256 + custom Vault JSON handle),
// strict fail-closed verification rejecting forged contentHashMatches JSON
// flags, client-side multi-store federated assembly with fail-closed revocation
// and receipt-anchor merging, static default binding merge, >100 chunking,
// and signed disclosure two-step commitment retry.

import { describe, expect, it, vi } from "vitest";
import { fromHex, keccak256, toHex, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type {
  ChainOnChainPlan,
  ChainOnChainSupplier,
  ChainOrderDockLink,
  ChainOrderProjection,
} from "@uvp-eth/chain-read-contract";
import {
  computeDisclosureCommitment,
  decodeStoreComplianceProofPack,
  hashCanonicalJson,
  type StoreDisclosureReceipt,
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
  type FilePayloadVerifier,
} from "../../src/compliance/index.js";
import {
  ATTESTED_AT_ISO,
  EXPIRES_AT_ISO,
  ORDER_TIMESTAMP_SEC,
  TEST_ANCHOR_ADDRESS,
  TEST_CHAIN_ID,
  b32,
  buildAnchoredReceiptFromToken,
  makeOnChainPlan,
  makeOnChainSupplier,
  makeOrderProjection,
  makeStoreClient,
  proofAt,
  provenanceAt,
  signDescriptorFixture,
  signDisclosureReceiptFixture,
  signKybFixture,
  signKyzFixture,
  signProfileFixture,
} from "../helpers/fixtures.js";

const KZ_ANCHORER = "0x0000000000000000000000000000000000000a88" as Address;

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function buildProofPackFixture(payload: Hex, fileKey = "report.pdf") {
  const planId = b32("10");
  const planHash = b32("11");
  const orderId = b32("20");
  const stageId = b32("30");
  const sid = b32("40");
  const submitter = "0x0000000000000000000000000000000000000303" as Address;
  const prov = provenanceAt(100, { blockTimestamp: ORDER_TIMESTAMP_SEC });

  const packBody = {
    schemaVersion: COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
    generatedAt: "2026-11-26T12:00:00.000Z",
    chainId: TEST_CHAIN_ID,
    asOfBlock: "100",
    rootOrder: { planId, orderId },
    plans: [{ planId, planHash, attestations: [] }],
    orders: [
      {
        planId,
        planHash,
        orderId,
        relationToRoot: "root" as const,
        registeredAt: prov,
        milestones: [
          {
            sourceId: b32("50"),
            signalId: b32("60"),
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
    documentFingerprints: [{ planId, orderId, stageId, fileKey, payload, updatedAt: prov }],
  };

  const pack: StoreComplianceProofPack = {
    ...packBody,
    packHash: hashCanonicalJson(packBody).toLowerCase() as Hex,
    disclosureReceipts: [],
  };
  return {
    pack,
    planId,
    orderId,
    stageId,
    docKey: complianceDocumentContentKey({ planId, orderId, stageId, fileKey }),
  };
}

describe("pluggable FilePayloadVerifier and strict fail-closed verifyComplianceBundle", () => {
  it("verifies raw-keccak256 document bytes on match and rejects tampered bytes", async () => {
    const authentic = new TextEncoder().encode("authentic-artifact-bytes");
    const tampered = new TextEncoder().encode("tampered-artifact-bytes");
    const { pack, docKey } = buildProofPackFixture(keccak256(authentic).toLowerCase() as Hex);
    const fixedNow = new Date("2026-11-26T13:00:00.000Z");

    const bundle = await assembleComplianceBundle(pack, {
      fileContents: new Map([[docKey, authentic]]),
      now: () => fixedNow,
    });
    expect(bundle.schemaVersion).toBe(COMPLIANCE_BUNDLE_SCHEMA_VERSION);
    expect(bundle.assembledAt).toBe("2026-11-26T13:00:00.000Z");
    expect(bundle.presenterId).toBe("raw");
    expect(bundle.payloadVerificationScheme).toBe(rawKeccak256FilePayloadVerifier.schemeId);
    expect(bundle.verification.valid).toBe(true);

    const matched = await verifyComplianceBundle(bundle, {
      fileContents: new Map([[docKey, authentic]]),
      requireFileContents: true,
    });
    expect(matched.valid).toBe(true);
    expect(matched.matchedDocumentCount).toBe(1);
    expect(matched.documentVerifications[0]?.status).toBe("matched");

    const mismatched = await verifyComplianceBundle(bundle, {
      fileContents: { [docKey.toUpperCase().replace(":REPORT.PDF", ":report.pdf")]: tampered },
    });
    expect(mismatched.valid).toBe(false);
    expect(mismatched.mismatchedDocumentCount).toBe(1);
    expect(mismatched.errors).toContain(`document_content_mismatch:${docKey}`);
  });

  it("supports custom Vault encrypted-handle FilePayloadVerifier for non-keccak payloads", async () => {
    const plaintext = new TextEncoder().encode("confidential-customs-manifest-v1");
    const tampered = new TextEncoder().encode("confidential-customs-manifest-v2");
    const handleJson = JSON.stringify({ pt: await sha256Hex(plaintext), sz: plaintext.byteLength });
    const { pack, docKey } = buildProofPackFixture(
      toHex(new TextEncoder().encode(handleJson)),
      "manifest.vault",
    );

    const vaultHandleVerifier: FilePayloadVerifier = {
      schemeId: "vault-handle-sha256-v1",
      async verify(input) {
        const parsed = JSON.parse(
          new TextDecoder().decode(fromHex(input.onChainPayload, "bytes")),
        ) as { readonly pt?: unknown; readonly sz?: unknown };
        return (
          typeof parsed.pt === "string" &&
          typeof parsed.sz === "number" &&
          input.contentBytes.byteLength === parsed.sz &&
          (await sha256Hex(input.contentBytes)) === parsed.pt
        );
      },
    };

    const bundle = await assembleComplianceBundle(pack, {
      presenter: {
        presenterId: "vault.v1",
        resolveFileResource: async () => ({
          title: "Encrypted Manifest",
          mimeType: "application/octet-stream",
          contentBytes: plaintext,
        }),
      },
      filePayloadVerifier: vaultHandleVerifier,
    });
    expect(bundle.verification.valid).toBe(true);
    expect(bundle.payloadVerificationScheme).toBe("vault-handle-sha256-v1");
    expect(bundle.presentation?.fileResources[0]?.contentHashMatches).toBe(true);

    const verifiedOk = await verifyComplianceBundle(bundle, {
      fileContents: new Map([[docKey, plaintext]]),
      filePayloadVerifier: vaultHandleVerifier,
      requireFileContents: true,
    });
    expect(verifiedOk.valid).toBe(true);
    expect(verifiedOk.matchedDocumentCount).toBe(1);

    const verifiedTampered = await verifyComplianceBundle(bundle, {
      fileContents: new Map([[docKey, tampered]]),
      filePayloadVerifier: vaultHandleVerifier,
    });
    expect(verifiedTampered.valid).toBe(false);
    expect(verifiedTampered.errors).toContain(`document_content_mismatch:${docKey}`);

    const wrongScheme = await verifyComplianceBundle(bundle, {
      fileContents: new Map([[docKey, plaintext]]),
    });
    expect(wrongScheme.valid).toBe(false);
    expect(wrongScheme.errors).toContain(`document_content_mismatch:${docKey}`);
  });

  it("never trusts forged contentHashMatches=true without real fileContents and enforces fileResource/fingerprint invariants", async () => {
    const authentic = new TextEncoder().encode("authentic-artifact-bytes");
    const tampered = new TextEncoder().encode("forged-replacement-bytes");
    const contentHash = keccak256(authentic).toLowerCase() as Hex;
    const { pack, planId, orderId, stageId, docKey } = buildProofPackFixture(contentHash);

    const baseBundle = await assembleComplianceBundle(pack, {
      presenter: {
        presenterId: "generic.v1",
        resolveFileResource: async () => ({ title: "Signed Report", contentBytes: authentic }),
      },
    });
    const roundTrip = JSON.parse(JSON.stringify(baseBundle)) as typeof baseBundle;

    const withoutContent = await verifyComplianceBundle(roundTrip);
    expect(withoutContent.valid).toBe(true);
    expect(withoutContent.unverifiedDocumentCount).toBe(1);
    expect(withoutContent.documentVerifications[0]?.status).toBe("unverified_no_content");

    const strictMissing = await verifyComplianceBundle(roundTrip, { requireFileContents: true });
    expect(strictMissing.valid).toBe(false);
    expect(strictMissing.errors).toContain(`document_content_missing:${docKey}`);

    const forgedFlag = await verifyComplianceBundle(roundTrip, {
      fileContents: new Map([[docKey, tampered]]),
    });
    expect(forgedFlag.valid).toBe(false);
    expect(forgedFlag.errors).toContain(`document_content_mismatch:${docKey}`);

    const injected = await verifyComplianceBundle({
      ...roundTrip,
      presentation: {
        ...roundTrip.presentation!,
        fileResources: [
          { planId, orderId, stageId, fileKey: "injected.pdf", expectedPayloadHash: contentHash, title: "Injected" },
        ],
      },
    });
    expect(injected.errors).toContain("bundle_file_resource_not_in_proof_pack:injected.pdf");

    const badExpectedHash = await verifyComplianceBundle({
      ...roundTrip,
      presentation: {
        ...roundTrip.presentation!,
        fileResources: [{ ...roundTrip.presentation!.fileResources[0]!, expectedPayloadHash: b32("dead") }],
      },
    });
    expect(badExpectedHash.errors).toContain("bundle_file_resource_expected_hash_mismatch:report.pdf");

    const duplicateResource = await verifyComplianceBundle({
      ...roundTrip,
      presentation: {
        ...roundTrip.presentation!,
        fileResources: [
          roundTrip.presentation!.fileResources[0]!,
          { ...roundTrip.presentation!.fileResources[0]!, planId: planId.toUpperCase() as Hex },
        ],
      },
    });
    expect(duplicateResource.errors).toContain("bundle_file_resource_duplicate:report.pdf");

    const truthyRejected = await verifyComplianceBundle(roundTrip, {
      fileContents: new Map([[docKey, authentic]]),
      filePayloadVerifier: { schemeId: "buggy-truthy", verify: () => "ok" as unknown as boolean },
    });
    expect(truthyRejected.valid).toBe(false);
    expect(truthyRejected.errors).toContain(`document_content_mismatch:${docKey}`);

    const { packHash: _h, disclosureReceipts: _r, ...body } = pack;
    const dupBody = {
      ...body,
      documentFingerprints: [
        pack.documentFingerprints[0]!,
        { ...pack.documentFingerprints[0]!, planId: planId.toUpperCase() as Hex },
      ],
    };
    const dupFpBundle = await assembleComplianceBundle({
      ...dupBody,
      packHash: hashCanonicalJson(dupBody).toLowerCase() as Hex,
      disclosureReceipts: [],
    });
    expect((await verifyComplianceBundle(dupFpBundle)).errors).toContain(
      `bundle_document_fingerprint_duplicate:${docKey}`,
    );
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
    const dockLink: ChainOrderDockLink = {
      linkId: b32("d001"),
      dkid: b32("d002"),
      fromPlanId: planCn,
      fromOrderId: orderCn,
      toPlanId: planKz,
      toOrderId: orderKz,
      toStageId: stageCustoms,
      toConsent: publisherKz.address.toLowerCase() as Address,
      boundAt: String(ORDER_TIMESTAMP_SEC),
      linkedAt: provenanceAt(205, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
      proof: proofAt(205, "LinkBound", { blockTimestamp: ORDER_TIMESTAMP_SEC }),
    };

    const cnOrder = makeOrderProjection({
      planId: planCn,
      planHash: planHashCn,
      orderId: orderCn,
      stageId: stageDealer,
      sid: sidDealer,
      submitter: dealerAcct.address,
      file: { key: "sales-contract.pdf", payload: keccak256(contractBytes).toLowerCase() as Hex },
      dockLinks: { outgoing: [dockLink] },
      blockNumber: 200,
    });
    const kzOrder = makeOrderProjection({
      planId: planKz,
      planHash: planHashKz,
      orderId: orderKz,
      stageId: stageCustoms,
      sid: sidBroker,
      submitter: brokerAcct.address,
      file: { key: "customs-decl.pdf", payload: keccak256(customsBytes).toLowerCase() as Hex },
      dockLinks: { incoming: [dockLink] },
      blockNumber: 206,
    });
    const onChainPlanCn = makeOnChainPlan({ planId: planCn, planHash: planHashCn, publisher: publisherCn.address });
    const onChainPlanKz = makeOnChainPlan({ planId: planKz, planHash: planHashKz, publisher: publisherKz.address });
    const onChainSuppliers: readonly ChainOnChainSupplier[] = [
      makeOnChainSupplier({ sid: sidDealer, account: dealerAcct.address }),
      makeOnChainSupplier({ sid: sidBroker, account: brokerAcct.address }),
    ];

    const chainReadClient: ComplianceChainReadClient = {
      async getOrderByPlan(pId, oId) {
        if (pId.toLowerCase() === planCn && oId.toLowerCase() === orderCn) {
          return { order: cnOrder, meta: { syncStatus: "current", scannedThroughBlock: "212" } };
        }
        if (pId.toLowerCase() === planKz && oId.toLowerCase() === orderKz) {
          return { order: kzOrder, meta: { syncStatus: "current", scannedThroughBlock: "212" } };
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

    const descriptorCn = await signDescriptorFixture({
      planId: planCn,
      planHash: planHashCn,
      signer: publisherCn,
      displayName: "CN Auto Export Zhixu",
      descriptorHash: b32("d101"),
    });
    const descriptorKz = await signDescriptorFixture({
      planId: planKz,
      planHash: planHashKz,
      signer: publisherKz,
      displayName: "KZ Customs Clearance Zhixu",
      regions: ["KZ"],
      descriptorHash: b32("d202"),
    });
    const kyzCn = await signKyzFixture({
      planId: planCn,
      planHash: planHashCn,
      signer: cnCa,
      descriptorHash: b32("d101"),
      expiresAt: EXPIRES_AT_ISO,
    });
    const garbageExpiredKyz = await signKyzFixture({
      planId: planCn,
      planHash: planHashCn,
      signer: garbageCa,
      descriptorHash: b32("d101"),
      attestedAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2020-01-02T00:00:00.000Z",
    });
    const kyzKz = await signKyzFixture({
      planId: planKz,
      planHash: planHashKz,
      signer: kzCa,
      descriptorHash: b32("d202"),
      expiresAt: EXPIRES_AT_ISO,
    });
    const dealerProfile = await signProfileFixture({
      sid: sidDealer,
      signer: dealerAcct,
      displayName: "CN Auto Dealer",
      visibility: "public",
    });
    const dealerKyb = await signKybFixture({ sid: sidDealer, signer: cnCa, expiresAt: EXPIRES_AT_ISO });
    const brokerProfile = await signProfileFixture({
      sid: sidBroker,
      signer: brokerAcct,
      displayName: "KZ Customs Broker",
      visibility: "private",
      regions: ["KZ"],
    });
    const brokerKyb = await signKybFixture({ sid: sidBroker, signer: kzCa, expiresAt: EXPIRES_AT_ISO });

    let issuedKzReceipt: StoreDisclosureReceipt | undefined;
    const cnStore = makeStoreClient({
      listPlans: async () => [{ ...onChainPlanCn, descriptor: descriptorCn, attestations: [kyzCn, garbageExpiredKyz] }],
      listSuppliersWithReceipt: async (q) =>
        q?.planId?.toLowerCase() === planCn
          ? {
              suppliers: [
                {
                  chainId: TEST_CHAIN_ID,
                  sid: sidDealer,
                  account: dealerAcct.address.toLowerCase() as Address,
                  onChainStatus: "active",
                  profile: dealerProfile,
                  kybAttestations: [dealerKyb],
                },
              ],
            }
          : { suppliers: [] },
    });
    const kzStore = makeStoreClient({
      listPlans: async () => [{ ...onChainPlanKz, descriptor: descriptorKz, attestations: [kyzKz] }],
      listSuppliersWithReceipt: async (q) => {
        if (q?.planId?.toLowerCase() !== planKz) {
          return { suppliers: [] };
        }
        if (typeof q.disclosureRequest !== "object" || q.disclosureRequest === null) {
          throw new StoreReadError("http", "disclosure required", {
            status: 403,
            serverErrorCode: "disclosure_request_required",
            retryable: false,
          });
        }
        issuedKzReceipt = buildAnchoredReceiptFromToken({
          token: q.disclosureRequest,
          viewerSid: sidViewer,
          planId: planKz,
          orderId: orderKz,
          disclosedSids: [sidBroker],
          anchorer: KZ_ANCHORER,
        });
        return {
          suppliers: [
            {
              chainId: TEST_CHAIN_ID,
              sid: sidBroker,
              account: brokerAcct.address.toLowerCase() as Address,
              onChainStatus: "active",
              profile: brokerProfile,
              kybAttestations: [brokerKyb],
            },
          ],
          disclosureReceipt: issuedKzReceipt,
        };
      },
    });
    const downStore = makeStoreClient({
      listPlans: async () => {
        throw new StoreReadError("timeout", "down store timed out on listPlans", { retryable: true });
      },
      listSuppliersWithReceipt: async () => {
        throw new StoreReadError("timeout", "down store timed out on listSuppliers", { retryable: true });
      },
    });

    const fileContents = new Map<string, Uint8Array>([
      [
        complianceDocumentContentKey({ planId: planCn, orderId: orderCn, stageId: stageDealer, fileKey: "sales-contract.pdf" }),
        contractBytes,
      ],
      [
        complianceDocumentContentKey({ planId: planKz, orderId: orderKz, stageId: stageCustoms, fileKey: "customs-decl.pdf" }),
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
            chainId: TEST_CHAIN_ID,
            viewer: viewerAcct.address,
            planId,
            orderId,
            scope: "profile",
            purpose: "cross_border_compliance_audit",
            nonce: b32("95"),
            nowSec: ORDER_TIMESTAMP_SEC,
          });
          return signed.token;
        },
        fileContents,
      });

    expect(truncated).toBe(false);
    expect(truncationReasons).toEqual([]);
    expect(storeErrors).toHaveLength(3);
    expect(storeErrors.every((err) => err.storeIndex === 2 && err.code === "timeout")).toBe(true);

    const decoded = decodeStoreComplianceProofPack(bundle.rawProofPack);
    expect(decoded.orders.map((o) => o.relationToRoot)).toEqual(["root", "linked"]);
    expect(decoded.dockLinks).toHaveLength(1);
    expect(decoded.participants).toHaveLength(2);
    expect(decoded.participants.every((p) => p.onChainStatus === "active")).toBe(true);
    expect(decoded.disclosureReceipts).toHaveLength(1);

    const anchoredAt = ORDER_TIMESTAMP_SEC + 120;
    const anchorReader: ComplianceAnchorReader = {
      getChainId: async () => TEST_CHAIN_ID,
      readContract: async ({ functionName }) =>
        functionName === "disclosureRootAnchoredAt" ? BigInt(anchoredAt) : 0n,
    };

    const verified = await verifyComplianceBundle(bundle, {
      trustedCaAddresses: [cnCa.address, kzCa.address],
      expectedAnchorers: [KZ_ANCHORER],
      anchorAddress: TEST_ANCHOR_ADDRESS,
      publicClient: anchorReader,
      fileContents,
      requireFileContents: true,
    });
    expect(verified.valid).toBe(true);
    expect(verified.proofPackResult.trustedCaChecked).toBe(true);
    expect(verified.proofPackResult.trustedPlanIds).toEqual([planCn, planKz]);
    expect(verified.proofPackResult.trustedParticipantSids).toEqual([sidDealer, sidBroker]);
    expect(verified.proofPackResult.attestationVerdictsByUid[kyzCn.attestationUid.toLowerCase()]).toBe("active");
    expect(verified.proofPackResult.attestationVerdictsByUid[garbageExpiredKyz.attestationUid.toLowerCase()]).toBe("untrusted_ca");
    expect(verified.proofPackResult.disclosureReceiptVerificationsById[issuedKzReceipt!.receiptId.toLowerCase()]).toEqual({
      valid: true,
      errors: [],
      anchoredAt,
    });
    expect(verified.matchedDocumentCount).toBe(2);

    const depthZero = await assembleMultiStoreComplianceBundle({
      chainReadClient,
      rootPlanId: planCn,
      rootOrderId: "1",
      stores: [],
      maxDepth: 0,
    });
    expect(depthZero.truncated).toBe(true);
    expect(depthZero.truncationReasons).toEqual(["max_depth_reached:0"]);

    const maxOrdersOne = await assembleMultiStoreComplianceBundle({
      chainReadClient,
      rootPlanId: planCn,
      rootOrderId: orderCn,
      stores: [],
      maxOrders: 1,
    });
    expect(maxOrdersOne.truncationReasons).toEqual(["max_orders_reached:1"]);

    await expect(
      assembleMultiStoreComplianceBundle({ chainReadClient, rootPlanId: planCn, rootOrderId: 1n, stores: [], maxDepth: 17 }),
    ).rejects.toThrow("invalid_max_depth");
    await expect(
      assembleMultiStoreComplianceBundle({ chainReadClient, rootPlanId: planCn, rootOrderId: 1n, stores: [], maxOrders: 129 }),
    ).rejects.toThrow("invalid_max_orders");
  });

  it("discards forged records, preserves earliest onChainRevokedAt fail-closed offline (H-3), blocks malicious receipt anchorRoot/context hijacking, and supports EIP-1271 descriptors", async () => {
    const publisher = privateKeyToAccount(generatePrivateKey());
    const ca = privateKeyToAccount(generatePrivateKey());
    const supplier = privateKeyToAccount(generatePrivateKey());
    const viewer = privateKeyToAccount(generatePrivateKey());

    const planId = b32("3001");
    const planHash = b32("300a");
    const orderId = b32("03");
    const stageId = b32("3101");
    const sid = b32("3201");
    const viewerSid = b32("3601");

    const orderProj = makeOrderProjection({
      planId,
      planHash,
      orderId,
      stageId,
      sid,
      submitter: supplier.address,
      blockNumber: 300,
    });
    const onChainPlan = makeOnChainPlan({ planId, planHash, publisher: publisher.address, blockNumber: 290 });
    const onChainSupplier = makeOnChainSupplier({ sid, account: supplier.address, blockNumber: 280 });
    const chainReadClient: ComplianceChainReadClient = {
      getOrderByPlan: async () => ({ order: orderProj, meta: { syncStatus: "current", scannedThroughBlock: "302" } }),
      listPlans: async () => [onChainPlan],
      listSuppliers: async () => [onChainSupplier],
    };

    const descriptorHash = b32("3301");
    const honestDescriptor = await signDescriptorFixture({
      planId,
      planHash,
      signer: publisher,
      displayName: "Honest Plan v1",
      descriptorHash,
    });
    const contractDescriptor: StoreZhixuDescriptor = {
      ...honestDescriptor,
      version: 99,
      displayName: "Contract Sig v99",
      signature: ("0x" + "ab".repeat(96)) as Hex,
    };
    const honestProfile = await signProfileFixture({
      sid,
      signer: supplier,
      displayName: "Honest Supplier v1",
      visibility: "public",
    });
    const contractProfile: StoreSupplierProfile = {
      ...honestProfile,
      version: 99,
      displayName: "Contract Profile v99",
      signature: ("0x" + "cd".repeat(96)) as Hex,
    };
    const honestKyz = await signKyzFixture({
      planId,
      planHash,
      signer: ca,
      descriptorHash,
      expiresAt: EXPIRES_AT_ISO,
    });
    const forgedKyz: StoreZhixuAttestation = {
      ...honestKyz,
      version: 2,
      attestationUid: b32("bad1"),
      signature: `0x${"11".repeat(65)}` as Hex,
    };
    const honestKyb = await signKybFixture({ sid, signer: ca, expiresAt: EXPIRES_AT_ISO });
    const earlyRevokedKyb: StoreSupplierKybAttestation = {
      ...honestKyb,
      status: "revoked",
      onChainRevokedAt: String(ORDER_TIMESTAMP_SEC - 10),
    };
    const lateRevokedKyb: StoreSupplierKybAttestation = {
      ...honestKyb,
      status: "revoked",
      onChainRevokedAt: String(ORDER_TIMESTAMP_SEC + 99_999),
    };
    const forgedKyb: StoreSupplierKybAttestation = {
      ...honestKyb,
      version: 2,
      attestationUid: b32("bad2"),
      signature: `0x${"22".repeat(65)}` as Hex,
    };

    const honestUnanchoredReceipt = await signDisclosureReceiptFixture({
      viewerAcct: viewer,
      viewerSid,
      targetSid: sid,
      planId,
      orderId,
      nonce: b32("3701"),
      salt: b32("3702"),
      disclosedSids: [sid],
      unanchored: true,
    });
    const evilBogusAnchoredReceipt: StoreDisclosureReceipt = {
      ...honestUnanchoredReceipt,
      anchorRoot: (await signDisclosureReceiptFixture({
        viewerAcct: viewer,
        viewerSid,
        targetSid: sid,
        planId,
        orderId,
        nonce: b32("3701"),
        salt: b32("3702"),
        disclosedHash: honestUnanchoredReceipt.disclosedHash,
        disclosedSids: [sid],
        anchorer: KZ_ANCHORER,
      })).anchorRoot!,
      anchorer: KZ_ANCHORER,
      anchorTxHash: b32("3799"),
      merkleProof: (await signDisclosureReceiptFixture({
        viewerAcct: viewer,
        viewerSid,
        targetSid: sid,
        planId,
        orderId,
        nonce: b32("3701"),
        salt: b32("3702"),
        disclosedHash: honestUnanchoredReceipt.disclosedHash,
        disclosedSids: [sid],
        anchorer: KZ_ANCHORER,
      })).merkleProof!,
    };
    const wrongOrderReceipt = await signDisclosureReceiptFixture({
      viewerAcct: viewer,
      viewerSid,
      targetSid: sid,
      planId,
      orderId: b32("9999"),
      nonce: b32("3801"),
      salt: b32("3802"),
      disclosedSids: [sid],
      unanchored: true,
    });

    const honestStore = makeStoreClient({
      listPlans: async () => [{ ...onChainPlan, descriptor: honestDescriptor, attestations: [honestKyz] }],
      listSuppliersWithReceipt: async () => ({
        suppliers: [
          {
            chainId: TEST_CHAIN_ID,
            sid,
            account: supplier.address.toLowerCase() as Address,
            onChainStatus: "active",
            profile: honestProfile,
            kybAttestations: [honestKyb],
          },
        ],
        disclosureReceipt: honestUnanchoredReceipt,
      }),
    });
    const earlyRevokedStore = makeStoreClient({
      listPlans: async () => [{ ...onChainPlan, descriptor: contractDescriptor, attestations: [forgedKyz] }],
      listSuppliersWithReceipt: async () => ({
        suppliers: [
          {
            chainId: TEST_CHAIN_ID,
            sid,
            account: supplier.address.toLowerCase() as Address,
            onChainStatus: "active",
            profile: contractProfile,
            kybAttestations: [forgedKyb, earlyRevokedKyb],
          },
        ],
        disclosureReceipt: evilBogusAnchoredReceipt,
      }),
    });
    const lateRevokedStore = makeStoreClient({
      listPlans: async () => [{ ...onChainPlan, attestations: [] }],
      listSuppliersWithReceipt: async () => ({
        suppliers: [
          {
            chainId: TEST_CHAIN_ID,
            sid,
            account: supplier.address.toLowerCase() as Address,
            onChainStatus: "active",
            kybAttestations: [lateRevokedKyb],
          },
        ],
        disclosureReceipt: wrongOrderReceipt,
      }),
    });

    for (const orderedStores of [
      [honestStore, earlyRevokedStore, lateRevokedStore],
      [lateRevokedStore, earlyRevokedStore, honestStore],
    ]) {
      const offline = await assembleMultiStoreComplianceBundle({
        chainReadClient,
        rootPlanId: planId,
        rootOrderId: orderId,
        stores: orderedStores,
      });
      expect(offline.bundle.rawProofPack.plans[0]?.descriptor?.displayName).toBe("Honest Plan v1");
      expect(offline.bundle.rawProofPack.participants[0]?.profile?.displayName).toBe("Honest Supplier v1");
      expect(offline.bundle.rawProofPack.participants[0]?.kybAttestations[0]?.status).toBe("revoked");
      expect(offline.bundle.rawProofPack.participants[0]?.kybAttestations[0]?.onChainRevokedAt).toBe(
        String(ORDER_TIMESTAMP_SEC - 10),
      );
      expect(
        offline.storeErrors.some((e) => e.message.includes("conflicting unverified onChainRevokedAt")),
      ).toBe(true);
      expect(
        offline.storeErrors.some((e) => e.message.includes("disclosure_receipt_order_context_mismatch")),
      ).toBe(true);
    }

    const offlineReceiptNoHijack = await assembleMultiStoreComplianceBundle({
      chainReadClient,
      rootPlanId: planId,
      rootOrderId: orderId,
      stores: [honestStore, earlyRevokedStore],
    });
    expect(offlineReceiptNoHijack.bundle.rawProofPack.disclosureReceipts[0]?.anchorRoot).toBeUndefined();
    expect(
      offlineReceiptNoHijack.storeErrors.some((e) => e.message.includes("conflicting unverified anchorRoot")),
    ).toBe(true);

    const lightRpcAnchorVerified = await assembleMultiStoreComplianceBundle({
      chainReadClient,
      rootPlanId: planId,
      rootOrderId: orderId,
      stores: [honestStore, earlyRevokedStore],
      verifyOptions: {
        trustedCaAddresses: [ca.address],
        expectedAnchorers: [KZ_ANCHORER],
        anchorAddress: TEST_ANCHOR_ADDRESS,
        allowUnanchored: true,
        publicClient: {
          getChainId: async () => TEST_CHAIN_ID,
          readContract: async ({ functionName }) =>
            functionName === "disclosureRootAnchoredAt" ? BigInt(ORDER_TIMESTAMP_SEC + 50) : 0n,
        },
      },
    });
    expect(lightRpcAnchorVerified.bundle.verification.valid).toBe(true);
    expect(lightRpcAnchorVerified.bundle.rawProofPack.participants[0]?.kybAttestations[0]?.status).toBe(
      "attested",
    );
    expect(lightRpcAnchorVerified.bundle.rawProofPack.disclosureReceipts[0]?.anchorRoot).toBe(
      evilBogusAnchoredReceipt.anchorRoot,
    );

    const eip1271Assembled = await assembleMultiStoreComplianceBundle({
      chainReadClient,
      rootPlanId: planId,
      rootOrderId: orderId,
      stores: [
        makeStoreClient({
          listPlans: async () => [{ ...onChainPlan, descriptor: contractDescriptor, attestations: [honestKyz] }],
          listSuppliersWithReceipt: async () => ({ suppliers: [] }),
        }),
      ],
      verifyOptions: {
        anchorAddress: TEST_ANCHOR_ADDRESS,
        publicClient: {
          getChainId: async () => TEST_CHAIN_ID,
          getCode: async () => "0x6001" as Hex,
          readContract: async ({ functionName }) =>
            functionName === "isValidSignature" ? "0x1626ba7e" : 0n,
        },
      },
    });
    expect(eip1271Assembled.bundle.rawProofPack.plans[0]?.descriptor?.displayName).toBe("Contract Sig v99");
  });

  it("merges static default stage suppliers, chunks >100 queries, enforces per-chunk disclosure callbacks, and reports BFS 404/mismatch", async () => {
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
      boundAt: String(ORDER_TIMESTAMP_SEC),
      linkedAt: provenanceAt(405, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
      proof: proofAt(405, "LinkBound", { blockTimestamp: ORDER_TIMESTAMP_SEC }),
    };

    const rootOrder: ChainOrderProjection = {
      ...makeOrderProjection({
        planId,
        planHash,
        orderId,
        stageId: execStageId,
        sid: sidPatchedExec,
        submitter: patchedExecAcct.address,
        dockLinks: { outgoing: [danglingLink] },
        blockNumber: 400,
        omitSignal: true,
      }),
      signals: {
        birth: {
          orderId,
          sourceId: triggerStageId,
          signalId: b32("61"),
          payloadHash: b32("71"),
          idempotencyKey: b32("81"),
          submitter: triggerAcct.address.toLowerCase() as Address,
          factStageId: triggerStageId,
          submittedAt: provenanceAt(400, { blockTimestamp: ORDER_TIMESTAMP_SEC }),
          proof: proofAt(400, "SignalSubmitted", { blockTimestamp: ORDER_TIMESTAMP_SEC }),
        },
      },
    };
    const onChainPlan: ChainOnChainPlan = makeOnChainPlan({
      planId,
      planHash,
      publisher: publisher.address,
      supplierBindings: [
        { stageId: triggerStageId, supplierId: sidTrigger, kind: "default" },
        { stageId: execStageId, supplierId: sidDefaultExec, kind: "default" },
        { stageId: execStageId, supplierId: sidCandidate, kind: "candidate" },
      ],
    });

    const fetchedChainSupplierSids: string[] = [];
    const fetchedStoreSupplierSids: string[] = [];
    const baseChainClient: ComplianceChainReadClient = {
      async getOrderByPlan(pId, oId) {
        if (pId.toLowerCase() === planId && oId.toLowerCase() === orderId) {
          return { order: rootOrder, meta: { syncStatus: "current", scannedThroughBlock: "406" } };
        }
        throw Object.assign(new Error("not found"), { code: "not_found", status: 404 });
      },
      listPlans: async () => [onChainPlan],
      listSuppliers: async (query) => {
        fetchedChainSupplierSids.push(...(query?.sids ?? []));
        return [
          makeOnChainSupplier({ sid: sidTrigger, account: triggerAcct.address }),
          makeOnChainSupplier({ sid: sidPatchedExec, account: patchedExecAcct.address }),
        ];
      },
    };
    const trackingStore = makeStoreClient({
      listPlans: async () => [{ ...onChainPlan, attestations: [] }],
      listSuppliersWithReceipt: async (query) => {
        fetchedStoreSupplierSids.push(...(query?.sids ?? []));
        return { suppliers: [] };
      },
    });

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
    expect(mergedDefaults.bundle.rawProofPack.participants.map((p) => p.sid)).toEqual([
      sidTrigger,
      sidPatchedExec,
    ]);
    expect(fetchedChainSupplierSids).toEqual([sidTrigger, sidPatchedExec]);
    expect(fetchedStoreSupplierSids).toEqual([sidTrigger, sidPatchedExec]);
    expect(mergedDefaults.bundle.verification.valid).toBe(true);

    await expect(
      assembleMultiStoreComplianceBundle({
        chainReadClient: {
          ...baseChainClient,
          getOrderByPlan: async (pId, oId) =>
            pId.toLowerCase() === planId && oId.toLowerCase() === orderId
              ? { order: rootOrder }
              : { order: { ...rootOrder, chainId: TEST_CHAIN_ID + 1, planId: missingNeighborPlanId, orderId: missingNeighborOrderId } },
        },
        rootPlanId: planId,
        rootOrderId: orderId,
        stores: [],
      }),
    ).rejects.toThrow(`chain_neighbor_chain_id_mismatch:${missingNeighborPlanId}:${missingNeighborOrderId}`);

    await expect(
      assembleMultiStoreComplianceBundle({
        chainReadClient: {
          ...baseChainClient,
          getOrderByPlan: async (pId, oId) =>
            pId.toLowerCase() === planId && oId.toLowerCase() === orderId
              ? { order: rootOrder }
              : { order: { ...rootOrder, planId: missingNeighborPlanId, orderId: b32("ffff") } },
        },
        rootPlanId: planId,
        rootOrderId: orderId,
        stores: [],
      }),
    ).rejects.toThrow(`chain_neighbor_order_mismatch:${missingNeighborPlanId}:${missingNeighborOrderId}`);

    const manyPlan: ChainOnChainPlan = {
      ...onChainPlan,
      supplierBindings: Array.from({ length: 105 }, (_, i) => ({
        stageId: b32(`50${(i + 1).toString(16).padStart(4, "0")}`),
        supplierId: b32(`60${(i + 1).toString(16).padStart(4, "0")}`),
        kind: "default" as const,
      })),
    };
    const manyRootOrder = makeOrderProjection({
      planId,
      planHash,
      orderId,
      omitAssignment: true,
      omitSignal: true,
    });
    const chainSupplierBatchSizes: number[] = [];
    const storePlanAttesterBatchSizes: number[] = [];
    const storeSupplierSidBatchSizes: number[] = [];
    const storeSupplierRegistrarBatchSizes: number[] = [];
    const seenDisclosureNonces: Hex[] = [];

    const chunkChainClient: ComplianceChainReadClient = {
      getOrderByPlan: async () => ({ order: manyRootOrder }),
      listPlans: async () => [manyPlan],
      listSuppliers: async (query) => {
        chainSupplierBatchSizes.push(query?.sids?.length ?? 0);
        return (query?.sids ?? []).map((s, idx) =>
          makeOnChainSupplier({
            sid: s as Hex,
            account: `0x${(idx + 1).toString(16).padStart(40, "0")}` as Address,
          }),
        );
      },
    };
    const chunkStore = makeStoreClient({
      listPlans: async (query) => {
        storePlanAttesterBatchSizes.push(query?.attesters?.length ?? 0);
        return [{ ...manyPlan, attestations: [] }];
      },
      listSuppliersWithReceipt: async (query) => {
        storeSupplierSidBatchSizes.push(query?.sids?.length ?? 0);
        storeSupplierRegistrarBatchSizes.push(query?.registrars?.length ?? 0);
        if (typeof query?.disclosureRequest === "object" && query.disclosureRequest !== null) {
          seenDisclosureNonces.push(query.disclosureRequest.nonce);
        }
        return { suppliers: [] };
      },
    });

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
      disclosureRequest: async ({ planId: pId, orderId: oId }) =>
        (
          await signDisclosureRequest({
            signTypedData: (typedData) => viewer.signTypedData(typedData),
            chainId: TEST_CHAIN_ID,
            viewer: viewer.address,
            planId: pId,
            orderId: oId,
            scope: "profile",
            purpose: "chunked_audit",
            nonce: b32((nonceCounter++).toString(16)),
            nowSec: ORDER_TIMESTAMP_SEC,
          })
        ).token,
    });
    expect(chunkedRes.bundle.rawProofPack.participants).toHaveLength(105);
    expect(chainSupplierBatchSizes).toEqual([100, 5]);
    expect(storePlanAttesterBatchSizes).toEqual([100, 5]);
    expect(storeSupplierSidBatchSizes).toEqual([100, 100, 5, 5]);
    expect(storeSupplierRegistrarBatchSizes).toEqual([100, 5, 100, 5]);
    expect(new Set(seenDisclosureNonces).size).toBe(4);

    const staticToken = await signDisclosureRequest({
      signTypedData: (typedData) => viewer.signTypedData(typedData),
      chainId: TEST_CHAIN_ID,
      viewer: viewer.address,
      planId,
      orderId,
      scope: "profile",
      purpose: "static_audit",
      nonce: b32("999"),
      nowSec: ORDER_TIMESTAMP_SEC,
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
      chainId: TEST_CHAIN_ID,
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
          throw new StoreReadError("http", "HTTP 403 (onchain_disclosure_commitment_required)", {
            status: 403,
            serverErrorCode: "onchain_disclosure_commitment_required",
            retryable: false,
          });
        }
        return { ok: true };
      },
    });

    expect(result).toEqual({ ok: true });
    expect(seenTokens).toHaveLength(2);
    expect(seenTokens[1]).toBe(seenTokens[0]);
    expect(committedHashes).toEqual([
      computeDisclosureCommitment({
        chainId: TEST_CHAIN_ID,
        viewer: viewer.address,
        planId,
        orderId,
        scope: "profile",
        purpose: "audit_review",
        nonce: seenTokens[0]!.nonce,
      }),
    ]);
  });

  it("rethrows unrelated errors without invoking onCommitmentRequired", async () => {
    const viewer = privateKeyToAccount(generatePrivateKey());
    const onCommitmentRequired = vi.fn(async () => {});
    await expect(
      requestSignedDisclosure({
        signTypedData: (typedData) => viewer.signTypedData(typedData),
        chainId: TEST_CHAIN_ID,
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
