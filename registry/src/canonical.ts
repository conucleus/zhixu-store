// Registry input canonicalization: EIP-712 field/key normalization is single-sourced
// in @zhixu-store/contract; this module translates registry error types,
// enforces text byte bounds, and checks the ECDSA/EIP-1271 signature format.

import type { Address, Hex } from "viem";
import {
  ZERO_ADDRESS,
  ZERO_BYTES32,
  computeDisclosureReceiptLeaf,
  isValidHexSignature,
  normalizeDisclosureRequestTypedDataInput,
  normalizeSupplierKybAttestationRecordTypedDataInput,
  normalizeSupplierProfileRecordTypedDataInput,
  normalizeSupplierProfileVisibility,
  normalizeVisibilityPolicyRecordTypedDataInput,
  normalizeZhixuAttestationRecordTypedDataInput,
  normalizeZhixuRecordTypedDataInput,
  normalizeZhixuRegistryAddress,
  normalizeZhixuRegistryBytes32,
  normalizeZhixuRegistryChainId,
  type DisclosureScope,
  type NormalizedSupplierKybAttestationRecordTypedDataInput,
  type NormalizedSupplierProfileRecordTypedDataInput,
  type NormalizedVisibilityPolicyRecordTypedDataInput,
  type NormalizedZhixuAttestationRecordTypedDataInput,
  type NormalizedZhixuRecordTypedDataInput,
  type SupplierProfileVisibility
} from "@zhixu-store/contract";
import { RegistrySignatureError, RegistryValidationError } from "./errors.js";
import type {
  DisclosureReceiptRecordInput,
  ListDisclosureReceiptsQuery,
  ListLatestSupplierProfilesQuery,
  ListLatestZhixuRecordsQuery,
  ListStoreSupplierSidsQuery,
  ListSupplierKybAttestationsQuery,
  ListSupplierProfileHistoryQuery,
  ListUnanchoredDisclosureReceiptsQuery,
  ListZhixuAttestationsQuery,
  MarkDisclosureReceiptsAnchoredInput,
  SignedVisibilityPolicyRecordInput,
  SupplierKybAttestationRecordFields,
  SupplierProfileLookupKey,
  SupplierProfileRecordFields,
  VisibilityPolicyLookupKey,
  VisibilityPolicyRecordFields,
  ZhixuAttestationRecordFields,
  ZhixuRecordFields,
  ZhixuRecordLookupKey
} from "./types.js";

const UNSIGNED_DECIMAL_PATTERN = /^\d+$/;
const ISO_8601_UTC_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?Z$/;

export const REGISTRY_MAX_TEXT_BYTES = 2_048;
export const REGISTRY_MAX_RULES_JSON_BYTES = 65_536;
export const REGISTRY_MAX_MERKLE_PROOF_JSON_BYTES = 65_536;
export const REGISTRY_MAX_LIST_ITEMS = 64;
export const REGISTRY_MAX_QUERY_SIDS = 500;
export const REGISTRY_MAX_QUERY_PLAN_IDS = 500;
export const REGISTRY_MAX_QUERY_REGISTRAR_ACCOUNTS = 500;
export const REGISTRY_MAX_QUERY_ATTESTER_ACCOUNTS = 500;
export const REGISTRY_DEFAULT_QUERY_LIMIT = 500;
export const REGISTRY_MAX_QUERY_LIMIT = 1_000;
export const REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS = 64;

export function normalizeZhixuRecordFields(
  fields: ZhixuRecordFields
): NormalizedZhixuRecordTypedDataInput {
  const normalized = asRegistryValidation(() => normalizeZhixuRecordTypedDataInput(fields));
  assertTextBounds(normalized.displayName, "displayName");
  assertTextBounds(normalized.descriptorUri, "descriptorUri");
  assertTextListBounds(normalized.regions, "regions");
  assertTextListBounds(normalized.categories, "categories");
  assertTextListBounds(normalized.capabilities, "capabilities");
  return normalized;
}

export function normalizeZhixuRecordLookupKey(key: ZhixuRecordLookupKey): {
  readonly chainId: number;
  readonly planId: Hex;
  readonly planHash: Hex;
  readonly registeredBy?: Address;
} {
  return asRegistryValidation(() => {
    const chainId = normalizeZhixuRegistryChainId(key.chainId);
    const planId = normalizeZhixuRegistryBytes32(key.planId, "planId");
    const planHash = normalizeZhixuRegistryBytes32(key.planHash, "planHash");
    const registeredBy =
      key.registeredBy !== undefined
        ? normalizeZhixuRegistryAddress(key.registeredBy, "registeredBy")
        : undefined;
    return {
      chainId,
      planId,
      planHash,
      ...(registeredBy !== undefined ? { registeredBy } : {}),
    };
  });
}

export function normalizeListLatestZhixuRecordsQuery(query: ListLatestZhixuRecordsQuery): {
  readonly chainId: number;
  readonly planIds?: readonly Hex[];
  readonly registeredBy?: Address;
  readonly registeredByByPlanKey?: ReadonlyMap<string, Address>;
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly limit: number;
} {
  return asRegistryValidation(() => {
    const chainId = normalizeZhixuRegistryChainId(query.chainId);
    const planIds = normalizeOptionalBytes32List(
      query.planIds,
      "planIds",
      REGISTRY_MAX_QUERY_PLAN_IDS
    );
    const registeredBy =
      query.registeredBy !== undefined
        ? normalizeZhixuRegistryAddress(query.registeredBy, "registeredBy")
        : undefined;
    const registeredByByPlanKey = normalizeOptionalRegisteredByByPlanKey(
      query.registeredByByPlanKey
    );
    const region = optionalFilterText(query.region, "region");
    const category = optionalFilterText(query.category, "category");
    const capability = optionalFilterText(query.capability, "capability");
    assertTextBounds(region, "region");
    assertTextBounds(category, "category");
    assertTextBounds(capability, "capability");
    const limit = normalizeQueryLimit(query.limit);
    return {
      chainId,
      ...(planIds !== undefined ? { planIds } : {}),
      ...(registeredBy !== undefined ? { registeredBy } : {}),
      ...(registeredByByPlanKey !== undefined ? { registeredByByPlanKey } : {}),
      ...(region !== undefined ? { region } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(capability !== undefined ? { capability } : {}),
      limit,
    };
  });
}

export function normalizeZhixuAttestationRecordFields(
  fields: ZhixuAttestationRecordFields
): NormalizedZhixuAttestationRecordTypedDataInput {
  const normalized = asRegistryValidation(() =>
    normalizeZhixuAttestationRecordTypedDataInput(fields)
  );
  assertTextBounds(normalized.attesterName, "attesterName");
  assertTextBounds(normalized.level, "level");
  assertTextBounds(normalized.attestedAt, "attestedAt");
  assertTextBounds(normalized.expiresAt, "expiresAt");
  assertTextBounds(normalized.proofUri, "proofUri");
  normalizeOptionalIsoUtcTimestamp(normalized.attestedAt, "attestedAt");
  if (normalized.expiresAt !== undefined) {
    normalizeOptionalIsoUtcTimestamp(normalized.expiresAt, "expiresAt");
  }
  return normalized;
}

export function normalizeListZhixuAttestationsQuery(query: ListZhixuAttestationsQuery): {
  readonly chainId: number;
  readonly planId?: Hex;
  readonly planIds?: readonly Hex[];
  readonly planHash?: Hex;
  readonly attesterAccount?: Address;
  readonly attesterAccounts?: readonly Address[];
  readonly asOf?: string;
  readonly latestPerPair: boolean;
  readonly limit: number;
} {
  return asRegistryValidation(() => {
    const chainId = normalizeZhixuRegistryChainId(query.chainId);
    const planId =
      query.planId !== undefined
        ? normalizeZhixuRegistryBytes32(query.planId, "planId")
        : undefined;
    const planIds = normalizeOptionalBytes32List(
      query.planIds,
      "planIds",
      REGISTRY_MAX_QUERY_PLAN_IDS
    );
    const planHash =
      query.planHash !== undefined
        ? normalizeZhixuRegistryBytes32(query.planHash, "planHash")
        : undefined;
    const attesterAccount =
      query.attesterAccount !== undefined
        ? normalizeZhixuRegistryAddress(query.attesterAccount, "attesterAccount")
        : undefined;
    const attesterAccounts = normalizeOptionalAddressList(
      query.attesterAccounts,
      "attesterAccounts",
      REGISTRY_MAX_QUERY_ATTESTER_ACCOUNTS
    );
    const asOf = normalizeOptionalIsoUtcTimestamp(query.asOf, "asOf");
    const latestPerPair = normalizeOptionalBoolean(query.latestPerPair, "latestPerPair");
    const limit = normalizeQueryLimit(query.limit);
    return {
      chainId,
      ...(planId !== undefined ? { planId } : {}),
      ...(planIds !== undefined ? { planIds } : {}),
      ...(planHash !== undefined ? { planHash } : {}),
      ...(attesterAccount !== undefined ? { attesterAccount } : {}),
      ...(attesterAccounts !== undefined ? { attesterAccounts } : {}),
      ...(asOf !== undefined ? { asOf } : {}),
      latestPerPair,
      limit,
    };
  });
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
    assertTextBounds(region, "region");
    assertTextBounds(category, "category");
    assertTextBounds(capability, "capability");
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

export function normalizeListStoreSupplierSidsQuery(
  query: ListStoreSupplierSidsQuery
): { readonly chainId: number; readonly limit: number } {
  return asRegistryValidation(() => ({
    chainId: normalizeZhixuRegistryChainId(query.chainId),
    limit: normalizeQueryLimit(query.limit),
  }));
}

export interface ValidatedVisibilityPolicyRecordInput
  extends NormalizedVisibilityPolicyRecordTypedDataInput {
  readonly signature: Hex;
}

export function normalizeVisibilityPolicyRecordFields(
  fields: VisibilityPolicyRecordFields
): NormalizedVisibilityPolicyRecordTypedDataInput {
  if (fields === null || typeof fields !== "object" || Array.isArray(fields)) {
    throw new RegistryValidationError("visibility policy input must be an object");
  }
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

export function validateVisibilityPolicyRecordInput(
  input: SignedVisibilityPolicyRecordInput
): ValidatedVisibilityPolicyRecordInput {
  const fields = normalizeVisibilityPolicyRecordFields(input);
  const signature = requireSignature(input.signature);
  return { ...fields, signature };
}

export function normalizeRegisterVisibilityPolicyOptions(options?: {
  readonly requireMonotonicVersion?: boolean;
  readonly maxVersionsPerKey?: number;
}): {
  readonly requireMonotonicVersion: boolean;
  readonly maxVersionsPerKey?: number;
} {
  if (options === undefined) {
    return { requireMonotonicVersion: false };
  }
  const requireMonotonicVersion = normalizeOptionalBoolean(
    options.requireMonotonicVersion,
    "requireMonotonicVersion",
  );
  let maxVersionsPerKey: number | undefined;
  if (options.maxVersionsPerKey !== undefined) {
    if (!Number.isSafeInteger(options.maxVersionsPerKey) || options.maxVersionsPerKey < 1) {
      throw new RegistryValidationError("maxVersionsPerKey must be a positive safe integer");
    }
    maxVersionsPerKey = options.maxVersionsPerKey;
  }
  return {
    requireMonotonicVersion,
    ...(maxVersionsPerKey !== undefined ? { maxVersionsPerKey } : {}),
  };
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

export function normalizeDisclosureReceiptRecordInput(input: DisclosureReceiptRecordInput): {
  readonly receiptId: Hex;
  readonly chainId: number;
  readonly viewerAccount: Address;
  readonly viewerSid: Hex;
  readonly targetSid: Hex;
  readonly disclosedSids: readonly Hex[];
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly scope: DisclosureScope;
  readonly purpose: string;
  readonly disclosedHash: Hex;
  readonly salt: Hex;
  readonly nonce: Hex;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly viewerSignature: Hex;
  readonly policyVersion?: number;
  readonly asOfBlock?: string;
  readonly commitmentTxHash?: Hex;
} {
  const req = asRegistryValidation(() =>
    normalizeDisclosureRequestTypedDataInput({
      chainId: input.chainId,
      viewer: input.viewerAccount,
      ...(input.targetSid !== undefined ? { targetSid: input.targetSid } : {}),
      ...(input.planId !== undefined ? { planId: input.planId } : {}),
      ...(input.orderId !== undefined ? { orderId: input.orderId } : {}),
      scope: input.scope,
      purpose: input.purpose,
      nonce: input.nonce,
      issuedAt: input.issuedAt,
      expiresAt: input.expiresAt,
    })
  );
  assertTextBounds(req.purpose, "purpose");
  const viewerSid = asRegistryValidation(() =>
    normalizeZhixuRegistryBytes32(input.viewerSid, "viewerSid")
  );
  const disclosedSids = asRegistryValidation(() =>
    normalizeDisclosedSids(input.disclosedSids)
  );
  const disclosedHash = asRegistryValidation(() =>
    normalizeZhixuRegistryBytes32(input.disclosedHash, "disclosedHash")
  );
  const salt = asRegistryValidation(() => normalizeZhixuRegistryBytes32(input.salt, "salt"));
  const viewerSignature = requireSignature(input.viewerSignature);
  let policyVersion: number | undefined;
  if (input.policyVersion !== undefined) {
    if (!Number.isSafeInteger(input.policyVersion) || input.policyVersion < 1) {
      throw new RegistryValidationError("policyVersion must be a positive safe integer");
    }
    policyVersion = input.policyVersion;
  }
  let asOfBlock: string | undefined;
  if (input.asOfBlock !== undefined) {
    if (typeof input.asOfBlock !== "string" || !UNSIGNED_DECIMAL_PATTERN.test(input.asOfBlock)) {
      throw new RegistryValidationError("asOfBlock must be a non-negative decimal integer string");
    }
    asOfBlock = input.asOfBlock;
  }
  const commitmentTxHash =
    input.commitmentTxHash !== undefined
      ? asRegistryValidation(() =>
          normalizeZhixuRegistryBytes32(input.commitmentTxHash!, "commitmentTxHash")
        )
      : undefined;
  const receiptId = asRegistryValidation(() =>
    computeDisclosureReceiptLeaf({
      chainId: req.chainId,
      viewerSid,
      targetSid: req.targetSid,
      planId: req.planId,
      orderId: req.orderId,
      scope: req.scope,
      disclosedHash,
      nonce: req.nonce,
      salt,
    })
  );
  return {
    receiptId,
    chainId: req.chainId,
    viewerAccount: req.viewer,
    viewerSid,
    targetSid: req.targetSid,
    disclosedSids,
    planId: req.planId,
    orderId: req.orderId,
    scope: req.scope,
    purpose: req.purpose,
    disclosedHash,
    salt,
    nonce: req.nonce,
    issuedAt: req.issuedAt,
    expiresAt: req.expiresAt,
    viewerSignature,
    ...(policyVersion !== undefined ? { policyVersion } : {}),
    ...(asOfBlock !== undefined ? { asOfBlock } : {}),
    ...(commitmentTxHash !== undefined ? { commitmentTxHash } : {}),
  };
}

export function normalizeListDisclosureReceiptsQuery(query: ListDisclosureReceiptsQuery): {
  readonly chainId: number;
  readonly targetSid: Hex;
  readonly limit: number;
} {
  return asRegistryValidation(() => ({
    chainId: normalizeZhixuRegistryChainId(query.chainId),
    targetSid: normalizeZhixuRegistryBytes32(query.targetSid, "targetSid"),
    limit: normalizeQueryLimit(query.limit),
  }));
}

export function normalizeListUnanchoredDisclosureReceiptsQuery(
  query: ListUnanchoredDisclosureReceiptsQuery
): { readonly chainId: number; readonly limit: number } {
  return asRegistryValidation(() => ({
    chainId: normalizeZhixuRegistryChainId(query.chainId),
    limit: normalizeQueryLimit(query.limit),
  }));
}

export function normalizeMarkDisclosureReceiptsAnchoredInput(
  input: MarkDisclosureReceiptsAnchoredInput
): {
  readonly chainId: number;
  readonly anchorRoot: Hex;
  readonly anchorer: Address;
  readonly anchorTxHash?: Hex;
  readonly entries: readonly { readonly receiptId: Hex; readonly merkleProof: readonly Hex[] }[];
} {
  return asRegistryValidation(() => {
    const chainId = normalizeZhixuRegistryChainId(input.chainId);
    const anchorRoot = normalizeZhixuRegistryBytes32(input.anchorRoot, "anchorRoot");
    if (anchorRoot === ZERO_BYTES32) {
      throw new RegistryValidationError("anchorRoot must be non-zero");
    }
    const anchorer = normalizeZhixuRegistryAddress(input.anchorer, "anchorer");
    if (anchorer === ZERO_ADDRESS) {
      throw new RegistryValidationError("anchorer must be non-zero");
    }
    const anchorTxHash =
      input.anchorTxHash !== undefined
        ? normalizeZhixuRegistryBytes32(input.anchorTxHash, "anchorTxHash")
        : undefined;
    if (anchorTxHash === ZERO_BYTES32) {
      throw new RegistryValidationError("anchorTxHash must be non-zero when present");
    }
    if (!Array.isArray(input.entries) || input.entries.length === 0) {
      throw new RegistryValidationError("entries must be a non-empty array");
    }
    if (input.entries.length > REGISTRY_MAX_QUERY_LIMIT) {
      throw new RegistryValidationError(
        `entries must contain at most ${REGISTRY_MAX_QUERY_LIMIT} items`,
      );
    }
    const seenReceiptIds = new Set<Hex>();
    const entries = input.entries.map((entry, index) => {
      if (entry === null || typeof entry !== "object") {
        throw new RegistryValidationError(`entries[${index}] must be an object`);
      }
      const receiptId = normalizeZhixuRegistryBytes32(
        entry.receiptId,
        `entries[${index}].receiptId`,
      );
      if (receiptId === ZERO_BYTES32) {
        throw new RegistryValidationError(`entries[${index}].receiptId must be non-zero`);
      }
      if (seenReceiptIds.has(receiptId)) {
        throw new RegistryValidationError(`entries[${index}].receiptId is duplicated`);
      }
      seenReceiptIds.add(receiptId);
      if (!Array.isArray(entry.merkleProof)) {
        throw new RegistryValidationError(`entries[${index}].merkleProof must be an array`);
      }
      const merkleProof = entry.merkleProof.map((step: string, stepIndex: number) =>
        normalizeZhixuRegistryBytes32(step, `entries[${index}].merkleProof[${stepIndex}]`),
      );
      if (utf8Length(JSON.stringify(merkleProof)) > REGISTRY_MAX_MERKLE_PROOF_JSON_BYTES) {
        throw new RegistryValidationError(
          `entries[${index}].merkleProof must be at most ${REGISTRY_MAX_MERKLE_PROOF_JSON_BYTES} UTF-8 bytes as JSON`,
        );
      }
      return { receiptId, merkleProof };
    });
    return {
      chainId,
      anchorRoot,
      anchorer,
      ...(anchorTxHash !== undefined ? { anchorTxHash } : {}),
      entries,
    };
  });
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
  normalizeOptionalIsoUtcTimestamp(normalized.attestedAt, "attestedAt");
  if (normalized.expiresAt !== undefined) {
    normalizeOptionalIsoUtcTimestamp(normalized.expiresAt, "expiresAt");
  }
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
  if (!isValidHexSignature(value)) {
    throw new RegistrySignatureError("signature must be a valid hex signature");
  }
  return value.toLowerCase() as Hex;
}

function normalizeDisclosedSids(sids: readonly string[] | undefined): readonly Hex[] {
  if (sids === undefined) {
    return [];
  }
  if (!Array.isArray(sids)) {
    throw new TypeError("disclosedSids must be an array of 32-byte hex values");
  }
  if (sids.length > REGISTRY_MAX_QUERY_SIDS) {
    throw new RegistryValidationError(
      `disclosedSids must contain at most ${REGISTRY_MAX_QUERY_SIDS} items`,
    );
  }
  const unique = new Set<Hex>();
  for (let i = 0; i < sids.length; i += 1) {
    unique.add(normalizeZhixuRegistryBytes32(sids[i]!, `disclosedSids[${i}]`));
  }
  return [...unique].sort();
}

function normalizeOptionalSidList(sids: readonly string[] | undefined): readonly Hex[] | undefined {
  return normalizeOptionalBytes32List(sids, "sids", REGISTRY_MAX_QUERY_SIDS);
}

function normalizeOptionalRegistrarAccountList(
  accounts: readonly string[] | undefined
): readonly Address[] | undefined {
  return normalizeOptionalAddressList(
    accounts,
    "registrarAccounts",
    REGISTRY_MAX_QUERY_REGISTRAR_ACCOUNTS
  );
}

function normalizeOptionalBytes32List(
  values: readonly string[] | undefined,
  field: string,
  max: number
): readonly Hex[] | undefined {
  if (values === undefined) {
    return undefined;
  }
  if (!Array.isArray(values)) {
    throw new TypeError(`${field} must be an array of 32-byte hex values`);
  }
  if (values.length > max) {
    throw new RegistryValidationError(`${field} must contain at most ${max} items`);
  }
  const unique = new Set<Hex>();
  for (let i = 0; i < values.length; i += 1) {
    unique.add(normalizeZhixuRegistryBytes32(values[i]!, `${field}[${i}]`));
  }
  return [...unique];
}

function normalizeOptionalAddressList(
  accounts: readonly string[] | undefined,
  field: string,
  max: number
): readonly Address[] | undefined {
  if (accounts === undefined) {
    return undefined;
  }
  if (!Array.isArray(accounts)) {
    throw new TypeError(`${field} must be an array of EVM addresses`);
  }
  if (accounts.length > max) {
    throw new RegistryValidationError(`${field} must contain at most ${max} items`);
  }
  const unique = new Set<Address>();
  for (let i = 0; i < accounts.length; i += 1) {
    unique.add(normalizeZhixuRegistryAddress(accounts[i]!, `${field}[${i}]`));
  }
  return [...unique];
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

function normalizeOptionalRegisteredByByPlanKey(
  map: ReadonlyMap<string, string> | undefined
): ReadonlyMap<string, Address> | undefined {
  if (map === undefined) {
    return undefined;
  }
  if (!(map instanceof Map)) {
    throw new RegistryValidationError(
      "registeredByByPlanKey must be a Map of <planId>:<planHash> to address",
    );
  }
  if (map.size > REGISTRY_MAX_QUERY_PLAN_IDS) {
    throw new RegistryValidationError(
      `registeredByByPlanKey must contain at most ${REGISTRY_MAX_QUERY_PLAN_IDS} entries`,
    );
  }
  const normalized = new Map<string, Address>();
  let index = 0;
  for (const [planKey, address] of map.entries()) {
    if (typeof planKey !== "string") {
      throw new RegistryValidationError(
        `registeredByByPlanKey[${index}] key must be "<planId>:<planHash>"`,
      );
    }
    const parts = planKey.split(":");
    if (parts.length !== 2) {
      throw new RegistryValidationError(
        `registeredByByPlanKey[${index}] key must be "<planId>:<planHash>"`,
      );
    }
    const normalizedPlanId = normalizeZhixuRegistryBytes32(
      parts[0]!,
      `registeredByByPlanKey[${index}].planId`,
    );
    const normalizedPlanHash = normalizeZhixuRegistryBytes32(
      parts[1]!,
      `registeredByByPlanKey[${index}].planHash`,
    );
    const normalizedAddress = normalizeZhixuRegistryAddress(
      address,
      `registeredByByPlanKey[${index}].registeredBy`,
    );
    normalized.set(`${normalizedPlanId}:${normalizedPlanHash}`, normalizedAddress);
    index += 1;
  }
  return normalized;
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
