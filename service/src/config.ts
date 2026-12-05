// Environment configuration loader for @zhixu-store/service: validates
// the exclusive ZHIXU_REGISTRY_DATABASE_URL, HTTP CHAIN_SERVICES_READ_URL,
// admin write token SHA-256 hashes, and optional read-only RPC/delegate/CORS
// server settings fail-closed.

import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ConfigError, normalizeAddress, type Address } from "@uvp-eth/service-runtime";
import { ZERO_ADDRESS } from "@uvp-eth/store-spec";
import { isSha256HexDigest } from "./admin-auth.js";

export type StoreServiceRuntimeEnv = "local" | "testnet" | "staging" | "production";

export const DEFAULT_STORE_SERVICE_PORT = 8789;

export interface StoreServiceConfig {
  readonly runtimeEnvironment: StoreServiceRuntimeEnv;
  readonly database: {
    readonly registryUrl: string;
    readonly migrationsAutoRun: boolean;
  };
  readonly chainRead: {
    readonly baseUrl: string;
    readonly timeoutMs?: number;
  };
  readonly chain: {
    readonly chainId?: number;
    readonly rpcUrl?: string;
    readonly complianceAnchorAddress?: Address;
    readonly stageViewDelegateEnabled: boolean;
  };
  readonly admin: {
    readonly tokenHashes: readonly string[];
  };
  readonly api: {
    readonly host: string;
    readonly port: number;
    readonly corsAllowedOrigins: readonly string[];
  };
}

export type ServiceEnv = Readonly<Record<string, string | undefined>>;

export function loadStoreServiceConfigFromEnv(
  env: ServiceEnv = process.env,
): StoreServiceConfig {
  const host = optionalEnv(env, "ZHIXU_STORE_HOST") ?? "127.0.0.1";
  const explicitRuntimeEnv = optionalEnv(env, "ZHIXU_STORE_RUNTIME_ENV");
  if (explicitRuntimeEnv === undefined && !isLoopbackHost(host)) {
    throw new ConfigError(
      "ZHIXU_STORE_RUNTIME_ENV must be explicitly set when ZHIXU_STORE_HOST is not a loopback host",
    );
  }
  const runtimeEnvironment = parseRuntimeEnv(env);
  const registryUrl = parseRequiredPostgresUrl(env, "ZHIXU_REGISTRY_DATABASE_URL");
  const chainReadBaseUrl = parseRequiredHttpUrl(
    env,
    "CHAIN_SERVICES_READ_URL",
    runtimeEnvironment,
  );
  const chainReadTimeoutMs = parseOptionalPositiveInteger(
    env,
    "CHAIN_SERVICES_READ_TIMEOUT_MS",
  );
  const chainId = parseOptionalPositiveInteger(env, "UVP_CHAIN_ID");
  const rpcUrl = parseOptionalHttpUrl(env, "UVP_RPC_URL", runtimeEnvironment);
  const rawAnchorAddress = optionalEnv(env, "UVP_COMPLIANCE_ANCHOR_ADDRESS");
  const complianceAnchorAddress =
    rawAnchorAddress !== undefined
      ? normalizeAddress(rawAnchorAddress, "UVP_COMPLIANCE_ANCHOR_ADDRESS")
      : undefined;
  if (complianceAnchorAddress === ZERO_ADDRESS) {
    throw new ConfigError("UVP_COMPLIANCE_ANCHOR_ADDRESS must not be the zero address");
  }
  const stageViewDelegateEnabled = parseBoolean(
    env,
    "UVP_STAGE_VIEW_DELEGATE_ENABLED",
    false,
  );
  if (stageViewDelegateEnabled && rpcUrl === undefined) {
    throw new ConfigError(
      "UVP_RPC_URL is required when UVP_STAGE_VIEW_DELEGATE_ENABLED is true",
    );
  }
  const adminTokenHashes = parseAdminTokenHashes(env, "ZHIXU_STORE_ADMIN_TOKEN_HASHES");
  const port = parsePort(env, "ZHIXU_STORE_PORT", DEFAULT_STORE_SERVICE_PORT);
  const corsAllowedOrigins = parseStringList(env, "ZHIXU_STORE_CORS_ALLOWED_ORIGINS");
  const migrationsAutoRun = parseBoolean(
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
      ...(chainReadTimeoutMs !== undefined ? { timeoutMs: chainReadTimeoutMs } : {}),
    },
    chain: {
      ...(chainId !== undefined ? { chainId } : {}),
      ...(rpcUrl !== undefined ? { rpcUrl } : {}),
      ...(complianceAnchorAddress !== undefined ? { complianceAnchorAddress } : {}),
      stageViewDelegateEnabled,
    },
    admin: {
      tokenHashes: adminTokenHashes,
    },
    api: {
      host,
      port,
      corsAllowedOrigins,
    },
  };
}

export function optionalEnv(env: ServiceEnv, name: string): string | undefined {
  const value = env[name];
  if (typeof value !== "string") {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseRuntimeEnv(env: ServiceEnv): StoreServiceRuntimeEnv {
  const raw = optionalEnv(env, "ZHIXU_STORE_RUNTIME_ENV") ?? "local";
  if (
    raw === "local" ||
    raw === "testnet" ||
    raw === "staging" ||
    raw === "production"
  ) {
    return raw;
  }
  throw new ConfigError(
    "ZHIXU_STORE_RUNTIME_ENV must be local, testnet, staging, or production",
  );
}

export function parseRequiredPostgresUrl(env: ServiceEnv, name: string): string {
  const value = optionalEnv(env, name);
  if (!value) {
    throw new ConfigError(`${name} is required and must be a postgres:// or postgresql:// DSN`);
  }
  if (!/^postgres(?:ql)?:\/\//.test(value)) {
    throw new ConfigError(`${name} must be a postgres:// (or postgresql://) DSN`);
  }
  return value;
}

export function parseRequiredHttpUrl(
  env: ServiceEnv,
  name: string,
  runtimeEnvironment: StoreServiceRuntimeEnv,
  strictEndpoint = true,
): string {
  const value = optionalEnv(env, name);
  if (!value) {
    throw new ConfigError(`${name} is required and must be an absolute http(s) URL`);
  }
  return validateHttpEndpointUrl(value, name, runtimeEnvironment, strictEndpoint);
}

function parseOptionalHttpUrl(
  env: ServiceEnv,
  name: string,
  runtimeEnvironment: StoreServiceRuntimeEnv,
): string | undefined {
  const value = optionalEnv(env, name);
  return value ? validateHttpEndpointUrl(value, name, runtimeEnvironment, false) : undefined;
}

function validateHttpEndpointUrl(
  raw: string,
  envName: string,
  runtimeEnvironment: StoreServiceRuntimeEnv,
  strictEndpoint: boolean,
): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ConfigError(`${envName} must be an absolute http(s) URL`);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.hostname.length === 0
  ) {
    throw new ConfigError(`${envName} must use http or https`);
  }
  if (strictEndpoint) {
    if (parsed.username !== "" || parsed.password !== "") {
      throw new ConfigError(`${envName} must not contain credentials`);
    }
    if (parsed.search !== "" || parsed.hash !== "") {
      throw new ConfigError(`${envName} must not contain query parameters or hash fragments`);
    }
  }
  if (
    runtimeEnvironment !== "local" &&
    parsed.protocol !== "https:" &&
    !isLoopbackHost(parsed.hostname.toLowerCase())
  ) {
    throw new ConfigError(
      `${envName} must use https in ${runtimeEnvironment} (http is only allowed for loopback hosts)`,
    );
  }
  return strictEndpoint ? raw.replace(/\/+$/u, "") : raw;
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function parsePositiveSafeInteger(raw: string | undefined, label: string): number {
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

export function parseOptionalPositiveInteger(env: ServiceEnv, name: string): number | undefined {
  const raw = optionalEnv(env, name);
  return raw === undefined ? undefined : parsePositiveSafeInteger(raw, name);
}

export function isDirectRun(metaUrl: string, argv: readonly string[] = process.argv): boolean {
  const entrypoint = argv[1];
  if (typeof entrypoint !== "string" || entrypoint.length === 0) {
    return false;
  }
  return metaUrl === pathToFileURL(resolve(entrypoint)).href;
}

function parsePort(env: ServiceEnv, name: string, fallback: number): number {
  const raw = optionalEnv(env, name);
  if (!raw) {
    return fallback;
  }
  if (!/^(?:0|[1-9][0-9]*)$/u.test(raw)) {
    throw new ConfigError(`${name} must be an integer between 0 and 65535`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new ConfigError(`${name} must be an integer between 0 and 65535`);
  }
  return parsed;
}

function parseBoolean(env: ServiceEnv, name: string, fallback: boolean): boolean {
  const raw = optionalEnv(env, name);
  if (!raw) {
    return fallback;
  }
  switch (raw.toLowerCase()) {
    case "1":
    case "true":
    case "yes":
      return true;
    case "0":
    case "false":
    case "no":
      return false;
    default:
      throw new ConfigError(`${name} must be true or false`);
  }
}

function parseStringList(env: ServiceEnv, name: string): readonly string[] {
  const raw = optionalEnv(env, name);
  if (!raw) {
    return [];
  }
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function parseAdminTokenHashes(env: ServiceEnv, name: string): readonly string[] {
  const raw = optionalEnv(env, name);
  if (!raw) {
    return [];
  }
  const parts = raw.split(",").map((entry) => entry.trim());
  const hashes = new Set<string>();
  for (const part of parts) {
    if (!isSha256HexDigest(part)) {
      throw new ConfigError(
        `${name} must contain comma-separated 64-character hex SHA-256 hashes`,
      );
    }
    hashes.add(part.toLowerCase());
  }
  return [...hashes];
}
