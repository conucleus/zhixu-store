// Shared internal display labels, case-insensitive lookup map helper, and
// collapsible technical-details wrapper for @zhixu-store/ui components.
// DisclosureScope is single-sourced in @zhixu-store/contract.

import type { DisclosureScope } from "@zhixu-store/contract";
import type { ReactNode } from "react";

export type VerificationDisplayStatus = "valid" | "invalid" | "unverified";

export const SCOPE_LABELS: Readonly<Record<DisclosureScope, string>> = {
  profile: "Supplier profile",
  disclosure_receipts: "Disclosure history",
};

export const VERIFICATION_STATUS_LABELS: Readonly<Record<VerificationDisplayStatus, string>> = {
  valid: "Verified",
  invalid: "Verification failed",
  unverified: "Not verified",
};

export function buildLowercaseMap<T>(
  record: Readonly<Record<string, T>> | undefined,
): ReadonlyMap<string, T> {
  const map = new Map<string, T>();
  if (record === undefined) {
    return map;
  }
  for (const [key, value] of Object.entries(record)) {
    map.set(key.toLowerCase(), value);
  }
  return map;
}

export function TechnicalDetails({ children }: { readonly children: ReactNode }) {
  return (
    <details data-uvp-section="technical-details">
      <summary>Technical details</summary>
      {children}
    </details>
  );
}
