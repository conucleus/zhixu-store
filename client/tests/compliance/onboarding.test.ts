// Unit invariants for orthogonal two-layer supplier onboarding: pure 2-state
// on-chain registration via UVPIdentityRegistry.supplierOf (never statusOf),
// federated multi-store CA KYB trust with anti-poisoning PKI semantics,
// stale-store revocation superseding, single-store outage degradation and
// all-store fail-closed unknown, plus XSS-safe onboarding URLs and same-origin
// postMessage refresh handling.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  ZERO_BYTES32,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  computeKybAttestationUid,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
  type StoreSupplierProjection,
} from "@zhixu-store/contract";
import {
  ONBOARDING_REFRESH_MESSAGE_TYPE,
  buildOnboardingUrl,
  getSupplierKybTrustState,
  getSupplierOnboardingState,
  openOnboardingFlow,
  type IdentityRegistryOnboardingReader,
} from "../../src/compliance/index.js";
import {
  StoreReadError,
  type StoreReadClient,
  type StoreReadFetcher,
} from "../../src/store-read/index.js";

const CHAIN_ID = 84532;
const REGISTRY_ADDRESS = "0x0000000000000000000000000000000000000101" as Address;
const ACCOUNT = "0x0000000000000000000000000000000000000202" as Address;
const SID = `0x${"ab".repeat(32)}` as Hex;
const b32 = (hex: string): Hex => `0x${hex.padStart(64, "0")}`;

const ATTESTED_AT_ISO = "2026-11-01T00:00:00.000Z";
const EXPIRES_AT_ISO = "2027-11-01T00:00:00.000Z";
const CHECK_AS_OF_ISO = "2026-12-01T00:00:00.000Z";

async function signProfile(params: {
  readonly sid: Hex;
  readonly signer: ReturnType<typeof privateKeyToAccount>;
  readonly version: number;
  readonly displayName: string;
}): Promise<StoreSupplierProfile> {
  const typed = buildSupplierProfileRecordTypedData({
    chainId: CHAIN_ID,
    sid: params.sid,
    version: params.version,
    entityType: "organization",
    displayName: params.displayName,
    regions: ["CN"],
    categories: ["logistics"],
    capabilities: ["deliver"],
    visibility: "public",
    registeredBy: params.signer.address,
  });
  const signature = await params.signer.signTypedData(typed);
  return {
    version: params.version,
    entityType: "organization",
    visibility: "public",
    displayName: params.displayName,
    regions: ["CN"],
    categories: ["logistics"],
    capabilities: ["deliver"],
    registeredBy: params.signer.address.toLowerCase() as Address,
    signature,
    createdAt: ATTESTED_AT_ISO,
  };
}

async function signKyb(params: {
  readonly sid: Hex;
  readonly signer: ReturnType<typeof privateKeyToAccount>;
  readonly version?: number;
  readonly status?: "attested" | "revoked";
  readonly attestedAt?: string;
  readonly expiresAt?: string;
  readonly proofHash?: Hex;
  readonly signatureOverride?: Hex;
}): Promise<StoreSupplierKybAttestation> {
  const version = params.version ?? 1;
  const status = params.status ?? "attested";
  const attestedAt = params.attestedAt ?? ATTESTED_AT_ISO;
  const proofHash = params.proofHash ?? b32("44");
  const typed = buildSupplierKybAttestationRecordTypedData({
    chainId: CHAIN_ID,
    sid: params.sid,
    version,
    registrarName: "Accredited CA",
    level: "tier-1",
    status,
    attestedAt,
    ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
    proofHash,
    registrarAccount: params.signer.address,
  });
  const signature = params.signatureOverride ?? (await params.signer.signTypedData(typed));
  const attestationUid = computeKybAttestationUid({
    chainId: CHAIN_ID,
    sid: params.sid,
    registrarAccount: params.signer.address,
    version,
    proofHash,
  });
  return {
    attestationUid,
    version,
    registrarAccount: params.signer.address.toLowerCase() as Address,
    registrarName: "Accredited CA",
    level: "tier-1",
    status,
    attestedAt,
    ...(params.expiresAt !== undefined ? { expiresAt: params.expiresAt } : {}),
    proofHash,
    signature,
    createdAt: attestedAt,
  };
}

function stubStoreClient(
  getSupplierImpl: StoreReadClient["getSupplier"],
): StoreReadClient {
  const unused = async (): Promise<never> => {
    throw new Error("unexpected_store_call");
  };
  return {
    listSuppliers: unused,
    listSuppliersWithReceipt: unused,
    getSupplier: getSupplierImpl,
    getSupplierWithReceipt: unused,
    listDisclosureReceipts: unused,
    listPlans: unused,
    getPlan: unused,
    getVisibilityPolicy: unused,
    mirrorVisibilityPolicy: unused,
  };
}

describe("compliance onboarding Layer 1 (2-state on-chain registration)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("queries only supplierOf (never statusOf) and returns pure 2-state unregistered/registered", async () => {
    const calledFunctions: string[] = [];
    const unregisteredReader: IdentityRegistryOnboardingReader = {
      readContract: async ({ functionName }) => {
        calledFunctions.push(functionName);
        return ZERO_BYTES32;
      },
    };

    const unregistered = await getSupplierOnboardingState({
      publicClient: unregisteredReader,
      registryAddress: REGISTRY_ADDRESS,
      account: ACCOUNT,
    });
    expect(unregistered).toEqual({ account: ACCOUNT, status: "unregistered" });
    expect(calledFunctions).toEqual(["supplierOf"]);

    calledFunctions.length = 0;
    const registeredReader: IdentityRegistryOnboardingReader = {
      readContract: async ({ functionName }) => {
        calledFunctions.push(functionName);
        return `0x${SID.slice(2).toUpperCase()}`;
      },
    };

    const registered = await getSupplierOnboardingState({
      publicClient: registeredReader,
      registryAddress: REGISTRY_ADDRESS,
      account: ACCOUNT,
    });
    expect(registered).toEqual({ account: ACCOUNT, sid: SID, status: "registered" });
    expect(calledFunctions).toEqual(["supplierOf"]);

    const invalidReader: IdentityRegistryOnboardingReader = {
      readContract: async () => 123n,
    };
    await expect(
      getSupplierOnboardingState({
        publicClient: invalidReader,
        registryAddress: REGISTRY_ADDRESS,
        account: ACCOUNT,
      }),
    ).rejects.toThrow("invalid_supplier_sid_response");
  });
});

describe("compliance onboarding Layer 2 (federated multi-store CA KYB trust)", () => {
  it("evaluates trusted KYB across federated stores without garbage CA poisoning and records single-store outages", async () => {
    const supplierAcct = privateKeyToAccount(generatePrivateKey());
    const trustedCa = privateKeyToAccount(generatePrivateKey());
    const garbageCa = privateKeyToAccount(generatePrivateKey());

    const profileV1 = await signProfile({
      sid: SID,
      signer: supplierAcct,
      version: 1,
      displayName: "Silk Road Logistics v1",
    });
    const profileV2 = await signProfile({
      sid: SID,
      signer: supplierAcct,
      version: 2,
      displayName: "Silk Road Logistics v2",
    });
    const trustedKyb = await signKyb({
      sid: SID,
      signer: trustedCa,
      expiresAt: EXPIRES_AT_ISO,
    });
    const garbageExpiredKyb = await signKyb({
      sid: SID,
      signer: garbageCa,
      attestedAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2020-01-02T00:00:00.000Z",
    });
    const garbageForgedKyb = await signKyb({
      sid: SID,
      signer: garbageCa,
      version: 2,
      signatureOverride: `0x${"11".repeat(65)}` as Hex,
    });

    const cnProjection: StoreSupplierProjection = {
      chainId: CHAIN_ID,
      sid: SID,
      account: supplierAcct.address.toLowerCase() as Address,
      onChainStatus: "active",
      profile: profileV1,
      kybAttestations: [garbageExpiredKyb, trustedKyb, garbageForgedKyb],
    };
    const kzProjection: StoreSupplierProjection = {
      chainId: CHAIN_ID,
      sid: SID,
      account: supplierAcct.address.toLowerCase() as Address,
      onChainStatus: "active",
      profile: profileV2,
      kybAttestations: [],
    };

    const cnStore = stubStoreClient(async () => cnProjection);
    const kzStore = stubStoreClient(async () => kzProjection);
    const downStore = stubStoreClient(async () => {
      throw new StoreReadError("http", "store read failed with HTTP 503", {
        status: 503,
        retryable: true,
      });
    });

    const result = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      account: supplierAcct.address,
      stores: [cnStore, kzStore, downStore],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
    });

    expect(result.status).toBe("trusted");
    expect(result.profile?.displayName).toBe("Silk Road Logistics v2");
    expect(result.profileVerification?.valid).toBe(true);
    expect(result.trustedAttestations).toHaveLength(1);
    expect(result.trustedAttestations[0]?.attestationUid).toBe(trustedKyb.attestationUid);
    expect(result.verifiedAttestations).toHaveLength(3);
    expect(result.reachableStoreCount).toBe(2);
    expect(result.totalStoreCount).toBe(3);
    expect(result.storeErrors).toHaveLength(1);
    expect(result.storeErrors[0]?.storeIndex).toBe(2);
    expect(result.storeErrors[0]?.operation).toBe("getSupplier");
    expect(result.storeErrors[0]?.code).toBe("http");
    expect(result.storeErrors[0]?.status).toBe(503);

    const fetcher: StoreReadFetcher = async (url) => {
      if (url.startsWith("https://cn.store.test/")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ supplier: cnProjection }),
        };
      }
      if (url.startsWith("https://kz.store.test/")) {
        return {
          ok: false,
          status: 404,
          text: async () => JSON.stringify({ error: "chain_supplier_not_found" }),
        };
      }
      throw new TypeError("network unreachable");
    };

    const viaUrls = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      storeUrls: [
        "https://cn.store.test",
        "https://kz.store.test",
        "https://down.store.test",
      ],
      fetcher,
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
    });
    expect(viaUrls.status).toBe("trusted");
    expect(viaUrls.reachableStoreCount).toBe(2);
    expect(viaUrls.storeErrors).toHaveLength(1);
    expect(viaUrls.storeErrors[0]?.storeId).toBe("https://down.store.test");
    expect(viaUrls.storeErrors[0]?.code).toBe("transport");
  });

  it("returns untrusted when no trusted active KYB exists, supersedes stale stores on CA-signed revocation, and fails closed to unknown when all stores fail", async () => {
    const supplierAcct = privateKeyToAccount(generatePrivateKey());
    const trustedCa = privateKeyToAccount(generatePrivateKey());
    const untrustedCa = privateKeyToAccount(generatePrivateKey());

    const untrustedKyb = await signKyb({
      sid: SID,
      signer: untrustedCa,
      expiresAt: EXPIRES_AT_ISO,
    });
    const onlyUntrustedStore = stubStoreClient(async () => ({
      chainId: CHAIN_ID,
      sid: SID,
      account: supplierAcct.address.toLowerCase() as Address,
      onChainStatus: "active",
      kybAttestations: [untrustedKyb],
    }));

    const untrustedResult = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [onlyUntrustedStore],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
    });
    expect(untrustedResult.status).toBe("untrusted");
    expect(untrustedResult.trustedAttestations).toEqual([]);
    expect(untrustedResult.reachableStoreCount).toBe(1);

    const kybV1Attested = await signKyb({
      sid: SID,
      signer: trustedCa,
      version: 1,
      status: "attested",
      expiresAt: EXPIRES_AT_ISO,
    });
    const kybV2Revoked = await signKyb({
      sid: SID,
      signer: trustedCa,
      version: 2,
      status: "revoked",
      proofHash: b32("55"),
    });
    const staleStore = stubStoreClient(async () => ({
      chainId: CHAIN_ID,
      sid: SID,
      account: supplierAcct.address.toLowerCase() as Address,
      onChainStatus: "active",
      kybAttestations: [kybV1Attested],
    }));
    const freshRevocationStore = stubStoreClient(async () => ({
      chainId: CHAIN_ID,
      sid: SID,
      account: supplierAcct.address.toLowerCase() as Address,
      onChainStatus: "active",
      kybAttestations: [kybV2Revoked],
    }));

    const supersededResult = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [staleStore, freshRevocationStore],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
    });
    expect(supersededResult.status).toBe("untrusted");
    expect(supersededResult.trustedAttestations).toEqual([]);

    const downA = stubStoreClient(async () => {
      throw new StoreReadError("timeout", "store A timed out", { retryable: true });
    });
    const downB = stubStoreClient(async () => {
      throw new StoreReadError("transport", "store B unreachable", { retryable: true });
    });

    const unknownResult = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [downA, downB],
      trustedCaAddresses: [trustedCa.address],
    });
    expect(unknownResult.status).toBe("unknown");
    expect(unknownResult.reachableStoreCount).toBe(0);
    expect(unknownResult.storeErrors).toHaveLength(2);
    expect(unknownResult.storeErrors.map((e) => e.code)).toEqual(["timeout", "transport"]);
  });

  it("supersedes v1 even when v2 revocation expiresAt passed or carries onChainRevokedAt, blocks stale-store same-UID resurrection, and fails closed without asOf on expiring KYB", async () => {
    const supplierAcct = privateKeyToAccount(generatePrivateKey());
    const trustedCa = privateKeyToAccount(generatePrivateKey());
    const anchorAddress = "0x0000000000000000000000000000000000000999" as Address;
    const checkAsOfSec = Math.floor(Date.parse(CHECK_AS_OF_ISO) / 1000);

    const kybV1 = await signKyb({
      sid: SID,
      signer: trustedCa,
      version: 1,
      status: "attested",
      expiresAt: EXPIRES_AT_ISO,
    });
    const kybV2RevokedExpired: StoreSupplierKybAttestation = {
      ...(await signKyb({
        sid: SID,
        signer: trustedCa,
        version: 2,
        status: "revoked",
        attestedAt: "2026-11-10T00:00:00.000Z",
        expiresAt: "2026-11-15T00:00:00.000Z",
        proofHash: b32("77"),
      })),
      onChainRevokedAt: String(checkAsOfSec - 1000),
    };

    const storeV1 = stubStoreClient(async () => ({
      chainId: CHAIN_ID,
      sid: SID,
      account: supplierAcct.address.toLowerCase() as Address,
      onChainStatus: "active",
      kybAttestations: [kybV1],
    }));
    const storeV2Revoked = stubStoreClient(async () => ({
      chainId: CHAIN_ID,
      sid: SID,
      account: supplierAcct.address.toLowerCase() as Address,
      onChainStatus: "active",
      kybAttestations: [kybV2RevokedExpired],
    }));

    const expiredV2Supersedes = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [storeV1, storeV2Revoked],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
    });
    expect(expiredV2Supersedes.status).toBe("untrusted");
    expect(expiredV2Supersedes.trustedAttestations).toEqual([]);

    const sameUidRevokedCopy: StoreSupplierKybAttestation = {
      ...kybV1,
      status: "revoked",
      onChainRevokedAt: String(checkAsOfSec - 60),
    };
    const freshSameUidStore = stubStoreClient(async () => ({
      chainId: CHAIN_ID,
      sid: SID,
      account: supplierAcct.address.toLowerCase() as Address,
      onChainStatus: "active",
      kybAttestations: [sameUidRevokedCopy],
    }));

    for (const orderedStores of [
      [storeV1, freshSameUidStore],
      [freshSameUidStore, storeV1],
    ]) {
      const offlineResult = await getSupplierKybTrustState({
        chainId: CHAIN_ID,
        sid: SID,
        stores: orderedStores,
        trustedCaAddresses: [trustedCa.address],
        asOf: CHECK_AS_OF_ISO,
      });
      expect(offlineResult.verifiedAttestations).toHaveLength(1);
      expect(offlineResult.verifiedAttestations[0]?.active).toBe(false);
      expect(offlineResult.status).toBe("untrusted");
      expect(offlineResult.trustedAttestations).toEqual([]);
    }

    const rpcNotRevoked = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [freshSameUidStore, storeV1],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
      verifyOptions: {
        anchorAddress,
        publicClient: {
          readContract: async () => 0n,
        },
      },
    });
    expect(rpcNotRevoked.status).toBe("trusted");
    expect(rpcNotRevoked.trustedAttestations).toHaveLength(1);

    const rpcRevokedOnChain = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [storeV1],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
      verifyOptions: {
        anchorAddress,
        publicClient: {
          readContract: async () => BigInt(checkAsOfSec - 30),
        },
      },
    });
    expect(rpcRevokedOnChain.status).toBe("untrusted");
    expect(rpcRevokedOnChain.trustedAttestations).toEqual([]);
    expect(rpcRevokedOnChain.verifiedAttestations[0]?.verification.errors).toContain(
      "kyb_revoked_onchain",
    );

    const missingAsOf = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [storeV1],
      trustedCaAddresses: [trustedCa.address],
    });
    expect(missingAsOf.status).toBe("untrusted");
    expect(missingAsOf.trustedAttestations).toEqual([]);
    expect(missingAsOf.verifiedAttestations[0]?.verification.errors).toContain(
      "as_of_required_for_expiring_attestation",
    );
  });
});

describe("hosted onboarding URL and popup flow", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("builds canonical onboarding URLs and rejects javascript:/data: XSS schemes", () => {
    const url = buildOnboardingUrl({
      storeOrigin: "https://store.example.org/",
      chainId: CHAIN_ID,
      tab: "identity",
      account: ACCOUNT,
      returnTo: "https://app.example.org/orders/1?view=full",
    });
    const parsed = new URL(url);
    expect(parsed.origin).toBe("https://store.example.org");
    expect(parsed.pathname).toBe("/onboarding");
    expect(parsed.searchParams.get("chainId")).toBe(String(CHAIN_ID));
    expect(parsed.searchParams.get("tab")).toBe("identity");
    expect(parsed.searchParams.get("account")).toBe(ACCOUNT);
    expect(parsed.searchParams.get("returnTo")).toBe(
      "https://app.example.org/orders/1?view=full",
    );

    expect(() =>
      buildOnboardingUrl({
        storeOrigin: "javascript:alert(1)",
        chainId: CHAIN_ID,
      }),
    ).toThrow("invalid_onboarding_store_origin");

    expect(() =>
      buildOnboardingUrl({
        storeOrigin: "data:text/html,<script>alert(1)</script>",
        chainId: CHAIN_ID,
      }),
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
      chainId: CHAIN_ID,
      tab: "disclosures",
      mode: "popup",
      onRefreshSignal,
    });

    expect(opened).toHaveLength(1);
    expect(opened[0]!.url).toBe(
      `https://store.example.org/onboarding?chainId=${CHAIN_ID}&tab=disclosures`,
    );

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
      status: "registered",
    });
    expect(onRefreshSignal).toHaveBeenCalledTimes(1);

    cleanup();
    dispatch("https://store.example.org", { type: ONBOARDING_REFRESH_MESSAGE_TYPE });
    expect(onRefreshSignal).toHaveBeenCalledTimes(1);

    openOnboardingFlow({
      storeOrigin: "https://store.example.org",
      chainId: CHAIN_ID,
      mode: "redirect",
    });
    expect(assigned).toEqual([`https://store.example.org/onboarding?chainId=${CHAIN_ID}`]);
  });
});
