import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Hex } from "viem";
import {
  EIP1271_MAGIC_VALUE,
  RegistrySignatureError,
  assertZhixuAttestationSignature,
  assertZhixuRecordSignature,
  createViemEip1271Verifier
} from "../src/index.js";

const BASE_ZHIXU_FIELDS = {
  chainId: 84532,
  planId: "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex,
  planHash: "0x2222222222222222222222222222222222222222222222222222222222222222" as Hex,
  version: 1,
  displayName: "Demo Zhixu",
  descriptorUri: "ipfs://zhixu-descriptor",
  descriptorHash: "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex,
  registeredBy: "0x0000000000000000000000000000000000001271" as const
};

const BASE_ZHIXU_ATTESTATION_FIELDS = {
  chainId: 84532,
  planId: "0x1111111111111111111111111111111111111111111111111111111111111111" as Hex,
  planHash: "0x2222222222222222222222222222222222222222222222222222222222222222" as Hex,
  descriptorHash: "0x3333333333333333333333333333333333333333333333333333333333333333" as Hex,
  version: 1,
  attesterName: "KYZ Auditor Alpha",
  level: "L2",
  status: "attested" as const,
  attestedAt: "2026-05-01T00:00:00.000Z",
  proofHash: "0x4444444444444444444444444444444444444444444444444444444444444444" as Hex,
  proofUri: "ipfs://kyz-proof",
  attesterAccount: "0x0000000000000000000000000000000000001272" as const
};

describe("EIP-1271 signature verification", () => {
  it("accepts valid non-65-byte EIP-1271 contract signatures for ZhixuRecord and ZhixuAttestationRecord", async () => {
    const eip1271Verifier = createViemEip1271Verifier({
      getCode: async () => "0x60806040" as Hex,
      readContract: async () => EIP1271_MAGIC_VALUE
    });

    await assert.doesNotReject(() =>
      assertZhixuRecordSignature(BASE_ZHIXU_FIELDS, `0x${"ab".repeat(96)}`, {
        eip1271Verifier
      })
    );
    await assert.doesNotReject(() =>
      assertZhixuAttestationSignature(BASE_ZHIXU_ATTESTATION_FIELDS, `0x${"ab".repeat(96)}`, {
        eip1271Verifier
      })
    );
  });

  it("rejects EIP-1271 signatures when contract returns wrong magic value, has no code, or times out", async () => {
    const wrongMagicVerifier = createViemEip1271Verifier({
      getCode: async () => "0x60806040" as Hex,
      readContract: async () => "0xffffffff"
    });
    await assert.rejects(
      () =>
        assertZhixuRecordSignature(BASE_ZHIXU_FIELDS, `0x${"cd".repeat(96)}`, {
          eip1271Verifier: wrongMagicVerifier
        }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
    await assert.rejects(
      () =>
        assertZhixuAttestationSignature(BASE_ZHIXU_ATTESTATION_FIELDS, `0x${"cd".repeat(96)}`, {
          eip1271Verifier: wrongMagicVerifier
        }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );

    const noCodeVerifier = createViemEip1271Verifier({
      getCode: async () => "0x" as Hex,
      readContract: async () => EIP1271_MAGIC_VALUE
    });
    await assert.rejects(
      () =>
        assertZhixuRecordSignature(BASE_ZHIXU_FIELDS, `0x${"cd".repeat(96)}`, {
          eip1271Verifier: noCodeVerifier
        }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );

    const timeoutVerifier = createViemEip1271Verifier(
      {
        getCode: async () => "0x60806040" as Hex,
        readContract: () => new Promise(() => undefined)
      },
      { timeoutMs: 20 }
    );
    await assert.rejects(
      () =>
        assertZhixuRecordSignature(BASE_ZHIXU_FIELDS, `0x${"cd".repeat(96)}`, {
          eip1271Verifier: timeoutVerifier
        }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );

    const getCodeTimeoutVerifier = createViemEip1271Verifier(
      {
        getCode: () => new Promise(() => undefined),
        readContract: async () => EIP1271_MAGIC_VALUE
      },
      { timeoutMs: 20 }
    );
    await assert.rejects(
      () =>
        assertZhixuRecordSignature(BASE_ZHIXU_FIELDS, `0x${"cd".repeat(96)}`, {
          eip1271Verifier: getCodeTimeoutVerifier
        }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
  });

  it("rejects signatures exceeding 4KB", async () => {
    const oversizedSignature = `0x${"ef".repeat(4097)}`;
    const eip1271Verifier = createViemEip1271Verifier({
      getCode: async () => "0x60806040" as Hex,
      readContract: async () => EIP1271_MAGIC_VALUE
    });

    await assert.rejects(
      () =>
        assertZhixuRecordSignature(BASE_ZHIXU_FIELDS, oversizedSignature, {
          eip1271Verifier
        }),
      (error: unknown) =>
        error instanceof RegistrySignatureError && error.code === "registry_signature_invalid"
    );
  });
});
