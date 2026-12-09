// SSR contract and security-boundary tests for @zhixu-store/ui components.
// Covers 2-state onboarding + orthogonal federated KYB trust gating, disclosure
// consent modal & purpose state transitions, fail-closed compliance pack
// verification (stale packHash, pack failure, attestation verdicts, unsigned
// presentation labels, 3-state documents), and fail-closed disclosure receipt
// anchor rendering.

import {
  COMPLIANCE_BUNDLE_SCHEMA_VERSION,
  complianceDocumentContentKey,
  type ComplianceBundle,
  type ComplianceBundleVerificationResult,
  type SupplierKybTrustState,
} from "@uvp-eth/store-client/compliance";
import type { ComplianceProofPackVerificationResult } from "@uvp-eth/store-client/store-read";
import {
  ZERO_BYTES32,
  type StoreComplianceProofPack,
  type StoreDisclosureReceipt,
  type StoreSupplierProfile,
} from "@uvp-eth/store-spec";
import { buildOnboardingUrl } from "@zhixu-store/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { resolveDisclosurePurpose } from "../src/DisclosureConsentModal.js";
import {
  CompliancePackViewer,
  DisclosureConsentModal,
  DisclosureReceiptsTable,
  SupplierStatusGate,
} from "../src/index.js";

const ACCOUNT = "0x1111111111111111111111111111111111111111" as const;
const ACCOUNT_B = "0x2222222222222222222222222222222222222222" as const;
const CONTRACT = "0x3333333333333333333333333333333333333333" as const;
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
const OTHER_PACK_HASH = "0x8000000000000000000000000000000000000000000000000000000000000009" as const;
const ANCHOR_ROOT = "0xb100000000000000000000000000000000000000000000000000000000000001" as const;
const ATTESTATION_UID =
  "0x9000000000000000000000000000000000000000000000000000000000000009" as const;
const ATTESTATION_UID_EXPIRED =
  "0x900000000000000000000000000000000000000000000000000000000000000a" as const;
const ATTESTATION_UID_SUPERSEDED =
  "0x900000000000000000000000000000000000000000000000000000000000000b" as const;
const KYZ_UID_A = "0x9100000000000000000000000000000000000000000000000000000000000001" as const;
const KYZ_UID_B = "0x9100000000000000000000000000000000000000000000000000000000000002" as const;
const RECEIPT_ID_1 = "0xa100000000000000000000000000000000000000000000000000000000000001" as const;
const RECEIPT_ID_2 = "0xa200000000000000000000000000000000000000000000000000000000000002" as const;

function uppercaseHexBody<T extends `0x${string}`>(value: T): T {
  return `0x${value.slice(2).toUpperCase()}` as T;
}

function makeProvenance(blockNumber: string, logIndex: number) {
  return {
    chainId: 84532,
    contractAddress: CONTRACT,
    blockNumber,
    transactionHash: TX_HASH,
    logIndex,
  };
}

function makeSupplierProfile(overrides: Partial<StoreSupplierProfile> = {}): StoreSupplierProfile {
  return {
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
    ...overrides,
  };
}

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

function makeAnchoredReceipt(
  overrides: Partial<StoreDisclosureReceipt> = {},
): StoreDisclosureReceipt {
  return makeReceipt({
    anchorRoot: ANCHOR_ROOT,
    anchorer: ANCHORER,
    anchorTxHash: TX_HASH,
    merkleProof: [PAYLOAD_HASH_1],
    ...overrides,
  });
}

function makeProofPackVerification(
  overrides: Partial<ComplianceProofPackVerificationResult> = {},
): ComplianceProofPackVerificationResult {
  return {
    valid: true,
    errors: [],
    computedPackHash: PACK_HASH,
    onChainRevokedUids: [],
    chainFactsStatus: overrides.chainFactsVerified ? "verified" : "not_checked",
    chainFactsVerified: false,
    trustedCaChecked: false,
    trustedPlanIds: [],
    trustedParticipantSids: [],
    untrustedParticipantSids: [],
    contractChipParticipantSids: [],
    untrustedPlanIds: [],
    attestationVerdictsByUid: {},
    disclosureReceiptAnchoredAtById: {},
    disclosureReceiptVerificationsById: {},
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
    rootOrder: { planId: PLAN_ID_A, orderId: ORDER_ID },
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
            provenance: makeProvenance("12345600", 0),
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
        profile: makeSupplierProfile(),
        roles: [{ planId: PLAN_ID_A, orderId: ORDER_ID, stageId: STAGE_ID }],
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
          {
            attestationUid: ATTESTATION_UID_EXPIRED,
            version: 1,
            registrarAccount: ATTESTER_ACCOUNT,
            registrarName: "Expired CA",
            level: "L1",
            status: "attested",
            attestedAt: "2025-01-01T00:00:00.000Z",
            proofHash: PAYLOAD_HASH_2,
            signature: "0x1234",
            createdAt: "2025-01-01T00:00:00.000Z",
          },
          {
            attestationUid: ATTESTATION_UID_SUPERSEDED,
            version: 1,
            registrarAccount: ATTESTER_ACCOUNT,
            registrarName: "Superseded CA",
            level: "L1",
            status: "attested",
            attestedAt: "2026-01-01T00:00:00.000Z",
            proofHash: PAYLOAD_HASH_3,
            signature: "0x1234",
            createdAt: "2026-01-01T00:00:00.000Z",
          },
        ],
      },
      {
        sid: SID_B,
        account: ACCOUNT_B,
        onChainStatus: "active",
        profile: makeSupplierProfile({
          visibility: "private",
          displayName: "Beta Supplier",
          regions: [],
          categories: [],
          capabilities: [],
          registeredBy: ACCOUNT_B,
        }),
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
        updatedAt: makeProvenance("12345610", 1),
      },
      {
        planId: PLAN_ID_A,
        orderId: ORDER_ID,
        stageId: STAGE_ID,
        fileKey: "mismatched_doc",
        payload: PAYLOAD_HASH_2,
        updatedAt: makeProvenance("12345611", 2),
      },
      {
        planId: PLAN_ID_A,
        orderId: ORDER_ID,
        stageId: STAGE_ID,
        fileKey: "missing_doc",
        payload: PAYLOAD_HASH_3,
        updatedAt: makeProvenance("12345612", 3),
      },
    ],
    disclosureReceipts: [makeAnchoredReceipt({ receiptId: RECEIPT_ID_1 })],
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
  it("blocks unregistered accounts immediately without inheriting stale kybTrustState and passes registered accounts", () => {
    const expectedUrl = buildOnboardingUrl({
      storeOrigin: "https://store.example.com",
      chainId: 84532,
      account: ACCOUNT,
      tab: "identity",
      returnTo: "https://app.example.com/room",
    });

    const staleKyb = makeKybTrustState("trusted", {
      profile: makeSupplierProfile({ displayName: "Stale Previous Supplier" }),
    });

    const unregisteredHtml = renderToStaticMarkup(
      <SupplierStatusGate
        state={{ account: ACCOUNT, status: "unregistered" }}
        kybTrustState={staleKyb}
        requireTrustedKyb={true}
        storeOrigin="https://store.example.com"
        chainId={84532}
        returnTo="https://app.example.com/room"
      >
        <div>Protected Content</div>
      </SupplierStatusGate>,
    );

    expect(unregisteredHtml).not.toContain("Protected Content");
    expect(unregisteredHtml).not.toContain("Stale Previous Supplier");
    expect(unregisteredHtml).not.toContain("data-uvp-kyb-status=");
    expect(unregisteredHtml).toContain('data-uvp-status="unregistered"');
    expect(unregisteredHtml).toContain('data-uvp-blocked="true"');
    expect(unregisteredHtml).toContain(`href="${expectedUrl.replaceAll("&", "&amp;")}"`);

    const registeredHtml = renderToStaticMarkup(
      <SupplierStatusGate
        state={{ account: ACCOUNT, sid: SID_A, status: "registered" }}
        storeOrigin="https://store.example.com"
        chainId={84532}
      >
        <div>Protected Content</div>
      </SupplierStatusGate>,
    );

    expect(registeredHtml).toContain("Protected Content");
    expect(registeredHtml).not.toContain('data-uvp-component="supplier-status-gate"');
  });

  it("renders orthogonal KYB trust badges non-blockingly by default and blocks non-trusted when requireTrustedKyb is true", () => {
    for (const status of ["trusted", "untrusted", "unknown"] as const) {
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

      if (status === "unknown") {
        expect(nonBlockingHtml).toContain('data-uvp-field="store-errors-notice"');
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

  it("fails closed as unknown when requireTrustedKyb is true and kybTrustState is missing or mismatched, and matches hex case-insensitively", () => {
    const missingStrictHtml = renderToStaticMarkup(
      <SupplierStatusGate
        state={{ account: ACCOUNT, sid: SID_A, status: "registered" }}
        requireTrustedKyb={true}
        storeOrigin="https://store.example.com"
        chainId={84532}
      >
        <div>Strict Workspace</div>
      </SupplierStatusGate>,
    );

    expect(missingStrictHtml).not.toContain("Strict Workspace");
    expect(missingStrictHtml).toContain('data-uvp-kyb-status="unknown"');
    expect(missingStrictHtml).toContain('data-uvp-blocked="true"');

    const staleProfileTrust = makeKybTrustState("trusted", {
      profile: makeSupplierProfile({ displayName: "Stale Trusted Supplier" }),
    });

    const mismatchCases = [
      {
        label: "wrong chainId",
        state: { account: ACCOUNT, sid: SID_A, status: "registered" as const },
        chainId: 8453,
      },
      {
        label: "wrong sid",
        state: { account: ACCOUNT_B, sid: SID_B, status: "registered" as const },
        chainId: 84532,
      },
      {
        label: "wrong account",
        state: { account: ACCOUNT_B, sid: SID_A, status: "registered" as const },
        chainId: 84532,
      },
    ];

    for (const item of mismatchCases) {
      const strictStaleHtml = renderToStaticMarkup(
        <SupplierStatusGate
          state={item.state}
          kybTrustState={staleProfileTrust}
          requireTrustedKyb={true}
          storeOrigin="https://store.example.com"
          chainId={item.chainId}
        >
          <div>Strict Workspace</div>
        </SupplierStatusGate>,
      );

      expect(strictStaleHtml, item.label).not.toContain("Strict Workspace");
      expect(strictStaleHtml, item.label).not.toContain("Stale Trusted Supplier");
      expect(strictStaleHtml, item.label).toContain('data-uvp-kyb-status="unknown"');
      expect(strictStaleHtml, item.label).toContain('data-uvp-blocked="true"');

      const nonBlockingStaleHtml = renderToStaticMarkup(
        <SupplierStatusGate
          state={item.state}
          kybTrustState={staleProfileTrust}
          requireTrustedKyb={false}
          storeOrigin="https://store.example.com"
          chainId={item.chainId}
        >
          <div>Main Workspace</div>
        </SupplierStatusGate>,
      );

      expect(nonBlockingStaleHtml, item.label).toContain("Main Workspace");
      expect(nonBlockingStaleHtml, item.label).not.toContain("Stale Trusted Supplier");
      expect(nonBlockingStaleHtml, item.label).not.toContain('data-uvp-badge="trusted"');
    }

    const mixedCaseAccount = "0x111111111111111111111111111111111111abCd" as const;
    const mixedCaseTrust = makeKybTrustState("trusted", {
      account: mixedCaseAccount.toLowerCase() as typeof mixedCaseAccount,
      profile: makeSupplierProfile({ displayName: "Matched Supplier" }),
    });
    const mixedCaseMatchHtml = renderToStaticMarkup(
      <SupplierStatusGate
        state={{
          account: mixedCaseAccount,
          sid: uppercaseHexBody(SID_A),
          status: "registered",
        }}
        kybTrustState={mixedCaseTrust}
        requireTrustedKyb={true}
        storeOrigin="https://store.example.com"
        chainId={84532}
      >
        <div>Strict Workspace</div>
      </SupplierStatusGate>,
    );

    expect(mixedCaseMatchHtml).toContain("Strict Workspace");
    expect(mixedCaseMatchHtml).toContain("Matched Supplier");
    expect(mixedCaseMatchHtml).toContain('data-uvp-blocked="false"');
  });
});

describe("DisclosureConsentModal", () => {
  it("renders nothing when closed and renders scope, context, optional commitment notice, and alert error when open", () => {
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
    expect(profileHtml).toContain('data-uvp-field="onchain-commitment-notice"');
    expect(profileHtml).toContain('data-uvp-field="error-message"');
    expect(profileHtml).toContain(`data-uvp-field="plan-id">${PLAN_ID_A}`);

    const receiptsHtml = renderToStaticMarkup(
      <DisclosureConsentModal
        open={true}
        scope="disclosure_receipts"
        onConfirm={() => undefined}
        onCancel={() => undefined}
      />,
    );
    expect(receiptsHtml).toContain('data-uvp-scope="disclosure_receipts"');
    expect(receiptsHtml).not.toContain('data-uvp-field="onchain-commitment-notice"');
  });

  it("preserves selected purpose across equal purposeOptions references and resets on reopen, default change, or removed option", () => {
    const baseOptions = ["Counterparty due diligence", "Compliance audit"];
    const opened = { open: true, defaultPurpose: undefined, purposeOptions: baseOptions };

    expect(
      resolveDisclosurePurpose(
        opened,
        { open: true, defaultPurpose: undefined, purposeOptions: [...baseOptions] },
        "Compliance audit",
      ),
    ).toBe("Compliance audit");

    expect(
      resolveDisclosurePurpose(
        opened,
        { open: true, defaultPurpose: undefined, purposeOptions: ["Compliance audit", "Other"] },
        "Compliance audit",
      ),
    ).toBe("Compliance audit");

    expect(
      resolveDisclosurePurpose(
        opened,
        {
          open: true,
          defaultPurpose: undefined,
          purposeOptions: ["Dispute investigation", "Regulatory review"],
        },
        "Compliance audit",
      ),
    ).toBe("Dispute investigation");

    expect(
      resolveDisclosurePurpose(
        { open: false, defaultPurpose: undefined, purposeOptions: baseOptions },
        opened,
        "Compliance audit",
      ),
    ).toBe("Counterparty due diligence");

    expect(
      resolveDisclosurePurpose(
        opened,
        { open: true, defaultPurpose: "Compliance audit", purposeOptions: baseOptions },
        "Counterparty due diligence",
      ),
    ).toBe("Compliance audit");
  });
});

describe("CompliancePackViewer", () => {
  it("renders positive trusted sets, registered status, per-attestation verdicts, unsigned presentation markers, 3-state documents, and verified receipts on a passing pack", () => {
    const proofPack = makeProofPack();

    const passingResult = makeProofPackVerification({
      valid: true,
      chainFactsVerified: true,
      trustedCaChecked: true,
      trustedPlanIds: [uppercaseHexBody(PLAN_ID_A)],
      trustedParticipantSids: [uppercaseHexBody(SID_A)],
      untrustedPlanIds: [PLAN_ID_B],
      untrustedParticipantSids: [SID_B],
      attestationVerdictsByUid: {
        [uppercaseHexBody(KYZ_UID_A)]: "active",
        [KYZ_UID_B]: "untrusted_ca",
        [ATTESTATION_UID]: "active",
        [ATTESTATION_UID_EXPIRED]: "expired",
        [ATTESTATION_UID_SUPERSEDED]: "superseded",
      },
      disclosureReceiptAnchoredAtById: { [RECEIPT_ID_1]: 1732616000 },
      disclosureReceiptVerificationsById: {
        [RECEIPT_ID_1]: { valid: true, errors: [], anchoredAt: 1732616000 },
      },
    });

    const bundleVerification: ComplianceBundleVerificationResult = {
      valid: true,
      errors: [],
      proofPackResult: passingResult,
      documentVerifications: proofPack.documentFingerprints.map((fp, index) => ({
        key: complianceDocumentContentKey(fp),
        planId: fp.planId,
        orderId: fp.orderId,
        stageId: fp.stageId,
        fileKey: fp.fileKey,
        onChainPayload: fp.payload,
        schemeId: "raw-keccak256",
        status: index === 0 ? "matched" : "unverified_no_content",
      })),
      matchedDocumentCount: 1,
      unverifiedDocumentCount: 2,
      mismatchedDocumentCount: 0,
      payloadVerificationScheme: "raw-keccak256",
    };

    const bundle: ComplianceBundle = {
      schemaVersion: COMPLIANCE_BUNDLE_SCHEMA_VERSION,
      assembledAt: "2026-11-26T10:05:00.000Z",
      presenterId: "example-app",
      payloadVerificationScheme: "raw-keccak256",
      rawProofPack: proofPack,
      verification: passingResult,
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
        ],
      },
    };

    const html = renderToStaticMarkup(
      <CompliancePackViewer bundle={bundle} verification={bundleVerification} />,
    );

    expect(html).toContain('data-uvp-mode="presented"');
    expect(html).toContain('data-uvp-unverified-labels="true"');
    expect(html).toContain('data-uvp-field="unverified-label-tag"');
    expect(html).toContain('data-uvp-verification-status="valid"');
    expect(html).toContain('data-uvp-chain-facts-verified="true"');
    expect(html).toContain('data-uvp-trust-status="trusted"');
    expect(html).toContain('data-uvp-trust-status="untrusted"');
    expect(html).toContain('data-uvp-status="registered"');
    expect(html).toContain('data-uvp-attestation-status="active"');
    expect(html).toContain('data-uvp-attestation-status="untrusted_ca"');
    expect(html).toContain('data-uvp-kyb-status="active"');
    expect(html).toContain('data-uvp-kyb-status="expired"');
    expect(html).toContain('data-uvp-kyb-status="superseded"');
    expect(html).toContain('data-uvp-document-status="matched"');
    expect(html).toContain('data-uvp-document-status="unverified_no_content"');
    expect(html).toContain('data-uvp-field="matched-document-count" data-uvp-count="1"');
    expect(html).toContain('data-uvp-field="unverified-document-count" data-uvp-count="2"');
    expect(html).toContain('data-uvp-anchor-verified="onchain"');
    expect(html).toContain(ANCHORER);
  });

  it("treats omitted verification and stale computedPackHash as unverified, and suppresses trusted/registered/active when overall verification fails or chainFactsVerified is false", () => {
    const proofPack = makeProofPack();
    const fullPassingVerification = makeProofPackVerification({
      valid: true,
      chainFactsVerified: true,
      trustedCaChecked: true,
      trustedPlanIds: [PLAN_ID_A],
      trustedParticipantSids: [SID_A],
      attestationVerdictsByUid: {
        [KYZ_UID_A]: "active",
        [ATTESTATION_UID]: "active",
      },
      disclosureReceiptAnchoredAtById: { [RECEIPT_ID_1]: 1732616000 },
      disclosureReceiptVerificationsById: {
        [RECEIPT_ID_1]: { valid: true, errors: [], anchoredAt: 1732616000 },
      },
    });

    const importedBundle: ComplianceBundle = {
      schemaVersion: COMPLIANCE_BUNDLE_SCHEMA_VERSION,
      assembledAt: "2026-11-26T10:05:00.000Z",
      presenterId: "untrusted-importer",
      rawProofPack: proofPack,
      verification: fullPassingVerification,
    };

    const unverifiedCases = [
      {
        label: "omitted verification prop ignores bundle.verification",
        html: renderToStaticMarkup(<CompliancePackViewer bundle={importedBundle} />),
      },
      {
        label: "stale computedPackHash from another pack",
        html: renderToStaticMarkup(
          <CompliancePackViewer
            proofPack={proofPack}
            verification={{ ...fullPassingVerification, computedPackHash: OTHER_PACK_HASH }}
          />,
        ),
      },
    ];

    for (const { label, html } of unverifiedCases) {
      expect(html, label).toContain('data-uvp-verification-status="unverified"');
      expect(html, label).toContain('data-uvp-chain-facts-verified="false"');
      expect(html, label).not.toContain('data-uvp-verification-status="valid"');
      expect(html, label).not.toContain('data-uvp-trust-status="trusted"');
      expect(html, label).not.toContain('data-uvp-status="registered"');
      expect(html, label).not.toContain('data-uvp-attestation-status="active"');
      expect(html, label).not.toContain('data-uvp-kyb-status="active"');
      expect(html, label).not.toContain('data-uvp-anchored="true"');
    }

    const failedPackHtml = renderToStaticMarkup(
      <CompliancePackViewer
        proofPack={proofPack}
        verification={{
          ...fullPassingVerification,
          valid: false,
          errors: [`plan_no_trusted_kyz:${PLAN_ID_B}`],
        }}
      />,
    );

    expect(failedPackHtml).toContain('data-uvp-verification-status="invalid"');
    expect(failedPackHtml).not.toContain('data-uvp-trust-status="trusted"');
    expect(failedPackHtml).not.toContain('data-uvp-status="registered"');
    expect(failedPackHtml).not.toContain('data-uvp-attestation-status="active"');
    expect(failedPackHtml).not.toContain('data-uvp-kyb-status="active"');
    expect(failedPackHtml).toContain(`data-uvp-error-code="plan_no_trusted_kyz:${PLAN_ID_B}"`);

    const offlineHtml = renderToStaticMarkup(
      <CompliancePackViewer
        proofPack={proofPack}
        verification={makeProofPackVerification({
          valid: true,
          chainFactsVerified: false,
          trustedCaChecked: false,
          attestationVerdictsByUid: { [KYZ_UID_A]: "active" },
        })}
      />,
    );

    expect(offlineHtml).toContain('data-uvp-chain-facts-verified="false"');
    expect(offlineHtml).not.toContain('data-uvp-status="registered"');
    expect(offlineHtml).not.toContain('data-uvp-trust-status="trusted"');
    expect(offlineHtml).toContain('data-uvp-attestation-status="active"');
  });

  it("marks onChainRevokedUids as revoked, surfaces fallback document mismatches as invalid, and rejects inconsistent valid=true with errors", () => {
    const proofPack = makeProofPack();
    const passingVerification = makeProofPackVerification({
      valid: true,
      onChainRevokedUids: [KYZ_UID_A, ATTESTATION_UID],
      attestationVerdictsByUid: {
        [KYZ_UID_A]: "active",
        [ATTESTATION_UID]: "active",
      },
    });

    const revokedHtml = renderToStaticMarkup(
      <CompliancePackViewer proofPack={proofPack} verification={passingVerification} />,
    );
    expect(revokedHtml).toContain('data-uvp-attestation-status="revoked"');
    expect(revokedHtml).toContain('data-uvp-kyb-status="revoked"');

    const staleCountBundleVerification: ComplianceBundleVerificationResult = {
      valid: true,
      errors: [],
      proofPackResult: makeProofPackVerification({ valid: true }),
      documentVerifications: [],
      matchedDocumentCount: 0,
      unverifiedDocumentCount: 3,
      mismatchedDocumentCount: 0,
      payloadVerificationScheme: "raw-keccak256",
    };

    const bundleWithFallbackMismatch: ComplianceBundle = {
      schemaVersion: COMPLIANCE_BUNDLE_SCHEMA_VERSION,
      assembledAt: "2026-11-26T10:05:00.000Z",
      presenterId: "example-app",
      rawProofPack: proofPack,
      verification: makeProofPackVerification({ valid: true }),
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

    const fallbackMismatchHtml = renderToStaticMarkup(
      <CompliancePackViewer
        bundle={bundleWithFallbackMismatch}
        verification={staleCountBundleVerification}
      />,
    );

    expect(fallbackMismatchHtml).not.toContain('data-uvp-document-status="matched"');
    expect(fallbackMismatchHtml).toContain('data-uvp-document-status="mismatch"');
    expect(fallbackMismatchHtml).toContain('data-uvp-field="matched-document-count" data-uvp-count="0"');
    expect(fallbackMismatchHtml).toContain('data-uvp-field="unverified-document-count" data-uvp-count="2"');
    expect(fallbackMismatchHtml).toContain('data-uvp-field="mismatched-document-count" data-uvp-count="1"');
    expect(fallbackMismatchHtml).toContain('data-uvp-verification-status="invalid"');

    const inconsistentErrorsHtml = renderToStaticMarkup(
      <CompliancePackViewer
        proofPack={proofPack}
        verification={makeProofPackVerification({
          valid: true,
          errors: ["proof_pack_hash_mismatch"],
        })}
      />,
    );
    expect(inconsistentErrorsHtml).toContain('data-uvp-verification-status="invalid"');
    expect(inconsistentErrorsHtml).toContain('data-uvp-error-code="proof_pack_hash_mismatch"');
  });
});

describe("DisclosureReceiptsTable", () => {
  it("renders confirmed anchor status only when verification is valid and fails closed for unverified, invalid, or malformed anchors", () => {
    const anchoredReceipt = makeAnchoredReceipt({ receiptId: RECEIPT_ID_1 });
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

    const verifiedHtml = renderToStaticMarkup(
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

    expect(verifiedHtml).toContain('data-uvp-anchored="true"');
    expect(verifiedHtml).toContain('data-uvp-anchor-verified="onchain"');
    expect(verifiedHtml).toContain('data-uvp-field="anchorer"');
    expect(verifiedHtml).toContain(ANCHORER);
    expect(verifiedHtml).toContain("1732616000");
    expect(verifiedHtml).toContain('data-uvp-anchored="false"');
    expect(verifiedHtml).toContain('data-uvp-error-code="disclosure_receipt_unanchored"');
    expect(verifiedHtml).toContain('data-uvp-action="export-receipt"');

    const verifiedProofOnlyHtml = renderToStaticMarkup(
      <DisclosureReceiptsTable
        receipts={[anchoredReceipt]}
        verifications={{ [RECEIPT_ID_1]: { valid: true, errors: [] } }}
      />,
    );
    expect(verifiedProofOnlyHtml).toContain('data-uvp-anchored="true"');
    expect(verifiedProofOnlyHtml).toContain('data-uvp-anchor-verified="proof-only"');

    const unverifiedHtml = renderToStaticMarkup(
      <DisclosureReceiptsTable
        receipts={[anchoredReceipt]}
        anchoredAtByReceiptId={{ [RECEIPT_ID_1]: 1732616000 }}
      />,
    );
    expect(unverifiedHtml).toContain('data-uvp-verification-status="unverified"');
    expect(unverifiedHtml).toContain('data-uvp-anchored="false"');
    expect(unverifiedHtml).toContain('data-uvp-anchor-verified="none"');
    expect(unverifiedHtml).not.toContain(TX_HASH);
    expect(unverifiedHtml).not.toContain(ANCHORER);

    const forgedHtml = renderToStaticMarkup(
      <DisclosureReceiptsTable
        receipts={[forgedTxOnlyReceipt, zeroRootReceipt]}
        anchoredAtByReceiptId={{ [forgedTxOnlyReceipt.receiptId]: 1732616000 }}
        verifications={{
          [forgedTxOnlyReceipt.receiptId]: { valid: true, errors: [] },
          [zeroRootReceipt.receiptId]: { valid: true, errors: [] },
        }}
      />,
    );
    expect(forgedHtml).not.toContain('data-uvp-anchored="true"');
    expect(forgedHtml).not.toContain(TX_HASH);
    expect(forgedHtml).not.toContain(ANCHORER);

    for (const errorCode of [
      "disclosure_receipt_root_not_anchored_onchain",
      "disclosure_receipt_signature_invalid",
    ]) {
      const failedHtml = renderToStaticMarkup(
        <DisclosureReceiptsTable
          receipts={[anchoredReceipt]}
          anchoredAtByReceiptId={{ [RECEIPT_ID_1]: 1732616000 }}
          verifications={{
            [RECEIPT_ID_1]: { valid: false, errors: [errorCode] },
          }}
        />,
      );
      expect(failedHtml, errorCode).toContain('data-uvp-anchored="false"');
      expect(failedHtml, errorCode).toContain('data-uvp-anchor-verified="none"');
      expect(failedHtml, errorCode).not.toContain(TX_HASH);
      expect(failedHtml, errorCode).not.toContain(ANCHORER);
      expect(failedHtml, errorCode).toContain(`data-uvp-error-code="${errorCode}"`);
    }
  });

  it("matches lookup maps case-insensitively and rejects non-positive or non-safe-integer anchoredAt timestamps", () => {
    const anchoredReceipt = makeAnchoredReceipt({ receiptId: RECEIPT_ID_1 });
    const upperReceiptId = uppercaseHexBody(RECEIPT_ID_1);

    const mixedCaseFailHtml = renderToStaticMarkup(
      <DisclosureReceiptsTable
        receipts={[anchoredReceipt]}
        verifications={{
          [upperReceiptId]: {
            valid: false,
            errors: ["disclosure_receipt_root_not_anchored_onchain"],
          },
        }}
        participantLabels={{
          [uppercaseHexBody(VIEWER_SID)]: "Auditor Org",
          [uppercaseHexBody(SID_A)]: "Alpha Supplier",
          [uppercaseHexBody(SID_B)]: "Beta Supplier",
        }}
      />,
    );

    expect(mixedCaseFailHtml).toContain('data-uvp-anchored="false"');
    expect(mixedCaseFailHtml).toContain('data-uvp-verification-status="invalid"');
    expect(mixedCaseFailHtml).toContain("Auditor Org");
    expect(mixedCaseFailHtml).toContain("Alpha Supplier, Beta Supplier");

    for (const badAnchoredAt of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1732616000.5]) {
      const badTimestampHtml = renderToStaticMarkup(
        <DisclosureReceiptsTable
          receipts={[anchoredReceipt]}
          anchoredAtByReceiptId={{ [upperReceiptId]: badAnchoredAt }}
          verifications={{
            [upperReceiptId]: { valid: true, errors: [], anchoredAt: badAnchoredAt },
          }}
        />,
      );

      expect(badTimestampHtml).toContain('data-uvp-anchored="true"');
      expect(badTimestampHtml).toContain('data-uvp-anchor-verified="proof-only"');
      expect(badTimestampHtml).not.toContain('data-uvp-field="anchored-at"');
    }
  });
});
