// Pins the private `/admin/store/*` wire contract decoders: round-trips admin
// write responses and enforces canonical rulesJson and zero-Dock rules.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { StoreReadContractError, ZERO_BYTES32 } from "@uvp-eth/store-spec";
import type { Address, Hex } from "viem";
import {
  decodeStoreAdminSupplierKybAttestationRecordResponse,
  decodeStoreAdminSupplierProfileRecordResponse,
  decodeStoreAdminVisibilityPolicyRecordResponse,
  decodeStoreAdminZhixuAttestationRecordResponse,
  decodeStoreAdminZhixuRecordResponse,
} from "../src/index.js";

const address = (digit: string): Address => `0x${digit.repeat(40)}` as Address;
const bytes32 = (digit: string): Hex => `0x${digit.repeat(64)}` as Hex;

const CHAIN_ID = 31337;
const PLAN_ID = bytes32("b");
const PLAN_HASH = bytes32("c");
const STAGE_ID = bytes32("f");
const HASH = bytes32("2");
const WALLET = address("2");

describe("private admin store wire contract", () => {
  it("decodes admin record responses while enforcing canonical rulesJson", () => {
    const adminZhixu = {
      record: {
        chainId: CHAIN_ID,
        planId: PLAN_ID,
        planHash: PLAN_HASH,
        version: 1,
        displayName: "Standard Order",
        regions: ["CN"],
        categories: ["trade"],
        capabilities: ["customs"],
        descriptorUri: "ipfs://desc",
        descriptorHash: HASH,
        registeredBy: WALLET,
        signature: "0x1234" as Hex,
        createdAt: "2026-11-30T00:00:00.000Z",
      },
    };
    assert.deepEqual(decodeStoreAdminZhixuRecordResponse(adminZhixu), adminZhixu);
    assert.equal(
      decodeStoreAdminZhixuAttestationRecordResponse({
        record: {
          chainId: CHAIN_ID,
          planId: PLAN_ID,
          planHash: PLAN_HASH,
          descriptorHash: HASH,
          version: 1,
          attesterSid: ZERO_BYTES32,
          attesterName: "Audit Lab",
          level: "L2",
          status: "attested",
          attestedAt: "2026-11-30T00:00:00.000Z",
          proofHash: HASH,
          attesterAccount: WALLET,
          signature: "0x1234" as Hex,
          createdAt: "2026-11-30T00:00:00.000Z",
        },
      }).record.level,
      "L2",
    );

    const visibilityPolicyRecord = {
      chainId: CHAIN_ID,
      planId: PLAN_ID,
      planHash: PLAN_HASH,
      version: 1,
      rules: [{ viewerStageId: STAGE_ID, targetStageIds: [STAGE_ID] }],
      rulesJson: JSON.stringify([{ viewerStageId: STAGE_ID, targetStageIds: [STAGE_ID] }]),
      registeredBy: WALLET,
      signature: "0x1234" as Hex,
      createdAt: "2026-11-30T00:00:00.000Z",
    };
    assert.equal(
      decodeStoreAdminVisibilityPolicyRecordResponse({ record: visibilityPolicyRecord }).record
        .version,
      1,
    );
    assert.throws(
      () =>
        decodeStoreAdminVisibilityPolicyRecordResponse({
          record: {
            ...visibilityPolicyRecord,
            rules: [{ viewerStageId: STAGE_ID, targetStageIds: [] }],
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.record.rules[0].targetStageIds",
    );
    assert.throws(
      () =>
        decodeStoreAdminVisibilityPolicyRecordResponse({
          record: {
            ...visibilityPolicyRecord,
            rules: [
              { viewerStageId: STAGE_ID, targetStageIds: [STAGE_ID], viaDockId: bytes32("9") },
            ],
          },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError &&
        error.path === "response.record.rules[0].viaDockId",
    );
    assert.throws(
      () =>
        decodeStoreAdminVisibilityPolicyRecordResponse({
          record: { ...visibilityPolicyRecord, rulesJson: "[]" },
        }),
      (error: unknown) =>
        error instanceof StoreReadContractError && error.path === "response.record.rulesJson",
    );
    assert.equal(
      decodeStoreAdminSupplierProfileRecordResponse({
        record: {
          chainId: CHAIN_ID,
          sid: HASH,
          version: 1,
          entityType: "organization",
          displayName: "Acme",
          regions: ["CN"],
          categories: ["freight"],
          capabilities: ["deliver"],
          ownerSid: ZERO_BYTES32,
          visibility: "private",
          registeredBy: WALLET,
          signature: "0x1234" as Hex,
          createdAt: "2026-11-30T00:00:00.000Z",
        },
      }).record.visibility,
      "private",
    );
    assert.equal(
      decodeStoreAdminSupplierKybAttestationRecordResponse({
        record: {
          chainId: CHAIN_ID,
          sid: HASH,
          version: 1,
          registrarSid: ZERO_BYTES32,
          registrarName: "Registrar",
          level: "tier-1",
          status: "attested",
          attestedAt: "2026-11-30T00:00:00.000Z",
          proofHash: HASH,
          registrarAccount: WALLET,
          signature: "0x1234" as Hex,
          createdAt: "2026-11-30T00:00:00.000Z",
        },
      }).record.status,
      "attested",
    );
  });
});
