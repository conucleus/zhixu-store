// Store-read HTTP client invariants: `/store/*` query serialization (including
// `registrars` and `attesters`), disclosure header encoding/forwarding,
// empty-filter short-circuits and attestation clearing, visibility policy read
// and signed mirror POST, 404 undefined mapping, typed StoreReadError
// classification, and fail-closed missing client. Fake fetcher only — no network.

import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { supplierIdFromUuid } from "@uvp-eth/protocol-bindings";
import {
  StoreReadContractError,
  StoreReadError,
  UVP_DISCLOSURE_REQUEST_HEADER,
  createMissingStoreReadClient,
  createStoreReadClient,
  encodeDisclosureRequestHeader,
  type ChainProvenance,
  type SignedVisibilityPolicyRecordWireInput,
  type StoreAdminVisibilityPolicyRecord,
  type StoreDisclosureReceipt,
  type StoreDisclosureRequestToken,
  type StorePlanCatalogEntry,
  type StoreSupplierProjection,
} from "../../src/store-read/index.js";

const address = (digit: string): Address => `0x${digit.repeat(40)}` as Address;
const bytes32 = (digit: string): Hex => `0x${digit.repeat(64)}` as Hex;

function decodeBase64UrlUtf8(value: string): string {
  const padded = value
    .replace(/-/g, "+")
    .replace(/_/g, "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

const CHAIN_ID = 31337;
const STATE_MACHINE = address("1");
const WALLET = address("2");
const SUPPLIER_ACCOUNT = address("3");
const OTHER_REGISTRAR = address("4");
const ORDER_ID = bytes32("a");
const PLAN_ID = bytes32("b");
const OTHER_PLAN_ID = bytes32("2");
const PLAN_HASH = bytes32("f");
const HOOK_ID = bytes32("c");
const STAGE_ID = bytes32("d");
const TARGET_STAGE_ID = bytes32("7");
const TX_HASH = bytes32("e");
const SUPPLIER_ID = supplierIdFromUuid("99999999-9999-4999-8999-999999999999");
const OTHER_SID = supplierIdFromUuid("11111111-1111-4111-8111-111111111111");
const BASE_URL = "http://store.test:8789";

function provenanceAt(blockNumber: number): ChainProvenance {
  return {
    chainId: CHAIN_ID,
    contractAddress: STATE_MACHINE,
    blockNumber: String(blockNumber),
    transactionHash: TX_HASH,
    logIndex: 0,
  };
}

function proofAt(blockNumber: number) {
  return {
    ...provenanceAt(blockNumber),
    eventId: `event-${blockNumber.toString()}`,
    eventName: "HookReady",
    args: { hookId: HOOK_ID },
  };
}

const SUPPLIER: StoreSupplierProjection = {
  chainId: CHAIN_ID,
  registryAddress: STATE_MACHINE,
  sid: SUPPLIER_ID,
  account: SUPPLIER_ACCOUNT,
  onChainStatus: "active",
  registeredAt: provenanceAt(9),
  updatedAt: provenanceAt(10),
  profile: {
    version: 1,
    entityType: "organization",
    visibility: "public",
    displayName: "Acme Logistics",
    regions: ["cn-east"],
    categories: ["logistics"],
    capabilities: ["shipping.dispatch"],
    registeredBy: SUPPLIER_ACCOUNT,
    signature: `0x${"1".repeat(130)}`,
    createdAt: "2026-11-26T00:00:00.000Z",
  },
  kybAttestations: [
    {
      attestationUid: bytes32("a"),
      version: 1,
      registrarAccount: WALLET,
      registrarName: "Platform Registrar",
      level: "kyb-standard",
      status: "attested",
      attestedAt: "2026-11-26T00:00:00.000Z",
      proofHash: bytes32("4"),
      signature: `0x${"2".repeat(130)}`,
      createdAt: "2026-11-26T00:00:00.000Z",
    },
  ],
};

const PLAN_CATALOG_ENTRY: StorePlanCatalogEntry = {
  chainId: CHAIN_ID,
  planId: PLAN_ID,
  stateMachineAddress: STATE_MACHINE,
  planHash: PLAN_HASH,
  hookCount: "1",
  publisher: WALLET,
  selectorBindings: [],
  signalCapabilities: [],
  supplierBindings: [{ stageId: STAGE_ID, supplierId: SUPPLIER_ID, kind: "default" }],
  registeredAt: provenanceAt(8),
  updatedAt: provenanceAt(8),
  proof: proofAt(8),
  descriptor: {
    version: 1,
    displayName: "Standard Fulfillment Plan",
    regions: ["cn-east"],
    categories: ["logistics"],
    capabilities: ["shipping.dispatch"],
    descriptorUri: "ipfs://descriptor-v1",
    descriptorHash: bytes32("7"),
    registeredBy: WALLET,
    signature: `0x${"1".repeat(130)}`,
    createdAt: "2026-12-01T00:00:00.000Z",
  },
  attestations: [
    {
      attestationUid: bytes32("8"),
      version: 1,
      descriptorHash: bytes32("7"),
      descriptorMatchesCurrent: true,
      attesterAccount: SUPPLIER_ACCOUNT,
      attesterName: "Audit Authority",
      level: "kyz-standard",
      status: "attested",
      attestedAt: "2026-12-01T00:00:00.000Z",
      proofHash: bytes32("9"),
      signature: `0x${"2".repeat(130)}`,
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ],
};

const VISIBILITY_POLICY_INPUT: SignedVisibilityPolicyRecordWireInput = {
  chainId: CHAIN_ID,
  planId: PLAN_ID,
  planHash: PLAN_HASH,
  version: 1,
  rules: [
    {
      viewerStageId: STAGE_ID,
      targetStageIds: [TARGET_STAGE_ID],
      requireOnChainCommitment: true,
    },
  ],
  registeredBy: WALLET,
  signature: `0x${"3".repeat(130)}`,
};

const VISIBILITY_POLICY_RECORD: StoreAdminVisibilityPolicyRecord = {
  chainId: CHAIN_ID,
  planId: PLAN_ID,
  planHash: PLAN_HASH,
  version: 1,
  rules: [
    {
      viewerStageId: STAGE_ID,
      targetStageIds: [TARGET_STAGE_ID],
      requireOnChainCommitment: true,
    },
  ],
  rulesJson: JSON.stringify([
    {
      viewerStageId: STAGE_ID,
      targetStageIds: [TARGET_STAGE_ID],
      requireOnChainCommitment: true,
    },
  ]),
  registeredBy: WALLET,
  signature: `0x${"3".repeat(130)}`,
  createdAt: "2026-12-01T00:00:00.000Z",
};

const DISCLOSURE_TOKEN: StoreDisclosureRequestToken = {
  chainId: CHAIN_ID,
  viewer: WALLET,
  targetSid: SUPPLIER_ID,
  planId: PLAN_ID,
  orderId: ORDER_ID,
  scope: "profile",
  purpose: "order_execution",
  nonce: bytes32("9"),
  issuedAt: 1_764_000_000,
  expiresAt: 1_764_000_300,
  signature: `0x${"ab".repeat(65)}` as Hex,
};

const DISCLOSURE_RECEIPT: StoreDisclosureReceipt = {
  receiptId: bytes32("e"),
  chainId: CHAIN_ID,
  viewerAccount: WALLET,
  viewerSid: bytes32("1"),
  targetSid: SUPPLIER_ID,
  planId: PLAN_ID,
  orderId: ORDER_ID,
  scope: "profile",
  purpose: "order_execution",
  disclosedSids: [SUPPLIER_ID],
  disclosedHash: bytes32("f"),
  salt: bytes32("8"),
  nonce: bytes32("9"),
  issuedAt: 1_764_000_000,
  expiresAt: 1_764_000_300,
  viewerSignature: `0x${"ab".repeat(65)}` as Hex,
  anchorer: WALLET,
  createdAt: "2026-11-26T00:00:00.000Z",
};

describe("store read client", () => {
  it("lists and fetches suppliers and disclosure receipts via /store/* with registrars CSV, empty-filter handling, and disclosure headers", async () => {
    const encoded = encodeDisclosureRequestHeader(DISCLOSURE_TOKEN);
    expect(encoded).not.toMatch(/[+/=]/u);
    expect(JSON.parse(decodeBase64UrlUtf8(encoded))).toEqual(DISCLOSURE_TOKEN);

    const encodedSid = "sid/with spaces#1";
    const captured: Array<{
      url: URL;
      method: string;
      headers: Readonly<Record<string, string>>;
    }> = [];
    const client = createStoreReadClient({
      baseUrl: BASE_URL,
      fetcher: async (url, init) => {
        const parsed = new URL(url);
        captured.push({ url: parsed, method: init.method, headers: init.headers });
        if (parsed.pathname === "/store/suppliers") {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({ suppliers: [SUPPLIER], disclosureReceipt: DISCLOSURE_RECEIPT }),
          };
        }
        if (
          parsed.pathname === `/store/suppliers/${encodeURIComponent(SUPPLIER_ID)}` ||
          parsed.pathname === `/store/suppliers/${encodeURIComponent(encodedSid)}`
        ) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({ supplier: SUPPLIER, disclosureReceipt: DISCLOSURE_RECEIPT }),
          };
        }
        if (
          parsed.pathname ===
          `/store/suppliers/${encodeURIComponent(SUPPLIER_ID)}/disclosure-receipts`
        ) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ receipts: [DISCLOSURE_RECEIPT] }),
          };
        }
        return {
          ok: false,
          status: 404,
          text: async () => JSON.stringify({ error: "store_resource_not_found" }),
        };
      },
    });

    await expect(
      client.listSuppliers({
        sids: [SUPPLIER_ID, " ", OTHER_SID],
        region: "cn-east",
        category: "",
        capability: "shipping.dispatch",
        registrars: [WALLET, " ", OTHER_REGISTRAR],
        activeOnly: true,
        planId: PLAN_ID,
        orderId: ORDER_ID,
        minBlock: 10n,
        disclosureRequest: DISCLOSURE_TOKEN,
      }),
    ).resolves.toEqual([SUPPLIER]);
    await expect(
      client.listSuppliersWithReceipt({
        planId: PLAN_ID,
        orderId: ORDER_ID,
        disclosureRequest: DISCLOSURE_TOKEN,
      }),
    ).resolves.toEqual({ suppliers: [SUPPLIER], disclosureReceipt: DISCLOSURE_RECEIPT });
    await expect(
      client.getSupplier(encodedSid, {
        registrars: [WALLET],
        planId: PLAN_ID,
        orderId: ORDER_ID,
        minBlock: 10n,
        disclosureRequest: encoded,
      }),
    ).resolves.toEqual(SUPPLIER);
    await expect(
      client.getSupplierWithReceipt(SUPPLIER_ID, {
        planId: PLAN_ID,
        orderId: ORDER_ID,
        disclosureRequest: encoded,
      }),
    ).resolves.toEqual({ supplier: SUPPLIER, disclosureReceipt: DISCLOSURE_RECEIPT });
    await expect(client.getSupplier(OTHER_SID)).resolves.toBeUndefined();
    await expect(
      client.listDisclosureReceipts(SUPPLIER_ID, {
        disclosureRequest: DISCLOSURE_TOKEN,
        limit: 10,
        minBlock: 12n,
      }),
    ).resolves.toEqual([DISCLOSURE_RECEIPT]);

    expect(captured[0]?.url.pathname).toBe("/store/suppliers");
    expect(captured[0]?.url.searchParams.get("sids")).toBe(`${SUPPLIER_ID},${OTHER_SID}`);
    expect(captured[0]?.url.searchParams.get("region")).toBe("cn-east");
    expect(captured[0]?.url.searchParams.has("category")).toBe(false);
    expect(captured[0]?.url.searchParams.get("capability")).toBe("shipping.dispatch");
    expect(captured[0]?.url.searchParams.get("registrars")).toBe(`${WALLET},${OTHER_REGISTRAR}`);
    expect(captured[0]?.url.searchParams.get("activeOnly")).toBe("true");
    expect(captured[0]?.url.searchParams.get("planId")).toBe(PLAN_ID);
    expect(captured[0]?.url.searchParams.get("orderId")).toBe(ORDER_ID);
    expect(captured[0]?.url.searchParams.get("minBlock")).toBe("10");
    expect(captured[0]?.headers[UVP_DISCLOSURE_REQUEST_HEADER]).toBe(encoded);

    expect(captured[2]?.url.pathname).toBe(`/store/suppliers/${encodeURIComponent(encodedSid)}`);
    expect(captured[2]?.url.searchParams.get("registrars")).toBe(WALLET);
    expect(captured[2]?.headers[UVP_DISCLOSURE_REQUEST_HEADER]).toBe(encoded);

    expect(captured[5]?.url.pathname).toBe(
      `/store/suppliers/${encodeURIComponent(SUPPLIER_ID)}/disclosure-receipts`,
    );
    expect(captured[5]?.url.searchParams.get("limit")).toBe("10");
    expect(captured[5]?.url.searchParams.get("minBlock")).toBe("12");
    expect(captured[5]?.headers[UVP_DISCLOSURE_REQUEST_HEADER]).toBe(encoded);

    const countBeforeShortCircuit = captured.length;
    await expect(client.listSuppliers({ sids: [] })).resolves.toEqual([]);
    await expect(client.listSuppliers({ sids: [" ", "\t"] })).resolves.toEqual([]);
    await expect(client.listSuppliersWithReceipt({ sids: [] })).resolves.toEqual({ suppliers: [] });
    expect(captured).toHaveLength(countBeforeShortCircuit);

    const suppliersWithEmptyRegistrars = await client.listSuppliers({ registrars: [] });
    expect(suppliersWithEmptyRegistrars).toEqual([{ ...SUPPLIER, kybAttestations: [] }]);
    expect(captured[countBeforeShortCircuit]?.url.searchParams.has("registrars")).toBe(false);

    const supplierWithEmptyRegistrars = await client.getSupplier(SUPPLIER_ID, {
      registrars: [" "],
    });
    expect(supplierWithEmptyRegistrars).toEqual({ ...SUPPLIER, kybAttestations: [] });
    expect(captured[countBeforeShortCircuit + 1]?.url.searchParams.has("registrars")).toBe(false);
  });

  it("lists and fetches catalog plans and reads/mirrors visibility policies via /store/*", async () => {
    const captured: Array<{
      url: URL;
      method: string;
      headers: Readonly<Record<string, string>>;
      body: string | undefined;
    }> = [];
    const client = createStoreReadClient({
      baseUrl: BASE_URL,
      fetcher: async (url, init) => {
        const parsed = new URL(url);
        captured.push({
          url: parsed,
          method: init.method,
          headers: init.headers,
          body: init.body,
        });
        if (init.method === "GET" && parsed.pathname === "/store/plans") {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ plans: [PLAN_CATALOG_ENTRY] }),
          };
        }
        if (
          init.method === "GET" &&
          parsed.pathname === `/store/plans/${encodeURIComponent(PLAN_ID)}`
        ) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ plan: PLAN_CATALOG_ENTRY }),
          };
        }
        if (
          init.method === "GET" &&
          parsed.pathname === `/store/plans/${encodeURIComponent(PLAN_ID)}/visibility-policy`
        ) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ policy: VISIBILITY_POLICY_RECORD }),
          };
        }
        if (init.method === "POST" && parsed.pathname === "/store/visibility-policies") {
          return {
            ok: true,
            status: 201,
            text: async () => JSON.stringify({ record: VISIBILITY_POLICY_RECORD }),
          };
        }
        return {
          ok: false,
          status: 404,
          text: async () => JSON.stringify({ error: "plan_not_found" }),
        };
      },
    });

    await expect(
      client.listPlans({
        planIds: [PLAN_ID, " ", OTHER_PLAN_ID],
        publishers: [WALLET],
        region: "cn-east",
        category: "logistics",
        capability: "shipping.dispatch",
        attesters: [SUPPLIER_ACCOUNT],
        attestedOnly: true,
        asOf: "2026-12-01T12:00:00.000Z",
        minBlock: 10n,
      }),
    ).resolves.toEqual([PLAN_CATALOG_ENTRY]);
    await expect(
      client.getPlan(PLAN_ID, {
        attesters: [SUPPLIER_ACCOUNT],
        asOf: "2026-12-01T12:00:00.000Z",
        minBlock: 10n,
      }),
    ).resolves.toEqual(PLAN_CATALOG_ENTRY);
    await expect(client.getPlan(OTHER_PLAN_ID)).resolves.toBeUndefined();
    await expect(
      client.getVisibilityPolicy(PLAN_ID, { minBlock: 15n }),
    ).resolves.toEqual(VISIBILITY_POLICY_RECORD);
    await expect(client.getVisibilityPolicy(OTHER_PLAN_ID)).resolves.toBeUndefined();
    await expect(
      client.mirrorVisibilityPolicy(VISIBILITY_POLICY_INPUT),
    ).resolves.toEqual(VISIBILITY_POLICY_RECORD);

    expect(captured[0]?.url.pathname).toBe("/store/plans");
    expect(captured[0]?.url.searchParams.get("planIds")).toBe(`${PLAN_ID},${OTHER_PLAN_ID}`);
    expect(captured[0]?.url.searchParams.get("publishers")).toBe(WALLET);
    expect(captured[0]?.url.searchParams.get("region")).toBe("cn-east");
    expect(captured[0]?.url.searchParams.get("category")).toBe("logistics");
    expect(captured[0]?.url.searchParams.get("capability")).toBe("shipping.dispatch");
    expect(captured[0]?.url.searchParams.get("attesters")).toBe(SUPPLIER_ACCOUNT);
    expect(captured[0]?.url.searchParams.get("attestedOnly")).toBe("true");
    expect(captured[0]?.url.searchParams.get("asOf")).toBe("2026-12-01T12:00:00.000Z");
    expect(captured[0]?.url.searchParams.get("minBlock")).toBe("10");

    expect(captured[1]?.url.pathname).toBe(`/store/plans/${encodeURIComponent(PLAN_ID)}`);
    expect(captured[1]?.url.searchParams.get("attesters")).toBe(SUPPLIER_ACCOUNT);
    expect(captured[1]?.url.searchParams.get("asOf")).toBe("2026-12-01T12:00:00.000Z");
    expect(captured[1]?.url.searchParams.get("minBlock")).toBe("10");

    expect(captured[3]?.method).toBe("GET");
    expect(captured[3]?.url.pathname).toBe(
      `/store/plans/${encodeURIComponent(PLAN_ID)}/visibility-policy`,
    );
    expect(captured[3]?.url.searchParams.get("minBlock")).toBe("15");

    const mirrorReq = captured[5];
    expect(mirrorReq?.method).toBe("POST");
    expect(mirrorReq?.url.pathname).toBe("/store/visibility-policies");
    expect(mirrorReq?.headers["content-type"]).toBe("application/json");
    expect(mirrorReq?.headers["authorization"]).toBeUndefined();
    expect(mirrorReq?.headers["x-zhixu-admin-token"]).toBeUndefined();
    expect(JSON.parse(mirrorReq?.body ?? "{}")).toEqual(VISIBILITY_POLICY_INPUT);

    const countBeforeShortCircuit = captured.length;
    await expect(client.listPlans({ planIds: [] })).resolves.toEqual([]);
    await expect(client.listPlans({ publishers: [" "] })).resolves.toEqual([]);
    await expect(client.listPlans({ attesters: [], attestedOnly: true })).resolves.toEqual([]);
    expect(captured).toHaveLength(countBeforeShortCircuit);

    const plansWithEmptyAttesters = await client.listPlans({ attesters: [] });
    expect(plansWithEmptyAttesters).toEqual([{ ...PLAN_CATALOG_ENTRY, attestations: [] }]);
    expect(captured[countBeforeShortCircuit]?.url.searchParams.has("attesters")).toBe(false);

    const planWithEmptyAttesters = await client.getPlan(PLAN_ID, { attesters: [] });
    expect(planWithEmptyAttesters).toEqual({ ...PLAN_CATALOG_ENTRY, attestations: [] });
    expect(captured[countBeforeShortCircuit + 1]?.url.searchParams.has("attesters")).toBe(false);
  });

  it("maps HTTP auth/422/503/mirror/wire-mismatch errors to typed StoreReadError and fails closed on missing client", async () => {
    const authClient = createStoreReadClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ error: "onchain_disclosure_commitment_required" }),
      }),
    });
    await expect(
      authClient.getSupplier(SUPPLIER_ID, {
        planId: PLAN_ID,
        orderId: ORDER_ID,
        disclosureRequest: DISCLOSURE_TOKEN,
      }),
    ).rejects.toMatchObject({
      name: "StoreReadError",
      code: "http",
      status: 403,
      serverErrorCode: "onchain_disclosure_commitment_required",
      retryable: false,
    });

    const mirrorRejectedClient = createStoreReadClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: false,
        status: 409,
        text: async () => JSON.stringify({ error: "registry_entry_conflict" }),
      }),
    });
    await expect(
      mirrorRejectedClient.mirrorVisibilityPolicy(VISIBILITY_POLICY_INPUT),
    ).rejects.toMatchObject({
      name: "StoreReadError",
      code: "http",
      status: 409,
      serverErrorCode: "registry_entry_conflict",
      retryable: false,
    });

    const unwatchedClient = createStoreReadClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: false,
        status: 422,
        text: async () =>
          JSON.stringify({
            error: "plan_not_watched",
            planId: OTHER_PLAN_ID,
            watchedPlanIds: [PLAN_ID],
          }),
      }),
    });
    await expect(unwatchedClient.getPlan(OTHER_PLAN_ID)).rejects.toMatchObject({
      name: "StoreReadError",
      code: "plan_not_watched",
      status: 422,
      serverErrorCode: "plan_not_watched",
      planId: OTHER_PLAN_ID,
      watchedPlanIds: [PLAN_ID],
      retryable: false,
    });

    const behindClient = createStoreReadClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: false,
        status: 503,
        text: async () =>
          JSON.stringify({
            error: "chain_projection_behind_min_block",
            scannedThroughBlock: "99",
            requiredBlock: "120",
          }),
      }),
    });
    await expect(behindClient.listSuppliers({ minBlock: 120n })).rejects.toMatchObject({
      name: "StoreReadError",
      code: "behind_min_block",
      status: 503,
      serverErrorCode: "chain_projection_behind_min_block",
      scannedThroughBlock: "99",
      requiredBlock: "120",
      retryable: true,
    });

    const malformedPolicyClient = createStoreReadClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ policy: { version: 0 } }),
      }),
    });
    const malformedError = await malformedPolicyClient
      .getVisibilityPolicy(PLAN_ID)
      .catch((error: unknown) => error);
    expect(malformedError).toBeInstanceOf(StoreReadError);
    expect((malformedError as StoreReadError).code).toBe("invalid_response");
    expect((malformedError as StoreReadError).cause).toBeInstanceOf(StoreReadContractError);

    let configError: unknown;
    try {
      createStoreReadClient({ baseUrl: "ftp://store.test" });
    } catch (error) {
      configError = error;
    }
    expect(configError).toBeInstanceOf(StoreReadError);
    expect((configError as StoreReadError).code).toBe("invalid_config");

    const missingClient = createMissingStoreReadClient();
    for (const call of [
      () => missingClient.listSuppliers(),
      () => missingClient.listSuppliersWithReceipt(),
      () => missingClient.getSupplier(SUPPLIER_ID),
      () => missingClient.getSupplierWithReceipt(SUPPLIER_ID),
      () => missingClient.listDisclosureReceipts(SUPPLIER_ID, { disclosureRequest: DISCLOSURE_TOKEN }),
      () => missingClient.listPlans(),
      () => missingClient.getPlan(PLAN_ID),
      () => missingClient.getVisibilityPolicy(PLAN_ID),
      () => missingClient.mirrorVisibilityPolicy(VISIBILITY_POLICY_INPUT),
    ]) {
      const err = await call().catch((error: unknown) => error);
      expect(err).toBeInstanceOf(StoreReadError);
      expect(err).toMatchObject({
        name: "StoreReadError",
        code: "invalid_config",
        retryable: false,
      });
      expect((err as StoreReadError).message).toContain("ZHIXU_STORE_READ_URL is not configured");
    }
  });
});
