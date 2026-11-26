// Registry input canonicalization: EIP-712 field/key normalization is single-sourced
// in @uvp-eth/protocol-bindings; this module translates registry error types,
// enforces text byte bounds, and checks the ECDSA signature format.

import type { Address, Hex } from "viem";
import {
  normalizeSupplierKybAttestationRecordTypedDataInput,
  normalizeSupplierProfileRecordTypedDataInput,
  normalizeSupplierProfileVisibility,
  normalizeVisibilityPolicyRecordTypedDataInput,
  normalizeZhixuRecordTypedDataInput,
  normalizeZhixuRegistryAddress,
  normalizeZhixuRegistryBytes32,
  normalizeZhixuRegistryChainId,
  type NormalizedSupplierKybAttestationRecordTypedDataInput,
  type NormalizedSupplierProfileRecordTypedDataInput,
  type NormalizedVisibilityPolicyRecordTypedDataInput,
  type SupplierProfileVisibility
} from "@uvp-eth/protocol-bindings";
import { RegistrySignatureError, RegistryValidationError } from "./errors.js";
import type {
  ListLatestSupplierProfilesQuery,
  ListSupplierKybAttestationsQuery,
  ListSupplierProfileHistoryQuery,
  SupplierKybAttestationRecordFields,
  SupplierProfileLookupKey,
  SupplierProfileRecordFields,
  VisibilityPolicyLookupKey,
  VisibilityPolicyRecordFields,
  ZhixuRecordFields,
  ZhixuRecordKey
} from "./types.js";

const SIGNATURE_PATTERN = /^0x[0-9a-fA-F]{130}$/;
const ISO_8601_UTC_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

export const REGISTRY_MAX_TEXT_BYTES = 2_048;
export const REGISTRY_MAX_RULES_JSON_BYTES = 65_536;
export const REGISTRY_MAX_LIST_ITEMS = 64;
export const REGISTRY_MAX_QUERY_SIDS = 500;
export const REGISTRY_MAX_QUERY_REGISTRAR_ACCOUNTS = 500;
export const REGISTRY_DEFAULT_QUERY_LIMIT = 500;
export const REGISTRY_MAX_QUERY_LIMIT = 1_000;

export function normalizeZhixuRecordFields(fields: ZhixuRecordFields): ZhixuRecordFields {
  const normalized = asRegistryValidation(() => normalizeZhixuRecordTypedDataInput(fields));
  assertTextBounds(normalized.descriptorUri, "descriptorUri");
  assertTextBounds(normalized.descriptorHash, "descriptorHash");
  assertTextBounds(normalized.schemaHash, "schemaHash");
  assertTextBounds(normalized.version, "version");
  return normalized;
}

export function normalizeZhixuRecordKey(key: ZhixuRecordKey): ZhixuRecordKey {
  const normalized = asRegistryValidation(() => normalizeZhixuRecordTypedDataInput(key));
  return {
    chainId: normalized.chainId,
    planId: normalized.planId,
    planHash: normalized.planHash,
    registeredBy: normalized.registeredBy,
  };
}

export function normalizeSupplierProfileRecordFields(
  fields: SupplierProfileRecordFields
): NormalizedSupplierProfileRecordTypedDataInput {
  const normalized = asRegistryValidation(() =>
    normalizeSupplierProfileRecordTypedDataInput(fields)
  );
  assertTextBounds(normalized.displayName, "displayName");
  assertTextBounds(normalized.codeAuditUri, "codeAuditUri");
  assertTextBounds(normalized.metadataUri, "metadataUri");
  assertTextListBounds(normalized.regions, "regions");
  assertTextListBounds(normalized.categories, "categories");
  assertTextListBounds(normalized.capabilities, "capabilities");
  return normalized;
}

export function normalizeSupplierProfileLookupKey(key: SupplierProfileLookupKey): {
  readonly chainId: number;
  readonly sid: Hex;
  readonly registeredBy?: Address;
} {
  return asRegistryValidation(() => {
    const chainId = normalizeZhixuRegistryChainId(key.chainId);
    const sid = normalizeZhixuRegistryBytes32(key.sid, "sid");
    const registeredBy =
      key.registeredBy !== undefined
        ? normalizeZhixuRegistryAddress(key.registeredBy, "registeredBy")
        : undefined;
    return {
      chainId,
      sid,
      ...(registeredBy !== undefined ? { registeredBy } : {}),
    };
  });
}

export function normalizeListSupplierProfileHistoryQuery(
  query: ListSupplierProfileHistoryQuery
): {
  readonly chainId: number;
  readonly sid: Hex;
  readonly registeredBy?: Address;
  readonly limit: number;
} {
  const key = normalizeSupplierProfileLookupKey(query);
  const limit = normalizeQueryLimit(query.limit);
  return {
    ...key,
    limit,
  };
}

export function normalizeListLatestSupplierProfilesQuery(query: ListLatestSupplierProfilesQuery): {
  readonly chainId: number;
  readonly sids?: readonly Hex[];
  readonly registeredBy?: Address;
  readonly registeredByBySid?: ReadonlyMap<Hex, Address>;
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly visibility?: SupplierProfileVisibility;
  readonly limit: number;
} {
  return asRegistryValidation(() => {
    const chainId = normalizeZhixuRegistryChainId(query.chainId);
    const sids = normalizeOptionalSidList(query.sids);
    const registeredBy =
      query.registeredBy !== undefined
        ? normalizeZhixuRegistryAddress(query.registeredBy, "registeredBy")
        : undefined;
    const registeredByBySid = normalizeOptionalRegisteredByBySid(query.registeredByBySid);
    const region = optionalFilterText(query.region, "region");
    const category = optionalFilterText(query.category, "category");
    const capability = optionalFilterText(query.capability, "capability");
    const visibility =
      query.visibility !== undefined
        ? normalizeSupplierProfileVisibility(query.visibility)
        : undefined;
    const limit = normalizeQueryLimit(query.limit);
    return {
      chainId,
      ...(sids !== undefined ? { sids } : {}),
      ...(registeredBy !== undefined ? { registeredBy } : {}),
      ...(registeredByBySid !== undefined ? { registeredByBySid } : {}),
      ...(region !== undefined ? { region } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(capability !== undefined ? { capability } : {}),
      ...(visibility !== undefined ? { visibility } : {}),
      limit,
    };
  });
}

export function normalizeVisibilityPolicyRecordFields(
  fields: VisibilityPolicyRecordFields
): NormalizedVisibilityPolicyRecordTypedDataInput {
  const normalized = asRegistryValidation(() =>
    normalizeVisibilityPolicyRecordTypedDataInput(fields)
  );
  if (utf8Length(normalized.rulesJson) > REGISTRY_MAX_RULES_JSON_BYTES) {
    throw new RegistryValidationError(
      `rulesJson must be at most ${REGISTRY_MAX_RULES_JSON_BYTES} UTF-8 bytes`,
    );
  }
  return normalized;
}

export function normalizeVisibilityPolicyLookupKey(key: VisibilityPolicyLookupKey): {
  readonly chainId: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly registeredBy: Address;
} {
  return asRegistryValidation(() => ({
    chainId: normalizeZhixuRegistryChainId(key.chainId),
    planId: normalizeZhixuRegistryBytes32(key.planId, "planId"),
    planHash: normalizeZhixuRegistryBytes32(key.planHash, "planHash"),
    registeredBy: normalizeZhixuRegistryAddress(key.registeredBy, "registeredBy"),
  }));
}

export function normalizeSupplierKybAttestationRecordFields(
  fields: SupplierKybAttestationRecordFields
): NormalizedSupplierKybAttestationRecordTypedDataInput {
  const normalized = asRegistryValidation(() =>
    normalizeSupplierKybAttestationRecordTypedDataInput(fields)
  );
  assertTextBounds(normalized.registrarName, "registrarName");
  assertTextBounds(normalized.level, "level");
  assertTextBounds(normalized.attestedAt, "attestedAt");
  assertTextBounds(normalized.expiresAt, "expiresAt");
  assertTextBounds(normalized.proofUri, "proofUri");
  return normalized;
}

export function normalizeListSupplierKybAttestationsQuery(query: ListSupplierKybAttestationsQuery): {
  readonly chainId: number;
  readonly sid?: Hex;
  readonly sids?: readonly Hex[];
  readonly registrarAccount?: Address;
  readonly registrarAccounts?: readonly Address[];
  readonly asOf?: string;
  readonly latestPerPair: boolean;
  readonly limit: number;
} {
  return asRegistryValidation(() => {
    const chainId = normalizeZhixuRegistryChainId(query.chainId);
    const sid =
      query.sid !== undefined ? normalizeZhixuRegistryBytes32(query.sid, "sid") : undefined;
    const sids = normalizeOptionalSidList(query.sids);
    const registrarAccount =
      query.registrarAccount !== undefined
        ? normalizeZhixuRegistryAddress(query.registrarAccount, "registrarAccount")
        : undefined;
    const registrarAccounts = normalizeOptionalRegistrarAccountList(query.registrarAccounts);
    const asOf = normalizeOptionalIsoUtcTimestamp(query.asOf, "asOf");
    const latestPerPair = normalizeOptionalBoolean(query.latestPerPair, "latestPerPair");
    const limit = normalizeQueryLimit(query.limit);
    return {
      chainId,
      ...(sid !== undefined ? { sid } : {}),
      ...(sids !== undefined ? { sids } : {}),
      ...(registrarAccount !== undefined ? { registrarAccount } : {}),
      ...(registrarAccounts !== undefined ? { registrarAccounts } : {}),
      ...(asOf !== undefined ? { asOf } : {}),
      latestPerPair,
      limit,
    };
  });
}

export function normalizeQueryLimit(limit: number | undefined): number {
  if (limit === undefined) {
    return REGISTRY_DEFAULT_QUERY_LIMIT;
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > REGISTRY_MAX_QUERY_LIMIT) {
    throw new RegistryValidationError(
      `limit must be an integer between 1 and ${REGISTRY_MAX_QUERY_LIMIT}`,
    );
  }
  return limit;
}

export function requireSignature(value: string): Hex {
  if (typeof value !== "string" || !SIGNATURE_PATTERN.test(value)) {
    throw new RegistrySignatureError("signature must be a 65-byte hex ECDSA signature");
  }
  return value.toLowerCase() as Hex;
}

function normalizeOptionalSidList(sids: readonly string[] | undefined): readonly Hex[] | undefined {
  if (sids === undefined) {
    return undefined;
  }
  if (!Array.isArray(sids)) {
    throw new TypeError("sids must be an array of 32-byte hex values");
  }
  if (sids.length > REGISTRY_MAX_QUERY_SIDS) {
    throw new RegistryValidationError(
      `sids must contain at most ${REGISTRY_MAX_QUERY_SIDS} items`,
    );
  }
  return sids.map((sid, index) => normalizeZhixuRegistryBytes32(sid, `sids[${index}]`));
}

function normalizeOptionalRegistrarAccountList(
  accounts: readonly string[] | undefined
): readonly Address[] | undefined {
  if (accounts === undefined) {
    return undefined;
  }
  if (!Array.isArray(accounts)) {
    throw new TypeError("registrarAccounts must be an array of EVM addresses");
  }
  if (accounts.length > REGISTRY_MAX_QUERY_REGISTRAR_ACCOUNTS) {
    throw new RegistryValidationError(
      `registrarAccounts must contain at most ${REGISTRY_MAX_QUERY_REGISTRAR_ACCOUNTS} items`,
    );
  }
  return accounts.map((account, index) =>
    normalizeZhixuRegistryAddress(account, `registrarAccounts[${index}]`),
  );
}

function normalizeOptionalBoolean(value: boolean | undefined, field: string): boolean {
  if (value === undefined) {
    return false;
  }
  if (typeof value !== "boolean") {
    throw new RegistryValidationError(`${field} must be a boolean when present`);
  }
  return value;
}

function normalizeOptionalRegisteredByBySid(
  map: ReadonlyMap<string, string> | undefined
): ReadonlyMap<Hex, Address> | undefined {
  if (map === undefined) {
    return undefined;
  }
  if (!(map instanceof Map)) {
    throw new RegistryValidationError("registeredByBySid must be a Map of sid to address");
  }
  if (map.size > REGISTRY_MAX_QUERY_SIDS) {
    throw new RegistryValidationError(
      `registeredByBySid must contain at most ${REGISTRY_MAX_QUERY_SIDS} entries`,
    );
  }
  const normalized = new Map<Hex, Address>();
  let index = 0;
  for (const [sid, address] of map.entries()) {
    const normalizedSid = normalizeZhixuRegistryBytes32(sid, `registeredByBySid[${index}].sid`);
    const normalizedAddress = normalizeZhixuRegistryAddress(
      address,
      `registeredByBySid[${index}].registeredBy`,
    );
    normalized.set(normalizedSid, normalizedAddress);
    index += 1;
  }
  return normalized;
}

function normalizeOptionalIsoUtcTimestamp(
  value: string | undefined,
  field: string
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new RegistryValidationError(`${field} must be an ISO-8601 UTC timestamp string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const match = ISO_8601_UTC_PATTERN.exec(trimmed);
  if (!match) {
    throw new RegistryValidationError(
      `${field} must be a valid ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss[.sss]Z)`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    throw new RegistryValidationError(
      `${field} must be a valid ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss[.sss]Z)`,
    );
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    Number.isNaN(date.getTime()) ||
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new RegistryValidationError(
      `${field} must be a valid ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss[.sss]Z)`,
    );
  }
  return trimmed;
}

function optionalFilterText(value: string | undefined, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new TypeError(`${field} must be a string when present`);
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function assertTextListBounds(values: readonly string[], field: string): void {
  if (values.length > REGISTRY_MAX_LIST_ITEMS) {
    throw new RegistryValidationError(
      `${field} must contain at most ${REGISTRY_MAX_LIST_ITEMS} items`,
    );
  }
  for (let i = 0; i < values.length; i += 1) {
    assertTextBounds(values[i], `${field}[${i}]`);
  }
}

function assertTextBounds(value: string | undefined, field: string): void {
  if (value === undefined) {
    return;
  }
  if (utf8Length(value) > REGISTRY_MAX_TEXT_BYTES) {
    throw new RegistryValidationError(
      `${field} must be at most ${REGISTRY_MAX_TEXT_BYTES} UTF-8 bytes`,
    );
  }
}

function utf8Length(value: string): number {
  return new TextEncoder().encode(value).length;
}

function asRegistryValidation<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof TypeError) {
      throw new RegistryValidationError(error.message);
    }
    throw error;
  }
}
