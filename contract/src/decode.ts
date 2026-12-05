// Runtime validation for private zhixu-store `/admin/store/*` wire responses
// backed by TypeBox Value.Check / Value.Errors (CSP-safe, no code generation).
// Any structural mismatch throws StoreReadContractError from @uvp-eth/store-spec.

import { assertVisibilityPolicyInvariants, assertWireSchema } from "@uvp-eth/store-spec";
import * as wire from "./store-wire.js";

export const decodeStoreAdminZhixuRecordResponse = (
  body: unknown,
): wire.StoreAdminZhixuRecordResponse =>
  assertWireSchema(wire.StoreAdminZhixuRecordResponseSchema, body, "response");

export const decodeStoreAdminZhixuAttestationRecordResponse = (
  body: unknown,
): wire.StoreAdminZhixuAttestationRecordResponse =>
  assertWireSchema(wire.StoreAdminZhixuAttestationRecordResponseSchema, body, "response");

export function decodeStoreAdminVisibilityPolicyRecordResponse(
  body: unknown,
): wire.StoreAdminVisibilityPolicyRecordResponse {
  const response = assertWireSchema(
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
  assertWireSchema(wire.StoreAdminSupplierProfileRecordResponseSchema, body, "response");

export const decodeStoreAdminSupplierKybAttestationRecordResponse = (
  body: unknown,
): wire.StoreAdminSupplierKybAttestationRecordResponse =>
  assertWireSchema(wire.StoreAdminSupplierKybAttestationRecordResponseSchema, body, "response");
