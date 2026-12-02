// Unit invariants for Layer 1 supplier onboarding: 5-state on-chain reading,
// fail-closed unknown status rejection, XSS-safe URL construction, and
// same-origin postMessage refresh handling.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Address, Hex } from "viem";
import {
  ONBOARDING_REFRESH_MESSAGE_TYPE,
  buildOnboardingUrl,
  getSupplierOnboardingState,
  openOnboardingFlow,
  type IdentityRegistryOnboardingReader,
} from "../../src/compliance/index.js";
import { ZERO_BYTES32 } from "@zhixu-store/contract";

const REGISTRY_ADDRESS = "0x0000000000000000000000000000000000000101" as Address;
const ACCOUNT = "0x0000000000000000000000000000000000000202" as Address;
const SID = `0x${"ab".repeat(32)}` as Hex;

describe("compliance onboarding", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reads all 5 on-chain supplier states and fails closed on unknown status", async () => {
    const calls: string[] = [];
    const unregisteredReader: IdentityRegistryOnboardingReader = {
      readContract: async ({ functionName }) => {
        calls.push(functionName);
        return ZERO_BYTES32;
      },
    };

    const unregistered = await getSupplierOnboardingState({
      publicClient: unregisteredReader,
      registryAddress: REGISTRY_ADDRESS,
      account: ACCOUNT,
    });
    expect(unregistered).toEqual({ account: ACCOUNT, status: "unregistered" });
    expect(calls).toEqual(["supplierOf"]);

    const expected: ReadonlyArray<readonly [number | bigint, string]> = [
      [0, "pending"],
      [1, "active"],
      [2n, "suspended"],
      [3n, "revoked"],
    ];

    for (const [rawStatus, status] of expected) {
      const reader: IdentityRegistryOnboardingReader = {
        readContract: async ({ functionName }) =>
          functionName === "supplierOf" ? SID : rawStatus,
      };
      const result = await getSupplierOnboardingState({
        publicClient: reader,
        registryAddress: REGISTRY_ADDRESS,
        account: ACCOUNT,
      });
      expect(result).toEqual({ account: ACCOUNT, sid: SID, status });
    }

    const badStatusReader: IdentityRegistryOnboardingReader = {
      readContract: async ({ functionName }) => (functionName === "supplierOf" ? SID : 4),
    };
    await expect(
      getSupplierOnboardingState({
        publicClient: badStatusReader,
        registryAddress: REGISTRY_ADDRESS,
        account: ACCOUNT,
      }),
    ).rejects.toThrow("unknown_supplier_status:4");
  });

  it("builds canonical onboarding URLs and rejects javascript:/data: XSS schemes", () => {
    const url = buildOnboardingUrl({
      storeOrigin: "https://store.example.org/",
      chainId: 84532,
      tab: "identity",
      account: ACCOUNT,
      returnTo: "https://app.example.org/orders/1?view=full",
    });
    const parsed = new URL(url);
    expect(parsed.origin).toBe("https://store.example.org");
    expect(parsed.pathname).toBe("/onboarding");
    expect(parsed.searchParams.get("chainId")).toBe("84532");
    expect(parsed.searchParams.get("tab")).toBe("identity");
    expect(parsed.searchParams.get("account")).toBe(ACCOUNT);
    expect(parsed.searchParams.get("returnTo")).toBe(
      "https://app.example.org/orders/1?view=full",
    );

    expect(() =>
      buildOnboardingUrl({
        storeOrigin: "javascript:alert(1)",
        chainId: 84532,
      }),
    ).toThrow("invalid_onboarding_store_origin");

    expect(() =>
      buildOnboardingUrl({
        storeOrigin: "data:text/html,<script>alert(1)</script>",
        chainId: 84532,
      }),
    ).toThrow("invalid_onboarding_store_origin");

    expect(() =>
      buildOnboardingUrl({
        storeOrigin: "https://store.example.org",
        chainId: 84532,
        returnTo: "javascript:alert(document.domain)",
      }),
    ).toThrow("invalid_onboarding_return_to");
  });

  it("accepts only same-origin ONBOARDING_REFRESH_MESSAGE_TYPE messages in popup mode and supports redirect mode", () => {
    const listeners = new Set<(event: MessageEvent) => void>();
    const opened: Array<{ url: string; target: string }> = [];
    const assigned: string[] = [];

    vi.stubGlobal("window", {
      open: (url: string, target: string) => {
        opened.push({ url, target });
        return null;
      },
      location: {
        assign: (url: string) => {
          assigned.push(url);
        },
      },
      addEventListener: (type: string, listener: (event: MessageEvent) => void) => {
        if (type === "message") {
          listeners.add(listener);
        }
      },
      removeEventListener: (type: string, listener: (event: MessageEvent) => void) => {
        if (type === "message") {
          listeners.delete(listener);
        }
      },
    });

    const onRefreshSignal = vi.fn();
    const cleanup = openOnboardingFlow({
      storeOrigin: "https://store.example.org",
      chainId: 84532,
      tab: "disclosures",
      mode: "popup",
      onRefreshSignal,
    });

    expect(opened).toHaveLength(1);
    expect(opened[0]!.url).toBe("https://store.example.org/onboarding?chainId=84532&tab=disclosures");

    const dispatch = (origin: string, data: unknown) => {
      for (const listener of listeners) {
        listener({ origin, data } as MessageEvent);
      }
    };

    dispatch("https://evil.example.org", { type: ONBOARDING_REFRESH_MESSAGE_TYPE });
    dispatch("https://store.example.org", { type: "other.message" });
    dispatch("https://store.example.org", ONBOARDING_REFRESH_MESSAGE_TYPE);
    expect(onRefreshSignal).not.toHaveBeenCalled();

    dispatch("https://store.example.org", {
      type: ONBOARDING_REFRESH_MESSAGE_TYPE,
      status: "active",
    });
    expect(onRefreshSignal).toHaveBeenCalledTimes(1);

    cleanup();
    dispatch("https://store.example.org", { type: ONBOARDING_REFRESH_MESSAGE_TYPE });
    expect(onRefreshSignal).toHaveBeenCalledTimes(1);

    openOnboardingFlow({
      storeOrigin: "https://store.example.org",
      chainId: 84532,
      mode: "redirect",
    });
    expect(assigned).toEqual(["https://store.example.org/onboarding?chainId=84532"]);
  });
});
