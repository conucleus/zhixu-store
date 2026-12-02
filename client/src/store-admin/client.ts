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
  parseErrorBody,
  readBody,
  serverErrorCodeFromRecord,
  validateHttpBaseUrl,
  validatePositiveTimeoutMs,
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

const defaultFetcher: StoreAdminFetcher = (url, init) => fetch(url, init);

export function createStoreAdminClient(options: CreateStoreAdminClientOptions): StoreAdminClient {
  let baseUrl: string;
  try {
    baseUrl = validateHttpBaseUrl(options.baseUrl);
  } catch {
    throw new StoreAdminError(
      "invalid_config",
      "store admin baseUrl must be an absolute http(s) URL without credentials, query, or fragment",
      { retryable: false },
    );
  }

  let timeoutMs: number;
  try {
    timeoutMs = validatePositiveTimeoutMs(options.timeoutMs);
  } catch {
    throw new StoreAdminError("invalid_config", "store admin timeoutMs must be a positive integer", {
      retryable: false,
    });
  }

  const adminToken = options.adminToken?.trim();
  if (options.adminToken !== undefined && (!adminToken || adminToken.length === 0)) {
    throw new StoreAdminError("invalid_config", "store admin token must be a non-empty string", {
      retryable: false,
    });
  }

  const fetcher = options.fetcher ?? defaultFetcher;

  function timeoutError(pathname: string, cause?: unknown): StoreAdminError {
    return new StoreAdminError(
      "timeout",
      `store admin request timed out after ${timeoutMs}ms: POST ${pathname}`,
      cause === undefined ? { retryable: true } : { retryable: true, cause },
    );
  }

  async function post<TResult>(
    pathname: string,
    payload: unknown,
    description: string,
    decode: (body: unknown) => TResult,
  ): Promise<TResult> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const headers: Record<string, string> = {
        accept: "application/json",
        "content-type": "application/json",
        ...(adminToken ? { authorization: `Bearer ${adminToken}` } : {}),
      };
      let response: StoreReadHttpResponse;
      try {
        response = await fetcher(`${baseUrl}${pathname}`, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) {
          throw timeoutError(pathname, error);
        }
        throw new StoreAdminError("transport", `store admin transport failed: POST ${pathname}`, {
          retryable: true,
          cause: error,
        });
      }

      let text: string;
      try {
        text = await readBody(response, controller.signal);
      } catch (error) {
        if (timedOut) {
          throw timeoutError(pathname, error);
        }
        throw new StoreAdminError(
          "transport",
          `store admin response body could not be read: POST ${pathname}`,
          { retryable: true, cause: error },
        );
      }
      if (timedOut) {
        throw timeoutError(pathname);
      }

      if (!response.ok) {
        const parsedError = parseErrorBody(text);
        const serverErrorCode = serverErrorCodeFromRecord(parsedError);
        const detail =
          typeof parsedError?.["message"] === "string" && parsedError["message"].trim().length > 0
            ? `: ${parsedError["message"].trim()}`
            : "";
        const suffix = `${serverErrorCode === undefined ? "" : ` (${serverErrorCode})`}${detail}`;

        if (response.status === 401) {
          throw new StoreAdminError(
            "unauthorized",
            `store admin request unauthorized${suffix}: POST ${pathname}`,
            {
              status: 401,
              retryable: false,
              ...(serverErrorCode !== undefined ? { serverErrorCode } : {}),
            },
          );
        }
        if (response.status === 403) {
          throw new StoreAdminError(
            "forbidden",
            `store admin request forbidden${suffix}: POST ${pathname}`,
            {
              status: 403,
              retryable: false,
              ...(serverErrorCode !== undefined ? { serverErrorCode } : {}),
            },
          );
        }
        if (response.status === 400) {
          throw new StoreAdminError(
            "validation",
            `store admin request rejected${suffix}: POST ${pathname}`,
            {
              status: 400,
              retryable: false,
              ...(serverErrorCode !== undefined ? { serverErrorCode } : {}),
            },
          );
        }
        if (response.status === 409) {
          const conflictKey = parseConflictKey(parsedError?.["key"]);
          throw new StoreAdminError(
            "conflict",
            `store admin record already exists${suffix}: POST ${pathname}`,
            {
              status: 409,
              retryable: false,
              ...(serverErrorCode !== undefined ? { serverErrorCode } : {}),
              ...(conflictKey !== undefined ? { conflictKey } : {}),
            },
          );
        }
        throw new StoreAdminError(
          "http",
          `store admin request failed with HTTP ${response.status}${suffix}: POST ${pathname}`,
          {
            status: response.status,
            retryable: response.status >= 500,
            ...(serverErrorCode !== undefined ? { serverErrorCode } : {}),
          },
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch (error) {
        throw new StoreAdminError(
          "invalid_response",
          `store admin returned invalid JSON: POST ${pathname}`,
          { retryable: false, cause: error },
        );
      }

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
    } finally {
      clearTimeout(timer);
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
