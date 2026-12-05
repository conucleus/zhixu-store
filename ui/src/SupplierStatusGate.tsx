// Orthogonal two-layer supplier onboarding and verification gate with hosted
// store launch trigger. Layer 1 enforces pure 2-state on-chain registration
// ("unregistered" | "registered"); optional Layer 2 surfaces or gates on
// federated multi-store KYB trust ("trusted" | "untrusted" | "unknown").
// Layer 1 state type lives in @uvp-eth/uvp-client/core, federated KYB trust
// types live in @uvp-eth/store-client/compliance, and hosted onboarding
// URL/popup helpers live in @zhixu-store/client.

import type {
  FederatedStoreError,
  SupplierKybTrustState,
  SupplierKybTrustStatus,
} from "@uvp-eth/store-client/compliance";
import type { SupplierOnboardingState } from "@uvp-eth/uvp-client/core";
import { buildOnboardingUrl, openOnboardingFlow } from "@zhixu-store/client";
import { useEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { TechnicalDetails } from "./display.js";

type RegisteredSupplierState = Extract<SupplierOnboardingState, { readonly status: "registered" }>;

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
  readonly mode?: "popup" | "redirect";
  readonly onRefreshSignal?: () => void;
  readonly children?: ReactNode;
  readonly className?: string;
}

function resolveMatchingKybTrustState(
  state: RegisteredSupplierState,
  chainId: number,
  kybTrustState: SupplierKybTrustState | undefined,
): SupplierKybTrustState | undefined {
  if (
    kybTrustState === undefined ||
    kybTrustState.chainId !== chainId ||
    kybTrustState.sid.toLowerCase() !== state.sid.toLowerCase() ||
    (kybTrustState.account !== undefined &&
      kybTrustState.account.toLowerCase() !== state.account.toLowerCase())
  ) {
    return undefined;
  }
  return kybTrustState;
}

function StoreErrorsDetails({
  storeErrors,
}: {
  readonly storeErrors: readonly FederatedStoreError[];
}) {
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

  const renderOnboardingLink = (label: string): ReactNode => {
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
    return (
      <a
        href={onboardingUrl}
        target={mode === "redirect" ? undefined : "_blank"}
        rel={mode === "redirect" ? undefined : "noopener noreferrer"}
        data-uvp-action="open-onboarding"
        data-uvp-mode={mode}
        onClick={handleOpen}
      >
        {label}
      </a>
    );
  };

  if (state.status !== "registered") {
    return (
      <section
        data-uvp-component="supplier-status-gate"
        data-uvp-status={state.status}
        data-uvp-blocked="true"
        className={className}
      >
        <p data-uvp-field="status-title">Account not registered</p>
        {renderOnboardingLink("Register account")}
        <TechnicalDetails>
          <dl data-uvp-section="supplier-identity">
            <dt>Registration status</dt>
            <dd data-uvp-field="status">{state.status}</dd>
            <dt>Account</dt>
            <dd data-uvp-field="account">{state.account}</dd>
          </dl>
        </TechnicalDetails>
      </section>
    );
  }

  const resolvedKybTrustState = resolveMatchingKybTrustState(state, chainId, kybTrustState);

  if (resolvedKybTrustState === undefined && !requireTrustedKyb) {
    return <>{children}</>;
  }

  if (resolvedKybTrustState === undefined || (requireTrustedKyb && resolvedKybTrustState.status !== "trusted")) {
    const blockedStatus: Exclude<SupplierKybTrustStatus, "trusted"> =
      resolvedKybTrustState?.status === "untrusted" ? "untrusted" : "unknown";
    const blockedCopy = KYB_BLOCKED_COPY[blockedStatus];
    const storeErrors = resolvedKybTrustState?.storeErrors ?? [];
    return (
      <section
        data-uvp-component="supplier-status-gate"
        data-uvp-status={state.status}
        data-uvp-kyb-status={blockedStatus}
        data-uvp-blocked="true"
        className={className}
      >
        <p data-uvp-field="status-title">{blockedCopy.title}</p>
        {storeErrors.length > 0 ? (
          <p role="status" data-uvp-field="store-errors-notice">
            Some verification sources are temporarily unavailable.
          </p>
        ) : null}
        {renderOnboardingLink(blockedCopy.actionLabel)}
        <TechnicalDetails>
          <dl data-uvp-section="supplier-identity">
            <dt>Registration status</dt>
            <dd data-uvp-field="status">{state.status}</dd>
            <dt>Verification status</dt>
            <dd data-uvp-field="kyb-status-raw">{blockedStatus}</dd>
            <dt>Account</dt>
            <dd data-uvp-field="account">{state.account}</dd>
            <dt>Supplier ID</dt>
            <dd data-uvp-field="sid">{state.sid}</dd>
            {resolvedKybTrustState !== undefined ? (
              <>
                <dt>Sources reached</dt>
                <dd data-uvp-field="reachable-stores">
                  {resolvedKybTrustState.reachableStoreCount}/{resolvedKybTrustState.totalStoreCount}
                </dd>
              </>
            ) : null}
          </dl>
          <StoreErrorsDetails storeErrors={storeErrors} />
        </TechnicalDetails>
      </section>
    );
  }

  const hasStoreErrors = resolvedKybTrustState.storeErrors.length > 0;

  return (
    <div
      data-uvp-component="supplier-status-gate"
      data-uvp-status={state.status}
      data-uvp-kyb-status={resolvedKybTrustState.status}
      data-uvp-blocked="false"
      className={className}
    >
      <header data-uvp-section="kyb-status">
        {resolvedKybTrustState.profile?.displayName !== undefined ? (
          <strong data-uvp-field="display-name">{resolvedKybTrustState.profile.displayName}</strong>
        ) : null}
        <span data-uvp-field="kyb-status" data-uvp-badge={resolvedKybTrustState.status}>
          {KYB_STATUS_LABELS[resolvedKybTrustState.status]}
        </span>
        {resolvedKybTrustState.status !== "trusted"
          ? renderOnboardingLink("Manage verification")
          : null}
        {hasStoreErrors ? (
          <>
            <p role="status" data-uvp-field="store-errors-notice">
              Some verification sources are temporarily unavailable.
            </p>
            <TechnicalDetails>
              <dl data-uvp-section="supplier-identity">
                <dt>Sources reached</dt>
                <dd data-uvp-field="reachable-stores">
                  {resolvedKybTrustState.reachableStoreCount}/{resolvedKybTrustState.totalStoreCount}
                </dd>
                <dt>Supplier ID</dt>
                <dd data-uvp-field="sid">{state.sid}</dd>
              </dl>
              <StoreErrorsDetails storeErrors={resolvedKybTrustState.storeErrors} />
            </TechnicalDetails>
          </>
        ) : null}
      </header>
      <div data-uvp-section="gate-content">{children}</div>
    </div>
  );
}
