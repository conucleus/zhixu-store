// Unit invariants for hosted onboarding URL construction (XSS scheme rejection)
// and same-origin postMessage refresh handling in popup/redirect modes.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import {
  ONBOARDING_REFRESH_MESSAGE_TYPE,
  buildOnboardingUrl,
  openOnboardingFlow,
} from "../src/onboarding.js";

const CHAIN_ID = 84532;
const ACCOUNT = "0x0000000000000000000000000000000000000202" as Address;

describe("hosted onboarding URL and popup flow", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("builds canonical onboarding URLs and rejects javascript:/data: XSS schemes", () => {
    const parsed = new URL(
      buildOnboardingUrl({
        storeOrigin: "https://store.example.org/",
        chainId: CHAIN_ID,
        tab: "identity",
        account: ACCOUNT,
        returnTo: "https://app.example.org/orders/1?view=full",
      }),
    );
    expect(parsed.origin).toBe("https://store.example.org");
    expect(parsed.pathname).toBe("/onboarding");
    expect(parsed.searchParams.get("chainId")).toBe(String(CHAIN_ID));
    expect(parsed.searchParams.get("tab")).toBe("identity");
    expect(parsed.searchParams.get("account")).toBe(ACCOUNT);
    expect(parsed.searchParams.get("returnTo")).toBe("https://app.example.org/orders/1?view=full");

    expect(() =>
      buildOnboardingUrl({ storeOrigin: "javascript:alert(1)", chainId: CHAIN_ID }),
    ).toThrow("invalid_onboarding_store_origin");
    expect(() =>
      buildOnboardingUrl({
        storeOrigin: "https://store.example.org",
        chainId: CHAIN_ID,
        returnTo: "javascript:alert(document.domain)",
      }),
    ).toThrow("invalid_onboarding_return_to");
  });

  it("accepts only same-origin ONBOARDING_REFRESH_MESSAGE_TYPE messages in popup mode and supports redirect mode", () => {
    const listeners = new Set<(event: MessageEvent) => void>();
    const opened: string[] = [];
    const assigned: string[] = [];
    const mockPopup = {} as Window;
    let nextPopup: Window | null = mockPopup;

    vi.stubGlobal("window", {
      open: (url: string) => {
        opened.push(url);
        return nextPopup;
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
      chainId: CHAIN_ID,
      tab: "disclosures",
      mode: "popup",
      onRefreshSignal,
    });
    expect(opened).toEqual([`https://store.example.org/onboarding?chainId=${CHAIN_ID}&tab=disclosures`]);

    const dispatch = (origin: string, data: unknown, source: unknown = mockPopup) => {
      for (const listener of listeners) {
        listener({ origin, data, source } as MessageEvent);
      }
    };

    dispatch("https://evil.example.org", { type: ONBOARDING_REFRESH_MESSAGE_TYPE });
    dispatch("https://store.example.org", { type: ONBOARDING_REFRESH_MESSAGE_TYPE }, {} as Window);
    dispatch("https://store.example.org", { type: "other.message" });
    dispatch("https://store.example.org", ONBOARDING_REFRESH_MESSAGE_TYPE);
    expect(onRefreshSignal).not.toHaveBeenCalled();

    dispatch("https://store.example.org", { type: ONBOARDING_REFRESH_MESSAGE_TYPE, status: "registered" });
    expect(onRefreshSignal).toHaveBeenCalledTimes(1);

    cleanup();
    dispatch("https://store.example.org", { type: ONBOARDING_REFRESH_MESSAGE_TYPE });
    expect(onRefreshSignal).toHaveBeenCalledTimes(1);

    nextPopup = null;
    openOnboardingFlow({
      storeOrigin: "https://store.example.org",
      chainId: CHAIN_ID,
      tab: "identity",
      mode: "popup",
      onRefreshSignal,
    });
    expect(listeners.size).toBe(0);
    expect(assigned).toEqual([`https://store.example.org/onboarding?chainId=${CHAIN_ID}&tab=identity`]);

    openOnboardingFlow({ storeOrigin: "https://store.example.org", chainId: CHAIN_ID, mode: "redirect" });
    expect(assigned).toEqual([
      `https://store.example.org/onboarding?chainId=${CHAIN_ID}&tab=identity`,
      `https://store.example.org/onboarding?chainId=${CHAIN_ID}`,
    ]);
  });
});
