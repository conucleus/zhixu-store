// Shared federated store endpoint resolution and error normalization for
// multi-store compliance reads in @zhixu-store/client/compliance. Store HTTP
// client creation and error types are single-sourced in store-read/client.

import type { Hex } from "viem";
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
