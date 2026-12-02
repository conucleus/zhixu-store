// Minimal browser-safe read-only HTTP transport for @zhixu-store/client/store-read:
// URL/timeout validation, abortable body reads, query serialization, status/body
// error mapping, and StoreReadContractError wire-parse wrapping.

import { StoreReadContractError } from "@zhixu-store/contract";

const DEFAULT_TIMEOUT_MS = 5_000;

export type StoreReadErrorCode =
  | "invalid_config"
  | "invalid_response"
  | "timeout"
  | "transport"
  | "http"
  | "not_found"
  | "behind_min_block"
  | "plan_not_watched";

export interface StoreReadErrorOptions {
  readonly status?: number;
  readonly serverErrorCode?: string;
  readonly retryable: boolean;
  readonly cause?: unknown;
  readonly scannedThroughBlock?: string;
  readonly requiredBlock?: string;
  readonly planId?: string;
  readonly unwatchedPlanIds?: readonly string[];
  readonly watchedPlanIds?: readonly string[];
}

export class StoreReadError extends Error {
  override readonly name = "StoreReadError";
  readonly code: StoreReadErrorCode;
  readonly status: number | undefined;
  readonly serverErrorCode?: string;
  readonly retryable: boolean;
  readonly scannedThroughBlock?: string;
  readonly requiredBlock?: string;
  readonly planId?: string;
  readonly unwatchedPlanIds?: readonly string[];
  readonly watchedPlanIds?: readonly string[];

  constructor(
    code: StoreReadErrorCode,
    message: string,
    options: StoreReadErrorOptions,
  ) {
    super(message);
    this.code = code;
    this.status = options.status;
    if (options.serverErrorCode !== undefined) {
      this.serverErrorCode = options.serverErrorCode;
    }
    this.retryable = options.retryable;
    if (options.scannedThroughBlock !== undefined) {
      this.scannedThroughBlock = options.scannedThroughBlock;
    }
    if (options.requiredBlock !== undefined) {
      this.requiredBlock = options.requiredBlock;
    }
    if (options.planId !== undefined) {
      this.planId = options.planId;
    }
    if (options.unwatchedPlanIds !== undefined) {
      this.unwatchedPlanIds = options.unwatchedPlanIds;
    }
    if (options.watchedPlanIds !== undefined) {
      this.watchedPlanIds = options.watchedPlanIds;
    }
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export interface StoreReadRequestInit {
  readonly method: "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly signal: AbortSignal;
}

export interface StoreReadHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly headers?: { get(name: string): string | null };
  text(): Promise<string>;
}

export type StoreReadFetcher = (
  url: string,
  init: StoreReadRequestInit,
) => Promise<StoreReadHttpResponse>;

export interface StoreReadFreshnessOptions {
  readonly minBlock?: string | number | bigint;
}

export interface CreateStoreHttpTransportOptions {
  readonly baseUrl: string;
  readonly fetcher?: StoreReadFetcher;
  readonly timeoutMs?: number;
}

export interface StoreHttpTransport {
  request(
    pathname: string,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<unknown>;
  requestOptional(
    pathname: string,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<unknown | undefined>;
  parseWire<TValue>(description: string, parse: () => TValue): TValue;
}

export type CsvFilterResult =
  | { readonly kind: "omitted"; readonly value: undefined }
  | { readonly kind: "empty"; readonly value: undefined }
  | { readonly kind: "present"; readonly value: string };

export function createStoreHttpTransport(
  options: CreateStoreHttpTransportOptions,
): StoreHttpTransport {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const timeoutMs = normalizeTimeout(options.timeoutMs);
  const fetcher = options.fetcher ?? defaultFetcher;

  function timeoutError(pathname: string, cause?: unknown): StoreReadError {
    return new StoreReadError(
      "timeout",
      `store read timed out after ${timeoutMs}ms (request or response body): GET ${pathname}`,
      cause === undefined ? { retryable: true } : { retryable: true, cause },
    );
  }

  async function request(
    pathname: string,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<unknown> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      let response: StoreReadHttpResponse;
      try {
        response = await fetcher(`${baseUrl}${pathname}`, {
          method: "GET",
          headers:
            extraHeaders === undefined
              ? { accept: "application/json" }
              : { accept: "application/json", ...extraHeaders },
          signal: controller.signal,
        });
      } catch (error) {
        if (timedOut) {
          throw timeoutError(pathname, error);
        }
        throw new StoreReadError("transport", `store read transport failed: GET ${pathname}`, {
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
        throw new StoreReadError(
          "transport",
          `store read response body could not be read: GET ${pathname}`,
          { retryable: true, cause: error },
        );
      }
      if (timedOut) {
        throw timeoutError(pathname);
      }

      if (!response.ok) {
        const parsedError = parseErrorBody(text);
        const serverErrorCode = serverErrorCodeFromRecord(parsedError);

        if (response.status === 404) {
          throw new StoreReadError("not_found", `store read resource was not found: GET ${pathname}`, {
            status: 404,
            retryable: false,
            ...(serverErrorCode === undefined ? {} : { serverErrorCode }),
          });
        }

        if (response.status === 422 && parsedError?.["error"] === "plan_not_watched") {
          const planId = formatOptionalStringField(parsedError["planId"]);
          const unwatchedPlanIds = formatOptionalStringArrayField(parsedError["unwatchedPlanIds"]);
          const watchedPlanIds = formatOptionalStringArrayField(parsedError["watchedPlanIds"]);
          throw new StoreReadError(
            "plan_not_watched",
            `store read plan is not watched by scoped projection: GET ${pathname}`,
            {
              status: 422,
              serverErrorCode: "plan_not_watched",
              retryable: false,
              ...(planId === undefined ? {} : { planId }),
              ...(unwatchedPlanIds === undefined ? {} : { unwatchedPlanIds }),
              ...(watchedPlanIds === undefined ? {} : { watchedPlanIds }),
            },
          );
        }

        if (
          response.status === 503 &&
          parsedError?.["error"] === "chain_projection_behind_min_block"
        ) {
          const scannedThroughBlock = formatOptionalBlockField(parsedError["scannedThroughBlock"]);
          const requiredBlock = formatOptionalBlockField(parsedError["requiredBlock"]);
          throw new StoreReadError(
            "behind_min_block",
            `store read projection is behind minBlock: GET ${pathname}`,
            {
              status: 503,
              serverErrorCode: "chain_projection_behind_min_block",
              retryable: true,
              ...(scannedThroughBlock === undefined ? {} : { scannedThroughBlock }),
              ...(requiredBlock === undefined ? {} : { requiredBlock }),
            },
          );
        }

        throw new StoreReadError(
          "http",
          `store read failed with HTTP ${response.status}` +
            `${serverErrorCode === undefined ? "" : ` (${serverErrorCode})`}: GET ${pathname}`,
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
          `store read returned invalid JSON: GET ${pathname}`,
          { retryable: false, cause: error },
        );
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async function requestOptional(
    pathname: string,
    extraHeaders?: Readonly<Record<string, string>>,
  ): Promise<unknown | undefined> {
    try {
      return await request(pathname, extraHeaders);
    } catch (error) {
      if (error instanceof StoreReadError && error.code === "not_found") {
        return undefined;
      }
      throw error;
    }
  }

  function parseWire<TValue>(description: string, parse: () => TValue): TValue {
    try {
      return parse();
    } catch (error) {
      if (error instanceof StoreReadContractError) {
        throw new StoreReadError(
          "invalid_response",
          `store read ${description} response does not match the wire contract: ${error.message}`,
          { retryable: false, cause: error },
        );
      }
      throw error;
    }
  }

  return {
    request,
    requestOptional,
    parseWire,
  };
}

export function parseCsvFilter(values: readonly string[] | undefined): CsvFilterResult {
  if (values === undefined) {
    return { kind: "omitted", value: undefined };
  }
  const filtered = values
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (filtered.length === 0) {
    return { kind: "empty", value: undefined };
  }
  return { kind: "present", value: filtered.join(",") };
}

export function withQuery(
  pathname: string,
  entries: ReadonlyArray<readonly [string, string | undefined]>,
): string {
  const params = new URLSearchParams();
  for (const [key, rawValue] of entries) {
    const value = rawValue?.trim();
    if (value !== undefined && value.length > 0) {
      params.set(key, value);
    }
  }
  const query = params.toString();
  return query.length > 0 ? `${pathname}?${query}` : pathname;
}

export function formatBlockParam(
  value: string | number | bigint | undefined,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return typeof value === "string" ? value : String(value);
}

const defaultFetcher: StoreReadFetcher = (url, init) => fetch(url, init);

export function readBody(response: StoreReadHttpResponse, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    return Promise.reject(new Error("response body read aborted"));
  }
  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => reject(new Error("response body read aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    response.text().then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function validateHttpBaseUrl(raw: string): string {
  const value = raw.trim();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("baseUrl must be an absolute http(s) URL");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.hostname.length === 0 ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0
  ) {
    throw new TypeError(
      "baseUrl must be an absolute http(s) URL without credentials, query, or fragment",
    );
  }
  return value.replace(/\/+$/u, "");
}

export function validatePositiveTimeoutMs(raw: number | undefined): number {
  const value = raw ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError("timeoutMs must be a positive integer");
  }
  return value;
}

function normalizeBaseUrl(raw: string): string {
  try {
    return validateHttpBaseUrl(raw);
  } catch {
    throw new StoreReadError(
      "invalid_config",
      "store read baseUrl must be an absolute http(s) URL without credentials, query, or fragment",
      { retryable: false },
    );
  }
}

function normalizeTimeout(raw: number | undefined): number {
  try {
    return validatePositiveTimeoutMs(raw);
  } catch {
    throw new StoreReadError(
      "invalid_config",
      "store read timeoutMs must be a positive integer",
      { retryable: false },
    );
  }
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function parseErrorBody(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

function formatOptionalBlockField(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
    return String(value);
  }
  return undefined;
}

function formatOptionalStringField(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return undefined;
}

function formatOptionalStringArrayField(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") {
      return undefined;
    }
    const trimmed = entry.trim();
    if (trimmed.length > 0) {
      items.push(trimmed);
    }
  }
  return items;
}

export function serverErrorCodeFromRecord(
  record: Record<string, unknown> | undefined,
): string | undefined {
  const code = record?.["error"];
  return typeof code === "string" && /^[a-z0-9_]{1,64}$/u.test(code) ? code : undefined;
}
