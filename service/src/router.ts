// Top-level Store HTTP router: serves /healthz, /store/* read and
// visibility-policy mirror routes, and authenticated /admin/store/* write
// routes, propagating ChainReadError and registry storage/validation failures
// explicitly.

import { ChainReadError, type ChainReadClient } from "@uvp-eth/uvp-client/chain-read";
import type {
  Eip1271SignatureVerifier,
  PostgresZhixuRegistryStore,
} from "@zhixu-store/registry";
import type { AdminAuthPolicy } from "./admin-auth.js";
import {
  InvalidPathParameterError,
  invalidPathParameterResponse,
  redactEndpointErrorMessage,
  type StageViewDelegateChecker,
  type StoreApiRequest,
  type StoreApiResponse,
  type StoreApiRouter,
  type StoreHealthCheckResult,
  type StoreRouteContext,
  type StoreRouteModule,
} from "./route-context.js";
import { createAdminStoreRouteModule } from "./routes/admin-store.js";
import { createStorePlansRouteModule } from "./routes/store-plans.js";
import { createStoreSuppliersRouteModule } from "./routes/store-suppliers.js";

const FAIL_CLOSED_ADMIN_AUTH: AdminAuthPolicy = {
  tokenHashes: [],
  allowUnauthenticatedLocal: false,
};

export interface CreateStoreApiRouterOptions {
  readonly registry: PostgresZhixuRegistryStore;
  readonly chainReadClient: ChainReadClient;
  readonly adminAuth?: AdminAuthPolicy;
  readonly fallbackChainId?: number;
  readonly eip1271Verifier?: Eip1271SignatureVerifier;
  readonly stageViewDelegateChecker?: StageViewDelegateChecker;
  readonly checkHealth?: () => Promise<StoreHealthCheckResult>;
  readonly now?: () => Date;
}

export function createStoreApiRouter(options: CreateStoreApiRouterOptions): StoreApiRouter {
  const context: StoreRouteContext = {
    registry: options.registry,
    chainReadClient: options.chainReadClient,
    adminAuth: options.adminAuth ?? FAIL_CLOSED_ADMIN_AUTH,
    ...(options.fallbackChainId !== undefined ? { fallbackChainId: options.fallbackChainId } : {}),
    ...(options.eip1271Verifier ? { eip1271Verifier: options.eip1271Verifier } : {}),
    ...(options.stageViewDelegateChecker
      ? { stageViewDelegateChecker: options.stageViewDelegateChecker }
      : {}),
    ...(options.checkHealth ? { checkHealth: options.checkHealth } : {}),
    now: options.now ?? (() => new Date()),
  };
  const modules: readonly StoreRouteModule[] = [
    createAdminStoreRouteModule(),
    createStoreSuppliersRouteModule(),
    createStorePlansRouteModule(),
  ];

  return {
    async handle(request: StoreApiRequest): Promise<StoreApiResponse> {
      try {
        if (request.method === "GET" && request.pathname === "/healthz") {
          return handleHealthz(context);
        }

        for (const routeModule of modules) {
          const response = await routeModule.handle(request, context);
          if (response) {
            return response;
          }
        }

        return {
          status: 404,
          body: { error: "not_found" },
        };
      } catch (error) {
        return mapUnhandledError(error);
      }
    },
  };
}

async function handleHealthz(context: StoreRouteContext): Promise<StoreApiResponse> {
  if (context.checkHealth) {
    const result = await context.checkHealth();
    return {
      status: result.ok ? 200 : 503,
      body: {
        ok: result.ok,
        status: result.ok ? "ok" : "degraded",
        service: "zhixu-store-service",
        sourceOfTruth: "contracts-and-chain-events",
        reasons: result.reasons ?? [],
      },
    };
  }
  return {
    status: 200,
    body: {
      ok: true,
      status: "ok",
      service: "zhixu-store-service",
      sourceOfTruth: "contracts-and-chain-events",
      reasons: [],
    },
  };
}

function mapUnhandledError(error: unknown): StoreApiResponse {
  if (error instanceof InvalidPathParameterError) {
    return invalidPathParameterResponse();
  }
  if (error instanceof ChainReadError) {
    return mapChainReadError(error);
  }
  if (error instanceof Error && error.name === "RegistryValidationError") {
    return {
      status: 400,
      body: {
        error: "invalid_query",
        message: error.message || "invalid registry query",
      },
    };
  }
  if (error instanceof Error && error.name === "RegistryStorageError") {
    return {
      status: 503,
      body: {
        error: "zhixu_registry_unavailable",
        message: "the zhixu registry store is unavailable",
        retryable: true,
      },
    };
  }
  throw error;
}

function mapChainReadError(error: ChainReadError): StoreApiResponse {
  if (error.code === "behind_min_block") {
    return {
      status: 503,
      body: {
        error: "chain_projection_behind_min_block",
        ...(error.scannedThroughBlock !== undefined
          ? { scannedThroughBlock: error.scannedThroughBlock }
          : {}),
        ...(error.requiredBlock !== undefined ? { requiredBlock: error.requiredBlock } : {}),
        message: redactEndpointErrorMessage(error),
        retryable: true,
      },
    };
  }
  if (error.code === "plan_not_watched") {
    return {
      status: 422,
      body: {
        error: "plan_not_watched",
        ...(error.planId !== undefined ? { planId: error.planId } : {}),
        ...(error.unwatchedPlanIds !== undefined
          ? { unwatchedPlanIds: error.unwatchedPlanIds }
          : {}),
        ...(error.watchedPlanIds !== undefined ? { watchedPlanIds: error.watchedPlanIds } : {}),
        message: redactEndpointErrorMessage(error),
      },
    };
  }
  return {
    status: 503,
    body: {
      error: "chain_read_unavailable",
      message: redactEndpointErrorMessage(error),
      retryable: true,
    },
  };
}
