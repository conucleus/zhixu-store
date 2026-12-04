// Neutral disclosure receipts table showing viewer/subject summary, scope,
// purpose, fail-closed public anchor status (confirmed only when receipt
// verification passes), verification badges, collapsible technical details,
// and export triggers. Receipt wire DTO is single-sourced in
// @zhixu-store/contract; verification result type is single-sourced in
// @zhixu-store/client/store-read.

import type { DisclosureReceiptVerificationResult } from "@zhixu-store/client/store-read";
import { ZERO_BYTES32, type StoreDisclosureReceipt } from "@zhixu-store/contract";
import {
  SCOPE_LABELS,
  TechnicalDetails,
  VERIFICATION_STATUS_LABELS,
  buildLowercaseMap,
  type VerificationDisplayStatus,
} from "./display.js";

const MAX_UNIX_SECONDS = 8_640_000_000_000;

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
  const verificationMap = buildLowercaseMap(verifications);
  const anchoredAtMap = buildLowercaseMap(anchoredAtByReceiptId);
  const participantLabelMap = buildLowercaseMap(participantLabels);

  return (
    <div data-uvp-component="disclosure-receipts-table" className={className}>
      <table data-uvp-table="disclosure-receipts">
        <thead>
          <tr>
            <th>Viewer</th>
            <th>Disclosed subjects</th>
            <th>Scope</th>
            <th>Reason</th>
            <th>Public record</th>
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
              const receiptIdLower = receipt.receiptId.toLowerCase();
              const verification = verificationMap.get(receiptIdLower);
              const verificationStatus: VerificationDisplayStatus =
                verification === undefined
                  ? "unverified"
                  : verification.valid && verification.errors.length === 0
                    ? "valid"
                    : "invalid";
              const isAnchored =
                verificationStatus === "valid" &&
                receipt.anchorRoot !== undefined &&
                receipt.anchorRoot.toLowerCase() !== ZERO_BYTES32 &&
                receipt.merkleProof !== undefined;
              const rawAnchoredAt = isAnchored
                ? (verification?.anchoredAt ?? anchoredAtMap.get(receiptIdLower))
                : undefined;
              const anchoredAt =
                rawAnchoredAt !== undefined &&
                Number.isSafeInteger(rawAnchoredAt) &&
                rawAnchoredAt > 0 &&
                rawAnchoredAt <= MAX_UNIX_SECONDS
                  ? rawAnchoredAt
                  : undefined;
              const anchoredAtIso =
                anchoredAt !== undefined ? new Date(anchoredAt * 1000).toISOString() : undefined;

              const viewerLabel =
                participantLabelMap.get(receipt.viewerSid.toLowerCase()) ?? "Unknown viewer";
              const resolvedSubjectLabels = receipt.disclosedSids
                .map((sid) => participantLabelMap.get(sid.toLowerCase()))
                .filter((label): label is string => label !== undefined);
              const subjectsSummary =
                resolvedSubjectLabels.length === receipt.disclosedSids.length &&
                resolvedSubjectLabels.length > 0
                  ? resolvedSubjectLabels.join(", ")
                  : receipt.disclosedSids.length === 1
                    ? "1 participant"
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
                      !isAnchored ? "none" : anchoredAtIso !== undefined ? "onchain" : "proof-only"
                    }
                  >
                    {!isAnchored ? (
                      "Not recorded"
                    ) : anchoredAtIso !== undefined ? (
                      <>
                        <span>Recorded</span>{" "}
                        <time dateTime={anchoredAtIso} data-uvp-field="anchored-at">
                          {anchoredAtIso.replace("T", " ").replace(".000Z", " UTC")}
                        </time>
                      </>
                    ) : (
                      "Pending confirmation"
                    )}
                  </td>
                  <td
                    data-uvp-field="verification-status"
                    data-uvp-verification-status={verificationStatus}
                  >
                    <span data-uvp-badge={verificationStatus}>
                      {VERIFICATION_STATUS_LABELS[verificationStatus]}
                    </span>
                  </td>
                  <td>
                    <TechnicalDetails>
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
                    </TechnicalDetails>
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
