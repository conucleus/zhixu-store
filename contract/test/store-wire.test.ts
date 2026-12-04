// Pins the Store wire contract decoders and disclosure header encoding:
// round-trips supplier/plan/proof-pack/disclosure-receipt payloads and rejects
// malformed Store or embedded chain fields with StoreReadContractError by path.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { toWire } from "@uvp-eth/chain-read-contract";
import type { Address, Hex } from "viem";
import {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  StoreReadContractError,
  UVP_DISCLOSURE_REQUEST_HEADER,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  decodeStoreAdminSupplierKybAttestationRecordResponse,
  decodeStoreAdminSupplierProfileRecordResponse,
  decodeStoreAdminVisibilityPolicyRecordResponse,
  decodeStoreAdminZhixuAttestationRecordResponse,
  decodeStoreAdminZhixuRecordResponse,
  decodeStoreComplianceProofPack,
  decodeStoreDisclosureReceiptsResponse,
  decodeStoreDisclosureRequestTokenWire,
  decodeStorePlanResponse,
  decodeStorePlansResponse,
  decodeStoreSupplierResponse,
  decodeStoreSuppliersResponse,
  decodeStoreVisibilityPolicyResponse,
  encodeDisclosureRequestHeader,
  type StoreComplianceProofPack,
  type StoreDisclosureReceipt,
  type StorePlanResponse,
  type StorePlansResponse,
  type StoreSupplierResponse,
  type StoreSuppliersResponse,
  type StoreVisibilityPolicyResponse,
} from "../src/index.js";

const address = (digit: string): Address => `0x${digit.repeat(40)}` as Address;
const bytes32 = (digit: string): Hex => `0x${digit.repeat(64)}` as Hex;

const CHAIN_ID = 31337;
const STATE_MACHINE = address("1");
const ORDER_ID = bytes32("a");
const PLAN_ID = bytes32("b");
const PLAN_HASH = bytes32("c");
const HOOK_ID = bytes32("e");
const STAGE_ID = bytes32("f");
const SIGNAL_ID = bytes32("1");
const HASH = bytes32("2");
const TX_HASH = bytes32("3");
const WALLET = address("2");

function provenance(blockNumber: bigint) {
  return {
    chainId: CHAIN_ID,
    contractAddress: STATE_MACHINE,
    blockNumber,
    transactionIndex: 0,
    transactionHash: TX_HASH,
    logIndex: 0,
  };
}

function proof(blockNumber: bigint) {
  return {
    ...provenance(blockNumber),
    eventId: `event-${blockNumber.toString()}`,
    eventName: "HookReady",
    args: { hookId: HOOK_ID },
  };
}

describe("store read wire contract", () => {
  it("round-trips supplier and suppliers responses and rejects malformed fields by path", () => {
    const supplier = toWire({
      chainId: CHAIN_ID,
      registryAddress: STATE_MACHINE,
      sid: HASH,
      account: WALLET,
      onChainStatus: "active" as const,
      registeredAt: provenance(10n),
      updatedAt: provenance(12n),
      profile: {
        version: 1,
        entityType: "organization" as const,
        visibility: "public" as const,
        displayName: "Acme Logistics",
        regions: ["CN", "EU"],
        categories: ["freight"],
        capabilities: ["customs", "shipping"],
        ownerSid: bytes32("5"),
        codeAuditUri: "ipfs://audit-1",
        metadataUri: "ipfs://profile-1",
        registeredBy: WALLET,
        signature: "0x1234" as Hex,
        createdAt: "2026-11-26T00:00:00.000Z",
      },
      kybAttestations: [
        {
          attestationUid: bytes32("a"),
          version: 1,
          registrarSid: bytes32("6"),
          registrarAccount: address("3"),
          onChainRevokedAt: "1700000100",
          registrarName: "Registry Authority",
          level: "tier-1",
          status: "attested" as const,
          attestedAt: "2026-11-25T00:00:00.000Z",
          expiresAt: "2027-11-25T00:00:00.000Z",
          proofHash: HASH,
          proofUri: "ipfs://kyb-1",
          signature: "0x5678" as Hex,
          createdAt: "2026-11-25T00:00:00.000Z",
        },
      ],
    });

    const singleResponse: StoreSupplierResponse = { supplier };
    const listResponse: StoreSuppliersResponse = { suppliers: [supplier] };

    assert.deepEqual(
      decodeStoreSupplierResponse(JSON.parse(JSON.stringify(singleResponse))),
      singleResponse,
    );
    assert.deepEqual(
      decodeStoreSuppliersResponse(JSON.parse(JSON.stringify(listResponse))),
      listResponse,
    );

    for (const removedStatus of ["pending", "suspended", "revoked", "disabled"]) {
      assert.throws(
        () =>
          decodeStoreSupplierResponse({
            supplier: { ...supplier, onChainStatus: removedStatus },
          }),
        (error: unknown) =>
          error instanceof StoreReadContractError &&
          error.path === "response.supplier.onChainStatus",
      );
    }
    assert.throws(
      () =>
        decodeStoreSupplierResponse({
          supplier: {
            ...supplier,
            profile: { ...supplier.profile!, entityType: "dao" },
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.supplier.profile.entityType",
    );
    assert.throws(
      () =>
        decodeStoreSupplierResponse({
          supplier: {
            ...supplier,
            profile: { ...supplier.profile!, visibility: "unlisted" },
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.supplier.profile.visibility",
    );
    assert.throws(
      () =>
        decodeStoreSupplierResponse({
          supplier: {
            ...supplier,
            profile: { ...supplier.profile!, capabilities: ["shipping", 42] },
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.supplier.profile.capabilities[1]",
    );
    assert.throws(
      () => decodeStoreSuppliersResponse({ suppliers: "not-an-array" }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "response.suppliers",
    );
    assert.throws(
      () =>
        decodeStoreSuppliersResponse({
          suppliers: [
            {
              ...supplier,
              kybAttestations: [
                { ...supplier.kybAttestations[0]!, status: "expired" },
              ],
            },
          ],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.suppliers[0].kybAttestations[0].status",
    );
    assert.throws(
      () =>
        decodeStoreSupplierResponse({
          supplier: {
            ...supplier,
            kybAttestations: [
              { ...supplier.kybAttestations[0]!, registrarAuthorized: true },
            ],
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.supplier.kybAttestations[0].registrarAuthorized",
    );
    assert.throws(
      () =>
        decodeStoreSupplierResponse({
          supplier: {
            ...supplier,
            registrarAuthorized: true,
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.supplier.registrarAuthorized",
    );
  });

  it("round-trips client compliance proof pack with plans/KYZ and disclosureReceipts and rejects malformed fields by path", () => {
    const receipt: StoreDisclosureReceipt = {
      receiptId: bytes32("1"),
      chainId: CHAIN_ID,
      viewerAccount: WALLET,
      viewerSid: bytes32("2"),
      targetSid: bytes32("3"),
      planId: PLAN_ID,
      orderId: ORDER_ID,
      scope: "profile",
      purpose: "compliance_audit",
      disclosedSids: [bytes32("3")],
      disclosedHash: bytes32("5"),
      salt: bytes32("6"),
      nonce: bytes32("7"),
      issuedAt: 1_700_000_000,
      expiresAt: 1_700_000_300,
      viewerSignature: "0x1234" as Hex,
      anchorRoot: bytes32("8"),
      anchorer: address("4"),
      anchorTxHash: bytes32("9"),
      merkleProof: [bytes32("a")],
      createdAt: "2026-11-26T00:00:00.000Z",
    };

    const proofPack: StoreComplianceProofPack = toWire({
      schemaVersion: COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
      generatedAt: "2026-11-26T00:00:00.000Z",
      chainId: CHAIN_ID,
      asOfBlock: "25",
      blockHash: bytes32("c"),
      packHash: bytes32("d"),
      rootOrder: {
        planId: PLAN_ID,
        orderId: ORDER_ID,
      },
      plans: [
        {
          planId: PLAN_ID,
          planHash: PLAN_HASH,
          publisher: WALLET,
          descriptor: {
            version: 1,
            displayName: "Standard Order",
            regions: ["CN"],
            categories: ["logistics"],
            capabilities: ["customs"],
            descriptorUri: "ipfs://zhixu-descriptor-1",
            descriptorHash: HASH,
            registeredBy: WALLET,
            signature: "0x1234" as Hex,
            createdAt: "2026-11-30T00:00:00.000Z",
          },
          attestations: [
            {
              attestationUid: bytes32("a"),
              version: 1,
              descriptorHash: HASH,
              descriptorMatchesCurrent: true,
              attesterSid: bytes32("6"),
              attesterAccount: address("3"),
              onChainRevokedAt: "1700000100",
              attesterName: "Audit Lab One",
              level: "KYZ-L2",
              status: "attested" as const,
              attestedAt: "2026-11-30T00:00:00.000Z",
              expiresAt: "2027-11-30T00:00:00.000Z",
              proofHash: HASH,
              proofUri: "ipfs://kyz-1",
              signature: "0x5678" as Hex,
              createdAt: "2026-11-30T00:00:00.000Z",
            },
          ],
        },
      ],
      orders: [
        {
          planId: PLAN_ID,
          planHash: PLAN_HASH,
          orderId: ORDER_ID,
          relationToRoot: "root" as const,
          registeredAt: provenance(10n),
          milestones: [
            {
              sourceId: STAGE_ID,
              signalId: SIGNAL_ID,
              stageId: STAGE_ID,
              submitter: WALLET,
              payloadHash: HASH,
              provenance: provenance(13n),
            },
          ],
        },
      ],
      dockLinks: [
        {
          linkId: bytes32("9"),
          dkid: bytes32("8"),
          fromPlanId: PLAN_ID,
          fromOrderId: ORDER_ID,
          toPlanId: PLAN_ID,
          toOrderId: bytes32("7"),
          toStageId: STAGE_ID,
          toConsent: WALLET,
          boundAt: "1700000100",
          windows: [
            {
              outputIndex: 0,
              signalId: SIGNAL_ID,
              active: true,
              srcSatisfied: true,
              srcDueAt: "0",
              dstAdmissionReady: true,
              emitted: true,
            },
          ],
          linkedAt: provenance(25n),
          proof: proof(25n),
        },
      ],
      participants: [
        {
          sid: HASH,
          account: WALLET,
          onChainStatus: "active" as const,
          roles: [
            {
              planId: PLAN_ID,
              orderId: ORDER_ID,
              stageId: STAGE_ID,
            },
          ],
          profile: {
            version: 1,
            entityType: "contract" as const,
            visibility: "private" as const,
            displayName: "Escrow Adapter",
            regions: ["GLOBAL"],
            categories: ["settlement"],
            capabilities: ["release"],
            registeredBy: WALLET,
            signature: "0xabcd" as Hex,
            createdAt: "2026-11-26T00:00:00.000Z",
          },
          kybAttestations: [],
        },
      ],
      documentFingerprints: [
        {
          planId: PLAN_ID,
          orderId: ORDER_ID,
          stageId: STAGE_ID,
          fileKey: "ipfs://doc/1",
          payload: "0xdeadbeef" as Hex,
          updatedAt: provenance(21n),
        },
      ],
      disclosureReceipts: [receipt],
    });

    assert.deepEqual(
      decodeStoreComplianceProofPack(JSON.parse(JSON.stringify(proofPack))),
      proofPack,
    );

    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          ...proofPack,
          schemaVersion: "uvp.complianceProofPack.v2",
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.schemaVersion",
    );
    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          ...proofPack,
          plans: [
            {
              ...proofPack.plans[0]!,
              descriptor: { ...proofPack.plans[0]!.descriptor!, descriptorHash: ZERO_BYTES32 },
            },
          ],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.plans[0].descriptor.descriptorHash",
    );
    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          ...proofPack,
          plans: [
            {
              ...proofPack.plans[0]!,
              attestations: [{ ...proofPack.plans[0]!.attestations[0]!, status: "active" }],
            },
          ],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.plans[0].attestations[0].status",
    );
    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          ...proofPack,
          orders: [{ ...proofPack.orders[0]!, relationToRoot: "child" }],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.orders[0].relationToRoot",
    );
    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          ...proofPack,
          documentFingerprints: [
            { ...proofPack.documentFingerprints[0]!, payload: 123 },
          ],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.documentFingerprints[0].payload",
    );
    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          ...proofPack,
          dockLinks: [
            {
              ...proofPack.dockLinks[0]!,
              windows: [
                {
                  ...proofPack.dockLinks[0]!.windows![0]!,
                  srcDueAt: "invalid",
                },
              ],
            },
          ],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.dockLinks[0].windows[0].srcDueAt",
    );
    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          ...proofPack,
          asOfBlock: 25,
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.asOfBlock",
    );
    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          ...proofPack,
          packHash: "0x1234",
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.packHash",
    );
    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          ...proofPack,
          disclosureReceipts: [{ ...receipt, anchorer: ZERO_ADDRESS }],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.disclosureReceipts[0].anchorer",
    );
    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          ...proofPack,
          disclosureReceipt: receipt,
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.disclosureReceipt",
    );
  });

  it("encodes disclosure request header and decodes disclosure receipts with strict bytes32/decimal checks", () => {
    assert.equal(UVP_DISCLOSURE_REQUEST_HEADER, "x-uvp-disclosure-request");
    const encoded = encodeDisclosureRequestHeader({
      chainId: CHAIN_ID,
      viewer: WALLET,
      targetSid: HASH,
      scope: "profile",
      purpose: "compliance_audit",
      nonce: bytes32("9"),
      issuedAt: 1_700_000_000,
      expiresAt: 1_700_000_300,
      signature: "0x1234" as Hex,
    });
    assert.equal(/[+/=]/u.test(encoded), false);
    const decodedToken = decodeStoreDisclosureRequestTokenWire(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
    );
    assert.equal(decodedToken.viewer, WALLET);
    assert.equal(decodedToken.targetSid, HASH);
    assert.equal("planId" in decodedToken, false);

    assert.throws(
      () => decodeStoreDisclosureRequestTokenWire({ ...decodedToken, nonce: bytes32("0") }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "disclosureRequest.nonce",
    );
    assert.throws(
      () =>
        decodeStoreDisclosureRequestTokenWire({
          ...decodedToken,
          expiresAt: decodedToken.issuedAt,
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "disclosureRequest.expiresAt",
    );
    assert.throws(
      () =>
        decodeStoreDisclosureRequestTokenWire({
          ...decodedToken,
          viewer: "0x1234",
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "disclosureRequest.viewer",
    );
    assert.throws(
      () =>
        decodeStoreDisclosureRequestTokenWire({
          ...decodedToken,
          scope: "proof_pack",
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "disclosureRequest.scope",
    );

    const receipt: StoreDisclosureReceipt = {
      receiptId: bytes32("1"),
      chainId: CHAIN_ID,
      viewerAccount: WALLET,
      viewerSid: bytes32("2"),
      targetSid: bytes32("3"),
      planId: PLAN_ID,
      orderId: ORDER_ID,
      scope: "profile",
      purpose: "compliance_audit",
      disclosedSids: [bytes32("3"), bytes32("4")],
      disclosedHash: bytes32("5"),
      salt: bytes32("6"),
      nonce: bytes32("7"),
      issuedAt: 1_700_000_000,
      expiresAt: 1_700_000_300,
      viewerSignature: "0x1234" as Hex,
      policyVersion: 1,
      asOfBlock: "25",
      commitmentTxHash: TX_HASH,
      anchorRoot: bytes32("8"),
      anchorer: address("4"),
      anchorTxHash: bytes32("9"),
      merkleProof: [bytes32("a")],
      createdAt: "2026-11-26T00:00:00.000Z",
    };
    assert.deepEqual(decodeStoreDisclosureReceiptsResponse({ receipts: [receipt] }), {
      receipts: [receipt],
    });

    assert.throws(
      () =>
        decodeStoreDisclosureReceiptsResponse({
          receipts: [{ ...receipt, anchorer: ZERO_ADDRESS }],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.receipts[0].anchorer",
    );

    assert.throws(
      () =>
        decodeStoreDisclosureReceiptsResponse({
          receipts: [{ ...receipt, disclosedSids: ["0x1234"] }],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.receipts[0].disclosedSids[0]",
    );
    assert.throws(
      () => decodeStoreDisclosureReceiptsResponse({ receipts: [{ ...receipt, asOfBlock: 25 }] }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.receipts[0].asOfBlock",
    );
    assert.throws(
      () =>
        decodeStoreDisclosureReceiptsResponse({ receipts: [{ ...receipt, anchorRoot: "0x1234" }] }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.receipts[0].anchorRoot",
    );
  });

  it("round-trips plans/plan catalog responses with descriptor and KYZ attestations and rejects malformed fields", () => {
    const basePlan = toWire({
      planId: PLAN_ID,
      stateMachineAddress: STATE_MACHINE,
      planHash: PLAN_HASH,
      hookCount: "0",
      selectorBindings: [],
      signalCapabilities: [],
      supplierBindings: [],
      registeredAt: provenance(8n),
      updatedAt: provenance(8n),
      proof: proof(8n),
      commitProof: proof(8n),
    });
    const meta = { scannedThroughBlock: "100", syncStatus: "current" as const };
    const planEntry = {
      ...basePlan,
      chainId: CHAIN_ID,
      descriptor: {
        version: 1,
        displayName: "Standard Order",
        regions: ["CN", "EU"],
        categories: ["logistics"],
        capabilities: ["customs"],
        descriptorUri: "ipfs://zhixu-descriptor-1",
        descriptorHash: HASH,
        registeredBy: WALLET,
        signature: "0x1234" as Hex,
        createdAt: "2026-11-30T00:00:00.000Z",
      },
      attestations: [
        {
          attestationUid: bytes32("a"),
          version: 1,
          descriptorHash: HASH,
          descriptorMatchesCurrent: true,
          attesterSid: bytes32("6"),
          attesterAccount: address("3"),
          onChainRevokedAt: "1700000100",
          attesterName: "Audit Lab One",
          level: "KYZ-L2",
          status: "attested" as const,
          attestedAt: "2026-11-30T00:00:00.000Z",
          expiresAt: "2027-11-30T00:00:00.000Z",
          proofHash: HASH,
          proofUri: "ipfs://kyz-1",
          signature: "0x5678" as Hex,
          createdAt: "2026-11-30T00:00:00.000Z",
        },
      ],
    };

    const single: StorePlanResponse = { plan: planEntry, meta };
    const list: StorePlansResponse = { plans: [planEntry], meta };

    assert.deepEqual(decodeStorePlanResponse(JSON.parse(JSON.stringify(single))), single);
    assert.deepEqual(decodeStorePlansResponse(JSON.parse(JSON.stringify(list))), list);

    const { descriptor: _desc, ...planWithoutDescriptor } = planEntry;
    assert.deepEqual(decodeStorePlanResponse({ plan: planWithoutDescriptor }), {
      plan: planWithoutDescriptor,
    });

    assert.throws(
      () => decodeStorePlanResponse({ plan: { ...planEntry, chainId: 0 } }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "response.plan.chainId",
    );
    assert.throws(
      () =>
        decodeStorePlanResponse({
          plan: {
            ...planEntry,
            descriptor: { ...planEntry.descriptor, descriptorHash: undefined },
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.plan.descriptor.descriptorHash",
    );
    assert.throws(
      () =>
        decodeStorePlanResponse({
          plan: {
            ...planEntry,
            descriptor: { ...planEntry.descriptor, descriptorHash: bytes32("0") },
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.plan.descriptor.descriptorHash",
    );
    assert.throws(
      () =>
        decodeStorePlanResponse({
          plan: {
            ...planEntry,
            attestations: [{ ...planEntry.attestations[0]!, status: "active" }],
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.plan.attestations[0].status",
    );
    assert.throws(
      () =>
        decodeStorePlanResponse({
          plan: {
            ...planEntry,
            attestations: [{ ...planEntry.attestations[0]!, onChainRevokedAt: "invalid" }],
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.plan.attestations[0].onChainRevokedAt",
    );
    assert.throws(
      () =>
        decodeStorePlanResponse({
          plan: {
            ...planEntry,
            attestations: [{ ...planEntry.attestations[0]!, attestationUid: "0x1234" }],
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.plan.attestations[0].attestationUid",
    );
    assert.throws(
      () => decodeStorePlansResponse({ plans: "not-an-array" }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "response.plans",
    );
    assert.throws(
      () => decodeStorePlanResponse({ plan: planEntry, meta: { syncStatus: "bogus" } }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "response.meta.syncStatus",
    );
  });

  it("enforces strict hex/address/integer/window bounds, non-strict mixed-case viewer, and admin response decoders", () => {
    const mixedCaseViewer = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01" as Address;
    const validToken = {
      chainId: CHAIN_ID,
      viewer: mixedCaseViewer,
      scope: "profile" as const,
      purpose: "audit",
      nonce: bytes32("9"),
      issuedAt: 1_700_000_000,
      expiresAt: 1_700_000_300,
      signature: "0x1234" as Hex,
    };
    assert.equal(decodeStoreDisclosureRequestTokenWire(validToken).viewer, mixedCaseViewer);
    assert.throws(
      () => decodeStoreDisclosureRequestTokenWire({ ...validToken, viewer: ZERO_ADDRESS }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "disclosureRequest.viewer",
    );

    const baseReceipt: StoreDisclosureReceipt = {
      receiptId: bytes32("1"),
      chainId: CHAIN_ID,
      viewerAccount: WALLET,
      viewerSid: bytes32("2"),
      targetSid: ZERO_BYTES32,
      planId: PLAN_ID,
      orderId: ORDER_ID,
      scope: "profile",
      purpose: "audit",
      disclosedSids: [bytes32("3")],
      disclosedHash: bytes32("5"),
      salt: bytes32("6"),
      nonce: bytes32("7"),
      issuedAt: 1_700_000_000,
      expiresAt: 1_700_000_300,
      viewerSignature: "0x1234" as Hex,
      createdAt: "2026-11-26T00:00:00.000Z",
    };
    assert.throws(
      () =>
        decodeStoreDisclosureReceiptsResponse({
          receipts: [{ ...baseReceipt, expiresAt: baseReceipt.issuedAt }],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "response.receipts[0].expiresAt",
    );
    assert.throws(
      () =>
        decodeStoreDisclosureReceiptsResponse({
          receipts: [{ ...baseReceipt, viewerAccount: ZERO_ADDRESS }],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.receipts[0].viewerAccount",
    );
    assert.throws(
      () =>
        decodeStoreDisclosureReceiptsResponse({
          receipts: [{ ...baseReceipt, chainId: 0 }],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "response.receipts[0].chainId",
    );
    assert.throws(
      () =>
        decodeStoreDisclosureReceiptsResponse({
          receipts: [{ ...baseReceipt, anchorTxHash: ZERO_BYTES32 }],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.receipts[0].anchorTxHash",
    );

    assert.throws(
      () =>
        decodeStoreSupplierResponse({
          supplier: {
            chainId: CHAIN_ID,
            sid: HASH,
            onChainStatus: "active",
            profile: {
              version: 0,
              entityType: "organization",
              visibility: "public",
              displayName: "Acme",
              regions: [],
              categories: [],
              capabilities: [],
              registeredBy: WALLET,
              signature: "0x1234",
              createdAt: "2026-11-26T00:00:00.000Z",
            },
            kybAttestations: [],
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "response.supplier.profile.version",
    );
    assert.throws(
      () =>
        decodeStoreSupplierResponse({
          supplier: {
            chainId: CHAIN_ID,
            sid: HASH,
            onChainStatus: "active",
            profile: {
              version: 1,
              entityType: "organization",
              visibility: "public",
              displayName: "Acme",
              regions: [],
              categories: [],
              capabilities: [],
              registeredBy: WALLET,
              signature: "0x123",
              createdAt: "2026-11-26T00:00:00.000Z",
            },
            kybAttestations: [],
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.supplier.profile.signature",
    );
    assert.throws(
      () =>
        decodeStoreComplianceProofPack({
          schemaVersion: COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
          generatedAt: "2026-11-26T00:00:00.000Z",
          chainId: CHAIN_ID,
          packHash: bytes32("d"),
          rootOrder: { planId: PLAN_ID, orderId: ORDER_ID },
          plans: [],
          orders: [],
          dockLinks: [],
          participants: [],
          documentFingerprints: [
            {
              planId: PLAN_ID,
              orderId: ORDER_ID,
              stageId: STAGE_ID,
              fileKey: "doc",
              payload: "0x123",
              updatedAt: toWire(provenance(10n)),
            },
          ],
          disclosureReceipts: [],
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "proofPack.documentFingerprints[0].payload",
    );

    const adminZhixu = {
      record: {
        chainId: CHAIN_ID,
        planId: PLAN_ID,
        planHash: PLAN_HASH,
        version: 1,
        displayName: "Standard Order",
        regions: ["CN"],
        categories: ["trade"],
        capabilities: ["customs"],
        descriptorUri: "ipfs://desc",
        descriptorHash: HASH,
        registeredBy: WALLET,
        signature: "0x1234" as Hex,
        createdAt: "2026-11-30T00:00:00.000Z",
      },
    };
    assert.deepEqual(decodeStoreAdminZhixuRecordResponse(adminZhixu), adminZhixu);
    assert.deepEqual(
      decodeStoreAdminZhixuAttestationRecordResponse({
        record: {
          chainId: CHAIN_ID,
          planId: PLAN_ID,
          planHash: PLAN_HASH,
          descriptorHash: HASH,
          version: 1,
          attesterSid: ZERO_BYTES32,
          attesterName: "Audit Lab",
          level: "L2",
          status: "attested",
          attestedAt: "2026-11-30T00:00:00.000Z",
          proofHash: HASH,
          attesterAccount: WALLET,
          signature: "0x1234" as Hex,
          createdAt: "2026-11-30T00:00:00.000Z",
        },
      }).record.level,
      "L2",
    );
    const visibilityPolicyRecord = {
      chainId: CHAIN_ID,
      planId: PLAN_ID,
      planHash: PLAN_HASH,
      version: 1,
      rules: [{ viewerStageId: STAGE_ID, targetStageIds: [STAGE_ID] }],
      rulesJson: JSON.stringify([{ viewerStageId: STAGE_ID, targetStageIds: [STAGE_ID] }]),
      registeredBy: WALLET,
      signature: "0x1234" as Hex,
      createdAt: "2026-11-30T00:00:00.000Z",
    };
    assert.deepEqual(
      decodeStoreAdminVisibilityPolicyRecordResponse({
        record: visibilityPolicyRecord,
      }).record.version,
      1,
    );
    const visibilityPolicyResponse: StoreVisibilityPolicyResponse = {
      policy: visibilityPolicyRecord,
      meta: { scannedThroughBlock: "100", syncStatus: "current" },
    };
    assert.deepEqual(
      decodeStoreVisibilityPolicyResponse(JSON.parse(JSON.stringify(visibilityPolicyResponse))),
      visibilityPolicyResponse,
    );
    assert.throws(
      () =>
        decodeStoreVisibilityPolicyResponse({
          policy: {
            ...visibilityPolicyRecord,
            rules: [{ viewerStageId: STAGE_ID, targetStageIds: [] }],
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.policy.rules[0].targetStageIds",
    );
    assert.throws(
      () =>
        decodeStoreVisibilityPolicyResponse({
          policy: visibilityPolicyRecord,
          meta: { syncStatus: "bogus" },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "response.meta.syncStatus",
    );
    assert.throws(
      () =>
        decodeStoreVisibilityPolicyResponse({
          policy: {
            ...visibilityPolicyRecord,
            rules: [
              { viewerStageId: STAGE_ID, targetStageIds: [STAGE_ID], viaDockId: bytes32("9") },
            ],
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.policy.rules[0].viaDockId",
    );
    assert.throws(
      () =>
        decodeStoreVisibilityPolicyResponse({
          policy: {
            ...visibilityPolicyRecord,
            rulesJson: "[]",
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.policy.rulesJson",
    );
    assert.throws(
      () =>
        decodeStoreAdminVisibilityPolicyRecordResponse({
          record: {
            ...visibilityPolicyRecord,
            rulesJson: "[]",
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.record.rulesJson",
    );
    assert.deepEqual(
      decodeStoreAdminSupplierProfileRecordResponse({
        record: {
          chainId: CHAIN_ID,
          sid: HASH,
          version: 1,
          entityType: "organization",
          displayName: "Acme",
          regions: ["CN"],
          categories: ["freight"],
          capabilities: ["deliver"],
          ownerSid: ZERO_BYTES32,
          visibility: "private",
          registeredBy: WALLET,
          signature: "0x1234" as Hex,
          createdAt: "2026-11-30T00:00:00.000Z",
        },
      }).record.visibility,
      "private",
    );
    assert.deepEqual(
      decodeStoreAdminSupplierKybAttestationRecordResponse({
        record: {
          chainId: CHAIN_ID,
          sid: HASH,
          version: 1,
          registrarSid: ZERO_BYTES32,
          registrarName: "Registrar",
          level: "tier-1",
          status: "attested",
          attestedAt: "2026-11-30T00:00:00.000Z",
          proofHash: HASH,
          registrarAccount: WALLET,
          signature: "0x1234" as Hex,
          createdAt: "2026-11-30T00:00:00.000Z",
        },
      }).record.status,
      "attested",
    );
  });
});
