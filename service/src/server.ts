// Node HTTP server entrypoint for @zhixu-store/service: wires exclusive
// PostgresZhixuRegistryStore, HTTP ChainReadClient, optional read-only viem
// EIP-1271/stageViewDelegate verifiers, authenticated admin write routes,
// bounded JSON request bodies, CORS, and graceful shutdown.

import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { createPublicClient, http } from "viem";
import { STAGE_VIEW_DELEGATE_ABI, ZHIXU_ADMIN_TOKEN_HEADER } from "@zhixu-store/contract";
import {
  ConfigError,
  consoleLogger,
  createRedactingLogger,
  redactSecrets,
  type Address,
  type Hex,
  type Logger,
} from "@uvp-eth/service-runtime";
import {
  createChainReadClient,
  type ChainReadClient,
} from "@uvp-eth/uvp-client/chain-read";
import {
  createViemEip1271Verifier,
  PostgresZhixuRegistryStore,
  runRegistryMigrations,
  type Eip1271SignatureVerifier,
} from "@zhixu-store/registry";
import {
  isLoopbackHost,
  loadStoreServiceConfigFromEnv,
  type StoreServiceConfig,
} from "./config.js";
import {
  normalizeCorrelationId,
  redactEndpointErrorMessage,
  type StageViewDelegateChecker,
  type StoreApiResponse,
} from "./route-context.js";
import { createStoreApiRouter } from "./router.js";

const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 10_000;
export const MAX_REQUEST_BODY_BYTES = 1_048_576;

export interface StageViewDelegateReadClient {
  readContract(args: {
    readonly address: Address;
    readonly abi: typeof STAGE_VIEW_DELEGATE_ABI;
    readonly functionName: "isAuthorizedStageViewer";
    readonly args: readonly [Hex, Hex, Hex, Hex];
  }): Promise<boolean>;
}

export function createViemStageViewDelegateChecker(
  publicClient: StageViewDelegateReadClient,
  timeoutMs = 3_000,
): StageViewDelegateChecker {
  return async ({ contractAddress, planId, orderId, stageId, viewerSid }) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const allowed = await Promise.race([
        publicClient.readContract({
          address: contractAddress,
          abi: STAGE_VIEW_DELEGATE_ABI,
          functionName: "isAuthorizedStageViewer",
          args: [planId, orderId, stageId, viewerSid],
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("stage view delegate check timed out")),
            timeoutMs,
          );
        }),
      ]);
      return allowed === true;
    } catch {
      return false;
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }
  };
}

export interface StartStoreApiServerOptions {
  readonly config?: StoreServiceConfig;
  readonly registry?: PostgresZhixuRegistryStore;
  readonly chainReadClient?: ChainReadClient;
  readonly eip1271Verifier?: Eip1271SignatureVerifier;
  readonly stageViewDelegateChecker?: StageViewDelegateChecker;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

export async function startStoreApiServer(
  options: StartStoreApiServerOptions = {},
): Promise<Server> {
  const config = options.config ?? loadStoreServiceConfigFromEnv();
  const logger = createRedactingLogger(options.logger ?? consoleLogger, true);

  const publicClient = config.chain.rpcUrl
    ? createPublicClient({ transport: http(config.chain.rpcUrl) })
    : undefined;
  if (
    config.chain.stageViewDelegateEnabled &&
    !options.stageViewDelegateChecker &&
    !publicClient
  ) {
    throw new ConfigError(
      "UVP_RPC_URL is required when UVP_STAGE_VIEW_DELEGATE_ENABLED is true",
    );
  }
  const eip1271Verifier =
    options.eip1271Verifier ??
    (publicClient ? createViemEip1271Verifier(publicClient) : undefined);
  const stageViewDelegateChecker =
    options.stageViewDelegateChecker ??
    (config.chain.stageViewDelegateEnabled && publicClient
      ? createViemStageViewDelegateChecker(publicClient)
      : undefined);

  const chainReadClient =
    options.chainReadClient ??
    createChainReadClient({
      baseUrl: config.chainRead.baseUrl,
      ...(config.chainRead.timeoutMs !== undefined
        ? { timeoutMs: config.chainRead.timeoutMs }
        : {}),
    });

  let registryPool: Pool | undefined;
  let registry = options.registry;
  let server: Server;

  try {
    if (!registry) {
      registryPool = new Pool({ connectionString: config.database.registryUrl });
      if (config.database.migrationsAutoRun) {
        await runRegistryMigrations(registryPool);
      }
      registry = new PostgresZhixuRegistryStore({
        pool: registryPool,
        ...(eip1271Verifier ? { eip1271Verifier } : {}),
      });
    }

    const checkHealth = registryPool
      ? async () => {
          try {
            await registryPool!.query("SELECT 1");
            return { ok: true as const };
          } catch {
            return { ok: false as const, reasons: ["registry_database_unavailable"] };
          }
        }
      : undefined;

    const router = createStoreApiRouter({
      registry,
      chainReadClient,
      adminAuth: {
        tokenHashes: config.admin.tokenHashes,
        allowUnauthenticatedLocal:
          config.runtimeEnvironment === "local" &&
          isLoopbackHost(config.api.host) &&
          config.admin.tokenHashes.length === 0,
      },
      ...(config.chain.chainId !== undefined ? { fallbackChainId: config.chain.chainId } : {}),
      ...(eip1271Verifier ? { eip1271Verifier } : {}),
      ...(stageViewDelegateChecker ? { stageViewDelegateChecker } : {}),
      ...(checkHealth ? { checkHealth } : {}),
      ...(options.now ? { now: options.now } : {}),
    });

    const allowedOrigins = new Set(config.api.corsAllowedOrigins);

    server = createServer((request, response) => {
      const requestId = requestIdFromHeaders(request);
      const runId = runIdFromHeaders(request, config.api.defaultRunId);
      void (async () => {
        setCorsHeaders(response, request, allowedOrigins);
        response.setHeader("x-request-id", requestId);
        if (runId) {
          response.setHeader("x-uvp-run-id", runId);
        }

        let url: URL;
        try {
          url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);
        } catch {
          sendJsonResponse(
            response,
            {
              status: 400,
              body: {
                error: "invalid_request_url",
                message: "malformed request URL or Host header",
              },
            },
            requestId,
            runId,
          );
          return;
        }

        if (request.method === "OPTIONS") {
          response.statusCode = 204;
          response.end();
          return;
        }

        const method = request.method ?? "GET";
        let body: unknown;
        if (method === "POST") {
          const parsedBody = await readJsonBody(request, MAX_REQUEST_BODY_BYTES);
          if (!parsedBody.ok) {
            sendJsonResponse(response, parsedBody.response, requestId, runId);
            return;
          }
          body = parsedBody.body;
        }

        const apiResponse = await router.handle({
          method,
          pathname: url.pathname,
          query: Object.fromEntries(url.searchParams),
          headers: normalizeHeaders(request.headers),
          ...(body !== undefined ? { body } : {}),
        });

        const responseBody = sendJsonResponse(response, apiResponse, requestId, runId);
        logger.info("store api request completed", {
          requestId,
          ...(runId ? { runId } : {}),
          method,
          pathname: url.pathname,
          status: apiResponse.status,
          ...extractResponseLogFields(redactSecrets(responseBody)),
        });
      })().catch((error: unknown) => {
        const message = redactEndpointErrorMessage(error);
        logger.error("store api request failed", {
          requestId,
          ...(runId ? { runId } : {}),
          method: request.method,
          pathname: request.url ?? "/",
          status: 500,
          errorCode: "internal_server_error",
          message,
        });
        if (response.headersSent || response.writableEnded) {
          if (!response.writableEnded) {
            response.end();
          }
          return;
        }
        response.statusCode = 500;
        setCorsHeaders(response, request, allowedOrigins);
        response.setHeader("x-request-id", requestId);
        if (runId) {
          response.setHeader("x-uvp-run-id", runId);
        }
        response.setHeader("content-type", "application/json; charset=utf-8");
        const body = withErrorMetadata(
          {
            error: "internal_server_error",
            message,
          },
          requestId,
          runId,
        );
        response.end(JSON.stringify(body));
      });
    });

    server.headersTimeout = DEFAULT_HEADERS_TIMEOUT_MS;
    server.requestTimeout = DEFAULT_REQUEST_TIMEOUT_MS;
    server.keepAliveTimeout = DEFAULT_KEEP_ALIVE_TIMEOUT_MS;

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => {
        server.off("listening", onListening);
        rejectListen(error);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(config.api.port, config.api.host);
    });
  } catch (error) {
    if (registryPool) {
      await registryPool.end().catch(() => undefined);
    }
    throw error;
  }

  server.on("close", () => {
    if (registryPool) {
      void registryPool.end();
    }
  });

  logger.info("zhixu store api server listening", {
    host: config.api.host,
    port: config.api.port,
    runtimeEnvironment: config.runtimeEnvironment,
  });

  return server;
}

type JsonBodyReadResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly response: StoreApiResponse };

function isJsonContentType(contentTypeHeader: string | string[] | undefined): boolean {
  if (typeof contentTypeHeader !== "string") {
    return false;
  }
  const mediaType = contentTypeHeader.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

async function readJsonBody(
  request: IncomingMessage,
  maxBytes: number,
): Promise<JsonBodyReadResult> {
  if (!isJsonContentType(request.headers["content-type"])) {
    return {
      ok: false,
      response: {
        status: 415,
        body: {
          error: "unsupported_media_type",
          message: "content-type must be application/json",
        },
      },
    };
  }

  const rawContentLength = request.headers["content-length"];
  if (typeof rawContentLength === "string" && /^\d+$/u.test(rawContentLength.trim())) {
    if (Number(rawContentLength.trim()) > maxBytes) {
      return {
        ok: false,
        response: {
          status: 413,
          body: {
            error: "payload_too_large",
            message: `request body must not exceed ${maxBytes} bytes`,
          },
        },
      };
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let exceeded = false;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string, "utf8");
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      exceeded = true;
      break;
    }
    chunks.push(buffer);
  }

  if (exceeded) {
    request.resume();
    return {
      ok: false,
      response: {
        status: 413,
        body: {
          error: "payload_too_large",
          message: `request body must not exceed ${maxBytes} bytes`,
        },
      },
    };
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) {
    return {
      ok: false,
      response: {
        status: 400,
        body: {
          error: "invalid_json",
          message: "request body must be valid JSON",
        },
      },
    };
  }

  try {
    return { ok: true, body: JSON.parse(text) as unknown };
  } catch {
    return {
      ok: false,
      response: {
        status: 400,
        body: {
          error: "invalid_json",
          message: "request body must be valid JSON",
        },
      },
    };
  }
}

function sendJsonResponse(
  response: ServerResponse,
  apiResponse: StoreApiResponse,
  requestId: string,
  runId: string | undefined,
): unknown {
  response.statusCode = apiResponse.status;
  if (apiResponse.headers) {
    for (const [headerName, headerValue] of Object.entries(apiResponse.headers)) {
      response.setHeader(headerName, headerValue);
    }
  }
  response.setHeader("content-type", "application/json; charset=utf-8");
  const responseBody =
    apiResponse.status >= 400
      ? withErrorMetadata(apiResponse.body, requestId, runId)
      : apiResponse.body;
  response.end(JSON.stringify(responseBody, jsonReplacer));
  return responseBody;
}

function setCorsHeaders(
  response: ServerResponse,
  request: IncomingMessage,
  allowedOrigins: ReadonlySet<string>,
): void {
  response.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  response.setHeader(
    "access-control-allow-headers",
    `authorization, content-type, x-request-id, x-uvp-request-id, x-run-id, x-uvp-run-id, x-uvp-disclosure-request, ${ZHIXU_ADMIN_TOKEN_HEADER}`,
  );
  response.setHeader(
    "access-control-expose-headers",
    "x-request-id, x-uvp-run-id, x-uvp-scanned-block, x-uvp-sync-status, x-uvp-scope, x-uvp-served-by",
  );
  response.setHeader("access-control-max-age", "86400");
  const origin = request.headers.origin?.trim() ?? "";
  if (origin !== "" && allowedOrigins.has(origin)) {
    response.setHeader("access-control-allow-origin", origin);
    response.setHeader("vary", "Origin");
  }
}

function normalizeHeaders(
  headers: IncomingMessage["headers"],
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [
      key.toLowerCase(),
      Array.isArray(value) ? value.join(",") : value,
    ]),
  );
}

function requestIdFromHeaders(request: IncomingMessage): string {
  const header = request.headers["x-request-id"] ?? request.headers["x-uvp-request-id"];
  const value = Array.isArray(header) ? header[0] : header;
  return normalizeCorrelationId(value) ?? randomUUID();
}

function runIdFromHeaders(
  request: IncomingMessage,
  defaultRunId: string | undefined,
): string | undefined {
  const header = request.headers["x-uvp-run-id"] ?? request.headers["x-run-id"];
  const value = Array.isArray(header) ? header[0] : header;
  return normalizeCorrelationId(value) ?? defaultRunId;
}

function withErrorMetadata(
  body: unknown,
  requestId: string,
  runId: string | undefined,
): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      error: "request_failed",
      message: redactEndpointErrorMessage(body),
      requestId,
      ...(runId ? { runId } : {}),
    };
  }
  return {
    ...(body as Record<string, unknown>),
    requestId,
    ...(runId ? { runId } : {}),
  };
}

function extractResponseLogFields(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {};
  }
  const record = body as Record<string, unknown>;
  const fields: Record<string, unknown> = {};
  if (typeof record["error"] === "string") {
    fields["errorCode"] = record["error"];
  }
  return fields;
}

function jsonReplacer(_key: string, value: unknown): unknown {
  return typeof value === "bigint" ? value.toString() : value;
}

function isDirectRun(metaUrl: string, argv: readonly string[] = process.argv): boolean {
  const entrypoint = argv[1];
  if (typeof entrypoint !== "string" || entrypoint.length === 0) {
    return false;
  }
  return metaUrl === pathToFileURL(resolve(entrypoint)).href;
}

function installGracefulShutdown(server: Server): void {
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    consoleLogger.info("zhixu store api server shutting down", { signal });
    const forceExitTimer = setTimeout(() => {
      consoleLogger.warn("zhixu store api server forced shutdown after timeout", { signal });
      process.exit(1);
    }, GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    forceExitTimer.unref();
    server.close((error) => {
      clearTimeout(forceExitTimer);
      process.exit(error ? 1 : 0);
    });
    server.closeIdleConnections?.();
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

if (isDirectRun(import.meta.url)) {
  void startStoreApiServer().then((server) => {
    installGracefulShutdown(server);
  });
}
