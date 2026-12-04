// Unit tests for @zhixu-store/service pure DB-free helpers: fail-closed env
// config validation, admin token auth, narrow revocation batching, and
// anchorer fail-fast validation.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import {
  ChainReadError,
  type ChainComplianceCommitmentsQuery,
  type ChainComplianceRevocationsQuery,
  type ChainReadClient,
} from "@uvp-eth/uvp-client/chain-read";
import { ConfigError, type Address, type Hex } from "@uvp-eth/service-runtime";
import { ZERO_ADDRESS } from "@zhixu-store/contract";
import {
  DEFAULT_BATCH_CONCURRENCY,
  DEFAULT_STORE_SERVICE_PORT,
  MAX_QUERY_LIST_ITEMS,
  MAX_REVOCATION_QUERY_BATCH_ITEMS,
  RegistryAttestationLimitExceededError,
  attestationRevocationKey,
  authorizeAdminRequest,
  createViemDisclosureAnchorClient,
  hashAdminToken,
  isLoopbackHost,
  loadAnchorKeeperConfig,
  loadStoreServiceConfigFromEnv,
  lookupAttestationRevocations,
  lookupDisclosureCommitments,
  mapWithConcurrency,
  parseOptionalAddressListQuery,
  parseOptionalBytes32ListQuery,
  queryBatchesWithBisect,
  runDisclosureAnchorBatch,
} from "../src/index.js";

const REGISTRY_ADDR = "0x0000000000000000000000000000000000000101" as Address;
const ANCHOR_ADDR = "0x0000000000000000000000000000000000000105" as Address;
const REVOKER_A = "0x0000000000000000000000000000000000000201" as Address;
const REVOKER_B = "0x0000000000000000000000000000000000000202" as Address;

const b32 = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;
const addr = (n: number): Address => `0x${n.toString(16).padStart(40, "0")}`;

describe("store service config, auth, and narrow chain lookup helpers", () => {
  it("validates env fail-closed and enforces HTTPS outside local for non-loopback hosts", () => {
    expect(() =>
      loadStoreServiceConfigFromEnv({
        CHAIN_SERVICES_READ_URL: "http://127.0.0.1:8787",
      }),
    ).toThrow(ConfigError);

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
        CHAIN_SERVICES_READ_URL: "http://chain.example.com",
        ZHIXU_STORE_RUNTIME_ENV: "testnet",
      }),
    ).toThrow(/https in testnet/i);

    const defaultCfg = loadStoreServiceConfigFromEnv({
      ZHIXU_REGISTRY_DATABASE_URL: "postgresql://postgres:test@127.0.0.1:5432/postgres",
      CHAIN_SERVICES_READ_URL: "http://127.0.0.1:8787/",
    });
    expect(defaultCfg.api.port).toBe(8789);
    expect(defaultCfg.api.port).toBe(DEFAULT_STORE_SERVICE_PORT);
    expect(defaultCfg.admin.tokenHashes).toEqual([]);

    expect(() =>
      loadStoreServiceConfigFromEnv({
        ZHIXU_REGISTRY_DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres",
        CHAIN_SERVICES_READ_URL: "http://127.0.0.1:8787",
        ZHIXU_STORE_ADMIN_TOKEN_HASHES: "not-a-sha256",
      }),
    ).toThrow(ConfigError);

    expect(() =>
      loadStoreServiceConfigFromEnv({
        ZHIXU_REGISTRY_DATABASE_URL: "postgres://postgres:test@127.0.0.1:5432/postgres",
        CHAIN_SERVICES_READ_URL: "http://chain.local:8787",
        ZHIXU_STORE_RUNTIME_ENV: "production",
      }),
    ).toThrow(/https in production/i);

    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("service.local")).toBe(false);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);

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
      UVP_RUN_ID: "run-2026.12",
      CHAIN_SERVICES_READ_TIMEOUT_MS: "2500",
    });
    expect(cfg.chainRead.baseUrl).toBe("http://127.0.0.1:8787");
    expect(cfg.chainRead.timeoutMs).toBe(2500);
    expect(cfg.chain.chainId).toBe(84532);
    expect(cfg.chain.stageViewDelegateEnabled).toBe(true);
    expect(cfg.admin.tokenHashes).toEqual([tokenHash]);
    expect(cfg.api.port).toBe(8799);
    expect(cfg.api.defaultRunId).toBe("run-2026.12");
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
    ).toThrow(ConfigError);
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
      const addr = rpcServer.address() as AddressInfo;
      const rpcUrl = `http://127.0.0.1:${addr.port}`;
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

  it("skips empty revocation queries, chunks > 50 targets into <= 50 batches with bounded concurrency, and enforces 100-item GET CSV query caps", async () => {
    expect(MAX_QUERY_LIST_ITEMS).toBe(100);
    expect(MAX_REVOCATION_QUERY_BATCH_ITEMS).toBe(50);
    expect(DEFAULT_BATCH_CONCURRENCY).toBe(4);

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

    let inFlight = 0;
    let peakInFlight = 0;
    const boundedClient = {
      async listComplianceRevocations() {
        inFlight += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return { revocations: [] };
      },
    } as unknown as ChainReadClient;
    const manyTargets = Array.from({ length: 260 }, (_, i) => ({
      revoker: addr(i + 1),
      uid: b32(i + 1),
    }));
    await lookupAttestationRevocations(boundedClient, manyTargets);
    expect(peakInFlight).toBeLessThanOrEqual(DEFAULT_BATCH_CONCURRENCY);
    expect(peakInFlight).toBeGreaterThan(1);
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
    const requestedBatches: Array<readonly Hex[]> = [];
    const recovered = await queryBatchesWithBisect({
      entityKind: "supplier",
      ids: [id1, id2, id3],
      initialBatchSize: 3,
      rowLimit: 3,
      fetchBatch: async (batchIds, limit) => {
        requestedBatches.push(batchIds);
        return batchIds.flatMap((id) => rowsById.get(id) ?? []).slice(0, limit);
      },
    });
    expect(recovered).toEqual(["1a", "1b", "2a", "2b", "3a", "3b"]);
    expect(requestedBatches).toEqual([[id1, id2, id3], [id1], [id2, id3], [id2], [id3]]);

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
      lookupAttestationRevocations(
        endlessClient,
        [{ revoker: REVOKER_A, uid: page1Uid }],
        { maxPages: 3 },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof ChainReadError &&
        err.code === "invalid_response" &&
        /exceeded 3 pages/i.test(err.message),
    );
  });

  it("chunks lookupDisclosureCommitments hashes into <= 100 batches and skips empty hash lists", async () => {
    const queries: ChainComplianceCommitmentsQuery[] = [];
    const matchedHash = b32(104);
    const stubClient = {
      async listComplianceCommitments(query: ChainComplianceCommitmentsQuery) {
        queries.push(query);
        const found = query.hashes.includes(matchedHash);
        return {
          commitments: found
            ? [
                {
                  anchorAddress: ANCHOR_ADDR,
                  committer: REVOKER_A,
                  blindedReceiptHash: matchedHash,
                  committedAt: 1_760_000_000,
                  transactionHash: b32(999),
                  blockNumber: "25",
                },
              ]
            : [],
        };
      },
    } as unknown as ChainReadClient;

    const emptyRes = await lookupDisclosureCommitments(stubClient, REVOKER_A, []);
    expect(emptyRes.commitmentByHash.size).toBe(0);
    expect(queries).toHaveLength(0);

    const hashes = Array.from({ length: 105 }, (_, i) => b32(i + 1));
    hashes.push(b32(1));
    const res = await lookupDisclosureCommitments(stubClient, REVOKER_A, hashes, { minBlock: 9n });
    expect(queries).toHaveLength(2);
    expect(queries[0]?.hashes.length).toBe(100);
    expect(queries[1]?.hashes.length).toBe(5);
    expect(queries[0]?.minBlock).toBe(9n);
    expect(res.commitmentByHash.get(matchedHash)?.transactionHash).toBe(b32(999));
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
    ).rejects.toThrow(ConfigError);
    expect(storeTouched).toBe(false);
    expect(chainTouched).toBe(false);
  });
});
