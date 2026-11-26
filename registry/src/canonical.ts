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
  SupplierKybAttestationRecordFields,
  SupplierProfileLookupKey,
  SupplierProfileRecordFields,
  VisibilityPolicyLookupKey,
  VisibilityPolicyRecordFields,
  ZhixuRecordFields,
  ZhixuRecordKey
} from "./types.js";

const SIGNATURE_PATTERN = /^0x[0-9a-fA-F]{130}$/;

export const REGISTRY_MAX_TEXT_BYTES = 2_048;
export const REGISTRY_MAX_RULES_JSON_BYTES = 65_536;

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
} {
  return asRegistryValidation(() => ({
    chainId: normalizeZhixuRegistryChainId(key.chainId),
    sid: normalizeZhixuRegistryBytes32(key.sid, "sid"),
  }));
}

export function normalizeListLatestSupplierProfilesQuery(query: ListLatestSupplierProfilesQuery): {
  readonly chainId: number;
  readonly sids?: readonly Hex[];
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly visibility?: SupplierProfileVisibility;
} {
  return asRegistryValidation(() => {
    const chainId = normalizeZhixuRegistryChainId(query.chainId);
    const sids = normalizeOptionalSidList(query.sids);
    const region = optionalFilterText(query.region, "region");
    const category = optionalFilterText(query.category, "category");
    const capability = optionalFilterText(query.capability, "capability");
    const visibility =
      query.visibility !== undefined
        ? normalizeSupplierProfileVisibility(query.visibility)
        : undefined;
    return {
      chainId,
      ...(sids !== undefined ? { sids } : {}),
      ...(region !== undefined ? { region } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(capability !== undefined ? { capability } : {}),
      ...(visibility !== undefined ? { visibility } : {}),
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
  readonly asOf?: string;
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
    const asOf = optionalFilterText(query.asOf, "asOf");
    return {
      chainId,
      ...(sid !== undefined ? { sid } : {}),
      ...(sids !== undefined ? { sids } : {}),
      ...(registrarAccount !== undefined ? { registrarAccount } : {}),
      ...(asOf !== undefined ? { asOf } : {}),
    };
  });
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
  return sids.map((sid, index) => normalizeZhixuRegistryBytes32(sid, `sids[${index}]`));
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
