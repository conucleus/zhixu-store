// Unit invariants for orthogonal two-layer supplier onboarding: pure 2-state
// on-chain registration via UVPIdentityRegistry.supplierOf (never statusOf),
// federated multi-store CA KYB trust with anti-poisoning PKI semantics,
// stale-store revocation superseding (including same-version <=), single-store
// outage degradation and all-store fail-closed unknown, plus XSS-safe
// onboarding URLs and same-origin postMessage refresh handling.

import { afterEach, describe, expect, it, vi } from "vitest";
import type { Address, Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  ZERO_BYTES32,
  type StoreSupplierKybAttestation,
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
import { StoreReadError, type StoreReadFetcher } from "../../src/store-read/index.js";
import {
  EXPIRES_AT_ISO,
  TEST_ANCHOR_ADDRESS,
  b32,
  makeStoreClient,
  signKybFixture,
  signProfileFixture,
} from "../helpers/fixtures.js";

const CHAIN_ID = 84532;
const REGISTRY_ADDRESS = "0x0000000000000000000000000000000000000101" as Address;
const ACCOUNT = "0x0000000000000000000000000000000000000202" as Address;
const SID = `0x${"ab".repeat(32)}` as Hex;
const CHECK_AS_OF_ISO = "2026-12-01T00:00:00.000Z";

function supplierStore(
  account: Address,
  kybAttestations: readonly StoreSupplierKybAttestation[],
  profile?: StoreSupplierProjection["profile"],
) {
  const projection: StoreSupplierProjection = {
    chainId: CHAIN_ID,
    sid: SID,
    account: account.toLowerCase() as Address,
    onChainStatus: "active",
    ...(profile !== undefined ? { profile } : {}),
    kybAttestations,
  };
  return makeStoreClient({ getSupplier: async () => projection });
}

describe("compliance onboarding Layer 1 (2-state on-chain registration)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("queries only supplierOf (never statusOf) and returns pure 2-state unregistered/registered", async () => {
    const calledFunctions: string[] = [];
    const readerReturning = (value: unknown): IdentityRegistryOnboardingReader => ({
      readContract: async ({ functionName }) => {
        calledFunctions.push(functionName);
        return value;
      },
    });

    expect(
      await getSupplierOnboardingState({
        publicClient: readerReturning(ZERO_BYTES32),
        registryAddress: REGISTRY_ADDRESS,
        account: ACCOUNT,
      }),
    ).toEqual({ account: ACCOUNT, status: "unregistered" });
    expect(calledFunctions).toEqual(["supplierOf"]);

    calledFunctions.length = 0;
    expect(
      await getSupplierOnboardingState({
        publicClient: readerReturning(`0x${SID.slice(2).toUpperCase()}`),
        registryAddress: REGISTRY_ADDRESS,
        account: ACCOUNT,
      }),
    ).toEqual({ account: ACCOUNT, sid: SID, status: "registered" });
    expect(calledFunctions).toEqual(["supplierOf"]);

    await expect(
      getSupplierOnboardingState({
        publicClient: readerReturning(123n),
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

    const profileV1 = await signProfileFixture({
      chainId: CHAIN_ID,
      sid: SID,
      signer: supplierAcct,
      version: 1,
      displayName: "Silk Road Logistics v1",
      visibility: "public",
    });
    const profileV2 = await signProfileFixture({
      chainId: CHAIN_ID,
      sid: SID,
      signer: supplierAcct,
      version: 2,
      displayName: "Silk Road Logistics v2",
      visibility: "public",
    });
    const trustedKyb = await signKybFixture({
      chainId: CHAIN_ID,
      sid: SID,
      signer: trustedCa,
      expiresAt: EXPIRES_AT_ISO,
    });
    const garbageExpiredKyb = await signKybFixture({
      chainId: CHAIN_ID,
      sid: SID,
      signer: garbageCa,
      attestedAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2020-01-02T00:00:00.000Z",
    });
    const garbageForgedKyb = await signKybFixture({
      chainId: CHAIN_ID,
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

    const downStore = makeStoreClient({
      getSupplier: async () => {
        throw new StoreReadError("http", "store read failed with HTTP 503", {
          status: 503,
          retryable: true,
        });
      },
    });

    const result = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      account: supplierAcct.address,
      stores: [
        makeStoreClient({ getSupplier: async () => cnProjection }),
        supplierStore(supplierAcct.address, [], profileV2),
        downStore,
      ],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
    });

    expect(result.status).toBe("trusted");
    expect(result.profile?.displayName).toBe("Silk Road Logistics v2");
    expect(result.profileVerification?.valid).toBe(true);
    expect(result.trustedAttestations.map((a) => a.attestationUid)).toEqual([
      trustedKyb.attestationUid,
    ]);
    expect(result.verifiedAttestations).toHaveLength(3);
    expect(result.reachableStoreCount).toBe(2);
    expect(result.totalStoreCount).toBe(3);
    expect(result.storeErrors).toMatchObject([
      { storeIndex: 2, operation: "getSupplier", code: "http", status: 503 },
    ]);

    const fetcher: StoreReadFetcher = async (url) => {
      if (url.startsWith("https://cn.store.test/")) {
        return { ok: true, status: 200, text: async () => JSON.stringify({ supplier: cnProjection }) };
      }
      if (url.startsWith("https://kz.store.test/")) {
        return { ok: false, status: 404, text: async () => JSON.stringify({ error: "not_found" }) };
      }
      throw new TypeError("network unreachable");
    };

    const viaUrls = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      storeUrls: ["https://cn.store.test", "https://kz.store.test", "https://down.store.test"],
      fetcher,
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
    });
    expect(viaUrls.status).toBe("trusted");
    expect(viaUrls.reachableStoreCount).toBe(2);
    expect(viaUrls.storeErrors).toMatchObject([
      { storeId: "https://down.store.test", code: "transport" },
    ]);
  });

  it("returns untrusted without trusted KYB, supersedes v1 on v2 or same-version signed revocation, and fails closed to unknown when all stores fail", async () => {
    const supplierAcct = privateKeyToAccount(generatePrivateKey());
    const trustedCa = privateKeyToAccount(generatePrivateKey());
    const untrustedCa = privateKeyToAccount(generatePrivateKey());

    const untrustedKyb = await signKybFixture({
      chainId: CHAIN_ID,
      sid: SID,
      signer: untrustedCa,
      expiresAt: EXPIRES_AT_ISO,
    });
    const untrustedResult = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [supplierStore(supplierAcct.address, [untrustedKyb])],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
    });
    expect(untrustedResult.status).toBe("untrusted");
    expect(untrustedResult.trustedAttestations).toEqual([]);

    const kybV1Attested = await signKybFixture({
      chainId: CHAIN_ID,
      sid: SID,
      signer: trustedCa,
      version: 1,
      signedStatus: "attested",
      expiresAt: EXPIRES_AT_ISO,
    });
    const kybV1SameVersionRevoked = await signKybFixture({
      chainId: CHAIN_ID,
      sid: SID,
      signer: trustedCa,
      version: 1,
      signedStatus: "revoked",
      proofHash: b32("56"),
    });
    const sameVersionSuperseded = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [
        supplierStore(supplierAcct.address, [kybV1Attested]),
        supplierStore(supplierAcct.address, [kybV1SameVersionRevoked]),
      ],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
    });
    expect(sameVersionSuperseded.status).toBe("untrusted");
    expect(sameVersionSuperseded.trustedAttestations).toEqual([]);

    const downA = makeStoreClient({
      getSupplier: async () => {
        throw new StoreReadError("timeout", "store A timed out", { retryable: true });
      },
    });
    const downB = makeStoreClient({
      getSupplier: async () => {
        throw new StoreReadError("transport", "store B unreachable", { retryable: true });
      },
    });
    const unknownResult = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [downA, downB],
      trustedCaAddresses: [trustedCa.address],
    });
    expect(unknownResult.status).toBe("unknown");
    expect(unknownResult.reachableStoreCount).toBe(0);
    expect(unknownResult.storeErrors.map((e) => e.code)).toEqual(["timeout", "transport"]);
  });

  it("supersedes v1 on expired v2 revocation, blocks stale-store same-UID resurrection, checks Light-RPC revocation + chainId, and fails closed without asOf", async () => {
    const supplierAcct = privateKeyToAccount(generatePrivateKey());
    const trustedCa = privateKeyToAccount(generatePrivateKey());
    const checkAsOfSec = Math.floor(Date.parse(CHECK_AS_OF_ISO) / 1000);

    const kybV1 = await signKybFixture({
      chainId: CHAIN_ID,
      sid: SID,
      signer: trustedCa,
      version: 1,
      signedStatus: "attested",
      expiresAt: EXPIRES_AT_ISO,
    });
    const kybV2RevokedExpired = await signKybFixture({
      chainId: CHAIN_ID,
      sid: SID,
      signer: trustedCa,
      version: 2,
      signedStatus: "revoked",
      attestedAt: "2026-11-10T00:00:00.000Z",
      expiresAt: "2026-11-15T00:00:00.000Z",
      onChainRevokedAt: String(checkAsOfSec - 1000),
      proofHash: b32("77"),
    });

    const storeV1 = supplierStore(supplierAcct.address, [kybV1]);
    const expiredV2Supersedes = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [storeV1, supplierStore(supplierAcct.address, [kybV2RevokedExpired])],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
    });
    expect(expiredV2Supersedes.status).toBe("untrusted");

    const sameUidRevokedCopy: StoreSupplierKybAttestation = {
      ...kybV1,
      status: "revoked",
      onChainRevokedAt: String(checkAsOfSec - 60),
    };
    const freshSameUidStore = supplierStore(supplierAcct.address, [sameUidRevokedCopy]);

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
    }

    const rpcNotRevoked = await getSupplierKybTrustState({
      chainId: CHAIN_ID,
      sid: SID,
      stores: [freshSameUidStore, storeV1],
      trustedCaAddresses: [trustedCa.address],
      asOf: CHECK_AS_OF_ISO,
      verifyOptions: {
        anchorAddress: TEST_ANCHOR_ADDRESS,
        publicClient: {
          getChainId: async () => CHAIN_ID,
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
        anchorAddress: TEST_ANCHOR_ADDRESS,
        publicClient: {
          getChainId: async () => CHAIN_ID,
          readContract: async () => BigInt(checkAsOfSec - 30),
        },
      },
    });
    expect(rpcRevokedOnChain.status).toBe("untrusted");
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

    vi.stubGlobal("window", {
      open: (url: string) => {
        opened.push(url);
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
    expect(opened).toEqual([`https://store.example.org/onboarding?chainId=${CHAIN_ID}&tab=disclosures`]);

    const dispatch = (origin: string, data: unknown) => {
      for (const listener of listeners) {
        listener({ origin, data } as MessageEvent);
      }
    };

    dispatch("https://evil.example.org", { type: ONBOARDING_REFRESH_MESSAGE_TYPE });
    dispatch("https://store.example.org", { type: "other.message" });
    dispatch("https://store.example.org", ONBOARDING_REFRESH_MESSAGE_TYPE);
    expect(onRefreshSignal).not.toHaveBeenCalled();

    dispatch("https://store.example.org", { type: ONBOARDING_REFRESH_MESSAGE_TYPE, status: "registered" });
    expect(onRefreshSignal).toHaveBeenCalledTimes(1);

    cleanup();
    dispatch("https://store.example.org", { type: ONBOARDING_REFRESH_MESSAGE_TYPE });
    expect(onRefreshSignal).toHaveBeenCalledTimes(1);

    openOnboardingFlow({ storeOrigin: "https://store.example.org", chainId: CHAIN_ID, mode: "redirect" });
    expect(assigned).toEqual([`https://store.example.org/onboarding?chainId=${CHAIN_ID}`]);
  });
});
