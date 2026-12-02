// Store plan catalog routes (/store/plans, /store/plans/:planId): reads
// on-chain plans and identity/revocation state strictly over ChainReadClient,
// enriches with PostgresZhixuRegistryStore descriptors and KYZ attestations cross-checked
// against plan publishers, authorized registrars, and on-chain revocations.
// Store wire DTOs are single-sourced in @zhixu-store/contract.

import type {
  ChainIdentityState,
  ChainOnChainPlan,
} from "@uvp-eth/chain-read-contract";
import {
  ConfigError,
  normalizeAddress,
  type Address,
  type Hex,
} from "@uvp-eth/service-runtime";
import type { ChainReadFreshnessOptions } from "@uvp-eth/uvp-client/chain-read";
import {
  computeZhixuAttestationUid,
  type StorePlanCatalogEntry,
  type StorePlanResponse,
  type StorePlansResponse,
  type StoreZhixuAttestation,
  type StoreZhixuDescriptor,
} from "@zhixu-store/contract";
import type { ZhixuAttestationRecord, ZhixuRecord } from "@zhixu-store/registry";
import {
  authorizedSupplierRegistrarAccounts,
  getAttestationOnChainRevokedAt,
  isSupplierRegistrarAuthorized,
} from "../identity-lookup.js";
import {
  chunkArray,
  decodePathParameter,
  invalidQuery,
  normalizeOptionalNonZeroBytes32,
  parseBytes32,
  parseMinBlockQuery,
  readMetaHeaders,
  trimmedOptional,
  type StoreApiRequest,
  type StoreApiResponse,
  type StoreRouteContext,
  type StoreRouteModule,
} from "../route-context.js";

const PLANS_PATH = "/store/plans";
const PLAN_PATH = /^\/store\/plans\/([^/]+)$/;

const MAX_QUERY_LIST_ITEMS = 500;
const MAX_REGISTRY_BATCH_ROWS = 1_000;
const ISO_8601_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

interface ParsedIsoTimestamp {
  readonly isoUtc: string;
  readonly epochMs: number;
}

interface ParsedPlansQuery {
  readonly planIds?: ReadonlySet<string>;
  readonly publishers?: ReadonlySet<string>;
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly attesters?: readonly Address[];
  readonly attestedOnly?: boolean;
  readonly asOf?: ParsedIsoTimestamp;
  readonly minBlock?: bigint;
}

interface ParsedPlanDetailQuery {
  readonly attesters?: readonly Address[];
  readonly asOf?: ParsedIsoTimestamp;
  readonly minBlock?: bigint;
}

export function createStorePlansRouteModule(): StoreRouteModule {
  return {
    async handle(request, context) {
      if (request.method !== "GET" || !request.pathname.startsWith("/store/")) {
        return undefined;
      }

      if (request.pathname === PLANS_PATH) {
        return listPlansRead(request, context);
      }

      const planMatch = PLAN_PATH.exec(request.pathname);
      if (planMatch) {
        return getPlanRead(request, context, decodePathParameter(planMatch[1] ?? ""));
      }

      return undefined;
    },
  };
}

async function listPlansRead(
  request: StoreApiRequest,
  context: StoreRouteContext,
): Promise<StoreApiResponse> {
  const parsed = parsePlansQuery(request.query);
  if (!parsed.ok) {
    return parsed.response;
  }
  const query = parsed.query;
  const freshness: ChainReadFreshnessOptions | undefined =
    query.minBlock !== undefined ? { minBlock: query.minBlock } : undefined;

  const [onChainPlans, identityResp] = await Promise.all([
    context.chainReadClient.listPlans({
      ...(query.planIds !== undefined ? { planIds: [...query.planIds] } : {}),
      ...(query.publishers !== undefined ? { publishers: [...query.publishers] } : {}),
      ...(freshness ?? {}),
    }),
    context.chainReadClient.getIdentityState(freshness),
  ]);
  const identityState = identityResp.identityState;
  const meta = identityResp.meta;
  const headers = readMetaHeaders(meta);

  const candidates = onChainPlans
    .filter((plan) => {
      if (query.planIds !== undefined && !query.planIds.has(plan.planId.toLowerCase())) {
        return false;
      }
      if (query.publishers !== undefined) {
        if (!plan.publisher || !query.publishers.has(plan.publisher.toLowerCase())) {
          return false;
        }
      }
      return true;
    })
    .sort(comparePlans);

  if (candidates.length === 0) {
    const response: StorePlansResponse = {
      plans: [],
      ...(meta ? { meta } : {}),
    };
    return { status: 200, ...(headers ? { headers } : {}), body: response };
  }

  const queryAttesters =
    query.attesters ?? authorizedSupplierRegistrarAccounts(identityState);
  const [descriptorsByKey, attestationsByKey] = await loadPlanRegistryEnrichment(
    context,
    candidates,
    queryAttesters,
    query,
  );

  const hasDescriptorFilter = Boolean(query.region || query.category || query.capability);
  const effectiveNowMs = query.asOf ? query.asOf.epochMs : context.now().getTime();
  const plans: StorePlanCatalogEntry[] = [];
  for (const plan of candidates) {
    const rawDescriptor = plan.publisher
      ? descriptorsByKey.get(
          descriptorLookupKey(plan.chainId, plan.planId, plan.planHash, plan.publisher),
        )
      : undefined;
    const verifiedDescriptor = verifyDescriptorAgainstPublisher(rawDescriptor, plan);
    if (hasDescriptorFilter && !matchesDescriptorFilter(verifiedDescriptor, query)) {
      continue;
    }

    const rawAttestations =
      attestationsByKey.get(planAttestationKey(plan.chainId, plan.planId, plan.planHash)) ?? [];
    const attestations = mapZhixuAttestations(
      rawAttestations,
      identityState,
      verifiedDescriptor,
    );
    if (
      query.attestedOnly === true &&
      !attestations.some((attestation) => isAttestationActive(attestation, effectiveNowMs))
    ) {
      continue;
    }

    plans.push(buildPlanCatalogEntry(plan, verifiedDescriptor, attestations));
  }

  const response: StorePlansResponse = {
    plans,
    ...(meta ? { meta } : {}),
  };
  return { status: 200, ...(headers ? { headers } : {}), body: response };
}

async function getPlanRead(
  request: StoreApiRequest,
  context: StoreRouteContext,
  rawPlanId: string,
): Promise<StoreApiResponse> {
  const planId = parseBytes32(rawPlanId, "planId");
  if (!planId) {
    return {
      status: 400,
      body: {
        error: "invalid_plan_id",
        message: "planId must be a 32-byte hex value",
      },
    };
  }
  const parsed = parsePlanDetailQuery(request.query);
  if (!parsed.ok) {
    return parsed.response;
  }
  const query = parsed.query;
  const freshness: ChainReadFreshnessOptions | undefined =
    query.minBlock !== undefined ? { minBlock: query.minBlock } : undefined;

  const [found, identityResp] = await Promise.all([
    context.chainReadClient.getPlan(planId, freshness),
    context.chainReadClient.getIdentityState(freshness),
  ]);
  const identityState = identityResp.identityState;
  const meta = identityResp.meta;
  const headers = readMetaHeaders(meta);

  if (!found) {
    return {
      status: 404,
      ...(headers ? { headers } : {}),
      body: { error: "chain_plan_not_found" },
    };
  }

  const queryAttesters =
    query.attesters ?? authorizedSupplierRegistrarAccounts(identityState);
  const [rawDescriptor, rawAttestations] = await Promise.all([
    found.publisher
      ? context.registry.getLatestZhixuRecord({
          chainId: found.chainId,
          planId: found.planId,
          planHash: found.planHash,
          registeredBy: found.publisher.toLowerCase(),
        })
      : Promise.resolve(undefined),
    loadSinglePlanAttestations(context, found, queryAttesters, query.asOf),
  ]);

  const verifiedDescriptor = verifyDescriptorAgainstPublisher(rawDescriptor, found);
  const attestations = mapZhixuAttestations(
    rawAttestations,
    identityState,
    verifiedDescriptor,
  );
  const plan = buildPlanCatalogEntry(found, verifiedDescriptor, attestations);
  const response: StorePlanResponse = {
    plan,
    ...(meta ? { meta } : {}),
  };
  return { status: 200, ...(headers ? { headers } : {}), body: response };
}

async function loadSinglePlanAttestations(
  context: StoreRouteContext,
  plan: ChainOnChainPlan,
  queryAttesters: readonly Address[],
  asOf: ParsedIsoTimestamp | undefined,
): Promise<readonly ZhixuAttestationRecord[]> {
  if (queryAttesters.length === 0) {
    return [];
  }
  const attesterSet = new Set(queryAttesters.map((account) => account.toLowerCase()));
  const attesterBatches = chunkArray(queryAttesters, MAX_QUERY_LIST_ITEMS);
  const batches = await Promise.all(
    attesterBatches.map((attesterBatch) =>
      context.registry.listZhixuAttestations({
        chainId: plan.chainId,
        planId: plan.planId,
        planHash: plan.planHash,
        attesterAccounts: attesterBatch,
        ...(asOf !== undefined ? { asOf: asOf.isoUtc } : {}),
        latestPerPair: true,
        limit: MAX_REGISTRY_BATCH_ROWS,
      }),
    ),
  );
  return collectLatestAttestationsForPlan(
    batches.flat(),
    plan.chainId,
    plan.planId,
    plan.planHash,
    attesterSet,
    asOf,
  );
}

async function loadPlanRegistryEnrichment(
  context: StoreRouteContext,
  plans: readonly ChainOnChainPlan[],
  queryAttesters: readonly Address[],
  query: ParsedPlansQuery,
): Promise<
  readonly [
    ReadonlyMap<string, ZhixuRecord>,
    ReadonlyMap<string, readonly ZhixuAttestationRecord[]>,
  ]
> {
  const descriptorsByKey = new Map<string, ZhixuRecord>();
  const attestationsByKey = new Map<string, readonly ZhixuAttestationRecord[]>();
  if (plans.length === 0) {
    return [descriptorsByKey, attestationsByKey];
  }

  const plansByChainId = new Map<number, ChainOnChainPlan[]>();
  for (const plan of plans) {
    const bucket = plansByChainId.get(plan.chainId);
    if (bucket) {
      bucket.push(plan);
    } else {
      plansByChainId.set(plan.chainId, [plan]);
    }
  }

  const attesterSet = new Set(queryAttesters.map((account) => account.toLowerCase()));
  const attesterBatches =
    queryAttesters.length > 0 ? chunkArray(queryAttesters, MAX_QUERY_LIST_ITEMS) : [];

  const descriptorPromises: Array<Promise<readonly ZhixuRecord[]>> = [];
  const attestationPromises: Array<Promise<readonly ZhixuAttestationRecord[]>> = [];

  for (const [chainId, chainPlans] of plansByChainId.entries()) {
    const descriptorTargets = new Map<
      string,
      { readonly planId: Hex; readonly planHash: Hex; readonly publisher: Address }
    >();
    for (const plan of chainPlans) {
      if (!plan.publisher) {
        continue;
      }
      const planKey = `${plan.planId.toLowerCase()}:${plan.planHash.toLowerCase()}`;
      if (!descriptorTargets.has(planKey)) {
        descriptorTargets.set(planKey, {
          planId: plan.planId,
          planHash: plan.planHash,
          publisher: plan.publisher.toLowerCase() as Address,
        });
      }
    }
    for (const batch of chunkArray([...descriptorTargets.entries()], MAX_QUERY_LIST_ITEMS)) {
      const batchPlanIds = [...new Set(batch.map(([, target]) => target.planId))];
      const batchRegisteredByByPlanKey = new Map<string, string>(
        batch.map(([planKey, target]) => [planKey, target.publisher]),
      );
      descriptorPromises.push(
        context.registry.listLatestZhixuRecords({
          chainId,
          planIds: batchPlanIds,
          registeredByByPlanKey: batchRegisteredByByPlanKey,
          ...(query.region !== undefined ? { region: query.region } : {}),
          ...(query.category !== undefined ? { category: query.category } : {}),
          ...(query.capability !== undefined ? { capability: query.capability } : {}),
          limit: MAX_REGISTRY_BATCH_ROWS,
        }),
      );
    }

    if (attesterBatches.length > 0) {
      const uniquePlanIds = [...new Set(chainPlans.map((plan) => plan.planId))];
      for (const attesterBatch of attesterBatches) {
        const planIdBatchSize = Math.min(
          MAX_QUERY_LIST_ITEMS,
          Math.max(1, Math.floor(MAX_REGISTRY_BATCH_ROWS / Math.max(1, attesterBatch.length))),
        );
        for (const batchPlanIds of chunkArray(uniquePlanIds, planIdBatchSize)) {
          attestationPromises.push(
            context.registry.listZhixuAttestations({
              chainId,
              planIds: batchPlanIds,
              attesterAccounts: attesterBatch,
              ...(query.asOf !== undefined ? { asOf: query.asOf.isoUtc } : {}),
              latestPerPair: true,
              limit: MAX_REGISTRY_BATCH_ROWS,
            }),
          );
        }
      }
    }
  }

  const [descriptorBatches, attestationBatches] = await Promise.all([
    Promise.all(descriptorPromises),
    Promise.all(attestationPromises),
  ]);

  for (const records of descriptorBatches) {
    for (const record of records) {
      const key = descriptorLookupKey(
        record.chainId,
        record.planId,
        record.planHash,
        record.registeredBy,
      );
      const existing = descriptorsByKey.get(key);
      if (!existing || record.version > existing.version) {
        descriptorsByKey.set(key, record);
      }
    }
  }

  const latestByPlanAndAttester = new Map<string, ZhixuAttestationRecord>();
  for (const records of attestationBatches) {
    for (const record of records) {
      if (!attesterSet.has(record.attesterAccount.toLowerCase())) {
        continue;
      }
      if (
        query.asOf !== undefined &&
        !isAttestedAtOrBefore(record.attestedAt, query.asOf.epochMs)
      ) {
        continue;
      }
      const pairKey = `${record.chainId}:${record.planId.toLowerCase()}:${record.planHash.toLowerCase()}:${record.attesterAccount.toLowerCase()}`;
      const existing = latestByPlanAndAttester.get(pairKey);
      if (!existing || record.version > existing.version) {
        latestByPlanAndAttester.set(pairKey, record);
      }
    }
  }

  const groupedAttestations = new Map<string, ZhixuAttestationRecord[]>();
  for (const record of latestByPlanAndAttester.values()) {
    const key = planAttestationKey(record.chainId, record.planId, record.planHash);
    const list = groupedAttestations.get(key);
    if (list) {
      list.push(record);
    } else {
      groupedAttestations.set(key, [record]);
    }
  }
  for (const [key, list] of groupedAttestations.entries()) {
    attestationsByKey.set(key, list);
  }

  return [descriptorsByKey, attestationsByKey];
}

function collectLatestAttestationsForPlan(
  records: readonly ZhixuAttestationRecord[],
  chainId: number,
  planId: Hex,
  planHash: Hex,
  attesterSet: ReadonlySet<string>,
  asOf: ParsedIsoTimestamp | undefined,
): readonly ZhixuAttestationRecord[] {
  const normalizedPlanId = planId.toLowerCase();
  const normalizedPlanHash = planHash.toLowerCase();
  const latestByAttester = new Map<string, ZhixuAttestationRecord>();
  for (const record of records) {
    if (
      record.chainId !== chainId ||
      record.planId.toLowerCase() !== normalizedPlanId ||
      record.planHash.toLowerCase() !== normalizedPlanHash
    ) {
      continue;
    }
    const attesterKey = record.attesterAccount.toLowerCase();
    if (!attesterSet.has(attesterKey)) {
      continue;
    }
    if (asOf !== undefined && !isAttestedAtOrBefore(record.attestedAt, asOf.epochMs)) {
      continue;
    }
    const existing = latestByAttester.get(attesterKey);
    if (!existing || record.version > existing.version) {
      latestByAttester.set(attesterKey, record);
    }
  }
  return [...latestByAttester.values()];
}

function verifyDescriptorAgainstPublisher(
  record: ZhixuRecord | undefined,
  plan: ChainOnChainPlan,
): StoreZhixuDescriptor | undefined {
  if (!record || !plan.publisher) {
    return undefined;
  }
  if (
    record.chainId !== plan.chainId ||
    record.planId.toLowerCase() !== plan.planId.toLowerCase() ||
    record.planHash.toLowerCase() !== plan.planHash.toLowerCase() ||
    record.registeredBy.toLowerCase() !== plan.publisher.toLowerCase()
  ) {
    return undefined;
  }
  const descriptorHash = normalizeOptionalNonZeroBytes32(record.descriptorHash);
  const descriptorUri = trimmedOptional(record.descriptorUri);
  return {
    version: record.version,
    displayName: record.displayName,
    regions: [...record.regions],
    categories: [...record.categories],
    capabilities: [...record.capabilities],
    ...(descriptorUri !== undefined ? { descriptorUri } : {}),
    ...(descriptorHash !== undefined ? { descriptorHash } : {}),
    registeredBy: record.registeredBy.toLowerCase() as Address,
    signature: record.signature.toLowerCase() as Hex,
    createdAt: record.createdAt,
  };
}

function mapZhixuAttestations(
  records: readonly ZhixuAttestationRecord[],
  identityState: ChainIdentityState,
  verifiedDescriptor: StoreZhixuDescriptor | undefined,
): readonly StoreZhixuAttestation[] {
  return [...records]
    .sort(
      (left, right) =>
        left.attesterAccount.toLowerCase().localeCompare(right.attesterAccount.toLowerCase()) ||
        right.version - left.version,
    )
    .map((record): StoreZhixuAttestation => {
      const attestationUid = computeZhixuAttestationUid({
        chainId: record.chainId,
        planId: record.planId,
        planHash: record.planHash,
        descriptorHash: record.descriptorHash,
        attesterAccount: record.attesterAccount,
        version: record.version,
        proofHash: record.proofHash,
      });
      const onChainRevokedAt = getAttestationOnChainRevokedAt(
        identityState,
        record.attesterAccount,
        attestationUid,
      );
      const isOnChainRegistrar = isSupplierRegistrarAuthorized(
        identityState,
        record.attesterAccount,
      );
      const descriptorHash = normalizeOptionalNonZeroBytes32(record.descriptorHash);
      const attesterSid = normalizeOptionalNonZeroBytes32(record.attesterSid);
      return {
        attestationUid,
        version: record.version,
        ...(descriptorHash !== undefined
          ? {
              descriptorHash,
              descriptorMatchesCurrent: Boolean(
                verifiedDescriptor?.descriptorHash &&
                  verifiedDescriptor.descriptorHash.toLowerCase() === descriptorHash.toLowerCase(),
              ),
            }
          : {}),
        ...(attesterSid !== undefined ? { attesterSid } : {}),
        attesterAccount: record.attesterAccount.toLowerCase() as Address,
        isOnChainRegistrar,
        ...(onChainRevokedAt !== undefined ? { onChainRevokedAt: String(onChainRevokedAt) } : {}),
        attesterName: record.attesterName,
        level: record.level,
        status: onChainRevokedAt !== undefined ? "revoked" : record.status,
        attestedAt: record.attestedAt,
        ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
        proofHash: record.proofHash.toLowerCase() as Hex,
        ...(record.proofUri ? { proofUri: record.proofUri } : {}),
        signature: record.signature.toLowerCase() as Hex,
        createdAt: record.createdAt,
      };
    });
}

function buildPlanCatalogEntry(
  plan: ChainOnChainPlan,
  descriptor: StoreZhixuDescriptor | undefined,
  attestations: readonly StoreZhixuAttestation[],
): StorePlanCatalogEntry {
  return {
    ...plan,
    ...(descriptor !== undefined ? { descriptor } : {}),
    attestations,
  };
}

function matchesDescriptorFilter(
  descriptor: StoreZhixuDescriptor | undefined,
  query: ParsedPlansQuery,
): boolean {
  if (!descriptor) {
    return false;
  }
  if (query.region !== undefined && !descriptor.regions.includes(query.region)) {
    return false;
  }
  if (query.category !== undefined && !descriptor.categories.includes(query.category)) {
    return false;
  }
  if (query.capability !== undefined && !descriptor.capabilities.includes(query.capability)) {
    return false;
  }
  return true;
}

function isAttestationActive(
  attestation: StoreZhixuAttestation,
  effectiveNowMs: number,
): boolean {
  if (attestation.status !== "attested") {
    return false;
  }
  if (attestation.expiresAt === undefined) {
    return true;
  }
  const expiresAtMs = Date.parse(attestation.expiresAt);
  return !Number.isNaN(expiresAtMs) && expiresAtMs > effectiveNowMs;
}

function isAttestedAtOrBefore(attestedAt: string, asOfMs: number): boolean {
  const attestedAtMs = Date.parse(attestedAt);
  return !Number.isNaN(attestedAtMs) && attestedAtMs <= asOfMs;
}

function comparePlans(left: ChainOnChainPlan, right: ChainOnChainPlan): number {
  return (
    left.planId.toLowerCase().localeCompare(right.planId.toLowerCase()) ||
    left.stateMachineAddress.toLowerCase().localeCompare(right.stateMachineAddress.toLowerCase()) ||
    left.planHash.toLowerCase().localeCompare(right.planHash.toLowerCase())
  );
}

function parsePlansQuery(
  query: StoreApiRequest["query"],
):
  | { readonly ok: true; readonly query: ParsedPlansQuery }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  const parsedMinBlock = parseMinBlockQuery(query);
  if (!parsedMinBlock.ok) {
    return parsedMinBlock;
  }
  const planIds = parseOptionalBytes32ListQuery(query?.planIds, "planIds");
  if (!planIds.ok) {
    return planIds;
  }
  const publishers = parseOptionalAddressListQuery(query?.publishers, "publishers");
  if (!publishers.ok) {
    return publishers;
  }
  const attesters = parseOptionalAddressListQuery(query?.attesters, "attesters");
  if (!attesters.ok) {
    return attesters;
  }
  const asOf = parseOptionalIsoTimestampQuery(query?.asOf, "asOf");
  if (!asOf.ok) {
    return asOf;
  }

  let attestedOnly: boolean | undefined;
  if (query?.attestedOnly !== undefined) {
    if (query.attestedOnly !== "true" && query.attestedOnly !== "false") {
      return invalidQuery("attestedOnly must be true or false");
    }
    attestedOnly = query.attestedOnly === "true";
  }

  const region = trimmedOptional(query?.region);
  const category = trimmedOptional(query?.category);
  const capability = trimmedOptional(query?.capability);

  return {
    ok: true,
    query: {
      ...(planIds.value !== undefined ? { planIds: new Set(planIds.value) } : {}),
      ...(publishers.value !== undefined ? { publishers: new Set(publishers.value) } : {}),
      ...(region !== undefined ? { region } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(capability !== undefined ? { capability } : {}),
      ...(attesters.value !== undefined ? { attesters: attesters.value } : {}),
      ...(attestedOnly !== undefined ? { attestedOnly } : {}),
      ...(asOf.value !== undefined ? { asOf: asOf.value } : {}),
      ...(parsedMinBlock.minBlock !== undefined ? { minBlock: parsedMinBlock.minBlock } : {}),
    },
  };
}

function parsePlanDetailQuery(
  query: StoreApiRequest["query"],
):
  | { readonly ok: true; readonly query: ParsedPlanDetailQuery }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  const parsedMinBlock = parseMinBlockQuery(query);
  if (!parsedMinBlock.ok) {
    return parsedMinBlock;
  }
  const attesters = parseOptionalAddressListQuery(query?.attesters, "attesters");
  if (!attesters.ok) {
    return attesters;
  }
  const asOf = parseOptionalIsoTimestampQuery(query?.asOf, "asOf");
  if (!asOf.ok) {
    return asOf;
  }
  return {
    ok: true,
    query: {
      ...(attesters.value !== undefined ? { attesters: attesters.value } : {}),
      ...(asOf.value !== undefined ? { asOf: asOf.value } : {}),
      ...(parsedMinBlock.minBlock !== undefined ? { minBlock: parsedMinBlock.minBlock } : {}),
    },
  };
}

function parseOptionalBytes32ListQuery(
  raw: string | undefined,
  field: string,
):
  | { readonly ok: true; readonly value?: readonly Hex[] }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  if (raw === undefined) {
    return { ok: true };
  }
  const parts = raw.split(",").map((part) => part.trim());
  if (
    parts.length === 0 ||
    parts.length > MAX_QUERY_LIST_ITEMS ||
    parts.some((part) => part.length === 0)
  ) {
    return invalidQuery(
      `${field} must contain 1 to ${MAX_QUERY_LIST_ITEMS} comma-separated 32-byte hex values`,
    );
  }
  const unique = new Set<Hex>();
  for (const part of parts) {
    const normalized = parseBytes32(part, field);
    if (!normalized) {
      return invalidQuery(`${field} must contain valid 32-byte hex values`);
    }
    unique.add(normalized);
  }
  return { ok: true, value: [...unique] };
}

function parseOptionalAddressListQuery(
  raw: string | undefined,
  field: string,
):
  | { readonly ok: true; readonly value?: readonly Address[] }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  if (raw === undefined) {
    return { ok: true };
  }
  const parts = raw.split(",").map((part) => part.trim());
  if (
    parts.length === 0 ||
    parts.length > MAX_QUERY_LIST_ITEMS ||
    parts.some((part) => part.length === 0)
  ) {
    return invalidQuery(
      `${field} must contain 1 to ${MAX_QUERY_LIST_ITEMS} comma-separated EVM addresses`,
    );
  }
  const unique = new Set<Address>();
  for (const part of parts) {
    const normalized = parseAddress(part, field);
    if (!normalized) {
      return invalidQuery(`${field} must contain valid EVM addresses`);
    }
    unique.add(normalized);
  }
  return { ok: true, value: [...unique] };
}

function parseOptionalIsoTimestampQuery(
  raw: string | undefined,
  field: string,
):
  | { readonly ok: true; readonly value?: ParsedIsoTimestamp }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  if (raw === undefined) {
    return { ok: true };
  }
  const trimmed = raw.trim();
  const match = ISO_8601_TIMESTAMP_PATTERN.exec(trimmed);
  if (!match) {
    return invalidQuery(`${field} must be a valid ISO-8601 timestamp`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const timezone = match[8];
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return invalidQuery(`${field} must be a valid ISO-8601 timestamp`);
  }
  const calendarDate = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    Number.isNaN(calendarDate.getTime()) ||
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    return invalidQuery(`${field} must be a valid ISO-8601 timestamp`);
  }
  const epochMs = Date.parse(trimmed);
  if (Number.isNaN(epochMs)) {
    return invalidQuery(`${field} must be a valid ISO-8601 timestamp`);
  }
  const isoUtc = timezone === "Z" ? trimmed : new Date(epochMs).toISOString();
  return { ok: true, value: { isoUtc, epochMs } };
}

function parseAddress(value: string, field: string): Address | undefined {
  try {
    return normalizeAddress(value, field);
  } catch (error) {
    if (error instanceof ConfigError) {
      return undefined;
    }
    throw error;
  }
}

function descriptorLookupKey(
  chainId: number,
  planId: string,
  planHash: string,
  registeredBy: string,
): string {
  return `${chainId}:${planId.toLowerCase()}:${planHash.toLowerCase()}:${registeredBy.toLowerCase()}`;
}

function planAttestationKey(chainId: number, planId: string, planHash: string): string {
  return `${chainId}:${planId.toLowerCase()}:${planHash.toLowerCase()}`;
}
