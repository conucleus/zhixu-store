// Runtime validation for zhixu-store `/store/*` and `/admin/store/*` wire
// payloads backed by TypeBox Value.Check / Value.Errors (CSP-safe, no code
// generation). Pure on-chain nested fields delegate to
// @uvp-eth/chain-read-contract; any structural mismatch throws
// StoreReadContractError carrying the wire path of the first invalid field.

import type { Static, TSchema } from "@sinclair/typebox";
import { Value, type ValueError } from "@sinclair/typebox/value";
import {
  ChainReadContractError,
  decodeOrderDockLinkWire,
  decodePlanWire,
  decodeProvenanceWire,
  decodeReadMetaWire,
} from "@uvp-eth/chain-read-contract";
import { isAddress } from "viem";
import { StoreReadContractError } from "./errors.js";
import { ZERO_ADDRESS, ZERO_BYTES32, normalizeVisibilityPolicyRules } from "./registry.js";
import * as wire from "./store-wire.js";

export const decodeStoreSupplierProfileWire = (
  value: unknown,
  path = "profile",
): wire.StoreSupplierProfile => assertSchema(wire.StoreSupplierProfileSchema, value, path);

export const decodeStoreSupplierKybAttestationWire = (
  value: unknown,
  path = "kybAttestation",
): wire.StoreSupplierKybAttestation =>
  assertSchema(wire.StoreSupplierKybAttestationSchema, value, path);

export function decodeStoreDisclosureRequestTokenWire(
  value: unknown,
  path = "disclosureRequest",
): wire.StoreDisclosureRequestToken {
  const token = assertSchema(wire.StoreDisclosureRequestTokenSchema, value, path);
  if (!isAddress(token.viewer, { strict: false }) || token.viewer.toLowerCase() === ZERO_ADDRESS) {
    throw new StoreReadContractError(`${path}.viewer`, "must be a non-zero EVM address");
  }
  if (token.expiresAt <= token.issuedAt) {
    throw new StoreReadContractError(`${path}.expiresAt`, "must be greater than issuedAt");
  }
  return token;
}

export function decodeStoreDisclosureReceiptWire(
  value: unknown,
  path = "disclosureReceipt",
): wire.StoreDisclosureReceipt {
  const receipt = assertSchema(wire.StoreDisclosureReceiptSchema, value, path);
  assertDisclosureReceiptInvariants(receipt, path);
  return receipt;
}

export function decodeStoreDisclosureReceiptsResponse(
  body: unknown,
): wire.StoreDisclosureReceiptsResponse {
  const response = assertSchema(wire.StoreDisclosureReceiptsResponseSchema, body, "response");
  response.receipts.forEach((receipt, index) => {
    assertDisclosureReceiptInvariants(receipt, `response.receipts[${index}]`);
  });
  optionalReadMeta(response.meta);
  return response;
}

export function decodeStoreSupplierProjectionWire(
  value: unknown,
  path = "supplier",
): wire.StoreSupplierProjection {
  const supplier = assertSchema(wire.StoreSupplierProjectionSchema, value, path);
  decodeSupplierProvenances(supplier, path);
  return supplier;
}

export function decodeStoreSupplierResponse(body: unknown): wire.StoreSupplierResponse {
  const response = assertSchema(wire.StoreSupplierResponseSchema, body, "response");
  decodeSupplierProvenances(response.supplier, "response.supplier");
  if (response.disclosureReceipt !== undefined) {
    assertDisclosureReceiptInvariants(response.disclosureReceipt, "response.disclosureReceipt");
  }
  optionalReadMeta(response.meta);
  return response;
}

export function decodeStoreSuppliersResponse(body: unknown): wire.StoreSuppliersResponse {
  const response = assertSchema(wire.StoreSuppliersResponseSchema, body, "response");
  response.suppliers.forEach((supplier, index) => {
    decodeSupplierProvenances(supplier, `response.suppliers[${index}]`);
  });
  if (response.disclosureReceipt !== undefined) {
    assertDisclosureReceiptInvariants(response.disclosureReceipt, "response.disclosureReceipt");
  }
  optionalReadMeta(response.meta);
  return response;
}

export function decodeStoreComplianceProofPack(
  value: unknown,
  path = "proofPack",
): wire.StoreComplianceProofPack {
  const pack = assertSchema(wire.StoreComplianceProofPackSchema, value, path);
  pack.plans.forEach((plan, index) => {
    if (plan.descriptor !== undefined) {
      assertDescriptorHashBinding(plan.descriptor, `${path}.plans[${index}].descriptor`);
    }
  });
  decodeProofPackChainFields(pack, path);
  pack.disclosureReceipts.forEach((receipt, index) => {
    assertDisclosureReceiptInvariants(receipt, `${path}.disclosureReceipts[${index}]`);
  });
  return pack;
}

export function decodeStoreZhixuDescriptorWire(
  value: unknown,
  path = "descriptor",
): wire.StoreZhixuDescriptor {
  const descriptor = assertSchema(wire.StoreZhixuDescriptorSchema, value, path);
  assertDescriptorHashBinding(descriptor, path);
  return descriptor;
}

export const decodeStoreZhixuAttestationWire = (
  value: unknown,
  path = "zhixuAttestation",
): wire.StoreZhixuAttestation => assertSchema(wire.StoreZhixuAttestationSchema, value, path);

export function decodeStorePlanCatalogEntryWire(
  value: unknown,
  path = "plan",
): wire.StorePlanCatalogEntry {
  decodeChainField(() => decodePlanWire(value, path));
  const extra = assertSchema(wire.StorePlanCatalogEntryExtensionsSchema, value, path);
  if (extra.descriptor !== undefined) {
    assertDescriptorHashBinding(extra.descriptor, `${path}.descriptor`);
  }
  return value as wire.StorePlanCatalogEntry;
}

export function decodeStorePlansResponse(body: unknown): wire.StorePlansResponse {
  const response = assertSchema(wire.StorePlansResponseSchema, body, "response");
  response.plans.forEach((plan, index) => {
    decodeStorePlanCatalogEntryWire(plan, `response.plans[${index}]`);
  });
  optionalReadMeta(response.meta);
  return response;
}

export function decodeStorePlanResponse(body: unknown): wire.StorePlanResponse {
  const response = assertSchema(wire.StorePlanResponseSchema, body, "response");
  decodeStorePlanCatalogEntryWire(response.plan, "response.plan");
  optionalReadMeta(response.meta);
  return response;
}

export function decodeStoreVisibilityPolicyResponse(
  body: unknown,
): wire.StoreVisibilityPolicyResponse {
  const response = assertSchema(wire.StoreVisibilityPolicyResponseSchema, body, "response");
  assertVisibilityPolicyInvariants(response.policy, "response.policy");
  optionalReadMeta(response.meta);
  return response;
}

export const decodeStoreAdminZhixuRecordResponse = (
  body: unknown,
): wire.StoreAdminZhixuRecordResponse =>
  assertSchema(wire.StoreAdminZhixuRecordResponseSchema, body, "response");

export const decodeStoreAdminZhixuAttestationRecordResponse = (
  body: unknown,
): wire.StoreAdminZhixuAttestationRecordResponse =>
  assertSchema(wire.StoreAdminZhixuAttestationRecordResponseSchema, body, "response");

export function decodeStoreAdminVisibilityPolicyRecordResponse(
  body: unknown,
): wire.StoreAdminVisibilityPolicyRecordResponse {
  const response = assertSchema(
    wire.StoreAdminVisibilityPolicyRecordResponseSchema,
    body,
    "response",
  );
  assertVisibilityPolicyInvariants(response.record, "response.record");
  return response;
}

export const decodeStoreAdminSupplierProfileRecordResponse = (
  body: unknown,
): wire.StoreAdminSupplierProfileRecordResponse =>
  assertSchema(wire.StoreAdminSupplierProfileRecordResponseSchema, body, "response");

export const decodeStoreAdminSupplierKybAttestationRecordResponse = (
  body: unknown,
): wire.StoreAdminSupplierKybAttestationRecordResponse =>
  assertSchema(wire.StoreAdminSupplierKybAttestationRecordResponseSchema, body, "response");

function assertSchema<S extends TSchema>(
  schema: S,
  value: unknown,
  basePath: string,
): wire.DeepReadonly<Static<S>> {
  if (Value.Check(schema, value)) {
    return value as wire.DeepReadonly<Static<S>>;
  }
  const error = firstLeafError(Value.Errors(schema, value));
  const wirePath = error ? pointerToWirePath(basePath, error.path, value) : basePath;
  const problem = error?.message ?? "does not match wire schema";
  throw new StoreReadContractError(wirePath, problem);
}

function firstLeafError(errors: Iterable<ValueError>): ValueError | undefined {
  for (const error of errors) {
    if (error.errors.length === 0) {
      return error;
    }
    for (const branch of error.errors) {
      const nested = firstLeafError(branch);
      if (nested && nested.path.length > error.path.length) {
        return nested;
      }
    }
    return error;
  }
  return undefined;
}

function pointerToWirePath(basePath: string, pointer: string, value: unknown): string {
  if (pointer === "") {
    return basePath;
  }
  const segments = pointer.slice(1).split("/");
  let result = basePath;
  let current: unknown = value;
  for (const rawSegment of segments) {
    const segment = rawSegment.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(current) && /^\d+$/u.test(segment)) {
      result += `[${segment}]`;
      current = current[Number(segment)];
    } else {
      result += `.${segment}`;
      current =
        current !== null && typeof current === "object"
          ? (current as Record<string, unknown>)[segment]
          : undefined;
    }
  }
  return result;
}

function assertDisclosureReceiptInvariants(
  receipt: wire.StoreDisclosureReceipt,
  path: string,
): void {
  if (
    !isAddress(receipt.viewerAccount, { strict: false }) ||
    receipt.viewerAccount.toLowerCase() === ZERO_ADDRESS
  ) {
    throw new StoreReadContractError(`${path}.viewerAccount`, "must be a non-zero EVM address");
  }
  if (
    receipt.anchorer !== undefined &&
    (!isAddress(receipt.anchorer, { strict: false }) ||
      receipt.anchorer.toLowerCase() === ZERO_ADDRESS)
  ) {
    throw new StoreReadContractError(`${path}.anchorer`, "must be a non-zero EVM address");
  }
  if (receipt.expiresAt <= receipt.issuedAt) {
    throw new StoreReadContractError(`${path}.expiresAt`, "must be greater than issuedAt");
  }
}

function assertVisibilityPolicyInvariants(
  record: wire.StoreAdminVisibilityPolicyRecord,
  path: string,
): void {
  let canonicalRulesJson: string;
  try {
    canonicalRulesJson = JSON.stringify(normalizeVisibilityPolicyRules(record.rules));
  } catch (error) {
    const problem = error instanceof Error ? error.message : String(error);
    throw new StoreReadContractError(`${path}.rulesJson`, problem, { cause: error });
  }
  if (canonicalRulesJson !== record.rulesJson) {
    throw new StoreReadContractError(
      `${path}.rulesJson`,
      "must match canonical JSON encoding of rules",
    );
  }
}

function assertDescriptorHashBinding(descriptor: wire.StoreZhixuDescriptor, path: string): void {
  if (
    descriptor.descriptorUri !== undefined &&
    (descriptor.descriptorHash === undefined ||
      descriptor.descriptorHash.toLowerCase() === ZERO_BYTES32)
  ) {
    throw new StoreReadContractError(
      `${path}.descriptorHash`,
      "must be a non-zero 32-byte hex string when descriptorUri is present",
    );
  }
}

function decodeSupplierProvenances(supplier: wire.StoreSupplierProjection, path: string): void {
  if (supplier.registeredAt !== undefined) {
    decodeChainField(() => decodeProvenanceWire(supplier.registeredAt, `${path}.registeredAt`));
  }
  if (supplier.updatedAt !== undefined) {
    decodeChainField(() => decodeProvenanceWire(supplier.updatedAt, `${path}.updatedAt`));
  }
}

function decodeProofPackChainFields(pack: wire.StoreComplianceProofPack, path: string): void {
  pack.orders.forEach((order, orderIndex) => {
    const orderPath = `${path}.orders[${orderIndex}]`;
    if (order.registeredAt !== undefined) {
      decodeChainField(() => decodeProvenanceWire(order.registeredAt, `${orderPath}.registeredAt`));
    }
    order.milestones.forEach((milestone, milestoneIndex) => {
      decodeChainField(() =>
        decodeProvenanceWire(
          milestone.provenance,
          `${orderPath}.milestones[${milestoneIndex}].provenance`,
        ),
      );
    });
  });
  pack.dockLinks.forEach((link, index) => {
    decodeChainField(() => decodeOrderDockLinkWire(link, `${path}.dockLinks[${index}]`));
  });
  pack.documentFingerprints.forEach((fingerprint, index) => {
    decodeChainField(() =>
      decodeProvenanceWire(
        fingerprint.updatedAt,
        `${path}.documentFingerprints[${index}].updatedAt`,
      ),
    );
  });
}

function optionalReadMeta(meta: unknown): void {
  if (meta !== undefined) {
    decodeChainField(() => decodeReadMetaWire(meta, "response.meta"));
  }
}

function decodeChainField<T>(decode: () => T): T {
  try {
    return decode();
  } catch (error) {
    if (error instanceof ChainReadContractError) {
      const prefix = `chain read wire ${error.path}: `;
      const problem = error.message.startsWith(prefix)
        ? error.message.slice(prefix.length)
        : error.message;
      throw new StoreReadContractError(error.path, problem, { cause: error });
    }
    throw error;
  }
}
