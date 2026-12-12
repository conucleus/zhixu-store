// DisclosureRequest header signature verification, intra-order VisibilityPolicy
// rule evaluation over narrow ChainReadClient lookups, and supplier profile
// visibility gating; EIP-712 domain/types live in @uvp-eth/store-spec and
// signature verification delegates to @zhixu-store/registry.

import type {
  ChainOnChainPlan,
  ChainOnChainSupplier,
  ChainOrderProjection,
  ChainStageSupplierAssignment,
} from "@uvp-eth/chain-read-contract";
import {
  readCaseInsensitiveHeader,
  type Address,
  type Hex,
} from "@uvp-eth/service-runtime";
import type {
  ChainReadClient,
  ChainReadFreshnessOptions,
} from "@uvp-eth/uvp-client/chain-read";
import {
  MAX_DISCLOSURE_TTL_SECONDS,
  StoreReadContractError,
  UVP_DISCLOSURE_REQUEST_HEADER,
  ZERO_BYTES32,
  decodeStoreDisclosureRequestTokenWire,
  type DisclosureScope,
  type StoreDisclosureRequestToken,
  type StoreSupplierProfile,
  type VisibilityPolicyRule,
} from "@uvp-eth/store-spec";
import {
  Eip1271RpcError,
  verifyDisclosureRequestSignature,
  type Eip1271SignatureVerifier,
  type VerifiedDisclosureRequest,
} from "@zhixu-store/registry";
import {
  lookupSupplierByAccount,
  type StageViewDelegateChecker,
  type StoreApiRequest,
  type StoreApiResponse,
  type StoreRouteContext,
} from "./route-context.js";

const MAX_DISCLOSURE_PURPOSE_BYTES = 2_048;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;

const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_VISIBILITY: ResolvedOrderVisibility = {
  authorizedSids: EMPTY_SET,
  commitmentRequiredSids: EMPTY_SET,
};

export interface AuthenticatedDisclosureRequest {
  readonly chainId: number;
  readonly viewer: Address;
  readonly requesterSid?: Hex;
  readonly targetSid: Hex;
  readonly planId: Hex;
  readonly orderId: Hex;
  readonly scope: DisclosureScope;
  readonly purpose: string;
  readonly nonce: Hex;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly signature: Hex;
  readonly verifiedRequest: VerifiedDisclosureRequest;
}

export type DisclosureRequestAuthResult =
  | {
      readonly ok: true;
      readonly request?: AuthenticatedDisclosureRequest;
      readonly requesterSid?: Hex;
      readonly requesterSupplier?: ChainOnChainSupplier;
    }
  | {
      readonly ok: false;
      readonly response: StoreApiResponse;
    };

export async function authenticateDisclosureRequestHeader(params: {
  readonly headers: StoreApiRequest["headers"];
  readonly chainReadClient: ChainReadClient;
  readonly freshness?: ChainReadFreshnessOptions;
  readonly expectedChainId?: number;
  readonly expectedScope: DisclosureScope;
  readonly expectedTargetSid?: Hex;
  readonly expectedPlanId?: Hex;
  readonly expectedOrderId?: Hex;
  readonly required?: boolean;
  readonly now: () => Date;
  readonly eip1271Verifier?: Eip1271SignatureVerifier;
}): Promise<DisclosureRequestAuthResult> {
  const rawHeader = readCaseInsensitiveHeader(params.headers, UVP_DISCLOSURE_REQUEST_HEADER);
  if (rawHeader === undefined) {
    if (params.required === true) {
      return invalidDisclosureRequestResponse("x-uvp-disclosure-request header is required");
    }
    return { ok: true };
  }

  const trimmed = rawHeader.trim();
  if (trimmed.length === 0 || !BASE64URL_PATTERN.test(trimmed)) {
    return invalidDisclosureRequestResponse(
      "x-uvp-disclosure-request must be valid base64url-encoded JSON",
    );
  }

  let parsed: unknown;
  try {
    const decoded = Buffer.from(trimmed, "base64url").toString("utf8");
    parsed = JSON.parse(decoded);
  } catch {
    return invalidDisclosureRequestResponse(
      "x-uvp-disclosure-request payload could not be decoded",
    );
  }

  let token: StoreDisclosureRequestToken;
  try {
    token = decodeStoreDisclosureRequestTokenWire(parsed, UVP_DISCLOSURE_REQUEST_HEADER);
  } catch (error) {
    if (error instanceof StoreReadContractError) {
      return invalidDisclosureRequestResponse(error.message);
    }
    throw error;
  }

  if (token.scope !== params.expectedScope) {
    return invalidDisclosureRequestResponse(
      `x-uvp-disclosure-request scope must be ${params.expectedScope}`,
    );
  }
  if (Buffer.byteLength(token.purpose, "utf8") > MAX_DISCLOSURE_PURPOSE_BYTES) {
    return invalidDisclosureRequestResponse(
      `x-uvp-disclosure-request purpose must not exceed ${MAX_DISCLOSURE_PURPOSE_BYTES} UTF-8 bytes`,
    );
  }
  if (token.expiresAt - token.issuedAt > MAX_DISCLOSURE_TTL_SECONDS) {
    return invalidDisclosureRequestResponse(
      `x-uvp-disclosure-request validity window must not exceed ${MAX_DISCLOSURE_TTL_SECONDS} seconds`,
    );
  }

  if (
    params.expectedChainId !== undefined &&
    params.expectedChainId > 0 &&
    token.chainId !== params.expectedChainId
  ) {
    return invalidDisclosureRequestResponse(
      "x-uvp-disclosure-request chainId does not match expected chain",
    );
  }

  const normalizedTargetSid = (
    token.targetSid ? token.targetSid.toLowerCase() : ZERO_BYTES32
  ) as Hex;
  const normalizedPlanId = (token.planId ? token.planId.toLowerCase() : ZERO_BYTES32) as Hex;
  const normalizedOrderId = (token.orderId ? token.orderId.toLowerCase() : ZERO_BYTES32) as Hex;

  if (
    params.expectedTargetSid !== undefined &&
    normalizedTargetSid !== params.expectedTargetSid.toLowerCase()
  ) {
    return invalidDisclosureRequestResponse(
      "x-uvp-disclosure-request targetSid does not match requested supplier",
    );
  }
  if (
    params.expectedPlanId !== undefined &&
    normalizedPlanId !== params.expectedPlanId.toLowerCase()
  ) {
    return invalidDisclosureRequestResponse(
      "x-uvp-disclosure-request planId does not match requested order context",
    );
  }
  if (
    params.expectedOrderId !== undefined &&
    normalizedOrderId !== params.expectedOrderId.toLowerCase()
  ) {
    return invalidDisclosureRequestResponse(
      "x-uvp-disclosure-request orderId does not match requested order context",
    );
  }

  const nowSec = Math.floor(params.now().getTime() / 1000);
  if (nowSec < token.issuedAt || nowSec > token.expiresAt) {
    return invalidDisclosureRequestResponse(
      "x-uvp-disclosure-request token is expired or not yet valid",
    );
  }

  const normalizedViewer = token.viewer.toLowerCase() as Address;
  const requesterSupplier = await lookupSupplierByAccount(
    params.chainReadClient,
    normalizedViewer,
    params.freshness,
  );
  const requesterSid = requesterSupplier?.sid;

  let verifiedRequest: VerifiedDisclosureRequest;
  try {
    verifiedRequest = await verifyDisclosureRequestSignature(
      {
        chainId: token.chainId,
        viewer: token.viewer,
        targetSid: normalizedTargetSid,
        planId: normalizedPlanId,
        orderId: normalizedOrderId,
        scope: token.scope,
        purpose: token.purpose,
        nonce: token.nonce,
        issuedAt: token.issuedAt,
        expiresAt: token.expiresAt,
      },
      token.signature,
      requesterSupplier !== undefined && params.eip1271Verifier !== undefined
        ? { eip1271Verifier: params.eip1271Verifier }
        : undefined,
    );
  } catch (error) {
    if (error instanceof Eip1271RpcError) {
      throw error;
    }
    return invalidDisclosureRequestResponse(
      "x-uvp-disclosure-request signature verification failed",
    );
  }

  const authenticated: AuthenticatedDisclosureRequest = {
    chainId: verifiedRequest.chainId,
    viewer: verifiedRequest.viewer,
    ...(requesterSid ? { requesterSid } : {}),
    targetSid: verifiedRequest.targetSid,
    planId: verifiedRequest.planId,
    orderId: verifiedRequest.orderId,
    scope: verifiedRequest.scope,
    purpose: verifiedRequest.purpose,
    nonce: verifiedRequest.nonce,
    issuedAt: verifiedRequest.issuedAt,
    expiresAt: verifiedRequest.expiresAt,
    signature: verifiedRequest.signature,
    verifiedRequest,
  };
  return {
    ok: true,
    request: authenticated,
    ...(requesterSid ? { requesterSid } : {}),
    ...(requesterSupplier ? { requesterSupplier } : {}),
  };
}

function planDefaultSupplierForStage(
  plan: ChainOnChainPlan | undefined,
  stageId: Hex,
): Hex | undefined {
  if (!plan || plan.capabilityEnrichment === "failed") {
    return undefined;
  }
  const normalizedStageId = stageId.toLowerCase();
  const supplierId = plan.supplierBindings.find(
    (binding) =>
      binding.kind === "default" && binding.stageId.toLowerCase() === normalizedStageId,
  )?.supplierId;
  if (!supplierId || supplierId.toLowerCase() === ZERO_BYTES32) {
    return undefined;
  }
  return supplierId;
}

function planMatchesOrder(
  plan: ChainOnChainPlan | undefined,
  order: Pick<ChainOrderProjection, "planId" | "planHash">,
): plan is ChainOnChainPlan {
  if (!plan) {
    return false;
  }
  if (plan.planId.toLowerCase() !== order.planId.toLowerCase()) {
    return false;
  }
  if (order.planHash && plan.planHash.toLowerCase() !== order.planHash.toLowerCase()) {
    return false;
  }
  return true;
}

export interface ResolvedOrderVisibility {
  readonly authorizedSids: ReadonlySet<string>;
  readonly commitmentRequiredSids: ReadonlySet<string>;
  readonly policyVersion?: number;
}

export async function resolveOrderVisibility(
  context: StoreRouteContext,
  requesterSupplier: ChainOnChainSupplier | undefined,
  order: ChainOrderProjection | undefined,
  freshness?: ChainReadFreshnessOptions,
): Promise<ResolvedOrderVisibility> {
  if (!requesterSupplier || !order) {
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
  if (!policy || policy.registeredBy.toLowerCase() !== plan.publisher.toLowerCase()) {
    return EMPTY_VISIBILITY;
  }

  const authorized = new Set<string>();
  const commitmentRequired = new Set<string>();
  const requesterSid = requesterSupplier.sid;
  const normalizedRequesterSid = requesterSid.toLowerCase();
  const stageSupplierCache = new Map<string, ChainOnChainSupplier | undefined>();
  const viewerAuthorizedCache = new Map<string, boolean>();

  for (const rule of policy.rules) {
    const viewerStageKey = rule.viewerStageId.toLowerCase();
    let viewerMatched = viewerAuthorizedCache.get(viewerStageKey);
    if (viewerMatched === undefined) {
      viewerMatched = await isViewerAuthorizedForStage({
        order,
        plan,
        viewerStageId: rule.viewerStageId,
        requesterSid,
        normalizedRequesterSid,
        chainReadClient: context.chainReadClient,
        ...(freshness ? { freshness } : {}),
        stageSupplierCache,
        ...(context.stageViewDelegateChecker
          ? { stageViewDelegateChecker: context.stageViewDelegateChecker }
          : {}),
      });
      viewerAuthorizedCache.set(viewerStageKey, viewerMatched);
    }
    if (!viewerMatched) {
      continue;
    }

    const matchedSids = new Set<string>();
    for (const targetStageId of rule.targetStageIds) {
      collectStageSupplierSids(order, plan, targetStageId, rule, matchedSids);
    }

    for (const sid of matchedSids) {
      authorized.add(sid);
      if (rule.requireOnChainCommitment === true) {
        commitmentRequired.add(sid);
      }
    }
  }

  return {
    authorizedSids: authorized,
    commitmentRequiredSids: commitmentRequired,
    ...(authorized.size > 0 ? { policyVersion: policy.version } : {}),
  };
}

export function canViewSupplierProfile(params: {
  readonly sid: Hex;
  readonly profile: StoreSupplierProfile | undefined;
  readonly requesterSid: Hex | undefined;
  readonly authorizedSids: ReadonlySet<string>;
}): boolean {
  if (params.profile?.visibility === "public") {
    return true;
  }
  const normalizedSid = params.sid.toLowerCase();
  if (
    params.requesterSid !== undefined &&
    normalizedSid === params.requesterSid.toLowerCase()
  ) {
    return true;
  }
  return params.authorizedSids.has(normalizedSid);
}

async function isViewerAuthorizedForStage(params: {
  readonly order: ChainOrderProjection;
  readonly plan: ChainOnChainPlan | undefined;
  readonly viewerStageId: Hex;
  readonly requesterSid: Hex;
  readonly normalizedRequesterSid: string;
  readonly chainReadClient: ChainReadClient;
  readonly freshness?: ChainReadFreshnessOptions;
  readonly stageSupplierCache: Map<string, ChainOnChainSupplier | undefined>;
  readonly stageViewDelegateChecker?: StageViewDelegateChecker;
}): Promise<boolean> {
  const { supplierId } = resolveEffectiveStageSupplier(
    params.order,
    params.plan,
    params.viewerStageId,
  );
  if (!supplierId) {
    return false;
  }
  if (supplierId.toLowerCase() === params.normalizedRequesterSid) {
    return true;
  }
  if (!params.stageViewDelegateChecker) {
    return false;
  }
  const cacheKey = supplierId.toLowerCase();
  let stageSupplier: ChainOnChainSupplier | undefined;
  if (params.stageSupplierCache.has(cacheKey)) {
    stageSupplier = params.stageSupplierCache.get(cacheKey);
  } else {
    stageSupplier = await params.chainReadClient.getSupplier(supplierId, params.freshness);
    params.stageSupplierCache.set(cacheKey, stageSupplier);
  }
  if (!stageSupplier) {
    return false;
  }
  return (
    (await params.stageViewDelegateChecker({
      contractAddress: stageSupplier.account,
      planId: params.order.planId,
      orderId: params.order.orderId,
      stageId: params.viewerStageId,
      viewerSid: params.requesterSid,
    })) === true
  );
}

function collectStageSupplierSids(
  order: ChainOrderProjection,
  plan: ChainOnChainPlan | undefined,
  targetStageId: Hex,
  rule: VisibilityPolicyRule,
  authorized: Set<string>,
): void {
  const { assignment, supplierId } = resolveEffectiveStageSupplier(order, plan, targetStageId);
  if (!supplierId) {
    return;
  }
  authorized.add(supplierId.toLowerCase());
  if (assignment) {
    if (
      rule.includePrevious === true &&
      assignment.previousSupplierId &&
      assignment.previousSupplierId.toLowerCase() !== ZERO_BYTES32
    ) {
      authorized.add(assignment.previousSupplierId.toLowerCase());
    }
    if (rule.includeHistory === true && assignment.supplierHistory) {
      for (const previousSid of assignment.supplierHistory) {
        if (previousSid.toLowerCase() !== ZERO_BYTES32) {
          authorized.add(previousSid.toLowerCase());
        }
      }
    }
  }
}

function resolveEffectiveStageSupplier(
  order: ChainOrderProjection,
  plan: ChainOnChainPlan | undefined,
  stageId: Hex,
): {
  readonly assignment?: ChainStageSupplierAssignment;
  readonly supplierId?: Hex;
} {
  const assignment = findStageAssignment(order, stageId);
  if (assignment && assignment.supplierId.toLowerCase() !== ZERO_BYTES32) {
    return {
      assignment,
      supplierId: assignment.supplierId,
    };
  }
  const defaultSupplierId = planDefaultSupplierForStage(plan, stageId);
  if (defaultSupplierId) {
    return { supplierId: defaultSupplierId };
  }
  return {};
}

function findStageAssignment(
  order: ChainOrderProjection,
  stageId: Hex,
): ChainStageSupplierAssignment | undefined {
  const normalized = stageId.toLowerCase();
  const direct =
    order.stageSupplierAssignments[normalized] ?? order.stageSupplierAssignments[stageId];
  if (direct) {
    return direct;
  }
  return Object.values(order.stageSupplierAssignments).find(
    (assignment) => assignment.targetStageId.toLowerCase() === normalized,
  );
}

function invalidDisclosureRequestResponse(message: string): DisclosureRequestAuthResult {
  return {
    ok: false,
    response: {
      status: 401,
      body: {
        error: "invalid_disclosure_request",
        message,
      },
    },
  };
}
