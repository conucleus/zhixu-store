// Neutral wallet-signed disclosure consent modal with purpose capture.
// DisclosureScope is single-sourced in @zhixu-store/contract.

import type { DisclosureScope } from "@zhixu-store/contract";
import { useEffect, useState, type FormEvent } from "react";

export type { DisclosureScope };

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

const CONSENT_NOTICE = "本次查阅将由钱包签名留痕，并可被对方供应商查阅";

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
  const initialPurpose = defaultPurpose ?? purposeOptions?.[0] ?? "";
  const [purpose, setPurpose] = useState<string>(initialPurpose);

  useEffect(() => {
    setPurpose(defaultPurpose ?? purposeOptions?.[0] ?? "");
  }, [defaultPurpose, purposeOptions, open]);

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
      <p data-uvp-field="consent-notice">{CONSENT_NOTICE}</p>
      {requireOnChainCommitment ? (
        <p data-uvp-field="onchain-commitment-notice">
          本次披露策略要求同时提交链上承诺交易以记录查阅意图。
        </p>
      ) : null}

      <dl data-uvp-section="disclosure-context">
        <dt>查阅范围</dt>
        <dd data-uvp-field="scope">{scope}</dd>
        {targetLabel !== undefined ? (
          <>
            <dt>查阅对象</dt>
            <dd data-uvp-field="target-label">{targetLabel}</dd>
          </>
        ) : null}
        {orderContext !== undefined ? (
          <>
            <dt>计划 ID</dt>
            <dd data-uvp-field="plan-id">{orderContext.planId}</dd>
            <dt>订单 ID</dt>
            <dd data-uvp-field="order-id">{orderContext.orderId}</dd>
          </>
        ) : null}
      </dl>

      <form data-uvp-section="consent-form" onSubmit={handleSubmit}>
        <label data-uvp-field="purpose-label">
          查阅目的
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
            取消
          </button>
          <button
            type="submit"
            disabled={submitting || trimmedPurpose.length === 0}
            data-uvp-action="confirm"
          >
            {submitting ? "签名提交中…" : "确认并签名查阅"}
          </button>
        </div>
      </form>
    </div>
  );
}
