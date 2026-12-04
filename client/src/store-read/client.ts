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
  parseErrorBody,
  readBody,
  serverErrorCodeFromRecord,
  validateHttpBaseUrl,
  validatePositiveTimeoutMs,
  withQuery,
  type StoreReadErrorCode,
  type StoreReadErrorOptions,
  type StoreReadFreshnessOptions,
  type StoreReadHttpResponse,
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
  StoreDisclosureScope,
  StorePlanCatalogEntry,
  StorePlanResponse,
  StorePlansResponse,
  StoreSupplierKybAttestation,
  StoreSupplierProfile,
  StoreSupplierProfileVisibility,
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
  ChainProjectionReadStatus,
  ChainProjectionScope,
  ChainProvenance,
  ChainReadMeta,
  ChainReadServedBy,
  ChainSupplierOnChainStatus,
} from "@uvp-eth/chain-read-contract";

export { StoreReadError };
export type {
  StoreReadErrorCode,
  StoreReadErrorOptions,
  StoreReadFreshnessOptions,
  StoreReadHttpResponse,
};

export interface StoreReadRequestInit {
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal: AbortSignal;
}

export type StoreReadFetcher = (
  url: string,
  init: StoreReadRequestInit,
) => Promise<StoreReadHttpResponse>;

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

const defaultStoreReadFetcher: StoreReadFetcher = (url, init) =>
  fetch(url, {
    method: init.method,
    headers: init.headers,
    signal: init.signal,
    ...(init.body !== undefined ? { body: init.body } : {}),
  });

export function createStoreReadClient(
  options: CreateStoreReadClientOptions,
): StoreReadClient {
  const fetcher: StoreReadFetcher = options.fetcher ?? defaultStoreReadFetcher;
  const transport = createStoreHttpTransport({
    baseUrl: options.baseUrl,
    fetcher,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  const baseUrl = validateHttpBaseUrl(options.baseUrl);
  const timeoutMs = validatePositiveTimeoutMs(options.timeoutMs);

  async function postJson(pathname: string, payload: unknown): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    const timeoutError = (cause?: unknown): StoreReadError =>
      new StoreReadError(
        "timeout",
        `store read timed out after ${timeoutMs}ms (request or response body): POST ${pathname}`,
        cause === undefined ? { retryable: true } : { retryable: true, cause },
      );

    try {
      let response: StoreReadHttpResponse;
      try {
        response = await fetcher(`${baseUrl}${pathname}`, {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) {
          throw timeoutError(error);
        }
        throw new StoreReadError("transport", `store read transport failed: POST ${pathname}`, {
          retryable: true,
          cause: error,
        });
      }

      let text: string;
      try {
        text = await readBody(response, controller.signal);
      } catch (error) {
        if (timedOut) {
          throw timeoutError(error);
        }
        throw new StoreReadError(
          "transport",
          `store read response body could not be read: POST ${pathname}`,
          { retryable: true, cause: error },
        );
      }
      if (timedOut) {
        throw timeoutError();
      }

      if (!response.ok) {
        const parsedError = parseErrorBody(text);
        const serverErrorCode = serverErrorCodeFromRecord(parsedError);

        if (response.status === 404) {
          throw new StoreReadError(
            "not_found",
            `store read resource was not found: POST ${pathname}`,
            {
              status: 404,
              retryable: false,
              ...(serverErrorCode === undefined ? {} : { serverErrorCode }),
            },
          );
        }

        throw new StoreReadError(
          "http",
          `store read failed with HTTP ${response.status}` +
            `${serverErrorCode === undefined ? "" : ` (${serverErrorCode})`}: POST ${pathname}`,
          {
            status: response.status,
            retryable: response.status >= 500,
            ...(serverErrorCode === undefined ? {} : { serverErrorCode }),
          },
        );
      }

      try {
        return JSON.parse(text) as unknown;
      } catch (error) {
        throw new StoreReadError(
          "invalid_response",
          `store read returned invalid JSON: POST ${pathname}`,
          { retryable: false, cause: error },
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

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
      const body = await postJson("/store/visibility-policies", input);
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

export function createMissingStoreReadClient(): StoreReadClient {
  const unavailable = async (): Promise<never> => {
    throw new StoreReadError(
      "invalid_config",
      "ZHIXU_STORE_READ_URL is not configured: store records cannot be read over HTTP",
      { retryable: false },
    );
  };
  return {
    listSuppliers: unavailable,
    listSuppliersWithReceipt: unavailable,
    getSupplier: unavailable,
    getSupplierWithReceipt: unavailable,
    listDisclosureReceipts: unavailable,
    listPlans: unavailable,
    getPlan: unavailable,
    getVisibilityPolicy: unavailable,
    mirrorVisibilityPolicy: unavailable,
  };
}
