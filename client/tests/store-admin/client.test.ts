// Store-admin HTTP client invariants: `/admin/store/*` POST serialization,
// Bearer authorization header forwarding, wire response decoding, and typed
// StoreAdminError classification for 401/403/400/409/wire-mismatch/invalid-config.

import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { StoreReadContractError, ZERO_BYTES32 } from "@uvp-eth/store-spec";
import { StoreAdminError, createStoreAdminClient } from "../../src/store-admin/client.js";

const TEST_CHAIN_ID = 31337;
const addr = (digit: string): Address => `0x${digit.repeat(40)}` as Address;
const b32 = (hex: string): Hex => `0x${hex.padStart(64, "0")}` as Hex;

const BASE_URL = "http://store.test:8789";
const PLAN_ID = b32("a");
const PLAN_HASH = b32("b");
const DESC_HASH = b32("c");
const PROOF_HASH = b32("d");
const SID = b32("e");
const STAGE_ID = b32("f");
const ACCOUNT = addr("2");
const SIG = `0x${"11".repeat(65)}` as Hex;
const NOW_ISO = "2026-12-01T00:00:00.000Z";

const BASE_ZHIXU_INPUT = {
  chainId: TEST_CHAIN_ID,
  planId: PLAN_ID,
  planHash: PLAN_HASH,
  version: 1,
  displayName: "Trade Plan",
  descriptorUri: "ipfs://desc",
  descriptorHash: DESC_HASH,
  registeredBy: ACCOUNT,
  signature: SIG,
};

const BASE_KYZ_INPUT = {
  chainId: TEST_CHAIN_ID,
  planId: PLAN_ID,
  planHash: PLAN_HASH,
  descriptorHash: DESC_HASH,
  version: 1,
  attesterName: "Audit Lab",
  level: "L2",
  status: "attested" as const,
  attestedAt: NOW_ISO,
  proofHash: PROOF_HASH,
  attesterAccount: ACCOUNT,
  signature: SIG,
};

const BASE_POLICY_INPUT = {
  chainId: TEST_CHAIN_ID,
  planId: PLAN_ID,
  planHash: PLAN_HASH,
  version: 1,
  rules: [{ viewerStageId: STAGE_ID, targetStageIds: [STAGE_ID] }],
  registeredBy: ACCOUNT,
  signature: SIG,
};

const BASE_PROFILE_INPUT = {
  chainId: TEST_CHAIN_ID,
  sid: SID,
  version: 1,
  entityType: "organization" as const,
  displayName: "Carrier",
  visibility: "private" as const,
  registeredBy: ACCOUNT,
  signature: SIG,
};

const BASE_KYB_INPUT = {
  chainId: TEST_CHAIN_ID,
  sid: SID,
  version: 1,
  registrarName: "Registrar",
  level: "tier-1",
  status: "attested" as const,
  attestedAt: NOW_ISO,
  proofHash: PROOF_HASH,
  registrarAccount: ACCOUNT,
  signature: SIG,
};

describe("store admin client", () => {
  it("posts all 5 signed record types to /admin/store/* with Bearer auth and decodes responses", async () => {
    const responses: Record<string, unknown> = {
      "/admin/store/zhixu-records": {
        ...BASE_ZHIXU_INPUT,
        regions: ["CN"],
        categories: ["trade"],
        capabilities: ["settle"],
        createdAt: NOW_ISO,
      },
      "/admin/store/zhixu-attestations": {
        ...BASE_KYZ_INPUT,
        attesterSid: ZERO_BYTES32,
        createdAt: NOW_ISO,
      },
      "/admin/store/visibility-policies": {
        ...BASE_POLICY_INPUT,
        rulesJson: JSON.stringify(BASE_POLICY_INPUT.rules),
        createdAt: NOW_ISO,
      },
      "/admin/store/supplier-profiles": {
        ...BASE_PROFILE_INPUT,
        regions: ["CN"],
        categories: ["freight"],
        capabilities: ["deliver"],
        ownerSid: ZERO_BYTES32,
        createdAt: NOW_ISO,
      },
      "/admin/store/supplier-kyb-attestations": {
        ...BASE_KYB_INPUT,
        registrarSid: ZERO_BYTES32,
        createdAt: NOW_ISO,
      },
    };

    const calls: Array<{ method: string; headers: Readonly<Record<string, string>> }> = [];
    const client = createStoreAdminClient({
      baseUrl: `${BASE_URL}/`,
      adminToken: "secret-admin-token",
      fetcher: async (url, init) => {
        calls.push({ method: init.method, headers: init.headers });
        const record = responses[new URL(url).pathname];
        return record !== undefined
          ? { ok: true, status: 201, text: async () => JSON.stringify({ record }) }
          : { ok: false, status: 404, text: async () => JSON.stringify({ error: "not_found" }) };
      },
    });

    expect((await client.registerZhixuRecord(BASE_ZHIXU_INPUT)).displayName).toBe("Trade Plan");
    expect((await client.registerZhixuAttestation(BASE_KYZ_INPUT)).level).toBe("L2");
    expect((await client.registerVisibilityPolicy(BASE_POLICY_INPUT)).version).toBe(1);
    expect((await client.registerSupplierProfile(BASE_PROFILE_INPUT)).visibility).toBe("private");
    expect((await client.registerSupplierKybAttestation(BASE_KYB_INPUT)).level).toBe("tier-1");

    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.method).toBe("POST");
      expect(call.headers["authorization"]).toBe("Bearer secret-admin-token");
      expect(call.headers["content-type"]).toBe("application/json");
    }
  });

  it("maps 401/403/400/409/wire-mismatch errors to typed StoreAdminError and validates config", async () => {
    expect(() => createStoreAdminClient({ baseUrl: "ftp://store.test" })).toThrow(StoreAdminError);
    expect(() => createStoreAdminClient({ baseUrl: BASE_URL, adminToken: "   " })).toThrow(
      StoreAdminError,
    );

    const statusCases: ReadonlyArray<{
      readonly status: number;
      readonly body: Record<string, unknown>;
      readonly expected: Record<string, unknown>;
    }> = [
      {
        status: 409,
        body: {
          error: "registry_entry_conflict",
          message: "already exists",
          key: { chainId: TEST_CHAIN_ID, version: 1 },
        },
        expected: {
          name: "StoreAdminError",
          code: "conflict",
          status: 409,
          serverErrorCode: "registry_entry_conflict",
          conflictKey: { chainId: TEST_CHAIN_ID, version: 1 },
          retryable: false,
        },
      },
      {
        status: 401,
        body: { error: "admin_auth_required" },
        expected: { code: "unauthorized", status: 401, serverErrorCode: "admin_auth_required" },
      },
      {
        status: 403,
        body: { error: "admin_writes_disabled" },
        expected: { code: "forbidden", status: 403, serverErrorCode: "admin_writes_disabled" },
      },
      {
        status: 400,
        body: { error: "registry_signature_invalid" },
        expected: { code: "validation", status: 400, serverErrorCode: "registry_signature_invalid" },
      },
    ];

    for (const { status, body, expected } of statusCases) {
      const client = createStoreAdminClient({
        baseUrl: BASE_URL,
        fetcher: async () => ({ ok: false, status, text: async () => JSON.stringify(body) }),
      });
      await expect(client.registerZhixuRecord(BASE_ZHIXU_INPUT)).rejects.toMatchObject(expected);
    }

    const malformedClient = createStoreAdminClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: true,
        status: 201,
        text: async () => JSON.stringify({ record: { version: 0 } }),
      }),
    });
    const wireErr = await malformedClient
      .registerZhixuRecord(BASE_ZHIXU_INPUT)
      .catch((error: unknown) => error);
    expect(wireErr).toBeInstanceOf(StoreAdminError);
    expect((wireErr as StoreAdminError).code).toBe("invalid_response");
    expect((wireErr as StoreAdminError).cause).toBeInstanceOf(StoreReadContractError);
  });
});
