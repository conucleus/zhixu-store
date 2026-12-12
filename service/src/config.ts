// Environment configuration loader for @zhixu-store/service: validates
// the exclusive ZHIXU_REGISTRY_DATABASE_URL, HTTP CHAIN_SERVICES_READ_URL,
// admin write token SHA-256 hashes, and optional read-only RPC/delegate/CORS
// server settings fail-closed.

import {
  ConfigError,
  isLoopbackBindHost,
  normalizeAddress,
  parseAllowedOrigins,
  parseBooleanEnv,
  parseOptionalHttpUrlEnv,
  parsePortEnv,
  parsePositiveIntEnv,
  parsePostgresUrlEnv,
  parseRequiredHttpUrlEnv,
  parseRuntimeEnvironment,
  parseSha256HexListEnv,
  parseTrustedProxyIps,
  readEnvString,
  type Address,
  type RuntimeEnvironment,
  type ServiceEnv,
} from "@uvp-eth/service-runtime";
import { ZERO_ADDRESS } from "@uvp-eth/store-spec";

export type StoreServiceRuntimeEnv = RuntimeEnvironment;
export type { ServiceEnv };

export const DEFAULT_STORE_SERVICE_PORT = 8789;
export const CHAIN_SERVICES_READ_TIMEOUT_MS = 10_000;

export interface StoreServiceConfig {
  readonly runtimeEnvironment: StoreServiceRuntimeEnv;
  readonly database: {
    readonly registryUrl: string;
    readonly migrationsAutoRun: boolean;
  };
  readonly chainRead: {
    readonly baseUrl: string;
  };
  readonly chain: {
    readonly chainId?: number;
    readonly rpcUrl?: string;
    readonly complianceAnchorAddress?: Address;
  };
  readonly admin: {
    readonly tokenHashes: readonly string[];
  };
  readonly api: {
    readonly host: string;
    readonly port: number;
    readonly portalUrl?: string;
    readonly corsAllowedOrigins: readonly string[];
    readonly trustedProxyIps?: readonly string[];
  };
}

export function loadStoreServiceConfigFromEnv(
  env: ServiceEnv = process.env,
): StoreServiceConfig {
  const host = readEnvString(env, "ZHIXU_STORE_HOST") ?? "127.0.0.1";
  const explicitRuntimeEnv = readEnvString(env, "ZHIXU_STORE_RUNTIME_ENV");
  if (explicitRuntimeEnv === undefined && !isLoopbackBindHost(host)) {
    throw new ConfigError(
      "ZHIXU_STORE_RUNTIME_ENV must be explicitly set when ZHIXU_STORE_HOST is not a loopback host",
    );
  }
  const runtimeEnvironment = parseRuntimeEnvironment(env, "ZHIXU_STORE_RUNTIME_ENV", "local");
  const registryUrl = parsePostgresUrlEnv(env, "ZHIXU_REGISTRY_DATABASE_URL");
  const chainReadBaseUrl = parseRequiredHttpUrlEnv(
    env,
    "CHAIN_SERVICES_READ_URL",
    runtimeEnvironment,
    { strictEndpoint: true },
  );
  const chainId = parsePositiveIntEnv(env, "UVP_CHAIN_ID");
  const rpcUrl = parseOptionalHttpUrlEnv(env, "UVP_RPC_URL", runtimeEnvironment);
  const rawAnchorAddress = readEnvString(env, "UVP_COMPLIANCE_ANCHOR_ADDRESS");
  const complianceAnchorAddress =
    rawAnchorAddress !== undefined
      ? normalizeAddress(rawAnchorAddress, "UVP_COMPLIANCE_ANCHOR_ADDRESS")
      : undefined;
  if (complianceAnchorAddress === ZERO_ADDRESS) {
    throw new ConfigError("UVP_COMPLIANCE_ANCHOR_ADDRESS must not be the zero address");
  }
  const adminTokenHashes = parseSha256HexListEnv(env, "ZHIXU_STORE_ADMIN_TOKEN_HASHES");
  const port = parsePortEnv(env, "ZHIXU_STORE_PORT", DEFAULT_STORE_SERVICE_PORT);
  const portalUrl = parseOptionalHttpUrlEnv(
    env,
    "ZHIXU_STORE_PORTAL_URL",
    runtimeEnvironment,
    { strictEndpoint: true },
  );
  const corsAllowedOrigins = [
    ...parseAllowedOrigins(
      readEnvString(env, "ZHIXU_STORE_CORS_ALLOWED_ORIGINS"),
      "ZHIXU_STORE_CORS_ALLOWED_ORIGINS",
    ),
  ];
  const trustedProxyIps = [
    ...parseTrustedProxyIps(
      readEnvString(env, "ZHIXU_STORE_TRUSTED_PROXY_IPS"),
      "ZHIXU_STORE_TRUSTED_PROXY_IPS",
    ),
  ];
  const migrationsAutoRun = parseBooleanEnv(
    env,
    "ZHIXU_STORE_MIGRATIONS_AUTO_RUN",
    false,
  );

  return {
    runtimeEnvironment,
    database: {
      registryUrl,
      migrationsAutoRun,
    },
    chainRead: {
      baseUrl: chainReadBaseUrl,
    },
    chain: {
      ...(chainId !== undefined ? { chainId } : {}),
      ...(rpcUrl !== undefined ? { rpcUrl } : {}),
      ...(complianceAnchorAddress !== undefined ? { complianceAnchorAddress } : {}),
    },
    admin: {
      tokenHashes: adminTokenHashes,
    },
    api: {
      host,
      port,
      ...(portalUrl !== undefined ? { portalUrl } : {}),
      corsAllowedOrigins,
      ...(trustedProxyIps.length > 0 ? { trustedProxyIps } : {}),
    },
  };
}
