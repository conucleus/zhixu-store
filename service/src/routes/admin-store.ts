// Authenticated admin write routes (/admin/store/*): gates Store registry
// mutations via constant-time SHA-256 admin token verification while keeping
// all EIP-712 / EIP-1271 cryptographic signature verification inside
// PostgresZhixuRegistryStore.

import {
  RegistryEntryConflictError,
  RegistrySignatureError,
  RegistryValidationError,
  type SignedSupplierKybAttestationRecordInput,
  type SignedSupplierProfileRecordInput,
  type SignedVisibilityPolicyRecordInput,
  type SignedZhixuAttestationRecordInput,
  type SignedZhixuRecordInput,
} from "@zhixu-store/registry";
import { authorizeAdminRequest } from "../admin-auth.js";
import type {
  StoreApiRequest,
  StoreApiResponse,
  StoreRouteContext,
  StoreRouteModule,
} from "../route-context.js";

const ADMIN_ZHIXU_RECORDS_PATH = "/admin/store/zhixu-records";
const ADMIN_ZHIXU_ATTESTATIONS_PATH = "/admin/store/zhixu-attestations";
const ADMIN_VISIBILITY_POLICIES_PATH = "/admin/store/visibility-policies";
const ADMIN_SUPPLIER_PROFILES_PATH = "/admin/store/supplier-profiles";
const ADMIN_SUPPLIER_KYB_ATTESTATIONS_PATH = "/admin/store/supplier-kyb-attestations";

const ADMIN_WRITE_PATHS = new Set([
  ADMIN_ZHIXU_RECORDS_PATH,
  ADMIN_ZHIXU_ATTESTATIONS_PATH,
  ADMIN_VISIBILITY_POLICIES_PATH,
  ADMIN_SUPPLIER_PROFILES_PATH,
  ADMIN_SUPPLIER_KYB_ATTESTATIONS_PATH,
]);

export function createAdminStoreRouteModule(): StoreRouteModule {
  return {
    async handle(request: StoreApiRequest, context: StoreRouteContext) {
      if (!ADMIN_WRITE_PATHS.has(request.pathname)) {
        return undefined;
      }
      if (request.method !== "POST") {
        return {
          status: 405,
          headers: { allow: "POST, OPTIONS" },
          body: {
            error: "method_not_allowed",
            message: "only POST is supported on /admin/store/* endpoints",
          },
        };
      }

      const auth = authorizeAdminRequest(request.headers, context.adminAuth);
      if (!auth.ok) {
        return auth.response;
      }

      if (
        request.body === null ||
        typeof request.body !== "object" ||
        Array.isArray(request.body)
      ) {
        return {
          status: 400,
          body: {
            error: "invalid_request_body",
            message: "request body must be a JSON object",
          },
        };
      }

      try {
        let record: unknown;
        switch (request.pathname) {
          case ADMIN_ZHIXU_RECORDS_PATH:
            record = await context.registry.registerZhixuRecord(
              request.body as SignedZhixuRecordInput,
            );
            break;
          case ADMIN_ZHIXU_ATTESTATIONS_PATH:
            record = await context.registry.registerZhixuAttestation(
              request.body as SignedZhixuAttestationRecordInput,
            );
            break;
          case ADMIN_VISIBILITY_POLICIES_PATH:
            record = await context.registry.registerVisibilityPolicy(
              request.body as SignedVisibilityPolicyRecordInput,
            );
            break;
          case ADMIN_SUPPLIER_PROFILES_PATH:
            record = await context.registry.registerSupplierProfile(
              request.body as SignedSupplierProfileRecordInput,
            );
            break;
          case ADMIN_SUPPLIER_KYB_ATTESTATIONS_PATH:
            record = await context.registry.registerSupplierKybAttestation(
              request.body as SignedSupplierKybAttestationRecordInput,
            );
            break;
        }
        return {
          status: 201,
          body: { record },
        };
      } catch (error) {
        return mapAdminWriteError(error);
      }
    },
  };
}

function mapAdminWriteError(error: unknown): StoreApiResponse {
  if (error instanceof RegistryValidationError) {
    return {
      status: 400,
      body: {
        error: error.code,
        message: error.message || "invalid registry record input",
      },
    };
  }
  if (error instanceof RegistrySignatureError) {
    return {
      status: 400,
      body: {
        error: error.code,
        message: error.message || "invalid registry record signature",
      },
    };
  }
  if (error instanceof RegistryEntryConflictError) {
    return {
      status: 409,
      body: {
        error: error.code,
        message: error.message,
        key: error.key,
      },
    };
  }
  throw error;
}
