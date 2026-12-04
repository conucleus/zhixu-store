// Typed browser-safe HTTP client for @zhixu-store/service `/admin/store/*`
// write endpoints: registers EIP-712 signed Zhixu descriptors, KYZ
// attestations, visibility policies, supplier profiles, and KYB attestations
// over HTTP without direct database access. Wire DTOs and decoders are
// single-sourced in @zhixu-store/contract.

import {
  StoreReadContractError,
  decodeStoreAdminSupplierKybAttestationRecordResponse,
  decodeStoreAdminSupplierProfileRecordResponse,
  decodeStoreAdminVisibilityPolicyRecordResponse,
  decodeStoreAdminZhixuAttestationRecordResponse,
  decodeStoreAdminZhixuRecordResponse,
  type SignedSupplierKybAttestationRecordWireInput,
  type SignedSupplierProfileRecordWireInput,
  type SignedVisibilityPolicyRecordWireInput,
  type SignedZhixuAttestationRecordWireInput,
  type SignedZhixuRecordWireInput,
  type StoreAdminSupplierKybAttestationRecord,
  type StoreAdminSupplierProfileRecord,
  type StoreAdminVisibilityPolicyRecord,
  type StoreAdminZhixuAttestationRecord,
  type StoreAdminZhixuRecord,
} from "@zhixu-store/contract";
import {
  asRecord,
  defaultStoreFetcher,
  executeJsonHttpRequest,
  validateClientConfig,
  validateHttpBaseUrl,
  validatePositiveTimeoutMs,
  type StoreReadFetcher,
  type StoreReadHttpResponse,
} from "../shared/http-read.js";

export type {
  SignedSupplierKybAttestationRecordWireInput,
  SignedSupplierProfileRecordWireInput,
  SignedVisibilityPolicyRecordWireInput,
  SignedZhixuAttestationRecordWireInput,
  SignedZhixuRecordWireInput,
  StoreAdminSupplierKybAttestationRecord,
  StoreAdminSupplierProfileRecord,
  StoreAdminVisibilityPolicyRecord,
  StoreAdminZhixuAttestationRecord,
  StoreAdminZhixuRecord,
} from "@zhixu-store/contract";

export type StoreAdminErrorCode =
  | "invalid_config"
  | "invalid_response"
  | "timeout"
  | "transport"
  | "unauthorized"
  | "forbidden"
  | "validation"
  | "conflict"
  | "http";

export interface StoreAdminErrorOptions {
  readonly status?: number;
  readonly serverErrorCode?: string;
  readonly conflictKey?: Readonly<Record<string, string | number>>;
  readonly retryable: boolean;
  readonly cause?: unknown;
}

export class StoreAdminError extends Error {
  override readonly name = "StoreAdminError";
  readonly code: StoreAdminErrorCode;
  readonly status: number | undefined;
  readonly serverErrorCode?: string;
  readonly conflictKey?: Readonly<Record<string, string | number>>;
  readonly retryable: boolean;

  constructor(code: StoreAdminErrorCode, message: string, options: StoreAdminErrorOptions) {
    super(message);
    this.code = code;
    this.status = options.status;
    if (options.serverErrorCode !== undefined) {
      this.serverErrorCode = options.serverErrorCode;
    }
    if (options.conflictKey !== undefined) {
      this.conflictKey = options.conflictKey;
    }
    this.retryable = options.retryable;
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export interface StoreAdminRequestInit {
  readonly method: "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly signal: AbortSignal;
}

export type StoreAdminFetcher = (
  url: string,
  init: StoreAdminRequestInit,
) => Promise<StoreReadHttpResponse>;

export interface CreateStoreAdminClientOptions {
  readonly baseUrl: string;
  readonly adminToken?: string;
  readonly fetcher?: StoreAdminFetcher;
  readonly timeoutMs?: number;
}

export interface StoreAdminClient {
  registerZhixuRecord(input: SignedZhixuRecordWireInput): Promise<StoreAdminZhixuRecord>;
  registerZhixuAttestation(
    input: SignedZhixuAttestationRecordWireInput,
  ): Promise<StoreAdminZhixuAttestationRecord>;
  registerVisibilityPolicy(
    input: SignedVisibilityPolicyRecordWireInput,
  ): Promise<StoreAdminVisibilityPolicyRecord>;
  registerSupplierProfile(
    input: SignedSupplierProfileRecordWireInput,
  ): Promise<StoreAdminSupplierProfileRecord>;
  registerSupplierKybAttestation(
    input: SignedSupplierKybAttestationRecordWireInput,
  ): Promise<StoreAdminSupplierKybAttestationRecord>;
}

const ADMIN_STATUS_MAP: Readonly<
  Record<number, { readonly code: StoreAdminErrorCode; readonly label: string }>
> = {
  401: { code: "unauthorized", label: "store admin request unauthorized" },
  403: { code: "forbidden", label: "store admin request forbidden" },
  400: { code: "validation", label: "store admin request rejected" },
  409: { code: "conflict", label: "store admin record already exists" },
};

export function createStoreAdminClient(options: CreateStoreAdminClientOptions): StoreAdminClient {
  const makeConfigError = (message: string) =>
    new StoreAdminError("invalid_config", message, { retryable: false });
  const baseUrl = validateClientConfig(
    () => validateHttpBaseUrl(options.baseUrl),
    "store admin baseUrl must be an absolute http(s) URL without credentials, query, or fragment",
    makeConfigError,
  );
  const timeoutMs = validateClientConfig(
    () => validatePositiveTimeoutMs(options.timeoutMs),
    "store admin timeoutMs must be a positive integer",
    makeConfigError,
  );

  const adminToken = options.adminToken?.trim();
  if (options.adminToken !== undefined && !adminToken) {
    throw makeConfigError("store admin token must be a non-empty string");
  }

  const rawFetcher = options.fetcher;
  const fetcher: StoreReadFetcher =
    rawFetcher === undefined
      ? defaultStoreFetcher
      : (url, init) =>
          rawFetcher(url, {
            method: "POST",
            headers: init.headers,
            body: init.body ?? "",
            signal: init.signal,
          });

  async function post<TResult>(
    pathname: string,
    payload: unknown,
    description: string,
    decode: (body: unknown) => TResult,
  ): Promise<TResult> {
    const parsed = await executeJsonHttpRequest({
      url: `${baseUrl}${pathname}`,
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        ...(adminToken ? { authorization: `Bearer ${adminToken}` } : {}),
      },
      body: JSON.stringify(payload),
      timeoutMs,
      fetcher,
      onTimeout: (cause) =>
        new StoreAdminError(
          "timeout",
          `store admin request timed out after ${timeoutMs}ms: POST ${pathname}`,
          cause === undefined ? { retryable: true } : { retryable: true, cause },
        ),
      onTransport: (stage, cause) =>
        new StoreAdminError(
          "transport",
          stage === "request"
            ? `store admin transport failed: POST ${pathname}`
            : `store admin response body could not be read: POST ${pathname}`,
          { retryable: true, cause },
        ),
      onHttpError: (status, parsedError, serverErrorCode) => {
        const detail =
          typeof parsedError?.["message"] === "string" && parsedError["message"].trim().length > 0
            ? `: ${parsedError["message"].trim()}`
            : "";
        const suffix = `${serverErrorCode === undefined ? "" : ` (${serverErrorCode})`}${detail}`;
        const mapped = ADMIN_STATUS_MAP[status];
        const conflictKey = status === 409 ? parseConflictKey(parsedError?.["key"]) : undefined;
        return new StoreAdminError(
          mapped?.code ?? "http",
          `${mapped?.label ?? `store admin request failed with HTTP ${status}`}${suffix}: POST ${pathname}`,
          {
            status,
            retryable: mapped === undefined && status >= 500,
            ...(serverErrorCode !== undefined ? { serverErrorCode } : {}),
            ...(conflictKey !== undefined ? { conflictKey } : {}),
          },
        );
      },
      onInvalidJson: (cause) =>
        new StoreAdminError(
          "invalid_response",
          `store admin returned invalid JSON: POST ${pathname}`,
          { retryable: false, cause },
        ),
    });

    try {
      return decode(parsed);
    } catch (error) {
      if (error instanceof StoreReadContractError) {
        throw new StoreAdminError(
          "invalid_response",
          `store admin ${description} response does not match the wire contract: ${error.message}`,
          { retryable: false, cause: error },
        );
      }
      throw error;
    }
  }

  return {
    registerZhixuRecord(input) {
      return post(
        "/admin/store/zhixu-records",
        input,
        "zhixu-record",
        (body) => decodeStoreAdminZhixuRecordResponse(body).record,
      );
    },
    registerZhixuAttestation(input) {
      return post(
        "/admin/store/zhixu-attestations",
        input,
        "zhixu-attestation",
        (body) => decodeStoreAdminZhixuAttestationRecordResponse(body).record,
      );
    },
    registerVisibilityPolicy(input) {
      return post(
        "/admin/store/visibility-policies",
        input,
        "visibility-policy",
        (body) => decodeStoreAdminVisibilityPolicyRecordResponse(body).record,
      );
    },
    registerSupplierProfile(input) {
      return post(
        "/admin/store/supplier-profiles",
        input,
        "supplier-profile",
        (body) => decodeStoreAdminSupplierProfileRecordResponse(body).record,
      );
    },
    registerSupplierKybAttestation(input) {
      return post(
        "/admin/store/supplier-kyb-attestations",
        input,
        "supplier-kyb-attestation",
        (body) => decodeStoreAdminSupplierKybAttestationRecordResponse(body).record,
      );
    },
  };
}

function parseConflictKey(value: unknown): Readonly<Record<string, string | number>> | undefined {
  const record = asRecord(value);
  if (!record) {
    return undefined;
  }
  const key: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(record)) {
    if (typeof v !== "string" && typeof v !== "number") {
      return undefined;
    }
    key[k] = v;
  }
  return Object.keys(key).length > 0 ? key : undefined;
}
