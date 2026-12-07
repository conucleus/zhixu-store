// Runnable CLI for batch disclosure receipt Merkle anchoring: loads exclusive
// Postgres + RPC + UVPComplianceAnchor configuration, wires viem public/wallet
// clients for anchorDisclosureRoot and disclosureRootAnchoredAt, and drives
// runDisclosureAnchorBatch in one-shot (--once) or polling (--interval-ms) mode.

import { Pool } from "pg";
import { createPublicClient, createWalletClient, defineChain, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { COMPLIANCE_ANCHOR_ABI } from "@uvp-eth/protocol-bindings";
import {
  ConfigError,
  consoleLogger,
  createRedactingLogger,
  normalizeAddress,
  normalizeBytes32,
  type Address,
  type Hex,
  type Logger,
} from "@uvp-eth/service-runtime";
import { ZERO_ADDRESS } from "@uvp-eth/store-spec";
import {
  PostgresZhixuRegistryStore,
  REGISTRY_MAX_QUERY_LIMIT,
} from "@zhixu-store/registry";
import {
  isDirectRun,
  optionalEnv,
  parseOptionalPositiveInteger,
  parsePositiveSafeInteger,
  parseRequiredHttpUrl,
  parseRequiredPostgresUrl,
  parseRuntimeEnv,
  type ServiceEnv,
  type StoreServiceRuntimeEnv,
} from "../config.js";
import {
  runDisclosureAnchorBatch,
  type AnchoredRootOnChainInfo,
  type DisclosureAnchorStore,
  type RunDisclosureAnchorBatchResult,
} from "../disclosure-anchor-keeper.js";
import { redactEndpointErrorMessage } from "../route-context.js";

const DEFAULT_ANCHOR_INTERVAL_MS = 30_000;
const DEFAULT_POOL_CONNECTION_TIMEOUT_MS = 5_000;
const DEFAULT_RECEIPT_TIMEOUT_MS = 120_000;
const ADVISORY_LOCK_ACQUIRE_SQL =
  "SELECT pg_try_advisory_lock(hashtext('zhixu_store_disclosure_anchor_keeper'), $1::int4) AS acquired";
const ADVISORY_LOCK_RELEASE_SQL =
  "SELECT pg_advisory_unlock(hashtext('zhixu_store_disclosure_anchor_keeper'), $1::int4)";

export interface AnchorKeeperCliConfig {
  readonly runtimeEnvironment: StoreServiceRuntimeEnv;
  readonly registryDatabaseUrl: string;
  readonly rpcUrl: string;
  readonly complianceAnchorAddress: Address;
  readonly anchorerPrivateKey: Hex;
  readonly chainId?: number;
  readonly once: boolean;
  readonly intervalMs: number;
  readonly batchSize?: number;
}

export function loadAnchorKeeperConfig(
  env: ServiceEnv = process.env,
  argv: readonly string[] = process.argv.slice(2),
): AnchorKeeperCliConfig {
  const runtimeEnvironment = parseRuntimeEnv(env);
  const registryDatabaseUrl = parseRequiredPostgresUrl(env, "ZHIXU_REGISTRY_DATABASE_URL");
  const rpcUrl = parseRequiredHttpUrl(env, "UVP_RPC_URL", runtimeEnvironment, false);
  const rawAnchorAddress = optionalEnv(env, "UVP_COMPLIANCE_ANCHOR_ADDRESS");
  if (!rawAnchorAddress) {
    throw new ConfigError("UVP_COMPLIANCE_ANCHOR_ADDRESS is required");
  }
  const complianceAnchorAddress = normalizeAddress(
    rawAnchorAddress,
    "UVP_COMPLIANCE_ANCHOR_ADDRESS",
  );
  if (complianceAnchorAddress === ZERO_ADDRESS) {
    throw new ConfigError("UVP_COMPLIANCE_ANCHOR_ADDRESS must not be the zero address");
  }
  const rawPrivateKey = optionalEnv(env, "ZHIXU_ANCHORER_PRIVATE_KEY");
  if (!rawPrivateKey) {
    throw new ConfigError("ZHIXU_ANCHORER_PRIVATE_KEY is required");
  }
  const anchorerPrivateKey = normalizeBytes32(rawPrivateKey, "ZHIXU_ANCHORER_PRIVATE_KEY");
  const chainId = parseOptionalPositiveInteger(env, "UVP_CHAIN_ID");
  let batchSize = parseOptionalPositiveInteger(env, "ZHIXU_ANCHOR_BATCH_SIZE");
  let intervalMs =
    parseOptionalPositiveInteger(env, "ZHIXU_ANCHOR_INTERVAL_MS") ?? DEFAULT_ANCHOR_INTERVAL_MS;
  let once = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--once") {
      once = true;
      continue;
    }
    if (arg === "--interval-ms" || arg.startsWith("--interval-ms=")) {
      const value = arg === "--interval-ms" ? argv[++i] : arg.slice("--interval-ms=".length);
      intervalMs = parsePositiveSafeInteger(value, "--interval-ms");
      continue;
    }
    if (arg === "--batch-size" || arg.startsWith("--batch-size=")) {
      const value = arg === "--batch-size" ? argv[++i] : arg.slice("--batch-size=".length);
      batchSize = parsePositiveSafeInteger(value, "--batch-size");
      continue;
    }
    throw new ConfigError(`unknown anchor-keeper argument: ${arg}`);
  }

  if (batchSize !== undefined && batchSize > REGISTRY_MAX_QUERY_LIMIT) {
    throw new ConfigError(`batch size must be between 1 and ${REGISTRY_MAX_QUERY_LIMIT}`);
  }

  return {
    runtimeEnvironment,
    registryDatabaseUrl,
    rpcUrl,
    complianceAnchorAddress,
    anchorerPrivateKey,
    ...(chainId !== undefined ? { chainId } : {}),
    once,
    intervalMs,
    ...(batchSize !== undefined ? { batchSize } : {}),
  };
}

export interface ViemDisclosureAnchorClient {
  readonly chainId: number;
  readonly anchorerAddress: Address;
  readonly findAnchoredRootOnChain: (
    merkleRoot: Hex,
  ) => Promise<AnchoredRootOnChainInfo | undefined>;
  readonly anchorRootOnChain: (merkleRoot: Hex, batchMetaHash: Hex) => Promise<Hex>;
}

export async function createViemDisclosureAnchorClient(params: {
  readonly rpcUrl: string;
  readonly complianceAnchorAddress: Address;
  readonly anchorerPrivateKey: Hex;
  readonly chainId?: number;
}): Promise<ViemDisclosureAnchorClient> {
  const account = privateKeyToAccount(params.anchorerPrivateKey);
  const publicClient = createPublicClient({ transport: http(params.rpcUrl) });
  const rpcChainId = await publicClient.getChainId();
  if (params.chainId !== undefined && params.chainId !== rpcChainId) {
    throw new ConfigError(
      `UVP_CHAIN_ID (${params.chainId}) does not match RPC chainId (${rpcChainId})`,
    );
  }
  const chainId = params.chainId ?? rpcChainId;
  const chain = defineChain({
    id: chainId,
    name: `uvp-${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [params.rpcUrl] } },
  });
  const walletClient = createWalletClient({
    account,
    chain,
    transport: http(params.rpcUrl),
  });

  return {
    chainId,
    anchorerAddress: account.address.toLowerCase() as Address,
    async findAnchoredRootOnChain(merkleRoot: Hex): Promise<AnchoredRootOnChainInfo | undefined> {
      const rawAnchoredAt = await publicClient.readContract({
        address: params.complianceAnchorAddress,
        abi: COMPLIANCE_ANCHOR_ABI,
        functionName: "disclosureRootAnchoredAt",
        args: [account.address, merkleRoot],
      });
      const anchoredAt = Number(rawAnchoredAt);
      if (!Number.isSafeInteger(anchoredAt) || anchoredAt <= 0) {
        return undefined;
      }
      return { anchoredAt };
    },
    async anchorRootOnChain(merkleRoot: Hex, batchMetaHash: Hex): Promise<Hex> {
      const txHash = await walletClient.writeContract({
        address: params.complianceAnchorAddress,
        abi: COMPLIANCE_ANCHOR_ABI,
        functionName: "anchorDisclosureRoot",
        args: [merkleRoot, batchMetaHash],
      });
      const receipt = await publicClient.waitForTransactionReceipt({
        hash: txHash,
        timeout: DEFAULT_RECEIPT_TIMEOUT_MS,
      });
      if (receipt.status !== "success") {
        throw new Error(`anchorDisclosureRoot transaction reverted: ${txHash}`);
      }
      return txHash;
    },
  };
}

export interface RunAnchorKeeperCliOptions {
  readonly env?: ServiceEnv;
  readonly argv?: readonly string[];
  readonly logger?: Logger;
  readonly store?: DisclosureAnchorStore;
  readonly anchorClient?: ViemDisclosureAnchorClient;
}

export async function runAnchorKeeperCli(
  options?: RunAnchorKeeperCliOptions,
): Promise<readonly RunDisclosureAnchorBatchResult[]> {
  const config = loadAnchorKeeperConfig(options?.env, options?.argv);
  const logger = createRedactingLogger(options?.logger ?? consoleLogger, true);
  const anchorClient =
    options?.anchorClient ??
    (await createViemDisclosureAnchorClient({
      rpcUrl: config.rpcUrl,
      complianceAnchorAddress: config.complianceAnchorAddress,
      anchorerPrivateKey: config.anchorerPrivateKey,
      ...(config.chainId !== undefined ? { chainId: config.chainId } : {}),
    }));

  let ownedPool: Pool | undefined;
  let stopping = false;
  let sleepTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeSleep: (() => void) | undefined;

  const requestStop = (signal: NodeJS.Signals): void => {
    stopping = true;
    logger.info("disclosure anchor keeper shutting down", { signal });
    if (sleepTimer !== undefined) {
      clearTimeout(sleepTimer);
      sleepTimer = undefined;
    }
    wakeSleep?.();
  };

  const onSigint = (): void => requestStop("SIGINT");
  const onSigterm = (): void => requestStop("SIGTERM");

  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigterm);

  const sleepInterval = async (): Promise<void> => {
    await new Promise<void>((resolveSleep) => {
      wakeSleep = resolveSleep;
      sleepTimer = setTimeout(() => {
        sleepTimer = undefined;
        wakeSleep = undefined;
        resolveSleep();
      }, config.intervalMs);
    });
  };

  try {
    let store = options?.store;
    if (!store) {
      ownedPool = new Pool({
        connectionString: config.registryDatabaseUrl,
        connectionTimeoutMillis: DEFAULT_POOL_CONNECTION_TIMEOUT_MS,
      });
      ownedPool.on("error", (error: Error) => {
        logger.error("registry postgres pool error", {
          message: redactEndpointErrorMessage(error),
        });
      });
      store = new PostgresZhixuRegistryStore({ pool: ownedPool });
    }

    const activeStore = store;
    const advisoryLockPool = ownedPool;
    const advisoryLockKey = anchorClient.chainId & 0x7fffffff;

    const runOnce = async (): Promise<RunDisclosureAnchorBatchResult | undefined> => {
      const executeBatch = (): Promise<RunDisclosureAnchorBatchResult> =>
        runDisclosureAnchorBatch({
          chainId: anchorClient.chainId,
          anchorer: anchorClient.anchorerAddress,
          store: activeStore,
          anchorRootOnChain: anchorClient.anchorRootOnChain,
          findAnchoredRootOnChain: anchorClient.findAnchoredRootOnChain,
          ...(config.batchSize !== undefined ? { batchSize: config.batchSize } : {}),
        });

      if (!advisoryLockPool) {
        return executeBatch();
      }

      const client = await advisoryLockPool.connect();
      let acquired = false;
      let unlockFailed = false;
      let clientErrored = false;
      const onClientError = (error: Error) => {
        clientErrored = true;
        logger.warn("advisory lock Postgres client error", {
          message: redactEndpointErrorMessage(error),
        });
      };
      client.on("error", onClientError);
      try {
        const lockResult = await client.query<{ acquired: boolean }>(ADVISORY_LOCK_ACQUIRE_SQL, [
          advisoryLockKey,
        ]);
        acquired = lockResult.rows[0]?.acquired === true;
        if (!acquired) {
          logger.info("disclosure anchor batch skipped: advisory lock held by another instance", {
            chainId: anchorClient.chainId,
            anchorer: anchorClient.anchorerAddress,
          });
          return undefined;
        }
        return await executeBatch();
      } finally {
        if (acquired && !clientErrored) {
          try {
            await client.query(ADVISORY_LOCK_RELEASE_SQL, [advisoryLockKey]);
          } catch {
            unlockFailed = true;
          }
        }
        client.off("error", onClientError);
        client.release(unlockFailed || clientErrored);
      }
    };

    const results: RunDisclosureAnchorBatchResult[] = [];
    let lastResult: RunDisclosureAnchorBatchResult | undefined;
    logger.info("disclosure anchor keeper started", {
      chainId: anchorClient.chainId,
      anchorer: anchorClient.anchorerAddress,
      complianceAnchorAddress: config.complianceAnchorAddress,
      once: config.once,
      intervalMs: config.intervalMs,
    });

    for (;;) {
      let batchResult: RunDisclosureAnchorBatchResult | undefined;
      try {
        batchResult = await runOnce();
      } catch (error) {
        if (config.once) {
          throw error;
        }
        logger.error("disclosure anchor batch failed", {
          chainId: anchorClient.chainId,
          anchorer: anchorClient.anchorerAddress,
          message: redactEndpointErrorMessage(error),
        });
        if (stopping) {
          break;
        }
        await sleepInterval();
        if (stopping) {
          break;
        }
        continue;
      }
      if (batchResult === undefined) {
        if (config.once || stopping) {
          break;
        }
        await sleepInterval();
        if (stopping) {
          break;
        }
        continue;
      }
      if (config.once) {
        results.push(batchResult);
      } else {
        lastResult = batchResult;
      }
      if (batchResult.anchoredCount > 0) {
        logger.info("anchored disclosure receipt batch", {
          chainId: anchorClient.chainId,
          anchorer: batchResult.anchorer,
          anchoredCount: batchResult.anchoredCount,
          anchorRoot: batchResult.anchorRoot,
          ...(batchResult.anchorTxHash ? { anchorTxHash: batchResult.anchorTxHash } : {}),
        });
      }

      if (config.once) {
        if (batchResult.anchoredCount === 0 || stopping) {
          break;
        }
        continue;
      }

      if (stopping) {
        break;
      }

      if (batchResult.anchoredCount === 0) {
        await sleepInterval();
        if (stopping) {
          break;
        }
      }
    }
    return config.once ? results : lastResult !== undefined ? [lastResult] : [];
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    if (sleepTimer !== undefined) {
      clearTimeout(sleepTimer);
      sleepTimer = undefined;
    }
    wakeSleep = undefined;
    if (ownedPool) {
      await ownedPool.end();
    }
  }
}

if (isDirectRun(import.meta.url)) {
  void runAnchorKeeperCli().catch((error: unknown) => {
    const logger = createRedactingLogger(consoleLogger, true);
    logger.error("disclosure anchor keeper failed", {
      message: redactEndpointErrorMessage(error),
    });
    process.exit(1);
  });
}
