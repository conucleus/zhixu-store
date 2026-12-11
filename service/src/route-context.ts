// Shared HTTP router types, parameter/header/freshness parsers, registry write
// error mapping, and narrow ChainReadClient lookups for zhixu-store/service.

import type {
  ChainOnChainSupplier,
  ChainOrderResponse,
  ChainReadMeta,
} from "@uvp-eth/chain-read-contract";
import {
  ConfigError,
  normalizeAddress,
  normalizeBytes32,
  type Address,
  type Hex,
} from "@uvp-eth/service-runtime";
import {
  ChainReadError,
  type ChainReadClient,
  type ChainReadFreshnessOptions,
} from "@uvp-eth/uvp-client/chain-read";
import { ZERO_BYTES32 } from "@uvp-eth/store-spec";
import {
  REGISTRY_MAX_QUERY_LIMIT,
  RegistryEntryConflictError,
  RegistrySignatureError,
  RegistryValidationError,
  type Eip1271SignatureVerifier,
  type PostgresZhixuRegistryStore,
} from "@zhixu-store/registry";
import type { AdminAuthPolicy } from "./admin-auth.js";

export const MAX_QUERY_LIST_ITEMS = 100;
export const MAX_REVOCATION_QUERY_BATCH_ITEMS = 50;
export const DEFAULT_BATCH_CONCURRENCY = 4;
const MAX_COMPLIANCE_REVOCATION_QUERY_LIMIT = 1_000;
export const MAX_COMPLIANCE_REVOCATION_PAGES = 100;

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
  readonly complianceAnchorAddress?: Address;
  readonly portalUrl?: string;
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

export class RegistryAttestationLimitExceededError extends Error {
  override readonly name = "RegistryAttestationLimitExceededError";
  readonly code = "registry_attestation_limit_exceeded" as const;
  readonly status = 503;

  constructor(
    readonly entityKind: "supplier" | "plan",
    readonly entityId: Hex,
    readonly rowLimit: number,
  ) {
    super(
      `${entityKind} ${entityId} reached the unfiltered attestation query limit (${rowLimit}); specify explicit attester or registrar filters`,
    );
  }
}

export class StageViewDelegateRpcError extends Error {
  override readonly name = "StageViewDelegateRpcError";
  readonly code = "stage_view_delegate_rpc_unavailable" as const;

  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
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

export function parseAddress(value: string, field: string): Address | undefined {
  try {
    return normalizeAddress(value, field);
  } catch (error) {
    if (error instanceof ConfigError) {
      return undefined;
    }
    throw error;
  }
}

export function methodNotAllowedPost(pathLabel: string): StoreApiResponse {
  return {
    status: 405,
    headers: { allow: "POST, OPTIONS" },
    body: {
      error: "method_not_allowed",
      message: `only POST is supported on ${pathLabel}`,
    },
  };
}

export function requireJsonObjectBody(
  body: unknown,
):
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return {
      ok: false,
      response: {
        status: 400,
        body: {
          error: "invalid_request_body",
          message: "request body must be a JSON object",
        },
      },
    };
  }
  return { ok: true, body: body as Record<string, unknown> };
}

export function parseBytes32PathParam(
  rawValue: string,
  field: string,
  errorCode: string,
): { readonly ok: true; readonly value: Hex } | { readonly ok: false; readonly response: StoreApiResponse } {
  const value = parseBytes32(rawValue, field);
  if (!value) {
    return {
      ok: false,
      response: {
        status: 400,
        body: {
          error: errorCode,
          message: `${field} must be a 32-byte hex value`,
        },
      },
    };
  }
  return { ok: true, value };
}

export function matchesCatalogTags(
  item:
    | {
        readonly regions: readonly string[];
        readonly categories: readonly string[];
        readonly capabilities: readonly string[];
      }
    | undefined,
  filter: {
    readonly region?: string;
    readonly category?: string;
    readonly capability?: string;
  },
): boolean {
  if (!item) {
    return false;
  }
  if (filter.region !== undefined && !item.regions.includes(filter.region)) {
    return false;
  }
  if (filter.category !== undefined && !item.categories.includes(filter.category)) {
    return false;
  }
  if (filter.capability !== undefined && !item.capabilities.includes(filter.capability)) {
    return false;
  }
  return true;
}

export function computeFilteredBatchSize(filterBatchLength: number): number {
  return Math.min(
    MAX_QUERY_LIST_ITEMS,
    Math.max(1, Math.floor(REGISTRY_MAX_QUERY_LIMIT / Math.max(1, filterBatchLength))),
  );
}

function parseOptionalCsvListQuery<T extends string>(
  raw: string | undefined,
  field: string,
  parseItem: (value: string, field: string) => T | undefined,
  itemLabel: string,
):
  | { readonly ok: true; readonly value?: readonly T[] }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  if (raw === undefined) {
    return { ok: true };
  }
  const parts = raw.split(",").map((part) => part.trim());
  if (
    parts.length === 0 ||
    parts.length > MAX_QUERY_LIST_ITEMS ||
    parts.some((part) => part.length === 0)
  ) {
    return invalidQuery(
      `${field} must contain 1 to ${MAX_QUERY_LIST_ITEMS} comma-separated ${itemLabel}`,
    );
  }
  const unique = new Set<T>();
  for (const part of parts) {
    const normalized = parseItem(part, field);
    if (!normalized) {
      return invalidQuery(`${field} must contain valid ${itemLabel}`);
    }
    unique.add(normalized);
  }
  return { ok: true, value: [...unique] };
}

export function parseOptionalBytes32ListQuery(
  raw: string | undefined,
  field: string,
):
  | { readonly ok: true; readonly value?: readonly Hex[] }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  return parseOptionalCsvListQuery(raw, field, parseBytes32, "32-byte hex values");
}

export function parseOptionalAddressListQuery(
  raw: string | undefined,
  field: string,
):
  | { readonly ok: true; readonly value?: readonly Address[] }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  return parseOptionalCsvListQuery(raw, field, parseAddress, "EVM addresses");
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

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) {
    return [];
  }
  const normalizedConcurrency = Number.isFinite(concurrency)
    ? Math.max(1, Math.floor(concurrency))
    : DEFAULT_BATCH_CONCURRENCY;
  const workerCount = Math.min(normalizedConcurrency, items.length);
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;

  async function runWorker(): Promise<void> {
    while (!failed && nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      try {
        results[index] = await fn(items[index]!);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

export async function queryBatchesWithBisect<TId extends Hex, TRow>(params: {
  readonly entityKind: "supplier" | "plan";
  readonly ids: readonly TId[];
  readonly initialBatchSize: number;
  readonly rowLimit: number;
  readonly concurrency?: number;
  readonly fetchBatch: (batchIds: readonly TId[], limit: number) => Promise<readonly TRow[]>;
}): Promise<readonly TRow[]> {
  if (!Number.isInteger(params.initialBatchSize) || params.initialBatchSize < 1) {
    throw new ConfigError("initialBatchSize must be a positive integer");
  }
  if (!Number.isInteger(params.rowLimit) || params.rowLimit < 1) {
    throw new ConfigError("rowLimit must be a positive integer");
  }
  if (params.ids.length === 0) {
    return [];
  }

  const queryBatch = async (batchIds: readonly TId[]): Promise<readonly TRow[]> => {
    const rows = await params.fetchBatch(batchIds, params.rowLimit);
    if (rows.length < params.rowLimit) {
      return rows;
    }
    if (batchIds.length <= 1) {
      throw new RegistryAttestationLimitExceededError(
        params.entityKind,
        batchIds[0]!,
        params.rowLimit,
      );
    }
    const mid = Math.floor(batchIds.length / 2);
    const left = await queryBatch(batchIds.slice(0, mid));
    const right = await queryBatch(batchIds.slice(mid));
    return [...left, ...right];
  };

  const batches = chunkArray(params.ids, params.initialBatchSize);
  const batchResults = await mapWithConcurrency(
    batches,
    params.concurrency ?? DEFAULT_BATCH_CONCURRENCY,
    queryBatch,
  );
  return batchResults.flat();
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
  | { readonly ok: true; readonly freshness?: ChainReadFreshnessOptions }
  | { readonly ok: false; readonly response: StoreApiResponse };

export function parseMinBlockQuery(
  query?: Readonly<Record<string, string>>,
): MinBlockQueryResult {
  const raw = query?.minBlock;
  if (raw === undefined) {
    return { ok: true };
  }
  if (!/^(?:0|[1-9][0-9]*)$/u.test(raw)) {
    return invalidQuery("minBlock must be a non-negative integer");
  }
  return { ok: true, freshness: { minBlock: BigInt(raw) } };
}

export function parseOptionalQueryLimit(
  raw: string | undefined,
  maxLimit = REGISTRY_MAX_QUERY_LIMIT,
):
  | { readonly ok: true; readonly value?: number }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  const trimmed = trimmedOptional(raw);
  if (trimmed === undefined) {
    return { ok: true };
  }
  if (!/^[1-9]\d*$/u.test(trimmed)) {
    return invalidQuery(`limit must be an integer between 1 and ${maxLimit}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > maxLimit) {
    return invalidQuery(`limit must be an integer between 1 and ${maxLimit}`);
  }
  return { ok: true, value: parsed };
}

export function buildPagedResponseHeaders(
  meta: ChainReadMeta | undefined,
  pagination: { readonly hasMore: boolean; readonly nextCursor?: Hex } | undefined,
): Readonly<Record<string, string>> | undefined {
  const metaHeaders = readMetaHeaders(meta);
  if (!metaHeaders && !pagination) {
    return undefined;
  }
  return {
    ...(metaHeaders ?? {}),
    ...(pagination !== undefined ? { "x-uvp-has-more": String(pagination.hasMore) } : {}),
    ...(pagination?.nextCursor !== undefined ? { "x-uvp-next-cursor": pagination.nextCursor } : {}),
  };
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

export function mapRegistryWriteError(error: unknown): StoreApiResponse {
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

export async function lookupSupplierByAccount(
  chainReadClient: ChainReadClient,
  account: Address,
  freshness?: ChainReadFreshnessOptions,
): Promise<ChainOnChainSupplier | undefined> {
  const normalized = account.toLowerCase() as Address;
  const suppliers = await chainReadClient.listSuppliers({
    account: normalized,
    ...(freshness ?? {}),
  });
  return suppliers.find((supplier) => supplier.account.toLowerCase() === normalized);
}

export async function lookupSuppliersBySids(
  chainReadClient: ChainReadClient,
  sids: readonly Hex[],
  freshness?: ChainReadFreshnessOptions,
): Promise<readonly ChainOnChainSupplier[]> {
  const uniqueSids = [...new Set(sids.map((sid) => sid.toLowerCase() as Hex))];
  if (uniqueSids.length === 0) {
    return [];
  }
  const batches = chunkArray(uniqueSids, MAX_QUERY_LIST_ITEMS);
  const results = await mapWithConcurrency(batches, DEFAULT_BATCH_CONCURRENCY, (batch) =>
    chainReadClient.listSuppliers({
      sids: batch,
      ...(freshness ?? {}),
    }),
  );
  const bySid = new Map<string, ChainOnChainSupplier>();
  for (const suppliers of results) {
    for (const supplier of suppliers) {
      const key = supplier.sid.toLowerCase();
      if (!bySid.has(key)) {
        bySid.set(key, supplier);
      }
    }
  }
  return [...bySid.values()].sort((left, right) =>
    left.sid.toLowerCase().localeCompare(right.sid.toLowerCase()),
  );
}

export interface AttestationRevocationLookupTarget {
  readonly revoker: Address;
  readonly uid: Hex;
}

export interface AttestationRevocationLookupResult {
  readonly revokedAtByKey: ReadonlyMap<string, number>;
  readonly meta?: ChainReadMeta;
}

export function attestationRevocationKey(revoker: string, uid: string): string {
  return `${revoker.toLowerCase()}:${uid.toLowerCase()}`;
}

export async function lookupAttestationRevocations(
  chainReadClient: ChainReadClient,
  targets: readonly AttestationRevocationLookupTarget[],
  freshness?: ChainReadFreshnessOptions,
): Promise<AttestationRevocationLookupResult> {
  const revokedAtByKey = new Map<string, number>();
  if (targets.length === 0) {
    return { revokedAtByKey };
  }

  const uniqueTargets = new Map<string, AttestationRevocationLookupTarget>();
  for (const target of targets) {
    const revoker = target.revoker.toLowerCase() as Address;
    const uid = target.uid.toLowerCase() as Hex;
    const key = attestationRevocationKey(revoker, uid);
    if (!uniqueTargets.has(key)) {
      uniqueTargets.set(key, { revoker, uid });
    }
  }

  const batches = chunkArray([...uniqueTargets.values()], MAX_REVOCATION_QUERY_BATCH_ITEMS);
  const batchResults = await mapWithConcurrency(
    batches,
    DEFAULT_BATCH_CONCURRENCY,
    async (batch) => {
      const revokers = [...new Set(batch.map((target) => target.revoker))];
      const uids = [...new Set(batch.map((target) => target.uid))];
      const batchRevocations: Array<{ readonly key: string; readonly revokedAt: number }> = [];
      let batchMeta: ChainReadMeta | undefined;
      let cursor: string | undefined;
      let pages = 0;
      const seenCursors = new Set<string>();

      for (;;) {
        pages += 1;
        if (pages > MAX_COMPLIANCE_REVOCATION_PAGES) {
          throw new ChainReadError(
            "invalid_response",
            `chain compliance revocations pagination exceeded ${MAX_COMPLIANCE_REVOCATION_PAGES} pages`,
            { retryable: false },
          );
        }
        const response = await chainReadClient.listComplianceRevocations({
          revokers,
          uids,
          ...(cursor !== undefined ? { cursor } : {}),
          limit: MAX_COMPLIANCE_REVOCATION_QUERY_LIMIT,
          ...(freshness ?? {}),
        });
        if (response.meta && !batchMeta) {
          batchMeta = response.meta;
        }
        for (const revocation of response.revocations) {
          batchRevocations.push({
            key: attestationRevocationKey(revocation.revoker, revocation.uid),
            revokedAt: revocation.revokedAt,
          });
        }
        const nextCursor = response.nextCursor;
        if (nextCursor === undefined) {
          break;
        }
        if (seenCursors.has(nextCursor)) {
          throw new ChainReadError(
            "invalid_response",
            "chain compliance revocations pagination returned a repeated nextCursor",
            { retryable: false },
          );
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      return { batchRevocations, batchMeta };
    },
  );

  let meta: ChainReadMeta | undefined;
  for (const { batchRevocations, batchMeta } of batchResults) {
    if (batchMeta && !meta) {
      meta = batchMeta;
    }
    for (const entry of batchRevocations) {
      if (!revokedAtByKey.has(entry.key)) {
        revokedAtByKey.set(entry.key, entry.revokedAt);
      }
    }
  }

  return {
    revokedAtByKey,
    ...(meta ? { meta } : {}),
  };
}

export async function resolveRouteChainId(
  context: StoreRouteContext,
  knownChainId?: number,
): Promise<number> {
  if (knownChainId !== undefined && knownChainId > 0) {
    return knownChainId;
  }
  if (context.fallbackChainId !== undefined && context.fallbackChainId > 0) {
    return context.fallbackChainId;
  }
  const syncState = await context.chainReadClient.getSyncState();
  return syncState.chainId;
}

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/u;

export function normalizeCorrelationId(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || !CORRELATION_ID_PATTERN.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}
