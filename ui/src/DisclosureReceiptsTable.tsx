// Neutral disclosure receipts table showing viewer/subject summary, scope,
// purpose, on-chain anchor status (with optional anchorer and per-receipt
// anchoredAt mapping), verification badges, collapsible technical details,
// and export triggers. Receipt wire DTO is single-sourced in
// @zhixu-store/contract; verification result type is single-sourced in
// @zhixu-store/client/store-read.

import type { DisclosureReceiptVerificationResult } from "@zhixu-store/client/store-read";
import {
  ZERO_BYTES32,
  type DisclosureScope,
  type StoreDisclosureReceipt,
} from "@zhixu-store/contract";

const SCOPE_LABELS: Readonly<Record<DisclosureScope, string>> = {
  profile: "Supplier profile",
  disclosure_receipts: "Disclosure history",
};

const ANCHOR_VERIFICATION_FAILURE_ERRORS: ReadonlySet<string> = new Set([
  "disclosure_receipt_unanchored",
  "disclosure_receipt_anchor_root_invalid",
  "disclosure_receipt_anchor_tx_hash_invalid",
  "disclosure_receipt_missing_merkle_proof",
  "disclosure_receipt_merkle_proof_invalid",
  "disclosure_receipt_anchor_read_invalid",
  "disclosure_receipt_root_not_anchored_onchain",
  "disclosure_receipt_unexpected_merkle_proof",
  "disclosure_receipt_unexpected_anchor_tx_hash",
  "disclosure_receipt_unexpected_anchorer",
  "disclosure_receipt_anchorer_invalid",
  "disclosure_receipt_missing_anchorer",
  "disclosure_receipt_untrusted_anchorer",
  "disclosure_receipt_leaf_invalid",
  "disclosure_receipt_id_mismatch",
  "invalid_anchor_verification_options",
]);

function shortHex(value: string): string {
  return value.length > 14 ? `${value.slice(0, 6)}…${value.slice(-4)}` : value;
}

function formatUnixSeconds(seconds: number): string {
  return new Date(seconds * 1000).toISOString().replace("T", " ").replace(".000Z", " UTC");
}

function lookupLabel(
  labels: Readonly<Record<string, string>> | undefined,
  id: string,
): string | undefined {
  if (labels === undefined) {
    return undefined;
  }
  return labels[id] ?? labels[id.toLowerCase()];
}

export interface DisclosureReceiptsTableProps {
  readonly receipts: readonly StoreDisclosureReceipt[];
  readonly verifications?: Readonly<Record<string, DisclosureReceiptVerificationResult>>;
  readonly anchoredAtByReceiptId?: Readonly<Record<string, number>>;
  readonly participantLabels?: Readonly<Record<string, string>>;
  readonly onExportReceipt?: (receipt: StoreDisclosureReceipt) => void;
  readonly className?: string;
}

export function DisclosureReceiptsTable({
  receipts,
  verifications,
  anchoredAtByReceiptId,
  participantLabels,
  onExportReceipt,
  className,
}: DisclosureReceiptsTableProps) {
  const columnCount = onExportReceipt !== undefined ? 8 : 7;

  return (
    <div data-uvp-component="disclosure-receipts-table" className={className}>
      <table data-uvp-table="disclosure-receipts">
        <thead>
          <tr>
            <th>Viewer</th>
            <th>Disclosed subjects</th>
            <th>Scope</th>
            <th>Reason</th>
            <th>On-chain anchor</th>
            <th>Verification</th>
            <th>Details</th>
            {onExportReceipt !== undefined ? <th>Actions</th> : null}
          </tr>
        </thead>
        <tbody>
          {receipts.length === 0 ? (
            <tr data-uvp-empty="true">
              <td colSpan={columnCount}>No disclosure records</td>
            </tr>
          ) : (
            receipts.map((receipt) => {
              const verification =
                verifications?.[receipt.receiptId] ??
                verifications?.[receipt.receiptId.toLowerCase()];
              const verificationStatus =
                verification === undefined
                  ? "unverified"
                  : verification.valid
                    ? "valid"
                    : "invalid";
              const hasAnchorFailure =
                verification?.errors.some((errorCode) =>
                  ANCHOR_VERIFICATION_FAILURE_ERRORS.has(errorCode),
                ) ?? false;
              const isAnchored =
                receipt.anchorRoot !== undefined &&
                receipt.anchorRoot.toLowerCase() !== ZERO_BYTES32 &&
                receipt.merkleProof !== undefined &&
                !hasAnchorFailure;
              const anchoredAt = isAnchored
                ? (verification?.anchoredAt ??
                  anchoredAtByReceiptId?.[receipt.receiptId] ??
                  anchoredAtByReceiptId?.[receipt.receiptId.toLowerCase()])
                : undefined;

              const viewerLabel =
                lookupLabel(participantLabels, receipt.viewerSid) ?? shortHex(receipt.viewerSid);
              const resolvedSubjectLabels = receipt.disclosedSids
                .map((sid) => lookupLabel(participantLabels, sid))
                .filter((label): label is string => label !== undefined);
              const subjectsSummary =
                resolvedSubjectLabels.length === receipt.disclosedSids.length &&
                resolvedSubjectLabels.length > 0
                  ? resolvedSubjectLabels.join(", ")
                  : receipt.disclosedSids.length === 1
                    ? shortHex(receipt.disclosedSids[0]!)
                    : `${receipt.disclosedSids.length} participants`;

              return (
                <tr key={receipt.receiptId} data-uvp-row="disclosure-receipt">
                  <td data-uvp-field="viewer">{viewerLabel}</td>
                  <td data-uvp-field="disclosed-subjects">{subjectsSummary}</td>
                  <td data-uvp-field="scope" data-uvp-scope={receipt.scope}>
                    {SCOPE_LABELS[receipt.scope]}
                  </td>
                  <td data-uvp-field="purpose">{receipt.purpose}</td>
                  <td
                    data-uvp-field="anchor-status"
                    data-uvp-anchored={isAnchored ? "true" : "false"}
                    data-uvp-anchor-verified={
                      !isAnchored ? "none" : anchoredAt !== undefined ? "onchain" : "proof-only"
                    }
                  >
                    {!isAnchored ? (
                      "Not anchored"
                    ) : anchoredAt !== undefined ? (
                      <>
                        <span>Anchored on chain</span>{" "}
                        <time
                          dateTime={new Date(anchoredAt * 1000).toISOString()}
                          data-uvp-field="anchored-at"
                        >
                          {formatUnixSeconds(anchoredAt)}
                        </time>
                      </>
                    ) : (
                      "Anchor proof present"
                    )}
                  </td>
                  <td
                    data-uvp-field="verification-status"
                    data-uvp-verification-status={verificationStatus}
                  >
                    <span data-uvp-badge={verificationStatus}>
                      {verificationStatus === "valid"
                        ? "Verified"
                        : verificationStatus === "invalid"
                          ? "Verification failed"
                          : "Not verified"}
                    </span>
                  </td>
                  <td>
                    <details data-uvp-section="technical-details">
                      <summary>Technical details</summary>
                      <dl>
                        <dt>Receipt ID</dt>
                        <dd data-uvp-field="receipt-id">{receipt.receiptId}</dd>
                        <dt>Viewer ID</dt>
                        <dd data-uvp-field="viewer-sid">{receipt.viewerSid}</dd>
                        <dt>Viewer account</dt>
                        <dd data-uvp-field="viewer-account">{receipt.viewerAccount}</dd>
                        <dt>Disclosed IDs</dt>
                        <dd data-uvp-field="disclosed-sids">
                          <ul>
                            {receipt.disclosedSids.map((sid) => (
                              <li key={sid} data-uvp-field="disclosed-sid">
                                {sid}
                              </li>
                            ))}
                          </ul>
                        </dd>
                        <dt>Rule ID</dt>
                        <dd data-uvp-field="plan-id">{receipt.planId}</dd>
                        <dt>Order ID</dt>
                        <dd data-uvp-field="order-id">{receipt.orderId}</dd>
                        {isAnchored ? (
                          <>
                            {receipt.anchorer !== undefined ? (
                              <>
                                <dt>Anchorer</dt>
                                <dd data-uvp-field="anchorer">{receipt.anchorer}</dd>
                              </>
                            ) : null}
                            {receipt.anchorTxHash !== undefined ? (
                              <>
                                <dt>Anchor transaction</dt>
                                <dd data-uvp-field="anchor-tx-hash">{receipt.anchorTxHash}</dd>
                              </>
                            ) : null}
                            <dt>Anchor root</dt>
                            <dd data-uvp-field="anchor-root">{receipt.anchorRoot}</dd>
                            {anchoredAt !== undefined ? (
                              <>
                                <dt>Anchored timestamp</dt>
                                <dd data-uvp-field="anchored-at-unix">{anchoredAt}</dd>
                              </>
                            ) : null}
                          </>
                        ) : null}
                      </dl>
                      {verification !== undefined && verification.errors.length > 0 ? (
                        <ul data-uvp-field="verification-errors">
                          {verification.errors.map((errorCode) => (
                            <li key={errorCode} data-uvp-error-code={errorCode}>
                              {errorCode}
                            </li>
                          ))}
                        </ul>
                      ) : null}
                    </details>
                  </td>
                  {onExportReceipt !== undefined ? (
                    <td>
                      <button
                        type="button"
                        data-uvp-action="export-receipt"
                        onClick={() => onExportReceipt(receipt)}
                      >
                        Export
                      </button>
                    </td>
                  ) : null}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
