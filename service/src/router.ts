// Top-level Store HTTP router: serves /healthz, /.well-known/uvp-store
// capability discovery, /store/* read and visibility-policy mirror routes, and
// authenticated /admin/store/* write routes, propagating ChainReadError and
// registry storage/validation failures explicitly.

import {
  InvalidPathParameterError,
  invalidPathParameterResponse,
  redactEndpointErrorMessage,
  type Address,
} from "@uvp-eth/service-runtime";
import {
  STORE_DISCOVERY_PATH,
  type StoreDiscoveryDocument,
} from "@uvp-eth/store-spec";
import { ChainReadError, type ChainReadClient } from "@uvp-eth/uvp-client/chain-read";
import {
  Eip1271RpcError,
  RegistryStorageError,
  RegistryValidationError,
  type Eip1271SignatureVerifier,
  type PostgresZhixuRegistryStore,
} from "@zhixu-store/registry";
import type { AdminAuthPolicy } from "./admin-auth.js";
import {
  RegistryAttestationLimitExceededError,
  StageViewDelegateRpcError,
  resolveRouteChainId,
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
  readonly complianceAnchorAddress?: Address;
  readonly portalUrl?: string;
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
    ...(options.complianceAnchorAddress !== undefined
      ? { complianceAnchorAddress: options.complianceAnchorAddress }
      : {}),
    ...(options.portalUrl !== undefined ? { portalUrl: options.portalUrl } : {}),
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
          return await handleHealthz(context);
        }
        if (request.method === "GET" && request.pathname === STORE_DISCOVERY_PATH) {
          return await handleDiscovery(context);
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
  const result = context.checkHealth ? await context.checkHealth() : { ok: true };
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

async function handleDiscovery(context: StoreRouteContext): Promise<StoreApiResponse> {
  const chainId = await resolveRouteChainId(context);
  const document: StoreDiscoveryDocument = {
    chainIds: [chainId],
    ...(context.complianceAnchorAddress !== undefined
      ? { complianceAnchorAddress: context.complianceAnchorAddress }
      : {}),
    ...(context.portalUrl !== undefined ? { portalUrl: context.portalUrl } : {}),
    capabilities: {
      visibilityPolicyMirror: true,
      onChainDisclosureCommitment: true,
      disclosureReceipts: true,
    },
  };
  return {
    status: 200,
    body: document,
  };
}

function mapUnhandledError(error: unknown): StoreApiResponse {
  if (error instanceof InvalidPathParameterError) {
    return invalidPathParameterResponse();
  }
  if (error instanceof RegistryAttestationLimitExceededError) {
    return {
      status: 503,
      body: {
        error: error.code,
        message: error.message,
        retryable: false,
      },
    };
  }
  if (error instanceof ChainReadError) {
    return mapChainReadError(error);
  }
  if (error instanceof RegistryValidationError) {
    return {
      status: 400,
      body: {
        error: "invalid_query",
        message: error.message || "invalid registry query",
      },
    };
  }
  if (error instanceof Eip1271RpcError) {
    return {
      status: 503,
      body: {
        error: error.code,
        message: "EIP-1271 signature verification RPC is unavailable",
        retryable: true,
      },
    };
  }
  if (error instanceof StageViewDelegateRpcError) {
    return {
      status: 503,
      body: {
        error: error.code,
        message: "stage view delegate verification RPC is unavailable",
        retryable: true,
      },
    };
  }
  if (error instanceof RegistryStorageError) {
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
  return {
    status: 503,
    body: {
      error: "chain_read_unavailable",
      message: redactEndpointErrorMessage(error),
      retryable: true,
    },
  };
}
