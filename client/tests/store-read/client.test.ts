// Store-read HTTP client invariants: `/store/*` query serialization (including
// `registrars` and `attesters`), disclosure header forwarding, empty-filter
// short-circuits and attestation clearing, visibility policy read and signed
// mirror POST, 404 undefined mapping, and typed StoreReadError classification.

import { describe, expect, it } from "vitest";
import type { Hex } from "viem";
import { supplierIdFromUuid } from "@uvp-eth/protocol-bindings";
import {
  StoreReadContractError,
  StoreReadError,
  UVP_DISCLOSURE_REQUEST_HEADER,
  createStoreReadClient,
  encodeDisclosureRequestHeader,
  type SignedVisibilityPolicyRecordWireInput,
  type StoreAdminVisibilityPolicyRecord,
  type StoreDisclosureReceipt,
  type StoreDisclosureRequestToken,
  type StorePlanCatalogEntry,
  type StoreSupplierProjection,
} from "../../src/store-read/index.js";
import { TEST_CHAIN_ID, TEST_STATE_MACHINE, addr, b32, proofAt, provenanceAt } from "../helpers/fixtures.js";

const WALLET = addr("2");
const SUPPLIER_ACCOUNT = addr("3");
const OTHER_REGISTRAR = addr("4");
const ORDER_ID = b32("a");
const PLAN_ID = b32("b");
const OTHER_PLAN_ID = b32("2");
const PLAN_HASH = b32("f");
const STAGE_ID = b32("d");
const TARGET_STAGE_ID = b32("7");
const SUPPLIER_ID = supplierIdFromUuid("99999999-9999-4999-8999-999999999999");
const OTHER_SID = supplierIdFromUuid("11111111-1111-4111-8111-111111111111");
const BASE_URL = "http://store.test:8789";

const SUPPLIER: StoreSupplierProjection = {
  chainId: TEST_CHAIN_ID,
  registryAddress: TEST_STATE_MACHINE,
  sid: SUPPLIER_ID,
  account: SUPPLIER_ACCOUNT,
  onChainStatus: "active",
  registeredAt: provenanceAt(9),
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
      attestationUid: b32("a"),
      version: 1,
      registrarAccount: WALLET,
      registrarName: "Platform Registrar",
      level: "kyb-standard",
      status: "attested",
      attestedAt: "2026-11-26T00:00:00.000Z",
      proofHash: b32("4"),
      signature: `0x${"2".repeat(130)}`,
      createdAt: "2026-11-26T00:00:00.000Z",
    },
  ],
};

const PLAN_CATALOG_ENTRY: StorePlanCatalogEntry = {
  chainId: TEST_CHAIN_ID,
  planId: PLAN_ID,
  stateMachineAddress: TEST_STATE_MACHINE,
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
    descriptorHash: b32("7"),
    registeredBy: WALLET,
    signature: `0x${"1".repeat(130)}`,
    createdAt: "2026-12-01T00:00:00.000Z",
  },
  attestations: [
    {
      attestationUid: b32("8"),
      version: 1,
      descriptorHash: b32("7"),
      descriptorMatchesCurrent: true,
      attesterAccount: SUPPLIER_ACCOUNT,
      attesterName: "Audit Authority",
      level: "kyz-standard",
      status: "attested",
      attestedAt: "2026-12-01T00:00:00.000Z",
      proofHash: b32("9"),
      signature: `0x${"2".repeat(130)}`,
      createdAt: "2026-12-01T00:00:00.000Z",
    },
  ],
};

const VISIBILITY_POLICY_INPUT = {
  chainId: TEST_CHAIN_ID,
  planId: PLAN_ID,
  planHash: PLAN_HASH,
  version: 1,
  rules: [{ viewerStageId: STAGE_ID, targetStageIds: [TARGET_STAGE_ID], requireOnChainCommitment: true }],
  registeredBy: WALLET,
  signature: `0x${"3".repeat(130)}` as Hex,
} satisfies SignedVisibilityPolicyRecordWireInput;

const VISIBILITY_POLICY_RECORD: StoreAdminVisibilityPolicyRecord = {
  ...VISIBILITY_POLICY_INPUT,
  rulesJson: JSON.stringify(VISIBILITY_POLICY_INPUT.rules),
  createdAt: "2026-12-01T00:00:00.000Z",
};

const DISCLOSURE_TOKEN: StoreDisclosureRequestToken = {
  chainId: TEST_CHAIN_ID,
  viewer: WALLET,
  targetSid: SUPPLIER_ID,
  planId: PLAN_ID,
  orderId: ORDER_ID,
  scope: "profile",
  purpose: "order_execution",
  nonce: b32("9"),
  issuedAt: 1_764_000_000,
  expiresAt: 1_764_000_300,
  signature: `0x${"ab".repeat(65)}` as Hex,
};

const DISCLOSURE_RECEIPT: StoreDisclosureReceipt = {
  receiptId: b32("e"),
  chainId: TEST_CHAIN_ID,
  viewerAccount: WALLET,
  viewerSid: b32("1"),
  targetSid: SUPPLIER_ID,
  planId: PLAN_ID,
  orderId: ORDER_ID,
  scope: "profile",
  purpose: "order_execution",
  disclosedSids: [SUPPLIER_ID],
  disclosedHash: b32("f"),
  salt: b32("8"),
  nonce: b32("9"),
  issuedAt: 1_764_000_000,
  expiresAt: 1_764_000_300,
  viewerSignature: `0x${"ab".repeat(65)}` as Hex,
  anchorer: WALLET,
  createdAt: "2026-11-26T00:00:00.000Z",
};

function clientReturning(status: number, body: unknown) {
  return createStoreReadClient({
    baseUrl: BASE_URL,
    fetcher: async () => ({
      ok: status >= 200 && status < 300,
      status,
      text: async () => JSON.stringify(body),
    }),
  });
}

describe("store read client", () => {
  it("lists and fetches suppliers and disclosure receipts via /store/* with registrars CSV, empty-filter handling, and disclosure headers", async () => {
    const encoded = encodeDisclosureRequestHeader(DISCLOSURE_TOKEN);
    const encodedSid = "sid/with spaces#1";
    const captured: Array<{ url: URL; headers: Readonly<Record<string, string>> }> = [];

    const client = createStoreReadClient({
      baseUrl: BASE_URL,
      fetcher: async (url, init) => {
        const parsed = new URL(url);
        captured.push({ url: parsed, headers: init.headers });
        if (parsed.pathname === "/store/suppliers") {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ suppliers: [SUPPLIER], disclosureReceipt: DISCLOSURE_RECEIPT }),
          };
        }
        if (
          parsed.pathname === `/store/suppliers/${encodeURIComponent(SUPPLIER_ID)}` ||
          parsed.pathname === `/store/suppliers/${encodeURIComponent(encodedSid)}`
        ) {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ supplier: SUPPLIER, disclosureReceipt: DISCLOSURE_RECEIPT }),
          };
        }
        if (parsed.pathname === `/store/suppliers/${encodeURIComponent(SUPPLIER_ID)}/disclosure-receipts`) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ receipts: [DISCLOSURE_RECEIPT] }) };
        }
        return { ok: false, status: 404, text: async () => JSON.stringify({ error: "store_resource_not_found" }) };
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
      client.listSuppliersWithReceipt({ planId: PLAN_ID, orderId: ORDER_ID, disclosureRequest: DISCLOSURE_TOKEN }),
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
      client.getSupplierWithReceipt(SUPPLIER_ID, { planId: PLAN_ID, orderId: ORDER_ID, disclosureRequest: encoded }),
    ).resolves.toEqual({ supplier: SUPPLIER, disclosureReceipt: DISCLOSURE_RECEIPT });
    await expect(client.getSupplier(OTHER_SID)).resolves.toBeUndefined();
    await expect(
      client.listDisclosureReceipts(SUPPLIER_ID, { disclosureRequest: DISCLOSURE_TOKEN, limit: 10, minBlock: 12n }),
    ).resolves.toEqual([DISCLOSURE_RECEIPT]);

    expect(captured[0]?.url.searchParams.get("sids")).toBe(`${SUPPLIER_ID},${OTHER_SID}`);
    expect(captured[0]?.url.searchParams.has("category")).toBe(false);
    expect(captured[0]?.url.searchParams.get("registrars")).toBe(`${WALLET},${OTHER_REGISTRAR}`);
    expect(captured[0]?.url.searchParams.get("minBlock")).toBe("10");
    expect(captured[0]?.headers[UVP_DISCLOSURE_REQUEST_HEADER]).toBe(encoded);
    expect(captured[2]?.url.pathname).toBe(`/store/suppliers/${encodeURIComponent(encodedSid)}`);
    expect(captured[5]?.url.searchParams.get("limit")).toBe("10");

    const countBeforeShortCircuit = captured.length;
    await expect(client.listSuppliers({ sids: [] })).resolves.toEqual([]);
    await expect(client.listSuppliers({ sids: [" ", "\t"] })).resolves.toEqual([]);
    await expect(client.listSuppliersWithReceipt({ sids: [] })).resolves.toEqual({ suppliers: [] });
    expect(captured).toHaveLength(countBeforeShortCircuit);

    expect(await client.listSuppliers({ registrars: [] })).toEqual([{ ...SUPPLIER, kybAttestations: [] }]);
    expect(captured[countBeforeShortCircuit]?.url.searchParams.has("registrars")).toBe(false);
    expect(await client.getSupplier(SUPPLIER_ID, { registrars: [" "] })).toEqual({
      ...SUPPLIER,
      kybAttestations: [],
    });
  });

  it("lists and fetches catalog plans and reads/mirrors visibility policies via /store/*", async () => {
    const captured: Array<{ url: URL; method: string; headers: Readonly<Record<string, string>>; body: string | undefined }> = [];
    const client = createStoreReadClient({
      baseUrl: BASE_URL,
      fetcher: async (url, init) => {
        const parsed = new URL(url);
        captured.push({ url: parsed, method: init.method, headers: init.headers, body: init.body });
        if (init.method === "GET" && parsed.pathname === "/store/plans") {
          return { ok: true, status: 200, text: async () => JSON.stringify({ plans: [PLAN_CATALOG_ENTRY] }) };
        }
        if (init.method === "GET" && parsed.pathname === `/store/plans/${encodeURIComponent(PLAN_ID)}`) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ plan: PLAN_CATALOG_ENTRY }) };
        }
        if (init.method === "GET" && parsed.pathname === `/store/plans/${encodeURIComponent(PLAN_ID)}/visibility-policy`) {
          return { ok: true, status: 200, text: async () => JSON.stringify({ policy: VISIBILITY_POLICY_RECORD }) };
        }
        if (init.method === "POST" && parsed.pathname === "/store/visibility-policies") {
          return { ok: true, status: 201, text: async () => JSON.stringify({ record: VISIBILITY_POLICY_RECORD }) };
        }
        return { ok: false, status: 404, text: async () => JSON.stringify({ error: "plan_not_found" }) };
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
    await expect(client.getPlan(PLAN_ID, { attesters: [SUPPLIER_ACCOUNT], minBlock: 10n })).resolves.toEqual(
      PLAN_CATALOG_ENTRY,
    );
    await expect(client.getPlan(OTHER_PLAN_ID)).resolves.toBeUndefined();
    await expect(client.getVisibilityPolicy(PLAN_ID, { minBlock: 15n })).resolves.toEqual(
      VISIBILITY_POLICY_RECORD,
    );
    await expect(client.getVisibilityPolicy(OTHER_PLAN_ID)).resolves.toBeUndefined();
    await expect(client.mirrorVisibilityPolicy(VISIBILITY_POLICY_INPUT)).resolves.toEqual(
      VISIBILITY_POLICY_RECORD,
    );

    const mirrorReq = captured[5];
    expect(mirrorReq?.method).toBe("POST");
    expect(mirrorReq?.url.pathname).toBe("/store/visibility-policies");
    expect(mirrorReq?.headers["content-type"]).toBe("application/json");
    expect(mirrorReq?.headers["authorization"]).toBeUndefined();
    expect(JSON.parse(mirrorReq?.body ?? "{}")).toEqual(VISIBILITY_POLICY_INPUT);

    const countBeforeShortCircuit = captured.length;
    await expect(client.listPlans({ planIds: [] })).resolves.toEqual([]);
    await expect(client.listPlans({ publishers: [" "] })).resolves.toEqual([]);
    await expect(client.listPlans({ attesters: [], attestedOnly: true })).resolves.toEqual([]);
    expect(captured).toHaveLength(countBeforeShortCircuit);

    expect(await client.listPlans({ attesters: [] })).toEqual([{ ...PLAN_CATALOG_ENTRY, attestations: [] }]);
    expect(await client.getPlan(PLAN_ID, { attesters: [] })).toEqual({ ...PLAN_CATALOG_ENTRY, attestations: [] });
  });

  it("maps HTTP auth/409/422/503/wire-mismatch/invalid-config errors to typed StoreReadError", async () => {
    await expect(
      clientReturning(403, { error: "onchain_disclosure_commitment_required" }).getSupplier(
        SUPPLIER_ID,
        { planId: PLAN_ID, orderId: ORDER_ID, disclosureRequest: DISCLOSURE_TOKEN },
      ),
    ).rejects.toMatchObject({
      name: "StoreReadError",
      code: "http",
      status: 403,
      serverErrorCode: "onchain_disclosure_commitment_required",
      retryable: false,
    });

    await expect(
      clientReturning(409, { error: "registry_entry_conflict" }).mirrorVisibilityPolicy(
        VISIBILITY_POLICY_INPUT,
      ),
    ).rejects.toMatchObject({
      code: "http",
      status: 409,
      serverErrorCode: "registry_entry_conflict",
      retryable: false,
    });

    await expect(
      clientReturning(422, {
        error: "plan_not_watched",
        planId: OTHER_PLAN_ID,
        watchedPlanIds: [PLAN_ID],
      }).getPlan(OTHER_PLAN_ID),
    ).rejects.toMatchObject({
      code: "plan_not_watched",
      status: 422,
      planId: OTHER_PLAN_ID,
      watchedPlanIds: [PLAN_ID],
      retryable: false,
    });

    await expect(
      clientReturning(503, {
        error: "chain_projection_behind_min_block",
        scannedThroughBlock: "99",
        requiredBlock: "120",
      }).listSuppliers({ minBlock: 120n }),
    ).rejects.toMatchObject({
      code: "behind_min_block",
      status: 503,
      scannedThroughBlock: "99",
      requiredBlock: "120",
      retryable: true,
    });

    const malformedError = await clientReturning(200, { policy: { version: 0 } })
      .getVisibilityPolicy(PLAN_ID)
      .catch((error: unknown) => error);
    expect(malformedError).toBeInstanceOf(StoreReadError);
    expect((malformedError as StoreReadError).code).toBe("invalid_response");
    expect((malformedError as StoreReadError).cause).toBeInstanceOf(StoreReadContractError);

    expect(() => createStoreReadClient({ baseUrl: "ftp://store.test" })).toThrow(StoreReadError);
  });
});
