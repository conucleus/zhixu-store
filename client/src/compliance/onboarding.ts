// Unified on-chain 5-state supplier onboarding reader and hosted store
// redirect/popup protocol. On-chain ABI and normalizers are single-sourced in
// @uvp-eth/protocol-bindings.

import {
  IDENTITY_REGISTRY_ABI,
  normalizeAddress,
  normalizeBytes32,
} from "@uvp-eth/protocol-bindings";
import { ZERO_BYTES32 } from "@zhixu-store/contract";
import type { Address, Hex } from "viem";

export const SUPPLIER_ONBOARDING_STATUSES = [
  "unregistered",
  "pending",
  "active",
  "suspended",
  "revoked",
] as const;

export type SupplierOnboardingStatus = (typeof SUPPLIER_ONBOARDING_STATUSES)[number];

export type OnboardingStoreTab = "identity" | "track-record" | "disclosures" | "verify";

export const ONBOARDING_REFRESH_MESSAGE_TYPE = "uvp.onboarding.refresh" as const;

const VALID_TABS = new Set<OnboardingStoreTab>([
  "identity",
  "track-record",
  "disclosures",
  "verify",
]);

export interface IdentityRegistryOnboardingReader {
  readContract(args: {
    readonly address: Address;
    readonly abi: typeof IDENTITY_REGISTRY_ABI;
    readonly functionName: "supplierOf" | "statusOf";
    readonly args: readonly unknown[];
  }): Promise<unknown>;
}

export interface GetSupplierOnboardingStateParams {
  readonly publicClient: IdentityRegistryOnboardingReader;
  readonly registryAddress: Address;
  readonly account: Address;
}

export type SupplierOnboardingState =
  | {
      readonly account: Address;
      readonly status: "unregistered";
    }
  | {
      readonly account: Address;
      readonly sid: Hex;
      readonly status: Exclude<SupplierOnboardingStatus, "unregistered">;
    };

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

function decodeSupplierStatus(
  rawStatus: unknown,
): Exclude<SupplierOnboardingStatus, "unregistered"> {
  let code: number;
  if (typeof rawStatus === "number") {
    if (!Number.isSafeInteger(rawStatus)) {
      throw new Error(`unknown_supplier_status:${String(rawStatus)}`);
    }
    code = rawStatus;
  } else if (typeof rawStatus === "bigint") {
    if (rawStatus < 0n || rawStatus > 3n) {
      throw new Error(`unknown_supplier_status:${rawStatus.toString()}`);
    }
    code = Number(rawStatus);
  } else {
    throw new Error(`unknown_supplier_status:${String(rawStatus)}`);
  }

  switch (code) {
    case 0:
      return "pending";
    case 1:
      return "active";
    case 2:
      return "suspended";
    case 3:
      return "revoked";
    default:
      throw new Error(`unknown_supplier_status:${code}`);
  }
}

function parseHttpUrl(raw: string, errorCode: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new TypeError(errorCode);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname.length === 0
  ) {
    throw new TypeError(errorCode);
  }
  return parsed;
}

export async function getSupplierOnboardingState(
  params: GetSupplierOnboardingStateParams,
): Promise<SupplierOnboardingState> {
  const registryAddress = normalizeAddress(params.registryAddress, "registryAddress");
  const account = normalizeAddress(params.account, "account");

  const rawSid = await params.publicClient.readContract({
    address: registryAddress,
    abi: IDENTITY_REGISTRY_ABI,
    functionName: "supplierOf",
    args: [account],
  });
  if (typeof rawSid !== "string") {
    throw new Error("invalid_supplier_sid_response");
  }
  const sid = normalizeBytes32(rawSid, "sid");
  if (sid === ZERO_BYTES32) {
    return { account, status: "unregistered" };
  }

  const rawStatus = await params.publicClient.readContract({
    address: registryAddress,
    abi: IDENTITY_REGISTRY_ABI,
    functionName: "statusOf",
    args: [sid],
  });
  const status = decodeSupplierStatus(rawStatus);
  return { account, sid, status };
}

export function buildOnboardingUrl(params: BuildOnboardingUrlParams): string {
  const storeUrl = parseHttpUrl(params.storeOrigin, "invalid_onboarding_store_origin");
  if (
    storeUrl.username.length > 0 ||
    storeUrl.password.length > 0 ||
    storeUrl.search.length > 0 ||
    storeUrl.hash.length > 0
  ) {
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
    const returnUrl = parseHttpUrl(params.returnTo, "invalid_onboarding_return_to");
    search.set("returnTo", returnUrl.toString());
  }

  return `${storeUrl.origin}/onboarding?${search.toString()}`;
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

  const onMessage = (event: MessageEvent): void => {
    if (event.origin !== expectedOrigin) {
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
  globalThis.window.open(url, "uvp-onboarding", "popup=yes,width=560,height=760");

  return () => {
    globalThis.window.removeEventListener("message", onMessage);
  };
}
