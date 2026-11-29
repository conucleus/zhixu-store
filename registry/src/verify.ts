// Write-side signature verification: a registration is accepted only from the wallet it names.

import { verifyTypedData, type Hex } from "viem";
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

export async function assertZhixuRecordSignature(fields: ZhixuRecordFields, signature: string): Promise<void> {
  const typed = buildZhixuRecordTypedData(fields);
  const valid = await verifySignature({
    address: typed.message.registeredBy,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature)
  });
  if (!valid) {
    throw new RegistrySignatureError("zhixu record signature does not match registeredBy");
  }
}

export async function assertSupplierProfileRecordSignature(
  fields: SupplierProfileRecordFields,
  signature: string
): Promise<void> {
  const typed = buildSupplierProfileRecordTypedData(fields);
  const valid = await verifySignature({
    address: typed.message.registeredBy,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature)
  });
  if (!valid) {
    throw new RegistrySignatureError("supplier profile record signature does not match registeredBy");
  }
}

export async function assertSupplierKybAttestationRecordSignature(
  fields: SupplierKybAttestationRecordFields,
  signature: string
): Promise<void> {
  const typed = buildSupplierKybAttestationRecordTypedData(fields);
  const valid = await verifySignature({
    address: typed.message.registrarAccount,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature)
  });
  if (!valid) {
    throw new RegistrySignatureError(
      "supplier kyb attestation record signature does not match registrarAccount"
    );
  }
}

export async function assertVisibilityPolicyRecordSignature(
  fields: VisibilityPolicyRecordFields,
  signature: string
): Promise<void> {
  const typed = buildVisibilityPolicyRecordTypedData(fields);
  const valid = await verifySignature({
    address: typed.message.registeredBy,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature)
  });
  if (!valid) {
    throw new RegistrySignatureError(
      "visibility policy record signature does not match registeredBy"
    );
  }
}

export async function assertDisclosureRequestSignature(
  fields: DisclosureRequestTypedDataInput,
  signature: string
): Promise<void> {
  const typed = buildDisclosureRequestTypedData(fields);
  const valid = await verifySignature({
    address: typed.message.viewer,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
    signature: requireSignature(signature)
  });
  if (!valid) {
    throw new RegistrySignatureError("disclosure request signature does not match viewer");
  }
}

async function verifySignature(parameters: {
  readonly address: `0x${string}`;
  readonly domain: Parameters<typeof verifyTypedData>[0]["domain"];
  readonly types: Parameters<typeof verifyTypedData>[0]["types"];
  readonly primaryType: string;
  readonly message: Parameters<typeof verifyTypedData>[0]["message"];
  readonly signature: Hex;
}): Promise<boolean> {
  try {
    return await verifyTypedData(parameters);
  } catch (error) {
    throw new RegistrySignatureError("typed-data signature could not be verified", { cause: error });
  }
}
