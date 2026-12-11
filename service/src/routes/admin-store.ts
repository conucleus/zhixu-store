// Authenticated admin write routes (/admin/store/*): gates Store registry
// mutations via constant-time SHA-256 admin token verification while keeping
// all EIP-712 / EIP-1271 cryptographic signature verification inside
// PostgresZhixuRegistryStore.

import type {
  SignedSupplierKybAttestationRecordInput,
  SignedSupplierProfileRecordInput,
  SignedVisibilityPolicyRecordInput,
  SignedZhixuAttestationRecordInput,
  SignedZhixuRecordInput,
} from "@zhixu-store/registry";
import { authorizeAdminRequest } from "../admin-auth.js";
import {
  mapRegistryWriteError,
  methodNotAllowedPost,
  requireJsonObjectBody,
  resolveRouteChainId,
  type StoreApiRequest,
  type StoreRouteContext,
  type StoreRouteModule,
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
        return methodNotAllowedPost("/admin/store/* endpoints");
      }

      const auth = authorizeAdminRequest(request.headers, context.adminAuth);
      if (!auth.ok) {
        return auth.response;
      }

      const bodyCheck = requireJsonObjectBody(request.body);
      if (!bodyCheck.ok) {
        return bodyCheck.response;
      }

      const rawChainId = bodyCheck.body["chainId"];
      if (typeof rawChainId === "number" && Number.isSafeInteger(rawChainId) && rawChainId > 0) {
        const expectedChainId = await resolveRouteChainId(context);
        if (rawChainId !== expectedChainId) {
          return {
            status: 400,
            body: {
              error: "chain_id_mismatch",
              message: `request chainId (${rawChainId}) does not match store chainId (${expectedChainId})`,
              expectedChainId,
              actualChainId: rawChainId,
            },
          };
        }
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
        return mapRegistryWriteError(error);
      }
    },
  };
}
