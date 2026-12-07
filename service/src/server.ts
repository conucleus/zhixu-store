// Node HTTP server entrypoint for @zhixu-store/service: wires exclusive
// PostgresZhixuRegistryStore, HTTP ChainReadClient, optional read-only viem
// EIP-1271/stageViewDelegate verifiers, authenticated admin write routes,
// public rate limiting and RPC concurrency gating, bounded JSON request
// bodies, CORS, and graceful shutdown.

import { randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { Pool } from "pg";
import { createPublicClient, http } from "viem";
import { STAGE_VIEWER_AUTHORIZER_ABI } from "@uvp-eth/protocol-bindings";
import {
  ConfigError,
  consoleLogger,
  createConcurrencyGate,
  createRedactingLogger,
  createSlidingWindowRateLimiter,
  extractClientIp,
  isDirectCliEntry,
  isLoopbackBindHost,
  redactEndpointErrorMessage,
  type Address,
  type ConcurrencyGate,
  type Hex,
  type Logger,
  type RateLimitDecision,
  type SlidingWindowRateLimiter,
} from "@uvp-eth/service-runtime";
import { UVP_DISCLOSURE_REQUEST_HEADER } from "@uvp-eth/store-spec";
import {
  createChainReadClient,
  type ChainReadClient,
} from "@uvp-eth/uvp-client/chain-read";
import { ZHIXU_ADMIN_TOKEN_HEADER } from "@zhixu-store/contract";
import {
  createViemEip1271Verifier,
  isContractRevertError,
  PostgresZhixuRegistryStore,
  runRegistryMigrations,
  type Eip1271SignatureVerifier,
} from "@zhixu-store/registry";
import {
  loadStoreServiceConfigFromEnv,
  type StoreServiceConfig,
} from "./config.js";
import {
  StageViewDelegateRpcError,
  normalizeCorrelationId,
  type StageViewDelegateChecker,
  type StoreApiResponse,
} from "./route-context.js";
import { createStoreApiRouter } from "./router.js";

const DEFAULT_HEADERS_TIMEOUT_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_KEEP_ALIVE_TIMEOUT_MS = 65_000;
const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 10_000;
const MAX_REQUEST_BODY_BYTES = 1_048_576;
const PUBLIC_STORE_PATH_PREFIX = "/store/";
const PUBLIC_VISIBILITY_POLICY_PATH = "/store/visibility-policies";
const DEFAULT_PUBLIC_WRITE_RATE_LIMIT = {
  maxRequests: 30,
  windowMs: 60_000,
} as const;
const DEFAULT_PUBLIC_READ_RATE_LIMIT = {
  maxRequests: 120,
  windowMs: 60_000,
} as const;
const DEFAULT_RPC_CONCURRENCY_LIMIT = 16;

const DEFAULT_POOL_CONNECTION_TIMEOUT_MS = 5_000;
const DEFAULT_POOL_STATEMENT_TIMEOUT_MS = 30_000;
const DEFAULT_POOL_QUERY_TIMEOUT_MS = 30_000;
const serverLifecycleByServer = new WeakMap<
  Server,
  {
    readonly closePool: () => Promise<void>;
    readonly beginShutdown: () => void;
  }
>();

interface StageViewDelegateReadClient {
  getCode(args: { readonly address: Address }): Promise<Hex | undefined>;
  readContract(args: {
    readonly address: Address;
    readonly abi: typeof STAGE_VIEWER_AUTHORIZER_ABI;
    readonly functionName: "isAuthorizedStageViewer";
    readonly args: readonly [Hex, Hex, Hex, Hex];
  }): Promise<boolean>;
}

async function withRpcTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function createViemStageViewDelegateChecker(
  publicClient: StageViewDelegateReadClient,
  logger: Logger,
  timeoutMs = 3_000,
): StageViewDelegateChecker {
  return async ({ contractAddress, planId, orderId, stageId, viewerSid }) => {
    let code: Hex | undefined;
    try {
      code = await withRpcTimeout(
        publicClient.getCode({ address: contractAddress }),
        timeoutMs,
        "stage view delegate getCode",
      );
    } catch (error) {
      logger.warn("stage view delegate getCode RPC failed", {
        contractAddress,
        planId,
        orderId,
        stageId,
        message: redactEndpointErrorMessage(error),
      });
      throw new StageViewDelegateRpcError("stage view delegate getCode RPC failed", {
        cause: error,
      });
    }
    if (!code || code === "0x") {
      return false;
    }
    try {
      const allowed = await withRpcTimeout(
        publicClient.readContract({
          address: contractAddress,
          abi: STAGE_VIEWER_AUTHORIZER_ABI,
          functionName: "isAuthorizedStageViewer",
          args: [planId, orderId, stageId, viewerSid],
        }),
        timeoutMs,
        "stage view delegate check",
      );
      return allowed === true;
    } catch (error) {
      if (isContractRevertError(error)) {
        return false;
      }
      logger.warn("stage view delegate check failed", {
        contractAddress,
        planId,
        orderId,
        stageId,
        message: redactEndpointErrorMessage(error),
      });
      throw new StageViewDelegateRpcError("stage view delegate RPC failed", { cause: error });
    }
  };
}

export interface StartStoreApiServerOptions {
  readonly config?: StoreServiceConfig;
  readonly registry?: PostgresZhixuRegistryStore;
  readonly chainReadClient?: ChainReadClient;
  readonly eip1271Verifier?: Eip1271SignatureVerifier;
  readonly stageViewDelegateChecker?: StageViewDelegateChecker;
  readonly publicWriteRateLimiter?: SlidingWindowRateLimiter;
  readonly publicReadRateLimiter?: SlidingWindowRateLimiter;
  readonly rpcConcurrencyGate?: ConcurrencyGate;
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
  if (publicClient && config.chain.chainId !== undefined) {
    const rpcChainId = await publicClient.getChainId();
    if (rpcChainId !== config.chain.chainId) {
      throw new ConfigError(
        `UVP_CHAIN_ID (${config.chain.chainId}) does not match RPC chainId (${rpcChainId})`,
      );
    }
  }
  const eip1271Verifier =
    options.eip1271Verifier ??
    (publicClient ? createViemEip1271Verifier(publicClient) : undefined);
  const stageViewDelegateChecker =
    options.stageViewDelegateChecker ??
    (config.chain.stageViewDelegateEnabled && publicClient
      ? createViemStageViewDelegateChecker(publicClient, logger)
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
  let shuttingDown = false;
  const inFlightResponses = new Set<ServerResponse>();

  try {
    if (!registry) {
      registryPool = new Pool({
        connectionString: config.database.registryUrl,
        connectionTimeoutMillis: DEFAULT_POOL_CONNECTION_TIMEOUT_MS,
        statement_timeout: DEFAULT_POOL_STATEMENT_TIMEOUT_MS,
        query_timeout: DEFAULT_POOL_QUERY_TIMEOUT_MS,
      });
      registryPool.on("error", (error: Error) => {
        logger.error("registry postgres pool error", {
          message: redactEndpointErrorMessage(error),
        });
      });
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
          isLoopbackBindHost(config.api.host) &&
          config.admin.tokenHashes.length === 0,
      },
      ...(config.chain.chainId !== undefined ? { fallbackChainId: config.chain.chainId } : {}),
      ...(config.chain.complianceAnchorAddress !== undefined
        ? { complianceAnchorAddress: config.chain.complianceAnchorAddress }
        : {}),
      ...(eip1271Verifier ? { eip1271Verifier } : {}),
      ...(stageViewDelegateChecker ? { stageViewDelegateChecker } : {}),
      ...(checkHealth ? { checkHealth } : {}),
      ...(options.now ? { now: options.now } : {}),
    });

    const allowedOrigins = new Set(config.api.corsAllowedOrigins);
    const trustedProxyIps = new Set(config.api.trustedProxyIps ?? []);
    const publicWriteRateLimiter =
      options.publicWriteRateLimiter ??
      createSlidingWindowRateLimiter(DEFAULT_PUBLIC_WRITE_RATE_LIMIT);
    const publicReadRateLimiter =
      options.publicReadRateLimiter ??
      createSlidingWindowRateLimiter(DEFAULT_PUBLIC_READ_RATE_LIMIT);
    const rpcConcurrencyGate =
      options.rpcConcurrencyGate ?? createConcurrencyGate(DEFAULT_RPC_CONCURRENCY_LIMIT);

    server = createServer((request, response) => {
      const requestId = requestIdFromHeaders(request);
      if (shuttingDown) {
        setCorsHeaders(response, request, allowedOrigins);
        response.setHeader("x-request-id", requestId);
        response.setHeader("connection", "close");
        sendJsonResponse(
          response,
          {
            status: 503,
            body: {
              error: "service_shutting_down",
              message: "server is shutting down",
              retryable: true,
            },
          },
          requestId,
        );
        return;
      }

      inFlightResponses.add(response);
      response.once("close", () => {
        inFlightResponses.delete(response);
      });

      void (async () => {
        setCorsHeaders(response, request, allowedOrigins);
        response.setHeader("x-request-id", requestId);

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
            shuttingDown,
          );
          return;
        }

        if (request.method === "OPTIONS") {
          if (shuttingDown && !response.headersSent) {
            response.setHeader("connection", "close");
          }
          response.statusCode = 204;
          response.end();
          return;
        }

        const method = request.method ?? "GET";
        const clientIp = extractClientIp(request, { trustedProxyIps });
        const rateLimitDecision = checkPublicRateLimit(
          method,
          url.pathname,
          clientIp,
          publicWriteRateLimiter,
          publicReadRateLimiter,
        );
        if (rateLimitDecision && !rateLimitDecision.allowed) {
          const rejectedResponse = rateLimitExceededResponse(
            rateLimitDecision.retryAfterSeconds,
            "too many requests",
          );
          const responseBody = sendJsonResponse(
            response,
            rejectedResponse,
            requestId,
            shuttingDown,
          );
          logger.info("store api request completed", {
            requestId,
            method,
            pathname: url.pathname,
            status: rejectedResponse.status,
            ...extractResponseLogFields(responseBody),
          });
          return;
        }

        let body: unknown;
        if (method === "POST") {
          const parsedBody = await readJsonBody(request, MAX_REQUEST_BODY_BYTES);
          if (!parsedBody.ok) {
            sendJsonResponse(response, parsedBody.response, requestId, shuttingDown);
            return;
          }
          body = parsedBody.body;
        }

        let releaseConcurrency: (() => void) | undefined;
        if (requiresRpcConcurrencyGate(method, url.pathname, request.headers)) {
          const acquired = rpcConcurrencyGate.tryAcquire();
          if (!acquired) {
            const rejectedResponse = rateLimitExceededResponse(
              1,
              "too many concurrent requests",
            );
            const responseBody = sendJsonResponse(
              response,
              rejectedResponse,
              requestId,
              shuttingDown,
            );
            logger.info("store api request completed", {
              requestId,
              method,
              pathname: url.pathname,
              status: rejectedResponse.status,
              ...extractResponseLogFields(responseBody),
            });
            return;
          }
          releaseConcurrency = acquired;
        }

        try {
          const apiResponse = await router.handle({
            method,
            pathname: url.pathname,
            query: Object.fromEntries(url.searchParams),
            headers: normalizeHeaders(request.headers),
            ...(body !== undefined ? { body } : {}),
          });

          const responseBody = sendJsonResponse(response, apiResponse, requestId, shuttingDown);
          logger.info("store api request completed", {
            requestId,
            method,
            pathname: url.pathname,
            status: apiResponse.status,
            ...extractResponseLogFields(responseBody),
          });
        } finally {
          releaseConcurrency?.();
        }
      })()
        .catch((error: unknown) => {
          const message = redactEndpointErrorMessage(error);
          logger.error("store api request failed", {
            requestId,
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
          setCorsHeaders(response, request, allowedOrigins);
          response.setHeader("x-request-id", requestId);
          sendJsonResponse(
            response,
            {
              status: 500,
              body: {
                error: "internal_server_error",
                message,
              },
            },
            requestId,
            shuttingDown,
          );
        })
        .finally(() => {
          inFlightResponses.delete(response);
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

  let poolEndPromise: Promise<void> | undefined;
  const closeRegistryPool = (): Promise<void> => {
    if (!registryPool) {
      return Promise.resolve();
    }
    poolEndPromise ??= registryPool.end().catch((error: unknown) => {
      logger.warn("failed to close registry postgres pool", {
        message: redactEndpointErrorMessage(error),
      });
    });
    return poolEndPromise;
  };
  const beginShutdown = (): void => {
    shuttingDown = true;
    for (const activeResponse of inFlightResponses) {
      if (!activeResponse.headersSent && !activeResponse.writableEnded) {
        activeResponse.setHeader("connection", "close");
      }
    }
  };
  serverLifecycleByServer.set(server, { closePool: closeRegistryPool, beginShutdown });

  server.on("close", () => {
    void closeRegistryPool();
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
  closeConnection = false,
): unknown {
  response.statusCode = apiResponse.status;
  if (closeConnection && !response.headersSent) {
    response.setHeader("connection", "close");
  }
  if (apiResponse.headers) {
    for (const [headerName, headerValue] of Object.entries(apiResponse.headers)) {
      response.setHeader(headerName, headerValue);
    }
  }
  response.setHeader("content-type", "application/json; charset=utf-8");
  const responseBody =
    apiResponse.status >= 400
      ? withErrorMetadata(apiResponse.body, requestId)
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
    `authorization, content-type, x-request-id, x-uvp-request-id, x-uvp-disclosure-request, ${ZHIXU_ADMIN_TOKEN_HEADER}`,
  );
  response.setHeader(
    "access-control-expose-headers",
    "retry-after, x-request-id, x-uvp-scanned-block, x-uvp-sync-status, x-uvp-scope, x-uvp-served-by, x-uvp-next-cursor, x-uvp-has-more",
  );
  response.setHeader("access-control-max-age", "86400");
  const origin = request.headers.origin?.trim() ?? "";
  if (origin !== "" && allowedOrigins.has(origin)) {
    response.setHeader("access-control-allow-origin", origin);
    response.setHeader("vary", "Origin");
  }
}

function checkPublicRateLimit(
  method: string,
  pathname: string,
  clientIp: string,
  publicWriteRateLimiter: SlidingWindowRateLimiter,
  publicReadRateLimiter: SlidingWindowRateLimiter,
): RateLimitDecision | undefined {
  if (method === "POST" && pathname === PUBLIC_VISIBILITY_POLICY_PATH) {
    return publicWriteRateLimiter.check(clientIp);
  }
  if (method === "GET" && pathname.startsWith(PUBLIC_STORE_PATH_PREFIX)) {
    return publicReadRateLimiter.check(clientIp);
  }
  return undefined;
}

function requiresRpcConcurrencyGate(
  method: string,
  pathname: string,
  headers: IncomingMessage["headers"],
): boolean {
  if (method === "POST" && pathname === PUBLIC_VISIBILITY_POLICY_PATH) {
    return true;
  }
  if (method === "GET" && pathname.startsWith(PUBLIC_STORE_PATH_PREFIX)) {
    const disclosureHeader = headers[UVP_DISCLOSURE_REQUEST_HEADER];
    if (typeof disclosureHeader === "string") {
      return disclosureHeader.trim().length > 0;
    }
    if (Array.isArray(disclosureHeader)) {
      return disclosureHeader.some((value) => value.trim().length > 0);
    }
  }
  return false;
}

function rateLimitExceededResponse(
  retryAfterSeconds: number,
  message: string,
): StoreApiResponse {
  return {
    status: 429,
    headers: {
      "retry-after": String(retryAfterSeconds),
    },
    body: {
      error: "rate_limit_exceeded",
      message,
    },
  };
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

function withErrorMetadata(body: unknown, requestId: string): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return {
      error: "request_failed",
      message: redactEndpointErrorMessage(body),
      requestId,
    };
  }
  return {
    ...(body as Record<string, unknown>),
    requestId,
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

function installGracefulShutdown(server: Server): void {
  const logger = createRedactingLogger(consoleLogger, true);
  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info("zhixu store api server shutting down", { signal });
    const lifecycle = serverLifecycleByServer.get(server);
    lifecycle?.beginShutdown();
    const forceExitTimer = setTimeout(() => {
      logger.warn("zhixu store api server forced shutdown after timeout", { signal });
      process.exit(1);
    }, GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    forceExitTimer.unref();
    server.close((error) => {
      void (async () => {
        if (lifecycle) {
          await lifecycle.closePool();
        }
        clearTimeout(forceExitTimer);
        process.exit(error ? 1 : 0);
      })();
    });
    server.closeIdleConnections?.();
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

if (isDirectCliEntry(import.meta.url, process.argv[1])) {
  void startStoreApiServer()
    .then((server) => {
      installGracefulShutdown(server);
    })
    .catch((error: unknown) => {
      const logger = createRedactingLogger(consoleLogger, true);
      logger.error("zhixu store api server failed to start", {
        message: redactEndpointErrorMessage(error),
      });
      process.exit(1);
    });
}
