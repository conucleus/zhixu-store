// Neutral wallet-signed disclosure consent modal with purpose capture.
// DisclosureScope ("profile" | "disclosure_receipts") is single-sourced in
// @uvp-eth/store-spec.

import type { DisclosureScope } from "@uvp-eth/store-spec";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { SCOPE_LABELS, TechnicalDetails } from "./display.js";

const CONSENT_NOTICE =
  "Your signature will be recorded as proof of access and can be viewed by the counterparty.";

export interface DisclosurePurposeSyncState {
  readonly open: boolean;
  readonly defaultPurpose: string | undefined;
  readonly purposeOptions: readonly string[] | undefined;
}

function samePurposeOptions(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (left === right) {
    return true;
  }
  if (left === undefined || right === undefined || left.length !== right.length) {
    return false;
  }
  return left.every((value, index) => value === right[index]);
}

function resolveFallbackPurpose(
  defaultPurpose: string | undefined,
  purposeOptions: readonly string[] | undefined,
): string {
  if (purposeOptions !== undefined && purposeOptions.length > 0) {
    return defaultPurpose !== undefined && purposeOptions.includes(defaultPurpose)
      ? defaultPurpose
      : purposeOptions[0]!;
  }
  return defaultPurpose ?? "";
}

export function resolveDisclosurePurpose(
  previous: DisclosurePurposeSyncState,
  next: DisclosurePurposeSyncState,
  currentPurpose: string,
): string {
  const fallbackPurpose = resolveFallbackPurpose(next.defaultPurpose, next.purposeOptions);
  if ((!previous.open && next.open) || previous.defaultPurpose !== next.defaultPurpose) {
    return fallbackPurpose;
  }
  if (!samePurposeOptions(previous.purposeOptions, next.purposeOptions)) {
    return next.purposeOptions !== undefined && next.purposeOptions.includes(currentPurpose)
      ? currentPurpose
      : fallbackPurpose;
  }
  return currentPurpose;
}

export interface DisclosureConsentModalProps {
  readonly open: boolean;
  readonly scope: DisclosureScope;
  readonly targetLabel?: string;
  readonly orderContext?: { readonly planId: string; readonly orderId: string };
  readonly purposeOptions?: readonly string[];
  readonly defaultPurpose?: string;
  readonly requireOnChainCommitment?: boolean;
  readonly submitting?: boolean;
  readonly errorMessage?: string;
  readonly onConfirm: (purpose: string) => void | Promise<void>;
  readonly onCancel: () => void;
  readonly className?: string;
}

export function DisclosureConsentModal({
  open,
  scope,
  targetLabel,
  orderContext,
  purposeOptions,
  defaultPurpose,
  requireOnChainCommitment = false,
  submitting = false,
  errorMessage,
  onConfirm,
  onCancel,
  className,
}: DisclosureConsentModalProps) {
  const [purpose, setPurpose] = useState<string>(() =>
    resolveFallbackPurpose(defaultPurpose, purposeOptions),
  );
  const prevSyncRef = useRef<DisclosurePurposeSyncState>({
    open,
    defaultPurpose,
    purposeOptions,
  });

  useEffect(() => {
    const nextSync: DisclosurePurposeSyncState = { open, defaultPurpose, purposeOptions };
    const previous = prevSyncRef.current;
    prevSyncRef.current = nextSync;
    setPurpose((current) => resolveDisclosurePurpose(previous, nextSync, current));
  }, [open, defaultPurpose, purposeOptions]);

  if (!open) {
    return null;
  }

  const trimmedPurpose = purpose.trim();
  const hasOptions = purposeOptions !== undefined && purposeOptions.length > 0;

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (submitting || trimmedPurpose.length === 0) {
      return;
    }
    void onConfirm(trimmedPurpose);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-uvp-component="disclosure-consent-modal"
      data-uvp-scope={scope}
      data-uvp-submitting={submitting ? "true" : "false"}
      className={className}
    >
      <h2 data-uvp-field="consent-title">Confirm access request</h2>
      <p data-uvp-field="consent-notice">{CONSENT_NOTICE}</p>
      {requireOnChainCommitment ? (
        <p data-uvp-field="onchain-commitment-notice">
          This request also requires a public confirmation.
        </p>
      ) : null}

      <dl data-uvp-section="disclosure-context">
        <dt>Access scope</dt>
        <dd data-uvp-field="scope">{SCOPE_LABELS[scope]}</dd>
        {targetLabel !== undefined ? (
          <>
            <dt>Subject</dt>
            <dd data-uvp-field="target-label">{targetLabel}</dd>
          </>
        ) : null}
      </dl>

      {orderContext !== undefined ? (
        <TechnicalDetails>
          <dl>
            <dt>Rule ID</dt>
            <dd data-uvp-field="plan-id">{orderContext.planId}</dd>
            <dt>Order ID</dt>
            <dd data-uvp-field="order-id">{orderContext.orderId}</dd>
          </dl>
        </TechnicalDetails>
      ) : null}

      <form data-uvp-section="consent-form" onSubmit={handleSubmit}>
        <label data-uvp-field="purpose-label">
          Reason for access
          {hasOptions ? (
            <select
              name="purpose"
              value={purpose}
              disabled={submitting}
              data-uvp-field="purpose-select"
              onChange={(event) => setPurpose(event.target.value)}
            >
              {purposeOptions.map((option) => (
                <option key={option} value={option}>
                  {option}
                </option>
              ))}
            </select>
          ) : (
            <input
              type="text"
              name="purpose"
              value={purpose}
              disabled={submitting}
              data-uvp-field="purpose-input"
              onChange={(event) => setPurpose(event.target.value)}
            />
          )}
        </label>

        {errorMessage !== undefined && errorMessage.length > 0 ? (
          <p role="alert" data-uvp-field="error-message">
            {errorMessage}
          </p>
        ) : null}

        <div data-uvp-section="modal-actions">
          <button
            type="button"
            disabled={submitting}
            data-uvp-action="cancel"
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || trimmedPurpose.length === 0}
            data-uvp-action="confirm"
          >
            {submitting ? "Signing…" : "Sign & continue"}
          </button>
        </div>
      </form>
    </div>
  );
}
