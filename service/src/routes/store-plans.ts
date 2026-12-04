// Store plan catalog and visibility-policy routes (/store/plans,
// /store/plans/:planId, /store/plans/:planId/visibility-policy,
// POST /store/visibility-policies): reads on-chain plans and attestation
// revocations strictly via narrow ChainReadClient queries, enriches with
// PostgresZhixuRegistryStore descriptors and KYZ attestations, and allows
// permissionless publisher-signed visibility-policy mirroring verified against
// finalized on-chain plan state. Store wire DTOs are single-sourced in
// @zhixu-store/contract.

import type { ChainOnChainPlan } from "@uvp-eth/chain-read-contract";
import type { Address, Hex } from "@uvp-eth/service-runtime";
import type { ChainReadFreshnessOptions } from "@uvp-eth/uvp-client/chain-read";
import {
  computeZhixuAttestationUid,
  type StoreAdminVisibilityPolicyRecord,
  type StorePlanCatalogEntry,
  type StorePlanResponse,
  type StorePlansResponse,
  type StoreVisibilityPolicyResponse,
  type StoreVisibilityPolicyWriteResponse,
  type StoreZhixuAttestation,
  type StoreZhixuDescriptor,
} from "@zhixu-store/contract";
import {
  REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS,
  REGISTRY_MAX_QUERY_LIMIT,
  validateVisibilityPolicyRecordInput,
  type SignedVisibilityPolicyRecordInput,
  type ValidatedVisibilityPolicyRecordInput,
  type VisibilityPolicyRecord,
  type ZhixuAttestationRecord,
  type ZhixuRecord,
} from "@zhixu-store/registry";
import {
  DEFAULT_BATCH_CONCURRENCY,
  MAX_QUERY_LIST_ITEMS,
  attestationRevocationKey,
  chunkArray,
  decodePathParameter,
  invalidQuery,
  lookupAttestationRevocations,
  mapRegistryWriteError,
  mapWithConcurrency,
  normalizeOptionalNonZeroBytes32,
  parseBytes32,
  parseMinBlockQuery,
  parseOptionalAddressListQuery,
  parseOptionalBytes32ListQuery,
  queryBatchesWithBisect,
  readMetaHeaders,
  trimmedOptional,
  type AttestationRevocationLookupTarget,
  type StoreApiRequest,
  type StoreApiResponse,
  type StoreRouteContext,
  type StoreRouteModule,
} from "../route-context.js";

const PLANS_PATH = "/store/plans";
const PLAN_VISIBILITY_POLICY_PATH = /^\/store\/plans\/([^/]+)\/visibility-policy$/;
const PLAN_PATH = /^\/store\/plans\/([^/]+)$/;
const VISIBILITY_POLICIES_PATH = "/store/visibility-policies";

const MAX_UNFILTERED_ATTESTATION_PLAN_BATCH = 100;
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

interface PreparedZhixuAttestation {
  readonly record: ZhixuAttestationRecord;
  readonly attestationUid: Hex;
}

export function createStorePlansRouteModule(): StoreRouteModule {
  return {
    async handle(request, context) {
      if (!request.pathname.startsWith("/store/")) {
        return undefined;
      }

      if (request.pathname === VISIBILITY_POLICIES_PATH) {
        if (request.method !== "POST") {
          return {
            status: 405,
            headers: { allow: "POST, OPTIONS" },
            body: {
              error: "method_not_allowed",
              message: "only POST is supported on /store/visibility-policies",
            },
          };
        }
        return registerPublicVisibilityPolicyWrite(request, context);
      }

      if (request.method !== "GET") {
        return undefined;
      }

      if (request.pathname === PLANS_PATH) {
        return listPlansRead(request, context);
      }

      const visibilityPolicyMatch = PLAN_VISIBILITY_POLICY_PATH.exec(request.pathname);
      if (visibilityPolicyMatch) {
        return getPlanVisibilityPolicyRead(
          request,
          context,
          decodePathParameter(visibilityPolicyMatch[1] ?? ""),
        );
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

  const onChainPlans = await context.chainReadClient.listPlans({
    ...(query.planIds !== undefined ? { planIds: [...query.planIds] } : {}),
    ...(query.publishers !== undefined ? { publishers: [...query.publishers] } : {}),
    ...(freshness ?? {}),
  });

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
    };
    return { status: 200, body: response };
  }

  const [descriptorsByKey, attestationsByKey] = await loadPlanRegistryEnrichment(
    context,
    candidates,
    query.attesters,
    query,
  );

  const hasDescriptorFilter = Boolean(query.region || query.category || query.capability);
  const selectedEntries: Array<{
    readonly plan: ChainOnChainPlan;
    readonly verifiedDescriptor: StoreZhixuDescriptor | undefined;
    readonly preparedAttestations: readonly PreparedZhixuAttestation[];
  }> = [];
  const revocationTargets: AttestationRevocationLookupTarget[] = [];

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
    const preparedAttestations = prepareZhixuAttestations(rawAttestations);
    for (const item of preparedAttestations) {
      revocationTargets.push({
        revoker: item.record.attesterAccount.toLowerCase() as Address,
        uid: item.attestationUid,
      });
    }
    selectedEntries.push({
      plan,
      verifiedDescriptor,
      preparedAttestations,
    });
  }

  const revocationsResult = await lookupAttestationRevocations(
    context.chainReadClient,
    revocationTargets,
    freshness,
  );

  const effectiveNowMs = query.asOf ? query.asOf.epochMs : context.now().getTime();
  const plans: StorePlanCatalogEntry[] = [];
  for (const entry of selectedEntries) {
    const attestations = mapZhixuAttestations(
      entry.preparedAttestations,
      revocationsResult.revokedAtByKey,
      entry.verifiedDescriptor,
    );
    if (
      query.attestedOnly === true &&
      !attestations.some((attestation) => isAttestationActive(attestation, effectiveNowMs))
    ) {
      continue;
    }

    plans.push(buildPlanCatalogEntry(entry.plan, entry.verifiedDescriptor, attestations));
  }

  const meta = revocationsResult.meta;
  const headers = readMetaHeaders(meta);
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

  const found = await context.chainReadClient.getPlan(planId, freshness);
  if (!found) {
    return {
      status: 404,
      body: { error: "chain_plan_not_found" },
    };
  }

  const [rawDescriptor, rawAttestations] = await Promise.all([
    found.publisher
      ? context.registry.getLatestZhixuRecord({
          chainId: found.chainId,
          planId: found.planId,
          planHash: found.planHash,
          registeredBy: found.publisher.toLowerCase(),
        })
      : Promise.resolve(undefined),
    loadSinglePlanAttestations(context, found, query.attesters, query.asOf),
  ]);

  const verifiedDescriptor = verifyDescriptorAgainstPublisher(rawDescriptor, found);
  const preparedAttestations = prepareZhixuAttestations(rawAttestations);
  const revocationsResult = await lookupAttestationRevocations(
    context.chainReadClient,
    preparedAttestations.map((item) => ({
      revoker: item.record.attesterAccount.toLowerCase() as Address,
      uid: item.attestationUid,
    })),
    freshness,
  );
  const attestations = mapZhixuAttestations(
    preparedAttestations,
    revocationsResult.revokedAtByKey,
    verifiedDescriptor,
  );
  const plan = buildPlanCatalogEntry(found, verifiedDescriptor, attestations);
  const meta = revocationsResult.meta;
  const headers = readMetaHeaders(meta);
  const response: StorePlanResponse = {
    plan,
    ...(meta ? { meta } : {}),
  };
  return { status: 200, ...(headers ? { headers } : {}), body: response };
}

async function getPlanVisibilityPolicyRead(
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
  const parsedMinBlock = parseMinBlockQuery(request.query);
  if (!parsedMinBlock.ok) {
    return parsedMinBlock.response;
  }
  const freshness: ChainReadFreshnessOptions | undefined =
    parsedMinBlock.minBlock !== undefined ? { minBlock: parsedMinBlock.minBlock } : undefined;

  const found = await context.chainReadClient.getPlan(planId, freshness);
  if (!found) {
    return {
      status: 404,
      body: { error: "chain_plan_not_found" },
    };
  }
  if (!found.publisher) {
    return {
      status: 404,
      body: { error: "visibility_policy_not_found" },
    };
  }

  const policy = await context.registry.getLatestVisibilityPolicy({
    chainId: found.chainId,
    planId: found.planId,
    planHash: found.planHash,
    registeredBy: found.publisher.toLowerCase(),
  });
  if (!policy) {
    return {
      status: 404,
      body: { error: "visibility_policy_not_found" },
    };
  }

  const response: StoreVisibilityPolicyResponse = {
    policy: mapVisibilityPolicyRecord(policy),
  };
  return { status: 200, body: response };
}

async function registerPublicVisibilityPolicyWrite(
  request: StoreApiRequest,
  context: StoreRouteContext,
): Promise<StoreApiResponse> {
  const parsedMinBlock = parseMinBlockQuery(request.query);
  if (!parsedMinBlock.ok) {
    return parsedMinBlock.response;
  }
  const freshness: ChainReadFreshnessOptions | undefined =
    parsedMinBlock.minBlock !== undefined ? { minBlock: parsedMinBlock.minBlock } : undefined;

  if (
    request.body === null ||
    typeof request.body !== "object" ||
    Array.isArray(request.body)
  ) {
    return {
      status: 400,
      body: {
        error: "invalid_request_body",
        message: "request body must be a JSON object",
      },
    };
  }

  let validated: ValidatedVisibilityPolicyRecordInput;
  try {
    validated = validateVisibilityPolicyRecordInput(
      request.body as SignedVisibilityPolicyRecordInput,
    );
  } catch (error) {
    return mapRegistryWriteError(error);
  }

  const onChainPlan = await context.chainReadClient.getPlan(validated.planId, freshness);
  if (!onChainPlan || !onChainPlan.finalizedAt) {
    return {
      status: 404,
      body: {
        error: "chain_plan_not_found",
        message: onChainPlan
          ? "on-chain plan is not finalized"
          : "finalized on-chain plan was not found",
      },
    };
  }
  if (onChainPlan.chainId !== validated.chainId) {
    return {
      status: 400,
      body: {
        error: "visibility_policy_chain_id_mismatch",
        message: "visibility policy chainId does not match on-chain plan chainId",
      },
    };
  }
  if (onChainPlan.planHash.toLowerCase() !== validated.planHash) {
    return {
      status: 409,
      body: {
        error: "visibility_policy_plan_hash_mismatch",
        message: "visibility policy planHash does not match on-chain plan planHash",
      },
    };
  }
  if (!onChainPlan.publisher || onChainPlan.publisher.toLowerCase() !== validated.registeredBy) {
    return {
      status: 403,
      body: {
        error: "visibility_policy_publisher_mismatch",
        message: "visibility policy registeredBy does not match on-chain plan publisher",
      },
    };
  }

  try {
    const record = await context.registry.registerVisibilityPolicy(validated, {
      requireMonotonicVersion: true,
      maxVersionsPerKey: REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS,
    });
    const response: StoreVisibilityPolicyWriteResponse = {
      record: mapVisibilityPolicyRecord(record),
    };
    return {
      status: 201,
      body: response,
    };
  } catch (error) {
    return mapRegistryWriteError(error);
  }
}

async function loadSinglePlanAttestations(
  context: StoreRouteContext,
  plan: ChainOnChainPlan,
  queryAttesters: readonly Address[] | undefined,
  asOf: ParsedIsoTimestamp | undefined,
): Promise<readonly ZhixuAttestationRecord[]> {
  const attestationBatchRowLimit =
    context.maxUnfilteredAttestationBatchRows ?? REGISTRY_MAX_QUERY_LIMIT;
  if (queryAttesters === undefined) {
    const records = await queryBatchesWithBisect({
      entityKind: "plan",
      ids: [plan.planId.toLowerCase() as Hex],
      initialBatchSize: 1,
      rowLimit: attestationBatchRowLimit,
      fetchBatch: (_batchPlanIds, limit) =>
        context.registry.listZhixuAttestations({
          chainId: plan.chainId,
          planId: plan.planId,
          planHash: plan.planHash,
          ...(asOf !== undefined ? { asOf: asOf.isoUtc } : {}),
          latestPerPair: true,
          limit,
        }),
    });
    return collectLatestAttestationsForPlan(
      records,
      plan.chainId,
      plan.planId,
      plan.planHash,
      undefined,
      asOf,
    );
  }
  if (queryAttesters.length === 0) {
    return [];
  }
  const attesterSet = new Set(queryAttesters.map((account) => account.toLowerCase()));
  const attesterBatches = chunkArray(queryAttesters, MAX_QUERY_LIST_ITEMS);
  const batches = await mapWithConcurrency(
    attesterBatches,
    DEFAULT_BATCH_CONCURRENCY,
    (attesterBatch) =>
      context.registry.listZhixuAttestations({
        chainId: plan.chainId,
        planId: plan.planId,
        planHash: plan.planHash,
        attesterAccounts: attesterBatch,
        ...(asOf !== undefined ? { asOf: asOf.isoUtc } : {}),
        latestPerPair: true,
        limit: REGISTRY_MAX_QUERY_LIMIT,
      }),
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
  queryAttesters: readonly Address[] | undefined,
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

  const attestationBatchRowLimit =
    context.maxUnfilteredAttestationBatchRows ?? REGISTRY_MAX_QUERY_LIMIT;
  const plansByChainId = new Map<number, ChainOnChainPlan[]>();
  for (const plan of plans) {
    const bucket = plansByChainId.get(plan.chainId);
    if (bucket) {
      bucket.push(plan);
    } else {
      plansByChainId.set(plan.chainId, [plan]);
    }
  }

  const attesterSet =
    queryAttesters !== undefined
      ? new Set(queryAttesters.map((account) => account.toLowerCase()))
      : undefined;
  const attesterBatches =
    queryAttesters !== undefined && queryAttesters.length > 0
      ? chunkArray(queryAttesters, MAX_QUERY_LIST_ITEMS)
      : undefined;

  const descriptorTasks: Array<() => Promise<readonly ZhixuRecord[]>> = [];
  const unfilteredChainAttestationTasks: Array<() => Promise<readonly ZhixuAttestationRecord[]>> =
    [];
  const filteredAttestationTasks: Array<() => Promise<readonly ZhixuAttestationRecord[]>> = [];

  for (const [chainId, chainPlans] of plansByChainId.entries()) {
    const descriptorTargets = new Map<
      string,
      { readonly planId: Hex; readonly planHash: Hex; readonly publisher: Address }
    >();
    const planHashesByPlanId = new Map<Hex, Set<Hex>>();
    for (const plan of chainPlans) {
      const normalizedPlanId = plan.planId.toLowerCase() as Hex;
      const normalizedPlanHash = plan.planHash.toLowerCase() as Hex;
      const hashes = planHashesByPlanId.get(normalizedPlanId);
      if (hashes) {
        hashes.add(normalizedPlanHash);
      } else {
        planHashesByPlanId.set(normalizedPlanId, new Set([normalizedPlanHash]));
      }
      if (!plan.publisher) {
        continue;
      }
      const planKey = `${normalizedPlanId}:${normalizedPlanHash}`;
      if (!descriptorTargets.has(planKey)) {
        descriptorTargets.set(planKey, {
          planId: normalizedPlanId,
          planHash: normalizedPlanHash,
          publisher: plan.publisher.toLowerCase() as Address,
        });
      }
    }
    for (const batch of chunkArray([...descriptorTargets.entries()], MAX_QUERY_LIST_ITEMS)) {
      const batchPlanIds = [...new Set(batch.map(([, target]) => target.planId))];
      const batchRegisteredByByPlanKey = new Map<string, string>(
        batch.map(([planKey, target]) => [planKey, target.publisher]),
      );
      descriptorTasks.push(() =>
        context.registry.listLatestZhixuRecords({
          chainId,
          planIds: batchPlanIds,
          registeredByByPlanKey: batchRegisteredByByPlanKey,
          ...(query.region !== undefined ? { region: query.region } : {}),
          ...(query.category !== undefined ? { category: query.category } : {}),
          ...(query.capability !== undefined ? { capability: query.capability } : {}),
          limit: REGISTRY_MAX_QUERY_LIMIT,
        }),
      );
    }

    const uniquePlanIds = [...planHashesByPlanId.keys()];
    if (queryAttesters === undefined) {
      unfilteredChainAttestationTasks.push(() =>
        queryBatchesWithBisect({
          entityKind: "plan",
          ids: uniquePlanIds,
          initialBatchSize: MAX_UNFILTERED_ATTESTATION_PLAN_BATCH,
          rowLimit: attestationBatchRowLimit,
          concurrency: DEFAULT_BATCH_CONCURRENCY,
          fetchBatch: (batchPlanIds, limit) => {
            if (batchPlanIds.length === 1) {
              const onlyPlanId = batchPlanIds[0]!;
              const hashes = planHashesByPlanId.get(onlyPlanId);
              const onlyPlanHash = hashes && hashes.size === 1 ? [...hashes][0] : undefined;
              return context.registry.listZhixuAttestations({
                chainId,
                planId: onlyPlanId,
                ...(onlyPlanHash !== undefined ? { planHash: onlyPlanHash } : {}),
                ...(query.asOf !== undefined ? { asOf: query.asOf.isoUtc } : {}),
                latestPerPair: true,
                limit,
              });
            }
            return context.registry.listZhixuAttestations({
              chainId,
              planIds: batchPlanIds,
              ...(query.asOf !== undefined ? { asOf: query.asOf.isoUtc } : {}),
              latestPerPair: true,
              limit,
            });
          },
        }),
      );
    } else if (attesterBatches !== undefined) {
      for (const attesterBatch of attesterBatches) {
        const planIdBatchSize = Math.min(
          MAX_QUERY_LIST_ITEMS,
          Math.max(1, Math.floor(REGISTRY_MAX_QUERY_LIMIT / Math.max(1, attesterBatch.length))),
        );
        for (const batchPlanIds of chunkArray(uniquePlanIds, planIdBatchSize)) {
          filteredAttestationTasks.push(() =>
            context.registry.listZhixuAttestations({
              chainId,
              planIds: batchPlanIds,
              attesterAccounts: attesterBatch,
              ...(query.asOf !== undefined ? { asOf: query.asOf.isoUtc } : {}),
              latestPerPair: true,
              limit: REGISTRY_MAX_QUERY_LIMIT,
            }),
          );
        }
      }
    }
  }

  const [descriptorBatches, attestationBatches] = await Promise.all([
    mapWithConcurrency(descriptorTasks, DEFAULT_BATCH_CONCURRENCY, (task) => task()),
    queryAttesters === undefined
      ? mapWithConcurrency(unfilteredChainAttestationTasks, 1, (task) => task())
      : mapWithConcurrency(filteredAttestationTasks, DEFAULT_BATCH_CONCURRENCY, (task) => task()),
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
      if (attesterSet !== undefined && !attesterSet.has(record.attesterAccount.toLowerCase())) {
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
  attesterSet: ReadonlySet<string> | undefined,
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
    if (attesterSet !== undefined && !attesterSet.has(attesterKey)) {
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

function prepareZhixuAttestations(
  records: readonly ZhixuAttestationRecord[],
): readonly PreparedZhixuAttestation[] {
  return [...records]
    .sort(
      (left, right) =>
        left.attesterAccount.toLowerCase().localeCompare(right.attesterAccount.toLowerCase()) ||
        right.version - left.version,
    )
    .map((record) => ({
      record,
      attestationUid: computeZhixuAttestationUid({
        chainId: record.chainId,
        planId: record.planId,
        planHash: record.planHash,
        descriptorHash: record.descriptorHash,
        attesterAccount: record.attesterAccount,
        version: record.version,
        proofHash: record.proofHash,
      }),
    }));
}

function mapZhixuAttestations(
  prepared: readonly PreparedZhixuAttestation[],
  revokedAtByKey: ReadonlyMap<string, number>,
  verifiedDescriptor: StoreZhixuDescriptor | undefined,
): readonly StoreZhixuAttestation[] {
  return prepared.map(({ record, attestationUid }): StoreZhixuAttestation => {
    const onChainRevokedAt = revokedAtByKey.get(
      attestationRevocationKey(record.attesterAccount, attestationUid),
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

function mapVisibilityPolicyRecord(
  record: VisibilityPolicyRecord,
): StoreAdminVisibilityPolicyRecord {
  return {
    chainId: record.chainId,
    planId: record.planId.toLowerCase() as Hex,
    planHash: record.planHash.toLowerCase() as Hex,
    version: record.version,
    rules: record.rules,
    rulesJson: record.rulesJson,
    registeredBy: record.registeredBy.toLowerCase() as Address,
    signature: record.signature.toLowerCase() as Hex,
    createdAt: record.createdAt,
  };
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
