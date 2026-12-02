// Store supplier, disclosure-receipt, and compliance-proof-pack HTTP routes:
// fetches on-chain facts strictly over ChainReadClient, enriches from
// PostgresZhixuRegistryStore with account/registrar cross-checks, enforces viewer
// visibility policies and mandatory fail-closed disclosure receipts, and emits
// wire DTOs single-sourced in @zhixu-store/contract.

import { randomBytes } from "node:crypto";
import type {
  ChainIdentityState,
  ChainOnChainPlan,
  ChainOnChainSupplier,
  ChainOrderDockLink,
  ChainOrderProjection,
} from "@uvp-eth/chain-read-contract";
import type { Address, Hex } from "@uvp-eth/service-runtime";
import type { ChainReadFreshnessOptions } from "@uvp-eth/uvp-client/chain-read";
import {
  COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
  ZERO_BYTES32,
  computeCanonicalPayloadHash,
  computeDisclosureCommitment,
  computeKybAttestationUid,
  type StoreComplianceProofDocumentFingerprint,
  type StoreComplianceProofMilestone,
  type StoreComplianceProofOrder,
  type StoreComplianceProofPack,
  type StoreComplianceProofPackResponse,
  type StoreComplianceProofParticipant,
  type StoreComplianceProofParticipantRole,
  type StoreDisclosureReceipt,
  type StoreDisclosureReceiptsResponse,
  type StoreSupplierKybAttestation,
  type StoreSupplierProfile,
  type StoreSupplierProjection,
  type StoreSupplierResponse,
  type StoreSuppliersResponse,
} from "@zhixu-store/contract";
import type {
  DisclosureReceiptRecord,
  SupplierKybAttestationRecord,
  SupplierProfileRecord,
} from "@zhixu-store/registry";
import {
  authorizedSupplierRegistrarAccounts,
  findSupplierBySid,
  getAttestationOnChainRevokedAt,
  getDisclosureCommitment,
  historicalSupplierRegistrarAccounts,
  isSupplierRegistrarAuthorized,
  isSupplierRegistrarAuthorizedAtBlock,
} from "../identity-lookup.js";
import {
  chunkArray,
  compareWireProvenance,
  decodePathParameter,
  invalidQuery,
  lookupOptionalOrderResponse,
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
const COMPLIANCE_PROOF_PACK_PATH = /^\/store\/compliance-proof-packs\/([^/]+)\/([^/]+)$/;

const DEFAULT_MAX_DEPTH = 8;
const MAX_ALLOWED_DEPTH = 32;
const MAX_PROOF_PACK_NODES = 256;
const MAX_SUPPLIER_QUERY_SIDS = 500;
const MAX_KYB_BATCH_ROWS = 1_000;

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

      const proofPackMatch = COMPLIANCE_PROOF_PACK_PATH.exec(request.pathname);
      if (proofPackMatch) {
        return complianceProofPackRead(
          request,
          context,
          decodePathParameter(proofPackMatch[1] ?? ""),
          decodePathParameter(proofPackMatch[2] ?? ""),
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

  const [identityResp, contextOrderResp] = await Promise.all([
    context.chainReadClient.getIdentityState(freshness),
    parsed.query.planId && parsed.query.orderId
      ? lookupOptionalOrderResponse(
          context.chainReadClient,
          parsed.query.planId,
          parsed.query.orderId,
          freshness,
        )
      : Promise.resolve(undefined),
  ]);
  const identityState = identityResp.identityState;
  const meta = identityResp.meta;
  const headers = readMetaHeaders(meta);
  const contextOrder = contextOrderResp?.order;

  const allOnChain = [...identityState.suppliers].sort((left, right) =>
    left.sid.toLowerCase().localeCompare(right.sid.toLowerCase()),
  );
  const sidsFilter = parsed.query.sids
    ? new Set<string>(parsed.query.sids.map((sid) => sid.toLowerCase()))
    : undefined;
  const candidates = allOnChain.filter((supplier) => {
    if (sidsFilter && !sidsFilter.has(supplier.sid.toLowerCase())) {
      return false;
    }
    if (parsed.query.activeOnly === true && supplier.onChainStatus !== "active") {
      return false;
    }
    return true;
  });

  const chainId = resolveChainId(
    context,
    identityState,
    contextOrder?.chainId ?? candidates[0]?.chainId,
  );
  const disclosureAuth = await authenticateDisclosureRequestHeader({
    headers: request.headers,
    identityState,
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
  const eventBlockNumber = contextOrder?.registeredAt?.blockNumber;
  const queryRegistrars =
    eventBlockNumber !== undefined
      ? historicalSupplierRegistrarAccounts(identityState)
      : authorizedSupplierRegistrarAccounts(identityState);

  const caches = createChainLookupCaches(context, freshness);
  if (contextOrder) {
    caches.seedOrder(contextOrder);
  }

  const [visibility, [profilesBySid, kybBySid]] = await Promise.all([
    resolveOrderAuthorizedSids(
      context,
      identityState,
      disclosureAuth.requesterSid,
      contextOrder,
      caches,
    ),
    loadSupplierRegistryEnrichment(
      context,
      chainId,
      candidateSids,
      registeredByBySid,
      queryRegistrars,
    ),
  ]);

  const hasProfileFilter = Boolean(
    parsed.query.region || parsed.query.category || parsed.query.capability,
  );
  const suppliers: StoreSupplierProjection[] = [];
  const disclosedPrivateSids: string[] = [];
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
    const kybAttestations = visible
      ? mapKybAttestations(
          kybBySid.get(sidKey) ?? [],
          identityState,
          onChain.registryAddress,
          eventBlockNumber,
        )
      : [];
    if (
      !hasProfileFilter &&
      isThirdPartyPrivate &&
      (exposedProfile !== undefined || kybAttestations.length > 0)
    ) {
      disclosedPrivateSids.push(sidKey);
    }
    suppliers.push(buildSupplierProjection(onChain, exposedProfile, kybAttestations));
  }

  let disclosureReceipt: StoreDisclosureReceipt | undefined;
  if (disclosureAuth.request && disclosedPrivateSids.length > 0) {
    const commitmentCheck = checkOnChainCommitmentRequirement(
      identityState,
      disclosureAuth.request,
      disclosedPrivateSids,
      visibility.commitmentRequiredSids,
    );
    if (!commitmentCheck.ok) {
      return commitmentCheck.response;
    }
    const recorded = await recordDisclosureAuditReceipt(context, {
      auth: disclosureAuth.request,
      disclosedSids: disclosedPrivateSids,
      disclosedPayload: suppliers,
      ...(visibility.policyVersion !== undefined ? { policyVersion: visibility.policyVersion } : {}),
      ...(commitmentCheck.commitmentTxHash
        ? { commitmentTxHash: commitmentCheck.commitmentTxHash }
        : {}),
    });
    if (!recorded.ok) {
      return recorded.response;
    }
    disclosureReceipt = recorded.receipt;
  }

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

  const parsedMinBlock = parseMinBlockQuery(request.query);
  if (!parsedMinBlock.ok) {
    return parsedMinBlock.response;
  }
  const freshness: ChainReadFreshnessOptions | undefined =
    parsedMinBlock.minBlock !== undefined ? { minBlock: parsedMinBlock.minBlock } : undefined;

  const identityResp = await context.chainReadClient.getIdentityState(freshness);
  const identityState = identityResp.identityState;
  const meta = identityResp.meta;
  const headers = readMetaHeaders(meta);

  const onChain = findSupplierBySid(identityState, sid);
  if (!onChain) {
    return {
      status: 404,
      ...(headers ? { headers } : {}),
      body: { error: "chain_supplier_not_found" },
    };
  }

  const chainId = onChain.chainId;
  const disclosureAuth = await authenticateDisclosureRequestHeader({
    headers: request.headers,
    identityState,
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

  const contextOrderResp =
    orderContextQuery.planId && orderContextQuery.orderId
      ? await lookupOptionalOrderResponse(
          context.chainReadClient,
          orderContextQuery.planId,
          orderContextQuery.orderId,
          freshness,
        )
      : undefined;
  const contextOrder = contextOrderResp?.order;
  const eventBlockNumber = contextOrder?.registeredAt?.blockNumber;

  const queryRegistrars =
    eventBlockNumber !== undefined
      ? historicalSupplierRegistrarAccounts(identityState, onChain.registryAddress)
      : authorizedSupplierRegistrarAccounts(identityState, onChain.registryAddress);

  const caches = createChainLookupCaches(context, freshness);
  if (contextOrder) {
    caches.seedOrder(contextOrder);
  }

  const [visibility, rawProfile, rawKyb] = await Promise.all([
    resolveOrderAuthorizedSids(
      context,
      identityState,
      disclosureAuth.requesterSid,
      contextOrder,
      caches,
    ),
    context.registry.getLatestSupplierProfile({
      chainId,
      sid,
      registeredBy: onChain.account.toLowerCase(),
    }),
    queryRegistrars.length > 0
      ? context.registry.listSupplierKybAttestations({
          chainId,
          sid,
          registrarAccounts: queryRegistrars,
          latestPerPair: true,
          limit: MAX_KYB_BATCH_ROWS,
        })
      : Promise.resolve<readonly SupplierKybAttestationRecord[]>([]),
  ]);

  const verifiedProfile = verifyProfileAgainstAccount(rawProfile, onChain.account);
  const visible = canViewSupplierProfile({
    sid: onChain.sid,
    profile: verifiedProfile,
    requesterSid: disclosureAuth.requesterSid,
    authorizedSids: visibility.authorizedSids,
  });
  const kybAttestations = visible
    ? mapKybAttestations(
        rawKyb,
        identityState,
        onChain.registryAddress,
        eventBlockNumber,
      )
    : [];
  const supplier = buildSupplierProjection(
    onChain,
    visible ? verifiedProfile : undefined,
    kybAttestations,
  );

  let disclosureReceipt: StoreDisclosureReceipt | undefined;
  const sidKey = onChain.sid.toLowerCase();
  const disclosedPrivate =
    visible &&
    verifiedProfile?.visibility !== "public" &&
    disclosureAuth.requesterSid?.toLowerCase() !== sidKey &&
    (verifiedProfile !== undefined || kybAttestations.length > 0);
  if (disclosureAuth.request && disclosedPrivate) {
    const commitmentCheck = checkOnChainCommitmentRequirement(
      identityState,
      disclosureAuth.request,
      [sidKey],
      visibility.commitmentRequiredSids,
    );
    if (!commitmentCheck.ok) {
      return commitmentCheck.response;
    }
    const recorded = await recordDisclosureAuditReceipt(context, {
      auth: disclosureAuth.request,
      disclosedSids: [sidKey],
      disclosedPayload: supplier,
      ...(visibility.policyVersion !== undefined ? { policyVersion: visibility.policyVersion } : {}),
      ...(commitmentCheck.commitmentTxHash
        ? { commitmentTxHash: commitmentCheck.commitmentTxHash }
        : {}),
    });
    if (!recorded.ok) {
      return recorded.response;
    }
    disclosureReceipt = recorded.receipt;
  }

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

  const identityResp = await context.chainReadClient.getIdentityState(freshness);
  const identityState = identityResp.identityState;
  const meta = identityResp.meta;
  const headers = readMetaHeaders(meta);

  const onChain = findSupplierBySid(identityState, sid);
  const chainId = resolveChainId(context, identityState, onChain?.chainId);
  const disclosureAuth = await authenticateDisclosureRequestHeader({
    headers: request.headers,
    identityState,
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
    ...(meta ? { meta } : {}),
  };
  return { status: 200, ...(headers ? { headers } : {}), body: response };
}

async function complianceProofPackRead(
  request: StoreApiRequest,
  context: StoreRouteContext,
  rawPlanId: string,
  rawOrderId: string,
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
  const orderId = parseBytes32(rawOrderId, "orderId");
  if (!orderId) {
    return {
      status: 400,
      body: {
        error: "invalid_order_id",
        message: "orderId must be a 32-byte hex value",
      },
    };
  }

  const maxDepthParsed = parseMaxDepth(request.query?.maxDepth);
  if (!maxDepthParsed.ok) {
    return maxDepthParsed.response;
  }
  const maxDepth = maxDepthParsed.value;

  const parsedMinBlock = parseMinBlockQuery(request.query);
  if (!parsedMinBlock.ok) {
    return parsedMinBlock.response;
  }
  const freshness: ChainReadFreshnessOptions | undefined =
    parsedMinBlock.minBlock !== undefined ? { minBlock: parsedMinBlock.minBlock } : undefined;

  const [rootOrderResp, identityResp] = await Promise.all([
    lookupOptionalOrderResponse(context.chainReadClient, planId, orderId, freshness),
    context.chainReadClient.getIdentityState(freshness),
  ]);
  const identityState = identityResp.identityState;
  const meta = rootOrderResp?.meta ?? identityResp.meta;
  const headers = readMetaHeaders(meta);

  if (!rootOrderResp) {
    return {
      status: 404,
      ...(headers ? { headers } : {}),
      body: { error: "chain_order_not_found" },
    };
  }

  const root = rootOrderResp.order;
  const caches = createChainLookupCaches(context, freshness);
  caches.seedOrder(root);

  const visited = new Map<string, ChainOrderProjection>();
  const discoveryOrder: ChainOrderProjection[] = [root];
  visited.set(orderKey(root.planId, root.orderId), root);

  const queue: Array<{
    readonly order: ChainOrderProjection;
    readonly direction: "root" | "upstream" | "downstream";
    readonly depth: number;
  }> = [{ order: root, direction: "root", depth: 0 }];

  while (queue.length > 0 && visited.size < MAX_PROOF_PACK_NODES) {
    const current = queue.shift();
    if (!current || current.depth >= maxDepth) {
      continue;
    }

    if (current.direction === "root" || current.direction === "upstream") {
      for (const link of current.order.dockLinks?.incoming ?? []) {
        if (visited.size >= MAX_PROOF_PACK_NODES) {
          break;
        }
        const neighborKey = orderKey(link.fromPlanId, link.fromOrderId);
        if (visited.has(neighborKey)) {
          continue;
        }
        const neighbor = await caches.lookupOrder(link.fromPlanId, link.fromOrderId);
        if (!neighbor) {
          continue;
        }
        visited.set(neighborKey, neighbor);
        discoveryOrder.push(neighbor);
        queue.push({
          order: neighbor,
          direction: "upstream",
          depth: current.depth + 1,
        });
      }
    }

    if (current.direction === "root" || current.direction === "downstream") {
      for (const link of current.order.dockLinks?.outgoing ?? []) {
        if (visited.size >= MAX_PROOF_PACK_NODES) {
          break;
        }
        const neighborKey = orderKey(link.toPlanId, link.toOrderId);
        if (visited.has(neighborKey)) {
          continue;
        }
        const neighbor = await caches.lookupOrder(link.toPlanId, link.toOrderId);
        if (!neighbor) {
          continue;
        }
        visited.set(neighborKey, neighbor);
        discoveryOrder.push(neighbor);
        queue.push({
          order: neighbor,
          direction: "downstream",
          depth: current.depth + 1,
        });
      }
    }
  }

  const dockLinksById = new Map<string, ChainOrderDockLink>();
  for (const order of discoveryOrder) {
    const candidateLinks = [
      ...(order.dockLinks?.incoming ?? []),
      ...(order.dockLinks?.outgoing ?? []),
    ];
    for (const link of candidateLinks) {
      const fromKey = orderKey(link.fromPlanId, link.fromOrderId);
      const toKey = orderKey(link.toPlanId, link.toOrderId);
      if (!visited.has(fromKey) || !visited.has(toKey)) {
        continue;
      }
      const normalizedLinkId = link.linkId.toLowerCase();
      if (!dockLinksById.has(normalizedLinkId)) {
        dockLinksById.set(normalizedLinkId, link);
      }
    }
  }
  const dockLinks: readonly ChainOrderDockLink[] = [...dockLinksById.values()].sort(
    (left, right) => compareWireProvenance(left.linkedAt, right.linkedAt),
  );

  const orders: readonly StoreComplianceProofOrder[] = discoveryOrder.map((order, index) => {
    const milestones: readonly StoreComplianceProofMilestone[] = Object.values(order.signals)
      .sort((left, right) => compareWireProvenance(left.submittedAt, right.submittedAt))
      .map((signal) => ({
        sourceId: signal.sourceId,
        signalId: signal.signalId,
        ...(signal.factStageId ? { stageId: signal.factStageId } : {}),
        submitter: signal.submitter,
        payloadHash: signal.payloadHash,
        provenance: signal.submittedAt,
      }));
    return {
      planId: order.planId,
      ...(order.planHash ? { planHash: order.planHash } : {}),
      orderId: order.orderId,
      relationToRoot: index === 0 ? "root" : "linked",
      ...(order.registeredAt ? { registeredAt: order.registeredAt } : {}),
      milestones,
    };
  });

  const rolesBySid = new Map<
    string,
    {
      sid: Hex;
      assignmentAccount?: Address;
      roles: StoreComplianceProofParticipantRole[];
      roleKeys: Set<string>;
      orderEventBlocks: Set<string>;
    }
  >();
  const documentFingerprints: StoreComplianceProofDocumentFingerprint[] = [];

  for (const order of discoveryOrder) {
    for (const assignment of Object.values(order.stageSupplierAssignments)) {
      const sidKey = assignment.supplierId.toLowerCase();
      let entry = rolesBySid.get(sidKey);
      if (!entry) {
        entry = {
          sid: assignment.supplierId,
          ...(assignment.supplierAccount ? { assignmentAccount: assignment.supplierAccount } : {}),
          roles: [],
          roleKeys: new Set(),
          orderEventBlocks: new Set(),
        };
        rolesBySid.set(sidKey, entry);
      } else if (!entry.assignmentAccount && assignment.supplierAccount) {
        entry.assignmentAccount = assignment.supplierAccount;
      }
      if (order.registeredAt?.blockNumber !== undefined) {
        entry.orderEventBlocks.add(order.registeredAt.blockNumber);
      }
      const roleKey = `${order.planId.toLowerCase()}:${order.orderId.toLowerCase()}:${assignment.targetStageId.toLowerCase()}`;
      if (!entry.roleKeys.has(roleKey)) {
        entry.roleKeys.add(roleKey);
        entry.roles.push({
          planId: order.planId,
          orderId: order.orderId,
          stageId: assignment.targetStageId,
        });
      }
    }

    for (const stageFileMap of Object.values(order.stageFiles)) {
      for (const fileEntry of Object.values(stageFileMap.files)) {
        documentFingerprints.push({
          planId: stageFileMap.planId,
          orderId: stageFileMap.orderId,
          stageId: stageFileMap.targetStageId,
          fileKey: fileEntry.key,
          payload: fileEntry.payload,
          updatedAt: fileEntry.updatedAt,
        });
      }
    }
  }

  const disclosureAuth = await authenticateDisclosureRequestHeader({
    headers: request.headers,
    identityState,
    expectedChainId: root.chainId,
    expectedScope: "proof_pack",
    expectedTargetSid: ZERO_BYTES32,
    expectedPlanId: root.planId,
    expectedOrderId: root.orderId,
    now: context.now,
    ...(context.eip1271Verifier ? { eip1271Verifier: context.eip1271Verifier } : {}),
  });
  if (!disclosureAuth.ok) {
    return disclosureAuth.response;
  }

  const participantSids = [...rolesBySid.values()]
    .sort((left, right) => left.sid.toLowerCase().localeCompare(right.sid.toLowerCase()))
    .map((entry) => entry.sid);
  const participantAccountsBySid = new Map<string, Address>();
  for (const sid of participantSids) {
    const sidKey = sid.toLowerCase();
    const account =
      findSupplierBySid(identityState, sid)?.account ??
      rolesBySid.get(sidKey)?.assignmentAccount;
    if (account) {
      participantAccountsBySid.set(sidKey, account.toLowerCase() as Address);
    }
  }

  const historicalRegistrars = historicalSupplierRegistrarAccounts(identityState);
  const [visibility, [profilesBySid, kybBySid]] = await Promise.all([
    resolveMergedOrderVisibility(
      context,
      identityState,
      disclosureAuth.requesterSid,
      discoveryOrder,
      caches,
    ),
    loadSupplierRegistryEnrichment(
      context,
      root.chainId,
      participantSids,
      participantAccountsBySid,
      historicalRegistrars,
    ),
  ]);

  const disclosedPrivateSids: string[] = [];
  const participants: readonly StoreComplianceProofParticipant[] = participantSids.map((sid) => {
    const sidKey = sid.toLowerCase();
    const roleEntry = rolesBySid.get(sidKey)!;
    const onChain = findSupplierBySid(identityState, sid);
    const account = onChain?.account ?? roleEntry.assignmentAccount;
    const verifiedProfile = verifyProfileAgainstAccount(profilesBySid.get(sidKey), account);
    const visible = canViewSupplierProfile({
      sid,
      profile: verifiedProfile,
      requesterSid: disclosureAuth.requesterSid,
      authorizedSids: visibility.authorizedSids,
    });
    const participantEventBlocks =
      roleEntry.orderEventBlocks.size > 0 ? [...roleEntry.orderEventBlocks] : undefined;
    const kybAttestations = visible
      ? mapKybAttestations(
          kybBySid.get(sidKey) ?? [],
          identityState,
          onChain?.registryAddress,
          participantEventBlocks,
        )
      : [];
    if (
      visible &&
      verifiedProfile?.visibility !== "public" &&
      disclosureAuth.requesterSid?.toLowerCase() !== sidKey &&
      (verifiedProfile !== undefined || kybAttestations.length > 0)
    ) {
      disclosedPrivateSids.push(sidKey);
    }
    return {
      sid,
      ...(account ? { account } : {}),
      onChainStatus: onChain?.onChainStatus ?? "unknown",
      roles: roleEntry.roles,
      ...(visible && verifiedProfile ? { profile: verifiedProfile } : {}),
      kybAttestations,
    };
  });

  const asOfBlock =
    rootOrderResp.meta?.scannedThroughBlock ??
    identityResp.meta?.scannedThroughBlock ??
    identityState.lastEvent?.blockNumber ??
    root.registeredAt?.blockNumber;
  const generatedAt = context.now().toISOString();

  const packBody = {
    schemaVersion: COMPLIANCE_PROOF_PACK_SCHEMA_VERSION,
    generatedAt,
    chainId: root.chainId,
    ...(asOfBlock !== undefined ? { asOfBlock } : {}),
    rootOrder: {
      planId: root.planId,
      orderId: root.orderId,
    },
    orders,
    dockLinks,
    participants,
    documentFingerprints,
  };
  const packHash = computeCanonicalPayloadHash(packBody);

  let disclosureReceipt: StoreDisclosureReceipt | undefined;
  if (disclosureAuth.request && disclosedPrivateSids.length > 0) {
    const commitmentCheck = checkOnChainCommitmentRequirement(
      identityState,
      disclosureAuth.request,
      disclosedPrivateSids,
      visibility.commitmentRequiredSids,
    );
    if (!commitmentCheck.ok) {
      return commitmentCheck.response;
    }
    const effectivePolicyVersion = resolveEffectivePolicyVersion(
      disclosedPrivateSids,
      visibility,
    );
    const recorded = await recordDisclosureAuditReceipt(context, {
      auth: disclosureAuth.request,
      disclosedSids: disclosedPrivateSids,
      disclosedPayload: { ...packBody, packHash },
      ...(effectivePolicyVersion !== undefined ? { policyVersion: effectivePolicyVersion } : {}),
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

  const proofPack: StoreComplianceProofPack = {
    ...packBody,
    packHash,
    ...(disclosureReceipt ? { disclosureReceipt } : {}),
  };

  const response: StoreComplianceProofPackResponse = {
    proofPack,
    ...(meta ? { meta } : {}),
  };
  return { status: 200, ...(headers ? { headers } : {}), body: response };
}

interface ChainLookupCaches {
  seedOrder(order: ChainOrderProjection): void;
  lookupOrder(planId: Hex, orderId: Hex): Promise<ChainOrderProjection | undefined>;
  lookupPlan(planId: Hex): Promise<ChainOnChainPlan | undefined>;
}

function createChainLookupCaches(
  context: StoreRouteContext,
  freshness: ChainReadFreshnessOptions | undefined,
): ChainLookupCaches {
  const orders = new Map<string, ChainOrderProjection | undefined>();
  const plans = new Map<string, ChainOnChainPlan | undefined>();

  return {
    seedOrder(order) {
      orders.set(orderKey(order.planId, order.orderId), order);
    },
    async lookupOrder(planId, orderId) {
      const key = orderKey(planId, orderId);
      if (orders.has(key)) {
        return orders.get(key);
      }
      const response = await lookupOptionalOrderResponse(
        context.chainReadClient,
        planId,
        orderId,
        freshness,
      );
      const order = response?.order;
      orders.set(key, order);
      return order;
    },
    async lookupPlan(planId) {
      const key = planId.toLowerCase();
      if (plans.has(key)) {
        return plans.get(key);
      }
      const plan = await context.chainReadClient.getPlan(planId, freshness);
      plans.set(key, plan);
      return plan;
    },
  };
}

async function resolveOrderAuthorizedSids(
  context: StoreRouteContext,
  identityState: ChainIdentityState,
  requesterSid: Hex | undefined,
  order: ChainOrderProjection | undefined,
  caches: ChainLookupCaches,
): Promise<ResolvedOrderVisibility> {
  if (!requesterSid || !order) {
    return EMPTY_VISIBILITY;
  }
  const plan = await caches.lookupPlan(order.planId);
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
    requesterSid,
    identityState,
    policy,
    ...(context.stageViewDelegateChecker
      ? { stageViewDelegateChecker: context.stageViewDelegateChecker }
      : {}),
    lookupOrder: (peerPlanId, peerOrderId) => caches.lookupOrder(peerPlanId, peerOrderId),
    lookupPlan: (peerPlanId) => caches.lookupPlan(peerPlanId),
  });
}

async function resolveMergedOrderVisibility(
  context: StoreRouteContext,
  identityState: ChainIdentityState,
  requesterSid: Hex | undefined,
  orders: readonly ChainOrderProjection[],
  caches: ChainLookupCaches,
): Promise<ResolvedOrderVisibility> {
  if (!requesterSid || orders.length === 0) {
    return EMPTY_VISIBILITY;
  }
  const results = await Promise.all(
    orders.map((order) =>
      resolveOrderAuthorizedSids(context, identityState, requesterSid, order, caches),
    ),
  );
  const authorizedSids = new Set<string>();
  const commitmentRequiredSids = new Set<string>();
  const policyVersionBySid = new Map<string, number>();
  let policyVersion: number | undefined;
  for (const result of results) {
    for (const sid of result.authorizedSids) {
      authorizedSids.add(sid);
      const matchedVersion = result.policyVersionBySid?.get(sid) ?? result.policyVersion;
      if (matchedVersion !== undefined && !policyVersionBySid.has(sid)) {
        policyVersionBySid.set(sid, matchedVersion);
      }
    }
    for (const sid of result.commitmentRequiredSids) {
      commitmentRequiredSids.add(sid);
    }
    if (
      policyVersion === undefined &&
      result.authorizedSids.size > 0 &&
      result.policyVersion !== undefined
    ) {
      policyVersion = result.policyVersion;
    }
  }
  return {
    authorizedSids,
    commitmentRequiredSids,
    ...(policyVersion !== undefined ? { policyVersion } : {}),
    ...(policyVersionBySid.size > 0 ? { policyVersionBySid } : {}),
  };
}

function resolveEffectivePolicyVersion(
  disclosedPrivateSids: readonly string[],
  visibility: ResolvedOrderVisibility,
): number | undefined {
  if (visibility.policyVersionBySid) {
    for (const sid of disclosedPrivateSids) {
      const matchedVersion = visibility.policyVersionBySid.get(sid.toLowerCase());
      if (matchedVersion !== undefined) {
        return matchedVersion;
      }
    }
  }
  return visibility.policyVersion;
}

async function loadSupplierRegistryEnrichment(
  context: StoreRouteContext,
  chainId: number,
  sids: readonly Hex[],
  registeredByBySid: ReadonlyMap<string, Address>,
  authorizedRegistrars: readonly Address[],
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

  const profileQuerySids = sids.filter((sid) => registeredByBySid.has(sid.toLowerCase()));
  const profileSidBatches = chunkArray(profileQuerySids, MAX_SUPPLIER_QUERY_SIDS);
  const registrarBatches =
    authorizedRegistrars.length > 0
      ? chunkArray(authorizedRegistrars, MAX_SUPPLIER_QUERY_SIDS)
      : [];

  const [profileBatchResults, kybBatchResults] = await Promise.all([
    Promise.all(
      profileSidBatches.map((batchSids) => {
        const batchRegisteredByBySid = new Map<string, Address>();
        for (const sid of batchSids) {
          const sidKey = sid.toLowerCase();
          const account = registeredByBySid.get(sidKey);
          if (account) {
            batchRegisteredByBySid.set(sidKey, account);
          }
        }
        return context.registry.listLatestSupplierProfiles({
          chainId,
          sids: batchSids,
          registeredByBySid: batchRegisteredByBySid,
        });
      }),
    ),
    Promise.all(
      registrarBatches.flatMap((registrarBatch) => {
        const kybSidBatchSize = Math.min(
          MAX_SUPPLIER_QUERY_SIDS,
          Math.max(1, Math.floor(MAX_KYB_BATCH_ROWS / Math.max(1, registrarBatch.length))),
        );
        const kybSidBatches = chunkArray(sids, kybSidBatchSize);
        return kybSidBatches.map((batchSids) =>
          context.registry.listSupplierKybAttestations({
            chainId,
            sids: batchSids,
            registrarAccounts: registrarBatch,
            latestPerPair: true,
            limit: MAX_KYB_BATCH_ROWS,
          }),
        );
      }),
    ),
  ]);

  for (const profiles of profileBatchResults) {
    for (const profile of profiles) {
      profilesBySid.set(profile.sid.toLowerCase(), profile);
    }
  }
  for (const attestations of kybBatchResults) {
    for (const attestation of attestations) {
      const key = attestation.sid.toLowerCase();
      const list = kybBySid.get(key);
      if (list) {
        list.push(attestation);
      } else {
        kybBySid.set(key, [attestation]);
      }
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

function mapKybAttestations(
  records: readonly SupplierKybAttestationRecord[],
  identityState: ChainIdentityState,
  registryAddress?: Address,
  eventBlockNumbers?: string | readonly string[],
): readonly StoreSupplierKybAttestation[] {
  const blockList =
    eventBlockNumbers === undefined
      ? []
      : typeof eventBlockNumbers === "string"
        ? [eventBlockNumbers]
        : eventBlockNumbers;
  const mapped: StoreSupplierKybAttestation[] = [];
  for (const record of records) {
    const registrarAuthorized = isSupplierRegistrarAuthorized(
      identityState,
      record.registrarAccount,
      registryAddress,
    );
    const authorizedAtEvent =
      blockList.length > 0
        ? blockList.some((blockNumber) =>
            isSupplierRegistrarAuthorizedAtBlock(
              identityState,
              record.registrarAccount,
              blockNumber,
              registryAddress,
            ),
          )
        : undefined;
    if (!registrarAuthorized && authorizedAtEvent !== true) {
      continue;
    }
    const registrarSid = normalizeOptionalNonZeroBytes32(record.registrarSid);
    const attestationUid = computeKybAttestationUid({
      chainId: record.chainId,
      sid: record.sid,
      registrarAccount: record.registrarAccount,
      version: record.version,
      proofHash: record.proofHash,
    });
    const onChainRevokedAt = getAttestationOnChainRevokedAt(
      identityState,
      record.registrarAccount,
      attestationUid,
    );
    mapped.push({
      attestationUid,
      version: record.version,
      ...(registrarSid ? { registrarSid } : {}),
      registrarAccount: record.registrarAccount.toLowerCase() as Address,
      registrarAuthorized,
      ...(authorizedAtEvent !== undefined ? { authorizedAtEvent } : {}),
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
    });
  }
  return mapped;
}

function checkOnChainCommitmentRequirement(
  identityState: ChainIdentityState,
  auth: AuthenticatedDisclosureRequest,
  disclosedPrivateSids: readonly string[],
  commitmentRequiredSids: ReadonlySet<string>,
):
  | { readonly ok: true; readonly commitmentTxHash?: Hex }
  | { readonly ok: false; readonly response: StoreApiResponse } {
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
  const onChainCommitment = getDisclosureCommitment(identityState, auth.viewer, commitment);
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
  return { ok: true, commitmentTxHash: onChainCommitment.transactionHash };
}

async function recordDisclosureAuditReceipt(
  context: StoreRouteContext,
  params: {
    readonly auth: AuthenticatedDisclosureRequest;
    readonly disclosedSids: readonly string[];
    readonly disclosedPayload: unknown;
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

  let sids: Hex[] | undefined;
  if (query?.sids !== undefined) {
    const rawParts = query.sids.split(",").map((part) => part.trim());
    if (
      rawParts.length === 0 ||
      rawParts.length > MAX_SUPPLIER_QUERY_SIDS ||
      rawParts.some((part) => part.length === 0)
    ) {
      return invalidQuery(
        `sids must contain 1 to ${MAX_SUPPLIER_QUERY_SIDS} comma-separated 32-byte hex values`,
      );
    }
    const unique = new Set<Hex>();
    for (const part of rawParts) {
      const normalized = parseBytes32(part, "sids");
      if (!normalized) {
        return invalidQuery("sids must contain valid 32-byte hex values");
      }
      unique.add(normalized);
    }
    sids = [...unique];
  }

  const region = trimmedOptional(query?.region);
  const category = trimmedOptional(query?.category);
  const capability = trimmedOptional(query?.capability);

  return {
    ok: true,
    query: {
      ...(sids ? { sids } : {}),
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

function parseMaxDepth(
  raw: string | undefined,
):
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly response: StoreApiResponse } {
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, value: DEFAULT_MAX_DEPTH };
  }
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/u.test(trimmed)) {
    return invalidQuery(`maxDepth must be an integer between 1 and ${MAX_ALLOWED_DEPTH}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_ALLOWED_DEPTH) {
    return invalidQuery(`maxDepth must be an integer between 1 and ${MAX_ALLOWED_DEPTH}`);
  }
  return { ok: true, value: parsed };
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

function resolveChainId(
  context: StoreRouteContext,
  identityState: ChainIdentityState,
  knownChainId?: number,
): number {
  if (knownChainId !== undefined && knownChainId > 0) {
    return knownChainId;
  }
  if (identityState.chainId !== undefined && identityState.chainId > 0) {
    return identityState.chainId;
  }
  if (identityState.lastEvent?.chainId !== undefined && identityState.lastEvent.chainId > 0) {
    return identityState.lastEvent.chainId;
  }
  return context.fallbackChainId ?? 0;
}

function orderKey(planId: Hex, orderId: Hex): string {
  return `${planId.toLowerCase()}:${orderId.toLowerCase()}`;
}
