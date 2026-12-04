// Neutral wallet-signed disclosure consent modal with purpose capture.
// DisclosureScope ("profile" | "disclosure_receipts") is single-sourced in
// @zhixu-store/contract.

import type { DisclosureScope } from "@zhixu-store/contract";
import { useEffect, useRef, useState, type FormEvent } from "react";

export type { DisclosureScope };

const SCOPE_LABELS: Readonly<Record<DisclosureScope, string>> = {
  profile: "Supplier profile",
  disclosure_receipts: "Disclosure history",
};

const CONSENT_NOTICE =
  "Your signature will be recorded as proof of access and can be viewed by the counterparty.";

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
  const fallbackPurpose = defaultPurpose ?? purposeOptions?.[0] ?? "";
  const optionsSignature =
    purposeOptions === undefined ? "" : JSON.stringify(purposeOptions);
  const [purpose, setPurpose] = useState<string>(fallbackPurpose);
  const prevOpenRef = useRef<boolean>(open);
  const prevDefaultPurposeRef = useRef<string | undefined>(defaultPurpose);
  const prevOptionsSignatureRef = useRef<string>(optionsSignature);

  useEffect(() => {
    const justOpened = !prevOpenRef.current && open;
    const defaultChanged = prevDefaultPurposeRef.current !== defaultPurpose;
    const optionsChanged = prevOptionsSignatureRef.current !== optionsSignature;

    prevOpenRef.current = open;
    prevDefaultPurposeRef.current = defaultPurpose;
    prevOptionsSignatureRef.current = optionsSignature;

    if (justOpened || defaultChanged) {
      setPurpose(fallbackPurpose);
    } else if (optionsChanged) {
      const parsedOptions: readonly string[] =
        optionsSignature.length > 0 ? (JSON.parse(optionsSignature) as string[]) : [];
      setPurpose((current) =>
        parsedOptions.length > 0 && parsedOptions.includes(current)
          ? current
          : fallbackPurpose,
      );
    }
  }, [open, defaultPurpose, optionsSignature, fallbackPurpose]);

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
          This request also requires confirming your access on chain.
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
        <details data-uvp-section="technical-details">
          <summary>Technical details</summary>
          <dl>
            <dt>Rule ID</dt>
            <dd data-uvp-field="plan-id">{orderContext.planId}</dd>
            <dt>Order ID</dt>
            <dd data-uvp-field="order-id">{orderContext.orderId}</dd>
          </dl>
        </details>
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
