// Constant-time SHA-256 admin token verification for `/admin/store/*` write
// endpoints: accepts Bearer or x-zhixu-admin-token headers, fails closed when
// token hashes are unset outside local runtime, and never exposes token values.

import { createHash, timingSafeEqual } from "node:crypto";
import { ZHIXU_ADMIN_TOKEN_HEADER } from "@zhixu-store/contract";
import {
  readApiHeader,
  type StoreApiRequest,
  type StoreApiResponse,
} from "./route-context.js";

const SHA256_HEX_PATTERN = /^[0-9a-fA-F]{64}$/u;
const BEARER_PATTERN = /^Bearer\s+(\S+)$/i;

export interface AdminAuthPolicy {
  readonly tokenHashes: readonly string[];
  readonly allowUnauthenticatedLocal?: boolean;
}

export type AdminAuthResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly response: StoreApiResponse };

export function isSha256HexDigest(value: string): boolean {
  return SHA256_HEX_PATTERN.test(value);
}

export function hashAdminToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function authorizeAdminRequest(
  headers: StoreApiRequest["headers"],
  policy: AdminAuthPolicy,
): AdminAuthResult {
  if (policy.tokenHashes.length === 0) {
    if (policy.allowUnauthenticatedLocal === true) {
      return { ok: true };
    }
    return {
      ok: false,
      response: {
        status: 403,
        body: {
          error: "admin_writes_disabled",
          message: "admin write token hashes are not configured",
        },
      },
    };
  }

  const validDigests: Buffer[] = [];
  for (const rawHash of policy.tokenHashes) {
    const trimmed = typeof rawHash === "string" ? rawHash.trim() : "";
    if (!SHA256_HEX_PATTERN.test(trimmed)) {
      return {
        ok: false,
        response: {
          status: 403,
          body: {
            error: "admin_auth_misconfigured",
            message: "admin write token hashes contain an invalid SHA-256 hex digest",
          },
        },
      };
    }
    validDigests.push(Buffer.from(trimmed.toLowerCase(), "hex"));
  }

  const extracted = extractAdminToken(headers);
  if (!extracted.ok) {
    return extracted;
  }

  const candidateDigest = createHash("sha256").update(extracted.token, "utf8").digest();
  let matched = false;
  for (const expectedDigest of validDigests) {
    if (
      expectedDigest.length === candidateDigest.length &&
      timingSafeEqual(candidateDigest, expectedDigest)
    ) {
      matched = true;
    }
  }
  if (!matched) {
    return {
      ok: false,
      response: {
        status: 403,
        body: {
          error: "admin_auth_forbidden",
          message: "invalid admin authorization token",
        },
      },
    };
  }

  return { ok: true };
}

function extractAdminToken(
  headers: StoreApiRequest["headers"],
):
  | { readonly ok: true; readonly token: string }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  const directHeader = readApiHeader(headers, ZHIXU_ADMIN_TOKEN_HEADER)?.trim();
  const authHeader = readApiHeader(headers, "authorization")?.trim();

  let bearerToken: string | undefined;
  if (authHeader !== undefined && authHeader.length > 0) {
    const match = BEARER_PATTERN.exec(authHeader);
    if (!match) {
      return unauthorizedResponse("authorization header must use Bearer token scheme");
    }
    bearerToken = match[1];
  }

  const directToken =
    directHeader !== undefined && directHeader.length > 0 ? directHeader : undefined;

  if (directToken !== undefined && bearerToken !== undefined && directToken !== bearerToken) {
    return unauthorizedResponse("conflicting admin authorization headers");
  }

  const token = directToken ?? bearerToken;
  if (!token) {
    return unauthorizedResponse("admin authorization token is required");
  }

  return { ok: true, token };
}

function unauthorizedResponse(message: string): {
  readonly ok: false;
  readonly response: StoreApiResponse;
} {
  return {
    ok: false,
    response: {
      status: 401,
      body: {
        error: "admin_auth_required",
        message,
      },
    },
  };
}
