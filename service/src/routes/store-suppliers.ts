// Store supplier and disclosure-receipt HTTP routes (/store/suppliers,
// /store/suppliers/:sid, /store/suppliers/:sid/disclosure-receipts): reads
// on-chain facts strictly via narrow ChainReadClient queries, enriches from
// PostgresZhixuRegistryStore with account cross-checks and on-chain revocation
// checks, enforces intra-order visibility policies and mandatory fail-closed
// disclosure audit receipts, and emits wire DTOs single-sourced in
// @zhixu-store/contract.

import { randomBytes } from "node:crypto";
import type {
  ChainOnChainSupplier,
  ChainOrderProjection,
  ChainReadMeta,
} from "@uvp-eth/chain-read-contract";
import type { Address, Hex } from "@uvp-eth/service-runtime";
import type {
  ChainReadClient,
  ChainReadFreshnessOptions,
} from "@uvp-eth/uvp-client/chain-read";
import {
  UVP_DISCLOSURE_REQUEST_HEADER,
  ZERO_BYTES32,
  computeCanonicalPayloadHash,
  computeDisclosureCommitment,
  computeKybAttestationUid,
  type StoreDisclosureReceipt,
  type StoreDisclosureReceiptsResponse,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
  type StoreSupplierProjection,
  type StoreSupplierResponse,
  type StoreSuppliersResponse,
} from "@zhixu-store/contract";
import {
  REGISTRY_MAX_QUERY_LIMIT,
  type DisclosureReceiptRecord,
  type SupplierKybAttestationRecord,
  type SupplierProfileRecord,
} from "@zhixu-store/registry";
import {
  DEFAULT_BATCH_CONCURRENCY,
  MAX_QUERY_LIST_ITEMS,
  attestationRevocationKey,
  chunkArray,
  decodePathParameter,
  invalidQuery,
  lookupAttestationRevocations,
  lookupDisclosureCommitments,
  lookupOptionalOrderResponse,
  lookupSuppliersBySids,
  mapWithConcurrency,
  normalizeOptionalNonZeroBytes32,
  parseBytes32,
  parseMinBlockQuery,
  parseOptionalAddressListQuery,
  parseOptionalBytes32ListQuery,
  queryBatchesWithBisect,
  readApiHeader,
  readMetaHeaders,
  resolveRouteChainId,
  trimmedOptional,
  type AttestationRevocationLookupTarget,
  type StoreApiRequest,
  type StoreApiResponse,
  type StoreRouteContext,
  type StoreRouteModule,
} from "../route-context.js";
import {
  authenticateDisclosureRequestHeader,
  canViewSupplierProfile,
  planMatchesOrder,
  resolveAuthorizedSupplierSids,
  type AuthenticatedDisclosureRequest,
  type ResolvedOrderVisibility,
} from "../viewer-visibility.js";

const EMPTY_AUTHORIZED_SIDS: ReadonlySet<string> = new Set();
const EMPTY_VISIBILITY: ResolvedOrderVisibility = {
  authorizedSids: EMPTY_AUTHORIZED_SIDS,
  commitmentRequiredSids: EMPTY_AUTHORIZED_SIDS,
};

const SUPPLIERS_PATH = "/store/suppliers";
const SUPPLIER_DISCLOSURE_RECEIPTS_PATH = /^\/store\/suppliers\/([^/]+)\/disclosure-receipts$/;
const SUPPLIER_PATH = /^\/store\/suppliers\/([^/]+)$/;

const MAX_UNFILTERED_KYB_SID_BATCH = 100;

interface PreparedKybAttestation {
  readonly record: SupplierKybAttestationRecord;
  readonly attestationUid: Hex;
}

interface DisclosedStoreSupplierPayload {
  readonly sid: Hex;
  readonly profile?: StoreSupplierProfile;
  readonly kybAttestations: readonly StoreSupplierKybAttestation[];
}

export function createStoreSuppliersRouteModule(): StoreRouteModule {
  return {
    async handle(request, context) {
      if (request.method !== "GET" || !request.pathname.startsWith("/store/")) {
        return undefined;
      }

      if (request.pathname === SUPPLIERS_PATH) {
        return listSuppliersRead(request, context);
      }

      const disclosureReceiptsMatch = SUPPLIER_DISCLOSURE_RECEIPTS_PATH.exec(request.pathname);
      if (disclosureReceiptsMatch) {
        return supplierDisclosureReceiptsRead(
          request,
          context,
          decodePathParameter(disclosureReceiptsMatch[1] ?? ""),
        );
      }

      const supplierMatch = SUPPLIER_PATH.exec(request.pathname);
      if (supplierMatch) {
        return getSupplierRead(
          request,
          context,
          decodePathParameter(supplierMatch[1] ?? ""),
        );
      }

      return undefined;
    },
  };
}

async function listSuppliersRead(
  request: StoreApiRequest,
  context: StoreRouteContext,
): Promise<StoreApiResponse> {
  const parsed = parseSuppliersQuery(request.query);
  if (!parsed.ok) {
    return parsed.response;
  }

  const parsedMinBlock = parseMinBlockQuery(request.query);
  if (!parsedMinBlock.ok) {
    return parsedMinBlock.response;
  }
  const freshness: ChainReadFreshnessOptions | undefined =
    parsedMinBlock.minBlock !== undefined ? { minBlock: parsedMinBlock.minBlock } : undefined;

  let onChainSuppliers: readonly ChainOnChainSupplier[];
  let contextOrderResp:
    | Awaited<ReturnType<typeof lookupOptionalOrderResponse>>
    | undefined;
  let resolvedChainId: number | undefined;

  if (parsed.query.sids !== undefined) {
    const [suppliers, orderResp] = await Promise.all([
      lookupSuppliersBySids(context.chainReadClient, parsed.query.sids, {
        ...(parsed.query.activeOnly !== undefined ? { activeOnly: parsed.query.activeOnly } : {}),
        ...(freshness ? { freshness } : {}),
      }),
      parsed.query.planId && parsed.query.orderId
        ? lookupOptionalOrderResponse(
            context.chainReadClient,
            parsed.query.planId,
            parsed.query.orderId,
            freshness,
          )
        : Promise.resolve(undefined),
    ]);
    onChainSuppliers = suppliers;
    contextOrderResp = orderResp;
  } else {
    contextOrderResp =
      parsed.query.planId && parsed.query.orderId
        ? await lookupOptionalOrderResponse(
            context.chainReadClient,
            parsed.query.planId,
            parsed.query.orderId,
            freshness,
          )
        : undefined;
    resolvedChainId = await resolveRouteChainId(context, contextOrderResp?.order.chainId);
    const storeSids = await context.registry.listStoreSupplierSids({ chainId: resolvedChainId });
    onChainSuppliers =
      storeSids.length > 0
        ? await lookupSuppliersBySids(context.chainReadClient, storeSids, {
            ...(parsed.query.activeOnly !== undefined
              ? { activeOnly: parsed.query.activeOnly }
              : {}),
            ...(freshness ? { freshness } : {}),
          })
        : [];
  }

  const contextOrder = contextOrderResp?.order;
  const candidates = onChainSuppliers.filter((supplier) => {
    if (parsed.query.activeOnly === true && supplier.onChainStatus !== "active") {
      return false;
    }
    return true;
  });

  const hasDisclosureHeader = readApiHeader(request.headers, UVP_DISCLOSURE_REQUEST_HEADER) !== undefined;
  const chainId =
    resolvedChainId ??
    (candidates.length > 0 || contextOrder?.chainId !== undefined || hasDisclosureHeader
      ? await resolveRouteChainId(context, contextOrder?.chainId ?? candidates[0]?.chainId)
      : (context.fallbackChainId ?? 0));

  const disclosureAuth = await authenticateDisclosureRequestHeader({
    headers: request.headers,
    chainReadClient: context.chainReadClient,
    ...(freshness ? { freshness } : {}),
    ...(chainId > 0 ? { expectedChainId: chainId } : {}),
    expectedScope: "profile",
    expectedTargetSid: ZERO_BYTES32,
    ...(parsed.query.planId ? { expectedPlanId: parsed.query.planId } : {}),
    ...(parsed.query.orderId ? { expectedOrderId: parsed.query.orderId } : {}),
    now: context.now,
    ...(context.eip1271Verifier ? { eip1271Verifier: context.eip1271Verifier } : {}),
  });
  if (!disclosureAuth.ok) {
    return disclosureAuth.response;
  }

  if (candidates.length === 0) {
    const meta = contextOrderResp?.meta;
    const headers = readMetaHeaders(meta);
    const response: StoreSuppliersResponse = {
      suppliers: [],
      ...(meta ? { meta } : {}),
    };
    return { status: 200, ...(headers ? { headers } : {}), body: response };
  }

  const candidateSids = candidates.map((supplier) => supplier.sid);
  const registeredByBySid = new Map<string, Address>(
    candidates.map((supplier) => [
      supplier.sid.toLowerCase(),
      supplier.account.toLowerCase() as Address,
    ]),
  );

  const [visibility, [profilesBySid, kybBySid]] = await Promise.all([
    resolveOrderAuthorizedSids(
      context,
      disclosureAuth.requesterSupplier,
      contextOrder,
      freshness,
    ),
    loadSupplierRegistryEnrichment(
      context,
      chainId,
      candidateSids,
      registeredByBySid,
      parsed.query.registrars,
    ),
  ]);

  const hasProfileFilter = Boolean(
    parsed.query.region || parsed.query.category || parsed.query.capability,
  );
  const disclosedPrivateSids: string[] = [];
  const selectedEntries: Array<{
    readonly onChain: ChainOnChainSupplier;
    readonly sidKey: string;
    readonly exposedProfile: StoreSupplierProfile | undefined;
    readonly isThirdPartyPrivate: boolean;
    readonly preparedKyb: readonly PreparedKybAttestation[];
  }> = [];
  const revocationTargets: AttestationRevocationLookupTarget[] = [];

  for (const onChain of candidates) {
    const sidKey = onChain.sid.toLowerCase();
    const verifiedProfile = verifyProfileAgainstAccount(
      profilesBySid.get(sidKey),
      onChain.account,
    );
    const visible = canViewSupplierProfile({
      sid: onChain.sid,
      profile: verifiedProfile,
      requesterSid: disclosureAuth.requesterSid,
      authorizedSids: visibility.authorizedSids,
    });
    const exposedProfile = visible ? verifiedProfile : undefined;
    const isThirdPartyPrivate =
      visible &&
      verifiedProfile?.visibility !== "public" &&
      disclosureAuth.requesterSid?.toLowerCase() !== sidKey;
    if (hasProfileFilter) {
      if (isThirdPartyPrivate) {
        disclosedPrivateSids.push(sidKey);
      }
      if (!matchesProfileFilter(exposedProfile, parsed.query)) {
        continue;
      }
    }
    const preparedKyb = visible ? prepareKybAttestations(kybBySid.get(sidKey) ?? []) : [];
    for (const item of preparedKyb) {
      revocationTargets.push({
        revoker: item.record.registrarAccount.toLowerCase() as Address,
        uid: item.attestationUid,
      });
    }
    selectedEntries.push({
      onChain,
      sidKey,
      exposedProfile,
      isThirdPartyPrivate,
      preparedKyb,
    });
  }

  const revocationsResult = await lookupAttestationRevocations(
    context.chainReadClient,
    revocationTargets,
    freshness,
  );

  const suppliers: StoreSupplierProjection[] = [];
  for (const entry of selectedEntries) {
    const kybAttestations = mapKybAttestations(
      entry.preparedKyb,
      revocationsResult.revokedAtByKey,
    );
    if (
      !hasProfileFilter &&
      entry.isThirdPartyPrivate &&
      (entry.exposedProfile !== undefined || kybAttestations.length > 0)
    ) {
      disclosedPrivateSids.push(entry.sidKey);
    }
    suppliers.push(buildSupplierProjection(entry.onChain, entry.exposedProfile, kybAttestations));
  }

  let disclosureReceipt: StoreDisclosureReceipt | undefined;
  let commitmentMeta: ChainReadMeta | undefined;
  if (disclosureAuth.request && disclosedPrivateSids.length > 0) {
    const commitmentCheck = await checkOnChainCommitmentRequirement(
      context.chainReadClient,
      disclosureAuth.request,
      disclosedPrivateSids,
      visibility.commitmentRequiredSids,
      freshness,
    );
    if (!commitmentCheck.ok) {
      return commitmentCheck.response;
    }
    commitmentMeta = commitmentCheck.meta;
    const disclosedPrivateSidSet = new Set(disclosedPrivateSids);
    const disclosedStorePayloads = suppliers
      .filter((supplier) => disclosedPrivateSidSet.has(supplier.sid.toLowerCase()))
      .map(buildDisclosedStorePayload);
    const asOfBlock =
      contextOrderResp?.meta?.scannedThroughBlock ??
      revocationsResult.meta?.scannedThroughBlock ??
      commitmentMeta?.scannedThroughBlock;
    const recorded = await recordDisclosureAuditReceipt(context, {
      auth: disclosureAuth.request,
      disclosedSids: disclosedPrivateSids,
      disclosedPayload: disclosedStorePayloads,
      ...(visibility.policyVersion !== undefined ? { policyVersion: visibility.policyVersion } : {}),
      ...(asOfBlock !== undefined ? { asOfBlock } : {}),
      ...(commitmentCheck.commitmentTxHash
        ? { commitmentTxHash: commitmentCheck.commitmentTxHash }
        : {}),
    });
    if (!recorded.ok) {
      return recorded.response;
    }
    disclosureReceipt = recorded.receipt;
  }

  const meta = contextOrderResp?.meta ?? revocationsResult.meta ?? commitmentMeta;
  const headers = readMetaHeaders(meta);
  const response: StoreSuppliersResponse = {
    suppliers,
    ...(disclosureReceipt ? { disclosureReceipt } : {}),
    ...(meta ? { meta } : {}),
  };
  return { status: 200, ...(headers ? { headers } : {}), body: response };
}

async function getSupplierRead(
  request: StoreApiRequest,
  context: StoreRouteContext,
  rawSid: string,
): Promise<StoreApiResponse> {
  const sid = parseBytes32(rawSid, "sid");
  if (!sid) {
    return {
      status: 400,
      body: {
        error: "invalid_sid",
        message: "sid must be a 32-byte hex value",
      },
    };
  }

  const orderContextQuery = parseOptionalOrderContextQuery(request.query);
  if (!orderContextQuery.ok) {
    return orderContextQuery.response;
  }

  const registrarsQuery = parseOptionalAddressListQuery(
    request.query?.registrars,
    "registrars",
  );
  if (!registrarsQuery.ok) {
    return registrarsQuery.response;
  }

  const parsedMinBlock = parseMinBlockQuery(request.query);
  if (!parsedMinBlock.ok) {
    return parsedMinBlock.response;
  }
  const freshness: ChainReadFreshnessOptions | undefined =
    parsedMinBlock.minBlock !== undefined ? { minBlock: parsedMinBlock.minBlock } : undefined;

  const onChain = await context.chainReadClient.getSupplier(sid, freshness);
  if (!onChain) {
    return {
      status: 404,
      body: { error: "chain_supplier_not_found" },
    };
  }

  const chainId = onChain.chainId;
  const disclosureAuth = await authenticateDisclosureRequestHeader({
    headers: request.headers,
    chainReadClient: context.chainReadClient,
    ...(freshness ? { freshness } : {}),
    expectedChainId: chainId,
    expectedScope: "profile",
    expectedTargetSid: sid,
    ...(orderContextQuery.planId ? { expectedPlanId: orderContextQuery.planId } : {}),
    ...(orderContextQuery.orderId ? { expectedOrderId: orderContextQuery.orderId } : {}),
    now: context.now,
    ...(context.eip1271Verifier ? { eip1271Verifier: context.eip1271Verifier } : {}),
  });
  if (!disclosureAuth.ok) {
    return disclosureAuth.response;
  }

  const kybBatchRowLimit =
    context.maxUnfilteredAttestationBatchRows ?? REGISTRY_MAX_QUERY_LIMIT;
  const [contextOrderResp, rawProfile, rawKyb] = await Promise.all([
    orderContextQuery.planId && orderContextQuery.orderId
      ? lookupOptionalOrderResponse(
          context.chainReadClient,
          orderContextQuery.planId,
          orderContextQuery.orderId,
          freshness,
        )
      : Promise.resolve(undefined),
    context.registry.getLatestSupplierProfile({
      chainId,
      sid,
      registeredBy: onChain.account.toLowerCase(),
    }),
    registrarsQuery.value !== undefined
      ? context.registry.listSupplierKybAttestations({
          chainId,
          sid,
          registrarAccounts: registrarsQuery.value,
          latestPerPair: true,
          limit: REGISTRY_MAX_QUERY_LIMIT,
        })
      : queryBatchesWithBisect({
          entityKind: "supplier",
          ids: [sid],
          initialBatchSize: 1,
          rowLimit: kybBatchRowLimit,
          fetchBatch: (batchSids, limit) =>
            context.registry.listSupplierKybAttestations({
              chainId,
              sid: batchSids[0]!,
              latestPerPair: true,
              limit,
            }),
        }),
  ]);
  const contextOrder = contextOrderResp?.order;

  const visibility = await resolveOrderAuthorizedSids(
    context,
    disclosureAuth.requesterSupplier,
    contextOrder,
    freshness,
  );

  const verifiedProfile = verifyProfileAgainstAccount(rawProfile, onChain.account);
  const visible = canViewSupplierProfile({
    sid: onChain.sid,
    profile: verifiedProfile,
    requesterSid: disclosureAuth.requesterSid,
    authorizedSids: visibility.authorizedSids,
  });

  const preparedKyb = visible ? prepareKybAttestations(rawKyb) : [];
  const revocationsResult = await lookupAttestationRevocations(
    context.chainReadClient,
    preparedKyb.map((item) => ({
      revoker: item.record.registrarAccount.toLowerCase() as Address,
      uid: item.attestationUid,
    })),
    freshness,
  );
  const kybAttestations = mapKybAttestations(preparedKyb, revocationsResult.revokedAtByKey);
  const supplier = buildSupplierProjection(
    onChain,
    visible ? verifiedProfile : undefined,
    kybAttestations,
  );

  let disclosureReceipt: StoreDisclosureReceipt | undefined;
  let commitmentMeta: ChainReadMeta | undefined;
  const sidKey = onChain.sid.toLowerCase();
  const disclosedPrivate =
    visible &&
    verifiedProfile?.visibility !== "public" &&
    disclosureAuth.requesterSid?.toLowerCase() !== sidKey &&
    (verifiedProfile !== undefined || kybAttestations.length > 0);
  if (disclosureAuth.request && disclosedPrivate) {
    const commitmentCheck = await checkOnChainCommitmentRequirement(
      context.chainReadClient,
      disclosureAuth.request,
      [sidKey],
      visibility.commitmentRequiredSids,
      freshness,
    );
    if (!commitmentCheck.ok) {
      return commitmentCheck.response;
    }
    commitmentMeta = commitmentCheck.meta;
    const asOfBlock =
      contextOrderResp?.meta?.scannedThroughBlock ??
      revocationsResult.meta?.scannedThroughBlock ??
      commitmentMeta?.scannedThroughBlock;
    const recorded = await recordDisclosureAuditReceipt(context, {
      auth: disclosureAuth.request,
      disclosedSids: [sidKey],
      disclosedPayload: buildDisclosedStorePayload(supplier),
      ...(visibility.policyVersion !== undefined ? { policyVersion: visibility.policyVersion } : {}),
      ...(asOfBlock !== undefined ? { asOfBlock } : {}),
      ...(commitmentCheck.commitmentTxHash
        ? { commitmentTxHash: commitmentCheck.commitmentTxHash }
        : {}),
    });
    if (!recorded.ok) {
      return recorded.response;
    }
    disclosureReceipt = recorded.receipt;
  }

  const meta = contextOrderResp?.meta ?? revocationsResult.meta ?? commitmentMeta;
  const headers = readMetaHeaders(meta);
  const response: StoreSupplierResponse = {
    supplier,
    ...(disclosureReceipt ? { disclosureReceipt } : {}),
    ...(meta ? { meta } : {}),
  };
  return { status: 200, ...(headers ? { headers } : {}), body: response };
}

async function supplierDisclosureReceiptsRead(
  request: StoreApiRequest,
  context: StoreRouteContext,
  rawSid: string,
): Promise<StoreApiResponse> {
  const sid = parseBytes32(rawSid, "sid");
  if (!sid) {
    return {
      status: 400,
      body: {
        error: "invalid_sid",
        message: "sid must be a 32-byte hex value",
      },
    };
  }

  const parsedMinBlock = parseMinBlockQuery(request.query);
  if (!parsedMinBlock.ok) {
    return parsedMinBlock.response;
  }
  const freshness: ChainReadFreshnessOptions | undefined =
    parsedMinBlock.minBlock !== undefined ? { minBlock: parsedMinBlock.minBlock } : undefined;

  const rawLimit = request.query?.limit;
  let limit: number | undefined;
  if (rawLimit !== undefined && rawLimit.trim() !== "") {
    if (!/^[1-9]\d*$/u.test(rawLimit.trim())) {
      return {
        status: 400,
        body: { error: "invalid_query", message: "limit must be a positive integer" },
      };
    }
    limit = Number(rawLimit.trim());
  }

  const onChain = await context.chainReadClient.getSupplier(sid, freshness);
  const chainId = await resolveRouteChainId(context, onChain?.chainId);
  const disclosureAuth = await authenticateDisclosureRequestHeader({
    headers: request.headers,
    chainReadClient: context.chainReadClient,
    ...(freshness ? { freshness } : {}),
    ...(chainId > 0 ? { expectedChainId: chainId } : {}),
    expectedScope: "disclosure_receipts",
    expectedTargetSid: sid,
    required: true,
    now: context.now,
    ...(context.eip1271Verifier ? { eip1271Verifier: context.eip1271Verifier } : {}),
  });
  if (!disclosureAuth.ok) {
    return disclosureAuth.response;
  }

  if (
    !disclosureAuth.requesterSid ||
    disclosureAuth.requesterSid.toLowerCase() !== sid.toLowerCase()
  ) {
    return {
      status: 403,
      body: {
        error: "disclosure_receipts_forbidden",
        message: "only the supplier itself may read its disclosure receipts",
      },
    };
  }

  const records = await context.registry.listDisclosureReceiptsByTarget({
    chainId,
    targetSid: sid,
    ...(limit !== undefined ? { limit } : {}),
  });
  const response: StoreDisclosureReceiptsResponse = {
    receipts: records.map(mapDisclosureReceipt),
  };
  return { status: 200, body: response };
}

async function resolveOrderAuthorizedSids(
  context: StoreRouteContext,
  requesterSupplier: ChainOnChainSupplier | undefined,
  order: ChainOrderProjection | undefined,
  freshness: ChainReadFreshnessOptions | undefined,
): Promise<ResolvedOrderVisibility> {
  if (!requesterSupplier || requesterSupplier.onChainStatus !== "active" || !order) {
    return EMPTY_VISIBILITY;
  }
  const plan = await context.chainReadClient.getPlan(order.planId, freshness);
  if (!planMatchesOrder(plan, order) || !plan.publisher) {
    return EMPTY_VISIBILITY;
  }
  const planHash = order.planHash ?? plan.planHash;
  const policy = await context.registry.getLatestVisibilityPolicy({
    chainId: order.chainId,
    planId: order.planId,
    planHash,
    registeredBy: plan.publisher,
  });
  return resolveAuthorizedSupplierSids({
    order,
    plan,
    requesterSupplier,
    policy,
    chainReadClient: context.chainReadClient,
    ...(freshness ? { freshness } : {}),
    ...(context.stageViewDelegateChecker
      ? { stageViewDelegateChecker: context.stageViewDelegateChecker }
      : {}),
  });
}

async function loadSupplierRegistryEnrichment(
  context: StoreRouteContext,
  chainId: number,
  sids: readonly Hex[],
  registeredByBySid: ReadonlyMap<string, Address>,
  registrars: readonly Address[] | undefined,
): Promise<
  readonly [
    ReadonlyMap<string, SupplierProfileRecord>,
    ReadonlyMap<string, readonly SupplierKybAttestationRecord[]>,
  ]
> {
  const profilesBySid = new Map<string, SupplierProfileRecord>();
  const kybBySid = new Map<string, SupplierKybAttestationRecord[]>();
  if (sids.length === 0) {
    return [profilesBySid, kybBySid];
  }

  const kybBatchRowLimit =
    context.maxUnfilteredAttestationBatchRows ?? REGISTRY_MAX_QUERY_LIMIT;
  const uniqueSids = [...new Set(sids.map((sid) => sid.toLowerCase() as Hex))];
  const profileQuerySids = uniqueSids.filter((sid) => registeredByBySid.has(sid));
  const profileSidBatches = chunkArray(profileQuerySids, MAX_QUERY_LIST_ITEMS);

  const loadKyb = async (): Promise<readonly SupplierKybAttestationRecord[]> => {
    if (registrars !== undefined) {
      const kybTasks = chunkArray(registrars, MAX_QUERY_LIST_ITEMS).flatMap((registrarBatch) => {
        const kybSidBatchSize = Math.min(
          MAX_QUERY_LIST_ITEMS,
          Math.max(1, Math.floor(REGISTRY_MAX_QUERY_LIMIT / Math.max(1, registrarBatch.length))),
        );
        return chunkArray(uniqueSids, kybSidBatchSize).map((batchSids) => () =>
          context.registry.listSupplierKybAttestations({
            chainId,
            sids: batchSids,
            registrarAccounts: registrarBatch,
            latestPerPair: true,
            limit: REGISTRY_MAX_QUERY_LIMIT,
          }),
        );
      });
      const batches = await mapWithConcurrency(
        kybTasks,
        DEFAULT_BATCH_CONCURRENCY,
        (task) => task(),
      );
      return batches.flat();
    }

    return queryBatchesWithBisect({
      entityKind: "supplier",
      ids: uniqueSids,
      initialBatchSize: MAX_UNFILTERED_KYB_SID_BATCH,
      rowLimit: kybBatchRowLimit,
      concurrency: DEFAULT_BATCH_CONCURRENCY,
      fetchBatch: (batchSids, limit) =>
        context.registry.listSupplierKybAttestations({
          chainId,
          sids: batchSids,
          latestPerPair: true,
          limit,
        }),
    });
  };

  const [profileBatchResults, kybAttestations] = await Promise.all([
    mapWithConcurrency(profileSidBatches, DEFAULT_BATCH_CONCURRENCY, (batchSids) => {
      const batchRegisteredByBySid = new Map<string, Address>();
      for (const sid of batchSids) {
        const account = registeredByBySid.get(sid);
        if (account) {
          batchRegisteredByBySid.set(sid, account);
        }
      }
      return context.registry.listLatestSupplierProfiles({
        chainId,
        sids: batchSids,
        registeredByBySid: batchRegisteredByBySid,
      });
    }),
    loadKyb(),
  ]);

  for (const profiles of profileBatchResults) {
    for (const profile of profiles) {
      profilesBySid.set(profile.sid.toLowerCase(), profile);
    }
  }
  for (const attestation of kybAttestations) {
    const key = attestation.sid.toLowerCase();
    const list = kybBySid.get(key);
    if (list) {
      list.push(attestation);
    } else {
      kybBySid.set(key, [attestation]);
    }
  }
  return [profilesBySid, kybBySid];
}

function verifyProfileAgainstAccount(
  record: SupplierProfileRecord | undefined,
  onChainAccount: Address | undefined,
): StoreSupplierProfile | undefined {
  if (!record || !onChainAccount) {
    return undefined;
  }
  if (record.registeredBy.toLowerCase() !== onChainAccount.toLowerCase()) {
    return undefined;
  }
  const ownerSid = normalizeOptionalNonZeroBytes32(record.ownerSid);
  return {
    version: record.version,
    entityType: record.entityType,
    visibility: record.visibility,
    displayName: record.displayName,
    regions: [...record.regions],
    categories: [...record.categories],
    capabilities: [...record.capabilities],
    ...(ownerSid ? { ownerSid } : {}),
    ...(record.codeAuditUri ? { codeAuditUri: record.codeAuditUri } : {}),
    ...(record.metadataUri ? { metadataUri: record.metadataUri } : {}),
    registeredBy: record.registeredBy.toLowerCase() as Address,
    signature: record.signature.toLowerCase() as Hex,
    createdAt: record.createdAt,
  };
}

function prepareKybAttestations(
  records: readonly SupplierKybAttestationRecord[],
): readonly PreparedKybAttestation[] {
  return [...records]
    .sort(
      (left, right) =>
        left.registrarAccount.toLowerCase().localeCompare(right.registrarAccount.toLowerCase()) ||
        right.version - left.version,
    )
    .map((record) => ({
      record,
      attestationUid: computeKybAttestationUid({
        chainId: record.chainId,
        sid: record.sid,
        registrarAccount: record.registrarAccount,
        version: record.version,
        proofHash: record.proofHash,
      }),
    }));
}

function mapKybAttestations(
  prepared: readonly PreparedKybAttestation[],
  revokedAtByKey: ReadonlyMap<string, number>,
): readonly StoreSupplierKybAttestation[] {
  return prepared.map(({ record, attestationUid }) => {
    const registrarSid = normalizeOptionalNonZeroBytes32(record.registrarSid);
    const onChainRevokedAt = revokedAtByKey.get(
      attestationRevocationKey(record.registrarAccount, attestationUid),
    );
    return {
      attestationUid,
      version: record.version,
      ...(registrarSid ? { registrarSid } : {}),
      registrarAccount: record.registrarAccount.toLowerCase() as Address,
      ...(onChainRevokedAt !== undefined ? { onChainRevokedAt: String(onChainRevokedAt) } : {}),
      registrarName: record.registrarName,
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

async function checkOnChainCommitmentRequirement(
  chainReadClient: ChainReadClient,
  auth: AuthenticatedDisclosureRequest,
  disclosedPrivateSids: readonly string[],
  commitmentRequiredSids: ReadonlySet<string>,
  freshness?: ChainReadFreshnessOptions,
): Promise<
  | { readonly ok: true; readonly commitmentTxHash?: Hex; readonly meta?: ChainReadMeta }
  | { readonly ok: false; readonly response: StoreApiResponse }
> {
  const requiresCommitment = disclosedPrivateSids.some((sid) => commitmentRequiredSids.has(sid));
  if (!requiresCommitment) {
    return { ok: true };
  }
  const commitment = computeDisclosureCommitment({
    chainId: auth.chainId,
    viewer: auth.viewer,
    targetSid: auth.targetSid,
    planId: auth.planId,
    orderId: auth.orderId,
    scope: auth.scope,
    purpose: auth.purpose,
    nonce: auth.nonce,
  });
  const commitmentResult = await lookupDisclosureCommitments(
    chainReadClient,
    auth.viewer,
    [commitment],
    freshness,
  );
  const onChainCommitment = commitmentResult.commitmentByHash.get(commitment.toLowerCase());
  if (!onChainCommitment) {
    return {
      ok: false,
      response: {
        status: 403,
        body: {
          error: "onchain_disclosure_commitment_required",
          message:
            "visibility policy requires an on-chain disclosure commitment before reading private data",
          commitment,
        },
      },
    };
  }
  return {
    ok: true,
    commitmentTxHash: onChainCommitment.transactionHash,
    ...(commitmentResult.meta ? { meta: commitmentResult.meta } : {}),
  };
}

function buildDisclosedStorePayload(
  supplier: StoreSupplierProjection,
): DisclosedStoreSupplierPayload {
  return {
    sid: supplier.sid.toLowerCase() as Hex,
    ...(supplier.profile ? { profile: supplier.profile } : {}),
    kybAttestations: supplier.kybAttestations,
  };
}

async function recordDisclosureAuditReceipt(
  context: StoreRouteContext,
  params: {
    readonly auth: AuthenticatedDisclosureRequest;
    readonly disclosedSids: readonly string[];
    readonly disclosedPayload:
      | DisclosedStoreSupplierPayload
      | readonly DisclosedStoreSupplierPayload[];
    readonly policyVersion?: number;
    readonly asOfBlock?: string;
    readonly commitmentTxHash?: Hex;
  },
): Promise<
  | { readonly ok: true; readonly receipt: StoreDisclosureReceipt }
  | { readonly ok: false; readonly response: StoreApiResponse }
> {
  if (!params.auth.requesterSid) {
    return {
      ok: false,
      response: {
        status: 503,
        body: {
          error: "disclosure_receipt_unavailable",
          message: "failed to record mandatory disclosure audit receipt",
          retryable: true,
        },
      },
    };
  }
  const normalizedDisclosedSids = [
    ...new Set(params.disclosedSids.map((sid) => sid.toLowerCase())),
  ].sort();
  const disclosedHash = computeCanonicalPayloadHash({
    disclosedSids: normalizedDisclosedSids,
    payload: params.disclosedPayload,
  });
  const salt = `0x${randomBytes(32).toString("hex")}` as Hex;
  try {
    const stored = await context.registry.recordDisclosureReceipt(
      {
        chainId: params.auth.chainId,
        viewerAccount: params.auth.viewer,
        viewerSid: params.auth.requesterSid,
        targetSid: params.auth.targetSid,
        planId: params.auth.planId,
        orderId: params.auth.orderId,
        scope: params.auth.scope,
        purpose: params.auth.purpose,
        disclosedSids: normalizedDisclosedSids,
        disclosedHash,
        salt,
        nonce: params.auth.nonce,
        issuedAt: params.auth.issuedAt,
        expiresAt: params.auth.expiresAt,
        viewerSignature: params.auth.signature,
        ...(params.policyVersion !== undefined ? { policyVersion: params.policyVersion } : {}),
        ...(params.asOfBlock !== undefined ? { asOfBlock: params.asOfBlock } : {}),
        ...(params.commitmentTxHash !== undefined
          ? { commitmentTxHash: params.commitmentTxHash }
          : {}),
      },
      { verifiedRequest: params.auth.verifiedRequest },
    );
    return { ok: true, receipt: mapDisclosureReceipt(stored) };
  } catch (error) {
    if (error instanceof Error && error.name === "RegistryValidationError") {
      return {
        ok: false,
        response: {
          status: 400,
          body: {
            error: "invalid_disclosure_request",
            message: error.message || "invalid disclosure receipt request",
          },
        },
      };
    }
    if (
      error instanceof Error &&
      (error.name === "RegistryEntryConflictError" ||
        (error as { readonly code?: unknown }).code === "registry_entry_conflict")
    ) {
      return {
        ok: false,
        response: {
          status: 409,
          body: {
            error: "disclosure_nonce_replayed",
            message: "disclosure request nonce has already been used",
          },
        },
      };
    }
    return {
      ok: false,
      response: {
        status: 503,
        body: {
          error: "disclosure_receipt_unavailable",
          message: "failed to record mandatory disclosure audit receipt",
          retryable: true,
        },
      },
    };
  }
}

function mapDisclosureReceipt(record: DisclosureReceiptRecord): StoreDisclosureReceipt {
  return {
    receiptId: record.receiptId.toLowerCase() as Hex,
    chainId: record.chainId,
    viewerAccount: record.viewerAccount.toLowerCase() as Address,
    viewerSid: record.viewerSid.toLowerCase() as Hex,
    targetSid: record.targetSid.toLowerCase() as Hex,
    planId: record.planId.toLowerCase() as Hex,
    orderId: record.orderId.toLowerCase() as Hex,
    scope: record.scope,
    purpose: record.purpose,
    disclosedSids: record.disclosedSids.map((sid) => sid.toLowerCase() as Hex),
    disclosedHash: record.disclosedHash.toLowerCase() as Hex,
    salt: record.salt.toLowerCase() as Hex,
    nonce: record.nonce.toLowerCase() as Hex,
    issuedAt: record.issuedAt,
    expiresAt: record.expiresAt,
    viewerSignature: record.viewerSignature.toLowerCase() as Hex,
    ...(record.policyVersion !== undefined ? { policyVersion: record.policyVersion } : {}),
    ...(record.asOfBlock !== undefined ? { asOfBlock: record.asOfBlock } : {}),
    ...(record.commitmentTxHash
      ? { commitmentTxHash: record.commitmentTxHash.toLowerCase() as Hex }
      : {}),
    ...(record.anchorRoot ? { anchorRoot: record.anchorRoot.toLowerCase() as Hex } : {}),
    ...(record.anchorer ? { anchorer: record.anchorer.toLowerCase() as Address } : {}),
    ...(record.anchorTxHash ? { anchorTxHash: record.anchorTxHash.toLowerCase() as Hex } : {}),
    ...(record.merkleProof
      ? { merkleProof: record.merkleProof.map((step) => step.toLowerCase() as Hex) }
      : {}),
    createdAt: record.createdAt,
  };
}

function buildSupplierProjection(
  onChain: ChainOnChainSupplier,
  profile: StoreSupplierProfile | undefined,
  kybAttestations: readonly StoreSupplierKybAttestation[],
): StoreSupplierProjection {
  return {
    chainId: onChain.chainId,
    registryAddress: onChain.registryAddress,
    sid: onChain.sid,
    account: onChain.account,
    onChainStatus: onChain.onChainStatus,
    registeredAt: onChain.registeredAt,
    updatedAt: onChain.updatedAt,
    ...(profile ? { profile } : {}),
    kybAttestations,
  };
}

interface ParsedSuppliersQuery {
  readonly sids?: readonly Hex[];
  readonly registrars?: readonly Address[];
  readonly region?: string;
  readonly category?: string;
  readonly capability?: string;
  readonly activeOnly?: boolean;
  readonly planId?: Hex;
  readonly orderId?: Hex;
}

function parseSuppliersQuery(
  query: StoreApiRequest["query"],
):
  | { readonly ok: true; readonly query: ParsedSuppliersQuery }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  const orderContext = parseOptionalOrderContextQuery(query);
  if (!orderContext.ok) {
    return orderContext;
  }

  let activeOnly: boolean | undefined;
  if (query?.activeOnly !== undefined && query.activeOnly !== "") {
    if (query.activeOnly !== "true" && query.activeOnly !== "false") {
      return invalidQuery("activeOnly must be true or false");
    }
    activeOnly = query.activeOnly === "true";
  }

  const sids = parseOptionalBytes32ListQuery(query?.sids, "sids");
  if (!sids.ok) {
    return sids;
  }

  const registrars = parseOptionalAddressListQuery(query?.registrars, "registrars");
  if (!registrars.ok) {
    return registrars;
  }

  const region = trimmedOptional(query?.region);
  const category = trimmedOptional(query?.category);
  const capability = trimmedOptional(query?.capability);

  return {
    ok: true,
    query: {
      ...(sids.value !== undefined ? { sids: sids.value } : {}),
      ...(registrars.value !== undefined ? { registrars: registrars.value } : {}),
      ...(region ? { region } : {}),
      ...(category ? { category } : {}),
      ...(capability ? { capability } : {}),
      ...(activeOnly !== undefined ? { activeOnly } : {}),
      ...(orderContext.planId ? { planId: orderContext.planId } : {}),
      ...(orderContext.orderId ? { orderId: orderContext.orderId } : {}),
    },
  };
}

function parseOptionalOrderContextQuery(
  query: StoreApiRequest["query"],
):
  | { readonly ok: true; readonly planId?: Hex; readonly orderId?: Hex }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  const rawPlanId = trimmedOptional(query?.planId);
  const rawOrderId = trimmedOptional(query?.orderId);
  if (!rawPlanId && !rawOrderId) {
    return { ok: true };
  }
  if (!rawPlanId || !rawOrderId) {
    return invalidQuery("planId and orderId must be provided together");
  }
  const planId = parseBytes32(rawPlanId, "planId");
  if (!planId) {
    return invalidQuery("planId must be a 32-byte hex value");
  }
  const orderId = parseBytes32(rawOrderId, "orderId");
  if (!orderId) {
    return invalidQuery("orderId must be a 32-byte hex value");
  }
  return { ok: true, planId, orderId };
}

function matchesProfileFilter(
  profile: StoreSupplierProfile | undefined,
  query: ParsedSuppliersQuery,
): boolean {
  if (!profile) {
    return false;
  }
  if (query.region && !profile.regions.includes(query.region)) {
    return false;
  }
  if (query.category && !profile.categories.includes(query.category)) {
    return false;
  }
  if (query.capability && !profile.capabilities.includes(query.capability)) {
    return false;
  }
  return true;
}
