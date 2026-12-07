// Hosted zhixu-store onboarding redirect/popup URL builder and same-origin
// postMessage refresh listener. On-chain registration reads live in
// @uvp-eth/uvp-client/core and federated KYB trust reads live in
// @uvp-eth/store-client/compliance.

import { validateHttpBaseUrl } from "@uvp-eth/chain-read-contract/http";
import { normalizeAddress } from "@uvp-eth/protocol-bindings";
import type { Address } from "viem";

export type OnboardingStoreTab = "identity" | "track-record" | "disclosures" | "verify";

export const ONBOARDING_REFRESH_MESSAGE_TYPE = "uvp.onboarding.refresh" as const;

const VALID_TABS = new Set<OnboardingStoreTab>([
  "identity",
  "track-record",
  "disclosures",
  "verify",
]);

export interface BuildOnboardingUrlParams {
  readonly storeOrigin: string;
  readonly chainId: number;
  readonly account?: Address;
  readonly returnTo?: string;
  readonly tab?: OnboardingStoreTab;
}

export interface OpenOnboardingFlowParams extends BuildOnboardingUrlParams {
  readonly mode?: "popup" | "redirect";
  readonly onRefreshSignal?: () => void;
}

export function buildOnboardingUrl(params: BuildOnboardingUrlParams): string {
  let storeOriginUrl: URL;
  try {
    storeOriginUrl = new URL(validateHttpBaseUrl(params.storeOrigin));
  } catch {
    throw new TypeError("invalid_onboarding_store_origin");
  }
  if (!Number.isSafeInteger(params.chainId) || params.chainId <= 0) {
    throw new TypeError("invalid_onboarding_chain_id");
  }

  const search = new URLSearchParams();
  search.set("chainId", String(params.chainId));

  if (params.tab !== undefined) {
    if (!VALID_TABS.has(params.tab)) {
      throw new TypeError("invalid_onboarding_tab");
    }
    search.set("tab", params.tab);
  }

  if (params.account !== undefined) {
    search.set("account", normalizeAddress(params.account, "account"));
  }

  if (params.returnTo !== undefined) {
    let returnUrl: URL;
    try {
      returnUrl = new URL(params.returnTo.trim());
    } catch {
      throw new TypeError("invalid_onboarding_return_to");
    }
    if (
      (returnUrl.protocol !== "http:" && returnUrl.protocol !== "https:") ||
      returnUrl.hostname.length === 0
    ) {
      throw new TypeError("invalid_onboarding_return_to");
    }
    search.set("returnTo", returnUrl.toString());
  }

  return `${storeOriginUrl.origin}/onboarding?${search.toString()}`;
}

export function openOnboardingFlow(params: OpenOnboardingFlowParams): () => void {
  const url = buildOnboardingUrl(params);
  const expectedOrigin = new URL(params.storeOrigin.trim()).origin;

  if (typeof globalThis.window === "undefined") {
    throw new Error("onboarding_browser_window_unavailable");
  }

  const mode = params.mode ?? "popup";
  if (mode === "redirect") {
    globalThis.window.location.assign(url);
    return () => {};
  }

  let popup: Window | null = null;
  const onMessage = (event: MessageEvent): void => {
    if (event.origin !== expectedOrigin) {
      return;
    }
    if (popup !== null && event.source !== popup) {
      return;
    }
    const data = event.data;
    if (
      data !== null &&
      typeof data === "object" &&
      (data as { readonly type?: unknown }).type === ONBOARDING_REFRESH_MESSAGE_TYPE
    ) {
      params.onRefreshSignal?.();
    }
  };

  globalThis.window.addEventListener("message", onMessage);
  popup = globalThis.window.open(url, "uvp-onboarding", "popup=yes,width=560,height=760");
  if (popup === null) {
    globalThis.window.removeEventListener("message", onMessage);
    globalThis.window.location.assign(url);
    return () => {};
  }

  return () => {
    globalThis.window.removeEventListener("message", onMessage);
  };
}
