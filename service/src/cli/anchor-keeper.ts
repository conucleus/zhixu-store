// Runnable CLI for batch disclosure receipt Merkle anchoring: loads exclusive
// Postgres + RPC + UVPComplianceAnchor configuration, wires viem public/wallet
// clients for anchorDisclosureRoot and disclosureRootAnchoredAt, and drives
// runDisclosureAnchorBatch in one-shot (--once) or polling (--interval-ms) mode.

import { Pool } from "pg";
import {
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { COMPLIANCE_ANCHOR_ABI } from "@uvp-eth/protocol-bindings";
import {
  ConfigError,
  consoleLogger,
  createRedactingLogger,
  isDirectCliEntry,
  normalizeAddress,
  normalizeBytes32,
  parseOptionalHttpUrlEnv,
  parsePositiveIntEnv,
  parsePostgresUrlEnv,
  parseRequiredHttpUrlEnv,
  parseRuntimeEnvironment,
  readEnvString,
  redactEndpointErrorMessage,
  type Address,
  type Hex,
  type Logger,
  type ServiceEnv,
} from "@uvp-eth/service-runtime";
import { ZERO_ADDRESS } from "@uvp-eth/store-spec";
import {
  createChainReadClient,
  type ChainReadClient,
} from "@uvp-eth/uvp-client/chain-read";
import {
  PostgresZhixuRegistryStore,
  REGISTRY_MAX_QUERY_LIMIT,
} from "@zhixu-store/registry";
import {
  CHAIN_SERVICES_READ_TIMEOUT_MS,
  type StoreServiceRuntimeEnv,
} from "../config.js";
import {
  runDisclosureAnchorBatch,
  type AnchorRootOnChainOptions,
  type AnchoredRootOnChainInfo,
  type DisclosureAnchorStore,
  type RunDisclosureAnchorBatchResult,
} from "../disclosure-anchor-keeper.js";

const DEFAULT_ANCHOR_INTERVAL_MS = 30_000;
const DEFAULT_POOL_CONNECTION_TIMEOUT_MS = 5_000;
const DEFAULT_POOL_STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_POOL_QUERY_TIMEOUT_MS = 30_000;
const DEFAULT_RECEIPT_TIMEOUT_MS = 120_000;
const DEFAULT_LOG_LOOKBACK_BLOCKS = 10_000n;
const ADVISORY_LOCK_ACQUIRE_SQL =
  "SELECT pg_try_advisory_lock(hashtext('zhixu_store_disclosure_anchor_keeper'), $1::int4) AS acquired";
const ADVISORY_LOCK_RELEASE_SQL =
  "SELECT pg_advisory_unlock(hashtext('zhixu_store_disclosure_anchor_keeper'), $1::int4)";

export interface AnchorKeeperCliConfig {
  readonly runtimeEnvironment: StoreServiceRuntimeEnv;
  readonly registryDatabaseUrl: string;
  readonly rpcUrl: string;
  readonly chainReadBaseUrl?: string;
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
  const runtimeEnvironment = parseRuntimeEnvironment(env, "ZHIXU_STORE_RUNTIME_ENV", "local");
  const registryDatabaseUrl = parsePostgresUrlEnv(env, "ZHIXU_REGISTRY_DATABASE_URL");
  const rpcUrl = parseRequiredHttpUrlEnv(env, "UVP_RPC_URL", runtimeEnvironment, {
    strictEndpoint: false,
  });
  const chainReadBaseUrl = parseOptionalHttpUrlEnv(
    env,
    "CHAIN_SERVICES_READ_URL",
    runtimeEnvironment,
    { strictEndpoint: true },
  );
  const rawAnchorAddress = readEnvString(env, "UVP_COMPLIANCE_ANCHOR_ADDRESS");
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
  const rawPrivateKey = readEnvString(env, "ZHIXU_ANCHORER_PRIVATE_KEY");
  if (!rawPrivateKey) {
    throw new ConfigError("ZHIXU_ANCHORER_PRIVATE_KEY is required");
  }
  const anchorerPrivateKey = normalizeBytes32(rawPrivateKey, "ZHIXU_ANCHORER_PRIVATE_KEY");
  const chainId = parsePositiveIntEnv(env, "UVP_CHAIN_ID");
  let batchSize = parsePositiveIntEnv(env, "ZHIXU_ANCHOR_BATCH_SIZE");
  let intervalMs =
    parsePositiveIntEnv(env, "ZHIXU_ANCHOR_INTERVAL_MS") ?? DEFAULT_ANCHOR_INTERVAL_MS;
  let once = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--once") {
      once = true;
      continue;
    }
    if (arg === "--interval-ms" || arg.startsWith("--interval-ms=")) {
      const value = arg === "--interval-ms" ? argv[++i] : arg.slice("--interval-ms=".length);
      intervalMs = parsePositiveSafeIntegerArg(value, "--interval-ms");
      continue;
    }
    if (arg === "--batch-size" || arg.startsWith("--batch-size=")) {
      const value = arg === "--batch-size" ? argv[++i] : arg.slice("--batch-size=".length);
      batchSize = parsePositiveSafeIntegerArg(value, "--batch-size");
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
    ...(chainReadBaseUrl !== undefined ? { chainReadBaseUrl } : {}),
    complianceAnchorAddress,
    anchorerPrivateKey,
    ...(chainId !== undefined ? { chainId } : {}),
    once,
    intervalMs,
    ...(batchSize !== undefined ? { batchSize } : {}),
  };
}

function parsePositiveSafeIntegerArg(raw: string | undefined, label: string): number {
  const trimmed = raw?.trim();
  if (!trimmed || !/^[1-9][0-9]*$/u.test(trimmed)) {
    throw new ConfigError(`${label} must be a positive safe integer`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${label} must be a positive safe integer`);
  }
  return parsed;
}

export interface ViemDisclosureAnchorClient {
  readonly chainId: number;
  readonly anchorerAddress: Address;
  readonly findAnchoredRootOnChain: (
    merkleRoot: Hex,
  ) => Promise<AnchoredRootOnChainInfo | undefined>;
  readonly waitForPendingTransaction?: (
    txHash: Hex,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<"confirmed" | "reverted" | "not_found">;
  readonly anchorRootOnChain: (
    merkleRoot: Hex,
    batchMetaHash: Hex,
    options?: AnchorRootOnChainOptions,
  ) => Promise<Hex>;
}

export async function createViemDisclosureAnchorClient(params: {
  readonly rpcUrl: string;
  readonly complianceAnchorAddress: Address;
  readonly anchorerPrivateKey: Hex;
  readonly chainId?: number;
  readonly chainReadClient?: ChainReadClient;
}): Promise<ViemDisclosureAnchorClient> {
  const account = privateKeyToAccount(params.anchorerPrivateKey);
  const anchorerAddress = account.address.toLowerCase() as Address;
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

  const lookupAnchoredRootTxHash = async (merkleRoot: Hex): Promise<Hex | undefined> => {
    const normalizedRoot = merkleRoot.toLowerCase() as Hex;
    if (params.chainReadClient) {
      try {
        const indexed = await params.chainReadClient.listComplianceAnchoredRoots({
          anchorers: [anchorerAddress],
          roots: [normalizedRoot],
          limit: 1,
        });
        const match = indexed.roots.find(
          (entry) =>
            entry.anchorer.toLowerCase() === anchorerAddress &&
            entry.merkleRoot.toLowerCase() === normalizedRoot,
        );
        if (match?.transactionHash) {
          return match.transactionHash.toLowerCase() as Hex;
        }
      } catch {
        // Fall through to direct RPC event log lookup when chain-read is unavailable.
      }
    }

    const queryEventWindow = async (
      fromBlock: bigint,
      toBlock: bigint | "latest",
    ): Promise<Hex | undefined> => {
      const logs = await publicClient.getContractEvents({
        address: params.complianceAnchorAddress,
        abi: COMPLIANCE_ANCHOR_ABI,
        eventName: "DisclosureRootAnchored",
        args: {
          merkleRoot: normalizedRoot,
          anchorer: account.address,
        },
        fromBlock,
        toBlock,
      });
      const txHash = logs[logs.length - 1]?.transactionHash;
      return txHash ? (txHash.toLowerCase() as Hex) : undefined;
    };

    try {
      const latestBlock = await publicClient.getBlockNumber();
      const recentFromBlock =
        latestBlock > DEFAULT_LOG_LOOKBACK_BLOCKS
          ? latestBlock - DEFAULT_LOG_LOOKBACK_BLOCKS
          : 0n;
      const recentTxHash = await queryEventWindow(recentFromBlock, "latest");
      if (recentTxHash) {
        return recentTxHash;
      }
      if (recentFromBlock > 0n) {
        return await queryEventWindow(0n, recentFromBlock - 1n);
      }
    } catch {
      // Best-effort log lookup: avoid blocking crash recovery if RPC refuses log scan.
    }
    return undefined;
  };

  return {
    chainId,
    anchorerAddress,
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
      const transactionHash = await lookupAnchoredRootTxHash(merkleRoot);
      return {
        anchoredAt,
        ...(transactionHash !== undefined ? { transactionHash } : {}),
      };
    },
    async waitForPendingTransaction(
      txHash: Hex,
      options?: { readonly signal?: AbortSignal },
    ): Promise<"confirmed" | "reverted" | "not_found"> {
      options?.signal?.throwIfAborted();
      try {
        const receipt = await publicClient.getTransactionReceipt({ hash: txHash });
        if (receipt.status !== "success") {
          return "reverted";
        }
        return receipt.from.toLowerCase() === anchorerAddress.toLowerCase() &&
          receipt.to?.toLowerCase() === params.complianceAnchorAddress.toLowerCase()
          ? "confirmed"
          : "not_found";
      } catch {
        // Receipt not yet available; check whether the transaction is still in mempool.
      }
      options?.signal?.throwIfAborted();
      try {
        await publicClient.getTransaction({ hash: txHash });
      } catch (error) {
        if (
          error instanceof TransactionNotFoundError ||
          error instanceof TransactionReceiptNotFoundError
        ) {
          return "not_found";
        }
        throw error;
      }
      const receipt = await raceWithAbort(
        publicClient.waitForTransactionReceipt({
          hash: txHash,
          timeout: DEFAULT_RECEIPT_TIMEOUT_MS,
        }),
        options?.signal,
      );
      options?.signal?.throwIfAborted();
      if (receipt.status !== "success") {
        return "reverted";
      }
      return receipt.from.toLowerCase() === anchorerAddress.toLowerCase() &&
        receipt.to?.toLowerCase() === params.complianceAnchorAddress.toLowerCase()
        ? "confirmed"
        : "not_found";
    },
    async anchorRootOnChain(
      merkleRoot: Hex,
      batchMetaHash: Hex,
      options?: AnchorRootOnChainOptions,
    ): Promise<Hex> {
      options?.signal?.throwIfAborted();
      const txHash = await walletClient.writeContract({
        address: params.complianceAnchorAddress,
        abi: COMPLIANCE_ANCHOR_ABI,
        functionName: "anchorDisclosureRoot",
        args: [merkleRoot, batchMetaHash],
      });
      await options?.onTransactionSubmitted?.(txHash);
      const receipt = await raceWithAbort(
        publicClient.waitForTransactionReceipt({
          hash: txHash,
          timeout: DEFAULT_RECEIPT_TIMEOUT_MS,
        }),
        options?.signal,
      );
      if (receipt.status !== "success") {
        const rawAnchoredAt = await publicClient.readContract({
          address: params.complianceAnchorAddress,
          abi: COMPLIANCE_ANCHOR_ABI,
          functionName: "disclosureRootAnchoredAt",
          args: [account.address, merkleRoot],
        });
        const anchoredAt = Number(rawAnchoredAt);
        if (Number.isSafeInteger(anchoredAt) && anchoredAt > 0) {
          throw new Error(`RootAlreadyAnchored: anchorDisclosureRoot transaction reverted: ${txHash}`);
        }
        throw new Error(`anchorDisclosureRoot transaction reverted: ${txHash}`);
      }
      options?.signal?.throwIfAborted();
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
  const chainReadClient = config.chainReadBaseUrl
    ? createChainReadClient({
        baseUrl: config.chainReadBaseUrl,
        timeoutMs: CHAIN_SERVICES_READ_TIMEOUT_MS,
      })
    : undefined;
  const anchorClient =
    options?.anchorClient ??
    (await createViemDisclosureAnchorClient({
      rpcUrl: config.rpcUrl,
      complianceAnchorAddress: config.complianceAnchorAddress,
      anchorerPrivateKey: config.anchorerPrivateKey,
      ...(config.chainId !== undefined ? { chainId: config.chainId } : {}),
      ...(chainReadClient ? { chainReadClient } : {}),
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
        statement_timeout: DEFAULT_POOL_STATEMENT_TIMEOUT_MS,
        query_timeout: DEFAULT_POOL_QUERY_TIMEOUT_MS,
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
      const executeBatch = (signal?: AbortSignal): Promise<RunDisclosureAnchorBatchResult> =>
        runDisclosureAnchorBatch({
          chainId: anchorClient.chainId,
          anchorer: anchorClient.anchorerAddress,
          store: activeStore,
          anchorRootOnChain: anchorClient.anchorRootOnChain,
          findAnchoredRootOnChain: anchorClient.findAnchoredRootOnChain,
          ...(anchorClient.waitForPendingTransaction !== undefined
            ? { waitForPendingTransaction: anchorClient.waitForPendingTransaction }
            : {}),
          ...(config.batchSize !== undefined ? { batchSize: config.batchSize } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });

      if (!advisoryLockPool) {
        return executeBatch();
      }

      const client = await advisoryLockPool.connect();
      let acquired = false;
      let unlockFailed = false;
      let clientErrored = false;
      const abortController = new AbortController();
      const onClientError = (error: Error) => {
        clientErrored = true;
        abortController.abort(
          new Error("advisory lock Postgres connection lost", { cause: error }),
        );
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
        return await executeBatch(abortController.signal);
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

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    const reason: unknown = signal.reason;
    return Promise.reject(reason instanceof Error ? reason : new Error("operation aborted"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      const reason: unknown = signal.reason;
      reject(reason instanceof Error ? reason : new Error("operation aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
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

if (isDirectCliEntry(import.meta.url, process.argv[1])) {
  void runAnchorKeeperCli().catch((error: unknown) => {
    const logger = createRedactingLogger(consoleLogger, true);
    logger.error("disclosure anchor keeper failed", {
      message: redactEndpointErrorMessage(error),
    });
    process.exit(1);
  });
}
