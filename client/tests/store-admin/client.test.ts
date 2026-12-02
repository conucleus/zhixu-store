// Store-admin HTTP client invariants: `/admin/store/*` POST serialization,
// Bearer authorization header forwarding, wire response decoding, and typed
// StoreAdminError classification for 401/403/400/409/wire-mismatch/invalid-config.

import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import {
  StoreReadContractError,
  ZERO_BYTES32,
} from "@zhixu-store/contract";
import {
  StoreAdminError,
  createStoreAdminClient,
} from "../../src/store-admin/index.js";

const address = (digit: string): Address => `0x${digit.repeat(40)}` as Address;
const bytes32 = (digit: string): Hex => `0x${digit.repeat(64)}` as Hex;

const CHAIN_ID = 31337;
const BASE_URL = "http://store.test:8789";
const PLAN_ID = bytes32("a");
const PLAN_HASH = bytes32("b");
const DESC_HASH = bytes32("c");
const PROOF_HASH = bytes32("d");
const SID = bytes32("e");
const STAGE_ID = bytes32("f");
const ACCOUNT = address("2");
const SIG = `0x${"11".repeat(65)}` as Hex;
const NOW_ISO = "2026-12-01T00:00:00.000Z";

describe("store admin client", () => {
  it("posts all 5 signed record types to /admin/store/* with Bearer auth and decodes responses", async () => {
    const calls: Array<{ url: string; method: string; headers: Readonly<Record<string, string>>; body: unknown }> = [];
    const client = createStoreAdminClient({
      baseUrl: `${BASE_URL}/`,
      adminToken: "secret-admin-token",
      fetcher: async (url, init) => {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        calls.push({ url, method: init.method, headers: init.headers, body });
        const pathname = new URL(url).pathname;
        switch (pathname) {
          case "/admin/store/zhixu-records":
            return {
              ok: true,
              status: 201,
              text: async () =>
                JSON.stringify({
                  record: {
                    chainId: CHAIN_ID,
                    planId: PLAN_ID,
                    planHash: PLAN_HASH,
                    version: 1,
                    displayName: "Trade Plan",
                    regions: ["CN"],
                    categories: ["trade"],
                    capabilities: ["settle"],
                    descriptorUri: "ipfs://desc",
                    descriptorHash: DESC_HASH,
                    registeredBy: ACCOUNT,
                    signature: SIG,
                    createdAt: NOW_ISO,
                  },
                }),
            };
          case "/admin/store/zhixu-attestations":
            return {
              ok: true,
              status: 201,
              text: async () =>
                JSON.stringify({
                  record: {
                    chainId: CHAIN_ID,
                    planId: PLAN_ID,
                    planHash: PLAN_HASH,
                    descriptorHash: DESC_HASH,
                    version: 1,
                    attesterSid: ZERO_BYTES32,
                    attesterName: "Audit Lab",
                    level: "L2",
                    status: "attested",
                    attestedAt: NOW_ISO,
                    proofHash: PROOF_HASH,
                    attesterAccount: ACCOUNT,
                    signature: SIG,
                    createdAt: NOW_ISO,
                  },
                }),
            };
          case "/admin/store/visibility-policies":
            return {
              ok: true,
              status: 201,
              text: async () =>
                JSON.stringify({
                  record: {
                    chainId: CHAIN_ID,
                    planId: PLAN_ID,
                    planHash: PLAN_HASH,
                    version: 1,
                    rules: [{ viewerStageId: STAGE_ID, targetStageIds: [STAGE_ID] }],
                    rulesJson: JSON.stringify([
                      { viewerStageId: STAGE_ID, targetStageIds: [STAGE_ID] },
                    ]),
                    registeredBy: ACCOUNT,
                    signature: SIG,
                    createdAt: NOW_ISO,
                  },
                }),
            };
          case "/admin/store/supplier-profiles":
            return {
              ok: true,
              status: 201,
              text: async () =>
                JSON.stringify({
                  record: {
                    chainId: CHAIN_ID,
                    sid: SID,
                    version: 1,
                    entityType: "organization",
                    displayName: "Carrier",
                    regions: ["CN"],
                    categories: ["freight"],
                    capabilities: ["deliver"],
                    ownerSid: ZERO_BYTES32,
                    visibility: "private",
                    registeredBy: ACCOUNT,
                    signature: SIG,
                    createdAt: NOW_ISO,
                  },
                }),
            };
          case "/admin/store/supplier-kyb-attestations":
            return {
              ok: true,
              status: 201,
              text: async () =>
                JSON.stringify({
                  record: {
                    chainId: CHAIN_ID,
                    sid: SID,
                    version: 1,
                    registrarSid: ZERO_BYTES32,
                    registrarName: "Registrar",
                    level: "tier-1",
                    status: "attested",
                    attestedAt: NOW_ISO,
                    proofHash: PROOF_HASH,
                    registrarAccount: ACCOUNT,
                    signature: SIG,
                    createdAt: NOW_ISO,
                  },
                }),
            };
          default:
            return { ok: false, status: 404, text: async () => JSON.stringify({ error: "not_found" }) };
        }
      },
    });

    const zhixu = await client.registerZhixuRecord({
      chainId: CHAIN_ID,
      planId: PLAN_ID,
      planHash: PLAN_HASH,
      version: 1,
      displayName: "Trade Plan",
      descriptorUri: "ipfs://desc",
      descriptorHash: DESC_HASH,
      registeredBy: ACCOUNT,
      signature: SIG,
    });
    expect(zhixu.displayName).toBe("Trade Plan");

    const kyz = await client.registerZhixuAttestation({
      chainId: CHAIN_ID,
      planId: PLAN_ID,
      planHash: PLAN_HASH,
      descriptorHash: DESC_HASH,
      version: 1,
      attesterName: "Audit Lab",
      level: "L2",
      status: "attested",
      attestedAt: NOW_ISO,
      proofHash: PROOF_HASH,
      attesterAccount: ACCOUNT,
      signature: SIG,
    });
    expect(kyz.level).toBe("L2");

    const policy = await client.registerVisibilityPolicy({
      chainId: CHAIN_ID,
      planId: PLAN_ID,
      planHash: PLAN_HASH,
      version: 1,
      rules: [{ viewerStageId: STAGE_ID, targetStageIds: [STAGE_ID] }],
      registeredBy: ACCOUNT,
      signature: SIG,
    });
    expect(policy.version).toBe(1);

    const profile = await client.registerSupplierProfile({
      chainId: CHAIN_ID,
      sid: SID,
      version: 1,
      entityType: "organization",
      displayName: "Carrier",
      visibility: "private",
      registeredBy: ACCOUNT,
      signature: SIG,
    });
    expect(profile.visibility).toBe("private");

    const kyb = await client.registerSupplierKybAttestation({
      chainId: CHAIN_ID,
      sid: SID,
      version: 1,
      registrarName: "Registrar",
      level: "tier-1",
      status: "attested",
      attestedAt: NOW_ISO,
      proofHash: PROOF_HASH,
      registrarAccount: ACCOUNT,
      signature: SIG,
    });
    expect(kyb.level).toBe("tier-1");

    expect(calls).toHaveLength(5);
    for (const call of calls) {
      expect(call.method).toBe("POST");
      expect(call.headers["authorization"]).toBe("Bearer secret-admin-token");
      expect(call.headers["content-type"]).toBe("application/json");
    }
  });

  it("maps 401/403/400/409/wire-mismatch errors to typed StoreAdminError and validates config", async () => {
    expect(() => createStoreAdminClient({ baseUrl: "ftp://store.test" })).toThrow(StoreAdminError);
    expect(() =>
      createStoreAdminClient({ baseUrl: BASE_URL, adminToken: "   " }),
    ).toThrow(StoreAdminError);

    const sampleInput = {
      chainId: CHAIN_ID,
      planId: PLAN_ID,
      planHash: PLAN_HASH,
      version: 1,
      displayName: "Trade Plan",
      registeredBy: ACCOUNT,
      signature: SIG,
    };

    const conflictClient = createStoreAdminClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: false,
        status: 409,
        text: async () =>
          JSON.stringify({
            error: "registry_entry_conflict",
            message: "already exists",
            key: { chainId: CHAIN_ID, version: 1 },
          }),
      }),
    });
    await expect(conflictClient.registerZhixuRecord(sampleInput)).rejects.toMatchObject({
      name: "StoreAdminError",
      code: "conflict",
      status: 409,
      serverErrorCode: "registry_entry_conflict",
      conflictKey: { chainId: CHAIN_ID, version: 1 },
      retryable: false,
    });

    const unauthorizedClient = createStoreAdminClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ error: "admin_auth_required" }),
      }),
    });
    await expect(unauthorizedClient.registerZhixuRecord(sampleInput)).rejects.toMatchObject({
      code: "unauthorized",
      status: 401,
      serverErrorCode: "admin_auth_required",
    });

    const forbiddenClient = createStoreAdminClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: false,
        status: 403,
        text: async () => JSON.stringify({ error: "admin_writes_disabled" }),
      }),
    });
    await expect(forbiddenClient.registerZhixuRecord(sampleInput)).rejects.toMatchObject({
      code: "forbidden",
      status: 403,
      serverErrorCode: "admin_writes_disabled",
    });

    const validationClient = createStoreAdminClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: false,
        status: 400,
        text: async () => JSON.stringify({ error: "registry_signature_invalid" }),
      }),
    });
    await expect(validationClient.registerZhixuRecord(sampleInput)).rejects.toMatchObject({
      code: "validation",
      status: 400,
      serverErrorCode: "registry_signature_invalid",
    });

    const malformedClient = createStoreAdminClient({
      baseUrl: BASE_URL,
      fetcher: async () => ({
        ok: true,
        status: 201,
        text: async () => JSON.stringify({ record: { version: 0 } }),
      }),
    });
    const wireErr = await malformedClient
      .registerZhixuRecord(sampleInput)
      .catch((error: unknown) => error);
    expect(wireErr).toBeInstanceOf(StoreAdminError);
    expect((wireErr as StoreAdminError).code).toBe("invalid_response");
    expect((wireErr as StoreAdminError).cause).toBeInstanceOf(StoreReadContractError);
  });
});
