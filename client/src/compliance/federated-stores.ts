// Shared federated store endpoint resolution, error normalization, and
// multi-store record deduplication/sorting primitives for
// @zhixu-store/client/compliance. Store HTTP client creation and error types
// are single-sourced in store-read/client.

import type { Address, Hex } from "viem";
import {
  StoreReadError,
  createStoreReadClient,
  type StoreReadClient,
  type StoreReadErrorCode,
  type StoreReadFetcher,
} from "../store-read/client.js";

export type FederatedStoreOperation = "getSupplier" | "listSuppliers" | "listPlans";

export interface FederatedStoreError {
  readonly storeIndex: number;
  readonly storeId: string;
  readonly operation: FederatedStoreOperation;
  readonly planId?: Hex;
  readonly orderId?: Hex;
  readonly sid?: Hex;
  readonly code?: StoreReadErrorCode;
  readonly status?: number;
  readonly serverErrorCode?: string;
  readonly message: string;
  readonly cause?: unknown;
}

export interface FederatedStoresInput {
  readonly stores?: readonly StoreReadClient[];
  readonly storeUrls?: readonly string[];
  readonly fetcher?: StoreReadFetcher;
  readonly timeoutMs?: number;
}

export interface ResolvedFederatedStore {
  readonly storeIndex: number;
  readonly storeId: string;
  readonly client: StoreReadClient;
}

export function resolveFederatedStores(
  input: FederatedStoresInput,
): readonly ResolvedFederatedStore[] {
  const resolved: ResolvedFederatedStore[] = [];
  if (input.stores !== undefined) {
    for (let i = 0; i < input.stores.length; i += 1) {
      resolved.push({
        storeIndex: resolved.length,
        storeId: `store[${resolved.length}]`,
        client: input.stores[i]!,
      });
    }
  }
  if (input.storeUrls !== undefined) {
    for (const rawUrl of input.storeUrls) {
      const normalizedId = rawUrl.trim().replace(/\/+$/u, "");
      const client = createStoreReadClient({
        baseUrl: rawUrl,
        ...(input.fetcher !== undefined ? { fetcher: input.fetcher } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
      });
      resolved.push({
        storeIndex: resolved.length,
        storeId: normalizedId,
        client,
      });
    }
  }
  return resolved;
}

export function toFederatedStoreError(params: {
  readonly store: ResolvedFederatedStore;
  readonly operation: FederatedStoreOperation;
  readonly error: unknown;
  readonly planId?: Hex;
  readonly orderId?: Hex;
  readonly sid?: Hex;
}): FederatedStoreError {
  const { store, operation, error, planId, orderId, sid } = params;
  const base = {
    storeIndex: store.storeIndex,
    storeId: store.storeId,
    operation,
    ...(planId !== undefined ? { planId } : {}),
    ...(orderId !== undefined ? { orderId } : {}),
    ...(sid !== undefined ? { sid } : {}),
  };

  if (error instanceof StoreReadError) {
    return {
      ...base,
      code: error.code,
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.serverErrorCode !== undefined ? { serverErrorCode: error.serverErrorCode } : {}),
      message: error.message,
      cause: error,
    };
  }

  return {
    ...base,
    message: error instanceof Error ? error.message : String(error),
    cause: error,
  };
}

export function invalidStoreResponseError(params: {
  readonly store: ResolvedFederatedStore;
  readonly operation: FederatedStoreOperation;
  readonly message: string;
  readonly planId?: Hex;
  readonly orderId?: Hex;
  readonly sid?: Hex;
}): FederatedStoreError {
  return {
    storeIndex: params.store.storeIndex,
    storeId: params.store.storeId,
    operation: params.operation,
    ...(params.planId !== undefined ? { planId: params.planId } : {}),
    ...(params.orderId !== undefined ? { orderId: params.orderId } : {}),
    ...(params.sid !== undefined ? { sid: params.sid } : {}),
    code: "invalid_response",
    message: params.message,
  };
}

export interface VersionedSignedRecord {
  readonly version: number;
  readonly registeredBy: Address;
  readonly createdAt: string;
  readonly signature: Hex;
}

export function dedupeAndSortSignedRecords<T extends VersionedSignedRecord>(
  candidates: readonly T[],
): readonly T[] {
  const deduped = new Map<string, T>();
  for (const candidate of candidates) {
    const key = `${candidate.version}:${candidate.registeredBy.toLowerCase()}:${candidate.createdAt}:${candidate.signature.toLowerCase()}`;
    if (!deduped.has(key)) {
      deduped.set(key, candidate);
    }
  }
  return [...deduped.values()].sort((left, right) => {
    if (left.version !== right.version) {
      return right.version - left.version;
    }
    if (left.createdAt !== right.createdAt) {
      return right.createdAt.localeCompare(left.createdAt);
    }
    return left.signature.toLowerCase().localeCompare(right.signature.toLowerCase());
  });
}

export function compareAttestations<
  T extends { readonly attestationUid: Hex; readonly version: number },
>(left: T, right: T, getCaAccount: (item: T) => Address): number {
  const uidCmp = left.attestationUid.toLowerCase().localeCompare(right.attestationUid.toLowerCase());
  if (uidCmp !== 0) {
    return uidCmp;
  }
  if (left.version !== right.version) {
    return left.version - right.version;
  }
  return getCaAccount(left).toLowerCase().localeCompare(getCaAccount(right).toLowerCase());
}
