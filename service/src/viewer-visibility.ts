// DisclosureRequest header signature verification, VisibilityPolicy rule
// evaluation over ChainReadClient projections, and supplier profile visibility
// gating; EIP-712 domain/types live in @zhixu-store/contract and signature
// verification delegates to @zhixu-store/registry.

import type {
  ChainIdentityState,
  ChainOnChainPlan,
  ChainOrderProjection,
  ChainStageSupplierAssignment,
} from "@uvp-eth/chain-read-contract";
import type { Address, Hex } from "@uvp-eth/service-runtime";
import {
  StoreReadContractError,
  UVP_DISCLOSURE_REQUEST_HEADER,
  ZERO_BYTES32,
  decodeStoreDisclosureRequestTokenWire,
  type DisclosureScope,
  type StoreDisclosureRequestToken,
  type StoreSupplierProfile,
  type VisibilityPolicyRule,
} from "@zhixu-store/contract";
import {
  verifyDisclosureRequestSignature,
  type Eip1271SignatureVerifier,
  type VerifiedDisclosureRequest,
  type VisibilityPolicyRecord,
} from "@zhixu-store/registry";
import {
  findActiveSupplierByAccount,
  findSupplierByAccount,
  findSupplierBySid,
} from "./identity-lookup.js";
import {
  readApiHeader,
  type StageViewDelegateChecker,
  type StoreApiRequest,
  type StoreApiResponse,
} from "./route-context.js";

export const MAX_DISCLOSURE_TTL_SECONDS = 3_600;
const MAX_DISCLOSURE_PURPOSE_BYTES = 2_048;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+={0,2}$/;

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
    }
  | {
      readonly ok: false;
      readonly response: StoreApiResponse;
    };

export async function authenticateDisclosureRequestHeader(params: {
  readonly headers: StoreApiRequest["headers"];
  readonly identityState: ChainIdentityState;
  readonly expectedChainId?: number;
  readonly expectedScope: DisclosureScope;
  readonly expectedTargetSid?: Hex;
  readonly expectedPlanId?: Hex;
  readonly expectedOrderId?: Hex;
  readonly required?: boolean;
  readonly now: () => Date;
  readonly eip1271Verifier?: Eip1271SignatureVerifier;
}): Promise<DisclosureRequestAuthResult> {
  const rawHeader = readApiHeader(params.headers, UVP_DISCLOSURE_REQUEST_HEADER);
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
  const requesterSupplier =
    findActiveSupplierByAccount(params.identityState, normalizedViewer) ??
    findSupplierByAccount(params.identityState, normalizedViewer);
  const requesterSid = requesterSupplier?.sid;
  const requesterActive = requesterSupplier?.onChainStatus === "active";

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
      requesterActive && params.eip1271Verifier !== undefined
        ? { eip1271Verifier: params.eip1271Verifier }
        : undefined,
    );
  } catch {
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
  };
}

export function planDefaultSupplierForStage(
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

export function planMatchesOrder(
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
  readonly policyVersionBySid?: ReadonlyMap<string, number>;
}

export async function resolveAuthorizedSupplierSids(params: {
  readonly order: ChainOrderProjection;
  readonly plan: ChainOnChainPlan | undefined;
  readonly requesterSid: Hex | undefined;
  readonly identityState: ChainIdentityState;
  readonly policy: VisibilityPolicyRecord | undefined;
  readonly stageViewDelegateChecker?: StageViewDelegateChecker;
  readonly lookupOrder?: (
    planId: Hex,
    orderId: Hex,
  ) => Promise<ChainOrderProjection | undefined>;
  readonly lookupPlan?: (planId: Hex) => Promise<ChainOnChainPlan | undefined>;
}): Promise<ResolvedOrderVisibility> {
  const authorized = new Set<string>();
  const commitmentRequired = new Set<string>();
  const { order, plan, requesterSid, identityState, policy } = params;
  if (!requesterSid || !policy || !planMatchesOrder(plan, order)) {
    return { authorizedSids: authorized, commitmentRequiredSids: commitmentRequired };
  }
  const requesterSupplier = findSupplierBySid(identityState, requesterSid);
  if (!requesterSupplier || requesterSupplier.onChainStatus !== "active") {
    return { authorizedSids: authorized, commitmentRequiredSids: commitmentRequired };
  }

  const planPublisher = plan.publisher;
  if (!planPublisher || policy.registeredBy.toLowerCase() !== planPublisher.toLowerCase()) {
    return { authorizedSids: authorized, commitmentRequiredSids: commitmentRequired };
  }

  const normalizedRequesterSid = requesterSid.toLowerCase();

  for (const rule of policy.rules) {
    const viewerMatched = await isViewerAuthorizedForStage({
      order,
      plan,
      viewerStageId: rule.viewerStageId,
      requesterSid,
      normalizedRequesterSid,
      identityState,
      ...(params.stageViewDelegateChecker
        ? { stageViewDelegateChecker: params.stageViewDelegateChecker }
        : {}),
    });
    if (!viewerMatched) {
      continue;
    }

    const matchedSids = new Set<string>();
    if (!rule.viaDockId) {
      for (const targetStageId of rule.targetStageIds) {
        collectStageSupplierSids(order, plan, targetStageId, rule, matchedSids);
      }
    } else if (rule.dockDirection) {
      const links = order.dockLinks?.[rule.dockDirection] ?? [];
      const normalizedDockId = rule.viaDockId.toLowerCase();
      for (const link of links) {
        if (link.dkid.toLowerCase() !== normalizedDockId) {
          continue;
        }
        const peerPlanId = rule.dockDirection === "incoming" ? link.fromPlanId : link.toPlanId;
        const peerOrderId = rule.dockDirection === "incoming" ? link.fromOrderId : link.toOrderId;
        const peerOrder = params.lookupOrder
          ? await params.lookupOrder(peerPlanId, peerOrderId)
          : undefined;
        if (!peerOrder) {
          continue;
        }
        const rawPeerPlan = params.lookupPlan
          ? await params.lookupPlan(peerOrder.planId)
          : undefined;
        const peerPlan = planMatchesOrder(rawPeerPlan, peerOrder) ? rawPeerPlan : undefined;
        for (const targetStageId of rule.targetStageIds) {
          collectStageSupplierSids(peerOrder, peerPlan, targetStageId, rule, matchedSids);
        }
      }
    }

    for (const sid of matchedSids) {
      authorized.add(sid);
      if (rule.requireOnChainCommitment === true) {
        commitmentRequired.add(sid);
      }
    }
  }

  const policyVersion =
    authorized.size > 0 && policy.version !== undefined ? policy.version : undefined;
  const policyVersionBySid =
    policyVersion !== undefined
      ? new Map<string, number>([...authorized].map((sid) => [sid, policyVersion]))
      : undefined;

  return {
    authorizedSids: authorized,
    commitmentRequiredSids: commitmentRequired,
    ...(policyVersion !== undefined ? { policyVersion } : {}),
    ...(policyVersionBySid !== undefined ? { policyVersionBySid } : {}),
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
  readonly identityState: ChainIdentityState;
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
  const stageSupplier = findSupplierBySid(params.identityState, supplierId);
  if (!stageSupplier || stageSupplier.onChainStatus !== "active") {
    return false;
  }
  try {
    return (
      (await params.stageViewDelegateChecker({
        contractAddress: stageSupplier.account,
        planId: params.order.planId,
        orderId: params.order.orderId,
        stageId: params.viewerStageId,
        viewerSid: params.requesterSid,
      })) === true
    );
  } catch {
    return false;
  }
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
