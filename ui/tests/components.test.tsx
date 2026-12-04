// SSR contract tests for @zhixu-store/ui shared neutral components.
// Covers 2-state onboarding + orthogonal federated KYB trust gating,
// disclosure consent scopes (profile / disclosure_receipts), compliance pack
// plans/participants/3-state document/chain-fact/receipt rendering, and
// fail-closed disclosure receipt anchor & anchorer rendering.

import {
  COMPLIANCE_BUNDLE_SCHEMA_VERSION,
  DISCLOSURE_SCOPES,
  buildOnboardingUrl,
  complianceDocumentContentKey,
  type ComplianceBundle,
  type ComplianceBundleVerificationResult,
  type SupplierKybTrustState,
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
const ACCOUNT_B = "0x2222222222222222222222222222222222222222" as const;
const ANCHORER = "0x4444444444444444444444444444444444444444" as const;
const ATTESTER_ACCOUNT = "0x5555555555555555555555555555555555555555" as const;
const SID_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as const;
const SID_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as const;
const VIEWER_SID = "0xcccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as const;
const PLAN_ID_A = "0x1000000000000000000000000000000000000000000000000000000000000001" as const;
const PLAN_ID_B = "0x1000000000000000000000000000000000000000000000000000000000000002" as const;
const PLAN_HASH_A = "0x1100000000000000000000000000000000000000000000000000000000000001" as const;
const PLAN_HASH_B = "0x1100000000000000000000000000000000000000000000000000000000000002" as const;
const ORDER_ID = "0x2000000000000000000000000000000000000000000000000000000000000002" as const;
const STAGE_ID = "0x3000000000000000000000000000000000000000000000000000000000000003" as const;
const SOURCE_ID = "0x4000000000000000000000000000000000000000000000000000000000000004" as const;
const SIGNAL_ID = "0x5000000000000000000000000000000000000000000000000000000000000005" as const;
const PAYLOAD_HASH_1 = "0x6000000000000000000000000000000000000000000000000000000000000006" as const;
const PAYLOAD_HASH_2 = "0x6000000000000000000000000000000000000000000000000000000000000007" as const;
const PAYLOAD_HASH_3 = "0x6000000000000000000000000000000000000000000000000000000000000008" as const;
const TX_HASH = "0x7000000000000000000000000000000000000000000000000000000000000007" as const;
const PACK_HASH = "0x8000000000000000000000000000000000000000000000000000000000000008" as const;
const ANCHOR_ROOT = "0xb100000000000000000000000000000000000000000000000000000000000001" as const;
const ATTESTATION_UID =
  "0x9000000000000000000000000000000000000000000000000000000000000009" as const;
const KYZ_UID_A = "0x9100000000000000000000000000000000000000000000000000000000000001" as const;
const KYZ_UID_B = "0x9100000000000000000000000000000000000000000000000000000000000002" as const;
const RECEIPT_ID_1 = "0xa100000000000000000000000000000000000000000000000000000000000001" as const;
const RECEIPT_ID_2 = "0xa200000000000000000000000000000000000000000000000000000000000002" as const;

function makeReceipt(overrides: Partial<StoreDisclosureReceipt> = {}): StoreDisclosureReceipt {
  return {
    receiptId: RECEIPT_ID_1,
    chainId: 84532,
    viewerAccount: ACCOUNT,
    viewerSid: VIEWER_SID,
    targetSid: SID_A,
    planId: PLAN_ID_A,
    orderId: ORDER_ID,
    scope: "profile",
    purpose: "Counterparty review",
    disclosedSids: [SID_A, SID_B],
    disclosedHash: PACK_HASH,
    salt: PAYLOAD_HASH_1,
    nonce: SIGNAL_ID,
    issuedAt: 1732615000,
    expiresAt: 1732615300,
    viewerSignature: "0xabcd",
    createdAt: "2026-11-26T10:00:00.000Z",
    ...overrides,
  };
}

function makeProofPack(): StoreComplianceProofPack {
  return {
    schemaVersion: "uvp.complianceProofPack.v1",
    generatedAt: "2026-11-26T10:00:00.000Z",
    chainId: 84532,
    asOfBlock: "12345678",
    packHash: PACK_HASH,
    rootOrder: {
      planId: PLAN_ID_A,
      orderId: ORDER_ID,
    },
    plans: [
      {
        planId: PLAN_ID_A,
        planHash: PLAN_HASH_A,
        publisher: ACCOUNT,
        descriptor: {
          version: 1,
          displayName: "Standard Coordination Rule",
          regions: ["US"],
          categories: ["Logistics"],
          capabilities: ["Tracking"],
          registeredBy: ACCOUNT,
          signature: "0x1234",
          createdAt: "2026-11-19T00:00:00.000Z",
        },
        attestations: [
          {
            attestationUid: KYZ_UID_A,
            version: 1,
            attesterAccount: ATTESTER_ACCOUNT,
            attesterName: "Trusted Rule Authority",
            level: "L2",
            status: "attested",
            attestedAt: "2026-11-19T01:00:00.000Z",
            proofHash: PAYLOAD_HASH_1,
            signature: "0x1234",
            createdAt: "2026-11-19T01:00:00.000Z",
          },
        ],
      },
      {
        planId: PLAN_ID_B,
        planHash: PLAN_HASH_B,
        publisher: ACCOUNT_B,
        descriptor: {
          version: 1,
          displayName: "Unverified External Rule",
          regions: ["EU"],
          categories: [],
          capabilities: [],
          registeredBy: ACCOUNT_B,
          signature: "0x1234",
          createdAt: "2026-11-19T02:00:00.000Z",
        },
        attestations: [
          {
            attestationUid: KYZ_UID_B,
            version: 1,
            attesterAccount: ACCOUNT_B,
            attesterName: "Unknown Issuer",
            level: "L1",
            status: "attested",
            attestedAt: "2026-11-19T02:00:00.000Z",
            proofHash: PAYLOAD_HASH_2,
            signature: "0x1234",
            createdAt: "2026-11-19T02:00:00.000Z",
          },
        ],
      },
    ],
    orders: [
      {
        planId: PLAN_ID_A,
        planHash: PLAN_HASH_A,
        orderId: ORDER_ID,
        relationToRoot: "root",
        milestones: [
          {
            sourceId: SOURCE_ID,
            signalId: SIGNAL_ID,
            stageId: STAGE_ID,
            submitter: ACCOUNT,
            payloadHash: PAYLOAD_HASH_1,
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
        profile: {
          version: 1,
          entityType: "organization",
          visibility: "public",
          displayName: "Alpha Supplier",
          regions: ["US"],
          categories: ["Logistics"],
          capabilities: ["Tracking"],
          registeredBy: ACCOUNT,
          signature: "0x1234",
          createdAt: "2026-11-20T00:00:00.000Z",
        },
        roles: [
          {
            planId: PLAN_ID_A,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
          },
        ],
        kybAttestations: [
          {
            attestationUid: ATTESTATION_UID,
            version: 1,
            registrarAccount: ATTESTER_ACCOUNT,
            registrarName: "Trusted CA",
            level: "L2",
            status: "attested",
            attestedAt: "2026-11-20T00:00:00.000Z",
            proofHash: PAYLOAD_HASH_1,
            signature: "0x1234",
            createdAt: "2026-11-20T00:00:00.000Z",
          },
        ],
      },
      {
        sid: SID_B,
        account: ACCOUNT_B,
        onChainStatus: "active",
        profile: {
          version: 1,
          entityType: "organization",
          visibility: "private",
          displayName: "Beta Supplier",
          regions: [],
          categories: [],
          capabilities: [],
          registeredBy: ACCOUNT_B,
          signature: "0x1234",
          createdAt: "2026-11-20T00:00:00.000Z",
        },
        roles: [],
        kybAttestations: [],
      },
    ],
    documentFingerprints: [
      {
        planId: PLAN_ID_A,
        orderId: ORDER_ID,
        stageId: STAGE_ID,
        fileKey: "matched_doc",
        payload: PAYLOAD_HASH_1,
        updatedAt: {
          chainId: 84532,
          contractAddress: "0x3333333333333333333333333333333333333333",
          blockNumber: "12345610",
          transactionHash: TX_HASH,
          logIndex: 1,
        },
      },
      {
        planId: PLAN_ID_A,
        orderId: ORDER_ID,
        stageId: STAGE_ID,
        fileKey: "mismatched_doc",
        payload: PAYLOAD_HASH_2,
        updatedAt: {
          chainId: 84532,
          contractAddress: "0x3333333333333333333333333333333333333333",
          blockNumber: "12345611",
          transactionHash: TX_HASH,
          logIndex: 2,
        },
      },
      {
        planId: PLAN_ID_A,
        orderId: ORDER_ID,
        stageId: STAGE_ID,
        fileKey: "missing_doc",
        payload: PAYLOAD_HASH_3,
        updatedAt: {
          chainId: 84532,
          contractAddress: "0x3333333333333333333333333333333333333333",
          blockNumber: "12345612",
          transactionHash: TX_HASH,
          logIndex: 3,
        },
      },
    ],
    disclosureReceipts: [
      makeReceipt({
        receiptId: RECEIPT_ID_1,
        anchorRoot: ANCHOR_ROOT,
        anchorer: ANCHORER,
        anchorTxHash: TX_HASH,
        merkleProof: [PAYLOAD_HASH_1],
      }),
    ],
  };
}

function makeKybTrustState(
  status: SupplierKybTrustState["status"],
  overrides: Partial<SupplierKybTrustState> = {},
): SupplierKybTrustState {
  return {
    chainId: 84532,
    sid: SID_A,
    account: ACCOUNT,
    status,
    trustedAttestations: [],
    verifiedAttestations: [],
    storeErrors: [],
    reachableStoreCount: status === "unknown" ? 0 : 1,
    totalStoreCount: 1,
    ...overrides,
  };
}

describe("SupplierStatusGate", () => {
  it("blocks unregistered accounts with onboarding URL and passes registered accounts immediately", () => {
    const expectedUrl = buildOnboardingUrl({
      storeOrigin: "https://store.example.com",
      chainId: 84532,
      account: ACCOUNT,
      tab: "identity",
      returnTo: "https://app.example.com/room",
    });

    const unregisteredHtml = renderToStaticMarkup(
      <SupplierStatusGate
        state={{ account: ACCOUNT, status: "unregistered" }}
        storeOrigin="https://store.example.com"
        chainId={84532}
        returnTo="https://app.example.com/room"
      >
        <div>Protected Content</div>
      </SupplierStatusGate>,
    );

    expect(unregisteredHtml).not.toContain("Protected Content");
    expect(unregisteredHtml).toContain('data-uvp-status="unregistered"');
    expect(unregisteredHtml).toContain('data-uvp-blocked="true"');
    expect(unregisteredHtml).toContain(`href="${expectedUrl.replaceAll("&", "&amp;")}"`);
    expect(unregisteredHtml).toContain("<details");

    const registeredHtml = renderToStaticMarkup(
      <SupplierStatusGate
        state={{ account: ACCOUNT, sid: SID_A, status: "registered" }}
        storeOrigin="https://store.example.com"
        chainId={84532}
      >
        <div data-testid="protected-slot">Protected Content</div>
      </SupplierStatusGate>,
    );

    expect(registeredHtml).toContain("Protected Content");
    expect(registeredHtml).not.toContain('data-uvp-component="supplier-status-gate"');
  });

  it("renders orthogonal KYB trust badges without blocking by default and blocks when requireTrustedKyb is true", () => {
    const cases = [
      { status: "trusted" as const, label: "Verified" },
      { status: "untrusted" as const, label: "Unverified" },
      { status: "unknown" as const, label: "Unable to verify" },
    ];

    for (const { status, label } of cases) {
      const kybTrustState = makeKybTrustState(status, {
        ...(status === "unknown"
          ? {
              storeErrors: [
                {
                  storeIndex: 0,
                  storeId: "https://store-a.example.com",
                  operation: "getSupplier",
                  sid: SID_A,
                  code: "timeout",
                  message: "connect timeout",
                },
              ],
            }
          : {}),
      });

      const nonBlockingHtml = renderToStaticMarkup(
        <SupplierStatusGate
          state={{ account: ACCOUNT, sid: SID_A, status: "registered" }}
          kybTrustState={kybTrustState}
          storeOrigin="https://store.example.com"
          chainId={84532}
        >
          <div>Main Workspace</div>
        </SupplierStatusGate>,
      );

      expect(nonBlockingHtml).toContain("Main Workspace");
      expect(nonBlockingHtml).toContain(`data-uvp-kyb-status="${status}"`);
      expect(nonBlockingHtml).toContain('data-uvp-blocked="false"');
      expect(nonBlockingHtml).toContain(label);

      if (status === "unknown") {
        expect(nonBlockingHtml).toContain('data-uvp-field="store-errors-notice"');
        expect(nonBlockingHtml).toContain("<details");
        expect(nonBlockingHtml).toContain("https://store-a.example.com");
        expect(nonBlockingHtml).toContain('data-uvp-error-code="timeout"');
      }

      const strictHtml = renderToStaticMarkup(
        <SupplierStatusGate
          state={{ account: ACCOUNT, sid: SID_A, status: "registered" }}
          kybTrustState={kybTrustState}
          requireTrustedKyb={true}
          storeOrigin="https://store.example.com"
          chainId={84532}
        >
          <div>Strict Workspace</div>
        </SupplierStatusGate>,
      );

      if (status === "trusted") {
        expect(strictHtml).toContain("Strict Workspace");
        expect(strictHtml).toContain('data-uvp-blocked="false"');
      } else {
        expect(strictHtml).not.toContain("Strict Workspace");
        expect(strictHtml).toContain('data-uvp-blocked="true"');
        expect(strictHtml).toContain('data-uvp-action="open-onboarding"');
      }
    }
  });
});

describe("DisclosureConsentModal", () => {
  it("supports only profile and disclosure_receipts scopes with no proof_pack residue", () => {
    expect(DISCLOSURE_SCOPES).toEqual(["profile", "disclosure_receipts"]);
    expect(DISCLOSURE_SCOPES).not.toContain("proof_pack");

    const closedHtml = renderToStaticMarkup(
      <DisclosureConsentModal
        open={false}
        scope="profile"
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />,
    );
    expect(closedHtml).toBe("");

    const profileHtml = renderToStaticMarkup(
      <DisclosureConsentModal
        open={true}
        scope="profile"
        targetLabel="Alpha Supplier"
        orderContext={{ planId: PLAN_ID_A, orderId: ORDER_ID }}
        purposeOptions={["Counterparty due diligence", "Compliance audit"]}
        defaultPurpose="Compliance audit"
        requireOnChainCommitment={true}
        errorMessage="Signature cancelled"
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />,
    );

    expect(profileHtml).toContain('data-uvp-scope="profile"');
    expect(profileHtml).toContain("Supplier profile");
    expect(profileHtml).toContain("Alpha Supplier");
    expect(profileHtml).toContain("Compliance audit");
    expect(profileHtml).toContain('data-uvp-field="onchain-commitment-notice"');
    expect(profileHtml).toContain("Signature cancelled");
    expect(profileHtml).toContain("<details");

    const receiptsHtml = renderToStaticMarkup(
      <DisclosureConsentModal
        open={true}
        scope="disclosure_receipts"
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />,
    );
    expect(receiptsHtml).toContain('data-uvp-scope="disclosure_receipts"');
    expect(receiptsHtml).toContain("Disclosure history");
  });
});

describe("CompliancePackViewer", () => {
  it("renders plans KYZ trust, participants without registrarAuthorized, disclosureReceipts, chainFactsVerified toggle, and 3-state document verification", () => {
    const proofPack = makeProofPack();
    const matchedKey = complianceDocumentContentKey(proofPack.documentFingerprints[0]!);
    const mismatchedKey = complianceDocumentContentKey(proofPack.documentFingerprints[1]!);
    const missingKey = complianceDocumentContentKey(proofPack.documentFingerprints[2]!);

    const proofPackResult: ComplianceProofPackVerificationResult = {
      valid: false,
      errors: [
        `plan_no_trusted_kyz:${PLAN_ID_B}`,
        `participant_no_trusted_kyb:${SID_B}`,
      ],
      computedPackHash: PACK_HASH,
      onChainRevokedUids: [],
      chainFactsVerified: true,
      untrustedParticipantSids: [SID_B],
      untrustedPlanIds: [PLAN_ID_B],
      disclosureReceiptAnchoredAtById: {
        [RECEIPT_ID_1]: 1732616000,
      },
    };

    const bundleVerification: ComplianceBundleVerificationResult = {
      valid: false,
      errors: [...proofPackResult.errors, `document_content_mismatch:${mismatchedKey}`],
      proofPackResult,
      documentVerifications: [
        {
          key: matchedKey,
          planId: PLAN_ID_A,
          orderId: ORDER_ID,
          stageId: STAGE_ID,
          fileKey: "matched_doc",
          onChainPayload: PAYLOAD_HASH_1,
          schemeId: "raw-keccak256",
          status: "matched",
        },
        {
          key: mismatchedKey,
          planId: PLAN_ID_A,
          orderId: ORDER_ID,
          stageId: STAGE_ID,
          fileKey: "mismatched_doc",
          onChainPayload: PAYLOAD_HASH_2,
          schemeId: "raw-keccak256",
          status: "mismatch",
          error: `document_content_mismatch:${mismatchedKey}`,
        },
        {
          key: missingKey,
          planId: PLAN_ID_A,
          orderId: ORDER_ID,
          stageId: STAGE_ID,
          fileKey: "missing_doc",
          onChainPayload: PAYLOAD_HASH_3,
          schemeId: "raw-keccak256",
          status: "unverified_no_content",
        },
      ],
      matchedDocumentCount: 1,
      unverifiedDocumentCount: 1,
      mismatchedDocumentCount: 1,
      payloadVerificationScheme: "raw-keccak256",
    };

    const bundle: ComplianceBundle = {
      schemaVersion: COMPLIANCE_BUNDLE_SCHEMA_VERSION,
      assembledAt: "2026-11-26T10:05:00.000Z",
      presenterId: "example-app",
      payloadVerificationScheme: "raw-keccak256",
      rawProofPack: proofPack,
      verification: proofPackResult,
      presentation: {
        roles: [
          {
            sid: SID_A,
            planId: PLAN_ID_A,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
            label: "Primary Executor",
          },
        ],
        milestones: [
          {
            planId: PLAN_ID_A,
            orderId: ORDER_ID,
            sourceId: SOURCE_ID,
            signalId: SIGNAL_ID,
            stageId: STAGE_ID,
            title: "Milestone Handover Completed",
            summary: "Signed handover record",
          },
        ],
        fileResources: [
          {
            planId: PLAN_ID_A,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
            fileKey: "matched_doc",
            expectedPayloadHash: PAYLOAD_HASH_1,
            title: "Delivery Confirmation",
            mimeType: "application/pdf",
            contentHashMatches: true,
          },
          {
            planId: PLAN_ID_A,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
            fileKey: "mismatched_doc",
            expectedPayloadHash: PAYLOAD_HASH_2,
            title: "Altered Invoice",
            contentHashMatches: false,
          },
          {
            planId: PLAN_ID_A,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
            fileKey: "missing_doc",
            expectedPayloadHash: PAYLOAD_HASH_3,
            title: "Unprovided Certificate",
            contentHashMatches: true,
          },
        ],
      },
    };

    const onChainHtml = renderToStaticMarkup(
      <CompliancePackViewer bundle={bundle} verification={bundleVerification} />,
    );

    expect(onChainHtml).toContain('data-uvp-mode="presented"');
    expect(onChainHtml).toContain('data-uvp-chain-facts-verified="true"');
    expect(onChainHtml).toContain("Verified on chain");

    expect(onChainHtml).toContain("Standard Coordination Rule");
    expect(onChainHtml).toContain("Unverified External Rule");
    expect(onChainHtml).toContain("Certified by trusted authority");
    expect(onChainHtml).toContain("Not certified by a trusted authority");

    expect(onChainHtml).toContain("Alpha Supplier");
    expect(onChainHtml).toContain("Beta Supplier");
    expect(onChainHtml).toContain("Verified by trusted authority");
    expect(onChainHtml).toContain("Not verified by a trusted authority");
    expect(onChainHtml).not.toContain("registrar-authorized");
    expect(onChainHtml).not.toContain("authorized-at-event");

    expect(onChainHtml).toContain('data-uvp-document-status="matched"');
    expect(onChainHtml).toContain("File matches record");
    expect(onChainHtml).toContain('data-uvp-document-status="mismatch"');
    expect(onChainHtml).toContain("File does not match record");
    expect(onChainHtml).toContain('data-uvp-document-status="unverified_no_content"');
    expect(onChainHtml).toContain("File not provided for check");
    expect(onChainHtml).toContain('data-uvp-field="matched-document-count" data-uvp-count="1"');
    expect(onChainHtml).toContain('data-uvp-field="unverified-document-count" data-uvp-count="1"');
    expect(onChainHtml).toContain('data-uvp-field="mismatched-document-count" data-uvp-count="1"');

    expect(onChainHtml).toContain('data-uvp-section="disclosure-receipts"');
    expect(onChainHtml).toContain('data-uvp-anchor-verified="onchain"');
    expect(onChainHtml).toContain(ANCHORER);
    expect(onChainHtml).toContain("1732616000");

    expect(onChainHtml).toContain(`data-uvp-error-code="plan_no_trusted_kyz:${PLAN_ID_B}"`);
    expect(onChainHtml).toContain(`data-uvp-error-code="participant_no_trusted_kyb:${SID_B}"`);
    expect(onChainHtml).toContain(
      `data-uvp-error-code="document_content_mismatch:${mismatchedKey}"`,
    );

    const offlineVerification: ComplianceProofPackVerificationResult = {
      valid: true,
      errors: [],
      computedPackHash: PACK_HASH,
      onChainRevokedUids: [],
      chainFactsVerified: false,
      untrustedParticipantSids: [],
      untrustedPlanIds: [],
      disclosureReceiptAnchoredAtById: {},
    };
    const offlineHtml = renderToStaticMarkup(
      <CompliancePackViewer proofPack={proofPack} verification={offlineVerification} />,
    );
    expect(offlineHtml).toContain('data-uvp-chain-facts-verified="false"');
    expect(offlineHtml).toContain("Offline verification only — chain records not checked");
    expect(offlineHtml).not.toContain("File matches record");
    expect(offlineHtml).toContain("File not provided for check");
  });

  it("never marks documents as matched from untrusted JSON booleans alone and fails closed on declared mismatch", () => {
    const proofPack = makeProofPack();
    const passingProofPackVerification: ComplianceProofPackVerificationResult = {
      valid: true,
      errors: [],
      computedPackHash: PACK_HASH,
      onChainRevokedUids: [],
      chainFactsVerified: false,
      untrustedParticipantSids: [],
      untrustedPlanIds: [],
      disclosureReceiptAnchoredAtById: {},
    };

    const unverifiedJsonBooleanBundle: ComplianceBundle = {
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
            planId: PLAN_ID_A,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
            fileKey: "matched_doc",
            expectedPayloadHash: PAYLOAD_HASH_1,
            title: "Claimed Valid Without Verification",
            contentHashMatches: true,
          },
          {
            planId: PLAN_ID_A,
            orderId: ORDER_ID,
            stageId: STAGE_ID,
            fileKey: "mismatched_doc",
            expectedPayloadHash: PAYLOAD_HASH_2,
            title: "Tampered Document",
            contentHashMatches: false,
          },
        ],
      },
    };

    const html = renderToStaticMarkup(
      <CompliancePackViewer
        bundle={unverifiedJsonBooleanBundle}
        verification={passingProofPackVerification}
      />,
    );

    expect(html).not.toContain("File matches record");
    expect(html).toContain('data-uvp-document-status="unverified_no_content"');
    expect(html).toContain('data-uvp-document-status="mismatch"');
    expect(html).toContain('data-uvp-verification-status="invalid"');
    expect(html).toContain('data-uvp-badge="invalid"');
  });
});

describe("DisclosureReceiptsTable", () => {
  it("renders anchorer, anchoredAtByReceiptId, and fails closed on missing proof or anchor errors", () => {
    const anchoredReceipt = makeReceipt({
      receiptId: RECEIPT_ID_1,
      anchorRoot: ANCHOR_ROOT,
      anchorer: ANCHORER,
      anchorTxHash: TX_HASH,
      merkleProof: [PAYLOAD_HASH_1],
    });
    const unanchoredReceipt = makeReceipt({
      receiptId: RECEIPT_ID_2,
      purpose: "Dispute review",
      disclosedSids: [SID_A],
    });
    const forgedTxOnlyReceipt = makeReceipt({
      receiptId: "0xa300000000000000000000000000000000000000000000000000000000000003" as const,
      purpose: "Forged tx only",
      anchorTxHash: TX_HASH,
      anchorer: ANCHORER,
    });
    const zeroRootReceipt = makeReceipt({
      receiptId: "0xa600000000000000000000000000000000000000000000000000000000000006" as const,
      purpose: "Zero root",
      anchorRoot: ZERO_BYTES32,
      merkleProof: [],
      anchorer: ANCHORER,
    });

    const html = renderToStaticMarkup(
      <DisclosureReceiptsTable
        receipts={[anchoredReceipt, unanchoredReceipt]}
        anchoredAtByReceiptId={{ [RECEIPT_ID_1]: 1732616000 }}
        verifications={{
          [RECEIPT_ID_1]: { valid: true, errors: [] },
          [RECEIPT_ID_2]: { valid: false, errors: ["disclosure_receipt_unanchored"] },
        }}
        onExportReceipt={() => undefined}
      />,
    );

    expect(html).toContain('data-uvp-anchored="true"');
    expect(html).toContain('data-uvp-anchor-verified="onchain"');
    expect(html).toContain("Anchored on chain");
    expect(html).toContain('data-uvp-field="anchorer"');
    expect(html).toContain(ANCHORER);
    expect(html).toContain("1732616000");
    expect(html).toContain('data-uvp-anchored="false"');
    expect(html).toContain("Not anchored");
    expect(html).toContain('data-uvp-error-code="disclosure_receipt_unanchored"');
    expect(html).toContain('data-uvp-action="export-receipt"');

    const proofOnlyHtml = renderToStaticMarkup(
      <DisclosureReceiptsTable receipts={[anchoredReceipt]} />,
    );
    expect(proofOnlyHtml).toContain('data-uvp-anchored="true"');
    expect(proofOnlyHtml).toContain('data-uvp-anchor-verified="proof-only"');
    expect(proofOnlyHtml).toContain("Anchor proof present");
    expect(proofOnlyHtml).toContain(ANCHORER);

    const forgedHtml = renderToStaticMarkup(
      <DisclosureReceiptsTable
        receipts={[forgedTxOnlyReceipt, zeroRootReceipt]}
        anchoredAtByReceiptId={{ [forgedTxOnlyReceipt.receiptId]: 1732616000 }}
      />,
    );
    expect(forgedHtml).not.toContain('data-uvp-anchored="true"');
    expect(forgedHtml).not.toContain(TX_HASH);
    expect(forgedHtml).not.toContain(ANCHORER);

    for (const anchorError of [
      "disclosure_receipt_root_not_anchored_onchain",
      "disclosure_receipt_merkle_proof_invalid",
      "disclosure_receipt_untrusted_anchorer",
      "disclosure_receipt_missing_anchorer",
      "disclosure_receipt_anchorer_invalid",
      "disclosure_receipt_unexpected_anchorer",
    ]) {
      const failedHtml = renderToStaticMarkup(
        <DisclosureReceiptsTable
          receipts={[anchoredReceipt]}
          anchoredAtByReceiptId={{ [RECEIPT_ID_1]: 1732616000 }}
          verifications={{
            [RECEIPT_ID_1]: { valid: false, errors: [anchorError] },
          }}
        />,
      );
      expect(failedHtml).toContain('data-uvp-anchored="false"');
      expect(failedHtml).not.toContain(TX_HASH);
      expect(failedHtml).not.toContain(ANCHORER);
      expect(failedHtml).toContain(`data-uvp-error-code="${anchorError}"`);
    }
  });
});
