// Write-side signature verification: a registration is accepted only from the wallet it names.

import { hashTypedData, verifyTypedData, type Address, type Hex } from "viem";
import {
  buildDisclosureRequestTypedData,
  buildSupplierKybAttestationRecordTypedData,
  buildSupplierProfileRecordTypedData,
  buildVisibilityPolicyRecordTypedData,
  buildZhixuRecordTypedData,
  type DisclosureRequestTypedDataInput
} from "@uvp-eth/protocol-bindings";
import { requireSignature } from "./canonical.js";
import { RegistrySignatureError } from "./errors.js";
import type {
  SupplierKybAttestationRecordFields,
  SupplierProfileRecordFields,
  VisibilityPolicyRecordFields,
  ZhixuRecordFields
} from "./types.js";

export const EIP1271_MAGIC_VALUE = "0x1626ba7e" as const;

export const EIP1271_ABI = [
  {
    type: "function",
    name: "isValidSignature",
    stateMutability: "view",
    inputs: [
      { name: "hash", type: "bytes32" },
      { name: "signature", type: "bytes" }
    ],
    outputs: [{ name: "magicValue", type: "bytes4" }]
  }
] as const;

export type Eip1271SignatureVerifier = (params: {
  readonly account: Address;
  readonly digest: Hex;
  readonly signature: Hex;
}) => Promise<boolean>;

export interface SignatureVerifyOptions {
  readonly eip1271Verifier?: Eip1271SignatureVerifier | undefined;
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
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const code = await publicClient.getCode({ address: account });
      if (!code || code === "0x") {
        return false;
      }
      const result = await Promise.race([
        publicClient.readContract({
          address: account,
          abi: EIP1271_ABI,
          functionName: "isValidSignature",
          args: [digest, signature]
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("EIP-1271 verification timed out")), timeoutMs);
        })
      ]);
      return typeof result === "string" && result.toLowerCase() === EIP1271_MAGIC_VALUE;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };
}

export async function assertZhixuRecordSignature(
  fields: ZhixuRecordFields,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const typed = buildZhixuRecordTypedData(fields);
  const valid = await verifySignature({
    address: typed.message.registeredBy,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature),
    eip1271Verifier: options?.eip1271Verifier
  });
  if (!valid) {
    throw new RegistrySignatureError("zhixu record signature does not match registeredBy");
  }
}

export async function assertSupplierProfileRecordSignature(
  fields: SupplierProfileRecordFields,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const typed = buildSupplierProfileRecordTypedData(fields);
  const valid = await verifySignature({
    address: typed.message.registeredBy,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature),
    eip1271Verifier: options?.eip1271Verifier
  });
  if (!valid) {
    throw new RegistrySignatureError("supplier profile record signature does not match registeredBy");
  }
}

export async function assertSupplierKybAttestationRecordSignature(
  fields: SupplierKybAttestationRecordFields,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const typed = buildSupplierKybAttestationRecordTypedData(fields);
  const valid = await verifySignature({
    address: typed.message.registrarAccount,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature),
    eip1271Verifier: options?.eip1271Verifier
  });
  if (!valid) {
    throw new RegistrySignatureError(
      "supplier kyb attestation record signature does not match registrarAccount"
    );
  }
}

export async function assertVisibilityPolicyRecordSignature(
  fields: VisibilityPolicyRecordFields,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const typed = buildVisibilityPolicyRecordTypedData(fields);
  const valid = await verifySignature({
    address: typed.message.registeredBy,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature),
    eip1271Verifier: options?.eip1271Verifier
  });
  if (!valid) {
    throw new RegistrySignatureError(
      "visibility policy record signature does not match registeredBy"
    );
  }
}

export async function assertDisclosureRequestSignature(
  fields: DisclosureRequestTypedDataInput,
  signature: string,
  options?: SignatureVerifyOptions
): Promise<void> {
  const typed = buildDisclosureRequestTypedData(fields);
  const valid = await verifySignature({
    address: typed.message.viewer,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature),
    eip1271Verifier: options?.eip1271Verifier
  });
  if (!valid) {
    throw new RegistrySignatureError("disclosure request signature does not match viewer");
  }
}

async function verifySignature(parameters: {
  readonly address: Address;
  readonly domain: Parameters<typeof verifyTypedData>[0]["domain"];
  readonly types: Parameters<typeof verifyTypedData>[0]["types"];
  readonly primaryType: string;
  readonly message: Parameters<typeof verifyTypedData>[0]["message"];
  readonly signature: Hex;
  readonly eip1271Verifier?: Eip1271SignatureVerifier | undefined;
}): Promise<boolean> {
  const { eip1271Verifier, ...typedDataParams } = parameters;
  if (typedDataParams.signature.length === 132) {
    try {
      if (await verifyTypedData(typedDataParams)) {
        return true;
      }
    } catch (error) {
      if (!eip1271Verifier) {
        throw new RegistrySignatureError("typed-data signature could not be verified", { cause: error });
      }
    }
  }
  if (!eip1271Verifier) {
    return false;
  }
  const digest = hashTypedData(typedDataParams);
  return await eip1271Verifier({
    account: typedDataParams.address,
    digest,
    signature: typedDataParams.signature
  });
}
