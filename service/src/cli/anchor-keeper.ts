// Runnable CLI for batch disclosure receipt Merkle anchoring: loads exclusive
// Postgres + RPC + UVPComplianceAnchor configuration, wires viem public/wallet
// clients for anchorDisclosureRoot and disclosureRootAnchoredAt, and drives
// runDisclosureAnchorBatch in one-shot (--once) or polling (--interval-ms) mode.

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
import { ZERO_ADDRESS } from "@zhixu-store/contract";
import { PostgresZhixuRegistryStore } from "@zhixu-store/registry";
import {
  optionalEnv,
  parseOptionalPositiveInteger,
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

const DEFAULT_ANCHOR_INTERVAL_MS = 30_000;
const MAX_BATCH_SIZE = 1_000;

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
  const rpcUrl = parseRequiredHttpUrl(env, "UVP_RPC_URL", runtimeEnvironment, {
    forbidCredentialsAndQuery: false,
    stripTrailingSlash: false,
  });
  const rawAnchorAddress = optionalEnv(env, "UVP_COMPLIANCE_ANCHOR_ADDRESS");
  if (!rawAnchorAddress) {
    throw new ConfigError("UVP_COMPLIANCE_ANCHOR_ADDRESS is required");
  }
  const complianceAnchorAddress = normalizeAddress(
    rawAnchorAddress,
    "UVP_COMPLIANCE_ANCHOR_ADDRESS",
  );
  if (complianceAnchorAddress.toLowerCase() === ZERO_ADDRESS) {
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
      intervalMs = parsePositiveCliInt(value, "--interval-ms");
      continue;
    }
    if (arg === "--batch-size" || arg.startsWith("--batch-size=")) {
      const value = arg === "--batch-size" ? argv[++i] : arg.slice("--batch-size=".length);
      batchSize = parsePositiveCliInt(value, "--batch-size");
      continue;
    }
    throw new ConfigError(`unknown anchor-keeper argument: ${arg}`);
  }

  if (batchSize !== undefined && batchSize > MAX_BATCH_SIZE) {
    throw new ConfigError(`batch size must be between 1 and ${MAX_BATCH_SIZE}`);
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
      const anchoredAt = typeof rawAnchoredAt === "bigint" ? Number(rawAnchoredAt) : Number(rawAnchoredAt);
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
      const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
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

  try {
    let store = options?.store;
    if (!store) {
      ownedPool = new Pool({ connectionString: config.registryDatabaseUrl });
      store = new PostgresZhixuRegistryStore({ pool: ownedPool });
    }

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
      const batchResult = await runDisclosureAnchorBatch({
        chainId: anchorClient.chainId,
        anchorer: anchorClient.anchorerAddress,
        store,
        anchorRootOnChain: anchorClient.anchorRootOnChain,
        findAnchoredRootOnChain: anchorClient.findAnchoredRootOnChain,
        ...(config.batchSize !== undefined ? { batchSize: config.batchSize } : {}),
      });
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
        await new Promise<void>((resolveSleep) => {
          wakeSleep = resolveSleep;
          sleepTimer = setTimeout(() => {
            sleepTimer = undefined;
            wakeSleep = undefined;
            resolveSleep();
          }, config.intervalMs);
        });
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

function parsePositiveCliInt(raw: string | undefined, flag: string): number {
  if (!raw || !/^[1-9][0-9]*$/u.test(raw.trim())) {
    throw new ConfigError(`${flag} must be a positive safe integer`);
  }
  const parsed = Number(raw.trim());
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new ConfigError(`${flag} must be a positive safe integer`);
  }
  return parsed;
}

function isDirectRun(metaUrl: string, argv: readonly string[] = process.argv): boolean {
  const entrypoint = argv[1];
  if (typeof entrypoint !== "string" || entrypoint.length === 0) {
    return false;
  }
  return metaUrl === pathToFileURL(resolve(entrypoint)).href;
}

if (isDirectRun(import.meta.url)) {
  void runAnchorKeeperCli().catch((error: unknown) => {
    const logger = createRedactingLogger(consoleLogger, true);
    logger.error("disclosure anchor keeper failed", {
      message: error instanceof Error ? error.message : String(error),
    });
    process.exit(1);
  });
}
