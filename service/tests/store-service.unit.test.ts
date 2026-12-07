// Unit tests for @zhixu-store/service pure DB-free helpers: fail-closed env
// config validation, admin token auth, narrow revocation batching, anchorer
// fail-fast validation, and black-box @uvp-eth/store-conformance wiring.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, it } from "vitest";
import {
  ChainReadError,
  type ChainComplianceRevocationsQuery,
  type ChainReadClient,
} from "@uvp-eth/uvp-client/chain-read";
import {
  ConfigError,
  createConcurrencyGate,
  createSlidingWindowRateLimiter,
  noopLogger,
  type Address,
  type Hex,
} from "@uvp-eth/service-runtime";
import { runStoreConformanceSuite } from "@uvp-eth/store-conformance";
import {
  UVP_DISCLOSURE_REQUEST_HEADER,
  ZERO_ADDRESS,
  ZERO_BYTES32,
  buildSupplierProfileRecordTypedData,
  computeZhixuAttestationUid,
  type StorePlansResponse,
} from "@uvp-eth/store-spec";
import type {
  PostgresZhixuRegistryStore,
  SupplierProfileRecord,
  VisibilityPolicyRecord,
  ZhixuAttestationRecord,
} from "@zhixu-store/registry";
import {
  DEFAULT_STORE_SERVICE_PORT,
  RegistryAttestationLimitExceededError,
  authorizeAdminRequest,
  createStoreApiRouter,
  createViemDisclosureAnchorClient,
  hashAdminToken,
  loadAnchorKeeperConfig,
  loadStoreServiceConfigFromEnv,
  runDisclosureAnchorBatch,
  startStoreApiServer,
} from "../src/index.js";
import {
  attestationRevocationKey,
  lookupAttestationRevocations,
  mapWithConcurrency,
  parseOptionalAddressListQuery,
  parseOptionalBytes32ListQuery,
  queryBatchesWithBisect,
} from "../src/route-context.js";

const REGISTRY_ADDR = "0x0000000000000000000000000000000000000101" as Address;
const ANCHOR_ADDR = "0x0000000000000000000000000000000000000105" as Address;
const REVOKER_A = "0x0000000000000000000000000000000000000201" as Address;
const REVOKER_B = "0x00000000000000000000000000000202" as Address;

const b32 = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const addr = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;

describe("store service config, auth, and narrow chain lookup helpers", () => {
  it("validates env fail-closed and enforces HTTPS outside local for non-loopback hosts", async () => {
    expect(() =>
      loadStoreServiceConfigFromEnv({
        CHAIN_SERVICES_READ_URL: "http://127.0.0.1:8787",
      }),
    ).toThrow(/ZHIXU_REGISTRY_DATABASE_URL is required/i);

    expect(() =>
      loadStoreServiceConfigFromEnv({
        ZHIXU_REGISTRY_DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres",
        CHAIN_SERVICES_READ_URL: "http://chain.example.com",
        ZHIXU_STORE_RUNTIME_ENV: "production",
      }),
    ).toThrow(/https in production/i);

    expect(() =>
      loadStoreServiceConfigFromEnv({
        ZHIXU_REGISTRY_DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres",
        CHAIN_SERVICES_READ_URL: "http://chain.local:8787",
        ZHIXU_STORE_RUNTIME_ENV: "production",
      }),
    ).toThrow(/https in production/i);

    const defaultCfg = loadStoreServiceConfigFromEnv({
      ZHIXU_REGISTRY_DATABASE_URL: "postgresql://postgres:test@127.0.0.1:5432/postgres",
      CHAIN_SERVICES_READ_URL: "http://127.0.0.1:8787/",
    });
    expect(defaultCfg.api.port).toBe(DEFAULT_STORE_SERVICE_PORT);
    expect(defaultCfg.admin.tokenHashes).toEqual([]);

    expect(() =>
      loadStoreServiceConfigFromEnv({
        ZHIXU_REGISTRY_DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres",
        CHAIN_SERVICES_READ_URL: "http://127.0.0.1:8787",
        ZHIXU_STORE_ADMIN_TOKEN_HASHES: "not-a-sha256",
      }),
    ).toThrow(/SHA-256 hashes/i);

    expect(() =>
      loadStoreServiceConfigFromEnv({
        ZHIXU_REGISTRY_DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres",
        CHAIN_SERVICES_READ_URL: "http://127.0.0.1:8787",
        ZHIXU_STORE_HOST: "0.0.0.0",
      }),
    ).toThrow(/ZHIXU_STORE_RUNTIME_ENV must be explicitly set/i);

    expect(() =>
      loadStoreServiceConfigFromEnv({
        ZHIXU_REGISTRY_DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres",
        CHAIN_SERVICES_READ_URL: "http://127.0.0.1:8787",
        UVP_STAGE_VIEW_DELEGATE_ENABLED: "true",
      }),
    ).toThrow(/UVP_RPC_URL is required/i);

    await expect(
      startStoreApiServer({
        config: {
          runtimeEnvironment: "local",
          database: {
            registryUrl: "postgres://postgres:test@127.0.0.1:5432/postgres",
            migrationsAutoRun: false,
          },
          chainRead: { baseUrl: "http://127.0.0.1:8787" },
          chain: { chainId: 31337, stageViewDelegateEnabled: true },
          admin: { tokenHashes: [] },
          api: { host: "127.0.0.1", port: 0, corsAllowedOrigins: [] },
        },
        registry: {} as PostgresZhixuRegistryStore,
        chainReadClient: {} as ChainReadClient,
        logger: noopLogger,
      }),
    ).rejects.toThrow(/UVP_RPC_URL is required/i);

    const tokenHash = hashAdminToken("ops-admin-secret");
    const cfg = loadStoreServiceConfigFromEnv({
      ZHIXU_REGISTRY_DATABASE_URL: "postgresql://postgres:test@127.0.0.1:5432/postgres",
      CHAIN_SERVICES_READ_URL: "http://127.0.0.1:8787/",
      ZHIXU_STORE_RUNTIME_ENV: "staging",
      UVP_CHAIN_ID: "84532",
      UVP_RPC_URL: "https://sepolia.base.org",
      ZHIXU_STORE_PORT: "8799",
      ZHIXU_STORE_ADMIN_TOKEN_HASHES: `${tokenHash.toUpperCase()}, ${tokenHash}`,
      ZHIXU_STORE_CORS_ALLOWED_ORIGINS: "https://app.example.com, https://admin.example.com",
      UVP_STAGE_VIEW_DELEGATE_ENABLED: "true",
      CHAIN_SERVICES_READ_TIMEOUT_MS: "2500",
    });
    expect(cfg.chainRead.baseUrl).toBe("http://127.0.0.1:8787");
    expect(cfg.chainRead.timeoutMs).toBe(2500);
    expect(cfg.chain.chainId).toBe(84532);
    expect(cfg.chain.stageViewDelegateEnabled).toBe(true);
    expect(cfg.admin.tokenHashes).toEqual([tokenHash]);
    expect(cfg.api.port).toBe(8799);
    expect(cfg.api.corsAllowedOrigins).toEqual([
      "https://app.example.com",
      "https://admin.example.com",
    ]);

    const keeperCfg = loadAnchorKeeperConfig(
      {
        ZHIXU_REGISTRY_DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres",
        UVP_RPC_URL: "http://127.0.0.1:8545",
        UVP_COMPLIANCE_ANCHOR_ADDRESS: REGISTRY_ADDR,
        ZHIXU_ANCHORER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
        UVP_CHAIN_ID: "31337",
      },
      ["--once", "--interval-ms", "5000", "--batch-size=25"],
    );
    expect(keeperCfg).toMatchObject({
      once: true,
      intervalMs: 5000,
      batchSize: 25,
      chainId: 31337,
      complianceAnchorAddress: REGISTRY_ADDR.toLowerCase(),
    });

    expect(() =>
      loadAnchorKeeperConfig(
        {
          ZHIXU_REGISTRY_DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres",
          UVP_RPC_URL: "http://127.0.0.1:8545",
          UVP_COMPLIANCE_ANCHOR_ADDRESS: ZERO_ADDRESS,
          ZHIXU_ANCHORER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
        },
        ["--once"],
      ),
    ).toThrow(/zero address/i);

    expect(() =>
      loadAnchorKeeperConfig(
        {
          ZHIXU_REGISTRY_DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres",
          UVP_RPC_URL: "http://127.0.0.1:8545",
          UVP_COMPLIANCE_ANCHOR_ADDRESS: REGISTRY_ADDR,
          ZHIXU_ANCHORER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
        },
        ["--bogus-flag"],
      ),
    ).toThrow(/unknown anchor-keeper argument: --bogus-flag/i);
  });

  it("rejects malformed admin tokenHashes fail-closed without falling back to allowUnauthenticatedLocal", () => {
    const validHash = hashAdminToken("ops-admin-secret");

    const allMalformed = authorizeAdminRequest(undefined, {
      tokenHashes: ["not-a-sha256"],
      allowUnauthenticatedLocal: true,
    });
    expect(allMalformed).toMatchObject({
      ok: false,
      response: {
        status: 403,
        body: { error: "admin_auth_misconfigured" },
      },
    });

    const mixedMalformed = authorizeAdminRequest(
      { authorization: "Bearer ops-admin-secret" },
      {
        tokenHashes: [validHash, "short"],
        allowUnauthenticatedLocal: true,
      },
    );
    expect(mixedMalformed).toMatchObject({
      ok: false,
      response: {
        status: 403,
        body: { error: "admin_auth_misconfigured" },
      },
    });
  });

  it("fails createViemDisclosureAnchorClient when explicit UVP_CHAIN_ID mismatches RPC eth_chainId", async () => {
    const rpcServer = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk) => {
        raw += String(chunk);
      });
      req.on("end", () => {
        const parsed = JSON.parse(raw) as { id?: unknown };
        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id: parsed.id ?? 1, result: "0x7a69" }));
      });
    });
    await new Promise<void>((resolve) => rpcServer.listen(0, "127.0.0.1", () => resolve()));

    try {
      const serverAddr = rpcServer.address() as AddressInfo;
      const rpcUrl = `http://127.0.0.1:${serverAddr.port}`;
      await expect(
        createViemDisclosureAnchorClient({
          rpcUrl,
          complianceAnchorAddress: REGISTRY_ADDR,
          anchorerPrivateKey: `0x${"11".repeat(32)}`,
          chainId: 84532,
        }),
      ).rejects.toThrow(/UVP_CHAIN_ID \(84532\) does not match RPC chainId \(31337\)/);
    } finally {
      await new Promise<void>((resolve) => rpcServer.close(() => resolve()));
    }
  });

  it("skips empty revocation queries, chunks > 50 targets into <= 50 batches, and enforces 100-item GET CSV query caps", async () => {
    const ok100Addrs = Array.from({ length: 100 }, (_, i) => addr(i + 1)).join(",");
    const over101Addrs = Array.from({ length: 101 }, (_, i) => addr(i + 1)).join(",");
    expect(parseOptionalAddressListQuery(ok100Addrs, "registrars")).toMatchObject({ ok: true });
    expect(parseOptionalAddressListQuery(over101Addrs, "registrars")).toMatchObject({
      ok: false,
      response: { status: 400, body: { error: "invalid_query" } },
    });

    const ok100B32 = Array.from({ length: 100 }, (_, i) => b32(i + 1)).join(",");
    const over101B32 = Array.from({ length: 101 }, (_, i) => b32(i + 1)).join(",");
    expect(parseOptionalBytes32ListQuery(ok100B32, "sids")).toMatchObject({ ok: true });
    expect(parseOptionalBytes32ListQuery(over101B32, "sids")).toMatchObject({
      ok: false,
      response: { status: 400, body: { error: "invalid_query" } },
    });

    const queries: ChainComplianceRevocationsQuery[] = [];
    const targetRevoker = addr(53);
    const targetRevokedUid = b32(53);
    const stubClient = {
      async listComplianceRevocations(query: ChainComplianceRevocationsQuery) {
        queries.push(query);
        const matched =
          (query.revokers ?? []).includes(targetRevoker) &&
          (query.uids ?? []).includes(targetRevokedUid);
        return {
          revocations: matched
            ? [
                {
                  anchorAddress: ANCHOR_ADDR,
                  revoker: targetRevoker,
                  uid: targetRevokedUid,
                  revokedAt: 1_760_000_099,
                },
              ]
            : [],
        };
      },
    } as unknown as ChainReadClient;

    const emptyResult = await lookupAttestationRevocations(stubClient, []);
    expect(emptyResult.revokedAtByKey.size).toBe(0);
    expect(queries).toHaveLength(0);

    const targets = Array.from({ length: 55 }, (_, i) => ({
      revoker: addr(i + 1),
      uid: b32(i + 1),
    }));
    targets.push({ revoker: addr(1), uid: b32(1) });

    const batched = await lookupAttestationRevocations(stubClient, targets, { minBlock: 12n });
    expect(queries).toHaveLength(2);
    expect(queries[0]?.revokers?.length).toBe(50);
    expect(queries[0]?.uids?.length).toBe(50);
    expect(queries[1]?.revokers?.length).toBe(5);
    expect(queries[1]?.uids?.length).toBe(5);
    expect(queries[0]?.minBlock).toBe(12n);
    expect(queries[1]?.minBlock).toBe(12n);
    expect(
      batched.revokedAtByKey.get(attestationRevocationKey(targetRevoker, targetRevokedUid)),
    ).toBe(1_760_000_099);
    expect(batched.revokedAtByKey.get(attestationRevocationKey(addr(1), b32(1)))).toBeUndefined();
  });

  it("bounds in-flight concurrency in mapWithConcurrency and bisects or fails closed in queryBatchesWithBisect", async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const out = await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, item % 2 === 0 ? 15 : 5));
      inFlight -= 1;
      return item * 10;
    });
    expect(peakInFlight).toBe(3);
    expect(out).toEqual([10, 20, 30, 40, 50, 60, 70]);

    const startedOnFailure: number[] = [];
    await expect(
      mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (item) => {
        startedOnFailure.push(item);
        if (item === 1) {
          throw new Error("boom");
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
        return item;
      }),
    ).rejects.toThrow("boom");
    expect(startedOnFailure.length).toBeLessThanOrEqual(2);

    const id1 = b32(1);
    const id2 = b32(2);
    const id3 = b32(3);
    const rowsById = new Map<Hex, readonly string[]>([
      [id1, ["1a", "1b"]],
      [id2, ["2a", "2b"]],
      [id3, ["3a", "3b"]],
    ]);
    const recovered = await queryBatchesWithBisect({
      entityKind: "supplier",
      ids: [id1, id2, id3],
      initialBatchSize: 3,
      rowLimit: 3,
      fetchBatch: async (batchIds, limit) =>
        batchIds.flatMap((id) => rowsById.get(id) ?? []).slice(0, limit),
    });
    expect(recovered).toEqual(["1a", "1b", "2a", "2b", "3a", "3b"]);

    rowsById.set(id2, ["2a", "2b", "2c"]);
    await expect(
      queryBatchesWithBisect({
        entityKind: "plan",
        ids: [id1, id2, id3],
        initialBatchSize: 3,
        rowLimit: 3,
        fetchBatch: async (batchIds, limit) =>
          batchIds.flatMap((id) => rowsById.get(id) ?? []).slice(0, limit),
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof RegistryAttestationLimitExceededError &&
        err.code === "registry_attestation_limit_exceeded" &&
        err.status === 503 &&
        err.entityKind === "plan" &&
        err.entityId === id2 &&
        err.rowLimit === 3,
    );
  });

  it("follows nextCursor across multiple pages in lookupAttestationRevocations without dropping revocations and fails closed on cursor loops or page cap overflow", async () => {
    const page1Uid = b32(1);
    const page2Uid = b32(2);
    const page3Uid = b32(3);
    const seenCursors: Array<string | undefined> = [];

    const paginatedClient = {
      async listComplianceRevocations(query: ChainComplianceRevocationsQuery) {
        seenCursors.push(query.cursor);
        if (query.cursor === undefined) {
          return {
            revocations: [
              { anchorAddress: ANCHOR_ADDR, revoker: REVOKER_A, uid: page1Uid, revokedAt: 1001 },
            ],
            nextCursor: "cur-page-2",
          };
        }
        if (query.cursor === "cur-page-2") {
          return {
            revocations: [
              { anchorAddress: ANCHOR_ADDR, revoker: REVOKER_A, uid: page2Uid, revokedAt: 1002 },
            ],
            nextCursor: "cur-page-3",
          };
        }
        if (query.cursor === "cur-page-3") {
          return {
            revocations: [
              { anchorAddress: ANCHOR_ADDR, revoker: REVOKER_B, uid: page3Uid, revokedAt: 1003 },
            ],
          };
        }
        throw new Error(`unexpected cursor: ${query.cursor}`);
      },
    } as unknown as ChainReadClient;

    const result = await lookupAttestationRevocations(paginatedClient, [
      { revoker: REVOKER_A, uid: page1Uid },
      { revoker: REVOKER_A, uid: page2Uid },
      { revoker: REVOKER_B, uid: page3Uid },
    ]);
    expect(seenCursors).toEqual([undefined, "cur-page-2", "cur-page-3"]);
    expect(result.revokedAtByKey.get(attestationRevocationKey(REVOKER_A, page1Uid))).toBe(1001);
    expect(result.revokedAtByKey.get(attestationRevocationKey(REVOKER_A, page2Uid))).toBe(1002);
    expect(result.revokedAtByKey.get(attestationRevocationKey(REVOKER_B, page3Uid))).toBe(1003);

    const loopingClient = {
      async listComplianceRevocations() {
        return { revocations: [], nextCursor: "same-cursor" };
      },
    } as unknown as ChainReadClient;
    await expect(
      lookupAttestationRevocations(loopingClient, [{ revoker: REVOKER_A, uid: page1Uid }]),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ChainReadError &&
        err.code === "invalid_response" &&
        /repeated nextCursor/i.test(err.message),
    );

    let counter = 0;
    const endlessClient = {
      async listComplianceRevocations() {
        counter += 1;
        return { revocations: [], nextCursor: `cur-${counter}` };
      },
    } as unknown as ChainReadClient;
    await expect(
      lookupAttestationRevocations(endlessClient, [{ revoker: REVOKER_A, uid: page1Uid }]),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ChainReadError &&
        err.code === "invalid_response" &&
        /exceeded 100 pages/i.test(err.message),
    );
  });

  it("rejects zero-address anchorer before reading unanchored receipts or anchoring on-chain", async () => {
    let storeTouched = false;
    let chainTouched = false;
    await expect(
      runDisclosureAnchorBatch({
        chainId: 31337,
        anchorer: ZERO_ADDRESS,
        store: {
          async listUnanchoredDisclosureReceipts() {
            storeTouched = true;
            return [];
          },
          async markReceiptsAnchored() {
            storeTouched = true;
            return 0;
          },
        },
        anchorRootOnChain: async () => {
          chainTouched = true;
          return b32(1);
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ConfigError && /zero address/i.test(err.message),
    );
    expect(storeTouched).toBe(false);
    expect(chainTouched).toBe(false);
  });

  it("passes all 7 black-box @uvp-eth/store-conformance checks over a live Store HTTP server", async () => {
    const chainId = 31337;
    const publisher = privateKeyToAccount(`0x${"11".repeat(32)}`);
    const privateSupplier = privateKeyToAccount(`0x${"22".repeat(32)}`);
    const viewerSupplier = privateKeyToAccount(`0x${"33".repeat(32)}`);

    const planId = b32(0x101);
    const planHash = b32(0x102);
    const orderId = b32(0x103);
    const viewerStageId = b32(0x201);
    const targetStageId = b32(0x202);
    const privateSid = b32(0x301);
    const viewerSid = b32(0x302);

    const profileTypedData = buildSupplierProfileRecordTypedData({
      chainId,
      sid: privateSid,
      version: 1,
      entityType: "organization",
      displayName: "Private Fulfillment Unit",
      regions: ["US"],
      categories: ["logistics"],
      capabilities: ["fulfill"],
      ownerSid: ZERO_BYTES32,
      visibility: "private",
      registeredBy: privateSupplier.address,
    });
    const profileSignature = await privateSupplier.signTypedData(profileTypedData);

    const privateProfile: SupplierProfileRecord = {
      chainId,
      sid: privateSid,
      version: 1,
      entityType: "organization",
      displayName: "Private Fulfillment Unit",
      regions: ["US"],
      categories: ["logistics"],
      capabilities: ["fulfill"],
      ownerSid: ZERO_BYTES32,
      visibility: "private",
      registeredBy: privateSupplier.address.toLowerCase() as Address,
      signature: profileSignature.toLowerCase() as Hex,
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const policyRules = [
      {
        viewerStageId,
        targetStageIds: [targetStageId],
        requireOnChainCommitment: true,
      },
    ];
    const visibilityPolicy: VisibilityPolicyRecord = {
      chainId,
      planId,
      planHash,
      version: 1,
      rules: policyRules,
      rulesJson: JSON.stringify(policyRules),
      registeredBy: publisher.address.toLowerCase() as Address,
      signature: `0x${"aa".repeat(65)}` as Hex,
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    const planProvenance = {
      chainId,
      contractAddress: REGISTRY_ADDR,
      blockNumber: "10",
      transactionHash: b32(0x401),
      logIndex: 0,
    };
    const onChainPlan = {
      chainId,
      planId,
      planHash,
      stateMachineAddress: REGISTRY_ADDR,
      hookCount: "1",
      publisher: publisher.address.toLowerCase() as Address,
      finalized: true,
      selectorBindings: [],
      signalCapabilities: [],
      supplierBindings: [],
      registeredAt: planProvenance,
      updatedAt: planProvenance,
      proof: {
        ...planProvenance,
        eventId: "10:0",
        eventName: "PlanFinalized",
        args: {},
      },
    };
    const onChainSuppliers = [
      {
        chainId,
        sid: privateSid,
        account: privateSupplier.address.toLowerCase() as Address,
        registeredAtBlock: "10",
      },
      {
        chainId,
        sid: viewerSid,
        account: viewerSupplier.address.toLowerCase() as Address,
        registeredAtBlock: "10",
      },
    ];
    const onChainOrder = {
      chainId,
      planId,
      planHash,
      orderId,
      stageSupplierAssignments: {
        [viewerStageId]: { targetStageId: viewerStageId, supplierId: viewerSid },
        [targetStageId]: { targetStageId, supplierId: privateSid },
      },
    };

    const stubRegistry = {
      async listLatestZhixuRecords() {
        return [];
      },
      async listZhixuAttestations() {
        return [];
      },
      async listStoreSupplierSids() {
        return [privateSid];
      },
      async listLatestSupplierProfiles() {
        return [privateProfile];
      },
      async getLatestSupplierProfile(key: { readonly sid: string }) {
        return key.sid.toLowerCase() === privateSid.toLowerCase() ? privateProfile : undefined;
      },
      async listSupplierKybAttestations() {
        return [];
      },
      async getLatestVisibilityPolicy() {
        return visibilityPolicy;
      },
    } as unknown as PostgresZhixuRegistryStore;

    const stubChainReadClient = {
      async listPlans() {
        return [onChainPlan];
      },
      async getPlan(requestedPlanId: string) {
        return requestedPlanId.toLowerCase() === planId.toLowerCase() ? onChainPlan : undefined;
      },
      async listSuppliers(query?: { readonly sids?: readonly string[]; readonly account?: string }) {
        if (query?.account !== undefined) {
          const acct = query.account.toLowerCase();
          return onChainSuppliers.filter((s) => s.account === acct);
        }
        if (query?.sids !== undefined) {
          const wanted = new Set(query.sids.map((s) => s.toLowerCase()));
          return onChainSuppliers.filter((s) => wanted.has(s.sid));
        }
        return onChainSuppliers;
      },
      async getSupplier(requestedSid: string) {
        return onChainSuppliers.find((s) => s.sid === requestedSid.toLowerCase());
      },
      async getOrderByPlan(requestedPlanId: string, requestedOrderId: string) {
        if (
          requestedPlanId.toLowerCase() === planId.toLowerCase() &&
          requestedOrderId.toLowerCase() === orderId.toLowerCase()
        ) {
          return { order: onChainOrder };
        }
        throw new Error(`unexpected order lookup: ${requestedPlanId}/${requestedOrderId}`);
      },
      async listComplianceRevocations() {
        return { revocations: [] };
      },
      async listComplianceCommitments() {
        return { commitments: [] };
      },
    } as unknown as ChainReadClient;

    const server = await startStoreApiServer({
      config: {
        runtimeEnvironment: "local",
        database: {
          registryUrl: "postgres://postgres:test@127.0.0.1:5432/postgres",
          migrationsAutoRun: false,
        },
        chainRead: { baseUrl: "http://127.0.0.1:8787" },
        chain: {
          chainId,
          complianceAnchorAddress: ANCHOR_ADDR,
          stageViewDelegateEnabled: false,
        },
        admin: { tokenHashes: [] },
        api: { host: "127.0.0.1", port: 0, corsAllowedOrigins: [] },
      },
      registry: stubRegistry,
      chainReadClient: stubChainReadClient,
      logger: noopLogger,
    });

    try {
      const serverAddr = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${serverAddr.port}`;
      const report = await runStoreConformanceSuite({
        baseUrl,
        chainId,
        privateSupplierSid: privateSid,
        disclosureProbe: {
          viewerAccount: viewerSupplier.address,
          signTypedData: (typedData) => viewerSupplier.signTypedData(typedData),
          targetSid: privateSid,
          planId,
          orderId,
        },
      });

      expect(report.summary.failed, JSON.stringify(report.checks, null, 2)).toBe(0);
      expect(report.summary.skipped, JSON.stringify(report.checks, null, 2)).toBe(0);
      expect(report.summary.passed).toBe(7);
      expect(
        report.checks.find((check) => check.id === "disclosure.challenge_or_receipt")?.detail,
      ).toMatch(/HTTP 403 structured challenge/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("filters GET /store/plans?asOf=<T>&attestedOnly=true by historical revocation and attestation effective time", async () => {
    const chainId = 31337;
    const asOfIso = "2026-06-01T00:00:00.000Z";
    const asOfEpochSeconds = Math.floor(Date.parse(asOfIso) / 1000);
    const revokedAfterAsOf = asOfEpochSeconds + 3600;

    const planRevokedAfterT = b32(0x501);
    const planRevokedAfterTHash = b32(0x502);
    const planAttestedAfterT = b32(0x503);
    const planAttestedAfterTHash = b32(0x504);

    const makeOnChainPlan = (planId: Hex, planHash: Hex) => {
      const provenance = {
        chainId,
        contractAddress: REGISTRY_ADDR,
        blockNumber: "10",
        transactionHash: b32(0x599),
        logIndex: 0,
      };
      return {
        chainId,
        planId,
        planHash,
        stateMachineAddress: REGISTRY_ADDR,
        hookCount: "1",
        publisher: addr(0x555),
        finalized: true,
        selectorBindings: [],
        signalCapabilities: [],
        supplierBindings: [],
        registeredAt: provenance,
        updatedAt: provenance,
        proof: {
          ...provenance,
          eventId: "10:0",
          eventName: "PlanFinalized",
          args: {},
        },
      };
    };

    const attesterA = addr(0x201);
    const attesterB = addr(0x202);
    const attestationRevokedAfterT: ZhixuAttestationRecord = {
      chainId,
      planId: planRevokedAfterT,
      planHash: planRevokedAfterTHash,
      descriptorHash: ZERO_BYTES32,
      version: 1,
      attesterSid: ZERO_BYTES32,
      attesterName: "CA Alpha",
      level: "verified",
      status: "attested",
      attestedAt: "2026-05-01T00:00:00.000Z",
      proofHash: b32(0x601),
      attesterAccount: attesterA,
      signature: `0x${"ab".repeat(65)}` as Hex,
      createdAt: "2026-05-01T00:00:00.000Z",
    };
    const attestationEffectiveAfterT: ZhixuAttestationRecord = {
      chainId,
      planId: planAttestedAfterT,
      planHash: planAttestedAfterTHash,
      descriptorHash: ZERO_BYTES32,
      version: 1,
      attesterSid: ZERO_BYTES32,
      attesterName: "CA Beta",
      level: "verified",
      status: "attested",
      attestedAt: "2026-06-02T00:00:00.000Z",
      proofHash: b32(0x602),
      attesterAccount: attesterB,
      signature: `0x${"cd".repeat(65)}` as Hex,
      createdAt: "2026-05-01T00:00:00.000Z",
    };

    const revokedUid = computeZhixuAttestationUid({
      chainId: attestationRevokedAfterT.chainId,
      planId: attestationRevokedAfterT.planId,
      planHash: attestationRevokedAfterT.planHash,
      descriptorHash: attestationRevokedAfterT.descriptorHash,
      attesterAccount: attestationRevokedAfterT.attesterAccount,
      version: attestationRevokedAfterT.version,
      proofHash: attestationRevokedAfterT.proofHash,
    });

    const router = createStoreApiRouter({
      registry: {
        async listLatestZhixuRecords() {
          return [];
        },
        async listZhixuAttestations() {
          return [attestationRevokedAfterT, attestationEffectiveAfterT];
        },
      } as unknown as PostgresZhixuRegistryStore,
      chainReadClient: {
        async listPlans() {
          return [
            makeOnChainPlan(planRevokedAfterT, planRevokedAfterTHash),
            makeOnChainPlan(planAttestedAfterT, planAttestedAfterTHash),
          ];
        },
        async listComplianceRevocations() {
          return {
            revocations: [
              {
                anchorAddress: ANCHOR_ADDR,
                revoker: attesterA,
                uid: revokedUid,
                revokedAt: revokedAfterAsOf,
              },
            ],
          };
        },
      } as unknown as ChainReadClient,
      now: () => new Date("2026-07-01T00:00:00.000Z"),
    });

    const response = await router.handle({
      method: "GET",
      pathname: "/store/plans",
      query: { asOf: asOfIso, attestedOnly: "true" },
    });

    expect(response.status).toBe(200);
    const body = response.body as StorePlansResponse;
    expect(body.plans.map((plan) => plan.planId)).toEqual([planRevokedAfterT]);
    expect(body.plans[0]?.attestations).toHaveLength(1);
    expect(body.plans[0]?.attestations[0]).toMatchObject({
      attestationUid: revokedUid,
      status: "attested",
    });
    expect(body.plans[0]?.attestations[0]?.onChainRevokedAt).toBeUndefined();
  });

  it("enforces injected publicReadRateLimiter, publicWriteRateLimiter, and rpcConcurrencyGate with HTTP 429 and retry-after", async () => {
    let signalInFlight!: () => void;
    const inFlightEntered = new Promise<void>((resolve) => {
      signalInFlight = resolve;
    });
    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    let listPlansCalls = 0;

    const server = await startStoreApiServer({
      config: {
        runtimeEnvironment: "local",
        database: {
          registryUrl: "postgres://postgres:test@127.0.0.1:5432/postgres",
          migrationsAutoRun: false,
        },
        chainRead: { baseUrl: "http://127.0.0.1:8787" },
        chain: { chainId: 31337, stageViewDelegateEnabled: false },
        admin: { tokenHashes: [] },
        api: { host: "127.0.0.1", port: 0, corsAllowedOrigins: [] },
      },
      registry: {} as PostgresZhixuRegistryStore,
      chainReadClient: {
        async listPlans() {
          listPlansCalls += 1;
          if (listPlansCalls === 1) {
            signalInFlight();
            await inFlightGate;
          }
          return [];
        },
      } as unknown as ChainReadClient,
      publicReadRateLimiter: createSlidingWindowRateLimiter({ maxRequests: 2, windowMs: 60_000 }),
      publicWriteRateLimiter: createSlidingWindowRateLimiter({ maxRequests: 1, windowMs: 60_000 }),
      rpcConcurrencyGate: createConcurrencyGate(1),
      logger: noopLogger,
    });

    try {
      const serverAddr = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${serverAddr.port}`;

      const firstRpcReadPromise = fetch(`${baseUrl}/store/plans`, {
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: "probe" },
      });
      await inFlightEntered;

      const saturatedRpcRead = await fetch(`${baseUrl}/store/plans`, {
        headers: { [UVP_DISCLOSURE_REQUEST_HEADER]: "probe" },
      });
      expect(saturatedRpcRead.status).toBe(429);
      expect(saturatedRpcRead.headers.get("retry-after")).toBe("1");
      await expect(saturatedRpcRead.json()).resolves.toMatchObject({
        error: "rate_limit_exceeded",
      });

      releaseInFlight();
      const firstRpcRead = await firstRpcReadPromise;
      expect(firstRpcRead.status).toBe(200);

      const rateLimitedRead = await fetch(`${baseUrl}/store/plans`);
      expect(rateLimitedRead.status).toBe(429);
      expect(rateLimitedRead.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
      await expect(rateLimitedRead.json()).resolves.toMatchObject({
        error: "rate_limit_exceeded",
      });

      const firstWrite = await fetch(`${baseUrl}/store/visibility-policies`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(firstWrite.status).toBe(400);

      const rateLimitedWrite = await fetch(`${baseUrl}/store/visibility-policies`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(rateLimitedWrite.status).toBe(429);
      expect(rateLimitedWrite.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
      await expect(rateLimitedWrite.json()).resolves.toMatchObject({
        error: "rate_limit_exceeded",
      });
    } finally {
      releaseInFlight();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
