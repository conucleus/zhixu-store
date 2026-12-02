// SSR contract tests for @zhixu-store/ui shared neutral components.
// Verifies gating/onboarding URLs, consent notice/options, raw vs presented
// compliance bundle rendering, named verification error codes, and disclosure receipts.

import {
  COMPLIANCE_BUNDLE_SCHEMA_VERSION,
  buildOnboardingUrl,
  type ComplianceBundle,
  type ComplianceBundleVerificationResult,
} from "@zhixu-store/client/compliance";
import type {
  ComplianceProofPackVerificationResult,
  DisclosureReceiptVerificationResult,
} from "@zhixu-store/client/store-read";
import {
  ZERO_BYTES32,
  type StoreComplianceProofPack,
  type StoreDisclosureReceipt,
} from "@zhixu-store/contract";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  CompliancePackViewer,
  DisclosureConsentModal,
  DisclosureReceiptsTable,
  SupplierStatusGate,
} from "../src/index.js";

const ACCOUNT = "0x1111111111111111111111111111111111111111" as const;
const SID_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const SID_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;
const VIEWER_SID = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as const;
const PLAN_ID = "0x1000000000000000000000000000000000000000000000000000000000000001" as const;
const ORDER_ID = "0x2000000000000000000000000000000000000000000000000000000000000002" as const;
const STAGE_ID = "0x3000000000000000000000000000000000000000000000000000000000000003" as const;
const SOURCE_ID = "0x4000000000000000000000000000000000000000000000000000000000000004" as const;
const SIGNAL_ID = "0x5000000000000000000000000000000000000000000000000000000000000005" as const;
const PAYLOAD_HASH = "0x6000000000000000000000000000000000000000000000000000000000000006" as const;
const TX_HASH = "0x7000000000000000000000000000000000000000000000000000000000000007" as const;
const PACK_HASH = "0x8000000000000000000000000000000000000000000000000000000000000008" as const;
const ATTESTATION_UID =
  "0x9000000000000000000000000000000000000000000000000000000000000009" as const;
const RECEIPT_ID_1 = "0xa100000000000000000000000000000000000000000000000000000000000001" as const;
const RECEIPT_ID_2 = "0xa200000000000000000000000000000000000000000000000000000000000002" as const;

function makeProofPack(): StoreComplianceProofPack {
  return {
    schemaVersion: "uvp.complianceProofPack.v1",
    generatedAt: "2026-11-26T10:00:00.000Z",
    chainId: 84532,
    asOfBlock: "12345678",
    packHash: PACK_HASH,
    rootOrder: {
      planId: PLAN_ID,
      orderId: ORDER_ID,
    },
    orders: [
      {
        planId: PLAN_ID,
        orderId: ORDER_ID,
        relationToRoot: "root",
        milestones: [
          {
            sourceId: SOURCE_ID,
            signalId: SIGNAL_ID,
            stageId: STAGE_ID,
            submitter: ACCOUNT,
            payloadHash: PAYLOAD_HASH,
            provenance: {
              chainId: 84532,
              contractAddress: "0x3333333333333333333333333333333333333333",
              blockNumber: "12345600",
              transactionHash: TX_HASH,
              logIndex: 0,
            },
          },
        ],
      },
    ],
    dockLinks: [],
    participants: [
      {
        sid: SID_A,
        account: ACCOUNT,
        onChainStatus: "active",
        roles: [
          {
            planId: PLAN_ID,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
          },
        ],
        kybAttestations: [
          {
            attestationUid: ATTESTATION_UID,
            version: 1,
            registrarAccount: "0x2222222222222222222222222222222222222222",
            registrarAuthorized: true,
            authorizedAtEvent: true,
            onChainRevokedAt: "1732615200",
            registrarName: "Neutral Registrar",
            level: "L2",
            status: "revoked",
            attestedAt: "2026-11-20T00:00:00.000Z",
            proofHash: PAYLOAD_HASH,
            signature: "0x1234",
            createdAt: "2026-11-20T00:00:00.000Z",
          },
        ],
      },
    ],
    documentFingerprints: [
      {
        planId: PLAN_ID,
        orderId: ORDER_ID,
        stageId: STAGE_ID,
        fileKey: "primary_record",
        payload: PAYLOAD_HASH,
        updatedAt: {
          chainId: 84532,
          contractAddress: "0x3333333333333333333333333333333333333333",
          blockNumber: "12345610",
          transactionHash: TX_HASH,
          logIndex: 1,
        },
      },
    ],
  };
}

function makeReceipt(overrides: Partial<StoreDisclosureReceipt> = {}): StoreDisclosureReceipt {
  return {
    receiptId: RECEIPT_ID_1,
    chainId: 84532,
    viewerAccount: ACCOUNT,
    viewerSid: VIEWER_SID,
    targetSid: SID_A,
    planId: PLAN_ID,
    orderId: ORDER_ID,
    scope: "proof_pack",
    purpose: "compliance_audit",
    disclosedSids: [SID_A, SID_B],
    disclosedHash: PACK_HASH,
    salt: PAYLOAD_HASH,
    nonce: SIGNAL_ID,
    issuedAt: 1732615000,
    expiresAt: 1732615300,
    viewerSignature: "0xabcd",
    createdAt: "2026-11-26T10:00:00.000Z",
    ...overrides,
  };
}

describe("SupplierStatusGate", () => {
  it("renders children when status is allowed (active by default)", () => {
    const html = renderToStaticMarkup(
      <SupplierStatusGate
        state={{ account: ACCOUNT, sid: SID_A, status: "active" }}
        storeOrigin="https://store.example.com"
        chainId={84532}
      >
        <div data-testid="protected-slot">Protected Content</div>
      </SupplierStatusGate>,
    );

    expect(html).toContain("Protected Content");
    expect(html).not.toContain('data-uvp-component="supplier-status-gate"');
  });

  it.each(["unregistered", "pending", "revoked"] as const)(
    "renders hosted store onboarding URL when status is %s",
    (status) => {
      const state =
        status === "unregistered"
          ? { account: ACCOUNT, status }
          : { account: ACCOUNT, sid: SID_A, status };

      const expectedUrl = buildOnboardingUrl({
        storeOrigin: "https://store.example.com",
        chainId: 84532,
        account: ACCOUNT,
        tab: "identity",
        returnTo: "https://app.example.com/room",
      });

      const html = renderToStaticMarkup(
        <SupplierStatusGate
          state={state}
          storeOrigin="https://store.example.com"
          chainId={84532}
          returnTo="https://app.example.com/room"
        >
          <div>Hidden Content</div>
        </SupplierStatusGate>,
      );

      expect(html).not.toContain("Hidden Content");
      expect(html).toContain(`data-uvp-status="${status}"`);
      expect(html).toContain(`href="${expectedUrl.replaceAll("&", "&amp;")}"`);
      if (status !== "unregistered") {
        expect(html).toContain(SID_A);
      }
    },
  );
});

describe("DisclosureConsentModal", () => {
  it("returns empty markup when open is false", () => {
    const html = renderToStaticMarkup(
      <DisclosureConsentModal
        open={false}
        scope="proof_pack"
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />,
    );

    expect(html).toBe("");
  });

  it("renders wallet-signature audit notice and purpose options when open is true", () => {
    const html = renderToStaticMarkup(
      <DisclosureConsentModal
        open={true}
        scope="proof_pack"
        targetLabel="Supplier A"
        orderContext={{ planId: PLAN_ID, orderId: ORDER_ID }}
        purposeOptions={["counterparty_due_diligence", "regulatory_audit"]}
        defaultPurpose="regulatory_audit"
        requireOnChainCommitment={true}
        errorMessage="signature_rejected"
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />,
    );

    expect(html).toContain("本次查阅将由钱包签名留痕，并可被对方供应商查阅");
    expect(html).toContain('data-uvp-scope="proof_pack"');
    expect(html).toContain("counterparty_due_diligence");
    expect(html).toContain("regulatory_audit");
    expect(html).toContain('data-uvp-field="onchain-commitment-notice"');
    expect(html).toContain("signature_rejected");
  });
});

describe("CompliancePackViewer", () => {
  it("renders raw fingerprint hash and neutral identifiers in raw mode", () => {
    const proofPack = makeProofPack();
    const verification: ComplianceProofPackVerificationResult = {
      valid: true,
      errors: [],
      computedPackHash: PACK_HASH,
      onChainRevokedUids: [],
      disclosureReceiptAnchoredAt: 1732616000,
    };

    const html = renderToStaticMarkup(
      <CompliancePackViewer proofPack={proofPack} verification={verification} />,
    );

    expect(html).toContain('data-uvp-mode="raw"');
    expect(html).toContain('data-uvp-verification-status="valid"');
    expect(html).toContain(PACK_HASH);
    expect(html).toContain("12345678");
    expect(html).toContain("1732616000");
    expect(html).toContain(ATTESTATION_UID);
    expect(html).toContain("1732615200");
    expect(html).toContain(PAYLOAD_HASH);
    expect(html).toContain("primary_record");
  });

  it("renders presented titles, hash-mismatch badge, and named verification errors", () => {
    const proofPack = makeProofPack();
    const verification: ComplianceProofPackVerificationResult = {
      valid: false,
      errors: ["proof_pack_hash_mismatch", `kyb_revoked_onchain:${ATTESTATION_UID}`],
      computedPackHash: PACK_HASH,
      onChainRevokedUids: [ATTESTATION_UID],
    };

    const bundle: ComplianceBundle = {
      schemaVersion: COMPLIANCE_BUNDLE_SCHEMA_VERSION,
      assembledAt: "2026-11-26T10:05:00.000Z",
      presenterId: "example-app",
      rawProofPack: proofPack,
      verification,
      presentation: {
        roles: [
          {
            sid: SID_A,
            planId: PLAN_ID,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
            label: "Stage Executor Role",
          },
        ],
        milestones: [
          {
            planId: PLAN_ID,
            orderId: ORDER_ID,
            sourceId: SOURCE_ID,
            signalId: SIGNAL_ID,
            stageId: STAGE_ID,
            title: "Milestone Handover Completed",
            summary: "Signed milestone summary",
          },
        ],
        fileResources: [
          {
            planId: PLAN_ID,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
            fileKey: "primary_record",
            expectedPayloadHash: PAYLOAD_HASH,
            title: "Primary Record Artifact",
            mimeType: "application/pdf",
            computedContentHash: PACK_HASH,
            contentHashMatches: false,
          },
        ],
      },
    };

    const html = renderToStaticMarkup(<CompliancePackViewer bundle={bundle} />);

    expect(html).toContain('data-uvp-mode="presented"');
    expect(html).toContain('data-uvp-verification-status="invalid"');
    expect(html).toContain("Stage Executor Role");
    expect(html).toContain("Milestone Handover Completed");
    expect(html).toContain("Signed milestone summary");
    expect(html).toContain("Primary Record Artifact");
    expect(html).toContain('data-uvp-hash-match="false"');
    expect(html).toContain('data-uvp-error-code="proof_pack_hash_mismatch"');
    expect(html).toContain(`data-uvp-error-code="kyb_revoked_onchain:${ATTESTATION_UID}"`);
  });

  it("accepts ComplianceBundleVerificationResult and degrades top-level status when any fileResource hash mismatches", () => {
    const proofPack = makeProofPack();
    const passingProofPackVerification: ComplianceProofPackVerificationResult = {
      valid: true,
      errors: [],
      computedPackHash: PACK_HASH,
      onChainRevokedUids: [],
      disclosureReceiptAnchoredAt: 1732617000,
    };
    const bundleVerification: ComplianceBundleVerificationResult = {
      valid: true,
      errors: [],
      proofPackVerification: passingProofPackVerification,
    };

    const validBundleHtml = renderToStaticMarkup(
      <CompliancePackViewer proofPack={proofPack} verification={bundleVerification} />,
    );
    expect(validBundleHtml).toContain('data-uvp-verification-status="valid"');
    expect(validBundleHtml).toContain("1732617000");

    const tamperedBundle: ComplianceBundle = {
      schemaVersion: COMPLIANCE_BUNDLE_SCHEMA_VERSION,
      assembledAt: "2026-11-26T10:05:00.000Z",
      presenterId: "example-app",
      rawProofPack: proofPack,
      verification: passingProofPackVerification,
      presentation: {
        roles: [],
        milestones: [],
        fileResources: [
          {
            planId: PLAN_ID,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
            fileKey: "primary_record",
            expectedPayloadHash: PAYLOAD_HASH,
            title: "Tampered Primary Record",
            computedContentHash: PACK_HASH,
            contentHashMatches: false,
          },
        ],
      },
    };

    const degradedHtml = renderToStaticMarkup(
      <CompliancePackViewer bundle={tamperedBundle} verification={passingProofPackVerification} />,
    );
    expect(degradedHtml).toContain('data-uvp-verification-status="invalid"');
    expect(degradedHtml).toContain('data-uvp-badge="invalid"');
    expect(degradedHtml).toContain(
      'data-uvp-error-code="bundle_file_resource_hash_mismatch:primary_record"',
    );
  });
});

describe("DisclosureReceiptsTable", () => {
  it("renders multi-target disclosedSids, fail-closed anchor state requiring proof and passing anchor verification, and verification badges", () => {
    const ANCHOR_ROOT = "0xb100000000000000000000000000000000000000000000000000000000000001" as const;
    const anchoredReceipt = makeReceipt({
      receiptId: RECEIPT_ID_1,
      anchorRoot: ANCHOR_ROOT,
      anchorTxHash: TX_HASH,
      merkleProof: [PAYLOAD_HASH],
    });
    const unanchoredReceipt = makeReceipt({
      receiptId: RECEIPT_ID_2,
      purpose: "dispute_review",
      disclosedSids: [SID_A],
    });
    const forgedTxOnlyReceipt = makeReceipt({
      receiptId: "0xa300000000000000000000000000000000000000000000000000000000000003" as const,
      purpose: "forged_tx_only",
      anchorTxHash: TX_HASH,
    });
    const rootOnlyReceipt = makeReceipt({
      receiptId: "0xa400000000000000000000000000000000000000000000000000000000000004" as const,
      purpose: "recovered_root_only",
      anchorRoot: ANCHOR_ROOT,
      merkleProof: [PAYLOAD_HASH],
    });
    const missingProofReceipt = makeReceipt({
      receiptId: "0xa500000000000000000000000000000000000000000000000000000000000005" as const,
      purpose: "missing_merkle_proof",
      anchorRoot: ANCHOR_ROOT,
      anchorTxHash: TX_HASH,
    });
    const zeroRootReceipt = makeReceipt({
      receiptId: "0xa600000000000000000000000000000000000000000000000000000000000006" as const,
      purpose: "zero_anchor_root",
      anchorRoot: ZERO_BYTES32,
      merkleProof: [],
    });

    const verifications: Readonly<Record<string, DisclosureReceiptVerificationResult>> = {
      [RECEIPT_ID_1]: { valid: true, errors: [], anchoredAt: 1732616000 },
      [RECEIPT_ID_2]: { valid: false, errors: ["disclosure_receipt_unanchored"] },
    };

    const html = renderToStaticMarkup(
      <DisclosureReceiptsTable
        receipts={[anchoredReceipt, unanchoredReceipt]}
        verifications={verifications}
        onExportReceipt={() => undefined}
      />,
    );

    expect(html).toContain(VIEWER_SID);
    expect(html).toContain(SID_A);
    expect(html).toContain(SID_B);
    expect(html).toContain(TX_HASH);
    expect(html).toContain('data-uvp-anchored="true"');
    expect(html).toContain('data-uvp-anchored="false"');
    expect(html).toContain("未锚定");
    expect(html).toContain('data-uvp-verification-status="valid"');
    expect(html).toContain('data-uvp-verification-status="invalid"');
    expect(html).toContain('data-uvp-error-code="disclosure_receipt_unanchored"');
    expect(html).toContain('data-uvp-action="export-receipt"');

    const forgedHtml = renderToStaticMarkup(
      <DisclosureReceiptsTable receipts={[forgedTxOnlyReceipt]} />,
    );
    expect(forgedHtml).toContain('data-uvp-anchored="false"');
    expect(forgedHtml).toContain("未锚定");
    expect(forgedHtml).not.toContain(TX_HASH);

    const rootOnlyHtml = renderToStaticMarkup(
      <DisclosureReceiptsTable receipts={[rootOnlyReceipt]} />,
    );
    expect(rootOnlyHtml).toContain('data-uvp-anchored="true"');
    expect(rootOnlyHtml).toContain(ANCHOR_ROOT);

    const missingProofHtml = renderToStaticMarkup(
      <DisclosureReceiptsTable receipts={[missingProofReceipt]} />,
    );
    expect(missingProofHtml).toContain('data-uvp-anchored="false"');
    expect(missingProofHtml).toContain("未锚定");
    expect(missingProofHtml).not.toContain(TX_HASH);

    const zeroRootHtml = renderToStaticMarkup(
      <DisclosureReceiptsTable receipts={[zeroRootReceipt]} />,
    );
    expect(zeroRootHtml).toContain('data-uvp-anchored="false"');
    expect(zeroRootHtml).toContain("未锚定");

    for (const anchorError of [
      "disclosure_receipt_root_not_anchored_onchain",
      "disclosure_receipt_merkle_proof_invalid",
      "disclosure_receipt_anchor_root_invalid",
      "disclosure_receipt_anchor_tx_hash_invalid",
      "disclosure_receipt_missing_merkle_proof",
    ]) {
      const failedAnchorHtml = renderToStaticMarkup(
        <DisclosureReceiptsTable
          receipts={[anchoredReceipt]}
          verifications={{
            [RECEIPT_ID_1]: { valid: false, errors: [anchorError] },
          }}
        />,
      );
      expect(failedAnchorHtml).toContain('data-uvp-anchored="false"');
      expect(failedAnchorHtml).toContain("未锚定");
      expect(failedAnchorHtml).not.toContain(TX_HASH);
      expect(failedAnchorHtml).toContain(`data-uvp-error-code="${anchorError}"`);
    }
  });
});
