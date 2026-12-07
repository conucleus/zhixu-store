// Write-side signature verification: a registration is accepted only from the wallet it names.

import { hashTypedData, verifyTypedData, type Address, type Hex } from "viem";
import {
  EIP1271_ABI,
  EIP1271_MAGIC_VALUE,
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildVisibilityPolicyRecordTypedData,
  buildZhixuAttestationRecordTypedData,
  buildZhixuRecordTypedData,
  normalizeDisclosureRequestTypedDataInput,
  type DisclosureRequestTypedDataInput,
  type DisclosureScope
} from "@uvp-eth/store-spec";
import { requireSignature } from "./canonical.js";
import { Eip1271RpcError, RegistrySignatureError } from "./errors.js";
import type {
  SupplierKybAttestationRecordFields,
  SupplierProfileRecordFields,
  VisibilityPolicyRecordFields,
  ZhixuAttestationRecordFields,
  ZhixuRecordFields
} from "./types.js";

export type Eip1271SignatureVerifier = (params: {
  readonly account: Address;
  readonly digest: Hex;
  readonly signature: Hex;
}) => Promise<boolean>;

export interface SignatureVerifyOptions {
  readonly eip1271Verifier?: Eip1271SignatureVerifier | undefined;
}

declare const VERIFIED_DISCLOSURE_REQUEST_BRAND: unique symbol;

export interface VerifiedDisclosureRequest {
  readonly [VERIFIED_DISCLOSURE_REQUEST_BRAND]: true;
  readonly chainId: number;
  readonly viewer: Address;
  readonly targetSid: Hex;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly scope: DisclosureScope;
  readonly purpose: string;
  readonly nonce: Hex;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly signature: Hex;
}

type VerifiedSignatureOrigin = "eoa" | Eip1271SignatureVerifier;

const verifiedDisclosureRequests = new WeakMap<
  VerifiedDisclosureRequest,
  VerifiedSignatureOrigin
>();

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("EIP-1271 verification timed out")), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

const CONTRACT_REVERT_ERROR_NAMES = new Set([
  "ContractFunctionRevertedError",
  "ExecutionRevertedError",
  "ContractFunctionZeroDataError",
  "AbiDecodingZeroDataError",
]);

export function isContractRevertError(error: unknown): boolean {
  const visited = new Set<unknown>();
  let current: unknown = error;
  while (current && typeof current === "object" && !visited.has(current)) {
    visited.add(current);
    const record = current as {
      readonly name?: unknown;
      readonly code?: unknown;
      readonly message?: unknown;
      readonly shortMessage?: unknown;
      readonly cause?: unknown;
    };
    if (typeof record.name === "string" && CONTRACT_REVERT_ERROR_NAMES.has(record.name)) {
      return true;
    }
    if (record.code === 3) {
      return true;
    }
    if (
      typeof record.shortMessage === "string" &&
      /execution reverted|returned no data/iu.test(record.shortMessage)
    ) {
      return true;
    }
    if (
      typeof record.message === "string" &&
      /execution reverted|returned no data/iu.test(record.message)
    ) {
      return true;
    }
    current = record.cause;
  }
  return false;
}

export function createViemEip1271Verifier(
  publicClient: {
    getCode(args: { address: Address }): Promise<Hex | undefined>;
    readContract(args: {
      address: Address;
      abi: typeof EIP1271_ABI;
      functionName: "isValidSignature";
      args: readonly [Hex, Hex];
    }): Promise<unknown>;
  },
  options?: { readonly timeoutMs?: number }
): Eip1271SignatureVerifier {
  const timeoutMs = options?.timeoutMs ?? 3000;
  return async ({ account, digest, signature }) => {
    let code: Hex | undefined;
    try {
      code = await withTimeout(publicClient.getCode({ address: account }), timeoutMs);
    } catch (error) {
      throw new Eip1271RpcError("EIP-1271 getCode RPC failed", { cause: error });
    }
    if (!code || code === "0x") {
      return false;
    }
    try {
      const result = await withTimeout(
        publicClient.readContract({
          address: account,
          abi: EIP1271_ABI,
          functionName: "isValidSignature",
          args: [digest, signature]
        }),
        timeoutMs
      );
      return typeof result === "string" && result.toLowerCase() === EIP1271_MAGIC_VALUE;
    } catch (error) {
      if (isContractRevertError(error)) {
        return false;
      }
      throw new Eip1271RpcError("EIP-1271 isValidSignature RPC failed", { cause: error });
    }
  };
}

async function assertTypedDataSignature(
  typed: {
    readonly domain: Parameters<typeof verifyTypedData>[0]["domain"];
    readonly types: Parameters<typeof verifyTypedData>[0]["types"];
    readonly primaryType: string;
    readonly message: Parameters<typeof verifyTypedData>[0]["message"];
  },
  address: Address,
  signature: string,
  errorMessage: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const valid = await verifySignature({
    address,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature),
    eip1271Verifier: options?.eip1271Verifier
  });
  if (!valid) {
    throw new RegistrySignatureError(errorMessage);
  }
}

export function assertZhixuRecordSignature(
  fields: ZhixuRecordFields,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const typed = buildZhixuRecordTypedData(fields);
  return assertTypedDataSignature(
    typed,
    typed.message.registeredBy,
    signature,
    "zhixu record signature does not match registeredBy",
    options
  );
}

export function assertZhixuAttestationSignature(
  fields: ZhixuAttestationRecordFields,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const typed = buildZhixuAttestationRecordTypedData(fields);
  return assertTypedDataSignature(
    typed,
    typed.message.attesterAccount,
    signature,
    "zhixu attestation record signature does not match attesterAccount",
    options
  );
}

export function assertSupplierProfileRecordSignature(
  fields: SupplierProfileRecordFields,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const typed = buildSupplierProfileRecordTypedData(fields);
  return assertTypedDataSignature(
    typed,
    typed.message.registeredBy,
    signature,
    "supplier profile record signature does not match registeredBy",
    options
  );
}

export function assertSupplierKybAttestationRecordSignature(
  fields: SupplierKybAttestationRecordFields,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const typed = buildSupplierKybAttestationRecordTypedData(fields);
  return assertTypedDataSignature(
    typed,
    typed.message.registrarAccount,
    signature,
    "supplier kyb attestation record signature does not match registrarAccount",
    options
  );
}

export function assertVisibilityPolicyRecordSignature(
  fields: VisibilityPolicyRecordFields,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const typed = buildVisibilityPolicyRecordTypedData(fields);
  return assertTypedDataSignature(
    typed,
    typed.message.registeredBy,
    signature,
    "visibility policy record signature does not match registeredBy",
    options
  );
}

export async function verifyDisclosureRequestSignature(
  fields: DisclosureRequestTypedDataInput,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<VerifiedDisclosureRequest> {
  const normalized = normalizeDisclosureRequestTypedDataInput(fields);
  const normalizedSignature = requireSignature(signature);
  const typed = buildDisclosureRequestTypedData(normalized);
  const origin = await verifySignature({
    address: typed.message.viewer,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: normalizedSignature,
    eip1271Verifier: options?.eip1271Verifier
  });
  if (!origin) {
    throw new RegistrySignatureError("disclosure request signature does not match viewer");
  }
  const verified = Object.freeze({
    ...normalized,
    signature: normalizedSignature
  }) as VerifiedDisclosureRequest;
  verifiedDisclosureRequests.set(verified, origin);
  return verified;
}

export function matchesVerifiedDisclosureRequest(
  verified: VerifiedDisclosureRequest | undefined,
  fields: {
    readonly chainId: number;
    readonly viewerAccount: Address;
    readonly targetSid: Hex;
    readonly planId: Hex;
    readonly orderId: Hex;
    readonly scope: DisclosureScope;
    readonly purpose: string;
    readonly nonce: Hex;
    readonly issuedAt: number;
    readonly expiresAt: number;
    readonly viewerSignature: Hex;
  },
  expectedEip1271Verifier?: Eip1271SignatureVerifier
): boolean {
  if (!verified) {
    return false;
  }
  const origin = verifiedDisclosureRequests.get(verified);
  if (origin === undefined) {
    return false;
  }
  if (
    origin !== "eoa" &&
    (expectedEip1271Verifier === undefined || origin !== expectedEip1271Verifier)
  ) {
    return false;
  }
  return (
    verified.chainId === fields.chainId &&
    verified.viewer === fields.viewerAccount &&
    verified.targetSid === fields.targetSid &&
    verified.planId === fields.planId &&
    verified.orderId === fields.orderId &&
    verified.scope === fields.scope &&
    verified.purpose === fields.purpose &&
    verified.nonce === fields.nonce &&
    verified.issuedAt === fields.issuedAt &&
    verified.expiresAt === fields.expiresAt &&
    verified.signature === fields.viewerSignature
  );
}

async function verifySignature(parameters: {
  readonly address: Address;
  readonly domain: Parameters<typeof verifyTypedData>[0]["domain"];
  readonly types: Parameters<typeof verifyTypedData>[0]["types"];
  readonly primaryType: string;
  readonly message: Parameters<typeof verifyTypedData>[0]["message"];
  readonly signature: Hex;
  readonly eip1271Verifier?: Eip1271SignatureVerifier | undefined;
}): Promise<VerifiedSignatureOrigin | undefined> {
  const { eip1271Verifier, ...typedDataParams } = parameters;
  if (typedDataParams.signature.length === 132) {
    try {
      if (await verifyTypedData(typedDataParams)) {
        return "eoa";
      }
    } catch (error) {
      if (!eip1271Verifier) {
        throw new RegistrySignatureError("typed-data signature could not be verified", { cause: error });
      }
    }
  }
  if (!eip1271Verifier) {
    return undefined;
  }
  const digest = hashTypedData(typedDataParams);
  const valid = await eip1271Verifier({
    account: typedDataParams.address,
    digest,
    signature: typedDataParams.signature
  });
  return valid ? eip1271Verifier : undefined;
}
