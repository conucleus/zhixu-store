// Shared HTTP router types, parameter/header/freshness parsers, wire provenance
// ordering, and ChainReadError optional-order lookup for zhixu-store/service.

import type {
  ChainOrderResponse,
  ChainProvenance,
  ChainReadMeta,
} from "@uvp-eth/chain-read-contract";
import {
  ConfigError,
  compareChainPointers,
  normalizeBytes32,
  redactErrorMessage,
  type Address,
  type Hex,
} from "@uvp-eth/service-runtime";
import {
  ChainReadError,
  type ChainReadClient,
  type ChainReadFreshnessOptions,
} from "@uvp-eth/uvp-client/chain-read";
import { ZERO_BYTES32 } from "@zhixu-store/contract";
import type {
  Eip1271SignatureVerifier,
  PostgresZhixuRegistryStore,
} from "@zhixu-store/registry";
import type { AdminAuthPolicy } from "./admin-auth.js";

export interface StoreApiRequest {
  readonly method: string;
  readonly pathname: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: unknown;
}

export interface StoreApiResponse {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface StoreApiRouter {
  handle(request: StoreApiRequest): Promise<StoreApiResponse>;
}

export interface StoreHealthCheckResult {
  readonly ok: boolean;
  readonly reasons?: readonly string[];
}

export type StageViewDelegateChecker = (params: {
  readonly contractAddress: Address;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly stageId: Hex;
  readonly viewerSid: Hex;
}) => Promise<boolean>;

export interface StoreRouteContext {
  readonly registry: PostgresZhixuRegistryStore;
  readonly chainReadClient: ChainReadClient;
  readonly adminAuth: AdminAuthPolicy;
  readonly fallbackChainId?: number;
  readonly eip1271Verifier?: Eip1271SignatureVerifier;
  readonly stageViewDelegateChecker?: StageViewDelegateChecker;
  readonly checkHealth?: () => Promise<StoreHealthCheckResult>;
  readonly now: () => Date;
}

export interface StoreRouteModule {
  handle(
    request: StoreApiRequest,
    context: StoreRouteContext,
  ): Promise<StoreApiResponse | undefined>;
}

export class InvalidPathParameterError extends Error {
  override readonly name = "InvalidPathParameterError";
  readonly status = 400;

  constructor(readonly rawValue: string) {
    super("path parameter is not a valid percent-encoded value");
  }
}

export function decodePathParameter(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch (error) {
    if (error instanceof URIError) {
      throw new InvalidPathParameterError(value);
    }
    throw error;
  }
}

export function invalidPathParameterResponse(): StoreApiResponse {
  return {
    status: 400,
    body: {
      error: "invalid_path_parameter",
      message: "path parameter is not a valid percent-encoded value",
    },
  };
}

export function invalidQuery(message: string): {
  readonly ok: false;
  readonly response: StoreApiResponse;
} {
  return {
    ok: false,
    response: {
      status: 400,
      body: {
        error: "invalid_query",
        message,
      },
    },
  };
}

export function parseBytes32(value: string, field: string): Hex | undefined {
  try {
    return normalizeBytes32(value, field);
  } catch (error) {
    if (error instanceof ConfigError) {
      return undefined;
    }
    throw error;
  }
}

export function normalizeOptionalNonZeroBytes32(value: string | undefined): Hex | undefined {
  if (!value) {
    return undefined;
  }
  const normalized = parseBytes32(value, "bytes32");
  if (!normalized || normalized === ZERO_BYTES32) {
    return undefined;
  }
  return normalized;
}

export function trimmedOptional(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function chunkArray<T>(items: readonly T[], size: number): readonly (readonly T[])[] {
  if (items.length === 0) {
    return [];
  }
  if (items.length <= size) {
    return [items];
  }
  const chunks: T[][] = [];
  for (let offset = 0; offset < items.length; offset += size) {
    chunks.push(items.slice(offset, offset + size));
  }
  return chunks;
}

export function readApiHeader(
  headers: StoreApiRequest["headers"],
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  return (
    headers[name] ??
    headers[name.toLowerCase()] ??
    Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
  );
}

export type MinBlockQueryResult =
  | { readonly ok: true; readonly minBlock?: bigint }
  | { readonly ok: false; readonly response: StoreApiResponse };

export function parseMinBlockQuery(
  query?: Readonly<Record<string, string>>,
): MinBlockQueryResult {
  const raw = query?.minBlock;
  if (raw === undefined) {
    return { ok: true };
  }
  if (!/^(?:0|[1-9][0-9]*)$/u.test(raw)) {
    return {
      ok: false,
      response: {
        status: 400,
        body: {
          error: "invalid_query",
          message: "minBlock must be a non-negative integer",
        },
      },
    };
  }
  return { ok: true, minBlock: BigInt(raw) };
}

export function readMetaHeaders(
  meta: ChainReadMeta | undefined,
): Readonly<Record<string, string>> | undefined {
  if (!meta) {
    return undefined;
  }
  return {
    "x-uvp-sync-status": meta.syncStatus,
    ...(meta.scannedThroughBlock !== undefined
      ? { "x-uvp-scanned-block": meta.scannedThroughBlock }
      : {}),
    ...(meta.scope !== undefined ? { "x-uvp-scope": meta.scope } : {}),
    ...(meta.servedBy !== undefined ? { "x-uvp-served-by": meta.servedBy } : {}),
  };
}

export function compareWireProvenance(
  left: ChainProvenance,
  right: ChainProvenance,
): number {
  return compareChainPointers(
    { ...left, blockNumber: BigInt(left.blockNumber) },
    { ...right, blockNumber: BigInt(right.blockNumber) },
  );
}

export async function lookupOptionalOrderResponse(
  chainReadClient: ChainReadClient,
  planId: Hex,
  orderId: Hex,
  options?: ChainReadFreshnessOptions,
): Promise<ChainOrderResponse | undefined> {
  try {
    return await chainReadClient.getOrderByPlan(planId, orderId, options);
  } catch (error) {
    if (error instanceof ChainReadError && error.code === "not_found") {
      return undefined;
    }
    throw error;
  }
}

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

export function normalizeCorrelationId(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !CORRELATION_ID_PATTERN.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

const EMBEDDED_URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s"'`<>)\]]+/gi;

export function redactEndpointErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "unknown error");
  return redactErrorMessage(message)
    .replace(EMBEDDED_URL_PATTERN, "[redacted:url]")
    .replace(/\s+/g, " ")
    .trim();
}
