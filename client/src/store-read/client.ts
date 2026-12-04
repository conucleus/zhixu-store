// Typed browser-safe HTTP client for @zhixu-store/service `/store/*`
// endpoints: supplier profiles/KYB, plan catalog descriptors/KYZ attestations,
// visibility policies (read + signed mirror write), and disclosure receipts.
// Store wire DTOs and runtime decoders are single-sourced in
// @zhixu-store/contract; pure on-chain field types are imported unidirectionally
// from @uvp-eth/chain-read-contract.

import {
  UVP_DISCLOSURE_REQUEST_HEADER,
  decodeStoreAdminVisibilityPolicyRecordResponse,
  decodeStoreDisclosureReceiptsResponse,
  decodeStorePlanResponse,
  decodeStorePlansResponse,
  decodeStoreSupplierResponse,
  decodeStoreSuppliersResponse,
  decodeStoreVisibilityPolicyResponse,
  encodeDisclosureRequestHeader,
  type SignedVisibilityPolicyRecordWireInput,
  type StoreAdminVisibilityPolicyRecord,
  type StoreDisclosureReceipt,
  type StoreDisclosureRequestToken,
  type StorePlanCatalogEntry,
  type StoreSupplierProjection,
  type StoreSupplierResponse,
  type StoreSuppliersResponse,
} from "@zhixu-store/contract";
import {
  StoreReadError,
  createStoreHttpTransport,
  formatBlockParam,
  parseCsvFilter,
  withQuery,
  type StoreReadErrorCode,
  type StoreReadErrorOptions,
  type StoreReadFetcher,
  type StoreReadFreshnessOptions,
  type StoreReadHttpResponse,
  type StoreReadRequestInit,
} from "../shared/http-read.js";

export {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  StoreReadContractError,
  UVP_DISCLOSURE_REQUEST_HEADER,
  encodeDisclosureRequestHeader,
} from "@zhixu-store/contract";

export type {
  SignedVisibilityPolicyRecordWireInput,
  StoreAdminVisibilityPolicyRecord,
  StoreComplianceProofDocumentFingerprint,
  StoreComplianceProofMilestone,
  StoreComplianceProofOrder,
  StoreComplianceProofPack,
  StoreComplianceProofParticipant,
  StoreComplianceProofParticipantRole,
  StoreComplianceProofPlan,
  StoreDisclosureReceipt,
  StoreDisclosureReceiptsResponse,
  StoreDisclosureRequestToken,
  StorePlanCatalogEntry,
  StorePlanResponse,
  StorePlansResponse,
  StoreSupplierKybAttestation,
  StoreSupplierProfile,
  StoreSupplierProjection,
  StoreSupplierResponse,
  StoreSuppliersResponse,
  StoreVisibilityPolicyResponse,
  StoreZhixuAttestation,
  StoreZhixuDescriptor,
} from "@zhixu-store/contract";

export type {
  ChainOnChainPlan,
  ChainOrderDockLink,
  ChainProvenance,
  ChainSupplierOnChainStatus,
} from "@uvp-eth/chain-read-contract";

export { StoreReadError };
export type {
  StoreReadErrorCode,
  StoreReadErrorOptions,
  StoreReadFetcher,
  StoreReadFreshnessOptions,
  StoreReadHttpResponse,
  StoreReadRequestInit,
};

export interface CreateStoreReadClientOptions {
  readonly baseUrl: string;
  readonly fetcher?: StoreReadFetcher;
  readonly timeoutMs?: number;
}

export interface StoreSuppliersQuery extends StoreReadFreshnessOptions {
  readonly sids?: readonly string[];
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly registrars?: readonly string[];
  readonly activeOnly?: boolean;
  readonly planId?: string;
  readonly orderId?: string;
  readonly disclosureRequest?: StoreDisclosureRequestToken | string;
}

export interface StoreSupplierReadOptions extends StoreReadFreshnessOptions {
  readonly registrars?: readonly string[];
  readonly planId?: string;
  readonly orderId?: string;
  readonly disclosureRequest?: StoreDisclosureRequestToken | string;
}

export interface StoreDisclosureReceiptsOptions extends StoreReadFreshnessOptions {
  readonly disclosureRequest: StoreDisclosureRequestToken | string;
  readonly limit?: number;
}

export interface StorePlansQuery extends StoreReadFreshnessOptions {
  readonly planIds?: readonly string[];
  readonly publishers?: readonly string[];
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly attesters?: readonly string[];
  readonly attestedOnly?: boolean;
  readonly asOf?: string;
}

export interface StorePlanReadOptions extends StoreReadFreshnessOptions {
  readonly attesters?: readonly string[];
  readonly asOf?: string;
}

export interface StoreReadClient {
  listSuppliers(query?: StoreSuppliersQuery): Promise<readonly StoreSupplierProjection[]>;
  listSuppliersWithReceipt(query?: StoreSuppliersQuery): Promise<StoreSuppliersResponse>;
  getSupplier(
    sid: string,
    options?: StoreSupplierReadOptions,
  ): Promise<StoreSupplierProjection | undefined>;
  getSupplierWithReceipt(
    sid: string,
    options?: StoreSupplierReadOptions,
  ): Promise<StoreSupplierResponse | undefined>;
  listDisclosureReceipts(
    sid: string,
    options: StoreDisclosureReceiptsOptions,
  ): Promise<readonly StoreDisclosureReceipt[]>;
  listPlans(query?: StorePlansQuery): Promise<readonly StorePlanCatalogEntry[]>;
  getPlan(
    planId: string,
    options?: StorePlanReadOptions,
  ): Promise<StorePlanCatalogEntry | undefined>;
  getVisibilityPolicy(
    planId: string,
    options?: StoreReadFreshnessOptions,
  ): Promise<StoreAdminVisibilityPolicyRecord | undefined>;
  mirrorVisibilityPolicy(
    input: SignedVisibilityPolicyRecordWireInput,
  ): Promise<StoreAdminVisibilityPolicyRecord>;
}

export function createStoreReadClient(options: CreateStoreReadClientOptions): StoreReadClient {
  const transport = createStoreHttpTransport(options);

  return {
    async listSuppliers(query) {
      return (await this.listSuppliersWithReceipt(query)).suppliers;
    },
    async listSuppliersWithReceipt(query) {
      const sids = parseCsvFilter(query?.sids);
      if (sids.kind === "empty") {
        return { suppliers: [] };
      }
      const registrars = parseCsvFilter(query?.registrars);
      const pathname = withQuery("/store/suppliers", [
        ["sids", sids.value],
        ["region", query?.region],
        ["category", query?.category],
        ["capability", query?.capability],
        ["registrars", registrars.value],
        ["activeOnly", query?.activeOnly === undefined ? undefined : String(query.activeOnly)],
        ["planId", query?.planId],
        ["orderId", query?.orderId],
        ["minBlock", formatBlockParam(query?.minBlock)],
      ]);
      const body = await transport.request(
        pathname,
        disclosureRequestHeaders(query?.disclosureRequest),
      );
      const response = transport.parseWire("suppliers", () => decodeStoreSuppliersResponse(body));
      return registrars.kind === "empty"
        ? {
            ...response,
            suppliers: response.suppliers.map((supplier) => ({
              ...supplier,
              kybAttestations: [],
            })),
          }
        : response;
    },
    async getSupplier(sid, options) {
      return (await this.getSupplierWithReceipt(sid, options))?.supplier;
    },
    async getSupplierWithReceipt(sid, options) {
      const registrars = parseCsvFilter(options?.registrars);
      const pathname = withQuery(`/store/suppliers/${encodeURIComponent(sid)}`, [
        ["registrars", registrars.value],
        ["planId", options?.planId],
        ["orderId", options?.orderId],
        ["minBlock", formatBlockParam(options?.minBlock)],
      ]);
      const body = await transport.requestOptional(
        pathname,
        disclosureRequestHeaders(options?.disclosureRequest),
      );
      if (body === undefined) {
        return undefined;
      }
      const response = transport.parseWire("supplier", () => decodeStoreSupplierResponse(body));
      return registrars.kind === "empty"
        ? {
            ...response,
            supplier: { ...response.supplier, kybAttestations: [] },
          }
        : response;
    },
    async listDisclosureReceipts(sid, options) {
      const pathname = withQuery(
        `/store/suppliers/${encodeURIComponent(sid)}/disclosure-receipts`,
        [
          ["limit", options.limit === undefined ? undefined : String(options.limit)],
          ["minBlock", formatBlockParam(options.minBlock)],
        ],
      );
      const body = await transport.request(
        pathname,
        disclosureRequestHeaders(options.disclosureRequest),
      );
      return transport.parseWire(
        "disclosure-receipts",
        () => decodeStoreDisclosureReceiptsResponse(body).receipts,
      );
    },
    async listPlans(query) {
      const planIds = parseCsvFilter(query?.planIds);
      if (planIds.kind === "empty") {
        return [];
      }
      const publishers = parseCsvFilter(query?.publishers);
      if (publishers.kind === "empty") {
        return [];
      }
      const attesters = parseCsvFilter(query?.attesters);
      if (attesters.kind === "empty" && query?.attestedOnly === true) {
        return [];
      }
      const pathname = withQuery("/store/plans", [
        ["planIds", planIds.value],
        ["publishers", publishers.value],
        ["region", query?.region],
        ["category", query?.category],
        ["capability", query?.capability],
        ["attesters", attesters.value],
        ["attestedOnly", query?.attestedOnly === undefined ? undefined : String(query.attestedOnly)],
        ["asOf", query?.asOf],
        ["minBlock", formatBlockParam(query?.minBlock)],
      ]);
      const body = await transport.request(pathname);
      const plans = transport.parseWire("plans", () => decodeStorePlansResponse(body).plans);
      return attesters.kind === "empty"
        ? plans.map((plan) => ({ ...plan, attestations: [] }))
        : plans;
    },
    async getPlan(planId, options) {
      const attesters = parseCsvFilter(options?.attesters);
      const pathname = withQuery(`/store/plans/${encodeURIComponent(planId)}`, [
        ["attesters", attesters.value],
        ["asOf", options?.asOf],
        ["minBlock", formatBlockParam(options?.minBlock)],
      ]);
      const body = await transport.requestOptional(pathname);
      if (body === undefined) {
        return undefined;
      }
      const plan = transport.parseWire("plan", () => decodeStorePlanResponse(body).plan);
      return attesters.kind === "empty" ? { ...plan, attestations: [] } : plan;
    },
    async getVisibilityPolicy(planId, options) {
      const pathname = withQuery(
        `/store/plans/${encodeURIComponent(planId)}/visibility-policy`,
        [["minBlock", formatBlockParam(options?.minBlock)]],
      );
      const body = await transport.requestOptional(pathname);
      return body === undefined
        ? undefined
        : transport.parseWire(
            "visibility-policy",
            () => decodeStoreVisibilityPolicyResponse(body).policy,
          );
    },
    async mirrorVisibilityPolicy(input) {
      const body = await transport.postJson("/store/visibility-policies", input);
      return transport.parseWire(
        "visibility-policy",
        () => decodeStoreAdminVisibilityPolicyRecordResponse(body).record,
      );
    },
  };
}

function disclosureRequestHeaders(
  disclosureRequest: StoreDisclosureRequestToken | string | undefined,
): Readonly<Record<string, string>> | undefined {
  if (disclosureRequest === undefined) {
    return undefined;
  }
  const encoded =
    typeof disclosureRequest === "string"
      ? disclosureRequest.trim()
      : encodeDisclosureRequestHeader(disclosureRequest);
  return encoded.length > 0 ? { [UVP_DISCLOSURE_REQUEST_HEADER]: encoded } : undefined;
}
