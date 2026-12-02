// Unit tests for @zhixu-store/service pure DB-free helpers: fail-closed env
// config validation and ChainIdentityState per-block BigInt authorization.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import type { ChainIdentityState } from "@uvp-eth/chain-read-contract";
import { ConfigError, type Address, type Hex } from "@uvp-eth/service-runtime";
import { ZERO_ADDRESS } from "@zhixu-store/contract";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  DEFAULT_STORE_SERVICE_PORT,
  authorizeAdminRequest,
  createViemDisclosureAnchorClient,
  hashAdminToken,
  historicalSupplierRegistrarAccounts,
  isLoopbackHost,
  isSupplierRegistrarAuthorized,
  isSupplierRegistrarAuthorizedAtBlock,
  loadAnchorKeeperConfig,
  loadStoreServiceConfigFromEnv,
} from "../src/index.js";

const CHAIN_ID = 31337;
const REGISTRY_ADDR = "0x0000000000000000000000000000000000000101" as Address;
const SM_ADDR = "0x0000000000000000000000000000000000000103" as Address;
const OWNER = "0x0000000000000000000000000000000000000201" as Address;
const OWNER_2 = "0x0000000000000000000000000000000000000209" as Address;
const SM_OWNER = "0x0000000000000000000000000000000000000999" as Address;
const SID_TARGET = `0x${"22".padStart(64, "0")}` as Hex;

describe("store service config and ChainIdentityState helpers", () => {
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

  it("compares decimal block numbers with BigInt and isolates registry owners from non-registry contracts", () => {
    const registrar = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address;
    const targetAcct = privateKeyToAccount(generatePrivateKey()).address.toLowerCase() as Address;
    const regProv = {
      chainId: CHAIN_ID,
      contractAddress: REGISTRY_ADDR,
      blockNumber: "3",
      transactionIndex: 0,
      transactionHash: `0x${"3ec".padStart(64, "0")}` as Hex,
      logIndex: 0,
    };
    const state: ChainIdentityState = {
      chainId: CHAIN_ID,
      eventCount: 6,
      suppliers: [
        {
          chainId: CHAIN_ID,
          registryAddress: REGISTRY_ADDR,
          sid: SID_TARGET,
          account: targetAcct,
          onChainStatus: "active",
          registeredAt: regProv,
          updatedAt: regProv,
        },
      ],
      registrars: { [registrar]: false },
      registrarHistory: {
        [registrar]: [
          { blockNumber: "9", allowed: true },
          { blockNumber: "15", allowed: false },
        ],
      },
      owners: {
        [SM_ADDR.toLowerCase()]: SM_OWNER,
        [REGISTRY_ADDR.toLowerCase()]: OWNER_2,
      },
      ownerHistory: {
        [SM_ADDR.toLowerCase()]: [{ blockNumber: "1", owner: SM_OWNER }],
        [REGISTRY_ADDR.toLowerCase()]: [
          { blockNumber: "2", owner: OWNER },
          { blockNumber: "12", owner: OWNER_2 },
        ],
      },
      attestationRevocations: {},
      disclosureCommitments: {},
      anchoredDisclosureRoots: {},
    };

    expect(isSupplierRegistrarAuthorizedAtBlock(state, registrar, "8", REGISTRY_ADDR)).toBe(false);
    expect(isSupplierRegistrarAuthorizedAtBlock(state, registrar, "9", REGISTRY_ADDR)).toBe(true);
    expect(isSupplierRegistrarAuthorizedAtBlock(state, registrar, "10", REGISTRY_ADDR)).toBe(true);
    expect(isSupplierRegistrarAuthorizedAtBlock(state, registrar, "15", REGISTRY_ADDR)).toBe(false);
    expect(isSupplierRegistrarAuthorizedAtBlock(state, OWNER, "10", REGISTRY_ADDR)).toBe(true);
    expect(isSupplierRegistrarAuthorizedAtBlock(state, OWNER, "12", REGISTRY_ADDR)).toBe(false);
    expect(isSupplierRegistrarAuthorizedAtBlock(state, OWNER_2, "12", REGISTRY_ADDR)).toBe(true);
    expect(isSupplierRegistrarAuthorized(state, SM_OWNER)).toBe(false);
    expect(isSupplierRegistrarAuthorizedAtBlock(state, SM_OWNER, "10")).toBe(false);

    const historical = historicalSupplierRegistrarAccounts(state);
    expect(historical).toContain(registrar);
    expect(historical).toContain(OWNER.toLowerCase());
    expect(historical).toContain(OWNER_2.toLowerCase());
    expect(historical).not.toContain(SM_OWNER.toLowerCase());
  });
});
