// Public entrypoint for @zhixu-store/service: config loader, admin auth,
// batch Merkle anchorer, Store HTTP router, Node server, and keeper CLI.

export {
  DEFAULT_STORE_SERVICE_PORT,
  loadStoreServiceConfigFromEnv,
  type ServiceEnv,
  type StoreServiceConfig,
  type StoreServiceRuntimeEnv,
} from "./config.js";
export {
  authorizeAdminRequest,
  hashAdminToken,
  type AdminAuthPolicy,
  type AdminAuthResult,
} from "./admin-auth.js";
export {
  RegistryAttestationLimitExceededError,
  type StageViewDelegateChecker,
  type StoreApiRequest,
  type StoreApiResponse,
  type StoreApiRouter,
  type StoreHealthCheckResult,
} from "./route-context.js";
export {
  runDisclosureAnchorBatch,
  type AnchoredRootOnChainInfo,
  type DisclosureAnchorStore,
  type RunDisclosureAnchorBatchParams,
  type RunDisclosureAnchorBatchResult,
} from "./disclosure-anchor-keeper.js";
export { createStoreApiRouter, type CreateStoreApiRouterOptions } from "./router.js";
export { startStoreApiServer, type StartStoreApiServerOptions } from "./server.js";
export {
  createViemDisclosureAnchorClient,
  loadAnchorKeeperConfig,
  runAnchorKeeperCli,
  type AnchorKeeperCliConfig,
  type RunAnchorKeeperCliOptions,
  type ViemDisclosureAnchorClient,
} from "./cli/anchor-keeper.js";
