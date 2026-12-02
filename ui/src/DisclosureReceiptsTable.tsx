// Neutral disclosure receipts table showing viewer/target SIDs, scope, purpose,
// on-chain anchor status, verification result badges, and export triggers.
// Receipt wire DTO is single-sourced in @zhixu-store/contract; verification
// result type is single-sourced in @zhixu-store/client/store-read.

import type { DisclosureReceiptVerificationResult } from "@zhixu-store/client/store-read";
import { ZERO_BYTES32, type StoreDisclosureReceipt } from "@zhixu-store/contract";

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
  "disclosure_receipt_leaf_invalid",
  "disclosure_receipt_id_mismatch",
  "invalid_anchor_verification_options",
]);

export interface DisclosureReceiptsTableProps {
  readonly receipts: readonly StoreDisclosureReceipt[];
  readonly verifications?: Readonly<Record<string, DisclosureReceiptVerificationResult>>;
  readonly onExportReceipt?: (receipt: StoreDisclosureReceipt) => void;
  readonly className?: string;
}

export function DisclosureReceiptsTable({
  receipts,
  verifications,
  onExportReceipt,
  className,
}: DisclosureReceiptsTableProps) {
  return (
    <div data-uvp-component="disclosure-receipts-table" className={className}>
      <table data-uvp-table="disclosure-receipts">
        <thead>
          <tr>
            <th>查阅方 SID</th>
            <th>披露对象 SID</th>
            <th>订单上下文</th>
            <th>范围</th>
            <th>目的</th>
            <th>链上锚定</th>
            <th>验真结果</th>
            {onExportReceipt !== undefined ? <th>操作</th> : null}
          </tr>
        </thead>
        <tbody>
          {receipts.length === 0 ? (
            <tr data-uvp-empty="true">
              <td colSpan={onExportReceipt !== undefined ? 8 : 7}>暂无披露留痕记录</td>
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

              return (
                <tr key={receipt.receiptId} data-uvp-row="disclosure-receipt">
                  <td data-uvp-field="viewer-sid">{receipt.viewerSid}</td>
                  <td data-uvp-field="disclosed-sids">
                    <ul>
                      {receipt.disclosedSids.map((sid) => (
                        <li key={sid} data-uvp-field="disclosed-sid">
                          {sid}
                        </li>
                      ))}
                    </ul>
                  </td>
                  <td data-uvp-field="order-context">
                    <span data-uvp-field="plan-id">{receipt.planId}</span>
                    <span data-uvp-field="order-id">{receipt.orderId}</span>
                  </td>
                  <td data-uvp-field="scope">{receipt.scope}</td>
                  <td data-uvp-field="purpose">{receipt.purpose}</td>
                  <td
                    data-uvp-field="anchor-status"
                    data-uvp-anchored={isAnchored ? "true" : "false"}
                  >
                    {isAnchored ? (receipt.anchorTxHash ?? receipt.anchorRoot) : "未锚定"}
                  </td>
                  <td
                    data-uvp-field="verification-status"
                    data-uvp-verification-status={verificationStatus}
                  >
                    <span data-uvp-badge={verificationStatus}>
                      {verificationStatus === "valid"
                        ? "验真通过"
                        : verificationStatus === "invalid"
                          ? "验真失败"
                          : "未验真"}
                    </span>
                    {verification !== undefined && verification.errors.length > 0 ? (
                      <ul data-uvp-field="verification-errors">
                        {verification.errors.map((errorCode) => (
                          <li key={errorCode} data-uvp-error-code={errorCode}>
                            {errorCode}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </td>
                  {onExportReceipt !== undefined ? (
                    <td>
                      <button
                        type="button"
                        data-uvp-action="export-receipt"
                        onClick={() => onExportReceipt(receipt)}
                      >
                        导出回执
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
