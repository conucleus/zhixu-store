// Store plan catalog and visibility-policy routes (/store/plans,
// /store/plans/:planId, /store/plans/:planId/visibility-policy,
// POST /store/visibility-policies): reads on-chain plans and attestation
// revocations strictly via narrow ChainReadClient queries, enriches with
// PostgresZhixuRegistryStore descriptors and KYZ attestations, and allows
// permissionless publisher-signed visibility-policy mirroring verified against
// finalized on-chain plan state. Store wire DTOs are single-sourced in
// @uvp-eth/store-spec.

import type { ChainOnChainPlan, ChainReadMeta } from "@uvp-eth/chain-read-contract";
import {
  decodePathParameter,
  invalidQuery,
  parseBytes32,
  parseBytes32PathParam,
  trimmedOptional,
  type Address,
  type Hex,
} from "@uvp-eth/service-runtime";
import {
  ChainReadError,
  type ChainReadFreshnessOptions,
} from "@uvp-eth/uvp-client/chain-read";
import {
  computeZhixuAttestationUid,
  parseIsoTimestamp,
  type ParsedIsoTimestamp,
  type StorePlanCatalogEntry,
  type StorePlanResponse,
  type StorePlansResponse,
  type StoreVisibilityPolicyMirrorResponse,
  type StoreVisibilityPolicyResponse,
  type StoreZhixuAttestation,
  type StoreZhixuDescriptor,
} from "@uvp-eth/store-spec";
import {
  REGISTRY_DEFAULT_MAX_VISIBILITY_POLICY_VERSIONS,
  REGISTRY_DEFAULT_QUERY_LIMIT,
  REGISTRY_MAX_QUERY_LIMIT,
  validateVisibilityPolicyRecordInput,
  type SignedVisibilityPolicyRecordInput,
  type ValidatedVisibilityPolicyRecordInput,
  type ZhixuAttestationRecord,
  type ZhixuRecord,
} from "@zhixu-store/registry";
import {
  DEFAULT_BATCH_CONCURRENCY,
  MAX_QUERY_LIST_ITEMS,
  attestationRevocationKey,
  buildPagedResponseHeaders,
  chunkArray,
  computeFilteredBatchSize,
  lookupAttestationRevocations,
  mapRegistryWriteError,
  mapWithConcurrency,
  matchesCatalogTags,
  methodNotAllowedPost,
  normalizeOptionalNonZeroBytes32,
  parseMinBlockQuery,
  parseOptionalAddressListQuery,
  parseOptionalBytes32ListQuery,
  parseOptionalQueryLimit,
  queryBatchesWithBisect,
  readMetaHeaders,
  requireJsonObjectBody,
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
const MAX_CHAIN_PLAN_PAGES = 100;
const MAX_ADDRESS = "0xffffffffffffffffffffffffffffffffffffffff" as Address;
const MAX_BYTES32 =
  "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" as Hex;

interface ParsedPlanDetailQuery {
  readonly attesters?: readonly Address[];
  readonly asOf?: ParsedIsoTimestamp;
  readonly freshness?: ChainReadFreshnessOptions;
}

interface ParsedPlansQuery extends ParsedPlanDetailQuery {
  readonly planIds?: ReadonlySet<string>;
  readonly publishers?: ReadonlySet<string>;
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly attestedOnly?: boolean;
  readonly limit?: number;
  readonly cursor?: Hex;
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
          return methodNotAllowedPost(VISIBILITY_POLICIES_PATH);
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
  const freshness = query.freshness;

  const limit = query.limit ?? REGISTRY_DEFAULT_QUERY_LIMIT;
  const hasDescriptorFilter = Boolean(query.region || query.category || query.capability);
  const hasPostFilter = hasDescriptorFilter || query.attestedOnly === true;
  const effectiveNowMs = query.asOf ? query.asOf.epochMs : context.now().getTime();
  const windowSize = hasPostFilter
    ? Math.min(Math.max(limit + 1, MAX_QUERY_LIST_ITEMS), REGISTRY_MAX_QUERY_LIMIT)
    : limit + 1;

  let meta: ChainReadMeta | undefined;
  let chainCursor: string | undefined =
    query.cursor !== undefined ? encodeChainPlansCursorAfterPlanId(query.cursor) : undefined;
  let chainPages = 0;
  const seenCursors = new Set<string>(chainCursor !== undefined ? [chainCursor] : []);
  const seenPlanKeys = new Set<string>();
  const matchedPlans: StorePlanCatalogEntry[] = [];

  for (;;) {
    chainPages += 1;
    if (chainPages > MAX_CHAIN_PLAN_PAGES) {
      throw new ChainReadError(
        "invalid_response",
        `chain plans pagination exceeded ${MAX_CHAIN_PLAN_PAGES} pages`,
        { retryable: false },
      );
    }
    const page = await context.chainReadClient.listPlansPage({
      ...(query.planIds !== undefined ? { planIds: [...query.planIds] } : {}),
      ...(query.publishers !== undefined ? { publishers: [...query.publishers] } : {}),
      ...(chainCursor !== undefined ? { cursor: chainCursor } : {}),
      limit: REGISTRY_MAX_QUERY_LIMIT,
      ...(freshness ?? {}),
    });
    meta = meta ?? page.meta;

    const pageCandidates: ChainOnChainPlan[] = [];
    for (const plan of page.plans) {
      const normalizedPlanId = plan.planId.toLowerCase();
      const dedupeKey = `${plan.chainId}:${normalizedPlanId}:${plan.planHash.toLowerCase()}`;
      if (seenPlanKeys.has(dedupeKey)) {
        continue;
      }
      seenPlanKeys.add(dedupeKey);
      if (query.cursor !== undefined && normalizedPlanId <= query.cursor) {
        continue;
      }
      if (query.planIds !== undefined && !query.planIds.has(normalizedPlanId)) {
        continue;
      }
      if (query.publishers !== undefined) {
        if (!plan.publisher || !query.publishers.has(plan.publisher.toLowerCase())) {
          continue;
        }
      }
      pageCandidates.push(plan);
    }
    pageCandidates.sort(comparePlans);

    for (
      let offset = 0;
      offset < pageCandidates.length && matchedPlans.length <= limit;
      offset += windowSize
    ) {
      const batchCandidates = pageCandidates.slice(offset, offset + windowSize);
      const [descriptorsByKey, attestationsByKey] = await loadPlanRegistryEnrichment(
        context,
        batchCandidates,
        query.attesters,
        query,
      );

      const selectedEntries: Array<{
        readonly plan: ChainOnChainPlan;
        readonly verifiedDescriptor: StoreZhixuDescriptor | undefined;
        readonly preparedAttestations: readonly PreparedZhixuAttestation[];
      }> = [];
      const revocationTargets: AttestationRevocationLookupTarget[] = [];

      for (const plan of batchCandidates) {
        const rawDescriptor = plan.publisher
          ? descriptorsByKey.get(
              descriptorLookupKey(plan.chainId, plan.planId, plan.planHash, plan.publisher),
            )
          : undefined;
        const verifiedDescriptor = verifyDescriptorAgainstPublisher(rawDescriptor, plan);
        if (hasDescriptorFilter && !matchesCatalogTags(verifiedDescriptor, query)) {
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
      if (revocationsResult.meta && !meta) {
        meta = revocationsResult.meta;
      }

      for (const entry of selectedEntries) {
        const attestations = mapZhixuAttestations(
          entry.preparedAttestations,
          revocationsResult.revokedAtByKey,
          entry.verifiedDescriptor,
          query.asOf,
        );
        if (
          query.attestedOnly === true &&
          !attestations.some((attestation) => isAttestationActive(attestation, effectiveNowMs))
        ) {
          continue;
        }

        matchedPlans.push({
          ...entry.plan,
          ...(entry.verifiedDescriptor !== undefined
            ? { descriptor: entry.verifiedDescriptor }
            : {}),
          attestations,
        });
        if (matchedPlans.length > limit) {
          break;
        }
      }
    }

    if (matchedPlans.length > limit) {
      break;
    }

    const nextCursor = page.nextCursor;
    if (nextCursor === undefined) {
      break;
    }
    if (seenCursors.has(nextCursor)) {
      throw new ChainReadError(
        "invalid_response",
        "chain plans pagination returned a repeated nextCursor",
        { retryable: false },
      );
    }
    seenCursors.add(nextCursor);
    chainCursor = nextCursor;
  }

  const hasMore = matchedPlans.length > limit;
  const plans = hasMore ? matchedPlans.slice(0, limit) : matchedPlans;
  const nextCursor =
    hasMore && plans.length > 0 ? (plans[plans.length - 1]!.planId.toLowerCase() as Hex) : undefined;
  const pagination = {
    hasMore,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
  const headers = buildPagedResponseHeaders(meta, pagination);
  const response: StorePlansResponse = {
    plans,
    hasMore,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    ...(meta ? { meta } : {}),
  };
  return { status: 200, ...(headers ? { headers } : {}), body: response };
}

async function getPlanRead(
  request: StoreApiRequest,
  context: StoreRouteContext,
  rawPlanId: string,
): Promise<StoreApiResponse> {
  const parsedPlanId = parseBytes32PathParam(rawPlanId, "planId", "invalid_plan_id");
  if (!parsedPlanId.ok) {
    return parsedPlanId.response;
  }
  const parsed = parsePlanDetailQuery(request.query);
  if (!parsed.ok) {
    return parsed.response;
  }
  const query = parsed.query;
  const freshness = query.freshness;

  const found = await context.chainReadClient.getPlan(parsedPlanId.value, freshness);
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
    query.asOf,
  );
  const plan: StorePlanCatalogEntry = {
    ...found,
    ...(verifiedDescriptor !== undefined ? { descriptor: verifiedDescriptor } : {}),
    attestations,
  };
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
  const parsedPlanId = parseBytes32PathParam(rawPlanId, "planId", "invalid_plan_id");
  if (!parsedPlanId.ok) {
    return parsedPlanId.response;
  }
  const parsedMinBlock = parseMinBlockQuery(request.query);
  if (!parsedMinBlock.ok) {
    return parsedMinBlock.response;
  }

  const found = await context.chainReadClient.getPlan(parsedPlanId.value, parsedMinBlock.freshness);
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

  const response: StoreVisibilityPolicyResponse = { policy };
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

  const bodyCheck = requireJsonObjectBody(request.body);
  if (!bodyCheck.ok) {
    return bodyCheck.response;
  }

  let validated: ValidatedVisibilityPolicyRecordInput;
  try {
    validated = validateVisibilityPolicyRecordInput(
      bodyCheck.body as unknown as SignedVisibilityPolicyRecordInput,
    );
  } catch (error) {
    return mapRegistryWriteError(error);
  }

  const onChainPlan = await context.chainReadClient.getPlan(
    validated.planId,
    parsedMinBlock.freshness,
  );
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
    const response: StoreVisibilityPolicyMirrorResponse = { record };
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
  if (queryAttesters !== undefined) {
    return context.registry.listZhixuAttestations({
      chainId: plan.chainId,
      planId: plan.planId,
      planHash: plan.planHash,
      attesterAccounts: queryAttesters,
      ...(asOf !== undefined ? { asOf: asOf.isoUtc } : {}),
      latestPerPair: true,
      limit: REGISTRY_MAX_QUERY_LIMIT,
    });
  }
  return queryBatchesWithBisect({
    entityKind: "plan",
    ids: [plan.planId.toLowerCase() as Hex],
    initialBatchSize: 1,
    rowLimit: REGISTRY_MAX_QUERY_LIMIT,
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
  const attestationsByKey = new Map<string, ZhixuAttestationRecord[]>();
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

  const attesterBatches =
    queryAttesters !== undefined ? chunkArray(queryAttesters, MAX_QUERY_LIST_ITEMS) : undefined;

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
    if (attesterBatches === undefined) {
      unfilteredChainAttestationTasks.push(() =>
        queryBatchesWithBisect({
          entityKind: "plan",
          ids: uniquePlanIds,
          initialBatchSize: MAX_UNFILTERED_ATTESTATION_PLAN_BATCH,
          rowLimit: REGISTRY_MAX_QUERY_LIMIT,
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
    } else {
      for (const attesterBatch of attesterBatches) {
        const planIdBatchSize = computeFilteredBatchSize(attesterBatch.length);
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
    attesterBatches === undefined
      ? mapWithConcurrency(unfilteredChainAttestationTasks, 1, (task) => task())
      : mapWithConcurrency(filteredAttestationTasks, DEFAULT_BATCH_CONCURRENCY, (task) => task()),
  ]);

  for (const records of descriptorBatches) {
    for (const record of records) {
      descriptorsByKey.set(
        descriptorLookupKey(record.chainId, record.planId, record.planHash, record.registeredBy),
        record,
      );
    }
  }

  for (const records of attestationBatches) {
    for (const record of records) {
      const key = planAttestationKey(record.chainId, record.planId, record.planHash);
      const list = attestationsByKey.get(key);
      if (list) {
        list.push(record);
      } else {
        attestationsByKey.set(key, [record]);
      }
    }
  }

  return [descriptorsByKey, attestationsByKey];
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
  asOf?: ParsedIsoTimestamp,
): readonly StoreZhixuAttestation[] {
  return prepared.map(({ record, attestationUid }): StoreZhixuAttestation => {
    const onChainRevokedAt = revokedAtByKey.get(
      attestationRevocationKey(record.attesterAccount, attestationUid),
    );
    const revokedAtEffectiveTime =
      onChainRevokedAt !== undefined &&
      (asOf === undefined || onChainRevokedAt <= asOf.epochSeconds);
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
      ...(revokedAtEffectiveTime ? { onChainRevokedAt: String(onChainRevokedAt) } : {}),
      attesterName: record.attesterName,
      level: record.level,
      status: revokedAtEffectiveTime ? "revoked" : record.status,
      attestedAt: record.attestedAt,
      ...(record.expiresAt ? { expiresAt: record.expiresAt } : {}),
      proofHash: record.proofHash.toLowerCase() as Hex,
      ...(record.proofUri ? { proofUri: record.proofUri } : {}),
      signature: record.signature.toLowerCase() as Hex,
      createdAt: record.createdAt,
    };
  });
}

function isAttestationActive(
  attestation: StoreZhixuAttestation,
  effectiveNowMs: number,
): boolean {
  if (attestation.status !== "attested") {
    return false;
  }
  const attestedAtMs = Date.parse(attestation.attestedAt);
  if (Number.isNaN(attestedAtMs) || attestedAtMs > effectiveNowMs) {
    return false;
  }
  if (attestation.expiresAt === undefined) {
    return true;
  }
  const expiresAtMs = Date.parse(attestation.expiresAt);
  return !Number.isNaN(expiresAtMs) && expiresAtMs > effectiveNowMs;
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
  const detail = parsePlanDetailQuery(query);
  if (!detail.ok) {
    return detail;
  }
  const planIds = parseOptionalBytes32ListQuery(query?.planIds, "planIds");
  if (!planIds.ok) {
    return planIds;
  }
  const publishers = parseOptionalAddressListQuery(query?.publishers, "publishers");
  if (!publishers.ok) {
    return publishers;
  }

  let attestedOnly: boolean | undefined;
  if (query?.attestedOnly !== undefined) {
    if (query.attestedOnly !== "true" && query.attestedOnly !== "false") {
      return invalidQuery("attestedOnly must be true or false");
    }
    attestedOnly = query.attestedOnly === "true";
  }

  const parsedLimit = parseOptionalQueryLimit(query?.limit);
  if (!parsedLimit.ok) {
    return parsedLimit;
  }

  const rawCursor = trimmedOptional(query?.cursor);
  let cursor: Hex | undefined;
  if (rawCursor !== undefined) {
    const parsedCursor = parseBytes32(rawCursor, "cursor");
    if (!parsedCursor) {
      return invalidQuery("cursor must be a 32-byte hex planId");
    }
    cursor = parsedCursor;
  }

  const region = trimmedOptional(query?.region);
  const category = trimmedOptional(query?.category);
  const capability = trimmedOptional(query?.capability);

  return {
    ok: true,
    query: {
      ...detail.query,
      ...(planIds.value !== undefined ? { planIds: new Set(planIds.value) } : {}),
      ...(publishers.value !== undefined ? { publishers: new Set(publishers.value) } : {}),
      ...(region !== undefined ? { region } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(capability !== undefined ? { capability } : {}),
      ...(attestedOnly !== undefined ? { attestedOnly } : {}),
      ...(parsedLimit.value !== undefined ? { limit: parsedLimit.value } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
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
      ...(parsedMinBlock.freshness !== undefined ? { freshness: parsedMinBlock.freshness } : {}),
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
  const parsed = parseIsoTimestamp(raw);
  if (parsed === undefined) {
    return invalidQuery(`${field} must be a valid ISO-8601 timestamp`);
  }
  return { ok: true, value: parsed };
}

function encodeChainPlansCursorAfterPlanId(planId: Hex): string {
  return Buffer.from(
    JSON.stringify({
      planId,
      stateMachineAddress: MAX_ADDRESS,
      planHash: MAX_BYTES32,
    }),
    "utf8",
  ).toString("base64url");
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
