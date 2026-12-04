// Orthogonal two-layer supplier onboarding & trust readers plus hosted store
// redirect/popup protocol: Layer 1 reads pure 2-state on-chain registration
// directly from UVPIdentityRegistry.supplierOf(account); Layer 2 aggregates
// and cryptographically verifies federated multi-store CA KYB trust with
// anti-poisoning PKI semantics. ABIs are single-sourced in
// @uvp-eth/protocol-bindings; profile/KYB verification is single-sourced in
// store-read/verify.

import {
  IDENTITY_REGISTRY_ABI,
  normalizeAddress,
  normalizeBytes32,
} from "@uvp-eth/protocol-bindings";
import {
  ZERO_BYTES32,
  normalizeZhixuRegistryChainId,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
} from "@zhixu-store/contract";
import type { Address, Hex } from "viem";
import { validateHttpBaseUrl } from "../shared/http-read.js";
import {
  computeLatestSignedRevocationVersionByCa,
  isAttestationActiveAtAsOf,
  isSupersededBySignedRevocation,
  parsePositiveDecimalBigInt,
  resolveAnchorConfig,
  verifySupplierKybAttestationCrypto,
  verifySupplierKybAttestationWithCrypto,
  verifySupplierProfile,
  type AttestationCryptoVerificationResult,
  type SupplierKybAttestationVerificationResult,
  type SupplierProfileVerificationResult,
  type VerifyComplianceOptions,
} from "../store-read/verify.js";
import {
  compareAttestations,
  dedupeAndSortSignedRecords,
  invalidStoreResponseError,
  resolveFederatedStores,
  toFederatedStoreError,
  type FederatedStoreError,
  type FederatedStoresInput,
} from "./federated-stores.js";

export const SUPPLIER_ONCHAIN_REGISTRATION_STATUSES = [
  "unregistered",
  "registered",
] as const;

export type SupplierOnChainRegistrationStatus =
  (typeof SUPPLIER_ONCHAIN_REGISTRATION_STATUSES)[number];

export const SUPPLIER_KYB_TRUST_STATUSES = ["trusted", "untrusted", "unknown"] as const;

export type SupplierKybTrustStatus = (typeof SUPPLIER_KYB_TRUST_STATUSES)[number];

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
    readonly functionName: "supplierOf";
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
      readonly status: "registered";
    };

export interface VerifiedSupplierKybAttestationEntry {
  readonly attestation: StoreSupplierKybAttestation;
  readonly verification: SupplierKybAttestationVerificationResult;
  readonly active: boolean;
}

export interface GetSupplierKybTrustStateParams extends FederatedStoresInput {
  readonly chainId: number;
  readonly sid: Hex;
  readonly account?: Address;
  readonly trustedCaAddresses: readonly Address[];
  readonly asOf?: number | string;
  readonly verifyOptions?: Omit<VerifyComplianceOptions, "trustedCaAddresses" | "asOf">;
  readonly minBlock?: string | number | bigint;
}

export interface SupplierKybTrustState {
  readonly chainId: number;
  readonly sid: Hex;
  readonly account?: Address;
  readonly status: SupplierKybTrustStatus;
  readonly profile?: StoreSupplierProfile;
  readonly profileVerification?: SupplierProfileVerificationResult;
  readonly trustedAttestations: readonly StoreSupplierKybAttestation[];
  readonly verifiedAttestations: readonly VerifiedSupplierKybAttestationEntry[];
  readonly storeErrors: readonly FederatedStoreError[];
  readonly reachableStoreCount: number;
  readonly totalStoreCount: number;
}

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

  return { account, sid, status: "registered" };
}

export async function getSupplierKybTrustState(
  params: GetSupplierKybTrustStateParams,
): Promise<SupplierKybTrustState> {
  const chainId = normalizeZhixuRegistryChainId(params.chainId);
  const sid = normalizeBytes32(params.sid, "sid");
  if (sid === ZERO_BYTES32) {
    throw new TypeError("sid must be non-zero");
  }
  const explicitAccount =
    params.account !== undefined ? normalizeAddress(params.account, "account") : undefined;
  const trustedCaAddresses = params.trustedCaAddresses.map((addr, index) =>
    normalizeAddress(addr, `trustedCaAddresses[${index}]`),
  );

  const resolvedStores = resolveFederatedStores(params);
  if (resolvedStores.length === 0) {
    return {
      chainId,
      sid,
      ...(explicitAccount !== undefined ? { account: explicitAccount } : {}),
      status: "unknown",
      trustedAttestations: [],
      verifiedAttestations: [],
      storeErrors: [],
      reachableStoreCount: 0,
      totalStoreCount: 0,
    };
  }

  const storeErrors: FederatedStoreError[] = [];
  let reachableStoreCount = 0;
  const observedAccounts = new Set<Address>();
  const profileCandidates: StoreSupplierProfile[] = [];
  const kybCopiesByUid = new Map<string, StoreSupplierKybAttestation[]>();

  const readOptions =
    params.minBlock !== undefined ? { minBlock: params.minBlock } : undefined;

  const storeResponses = await Promise.all(
    resolvedStores.map(async (store) => {
      try {
        const projection = await store.client.getSupplier(sid, readOptions);
        return { ok: true as const, store, projection };
      } catch (error) {
        return { ok: false as const, store, error };
      }
    }),
  );

  for (const response of storeResponses) {
    if (!response.ok) {
      storeErrors.push(
        toFederatedStoreError({
          store: response.store,
          operation: "getSupplier",
          sid,
          error: response.error,
        }),
      );
      continue;
    }

    const { projection } = response;
    if (projection === undefined) {
      reachableStoreCount += 1;
      continue;
    }

    if (projection.chainId !== chainId) {
      storeErrors.push(
        invalidStoreResponseError({
          store: response.store,
          operation: "getSupplier",
          sid,
          message: `store returned supplier projection for chainId ${projection.chainId}, expected ${chainId}`,
        }),
      );
      continue;
    }

    if (projection.sid.toLowerCase() !== sid) {
      storeErrors.push(
        invalidStoreResponseError({
          store: response.store,
          operation: "getSupplier",
          sid,
          message: `store returned mismatched sid ${projection.sid}, expected ${sid}`,
        }),
      );
      continue;
    }

    reachableStoreCount += 1;

    if (projection.account !== undefined) {
      observedAccounts.add(normalizeAddress(projection.account, "account"));
    }

    if (projection.profile !== undefined) {
      profileCandidates.push(projection.profile);
    }

    for (const kyb of projection.kybAttestations) {
      const uidKey = kyb.attestationUid.toLowerCase();
      const list = kybCopiesByUid.get(uidKey);
      if (list === undefined) {
        kybCopiesByUid.set(uidKey, [kyb]);
      } else {
        list.push(kyb);
      }
    }
  }

  const resolvedAccount: Address | undefined =
    explicitAccount ?? (observedAccounts.size === 1 ? [...observedAccounts][0] : undefined);

  const sortedProfiles = dedupeAndSortSignedRecords(profileCandidates);
  let selectedProfile: StoreSupplierProfile | undefined;
  let selectedProfileVerification: SupplierProfileVerificationResult | undefined;

  for (const candidate of sortedProfiles) {
    const verification = await verifySupplierProfile(
      {
        chainId,
        sid,
        ...(resolvedAccount !== undefined ? { account: resolvedAccount } : {}),
        profile: candidate,
      },
      params.verifyOptions,
    );
    if (verification.valid) {
      selectedProfile = candidate;
      selectedProfileVerification = verification;
      break;
    }
    selectedProfileVerification ??= verification;
  }

  const hasLightRpcAnchor = resolveAnchorConfig(params.verifyOptions) !== undefined;
  const sortedUidEntries = [...kybCopiesByUid.entries()].sort(([leftUid], [rightUid]) =>
    leftUid.localeCompare(rightUid),
  );

  interface SelectedKybCopy {
    readonly attestation: StoreSupplierKybAttestation;
    readonly crypto: AttestationCryptoVerificationResult;
  }

  const mergedKybs: SelectedKybCopy[] = await Promise.all(
    sortedUidEntries.map(async ([, copies]): Promise<SelectedKybCopy> => {
      const cryptoEvaluated = await Promise.all(
        copies.map(async (copy) => ({
          attestation: copy,
          crypto: await verifySupplierKybAttestationCrypto(
            { chainId, sid, attestation: copy },
            params.verifyOptions,
          ),
        })),
      );
      const validCopies = cryptoEvaluated.filter(
        ({ crypto }) => crypto.uidValid && crypto.signatureValid,
      );
      if (validCopies.length === 0) {
        return cryptoEvaluated[0]!;
      }

      const signedRevocation = validCopies.find(
        ({ crypto }) => crypto.signedStatus === "revoked",
      );
      if (signedRevocation !== undefined) {
        return signedRevocation;
      }

      if (hasLightRpcAnchor) {
        const base = validCopies[0]!;
        const { onChainRevokedAt: _ignored, ...rest } = base.attestation;
        return {
          attestation: { ...rest, status: "attested" as const },
          crypto: base.crypto,
        };
      }

      let earliestRevoked: SelectedKybCopy | undefined;
      let earliestRevokedAt: bigint | undefined;
      for (const entry of validCopies) {
        const ts = parsePositiveDecimalBigInt(entry.attestation.onChainRevokedAt);
        if (ts === undefined) {
          continue;
        }
        if (earliestRevokedAt === undefined || ts < earliestRevokedAt) {
          earliestRevokedAt = ts;
          earliestRevoked = entry;
        }
      }
      return earliestRevoked ?? validCopies[0]!;
    }),
  );

  const kybVerifyOptions: VerifyComplianceOptions = {
    ...params.verifyOptions,
    trustedCaAddresses,
    ...(params.asOf !== undefined ? { asOf: params.asOf } : {}),
  };

  mergedKybs.sort((left, right) =>
    compareAttestations(left.attestation, right.attestation, (item) => item.registrarAccount),
  );

  const rawVerified = await Promise.all(
    mergedKybs.map(async ({ attestation, crypto }) => {
      const verification = await verifySupplierKybAttestationWithCrypto(
        { chainId, sid, attestation },
        kybVerifyOptions,
        crypto,
      );
      return { attestation, crypto, verification };
    }),
  );

  const latestSignedRevocationVersionByRegistrar = computeLatestSignedRevocationVersionByCa(
    rawVerified.map(({ attestation, crypto }) => ({
      caAddress: attestation.registrarAccount,
      version: attestation.version,
      attestedAt: attestation.attestedAt,
      signatureValid: crypto.signatureValid,
      uidValid: crypto.uidValid,
      signedStatus: crypto.signedStatus,
    })),
    params.asOf,
  );

  const verifiedAttestations: VerifiedSupplierKybAttestationEntry[] = rawVerified.map(
    ({ attestation, verification }) => {
      const supersededBySignedRevocation = isSupersededBySignedRevocation(
        attestation.registrarAccount,
        attestation.version,
        latestSignedRevocationVersionByRegistrar,
      );
      const active =
        verification.trusted === true &&
        !supersededBySignedRevocation &&
        isAttestationActiveAtAsOf({
          valid: verification.valid,
          signedStatus: verification.signedStatus,
          wireStatus: attestation.status,
          ...(attestation.onChainRevokedAt !== undefined
            ? { wireOnChainRevokedAt: attestation.onChainRevokedAt }
            : {}),
          ...(verification.onChainRevokedAt !== undefined
            ? { rpcOnChainRevokedAt: verification.onChainRevokedAt }
            : {}),
          ...(params.asOf !== undefined ? { asOf: params.asOf } : {}),
        });
      return { attestation, verification, active };
    },
  );

  const trustedAttestations = verifiedAttestations
    .filter((entry) => entry.active)
    .map((entry) => entry.attestation);

  const status: SupplierKybTrustStatus =
    trustedAttestations.length > 0
      ? "trusted"
      : reachableStoreCount === 0
        ? "unknown"
        : "untrusted";

  return {
    chainId,
    sid,
    ...(resolvedAccount !== undefined ? { account: resolvedAccount } : {}),
    status,
    ...(selectedProfile !== undefined ? { profile: selectedProfile } : {}),
    ...(selectedProfileVerification !== undefined
      ? { profileVerification: selectedProfileVerification }
      : {}),
    trustedAttestations,
    verifiedAttestations,
    storeErrors,
    reachableStoreCount,
    totalStoreCount: resolvedStores.length,
  };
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
