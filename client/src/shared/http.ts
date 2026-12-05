// Minimal browser-safe JSON HTTP transport for @zhixu-store/client store-admin:
// URL/timeout validation, abortable body reads, and JSON POST execution.

const DEFAULT_TIMEOUT_MS = 5_000;

export interface StoreAdminHttpResponse {
  readonly ok: boolean;
  readonly status: number;
  text(): Promise<string>;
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
) => Promise<StoreAdminHttpResponse>;

export const defaultStoreAdminFetcher: StoreAdminFetcher = (url, init) =>
  fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    signal: init.signal,
  });

export interface ExecuteJsonPostParams<TError extends Error> {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly timeoutMs: number;
  readonly fetcher: StoreAdminFetcher;
  readonly onTimeout: (cause?: unknown) => TError;
  readonly onTransport: (stage: "request" | "body", cause: unknown) => TError;
  readonly onHttpError: (
    status: number,
    parsedError: Record<string, unknown> | undefined,
    serverErrorCode: string | undefined,
  ) => TError;
  readonly onInvalidJson: (cause: unknown) => TError;
}

export async function executeJsonPost<TError extends Error>(
  params: ExecuteJsonPostParams<TError>,
): Promise<unknown> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, params.timeoutMs);

  try {
    let response: StoreAdminHttpResponse;
    try {
      response = await params.fetcher(params.url, {
        method: "POST",
        headers: params.headers,
        body: params.body,
        signal: controller.signal,
      });
    } catch (error) {
      if (timedOut) {
        throw params.onTimeout(error);
      }
      throw params.onTransport("request", error);
    }

    let text: string;
    try {
      text = await readBody(response, controller.signal);
    } catch (error) {
      if (timedOut) {
        throw params.onTimeout(error);
      }
      throw params.onTransport("body", error);
    }
    if (timedOut) {
      throw params.onTimeout();
    }

    if (!response.ok) {
      const parsedError = parseErrorBody(text);
      const serverErrorCode = serverErrorCodeFromRecord(parsedError);
      throw params.onHttpError(response.status, parsedError, serverErrorCode);
    }

    try {
      return JSON.parse(text) as unknown;
    } catch (error) {
      throw params.onInvalidJson(error);
    }
  } finally {
    clearTimeout(timer);
  }
}

export function validateClientConfig<TValue, TError extends Error>(
  validate: () => TValue,
  message: string,
  makeError: (message: string) => TError,
): TValue {
  try {
    return validate();
  } catch {
    throw makeError(message);
  }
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

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readBody(response: StoreAdminHttpResponse, signal: AbortSignal): Promise<string> {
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

function parseErrorBody(text: string): Record<string, unknown> | undefined {
  try {
    return asRecord(JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

function serverErrorCodeFromRecord(
  record: Record<string, unknown> | undefined,
): string | undefined {
  const code = record?.["error"];
  return typeof code === "string" && /^[a-z0-9_]{1,64}$/u.test(code) ? code : undefined;
}
