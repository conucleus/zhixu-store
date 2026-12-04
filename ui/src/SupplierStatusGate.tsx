// Orthogonal two-layer supplier onboarding and verification gate with hosted
// store launch trigger. Layer 1 enforces pure 2-state on-chain registration
// ("unregistered" | "registered"); optional Layer 2 surfaces or gates on
// federated multi-store KYB trust ("trusted" | "untrusted" | "unknown").
// State types and onboarding URL/popup helpers are single-sourced in
// @zhixu-store/client/compliance.

import {
  buildOnboardingUrl,
  openOnboardingFlow,
  type FederatedStoreError,
  type SupplierKybTrustState,
  type SupplierKybTrustStatus,
  type SupplierOnChainRegistrationStatus,
  type SupplierOnboardingState,
} from "@zhixu-store/client/compliance";
import { useEffect, useRef, type MouseEvent, type ReactNode } from "react";

const DEFAULT_ALLOWED_STATUSES: readonly SupplierOnChainRegistrationStatus[] = ["registered"];

const REGISTRATION_COPY: Readonly<
  Record<SupplierOnChainRegistrationStatus, { readonly title: string; readonly actionLabel: string }>
> = {
  unregistered: {
    title: "Account not registered",
    actionLabel: "Register account",
  },
  registered: {
    title: "Account registered",
    actionLabel: "Manage account",
  },
};

const KYB_STATUS_LABELS: Readonly<Record<SupplierKybTrustStatus, string>> = {
  trusted: "Verified",
  untrusted: "Unverified",
  unknown: "Unable to verify",
};

const KYB_BLOCKED_COPY: Readonly<
  Record<Exclude<SupplierKybTrustStatus, "trusted">, { readonly title: string; readonly actionLabel: string }>
> = {
  untrusted: {
    title: "Verification required",
    actionLabel: "Verify account",
  },
  unknown: {
    title: "Unable to verify status",
    actionLabel: "Check verification status",
  },
};

export interface SupplierStatusGateProps {
  readonly state: SupplierOnboardingState;
  readonly kybTrustState?: SupplierKybTrustState;
  readonly requireTrustedKyb?: boolean;
  readonly storeOrigin: string;
  readonly chainId: number;
  readonly returnTo?: string;
  readonly allowedStatuses?: readonly SupplierOnChainRegistrationStatus[];
  readonly mode?: "popup" | "redirect";
  readonly onRefreshSignal?: () => void;
  readonly children?: ReactNode;
  readonly className?: string;
}

function resolveMatchingKybTrustState(
  state: SupplierOnboardingState,
  chainId: number,
  kybTrustState: SupplierKybTrustState | undefined,
): SupplierKybTrustState | undefined {
  if (kybTrustState === undefined) {
    return undefined;
  }
  if (kybTrustState.chainId !== chainId) {
    return undefined;
  }
  if ("sid" in state && kybTrustState.sid.toLowerCase() !== state.sid.toLowerCase()) {
    return undefined;
  }
  if (
    kybTrustState.account !== undefined &&
    kybTrustState.account.toLowerCase() !== state.account.toLowerCase()
  ) {
    return undefined;
  }
  return kybTrustState;
}

function renderStoreErrorDetails(storeErrors: readonly FederatedStoreError[]): ReactNode {
  if (storeErrors.length === 0) {
    return null;
  }
  return (
    <ul data-uvp-list="store-errors">
      {storeErrors.map((err, index) => (
        <li
          key={`${err.storeIndex}:${err.storeId}:${err.operation}:${index}`}
          data-uvp-item="store-error"
          data-uvp-error-code={err.code}
        >
          <span data-uvp-field="store-id">{err.storeId}</span>
          {" — "}
          <span data-uvp-field="store-error-message">{err.message}</span>
        </li>
      ))}
    </ul>
  );
}

export function SupplierStatusGate({
  state,
  kybTrustState,
  requireTrustedKyb = false,
  storeOrigin,
  chainId,
  returnTo,
  allowedStatuses = DEFAULT_ALLOWED_STATUSES,
  mode = "popup",
  onRefreshSignal,
  children,
  className,
}: SupplierStatusGateProps) {
  const cleanupRef = useRef<(() => void) | undefined>(undefined);

  useEffect(
    () => () => {
      cleanupRef.current?.();
      cleanupRef.current = undefined;
    },
    [],
  );

  const registrationAllowed = allowedStatuses.includes(state.status);
  const resolvedKybTrustState = resolveMatchingKybTrustState(state, chainId, kybTrustState);

  if (registrationAllowed && resolvedKybTrustState === undefined && !requireTrustedKyb) {
    return <>{children}</>;
  }

  const onboardingUrl = buildOnboardingUrl({
    storeOrigin,
    chainId,
    account: state.account,
    tab: "identity",
    ...(returnTo !== undefined ? { returnTo } : {}),
  });

  const handleOpen = (event: MouseEvent<HTMLAnchorElement>): void => {
    event.preventDefault();
    cleanupRef.current?.();
    cleanupRef.current = openOnboardingFlow({
      storeOrigin,
      chainId,
      account: state.account,
      tab: "identity",
      mode,
      ...(returnTo !== undefined ? { returnTo } : {}),
      ...(onRefreshSignal !== undefined ? { onRefreshSignal } : {}),
    });
  };

  if (!registrationAllowed) {
    const copy = REGISTRATION_COPY[state.status];
    return (
      <section
        data-uvp-component="supplier-status-gate"
        data-uvp-status={state.status}
        data-uvp-blocked="true"
        className={className}
      >
        <p data-uvp-field="status-title">{copy.title}</p>
        <a
          href={onboardingUrl}
          target={mode === "redirect" ? undefined : "_blank"}
          rel={mode === "redirect" ? undefined : "noopener noreferrer"}
          data-uvp-action="open-onboarding"
          data-uvp-mode={mode}
          onClick={handleOpen}
        >
          {copy.actionLabel}
        </a>
        <details data-uvp-section="technical-details">
          <summary>Technical details</summary>
          <dl data-uvp-section="supplier-identity">
            <dt>Registration status</dt>
            <dd data-uvp-field="status">{state.status}</dd>
            <dt>Account</dt>
            <dd data-uvp-field="account">{state.account}</dd>
            {"sid" in state ? (
              <>
                <dt>Supplier ID</dt>
                <dd data-uvp-field="sid">{state.sid}</dd>
              </>
            ) : null}
          </dl>
        </details>
      </section>
    );
  }

  if (
    resolvedKybTrustState === undefined ||
    (requireTrustedKyb && resolvedKybTrustState.status !== "trusted")
  ) {
    const blockedStatus: Exclude<SupplierKybTrustStatus, "trusted"> =
      resolvedKybTrustState !== undefined && resolvedKybTrustState.status !== "trusted"
        ? resolvedKybTrustState.status
        : "unknown";
    const blockedCopy = KYB_BLOCKED_COPY[blockedStatus];
    const storeErrors = resolvedKybTrustState?.storeErrors ?? [];
    const hasStoreErrors = storeErrors.length > 0;
    return (
      <section
        data-uvp-component="supplier-status-gate"
        data-uvp-status={state.status}
        data-uvp-kyb-status={blockedStatus}
        data-uvp-blocked="true"
        className={className}
      >
        <p data-uvp-field="status-title">{blockedCopy.title}</p>
        <span data-uvp-field="kyb-status" data-uvp-badge={blockedStatus}>
          {KYB_STATUS_LABELS[blockedStatus]}
        </span>
        {hasStoreErrors ? (
          <p role="status" data-uvp-field="store-errors-notice">
            Some verification sources are temporarily unavailable.
          </p>
        ) : null}
        <a
          href={onboardingUrl}
          target={mode === "redirect" ? undefined : "_blank"}
          rel={mode === "redirect" ? undefined : "noopener noreferrer"}
          data-uvp-action="open-onboarding"
          data-uvp-mode={mode}
          onClick={handleOpen}
        >
          {blockedCopy.actionLabel}
        </a>
        <details data-uvp-section="technical-details">
          <summary>Technical details</summary>
          <dl data-uvp-section="supplier-identity">
            <dt>Registration status</dt>
            <dd data-uvp-field="status">{state.status}</dd>
            <dt>Verification status</dt>
            <dd data-uvp-field="kyb-status-raw">{blockedStatus}</dd>
            <dt>Account</dt>
            <dd data-uvp-field="account">{state.account}</dd>
            {"sid" in state ? (
              <>
                <dt>Supplier ID</dt>
                <dd data-uvp-field="sid">{state.sid}</dd>
              </>
            ) : null}
            {resolvedKybTrustState !== undefined ? (
              <>
                <dt>Sources reached</dt>
                <dd data-uvp-field="reachable-stores">
                  {resolvedKybTrustState.reachableStoreCount}/{resolvedKybTrustState.totalStoreCount}
                </dd>
              </>
            ) : null}
          </dl>
          {renderStoreErrorDetails(storeErrors)}
        </details>
      </section>
    );
  }

  const trustState = resolvedKybTrustState;
  const hasStoreErrors = trustState.storeErrors.length > 0;

  return (
    <div
      data-uvp-component="supplier-status-gate"
      data-uvp-status={state.status}
      data-uvp-kyb-status={trustState.status}
      data-uvp-blocked="false"
      className={className}
    >
      <header data-uvp-section="kyb-status">
        {trustState.profile?.displayName !== undefined ? (
          <strong data-uvp-field="display-name">{trustState.profile.displayName}</strong>
        ) : null}
        <span data-uvp-field="kyb-status" data-uvp-badge={trustState.status}>
          {KYB_STATUS_LABELS[trustState.status]}
        </span>
        {trustState.status !== "trusted" ? (
          <a
            href={onboardingUrl}
            target={mode === "redirect" ? undefined : "_blank"}
            rel={mode === "redirect" ? undefined : "noopener noreferrer"}
            data-uvp-action="open-onboarding"
            data-uvp-mode={mode}
            onClick={handleOpen}
          >
            Manage verification
          </a>
        ) : null}
        {hasStoreErrors ? (
          <p role="status" data-uvp-field="store-errors-notice">
            Some verification sources are temporarily unavailable.
          </p>
        ) : null}
        {hasStoreErrors ? (
          <details data-uvp-section="technical-details">
            <summary>Technical details</summary>
            <dl data-uvp-section="supplier-identity">
              <dt>Sources reached</dt>
              <dd data-uvp-field="reachable-stores">
                {trustState.reachableStoreCount}/{trustState.totalStoreCount}
              </dd>
              {"sid" in state ? (
                <>
                  <dt>Supplier ID</dt>
                  <dd data-uvp-field="sid">{state.sid}</dd>
                </>
              ) : null}
            </dl>
            {renderStoreErrorDetails(trustState.storeErrors)}
          </details>
        ) : null}
      </header>
      <div data-uvp-section="gate-content">{children}</div>
    </div>
  );
}
