// Neutral 5-state supplier onboarding gate and hosted store launch trigger.
// Onboarding state types and URL/popup helpers are single-sourced in
// @zhixu-store/client/compliance.

import {
  buildOnboardingUrl,
  openOnboardingFlow,
  type SupplierOnboardingState,
  type SupplierOnboardingStatus,
} from "@zhixu-store/client/compliance";
import { useEffect, useRef, type MouseEvent, type ReactNode } from "react";

const DEFAULT_ALLOWED_STATUSES: readonly SupplierOnboardingStatus[] = ["active"];

const STATUS_DESCRIPTIONS: Readonly<
  Record<SupplierOnboardingStatus, { readonly title: string; readonly actionLabel: string }>
> = {
  unregistered: {
    title: "当前钱包尚未完成供应商链上注册",
    actionLabel: "前往商店完成注册",
  },
  pending: {
    title: "供应商身份正在审核中",
    actionLabel: "查看审核进度",
  },
  active: {
    title: "供应商身份已激活",
    actionLabel: "查看供应商档案",
  },
  suspended: {
    title: "供应商身份已暂停",
    actionLabel: "前往商店查看状态",
  },
  revoked: {
    title: "供应商身份已吊销",
    actionLabel: "前往商店查看详情",
  },
};

export interface SupplierStatusGateProps {
  readonly state: SupplierOnboardingState;
  readonly storeOrigin: string;
  readonly chainId: number;
  readonly returnTo?: string;
  readonly allowedStatuses?: readonly SupplierOnboardingStatus[];
  readonly mode?: "popup" | "redirect";
  readonly onRefreshSignal?: () => void;
  readonly children?: ReactNode;
  readonly className?: string;
}

export function SupplierStatusGate({
  state,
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

  if (allowedStatuses.includes(state.status)) {
    return <>{children}</>;
  }

  const onboardingUrl = buildOnboardingUrl({
    storeOrigin,
    chainId,
    account: state.account,
    tab: "identity",
    ...(returnTo !== undefined ? { returnTo } : {}),
  });

  const description = STATUS_DESCRIPTIONS[state.status];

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
    <section
      data-uvp-component="supplier-status-gate"
      data-uvp-status={state.status}
      className={className}
    >
      <p data-uvp-field="status-title">{description.title}</p>
      <dl data-uvp-section="supplier-identity">
        <dt>状态</dt>
        <dd data-uvp-field="status">{state.status}</dd>
        <dt>账户</dt>
        <dd data-uvp-field="account">{state.account}</dd>
        {"sid" in state ? (
          <>
            <dt>SID</dt>
            <dd data-uvp-field="sid">{state.sid}</dd>
          </>
        ) : null}
      </dl>
      <a
        href={onboardingUrl}
        target={mode === "redirect" ? undefined : "_blank"}
        rel={mode === "redirect" ? undefined : "noopener noreferrer"}
        data-uvp-action="open-onboarding"
        data-uvp-mode={mode}
        onClick={handleOpen}
      >
        {description.actionLabel}
      </a>
    </section>
  );
}
